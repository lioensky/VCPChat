# VChat 托管 Function Calling

VChat 通过 `vcptools-v1` 托管函数调用协议接入上游原生 `tool_calls`：工具校验、执行与同轮 `role: tool` 循环留在 VCPToolBox 后端，客户端仅负责声明 `vcptools`、消费流式 `tool_calls` 与回执分段落盘、多轮历史投影展开及前端卡片渲染。

相关文档：聊天核心与视图流见 [VChat-Core.md](./VChat-Core.md)，单聊请求组装见 [VChat-Core-Context.md](./VChat-Core-Context.md)，群聊组装见 [VChat-Core-Group.md](./VChat-Core-Group.md)。

## 1. 线缆声明与落盘契约

### 1.1 出站请求声明（`vcptools-v1`）

开启托管原生 FC 的会话在请求体尚未包含 `tools`、`tool_choice`、`functions`、`function_call` 时，由 Rust 核心（`rust_chat_data_service/src/core/context/body.rs`，群聊对应 `rust_chat_data_service/src/core/context/group.rs`）或一次性/对局 JS 请求构造器（`modules/chat/hostedNativeFc.js` 的 `applyHostedNativeFc`）注入：

```json
{
  "tools": [
    {
      "type": "function",
      "function": {
        "name": "vcptools",
        "description": "Call one server-managed VCP tool per call...",
        "strict": false,
        "parameters": { "type": "object", "additionalProperties": true }
      }
    }
  ],
  "tool_choice": "auto",
  "vcpchatExtensions": {
    "hostedNativeFc": "vcptools-v1"
  }
}
```

- 服务端在聊天鉴权后识别 `vcpchatExtensions.hostedNativeFc === "vcptools-v1"` 与顶层 `vcptools` 声明，剥离扩展字段后向模型下发工具，并在同一条 SSE 流中向客户端回传 `tool_calls` 展示帧（不依赖全局 `VCP_FC_FORWARD_TO_CLIENT`）。无该标记的同名第三方工具声明原样透传。
- 客户端不执行工具、不合成 `TOOL_REQUEST` 文本块、不要求私有 SSE 事件；若上游网关吞掉 `tool_calls` 字段，客户端不从可见回执反推结构化调用。

### 1.2 同气泡分段存储（`assistantSegments`）

- Rust 收流器（`rust_chat_data_service/src/core/reply/fc.rs`、`rust_chat_data_service/src/core/reply/segments.rs`）消费 `choices[].delta.tool_calls`（以及非流式 `choices[].message.tool_calls`），按 `index` 拼接保留原始 `id`、`function.name` 与 `function.arguments`。
- 同一条 `assistant` 历史消息在保存完整平面正文 `content` 的同时，按时间序持久化 `assistantSegments`：
  - 正文段：`{ "content": "..." }`
  - 结构化调用批：`{ "tool_calls": [{ "id": "...", "type": "function", "function": { "name": "vcptools", "arguments": "{...}" } }] }`
  - 已封口回执段：`{ "content": "...", "receipt": true }`
  - 中断参数草稿（未收齐流时）：`{ "tool_call_draft": [...] }`
- **回执封口边界**：紧跟在 `tool_calls` 段之后的文本须以 `<<<[VCP_TOOL_BATCH_START:<batchId>]>>>` 开头（外层可带 `<<<[ROLE_DIVIDE_USER]>>>`），收齐匹配的 `<<<[VCP_TOOL_BATCH_END:<batchId>]>>>`（带角色外壳时同时收齐行尾 `<<<[END_ROLE_DIVIDE_USER]>>>`）后封口为 `receipt: true`；其后的模型续答切入下一条普通正文段。Rust 核心 `segments.rs` 与前端 `modules/chat/hostedToolHistory.js`（`splitLeadingReceipt`、`appendAssistantSegmentText`）执行完全一致的切段规则。
- **平面编辑对账**：消息文本编辑器只编辑平面字符串，`modules/chat/hostedToolHistory.js` 的 `reconcileEditedAssistantSegments` 先将 `CRLF`/`CR` 归一化到 `textarea` 的 `LF` 坐标空间，再将编辑差量映射回对应文本分段，不破坏结构化 `tool_calls` 记录。若平面 `content` 与各文本段拼接结果不一致，或旧历史无 `assistantSegments`，自动回退至普通单消息路径。

## 2. 历史重放展开与预算估算

### 2.1 出站多轮投影

原生 `assistant(tool_calls) → tool(tool_call_id)` 仅属于后端当轮工具循环内存。历史消息在下一次请求发送前，统一将单气泡内的已封口轮次展开为标准多轮对话 **`assistant(正文) → user(可见回执)`**：

| 链路 | 执行模块 | 投影行为 |
|---|---|---|
| 单聊、侧聊、语音、划词、独立聊天 | `rust_chat_data_service/src/core/context/select.rs`（`expand_hosted`） | 剥除 `assistantSegments`、`tool_calls`、`tool_call_id`、`function_call`；按已封口回执拆为交替的 `assistant` 正文与 `user` 可见回执（剥去外层 `ROLE_DIVIDE_USER` 包裹，保留批次摘要原文一次）；附件仅挂在首段 `assistant`。实时携带 `tool_calls` 且无正文的消息由 `rust_chat_data_service/src/core/context/mod.rs` 置 `content: null` |
| 群聊成员发言 | `rust_chat_data_service/src/core/context/group.rs`（`project`） | 调用 `select::expand_hosted` 将单层群消息展开为带 `[成员名的发言]: ` 前缀的多段 `assistant` 发言与 `user` 回执，媒体附件随首段发出（游戏群对局的 JS 对照实现为 `Groupmodules/groupHostedHistory.js`） |
| 学术任务与上下文压缩 | `modules/chat/hostedToolHistory.js`（`expandHostedHistoryMessage`） | 供 `modules/chat/chatContextPipeline.js` 与 `modules/chat/contextCompactionState.js` 复用；压缩通过 `onSealedCalls` 回调提取已封口原生 `dailynote` 调用参数以维护宿主日记状态，其余参数归入保真审计源 |

- **未闭合末尾保护**：末尾没有匹配闭合回执的 `tool_calls`，以及以 `<<<[ROLE_DIVIDE_USER` 或 `<<<[VCP_TOOL_BATCH_START` 开头的半截回执文本，保留在本地历史气泡中供展示，但绝不作为对话正文或伪造结果向上游重放。

### 2.2 Token 预算与工具返回处接力

- **静态历史估算**：`rust_chat_data_service/src/core/context/estimate.rs`（`message_tokens`）在消息无顶层 `tool_calls` 时遍历累加 `assistantSegments[].tool_calls` 的序列化 Token 估算值，产出 `prefixEstimate` 与 `budget: { base, limit }`。
- **单聊流式计量与压缩中继**：`rust_chat_data_service/src/core/reply/relay.rs`（`Scanner`）把流式正文与已到达的 `tool_calls` 参数同步计入当轮预算。达到 `contextTokenLimit` 时，核心必须等当前结构化回执整体封口（含 `END_ROLE_DIVIDE_USER` 外壳）后才在工具返回处中止，发 `prepare`（`kind: "compact"`）请主窗口压缩后再续接原任务。群聊与侧聊不开启自动压缩。

## 3. 渲染管线与工程观察

托管 FC 在渲染进程按职责拆分为独立模块：

| 模块 | 职责 |
|---|---|
| `modules/renderer/hostedToolCallRendering.js` | `createHostedToolCallCard`、`prepareHostedAssistantSegments`、`renderHostedAssistantSegments`：渲染静态/重开气泡中的托管调用批次与原生 `DailyNote` 专用卡片，统一收集并一次性提交消息级样式 |
| `modules/renderer/liveFcCards.js` | 直播流中按顶层 JSON 键值增量词法提取参数、原地更新卡片并保持用户手动展开/折叠状态（`patch`），实时渲染原生 `DailyNote` 预览 |
| `modules/renderer/fcDraft.js` | `createDraftDecoder` 与 `createDraftView`：面向流式展示的字符串转义解码与生成中/接收中断参数草稿卡，不对未闭合 JSON 做修复或 `JSON.parse` |
| `modules/renderer/hostedToolSummary.js` | 解析 `[本轮工具调用摘要:]…[本轮工具调用摘要结束]`、归类执行状态（成功/失败/拒绝/超时/取消/跳过）并提取记录 ID（`tcrId`） |
| `modules/chat/hostedToolHistory.js`（`mayBecomeReceipt`） | 调用段之后的流式尾段在回执标记尚未收齐或批次尚未封口前暂缓当作普通正文渲染，封口后直接收进工具卡，消除流式跳动 |
| `modules/renderer/historyRenderScheduler.js` | 历史首挂与离屏恢复复用 `RenderWorker`、跨话题模板缓存与会话取消：Worker 按槽独立编译各正文段与回执段（未闭合围栏或标签不跨段吞噬），`tool_calls` 槽置 `null` 留给宿主 DOM 挂载 |

- **工程作用域与文件变动观察**：单聊工程话题同时观察旧文本工具块与托管 FC 分段（`modules/chat/hostedToolFields.js`）；原生调用仅识别明确的 `vcptools` / `tool_name`，不从 `JEV` 语义路由描述猜测目标插件；消息级文件变动仅从同一完整批次的可见成功回执确认。

## 4. 作用域开关与配置

- **内置开关规则**：`official:builtin_hosted_native_fc`（JS 定义见 `modules/chat/hostedNativeFc.js`，Rust 规则解析见 `rust_chat_data_service/src/core/context/rules.rs`）。
- **管理入口**：在 **高级回复 → 管理规则** 顶部配置默认启停、作用范围（`agent` 仅单聊 / `group` 仅群聊 / `global` 全局；出厂默认关闭、`agent`）及 `vcptools.function.description`（最多 4000 字符，留空恢复默认英文说明）。
- **覆盖与隔离**：该规则作为运行时开关（`runtimeSwitch: true`）不向系统提示词注入文本。范围内的单聊 Agent 或群聊可通过 `conversationOverrides` 局部覆盖；群聊读取群自身覆盖而不继承发言成员的单聊配置；标题生成、上下文压缩、翻译、输入润色与独立游戏对局不继承；关闭托管 FC 不会禁用传统 `<<<[TOOL_REQUEST]>>>` 文本工具链。