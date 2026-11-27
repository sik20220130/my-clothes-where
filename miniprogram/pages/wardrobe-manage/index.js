const store = require('../../utils/store');

Page({
  data: {
    wardrobes: [],
    counts: {},
    hasFamily: false,
    activeZone: 'personal'
  },

  onShow() {
    this.refresh();
  },

  refresh() {
    const state = store.getState();
    const counts = {};
    state.items.forEach((item) => {
      counts[item.wardrobeId] = (counts[item.wardrobeId] || 0) + 1;
    });
    this.setData({
      hasFamily: state.hasFamily === true,
      activeZone: state.activeZone || 'personal',
      wardrobes: state.wardrobes.map((cabinet) =>
        Object.assign({}, cabinet, {
          count: counts[cabinet.id] || 0,
          displayName: cabinet.name || '未命名衣橱',
          // 我的衣橱可共享；家庭衣橱仅所有者与管理员可取消共享
          showShare: state.hasFamily === true,
          shareLabel: state.activeZone === 'family' ? '取消共享' : '共享到家庭',
          canToggleShare: cabinet.canToggleShare !== false,
          canDelete: cabinet.canDelete !== false
        })
      )
    });
  },

  // 共享 / 取消共享：取消共享需二次确认，失败保持原归属
  handleShare(event) {
    if (this.sharing) return;
    const { id, name } = event.currentTarget.dataset;
    const isFamilyView = this.data.activeZone === 'family';
    if (!isFamilyView) {
      this.doShare(id, name);
      return;
    }
    wx.showModal({
      title: '取消共享',
      content: `取消共享后，家人将无法再看到「${name}」，已录入的单品仍保留在原衣橱中`,
      confirmText: '取消共享',
      confirmColor: '#f53f3f',
      success: (res) => {
        if (res.confirm) this.doShare(id, name);
      }
    });
  },

  doShare(id, name) {
    this.sharing = true;
    wx.showLoading({ title: '处理中', mask: true });
    store
      .toggleCabinetShare(id)
      .then((shared) => {
        wx.hideLoading();
        this.sharing = false;
        this.refresh();
        wx.showToast({
          title: shared ? '已共享到家庭' : `「${name}」已取消共享`,
          icon: 'none'
        });
      })
      .catch((error) => {
        wx.hideLoading();
        this.sharing = false;
        wx.showToast({ title: (error && error.message) || '操作失败，请稍后重试', icon: 'none' });
      });
  },

  goAdd() {
    wx.navigateTo({ url: '/pages/add-wardrobe/index' });
  },

  // 封面文件失效（如违规被移除）时回落默认封面
  handleCoverError(event) {
    const id = event.currentTarget.dataset.id;
    this.setData({
      wardrobes: this.data.wardrobes.map((cabinet) =>
        cabinet.id === id ? Object.assign({}, cabinet, { cover: '' }) : cabinet
      )
    });
  },

  goEdit(event) {
    const { id } = event.currentTarget.dataset;
    wx.navigateTo({ url: `/pages/add-wardrobe/index?id=${id}` });
  },

  goItems(event) {
    const { id } = event.currentTarget.dataset;
    if (id) {
      getApp().globalData.wardrobeFilter = id;
    }
    wx.switchTab({ url: '/pages/wardrobe/index' });
  },

  handleDelete(event) {
    if (this.deleting) return;
    const { id, name, count } = event.currentTarget.dataset;
    const state = store.getState();
    if (state.wardrobes.length <= 1) {
      wx.showToast({ title: '至少保留一个衣橱', icon: 'none' });
      return;
    }
    this.deleting = true;
    const target = store.getTransferTarget(id);
    const content =
      count > 0 && target
        ? `「${name}」内有 ${count} 件单品，删除后将转移到「${target.name}」。`
        : `确定删除「${name}」吗？`;
    wx.showModal({
      title: '删除衣橱',
      content,
      confirmText: '删除',
      confirmColor: '#f53f3f',
      success: (res) => {
        if (!res.confirm) {
          this.deleting = false;
          return;
        }
        const result = store.removeWardrobe(id);
        if (!result.ok) {
          wx.showToast({
            title: result.reason === 'last' ? '至少保留一个衣橱' : '衣橱不存在',
            icon: 'none'
          });
          this.deleting = false;
          return;
        }
        wx.showToast({
          title: result.moved > 0 ? `已删除，${result.moved} 件单品已转移` : '衣橱已删除',
          icon: 'none'
        });
        this.refresh();
        this.deleting = false;
      },
      fail: () => {
        this.deleting = false;
      }
    });
  }
});
