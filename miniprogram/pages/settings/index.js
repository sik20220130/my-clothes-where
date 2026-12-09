const store = require('../../utils/store');
const access = require('../../utils/cloud');
const backup = require('../../utils/backup');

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
    privacyDesc: '点击检查隐私协议与摄像头权限',
    // R64 导出数据：入口置灰与页内弹层
    exporting: false,
    exportDialog: null
  },

  onLoad() {
    this.pageAlive = true;
  },

  onUnload() {
    this.pageAlive = false;
    // 离开页面时取消进行中的导出；已生成的文件可能仍被微信上传，不在此删除，下次导出时统一清理
    this.exportCancelRequested = true;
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

  // 导出数据（R64）：读取个人数据打包为 .mwbak，只读不修改云端数据
  handleExportData() {
    if (this.exporting) return;
    if (typeof wx.shareFileMessage !== 'function') {
      wx.showModal({
        title: '提示',
        content: '当前微信版本不支持导出，请升级微信后重试',
        showCancel: false,
        confirmText: '知道了'
      });
      return;
    }
    const summary = backup.getExportSummary();
    if (!summary.hasData) {
      wx.showToast({ title: '暂无可导出的数据', icon: 'none' });
      return;
    }
    const lines = [
      `将导出 ${summary.counts.wardrobes} 个衣橱、${summary.counts.items} 件单品、${summary.counts.looks} 套搭配`
    ];
    if (store.hasFamily()) {
      lines.push('家庭衣橱与家庭搭配不会导出');
    }
    if (summary.overLimit) {
      lines.push('图片较多，建议仅导出文字；图片可在 App 中重新添加');
    }
    const dialog = {
      stage: 'confirm',
      title: '导出个人数据',
      lines,
      progress: '',
      // 超过 90MB 只提供「仅导出文字」与「取消」
      showStart: !summary.overLimit,
      showTextOnly: summary.imageCount > 0
    };
    // 无网络时不能下载图片，先引导仅导出文字
    if (summary.imageCount > 0 && typeof wx.getNetworkType === 'function') {
      wx.getNetworkType({
        success: (res) => {
          if (res && res.networkType === 'none') {
            wx.showModal({
              title: '提示',
              content: '需要联网才能导出图片',
              cancelText: '取消',
              confirmText: '仅导出文字',
              success: (result) => {
                if (result.confirm) this.startExport(false);
              }
            });
            return;
          }
          this.setData({ exportDialog: dialog });
        },
        fail: () => this.setData({ exportDialog: dialog })
      });
      return;
    }
    this.setData({ exportDialog: dialog });
  },

  // 开始导出：含图片或仅文字；进度在页内弹层展示，可取消
  startExport(includeImages) {
    if (this.exporting) return;
    this.exporting = true;
    this.exportCancelRequested = false;
    this.exportResult = null;
    this.textOnlyDelivery = false;
    this.setData({
      exporting: true,
      exportDialog: {
        stage: 'progress',
        title: '导出个人数据',
        lines: [],
        progress: includeImages ? '正在导出 0/0' : '正在导出',
        showStart: false,
        showTextOnly: false
      }
    });
    backup
      .exportBackup({
        includeImages,
        onProgress: (done, total) => {
          if (!this.data.exportDialog || this.exportCancelRequested) return;
          this.setData({ 'exportDialog.progress': `正在导出 ${done}/${total}` });
        },
        isCancelled: () => this.exportCancelRequested === true
      })
      .then((result) => {
        this.exporting = false;
        if (this.pageAlive === false) {
          backup.cleanupLastFile();
          return;
        }
        this.exportResult = result;
        this.setData({ exporting: false, exportDialog: null });
        if (includeImages && result.missingImages > 0) {
          wx.showToast({
            title: `有 ${result.missingImages} 张图片未能导出，其余数据已完成`,
            icon: 'none'
          });
        }
        if (includeImages) {
          // 含图片时先提示妥善保管，确认后再调起微信文件分享
          this.setData({
            exportDialog: {
              stage: 'privacy',
              title: '导出个人数据',
              lines: ['文件包含个人照片，请妥善保管'],
              progress: '',
              showStart: false,
              showTextOnly: false
            }
          });
          return;
        }
        // 仅文字也必须由用户点击后再调起分享（微信限制只能在点击行为中调用）
        this.textOnlyDelivery = true;
        this.setData({
          exportDialog: {
            stage: 'delivery',
            title: '导出个人数据',
            lines: ['已导出，请发送给文件传输助手保存'],
            progress: '',
            showStart: false,
            showTextOnly: false
          }
        });
      })
      .catch((error) => {
        this.exporting = false;
        if (this.pageAlive === false) {
          backup.cleanupLastFile();
          return;
        }
        this.setData({ exporting: false, exportDialog: null });
        if (error && error.code === 'CANCELLED') return;
        console.error('[Settings] 导出数据失败:', error);
        wx.showToast({ title: '导出失败，请重试', icon: 'none' });
      });
  },

  // 取消：导出中置取消标记，等待打包流程清理；隐私确认前取消直接删除临时文件
  handleExportCancel() {
    if (!this.data.exportDialog) return;
    const stage = this.data.exportDialog.stage;
    if (stage === 'progress') {
      this.exportCancelRequested = true;
      this.setData({ 'exportDialog.progress': '正在取消' });
      return;
    }
    this.setData({ exportDialog: null });
    if (stage === 'privacy' || stage === 'delivery' || stage === 'retry') {
      backup.cleanupLastFile();
    }
  },

  handleExportStart() {
    this.setData({ exportDialog: null });
    this.startExport(true);
  },

  handleExportTextOnly() {
    this.setData({ exportDialog: null });
    this.startExport(false);
  },

  handleExportShare() {
    const result = this.exportResult;
    this.setData({ exportDialog: null });
    // setData 不打断同步调用栈，仍处于用户点击行为内
    this.shareBackup(result);
  },

  // 调起微信文件分享：成功后可发送给文件传输助手保存
  shareBackup(result) {
    if (!result || !result.filePath) return;
    wx.shareFileMessage({
      filePath: result.filePath,
      fileName: result.fileName,
      success: () => {
        // 仅文字模式已在交付弹层展示同一条文案，避免重复提示
        if (!this.textOnlyDelivery) {
          wx.showToast({ title: '已导出，请发送给文件传输助手保存', icon: 'none' });
        }
        this.textOnlyDelivery = false;
        // 分享成功后微信可能仍在上传文件，不在短时间内删除；下次导出时清理
      },
      fail: (error) => {
        const message = (error && error.errMsg) || '';
        if (message.indexOf('cancel') >= 0) {
          wx.showToast({ title: '已取消，可重新导出', icon: 'none' });
          return;
        }
        console.error('[Settings] 分享备份文件失败:', message);
        // 失败后保留文件，用户可在弹层内点击重试，仍在点击行为中调起分享
        this.setData({
          exportDialog: {
            stage: 'retry',
            title: '导出个人数据',
            lines: ['发送失败，请重试'],
            progress: '',
            showStart: false,
            showTextOnly: false
          }
        });
      }
    });
  },

  handleAbout() {
    wx.navigateTo({ url: '/pages/about/index' });
  }
});
