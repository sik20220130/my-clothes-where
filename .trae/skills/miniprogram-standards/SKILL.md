---
name: "miniprogram-standards"
description: "WeChat Mini Program engineering standards: structure, lifecycle, data access, performance, assets, release checks. Invoke when creating/refactoring pages, components, configs, or before release."
---

# 微信小程序开发规范

适用于本仓库（微信原生框架 + 云开发）的工程级规范。写代码前先对照本文件，提交前跑「自检清单」。

## 1. 技术边界（硬约束）

- 只使用微信原生框架（WXML / WXSS / JS / JSON），不使用 Taro、uni-app 等跨端框架。
- 只使用微信原生能力与云开发能力，不引入任何第三方 SDK、CDN、外链图片或第三方接口。
- 不实现 AI 相关功能；不记录衣服穿着次数。
- 业务数据统一存于云数据库，页面不直连 `wx.cloud`（见第 4 节）。

## 2. 目录与命名

```
miniprogram/
├── app.js / app.json / app.wxss
├── pages/<page-name>/index.{wxml,wxss,js,json}
├── components/<component-name>/index.{wxml,wxss,js,json}
├── utils/            # store.js / category.js / date.js 等纯逻辑
├── data/             # 演示数据
├── assets/           # 本地图片，按用途分目录
└── sitemap.json
```

- 目录名一律 kebab-case（`add-clothing`、`wardrobe-manage`）。
- 页面/组件入口文件固定 `index.wxml|wxss|js|json`，不出现 `page.js`、`main.js` 等别名。
- 新增页面必须同时：建目录、写 4 个文件、在 `app.json.pages` 注册、确认导航入口存在且标题与页面内容不重复。
- 变量 / 方法 camelCase；常量 UPPER_SNAKE_CASE；内部私有方法加 `_` 前缀或约定放在文件底部。
- 每个文件只承担一件事；工具函数进 `utils/`，不要复制粘贴到多个页面。

## 3. 页面与组件生命周期

- `onLoad` 只解析参数、做一次性初始化；`onShow` 负责刷新数据（用户从其他页返回必须看到最新状态）。
- `onUnload` 清理定时器、取消订阅、置空大对象引用，避免页面实例泄漏。
- 异步回调返回时页面可能已卸载：回调内先用 `this._alive` 或判断关键 data 是否存在再 `setData`。
- 组件必须声明 `"component": true`；需要复用全局 `mw-icon` 等 app.wxss 样式时，在组件 json 中加 `"styleIsolation": "apply-shared"`。
- 组件通过 `properties` 接收数据、`triggerEvent` 向上通知，不直接操作父页面 data。
- 页面跳转统一用 `wx.navigateTo` / `wx.switchTab`（tabBar 页）/ `wx.navigateBack`；跳 tabBar 页禁止 `navigateTo`。

## 4. 数据访问唯一入口

- 页面与组件只通过 `utils/store.js` 读写业务数据，禁止直接调用 `wx.cloud.database()`、`wx.getStorageSync` 操作业务集合。
- 读：`store.getState()` / `store.getItem()` 等同步方法，保证渲染逻辑简单可预测。
- 写：`store.addItem / updateItem / removeItem / saveLook ...`，由 store 内部完成「本地缓存即时写入 + 云数据库异步同步」。
- 页面不得自行拼接云同步逻辑；确需新增能力时，在 store 中新增方法并保持同步读 + 异步写的双写模型。
- 数据字段以需求包 `02-data-contract.md` 为准，新增字段必须同步更新归一化函数（`normalizeState` / `normalizeItem`），对旧数据做默认值兜底。

## 5. 性能

- `setData` 只传变化字段，单次数据量控制在合理范围；循环内禁止 `setData`，先聚合再一次性提交。
- 长列表使用 `wx:key`（用稳定业务 id，不用 index），必要时分页 / 虚拟列表。
- 图片：优先本地 `assets/`，单张 ≤200KB；用户图片走裁切 + 压缩后再上传；列表使用 `mode="aspectFill"` 并给定宽高，避免布局抖动。
- 主包 / 单个分包 ≤2MB，全部分包合计 ≤30MB；新增资源前先看现有资源能否复用。
- 避免在 `onPageScroll` 中做重计算；动画优先 CSS（≤300ms）。

## 6. 资源与配置

- 图片一律本地化（`assets/avatar`、`assets/demo`、`assets/inspiration`、`assets/wardrobe`、`assets/tabbar`），禁止 `picsum.photos` 等外链。
- 主题色、tabBar、导航栏颜色在 `app.json` / `app.wxss` 统一定义，页面内不硬编码新的品牌色。
- 云环境 ID、集合名、Storage key 集中定义在 `utils/store.js` 顶部常量，不在页面里散落。
- 隐私授权：涉及相册 / 相机等接口，先调用统一的隐私判断方法，未同意才弹隐私弹窗；弹窗「同意」按钮使用原生 `open-type="agreePrivacyAuthorization"`，不得绕过。

## 7. 错误处理与日志

- 所有 `wx.*` 异步接口必须写 `fail`（或 `catch`），向用户给可理解的 Toast / 弹窗，禁止静默失败。
- 日志统一 `console.error('[模块名] 描述:', error)`，便于在开发者工具过滤。
- 降级策略：云同步失败时本地数据必须可用；图片上传失败保留本地路径并标记 `syncState: 'pending'`，不得阻塞保存。
- 不吞异常；确实可忽略的情况要写明原因注释。

## 8. 兼容性与发布前自检

- 新 API 先确认基础库版本要求；用 `wx.canIUse` 做降级。
- `mask-image` 必须同时写 `-webkit-mask-image` 与 `mask-image`。
- 安全区适配：底部固定元素使用 `env(safe-area-inset-bottom)`。
- 提交前逐项自检：
  1. `node --check` 全部 JS、JSON 可解析；
  2. 新增页面已在 `app.json` 注册且有入口；
  3. 无 emoji 功能图标、无外链图片、无第三方依赖；
  4. 模拟器逐页走通：首页 → 衣橱 → 搭配 → 我的 → 各详情页；
  5. 控制台无 error；
  6. 断网 / 首次启动 / 空数据三种状态可用；
  7. 文档（`docs/` 内当日编号文档）同步更新；
  8. 执行强制代码审查（`miniprogram-dev-workflow` 第 5 节），未审查不得汇报为已完成。

## 9. Git

- 提交前先与用户确认分支与账号，并确认代码审查已通过。
- 提交信息用中文，格式 `<type>: <主题>`（feat / fix / refactor / docs / style / chore）。
- 只提交本次相关内容，禁止顺手提交无关改动或本地私有配置。
