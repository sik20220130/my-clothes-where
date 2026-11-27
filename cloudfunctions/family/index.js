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

// 个人数据文档：只认未绑定家庭的文档，家庭文档带 familyId 视为共享数据
async function findPersonalData(openid) {
  const res = await db
    .collection(DATA)
    .where({ _openid: openid })
    .orderBy('updatedAt', 'desc')
    .limit(10)
    .get();
  const list = res.data || [];
  return list.find((doc) => !doc.familyId) || null;
}

// 个人文档兜底结构：取消共享/退出迁移时若对方还没有个人文档则新建
function defaultPersonalDoc(openid, now) {
  return {
    _openid: openid,
    items: [],
    wardrobes: [],
    looks: [],
    lookFavorites: [],
    itemFavorites: [],
    members: [],
    profile: { nickname: DEFAULT_NICKNAME, avatar: '', updatedAt: 0 },
    demoLoaded: false,
    deleted: { items: {}, wardrobes: {}, looks: {}, members: {} },
    totalAddedCount: 0,
    levelNotified: 0,
    onboardingDone: false,
    createdAt: now,
    updatedAt: now
  };
}

async function ensurePersonalDoc(openid) {
  const existing = await findPersonalData(openid);
  if (existing) return existing;
  const now = Date.now();
  const data = defaultPersonalDoc(openid, now);
  const res = await db.collection(DATA).add({ data });
  return Object.assign({ _id: res._id }, data);
}

// 按 id 合并记录，updatedAt 较新者覆盖，不产生重复
function upsertRecords(existing, incoming) {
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
  return Array.from(map.values());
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
// 记录比墓碑更新时视为重新保存（如搭配改归属），允许恢复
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
  return Array.from(map.values()).filter((record) => {
    if (Number(record.deletedAt) || 0) return false;
    const at = Number(tombstones && tombstones[record.id]) || 0;
    return !at || (Number(record.updatedAt) || 0) > at;
  });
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

// 家庭数据只包含已共享衣橱；搭配除「个人搭配」外全部返回，允许引用个人单品
function filterForMember(doc) {
  const shared = (doc.wardrobes || []).filter((cabinet) => cabinet.isShared === true);
  const sharedIds = new Set(shared.map((cabinet) => cabinet.id));
  const items = (doc.items || []).filter((item) => sharedIds.has(item.wardrobeId));
  const looks = (doc.looks || []).filter((look) => look && look.scope !== 'personal');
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
  // 双区并存：创建家庭不接管个人文档，个人衣橱原样保留在「我的衣橱」
  const personal = await findPersonalData(openid);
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
  // 家庭数据文档从空开始，个人数据不迁移
  await ensureFamilyData(family);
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

// 退出/被移除时把「个人和家庭都显示」的搭配迁回本人个人文档
async function moveBothLooksToPersonal(family, openid) {
  const familyDoc = await findFamilyData(family.familyId);
  if (!familyDoc) {
    const personal = await findPersonalData(openid);
    return (personal && personal._id) || '';
  }
  const looks = familyDoc.looks || [];
  const both = looks.filter(
    (look) => look && look.scope === 'both' && look.createdBy === openid
  );
  if (!both.length) {
    const personal = await findPersonalData(openid);
    return (personal && personal._id) || '';
  }
  const now = Date.now();
  const personal = await ensurePersonalDoc(openid);
  const migrated = both.map((look) =>
    Object.assign({}, look, { scope: 'personal', updatedAt: now })
  );
  const transaction = await db.startTransaction();
  try {
    await transaction
      .collection(DATA)
      .doc(personal._id)
      .update({
        data: { looks: upsertRecords(personal.looks, migrated), updatedAt: now }
      });
    await transaction
      .collection(DATA)
      .doc(familyDoc._id)
      .update({
        data: {
          looks: looks.filter((look) => both.indexOf(look) < 0),
          updatedAt: now
        }
      });
    await transaction.commit();
  } catch (error) {
    try {
      await transaction.rollback();
    } catch (rollbackError) {
      console.error('[Family] 搭配迁移回滚失败:', rollbackError);
    }
    console.error('[Family] 搭配迁移失败:', error);
    throw error;
  }
  return personal._id;
}

async function leave(openid) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  if (family.ownerOpenid === openid) {
    return fail('OWNER_CANNOT_LEAVE', '管理员需解散家庭后才能退出');
  }
  await moveOwnedWardrobesToPersonal(family, openid, Date.now());
  const dataDocId = await moveBothLooksToPersonal(family, openid);
  const members = (family.members || []).filter((member) => member.openid !== openid);
  await db
    .collection(FAMILIES)
    .doc(family._id)
    .update({ data: { members, updatedAt: Date.now() } });
  return ok({ familyId: family.familyId, dataDocId });
}

async function removeMember(openid, payload) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  if (family.ownerOpenid !== openid) return fail('NO_PERMISSION', '仅管理员可移除成员');
  const target = text(payload && payload.openid, 64);
  if (!target || target === openid) return fail('INVALID_TARGET', '请选择要移除的成员');
  if (!memberOf(family, target)) return fail('NOT_MEMBER', '该成员不在家庭中');
  // 先迁回该成员创建的共享衣橱与「个人和家庭都显示」的搭配，再移除成员
  await moveOwnedWardrobesToPersonal(family, target, Date.now());
  await moveBothLooksToPersonal(family, target);
  const members = (family.members || []).filter((member) => member.openid !== target);
  await db
    .collection(FAMILIES)
    .doc(family._id)
    .update({ data: { members, updatedAt: Date.now() } });
  return ok({ family: publicFamily(family, openid) });
}

// 解散：家庭共享数据整体并入管理员个人文档，随后删除家庭数据文档
async function dissolve(openid) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  if (family.ownerOpenid !== openid) return fail('NO_PERMISSION', '仅管理员可解散家庭');
  const doc = await findFamilyData(family.familyId);
  const personal = await ensurePersonalDoc(openid);
  if (doc) {
    const now = Date.now();
    const wardrobes = upsertRecords(
      personal.wardrobes,
      (doc.wardrobes || []).map((cabinet) =>
        Object.assign({}, cabinet, { isShared: false, updatedAt: now })
      )
    );
    const items = upsertRecords(
      personal.items,
      (doc.items || []).map((item) => Object.assign({}, item, { updatedAt: now }))
    );
    const looks = upsertRecords(
      personal.looks,
      (doc.looks || [])
        .filter((look) => look && look.scope !== 'personal')
        .map((look) =>
          Object.assign({}, look, { scope: 'personal', updatedAt: now })
        )
    );
    const transaction = await db.startTransaction();
    try {
      await transaction
        .collection(DATA)
        .doc(personal._id)
        .update({ data: { wardrobes, items, looks, updatedAt: now } });
      await transaction.collection(DATA).doc(doc._id).remove();
      await transaction.commit();
    } catch (error) {
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error('[Family] 解散回滚失败:', rollbackError);
      }
      console.error('[Family] 解散合并失败:', error);
      return fail('TRANSFER_FAILED', '解散失败，请稍后重试');
    }
  }
  await db.collection(FAMILIES).doc(family._id).remove();
  return ok({ familyId: family.familyId, dataDocId: personal._id });
}

// 共享 / 取消共享：衣橱与单品在个人文档与家庭文档之间原子移交，不产生副本
async function shareWardrobe(family, openid, wardrobeId, now) {
  const personal = await findPersonalData(openid);
  if (!personal) return fail('WARDROBE_NOT_FOUND', '衣橱不存在');
  if (!(personal.wardrobes || []).some((cabinet) => cabinet.id === wardrobeId)) {
    return fail('WARDROBE_NOT_FOUND', '衣橱不存在');
  }
  const familyDoc = await ensureFamilyData(family);
  const transaction = await db.startTransaction();
  try {
    const personalSnap = await transaction.collection(DATA).doc(personal._id).get();
    const personalDoc = personalSnap.data || {};
    const cabinet = (personalDoc.wardrobes || []).find((item) => item.id === wardrobeId);
    if (!cabinet) {
      await transaction.rollback();
      return fail('WARDROBE_NOT_FOUND', '衣橱不存在');
    }
    const familySnap = await transaction.collection(DATA).doc(familyDoc._id).get();
    const familyDocData = familySnap.data || {};
    const movedCabinet = Object.assign({}, cabinet, {
      isShared: true,
      ownerOpenid: openid,
      updatedAt: now
    });
    const movedItems = (personalDoc.items || [])
      .filter((item) => item.wardrobeId === wardrobeId)
      .map((item) => Object.assign({}, item, { updatedAt: now }));
    // 源文档留墓碑：其他设备的旧副本推送或合并时不会把已移交的记录复活
    const sourceDeleted = personalDoc.deleted || {};
    const itemTombstones = Object.assign({}, sourceDeleted.items || {});
    movedItems.forEach((item) => {
      itemTombstones[item.id] = now;
    });
    await transaction
      .collection(DATA)
      .doc(personal._id)
      .update({
        data: {
          wardrobes: (personalDoc.wardrobes || []).filter((item) => item.id !== wardrobeId),
          items: (personalDoc.items || []).filter((item) => item.wardrobeId !== wardrobeId),
          deleted: Object.assign({}, sourceDeleted, {
            wardrobes: Object.assign({}, sourceDeleted.wardrobes || {}, {
              [wardrobeId]: now
            }),
            items: itemTombstones
          }),
          updatedAt: now
        }
      });
    await transaction
      .collection(DATA)
      .doc(familyDoc._id)
      .update({
        data: {
          wardrobes: (familyDocData.wardrobes || [])
            .filter((item) => item.id !== wardrobeId)
            .concat([movedCabinet]),
          items: (familyDocData.items || [])
            .filter((item) => item.wardrobeId !== wardrobeId)
            .concat(movedItems),
          updatedAt: now
        }
      });
    await transaction.commit();
    return ok({ wardrobeId, isShared: true, ownerOpenid: openid });
  } catch (error) {
    try {
      await transaction.rollback();
    } catch (rollbackError) {
      console.error('[Family] 共享回滚失败:', rollbackError);
    }
    console.error('[Family] 共享移交失败:', error);
    return fail('TRANSFER_FAILED', '共享失败，请稍后重试');
  }
}

async function unshareWardrobe(family, openid, wardrobeId, now) {
  const familyDoc = await findFamilyData(family.familyId);
  if (!familyDoc) return fail('NO_DATA', '家庭数据不存在');
  const cabinet = (familyDoc.wardrobes || []).find((item) => item.id === wardrobeId);
  if (!cabinet) return fail('WARDROBE_NOT_FOUND', '衣橱不存在');
  const ownerOpenid = cabinet.ownerOpenid || family.ownerOpenid;
  if (ownerOpenid !== openid && family.ownerOpenid !== openid) {
    return fail('NO_PERMISSION', '无权取消该衣橱共享');
  }
  const personal = await ensurePersonalDoc(ownerOpenid);
  const transaction = await db.startTransaction();
  try {
    const familySnap = await transaction.collection(DATA).doc(familyDoc._id).get();
    const familyDocData = familySnap.data || {};
    const current = (familyDocData.wardrobes || []).find((item) => item.id === wardrobeId);
    if (!current) {
      await transaction.rollback();
      return fail('WARDROBE_NOT_FOUND', '衣橱不存在');
    }
    const personalSnap = await transaction.collection(DATA).doc(personal._id).get();
    const personalDoc = personalSnap.data || {};
    const movedCabinet = Object.assign({}, current, { isShared: false, updatedAt: now });
    const movedItems = (familyDocData.items || [])
      .filter((item) => item.wardrobeId === wardrobeId)
      .map((item) => Object.assign({}, item, { updatedAt: now }));
    await transaction
      .collection(DATA)
      .doc(personal._id)
      .update({
        data: {
          wardrobes: (personalDoc.wardrobes || [])
            .filter((item) => item.id !== wardrobeId)
            .concat([movedCabinet]),
          items: (personalDoc.items || [])
            .filter((item) => item.wardrobeId !== wardrobeId)
            .concat(movedItems),
          updatedAt: now
        }
      });
    // 家庭文档留墓碑，防止其他设备的旧副本把衣橱合并回家庭文档
    const sourceDeleted = familyDocData.deleted || {};
    const itemTombstones = Object.assign({}, sourceDeleted.items || {});
    movedItems.forEach((item) => {
      itemTombstones[item.id] = now;
    });
    await transaction
      .collection(DATA)
      .doc(familyDoc._id)
      .update({
        data: {
          wardrobes: (familyDocData.wardrobes || []).filter((item) => item.id !== wardrobeId),
          items: (familyDocData.items || []).filter((item) => item.wardrobeId !== wardrobeId),
          deleted: Object.assign({}, sourceDeleted, {
            wardrobes: Object.assign({}, sourceDeleted.wardrobes || {}, {
              [wardrobeId]: now
            }),
            items: itemTombstones
          }),
          updatedAt: now
        }
      });
    await transaction.commit();
    return ok({ wardrobeId, isShared: false, ownerOpenid, dataDocId: personal._id });
  } catch (error) {
    try {
      await transaction.rollback();
    } catch (rollbackError) {
      console.error('[Family] 取消共享回滚失败:', rollbackError);
    }
    console.error('[Family] 取消共享移交失败:', error);
    return fail('TRANSFER_FAILED', '取消共享失败，请稍后重试');
  }
}

// 退出/被移除时：该成员创建并共享的衣橱连同单品迁回本人个人文档，家庭文档留墓碑
// 迁移失败时抛错中止退出，避免成员已离开而衣橱变成无主数据
async function moveOwnedWardrobesToPersonal(family, memberOpenid, now) {
  const familyDoc = await findFamilyData(family.familyId);
  if (!familyDoc) return 0;
  const ownedIds = new Set(
    (familyDoc.wardrobes || [])
      .filter((cabinet) => cabinet.ownerOpenid === memberOpenid)
      .map((cabinet) => cabinet.id)
  );
  if (!ownedIds.size) return 0;
  const personal = await ensurePersonalDoc(memberOpenid);
  const transaction = await db.startTransaction();
  try {
    const familySnap = await transaction.collection(DATA).doc(familyDoc._id).get();
    const familyDocData = familySnap.data || {};
    const movedWardrobes = (familyDocData.wardrobes || [])
      .filter((cabinet) => ownedIds.has(cabinet.id))
      .map((cabinet) => Object.assign({}, cabinet, { isShared: false, updatedAt: now }));
    const movedItems = (familyDocData.items || [])
      .filter((item) => ownedIds.has(item.wardrobeId))
      .map((item) => Object.assign({}, item, { updatedAt: now }));
    const personalSnap = await transaction.collection(DATA).doc(personal._id).get();
    const personalDoc = personalSnap.data || {};
    const movedItemIds = new Set(movedItems.map((item) => item.id));
    await transaction
      .collection(DATA)
      .doc(personal._id)
      .update({
        data: {
          wardrobes: (personalDoc.wardrobes || [])
            .filter((cabinet) => !ownedIds.has(cabinet.id))
            .concat(movedWardrobes),
          items: (personalDoc.items || [])
            .filter((item) => !movedItemIds.has(item.id))
            .concat(movedItems),
          updatedAt: now
        }
      });
    // 家庭文档留墓碑，防止其他设备的旧副本把衣橱合并回家庭文档
    const sourceDeleted = familyDocData.deleted || {};
    const itemTombstones = Object.assign({}, sourceDeleted.items || {});
    movedItems.forEach((item) => {
      itemTombstones[item.id] = now;
    });
    const wardrobeTombstones = Object.assign({}, sourceDeleted.wardrobes || {});
    movedWardrobes.forEach((cabinet) => {
      wardrobeTombstones[cabinet.id] = now;
    });
    await transaction
      .collection(DATA)
      .doc(familyDoc._id)
      .update({
        data: {
          wardrobes: (familyDocData.wardrobes || []).filter((cabinet) => !ownedIds.has(cabinet.id)),
          items: (familyDocData.items || []).filter((item) => !movedItemIds.has(item.id)),
          deleted: Object.assign({}, sourceDeleted, {
            wardrobes: wardrobeTombstones,
            items: itemTombstones
          }),
          updatedAt: now
        }
      });
    await transaction.commit();
    return movedWardrobes.length;
  } catch (error) {
    try {
      await transaction.rollback();
    } catch (rollbackError) {
      console.error('[Family] 衣橱迁回个人回滚失败:', rollbackError);
    }
    console.error('[Family] 衣橱迁回个人失败:', error);
    throw error;
  }
}

// 共享开关权限：管理员可操作任意衣橱，普通成员仅能操作自己共享的衣橱
async function toggleShare(openid, payload) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  const wardrobeId = text(payload && payload.wardrobeId, 64);
  if (!wardrobeId) return fail('WARDROBE_NOT_FOUND', '衣橱不存在');
  const isShared = payload && payload.isShared === true;
  const now = Date.now();
  return isShared
    ? shareWardrobe(family, openid, wardrobeId, now)
    : unshareWardrobe(family, openid, wardrobeId, now);
}

async function getFamily(openid) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return ok({ openid, family: null });
  return ok({ openid, family: publicFamily(family, openid) });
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
  const personal = await findPersonalData(openid);
  return ok({
    familyId: family.familyId,
    familyName: family.name,
    role: (self && self.role) || '',
    openid,
    personalDocId: (personal && personal._id) || '',
    // 个人累计录入数取自成员快照，避免共享文档最大值污染个人等级
    ownCount: Number(self && self.totalAddedCount) || 0,
    state: filterForMember(doc)
  });
}

async function pushData(openid, payload) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  const self = memberOf(family, openid);
  const isOwner = (self && self.role === 'owner') || family.ownerOpenid === openid;
  const incoming = (payload && payload.state) || {};
  const doc = await ensureFamilyData(family);
  const now = Date.now();

  const currentWardrobes = doc.wardrobes || [];
  const currentLooks = doc.looks || [];
  const wardrobeMap = new Map(currentWardrobes.map((cabinet) => [cabinet.id, cabinet]));
  const lookMap = new Map(currentLooks.map((look) => [look.id, look]));

  // 删除授权：衣橱仅管理员；搭配仅创建者与管理员；单品全员可删
  const incomingDeleted = incoming.deleted || {};
  const deletedWardrobes = {};
  if (isOwner) {
    Object.assign(deletedWardrobes, incomingDeleted.wardrobes || {});
  }
  const deletedLooks = {};
  Object.keys(incomingDeleted.looks || {}).forEach((id) => {
    const look = lookMap.get(id);
    if (!look) return;
    if (isOwner || (look.createdBy && look.createdBy === openid)) {
      deletedLooks[id] = incomingDeleted.looks[id];
    }
  });
  const tombstones = mergeTombstones(doc.deleted, {
    items: incomingDeleted.items || {},
    wardrobes: deletedWardrobes,
    looks: deletedLooks,
    members: {}
  });

  // 衣橱：家庭视图新建的衣橱直接共享并归创建者所有，既有衣橱归属不可被改写
  const incomingWardrobes = Array.isArray(incoming.wardrobes) ? incoming.wardrobes : [];
  const wardrobes = mergeList(
    currentWardrobes,
    incomingWardrobes
      .filter((cabinet) => cabinet && cabinet.id)
      .map((cabinet) => {
        const old = wardrobeMap.get(cabinet.id);
        if (!old) {
          return Object.assign({}, cabinet, {
            isShared: true,
            ownerOpenid: openid,
            updatedAt: Number(cabinet.updatedAt) || now
          });
        }
        return Object.assign({}, cabinet, {
          // 共享状态只能由 toggleShare 修改，普通推送保持原值
          isShared: old.isShared === true,
          ownerOpenid: old.ownerOpenid || family.ownerOpenid
        });
      }),
    tombstones.wardrobes
  );
  const familyWardrobeIds = new Set(wardrobes.map((cabinet) => cabinet.id));

  // 单品：只接受属于家庭衣橱的记录，全员均可新增、编辑、移动、删除
  const incomingItems = (Array.isArray(incoming.items) ? incoming.items : []).filter(
    (item) => item && item.id && familyWardrobeIds.has(item.wardrobeId)
  );
  const items = mergeList(doc.items, incomingItems, tombstones.items);

  // 搭配：个人搭配不进入家庭文档；非创建者不得修改归属，允许混合引用个人单品
  const incomingLooks = (Array.isArray(incoming.looks) ? incoming.looks : [])
    .filter((look) => look && look.id && look.scope !== 'personal')
    .map((look) => {
      const old = lookMap.get(look.id);
      if (!old) {
        return Object.assign({}, look, {
          scope: look.scope === 'both' ? 'both' : 'family',
          createdBy: look.createdBy || openid
        });
      }
      const next = Object.assign({}, look);
      if (!isOwner && old.createdBy && old.createdBy !== openid) {
        next.scope = old.scope;
      }
      next.createdBy = old.createdBy || next.createdBy || openid;
      if (next.scope !== 'both') next.scope = 'family';
      return next;
    });
  const looks = mergeList(currentLooks, incomingLooks, tombstones.looks);

  const totalAddedCount = Math.max(
    Number(doc.totalAddedCount) || 0,
    Number(incoming.totalAddedCount) || 0
  );

  const next = Object.assign({}, doc, {
    items,
    wardrobes,
    looks,
    deleted: tombstones,
    totalAddedCount,
    updatedAt: now
  });
  delete next._openid;
  delete next._id;

  await db.collection(DATA).doc(doc._id).update({ data: next });

  // 成员累计数按操作者单独记录，不影响他人等级与统计
  const members = (family.members || []).map((member) => {
    if (member.openid !== openid) return member;
    return Object.assign({}, member, {
      totalAddedCount: Math.max(
        Number(member.totalAddedCount) || 0,
        Number(incoming.totalAddedCount) || 0
      )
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

// 成员读取他人上传的图片：存储权限为「仅创建者可读写」时，由云函数校验家庭身份后换取临时链接
// 私有文件的临时链接默认 10 分钟有效，这里延长到 1 小时，减少成员端的重复换取
const IMAGE_URL_MAX_AGE = 60 * 60;
const IMAGE_URL_DEFAULT_AGE = 10 * 60;

async function readImage(openid, payload) {
  const family = await findFamilyByOpenid(openid);
  if (!family) return fail('NOT_IN_FAMILY', '你还没有加入家庭');
  const fileID = text(payload && payload.fileID, 256);
  // 仅允许读取本项目上传目录下的图片，避免被当作任意文件读取通道
  if (!/^cloud:\/\/[\w.-]+\/wardrobe\/[\w.-]+\.(png|jpe?g|webp|gif)$/i.test(fileID)) {
    return fail('INVALID_FILE', '图片地址无效');
  }
  const exchange = (maxAge) =>
    cloud
      .getTempFileURL({ fileList: maxAge ? [{ fileID, maxAge }] : [fileID] })
      .then((res) => (res.fileList && res.fileList[0]) || null)
      .catch(() => null);
  const usable = (file) => !!file && file.status === 0 && !!file.tempFileURL;
  let maxAge = IMAGE_URL_MAX_AGE;
  let file = await exchange(maxAge);
  // 当前 SDK 版本不接受自定义有效期时，退回默认有效期
  if (!usable(file)) {
    maxAge = IMAGE_URL_DEFAULT_AGE;
    file = await exchange(0);
  }
  if (!usable(file)) {
    return fail('FILE_UNAVAILABLE', '图片暂时无法查看');
  }
  return ok({ url: file.tempFileURL, expireAt: Date.now() + maxAge * 1000 });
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
  image: readImage,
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
