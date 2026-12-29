# V 学术（V-Scholar）架构与工作台总览

V 学术（V-Scholar）是 VCPChat 内置的本地优先学术文献工作台（入口：应用抽屉 → **学术**，独立无边框窗口），集成双源文献发现、单篇自包含馆藏、多模态沉浸阅读器、复用 V 翻译管线的逐块/TeX 翻译、右侧 AI 伴读与校对工作台、本地语义索引以及自动化 Agent 任务编队（订阅雷达与多篇对比矩阵）。

相关专题契约文档：
- [`./v-scholar-agent.md`](./v-scholar-agent.md) — `ScholarController` 分布式插件 14 项命令、版本锁定与本地标签契约
- [`./v-scholar-paper-storage.md`](./v-scholar-paper-storage.md) — 单篇目录结构、`paper.json`、`review.sqlite`、MinerU 凭据加密与译文缓存契约
- [`./v-scholar-task-contract.md`](./v-scholar-task-contract.md) — 订阅雷达与对比矩阵的唯一对外 IPC、单轮派工与 `SubmitTaskResult` 交卷契约

---

## 整体拓扑与模块边界

```mermaid
flowchart LR
    UI["学术窗口 Renderer · modules/scholar/index.html + scholar.mjs"]
    Preload["受限桥接 · preloads/scholar.js"]
    IPC["主进程门面 · modules/ipc/scholarHandlers.js"]
    Lib["馆藏与阅读核心 · modules/scholar/library.js + paperStore.js"]
    Parsers["解析与翻译 · mineru.js + pandoc.js + translate.js"]
    Tasks["任务编队 · tasks.js + taskApi.js + taskDispatch.js"]
    Plugin["分布式插件 · ScholarController"]

    UI -->|"scholar:request"| Preload --> IPC
    IPC --> Lib
    IPC --> Tasks
    Lib --> Parsers
    Plugin -->|"direct 协议共享实例"| Lib
    Plugin -->|"SubmitTaskResult"| Tasks
```

- **单实例双入口共享**：专用学术窗口（`sandbox: true, contextIsolation: true`）通过 `preloads/scholar.js` 调用 `scholar:request`；VChat 分布式节点插件 `ScholarController`（`direct` 协议）经 `modules/scholar/agent.js` 挂载同一 `getLibrary()` 与 `tasks.submit` 实例，无需打开学术窗口即可读写馆藏或提交派单成果。
- **四大工作区视图**：顶部导航支持在 **在线检索**（`discover`）、**本地馆藏**（`library`）、**订阅雷达**（`radar`）与 **对比矩阵**（`matrix`）之间切换，配合 `Ctrl/⌘+K` 快捷指令面板完成论文跳转与视图调度。

---

## 核心子系统能力

### 1. 双源文献发现与单篇自包含馆藏

- **并行双源检索（`modules/scholar/sources.js`）**：在线检索并发查询 arXiv 与 OpenAlex（`Promise.allSettled`），单源超时或故障时保留另一源结果并附带非阻断提示；去重合并严格依据稳定标识（来源 ID、DOI、无版本号的基础 arXiv ID），不按标题模糊猜测。在线下载仅访问受信任的官方固定端点。
- **单篇目录与本地导入（`modules/scholar/paperStore.js`）**：馆藏位于 `<AppData>/Scholar/papers/<id>/`，每篇以 `paper.json` 为单一事实来源，离线环境下可独立运行。支持原生多选导入本地 PDF（单次最多 32 篇、单篇上限 80 MiB，按 SHA-256 精确复用已有相同原件），支持在系统文件管理器中直接打开单篇目录。
- **分类、本地标签与语义检索（`modules/scholar/semanticIndex.js`、`withdraw.js`）**：分类文件夹与论文来源主题解耦；本地自定义标签（`localTags`）与来源关键词（`indexTags`）独立存储并支持多维组合过滤。用户确认后可将馆藏书目构建至后端 `DailyNote`（`V学术论文库` 目录）并通过 `LightMemo` 执行馆藏语义检索；删除论文采用 `withdrawals/` 两阶段出库队列，同步归档后端对应索引笔记。

### 2. 多版本沉浸阅读器与精准解析

| 制品 / 阅读稿来源 | 解析管线与模块 | 阅读器呈现特性 |
| --- | --- | --- |
| **arXiv HTML / OpenAlex TEI** | `modules/scholar/sources.js` (`structured`) | 离线清洗为受限结构化块视图（阻断来源脚本），保留表格行列、表头与合并单元格（宽表局部横滚），行内 TeX 公式由本地 KaTeX 渲染；块缓存缺失时可从本地原件离线重建 |
| **原版 PDF 与共享区域视图** | 本地 PDF.js + `modules/services/pdfRegionLayout.mjs` | 受限 IPC 单次加载上限 80 MiB；支持原版画布阅读与按页区域解析视图切换（归一化 CropBox/旋转坐标、双栏阅读顺序恢复、矢量/位图图表区域裁切渲染，低置信度随时退回原页） |
| **MinerU v4 精准 PDF 阅读稿** | `modules/scholar/mineru.js` | 经学术窗口弹窗确认后上传本地 PDF 至 MinerU v4 VLM 接口（支持公式与表格识别，同时最多解析 2 篇），校验受信任存储域名并将插图本地化为 `assets/<sha256>.<ext>` 后发布独立 `readingId`（支持插图 90° 旋转与跳回原版 PDF 对应页） |
| **独立 TeX 阅读稿** | `modules/scholar/pandoc.js` | 调用本机 `PATH` 中的 Pandoc 将无外部依赖的独立 `.tex` 主稿（支持 `.gz` 单文件解压）转换为 AST、Markdown 与有序块索引 |

- **文内查找（`modules/scholar/paperFind.mjs`）**：阅读器内按 `Ctrl/⌘+F` 打开查找栏，`Enter` / `Shift+Enter` 切换命中；结构化视图与阅读稿执行正文高亮定位，原版 PDF 检索当前版本文本层、统计匹配数并跳页（无扫描件 OCR）。切换制品时自动重置查找状态。

### 3. 逐块双语翻译与独立 TeX 源码翻译

- **复用 V 翻译连接与模型（`modules/scholar/translate.js`）**：学术设置提供 **快速（`fast`）**、**均衡（`balanced`）**、**精细（`quality`）** 三档默认翻译质量，通过 `modules/utils/translationContract.js` 解析 V 翻译当前配置的模型与 VCP 连接，支持简体中文（`zh-CN`）、英语（`en`）与日语（`ja`），无需重复配置翻译 API。
- **占位符保护与逐块缓存**：针对阅读稿或 HTML/TEI 结构化正文块（段落、标题、图表说明），`translateBlock` 自动将公式（`$$...$$`、`$...$`、`\(...\)`）、行内代码、URL 与数字文献引用替换为一次性 `KEEP_<uuid>_<n>_END` 占位符，校验模型回传顺序与完整性后原样回填，并按原文 SHA-256 持久化至单篇 `review/translations/` 目录。阅读栏支持 **双语 / 仅译文 / 仅原文** 视图切换、「逐段翻译本稿」批量推进随时启停，以及译文人工就地修订。
- **受限独立 TeX 源码翻译**：经用户弹窗确认后，`translateTexSource` 提取无嵌套环境的独立 LaTeX 正文自然段（最多 30 段），保护行内数学公式与 `\cite` / `\ref` / `\eqref` 引用后逐段送译，通过语法字符与占位符顺序校验后生成独立 `pandoc-translation` 派生阅读稿与 `translated-<lang>.tex` 文件，绝不覆盖原始 TeX。

### 4. 右侧伴读工作台、学术讨论与段落校对

- **三栏阅读工作台（`#studio-pane`）**：阅读模式下右侧挂载可折叠工作台，提供 **批注**（定位段落/页码级 AI 与人工批注）、**大纲**（基于 `requestAnimationFrame` ScrollSpy 实时高亮当前阅读章节）与 **AI 与校对** 三个标签页。
- **Agent 审阅与讨论闭环**：阅读器顶部提供「复制审阅指令」「复制批注指令」与定位 JSON 一键复制，交由 VChat 会话中的任意 Agent 通过 `ScholarController`（`Read` / `SearchText` 锁定版本后调用 `Publish`）发表结构化审阅（`review`）、页/块级批注（`annotation`）与学术评论（`comment`），数据落盘于单篇 `review/review.sqlite` 并在阅读界面展示。
- **单段校对提案与人工裁决**：人类或 Agent（`ProposeCorrection`）可对源语言阅读稿的普通正文段提交前后对照的校对提案（每篇上限 200 条）；仅限人类在学术窗口执行接受（`accept`）或拒绝（`reject`）。接受提案时校验头部基线一致性并发布全新的 `corrected` 阅读稿版本，保留历史阅读稿可追溯。

### 5. 自动化任务编队：订阅雷达与多篇对比矩阵

- **编队配置与持久化（`modules/scholar/tasks.js`）**：学术设置可分别为「订阅雷达 · 候选初筛」与「对比矩阵 · 论文横向比较」绑定独立 Agent（保存于 `<AppData>/Scholar/tasks-v1.json`，未绑定时对应自动任务禁用）。
- **订阅雷达（Subscription Radar）**：按关键词、arXiv 分类与筛选要求维护订阅规则；手动触发 `scanRadar` 抓取最新候选并区分各源扫描状态与零结果；由用户勾选候选批次并经主进程原生对话框二次确认（`startRadarReview`）后，向雷达 Agent 发送本批摘要执行初筛推荐。
- **多篇对比矩阵（Synthesis Matrix）**：将 2～6 篇馆藏论文加入对比篮，按自定义维度选择 **仅摘要（`abstract`）** 或 **全文证据（`full`）** 模式发起横向对比（`startComparison`）；全文模式下 Agent 按单据锁定的 `id + hash + kind` 调用 `ScholarController` 检索原文页码或块号依据。
- **单轮无状态派工与结构化交卷（`modules/scholar/taskDispatch.js`）**：学术任务复用 `singleChatRequestOrchestrator` 组装 Agent 人设与工作区上下文，走 `vcpComplete` 独立非流式请求（不污染日常聊天历史），以 `ScholarController` 的 `SubmitTaskResult(taskId, result)` 结构化回执作为唯一完结判据，并在 5 分钟超时后自动封卷触发 `/v1/interrupt`。详见 [`./v-scholar-task-contract.md`](./v-scholar-task-contract.md)。

- 入口：VChat 应用抽屉 → 学术，独立窗口。无需 VCP 后端。
- 发现：OpenAlex 与 arXiv 并行检索，某源失败时保留另一源；仅凭稳定标识合并，不按标题猜测。首版手动检索，不承诺订阅同步、自动对齐期刊版与预印本。
- 馆藏：`AppData/Scholar/papers/<id>/` 每篇独立，以 `paper.json` 为权威清单；在线下载文件按论文标题命名，本地导入保留可移植原名。分类与来源主题分离，批注与评论随篇保存。馆藏详情可「打开论文文件夹」。旧全局数据库和对象目录不读取、不迁移、不删除。见[单篇目录契约](v-scholar-paper-storage.md)。
- 正文：同版本 arXiv HTML → OpenAlex GROBID TEI → PDF。arXiv TeX 源包可另存，不在桌面编译或解包。HTML/TEI 转为受限的离线正文视图，不执行来源脚本；PDF 有独立的原版阅读入口。
- 下载策略：只走本版支持的固定官方端点，不转发来源记录里的任意 URL；OpenAlex 内容调用按需，不自动扫库。配置和密钥不进入正文或日志。
- 学术设置：OpenAlex API Key、MinerU 精准 v4 Token 支持填写、加密保存与清除，不回显、不随馆藏导出。论文翻译可选快速、均衡、精细，复用 V 翻译当前的模型与连接，不另填 API。
- 首版未接论文翻译与 AI 伴读；现已通过 [ScholarController](v-scholar-agent.md) 接通 Agent 主动发布与本地 PDF 导入。翻译、伴读对话和自动派工仍未接入。首版不写学术日记，馆藏保留真实正文路径，供下一阶段校验后发布。
- 验收：真实双源搜索、同 ID 收藏不重复、分类和文件重启后仍在；断网可打开已下载文件。
- 排版保留 HTML/TEI 表格行列、表头和合并单元格，宽表局部横滚；带 TeX 的 HTML 行内公式由本地 KaTeX 渲染。缺失的结构化块缓存可从本地原件重建，不重新下载。
- 文内查找：读者可用 `Ctrl+F` / `⌘F`（或顶部「文内查找」），Enter / Shift+Enter 切换命中，Esc 关闭。HTML/TEI 高亮并定位；PDF 查当前版本的文本层、统计匹配并跳页，原版画布不做词级高亮，无 OCR。切换制品时清空搜索状态。

## 共享 PDF 区域解析（并行验证，非馆藏闭环前置）

- 保留原 PDF。共享解析层按页产出有序块：可选取文本、图表候选区域、必要时整页图像。使用归一化页内坐标（左上原点，按实际 CropBox 和旋转映射），所有派生资产保留原件版本、页号和位置。块内文字与截图仍可并存；不确定时不删除可选文字。
- 使用 PDF.js 文本项的位置及宽高，按行和列恢复基本阅读顺序。图片绘制、矢量路径边界与 Figure/Table 图注是首批候选信号；图表可能是矢量路径、文本和多张图片的组合，截图应渲染页面区域，不直接导出内嵌位图。结构标记消费留待后续。区域定位不足时保留原页核对，不虚报已识别。
- 复用文坊已有的本地 PDF.js：只解当前页，用同一 viewport 提字、绘制与裁切，避免跨引擎换算。无可靠文本层的扫描页按页保留整页图，OCR 不作为首批依赖。当前通过受限 IPC 一次加载至多 80 MiB PDF，页渲染和区域截图另有像素预算。
- PDF 解析输出是通用数据，不直接产出聊天 Base64 或 Markdown；一期接入学术，原版与区域视图可切换，聊天附件保持原行为。进一步样本覆盖：双栏期刊、位图配图、纯矢量图、跨栏表格、扫描与文本混排、旋转/裁切页。低置信度能退回原页。