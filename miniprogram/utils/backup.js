// R64 导出数据：把个人数据打包为 .mwbak（zip：manifest.json + data.json + images/<md5>.jpg）
// 只读取个人区数据，不修改云端；图片与校验和统一使用 MD5，全部本地打包
const store = require('./store');

const FORMAT_VERSION = 1;
const CONCURRENCY = 5;
// 单张图片超过 5MB 不参与导出
const IMAGE_MAX_BYTES = 5 * 1024 * 1024;
// 体积预估：按上传压缩目标 800KB/张 估算，超过 90MB 走「仅导出文字」策略
const ESTIMATE_PER_IMAGE = 800 * 1024;
const SIZE_LIMIT = 90 * 1024 * 1024;
const BACKUP_PREFIX = '魔法衣橱数据-';
// 实际文件路径使用 ASCII，避免部分安卓机分享时无法识别中文路径；聊天中仍显示中文文件名
const FILE_PREFIX = 'magic-wardrobe-';
const TEMP_DATA_PREFIX = 'backup-data-';

let lastBackupPath = '';

// ---------- 通用工具 ----------

function pad2(value) {
  return value < 10 ? `0${value}` : `${value}`;
}

function formatStamp(date) {
  return (
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}`
  );
}

// UTF-8 编码：备份内容是中文 JSON，不能按单字节写入
function utf8Bytes(text) {
  const value = String(text);
  const bytes = [];
  for (let index = 0; index < value.length; index += 1) {
    let code = value.charCodeAt(index);
    // 代理对合并为一个码点，避免 emoji 等字符被写成非法字节
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        index += 1;
      }
    }
    if (code < 0x80) {
      bytes.push(code);
    } else if (code < 0x800) {
      bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f)
      );
    }
  }
  return new Uint8Array(bytes);
}

// 基础库返回的 ArrayBuffer 与 JS 全局可能不是同一实例，不能用 instanceof 判断
function toArrayBuffer(bytes) {
  if (!bytes) return new ArrayBuffer(0);
  if (bytes.buffer) {
    const offset = bytes.byteOffset || 0;
    return bytes.buffer.slice(offset, offset + bytes.byteLength);
  }
  return bytes;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let value = n;
    for (let k = 0; k < 8; k += 1) {
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[n] = value >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let value = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    value = CRC_TABLE[(value ^ bytes[index]) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  return {
    time:
      ((date.getHours() & 0x1f) << 11) |
      ((date.getMinutes() & 0x3f) << 5) |
      (Math.floor(date.getSeconds() / 2) & 0x1f),
    date:
      (((Math.max(1980, date.getFullYear()) - 1980) & 0x7f) << 9) |
      (((date.getMonth() + 1) & 0x0f) << 5) |
      (date.getDate() & 0x1f)
  };
}

// ---------- ZIP 写入（store 方式，不压缩） ----------

function makeLocalHeader(nameBytes, crc, size, stamp) {
  const buffer = new ArrayBuffer(30 + nameBytes.length);
  const view = new DataView(buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, stamp.time, true);
  view.setUint16(12, stamp.date, true);
  view.setUint32(14, crc, true);
  view.setUint32(18, size, true);
  view.setUint32(22, size, true);
  view.setUint16(26, nameBytes.length, true);
  view.setUint16(28, 0, true);
  new Uint8Array(buffer, 30).set(nameBytes);
  return new Uint8Array(buffer);
}

function makeCentralHeader(entry, stamp) {
  const buffer = new ArrayBuffer(46 + entry.nameBytes.length);
  const view = new DataView(buffer);
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, 20, true);
  view.setUint16(6, 20, true);
  view.setUint16(8, 0, true);
  view.setUint16(10, 0, true);
  view.setUint16(12, stamp.time, true);
  view.setUint16(14, stamp.date, true);
  view.setUint32(16, entry.crc, true);
  view.setUint32(20, entry.size, true);
  view.setUint32(24, entry.size, true);
  view.setUint16(28, entry.nameBytes.length, true);
  view.setUint16(30, 0, true);
  view.setUint16(32, 0, true);
  view.setUint16(34, 0, true);
  view.setUint16(36, 0, true);
  view.setUint32(38, 0, true);
  view.setUint32(42, entry.offset, true);
  new Uint8Array(buffer, 46).set(entry.nameBytes);
  return new Uint8Array(buffer);
}

function makeEndOfCentral(entryCount, centralSize, centralOffset) {
  const buffer = new ArrayBuffer(22);
  const view = new DataView(buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(4, 0, true);
  view.setUint16(6, 0, true);
  view.setUint16(8, entryCount, true);
  view.setUint16(10, entryCount, true);
  view.setUint32(12, centralSize, true);
  view.setUint32(16, centralOffset, true);
  view.setUint16(20, 0, true);
  return new Uint8Array(buffer);
}

function openZip(filePath) {
  const fs = wx.getFileSystemManager();
  let fd = null;
  let offset = 0;
  let stamp = null;
  const entries = [];

  // 真机 fs.write 可能只写入部分字节，按 bytesWritten 续写直到完整
  const write = (bytes) => {
    const buffer = toArrayBuffer(bytes);
    const total = buffer.byteLength;
    let written = 0;
    const step = () =>
      new Promise((resolve, reject) => {
        if (written >= total) {
          offset += total;
          resolve();
          return;
        }
        fs.write({
          fd,
          data: written ? buffer.slice(written) : buffer,
          position: offset + written,
          success: (res) => {
            const count =
              res && typeof res.bytesWritten === 'number'
                ? res.bytesWritten
                : total - written;
            if (count <= 0) {
              reject(new Error('文件写入失败'));
              return;
            }
            written += count;
            step().then(resolve, reject);
          },
          fail: reject
        });
      });
    return step();
  };

  return new Promise((resolve, reject) => {
    fs.open({
      filePath,
      flag: 'w+',
      success: (res) => {
        fd = res.fd;
        resolve();
      },
      fail: reject
    });
  }).then(() => ({
    add(name, bytes, date) {
      const nameBytes = utf8Bytes(name);
      const entryStamp = stamp || dosDateTime(date || new Date());
      stamp = entryStamp;
      const data = toArrayBuffer(bytes);
      const entry = {
        nameBytes,
        crc: crc32(new Uint8Array(data)),
        size: data.byteLength,
        offset,
        stamp: entryStamp
      };
      return write(makeLocalHeader(nameBytes, entry.crc, entry.size, entryStamp))
        .then(() => write(data))
        .then(() => {
          entries.push(entry);
        });
    },
    finish() {
      const finalStamp = stamp || dosDateTime(new Date());
      const centralOffset = offset;
      const chain = entries.reduce(
        (task, entry) =>
          task.then(() => write(makeCentralHeader(entry, entry.stamp || finalStamp))),
        Promise.resolve()
      );
      return chain.then(() => {
        const centralSize = offset - centralOffset;
        return write(makeEndOfCentral(entries.length, centralSize, centralOffset));
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        if (fd == null) {
          resolve();
          return;
        }
        const current = fd;
        fd = null;
        fs.close({ fd: current, success: resolve, fail: reject });
      });
    }
  }));
}

// ---------- 文件读取 ----------

function writeTextFile(filePath, text) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().writeFile({
      filePath,
      data: text,
      encoding: 'utf8',
      success: resolve,
      fail: reject
    });
  });
}

function readFileBuffer(filePath) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager().readFile({
      filePath,
      success: (res) => resolve(res.data),
      fail: reject
    });
  });
}

function unlink(filePath) {
  try {
    wx.getFileSystemManager().unlink({ filePath, fail: () => {} });
  } catch (error) {
    // 文件不存在时忽略
  }
}

// 图片大小与内容哈希一次取回；单张超过 5MB 视为不可导出
function inspectFile(filePath) {
  return new Promise((resolve) => {
    wx.getFileSystemManager().getFileInfo({
      filePath,
      digestAlgorithm: 'md5',
      success: (res) =>
        resolve({
          digest: res.digest || '',
          size: Number(res.size) || 0
        }),
      fail: () => resolve(null)
    });
  });
}

// 云文件下载失败重试 1 次，仍失败返回空表示缺失
function downloadCloud(fileID, retried) {
  return new Promise((resolve) => {
    wx.cloud.downloadFile({
      fileID,
      success: (res) => resolve(res.tempFilePath || ''),
      fail: () => {
        if (retried) {
          resolve('');
          return;
        }
        resolve(downloadCloud(fileID, true));
      }
    });
  });
}

// 云文件先下载为临时路径；包内默认图不进入备份
function resolveLocalImage(src) {
  const value = String(src || '');
  if (!value || value.indexOf('/assets/') === 0) return Promise.resolve('');
  if (value.indexOf('cloud://') === 0) return downloadCloud(value, false);
  return Promise.resolve(value);
}

// 清理上次生成的文件，避免占用本地用户文件配额
function cleanupLastFile() {
  if (!lastBackupPath) return;
  const path = lastBackupPath;
  lastBackupPath = '';
  unlink(path);
}

// 清理历史遗留的备份临时文件（只匹配本功能自己的文件名）
// 只删除 10 分钟前的文件，避免误删微信仍在上传的最近一次分享
function cleanStaleFiles() {
  const fs = wx.getFileSystemManager();
  const now = Date.now();
  fs.readdir({
    dirPath: wx.env.USER_DATA_PATH,
    success: (res) => {
      (res.files || []).forEach((name) => {
        if (
          name.indexOf(BACKUP_PREFIX) !== 0 &&
          name.indexOf(FILE_PREFIX) !== 0 &&
          name.indexOf(TEMP_DATA_PREFIX) !== 0
        ) {
          return;
        }
        const filePath = `${wx.env.USER_DATA_PATH}/${name}`;
        fs.stat({
          path: filePath,
          success: (stat) => {
            const mtime = Number(stat && stat.mtime) * 1000;
            // 仅删除能确认已超过 10 分钟的文件，避免误删刚生成或仍在上传的文件
            if (mtime && now - mtime > 10 * 60 * 1000) {
              unlink(filePath);
            }
          },
          fail: () => {}
        });
      });
    },
    fail: () => {}
  });
}

// ---------- 数据整理 ----------

// 个人区数据剔除回收站记录（deletedAt > 0），家庭数据不进入导出
function prepareSource() {
  const raw = store.getPersonalBackupSource();
  const alive = (record) =>
    !!record && record.id && !(Number(record.deletedAt) > 0);
  return {
    wardrobes: (raw.wardrobes || []).filter(alive),
    items: (raw.items || []).filter(alive),
    looks: (raw.looks || []).filter(alive),
    itemFavorites: raw.itemFavorites || [],
    lookFavorites: raw.lookFavorites || []
  };
}

function isUsableImage(src) {
  return typeof src === 'string' && !!src && src.indexOf('/assets/') !== 0;
}

function collectImageSources(source) {
  const list = [];
  source.wardrobes.forEach((cabinet) => list.push(cabinet.cover));
  source.items.forEach((item) => list.push(item.image));
  source.looks.forEach((look) => list.push(look.cover));
  return Array.from(new Set(list.filter(isUsableImage)));
}

function buildLikes(source, itemIds, lookIds) {
  const likes = [];
  source.itemFavorites.forEach((id) => {
    if (itemIds.has(id)) likes.push({ targetType: 'item', targetId: id });
  });
  source.lookFavorites.forEach((id) => {
    if (lookIds.has(id)) likes.push({ targetType: 'look', targetId: id });
  });
  return likes;
}

// 导出原始记录全部字段；图片字段替换为哈希，其余字段原样保留
function buildRecord(record, imageKey, resolved) {
  const copy = Object.assign({}, record);
  copy._id = copy._id || copy.id;
  if (imageKey) {
    const entry = resolved.get(record[imageKey]);
    copy[imageKey] = entry ? entry.hash : '';
  }
  return copy;
}

function buildData(source, resolved) {
  const itemFav = new Set(source.itemFavorites);
  const lookFav = new Set(source.lookFavorites);
  const wardrobes = source.wardrobes.map((cabinet) =>
    buildRecord(cabinet, 'cover', resolved)
  );
  const items = source.items.map((item) => {
    const copy = buildRecord(item, 'image', resolved);
    // 喜欢状态以个人喜欢集合为准，避免历史字段残留
    copy.favorite = itemFav.has(item.id);
    // R64 A11：createdAt 必须存在；小程序单品用加入日期兜底
    if (!copy.createdAt) copy.createdAt = copy.addedAt || '';
    return copy;
  });
  const looks = source.looks.map((look) => {
    const copy = buildRecord(look, 'cover', resolved);
    copy.favorite = lookFav.has(look.id);
    return copy;
  });
  const itemIds = new Set(items.map((item) => item.id));
  const lookIds = new Set(looks.map((look) => look.id));
  const likes = buildLikes(source, itemIds, lookIds);
  const images = {};
  resolved.forEach((entry) => {
    images[entry.hash] = `${entry.hash}.jpg`;
  });
  return {
    wardrobes,
    items,
    looks,
    likes,
    // 单人展示类设置：小程序暂无需要迁移的键（新手引导完成标记按 R64 不导出）
    settings: {},
    images
  };
}

function getMiniProgramVersion() {
  try {
    const info = wx.getAccountInfoSync && wx.getAccountInfoSync();
    return (info && info.miniProgram && info.miniProgram.version) || 'dev';
  } catch (error) {
    return 'dev';
  }
}

function cancelledError() {
  const error = new Error('cancelled');
  error.code = 'CANCELLED';
  return error;
}

// ---------- 图片哈希（并发 5，失败重试 1 次） ----------

function hashSources(sources, options) {
  const unique = Array.from(new Set(sources));
  const resolved = new Map();
  let cursor = 0;
  let done = 0;
  const isCancelled = (options && options.isCancelled) || (() => false);
  const onProgress = options && options.onProgress;

  const worker = () => {
    if (isCancelled()) return Promise.reject(cancelledError());
    if (cursor >= unique.length) return Promise.resolve();
    const src = unique[cursor];
    cursor += 1;
    return resolveLocalImage(src)
      .then((localPath) => {
        if (isCancelled()) throw cancelledError();
        if (!localPath) return null;
        return inspectFile(localPath).then((info) => {
          if (!info || !info.digest) return null;
          if (info.size > IMAGE_MAX_BYTES) return null;
          return { hash: info.digest, path: localPath };
        });
      })
      .then((entry) => {
        if (entry) resolved.set(src, entry);
        done += 1;
        if (onProgress) onProgress(done, unique.length);
        return worker();
      });
  };

  const workers = [];
  for (let index = 0; index < CONCURRENCY; index += 1) {
    workers.push(worker());
  }
  return Promise.all(workers).then(() => resolved);
}

// ---------- 打包 ----------

function writePackage(data, options) {
  const exportedAt = options.exportedAt;
  const fileName = options.fileName;
  const zipPath = options.zipPath;
  const dataPath = options.dataPath;
  const resolved = options.resolved || new Map();
  const isCancelled = options.isCancelled || (() => false);
  const dataText = JSON.stringify(data);

  return writeTextFile(dataPath, dataText)
    .then(() => inspectFile(dataPath))
    .then((info) => {
      if (!info || !info.digest) throw new Error('校验和计算失败');
      return readFileBuffer(dataPath).then((dataBuffer) => {
        unlink(dataPath);
        if (isCancelled()) throw cancelledError();
        const manifest = {
          formatVersion: FORMAT_VERSION,
          exportedAt: exportedAt.toISOString(),
          miniProgramVersion: getMiniProgramVersion(),
          counts: {
            wardrobes: data.wardrobes.length,
            items: data.items.length,
            looks: data.looks.length,
            likes: data.likes.length,
            settings: Object.keys(data.settings || {}).length
          },
          missingImages: options.missingImages,
          checksum: (info && info.digest) || ''
        };
        // 不同来源可能指向同一张图片，按哈希去重后只写入一次
        const seen = new Set();
        const images = [];
        Array.from(resolved.values())
          .filter((entry) => {
            if (seen.has(entry.hash)) return false;
            seen.add(entry.hash);
            return true;
          })
          .sort((a, b) => a.hash.localeCompare(b.hash))
          .forEach((entry) =>
            images.push({ name: `images/${entry.hash}.jpg`, path: entry.path })
          );

        return openZip(zipPath).then((zip) =>
          zip
            .add('manifest.json', utf8Bytes(JSON.stringify(manifest)), exportedAt)
            .then(() => zip.add('data.json', new Uint8Array(dataBuffer), exportedAt))
            .then(() =>
              images.reduce(
                (task, image) =>
                  task.then(() => {
                    if (isCancelled()) throw cancelledError();
                    return readFileBuffer(image.path).then(
                      (buffer) => zip.add(image.name, new Uint8Array(buffer), exportedAt),
                      // 哈希后文件被清理时跳过该图，文字信息仍保留
                      () => {}
                    );
                  }),
                Promise.resolve()
              )
            )
            .then(() => {
              if (isCancelled()) throw cancelledError();
              return zip.finish();
            })
            .then(() => zip.close())
            .then(() => {
              lastBackupPath = zipPath;
              return {
                filePath: zipPath,
                fileName,
                counts: manifest.counts,
                missingImages: manifest.missingImages
              };
            })
            .catch((error) =>
              zip.close().then(() => {
                unlink(zipPath);
                throw error;
              })
            )
        );
      });
    })
    .catch((error) => {
      unlink(dataPath);
      unlink(zipPath);
      throw error;
    });
}

// ---------- 导出入口 ----------

// 导出前摘要：数量、图片数、体积预估，供确认弹层展示
function getExportSummary() {
  const source = prepareSource();
  const imageCount = collectImageSources(source).length;
  const itemIds = new Set(source.items.map((item) => item.id));
  const lookIds = new Set(source.looks.map((look) => look.id));
  const likes = buildLikes(source, itemIds, lookIds).length;
  const estimateBytes = imageCount * ESTIMATE_PER_IMAGE;
  return {
    counts: {
      wardrobes: source.wardrobes.length,
      items: source.items.length,
      looks: source.looks.length,
      likes,
      settings: 0
    },
    imageCount,
    estimateBytes,
    overLimit: estimateBytes > SIZE_LIMIT,
    hasData:
      source.wardrobes.length + source.items.length + source.looks.length > 0
  };
}

// 生成备份文件；includeImages=false 时只导出文字，images/ 为空
function exportBackup(options) {
  const config = options || {};
  const includeImages = config.includeImages !== false;
  const isCancelled = config.isCancelled || (() => false);
  cleanStaleFiles();
  // 不删除上一次已交付的文件（微信可能仍在上传）；仅解除引用，交给 10 分钟清理兜底
  lastBackupPath = '';

  const exportedAt = new Date();
  const timestamp = exportedAt.getTime();
  const fileName = `${BACKUP_PREFIX}${formatStamp(exportedAt)}.mwbak`;
  const zipPath = `${wx.env.USER_DATA_PATH}/${FILE_PREFIX}${timestamp}.mwbak`;
  const dataPath = `${wx.env.USER_DATA_PATH}/${TEMP_DATA_PREFIX}${timestamp}.json`;
  const source = prepareSource();
  const sources = collectImageSources(source);

  if (!includeImages) {
    // 仅文字：图片字段置空、images/ 为空，缺失数按全部图片引用记录
    const data = buildData(source, new Map());
    return writePackage(data, {
      exportedAt,
      fileName,
      zipPath,
      dataPath,
      resolved: new Map(),
      missingImages: sources.length,
      isCancelled
    });
  }

  return hashSources(sources, {
    onProgress: config.onProgress,
    isCancelled
  }).then((resolved) => {
    if (isCancelled()) throw cancelledError();
    const data = buildData(source, resolved);
    return writePackage(data, {
      exportedAt,
      fileName,
      zipPath,
      dataPath,
      resolved,
      // 下载/哈希失败或单张超过 5MB 的图片计为缺失
      missingImages: sources.length - resolved.size,
      isCancelled
    });
  });
}

module.exports = {
  exportBackup,
  getExportSummary,
  cleanupLastFile
};
