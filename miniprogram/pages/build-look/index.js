const store = require('../../utils/store');
const security = require('../../utils/security');
const media = require('../../utils/media');
const { formatYMD } = require('../../utils/date');
const { SLOT_LIST, getSlotKeyForCategory } = require('../../utils/category');

const SLOTS = SLOT_LIST;

Page({
  data: {
    slots: SLOTS,
    activeSlot: 'top',
    lookName: '',
    cover: '',
    boardSlots: [],
    accessoryThumbs: [],
    missingItems: [],
    selectedCount: 0,
    pickerItems: [],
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
          // 缺失单品保留原 id，编辑保存时不被静默清除
          this.missingIds.push(id);
          used[id] = true;
          return;
        }
        // 历史搭配按分类归位：同分类不重复占位，避免覆盖已有单品
        const slotKey = getSlotKeyForCategory(item.category);
        if (!slotKey) return;
        const slot = SLOTS.find((current) => current.key === slotKey);
        const current = this.selected[slotKey] || [];
        if (slot.multiple) {
          if (current.length >= slot.max) return;
        } else if (current.length) {
          return;
        }
        this.selected[slotKey] = current.concat(id);
        used[id] = true;
      });
      this.setData({
        lookName: editingLook.name || '',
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
    const pickerItems = items
      .filter((item) => activeMeta.categories.indexOf(item.category) >= 0)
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

    this.setData({
      boardSlots,
      accessoryThumbs,
      // 已删除单品占位条，默认保留，可逐件移除
      missingItems: (this.missingIds || []).map((id) => ({ id })),
      pickerItems,
      selectedCount,
      saveDisabled: selectedCount < 2
    });
  },

  // 移除已删除单品占位：仅删除该 id，不影响其他选择
  removeMissing(event) {
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    this.missingIds = (this.missingIds || []).filter((current) => current !== id);
    this.syncView();
    wx.showToast({ title: '已移除', icon: 'none' });
  },

  handleSlotTap(event) {
    const key = event.currentTarget.dataset.key;
    const ids = this.selected[key] || [];
    if (ids.length) {
      delete this.selected[key];
      this.syncView();
      return;
    }
    this.setData({ activeSlot: key }, () => this.syncView());
  },

  selectSlotTab(event) {
    this.setData({ activeSlot: event.currentTarget.dataset.key }, () => this.syncView());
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

    if (selectedItems.length < 2) {
      // 有已删除占位时给出更明确的补充/移除指引
      const tip = (this.missingIds || []).length
        ? '至少保留 2 件单品，请补充或移除已删除单品'
        : '至少选择 2 件单品';
      wx.showToast({ title: tip, icon: 'none' });
      return;
    }

    // 名称可留空：留空自动命名「我的搭配N」；名称允许重复，不做同名拦截
    const resolved = store.resolveLookName(this.data.lookName);
    const name = resolved.name;
    const itemIds = selectedItems.map((item) => item.id);
    // 缺失单品默认保留：用户未主动移除时，原 id 不被静默清除
    (this.missingIds || []).forEach((id) => {
      if (itemIds.indexOf(id) < 0) itemIds.push(id);
    });
    const cover = this.data.cover;
    const scope = this.data.hasFamily ? this.data.scope : 'personal';
    // 个人搭配只存在本人数据中，不能引用家庭共享单品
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

    // 文字先送审；命中违规中止保存，检测异常按放行处理
    security.checkTexts([{ key: 'name', content: name }], 3).then((result) => {
      if (result.risky.length) {
        wx.hideLoading();
        this.setData({ saving: false });
        wx.showToast({ title: security.BLOCKED_TIP, icon: 'none' });
        return;
      }

      const finalize = (finalCover) => {
        wx.hideLoading();
        if (this.editingLook) {
          store.updateLook({ id: this.editingLook.id, name, itemIds, cover: finalCover, scope });
          wx.showToast({ title: '搭配已更新', icon: 'success', duration: 800 });
        } else {
          store.addLook({
            id: this.draftId,
            name,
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
