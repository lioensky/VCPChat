# VCPChat 工程入口与发布面权威地图

本文档定义 VCPChat 仓库启动、环境自检修复、日常调试与便携包构建的权威入口矩阵，并对应 [`scripts/check-release-surface.mjs`](../scripts/check-release-surface.mjs) 发布面校验门禁。

---

## 1. 推荐启动与校验路径

| 目标受众 | 权威入口 | 核心用途 | 发布面状态 |
|---------|---------|---------|-----------|
| 终端用户（源码检出图形启动） | [`launchers/VCPChat-Launcher.vbs`](../launchers/VCPChat-Launcher.vbs)（Windows）、[`launchers/VCPChat-Launcher.command`](../launchers/VCPChat-Launcher.command)（macOS）、[`launchers/VCPChat-Launcher.sh`](../launchers/VCPChat-Launcher.sh)（Linux） | 拉起当前源码工作区的图形化环境准备、依赖诊断修复与受控启动流程（用户指南见 [`vcpchat-launcher-user-guide.md`](./vcpchat-launcher-user-guide.md)） | 官方支持源码启动器 |
| 终端用户（macOS 已构建安装器直启） | [`launchers/VCPChat-Setup.command`](../launchers/VCPChat-Setup.command) | 在已构建本地 Tauri Setup 产物后，直接以 `--source-root` 打开独立图形引导器 | 官方支持 macOS 快捷入口 |
| 终端用户（Windows 便携式引导器） | `npm run installer:portable` → 仓库根目录 `VCPChat-Setup.exe` | 免系统级安装的便携式图形引导程序，双击后校验/准备当前目录环境并拉起 VCPChat | 官方支持 Windows 便携交付物 |
| 开发者（受控 CLI 启动） | `npm run vcpchat`（[`scripts/vcpchat.mjs`](../scripts/vcpchat.mjs)） | 执行只读 `Doctor` 诊断，按需在显式确认下修复环境，随后受控拉起主应用并校验 `ready` 回执 | 官方支持开发者 CLI |
| 开发者（只读健康自检） | `npm run doctor`（[`scripts/vcpchat-doctor.mjs`](../scripts/vcpchat-doctor.mjs)） | 输出结构化运行时、依赖与原生模块完整性诊断报告 | 官方支持诊断命令 |
| 开发者（直连 Electron 调试） | `npm start` | 直接运行宿主 Electron 进程，保留传统热调试行为 | 本地开发兼容入口 |
| CI / 发布面门禁校验 | `npm run check:release-surface`（[`scripts/check-release-surface.mjs`](../scripts/check-release-surface.mjs)） | 校验必需启动脚本、锁文件、Tauri 便携目标配置、图标资产与工作区洁净度 | 必过发布门禁 |

---

## 2. 模块与产物权责边界

- **独立 Tauri 图形引导器（[`apps/bootstrap-installer/`](../apps/bootstrap-installer/)）**：承载跨平台图形化 Setup 应用。根据 [`apps/bootstrap-installer/src-tauri/tauri.conf.json`](../apps/bootstrap-installer/src-tauri/tauri.conf.json) 与发布门禁约束，其 Tauri `bundle.targets` 固定为单一便携 `"app"` 目标，通过 [`scripts/package-portable-installer.mjs`](../scripts/package-portable-installer.mjs)（`npm run installer:portable`）在仓库根目录产出免安装的 `VCPChat-Setup.exe`。
- **Electron 桌面主应用（[`main.js`](../main.js)、[`renderer.js`](../renderer.js)、根 [`package.json`](../package.json)）**：承载 VCPChat 主窗口、插件 Loader、工作区侧栏与子应用运行时。根 `package.json` 中的 `npm run pack` 生成 `dist/` 解包验证目录；根 `electron-builder` 配置保留给桌面主程序打包验证，与 Tauri 便携引导器的交付契约相互独立。
- **受控启动状态机（[`scripts/vcpchat.mjs`](../scripts/vcpchat.mjs) 与 [`scripts/vcpchat-dev-launcher.mjs`](../scripts/vcpchat-dev-launcher.mjs)）**：管理跨进程操作锁、环境诊断授权修复与 Electron `ready-<operationId>.json` 握手协议（协议契约详见 [`vcpchat-bootstrap-contracts.md`](./vcpchat-bootstrap-contracts.md)）。
- **恢复诊断界面（[`bootstrap/`](../bootstrap/)）**：提供独立上下文隔离的故障恢复与日志导出 UI（`npm run vcpchat:ui`），作为诊断兜底通道保留。
- **传统本地脚本兼容层**：根目录 `start.bat`、`start debug.bat`、`启动Vchat.vbs`、`启动全部.vbs`、`start-desktop.vbs`、`start-rag-observer.vbs` 保留供本地开发快捷方式兼容使用；正式发布验收统一采信 `launchers/*` 与 `VCPChat-Setup.exe` 托管路径。

---

## 3. 构建产物与门禁核验矩阵

| 产物类型 | 构建命令 | 产物位置 | 配套验收命令 |
|---------|---------|---------|-------------|
| Tauri 便携式引导器 | `npm run installer:portable` | 仓库根目录 `VCPChat-Setup.exe` | `npm run check:release-surface` |
| Tauri 引导器类型与前端构建 | `npm run installer:typecheck` / `npm run installer:build` | `apps/bootstrap-installer/` | `npm run check:release-surface` |
| Electron 解包运行目录 | `npm run pack` | `dist/` | `npm run test:packed-install` |
| 离线 Web Awesome 运行时闭包 | `npm run pack:check` | `vendor/webawesome-runtime/` | `npm run pack:check` |

本地构建生成的 `node_modules/`、`dist/`、`apps/bootstrap-installer/src-tauri/target/`、`VCPChat-Setup.exe`、运行日志及用户数据目录均属于本地构建或运行期产物，保持在版本控制提交树之外（`check:release-surface` 会对残留构建目录输出告警提示）。

---

## 4. Windows 标准验收顺序

1. 在干净源码检出目录双击运行 [`launchers/VCPChat-Launcher.vbs`](../launchers/VCPChat-Launcher.vbs)。
2. 在图形引导欢迎页触发准备流程，依次观察初始 `Doctor` 诊断、依赖补齐、原生模块对齐与终态 `Doctor` 校验。
3. 确认主窗口完成本次 `operationId` 绑定的 `ready` 握手后，图形引导窗口自动平滑退出。
4. 运行 `npm run installer:portable` 后双击根目录 `VCPChat-Setup.exe`，验证免安装便携启动闭环。
5. 将非阻塞提示项（`warn`）与阻塞级错误（`fail`）分栏归档核验。
