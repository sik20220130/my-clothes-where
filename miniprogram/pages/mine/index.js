const store = require('../../utils/store');

const AVATAR = '/assets/avatar/default.png';

const MENU_LIST = [
  { key: 'favorites', icon: 'heart', label: '我喜欢的单品' },
  { key: 'wardrobe', icon: 'hanger', label: '衣橱管理' },
  { key: 'onboarding', icon: 'sparkle', label: '新手引导' },
  { key: 'feedback', icon: 'info', label: '意见反馈' },
  { key: 'settings', icon: 'gear', label: '设置' }
];

Page({
  data: {
    avatar: AVATAR,
    nickname: '衣橱主人',
    summary: '0 件单品 · 0 套搭配',
    menuList: MENU_LIST
  },

  onShow() {
    const state = store.getState();
    const profile = state.profile || {};
    this.setData({
      avatar: profile.avatar || AVATAR,
      nickname: profile.nickname || '衣橱主人',
      summary: `${state.items.length} 件单品 · ${state.looks.length} 套搭配`
    });
  },

  // 资料区整体可点，进入编辑资料页
  handleProfile() {
    wx.navigateTo({ url: '/pages/profile-edit/index' });
  },

  // 本地头像失效时回落内置默认头像，避免破图
  handleAvatarError() {
    if (this.data.avatar !== AVATAR) {
      this.setData({ avatar: AVATAR });
    }
  },

  handleMenu(event) {
    const key = event.currentTarget.dataset.key;
    if (key === 'favorites') {
      getApp().globalData.wardrobeFilter = '__favorite__';
      wx.switchTab({ url: '/pages/wardrobe/index' });
      return;
    }
    if (key === 'wardrobe') {
      wx.navigateTo({ url: '/pages/wardrobe-manage/index' });
      return;
    }
    if (key === 'onboarding') {
      wx.navigateTo({ url: '/pages/onboarding/index?preview=1' });
      return;
    }
    if (key === 'feedback') {
      wx.navigateTo({ url: '/pages/feedback/index' });
      return;
    }
    wx.navigateTo({ url: '/pages/settings/index' });
  }
});
