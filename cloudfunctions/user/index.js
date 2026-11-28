// ============================================
// 用户身份与白名单云函数（R13）
// users / whitelist / counters 三个集合仅云函数可操作，客户端不直连
// ============================================
const cloud = require('wx-server-sdk');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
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

// 事务内 doc.get 读不到文档会抛错，必须区分「计数文档尚未初始化」与真实故障：
// 只有确认是文档缺失才按 0 处理，否则重抛，避免故障时把 seq 重置回 1 造成重号
function isDocumentMissing(error) {
  const message = String(
    (error && (error.errMsg || error.message || error.errCode)) || ''
  ).toLowerCase();
  return message.indexOf('not exist') >= 0 || message.indexOf('does not exist') >= 0;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 发号重试：首次失败后再重试 3 次，指数退避让并发事务尽快错峰
const SEQ_MAX_RETRIES = 3;

// 发号必须是事务内的「读当前值 → 写下一个值」：
// 原先先 update(inc) 再 get 不是原子操作，两个新用户并发首启会读到同一个 seq，
// 从而为不同 openid 写入相同 userId，后续按 userId 查白名单会命中错误的人。
// 事务提交后 seq 只增不减，写 users 失败会留下空洞，但绝不会重复。
async function nextSeq() {
  // 先用固定 _id 幂等初始化计数文档（已存在时 add 冲突，忽略）：
  // 事务内 get 缺失文档会让事务进入失败态，不能依赖「在事务里发现缺失再创建」
  try {
    await db.collection(COUNTERS).add({ data: { _id: COUNTER_DOC, seq: 0 } });
  } catch (error) {
    // 已初始化
  }
  let lastError = null;
  for (let attempt = 0; attempt <= SEQ_MAX_RETRIES; attempt += 1) {
    if (attempt > 0) await sleep(20 * attempt);
    const transaction = await db.startTransaction();
    try {
      let current = 0;
      try {
        const snap = await transaction.collection(COUNTERS).doc(COUNTER_DOC).get();
        current = Number(snap.data && snap.data.seq) || 0;
      } catch (error) {
        if (!isDocumentMissing(error)) throw error;
        // 计数文档不存在：在同一事务内创建，冲突时由事务整体回滚
        current = 0;
      }
      const seq = current + 1;
      // 写绝对值而非 inc：同一文档的并发写会触发事务冲突并重试，保证一个 seq 只被一个事务取走
      await transaction.collection(COUNTERS).doc(COUNTER_DOC).set({ data: { seq } });
      await transaction.commit();
      return seq;
    } catch (error) {
      lastError = error;
      try {
        await transaction.rollback();
      } catch (rollbackError) {
        console.error('[User] 发号回滚失败:', rollbackError);
      }
    }
  }
  console.error('[User] 发号事务重试后仍失败:', lastError);
  throw lastError || new Error('发号失败');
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
  // seq 已提交，此处写失败只留下号段空洞（可接受），绝不复用已发出的 seq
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
