# VChat 主窗口与渲染管线架构基线

> 定位：VCPChat 桌面端主进程、主窗口单一布局（`Next Shell`）、Rust `VChat-Core` 协同边界与消息渲染管线的当前权威架构地图。<br>
> 说明：文件名保留历史路径 `docs/next-ui-current-state.md` 以兼容 CI 工作流与跨文档锚点；主窗口早已退役双布局运行时切换，`main.html` 静态锁定唯一规范布局 `data-ui-mode="next"`。

---

## 1. 运行时基线与全局拓扑

VCPChat 运行在 **Electron `^44.0.0`** 之上，主窗口采用 **零前端打包框架（原生 ES Modules + CSS Cascade Layers）+ Rust 本地核心服务（`VChat-Core`）+ 显式生命周期所有者（Named Owners & `LifecycleScope`）** 的多进程分层架构：

- **主窗口单一规范布局**：`main.html` 静态声明 `html[data-ui-mode="next"]`，不存在运行时换壳管理器或双套监听器；历史 `uiMode` 字段仅在 `modules/ui-system/appearance-engine.js` 中作为旧配置文件的只读兼容归一化输入。
- **确定性调度与渲染分离**：单聊与群聊的请求体拼装、上游 LLM SSE 流式消费、工具循环续写、并发排队与 `history.json` 原子落盘全部由独立本地 Rust 进程 **`VChat-Core`（`vcp_chat_data_service`）** 持有；Electron 主进程负责窗口治理、系统级材料供给与子应用 IPC，主窗口渲染器（`renderer.js`）仅订阅核心视图流并专注于低延迟 DOM 投影与交互编排。

```mermaid
flowchart TB
    subgraph MainProc["Electron 主进程 (main.js · ~1633L)"]
        Lifecycle["mainLifecycle.js + launchMarks.js<br/>启动阶段打点与逆序故障隔离回收"]
        WinSvc["windowService.js + preloadPaths.js<br/>窗口注册表 / 置顶钉 / 角色化 Preload"]
        CoreHost["chatCoreHost.js + chatCoreRuntime.js<br/>chatCoreMaterials.js + chatCoreGroup.js<br/>coreHistoryWriter.js"]
        DomainIPC["modules/ipc/* (60+ 处理器)<br/>domainActivator.js 按需领域激活"]
        EmbeddedMgr["embeddedAppSessionManager.js<br/>senderTaskRegistry.js 原生子视图会话"]
    end

    subgraph RustCore["Rust VChat-Core 本地进程 (rust_chat_data_service)"]
        CoreEngine["/v1/chat/submit · /v1/chat/events · /v1/chat/view<br/>上下文拼装 / 上游 SSE / 排队调度 / history.json 唯一写者"]
    end

    subgraph RendererProc["主窗口渲染进程 (main.html + renderer.js · ~1476L)"]
        NextShell["Next Shell 13 控制器 (modules/ui-system/next-shell/*)<br/>顶栏标签 / Overlay 租约 / 启动台 / 搜索 / 账户 / 通知 / 天气"]
        ChatOwners["显式聊天领域 Owners (modules/renderer/mainChat*Owner.js)<br/>mainChatCoreSubscription.js + chatCoreClient.js (16ms 视图帧订阅)"]
        MsgPipeline["消息与流式尾帧管线 (modules/messageRenderer.js · ~1998L)<br/>historyRenderScheduler / contentPipeline / renderWorker / streamTailRenderer / Pretext"]
        SettingsUI["Schema M4/M5 设置与外观系统<br/>modules/settings/* + VCPUI / Web Awesome 3.11.0 离线闭包 + modules/uiux/*"]
        SidePane["工作区右栏宿主 (modules/ui-system/side-pane/*)<br/>文件树 / 代码与 Diff / 终端 / Git / 侧聊 / 浏览器 / 外观 / 立绘"]
    end

    Lifecycle --> WinSvc
    Lifecycle --> CoreHost
    Lifecycle --> DomainIPC
    CoreHost <-->|"HTTP + NDJSON/SSE 本地回环"| CoreEngine
    ChatOwners <-->|"chatAPI (preload.js) 意图与视图流"| CoreHost
    NextShell <-->|"桌面子视图与窗口控制 IPC"| EmbeddedMgr
    SettingsUI <-->|"Revision 差量保存与主题 IPC"| DomainIPC
    SidePane <-->|"sidePaneIpcPolicy 门禁 IPC"| DomainIPC
    ChatOwners --> MsgPipeline
```

---

## 2. 主进程编排与核心服务层（`main.js` + `modules/services/*` + `modules/ipc/*`）

### 2.1 启动生命周期与进程安全网

`main.js`（约 1633 行）作为主进程编排根，配合 `modules/launchMarks.js`、`modules/diagnostics/bootProfile.js` 与 `modules/services/mainLifecycle.js` 管理全生命周期：

- **受管启动与致命证据留存**：在受管启动模式下（携带 `VCPCHAT_BOOTSTRAP_OPERATION_ID` 与 `VCPCHAT_STATE_DIR`），顶层挂载 `uncaughtExceptionMonitor` 将致命异常落盘为结构化 JSON 诊断证据，同时挂载 `stdout`/`stderr` 的 `EPIPE` 吸收守卫，防止管道断裂击穿主进程。
- **核心恢复与逆序清理**：`modules/services/mainLifecycle.js` 提供 `waitForStableTask(current)` 等待核心重连衍生的恢复链彻底静止，以及 `runCleanupSteps(steps)` 按依赖逆序逐项执行退出清理（单项插件或子服务释放失败仅记入告警列表，不阻断后续数据落盘与子进程回收）。
- **稳定性与快照导出**：`modules/stabilityLog.js` 与 `modules/diagnosticsSnapshot.js` 记录渲染器无响应、进程退出计数与启动时间线，供 `VCPLifecycleInspector.snapshotMain()` 与 `exportMain()` 只读读取（不含消息正文或密钥）。

### 2.2 `VChat-Core` 主进程桥接簇

主进程不包含 JS 流式聊天状态机，而是通过 `modules/services/chatDataService/`（`modules/services/chatDataService/lifecycle.js` 进程监管与指数退避重启、`modules/services/chatDataService/client.js` NDJSON/HTTP 客户端）及以下五个职责单一的桥接服务与 Rust `VChat-Core` 协同（详细线协议见 [`./VChat-Core.md`](./VChat-Core.md)、[`./VChat-Core-Context.md`](./VChat-Core-Context.md) 与 [`./VChat-Core-Group.md`](./VChat-Core-Group.md)）：

| 服务模块 | 核心职责与架构不变量 |
|---|---|
| `modules/services/chatCoreHost.js` | 主进程与 `VChat-Core` 的总枢纽：转发窗口意图（`submit`、`stop`、`withdraw`、`resume`、`confirm-returned`、`history`、`waiting`）；对超时或连接闪断等命运未知的 `submit` 按 `SUBMIT_RETRY_MS`（累计约 90s）幂等重询同一回执；订阅核心事件流以维护话题繁忙态并协调单聊 `prepare`（上下文压缩）握手 |
| `modules/services/chatCoreRuntime.js` | 向 `POST /v1/chat/runtime` 整份推送仅主进程知晓的低频运行态：用户数据根目录、Agent 目录、当前播放曲目、追加系统提示词、话题绑定工程首页以及基于本机 `Date` 二分预计算的 `utcOffsets` 时区偏移表；任一源变更或核心重连后自动重推 |
| `modules/services/chatCoreMaterials.js` | 监听核心事件流中的 `materials` 按需索取请求，按唯一询问凭据 `ask` 去重计算大体积或动态 JS 材料（图像/视频附件 Base64 帧、文档文本、源文件实时引用快照、工作区占位符展开、最新 Canvas 内容、上下文清洗）并回填 `POST /v1/chat/materials`，全程不经过渲染窗口 |
| `modules/services/chatCoreGroup.js` | 群聊无窗口后台闭环：监听核心事件流中的群聊轮次终态（`completed`/`cancelled`/`failed`/`retracted`），直接读取核心写入的 `history.json` 触发群话题自动总结命名，并与 `modules/services/globalJevService.js` 协同发言裁决 |
| `modules/services/coreHistoryWriter.js` | 将主进程侧对会话历史的“读—改—写”编辑转化为携带文件 SHA-256 版本校验的核心 `history` 命令（优先规划为回复进行中亦可安全执行的按 ID `remove`/`upsert`，无法按 ID 表达时回落 `replace`），冲突时自动重试最多 5 次，确保核心始终是 `history.json` 的唯一写者 |

此外，`modules/services/vcpLogConnection.js` 独立管理面向 VCPToolBox 后端的 `VCPLog` WebSocket 实时通知连接、代数（generation）隔离重连与工具状态广播。

### 2.3 窗口治理、角色化 Preload 与按需 IPC 领域激活

- **窗口与原生子视图管理**：`modules/services/windowService.js`、`modules/services/windowAppIds.js`、`modules/services/windowStateService.js`、`modules/services/windowPinService.js` 与 `modules/services/applicationMenus.js` 统一管理主窗口、托盘菜单及 20+ 独立业务子窗口的创建、就绪握手（`WINDOW_READY`）、尺寸持久化和置顶状态；`modules/services/embeddedAppSessionManager.js` 与 `modules/services/senderTaskRegistry.js` 管理内嵌于主窗口标签页的 `WebContentsView` 会话及绑定于 `webContents` 寿命的异步任务（页面导航或 `render-process-gone` 时自动中止释放）。
- **角色化 Preload 最小权限边界**：`preload.js`、`modules/services/preloadPaths.js` 与 `preloads/` 按窗口角色（主窗口 `chatAPI`、`utility` 子应用 `utilityAPI`、内嵌视图等）注入最小化 `contextBridge` API，杜绝无关特权通道跨窗口暴露。
- **IPC 处理器与按需领域激活**：`modules/ipc/` 下 60+ 个领域处理器（如 `modules/ipc/chatHandlers.js`、`modules/ipc/agentHandlers.js`、`modules/ipc/groupChatHandlers.js`、`modules/ipc/settingsHandlers.js`、`modules/ipc/workspaceHandlers.js`、`modules/ipc/projectForgeHandlers.js`、`modules/ipc/gitHandlers.js`、`modules/ipc/terminalHandlers.js`、`modules/ipc/sideChatHandlers.js`、`modules/ipc/humanToolboxHandlers.js`、`modules/ipc/scholarHandlers.js`、`modules/ipc/topicLibraryHandlers.js`、`modules/ipc/musicHandlers.js`、`modules/ipc/mijiaHandlers.js` 等）遵循 `modules/ipc/ipcContracts.js` 通道契约，配合 `modules/ipc/domainActivator.js`、`modules/ipc/senderLifetime.js`、`modules/ipc/stateSubscriptions.js` 与 `modules/ipc/sidePaneIpcPolicy.js` 实现重型服务的懒加载激活、发送者身份校验与窗口销毁自动退订。

---

## 3. 主渲染器组合根与显式 Owner 体系（`renderer.js` + `modules/renderer/*`）

经过主聊天管线重构，`renderer.js`（约 1476 行）不再承载巨石业务逻辑或全局可变状态，而是作为纯粹的 **Composition Root（组合与生命周期装配根）**，将主界面职责拆解为边界清晰、可独立销毁的显式 Owner：

| 模块路径 | 持有领域与生命周期职责 |
|---|---|
| `modules/renderer/mainChatCoreSubscription.js` + `modules/renderer/chatCoreClient.js` | 订阅当前选中话题的 `VChat-Core` `/v1/chat/view` SSE 视图流（16ms 帧节流反压，窗口画完一帧再取下一帧，慢帧由核心自动合并）；驱动流式气泡、排队队列（`modules/renderer/topicAdmissionQueueView.js`）、退回草稿回填、单聊压缩 `prepare` 响应及回复完成副作用（`modules/renderer/chatCoreFinishEffects.js`） |
| `modules/renderer/mainChatSendOwner.js` | 统一持有发送按钮/停止按钮状态机、流式帧活跃指示、发送意图提交与停止命令派发 |
| `modules/renderer/mainChatAttachmentOwner.js` + `modules/renderer/attachmentTransferCoordinator.js` | 持有输入框附件列表、拖拽排序（`modules/renderer/attachmentSortable.js`）、粘贴/选文件摄入管线（`modules/renderer/attachmentIngestPipeline.js`）与跨窗口传输协调 |
| `modules/renderer/mainChatDraftOwner.js` | 持有各话题输入草稿的内存缓存与主进程 `modules/services/composerDraftStore.js` 异步落盘同步 |
| `modules/renderer/mainChatSettingsOwner.js` + `modules/renderer/mainChatSettingsPresentationOwner.js` | 持有渲染端设置快照同步、全局设置弹窗/侧栏设置表单绑定及呈现模式切换响应 |
| `modules/renderer/mainChatThemeOwner.js` | 持有主题样式表切换、壁纸状态同步与明暗模式信号分发 |
| `modules/renderer/mainChatFlowlockOwner.js` | 持有心流锁（Flowlock）倒计时心跳、快捷入锁/退锁状态与自动续写触发 |
| `modules/renderer/ttsSurfaceOwner.js` + `modules/renderer/streamSpeechOwner.js` | 持有 `AudioContext`、流式语音分句朗读队列与会话切换时的音频清理 |
| `modules/renderer/mainChatAuxiliaryEventOwner.js` + `modules/renderer/forwardMessageOwner.js` | 持有跨窗口辅助事件路由、消息转发弹窗与桌面推送消费（`modules/renderer/desktopPushConsumer.js`） |
| `modules/renderer/topicSelectionReadiness.js` | 以代数（generation）令牌协调启动时上次打开助手/话题恢复与用户显式点击切换之间的竞态 |
| `modules/renderer/ownedPreloadSubscription.js` + `modules/renderer/domListenerOwner.js` | 统一收口 `preload` IPC 订阅返回值的释放句柄与主界面 DOM 事件监听器的成对卸载 |

---

## 4. 消息渲染与流式尾帧管线（`modules/messageRenderer.js` + `modules/renderer/*`）

`modules/messageRenderer.js`（约 1998 行）组织了从原始 Markdown / VCP 工具协议文本到高性能增量 DOM 的全套渲染流水线，兼顾长历史秒开、流式高频吞吐与富媒体安全隔离：

1. **会话权威与分帧历史调度**
   - `modules/renderer/renderSessionAuthority.js` 与 `modules/renderer/surfaceTaskOwner.js` 为每次话题切换分配唯一渲染代数，自动丢弃旧会话的迟到异步渲染任务。
   - `modules/renderer/historyRenderScheduler.js`、`modules/renderer/visibilityOptimizer.js` 与 `modules/renderer/floorProjection.js` 协同控制历史消息分批挂载、视口外虚拟化可见性事务（`modules/renderer/messageVisibilityTransaction.js`）与楼层号精确投影。
   - **零重排高度预估**：`modules/renderer/messageLayoutCache.js` 与 `modules/renderer/pretextEstimateQueue.js` 基于 `@chenglou/pretext` 预估算未挂载消息的排版高度，配合 `modules/ui-system/conversation-turn-navigator.js`（左侧提问导航条）与 `modules/ui-system/chat-back-to-bottom.js` 消除长对话滚动跳动。
2. **Markdown / LaTeX / VCP 协议编译与 Worker 卸载**
   - `modules/renderer/contentPipeline.js`、`modules/renderer/contentProcessor.js`、`modules/renderer/markdownPolicy.js`、`modules/renderer/inlineCodeTagGuard.js`、`modules/renderer/inlineDollarMath.js` 与 `modules/renderer/mathRenderer.js` 处理 GFM、代码围栏扫描（`modules/renderer/markdownCodeDomainScanner.js`）与 KaTeX 公式渲染。
   - 重型静态历史编译通过 `modules/renderer/renderWorkerClient.js` 卸载至后台 Web Worker（`modules/renderer/renderWorker.js` / `modules/renderer/renderWorkerRuntime.js`），结果存入容量受控（2500 条 / 64 MiB 上限）的 `modules/renderer/renderTemplateCache.js` 与 `modules/renderer/renderTemplateCompiler.js`。
3. **流式稳定前缀切分与尾帧增量更新**
   - `modules/renderer/streamManager.js` 维护当前活动流的帧缓冲与活动计数。
   - `modules/renderer/streamStableBoundary.js`、`modules/renderer/streamTailRenderer.js` 与 `modules/renderer/streamBudget.js` 将流式增长文本切分为“已闭合稳定前缀”与“活跃尾帧”：稳定块仅编译一次并锁定 DOM，每帧仅对尾部增量执行 `morphdom` 最小差异修补，避免整条长回复在流式期间反复全量重排。
4. **工具调用卡片、附件、作用域样式与按需动画岛**
   - **工具协议渲染**：`modules/renderer/toolRequestScanner.js`、`modules/renderer/lazyToolRegistry.js`、`modules/renderer/toolPresentation.js`、`modules/renderer/toolBatchDomains.js` 与 `modules/renderer/hostedToolCallRendering.js` 解析 VCP `<<<[TOOL_REQUEST]>>>` 块与托管 Function Calling 卡片，支持 `legacy` / `compact` / `grouped` / `inline` / `process` 五种呈现模式及大载荷延迟展开（`modules/renderer/toolPayloadViewerCore.js`）。
   - **多模态附件与图表**：`modules/renderer/messageAttachmentRenderer.js`、`modules/renderer/messageAttachmentDropZone.js`、`modules/renderer/messageAttachmentTransfer.js`、`modules/renderer/imageHandler.js`、`modules/renderer/audioPlayer.js`、`modules/renderer/peleDiagramRenderer.js` 与 `modules/renderer/chartEmbedHost.js` 统一管理媒体附件挂载与 `modules/renderer/mediaLifecycle.js` 释放。
   - **CSS 隔离与动画岛**：`modules/renderer/messageScopedStyles.js` 对消息内嵌 `<style>` 进行作用域改写防污染全局外壳；`modules/renderer/messageAnimationIslands.js`、`modules/renderer/strictAnimationIsland.js` 与 `modules/renderer/streamIslandGate.js` 管控动态 HTML/SVG 动画岛的视口按需启停。
   - **多表面复用**：`modules/renderer/internalChatRenderer.js` 与 `modules/renderer/documentContentSurface.js` 将同一套内容渲染管线复用于工作区侧聊（`modules/renderer/side-chat/*`）及 `VCPHumanToolBox` 等内部文档表面。

---

## 5. Next Shell 13 控制器体系（`modules/ui-system/next-shell/*`）

主窗口外壳由 `modules/ui-system/next-shell/` 下的 **13 个窄职责模块** 协同驱动，所有动态资源均挂载于 `LifecycleScope` 所有权树下（`modules/topTabManager.js` 仅保留面向旧调用方的薄兼容门面）：

| 模块路径 | 控制器 / 导出对象 | 核心职责与状态边界 |
|---|---|---|
| `modules/ui-system/next-shell/next-shell-controller.js` | `VCPNextShellController` | 主窗口外壳总装配器：管理 `mountScope`、顶部标签会话恢复（`vcpchat.nextUi.openTabs.v1`）、左右侧栏尺寸观察、窗口状态同步与 `getDiagnostics()` 汇总 |
| `modules/ui-system/next-shell/app-tab-host.js` | `AppTabHost` | 顶部动态标签与主视图切换唯一权威（`home` 主聊天、Launchpad、内部应用与内嵌子视图标签），提供同步修订号与 `whenSettled()` 契约 |
| `modules/ui-system/next-shell/overlay-coordinator.js` | `OverlayCoordinator` | 渲染层弹层与原生 `WebContentsView` 之间的唯一租约协调器：首个覆盖层租约自动隐藏原生子视图，全部租约释放后按 `AppTabHost` 当前选中项精确对账恢复 |
| `modules/ui-system/next-shell/embedded-app-controller.js` | `EmbeddedAppController` | 原生内嵌子应用会话网关：对接 `desktopCreateEmbeddedVchatApp` IPC 与 `embedded-sessions` 状态通道，追踪创建/激活/销毁与性能打点 |
| `modules/ui-system/next-shell/launchpad-controller.js` | `LaunchpadController` | 应用启动台（App Grid）目录渲染器：聚合外部独立窗口应用、可内嵌业务应用与 `VCPContributions.apps` 内部应用 |
| `modules/ui-system/next-shell/launchpad-icons.js` | `LaunchpadIcons` | 启动台图标按需动画所有者：每次打开启动台仅维护单一 `requestAnimationFrame` 循环，响应 `prefers-reduced-motion` 与页面隐藏自动停帧 |
| `modules/ui-system/next-shell/launchpad-icon-art.js` | `paintLaunchpadIcon` | 启动台 25+ 应用的 Canvas 2D 矢量图标绘制实现，与顶栏标签/托盘静态 SVG 解耦 |
| `modules/ui-system/next-shell/creation-controller.js` | `CreationController` | 新建助手 / 新建群组模态流控制器：按需懒加载 Web Awesome `dialog`/`button`/`input`/`select`/`option`，管理模型目录拉取与提交锁 |
| `modules/ui-system/next-shell/account-menu-controller.js` | `AccountMenuController` | 左下角账户菜单控制器：同步用户资料与当前主题状态，提供全局设置、外观工作台（`AppearanceStudio`）、主题商店入口与明暗模式一键切换 |
| `modules/ui-system/next-shell/assistant-search-controller.js` | `AssistantSearchController` | 左侧栏助手/群组内联搜索展开、关键词过滤与焦点恢复控制器 |
| `modules/ui-system/next-shell/notification-menu-controller.js` | `NotificationMenuController` | 右侧通知中心快捷操作菜单与通知过滤规则快捷开关控制器（共享底层 `MainChatCommands` 与 `filterManager`） |
| `modules/ui-system/next-shell/escape-dispatcher.js` | `EscapeDispatcher` | 基于优先级的 `Escape` 键盘事件分发器：确保每次按键仅关闭当前最顶层的瞬态菜单、搜索框或弹层，不发生级联误关 |
| `modules/ui-system/next-shell/topbar-weather.js` | 顶栏天气组件 | 顶栏实时天气、温度与预报浮层控制器（30 分钟定时刷新，受全局设置 `showTopbarWeather` 开关实时控制） |

命令与内部应用扩展统一通过 `modules/ui-system/contribution-registry.js`（`window.VCPContributions`）的 `commands` 与 `apps` 两个可撤销注册表管理：当内部应用所属 `LifecycleScope` 销毁或主动注销时，`AppTabHost` 与 `LaunchpadController` 自动同步关闭对应标签页并刷新目录。

---

## 6. 工作区副屏、设计系统与设置单真源边界

1. **工作区右侧副屏（Workspace Side Pane）**
   - 由 `modules/ui-system/side-pane/*`（`modules/ui-system/side-pane/side-pane-controller.js`、`modules/ui-system/side-pane/side-pane-state.js`、`modules/ui-system/side-pane/side-pane-persistence.js`、`modules/ui-system/side-pane/side-pane-dormancy.js` 等）与 `modules/renderer/sidePaneWiring.js` 驱动，承载文件浏览器、代码查看与编辑（`modules/ui-system/side-pane/codeViewerSideProvider.js`）、终端、Git 图谱与提交（`modules/ui-system/side-pane/git/git-view.js` + `modules/ui-system/conversation-status-panel.js`）、分支侧聊（`modules/renderer/side-chat/*`）、内嵌浏览器、模型轨迹（`modules/ui-system/side-pane/modelTrajectorySideProvider.js`）、计划详情（`modules/ui-system/side-pane/planDetailSideProvider.js`）、快捷外观与角色立绘面板。完整架构见 [`./SIDE_PANE_ARCHITECTURE.md`](./SIDE_PANE_ARCHITECTURE.md)。
2. **VCPUI 设计系统、Web Awesome 离线闭包与外观引擎**
   - `modules/ui-system/vcp-ui.js` 与 `modules/ui-system/component-manifest.js` 管理 32 个组件（13 个 `stable`、19 个 `candidate`）。Web Awesome `3.11.0` 自包含离线闭包位于 `vendor/webawesome-runtime/`，仅在设置或关联 VCPUI 表面打开时由 `modules/ui-system/vcp-main-ui-runtime.js` 经 `modules/ui-system/webawesome-adapter.js` 按需激活；业务代码严禁直接书写 `<wa-*>` 或 `--wa-*`。详见 [`./ui-system.md`](./ui-system.md) 与 [`./ui-components-wa-matrix.md`](./ui-components-wa-matrix.md)。
   - `modules/ui-system/appearance-engine.js` 与 `modules/ui-system/appearance-studio.js` 管理密度、圆角、字体缩放、壁纸作用域、表面材质与消息呈现模式的正交投影与事务化预览回滚。详见 [`./appearance-design-system.md`](./appearance-design-system.md)。
3. **全局设置与侧栏设置 Schema 单真源**
   - `modules/settings/schema/*.js`（10 个核心分区 + `modules/settings/schema/sidebar-surfaces.js`）与 `modules/settings/extensions.js`（如 `deskpet` 动态扩展分区）直接编译生成设置 DOM，配合 `modules/uiux/` 原语与 `modules/ui-system/settings/save-coordinator.js` 实现带版本冲突检测的差量自动保存。详见 [`./global-settings-section-ownership.md`](./global-settings-section-ownership.md)。
4. **子应用独立表面与前端插件兼容边界**
   - 独立窗口与内嵌标签子应用的启用策略由 `modules/ui-system/ui-surface-policy.js`（`ACTIVE_NEXT_UI_SURFACES = []`）与 `scripts/check-ui-applications.mjs` 守护，详见 [`./ui-active-surface-policy.md`](./ui-active-surface-policy.md)。
   - 前端插件加载器（`VCPDistributedServer/frontend-plugin-loader.js`）保持独立兼容契约，`LifecycleScope` 不接管第三方前端插件内部运行时。

---

## 7. 权威文档导航与验证门禁

| 领域 | 权威文档 | 核心验证命令 / 自动门禁 |
|---|---|---|
| Rust 聊天核心与上下文/群聊契约 | [`./VChat-Core.md`](./VChat-Core.md) · [`./VChat-Core-Context.md`](./VChat-Core-Context.md) · [`./VChat-Core-Group.md`](./VChat-Core-Group.md) | `npm run test:cds` · `npm run test:chat-kernel` |
| 工作区右栏与多标签副屏架构 | [`./SIDE_PANE_ARCHITECTURE.md`](./SIDE_PANE_ARCHITECTURE.md) | `npm run test:side-pane` · `npm run test:workbench` |
| 全局设置 Schema 与 10 分区所有权 | [`./global-settings-section-ownership.md`](./global-settings-section-ownership.md) | `npm run check:settings-ownership` · `npm run check:uiux` |
| 外观设计系统与 Appearance Studio | [`./appearance-design-system.md`](./appearance-design-system.md) | `npm run test:appearance-engine` · `npm run test:appearance-studio` |
| VCPUI 设计系统、WA 矩阵与工程规范 | [`./ui-system.md`](./ui-system.md) · [`./ui-components-wa-matrix.md`](./ui-components-wa-matrix.md) · [`./ui-engineering-standard.md`](./ui-engineering-standard.md) | `npm run check:ui-system` · `npm run pack:check` |
| 业务子应用表面策略与 HumanToolBox V2 | [`./ui-active-surface-policy.md`](./ui-active-surface-policy.md) | `npm run check:ui-applications` · `npm run test:electron-ui-apps` |
| 动态 Surface 生命周期与 Overlay 租约 | [`./next-ui-lifecycle-architecture.md`](./next-ui-lifecycle-architecture.md) | `npm run guard:next-delta` · `npm run test:electron-lifecycle-stress` |
| 主聊天状态机操作序列与故障注入测试 | [`./main-chat-operation-sequence-testing.md`](./main-chat-operation-sequence-testing.md) | `npm run test:electron-main-chat-sequences` |
| 全仓验证矩阵与发布前检查清单 | [`./verification.md`](./verification.md) | `npm run verify:development` |
| 历史演进施工图与早期归档方案 | [`./施工图/界面系统设置与渲染/`](./施工图/界面系统设置与渲染/classic-retirement-architecture.md) · [`./施工图/聊天核心与话题调度/`](./施工图/聊天核心与话题调度/2026-08-早期路线图归档/README.md) | 仅作历史设计决策追溯，不声明现网运行态 |
