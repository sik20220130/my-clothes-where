const store = require('../../utils/store');
const { pickLookCover, FALLBACK_COVER, countLookItems } = require('../../utils/look');
const { greeting, formatMD, weekLabel } = require('../../utils/date');

const AVATAR = '/assets/avatar/default.png';

const QUICK_ENTRIES = [
  { key: 'add', icon: 'camera', label: '拍照收纳' },
  { key: 'wardrobe', icon: 'hanger', label: '我的衣橱' },
  { key: 'outfit', icon: 'sparkle', label: '我的搭配' }
];

// 云端未就绪时的骨架卡数量
const SKELETON_LIST = [0, 1, 2, 3, 4, 5];

Page({
  data: {
    avatar: AVATAR,
    greeting: '',
    todayText: '',
    quickEntries: QUICK_ENTRIES,
    totalCount: 0,
    wardrobeCount: 0,
    lookCards: [],
    isEmpty: true,
    loading: true,
    skeletonList: SKELETON_LIST,
    hasFamily: false,
    activeZone: 'personal'
  },

  onLoad() {
    this.setData({
      greeting: greeting(),
      todayText: `${formatMD()} ${weekLabel()}`
    });
    this.maybeShowOnboarding();
  },

  onShow() {
    this.refresh();
    this.watchCloudReady();
  },

  // 云端数据未就绪时搭配区展示骨架卡，就绪后自动刷新
  watchCloudReady() {
    if (this.readyHooked) return;
    this.readyHooked = true;
    const app = getApp();
    const ready = app.globalData && app.globalData.readyPromise;
    if (ready && typeof ready.then === 'function') {
      ready.then(
        () => this.handleCloudSettled(),
        () => this.handleCloudSettled()
      );
      return;
    }
    this.handleCloudSettled();
  },

  handleCloudSettled() {
    this.cloudSettled = true;
    this.refresh();
  },

  // 首次进入：只要未完成引导就展示教学卡片，不再看单品数量
  maybeShowOnboarding() {
    if (this.onboardingChecked) return;
    this.onboardingChecked = true;
    const app = getApp();
    const ready = app.globalData && app.globalData.readyPromise;
    const check = () => {
      if (store.isOnboardingNeeded()) {
        wx.navigateTo({ url: '/pages/onboarding/index' });
      }
    };
    if (ready && typeof ready.then === 'function') {
      ready.then(check, check);
      return;
    }
    setTimeout(check, 300);
  },

  refresh() {
    if (store.isCloudReady()) {
      this.cloudSettled = true;
    }
    const state = store.getState();
    // 封面解析覆盖两区，家庭搭配引用本人个人单品时也能取到图
    const items = store.getLookPickerItems();
    // 首页只展示已标记喜欢的搭配
    const lookCards = store
      .getSortedLooks()
      .filter((look) => look.favorite === true)
      .map((look) => ({
        id: look.id,
        name: look.name,
        favorite: true,
        cover: pickLookCover(look, items),
        itemCount: countLookItems(look, items).validCount,
        syncState: look.syncState
      }));

    this.setData({
      avatar: (state.profile && state.profile.avatar) || AVATAR,
      totalCount: state.items.length,
      wardrobeCount: state.wardrobes.length,
      lookCards,
      isEmpty: state.items.length === 0 && state.looks.length === 0,
      hasFamily: state.hasFamily === true,
      activeZone: state.activeZone || 'personal',
      loading: !this.cloudSettled
    });
  },

  // 首页与衣橱页共用全局视图，切换后全站同步
  switchZone(event) {
    const zone = event.currentTarget.dataset.zone;
    if (!this.data.hasFamily || zone === this.data.activeZone) return;
    store.setActiveZone(zone);
    this.refresh();
  },

  handleQuickEntry(event) {
    const key = event.currentTarget.dataset.key;
    if (key === 'add') {
      this.goAdd();
      return;
    }
    if (key === 'wardrobe') {
      this.goWardrobe();
      return;
    }
    this.goOutfitTab();
  },

  goAdd() {
    wx.navigateTo({ url: '/pages/add-clothing/index' });
  },

  goLook(event) {
    wx.navigateTo({ url: `/pages/outfit-detail/index?id=${event.detail.id}` });
  },

  handleFavorite(event) {
    store.toggleLookFavorite(event.detail.id);
    this.refresh();
  },

  // 头像文件失效（如违规被移除）时回落默认头像
  handleAvatarError() {
    if (this.data.avatar !== AVATAR) {
      this.setData({ avatar: AVATAR });
    }
  },

  // 封面加载失败：降级到本地兜底封面
  handleCoverError(event) {
    const id = event.detail.id;
    this.setData({
      lookCards: this.data.lookCards.map((card) =>
        card.id === id ? Object.assign({}, card, { cover: FALLBACK_COVER }) : card
      )
    });
  },

  goOutfitTab() {
    wx.switchTab({ url: '/pages/outfit/index' });
  },

  // 统计条「查看全部」：切到衣橱并恢复「全部」筛选
  goWardrobe() {
    const app = getApp();
    app.globalData.wardrobeFilter = '__all__';
    wx.switchTab({ url: '/pages/wardrobe/index' });
  },

  goMine() {
    wx.switchTab({ url: '/pages/mine/index' });
  }
});
