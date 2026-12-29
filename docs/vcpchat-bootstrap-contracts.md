# VCPChat 托管启动与 Bootstrap 协议契约

本文档定义 VCPChat 受控启动链（[`scripts/vcpchat.mjs`](../scripts/vcpchat.mjs)、[`scripts/vcpchat-doctor.mjs`](../scripts/vcpchat-doctor.mjs)、[`scripts/vcpchat-dev-launcher.mjs`](../scripts/vcpchat-dev-launcher.mjs)、[`bootstrap/`](../bootstrap/) 与独立 Tauri 引导器 [`apps/bootstrap-installer/`](../apps/bootstrap-installer/)）共享的状态目录、跨进程互斥锁、就绪回执与诊断报告契约。工程入口全景见 [`project-entrypoints.md`](./project-entrypoints.md)，早期演进设计存档见 [`./施工图/施工台子应用与启动器/vcpchat-managed-launch-architecture.md`](./施工图/施工台子应用与启动器/vcpchat-managed-launch-architecture.md)。

---

## 1. 职责边界与分层协同

1. **受控启动核心（`scripts/vcpchat.mjs` + `scripts/vcpchat-dev-launcher.mjs`）**：负责运行期只读诊断、跨进程启动/修复互斥锁管理、Electron 主进程派生、`ready-<operationId>.json` 握手核验以及脱敏故障快照落盘。
2. **独立 Tauri 图形引导层（[`apps/bootstrap-installer/`](../apps/bootstrap-installer/)）**：通过 `--source-root <repoRoot>` 绑定目标 VCPChat 源码目录，在图形界面内驱动 `Doctor` 预检、用户显式授权后的阶段化依赖/原生模块修复（消费结构化 NDJSON 进度帧）及最终主程序交接，自身渲染层保持与包管理器 Shell 权限隔离。
3. **状态存储隔离**：Bootstrap 状态目录与 VCPChat 业务 `AppData` 物理分离；用户聊天记录、助手配置、插件目录与全局设置均保持只读不受启动器改动。
4. **传统直启兼容**：主应用窗口仍由 [`main.js`](../main.js) 承载；`npm start`、`start.bat`、`start debug.bat` 及既有 VBS 快捷脚本按原路径直启 Electron，与 Bootstrap 状态锁互不干扰。

---

## 2. 独立状态目录布局

状态根目录支持通过环境变量 `VCPCHAT_STATE_DIR` 显式覆盖，各平台默认路径如下：

- **Windows**：`%LOCALAPPDATA%/VCPChat/bootstrap`
- **macOS**：`~/Library/Application Support/VCPChat/bootstrap`
- **Linux**：`$XDG_STATE_HOME/vcpchat/bootstrap`（未设置时回退至 `~/.local/state/vcpchat/bootstrap`）

目录内仅维护三类结构化状态文件：

- `operation.lock`：当前启动或受控修复操作的跨进程所有权锁。
- `ready-<operationId>.json`：与单次启动 `operationId` 绑定的主窗口就绪回执。
- `diagnostics/*.json`：自动剥离敏感环境变量与个人密钥后的启动诊断快照。

---

## 3. 核心 JSON Schema 契约

### 3.1 `Operation Lock` Schema v1（`operation.lock`）

```json
{
  "schemaVersion": 1,
  "operationId": "vcpchat-...",
  "pid": 1234,
  "parentPid": 1200,
  "kind": "managed-launch",
  "targetRevision": "optional git sha",
  "startedAt": "ISO-8601",
  "stage": "validating"
}
```

- **活性判定**：仅当 `pid` 进程存活且锁时长处于有效窗口内时判定为 `busy`；文件损坏、进程已退出或超龄锁均归类为 `stale`，启动器记录诊断快照后安全接管。
- **所有权释放**：释放锁时严格比对当前进程持有的 `operationId`，确保晚到的清理动作绝不误删新实例已取得的锁。

### 3.2 `Ready` Schema v1（`ready-<operationId>.json`）

```json
{
  "schemaVersion": 1,
  "operationId": "vcpchat-...",
  "pid": 5678,
  "buildId": "optional revision",
  "readyAt": "ISO-8601",
  "checks": {
    "mainWindow": "ready",
    "preload": "ready",
    "renderer": "ready"
  }
}
```

- **握手验收**：启动器仅采信文件名与载荷内 `operationId` 完全一致、`pid` 与本次派生 Electron 进程一致且三项检查均为 `"ready"` 的回执。
- **单实例委托终态**：当 Electron 单实例锁将启动请求转交已运行的主实例时，采信同一派生 `pid` 写出的 `"mainWindow": "delegated"` 合法终态。传统 `.vcp_ready` 标记继续服务于 `NativeSplash` 启动画面，与托管启动器的 `operationId` 契约相互独立。

### 3.3 `Doctor Report` Schema v1

```json
{
  "schemaVersion": 1,
  "ok": true,
  "generatedAt": "ISO-8601",
  "projectRoot": "/absolute/path",
  "platform": "win32",
  "arch": "x64",
  "checks": [],
  "summary": { "pass": 0, "warn": 0, "fail": 0, "skip": 0 }
}
```

- 每条检查项包含稳定标识符 `id`、状态枚举 `status`（`pass` / `warn` / `fail` / `skip`）、可读说明 `message` 及失败错误码 `code`。
- `npm run doctor` 默认保持纯只读检查；传入 `--json` 时标准输出仅打印纯净 JSON 报告，辅助日志写入标准错误流。

---

## 4. 受控启动成功判定与授权修复门禁

1. **受控启动六项完备条件**：
   - `Doctor` 报告无阻塞级失败（`summary.fail === 0`）；
   - 成功取得本次 `operation.lock`；
   - 从工程本地 Electron 可执行文件成功派生主进程；
   - 主渲染进程完成初始化并写出匹配本次 `operationId` 的 `Ready` 记录；
   - `Ready` 记录中的 `pid` 与派生进程 `pid` 一致；
   - 等待就绪期间子进程保持存活未异常退出。
2. **显式授权修复原则**：启动超时、子进程提前退出或预检失败均会落盘诊断文件并以非零状态码返回；环境修复（如 `npm run repair:managed` 或 Tauri Setup 界面内的修复动作）仅在传入 `--apply --yes` 或经用户在图形界面点击确认后执行，并使用 `managed-*` 操作锁全程保护。
3. **恢复面板隔离**：[`bootstrap/`](../bootstrap/) 恢复 UI 采用独立 `preload` 与 `contextIsolation`，专注呈现结构化诊断与修复控制，不加载主应用业务插件。
