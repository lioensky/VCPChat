# 应用功能模块（Feature）

可选的大块应用功能位于 `modules/<目录>/`，并以目录内的 `feature.json` 作为唯一契约清单。聊天核心与宿主加载器（`modules/appFeatures.js`）仅通过清单发现并装配功能，不在核心源码、`package.json` 脚本或 CI 流程中硬编码具体功能名称。移除功能目录，或在插件管理器「Feature 应用功能模块」分区停用对应项（状态持久化于 `<AppData>/features.json`），下次启动时该功能的自定义协议、主进程入口、preload 接口与主窗口渲染入口即整体不加载。

当前随仓库内置三大应用功能模块：

| 功能名称 (`name`) | 显示名称 | 模块目录 | 核心职责 |
| --- | --- | --- | --- |
| `DeskPet` | 桌宠 | `modules/deskpet/` | 桌面形象宿主（Live2D、网格立绘、Codex 精灵、差分立绘与头像）、流式回复气泡、元音口型 TTS、语音唤醒与桌面工具审批 |
| `MessageImage` | 消息图片 | `modules/messageImage/` | 单条或多选消息实时排版预览、离屏 `BrowserWindow` + CDP 光栅化拼接长图与模板分页 PNG 导出 |
| `WarpedFieldAtlas` | 双曲场图 | `modules/warpedFieldAtlas/` | 独立双曲场可视化窗口，只读代理后端 `WarpedFieldAtlas` 插件数据，呈现 RiverMemo V5 全景场、查询邻域与分步检索回放 |

---

## `feature.json` 清单契约

```json
{
  "manifestVersion": "1.0.0",
  "name": "Example",
  "displayName": "示例",
  "version": "1.0.0",
  "description": "插件管理器里显示的说明",
  "pluginType": "feature",
  "main": "index.js",
  "renderer": "Examplemodules/mainWindow/index.js",
  "schemes": [
    {
      "scheme": "vcp-example",
      "privileges": { "standard": true, "secure": true, "supportFetchAPI": true }
    }
  ],
  "scripts": {
    "install": ["scripts/example/setup.cjs"],
    "package": ["scripts/example/setup.cjs", "--strict"]
  },
  "tests": ["tests/example.test.mjs"],
  "defaultEnabled": true
}
```

| 字段 | 必填 | 校验规则与运行时语义 |
| --- | --- | --- |
| `name` | 是 | 字母开头，匹配 `/^[A-Za-z][\w.-]{0,63}$/`，全局唯一；用于 `<AppData>/features.json` 启停记录、构建过滤与日志标识 |
| `displayName` | 否 | 插件管理器展示的友好名称 |
| `version` / `description` | 否 | 版本号与插件管理器功能摘要 |
| `pluginType` | 否 | 固定标识 `"feature"` |
| `main` | 是 | 主进程入口路径（相对功能目录，禁止越出该功能目录）；导出 `register(host)`，可选返回 `{ dispose() }` |
| `renderer` | 否 | 主窗口渲染层 ES Module 入口（相对仓库根目录，须为项目内 `.js` 文件）；导出 `install(context)` |
| `schemes` | 否 | 自定义特权协议数组；在 `app.whenReady()` 前由加载器合并调用一次 `protocol.registerSchemesAsPrivileged` |
| `scripts` | 否 | 构建生命周期钩子（`install` / `package`），值为传给 `node` 的参数数组，首项须为项目内 `.js` / `.cjs` / `.mjs` 脚本 |
| `tests` | 否 | 相对仓库根目录的测试文件列表，由 `npm run test:features` 聚合执行 |
| `defaultEnabled` | 否 | 默认启用状态，缺省为 `true`（显式设为 `false` 时默认停用） |

清单解析失败或字段越界的功能模块会附带 `error` 原因展示在插件管理器列表中，运行时跳过协议登记、模块加载与构建脚本执行。

---

## 运行时生命周期与宿主挂点

```mermaid
sequenceDiagram
    participant Main as "main.js · appFeatures"
    participant Preload as "preloads/core/registry.js"
    participant Hooks as "modules/hostHooks.js"
    participant FeatMain as "modules/<dir>/index.js"
    participant Renderer as "modules/renderer/appFeatures.js"

    Main->>Main: "读取 <AppData>/features.json 计算 active 集合"
    Main->>Main: "registerSchemes(protocol) + installIpc(ipcMain)"
    Preload->>Main: "sendSync('app-features:inactive-folders')"
    Preload->>Preload: "跳过未启用目录的 preloadApi.js"
    Main->>FeatMain: "主窗口就绪后 registerAll(host)"
    FeatMain->>Hooks: "hooks.on(...) 挂载主进程扩展点"
    Renderer->>Main: "invoke('app-features:renderer-entries')"
    Renderer->>Renderer: "动态 import(renderer) 并调用 install(context)"
    Main->>FeatMain: "退出时逆序 await disposeAll()"
```

1. **`app` 就绪前协议与 IPC 预装**：`main.js` 创建 `createAppFeatures({ projectRoot, appDataRoot })`，依据启动时刻的 `<AppData>/features.json`（格式 `{ "disabled": [name] }`）锁定当次会话的 `active` 列表，一次性合并登记自定义特权协议并安装 `app-features:renderer-entries` 与 `app-features:inactive-folders` 通道。运行期切换启停仅改写 `features.json` 并返回 `restartRequired`，重启后生效。
2. **Preload 角色裁剪**：`preloads/core/registry.js` 自动扫描 `modules/<目录>/preloadApi.js`。窗口 preload 初始化时同步查询 `app-features:inactive-folders`，将停用功能的 `preloadApi.js` 排除在 `contextBridge` 暴露面之外。
3. **主进程装配（`registerAll(host)`）**：主窗口建立后，加载器逐个加载启用功能的 `main` 并传入共享 `host`（含 `hooks`、`tts`、`mainWindow`、`projectRoot`、`appDataRoot`、`agentDir`、`readSettings`、`historyQueue`、`submitTopicMessage`、`agentOps` 及专属 `host.feature: { name, dir }`）。单个功能抛错仅记录错误日志，不阻断核心或其他功能。
4. **类型化宿主钩子（`modules/hostHooks.js`）**：核心业务通过静态冻结的 `HOOKS` 表暴露扩展点，无挂载者时为零开销空操作，处理函数异常自动隔离：
   - `collect`（聚合返回数组）：`chat:system-append`（向单聊注入动态系统提示词片段）、`tray:menu-items`（注入托盘菜单项）。
   - `emit`（单向事件广播）：`chat:runtime-changed`、`chat:request-start`、`chat:stream-payload`、`tools:result`、`tray:refresh`。
   - `emitAsync`（顺序异步等待）：`agent:removed`（删除助手目录前清理关联状态）。
   - `every`（布尔门禁协商）：`tts:speak`（跨窗口朗读互斥仲裁）、`tray:update-menu`（托盘菜单状态原地刷新）。
5. **主窗口渲染层装配与逆序回收**：`modules/renderer/appFeatures.js` 查询本次实际激活且声明了 `renderer` 的条目，动态 `import` 并执行 `install(context)`；应用退出时 `disposeAll()` 按注册逆序等待各功能返回的 `dispose()` 完成句柄、窗口与监听释放。

---

## 构建、测试与隔离边界

`scripts/app-features.cjs` 直接扫描所有合法 `feature.json`（不受本地 `features.json` 启停状态影响，停用功能同样参与构建与测试校验）：

```bash
# postinstall 阶段执行各功能的 scripts.install
node scripts/app-features.cjs install

# 打包前（pack / dist）执行各功能的 scripts.package，任一失败即中止打包
node scripts/app-features.cjs package

# 先运行宿主契约测试，再运行全部（或指定名称）功能的 tests
npm run test:features
node scripts/app-features.cjs test DeskPet
```

`tests/app-features.test.mjs` 静态守护核心与可选功能的解耦边界：核心代码与 `package.json` 的 `scripts` 不直接 `require` / `import` 具体功能目录或写入功能专名（`docs/`、`tests/` 等白名单目录除外）。新增可选功能需要宿主能力配合时，统一在 `modules/hostHooks.js`、设置扩展（Settings Extensions）或前端贡献注册表（`VCPContributions` / 命令注册表）上扩充通用挂点。

---

## 内置功能模块

### 1. `DeskPet`（桌宠）

- **目录与入口**：清单 `modules/deskpet/feature.json`，主进程入口 `modules/deskpet/index.js`，主窗口渲染入口 `DeskPetmodules/mainWindow/index.js`，preload 接口 `modules/deskpet/preloadApi.js`。
- **协议与构建钩子**：声明特权协议 `vcp-deskpet://`（`standard`、`secure`、`supportFetchAPI`）承载本地模型与内置资产隔离加载；`install` 与 `package` 钩子调用 `scripts/deskpet/fetch-cubism-core.cjs` 获取与校验 Live2D Cubism Core 5.x。
- **宿主集成与回收**：`register(host)` 通过 `host.hooks` 挂载 `chat:system-append`（动态模型能力提示词）、`chat:request-start` / `chat:stream-payload`（流式气泡与情绪同步）、`tools:result`、`agent:removed`、`tts:speak`（与主窗口 TTS 互斥仲裁）及 `tray:menu-items` / `tray:update-menu`；`dispose()` 统一摘除全部钩子、关闭所有桌宠透明窗口并落盘偏好状态。
- **延伸阅读**：Live2D 渲染、内置 Nova / Codex 精灵资产与 Cubism Core 安装见 [`./deskpet-live2d-v1.md`](./deskpet-live2d-v1.md)；模型动态表情与动画控制协议见 [`./deskpet-model-controls.md`](./deskpet-model-controls.md)；后台语音唤醒（KWS）多进程管线见 [`./deskpet-voice-wake.md`](./deskpet-voice-wake.md)；交互细节总览见 [`../DeskPetmodules/README.md`](../DeskPetmodules/README.md)。

### 2. `MessageImage`（消息图片）

- **目录与入口**：清单 `modules/messageImage/feature.json`，主进程入口 `modules/messageImage/index.js`，主窗口渲染入口 `modules/messageImage/renderer/index.js`，`chat` 角色 preload 接口 `modules/messageImage/preloadApi.js`。
- **交互与实时排版**：在主聊天窗口通过命令注册表挂载 `message-menu.` 前缀菜单项（右键消息「复制为图片」或「多选」拼接长图）。预览面板支持实时调整宽度（含按手机满屏阅读字号 8～22 px 反向换算排版宽度）、留白、清晰度倍率、主题底色或透明背景，并可独立开关工具调用、思考过程与消息时间，或对回复中的 HTML 卡片执行局部隐藏、段落截取与撤销。设置仅在成功输出后持久化。
- **同源排版与离屏光栅化**：预览与成图共用 `modules/messageImage/captureDocument.mjs` 导出的纯自包含函数组 `CAPTURE_FUNCTIONS`——预览阶段运行在禁脚本的隔离 `iframe` 内，导出 PNG 时由 `modules/messageImage/captureEngine.js` 注入单个按空闲时长自动回收的离屏 `BrowserWindow`（配合 `modules/messageImage/captureSession.js` 隔离会话），经 CDP 精确设备缩放比与 `Page.captureScreenshot(captureBeyondViewport)` 分片光栅化后由 `modules/messageImage/stitch.js` / `modules/messageImage/pagePlan.js` 合成长图或按 `001.png` 编号落盘多页模板文件夹。
- **安全门禁与生命周期**：`message-image:render`、`message-image:abort` 与 `message-image:output` 三个 IPC 通道均由 `createApplicationSenderGuard` 校验主聊天窗口来源，并在编码解码前校验 PNG IHDR 头与总像素预算（`MAX_PIXELS` 及多页 128 MB 上限）。预览开启期间持有消息离屏防回收锁，关闭预览或执行 `dispose()` 时释放锁、移除 IPC 并销毁离屏渲染引擎。

### 3. `WarpedFieldAtlas`（双曲场图）

- **目录与入口**：清单 `modules/warpedFieldAtlas/feature.json`，主进程入口 `modules/warpedFieldAtlas/index.js`，主窗口贡献入口 `modules/warpedFieldAtlas/renderer/index.js`，独立窗口页面 `modules/warpedFieldAtlas/renderer/window.html`，preload 接口 `modules/warpedFieldAtlas/preloadApi.js`。
- **入口挂载与独立窗口**：主窗口渲染侧通过 `window.nextUiApps.register` 向右栏「应用」注册内部应用 `warped-field-atlas`；点击时调用 `warped-field-atlas:open` 唤起或聚焦独立的无边框 `utility` 角色窗口（`1440×900`），并即刻收起右侧临时挂载页，不在主窗口留存空标签。
- **后端只读代理与来源门禁**：渲染层连接策略为 `connect-src 'none'`，不接触 VCP 服务器地址或 `vcpApiKey`。所有数据经主进程附加 `Bearer` 鉴权后向 VCPToolBox 后端插件 `/api/plugins/WarpedFieldAtlas/*` 发起受限请求：
  - `warped-field-atlas:get`（向 `chat` 与 `utility` 角色开放，校验主窗口或场图窗口 `mainFrame`）：严格按正则白名单 `ROUTE` 放行 `/status`、`/messages`、`/field/tag` 与 `/field/chunk` 全景快照、节点详情及半径邻域查询（可选 `scope=diary` 过滤纯思维簇节点）。
  - `warped-field-atlas:replay-diaries` 与 `warped-field-atlas:replay`（仅限 `utility` 角色且由 `isAtlasSender` 锁定为场图 `window.html` 主框架）：分别转发 `GET /diaries` 与 `POST /replay`（查询文本上限 500 字符、日记本名上限 200 字符，90 秒超时），失败时仅返回主进程预置提示语，不向前端透传原始异常正文。
- **可视化能力与回收**：涵盖全景双曲圆盘视图（观察 Tag 与日记片段在曲率圈层中的分布）、查询邻域与半径名次迁移视图，以及带倍速、单步与阶段筛选的 RiverMemo V5 检索回放播放器。`dispose()` 移除全部 4 个 IPC 处理器并关闭活跃的 `atlasWindow`。

可选的大块功能放在 `modules/<目录>/`，目录里有 `feature.json`。核心只认这份清单，不 require、不 import 功能的任何文件，也不在 `package.json`、CI 里写具体功能的名字。删掉目录，或者在插件管理器「Feature 应用功能模块」里停用，下次启动它就完全不在了。现在只有一个功能：桌宠（`modules/deskpet/`）。

## feature.json

```json
{
  "manifestVersion": "1.0.0",
  "name": "Example",
  "displayName": "示例",
  "version": "1.0.0",
  "description": "插件管理器里显示的说明",
  "pluginType": "feature",
  "main": "index.js",
  "renderer": "Examplemodules/mainWindow/index.js",
  "schemes": [{ "scheme": "vcp-example", "privileges": { "standard": true } }],
  "scripts": {
    "install": ["scripts/example/setup.cjs"],
    "package": ["scripts/example/setup.cjs", "--strict"]
  },
  "tests": ["tests/example.test.mjs"],
  "defaultEnabled": true
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | 是 | 字母开头，`[A-Za-z0-9_.-]`，最长 64。启停状态和日志都用它，不能和别的功能重名 |
| `main` | 是 | 主进程入口，相对功能目录，不能跑出目录。导出 `register(host)`，返回 `{ dispose() }`（可省） |
| `renderer` | 否 | 主窗口一侧的 ES module，相对项目根目录。导出 `install(context)` |
| `schemes` | 否 | 自定义协议，app ready 之前和其他功能的一起登记（Electron 只认最后一次调用） |
| `scripts` | 否 | 构建钩子：`install`（`npm install` 之后）和 `package`（`npm run pack` / `dist` 之前）。值是 node 的参数，第一项必须是项目里的 `.js` / `.cjs` / `.mjs` |
| `tests` | 否 | `npm run test:features` 要跑的测试，相对项目根目录 |
| `defaultEnabled` | 否 | 默认 `true` |

不合格的清单会在插件管理器里列出来并显示原因，但不会被加载，也不会跑它的脚本。

## 运行时

1. **app ready 之前**：`main.js` 创建加载器（`modules/appFeatures.js`），按 `<AppData>/features.json`（`{ "disabled": [name] }`）算出这次启用哪些功能，登记它们的协议，并装好 IPC。
2. **preload**：`preloads/core/registry.js` 自动收 `modules/<目录>/preloadApi.js`。主窗口的 preload 启动时同步问主进程 `app-features:inactive-folders`，停用功能的 preloadApi 不暴露，页面上也就没有这些 API。
3. **主窗口建好以后**：`registerAll(host)` 逐个 require `main` 并调用 `register(host)`。`host` 包括 `hooks`（`modules/hostHooks.js`）、`tts`、`mainWindow`、`projectRoot`、`appDataRoot`、`agentDir`、`readSettings`、`historyQueue`、`agentOps`，以及 `host.feature`（自己的 `name` 和 `dir`）。某个功能抛错只记日志，不影响核心和其他功能。
4. **主窗口页面**：`modules/renderer/appFeatures.js` 拿到这次真的加载了的功能列表，import 它们的 `renderer` 并调用 `install(context)`。
5. **退出**：按加载的相反顺序调用 `dispose()`。

启停只改状态文件，重启后生效。

## 构建和测试

`scripts/app-features.cjs` 读清单（不看启停状态，停用的功能照样构建、测试）：

```bash
node scripts/app-features.cjs install
```

```bash
node scripts/app-features.cjs package
```

```bash
npm run test:features
```

`test` 先跑功能系统本身的测试（加载器、主进程钩子、设置扩展、审批事件），再跑各功能声明的 `tests`。`node scripts/app-features.cjs test DeskPet` 只跑一个功能的测试。`package` 里任一功能失败，打包就停止。

## 边界

`tests/app-features.test.mjs` 检查核心代码和 `package.json` 的 scripts 里没有功能的名字。新功能要接入核心时，先在 `hostHooks`、设置扩展这类通用接口上加挂点，不要在核心里写针对某个功能的分支。
### 消息图片

在主聊天窗口右键消息，选择「复制为图片」，或用「多选」将几条消息按原顺序拼成长图。长图在预览里实时排版，调整设置当场重排，复制或保存时才生成 PNG。预览中可调整宽度、留白和清晰度，分别保留工具调用、思考过程和消息时间；宽度选「按字号」时，按图片铺满手机屏幕后正文显示的大小（8～22 px）换算排版宽度；背景可选主题底色或透明；回复里 HTML 内容的卡片可在预览上直接移除或只留一段，并可撤销。模板分页仍先生成预览，再保存同一组 PNG。成功输出后记住设置；取消不覆盖上一次选择。

预览与成图共用 `modules/messageImage/captureDocument.mjs` 里的排版函数：预览放在不执行脚本的 iframe 里，成图时由 `captureEngine.js` 注入离屏窗口。修改排版只改这一处，函数不能引用模块内的其他变量。

功能位于 `modules/messageImage/`。可选功能可通过命令注册表提供 `message-menu.` 前缀的菜单项；停用消息图片后，不注册其命令或导出接口。消息在预览期间不会被离屏回收，关闭预览即释放。
