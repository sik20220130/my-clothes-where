// ============================================
// 数据仓库（本地缓存 + 微信云开发同步）
// ============================================
// 页面统一通过同步方法读取内存缓存，保证渲染逻辑不变；
// 数据变更时会同时写入本地缓存并异步同步到云数据库。
// 云环境：cloud1-d5ghmekgecd229e76
// 云数据库集合：wardrobe_data（每个用户一条，仅创建者可读写）
// 数据契约：Requirements_Decomposer/.../02-data-contract.md
// ============================================

const { clothes: sampleClothes } = require('../data/clothes');
const { wardrobes: sampleWardrobes } = require('../data/wardrobes');

const CLOUD_ENV = 'cloud1-d5ghmekgecd229e76';
const COLLECTION = 'wardrobe_data';
const STORAGE_KEY = 'magic_wardrobe_data_v2';
const UPLOAD_CONCURRENCY = 5;
// 上传台账：fileID → 上传时间，用于核对引用并回收孤儿云文件
const UPLOAD_LEDGER_KEY = 'magic_wardrobe_uploads_v1';
const ORPHAN_GRACE_MS = 10 * 60 * 1000;

let cache = null;
let database = null;
let docId = '';
let cloudState = 'idle'; // idle | ready | disabled
let initPromise = null;
let writeChain = Promise.resolve();

// 图片上传队列（并发上限 5）
let uploadActive = 0;
const uploadQueue = [];

const DEFAULT_NICKNAME = '衣橱主人';
const DEFAULT_AVATAR = '/assets/avatar/default.png';
const NICKNAME_MAX = 10;

function createDefaultState() {
  return {
    items: [],
    wardrobes: [],
    looks: [],
    lookFavorites: [],
    members: [],
    // 个人资料：旧数据无 profile 时按默认昵称与内置头像展示
    profile: { nickname: DEFAULT_NICKNAME, avatar: DEFAULT_AVATAR, updatedAt: 0 },
    // 是否通过「载入示例数据」写入过示例，仅用于标记，不参与业务排序
    demoLoaded: false,
    // 删除墓碑：id → 删除时间戳，防止云端旧数据在合并时把已删除记录复活
    deleted: { items: {}, wardrobes: {}, looks: {}, members: {} },
    onboardingDone: false,
    updatedAt: 0
  };
}

// 个人资料归一：昵称 trim 后兜底默认值，头像非字符串按默认图
function normalizeProfile(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const nickname = typeof source.nickname === 'string' ? source.nickname.trim() : '';
  const avatar = typeof source.avatar === 'string' ? source.avatar : '';
  return {
    nickname: nickname ? nickname.slice(0, NICKNAME_MAX) : DEFAULT_NICKNAME,
    avatar: avatar || DEFAULT_AVATAR,
    updatedAt: Number(source.updatedAt) || 0
  };
}

function normalizeItem(raw) {
  const item = Object.assign({}, raw);
  // 旧数据没有 updatedAt 时，用入库时间兜底
  item.updatedAt = Number(item.updatedAt) || Date.parse(item.addedAt) || 0;
  item.syncState = item.syncState === 'pending' ? 'pending' : 'synced';
  return item;
}

function normalizeRecord(raw) {
  const record = Object.assign({}, raw);
  record.updatedAt = Number(record.updatedAt) || 0;
  return record;
}

// 搭配额外契约：favorite 非 true 一律 false，cover 非字符串按空串
function normalizeLook(raw) {
  const look = normalizeRecord(raw);
  look.favorite = look.favorite === true;
  look.cover = typeof look.cover === 'string' ? look.cover : '';
  look.syncState = look.syncState === 'pending' ? 'pending' : 'synced';
  return look;
}

// 墓碑归一：字段缺失或类型异常一律回落空对象，兼容历史数据
function normalizeDeleted(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const pick = (value) =>
    value && typeof value === 'object' && !Array.isArray(value) ? Object.assign({}, value) : {};
  return {
    items: pick(source.items),
    wardrobes: pick(source.wardrobes),
    looks: pick(source.looks),
    members: pick(source.members)
  };
}

// 字段缺失或类型异常一律回落空数组，不再回落示例数据
function normalizeState(raw) {
  const source = raw || {};
  return {
    items: Array.isArray(source.items) ? source.items.map(normalizeItem) : [],
    wardrobes: Array.isArray(source.wardrobes) ? source.wardrobes.map(normalizeRecord) : [],
    looks: Array.isArray(source.looks) ? source.looks.map(normalizeLook) : [],
    lookFavorites: Array.isArray(source.lookFavorites) ? source.lookFavorites : [],
    members: Array.isArray(source.members) ? source.members.map(normalizeRecord) : [],
    profile: normalizeProfile(source.profile),
    demoLoaded: source.demoLoaded === true,
    deleted: normalizeDeleted(source.deleted),
    onboardingDone: source.onboardingDone === true,
    updatedAt: Number(source.updatedAt) || 0
  };
}

function loadLocal() {
  try {
    const cached = wx.getStorageSync(STORAGE_KEY);
    if (cached) {
      return normalizeState(cached);
    }
  } catch (error) {
    console.error('[Wardrobe] 读取本地缓存失败:', error);
  }
  return null;
}

function saveLocal() {
  try {
    wx.setStorageSync(STORAGE_KEY, {
      items: cache.items,
      wardrobes: cache.wardrobes,
      looks: cache.looks,
      lookFavorites: cache.lookFavorites,
      members: cache.members,
      profile: cache.profile,
      demoLoaded: cache.demoLoaded === true,
      deleted: cache.deleted,
      onboardingDone: cache.onboardingDone === true,
      updatedAt: cache.updatedAt
    });
  } catch (error) {
    console.error('[Wardrobe] 保存本地缓存失败:', error);
  }
}

function getData() {
  if (!cache) {
    cache = loadLocal() || createDefaultState();
    saveLocal();
  }
  return cache;
}

function hasData(state) {
  return !!(
    state &&
    ((state.items && state.items.length) ||
      (state.wardrobes && state.wardrobes.length) ||
      (state.looks && state.looks.length))
  );
}

// 是否存在删除墓碑：有墓碑时必须走合并，不能直接以云端为准
function hasTombstones(state) {
  if (!state || !state.deleted) return false;
  return ['items', 'wardrobes', 'looks', 'members'].some((key) => {
    const map = state.deleted[key] || {};
    return Object.keys(map).length > 0;
  });
}

// 本地路径可能是 wxfile://、http://tmp/、http://usr/；cloud:// 与真实网络地址视为远程
function isLocalImagePath(path) {
  if (!path) return false;
  if (path.indexOf('cloud://') === 0) return false;
  if (path.indexOf('http://tmp/') === 0 || path.indexOf('http://usr/') === 0) return true;
  if (path.indexOf('http') === 0) return false;
  return true;
}

function loadUploadLedger() {
  try {
    const ledger = wx.getStorageSync(UPLOAD_LEDGER_KEY);
    if (ledger && typeof ledger === 'object') return ledger;
  } catch (error) {
    console.error('[Wardrobe] 读取上传台账失败:', error);
  }
  return {};
}

function saveUploadLedger(ledger) {
  try {
    wx.setStorageSync(UPLOAD_LEDGER_KEY, ledger);
  } catch (error) {
    console.error('[Wardrobe] 保存上传台账失败:', error);
  }
}

// 上传成功即登记：后续按引用情况判定是否为孤儿
function recordUpload(fileID) {
  if (!fileID || fileID.indexOf('cloud://') !== 0) return;
  const ledger = loadUploadLedger();
  ledger[fileID] = Date.now();
  saveUploadLedger(ledger);
}

// 把整份数据写入云数据库；docId 为空时新建记录
function pushCloud() {
  if (cloudState !== 'ready' || !database || !cache) {
    return Promise.resolve(false);
  }
  if (!cache.updatedAt) {
    cache.updatedAt = Date.now();
  }
  const payload = {
    items: cache.items,
    wardrobes: cache.wardrobes,
    looks: cache.looks,
    lookFavorites: cache.lookFavorites,
    members: cache.members,
    profile: cache.profile,
    demoLoaded: cache.demoLoaded === true,
    deleted: cache.deleted,
    onboardingDone: cache.onboardingDone === true,
    updatedAt: cache.updatedAt
  };
  if (docId) {
    return database
      .collection(COLLECTION)
      .doc(docId)
      .set({ data: payload })
      .then(() => true)
      .catch((error) => {
        console.error('[Wardrobe] 云端更新失败:', error);
        return false;
      });
  }
  return database
    .collection(COLLECTION)
    .add({ data: payload })
    .then((res) => {
      docId = res._id;
      return true;
    })
    .catch((error) => {
      console.error('[Wardrobe] 云端写入失败:', error);
      return false;
    });
}

// 云端同步成功：已上传图片的单品置为已同步，仍依赖本地图片的保持待同步
function markAllSynced() {
  let changed = false;
  (cache.items || []).forEach((item) => {
    if (isLocalImagePath(item.image)) {
      if (item.syncState !== 'pending') {
        item.syncState = 'pending';
        changed = true;
      }
      return;
    }
    if (item.syncState !== 'synced') {
      item.syncState = 'synced';
      changed = true;
    }
  });
  if (changed) {
    saveLocal();
  }
}

// 云端同步失败：仍依赖本地图片的单品标记为待同步
function markLocalImagesPending() {
  let changed = false;
  (cache.items || []).forEach((item) => {
    if (isLocalImagePath(item.image) && item.syncState !== 'pending') {
      item.syncState = 'pending';
      changed = true;
    }
  });
  if (changed) {
    saveLocal();
  }
}

// 本地缓存立即生效，云端按顺序串行同步，避免并发覆盖
function persist() {
  const data = getData();
  data.updatedAt = Date.now();
  saveLocal();
  writeChain = writeChain
    .then(() => initPromise || init())
    .then(() => pushCloud())
    .then((ok) => {
      if (ok) {
        markAllSynced();
      } else {
        markLocalImagesPending();
      }
      return ok;
    })
    .catch((error) => {
      console.error('[Wardrobe] 数据同步异常:', error);
      markLocalImagesPending();
      return false;
    });
  return writeChain;
}

// 按 id 合并两组数据：同 id 取 updatedAt 较新的一条
function mergeById(localArr, remoteArr) {
  const map = new Map();
  (remoteArr || []).forEach((item) => {
    if (item && item.id) map.set(item.id, item);
  });
  (localArr || []).forEach((item) => {
    if (!item || !item.id) return;
    const old = map.get(item.id);
    if (!old) {
      map.set(item.id, item);
      return;
    }
    if ((item.updatedAt || 0) >= (old.updatedAt || 0)) {
      map.set(item.id, item);
    }
  });
  return Array.from(map.values());
}

// 统计本地相对云端贡献了多少条记录（用于合并提示）
function countLocalContribution(local, remote) {
  let count = 0;
  ['items', 'wardrobes', 'looks', 'members'].forEach((key) => {
    const remoteMap = new Map((remote[key] || []).map((item) => [item.id, item]));
    (local[key] || []).forEach((item) => {
      const old = remoteMap.get(item.id);
      if (!old) {
        count += 1;
        return;
      }
      if ((item.updatedAt || 0) > (old.updatedAt || 0)) {
        count += 1;
      }
    });
  });
  const remoteFavorites = new Set(remote.lookFavorites || []);
  (local.lookFavorites || []).forEach((id) => {
    if (!remoteFavorites.has(id)) count += 1;
  });
  return count;
}

// 墓碑合并：两端并集，同一 id 取较晚的删除时间
function mergeDeleted(local, remote) {
  const result = { items: {}, wardrobes: {}, looks: {}, members: {} };
  ['items', 'wardrobes', 'looks', 'members'].forEach((key) => {
    const a = (local && local[key]) || {};
    const b = (remote && remote[key]) || {};
    Object.keys(a).forEach((id) => {
      result[key][id] = Number(a[id]) || 0;
    });
    Object.keys(b).forEach((id) => {
      result[key][id] = Math.max(result[key][id] || 0, Number(b[id]) || 0);
    });
  });
  return result;
}

// 按墓碑剔除已删除记录，避免云端旧数据把删除结果复活
function filterDeleted(list, deleted) {
  if (!deleted) return list || [];
  return (list || []).filter((item) => item && item.id && !deleted[item.id]);
}

function mergeStates(local, remote) {
  const deleted = mergeDeleted(local.deleted, remote.deleted);
  // 资料跟随 updatedAt 较新的一端，避免旧设备把新头像/昵称覆盖回去
  const localProfile = normalizeProfile(local.profile);
  const remoteProfile = normalizeProfile(remote.profile);
  const profile =
    localProfile.updatedAt > remoteProfile.updatedAt ? localProfile : remoteProfile;
  // 示例标记跟随整份数据较新的一端
  const preferLocal = (local.updatedAt || 0) >= (remote.updatedAt || 0);
  const state = {
    items: filterDeleted(mergeById(local.items, remote.items), deleted.items),
    wardrobes: filterDeleted(mergeById(local.wardrobes, remote.wardrobes), deleted.wardrobes),
    looks: filterDeleted(mergeById(local.looks, remote.looks), deleted.looks),
    members: filterDeleted(mergeById(local.members, remote.members), deleted.members),
    lookFavorites: Array.from(
      new Set((remote.lookFavorites || []).concat(local.lookFavorites || []))
    ),
    profile,
    demoLoaded: preferLocal ? local.demoLoaded === true : remote.demoLoaded === true,
    deleted,
    // 任一端已完成引导即视为完成，避免旧设备把状态改回 false
    onboardingDone: local.onboardingDone === true || remote.onboardingDone === true,
    updatedAt: Math.max(local.updatedAt || 0, remote.updatedAt || 0)
  };
  return {
    state,
    localContributed: countLocalContribution(local, remote) > 0,
    dirty: JSON.stringify(state) !== JSON.stringify(normalizeState(remote))
  };
}

function init() {
  if (initPromise) {
    return initPromise;
  }
  cache = loadLocal();
  initPromise = new Promise((resolve) => {
    if (!wx.cloud) {
      cloudState = 'disabled';
      if (!cache) {
        cache = createDefaultState();
        saveLocal();
      }
      resolve(false);
      return;
    }
    try {
      wx.cloud.init({ env: CLOUD_ENV, traceUser: true });
    } catch (error) {
      console.error('[Wardrobe] 云开发初始化失败:', error);
      cloudState = 'disabled';
      if (!cache) {
        cache = createDefaultState();
        saveLocal();
      }
      resolve(false);
      return;
    }
    database = wx.cloud.database();
    database
      .collection(COLLECTION)
      .where({ _openid: '{openid}' })
      // 多端并发首次初始化可能产生多条文档：始终取最新一条，避免绑定旧副本
      .orderBy('updatedAt', 'desc')
      .limit(1)
      .get()
      .then((res) => {
        const doc = res.data && res.data[0];
        cloudState = 'ready';
        if (!doc) {
          // 云端无记录：本地有数据、已完成引导或改过资料才推送，全新空态不写云
          if (!cache) cache = createDefaultState();
          return hasData(cache) ||
            cache.onboardingDone === true ||
            (cache.profile && cache.profile.updatedAt > 0)
            ? pushCloud()
            : false;
        }
        docId = doc._id;
        const remote = normalizeState(doc);
        if (!cache) cache = createDefaultState();
        // 本机没有任何数据、无删除墓碑且未改过资料：直接以云端为准，但引导完成标记取或
        const localProfileTouched = !!(cache.profile && cache.profile.updatedAt > 0);
        if (!hasData(cache) && !hasTombstones(cache) && !localProfileTouched) {
          cache = Object.assign({}, remote, {
            onboardingDone: remote.onboardingDone === true || cache.onboardingDone === true
          });
          saveLocal();
          return true;
        }
        const merged = mergeStates(cache, remote);
        cache = merged.state;
        saveLocal();
        if (merged.localContributed) {
          wx.showToast({ title: '已合并本机与云端数据', icon: 'none' });
        }
        if (merged.dirty) {
          return pushCloud();
        }
        return true;
      })
      .then((ok) => {
        resolve(!!ok);
        migrateLocalImages();
        // 启动后核对上传台账，回收未被引用的孤儿云文件
        sweepOrphanFiles();
      })
      .catch((error) => {
        console.error('[Wardrobe] 云端数据加载失败，暂用本地缓存:', error);
        cloudState = 'disabled';
        if (!cache) {
          cache = createDefaultState();
          saveLocal();
        }
        resolve(false);
      });
  });
  return initPromise;
}

function isCloudReady() {
  return cloudState === 'ready';
}

// 新手引导是否需要展示：只要未完成过就展示一次，不再看单品数量
function isOnboardingNeeded() {
  const data = getData();
  return data.onboardingDone !== true;
}

// 完成新手引导：写入标记并同步云端（空数据也会写入，保证换设备不重复引导）
function completeOnboarding() {
  const data = getData();
  if (data.onboardingDone === true) {
    return;
  }
  data.onboardingDone = true;
  persist();
}

// ---------- 图片：压缩 + 并发上传 ----------

// 云存储体积目标：超过则逐级降低质量，控制存储成本
const IMAGE_SIZE_TARGET = 300 * 1024;
const IMAGE_MAX_SIDE = 1600;
const COMPRESS_QUALITIES = [80, 70, 62, 55];

function getFileSize(filePath) {
  return new Promise((resolve) => {
    if (!wx.getFileSystemManager) {
      resolve(0);
      return;
    }
    wx.getFileSystemManager().getFileInfo({
      filePath,
      success: (res) => resolve(res.size || 0),
      fail: () => resolve(0)
    });
  });
}

function getImageInfo(filePath) {
  return new Promise((resolve) => {
    wx.getImageInfo({
      src: filePath,
      success: (res) => resolve({ width: res.width || 0, height: res.height || 0 }),
      fail: () => resolve(null)
    });
  });
}

// 按长边上限换算压缩宽度，竖图也不会超过上限
function computeCompressedWidth(width, height, maxSide) {
  const longest = Math.max(width, height);
  if (!longest) {
    return maxSide;
  }
  return Math.max(1, Math.round((width * maxSide) / longest));
}

// 上传前压缩：长边 ≤1600；体积超过目标时逐级降质量，直到达标或用尽档位
function compressImage(filePath) {
  if (!filePath || !wx.compressImage) {
    return Promise.resolve(filePath);
  }
  return Promise.all([getFileSize(filePath), getImageInfo(filePath)]).then(
    ([size, info]) => {
      const compressedWidth = info
        ? computeCompressedWidth(info.width, info.height, IMAGE_MAX_SIDE)
        : IMAGE_MAX_SIDE;
      const needResize = info
        ? Math.max(info.width, info.height) > IMAGE_MAX_SIDE
        : true;
      // 已达标且长边未超限：不重复压缩，避免画质损失
      if (size > 0 && size <= IMAGE_SIZE_TARGET && !needResize) {
        return filePath;
      }
      let lastPath = filePath;
      const step = (index) => {
        if (index >= COMPRESS_QUALITIES.length) {
          return lastPath;
        }
        return new Promise((resolve) => {
          wx.compressImage({
            src: filePath,
            quality: COMPRESS_QUALITIES[index],
            compressedWidth,
            success(res) {
              const path = res.tempFilePath || filePath;
              lastPath = path;
              getFileSize(path).then((nextSize) => {
                if (nextSize > 0 && nextSize <= IMAGE_SIZE_TARGET) {
                  resolve(path);
                } else {
                  step(index + 1).then(resolve);
                }
              });
            },
            fail() {
              step(index + 1).then(resolve);
            }
          });
        });
      };
      return step(0);
    }
  );
}

function runUploadQueue() {
  while (uploadActive < UPLOAD_CONCURRENCY && uploadQueue.length > 0) {
    const job = uploadQueue.shift();
    uploadActive += 1;
    job
      .run()
      .then((fileID) => job.resolve(fileID))
      .catch(() => job.resolve(''))
      .then(() => {
        uploadActive -= 1;
        runUploadQueue();
      });
  }
}

function enqueueUpload(run) {
  return new Promise((resolve) => {
    uploadQueue.push({ run, resolve });
    runUploadQueue();
  });
}

function uploadImage(filePath) {
  if (!filePath || cloudState !== 'ready' || !wx.cloud) {
    return Promise.resolve('');
  }
  if (filePath.indexOf('cloud://') === 0 || !isLocalImagePath(filePath)) {
    return Promise.resolve(filePath);
  }
  const matched = filePath.match(/\.[a-zA-Z0-9]+$/);
  const ext = matched ? matched[0] : '.jpg';
  const cloudPath = `wardrobe/${Date.now()}_${Math.floor(Math.random() * 1000000)}${ext}`;
  return enqueueUpload(() =>
    wx.cloud
      .uploadFile({ cloudPath, filePath })
      .then((res) => {
        const fileID = res.fileID || '';
        recordUpload(fileID);
        return fileID;
      })
      .catch((error) => {
        console.error('[Wardrobe] 图片上传失败:', error);
        return '';
      })
  );
}

// 首次接入云开发时，把本地已有的图片压缩后迁移到云存储
function migrateLocalImages() {
  if (cloudState !== 'ready') return;
  const tasks = [];
  getData().items.forEach((item) => {
    if (isLocalImagePath(item.image)) {
      tasks.push(
        compressImage(item.image)
          .then((path) => uploadImage(path))
          .then((fileID) => {
            if (fileID) item.image = fileID;
          })
      );
    }
  });
  getData().wardrobes.forEach((cabinet) => {
    if (isLocalImagePath(cabinet.cover)) {
      tasks.push(
        compressImage(cabinet.cover)
          .then((path) => uploadImage(path))
          .then((fileID) => {
            if (fileID) cabinet.cover = fileID;
          })
      );
    }
  });
  getData().looks.forEach((look) => {
    if (isLocalImagePath(look.cover)) {
      tasks.push(
        compressImage(look.cover)
          .then((path) => uploadImage(path))
          .then((fileID) => {
            if (fileID) look.cover = fileID;
          })
      );
    }
  });
  if (!tasks.length) return;
  Promise.all(tasks).then(() => persist());
}

function getState() {
  return getData();
}

// 保存个人资料：昵称必填由页面校验，此处兜底保留原昵称；头像为空时保留原头像
function setProfile(nickname, avatar) {
  const data = getData();
  const prev = normalizeProfile(data.profile);
  const rawName = typeof nickname === 'string' ? nickname.trim().slice(0, NICKNAME_MAX) : '';
  const nextAvatar = typeof avatar === 'string' && avatar ? avatar : prev.avatar;
  data.profile = {
    nickname: rawName || prev.nickname,
    avatar: nextAvatar || DEFAULT_AVATAR,
    updatedAt: Date.now()
  };
  persist();
  return data.profile;
}

// 喜欢的单品优先展示，其余按加入时间倒序
function getSortedItems() {
  return getData().items.slice().sort((a, b) => {
    if (!!a.favorite !== !!b.favorite) {
      return a.favorite ? -1 : 1;
    }
    return String(b.addedAt).localeCompare(String(a.addedAt));
  });
}

function touch(record) {
  record.updatedAt = Date.now();
  return record;
}

// 记录删除墓碑：删除按 id 幂等，重复删除同一 id 只会刷新墓碑时间
function markDeleted(key, id) {
  if (!id) return;
  const data = getData();
  if (!data.deleted || !data.deleted[key]) {
    data.deleted = normalizeDeleted(data.deleted);
  }
  data.deleted[key][id] = Date.now();
}

function addItem(item) {
  const data = getData();
  const next = touch(
    Object.assign({ syncState: 'synced', favorite: false }, item)
  );
  // 按 id 幂等：同一草稿重复保存时覆盖，避免重复点击产生多条记录
  const exists = data.items.some((current) => current.id === next.id);
  data.items = exists
    ? data.items.map((current) =>
        current.id === next.id ? Object.assign({}, current, next) : current
      )
    : [next].concat(data.items);
  persist();
}

function updateItem(item) {
  const data = getData();
  data.items = data.items.map((current) =>
    current.id === item.id ? touch(Object.assign({}, current, item)) : current
  );
  persist();
}

function removeItem(id) {
  const data = getData();
  markDeleted('items', id);
  data.items = data.items.filter((item) => item.id !== id);
  persist();
}

// 写操作短节流：同一目标 300ms 内的重复触发直接忽略，避免网络慢时连点导致状态抖动
const WRITE_GUARD_MS = 300;
const writeGuards = {};
function allowWrite(key) {
  const now = Date.now();
  if (writeGuards[key] && now - writeGuards[key] < WRITE_GUARD_MS) {
    return false;
  }
  writeGuards[key] = now;
  return true;
}

// 切换「喜欢」状态
function toggleFavorite(id) {
  const data = getData();
  const target = data.items.find((item) => item.id === id);
  if (!target) return false;
  // 连点拦截：返回当前状态，不产生一次额外翻转
  if (!allowWrite(`fav:${id}`)) return !!target.favorite;
  let nextValue = false;
  data.items = data.items.map((item) => {
    if (item.id !== id) return item;
    nextValue = !item.favorite;
    return touch(Object.assign({}, item, { favorite: nextValue }));
  });
  persist();
  return nextValue;
}

function moveItem(itemId, wardrobeId) {
  const data = getData();
  data.items = data.items.map((item) =>
    item.id === itemId ? touch(Object.assign({}, item, { wardrobeId })) : item
  );
  persist();
}

function getCabinet(id) {
  return getData().wardrobes.find((cabinet) => cabinet.id === id) || null;
}

function addCabinet(cabinet) {
  const data = getData();
  const next = Object.assign({}, cabinet);
  next.createdAt = Number(next.createdAt) || Date.now();
  touch(next);
  // 按 id 幂等：重复提交同一草稿不新增衣橱
  const exists = data.wardrobes.some((current) => current.id === next.id);
  data.wardrobes = exists
    ? data.wardrobes.map((current) =>
        current.id === next.id
          ? touch(Object.assign({}, current, next, { createdAt: current.createdAt }))
          : current
      )
    : data.wardrobes.concat([next]);
  persist();
}

function updateCabinet(cabinet) {
  const data = getData();
  data.wardrobes = data.wardrobes.map((current) =>
    current.id === cabinet.id ? touch(Object.assign({}, current, cabinet)) : current
  );
  persist();
}

// 删除衣橱时的转移目标：剩余衣橱中创建最早的一个；无 createdAt 的旧数据按 id 升序兜底
function getTransferTarget(id) {
  const remaining = getData().wardrobes.filter((current) => current.id !== id);
  if (remaining.length === 0) {
    return null;
  }
  return remaining.slice().sort((a, b) => {
    const createdA = Number(a.createdAt) || 0;
    const createdB = Number(b.createdAt) || 0;
    if (createdA !== createdB) {
      return createdA - createdB;
    }
    return String(a.id).localeCompare(String(b.id));
  })[0];
}

// 删除衣橱：单品批量转移到最早的剩余衣橱，一次保存；仅剩一个衣橱时不允许删除
function removeWardrobe(id) {
  const data = getData();
  const cabinet = data.wardrobes.find((current) => current.id === id);
  if (!cabinet) {
    return { ok: false, reason: 'notfound' };
  }
  const target = getTransferTarget(id);
  if (!target) {
    return { ok: false, reason: 'last' };
  }
  const moved = data.items.filter((item) => item.wardrobeId === id).length;
  markDeleted('wardrobes', id);
  data.wardrobes = data.wardrobes.filter((current) => current.id !== id);
  data.items = data.items.map((item) =>
    item.wardrobeId === id
      ? touch(Object.assign({}, item, { wardrobeId: target.id }))
      : item
  );
  persist();
  return { ok: true, moved, targetName: target.name };
}

function toggleCabinetShare(id) {
  const data = getData();
  if (!data.wardrobes.some((cabinet) => cabinet.id === id)) return;
  if (!allowWrite(`share:${id}`)) return;
  data.wardrobes = data.wardrobes.map((cabinet) =>
    cabinet.id === id
      ? touch(Object.assign({}, cabinet, { isShared: !cabinet.isShared }))
      : cabinet
  );
  persist();
}

// 拍照/相册图片：本地持久化 → 压缩 → 云存储上传，返回 cloud:// 或本地路径
function saveImage(tempFilePath) {
  if (!tempFilePath) {
    return Promise.resolve('');
  }
  if (!isLocalImagePath(tempFilePath)) {
    return Promise.resolve(tempFilePath);
  }
  const userDataPath = (wx.env && wx.env.USER_DATA_PATH) || '';
  if (userDataPath && tempFilePath.indexOf(userDataPath) === 0) {
    return (initPromise || init())
      .then(() => compressImage(tempFilePath))
      .then((compressedPath) => uploadImage(compressedPath))
      .then((fileID) => fileID || tempFilePath);
  }
  if (!userDataPath) {
    return Promise.resolve(tempFilePath);
  }
  return new Promise((resolve) => {
    const fs = wx.getFileSystemManager();
    const matched = tempFilePath.match(/\.[a-zA-Z0-9]+$/);
    const ext = matched ? matched[0] : '.jpg';
    const filePath = `${userDataPath}/mw_${Date.now()}_${Math.floor(
      Math.random() * 1000
    )}${ext}`;
    fs.saveFile({
      tempFilePath,
      filePath,
      success(res) {
        resolve(res.savedFilePath || filePath);
      },
      fail(error) {
        console.error('[Wardrobe] 图片本地保存失败:', error);
        resolve(tempFilePath);
      }
    });
  }).then((localPath) => {
    if (!localPath) return '';
    return compressImage(localPath)
      .then((compressedPath) => (initPromise || init()).then(() => uploadImage(compressedPath)))
      .then((fileID) => fileID || localPath);
  });
}

function getMembers() {
  return getData().members;
}

function addMember(member) {
  const data = getData();
  const next = touch(Object.assign({}, member));
  // 按 id 幂等：重复提交同一成员不会产生重复记录
  const exists = data.members.some((current) => current.id === next.id);
  data.members = exists
    ? data.members.map((current) => (current.id === next.id ? next : current))
    : data.members.concat([next]);
  persist();
}

function removeMember(id) {
  const data = getData();
  if (data.members.length <= 1) {
    return false;
  }
  markDeleted('members', id);
  data.members = data.members.filter((member) => member.id !== id);
  persist();
  return true;
}

function getLook(id) {
  return getData().looks.find((look) => look.id === id) || null;
}

// 搭配喜欢：与 lookFavorites（灵感收藏，本期不展示）是两套数据，互不影响
function toggleLookFavorite(id) {
  const data = getData();
  const target = data.looks.find((look) => look.id === id);
  if (!target) return false;
  // 连点拦截：返回当前状态，不产生一次额外翻转
  if (!allowWrite(`lookFav:${id}`)) return target.favorite === true;
  let nextValue = false;
  data.looks = data.looks.map((look) => {
    if (look.id !== id) return look;
    nextValue = look.favorite !== true;
    return touch(Object.assign({}, look, { favorite: nextValue }));
  });
  persist();
  return nextValue;
}

// 设置搭配封面：本地路径先展示并标记未同步，云端文件 ID 直接视为已同步
function setLookCover(id, cover) {
  const data = getData();
  const value = typeof cover === 'string' ? cover : '';
  const pending = isLocalImagePath(value);
  data.looks = data.looks.map((look) =>
    look.id === id
      ? touch(
          Object.assign({}, look, {
            cover: value,
            syncState: pending ? 'pending' : 'synced'
          })
        )
      : look
  );
  persist();
}

// 喜欢在前，组内按 updatedAt 倒序
function getSortedLooks() {
  return getData().looks.slice().sort((a, b) => {
    if (!!a.favorite !== !!b.favorite) {
      return a.favorite ? -1 : 1;
    }
    return (b.updatedAt || 0) - (a.updatedAt || 0);
  });
}

function addLook(look) {
  const data = getData();
  const cover = typeof look.cover === 'string' ? look.cover : '';
  const next = touch(
    Object.assign({ favorite: false, cover: '', syncState: 'synced' }, look, {
      cover,
      syncState: isLocalImagePath(cover) ? 'pending' : 'synced'
    })
  );
  // 按 id 幂等：重复保存同一草稿时更新已有记录并保留喜欢状态
  const exists = data.looks.some((current) => current.id === next.id);
  data.looks = exists
    ? data.looks.map((current) =>
        current.id === next.id
          ? touch(
              Object.assign({}, current, {
                name: next.name,
                itemIds: next.itemIds,
                cover,
                syncState: next.syncState
              })
            )
          : current
      )
    : [next].concat(data.looks);
  persist();
}

function updateLook(look) {
  const data = getData();
  data.looks = data.looks.map((current) => {
    if (current.id !== look.id) return current;
    const patch = { name: look.name, itemIds: look.itemIds };
    // 编辑页可同时更新封面，保留原 favorite
    if (typeof look.cover === 'string') {
      patch.cover = look.cover;
      patch.syncState = isLocalImagePath(look.cover) ? 'pending' : 'synced';
    }
    return touch(Object.assign({}, current, patch));
  });
  persist();
}

function removeLook(id) {
  const data = getData();
  markDeleted('looks', id);
  data.looks = data.looks.filter((look) => look.id !== id);
  data.lookFavorites = (data.lookFavorites || []).filter((lookId) => lookId !== id);
  persist();
}

const NAME_MAX = 16;

function nameKey(value) {
  return String(value || '').trim().toLowerCase();
}

// 名称留空时生成「我的衣橱N」/「我的搭配N」：从 1 起取首个未被占用的编号
// 名称允许重复，不做唯一性校验、不拦截同名保存
function resolveName(list, input, prefix) {
  const raw = String(input || '').trim().slice(0, NAME_MAX);
  let name = raw;
  if (!name) {
    const used = new Set((list || []).map((entry) => nameKey(entry.name)));
    let index = 1;
    while (used.has(nameKey(`${prefix}${index}`))) {
      index += 1;
    }
    name = `${prefix}${index}`;
  }
  return { ok: true, name };
}

// 衣橱名称：去首尾空格，留空自动命名
function resolveWardrobeName(input) {
  return resolveName(getData().wardrobes, input, '我的衣橱');
}

// 搭配名称：规则同衣橱
function resolveLookName(input) {
  return resolveName(getData().looks, input, '我的搭配');
}

// 载入内置示例数据：唯一写入示例数据的入口，写入成功置 demoLoaded
function loadSampleData() {
  const now = Date.now();
  cache = {
    items: sampleClothes.map((item) =>
      normalizeItem(
        Object.assign({}, item, { favorite: !!item.favorite, syncState: 'synced', updatedAt: now })
      )
    ),
    wardrobes: sampleWardrobes.map((cabinet) =>
      normalizeRecord(Object.assign({}, cabinet, { updatedAt: now }))
    ),
    looks: [],
    lookFavorites: [],
    members: [],
    profile: normalizeProfile(cache && cache.profile),
    demoLoaded: true,
    deleted: createDefaultState().deleted,
    onboardingDone: cache ? cache.onboardingDone === true : false,
    updatedAt: now
  };
  saveLocal();
  return persist();
}

// 内置示例 id：单品 c-1001~c-1013、衣橱 w-1001~w-1003
function isSampleId(id, prefix, min, max) {
  const matched = new RegExp(`^${prefix}-(\\d+)$`).exec(String(id || ''));
  if (!matched) return false;
  const value = Number(matched[1]);
  return value >= min && value <= max;
}

function isSampleItemId(id) {
  return isSampleId(id, 'c', 1001, 1013);
}

function isSampleWardrobeId(id) {
  return isSampleId(id, 'w', 1001, 1003);
}

// 是否仍存在内置示例数据：设置页据此显示「移除示例数据」入口
function hasSampleData() {
  const data = getData();
  return (
    (data.items || []).some((item) => isSampleItemId(item.id)) ||
    (data.wardrobes || []).some((cabinet) => isSampleWardrobeId(cabinet.id))
  );
}

// 移除示例数据：只删示例单品与示例衣橱，并从搭配 itemIds 移除引用；自建数据一律不动
function removeSampleData() {
  const data = getData();
  const removedItemIds = (data.items || [])
    .filter((item) => isSampleItemId(item.id))
    .map((item) => item.id);
  const removedSet = new Set(removedItemIds);
  const removedWardrobes = (data.wardrobes || []).filter((cabinet) =>
    isSampleWardrobeId(cabinet.id)
  );

  removedItemIds.forEach((id) => markDeleted('items', id));
  removedWardrobes.forEach((cabinet) => markDeleted('wardrobes', cabinet.id));

  data.items = (data.items || []).filter((item) => !removedSet.has(item.id));
  data.wardrobes = (data.wardrobes || []).filter(
    (cabinet) => !isSampleWardrobeId(cabinet.id)
  );
  // 搭配只清理指向示例单品的槽位，不足 2 件的搭配按失效处理但不自动删除
  if (removedSet.size > 0) {
    data.looks = (data.looks || []).map((look) => {
      const itemIds = (look.itemIds || []).filter((id) => !removedSet.has(id));
      if (itemIds.length === (look.itemIds || []).length) {
        return look;
      }
      return touch(Object.assign({}, look, { itemIds }));
    });
  }
  data.demoLoaded = false;
  persist();
  return {
    removedItems: removedItemIds.length,
    removedWardrobes: removedWardrobes.length
  };
}

// 清空单品、搭配与收藏，保留衣橱和家庭成员
function clearItems() {
  const data = getData();
  (data.items || []).forEach((item) => markDeleted('items', item.id));
  (data.looks || []).forEach((look) => markDeleted('looks', look.id));
  data.items = [];
  data.looks = [];
  data.lookFavorites = [];
  persist();
}

function collectCloudFiles(state) {
  const files = [];
  (state.items || []).forEach((item) => {
    if (item.image && item.image.indexOf('cloud://') === 0) {
      files.push(item.image);
    }
  });
  (state.wardrobes || []).forEach((cabinet) => {
    if (cabinet.cover && cabinet.cover.indexOf('cloud://') === 0) {
      files.push(cabinet.cover);
    }
  });
  (state.looks || []).forEach((look) => {
    if (look.cover && look.cover.indexOf('cloud://') === 0) {
      files.push(look.cover);
    }
  });
  return files;
}

// 删除云存储文件：返回删除成功的 fileID，失败的留给下次清理重试
function deleteCloudFiles(files) {
  const chunks = [];
  for (let i = 0; i < files.length; i += 50) {
    chunks.push(files.slice(i, i + 50));
  }
  return chunks.reduce(
    (chain, chunk) =>
      chain.then((deleted) =>
        wx.cloud
          .deleteFile({ fileList: chunk })
          .then(() => deleted.concat(chunk))
          .catch((error) => {
            console.error('[Wardrobe] 云存储文件删除失败:', error);
            return deleted;
          })
      ),
    Promise.resolve([])
  );
}

// 回收孤儿云文件：未被任何单品/衣橱/搭配引用，且超过宽限期的上传文件自动删除
function sweepOrphanFiles() {
  if (cloudState !== 'ready' || !wx.cloud) {
    return Promise.resolve([]);
  }
  const ledger = loadUploadLedger();
  const active = new Set(collectCloudFiles(getData()));
  const now = Date.now();
  const orphans = [];
  Object.keys(ledger).forEach((fileID) => {
    if (active.has(fileID)) {
      // 已被引用，不再跟踪
      delete ledger[fileID];
      return;
    }
    if (now - (Number(ledger[fileID]) || 0) >= ORPHAN_GRACE_MS) {
      orphans.push(fileID);
    }
  });
  if (!orphans.length) {
    saveUploadLedger(ledger);
    return Promise.resolve([]);
  }
  return deleteCloudFiles(orphans).then((deleted) => {
    deleted.forEach((fileID) => {
      delete ledger[fileID];
    });
    saveUploadLedger(ledger);
    if (deleted.length) {
      console.info('[Wardrobe] 已回收孤儿云文件:', deleted.length);
    }
    return deleted;
  });
}

// 删除全部数据：本地缓存 + 云端记录 + 云存储文件
function clearAll() {
  const snapshot = cache;
  const files = snapshot ? collectCloudFiles(snapshot) : [];
  // 删除数据不重置引导状态，避免已读用户被再次引导
  const keepOnboarded = !!(snapshot && snapshot.onboardingDone === true);
  // 记录全部 id 墓碑：云端删除失败时，靠墓碑阻止下次启动把旧数据合并回来
  const tombstones = { items: {}, wardrobes: {}, looks: {}, members: {} };
  const now = Date.now();
  ['items', 'wardrobes', 'looks', 'members'].forEach((key) => {
    (snapshot && snapshot[key] ? snapshot[key] : []).forEach((record) => {
      if (record && record.id) {
        tombstones[key][record.id] = now;
      }
    });
  });
  const resetLocal = () => {
    try {
      wx.removeStorageSync(STORAGE_KEY);
    } catch (error) {
      console.error('[Wardrobe] 清除本地缓存失败:', error);
    }
    cache = createDefaultState();
    cache.onboardingDone = keepOnboarded;
    cache.deleted = tombstones;
    saveLocal();
    // 云文件已随删除全部清理，台账同步清空
    saveUploadLedger({});
  };
  return (initPromise || init()).then(() => {
    if (cloudState !== 'ready' || !database) {
      resetLocal();
      return true;
    }
    const tasks = [];
    if (files.length > 0) {
      tasks.push(deleteCloudFiles(files));
    }
    if (docId) {
      tasks.push(
        database
          .collection(COLLECTION)
          .doc(docId)
          .remove()
          .catch((error) => {
            console.error('[Wardrobe] 云端记录删除失败:', error);
            return null;
          })
      );
    }
    return Promise.all(tasks).then(() => {
      docId = '';
      resetLocal();
      return true;
    });
  });
}

// 意见反馈：经云函数写入独立集合（服务端校验 + 联系方式加密），不参与衣橱数据同步
function createRequestId() {
  return `fb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function submitFeedback(payload, requestId) {
  if (!wx.cloud) {
    return Promise.reject(new Error('云能力不可用'));
  }
  // 同一次提交复用同一 requestId：网络重试时服务端按 _id 幂等，不会重复入库
  const id = requestId || createRequestId();
  return (initPromise || init())
    .then(() =>
      wx.cloud.callFunction({
        name: 'submit-feedback',
        data: Object.assign({}, payload, { requestId: id })
      })
    )
    .then((res) => {
      const result = (res && res.result) || {};
      if (result.code !== 0) {
        throw new Error(result.message || '提交失败，请稍后重试');
      }
      return result.data;
    });
}

module.exports = {
  init,
  isCloudReady,
  isOnboardingNeeded,
  completeOnboarding,
  isLocalImagePath,
  getState,
  setProfile,
  getSortedItems,
  addItem,
  updateItem,
  removeItem,
  toggleFavorite,
  moveItem,
  getCabinet,
  addCabinet,
  updateCabinet,
  getTransferTarget,
  removeWardrobe,
  toggleCabinetShare,
  saveImage,
  getMembers,
  addMember,
  removeMember,
  getLook,
  getSortedLooks,
  createRequestId,
  toggleLookFavorite,
  setLookCover,
  addLook,
  updateLook,
  removeLook,
  resolveWardrobeName,
  resolveLookName,
  loadSampleData,
  hasSampleData,
  removeSampleData,
  clearItems,
  clearAll,
  submitFeedback
};
