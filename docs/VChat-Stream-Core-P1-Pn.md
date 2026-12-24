# VChat Stream Core | P1 → Pn

2026-12-24 · ProjectForge ph928 · 设计基线，非已实现能力。续工先读本图、工程账本及 git status；改动同步更新里程碑。未授权不分派、不部署。

## 终局与硬约束

VCPToolBox 继续负责模型与工具循环。VChat 本地 Core 负责运行事实；窗口只读投影并发送显式命令。运行拓扑 `(agent|group, itemId, topicId) → messageId → operationId/generation → seq → segment/revision`，群聊发言人不是群身份。每次重试新代际，旧生产者、旧确认、迟到终态不得复活；无 operationId 的旧入口限原 owner。消息事务独立有序；Topic 只串行化准入、版本仲裁、历史变更，不持锁等网络。操作取消与观察解绑分离。服务驻留不等于断线续传。

观察拓扑 `display → window → surface/generation → viewport → message/segment`，多对多。渲染资格只管视觉，不得关闭桌面推送、语音、情绪、桌宠、未读、压缩/Handoff、暂挂、Flowlock、摘要或保存。事实输入有界且不可静默丢弃；允许合并和跳过视觉中间帧。原始协议无损，展示文本与模型上下文不得混用。每次事务唯一写者，普通桌面历史沿现有 authority → history.json → CDS 镜像，不增加数据库；群聊不双写，临时会话保持原策略。

## P1 | 本地投影门

- 先测后改：同一脚本 N=1/5/10/20/50，固定分片、FC 预览/替换/取消、突发回执与工具静默；对比全可见、只看一条、全后台。手动帧 fixture 统计唤醒/播放/恢复；隔离 Electron fixture 另量主进程解码、IPC 数/字节、消费排队、rAF、Layout/Paint、输入延迟 p95/p99 和堆。不可用 Node 帧计数冒充实机性能。
- streamManager + mainChatComposition：非当前 conversation 保留文本、桌面语法消费、FC 封存和可重建草稿；切出立即撤销排队、定时唤醒，切回 reconcile 直接追平，静默时无需新 chunk。已有可见流不因重复 reconcile 跳播。隐藏文档不等于非当前话题。沿用 V5 stable/tail、动画岛冻结、DOM 恢复，不改变 IPC/保存/窗口取消。
- 验收：后台正文和预览零新增播放帧；切走已有队列、跨片标记、同片回执+正文、并行群聊、重试、终态竞态、语音不退化。按工程批次回退，测试先行。

## P2 | 普通单聊无窗口闭环

1. 分离 terminal model 与视觉 postprocess：streamTransientHistory、mainChatStreamConsumer、mainChatSurfaceAdapter、streamManager。终稿携带 usage、assistantSegments、草稿和失败部分；DOM 丢失/切换/异常不否决提交，保存状态独立反馈。失败 retain + admission uncertain，不误释放。提交成功后准入释放或 relay、摘要、Flowlock 等一次执行，明确超时与恢复。
2. 应用级宿主先复用 Electron Main、StreamSession/Coordinator 与现有 history mutation authority；从 senderTaskRegistry 抽出受控 operation owner，窗口只得授权观察/取消。迁走 chatManager 中依赖选择态的配置、历史、预算与工具边界决策，保留中止和 Handoff。不可直接删除 cancelOnNavigation。逐入口开关，旧任务原路收尾，新任务二选一，禁止双提交。
3. 最小订阅：原子订阅+水位快照；Delta 带 operationId/baseRevision/revision，历史提交水位去重。每观察者一个在途 Dirty，ACK 后复查最新版本，限制字节与滞后，缺口换快照。控制事件可靠有序，不依赖 rAF。验收：真实 Electron 隔离回放，关窗/刷新且宿主存活仍完成工具循环、零无订阅正文 IPC、重开无缺片、重复终态只写一次、显式取消/保存失败可核验。未过门不迁其他入口。

## P3–Pn | 理想架构与放行顺序

- P3 统一增量事实：原文+不可变封存段+活动尾；正文/FC 多槽草稿/回执/工具边界一次解释。大段内容引用和懒加载，按权限及寿命回收。上下文账本按历史版本、配置和模型失效，增量估算，安全点权威复核。视觉只保留 received/projected revision 与播放游标。消费端独立限流、失败隔离。
- P4 群聊普通/邀请/重做、侧聊、Assistant、Voice、桌面逐入口接入。保留 groupchat 自有提交和临时策略，语音不随气泡停播。跨窗口租约 L0 无观察、L1 状态、L2 低频尾部、L3 实时；限权、防旧 surface 污染；多观察者互不阻塞。回放每条入口的成功/失败/取消/重复提交。
- P5 Rust 数据面：N 状态机、M 共享异步线程，有界邮箱、公平配额、重 CPU 独立池，长回执切片，满载暂停读取或有界临时存储，明确失败而非无界堆积。迁 SSE/协议/预算/快照，Main 留窗口权限与系统桥。先影子回放比对字节、事件顺序、终稿和副作用意图，影子无写权限。CDS 共宿或 sidecar 依故障域、峰值和部署实测决定；核对真实二进制路径。逐代际回退。
- P6 视觉调度可按压测提前：视口优先、近屏预热、离屏冻结，窗口共享毫秒预算，有界可中断任务、防饥饿，滚动读写分批；保留岛和稳定 DOM 身份。测同屏群聊、超长回执、多屏与输入延迟。
- Pn 无头驻留、V工程/桌面监控、移动端与 CLI 共享运行态；显式授权、撤销、资源上限、退出策略、崩溃日志与幂等恢复。无后端续接凭据只报告中断，禁止自动重放有副作用的工具。独立评审后放行。

## 进度

2026-12-24 P1 首批，基线 ec804b8c。b4701 三条红测 → b4702 streamManager 播放门 → b4703 同 Surface 多路回放。复用现有 reconcile 接线。手动帧模型切出后 100 个字符：平滑队列 106→0，待播消息 1→0；N=1/5/10/20/50 交错各 100 片且只看一条，renderTimers.size 恒为 1，后台快照完整。专项 234/234；额外 animation-island 套件有历史异常断言失败（1348，内存加载 HEAD streamManager 亦复现）及一项跳过。未部署。下一步隔离 Electron 回放、跨片工具/FC 切换与终态竞态专项，之后 P2。不可把待播消息数当成物理 rAF 数或帧耗时。

2026-12-24 续工 b4705–b4714：跨片工具标记双切换通过；导航丢失终稿、后处理阻塞提交两条红测转绿。P2a 主窗普通单聊 prepareStreamTerminal 先交付模型，视觉 Promise 单独跟踪；终态写 currentHistory 前复查视图。UI 同步通知错误不影响保存结果。HTTP fixture 补 CJS 宿主依赖。node --test tests/*stream*.test.* tests/*chat-history*.test.* tests/main-chat-surface-adapter.test.mjs tests/main-chat-response-body.test.mjs tests/hosted-fc*.test.* 283/283。扩展套件另有 attachment owner 断言、selection-race 超时未归因。

node scripts/bench-stream-surface.cjs：隔离 Electron 固定 SSE 行解码 → 真 IPC → streamManager，简化 DOM，非完整客户端。14 组完成，N=50 × 30 片，观察 0/1/50 时待播峰值 0/1/50，正文 IPC 都是 1500；单轮 IPC 到回调 p95 0.88/0.75/1.12 ms，非性能承诺。无真实网络工具回执、复杂布局/绘制、输入 p99 或堆验收。首次隐藏窗口节流超时，改用 showInactive、父进程清理临时 profile。

下一步：补真实 adapter 经 bridge 的重试/迟到保存状态及缺 DOM 补建标记竞态，确认装饰超时与释放；抽离模型和提交后业务至应用宿主再切 sender 所有权。当前仅解耦异步视觉等待，仍依赖 Renderer 创建模型/发起提交；关窗不断流、零正文 IPC 均未实现，未部署。

### P2b · 2026-12-24 · b4716–b4729
主窗受管普通流式单聊：Main chatStreamLane 按请求持有 controller；以发起时配置和历史为预算基线，归并 FC、计算安全点、执行预约及硬中止，生成终稿。Stop 由原请求端点收尾，受管快照按 operation 核对并包含未发尾片；IPC 不接受内部 relay 控制。首片/间隔 ≥24ms 直送，密集片 12ms 或 32 片或估算 64KiB 触发，超大单片不拆。Preload 还原逐片回调。不是 ACK 背压，仍有后台正文传输。群聊、副窗、侧聊等旧入口不迁。
回归 323/323（main-chat-response-body、tool-loop*、*stream*、main-chat-send-owner、main-chat-surface-adapter、*chat-history*、hosted-fc*、sender-task-registry）；git diff --check 通过。隔离 Electron 14 组，50×30 片观察 0/1/50 时均 800 正文包，待播峰值 0/1/50，分片到回调 p95 14/14.2/14.48ms。额外 preload-registry 本地 readDocumentAnimationLibrary channel 断言未解决。非全量客户端验收。
按莱恩要求独立应用宿主留待 CDS 联合设计；未改 CDS、未部署。当前仍由 Renderer 驱动历史提交、实际压缩和提交后 relay/Flowlock；文档销毁仍取消。后续补窗口生命周期、Stop 快照超时/首包竞态、持久化状态代际、长 FC 大回执负载及订阅水位测试。

### P2c · 2026-12-24
主窗普通单聊接上应用级宿主和正文订阅，`mainChatStreamHost` 默认关闭，设计见 VChat-Stream-Core-P2-Host.md。Main 提交终稿并收尾准入一次；窗口只订阅正在显示的话题的正文，状态与控制事件另走。保存失败改为 retain + uncertain，排队和租约都保留（仅宿主路径）。占位出现后、发出前停止不再发请求（不受开关影响）。
隔离 Electron 回放（本地假 SSE，真实 feed、桥和消费端，气泡用内存代替）连续两次通过：工具循环中刷新，新文档无缺片无重复，终稿写一次；无人订阅时 50 片正文 IPC 为 0，切回一次快照补齐；显式停止写一次并断开上游；保存失败保持占用，刷新后写成一次再释放；关窗后收完工具回执并写一次；重建窗口接回且不重复写。重复终态由 tests/chat-stream-host.test.mjs 覆盖。
未验证：完整客户端界面、真实后端与真实模型、macOS 关窗重建、长时间驻留。群聊、侧聊、语音等入口未迁，未改 CDS，未部署。

### P2d · 2026-12-24
独立审查后修复主窗宿主的七处竞态：所有保存成功路径走同一个推进；归宿主的请求按租约令牌认归属，过期文档和已淘汰回执明确拒绝，不回落旧通道；撤回成为独立操作，由宿主等写入落定后删除问答再释放；会话就绪、显式停止、失败后补存各有通知。另有一处与宿主无关：请求发出前刷新，话题占用不再留到重启（开关关闭时也生效）。
隔离 Electron 回放新增三项并通过：无窗口且有排队时保存先失败后成功，窗口回来才推进；首包前、首包刚发出、已有正文时撤回，磁盘不留问答；确认推进后立刻刷新，新文档接着发出。未验证范围同 P2c。

### P4 侧聊、划词助手、语音 · 2026-12-24
三个入口各自开关接上应用级宿主，默认关闭，设计见 VChat-Stream-Core-P4-Entries.md。侧聊由宿主写一次，刷新后不断流；划词助手和语音仍是临时会话，宿主不写历史，随窗口取消。桌面没有自己的流式请求，不接。订阅层增加 L0–L3 与主进程授权，L2 和跨窗口授权目前没有使用者。
隔离 Electron 回放通过：侧聊成功、重复保存、停止、生成中刷新、刷新后先失败再由宿主补存，每条只写一次；划词助手与语音的成功、限流、停止、关窗都不落盘，窗口隐藏时朗读仍取到全文，关窗断开上游。开关关闭时事件与原来一致，由 tests/chat-stream-host.test.mjs 覆盖。
未验证：完整客户端界面、真实发声、真实后端与模型。群聊另行接入。

### P2e · 2026-12-24
P2d 复审又发现同类缺口：释放途中关窗丢排队、登记前撤回后刷新、取得占用途中连刷两次、删除成功但释放失败、非流式误释放、旧文档迟到的请求、过期撤回误删。改为先定状态表再按表收敛，见 VChat-Stream-Core-P2-States.md：每层只有一个归还函数，失败一直重试；取得、确认、派发、保存、归还、撤回都带文档标识；没有窗口时推进只登记；撤回、保存、归还互相独立；主进程里的事没结束不归还。准入宿主部分与开关无关。
随机时序测试（tests/stream-occupancy-random.test.mjs）在 P2d 代码上重现上述问题，失败可用种子重放。它另外发现：按停止时恰好在推进，或停止时准入日志写失败，排队消息既不发送也不交还；提问发出前按了停止再刷新，新文档又替它重新生成并覆盖。均已修复。未验证范围同 P2c。

### P4 群聊 · 2026-12-24
群聊的用户发言、邀请（含 JEV 会话中的每次发言）、重做三条入口接入运行事实，`groupChatStreamHost` 逐入口开关，默认关闭，设计见 VChat-Stream-Core-P4-Group.md。`groupchat.js` 仍是唯一写者；会话身份是群，发言人只在消息里；每次发言一个新代际。正文只发给正在看的窗口，切回用快照补齐；刷新后接回进行中的发言、刷新期间结束的发言和 JEV 运行状态。终稿没写成时给出明确失败，气泡不再悬空。
tests/group-stream-host.test.mjs 28/28：三条入口各回放成功与工具调用、上游失败与断流、取消、切走切回、刷新接回、开关关闭；另有重复提交、串行与优雅停止、JEV 插队与裁决期间刷新、保存失败、非流式、桌面推送、旧代际迟到事件。相关旧测试的失败项与基线相同（附件 owner、路由源码断言、hosted-fc-rendering、preload 登记表各一）。
隔离 Electron 回放（本地假 SSE，真实 feed、桥、消费端、streamManager 与暂存历史，正文排版从简）连续两次通过，三条入口各走一遍：工具循环中刷新；后台 50 片增量正文 IPC 为 0；停止并断开上游；刷新期间恰好结束不漏不重；关窗后写一次、重建窗口接回。
未验证：完整客户端界面、真实后端与真实模型、真实 JEV 裁判。`main.js` 已给 groupChatHandlers 传入 `getMainWindow`。未部署。
随机时序测试（tests/group-occupancy-random.test.mjs）又查出群聊排队与占用的八处既有缺口（开关开、关都有），已修，列在 P4-Group 文档。
