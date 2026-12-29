# ProjectForge V5 工程施工台架构与 `EvalSymbol` 原生函数试跑手册

本文档基于现役源码梳理 VCPChat 内置分布式工程施工台 **ProjectForge** 的多语言 AST 索引与原子胶囊架构、35 项指令矩阵、`Query` 十二原语组合重构模型，以及 `EvalSymbol` 原生函数试跑契约。

---

## 1. ProjectForge V5 核心架构总览

ProjectForge 由分布式插件宿主层、Rust 原生 AST 与存储索引器、桌面前端工作台模块及本机 MCP 环回网关协同组成：

| 层级 | 源码路径 | 核心职责 |
|-----|---------|---------|
| 分布式服务与命令内核 | [`VCPDistributedServer/Plugin/ProjectForge/`](../VCPDistributedServer/Plugin/ProjectForge/) | `ProjectForgeService.js` 服务总控、[`plugin-manifest.json`](../VCPDistributedServer/Plugin/ProjectForge/plugin-manifest.json) 35 项工具契约、`editPlan.js` 公共修改计划内核、`editCapsule.js` / `draftPatch.js` / `draftCalibration.js` 预检与草稿胶囊、`linkGraph.js` 全息血缘图、`evalSymbol.js` 原生函数执行器 |
| 本机 MCP 环回中央网关 | [`VCPDistributedServer/Plugin/ProjectForge/mcpbridge/`](../VCPDistributedServer/Plugin/ProjectForge/mcpbridge/) | 暴露 `/projectforge/mcp` 环回端点（由 `PROJECTFORGE_MCP_TOKEN` Bearer 令牌保护），将中央 SQLite 工程账本（`AppData/ProjectForge/projectforge.db`）映射为外部编码 Agent 可直连的 `pf_*` 标准 MCP 工具集 |
| Rust 12 语言 AST 与索引器 | [`rust_projectforge_indexer/`](../rust_projectforge_indexer/) | 按需拉起的原生 AST 符号与跨文件结构索引进程（经 `indexerClient.js` 通信），覆盖 C/C++、Go、Java、Rust、Python、C#、Lua、JS/TS/TSX（含 `.vue`）等 12 门语言及二进制节区大纲；索引进程不可用时平滑回退至行/目标串定位 |
| 桌面端工程面板模块 | [`ProjectForgemodules/`](../ProjectForgemodules/) | VCPChat 侧栏与工作区施工台可视化视图、节点快照树对比、批次时间线与一键单文件/批次级回滚交互 |

```mermaid
flowchart LR
    Agent["VChat Agent / 外部 MCP 客户端 (pf_*)"] --> Gateway["ProjectForgeService.js + mcpbridge"]
    Gateway --> Ledger["SQLite 中央账本 (projectforge.db 快照 / Todo / 报告)"]
    Gateway --> Indexer["rust_projectforge_indexer (12 语言 AST / 跨文件血缘)"]
    Gateway --> Plan["editPlan.js + editCapsule.js (原子事务 / cap_d_* 草稿胶囊)"]
    Gateway --> Eval["evalSymbol.js (evalWorker.cjs / evalWorker.py / evalRust.js)"]
    Ledger --> UI["ProjectForgemodules/ (桌面端快照差分与回滚面板)"]
```

---

## 2. 35 项施工指令全景分类

ProjectForge 以 `projectId` 为工程变更锚点，写入白名单自动继承自已启用工作区，全部写操作强制记录署名（`maid` / `agent` / `valet`）与审计原因（`reason`），并在落盘前生成可回滚快照节点：

| 领域分类 | 指令集合 | 核心能力与边界不变量 |
|---------|---------|-------------------|
| 工作区与跨仓联邦（6） | `CreateWorkspace`、`ListWorkspaces`、`MountRepo`、`ListMounts`、`RemoveMount`、`FederatedImpact` | 管理受信工作区根目录；通过 `@alias/path` 挂载兄弟仓库实现跨仓只读精读，并用 `FederatedImpact` 评估跨仓协议/IPC/导出契约波及面 |
| 工程账本与协同生命周期（11） | `CreateProject`、`ListProjects`、`SearchProjects`、`GetProject`、`RegisterWorkTopic`、`UpdateHome`、`UpdateTodos`、`SubmitReport`、`DeleteProjects`、`RestoreProjects`、`PurgeProjects` | 维护工程任务主页、结构化待办清单（`pending`/`doing`/`done`/`blocked`）、关联工作话题与验收报告；软删除仅标记数据库状态，支持恢复 |
| 源码精读与全息血缘检索（6） | `ReadCode`、`Outline`、`FindSymbol`、`References`、`Trace`、`Query` | `ReadCode` 单文件读取自动投影本地导入契约并支持多模态与未落盘胶囊查阅；`Outline`/`FindSymbol` 提供 `文件#限定名` 符号级寻址；`Trace` 穿透 `ipc`/`api`/`global`/`page`/`file` 跨层调用链 |
| 原子胶囊编辑与代码搬运（7） | `EditCode`、`ResolveEdit`、`CreateFile`、`RemoveFile`、`MoveFile`、`MoveCode`、`CopyCode` | 支持单文件 `edits` 数组、`文件#符号` 窗口替换与跨文件 `files` 原子事务；写后自动执行语法审查（`revertOnSyntaxError`）与导入/导出契约对账；`RemoveFile` 安全移入系统回收站 |
| 历史快照检索与回滚（3） | `Rollback`、`SearchHistory`、`GetNodeDiff` | 按批次（`batch="last"` 或 `bN`）或快照节点精确回退磁盘文件并保留回滚审计链 |
| 可信工程试跑与终端（2） | `EvalSymbol`、`Bash` | `EvalSymbol` 直接在独立工作进程中试跑目标函数或 Rust 单元测试；`Bash` 受 `BASH_ENABLED` 显式开关保护 |

---

## 3. `Query` 十二原语与双路径施工胶囊

`Query` 允许在单次调用中以异步 JS 函数体组合本地源码、符号图与历史证据，减少多轮往返开销：

1. **基础检索九原语**：`q.files`、`q.search`、`q.read`、`q.outline`、`q.symbols`、`q.refs`、`q.graph`、`q.history`、`q.diff`（集合结果附带 `.meta` 覆盖率三态说明）。
2. **结构化语义三原语**（覆盖 JS/TS/TSX、Python、Rust）：
   - `q.unit('file#符号', { snippet? })`：提取目标单元定义、形参、内部调用、静态写入点、返回表达式与导入导出绑定。
   - `q.unitCallers('file#符号', { includeTests?, snippet? })`：跨文件反查静态调用点，每处命中附带真实解析依据 `resolution`（如 `import-direct`、`import-alias`、`namespace-member`、`use-scoped-path`）与结构化词法证据链 `evidence`。
   - `q.slice(...)`：按符号与上下文窗口提取紧凑代码切片。
3. **暂存重构与双路径胶囊提交**（`q.stageEdit` / `q.stagedEdits`）：
   - **只读预演签发胶囊**（默认 `commit=false`）：在 `scope="project"` 下经过 `editPlan.js` 预检，不落盘任何字节，签发 15 分钟有效的一次性预检 `capsuleId` 与完整差分预览，核对后交由 `EditCode(projectId, capsuleId, reason)` 原子提交。
   - **一步原子直写**（显式传布尔 `commit=true` 且提供非空 `reason`）：直通同一 `editPlan.js` 内核完成漂移检查、语法校验与多文件原子落盘，任一步骤存在歧义或语法错误即整批零写盘中止。
   - **零搬运草稿胶囊修补**（`cap_d_*`）：当 `EditCode` 因行号漂移或参数微瑕未落盘时，自动暂存 `cap_d_*` 草稿胶囊，后续仅需传 `capsuleId` 配 `acceptFix=true` 或轻量 `draftEdits` 差量即可零正文重复搬运完成校准落盘。

---

## 4. `EvalSymbol`：Agent 原生函数与测试试跑契约

`EvalSymbol`（实现于 [`VCPDistributedServer/Plugin/ProjectForge/evalSymbol.js`](../VCPDistributedServer/Plugin/ProjectForge/evalSymbol.js)、`evalProcess.js`、`evalRust.js`、`evalWorker.cjs`、`evalWorker.py`）面向确定性单函数验证与单元级断言试跑设计，统一验证意图与结构化证据回执。

### 4.1 调用参数规范

调用 `ProjectForge`（`command="EvalSymbol"`，或 MCP `pf_eval_symbol`）必填 `projectId` 与 `path="文件#符号"`：

| 参数 | 类型与默认值 | 语义说明 |
|-----|------------|---------|
| `args` | JSON 数组，默认 `[]` | 按位置传入目标函数的实参列表（与 `setup` 互斥） |
| `kwargs` | JSON 对象，默认 `{}` | Python 目标函数的关键字参数映射 |
| `setup` | 字符串（可选） | JS / Python 异步准备函数体，返回实参数组（例如 `return [Buffer.from("abc")];` 或 `return [module.Input(3)]`）；仅构造输入，保持目标模块真实词法绑定 |
| `timeoutMs` | 整数（`1..110000`） | JS / Python 默认 `5000` ms，Rust 默认 `100000` ms；截止时间覆盖进程加载、准备、执行与回执传输全链路 |
| `pick` / `line` | 整数（可选） | 同文件中同名 AST 符号的精确消歧序号或行号锚点 |
| `package` / `features` | 字符串 / 数组（可选） | Rust Cargo 目标包名与启用特性集合 |
| `target` / `testPick` | 字符串 / 整数（可选） | Rust 编译测试目标过滤与运行时测试候选精确选择 |

调用示例：

```text
command: EvalSymbol
projectId: <工程ID>
path: src/math.py#normalize
args: [[3, 4]]
```

```text
command: EvalSymbol
projectId: <工程ID>
path: src/lib.rs#tests.handles_zero
```

### 4.2 运行时解析与 `.projectforge-eval.json`

工程根目录可按需放置 `.projectforge-eval.json` 显式指定解释器与工具链：

```json
{
  "node": "node",
  "python": ".venv/Scripts/python.exe",
  "cargo": "cargo"
}
```

- **路径解析规则**：包含路径分隔符的配置项相对工程根目录解析；纯命令名从系统 `PATH` 解析；单次选定解释器后固定执行，并在回执 `details` 中记录解释器来源与实际版本号。
- **JavaScript 运行时**：默认复用宿主可执行文件的纯 Node 模式并清空 `NODE_OPTIONS`，在每次调用的独立进程中加载真实 CommonJS / ESM 模块导出，保留对象方法的 `this` 绑定（纯 Node 进程不注入浏览器 DOM / Electron 窗口上下文）。
- **Python 运行时**：按「`.projectforge-eval.json` → 工程根 `.venv` → 系统 `PATH`（Windows `python.exe` / 类 Unix `python3`）」顺序定位，支持常规包内相对导入。
- **Rust `libtest` 执行模型**：自目标文件向上定位最近的 `Cargo.toml`，离线编译测试二进制并枚举标准 `libtest` 清单，仅在精确唯一命中且实际完成执行时采信结果（零命中、`ignored` 或零执行均如实回传 `not_executed`）。

### 4.3 结构化证据回执与 `typed-v1` 编码

`EvalSymbol` 严格区分「函数正常返回」与「测试断言通过」：

| 状态码 | 判定语义 |
|-------|---------|
| `returned` | JS / Python 目标函数正常执行完毕并返回结果值（仅证明成功返回，不等同于执行了测试断言） |
| `passed` | Rust 标准 `libtest` 报告恰好执行唯一目标测试且断言通过 |
| `test_failed` / `not_executed` | 测试断言失败，或目标测试被跳过 / 未实际运行 |
| `load_error` / `setup_error` / `execution_error` / `encoding_error` | 按模块加载、参数准备、目标调用、返回值编码四个阶段精确归因报错 |
| `timeout` / `environment_error` / `protocol_error` / `source_changed` / `result_limit` / `output_limit` | 超时、工具链缺失、执行期间目标源码哈希变动或输出超限等边界状态 |

返回值序列化遵循 `typed-v1` 无损契约：
- 普通标量与数组保持原生 JSON 形态；键值对象编码为 `{"$type":"object","entries":[["key",value]]}`；`undefined`、`BigInt`、`NaN`/`±Infinity` 与 Python `tuple` 均携带显式类型标签。
- 遇到循环引用、复杂类实例或动态访问器时返回 `encoding_error`，引导调用方或被测函数输出明确的 JSON 投影。
- 单次执行 `stdout` / `stderr` 各保留最多 `64 KiB`（超限继续排空管道并标记截断），结构化回执上限 `1 MiB`，文本预览值上限 `2000` 字符；执行前后校验目标文件哈希并在 `details` 中记录源码指纹、耗时与完整有界日志。

### 4.4 权限边界与回归验证

- **可信工程执行边界**：`EvalSymbol` 服务于已获授权的可写工程（校验目标 `realpath` 严格位于工程根目录之内），采用无 Shell 直调子进程并在超时或插件卸载时整棵终止进程树；模块导入、`setup`、`build.rs` 与被测函数拥有常规本地进程权限。
- **回归单测命令**：

```bash
node --test tests/project-forge-eval.test.js tests/project-forge-eval-integration.test.js
```

更新 `evalWorker.cjs`、`evalWorker.py`、`evalRust.js` 或 [`plugin-manifest.json`](../VCPDistributedServer/Plugin/ProjectForge/plugin-manifest.json) 后，通过 `VCPDistributedServer` 插件生命周期重载使运行态实例同步生效。
