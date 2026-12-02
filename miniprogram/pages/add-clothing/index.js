const store = require('../../utils/store');
const security = require('../../utils/security');
const media = require('../../utils/media');
const draft = require('../../utils/draft');
const { CATEGORY_LIST, COLOR_OPTIONS, SEASON_LIST } = require('../../utils/category');
const { formatYMD } = require('../../utils/date');

// 新建单品按当前月份单季预选：3-5 春、6-8 夏、9-11 秋、12-2 冬
function defaultSeason() {
  const month = new Date().getMonth() + 1;
  if (month >= 3 && month <= 5) return '春';
  if (month >= 6 && month <= 8) return '夏';
  if (month >= 9 && month <= 11) return '秋';
  return '冬';
}

const DEFAULT_SEASON = defaultSeason();
const DEFAULT_SEASONS = [DEFAULT_SEASON];
// R26：单批最多 9 张，待确认列表同时最多 20 条，图片上传并发 ≤5
const BATCH_PICK_MAX = 9;
const BATCH_LIMIT = 20;
const UPLOAD_CONCURRENCY = 5;
const CATEGORY_KEYS = CATEGORY_LIST.filter((item) => item.key !== 'all').map((item) => item.key);

function buildSeasonOptions(seasons) {
  const list = Array.isArray(seasons) ? seasons : [];
  return SEASON_LIST.map((name) => ({ name, active: list.indexOf(name) >= 0 }));
}

function isDefaultSeasons(seasons) {
  return (
    seasons.length === DEFAULT_SEASONS.length && seasons.every((name) => name === DEFAULT_SEASON)
  );
}

function hasText(value) {
  return !!String(value == null ? '' : value).trim();
}

function createBatchItem(image) {
  return {
    id: `c-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    image: image || '',
    name: '',
    category: '',
    wardrobeId: '',
    colorIndex: -1,
    colorName: '',
    seasons: DEFAULT_SEASONS.slice(),
    seasonOptions: buildSeasonOptions(DEFAULT_SEASONS),
    brand: '',
    // 图片文件失效：需重新裁切或移除，未处理前不通过保存校验
    needsImage: !image
  };
}

Page({
  data: {
    isEditing: false,
    image: '',
    name: '',
    nameFocus: false,
    category: '',
    colorIndex: -1,
    seasons: DEFAULT_SEASONS.slice(),
    brand: '',
    note: '',
    wardrobeId: '',
    wardrobes: [],
    categories: CATEGORY_LIST.filter((item) => item.key !== 'all'),
    colorOptions: COLOR_OPTIONS,
    seasonOptions: buildSeasonOptions(DEFAULT_SEASONS),
    colorName: '',
    hasColor: false,
    legacyColor: false,
    canSave: false,
    showPrivacy: false,
    // 衣橱可选范围随当前视图：我的衣橱 / 家庭衣橱
    activeZone: 'personal',
    noCabinetText: '先创建一个衣橱 ›',
    saveText: '加入我的衣橱',
    // R27：有可用的上一件时才显示入口
    hasLastItem: false,
    // R26：待确认列表非空时进入批量模式
    items: [],
    processing: '',
    sheet: null,
    // R28：进入新建态时存在未过期草稿
    showDraft: false
  },

  onLoad(options) {
    this.alive = true;
    const editingId = options.id || '';
    const state = store.getState();
    let familyView = state.activeZone === 'family' && state.hasFamily === true;
    // 编辑态以单品归属区为准：从家庭单品详情进入时，即使当前是个人视图也按家庭区展示
    const editingItem = editingId ? store.getItem(editingId) : null;
    if (editingItem) {
      familyView = editingItem._zone === 'family';
    }
    this.familyView = familyView;
    const zone = familyView ? 'family' : 'personal';
    const wardrobes = store.getZoneWardrobes(zone);
    // 草稿 id 只生成一次：连续点击保存时按 id 幂等，不产生重复单品
    this.draftId = `c-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // 记录进入页面时的衣橱 id，用于返回时判断哪个是新建衣橱
    this.knownWardrobeIds = wardrobes.map((cabinet) => cabinet.id);

    if (editingItem) {
      const index = COLOR_OPTIONS.findIndex((color) => color.name === editingItem.color);
      const colorIndex = index >= 0 ? index : -1;
      this.editingItem = editingItem;
      wx.setNavigationBarTitle({ title: '编辑单品' });
      this.setData({
        isEditing: true,
        image: editingItem.image,
        name: editingItem.name,
        category: editingItem.category,
        colorIndex,
        colorName: editingItem.color || '',
        // 历史颜色不在新色板内时只展示原值，不预选
        hasColor: !!editingItem.color,
        legacyColor: index < 0 && !!editingItem.color,
        seasons: editingItem.seasons,
        seasonOptions: buildSeasonOptions(editingItem.seasons),
        brand: editingItem.brand,
        note: editingItem.note || '',
        wardrobeId: editingItem.wardrobeId,
        wardrobes,
        activeZone: familyView ? 'family' : 'personal',
        noCabinetText: familyView
          ? '家人还没有共享衣橱，请等待家人共享后再添加'
          : '先创建一个衣橱 ›',
        saveText: familyView ? '加入家庭衣橱' : '加入我的衣橱',
        canSave: true
      });
      return;
    }

    const defaultWardrobeId = wardrobes[0] ? wardrobes[0].id : '';
    // 基线：用于判断表单是否「有内容」
    this.defaultWardrobeId = defaultWardrobeId;
    this.setData({
      wardrobes,
      wardrobeId: defaultWardrobeId,
      activeZone: familyView ? 'family' : 'personal',
      noCabinetText: familyView
        ? '家人还没有共享衣橱，请等待家人共享后再添加'
        : '先创建一个衣橱 ›',
      saveText: familyView ? '加入家庭衣橱' : '加入我的衣橱'
    });
    this.refreshLastItem();
    // 先处理草稿提示：用户选择前不填充任何内容
    this.pendingDraft = draft.loadDraft();
    if (this.pendingDraft) {
      this.setData({ showDraft: true });
    }
  },

  onShow() {
    this.alive = true;
    // 裁切页异常返回（未回传结果）时按跳过该张处理
    if (this.pendingCrop) {
      const settle = this.pendingCrop;
      this.pendingCrop = null;
      settle('');
    }
    if (!this.shownOnce) {
      this.shownOnce = true;
      return;
    }
    this.refreshWardrobes();
  },

  // 新建态退出时写入本地草稿：只保留最近 1 条；恢复提示未选择前不改动草稿
  onUnload() {
    this.unloaded = true;
    if (this.data.isEditing || this.savedOk || this.pendingDraft) return;
    if (!this.hasContent()) {
      draft.clearDraft();
      return;
    }
    const data = this.data;
    const saved = draft.saveDraft(
      data.items.length
        ? { mode: 'batch', items: data.items.map((item) => this.pickItem(item)) }
        : {
            mode: 'single',
            form: {
              image: data.image,
              name: data.name,
              category: data.category,
              wardrobeId: data.wardrobeId,
              colorIndex: data.colorIndex,
              seasons: data.seasons,
              hasColor: data.hasColor,
              brand: data.brand,
              note: data.note
            }
          }
    );
    if (!saved) {
      console.warn('[AddClothing] 草稿写入失败');
    }
  },

  // 「有内容」：名称、图片、分类任一已填，或衣橱/颜色/季节/品牌/备注偏离默认值，或待确认列表非空
  hasContent() {
    const data = this.data;
    return (
      data.items.length > 0 ||
      hasText(data.name) ||
      !!data.image ||
      !!data.category ||
      (data.wardrobeId || '') !== (this.defaultWardrobeId || '') ||
      data.colorIndex >= 0 ||
      !isDefaultSeasons(data.seasons) ||
      hasText(data.brand) ||
      hasText(data.note)
    );
  },

  pickItem(item) {
    return {
      id: item.id,
      image: item.image,
      name: item.name,
      category: item.category,
      wardrobeId: item.wardrobeId,
      colorIndex: item.colorIndex,
      seasons: item.seasons,
      brand: item.brand
    };
  },

  // ---------- R28 草稿恢复 ----------

  // 继续填写：按草稿模式回填；草稿保留至保存成功或再次放弃
  handleDraftResume() {
    const pending = this.pendingDraft;
    this.pendingDraft = null;
    this.setData({ showDraft: false });
    if (!pending) return;
    wx.showLoading({ title: '恢复中', mask: true });
    if (pending.mode === 'batch') {
      this.resumeBatchDraft(pending.items);
      return;
    }
    const form = pending.form || {};
    draft.fileExists(form.image).then((usable) => {
      wx.hideLoading();
      const image = form.image || '';
      const colorIndex =
        Number.isInteger(form.colorIndex) && COLOR_OPTIONS[form.colorIndex] ? form.colorIndex : -1;
      const seasons = Array.isArray(form.seasons) ? form.seasons.slice() : DEFAULT_SEASONS.slice();
      this.setData({
        name: form.name || '',
        // 优先使用仍可读取的图片，失效则置空并提示
        image: usable ? image : '',
        category: CATEGORY_KEYS.indexOf(form.category) >= 0 ? form.category : '',
        colorIndex,
        colorName: colorIndex >= 0 ? COLOR_OPTIONS[colorIndex].name : '',
        hasColor: colorIndex >= 0,
        seasons,
        seasonOptions: buildSeasonOptions(seasons),
        brand: form.brand || '',
        note: form.note || '',
        wardrobeId: this.data.wardrobes.some((cabinet) => cabinet.id === form.wardrobeId)
          ? form.wardrobeId
          : this.data.wardrobeId,
        canSave: hasText(form.name) && !!CATEGORY_KEYS[form.category]
      });
      if (image && !usable) {
        wx.showToast({ title: '图片需重新选择', icon: 'none' });
      }
    });
  },

  // 放弃：立即删除草稿，页面保持空白
  handleDraftDiscard() {
    const pending = this.pendingDraft;
    this.pendingDraft = null;
    draft.clearDraft();
    this.setData({ showDraft: false });
    if (pending && pending.mode === 'batch') {
      (pending.items || []).forEach((item) => draft.removeLocalFile(item.image));
    }
  },

  resumeBatchDraft(list) {
    const source = Array.isArray(list) ? list : [];
    const tasks = source.map((saved) =>
      draft.fileExists(saved.image).then((usable) => ({ saved, usable: usable && !!saved.image }))
    );
    Promise.all(tasks).then((results) => {
      wx.hideLoading();
      let lost = false;
      const items = results.map(({ saved, usable }) => {
        const image = usable ? saved.image : '';
        if (!usable) lost = true;
        const colorIndex =
          Number.isInteger(saved.colorIndex) && COLOR_OPTIONS[saved.colorIndex] ? saved.colorIndex : -1;
        const seasons = Array.isArray(saved.seasons)
          ? saved.seasons.slice()
          : DEFAULT_SEASONS.slice();
        return Object.assign(createBatchItem(image), {
          id: saved.id,
          name: saved.name || '',
          category: CATEGORY_KEYS.indexOf(saved.category) >= 0 ? saved.category : '',
          wardrobeId: saved.wardrobeId || '',
          colorIndex,
          colorName: colorIndex >= 0 ? COLOR_OPTIONS[colorIndex].name : '',
          seasons,
          seasonOptions: buildSeasonOptions(seasons),
          brand: saved.brand || ''
        });
      });
      this.setData({ items, processing: '' });
      if (lost) {
        wx.showToast({ title: '图片需重新选择', icon: 'none' });
      }
    });
  },

  // 从添加衣橱页返回时刷新衣橱列表：保留已填表单与选中项，只更新衣橱数据
  refreshWardrobes() {
    // 衣橱范围跟随单品归属区：编辑态以最新单品所在区为准
    let zone = this.familyView === true ? 'family' : 'personal';
    let preferred = this.data.wardrobeId;
    if (this.editingItem) {
      const latest = store.getItem(this.editingItem.id);
      if (latest) {
        this.editingItem = latest;
        preferred = latest.wardrobeId;
        zone = latest._zone || zone;
      }
    }
    const wardrobes = store.getZoneWardrobes(zone);
    // 编辑态以最新单品归属为准，原衣橱被删除时按转移后的归属回退

    let wardrobeId = '';
    if (preferred && wardrobes.some((cabinet) => cabinet.id === preferred)) {
      wardrobeId = preferred;
    }
    if (!wardrobeId) {
      // 原无衣橱：自动选中刚创建的新衣橱；没有新衣橱时回落第一个
      const known = this.knownWardrobeIds || [];
      const created = wardrobes.filter((cabinet) => known.indexOf(cabinet.id) < 0);
      wardrobeId = created.length
        ? created[created.length - 1].id
        : wardrobes[0]
        ? wardrobes[0].id
        : '';
    }

    const patch = { wardrobes, wardrobeId };
    // 已被删除的衣橱不再出现在待确认条目里，保存时按「请选择衣橱」拦截
    if (this.data.items.length) {
      const ids = wardrobes.map((cabinet) => cabinet.id);
      patch.items = this.data.items.map((item) =>
        item.wardrobeId && ids.indexOf(item.wardrobeId) < 0
          ? Object.assign({}, item, { wardrobeId: '' })
          : item
      );
    }
    this.setData(patch);
    if (!this.data.isEditing) {
      this.refreshLastItem();
    }
  },

  // ---------- R27 复制上一件 ----------

  // 上一件：按 id 读取，读不到或不在当前视图时视为无上一件并清除记录
  refreshLastItem() {
    const zone = this.familyView ? 'family' : 'personal';
    const ref = draft.loadLastItem();
    const item = ref && ref.zone === zone ? store.getItem(ref.id) : null;
    if (item && item._zone === zone) {
      this.lastItem = item;
      this.setData({ hasLastItem: true });
      return;
    }
    if (ref) draft.clearLastItem();
    this.lastItem = null;
    this.setData({ hasLastItem: false });
  },

  copyLastItem() {
    if (this.copying || !this.lastItem) return;
    // 连点只执行一次带入
    this.copying = true;
    setTimeout(() => {
      this.copying = false;
    }, 600);
    const last = this.lastItem;
    const index = COLOR_OPTIONS.findIndex((color) => color.name === last.color);
    const wardrobes = this.data.wardrobes;
    // 衣橱已删除或当前视图不可见时回退为当前默认衣橱
    const wardrobeId = wardrobes.some((cabinet) => cabinet.id === last.wardrobeId)
      ? last.wardrobeId
      : this.data.wardrobeId;
    const category = CATEGORY_KEYS.indexOf(last.category) >= 0 ? last.category : '';
    const seasons = Array.isArray(last.seasons) ? last.seasons.slice() : [];
    this.setData(
      { nameFocus: false },
      () =>
        this.setData({
          // 名称清空并聚焦，图片不带入，备注清空
          name: '',
          image: '',
          category,
          wardrobeId,
          colorIndex: index,
          colorName: last.color || '',
          hasColor: !!last.color,
          // 历史颜色不在色板内：保留原值、不高亮
          legacyColor: index < 0 && !!last.color,
          seasons,
          seasonOptions: buildSeasonOptions(seasons),
          brand: last.brand || '',
          note: '',
          nameFocus: true,
          canSave: !!category
        })
    );
    wx.showToast({ title: '已带入上一件的信息', icon: 'none' });
  },

  // 保存成功后更新「上一件」记录
  recordLastItem(id) {
    const zone = store.getRecordZone('items', id) || (this.familyView ? 'family' : 'personal');
    draft.saveLastItem(id, zone);
  },

  // ---------- 单件选图 ----------

  // 直接调用选图，由微信在需要授权时挂起并触发隐私弹窗
  chooseImage(event) {
    this.pickImage(event.currentTarget.dataset.source);
  },

  // 图片区整块点击：未选图直接拉相机，已选图仅预览
  handleImageAreaTap() {
    if (this.data.image) {
      wx.previewImage({ urls: [this.data.image], current: this.data.image });
      return;
    }
    this.pickImage('camera');
  },

  // 已选图片文件失效时回落占位，点击可重新拍照
  handleImageError() {
    this.setData({ image: '' });
  },

  pickImage(source) {
    if (this.choosing) return;
    this.choosing = true;
    media
      .chooseImage(source)
      .then((result) => {
        this.choosing = false;
        if (result.status === 'needPrivacy') {
          this.pendingSource = source;
          this.setData({ showPrivacy: true });
          return;
        }
        this.applyPick(result);
      })
      .catch((error) => {
        console.error('[AddClothing] 选图失败:', error);
        this.choosing = false;
      });
  },

  applyPick(result) {
    if (result.status !== 'ok') {
      media.notifyFailure(result, '未获取到照片，可手动填写保存');
      return;
    }
    // 选图后必须进入裁切页，不允许跳过直接上传
    this.openCrop(result.file.tempFilePath);
  },

  // 跳转裁切页（单品 3:4），确认后回填裁切结果
  openCrop(src) {
    const that = this;
    wx.navigateTo({
      url: `/pages/image-crop/index?mode=item&src=${encodeURIComponent(src)}`,
      events: {
        cropResult(payload) {
          if (payload && payload.path) {
            that.setData({ image: payload.path });
          }
        }
      }
    });
  },

  // 批量裁切单张：确认返回裁切路径，取消或异常返回空串
  cropOne(src) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (path) => {
        if (settled) return;
        settled = true;
        this.pendingCrop = null;
        resolve(path || '');
      };
      this.pendingCrop = finish;
      wx.navigateTo({
        url: `/pages/image-crop/index?mode=item&src=${encodeURIComponent(src)}`,
        events: {
          cropResult(payload) {
            finish(payload && payload.path ? payload.path : '');
          },
          cropCancel() {
            finish('');
          }
        },
        fail: () => finish('')
      });
    });
  },

  // ---------- 隐私授权 ----------

  // 由 app.js 的隐私授权监听调用
  showPrivacyPopup() {
    this.setData({ showPrivacy: true });
  },

  // 点击同意后微信已记录授权，继续完成刚才被拦下的操作
  handlePrivacyAgree() {
    this.setData({ showPrivacy: false });
    const source = this.pendingSource;
    this.pendingSource = null;
    const fail = () => {
      this.choosing = false;
      wx.showToast({ title: '读取图片失败，请重试', icon: 'none' });
    };
    if (source === 'batch') {
      const count = this.pendingBatchCount;
      this.pendingBatchCount = 0;
      if (this.choosing) return;
      this.choosing = true;
      media.chooseAfterAgree('album', count).then(
        (result) => {
          this.choosing = false;
          this.handleBatchPick(result);
        },
        fail
      );
      return;
    }
    if (source === 'recrop') {
      if (this.choosing) return;
      this.choosing = true;
      media.chooseAfterAgree('album').then(
        (result) => {
          this.choosing = false;
          this.applyReCrop(result);
        },
        fail
      );
      return;
    }
    if (!source || this.choosing) return;
    this.choosing = true;
    media.chooseAfterAgree(source).then(
      (result) => {
        this.choosing = false;
        this.applyPick(result);
      },
      fail
    );
  },

  // 拒绝授权：原接口返回失败，降级为手动填写表单
  handlePrivacyDisagree() {
    this.pendingSource = null;
    this.pendingBatchCount = 0;
    this.setData({ showPrivacy: false });
  },

  // ---------- R26 相册批量导入 ----------

  startBatch() {
    if (this.choosing) return;
    const free = BATCH_LIMIT - this.data.items.length;
    if (free <= 0) {
      wx.showToast({ title: '待确认最多 20 件，请先保存或移除部分', icon: 'none', duration: 2000 });
      return;
    }
    const count = Math.min(BATCH_PICK_MAX, free);
    this.choosing = true;
    media
      .chooseImages('album', count)
      .then((result) => {
        this.choosing = false;
        if (result.status === 'needPrivacy') {
          this.pendingSource = 'batch';
          this.pendingBatchCount = count;
          this.setData({ showPrivacy: true });
          return;
        }
        this.handleBatchPick(result);
      })
      .catch((error) => {
        console.error('[AddClothing] 批量选图失败:', error);
        this.choosing = false;
        wx.showToast({ title: '读取图片失败，请重试', icon: 'none' });
      });
  },

  handleBatchPick(result) {
    if (!result || result.status === 'cancel' || result.status === 'needPrivacy') return;
    if (result.status === 'denied') {
      wx.showToast({
        title: '未获取到相册权限，请在设置中允许后重试',
        icon: 'none',
        duration: 2000
      });
      return;
    }
    if (result.status !== 'ok') {
      media.notifyFailure(result, '读取图片失败，请重试');
      return;
    }
    if (result.tooLarge) {
      wx.showToast({ title: '图片过大，请换一张', icon: 'none' });
    }
    const list = (result.files || []).map((file) => file.tempFilePath);
    if (!list.length) return;
    this.setData({ processing: `正在处理 0/${list.length}` });
    this.runBatch(list, 0);
  },

  // 按选择顺序逐张裁切，裁完即入列；中途退出页面则停止
  runBatch(list, index) {
    if (this.unloaded) return;
    if (index >= list.length) {
      this.setData({ processing: '' });
      return;
    }
    const next = () => {
      if (this.unloaded) return;
      this.setData({ processing: `正在处理 ${index + 1}/${list.length}` });
      // 等页面回到前台后再打开下一张裁切页
      setTimeout(() => this.runBatch(list, index + 1), 120);
    };
    this.cropOne(list[index])
      .then((path) => (path ? draft.keepFile(path) : ''))
      .then((file) => {
        if (this.unloaded) return;
        if (file) {
          this.appendBatchItem(file);
        } else {
          wx.showToast({ title: '已跳过这张图片', icon: 'none' });
        }
        next();
      })
      .catch((error) => {
        // 单张处理异常不能卡住整批：跳过并继续下一张
        console.error('[AddClothing] 批量图片处理失败:', error);
        if (this.unloaded) return;
        wx.showToast({ title: '已跳过这张图片', icon: 'none' });
        next();
      });
  },

  appendBatchItem(file) {
    const item = createBatchItem(file);
    // 默认衣橱：进入页面时当前视图的衣橱，无衣橱时为空
    item.wardrobeId = this.data.wardrobeId || '';
    this.setData({ items: this.data.items.concat([item]) });
  },

  updateBatchItem(index, patch) {
    this.setData({ [`items[${index}]`]: Object.assign({}, this.data.items[index], patch) });
  },

  handleBatchNameInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ [`items[${index}].name`]: event.detail.value });
  },

  handleBatchBrandInput(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.setData({ [`items[${index}].brand`]: event.detail.value });
  },

  selectBatchCabinet(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.updateBatchItem(index, { wardrobeId: event.currentTarget.dataset.id });
  },

  selectBatchCategory(event) {
    const index = Number(event.currentTarget.dataset.index);
    this.updateBatchItem(index, { category: event.currentTarget.dataset.key });
  },

  selectBatchColor(event) {
    const index = Number(event.currentTarget.dataset.index);
    const colorIndex = Number(event.currentTarget.dataset.color);
    // 单选且可取消：再次点击已选颜色即清空
    const picked = colorIndex === this.data.items[index].colorIndex ? -1 : colorIndex;
    this.updateBatchItem(index, {
      colorIndex: picked,
      colorName: picked >= 0 ? COLOR_OPTIONS[picked].name : ''
    });
  },

  toggleBatchSeason(event) {
    const index = Number(event.currentTarget.dataset.index);
    const season = event.currentTarget.dataset.season;
    const seasons = this.data.items[index].seasons.slice();
    const at = seasons.indexOf(season);
    if (at >= 0) {
      seasons.splice(at, 1);
    } else {
      seasons.push(season);
    }
    this.updateBatchItem(index, { seasons, seasonOptions: buildSeasonOptions(seasons) });
  },

  removeBatchItem(event) {
    const index = Number(event.currentTarget.dataset.index);
    const target = this.data.items[index];
    if (!target) return;
    draft.removeLocalFile(target.image);
    this.setData({ items: this.data.items.filter((item) => item.id !== target.id) });
    wx.showToast({ title: '已移除', icon: 'none' });
  },

  // 已有图片时点击缩略图预览
  previewBatchImage(event) {
    const item = this.data.items[Number(event.currentTarget.dataset.index)];
    if (item && item.image) {
      wx.previewImage({ urls: [item.image], current: item.image });
    }
  },

  // 图片失效的条目：重新选图并裁切
  retryBatchImage(event) {
    if (this.choosing) return;
    this.reCropIndex = Number(event.currentTarget.dataset.index);
    this.choosing = true;
    media
      .chooseImage('album')
      .then((result) => {
        this.choosing = false;
        if (result.status === 'needPrivacy') {
          this.pendingSource = 'recrop';
          this.setData({ showPrivacy: true });
          return;
        }
        this.applyReCrop(result);
      })
      .catch((error) => {
        console.error('[AddClothing] 重新选图失败:', error);
        this.choosing = false;
      });
  },

  applyReCrop(result) {
    if (!result || result.status !== 'ok') {
      if (result && result.status !== 'cancel' && result.status !== 'needPrivacy') {
        media.notifyFailure(result, '读取图片失败，请重试');
      }
      return;
    }
    const index = this.reCropIndex;
    this.cropOne(result.file.tempFilePath)
      .then((path) => (path ? draft.keepFile(path) : ''))
      .then((file) => {
        const item = this.data.items[index];
        if (!file || !item) return;
        draft.removeLocalFile(item.image);
        this.updateBatchItem(index, { image: file, needsImage: false });
      });
  },

  // ---------- 统一设置 ----------

  openWardrobeSheet() {
    const wardrobes = this.data.wardrobes;
    if (!wardrobes.length) {
      wx.showToast({ title: this.data.noCabinetText.replace(' ›', ''), icon: 'none', duration: 2000 });
      return;
    }
    this.setData({
      sheet: {
        type: 'wardrobe',
        title: '统一设置衣橱',
        options: wardrobes
          .map((cabinet) => ({ key: cabinet.id, label: cabinet.name }))
          .concat([{ key: '__create__', label: this.data.noCabinetText }])
      }
    });
  },

  openCategorySheet() {
    this.setData({
      sheet: {
        type: 'category',
        title: '统一设置分类',
        options: this.data.categories.map((item) => ({ key: item.key, label: item.label }))
      }
    });
  },

  pickSheetOption(event) {
    const key = event.currentTarget.dataset.key;
    const sheet = this.data.sheet;
    if (!sheet) return;
    if (key === '__create__') {
      this.setData({ sheet: null });
      this.goCreateCabinet();
      return;
    }
    // 覆盖全部条目（含已单独改过的条目）
    const items = this.data.items.map((item) =>
      sheet.type === 'wardrobe'
        ? Object.assign({}, item, { wardrobeId: key })
        : Object.assign({}, item, { category: key })
    );
    this.setData({ items, sheet: null });
    wx.showToast({ title: `已应用到全部 ${items.length} 件`, icon: 'none' });
  },

  closeSheet() {
    this.setData({ sheet: null });
  },

  // ---------- 单件表单 ----------

  handleNameInput(event) {
    this.setData({ name: event.detail.value }, () => this.updateCanSave());
  },

  handleBrandInput(event) {
    this.setData({ brand: event.detail.value });
  },

  handleNoteInput(event) {
    this.setData({ note: event.detail.value });
  },

  selectCabinet(event) {
    this.setData({ wardrobeId: event.currentTarget.dataset.id });
  },

  selectCategory(event) {
    this.setData({ category: event.currentTarget.dataset.key }, () => this.updateCanSave());
  },

  selectColor(event) {
    const index = Number(event.currentTarget.dataset.index);
    // 单选且可取消：再次点击已选颜色即清空
    const colorIndex = index === this.data.colorIndex ? -1 : index;
    this.setData({
      colorIndex,
      colorName: colorIndex >= 0 ? COLOR_OPTIONS[colorIndex].name : '',
      hasColor: colorIndex >= 0,
      // 一旦重新选择颜色，历史颜色不再保留
      legacyColor: false
    });
  },

  toggleSeason(event) {
    const season = event.currentTarget.dataset.season;
    const seasons = this.data.seasons.slice();
    const index = seasons.indexOf(season);
    if (index >= 0) {
      seasons.splice(index, 1);
    } else {
      seasons.push(season);
    }
    this.setData({
      seasons,
      seasonOptions: buildSeasonOptions(seasons)
    });
  },

  updateCanSave() {
    this.setData({ canSave: hasText(this.data.name) && this.data.category !== '' });
  },

  goCreateCabinet() {
    wx.navigateTo({ url: '/pages/add-wardrobe/index' });
  },

  // ---------- 保存 ----------

  handleSave() {
    if (this.data.items.length) {
      this.saveBatch();
      return;
    }
    if (this.saving) return;
    const { name, category, image, seasons, brand, note, wardrobeId, colorIndex, wardrobes } = this.data;
    if (!name.trim()) {
      wx.showToast({ title: '请填写名称', icon: 'none' });
      return;
    }
    if (!category) {
      wx.showToast({ title: '请选择分类', icon: 'none' });
      return;
    }

    const targetWardrobeId = wardrobeId || (wardrobes[0] ? wardrobes[0].id : '');
    if (!targetWardrobeId) {
      wx.showToast({ title: this.data.noCabinetText.replace(' ›', ''), icon: 'none', duration: 2000 });
      return;
    }

    // 颜色选填：未选时为空；编辑历史颜色且未重新选择时保留原值
    const editingItem = this.editingItem;
    const selectedColor = colorIndex >= 0 ? COLOR_OPTIONS[colorIndex] : null;
    let colorName = selectedColor ? selectedColor.name : '';
    let colorHex = selectedColor ? selectedColor.hex : '';
    if (!selectedColor && editingItem && this.data.legacyColor) {
      colorName = editingItem.color || '';
      colorHex = editingItem.colorHex || '';
    }
    // 保存未完成前展示加载动画，避免重复提交
    this.saving = true;
    wx.showLoading({ title: editingItem ? '保存中' : '添加中', mask: true });
    // 文字先校验；命中违规中止保存
    security
      .checkTexts([
        { key: 'name', content: name },
        { key: 'brand', content: brand },
        { key: 'note', content: note }
      ])
      .then((result) => {
        if (result.risky.length) {
          wx.hideLoading();
          this.saving = false;
          wx.showToast({ title: security.BLOCKED_TIP, icon: 'none' });
          return null;
        }
        return store.saveImage(image).then((savedImage) => {
          const finalImage = savedImage || '';
          const pending = store.isLocalImagePath(finalImage);
          const payload = {
            id: editingItem ? editingItem.id : this.draftId,
            name: name.trim(),
            category,
            color: colorName,
            colorHex,
            // 季节可全部取消：不填即表示不限季节
            seasons,
            image: finalImage,
            brand: brand.trim(),
            favorite: editingItem ? !!editingItem.favorite : false,
            addedAt: editingItem ? editingItem.addedAt : formatYMD(),
            wardrobeId: targetWardrobeId,
            note: note.trim() || undefined,
            syncState: pending ? 'pending' : 'synced'
          };

          if (editingItem) {
            store.updateItem(payload);
          } else {
            store.addItem(payload);
          }
          // 保存成功：清除草稿并更新「上一件」
          draft.clearDraft();
          this.recordLastItem(payload.id);
          this.savedOk = true;
          wx.hideLoading();
          if (pending) {
            wx.showToast({ title: '已保存到本机，稍后自动同步', icon: 'none' });
          } else if (editingItem) {
            wx.showToast({ title: '修改已保存', icon: 'success', duration: 800 });
          } else {
            wx.showToast({ title: '已加入衣橱', icon: 'success', duration: 800 });
          }
          setTimeout(() => wx.navigateBack(), 800);
        });
      })
      .catch((error) => {
        console.error('[AddClothing] 保存失败:', error);
        wx.hideLoading();
        this.saving = false;
        wx.showToast({ title: '保存失败，请重试', icon: 'none' });
      });
  },

  // 批量保存：逐条校验（图片 → 名称 → 分类 → 衣橱），全部合法才整批保存
  saveBatch() {
    if (this.saving) return;
    const items = this.data.items;
    const wardrobeIds = this.data.wardrobes.map((cabinet) => cabinet.id);
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      let tip = '';
      if (!item.image) {
        tip = '请选择图片';
      } else if (!hasText(item.name)) {
        tip = '请填写名称';
      } else if (!item.category) {
        tip = '请选择分类';
      } else if (!item.wardrobeId || wardrobeIds.indexOf(item.wardrobeId) < 0) {
        tip = '请选择衣橱';
      }
      if (tip) {
        wx.pageScrollTo({ selector: `#batch-${item.id}`, duration: 200, fail: () => {} });
        wx.showToast({ title: `第 ${i + 1} 件：${tip}`, icon: 'none' });
        return;
      }
    }

    this.saving = true;
    wx.showLoading({ title: '保存中', mask: true });
    const texts = [];
    items.forEach((item, index) => {
      texts.push({ key: `name${index}`, content: item.name });
      texts.push({ key: `brand${index}`, content: item.brand });
    });
    security
      .checkTexts(texts)
      .then((result) => {
        if (result.risky.length) {
          wx.hideLoading();
          this.saving = false;
          wx.showToast({ title: security.BLOCKED_TIP, icon: 'none' });
          return;
        }
        // 批量不提供备注输入，保存时备注为空
        const payloads = items.map((item) => ({
          id: item.id,
          name: item.name.trim(),
          category: item.category,
          color: item.colorIndex >= 0 ? COLOR_OPTIONS[item.colorIndex].name : '',
          colorHex: item.colorIndex >= 0 ? COLOR_OPTIONS[item.colorIndex].hex : '',
          seasons: item.seasons.slice(),
          image: item.image,
          brand: item.brand.trim(),
          addedAt: formatYMD(),
          wardrobeId: item.wardrobeId,
          syncState: store.isLocalImagePath(item.image) ? 'pending' : 'synced'
        }));
        try {
          // 整批一次本地写入、一次同步；写入失败时数据层已恢复备份
          store.addItems(payloads);
        } catch (error) {
          console.error('[AddClothing] 批量保存失败:', error);
          wx.hideLoading();
          this.saving = false;
          wx.showToast({ title: '保存失败，请重试', icon: 'none' });
          return;
        }
        draft.clearDraft();
        this.recordLastItem(payloads[payloads.length - 1].id);
        this.saving = false;
        wx.hideLoading();
        // 清空待确认列表，恢复单件表单
        this.setData({ items: [], processing: '', sheet: null });
        wx.showToast({ title: `已添加 ${payloads.length} 件单品`, icon: 'success', duration: 1500 });
        this.uploadBatchImages(payloads);
      })
      .catch((error) => {
        console.error('[AddClothing] 批量保存异常:', error);
        wx.hideLoading();
        this.saving = false;
        wx.showToast({ title: '保存失败，请重试', icon: 'none' });
      });
  },

  // 图片排队上传（并发 ≤5），不阻塞整批保存；上传失败的保留本地路径并标记未同步
  uploadBatchImages(payloads) {
    const queue = payloads.filter((payload) => store.isLocalImagePath(payload.image));
    if (!queue.length) return;
    let cursor = 0;
    let active = 0;
    let updates = [];
    const flush = () => {
      if (!updates.length) return;
      // 先回填云端图片，再删除已上传成功的本地副本；上传失败的保留，供稍后同步重试
      store.applyItemImages(updates);
      updates.forEach((entry) => {
        if (entry.uploaded) draft.removeLocalFile(entry.localImage);
      });
      updates = [];
    };
    const run = () => {
      if (cursor >= queue.length && active === 0) {
        flush();
        return;
      }
      while (active < UPLOAD_CONCURRENCY && cursor < queue.length) {
        const payload = queue[cursor];
        cursor += 1;
        active += 1;
        store
          .saveImage(payload.image)
          .then((saved) => {
            const done = !!saved && !store.isLocalImagePath(saved);
            updates.push({ id: payload.id, image: done ? saved : payload.image, localImage: payload.image, uploaded: done });
          })
          .catch((error) => {
            console.error('[AddClothing] 批量图片上传失败:', error);
            updates.push({ id: payload.id, image: payload.image, localImage: payload.image, uploaded: false });
          })
          .then(() => {
            active -= 1;
            if (updates.length >= UPLOAD_CONCURRENCY) flush();
            run();
          });
      }
    };
    run();
  },

  noop() {}
});
