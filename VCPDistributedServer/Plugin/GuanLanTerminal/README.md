# 观澜 · A股智能投研终端（GuanLanTerminal）

> **版本**：`v5.3.0` ｜ **类型**：VCPChat 渲染层插件（`pluginType: "renderer"`） ｜ **作者**：观澜 & 冬竹子（翔）

遵循 VCPChat 标准渲染层插件规范，存放于 `VCPDistributedServer/Plugin/GuanLanTerminal/`，由 `VCPDistributedServer/frontend-plugin-loader.js` 按需加载，并统一受 **VCP 插件管理器 → 渲染层插件** 中央开关管制（`plugin-manifest.json` ↔ `plugin-manifest.json.block`）。**零修改 VCPChat 核心源码**。

## 1. 功能特性

启用后提供两处互补的三端同权投研与工作台体验（与 VCPToolBox 管理端及本地 `127.0.0.1:6088` 同权同步）：

1. **右侧栏主页「观澜看盘」实时脉冲卡**
   - 顶部显示大盘趋势与沪深300 / 上证实时涨跌、持仓总数与总盈亏（支持 `🙈` 一键打码隐藏总资产金额）。
   - **Pulse 后台心跳灯与最近内部唤醒动态**：实时呈现 `脉冲 25s`（快心跳）/ `60s`（慢呼吸）/ 休眠态（动态显示当前部署配置的 `agent_name`，而非写死角色名），并滚动透出最近一次后台静默唤醒与处理状态。
   - 持仓与买点五态动效分级提示：`❗ 触止损`、`✦ 达目标`、`! 近止损`、`↗ 冲目标`、`🎯 进买点区`；圆点采用纯几何居中定位，兼容深/浅主题及 `prefers-reduced-motion`。
   - 右上角提供 **`✦` 五态动效预览**（纯合成演示数据）、`↻` 强制刷新（穿透后端 15s 缓存）与一键打开独立终端按钮；点击任意持仓或买点行可深链直跳对应页签与个股详情抽屉（如 `?tab=real&drawer=600036`），窗口已打开时原地聚焦并无缝切换，不重复弹窗或整页重载。
2. **右侧栏「应用 → 观澜终端」独立原生窗口**
   - `1520 × 940` 独立原生窗口（保留系统标题栏与窗口控制），复用内置 `chart` 动态走势图标；离线随包内置 `Apache ECharts` 与 `TradingView Lightweight Charts`，不依赖 `6088` 网页或 `iframe`。
   - 涵盖 **9 大页签**（实盘指挥台含**当前买卖执行总表**与换股/持现/等额释现对比、GL-JCL 模拟实验室含**模拟盘自主执行作战板**、概率校准中心、市场雷达与双引擎选股漏斗、交易与复盘台账、**买卖策略与实证**大白话手册+三年回测、系统健康与监控、**观澜成长档案库**人话化错题本与实战家规库、**唤醒与规则工作台** Pulse/全内置投研日程中心/自定义任务/提示词工坊/中文执行足迹）及个股深度抽屉（日 K 线、Wilder RSI6、双口径资金流、多档本金含费整手算仓、生效退出计划与持仓生命周期）。
   - 内置「深空 / 赛博 / 浅色」三套主题，支持自定义本地静态图片或 MP4/WebM 动态背景；全局股票自动补全离线中文名称（未揭晓盲评封存包严格保持脱敏）。

## 2. 启停与前置条件

1. **后端（`VCPToolBox`）**
   - 启用 `Plugin/GuanLan/plugin-manifest.json` 并重启 `VCPToolBox`，挂载命名空间网关路由 `/api/plugins/GuanLan/api/*`（含只读行情/账本 `GET` 及工作台规则与成长档案受控 `POST`）。
2. **前端（`VCPChat`）**
   - 在设置中确认 `VCP Server URL` 与 `VCP API Key` 指向上述 `VCPToolBox`；
   - 打开 **VCP 插件管理器 → 渲染层插件**，开关 **「观澜 · A股智能投研终端」**（本质为 `plugin-manifest.json` 与 `plugin-manifest.json.block` 切换）；已载入会话内切回聊天主页或聚焦主窗口时自动热卸载/热重挂载（零改核心源码），仅从 `.block` 冷启动首次开启时需刷新/重启一次 `VCPChat`。

## 3. 安全边界与零闲置开销

- **子窗口严格隔离**：`window.html` 保持 `connect-src 'none'`，拿不到后端 `vcpApiKey`，也不直接发起外部 HTTP 请求；全部数据与工作台配置操作均经可信 `postMessage` 通道（`guanlan-terminal:req` / `guanlan-terminal:res`）交由宿主窗口中的 `plugin.js` 代理转发。
- **三端同权受控白名单与来源校验**：`plugin.js` 严格校验 `event.source` 为本插件打开且未关闭的终端窗口句柄，仅放行已登记的投研 `GET` 端点及工作台/成长档案受控 `POST` 端点（拒绝 `..`、锚点与未知路径；仍不提供任何真实券商下单或篡改真实资金账本的入口），携带 `Bearer vcpApiKey` 请求 `/api/plugins/GuanLan/api/*`（`redirect: 'error'`，兼容远程部署）。仅当后端为本机环回地址且返回 `404`（尚未重启挂载新路由）时，才平滑回落至 `http://127.0.0.1:6088/guanlan/api/*`；远程地址与 `401/403` 均不回落。
- **交易时段按需轮询与休眠守卫**：右栏卡片仅在 A 股交易时段（工作日 `09:25–11:35`、`12:58–15:05`，UTC+8）且卡片实际可见时每 `30s` 自动轮询，并在对话流结束 `2s` 后按需补刷；折叠/切页/隐藏窗口时暂停动画并停止请求，离线按 `30s → 60s → 120s → 240s → 300s` 指数退避。
- **可插拔零残留**：在插件管理器停用或移除 `VCPDistributedServer/Plugin/GuanLanTerminal/` 目录后，VCPChat 核心运行不受任何影响。

## 4. 目录结构

```text
VCPDistributedServer/Plugin/GuanLanTerminal/
├── plugin-manifest.json        # 插件清单（pluginType: "renderer"，根目录 bare 文件名）
├── plugin.js                   # 经典 IIFE 入口：数据模型、受控网关、窗口管理与右栏看盘/心跳卡
├── plugin.css                  # 右栏看盘卡片样式（五态动效、Pulse 心跳灯、明暗适配、休眠暂停）
├── README.md                   # 插件说明（本文件）
├── window.html                 # 独立投研终端窗口（CSP: connect-src 'none'）
├── app.js / styles.css         # 9 页签终端业务与三套主题样式（支持 postMessage 桥接与原地深链跳转）
├── ui_refresh.js               # 终端内按需刷新控制器
├── circuit-board*.svg / cyber-bg.jpg
└── vendor/                     # 离线图表库（Apache ECharts / Lightweight Charts）
```

## 5. 免责声明

本插件仅用于个人本地 A 股投研可视化与历史复盘记录，不构成任何投资建议，也不连接任何券商自动下单。与 VCP 官方无隶属关系。
