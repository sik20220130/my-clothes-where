const store = require('../../utils/store');
const security = require('../../utils/security');
const media = require('../../utils/media');

const TYPE_OPTIONS = [
  { key: 'suggestion', label: '功能建议' },
  { key: 'bug', label: '问题报错' },
  { key: 'other', label: '其他' }
];

const CONTENT_MIN = 10;
const CONTENT_MAX = 300;

// 按字符计数：emoji 等补充平面字符只算 1 个字
function countChars(text) {
  return Array.from(text || '').length;
}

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
      contentLength: countChars(content),
      canSubmit: this.checkCanSubmit(content)
    });
  },

  checkCanSubmit(content) {
    const text = (content || '').trim();
    const length = countChars(text);
    return length >= CONTENT_MIN && length <= CONTENT_MAX;
  },

  handleContactInput(event) {
    this.setData({ contact: event.detail.value || '' });
  },

  // 截图：相册选图 → 压缩长边 ≤1600 → 上传（不进入裁切页）
  // 直接调用选图，由微信在需要授权时挂起并触发隐私弹窗
  chooseShot() {
    if (this.data.submitting) return;
    this.pickShot();
  },

  pickShot() {
    media.chooseImage('album').then((result) => {
      if (result.status === 'needPrivacy') {
        this.pendingSource = 'album';
        this.setData({ showPrivacy: true });
        return;
      }
      this.applyPick(result);
    });
  },

  applyPick(result) {
    if (result.status === 'ok') {
      this.uploadShot(result.file.tempFilePath);
      return;
    }
    if (result.status === 'denied' || result.status === 'privacy') {
      this.setData({ shotTip: '未授权相册' });
    }
    media.notifyFailure(result, '未授权相册，可不带图提交');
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
    if (countChars(content) < CONTENT_MIN) {
      wx.showToast({ title: '请至少输入 10 个字', icon: 'none' });
      return;
    }

    this.setData({ submitting: true });
    // 提交未返回前展示加载动画并遮罩，避免重复点击
    wx.showLoading({ title: '提交中', mask: true });
    // 反馈与联系方式先送审；命中违规中止提交，检测异常按放行处理
    security
      .checkTexts(
        [
          { key: 'content', content },
          { key: 'contact', content: this.data.contact }
        ],
        2
      )
      .then((result) => {
        if (result.risky.length) {
          wx.hideLoading();
          this.setData({ submitting: false });
          wx.showToast({ title: security.BLOCKED_TIP, icon: 'none' });
          return;
        }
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
    if (!source) return;
    media.chooseAfterAgree(source).then((result) => this.applyPick(result));
  },

  handlePrivacyDisagree() {
    this.pendingSource = null;
    this.setData({ showPrivacy: false });
  }
});
