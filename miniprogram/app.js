const store = require('./utils/store');
const access = require('./utils/cloud');
const cover = require('./utils/cover');

App({
  globalData: {
    // 衣橱管理页跳转衣橱列表时携带的筛选条件
    wardrobeFilter: null,
    // 微信云开发环境
    cloudEnv: 'cloud1-d5ghmekgecd229e76',
    cloudEnabled: false,
    // 数据初始化（含云端合并）完成信号
    readyPromise: null
  },

  onLaunch() {
    this.listenNetworkStatus();
    // 初始化云开发并把云端数据同步到本地缓存
    this.globalData.readyPromise = store.init().then((ready) => {
      this.globalData.cloudEnabled = ready;
      if (ready) {
        console.info('[Wardrobe] 云开发已连接:', this.globalData.cloudEnv);
        // 历史衣橱封面静默重裁为 3:4，失败不影响使用，下次启动重试
        cover.migrateWardrobeCovers();
      }
      return ready;
    });
    // 静默获取用户 ID 与白名单状态，失败不阻塞进入首页
    this.globalData.readyPromise.then(() => access.refreshAccess());
  },

  // 网络恢复时自动重试未完成的同步，并清理待删除的图片
  listenNetworkStatus() {
    if (!wx.onNetworkStatusChange) return;
    wx.onNetworkStatusChange((res) => {
      if (res && res.isConnected) {
        store.handleNetworkChange(true);
      }
    });
  }
});
