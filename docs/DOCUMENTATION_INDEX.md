# VCPChat 全景文档总索引

本文档为 VCPChat 桌面端现役源码级说明书体系的统一导航枢纽，按架构领域索引 `docs/` 根目录下的全部现役技术手册、机器可读契约注册表与历史施工图/归档分册。

---

## 1. VChat V3 内核、连接配置、函数桥接与契约基座

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`VChat-Core.md`](./VChat-Core.md) | VChat V3 核心总纲：Node 适配桥 + `rust_vchat_core` N-API 双层内核、单话题串行 / 跨话题并行会话引擎与消息流状态机 |
| [`VChat-Core-Context.md`](./VChat-Core-Context.md) | 对话上下文组装、历史窗口裁剪、系统提示词拼装与多模态载荷规范化管线 |
| [`VChat-Core-Group.md`](./VChat-Core-Group.md) | 多 Agent 群聊调度、发言权轮转、群话题上下文共享与协同生命周期 |
| [`VChat-Core-Others.md`](./VChat-Core-Others.md) | VChat 核心周边机制：话题持久化、元数据索引、辅助状态同步与扩展钩子 |
| [`chat-context-pipeline.md`](./chat-context-pipeline.md) | 渲染层至内核层的聊天上下文预处理、引用展开与发送前管线全链路说明 |
| [`VCP_SERVER_URL.md`](./VCP_SERVER_URL.md) | 后端 `VCP_SERVER_URL` 解析规范、HTTP/WebSocket 端点自动推导与多通道连接管理 |
| [`VCHAT_HOSTED_FUNCTION_CALLING.md`](./VCHAT_HOSTED_FUNCTION_CALLING.md) | 客户端侧托管原生 Function Calling 协议适配、工具 Schema 协商与回执回填链路 |
| [`jev调用文档.md`](./jev调用文档.md) | VCPChat 侧 JEV 服务配置（`jev-service`）、客户端调用封装与语义辅助联动规范 |
| [`./contracts/README.md`](./contracts/README.md) | 聊天内核机器可读契约注册表（`chat-contracts.json`、生成消费者报告与 `check-chat-*` 门禁说明） |
| [`../preloads/README.md`](../preloads/README.md) | 主窗口、侧栏与独立子窗口的 Electron `preload` 安全桥接分层规范 |

---

## 2. 主界面渲染管线、VCPUI 设计系统与全局设置门禁

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`next-ui-current-state.md`](./next-ui-current-state.md) | 主界面现役渲染架构总览：`renderer.js`、`modules/messageRenderer.js` 流式渲染、DOM 生命周期与模块所有权 |
| [`next-ui-lifecycle-architecture.md`](./next-ui-lifecycle-architecture.md) | 视图挂载、话题切换、流式块增量更新与资源销毁的确定性生命周期规范 |
| [`ui-system.md`](./ui-system.md) | VCPUI 组件体系总纲、分层样式架构与 Web Awesome 离线运行时集成 |
| [`appearance-design-system.md`](./appearance-design-system.md) | 外观主题、Aero 视觉设计令牌（Design Tokens）、明暗色板与毛玻璃/壁纸层级规范 |
| [`ui-active-surface-policy.md`](./ui-active-surface-policy.md) | 活跃 UI 表面准入策略与 `scripts/check-design-system-boundary.mjs` 边界门禁规则 |
| [`ui-components-wa-matrix.md`](./ui-components-wa-matrix.md) | Web Awesome（`wa-*`）组件映射矩阵与离线闭包打包校验清单 |
| [`ui-engineering-standard.md`](./ui-engineering-standard.md) | 前端 UI 工程编码准则、无障碍交互、样式作用域与组件复用规范 |
| [`global-settings-section-ownership.md`](./global-settings-section-ownership.md) | 全局设置 10 大核心分区（含 `jev-service`）+ `deskpet` 分区权责归属与 `check-global-settings-section-ownership.mjs` 门禁契约 |
| [`WINDOW_PIN_ARCHITECTURE.md`](./WINDOW_PIN_ARCHITECTURE.md) | 桌面窗口置顶（Always-on-Top）、多窗口层级协调与 IPC 状态同步架构 |
| [`main-chat-operation-sequence-testing.md`](./main-chat-operation-sequence-testing.md) | 主聊天区高频交互操作序列（发送、中止、分支、重生成、话题切换）确定性测试规范 |
| [`verification.md`](./verification.md) | 前端契约门禁、单元回归、打包冒烟与 UI 操作验证命令速查手册 |

---

## 3. 工作区侧栏、附件 CAS 闭环、富内容渲染与白板

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`SIDE_PANE_ARCHITECTURE.md`](./SIDE_PANE_ARCHITECTURE.md) | 工作区右侧分栏（Side Pane）容器生命周期、标签页调度、跨面板通信与 E2E 验证契约 |
| [`attachment-interaction-loop-architecture.md`](./attachment-interaction-loop-architecture.md) | 附件内容寻址存储（CAS）、拖拽/粘贴摄入、预览气泡与跨轮次引用交互闭环 |
| [`source-live-reference-architecture.md`](./source-live-reference-architecture.md) | 源码与文档实时锚点引用（Live Reference）解析、行号定位与点击联动打开机制 |
| [`vcp-rich-content-migration.md`](./vcp-rich-content-migration.md) | 富内容渲染管线（代码块、Mermaid、KaTeX、HTML 沙箱卡片、媒体流）架构与适配规范 |
| [`VCHAT_TOOL_BLOCK_CONTEXT_MENU.md`](./VCHAT_TOOL_BLOCK_CONTEXT_MENU.md) | 聊天消息流中工具调用折叠块的右键上下文菜单、参数复制、重跑与详情检视交互 |
| [`programmable-whiteboard.md`](./programmable-whiteboard.md) | 可编程交互白板画布架构、Agent 图元指令协议与双向状态同步 |

---

## 4. 语音输入编排、本地 SenseVoice STT 与 SoVITS / MiMo TTS

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`MAIN_CHAT_VOICE_COMPOSER_ARCHITECTURE.md`](./MAIN_CHAT_VOICE_COMPOSER_ARCHITECTURE.md) | 主输入框 7 态语音编排器状态机、音频采集流、SenseVoice 本地/远程 STT 转写与自动上屏架构 |
| [`local-sovits-tts-server-compatibility.md`](./local-sovits-tts-server-compatibility.md) | 本地 `sovits5cpp` 与多引擎（含 MiMo / 云端流式）TTS 服务端协议兼容层、音色路由与流式播放队列 |
| [`deskpet-voice-wake.md`](./deskpet-voice-wake.md) | 桌宠本地语音唤醒词监听、低功耗音频门限检测与主对话唤醒联动链路 |

---

## 5. 模块化应用特性、V-Scholar 科研套件与桌面子应用

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`app-features.md`](./app-features.md) | 模块化应用特性注册机制与现役三大特性（`DeskPet`、`MessageImage`、`WarpedFieldAtlas`）生命周期契约 |
| [`deskpet-live2d-v1.md`](./deskpet-live2d-v1.md) | 桌面宠物（DeskPet）独立透明窗口、Live2D 渲染管线、视线跟随与情绪动作触发协议 |
| [`deskpet-model-controls.md`](./deskpet-model-controls.md) | 桌宠模型加载、缩放位移控制、参数面板与自定义模型包目录规范 |
| [`v-scholar-v1.md`](./v-scholar-v1.md) | V-Scholar 学术科研工作台总体架构、阅读器/笔记分栏协同与文献知识流闭环 |
| [`v-scholar-agent.md`](./v-scholar-agent.md) | V-Scholar 专项科研 Agent 角色分工、工具集注入与精读/批注交互协议 |
| [`v-scholar-paper-storage.md`](./v-scholar-paper-storage.md) | 论文 PDF、结构化解析切片、批注元数据与本地文献库目录持久化规范 |
| [`v-scholar-task-contract.md`](./v-scholar-task-contract.md) | 文献调研、深度精读与综述生成后台任务的输入输出契约及状态机 |
| [`mijia-local-app.md`](./mijia-local-app.md) | 米家智能家居本地子应用架构、设备发现控制与 VCP 工具桥接规范 |
| [`VDesktop-V2-residency.md`](./VDesktop-V2-residency.md) | VDesktop V2 桌面常驻环境感知、托盘生命周期与跨窗口协同机制 |

---

## 6. ProjectForge 施工台、图形启动器与工程发布面

| 文档 | 核心内容与源码映射 |
|------|------------------|
| [`projectforge-eval-symbol.md`](./projectforge-eval-symbol.md) | ProjectForge V5 工程施工台架构（Rust 12 语言 AST 索引器、35 项指令、`Query` 十二原语、双路径原子胶囊）与 `EvalSymbol` 原生函数试跑契约 |
| [`project-entrypoints.md`](./project-entrypoints.md) | 仓库权威启动、修复、构建与 CI 门禁入口地图（受 `scripts/check-release-surface.mjs` 强制守护） |
| [`vcpchat-launcher-user-guide.md`](./vcpchat-launcher-user-guide.md) | `launchers/VCPChat-Launcher.{vbs,command,sh}`、`VCPChat-Setup.command` 与便携式 `VCPChat-Setup.exe` 图形启动器用户指南 |
| [`vcpchat-bootstrap-contracts.md`](./vcpchat-bootstrap-contracts.md) | 受控启动器与 `apps/bootstrap-installer` Tauri 引导器的状态目录、`operation.lock`、`Ready` 及 `Doctor` JSON Schema 契约 |
| [`../scripts/PROJECT_STRUCTURE.md`](../scripts/PROJECT_STRUCTURE.md) | 前端工程脚本与顶层目录结构速查说明 |

---

## 7. 历史施工图与归档分册

- **历史架构施工图与演进提案**：[`./施工图/README.md`](./施工图/README.md)（按「聊天核心与话题调度」「界面系统设置与渲染」「侧边栏附件与实时引用」「语音桌宠与多模态交互」「施工台子应用与启动器」五域归档的设计蓝图、重构记录与技术债台账，不作为现役运行时契约）
- **退役代码与历史参考归档**：[`./归档/README.md`](./归档/README.md)（已退役入口快照与早期历史存档）

---

## 8. 推荐阅读路径

- **首次接手 VCPChat 仓库**：[`project-entrypoints.md`](./project-entrypoints.md) → [`VChat-Core.md`](./VChat-Core.md) → [`next-ui-current-state.md`](./next-ui-current-state.md) → [`./contracts/README.md`](./contracts/README.md)
- **定制界面主题、设置分区或侧栏组件**：[`ui-system.md`](./ui-system.md) → [`appearance-design-system.md`](./appearance-design-system.md) → [`global-settings-section-ownership.md`](./global-settings-section-ownership.md) → [`SIDE_PANE_ARCHITECTURE.md`](./SIDE_PANE_ARCHITECTURE.md)
- **联调语音、桌宠或科研子应用**：[`MAIN_CHAT_VOICE_COMPOSER_ARCHITECTURE.md`](./MAIN_CHAT_VOICE_COMPOSER_ARCHITECTURE.md) → [`app-features.md`](./app-features.md) → [`v-scholar-v1.md`](./v-scholar-v1.md)
- **调试 ProjectForge 施工台或打包启动器**：[`projectforge-eval-symbol.md`](./projectforge-eval-symbol.md) → [`vcpchat-bootstrap-contracts.md`](./vcpchat-bootstrap-contracts.md) → [`verification.md`](./verification.md)
