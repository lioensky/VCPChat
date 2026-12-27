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

| `window.utilityAPI` 方法 | 底层 IPC 通道 | 类型 | 说明 |
| :--- | :--- | :--- | :--- |
| `htComfyGetConfig()` | `comfyui:get-config` | `invoke` | 读取 `comfyui-settings.json` |
| `htComfySaveConfig(config)` | `comfyui:save-config` | `invoke` | 保存连接地址、默认模型、尺寸、步数与 LoRA 配置 |
| `htComfyGetWorkflows()` | `comfyui:get-workflows` | `invoke` | 列出 `Plugin/ComfyUIGen/workflows/*.json` 模板清单 |
| `htComfyReadWorkflow(payload)` | `comfyui:read-workflow` | `invoke` | 读取指定工作流模板 JSON |
| `htComfySaveWorkflow(payload)` | `comfyui:save-workflow` | `invoke` | 保存工作流模板 JSON（含文件名路径遍历拦截） |
| `htComfyDeleteWorkflow(payload)` | `comfyui:delete-workflow` | `invoke` | 删除指定工作流模板 |
| `htComfyGetPluginPath()` | `comfyui:get-plugin-path` | `invoke` | 查询已解析的 `Plugin/ComfyUIGen` 目录信息 |
| `htComfyImportWorkflow(workflowData, workflowName)` | `import-and-convert-workflow` | `invoke` | 调用后端 `WorkflowTemplateProcessor.js` 转换并保存导入的 API 格式模板 |
| `htComfyValidateWorkflow(workflowData)` | `validate-workflow-template` | `invoke` | 校验 ComfyUI API 格式工作流 JSON 结构合法性 |
| `onHtComfyWorkflowsChanged(cb)` | `comfyui:workflows-changed` | `onSignal` | 订阅工作流模板列表变更通知（返回取消订阅函数） |

## 统一响应与错误约定

所有 `invoke` 通道均返回结构化对象，不在跨进程边界裸抛系统路径堆栈：

```javascript
// 成功
{ success: true, data: { /* ... */ } }

// 失败
{ success: false, error: '错误原因摘要' }
```
