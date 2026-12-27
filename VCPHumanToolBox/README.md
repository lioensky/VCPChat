# VCPHumanToolBox V2 · 人类工具箱与无头工作流观测舱

> VChat 原生 `utility` 受管子应用：零配置直连 VCPToolBox 同源插件契约（SSOT Catalog），统一挂载 V6 超级渲染表面，并提供「Agent 铸造 ⊥ 后端确定性调度 ⊥ 人类观测与断点重放（Pin-Data Replay）」的无头工作流调优舱。

---

## 1. 架构定位（第一性原理重构）

HumanToolBox V2 遵循 **“做减法就是做加法 · 后端持有状态与契约真源 · 前端极致视图投影”** 的核心架构原则：

1. **原生受管子应用（清退独立 Electron 进程孤岛）**
   - 物理移除历史独立 `main.js`、`preload.js`、`package.json`、`start.bat`、`VCHB.lnk`。
   - 统一由主仓 `windowService`（`WINDOW_APP_IDS.HUMAN_TOOLBOX`）与角色预加载桥 `preloads/utility.js` + `preloads/api/humanToolbox.js` 毫秒级拉起或聚焦，天然共享窗口置顶钉、明暗主题同步与安全外链守卫。
2. **后端单一事实源（零手写 `config.js` / 零正则猜参 `tool-manager.js`）**
   - 全量本地与分布式插件表单 100% 由后端 `GET /v1/human/catalog`（基于 `manifestContractCompiler` + `ETag 304` 协商缓存）实时生成。
   - **递归 Schema 原生类型保真**：`schema-form-builder.js` 支持三态布尔下拉、数组/嵌套对象递归校验与可空枚举，精确输出 `number`、`integer`、`boolean`、`object`、`array`，彻底终结 `FormData` 全转字符串的失真。
   - **`maid` 双重语义精准分流**：普通工具自动隐藏 `maid` 并注入顶栏调用者身份；显式携带业务目标角色语义的记忆/日记/话题工具（`DailyNote`、`LightMemo`、`TopicMemo`、`TopicSponsor` 等）保留独立目标角色输入框（必填预填可改，可选留空不乱塞）。
3. **五颗高价值交互珍珠无损承接**
   - **图像涂鸦画板与内容寻址暂存**：`canvas-handler.js` + `canvas-editor.js` 编辑后的图像经 `ht:stage-temp-image` 以 SHA-256 去重落盘为本地 `file://` URI，避免多 MB Base64 膨胀请求体。
   - **多图拖拽排序**：`dynamic-image-handler.js` 自动挂载至多图数组与 `dynamicImages` 命令。
   - **生图提示词双语互译微胶囊**：多媒体分类下的 `prompt` 字段自动附带一键中英互译胶囊。
   - **长文本放大编辑**：全面挂载主仓共享 `VCPTextZoom`（`json` / `code` / `prose` 三态）。
   - **ComfyUI 专属模板抽屉**：在 `ComfyUIGen` 详情页操作栏按需懒加载模板转换与连接配置抽屉。
4. **V6 超级渲染表面与 `tcr-*` 账本闭环**
   - `result-surface.js` 直接挂载主仓 `createDocumentContentSurface`（支持 GFM、代码高亮、KaTeX、Pele/Mermaid 图表与按需动画岛）与 `toolPayloadViewerCore` 大载荷分块检视器，自动识别纯 JSON 回执防 Markdown 缩进撕裂，并支持一键穿透后端 SQLite `tcr-*` 原始调用账本与参数回填。
   - 偏好与表单草稿经主进程串行原子队列写入 `AppData/humantoolbox-prefs.json`，**零触碰** `AppData/settings.json`。
5. **无头工作流观测与断点调优舱（App View & 纯 SVG Lens View）**
   - 清退旧版 700KB 第三方手拖连线编辑器；工作流拓扑执行、条件剪枝、指数退避重试、多级备用降级与 `wfr-*` 快照持久化全部收归后端 `modules/workflowEngine.js`（Agent 可通过 `WorkflowManager` 元插件直接创建、校验或从 `tcr-*` 历史提炼）。
   - 前端提供极简微应用输入表单（**App View**）与纯 SVG 自动分层拓扑镜（**Lens View**），经 WHATWG 标准 SSE（兼容 `LF` / `CRLF` / `CR` 分帧与异常断流快照自愈恢复）实时投影节点状态呼吸灯、`rescueChain` 救场血缘与 `mapStats` 批处理计数，支持带版本保护的节点 JSON 在线编辑及 **Pin-Data (`tcr-*`) 断点钉住增量重跑**，关窗绝不中断后端执行。

---

## 2. 目录结构

```text
VCPHumanToolBox/
├── index.html                          # 子应用页面骨架（工具甲板 / 工作流舱 / 执行账本）
├── style.css                           # 自适应明暗主题的工作台与 SVG 拓扑镜样式
├── renderer.js                         # 主协调器（同步 Catalog、路由三主视图、身份与偏好管理）
├── renderer_modules/
│   ├── preferences-store.js            # AppData/humantoolbox-prefs.json 隔离偏好与草稿存储
│   ├── schema-form-builder.js          # 递归 JSON Schema -> DOM 表单编译器与原生类型还原引擎
│   ├── result-surface.js               # V6 documentContentSurface + 多模态画廊 + tcr-* 检视模态框
│   ├── workflow-lens.js                # 纯 SVG 自动分层 DAG 拓扑镜与贝塞尔流光连线渲染器
│   ├── workflow-panel.js               # 工作流 App View / Lens View、SSE 恒等投影与版本化草稿调优舱
│   └── ui/
│       ├── canvas-editor.js            # 图像涂鸦标注画板
│       ├── canvas-handler.js           # 图片拖拽、剪贴板粘贴与预览组件
│       └── dynamic-image-handler.js    # 多图拖拽增删与重排组件
└── ComfyUImodules/                     # ComfyUIGen 按需懒加载模板管理抽屉及文档
```

---

## 3. IPC 契约（`preloads/api/humanToolbox.js` ➔ `modules/ipc/humanToolboxHandlers.js`）

所有通道均绑定于 `utility` 角色预加载桥（`window.utilityAPI`）：

- **偏好与窗口协同**：`htLoadPrefs`, `htSavePrefs`（主进程串行化原子写入队列）, `htOpenPluginManager`
- **同源目录与单工具执行**：`htFetchCatalog`（支持 `If-None-Match` 304 协商缓存）, `htExecuteTool`（`?envelope=normalized`）, `htQueryRecords`（支持 `source` / `toolName` / `caller` / `status`）, `htGetRecordDetail`
- **多媒体辅助**：`htStageTempImage`（SHA-256 去重暂存转 `file://`）, `htTranslatePrompt`, `htCopyImage`, `htSaveImageAs`
- **工作流与 SSE 视图流**：`htListWorkflows`, `htGetWorkflow`, `htSaveWorkflow`, `htDeleteWorkflow`, `htStartWorkflowRun`（含终态唯一裁决与断流快照自愈）, `htCancelWorkflowRun`, `htGetWorkflowRun`, `onHtWorkflowEvent`
- **ComfyUI 模板桥**：`htComfyGetConfig`, `htComfySaveConfig`, `htComfyGetWorkflows`, `htComfyReadWorkflow`, `htComfySaveWorkflow`, `htComfyDeleteWorkflow`, `htComfyImportWorkflow`, `htComfyValidateWorkflow`, `onHtComfyWorkflowsChanged`

---

## 4. 跨仓视图投影恒等不变式

HumanToolBox V2 通过 `tests/human-toolbox-cross-repo-projection.test.cjs` 固化了实时 SSE 折叠视图与离线快照水合视图的跨仓恒等律：

$$\pi(\operatorname{Fold}(E_1, \dots, E_n)) = \pi(\operatorname{Restore}(S_n))$$

无论用户在工作流运行前全程盯盘（消费 SSE 事件序列 $E_1 \dots E_n$），还是中途关闭窗口后重新打开从磁盘 `wfr-*.json` 快照 $S_n$ 水合恢复，整单终态、业务输出、节点状态、重试计数、`rescueChain` 多级降级血缘、`mapStats` 与有效 `tcrId` 凭证均严格一致。
