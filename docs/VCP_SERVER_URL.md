# VChat 全局服务器地址与路由契约

`AppData/settings.json` 中的 `vcpServerUrl` 仅表示 VCP 主服务的 HTTP(S) origin（例如 `http://127.0.0.1:6005` 或 `http://localhost:5890`），不保存 `/v1`、子路径、query、hash 或内嵌凭据，不支持带路径前缀的反向代理挂载。

配置表单定义于 `modules/settings/schema/server-connection.js`。下列独立端点与凭据各自保存，不被 `vcpServerUrl` 改写：

| 设置键 | 用途 |
|---|---|
| `vcpServerUrl` / `vcpApiKey` | VCP 主服务 HTTP(S) origin 与聊天/模型/管理接口 Bearer 密钥 |
| `vcpToolUrl` / `vcpToolKey` | HumanToolBox 独立信任边界地址（留空默认取 `vcpServerUrl` 的 `PORT + 2`，如 `127.0.0.1:6007`）与 `humanTool.token` 鉴权密钥 |
| `vcpLogUrl` / `vcpLogKey` | VCPLog WebSocket 实时通知与工具日志地址及鉴权密钥 |
| `fileKey` | 访问受保护图床/文件资源的路径口令（拼接 `/pw=<fileKey>/images|files/...`） |
| 语音 / MiMo / 工作流自定义供应商地址 | 各子模块独立维护的上游地址 |

旧配置兼容迁移：`normalizeVcpServerUrl` 接受历史遗留的带路径 URL 或裸 `host[:port]`（未写协议时补 `http://`），读取时自动剥离路径与 query 返回规范 `url.origin`，在下一次常规保存时经设置原子写入与备份机制落盘。

## 1. 路由辅助模块

统一路由构造位于 `modules/utils/vcpServerRoutes.js`（同时支持 CommonJS `require` 与经典页面全局 `globalThis.vcpServerRoutes`），`modules/utils/vcpServerRoutes.mjs` 提供 ESM 具名重导出；Rust 聊天核心在 `rust_chat_data_service/src/core/context/body.rs`（`origin` / `transport`）中实现了语义逐项对齐的归一化与端点推导。

| 导出函数 / 路由键 | 解析结果 |
|---|---|
| `normalizeVcpServerUrl(value)` | 校验并返回规范 `http(s)://host[:port]` origin；非法输入返回 `""` |
| `vcpChatUrl(value, enableVcpToolInjection)` | `enableVcpToolInjection === true` 时返回 `${origin}/v1/chatvcp/completions`，否则返回 `${origin}/v1/chat/completions` |
| `vcpServerEndpoint(value, 'models')` | `${origin}/v1/models` |
| `vcpServerEndpoint(value, 'interrupt')` | `${origin}/v1/interrupt` |
| `vcpServerEndpoint(value, 'weather')` | `${origin}/admin_api/weather` |
| `humanServiceOrigin(settings)` | 有 `settings.vcpToolUrl` 时归一化该地址，否则将 `vcpServerUrl` 端口号 `+ 2`（上限 `65535`） |
| `fetchHumanApi(settings, subPath, options)` | 向 `humanServiceOrigin(settings) + subPath` 发起携带 `Authorization: Bearer <vcpToolKey>` 的请求（`redirect: 'error'`） |
| `postHumanTool(settings, name, args, options)` | 调用 `POST /v1/human/tool`（`normalized: true` 时附加 `?envelope=normalized` 与 `X-VCP-Envelope: normalized`） |

## 2. 运行链路调用点盘点

| 职责域 | 运行入口 / 核心模块 | 目标端点与鉴权归属 |
|---|---|---|
| 聊天事务生成与中止（单聊、侧聊、语音、划词、独立聊天、群聊成员发言） | Rust `rust_chat_data_service/src/core/context/body.rs`、`rust_chat_data_service/src/core/upstream.rs`（结合 `settings.json` 与 `modules/services/chatCoreRuntime.js` 推送的运行态） | 按 `enableVcpToolInjection` 直连 `/v1/chatvcp/completions` 或 `/v1/chat/completions`；停止时直发 `/v1/interrupt`（`vcpApiKey`）。游戏模式群聊由 `Groupmodules/groupRequest.js` 与 `Groupmodules/groupChatUrl.js` 组装 |
| 主进程通用一次性生成 | `modules/services/vcpComplete.js`（`complete` / `interrupt`） | 非流式一次性请求（学术专栏 `modules/ipc/scholarHandlers.js` 等），按 `vcpChatUrl` 与 `/v1/interrupt` 调用，不经过聊天核心、不触发聊天挂钩 |
| 专项一次性生成（标题、压缩、翻译、润色、桌宠） | 单聊压缩 `modules/chat/contextCompactionService.js`（中止走 `modules/ipc/chatHandlers.js` 的 `interrupt-vcp-request`）；单聊/群聊标题 `modules/topicSummarizer.js`、`Groupmodules/topicTitleManager.js`；翻译 `Translatormodules/translator.js`、`modules/scholar/translate.js`、`modules/musicLyricsTranslate.js`；工具箱提示词微胶囊互译 `modules/ipc/humanToolboxHandlers.js`；输入优化与修复 `modules/renderer/inputOptimization.js`、`modules/renderer/peleRepair.js`；桌宠与桌面代理 `modules/deskpet/idleRunner.js`、`Desktopmodules/api/vcpProxy.js` | 共用 `vcpChatUrl`（不需工具循环的场景固定传 `false` 走普通 `/v1/chat/completions`） |
| 模型目录发现 | `modules/ipc/modelCatalogHandlers.js`、主窗口与群聊模型选择器 | `vcpServerEndpoint(url, 'models')` → `/v1/models` |
| VCPLog WebSocket 实时通道 | `modules/services/vcpLogConnection.js`（后台异步结果回传由 `modules/services/asyncResultDelivery.js` 消费） | 独立 `vcpLogUrl` + `vcpLogKey` → `${vcpLogUrl}/VCPlog/VCP_Key=${vcpLogKey}?deviceName=VCPChat-Desktop`（断线 5 秒重连） |
| HumanToolBox V2 与人类直调插件接口 | `modules/ipc/humanToolboxHandlers.js`，以及 `Memomodules/memo.js`、`Forummodules/forum.js`、`Musicmodules/music-utils.js`、`modules/scholar/semanticIndex.js`、`modules/scholar/withdraw.js`、`modules/renderer/toolPresentation.js` | 独立信任边界 `humanServiceOrigin`（`vcpToolUrl` 或 `PORT + 2`）+ `vcpToolKey`：`GET /v1/human/catalog`（ETag 304 协商）、`POST /v1/human/tool`、`GET /v1/human/records/:recordId`、`/v1/human/workflows` 与 `/v1/human/workflows/runs/:runId` |
| 管理与业务资源接口 | 天气 `modules/ui-system/next-shell/topbar-weather.js`、任务 `Agenttaskmodules/task.js`、日志 `Logmodules/log.js`、VTrade `modules/game/vtrade/client.js`、表情与图床 `modules/ipc/emoticonHandlers.js`、工具记录 `modules/toolRecordReader.js`、桌面管理 `modules/ipc/desktopHandlers.js` | 共用归一化后的 `vcpServerUrl` origin，按各资源路径请求 |

## 3. 协议演进边界

`vcpServerRoutes.js` 与 Rust 核心 `transport()` 仅收敛地址归一化与路由拼装，不隐式改写请求或响应负载。后续若引入 Responses API 等新协议，须将新路由与 `input` 编码、`response.*` SSE 解码、工具回执注入作为同一协议适配器在 Rust 聊天核心与 `modules/services/vcpComplete.js` 同步验收，分别验证纯对话生成与 VCP 工具循环两类路径。