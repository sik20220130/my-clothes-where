const store = require('../../utils/store');
const security = require('../../utils/security');
const media = require('../../utils/media');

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
    // 资料始终属于个人区，家庭视图下同样展示本人资料
    const profile = store.getPersonalOverview().profile || {};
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

  // 直接调用选图，由微信在需要授权时挂起并触发隐私弹窗
  chooseFromAlbum() {
    this.setData({ showAvatarMenu: false });
    this.pickAvatar();
  },

  pickAvatar() {
    if (this.choosing) return;
    this.choosing = true;
    media.chooseImage('album').then((result) => {
      this.choosing = false;
      if (result.status === 'needPrivacy') {
        this.pendingSource = 'album';
        this.setData({ showPrivacy: true });
        return;
      }
      this.applyPick(result);
    });
  },

  applyPick(result) {
    if (result.status !== 'ok') {
      media.notifyFailure(result, '未授权相册');
      return;
    }
    this.openCrop(result.file.tempFilePath);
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
    wx.showLoading({ title: '保存中', mask: true });
    // 昵称先送审；命中违规中止保存，检测异常按放行处理
    security.checkTexts([{ key: 'nickname', content: nickname }], 1).then((result) => {
      if (result.risky.length) {
        wx.hideLoading();
        this.saving = false;
        wx.showToast({ title: security.BLOCKED_TIP, icon: 'none' });
        return;
      }
      // 内置资源与云端文件无需上传，仅临时本地图片需要压缩上传
      const needUpload = store.isLocalImagePath(avatar) && avatar.indexOf('/assets/') !== 0;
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
    });
  },

  // 由 app.js 的隐私授权监听调用
  showPrivacyPopup() {
    this.setData({ showPrivacy: true });
  },

  // 点击同意后微信已记录授权，继续完成刚才被拦下的选图
  handlePrivacyAgree() {
    this.setData({ showPrivacy: false });
    const source = this.pendingSource;
    this.pendingSource = null;
    if (!source || this.choosing) return;
    this.choosing = true;
    media.chooseAfterAgree(source).then((result) => {
      this.choosing = false;
      this.applyPick(result);
    });
  },

  // 拒绝授权：不阻断昵称编辑与保存，头像保持原值
  handlePrivacyDisagree() {
    this.pendingSource = null;
    this.setData({ showPrivacy: false });
  }
});
