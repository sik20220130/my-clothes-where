// ============================================
// 意见反馈提交云函数
// 职责：服务端校验 + 联系方式 AES-256-GCM 加密 + 写入 feedback 集合
// 密钥来源：云函数环境变量 FEEDBACK_AES_KEY（64 位 hex，即 32 字节）
// 集合权限：仅创建者可读写（云函数写入时显式写 _openid）
// ============================================

const cloud = require('wx-server-sdk');
const crypto = require('crypto');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const COLLECTION = 'feedback';
const USERS = 'users';
const PAGE_SIZE = 20;

const TYPE_VALUES = ['suggestion', 'bug', 'other'];
const CONTENT_MIN = 10;
const CONTENT_MAX = 300;
const CONTACT_MAX = 50;
const VERSION_MAX = 32;
const KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

// 管理员判定与 R13 一致：用户 ID 为准，openid 仅在显式配置 ADMIN_OPENIDS 时兜底
const ADMIN_USER_ID = String(process.env.ADMIN_USER_ID || 'SIK05201314')
  .trim()
  .toUpperCase();
const ADMIN_OPENIDS = (process.env.ADMIN_OPENIDS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);

function fail(code, message) {
  return { code, message, data: null };
}

// 按 Unicode 码点计数，与客户端 Array.from 口径保持一致
function countChars(value) {
  return Array.from(String(value == null ? '' : value)).length;
}

// 统一裁剪文本：非字符串按空串处理，去掉首尾空格，按码点限制最大长度
function normalizeText(value, max) {
  if (typeof value !== 'string') return '';
  return Array.from(value.trim()).slice(0, max).join('');
}

// AES-256-GCM 加密，输出 v1:<iv>:<tag>:<密文>（均为 hex）
function encryptText(text, keyHex) {
  const key = Buffer.from(keyHex, 'hex');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('hex'), tag.toString('hex'), encrypted.toString('hex')].join(':');
}

// 管理员权限：users 文档 _id 固定为 openid，直接按 _id 读取用户 ID 判定
async function hasAdminPermission(openid) {
  if (openid && ADMIN_OPENIDS.indexOf(openid) >= 0) return true;
  try {
    const res = await db.collection(USERS).doc(openid).get();
    const user = res && res.data;
    const userId = user && user.userId ? String(user.userId).trim().toUpperCase() : '';
    return !!userId && userId === ADMIN_USER_ID;
  } catch (error) {
    console.error('[Feedback] 管理员校验失败:', error);
    return false;
  }
}

// 联系方式解密：密钥缺失或密文损坏返回空串，不阻断整条数据展示
function decryptContact(value, keyHex) {
  if (!value || typeof value !== 'string') return '';
  if (!KEY_PATTERN.test(keyHex)) return '';
  const parts = value.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') return '';
  try {
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      Buffer.from(keyHex, 'hex'),
      Buffer.from(parts[1], 'hex')
    );
    decipher.setAuthTag(Buffer.from(parts[2], 'hex'));
    const decrypted = Buffer.concat([
      decipher.update(Buffer.from(parts[3], 'hex')),
      decipher.final()
    ]);
    return decrypted.toString('utf8');
  } catch (error) {
    console.error('[Feedback] 联系方式解密失败:', error);
    return '';
  }
}

// 统一输出结构：不返回提交人身份，截图换成临时链接
async function decorate(rows) {
  const keyHex = process.env.FEEDBACK_AES_KEY || '';
  const fileIds = [];
  rows.forEach((row) => {
    if (typeof row.image === 'string' && row.image.indexOf('cloud://') === 0) {
      fileIds.push(row.image);
    }
  });
  const urlMap = {};
  if (fileIds.length) {
    try {
      const res = await cloud.getTempFileURL({ fileList: Array.from(new Set(fileIds)) });
      (res.fileList || []).forEach((file) => {
        if (file && file.tempFileURL) urlMap[file.fileID] = file.tempFileURL;
      });
    } catch (error) {
      console.error('[Feedback] 截图临时链接获取失败:', error);
    }
  }
  return rows.map((row) => {
    const system = row.systemInfo && typeof row.systemInfo === 'object' ? row.systemInfo : {};
    // 兼容历史明文联系方式；当前写入均为 v1 密文
    const legacyContact =
      typeof row.contact === 'string' && row.contact.indexOf('v1:') !== 0 ? row.contact : '';
    return {
      id: row._id,
      type: TYPE_VALUES.indexOf(row.type) >= 0 ? row.type : 'other',
      content: typeof row.content === 'string' ? row.content : '',
      contact: decryptContact(row.contactEnc, keyHex) || legacyContact,
      image: urlMap[row.image] || '',
      createdAt: Number(row.createdAt) || 0,
      appVersion: typeof row.appVersion === 'string' ? row.appVersion : '',
      systemInfo: {
        model: typeof system.model === 'string' ? system.model : '',
        system: typeof system.system === 'string' ? system.system : '',
        SDKVersion: typeof system.SDKVersion === 'string' ? system.SDKVersion : ''
      }
    };
  });
}

// 管理员只读列表：createdAt 倒序分页，可按 type 等值筛选
async function listFeedback(event) {
  const type = TYPE_VALUES.indexOf(event.type) >= 0 ? event.type : '';
  const offset = Math.max(0, Number(event.offset) || 0);
  let query = db.collection(COLLECTION);
  if (type) query = query.where({ type });
  const res = await query
    .orderBy('createdAt', 'desc')
    .skip(offset)
    .limit(PAGE_SIZE + 1)
    .get();
  const rows = res.data || [];
  const list = await decorate(rows.slice(0, PAGE_SIZE));
  return { code: 0, message: 'ok', data: { list, hasMore: rows.length > PAGE_SIZE } };
}

// 管理员只读详情：记录已被删除时返回 4043，由前端提示并刷新
async function detailFeedback(event) {
  const id = typeof event.id === 'string' ? event.id : '';
  if (!id) return fail(400, '参数不合法');
  let doc = null;
  try {
    const res = await db.collection(COLLECTION).doc(id).get();
    doc = res && res.data;
  } catch (error) {
    doc = null;
  }
  if (!doc) return fail(4043, '该反馈已不存在');
  const list = await decorate([doc]);
  return { code: 0, message: 'ok', data: { item: list[0] } };
}

exports.main = async (event) => {
  const wxContext = cloud.getWXContext();
  const openid = wxContext.OPENID;
  if (!openid) {
    return fail(401, '身份校验失败');
  }

  // 管理端只读查询：每次请求都二次校验管理员身份，非管理员不返回任何数据
  const action = event && event.action;
  if (action === 'list' || action === 'detail') {
    if (!(await hasAdminPermission(openid))) {
      return fail(403, '无权限');
    }
    return action === 'list' ? await listFeedback(event) : await detailFeedback(event);
  }

  const type = TYPE_VALUES.indexOf(event.type) >= 0 ? event.type : '';
  if (!type) {
    return fail(400, '反馈类型不合法');
  }

  const content = normalizeText(event.content, CONTENT_MAX + 1);
  const contentLength = countChars(content);
  if (contentLength < CONTENT_MIN || contentLength > CONTENT_MAX) {
    return fail(400, '反馈内容长度需在 10-300 字');
  }

  const contact = normalizeText(event.contact, CONTACT_MAX + 1);
  if (countChars(contact) > CONTACT_MAX) {
    return fail(400, '联系方式过长');
  }

  const image =
    typeof event.image === 'string' && event.image.indexOf('cloud://') === 0
      ? event.image.slice(0, 512)
      : '';
  const appVersion = normalizeText(event.appVersion, VERSION_MAX);
  const rawSystem = event.systemInfo && typeof event.systemInfo === 'object' ? event.systemInfo : {};
  const systemInfo = {
    model: normalizeText(rawSystem.model, 64),
    system: normalizeText(rawSystem.system, 64),
    SDKVersion: normalizeText(rawSystem.SDKVersion, 32)
  };

  // 联系方式属于个人信息：有值时必须加密，密钥缺失则拒绝写入，避免明文落库
  let contactEnc = '';
  if (contact) {
    const keyHex = process.env.FEEDBACK_AES_KEY || '';
    if (!KEY_PATTERN.test(keyHex)) {
      console.error('[Feedback] FEEDBACK_AES_KEY 未配置或不是 64 位 hex，拒绝写入');
      return fail(500, '服务暂未配置，请稍后再试');
    }
    contactEnc = encryptText(contact, keyHex);
  }

  const requestId =
    typeof event.requestId === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(event.requestId)
      ? event.requestId
      : '';

  // 内容指纹：同一用户 60 秒内提交相同内容视为重复点击，直接幂等返回
  const contentHash = crypto
    .createHash('sha256')
    .update(`${type}|${content}|${contact}`)
    .digest('hex');
  const DEDUP_WINDOW_MS = 60 * 1000;
  try {
    const recent = await db
      .collection(COLLECTION)
      .where({ _openid: openid, contentHash })
      .orderBy('createdAt', 'desc')
      .limit(1)
      .get();
    const hit = recent.data && recent.data[0];
    if (hit && Date.now() - Number(hit.createdAt) < DEDUP_WINDOW_MS) {
      return { code: 0, message: 'ok', data: { id: hit._id, duplicated: true } };
    }
  } catch (error) {
    // 去重检查失败不阻断正常提交
    console.error('[Feedback] 重复提交检查失败，继续写入:', error);
  }

  const data = {
    // 云函数写入不会自动注入 _openid，此处显式写入以配合「仅创建者可读写」权限
    _openid: openid,
    type,
    content,
    contentHash,
    contactEnc,
    hasContact: !!contact,
    image,
    appVersion,
    systemInfo,
    createdAt: Date.now(),
    source: 'miniprogram'
  };
  if (requestId) {
    data._id = requestId;
  }

  try {
    const res = await db.collection(COLLECTION).add({ data });
    return { code: 0, message: 'ok', data: { id: res._id || requestId } };
  } catch (error) {
    // 同一 requestId 重复提交视为成功，保证幂等
    if (requestId && /duplicate|exist/i.test(String(error && error.errMsg))) {
      return { code: 0, message: 'ok', data: { id: requestId } };
    }
    console.error('[Feedback] 写入失败:', error);
    return fail(500, '提交失败，请稍后重试');
  }
};
