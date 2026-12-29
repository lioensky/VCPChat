# ProjectForge · Lean 4 原生符号支持与热态写验融合架构设计

- **设计原则**：零外部 C 语法器依赖（不引入易误报自定义宏语法的 C 版 `tree-sitter-lean`）、零新增顶层工具名（保持 MCP 51 工具 Strict Schema 零膨胀）、快慢双轨解耦、优雅降级（未配置 Lean 环境的普通用户零副作用）。

---

## 一、 问题背景与设计哲学

在大规模 Lean 4 形式化工程（数万行代码、跨数十个分片模块）中，传统代码编辑流程存在两类结构性瓶颈：

1. **静态结构层对 `.lean` 失明**：`ProjectForge` 既有的 12 门语言均走 `Lang` 枚举与 Tree-sitter；`.lean` 文件无法享受 `Outline`、`FindSymbol`、`ReadCode path#symbol`、`EditCode path#symbol`、`MoveCode#symbol`、`References` 分层以及单文件 `ReadCode` 底部的 `Direct Import Contracts` 契约投影。
2. **写-验循环冷启动内耗**：每次修改几十行 Lean 后需额外调用 `Bash` 冷启动 `lake env lean`，反复重载 Mathlib 并消耗大量工具轮次；同时 `Bash` 真值回执 `truthReceipt.js` 尚未识别 `exit 0` 但含 `declaration uses 'sorry'` 的假绿。

另一方面，经对 `rust_projectforge_indexer` 全量源码检索确认：
- `SrcLang::Geo` 当前仅覆盖 `Outline` / `FindSymbol`，而 `edit_pipeline.rs`（符号编辑）、`file_service.rs`（符号搬迁）、`diff_symbols.rs`（历史符号差分）、`scan.rs / facts/mod.rs`（导入契约与导出波及）与 `validation.rs`（原生语法门禁）全部以 `Lang` 为一等公民；
- 落盘前预检（`edit_pipeline.rs`）绝不可阻塞于重度 Lean 类型检查（跨文件原子批改在未落盘刷新 `.olean` 前必产生假报错，且会冤枉回滚千行合理草稿）；
- 落盘后的唯一单真源合流口是 `nativeService.js#appendWriteImpact`，全施工台所有写命令（`EditCode`、`files`、`capsuleId`、`Query(commit=true)`、`CreateFile`、`MoveCode`、`ResolveEdit`）均汇入此处，且天然具备非阻断降级契约。

因此确立 **「四层正交 · 快慢双轨」** 架构：

| 层级 | 模块位置 | 耗时量级 | 职责边界 |
|---|---|---|---|
| **L1 · Rust 原生快轨** | `rust_projectforge_indexer/src/lean.rs` 及 `Lang::Lean` 接入 | `< 0.3 ms` | 零 C 依赖词法与结构提取（嵌套 `/- -/`、作用域栈、声明区间、导入与签名契约、`References` 注释掩码）+ 落盘前保守词法门禁（仅拦未闭合注释/字符串/括号/具名 `end` 错位）。 |
| **L2 · Node 事务与回执中枢** | `Plugin/ProjectForge/{nativeService,writeImpact,leanBridge,evalLean,evalSymbol,truthReceipt}.js` | 毫秒级编排 | 在 `appendWriteImpact` 统一触发落盘后热态 Lean 核验并格式化回执；将 `EvalSymbol` 无损赋能为 Lean 三模态（公理体检 / 零写盘多策略试跑 / `#eval` 求值）；在 `truthReceipt` 拦截 `sorry` 假绿；Win32 Job Object 托管进程树与退出清零。 |
| **L3 · 热态内核桥** | `Plugin/ProjectForge/leanDaemon.py` | `0.2s ~ 2.5s`（热态） | 复用本机 `leanclient.aio`（`AsyncLeanLSPClient` + `ScratchPool`）与 `lean_lsp_mcp`（四分类诊断去噪、智能提示、`verify.py` 公理裁决），实现 `fileProgress` 同步栅栏、多文件 DAG 增量 `lake build` 刷新 `.olean`、光标级 `⊢ Goal` 抓取及外部 `lake` 锁礼让。 |
| **L4 · 外部形式化工程边界** | 目标 Lean 4 / Lake 仓库（Out of Scope） | 里程碑级 | 负责数学库自身组织、契约锁题与终局内核重放（如 `leanchecker` / 独立类型检查器）；施工台保持纯工程底座中立，不耦合业务专著逻辑。 |

---

## 二、 L1 Rust 原生层契约（`Lang::Lean` + `src/lean.rs`）

仿照 `Lang::Vue`（不引入 C 版 `tree-sitter-vue`，在入口处分流至 `sfc.rs`），将 `Lang::Lean`（`Family::Lean`）作为第 13 门一等公民接入：

1. **词法不变量**：
   - 精确处理任意深度嵌套块注释 `/- ... -/`，区分文档注释 `/-- ... -/` 与模块文档 `/-! ... -/`；
   - 精确处理双引号字符串 `"..."`（含转义）与字符字面量 `'c'`（注意 Lean 标识符允许尾部撇号 `x'`、`f''`，不可误判为字符字面量起点！）；
   - 行注释 `--` 仅在非字符串、非块注释状态且位于行首或空白之后触发（放行标识符内或自定义算子，保护 `/--`）。
2. **符号大纲（`lean::outline`）**：
   - 维护 `namespace Foo` / `section [Bar]` / `mutual` 栈，闭合于对应 `end [Name]`，限定名以 `.` 拼接；
   - 剥离前缀修饰符链（`@[...]`, `public`, `private`, `protected`, `noncomputable`, `partial`, `unsafe`, `nonrec`, `scoped`, `local`），识别 `theorem | lemma | def | abbrev | opaque | axiom | structure | class | inductive | instance | example`；
   - `full_start` 向上吸附紧邻 `/-- ... -/` 文档注释与 `@[...]` 属性行；`end` 延续至下一同级/外层声明或闭合 `end` 前（剔除尾部空行与下一声明前置文档注释）；
   - 签名裁剪保留声明头（截断至主体 `:=` / `where` / `| ... =>` 之前，上限 200 字符）。
3. **Facts 与直接导入契约（`lean::extract_facts_with_outline`）**：
   - 提取文件头 `[public] import Mod.Path` 为 `ImportFact`；
   - 非 `private` 顶层/命名空间声明登记为 `exports` 与 `ContractDigest`（使用紧凑签名格式供 `ReadCode` 底部直接投影）；
   - `contract_check.rs#resolve_local_module` 与 `native_refs.rs` 支持 Lean 点分模块路径 `A.B.C` 解析至工作区内存在的 `A/B/C.lean`（自动跳过外部 `Mathlib.*` / `Std.*` / `Init.*`）；
   - `native_refs.rs` 对 `.lean` 启用 Lean 注释掩码（嵌套 `/- -/` + `--`），杜绝注释中误报引用。
4. **保守词法门禁（`lean::native_review`）**：
   - 仅比较 `before` 与 `after` 差集，拦截**本次新增**的四类确定性破坏：① EOF 未闭合嵌套 `/- -/`；② 未闭合双引号字符串；③ 非注释/字符串区 `()[]{} ` 括号栈硬失配；④ 具名 `namespace/section Foo` 与 `end Bar` 失配。
   - 策略未收口、类型错、跨文件依赖未构建均放行落盘，交由 L2/L3 热态内核返回精确 `⊢ Goal`。

---

## 三、 L2/L3 热态写验融合协议（`leanBridge.js` ⋈ `leanDaemon.py`）

### 3.1 守护进程生命周期与安全隔离
- 按 `lakeRoot`（沿修改文件向上查找首个含 `lakefile.toml` 或 `lakefile.lean` 且位于工程根内的目录）懒加载热态客户端；单工作区上限 1 个常驻 `lake serve`，全池上限 2 个工作区，15 分钟空闲自动休眠回收；
- Node 侧 `leanBridge.js` 启动 `leanDaemon.py` 时挂载进程树强清理（Windows Job Object `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` / Unix 进程组），并在 `ProjectForgeService.js` 退出链中同步调用 `leanBridge.cleanup()`；
- 配置与跨平台自动探测顺序（优先级由高到低）：
  - **Python（需安装 `leanclient`）**：项目根 `.projectforge-eval.json`（`leanPython`）→ 环境变量 / `Plugin/ProjectForge/config.env`（`PROJECTFORGE_LEAN_PYTHON`、`LEAN_MCP_PYTHON`）→ 项目内 `.venv` / `venv` → `PATH` 上已安装 `lean-lsp-mcp` 的伴生 Python → 标准 `uv` / `pipx` 工具环境 → `CONDA_PREFIX` → 系统 `python` / `python3`；
  - **Elan / Lake**：项目根 `.projectforge-eval.json`（`elanHome`）→ 环境变量 / `Plugin/ProjectForge/config.env`（`PROJECTFORGE_LEAN_ELAN_HOME`、`ELAN_HOME`）→ 标准 `~/.elan/bin` → 系统 `PATH`；
  - **开关与预算**：`PROJECTFORGE_LEAN_AUTO_CHECK`（默认 `true`）与 `PROJECTFORGE_LEAN_TIMEOUT_MS`（默认 `12000`）；若机器未配置 Lean 或 `leanclient`，自动静默降级绝不阻断写操作。

### 3.2 stdio NDJSON 通信协议（Protocol v1）
请求：`{ id, op: "check_after_write" | "eval_symbol" | "shutdown", lakeRoot, ... }`
响应：`{ id, ok, mode, elapsedMs, externalBuildBusy?, timedOut?, ... }`

- **`check_after_write` 双车道**：
  - **车道 A（单叶热同步）**：未触发同批/下游依赖刷新时，直接通过热态 `AsyncLeanLSPClient` 同步磁盘文本、等待 `$/lean/fileProgress` 完成，按 `diagnostic_utils` 去噪分类并并发抓取前 `maxGoals`（默认 6）处错误/`sorry` 的光标前 `⊢ Goal`；
  - **车道 B（多文件千行 DAG 增量刷新）**：当同批改动文件存在相互 `import`（由 L1 拓扑顺序算得）或目标依赖缺失 `.olean` 时，先按拓扑序增量 `lake build <UpstreamMods...>`，再执行热态 LSP 诊断与 `⊢ Goal` 提取；
  - **外部锁礼让与预算熔断**：检测到工作区存在活跃外部 `lake` 构建时主动礼让并返回 `externalBuildBusy: true`；超过默认 `12000 ms` 预算时返回已完成部分诊断，绝不拖死写盘。

### 3.3 `EvalSymbol` Lean 三模态（`evalLean.js`，零写盘 `ScratchPool`）
1. **默认公理与类型体检**：`EvalSymbol(projectId, path="Foo.lean#my_thm")` → Scratch 副本运行 `#check @my_thm` 与 `#print axioms my_thm`，结合 `verify.classify_axioms` 判定 `passed`（仅标准三公理且 0 error）/ `incomplete`（含 `sorryAx`）/ `non_standard_axioms`（`native_decide` 或自定义公理）。
2. **孔位多策略并发试跑**：`EvalSymbol(projectId, path="Foo.lean#my_thm", args=["grind","omega","linarith"], line?)` → 自动定位符号内首个 `sorry` / 未闭行（或指定 `line`），经 `ScratchPool.run_texts` 并发试跑并返回各策略剩余 Goals 及首个闭合的 `winningTactic`。
3. **可计算求值**：`EvalSymbol(projectId, path="Foo.lean#my_fn", setup="#eval my_fn 42")` → 捕获 `#eval` info 输出并返回 `status: "returned"`。

### 3.4 `truthReceipt.js` 防 `sorry` 假绿
识别 `lake build` / `lake env lean` / `verify_gate.py` 命令输出：当 `exitCode === 0` 但流内出现 `declaration uses 'sorry'` 或 `declaration uses \`sorry\`` 时，判定 `verdict: "FAKE_GREEN"` 并附原因 `CONTAINS_SORRY`。

---

## 四、 显式非目标（Out of Scope）与验收矩阵

### 非目标
- 不在 `ProjectForge` 内集成 C++ `leanchecker` / Rust `nanoda_bin` 全量导出重放；
- 不为 `.lean` 强行适配命令式数据流原语 `q.unit` / `q.slice`；
- 不引入 C 版 `tree-sitter-lean` grammar。

### 八项验收测试矩阵
1. 嵌套三层 `/- /- -/ -/`、自定义 `infix`、标识符撇号 `x'` 与 `|x| ≤ 1` 跨行签名的 `Outline` / `#符号编辑` 精确度；
2. 未闭合 `/-`、未闭合字符串、括号失配与具名 `end` 错位触发落盘前拦截并签发 `cap_d_*` 草稿胶囊；
3. 单次多文件写入千行 Lean 代码，落盘同屏返回热态诊断与精准 `⊢ Goal`；
4. 单文件 `ReadCode` 底部自动投影直接导入本地 `.lean` 模块的定理与定义签名；
5. `EvalSymbol` 精准识别标准三公理（`passed`）、`sorryAx`（`incomplete`）与 `native_decide`；
6. `EvalSymbol(args=[...])` 多策略并发试跑命中闭合策略且磁盘原文件 SHA-256 零变动；
7. 外部 `lake build` 占锁时写 `.lean` 秒级礼让不死锁；
8. 强杀宿主进程后 `leanDaemon.py` 与 `lake serve / lean.exe` 子树随 Job Object 100% 清零无僵尸残留。