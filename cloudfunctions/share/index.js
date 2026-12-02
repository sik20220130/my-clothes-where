// 分享穿搭（R50）：搭配快照只经本函数读写，客户端不直连 share_looks
// prepare：创建者生成（或复用）快照；get：按 sid 单条读取白名单字段；
// cancel：创建者取消；cleanup：定时清理过期快照与图片副本
const cloud = require('wx-server-sdk');
const crypto = require('crypto');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();
const _ = db.command;
const SHARE = 'share_looks';
const DATA = 'wardrobe_data';
const FAMILIES = 'families';
const SNAPSHOT_DIR = 'share-snapshot';
// 快照保留 72 小时
const TTL_MS = 72 * 60 * 60 * 1000;
// 图片副本临时链接有效期（秒）
const IMAGE_URL_MAX_AGE = 60 * 60;
// 单品上限 8 件、图片复制并发 ≤5、清理单次 ≤100 条
const MAX_ITEMS = 8;
const COPY_CONCURRENCY = 5;
const CLEANUP_BATCH = 100;
// 连续失败 3 轮记录日志待人工处理
const MAX_FAIL_COUNT = 3;
// _id 以字母开头，其余为不可枚举随机串，总长 24 位
const SID_PATTERN = /^[A-Za-z][A-Za-z0-9]{23}$/;
const SID_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
// 封面降级链与小程序 utils/look.js 保持一致
const COVER_PRIORITY = ['dress', 'outer', 'top', 'bottom', 'shoes', 'bag', 'accessory'];

function ok(data) {
  return { code: 0, data: data || {} };
}

function fail(code, message) {
  return { code, message };
}

function text(value, max) {
  const raw = String(value == null ? '' : value).trim();
  const chars = Array.from(raw);
  return chars.length > max ? chars.slice(0, max).join('') : raw;
}

function isCloudImage(value) {
  return typeof value === 'string' && value.indexOf('cloud://') === 0;
}

function genShareId() {
  const first = SID_ALPHABET[crypto.randomBytes(1)[0] % 52];
  let rest = '';
  while (rest.length < 23) {
    const bytes = crypto.randomBytes(23);
    for (let i = 0; i < bytes.length && rest.length < 23; i += 1) {
      // 丢弃 ≥248 的字节，避免取模造成字符分布偏差
      if (bytes[i] < 248) rest += SID_ALPHABET[bytes[i] % 62];
    }
  }
  return first + rest;
}

function snapshotFiles(snapshot) {
  const list = [];
  if (isCloudImage(snapshot.coverFileId)) list.push(snapshot.coverFileId);
  (snapshot.items || []).forEach((item) => {
    if (isCloudImage(item.imageFileId)) list.push(item.imageFileId);
  });
  return Array.from(new Set(list));
}

function findRecord(list, id) {
  return (list || []).find((record) => record && record.id === id) || null;
}

// 云函数间不能复用小程序代码，封面降级链在此实现一份
function pickCover(look, rawItems) {
  if (isCloudImage(look.cover)) return look.cover;
  for (let i = 0; i < COVER_PRIORITY.length; i += 1) {
    const matched = rawItems.find((item) => item.category === COVER_PRIORITY[i]);
    if (matched) return matched.image;
  }
  return rawItems.length ? rawItems[0].image : '';
}

// 云存储标识 -> 副本扩展名；无扩展名时按 jpg 处理
function extOf(fileID) {
  const matched = /\.(png|jpe?g|webp|gif)$/i.exec(fileID);
  return matched ? matched[1].toLowerCase() : 'jpg';
}

// 固定并发地执行任务
async function runWithConcurrency(tasks, limit) {
  let index = 0;
  const workers = [];
  for (let i = 0; i < Math.min(limit, tasks.length); i += 1) {
    workers.push(
      (async () => {
        while (index < tasks.length) {
          const current = index;
          index += 1;
          await tasks[current]();
        }
      })()
    );
  }
  await Promise.all(workers);
}

// 删除图片副本；返回是否全部成功
async function deleteFiles(fileList) {
  const list = Array.from(new Set(fileList.filter(isCloudImage)));
  if (!list.length) return true;
  try {
    const res = await cloud.deleteFile({ fileList: list });
    const failed = (res.fileList || []).filter((file) => file.status !== 0);
    if (failed.length) {
      console.error('[Share] 图片副本删除失败:', failed);
      return false;
    }
    return true;
  } catch (error) {
    console.error('[Share] 图片副本删除异常:', error);
    return false;
  }
}

// 复制封面与全部有效单品图为独立副本；任一失败则回滚全部已复制文件并抛出。
// 仍在同步中的本地图片（非 cloud://）不进入快照，对应位置由客户端展示占位
async function copyImages(shareId, coverFileId, items) {
  const sources = [];
  if (isCloudImage(coverFileId)) sources.push(coverFileId);
  items.forEach((item) => {
    if (isCloudImage(item.image)) sources.push(item.image);
  });
  const unique = Array.from(new Set(sources));
  const cloudPaths = unique.map(
    (source, order) => `${SNAPSHOT_DIR}/${shareId}/${order}.${extOf(source)}`
  );
  const copied = new Map();
  let prefix = '';
  let firstError = null;
  const tasks = unique.map((source, order) => async () => {
    const cloudPath = cloudPaths[order];
    try {
      const download = await cloud.downloadFile({ fileID: source });
      const upload = await cloud.uploadFile({ cloudPath, fileContent: download.fileContent });
      copied.set(source, upload.fileID);
      if (!prefix) prefix = upload.fileID.slice(0, upload.fileID.length - cloudPath.length);
    } catch (error) {
      console.error('[Share] 图片副本复制失败:', source, error);
      firstError = firstError || error;
    }
  });
  // 等全部任务结束后再判断，保证回滚时不留仍在上传中的文件
  await runWithConcurrency(tasks, COPY_CONCURRENCY);
  if (firstError) {
    if (prefix) await deleteFiles(cloudPaths.map((path) => prefix + path));
    throw firstError;
  }
  return {
    coverFileId: copied.get(coverFileId) || '',
    items: items.map((item) =>
      Object.assign({}, item, { imageFileId: copied.get(item.image) || '' })
    )
  };
}

// 批量换取临时链接：云存储标识 -> 可访问 URL，失败的项不返回键
async function tempUrls(fileList) {
  const list = Array.from(new Set(fileList.filter(isCloudImage)));
  const map = new Map();
  for (let i = 0; i < list.length; i += 20) {
    const batch = list.slice(i, i + 20);
    try {
      const res = await cloud.getTempFileURL({
        fileList: batch.map((fileID) => ({ fileID, maxAge: IMAGE_URL_MAX_AGE }))
      });
      (res.fileList || []).forEach((file) => {
        if (file && file.status === 0 && file.tempFileURL) {
          map.set(file.fileID, file.tempFileURL);
        }
      });
    } catch (error) {
      console.error('[Share] 换取临时链接失败:', error);
    }
  }
  return map;
}

// share_looks 集合首次使用前自动创建：未手工建集合时生成快照会直接失败
let collectionReady = false;
async function ensureCollection() {
  if (collectionReady) return;
  try {
    await db.createCollection(SHARE);
    console.log('[Share] 已自动创建集合 share_looks');
  } catch (error) {
    // 集合已存在或权限不足时忽略，后续操作会给出真实错误
  }
  collectionReady = true;
}

// 用户可见的数据文档：个人文档 + 所在家庭的共享文档（家庭搭配可引用个人单品）
async function findOwnerDocs(openid) {
  const personal = await db
    .collection(DATA)
    .where({ _openid: openid })
    .limit(20)
    .get();
  const docs = (personal.data || []).filter((doc) => !doc.familyId);
  const family = await db
    .collection(FAMILIES)
    .where({ 'members.openid': openid })
    .limit(1)
    .get();
  const familyDoc = family.data && family.data[0];
  const familyId = familyDoc ? familyDoc.familyId || familyDoc._id : '';
  if (familyId) {
    const shared = await db.collection(DATA).where({ familyId }).limit(1).get();
    if (shared.data && shared.data[0]) docs.push(shared.data[0]);
  }
  return docs;
}

function recordsOf(docs, key) {
  const result = [];
  docs.forEach((doc) => {
    (Array.isArray(doc[key]) ? doc[key] : []).forEach((record) => result.push(record));
  });
  return result;
}

async function findActiveSnapshot(openid, lookId, now) {
  const res = await db
    .collection(SHARE)
    .where({ creatorOpenid: openid, lookId, expireAt: _.gt(now) })
    .limit(1)
    .get();
  return (res.data && res.data[0]) || null;
}

// 返回给发起方的摘要：临时封面链接用于转发卡片
async function brief(snapshot) {
  const urls = await tempUrls([snapshot.coverFileId]);
  return {
    shareId: snapshot._id,
    expireAt: snapshot.expireAt,
    coverUrl: urls.get(snapshot.coverFileId) || ''
  };
}

// 生成快照：校验创建者 → 复用未过期快照 → 复制图片 → 写入记录
async function prepare(openid, event) {
  if (!openid) return fail('NO_AUTH', '请先登录');
  const lookId = text(event.lookId, 64);
  if (!lookId) return fail('INVALID_PARAM', '操作失败，请稍后重试');
  const docs = await findOwnerDocs(openid);
  const look = findRecord(recordsOf(docs, 'looks'), lookId);
  if (!look) return fail('LOOK_NOT_FOUND', '搭配不存在');
  // 服务端二次校验：家庭搭配仅创建者可分享，管理员与普通成员均不可代分享
  if (look.createdBy !== openid) return fail('NOT_CREATOR', '只有搭配创建者可以分享');
  const now = Date.now();
  const existing = await findActiveSnapshot(openid, lookId, now);
  if (existing) return ok(await brief(existing));

  const allItems = recordsOf(docs, 'items');
  const rawItems = (Array.isArray(look.itemIds) ? look.itemIds : [])
    .slice(0, MAX_ITEMS)
    .map((itemId) => {
      const found = findRecord(allItems, itemId);
      if (!found) return null;
      return {
        itemId: found.id,
        name: text(found.name, 20),
        category: text(found.category, 20),
        color: text(found.color, 20),
        seasons: (Array.isArray(found.seasons) ? found.seasons : [])
          .filter((season) => typeof season === 'string' && season)
          .slice(0, 4),
        brand: text(found.brand, 50),
        // 备注、衣橱、喜欢状态与创建者身份不进入快照
        image: isCloudImage(found.image) ? found.image : ''
      };
    })
    .filter(Boolean);
  const coverSource = pickCover(look, rawItems);
  const shareId = genShareId();
  const copied = await copyImages(shareId, coverSource, rawItems);
  // 复制期间若另一请求已为同一搭配生成快照，则回滚本次副本并复用，保证同一搭配只有 1 份
  const concurrent = await findActiveSnapshot(openid, lookId, Date.now());
  if (concurrent) {
    await deleteFiles(snapshotFiles({ coverFileId: copied.coverFileId, items: copied.items }));
    return ok(await brief(concurrent));
  }
  const snapshot = {
    _id: shareId,
    creatorOpenid: openid,
    lookId,
    lookName: text(look.name, 16),
    coverFileId: copied.coverFileId,
    items: copied.items.map((item) => ({
      itemId: item.itemId,
      name: item.name,
      category: item.category,
      color: item.color,
      seasons: item.seasons,
      brand: item.brand,
      imageFileId: item.imageFileId
    })),
    createdAt: now,
    expireAt: now + TTL_MS
  };
  try {
    await db.collection(SHARE).add({ data: snapshot });
  } catch (error) {
    await deleteFiles(snapshotFiles(snapshot));
    throw error;
  }
  return ok(await brief(snapshot));
}

// 按 sid 单条读取：校验格式与有效期 → 搭配仍存在 → 单品仍存在，只返回白名单字段
async function get(event) {
  const sid = text(event.sid, 64);
  // 非法、过期、已取消、搭配已删除统一返回失效，不区分原因
  if (!SID_PATTERN.test(sid)) return fail('NOT_FOUND', '这套搭配已不存在');
  const now = Date.now();
  let snapshot = null;
  try {
    const res = await db.collection(SHARE).doc(sid).get();
    snapshot = res.data || null;
  } catch (error) {
    snapshot = null;
  }
  if (!snapshot || !(snapshot.expireAt > now)) return fail('NOT_FOUND', '这套搭配已不存在');

  const docs = await findOwnerDocs(snapshot.creatorOpenid);
  if (!findRecord(recordsOf(docs, 'looks'), snapshot.lookId)) {
    return fail('NOT_FOUND', '这套搭配已不存在');
  }
  const allItems = recordsOf(docs, 'items');
  const items = (snapshot.items || []).map((item) => {
    // 单品已删除：不返回任何字段与图片
    if (!findRecord(allItems, item.itemId)) return { status: 'missing' };
    return item;
  });
  const urls = await tempUrls(
    [].concat(snapshot.coverFileId || [], items.map((item) => item.imageFileId))
  );
  return ok({
    name: snapshot.lookName || '',
    coverUrl: urls.get(snapshot.coverFileId) || '',
    expireAt: snapshot.expireAt,
    items: items.map((item) =>
      item.status === 'missing'
        ? item
        : {
            status: 'ok',
            name: item.name,
            category: item.category,
            color: item.color,
            seasons: item.seasons,
            brand: item.brand,
            imageUrl: urls.get(item.imageFileId) || ''
          }
    )
  });
}

// 取消分享：只校验「不能取消他人分享」；搭配已删除时仍允许创建者取消自己的快照
async function cancel(openid, event) {
  if (!openid) return fail('NO_AUTH', '请先登录');
  const lookId = text(event.lookId, 64);
  if (!lookId) return fail('INVALID_PARAM', '操作失败，请稍后重试');
  const docs = await findOwnerDocs(openid);
  const look = findRecord(recordsOf(docs, 'looks'), lookId);
  if (look && look.createdBy !== openid) return fail('NOT_CREATOR', '只有搭配创建者可以取消分享');

  const res = await db
    .collection(SHARE)
    .where({ creatorOpenid: openid, lookId })
    .limit(CLEANUP_BATCH)
    .get();
  const list = res.data || [];
  let cancelled = 0;
  for (let i = 0; i < list.length; i += 1) {
    const snapshot = list[i];
    try {
      // 先删记录让已发出的卡片立即失效，副本删除失败仅记日志，不留可访问的半成品
      await db.collection(SHARE).doc(snapshot._id).remove();
      cancelled += 1;
      await deleteFiles(snapshotFiles(snapshot));
    } catch (error) {
      console.error('[Share] 取消分享失败:', snapshot._id, error);
    }
  }
  if (list.length && !cancelled) return fail('SERVER_ERROR', '操作失败，请稍后重试');
  return ok({ cancelled });
}

// 定时清理：先删副本再删记录，任一步失败则保留记录下一轮重试
async function cleanupExpired() {
  const now = Date.now();
  const res = await db
    .collection(SHARE)
    .where({ expireAt: _.lt(now) })
    .limit(CLEANUP_BATCH)
    .get();
  let cleaned = 0;
  let failed = 0;
  const list = res.data || [];
  for (let i = 0; i < list.length; i += 1) {
    const snapshot = list[i];
    try {
      const filesRemoved = await deleteFiles(snapshotFiles(snapshot));
      if (!filesRemoved) throw new Error('图片副本删除失败');
      await db.collection(SHARE).doc(snapshot._id).remove();
      cleaned += 1;
    } catch (error) {
      failed += 1;
      const count = (Number(snapshot.failCount) || 0) + 1;
      console.error('[Share] 过期快照清理失败:', snapshot._id, error);
      if (count >= MAX_FAIL_COUNT) {
        console.error('[Share] 快照连续 3 轮清理失败，需人工处理:', snapshot._id);
      }
      try {
        await db.collection(SHARE).doc(snapshot._id).update({ data: { failCount: _.inc(1) } });
      } catch (updateError) {
        console.error('[Share] 失败计数写入失败:', snapshot._id, updateError);
      }
    }
  }
  return ok({ cleaned, failed });
}

exports.main = async (event) => {
  // 定时触发器：只做过期数据清理，不需要用户身份
  if (event && event.Type === 'Timer') {
    try {
      return await cleanupExpired();
    } catch (error) {
      console.error('[Share] 定时清理失败:', error);
      return fail('SERVER_ERROR', '清理失败');
    }
  }
  const { OPENID } = cloud.getWXContext();
  const action = event && event.action;
  try {
    await ensureCollection();
    if (action === 'prepare') return await prepare(OPENID, event);
    if (action === 'get') return await get(event);
    if (action === 'cancel') return await cancel(OPENID, event);
    return fail('INVALID_ACTION', '操作失败，请稍后重试');
  } catch (error) {
    console.error('[Share] 执行失败:', action, error);
    return fail('SERVER_ERROR', '操作失败，请稍后重试');
  }
};
