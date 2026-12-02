// 分享预览（R50）：被分享者通过转发卡片进入的只读页面
// 全程不写入本地或云端数据，不触发登录与白名单校验
const store = require('../../utils/store');
const { CATEGORY_META } = require('../../utils/category');
const { FALLBACK_COVER } = require('../../utils/look');

// 空名显示（名称必填前的历史数据才可能为空）
const EMPTY_NAME = '我的搭配';
// 加载超过该时长仍无结果时展示「加载失败，请重试」，原请求结果返回后仍会正常展示
const SLOW_MS = 1000;

const TEXT = {
  expired: '这套搭配已不存在',
  expiredDesc: '可能是被删除、取消分享或分享已过期。',
  loadFailed: '加载失败，请重试',
  network: '网络不佳，请稍后重试',
  retry: '重新加载',
  missing: '单品已删除'
};

function networkType() {
  return new Promise((resolve) => {
    wx.getNetworkType({
      success: (res) => resolve(res.networkType),
      fail: () => resolve('')
    });
  });
}

// 区分网络异常与读取失败：断网与超时按网络异常处理，其余（含服务端错误）按加载失败
async function failureMessage(error) {
  const message = String((error && error.errMsg) || (error && error.message) || '').toLowerCase();
  const offline = (await networkType()) === 'none';
  if (offline || message.indexOf('timeout') >= 0) {
    return TEXT.network;
  }
  return TEXT.loadFailed;
}

Page({
  data: {
    status: 'loading',
    message: '',
    retryText: '',
    title: '',
    cover: FALLBACK_COVER,
    items: []
  },

  onLoad(options) {
    this.sid = (options && options.sid) || '';
    // 不提供再分享入口
    if (wx.hideShareMenu) wx.hideShareMenu();
    if (!this.sid) {
      this.setData({ status: 'expired' });
      return;
    }
    this.load();
  },

  onUnload() {
    this.seq = (this.seq || 0) + 1;
    if (this.slowTimer) {
      clearTimeout(this.slowTimer);
      this.slowTimer = null;
    }
  },

  // 读取快照：云函数读取失败最多重试 1 次；重复点击「重新加载」时以最后一次请求为准
  load() {
    const seq = (this.seq = (this.seq || 0) + 1);
    this.setData({ status: 'loading', message: '', retryText: '' });
    if (this.slowTimer) clearTimeout(this.slowTimer);
    this.slowTimer = setTimeout(() => {
      this.slowTimer = null;
      if (seq !== this.seq || this.data.status !== 'loading') return;
      this.setData({ status: 'failed', message: TEXT.loadFailed, retryText: TEXT.retry });
    }, SLOW_MS);

    const attempt = (left) => {
      store.callShare('get', { sid: this.sid }).then(
        (data) => {
          if (seq !== this.seq) return;
          this.render(data || {});
        },
        (error) => {
          if (seq !== this.seq) return;
          // 非法或过期的 sid 不重试，直接展示失效态
          if (error && error.code === 'NOT_FOUND') {
            this.setData({ status: 'expired' });
            return;
          }
          if (left > 0) {
            attempt(left - 1);
            return;
          }
          failureMessage(error).then((message) => {
            if (seq !== this.seq) return;
            this.setData({ status: 'failed', message, retryText: TEXT.retry });
          });
        }
      );
    };
    attempt(1);
  },

  render(data) {
    if (this.slowTimer) {
      clearTimeout(this.slowTimer);
      this.slowTimer = null;
    }
    // 不分组：有效单品按快照顺序排在一个网格里，已删除的单品置后
    const source = Array.isArray(data.items) ? data.items : [];
    const valid = [];
    const missing = [];
    source.forEach((item, index) => {
      const ok = item.status === 'ok';
      const meta = CATEGORY_META[item.category];
      const cell = {
        key: String(index),
        missing: !ok,
        name: ok ? item.name : TEXT.missing,
        image: ok ? item.imageUrl : '',
        label: ok && meta ? meta.label : ''
      };
      (ok ? valid : missing).push(cell);
    });

    // 保留原始字段，进入只读单品详情时经 eventChannel 传递
    this.snapshotItems = source;
    this.setData({
      status: 'ready',
      title: data.name || EMPTY_NAME,
      cover: data.coverUrl || FALLBACK_COVER,
      items: valid.concat(missing)
    });
  },

  retry() {
    if (this.data.status === 'loading') return;
    this.load();
  },

  // 封面副本缺失时回落本地兜底封面，不破图
  handleCoverError() {
    if (this.data.cover !== FALLBACK_COVER) {
      this.setData({ cover: FALLBACK_COVER });
    }
  },

  // 单品图副本缺失时展示「单品已删除」占位
  handleItemImageError(event) {
    const key = event.currentTarget.dataset.key;
    this.setData({
      items: this.data.items.map((item) =>
        item.key === key ? Object.assign({}, item, { missing: true, name: TEXT.missing, image: '', label: '' }) : item
      )
    });
  },

  // 只读单品详情：数据经 eventChannel 传递，不写入任何存储
  goItem(event) {
    const key = event.currentTarget.dataset.key;
    const found = this.data.items.find((item) => item.key === key);
    if (!found || found.missing) return;
    const source = this.snapshotItems[key];
    if (!source) return;
    wx.navigateTo({
      url: '/pages/clothing-detail/index?mode=share',
      success(res) {
        res.eventChannel.emit('shareItem', {
          name: source.name,
          image: source.imageUrl,
          category: source.category,
          color: source.color,
          seasons: source.seasons,
          brand: source.brand
        });
      }
    });
  },

  goHome() {
    wx.switchTab({ url: '/pages/index/index' });
  }
});
