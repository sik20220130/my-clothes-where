const store = require('../../utils/store');
const access = require('../../utils/cloud');
const { pickLookCover, FALLBACK_COVER, countLookItems } = require('../../utils/look');

const cachedAccess = access.getCachedAccess();

Page({
  data: {
    lookCards: [],
    itemCount: 0,
    canBuild: false,
    // 云端同步失败提示（本地已保存，点击可重试）
    syncFailed: false,
    syncing: false,
    // 同步状态属于 1.1，仅白名单用户可见
    whitelisted: cachedAccess.whitelisted,
    hasFamily: false,
    activeZone: 'personal'
  },

  onShow() {
    this.loadAccess();
    this.refresh();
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

  refresh() {
    const state = store.getState();
    // 封面解析覆盖两区单品，家庭搭配引用本人个人单品时也能取到图
    const items = store.getLookPickerItems();
    const lookCards = store.getSortedLooks().map((look) => ({
      id: look.id,
      name: look.name,
      favorite: look.favorite === true,
      cover: pickLookCover(look, items),
      itemCount: countLookItems(look, items).validCount,
      syncState: look.syncState,
      canDelete: look.canDelete !== false
    }));

    this.setData({
      lookCards,
      activeZone: state.activeZone || 'personal',
      hasFamily: state.hasFamily === true,
      itemCount: items.length,
      canBuild: items.length >= 2,
      syncFailed: this.data.whitelisted && store.getSyncStatus().state === 'failed'
    });
  },

  // 与衣橱页共用全局视图，任一处切换全站同步
  switchZone(event) {
    const zone = event.currentTarget.dataset.zone;
    if (!this.data.hasFamily || zone === this.data.activeZone) return;
    store.setActiveZone(zone);
    this.refresh();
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

  goLook(event) {
    wx.navigateTo({ url: `/pages/outfit-detail/index?id=${event.detail.id}` });
  },

  handleFavorite(event) {
    store.toggleLookFavorite(event.detail.id);
    this.refresh();
  },

  // 封面加载失败：降级到本地兜底封面
  handleCoverError(event) {
    const id = event.detail.id;
    this.setData({
      lookCards: this.data.lookCards.map((card) =>
        card.id === id ? Object.assign({}, card, { cover: FALLBACK_COVER }) : card
      )
    });
  },

  goBuildLook() {
    wx.navigateTo({ url: '/pages/build-look/index' });
  },

  // 悬浮「+」：800 毫秒内重复点击只响应一次，避免叠加打开多个新建搭配页
  handleFabTap() {
    if (this.fabLocked) return;
    this.fabLocked = true;
    setTimeout(() => {
      this.fabLocked = false;
    }, 800);
    if (!this.data.canBuild) {
      wx.showToast({ title: '先添加至少 2 件单品', icon: 'none' });
      return;
    }
    this.goBuildLook();
  },

  goAdd() {
    wx.navigateTo({ url: '/pages/add-clothing/index' });
  },

  // 空态按钮：单品不足 2 件去添加单品，否则直接新建搭配
  handleEmptyAction() {
    if (this.data.canBuild) {
      this.goBuildLook();
      return;
    }
    this.goAdd();
  }
});
