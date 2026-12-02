const store = require('../../utils/store');
const media = require('../../utils/media');
const { pickLookCover, FALLBACK_COVER, countLookItems } = require('../../utils/look');
const { SLOT_LIST, getSlotKeyForCategory } = require('../../utils/category');

// 转发卡片标题：搭配名最多 16 个字符，空名（仅历史数据）显示「我的搭配」
function shareTitleOf(name) {
  const chars = Array.from(String(name == null ? '' : name).trim());
  return (chars.length > 16 ? chars.slice(0, 16).join('') : chars.join('')) || '我的搭配';
}

// 快照临时封面链接有效期为 1 小时，临近时重新获取
const COVER_REFRESH_MS = 30 * 60 * 1000;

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
    // 分享穿搭（R50）：仅创建者渲染分享入口
    canShare: false,
    // idle：未准备；preparing：后台生成中；ready：可转发；failed：生成失败
    shareState: 'idle',
    shareCover: FALLBACK_COVER
  },

  onLoad(options) {
    this.alive = true;
    this.lookId = (options && options.id) || '';
    // 冷启动直接进入本页时用户身份可能尚未就绪，就绪后补一次刷新以显示分享入口
    const app = getApp();
    const ready = app && app.globalData && app.globalData.readyPromise;
    if (ready && ready.then) {
      ready
        .then(() => {
          if (this.alive && this.shown) this.refresh();
        })
        .catch(() => {});
    }
  },

  onUnload() {
    this.alive = false;
  },

  onShow() {
    this.shown = true;
    // 转发只经底部「分享」按钮发起，避免右上角菜单绕过创建者校验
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

    this.shareTitle = shareTitleOf(look.name);
    this.setData({
      notFound: false,
      look: { id: look.id },
      title: look.name || '未命名搭配',
      // 没有备注时详情不渲染备注区块
      note: look.note || '',
      cover: pickLookCover(look, pickerItems),
      favorite: look.favorite === true,
      canDelete: store.canDeleteLook(look),
      canShare: store.isLookCreator(look),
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
    this.ensureShare();
  },

  // ---------- 分享穿搭（R50） ----------

  // 进入详情页后在后台准备快照：已有未过期快照直接复用，不重新生成
  ensureShare() {
    if (!this.data.canShare || this.preparing) return;
    const ready = this.data.shareState === 'ready';
    if (ready && this.shareExpireAt - Date.now() > COVER_REFRESH_MS) return;
    this.prepareShare();
  },

  prepareShare() {
    if (this.preparing) return;
    const lookId = this.lookId;
    this.preparing = true;
    this.setData({ shareState: 'preparing' });
    store.callShare('prepare', { lookId }).then(
      (data) => {
        this.preparing = false;
        // 用户已退出页面或切换了搭配：丢弃结果
        if (!this.alive || lookId !== this.lookId) return;
        this.shareId = data.shareId;
        this.shareExpireAt = data.expireAt || 0;
        this.setData({ shareState: 'ready', shareCover: data.coverUrl || FALLBACK_COVER });
      },
      (error) => {
        this.preparing = false;
        if (!this.alive) return;
        console.warn('[OutfitDetail] 分享快照生成失败:', error && error.code, error && error.message);
        this.setData({ shareState: 'failed' });
      }
    );
  },

  // 快照未就绪时「分享」按钮不拉起转发
  handleShareTap() {
    if (this.data.shareState === 'preparing') {
      wx.showToast({ title: '正在准备分享，请稍候', icon: 'none' });
      return;
    }
    // 刚取消分享或尚未开始准备时属于正常等待，只有失败态才提示重试
    wx.showToast({
      title: this.data.shareState === 'failed' ? '分享生成失败，请重试' : '正在准备分享，请稍候',
      icon: 'none'
    });
    this.prepareShare();
  },

  onShareAppMessage() {
    const ready = this.data.shareState === 'ready' && this.data.canShare && !!this.shareId;
    return {
      title: ready ? this.shareTitle : '魔法衣橱',
      // 转发路径只携带 sid，不携带 lookId 与任何用户标识
      path: ready ? `/pages/share-look/index?sid=${this.shareId}` : '/pages/index/index',
      imageUrl: ready ? this.data.shareCover : FALLBACK_COVER
    };
  },

  handleCancelShare() {
    if (this.cancelling) return;
    this.cancelling = true;
    wx.showModal({
      title: '取消分享？',
      content: '取消后，已发出的分享将无法查看。',
      confirmText: '取消分享',
      cancelText: '暂不取消',
      success: (res) => {
        if (!res.confirm) {
          this.cancelling = false;
          return;
        }
        store.callShare('cancel', { lookId: this.lookId }).then(
          () => {
            this.cancelling = false;
            if (!this.alive) return;
            this.shareId = '';
            this.shareExpireAt = 0;
            // 不立即重新生成快照，用户再次点击「分享」时再准备
            this.setData({ shareState: 'idle', shareCover: FALLBACK_COVER });
            wx.showToast({ title: '已取消分享', icon: 'none' });
          },
          (error) => {
            this.cancelling = false;
            wx.showToast({ title: (error && error.message) || '操作失败，请稍后重试', icon: 'none' });
          }
        );
      },
      fail: () => {
        this.cancelling = false;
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
