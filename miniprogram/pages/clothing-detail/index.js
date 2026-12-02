const store = require('../../utils/store');
const { CATEGORY_META } = require('../../utils/category');
const { pickLookCover, FALLBACK_COVER } = require('../../utils/look');

Page({
  data: {
    id: '',
    notFound: false,
    item: null,
    seasonText: '',
    infoCompact: false,
    categoryLabel: '',
    categoryIcon: '',
    cabinetName: '未分配',
    favorite: false,
    // 主图加载失败时展示「图片不可用」占位
    imageError: false,
    // 删除前提示：被搭配引用时展示自定义弹窗
    showDeleteModal: false,
    deleteTitle: '',
    deleteLookCount: 0,
    deleteLookName: '',
    deleteLookCover: '',
    // 分享只读形态（R50）：无喜欢、编辑、转移、删除与备注
    shareMode: false
  },

  onLoad(options) {
    if (options.mode === 'share') {
      this.initShareMode();
      return;
    }
    this.setData({ id: options.id || '' });
  },

  onShow() {
    // 只读形态的数据由预览页传入，不读取衣橱数据
    if (this.shareMode) return;
    this.refresh();
  },

  // 分享只读形态：数据经 eventChannel 传入，不写入本地或云端
  initShareMode() {
    this.shareMode = true;
    if (wx.hideShareMenu) wx.hideShareMenu();
    this.setData({ shareMode: true });
    const channel = this.getOpenerEventChannel && this.getOpenerEventChannel();
    if (!channel || !channel.on) {
      this.setData({ notFound: true });
      return;
    }
    channel.on('shareItem', (payload) => this.renderShareItem(payload));
  },

  renderShareItem(item) {
    if (!item || !item.name) {
      this.setData({ notFound: true });
      return;
    }
    const meta = CATEGORY_META[item.category];
    const seasons = Array.isArray(item.seasons) ? item.seasons : [];
    const seasonText = seasons.filter((season) => typeof season === 'string' && season).join('、');
    this.setData({
      notFound: false,
      item: {
        name: item.name,
        image: item.image || '',
        brand: item.brand || '',
        color: item.color || ''
      },
      seasonText,
      infoCompact: seasonText.length > 6 || String(item.color || '').length > 6,
      categoryLabel: meta ? meta.label : '',
      categoryIcon: meta ? meta.icon : ''
    });
  },

  refresh() {
    // 单品可能属于个人区或家庭区：按归属查找，跨区入口进入也能正常展示
    const item = store.getItem(this.data.id);
    if (!item) {
      this.setData({ notFound: true, item: null, seasonText: '', infoCompact: false });
      return;
    }
    const cabinet = item.wardrobeId ? store.getCabinet(item.wardrobeId) : null;
    const meta = CATEGORY_META[item.category];
    // 季节按存储顺序用顿号连接为一段文字；非法项忽略，空数组或缺失时整列隐藏
    const seasons = Array.isArray(item.seasons) ? item.seasons : [];
    const seasonText = seasons.filter((season) => typeof season === 'string' && season).join('、');
    // 季节可多选（最多「春、夏、秋、冬」7 个字）：季节或颜色超过 6 个字时，等分列宽放不下，
    // 三列文字统一降为 28rpx（保持同字号），保证完整显示；短数据保持 32rpx
    const infoCompact = seasonText.length > 6 || String(item.color || '').length > 6;
    this.setData({
      notFound: false,
      item,
      imageError: false,
      seasonText,
      infoCompact,
      favorite: !!item.favorite,
      categoryLabel: meta ? meta.label : '',
      categoryIcon: meta ? meta.icon : '',
      cabinetName: cabinet ? cabinet.name : '未分配'
    });
  },

  toggleFavorite() {
    const favorite = store.toggleFavorite(this.data.item.id);
    wx.showToast({ title: favorite ? '已标记喜欢' : '已取消喜欢', icon: 'none' });
    this.refresh();
  },

  goEdit() {
    wx.navigateTo({ url: `/pages/add-clothing/index?id=${this.data.item.id}` });
  },

  handleTransfer() {
    const item = this.data.item;
    // 转移目标只取单品所在归属区的衣橱，避免把家庭单品移到个人衣橱
    const wardrobes = store.getZoneWardrobes(item._zone);
    if (wardrobes.length < 2) {
      wx.showToast({ title: '只有一个衣橱，先去添加更多衣橱吧', icon: 'none' });
      return;
    }
    const that = this;
    wx.showActionSheet({
      itemList: wardrobes.map((wardrobe) => wardrobe.name),
      success(res) {
        const target = wardrobes[res.tapIndex];
        if (!target) {
          return;
        }
        if (target.id === item.wardrobeId) {
          wx.showToast({ title: '已经在这个衣橱里了', icon: 'none' });
          return;
        }
        store.moveItem(item.id, target.id);
        wx.showToast({ title: `已转移到${target.name}`, icon: 'none' });
        that.refresh();
      },
      fail(error) {
        console.info('[ClothingDetail] 转移衣橱取消或失败:', error);
      }
    });
  },

  handleDelete() {
    if (this.deleting) return;
    const item = this.data.item;
    if (!item) return;
    // 引用统计跨两区去重：家庭搭配引用个人单品时同样提示
    const looks = store.getLooksByItem(item.id);

    if (!looks.length) {
      this.deleting = true;
      wx.showModal({
        title: '删除单品',
        content: `确定要从衣橱中删除「${item.name}」吗？`,
        confirmText: '删除',
        confirmColor: '#f53f3f',
        success: (res) => {
          if (!res.confirm) {
            this.deleting = false;
            return;
          }
          this.finishDelete();
        },
        fail: () => {
          this.deleting = false;
        }
      });
      return;
    }

    // 被搭配引用：1 套展示缩略图与搭配名，2 套及以上只显示数量
    const first = looks[0];
    this.setData({
      showDeleteModal: true,
      deleteLookCount: looks.length,
      deleteTitle:
        looks.length === 1 ? '删除单品' : `这件单品还在 ${looks.length} 套搭配里`,
      deleteLookName: first.name || '未命名搭配',
      deleteLookCover: pickLookCover(first, store.getLookPickerItems())
    });
  },

  handleDeleteCancel() {
    if (this.deleting) return;
    this.setData({ showDeleteModal: false });
  },

  handleDeleteConfirm() {
    if (this.deleting) return;
    this.deleting = true;
    this.finishDelete();
  },

  // 删除只移除单品本身，不改动任何搭配；搭配里保留「单品已删除」占位
  finishDelete() {
    const item = this.data.item;
    if (!item) {
      this.deleting = false;
      this.setData({ showDeleteModal: false });
      return;
    }
    this.setData({ showDeleteModal: false });
    store.removeItem(item.id);
    wx.showToast({ title: '已删除', icon: 'none' });
    setTimeout(() => wx.navigateBack(), 500);
  },

  handleDeleteCoverError() {
    if (this.data.deleteLookCover !== FALLBACK_COVER) {
      this.setData({ deleteLookCover: FALLBACK_COVER });
    }
  },

  handleImageError() {
    console.warn('[ClothingDetail] 主图加载失败:', this.data.item && this.data.item.image);
    this.setData({ imageError: true });
  },

  noop() {},

  goBack() {
    wx.navigateBack();
  }
});
