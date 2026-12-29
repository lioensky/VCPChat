# 主窗口动态 Surface 生命周期与可撤销注册架构

> 定位：主窗口动态 UI 表面（模态窗、瞬态菜单、顶部标签、原生 `WebContentsView` 会话与设置投影层）的 `LifecycleScope` 所有权树、`OverlayCoordinator` 租约对账及只读诊断契约。<br>
> 代码真源：`modules/ui-system/lifecycle-scope.js` · `modules/ui-system/next-shell/overlay-coordinator.js` · `modules/ui-system/contribution-registry.js` · `modules/ui-system/lifecycle-inspector.js`<br>
> 关联全景基线：[`./next-ui-current-state.md`](./next-ui-current-state.md)

---

## 1. 核心目标与两条生命周期不变量

VCPChat 主窗口在单次运行周期内会高频打开与销毁全局设置、外观工作台（`AppearanceStudio`）、Ask Nova、新建助手/群组弹窗、瞬态下拉菜单、内部应用标签以及原生 `WebContentsView` 子应用。动态 UI 的核心工程风险在于 **副作用寿命越过界面寿命**（DOM 已卸载，但事件监听、定时器、Observer、IPC 订阅、覆盖层租约或应用注册项仍滞留内存）。

本架构在零第三方前端框架依赖下建立两条严格不变量：

1. **显式所有权归属**：每一个动态 UI 副作用（监听器、订阅、Observer、计时器、进行中异步任务与原生视图租约）必须归属于一个具名、可诊断的 `LifecycleScope`。
2. **同源对称撤销**：每一项动态注册（命令、内部应用、覆盖层租约、Web Awesome 作用域挂载）必须由创建它的同一所有者在销毁时幂等撤销。

> **架构边界**：`LifecycleScope` 专注于主窗口动态 UI 表面的资源收敛；`AppearanceEngine`、`LucideAdapter` 等与页面同寿命的轻量静态单例保持页面级自然生命周期；第三方前端插件加载器（`VCPDistributedServer/frontend-plugin-loader.js`）维持既有独立兼容协议，不由 `LifecycleScope` 接管。

---

## 2. 主窗口 `LifecycleScope` 所有权树

```text
renderer page (html[data-ui-mode="next"])
├── next:tab-host
│   ├── next:app-grid
│   ├── next:internal-app:<id>
│   ├── next:embedded-app:<id>
│   └── next:create-item-modal
├── next:main-ui-runtime-controller
│   └── next:main-ui-runtime
├── next:settings-presentation
├── next:ask-nova-controller
│   └── next:ask-nova-modal:<target>
└── next:appearance-studio-controller
    ├── next:appearance-studio-surface
    └── next:appearance-studio-open
```

- **常驻控制器 vs 瞬态表面**：页面级控制器 Scope 可存活至渲染进程退出；凡带有 `open`、`modal`、`app-grid`、`internal-app`、`embedded-app` 或 `settings-presentation` 语义的瞬态子 Scope，必须在对应界面关闭时彻底销毁归零。
- **父子双向联动**：父 Scope 调用 `dispose()` 时会级联销毁全部存活子 Scope；子 Scope 提前独立销毁时也会立即从父 Scope 的受管资源表中注销自身引用，防止长期运行的父容器累积已死亡子节点元数据。

---

## 3. `LifecycleScope` 原语契约（`modules/ui-system/lifecycle-scope.js`）

`LifecycleScope` 参考了 React Effect 对称清理、Angular `DestroyRef`、VS Code `DisposableStore` 与 Cordis Fiber 逆序异步释放的工程语义，提供以下零依赖原语：

| 方法 | 资源类型与回收语义 |
|---|---|
| `own(disposer, label, type)` | 托管任意清理函数或带 `dispose()` 方法的对象；若向已处于 `disposing`/`disposed` 的 Scope 注册，将拒绝或立即触发回收 |
| `listen(target, type, handler, options, label)` | 托管 DOM / `EventTarget` 监听器，销毁时精确移除 |
| `subscribe(unsubscribe, label)` | 托管 Preload IPC、状态通道或事件总线返回的退订句柄 |
| `observe(observer, label)` | 托管 `MutationObserver` / `ResizeObserver` / `IntersectionObserver`，销毁时调用 `disconnect()` |
| `timeout()` / `interval()` / `animationFrame()` | 托管调度任务；单次任务自然触发完成后自动从诊断表中撤销，未触发任务在 Scope 销毁时清除 |
| `abortController(label)` | 创建并托管 `AbortController`，销毁时自动触发 `abort()` |
| `track(promise, label)` | 追踪在途异步操作，在 Promise 落定或 Scope 销毁后自动销账 |
| `guard(fn)` / `bumpGeneration()` | 代数（generation）与存活态门卫：自动拦截旧代数或已销毁 Scope 的迟到异步回调改写界面 |
| `child(label)` | 创建级联归属的子 `LifecycleScope` |
| `dispose(reason)` | **幂等、逆序（LIFO）、逐项 `await`**：同时等待已由手动 `release()` 启动但尚未完成的异步清理器；单项清理抛错会被隔离并继续释放剩余资源，最终将多项异常聚合为 `AggregateError` |

所有受管资源均携带稳定可读标签，可通过 `window.VCPLifecycle.diagnostics.snapshot()` 与 `summary()` 实时审计各 Scope 的存活态、资源分类计数及超过 5 秒未完成的 `stalledScopes`。

---

## 4. `OverlayCoordinator` 租约与可撤销注册表

### 4.1 渲染层覆盖物与原生 `WebContentsView` 租约对账

原生 `WebContentsView` 位于 Chromium 合成层之上，普通 DOM 弹窗无法靠 CSS `z-index` 遮盖它。`modules/ui-system/next-shell/overlay-coordinator.js` 作为两者之间的唯一租约协调权威：

1. **先拿租约后显形**：任何渲染层模态框、抽屉（如 `AppearanceStudio`、`AskNova`、全局设置）或顶层菜单在显示前获取唯一 Owner 租约；首个活动租约触发 `hideEmbeddedView()` 隐藏当前原生子视图。
2. **异步在途对账防白屏**：若覆盖层租约在主进程隐藏 IPC 尚未 settle 前即被快速释放，协调器会在该 IPC 落定后自动执行二次 `reconcileEmbeddedView()`，按 `AppTabHost` 当前活动标签精确恢复子视图，杜绝“恢复先执行、迟到隐藏后落地”导致的空白画布。
3. **并发代数仲裁**：支持快速重开与并发调用（如 `AskNova` 连续触发或 `AppearanceStudio` 关闭途中重开），由单调递增 `generation` 裁决最终可见实例，所有被取代代数的多余租约均无泄漏归还。

### 4.2 `ContributionRegistry` 与 Web Awesome 作用域生命周期

- **可撤销扩展注册（`modules/ui-system/contribution-registry.js`）**：`window.VCPContributions` 仅维护具备真实生产消费者闭环的 `commands` 与 `apps` 两类注册表（严禁向注册定义塞入 `html`、`innerHTML`、`template`、`url`、`channel` 等不安全字段）。调用 `nextUiApps.register(definition, { owner: scope })` 时，一旦 `scope` 销毁即执行带实例身份比对的 `unregister(id, expectedApp)`，`AppTabHost` 与 `LaunchpadController` 随即自动关闭该应用已打开的标签页并刷新启动台。
- **Web Awesome 双重门卫激活（`modules/ui-system/vcp-main-ui-runtime.js`）**：懒加载 `loadComponents()` 与 `mountScope(document.body)` 前后均执行 `currentGeneration === generation` 与 `activationScope.active` 双重校验；若等待期间所有者已进入 `disposing`，刚取得的句柄会被立即原地释放，且旧代数的 `finally` 绝不清除新代数的激活锁。

---

## 5. 生命周期检查器与主进程只读诊断（`modules/ui-system/lifecycle-inspector.js`）

`window.VCPLifecycleInspector` 提供纯只读、零隐私载荷的跨进程观测面（不暴露任何 `dispose`、`cancel` 或状态篡改接口）：

- **`VCPLifecycleInspector.snapshot()`**：汇总渲染进程活动 `scopes`、`stalledScopes`、`scopeSummary`、`tasks`（`VCPTasks`）、`contributions`、`states`（状态通道）、`sources`（共享源）、`shell`（`VCPNextShellController` 诊断）、`streams`（流投影计数）、`sidePane`（工作区副屏状态）与 `performance`（`modules/ui-system/performance-recorder.js` 有界 100 条性能采样）。
- **`await VCPLifecycleInspector.snapshotMain()`**：经受限 Preload 查询主进程快照，返回 `embeddedSessions`、`activeEmbeddedAction`、`tasks`、`chatTasks`、`domains`（按需激活领域 `declared`/`loading`/`active`/`failed` 状态）、`subscriptions`（按窗口推送订阅计数）、`gitWatchers`、`stability`（无响应/退出摘要）、`launch`（启动阶段毫秒时间线）及 `terminalExecutor` 加载状态。
- **`await VCPLifecycleInspector.exportMain()`**：通知主进程将进程指标、窗口状态与上述生命周期快照写出为脱敏诊断 JSON 文件（不包含聊天正文、API 密钥或用户文件正文）。

---

## 6. 开发铁律与自动化门禁

### 6.1 动态表面开发规则

1. 新增动态表面必须创建专属 `LifecycleScope`（或挂载为父控制器的 `child()`），严禁新增模块级散装 `disposers = []` 数组或匿名全局监听器。
2. 资源获取与 `scope.own(...)` 必须紧邻书写；任何 `await` 返回后必须检查 `scope.active`（不仅检查 `disposed`，处于 `disposing` 过渡态时亦须立即归还刚获取的句柄）。
3. 不依赖“DOM 节点被移除”来间接回收定时器、Preload IPC 订阅或原生 `WebContentsView` 会话。
4. VCPUI 控制器与 `LifecycleScope` 内部清理必须保持故障隔离：单个清理回调抛错不得阻断其余监听器、DOM 身份与兄弟资源的回收。

### 6.2 静态增量门禁与 Electron 压力验收

- **`npm run guard:next-delta`（`scripts/check-next-delta-contract.mjs`）**：校验主窗口 Shell、设置、通知、创建流与共享宿主的单一 Owner 边界，拦截已退役的双布局运行时切换写入或隐藏按钮 `.click()` 代理回归，并确保 Web Awesome `Modal` 满足一次性 finalize 与提交期防误关契约。
- **`npm run test:electron-lifecycle-stress`（`scripts/test-electron-lifecycle-stress.mjs`）**：在真实 Electron 进程中经历预热轮次后反复执行 Ask Nova、全局设置、侧栏 Agent 设置、外观工作台、内嵌应用、覆盖层切换及渲染进程 `reload`/`crash` 恢复，联合校验 **活动 DOM 不变量、存活 Scope 数、受管资源数、事件监听器数、JS Heap 趋势与 Electron 进程数** 在各检查点严格回归预热基线（注：Chromium Blink 的 `Memory.getDOMCounters().nodes` 因原生包装器惰性 GC 仅作趋势参考，门禁以活动 DOM 不变量与所有权资源精确守恒作为泄漏裁决依据）。

```powershell
node --test tests/lifecycle-scope.test.js tests/lifecycle-inspector.test.js tests/overlay-coordinator.test.js
npm run guard:next-delta
npm run check:ui-system
npm run test:electron-lifecycle-stress
```
