// 衣橱封面 3:4 历史重裁（R40）
// 旧版本封面为 15:8 横图，展示时虽然能裁剪填充，但重裁后视觉更完整。
// 处理全程静默：失败不提示、不阻塞启动，下次启动自动重试。

const store = require('./store');

const RESIZE_WIDTH = 900;
const RESIZE_HEIGHT = 1200;
const OUTPUT_WIDTH = 1200;
const OUTPUT_HEIGHT = 1600;
const QUALITY = 0.8;

// cloud://<env>.<bucket>/<cloudPath> → <cloudPath>
function cloudPathOf(fileId) {
  if (typeof fileId !== 'string' || fileId.indexOf('cloud://') !== 0) return '';
  const rest = fileId.slice('cloud://'.length);
  const slash = rest.indexOf('/');
  if (slash < 0) return '';
  return rest.slice(slash + 1);
}

// 云文件不能直接作为 canvas 图片源，先换临时链接
function getTempUrl(fileId) {
  return new Promise((resolve) => {
    if (!wx.cloud || !wx.cloud.getTempFileURL) {
      resolve('');
      return;
    }
    wx.cloud.getTempFileURL({
      fileList: [fileId],
      success: (res) => {
        const first = res && res.fileList && res.fileList[0];
        resolve((first && first.tempFileURL) || '');
      },
      fail: () => resolve('')
    });
  });
}

function loadImage(canvas, src) {
  return new Promise((resolve) => {
    const image = canvas.createImage();
    image.onload = () => resolve(image);
    image.onerror = () => resolve(null);
    image.src = src;
  });
}

// 居中裁剪为 3:4 并导出，再按原路径覆盖上传
function resizeAndUpload(canvas, image, cloudPath) {
  const ctx = canvas.getContext('2d');
  const coverScale = Math.max(RESIZE_WIDTH / image.width, RESIZE_HEIGHT / image.height);
  const drawWidth = image.width * coverScale;
  const drawHeight = image.height * coverScale;
  ctx.clearRect(0, 0, RESIZE_WIDTH, RESIZE_HEIGHT);
  ctx.drawImage(
    image,
    (RESIZE_WIDTH - drawWidth) / 2,
    (RESIZE_HEIGHT - drawHeight) / 2,
    drawWidth,
    drawHeight
  );

  return new Promise((resolve) => {
    const exportFile = () => {
      wx.canvasToTempFilePath({
        canvas,
        x: 0,
        y: 0,
        width: RESIZE_WIDTH,
        height: RESIZE_HEIGHT,
        destWidth: OUTPUT_WIDTH,
        destHeight: OUTPUT_HEIGHT,
        fileType: 'jpg',
        quality: QUALITY,
        success: (res) => {
          wx.cloud.uploadFile({
            cloudPath,
            filePath: res.tempFilePath,
            success: (uploadRes) => resolve(uploadRes.fileID || ''),
            fail: () => resolve('')
          });
        },
        fail: () => resolve('')
      });
    };
    if (canvas && typeof canvas.requestAnimationFrame === 'function') {
      canvas.requestAnimationFrame(exportFile);
      return;
    }
    setTimeout(exportFile, 16);
  });
}

async function migrateOne(cabinet) {
  const originCover = cabinet.cover;
  const cloudPath = cloudPathOf(originCover);
  if (!cloudPath) {
    // 无法解析云路径时直接标记完成，避免每次启动重复尝试
    store.applyWardrobeCoverResize(cabinet.id, originCover, originCover);
    return;
  }
  if (!wx.createOffscreenCanvas) return;

  let canvas = null;
  try {
    canvas = wx.createOffscreenCanvas({
      type: '2d',
      width: RESIZE_WIDTH,
      height: RESIZE_HEIGHT
    });
  } catch (error) {
    console.info('[Cover] 离屏画布不可用，跳过重裁');
    return;
  }
  if (!canvas) return;

  const tempUrl = await getTempUrl(originCover);
  if (!tempUrl) return;
  const image = await loadImage(canvas, tempUrl);
  if (!image || !image.width || !image.height) return;

  const nextFileId = await resizeAndUpload(canvas, image, cloudPath);
  if (!nextFileId) return;
  store.applyWardrobeCoverResize(cabinet.id, originCover, nextFileId);
}

// 串行处理，逐个完成后写回，避免并发占用内存
function migrateWardrobeCovers() {
  let list = [];
  try {
    list = store.getWardrobesNeedingCoverResize();
  } catch (error) {
    return Promise.resolve(0);
  }
  if (!list.length) return Promise.resolve(0);
  return list.reduce(
    (chain, cabinet) =>
      chain.then(() =>
        migrateOne(cabinet).catch((error) => {
          console.info('[Cover] 封面重裁失败，稍后重试:', error);
        })
      ),
    Promise.resolve(0)
  );
}

module.exports = {
  migrateWardrobeCovers
};
