# 业务子应用表面策略与运行时隔离边界

> 定位：主窗口 VCPUI / Web Awesome 运行时与独立/内嵌业务子应用之间的中央启用策略及架构边界。<br>
> 代码真源：`modules/ui-system/ui-surface-policy.js` · `scripts/check-ui-applications.mjs` · `modules/services/windowService.js`

---

## 1. 中央启用清单策略（`ACTIVE_NEXT_UI_SURFACES`）

主窗口采用 VCPUI、UIUX 与 Web Awesome 离线内核并不意味着所有业务子应用被动共享同一套 DOM 运行时。`modules/ui-system/ui-surface-policy.js` 定义了子页面启用白名单：

```js
const ACTIVE_NEXT_UI_SURFACES = Object.freeze([]);
```

- **主窗口专属启用面**：主窗口 Next Shell（13 控制器）、工作区右栏（Side Pane）、外观工作台（`AppearanceStudio`）以及主渲染器内的全局设置/侧栏设置（Schema M4/M5 + UIUX）使用新版设计系统表面。
- **子应用运行时零传染**：`ACTIVE_NEXT_UI_SURFACES` 当前保持为空数组。主窗口外观与设置不会向内嵌 `WebContentsView` 或独立 `BrowserWindow` 广播布局换壳事件，也不在子页面中保留休眠的实验引导脚本。
- **硬性隔离门禁**：`scripts/check-ui-applications.mjs` 扫描 `main.html` 及核心业务子应用目录，强制校验业务源码 **零直接 `<wa-*>` 标签、零裸 `--wa-*` 令牌、零公共 CDN 外链、零越界 `::part()` 选择器**（所有 Shadow Part 样式仅允许登记在 `styles/ui-system/webawesome-adapter.css`）。

---

## 2. 独立与内嵌业务子应用全景台账

仓库内的业务子应用统一由 `modules/services/windowService.js`（`modules/services/windowAppIds.js`）或 `EmbeddedAppController`（原生 `WebContentsView` 标签宿主）拉起，按自身领域需求采用独立原生前端栈或主仓共享渲染能力，不直接耦合主窗口 Web Awesome 运行时：

### 2.1 `VCPHumanToolBox` V2（原生 `utility` 受管子应用）

`VCPHumanToolBox/` 并非历史遗留静态页面，而是已完成第一性原理重构的 **V2 人类工具箱与无头工作流观测舱**（详阅 `VCPHumanToolBox/README.md`）：

- **受管宿主与角色化预加载**：清退早期独立 Electron 进程孤岛，统一由 `windowService`（`WINDOW_APP_IDS.HUMAN_TOOLBOX`）配合 `preloads/utility.js`、`preloads/api/humanToolbox.js` 与 `modules/ipc/humanToolboxHandlers.js` 托管，天然共享窗口置顶钉、明暗主题同步与安全外链守卫。
- **后端契约单真源表单编译**：通过 VCPToolBox 独立信任端口 `GET /v1/human/catalog`（支持 `ETag 304` 协商缓存）实时获取插件契约，由 `VCPHumanToolBox/renderer_modules/schema-form-builder.js` 动态编译三态布尔卡片、枚举分段胶囊、数值校验、JSON 编辑器、图像涂鸦暂存（SHA-256 去重落盘转 `file://`）及多图拖拽排序控件。
- **共享 V6 文档渲染与工作流拓扑镜**：`VCPHumanToolBox/renderer_modules/result-surface.js` 直接复用主仓 `modules/renderer/documentContentSurface.js`（`createDocumentContentSurface`）与 `modules/renderer/toolPayloadViewerCore.js` 渲染富文本结果并穿透 `tcr-*` 调用账本；`VCPHumanToolBox/renderer_modules/workflow-panel.js` 与 `VCPHumanToolBox/renderer_modules/workflow-lens.js` 提供无头工作流 App View 与纯 SVG 自动分层 DAG 拓扑镜（支持 SSE 实时流与离线 `wfr-*.json` 快照恒等水合及 Pin-Data 断点重放）；用户偏好独立存储于 `AppData/humantoolbox-prefs.json`（`VCPHumanToolBox/renderer_modules/preferences-store.js`），零触碰全局 `settings.json`。

### 2.2 专项领域工作台与经典业务子应用目录

| 子应用类别 | 仓库目录与模块位置 | 宿主形态与边界说明 |
|---|---|---|
| `check-ui-applications` 门禁受检业务目录 | `Notemodules/`（笔记 / 便签）、`Translatormodules/`（翻译）、`Logmodules/`（日志）、`PluginManagerModules/`（插件管理）、`Agenttaskmodules/`（任务）、`Memomodules/`（记忆）、`Forummodules/`（论坛）、`Canvasmodules/`（协同画布）、`Dicemodules/`（骰子）、`RAGmodules/`（RAG 观察器）、`VCPHumanToolBox/`、`VchatManager/` | 均严守零 `<wa-*>` / 零公共 CDN 门禁；支持按配置在独立窗口或主窗口内嵌 `WebContentsView` 标签页中稳定运行 |
| 深度自演进专项领域子应用 | `ProjectForgemodules/`（代码锻造台）、`TopicLibrarymodules/`（话题图书馆）、`Scholarmodules/` + `modules/scholar/`（V-Scholar 学术工作台）、`ScriptoriumModules/` + `modules/scriptorium/`（文坊 / DOCX 与排版工作台）、`Mijiamodules/`（米家本地控制）、`Musicmodules/`（音乐舞台）、`Chartmodules/`（持久图表工作台）、`Themesmodules/`（主题商店）、`Gamemodules/`（游戏大厅）、`Newsmodules/`（资讯）、`Loommodules/` + `modules/loom/`（Loom 织机）、`DeskPetmodules/` + `modules/deskpet/`（Live2D 桌宠）、`Desktopmodules/`（VDesktop 桌面平台）、`Voicechatmodules/`（语音通话）、`modules/warpedFieldAtlas/`（曲率场图谱） | 各自拥有独立领域状态机、专用角色化 `preloads/` 桥与主进程 `modules/ipc/*Handlers.js`，通过 `windowService` 或启动台统一调度，不依赖主窗口 Next Shell DOM |

---

## 3. 子页面接入 `ACTIVE_NEXT_UI_SURFACES` 的准入门槛

未来若需将某一业务子应用正式迁入 `VCPUI` Integrated App Shell，必须在独立变更中同时满足以下五项门禁，严禁合入半成品或休眠代码：

1. 核心业务闭环、异常恢复、反复开关以及独立窗口 / 内嵌标签双模式全部验证通过。
2. 状态与事件监听纳入确定性生命周期管理，不依赖旧 DOM 偶然加载顺序，无重复监听器或双份状态源。
3. 真实 Electron 功能冒烟、窄窗口重排与明暗主题视觉审查在当前提交全部通过。
4. 销毁与卸载对称释放全部作用域资源。
5. 将页面路径显式登记至 `modules/ui-system/ui-surface-policy.js` 的 `ACTIVE_NEXT_UI_SURFACES`，并同步更新结构门禁与 Electron 自动化测试。

---

## 4. 验证命令

```powershell
npm run check:ui-applications
npm run check:ui-system
npm run test:electron-ui-apps
```

> 历史演进与早期规划归档见 [`./施工图/界面系统设置与渲染/next-ui-development-roadmap.md`](./施工图/界面系统设置与渲染/next-ui-development-roadmap.md)。
