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

const TYPE_VALUES = ['suggestion', 'bug', 'other'];
const CONTENT_MIN = 10;
const CONTENT_MAX = 300;
const CONTACT_MAX = 50;
const VERSION_MAX = 32;
const KEY_PATTERN = /^[0-9a-fA-F]{64}$/;

function fail(code, message) {
  return { code, message, data: null };
}

// 统一裁剪文本：非字符串按空串处理，去掉首尾空格，限制最大长度
function normalizeText(value, max) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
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

exports.main = async (event) => {
  const wxContext = cloud.getWXContext();
  const openid = wxContext.OPENID;
  if (!openid) {
    return fail(401, '身份校验失败');
  }

  const type = TYPE_VALUES.indexOf(event.type) >= 0 ? event.type : '';
  if (!type) {
    return fail(400, '反馈类型不合法');
  }

  const content = normalizeText(event.content, CONTENT_MAX + 1);
  if (content.length < CONTENT_MIN || content.length > CONTENT_MAX) {
    return fail(400, '反馈内容长度需在 10-300 字');
  }

  const contact = normalizeText(event.contact, CONTACT_MAX + 1);
  if (contact.length > CONTACT_MAX) {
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
