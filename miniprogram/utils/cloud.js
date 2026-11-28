// ============================================
// 用户身份与白名单（R13）
// 所有请求经由云函数 user，客户端只保存结果缓存
// ============================================
const FUNCTION = 'user';
const USER_ID_KEY = 'magic_wardrobe_user_id';
const ACCESS_KEY = 'magic_wardrobe_access';
// 单次启动内可缓存，超过后重新查询
const CACHE_TTL = 60 * 1000;

function readCache() {
  try {
    const raw = wx.getStorageSync(ACCESS_KEY);
    if (raw && typeof raw === 'object') {
      return {
        userId: typeof raw.userId === 'string' ? raw.userId : '',
        inWhitelist: raw.inWhitelist === true,
        isAdmin: raw.isAdmin === true,
        updatedAt: Number(raw.updatedAt) || 0
      };
    }
  } catch (error) {
    console.error('[Access] 读取权限缓存失败:', error);
  }
  return { userId: '', inWhitelist: false, isAdmin: false, updatedAt: 0 };
}

function writeCache(userId, inWhitelist, isAdmin) {
  const cache = {
    userId: userId || '',
    inWhitelist: inWhitelist === true,
    isAdmin: isAdmin === true,
    updatedAt: Date.now()
  };
  try {
    wx.setStorageSync(ACCESS_KEY, cache);
    if (cache.userId) {
      wx.setStorageSync(USER_ID_KEY, cache.userId);
    }
  } catch (error) {
    console.error('[Access] 保存权限缓存失败:', error);
  }
  return cache;
}

// 只更新 userId：权限字段与权限时间戳只由 check/refreshAccess 的结果写入，
// 避免首次安装时 ensureUserId 返回的 false 被当成有效权限缓存 60 秒
function writeUserId(userId) {
  if (!userId) return;
  const cached = readCache();
  try {
    wx.setStorageSync(USER_ID_KEY, userId);
    wx.setStorageSync(ACCESS_KEY, {
      userId,
      inWhitelist: cached.inWhitelist === true,
      isAdmin: cached.isAdmin === true,
      updatedAt: cached.updatedAt || 0
    });
  } catch (error) {
    console.error('[Access] 保存用户 ID 失败:', error);
  }
}

// 同步读取缓存：页面首帧直接使用，避免入口闪烁
function getCachedAccess() {
  const cache = readCache();
  let storedId = '';
  try {
    storedId = wx.getStorageSync(USER_ID_KEY) || '';
  } catch (error) {
    storedId = '';
  }
  return {
    userId: cache.userId || storedId || '',
    whitelisted: cache.inWhitelist === true,
    isAdmin: cache.isAdmin === true,
    updatedAt: cache.updatedAt || 0,
    loaded: cache.updatedAt > 0
  };
}

// 云开发初始化的完成信号（app.js onLaunch 中由 store.init 赋值）
function waitCloud() {
  const app = typeof getApp === 'function' ? getApp() : null;
  const ready = app && app.globalData && app.globalData.readyPromise;
  if (ready && typeof ready.then === 'function') {
    return ready.then(
      () => true,
      () => false
    );
  }
  return Promise.resolve(!!wx.cloud);
}

function call(action, data) {
  return waitCloud()
    .then(() => {
      if (!wx.cloud || !wx.cloud.callFunction) {
        const error = new Error('云能力不可用');
        error.code = 'NO_CLOUD';
        throw error;
      }
      return wx.cloud.callFunction({
        name: FUNCTION,
        data: Object.assign({ action }, data || {})
      });
    })
    .then((res) => {
      const result = (res && res.result) || {};
      if (result.ok) {
        return result.data || {};
      }
      const error = new Error(result.message || '请求失败');
      error.code = result.code || 'ERROR';
      throw error;
    });
}

// 获取用户 ID：失败时沿用本地缓存，不阻塞主流程
function ensureUserId() {
  return call('ensureUserId')
    .then((data) => {
      if (data.userId) {
        writeUserId(data.userId);
        return data.userId;
      }
      return getCachedAccess().userId;
    })
    .catch((error) => {
      console.error('[Access] 获取用户 ID 失败:', error);
      return getCachedAccess().userId;
    });
}

// 白名单查询：失败时沿用上次缓存；无缓存按不在白名单处理
function checkWhitelist(force) {
  const cached = getCachedAccess();
  if (!force && cached.loaded && Date.now() - cached.updatedAt < CACHE_TTL) {
    return Promise.resolve(cached);
  }
  return call('check')
    .then((data) => {
      const cache = writeCache(data.userId, data.inWhitelist, data.isAdmin);
      return {
        userId: cache.userId,
        whitelisted: cache.inWhitelist,
        isAdmin: cache.isAdmin,
        updatedAt: cache.updatedAt,
        loaded: true
      };
    })
    .catch((error) => {
      console.error('[Access] 白名单查询失败:', error);
      return getCachedAccess();
    });
}

// 启动时静默刷新一次，不阻塞首页
function refreshAccess() {
  return ensureUserId().then(() => checkWhitelist(true));
}

function findUser(userId) {
  return call('find', { userId });
}

function listWhitelist() {
  return call('list');
}

function addWhitelist(userId, note) {
  return call('add', { userId, note });
}

function removeWhitelist(userId) {
  return call('remove', { userId });
}

// 意见反馈管理（R48）：只读查询统一走 submit-feedback 云函数，服务端校验管理员
const FEEDBACK_FUNCTION = 'submit-feedback';

function callFeedback(action, data) {
  return waitCloud()
    .then(() => {
      if (!wx.cloud || !wx.cloud.callFunction) {
        const error = new Error('云能力不可用');
        error.code = 'NO_CLOUD';
        throw error;
      }
      return wx.cloud.callFunction({
        name: FEEDBACK_FUNCTION,
        data: Object.assign({ action }, data || {})
      });
    })
    .then((res) => {
      const result = (res && res.result) || {};
      if (result.code === 0) {
        return result.data || {};
      }
      const error = new Error(result.message || '请求失败');
      if (result.code === 4043) {
        error.code = 'NOT_FOUND';
      } else if (result.code === 403) {
        error.code = 'FORBIDDEN';
      } else {
        error.code = 'ERROR';
      }
      throw error;
    });
}

function listFeedback(type, offset) {
  return callFeedback('list', { type: type || '', offset: offset || 0 });
}

function feedbackDetail(id) {
  return callFeedback('detail', { id });
}

module.exports = {
  getCachedAccess,
  ensureUserId,
  checkWhitelist,
  refreshAccess,
  findUser,
  listWhitelist,
  addWhitelist,
  removeWhitelist,
  listFeedback,
  feedbackDetail
};
