// ============================================
// 家庭共享云函数
// 客户端不直接读写 families / wardrobe_data，鉴权与过滤全部在服务端完成
// ============================================
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const FAMILIES = 'families';
const DATA = 'wardrobe_data';
const MAX_MEMBERS = 6;
const INVITE_TTL = 24 * 60 * 60 * 1000;
const INVITE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const DEFAULT_NICKNAME = '衣橱主人';
// 墓碑与记录级删除数据保留 30 天，到期由定时触发器物理清理
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// families 集合首次使用前自动创建：未手工建集合时创建家庭会直接失败
let familyCollectionReady = false;
async function ensureFamilyCollection() {
  if (familyCollectionReady) return;
  try {
    await db.createCollection(FAMILIES);
    console.log('[Family] 已自动创建集合 families');
  } catch (error) {
    // 集合已存在或权限不足时忽略，后续操作会给出真实错误
  }
  familyCollectionReady = true;
}

function ok(data) {
  return { code: 0, data: data || {} };
}

function fail(code, message) {
  return { code, message };
}

function text(value, max) {
  return String(value == null ? '' : value)
    .trim()
    .slice(0, max);
}

function genInviteCode() {
  let code = '';
  for (let i = 0; i < 6; i += 1) {
    code += INVITE_CHARS[Math.floor(Math.random() * INVITE_CHARS.length)];
  }
  return code;
}

function genFamilyId() {
  return `fam-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

async function findFamilyByOpenid(openid) {
  const res = await db
    .collection(FAMILIES)
    .where({ 'members.openid': openid })
    .limit(1)
    .get();
  return (res.data && res.data[0]) || null;
}

async function findFamilyData(familyId) {
  const res = await db.collection(DATA).where({ familyId }).limit(1).get();
  return (res.data && res.data[0]) || null;
}

// 个人数据文档：用于退出/解散后让客户端继续写回同一条记录，避免产生重复文档
async function findPersonalData(openid) {
  const res = await db
    .collection(DATA)
    .where({ _openid: openid })
    .orderBy('updatedAt', 'desc')
    .limit(1)
    .get();
  return (res.data && res.data[0]) || null;
}

function memberOf(family, openid) {
  return (family.members || []).find((member) => member.openid === openid) || null;
}

function profileOf(payload) {
  const profile = (payload && payload.profile) || {};
  const nickname = text(profile.nickname, 10) || DEFAULT_NICKNAME;
  const avatar = typeof profile.avatar === 'string' ? profile.avatar : '';
  return { nickname, avatar };
}

// 返回给客户端的家庭信息：邀请码仅管理员可见
function publicFamily(family, openid) {
  const self = memberOf(family, openid) || {};
  const isOwner = self.role === 'owner';
  return {
    familyId: family.familyId || family._id,
    name: family.name,
    role: self.role || '',
    ownerOpenid: family.ownerOpenid,
    maxMembers: MAX_MEMBERS,
    inviteCode: isOwner ? family.inviteCode : '',
    inviteExpireAt: isOwner ? family.inviteExpireAt : 0,
    members: (family.members || []).map((member) => ({
      openid: member.openid,
      role: member.role,
      joinedAt: member.joinedAt,
      totalAddedCount: Number(member.totalAddedCount) || 0,
      nickname: member.nickname || DEFAULT_NICKNAME,
      avatar: member.avatar || '',
      isSelf: member.openid === openid
    }))
  };
}

function mergeTombstones(a, b) {
  const result = {};
  ['items', 'wardrobes', 'looks', 'members'].forEach((key) => {
    result[key] = {};
    const left = (a && a[key]) || {};
    const right = (b && b[key]) || {};
    Object.keys(left).forEach((id) => {
      result[key][id] = Number(left[id]) || 0;
    });
    Object.keys(right).forEach((id) => {
      result[key][id] = Math.max(result[key][id] || 0, Number(right[id]) || 0);
    });
  });
  return result;
}

// 按 id 合并：取 updatedAt 较新；更晚的 deletedAt 作为墓碑并剔除
function mergeList(existing, incoming, tombstones) {
  const map = new Map();
  (existing || []).forEach((record) => {
    if (record && record.id) map.set(record.id, record);
  });
  (incoming || []).forEach((record) => {
    if (!record || !record.id) return;
    const old = map.get(record.id);
    if (!old || (Number(record.updatedAt) || 0) >= (Number(old.updatedAt) || 0)) {
      map.set(record.id, record);
    }
  });
  return Array.from(map.values()).filter(
    (record) => !(Number(record.deletedAt) || 0) && !tombstones[record.id]
  );
}

function emptyState(family) {
  return {
    items: [],
    wardrobes: [],
    looks: [],
    lookFavorites: [],
    members: [],
    profile: { nickname: DEFAULT_NICKNAME, avatar: '', updatedAt: 0 },
    deleted: { items: {}, wardrobes: {}, looks: {}, members: {} },
    demoLoaded: false,
    familyId: family.familyId || family._id,
    familyRole: '',
    familyName: family.name,
    totalAddedCount: 0,
    levelNotified: 0,
    onboardingDone: false,
    updatedAt: 0
  };
}

// 成员端只返回共享衣橱及其单品，以及引用单品全部在共享衣橱内的搭配
function filterForMember(doc) {
  const shared = (doc.wardrobes || []).filter((cabinet) => cabinet.isShared === true);
  const sharedIds = new Set(shared.map((cabinet) => cabinet.id));
  const items = (doc.items || []).filter((item) => sharedIds.has(item.wardrobeId));
  const itemIds = new Set(items.map((item) => item.id));
  const looks = (doc.looks || []).filter((look) => {
    const ids = look.itemIds || [];
    return ids.length > 0 && ids.every((id) => itemIds.has(id));
  });
  return Object.assign({}, doc, { wardrobes: shared, items, looks, members: [] });
}

async function ensureFamilyData(family) {
  const existing = await findFamilyData(family.familyId);
  if (existing) return existing;
  const familyId = family.familyId || family._id;
  const state = emptyState(family);
  const record = Object.assign({}, state, {
    _openid: family.ownerOpenid,
    familyId,
    createdAt: Date.now()
  });
  const res = await db.collection(DATA).add({ data: record });
  return Object.assign({ _id: res._id }, record);
}

async function create(openid, payload) {
  const name = String((payload && payload.name) == null ? '' : payload.name).trim();
  const nameLength = Array.from(name).length;
  if (!nameLength) return fail('INVALID_NAME', '请填写家庭名称');
  if (nameLength > 12) return fail('INVALID_NAME', '家庭名称最多 12 个字');
  const existing = await findFamilyByOpenid(openid);
  if (existing) return fail('ALREADY_IN_FAMILY', '请先退出当前家庭');
  const now = Date.now();
  const familyId = genFamilyId();
  const profile = profileOf(payload);
  // 创建者的个人数据整体绑定为家庭数据，个人累计数沿用原值
  const personalRes = await db
    .collection(DATA)
    .where({ _openid: openid })
    .orderBy('updatedAt', 'desc')
    .limit(1)
    .get();
  const personal = personalRes.data && personalRes.data[0];
  const ownCount = Number(personal && personal.totalAddedCount) || 0;
  const family = {
    familyId,
    name,
    ownerOpenid: openid,
    inviteCode: genInviteCode(),
    inviteExpireAt: now + INVITE_TTL,
    members: [
      {
        openid,
        role: 'owner',
        totalAddedCount: ownCount,
        joinedAt: now,
        nickname: profile.nickname,
        avatar: profile.avatar
      }
    ],
    createdAt: now,
    updatedAt: now
  };
  // _id 由 set 的文档 id 决定，不能出现在 data 内
  await db.collection(FAMILIES).doc(familyId).set({ data: family });
  if (personal) {
    await db
      .collection(DATA)
      .doc(personal._id)
      .update({ data: { familyId, updatedAt: now } });
  } else {
    await db.collection(DATA).add({
      data: Object.assign({}, emptyState({ familyId, name }), {
        _openid: openid,
        familyId,
        createdAt: now
      })
    });
  }
  return ok({ family: publicFamily(Object.assign({ _id: familyId }, family), openid) });
}

async function invite(openid) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  if (family.ownerOpenid !== openid) return fail('NO_PERMISSION', '仅管理员可刷新邀请码');
  if ((family.members || []).length >= MAX_MEMBERS) return fail('FAMILY_FULL', '家庭人数已满');
  const inviteCode = genInviteCode();
  const inviteExpireAt = Date.now() + INVITE_TTL;
  await db
    .collection(FAMILIES)
    .doc(family._id)
    .update({ data: { inviteCode, inviteExpireAt, updatedAt: Date.now() } });
  family.inviteCode = inviteCode;
  family.inviteExpireAt = inviteExpireAt;
  return ok({ invite: { code: inviteCode, expireAt: inviteExpireAt } });
}

async function join(openid, payload) {
  const code = text(payload && payload.code, 12).toUpperCase();
  if (!code) return fail('INVALID_CODE', '邀请码无效');
  const res = await db.collection(FAMILIES).where({ inviteCode: code }).limit(1).get();
  const family = res.data && res.data[0];
  if (!family) return fail('INVALID_CODE', '邀请码无效');
  const current = await findFamilyByOpenid(openid);
  if (current) {
    if (current._id === family._id) return fail('ALREADY_IN_THIS', '你已在该家庭中');
    return fail('ALREADY_IN_OTHER', '请先退出当前家庭');
  }
  if ((family.members || []).length >= MAX_MEMBERS) {
    return fail('FAMILY_FULL', '家庭人数已满');
  }
  if (Number(family.inviteExpireAt) && Date.now() > Number(family.inviteExpireAt)) {
    return fail('EXPIRED', '邀请码已过期');
  }
  const profile = profileOf(payload);
  const member = {
    openid,
    role: 'member',
    totalAddedCount: 0,
    joinedAt: Date.now(),
    nickname: profile.nickname,
    avatar: profile.avatar
  };
  family.members = (family.members || []).concat([member]);
  await db
    .collection(FAMILIES)
    .doc(family._id)
    .update({ data: { members: family.members, updatedAt: Date.now() } });
  await ensureFamilyData(family);
  return ok({ family: publicFamily(family, openid) });
}

async function leave(openid) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  if (family.ownerOpenid === openid) {
    return fail('OWNER_CANNOT_LEAVE', '管理员需解散家庭后才能退出');
  }
  const members = (family.members || []).filter((member) => member.openid !== openid);
  await db
    .collection(FAMILIES)
    .doc(family._id)
    .update({ data: { members, updatedAt: Date.now() } });
  const personal = await findPersonalData(openid);
  return ok({ familyId: family.familyId, dataDocId: (personal && personal._id) || '' });
}

async function removeMember(openid, payload) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  if (family.ownerOpenid !== openid) return fail('NO_PERMISSION', '仅管理员可移除成员');
  const target = text(payload && payload.openid, 64);
  if (!target || target === openid) return fail('INVALID_TARGET', '请选择要移除的成员');
  if (!memberOf(family, target)) return fail('NOT_MEMBER', '该成员不在家庭中');
  const members = (family.members || []).filter((member) => member.openid !== target);
  await db
    .collection(FAMILIES)
    .doc(family._id)
    .update({ data: { members, updatedAt: Date.now() } });
  return ok({ family: publicFamily(family, openid) });
}

async function dissolve(openid) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  if (family.ownerOpenid !== openid) return fail('NO_PERMISSION', '仅管理员可解散家庭');
  const doc = await findFamilyData(family.familyId);
  if (doc) {
    // 家庭数据归管理员个人所有
    await db
      .collection(DATA)
      .doc(doc._id)
      .update({ data: { familyId: '', updatedAt: Date.now() } });
  }
  await db.collection(FAMILIES).doc(family._id).remove();
  return ok({ familyId: family.familyId, dataDocId: (doc && doc._id) || '' });
}

async function toggleShare(openid, payload) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  if (family.ownerOpenid !== openid) return fail('NO_PERMISSION', '仅管理员可设置共享衣橱');
  const wardrobeId = text(payload && payload.wardrobeId, 64);
  const isShared = payload && payload.isShared === true;
  const doc = await findFamilyData(family.familyId);
  if (!doc) return fail('NO_DATA', '家庭数据不存在');
  const wardrobes = (doc.wardrobes || []).map((cabinet) =>
    cabinet.id === wardrobeId
      ? Object.assign({}, cabinet, { isShared, updatedAt: Date.now() })
      : cabinet
  );
  await db
    .collection(DATA)
    .doc(doc._id)
    .update({ data: { wardrobes, updatedAt: Date.now() } });
  return ok({ wardrobeId, isShared });
}

async function getFamily(openid) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return ok({ family: null });
  return ok({ family: publicFamily(family, openid) });
}

// 加入前预览：只回家庭名称与人数，不写入任何数据
async function preview(_openid, payload) {
  const code = text(payload && payload.code, 12).toUpperCase();
  if (!code) return fail('INVALID_CODE', '邀请码无效');
  const res = await db.collection(FAMILIES).where({ inviteCode: code }).limit(1).get();
  const family = res.data && res.data[0];
  if (!family) return fail('INVALID_CODE', '邀请码无效');
  if (Number(family.inviteExpireAt) && Date.now() > Number(family.inviteExpireAt)) {
    return fail('EXPIRED', '邀请码已过期');
  }
  return ok({
    name: family.name,
    memberCount: (family.members || []).length,
    maxMembers: MAX_MEMBERS
  });
}

async function pullData(openid) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  const self = memberOf(family, openid);
  const doc = await ensureFamilyData(family);
  const state = self && self.role === 'member' ? filterForMember(doc) : doc;
  return ok({
    familyId: family.familyId,
    familyName: family.name,
    role: (self && self.role) || '',
    // 个人累计录入数取自成员快照，避免共享文档最大值污染个人等级
    ownCount: Number(self && self.totalAddedCount) || 0,
    state
  });
}

async function pushData(openid, payload) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  const self = memberOf(family, openid);
  const role = (self && self.role) || '';
  const incoming = (payload && payload.state) || {};
  const doc = await ensureFamilyData(family);
  const now = Date.now();

  // 成员不得删除衣橱（衣橱归属与共享范围由管理员统一管理）
  let incomingDeleted = incoming.deleted || {};
  if (role !== 'owner') {
    incomingDeleted = Object.assign({}, incomingDeleted, { wardrobes: {} });
  }
  const tombstones = mergeTombstones(doc.deleted, incomingDeleted);

  let incomingWardrobes = Array.isArray(incoming.wardrobes) ? incoming.wardrobes : [];
  let incomingItems = Array.isArray(incoming.items) ? incoming.items : [];
  let incomingLooks = Array.isArray(incoming.looks) ? incoming.looks : [];

  if (role !== 'owner') {
    // 成员不得改动共享状态，也不得写入未共享衣橱
    const sharedIds = new Set(
      (doc.wardrobes || []).filter((cabinet) => cabinet.isShared === true).map((c) => c.id)
    );
    const sharedMeta = new Map(
      (doc.wardrobes || [])
        .filter((cabinet) => cabinet.isShared === true)
        .map((cabinet) => [cabinet.id, cabinet])
    );
    incomingWardrobes = incomingWardrobes
      .filter((cabinet) => sharedMeta.has(cabinet.id))
      .map((cabinet) =>
        Object.assign({}, cabinet, { isShared: sharedMeta.get(cabinet.id).isShared === true })
      );
    incomingItems = incomingItems.filter((item) => sharedIds.has(item.wardrobeId));
  }

  const wardrobes = mergeList(doc.wardrobes, incomingWardrobes, tombstones.wardrobes);
  const items = mergeList(doc.items, incomingItems, tombstones.items);
  const lookCandidates =
    role === 'owner'
      ? incomingLooks
      : incomingLooks.filter((look) => {
          const ids = look.itemIds || [];
          return (
            ids.length > 0 && ids.every((id) => items.some((item) => item.id === id))
          );
        });
  const looks = mergeList(doc.looks, lookCandidates, tombstones.looks);

  const counts = [doc.totalAddedCount, incoming.totalAddedCount].filter(
    (value) => typeof value === 'number'
  );
  const totalAddedCount = counts.length ? Math.max.apply(null, counts) : 0;
  const profile =
    (Number(incoming.profile && incoming.profile.updatedAt) || 0) >=
    (Number(doc.profile && doc.profile.updatedAt) || 0)
      ? incoming.profile
      : doc.profile;

  const next = Object.assign({}, doc, {
    items,
    wardrobes,
    looks,
    lookFavorites: Array.from(
      new Set((doc.lookFavorites || []).concat(incoming.lookFavorites || []))
    ),
    // 个人资料与累计数由成员快照各自保存，不写入共享文档
    deleted: tombstones,
    totalAddedCount: role === 'owner' ? totalAddedCount : Number(doc.totalAddedCount) || 0,
    levelNotified: Math.max(
      Number(doc.levelNotified) || 0,
      Number(incoming.levelNotified) || 0
    ),
    updatedAt: now
  });
  delete next._openid;
  delete next._id;

  await db.collection(DATA).doc(doc._id).update({ data: next });

  // 成员累计数与资料快照按操作者单独记录
  const members = (family.members || []).map((member) => {
    if (member.openid !== openid) return member;
    const own = Math.max(
      Number(member.totalAddedCount) || 0,
      typeof incoming.totalAddedCount === 'number' ? incoming.totalAddedCount : 0
    );
    return Object.assign({}, member, {
      totalAddedCount: own,
      nickname: (profile && profile.nickname) || member.nickname,
      avatar: (profile && profile.avatar) || member.avatar
    });
  });
  await db
    .collection(FAMILIES)
    .doc(family._id)
    .update({ data: { members, updatedAt: now } });

  return ok({ updatedAt: now });
}

// 定时物理清理：墓碑与记录级已删除数据保留 30 天，到期后从共享文档移除
async function cleanupExpired() {
  const now = Date.now();
  let skip = 0;
  let scanned = 0;
  let cleaned = 0;
  for (;;) {
    const res = await db.collection(DATA).skip(skip).limit(1000).get();
    const docs = res.data || [];
    if (!docs.length) break;
    for (const doc of docs) {
      scanned += 1;
      const tombstones = doc.deleted || {};
      const nextDeleted = {};
      const patch = {};
      let changed = false;
      ['items', 'wardrobes', 'looks', 'members'].forEach((key) => {
        const map = tombstones[key] || {};
        const kept = {};
        Object.keys(map).forEach((id) => {
          const at = Number(map[id]) || 0;
          if (at && now - at >= RETENTION_MS) {
            changed = true;
            return;
          }
          kept[id] = at;
        });
        nextDeleted[key] = kept;
      });
      ['items', 'wardrobes', 'looks', 'members'].forEach((key) => {
        if (!Array.isArray(doc[key])) return;
        const kept = doc[key].filter((record) => {
          const at = Number(record && record.deletedAt) || 0;
          if (at && now - at >= RETENTION_MS) {
            changed = true;
            return false;
          }
          return true;
        });
        if (kept.length !== doc[key].length) patch[key] = kept;
      });
      if (changed) {
        patch.deleted = nextDeleted;
        await db.collection(DATA).doc(doc._id).update({ data: patch });
        cleaned += 1;
      }
    }
    skip += docs.length;
    if (docs.length < 1000) break;
  }
  return ok({ scanned, cleaned });
}

const ACTIONS = {
  create,
  invite,
  join,
  leave,
  removeMember,
  dissolve,
  toggleShare,
  getFamily,
  preview,
  pullData,
  pushData
};

exports.main = async (event) => {
  // 定时触发器：只做到期数据物理清理，不需要用户身份
  if (event && event.Type === 'Timer') {
    try {
      return await cleanupExpired();
    } catch (error) {
      console.error('[Family] 定时清理失败:', error);
      return fail('SERVER_ERROR', '清理失败');
    }
  }
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return fail('NO_AUTH', '请先登录');
  // 家庭相关操作前确保集合存在，避免集合缺失时统一报“操作失败”
  await ensureFamilyCollection();
  const action = event && event.action;
  const handler = ACTIONS[action];
  if (!handler) return fail('UNKNOWN_ACTION', '不支持的操作');
  try {
    return await handler(OPENID, event || {});
  } catch (error) {
    console.error('[Family] 操作失败:', action, error);
    return fail('SERVER_ERROR', '操作失败，请稍后重试');
  }
};
