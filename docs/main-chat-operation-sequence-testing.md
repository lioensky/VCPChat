# 主聊天状态机操作序列测试架构（Operation-Sequence Testing）

> 定位：VCPChat 主聊天窗口的有状态模型驱动（Stateful Model-Based）与可重放操作序列测试规范。<br>
> 代码真源：`tests/support/main-chat-sequence.js` · `scripts/test-electron-main-chat-sequences.mjs`<br>
> 关联核心契约：[`./next-ui-current-state.md`](./next-ui-current-state.md) · [`./VChat-Core.md`](./VChat-Core.md) · [`./next-ui-lifecycle-architecture.md`](./next-ui-lifecycle-architecture.md)

---

## 1. 定位、设计借鉴与测试边界

盲目随机点击 UI 会产生大量前置条件不合法的无效动作、脆弱的固定毫秒 `sleep` 以及无法复现的偶发失败。VCPChat 主聊天操作序列测试融合了业界四类成熟工程实践：

- **QuickCheck / fast-check 状态机模型**：维护独立于 DOM 细节的轻量参考模型（`ModelState`），每个动作（Action）显式声明 `precondition(model)`、`execute(driver, fixture)`、`transition(model, result)` 与语义化静止后置条件，支持确定性缩减（Delta-Debugging）。
- **XState 路径与状态边覆盖**：通过 `SequenceCoverage` 统计动作、相邻动作对（Action Pair）、压缩状态转换边、故障注入点与终态分布，并在多轮门禁中强制校验关键必达边（Required Edges）。
- **FoundationDB 确定性仿真与故障调度**：使用版本化伪随机数发生器（`PRNG_VERSION = 'mulberry32-v1'`，`TRACE_VERSION = 1`）与受控上游 HTTP 桩（`Controlled VCP Fixture`），将并发流完成顺序、网络断连、HTTP 503、渲染进程重载（`reload`）与崩溃（`crash`）转化为可由单一 `seed` 100% 复现的显式动作。
- **Playwright / Puppeteer 脱敏诊断工件**：通过 Puppeteer + CDP 驱动隔离临时 `AppData` 下的真实 Electron 实例，失败时自动留存完整动作轨迹、模型/实测快照、主进程与渲染进程生命周期指标、控制台异常及窗口截图。

**明确边界**：
- 主窗口仅测试唯一规范布局（`html[data-ui-mode="next"]`），所有断言面向用户可观测业务语义与跨进程所有权指标，不绑定易变的内部 CSS 类名。
- 测试主体聚焦于 **助手/群组切换、话题增删改查、草稿与附件、流式/非流式发送与中断、并发跨话题流、左右侧栏与工作区交互、全局设置自动保存以及渲染器重载/崩溃恢复**；Ask Nova、外观工作台与内嵌子视图作为低权重 Overlay 与逆序 IPC 故障样本纳入，第三方前端插件运行时与动态壁纸明确排除在外。

---

## 2. 端到端被测链路拓扑（Electron ⇄ Rust `VChat-Core` ⇄ 受控 VCP 桩）

在当前主聊天架构下，操作序列测试验证的是 **渲染器、Electron 主进程与本地 Rust `VChat-Core`（`vcp_chat_data_service`）** 的完整真实协作闭环，仅在最外层上游模型网关处替换为进程内确定性 HTTP 服务：

```mermaid
flowchart LR
    Runner["Seeded Runner (Puppeteer/CDP)<br/>main-chat-sequence.js<br/>Reference Model + SequenceCoverage"] -->|"真实控件交互 & CDP 故障注入"| Renderer["主窗口 Renderer (renderer.js)<br/>mainChatSendOwner / chatCoreClient<br/>订阅 /v1/chat/view (16ms 帧流)"]
    Renderer <-->|"chatAPI (preload.js)"| Main["Electron 主进程 (main.js)<br/>chatCoreHost / chatCoreRuntime<br/>chatCoreMaterials / coreHistoryWriter"]
    Main <-->|"POST /v1/chat/submit · stop · history<br/>GET /v1/chat/events"| Core["Rust VChat-Core 本地进程<br/>请求拼装 / 排队调度 / history.json 落盘"]
    Core <-->|"OpenAI-compatible JSON / SSE<br/>POST /v1/chat/completions · /v1/interrupt"| Fixture["Controlled VCP Fixture<br/>hold / release / chunk / fail / disconnect"]
    Runner -.->|"控制并发完成顺序 & 断言请求"| Fixture
```

- **真实核心持久化路径**：用户消息提交（`POST /v1/chat/submit`）、话题并发流生成、中途停止（`stop`）及流式终态写入 `history.json` 全部经由真实的 `VChat-Core` 进程执行，磁盘历史文件绝不写入临时的 thinking 占位脏记录。
- **渲染器崩溃与重载隔离**：当序列执行 `reload-during-stream` 或 `crash-during-stream` 时，主进程 `senderTaskRegistry` 自动清理绑定于旧文档的发送者句柄，新渲染文档重连 `VChat-Core` `/v1/chat/view` 并恢复 `lastOpenItemId` / `lastOpenTopicId` 持久状态，验证无孤儿流帧或悬挂资源。

---

## 3. 参考模型（`Reference Model`）与观测快照（`ObservedSnapshot`）

### 3.1 `ModelState` 结构（`tests/support/main-chat-sequence.js`）

```js
{
  boot: 'fresh' | 'unconfigured' | 'ready' | 'reconnecting',
  identity: null | { type: 'agent' | 'group', id: string },
  topicId: null | string,
  conversation: 'empty' | 'history' | 'sending' | 'streaming' | 'cancelling' | 'failed',
  messages: { durable: number, visible: number, hasThinking: boolean },
  draft: { text: string, attachments: number },
  shell: { left: string, right: string, activeTab: string },
  overlayStack: string[],
  embedded: null | { action: string, state: string },
  inFlight: Record<requestId, { kind: string, owner: string, phase: string }>,
  rendererReloads: number,
  rendererCrashes: number
}
```

### 3.2 只读脱敏 `ObservedSnapshot`

每步动作静止后采集的实测快照严格保持只读，且 **不包含任何消息正文、API Key、真实用户路径或凭据**：

- 主窗口存活态、渲染器就绪态、当前选中助手/群组 ID 与当前话题 ID。
- 已落盘历史消息计数、可见活动流消息计数、空会话欢迎态可见性。
- 输入框草稿长度、附件数量、发送/停止按钮可用与繁忙态（`aria-busy`）。
- 左右面板展开态、几何边界（有限非负且可恢复）、Overlay 栈与当前活动焦点所在表面。
- 顶部活动标签、内嵌子视图会话快照以及 `VCPLifecycleInspector.snapshot()` / `snapshotMain()` 返回的 `LifecycleScope`、监听器、`TaskHandle`、主进程任务与 Electron 进程数。

---

## 4. 动作目录（Action Catalog）与受控 VCP 桩

### 4.1 三类权重动作族

1. **主聊天核心动作**：选择/切换助手与群组；新建助手/群组（确认或取消）；创建、切换、删除话题（含并发创建代数竞态与删除最后一个话题）；编辑/保留输入草稿与附件；发送非流式与流式消息；通过 `sequence-hold-<key>` 挂起多话题并发流并按任意逆序 `release(key)` 完成；主动停止生成、HTTP 503 失败（`sequence-fail`）、SSE 半途断流（`sequence-disconnect`）；消息编辑、删除与重新生成。
2. **主窗口外壳与设置动作**：左右侧栏折叠与拖拽缩放；通知中心打开、过滤切换与清理；全局设置与侧栏设置打开、修改并经 `SettingsSaveCoordinator` 完成保存或触发 `Escape` 关闭；助手搜索、主题切换、消息呈现模式切换；内嵌应用打开与“创建尚未完成即立刻关闭”的逆序销毁场景。
3. **故障注入与恢复动作**：流式生成中途触发渲染器 `reload` 或 `crash`（多种子运行自动控制主动 crash 次数低于主进程 60 秒 3 次熔断阈值）；独立侧聊/交互表面与主聊天窗口并发请求时的取消隔离验证（取消独立表面请求绝不误杀主窗口在途请求）。

### 4.2 领域有界静止契约（Domain-Scoped `whenSettled`）

测试框架不引入掩盖竞态的全局 `whenIdle()` 或盲目固定 `sleep`，而是按独立领域所有者等待确定性完成语义（均支持 `AbortSignal` 与超时自动退订）：

- **Identity / Selection**：等待助手目录最新加载令牌与 `topicSelectionReadiness` 修订号共同静止，旧代数加载结果无法满足新选择。
- **Creation**：按 `CreationController` 代数与操作 ID 区分弹窗打开、模型列表拉取与提交落定（提交校验失败但保持可编辑亦属确定性静止终态）。
- **Settings**：通过 `SettingsSaveCoordinator` 操作状态与 `vcp-settings-save-result` 跟踪真实保存落定，不把未提交输入误判为悬挂异步任务。
- **AppTabHost & NextShell**：结合 `AppTabHost` 同步修订号与外壳标签恢复、原生 `WebContentsView` 创建/关闭异步操作表判定静止。

---

## 5. 不变量体系、五维覆盖率门禁与失败缩减

### 5.1 持续不变量与静止检查点（Quiescent Checkpoint）不变量

- **持续成立**：列表高亮项、顶栏标题与当前会话权威身份一致；空状态绝不与历史消息或活动流式气泡同时可见；同一发送意图仅对应唯一请求终态；主窗口始终存活，`Escape` 仅关闭 `EscapeDispatcher` / Overlay 栈顶元素。
- **静止检查点成立**：参考模型与 `ObservedSnapshot` 的会话身份、话题 ID 及消息计数一致；磁盘 `history.json` 重载后完整重建且无临时流标记，失败或已取消请求绝不伪装成完整回复；无孤儿流式 DOM、悬挂 IPC 任务、残留 Overlay 租约或泄漏的 `WebContentsView`；多轮运行后 JS Heap、事件监听器、活动 `LifecycleScope` 与 Electron 进程数不发生正向泄漏斜率。

### 5.2 五维覆盖率（`SequenceCoverage`）与失败工件

`SequenceCoverage` 实时汇总 **Action、相邻 Action Pair、压缩状态转换边、故障注入类型、Trace 终态** 五类覆盖指标，并在多轮门禁前先执行确定性 `required-edge` 前缀以保证关键边 100% 命中。一旦断言失败：

1. 自动通过确定性 Delta-Debugging 分块剔除无关动作、缩短参数并重放验证，提取最小复现序列（可固化入 `tests/fixtures/main-chat-sequences/`）。
2. 在忽略目录 `screenshots/main-chat-sequences/<timestamp>-<seed>/` 写入版本化 `trace.json`、`coverage.json`、错误栈、脱敏业务与生命周期快照、控制台日志、主进程 `stderr` 及现场截图，并在终端直接打印一行可复制复现命令。

---

## 6. 运行命令

```powershell
# 1. 纯模型与确定性序列单元回归（零 Electron / 零网络，纳入 check:ui-system）
node --test tests/main-chat-sequence-model.test.js

# 2. 默认种子真实 Electron + VChat-Core 主聊天操作序列回归
npm run test:electron-main-chat-sequences

# 3. 指定种子精确重放
$env:VCPCHAT_SEQUENCE_SEED="m9-resource-slope"; npm run test:electron-main-chat-sequences

# 4. 发布前多轮（20×30 步）资源斜率与必达边覆盖门禁
$env:VCPCHAT_SEQUENCE_SEED="m9-resource-slope"
$env:VCPCHAT_SEQUENCE_RUNS="20"
$env:VCPCHAT_SEQUENCE_STEPS="30"
npm run test:electron-main-chat-sequences
```
