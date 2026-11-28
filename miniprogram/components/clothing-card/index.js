const { CATEGORY_META } = require('../../utils/category');

Component({
  properties: {
    item: {
      type: Object,
      value: {}
    },
    // 批量模式下的选中态；不影响现有调用
    selected: {
      type: Boolean,
      value: false
    },
    batchMode: {
      type: Boolean,
      value: false
    }
  },

  data: {
    categoryLabel: '',
    categoryIcon: ''
  },

  observers: {
    item(item) {
      if (!item || !item.category) return;
      const meta = CATEGORY_META[item.category];
      this.setData({
        categoryLabel: meta ? meta.label : '',
        categoryIcon: meta ? meta.icon : ''
      });
    }
  },

  methods: {
    handleTap() {
      this.triggerEvent('select', { item: this.data.item });
    },

    handleFavorite() {
      this.triggerEvent('favorite', { item: this.data.item });
    },

    // 图片加载失败：清空当前条目的 image，回落到模板里的无图占位
    handleImageError() {
      console.warn('[ClothingCard] 图片加载失败:', this.data.item.image);
      this.setData({ 'item.image': '' });
    }
  }
});
