# VChat 工具卡右键：历史块精确定位与单卡删除契约

> 定位：Assistant 消息内工具调用卡与工具结果卡的右键单卡精确删除交互、原始文本/分段边界扫描不变量及 CAS 历史提交事务规范。

---

## 1. 范围与交互契约（P1 单卡独立删除）

本期实现独立单卡删除（不做跨卡整批联删与气泡内上下文压缩）：

- **右键工具调用卡 →「仅删除此工具调用」**：覆盖原生 Hosted Function Calling（FC）调用卡、文本 VCP / JEV 工具请求卡（`<<<[TOOL_REQUEST]>>>`）以及日记创建/更新与旧版 `<<<DailyNoteStart>>>...<<<DailyNoteEnd>>>` 块；原样保留所有已落盘的工具回执块。
- **右键工具结果卡 →「仅删除此工具结果」**：针对闭合的 `[[VCP调用结果信息汇总: ... VCP调用结果结束]]` 单卡，仅移除该完整结果块，原样保留对应调用记录、同批其他结果卡、批次界定符、角色外壳与批次摘要（批次标题与摘要栏不提供整批联删）。
- **零猜测拒绝原则**：不建立请求到回执的隐式配对映射；当原文哈希匹配不唯一、块未闭合、外层批次未封口或消息版本已变更时，一律拒绝删除。
- **与无损小眼睛显隐正交**：右键删除仅修改本地 `history.json` 与后续轮次出站上下文，不回滚已发生的外部工具副作用，亦不改变工具结果卡小眼睛上下文显隐（`modules/renderer/messageContextVisibility.js` + `modules/renderer/messageVisibilityTransaction.js`）的非破坏性切换语义。

---

## 2. 模块落点与数据不变量

| 模块路径 | 核心职责 |
| :--- | :--- |
| `modules/renderer/messageContextMenu.js` | 主聊天（及复用 `#chatContextMenu` 的侧聊 `modules/renderer/side-chat/message-actions.js`）右键菜单入口：识别点击落点卡片、校验流式忙碌态，并通过 `historyMutationAuthority` 提交串行历史事务 |
| `modules/renderer/toolCardHistoryEdit.js` | 纯函数定位与剪裁核心：`identifyToolCard`（从 `.md-content` 向外收敛顶层可编辑卡片 dataset）、`toolCardRevision`（绑定 `[content, assistantSegments, updatedAt]` 版本指纹）与 `removeToolCard`（按类型执行唯一性校验与同步剪裁） |
| `modules/renderer/toolRequestScanner.js` | `replaceToolRequestBlocks`：识别闭合的文本 VCP 工具调用块（兼容代码围栏/行内反引号隔离与 `「始escape」` 转义域） |
| `modules/renderer/toolResultRegions.js` · `modules/renderer/toolBatchRegions.js` | `collectClosedToolResultRanges`、`findToolResultEnd`、`collectToolBatchRanges`、`collectToolDataRanges` 与 `collectCodeDomainsOutsideToolResults`：精确划定闭合结果单卡、原子批次保护域与代码字面量边界 |
| `modules/services/coreHistoryWriter.js` | 将单条消息修改编译为携带 `expect` SHA-256 的 `POST /v1/chat/history` `upsert` 命令交由 Rust `VChat-Core` 原子落盘 |

### 核心数据不变量

1. **DOM 仅作命中线索，剪裁边界唯信原始消息模型**：
   - 原生 FC（`kind: 'fc'`）：凭 `[data-vcp-tool-call-id]` 在 `message.assistantSegments`（详见 [`./VCHAT_HOSTED_FUNCTION_CALLING.md`](./VCHAT_HOSTED_FUNCTION_CALLING.md)）中按唯一 `call.id` 定位，命中数不为 `1` 即拒绝；若该分段清空了最后一个 `tool_calls` 且无其余字段则一并移除空分段。
   - 文本请求与旧日记块（`kind: 'request' | 'legacy-note'`）：凭 `[data-vcp-tool-request-hash]` 或 `[data-vcp-legacy-note-hash]` 在受保护的工具数据域与代码域之外扫描精确原文哈希，命中数必须严格等于 `1`。
   - 工具结果卡（`kind: 'result'`）：凭 `[data-vcp-tool-result-hash]` 仅匹配已闭合且所属外层批次亦已闭合的单卡区间。绝不按工具名、先后顺序或相邻 DOM 节点兜底。
2. **串行 CAS 事务与双轨拼接一致性**：
   - 提交时在 `historyMutationAuthority.mutate` 事务回调内重新核验目标话题、消息 ID、流式空闲态与 `toolCardRevision` 快照；目标过期或正在流式写入时立即中止。
   - 当消息同时携带 `content` 字符串与结构化 `assistantSegments` 时，`removeToolCard` 校验分段文本拼接与 `content` 完全一致，并在单次提交内同步剪裁对应分段与 `content`，随后以提交成功的新模型重渲染消息（严禁先删 DOM 后写盘）。
3. **单删末尾 FC 后的孤儿回执归类**：
   - 删除某轮最后一个原生 FC 调用后，保留下来的工具回执及其完整角色外壳与批次界定符不作前端伪造改写；Rust `VChat-Core` 上下文组装管线（详见 [`./VChat-Core-Context.md`](./VChat-Core-Context.md)）按统一规则将其平稳归入 `user-systemfake` 文本上下文。

---

## 3. P2 预留边界：气泡内上下文压缩（本期 Out of Scope）

后续气泡内上下文压缩复用上述同一套消息内块边界扫描器，切点仅允许落在完整正文块与完整工具批次之间，严禁在工具调用与其共享回执批次之间落刀，以保持单条可见气泡与现有 `contextCompactionState`（`modules/chat/contextCompactionState.js`）检查点机制的正交兼容。
