const store = require('../../utils/store');
const { CATEGORY_META } = require('../../utils/category');
const { pickLookCover, FALLBACK_COVER } = require('../../utils/look');

Page({
  data: {
    id: '',
    notFound: false,
    item: null,
    categoryLabel: '',
    categoryIcon: '',
    cabinetName: '未分配',
    favorite: false,
    // 删除前提示：被搭配引用时展示自定义弹窗
    showDeleteModal: false,
    deleteTitle: '',
    deleteLookCount: 0,
    deleteLookName: '',
    deleteLookCover: ''
  },

  onLoad(options) {
    this.setData({ id: options.id || '' });
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    const state = store.getState();
    const item = state.items.find((clothing) => clothing.id === this.data.id);
    if (!item) {
      this.setData({ notFound: true, item: null });
      return;
    }
    const cabinet = state.wardrobes.find((wardrobe) => wardrobe.id === item.wardrobeId);
    const meta = CATEGORY_META[item.category];
    this.setData({
      notFound: false,
      item,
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
    const state = store.getState();
    if (state.wardrobes.length < 2) {
      wx.showToast({ title: '只有一个衣橱，先去添加更多衣橱吧', icon: 'none' });
      return;
    }
    const that = this;
    const item = this.data.item;
    wx.showActionSheet({
      itemList: state.wardrobes.map((wardrobe) => wardrobe.name),
      success(res) {
        const target = state.wardrobes[res.tapIndex];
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
    const state = store.getState();
    // 统计引用该单品的搭配（按搭配去重，同一搭配引用多次只计 1 套）
    const looks = state.looks.filter((look) => (look.itemIds || []).indexOf(item.id) >= 0);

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
      deleteLookCover: pickLookCover(first, state.items)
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

  noop() {},

  goBack() {
    wx.navigateBack();
  }
});
