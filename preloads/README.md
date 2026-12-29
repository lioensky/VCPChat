# preloads

渲染进程通过本目录向页面安全暴露主进程 IPC 能力。角色窗口采用「一个领域一个声明文件」的注册表架构；独立专用窗口使用各自最小权限的专用 preload 脚本。

## 1. 目录结构

```text
preloads/
  chat.js / utility.js / desktop.js   角色 preload 入口：调用 core/expose.js 按角色暴露全局 API
  core/
    define.js                         invoke / send / on / onArgs / onSignal / custom 声明原语
    registry.js                       纯 Node 注册表：扫描 preloads/api/*.js 与 modules/*/preloadApi.js，校验重名与角色
    expose.js                         结合 contextBridge 按角色暴露真实函数与权限隔离桩
  behaviors/
    embeddedSurface.js                内嵌子应用外观与宿主表面行为（非 IPC）
    pinButton.js                      窗口置顶按钮 DOM 行为（非 IPC）
  api/*.js                            39 个核心领域 IPC 声明文件（API 名 → IPC 通道 → 可见角色）
  chart.js                            持久图表窗口专用 preload
  docx.js                             共笔文坊（Scriptorium / DOCX）窗口专用 preload
  loom.js                             VCPLoom 应用管理器窗口专用 preload
  loom-page.js                        VCPLoom 页面视图专用 preload（移动端 Profile 环境适配）
  scholar.js                          学术专栏（V-Scholar）窗口专用 preload
  shield.js                           Loom Shield 防护视图专用 preload
  topic-library.js                    话题库（Topic Library）窗口专用 preload
  voice-input-capture.js              语音输入焦点捕获窗口专用 preload
```

根目录的 `preload.js` 仅为向后兼容保留的弃用垫片（打印告警并转发至 `preloads/utility.js`）；新窗口一律通过 `modules/services/preloadPaths.js` 或显式指向 `preloads/<名称>.js` 加载。

## 2. 角色入口与页面全局对象

| 角色脚本 | 适用窗口 | 页面主对象 |
|---|---|---|
| `preloads/chat.js` | 主聊天窗口、划词助手、语音聊天 | `chatAPI` |
| `preloads/utility.js` | 笔记、音乐、画布、主题、翻译、骰子、RAG、论坛、施工台、人类工具箱等工具子窗口 | `utilityAPI` |
| `preloads/desktop.js` | VCP 桌面（Desktop） | `desktopAPI` |

三个角色均额外暴露 `electronPath` 与兼容层 `electronAPI`：`electronAPI` 中对当前角色可见的条目绑定真实函数，其余条目替换为权限隔离桩（调用时输出 `权限已隔离: <名称>`）。

## 3. 专用窗口 Preload 清单（8 个）

以下专用 preload 不走 `preloads/core/registry.js`，直接按单窗口最小权限调用 `contextBridge`：

| 脚本 | 服务窗口 / 视图 | 暴露全局对象 / 行为 |
|---|---|---|
| `preloads/chart.js` | 持久图表窗口 | `chartAPI` |
| `preloads/docx.js` | 共笔文坊（Scriptorium）窗口 | `scriptoriumAPI`（兼暴露兼容别名 `docxAPI`）及窗口文件拖放打开拦截 |
| `preloads/loom.js` | VCPLoom 应用管理窗口 | `loomAPI` |
| `preloads/loom-page.js` | VCPLoom 承载页面视图 | 按 `--loom-page-profile=mobile` 在主世界注入移动端 `userAgentData`、屏幕尺寸与触控特征 |
| `preloads/scholar.js` | 学术专栏（V-Scholar）窗口 | `scholar`（统一封装 `scholar:request` 方法集与本地标签/主题监听） |
| `preloads/shield.js` | Loom Shield 防护视图 | 校验 URL 查询参数 `loom-shield:<id>` 后暴露 `shield(op, data)` |
| `preloads/topic-library.js` | 话题库（Topic Library）窗口 | `topicLibrary` |
| `preloads/voice-input-capture.js` | 语音输入焦点捕获窗口 | `voiceCaptureAPI` |

## 4. 角色领域模块清单

`preloads/core/registry.js` 按字典序自动合并两处声明：

1. **核心领域（`preloads/api/*.js`，共 39 个）**：
   - 会话与聊天核心：`agents.js`、`chat.js`、`groupChat.js`、`sideChat.js`、`flowlock.js`、`tavern.js`、`prompts.js`、`modelTrajectory.js`、`state.js`
   - 工作区、工程与终端：`workspaces.js`、`projectForge.js`、`files.js`、`terminal.js`、`canvas.js`
   - 工具箱、知识与内置子应用：`humanToolbox.js`、`rag.js`、`memo.js`、`notes.js`、`forum.js`、`loom.js`、`chartEmbed.js`、`dice.js`、`game.js`、`mijia.js`、`askNova.js`
   - 媒体、语音与个性化：`music.js`、`voice.js`、`localStt.js`、`emoticons.js`、`theme.js`
   - 窗口、宿主与基础设施：`window.js`、`settings.js`、`desktop.js`、`embeddedApps.js`、`browser.js`、`plugins.js`、`features.js`、`vcpLog.js`、`assistant.js`
2. **可选功能自带领域（`modules/<功能>/preloadApi.js`，共 3 个）**：
   - `modules/deskpet/preloadApi.js`（领域名 `deskpet`）
   - `modules/messageImage/preloadApi.js`（领域名 `messageImage`）
   - `modules/warpedFieldAtlas/preloadApi.js`（领域名 `warpedFieldAtlas`）

   删掉可选功能目录或通过 `modules/appFeatures.js`（`feature.json`）停用某项功能时，`skipFeatures` 会自动跳过对应 `preloadApi.js`，无需修改核心注册表。

## 5. 新增 API 与领域规范

在对应领域文件的 `api` 对象内新增条目即可，无需手工改注册表：

```js
// 示例：在对应领域文件 api 对象中声明
musicSetSpeed: invoke('music-set-speed', 'speed'),
```

- **声明原语**（`preloads/core/define.js`）：请求-响应用 `invoke`，单向通知用 `send`，主进程推送事件用 `on` / `onArgs` / `onSignal`。
- **参数转发**：字符串参数名既作文档又决定按位置转发的参数个数；需要默认值或重组参数时传入映射函数，如 `invoke('workspaces:add', (dirPath, alias = '') => [dirPath, alias])`。
- **角色与结果链式修饰**：条目可见角色与文件默认 `roles` 不同时链式调用 `.roles('chat', 'utility')`；需转换返回值时调用 `.mapResult(result => ...)`；复杂场景使用 `custom(kind, channel, ctx => fn)`（参考 `preloads/api/window.js` 的 `closeWindow`）。
- **主进程对齐**：主进程照常在 `modules/ipc/*Handlers.js` 注册 `ipcMain.handle` / `ipcMain.on`，并在领域文件头部 `handlers` 数组注明对应主进程文件路径。

## 6. 架构约束与自动化校验

- **沙箱要求**：加载角色 preload 的 `BrowserWindow` 必须配置 `sandbox: false`（以便 preload 内 `require` 本地模块），同时保持 `contextIsolation: true` 与 `nodeIntegration: false`。`tests/preload-registry.test.js` 对窗口配置实施静态门禁，新增窗口时须同步更新其清单。
- **全局唯一命名**：所有角色领域内的 API 名全局唯一，重名、非法角色或非 `ApiEntry` 条目会在 preload 启动加载时立即抛错。
- **机器自省接口**：测试、文档与契约扫描脚本（如 `scripts/build-chat-event-graph.mjs`）统一调用 `require('./preloads/core/registry').describeApis()` 获取 `{ name, domain, where, kind, channel, roles }` 元数据，禁止用正则硬扫 preload 源码。
- **专用窗口实机隔离测试**：`npm run test:dedicated-preload`（`scripts/test-dedicated-preload-electron.mjs`）启动独立隐藏 Electron 进程与临时数据目录，验证 `chart`、`docx`、`loom` 专用 preload 的真实 `contextBridge` 暴露、IPC 参数/载荷及同回调重复订阅独立解绑（详见 [../docs/contracts/README.md](../docs/contracts/README.md)）。