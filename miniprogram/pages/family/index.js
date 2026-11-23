const store = require('../../utils/store');

const INVITE_CODE = 'MAGIC-2026';
const DEFAULT_AVATAR = '/assets/avatar/default.png';

Page({
  data: {
    inviteCode: INVITE_CODE,
    members: [],
    wardrobes: [],
    counts: {},
    sharedCount: 0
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
      members: store.getMembers(),
      wardrobes: state.wardrobes.map((cabinet) =>
        Object.assign({}, cabinet, { count: counts[cabinet.id] || 0 })
      ),
      sharedCount: state.wardrobes.filter((cabinet) => cabinet.isShared).length
    });
  },

  handleCopy() {
    wx.setClipboardData({
      data: INVITE_CODE,
      success() {
        wx.showToast({ title: '邀请码已复制', icon: 'none' });
      },
      fail(error) {
        console.error('[Family] 复制失败:', error);
      }
    });
  },

  handleInvite() {
    if (this.inviting) return;
    this.inviting = true;
    // 幂等键：弹窗打开时只生成一次，重复确认不会产生重复成员
    this.draftMemberId = `f-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const that = this;
    wx.showModal({
      title: '邀请家人',
      editable: true,
      placeholderText: '输入家人称呼，如：妈妈',
      confirmText: '加入',
      cancelText: '取消',
      success(res) {
        if (!res.confirm) {
          that.inviting = false;
          that.draftMemberId = '';
          return;
        }
        const name = (res.content || '').trim();
        if (!name) {
          that.inviting = false;
          that.draftMemberId = '';
          wx.showToast({ title: '请填写家人称呼', icon: 'none' });
          return;
        }
        store.addMember({
          id: that.draftMemberId,
          name,
          avatar: DEFAULT_AVATAR,
          role: '家庭成员'
        });
        that.inviting = false;
        that.draftMemberId = '';
        that.refresh();
        wx.showToast({ title: '已加入家庭', icon: 'success' });
      },
      fail() {
        that.inviting = false;
        that.draftMemberId = '';
      }
    });
  },

  handleRemove(event) {
    if (this.removing) return;
    const { id, name } = event.currentTarget.dataset;
    if (store.getMembers().length <= 1) {
      wx.showToast({ title: '至少保留一位成员', icon: 'none' });
      return;
    }
    this.removing = true;
    const that = this;
    wx.showModal({
      title: '移除成员',
      content: `确定将「${name}」移出家庭吗？`,
      confirmText: '移除',
      confirmColor: '#f53f3f',
      success(res) {
        if (!res.confirm) {
          that.removing = false;
          return;
        }
        if (store.removeMember(id)) {
          that.refresh();
          wx.showToast({ title: '已移除', icon: 'none' });
        }
        that.removing = false;
      },
      fail() {
        that.removing = false;
      }
    });
  },

  toggleShare(event) {
    store.toggleCabinetShare(event.currentTarget.dataset.id);
    this.refresh();
  }
});
