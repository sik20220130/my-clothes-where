Page({
  data: {
    version: 'v1.0.0'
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
  }
});
