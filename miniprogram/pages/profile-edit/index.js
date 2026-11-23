const store = require('../../utils/store');

const DEFAULT_AVATAR = '/assets/avatar/default.png';
const NICKNAME_MAX = 10;

// 按字符计数：emoji 也按 1 个字符
function nameLength(value) {
  return Array.from(String(value || '')).length;
}

function clampNickname(value) {
  return Array.from(String(value || ''))
    .slice(0, NICKNAME_MAX)
    .join('');
}

Page({
  data: {
    avatar: DEFAULT_AVATAR,
    nickname: '',
    nicknameCount: 0,
    canSave: false,
    showAvatarMenu: false,
    showPrivacy: false
  },

  onLoad() {
    const profile = store.getState().profile || {};
    const nickname = profile.nickname || '衣橱主人';
    this.setData({
      avatar: profile.avatar || DEFAULT_AVATAR,
      nickname,
      nicknameCount: nameLength(nickname),
      canSave: nickname.trim().length > 0
    });
  },

  // 头像路径失效时回落内置默认头像
  handleAvatarError() {
    if (this.data.avatar !== DEFAULT_AVATAR) {
      this.setData({ avatar: DEFAULT_AVATAR });
    }
  },

  toggleAvatarMenu() {
    this.setData({ showAvatarMenu: !this.data.showAvatarMenu });
  },

  closeAvatarMenu() {
    this.setData({ showAvatarMenu: false });
  },

  // 微信头像：拿到临时地址后统一进入 1:1 裁切
  handleChooseAvatar(event) {
    this.setData({ showAvatarMenu: false });
    const url = event.detail && event.detail.avatarUrl;
    if (url) {
      this.openCrop(url);
    }
  },

  chooseFromAlbum() {
    this.setData({ showAvatarMenu: false });
    if (this.choosing) return;
    this.choosing = true;
    const that = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album'],
      sizeType: ['compressed'],
      success(res) {
        that.choosing = false;
        if (res.tempFiles && res.tempFiles.length > 0) {
          that.openCrop(res.tempFiles[0].tempFilePath);
        }
      },
      fail(error) {
        that.choosing = false;
        console.error('[ProfileEdit] 选择头像失败:', error);
        wx.showToast({ title: '未授权相册', icon: 'none' });
      }
    });
  },

  // 跳转裁切页（头像 1:1），确认后回填裁切结果
  openCrop(src) {
    const that = this;
    wx.navigateTo({
      url: `/pages/image-crop/index?mode=avatar&src=${encodeURIComponent(src)}`,
      events: {
        cropResult(payload) {
          if (payload && payload.path) {
            that.setData({ avatar: payload.path });
          }
        }
      }
    });
  },

  handleNicknameInput(event) {
    const value = clampNickname(event.detail.value);
    this.setData({
      nickname: value,
      nicknameCount: nameLength(value),
      canSave: value.trim().length > 0
    });
  },

  handleSave() {
    if (this.saving) return;
    const nickname = this.data.nickname.trim();
    if (!nickname) {
      wx.showToast({ title: '请填写昵称', icon: 'none' });
      return;
    }
    this.saving = true;
    const avatar = this.data.avatar;
    // 内置资源与云端文件无需上传，仅临时本地图片需要压缩上传
    const needUpload = store.isLocalImagePath(avatar) && avatar.indexOf('/assets/') !== 0;
    wx.showLoading({ title: '保存中', mask: true });
    const task = needUpload ? store.saveImage(avatar) : Promise.resolve(avatar);
    task
      .then((savedAvatar) => {
        wx.hideLoading();
        this.saving = false;
        const finalAvatar = savedAvatar || avatar;
        store.setProfile(nickname, finalAvatar);
        const pending = store.isLocalImagePath(finalAvatar) && finalAvatar.indexOf('/assets/') !== 0;
        if (pending) {
          wx.showToast({ title: '已保存，头像未同步', icon: 'none', duration: 1600 });
        } else {
          wx.showToast({ title: '已保存', icon: 'success', duration: 800 });
        }
        setTimeout(() => wx.navigateBack(), pending ? 1200 : 800);
      })
      .catch((error) => {
        console.error('[ProfileEdit] 保存失败:', error);
        wx.hideLoading();
        this.saving = false;
        wx.showToast({ title: '保存失败，请重试', icon: 'none' });
      });
  },

  // 由 app.js 的隐私授权监听调用
  showPrivacyPopup() {
    this.setData({ showPrivacy: true });
  },

  handlePrivacyAgree() {
    getApp().globalData.privacyResolve = null;
    this.setData({ showPrivacy: false });
  },

  // 拒绝授权：不阻断昵称编辑与保存，头像保持原值
  handlePrivacyDisagree() {
    getApp().resolvePrivacy(false);
    this.setData({ showPrivacy: false });
  }
});
