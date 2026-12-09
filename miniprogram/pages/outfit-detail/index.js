const store = require('../../utils/store');
const media = require('../../utils/media');
const { pickLookCover, FALLBACK_COVER, countLookItems } = require('../../utils/look');
const { SLOT_LIST, getSlotKeyForCategory } = require('../../utils/category');

// R50 分享图：1080 × 1620（2:3），全程本地绘制，不联网、不写云端
const SHARE_WIDTH = 1080;
const SHARE_HEIGHT = 1620;
const SHARE_PAD = 48;
const SHARE_COVER_WIDTH = 400;
const SHARE_COVER_HEIGHT = 500;
const SHARE_CELL = 220;
const SHARE_GAP = 20;
const SHARE_COLUMNS = 3;
const SHARE_MAX_ITEMS = 8;
// 单品网格按槽位排列，裙装归入上衣槽（R50 规则 4）
const SHARE_SLOT_ORDER = ['top', 'dress', 'bottom', 'outer', 'bag', 'shoes', 'accessory'];
// 超过 3 秒未生成完成按失败处理
const GENERATE_TIMEOUT_MS = 3000;

function shareSlotRank(category) {
  const index = SHARE_SLOT_ORDER.indexOf(category);
  return index < 0 ? SHARE_SLOT_ORDER.length : index;
}

// 搭配名：空名（仅历史数据）显示「我的搭配」
function shareTitleOf(name) {
  const text = String(name == null ? '' : name).trim();
  return text || '我的搭配';
}

// 按最大宽度折行，超出最大行数时末行加省略号
function wrapShareText(ctx, text, maxWidth, maxLines) {
  const chars = Array.from(String(text == null ? '' : text));
  const lines = [];
  let current = '';
  let index = 0;
  for (; index < chars.length; index += 1) {
    const next = current + chars[index];
    if (current && ctx.measureText(next).width > maxWidth) {
      lines.push(current);
      current = chars[index];
      if (lines.length === maxLines) break;
    } else {
      current = next;
    }
  }
  if (lines.length < maxLines && current) lines.push(current);
  if (index < chars.length) {
    let last = lines[maxLines - 1] || '';
    while (last && ctx.measureText(`${last}…`).width > maxWidth) {
      last = Array.from(last).slice(0, -1).join('');
    }
    lines[maxLines - 1] = `${last}…`;
  }
  return lines.length ? lines.slice(0, maxLines) : [''];
}

function roundRectPath(ctx, x, y, width, height, radius) {
  const r = Math.max(0, Math.min(radius, width / 2, height / 2));
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function fillRoundRect(ctx, x, y, width, height, radius, color) {
  ctx.save();
  roundRectPath(ctx, x, y, width, height, radius);
  ctx.fillStyle = color;
  ctx.fill();
  ctx.restore();
}

// 等比铺满目标区域后居中裁切（等价于 aspectFill）
function drawCoverImage(ctx, img, x, y, width, height) {
  const scale = Math.max(width / img.width, height / img.height);
  const drawWidth = img.width * scale;
  const drawHeight = img.height * scale;
  ctx.drawImage(
    img,
    x + (width - drawWidth) / 2,
    y + (height - drawHeight) / 2,
    drawWidth,
    drawHeight
  );
}

function drawRoundedCover(ctx, img, x, y, width, height, radius) {
  ctx.save();
  roundRectPath(ctx, x, y, width, height, radius);
  ctx.clip();
  drawCoverImage(ctx, img, x, y, width, height);
  ctx.restore();
}

Page({
  data: {
    notFound: false,
    look: null,
    title: '',
    note: '',
    cover: '',
    favorite: false,
    pendingCover: false,
    groups: [],
    validCount: 0,
    missingCount: 0,
    invisibleCount: 0,
    countText: '',
    canDelete: true,
    showPrivacy: false,
    // R50 分享图：生成中、预览层与保存状态
    shareGenerating: false,
    previewVisible: false,
    previewPath: '',
    saving: false
  },

  onLoad(options) {
    this.alive = true;
    this.lookId = (options && options.id) || '';
  },

  onUnload() {
    this.alive = false;
    this.clearShareFile();
    if (this.generateTimer) {
      clearTimeout(this.generateTimer);
      this.generateTimer = null;
    }
  },

  onShow() {
    this.shown = true;
    // 分享图由页面内入口生成并保存到相册，不提供微信转发，隐藏右上角转发菜单
    if (wx.hideShareMenu) wx.hideShareMenu();
    this.refresh();
  },

  refresh() {
    const look = store.getLook(this.lookId);
    if (!look) {
      this.setData({ notFound: true, look: null });
      return;
    }

    // 单品解析覆盖两区：家庭搭配引用本人个人单品时也能正常展示
    const pickerItems = store.getLookPickerItems();
    const byId = new Map(pickerItems.map((item) => [item.id, item]));
    this.familyLook = look.scope !== 'personal' || look._zone === 'family';
    // 按 6 个固定槽位分组展示，历史搭配依分类实时归位
    const groups = SLOT_LIST.map((slot) => ({ key: slot.key, label: slot.label, items: [] }));
    const other = { key: 'other', label: '其他单品', items: [] };
    // 件数按有效单品统计，已删除的悬空引用单独计数
    const counts = countLookItems(look, pickerItems);
    // 记录仍在但当前不可见（衣橱取消共享/被移出家庭）的单品单独计数，不计入已删除
    let invisibleCount = 0;

    (look.itemIds || []).forEach((itemId) => {
      const item = byId.get(itemId);
      if (!item) {
        if (store.isRecordExists('items', itemId)) {
          other.items.push({
            id: itemId,
            name: '衣橱未共享',
            image: '',
            missing: false,
            invisible: true
          });
          invisibleCount += 1;
          return;
        }
        other.items.push({ id: itemId, name: '单品已删除', image: '', missing: true });
        return;
      }
      const meta = { id: item.id, name: item.name, image: item.image, missing: false, label: '' };
      const slotKey = getSlotKeyForCategory(item.category);
      const group = groups.find((current) => current.key === slotKey);
      const target = group || other;
      // 分类名跟随单品显示（列表已改为横向连续排列，不再有分组标题）
      meta.label = target.label;
      target.items.push(meta);
    });

    const visibleGroups = groups.filter((group) => group.items.length);
    if (other.items.length) {
      visibleGroups.push(other);
    }

    this.setData({
      notFound: false,
      look: { id: look.id },
      title: look.name || '未命名搭配',
      // 没有备注时详情不渲染备注区块
      note: look.note || '',
      cover: pickLookCover(look, pickerItems),
      favorite: look.favorite === true,
      canDelete: store.canDeleteLook(look),
      pendingCover: look.syncState === 'pending' && !!look.cover,
      groups: visibleGroups,
      validCount: counts.validCount,
      missingCount: counts.missingCount - invisibleCount,
      invisibleCount,
      countText:
        `${counts.validCount} 件单品` +
        (counts.missingCount - invisibleCount > 0
          ? ` · ${counts.missingCount - invisibleCount} 件已删除`
          : '') +
        (invisibleCount > 0 ? ` · ${invisibleCount} 件未共享` : '')
    });
  },

  // ---------- 生成分享图（R50） ----------

  handleGenerateShare() {
    if (this.data.shareGenerating || !this.data.look) return;
    this.generating = true;
    this.generateAborted = false;
    this.setData({ shareGenerating: true });
    // 超过 3 秒未完成按失败处理，之后才完成的结果直接丢弃
    this.generateTimer = setTimeout(() => {
      if (!this.generating) return;
      this.generateAborted = true;
      this.generating = false;
      this.generateTimer = null;
      this.setData({ shareGenerating: false });
      wx.showToast({ title: '生成失败，请重试', icon: 'none' });
    }, GENERATE_TIMEOUT_MS);

    this.buildShareImage().then(
      (path) => {
        this.finishGenerate();
        if (this.generateAborted || !this.alive) return;
        this.setData({ previewVisible: true, previewPath: path });
      },
      (error) => {
        this.finishGenerate();
        if (!this.alive) return;
        console.warn('[OutfitDetail] 生成分享图失败:', error);
        wx.showToast({ title: '生成失败，请重试', icon: 'none' });
      }
    );
  },

  // 结束生成态：清掉超时定时器，恢复按钮可点
  finishGenerate() {
    this.generating = false;
    if (this.generateTimer) {
      clearTimeout(this.generateTimer);
      this.generateTimer = null;
    }
    if (this.alive) this.setData({ shareGenerating: false });
  },

  // 读取当前搭配 → 绘制 → 导出本地临时图片
  buildShareImage() {
    const look = store.getLook(this.lookId);
    if (!look) return Promise.reject(new Error('搭配不存在'));
    const pickerItems = store.getLookPickerItems();
    const byId = new Map(pickerItems.map((item) => [item.id, item]));
    // 只取仍存在的单品，按槽位顺序排列后最多 8 件
    const source = (look.itemIds || [])
      .map((id) => byId.get(id))
      .filter((item) => !!item)
      .sort((a, b) => shareSlotRank(a.category) - shareSlotRank(b.category));
    const validIds = new Set(source.map((item) => item.id));
    const removed = (look.itemIds || []).filter((id) => !validIds.has(id));
    // 已删除的占位排在有效单品之后，保证网格前面都是可展示的图
    const slots = source.concat(removed.map((id) => ({ id, missing: true }))).slice(0, SHARE_MAX_ITEMS);
    const payload = {
      title: shareTitleOf(look.name),
      count: countLookItems(look, pickerItems).validCount,
      items: slots
    };
    const cover = pickLookCover(look, pickerItems);

    return this.getShareCanvas()
      .then((canvas) =>
        this.loadShareImages(canvas, cover, payload.items).then((assets) => {
          this.drawShareImage(canvas, assets, payload);
          return this.exportShareImage(canvas);
        })
      );
  },

  getShareCanvas() {
    if (this.shareCanvas) return Promise.resolve(this.shareCanvas);
    return new Promise((resolve, reject) => {
      wx.createSelectorQuery()
        .in(this)
        .select('#shareCanvas')
        .fields({ node: true })
        .exec((res) => {
          const node = res && res[0] && res[0].node;
          if (!node) {
            reject(new Error('画布初始化失败'));
            return;
          }
          node.width = SHARE_WIDTH;
          node.height = SHARE_HEIGHT;
          this.shareCanvas = node;
          resolve(node);
        });
    });
  },

  loadShareImages(canvas, cover, items) {
    const tasks = [this.loadCanvasImage(canvas, cover)].concat(
      items.map((item) =>
        item.missing || !item.image ? Promise.resolve(null) : this.loadCanvasImage(canvas, item.image)
      )
    );
    return Promise.all(tasks).then((list) => ({ cover: list[0], images: list.slice(1) }));
  },

  // 云文件先下载为本地临时路径；包内资源与本地路径直接交给画布加载
  loadCanvasImage(canvas, src) {
    return this.resolveImageSrc(src).then((localPath) => {
      if (!localPath) return null;
      return new Promise((resolve) => {
        const img = canvas.createImage();
        img.onload = () => resolve(img);
        img.onerror = () => resolve(null);
        img.src = localPath;
      });
    });
  },

  resolveImageSrc(src) {
    const value = String(src || '');
    if (!value) return Promise.resolve('');
    if (value.indexOf('cloud://') !== 0) return Promise.resolve(value);
    return new Promise((resolve) => {
      wx.cloud.downloadFile({
        fileID: value,
        success: (res) => resolve(res.tempFilePath || ''),
        fail: () => resolve('')
      });
    });
  },

  drawShareImage(canvas, assets, payload) {
    const ctx = canvas.getContext('2d');
    const contentWidth = SHARE_WIDTH - SHARE_PAD * 2;
    ctx.clearRect(0, 0, SHARE_WIDTH, SHARE_HEIGHT);
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, SHARE_WIDTH, SHARE_HEIGHT);

    // 搭配名：字号 56、行高 76、最多 2 行、居中
    let y = SHARE_PAD;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#2B2340';
    ctx.font = '600 56px sans-serif';
    const lines = wrapShareText(ctx, payload.title, contentWidth, 2);
    lines.forEach((line, index) => {
      ctx.fillText(line, SHARE_WIDTH / 2, y + 38 + index * 76);
    });
    y += lines.length * 76;

    // 件数小字：名称下 12、字号 32、居中
    y += 12;
    ctx.font = '32px sans-serif';
    ctx.fillStyle = '#9C95B0';
    ctx.fillText(`共 ${payload.count} 件单品`, SHARE_WIDTH / 2, y + 22);
    y += 44;

    // 封面：400 × 500 居中、圆角 24
    y += 32;
    const coverX = (SHARE_WIDTH - SHARE_COVER_WIDTH) / 2;
    if (assets.cover) {
      drawRoundedCover(ctx, assets.cover, coverX, y, SHARE_COVER_WIDTH, SHARE_COVER_HEIGHT, 24);
    } else {
      fillRoundRect(ctx, coverX, y, SHARE_COVER_WIDTH, SHARE_COVER_HEIGHT, 24, '#F2EFF7');
    }
    y += SHARE_COVER_HEIGHT + 32;

    // 单品网格：3 列、每格 220、间距 20，末行左对齐
    const gridWidth =
      SHARE_CELL * SHARE_COLUMNS + SHARE_GAP * (SHARE_COLUMNS - 1);
    const gridLeft = (SHARE_WIDTH - gridWidth) / 2;
    payload.items.forEach((item, index) => {
      const x =
        gridLeft + (index % SHARE_COLUMNS) * (SHARE_CELL + SHARE_GAP);
      const top =
        y + Math.floor(index / SHARE_COLUMNS) * (SHARE_CELL + SHARE_GAP);
      const img = assets.images[index];
      if (item.missing) {
        fillRoundRect(ctx, x, top, SHARE_CELL, SHARE_CELL, 0, '#F2EFF7');
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#9C95B0';
        ctx.font = '24px sans-serif';
        ctx.fillText('单品已删除', x + SHARE_CELL / 2, top + SHARE_CELL / 2);
        return;
      }
      if (img) {
        drawCoverImage(ctx, img, x, top, SHARE_CELL, SHARE_CELL);
      } else {
        // 图片读取失败：浅灰空块，不加文字
        fillRoundRect(ctx, x, top, SHARE_CELL, SHARE_CELL, 0, '#F2EFF7');
      }
    });

    // 右下角品牌小字
    ctx.textAlign = 'right';
    ctx.textBaseline = 'alphabetic';
    ctx.fillStyle = '#C9C3D6';
    ctx.font = '24px sans-serif';
    ctx.fillText('魔法衣橱', SHARE_WIDTH - SHARE_PAD, SHARE_HEIGHT - SHARE_PAD);
  },

  exportShareImage(canvas) {
    const targetPath = this.shareFilePath();
    return new Promise((resolve, reject) => {
      const run = () => {
        wx.canvasToTempFilePath({
          canvas,
          x: 0,
          y: 0,
          width: SHARE_WIDTH,
          height: SHARE_HEIGHT,
          destWidth: SHARE_WIDTH,
          destHeight: SHARE_HEIGHT,
          fileType: 'jpg',
          quality: 0.9,
          success: (res) => {
            // canvasToTempFilePath 不支持指定输出路径：先导出临时文件再转存为同名文件，
            // 同一搭配重复生成会覆盖，不在本地累积副本
            const fs = wx.getFileSystemManager();
            fs.copyFile({
              srcPath: res.tempFilePath,
              destPath: targetPath,
              success: () => {
                fs.unlink({ filePath: res.tempFilePath, fail: () => {} });
                resolve(targetPath);
              },
              fail: reject
            });
          },
          fail: reject
        });
      };
      if (canvas && typeof canvas.requestAnimationFrame === 'function') {
        canvas.requestAnimationFrame(run);
        return;
      }
      setTimeout(run, 16);
    });
  },

  // 同一搭配固定同名文件，重复生成直接覆盖，不在本地累积副本
  shareFilePath() {
    const safeId = String(this.lookId || 'look').replace(/[^a-zA-Z0-9_-]/g, '');
    return `${wx.env.USER_DATA_PATH}/share-${safeId}.jpg`;
  },

  closePreview() {
    if (this.data.saving) return;
    this.setData({ previewVisible: false, previewPath: '' });
    this.clearShareFile();
  },

  clearShareFile() {
    const path = this.data.previewPath || this.shareFilePath();
    if (!path || !wx.env || path.indexOf(wx.env.USER_DATA_PATH) !== 0) return;
    try {
      wx.getFileSystemManager().unlink({ filePath: path, fail: () => {} });
    } catch (error) {
      // 文件可能已被清理，忽略
    }
  },

  saveShareImage() {
    if (this.data.saving || !this.data.previewPath) return;
    this.saving = true;
    this.setData({ saving: true });
    const stop = () => {
      this.saving = false;
      this.setData({ saving: false });
    };
    wx.getSetting({
      success: (setting) => {
        const granted = setting.authSetting && setting.authSetting['scope.writePhotosAlbum'];
        // 已拒绝过时不再重复弹系统框，直接引导去设置
        if (granted === false) {
          stop();
          this.promptAlbumSetting();
          return;
        }
        if (granted === true) {
          this.writeToAlbum(stop);
          return;
        }
        wx.authorize({
          scope: 'scope.writePhotosAlbum',
          success: () => this.writeToAlbum(stop),
          fail: () => {
            stop();
            this.promptAlbumSetting();
          }
        });
      },
      fail: () => this.writeToAlbum(stop)
    });
  },

  writeToAlbum(stop) {
    wx.saveImageToPhotosAlbum({
      filePath: this.data.previewPath,
      success: () => {
        stop();
        wx.showToast({ title: '已保存到相册', icon: 'none' });
      },
      fail: () => {
        stop();
        wx.showToast({ title: '保存失败，请重试', icon: 'none' });
      }
    });
  },

  promptAlbumSetting() {
    wx.showModal({
      title: '提示',
      content: '需要相册权限才能保存图片',
      confirmText: '去设置',
      showCancel: false,
      success: (res) => {
        if (res.confirm && wx.openSetting) wx.openSetting({});
      }
    });
  },

  // 整理：移除搭配里已删除单品的占位，重复点击无副作用
  removeMissing(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    if (store.removeLookItem(this.lookId, id)) {
      wx.showToast({ title: '已移除', icon: 'none' });
      this.refresh();
    }
  },

  toggleFavorite() {
    if (!this.data.look) return;
    store.toggleLookFavorite(this.lookId);
    this.refresh();
  },

  // 封面文件失效（如违规被移除）时回落兜底封面
  handleCoverError() {
    if (this.data.cover !== FALLBACK_COVER) {
      this.setData({ cover: FALLBACK_COVER });
    }
  },

  // 单品图片失效时展示「图片不可用」占位
  handleItemImageError(event) {
    const id = event.currentTarget.dataset.id;
    this.setData({
      groups: this.data.groups.map((group) => ({
        key: group.key,
        label: group.label,
        items: group.items.map((item) =>
          item.id === id ? Object.assign({}, item, { image: '' }) : item
        )
      }))
    });
  },

  // 更换封面：拍照/相册 → 4:5 裁切 → 回填并上传
  // 直接调用选图，由微信在需要授权时挂起并触发隐私弹窗
  chooseCover() {
    this.pickCover();
  },

  pickCover() {
    if (this.choosing) return;
    this.choosing = true;
    media.chooseImage(['album', 'camera']).then((result) => {
      this.choosing = false;
      if (result.status === 'needPrivacy') {
        this.pendingSource = result.sourceType || ['album', 'camera'];
        this.setData({ showPrivacy: true });
        return;
      }
      this.applyPick(result);
    });
  },

  applyPick(result) {
    if (result.status !== 'ok') {
      media.notifyFailure(result, '未获取到照片，请检查相册权限');
      return;
    }
    this.openCrop(result.file.tempFilePath);
  },

  // 由 app.js 的隐私授权监听调用
  showPrivacyPopup() {
    this.setData({ showPrivacy: true });
  },

  // 点击同意后微信已记录授权，继续完成刚才被拦下的选图
  handlePrivacyAgree() {
    this.setData({ showPrivacy: false });
    const source = this.pendingSource;
    this.pendingSource = null;
    if (!source || this.choosing) return;
    this.choosing = true;
    media.chooseAfterAgree(source).then((result) => {
      this.choosing = false;
      this.applyPick(result);
    });
  },

  handlePrivacyDisagree() {
    this.pendingSource = null;
    this.setData({ showPrivacy: false });
  },

  openCrop(src) {
    const that = this;
    wx.navigateTo({
      url: `/pages/image-crop/index?mode=look&src=${encodeURIComponent(src)}`,
      events: {
        cropResult(payload) {
          if (payload && payload.path) {
            that.applyCover(payload.path);
          }
        }
      }
    });
  },

  applyCover(localPath) {
    if (this.uploadingCover) return;
    this.uploadingCover = true;
    const lookId = this.lookId;
    // 先展示本地图并标记未同步，上传成功后再替换为云文件
    store.setLookCover(lookId, localPath);
    this.refresh();
    wx.showLoading({ title: '上传中', mask: true });
    store.saveImage(localPath).then((saved) => {
      wx.hideLoading();
      this.uploadingCover = false;
      if (saved && saved !== localPath) {
        store.setLookCover(lookId, saved);
        this.refresh();
        return;
      }
      wx.showToast({ title: '封面未同步', icon: 'none' });
    });
  },

  goItem(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    wx.navigateTo({ url: `/pages/clothing-detail/index?id=${id}` });
  },

  goEdit() {
    if (!this.data.look) return;
    wx.navigateTo({ url: `/pages/build-look/index?id=${this.data.look.id}` });
  },

  handleDelete() {
    if (this.deleting) return;
    const look = this.data.look;
    if (!look) return;
    this.deleting = true;
    wx.showModal({
      title: '删除搭配',
      content: this.familyLook
        ? `删除后家人将无法再看到「${this.data.title}」，确定删除吗？`
        : `确定删除「${this.data.title}」吗？单品不会从衣橱中删除。`,
      confirmText: '删除',
      confirmColor: '#f53f3f',
      success: (res) => {
        if (!res.confirm) {
          this.deleting = false;
          return;
        }
        store.removeLook(look.id);
        wx.showToast({ title: '已删除', icon: 'none' });
        setTimeout(() => wx.navigateBack(), 500);
      },
      fail: () => {
        this.deleting = false;
      }
    });
  },

  goBack() {
    wx.navigateBack();
  }
});
