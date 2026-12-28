# ComfyUI 抽屉 IPC 通道实现文档（HumanToolBox V2）

## 概述

本文档说明 `VCPHumanToolBox V2` 中 ComfyUI 模板与连接配置抽屉的跨进程通信契约。所有通道均遵循 VChat 统一角色预加载规范（`contextIsolation: true`, `nodeIntegration: false`）。

## 三层链路

1. **渲染进程（`VCPHumanToolBox/ComfyUImodules/*`）**
   通过 `window.utilityAPI`（兼容别名 `window.electronAPI`）调用强命名方法 `htComfy*`，不直接接触底层 `ipcRenderer`。
2. **角色预加载桥（`preloads/utility.js` + `preloads/api/humanToolbox.js`）**
   仅向 `utility` 角色子窗口暴露白名单方法。
3. **主进程处理器（`modules/ipc/humanToolboxHandlers.js` + `VCPHumanToolBox/ComfyUImodules/PathResolver.js`）**
   校验文件名安全边界，定位 `VCPToolBox/Plugin/ComfyUIGen/comfyui-settings.json`、`workflows/` 及 `WorkflowTemplateProcessor.js` 完成读写与 API 模板校验转换。

## Preload 方法与底层 IPC 通道映射表

| `window.utilityAPI` 方法 | 底层 IPC 通道 | 类型 | 成功返回结构（`humanToolboxHandlers.js`） |
| :--- | :--- | :--- | :--- |
| `htComfyGetConfig()` | `comfyui:get-config` | `invoke` | `{ success: true, data: ComfyConfig }`（文件不存在时返回内置默认配置对象） |
| `htComfySaveConfig(config)` | `comfyui:save-config` | `invoke` | `{ success: true, path: string }`（写入 `comfyui-settings.json`） |
| `htComfyGetWorkflows()` | `comfyui:get-workflows` | `invoke` | `{ success: true, workflows: Array<{ name, displayName, size, modified }> }` |
| `htComfyReadWorkflow({ name })` | `comfyui:read-workflow` | `invoke` | `{ success: true, data: object }`（`name` 须匹配 `/^[A-Za-z0-9_-]{1,80}$/`） |
| `htComfySaveWorkflow({ name, data })` | `comfyui:save-workflow` | `invoke` | `{ success: true, path: string }`（保存后向工具箱窗口广播 `comfyui:workflows-changed`） |
| `htComfyDeleteWorkflow({ name })` | `comfyui:delete-workflow` | `invoke` | `{ success: true }`（删除后向工具箱窗口广播 `comfyui:workflows-changed`） |
| `htComfyGetPluginPath()` | `comfyui:get-plugin-path` | `invoke` | `{ success: true, path: string }`（返回已解析的 `<VCPToolBox>/Plugin/ComfyUIGen` 目录路径） |
| `htComfyImportWorkflow(workflowData, workflowName)` | `import-and-convert-workflow` | `invoke` | `{ success: true, path: string, metadata: object }`（调 `WorkflowTemplateProcessor.convertToTemplate` 转换落盘并广播变更） |
| `htComfyValidateWorkflow(workflowData)` | `validate-workflow-template` | `invoke` | `{ success: true, validation: { isValid: boolean, errors: string[], warnings: string[] } }` |
| `onHtComfyWorkflowsChanged(cb)` | `comfyui:workflows-changed` | `onSignal` | 订阅工作流模板列表变更通知（返回 `unsubscribe` 取消订阅函数） |

## 统一响应与错误约定

所有 `invoke` 通道均返回带布尔字段 `success` 的结构化对象，不在跨进程边界裸抛异常堆栈：

```javascript
// 成功（按具体通道携带 data / workflows / path / metadata / validation 字段，详见上表）
{ success: true, /* ...channelSpecificFields */ }

// 失败
{ success: false, error: '错误原因摘要' }
```
