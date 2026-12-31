# VCP Chat Data Service（VCP-CDS）

VCP-CDS 是 VCPChat 的中央聊天核心与数据服务，承载桌面聊天事务（`ChatCore`）、SQLite 查询镜像、Tantivy 全文搜索（DeepMemo / Hub 检索）以及面向 `rust_mobile_hub` 的内部回环数据面（`/v1/hub/*`）。

## 当前边界

- `history.json` 仍是桌面聊天兼容真源；所有聊天提交、流式收发、历史改写与附件库管理统一由 `ChatCore` 串行拥有。
- SQLite（`chat_data.sqlite3`，Schema v6）是单份归一化五表镜像（`owners`、`avatars`、`topics`、`messages`、`service_meta`）与 Hub 增量事件/变更序列索引（全局水位 `hub_epoch`/`hub_seq`，实体 `change_seq`，以及三平面话题水位 `change_seq` / `msg_change_seq` / `history_reset_seq`）。每条消息仅存唯一一份纯净桌面 `content` 与稀疏同步扩展槽 `extra_json`。
- Tantivy（`chat_search_index/`）是可删除、可重建的全文检索派生物，同时服务 DeepMemo 与 Hub 消息搜索。
- 面向移动端的局域网协议由独立的无状态网关 `rust_mobile_hub` 承接；`rust_mobile_hub` 通过回环 HTTP/SSE 消费 VCP-CDS 的 `/v1/hub/*` 与 `/v1/chat/*` 接口（含 `surface.v1` 异构客户端提交、语义消息修改 `/mutate`、归档话题索引/按需预览、以及离线回合尾追回灌 `/turns/append`）。
- 头像状态由 CDS 数据库持久化，全量 reconcile 以持久化路径、`mtime_ms` 与文件大小跳过未变化头像，watcher 事件显式重算 SHA-256。
- 所有历史写入严格校验来源 SHA-256、写入唯一临时文件并 `fsync` 原子替换；检测到并发修改或损坏时 fail-closed，不静默覆盖现有历史。

## 构建与部署

从项目根目录执行：

```text
npm run build
```

该命令调用：

```text
rust_chat_data_service/build-runtime.js
```

脚本先执行 Cargo Release 构建，再将当前平台的原生运行时复制到 Electron SDK 目录：

```text
modules/services/chatDataService/bin/<platform>-<arch>/
```

支持的运行时目录：

```text
win32-x64
win32-arm64
darwin-x64
darwin-arm64
linux-x64
linux-arm64
```

Windows 二进制名：

```text
vcp_chat_data_service.exe
```

macOS/Linux 二进制名：

```text
vcp_chat_data_service
```

`rust_chat_data_service/target/release` 只是 Cargo 构建缓存，不再作为 Electron 的运行时路径。

`npm run build` 只原生构建当前主机。Windows、macOS 和 Linux 发布包必须在对应操作系统的构建机或 CI Runner 上执行；x64 与 arm64 也必须分别构建。

Electron 打包命令会自动先部署当前平台运行时：

```text
npm run pack
npm run dist
```

## 独立启动

```text
vcp_chat_data_service --app-data ../AppData --port 0
```

服务只允许绑定回环地址。成功启动后，stdout 只输出一次握手：

```json
{
  "type": "ready",
  "protocolVersion": 3,
  "schemaVersion": 5,
  "port": 49152,
  "instanceId": "uuid",
  "authToken": "ephemeral-token",
  "viewToken": "ephemeral-view-token",
  "topicArchiveV1": true,
  "capabilities": [
    "view",
    "view.origin",
    "view.all",
    "withdraw.returned",
    "group.pin",
    "attachments",
    "attachments.text",
    "stop.reply",
    "stop.round",
    "materials.ask",
    "submit.receipt",
    "submit.unlessSent",
    "history.expect",
    "hub.feed.v1",
    "surface.v1"
  ]
}
```

后续结构化日志写入 stderr。

## 数据位置

```text
AppData/
├── databases/
│   ├── chat_core/
│   ├── chat_data.sqlite3
│   ├── chat_data.sqlite3-wal
│   ├── chat_data.sqlite3-shm
│   ├── chat_data_service.lock
│   └── chat_search_index/
├── Agents/
├── AgentGroups/
└── UserData/
```

Node 消费者不得直接打开中央 SQLite 或 Tantivy 目录。

## 身份模型

内部 Topic 身份：

```text
(owner_type, owner_id, topic_id)
```

内部消息身份：

```text
(owner_type, owner_id, topic_id, msg_id)
```

原始 `topicId` 和消息 `id` 不会被拼接、替换或写回新格式。

不同分支 Topic 复制相同消息 ID 是受支持的正常情况。

群聊消息另外保存 `speaker_agent_id`，用于区分：

- 会话 Owner：Group。
- 消息发言者：Group 中的 Agent。

## DeepMemo 旧名称兼容

身份解析位于 CDS 的 DeepMemo 请求规范化层，不位于 Tantivy 层。

解析顺序：

1. `ownerId` 精确定位。
2. Agent 显示名精确匹配。
3. 旧 `maid` 参数唯一包含匹配。
4. 多个包含候选返回 `AMBIGUOUS_IDENTITY`。

示例：

```text
maid = Nova
display_name = vcp小助手Nova
```

当且仅当该包含结果唯一时，解析为对应 Agent。Tantivy 始终接收解析后的精确 Owner ID，不执行名称猜测。

## Feature Flags

默认值位于主程序设置管理器：

```text
ChatDataServiceNotifyEnabled=True
ChatDataServiceTantivyEnabled=True
DeepMemoUseCentralSearch=False
DeepMemoLegacyFallback=True
```

本服务没有总开关：聊天的发送、收流与历史保存都在它里面，桌面端启动时必定启动它。

- 进程崩溃或启动超时：主程序按 1 秒起翻倍、封顶 30 秒的间隔一直重启，稳定运行一分钟后从头计。
- 程序版本与主程序不一致（协议或 schema 不符）、找不到可执行文件、数据库恢复超时：不再自动重启，聊天窗口写明原因并给出“重试”。
- 服务未运行期间，聊天窗口在输入框上方显示说明，发送被拒绝且草稿保留；服务恢复后窗口自行重新订阅，无需重新加载。

## HTTP API

无鉴权健康检查：

```text
GET  /v1/health
```

窗口只读视图（使用握手中的 `viewToken`）：

```text
POST /v1/chat/view
```

以下接口需要启动握手中的 `authToken` Bearer Token（仅限回环调用）：

### 核心管理与搜索

```text
POST /v1/search/memories
POST /v1/shutdown
```

### 聊天事务与附件库（`ChatCore`）

```text
POST /v1/chat/submit
POST /v1/chat/stop
POST /v1/chat/discard
POST /v1/chat/hold
POST /v1/chat/release
POST /v1/chat/import
POST /v1/chat/history
POST /v1/chat/waiting
POST /v1/chat/withdraw
POST /v1/chat/resume
POST /v1/chat/confirm-returned
POST /v1/chat/prepared
POST /v1/chat/runtime
POST /v1/chat/materials
POST /v1/chat/host
POST /v1/chat/attachments
GET  /v1/chat/attachments/{hash}
```

- `POST /v1/chat/submit` 支持可选 `options.surface`（能力位 `"surface.v1"`）：移动端可透传独立提示词、注入规则与模型参数，同时复用桌面端权威历史、附件库、流式传输与工具协议。纯哈希附件引用会自动补全为桌面标准 `MessageAttachment + _fileManagerData`，缺失时返回 `422 attachment_missing { missingHashes }`。

### Hub-Native 增量数据面（`/v1/hub/*`，能力位 `"hub.feed.v1"`）

```text
GET  /v1/hub/info
GET  /v1/hub/bootstrap
GET  /v1/hub/changes
GET  /v1/hub/events
GET  /v1/hub/topics/{owner_type}/{owner_id}/{topic_id}/messages
POST /v1/hub/topics/{owner_type}/{owner_id}/{topic_id}/mutate
POST /v1/hub/topics/{owner_type}/{owner_id}/{topic_id}/turns/append
GET  /v1/hub/archived-topics
GET  /v1/hub/avatars/{owner_type}/{owner_id}
POST /v1/hub/bulk/messages
POST /v1/hub/search/messages
```

- **白名单隔离**：Hub 接口只暴露 Agent 及普通群聊（`""`、`sequential`、`naturerandom`、`invite_only`、`jev`），自动屏蔽 `sidechat_*`（含 `sidechat-child.json` 标记文件实时监听）与非白名单群模式（如 `game` / `arena`）。
- **水位引擎与提交后发布**：
  - 全局三元组持久化在 `service_meta`：`hub_epoch`（UUIDv4，仅在建库/迁移重建或损坏隔离时轮换）、`hub_seq`（同纪元严格单调非降）与 `hub_retention_floor_seq`（墓碑保持静态标记、不做周期性 GC，`hub_retention_floor_seq` 固定为 `'0'`；`/v1/hub/changes` 在 `after_seq < retention_floor_seq || after_seq > latest_seq` 时返回 `truncated: true`）。
  - 写路径通过 `TxSeqAllocator` 在 `Immediate` 事务内惰性分配至多一个 `hub_seq`（no-op 事务不递增），并严格在 `transaction.commit()?` 成功后调用 `publish_seq` 向 `broadcast::Sender<u64>` 发布；`/v1/hub/events` 通过 SSE 推送 `seq_advance`（`Lagged` 时借 `ReadPool` 回查补发）。
  - 话题水位拆分为三个正交平面：`topics.change_seq`（目录元数据 + 消息变更，供 `/v1/hub/changes` 扫描）、`topics.msg_change_seq`（仅消息面变更推进，暴露为 `messageChangeSeq` / `topicSeq`）与 `topics.history_reset_seq`（`Database::ingest_topic` 检测到存量消息 `ordinal` 位移时推进，或在活跃/归档话题从 `deleted_at IS NOT NULL` 复活时推进至 `excluded.change_seq` 并清零 `msg_change_seq`/`message_count`/`last_message_at`，暴露为 `historyResetSeq` / `historyRevision`；纯尾追不推进）。
- **增量同步与流式导出**：`/v1/hub/bootstrap` 与 `/v1/hub/changes` 围绕全局 `hub_epoch`/`hub_seq` 与实体 `change_seq` 驱动目录增量；`/v1/hub/bulk/messages` 以独立非池化只读连接流式导出 NDJSON 活跃话题原始消息帧。
- **实时视图序号与全量只读视图（`/v1/chat/view`）**：`POST /v1/chat/view` 除桌面窗口按 `topics: [...]` 订阅外，支持 `all: true`（能力位 `"view.all"`、`Scope::LiveAll`）只读订阅全部非侧聊活跃话题（不含主进程私密字段 `prepare`/`materials`/`sent`/`settled`，首帧不重放已结算回复），供 `rust_mobile_hub` 单连接常驻消费；`ChatCore` 落盘与历史编辑推送的 `changes[].upsert` 帧携带权威 0 基 `ordinal` 字段（`{"upsert":<msg>,"after":<after>,"ordinal":<n>}`），供网关直接投影真实 `remoteOrdinal`。
- **语义修改（`/mutate`）**：经 `ChatCore::edit_history_and_mirror` 带 `expect` SHA-256 CAS 重试提交，并在返回 `200` 前等待 SQLite/Tantivy 镜像落库（保证线性读回），支持 `patch_message`（保留全部桌面原生字段并调和 `assistantSegments`）、`delete_messages`、`truncate_after`、`set_attachment_hidden`、`delete_attachment`（指定 `attachmentOrder` 不匹配时返回 `404` 不回退）。话题缺失/已删统一返回 `404 topic_not_found`。
- **离线回合尾追回灌（`/turns/append`）**：校验 `require_idle` 空闲护栏（流式/排队返回 `409 message_streaming` / `topic_busy`）、严格复用附件校验与路径补全（非实时附件须带合法 64 位 SHA-256 哈希，预填或纯哈希缺失均统一汇总返回 `422 attachment_missing`）、持久 `msg_id` 幂等跳过已存在消息（绝不覆写桌面端后续编辑）、按 D4-A 规则将并发离线消息时间戳单调钳位（封顶 `MAX_SAFE_JSON_INTEGER`）后经 `ChatCore::edit_history_and_mirror` 线性落盘并返回新鲜 `topicSeq`；归档或已删话题分别返回 `409 topic_archived` / `404 topic_not_found`。
- **归档话题**：冷启动仅将 `config.json` 的 `archivedTopics` 元数据索引至 `topics`（`is_archived = 1`），不向 `messages` / Tantivy 摄取正文；归档话题处于封存态，不支持只读预览，须取消归档后方可查看。

## 索引与搜索语义

- 物理 `history.json` 的 32 字节原始字节 SHA-256 保存在 `topics.source_hash`；仅当全文检索可见的消息集合、正文或发言者变化时才推进 `content_revision`，Tantivy 通过 `content_revision / indexed_revision` 追赶 SQLite。
- 消息新增、编辑、单删全部通过 `SearchUpdate::Delta` 按 `row_id` 单行增删改；话题级重建按 `topic_row_id` 清理重写。
- 搜索前通过 `ReadPool` 无锁快检是否存在待索引话题，无待索引项时不争抢 Tantivy 写锁。

## 测试

```text
cargo fmt --check
cargo check --locked --tests
cargo test --locked
cargo clippy --locked --all-targets -- -D warnings
```

当前自动测试覆盖：

- `ChatCore` 单聊/群聊提交、排队、中断恢复、崩溃重放、`surface.v1` 异构组装、附件库上传下载与 `422 attachment_missing` 补全。
- Hub-Native 数据面鉴权、Owner/群模式白名单、`since_seq` / 分页、ETag 头像流式下发、NDJSON 批量导出、`mutate` 语义修改、归档冷启动索引与按需预览、以及 `turns/append` 离线回合回灌（空闲锁、附件补全、幂等、时间戳钳位、错误码）。
- DeepMemo 旧查询语法、Agent/Group 命名空间隔离、分支 Topic 复用消息 ID、群聊发言 Agent 保留与 `maid` 唯一包含匹配 / 歧义拒绝。

Node 静态检查：

```text
node --check rust_chat_data_service/build-runtime.js
node --check modules/services/chatDataService/client.js
node --check modules/services/chatDataService/lifecycle.js
node --check modules/services/chatDataService/index.js
```

## 恢复

SQLite 无法通过快速检查时：

1. 原数据库及伴随的 `-wal` / `-shm` 文件一并改名隔离。
2. 创建新数据库。
3. 从 Agent/Group 配置和 `history.json` 重建。

Tantivy 无法打开或目录被删除时：

1. SQLite 保持不变。
2. 损坏索引目录被改名隔离。
3. 从 SQLite 的所有有效 Topic 全量重建。
4. 重建后更新 `indexed_revision`。
