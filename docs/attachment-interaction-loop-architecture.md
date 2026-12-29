# VChat 附件交互全闭环架构说明书

> 定位：覆盖主聊、群聊与工作区侧聊（Side-Chat）三端输入框暂存区及已落盘 User 消息块的附件摄取、实时引用、无损上下文显隐、防误删双轨删除、安全外部编辑（CAS 写时复制 ⊥ 实时引用直改）、容器内调序、跨容器自由互投以及 Rust `VChat-Core` 单一历史写盘权威的完整架构参考。

---

## 1. 全局拓扑与持久化权威边界

VChat 的附件生命周期横跨 **渲染进程交互编排层**、**主进程文件系统与安全编辑服务层** 以及 **本地 Rust `VChat-Core` 历史与排队权威层**。物理字节的不可变存储（`attachments/<sha256>.<ext>`）与实时引用快照读取由主进程 `modules/fileManager.js` 持有；而单聊与群聊的消息排队及 `history.json` 落盘完全由 Rust `VChat-Core` 独占执行，主进程通过 `modules/services/coreHistoryWriter.js` 以 SHA-256 `expect` CAS 协议向核心提交历史与在途队列附件变更。

```mermaid
flowchart TB
    subgraph Renderer["渲染进程附件交互层 (modules/renderer/)"]
        Ingest["attachmentIngestPipeline.js\n双模选文件 · 路径直通拖拽 · 三语境剪贴板分流"]
        MainComp["mainChatAttachmentOwner.js + mainAttachmentInteractions.js\n主窗暂存胶囊 · _clientEditUid 追踪 · main:composer 端点"]
        SideComp["side-chat/attachments.js\n侧聊暂存胶囊 · 共享摄取与跨屏端点"]
        MsgCards["messageAttachmentRenderer.js + messageAttachmentDropZone.js\nmessageAttachmentTransfer.js · 已发 User 块渲染 / 小眼睛 / 蓄力删 / 热区投递"]
        EditBar["messageEditAttachmentBar.js + mentionAutocomplete.js\n消息编辑态独占事务草稿栏 · @ 补全与 @{...} 路径展开"]
        Dnd["attachmentSortable.js + attachmentTransferCoordinator.js\nattachmentModelAdapter.js · 原地保活调序与跨容器 Move / Copy"]
    end

    subgraph MainSvc["Electron 主进程附件与桥接服务 (modules/ + modules/services/)"]
        FM["modules/fileManager.js\nCAS storeFile · PDF/Office 抽取 · 三源实时引用快照"]
        RefIdx["attachmentReferenceIndex.js\n~1-2MB 纯内存倒排索引 (hash ⊥ path) · 零额外磁盘库"]
        EditMgr["attachmentEditSessionManager.js\n系统临时区隔离副本 · 脚本防执行 · 单点 CoW 与全库级联重绑"]
        HistQueue["historyMutationQueue.js + coreHistoryWriter.js\n归档墓碑守卫 · planHistoryEdit 差量规划 · createQueuedMessageSource"]
        Materials["chatCoreMaterials.js\n按需供给 attachmentFrames · attachmentText · liveReference"]
    end

    subgraph RustCore["Rust VChat-Core 权威层 (rust_chat_data_service/src/core/)"]
        CoreRoutes["POST /v1/chat/waiting · POST /v1/chat/history (expect SHA-256 CAS)\nhistory.rs RawValue 零重序列化原子替换 · topic/attachment_text.rs 正文回写缓存"]
        CoreAtt["attachments.rs\n远端上传 64MiB CAS 同构落盘 · 路径越界校验"]
    end

    Ingest --> FM
    MainComp <--> Dnd
    SideComp <--> Dnd
    MsgCards <--> Dnd
    EditBar --> Ingest
    MainComp <--> EditMgr
    SideComp <--> EditMgr
    MsgCards <--> EditMgr
    EditMgr --> FM
    EditMgr <--> RefIdx
    EditMgr --> HistQueue
    RefIdx <-->|"onHistoryWritten + waiting 快照合并"| HistQueue
    HistQueue <-->|"HTTP 本地回环 CAS 命令"| CoreRoutes
    Materials <-->|"POST /v1/chat/materials"| RustCore
    Materials --> FM
```

---

## 2. 分层模块职责矩阵

### 2.1 主进程与 Rust `VChat-Core` 权威层

| 模块路径 | 核心职责与所有权边界 |
| :--- | :--- |
| `modules/fileManager.js` | 内容寻址快照落盘（`storeFile` → `attachments/<sha256>.<ext>`）、PDF/Office 文本与页图提取（协同 `modules/services/pdfAttachmentService.js` 与 `modules/services/attachmentFrames.js`）、三类实时引用（`workspace` / `note` / `external`）构建及 `readLiveReferenceSnapshot` 四态读取（详见 [`./source-live-reference-architecture.md`](./source-live-reference-architecture.md)） |
| `modules/services/coreHistoryWriter.js` | 单聊与群聊历史的唯一主进程提交桥（`createCoreHistoryWriter`）：读取 `history.json` 计算字节级 SHA-256 `revision`，经 `planHistoryEdit` 生成最小 `remove / upsert / after` 或全量 `replace` 计划，携带 `expect: revision` 调用 `VChat-Core` `POST /v1/chat/history`（`HISTORY_CONFLICT` 时重读重算，最多重试 5 次）；同时提供 `waiting()` 与 `mutateQueuedMessageAttachments()`（封装为 `createQueuedMessageSource`），通过 `POST /v1/chat/waiting` 检索并就地 `upsert` 排队中或待退回消息的附件 |
| `modules/services/historyMutationQueue.js` | 话题级串行事务队列与归档墓碑守卫：单聊与群聊委派 `coreHistoryWriter` 落盘，副屏子话题（`sidechat_*`）亦经同一队列串行保护并在落盘后触发 `onHistoryWritten` 广播 |
| `modules/services/attachmentReferenceIndex.js` | 全库附件纯内存事件驱动倒排索引（约 `1–2 MB`，零额外 SQLite/磁盘缓存文件）：覆盖 `Agents/`、`AgentGroups/` 与 `sidechat_*` 子话题，启动延迟分片预热，订阅 `HistoryMutationQueue.onHistoryWritten` 实时增量刷新，并在查询时即时合流 `createQueuedMessageSource.snapshot()`（核心 `/v1/chat/waiting` 在途队列），实现亚毫秒级零滞后引用计数 |
| `modules/services/attachmentEditSessionManager.js` | 安全外部编辑会话管理器：维护最多 8 个并发会话（15 分钟空闲 TTL、350ms 文件监听防抖），在系统临时目录 `os.tmpdir()/vcpchat-attachment-edits[-uid]/p<pid>_<sid>/<originalName>` 创建隔离工作副本（POSIX `uid` 目录隔离与 `0o700/0o600` 权限，启动清理陈旧残留、`will-quit` 同步清空），处理锁文件过滤、`EBUSY` 退避重读、`storeFile` 新 Hash 落盘、单点 CoW 与全库 `cow-cascade` 重绑 |
| `modules/services/chatCoreMaterials.js` | 响应 `VChat-Core` 请求组装期的材料拉取（`attachmentFrames`、`attachmentText`、`liveReference`），详见 [`./VChat-Core-Context.md`](./VChat-Core-Context.md) |
| `rust_chat_data_service/src/core/history.rs` · `rust_chat_data_service/src/core/attachments.rs` · `rust_chat_data_service/src/core/topic/attachment_text.rs` | `VChat-Core` 历史与附件内核：`history.rs` 基于 `serde_json::value::RawValue` 原地更新目标消息并保持未修改楼层原始字节与既有 `timestamp`；`attachments.rs` 提供与 `fileManager.storeFile` 完全同构的 `64 MiB` SHA-256 附件仓与路径边界校验；`attachment_text.rs` 将首次抽取的文档正文异步缓存回历史消息（详见 [`./VChat-Core.md`](./VChat-Core.md)） |

### 2.2 渲染进程交互与编排层

| 模块路径 | 核心职责与交互契约 |
| :--- | :--- |
| `modules/renderer/attachmentIngestPipeline.js` | 统一外部摄取管线：封装文件选择器（左键常规模式 / 右键源文件实时引用模式 + `>1 MiB` 大文本勾选确认）、外部系统文件拖拽（优先经 Electron 44 `webUtils.getPathForFile` 走零拷贝路径流，回退内存 `FileReader`）以及剪贴板三语境分流矩阵 |
| `modules/renderer/mainChatAttachmentOwner.js` | 主窗口待发暂存附件状态机：分配并持久化 `_clientEditUid`，维护暂存胶囊预览渲染、拖拽顺序同步（`reconcileAttachmentsOrder`）及外部编辑完成后的 `replaceByTarget` 原地热更新 |
| `modules/renderer/mainAttachmentInteractions.js` | 主窗口附件交互装配器：向 `VCPAttachmentEditHelper` 注册当前活跃主话题提供者与编辑提交订阅（自动按 `scope` 同步磁盘新历史并提示孤儿目标或后台级联统计），并将主输入框注册为跨容器拖拽端点 `main:composer` |
| `modules/renderer/side-chat/attachments.js` | 工作区侧聊暂存附件与表情管理器：与主窗共用同一套摄取、排序、编辑弹窗与跨容器传输协调器，支持主窗与侧聊之间的双向直拖互投 |
| `modules/renderer/messageAttachmentRenderer.js` | 已发送 User 消息块附件渲染器：生成图片/音视频/文档卡片与 `28×28` 图标槽左上角 `14×14` Cutout-Ring 实时引用微徽章（工作区靛青、笔记琥珀、外部翠绿；CAS 快照无角标），挂载无损小眼睛上下文显隐（`syncAttachmentVisibilityDom`）、防误删双轨彻底删除、聚焦卡片 `Ctrl+V` 定点邻槽插入与容器内 Sortable 实例 |
| `modules/renderer/messageAttachmentDropZone.js` | 已发送 User 消息块投递热区：支持向所有已发 `user` 消息（含 0 附件空气泡及 `panel`/`immersive` 模式近邻磁吸热区）投递跨容器附件卡片或外部系统文件（即时渲染 `.message-attachment-pending-card` 乐观占位），并在悬停离屏冷壳（`vcpDomEvicted`）时调用 `offscreenWindow.hold()` 唤醒 DOM |
| `modules/renderer/messageAttachmentTransfer.js` | 已落盘消息附件槽位消歧与转移纯函数：`resolveTargetAttachmentSlot` 按 `_clientEditUid` 优先、无 UID 旧历史按唯一文件键回退定位槽位，禁止有持久化 UID 的附件误匹配同名兄弟项；提供同话题双楼层单事务原子移动/复制变换 |
| `modules/renderer/attachmentSortable.js` | 基于 `SortableJS`（`forceFallback: true`）的纯 ESM 调序适配器：在容器内原地移动 DOM 节点（零 `<audio>/<video>` 播放流中断），提供视频卡左上角对称握把（避让底部原生进度条）、`Alt+Arrow` 键盘调序、`EscapeDispatcher` 无损取消、拖拽期暂挂划词钩子、离屏驱逐锁与高度缓存刷新 |
| `modules/renderer/attachmentTransferCoordinator.js` · `modules/renderer/attachmentModelAdapter.js` | 单文档跨容器 Hit-Test 传输协调器与模型归一化适配器：当拖拽指针越出源容器边界时无缝接管，支持 `1+` 附件起拖、默认移动（Move，保留 `_clientEditUid` 与 `hiddenInContext`）、按住 `Ctrl` 或 `Alt` 实时切换复制（Copy，由 `cloneAttachmentForCopy` 重铸全新 `_clientEditUid`）及 `Escape` 全程无损回退 |
| `modules/renderer/messageEditAttachmentBar.js` | 已发 User 消息编辑态单楼层独占事务草稿栏（主聊、群聊、侧聊通用）：快照隔离 `draftEntries`，在 `.message-edit-textarea` 下方提供可调序/可删增的附件栏，挂载 `modules/renderer/mentionAutocomplete.js` `@` 补全（捕获期隔离 `Escape` 不误退编辑态），并在保存时处理 `@{"path1" | "path2"}` 路径集展开 |
| `modules/shared/attachment-edit-modal.js` · `modules/shared/oversize-file-modal.js` · `modules/shared/brace-path-mentions.js` · `modules/shared/source-link-helper.js` | 作用域选择模态框（实时引用直改 vs 另存快照、多处引用单点 CoW vs 全库级联）、`>1 MiB` 大文本勾选弹窗、`@{...}` 跨平台路径集语法解析与源文件链接辅助 |

---

## 3. 核心交互闭环与状态机契约

### 3.1 实时引用 ⊥ CAS 快照双轨安全编辑与在途续接

1. **零阻塞秒开与懒查引用**：
   - 点击图片胶囊或已发图片卡：0ms 直开内置 `image-viewer`（携带 `editTarget` 时显示「将标注结果写回附件」按钮，保存时复用同一单点/级联写回管线）。
   - 点击文档/代码/PDF/Office 附件：触发统一安全编辑调度流。
2. **「存储轴 ⊥ 引用轴」正交作用域决策（`modules/shared/attachment-edit-modal.js`）**：
   - **实时引用（`isLiveReference === true`）**：每次编辑均弹出作用域选择框，展示 `attachmentReferenceIndex` 统计的全库关联话题/楼层数与可折叠明细，由用户选择「直接编辑原磁盘文件」或「另存为 VChat 独立快照后编辑」。
   - **CAS 快照（`!isLiveReference`）**：绝不原地篡改 `attachments/<oldHash>.<ext>`，始终在系统临时隔离目录打开工作副本；当全库（含 `/v1/chat/waiting` 在途队列）同 Hash 引用数 $N \ge 2$ 时弹出作用域选择框（精确标注唯一 `[当前]` 角标与同楼同名双胞胎 `附件 #N`），支持选择 **单点写时复制（CoW）** 或 **全库级联热同步（`cow-cascade`）**。
3. **跨三态 `_clientEditUid` 追踪续接**：
   - 用户在输入框暂存区打开附件外部编辑后，即使中途点击发送使消息进入 `VChat-Core` 排队队列（`/v1/chat/waiting`）或已入场落盘至 `history.json`，甚至在同话题内跨楼层拖拽移动了该附件，外部编辑器按 `Ctrl+S` 时：
     - 保存字节先经 `fileManager.storeFile` 生成 `<newHash>` 并重抽最新 `extractedText / imageFrames / pdfMeta`（PDF/Office 自动过滤 `~$*`、`.swp`、`.tmp` 等临时锁文件，并对 `EBUSY / EPERM / EACCES` 执行 `[150, 300, 600, 900]ms` 退避重试）；
     - `attachmentEditSessionManager` 先通过 `createQueuedMessageSource`（`coreHistoryWriter.mutateQueuedMessageAttachments`）扫描核心在途等待队列执行 `upsert`，再通过 `HistoryMutationQueue`（`coreHistoryWriter.mutate`）按 `_clientEditUid` 跨楼层扫描已落盘历史写回，若附件已被拖回输入框暂存区则由渲染器 `replaceByTarget` 原地热更新胶囊与顶层 `hash`；
     - 若原消息楼层与暂存项均已被用户删除，保存字节依然安全落盘并返回 `orphanedTarget: true`，前端弹出温和提示而不丢失任何编辑成果。

### 3.2 已发送 User 消息块：无损小眼睛显隐与防误删双轨删除

- **无损上下文显隐（小眼睛按钮）**：
  - 左键轻点切换 `att.hiddenInContext`，通过 `messageAttachmentRenderer.js` 的 `syncAttachmentVisibilityDom` 与 `modules/renderer/messageContextVisibility.js` / `modules/renderer/messageVisibilityTransaction.js` 原地更新 DOM 状态与字段级 CAS 事务（零整楼重绘、零滚动视口跳动）。
  - 单聊、群聊、群聊邀请发言、右键重生成、草稿优化与副屏侧聊在组装出站上下文时全线过滤 `hiddenInContext === true` 的文本块与多模态图像帧。
  - **空 User 消息出站占位三态校准**：当 User 消息无正文文本时，`attachments.length === 0` 输出 `'(空消息)'`；存在附件但全部 `hiddenInContext === true` 输出 `'(用户消息中的附件已从上下文隐藏)'`；其余无可内联内容情形输出 `'(用户发送了附件，但无文本或可内联内容)'`。
- **防误删双轨彻底删除（仅改历史 JSON，零物理文件删除）**：
  - **右键小眼睛按钮**：拦截外层消息气泡菜单，立即从该楼层 `attachments` 移除并弹出 Toast 提示。
  - **左键长按小眼睛按钮 2000ms**：按住超过 `180ms` 渲染红色 SVG 环形蓄力进度环，满 `2000ms` 提交删除；中途松手或指针滑出立即取消并抑制后续 `click` 事件，避免误触显隐切换。

### 3.3 阅读态直落盘 ⊥ 编辑态独占草稿栏 & 剪贴板三语境分流

- **阅读态即时增补**：支持将操作系统文件直接拖入已发 `user` 消息气泡、在消息右键菜单点击 `添加附件…` / `从剪贴板粘贴为附件`，或聚焦某张已有附件卡按 `Ctrl+V` 在紧邻槽位插入新附件，全部经 `historyMutationAuthority` → `coreHistoryWriter` 原子写回。
- **编辑态单楼层事务缓冲（`modules/renderer/messageEditAttachmentBar.js`）**：进入消息编辑态时快照克隆当前附件列表至独立 `draftEntries`，外部拖入该气泡的文件自动汇入草稿栏；点击保存时若正文不含 `@{` 则走 0-await 同帧同步提交快路径，若含 `@{"path1" | "path2"}` 则异步展开路径集并在引号未闭合或路径失效时阻断提交且完整保留草稿，同时支持正文未改、仅增删或调序附件的保存提交。
- **剪贴板三语境分流矩阵（`modules/renderer/attachmentIngestPipeline.js`）**：

| 粘贴语境标识 | 剪贴板含文件 / 位图 | 纯文本 `> 2000` 字符（`LONG_TEXT_PASTE_THRESHOLD`） | 纯文本 `<= 2000` 字符 |
| :--- | :--- | :--- | :--- |
| `'composer'`（主聊 / 群聊 / 侧聊输入框） | 转为附件胶囊 | 自动转为 `.txt` 文本附件胶囊 | 原样粘贴入输入框正文 |
| `'message-edit'`（已发消息原地编辑框） | 转为编辑草稿栏附件 | **原样放行粘贴入编辑框正文**（不劫持长文改写） | 原样放行粘贴入编辑框正文 |
| `'explicit-attachment'`（右键「粘贴为附件」/ 聚焦附件卡 `Ctrl+V`） | 转为消息附件 | 转为 `.txt` 消息附件 | 任意非空文本直转 `.txt` 消息附件 |

### 3.4 跨容器自由拖拽编排语义

- **同话题跨楼层原子转移**：在主聊或侧聊同一话题的两个已发 `user` 楼层之间执行 Move 时，`messageAttachmentTransfer.js` 在单次历史变更事务内同时完成源楼层移除与目标楼层定点插入，经 `coreHistoryWriter` 一次 `POST /v1/chat/history` CAS 提交落盘，杜绝中间态丢卡或重复卡。
- **跨端 / 跨暂存区先增后删与流式写保护**：在主窗暂存区、侧聊暂存区与不同话题楼层之间互投时采用「目标端先落盘/入槽，成功后源端移除，失败自动回滚」策略；当某会话正处于流式回复生成期时，历史楼层自动锁定写操作（拒绝移入或 Move 移出），同时支持按住 `Ctrl` / `Alt` 以只读 **Copy** 模式将历史附件安全拖出至其他容器。

---

## 4. 安全红线与工程不变量

1. **CAS 物理不可变性**：`attachments/<sha256>.<ext>` 一旦落盘永不原地覆写；任何编辑产物均通过 `fileManager.storeFile` 按新字节内容寻址生成新文件，历史移除或 CoW 换绑绝不删除磁盘物理文件。
2. **跨平台可执行脚本与二进制防误执行（`modules/services/attachmentEditSessionManager.js`）**：
   - 18 类高危文本脚本扩展名（`.py, .pyw, .bat, .cmd, .ps1, .psm1, .psd1, .vbs, .vbe, .js, .jse, .wsf, .wsh, .hta, .reg, .sh, .bash, .zsh, .command`）严禁交由系统默认双击关联执行：Windows 强制使用 `notepad.exe` 打开，macOS 强制使用 `open -t` 文本编辑器打开。
   - 8 类二进制可执行与快捷方式扩展名（`.exe, .com, .msi, .msp, .scr, .pif, .lnk, .cpl`）直接硬拦截并给出安全提示。
3. **单一写盘权威与零目录污染**：单聊与群聊历史文件仅由 Rust `VChat-Core` 原子写入，主进程与渲染进程一切附件增删、调序、显隐与 CoW 重绑统一走 `coreHistoryWriter` CAS 协议；外部编辑工作副本严格限制在操作系统临时目录（`os.tmpdir()`），不污染 `AppData/`、`UserData/` 或只读归档目录 `archived-topics/`。

---

## 5. 关联权威文档与验证命令

- 源文件实时引用三态契约、`@{...}` 路径集语法与 `>1 MiB` 确认弹窗：[`./source-live-reference-architecture.md`](./source-live-reference-architecture.md)
- Rust `VChat-Core` 历史写入（`/v1/chat/history`）、在途等待队列（`/v1/chat/waiting`）与材料协议：[`./VChat-Core.md`](./VChat-Core.md) · [`./VChat-Core-Context.md`](./VChat-Core-Context.md)
- 工作区侧栏与分形侧聊附件宿主：[`./SIDE_PANE_ARCHITECTURE.md`](./SIDE_PANE_ARCHITECTURE.md)
- 核心回归测试：`node --test tests/attachment-interaction-loop.test.mjs tests/attachment-card-reorder.test.mjs tests/cross-container-attachment-orchestration.test.mjs tests/main-chat-attachment-owner.test.mjs tests/pdf-attachment-pipeline.test.mjs`