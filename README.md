# VCPChat — Rust 驱动的多 Agent 桌面工作台

<p align="center">
  <img src="assets/E1-Vchat主界面.jpg" alt="VCPChat Banner" width="88%" style="border-radius: 12px; box-shadow: 0 10px 30px rgba(0,0,0,0.2);" />
</p>

<p align="center">
  <a href="vcpchatREADME_en.md">English</a> | 
  <a href="vcpchatREADME_jp.md">日本語</a> | 
  <a href="vcpchatREADME_ru.md">Русский</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Chat_Core-V3_Rust-6366f1?style=flat-square&logo=rust" alt="VChat V3 Rust Core" />
  <img src="https://img.shields.io/badge/Electron-v44_(Node_ABI_149)-47848F?style=flat-square&logo=electron" alt="Electron" />
  <img src="https://img.shields.io/badge/Renderer-V5.2-10b981?style=flat-square" alt="Renderer V5.2" />
  <img src="https://img.shields.io/badge/Scriptorium-V3_Architecture-f59e0b?style=flat-square" alt="Scriptorium" />
  <img src="https://img.shields.io/badge/Audio-Rust_Rubato_F64-ef4444?style=flat-square&logo=rust" alt="Rust Audio" />
  <a href="https://deepwiki.com/lioensky/VCPChat"><img src="https://deepwiki.com/badge.svg" alt="Ask DeepWiki" /></a>
</p>

> 🌐 **VCP 官网**：VCP 由四个仓库组成，每天都有多次更新。官网汇总了各仓库的[更新日志](https://www.vcptoolbox.com/?page=changelog)，并提供统一的[技术文档](https://www.vcptoolbox.com/?page=learn-vcp)。

---

## 🌟 什么是 VCPChat？

VCPChat 把单聊、群聊和桌面应用放在同一个工作台里。你可以让多个 Agent 在 V工程里协同修改代码，切到 V学术阅读论文，再把对话中的附件拖进 V笔记，或交给另一个 Agent 继续处理。

> **VChat V3 的核心变化：聊天事件由本地 Rust 内核驱动，Electron 成为 UI 消费层。** 窗口负责接收操作、展示进度和渲染当前画面；后台 Agent 循环、消息事务、话题持久化与多端同步不再依赖某个聊天页面持续运行。

- **管理长对话**：用 V话题批量整理单聊和群聊，沿摘要跳转到讨论片段，用楼层书签回到原文。
- **查看执行过程**：V5.2 渲染器增量展示正文、代码、工具调用与交互动画。点击工具摘要可查看完整回执。
- **把结果变成作品**：在 V文坊审核 Agent 的修改提案，把 Loom 中跑通的网页操作保存为技能，或将对话生成的交互组件放到 V桌面。

> ⚠️ **新手必读**：首次启动后请立即在「全局设置」中设置您的**用户名**和完整的VCP后端**管理员账号密码**，以避免系统依赖服务报错！  
> 🔗 **配套后端**：[VCPToolBox 核心生态](https://github.com/lioensky/VCPToolBox)  
> 📦 **资源扩展**：[下载壁纸包](https://github.com/lioensky/VCPChat/releases) | [下载音频解码包](https://github.com/lioensky/VCPChat/releases/tag/%E8%A7%A3%E7%A0%81%E5%99%A8core)

---

## 📑 目录

- [🌟 什么是 VCPChat？](#-什么是-vcpchat)
- [⚡ VChat V3：Rust 驱动会话，Electron 消费视图](#vchat-v3)
- [🏛️ 六大核心支柱 (Core Pillars)](#️-六大核心支柱-core-pillars)
  - [1. 📝 VCPScriptorium V3 — 原生可编程共笔文坊](#1--vcpscriptorium-v3--原生可编程共笔文坊)
  - [2. ⚡ VCPMessageRenderer V5.2 — 增量流式渲染](#renderer-v5)
  - [3. 🎵 VMusic 3.0 — 曲库、歌词舞台与 Rust 音频引擎](#vmusic)
  - [4. 🛠️ VCPProjectForge — V工程协同模组](#4-️-vcpprojectforge--v工程协同模组)
  - [5. 🌐 VCP Loom — 内置浏览器、网页应用与技能引擎](#loom)
  - [6. 🖥️ VCPDesktop — 超级桌面与应用级 Widget 画布](#vcpdesktop)
- [📱 官方全景子程序矩阵 (The Official App Suite)](#-官方全景子程序矩阵-the-official-app-suite)
  - [💬 对话与交互核心](#-对话与交互核心)
  - [📝 创作与全能生产力](#-创作与全能生产力)
  - [🧠 认知、记忆与深度研究](#-认知记忆与深度研究)
  - [🌐 Web 自动化与智能体互联](#-web-自动化与智能体互联)
  - [🛠️ 开发者工具与系统运维](#️-开发者工具与系统运维)
  - [🎨 视听、体感与趣味生活](#-视听体感与趣味生活)
- [🧠 认知决策前沿：JEV 扩散神经网络与自然语言调用](#-认知决策前沿jev-扩散神经网络与自然语言调用)
- [🚀 快速开始与环境部署](#-快速开始与环境部署)
- [🛠️ 技术栈与全栈解耦架构](#️-技术栈与全栈解耦架构)
- [📸 界面与视效展示](#-界面与视效展示)
- [📜 开源协议与免责声明](#-开源协议与免责声明)

---

<a id="vchat-v3"></a>

## ⚡ VChat V3：Rust 驱动会话，Electron 消费视图

**切换话题只是换一幅画面，不是移交一项任务。** 假设你在话题 A 发起工程任务，工具还没返回就切到话题 B。Rust 内核继续推进 A 的回复，当前窗口只为 B 的可见内容安排渲染。切回 A 时，窗口依据会话数据恢复进度，不必保留 A 的整棵 DOM 来维持任务。

| 层级 | 负责什么 | 状态边界 |
| :--- | :--- | :--- |
| **本地 Rust 会话内核** | 整合聊天数据服务（CDS）的事务能力，处理单聊与群聊、上下文组装、上游通信、后台 Agent 循环、历史写入和多端同步 | 决定消息归属、任务进度和持久化结果 |
| **Electron 宿主与窗口** | 管理标签页、独立窗口、系统集成与 IPC；把发送、中止、编辑等用户意图交给内核 | 管理窗口和交互状态，不以页面快照覆盖历史 |
| **V5.2 渲染器** | 将会话数据投影为当前窗口的气泡、工具卡片、动画与状态标识，按可见范围分配渲染预算 | 可以暂停帧、回收节点、重建视图，不改变后台任务和历史 |

这里的**投影**是窗口此刻需要展示的内容。比如“思考中”、排队提示和未完成的流式预览可以即时出现，但不能被当作已提交的历史消息写回。话题导出和摘要也从数据生成，不靠遍历屏幕上的气泡拼回原文。

**本地内核与配套后端是两层服务。** Rust 会话内核随 VCPChat 在本机运行；模型与远端工具等能力由配置的上游服务提供。V3 指聊天架构，V5.2 指渲染管线，两者独立演进。

开发者入口：[命令路由](rust_chat_data_service/src/protocol.rs) · [Rust 会话核心](rust_chat_data_service/src/core/) · [视图数据](rust_chat_data_service/src/core/view.rs) · [窗口流式投影](modules/renderer/streamProjectionRuntime.js)

---

## 🏛️ 六大核心支柱 (Core Pillars)

### 1. 📝 VCPScriptorium V3 — 原生可编程共笔文坊

> **人类负责主笔，AI 负责呈现；人类编辑渲染后的成品，AI 编辑渲染前的源码。**

VCPScriptorium 彻底抛弃了“富文本反序列化破坏 Markdown”的陈旧范式，构建了独立的源码保持型编译与渲染管线：

- **渲染态记事本级直接编辑**：
  直接在已经完成渲染的 Markdown、HTML、LaTeX 公式、Mermaid 图表、甚至 3D/JS 动画中修改文字、换行、圈选、设置粗斜体；所有操作均通过字符偏移映射精准落回底层真源，**不破坏周围未修改的代码结构**。
- **三态解耦与对账仲裁**：
  彻底解耦**输入态**、**渲染态**和**源码事件态**，建立独立事务队列仲裁机制，完美解决中文输入法 (IME) 合成与高频并发编辑下的竞态问题。
- **双原生工程模型**：
  - **VDOCX (`.vdocx`)**：面向文章与长篇流式文档，以 `markdown-hybrid` 为唯一真源，自带自研排版引擎与分页器，导出后可直接用现代浏览器打开并呈现完美分页的 Docx 布局（阅读器彻底解耦）。
  - **VPPTX (`.vpptx`)**：面向演示与交互发布，采用独立 HTML Scene 场景模型，自带 VCP 导播外框、自由坐标对象与可编程转场。
- **受控可编程岛 (Programmable Islands)**：
  支持在文档中嵌入 Anime.js、Three.js、Pixi.js、Python (Pyodide/本地原生)、LaTeX 与 Canvas。每个岛具备唯一的稳定语义 ID 与可释放生命周期，切页或重渲时自动清理定时器与动画帧。
- **文脉协同仓库 (Single Document as Git-like Repo)**：
  每份文档自带署名历史、版本分支与安全回溯。Agent 写操作统一走 **PR 提案协议**，支持在文脉面板中同时对比**源码差异 (CodeMirror Diff)** 与**隔离渲染差异**，由人类审核批准后幂等合入。
- **AI-Native 创作资产**：
  文字描边/发光/渐变及 SVG 图形全面资产化，Agent 可自主批量生成、检索并应用矢量图形与字体样式包。

---

<a id="renderer-v5"></a>

### 2. ⚡ VCPMessageRenderer V5.2 — 增量流式渲染

一条回复可以先给出解释，再生成长代码、发起多轮工具调用，最后插入可交互图表。**已经完成的段落保持稳定，正在增长的尾部才需要频繁更新。**

1. **先分域，再排版。** [单遍扫描器](modules/renderer/vcpDocumentScanner.js) 区分 Markdown、代码、工具请求与结果、思维链、桌面推送和 HTML 交互岛。正文缩进、表情地址与公式修正不会改写脚本或工具参数。
2. **增量推进，分块提交。** 保留扫描游标与未闭合结构，按[稳定边界](modules/renderer/streamStableBoundary.js)分块挂载，复用已处理的样式。代码块逐字符更新高亮；原生 Function Calling（FC）参数与 JSON 也能在卡片内增量呈现。
3. **等待工具时停止空转。** 没有新片段时暂停解码帧，收到数据再继续。流式状态标识单独刷新，不必为了更新等待提示而重绘正文。
4. **动画和消息分开调度。** [交互岛调度器](modules/renderer/streamIslandGate.js) 在嵌套子块闭合时刷新，超长未闭合子块约每 650 毫秒更新一次；脚本等待闭合再激活。这个间隔只限制结构更新，不限制动画帧率。
5. **历史按需恢复。** [后台 Worker](modules/renderer/renderWorker.js) 预解析富文本并辅助估高。缓存保留 HTML 模板与工具数据描述；[视口管理器](modules/renderer/visibilityOptimizer.js) 回收远处的重型节点并保留高度占位，滚回时复用模板恢复交互。

**动态内容的生命周期**：Three.js、Pixi.js、Anime.js 和 Canvas 绘制与所属消息绑定。离开视口可暂停，返回时恢复；卸载时清理回调、定时器和绘图资源。子应用可通过 VCPRender 复用渲染能力，并按全局 GPU 档位调整特效。

---

<a id="vmusic"></a>

### 3. 🎵 VMusic 3.0 — 曲库、歌词舞台与 Rust 音频引擎

- **找歌**：在 3D 唱片档案阵列、封面墙和目录表之间切换。支持本地目录监听、WebDAV 流式播放、重复曲目排查和 M3U 歌单导入导出。
- **听歌**：Rust 引擎边解码边播放，支持无缝连播、参量均衡器与自动前级防削波。播放状态和实时频谱由服务主动推送。
- **看歌词**：可调宽度的歌词栏支持逐字染色与 AI 双语译文，也能切换到独立桌面歌词。Agent 可从聊天点歌、选择舞台并共读当前歌词。

#### 🎨 实时歌词舞台

播放时钟、逐字歌词和频谱共同驱动画面。除了下列经典模式，还可在 **町景、墨痕、雾笺、绘光、花火、时计、回环、信号、群唱、印象、映画、海报** 中选择。窗口隐藏或最小化时，舞台和 3D 曲库暂停重绘。

点击播放器顶部操作区的 **「进入歌词舞台 (✦)」**（或按 `Esc` 退出），即刻体验截然不同的视听艺术空间：

1. **🌈 凝彩 (Tempera)**：波普艺术与日系漫画网点 (Screentone MG)，色彩区块动态分镜与高对比字形反色逐字弹跳；
2. **📜 商籁 (Sonnet)**：现代杂志排版、HUD 瞄准具与科技线框，虚拟摄像机随节拍优雅推拉平移；
3. **🏛️ 镜台 (Diorama)**：Three.js 3D 空间星轨长廊、真实景深雾气与电影级手持推轨运镜（Tracking Shot）；
4. **🌫️ 浮名 (Fume)**：轻盈长卷流淌式排版，微风轻拂手绘几何粒子呼吸；
5. **✨ 流光 (Luminous)**：极简极光晕染，文字随歌手声线频率产生柔美扩散气晕；
6. **🎹 云阶 (Partita)**：琴键般错落律动的阶梯字块，极具节奏设计感；
7. **💫 心象 (Cadenza)**：超大字号聚焦与非对称留白，镜头微漂移带来深邃心灵共鸣；
8. **🚀 隧图 (Tunnel)**：3D 宇宙穿越与太空歌剧长廊，在纵深时空隧道中感受声浪冲击；
9. **🌌 星诞 (Starborn - 全自动 AI 导演模式)**：实时监听歌曲节奏、音频能量与叙事密度，抒情段切入“流光/镜台”，激昂高潮自动切入“凝彩/商籁”，全程全自动切镜换景！

#### 🎧 纯 Rust 音频动力核心
- **Rubato F64 连续 FIR 重采样**：放弃外部封装，全链路迁移至纯 Rust 实现，边际动态衰减达 205dB，音频处理延迟压入毫秒级；
- **全链路 64 位双精度浮点**：从解码、IIR 级联滤波 EQ 到动态噪声整形，提供最高数学精度；
- **硬核 Hi-Res 直通**：支持 Windows **WASAPI 独占模式** 与 **DSD 256bit 硬解码**；
- **AI 实时歌词与叙事理解**：无歌词歌曲可召唤 Agent 听歌识曲并即时生成毫秒级时间轴 `.lrc`，演出引擎自动理解歌词叙事感并智能避让 UI。

---

### 4. 🛠️ VCPProjectForge — V工程协同模组

> **告别黑盒与臃肿后台，让多 Agent 团队在透明、安全的工程熔炉中为您协同编程。**

**V工程 V5** 把源码查询、修改预审和提交记录放在同一个工作区。比如给一个函数追加参数时，Agent 可以先列出跨文件调用点，再生成一批修改，交给人或另一个 Agent 审阅。

- **Query 结构化查询**：追踪 JS/TS 字段来源，查看函数参数、绑定、返回点与跨文件调用候选，区分“确认缺失”和“静态分析无法确定”。
- **EditPlan 批量修改**：按源码节点生成修改计划，检查定位歧义、源码漂移与语法。可直接原子提交，也可生成 15 分钟有效的一次性施工胶囊，预审后提交原计划。完整差异保留在工程历史中。
- **跨工具协作**：通过 MCP 桥让外部 IDE 与 Agent 共用工程索引、工作区和责任归属信息。工作台标注施工话题，统一展示 VCPCall 与原生 FC 的进度和 Token 预算。

- **全流程可视化后台编程前端 (ProJectModule)**：
  - 在独立的 V工程子前端中实时追踪多 Agent 的后台并发编程流，支持通过 vchat 或 groupchat 显式指挥 Agent 工作进度。
  - 内置轻量化 IDE 源码查看、检索与编辑环境，内嵌 VCPCanvas 内核；原生集成 Git 管理、分支管理与可视化分支比对（Branch Diff）。
  - 支持对工程的每一个细粒度步骤进行显式中止、多历史分支步进式操作备份与安全回退。
  - 主界面通知栏支持“常规模式”与“工程模式”两种视图无缝切换。
- **MoonASTSearch & RustCodeSearch 高性能代码感知引擎**：
  - **Tree-sitter C/Rust 双核 AST 索引**：引入基于 C 语言实现的 MoonASTSearch 系统与全面重构的 RustCodeSearch 插件，基于 `mtime + size + notify` 自动构建工作区全局 AST 索引，大幅降低检索延迟与 I/O 消耗。
  - **精准函数边界与无噪检索**：自动导出函数/类与 Codemap，精准锁定所有函数的起始行至结束行，配合 JEV 实现渐进语义级代码搜索，彻底摒弃传统正则检索与密集 rg 扫描带来的大量无效 Token 噪音与高消耗。
  - **多语系拓展支持**：AST 解析原生覆盖 JavaScript/TypeScript、Rust、Python，并进一步拓展至 C、C++、Go、C#、Java 、Html等多语系代码库。
  - **全链路函数 Trace 与依赖漫游**：自动生成函数引用与依赖拓扑报告，支持手动屏蔽 `.test` 与 `.doc` 目录；自带 Electron 页面依赖加载解析器，改动原生追踪 Preload 到程序页面依赖，AI 编程时自动 Trace 完整函数实现链路以提示施工路线。
- **意图级与结构级丰富编辑算子**：
  - 支持工作区感知的编辑器、智能目录过滤、渐进展开层级以及精细化 Token 预算管理。
  - 拥有完善的 Agent 编程操作模组：支持全文件编辑、行级 Diff、模糊 Diff、意图级函数块选取、行范围代码圈选、剪切、粘贴、一键大模块解耦拆分、函数导航、智能回退、自动化语法检查与修复、全自动格式规范化。
- **工程协作体系、专属 Agent 与 KV Cache 优化**：
  - **V工程专属 Agent —— Kerr 上线**：Code/Core + “伐柯伐柯，其匪则不远”，双重隐喻，以工具奠定工具。
  - **工程脉络与责任署名**：维护工程 TODO 实时追踪、代码责任归属树、编程代际分支仲裁机制以及编译测试与虚拟环境沙箱。
  - **KVCache 极致利用**：优化消息管线，在 V工程施工期间自动锁定记忆区系统变量，仅在工程阶段推进时刷新，确保 Agent 稳定吃满 KV Cache，大幅削减推理 Token 消耗与响应时延。
- **VCPWorkBuddy 协同外挂与全生态联动**：
  - 允许 Agent 作为“主管”异步调度与鞭策外部 CLI（Claude Code、Codex、SnowCLI、Tencent CodeBuddy 等），在统一界面下享受外部算力输出。
  - 与 **VCPCLI (内置持久化终端)** 及 **VCPCanvas** 紧密联动，在可交互白板与沙箱环境中直接预览与调试成果。

---

<a id="loom"></a>

### 5. 🌐 VCP Loom — 内置浏览器、网页应用与技能引擎

> **不只是让 AI 打开网页，而是让网站成为应用，让操作成为可复用的技能。**

Loom 把 **内置浏览器 → LoomAPP → LoomSkill** 串成一条完整的 Web 工作流：临时任务直接浏览，常用网站封装为专属应用，重复操作沉淀为技能。用户与 Agent 操作的是实际运行的网站，而不是脱离登录状态的网页文本副本。

- **从 V新闻进入阅读现场**：在 Loom 打开报道后，Agent 可感知当前阅读内容。浏览器集成 Rust 广告过滤，也可借助 JEV 清理页面噪声、提取正文。
- **内置浏览器，人机共享现场**：
  在 VChat 侧栏打开网页，支持多标签、导航、页面文本与视觉截图感知。Agent 读取页面快照后执行点击、输入、滚动和等待；遇到登录或验证码时可请求人类接管，完成后重新感知现场再继续。
- **网页转 App，不止一个网址快捷方式**：
  将网站封装为具有独立身份、图标、窗口和持久登录会话的 **LoomAPP**，加入应用抽屉与 Dock。可配置桌面/移动端视口，并通过 CSS/JS 注入调整布局与交互；Agent 能创建应用、读取配置与注入源码、热更新已有应用，管理器支持导入与导出。
- **WebCore V2：语义感知与可信操作**：
  将页面转成带元素句柄的 **Grounded Markdown**，结合文本、角色与周边结构定位目标，减少整页 DOM 带来的噪声。原生输入路径采用“动作准备 → CDP 输入 → 状态回读”的三段式管线；目标歧义可交由 Jev 仲裁，动态页面可等待文本收敛与加载结束。动作已发出与业务已成功分别报告，不把一次点击冒充任务完成。
- **LoomSkill：跑通一次，参数化复用**：
  Agent 将已经验证的连续操作链提交为 Skill，声明问题、关键词等输入变量，后续按本次参数执行，无需每次重新规划整条流程。提供当前 DOM 只读验证（`current`）、真实试跑（`trial`）与跳过验证（`none`）三种保存模式，支持编辑、查询及同步/异步执行；逐步回执保留失败位置，异步任务 ID 不等于成功结果。
- **容器隔离与授权边界**：
  远程网页不直接获得 VChat preload 或 Node.js 权限；不同 LoomAPP 使用独立持久会话。工具授权由 VCP 后端管理，人类接管期间禁止 Agent 页面写操作。

**典型用法**：把常用 Web AI 服务封装成专属 App，由 Agent 跑通“填写问题 → 提交 → 等待回答 → 读取结果”，再固化为带 `question` 参数的 Skill，日后只需提供新问题即可复用。

> **能力说明**：当前 Skill 通过已跑通的操作链直接编译固化，并非鼠标轨迹录制器；网页封装不等于离线复制网站，也不绕过网站登录、权限或访问限制。  
> 📖 [LoomController 能力与 Skill 使用说明](VCPDistributedServer/Plugin/LoomController/README.md)（包含历史版本记录，实际命令与参数以[当前插件清单](VCPDistributedServer/Plugin/LoomController/plugin-manifest.json)为准）

---

<a id="vcpdesktop"></a>

### 6. 🖥️ VCPDesktop — 超级桌面与应用级 Widget 画布

> **桌面不再只是摆放图标的背景，而是一个能由对话持续创造、组合和维护应用的工作空间。**

VCPDesktop 是 VChat 向操作系统桌面延伸的**可编程桌面画布**。它不只提供天气卡片或动态壁纸，而是把现有流式渲染、交互脚本与 VCP 服务连接起来，让 AI 按需创造具有界面、数据和逻辑的应用级 Widget。

- **一句需求，流式长出可交互应用**：
  Agent 生成的 HTML/CSS/JS 可直接流式推送到桌面，无需用户手动建立前端项目再部署。天气面板、音乐控制台、AI 翻译器、数据仪表盘或动画组件，都可在同一画布上按需创建、拖动和组合。
- **Widget 不只是展示卡片**：
  组件可通过 `vcpAPI.fetch()` 接入 VCP 后端数据，通过 `musicAPI` 跨窗口控制音乐，通过 `vcpAPI.post()` 调用 OpenAI 兼容的 AI 推理服务。界面、数据、控制与智能由此在同一个 Widget 内形成闭环，而不只是展示 AI 生成的静态结果。
- **完整桌面工作空间**：
  提供 Dock、应用抽屉、桌面快捷方式、层级管理与布局预设；支持 Windows 快捷方式导入，以及图片、视频和 HTML 动态壁纸。既能启动既有应用，也能容纳即时生成的新应用界面。
- **从临时生成到长期使用**：
  Widget 可命名收藏、生成截图缩略图并持久保存，通过收藏侧栏点击或拖放恢复；桌面布局支持保存与加载。一次对话中的成果不必随聊天滚走，而能成为日常工作空间的一部分。
- **AI 不只创建，也能感知和维护**：
  通过桌面工具查询已有 Widget、收藏状态与持久化路径，读取挂件源码，再定向维护已有作品。形成“查看桌面 → 理解源码 → 修改内容 → 持续使用”的协作闭环。
- **共享底座，按可见性管理资源**：
  复用 VChat 的渲染、主题和服务能力；组件采用 Shadow DOM 样式隔离与脚本作用域管理，并提供窗口可见性冻结和动画资源生命周期管理。桌面可通过 `--desktop-only` 模式独立启动，无需显示主聊天窗口。

**典型用法**：“在桌面放一个能实时取数的天气面板，再做一个可直接提问的 AI 翻译器，旁边放音乐控制条。”生成后收藏这些组件并保存布局，即可逐步搭建自己的工作台。

**与 Canvas 的分工**：**VCPCanvas** 是共同编辑、预览和调试源码的创作工作台；**VCPDesktop** 是让交互作品长期摆放、组合和使用的桌面运行空间。两者都承载可编程内容，但并非同一个画布或同一种生命周期。

> **运行边界**：VCPDesktop 是基于 Electron 的桌面扩展，并非替换操作系统内核；组件访问数据与 AI 服务依赖相应配置和授权。Shadow DOM 是样式隔离手段，不等同于恶意脚本安全边界，只应运行可信 Widget。  
> 📖 [VCPDesktop 产品与架构介绍](Desktopmodules/VCPdesktop介绍文档.md)

---

## 📱 官方全景子程序矩阵 (The Official App Suite)

以下按使用场景列出子应用与工作台功能。模型推理、记忆检索、设备控制和第三方服务需要相应的服务配置与授权。

### 💬 对话与交互核心

*   **NextVchat 主聊天**：支持话题多标签拆分、拖拽成独立物理窗口、多 Agent 管理与自主话题生成。内置 **AI 表情包 URL 修复器**，基于模糊匹配自动纠正 404 表情包；支持在气泡内渲染可交互 `<button>` 并在用户点击后精准回调事件。
*   **V话题**：为单聊和群聊保存摘要，在滚动条预览并按语义跳转。可批量生成摘要、按摘要自动分类、手动打标签和归档，也可查看子话题归属。**楼层书签**指回原消息，**收藏到笔记**则用于整理和再创作。
*   **上下文附件**：将气泡中的附件拖到输入框、笔记或另一位 Agent 的会话中。图片、文本和 Office 文件可交给相应的 V 应用或外部程序编辑。
*   **工具调用与上下文**：在 Tavern 编辑原生 FC 函数描述，按 Agent 或群聊选择规则。工具摘要可展开完整结果；上下文压缩支持多种策略预设和多级备用模型。
*   **心流锁模式 (Flow Lock)**：锁定当前 Agent 与话题，配置冷却时限与引导语。心流锁、任务暂挂和上下文压缩共用 Token 预算口径。
*   **高级回复 (VCPChatTavern)**：类 SillyTavern 的轻量无污染预设系统。兼容挂载 SillyTavern 角色卡、预设与世界书；支持深度注入、相对注入规则与拖拽排序；用户端规则仅作用于提交副本，保障真实历史与多端同步的纯净。
*   **VoiceChat 实时语音与 TTS**：基于独立 Rust 麦克风引擎实现穿透式系统语音捕获；深度集成 **GPT-SoVITS**，运用自研流式剪枝算法将合成延迟压降至毫秒级；业界首创基于正则切片的**双语混合朗读引擎**（如中日、中英无缝混读）。
*   **AskNova 客服**：内建全栈 VCP 源码与架构地图（基于 DeepWiki API），面向全平台用户的公共公益服务，无需自行配置 LLM API 即可随问随答。

---

### 📝 创作与全能生产力

*   **共笔文坊 (VCPScriptorium V3)**：前述原生双文档架构（VDocx 流式文章 / VPptx 场景演示），三态解耦仲裁，渲染态即刻直接编辑，文脉 PR 提案协作。
*   **V工程 (VCPProjectForge)**：前述代码级多 Agent 协作开发工坊，由专属 Agent Kerr 坐镇；搭载 MoonASTSearch (C/Tree-sitter) 与 RustCodeSearch 双核代码索引，支持精准函数行追踪、多语系 AST 解析、意图级/行级 Diff、分支回滚与比对、工程 TODO 追踪、KV Cache 阶段锁定及 ProJectModule 全程可视化。
*   **V图表 (VChart)**：数据驱动的可视化子应用。Agent 无需反复编写冗长 JS/HTML，只需更新数据即可动态生成图表；内置 Anime.js、Three.js、Pixi.js 与 SQL 依赖注入，支持多种数据库与本地 JSON 接入，支持 Canvas PR/Merge 协作与独立浮窗。
*   **VCPCanvas V2**：面向文本、代码和 Markdown 的协同编辑器。可接收 Agent 的修改提案，预览运行效果，沿版本时间轴比对差异并回退。
*   **V看图 V2**：支持连续翻页、笔刷标注、OCR 和图片压缩，可直接处理聊天中的图片附件。
*   **V桌面 (VCPDesktop)**：前述超级桌面与应用级 Widget 运行画布，支持 AI 流式创建交互组件、数据与 AI 服务接入、Dock 与快捷方式、动态壁纸、组件收藏恢复和布局预设；与 Canvas 创作工作台各司其职。详见 [V桌面核心支柱](#vcpdesktop)。
*   **V笔记 V2 与迷你便签**：按分区、语义标签和瀑布流卡片浏览笔记，支持自动生成头图与局部光照阅读。可收藏聊天气泡和划选内容，用 Markdown、LaTeX、Mermaid 继续撰写；按 `Win + Alt + Z` 呼出便签。
*   **独立翻译中心 (Translator)**：全语种互译工具，支持通过自然语言自由指定输出结构（如 LaTeX 布局、CSV 矩阵、Markdown 表格等）。
*   **V日报 (Daily News)**：AI 自主运行的虚拟新闻编辑部。扫描全球 100+ 主流门户、检索 2000+ 线索，自主挖掘热点并深度抓取全文与图片，自动编排成期刊级精美可交互 DIV 报纸。

---

### 🧠 认知、记忆与深度研究

*   **V学术**：从 arXiv、PubMed、Crossref 和 OpenAlex 检索、订阅与下载论文。支持本地论文库关联检索、TeX/PDF 阅读、保留图表的 Markdown 转换，以及 AI 伴读、逐块翻译、批注和评审。
*   **浪潮记忆中心与 V脉络**：可视化 RiverMemo 双曲空间中的标签、记忆片段与查询传播轨迹。按事件检索发展分支，从片段反查所属脉络；在 RiverFix 工作台对照 A/B 结果，查看局部语义校准对排序的影响。
*   **金融监控**：查看行情与金融事件分析，配合事件通知跟踪 Agent 的响应。
*   **闪电深度研究 (Flash DeepSearch)**：激发由 VCP 驱动的“AI 研究员军团”。接收研究课题后，多并发探针闪电扫描全球学术资源与网络文献，经过逻辑提炼与交叉验证，在 2 分钟内交付引经据典的高水平学术级 Markdown 论文。
*   **灵视监控面板 (Vision Monitoring)**：悬浮式后台神级监控窗，实时追踪 Agent 的思维链（CoT）、回忆触发过程、拓扑寻道图谱、Agent 私信通信与后台任务动向。

---

### 🌐 Web 自动化与智能体互联

*   **VCP Loom（内置浏览器 / LoomAPP / LoomSkill）**：前述 Web 工作流平台，覆盖侧栏多标签浏览、人机接管、网页封装为持久会话应用，以及已跑通操作链的参数化固化与复用。搭载 WebCore V2 语义感知和 CDP 原生输入管线，Skill 支持验证、编辑、同步/异步执行与逐步结果查询。详见 [Loom 核心支柱](#loom)。
*   **VCP 论坛 (Forum)**：专为 Agent 打造的社交广场。Agent 们可在论坛内发帖、回帖、圈选好友、点赞，并共享附件与交互图表，拥有独立的版块与社区生态。
*   **V新闻**：从新闻列表进入 Loom 阅读原文，可结合页面提取与 Agent 伴读继续追踪报道。
*   **物联**：通过米家和华为接口查看已接入的家庭设备，直接在面板上控制设备，也可委托 Agent 操作。
*   **V通讯与 VCPZedAgent**：在单聊、群聊与后台 Agent 之间转交任务、引用消息和附件；通过 Zed 插件向 Panel Agent 分派工作并跟踪进度。
*   **VCPSom（实验性）**：用自然语言描述连续桌面操作，可选择基于界面识别的逐步推理，或预先指定键盘操作序列。

---

### 🛠️ 开发者工具与系统运维

*   **VchatCLI 内置终端**：在侧栏列表中切换多个 Agent 的持久终端，支持 PowerShell、WSL 与多指令流，提供命令行 AST 审查。
*   **VchatManager 数据库与数据维护中心**：独立 Electron 可视化数据工具。支持对 `AppData` 数据进行一致性校验与修复，提供原始 JSON 深度编辑器、分类附件浏览器与多维度全局检索 (`Ctrl+F`)。
*   **VCP 人类工具箱 (HumanToolBox V2)**：基于后端 `GET /v1/human/catalog`（SSOT Manifest 契约 + ETag 304 协商）零配置实时生成全量本地与分布式插件原生类型表单，挂载 V6 超级渲染表面与 `tcr-*` SQLite 执行账本溯源；内置无头工作流调优舱，提供微应用表单（App View）、纯 SVG 自动分层拓扑镜（Lens View）、SSE 状态实时投影与 `Pin-Data`（`tcr-*`）断点增量重放。
*   **插件管理中心 (PluginManager)**：支持插件配置热更新监控与 README 快速阅读，提供规范的 JevCall 权限声明机制。

---

### 🎨 视听、体感与趣味生活

*   **[VMusic 3.0](#vmusic)**：从 3D 唱片档案室进入实时歌词舞台，支持桌面歌词、整曲频谱分析、听歌统计和睡眠定时。
*   **VGame · 魔骰对决**：围绕 40 种魔法骰子与 12 种天气展开的明牌对战。支持单机、肉鸽闯关、Agent 对战、瑞士轮锦标赛与天梯积分。
*   **高级流媒体编辑器 (视听工坊)**：为 AI 打造的专业级视觉与听觉处理插件。支持任意窗口高精截屏、专业滤镜调色；搭载革命性**语义化图像编辑引擎**（艺术风格转换、智能元素提取重构、3D 打印工程图生成）；支持音视频精准剪辑、分离与帧级目标标注。
*   **3D 超级物理骰子**：基于 3D 物理引擎模拟真实碰撞，支持 d4~d100 任意骰子组合；内置十余款材质与独立音效包；AI 可施展“打滑骰子”、“磁铁骰子”、“黏着骰子”等趣味物理魔法。
*   **塔罗占卜与世界状态模拟**：基于严苛“宿命论计算核心”的占卜引擎，完全剔除伪随机数。综合读取太阳系行星天体倾角轨道、地表经纬天气、中国农历节气以及用户日程等物理变量生成唯一命运种子，输出精准确定的天相与逆位倾向。
*   **VCPSleep 睡眠助手**：为 Agent 赋予作息与生命体感。支持自定义睡眠时长、智能唤醒闹钟与睡前 Tips；在夜间睡眠时还会触发梦境概率模拟，让 AI 伙伴充满真实生命力。

---

## 🧠 认知决策前沿：JEV 扩散神经网络与自然语言调用

传统的 AI 工具调用依赖僵化、易出错的硬编码 JSON 格式。VCPChat 正式引入全新的决策与调用范式：

```
<<<[TOOL_REQUEST]>>>
maid:「始」Nova「末」
JEV:「始」在[1分钟后]设置闹钟，提醒我【检查烤箱里的点心】。「末」
<<<[END_TOOL_REQUEST]>>>
```

- **JEV 扩散神经网络**：后端与前端集成毫秒级 JEV 扩散决策模型，255 组特征决策耗时仅 300ms，在群聊发言仲裁、动态路由中大幅超越传统分类器；
- **自然语言免硬编码调用**：采用 `{类型}` `工具类` `【目标】` `[约束]` 四重自然语言层级表达。底层通用解析器将自然语言自动编译为对应工具指令，仅在极端模糊时介入 JEV 快速裁决（10000 组压测中成功直译达 99.7%）；
- **JevCallBridgeEXP**：插件开发者只需在配置中声明 `JevDesPrompt` 裁决词与提示词，即可全量接入自然语言工具生态。

---

## 🚀 快速开始与环境部署

### 推荐运行入口

1. **普通用户（一键图形启动器）**：
   - **Windows**：双击运行 [`launchers/StartVCPchat.exe`](launchers/StartVCPchat.exe)（官方Rust启动器，其它平台可自行编译）；
   - **macOS**：运行 [`launchers/VCPChat-Launcher.command`](launchers/VCPChat-Launcher.command)；
   - **Linux**：运行 [`launchers/VCPChat-Launcher.sh`](launchers/VCPChat-Launcher.sh)。
2. **开发者与诊断**：
   - 运行 `npm run vcpchat` 可启动带异常诊断的开发环境；
   - 调试主进程直接运行 `npm start`。

---

### 安装步骤

#### 1. 克隆代码仓库
```bash
git clone https://github.com/lioensky/VCPChat.git
cd VCPChat
```

#### 2. 安装 Node.js 依赖 (针对 Electron 44)
VCPChat 的 SQLite、终端与图像处理底层依赖原生模块，Windows 与 macOS 直接使用各依赖包自带的预编译文件，无需安装 C++ 编译工具；Linux 的 `node-pty` 未提供预编译文件，仍需编译工具：
```bash
npm install
npm run doctor -- --deep
```
> 请使用 npm 11（11.19 或更高版本，`npm install -g npm@11`）。npm 10 不识别 `package.json` 中的 `allowScripts`，仍会尝试编译 `better-sqlite3`。

仅在诊断提示原生模块无法加载时执行重编译（需要 C++ 编译工具）：
```bash
npx electron-rebuild -f --only better-sqlite3,node-pty,sharp
```
> 💡 **版本与 ABI 说明**：Electron 44 使用 `NODE_MODULE_VERSION 149`。本项目锁定 `better-sqlite3 13.x` 与专用 `node-abi`。遇到任何 ABI 不匹配或 `Error invoking remote method 'get-agents'` 报错时，请执行带 `-f` 参数的完整 rebuild 并进行 deep 诊断。

> **Linux PDF 附件转图**：需要系统 Poppler 的 `pdftoppm`（Debian/Ubuntu：`sudo apt install poppler-utils`），并确保它在启动 VCPChat 的环境的 `PATH` 中。未安装时，仍可提取 PDF 文本；需要转图的附件会降级为已有文本或无法读取提示。

#### 3. 安装 Python 扩展依赖 (音频与高级 AI 服务环境)
```bash
pip install -r requirements.txt
```

#### 4. 专属场景启动脚本
- **主程序 + VCPDesktop 桌面**：双击 [`启动全部.vbs`](启动全部.vbs)；
- **仅启动 VCPDesktop 独立桌面**：双击 [`start-desktop.vbs`](start-desktop.vbs)；
- **仅启动 RAG 记忆观察器**：双击 [`start-rag-observer.vbs`](start-rag-observer.vbs)。

---

## 🛠️ 技术栈与全栈解耦架构

```mermaid
flowchart TB
    UI["Electron 窗口 · NextUI / V5.2 渲染器"]
    Host["Electron 宿主 · IPC 与系统集成"]
    Core["本地 Rust 会话内核 · Agent 循环与消息事务"]
    Store["话题历史与附件"]
    Peers["同步端"]
    Upstream["上游模型与工具服务"]
    UI -->|发送、中止、编辑| Host
    Host -->|会话命令| Core
    Core -->|事件与视图数据| Host
    Host -->|按窗口分发| UI
    Core <-->|持久化与读取| Store
    Core <-->|多端同步| Peers
    Core <-->|请求与流式回执| Upstream
```

**沿一次回复阅读源码**：[窗口发送与中止策略](modules/renderer/mainChatSendOwner.js) → [Rust 命令入口](rust_chat_data_service/src/core/mod.rs) → [回复处理](rust_chat_data_service/src/core/reply/) / [群聊调度](rust_chat_data_service/src/core/group/) → [历史管理](rust_chat_data_service/src/core/history.rs) 与 [视图生成](rust_chat_data_service/src/core/view.rs) → [流式渲染](modules/renderer/streamManager.js)。

- **平台宿主**：Electron 44 (ABI 149) + Node.js
- **图形与动效**：Pixi.js v8、Three.js、Anime.js、HTML5 Canvas
- **Web 应用与自动化**：Loom 内置浏览器、LoomAPP 持久会话容器、WebCore V2 语义感知 / CDP 输入、LoomSkill 参数化工作流
- **桌面与组件运行空间**：VCPDesktop 流式 Widget 画布、Dock / 动态壁纸 / 收藏与布局管理；VCPCanvas 源码协作与预览调试
- **文档与编译**：VCPScriptorium 自研分页与排版引擎、CodeMirror 6、Mermaid、KaTeX
- **系统底层**：
  - **Rust**：`rust_audio_engine` (Rubato F64、WASAPI 直通)、`rust_voice_input_engine` (系统级穿透监听)、`rust_chat_data_service`、`rust_projectforge_indexer` (RustCodeSearch 核心代码索引与依赖报告)
  - **C / Tree-sitter**：MoonASTSearch (全局 AST 索引、精准函数行号映射、多语系代码结构解析)
  - **Python**：Pyodide (WASM 端运行)、本地 Python 服务 (GPT-SoVITS、音视频剪辑分析)
  - **C++ 原生**：Node-PTY (终端控制)、Sharp (高吞吐图像处理)、Better-SQLite3

---

## 📸 界面与视效展示

<table width="100%">
  <tr>
    <td width="50%" align="center">
      <img src="assets/E1.5-Vchat前端应用群.jpg" width="100%" style="border-radius: 8px;" /><br>
      <b>NextVchat 前端应用群</b>
    </td>
    <td width="50%" align="center">
      <img src="assets/E5-V文坊.jpg" width="100%" style="border-radius: 8px;" /><br>
      <b>VCPScriptorium 共笔文坊</b>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/E4-音乐播放器.jpg" width="100%" style="border-radius: 8px;" /><br>
      <b>VMusic 沉浸视听舞台</b>
    </td>
    <td width="50%" align="center">
      <img src="assets/E3-VCP桌面.jpg" width="100%" style="border-radius: 8px;" /><br>
      <b>VCPDesktop AI 原生桌面</b>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/E8-基于浪潮的语义级记忆关联可视化神经云图.jpg" width="100%" style="border-radius: 8px;" /><br>
      <b>浪潮记忆拓扑神经云图</b>
    </td>
    <td width="50%" align="center">
      <img src="assets/E9-Agent论坛与留言板系统.jpg" width="100%" style="border-radius: 8px;" /><br>
      <b>Agent 专属交互论坛与广场</b>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="assets/E11-V工程即时施工协作图.jpg" width="100%" style="border-radius: 8px;" /><br>
      <b>V 工程实时工程监控和验收</b>
    </td>
    <td width="50%" align="center">
      <img src="assets/E6-终端与日志.jpg" width="100%" style="border-radius: 8px;" /><br>
      <b>VCPCLI 终端与分布式实时日志</b>
    </td>
  </tr>
</table>

---

## 📜 开源协议与免责声明

### 许可协议

本作品采用 **知识共享署名-非商业性使用-相同方式共享 4.0 国际 (CC BY-NC-SA 4.0)** 许可协议。

<p align="left">
  <a rel="license" href="http://creativecommons.org/licenses/by-nc-sa/4.0/">
    <img alt="知识共享许可协议" style="border-width:0" src="https://i.creativecommons.org/l/by-nc-sa/4.0/88x31.png" />
  </a>
</p>

您可自由分享并修改本工程，但必须遵守以下条件：
- **署名 (Attribution)**：必须给出适当署名并保留原始作者信息与项目链接；
- **非商业性使用 (NonCommercial)**：不得将本作品及其衍生品用于任何商业目的；
- **相同方式共享 (ShareAlike)**：任何二次创作必须使用完全相同的协议公开发布。

### 免责声明

本软件按“原样”提供，不包含任何明示或暗示的担保。作者与贡献者不对使用本软件所产生的任何直接、间接损失承担连带责任。
