const store = require('../../utils/store');
const { pickLookCover } = require('../../utils/look');

Page({
  data: {
    notFound: false,
    look: null,
    title: '',
    cover: '',
    favorite: false,
    pendingCover: false,
    items: [],
    validCount: 0
  },

  onLoad(options) {
    this.lookId = (options && options.id) || '';
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    const look = store.getLook(this.lookId);
    if (!look) {
      this.setData({ notFound: true, look: null });
      return;
    }

    const state = store.getState();
    const byId = new Map(state.items.map((item) => [item.id, item]));
    const items = (look.itemIds || []).map((itemId) => {
      const item = byId.get(itemId);
      if (!item) {
        return { id: itemId, name: '单品已删除', image: '', missing: true };
      }
      return { id: item.id, name: item.name, image: item.image, missing: false };
    });

    this.setData({
      notFound: false,
      look: { id: look.id },
      title: look.name,
      cover: pickLookCover(look, state.items),
      favorite: look.favorite === true,
      pendingCover: look.syncState === 'pending' && !!look.cover,
      items,
      validCount: items.filter((item) => !item.missing).length
    });
  },

  toggleFavorite() {
    if (!this.data.look) return;
    store.toggleLookFavorite(this.lookId);
    this.refresh();
  },

  // 更换封面：拍照/相册 → 4:5 裁切 → 回填并上传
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
        console.error('[OutfitDetail] 获取封面照片失败:', error);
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
            that.applyCover(payload.path);
          }
        }
      }
    });
  },

  applyCover(localPath) {
    if (this.uploadingCover) return;
    this.uploadingCover = true;
    const lookId = this.lookId;
    // 先展示本地图并标记未同步，上传成功后再替换为云文件
    store.setLookCover(lookId, localPath);
    this.refresh();
    wx.showLoading({ title: '上传中', mask: true });
    store.saveImage(localPath).then((saved) => {
      wx.hideLoading();
      this.uploadingCover = false;
      if (saved && saved !== localPath) {
        store.setLookCover(lookId, saved);
        this.refresh();
        return;
      }
      wx.showToast({ title: '封面未同步，稍后自动重试', icon: 'none' });
    });
  },

  goItem(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: `/pages/clothing-detail/index?id=${id}` });
  },

  goEdit() {
    if (!this.data.look) return;
    wx.navigateTo({ url: `/pages/build-look/index?id=${this.data.look.id}` });
  },

  handleDelete() {
    if (this.deleting) return;
    const look = this.data.look;
    if (!look) return;
    this.deleting = true;
    wx.showModal({
      title: '删除搭配',
      content: `确定删除「${this.data.title}」吗？单品不会从衣橱中删除。`,
      confirmText: '删除',
      confirmColor: '#f53f3f',
      success: (res) => {
        if (!res.confirm) {
          this.deleting = false;
          return;
        }
        store.removeLook(look.id);
        wx.showToast({ title: '已删除', icon: 'none' });
        setTimeout(() => wx.navigateBack(), 500);
      },
      fail: () => {
        this.deleting = false;
      }
    });
  },

  goBack() {
    wx.navigateBack();
  }
});
