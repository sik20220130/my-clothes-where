const store = require('../../utils/store');
const security = require('../../utils/security');
const media = require('../../utils/media');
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

Page({
  data: {
    isEditing: false,
    image: '',
    name: '',
    category: '',
    colorIndex: -1,
    seasons: [DEFAULT_SEASON],
    brand: '',
    note: '',
    wardrobeId: '',
    wardrobes: [],
    categories: CATEGORY_LIST.filter((item) => item.key !== 'all'),
    colorOptions: COLOR_OPTIONS,
    seasonOptions: SEASON_LIST.map((name) => ({ name, active: name === DEFAULT_SEASON })),
    colorName: '',
    hasColor: false,
    legacyColor: false,
    canSave: false,
    showPrivacy: false,
    // 衣橱可选范围随当前视图：我的衣橱 / 家庭衣橱
    activeZone: 'personal',
    noCabinetText: '先创建一个衣橱 ›',
    saveText: '加入我的衣橱'
  },

  onLoad(options) {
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
        seasonOptions: SEASON_LIST.map((name) => ({
          name,
          active: editingItem.seasons.indexOf(name) >= 0
        })),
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

    this.setData({
      wardrobes,
      wardrobeId: wardrobes[0] ? wardrobes[0].id : '',
      activeZone: familyView ? 'family' : 'personal',
      noCabinetText: familyView
        ? '家人还没有共享衣橱，请等待家人共享后再添加'
        : '先创建一个衣橱 ›',
      saveText: familyView ? '加入家庭衣橱' : '加入我的衣橱'
    });
  },

  // 从添加衣橱页返回时刷新衣橱列表：保留已填表单与选中项，只更新衣橱数据
  onShow() {
    if (!this.shownOnce) {
      this.shownOnce = true;
      return;
    }
    this.refreshWardrobes();
  },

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

    this.setData({ wardrobes, wardrobeId });
  },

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
    media.chooseImage(source).then((result) => {
      this.choosing = false;
      if (result.status === 'needPrivacy') {
        this.pendingSource = source;
        this.setData({ showPrivacy: true });
        return;
      }
      this.applyPick(result);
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

  // 由 app.js 的隐私授权监听调用
  showPrivacyPopup() {
    this.setData({ showPrivacy: true });
  },

  // 点击同意后微信已记录授权，继续完成刚才被拦下的选图
  handlePrivacyAgree() {
    this.setData({ showPrivacy: false });
    const source = this.pendingSource;
    this.pendingSource = null;
    if (!source || this.choosing) return;
    this.choosing = true;
    media.chooseAfterAgree(source).then((result) => {
      this.choosing = false;
      this.applyPick(result);
    });
  },

  // 拒绝授权：原接口返回失败，降级为手动填写表单
  handlePrivacyDisagree() {
    this.pendingSource = null;
    this.setData({ showPrivacy: false });
  },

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
      seasonOptions: SEASON_LIST.map((name) => ({ name, active: seasons.indexOf(name) >= 0 }))
    });
  },

  updateCanSave() {
    this.setData({ canSave: this.data.name.trim().length > 0 && this.data.category !== '' });
  },

  goCreateCabinet() {
    wx.navigateTo({ url: '/pages/add-wardrobe/index' });
  },

  handleSave() {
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
    // 文字先送审；命中违规中止保存，检测异常按放行处理
    security
      .checkTexts(
        [
          { key: 'name', content: name },
          { key: 'brand', content: brand },
          { key: 'note', content: note }
        ],
        3
      )
      .then((result) => {
        if (result.risky.length) {
          wx.hideLoading();
          this.saving = false;
          wx.showToast({ title: security.BLOCKED_TIP, icon: 'none' });
          return;
        }
        store.saveImage(image).then((savedImage) => {
          wx.hideLoading();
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
          if (pending) {
            wx.showToast({ title: '已保存到本机，稍后自动同步', icon: 'none' });
          } else if (editingItem) {
            wx.showToast({ title: '修改已保存', icon: 'success', duration: 800 });
          } else {
            wx.showToast({ title: '已加入衣橱', icon: 'success', duration: 800 });
          }
          setTimeout(() => wx.navigateBack(), 800);
        }).catch((error) => {
          console.error('[AddClothing] 保存失败:', error);
          wx.hideLoading();
          this.saving = false;
          wx.showToast({ title: '保存失败，请重试', icon: 'none' });
        });
      });
  }
});
