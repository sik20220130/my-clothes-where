// ============================================
// 等级成长：按衣橱内现有单品数计算，最多十档
// 删除单品后数量减少，等级会相应回落；示例数据同样计入衣橱数量
// ============================================

const LEVELS = [
  { level: 1, title: '收纳新手', min: 0 },
  { level: 2, title: '整理学徒', min: 5 },
  { level: 3, title: '衣橱入门', min: 10 },
  { level: 4, title: '收纳达人', min: 20 },
  { level: 5, title: '分类能手', min: 30 },
  { level: 6, title: '衣橱管家', min: 45 },
  { level: 7, title: '收纳专家', min: 60 },
  { level: 8, title: '穿搭巧手', min: 80 },
  { level: 9, title: '衣橱大师', min: 110 },
  { level: 10, title: '穿搭魔法师', min: 150 }
];

// 返回当前等级、称号、下一级与还差件数
function getLevel(count) {
  const total = Math.max(0, Number(count) || 0);
  let current = LEVELS[0];
  LEVELS.forEach((entry) => {
    if (total >= entry.min) current = entry;
  });
  const nextLevel = LEVELS.find((entry) => entry.min > total) || null;
  return {
    level: current.level,
    title: current.title,
    count: total,
    next: nextLevel ? nextLevel.level : 0,
    nextTitle: nextLevel ? nextLevel.title : '',
    nextMin: nextLevel ? nextLevel.min : 0,
    remain: nextLevel ? nextLevel.min - total : 0,
    isMax: !nextLevel
  };
}

module.exports = { LEVELS, getLevel };
