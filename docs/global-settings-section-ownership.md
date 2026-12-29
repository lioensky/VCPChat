# 全局设置分区所有权与 Schema 单真源架构

> 定位：全局设置（`#globalSettingsModal` / `#globalSettingsForm`）与侧栏会话设置表面的编译、状态投影与异步保存所有权契约。<br>
> 自动门禁：`npm run check:settings-ownership`（`scripts/check-global-settings-section-ownership.mjs`）与 `npm run check:uiux`。

## 1. 架构概览：Schema 直出编译 + 单一异步保存协调器

VCPChat 全局设置采用 **Schema 单真源直出编译（M4/M5）+ `SettingsSaveCoordinator` 单一异步保存协调 + `extensions.js` 动态功能分区扩展** 三层解耦架构，彻底清退了早期静态大表单 DOM 与运行时双份持久化状态：

1. **空壳锚点与 Schema 编译面（`main.html` ➔ `modules/settings/schema-surface.js`）**
   - `main.html` 中的 `#globalSettingsForm`（声明 `onsubmit="return false"` 阻断原生表单导航重载）仅保留 **10 个核心分区的空容器壳**（`<div class="settings-section" id="section-<key>" data-settings-section-key="<key>"></div>`）。
   - 设置表面首次挂载时，`modules/ui-system/settings-bridge.js` 的 `enhanceGlobalSettings(root, form)` 先行调用 `applySchemaSurface(form)`，遍历 `modules/settings/schema/*.js` 声明的 10 个核心分区描述符及 `modules/settings/extensions.js` 注册的可选功能分区，通过 `modules/settings/render/field-renderer.js` 与 `modules/settings/render/canonical-row.js` 原地编译生成 canonical 行结构（`vcp-uiux-general-item` / `data-setting-primitive`）与 `modules/settings/render/widgets.js` 复合组件，并写入幂等标记 `data-vcp-schema-rendered="true"`。
2. **声明式 DAG 行为挂载管线（`modules/ui-system/settings/pipeline.js`）**
   - `enhanceGlobalSettings(root, form)` 通过 `runSettingsPipeline(steps)` 按拓扑顺序依次激活 9 个阶段：
     `save-coordinator` ➔ `global-pill-steppers` ➔ `global-typed-primitives` ➔ `forum-field-owner` ➔ `uiux-disclosures` ➔ `agent-name-fields` ➔ `settings-shell` ➔ `autosave` ➔ `typed-field-owner`。
   - 各控件 DOM 结构已由 `field-renderer.js` 编译期直出，运行期管线仅绑定 `modules/uiux/` 原语交互、动态下拉镜像（`modules/ui-system/settings/select-projection.js`）、值快照回填与条件联动显隐（`modules/ui-system/typed-field-owners.js`、`modules/settings/value-semantics.js`）。
3. **单一异步保存协调器（`modules/ui-system/settings/save-coordinator.js` + `modules/ui-system/settings/autosave.js`）**
   - 每个 `#globalSettingsForm` 由 `claimSaveCoordinator(form)` 分配唯一 `SettingsSaveCoordinator`，统一维护 `durableBase`、`durableRevision`、不可变本地 `draft`、差量操作集 `__vcpSettingsOps` 与 `vcp-settings-save-result` 终态事件。
   - 多客户端（`typed-field-owner`、`legacy-autosave`、`forum-field-owner`）向同一协调器注册 `onResult` / `flush` / `hasWork`，按优先级 `conflict > error > saving > dirty > saved > idle` 聚合表单状态（`data-vcp-autosave-state`），并在关闭弹窗前通过 `coordinator.flush()` 排空在途保存栅栏。发生版本冲突（`SETTINGS_CONFLICT`）时保留冲突横幅，支持 `reloadExternal()` 重新拉取磁盘基线或 `retryDraft()` 安全变基重试。
4. **可选功能动态扩展宿主（`modules/settings/extensions.js`）**
   - 可选功能模块（如桌宠 `DeskPetmodules/mainWindow/index.js`）在渲染进程调用 `registerSettingsSection({ section, label, icon })` 动态注入分区描述符；`schema-surface.js` 自动通过 `appendSectionHost()` 补齐 `#section-<key>` 容器壳，`settings-bridge.js` 自动补齐左侧导航项，支持 `requestSettingsSection(key)` 深链直达指定分区。删除功能目录即自然退场，核心设置层零硬编码耦合。

```mermaid
flowchart LR
    HTML["main.html<br/>10 个空分区壳 (#section-*)"] --> Surface["schema-surface.js<br/>applySchemaSurface(form)"]
    Ext["extensions.js<br/>registerSettingsSection (如 deskpet)"] --> Surface
    Schemas["modules/settings/schema/*.js<br/>10 个核心 Schema + sidebar-surfaces.js"] --> Renderer["render/field-renderer.js<br/>+ canonical-row.js + widgets.js"]
    Renderer --> Surface
    Surface --> Pipeline["settings-bridge.js<br/>runSettingsPipeline (9 步拓扑激活)"]
    Pipeline --> Owners["typed-field-owners.js<br/>快照回填 + data-visible-when 联动"]
    Pipeline --> Coord["save-coordinator.js + autosave.js<br/>Revision 差量自动保存 + 关闭排空栅栏"]
    Coord --> IPC["settingsHandlers.js<br/>settings.json 持久化权威"]
```

---

## 2. 全局设置分区所有权清单（10 核心分区 + 动态扩展分区）

下表列出全部 **10 个核心设置分区**（静态打戳于 `main.html` 与 `modules/ui-system/settings/section-ownership.js`）以及 **1 个动态注册扩展分区**（`deskpet`）。所有呈现层 Owner 仅持有 DOM 原语、监听器与快照投影，绝不创建第二份持久化设置存储：

| section key | 分区标题与宿主锚点 | Schema 真源模块 | 运行期行为与呈现 Owner | 编译原语与复合组件 | 持久化权威通道 |
|---|---|---|---|---|---|
| `user-identity` | 用户身份 · `#section-user-identity` | `modules/settings/schema/user-identity.js` | `typed-field-owners` + `identity-controls.js` + `forum-field-owner` | `userProfileCard`（头像/名称/双色提取 `ColorPair`）、`Field`、`Input` | 用户身份字段经 `SettingsSaveCoordinator` 写入 `settings.json`；论坛管理员凭据标记 `save: false` 走独立论坛配置通道 |
| `server-connection` | 服务器连接 · `#section-server-connection` | `modules/settings/schema/server-connection.js` | `typed-field-owners` + 网络笔记动态路径行控制器 | 折叠 `Card`（VCP 连接 / 网络笔记）、`Input`、`Button`、`#networkNotesPathsContainer` | 经分区 `collect` 钩子与 `SettingsSaveCoordinator` 写入 `settings.json` |
| `jev-service` | Jev 服务 · `#section-jev-service` | `modules/settings/schema/jev-service.js` | `typed-field-owners` + `global-language-rows.js` | 折叠 `Card`（Jev / Gemini Decision）、`Toggle`、`Choice`/`Select`、`Input`、数值步进器 | 经 `SettingsSaveCoordinator` 写入 `settings.json`，驱动主进程 `modules/services/globalJevService.js` |
| `appearance-settings` | 界面与外观 · `#section-appearance-settings` | `modules/settings/schema/appearance-settings.js` | `typed-field-owners` + `appearance-ranges.js` + `appearance-toggles.js` + `AppearanceStudio` | 外观工作台摘要卡、消息呈现模式组、4 场景字体预览网格、终端外观行、`LanguageRow`、`FontSizeRow`、`Range`、`DisclosureRow` | 分区 `collect` 经 `VCPAppearance.normalize` 组装 `appearanceProfile` 并由 `SettingsSaveCoordinator` 写入 `settings.json` |
| `render-settings` | 消息渲染 · `#section-render-settings` | `modules/settings/schema/render-settings.js` | `typed-field-owners` + `render-visibility.js` | `Toggle`、数值步进器、流式动画预设 `Select`、`Range`、`#streamAnimationCustomRow` 与实时预览组件 | 经 `SettingsSaveCoordinator` 写入 `settings.json`，同步投射至主聊天渲染管线与 GPU 偏好配置 |
| `selection-assistant` | 划词助手 · `#section-selection-assistant` | `modules/settings/schema/selection-assistant.js` | `typed-field-owners` + Rust 划词助手能力/诊断适配器 | 动态 Agent `LanguageRow`、`Toggle`、`buildRustDebugPanel`、条件阈值步进器、`Textarea` | 经 `SettingsSaveCoordinator` 写入 `settings.json` 并同步 Rust 划词助手运行时 |
| `voice-settings` | 语音设置 · `#section-voice-settings` | `modules/settings/schema/voice-settings.js` | `typed-field-owners` + 语音快捷键/TTS 缓存/本地 STT 面板控制器 | `Choice` 分段单选组、`LanguageRow`、`Input`、`modules/settings/schema/tts-cache-panel.js`、`modules/settings/schema/local-stt-panel.js` | 常规语音配置经 `SettingsSaveCoordinator` 写入 `settings.json`；本地 STT 模型与 TTS 缓存操作直连对应语音 IPC |
| `advanced-features` | 高级功能 · `#section-advanced-features` | `modules/settings/schema/advanced-features.js` | `typed-field-owners` + 5 类专项模型选择器 Owner（`modules/ui-system/settings/agent-model-picker.js`） | `Toggle`、数值步进器、`buildModelPickerRow`（话题总结/Mermaid 修复/输入优化/歌词翻译/桌面组件）、`DisclosureRow`、`Textarea` | 经 `SettingsSaveCoordinator` 写入 `settings.json` |
| `workspace-management` | 工作区管理 · `#section-workspace-management` | `modules/settings/schema/workspace-management.js` | 自包含工作区管理面板控制器（跳过表单 `collect`） | 工作区目录列表、扫描状态轮询、`Input`、`Button` | 唯一权威为主进程 `workspaces:*` IPC（`modules/ipc/workspaceHandlers.js`）；`save-settings` 显式剔除 `workspaces` 键防旧快照覆盖 |
| `quick-actions` | 快捷操作 · `#section-quick-actions` | `modules/settings/schema/quick-actions.js` | `typed-field-owners` + 心流锁与中键快捷交互桥 | `Textarea`（心流锁续写提示词）、数值步进器、`Toggle`、`Select` | 经 `SettingsSaveCoordinator` 写入 `settings.json` |
| `deskpet` | 桌宠（动态扩展） · `#section-deskpet` | `DeskPetmodules/mainWindow/settingsSection.js` | `extensions.js` 动态宿主 + `DeskPetmodules/mainWindow/settingsPanel.js` | 桌宠实时预览舱、模型与动作卡片、`Toggle`、`Range`、`Select`、`Button` | 唯一权威为主进程 `deskpet-settings:*` IPC，独立落盘至 `AppData/deskpet/settings.json` 与 `state.json`，不经表单自动保存 |

> 侧栏会话设置表面（Agent 设置与 Group 设置）同样收敛至 Schema 驱动渲染，由 `modules/settings/schema/sidebar-surfaces.js` 的 `renderAgentSettingsSurface` 与 `renderGroupSettingsSurface` 编译 DOM 契约，并由 `modules/ui-system/settings/settings-sidebar-surface.js` 与 `modules/ui-system/settings/group-slots.js` 挂载槽位与动态能力。

---

## 3. 所有权不变量与门禁契约

1. **单一持久化真源不变量**：`settings.json`（由主进程 `modules/ipc/settingsHandlers.js` 读写）及各独立子域专属 IPC（`workspaces:*`、`deskpet-settings:*`）是唯一业务权威；严禁在渲染端新建 `GlobalSettingsStore` 等第二份持久化状态对象。
2. **分区键显式打戳不变量**：`main.html` 中全部 10 个核心分区壳必须静态声明 `id="section-<key>" data-settings-section-key="<key>"`，且与 `modules/ui-system/settings/section-ownership.js` 的 `SECTION_KEYS`、本文档所有权表首列严格一一对齐。
3. **控件 ID 零静默丢失契约**：`scripts/check-global-settings-section-ownership.mjs` 在 JSDOM 中完整编译 `schemaSurfaceSections()`（10 个核心分区）及 `sidebar-surfaces.js`（Agent/Group 侧栏设置），提取编译产物与 `main.html` 中的全部 `id`，并反向扫描 7 个设置绑定模块（`modules/renderer/mainChatSettingsPresentationOwner.js`、`modules/ui-system/settings-bridge.js`、`modules/ui-system/typed-field-owners.js`、`modules/global-settings-manager.js`、`modules/settingsManager.js`、`modules/ui-system/settings/render-visibility.js`、`modules/ui-system/settings/dependent-rows.js`）中的全部 `getElementById` / `querySelector('#...')` 引用。任何未在 `controlProbeAllowlist` 登记理由的缺失控件 ID 均会立即触发门禁硬失败，彻底杜绝防御性判空（`if (!el) return`）掩盖的控件静默丢失。
