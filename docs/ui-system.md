# VCPChat UI 原生设计系统（VCPUI & UIUX）

> 定位：VCPUI 组件工厂、Web Awesome 离线适配器、UIUX 设置原语及内部应用外壳的实现参考。<br>
> 关联架构：主窗口全景拓扑见 [`./next-ui-current-state.md`](./next-ui-current-state.md)，全局设置 Schema 编译与所有权见 [`./global-settings-section-ownership.md`](./global-settings-section-ownership.md)，组件双内核矩阵见 [`./ui-components-wa-matrix.md`](./ui-components-wa-matrix.md)。

---

## 1. 核心架构与运行时边界

主窗口采用唯一规范布局（`main.html` 静态声明 `data-ui-mode="next"`），不引入 React、Vue 或前端打包构建步骤，整个设计系统建立在原生 DOM、CSS Cascade Layers 与 ES Modules 之上，由两套互补能力协同组成：

1. **`VCPUI` 组件与渐进增强层（`modules/ui-system/vcp-ui.js`）**
   - 面向主窗口外壳、模态流、反馈系统与内部应用提供统一组件控制器（`create` / `enhance` / `observeControls` / `feedback`）。
   - 基础交互控件可在 `VCPUI` 内部通过 `modules/ui-system/webawesome-adapter.js` 受控启用 Web Awesome `3.11.0` 离线内核，但业务代码严禁直接编写 `<wa-*>` 标签、引用 `--wa-*` 变量或跨出适配器使用 `::part()`。
   - Web Awesome 运行时仅在设置或关联 VCPUI 表面实际打开时由 `modules/ui-system/vcp-main-ui-runtime.js` 按需懒加载；表面关闭时随 `LifecycleScope` 释放作用域引用计数。业务子页面不自动加载 Web Awesome（详见 [`./ui-active-surface-policy.md`](./ui-active-surface-policy.md)）。
2. **`modules/settings/` Schema 渲染器与 `modules/uiux/` 设置原语层**
   - 全局设置（10 个核心分区 + 动态扩展分区）与侧栏 Agent/Group 设置由 `modules/settings/schema/*.js` 声明并经 `modules/settings/render/field-renderer.js` 编译直出 canonical 行结构，配合 `modules/uiux/` 生成原语（`Toggle`、`Choice`、`Range`、`Input`、`ColorPair`、`PopupSelect`、`DisclosureRow`、`AgentModelPicker` 等）与 `modules/ui-system/settings/save-coordinator.js` 完成交互激活与差量自动保存。

---

## 2. 核心目录与模块地图

- `styles/ui-system/`：字体、三层 Token（`styles/ui-system/tokens.css`）、UIUX 语义主题（`styles/ui-system/uiux-theme/semantic.css`、`styles/ui-system/uiux-theme/static-scale.css`）、组件样式及唯一 Web Awesome 主题映射入口（`styles/ui-system/webawesome-adapter.css`）。
- `modules/ui-system/vcp-ui.js`：组件注册表、控制器工厂、原生渐进增强器与作用域隔离反馈系统。
- `modules/ui-system/component-manifest.js`：32 个组件的类别、成熟度（13 个 `stable`、19 个 `candidate`）、版本与别名唯一真源。
- `modules/ui-system/contribution-registry.js`：主窗口可撤销扩展注册表（仅保留具备完整生产闭环的 `commands` 与 `apps` 两类注册表，非 `VCPFrontendPlugins` 替代协议）。
- `modules/ui-system/next-ui-apps.js` 与 `modules/ui-system/component-showcase.js`：内部应用注册门面与用户可见的正式内部应用“UI 组件库”。
- `modules/ui-system/webawesome-runtime-manifest.js` 与 `scripts/build-webawesome-runtime.mjs`：Web Awesome `3.11.0`（`zh-CN`，13 个运行组件）离线闭包清单与确定性生成/校验脚本。
- `scripts/check-ui-system.mjs` 与 `scripts/check-vcpui-consumers.mjs`：CSS 作用域、裸色值、字号、内联样式门禁及 `stable` 组件真实生产/Electron 消费者证据校验。

---

## 3. Token 分层与密度控制

`styles/ui-system/tokens.css` 中的设计令牌分为三层：

1. **Palette**：基础强调色与状态色阶。
2. **Semantic**：多级背景（`bg-0` 至 `bg-4`）、四级文本（`text-0` 至 `text-3`）、低透明度填充（`fill-0` 至 `fill-2`）、边框、焦点环与阴影。
3. **Component**：控件高度、输入框底色、悬停态与聚焦边框。

- **主题优先**：现有 VCPChat 主题变量优先作为颜色来源，设计系统不篡改主题 IPC 或 `styles/themes.css`。
- **严格样式约束**：间距以 `4px` 为基准；字号必须引用 `--vcp-ui-font-*`；组件与展示页严禁声明 Hex、RGB 或 HSL 裸色值，所有动效必须在 `prefers-reduced-motion: reduce` 下静态降级。
- **作用域密度**：支持通过容器上的 `data-density` 统一控制紧凑度，严禁业务页面私自覆盖单个组件的固定高度或内边距：

```js
VCPUI.setDensity(container, 'compact');
```

---

## 4. 组件控制器、渐进增强与作用域反馈

### 4.1 创建与渐进增强契约

```js
// 1. 新建独立组件：统一暴露 element / update(patch) / focus() / destroy()
const button = window.VCPUI.create('Button', {
    label: '保存',
    variant: 'primary',
    size: 'md'
});
container.append(button.element);
button.update({ loading: true });
button.focus();
button.destroy();

// 2. 渐进增强既有业务 DOM：保留原节点身份、ID、表单真源与业务事件
const controller = window.VCPUI.enhance('Range', existingRangeInput, {
    label: '语速',
    size: 'md'
});
controller.destroy(); // 撤销增强类、ARIA 与 Proxy，绝不删除原业务节点
```

- `VCPUI.enhance('Select', nativeSelect)` 在 Web Awesome 激活时创建可见代理控件，同时保留隐藏原生 `<select>` 作为 `.value`、`.options`、旧事件监听与表单收集的兼容真源；动态插入的控件通过 `VCPUI.observeControls(root)` 自动接入，同一节点重复 `enhance` 幂等返回同一控制器。

### 4.2 作用域隔离反馈（Owner-Scoped Feedback）

```js
const scopedFeedback = VCPUI.feedback.owner(surfaceScope);
scopedFeedback.toast('已更新配置', { variant: 'success' });
const accepted = await scopedFeedback.confirm({ message: '确定删除吗？', danger: true });
const name = await scopedFeedback.prompt({ title: '项目名称', required: true });
scopedFeedback.setLoading(true, '正在处理');
scopedFeedback.setLoading(false);
```

- `Confirm` 与 `Prompt` 按 FIFO 队列串行执行；`Loading` 采用引用计数。
- 动态表面与内部应用（包括“UI 组件库”展示页）必须通过 `VCPUI.feedback.owner(scope)` 绑定自身 `LifecycleScope`：表面关闭时仅精准回收自己创建的 Toast、弹窗与计时器，跨 Owner 的全局通知不受影响。根级 `VCPUI.feedback.cancelAll()` 仅限应用退出或全局故障恢复调用。

---

## 5. 内部应用与 Integrated App Shell

```js
window.nextUiApps.register({
    id: 'example-app',
    title: '示例应用',
    icon: 'widgets',
    kind: 'internal',
    mount(container, context) {
        return () => container.replaceChildren();
    }
}, { owner: appScope });
```

- 同一应用 ID 最多打开一个顶部标签；关闭当前活动标签时优先激活左侧相邻标签，无相邻标签时回到 `home` 主聊天视图；应用注销时已打开的标签与表面同步关闭。
- 内嵌业务页使用共享 `vcp-ui-integrated-shell`（共同 DOM 合同为 `vcp-ui-integrated-layout`、`vcp-ui-integrated-rail`、`vcp-ui-integrated-main` 与 `vcp-ui-integrated-content-toolbar`）：在 `data-embedded="true"` 下隐藏重复窗口标题栏并将业务操作保留在内容工具栏，独立窗口模式继续显示标题栏与窗口控制按钮。页面按真实信息结构从 `data-layout="rail"`（主从分栏）、`data-layout="compact-rail"`（紧凑图标工具轨）与 `data-layout="canvas"`（单工作画布）三者中择一。

---

## 6. 主窗口表面收口状态与验证门禁

| 主窗口 / 核心表面 | 当前架构状态 | 权威实现与门禁覆盖 |
|---|---|---|
| 顶栏、动态标签、应用启动台与 Overlay 租约 | 已全量收口 | `modules/ui-system/next-shell/*`（13 控制器）+ `LifecycleScope` + `OverlayCoordinator` |
| 全局 Toast、Confirm/Prompt 与 Loading 反馈宿主 | 已全量收口 | `VCPUI.feedback.owner(scope)` 跨 Owner 隔离与销毁回收契约测试 |
| 全局设置（10 核心分区 + `deskpet` 动态扩展） | 已全量收口（Schema M4/M5） | `modules/settings/schema/*.js` 直出编译 + `modules/uiux/` 原语 + `SettingsSaveCoordinator` 差量自动保存（`npm run check:settings-ownership`） |
| 侧栏 Agent / Group 会话设置表面 | 已全量收口（Schema + UIUX） | `modules/settings/schema/sidebar-surfaces.js` + `modules/ui-system/settings/settings-sidebar-surface.js`（`npm run test:sidebar:electron`） |
| 聊天输入栏、附件排序、上下文压力计与提问导航 | 已全量收口 | `mainChat*Owner.js` + `chat-composer-inset.js` + `conversation-turn-navigator.js` |
| 消息卡片、代码围栏、工具呈现与富文本表面 | 已全量收口（Token 化 + 边界保护） | `modules/messageRenderer.js` + 5 种工具呈现模式 + 壁纸半透明透出与无横向溢出门禁 |
| 独立窗口与内嵌标签业务子应用 | 显式策略隔离 | `ACTIVE_NEXT_UI_SURFACES = []`，子应用不加载主窗口 WA 运行时（见 [`./ui-active-surface-policy.md`](./ui-active-surface-policy.md)） |

提交 UI 系统变更前必须运行：

```powershell
npm run check:ui-system
npm run check:uiux
npm run check:settings-ownership
```

> 历史参考：早期 Electron QA 检查矩阵归档于 [`./施工图/界面系统设置与渲染/ui-system-qa-matrix.md`](./施工图/界面系统设置与渲染/ui-system-qa-matrix.md)；已停止的子应用整页 Web Awesome 迁移方案归档于 [`./施工图/聊天核心与话题调度/2026-08-早期路线图归档/ui-applications-webawesome-migration-plan.md`](./施工图/聊天核心与话题调度/2026-08-早期路线图归档/ui-applications-webawesome-migration-plan.md)。
