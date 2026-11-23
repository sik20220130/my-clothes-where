const store = require('../../utils/store');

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
    const id = options && options.id;
    if (!id) return;
    const cabinet = store.getCabinet(id);
    if (!cabinet) return;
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

  chooseImage(event) {
    const source = event.currentTarget.dataset.source;
    if (this.choosing) return;
    this.choosing = true;
    const that = this;
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      sourceType: [source],
      sizeType: ['compressed'],
      success(res) {
        that.choosing = false;
        if (res.tempFiles && res.tempFiles.length > 0) {
          // 选图后必须进入裁切页，不允许跳过直接上传
          that.openCrop(res.tempFiles[0].tempFilePath);
        }
      },
      fail(error) {
        that.choosing = false;
        console.error('[AddWardrobe] 选择照片失败:', error);
        wx.showToast({ title: '未获取到照片，将使用默认封面', icon: 'none' });
      }
    });
  },

  // 跳转裁切页（封面 15:8），确认后回填裁切结果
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

  // open-type="agreePrivacyAuthorization" 点击后微信会自动放行原接口，这里只需关闭弹窗
  handlePrivacyAgree() {
    getApp().globalData.privacyResolve = null;
    this.setData({ showPrivacy: false });
  },

  // 拒绝授权：不影响手动填写衣橱信息
  handlePrivacyDisagree() {
    getApp().resolvePrivacy(false);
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
    // 名称可留空：留空自动命名「我的衣橱N」，重名（忽略大小写与首尾空格）拦截
    const resolved = store.resolveWardrobeName(name, id);
    if (!resolved.ok) {
      wx.showToast({ title: '已存在同名衣橱', icon: 'none' });
      return;
    }
    this.saving = true;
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
      const pending = !!cabinet.cover && store.isLocalImagePath(cabinet.cover);
      if (isEdit) {
        store.updateCabinet(cabinet);
      } else {
        store.addCabinet(cabinet);
      }
      if (pending) {
        wx.showToast({ title: '已保存，封面未同步', icon: 'none', duration: 1600 });
      } else {
        wx.showToast({
          title: isEdit ? '衣橱已更新' : '衣橱已添加',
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
  }
});
