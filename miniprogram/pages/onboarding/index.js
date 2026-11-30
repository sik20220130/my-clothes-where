const store = require('../../utils/store');

// 引导卡片：截图位于 assets/onboarding，均为不含状态栏、导航栏和 tabBar 的 720×660 页面截图
const CARDS = [
  {
    type: 'home',
    page: '首页',
    shot: 'shot-home.jpg',
    title: '一眼看到衣橱概况',
    desc: '喜欢的搭配会出现在这里，点卡片直接进详情。'
  },
  {
    type: 'wardrobe',
    page: '衣橱',
    shot: 'shot-wardrobe.jpg',
    title: '分类收纳，一搜就到',
    desc: '按分类、季节筛选，输入名称、品牌或颜色，几秒找到想穿的那件。'
  },
  {
    type: 'look',
    page: '搭配',
    shot: 'shot-look.jpg',
    title: '喜欢的搭配，都在这里',
    desc: '点右下角「+」新建一套搭配，点卡片可以查看详情。'
  },
  {
    type: 'studio',
    page: '搭配工坊',
    shot: 'shot-studio.jpg',
    title: '搭好一套，直接出门',
    desc: '把常穿的单品组合成搭配保存下来，早上打开就能照着穿。'
  },
  {
    type: 'lookDetail',
    page: '搭配详情',
    shot: 'shot-look-detail.jpg',
    title: '一套搭配，件件看清',
    desc: '封面、包含的每件单品和备注都在一起，还能随时更换封面。'
  },
  {
    type: 'mine',
    page: '我的',
    shot: 'shot-mine.jpg',
    title: '衣橱越满，等级越高',
    desc: '这里能管理衣橱、邀请家人共享，喜欢的单品也集中在这里。'
  }
];

Page({
  data: {
    cards: CARDS,
    current: 0,
    lastIndex: CARDS.length - 1,
    statusBarHeight: 20,
    skipRight: 40,
    preview: false
  },

  onLoad(options) {
    let statusBarHeight = 20;
    let skipRight = 40;
    try {
      const info = wx.getWindowInfo ? wx.getWindowInfo() : wx.getSystemInfoSync();
      statusBarHeight = info.statusBarHeight || 20;
      // 跳过按钮放在胶囊按钮左侧，避免被遮挡
      if (wx.getMenuButtonBoundingClientRect) {
        const menu = wx.getMenuButtonBoundingClientRect();
        skipRight = Math.max((info.windowWidth || 375) - menu.left + 8, 40);
      }
    } catch (error) {
      console.error('[Onboarding] 读取窗口信息失败:', error);
    }
    this.setData({
      statusBarHeight,
      skipRight,
      preview: !!(options && options.preview === '1')
    });
  },

  handleSwiperChange(event) {
    this.setData({ current: event.detail.current });
  },

  handleNext() {
    if (this.data.current >= this.data.lastIndex) {
      this.handleStart();
      return;
    }
    this.setData({ current: this.data.current + 1 });
  },

  // 跳过：视为完成，写入标记后关闭
  handleSkip() {
    if (!this.data.preview) {
      store.completeOnboarding();
    }
    this.close();
  },

  // 开始使用：写入完成标记并进入首页
  handleStart() {
    if (!this.data.preview) {
      store.completeOnboarding();
    }
    this.close();
  },

  close() {
    if (getCurrentPages().length > 1) {
      wx.navigateBack();
      return;
    }
    wx.switchTab({ url: '/pages/index/index' });
  }
});
