const access = require('../../utils/cloud');

// 用户 ID 规则：SIK + 8~9 位数字（兼容历史账号）
const USER_ID_PATTERN = /^SIK\d{8,9}$/;

function formatDate(timestamp) {
  const value = Number(timestamp);
  if (!value) return '';
  const date = new Date(value);
  const pad = (num) => (num < 10 ? `0${num}` : `${num}`);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

Page({
  data: {
    keyword: '',
    searching: false,
    searchResult: null,
    note: '',
    adding: false,
    list: [],
    loading: true,
    emptyText: '还没有添加白名单用户'
  },

  onLoad() {
    if (access.getCachedAccess().isAdmin) {
      this.loadList();
      return;
    }
    // 冷启动缓存未就绪时先向云端确认，避免管理员被误拦截
    access.refreshAccess().then(() => {
      if (access.getCachedAccess().isAdmin) {
        this.loadList();
        return;
      }
      this.deny();
    });
  },

  deny() {
    wx.showToast({ title: '无权限', icon: 'none' });
    setTimeout(() => wx.navigateBack(), 800);
  },

  loadList() {
    this.setData({ loading: true });
    access
      .listWhitelist()
      .then((data) => {
        const list = (data.list || []).map((row) => ({
          userId: row.userId,
          note: row.note || '',
          dateText: formatDate(row.createdAt)
        }));
        this.setData({ list, loading: false });
      })
      .catch((error) => {
        console.error('[Whitelist] 加载失败:', error);
        this.setData({ loading: false });
        wx.showToast({
          title: error.code === 'FORBIDDEN' ? '无权限' : '加载失败，请稍后重试',
          icon: 'none'
        });
      });
  },

  handleKeywordInput(event) {
    this.setData({ keyword: event.detail.value, searchResult: null });
  },

  handleNoteInput(event) {
    this.setData({ note: event.detail.value });
  },

  handleSearch() {
    if (this.data.searching) return;
    const userId = (this.data.keyword || '').trim().toUpperCase();
    if (!userId) {
      wx.showToast({ title: '请输入用户 ID', icon: 'none' });
      return;
    }
    if (!USER_ID_PATTERN.test(userId)) {
      wx.showToast({ title: '用户 ID 为 SIK + 8~9 位数字', icon: 'none' });
      return;
    }
    this.setData({ searching: true, searchResult: null });
    access
      .findUser(userId)
      .then((data) => {
        this.setData({
          searching: false,
          searchResult: { userId: data.userId, inWhitelist: data.inWhitelist === true }
        });
      })
      .catch((error) => {
        this.setData({ searching: false });
        const message =
          error.code === 'NOT_FOUND'
            ? '未找到该用户'
            : error.code === 'INVALID_ID'
              ? '用户 ID 为 SIK + 8~9 位数字'
              : '查询失败，请稍后重试';
        wx.showToast({ title: message, icon: 'none' });
      });
  },

  handleAdd() {
    const result = this.data.searchResult;
    if (!result || result.inWhitelist || this.data.adding) return;
    this.setData({ adding: true });
    access
      .addWhitelist(result.userId, (this.data.note || '').trim())
      .then(() => {
        this.setData({ adding: false, note: '', keyword: '', searchResult: null });
        wx.showToast({ title: '已加入白名单', icon: 'none' });
        this.loadList();
      })
      .catch((error) => {
        this.setData({ adding: false });
        const message =
          error.code === 'DUPLICATE'
            ? '该用户已在白名单'
            : error.code === 'NOT_FOUND'
              ? '未找到该用户'
              : error.code === 'INVALID_ID'
                ? '用户 ID 格式不正确'
                : '添加失败，请稍后重试';
        wx.showToast({ title: message, icon: 'none' });
      });
  },

  handleRemove(event) {
    const { id } = event.currentTarget.dataset;
    if (!id || this.removing) return;
    this.removing = true;
    const that = this;
    wx.showModal({
      title: '移除白名单',
      content: '将取消该用户的白名单资格',
      confirmText: '移除',
      confirmColor: '#f53f3f',
      success(res) {
        if (!res.confirm) {
          that.removing = false;
          return;
        }
        access
          .removeWhitelist(id)
          .then(() => {
            that.removing = false;
            wx.showToast({ title: '已移除', icon: 'none' });
            that.loadList();
          })
          .catch((error) => {
            that.removing = false;
            console.error('[Whitelist] 移除失败:', error);
            wx.showToast({ title: '移除失败，请稍后重试', icon: 'none' });
          });
      },
      fail() {
        that.removing = false;
      }
    });
  }
});
