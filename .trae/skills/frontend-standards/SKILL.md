---
name: "frontend-standards"
description: "Frontend UI standards: design tokens, rpx layout, icon system, empty states, interaction feedback, WXML/WXSS conventions. Invoke when building or reviewing any page or component UI."
---

# 前端（WXML / WXSS）开发规范

本文件约束视觉与交互实现。所有页面、组件 UI 改动都必须符合本规范；与需求包 `05-wireframes.md` 冲突时以需求包为准。

## 1. 设计 Token（唯一来源）

| 用途 | 值 |
| --- | --- |
| 主色 | `#7b5bd6` |
| 主色浅 | `#a189ec` |
| 成功 | `#3fbf8f` |
| 危险 | `#f53f3f` |
| 主文字 | `#2f2a3d` |
| 次文字 | `#9c95b0` |
| 页面背景 | `#f7f4fc` |
| 卡片背景 | `#ffffff` |
| 柔和分块 | `#f7f3ff` |
| 分割线 | `#eeeaf6` |

- 圆角：小 12rpx / 中 20rpx / 大 24rpx / 胶囊 999rpx。
- 间距：4 的倍数，常用 8 / 12 / 16 / 24 / 32rpx；页面左右内边距 32rpx。
- 字号阶梯（rpx）：22 / 24 / 26 / 28 / 30 / 32 / 34 / 36 / 40 / 48。
- 新增颜色/字号前先在上表找最接近项，禁止随手新增品牌色。

## 2. 布局与单位

- 一律使用 `rpx`（375 设计基准）；仅 1px 发丝线、系统安全区允许 `px` / `env()`。
- 页面根容器 `.page` 负责背景色、左右 padding、底部安全区；页面内不再重复设置背景。
- 底部固定操作栏：`padding-bottom: calc(24rpx + env(safe-area-inset-bottom))`。
- 横向排列优先 `display: flex` + `gap`，少用 float / 绝对定位；图文对齐统一 `align-items: center`。
- 卡片内边距 24–32rpx；卡片之间间距 24rpx；同层级卡片圆角、阴影保持一致。

## 3. 图标体系

- 全站功能图标使用 `app.wxss` 中的 `mw-icon` 体系：内联 SVG + `mask-image` + `background-color: currentColor`。
- 使用方式：`<view class="xxxIcon mw-icon mw-icon-heart"></view>`，颜色由父级或自身 `color` 控制。
- SVG 规格：24×24 viewBox、1.9px 描边、圆角端点、无填充；实心态（如 `mw-icon-heart-fill`）才使用 fill。
- 既有尺寸：分类标签 28rpx、封面按钮 32rpx、槽位图标 56rpx、chips 图标 32rpx、勾选 24rpx、喜欢 30–36rpx。
- 禁止：彩色 emoji 当图标、`♥ ♡ ✓ ✕` 等字符当图标、为换色复制多套图片资源。
- 自定义组件内使用全局图标时，组件 json 必须声明 `"styleIsolation": "apply-shared"`。

## 4. 空态

- 统一使用 `components/empty-state`，不再传 `emoji`。
- `illustration` 枚举：`home-empty` / `wardrobe-empty` / `search-empty` / `outfit-empty` / `item-missing`。
- 文案三段式：标题（≤10 字）+ 描述（一句引导）+ 可选主按钮（2–6 字）。
- 空态插图规格：96×96 画面、160×160 浅紫圆底、主色描边、无渐变无投影。

## 5. 交互规范

- 可点击元素必须有视觉反馈：`hover-class` 或按下态透明度 / 背景变化。
- 点击热区 ≥88rpx × 88rpx；小图标要加大外层容器，不要只让图形可点。
- 表单：输入即校验，非法时给明确提示；保存按钮根据 `canSave` 置灰禁用，防止重复提交。
- 异步操作：进入时按钮 `loading` / 禁用，完成后 Toast（成功用 `success`，提示类用 `none`）。
- 破坏性操作（删除 / 清空）必须先 `wx.showModal` 二次确认，确认按钮文案写清动作，使用危险色。
- 页面跳转带参用 `id`，详情页 `onShow` 重新取数，避免返回后数据不更新。

## 6. WXML 规范

- 列表必须写 `wx:key`，值用业务唯一 id。
- 条件分支优先 `wx:if / wx:elif / wx:else`；互斥状态不要用两个独立 `wx:if`。
- 模板内不写复杂表达式与函数调用，计算放 js；`wxs` 仅在性能确有必要时使用。
- 事件命名 `handleXxx` / `onXxx`，`bindtap` 绑定；需要阻止冒泡用 `catchtap`。
- 事件参数用 `data-*` 传递，禁止在 `data-*` 中传对象（改传 id 再查）。
- 文案直接写中文，不拼接语序会变化的片段；数字与单位之间留空格（如 `12 件单品`）。

## 7. WXSS 规范

- 类名语义化、kebab-case；同一页面/组件内以模块前缀区分（如 `.cabinetCard`、`.slotTab`）。
- 禁止标签选择器（`view {}`）、ID 选择器、内联 `style`（动态尺寸除外）。
- 禁止滥用 `!important`；仅覆盖第三方/内建样式时才允许。
- 优先复用 `app.wxss` 的公共类，不重复定义相同视觉。
- 组件样式默认隔离；需要全局样式时用 `apply-shared`，需要共享组件样式时显式声明。
- 动画 `transition` 控制在 200–300ms，缓动统一 `ease` / `cubic-bezier(0.2, 0.8, 0.2, 1)`。

## 8. 可访问性与文案

- 正文不小于 24rpx，次要说明不小于 22rpx；主文字与背景对比度足够（浅灰字不放在浅灰底上）。
- 图片必须有 `mode` 与尺寸，重要图片缺失时展示占位（本地 `assets/` 图，不用外链）。
- 按钮文案用动词开头、2–6 字；空态描述给出下一步动作。
- 全站中文文案，语气一致，不使用网络缩写与颜文字。

## 9. 自检清单

1. 颜色、字号、圆角是否来自 Token 表；
2. 是否全部 rpx（除发丝线与安全区）；
3. 图标是否 `mw-icon` + `currentColor`，尺寸是否按既有阶梯；
4. 空态是否使用 `empty-state` + 合法枚举；
5. 点击是否有反馈、热区是否 ≥88rpx；
6. 是否无 emoji、无符号字符图标、无外链图片；
7. 底部是否有安全区适配；
8. 组件内使用全局类是否已加 `styleIsolation: apply-shared`；
9. 是否已执行强制代码审查（`miniprogram-dev-workflow` 第 5 节），未审查不得汇报为已完成。
