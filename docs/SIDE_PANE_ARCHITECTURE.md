# 工作区侧栏（Workspace Side Pane）架构

> 定位：主窗口工作区右侧栏（`Next Shell` 右翼多标签副屏宿主）、九大内置标签类型 Provider、新标签页与角色立绘子系统、分形辅助对话（Side-Chat 16 模块簇 + Rust `VChat-Core` 会话接入）、会话状态面板与侧栏 IPC 窗口门禁的权威架构参考。

---

## 1. 架构定位与核心不变量

工作区侧栏是主聊天窗口右侧的多标签工具容器，与当前主对话并排承载通知中心、辅助对话与分形分支探索、代码查看与编辑、Git 变更与会话状态、内嵌浏览器（Loom `vcpchat-browser`）、共享 PTY 终端、后台命令输出、V工程计划详情、模型调用轨迹与外观工作台（Appearance Studio）。

核心设计不变量：

1. **不可变状态与 DOM 投影分离**：标签集合、激活标签、展开态、宽度比例与所属会话（`parent`）全部在纯函数状态机 `modules/ui-system/side-pane/side-pane-state.js` 中演进并返回冻结对象；DOM 仅作为状态终态的确定性投影。
2. **组合式控制器与单向回调**：`modules/ui-system/side-pane/side-pane-controller.js` 组合标签条、概览浮层、右键菜单、新标签页启动台、开合过渡与关闭仲裁器；子模块之间零直接互相引用，仅通过控制器注入的只读获取函数（`getTabs()` / `getActiveTabId()`）与意图回调联动。
3. **可插拔标签注册契约**：控制器对具体业务标签类型（包括辅助对话）保持无知，统一通过 `modules/ui-system/side-pane/side-pane-tab-registry.js` 的 `registerTabType(definition)` 消费类型钩子（`toTab`、`provider` / `load`、`dormancy`、`persist`、`requestClose`、`onClosed`）。
4. **对话作用域隔离与迟到挂载静默**：后台话题调用 `openTab` 仅登记并按需挂载属于该话题的标签句柄，绝不抢占当前前台话题的激活态；`activateTab` 仅接受当前话题可见标签。异步 `mountTab` 完成时，仅在目标标签仍处于激活态、侧栏仍展开且外部焦点未被转移（例如用户未切回主输入框打字）时才调用 `handle.focus()`。
5. **跨窗口 IPC 来源白名单门禁**：侧栏涉及文件读写、终端、浏览器、侧聊与工作区的特权 IPC 通道统一由 `modules/ipc/sidePaneIpcPolicy.js` 在主进程入口执行窗口文档来源校验，阻断共享同一 Preload 的非授权子窗口越权调用。

```mermaid
flowchart TB
    subgraph Wiring["渲染进程宿主装配层 (modules/renderer/)"]
        SPW["sidePaneWiring.js · 总装配与布局恢复时序"]
        SPC["sidePaneCommands.js · 命令总线注册"]
        SCW["sideChatWiring.js · 侧聊会话恢复与分形分支编排"]
        SPL["sidePaneLauncherWiring.js · 助手资料 · 立绘情绪流 · 应用推荐"]
        SPWS["sidePaneWorkspaceServices.js · Git 差异 · 文件变更卡 · 状态面板"]
        SPHB["sidePaneHostBindings.js · 话题切换 setParent · 终端池跟随"]
    end

    subgraph CorePane["侧栏核心控制器与子系统 (modules/ui-system/side-pane/)"]
        Ctrl["side-pane-controller.js · 挂载表与生命周期总控"]
        State["side-pane-state.js · 纯函数不可变状态"]
        Reg["side-pane-tab-registry.js + tab-types/*.js"]
        Occ["side-pane-occurrence.js + side-pane-dormancy.js\nOccurrence 生命周期 · 四态休眠淘汰 · 关闭仲裁"]
        UI["side-pane-tab-strip.js · side-pane-tab-overview.js\nside-pane-tab-menu.js · side-pane-visibility.js · side-pane-resizer-owner.js"]
        Launch["side-pane-launcher.js + side-pane-entries.js\nside-pane-launcher-portrait.js + portrait-{display,features,media}.js"]
    end

    subgraph Providers["九大标签类型 Providers"]
        PChat["chat · sideChatSurfaceOwner.js + side-chat/* (16 模块)"]
        PCode["code-viewer · codeViewerSideProvider.js + code-viewer/*"]
        PPlan["plan-detail · planDetailSideProvider.js + plan-detail/* + git/*"]
        PTerm["terminal · terminalSideProvider.js + terminalPoolEntries.js"]
        PTool["tool-output · toolOutputSideProvider.js"]
        PBrow["browser · browserSideProvider.js (Loom vcpchat-browser)"]
        PTraj["model-trajectory · modelTrajectorySideProvider.js"]
        PApp["appearance · appearanceSideProvider.js (Appearance Studio)"]
        PNotif["notifications · 固定全局通知分段"]
    end

    subgraph MainAndRust["主进程门禁与 Rust VChat-Core"]
        Policy["modules/ipc/sidePaneIpcPolicy.js · 顶层页面来源守卫"]
        RustCore["Rust VChat-Core · 侧聊子话题流式推理 / 排队 / history.json 落盘"]
    end

    SPW --> Ctrl
    SPW --> SPC
    SPW --> SCW
    SPW --> SPL
    SPW --> SPWS
    SPW --> SPHB
    Ctrl --> State
    Ctrl --> Reg
    Ctrl --> Occ
    Ctrl --> UI
    Ctrl --> Launch
    Reg --> PChat
    Reg --> PCode
    Reg --> PPlan
    Reg --> PTerm
    Reg --> PTool
    Reg --> PBrow
    Reg --> PTraj
    Reg --> PApp
    Reg --> PNotif
    PChat <-->|"core-session.js + chatCoreClient.js"| RustCore
    Providers <-->|"受控 IPC 通道"| Policy
```

---

## 2. 模块拓扑与职责划分

### 2.1 宿主装配层（`modules/renderer/`）

| 模块路径 | 核心职责 |
| :--- | :--- |
| `modules/renderer/sidePaneWiring.js` | 查找侧栏 DOM、创建 `side-pane-controller`、登记全部 9 类标签类型、桥接终端视图请求与浏览器 Agent / 快捷键回传、向 `VCPLifecycleInspector` 注册侧栏诊断快照，并在宿主首次同步 `setParent` 后执行 `controller.restoreLayout()` |
| `modules/renderer/sidePaneCommands.js` | 向全局 `VCPContributions.commands` 注册 `sidepane.open-tab`、`sidepane.open-trajectory`、`notifications.toggle`、`projectforge.open` 四个标准命令，使消息右键菜单、代码块副屏按钮与快捷键无需直接耦合控制器实例 |
| `modules/renderer/sideChatWiring.js` | 装配 `sideChatSurfaceOwner` 与 `modules/chat/sideChatSessionService.js`，负责侧聊模型列表单飞刷新（`listSideChatModels`）、`branchMetaToReopenArgs` 祖先快照与边界透传、主话题切换时的 `restoreSessions`、根侧聊关闭删除确认与分形子分支关闭保留，以及侧聊深链接拦截 |
| `modules/renderer/sidePaneLauncherWiring.js` | 组合当前助手资料、立绘配置（联动 `modules/emotion/emotionDirector.js`、`modules/emotion/portraitVariants.js` 与 `modules/renderer/agentEmotionFeed.js`）、应用入口、推荐卡片与侧栏新闻链接打开逻辑 |
| `modules/renderer/sidePaneWorkspaceServices.js` | 装配 `modules/ui-system/git-file-diff.js`、`modules/ui-system/message-file-changes.js`、`modules/ui-system/conversation-status-panel.js` 与 `modules/ui-system/side-pane/git/git-view.js`，随主聊天会话切换同步工作区与 Git 状态观察 |
| `modules/renderer/sidePaneHostBindings.js` | 绑定标题栏侧栏开关按钮（右键呼出 RAG 监控面板）、同步终端池活跃话题（`terminalPool`），并在主对话选择变化时驱动 `controller.setParent` 与 `restoreSessions` |
| `modules/renderer/floatingSelectionButton.js` | 监听主聊天消息区文本划词，协同 `modules/ui-system/side-pane/selection-reference.js`（`captureSelectionReference`，单条上限 8000 字符）将选区一键送入侧聊引用槽 |

### 2.2 侧栏核心与立绘子系统（`modules/ui-system/side-pane/`）

| 模块路径 | 职责与状态边界 | DOM 读写 |
| :--- | :--- | :--- |
| `modules/ui-system/side-pane/side-pane-state.js` | 纯状态转换：打开、激活、关闭、重排标签、可见性、所属会话（`parent`）与宽度比例；所有函数返回全新冻结对象 | 否 |
| `modules/ui-system/side-pane/side-pane-controller.js` | 组合全体子模块，维护挂载表、休眠快照表、最近关闭栈及按会话记忆的激活标签与展开态，对外暴露统一控制器 API | 是 |
| `modules/ui-system/side-pane/side-pane-types.js` | JSDoc 契约定义：`SidePaneTab`、`SidePaneTabType`、`SidePaneProvider`、`SidePaneMountContext`、`SidePaneTabHandle` | 否 |
| `modules/ui-system/side-pane/side-pane-tab-registry.js` | 实例级标签类型注册表，管理类型替换时的旧资源安全解绑与 `load()` 懒加载包装 | 否 |
| `modules/ui-system/side-pane/side-pane-occurrence.js` | 标签单次打开生命周期（`occurrence`）原语、`AbortSignal` 传播、`createSidePaneRootScope` 与 `pollWhileVisible` 可见期轮询辅助 | 否 |
| `modules/ui-system/side-pane/side-pane-dormancy.js` | 四态休眠策略（`none` / `detach` / `limit-only` / `keep`）与后台非活跃标签容量淘汰判定 | 否 |
| `modules/ui-system/side-pane/side-pane-tab-close-owner.js` | 按标签 `occurrence` 合并重复关闭请求、执行 `requestClose()` 授权仲裁、同步摘除标签视图并串行等待 `dispose` 与 `onClosed` | 否（经回调提交） |
| `modules/ui-system/side-pane/side-pane-persistence.js` | `vcp.sidePane.layout.v1` 布局序列化、版本与 Schema 校验读取、400ms 防抖保存；最多持久化 30 个标签（单签 64KB 上限）与 50 条会话 LRU 记忆 | 否（仅访问 `storage`） |
| `modules/ui-system/side-pane/side-pane-focus.js` | 焦点归属管理：展开前记录副屏外焦点，收起时原路归还；焦点位于主输入框等外部区域时绝不强行抢夺 | 是（仅调 `focus()`） |
| `modules/ui-system/side-pane/side-pane-shortcuts.js` | 键盘快捷键：`Ctrl/Cmd+Alt+B` 开合侧栏（排除 `AltGr`），焦点位于副屏内时 `Ctrl+PageUp/PageDown` 循环切换标签 | 是（`window` 键盘监听） |
| `modules/ui-system/side-pane/side-pane-visibility.js` | 宽度比例（默认 `45%`，范围 `20%–65%`）、开合过渡期间锁定内容宽度（`--side-pane-locked-width`）防逐帧重排、主对话窄于 `480px` 停顿 300ms 自动收起 | 是 |
| `modules/ui-system/side-pane/side-pane-resizer-owner.js` | 左边缘分隔条指针拖拽调宽与结束后比例持久化 | 是 |
| `modules/ui-system/side-pane/side-pane-tab-strip.js` | 标签条渲染、悬停提示、溢出滚动渐隐、拖拽调序、方向键导航、中键关闭与 VCPLog 连接状态圆点 | 是 |
| `modules/ui-system/side-pane/side-pane-tab-overview.js` | 标签页概览弹窗（`#sidePaneTabOverviewPopover`）：即时检索打开中与最近关闭的可重开标签 | 是 |
| `modules/ui-system/side-pane/side-pane-tab-menu.js` | 标签右键菜单（`#sidePaneTabContextMenu`）：关闭当前、关闭其他、全部关闭 | 是 |
| `modules/ui-system/side-pane/side-pane-launcher.js` | 新标签页启动台：角色头部、工具 / 应用 / 通知三段切换、推荐区、「+」按钮与左侧主页小房子常驻入口 | 是 |
| `modules/ui-system/side-pane/side-pane-entries.js` | 新标签页可打开入口的登记、排序（`order`）、动态可用性（`isAvailable`）与点击执行 | 是 |
| `modules/ui-system/side-pane/side-pane-tab-dnd.js` · `modules/ui-system/side-pane/side-pane-tab-utils.js` · `modules/ui-system/side-pane/menu-position.js` | 标签拖拽排序几何计算、图标/相对时间/搜索匹配纯函数、上下文菜单定位与键盘焦点移动 | 按需 |
| `modules/ui-system/side-pane/side-pane-launcher-portrait.js` | 新标签页角色立绘渲染器：深浅色主题双槽位、离屏预解码零白屏替换、双层 400ms 交叉淡入，以及视频立绘可视区播放控制 | 是 |
| `modules/ui-system/side-pane/portrait-display.js` | 立绘展示参数归一化（`header: 'portrait' \| 'avatar'`，深浅色独立焦点 `focusX/focusY` 默认 `50%/22%`，高度 `180–360px` 默认 `248px`）与样式投影 | 是（写元素样式） |
| `modules/ui-system/side-pane/portrait-features.js` | 侧栏立绘特性开关：`PORTRAIT_EXPRESSIONS_ENABLED`（当前默认 `false`，`visiblePortraits` 收敛为 `{ default, light? }` 双基座立绘，不影响桌宠独立情绪读取） | 否 |
| `modules/ui-system/side-pane/portrait-media.js` | 立绘媒体类型与尺寸契约：支持静态/动图（`PNG/APNG/JPEG/WebP/GIF`，上限 `20 MiB`）与静音循环短视频（`MP4/WebM`，上限 `64 MiB`），在窗口隐藏、切至通知分段或系统开启 `prefers-reduced-motion` 时自动停播 | 是 |

---

## 3. 九大内置标签类型与 Provider 矩阵

`modules/renderer/sidePaneWiring.js` 启动时通过 `controller.registerTabType(...)` 注册以下 9 种标签类型；除通知与辅助对话外，重型标签均通过 `modules/ui-system/side-pane/tab-types/lazy-provider.js`（`createLazyProvider`）推迟到首次打开或首次调用转发方法时按需动态 `import()`：

| `kind` | 类型声明文件 | Provider 实现与子模块 | 作用域 `scopeMode` | 布局持久化 `persist` | 休眠策略 `dormancy` | 核心能力说明 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `notifications` | `modules/ui-system/side-pane/tab-types/notifications.js` | 宿主通知面板 / `launcher` 通知分段 | `global` | 固定常驻 | `none` | 固定全局标签（`NOTIFICATIONS_TAB_ID`），不可关闭；启动台启用 `hostsNotifications` 时合并入启动台通知分段并展示 VCPLog 连接点 |
| `chat` | `modules/ui-system/side-pane/tab-types/chat.js` | `modules/renderer/sideChatSurfaceOwner.js` + `modules/renderer/side-chat/*`（16 模块） | `topic` | `false`（由 `sideChatSessionService` 恢复） | `keep` | 仅主对话为 `agent` 时可开启；校验冻结 `SideChatDescriptor`（v1），同子话题重复打开自动聚焦已有标签，支持分形分支探索 |
| `code-viewer` | `modules/ui-system/side-pane/tab-types/code-viewer.js` | `modules/ui-system/side-pane/codeViewerSideProvider.js` + `code-viewer/{picker,editor,diff-view,file-read,helpers}.js` | `global` / 按打开参数 | `true`（超大 Diff 受 64KB 单签上限保护） | `none` | 工作区文件树浏览、语法高亮查看、原地编辑保存与行级 Diff 对比（共用 `modules/ui-system/line-diff.js` 与 `modules/ui-system/text-escape.js`） |
| `browser` | `modules/ui-system/side-pane/tab-types/browser.js` | `modules/ui-system/side-pane/browserSideProvider.js` | `global` | `true`（实时回写当前 URL） | `limit-only` | 内嵌多标签受控浏览器（上限 12 个标签），3 秒真实点击弹窗转化、禁顶层 `data:` 导航，内置 Loom `vcpchat-browser` AgentWebCore 协同 |
| `terminal` | `modules/ui-system/side-pane/tab-types/terminal.js` | `modules/ui-system/side-pane/terminalSideProvider.js` + `terminalPoolEntries.js` + `terminal*.js`（9 个辅助模块） | `global` | `false` | `detach` | 基于 xterm 镜像并操控主进程共享 PTY 终端池（个人终端 + AI 工具终端），提供工作区快捷跳目录、HTTP 链接识别、搜索高亮与像素平滑滚动 |
| `tool-output` | `modules/ui-system/side-pane/tab-types/tool-output.js` | `modules/ui-system/side-pane/toolOutputSideProvider.js` | `global` | `false` | `none` | 查看后台命令执行进度与实时终端流输出，与会话状态面板共享 `modules/ui-system/sources/terminal-command-runs.js` 数据源 |
| `plan-detail` | `modules/ui-system/side-pane/tab-types/plan-detail.js` | `modules/ui-system/side-pane/planDetailSideProvider.js` + `plan-detail/{node-view,page-navigation,project-picker,topic-activity}.js` + `git/{git-view,cards,diff-model,context-menu}.js` | `topic` | `true` | `none` | 展示当前话题关联的 ProjectForge 计划节点树、施工动态与内嵌 Git 变更页；监听对话历史（700ms 防抖）自动重算会话工程范围 |
| `model-trajectory` | `modules/ui-system/side-pane/tab-types/model-trajectory.js` | `modules/ui-system/side-pane/modelTrajectorySideProvider.js` + `modelTrajectoryModel.js` | `global`（跟随活跃会话） | `true` | `none` | 单例标签 `model-trajectory:main`，对接主进程 `modules/modelTrajectory.js`，支持按轮次汇总、全文搜索高亮、按角色折叠记忆与工具账本弹窗 |
| `appearance` | `modules/ui-system/side-pane/tab-types/appearance.js` | `modules/ui-system/side-pane/appearanceSideProvider.js` | `global` | `true` | `none` | 单例标签 `side-pane-appearance`，将 `window.VCPAppearanceStudio`（`modules/ui-system/appearance-studio.js`）嵌入右栏并在关闭时回滚未提交预览 |

### 3.1 内嵌浏览器弹窗守卫与 Loom `vcpchat-browser` 协同

- **受控弹窗转化**：网页内 `window.open` / `target="_blank"` 由主进程 `modules/ipc/browserHandlers.js` 统一拦截，仅在紧跟网页真实点击或按键 3 秒内、单次交互未消费且当前浏览器标签未达 12 个上限时，转化为侧栏新浏览器标签；仅放行 `http:` / `https:`（本地 `file:` 页面允许打开 `file:`），严禁顶层 `data:` URL。
- **跨 WebContents 快捷键转发**：焦点落入浏览器网页内部时，主进程通过 `before-input-event` 捕获 `Ctrl/Cmd+Alt+B` 与 `Ctrl+PageUp/PageDown`，经 `browser:side-pane-shortcut` 回传 `modules/renderer/sidePaneWiring.js` 触发 `toggleFromUser()` 或 `cycleTab(delta)`。
- **Loom 官方协同**：侧栏浏览器注册为内置 LoomApp（`appId: 'vcpchat-browser'`）。[`SideBrowserService`](../modules/loom/sideBrowserService.js) 统一编排多标签目标（如 `browser:1`），每个受信任 WebContents 挂载单页 [`ElectronWebAgentAdapter`](../modules/loom/webcore/electron-adapter.js) 输出 Grounded Markdown 快照与动作执行；当 Agent 请求人工协助（验证码、登录或敏感确认）时弹出接管横幅，在用户确认放行前所有写操作均返回 `USER_ASSISTANCE_PENDING`。

### 3.2 模型调用轨迹（`model-trajectory`）懒构建与账本穿透

`modules/ui-system/side-pane/modelTrajectorySideProvider.js` 与纯函数模型层 `modules/ui-system/side-pane/modelTrajectoryModel.js` 呈现每次上游请求的增量输入、思考链、正文回答、VCP 文本/原生工具调用与耗时/Token 指标：

- **无虚拟列表抖动的按需构建**：每张调用卡片初始仅渲染头部栏与占位高度，末尾 3 张卡片（`EAGER_TAIL_CARDS = 3`）同步构建以保障贴底即看；其余卡片进入可视区上下 `600px`（`IntersectionObserver`）、被全文搜索命中或通过右键命令 `sidepane.open-trajectory` 定点跳转时才实例化内部消息行，屏外渲染由 CSS `content-visibility` 跳过。
- **会话级折叠记忆与账本检视**：卡片、子轮次与消息行的展开/折叠状态按会话保存在 `localStorage`（`vcp.modelTrajectory.foldMemory.v1`，LRU 保留最近 100 个会话）；点击工具记录可打开 `modules/ui-system/tool-record-viewer-modal.js` 检视完整入参与回执载荷。

### 3.3 外观工作台侧栏化（`appearance`）

`modules/ui-system/side-pane/appearanceSideProvider.js` 与 `registerAppearanceStudioOpener` 将全局外观配置台作为并排侧栏标签 `side-pane-appearance` 打开，使用户在调整主题、密度、圆角、字号与表面材质时可直接观察左侧真实聊天气泡的实时变化；状态真源与预览回滚事务仍由 `modules/ui-system/appearance-studio.js` 持有（详见 [`./appearance-design-system.md`](./appearance-design-system.md)）。

---

## 4. 数据流、Provider 生命周期与 IPC 门禁

### 4.1 状态投影与话题跟随（`scopeMode`）

所有控制器状态变更均按固定三步同步投影到 DOM：
1. `renderTabList()`：重绘标签条并同步刷新标签概览列表；
2. `syncViewPanels()`：仅展示当前激活标签对应的 `<section class="side-pane-view" role="tabpanel">`；
3. `syncDomVisibility()`：驱动 `side-pane-visibility.js` 执行宽度过渡动画与顶栏展开按钮高亮同步。

标签按作用域分为两类：
- `scopeMode: 'global'`：跨所有对话常驻可见（浏览器、终端、代码查看、模型轨迹、外观与布局、命令输出、通知）。
- `scopeMode: 'topic'`：绑定在 `tab.parent`（`{ itemType, itemId, topicId }`）上，仅在所属对话激活时出现在标签条中（辅助对话、计划详情）。切换主对话时，`modules/renderer/sidePaneHostBindings.js` 调用 `controller.setParent(parentRef)` 保存旧对话的激活标签与展开态，并按新对话的历史记忆（最多 50 条 LRU）精确恢复。

### 4.2 Provider 契约、Occurrence 与休眠/关闭不变量

```js
const provider = {
    async mountTab(tab, viewElement, { scope, occurrence, restoredState }) {
        // 在 viewElement 内构建视图；DOM 监听、定时器与订阅全部挂入 view scope
        return handle;
    }
};
```

- **双层生命周期隔离（`view scope` ⊥ `occurrence`）**：
  - `scope` 绑定单次 DOM 挂载，标签关闭或进入后台休眠时立即整棵销毁（自动释放所有事件监听、定时器与子 Scope，详见 [`./next-ui-lifecycle-architecture.md`](./next-ui-lifecycle-architecture.md)）。
  - `occurrence` 代表标签从打开到彻底关闭的完整业务生命期，休眠不中断 `occurrence`；需跨休眠保活的资源（如终端 `terminalSideProvider.js` 的 PTY 会话与屏幕缓冲）挂载于 `occurrence.signal` 上，仅在标签真正关闭时随 `abort` 释放。
- **单飞挂载与代数隔离**：同一标签 ID 同时仅存在一次挂载；挂载途中若标签被关闭并以同 ID 重新打开，新打开获得全新 `occurrence`，迟到的旧挂载句柄立即执行 `dispose()` 且严禁污染新挂载记录。挂载抛错时自动释放 `view scope` 并渲染带聚焦重试按钮的 `.side-pane-mount-error` 错误页。
- **关闭仲裁（`side-pane-tab-close-owner.js`）**：同一 `occurrence` 的并发关闭请求共享同一次 `requestClose()` 确认；确认通过后同步移除标签与视图 DOM，再异步等待该 `occurrence` 的 `dispose()` 与类型钩子 `onClosed(tab)` 完成。控制器销毁与标签关闭共用同一一次性 `dispose` 通道。

### 4.3 侧栏特权 IPC 窗口白名单（`modules/ipc/sidePaneIpcPolicy.js`）

由于 `chat` 与 `utility` Preload 同时注入语音球、小助手、笔记、论坛等独立窗口，`modules/ipc/sidePaneIpcPolicy.js` 在主进程 IPC 注册层集中声明 `SIDE_PANE_IPC_POLICY`，由领域激活器与 `guardIpcMain` 统一在进入业务 Handler 前校验 `event.sender` 所属顶层页面：

| IPC 领域键 | 允许调用的顶层应用页面（`pages`） | 跨窗口只读豁免通道（`open`） |
| :--- | :--- | :--- |
| `browser` | `main.html` | 无 |
| `terminal` | `main.html` | 无 |
| `sideChat` | `main.html` | 无 |
| `modelTrajectory` | `main.html` | 无 |
| `projectForge` | `main.html` · `ProjectForgemodules/projectforge.html` | 无 |
| `state` | `main.html` · `ProjectForgemodules/projectforge.html` | 无 |
| `workspaces` | `main.html` | `workspaces:list` · `workspaces:search` · `workspaces:expand-placeholders` · `workspaces:get-prompt-settings` |

未通过校验的调用统一返回 `{ success: false, error: '当前窗口无权调用这个接口。' }`，由 `tests/side-pane-ipc-sender.test.js` 自动核验全部通道门禁覆盖。

---

## 5. 样式表分层与加载顺序

`main.html`（第 43–66 行）按严格的层叠顺序加载侧栏、会话状态面板与通知中心样式表。调整或扩展样式时必须维持以下先后次序，避免覆盖基础布局、窄视口折叠或动效过渡层：

1. **核心九段基础层（原连续切片）**：
   `styles/ui-system/side-pane-shell.css` → `styles/ui-system/side-pane-tab-bar.css` → `styles/ui-system/side-pane-side-chat.css` → `styles/ui-system/side-pane-tab-overview.css` → `styles/ui-system/side-pane-launcher.css` → `styles/ui-system/side-pane-tab-overlays.css` → `styles/ui-system/side-pane-code-viewer.css` → `styles/ui-system/side-pane-browser.css` → `styles/ui-system/side-pane-terminal.css`
2. **标签类型扩展与状态面板层**：
   `styles/ui-system/side-pane-tabs.css` → `styles/ui-system/side-pane-plan.css` → `styles/ui-system/side-pane-tool-output.css` → `styles/ui-system/side-pane-model-trajectory.css` → `styles/ui-system/side-pane-appearance.css` → `styles/ui-system/side-pane-git-extras.css` → `styles/ui-system/status-panel.css` → `styles/ui-system/message-file-changes.css`
3. **分形侧聊增强与动效收尾层**：
   `styles/ui-system/side-pane-side-chat-extras.css` → `styles/ui-system/side-pane-branch-rail.css` → `styles/ui-system/side-pane-motion.css`
4. **通知中心四段样式层**：
   `styles/ui-system/notification-center-status.css` → `styles/ui-system/notification-center-list.css` → `styles/ui-system/notification-center-cards.css` → `styles/ui-system/notification-center-dock.css`（浮层通知基础定义见 `styles/ui-system/notifications.css`）

---

## 6. 辅助对话与分形分支侧聊（`sideChatSurfaceOwner.js` + `side-chat/*` 16 模块簇）

每个辅助对话对应当前 Agent 下的一个真实独立子话题（`sidechat_<timestamp>_<hex>`，存储于该 Agent 的 `topics/` 目录并附带 `sidechat-metadata.json`，主进程 IPC 见 `modules/ipc/sideChatHandlers.js` 与 `preloads/api/sideChat.js`）。

`modules/renderer/sideChatSurfaceOwner.js` 作为组合根，挂载子 `LifecycleScope`（`side-chat-${descriptor.id}`），创建共享响应式 `store` 与 `createChatHistoryMutationAuthority` 历史编辑权威，并将 UI、核心会话、附件、编辑与分形树拆分为 `modules/renderer/side-chat/` 下互不直接耦合的 **16 个职责模块**：

| 子模块路径（`modules/renderer/side-chat/`） | 核心职责与边界 |
| :--- | :--- |
| `modules/renderer/side-chat/core-session.js` | **Rust `VChat-Core` 会话桥**：通过 `modules/renderer/chatCoreClient.js` 与 `modules/renderer/topicAdmissionQueueView.js` 提交侧聊发送/重生成/停止意图并订阅子话题核心视图流；请求组装、SSE 流式消费、并发排队与 `history.json` 写入完全归属 `VChat-Core`（详见 [`./VChat-Core.md`](./VChat-Core.md)）。`syncNow()` 以增量追加快路径对齐磁盘历史，并保护 `live`（生成中）、`optimistic`（待入场确认）与 `hidden`（重生成暂隐）消息不被误删 |
| `modules/renderer/side-chat/shell.js` | 构建侧聊面板骨架 DOM：分形导航轨插槽（`.side-chat-branch-rail-slot`）、分支溯源桥（`.side-chat-pedigree-bridge`）、消息滚动区、排队视图锚点与底部输入区 |
| `modules/renderer/side-chat/composer-state.js` | 投影发送/停止按钮态、工具栏禁用态与错误状态文本（生成进度由按钮态表达，仅失败态展示错误文案并写入机器可读 `dataset` 状态码） |
| `modules/renderer/side-chat/scrolling.js` | 智能贴底滚动控制：区分用户上翻滚轮阅读态（`wheelReading`）与主动回底/键盘触控操作，避免流式输出抢夺阅读视口 |
| `modules/renderer/side-chat/references.js` | 渲染与管理划词引用卡片列表（`.side-chat-reference-box`），支持单条移除与多引用编号展示 |
| `modules/renderer/side-chat/model-picker.js` | 复用通用弹窗组件 `modules/renderer/model-picker-popup.js` 切换当前侧聊子话题绑定模型，并即时持久化至 `sidechat-metadata.json` |
| `modules/renderer/side-chat/attachments.js` | 侧聊输入框附件与表情闭环：复用 `modules/renderer/attachmentIngestPipeline.js`、`modules/renderer/attachmentSortable.js` 与 `modules/renderer/attachmentTransferCoordinator.js` 实现双模选文件、粘贴/拖拽、安全外部编辑及与主窗跨屏互投（详见 [`./attachment-interaction-loop-architecture.md`](./attachment-interaction-loop-architecture.md)） |
| `modules/renderer/side-chat/message-actions.js` | 侧聊消息右键菜单（复用全局 `#chatContextMenu` 保持单实例与视觉一致）：原地编辑、复制、填入主输入框、退回侧聊输入框、阅读模式、重生成、查看调用轨迹与删除 |
| `modules/renderer/side-chat/message-edit.js` | 侧聊消息原地编辑控制器：挂载 `modules/renderer/messageEditAttachmentBar.js` 事务化附件栏，经子话题独立 `mutateHistory`（CAS 冲突自动重试）写回，零干扰主聊天历史观察器 |
| `modules/renderer/side-chat/persistence.js` | 子话题元数据（模型、快照边界、标题）与草稿刷盘任务的在途写追踪（`pendingWrites`），确保卸载前同步捕获输入态 |
| `modules/renderer/side-chat/draft-store.js` | 基于 `localStorage`（键前缀 `vcp.sideChat.composer.v1:`）持久化每个 `[parentItem, parentTopic, childItem, childTopic]` 的草稿文本、引用列表与所选模型 |
| `modules/renderer/side-chat/draft-cache.js` | 跨标签休眠/重挂载的内存级最新草稿与引用快照缓存，防止用户刚删除的引用因 `localStorage` 防抖未落盘而在重挂载时复活 |
| `modules/renderer/side-chat/branch-tree.js` | **纯函数分形分支树模型**（零 DOM / 零 IPC）：直接从同一父话题下各子话题 `sidechat-metadata.json` 的拓扑字段（`rootTopicId`、`forkFromTopicId`、`forkMessageId`、`forkLabel`、`branchTitle`、`depth`、`crystallized`）构建森林与扁平化遍历序列 |
| `modules/renderer/side-chat/branch-rail.js` | **外露分形拓扑导航轨**：以纯 DOM API（`createElement` / `textContent` 防注入）渲染分支树节点、当前分支高亮与知识结晶标记，支持一键切换分支、从任意回答分叉、重命名、删除分支、导出结晶笔记及呼出思路地图 |
| `modules/renderer/side-chat/note-exporter.js` | **知识结晶笔记构建器**（`buildBranchNote`）：将分支内稳定问答提炼为带侧聊现场深链接跳板的自包含 Markdown 笔记文本 |
| `modules/renderer/side-chat/thought-map-modal.js` | **思路地图（Thought Map）海报弹窗**（`openThoughtMapModal`）：在深色星图 / 宣纸双质感画布上以点线 DAG 星图与纯净排版可视化整棵分形侧聊的探索脉络 |

> **根侧聊与分形子分支的关闭语义区分（`modules/renderer/sideChatWiring.js`）**：
> - **根侧聊**（`!descriptor.forkFromTopicId`）：若存在历史消息或未发草稿，关闭标签前弹窗确认，确认后调用 `deleteSideChatChild` 物理清理子话题并清除草稿存储。
> - **分形树子分支**（`Boolean(descriptor.forkFromTopicId)`）：关闭标签仅卸载侧栏视图 Tab，保留磁盘子话题与 `sidechat-metadata.json`，用户随时可从外露拓扑轨（`branch-rail.js`）或思路地图重开，且 `branchMetaToReopenArgs` 完整透传 `parentSnapshot` 与 `snapshotBoundary` 保障祖先上下文不丢失。

---

## 7. 会话状态面板、代码查看器与 Git 内部组合

### 7.1 会话状态面板（`modules/ui-system/conversation-status-panel.js`）

`modules/ui-system/conversation-status-panel.js` 管理当前对话关联的工作区、Git 分支状态、后台命令运行与 ProjectForge 计划摘要，通过带实时 getter/setter 的 `store` 向 9 个互不引用的子模块注入能力并在销毁时统一回收：

| 子模块路径（`modules/ui-system/conversation-status-panel/`） | 职责 |
| :--- | :--- |
| `modules/ui-system/conversation-status-panel/helpers.js` | 分支过滤、计划时间窗、迷你指标、提交信息格式化纯函数 |
| `modules/ui-system/conversation-status-panel/dom.js` | DOM 构建辅助与事件监听器登记清理 |
| `modules/ui-system/conversation-status-panel/floating.js` | Popover 与 Modal 浮层栈定位及焦点/Escape 生命周期 |
| `modules/ui-system/conversation-status-panel/git-actions.js` | 分支列表加载、忙碌互斥锁、分支切换、新建、推送与暂存操作 |
| `modules/ui-system/conversation-status-panel/branch-dialogs.js` | 分支选择浮层、新建分支、脏工作区切换受阻提示与切换前提交引导 |
| `modules/ui-system/conversation-status-panel/commit-dialog.js` · `modules/ui-system/conversation-status-panel/push-dialog.js` | Git 提交与远端推送对话框 |
| `modules/ui-system/conversation-status-panel/git-graph.js` | 提交历史拓扑图谱、分页加载与手动刷新 |
| `modules/ui-system/conversation-status-panel/sections.js` | Git 变更、后台命令输出、V工程计划三分区折叠面板与顶栏迷你状态胶囊 |

### 7.2 代码查看器与内嵌 Git 视图

- **代码查看器（`modules/ui-system/side-pane/codeViewerSideProvider.js`）**：保留顶栏工具条、查看/编辑/Diff 模式切换及对外导出（`detectLanguage`、`escapeHtml`、`computeLineDiff`），内部组合 `modules/ui-system/side-pane/code-viewer/picker.js`（带工作区与路径代数竞态保护的文件树选择器）、`modules/ui-system/side-pane/code-viewer/file-read.js`、`modules/ui-system/side-pane/code-viewer/editor.js`、`modules/ui-system/side-pane/code-viewer/diff-view.js` 与 `modules/ui-system/side-pane/code-viewer/helpers.js`。
- **内嵌 Git 变更页（`modules/ui-system/side-pane/git/git-view.js`）**：由 `planDetailSideProvider.js` 挂载，组合 `modules/ui-system/side-pane/git/diff-model.js`（Diff 数据模型纯函数）、`modules/ui-system/side-pane/git/cards.js`（变更文件卡片折叠态、Diff 缓存与变更行数预取队列）与 `modules/ui-system/side-pane/git/context-menu.js`（路径复制、跳转到代码查看器与菜单监听清理），直接消费 `modules/ui-system/line-diff.js`，零反向依赖代码查看器 Provider。

---

## 8. 关联权威文档与验证命令

- 外观工作台与表面材质系统：[`./appearance-design-system.md`](./appearance-design-system.md)
- Rust `VChat-Core` 聊天核心协议与视图流：[`./VChat-Core.md`](./VChat-Core.md)
- 侧聊与主窗附件摄取、编辑与跨容器互投闭环：[`./attachment-interaction-loop-architecture.md`](./attachment-interaction-loop-architecture.md)
- `LifecycleScope` 动态表面生命周期规范：[`./next-ui-lifecycle-architecture.md`](./next-ui-lifecycle-architecture.md)
- 自动化门禁：`npm run test:side-pane` · `npm run test:workbench`
