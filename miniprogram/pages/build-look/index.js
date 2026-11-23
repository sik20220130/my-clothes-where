const store = require('../../utils/store');
const { formatYMD } = require('../../utils/date');

const SLOTS = [
  { key: 'top', label: '上装', icon: 'top', categories: ['top', 'dress'] },
  { key: 'bottom', label: '下装', icon: 'bottom', categories: ['bottom'] },
  { key: 'outer', label: '外套', icon: 'outer', categories: ['outer'] },
  { key: 'shoes', label: '鞋履', icon: 'shoes', categories: ['shoes'] },
  { key: 'extra', label: '饰品', icon: 'accessory', categories: ['bag', 'accessory'] }
];

Page({
  data: {
    slots: SLOTS,
    activeSlot: 'top',
    lookName: '',
    cover: '',
    boardSlots: [],
    selectedCount: 0,
    pickerItems: [],
    saveDisabled: true,
    saving: false
  },

  onLoad(options) {
    this.items = store.getSortedItems();
    this.selected = {};
    // 草稿 id 只生成一次：连续点击保存时按 id 幂等，不产生重复搭配
    this.draftId = `look-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const editingLook = options && options.id ? store.getLook(options.id) : null;
    if (editingLook) {
      this.editingLook = editingLook;
      wx.setNavigationBarTitle({ title: '编辑搭配' });
      (editingLook.itemIds || []).forEach((id) => {
        const item = this.items.find((it) => it.id === id);
        if (!item) return;
        const slot = SLOTS.find((current) => current.categories.indexOf(item.category) >= 0);
        if (slot && !this.selected[slot.key]) {
          this.selected[slot.key] = id;
        }
      });
      this.setData({
        lookName: editingLook.name || '',
        cover: editingLook.cover || ''
      });
    }
    this.syncView();
  },

  syncView() {
    const items = this.items;
    const selected = this.selected;
    const activeSlot = this.data.activeSlot;
    const activeMeta = SLOTS.find((slot) => slot.key === activeSlot) || SLOTS[0];

    const boardSlots = SLOTS.map((slot) => {
      const id = selected[slot.key];
      const item = id ? items.find((it) => it.id === id) : null;
      return {
        key: slot.key,
        label: slot.label,
        icon: slot.icon,
        image: item ? item.image : ''
      };
    });

    const pickerItems = items
      .filter((item) => activeMeta.categories.indexOf(item.category) >= 0)
      .map((item) => ({
        id: item.id,
        name: item.name,
        image: item.image,
        active: selected[activeSlot] === item.id
      }));

    const selectedCount = SLOTS.filter((slot) => selected[slot.key]).length;

    this.setData({
      boardSlots,
      pickerItems,
      selectedCount,
      saveDisabled: selectedCount < 2
    });
  },

  handleSlotTap(event) {
    const key = event.currentTarget.dataset.key;
    if (this.selected[key]) {
      delete this.selected[key];
      this.syncView();
      return;
    }
    this.setData({ activeSlot: key }, () => this.syncView());
  },

  selectSlotTab(event) {
    this.setData({ activeSlot: event.currentTarget.dataset.key }, () => this.syncView());
  },

  handlePickerSelect(event) {
    const id = event.currentTarget.dataset.id;
    const activeSlot = this.data.activeSlot;
    this.selected[activeSlot] = this.selected[activeSlot] === id ? undefined : id;
    if (!this.selected[activeSlot]) {
      delete this.selected[activeSlot];
    }
    this.syncView();
  },

  handleNameInput(event) {
    this.setData({ lookName: event.detail.value });
  },

  // 添加/更换封面：拍照或相册 → 4:5 裁切 → 回填
  chooseCover() {
    if (this.choosing) return;
    this.choosing = true;
    const that = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album', 'camera'],
      sizeType: ['compressed'],
      success(res) {
        that.choosing = false;
        if (res.tempFiles && res.tempFiles.length > 0) {
          that.openCrop(res.tempFiles[0].tempFilePath);
        }
      },
      fail(error) {
        that.choosing = false;
        console.error('[BuildLook] 获取封面照片失败:', error);
      }
    });
  },

  openCrop(src) {
    const that = this;
    wx.navigateTo({
      url: `/pages/image-crop/index?mode=look&src=${encodeURIComponent(src)}`,
      events: {
        cropResult(payload) {
          if (payload && payload.path) {
            that.setData({ cover: payload.path });
          }
        }
      }
    });
  },

  handleSave() {
    if (this.data.saving) return;
    const selectedItems = SLOTS.map((slot) => this.selected[slot.key])
      .filter(Boolean)
      .map((id) => this.items.find((item) => item.id === id))
      .filter(Boolean);

    if (selectedItems.length < 2) {
      wx.showToast({ title: '至少选择 2 件单品', icon: 'none' });
      return;
    }

    // 名称可留空：留空自动命名「我的搭配N」，重名（忽略大小写与首尾空格）拦截
    const resolved = store.resolveLookName(
      this.data.lookName,
      this.editingLook ? this.editingLook.id : ''
    );
    if (!resolved.ok) {
      wx.showToast({ title: '已存在同名搭配', icon: 'none' });
      return;
    }
    const name = resolved.name;
    const itemIds = selectedItems.map((item) => item.id);
    const cover = this.data.cover;

    // 校验通过后立即锁定按钮并展示加载动画，避免网络慢时连续点击重复写入
    this.setData({ saving: true });
    wx.showLoading({ title: '保存中', mask: true });

    const finalize = (finalCover) => {
      wx.hideLoading();
      if (this.editingLook) {
        store.updateLook({ id: this.editingLook.id, name, itemIds, cover: finalCover });
        wx.showToast({ title: '搭配已更新', icon: 'success', duration: 800 });
      } else {
        store.addLook({
          id: this.draftId,
          name,
          itemIds,
          cover: finalCover,
          createdAt: formatYMD()
        });
        wx.showToast({ title: '搭配已保存', icon: 'success', duration: 800 });
      }
      setTimeout(() => wx.navigateBack(), 800);
    };

    // 本地封面先走压缩上传队列，失败则保留本地路径并标记未同步
    if (cover && store.isLocalImagePath(cover)) {
      store
        .saveImage(cover)
        .then((saved) => {
          finalize(saved || cover);
        })
        .catch((error) => {
          console.error('[BuildLook] 保存失败:', error);
          wx.hideLoading();
          this.setData({ saving: false });
          wx.showToast({ title: '保存失败，请重试', icon: 'none' });
        });
      return;
    }

    finalize(cover || '');
  }
});
