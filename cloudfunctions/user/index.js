// ============================================
// 用户身份与白名单云函数（R13）
// users / whitelist / counters 三个集合仅云函数可操作，客户端不直连
// ============================================
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const _ = db.command;
const USERS = 'users';
const WHITELIST = 'whitelist';
const COUNTERS = 'counters';
const COUNTER_DOC = 'userId';
const USER_ID_PREFIX = 'SIK';
// 新用户发号固定 8 位数字；历史账号存在 9 位格式，校验与查询兼容 8~9 位
const USER_ID_LENGTH = 8;
const USER_ID_PATTERN = new RegExp(`^${USER_ID_PREFIX}\\d{8,9}$`);
const NOTE_MAX = 20;

// 管理员用户 ID：仅 SIK05201314 可管理白名单，
// 如需换绑，请在云函数环境变量 ADMIN_USER_ID 中填写目标账号的用户 ID
const ADMIN_USER_ID = String(process.env.ADMIN_USER_ID || 'SIK05201314')
  .trim()
  .toUpperCase();
// 管理员 openid 兜底：仅在明确配置时生效，留空则完全按用户 ID 判定
const ADMIN_OPENIDS = (process.env.ADMIN_OPENIDS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

function ok(data) {
  return { ok: true, data: data || {} };
}

function fail(code, message) {
  return { ok: false, code, message };
}

function text(value, max) {
  return String(value == null ? '' : value)
    .trim()
    .slice(0, max);
}

function isAdminByUserId(userId) {
  return !!ADMIN_USER_ID && userId === ADMIN_USER_ID;
}

function isAdminByOpenid(openid) {
  return !!openid && ADMIN_OPENIDS.indexOf(openid) >= 0;
}

// 用户 ID 统一大写去空格，非法格式直接拒绝，避免静默截断后误报“未找到”
function normalizeUserId(value) {
  return String(value == null ? '' : value)
    .trim()
    .toUpperCase();
}

function invalidUserId(userId) {
  return !!userId && !USER_ID_PATTERN.test(userId);
}

function formatUserId(seq) {
  return USER_ID_PREFIX + String(seq).padStart(USER_ID_LENGTH, '0');
}

// 发号：计数文档用固定 _id 首次写入，add 冲突即代表已初始化，随后原子自增
async function nextSeq() {
  const ref = db.collection(COUNTERS).doc(COUNTER_DOC);
  try {
    await db.collection(COUNTERS).add({ data: { _id: COUNTER_DOC, seq: 1 } });
    return 1;
  } catch (error) {
    // 已初始化，继续自增
  }
  await ref.update({ data: { seq: _.inc(1) } });
  const doc = await ref.get();
  return Number(doc.data && doc.data.seq) || 1;
}

// 用户 ID 幂等：users 文档 _id 固定为 openid，重复调用不会产生第二条
async function ensureUserId(openid) {
  const ref = db.collection(USERS).doc(openid);
  try {
    const res = await ref.get();
    if (res.data && res.data.userId) return res.data.userId;
  } catch (error) {
    // 文档不存在，进入分配流程
  }
  const userId = formatUserId(await nextSeq());
  await ref.set({
    data: { _openid: openid, userId, createdAt: Date.now() }
  });
  // 并发首启可能被其他请求覆盖，以云端最终值为准
  const check = await ref.get();
  return (check.data && check.data.userId) || userId;
}

// 功能全量开放开关：1.1 功能结束内测后置为 true，所有用户均可使用（不再依赖白名单集合）。
// 后续再有新功能需要内测时改回 false，即可恢复「仅白名单用户可体验」的灰度模式
const FEATURE_OPEN_TO_ALL = true;

async function checkAccess(openid) {
  const userId = await ensureUserId(openid);
  const res = await db.collection(WHITELIST).where({ userId }).limit(1).get();
  return ok({
    userId,
    inWhitelist: FEATURE_OPEN_TO_ALL || !!(res.data && res.data.length),
    isAdmin: isAdminByUserId(userId) || isAdminByOpenid(openid)
  });
}

// 管理端权限：按用户 ID 判定，openid 兜底仅在配置了 ADMIN_OPENIDS 时生效
async function hasAdminPermission(openid) {
  const userId = await ensureUserId(openid);
  return isAdminByUserId(userId) || isAdminByOpenid(openid);
}

async function findUser(event) {
  const userId = normalizeUserId(event.userId);
  if (!userId) return fail('NOT_FOUND', '未找到该用户');
  if (invalidUserId(userId)) {
    return fail('INVALID_ID', '用户 ID 格式为 SIK + 8~9 位数字');
  }
  const res = await db.collection(USERS).where({ userId }).limit(1).get();
  if (!res.data || !res.data.length) {
    return fail('NOT_FOUND', '未找到该用户');
  }
  const added = await db.collection(WHITELIST).where({ userId }).limit(1).get();
  return ok({ userId, inWhitelist: !!(added.data && added.data.length) });
}

async function listWhitelist() {
  const res = await db.collection(WHITELIST).orderBy('createdAt', 'desc').limit(100).get();
  return ok({ list: res.data || [] });
}

async function addWhitelist(event, openid) {
  const userId = normalizeUserId(event.userId);
  const note = text(event.note, NOTE_MAX);
  if (!userId) return fail('NOT_FOUND', '未找到该用户');
  if (invalidUserId(userId)) {
    return fail('INVALID_ID', '用户 ID 格式为 SIK + 8~9 位数字');
  }
  const userRes = await db.collection(USERS).where({ userId }).limit(1).get();
  if (!userRes.data || !userRes.data.length) {
    return fail('NOT_FOUND', '未找到该用户');
  }
  const dup = await db.collection(WHITELIST).where({ userId }).limit(1).get();
  if (dup.data && dup.data.length) {
    return fail('DUPLICATE', '该用户已在白名单');
  }
  // 以 userId 作为文档 _id，重复提交按 id 覆盖，天然幂等
  await db.collection(WHITELIST).doc(userId).set({
    data: { userId, note, createdAt: Date.now(), createdBy: openid }
  });
  return ok({ userId, note });
}

async function removeWhitelist(event) {
  const userId = normalizeUserId(event.userId);
  if (!userId) return fail('NOT_FOUND', '未找到该用户');
  if (invalidUserId(userId)) {
    return fail('INVALID_ID', '用户 ID 格式为 SIK + 8~9 位数字');
  }
  const res = await db.collection(WHITELIST).where({ userId }).remove();
  return ok({ removed: (res.stats && res.stats.removed) || 0 });
}

exports.main = async (event) => {
  const wxContext = cloud.getWXContext();
  const openid = wxContext.OPENID;
  if (!openid) {
    return fail('NO_AUTH', '无法获取用户身份');
  }
  const action = event && event.action;
  try {
    if (action === 'ensureUserId') {
      const userId = await ensureUserId(openid);
      return ok({ userId });
    }
    if (action === 'check') {
      return await checkAccess(openid);
    }
    // 以下为管理端能力，非管理员一律拒绝
    if (action === 'find' || action === 'list' || action === 'add' || action === 'remove') {
      if (!(await hasAdminPermission(openid))) {
        return fail('FORBIDDEN', '无权限');
      }
      if (action === 'find') return await findUser(event);
      if (action === 'list') return await listWhitelist();
      if (action === 'add') return await addWhitelist(event, openid);
      return await removeWhitelist(event);
    }
    return fail('UNKNOWN_ACTION', '不支持的操作');
  } catch (error) {
    console.error('[User] 处理失败:', action, error);
    return fail('SERVER_ERROR', '服务暂时不可用，请稍后重试');
  }
};
