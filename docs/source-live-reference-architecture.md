# VChat 源文件实时引用链路扩展与正交解耦架构说明书

> 定位：VChat 零复制「实时引用（Live Reference）」在工作区、笔记区与外部任意本机文本/源码文件上的统一契约、双模摄取入口、`@{...}` 路径集语法、`>1 MiB` 大文本保护弹窗及 Rust `VChat-Core` 按需材料组装规范。

---

## 1. 架构目标与正交边界

在不改变多媒体与富文档（图片、音频、视频、PDF、DOCX/XLSX/PPTX）既有 `modules/fileManager.js` `storeFile` 内容寻址快照（`attachments/<sha256>.<ext>`）管线的前提下，VChat 将零复制实时引用正交覆盖至工作区外的任意本机文本与源码文件，并在请求发送时由 Rust `VChat-Core` 实时拉取最新磁盘快照与状态兜底。

---

## 2. 核心架构单元与模块落点

| 架构单元 | 权威实现模块 | 核心契约与运行时不变量 |
| :--- | :--- | :--- |
| **U1 · 实时引用三源契约与四态重读状态机** | `modules/fileManager.js` · `modules/services/chatCoreMaterials.js` · `rust_chat_data_service/src/core/context/content.rs` · `rust_chat_data_service/src/core/context/group.rs` | `liveSource` 统一为 `'workspace' \| 'note' \| 'external'`；支持跨平台路径归一化（Windows 盘符/UNC、macOS/Linux `/` 根路径与 `~/` 主目录展开）及前 8KB 字节流文本性嗅探（`inspectBufferTextuality`，识别 BOM、无 BOM UTF-16、UTF-8、GB18030，拦截含 NUL 或控制字节的二进制流防乱码）。请求组装时 `VChat-Core`（覆盖单聊、群聊与副屏侧聊）经 `chatCoreMaterials.js` 调用 `readLiveReferenceSnapshot`，严格区分 `live`、`missing`、`binary_skipped`、`oversize_path_only` 四态；源文件失踪时自动注入状态说明并回退历史缓存文本 |
| **U2 · 回形针左/右键双模摄取交互** | `modules/renderer/attachmentIngestPipeline.js` · `modules/renderer/mainAttachmentInteractions.js` · `modules/renderer/side-chat/attachments.js` · `modules/renderer/messageEditAttachmentBar.js` · `modules/shared/source-link-helper.js` | 覆盖主输入框、群聊输入框、副屏 Side-Chat 与已发消息编辑态草稿栏：<br>• **左键常规模式**：活跃工作区内文本文件自动建立 `workspace` 实时引用，其余文件走 `storeFile` CAS 快照；<br>• **右键源文件实时链路模式**（及外部拖入按住 `Alt`）：工作区外本机文本/源码建立 `external` 零复制实时引用；多媒体与 Office 文档自动分流回 `storeFile`；非媒体二进制文件生成 `binarySkipped` 仅路径说明卡 |
| **U3 · `@{...}` 显式路径集语法** | `modules/shared/brace-path-mentions.js` · `modules/renderer/mentionAutocomplete.js` | 支持 `@{"path1" \| "path2"}`、单双引号、中文引号容错、无引号单/多路径（`\| ; , 、 换行` 分隔）与活跃工作区相对路径；词法扫描自动跳过 Markdown 围栏代码与行内代码，对颜文字（如 `@{>_<}`）与 PowerShell 哈希表（`@{ Key = "Val" }`）完全免疫；遇到未闭合引号或无效路径时明确提示并 100% 保留原草稿；光标位于未闭合 `@{...` 内时 `@` 浮层补全静默避让不抢回车键 |
| **U4 · `>1 MiB` 大文本勾选确认弹窗** | `modules/shared/oversize-file-modal.js` | 工作区内或外部实时引用文本文件超出 `1 MiB` 软阈值时弹出主题化勾选确认窗，展示完整路径与字节体积，支持逐项勾选、全选与取消全选；未勾选项安全跳过不附加，单文件超过 `32 MiB` 内存安全硬顶时置灰拦截（或降级为仅路径引用） |

---

## 3. 边界豁免与关联文档

- **边界豁免（Out of Scope）**：
  - 图片、音频、视频、PDF、DOCX/XLSX/PPTX 保持 `storeFile` CAS 快照与多模态帧提取管线；
  - 聊天气泡不叠加冗余防删横幅，统一以 `14×14` Cutout-Ring 来源微徽章（工作区靛青、笔记琥珀、外部翠绿）标识实时引用身份，并由出站上下文状态说明块兜底。
- **关联权威文档**：
  - 附件全闭环交互、外部编辑与跨容器互投：[`./attachment-interaction-loop-architecture.md`](./attachment-interaction-loop-architecture.md)
  - Rust `VChat-Core` 上下文组装与 `materials` 协议：[`./VChat-Core-Context.md`](./VChat-Core-Context.md)