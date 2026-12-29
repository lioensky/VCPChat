# Loom Browser V3 · puoat

莱恩确认方案 C：侧栏更多菜单在「在默认浏览器中打开」之前增加「以独立窗口打开」（移动当前页）；浏览器标题栏分离所有浏览器标签，不动非浏览器标签；独立桌面窗口可回迁，不是 LoomAPP，不用重新加载 URL 冒充迁移。

## 施工顺序与验收门槛
- P0 `node scripts/test-loom-view-transfer.cjs`：Electron 44.9.3，真实隐藏窗口，隔离临时档案。3 个 WebContentsView，单个/批量往返、原窗销毁、逆序移动中第二页故障回滚；验证 ID、草稿、JS 状态、导航次数和回滚顺序。未覆盖线上网页、原生视图遮挡、焦点、输入法、多屏 DPI。现有 webview 不能直接套用这个原语。
- P1 主进程拥有 TabRegistry，以稳定 tabId、宿主和挂载代次绑定。先抽出 modules/ipc/browserHandlers.js 客体策略，保留协议、权限、弹窗、下载和 Shield 管控；每个窗口只接受自身可信顶层宿主 IPC。modules/loom/sideBrowserService.js 的 host、sender、activeId、pending request 需按宿主路由，迁移期间禁止旧宿主释放新挂载。迁移按预检、冻结路由、transferViews、提交归属、发布 UI 顺序，失败恢复；不可把源标签销毁当作移出。不同窗口共享 persist:vcp-side-browser，不合并各 LoomAPP 分区。
- P2 已改 browserSideProvider.js 和 side-pane-browser.css：容器 <480px 顶部地址栏、底部导航和标签抽屉，480 至 759 紧凑。手机宽度阅读独立。下一步先试原生视图与侧栏菜单/全局遮罩/缩放/隐藏的几何同步，未验证前不切换生产客体。独立 BrowserWindow 独立窗口控制、标签栏、地址栏、收藏栏，窄窗同规则。
- P3 本地档案：收藏目录、导入导出、浏览历史、地址联想、最近关闭与惰性恢复（先复核侧栏已存 payload，避免双写）、站点缩放、页内查找、下载、快捷键。过滤敏感回调，不保存凭据；清缓存、站点数据、历史各自独立。
- P4 分享时绑定发起话题，切换后禁止误投；显式关联引用，不复制聊天内容；Agent 操控不隐含历史访问授权。独立入口。
- P5 验收：跨启动登录、独窗往返、未提交表单、外部链接、菜单遮挡、输入法、Agent 路由、资源释放。源码区、运行区分开验收。

专项：`node --test tests/side-browser-address.test.mjs tests/side-browser-service.test.js tests/side-pane-leak.test.mjs tests/side-pane-view-scope-release.test.mjs`。侧栏断点探针加载真实 provider 与单张 CSS，使用模拟 controller，非完整 VChat。

## 2026-12-29 · b4847–b4866 当前源码（取代上文阶段状态）
P0–P3 首版已接通。browserHandlers.js、sidePaneIpcPolicy.js、main.js 通过 browser 域及已登记独窗真实 mainFrame 守卫；browserCore.js 以 tabId + sender + key 绑定原生页，调用 browserTransfer.js。preloads/loomBrowser.js 为独窗专用沙箱；Loommodules/browser.html + browser.js 与侧栏共用 browserSideProvider、browserNative、browserLibrary。无原生桥接时保留 webview 兼容路径。更多菜单首项移单页，分离按钮或菜单移整组，独窗反向；空白标签只有元数据。原生菜单/遮罩打开时隐藏网页而非叠加。新窗监听器 ready 后迁移，transferViews 中途失败可回滚；迁移完成后目标渲染器崩溃不能保证原草稿恢复。
浏览器共用 persist:vcp-side-browser，不改 LoomAPP。userData/loom-browser.sqlite (node:sqlite) 管理按 URL 聚合的历史、单层收藏目录（嵌套导入折叠为路径）、站点缩放、独窗工作区。恢复由空白页或最近关闭发起，仅激活页载入，不恢复网页内部草稿；侧栏沿用原布局。最近关闭、下载列表是会话级。HTML 导入限 8 MiB/2 万链接；收藏栏展示前 100 项。常见敏感 URL 过滤非通用秘密识别。
验证：node scripts/test-loom-view-transfer.cjs；node --test tests/loom-browser-{hosts,profile}.test.js tests/browser-handlers.test.js tests/side-browser-address.test.mjs tests/side-browser-service.test.js tests/side-pane-{leak,view-scope-release,persistence,batch-close,terminal-follow}.test.mjs tests/side-browser-retry-electron.test.js tests/domain-activator.test.js tests/preload-registry.test.js tests/side-pane-ipc-sender.test.js tests/workspace-handlers-sender.test.js（Bash，138 通过）。hosts 用隔离聊天壳、模拟 controller、真实域激活与独窗、HTTP 本地页，书签对话框和下载项模拟。P4 独窗分享/明确话题引用、独立启动入口、运行中 Agent 路由实测；P5 全量 VChat 真机验收含真实下载、登录重启、多 DPI、输入法、隐藏窗口与弹层。未部署、未 Git 提交。
