const store = require('../../utils/store');

const TYPE_OPTIONS = [
  { key: 'suggestion', label: '功能建议' },
  { key: 'bug', label: '问题报错' },
  { key: 'other', label: '其他' }
];

const CONTENT_MIN = 10;
const CONTENT_MAX = 300;

function getAppVersion() {
  try {
    const info = wx.getAccountInfoSync();
    return (info && info.miniProgram && info.miniProgram.version) || '1.0.0';
  } catch (error) {
    return '1.0.0';
  }
}

function getSystemInfo() {
  try {
    const info = wx.getSystemInfoSync();
    return {
      model: info.model || '',
      system: info.system || '',
      SDKVersion: info.SDKVersion || ''
    };
  } catch (error) {
    return { model: '', system: '', SDKVersion: '' };
  }
}

Page({
  data: {
    typeOptions: TYPE_OPTIONS,
    type: 'suggestion',
    content: '',
    contentLength: 0,
    contact: '',
    image: '',
    shotTip: '',
    submitting: false,
    canSubmit: false,
    showPrivacy: false
  },

  handleTypeTap(event) {
    this.setData({ type: event.currentTarget.dataset.key });
  },

  handleContentInput(event) {
    const content = event.detail.value || '';
    this.setData({
      content,
      contentLength: content.length,
      canSubmit: this.checkCanSubmit(content)
    });
  },

  checkCanSubmit(content) {
    const text = (content || '').trim();
    return text.length >= CONTENT_MIN && text.length <= CONTENT_MAX;
  },

  handleContactInput(event) {
    this.setData({ contact: event.detail.value || '' });
  },

  // 截图：相册选图 → 压缩长边 ≤1600 → 上传（不进入裁切页）
  chooseShot() {
    if (this.data.submitting) return;
    const that = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: ['album'],
      sizeType: ['compressed'],
      success(res) {
        if (res.tempFiles && res.tempFiles.length > 0) {
          that.uploadShot(res.tempFiles[0].tempFilePath);
        }
      },
      fail(error) {
        console.error('[Feedback] 选择截图失败:', error);
        that.setData({ shotTip: '未授权相册' });
        wx.showToast({ title: '未授权相册，可不带图提交', icon: 'none' });
      }
    });
  },

  uploadShot(filePath) {
    wx.showLoading({ title: '上传中', mask: true });
    store.saveImage(filePath).then((saved) => {
      wx.hideLoading();
      if (saved && saved.indexOf('cloud://') === 0) {
        this.setData({ image: saved, shotTip: '' });
        return;
      }
      this.setData({ shotTip: '截图上传失败' });
      wx.showActionSheet({
        itemList: ['重试', '不带图提交'],
        success: (res) => {
          if (res.tapIndex === 0) {
            this.uploadShot(filePath);
            return;
          }
          this.setData({ image: '', shotTip: '' });
        }
      });
    });
  },

  // 本地临时文件失效：清空截图区并提示重新选择
  handleShotError() {
    this.setData({ image: '', shotTip: '' });
    wx.showToast({ title: '截图已失效，请重新选择', icon: 'none' });
  },

  handleRemoveShot() {
    this.setData({ image: '', shotTip: '' });
  },

  handleSubmit() {
    if (this.data.submitting) return;
    const content = (this.data.content || '').trim();
    if (content.length < CONTENT_MIN) {
      wx.showToast({ title: '请至少输入 10 个字', icon: 'none' });
      return;
    }

    this.setData({ submitting: true });
    // 提交未返回前展示加载动画并遮罩，避免重复点击
    wx.showLoading({ title: '提交中', mask: true });
    // 同一份内容的重试复用同一 requestId，服务端据此幂等去重
    this.requestId = this.requestId || store.createRequestId();
    store
      .submitFeedback(
        {
          type: this.data.type,
          content,
          contact: (this.data.contact || '').trim(),
          image: this.data.image || '',
          appVersion: getAppVersion(),
          systemInfo: getSystemInfo()
        },
        this.requestId
      )
      .then(() => {
        wx.hideLoading();
        this.requestId = '';
        this.setData({
          submitting: false,
          content: '',
          contentLength: 0,
          contact: '',
          image: '',
          shotTip: '',
          canSubmit: false
        });
        wx.showToast({ title: '已收到你的反馈', icon: 'none' });
        setTimeout(() => wx.navigateBack(), 800);
      })
      .catch((error) => {
        console.error('[Feedback] 提交失败:', error);
        wx.hideLoading();
        this.setData({ submitting: false });
        const message =
          error && error.message && error.message.length <= 20
            ? error.message
            : '提交失败，请稍后重试';
        wx.showToast({ title: message, icon: 'none' });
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

  handlePrivacyDisagree() {
    getApp().resolvePrivacy(false);
    this.setData({ showPrivacy: false });
  }
});
