const store = require('../../utils/store');
const access = require('../../utils/cloud');
const { CATEGORY_LIST, SEASON_LIST, matchItemKeyword } = require('../../utils/category');

// 每页 40 件；单次批量最多 200 件
const PAGE_SIZE = 40;
const BATCH_MAX = 200;
const SEARCH_DEBOUNCE = 300;

const cachedAccess = access.getCachedAccess();

Page({
  data: {
    // 全量单品存在 this.items，模板只用总数，避免全量 setData
    itemsTotal: 0,
    wardrobes: [],
    cabinetCounts: {},
    // filtered 仅保存当前页切片，全量结果存在 this.filteredAll
    filtered: [],
    filteredTotal: 0,
    visibleCount: PAGE_SIZE,
    hasMore: false,
    keyword: '',
    activeCategory: 'all',
    activeSeason: 'all',
    activeCabinet: 'all',
    favoriteOnly: false,
    hasFilter: false,
    categoryList: CATEGORY_LIST,
    seasonList: SEASON_LIST,
    // 批量模式
    batchMode: false,
    selectedIds: [],
    selectedMap: {},
    selectedCount: 0,
    allSelected: false,
    moveSheetVisible: false,
    moveTargets: [],
    // 云端同步失败提示（本地已保存，点击可重试）
    syncFailed: false,
    syncing: false,
    // 批量与同步状态属于 1.1，仅白名单用户可见
    whitelisted: cachedAccess.whitelisted,
    // 双区视图：加入家庭后出现「我的衣橱 / 家庭衣橱」切换
    hasFamily: false,
    activeZone: 'personal'
  },

  onShow() {
    this.loadAccess();
    const app = getApp();
    const filter = app.globalData.wardrobeFilter;
    if (filter === '__favorite__') {
      app.globalData.wardrobeFilter = null;
      this.setData({
        favoriteOnly: true,
        activeCabinet: 'all',
        keyword: '',
        activeCategory: 'all',
        activeSeason: 'all'
      });
    } else if (filter === '__all__') {
      // 首页统计条「查看全部」：恢复全部筛选
      app.globalData.wardrobeFilter = null;
      this.setData({
        favoriteOnly: false,
        activeCabinet: 'all',
        keyword: '',
        activeCategory: 'all',
        activeSeason: 'all'
      });
    } else if (filter) {
      // 衣橱管理页「查看单品」：只显示该衣橱内的单品
      app.globalData.wardrobeFilter = null;
      this.setData({
        favoriteOnly: false,
        activeCabinet: filter,
        keyword: '',
        activeCategory: 'all',
        activeSeason: 'all'
      });
    }
    this.refresh();
    // 家人取消共享后，成员端下次进入提示一次
    const notices = store.consumeUnsharedNotices();
    if (notices.length) {
      wx.showToast({
        title:
          notices.length > 1
            ? `「${notices[0]}」等衣橱已不再共享`
            : `「${notices[0]}」已不再共享`,
        icon: 'none'
      });
    }
  },

  // 白名单状态：先用缓存渲染，异步刷新后更新入口
  loadAccess() {
    this.applyAccess(access.getCachedAccess());
    access.checkWhitelist(false).then((result) => this.applyAccess(result));
  },

  applyAccess(result) {
    const whitelisted = result.whitelisted === true;
    this.setData({
      whitelisted,
      syncFailed: whitelisted && store.getSyncStatus().state === 'failed'
    });
  },

  onUnload() {
    this.clearSearchTimer();
  },

  onHide() {
    this.clearSearchTimer();
  },

  // 触底加载下一批，每次 +40
  onReachBottom() {
    this.loadMore();
  },

  loadMore() {
    const total = this.data.filteredTotal;
    const current = this.data.visibleCount;
    if (current >= total) return;
    const next = Math.min(current + PAGE_SIZE, total);
    this.setData({
      visibleCount: next,
      filtered: (this.filteredAll || []).slice(0, next),
      hasMore: next < total
    });
  },

  refresh() {
    const state = store.getState();
    // 喜欢视图跨两区统一按个人喜欢统计，其余随当前视图
    const items = this.data.favoriteOnly ? store.getAllFavoriteItems() : store.getSortedItems();
    const wardrobes = state.wardrobes;

    const cabinetCounts = {};
    items.forEach((item) => {
      cabinetCounts[item.wardrobeId] = (cabinetCounts[item.wardrobeId] || 0) + 1;
    });

    const activeCabinet = this.data.activeCabinet;
    const cabinetExists = wardrobes.some((cabinet) => cabinet.id === activeCabinet);
    this.items = items;
    this.setData(
      {
        itemsTotal: items.length,
        activeZone: state.activeZone || 'personal',
        hasFamily: state.hasFamily === true,
        activeCabinet: activeCabinet === 'all' || cabinetExists ? activeCabinet : 'all',
        wardrobes: wardrobes.map((cabinet) =>
          Object.assign({}, cabinet, { count: cabinetCounts[cabinet.id] || 0 })
        ),
        syncFailed: this.data.whitelisted && store.getSyncStatus().state === 'failed'
      },
      () => this.applyFilter(true)
    );
  },

  // 封面文件失效（如违规被移除）时回落默认封面，避免只留渐变遮罩
  handleCoverError(event) {
    const id = event.currentTarget.dataset.id;
    this.setData({
      wardrobes: this.data.wardrobes.map((cabinet) =>
        cabinet.id === id ? Object.assign({}, cabinet, { cover: '' }) : cabinet
      )
    });
  },

  // 切换「我的衣橱 / 家庭衣橱」：清空筛选与批量态，写入全局视图
  switchZone(event) {
    const zone = event.currentTarget.dataset.zone;
    if (!this.data.hasFamily || zone === this.data.activeZone) return;
    if (this.data.batchMode) this.exitBatch();
    store.setActiveZone(zone);
    getApp().globalData.wardrobeFilter = null;
    this.setData(
      {
        keyword: '',
        activeCategory: 'all',
        activeSeason: 'all',
        activeCabinet: 'all',
        favoriteOnly: false
      },
      () => this.refresh()
    );
  },

  // resetPage=true 时回到第 1 页；分页只切片，不改数据源
  applyFilter(resetPage) {
    const { keyword, activeCategory, activeCabinet, favoriteOnly, activeSeason } = this.data;
    const items = this.items || [];
    const filtered = items.filter((item) => {
      const matchCabinet = activeCabinet === 'all' || item.wardrobeId === activeCabinet;
      const matchFavorite = !favoriteOnly || !!item.favorite;
      const matchCategory = activeCategory === 'all' || item.category === activeCategory;
      // 多季节单品任一项等于所选季节即命中
      const matchSeason =
        activeSeason === 'all' ||
        (Array.isArray(item.seasons) && item.seasons.indexOf(activeSeason) >= 0);
      const matchKeyword = matchItemKeyword(item, keyword);
      return matchCabinet && matchFavorite && matchCategory && matchSeason && matchKeyword;
    });
    this.filteredAll = filtered;
    const visibleCount = resetPage === true ? PAGE_SIZE : this.data.visibleCount;
    this.setData({
      filteredTotal: filtered.length,
      visibleCount,
      filtered: filtered.slice(0, visibleCount),
      hasMore: visibleCount < filtered.length,
      hasFilter:
        keyword.trim().length > 0 ||
        activeCategory !== 'all' ||
        activeSeason !== 'all' ||
        activeCabinet !== 'all' ||
        favoriteOnly
    });
  },

  clearSearchTimer() {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  },

  // 批量态切换筛选后，已选集合可能超出新结果，统一清空
  batchSelectionReset() {
    if (!this.data.batchMode) return {};
    return { selectedIds: [], selectedMap: {}, selectedCount: 0, allSelected: false };
  },

  // 筛选变化：回到第 1 页，批量态同时清空已选
  setFilter(patch) {
    this.setData(Object.assign({}, patch, this.batchSelectionReset()), () => this.applyFilter(true));
  },

  // 搜索防抖 300ms：输入期间保留上一次结果，不出现空态闪烁
  handleSearch(event) {
    const keyword = event.detail.value;
    this.setData(Object.assign({ keyword }, this.batchSelectionReset()));
    this.clearSearchTimer();
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      this.applyFilter(true);
    }, SEARCH_DEBOUNCE);
  },

  selectCabinet(event) {
    this.setFilter({ activeCabinet: event.currentTarget.dataset.id });
  },

  selectCategory(event) {
    this.setFilter({ activeCategory: event.currentTarget.dataset.key });
  },

  // 季节筛选单选：再次点击已选季节回到「全部季节」
  selectSeason(event) {
    const key = event.currentTarget.dataset.key;
    this.setFilter({ activeSeason: key === this.data.activeSeason ? 'all' : key });
  },

  toggleFavoriteFilter() {
    this.setData({ favoriteOnly: !this.data.favoriteOnly }, () => this.refresh());
  },

  resetFilter() {
    this.clearSearchTimer();
    this.setFilter({
      keyword: '',
      activeCategory: 'all',
      activeSeason: 'all',
      activeCabinet: 'all',
      favoriteOnly: false
    });
  },

  handleFavorite(event) {
    const { item } = event.detail;
    const favorite = store.toggleFavorite(item.id);
    wx.showToast({ title: favorite ? '已标记喜欢' : '已取消喜欢', icon: 'none' });
    this.refresh();
  },

  goDetail(event) {
    const { item } = event.detail;
    if (this.data.batchMode) {
      this.toggleSelect(item.id);
      return;
    }
    wx.navigateTo({ url: `/pages/clothing-detail/index?id=${item.id}` });
  },

  goAdd() {
    wx.navigateTo({ url: '/pages/add-clothing/index' });
  },

  // 空态新建衣橱：当前视图决定新衣橱归属
  goCreateWardrobe() {
    wx.navigateTo({ url: '/pages/add-wardrobe/index' });
  },

  handleLoadSample() {
    if (this.loadingSample) return;
    this.loadingSample = true;
    const that = this;
    wx.showModal({
      title: '载入示例数据',
      content: '将写入一组内置示例衣橱与单品，方便快速体验。确定继续吗？',
      confirmText: '载入',
      confirmColor: '#7b5bd6',
      success(res) {
        if (!res.confirm) {
          that.loadingSample = false;
          return;
        }
        store.loadSampleData().then(() => {
          that.loadingSample = false;
          that.refresh();
          wx.showToast({ title: '示例数据已载入', icon: 'none' });
        });
      },
      fail() {
        that.loadingSample = false;
      }
    });
  },

  goManage() {
    if (this.data.batchMode) return;
    wx.navigateTo({ url: '/pages/wardrobe-manage/index' });
  },

  // 同步失败横幅：手动重试一次，成功后横幅消失
  handleRetrySync() {
    if (this.data.syncing) return;
    this.setData({ syncing: true });
    store
      .retrySync(true)
      .then(() => {
        this.setData({ syncing: false });
        this.refresh();
        wx.showToast({
          title: store.getSyncStatus().state === 'failed' ? '仍未同步，请稍后重试' : '同步完成',
          icon: 'none'
        });
      })
      .catch(() => {
        this.setData({ syncing: false });
        this.refresh();
        wx.showToast({ title: '仍未同步，请稍后重试', icon: 'none' });
      });
  },

  // ---------- 批量模式 ----------
  enterBatch() {
    this.setData({
      batchMode: true,
      selectedIds: [],
      selectedMap: {},
      selectedCount: 0,
      allSelected: false,
      moveSheetVisible: false
    });
  },

  exitBatch() {
    this.setData(
      {
        batchMode: false,
        selectedIds: [],
        selectedMap: {},
        selectedCount: 0,
        allSelected: false,
        moveSheetVisible: false,
        moveTargets: []
      },
      () => this.applyFilter(true)
    );
  },

  // 全选基于当前筛选结果全量（含未加载页），上限 200
  toggleSelectAll() {
    const all = this.filteredAll || [];
    if (this.data.allSelected) {
      this.setData({ selectedIds: [], selectedMap: {}, selectedCount: 0, allSelected: false });
      return;
    }
    const capped = all.slice(0, BATCH_MAX);
    const map = {};
    capped.forEach((item) => {
      map[item.id] = true;
    });
    this.setData({
      selectedIds: capped.map((item) => item.id),
      selectedMap: map,
      selectedCount: capped.length,
      allSelected: capped.length > 0 && capped.length === Math.min(all.length, BATCH_MAX)
    });
    if (all.length > BATCH_MAX) {
      wx.showToast({ title: '单次最多选择 200 件', icon: 'none' });
    }
  },

  toggleSelect(id) {
    const ids = this.data.selectedIds.slice();
    const index = ids.indexOf(id);
    if (index >= 0) {
      ids.splice(index, 1);
    } else {
      if (ids.length >= BATCH_MAX) {
        wx.showToast({ title: '单次最多选择 200 件', icon: 'none' });
        return;
      }
      ids.push(id);
    }
    const map = {};
    ids.forEach((current) => {
      map[current] = true;
    });
    const all = this.filteredAll || [];
    this.setData({
      selectedIds: ids,
      selectedMap: map,
      selectedCount: ids.length,
      allSelected: ids.length > 0 && ids.length === Math.min(all.length, BATCH_MAX)
    });
  },

  openMoveSheet() {
    const ids = this.data.selectedIds;
    if (!ids.length) return;
    // 目标衣橱必须与所选单品同区：喜欢视图可能跨区选中
    const zone = store.getRecordZone('items', ids[0]);
    const mixed = !zone || ids.some((id) => store.getRecordZone('items', id) !== zone);
    if (mixed) {
      wx.showToast({ title: '一次只能移动同一视图的单品', icon: 'none' });
      return;
    }
    const zoneItems = store.getZoneItems(zone);
    const counts = {};
    zoneItems.forEach((item) => {
      counts[item.wardrobeId] = (counts[item.wardrobeId] || 0) + 1;
    });
    const selectedItems = zoneItems.filter((item) => ids.indexOf(item.id) >= 0);
    const moveTargets = store.getZoneWardrobes(zone).map((cabinet) => ({
      id: cabinet.id,
      name: cabinet.name,
      count: counts[cabinet.id] || 0,
      // 所选单品全部已在该衣橱时禁用
      disabled: selectedItems.every((item) => item.wardrobeId === cabinet.id)
    }));
    this.setData({ moveSheetVisible: true, moveTargets });
  },

  closeMoveSheet() {
    this.setData({ moveSheetVisible: false });
  },

  noop() {},

  handleMoveTo(event) {
    const { id, disabled } = event.currentTarget.dataset;
    if (disabled) {
      wx.showToast({ title: '所选单品已在该衣橱', icon: 'none' });
      return;
    }
    const ids = this.data.selectedIds;
    if (!ids.length) return;
    const moved = store.batchMove(ids, id);
    this.exitBatch();
    this.refresh();
    wx.showToast({ title: `已移动 ${moved} 件`, icon: 'none' });
  },

  handleBatchRemove() {
    const ids = this.data.selectedIds;
    if (!ids.length) return;
    const that = this;
    wx.showModal({
      title: '批量删除',
      content: `将删除 ${ids.length} 件单品，删除后不可恢复`,
      confirmText: '删除',
      confirmColor: '#f53f3f',
      success(res) {
        if (!res.confirm) return;
        const removed = store.batchRemove(ids);
        that.exitBatch();
        that.refresh();
        wx.showToast({ title: `已删除 ${removed} 件`, icon: 'none' });
      }
    });
  }
});
