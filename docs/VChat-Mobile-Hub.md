# VChat Mobile Hub 约定

桌面端向移动端提供的中枢服务由两进程与一层主进程托管组成：数据镜像、增量水位、聊天事务与离线回灌由 `vcp_chat_data_service`（`rust_chat_data_service/`）提供，对外网络网关由独立进程 `vcp_mobile_hub`（`rust_mobile_hub/`）承担，Electron 主进程（`modules/services/mobileHub/`）按 `AppData/settings.json` 启停网关、转发回环凭据并通过同一 `stdin`/`stdout` NDJSON 管道承接实体/话题/归档/头像等主进程操作。

相关文档：聊天事务核心见 `VChat-Core.md`；移动端接入、本地落库、防空洞连续区间分页与双通道检索见 `VCPMobile/docs/VChat-Hub.md` 与 `VCPMobile/docs/VChat-Hub-Sync-and-Window.md`。

```text
  AppData/ (history.json, config.json, UserData/attachments/)
        │  单写连接 (WAL) + 4 只读连接池 + 独立 Bulk 只读连接
        ▼
  vcp_chat_data_service (127.0.0.1:<ephemeral>)
   ├── /v1/hub/*           目录水位、分页、归档索引/预览、头像、检索、全量 NDJSON 流、原子 mutate、离线 turns/append 与 SSE
   └── /v1/chat/*          ChatCore 单聊/群聊 submit/stop/withdraw/resume、CAS 附件上传下载与只读全量 /v1/chat/view (Scope::LiveAll)
        ▲  回环 HTTP/SSE (服务令牌 / 视图令牌，TCP_NODELAY)     ▲▼ stdin/stdout 双向 NDJSON 管道
        │                                                       │  (ready / cds_state / host_call ↔ host_result / shutdown)
  vcp_mobile_hub (<bindHost>:<port>, 默认 0.0.0.0:5976) ◄────► Electron mobileHub/ (MobileHubFacade)
   ├── /hub/*              Bearer 鉴权 + OpId LRU + 零 DOM 投影 + spawn_blocking zstd 批量流 + Fire-and-Ack 写代理
   ├── /hub/live/stream    独立 HTTP SSE 实时流（LiveHub 单连接长驻 Scope::LiveAll，首帧 snapshot，免压缩，15s keepalive）
   └── /ws-hub             极简目录水位信令（仅 hello / seq_advance / cds_state）
        ▲
        │  LAN / 反向代理 (Authorization: Bearer <token>, TCP_NODELAY)
        ▼
  VCPMobile 客户端
```

## 所有权

- **`history.json` 与实体配置仍是唯一磁盘真源，CDS SQLite 与 Tantivy 仍是镜像索引。** 所有目录、水位、历史查询、归档读取、头像读取、全文检索、单消息原子变更（`mutate`）、离线回合回灌（`turns/append`）及单聊/群聊推理流事务（`ChatCore`）均在 `vcp_chat_data_service` 内完成。
- **`vcp_mobile_hub` 保持无持久化状态。** 不依赖 `rusqlite`、`notify`，不直接读写磁盘聊天数据，不持久化任何状态文件；内存中仅保存当前回环端点、最新 `(hubEpoch, latestSeq, retentionFloorSeq, cdsReady)` 快照、`LiveHub` 当前活跃回复/群轮次/活动态内存镜像与 2,048 条 / 10 分钟 TTL 的 `X-Hub-Op-Id` 幂等 LRU（头像上传仅借 OS 临时文件传递路径并由 RAII 守卫清理）。
- **进程隔离。** 对外网络暴露、反代慢连接、批量压缩流与 WebSocket 广播全部留在 `vcp_mobile_hub` 进程内；网关崩溃或高负载不影响 `vcp_chat_data_service` 与 `ChatCore` 的桌面聊天事务。
- **Electron 主进程只管生命周期、凭据投递与实体句柄执行。** `modules/services/mobileHub/` 监听设置与 CDS 状态，复用既有 `stdin`/`stdout` NDJSON 管道响应 `host_call`（实体/话题 CRUD、分支、归档/恢复、头像保存）并同步刷新桌面窗口，不另开内部 HTTP 服务器。

## CDS Schema v5 与水位引擎

中枢读写与增量出口构建在 `rust_chat_data_service/src/{storage.rs, hub_feed.rs, search.rs, protocol.rs, core/}` 之上；旧同步模块（`VCPDistributedServer/Plugin/VCPMobileSync/`、`rust_chat_data_service/src/{sync,sync_wire}.rs` 及 `/v3/sync/*`）已彻底退役删除。

### 能力握手与版本解耦

- `rust_chat_data_service/src/core/mod.rs` 的 `CAPABILITIES` 共导出 15 项能力（包含 `"view.all"`、`"hub.feed.v1"` 与 `"surface.v1"`）。
- `modules/services/chatDataService/lifecycle.js` 校验 `protocolVersion === 3` 与 `REQUIRED_CAPABILITIES`，不因 `handshake.schemaVersion` 高于前端常量而拒绝启动（当前 `SCHEMA_VERSION = 5`）。
- `modules/services/mobileHub/index.js` 在收到 CDS `ready` 握手时核对 `capabilities` 包含 `"hub.feed.v1"`；缺失时拒绝挂接，向网关下发 `{"type":"cds_state","ready":false}`。

### 公理 0：四层所有权与状态分区

整个中枢按严格的单一所有权划分为四层：

1. **权威磁盘真源（Desktop `AppData/`）**：`history.json`、`archived-topics/<id>/history.json`、`config.json` 与 `UserData/attachments/` CAS 存储，由 `ChatCore` 与 Electron `hostActions` 独占写入。
2. **派生查询与水位镜像（`vcp_chat_data_service` — Schema `v5`, Protocol `v3`）**：SQLite（`chat_data.sqlite3`）与 Tantivy（`chat_search_index/`），是全局纪元、单调事务序列号与话题级变更/重排水位的唯一生产者。
3. **无状态投影与扇出网关（`vcp_mobile_hub` — Protocol `v1`）**：零磁盘持久化（不依赖 `rusqlite`），仅在内存中维持最新水位快照 `(hubEpoch, latestSeq, retentionFloorSeq, cdsReady)`、`OpIdCache`（2,048 条 / 10 分钟 TTL / `watch::channel` `in_flight` 折叠 + SHA-256 负载指纹校验）与 `LiveHub` 维护的活跃回复、活跃群轮次及过滤后 `activity` 状态镜像（由单条长驻 `Scope::LiveAll` 消费者驱动）。
4. **移动端局部无空洞缓存与离线队列（`VCPMobile` — `0001_initial_schema.sql`）**：为 Hub 话题维护有序不重叠的闭区间缓存（`topics.loaded_ranges_json`）、隔离的本地尾段（`sync_origin = 'local' AND remote_ordinal IS NULL`）、活跃生成锁及 `offline_outbox` FIFO 因果写队列。

### 状态变量与三平面话题水位代数

#### 全局坐标（`service_meta`）与实体水位

- **全局三元组**：`service_meta` 持久化 `hub_epoch`（UUIDv4，wire 字段 `hubEpoch`）、`hub_seq`（`u64`，wire 字段 `latestSeq`）与 `hub_retention_floor_seq`（`u64`，wire 字段 `retentionFloorSeq`）。
- **实体 `change_seq`**：`owners`、`avatars`、`topics`、`messages` 均维护 `change_seq`；Schema `v5` 在 `idx_messages_topic_ordinal`、`idx_messages_live_timestamp`（`WHERE deleted_at IS NULL`）与 `idx_messages_topic_change_seq` 之外，补齐了 `idx_owners_change_seq`、`idx_topics_change_seq` 与 `idx_avatars_change_seq`，消除 `/v1/hub/changes` 的全表扫描。
- **归档话题元数据冷启动索引**：`ingest.rs` 除读取 `config.topics` 外同步索引 `config.archivedTopics` 至 `topics` 表（`is_archived = 1`, `deleted_at = NULL`, `source_path` 指向 `archived-topics/<id>/history.json`），不将归档正文灌入 `messages` 表与 Tantivy 索引。

#### 三个正交话题水位平面

为避免话题标题、未读或锁定标记修改触发消息窗口重拉，话题水位拆分为三个正交平面：

1. **目录/控制平面（`topics.change_seq`）**：任何目录元数据变更（创建、重命名、归档/恢复、软删、白名单模式恢复）**以及**话题消息摄取/删除均推进该值，供 `GET /v1/hub/changes?after_seq=<n>` 增量扫描。
2. **消息/数据平面（`topics.msg_change_seq`）**：仅在消息面变更时推进（`Database::ingest_topic`、`mark_topic_deleted`，以及 `restored_group_mode` 且 `message_count > 0`），纯元数据更新（`upsert_owner_projected`）不推进该值；对外暴露为 `HubTopicDto.messageChangeSeq`，并在 `/messages`、`/bulk/messages` 与 `/turns/append` 中返回为 `topicSeq`。
3. **坐标连续性平面（`topics.history_reset_seq`）**：对外暴露为 `historyResetSeq` 与复合版本号 `historyRevision = "<hub_epoch>:<history_reset_seq>"`，仅在既有消息 `ordinal` 坐标系发生位移时推进，用来通知客户端废弃旧区间缓存。

### 纪元、单调性与截断不变量

- **跨纪元失效**：`hub_epoch` 仅在数据库不可用被隔离重建或 Schema 版本变更重建时轮换；不同 `hubEpoch` 下的 `seq` 不可比较，客户端检测到 `hubEpoch` 变化必须执行全量 `bootstrap`。
- **单调与保留下界**：在同一 `hub_epoch` 内满足 `0 <= hub_retention_floor_seq <= hub_seq` 且 `hub_seq` 严格单调非降。`/v1/hub/changes?after_seq=<n>` 在 `after_seq < retention_floor_seq || after_seq > latest_seq` 时返回 `truncated: true` 与空列表。按当前设计，墓碑保持**静态**（仅写入墓碑、不运行周期性墓碑 GC），`hub_retention_floor_seq` 固定维持为 `'0'`。

### 提交序分配、读写隔离与发布管线

1. **事务内按需单调分配（`TxSeqAllocator`）**：写路径在唯一写连接（`parking_lot::Mutex<Connection>`）上开启 `Immediate` 事务，由 `TxSeqAllocator::next(&tx)` 在首次实际变更时读取并自增 `service_meta.hub_seq` 一次并缓存在事务内；未发生变更的 no-op 事务不消耗 `hub_seq`。
2. **Commit-Before-Publish 不变量**：`Database::publish_seq` 严格在 `transaction.commit()?` 返回 `Ok` 后才将 `tx_seq` 送入 `tokio::sync::broadcast::Sender<u64>`（容量 `256`），保证任何并发读连接均不会观测到未提交水位或数据。
3. **读写池隔离**：`Database::open` 另开 `ReadPool`（4 条 `SQLITE_OPEN_READ_ONLY | SQLITE_OPEN_NO_MUTEX` 连接，启用 `PRAGMA query_only = ON`、`busy_timeout = 5000`、`cache_size = -16384`）服务常规 `/v1/hub/*` 查询；长耗时 `POST /v1/hub/bulk/messages` 独占非池化只读连接（`Semaphore(4)` 限流 4 并发），防止批量同步挤占常规查询池。
4. **多级合并与断线自愈**：CDS `GET /v1/hub/events` 推送 `event: seq_advance`（15 秒 keep-alive），遇到 `RecvError::Lagged` 时立即借 `ReadPool` 执行 `Deferred` 事务（`read_hub_meta`）补发最新已提交水位；网关对 `seq_advance` 执行 **80ms 尾沿防抖 / 最长 400ms 合并**，在 SSE 首次建连与每次重连时均主动拉取 `/v1/hub/info` 补齐，且绝不在 `hubEpoch` 为空时上报 `cdsReady: true`。

### 结构重排与纯尾追语义

- **历史摄入重排判定（`Database::ingest_topic`）**：比对 `history.json` 与 SQLite 存量消息时，只要任意存量消息的 `ordinal` 发生变化即置 `ordinal_shifted = true` 并推进 `topics.history_reset_seq = tx_seq`（若某行 `!content_or_meta_changed && ordinal_changed`，仅更新其 `ordinal` 而不递增该行 `messages.change_seq`）；纯尾追写入（在线回复或离线 `turns/append`，无任何编辑、删除或位移）与尾部删除均仅推进 `topics.change_seq` 与 `topics.msg_change_seq`（不推进 `history_reset_seq`），但 Tantivy 仅在纯尾追新增时走 `SearchUpdate::Append` 增量追加，任何消息删除（含尾部删除）均会触发 `search_requires_rewrite` 并回退为 `SearchUpdate::Rewrite`。
- **软删话题复活水位重置**：当已被软删（`deleted_at IS NOT NULL`）的活跃或归档话题在 `upsert_owner_projected` 中复活时，统一推进 `history_reset_seq = excluded.change_seq` 并重置 `msg_change_seq = 0`、`message_count = 0`、`last_message_at = 0`，确保客户端丢弃软删前残留的旧区间缓存。

### 连续区间、批量流、离线回灌与实时流协同

- **连续区间窗口**：`GET /v1/hub/topics/.../messages` 支持 `since_seq` + `tail_hi`：若 `history_reset_seq > since_seq` 立即返回 `historyReset: true`；若变更行数超过 `SINCE_SEQ_MAX_CHANGES`（`100`）返回 `tooManyChanges: true` 触发客户端回退 `mode=latest`；携带 `tail_hi` 时计算 `tailContiguous`（`NOT EXISTS` 满足 `ordinal > tail_hi && change_seq <= since_seq` 的存活行）与 `tailEndOrdinal`，且 `rangeStart`/`rangeEnd` 在网关 `projector::project_message` 过滤前由 CDS 预先计算，避免过滤隐藏消息在区间端点制造伪空洞。
- **批量流**：`POST /v1/hub/bulk/messages` 导出 `topic_start` / `message` / `topic_end`，网关在 `spawn_blocking` 中投影并经 `zstd`（等级 `1..=3`，默认 `2`，开启校验和）压缩流式输出，每 `64 KiB` 刷出（`topic_end` 在累计未压缩 `>= 32 KiB` 或距上次刷新 `>= 150ms` 时 flush），单行上限 `64 MiB`。
- **离线回灌**：移动端 `offline_outbox` 通过 `POST /hub/topics/.../turns/append` 回灌；CDS 校验 `require_idle: true`（繁忙返 `409`）、补全 CAS 附件（缺失返 `422 attachment_missing`）、按 `msg_id` 持久幂等去重并以 D4-A 单调时间戳钳位（`clamped_ts = raw_ts.max(prev + 1)`）尾追落盘；`base_msg_id` 与桌面尾消息不一致时直接尾追合并，不自动分支。
- **实时流协同**：网关 `run_view_stream_supervisor` 通过单条长驻 `POST /v1/chat/view`（`{"all": true, "intervalMs": 33}`，CDS `Scope::LiveAll`，只读、排除 `sidechat_*`、不输出主进程私密字段）消费全局活跃流——仅在零 `/hub/live/stream` SSE 订阅者时休眠，有订阅者即常驻不断开，彻底消除切话题强杀重建窗口与丢 `turn_end` 竞态；按 `#595` `may_become_receipt` 规则暂存未封口工具回执（设 1 MiB 缓冲上限防 OOM）、将 `reasoning` 包装为 `<think>`（`reset`+`unsaved` 与终态均封口；首帧 `unsaved` 保留已投影文本；`waiting → streaming` 空增量补发 `turn_start`）、预扫同帧 `frame.changes` 仅在 `upsert` 携带非负权威 `ordinal` 时投影挂入 `turn_end.message`（保证线缆 `remoteOrdinal >= 0`），并经 `LiveHub` 扇出到独立 HTTP SSE 端点 `GET /hub/live/stream`（首帧 `snapshot`、慢客户端队列满 256 帧自动原子重同步 `snapshot`）。

### 出口过滤规则（白名单、侧聊与归档）

- **群模式严格白名单**：`HUB_ALLOWED_GROUP_MODES = ["", "sequential", "naturerandom", "invite_only", "jev"]`（空串兼容旧普通群缺省 `mode`）。桌面游戏模式（`game`）及任何未来未知群模式默认不向移动端暴露：
  - `bootstrap`、话题消息查询、头像查询、检索、全量流、写接口与归档查询一律以 `HUB_ALLOWED_OWNER_SQL` / `ensure_hub_mutable_owner` 排除非白名单群。
  - `changes` 仍返回 `change_seq > after_seq` 的非白名单群，但将 `deletedAt` 投影为有效删除时间戳并清空 `metadata`（`{}`），使移动端主动清理。
  - 当非白名单群改回白名单模式时，`upsert_owner_projected` 同步提升该群、下属存活话题与头像的 `change_seq`，移动端通过正常 `changes` 增量即可恢复。
- **Agent 元数据补齐**：`extract_owner_hub_metadata` 从实体 `config.json` 剥离 `topics`、`archivedTopics`、`topicMarkerMigration`、`current_topic_id`/`currentTopicId`；若 Agent 顶层 `systemPrompt` 为空，按 `promptMode`（`prompts[mode]` / `structuredPrompt` / `classicPrompt`）回填进 `metadata_json`。
- **侧聊与归档过滤**：满足 `sidechat_<digits>_<hex>` 或目录下存在 `sidechat-child.json` 的话题标为 `is_sidechat = 1`，所有 Hub 读写出口一律排除。归档话题标为 `is_archived = 1`：活跃 `bootstrap`/消息查询/检索/全量流将其排除，`changes` 带 `isArchived: true` 下发，同时可通过独立的归档目录与只读预览端点访问。

## 托管、控制通道与就绪握手

### 设置字段（`AppData/settings.json`）

不引入独立配置文件，复用 `modules/utils/appSettingsManager.js` 管理四项字段：

| 字段 | 默认值 | 规则 |
|---|---|---|
| `mobileHubEnabled` | `false` | 仅 `=== true` 时启动 `vcp_mobile_hub`；关闭时立即停止子进程 |
| `mobileHubPort` | `5976` | 合法范围 `1..=65535`，非法值回落 `5976` |
| `mobileHubBindHost` | `"0.0.0.0"` | 去空白，空串回落 `"0.0.0.0"` |
| `mobileHubToken` | `""` | 当 `mobileHubEnabled === true` 且为空时，使用 `crypto.randomBytes(32).toString('base64url')` 自动生成并写回 `settings.json` |

全局设置 UI 位于 **全局设置 → 服务器连接 → VCP Mobile 中枢**（`modules/settings/schema/server-connection.js`），提供启停开关、监听地址/端口配置、令牌显示/复制/重新生成与通过只读 IPC `mobile-hub:get-status`（`chatAPI.getMobileHubStatus`）拉取的实时状态及局域网地址快捷复制。

### 进程生命周期（`modules/services/mobileHub/lifecycle.js`）

- 二进制位于 `modules/services/mobileHub/bin/<platform>-<arch>/vcp_mobile_hub[.exe]`（支持 `win32`/`darwin`/`linux` × `x64`/`arm64`，打包时列入 `package.json` 的 `asarUnpack`）。
- 主进程通过命令行传入 `--host`、`--port`，通过环境变量 `VCP_MOBILE_HUB_TOKEN` 传入共享密钥（不落在进程参数中）；`main.js` 挂载并在应用退出前停止。
- **就绪握手与双向 `host_call` / `host_result` 管道**：`stdout` 经互斥锁序列化输出，启动时先发一次性 `ready` 单行握手，之后复用同一管道发送 `host_call` 帧，所有日志仍写往 `stderr`。启动超时 15 秒。

```json
{"type":"ready","protocolVersion":1,"host":"0.0.0.0","port":5976,"pid":12345}
```

- **重启与阻断**：运行中异常退出按指数退避重启（1 秒起翻倍，上限 30 秒；稳定运行 60 秒后计数清零）。缺少二进制、缺少非空令牌、平台不支持或 `protocolVersion !== 1` 视为不可重试故障，进入 `blocked` 状态并停止自动重启。
- **双向 NDJSON 控制/主机调用流与孤儿保护**：主进程通过 `stdin` 逐行发送控制与结果帧；若 CDS 在网关启动前已就绪，网关握手完成后立即重放最新 `lastCdsState`。`vcp_mobile_hub` 在独立 OS 线程阻塞读取 `stdin`，将 `host_result` 按单调 `id` 路由回等待中的 `oneshot`（默认 30 秒超时 + RAII 清理），一旦读到 `EOF` 或收到 `shutdown` 帧即唤醒全部挂起调用并触发优雅关停（宽限 2 秒后退出），防止 Windows 遗留僵尸进程。

```jsonc
// 主进程 → 网关 (stdin)：CDS 就绪（host 仅允许回环地址，非回环直接拒绝）
{"type":"cds_state","ready":true,"host":"127.0.0.1","port":54321,"authToken":"...","viewToken":"...","instanceId":"..."}
// 主进程 → 网关 (stdin)：CDS 不可用或缺少 hub.feed.v1 能力
{"type":"cds_state","ready":false}
// 网关 → 主进程 (stdout)：调用主进程句柄（10 类实体/话题/分支/归档/头像操作）
{"type":"host_call","id":42,"op":"topic.archive","params":{"ownerType":"agent","ownerId":"...","topicId":"..."}}
// 主进程 → 网关 (stdin)：句柄执行结果（失败时附 HTTP status / 结构化 code / message）
{"type":"host_result","id":42,"ok":true,"data":{"ok":true,"archivedAt":1735470000000}}
{"type":"host_result","id":42,"ok":false,"status":409,"code":"topic_busy","message":"话题正在回复中"}
// 主进程 → 网关 (stdin)：优雅停机
{"type":"shutdown"}
```

## 内部接口（CDS 回环 `/v1/hub/*` 与 `/v1/chat/*`，服务令牌）

以下 `/v1/hub/*` 路由注册在 `rust_chat_data_service/src/hub_feed.rs`，与 `core/mod.rs` 的 `/v1/chat/*` 共同绑定本机回环（开启 `TCP_NODELAY`）并要求 CDS 服务令牌（`Authorization: Bearer <authToken>`，`/v1/chat/view` 使用 `viewToken`）：

| 路由 | 语义与关键约束 |
|---|---|
| `GET /v1/hub/info` | 返回 `{ hubEpoch, latestSeq, retentionFloorSeq }` |
| `GET /v1/hub/bootstrap` | 在单一 `Deferred` 读事务内返回全量存活目录 `{ hubEpoch, latestSeq, owners, topics, avatars }`（不含消息正文；`owner.metadata`/`topic.metadata` 为内联原始 JSON 对象） |
| `GET /v1/hub/changes?after_seq=<n>` | 命中 `change_seq` 索引返回增量目录变更 `{ hubEpoch, latestSeq, truncated, owners, topics, avatars }`。`after_seq < retention_floor_seq` 或 `after_seq > latest_seq` 返回 `truncated: true` 与空列表 |
| `GET /v1/hub/topics/{owner_type}/{owner_id}/{topic_id}/messages` | 支持五种互斥模式：`mode=latest`、`before_ordinal`、`after_ordinal`、`around_msg_id`（配 `before`/`after`）、`since_seq`（`ORDER BY change_seq ASC LIMIT 101` + 可选 `tail_hi`）。返回 `messages[].metadataJson` 原始 JSON 字符串及过滤前计算好的 `rangeStart`/`rangeEnd` |
| `GET /v1/hub/archived-topics` | 按 `archivedAt`/`updated_at DESC` 分页返回白名单非侧聊已归档话题元数据 `{ items, total }`（可选 `ownerType`/`ownerId`/`limit`/`offset`） |
| `GET /v1/hub/archived-topics/{owner_type}/{owner_id}/{topic_id}/messages` | 只读按需直读磁盘 `archived-topics/<id>/history.json` 分页预览 `{ remoteMsgCount, rangeStart, rangeEnd, messages }`（`limit` 可选，缺省 `30`、钳制 `1..=100`），零入库开销 |
| `GET /v1/hub/avatars/{owner_type}/{owner_id}` | 校验 `owner_type`（`agent`/`group`/`user`）与白名单；支持 `If-None-Match` 返回 `304` + `ETag: "<hash>"`；前 12 字节嗅探魔数（PNG/JPEG/GIF/WebP），`>256 KiB` 走 64 KiB 流式发送，上限 20 MiB |
| `GET /v1/hub/events` | SSE 事件流，每条提交后的水位推进发送 `event: seq_advance` 与 `{"hubEpoch","latestSeq"}`；15 秒 keep-alive；`Lagged` 时从只读池补查最新 `hub_seq` |
| `POST /v1/hub/search/messages` | 双路径检索（见“检索路由”），返回 `{ items, total?, nextCursor? }` |
| `POST /v1/hub/bulk/messages` | 使用独立非池化只读连接流式导出 `application/x-ndjson`：`topic_start` / `message`（`"type"` 置首，`"metadata"` 为未二次转义的内联原始 JSON 对象）/ `topic_end`，每 64 KiB 刷新；支持按每话题 `sinceSeq` 做纯水位增量（`sinceSeq == 0 \|\| history_reset_seq > sinceSeq` 下发全量 `incremental: false`，`sinceSeq > 0 && history_reset_seq <= sinceSeq` 仅下发 `change_seq > sinceSeq` 变更行与 `deletedIds` 且 `incremental: true`） |
| `POST /v1/hub/topics/{owner_type}/{owner_id}/{topic_id}/mutate` | 单条消息原子语义变更（`patch_message` 保留全部桌面原生字段并按前后缀 diff 协调 `assistantSegments`、`delete_messages`、`truncate_after`、`set_attachment_hidden`、`delete_attachment`），直读 `history.json` + SHA-256 `expect` CAS 最多重试 5 次，流式中或归档态即刻返回结构化 `409`；缺失/已删/侧聊/非白名单话题统一返回 `404 topic_not_found`，缺失消息/附件返回 `404 not_found`。通过 `ChatCore::edit_history_and_mirror` 在返回 HTTP `200` 前等待 SQLite 镜像提交完成，确保新鲜 `topicSeq` 与写后即读一致性 |
| `POST /v1/hub/topics/{owner_type}/{owner_id}/{topic_id}/turns/append` | Step 5 离线回合尾追回灌：规范化消息并复用 `ChatCore::resolve_attachments`（严格 Hub 校验，缺失返 `422 attachment_missing { missingHashes }`）补全 CAS 路径，经 `Edit { require_idle: true, expect }` 原子提交（流式/排队/群轮次繁忙返 `409 message_streaming`/`topic_busy`，归档返 `409 topic_archived`，不存在返 `404 topic_not_found`），按 `msg_id` 持久幂等去重并对并发桌面新消息执行 D4-A 单调时间戳钳位（上限 `MAX_SAFE_JSON_INTEGER`）尾追；同样经 `edit_history_and_mirror` 等待 SQLite 镜像落库后返回 `200` |
| `POST /v1/chat/{submit,stop,withdraw,resume,view,attachments}` | `ChatCore` 在线单聊/群聊事务（`submit.options.surface` 手机视角组装 + 附件原地补全）、动态 `/v1/chat/view` SSE 与 CAS 附件存取 |

`since_seq` 模式附加约定：
- 若 `history_reset_seq > since_seq`，立即返回 `historyReset: true` 与空列表。
- 若变更行数超过 `SINCE_SEQ_MAX_CHANGES`（`100`），返回 `tooManyChanges: true` 与空列表，由客户端回退 `mode=latest`。
- 请求携带 `tail_hi` 时额外计算 `tailContiguous`（是否存在 `ordinal > tail_hi && change_seq <= since_seq` 的未覆盖存活行）与 `tailEndOrdinal`（当前最大存活 `ordinal`，无消息时 `-1`），使移动端可安全扩展本地尾区间而不引入中间空洞。

## 对外网关（`vcp_mobile_hub` `/hub/*` 与 `/ws-hub`）

### 鉴权、路径校验与错误信封

- 除 `GET /hub/health` 外，全部路由（含 `/ws-hub` 握手）强制校验 `Authorization: Bearer <token>`，使用 `subtle::ConstantTimeEq` 恒定时间比对。URL 查询串中出现任意大小写的 `token` 参数即当场返回 `401`。监听套接字开启 `TCP_NODELAY`。
- 常规 JSON 保护路由请求体上限 4 MiB（`RequestBodyLimitLayer`）；路径段拒绝 `.`、`..`、控制字符与 `/ \ ? #`，向 CDS 转发前逐段百分号编码。所有话题级读写路由（含 `GET /hub/topics/.../messages`、`POST /hub/search/messages` 的 `topicId`、写路由、归档预览与 `/ws-hub` 订阅）均在网关层统一拦截 `sidechat_*`，CDS 同时保留兜底过滤。
- **Bucket B `X-Hub-Op-Id` 内存幂等 LRU（`OpIdCache`）**：容量 2,048 条、TTL 10 分钟，使用 `tokio::sync::watch` 实现无丢唤醒的同键并发 `in_flight` 折叠，并记录请求负载 SHA-256 指纹（仅缓存 `200 OK` 结果、不缓存错误；同一 `X-Hub-Op-Id` 复用不同负载时直接返回 `409 conflict`）。
- 统一错误信封为 `{"error":{"code":"...","message":"...","retryable":true|false,"missingHashes"?:[...]}}`；来自 CDS 与主进程 `host_result` 的结构化业务子码原样透传：

| HTTP 状态 | `code` | `retryable` | 典型来源 |
|---|---|---|---|
| `400` | `bad_request` | `false` | 参数、路径段或请求体非法 |
| `401` | `unauthorized` | `false` | 缺少/错误 Bearer 令牌或使用 `?token=` |
| `404` | `not_found` / `topic_not_found` | `false` | 目标实体/话题/锚点/头像/附件不存在或被过滤（`/mutate` 与 `/turns/append` 对缺失/已删/侧聊/非白名单话题统一返回 `topic_not_found`，缺失消息/附件/实体/头像返回 `not_found`） |
| `409` | `conflict` / `topic_busy` / `message_streaming` / `topic_archived` / `target_gone` / `delete_protected` | `false` | 流式回复忙、归档冲突、删除保护、目标已删或回执冲突 |
| `413` | `payload_too_large` | `false` | 附件上传超过 64 MiB 或头像上传超过 20 MiB |
| `415` | `unsupported_media_type` | `false` | 图片魔数与声明 MIME 不匹配，或非图片请求缩略图 |
| `422` | `attachment_missing`（附 `missingHashes[]`）/ `unprocessable_entity` | `false` | `submit`/`turns/append` 引用的附件哈希在桌面 CAS 缺失，或缩略图源图超 5000 万像素 |
| `429` | `service_busy` | `true` | CDS 繁忙 |
| `503` | `cds_unavailable` | `true` | CDS 尚未就绪、回环断连或网关停机 |
| `502` / `504` | `bad_gateway` / `gateway_timeout` | `true` | CDS/主进程调用异常或超时（回环建连 3s / `fetch_info_once` 10s / 常规 30s / 写代理 45s / bootstrap 与头像 60s / `host_call` 30s / bulk 与附件无总超时） |

### 压缩策略

- 全局挂载 `tower-http` `CompressionLayer`（开启 `zstd` 与 `gzip`），自定义 `HubCompressPredicate` 配合 `SizeAbove(512)` 阈值（跳过 `<512B` 微小响应）并跳过 `206 Partial Content`、含 `Accept-Ranges`/`Content-Range` 头的响应以及 `image/*`、`audio/*`、`video/*`、`application/octet-stream`、`application/x-ndjson+zstd`、`text/event-stream`，只压缩有效体积的 JSON 响应。
- `POST /hub/bulk/messages` 将零拷贝断行、零 DOM `CdsBulkFrame` 反序列化、投影、零分配 SHA-256 与复用行缓冲的 `zstd::stream::write::Encoder`（等级 `1..=3`，默认 `2`，开启校验和）全部卸载至 `tokio::task::spawn_blocking` 线程（经容量 `16` 的有界通道背压衔接），每满 64 KiB 输出一次，`topic_end` 仅在累计未压缩 `>= 32 KiB` 或距上次刷新 `>= 150ms` 时触发 `flush()`。响应固定 `Content-Type: application/x-ndjson+zstd` 且**不设 `Content-Encoding`**；单行上限 64 MiB。

### 对外 HTTP 路由

| 路由 | 说明 |
|---|---|
| `GET /hub/health` | 免鉴权探活：`{ ok: true, protocolVersion: 1 }` |
| `GET /hub/info` | 返回 `{ hubEpoch, protocolVersion, latestSeq, retentionFloorSeq, cdsReady, capabilities }`；`capabilities` 共 11 项：`["hub.readonly.v1", "hub.search.v1", "hub.bulk.v1", "hub.attachments.v1", "hub.chat.v1", "hub.outbox.v1", "hub.group.v1", "hub.entities.v1", "hub.archive.v1", "hub.replay.v1", "hub.live.stream.v1"]`。CDS 不可达时回退内存快照并标 `cdsReady: false` |
| `GET /hub/bootstrap` | 透传 CDS 目录快照（`CdsOwner.metadata` 零 DOM `RawValue` 直通）；`agent` 与 `group` 话题均按统一规则派生 `locked`（优先 `marker.deleteProtected`）与 `unread`（读取 `metadata.unread`） |
| `GET /hub/changes?after_seq=<n>` | 透传增量目录变更（接受 `afterSeq` 别名），`agent` 与 `group` 话题均按统一规则派生 `locked`/`unread` |
| `GET /hub/topics/{ownerType}/{ownerId}/{topicId}/messages` | 拒绝 `sidechat_*`，`limit` 钳制 `1..=100`，`around_msg_id` 的 `before`/`after` 钳制 `0..=100`；经 `projector::project_message` 投影，原样保留过滤前 `rangeStart`/`rangeEnd` |
| `GET /hub/archived-topics` | 透传 CDS 归档目录（`?ownerType=&ownerId=&limit=&offset=`），每条映射为 `HubTopic` |
| `GET /hub/archived-topics/{ownerType}/{ownerId}/{topicId}/messages` | 透传 CDS 归档只读预览（`limit` 可选、缺省 `30` 且钳制 `1..=100`，配可选 `before_ordinal`）并经 `projector::project_message` 投影 |
| `GET /hub/avatars/{ownerType}/{ownerId}` | 透传 `If-None-Match`/`ETag`/`Content-Type` 与字节流；固定 `Cache-Control: private, no-cache`、`X-Content-Type-Options: nosniff` |
| `PUT /hub/avatars/{ownerType}/{ownerId}` | 挂载在无 4 MiB 限制路由，流式校验 20 MiB 上限与 PNG/JPEG/GIF/WebP 魔数，写入临时文件后经 `host_call("avatar.upload")` 交主进程保存（RAII 守卫清理临时文件，支持 `X-Hub-Op-Id`） |
| `POST /hub/search/messages` | `limit` 钳制 `1..=200`；接受顶层 `startTime`/`endTime` 与嵌套 `timeRange.{start,end}` |
| `POST /hub/bulk/messages` | 校验 `mode`/`topics` 后流式投影并连续 `zstd` 压缩输出 `topic_start` / `message` / `topic_end`；增量模式（`incremental: true`）下同步透传 `deletedIds` 并将被 `projector` 滤掉的变更消息 ID 合并入 `deletedIds` |
| `GET /hub/live/stream` | **独立实时流 HTTP SSE**（Bearer 鉴权、免压缩、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`、15 秒 `: keepalive`），订阅 `LiveHub` 接收全活跃话题事件：`snapshot` / `turn_start` / `turn_delta` / `turn_end` / `group_round` / `activity` |
| `POST /hub/attachments` | 绕过 4 MiB 限制流式透传至 `ChatCore /v1/chat/attachments`（64 MiB 上限），返回剥离桌面 `file://` 路径的脱敏回执 |
| `GET /hub/attachments/{id}` | 校验 64 位小写 hex 哈希（可选安全扩展名）及正整数 `?thumb=`；透传 `If-None-Match`/`Range`/`If-Range` |
| `POST /hub/chat/{submit,stop,withdraw,resume}` | **Bucket A 在线单聊/群聊控制**（45s 超时直连回环 CDS）：`submit` 合并顶层 `surface` 至 `options.surface` 并支持群聊 `speakers`/`remove`/`opening`；`stop` 支持 `scope: all\|round\|reply` 与 `reply`/`round` 陈旧保护；`withdraw` 映射 `entryId → id`；`resume` 恢复暂停排队 |
| `PATCH /hub/topics/{ot}/{oid}/{tid}/messages/{msgId}`<br>`DELETE /hub/topics/{ot}/{oid}/{tid}/messages`<br>`POST /hub/topics/{ot}/{oid}/{tid}/truncate-after`<br>`PATCH .../messages/{msgId}/attachments/{hash}/visibility`<br>`DELETE .../messages/{msgId}/attachments/{hash}` | **Bucket B 消息原子语义变更**（45s 超时直连 CDS `/v1/hub/topics/.../mutate`，消费 `X-Hub-Op-Id` 幂等头） |
| `POST /hub/topics/{ownerType}/{ownerId}/{topicId}/turns/append` | **Step 5A 离线回合尾追回灌**（45s 超时直连 CDS `/v1/hub/topics/.../turns/append`，消费 `X-Hub-Op-Id`，透传 `422 attachment_missing` 与 `409` 结构化错误） |
| `POST /hub/owners/{ownerType}`<br>`PATCH/DELETE /hub/owners/{ownerType}/{ownerId}`<br>`POST /hub/topics/{ownerType}/{ownerId}`<br>`PATCH/DELETE /hub/topics/{ownerType}/{ownerId}/{topicId}`<br>`POST .../branch`, `POST .../archive`, `POST .../unarchive` | **Bucket B 实体/话题/分支/归档管理**（经 `stdin`/`stdout` `HostPipeClient` 调用主进程 9 类句柄：`owner.{create,patch,delete}`、`topic.{create,patch,delete,branch,archive,unarchive}`，消费 `X-Hub-Op-Id`；其中 `PATCH /hub/topics/...` 接收 `title`、`unread` 与 `deleteProtected`（别名 `locked`）） |

### `/ws-hub` 目录水位信令与 `GET /hub/live/stream` 实时流通道（`ws_hub.rs`、`live_hub.rs` 与 `cds_client.rs`）

控制写入面（`/hub/chat/*`）、目录水位面（`/ws-hub`）与实时流式面（`GET /hub/live/stream`）物理隔离，网关在 CDS 就绪后维持两条互不阻塞的回环订阅循环：

1. **目录水位循环（`GET /v1/hub/events`，服务令牌 → `WsHub` / `/ws-hub`）**：
   - 对 `seq_advance` 做 **80ms 尾沿防抖**（连续写入最长 400ms 强制刷新一次），首次建连与断线重连均立即补查 `/v1/hub/info` 并广播最新水位，且 `hubEpoch` 为空时绝不上报 `cdsReady: true`。
   - `/ws-hub` 极度瘦身，仅保留三类下行帧：`hello`、`seq_advance`、`cds_state`（客户端注册与 `hello` 构造在同一互斥锁内原子完成），不再承载任何流式帧或 `subscribe_topic`/`unsubscribe_topic`。
   - 单连接控制队列上限 64，`seq_advance` 同 epoch 原地合并取最大值；服务端每 25 秒发 WebSocket `Ping`，超 75 秒无入站帧或 `Pong` 主动关闭。
2. **持久全量实时流循环（`POST /v1/chat/view` 带 `{"all": true, "intervalMs": 33}`，视图令牌 → `LiveHub` / `GET /hub/live/stream`）**：
   - 仅在零 `/hub/live/stream` 订阅者时休眠；有订阅者连入即刻建立单一长驻 `Scope::LiveAll` 视图流，**永不因移动端切换话题而重建**；反序列化异常显式记录 `tracing::warn!`。
   - 沿用 `ProjectedTurnState`（`#595` `may_become_receipt` 1 MiB 暂存封口、`<think>` 闭合、首帧 `unsaved` 保文、`waiting → streaming` 补发 `turn_start`、Plan B 非负 `ordinal` 投影挂入 `turn_end.message`），维护 `active_turns`、`active_rounds` 与 `activity` 内存真源。
   - `GET /hub/live/stream` 显式附加 `Cache-Control: no-cache, no-transform` 与 `X-Accel-Buffering: no`（且 `HubCompressPredicate` 跳过 `text/event-stream`），每 15 秒发送 `: keepalive`。
   - 客户端订阅与首帧 `snapshot`（`{ cdsReady, activeTurns, activeRounds, activity }`）在同一锁内原子入队；单客户端队列上限 256 帧，慢客户端溢出时自动标记 `needs_snapshot` 并在锁内原子补发全量 `snapshot` 自愈；CDS 下线或断连时清空活跃态并广播 `snapshot { cdsReady: false, activeTurns: [], activeRounds: [], activity: [] }`。

## 零 DOM 消息投影（`projector.rs`）

`project_message` 将 CDS 的 `RawCdsMessage`（含 `metadata_json`）投影为移动端 `HubMessage`，不构造中间 `serde_json::Value` DOM 树：

- **零分配跳过重字段**：`imageFrames`、`extractedText` 与 `contextCompaction` 内部的快照正文均以 `serde::de::IgnoredAny` 在流式反序列化阶段原地跳过，不进堆内存。
- **消息过滤**：满足任一条件返回 `None`（不发给移动端）：`status == "removed"`、`deletedAt` 为正数或非空字符串（`false`/`0`/`""` 不视为删除）、`isThinking == true`、`kind == "vchat-context-checkpoint"`、或存在非 `false` 的 `contextCompaction` 且（`kind == "vchat-context-checkpoint"` 或 `role == "user"`）。
- **附件与实时引用分流**：
  - `isLiveReference == true`（顶层或 `_fileManagerData`）：剥离进独立数组 `liveReferences: [{ name, sourcePath, liveSource, hiddenInContext }]`（`liveSource` 归类为 `workspace` / `external` / `note`，工作区优先拼 `alias:relPath`），**绝不污染 `content`**。
  - 普通附件：合并顶层与 `_fileManagerData` 的 64 位十六进制 SHA-256（格式非法的顶层值不覆盖有效的 `_fileManagerData.hash`，两边皆有效且冲突则判无效），有效时输出 `attachments: [{ hash, name, type, size, createdAt?, hiddenInContext }]`；无有效哈希的旧附件不入附件表，在正文末尾追加 `[桌面附件：<文件名>]`。
- **正文与工具兜底**：数组型多模态 `content` 提取文本分片；若无文本但含非文本分片且无附件/引用/降级标记，产出 `[多模态内容]`。收集顶层 `tool_calls` 与 `assistantSegments[].tool_calls` 中的去重工具名（`assistantSegments` 本身不下发），仅当正文空白且存在工具名时产出 `[桌面工具调用：<name1, name2>]`。
- **零分配渲染指纹 `contentHash`**：按固定字典序构造借用结构体 `{ agentId?, attachmentHashes?, content, id, name?, role, timestamp }`（`attachmentHashes` 排序并去重）并直接流式写入 `Sha256` 计算摘要（零堆分配）。刻意排除 `hiddenInContext`、附件显示名、`liveReferences`、`finishReason`、`remoteOrdinal` 与 `updatedAt`，使移动端在仅发生元数据改动时可保留已编译的 `render_cache`。

## 检索路由（`search.rs`）

`hub_search_messages` 校验过滤条件（`ownerId` 须配 `ownerType`；`topicId` 须配 `ownerId` 与 `ownerType`；`sort` 仅支持 `time` / `rank`，且 `cursor` 仅用于 `time`），并自动分流：

- **相关性排序（`sort == "rank"` 且查询按空白拆分后至少含一个 `>= 3` 字符词）**：使用 `vcp_jieba` 字段分词器直接构造 `TermQuery` / `PhraseQuery` 组合的 `BooleanQuery`（完全绕过 `QueryParser::parse_query`，标点与特殊符号不会报语法错），按有界 `TopDocs::with_limit(...).and_offset(...)` 分批扫描（上限 `MAX_TANTIVY_SCAN = 8000`，避免强过滤条件下的过采样饥饿）取 `row_id` 后回查 SQLite 只读池应用白名单、归档、侧聊、时间窗、角色、发言人与短词 `instr` 过滤。
- **时间排序（`sort == "time"`）或纯短词查询（全部词 `< 3` 字符）**：直接经只读池查询 SQLite（命中 `idx_messages_live_timestamp`），用参数化 `instr(lower(content_text), lower(?)) > 0` 匹配全词，按 5 元组 `(COALESCE(m.timestamp, 0) DESC, owner_type DESC, owner_id DESC, topic_id DESC, msg_id DESC)` 严格键集分页并返回 `nextCursor`。
- 两种路径均生成 96 字符窗口的 `<mark>...</mark>` 高亮片段。

## 旧同步链路已移除

旧版 `VCPDistributedServer/Plugin/VCPMobileSync/` 插件、`rust_chat_data_service/src/{sync.rs, sync_wire.rs}` 与 `/v3/sync/*` 协议端点已全部移除；移动端读写、在线单聊/群聊、实体与归档管理以及离线回合尾追回灌（`turns/append`）均统一收敛到本中枢协议。桌面端保留 `mobileHubEnabled` 开关以默认不对外监听局域网端口。
