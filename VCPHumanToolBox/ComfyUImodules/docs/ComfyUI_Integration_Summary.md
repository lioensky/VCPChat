# ComfyUI 模板抽屉集成总结（HumanToolBox V2）

## 项目概述

在 `VCPHumanToolBox V2`（VChat 原生 `utility` 受管子应用）中，ComfyUI 配置与 API 工作流模板管理器作为 **按需懒加载抽屉** 挂载在 `ComfyUIGen` 工具详情页操作栏，通过角色隔离的 `preloads/api/humanToolbox.js` 预加载桥与主进程 `modules/ipc/humanToolboxHandlers.js` 读写后端 `Plugin/ComfyUIGen` 配置与模板目录。

## 架构设计

### 1. 模块布局

```text
VCPChat/
├── modules/ipc/humanToolboxHandlers.js      # 主进程 IPC 处理中枢（含 ComfyUI 配置与模板读写转换）
├── preloads/api/humanToolbox.js             # utility 角色安全预加载契约（htComfy* 方法簇）
└── VCPHumanToolBox/
    ├── renderer.js                          # 选中 ComfyUIGen 时暴露模板抽屉入口并按需懒加载
    └── ComfyUImodules/
        ├── ComfyUILoader.js                 # 按需懒加载协调入口
        ├── comfyUIConfig.js                 # 配置与模板操作协调器
        ├── ComfyUI_StateManager.js          # 抽屉单例状态管理
        ├── ComfyUI_UIManager.js             # 抽屉 DOM 视图与连接测试交互
        ├── PathResolver.js                  # 主进程跨环境 VCPToolBox/Plugin/ComfyUIGen 路径发现器
        └── comfyui.css                      # 抽屉与模板卡片样式
```

### 2. 核心工作机制

1. **零首屏负担懒加载**：启动「VCP 人类工具箱」时不预加载 ComfyUI 抽屉脚本与样式；仅当用户点开 `ComfyUIGen` 详情页并点击操作栏配置按钮时，由 `ComfyUILoader.js` 动态挂载。
2. **严格 `contextIsolation: true` 安全边界**：彻底清退旧版独立 `VCPHumanToolBox/main.js`、`preload.js` 与 `nodeIntegration`；渲染端仅调用 `window.utilityAPI.htComfy*` 受控方法，主进程对模板文件名执行路径遍历校验。
3. **跨环境后端插件寻址**：主进程通过 `PathResolver.js` 按环境变量（`VCPTOOLBOX_PATH` / `VCP_TOOLBOX_PATH`）、`app.getAppPath()` 邻接目录、相对路径与常见安装目录依次探测并缓存 `VCPToolBox/Plugin/ComfyUIGen`。

## 维护与验证

1. **打开方式**：在 VCPChat 主界面、托盘或桌面启动「人类工具箱」（`WINDOW_APP_IDS.HUMAN_TOOLBOX`），进入 `ComfyUIGen` 卡片详情页，点击表单底部操作栏右侧的「`⚙️ ComfyUI 模板与连接配置`」按钮。
2. **契约回归测试**：运行 `node --test tests/inf-gui-and-workflow-contract.test.js tests/human-toolbox-ipc.test.cjs` 校验 preload 角色白名单与主进程 IPC 处理链。
