const store = require('../../utils/store');
const access = require('../../utils/cloud');

Page({
  data: {
    stats: [],
    // 仅检测到内置示例数据时展示「移除示例数据」
    showSample: false,
    syncText: '已同步',
    syncState: 'synced',
    canRetry: false,
    pendingFiles: 0,
    retrying: false,
    // R13：用户 ID 与白名单
    userId: '',
    userIdState: 'loading', // loading | ready | error
    isAdmin: false,
    whitelisted: false,
    showPrivacy: false,
    // 隐私协议与摄像头权限的真实状态
    privacyDesc: '点击检查隐私协议与摄像头权限'
  },

  onShow() {
    this.refresh();
    this.loadAccess();
    this.refreshPrivacyState();
  },

  // 先用缓存渲染，再向云端确认最新结果
  loadAccess() {
    const cached = access.getCachedAccess();
    this.setData({
      userId: cached.userId,
      userIdState: cached.userId ? 'ready' : 'loading',
      isAdmin: cached.isAdmin,
      whitelisted: cached.whitelisted
    });
    access
      .refreshAccess()
      .then((result) => {
        this.setData({
          userId: result.userId || '',
          userIdState: result.userId ? 'ready' : 'error',
          isAdmin: result.isAdmin === true,
          whitelisted: result.whitelisted === true
        });
      })
      .catch(() => {
        if (!this.data.userId) {
          this.setData({ userIdState: 'error' });
        }
      });
  },

  // 我的 ID：就绪时复制，失败时点击重试
  handleCopyId() {
    if (this.data.userIdState === 'error') {
      this.setData({ userIdState: 'loading' });
      this.loadAccess();
      return;
    }
    if (!this.data.userId) return;
    wx.setClipboardData({
      data: this.data.userId,
      success: () => wx.showToast({ title: '已复制', icon: 'none' }),
      // 隐私协议未声明剪切板等异常时给出提示，避免点击无反馈
      fail: (error) => {
        console.error('[Settings] 复制用户 ID 失败:', error);
        wx.showToast({ title: '请长按 ID 文本复制', icon: 'none' });
      }
    });
  },

  handleWhitelist() {
    wx.navigateTo({ url: '/pages/whitelist/index' });
  },

  // R48：管理员查看用户意见反馈
  handleFeedbackAdmin() {
    wx.navigateTo({ url: '/pages/feedback-admin/index' });
  },

  // 由 app.js 的隐私授权监听调用（如首次复制用户 ID 需要剪贴板授权）
  showPrivacyPopup() {
    this.setData({ showPrivacy: true });
  },

  // 点击同意后微信已记录授权，继续之前被拦下的操作
  handlePrivacyAgree() {
    this.setData({ showPrivacy: false });
    const next = this.privacyNext;
    this.privacyNext = null;
    this.refreshPrivacyState();
    if (typeof next === 'function') next();
  },

  // 拒绝授权：原接口返回失败，由各功能自行降级
  handlePrivacyDisagree() {
    this.privacyNext = null;
    this.setData({ showPrivacy: false });
    this.refreshPrivacyState();
  },

  refresh() {
    // 设置页统计与清空操作始终按个人口径，家庭共享数据由家庭页管理
    const overview = store.getPersonalOverview();
    const sync = store.getSyncStatus();
    this.setData({
      showSample: store.hasSampleData(),
      syncText: sync.text,
      syncState: sync.state,
      canRetry: sync.canRetry,
      pendingFiles: sync.pendingFiles,
      stats: [
        { label: '单品', value: overview.itemCount },
        { label: '衣橱', value: overview.wardrobeCount },
        { label: '搭配', value: overview.lookCount },
        { label: '喜欢', value: overview.favoriteCount }
      ]
    });
  },

  // 立即重试：手动触发一次同步并清理待删图片，期间按钮不可重复点击
  handleRetry() {
    if (this.data.retrying) return;
    const that = this;
    this.setData({ retrying: true });
    wx.showLoading({ title: '正在同步', mask: true });
    store
      .retrySync(true)
      .then((ok) => {
        wx.hideLoading();
        that.setData({ retrying: false });
        that.refresh();
        wx.showToast({
          title: ok ? '同步完成' : '仍未同步，请稍后重试',
          icon: ok ? 'success' : 'none'
        });
      })
      .catch((error) => {
        console.error('[Settings] 同步重试失败:', error);
        wx.hideLoading();
        that.setData({ retrying: false });
        that.refresh();
        wx.showToast({ title: '仍未同步，请稍后重试', icon: 'none' });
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

  // 主动拉起隐私授权并真正申请摄像头权限，必要时跳到权限设置页
  handlePrivacyAuthorize() {
    const that = this;
    // 主动申请摄像头：首次会弹系统授权框，若已拒绝则跳到设置页让用户手动打开
    const requestCamera = () => {
      if (!wx.authorize) {
        that.openPermSetting();
        return;
      }
      wx.authorize({
        scope: 'scope.camera',
        success() {
          that.refreshPrivacyState();
          wx.showToast({ title: '摄像头权限已开启', icon: 'success' });
        },
        fail() {
          that.refreshPrivacyState();
          that.openPermSetting();
        }
      });
    };
    if (!wx.getPrivacySetting) {
      requestCamera();
      return;
    }
    // 隐私协议未同意时先弹自家授权弹窗，同意后再申请系统摄像头权限
    wx.getPrivacySetting({
      success(res) {
        if (res && res.needAuthorization) {
          that.privacyNext = requestCamera;
          that.setData({ showPrivacy: true });
          return;
        }
        requestCamera();
      },
      fail() {
        requestCamera();
      }
    });
  },

  // 打开小程序权限设置页：开关项只有在申请过对应权限后才会出现
  openPermSetting() {
    const that = this;
    if (!wx.openSetting) {
      wx.showToast({ title: '当前版本暂不支持', icon: 'none' });
      return;
    }
    wx.openSetting({
      success(res) {
        const cameraGranted = !!(res.authSetting && res.authSetting['scope.camera']);
        that.refreshPrivacyState();
        if (cameraGranted) {
          wx.showToast({ title: '摄像头权限已开启', icon: 'success' });
          return;
        }
        wx.showModal({
          title: '还差一步',
          content: '摄像头开关可在此页开启；相册读取权限由系统管理，若「从相册选择」仍不可用，请到手机系统设置中允许微信访问照片。',
          showCancel: false,
          confirmText: '知道了'
        });
      },
      fail(error) {
        console.error('[Settings] 打开权限设置失败:', error);
        wx.showToast({ title: '未能打开设置页，请重试', icon: 'none' });
      }
    });
  },

  // 读取真实状态：隐私协议是否已同意、摄像头是否已授权
  refreshPrivacyState() {
    const that = this;
    const apply = (privacyNeed, cameraGranted) => {
      let desc = '点击检查隐私协议与摄像头权限';
      if (privacyNeed === true) {
        desc = '隐私保护指引未同意，点击完成授权';
      } else if (cameraGranted === false) {
        desc = '摄像头未授权，点击前往设置开启';
      } else if (privacyNeed === false && cameraGranted === true) {
        desc = '隐私协议已同意，摄像头已授权';
      }
      that.setData({ privacyDesc: desc });
    };
    const readAuth = (privacyNeed) => {
      if (!wx.getSetting) {
        apply(privacyNeed, null);
        return;
      }
      wx.getSetting({
        success(res) {
          const auth = (res && res.authSetting) || {};
          // undefined 表示尚未申请过，false 表示用户明确拒绝
          const camera =
            auth['scope.camera'] === true ? true : auth['scope.camera'] === false ? false : null;
          apply(privacyNeed, camera);
        },
        fail() {
          apply(privacyNeed, null);
        }
      });
    };
    if (!wx.getPrivacySetting) {
      readAuth(null);
      return;
    }
    wx.getPrivacySetting({
      success(res) {
        readAuth(res ? res.needAuthorization !== true : null);
      },
      fail() {
        readAuth(null);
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
    // 家庭共享中删除全部会波及家人，要求先退出或解散家庭
    if (store.hasFamily()) {
      wx.showModal({
        title: '暂不支持',
        content: '你正在家庭共享中，请先在「家庭共享」页退出或解散家庭，再删除全部数据。',
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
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
    wx.navigateTo({ url: '/pages/about/index' });
  }
});
