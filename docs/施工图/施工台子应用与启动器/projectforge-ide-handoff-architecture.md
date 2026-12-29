# VChat 施工台与代码视窗 IDE 级一键发送与选区引用架构施工图

## 1. 工程锚点与目标
本工程（ProjectForge `poyvl`）承接已验收归档的 `p72nu`（外部源文件实时引用四单元正交扩展），为 VCPChat 的双生代码视窗——**工程施工台（`ProjectForgemodules/projectforge.html`）**与**主窗口侧栏代码查看器/Git 页（`codeViewerSideProvider.js`、`git-view.js`）**——补齐向现代 AI IDE（Cursor / Zed）看齐的多粒度逆向投递闭环：
- **L1 · 整文件零复制实时引用**：文件树悬停/右键、编辑器无选区发送、Git 变更单选/多选批量附加，直接复用 `p72nu` 的 `resolveSourceLinks` 挂入实时引用胶囊；
- **L2 · 精确行区间选区引用**：CodeMirror 或侧栏分块 DOM 划选代码后，带工作区别名、相对路径、`#L起-L止` 与动态反引号升阶围栏送入输入框；
- **L3 · 语法问题一键问诊**：施工台底部 `#source-problems` 诊断条目支持一键打包错误行列号 + 前后 6 行上下文送入对话；
- **双目标路由**：默认直达主聊天输入框（单聊/群聊通用），右键菜单可选投递至当前活跃的右侧辅助对话（Side-Chat）。

## 2. 核心不变量与十大边界防护
1. **防原生 WebContentsView 遮挡死锁**：主进程 `source:send-to-chat` 对 `file-live-ref` 执行前置 `fs.lstat` 体积预检，超出 `WORKSPACE_LIVE_MAX_BYTES (1 MiB)` 时直接返回 `needs_oversize_confirm` 在发起窗本地弹窗确认，避免底下的 `main.html` 弹窗被原生视图覆盖挂死；
2. **安全沙箱不可绕过**：子窗口永远只传 `workspaceId + relPath`，主进程经 `sidePaneIpcPolicy` + `sourceService.resolveWorkspacePath`（realpath 与 `.git` 防护）还原绝对路径；
3. **脏缓冲区一致性**：施工台整文件发送前检测 `isDirty()` 提供「保存并发送 / 发送磁盘当前版 / 取消」；选区发送显式标注 `(编辑器未保存草稿)`；
4. **动态反引号围栏升阶**：`escalateCodeFence` 扫描选区内最长连续反引号 \(k\)，外层采用 \(\max(3, k + 1)\) 个反引号杜绝 Markdown 自指逃逸；
5. **侧栏分块 DOM 零行号污染**：在 `code-viewer/editor.js` 的 200 行分块容器挂载 `data-start-line / data-end-line`，从选区 `Range` 精确推算 1-based 行号并直接切片内存原文 `store.currentCode`；
6. **幂等去重与超大选区保护**：主/副屏附加队列按规范化物理路径幂等去重；单次选区超过 400 行或 24,000 字符时引导转为零复制整文件引用 + 行号锚点。