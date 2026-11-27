const store = require('../../utils/store');
const security = require('../../utils/security');
const media = require('../../utils/media');

Page({
  data: {
    id: '',
    isEdit: false,
    cover: '',
    name: '',
    location: '',
    isShared: false,
    showPrivacy: false
  },

  onLoad(options) {
    // 草稿 id 只生成一次：连续点击保存时按 id 幂等，不产生重复衣橱
    this.draftId = `w-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    // 记录进入页面时的视图：家庭视图新建的衣橱直接共享给家人
    this.familyView = store.getActiveZone() === 'family' && store.hasFamily();
    const id = options && options.id;
    if (!id) return;
    const cabinet = store.getCabinet(id);
    if (!cabinet) return;
    // 记录进入页面时的封面与规格版本，未换图时不得把旧横图误标为已重裁
    this.originalCover = cabinet.cover || '';
    this.originalCoverVersion = cabinet.coverVersion || 1;
    this.setData({
      id: cabinet.id,
      isEdit: true,
      cover: cabinet.cover,
      name: cabinet.name,
      location: cabinet.location,
      isShared: !!cabinet.isShared
    });
    wx.setNavigationBarTitle({ title: '编辑衣橱' });
  },

  // 直接调用选图，由微信在需要授权时挂起并触发隐私弹窗
  chooseImage(event) {
    this.pickImage(event.currentTarget.dataset.source);
  },

  pickImage(source) {
    if (this.choosing) return;
    this.choosing = true;
    media.chooseImage(source).then((result) => {
      this.choosing = false;
      if (result.status === 'needPrivacy') {
        this.pendingSource = source;
        this.setData({ showPrivacy: true });
        return;
      }
      this.applyPick(result);
    });
  },

  applyPick(result) {
    if (result.status !== 'ok') {
      media.notifyFailure(result, '未获取到照片，将使用默认封面');
      return;
    }
    // 选图后必须进入裁切页，不允许跳过直接上传
    this.openCrop(result.file.tempFilePath);
  },

  // 跳转裁切页（封面 3:4），确认后回填裁切结果
  openCrop(src) {
    const that = this;
    wx.navigateTo({
      url: `/pages/image-crop/index?mode=cover&src=${encodeURIComponent(src)}`,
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

  // 由微信 privacy-popup 的同意按钮回调：此时微信已记录同意，继续完成刚才被拦下的选图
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

  // 拒绝授权：不影响手动填写衣橱信息
  handlePrivacyDisagree() {
    this.pendingSource = null;
    this.setData({ showPrivacy: false });
  },

  handleNameInput(event) {
    this.setData({ name: event.detail.value });
  },

  handleLocationInput(event) {
    this.setData({ location: event.detail.value });
  },

  handleSave() {
    if (this.saving) return;
    const { id, isEdit, cover, name, location, isShared } = this.data;
    // 名称可留空：留空自动命名「我的衣橱N」；名称允许重复，不做同名拦截
    const resolved = store.resolveWardrobeName(name);
    this.saving = true;
    // 文字先送审；命中违规中止保存，检测异常按放行处理
    security
      .checkTexts(
        [
          { key: 'name', content: resolved.name },
          { key: 'location', content: location }
        ],
        3
      )
      .then((result) => {
        if (result.risky.length) {
          this.saving = false;
          wx.showToast({ title: security.BLOCKED_TIP, icon: 'none' });
          return;
        }
        const trimmedName = resolved.name;
        const cabinet = {
          id: id || this.draftId,
          name: trimmedName,
          location: location.trim() || '未填写位置',
          // 未选封面时留空，前端回落内置默认封面，不写外链
          cover: cover || '',
          isShared
        };
        const saveTask = cover ? store.saveImage(cover) : Promise.resolve('');
        // 封面需上传时展示加载动画，避免重复提交
        if (cover) {
          wx.showLoading({ title: isEdit ? '保存中' : '创建中', mask: true });
        }
        saveTask.then((savedCover) => {
          if (cover) {
            wx.hideLoading();
          }
          cabinet.cover = savedCover || '';
          // 换了封面（或新建）才标记为已按 3:4 处理；编辑时保留原图则沿用旧版本号，交给启动重裁
          const coverUnchanged = isEdit && (savedCover || '') === this.originalCover;
          cabinet.coverVersion = coverUnchanged ? this.originalCoverVersion : 2;
          const pending = !!cabinet.cover && store.isLocalImagePath(cabinet.cover);
          if (isEdit) {
            store.updateCabinet(cabinet);
          } else {
            store.addCabinet(cabinet);
          }
          if (pending) {
            wx.showToast({ title: '已保存，封面未同步', icon: 'none', duration: 1600 });
          } else {
            let tip = '衣橱已添加';
            if (isEdit) {
              tip = '衣橱已更新';
            } else if (this.familyView) {
              tip = '已共享给家人';
            }
            wx.showToast({
              title: tip,
              icon: 'success',
              duration: 800
            });
          }
          setTimeout(() => wx.navigateBack(), pending ? 1200 : 800);
        }).catch((error) => {
          console.error('[AddWardrobe] 保存失败:', error);
          if (cover) {
            wx.hideLoading();
          }
          this.saving = false;
          wx.showToast({ title: '保存失败，请重试', icon: 'none' });
        });
      });
  }
});
