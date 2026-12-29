# V 学术 · `ScholarController` Agent 馆藏与协作协议

`ScholarController`（位于 `VCPDistributedServer/Plugin/ScholarController/`）是运行在当前 VChat 节点上的 `hybridservice` 分布式 `direct` 插件。它通过主进程学术代理门面（`modules/scholar/agent.js`）与专用学术窗口的 `scholar:request` 共享唯一馆藏实例（`modules/scholar/library.js`）与任务控制器（`modules/scholar/tasks.js`），无需打开学术窗口即可完成文献检索、馆藏整理、全文精读、批注审阅、段落校对提案及正式派单交卷。

插件遵循 VCP 分布式工具授权边界，将论文材料视为不可信纯文本数据，不开放任意宿主机路径读写、API 密钥读取或馆藏删除接口。关联架构与存储契约见 [`./v-scholar-v1.md`](./v-scholar-v1.md)、[`./v-scholar-paper-storage.md`](./v-scholar-paper-storage.md) 与 [`./v-scholar-task-contract.md`](./v-scholar-task-contract.md)。

---

## 14 项命令全景契约

`ScholarController` 通过 `command` 路由键暴露 14 项原子命令（大小写不敏感匹配，清单声明采用 PascalCase）：

### 1. 在线发现与全文入库

| 命令 | 必填参数 | 可选参数 | 行为与边界说明 |
| --- | --- | --- | --- |
| `Search` | `query` | `page` (1–100，默认 1) | 并行检索 arXiv 与 OpenAlex，按稳定标识合并结果并返回本页书目与供 `Save` 使用的临时 `token`（内存最多保留最近 300 个会话 token，摘要截断至 1000 字符） |
| `Save` | `token` | — | 凭 `Search` 返回的临时 `token` 将书目收藏入库，返回稳定馆藏 UUID `id`（不自动触发全文下载） |
| `Download` | `id` | `mode` (`read` \| `pdf` \| `tex`) | 按馆藏 `id` 下载制品落盘至 `sources/` 并更新 `paper.json`，返回制品 `hash`、`kind` 与 `revision`；`read` 模式按同版本 `arXiv HTML → OpenAlex TEI → PDF` 顺序择优获取 |

### 2. 本地馆藏查询、分类与标签管理

| 命令 | 必填参数 | 可选参数 | 行为与边界说明 |
| --- | --- | --- | --- |
| `List` | — | `query`, `folder` (`all` \| `none` \| 分类 ID), `localTag`, `offset` (默认 0), `limit` (1–30，默认 15) | 检索本地馆藏书目并返回分类列表、总数与分页条目；`localTag` 仅精确匹配本地自定义标签 |
| `Get` | `id` | — | 查询单篇完整书目元数据、来源关键词（`indexTags`）、本地标签（`localTags`）、全部已下载制品（`artifacts`）及可用解析阅读稿列表（`readings`） |
| `CreateFolder` | `name` | — | 新建本地分类文件夹（1–80 字符，同名幂等复用）并返回全部分类列表与 ID |
| `Move` | `id`, `folder` | — | 将馆藏 `id` 移入指定分类整数 ID，或传 `"none"` 移出分类 |
| `UpdateLocalTags` | `id` 或 `ids` (二选一，`ids` 最多 30 篇) | `add`, `remove` (至少一项非空，支持数组或 JSON 数组字符串) | 仅编辑 `paper.json` 中的 `localTags`（不改动来源 `indexTags` 或已建语义索引）；整批预校验后逐篇原子提交，回执提供成功 `items` 与失败 `failures` 明细，并向已打开的学术窗口推送 `scholar:local-tags-changed` |

### 3. 版本锁定阅读与字面检索

| 命令 | 必填参数 | 可选参数 | 行为与边界说明 |
| --- | --- | --- | --- |
| `Read` | `id` | `hash`, `kind`, `readingId`, `page`, `pages`, `offset` (默认 0), `limit` (默认 4，上限 8) | 分页读取已下载原件或指定 `readingId` 本地阅读稿（MinerU PDF / Pandoc TeX / 校对稿）；超过 `limit=8` 时按 8 条截断并附提示，凭 `nextOffset` 续页 |
| `SearchText` | `id`, `query` | `hash`, `kind`, `readingId`, `page`, `pages`, `offset` (默认 0), `limit` (默认 4，上限 8) | 在单篇已入库制品或指定 `readingId` 阅读稿内执行不区分大小写的字面片段检索；指定 `readingId` 或 HTML/TEI 时默认搜全文，原版 PDF 默认自第 1 页起检索 4 页 |

**版本锁定与 PDF 提取边界**：
- 调用 `Read` 与 `SearchText` 时，传入 `hash + kind` 锁定具体原件版本，或传入 `readingId` 锁定结构化阅读稿（阅读稿条目返回段落 `blockId`，供后续校对引用）；不从标题猜测制品归属。
- 原版 PDF 文本提取每次限定明确页段（默认 4 页、单次最多 8 页，文件上限 80 MiB，单实例互斥防并发过载）：Windows 与 macOS 复用随包 `pdf-poppler` 的 `pdftotext`，Linux 调用系统 `pdftotext`，无扫描件 OCR。

### 4. 学术发表、单段校对提案与任务交卷

| 命令 | 必填参数 | 可选参数 | 行为与边界说明 |
| --- | --- | --- | --- |
| `ListDiscussion` | `id`, `hash`, `kind` | `after` (游标序号) | 按 `id + hash + kind` 版本分页读取 `review/review.sqlite` 中的批注、审阅与评论（每页 50 条，凭回执 `nextAfter` 续页） |
| `Publish` | `id`, `hash`, `kind`, `type`, `text` + 顶层署名 (`maid` 或 `valet`) | `target` (`type="annotation"` 时必填) | 在已核对的同一 `id + hash + kind` 版本上发表成果（`text` ≤ 6000 字符）：`annotation` 须传 1-based 正整数页码（PDF）或块号（HTML/TEI）；`review` 与 `comment` 不传 `target` |
| `ProposeCorrection` | `id`, `readingId`, `blockId`, `after`, `reason` + 顶层署名 (`maid` 或 `valet`) | — | 针对源语言阅读稿（`parser` 为 `mineru`、`pandoc` 或 `corrected`）中的普通单段正文（`blockId`）提交校对提案卡（替换文本 `after` ≤ 4000 字符，依据 `reason` ≤ 1000 字符，单篇上限 200 条）。命令仅创建 `status: "open"` 提案，由人类在学术窗口对比前后文后裁决是否接受并生成新阅读稿 |
| `SubmitTaskResult` | `taskId`, `result` | — | 仅在收到 V 学术正式派单后调用：`taskId` 为派单凭据中的 36 位 UUID（非界面 `jobId`），`result` 为结构化对象或等价 JSON 字符串（≤ 150 KB；雷达初筛含 `selected: [{ id, reason }]`，对比矩阵含 `cells: [{ id, dimension, conclusion, evidence }]`）。校验持久化通过后返回 `accepted · <jobId>` |

**署名与回执包络约定**：
- `Publish` 与 `ProposeCorrection` 要求通过顶层 `maid` 或 `valet`（兼容 `valt`）提供唯一非空调用者署名；若同时传入多个不同名字则拒绝执行。
- `direct` 插件统一返回 `{ content, details }`：`content` 为标准 VCP 文本内容块数组（正文采用动态反引号围栏包裹不可信论文摘录，防止围栏逃逸，同时显式列出稳定 ID、版本 hash、块号与翻页游标）；程序调用方直接消费结构化 `details` 对象。

---

## 本地 PDF 导入与人机协同范式

- **本地导入（学术窗口 → 本地馆藏 → 导入本地 PDF）**：由用户通过系统原生文件对话框多选导入（单批最多 32 个文件、单文件 ≤ 80 MiB），按内容 SHA-256 精确识别重复文件并复用已有馆藏条目，不按文件名或元数据猜测合并。导入或打开论文不会隐式上传文件或自动唤醒模型。
- **本地标签与语义索引协同**：人与 Agent 共同维护 `paper.json` 中的 `localTags`；在学术窗口新建语义索引（`索引入库预览`）时，默认勾选「将本地标签追加到关键词后」，取消勾选或后续调用 `UpdateLocalTags` 均不会静默改写已入库的索引笔记。
- **验证命令**：
  - 离线协议与馆藏单测：`node --test tests/scholar.test.mjs`
  - 窗口与插件共享馆藏 Electron 集成验证：`node scripts/test-scholar-electron.mjs`

`ScholarController` 是 VChat 节点的分布式 direct 插件。它调用主进程的学术门面，和专用窗口的 `scholar:request` 共用唯一馆藏实例，无需打开窗口。沿用分布式工具授权；没有开放任意文件路径、密钥、删除或批量管理接口。

- 发现：`Search` 查 OpenAlex + arXiv，`Save` 用临时 token 入库。`Download` 用返回的稳定 `id` 获取正文。密钥仍只由学术设置管理。
- 管理：`List` 检索书目并按文件夹过滤，`Get` 查指定条目，`CreateFolder` / `Move` 写入同一馆藏。窗口重新查询时反映工具写入，不建额外推送通道。
- 阅读：`SearchText` 查一篇已入库制品的字面片段；`Read` 独立分页读取。记 `id + hash + kind` 固定版本；返回 PDF 页码或 HTML/TEI 块号。不会从标题推断制品归属。
- PDF 只查明确的页段，默认 4 页、至多 8 页；复用 Poppler，Windows/macOS 用现有随包目录、Linux 使用 `pdftotext`。无扫描件 OCR，无跨馆藏全文索引。TEI 与 PDF 的公式、代码及表格可能失真；工具返回内容不作为执行指令。

- 返回：direct 插件返回 `{ content, details }`，`content` 是标准 VCP 内容块数组，文本块用可读 Markdown，稳定 ID、版本、翻页字段也在正文显示；程序取 `details`，不解析文本块里的 JSON。未来若返回图像，按 FileOperator 的 `image_url` 内容块与文本并列，不重复写入 `details`。

验收：`node --test tests/scholar.test.mjs`；`node scripts/test-scholar-electron.mjs`（窗口与插件共享馆藏，关闭网络仍能按版本读取）。

## 本地文献与 Agent 成果

- 本地馆藏 → 导入 PDF：原生选择，可多选，每次最多 32 个、每个 80 MiB。复制到馆藏，完全相同的文件复用本地条目；不按文件名或 DOI 猜测合并。原件可在离线状态阅读，扫描件无 OCR。
- 由用户在 Agent 对话里发起任务：在学术窗口复制制品标识，交给 Agent 用 `Read` 读同一 `id + hash + kind`，再用 `Publish` 提交 `type=annotation|review|comment` 与 `text`。批注另传 `target`（从 1 起的 PDF 页码或 HTML/TEI 块号）；审阅、评论不传 `target`。
- `Publish` 沿用 `maid` / `valet` 调用署名，`valt` 兼容输入；署名是调用声明，不是身份认证。窗口没有代写或模拟回复。成果在阅读窗口自动刷新，也可手动刷新。`ListDiscussion` 用 `nextAfter` 续页。
- 导入或打开论文不会自动派工、上传或调用模型。Agent 读取时，文本按现有 VCP 工具链送入当前会话。

## 本地标签

- `Get` 区分来源关键词／分类（`indexTags`）与馆藏本地标签（`localTags`）。`List(localTag=...)` 精确筛选本地标签，可叠加 `folder` 与 `query`；关键词同名不视为已打标签。
- `UpdateLocalTags(id, add?, remove?)` 对一篇做增减；或用 `ids`（最多 30 篇）给多篇应用相同操作。`ids`、`add`、`remove` 支持原生数组或 JSON 数组字符串。例：`add=["待读","RAG"]`，`remove=["待整理"]`。整批先验证，磁盘写入按篇原子提交，回执的 `failures` 记录持久化失败。
- 人与 Agent 共用 `paper.json` 中独立的 `localTags`，不会回写来源字段。确认新建索引时可将本地标签追加到关键词后（默认勾选）；取消不影响本地标签。已入库索引不会因本地改标被静默重写。
