# VCPChat UI 工程规范（Engineering Standard）

> 定位：主窗口与新增 UI 表面的设计令牌、分层依赖、设置自动保存接入、无障碍交互及合入完成定义（Definition of Done）。<br>
> 权威现状参考：[`./next-ui-current-state.md`](./next-ui-current-state.md) · [`./global-settings-section-ownership.md`](./global-settings-section-ownership.md)

---

## 1. 平台目标与视觉准则

VCPChat 桌面端 UI 平台坚持 **原生零构建（Vanilla DOM + CSS Cascade Layers + ES Modules）+ 受控离线组件内核 + 严格单真源状态边界**：

- **无边框层级与低饱和选中态**：采用多层背景（`bg-0` 至 `bg-4`）、四级文本（`text-0` 至 `text-3`）与低透明度填充构建层次，减少硬边框切割；选中态采用弱强调底色配高对比文字，避免大面积高饱和色块。
- **紧凑稳定与窄窗自适应**：控件保持稳定高度与紧凑间距，搜索与工具栏在窄窗口下有序重排；长列表与长内容采用 `6px` 细滚动条，加载态优先使用 `Skeleton` 保持布局几何稳定。
- **壁纸透出与面板材质**：主聊天表面使用 `--next-chat-surface`（由 `--next-theme-chat-surface` / `--next-theme-chat-surface-dark` 派生），默认以半透明材质透出 `--chat-wallpaper-*` 壁纸层；仅当主题明确要求完全实色面板时才覆盖上述变量，严禁以不透明 `--next-surface` 遮蔽壁纸层。
- **框架与样式红线**：不引入 React、Vue、Tailwind 或前端转译构建步骤；组件样式严禁书写裸色值（Hex / RGB / HSL）与随意 `!important`（仅 `scripts/check-ui-system.mjs` 登记的极少数设置浮层兼容文件允许受控例外）；Web Awesome 必须经 `modules/ui-system/webawesome-adapter.js` 封装消费，严禁向业务代码泄漏 `<wa-*>` 标签或 `--wa-*` 变量。

---

## 2. 五层单向依赖体系

1. **Foundation**：Palette、Semantic Token、字体、图标（`lucide-adapter.js`）、排版比例、密度、焦点环、动效预算与 Z-index 层级。
2. **Primitive**：`VCPUI` 基础控件（`Button`、`Input`、`Select`、`Switch`、`Tooltip`、`Skeleton`）与 `modules/uiux/` 设置基础原语（`Toggle`、`Choice`、`Range`、`ColorPair`、`PopupSelect`）。
3. **Composite**：`Field`、`Toolbar`、`TableFrame`、`Modal`、`ConfirmDialog`、`LanguageRow`、`FontSizeRow`、`DisclosureRow`、`AgentModelPicker` 等组合单元。
4. **Pattern**：筛选工具栏、Schema 编译设置分区、主从列表、空态/错误态与作用域隔离异步反馈（`VCPUI.feedback.owner(scope)`）。
5. **Application**：主窗口 `Next Shell` 13 控制器、工作区右侧副屏（Side Pane）、全局/侧栏设置表面、外观工作台（`AppearanceStudio`）与注册于 `VCPContributions.apps` 的内部应用。

> **单向依赖铁律**：业务层只能向下依赖基础设施与原语；Foundation 与 Primitive 层严禁反向引用聊天会话、Agent 配置、主题商店或特定 IPC 通道等业务概念（由 `scripts/check-design-system-boundary.mjs` 与 `scripts/check-ui-system.mjs` 自动守护）。

---

## 3. 设置表面与渐进增强规范

### 3.1 设置表面：Schema M4/M5 直出编译 + `SettingsSaveCoordinator` 自动保存

全局设置与侧栏 Agent/Group 设置已全面告别手工静态 HTML 表单与手动“脏状态保存底栏”模式，新增或修改任何设置项必须遵循以下单真源流程：

1. **Schema 声明与编译直出**：在 `modules/settings/schema/*.js`（10 个核心分区或 `sidebar-surfaces.js`）或可选功能的 `registerSettingsSection()`（`modules/settings/extensions.js`）中声明字段描述符、默认值、`when` 显隐依赖与 `save` 值语义；DOM 结构统一由 `modules/settings/render/field-renderer.js` 与 `modules/settings/render/canonical-row.js` 编译直出。
2. **单一保存协调器接入**：全局设置表单的持久化状态机由 `modules/ui-system/settings/save-coordinator.js`（`SettingsSaveCoordinator`）与 `modules/ui-system/settings/autosave.js` 独占持有，负责 Revision 乐观并发校验、差量操作集 `__vcpSettingsOps` 提交、`vcp-settings-save-result` 终态聚合、冲突横幅（重新加载外部基线 / 重试草稿）以及关闭弹窗前的 `flush()` 排空栅栏。严禁业务模块私自新建第二份设置 Store 或自造保存状态机。
3. **独立权威子域显式豁免**：持久化权威不在 `settings.json` 表单收集链内的面板（如走 `workspaces:*` IPC 的工作区管理、走 `deskpet-settings:*` IPC 的桌宠面板），必须在 Schema 中显式隔离于表单 `collect` 之外，并在后端 `save-settings` 中剔除对应键以防旧快照回写覆盖。
4. **控件锚点门禁**：所有被设置 JS 通过 `getElementById` / `querySelector('#...')` 引用的控件 ID 必须真实存在于 `main.html` 或 Schema 编译产物中，并通过 `npm run check:settings-ownership` 校验。

### 3.2 既有业务 DOM 的渐进增强准则

- **新建表面优先解耦**：新功能表面应采用独立容器并通过显式命令、只读查询与 `LifecycleScope` 订阅接入业务，不把全局 DOM 扫描增强当作常规开发手段。
- **存量兼容表面三步法**：对确需保留既有 DOM ID 与事件引用的存量区域，按 **Token 化 ➔ `VCPUI.enhance(name, element)` ➔ 独立 `VCPUI.create(name)`** 渐进演进；增强控制器 `destroy()` 时必须完整还原原节点的类名、ARIA 与代理状态，绝不删除业务节点。
- **内联搜索表面规范**：遵循“范围选择 ➔ 关键词输入 ➔ 状态/结果区 ➔ 分页”固定结构；打开时自动聚焦输入框，按 `Escape`（经 `EscapeDispatcher` 栈顶优先分发）或关闭面板时彻底清理搜索状态与异步请求。

---

## 4. 组件成熟度与强工程约束

`modules/ui-system/component-manifest.js` 维护组件的唯一成熟度状态：

- `candidate`：API 已定型并进入“UI 组件库”展示页，但尚无正式生产业务表面消费。
- `stable`：至少被一个真实生产业务表面消费，具备 `scripts/vcpui-production-consumers.json` 登记的源码与 Electron 验证证据（由 `scripts/check-vcpui-consumers.mjs` 强制核对）。
- `deprecated`：已有明确替代原语，仅保留兼容期。

**强制工程规则**：
- VCPUI 样式必须收束于 `.vcp-ui-scope` 或明确的表面根节点内；`data-ui-mode="next"` 仅代表主窗口规范布局静态锚点。
- 布局密度只允许通过容器 `data-density="comfortable|compact"` 切换；页面禁止多层卡片嵌套。
- 所有纯图标按钮必须具备可访问名称（`aria-label`）；校验失败输入必须标记 `aria-invalid`；模态窗必须管理焦点捕获与关闭后焦点恢复。
- 所有动态控制器必须提供幂等的 `destroy()` / `dispose()`，确保全局监听器、`MutationObserver`/`ResizeObserver`、定时器与未决异步任务随所属 `LifecycleScope` 归零。
- 内嵌业务页必须复用共享 `vcp-ui-integrated-shell`（按 `rail` / `compact-rail` / `canvas` 三类真实信息结构择一），隐藏内嵌标题栏后所有业务操作必须在内容工具栏完整可达。

---

## 5. 页面合入完成定义（Definition of Done）

任何新增或重构的主窗口 UI 表面只有在同时满足以下 7 项条件后方可合入：

1. 所用 `VCPUI` 组件均为 `stable`（若使用 `candidate` 组件，须在同一变更中补齐生产消费者证据并升级清单）。
2. 浅色、深色、极简 Aero、半透明壁纸与实色表面模式下层级对比度与可读性正常。
3. 默认窗口、`969×696` 及窗口最小尺寸下无水平溢出、文字裁切、焦点遮挡或布局跳动。
4. 纯键盘可走通主流程，焦点环清晰可见，瞬态浮层支持 `Escape` 栈顶关闭并正确恢复焦点。
5. `Loading`、`Empty`、`Error`、`Disabled`、`Readonly` 与超长文本边界态均有确定性视觉表现。
6. 反复打开、切换标签与关闭表面后，无残留 DOM、孤儿监听器、跨 Owner 遗留 Toast/弹窗或悬空异步任务。
7. 静态与单元门禁全绿通过：

```powershell
npm run check:ui-system
npm run check:uiux
npm run check:settings-ownership
```
