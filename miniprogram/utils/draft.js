// ============================================
// 添加单品页的本地记录（R27 / R28）
// 1. 录入草稿 add_item_draft_v1：只保留最近 1 条，7 天有效，仅存本地
// 2. 上一件 last_item_ref：复制上一件用的单品 id 与归属区
// 两者都不上云、不跨设备
// ============================================

const DRAFT_KEY = 'add_item_draft_v1';
const LAST_ITEM_KEY = 'last_item_ref';
const DRAFT_TTL = 7 * 24 * 60 * 60 * 1000;

function readJson(key) {
  try {
    const value = wx.getStorageSync(key);
    return value && typeof value === 'object' ? value : null;
  } catch (error) {
    console.warn('[Draft] 读取本地记录失败:', key, error);
    return null;
  }
}

function writeJson(key, value) {
  try {
    wx.setStorageSync(key, value);
    return true;
  } catch (error) {
    console.warn('[Draft] 写入本地记录失败:', key, error);
    return false;
  }
}

function removeKey(key) {
  try {
    wx.removeStorageSync(key);
  } catch (error) {
    console.warn('[Draft] 清除本地记录失败:', key, error);
  }
}

// 读取草稿：超期或结构损坏时静默清除并按无草稿处理
function loadDraft() {
  const draft = readJson(DRAFT_KEY);
  const expireAt = Number(draft && draft.expireAt);
  const shaped =
    draft &&
    (draft.mode === 'single'
      ? !!draft.form && typeof draft.form === 'object'
      : draft.mode === 'batch' && Array.isArray(draft.items) && draft.items.length > 0);
  if (!shaped || !(expireAt > 0)) {
    if (draft) removeKey(DRAFT_KEY);
    return null;
  }
  if (expireAt <= Date.now()) {
    removeKey(DRAFT_KEY);
    return null;
  }
  return draft;
}

// 写入草稿：新草稿直接覆盖旧草稿
function saveDraft(draft) {
  const savedAt = Date.now();
  return writeJson(DRAFT_KEY, Object.assign({}, draft, { savedAt, expireAt: savedAt + DRAFT_TTL }));
}

function clearDraft() {
  removeKey(DRAFT_KEY);
}

function loadLastItem() {
  const ref = readJson(LAST_ITEM_KEY);
  if (!ref || typeof ref.id !== 'string' || !ref.id) return null;
  return ref;
}

function saveLastItem(id, zone) {
  if (!id) return;
  writeJson(LAST_ITEM_KEY, { id, zone: zone === 'family' ? 'family' : 'personal', savedAt: Date.now() });
}

function clearLastItem() {
  removeKey(LAST_ITEM_KEY);
}

// 判断图片文件是否仍可读取：云文件视为有效，本地路径做一次存在性检查
function fileExists(path) {
  return new Promise((resolve) => {
    if (!path) {
      resolve(false);
      return;
    }
    if (path.indexOf('cloud://') === 0 || path.indexOf('/assets/') === 0) {
      resolve(true);
      return;
    }
    try {
      wx.getFileSystemManager().access({
        path,
        success: () => resolve(true),
        fail: () => resolve(false)
      });
    } catch (error) {
      resolve(false);
    }
  });
}

// 把临时文件转存到本地用户目录：小程序重启后临时路径会失效，转存后草稿恢复仍可用
function keepFile(path) {
  return new Promise((resolve) => {
    const base = (wx.env && wx.env.USER_DATA_PATH) || '';
    // 开发者工具临时路径为 http://tmp/，真机为 wxfile://tmp_xxx，这里只排除无需转存的路径
    if (!path || !base || path.indexOf('cloud://') === 0 || path.indexOf('/assets/') === 0 || path.indexOf(base) === 0) {
      resolve(path);
      return;
    }
    const matched = path.match(/\.[a-zA-Z0-9]+$/);
    const ext = matched ? matched[0] : '.jpg';
    const filePath = `${wx.env.USER_DATA_PATH}/mw_batch_${Date.now()}_${Math.floor(
      Math.random() * 100000
    )}${ext}`;
    wx.getFileSystemManager().saveFile({
      tempFilePath: path,
      filePath,
      success: (res) => resolve(res.savedFilePath || filePath),
      fail: (error) => {
        console.warn('[Draft] 图片转存失败:', error);
        resolve(path);
      }
    });
  });
}

// 删除条目独占的本地图片文件；删除失败不影响流程
function removeLocalFile(path) {
  // 只删批量录入自己生成的副本；真机用户目录前缀为 wxfile://usr，不能用 http://usr/ 判断
  const base = (wx.env && wx.env.USER_DATA_PATH) || '';
  if (!base || !path || path.indexOf(`${base}/mw_batch_`) !== 0) return;
  try {
    wx.getFileSystemManager().removeSavedFile({ filePath: path, fail: () => {} });
  } catch (error) {
    // 文件可能已不存在，忽略
  }
}

module.exports = {
  loadDraft,
  saveDraft,
  clearDraft,
  loadLastItem,
  saveLastItem,
  clearLastItem,
  fileExists,
  keepFile,
  removeLocalFile
};
