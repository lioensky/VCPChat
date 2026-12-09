# V 学术 · Agent 馆藏入口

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
