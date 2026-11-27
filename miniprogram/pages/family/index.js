const store = require('../../utils/store');
const access = require('../../utils/cloud');
const security = require('../../utils/security');

const DEFAULT_AVATAR = '/assets/avatar/default.png';
const DEFAULT_COVER = '/assets/wardrobe/default-cover-34.png';
const ROLE_TEXT = { owner: '管理员', member: '成员' };

Page({
  data: {
    loading: true,
    family: null,
    isOwner: false,
    members: [],
    wardrobes: [],
    sharedCount: 0,
    showPrivacy: false
  },

  onLoad(query) {
    // 家庭共享属于 1.1，非白名单用户即使从分享链接进入也静默返回
    const cached = access.getCachedAccess();
    if (!cached.whitelisted) {
      this.blocked = true;
      const pages = getCurrentPages();
      if (pages.length > 1) {
        wx.navigateBack();
      } else {
        wx.switchTab({ url: '/pages/index/index' });
      }
      return;
    }
    // 从分享链接进入时带上的邀请码，加载完成后自动填入
    this.pendingCode = (query && query.code) || '';
  },

  onShow() {
    if (this.blocked) return;
    // 每次进入都先向云端核对成员关系（本地可能没有归属），再拉取最新共享数据
    store
      .syncFamilyMembership()
      .then(() => this.refreshData())
      .catch(() => null)
      .then(() => this.load(true));
  },

  onPullDownRefresh() {
    this.refreshData()
      .catch(() => null)
      .then(() => this.load(true))
      .then(() => wx.stopPullDownRefresh());
  },

  // 拉取失败时保留当前展示并提示，不清空本地数据
  refreshData() {
    return store.refreshFamilyData().catch((error) => {
      console.error('[Family] 拉取家庭数据失败:', error);
      wx.showToast({ title: '加载失败，请稍后重试', icon: 'none' });
      return false;
    });
  },

  onShareAppMessage() {
    const family = this.data.family;
    const code = family && family.inviteCode;
    return {
      title: code
        ? `邀请你加入「${family.name}」共享衣橱`
        : '一起来整理家庭衣橱吧',
      path: code ? `/pages/family/index?code=${code}` : '/pages/family/index'
    };
  },

  // 拉取家庭信息并同步共享数据；skipRefresh 用于调用方已经拉取过家庭数据的场景
  load(skipRefresh) {
    return store
      .getFamilyInfo()
      .then((family) =>
        skipRefresh
          ? family
          : store
              .refreshFamilyData()
              .catch(() => null)
              .then(() => family)
      )
      .then((family) => {
        const view = family
          ? {
              loading: false,
              family,
              isOwner: family.role === 'owner',
              members: (family.members || []).map((member) =>
                Object.assign({}, member, {
                  avatar: member.avatar || DEFAULT_AVATAR,
                  nickname: member.nickname || '家庭成员',
                  roleText: ROLE_TEXT[member.role] || '成员'
                })
              )
            }
          : { loading: false, family: null, isOwner: false, members: [] };
        this.setData(view, () => {
          this.refreshWardrobes();
          if (!family && this.pendingCode && !this.promptedShare) {
            this.promptedShare = true;
            this.handleJoin(this.pendingCode);
          }
        });
      })
      .catch((error) => {
        console.error('[Family] 获取家庭信息失败:', error);
        this.setData({ loading: false });
        wx.showToast({ title: error.message || '加载失败，请稍后重试', icon: 'none' });
      });
  },

  // 共享衣橱列表来自家庭区，与当前全局视图无关
  refreshWardrobes() {
    const state = store.getFamilyZoneState();
    const counts = {};
    state.items.forEach((item) => {
      counts[item.wardrobeId] = (counts[item.wardrobeId] || 0) + 1;
    });
    // 共享衣橱区只展示已共享的衣橱，未共享的不出现在家庭页
    const wardrobes = state.wardrobes
      .filter((cabinet) => cabinet.isShared === true)
      .map((cabinet) =>
        Object.assign({}, cabinet, {
          cover: cabinet.cover || DEFAULT_COVER,
          count: counts[cabinet.id] || 0,
          // 共享开关：管理员或衣橱所有者本人可见
          canToggle: store.canToggleWardrobeShare(cabinet)
        })
      );
    this.setData({
      wardrobes,
      sharedCount: wardrobes.filter((cabinet) => cabinet.isShared === true).length
    });
  },

  // 头像文件失效（如违规被移除）时回落默认头像
  handleAvatarError(event) {
    const openid = event.currentTarget.dataset.openid;
    this.setData({
      members: this.data.members.map((member) =>
        member.openid === openid ? Object.assign({}, member, { avatar: DEFAULT_AVATAR }) : member
      )
    });
  },

  // 封面文件失效时回落默认封面
  handleCoverError(event) {
    const id = event.currentTarget.dataset.id;
    this.setData({
      wardrobes: this.data.wardrobes.map((cabinet) =>
        cabinet.id === id ? Object.assign({}, cabinet, { cover: DEFAULT_COVER }) : cabinet
      )
    });
  },

  // 创建家庭：现有个人数据整体成为家庭数据
  handleCreate() {
    if (this.busy) return;
    const that = this;
    wx.showModal({
      title: '创建家庭',
      editable: true,
      placeholderText: '给家庭起个名字，如：我的家',
      confirmText: '创建',
      cancelText: '取消',
      success(res) {
        if (!res.confirm) return;
        const name = (res.content || '').trim();
        if (!name) {
          wx.showToast({ title: '请填写家庭名称', icon: 'none' });
          return;
        }
        if (Array.from(name).length > 12) {
          wx.showToast({ title: '家庭名称最多 12 个字', icon: 'none' });
          return;
        }
        // 家庭名称先送审；命中违规中止创建，检测异常按放行处理
        security.checkTexts([{ key: 'name', content: name }], 1).then((result) => {
          if (result.risky.length) {
            wx.showToast({ title: security.BLOCKED_TIP, icon: 'none' });
            return;
          }
          that.runBusy('正在创建…', () => store.createFamily(name), '家庭已创建');
        });
      }
    });
  },

  // 加入家庭：会清空本机个人数据，需先预览家庭名称再二次确认
  handleJoin(prefillCode) {
    if (this.busy) return;
    const that = this;
    const preset = typeof prefillCode === 'string' ? prefillCode : '';
    wx.showModal({
      title: '加入家庭',
      editable: true,
      content: preset,
      placeholderText: '输入 6 位家庭邀请码',
      confirmText: '下一步',
      cancelText: '取消',
      success(res) {
        if (!res.confirm) return;
        const code = (res.content || '').trim().toUpperCase();
        if (!code) {
          wx.showToast({ title: '请输入邀请码', icon: 'none' });
          return;
        }
        that.previewAndJoin(code);
      }
    });
  },

  // 先预览家庭名称与人数，确认后再真正加入
  previewAndJoin(code) {
    const that = this;
    wx.showLoading({ title: '正在校验…', mask: true });
    store
      .previewFamily(code)
      .then((preview) => {
        wx.hideLoading();
        wx.showModal({
          title: '确认加入',
          content: `加入「${preview.name}」？加入后可查看并共同整理家人共享的衣橱，你自己的衣橱仍保留在「我的衣橱」`,
          confirmText: '确认加入',
          cancelText: '再想想',
          success(next) {
            if (!next.confirm) return;
            that.runBusy('正在加入…', () => store.joinFamily(code), '已加入家庭');
          }
        });
      })
      .catch((error) => {
        wx.hideLoading();
        console.error('[Family] 邀请码校验失败:', error);
        wx.showToast({ title: error.message || '邀请码无效', icon: 'none' });
      });
  },

  // 统一处理带 loading 的异步操作，失败时展示服务端返回文案
  runBusy(loadingText, task, successText) {
    this.busy = true;
    wx.showLoading({ title: loadingText, mask: true });
    task()
      .then(() => {
        wx.hideLoading();
        this.busy = false;
        wx.showToast({ title: successText, icon: 'success' });
        this.load();
      })
      .catch((error) => {
        wx.hideLoading();
        this.busy = false;
        console.error('[Family] 操作失败:', error);
        wx.showToast({ title: error.message || '操作失败，请稍后重试', icon: 'none' });
      });
  },

  handleCopy() {
    const family = this.data.family;
    if (!family || !family.inviteCode) {
      wx.showToast({ title: '邀请码暂不可用', icon: 'none' });
      return;
    }
    wx.setClipboardData({
      data: family.inviteCode,
      success() {
        wx.showToast({ title: '邀请码已复制', icon: 'none' });
      },
      // 隐私协议未声明剪切板等异常时给出提示，避免点击无反馈
      fail(error) {
        console.error('[Family] 复制邀请码失败:', error);
        wx.showToast({ title: '复制失败，请长按邀请码手动复制', icon: 'none' });
      }
    });
  },

  // 邀请码过期后由管理员刷新
  handleRefreshInvite() {
    if (this.busy) return;
    this.runBusy('正在刷新…', () => store.refreshFamilyInvite(), '邀请码已更新');
  },

  handleRemove(event) {
    if (this.busy) return;
    const { openid, name } = event.currentTarget.dataset;
    const that = this;
    wx.showModal({
      title: '移除成员',
      content: `确定将「${name}」移出家庭吗？移出后对方将无法查看共享衣橱，对方共享的衣橱会回到对方自己的衣橱中，需要新的邀请码才能重新加入。`,
      confirmText: '移除',
      confirmColor: '#f53f3f',
      cancelText: '取消',
      success(res) {
        if (!res.confirm) return;
        that.runBusy('正在移除…', () => store.removeFamilyMember(openid), '已移除');
      }
    });
  },

  // 取消共享：管理员或衣橱所有者可操作，二次确认后再提交
  toggleShare(event) {
    if (this.busy) return;
    const id = event.currentTarget.dataset.id;
    const cabinet = this.data.wardrobes.find((item) => item.id === id);
    if (!cabinet || !cabinet.canToggle) {
      wx.showToast({ title: '仅创建者与管理员可设置', icon: 'none' });
      return;
    }
    const that = this;
    wx.showModal({
      title: '取消共享',
      content: `取消共享后，家人将无法再看到「${cabinet.name}」，已录入的单品仍保留在原衣橱中`,
      confirmText: '取消共享',
      confirmColor: '#f53f3f',
      success(res) {
        if (!res.confirm) return;
        that.busy = true;
        store
          .toggleFamilyShare(id)
          .then(() => {
            that.busy = false;
            that.refreshWardrobes();
            wx.showToast({ title: `「${cabinet.name}」已取消共享`, icon: 'none' });
          })
          .catch((error) => {
            that.busy = false;
            console.error('[Family] 切换共享失败:', error);
            wx.showToast({ title: error.message || '设置失败，请稍后重试', icon: 'none' });
          });
      }
    });
  },

  handleLeave() {
    if (this.busy) return;
    const that = this;
    wx.showModal({
      title: '退出家庭',
      content: '退出后将无法查看家人的共享衣橱，你共享到家庭的衣橱会回到你自己的衣橱中，确定退出吗？',
      confirmText: '退出',
      confirmColor: '#f53f3f',
      cancelText: '取消',
      success(res) {
        if (!res.confirm) return;
        that.runBusy('正在退出…', () => store.leaveFamily(), '已退出家庭');
      }
    });
  },

  handleDissolve() {
    if (this.busy) return;
    const that = this;
    wx.showModal({
      title: '解散家庭',
      content: '解散后所有成员将退出，家庭共享衣橱中的数据归你所有，确定解散吗？',
      confirmText: '解散',
      confirmColor: '#f53f3f',
      cancelText: '取消',
      success(res) {
        if (!res.confirm) return;
        that.runBusy('正在解散…', () => store.dissolveFamily(), '家庭已解散');
      }
    });
  },

  showPrivacyPopup() {
    this.setData({ showPrivacy: true });
  },

  handlePrivacyAgree() {
    this.setData({ showPrivacy: false });
  },

  handlePrivacyDisagree() {
    this.setData({ showPrivacy: false });
  }
});
