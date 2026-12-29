# Chat Contract Evidence

本目录保存聊天内核的契约登记表、校验 Schema 与脚本生成的静态源码证据报告。契约 `id` 必须保持稳定；源码事实由脚本扫描生成，人工登记仅维护 `owner`、动态站点审查理由、公共门面退役条件与证据状态。

## 1. 目录文件清单

| 文件 | 维护方式 | 用途 |
|---|---|---|
| `docs/contracts/chat-contract.schema.json` | 人工维护 | 契约记录的机器校验 Schema（定义 `event`、`facade`、`snapshot`、`source-review` 四类 `kind` 与 `dynamicSites` 操作枚举） |
| `docs/contracts/chat-contracts.json` | 人工维护 | 公共事件、全局门面（`facade`）、快照与已审查动态入口登记表 |
| `docs/contracts/generated/chat-event-graph.json` | `scripts/build-chat-event-graph.mjs` 生成 | 静态与已登记动态事件、IPC 与 preload 通道图谱，禁止手工编辑 |
| `docs/contracts/generated/chat-kernel-consumer-report.json` | `npm run guard:chat-kernel-consumers` 生成 | 聊天内核消费者基线与全局公共门面（`ambientFacades`）生产引用报告，禁止手工编辑 |

## 2. 校验门禁与生成脚本

- `npm run build:chat-event-graph`（`node scripts/build-chat-event-graph.mjs`）：结合 `preloads/core/registry.js` 的 `describeApis()` 订阅清单与 `scripts/chat-event-source.mjs` 的 Babel AST 扫描器，遍历 `main.js`、`renderer.js`、`preloads`、`modules`、`Flowlockmodules`、`VCPDistributedServer` 生成 `docs/contracts/generated/chat-event-graph.json`（传 `--check` 时仅校验产物无过期差异）。
- `npm run guard:chat-kernel-consumers`（`node scripts/check-chat-kernel-consumers.mjs`）：校验聊天内核模块（`modules/chatManager.js`、`modules/messageRenderer.js`、`modules/renderer/streamManager.js`）的所有权边界、已退场渲染器全局变量禁令及生命周期释放不变量，并将生产/测试消费证据与公共门面（`VCPMainChatState`、`MainChatCommands`、`VCPAppearanceStudio`）账本写入 `docs/contracts/generated/chat-kernel-consumer-report.json`。
- `npm run check:chat-contracts`（`node scripts/check-chat-contracts.mjs`）：
  1. 按 `chat-contract.schema.json` 校验 `chat-contracts.json` 必填字段、唯一 `id` 与证据状态（含 `skipped` / `manual_required` / `failed` 证据的条目不得标为 `pass`）；
  2. 执行 `scripts/build-chat-event-graph.mjs --check` 确保事件图谱新鲜，且 `undiscovered` 未登记动态站点为 `0`、所有已登记 `dynamicSites` 均在生成图谱中精确命中；
  3. 读取 `docs/contracts/generated/chat-kernel-consumer-report.json`，与 `kind: "facade"` 契约双向对账：每个 `supported-public-facade` 必须拥有已登记的 `facade` 契约、匹配的 `owner` 定义文件及非空生产消费者证据。

## 3. AST 扫描规则与证据边界

- **词法精确解析**：`scripts/chat-event-source.mjs` 基于 Babel AST 识别真实调用，忽略注释、正则与字符串字面量内的示例代码；正确处理 `win.CustomEvent`、常量别名与词法遮蔽。只有不可变局部字符串绑定才参与静态求值；导入值、函数形参、可变变量和运行时表达式保持未解析。
- **全量通道保留**：显式 `CustomEvent`、DOM / `EventEmitter` 监听、IPC 调用与 preload 通道声明保留全部静态名称，不按聊天关键词过滤 `get-agents`、`git:status` 等跨领域通道。preload 的 `onArgs`、`onSignal` 与 `custom` 按实际 `channel` 参数记录（`null` 表示无 IPC 通道）；preload 订阅识别严格依据 `preloads/core/registry.js`，普通 `onChange` 回调不会凭命名被误判为 IPC 订阅。
- **静态清单非运行时送达证明**：`custom-event-create` 仅代表构造事件对象，`preload-channel-definition` 仅代表声明通道；DOM / `EventEmitter` 监听记为 `consumer`，IPC `send` / `invoke` 记为 `producer`，泛用 `emit` / `dispatch` 仅记录静态领域名称。跨模块包装器与动态注入脚本仍须独立审查。
- **动态站点登记约束**：`undiscovered` 表示尚未核实的动态源码入口，不得为消除报警批量标 `pass`，也不得用无关 allowlist 隐藏。未显式声明 `kind` 的历史 `dynamicSites` 仅保留 `custom-event-create` 语义，不豁免同一行新增的监听或 IPC 操作；其余动态操作必须绑定精确 `file`、`line`、`kind`（`source-review` 还须绑定 `match` 原文与不少于 20 字的 `review` 理由），行号漂移后须重新核验。
- **条件分支与同文件辅助函数**：条件表达式与不可变常量拼接支持最多 `64` 个有限字符串候选组合（超限或任一分支未知时同时保留已知候选与 `undiscovered`）。同文件内若本地不可变函数直接将未改写形参转发给从 `electron` 导入的 IPC receiver，扫描器按参数位置追踪调用实参，同时保留 helper 自身动态入口记录。
- **`preload.registry.channel-adapters`**：专门登记 `preloads/core/define.js` 中经逐项审查的三个参数化 IPC 适配入口；状态保持 `manual_required`，不替代具体窗口与业务主进程送达链验收。

## 4. 专用窗口 Preload 验证

独立窗口拥有 **8 个不经过角色注册表的专用 preload 脚本**：`preloads/chart.js`、`preloads/docx.js`、`preloads/loom.js`、`preloads/loom-page.js`、`preloads/scholar.js`、`preloads/shield.js`、`preloads/topic-library.js`、`preloads/voice-input-capture.js`（详见 [../../preloads/README.md](../../preloads/README.md)）。

运行 `npm run test:dedicated-preload`（`node scripts/test-dedicated-preload-electron.mjs`，子进程入口 `tests/helpers/dedicated-preload-electron.cjs`）会在隔离临时目录与隐藏窗口中启动独立 Electron 进程，实测 `chart`（`chartAPI`）、`docx`（`scriptoriumAPI`）、`loom`（`loomAPI`）三类专用 preload 的真实 `contextBridge` 暴露、IPC 参数往返、事件载荷投递、同一回调重复订阅的独立解绑及解绑后迟到消息拦截。测试主进程使用受控桩 handler，通过结果不代表生产业务 handler 或全部 IPC 已覆盖。
