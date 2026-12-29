# VCPUI 组件 × Web Awesome 支撑矩阵与 UIUX 分工

> 定位：主窗口单一布局（`html[data-ui-mode="next"]`）下 `VCPUI` 32 个组件的 **Web Awesome `3.11.0` 离线内核 / 原生 DOM 回落** 双态行为矩阵，以及与 `modules/uiux/` + `modules/settings/` Schema 渲染体系的职责分工。<br>
> 代码真源：`modules/ui-system/component-manifest.js` · `modules/ui-system/webawesome-runtime-manifest.js` · `modules/ui-system/webawesome-adapter.js` · `modules/ui-system/vcp-ui.js`

---

## 1. 内核判定机制与设计系统分工

### 1.1 单点确定性内核开关（零随机回落）

`VCPUI` 每个组件在创建或渐进增强时的行为内核由单一判定点决定——`modules/ui-system/vcp-ui.js` 中的 `waControl(tag)` 每次调用同步检查 `VCPWebAwesome.isDefined(tag)`：

- **Web Awesome 激活态（`waKernel: 'web-awesome'`）**：主窗口已由 `modules/ui-system/vcp-main-ui-runtime.js` 经 `modules/ui-system/webawesome-adapter.js` 按需加载 `vendor/webawesome-runtime/` 离线闭包并完成对应 `wa-*` 自定义元素注册，组件由 Web Awesome 提供无障碍键盘交互与状态内核。
- **原生 DOM 回落态（`waKernel: 'native'`）**：Web Awesome 尚未懒加载、当前上下文未挂载 WA 作用域（如未加载 WA 的独立表面或 JSDOM 单元测试），或 `loadComponents` 失败（派发 `vcp-webawesome-failed` 后全部标签保持未定义）时，确定性使用语义对等的原生 DOM 内核。

### 1.2 `VCPUI` 与 `modules/uiux/` + `modules/settings/` 的协同分工

- **全局设置与侧栏会话设置表面**：`#globalSettingsForm`（10 核心分区 + 动态扩展分区）及侧栏 Agent/Group 设置（`modules/settings/schema/sidebar-surfaces.js`）不再依赖手工拼接 `VCPUI` 表单外壳，而是由 `modules/settings/render/field-renderer.js` 编译直出 canonical 行结构，配合 `modules/uiux/` 原语（`Toggle`、`Choice`、`Range`、`Input`、`ColorPair`、`PopupSelect`、`LanguageRow`、`FontSizeRow`、`DisclosureRow`、`AgentModelPicker`）及 `SettingsSaveCoordinator` 驱动；其中动态供给选项的原生 `<select>` 与校验字段包装继续按需复用 `VCPUI` 的 `Select` Proxy 投影与 `Field` 增强器。
- **主窗口外壳、模态流、反馈宿主与组件库应用**：新建助手/群组弹窗（`CreationController`）、全局 Toast / Confirm / Prompt 反馈宿主、Ask Nova 弹窗与用户可见“UI 组件库”（`modules/ui-system/component-showcase.js`）直接消费 `VCPUI` 组件控制器。

---

## 2. Web Awesome 支撑组件矩阵（11 个组件家族 / 13 个 `wa-*` 标签）

`modules/ui-system/webawesome-runtime-manifest.js` 锁定 Web Awesome `3.11.0`（`zh-CN`）的 13 个自定义元素（`button`、`card`、`input`、`textarea`、`select`、`option`、`checkbox`、`switch`、`tab`、`tab-panel`、`tab-group`、`dialog`、`tooltip`），映射至以下 `VCPUI` 组件：

| VCPUI 组件 | 清单状态 | Web Awesome 激活态内核（`wa-*`） | 原生 DOM 回落态内核 | 兼容桥（既有 DOM 调用方路径） |
|---|---|---|---|---|
| `Button` | `stable` | `wa-button`（`variant`/`appearance`/`size`/`loading`/`disabled`） | 原生 `<button>`（`data-variant`/`aria-busy`） | — |
| `IconButton` | `candidate` | `wa-button`（`appearance=plain/outlined/filled`，`aria-label`/`aria-pressed`/`title`） | 原生 `<button>` | — |
| `Input` | `stable` | `wa-input`（`value`/`disabled`/`readonly`/`required`/`placeholder`/`type`/`size`/前后缀 slot） | `<span.vcp-ui-input-wrap>` + 原生 `<input>` | `element.querySelector('input')`、`.value`、`.disabled`/`.required`/`.readOnly`、`input`/`change` 事件转发（`bridgeNativeControl`） |
| `Textarea` | `stable` | `wa-textarea`（`value`/`rows`/`resize`/`placeholder` 等） | `<span.vcp-ui-textarea-wrap>` + 原生 `<textarea>` | `element.querySelector('textarea')`、`.value` 与事件转发 |
| `Select` | `stable` | `wa-select` + `wa-option`（`value`/`placeholder`/`disabled`/`required`）；`enhance()` 创建可见 Proxy | 原生 `<select>` | 原生 `<select>` 继续作为表单真源，双向同步 `.value`、`.options`、`.selectedIndex`、`add/remove` 与 `input`/`change`；动态节点由 `observeControls()` 接入 |
| `Card` | `candidate` | `wa-card`（`appearance=filled/outlined`，交互态 `aria-pressed`） | 原生 `<section>` 或 `<button>` | — |
| `Tabs` | `candidate` | `wa-tab-group` + `wa-tab` + `wa-tab-panel`（`active` 属性、`wa-tab-show` ➔ `change`） | `<div role="tablist">` + 按钮（方向键 / `Home` / `End` 漫游焦点） | — |
| `Modal` | `stable` | `wa-dialog`（`label`/`open`/light-dismiss、`wa-after-hide` ➔ 一次性 finalize + 焦点恢复） | `<div.vcp-ui-modal-overlay>` + `<section role="dialog">`（`Escape` / `Tab` 焦点环回 / 背板关闭） | — |
| `Tooltip` | `candidate` | `wa-tooltip`（`for`/`placement`/`content`） | `<span.vcp-ui-tooltip>` + 气泡（`aria-describedby`） | — |
| `Checkbox` | `candidate` | `wa-checkbox`（`checked`/`indeterminate`/`disabled`/`required`/`value`、`change` 事件） | `<label.vcp-ui-checkbox>` + 原生 `<input type="checkbox">` | `element.checked`、`querySelector('input')`（`bridgeCheckedControl`） |
| `Switch` | `stable` | `wa-switch`（`checked`/`disabled`/`required`/`value`、`change` 事件、`role="switch"`） | `<button role="switch">`（`aria-checked`、点击切换） | `element.checked`、`querySelector('input')` |

---

## 3. 原生 DOM 专有组件（21 个组件家族）

以下 21 个组件不单独注册顶层 `wa-*` 标签，始终由 `VCPUI` 原生 DOM 实现承载：

- **Stable（7 个）**：`Range`、`SettingsSection`、`SettingsActionBar`、`Field`、`List`（别名 `ListItem`）、`Toast`、`SegmentedControl`。
- **Candidate（14 个）**：`Badge`、`Alert`、`Toolbar`、`TableFrame`、`EmptyState`、`ConfirmDialog`、`InputDialog`、`Divider`、`Skeleton`、`Pagination`、`ScrollArea`、`AppPageShell`、`WindowControls`、`AsyncBoundary`。
- **复合内核说明**：`ConfirmDialog` 与 `InputDialog` 内部由 `Modal` + `Button`（及 `Input`）组合构建，因此在 Web Awesome 激活态下，其底层对话框容器与操作按钮真实运行在 `wa-dialog` 与 `wa-button` 内核之上。

---

## 4. 按需懒加载时序与离线闭包校验

1. **启动零注册**：主渲染器首屏启动时不加载 Web Awesome bundle；仅当全局设置（`#globalSettingsModal:not([hidden])`）、侧栏设置（`#tabContentSettings[aria-hidden="false"]`）或调用 `loadComponents()` 的模态表面（如 `CreationController`）激活时，才由 `modules/ui-system/vcp-main-ui-runtime.js` 触发懒加载并挂载引用计数主题作用域 `mountScope(document.body)`。
2. **确定性加载事件**：加载成功派发 `vcp-webawesome-loaded`（`waKernel: 'web-awesome'`）；若离线资源异常导致拒绝，则派发 `vcp-webawesome-failed` 并保持全部标签未注册，所有 `VCPUI.create` 无缝走原生 DOM 回落。
3. **离线闭包与兼容注意事项**：
   - `vendor/webawesome-runtime/` 由 `scripts/build-webawesome-runtime.mjs` 从锁定版本生成，通过 `npm run pack:check`（`scripts/check-webawesome-pack.mjs`）校验文件完整性与 `.gitattributes` 二进制/换行保护。
   - `bridgeNativeControl` 提供的脱离 DOM 原生垫片专注于 `.value`、`.options`、`.selectedIndex` 与 `input`/`change` 事件同步，不承诺 `selectionStart` / `setRangeText` 等底层光标选区 API。
   - `lucide` 图标层（760 条别名映射，位于 `modules/ui-system/lucide-adapter.js`）全部离线命中本地 vendored 资源，零外部网络请求。

```powershell
npm run pack:check
npm run test:ui-system
node scripts/test-webawesome-adapter.mjs
```
