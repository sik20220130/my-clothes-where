// 搭配卡片：封面（4:5）+ 名称 + 右上角爱心（R19 / R20）
// 首页与搭配列表共用，保证两处爱心与封面样式一致
Component({
  properties: {
    look: {
      type: Object,
      value: {}
    },
    // 搭配列表显示单品件数，首页只显示名称
    showCount: {
      type: Boolean,
      value: true
    }
  },

  methods: {
    handleTap() {
      this.triggerEvent('select', { id: this.data.look.id });
    },

    handleFavorite() {
      this.triggerEvent('favorite', { id: this.data.look.id });
    },

    // 封面加载失败：由页面降级到本地兜底封面，避免破图
    handleCoverError() {
      this.triggerEvent('covererror', { id: this.data.look.id });
    }
  }
});
