# 我的衣服在哪（衣服在哪）

微信小程序原生实现的数字衣橱：拍照入库、分类检索、搭配一套。当前处于开发阶段，未发布。

## 技术栈

- 微信小程序原生（WXML / WXSS / JS），无构建步骤
- 微信云开发：云数据库 + 云存储 + 云函数
- 组件化：6 个自定义组件，19 个页面，3 个云函数（`submit-feedback`、`family`、`user`）

## 快速开始

1. 用微信开发者工具「导入项目」，目录选择本仓库根目录 `Magic_Wardrobe`（不要选上层目录）。
2. AppID 使用 `wx500501ecd29ba06d`（`project.config.json` 已配置）。
3. 在开发者工具「云开发」面板开通环境，环境 ID 填 `cloud1-d5ghmekgecd229e76`（与 `app.js` 中 `cloudEnv` 一致；如更换环境需同步修改）。
4. 按下文「云开发从零配置」第 2 步创建 6 个集合并设置权限，再部署 3 个云函数。

无需 `npm install`，原生版没有构建依赖。

### 云开发从零配置

1. 开通云开发环境，记录环境 ID，替换 `miniprogram/app.js` 的 `cloudEnv`。
2. 创建集合并设置权限（云开发控制台 → 数据库 → 集合 → 权限设置）：

   | 集合 | 权限 | 用途 |
   | --- | --- | --- |
   | `wardrobe_data` | 仅创建者可读写 | 用户衣橱、搭配、个人资料 |
   | `feedback` | 所有用户不可读写 | 意见反馈，仅云函数可写入 |
   | `families` | 仅管理端可读写 | 家庭共享关系与共享衣橱 |
   | `users` | 仅创建者可读写 | openid 与用户 ID 映射 |
   | `whitelist` | 仅管理端可读写 | 内测白名单，仅云函数可读写 |
   | `counters` | 仅管理端可读写 | 用户 ID 自增发号器 |

3. 客户端首次写入时由云开发自动注入 `_openid`，代码中不手动写入。
4. `store.init()` 使用 `.where({ _openid: '{openid}' })` 只查询本人记录，保证每个微信号仅一条数据。
5. 云存储无需手动建目录，上传时自动创建。

### 云函数部署

1. 右键 `cloudfunctions/submit-feedback` →「上传并部署：云端安装依赖」。
2. 右键 `cloudfunctions/family` →「上传并部署：云端安装依赖」。
3. `family` 云函数带 `config.json` 定时触发器（每天 03:00 清理超过 30 天的删除记录），部署时按提示同步上传触发器；未上传不影响正常使用，只是不会自动清理。
4. 右键 `cloudfunctions/user` →「上传并部署：云端安装依赖」。
5. `user` 云函数用于分配用户 ID（`SIK` + 8 位数字）和读写白名单。管理员判定依赖环境变量，需在云开发控制台 → 云函数 → `user` → 配置 → 环境变量中新增：
   - `ADMIN_OPENIDS`：管理员 openid 列表，多个用英文逗号分隔，例如 `oXXXX1,oXXXX2`。
   未配置时任何人都不具备白名单管理权限，仅保留分配用户 ID 的能力。

### 内容校验

文字在保存前用本地词库校验，命中敏感词时阻止保存并提示「内容不合规，请修改」；图片不做内容审核，仅限制大小与格式，加载失败时各页面自动回落占位图。

1. 词库文件：`miniprogram/data/sensitive-words.js`，按类别分行维护，直接增删词条即可，无需改代码。
2. 匹配前会做归一化：全角转半角、转小写、去掉空格与常见符号，避免用「加 微 信」这类拆字写法绕过。
3. 覆盖范围：单品名称/品牌/备注、衣橱名称/位置、搭配名称、昵称、反馈内容与联系方式、家庭名称。
4. 校验在本地同步完成，不依赖任何外部接口，无需申请内容安全接口或配置消息推送回调。

### 隐私配置

1. 小程序后台 → 设置 → 服务内容声明 → 用户隐私保护指引，声明「相册（仅写入）」「摄像头」等信息用途。
2. `app.json` 已开启 `"__usePrivacyCheck__": true`，`app.js` 注册 `wx.onNeedPrivacyAuthorization`。
3. 首次选图会弹出 `components/privacy-popup`，用户拒绝后仍可手动填写并保存单品。
4. 协议入口位于「我的 → 设置 → 隐私保护指引」，调用 `wx.openPrivacyContract` 打开。

### 用户 ID 与白名单

1. 首次启动时静默调用 `user` 云函数的 `ensureUserId`，由 `counters` 集合自增发号，生成 `SIK` + 8 位数字（如 `SIK00000001`），并写入 `users` 集合与 openid 一一映射。
2. 设置页「我的 ID」展示当前用户 ID，点击可复制。
3. 管理员（openid 命中 `ADMIN_OPENIDS`）在设置页可见「白名单管理」，可按用户 ID 添加或移除白名单。
4. v1.1 功能（批量管理、同步状态与重试、家庭共享、等级成长）默认隐藏，仅白名单用户可见；非白名单用户的入口完全不下发，不展示禁用态。
5. 白名单状态本地缓存 60 秒；无网络且有缓存时沿用缓存，无缓存按非白名单处理。

## 目录结构

```text
Magic_Wardrobe/
├── miniprogram/          # 唯一交付源码
│   ├── app.js            # 云开发初始化、隐私授权监听
│   ├── app.json          # 页面注册、tabBar
│   ├── pages/            # 19 个页面（含新手引导、图片裁切、白名单、关于）
│   ├── components/       # 6 个组件（含隐私弹窗）
│   ├── utils/store.js    # 数据层（本地缓存 + 云端同步）
│   ├── utils/cloud.js    # 用户 ID 与白名单访问控制
│   ├── utils/security.js # 本地内容校验（敏感词匹配）
│   ├── data/             # 示例数据、敏感词库与配置
│   └── assets/           # 图标与图片
├── cloudfunctions/       # 3 个云函数（submit-feedback / family / user）
├── docs/                 # 原有功能文档
├── archive/
│   ├── taro/             # 已归档的 Taro 4 + React 版（不再维护）
│   └── legacy/           # 外层重复配置占位（实际备份见下方）
├── package.json          # 仅保留项目元信息，无依赖
└── project.config.json   # 开发者工具项目配置（appid、miniprogramRoot）
```

## 归档说明（2026-11-20）

产品确定当前只做微信小程序，不做 H5/抖音。Taro 版（原 `src/`、`dist/`、`dist-h5/`、`config/`、`types/`、构建配置）已移入 `archive/taro/`，仅作追溯，不再维护。

原外层目录（`魔法衣橱/` 根目录）的 `project.config.json` 与 `project.private.config.json` 与正式项目配置冲突（appid 为 `wx06bd83454f7bb273`），已删除，备份放在：

```text
Requirements_Decomposer/docs/product/magic-wardrobe/archive/
├── legacy-project.config.json
└── legacy-project.private.config.json
```

归档前状态已打 tag：`v1.0.0-dev`。

## 相关文档

产品评估、PRD、需求迭代表、问题清单统一放在：

```text
Requirements_Decomposer/docs/product/magic-wardrobe/
```

## 待清理

- `node_modules/`（约 746M）为 Taro 版遗留，原生小程序不需要；确认后可删除。
- `.swc/`（约 2.5M）为 Taro 编译缓存，可删除。
- `.pai/` 为本地预览服务日志，可删除。

## 已知问题

见 `Requirements_Decomposer/docs/product/magic-wardrobe/08-software-review.md`，其中 P0 共 4 项：数据冲突、示例数据污染、隐私合规、工程命名统一。
