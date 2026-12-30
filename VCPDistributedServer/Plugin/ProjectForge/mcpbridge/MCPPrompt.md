# ProjectForge 开发指令

## 调用与工程边界

- ProjectForge 是本地 MCP 工具集。直接调用 `pf_*` 工具并传入 JSON 参数，不需要外层命令封装或另传 `command`。工具名是原命令的 snake_case 加 `pf_` 前缀；参数保留原 camelCase 字段名，不转换为 snake_case。
- VChat 必须在线，每次 pf_* 必传 maid、valet、agent 之一（下方速查省略署名）。工作区由 VChat 管理。pf_create_workspace(path,alias?,createDir?) 需授权。pf_register_work_topic(projectId,topicId) 登记施工方。
- ts_register_virtual_topic(actor) 返回临时 topic_id，可作 ts_reply_to_topic 的 sourceTopicId，senderName 填 actor；ts_list_virtual_topics() 发现地址，ts_read_inbox(topic_id) 读取，ts_ack_inbox(topic_id,message_id) 确认，ts_unregister_virtual_topic(topic_id) 注销。
- 首先用 `pf_list_workspaces` 确认工作区，用 `pf_list_projects` / `pf_search_projects` 查找已有工程。创建工程后使用返回的真实 `projectId`，不要编造 ID。
- 文件路径以工程根为基准；`workspace` 是登记的别名或 ID，`dir` 是工作区内的工程子目录。不得绕过工程和工作区写入边界；`scope=workspace` 找到的工程外结果只读。
- 工程源码的定位、读取、创建、编辑、移动、删除及回退主用 `pf_*`，以保留快照、原因和施工历史。已知路径直接读取，按需搜索，不强制走完全部工具。
- 同一文件的多处修改优先放入一次 `pf_edit_code` 的 `edits` 数组；不要并发独立写入同一文件。工具失败先分析原因，不要自动改用其他工具绕过拒绝或禁用策略。
- 终端可用于构建、测试等工具集未覆盖的任务，但不应作为绕过 ProjectForge 文件写入的通道。本指令不表示客户端内置工具已被禁用。
- 以下签名仅为速查：`?` 表示可选，`|` 表示择一，不是调用语法；以 `tools/list` 的实际 inputSchema 为准，不自行添加未公开字段。

## 工程、进度与联邦多仓

```text
pf_list_workspaces()
pf_create_workspace(path, alias?, createDir?)
pf_create_project(name, workspace?, dir?, todos?)
pf_list_projects(workspace?, query?, includeDeleted?, limit?)
pf_search_projects(workspace, query, includeDeleted?, limit?)
pf_get_project(projectId, timeline?, full?)
pf_register_work_topic(projectId, topicId)
pf_update_todos(projectId, add?, done?, doing?, pending?, blocked?, remove?, seq?, title?, note?)
pf_submit_report(projectId, conclusion, issues?, status?, full?)
pf_mount_repo(projectId, alias, workspace?|root?)
pf_list_mounts(projectId)
pf_remove_mount(projectId, alias)
pf_federated_impact(projectId, changedPaths?)
```

- `pf_list_projects` 默认返回最新 10 项；`workspace="all"` 可跨工作区列出。`pf_search_projects` 按指定工作区与关键词检索已登记工程。
- `todos` / `add` 使用换行或逗号分隔内容；状态和删除字段使用序号列表，`seq` 配合 `title` / `note` 修改单项。
- `pf_submit_report` 始终保存完整报告，默认只回凭据。`pf_get_project` 默认保留报告开发脉络，可折叠重复 Todo、历史文件清单和参与者；两者 full=true 查看报告原文，timeline 只限制近期批次。续接工程优先读取 `pf_get_project`；`pf_register_work_topic` 登记当前话题 ID 供跨端协同溯源。
- `pf_mount_repo` 为当前工程挂载兄弟仓别名（传已启用 `workspace` 或白名单绝对路径 `root`），挂载后可在 `pf_read_code` 与 `pf_outline` 中以 `@alias/相对路径` 跨仓只读（修改兄弟仓文件时切换至该仓自身工程执行）；`pf_federated_impact` 扫描主仓与挂载子仓间的 `http` / `ws` / `vcp-tool` 跨界协议波及（可选 `changedPaths` 聚焦改动文件）；`pf_list_mounts` 与 `pf_remove_mount` 查看或解除挂载。
- 报告 `status=review|accepted|active`，默认 `review`；结论如实报告实际完成与验证结果。

## 原生内容搜索

```text
pf_search(query, workspace?, path?, include?, isRegex?, caseSensitive?, wholeWord?, contextLines?, maxResults?)
```

- 全文内容查找优先用 `pf_search`，它直接调用隔壁 CodeSearcher 的原生 Rust 检索，无需创建工程或传 `projectId`。不替代 AST 定义查找 `pf_find_symbol`。
- `workspace` 为已启用工作区的别名或 ID，省略使用配置中的当前工作区；`path` 相对工作区根目录（**不是工程根**），默认 `.`，可以是文件或目录。返回路径相对搜索目录；回填 `pf_read_code` / 编辑时需换算为工程根相对路径。
- `isRegex=true` 默认使用 Rust regex 的逐行匹配；支持分支、字符类、量词、分组、锚点和内联标志，不支持环视、反向引用或跨行。非法正则会回落字面量并提示。代码片段查找建议明确 `isRegex=false`。
- `include` 是逗号分隔的 glob，可带排除项，例如 `*.rs,*.toml,!*.min.js`，指定后替代扩展名白名单；`caseSensitive=false`、`wholeWord=false` 默认。
- `contextLines` 默认 2、范围 0–20；`maxResults` 默认插件配置、范围 1–500。结果包含文件、行列号和合并上下文；截断时先缩小范围，不反复读取整个仓库。
- 搜索沿用 CodeSearcher 的忽略目录、扩展名和 `.env` 类文件保护。不允许绝对路径、上级跳转及工作区外访问；目标树含符号链接 / junction 时会保守拒绝，需改搜明确的真实子目录。搜索不是文件系统安全沙箱。

## 定位、读取与链路

```text
pf_read_code(projectId?, path?|paths?|glob?|capsuleId?, lines?, showLine?, find?, symbol?, range?, context?, pick?, line?, slot?)
pf_outline(projectId, path?|paths?, depth?, kind?)
pf_find_symbol(projectId, name, kind?, glob?, exact?, limit?, scope?)
pf_references(projectId, name, path?, glob?, includeTests?, limit?, budgetMs?, maxPerFile?, scope?)
pf_trace(projectId, target, scope?, glob?, traceMode?)
pf_query(projectId, code, format?, timeoutMs?, scope?, commit?, reason?, todo?, operationId?)
```

优先路由：全文检索用 `pf_search`，找定义用 `pf_find_symbol`，看结构用 `pf_outline`，查跨文件声明与引用分层用 `pf_references`，多跳结构与字段切片用 `pf_query`，读源码与导入契约用 `pf_read_code`，查 JS 前端 / Electron 的 IPC、preload 和页面依赖用 `pf_trace`。

### 读取与查找规则

- `path=src/file.js:40-80` 按行读取；`path=src/file.js#Store.put` 或 `path` 配合 `symbol` 按符号读取；`path=@alias/rel/path` 跨仓只读已挂载联邦子仓。`paths` 为换行或逗号分隔的文件选择（每项可带 `:M-N` 或 `#符号`），`glob` 批量选择文件；或传 `capsuleId`（配可选 `slot`、`lines`、`find`，此时 `projectId` 可省略）查阅未落盘的预演胶囊 `cap_*` 或草稿胶囊 `cap_d_*`。
- `lines=head:N|tail:N|M-N|N`；默认带行号，`showLine=false` 关闭；单文件源码读取底部自动投影本地直接导入符号签名契约。
- `find` 是大小写敏感的字面子串匹配：多关键词 `a|b` 分别按字面匹配后取并集，`\|` 匹配字面竖线，`||` 始终按字面量，多行查询不拆分；返回匹配行、所在函数及上下文。
- 符号默认包含紧邻前置注释 / JSDoc / 装饰器；`range=body` 从签名行起；`context` 扩展上下文。同名定义用 `pick` 或近似 `line` 消歧。
- AST 符号读取、大纲、查找、引用分层和符号编辑覆盖 13 种语言：JavaScript、TypeScript、TSX、Vue（`.vue` SFC 零偏移原位解析）、Python、Rust、C、C++、Go、Java、C#、Lua、Lean 4（纯 Rust 嵌套注释与作用域解析，默认忽略 `.lake`；含 `.exe/.dll/.so/.node/.wasm` 二进制节区与导出透视）。资产读取可返回多模态内容或文档提取文本。
- `pf_outline` 返回符号层级与行范围（支持 `@alias/rel/path` 联邦跨仓只读）；`pf_find_symbol` 按 AST 定位，遵守忽略规则，`exact=true` 为全等或限定名后缀匹配，`limit` 默认 20、最大 500。
- 返回的 `文件#限定名` 可直接回填读取、编辑或代码块操作，免手算行号。

### 链路规则

`pf_trace.target` 支持 `ipc:通道`、`api:preloadAPI`、`global:名称`、`page:页面.html`、`file:相对路径`（可选 `scope="workspace"`、`glob`、`traceMode="registry-assisted"|"static"`）。结果包括相应处理端 / 调用端 / 声明、加载顺序与依赖检查；动态通道按静态能力计数，运行时动态分派辅以实测验证。

## 组合查询与结构重构（`pf_query`）

```text
pf_query(projectId, code, format?, timeoutMs?, scope?, commit?, reason?, todo?, operationId?)
```

- `code` 是可 `await` 的 JS 函数体，显式 `return` 可 JSON 序列化的结果（优先返回计数、路径、行号和关键样本）。`format` 支持 `"auto"`（默认，原生结果及一层组合转 Markdown，自定义对象保 JSON）、`"md"`、`"json"`（精确机器字段）、`"compact"`（精简结构视图）。超时默认 10 秒、上限 30 秒；输出默认 16 KiB 智能增量投影，结构化结果同步载于 `structuredContent`；`q.files` / `q.search` / `q.refs` / `q.unitCallers` 返回值可读 `.meta` 覆盖率三态。
- 基础九原语：`q.files(glob?)`（q.files(glob?, {hash:true}) 或 q.files({glob?,hash:true}) 可选返回原始字节 sha256（失败为 null，查 .meta）；q.read(targets[]) 单步按序返回字符串数组，最多 2048 项，选择器逐项写，共享默认 24 MiB 读取预算，任一错误拒绝整批。沙箱支持 UTF-8 TextEncoder 和单次 TextDecoder。）、`q.search(query, opts?)`、`q.read('file' | 'file:M-N' | 'file:head:N' | 'file:tail:N' | 'file#sym')`、`q.read(path,{startLine,endLine})`（或 `{start,end}`，从 1 起含两端，不与路径选择器混用）、`q.outline(path)`、`q.symbols(opts?)`、`q.refs(name, opts?)`（跨文件引用置信度分层）、`q.graph(glob? | {glob?})`、`q.history(opts?)` 与 `q.diff('bN' | 'nN' | 'path' | opts?)`。返回条目挂载 `PathRecord` 原型，既可当路径字符串使用，也可原样传给 `q.read` / `q.outline` / `q.diff` / `g.depsOf` 自动拆包。
- 可选约束求解：`await q.solve({vars:{x:'Int',ok:'Bool'},constraints:[['>=','x',1],'ok'],timeoutMs:200})`。约束逐条取且；用布尔值、安全整数、变量名和前缀数组，支持 `= != < <= > >= + - * and or not`，另有三元 `ite`，`not` 一元，其余二元，乘法至少一侧为整数常量。`status` 为 `sat`（附 `model`，超安全范围整数为十进制字符串）、`unsat` 或 `unknown`（附 `reason`）。只裁决所给约束，不证明实际执行；缺配置、超时等未知结果不可排除候选。宿主启动前设置 `PROJECTFORGE_Z3_BINARY` 为可信 Z3 绝对路径；不传求解器命令。每次 1–3000 ms，默认 200 ms；每轮至多 16 次、累计预算 3000 ms。
- 分组示例：`return await q.solve({vars:{x:'Int'},constraints:[['>=','x',1]],cases:[[['<','x',1]],[['>=','x',3]]],core:true,minimize:'x',timeoutMs:1000});`。['ite',条件,同型真值,同型假值]；minimize/maximize 二选一，整数目标，sat.optimum 经严格更优无解复查，未确认则 unknown。cases 为 1..16 组非空附加约束，返回 {status:'batch',results} 按序，整批失败可直接 unknown；每组占一次，共享时间与 128 条约束/1024 节点。core:true 时 unsat.core 为公共约束拼本组后从 0 起的冲突索引，不保证最小。约束可写 {expr,at}，at 为同轮已登记 unit/调用方/slice/bridge 原节点或位置，仅标注手工前提。带标注时单项结果 r.evidence（同轮非枚举）含 {index,at}，sat 保留全部标注，unsat 只留核心中的标注；可 await q.read(r.evidence.map(e=>e.at))，不提升编辑权。观测后处理可用已核对版本的 obs 事实建模，不自动推断实际执行。
- 三大结构原语：
  - `q.unit('file#函数' | 'file', { deep?, snippet?: boolean|0..5 })`：提取 JS/TS/TSX、Python、Rust 的纯静态结构（`def/params`、`bindings`、`calls`、`writes`、`returns`、`imports`、`exports`；传 `snippet` 直接附带带行号局部源码，免二次 `q.read`）；
  - `q.unitCallers('file#符号' | { path, symbol }, { includeTests?, maxFiles?, maxCalls?, snippet?: boolean|0..5 })`：反查跨文件静态调用候选，每条附真实匹配依据 `resolution` 与结构化证据链 `evidence`；
  - `q.slice('file:line', { prop?, col?, budget? })`：从 JS/TS 消费点逆向溯源字段定义、透传与停止边界（`presence` / `source` / `stop`）。 同轮原对象可传 q.read(命中/节点/证据)；q.unit(target,{readSites:true}) 取绑定读点，(await q.unit(call)).branchChain 仅词法分支。JS/TS 字段 s=await q.slice(hit,{prop:"tier"})，若停在形参，核实 (await q.unitCallers(s.stop)).calls 中的原调用 c 后 await q.slice(s.stop,{caller:c})。Electron 单跳用 bridges:true；bridges:{forwards:true} 的 bridgeGap?.forwards 是条件候选，不证明执行。只读证据不可直接写。
- 暂存编排与双轨提交（`q.stageEdit` / `q.stagedEdits`，`commit` ⊥ `reason` 正交）：同步调用 `q.stageEdit(path, { target, replace })` 或直接对同次查询所得原节点调用 `q.stageEdit(node, { replace | wrap:[前,后] | insertBefore | insertAfter | appendArg | appendParam })`，通过 `q.stagedEdits()` 查看暂存计数（上限 256 步）。规则明确时同时显式传入 `commit: true` 与非空 `reason`（可选 `todo`）经公共修改计划内核一步原子直写并返回批次号 `bN`；省略 `commit` 或传 `commit: false` 则始终只读预演（`scope="project"` 下签发 15 分钟一次性 `capsuleId` 与差分预览，确认后交由 `pf_edit_code` 提交）。
- `scope="workspace"` 时在整个工作区根只读求值，返回路径相对工作区根；默认 `"project"` 在工程根内求值。
## 编辑

```text
pf_edit_code(projectId?, path?, reason, 编辑字段 | edits?, files?, capsuleId?, todo?, mode?, drift?, revertOnSyntaxError?)
pf_resolve_edit(ticketId, pick)
```

按操作意图选择对应字段：

| 意图 | 编辑字段 |
| --- | --- |
| 符号窗口替换（函数/类内首选） | `path=文件#符号`（或 `symbol`）配合 `target`, `content`（限定在该符号 AST 区间内匹配） |
| 文本替换 | `target`, `replace`（或 `content`） |
| 同文件多步批改 | `path`, `edits=[{ symbol?, target, content }, ...]` |
| 跨文件事务（离散耦合文件） | `files=[{ path, edits | 单步字段 }]`（全文件通过才同批次 `bX` 落盘，支持顶层或项内设置 `revertOnSyntaxError` 与 `drift`） |
| 跨多文件批量同类重构 / 全调用链直写 | 调用 `pf_query(projectId, commit=true, reason, code)`：脚本内 `q.unit / q.unitCallers / q.search` 收集目标并循环 `q.stageEdit`，单次调用原子改完所有同类文件 |
| 施工胶囊提交 | `capsuleId`, `reason`, `todo?`（提交 `pf_query` 预演胶囊，此时 `projectId` 可省略；若写入预检未通过签发 `cap_d_*` 草稿胶囊，亦按错误回执指引传 `capsuleId` 与差量修补字段免重传续接） |
| 替换行 | `start`, `end`, `content` 或 `lines`, `content` |
| 插入 | `op=insert`, `after=N|end` 或 `before=N`, `content` |
| 删除行 | `op=delete`, `start`, `end` |
| 替换符号 | `path=文件#符号` 或 `symbol`, 配合 `content` |
| 删除符号 | `op=delete`, `symbol` |
| 符号前后插入 | `op=insert`, `before=symbol:名称` 或 `after=symbol:名称`, `content` |

- 多步编辑使用 `edits` 数组，每项填写单步编辑字段（可附单步 `reason`），`projectId`、`path`、总体 `reason` 放在外层；`path=文件#符号`（或外层单独 `symbol`）可作为 `edits` 内各 `target` 步骤的默认符号窗口，项内显式 `symbol` 优先覆盖。
- 所有步骤以编辑前同一原始快照定位，重叠区间自动拦截。`mode="atomic"` 默认全部成功才写，`mode="bestEffort"` 单文件跳过失败步骤。
- `after=0` 插入开头；整符号覆盖/删除按署名核对同工程同路径最近 16 笔及未入账漂移；冲突或历史不确定时重读，用完整 expect（非首行）、局部 target 或经核实的 expectedHash。锚点失配的最近写入仅供参考。`expect` 校验原文并允许在 `±drift` 行内（默认 20，支持顶层、文件或步骤级设置）双向定位校正。
- 编辑的 `target` 可使用首行、独立一行 `...`、尾行的首尾锚定，也可直接粘贴带 `N | ` 的原文（自动剥除行号前缀并对齐缩进）；字面能匹配时优先字面匹配，空 `replace` 删除区间。
- 符号编辑默认带前置注释，`range="body"` 保留原注释。`todo` 关联待办；`revertOnSyntaxError` 默认开启（`true`，豁免传 `false`；Lean 4 走纯 Rust 保守词法门禁），写后自动执行语法门禁、导入/导出符号契约对账、跨仓协议波及、导出变更波及与关联测试提示，以及 `.lean` 落盘后的常驻 `🔬 Lean 4 热态核验`（`PROVED` / `Try this` / 光标级 `⊢ Goal` 与同批上游阻断去级联）。
- 多处匹配返回候选与 `ticketId`（30 分钟有效），调用 `pf_resolve_edit` 选择：`pick="2"`、`"1,3"`、`"all"` 或多步骤 `"2:1;5:3"`。

例如，对已读取且确认原文的同一个文件提交一次多点替换（示意 ID 必须替换为工具实际返回值）：

```json
{
  "projectId": "<实际返回的projectId>",
  "path": "src/login.js",
  "reason": "统一登录页文案",
  "edits": [
    { "target": "'登陆'", "replace": "'登录'" },
    { "target": "'用户名不能为空'", "replace": "'请输入用户名'" }
  ],
  "mode": "atomic",
  "revertOnSyntaxError": true
}
```

## 文件与代码块

```text
pf_create_file(projectId, path, content, reason, overwrite?, todo?, revertOnSyntaxError?)
pf_remove_file(projectId, path?|paths?, reason)
pf_move_file(projectId, from, to, reason)
pf_move_code(projectId, from, reason, to?, lines?|start/end?|target?|symbol?, expect?, range?, pick?, line?, after?|before?, indent?, todo?, revertOnSyntaxError?)
pf_copy_code(projectId, from, reason, to?, lines?|start/end?|target?|symbol?, expect?, range?, pick?, line?, after?|before?, indent?, todo?, revertOnSyntaxError?)
```

- 新建文件自动建立父目录并默认开启语法审查（`revertOnSyntaxError=true`）；同名文件需显式传 `overwrite=true` 先存快照再覆盖（零写入失败自动签发 `cap_d_*` 草稿胶囊供按回执续接）。删除先存快照再移入回收站；移动兼作重命名，目标存在则拒绝。
- 代码块源 `from=文件:M-N` 或 `文件#符号`，也可配合单独定位字段；`to` 省略为同文件，不存在则新建。
- 目标位置使用 `after=N|end`、`before=N` 或符号锚；符号默认带前置注释，`range=body` 除外。
- `indent=auto|keep|N|+N|-N`。同文件移动无需计算偏移；跨文件变更记入同一批次。`pf_copy_code` 是代码块复制，不是整文件复制。

## 历史、回退与记录清理

```text
pf_search_history(projectId?, file?, keyword?, content?, byMaid?, todo?, op?, batch?, since?, until?, limit?)
pf_get_node_diff(projectId, node?|batch?, maxLines?)
pf_rollback(projectId, batch?|toNode?, path?, dryRun?, force?, reason?)
pf_delete_projects(projectIds)
pf_restore_projects(projectIds)
pf_purge_projects(projectIds, confirm)
```

- 历史 `op=create|edit|delete|move|rollback|external`；操作者筛选用 `byMaid`，默认署名仍由桥配置注入。
- Diff 选择 `node` 或 `batch`。回退选择 `batch` 或 `toNode`；`batch=last` 撤销最近批次，`toNode` 配合 `path` 恢复单文件。回退本身产生新批次。
- 回退先用 `dryRun=true` 预演；冲突默认拒绝，只有确认应覆盖才用 `force=true`，覆盖前仍存快照。
- `projectIds` 使用逗号或换行分隔。删除 / 恢复仅改变数据库记录，不改磁盘文件。
- `pf_purge_projects` 默认不暴露也不允许调用；仅在配置显式启用后可用，且必须 `confirm=true`。它只处理已软删工程，永久清除记录及快照，不删除磁盘文件。先取得用户明确授权，不用其他操作绕过禁用。

## 可选函数试跑

```text
pf_eval_symbol(projectId, path, args?, kwargs?, setup?, timeoutMs?, symbol?, pick?, line?, package?, features?, target?, testPick?)
```

- 默认不暴露也不允许调用；仅配置显式启用后可用。只适用于可信、可写工程，不是安全沙箱：模块加载、准备和执行都可能写盘、联网或产生其他副作用。
- `path=文件#符号`，`pick` / `line` 用于 AST 消歧。JS/CJS/ESM 调用真实可访问导出函数 / 对象方法并保留 `this`；Python 按包导入，`kwargs` 为 JSON 对象字符串（如 `'{"limit": 10}'`）。
- `args` 为标量数组或 JSON 数组字符串（含嵌套对象/数组时传 JSON 字符串），默认 `[]`；`setup` 是对应语言的异步准备函数体，返回参数数组，与 `args` 互斥。
- Rust 仅运行已有标准 `#[test]`，可用 `package` / `features` 限定构建、`target` / `testPick` 消歧；不支持 Rust `setup` 或临时 harness。零命中或 ignored 不算通过。
- Lean 4 基于常驻热态 ScratchPool 零写盘执行三模态：无参默认核验 Elaborated 类型与 `#print axioms` 三公理健全性；`args` 传候选策略字符串数组（如 `["grind", "omega", "linarith"]`，配可选 `line`）在符号孔位并发试跑并返回闭合目标的 `winningTactic`；`setup` 传 `#eval ...` 表达式即时求值。
- `timeoutMs` 可选，省略时默认运行至自然完成（30 分钟安全上限兜底）。工程根 `.projectforge-eval.json` 可指定 node / python / cargo / leanPython / elanHome；Python 按配置 → `.venv` → PATH 选择，失败不换环境。
- `returned` 仅表示函数或 `#eval` 返回，`passed` 才表示实际测试或 Lean 健全性/策略试跑通过；查看阶段错误、typed-v1 值、源码 hash 与有界日志。TS 裸文件、局部闭包或需实例化场景交由 `pf_bash` 或终端构建测试验证。

## 可选 Bash

```text
pf_bash(projectId, script, workdir?, timeoutMs?, maxBytes?, observe?, probe?, query?, experiment?, full?)
```

- 仅在宿主与桥配置显式启用后可用，且面向可写工程，专司构建、测试和诊断。
- 工程根 node --test，显式列 1..16 个不同的 .js/.cjs/.mjs 测试文件，禁管道、通配与链接。observe=lib.js#fn（目标 .js/.cjs，建议 Node 24）；核验 CJS 直接调用，最多 128 处/64 文件。调用点命中、引用身份、函数入口及同步结局分开看；插桩可能影响栈与时序，缺证不等于零，触达不等于断言有效。 看 structuredContent.observation。
- probe：须 observe。同步 JS 函数文本，收有界副本，只回非敏感短标签，如 ({phase,argc})=>phase+":"+argc。留意 partial、跳过与探针错误。
- 值选点：同一 node --test 契约，observe 改传 JSON 文本 {target,version,points:[[start,end]],window?:{before,after,keys,limit}}。从 q.unit(target,{readSites:true}) 取 version 和 1..16 个函数内 JS/CJS/MJS 值节点的原始 UTF-8 区间，危险位置拒绝。sites.count/truthy 只计正常产值；零不能区分短路/抛错。probe 可用 ({id,result})=>({key:id,label:!!result,trigger:h=>h.at(-1)?.label===false})。h 为同 worker 同类型键历史，键与标签只用非敏感短标量；每 worker 最多 1024 次副本，窗口默认 8/2/16/2，上限 32/16/64/4；核 traces 与 incomplete。
- experiment：仅授权 script=#pf-experiment，禁混 observe/probe 或提交参数。JS 查询体用 q.stageEdit 暂存原 AST 节点，return {entry,files?:[{path,sha256}],args?:string[]}；入口须在候选或显式列出的依赖中。最多 32 文件、单件 2MiB、共 8MiB。预检后在独立副本直启 Node(.js/.cjs/.mjs)、隔离 Python(.py) 或单文件 rustc(.rs,2021)，不提交，不是 OS 沙箱。程序用 fd3（Rust 写 PF_RESULT_PATH 文件）交一个 UTF-8 JSON {complete:boolean,rows:[]} ≤64KiB、≤1024 行。分查 obs.phase/execution/copyAfter/measurement；reported 仅自报，partial/missing/invalid/limit 不代表零。实验 sites 为原变换位置，不是覆盖率。
- query：须 observe 或 experiment。选点和实验可 await q.read(obs.sites[0]) 回查原位置，复制对象和测量行不获此权。同轮只读 JS 函数体，可用冻结 obs 和 q，不可暂存；如 return obs.status。analysis 与测试退出、观测状态分开判断。
- 文本默认折叠可核对的 node --test 通过明细，full=true 不折叠本次采集内容，仍受 maxBytes 限制。脚本以非交互方式在真实工作区环境运行；`workdir` 省略时为工程根（写盘不生成 Forge 回滚快照）。运行 `node --test`、`pytest`、`cargo test`、`lake build` / `lake env lean` 时自动附带 `[PASS]/[FAIL]/[FAKE_GREEN]` 真值回执（自动甄别 0 用例、全跳过或含 `sorry` 的假绿）及活体二进制漂移提示。
- 分别核验 `stdout`、`stderr`、退出码、超时和截断；遇非零退出或超时前先检查工程状态再决定是否重跑。
## 可选话题协作（TopicSponsor / TopicMemo）

```text
ts_register_virtual_topic(actor)
ts_list_virtual_topics()
ts_read_inbox(topic_id)
ts_ack_inbox(topic_id, message_id)
ts_unregister_virtual_topic(topic_id)
ts_list_agents()
ts_list_groups()
ts_list_recent_topics(query, targetType?)
ts_check_new_topics(maid, days?)
ts_check_unread_messages(maid)
ts_check_topic_ownership(topicId, callerName, maid?)
ts_create_topic(maid, topicName, initialMessage)
ts_create_flowlock_topic(maid, topicName, initialMessage, flowlockHeartbeat?, flowlockPrompt?)
ts_reply_to_topic(message, senderId?|senderName?, topicId, sourceTopicId?, riverTopicId?, riverLast?, contextItems?)
ts_reply_to_topic(message, senderId?|senderName?, mode="new_topic", sourceTopicId, targetAgent, topicName?, flowlock?, riverLast?, contextItems?)
tm_list_topics(maid, query?, unreadOnly?, limit?, offset?)
tm_outline_topic(topicId, maid?, startSeq?, endSeq?, limit?)
tm_search_topic(topicId, query, maid?, isRegex?, caseSensitive?, includeTools?, maxResults?)
tm_get_topic_content(topicId, maid?, tail?, startSeq?, endSeq?, maxCharsPerTurn?, includeTools?)
```

- 默认不暴露也不允许调用；仅在桥本地配置 `enableTopic=true` 时可用（本机同仓部署下 `tm_*` 支持只读直连本地 `AppData`，`ts_*` 写入及远程查询需 VCPToolBox 与 VChat 客户端在线）。
- 渐进阅读流程：先用 `ts_list_agents` / `ts_list_groups` 确认注册名称与 ID，再用 `ts_list_recent_topics` 或 `tm_list_topics`（支持 `query`、`unreadOnly`、`limit`/`offset` 分页）定位真实 `topicId`；面对长话题优先以 `tm_outline_topic` 查看楼层序号 `#seq` 与首行摘要、用 `tm_search_topic` 检索目标楼层，再调用 `tm_get_topic_content` 按 `tail` 或 `startSeq`–`endSeq` 有界切片读取（超长话题未指定区间时默认自动截取尾部窗口并保留代码块缩进与泛型尖括号）。
- `ts_reply_to_topic` 必须提供注册 Agent 的 `senderId` 或 `senderName`：回复已有话题传目的 `topicId` 并省略 `mode`；派工新建任务话题传 `mode="new_topic"`、`sourceTopicId` 与 `targetAgent`（可选 `flowlock=true`），不传目的 `topicId`；独立创建自主接力话题用 `ts_create_flowlock_topic`。
- 结构化上下文传递：可通过可选 `riverLast`（配合 `sourceTopicId` 或 `riverTopicId` 自动抽取本地源话题最近 N 轮干净对话）及 `contextItems`（`[{ kind?, name?, content }]` 携带代码切片、日志或诊断摘要），由桥自动编码为前端原生折叠卡片 `[VCP_TOPIC_RIVER_V2]`。

## 长期施工与交付

1. 先读再改，优先局部 diff 和清晰函数；重构仍需保持完整、可编译的实现，不引入无关改动。
2. 用具体依赖、运行条件和验证结果替代空泛提醒。并发、异步、系统调用与状态机需考虑超时、边界和类型安全。
3. 中大型任务可在工程内维护施工图和进度，文档读写也主用 `pf_*` 以保留历史；续接话题或上下文压缩后先读工程状态、进度与实际图纸。
4. 完成后检查 diff，运行适当构建 / 测试，再更新待办并提交报告；未运行、超时或失败的验证如实说明，不把静态检查或函数成功返回说成测试通过。
