# V 学术 · 单篇目录与存储契约

V 学术采用**单篇自包含目录 + 清单扫描重建**的本地文件系统存储模型。馆藏根目录位于 `<AppData>/Scholar/`，每篇论文拥有独立子目录 `papers/<paper-id>/` 并以 `paper.json` 为唯一权威清单，不依赖全局中心数据库即可跨设备整篇复制、备份或在系统文件管理器中直接检视原件。关联工作台总览与 Agent 接口见 [`./v-scholar-v1.md`](./v-scholar-v1.md) 与 [`./v-scholar-agent.md`](./v-scholar-agent.md)。

---

## 目录拓扑全景

```text
<AppData>/Scholar/
├── categories.json                  # 库级分类字典（[{ id, name }]，保留空分类与稳定整数 ID）
├── openalex.json                    # safeStorage 加密的 OpenAlex API Key（可选，不随论文导出）
├── mineru.json                      # safeStorage 加密的 MinerU v4 Token（可选，优先于环境变量）
├── translation.json                 # 默认翻译质量档位（{ "quality": "fast" | "balanced" | "quality" }）
├── tasks-v1.json                    # 订阅雷达规则、候选池与自动化任务状态持久化
├── withdrawals/                     # 两阶段安全删除出库暂存区与后端索引归档重试凭据
└── papers/
    └── <paper-id>/                  # 36 位小写 UUID 单篇独立目录
        ├── paper.json               # 单篇权威清单（schemaVersion: 1）
        ├── sources/
        │   └── <edition>/<kind>-<hash20>/<filename>        # 不可变原始制品（PDF / HTML / TEI / TeX）
        ├── readings/
        │   ├── <edition>/                                  # HTML / TEI 离线结构化块与 Markdown 投影
        │   └── <readingId>/                                # MinerU v4 / Pandoc / 校对生成的独立阅读稿
        │       ├── reading.md                              # 相对路径引用本地图像的 Markdown 正文
        │       ├── blocks.json                             # 带稳定 blockId（b1, b2...）与溯源元数据的块数组
        │       ├── provenance.json                         # 解析器版本、sourceHash、模型与创建时间溯源
        │       ├── assets/<sha256>.<png|jpg|gif|webp>      # 本地化后的论文插图资产
        │       └── raw/... | translated-<lang>.tex         # 原始 MinerU ZIP/JSON 或 Pandoc AST / TeX 派生源码
        ├── jobs/
        │   └── mineru-<hash>.json                          # 解析途中的 MinerU batchId 断点续取记录
        └── review/
            ├── review.sqlite                               # 按 (hash, kind, seq) 索引的单篇批注、审阅与评论库
            └── translations/
                └── <readingId | kind-hash>/<lang>/<blockId>-<textSha256>.json  # 内容寻址逐块译文与人工修订缓存
```

---

## 核心存储不变式

### 1. `paper.json` 权威清单与原子提交

- **清单字段结构**：`paper.json`（`schemaVersion: 1`）完整记录馆藏 `id`、合并后的来源书目数组 `records`、所属分类名 `category`（未分类为 `null`）、本地标签 `localTags`（最多 32 项，单项 ≤ 64 字符）、原始制品列表 `artifacts`（`revision`、`kind`、`hash`、`path`、`originalName`、`size` 及可选 `reading` 投影路径）、独立解析阅读稿 `readings`（`id`、`hash`、`kind`、`parser`、`parentId?`、`markdown`、`blocks`）、段落校对提案列表 `corrections` 以及语义索引路径 `indexNotePath` / `indexPending`。
- **先制品后清单的写序**：所有文件写入均通过同目录随机 UUID `.tmp` 临时文件写入后原子 `rename`（`put` / `atomicJSON`）。原件与全部派生阅读资产落盘完毕后才更新 `paper.json`；不含有效 `paper.json` 的中间目录在启动扫描时自动跳过。
- **路径安全与原件哈希自愈**：`resolveInside` 逐段校验可移植文件名（拦截 Windows 保留设备名、控制字符与非法路径符）并通过 `lstatSync` 拒绝跟随任何符号链接。在线下载原件默认按清洗后的论文标题命名，本地导入保留可移植原文件名；读取原件时核验文件大小与 SHA-256，若用户在同版本目录内手动重命名了 PDF，存储层按唯一 SHA-256 匹配自动找回并回写 `paper.json` 路径，存在歧义或内容被篡改时立即报错保护。
- **可移植馆藏视图**：全局馆藏列表在启动时由 `papers/*/paper.json` 扫描重建；`categories.json` 仅补充维护尚未放入论文的空分类，携单篇目录复制到另一节点即可自动恢复该篇所属分类、原件、阅读稿、讨论与译文。

### 2. 阅读稿（`readings/`）、讨论库（`review.sqlite`）与校对演进

- **不可变版本链**：`sources/` 仅存放不可变原件；每一次解析、TeX 源码翻译或人工接受校对提案，均在 `readings/<readingId>/` 下分配全新 UUID 发布独立阅读稿，不覆盖原件或历史阅读稿。PDF 页码与 HTML/TEI 块号保持原件定位语义；独立阅读稿统一使用 `b1, b2...` 块标识供 `ScholarController` 的 `Read`、`SearchText` 与 `ProposeCorrection` 精确寻址。
- **MinerU v4 本地化闭环**：MinerU 精准解析仅在学术窗口经用户确认后上传指定 PDF，拉取的 ZIP 归档仅信任白名单存储域名，校验包内路径与解压体积预算后保留原始 `result.zip`、`full.md`、`content_list.json` 与 `layout.json`，并将所有外链/相对插图落盘为 `assets/<sha256>.<ext>` 后才写入 `paper.json`；原始 `bbox` 坐标按 `mineru-native-unverified` 原样保留溯源，不在原页强行叠印。
- **校对基线校验**：单段正文校对提案记录提交时的 `readingId`、`blockId` 与原文 `before`；人类裁决接受时，`decideCorrection` 校验该阅读稿仍为对应原件的最新非翻译头版本且段落原文未变，在 Markdown 中唯一定位并转义替换后，复制关联图像资产发布 `parser: "corrected"` 的新阅读稿（附 `parentId` 指向基线稿），过期基线或无法唯一定位的段落拒绝合并。
- **单篇独立讨论库**：`review/review.sqlite` 仅在首次写入讨论时按需建库（只读查询不产生空数据库文件），`discussion` 表以自增 `seq` 为主键并建立 `(hash, kind, seq)` 复合索引，严格按制品版本隔离批注、审阅与评论。

---

## 解析凭据加密与译文缓存契约

- **系统级凭据加密（`openalex.json` / `mineru.json`）**：学术设置通过 Electron `safeStorage`（并拒绝退化为 `basic_text` 明文后端的环境）将 OpenAlex API Key 与 MinerU v4 Token 加密为 Base64 `encryptedKey` 独立存放在 `<AppData>/Scholar/` 根目录（权限 `0o600`），与 `papers/` 物理分离，界面仅回显配置状态来源（`saved` 或 `environment`），绝不回显明文亦不随单篇目录导出。MinerU 优先读取已保存的加密 Token，未保存时以启动环境变量 `MINERU_API_TOKEN` 作为后备。
- **默认翻译档位与内容寻址译文缓存**：`translation.json` 仅记录 `fast` / `balanced` / `quality` 档位偏好，实际模型与请求路由实时读取 V 翻译的 `translatorsetting.json` 与 VCP 服务器连接（经 `modules/utils/translationContract.js` 统一注入 `extraRequirements` 排版与 `KEEP_` 占位符约束）。逐块译文按 `review/translations/<readingId | kind-hash>/<language>/<blockId>-<原文SHA256>.json` 存放：切换翻译质量档位或重译失败均不会破坏已有译文缓存；人工就地校订结果保存在同一缓存条目的 `revision` 字段中，重译刷新的机器译文仍保留人工 `revision` 可对照。

- 新馆藏使用 `Scholar/papers/<paper-id>/`，不读取或迁移旧 `library.sqlite`、`objects/`。不删除旧数据。
- `paper.json` 是单篇的权威清单（`schemaVersion`、稳定 ID、书目、分类、制品）。路径相对论文目录，SHA-256 标识原件内容。用户可用文件管理器找和打开原件。在线下载默认按标题命名，本地导入保留原名。版本目录隔离；归档文件不覆盖。
- 全局馆藏视图由清单扫描重建；全局分类文件仅保留空分类等库级信息，已归类论文自身保存分类名。每篇的讨论在自己的 `review/review.sqlite`。首期不做实时跨进程写入或热同步，复制整篇目录后在目标节点打开馆藏。
- 原件先落盘，派生制品完整写入后才更新清单。无清单的中间目录不是馆藏条目。丢失 PDF 可按同版本目录内唯一内容哈希匹配恢复改名，不猜测、不静默覆盖变更。
- `sources/` 只放原件；`readings/` 放独立的 Markdown、块索引及未来的本地资源和转换溯源。Markdown 图片链接用相对路径。现有 HTML/TEI 投影仍可读。MinerU 精准 v4 用启动环境变量 `MINERU_API_TOKEN`，仅由学术窗口确认上传；保留结果 ZIP、原始 Markdown、内容列表和版面 JSON，图片本地化后才发布。`readingId` 固定 Agent 的 Read/SearchText 版本，块返回页号和块 ID。坐标未通过真实结果样本验证；保留原始坐标，不做原页叠印。PDF 机器译文按阅读版本、语言、块和原文哈希随篇保存；复用 V 翻译平衡模型和 VCP 无工具路由，重译失败保留旧译文。独立 TeX 使用 PATH 中的 Pandoc，仅开放受限的纯正文源码翻译；多文件 TeX 工程尚未接入。独立正文段可由人类或 Agent 提校对，显示前后对照；仅人类裁决，接受发布新阅读稿而不覆盖旧版，过期基线拒绝合并。此流程不等同于多文件作者工作稿 PR。
- 未来解析、翻译、校订不覆盖原件或已有阅读版本。PDF 页码、HTML/TEI 块号保留原语义；新阅读版本使用独立块定位。校对与作者工作稿修订共享提案机制，但不可混淆出处。

验收：不带全局索引复制单篇，重开能读原件和结构化内容，分类、批注仍在；原名 PDF 可直接在文件管理器打开；同名/同版本冲突不覆盖；缺失/歧义不误认。

## 解析凭据与翻译设置

- 学术设置可加密保存、替换、清除 MinerU 精准 v4 Token。已保存的 Token 优先，`MINERU_API_TOKEN` 只作为启动环境后备；已填凭据不会回显或随论文目录导出。
- 「默认翻译质量」只保存快速、均衡、精细的选择，模型由 V 翻译的现有设置解析，不另设 API。选择变化不覆盖任何已有译文。
- V 翻译窗口的自定义提示词和学术的排版约束走同一 `extraRequirements` 契约。PDF 执行逐块翻译；独立 TeX 执行可识别的正文逐段翻译，公式与支持的引用被占位并校验顺序后原样回填。复杂宏或环境不承诺转换，译稿不保证与原稿分页相同。
