# VChat 共享文档正文渲染与严格动画岛架构

> 定位：主聊天之外的完整文档表面（阅读模式 Text Viewer、笔记预览 Notes、VCPForum 论坛展开态与 HumanToolBox V2 结果表面）共享正文渲染管线及沙箱化静态动画岛的权威契约。

---

## 1. 共享正文表面与宿主职责边界

`modules/renderer/documentContentSurface.js`（`createDocumentContentSurface`）提供零会话状态、零 Preload 依赖、零流式调度耦合的完整文档正文渲染宿主：

- **只共享确定性正文编译与增益生命周期**：内部组合 `modules/renderer/contentProcessor.js`、`modules/renderer/renderTemplateCompiler.js`、`modules/renderer/markdownPolicy.js`、`modules/renderer/hostedToolCallRendering.js`、`modules/renderer/mathRenderer.js`（KaTeX）以及 `modules/renderer/peleRepair.js`（协同 `modules/renderer/peleDiagramRenderer.js` / `modules/renderer/peleDiagramViewer.js` 图表增强）；聊天消息身份、`history.json` 持久化、流式尾帧调度与虚拟视口投影仍完全归属聊天渲染宿主（`modules/messageRenderer.js`）。
- **原生工具分段只读投影**：输入为原始 Markdown 文本与可选的有序 `assistantSegments`；原生 Function Calling 分段经 `renderHostedAssistantSegments` 仅作只读卡片投影，不重放工具执行、不伪造文本协议块，亦不将大载荷塞入窗口 URL；无结构历史消息继续按标准 Markdown 编译。
- **URI 安全策略与代际隔离**：`SAFE_DOCUMENT_URI_REGEXP` 结合 DOMPurify 安全放行本地文档与笔记必需的 `file://` 资源及 `img[src^="data:image/"]`，同时硬性阻断 `javascript:` 与向 `<a>` 注入的危险 `data:` / `blob:` 链接；宿主切换正文或销毁时旧渲染代际无法篡改新挂载根节点。

### 当前接入宿主矩阵

| 宿主表面 | 入口模块 | 策略配置特征 |
| :--- | :--- | :--- |
| 阅读模式（Text Viewer） | `modules/text-viewer.js` | 支持聊天终稿对照、楼层导航、`assistantSegments` 投影与可选严格动画岛（`animationIslands: true`） |
| 笔记实时预览（Notes） | `Notemodules/notes.js` | 保留独立编辑器、自动保存与版心滚动；预览区显式启用受控沙箱动画岛，不授予宿主页面脚本执行权限 |
| 论坛帖子展开态（VCPForum） | `Forummodules/forum.js` | 主帖与回复复用静态正文编译、公式、图表与代码高亮；保留论坛全局楼号、作者与源文编辑，主帖动画需显式交互意图才启动，回复严禁启动脚本 |
| HumanToolBox V2 结果表面 | `VCPHumanToolBox/renderer_modules/result-surface.js` | 复用 `createDocumentContentSurface` 渲染富文本回执并配合 `modules/renderer/toolPayloadViewerCore.js` 穿透 `tcr-*` 原始账本 |

---

## 2. 严格闭合 DIV 动画岛（Static Animation Islands）

完整文档宿主通过 `animationIslands: true` 显式启用严格闭合的 `<div>` 动画岛管线，核心由以下模块协同实现：

| 模块路径 | 职责边界 |
| :--- | :--- |
| `modules/renderer/strictAnimationIsland.js` | 基于 `modules/renderer/vcpDocumentScanner.js` 与 `modules/renderer/divIslandTagLiteral.js` 执行严格标签闭合资格扫描（`collectStrictAnimationIslands`，白名单容器与 SVG/Canvas 元素、单岛 `256 KiB` 与深度 `128` 上限），拒绝未闭合、表格/表单越界或畸形嵌套片段 |
| `modules/renderer/documentAnimationIslands.js` | `protectDocumentAnimationIslands` 在 Markdown 编译前将合法动画岛替换为一次性随机 UUID 占位节点（`data-vcp-document-island`），终稿消毒后仅宿主登记过的 UUID 占位符可由 `mountDocumentAnimationIsland` 挂载；纯样式岛经 `scopeCss` 作用域隔离，含脚本岛装入隔离 `<iframe>` |
| `modules/renderer/messageAnimationIslands.js` · `modules/renderer/animationMountController.js` | 聊天消息流侧同源严格闭合判定与可见性驱动动画挂载/回收控制器 |

### 沙箱隔离与主题同步不变量

1. **无同源权限透明沙箱**：文档脚本动画仅在无 `allow-same-origin`、无 Preload、默认 CSP 阻断外部网络请求的透明 `<iframe>` 内运行；向脚本暴露的 `container` 包裹岛根元素，与聊天消息内脚本的 `container.querySelector(...)` 约定完全一致。
2. **离线打包动画库映射**：已识别的常见 CDN（如 jsDelivr Anime.js 等）动画库声明直接映射至随应用本地打包的固定版本脚本，零外部 CDN 网络请求。
3. **主题变量透传与确定性回收**：挂载时将宿主计算后的主题 CSS 变量（`--primary-text`、`--primary-bg`、`color-scheme` 及深浅色契约类）注入沙箱文档；切换文档、翻帖、编辑刷新或调用 `surface.dispose()` 时立即撤销 `<iframe>` 与高度同步监听器。
