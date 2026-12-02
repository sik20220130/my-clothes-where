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
const FAMILY_STORAGE_KEY = 'magic_wardrobe_family_v2';
const ZONE_KEY = 'magic_wardrobe_zone_v2';
const ZONE_MIGRATED_KEY = 'magic_wardrobe_zone_migrated_v1';
const UPLOAD_CONCURRENCY = 5;
// 上传台账：fileID → 上传时间，用于核对引用并回收孤儿云文件
const UPLOAD_LEDGER_KEY = 'magic_wardrobe_uploads_v1';
const ORPHAN_GRACE_MS = 10 * 60 * 1000;
// 同步重试元数据：只存本机，不上传云端；个人区与家庭区各自独立
const SYNC_META_KEYS = { personal: 'wardrobe_sync_meta', family: 'wardrobe_sync_meta_family' };
const RETRY_DELAYS = [2000, 10000, 30000];
const MAX_SYNC_RETRY = 3;
const PUSH_TIMEOUT = 15000;
// 云文件清理队列
const PENDING_FILES_KEY = 'wardrobe_pending_files';
const MAX_PENDING_FILES = 500;
const CLEANUP_BATCH = 50;
const MAX_FILE_FAILS = 3;
// 单次批量操作上限
const BATCH_MAX = 200;
const FAMILY_FUNCTION = 'family';
const SHARE_FUNCTION = 'share';
const ZONE_PERSONAL = 'personal';
const ZONE_FAMILY = 'family';

// 双区数据：personal = 我的衣橱，family = 家庭衣橱；activeZone 决定当前视图
let zones = { personal: null, family: null };
let zonesHydrated = false;
let activeZone = ZONE_PERSONAL;
// 两区各自的云端文档 id（家庭文档由云函数定位，不在此保存）
let zoneDocId = { personal: '', family: '' };
// 个人区最近一次已同步的云端 updatedAt：推送前据此判断云端是否被其他设备改写
let personalCloudBaseline = 0;
// 两区各自串行写入与重试，互不影响
let zoneChains = { personal: Promise.resolve(), family: Promise.resolve() };
let zoneRetryTimers = { personal: null, family: null };
let database = null;
let cloudState = 'idle'; // idle | ready | disabled
let initPromise = null;
// 初始化执行中：此阶段云能力已就绪，家庭云函数不能再等待 initPromise，否则会递归
let initializing = false;
// 启动拉取期间排队一个闸门：个人数据合并前不发起新推送，合并结果入队后再放行
// 不能让推送队列直接等待 initPromise：拉取后的合并推送本身就在 init 内，会互相等待
let bootHold = Promise.resolve(true);
let releaseBootHold = () => {};
function holdBootPushes() {
  bootHold = new Promise((resolve) => {
    releaseBootHold = () => resolve(true);
  });
}
// 当前用户 openid：来自个人文档或家庭成员信息，用于判断衣橱归属
let selfOpenid = '';
// 成员端被取消共享/删除的衣橱提示队列
let unsharedNotices = [];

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
    // 家庭模式：未加入家庭时全部为空串
    familyId: '',
    familyRole: '',
    familyName: '',
    // 等级成长：累计新增单品数，null 表示尚未初始化
    totalAddedCount: null,
    levelNotified: 0,
    onboardingDone: false,
    updatedAt: 0
  };
}

// 个人资料归一：昵称 trim 后兜底默认值，头像非字符串按默认图
function normalizeProfile(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const nickname = typeof source.nickname === 'string' ? source.nickname.trim() : '';
  const avatar = typeof source.avatar === 'string' ? source.avatar : '';
  const resolvedAvatar = avatar || DEFAULT_AVATAR;
  // 头像仍指向本机临时文件时视为未同步（内置头像不算）
  const avatarPending =
    resolvedAvatar.indexOf('/assets/') !== 0 && isLocalImagePath(resolvedAvatar);
  return {
    nickname: nickname ? nickname.slice(0, NICKNAME_MAX) : DEFAULT_NICKNAME,
    avatar: resolvedAvatar,
    syncState: source.syncState === 'pending' || avatarPending ? 'pending' : 'synced',
    updatedAt: Number(source.updatedAt) || 0
  };
}

function normalizeItem(raw) {
  const item = Object.assign({}, raw);
  // 旧数据没有 updatedAt 时，用入库时间兜底
  item.updatedAt = Number(item.updatedAt) || Date.parse(item.addedAt) || 0;
  item.syncState = item.syncState === 'pending' ? 'pending' : 'synced';
  item.deletedAt = Number(item.deletedAt) || 0;
  return item;
}

function normalizeRecord(raw) {
  const record = Object.assign({}, raw);
  record.updatedAt = Number(record.updatedAt) || 0;
  record.deletedAt = Number(record.deletedAt) || 0;
  return record;
}

// 衣橱额外契约：共享开关默认关闭，仅管理员可切换
function normalizeWardrobe(raw) {
  const cabinet = normalizeRecord(raw);
  cabinet.isShared = cabinet.isShared === true;
  // 家庭衣橱创建者：缺失时由云函数按家庭所有者兜底
  cabinet.ownerOpenid = typeof cabinet.ownerOpenid === 'string' ? cabinet.ownerOpenid : '';
  // 封面规格版本：缺失或异常视为 1（旧的 15:8 横图），完成 3:4 重裁后写 2
  cabinet.coverVersion = Number(cabinet.coverVersion) === 2 ? 2 : 1;
  cabinet.syncState =
    cabinet.syncState === 'pending' || isLocalImagePath(cabinet.cover) ? 'pending' : 'synced';
  return cabinet;
}

// 取需要重裁为 3:4 的历史衣橱：两区都要检查，家庭衣橱同样适用
function getWardrobesNeedingCoverResize() {
  ensureZones();
  const list = [];
  [ZONE_PERSONAL, ZONE_FAMILY].forEach((zone) => {
    ((zones[zone] && zones[zone].wardrobes) || []).forEach((cabinet) => {
      if (
        cabinet.cover &&
        cabinet.coverVersion !== 2 &&
        !isLocalImagePath(cabinet.cover) &&
        cabinet.cover.indexOf('cloud://') === 0
      ) {
        list.push(cabinet);
      }
    });
  });
  return list;
}

// 写回重裁后的封面：写前校验封面未被用户更换，避免覆盖新图
function applyWardrobeCoverResize(id, originCover, nextCover) {
  const zone = findRecordZone('wardrobes', id);
  if (!zone) return false;
  const cabinet = zones[zone].wardrobes.find((current) => current.id === id);
  if (!cabinet || cabinet.cover !== originCover) return false;
  cabinet.cover = nextCover;
  cabinet.coverVersion = 2;
  cabinet.updatedAt = Date.now();
  persistZone(zone);
  return true;
}

// 搭配额外契约：favorite 非 true 一律 false，cover 非字符串按空串
function normalizeLook(raw) {
  const look = normalizeRecord(raw);
  look.favorite = look.favorite === true;
  look.cover = typeof look.cover === 'string' ? look.cover : '';
  // 搭配归属：personal 仅本人可见；family 家庭可见；both 两处都显示；缺失按所在数据区兜底
  look.scope =
    look.scope === 'family' || look.scope === 'both' || look.scope === 'personal'
      ? look.scope
      : '';
  look.createdBy = typeof look.createdBy === 'string' ? look.createdBy : '';
  // 搭配备注（R51）：旧数据缺失按空串处理，不迁移
  look.note = typeof look.note === 'string' ? look.note : '';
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
    wardrobes: Array.isArray(source.wardrobes) ? source.wardrobes.map(normalizeWardrobe) : [],
    looks: Array.isArray(source.looks) ? source.looks.map(normalizeLook) : [],
    lookFavorites: Array.isArray(source.lookFavorites) ? source.lookFavorites : [],
    // 个人喜欢集合：可包含家庭共享单品 id，仅本人可见
    itemFavorites: Array.isArray(source.itemFavorites)
      ? source.itemFavorites.filter((id) => typeof id === 'string' && id)
      : [],
    members: Array.isArray(source.members) ? source.members.map(normalizeRecord) : [],
    profile: normalizeProfile(source.profile),
    demoLoaded: source.demoLoaded === true,
    deleted: normalizeDeleted(source.deleted),
    familyId: typeof source.familyId === 'string' ? source.familyId : '',
    familyRole:
      source.familyRole === 'owner' || source.familyRole === 'member' ? source.familyRole : '',
    familyName: typeof source.familyName === 'string' ? source.familyName : '',
    // null 表示尚未初始化，不能直接回落 0，否则老用户无法按当前单品数补齐
    totalAddedCount: typeof source.totalAddedCount === 'number' ? source.totalAddedCount : null,
    levelNotified: Number(source.levelNotified) || 0,
    onboardingDone: source.onboardingDone === true,
    updatedAt: Number(source.updatedAt) || 0
  };
}

function zoneStorageKey(zone) {
  return zone === ZONE_FAMILY ? FAMILY_STORAGE_KEY : STORAGE_KEY;
}

function loadZoneLocal(zone) {
  try {
    const cached = wx.getStorageSync(zoneStorageKey(zone));
    if (cached) {
      return normalizeState(cached);
    }
  } catch (error) {
    console.error('[Wardrobe] 读取本地缓存失败:', error);
  }
  return null;
}

function saveZone(zone) {
  const data = getZoneData(zone);
  try {
    wx.setStorageSync(zoneStorageKey(zone), {
      items: data.items,
      wardrobes: data.wardrobes,
      looks: data.looks,
      lookFavorites: data.lookFavorites,
      itemFavorites: data.itemFavorites,
      members: data.members,
      profile: data.profile,
      demoLoaded: data.demoLoaded === true,
      deleted: data.deleted,
      familyId: data.familyId,
      familyRole: data.familyRole,
      familyName: data.familyName,
      totalAddedCount: data.totalAddedCount,
      levelNotified: data.levelNotified,
      onboardingDone: data.onboardingDone === true,
      updatedAt: data.updatedAt
    });
  } catch (error) {
    console.error('[Wardrobe] 保存本地缓存失败:', error);
  }
}

// 旧版本只有一份缓存：含家庭信息的缓存整体归入家庭区，个人区仅保留资料与成长数据
function migrateLegacyZone() {
  try {
    if (wx.getStorageSync(ZONE_MIGRATED_KEY)) return;
    if (zones.personal.familyId && !zones.family.familyId) {
      const legacy = zones.personal;
      const personal = createDefaultState();
      personal.profile = legacy.profile;
      personal.totalAddedCount = legacy.totalAddedCount;
      personal.levelNotified = legacy.levelNotified;
      personal.onboardingDone = legacy.onboardingDone;
      personal.familyId = legacy.familyId;
      personal.familyRole = legacy.familyRole;
      personal.familyName = legacy.familyName;
      personal.updatedAt = legacy.updatedAt;
      zones.family = legacy;
      zones.personal = personal;
      saveZone(ZONE_PERSONAL);
      saveZone(ZONE_FAMILY);
    }
    wx.setStorageSync(ZONE_MIGRATED_KEY, 1);
  } catch (error) {
    console.error('[Wardrobe] 双区缓存迁移失败:', error);
  }
}

function readActiveZone() {
  let stored = '';
  try {
    stored = wx.getStorageSync(ZONE_KEY) || '';
  } catch (error) {
    console.error('[Wardrobe] 读取视图失败:', error);
  }
  if (!(zones.personal.familyId || zones.family.familyId)) {
    activeZone = ZONE_PERSONAL;
    return;
  }
  activeZone = stored === ZONE_PERSONAL || stored === ZONE_FAMILY ? stored : ZONE_FAMILY;
}

// 首次访问时加载两区缓存：之后的读写都只依赖内存，避免页面每次读 storage
function ensureZones() {
  if (zonesHydrated) return;
  zonesHydrated = true;
  zones.personal = loadZoneLocal(ZONE_PERSONAL) || createDefaultState();
  zones.family = loadZoneLocal(ZONE_FAMILY) || createDefaultState();
  migrateLegacyZone();
  readActiveZone();
}

function getZoneData(zone) {
  ensureZones();
  const key = zone === ZONE_FAMILY ? ZONE_FAMILY : ZONE_PERSONAL;
  if (!zones[key]) zones[key] = createDefaultState();
  return zones[key];
}

// 按 id 判断记录归属区：先查个人区再查家庭区，找不到返回空串
function findRecordZone(collection, id) {
  ensureZones();
  if (!id) return '';
  if ((zones[ZONE_PERSONAL][collection] || []).some((record) => record && record.id === id)) {
    return ZONE_PERSONAL;
  }
  if ((zones[ZONE_FAMILY][collection] || []).some((record) => record && record.id === id)) {
    return ZONE_FAMILY;
  }
  return '';
}

// 供页面判断记录归属：返回 personal / family / 空串
function getRecordZone(collection, id) {
  return findRecordZone(collection, id);
}

// 只读判断记录是否存在（含当前不可见的家庭记录），用于区分「已删除」与「未共享」
function isRecordExists(collection, id) {
  return !!findRecordZone(collection, id);
}

function getData() {
  ensureZones();
  const data = getZoneData(activeZone);
  // 累计录入数只属于个人区：老用户首次升级时按现有单品数初始化一次
  if (
    activeZone === ZONE_PERSONAL &&
    (data.totalAddedCount === null || data.totalAddedCount === undefined)
  ) {
    data.totalAddedCount = (data.items || []).filter((item) => !isSampleItemId(item.id)).length;
    saveZone(activeZone);
  }
  return data;
}

function hasFamily() {
  ensureZones();
  return !!(zones.personal.familyId || zones.family.familyId);
}

function membershipField(key) {
  ensureZones();
  // 家庭归属以家庭区为准，个人区仅保留迁移兼容
  return zones.family[key] || zones.personal[key] || '';
}

function getMembership() {
  return {
    familyId: membershipField('familyId'),
    familyRole: membershipField('familyRole'),
    familyName: membershipField('familyName')
  };
}

function getActiveZone() {
  ensureZones();
  return activeZone;
}

// 切换全局视图：加入家庭后可选，未加入家庭强制个人视图
function setActiveZone(zone) {
  ensureZones();
  const next = zone === ZONE_FAMILY && hasFamily() ? ZONE_FAMILY : ZONE_PERSONAL;
  activeZone = next;
  try {
    wx.setStorageSync(ZONE_KEY, next);
  } catch (error) {
    console.error('[Wardrobe] 保存视图失败:', error);
  }
  return next;
}

// ---------- 视图合成与按人喜欢 ----------
// 喜欢状态始终存个人区：itemFavorites / lookFavorites 可包含家庭共享记录 id
function favoriteItemSet() {
  return new Set(getZoneData(ZONE_PERSONAL).itemFavorites || []);
}

function favoriteLookSet() {
  return new Set(getZoneData(ZONE_PERSONAL).lookFavorites || []);
}

function decorateItem(item, favSet) {
  return Object.assign({}, item, {
    favorite: favSet.has(item.id),
    image: displayImage(item.image, isForeignRecord('items', item))
  });
}

function decorateLook(look, favSet) {
  return Object.assign({}, look, {
    favorite: favSet.has(look.id),
    cover: displayImage(look.cover, isForeignRecord('looks', look))
  });
}

// 是否他人上传：家庭区记录按创建者判断（单品取所在衣橱的创建者），创建者未知时按他人处理；
// 个人区记录一律视为本人上传
function isForeignRecord(kind, record) {
  ensureZones();
  const family = zones[ZONE_FAMILY];
  if (!(family[kind] || []).some((current) => current && current.id === record.id)) return false;
  let owner = record.ownerOpenid || record.createdBy || '';
  if (kind === 'items') {
    const cabinet = (family.wardrobes || []).find(
      (current) => current && current.id === record.wardrobeId
    );
    owner = (cabinet && cabinet.ownerOpenid) || '';
  }
  return !!selfOpenid && owner !== selfOpenid;
}

// 图片展示地址：他人上传的云存储图片受存储权限限制，改由云函数代读
function displayImage(src, foreign) {
  if (!src) return '';
  if (!foreign || typeof src !== 'string' || src.indexOf('cloud://') !== 0) return src;
  return sharedImageSrc(src);
}

// 搭配选品范围：本人个人单品 + 家庭共享单品，允许混合引用
function getLookPickerItems() {
  ensureZones();
  const personalItems = getZoneData(ZONE_PERSONAL).items || [];
  const familyData = getZoneData(ZONE_FAMILY);
  const sharedIds = new Set(
    (familyData.wardrobes || [])
      .filter((cabinet) => cabinet.isShared === true)
      .map((cabinet) => cabinet.id)
  );
  const familyItems = (familyData.items || []).filter((item) => sharedIds.has(item.wardrobeId));
  const favSet = favoriteItemSet();
  const map = new Map();
  personalItems.concat(familyItems).forEach((item) => {
    if (item && item.id && !map.has(item.id)) map.set(item.id, item);
  });
  return Array.from(map.values()).map((item) => decorateItem(item, favSet));
}

// 归属变更权限：创建者与管理员可改，其他成员编辑时归属只读
function canChangeLookScope(look) {
  if (!look) return true;
  const membership = getMembership();
  if (!membership.familyId) return true;
  if (membership.familyRole === 'owner') return true;
  // 个人搭配本身只在本人数据中，编辑自己的搭配不受限
  if (!look.scope || look.scope === 'personal') return true;
  return !!selfOpenid && look.createdBy === selfOpenid;
}

// 个人视图额外展示「个人和家庭都显示」且由本人创建的搭配（同一份数据，不复制）
function bothLooksForMe() {
  ensureZones();
  if (!selfOpenid) return [];
  return (zones[ZONE_FAMILY].looks || [])
    .filter((look) => look.scope === 'both' && look.createdBy === selfOpenid)
    .map((look) => Object.assign({}, look, { _zone: ZONE_FAMILY }));
}

function viewLooks(zone) {
  ensureZones();
  if (zone === ZONE_FAMILY) {
    // 家庭视图：家庭搭配与「个人和家庭都显示」；缺失归属的历史搭配按家庭搭配处理
    return (zones[ZONE_FAMILY].looks || []).filter((look) => look.scope !== 'personal');
  }
  return (zones[ZONE_PERSONAL].looks || []).concat(bothLooksForMe());
}

// 页面读取入口：当前视图的数据快照，喜欢状态已按人装饰
function getViewState() {
  ensureZones();
  const data = getData();
  const membership = getMembership();
  const itemFav = favoriteItemSet();
  const lookFav = favoriteLookSet();
  const inFamilyView = activeZone === ZONE_FAMILY;
  return Object.assign({}, data, {
    items: (data.items || []).map((item) => decorateItem(item, itemFav)),
    looks: viewLooks(activeZone).map((look) => decorateLook(look, lookFav)),
    wardrobes: (data.wardrobes || []).map((cabinet) =>
      Object.assign({}, cabinet, {
        cover: displayImage(cabinet.cover, isForeignRecord('wardrobes', cabinet)),
        // 我的衣橱：自己可共享；家庭衣橱：所有者本人或管理员可取消共享
        canToggleShare:
          !inFamilyView ||
          membership.familyRole === 'owner' ||
          (!!cabinet.ownerOpenid && cabinet.ownerOpenid === selfOpenid),
        // 家庭衣橱仅管理员可删除
        canDelete: !inFamilyView || membership.familyRole === 'owner'
      })
    ),
    activeZone,
    hasFamily: !!(membership.familyId),
    familyId: membership.familyId,
    familyRole: membership.familyRole,
    familyName: membership.familyName
  });
}

// 「我喜欢的单品」：跨两区统一按个人喜欢集合统计
function getAllFavoriteItems() {
  ensureZones();
  const favSet = favoriteItemSet();
  const map = new Map();
  (getZoneData(ZONE_PERSONAL).items || []).concat(getZoneData(ZONE_FAMILY).items || []).forEach(
    (item) => {
      if (item && item.id && !map.has(item.id)) map.set(item.id, item);
    }
  );
  return Array.from(map.values())
    .filter((item) => favSet.has(item.id))
    .map((item) => decorateItem(item, favSet));
}

// 「我的」页口径：始终按个人区统计，家庭视图下也不变
function getPersonalOverview() {
  ensureZones();
  const data = getZoneData(ZONE_PERSONAL);
  const favSet = favoriteItemSet();
  return {
    profile: data.profile || createDefaultState().profile,
    itemCount: (data.items || []).length,
    // 个人搭配 + 本人创建的「个人和家庭都显示」搭配
    lookCount: (data.looks || []).length + bothLooksForMe().length,
    wardrobeCount: (data.wardrobes || []).length,
    // 喜欢按人独立：家庭共享单品计入本人喜欢总数
    favoriteCount: (data.items || [])
      .concat(zones[ZONE_FAMILY].items || [])
      .filter((item) => item && item.id && favSet.has(item.id)).length,
    levelNotified: Number(data.levelNotified) || 0
  };
}

// 家庭页概览：始终取家庭区，不受全局视图影响
function getFamilyZoneState() {
  ensureZones();
  const data = getZoneData(ZONE_FAMILY);
  return {
    items: (data.items || []).slice(),
    wardrobes: (data.wardrobes || []).slice()
  };
}

// 家庭成员被取消共享的衣橱提示，页面展示后清空
function consumeUnsharedNotices() {
  const list = unsharedNotices.slice();
  unsharedNotices = [];
  return list;
}

// 清理失效的喜欢：记录已不在任何一区（取消共享、被移出家庭、已删除）时自动移除
function pruneFavorites() {
  const personal = getZoneData(ZONE_PERSONAL);
  const itemIds = new Set();
  (personal.items || []).forEach((item) => itemIds.add(item.id));
  (zones[ZONE_FAMILY].items || []).forEach((item) => itemIds.add(item.id));
  const lookIds = new Set();
  (personal.looks || []).forEach((look) => lookIds.add(look.id));
  (zones[ZONE_FAMILY].looks || []).forEach((look) => lookIds.add(look.id));
  let changed = false;
  const nextItems = (personal.itemFavorites || []).filter((id) => itemIds.has(id));
  if (nextItems.length !== (personal.itemFavorites || []).length) {
    personal.itemFavorites = nextItems;
    changed = true;
  }
  const nextLooks = (personal.lookFavorites || []).filter((id) => lookIds.has(id));
  if (nextLooks.length !== (personal.lookFavorites || []).length) {
    personal.lookFavorites = nextLooks;
    changed = true;
  }
  if (changed) saveZone(ZONE_PERSONAL);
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

// 内存标记 _zone 不落库；家庭数据剔除按人的喜欢字段
function stripRecord(record, zone) {
  const next = Object.assign({}, record);
  delete next._zone;
  if (zone === ZONE_FAMILY) {
    delete next.favorite;
  }
  return next;
}

function stripList(list, zone) {
  return (list || []).map((record) => stripRecord(record, zone));
}

// 整份待推送数据：个人区只含个人数据，家庭区只含家庭数据
function buildPayloadFor(zone) {
  const data = getZoneData(zone);
  if (!data.updatedAt) {
    data.updatedAt = Date.now();
  }
  const items = stripList(data.items, zone);
  const wardrobes = stripList(data.wardrobes, zone);
  const looks = stripList(data.looks, zone);
  if (zone === ZONE_FAMILY) {
    return {
      items,
      wardrobes,
      looks,
      deleted: data.deleted,
      familyId: data.familyId || membershipField('familyId'),
      // 成员累计录入数按人快照保存在家庭文档，用于个人等级不受家人影响
      totalAddedCount: Number(getZoneData(ZONE_PERSONAL).totalAddedCount) || 0,
      updatedAt: data.updatedAt
    };
  }
  return {
    items,
    wardrobes,
    looks,
    lookFavorites: data.lookFavorites,
    itemFavorites: data.itemFavorites,
    members: data.members,
    profile: data.profile,
    demoLoaded: data.demoLoaded === true,
    deleted: data.deleted,
    totalAddedCount: data.totalAddedCount,
    levelNotified: data.levelNotified,
    onboardingDone: data.onboardingDone === true,
    updatedAt: data.updatedAt
  };
}

// 家庭模式统一入口：客户端不直连 wardrobe_data / families，鉴权在云函数内完成
function callFamily(action, data) {
  if (!wx.cloud) {
    return Promise.reject(new Error('云能力不可用'));
  }
  // 初始化内部调用时云已就绪，直接请求，避免等待尚未完成的 initPromise
  const ready = initializing ? Promise.resolve(true) : initPromise || init();
  return ready.then(() =>
    wx.cloud
      .callFunction({
        name: FAMILY_FUNCTION,
        data: Object.assign({ action }, data || {})
      })
      .then((res) => {
        const result = (res && res.result) || {};
        if (result.code !== 0) {
          const error = new Error(result.message || '操作失败，请稍后重试');
          error.code = result.code;
          throw error;
        }
        return result.data;
      })
  );
}

// 分享穿搭统一入口（R50）：快照只经云函数读写，客户端不直连 share_looks
function callShare(action, data) {
  if (!wx.cloud) {
    return Promise.reject(new Error('云能力不可用'));
  }
  const ready = initializing ? Promise.resolve(true) : initPromise || init();
  return ready.then(() =>
    wx.cloud
      .callFunction({
        name: SHARE_FUNCTION,
        data: Object.assign({ action }, data || {})
      })
      .then((res) => {
        const result = (res && res.result) || {};
        if (result.code !== 0) {
          const error = new Error(result.message || '操作失败，请稍后重试');
          error.code = result.code;
          throw error;
        }
        return result.data;
      })
  );
}

// 共享图片：他人上传的图片受存储权限限制，由云函数校验家庭身份后换取临时链接
// 链接仅在内存中缓存，小程序重启后重新换取
// 云存储地址 -> { url, expireAt }；换取失败时 url 为空串且不过期，本次会话不再重试
const sharedImageCache = new Map();
const sharedImagePending = new Set();
const sharedImageQueue = [];
let sharedImageActive = 0;
const SHARED_IMAGE_CONCURRENCY = 2;
const SHARED_IMAGE_REFRESH_AHEAD = 60 * 1000;

function sharedImageSrc(src) {
  markImageConsumer();
  const cached = sharedImageCache.get(src);
  if (cached && (cached.expireAt === Infinity || cached.expireAt - Date.now() > SHARED_IMAGE_REFRESH_AHEAD)) {
    return cached.url;
  }
  if (!sharedImagePending.has(src)) {
    sharedImagePending.add(src);
    sharedImageQueue.push(src);
  }
  runSharedImageQueue();
  // 未就绪时先返回空地址，换取完成后通知页面重新取数
  return '';
}

function runSharedImageQueue() {
  while (sharedImageActive < SHARED_IMAGE_CONCURRENCY && sharedImageQueue.length) {
    const src = sharedImageQueue.shift();
    sharedImageActive += 1;
    callFamily('image', { fileID: src })
      .then((data) => {
        const url = (data && data.url) || '';
        if (!url) throw new Error('临时链接为空');
        const expireAt = Number(data.expireAt) || Date.now() + SHARED_IMAGE_REFRESH_AHEAD * 10;
        sharedImageCache.set(src, { url, expireAt });
      })
      .catch((error) => {
        console.error('[Wardrobe] 共享图片链接换取失败:', error);
        sharedImageCache.set(src, { url: '', expireAt: Infinity });
      })
      .then(() => {
        sharedImageActive -= 1;
        sharedImagePending.delete(src);
        notifyImageConsumers();
        runSharedImageQueue();
      });
  }
}

// 记录最近一次取图片数据的页面，图片就绪后只刷新这些页面
function markImageConsumer() {
  const pages = getCurrentPages();
  const page = pages[pages.length - 1];
  if (page) page.__usesWardrobeImages = true;
}

function notifyImageConsumers() {
  getCurrentPages().forEach((page) => {
    if (page && page.__usesWardrobeImages && typeof page.refresh === 'function') {
      page.refresh();
    }
  });
}

function pushFamilyZone() {
  if (!hasFamily()) return Promise.resolve(false);
  return callFamily('pushData', { state: buildPayloadFor(ZONE_FAMILY) })
    .then(() => true)
    .catch((error) => {
      console.error('[Wardrobe] 家庭数据同步失败:', error);
      return false;
    });
}

// 读取云端当前个人文档：与 pullPersonalData 同一取法，保证推送目标是同一份文档
function fetchPersonalDoc() {
  return database
    .collection(COLLECTION)
    .where({ _openid: '{openid}' })
    .orderBy('updatedAt', 'desc')
    .limit(10)
    .get()
    .then((res) => {
      const list = (res && res.data) || [];
      return list.find((record) => record && !record.familyId) || null;
    });
}

// 条件更新命中 0 条说明读取后又被其他设备改写：重新拉取合并后重推，最多 2 次
const PUSH_CONFLICT_RETRY = 2;

function pushPersonalZone(retryLeft) {
  return fetchPersonalDoc().then((doc) => {
    if (!doc) {
      // 云端无文档（新用户/文档被删除）：走新增分支，不能用 where 条件更新
      const data = getZoneData(ZONE_PERSONAL);
      data.updatedAt = Date.now();
      const payload = buildPayloadFor(ZONE_PERSONAL);
      return database
        .collection(COLLECTION)
        .add({ data: payload })
        .then((res) => {
          zoneDocId.personal = res._id;
          personalCloudBaseline = payload.updatedAt;
          return true;
        });
    }
    zoneDocId.personal = doc._id;
    if (doc._openid) selfOpenid = doc._openid;
    const cloudAt = Number(doc.updatedAt) || 0;
    const local = getZoneData(ZONE_PERSONAL);
    // 云端在上次同步之后被改写：先按 mergeById 规则合并云端数据，避免整份覆盖先写者
    if (cloudAt > personalCloudBaseline) {
      const merged = mergeStates(local, normalizeState(doc));
      const next = merged.state;
      const membership = getMembership();
      next.familyId = membership.familyId;
      next.familyRole = membership.familyRole;
      next.familyName = membership.familyName;
      if (!Array.isArray(next.itemFavorites)) {
        next.itemFavorites = local.itemFavorites || [];
      }
      zones[ZONE_PERSONAL] = next;
      saveZone(ZONE_PERSONAL);
    }
    const data = getZoneData(ZONE_PERSONAL);
    data.updatedAt = Date.now();
    const payload = buildPayloadFor(ZONE_PERSONAL);
    // 历史文档缺 updatedAt 时没有版本可比较，退回整份 doc 写入并补上版本
    if (!cloudAt) {
      return database
        .collection(COLLECTION)
        .doc(doc._id)
        .set({ data: payload })
        .then(() => {
          personalCloudBaseline = payload.updatedAt;
          return true;
        });
    }
    // 以刚读到的云端 updatedAt 作条件写入：期间被改写则命中 0 条，不会静默覆盖
    return database
      .collection(COLLECTION)
      .where({ _id: doc._id, updatedAt: cloudAt })
      .update({ data: payload })
      .then((res) => {
        const updated = res && res.stats ? Number(res.stats.updated) || 0 : 0;
        if (updated > 0) {
          personalCloudBaseline = payload.updatedAt;
          return true;
        }
        if (retryLeft > 0) {
          return pushPersonalZone(retryLeft - 1);
        }
        console.error('[Wardrobe] 云端数据持续被其他设备更新，放弃本次覆盖');
        wx.showToast({ title: '其他设备刚更新过数据，稍后自动重试同步', icon: 'none' });
        return false;
      });
  });
}

// 按区写入云端：个人区直连个人文档，家庭区经 family 云函数
function pushZone(zone) {
  const target = zone === ZONE_FAMILY ? ZONE_FAMILY : ZONE_PERSONAL;
  if (target === ZONE_FAMILY) {
    return pushFamilyZone();
  }
  if (cloudState !== 'ready' || !database) {
    return Promise.resolve(false);
  }
  return pushPersonalZone(PUSH_CONFLICT_RETRY).catch((error) => {
    console.error('[Wardrobe] 云端写入失败:', error);
    return false;
  });
}

// 云端同步成功：图片已上传的置为已同步，仍依赖本地图片的保持待同步
function markAllSynced(zone) {
  const data = getZoneData(zone);
  let changed = false;
  const applyState = (record, path) => {
    const next = path && isLocalImagePath(path) ? 'pending' : 'synced';
    if (record.syncState !== next) {
      record.syncState = next;
      changed = true;
    }
  };
  (data.items || []).forEach((item) => applyState(item, item.image));
  (data.looks || []).forEach((look) => applyState(look, look.cover));
  (data.wardrobes || []).forEach((cabinet) => applyState(cabinet, cabinet.cover));
  if (data.profile) {
    const avatar = data.profile.avatar || '';
    const isBuiltin = avatar.indexOf('/assets/') === 0;
    applyState(data.profile, isBuiltin ? '' : avatar);
  }
  if (changed) {
    saveZone(zone);
  }
}

// 云端同步失败：仍依赖本地图片的记录标记为待同步
function markLocalImagesPending(zone) {
  const data = getZoneData(zone);
  let changed = false;
  const applyPending = (record, path) => {
    if (path && isLocalImagePath(path) && record.syncState !== 'pending') {
      record.syncState = 'pending';
      changed = true;
    }
  };
  (data.items || []).forEach((item) => applyPending(item, item.image));
  (data.looks || []).forEach((look) => applyPending(look, look.cover));
  (data.wardrobes || []).forEach((cabinet) => applyPending(cabinet, cabinet.cover));
  if (data.profile) {
    const avatar = data.profile.avatar || '';
    if (avatar.indexOf('/assets/') !== 0) {
      applyPending(data.profile, avatar);
    }
  }
  if (changed) {
    saveZone(zone);
  }
}

// ---------- 同步状态与失败重试 ----------
function normalizeZoneKey(zone) {
  return zone === ZONE_FAMILY ? ZONE_FAMILY : ZONE_PERSONAL;
}

function loadSyncMeta(zone) {
  const target = normalizeZoneKey(zone);
  try {
    const raw = wx.getStorageSync(SYNC_META_KEYS[target]);
    if (raw && typeof raw === 'object') {
      return {
        pending: raw.pending === true,
        failCount: Number(raw.failCount) || 0,
        lastFailedAt: Number(raw.lastFailedAt) || 0
      };
    }
  } catch (error) {
    console.error('[Wardrobe] 读取同步状态失败:', error);
  }
  return { pending: false, failCount: 0, lastFailedAt: 0 };
}

function saveSyncMeta(zone, meta) {
  const target = normalizeZoneKey(zone);
  try {
    if (!meta.pending && !meta.failCount) {
      wx.removeStorageSync(SYNC_META_KEYS[target]);
      return;
    }
    wx.setStorageSync(SYNC_META_KEYS[target], meta);
  } catch (error) {
    console.error('[Wardrobe] 保存同步状态失败:', error);
  }
}

function clearRetryTimer(zone) {
  const target = normalizeZoneKey(zone);
  if (zoneRetryTimers[target]) {
    clearTimeout(zoneRetryTimers[target]);
    zoneRetryTimers[target] = null;
  }
}

function markSyncSuccess(zone) {
  const target = normalizeZoneKey(zone);
  clearRetryTimer(target);
  markAllSynced(target);
  saveSyncMeta(target, { pending: false, failCount: 0, lastFailedAt: 0 });
}

function markSyncFailure(zone) {
  const target = normalizeZoneKey(zone);
  markLocalImagesPending(target);
  const meta = loadSyncMeta(target);
  meta.pending = true;
  meta.lastFailedAt = Date.now();
  if (meta.failCount < MAX_SYNC_RETRY) {
    const delay = RETRY_DELAYS[meta.failCount] || RETRY_DELAYS[RETRY_DELAYS.length - 1];
    meta.failCount += 1;
    saveSyncMeta(target, meta);
    scheduleRetry(target, delay);
    return;
  }
  saveSyncMeta(target, meta);
}

// 自动重试：2s / 10s / 30s，最多 3 次，达到上限后不再自动重试
function scheduleRetry(zone, delay) {
  const target = normalizeZoneKey(zone);
  clearRetryTimer(target);
  zoneRetryTimers[target] = setTimeout(() => {
    zoneRetryTimers[target] = null;
    retrySync(false, target);
  }, Math.max(0, delay || 0));
}

// 单次推送超时 15s：超时按失败处理
function pushWithTimeout(zone) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(false);
    }, PUSH_TIMEOUT);
    pushZone(zone).then(
      (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok === true);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      }
    );
  });
}

// 本地缓存立即生效，云端按区串行同步，避免并发覆盖
function persistZone(zone) {
  const target = normalizeZoneKey(zone);
  const data = getZoneData(target);
  data.updatedAt = Date.now();
  saveZone(target);
  zoneChains[target] = zoneChains[target]
    .then(() => (initializing ? bootHold : initPromise || init()))
    .then(() => pushWithTimeout(target))
    .then((ok) => {
      if (ok) {
        markSyncSuccess(target);
      } else {
        markSyncFailure(target);
      }
      return ok;
    })
    .catch((error) => {
      console.error('[Wardrobe] 数据同步异常:', error);
      markSyncFailure(target);
      return false;
    });
  return zoneChains[target];
}

// 手动重试：忽略重试上限，计数归零重算；自动重试沿用当前计数
function retrySync(manual, zone) {
  const target = zone ? normalizeZoneKey(zone) : activeZone;
  const meta = loadSyncMeta(target);
  if (manual) {
    meta.failCount = 0;
    meta.pending = true;
    meta.lastFailedAt = 0;
    clearRetryTimer(target);
    saveSyncMeta(target, meta);
  }
  migrateLocalImages();
  runFileCleanup();
  return persistZone(target);
}

// 网络恢复：两区存在待推送或失败时分别自动重试
function handleNetworkChange(isConnected) {
  if (!isConnected) return;
  [ZONE_PERSONAL, ZONE_FAMILY].forEach((target) => {
    if (target === ZONE_FAMILY && !hasFamily()) return;
    const meta = loadSyncMeta(target);
    if (meta.pending && meta.failCount < MAX_SYNC_RETRY && !zoneRetryTimers[target]) {
      retrySync(false, target);
    }
  });
  runFileCleanup();
}

// 冷启动：保留未同步状态，failCount 未达上限时自动再试一次
function resumeSyncIfNeeded() {
  [ZONE_PERSONAL, ZONE_FAMILY].forEach((target) => {
    if (target === ZONE_FAMILY && !hasFamily()) return;
    const meta = loadSyncMeta(target);
    if (!meta.pending || meta.failCount >= MAX_SYNC_RETRY) return;
    scheduleRetry(target, 0);
  });
}

function getSyncStatus(zone) {
  const target = zone ? normalizeZoneKey(zone) : activeZone;
  const data = getZoneData(target);
  const meta = loadSyncMeta(target);
  const pendingItems = (data.items || []).filter((item) => item.syncState === 'pending').length;
  const pendingLooks = (data.looks || []).filter((look) => look.syncState === 'pending').length;
  const pendingWardrobes = (data.wardrobes || []).filter(
    (cabinet) => cabinet.syncState === 'pending'
  ).length;
  const pendingProfile = data.profile && data.profile.syncState === 'pending' ? 1 : 0;
  const pendingTotal = pendingItems + pendingLooks + pendingWardrobes + pendingProfile;
  const pendingFiles = loadPendingFiles().length;
  let state = 'synced';
  let text = '已同步';
  if (meta.pending && meta.failCount >= MAX_SYNC_RETRY) {
    state = 'failed';
    text = '同步失败，请检查网络';
  } else if (pendingTotal > 0) {
    state = 'images';
    text =
      pendingItems > 0
        ? `${pendingItems > 99 ? '99+' : pendingItems} 件单品待同步`
        : '部分内容待同步';
  } else if (meta.pending) {
    state = 'data';
    text = '数据待同步';
  }
  return {
    state,
    text,
    pendingItems,
    pendingFiles,
    canRetry: state !== 'synced' || pendingFiles > 0
  };
}

// ---------- 云文件清理队列 ----------
function loadPendingFiles() {
  try {
    const raw = wx.getStorageSync(PENDING_FILES_KEY);
    if (Array.isArray(raw)) {
      return raw.filter((entry) => entry && typeof entry.fileID === 'string');
    }
  } catch (error) {
    console.error('[Wardrobe] 读取待清理图片失败:', error);
  }
  return [];
}

function savePendingFiles(list) {
  try {
    if (!list.length) {
      wx.removeStorageSync(PENDING_FILES_KEY);
      return;
    }
    wx.setStorageSync(PENDING_FILES_KEY, list);
  } catch (error) {
    console.error('[Wardrobe] 保存待清理图片失败:', error);
  }
}

// 入队前去重；超过上限时丢弃最早一条
function enqueueFileCleanup(files) {
  const incoming = (files || []).filter(
    (fileID) => typeof fileID === 'string' && fileID.indexOf('cloud://') === 0
  );
  if (!incoming.length) return;
  const list = loadPendingFiles();
  const exists = new Set(list.map((entry) => entry.fileID));
  incoming.forEach((fileID) => {
    if (exists.has(fileID)) return;
    exists.add(fileID);
    list.push({ fileID, failCount: 0, lastTriedAt: 0 });
  });
  while (list.length > MAX_PENDING_FILES) {
    list.shift();
    console.error('[Wardrobe] 待清理图片已满，丢弃最早一条');
  }
  savePendingFiles(list);
}

// 每批最多 50 个，先进先出；单文件连续失败 3 次后出队
function runFileCleanup() {
  if (cloudState !== 'ready' || !wx.cloud) {
    return Promise.resolve(0);
  }
  const list = loadPendingFiles();
  if (!list.length) return Promise.resolve(0);
  const batch = list.slice(0, CLEANUP_BATCH);
  const rest = list.slice(CLEANUP_BATCH);
  const now = Date.now();
  return wx.cloud
    .deleteFile({ fileList: batch.map((entry) => entry.fileID) })
    .then((res) => {
      const failedIds = new Set(
        ((res && res.fileList) || [])
          .filter((file) => file && file.status !== 0)
          .map((file) => file.fileID)
      );
      const next = [];
      batch.forEach((entry) => {
        if (!failedIds.has(entry.fileID)) return;
        const failCount = (Number(entry.failCount) || 0) + 1;
        if (failCount >= MAX_FILE_FAILS) {
          console.error('[Wardrobe] 云文件清理多次失败，已放弃:', entry.fileID);
          return;
        }
        next.push({ fileID: entry.fileID, failCount, lastTriedAt: now });
      });
      savePendingFiles(next.concat(rest));
      return batch.length;
    })
    .catch((error) => {
      console.error('[Wardrobe] 云文件清理失败:', error);
      const next = [];
      batch.forEach((entry) => {
        const failCount = (Number(entry.failCount) || 0) + 1;
        if (failCount >= MAX_FILE_FAILS) {
          console.error('[Wardrobe] 云文件清理多次失败，已放弃:', entry.fileID);
          return;
        }
        next.push({ fileID: entry.fileID, failCount, lastTriedAt: now });
      });
      savePendingFiles(next.concat(rest));
      return 0;
    });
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
// 记录比墓碑更新时视为重新保存（如搭配改归属），允许恢复
function filterDeleted(list, deleted) {
  if (!deleted) return list || [];
  return (list || []).filter((item) => {
    if (!item || !item.id) return false;
    const at = Number(deleted[item.id]) || 0;
    return !at || (Number(item.updatedAt) || 0) > at;
  });
}

// 单条墓碑：deletedAt 非 0 一律过滤，避免家庭成员端看到已删记录
function filterDeletedAt(list) {
  return (list || []).filter((item) => item && !(Number(item.deletedAt) || 0));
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
  // 家庭归属：任一端已加入即保留，角色与名称跟随该端
  const familySource = local.familyId ? local : remote;
  // 累计数取较大值，删除或回滚不回退；两端都为 null 时保持 null 待初始化
  const counts = [local.totalAddedCount, remote.totalAddedCount].filter(
    (value) => typeof value === 'number'
  );
  const state = {
    items: filterDeletedAt(filterDeleted(mergeById(local.items, remote.items), deleted.items)),
    wardrobes: filterDeletedAt(
      filterDeleted(mergeById(local.wardrobes, remote.wardrobes), deleted.wardrobes)
    ),
    looks: filterDeletedAt(filterDeleted(mergeById(local.looks, remote.looks), deleted.looks)),
    members: filterDeletedAt(filterDeleted(mergeById(local.members, remote.members), deleted.members)),
    lookFavorites: Array.from(
      new Set((remote.lookFavorites || []).concat(local.lookFavorites || []))
    ),
    profile,
    demoLoaded: preferLocal ? local.demoLoaded === true : remote.demoLoaded === true,
    deleted,
    familyId: familySource.familyId || '',
    familyRole: familySource.familyRole || '',
    familyName: familySource.familyName || '',
    totalAddedCount: counts.length ? Math.max.apply(null, counts) : null,
    levelNotified: Math.max(Number(local.levelNotified) || 0, Number(remote.levelNotified) || 0),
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

function pullPersonalData() {
  if (cloudState !== 'ready' || !database) return Promise.resolve(false);
  return database
    .collection(COLLECTION)
    .where({ _openid: '{openid}' })
    // 多端并发首次初始化可能产生多条文档：始终取最新一条，避免绑定旧副本
    .orderBy('updatedAt', 'desc')
    // 家庭数据文档的归属人也是创建者：必须排除带家庭归属的文档，否则会把它当成个人文档
    .limit(10)
    .get()
    .then((res) => {
      const list = res.data || [];
      const doc = list.find((record) => !record.familyId);
      const local = getZoneData(ZONE_PERSONAL);
      const membership = getMembership();
      if (!doc) {
        // 云端无记录：本地有数据、已完成引导或改过资料才推送，全新空态不写云
        if (
          hasData(local) ||
          local.onboardingDone === true ||
          (local.profile && local.profile.updatedAt > 0)
        ) {
          return persistZone(ZONE_PERSONAL).then(() => true);
        }
        saveZone(ZONE_PERSONAL);
        return true;
      }
      zoneDocId.personal = doc._id;
      if (doc._openid) selfOpenid = doc._openid;
      // 拉取时的云端版本作为推送基线：后续据此判断云端是否被其他设备改写
      personalCloudBaseline = Number(doc.updatedAt) || 0;
      const remote = normalizeState(doc);
      // 本机没有任何数据、无删除墓碑且未改过资料：直接以云端为准，但引导完成标记取或
      const localProfileTouched = !!(local.profile && local.profile.updatedAt > 0);
      let nextState;
      let localContributed = false;
      let dirty = false;
      if (!hasData(local) && !hasTombstones(local) && !localProfileTouched) {
        nextState = Object.assign({}, remote, {
          onboardingDone: remote.onboardingDone === true || local.onboardingDone === true
        });
      } else {
        const merged = mergeStates(local, remote);
        nextState = merged.state;
        localContributed = merged.localContributed;
        dirty = merged.dirty;
      }
      // 个人文档不承载家庭归属，保留本地成员信息
      nextState.familyId = membership.familyId;
      nextState.familyRole = membership.familyRole;
      nextState.familyName = membership.familyName;
      zones[ZONE_PERSONAL] = nextState;
      saveZone(ZONE_PERSONAL);
      if (localContributed) {
        wx.showToast({ title: '已合并本机与之前保存的数据', icon: 'none' });
      }
      // 只入队不等待：推送队列在启动期间等闸门放行，等待会与初始化互相阻塞
      if (dirty) persistZone(ZONE_PERSONAL);
      return true;
    });
}

function init() {
  if (initPromise) return initPromise;
  ensureZones();
  initializing = true;
  holdBootPushes();
  initPromise = new Promise((resolve) => {
    const finish = (ok) => {
      resolve(!!ok);
      releaseBootHold();
      migrateLocalImages();
      runFileCleanup();
      resumeSyncIfNeeded();
    };
    if (!wx.cloud) {
      cloudState = 'disabled';
      saveZone(ZONE_PERSONAL);
      saveZone(ZONE_FAMILY);
      finish(false);
      return;
    }
    try {
      wx.cloud.init({ env: CLOUD_ENV, traceUser: true });
    } catch (error) {
      console.error('[Wardrobe] 云开发初始化失败:', error);
      cloudState = 'disabled';
      saveZone(ZONE_PERSONAL);
      saveZone(ZONE_FAMILY);
      finish(false);
      return;
    }
    database = wx.cloud.database();
    cloudState = 'ready';
    // 两区独立拉取：个人区失败不影响家庭区，家庭区失败只影响家庭视图
    pullPersonalData()
      .catch((error) => {
        console.error('[Wardrobe] 个人数据加载失败，暂用本地缓存:', error);
        return false;
      })
      .then(() => {
        // 个人数据合并推送已入队，放行此前排队的其他推送
        releaseBootHold();
        // 始终向云端核对成员关系：换设备或本地被清空时，本地没有归属也能发现已加入的家庭
        return syncFamilyMembership()
          .then((changed) => {
            if (changed) return true;
            if (!hasFamily()) return false;
            return pullFamilyData().catch((error) => {
              console.error('[Wardrobe] 家庭数据加载失败，核对成员关系:', error);
              // 可能已被移出家庭或家庭已解散：核验后立即清空本地共享数据
              return syncFamilyMembership().then(() => false);
            });
          });
      })
      .then((familyOk) => {
        if (!hasFamily() || familyOk) pruneFavorites();
        // 启动后核对上传台账，回收未被引用的孤儿云文件
        sweepOrphanFiles();
        finish(!!familyOk);
      });
  });
  // 初始化结束后恢复常规定义：家庭云函数重新等待初始化完成
  initPromise.then(() => {
    initializing = false;
  });
  return initPromise;
}

function isCloudReady() {
  return cloudState === 'ready';
}

// 新手引导是否需要展示：只要未完成过就展示一次，不再看单品数量
function isOnboardingNeeded() {
  return getZoneData(ZONE_PERSONAL).onboardingDone !== true;
}

// 完成新手引导：写入标记并同步云端（空数据也会写入，保证换设备不重复引导）
function completeOnboarding() {
  const data = getZoneData(ZONE_PERSONAL);
  if (data.onboardingDone === true) {
    return;
  }
  data.onboardingDone = true;
  persistZone(ZONE_PERSONAL);
}

// ---------- 图片：压缩 + 并发上传 ----------

// 云存储体积目标：超过则逐级降低质量，控制存储成本
// 展示不限清晰度，仅在上传前压缩：体积上限 800KB，长边 2048
const IMAGE_SIZE_TARGET = 800 * 1024;
const IMAGE_MAX_SIDE = 2048;
const COMPRESS_QUALITIES = [90, 84, 78, 72];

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

// 上传前压缩：长边超过 2048 或体积超过 800KB 才处理，展示与裁切读取不受影响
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

// 首次接入云开发时，把本地已有的图片压缩后迁移到云存储（两区各自处理）
function migrateLocalImages() {
  if (cloudState !== 'ready') return;
  [ZONE_PERSONAL, ZONE_FAMILY].forEach((zone) => {
    if (zone === ZONE_FAMILY && !hasFamily()) return;
    const data = getZoneData(zone);
    let dirty = false;
    const tasks = [];
    (data.items || []).forEach((item) => {
      if (isLocalImagePath(item.image)) {
        tasks.push(
          compressImage(item.image)
            .then((path) => uploadImage(path))
            .then((fileID) => {
              if (fileID) {
                item.image = fileID;
                dirty = true;
              }
            })
        );
      }
    });
    (data.wardrobes || []).forEach((cabinet) => {
      if (isLocalImagePath(cabinet.cover)) {
        tasks.push(
          compressImage(cabinet.cover)
            .then((path) => uploadImage(path))
            .then((fileID) => {
              if (fileID) {
                cabinet.cover = fileID;
                dirty = true;
              }
            })
        );
      }
    });
    (data.looks || []).forEach((look) => {
      if (isLocalImagePath(look.cover)) {
        tasks.push(
          compressImage(look.cover)
            .then((path) => uploadImage(path))
            .then((fileID) => {
              if (fileID) {
                look.cover = fileID;
                dirty = true;
              }
            })
        );
      }
    });
    if (tasks.length) {
      Promise.all(tasks).then(() => {
        if (dirty) persistZone(zone);
      });
    }
  });
}

function getState() {
  return getViewState();
}

// 保存个人资料：昵称必填由页面校验，此处兜底保留原昵称；头像为空时保留原头像
function setProfile(nickname, avatar) {
  const data = getZoneData(ZONE_PERSONAL);
  const prev = normalizeProfile(data.profile);
  const rawName = typeof nickname === 'string' ? nickname.trim().slice(0, NICKNAME_MAX) : '';
  const nextAvatar = typeof avatar === 'string' && avatar ? avatar : prev.avatar;
  data.profile = {
    nickname: rawName || prev.nickname,
    avatar: nextAvatar || DEFAULT_AVATAR,
    syncState:
      nextAvatar.indexOf('/assets/') !== 0 && isLocalImagePath(nextAvatar) ? 'pending' : 'synced',
    updatedAt: Date.now()
  };
  persistZone(ZONE_PERSONAL);
  return data.profile;
}

// 喜欢的单品优先展示，其余按加入时间倒序
function getSortedItems() {
  const data = getData();
  const favSet = favoriteItemSet();
  return data.items
    .map((item) => decorateItem(item, favSet))
    .sort((a, b) => {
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

// 记录删除墓碑：按区记录，删除按 id 幂等，重复删除同一 id 只刷新墓碑时间
function markDeleted(key, id, zone) {
  if (!id) return;
  const data = getZoneData(zone || activeZone);
  if (!data.deleted || !data.deleted[key]) {
    data.deleted = normalizeDeleted(data.deleted);
  }
  const now = Date.now();
  data.deleted[key][id] = now;
  // 记录级删除时间：云端据此在 30 天后物理清理残留记录
  if (Array.isArray(data[key])) {
    const index = data[key].findIndex((record) => record && record.id === id);
    if (index >= 0) {
      data[key][index] = Object.assign({}, data[key][index], { deletedAt: now });
    }
  }
}

// 当前视图对应的写入区：家庭视图写家庭区，个人视图写个人区
function writeZone() {
  return activeZone === ZONE_FAMILY && hasFamily() ? ZONE_FAMILY : ZONE_PERSONAL;
}

function addItem(item) {
  ensureZones();
  const zone = writeZone();
  const data = getZoneData(zone);
  const next = touch(Object.assign({ syncState: 'synced' }, item));
  // 记录上的 favorite 不再作为喜欢来源，统一由个人喜欢集合维护
  delete next.favorite;
  // 按 id 幂等：同一草稿重复保存时覆盖，避免重复点击产生多条记录
  const exists = data.items.some((current) => current.id === next.id);
  data.items = exists
    ? data.items.map((current) =>
        current.id === next.id ? Object.assign({}, current, next) : current
      )
    : [next].concat(data.items);
  // 累计录入数始终记在个人区，家庭视图新增同样计入本人
  let countChanged = false;
  if (!exists && !isSampleItemId(next.id)) {
    const personal = getZoneData(ZONE_PERSONAL);
    personal.totalAddedCount = (Number(personal.totalAddedCount) || 0) + 1;
    countChanged = true;
  }
  persistZone(zone);
  if (zone === ZONE_FAMILY && countChanged) {
    persistZone(ZONE_PERSONAL);
  }
}

// 批量新增（R26）：整批一次本地写入、一次同步；写入前备份，任一条写入失败则恢复备份并整批不落库
// 每条按 id 幂等，返回本次新增条数
function addItems(list) {
  ensureZones();
  const zone = writeZone();
  const data = getZoneData(zone);
  const backup = data.items;
  const incoming = (list || []).map((item) => {
    const next = touch(Object.assign({ syncState: 'synced' }, item));
    delete next.favorite;
    return next;
  });
  const incomingIds = new Set(incoming.map((item) => item.id));
  const rest = backup.filter((current) => !incomingIds.has(current.id));
  const added = incoming.filter((item) => !isSampleItemId(item.id) && !backup.some((current) => current.id === item.id)).length;
  const personal = getZoneData(ZONE_PERSONAL);
  const previousCount = personal.totalAddedCount;
  try {
    // 保持录入顺序：待确认列表第一条排在最前
    data.items = incoming.slice().reverse().concat(rest);
    if (added) {
      personal.totalAddedCount = (Number(previousCount) || 0) + added;
    }
    persistZone(zone);
    if (zone === ZONE_FAMILY && added) {
      persistZone(ZONE_PERSONAL);
    }
  } catch (error) {
    data.items = backup;
    personal.totalAddedCount = previousCount;
    throw error;
  }
  return added;
}

// 批量回填图片（R26）：图片上传结束后一次性替换，只保存一次
function applyItemImages(updates) {
  ensureZones();
  const list = updates || [];
  if (!list.length) return;
  const byZone = { [ZONE_PERSONAL]: new Map(), [ZONE_FAMILY]: new Map() };
  list.forEach((entry) => {
    const zone = findRecordZone('items', entry.id);
    if (zone && entry.image) byZone[zone].set(entry.id, entry.image);
  });
  [ZONE_PERSONAL, ZONE_FAMILY].forEach((zone) => {
    if (!byZone[zone].size) return;
    const data = getZoneData(zone);
    let changed = false;
    data.items = (data.items || []).map((item) => {
      if (!byZone[zone].has(item.id)) return item;
      changed = true;
      const image = byZone[zone].get(item.id);
      return Object.assign({}, item, { image, syncState: isLocalImagePath(image) ? 'pending' : 'synced' });
    });
    if (changed) persistZone(zone);
  });
}

function updateItem(item) {
  ensureZones();
  const zone = findRecordZone('items', item.id) || activeZone;
  const data = getZoneData(zone);
  const previous = data.items.find((current) => current.id === item.id);
  const patch = Object.assign({}, item);
  delete patch.favorite;
  data.items = data.items.map((current) =>
    current.id === item.id ? touch(Object.assign({}, current, patch)) : current
  );
  persistZone(zone);
  // 替换图片：旧云文件入队清理，失败不影响保存结果
  if (previous && previous.image && previous.image !== item.image) {
    enqueueFileCleanup([previous.image]);
    runFileCleanup();
  }
}

function removeItem(id) {
  ensureZones();
  const zone = findRecordZone('items', id) || activeZone;
  const data = getZoneData(zone);
  const target = data.items.find((item) => item.id === id);
  markDeleted('items', id, zone);
  data.items = data.items.filter((item) => item.id !== id);
  // 喜欢集合按人独立：删除后同步移除，避免留下失效 id
  const personal = getZoneData(ZONE_PERSONAL);
  const favoriteChanged = (personal.itemFavorites || []).indexOf(id) >= 0;
  if (favoriteChanged) {
    personal.itemFavorites = personal.itemFavorites.filter((current) => current !== id);
  }
  persistZone(zone);
  if (zone !== ZONE_PERSONAL && favoriteChanged) {
    persistZone(ZONE_PERSONAL);
  }
  if (target) {
    enqueueFileCleanup([target.image]);
    runFileCleanup();
  }
}

// 批量移动：只保存一次；目标衣橱所在区以外的单品保持不变，返回实际移动数量
function batchMove(ids, wardrobeId) {
  ensureZones();
  const list = ids || [];
  if (!list.length) return 0;
  // 目标衣橱决定写入区：跨区选择时只移动同区单品，避免把家庭单品挂到个人衣橱
  const zone = findRecordZone('wardrobes', wardrobeId) || activeZone;
  const data = getZoneData(zone);
  const set = new Set(list.slice(0, BATCH_MAX));
  if (!set.size) return 0;
  let moved = 0;
  data.items = data.items.map((item) => {
    if (!set.has(item.id) || item.wardrobeId === wardrobeId) return item;
    moved += 1;
    return touch(Object.assign({}, item, { wardrobeId }));
  });
  if (moved) persistZone(zone);
  return moved;
}

// 批量删除：按记录归属区分别删除，喜欢集合统一清理，云文件统一入队异步清理
function batchRemove(ids) {
  ensureZones();
  const list = (ids || []).slice(0, BATCH_MAX);
  if (!list.length) return 0;
  const byZone = { [ZONE_PERSONAL]: [], [ZONE_FAMILY]: [] };
  list.forEach((id) => {
    const zone = findRecordZone('items', id);
    if (zone) byZone[zone].push(id);
  });
  const files = [];
  let removed = 0;
  let favoritesChanged = false;
  const personal = getZoneData(ZONE_PERSONAL);
  [ZONE_PERSONAL, ZONE_FAMILY].forEach((zone) => {
    const set = new Set(byZone[zone]);
    if (!set.size) return;
    const data = getZoneData(zone);
    const kept = [];
    data.items.forEach((item) => {
      if (!set.has(item.id)) {
        kept.push(item);
        return;
      }
      if (item.image && item.image.indexOf('cloud://') === 0) files.push(item.image);
      markDeleted('items', item.id, zone);
      removed += 1;
    });
    if (kept.length === data.items.length) return;
    data.items = kept;
    persistZone(zone);
    const before = (personal.itemFavorites || []).length;
    personal.itemFavorites = (personal.itemFavorites || []).filter((id) => !set.has(id));
    if (personal.itemFavorites.length !== before) favoritesChanged = true;
  });
  if (favoritesChanged) persistZone(ZONE_PERSONAL);
  if (removed) {
    enqueueFileCleanup(files);
    runFileCleanup();
  }
  return removed;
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

// 切换「喜欢」状态：始终写个人区的喜欢集合，家庭单品同样按人独立
function toggleFavorite(id) {
  ensureZones();
  const personal = getZoneData(ZONE_PERSONAL);
  const exists =
    (personal.items || []).some((item) => item.id === id) ||
    (zones[ZONE_FAMILY].items || []).some((item) => item.id === id);
  if (!exists) return false;
  const set = new Set(personal.itemFavorites || []);
  // 连点拦截：返回当前状态，不产生一次额外翻转
  if (!allowWrite(`fav:${id}`)) return set.has(id);
  const nextValue = !set.has(id);
  if (nextValue) {
    set.add(id);
  } else {
    set.delete(id);
  }
  personal.itemFavorites = Array.from(set);
  persistZone(ZONE_PERSONAL);
  return nextValue;
}

function moveItem(itemId, wardrobeId) {
  ensureZones();
  const zone = findRecordZone('items', itemId) || activeZone;
  const data = getZoneData(zone);
  data.items = data.items.map((item) =>
    item.id === itemId ? touch(Object.assign({}, item, { wardrobeId })) : item
  );
  persistZone(zone);
}

function getCabinet(id) {
  ensureZones();
  const zone = findRecordZone('wardrobes', id);
  if (!zone) return null;
  return zones[zone].wardrobes.find((cabinet) => cabinet.id === id) || null;
}

// 单品详情按 id 查找：两区都查，从喜欢列表或搭配详情跳转时也能打开
function getItem(id) {
  ensureZones();
  if (!id) return null;
  const favSet = favoriteItemSet();
  const personal = (zones[ZONE_PERSONAL].items || []).find((item) => item && item.id === id);
  if (personal) {
    return decorateItem(Object.assign({}, personal, { _zone: ZONE_PERSONAL }), favSet);
  }
  const family = (zones[ZONE_FAMILY].items || []).find((item) => item && item.id === id);
  if (family) {
    return decorateItem(Object.assign({}, family, { _zone: ZONE_FAMILY }), favSet);
  }
  return null;
}

// 指定归属区的衣橱列表：单品转移衣橱时只展示同区目标
function getZoneWardrobes(zone) {
  ensureZones();
  const key = zone === ZONE_FAMILY ? ZONE_FAMILY : ZONE_PERSONAL;
  return (zones[key].wardrobes || []).slice();
}

// 指定归属区的单品列表：批量移动时统计各衣橱件数
function getZoneItems(zone) {
  ensureZones();
  const key = zone === ZONE_FAMILY ? ZONE_FAMILY : ZONE_PERSONAL;
  return (zones[key].items || []).slice();
}

// 引用指定单品的全部搭配：跨两区去重统计，删除单品时用于提示
function getLooksByItem(itemId) {
  ensureZones();
  if (!itemId) return [];
  const lookFav = favoriteLookSet();
  const personal = (zones[ZONE_PERSONAL].looks || []).map((look) =>
    decorateLook(Object.assign({}, look, { _zone: ZONE_PERSONAL }), lookFav)
  );
  const family = (zones[ZONE_FAMILY].looks || []).map((look) =>
    decorateLook(Object.assign({}, look, { _zone: ZONE_FAMILY }), lookFav)
  );
  const map = new Map();
  personal.concat(family).forEach((look) => {
    if (look && look.id && !map.has(look.id)) map.set(look.id, look);
  });
  return Array.from(map.values()).filter((look) => (look.itemIds || []).indexOf(itemId) >= 0);
}

function addCabinet(cabinet) {
  ensureZones();
  const zone = writeZone();
  const data = getZoneData(zone);
  const next = Object.assign({}, cabinet);
  next.createdAt = Number(next.createdAt) || Date.now();
  // 家庭视图新建的衣橱直接成为共享衣橱，创建者即所有者
  next.isShared = zone === ZONE_FAMILY;
  next.ownerOpenid = next.ownerOpenid || selfOpenid || '';
  next.syncState = isLocalImagePath(next.cover) ? 'pending' : 'synced';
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
  persistZone(zone);
  return next;
}

function updateCabinet(cabinet) {
  ensureZones();
  const zone = findRecordZone('wardrobes', cabinet.id) || activeZone;
  const data = getZoneData(zone);
  data.wardrobes = data.wardrobes.map((current) =>
    current.id === cabinet.id
      ? touch(
          Object.assign({}, current, cabinet, {
            syncState: isLocalImagePath(cabinet.cover) ? 'pending' : 'synced'
          })
        )
      : current
  );
  persistZone(zone);
}

// 删除衣橱时的转移目标：同一归属区内剩余衣橱中创建最早的一个
function getTransferTarget(id) {
  ensureZones();
  const zone = findRecordZone('wardrobes', id) || activeZone;
  const remaining = getZoneData(zone).wardrobes.filter((current) => current.id !== id);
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
  ensureZones();
  const zone = findRecordZone('wardrobes', id) || activeZone;
  const data = getZoneData(zone);
  const cabinet = data.wardrobes.find((current) => current.id === id);
  if (!cabinet) {
    return { ok: false, reason: 'notfound' };
  }
  // 家庭衣橱仅管理员（家庭创建者）可删除，成员端不渲染入口且服务端拒绝
  if (zone === ZONE_FAMILY && getMembership().familyRole !== 'owner') {
    return { ok: false, reason: 'forbidden' };
  }
  const target = getTransferTarget(id);
  if (!target) {
    return { ok: false, reason: 'last' };
  }
  const moved = data.items.filter((item) => item.wardrobeId === id).length;
  markDeleted('wardrobes', id, zone);
  data.wardrobes = data.wardrobes.filter((current) => current.id !== id);
  data.items = data.items.map((item) =>
    item.wardrobeId === id
      ? touch(Object.assign({}, item, { wardrobeId: target.id }))
      : item
  );
  persistZone(zone);
  // 只清理被删衣橱的封面，被转移单品的图片全部保留
  enqueueFileCleanup([cabinet.cover]);
  runFileCleanup();
  return { ok: true, moved, targetName: target.name };
}

// 家庭衣橱共享开关权限：管理员或衣橱所有者本人
function canToggleWardrobeShare(cabinet) {
  if (!cabinet) return false;
  if (getMembership().familyRole === 'owner') return true;
  return !!selfOpenid && !!cabinet.ownerOpenid && cabinet.ownerOpenid === selfOpenid;
}

// 共享 / 取消共享：必须经云函数原子移交，未加入家庭时不可共享
function toggleCabinetShare(id) {
  if (!hasFamily()) {
    return Promise.reject(new Error('加入家庭后才能共享衣橱'));
  }
  return toggleFamilyShare(id);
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
  return getZoneData(ZONE_PERSONAL).members;
}

function addMember(member) {
  const data = getZoneData(ZONE_PERSONAL);
  const next = touch(Object.assign({}, member));
  // 按 id 幂等：重复提交同一成员不会产生重复记录
  const exists = data.members.some((current) => current.id === next.id);
  data.members = exists
    ? data.members.map((current) => (current.id === next.id ? next : current))
    : data.members.concat([next]);
  persistZone(ZONE_PERSONAL);
}

function removeMember(id) {
  const data = getZoneData(ZONE_PERSONAL);
  if (data.members.length <= 1) {
    return false;
  }
  markDeleted('members', id, ZONE_PERSONAL);
  data.members = data.members.filter((member) => member.id !== id);
  persistZone(ZONE_PERSONAL);
  return true;
}

// 搭配详情 / 编辑页按 id 查找：两区都查，家庭搭配同样可打开
function getLook(id) {
  ensureZones();
  const favSet = favoriteLookSet();
  const personal = (zones[ZONE_PERSONAL].looks || []).find((look) => look.id === id);
  if (personal) return decorateLook(Object.assign({}, personal, { _zone: ZONE_PERSONAL }), favSet);
  const family = (zones[ZONE_FAMILY].looks || []).find((look) => look.id === id);
  if (family) return decorateLook(Object.assign({}, family, { _zone: ZONE_FAMILY }), favSet);
  return null;
}

// 搭配喜欢：始终写个人区的喜欢集合，家庭搭配同样按人独立
function toggleLookFavorite(id) {
  ensureZones();
  const personal = getZoneData(ZONE_PERSONAL);
  const exists =
    (personal.looks || []).some((look) => look.id === id) ||
    (zones[ZONE_FAMILY].looks || []).some((look) => look.id === id);
  if (!exists) return false;
  const set = new Set(personal.lookFavorites || []);
  // 连点拦截：返回当前状态，不产生一次额外翻转
  if (!allowWrite(`lookFav:${id}`)) return set.has(id);
  const nextValue = !set.has(id);
  if (nextValue) {
    set.add(id);
  } else {
    set.delete(id);
  }
  personal.lookFavorites = Array.from(set);
  persistZone(ZONE_PERSONAL);
  return nextValue;
}

// 设置搭配封面：本地路径先展示并标记未同步，云端文件 ID 直接视为已同步
function setLookCover(id, cover) {
  ensureZones();
  const zone = findRecordZone('looks', id) || activeZone;
  const data = getZoneData(zone);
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
  persistZone(zone);
}

// 搭配归属归一：编辑时未传归属则沿用原归属，新建时跟随当前视图
function resolveLookScope(look, existing, zone) {
  const raw = look && look.scope;
  if (raw === 'personal' || raw === 'family' || raw === 'both') return raw;
  if (existing && (existing.scope === 'personal' || existing.scope === 'family' || existing.scope === 'both')) {
    return existing.scope;
  }
  return zone === ZONE_FAMILY ? 'family' : 'personal';
}

// 家庭搭配删除仅创建者与管理员；个人搭配本人可删
function canDeleteLook(look) {
  if (!look) return false;
  const inFamily = look.scope !== 'personal' || look._zone === ZONE_FAMILY;
  if (!inFamily) return true;
  const membership = getMembership();
  return membership.familyRole === 'owner' || (!!selfOpenid && look.createdBy === selfOpenid);
}

// 分享发起人（R50）：仅搭配创建者，家庭搭配的管理员与普通成员均不可代分享
function isLookCreator(look) {
  if (!look || !selfOpenid) return false;
  return look.createdBy === selfOpenid;
}

// 喜欢在前，组内按 updatedAt 倒序；个人视图额外合成「个人和家庭都显示」的搭配
function getSortedLooks() {
  const favSet = favoriteLookSet();
  return viewLooks(activeZone)
    .map((look) => {
      const decorated = decorateLook(look, favSet);
      decorated.canDelete = canDeleteLook(look);
      return decorated;
    })
    .sort((a, b) => {
      if (!!a.favorite !== !!b.favorite) {
        return a.favorite ? -1 : 1;
      }
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
}

function addLook(look) {
  ensureZones();
  const cover = typeof look.cover === 'string' ? look.cover : '';
  const scope = resolveLookScope(look, null, writeZone());
  const zone = scope === 'personal' ? ZONE_PERSONAL : ZONE_FAMILY;
  const data = getZoneData(zone);
  const next = touch(
    Object.assign({ cover: '', syncState: 'synced' }, look, {
      cover,
      scope,
      createdBy: look.createdBy || selfOpenid || '',
      syncState: isLocalImagePath(cover) ? 'pending' : 'synced'
    })
  );
  delete next.favorite;
  // 同一 id 只允许存在于一区：若另一区已有同 id 记录，先移除，避免出现两份
  const otherZone = zone === ZONE_PERSONAL ? ZONE_FAMILY : ZONE_PERSONAL;
  const other = getZoneData(otherZone);
  const movedFromOther = (other.looks || []).some((current) => current.id === next.id);
  if (movedFromOther) {
    // 同一 id 已在另一区时先去重，并留墓碑防止云端旧记录合并回来
    markDeleted('looks', next.id, otherZone);
    other.looks = other.looks.filter((current) => current.id !== next.id);
    saveZone(otherZone);
  }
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
                scope,
                note: next.note,
                createdBy: next.createdBy || current.createdBy || '',
                syncState: next.syncState
              })
            )
          : current
      )
    : [next].concat(data.looks);
  persistZone(zone);
  if (movedFromOther) persistZone(otherZone);
}

function updateLook(look) {
  ensureZones();
  const sourceZone = findRecordZone('looks', look.id) || activeZone;
  const source = getZoneData(sourceZone);
  const existing = source.looks.find((current) => current.id === look.id);
  if (!existing) return;
  const desired = resolveLookScope(look, existing, sourceZone);
  // 归属变更仅创建者与管理员可操作，其他成员保持原归属
  let scope = desired;
  if (desired !== (existing.scope || '')) {
    const membership = getMembership();
    const canMove =
      membership.familyRole === 'owner' ||
      !existing.createdBy ||
      existing.createdBy === selfOpenid;
    if (!canMove) {
      scope = existing.scope || (sourceZone === ZONE_FAMILY ? 'family' : 'personal');
    }
  }
  const targetZone = scope === 'personal' ? ZONE_PERSONAL : ZONE_FAMILY;
  const patch = { name: look.name, itemIds: look.itemIds, scope };
  // 编辑页可同时更新封面
  if (typeof look.cover === 'string') {
    patch.cover = look.cover;
    patch.syncState = isLocalImagePath(look.cover) ? 'pending' : 'synced';
  }
  // 备注随名称在同一次保存中写入；清空后保存即删除备注
  if (typeof look.note === 'string') {
    patch.note = look.note;
  }
  const updated = touch(Object.assign({}, existing, patch));
  delete updated.deletedAt;
  if (targetZone === sourceZone) {
    source.looks = source.looks.map((current) => (current.id === look.id ? updated : current));
    persistZone(sourceZone);
    return;
  }
  // 归属变更 = 同一份数据在区内移动，不复制；原区墓碑防止旧记录被云端合并回来
  markDeleted('looks', look.id, sourceZone);
  source.looks = source.looks.filter((current) => current.id !== look.id);
  const target = getZoneData(targetZone);
  target.looks = target.looks.filter((current) => current.id !== look.id).concat([updated]);
  persistZone(sourceZone);
  persistZone(targetZone);
}

function removeLook(id) {
  ensureZones();
  const zone = findRecordZone('looks', id) || activeZone;
  const data = getZoneData(zone);
  const target = data.looks.find((look) => look.id === id);
  // 家庭搭配删除仅创建者与管理员可执行
  if (zone === ZONE_FAMILY && target) {
    const membership = getMembership();
    const canDelete =
      membership.familyRole === 'owner' ||
      !target.createdBy ||
      target.createdBy === selfOpenid;
    if (!canDelete) return false;
  }
  markDeleted('looks', id, zone);
  data.looks = data.looks.filter((look) => look.id !== id);
  const personal = getZoneData(ZONE_PERSONAL);
  const favoriteChanged = (personal.lookFavorites || []).indexOf(id) >= 0;
  if (favoriteChanged) {
    personal.lookFavorites = personal.lookFavorites.filter((lookId) => lookId !== id);
  }
  persistZone(zone);
  if (zone !== ZONE_PERSONAL && favoriteChanged) persistZone(ZONE_PERSONAL);
  if (target) {
    enqueueFileCleanup([target.cover]);
    runFileCleanup();
  }
  return true;
}

// 整理搭配：移除某个单品 id（含已被删除的悬空 id）
// 仅整理引用，不改搭配名称与封面；重复调用无副作用
function removeLookItem(lookId, itemId) {
  if (!lookId || !itemId) return false;
  ensureZones();
  const zone = findRecordZone('looks', lookId) || activeZone;
  const data = getZoneData(zone);
  const look = data.looks.find((current) => current.id === lookId);
  if (!look) return false;
  const ids = look.itemIds || [];
  if (ids.indexOf(itemId) < 0) return false;
  const nextIds = ids.filter((id) => id !== itemId);
  data.looks = data.looks.map((current) =>
    current.id === lookId ? touch(Object.assign({}, current, { itemIds: nextIds })) : current
  );
  persistZone(zone);
  return true;
}

const NAME_MAX = 16;

function nameKey(value) {
  return String(value || '').trim().toLowerCase();
}

// 衣橱名称留空时生成「我的衣橱N」：从 1 起取首个未被占用的编号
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

// 衣橱名称：去首尾空格，留空自动命名；编号只在当前视图内判重
function resolveWardrobeName(input) {
  return resolveName(getZoneData(writeZone()).wardrobes, input, '我的衣橱');
}

// 搭配名称（R51）：必填，去首尾空格后为空由页面拦截提示，不再自动命名
function resolveLookName(input) {
  return { ok: true, name: String(input || '').trim().slice(0, NAME_MAX) };
}

// 载入内置示例数据：唯一写入示例数据的入口，写入成功置 demoLoaded
// 载入内置示例数据：只写个人区，家庭共享数据不受影响
function loadSampleData() {
  const now = Date.now();
  const personal = getZoneData(ZONE_PERSONAL);
  const sampleItems = sampleClothes.map((item) => {
    const next = normalizeItem(
      Object.assign({}, item, { favorite: false, syncState: 'synced', updatedAt: now })
    );
    delete next.favorite;
    return next;
  });
  const favorites = sampleClothes.filter((item) => item.favorite === true).map((item) => item.id);
  personal.items = sampleItems;
  personal.wardrobes = sampleWardrobes.map((cabinet) =>
    normalizeRecord(Object.assign({}, cabinet, { isShared: false, updatedAt: now }))
  );
  personal.looks = [];
  personal.itemFavorites = Array.from(
    new Set((personal.itemFavorites || []).concat(favorites))
  );
  personal.demoLoaded = true;
  personal.deleted = createDefaultState().deleted;
  saveZone(ZONE_PERSONAL);
  // 示例属于个人内容，载入后切回我的衣橱便于查看
  if (activeZone !== ZONE_PERSONAL) setActiveZone(ZONE_PERSONAL);
  return persistZone(ZONE_PERSONAL);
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
  const data = getZoneData(ZONE_PERSONAL);
  return (
    (data.items || []).some((item) => isSampleItemId(item.id)) ||
    (data.wardrobes || []).some((cabinet) => isSampleWardrobeId(cabinet.id))
  );
}

// 移除示例数据：只删个人区的示例单品与示例衣橱，自建数据一律不动
function removeSampleData() {
  const data = getZoneData(ZONE_PERSONAL);
  const removedItemIds = (data.items || [])
    .filter((item) => isSampleItemId(item.id))
    .map((item) => item.id);
  const removedSet = new Set(removedItemIds);
  const removedWardrobes = (data.wardrobes || []).filter((cabinet) =>
    isSampleWardrobeId(cabinet.id)
  );

  removedItemIds.forEach((id) => markDeleted('items', id, ZONE_PERSONAL));
  removedWardrobes.forEach((cabinet) => markDeleted('wardrobes', cabinet.id, ZONE_PERSONAL));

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
    data.itemFavorites = (data.itemFavorites || []).filter((id) => !removedSet.has(id));
  }
  data.demoLoaded = false;
  persistZone(ZONE_PERSONAL);
  return {
    removedItems: removedItemIds.length,
    removedWardrobes: removedWardrobes.length
  };
}

// 清空个人区的单品、搭配与个人喜欢，保留衣橱与家庭成员
// 家庭共享数据归家庭所有，不随个人「清空单品」一起清空
function clearItems() {
  ensureZones();
  const zone = ZONE_PERSONAL;
  const data = getZoneData(zone);
  const files = [];
  (data.items || []).forEach((item) => {
    markDeleted('items', item.id, zone);
    if (item.image) files.push(item.image);
  });
  (data.looks || []).forEach((look) => {
    markDeleted('looks', look.id, zone);
    if (look.cover) files.push(look.cover);
  });
  data.items = [];
  data.looks = [];
  // 喜欢按人独立，始终清理个人区
  const personal = getZoneData(ZONE_PERSONAL);
  personal.itemFavorites = [];
  personal.lookFavorites = [];
  persistZone(zone);
  if (zone !== ZONE_PERSONAL) persistZone(ZONE_PERSONAL);
  enqueueFileCleanup(files);
  runFileCleanup();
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
  // 个人头像同样被引用，缺失会被孤儿回收误删
  if (state.profile && state.profile.avatar && state.profile.avatar.indexOf('cloud://') === 0) {
    files.push(state.profile.avatar);
  }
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
            // 失败文件进入清理队列，下次启动或网络恢复时重试
            enqueueFileCleanup(chunk);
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
  ensureZones();
  const ledger = loadUploadLedger();
  // 两区共享同一个云存储，引用集合必须合并，否则家庭图片会被误判为孤儿
  const active = new Set(
    collectCloudFiles(zones[ZONE_PERSONAL]).concat(collectCloudFiles(zones[ZONE_FAMILY]))
  );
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

// 删除全部数据：只清理个人数据（本地缓存 + 个人文档 + 个人云文件）
// 家庭共享数据归家庭所有，不随个人删除全部一起清空
function clearAll() {
  const snapshot = getZoneData(ZONE_PERSONAL);
  const files = collectCloudFiles(snapshot);
  // 删除数据不重置引导状态，避免已读用户被再次引导
  const keepOnboarded = snapshot.onboardingDone === true;
  // 记录全部 id 墓碑：云端删除失败时，靠墓碑阻止下次启动把旧数据合并回来
  const tombstones = { items: {}, wardrobes: {}, looks: {}, members: {} };
  const now = Date.now();
  ['items', 'wardrobes', 'looks', 'members'].forEach((key) => {
    (snapshot[key] || []).forEach((record) => {
      if (record && record.id) {
        tombstones[key][record.id] = now;
      }
    });
  });
  const membership = getMembership();
  const resetLocal = () => {
    try {
      wx.removeStorageSync(STORAGE_KEY);
    } catch (error) {
      console.error('[Wardrobe] 清除本地缓存失败:', error);
    }
    zones[ZONE_PERSONAL] = createDefaultState();
    zones[ZONE_PERSONAL].onboardingDone = keepOnboarded;
    zones[ZONE_PERSONAL].deleted = tombstones;
    saveZone(ZONE_PERSONAL);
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
    if (zoneDocId.personal) {
      tasks.push(
        database
          .collection(COLLECTION)
          .doc(zoneDocId.personal)
          .remove()
          .catch((error) => {
            console.error('[Wardrobe] 云端记录删除失败:', error);
            return null;
          })
      );
    }
    return Promise.all(tasks).then(() => {
      zoneDocId.personal = '';
      personalCloudBaseline = 0;
      // 解散/退出后可能已无家庭，成员信息随个人区重置，家庭区保持原样
      if (!membership.familyId) {
        zones[ZONE_PERSONAL].familyId = '';
        zones[ZONE_PERSONAL].familyRole = '';
        zones[ZONE_PERSONAL].familyName = '';
      }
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

// ---------- 家庭共享：双区并存 ----------
// 清空家庭区（退出/被移除/解散）：个人区完全不受影响
function clearFamilyZone() {
  ensureZones();
  zones[ZONE_FAMILY] = createDefaultState();
  // 个人区可能残留旧的归属字段，一并清空，否则退出后仍会被判定为已加入家庭
  const personal = getZoneData(ZONE_PERSONAL);
  personal.familyId = '';
  personal.familyRole = '';
  personal.familyName = '';
  saveZone(ZONE_PERSONAL);
  saveZone(ZONE_FAMILY);
  // 家庭共享图片可能已被并入其他成员的个人数据，仅本机不再引用：
  // 清空上传台账（不删任何云文件），避免 sweepOrphanFiles 宽限期后误删他人图片
  saveUploadLedger({});
  // 家人的图片已不可见，换取过的临时链接一并清空
  sharedImageCache.clear();
  if (activeZone === ZONE_FAMILY) {
    activeZone = ZONE_PERSONAL;
    try {
      wx.setStorageSync(ZONE_KEY, ZONE_PERSONAL);
    } catch (error) {
      console.error('[Wardrobe] 保存视图失败:', error);
    }
  }
}

// 衣橱共享移交：个人区 → 家庭区，同一份数据搬移，不复制
function moveWardrobeToFamily(id) {
  ensureZones();
  const personal = getZoneData(ZONE_PERSONAL);
  const family = getZoneData(ZONE_FAMILY);
  const cabinet = (personal.wardrobes || []).find((current) => current.id === id);
  if (!cabinet) return Promise.resolve(false);
  const items = (personal.items || []).filter((item) => item.wardrobeId === id);
  const next = touch(
    Object.assign({}, cabinet, {
      isShared: true,
      ownerOpenid: cabinet.ownerOpenid || selfOpenid || '',
      syncState: isLocalImagePath(cabinet.cover) ? 'pending' : 'synced'
    })
  );
  delete next.deletedAt;
  family.wardrobes = (family.wardrobes || []).filter((current) => current.id !== id).concat([next]);
  family.items = (family.items || [])
    .filter((item) => item.wardrobeId !== id)
    .concat(
      items.map((item) => {
        const moved = touch(Object.assign({}, item));
        delete moved.deletedAt;
        return moved;
      })
    );
  // 源区留墓碑：其他设备的旧副本推送或合并时不会把已移交的衣橱复活
  personal.wardrobes = (personal.wardrobes || []).filter((current) => current.id !== id);
  personal.items = (personal.items || []).filter((item) => item.wardrobeId !== id);
  markDeleted('wardrobes', id, ZONE_PERSONAL);
  items.forEach((item) => markDeleted('items', item.id, ZONE_PERSONAL));
  persistZone(ZONE_PERSONAL);
  return persistZone(ZONE_FAMILY).then(() => true);
}

// 取消共享：家庭区 → 所有者个人区；管理员取消他人共享时仅本地移除家庭区
function moveWardrobeToPersonal(id, ownerOpenid) {
  ensureZones();
  const family = getZoneData(ZONE_FAMILY);
  const cabinet = (family.wardrobes || []).find((current) => current.id === id);
  if (!cabinet) return Promise.resolve(false);
  const items = (family.items || []).filter((item) => item.wardrobeId === id);
  family.wardrobes = (family.wardrobes || []).filter((current) => current.id !== id);
  family.items = (family.items || []).filter((item) => item.wardrobeId !== id);
  const owner = ownerOpenid || cabinet.ownerOpenid || '';
  // openid 未就绪时按「不是我的」处理，避免把他人衣橱写进自己的个人区
  const mine = !!selfOpenid && owner === selfOpenid;
  if (mine) {
    const personal = getZoneData(ZONE_PERSONAL);
    const next = touch(Object.assign({}, cabinet, { isShared: false }));
    delete next.deletedAt;
    personal.wardrobes = (personal.wardrobes || [])
      .filter((current) => current.id !== id)
      .concat([next]);
    personal.items = (personal.items || [])
      .filter((item) => item.wardrobeId !== id)
      .concat(
        items.map((item) => {
          const moved = touch(Object.assign({}, item));
          delete moved.deletedAt;
          return moved;
        })
      );
    persistZone(ZONE_PERSONAL);
  }
  // 家庭区留墓碑，防止其他设备的旧副本把衣橱合并回家庭文档
  markDeleted('wardrobes', id, ZONE_FAMILY);
  items.forEach((item) => markDeleted('items', item.id, ZONE_FAMILY));
  return persistZone(ZONE_FAMILY).then(() => true);
}

// 拉取家庭数据：云函数按角色返回共享数据，个人区资料与累计数不受影响
function pullFamilyData() {
  return callFamily('pullData').then((data) => {
    ensureZones();
    if (data && data.openid) selfOpenid = data.openid;
    if (data && data.personalDocId) zoneDocId.personal = data.personalDocId;
    const remote = normalizeState((data && data.state) || {});
    const membership = {
      familyId: (data && data.familyId) || getMembership().familyId || '',
      familyRole: (data && data.role) || getMembership().familyRole || '',
      familyName: (data && data.familyName) || getMembership().familyName || ''
    };
    const family = zones[ZONE_FAMILY];
    // 本次拉取前可见、拉取后不再共享的衣橱，用于成员端下次进入时提示
    const previous = (family.wardrobes || []).filter((cabinet) => cabinet.isShared === true);
    let dirty = false;
    if (!hasData(family) && !hasTombstones(family)) {
      remote.familyId = membership.familyId;
      remote.familyRole = membership.familyRole;
      remote.familyName = membership.familyName;
      remote.profile = createDefaultState().profile;
      zones[ZONE_FAMILY] = remote;
    } else {
      const merged = mergeStates(family, remote);
      const next = merged.state;
      next.familyId = membership.familyId;
      next.familyRole = membership.familyRole;
      next.familyName = membership.familyName;
      next.profile = family.profile || createDefaultState().profile;
      zones[ZONE_FAMILY] = next;
      // 只比较数据字段：归属与资料按成员关系回填，不算需要推送的差异
      dirty = ['items', 'wardrobes', 'looks', 'deleted'].some(
        (key) => JSON.stringify(next[key]) !== JSON.stringify(remote[key])
      );
    }
    saveZone(ZONE_FAMILY);
    if (previous.length && selfOpenid) {
      const nextIds = new Set((zones[ZONE_FAMILY].wardrobes || []).map((cabinet) => cabinet.id));
      previous.forEach((cabinet) => {
        if (nextIds.has(cabinet.id)) return;
        // 自己主动取消共享不需要提示自己
        if (cabinet.ownerOpenid && cabinet.ownerOpenid === selfOpenid) return;
        unsharedNotices.push(cabinet.name || '衣橱');
      });
    }
    // 个人累计数只按本人快照提升，不采用家庭文档聚合值
    const personal = getZoneData(ZONE_PERSONAL);
    const ownCount = Number(data && data.ownCount) || 0;
    if (ownCount > (Number(personal.totalAddedCount) || 0)) {
      personal.totalAddedCount = ownCount;
      saveZone(ZONE_PERSONAL);
    }
    // 只入队不等待，原因同个人区拉取
    if (dirty) persistZone(ZONE_FAMILY);
    return true;
  });
}

// 已加入家庭时主动拉取家庭共享数据：家人新增/修改后无需重启即可看到
function refreshFamilyData() {
  if (cloudState !== 'ready' || !hasFamily()) return Promise.resolve(false);
  return pullFamilyData().then(() => true);
}

// 冷启动后台校验成员关系：被移除或家庭已解散时清空家庭区，个人区立即可用
function syncFamilyMembership() {
  if (cloudState !== 'ready' || !wx.cloud) return Promise.resolve(null);
  return callFamily('getFamily')
    .then((data) => {
      ensureZones();
      if (data && data.openid) selfOpenid = data.openid;
      const family = data && data.family;
      if (!family) {
        if (hasFamily() || hasData(zones[ZONE_FAMILY])) {
          clearFamilyZone();
        }
        return null;
      }
      const membership = getMembership();
      const joinedElsewhere = !membership.familyId;
      const changed =
        joinedElsewhere ||
        (family.role || '') !== membership.familyRole ||
        (family.name || '') !== membership.familyName ||
        family.familyId !== membership.familyId;
      const target = zones[ZONE_FAMILY];
      target.familyId = family.familyId;
      target.familyRole = family.role || '';
      target.familyName = family.name || '';
      saveZone(ZONE_FAMILY);
      // 在另一台设备加入家庭：默认切到家庭视图，个人数据不动
      if (joinedElsewhere) setActiveZone(ZONE_FAMILY);
      if (changed) return pullFamilyData();
      return null;
    })
    .catch((error) => {
      console.error('[Wardrobe] 家庭信息刷新失败:', error);
      return null;
    });
}

function getFamilyInfo() {
  return callFamily('getFamily').then((data) => {
    const family = data && data.family;
    if (!family) return null;
    return family;
  });
}

// 加入前预览：仅返回家庭名称与人数，不产生任何加入行为
function previewFamily(code) {
  return callFamily('preview', { code }).then((data) => ({
    name: (data && data.name) || '这个家庭',
    memberCount: Number(data && data.memberCount) || 0,
    maxMembers: Number(data && data.maxMembers) || 0
  }));
}

// 创建家庭：个人衣橱保持原样，家庭区从空开始
function createFamily(name) {
  return callFamily('create', { name, profile: getZoneData(ZONE_PERSONAL).profile }).then((data) => {
    const family = data && data.family;
    const target = createDefaultState();
    target.familyId = family.familyId;
    target.familyRole = 'owner';
    target.familyName = family.name;
    zones[ZONE_FAMILY] = target;
    saveZone(ZONE_FAMILY);
    setActiveZone(ZONE_FAMILY);
    return pullFamilyData().then(() => family);
  });
}

// 加入家庭：个人衣橱保留在「我的衣橱」，家庭视图只展示共享内容
function joinFamily(code) {
  return callFamily('join', { code, profile: getZoneData(ZONE_PERSONAL).profile }).then((data) => {
    const family = data && data.family;
    const target = createDefaultState();
    target.familyId = family.familyId;
    target.familyRole = 'member';
    target.familyName = family.name;
    zones[ZONE_FAMILY] = target;
    saveZone(ZONE_FAMILY);
    setActiveZone(ZONE_FAMILY);
    return pullFamilyData().then(() => family);
  });
}

function leaveFamily() {
  return callFamily('leave').then((data) => {
    if (data && data.dataDocId) zoneDocId.personal = data.dataDocId;
    clearFamilyZone();
    // 退出后「个人和家庭都显示」的搭配已迁回个人文档，立即刷新个人数据
    return pullPersonalData()
      .catch(() => false)
      .then(() => true);
  });
}

function removeFamilyMember(openid) {
  return callFamily('removeMember', { openid }).then(() => true);
}

// 解散家庭：家庭数据归管理员个人所有，其他成员下次进入时回到个人视图
function dissolveFamily() {
  return callFamily('dissolve').then((data) => {
    if (data && data.dataDocId) zoneDocId.personal = data.dataDocId;
    clearFamilyZone();
    return pullPersonalData()
      .catch(() => false)
      .then(() => true);
  });
}

function refreshFamilyInvite() {
  return callFamily('invite').then((data) => data && data.invite);
}

// 共享开关：管理员或衣橱所有者可操作，服务端执行原子移交
function toggleFamilyShare(id) {
  ensureZones();
  // 以当前视图所在区优先：按钮展示的就是该区记录，不能被另一区的同 id 记录抢先命中
  let zone = activeZone;
  if (!(getZoneData(zone).wardrobes || []).some((current) => current.id === id)) {
    zone = findRecordZone('wardrobes', id);
  }
  const cabinet = zone
    ? getZoneData(zone).wardrobes.find((current) => current.id === id)
    : null;
  if (!cabinet) return Promise.reject(new Error('衣橱不存在'));
  const next = cabinet.isShared !== true;
  if (!allowWrite(`share:${id}`)) return Promise.resolve(!next);
  return callFamily('toggleShare', { wardrobeId: id, isShared: next })
    .then((data) => {
      if (next) return moveWardrobeToFamily(id);
      return moveWardrobeToPersonal(id, data && data.ownerOpenid);
    })
    .then(() => next);
}

// ---------- 等级成长 ----------
// 记录已提示的最高等级：同一等级只提示一次；等级与累计数始终按个人
function markLevelNotified(level) {
  const data = getZoneData(ZONE_PERSONAL);
  const value = Number(level) || 0;
  if (value <= (Number(data.levelNotified) || 0)) return false;
  data.levelNotified = value;
  persistZone(ZONE_PERSONAL);
  return true;
}

module.exports = {
  init,
  isCloudReady,
  isOnboardingNeeded,
  completeOnboarding,
  isLocalImagePath,
  getState,
  getViewState,
  getActiveZone,
  setActiveZone,
  hasFamily,
  getMembership,
  consumeUnsharedNotices,
  getRecordZone,
  isRecordExists,
  getLookPickerItems,
  canChangeLookScope,
  canDeleteLook,
  isLookCreator,
  callShare,
  getPersonalOverview,
  getFamilyZoneState,
  getAllFavoriteItems,
  setProfile,
  getSortedItems,
  addItem,
  addItems,
  applyItemImages,
  updateItem,
  removeItem,
  toggleFavorite,
  moveItem,
  getCabinet,
  getItem,
  getZoneWardrobes,
  getZoneItems,
  getLooksByItem,
  addCabinet,
  updateCabinet,
  getTransferTarget,
  removeWardrobe,
  canToggleWardrobeShare,
  toggleCabinetShare,
  batchMove,
  batchRemove,
  getSyncStatus,
  retrySync,
  handleNetworkChange,
  runFileCleanup,
  markLevelNotified,
  getFamilyInfo,
  previewFamily,
  syncFamilyMembership,
  refreshFamilyData,
  createFamily,
  joinFamily,
  leaveFamily,
  removeFamilyMember,
  dissolveFamily,
  refreshFamilyInvite,
  toggleFamilyShare,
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
  removeLookItem,
  resolveWardrobeName,
  resolveLookName,
  getWardrobesNeedingCoverResize,
  applyWardrobeCoverResize,
  loadSampleData,
  hasSampleData,
  removeSampleData,
  clearItems,
  clearAll,
  submitFeedback
};
