# VChat 源文件实时引用链路扩展与正交解耦工程说明书

## 1. 摘要
本工程（ProjectForge `p72nu`）在不改动多媒体与富文档（图片、音视频、PDF、Office）既有 `storeFile` 内容寻址快照管线的前提下，将 VChat 已有的零复制「实时引用（Live Reference）」能力正交扩展至工作区外的任意本机文本/源码文件，并统一打通跨平台路径语法、双模回形针交互、超限大文本勾选确认弹窗以及源文件失踪/二进制拦截上下文兜底。

## 2. 核心目标与边界豁免（Out of Scope）
### 本期交付四单元
- **单元 U1 · 底层实时引用三态契约与兜底状态机（`modules/fileManager.js` + 四端上下文管线）**：
  - `liveSource` 扩展为 `'workspace' | 'note' | 'external'`；
  - 跨平台路径归一化（兼容 Windows 盘符/UNC、macOS/Linux POSIX `/` 根路径、`~/` 主目录展开）；
  - 前 8KB 字节流文本/二进制嗅探（识别 BOM、无 BOM UTF-16、UTF-8、GB18030，拦截含 NUL 或控制字符的二进制文件防乱码）；
  - 结构化重读快照 `readLiveReferenceSnapshot`（区分 `live`、`missing`、`binary_skipped`、`oversize_path_only`），源文件失踪时自动附带状态说明并回退历史快照。
- **单元 U2 · 回形针左/右键双模交互（主输入框 + 副屏 Side-Chat）**：
  - 左键点击：保持常规模式（工作区内文本自动实时引用，其余走 `attachments/<sha256>` 快照）；
  - 右键点击：开启「源文件实时链路」模式（工作区外文本/源码建立 `external` 零复制实时引用；多媒体自动分流回 `storeFile`；非媒体二进制生成仅路径拦截说明）。
- **单元 U3 · `@{...}` 显式路径集语法（`modules/shared/brace-path-mentions.js`）**：
  - 支持 `@{"path1" | "path2"}`、单双引号、中文引号容错、无引号单/多路径（`| ; , 、 换行` 分隔）及活跃工作区相对路径；
  - 自动跳过 Markdown 围栏代码与行内代码；对颜文字（如 `@{>_<}`）与 PowerShell 哈希表（`@{ Key = "Val" }`）完全免疫；对未闭合引号给出明确提示并保留草稿；
  - 光标位于未闭合 `@{...` 内时，`@` 联想弹窗静默避让不抢占回车键。
- **单元 U4 · `>1MB` 大文本勾选确认弹窗（`modules/shared/oversize-file-modal.js`）**：
  - 工作区内与外部源文件的文本文件超出 `1 MiB` 阈值时统一弹出主题勾选确认窗，展示完整路径与体积，支持逐项勾选、全选、取消全选；
  - 未勾选文件直接跳过不附加；单文件超过 `32 MiB` 内存安全硬顶时置灰保护。

### 边界豁免（Out of Scope）
- 图片、音频、视频、PDF、DOCX/XLSX/PPTX 维持既有 `storeFile` 快照链路不变；
- 施工图源码树侧栏一键发送到聊天作为后续独立正交工程推进；
- 聊天气泡不额外叠加防误删警告标签，统一由上下文状态说明兜底。