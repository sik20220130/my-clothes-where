const access = require('../../utils/cloud');

// R48：管理员意见反馈查看，全流程只读
const TYPE_CHIPS = [
  { key: '', label: '全部' },
  { key: 'bug', label: '问题报错' },
  { key: 'suggestion', label: '功能建议' },
  { key: 'other', label: '其他' }
];
const TYPE_TEXT = { bug: '问题报错', suggestion: '功能建议', other: '其他' };
const MISSING = '—';

function pad(num) {
  return num < 10 ? `0${num}` : `${num}`;
}

// 统一 yyyy-MM-dd HH:mm，缺失显示「—」
function formatTime(timestamp) {
  const value = Number(timestamp);
  if (!value) return MISSING;
  const date = new Date(value);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

// 设备信息：机型 / 系统 / 基础库版本，逐项缺失显示「—」
function buildDeviceText(systemInfo) {
  const info = systemInfo || {};
  const model = info.model || MISSING;
  const system = info.system || MISSING;
  const sdk = info.SDKVersion || MISSING;
  if (model === MISSING && system === MISSING && sdk === MISSING) return MISSING;
  return `${model} / ${system} / ${sdk}`;
}

function toView(row) {
  return {
    id: row.id,
    type: row.type,
    typeText: TYPE_TEXT[row.type] || '其他',
    content: row.content || '',
    contact: row.contact || '',
    image: row.image || '',
    timeText: formatTime(row.createdAt),
    appVersion: row.appVersion || MISSING,
    deviceText: buildDeviceText(row.systemInfo)
  };
}

Page({
  data: {
    chips: TYPE_CHIPS,
    activeType: '',
    list: [],
    loading: true,
    loadingMore: false,
    hasMore: false,
    error: false,
    denied: false,
    showDetail: false,
    detail: null,
    imageError: false
  },

  onLoad() {
    // 请求序号：快速切换筛选时只认最后一次结果
    this.requestSeq = 0;
    if (access.getCachedAccess().isAdmin) {
      this.loadFirst();
      return;
    }
    // 冷启动缓存未就绪时先向云端确认，避免管理员被误拦截
    access.refreshAccess().then(() => {
      if (access.getCachedAccess().isAdmin) {
        this.loadFirst();
        return;
      }
      this.deny();
    });
  },

  deny() {
    this.setData({ loading: false, denied: true });
    wx.showToast({ title: '没有访问权限', icon: 'none' });
    setTimeout(() => wx.navigateBack(), 1200);
  },

  onPullDownRefresh() {
    this.loadFirst().then(() => wx.stopPullDownRefresh());
  },

  onReachBottom() {
    if (this.data.denied || this.data.loading || this.data.loadingMore || !this.data.hasMore) {
      return;
    }
    this.loadMore();
  },

  handleTypeChange(event) {
    const key = event.currentTarget.dataset.key || '';
    // 已选中的 chip 再次点击不取消选中
    if (this.data.activeType === key) return;
    this.setData({ activeType: key });
    this.loadFirst();
  },

  handleRetry() {
    this.loadFirst();
  },

  loadFirst() {
    return this.fetch(0);
  },

  loadMore() {
    return this.fetch(this.data.list.length);
  },

  fetch(offset) {
    const seq = ++this.requestSeq;
    const first = offset === 0;
    this.setData(first ? { loading: true, error: false } : { loadingMore: true });
    return access
      .listFeedback(this.data.activeType, offset)
      .then((data) => {
        if (seq !== this.requestSeq) return;
        const rows = (data.list || []).map(toView);
        // 记录本次成功加载对应的筛选，用于失败回滚
        this.loadedType = this.data.activeType;
        this.setData({
          list: first ? rows : this.data.list.concat(rows),
          hasMore: data.hasMore === true,
          loading: false,
          loadingMore: false,
          error: false
        });
      })
      .catch((error) => {
        if (seq !== this.requestSeq) return;
        if (error.code === 'FORBIDDEN') {
          this.deny();
          return;
        }
        this.setData({ loading: false, loadingMore: false });
        if (!first) {
          // 加载更多失败不清空已加载列表
          wx.showToast({ title: '网络不可用，请稍后重试', icon: 'none' });
          return;
        }
        if (this.data.list.length) {
          // 切换筛选失败：保留已加载数据，回滚到上一次成功的筛选并提示
          this.setData({ activeType: this.loadedType || '' });
          wx.showToast({ title: '网络不可用，请稍后重试', icon: 'none' });
          return;
        }
        this.setData({ error: true });
      });
  },

  openDetail(event) {
    const item = this.data.list[event.currentTarget.dataset.index];
    if (!item) return;
    this.setData({ showDetail: true, detail: item, imageError: false });
    // 打开时向服务端确认记录仍存在，并刷新截图临时链接
    access
      .feedbackDetail(item.id)
      .then((data) => {
        if (!this.data.showDetail || !data.item) return;
        this.setData({ detail: toView(data.item), imageError: false });
      })
      .catch((error) => {
        if (error.code === 'NOT_FOUND') {
          this.setData({ showDetail: false, detail: null });
          wx.showToast({ title: '该反馈已不存在', icon: 'none' });
          this.loadFirst();
          return;
        }
        if (error.code === 'FORBIDDEN') {
          this.setData({ showDetail: false, detail: null });
          this.deny();
        }
      });
  },

  closeDetail() {
    this.setData({ showDetail: false, detail: null, imageError: false });
  },

  noop() {},

  previewShot() {
    const detail = this.data.detail;
    if (!detail || !detail.image) return;
    // 关闭预览后仍停留在详情弹层
    wx.previewImage({ current: detail.image, urls: [detail.image] });
  },

  handleShotError() {
    this.setData({ imageError: true });
  },

  retryShot() {
    const detail = this.data.detail;
    if (!detail) return;
    access
      .feedbackDetail(detail.id)
      .then((data) => {
        if (!this.data.showDetail || !data.item) return;
        this.setData({ detail: toView(data.item), imageError: false });
        if (!data.item.image) {
          wx.showToast({ title: '截图加载失败，点击重试', icon: 'none' });
        }
      })
      .catch(() => {
        wx.showToast({ title: '截图加载失败，点击重试', icon: 'none' });
      });
  }
});
