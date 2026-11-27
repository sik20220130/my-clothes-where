// ============================================
// 本地内容校验（不依赖外部接口）
// 文字：保存前本地匹配敏感词，命中即阻止保存
// 图片：无法本地审核，页面已有大小与格式拦截，
//       加载失败时各页面自动回落占位图
// ============================================
const { SENSITIVE_WORDS } = require('../data/sensitive-words');

const BLOCKED_TIP = '内容不合规，请修改';
// 全角字符转半角，便于统一匹配
const FULL_WIDTH = /[\uFF01-\uFF5E]/g;
// 匹配前剔除空白与常见符号，防止用空格、符号拆字绕过
const NOISE = /[\s\u3000~!@#$%^&*()\-_+=|\\[\]{};:'",.<>/?`·，。！？、：；“”‘’（）【】《》…—]/g;

function normalize(text) {
  return String(text == null ? '' : text)
    .replace(FULL_WIDTH, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .toLowerCase()
    .replace(NOISE, '');
}

const NORMALIZED_WORDS = SENSITIVE_WORDS.map((word) => normalize(word)).filter(Boolean);

function isRisky(content) {
  const normalized = normalize(content);
  if (!normalized) return false;
  return NORMALIZED_WORDS.some((word) => normalized.indexOf(word) >= 0);
}

// items 支持 ['文本'] 或 [{ key, content }]；返回结构与云端一致，页面无需改动
function checkTexts(items) {
  const list = (Array.isArray(items) ? items : [])
    .map((item, index) => {
      const isObject = item && typeof item === 'object';
      const content = isObject ? item.content : item;
      return {
        key: String((isObject && item.key) || index),
        content: String(content == null ? '' : content)
      };
    })
    .filter((item) => item.content.trim());

  const risky = list
    .filter((item) => isRisky(item.content))
    .map((item) => ({ key: item.key }));

  return Promise.resolve({ risky });
}

module.exports = {
  BLOCKED_TIP,
  checkTexts
};
