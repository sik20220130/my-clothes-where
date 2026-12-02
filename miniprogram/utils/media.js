// ============================================
// 选图统一入口
// 1. 调用前先确认隐私授权，避免 chooseMedia 先失败再弹窗导致「选不到图」
// 2. 平台仍判定未授权时，主动拉起授权并重试一次
// 3. 失败按原因归一化（取消 / 隐私未同意 / 相册无权限 / 其他），给出可操作提示
// ============================================
const IMAGE_MAX_SIZE = 10 * 1024 * 1024;

// 查询隐私协议是否需要用户授权
// 采用「点击前检查 + open-type 按钮授权」模式，不注册 onNeedPrivacyAuthorization，
// 由微信在按钮点击后自行记录同意状态，避免 resolve/buttonId 校验造成的重复弹窗
function checkPrivacy() {
  return new Promise((resolve) => {
    if (!wx.getPrivacySetting) {
      resolve(false);
      return;
    }
    wx.getPrivacySetting({
      success(res) {
        resolve(!!(res && res.needAuthorization));
      },
      // 查询失败按已同意处理，交给接口自行校验
      fail: () => resolve(false)
    });
  });
}

// 调用一次 chooseMedia，结果归一化
function chooseOnce(sourceType, count) {
  return new Promise((resolve) => {
    if (!wx.chooseMedia) {
      resolve({ status: 'fail', error: { errMsg: 'chooseMedia 不可用' } });
      return;
    }
    const limit = count > 1 ? count : 1;
    wx.chooseMedia({
      count: limit,
      mediaType: ['image'],
      sourceType: Array.isArray(sourceType) ? sourceType : [sourceType],
      sizeType: ['compressed'],
      success(res) {
        const files = (res && res.tempFiles) || [];
        if (!files.length || !files[0].tempFilePath) {
          resolve({ status: 'fail', error: { errMsg: 'empty tempFiles' } });
          return;
        }
        if (limit > 1) {
          resolve({ status: 'ok', files: files.filter((file) => file && file.tempFilePath) });
          return;
        }
        const file = files[0];
        if (file.size && file.size > IMAGE_MAX_SIZE) {
          resolve({ status: 'tooLarge' });
          return;
        }
        resolve({ status: 'ok', file });
      },
      fail(error) {
        const msg = (error && error.errMsg) || '';
        console.error('[Media] 选择照片失败:', msg, error);
        if (msg.indexOf('cancel') >= 0) {
          resolve({ status: 'cancel' });
        } else if (/scope is not declared/i.test(msg) || (error && error.errno === 112)) {
          // 后台隐私协议未声明相册/摄像头用途，微信直接拒绝调用
          resolve({ status: 'undeclared', error });
        } else if (/privacy|scope/i.test(msg)) {
          resolve({ status: 'privacy', error });
        } else if (/auth|authorize|permission|deny/i.test(msg)) {
          resolve({ status: 'denied', error });
        } else {
          resolve({ status: 'fail', error });
        }
      }
    });
  });
}

// 选一张图片：返回 { status, file, error }
// status: ok | cancel | needPrivacy | privacy | denied | tooLarge | fail
function chooseImage(sourceType) {
  return checkPrivacy().then((need) => {
    if (need) {
      return { status: 'needPrivacy', sourceType };
    }
    return chooseOnce(sourceType);
  });
}

// 从相册批量选图（R26）：一次最多 count 张，返回 { status, files }
// 单张超过体积上限的在返回前列出，由调用方逐张跳过
function chooseImages(sourceType, count) {
  return checkPrivacy().then((need) => {
    if (need) {
      return { status: 'needPrivacy', sourceType };
    }
    return chooseOnce(sourceType, count).then((result) => {
      if (result.status !== 'ok') return result;
      const files = [];
      let tooLarge = 0;
      result.files.forEach((file) => {
        if (file.size && file.size > IMAGE_MAX_SIZE) {
          tooLarge += 1;
          return;
        }
        files.push(file);
      });
      return { status: 'ok', files, tooLarge };
    });
  });
}

// 用户点击「同意并继续」后继续选图：此时微信已记录同意，直接调用接口即可
function chooseAfterAgree(sourceType, count) {
  return chooseOnce(sourceType, count);
}

// 统一失败提示：取消不提示；相册无权限时引导去设置
function notifyFailure(result, fallbackTitle) {
  if (!result || result.status === 'cancel' || result.status === 'ok' || result.status === 'needPrivacy') return;
  if (result.status === 'tooLarge') {
    wx.showToast({ title: '图片过大，请换一张', icon: 'none' });
    return;
  }
  if (result.status === 'privacy') {
    wx.showToast({ title: '请先同意隐私保护指引', icon: 'none' });
    return;
  }
  if (result.status === 'undeclared') {
    wx.showModal({
      title: '照片功能暂不可用',
      content: '该功能正在开通中，可先手动填写信息保存，稍后再试。',
      showCancel: false,
      confirmText: '知道了'
    });
    return;
  }
  if (result.status === 'denied') {
    wx.showModal({
      title: '无法访问相册',
      content: '请在设置中允许访问照片后重试',
      confirmText: '去设置',
      cancelText: '取消',
      success(res) {
        if (res.confirm && wx.openSetting) {
          wx.openSetting({});
        }
      }
    });
    return;
  }
  // 其他异常：把平台返回的原始原因展示出来，便于定位具体拦截原因
  const detail = (result.error && result.error.errMsg) || '';
  wx.showModal({
    title: '选择照片失败',
    content: detail || fallbackTitle || '请稍后重试',
    showCancel: false,
    confirmText: '知道了'
  });
}

module.exports = {
  chooseImage,
  chooseImages,
  chooseAfterAgree,
  notifyFailure
};
