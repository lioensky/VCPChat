# VChat 附件交互全闭环架构说明书

## 1. 目标与范围（In Scope / Out of Scope）
- **In Scope**
  1. **三端暂存区胶囊可打开/编辑（主聊、群聊、副屏 Side-Chat 统一）**：点击图片走内置 `image-viewer`（0ms 零阻塞秒开，标注写回时按需懒查引用），点击文件/代码/文档走统一安全编辑调度流；支持原地热更新及「编辑中途发送消息」后的 `_clientEditUid` 追踪续接（覆盖未发送暂存、Admission 在途队列、已落盘历史三态）。
  2. **已发送 User 块附件无损小眼睛显隐**：沿用 AI 工具卡小眼睛交互语言替换原红色 `×`；左键轻点原地切换 `att.hiddenInContext`（零整楼重绘、零视口跳动）；单聊、群聊历史、群聊邀请发言、右键重生成、草稿优化、副屏重生成全线过滤 `hiddenInContext === true` 的文本与多模态帧。
  3. **防误删双轨彻底删除**：在小眼睛按钮上，**右键点击直接删除 + Toast 提示**（拦截外层气泡右键菜单，不弹窗），**左键长按 2000ms**（>180ms 渲染红色环形蓄力环，中途松手/滑出取消并抑制 `click`）彻底删除；彻底删除仅修改消息历史 JSON，严禁删除物理磁盘文件。
  4. **实时引用 & Hash 快照双轨安全编辑与「存储轴 ⊥ 引用轴」正交写回**：
     - 实时引用（`isLiveReference === true`）：每次点击编辑必弹作用域选择框（展示全库关联话题/楼层数与可折叠明细），二选一：`直接编辑原磁盘文件` vs `另存为 VChat 独立快照后编辑`。
     - Hash 快照（`!isLiveReference`）：绝不原地篡改 `attachments/<oldHash>.<ext>`，一律在系统临时目录 `os.tmpdir()/vcpchat-attachment-edits[-uid]/p<pid>_<sid>/<originalName>` 中完成（Linux/macOS 启用 `uid` 隔离与 `0o700/0o600` 权限，启动清旧残留、`will-quit` 同步 `rmSync` 清零）；保存后经 `storeFile` 生成新 `<newHash>` 与最新 `extractedText / imageFrames / pdfMeta`。
     - 逆向引用感知与纯内存事件驱动索引：`attachmentReferenceIndex.js` 以 `~1.2MB` 纯内存倒排 Map 对齐 `Agents/` 与 `AgentGroups/` 多代际真实目录（零额外磁盘缓存库），启动延迟 1.5s 后台分片预热，挂载 `HistoryMutationQueue.onHistoryWritten` 实时同步并合流 `TopicMessageAdmission.snapshot()` 在途队列，实现亚毫秒级、零滞后引用计数；$N \ge 2$ 时弹出作用域选择框（精准标注唯一 `[当前]` 角标与同楼双胞胎 `附件 #N`），任选单点 CoW 或全库级联热同步。
     - 存储与引用正交：保存字节始终先经 `storeFile` 安全落盘；若原楼层或暂存项已被删除，如实返回 `orphanedTarget: true` 弹出温和提示而不丢用户修改。
  5. **多模态编辑合龙**：内置 `image-viewer` 携带 `editTarget` 时显示「将标注结果写回附件」按钮并复用同一单点/级联写回链路；PDF/Office 外部编辑过滤 `~$*` / `.swp` 等锁文件并以 `EBUSY` 退避重跑 `storeFile` 重抽文本/页图。
  6. **三端对称与主进程单一写盘权威**：补齐副屏隔离渲染器的附件 `messageCommands`；已发消息单点/级联写回统一在主进程经 `HistoryMutationQueue.mutate` 与 `TopicMessageAdmission.mutateQueuedMessageAttachments` 串行落盘，前端复用 `chatManager.syncHistoryFromFile`（已补强附件变化 UI 刷新）零冲突热更新。
  7. **三端暂存区与已落盘消息块附件拖拽/键盘调序**：复用 `SortableJS`（`forceFallback: true`）构建纯 ESM 适配器 `modules/renderer/attachmentSortable.js`，覆盖主聊、群聊、副屏暂存胶囊区（实时联动 `mainChatDraftOwner` 话题草稿顺序持久化）与已落盘 User 消息块（原地移动 DOM 保活 `<audio>/<video>` 播放流、动态 `dataset.attachmentIndex` + `_clientEditUid` 双锚寻址、视频卡左上角对称握把保护原生底部进度条、`EscapeDispatcher` 无损取消、拖拽期暂挂 Rust 划词钩子、离屏冷壳驱逐锁与高度缓存同步、3 秒停止撤回 `sentDrafts` 顺序同步）。
  8. **跨容器自由拖拽编排（`attachmentTransferCoordinator` + `attachmentModelAdapter`）**：
     - 保持 `SortableJS` 容器内原地 DOM 移动（零 `<audio>/<video>` 中断），当指针跨越源容器边界时由单文档 Hit-Test 协调器 `modules/renderer/attachmentTransferCoordinator.js` 接管：解锁单附件容器（`length >= 1`）起拖，支持所有已发 `user` 消息块（含 0 附件空气泡及无壳 `panel`/`immersive` 20px 透明热区）、主窗暂存区与副屏 Side-Chat 暂存区之间的任意互投。
     - 默认为 **移动（Move）**（保留原 `_clientEditUid` 与 `hiddenInContext`，同会话跨楼层走 `transferAttachmentBetweenMessages` 单事务双楼层原子写盘，跨端/跨暂存区走先增后删失败自动回滚）；按住 `Ctrl` 或 `Alt` 实时切换为 **复制（Copy）**（幽灵卡呈现 `+ 复制` 胶囊并由 `cloneAttachmentForCopy` 重铸全新 `_clientEditUid`）；拖拽途中按 `Escape` 无损取消；悬停离屏冷壳（`vcpDomEvicted`）时通过 `offscreenWindow.hold()` 即时唤醒并延迟回收。
     - 完整保留 CAS 独立快照与三类实时引用（`workspace` 含 `workspaceRef`、`note`、`external` + `binarySkipped` / `oversizePathOnly`）的全部元数据，在实时引用文件卡与暂存胶囊 `28×28` 图标槽左上角渲染 `14×14` Cutout-Ring 微徽章（工作区靛青、笔记琥珀、外部翠绿；CAS 快照无角标）。
  9. **已发 User 消息多维增补新附件（阅读态直落盘 ⊥ 编辑态事务草稿）**：
     - **阅读态（非编辑态即时持久化）**：外部系统文件直拖入气泡（立即渲染 `.message-attachment-pending-card` 乐观加载占位，支持 Electron 44 `getPathForFile` 工作区实时引用识别、`Alt` 源文件链接与 `>1MB` Oversize 弹窗）、右键菜单 `添加附件…` / `从剪贴板粘贴为附件`（主进程零权限直读系统位图或纯文本），以及聚焦已有附件卡按 `Ctrl+V` 定点插入紧邻槽位。
     - **编辑态（单楼层独占事务缓冲 `messageEditAttachmentBar`）**：在主聊、群聊与副屏编辑框下方挂载可见附件编排栏（支持栏内调序/移除与左键常规、右键源文件链路的 `+ 添加附件` 胶囊），挂载 `@` 笔记/工作区浮层补全（`mentionAutocomplete`，捕获期隔离 `Escape` 不误退编辑态），保存时无 `@{` 走 0-await 同帧同步乐观落盘快路径（`tryPrepareCommitSync`），含 `@{"path1" | "path2"}` 时异步展开并在坏引号/坏路径时阻断提交且 100% 保留草稿，支持纯附件增删保存；外部拖入编辑中气泡自动汇入草稿栏。
     - **剪贴板三语境分流（`attachmentIngestPipeline`）**：输入框暂存区（`composer`）`>2000` 字自动转 `.txt` 附件；消息编辑框（`message-edit`）仅拦截文件/图片而放行一切长度纯文本作为正文编辑；显式附件入口（`explicit-attachment`）任意非空文本或图片直转附件。
     - **空 User 块出站上下文三态校准**：`attachments.length === 0` 输出 `'(空消息)'`，附件全隐藏输出 `'(用户消息中的附件已从上下文隐藏)'`，其余无可内联内容输出 `'(用户发送了附件，但无文本或可内联内容)'`。

- **Out of Scope**
  - 不自研内嵌代码/富文本编辑器；不自动清理 `attachments/` 物理历史文件；不修改只读归档目录 `archived-topics/`。

## 2. 核心不变量与安全红线
1. **CAS 不可变性**：绝不原地覆写 `attachments/<sha256>.<ext>`；所有编辑产出快照均由 `fileManager.storeFile` 按实际字节 SHA-256 落盘，历史漂移文件仅温和提示归正而不删旧文件。
2. **跨平台可执行脚本防误执行**：`.py, .pyw, .bat, .cmd, .ps1, .psm1, .psd1, .vbs, .vbe, .js, .jse, .wsf, .wsh, .hta, .reg, .sh, .bash, .zsh, .command` 严禁直接执行（Windows 走 `notepad.exe`，macOS 走 `open -t`）；二进制可执行文件明确拦截。
3. **单一写盘权威与并发韧性**：已发消息写回统一串行过 `HistoryMutationQueue.mutate`（天然遵守归档墓碑守卫并免疫 `HISTORY_CONFLICT`）；前端 `chatManager` 附件变更配备 `HISTORY_CONFLICT` 自动重读纯函数重试、`optimisticSends` 未落盘乐观锁与副屏流式生成期历史写保护锁（流式期间锁止历史楼层 Move/写入防 `streamTransientHistory.finalize` 整表回写覆盖，同时自动降级放行 `Ctrl` Copy 跨屏拖出）；同话题跨楼层 Move 后外部编辑器 `Ctrl+S` 由 `_rebindReferencesAfterStore` 按 `clientEditUid` 跨楼层扫描寻回，拖回暂存区后由 `replaceByTarget` 原地热更新胶囊及顶层 `hash`。
4. **物理文件零误删与零目录污染**：移除消息附件或 CoW 换绑绝不删物理文件；临时工作副本位于系统临时区，不进入 `AppData/UserData`。