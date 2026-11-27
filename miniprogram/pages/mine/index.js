const store = require('../../utils/store');
const access = require('../../utils/cloud');
const { LEVELS, getLevel } = require('../../utils/level');

const AVATAR = '/assets/avatar/default.png';

// 等级弹层数据，首次渲染即为可用结构，避免 onShow 前出现空标签
const INITIAL_ROWS = LEVELS.map((row) => ({
  key: row.level,
  label: `Lv.${row.level} ${row.title}`,
  min: row.min,
  active: row.level === 1
}));

const MENU_LIST = [
  { key: 'favorites', icon: 'heart', label: '我喜欢的单品' },
  { key: 'wardrobe', icon: 'hanger', label: '衣橱管理' },
  { key: 'family', icon: 'people', label: '家庭' },
  { key: 'onboarding', icon: 'sparkle', label: '新手引导' },
  { key: 'feedback', icon: 'info', label: '意见反馈' },
  { key: 'settings', icon: 'gear', label: '设置' }
];

// 非白名单用户隐藏家庭共享入口，保持 1.0 的五项菜单
function menuFor(whitelisted) {
  return whitelisted ? MENU_LIST : MENU_LIST.filter((item) => item.key !== 'family');
}

const cachedAccess = access.getCachedAccess();

Page({
  data: {
    avatar: AVATAR,
    nickname: '衣橱主人',
    avatarPending: false,
    summary: '0 件单品 · 0 套搭配',
    // 等级成长与家庭共享属于 1.1，仅白名单用户可见
    whitelisted: cachedAccess.whitelisted,
    menuList: menuFor(cachedAccess.whitelisted),
    level: 1,
    levelTitle: '收纳新手',
    // 等级依据衣橱内现有单品数，删除后随之调整
    itemCount: 0,
    levelProgress: '距下一级还差 5 件',
    levelReachedMax: false,
    levelRows: INITIAL_ROWS,
    levelSheetVisible: false
  },

  onShow() {
    this.loadAccess();
    // 我的页始终按个人口径统计，不随全局视图切换
    const overview = store.getPersonalOverview();
    const profile = overview.profile || {};
    const itemCount = overview.itemCount;
    const info = getLevel(itemCount);
    this.setData({
      avatar: profile.avatar || AVATAR,
      nickname: profile.nickname || '衣橱主人',
      avatarPending: profile.syncState === 'pending',
      summary: `${itemCount} 件单品 · ${overview.lookCount} 套搭配`,
      level: info.level,
      levelTitle: info.title,
      itemCount,
      levelProgress: info.isMax ? '已达最高等级' : `距下一级还差 ${info.remain} 件`,
      levelReachedMax: info.isMax,
      levelRows: LEVELS.map((row) => ({
        key: row.level,
        label: `Lv.${row.level} ${row.title}`,
        min: row.min,
        active: row.level === info.level
      }))
    });
    this.notifyLevelUp(info, overview.levelNotified);
  },

  // 白名单状态：先用缓存渲染，异步刷新后更新入口
  loadAccess() {
    this.applyAccess(access.getCachedAccess());
    access.checkWhitelist(false).then((result) => this.applyAccess(result));
  },

  applyAccess(result) {
    const whitelisted = result.whitelisted === true;
    this.setData({ whitelisted, menuList: menuFor(whitelisted) });
  },

  // 升级轻提示：同一等级只提示一次，Lv1 作为初始等级不提示
  notifyLevelUp(info, notified) {
    if (!this.data.whitelisted) return;
    if (info.level <= 1) return;
    if (info.level <= (Number(notified) || 0)) return;
    store.markLevelNotified(info.level);
    wx.showToast({
      title: `升级到 Lv.${info.level} ${info.title}`,
      icon: 'none',
      duration: 2000
    });
  },

  // 资料区整体可点，进入编辑资料页
  handleProfile() {
    wx.navigateTo({ url: '/pages/profile-edit/index' });
  },

  // 本地头像失效时回落内置默认头像，避免破图
  handleAvatarError() {
    if (this.data.avatar !== AVATAR) {
      this.setData({ avatar: AVATAR });
    }
  },

  openLevelSheet() {
    this.setData({ levelSheetVisible: true });
  },

  closeLevelSheet() {
    this.setData({ levelSheetVisible: false });
  },

  // 阻止弹层内部点击穿透到遮罩
  noop() {},

  handleMenu(event) {
    const key = event.currentTarget.dataset.key;
    if (key === 'favorites') {
      getApp().globalData.wardrobeFilter = '__favorite__';
      wx.switchTab({ url: '/pages/wardrobe/index' });
      return;
    }
    if (key === 'wardrobe') {
      wx.navigateTo({ url: '/pages/wardrobe-manage/index' });
      return;
    }
    if (key === 'family') {
      wx.navigateTo({ url: '/pages/family/index' });
      return;
    }
    if (key === 'onboarding') {
      wx.navigateTo({ url: '/pages/onboarding/index?preview=1' });
      return;
    }
    if (key === 'feedback') {
      wx.navigateTo({ url: '/pages/feedback/index' });
      return;
    }
    wx.navigateTo({ url: '/pages/settings/index' });
  }
});
