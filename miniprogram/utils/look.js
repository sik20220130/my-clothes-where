// 搭配封面取图规则（R19 / R20）
// 优先级：自定义封面 > 裙装 > 外套 > 上衣 > 裤装 > 鞋履 > 包袋 > 配饰 > 兜底封面
// 自动取到的单品图只用于展示，不写回 look.cover

const FALLBACK_COVER = '/assets/demo/outfit-cover.png';
const COVER_PRIORITY = ['dress', 'outer', 'top', 'bottom', 'shoes', 'bag', 'accessory'];

function pickLookCover(look, items) {
  if (look && typeof look.cover === 'string' && look.cover) {
    return look.cover;
  }
  const byId = new Map((items || []).map((item) => [item.id, item]));
  const owned = ((look && look.itemIds) || [])
    .map((id) => byId.get(id))
    .filter((item) => item && item.image);
  for (let i = 0; i < COVER_PRIORITY.length; i += 1) {
    const matched = owned.find((item) => item.category === COVER_PRIORITY[i]);
    if (matched) return matched.image;
  }
  return owned.length > 0 ? owned[0].image : FALLBACK_COVER;
}

module.exports = {
  FALLBACK_COVER,
  COVER_PRIORITY,
  pickLookCover
};
