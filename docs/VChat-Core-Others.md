# 旧流路径的其余使用方与迁移顺序

基线 `38241853`。行号均指该提交。范围：主窗口单聊发送、群聊以外，仍经 `send-to-vcp` 或 `vcp-stream-event` 的部分。

## 0. 先看这几条

基线上已经断开、迁移时要一并接回的：

- **插件派发与唤醒单聊没有接收方。** `topicSponsorDelivery.js:122` 仍走 `admission.submit`，`topicMessageAdmissionHost.js:77` 向窗口发 `topic-admission:advance`，渲染端已无 `onTopicAdmissionAdvance` 订阅（只剩 `preloads/api/chat.js:90`）。按代码推断：15 秒后以“推进请求未获确认”暂停（同文件 72-76），未实机验证。
- **核心回复不发 `vcp-stream-event`，也不发 `chat:stream-payload`**（`chatHandlers.js:1570-1625、1877`）。桌宠、侧栏情绪立绘、两个插件卡片、调用轨迹收不到主聊天单聊。
- 桌宠停止按钮对核心回复无效（`DeskPetmodules/mainWindow/bridge.js:64` 调 `interruptVcpRequest`）。

迁移的硬障碍：

- `chatCoreHost.js` 的 `fromWindow` 只接受主窗口，语音与划词窗口虽有同一套 `chatCore*` preload 接口，调用会被拒。
- `voicechat.html:10-15` 的 CSP 没有 `connect-src`，`default-src 'self' data:` 会拦住到 `127.0.0.1` 的视图订阅。划词窗口为 `connect-src *`，无此问题。
- `coreReplyRequest.js` 只按磁盘历史与 Agent 配置组装请求，带不上语音提示词、侧聊模型与父快照。

## 1. 使用方

### 1.1 侧聊（`sidechat_…`）

| 项 | 现状 |
|---|---|
| 发送 | `sideChatSurfaceOwner.js:360` 调 `chatManager.sendMessage`，带自己的 `conversation` 与 `domRenderer`；`chatManager.js:2856` 因 `request.conversation` 走旧路，`:3172` `sendPrepared`，context 为 `{agentId, topicId, itemType:'agent', …}`。父快照由 `getContextHistory`（`:352`，`chatManager.js:2743、3075`）拼在历史前 |
| 接收与渲染 | 主窗口 `mainChatEventBridge` → `mainChatSurfaceAdapter` 的 `vcpStreamBridge`/`mainChatStreamConsumer`；`chatManager.js:3098` 在 `streamConsumerRegistry` 登记路由，转给侧栏自己的 `domRenderer` |
| 历史 | 与普通话题同构：`UserData/<agent>/topics/sidechat_…/history.json`，另有 `sidechat-child.json` 标记与 `sidechat-metadata.json`；不写入 `config.topics`（`sideChatHandlers.js:347-390`）。终稿由 `chatHistoryPersistence` 读合并写（不走 `persistAssistant`） |
| 停止 | `sideChatSurfaceOwner.js:372、861`：`AbortController` 加 `operation.cancel`（`chatManager.js:3117`）→ 中止接口，超时则本地收尾 |
| 重新回复 | `sideChatSurfaceOwner.js:793-850`：内存截断后带 `replacedMessageIds` 重发，新提问落盘前磁盘不动 |
| 特殊 | 删父话题连带删子目录（`chatHandlers.js:1178` → `sideChatHandlers.js:659`；归档见 `topicArchiveHost.js:46`）；删分支级联（`sideChatHandlers.js:392`）；关标签页即删根侧聊（`sideChatSurfaceOwner.js:1218`）；支持非流式；不参与心流锁、通知、自动命名；删改消息另走 `saveHistory`（`:127`） |

核心已有：`submit`（话题文件已存在，身份直接可用）、`removeFrom` 做重新回复、`stop`、按话题订阅视图。

缺：
- `submit` 携带并持久化的组装参数（模型），在 `prepare` 原样带回；父快照由组装方按话题读元数据。
- 删除话题前的 `discard`：中止上游、清掉记录与排队。现在删目录后请求仍在跑（保存时才发现作废）；`stop` 会把排队留在 `returned` 里无人签收。
- 侧栏要处理 `queues`/`returned`（忙时发送由拒绝变为排队）。

行为变化：`removeFrom` 在入场时生效，回复失败时旧回答不再保留（与主聊天一致）；非流式变为流式接收。

已完成（上表为改造前的现状）：侧栏的发送、停止、排队、重新回复都是 `submit`/`stop`，模型与父快照的去处放在 `submit.options`，由 `coreReplyRequest.js` 应用；侧栏可见时自带一个 `chatCoreClient`（`side-chat/core-session.js`），隐藏即断开；删子话题前先 `discard`；子话题的历史写入经 `coreHistoryWriter`。

### 1.2 语音聊天（`voicechat_<agentId>`）

| 项 | 现状 |
|---|---|
| 发送 | 独立窗口。`voicechat.js:54、715` 用编排器直接 `sendToVCP`，context 仅 `{agentId, topicId}`，带 `systemPromptAppend`（语音口语化），强制流式 |
| 接收与渲染 | `voicechat.js:762` `onVCPStreamEvent` → `windowStreamRuntime`（`:429`）→ `vcpStreamBridge` + `mainChatStreamConsumer` + 本窗口 `streamManager` |
| 历史 | 只在内存（`memoryChatRepository` + `createTransientChatHistoryPersistence`）。点关闭按钮时 `:118-145` 新建话题、整段写入、AI 命名。直接关系统窗口或崩溃则丢失 |
| 停止 | `:320` `interruptVcpRequest` 后本地 `cancel`；无重新回复 |
| 特殊 | 边收边读（`createStreamSpeechOwner` `:421`，喂入点在 `windowStreamRuntime`）；桌宠投递 `:736`，按 `voicechat_<agentId>` 识别语音会话（`deskpet/petHandlers.js:157`、`petIpc.js:157`、`petContext.js:115`、`petMainBridge.js:111`） |

建议：**首次发送时就建真实话题**（`createNewTopicForAgent`，标题先用“语音通话 时间”），之后全部 `submit`，关闭时只做命名与 `stop`。不需要核心支持无历史话题，且消除关窗丢失。代价：会话中话题列表即可见。桌宠改为由主进程记录语音窗口当前话题，不再靠前缀。

缺：窗口准入（`chatCoreHost.js`）、CSP、`submit` 组装参数（语音提示词）、`chat:*` 挂钩对核心回复的事件源。朗读接在 `chatCoreClient` 的 `stream` 参数外面包一层即可（begin/append/finish）。

### 1.3 划词助手（`assistant_chat`）

| 项 | 现状 |
|---|---|
| 发送 | `rust_assistant_engine/ui/assistant.js:34、411`，同语音；context `{agentId, topicId:'assistant_chat'}`，强制流式。`assistantHandlers.js` 只管开窗与递交 `assistant-data`（`:1109-1155`），不发请求 |
| 接收与渲染 | `assistant.js:432` → `windowStreamRuntime`（`:267`） |
| 历史 | 内存；关闭按钮时 `:97-125` 另存为新话题。附件以 `assistant_chat` 为话题名入库（`:440、500`） |
| 停止 | `:215` 中止后本地 `cancel`；无重新回复 |
| 特殊 | 单例窗口复用：再次划词时 `:299、309` 直接清空内存历史，旧会话不保存、旧请求不中止；关系统窗口同样丢失 |

建议与缺口同语音。窗口复用时先 `stop` 旧话题再建新话题（旧会话随之自然保留，属行为变化）。`action:'open'` 时不发送就不建话题。语音与划词可共用一个 `auxChatSession.js`（建话题、订阅、发送、停止、关窗命名）。

**已完成（E）。** 两个窗口都经 `modules/renderer/auxChatSession.js`：第一次发送时 `createNewTopicForAgent` 建真实话题（“语音通话 时间”“划词助手 时间”），发送、停止、重新回复都是 `chatCoreCommand`（发送带 `immediate`，话题忙时核心直接拒绝，窗口不做排队），回复由本窗口的 `chatCoreClient` 订阅视图画出；关窗只 `stop` 并按内容起名，直接关系统窗口时也 `stop`。`voicechat_<agentId>`、`assistant_chat` 两个假话题名不再出现（划词的附件入库仍用 `assistant_chat` 作目录名）。

- 准入：`chatCoreHost` 的 `getAuxWindows`（语音窗口与划词窗口的 `BrowserWindow`）。按窗口对象认，且必须是顶层框架；辅助窗口只能 `submit`、`stop`、`withdraw`、`resume`、`confirm-returned` 和取视图地址，不能 `history`、`waiting`，也收不到 `prepare`。
- 请求组装：仍由主窗口答复 `prepare`。这些话题是普通 Agent 话题，组装只读磁盘上的配置与历史；窗口特有的只有两项，随 `submit.options` 带去：`systemPromptAppend`（语音提示词，替换默认的表情提示追加）、`stream: true`。没有放进主进程：组装链（`chatContextPipeline`、正则、Tavern、工作区占位符）是渲染端模块，搬一份等于提前做 `VChat-Core-Context.md` 的事。主窗口刷新期间到的请求留在主进程的 `waiting` 里，页面起来后取走；超过 60 秒核心暂停排队，窗口在消息列表下显示原因与“继续”“撤回”，提问不丢。
- 历史：全部由核心写。窗口里的编辑、删除经 `save-chat-history` → `HistoryMutationQueue` → `coreHistoryWriter`，与主窗口相同。
- 桌宠：`voiceChatSessions` 记下语音窗口报来的话题（`voice-chat:session-topic`），`isSessionTopic(agentId, topicId)` 取代 `voicechat_` 前缀判断。
- 行为变化：会话中话题列表即可见；主窗口对这些话题的回复照普通话题处理（完成通知、话题活动）；没发出就关窗会留下一个空话题。

### 1.4 学术任务（scholar `taskDispatch`）

`taskDispatch.js:11-28` 在主进程自组单条消息（不含历史），`backgroundTransport.send`（`chatHandlers.js:2247`）直接调 `sendToVCP`，`stream:false`；`topicId = messageId`，不存任何历史；结果由模型调 `ScholarController` 交卷，返回值只用来判错。中止为 `AbortSignal` 加 `/v1/interrupt`（`tasks.js:58、115`）。调用方 `scholarHandlers.js:55`。

它**不是聊天**，是唯一经 `sendToVCP` 的一次性调用：改为主进程的 `complete({messages, modelConfig, requestId, context, signal})`（非流式，带中止）。位置：新文件 `modules/services/vcpComplete.js`，请求体构造从 `sendToVCP`（`chatHandlers.js` 约 1630-1915）抽到 `modules/services/chatRequestBody.js`，与 `prepare` 共用。不必进 Rust：没有话题、队列和保存。

**已完成（B）。** 请求体的最后一段加工在 `modules/chat/chatRequestBody.js`（`normalizeRequestMessages`、`buildChatRequestBody`），`sendToVCP` 与 `modules/services/vcpComplete.js` 共用；`createVcpComplete({readSettings, getMusicState, appDataRoot})` 给出 `complete({messages, model | modelConfig, requestId, context, signal, settings}) → 正文` 与 `interrupt(requestId)`。学术任务已改走它，`backgroundTransport` 已删。一次性请求不触发 `chat:*` 挂钩，不记调用轨迹、心情和模型使用频率。

### 1.5 主聊天里尚未走核心的调用（归主聊天）

| 调用 | 位置 | 换法 |
|---|---|---|
| 重新回复 | `messageContextMenu.js:1643`（自组请求，经 `topicAdmission` 保存） | `submit{removeFrom, trigger:'reply'}` |
| 续写 | `event-listeners.js:293` | `submit{trigger:'reply', prompt}` |
| 心流心跳 | `Flowlockmodules/flowlock-integration.js:223` | 同上，`immediate:true`；完成通知改订阅主进程事件 |
| 压缩后接续 | `chatManager.js:2856`（`checkpointMessageId`）→ `:3172` | 核心的压缩接续 |
| 插件派发与唤醒 | `topicSponsorDelivery.js:122` | 单聊直接 `chatCore` `submit`（消息、提示词、派发去重键） |

群聊（`groupChatHandlers.js:164、370` 发事件）归群聊任务。

### 1.6 只监听 `vcp-stream-event` 的

| 位置 | 需要什么 | 换法 |
|---|---|---|
| `VCPDistributedServer/Plugin/AgentSoulSideCard/plugin.js:2429` | 只要结束 | 渲染端派发的回复结束事件 |
| `…/GuanLanTerminal/plugin.js:1011` | 只要结束 | 同上 |
| `modules/renderer/agentEmotionFeed.js:14`（`sidePaneLauncherWiring.js`） | 开始、正文增量、结束、失败 | `chatCoreClient` 增加 `onTurn` 观察口（当前话题）；别的话题只有 `activity` 起止 |
| 桌宠（`deskpet/index.js:31-34` 挂钩） | 请求开始、系统提示追加、正文、结束 | 主进程订阅核心事件流；提示追加放进组装 |

第三方插件若订阅 `chatAPI.onVCPStreamEvent` 也会失效，删除前需在更新说明里写明。

### 1.7 不经 `send-to-vcp` 的一次性请求

话题命名、翻译、摘要**都没有**调用 `send-to-vcp`，各自直接 `fetch`，不阻塞删除旧路径。以后要统一时并入同一个 `complete`：`topicSummarizer.js:62`、`Groupmodules/topicTitleManager.js:158`、`ipc/scholarHandlers.js:150`、`scholar/translate.js:14`、`Translatormodules/translator.js:271`、`renderer/inputOptimization.js:24`、`renderer/peleRepair.js:650`、`musicLyricsTranslate.js:153`、`chat/contextCompactionService.js:275`（流式，随压缩迁移）、`deskpet/idleRunner.js:136`、`VCPHumanToolBox/renderer.js:832`。

## 2. 核心需要补的接口

1. `submit.options`（不透明 JSON，随排队项持久化，在 `prepare` 带回）：模型覆盖、系统提示追加。不含地址与密钥。
2. `POST /v1/chat/discard {topic}`：删除话题、删侧聊子话题前调用。
3. `chatCoreHost` 放行语音与划词窗口的 `command`、`view`（按本项目窗口判定）；`prepare` 仍只发主窗口。
4. 核心回复的事件源：主进程由 `chatCoreHost.onFrame` 派发挂钩（含正文增量）；渲染端 `onTurn`。
5. `chatCoreClient`：每个观看面一个实例即可（主聊天、可见的侧栏各一条连接，注意同源 6 条上限，不可见时 `dispose`）；`describe`、`stream` 本就由外部传入。若改为一连接多话题，重订阅时不能对全部话题 `forget()`。

不需要：无历史回复、调用方自带消息（归 `complete`）、新的所有者类型或存储位置。视图令牌现为全局只读一枚（能看任意话题），窗口都是本地页面，暂不做分窗口令牌。

## 3. 顺序与分工

| 序 | 工作 | 主要文件 | 依赖 |
|---|---|---|---|
| A | 核心补接口 1、2 | `core/{mod,topic,store,tests}.rs`、`chatCoreHost.js`、`coreReplyRequest.js`、`preloads/api/chat.js` | 无，先做 |
| B | 抽请求体构造，加 `complete`，迁学术任务 | `chatRequestBody.js`、`vcpComplete.js`（新）、`chatHandlers.js`、`taskDispatch.js` | 无 |
| C | 事件源与监听方 | `chatCoreHost.js`、`chatCoreClient.js`、`deskpet/*`、`bridge.js`、`agentEmotionFeed.js`、两个插件 | 无 |
| D | 侧聊 | `sideChatSurfaceOwner.js`、`sideChatWiring.js`、`side-chat/persistence.js`、`chatManager.js`、`sideChatHandlers.js`、`renderer.js` | A |
| E | 语音与划词 | `auxChatSession.js`（新）、`voicechat.js/.html`、`assistant.js`、`chatCoreHost.js`、`deskpet/pet{Handlers,Ipc,Context,MainBridge}.js` | A、C |
| F | 主聊天剩余与插件派发 | 1.5 所列 | A |
| G | 删除旧路径 | 第 4 节 | B–F 与群聊 |

B、C 可与 A 并行。`chatHandlers.js`（B、F）、`chatCoreHost.js`（A、C、E）、`chatManager.js`（D、F）有交叉，需约定先后。

## 4. 全部迁完后可删除

| 文件 | 行 | 当前引用方（不含测试） | 还卡在 |
|---|---|---|---|
| `chat/vcpStreamBridge.js` | 182 | `mainChatSurfaceAdapter.js:3`、`windowStreamRuntime.js:1` | 侧聊、语音、划词、主聊天、群聊 |
| `chat/streamCoordinator.js` | 269 | `vcpStreamBridge.js:1` | 同上 |
| `chat/streamSession.js` | 103 | `streamCoordinator.js:1`、`chatStreamLane.js:5`、`scripts/run-chat-contract-invariants.mjs`、`scripts/test-chat-transcript-snapshot.mjs` | 同上 |
| `chat/chatEventContract.js` | 42 | `streamSession.js:2`、`scripts/fixtures/chat-contract-invalid.mjs` | 同上 |
| `chat/streamTerminalPayload.js` | 33 | `mainChatStreamConsumer.js:1`、`chatStreamLane.js:13` | 同上 |
| `renderer/mainChatStreamConsumer.js` | 274 | `mainChatSurfaceAdapter.js:4`、`windowStreamRuntime.js:2` | 同上 |
| `renderer/windowStreamRuntime.js` | 71 | `voicechat.js:6`、`assistant.js:6` | E |
| `chat/chatHistoryPersistence.js` | 146 | `renderer.js:1`、`voicechat.js:3`、`assistant.js:3` | D、E、F、群聊 |
| `chat/memoryChatRepository.js` | 18 | `voicechat.js`、`assistant.js` | E |
| `chat/streamConsumerRegistry.js` | 61 | `mainChatSurfaceAdapter.js:2`（使用方 `renderer.js:1465` → `chatManager.js:3098`） | D、F |
| `renderer/mainChatEventBridge.js` | 39 | `renderer.js:8` | 全部 |
| `renderer/nonStreamingEventConsumer.js` | 116 | `renderer.js:212` | 群聊、F |
| `renderer/unsavedReplyRecovery.js` | 98 | `mainChatSurfaceAdapter.js:8` | D、F、群聊 |
| `services/chatStreamLane.js` | 145 | `chatHandlers.js:1627、1952`、`scripts/bench-stream-surface.cjs` | F |
| `services/toolLoopHandoff.js` | 98 | `chatHandlers.js:9`、`chatStreamLane.js:4` | F |
| `chat/sleepStreamRequests.js` | 71 | `chatHandlers.js:23` | B、D、E、F |
| `chat/sleepStreamIdle.js` | 76 | `chatHandlers.js:22`、`sleepStreamRequests.js:3`、`Groupmodules/groupchat.js:39` | 另加群聊 |
| `interruptHandler.js` | 43 | `renderer.js:198`（经 `:1024` 注入右键菜单与发送按钮） | D、F、群聊 |

文件内删除：
- `chatHandlers.js`：`sendToVCP` 的非核心部分（1557-2155，共约 600 行，扣除抽走的请求体构造）、`send-to-vcp`、`tool-loop:compression-ready`、`interrupt-vcp-request`、`backgroundTransport`（2155-2254）。
- `mainChatSurfaceAdapter.js`：`createStreamCapabilities` 与 bridge（约 14-336 中的流部分）；其中的自动命名、通知、心流完成处理要先搬到事件订阅。
- preload：`sendToVCP`、`onVCPStreamEvent`、`interruptVcpRequest`、`setToolLoopCompressionReady`。
- `coreReplyRequest.js`（41 行）在组装移入核心时删，本轮保留。

保留：`streamManager.js`（核心视图仍用它投影）、`streamTransientHistory.js`（投影需要；随 `chatStreamLane` 删掉一个引用方）、`contextCompactionStream.js`。

同步处理：引用上述文件的测试（`vcp-stream-bridge`、`stream-coordinator`、`main-chat-*`、`window-stream-runtime`、`chat-history-persistence`、`stream-consumer-registry`、`tool-loop-handoff*`、`side-chat-*`、`topic-relay-*`、`tests/helpers/side-chat-surface-fixture.mjs` 等）和检查脚本 `scripts/check-chat-kernel-consumers.mjs`、`check-next-delta-contract.mjs`、`check-artifact-plane.mjs`。
