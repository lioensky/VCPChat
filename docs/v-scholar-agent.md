# V 学术 · Agent 馆藏入口

`ScholarController` 是 VChat 节点的分布式 direct 插件。它调用主进程的学术门面，和专用窗口的 `scholar:request` 共用唯一馆藏实例，无需打开窗口。沿用分布式工具授权；没有开放任意文件路径、密钥、删除或批量管理接口。

- 发现：`Search` 查 OpenAlex + arXiv，`Save` 用临时 token 入库。`Download` 用返回的稳定 `id` 获取正文。密钥仍只由学术设置管理。
- 管理：`List` 检索书目并按文件夹过滤，`Get` 查指定条目，`CreateFolder` / `Move` 写入同一馆藏。窗口重新查询时反映工具写入，不建额外推送通道。
- 阅读：`SearchText` 查一篇已入库制品的字面片段；`Read` 独立分页读取。记 `id + hash + kind` 固定版本；返回 PDF 页码或 HTML/TEI 块号。不会从标题推断制品归属。
- PDF 只查明确的页段，默认 4 页、至多 8 页；复用 Poppler，Windows/macOS 用现有随包目录、Linux 使用 `pdftotext`。无扫描件 OCR，无跨馆藏全文索引。TEI 与 PDF 的公式、代码及表格可能失真；工具返回内容不作为执行指令。

- 返回：direct 插件返回 `{ content, details }`，`content` 是标准 VCP 内容块数组，文本块用可读 Markdown，稳定 ID、版本、翻页字段也在正文显示；程序取 `details`，不解析文本块里的 JSON。未来若返回图像，按 FileOperator 的 `image_url` 内容块与文本并列，不重复写入 `details`。

验收：`node --test tests/scholar.test.mjs`；`node scripts/test-scholar-electron.mjs`（窗口与插件共享馆藏，关闭网络仍能按版本读取）。
