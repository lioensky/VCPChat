# VCPChat 图形启动器用户指南

工程全部启动入口与构建产物的权威分工见 [`project-entrypoints.md`](./project-entrypoints.md)，底层锁与就绪握手协议见 [`vcpchat-bootstrap-contracts.md`](./vcpchat-bootstrap-contracts.md)。本文档聚焦终端用户与桌面测试人员的图形化启动操作。

---

## 1. 跨平台图形启动入口

终端用户无需手动输入命令行，直接按操作系统运行 [`launchers/`](../launchers/) 目录下的图形启动器，或运行根目录便携式引导程序：

| 操作系统 / 场景 | 图形入口文件 | 行为说明 |
|---------------|------------|---------|
| Windows（源码检出） | [`launchers/VCPChat-Launcher.vbs`](../launchers/VCPChat-Launcher.vbs) | 无黑框拉起图形准备与受控启动流程 |
| Windows（便携引导包） | 仓库根目录 `VCPChat-Setup.exe`（由 `npm run installer:portable` 生成） | 免系统安装，双击即对当前目录执行环境检查并启动主程序 |
| macOS（源码检出通用） | [`launchers/VCPChat-Launcher.command`](../launchers/VCPChat-Launcher.command) | 双击校验运行时并启动图形引导或受控恢复流程 |
| macOS（已构建 Installer） | [`launchers/VCPChat-Setup.command`](../launchers/VCPChat-Setup.command) | 直接拉起本地已构建的 [`apps/bootstrap-installer/`](../apps/bootstrap-installer/) 独立 `.app` 引导器并注入当前源码根目录 |
| Linux（源码检出） | [`launchers/VCPChat-Launcher.sh`](../launchers/VCPChat-Launcher.sh) | 桌面或终端执行，打开图形准备与受控启动链路 |

---

## 2. 图形引导交互与自动交接流程

1. **打开欢迎页**：启动器通过 `--source-root` 将当前 VCPChat 仓库根目录传递给 [`apps/bootstrap-installer/`](../apps/bootstrap-installer/) 图形界面（采用 VCPChat Aero 视觉设计令牌）。
2. **只读预检与授权修复**：点击 **准备 VCPChat** 后，系统首先执行只读 `Doctor` 检查（Node.js 运行时、锁文件、`node_modules` 及原生模块匹配度）。若检测到缺失项，界面展示分阶段修复计划与可展开的实时进度明细；仅在用户明确点击确认修复后才执行依赖安装或重建。
3. **失败诊断兜底**：若网络或环境异常导致准备受阻，界面切入独立故障诊断页，支持一键重试或打开脱敏诊断记录（保存于独立 `bootstrap/diagnostics/*.json` 状态目录）。
4. **主窗口就绪自动退出**：环境检查通过后，启动器派生 VCPChat Electron 主进程，并在收到与本次 `operationId` 及派生 PID 严格匹配的 `ready` 回执后自动退出引导窗口。

---

## 3. 与开发者命令及传统脚本的协作关系

- **零侵入并存**：`launchers/*` 与 `apps/bootstrap-installer/` 保持与 `npm start`、`start.bat`、`启动Vchat.vbs` 等传统本地调试脚本互不改写、和平并存。
- **命令行受控入口**：偏好终端的开发者可直接运行 `npm run vcpchat`（[`scripts/vcpchat.mjs`](../scripts/vcpchat.mjs)）获得同等锁保护与诊断能力，或运行 `npm run vcpchat:ui` 打开独立恢复诊断面板（[`bootstrap/`](../bootstrap/)）。
- **源码检出前置依赖**：纯源码分发模式下，若宿主系统尚未安装 Node.js 或尚未构建本地引导器二进制，双击 `launchers/VCPChat-Launcher.*` 会弹出清晰的环境引导提示。
