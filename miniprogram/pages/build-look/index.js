const store = require('../../utils/store');
const security = require('../../utils/security');
const media = require('../../utils/media');
const { formatYMD } = require('../../utils/date');
const { SLOT_LIST, getSlotKeyForCategory, matchItemKeyword } = require('../../utils/category');

const SLOTS = SLOT_LIST;
// 选品搜索防抖 300 毫秒；清空关键词时立即恢复
const SEARCH_DEBOUNCE = 300;

Page({
  data: {
    slots: SLOTS,
    activeSlot: 'top',
    lookName: '',
    lookNote: '',
    cover: '',
    boardSlots: [],
    accessoryThumbs: [],
    missingItems: [],
    // 不可见单品（衣橱未共享）占位：保留引用，不可移除
    invisibleItems: [],
    invisibleCount: 0,
    selectedCount: 0,
    pickerItems: [],
    // 超出槽位但保存时保留的单品缩略信息
    keptItems: [],
    // 选品搜索：仅作用于当前分类标签
    pickerKeyword: '',
    // 当前分类标签下的全部单品数，为 0 时不显示搜索框
    slotTotal: 0,
    saveDisabled: true,
    saving: false,
    showPrivacy: false,
    // 搭配归属三选一：加入家庭后可选，默认与当前视图一致
    hasFamily: false,
    scope: 'personal',
    scopeLocked: false
  },

  onLoad(options) {
    const state = store.getState();
    // 选品范围 = 本人个人单品 + 家庭共享单品，允许混合引用
    this.items = store.getLookPickerItems();
    // 每个槽位存单品 id 数组：单选槽最多 1 件，配饰槽最多 3 件
    this.selected = {};
    // 已删除单品默认保留占位，用户主动移除才会清掉
    this.missingIds = [];
    // 记录仍在但当前不可见（衣橱取消共享/被移出家庭）的单品：保留引用，不提供移除入口
    this.invisibleIds = [];
    // 槽位已满或无法归位的单品：不上画板，但保存时原样保留
    this.keptIds = [];
    // 草稿 id 只生成一次：连续点击保存时按 id 幂等，不产生重复搭配
    this.draftId = `look-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const editingLook = options && options.id ? store.getLook(options.id) : null;
    let scope = 'personal';
    if (editingLook) {
      scope =
        editingLook.scope === 'both'
          ? 'both'
          : editingLook.scope === 'family' || (!editingLook.scope && editingLook._zone === 'family')
          ? 'family'
          : 'personal';
    } else if (state.activeZone === 'family' && state.hasFamily === true) {
      // 当前视图默认值：家庭视图默认家庭搭配，我的衣橱默认个人搭配
      scope = 'family';
    }
    this.setData({
      hasFamily: state.hasFamily === true,
      scope,
      // 非创建者编辑他人家庭搭配时，归属只读
      scopeLocked: editingLook ? !store.canChangeLookScope(editingLook) : false
    });
    if (editingLook) {
      this.editingLook = editingLook;
      wx.setNavigationBarTitle({ title: '编辑搭配' });
      const used = {};
      (editingLook.itemIds || []).forEach((id) => {
        if (used[id]) return;
        const item = this.items.find((it) => it.id === id);
        if (!item) {
          // 记录仍存在但当前不可见：保留引用且不可移除；记录不存在才按已删除占位处理
          if (store.isRecordExists('items', id)) {
            this.invisibleIds.push(id);
            this.keepItem(id);
          } else {
            this.missingIds.push(id);
          }
          used[id] = true;
          return;
        }
        // 历史搭配按分类归位：同分类不重复占位，避免覆盖已有单品
        const slotKey = getSlotKeyForCategory(item.category);
        const slot = slotKey ? SLOTS.find((current) => current.key === slotKey) : null;
        if (!slot) {
          // 无对应槽位：保留 id，避免编辑保存时丢失
          this.keepItem(id);
          return;
        }
        const current = this.selected[slotKey] || [];
        const slotFull = slot.multiple ? current.length >= slot.max : current.length > 0;
        if (slotFull) {
          // 槽位已满：保留 id，避免编辑保存时丢失
          this.keepItem(id);
          return;
        }
        this.selected[slotKey] = current.concat(id);
        used[id] = true;
      });
      this.setData({
        lookName: editingLook.name || '',
        lookNote: editingLook.note || '',
        cover: editingLook.cover || ''
      });
    }
    this.syncView();
  },

  syncView() {
    const items = this.items;
    const selected = this.selected;
    const activeSlot = this.data.activeSlot;
    const activeMeta = SLOTS.find((slot) => slot.key === activeSlot) || SLOTS[0];

    const boardSlots = SLOTS.map((slot) => {
      const ids = selected[slot.key] || [];
      const first = ids.length ? items.find((it) => it.id === ids[0]) : null;
      return {
        key: slot.key,
        label: slot.label,
        icon: slot.icon,
        image: first ? first.image : '',
        count: ids.length,
        // 槽位内单品已被删除时给出占位提示，可重新选择替换
        missing: ids.length > 0 && !first,
        // 配饰槽展示已选小图，支持逐件移除
        thumbs: ids
          .map((id) => items.find((it) => it.id === id))
          .filter(Boolean)
          .map((it) => ({ id: it.id, image: it.image, name: it.name }))
      };
    });

    const activeIds = selected[activeSlot] || [];
    // 搜索只缩小选品区的显示范围，已选单品与件数不受影响
    const slotItems = items.filter((item) => activeMeta.categories.indexOf(item.category) >= 0);
    const pickerItems = slotItems
      .filter((item) => matchItemKeyword(item, this.data.pickerKeyword))
      .map((item) => ({
        id: item.id,
        name: item.name,
        image: item.image,
        active: activeIds.indexOf(item.id) >= 0
      }));

    // 已选件数按单品件数统计，配饰多件也逐件计数
    const selectedCount = SLOTS.reduce((total, slot) => total + (selected[slot.key] || []).length, 0);
    const accessorySlot = boardSlots.find((slot) => slot.key === 'accessory');
    const accessoryThumbs = accessorySlot ? accessorySlot.thumbs : [];

    // 超出槽位但保留的单品：已重新放回槽位的不再重复展示
    const placed = {};
    Object.keys(selected).forEach((key) => {
      (selected[key] || []).forEach((id) => {
        placed[id] = true;
      });
    });
    const keptItems = (this.keptIds || [])
      .filter((id) => !placed[id])
      .map((id) => items.find((it) => it.id === id))
      .filter(Boolean)
      .map((it) => ({ id: it.id, image: it.image }));

    // 件数口径与 handleSave 保持一致：槽位内 + 保留 + 已删除占位 + 不可见单品
    const invisibleCount = (this.invisibleIds || []).length;
    const finalCount = selectedCount + keptItems.length + (this.missingIds || []).length + invisibleCount;

    this.setData({
      boardSlots,
      accessoryThumbs,
      keptItems,
      // 已删除单品占位条，默认保留，可逐件移除
      missingItems: (this.missingIds || []).map((id) => ({ id })),
      // 不可见单品只展示说明，不提供移除入口
      invisibleItems: (this.invisibleIds || []).map((id) => ({ id })),
      invisibleCount,
      pickerItems,
      slotTotal: slotItems.length,
      selectedCount,
      saveDisabled: finalCount < 2
    });
  },

  // 记录超出槽位但需要保留的单品，同 id 只记一次
  keepItem(id) {
    if (!Array.isArray(this.keptIds)) this.keptIds = [];
    if (this.keptIds.indexOf(id) < 0) {
      this.keptIds.push(id);
    }
  },

  // 移除超出槽位但被保留的单品
  removeKept(event) {
    const id = event.currentTarget.dataset.id;
    this.keptIds = (this.keptIds || []).filter((current) => current !== id);
    this.syncView();
    wx.showToast({ title: '已移除', icon: 'none' });
  },

  // 移除已删除单品占位：仅删除该 id，不影响其他选择
  removeMissing(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    this.missingIds = (this.missingIds || []).filter((current) => current !== id);
    this.syncView();
    wx.showToast({ title: '已移除', icon: 'none' });
  },

  // 切换分类标签：清空关键词，显示新分类的全部单品
  switchSlot(key) {
    this.clearSearchTimer();
    this.setData({ activeSlot: key, pickerKeyword: '' }, () => this.syncView());
  },

  handleSlotTap(event) {
    const key = event.currentTarget.dataset.key;
    const ids = this.selected[key] || [];
    if (ids.length) {
      delete this.selected[key];
      this.syncView();
      return;
    }
    this.switchSlot(key);
  },

  selectSlotTab(event) {
    this.switchSlot(event.currentTarget.dataset.key);
  },

  clearSearchTimer() {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  },

  onUnload() {
    this.clearSearchTimer();
  },

  // 选品搜索：输入停止 300 毫秒后筛选；清空后立即恢复
  handlePickerSearch(event) {
    const pickerKeyword = event.detail.value;
    this.clearSearchTimer();
    if (!pickerKeyword) {
      this.setData({ pickerKeyword }, () => this.syncView());
      return;
    }
    this.setData({ pickerKeyword });
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      this.syncView();
    }, SEARCH_DEBOUNCE);
  },

  handlePickerSelect(event) {
    const id = event.currentTarget.dataset.id;
    const activeSlot = this.data.activeSlot;
    const slot = SLOTS.find((current) => current.key === activeSlot) || SLOTS[0];
    const current = this.selected[activeSlot] || [];

    // 再次点击已选单品即取消
    if (current.indexOf(id) >= 0) {
      const rest = current.filter((currentId) => currentId !== id);
      if (rest.length) {
        this.selected[activeSlot] = rest;
      } else {
        delete this.selected[activeSlot];
      }
      this.syncView();
      return;
    }

    // 同一单品只能占一个槽位：先从其他槽位移除
    Object.keys(this.selected).forEach((key) => {
      const rest = (this.selected[key] || []).filter((currentId) => currentId !== id);
      if (rest.length) {
        this.selected[key] = rest;
      } else {
        delete this.selected[key];
      }
    });

    if (slot.multiple && current.length >= slot.max) {
      wx.showToast({ title: `配饰最多选 ${slot.max} 件`, icon: 'none' });
      this.syncView();
      return;
    }

    this.selected[activeSlot] = slot.multiple ? current.concat(id) : [id];
    this.syncView();
  },

  // 配饰小图逐件移除
  removeAccessory(event) {
    const id = event.currentTarget.dataset.id;
    const rest = (this.selected.accessory || []).filter((currentId) => currentId !== id);
    if (rest.length) {
      this.selected.accessory = rest;
    } else {
      delete this.selected.accessory;
    }
    this.syncView();
  },

  handleNameInput(event) {
    this.setData({ lookName: event.detail.value });
  },

  handleNoteInput(event) {
    this.setData({ lookNote: event.detail.value });
  },

  // 归属选择：非创建者编辑他人家庭搭配时只读
  selectScope(event) {
    if (!this.data.hasFamily) return;
    if (this.data.scopeLocked) {
      wx.showToast({ title: '仅创建者与管理员可修改归属', icon: 'none' });
      return;
    }
    this.setData({ scope: event.currentTarget.dataset.scope });
  },

  // 添加/更换封面：拍照或相册 → 4:5 裁切 → 回填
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

  openCrop(src) {
    const that = this;
    wx.navigateTo({
      url: `/pages/image-crop/index?mode=look&src=${encodeURIComponent(src)}`,
      events: {
        cropResult(payload) {
          if (payload && payload.path) {
            that.setData({ cover: payload.path });
          }
        }
      }
    });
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

  handleSave() {
    if (this.data.saving) return;
    // 按 6 个槽位顺序展平，同一单品去重后再落库
    const seen = {};
    const selectedItems = [];
    SLOTS.forEach((slot) => {
      (this.selected[slot.key] || []).forEach((id) => {
        if (seen[id]) return;
        const item = this.items.find((it) => it.id === id);
        if (!item) return;
        seen[id] = true;
        selectedItems.push(item);
      });
    });

    // 名称必填（R51）：去首尾空格后为空则拦截；名称允许重复，不做同名拦截
    const name = store.resolveLookName(this.data.lookName).name;
    if (!name) {
      wx.showToast({ title: '请填写名称', icon: 'none' });
      return;
    }
    const note = String(this.data.lookNote || '').trim();
    const itemIds = selectedItems.map((item) => item.id);
    // 缺失单品默认保留：用户未主动移除时，原 id 不被静默清除
    (this.missingIds || []).forEach((id) => {
      if (itemIds.indexOf(id) < 0) itemIds.push(id);
    });
    // 超出槽位的单品同样保留，避免编辑旧搭配时丢失
    (this.keptIds || []).forEach((id) => {
      if (itemIds.indexOf(id) < 0) itemIds.push(id);
    });

    // 件数按最终落库的 itemIds 校验，保留与已删除占位同样计入，避免旧搭配被锁死
    if (itemIds.length < 2) {
      // 有已删除占位时给出更明确的补充/移除指引
      const tip = (this.missingIds || []).length
        ? '至少保留 2 件单品，请补充或移除已删除单品'
        : '至少选择 2 件单品';
      wx.showToast({ title: tip, icon: 'none' });
      return;
    }
    const cover = this.data.cover;
    const scope = this.data.hasFamily ? this.data.scope : 'personal';
    // 个人搭配只存在本人数据中，不能引用家庭共享单品
    // 只校验本次主动选入的单品：历史保留的引用（含暂不可见的家庭单品）不阻塞保存，
    // 否则用户既无法移除也不允许保存，脏数据会把搭配彻底锁死
    if (
      scope === 'personal' &&
      selectedItems.some((item) => store.getRecordZone('items', item.id) === 'family')
    ) {
      wx.showToast({ title: '个人搭配只能选择你自己的单品', icon: 'none' });
      return;
    }

    // 校验通过后立即锁定按钮并展示加载动画，避免网络慢时连续点击重复写入
    this.setData({ saving: true });
    wx.showLoading({ title: '保存中', mask: true });

    // 名称与备注一并送审；任一命中违规中止保存，检测异常按放行处理
    const texts = [
      { key: 'name', content: name },
      { key: 'note', content: note }
    ];
    security.checkTexts(texts, 3).then((result) => {
      if (result.risky.length) {
        wx.hideLoading();
        this.setData({ saving: false });
        wx.showToast({ title: security.BLOCKED_TIP, icon: 'none' });
        return;
      }

      const finalize = (finalCover) => {
        wx.hideLoading();
        if (this.editingLook) {
          store.updateLook({ id: this.editingLook.id, name, note, itemIds, cover: finalCover, scope });
          wx.showToast({ title: '搭配已更新', icon: 'success', duration: 800 });
        } else {
          store.addLook({
            id: this.draftId,
            name,
            note,
            itemIds,
            cover: finalCover,
            scope,
            createdAt: formatYMD()
          });
          wx.showToast({ title: '搭配已保存', icon: 'success', duration: 800 });
        }
        setTimeout(() => wx.navigateBack(), 800);
      };

      // 本地封面先走压缩上传队列，失败则保留本地路径并标记未同步
      if (cover && store.isLocalImagePath(cover)) {
        store
          .saveImage(cover)
          .then((saved) => {
            finalize(saved || cover);
          })
          .catch((error) => {
            console.error('[BuildLook] 保存失败:', error);
            wx.hideLoading();
            this.setData({ saving: false });
            wx.showToast({ title: '保存失败，请重试', icon: 'none' });
          });
        return;
      }

      finalize(cover || '');
    });
  }
});
