# VCPHumanToolBox V2 · 人类工具箱与无头工作流观测舱

> VChat 原生 `utility` 独立子应用：零配置直连 VCPToolBox 同源插件契约（SSOT Catalog），统一 V6 超级渲染表面，以及 Agent 铸造 ⊥ 人类观测与断点重放（Pin-Data Replay）的无头工作流调优舱。

---

## 1. 架构定位（第一性原理重构）

HumanToolBox V2 遵循 **“做减法就是做加法 · 后端持有状态与契约真源 · 前端极致视图投影”** 的核心架构原则：

1. **原生受管子应用（告别独立 Electron 进程孤岛）**
   - 移除历史独立 `main.js`、`preload.js`、`package.json`、`start.bat`、`VCHB.lnk`。
   - 统一由主仓 `windowService`（`WINDOW_APP_IDS.HUMAN_TOOLBOX`）与角色预加载桥 `preloads/utility.js` + `preloads/api/humanToolbox.js` 毫秒级拉起或聚焦，天然共享窗口置顶钉、主题同步与安全外链守卫。
2. **后端单一事实源（零手写 `config.js` / 零正则猜参 `tool-manager.js`）**
   - 157+ 本地与分布式插件表单 100% 由后端 `GET /v1/human/catalog`（基于 `manifestContractCompiler` + `ETag 304` 缓存）实时生成。
   - **原生 JSON 类型保真**：`schema-form-builder.js` 按 JSON Schema 精确还原 `number`、`integer`、`boolean`、`object`、`array`，彻底终结 `FormData` 全转字符串的隐患。
   - **`maid` 双重语义精准分流**：普通工具自动隐藏 `maid` 并注入顶栏调用者身份；显式携带目标角色语义的记忆/日记类工具（`DailyNote`、`LightMemo`、`TopicSponsor`）保留独立目标输入框（必填预填可改，可选留空不乱塞）。
3. **五颗高价值交互珍珠无损承接**
   - **图像涂鸦画板与零膨胀传输**：`canvas-handler.js` + `canvas-editor.js` 编辑后的图像经 `ht:stage-temp-image` 内容寻址落盘为本地 `file://` URI，彻底告别多 MB Base64 撑爆请求体。
   - **多图拖拽排序**：`dynamic-image-handler.js` 自动挂载至多图数组与 `dynamicImages` 命令。
   - **生图提示词双语互译微胶囊**：多媒体分类下的 `prompt` 字段自动附带一键中英互译胶囊。
   - **长文本放大编辑**：全面挂载主仓共享 `VCPTextZoom`（`json` / `code` / `prose` 三态）。
   - **ComfyUI 专属模板抽屉**：点击 `ComfyUIGen` 操作栏按钮按需懒加载模板转换与连接配置抽屉。
4. **V6 超级渲染表面与 `tcr-*` 账本闭环**
   - `result-surface.js` 直接挂载主仓 `createDocumentContentSurface`（支持 GFM、代码高亮、KaTeX、Pele/Mermaid 图表与按需动画岛）与 `toolPayloadViewerCore` 大载荷分块检视器，一键穿透后端 SQLite `tcr-*` 原始调用账本。
   - 偏好与表单草稿独立存储于 `AppData/humantoolbox-prefs.json`，**零写入** `AppData/settings.json`。
5. **无头工作流观测与断点调优舱（Workflows App View & SVG Lens View）**
   - 告别旧版 700KB 第三方手拖面条连线编辑器；工作流拓扑执行、分支剪枝、重试降级与 `wfr-*` 持久化全部收归后端 `modules/workflowEngine.js`（Agent 可通过 `WorkflowManager` 元插件直接创建、校验或从 `tcr-*` 历史提炼）。
   - 前端提供极简微应用表单（**App View**）与纯 SVG 自动分层拓扑镜（**Lens View**），经 SSE 实时投影节点状态呼吸灯，支持点选节点微调参数及 **Pin-Data (`tcr-*`) 断点钉住增量重跑**，关窗不中断后端执行。

---

## 2. 目录结构

```
VCPHumanToolBox/
├── index.html                          # 子应用页面骨架（工具甲板 / 工作流舱 / 执行账本）
├── style.css                           # 自适应明暗主题的工作台与 SVG 拓扑镜样式
├── renderer.js                         # 主协调器（同步 Catalog、路由三主视图、身份与偏好管理）
├── renderer_modules/
│   ├── preferences-store.js            # AppData/humantoolbox-prefs.json 隔离偏好与草稿存储
│   ├── schema-form-builder.js          # JSON Schema -> DOM 表单编译器与原生类型还原引擎
│   ├── result-surface.js               # V6 documentContentSurface + 多模态画廊 + tcr-* 检视模态框
│   ├── workflow-lens.js                # 纯 SVG 自动分层 DAG 拓扑镜与贝塞尔流光连线渲染器
│   ├── workflow-panel.js               # 工作流 App View / Lens View、SSE 投影与 Pin-Data 调优舱
│   └── ui/
│       ├── canvas-editor.js            # 图像涂鸦标注画板
│       ├── canvas-handler.js           # 图片拖拽、剪贴板粘贴与预览组件
│       └── dynamic-image-handler.js    # 多图拖拽增删与重排组件
└── ComfyUImodules/                     # ComfyUIGen 按需懒加载模板管理抽屉
```

---

## 3. IPC 契约（`preloads/api/humanToolbox.js` -> `modules/ipc/humanToolboxHandlers.js`）

所有通道均绑定于 `utility` 角色预加载桥（`window.utilityAPI`）：

- **偏好与窗口协同**：`htLoadPrefs`, `htSavePrefs`, `htOpenPluginManager`
- **同源目录与单工具执行**：`htFetchCatalog`（支持 `If-None-Match` 304 缓存）, `htExecuteTool`（`?envelope=normalized`）, `htQueryRecords`, `htGetRecordDetail`
- **多媒体辅助**：`htStageTempImage`（SHA-256 去重暂存转 `file://`）, `htTranslatePrompt`, `htCopyImage`, `htSaveImageAs`
- **工作流与 SSE 视图流**：`htListWorkflows`, `htGetWorkflow`, `htSaveWorkflow`, `htDeleteWorkflow`, `htStartWorkflowRun`, `htCancelWorkflowRun`, `htGetWorkflowRun`, `onHtWorkflowEvent`
- **ComfyUI 模板桥**：`htComfyGetConfig`, `htComfySaveConfig`, `htComfyGetWorkflows`, `htComfyReadWorkflow`, `htComfySaveWorkflow`, `htComfyDeleteWorkflow`, `htComfyImportWorkflow`, `htComfyValidateWorkflow`, `onHtComfyWorkflowsChanged`
