// 分类 / 场景 / 季节 / 颜色 常量
const CATEGORY_LIST = [
  { key: 'all', label: '全部' },
  { key: 'top', label: '上衣' },
  { key: 'bottom', label: '下装' },
  { key: 'dress', label: '裙装' },
  { key: 'outer', label: '外套' },
  { key: 'shoes', label: '鞋履' },
  { key: 'bag', label: '包包' },
  { key: 'accessory', label: '配饰' }
];

const CATEGORY_META = {
  top: { label: '上衣', icon: 'top' },
  bottom: { label: '下装', icon: 'bottom' },
  dress: { label: '裙装', icon: 'dress' },
  outer: { label: '外套', icon: 'outer' },
  shoes: { label: '鞋履', icon: 'shoes' },
  bag: { label: '包包', icon: 'bag' },
  accessory: { label: '配饰', icon: 'accessory' }
};

// 搭配槽位（R44）：下装含裙装、包包独立成槽、配饰最多 3 件
const SLOT_LIST = [
  { key: 'top', label: '上衣', icon: 'top', categories: ['top'] },
  { key: 'bottom', label: '下装', icon: 'bottom', categories: ['bottom', 'dress'] },
  { key: 'outer', label: '外套', icon: 'outer', categories: ['outer'] },
  { key: 'bag', label: '包包', icon: 'bag', categories: ['bag'] },
  { key: 'shoes', label: '鞋履', icon: 'shoes', categories: ['shoes'] },
  { key: 'accessory', label: '配饰', icon: 'accessory', categories: ['accessory'], multiple: true, max: 3 }
];

// 由单品分类推导所属搭配槽位，历史搭配按分类实时归位
function getSlotKeyForCategory(category) {
  const slot = SLOT_LIST.find((current) => current.categories.indexOf(category) >= 0);
  return slot ? slot.key : '';
}

const SCENE_META = {
  work: { label: '通勤' },
  date: { label: '约会' },
  casual: { label: '休闲' },
  travel: { label: '度假' },
  sport: { label: '运动' }
};

const SCENE_LIST = [
  { key: 'all', label: '全部' },
  { key: 'work', label: '通勤' },
  { key: 'date', label: '约会' },
  { key: 'casual', label: '休闲' },
  { key: 'travel', label: '度假' },
  { key: 'sport', label: '运动' }
];

const SEASON_LIST = ['春', '夏', '秋', '冬'];

// 17 色定稿色板（R45）：「花色」使用四色斜向渐变，其余为纯色
const COLOR_OPTIONS = [
  { name: '白', hex: '#ffffff' },
  { name: '米白', hex: '#f2e8d8' },
  { name: '浅灰', hex: '#c9c9ce' },
  { name: '深灰', hex: '#6c6c72' },
  { name: '黑', hex: '#1e1e22' },
  { name: '驼色', hex: '#c9a57c' },
  { name: '咖色', hex: '#7a5230' },
  { name: '牛仔蓝', hex: '#5b7fa6' },
  { name: '藏青', hex: '#2c3b5a' },
  { name: '红', hex: '#c23b33' },
  { name: '酒红', hex: '#7c2437' },
  { name: '粉', hex: '#efa6ba' },
  { name: '橙', hex: '#de8b45' },
  { name: '黄', hex: '#e6c45a' },
  { name: '绿', hex: '#4f7d5c' },
  { name: '紫', hex: '#8a6fb0' },
  {
    name: '花色',
    hex: 'linear-gradient(135deg, #c23b33 0%, #5b7fa6 33%, #e6c45a 66%, #4f7d5c 100%)',
    gradient: true
  }
];

// 单品关键词匹配（衣橱页搜索与搭配画板选品搜索共用）：
// 名称、颜色、品牌、季节任一字段包含关键词即命中；整串作为一个关键词、不区分大小写；
// 季节为数组时逐项包含匹配，非字符串项忽略；关键词为空视为命中
function matchItemKeyword(item, keyword) {
  const kw = String(keyword == null ? '' : keyword).trim().toLowerCase();
  if (!kw) return true;
  const seasons = Array.isArray(item.seasons) ? item.seasons : [];
  return [item.name, item.color, item.brand].concat(seasons).some(
    (value) => typeof value === 'string' && value.toLowerCase().indexOf(kw) >= 0
  );
}

module.exports = {
  CATEGORY_LIST,
  CATEGORY_META,
  SLOT_LIST,
  getSlotKeyForCategory,
  SCENE_META,
  SCENE_LIST,
  SEASON_LIST,
  COLOR_OPTIONS,
  matchItemKeyword
};
