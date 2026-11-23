const store = require('../../utils/store');

Page({
  data: {
    stats: [],
    // 仅检测到内置示例数据时展示「移除示例数据」
    showSample: false
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    const state = store.getState();
    this.setData({
      showSample: store.hasSampleData(),
      stats: [
        { label: '单品', value: state.items.length },
        { label: '衣橱', value: state.wardrobes.length },
        { label: '搭配', value: state.looks.length },
        { label: '喜欢', value: state.items.filter((item) => item.favorite).length }
      ]
    });
  },

  handlePrivacy() {
    if (!wx.openPrivacyContract) {
      wx.showToast({ title: '当前版本暂不支持查看协议', icon: 'none' });
      return;
    }
    wx.openPrivacyContract({
      fail() {
        wx.showToast({ title: '暂时无法打开协议，请稍后再试', icon: 'none' });
      }
    });
  },

  // 移除内置示例：只删示例单品与示例衣橱，自建内容保留
  handleRemoveSample() {
    if (this.removing) return;
    this.removing = true;
    const that = this;
    wx.showModal({
      title: '移除示例数据',
      content: '将移除内置示例衣橱与单品，你自己添加的内容会保留。确定继续吗？',
      confirmText: '移除',
      confirmColor: '#f53f3f',
      success(res) {
        if (!res.confirm) {
          that.removing = false;
          return;
        }
        store.removeSampleData();
        that.removing = false;
        that.refresh();
        wx.showToast({ title: '已移除示例数据', icon: 'none' });
      },
      fail() {
        that.removing = false;
      }
    });
  },

  handleDeleteAll() {
    if (this.deleting) return;
    this.deleting = true;
    const that = this;
    wx.showModal({
      title: '删除全部数据',
      content: '将删除你的全部数据，且不可恢复',
      confirmText: '全部删除',
      confirmColor: '#f53f3f',
      success(res) {
        if (!res.confirm) {
          that.deleting = false;
          return;
        }
        wx.showLoading({ title: '正在删除', mask: true });
        store
          .clearAll()
          .then(() => {
            wx.hideLoading();
            that.deleting = false;
            that.refresh();
            wx.showToast({ title: '数据已全部删除', icon: 'none' });
          })
          .catch((error) => {
            console.error('[Settings] 删除全部数据失败:', error);
            wx.hideLoading();
            that.deleting = false;
            wx.showToast({ title: '删除失败，请稍后再试', icon: 'none' });
          });
      },
      fail() {
        that.deleting = false;
      }
    });
  },

  handleClear() {
    if (this.clearing) return;
    this.clearing = true;
    const that = this;
    wx.showModal({
      title: '清空单品',
      content: '将清空全部单品、搭配与收藏，衣橱和家庭成员会保留。确定继续吗？',
      confirmText: '清空',
      confirmColor: '#f53f3f',
      success(res) {
        if (!res.confirm) {
          that.clearing = false;
          return;
        }
        store.clearItems();
        that.clearing = false;
        that.refresh();
        wx.showToast({ title: '已清空单品', icon: 'none' });
      },
      fail() {
        that.clearing = false;
      }
    });
  },

  handleAbout() {
    wx.showModal({
      title: '关于我的衣服在哪',
      content:
        '我的衣服在哪（简称：衣服在哪）v1.0.0\n衣物收纳、搭配记录与多衣橱管理，让找衣服更轻松。',
      showCancel: false,
      confirmText: '知道啦'
    });
  }
});
