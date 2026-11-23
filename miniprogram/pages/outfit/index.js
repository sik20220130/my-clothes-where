const store = require('../../utils/store');
const { pickLookCover, FALLBACK_COVER } = require('../../utils/look');

Page({
  data: {
    lookCards: [],
    itemCount: 0,
    canBuild: false
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    const items = store.getSortedItems();
    const lookCards = store.getSortedLooks().map((look) => ({
      id: look.id,
      name: look.name,
      favorite: look.favorite === true,
      cover: pickLookCover(look, items),
      itemCount: (look.itemIds || []).length,
      syncState: look.syncState
    }));

    this.setData({
      lookCards,
      itemCount: items.length,
      canBuild: items.length >= 2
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
