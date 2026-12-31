# VChat 外观设计系统（Appearance Design System）

> 定位：主窗口单一布局下的外观配置模型（`appearanceProfile`）、主题与材质投影管线、外观工作台（`AppearanceStudio`）及历史设置兼容归一化参考。<br>
> 关联架构：[`./next-ui-current-state.md`](./next-ui-current-state.md) · [`./global-settings-section-ownership.md`](./global-settings-section-ownership.md)

---

## 1. 设计原则与职责边界

VChat 主窗口锁定单一规范布局（`main.html` 静态声明 `data-ui-mode="next"`），外观由一组彼此正交、独立持久化的视觉维度共同定义，不再通过切换两套运行时布局来实现外观变化：

```text
appearanceProfile
  控制密度、全局与分区圆角、界面字体、字号缩放、内容宽度、壁纸作用域、表面材质、工具呈现与侧栏几何尺寸

chatPresentationMode
  控制消息流呈现形态：'bubble'（聊天气泡） | 'panel'（面板） | 'immersive'（沉浸文档流） | 'messenger'（即时通讯）

theme / themeMode
  控制色彩主题样式表（styles/themes.css 与 styles/themes/*.css）及浅色/深色语义变量

uiMode（历史只读兼容字段）
  仅在旧版 settings.json 缺失 appearanceProfile 时提供一次性迁移默认值，不再关联任何运行时换壳逻辑
```

- **正交无耦合**：切换消息呈现模式不会卸载或重建主窗口外壳；修改圆角、材质或侧栏行高仅更新根文档 `data-vcp-*` 属性与内联 CSS 变量，不触发组件树重挂载。
- **单一持久化权威**：`settings.json` 是外观设置的唯一持久化真源；`localStorage['vcpchat.appearanceProfile']` 仅作为首帧防闪烁（early-paint）启动缓存，绝不替代主进程设置权威。

---

## 2. `appearanceProfile` 实时契约与根节点投影

`modules/ui-system/appearance-engine.js`（暴露 `window.VCPAppearance`）负责对输入配置执行枚举校验与数值区间钳位，并将归一化结果投射至 `document.documentElement`：

### 2.1 核心配置 Schema

```js
appearanceProfile: {
  // 排版、密度与阅读宽度
  density: 'compact' | 'comfortable' | 'relaxed',
  typography: 'system' | 'humanist' | 'serif',
  fontScale: 'small' | 'normal' | 'large',
  contentWidth: 'full' | 'centered',

  // 工具块默认呈现与展开策略
  toolPresentation: 'legacy' | 'compact' | 'grouped' | 'inline' | 'summary' | 'process',
  toolExpansion: 'attention' | 'none' | 'all',

  // 全局与分域圆角
  radius: 'square' | 'small' | 'medium' | 'round' | 'custom',
  customRadius: 0..32, // 默认 10 (px)
  shellRadius: 'tuned' | 'follow' | 'square' | 'small' | 'medium' | 'round' | 'custom',
  composerRadius: 'tuned' | 'follow' | 'square' | 'small' | 'medium' | 'round' | 'custom',
  sidebarRadius: 'tuned' | 'follow' | 'square' | 'small' | 'medium' | 'round' | 'custom',
  cardRadius: 'tuned' | 'follow' | 'square' | 'small' | 'medium' | 'round' | 'custom',

  // 侧栏列表几何尺寸
  sidebarRowHeight: 38..64, // 默认 46 (px)
  sidebarAvatarSize: 20..52, // 默认 32 (px)，自动钳位至 <= sidebarRowHeight - 4

  // 壁纸显示范围与表面材质
  wallpaperScope: 'theme' | 'panel' | 'global',
  surface: 'solid' | 'translucent' | 'custom',
  surfaceEffect: 'vibrancy' | 'mica' | 'acrylic' | 'liquid',
  surfaceOpacity: 20..100,    // 默认 68
  surfaceBlur: 0..40,         // 默认 24
  surfaceSaturation: 50..180, // 默认 145
  surfaceBrightness: 80..120, // 默认 103
  surfaceBorder: 0..100,      // 默认 32
  surfaceShadow: 0..100,      // 默认 18
  surfaceSheen: 0..100        // 默认 18
}
```

### 2.2 DOM 属性与 CSS 变量映射

每次调用 `VCPAppearance.apply(profile)` 或 `VCPAppearance.commit(profile)` 时，引擎同步完成以下投影并广播 `vcp-appearance-changed` 事件与 `appearance` 状态通道：

1. **语义属性打戳**：在 `<html>` 上更新 `data-vcp-density`、`data-vcp-radius`、`data-vcp-typography`、`data-vcp-font-scale`、`data-vcp-content-width`、`data-vcp-surface`、`data-vcp-surface-effect`、`data-vcp-shell-radius`、`data-vcp-composer-radius`、`data-vcp-sidebar-radius`、`data-vcp-card-radius`，同时将所有 `.vcp-ui-scope` 作用域的 `data-density` 同步为当前密度。
2. **壁纸作用域解析**：当 `wallpaperScope === 'theme'` 时读取当前主题 CSS 声明的 `--vcp-theme-wallpaper-scope`（回落 `'panel'`），写入 `data-vcp-wallpaper-scope-preference` 与生效态 `data-vcp-wallpaper-scope`，并派发 `vcp-wallpaper-scope-changed`。
3. **动态样式节点与光学滤镜**：维护 `<style id="vcpAppearanceLayoutVariables">`（侧栏行高、头像尺寸与 `--vcp-appearance-shell-curve-1..5` 连续曲率变量）、`<style id="vcpAppearanceMaterialVariables">`（`--vcp-material-*` 光学变量）以及 `#vcpMaterialOptics` SVG 折射高光滤镜，由 `styles/appearance.css`、`styles/ui-system/appearance-settings.css` 与 `styles/ui-system/uiux-theme/semantic.css` 统一消费。

---

## 3. 主题系统、场景字体与外观工作台协同

| 模块路径 | 职责边界 |
|---|---|
| `modules/ui-system/startup-theme-gate.js` + `modules/ui-system/theme-runtime.js` + `modules/renderer/mainChatThemeOwner.js` | 首屏主题门控、主题 CSS（`styles/themes.css` 与 `styles/themes/*.css`）加载及主进程 `modules/ipc/themeHandlers.js` 同步 |
| `modules/uiux/generated/providers/theme.js` + `styles/ui-system/uiux-theme/static-scale.css` | 将主题语义色与静态比例尺投射至 UIUX 原语与全局/侧栏设置表面 |
| `modules/settings/schema/appearance-settings.js` | 全局设置 `appearance-settings` 分区 Schema：承载外观工作台摘要卡、消息呈现模式组、4 类场景字体（正文/代码/日记/工具）预览网格、侧栏终端字号与配色（`modules/ui-system/side-pane/terminalAppearance.js`）、顶栏天气/上下文压力计开关、主页视觉寄语及几何滑杆 |
| `modules/ui-system/appearance-studio.js` | 抽屉式外观工作台（可从左下角账户菜单或全局设置“界面与外观”分区唤起）：提供系统预设与多维参数实时预览；预览采用事务快照模型（取消时无损回滚打开前快照，应用时经设置保存链持久化并递增 `VCPAppearance` 修订号） |
| `modules/ui-system/side-pane/appearanceSideProvider.js` | 工作区右侧副屏内置的轻量外观调节标签页，与主外观引擎共享同一状态真源 |

---

## 4. 历史 `uiMode` 兼容预设表

当读取不含 `appearanceProfile` 的旧版 `settings.json` 时，`VCPAppearance.normalize(null, uiMode)` 按以下只读预设派生初始完整配置；一旦用户保存设置，所有字段均作为独立键值持久化：

| 历史兼容键 | `density` | `radius` | `typography` | `contentWidth` | `wallpaperScope` | `surface` | `toolPresentation` |
|---|---|---|---|---|---|---|---|
| `classic` | `comfortable` | `small` | `system` | `full` | `theme` | `translucent` | `legacy` |
| `next` | `comfortable` | `medium` | `humanist` | `full` | `theme` | `translucent` | `legacy` |

---

## 5. 架构边界与验证命令

- **不越界控制业务状态**：外观层绝不修改 `VChat-Core` 会话状态、前端插件运行时（`VCPDistributedServer/frontend-plugin-loader.js`）或独立业务子应用的产品启用策略（见 [`./ui-active-surface-policy.md`](./ui-active-surface-policy.md)）。
- **场景字体隔离**：`appearanceProfile.typography` 仅控制 UI 壳层字体；聊天正文、代码块、日记卡片、工具输出与侧栏终端各自保留独立的场景字体与字号设置。
- **动效降级**：所有过渡动效遵循 `160ms` / `260ms` 令牌预算，并在 `prefers-reduced-motion: reduce` 下自动静态降级。

```powershell
npm run test:appearance-engine
npm run test:appearance-studio
npm run guard:theme-provenance
npm run check:ui-system
```
