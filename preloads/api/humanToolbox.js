'use strict';

// 人类工具箱 V2（HumanToolBox）：同源契约目录、工具直调、tcr-* 历史账本、临时图像暂存、
// 工作流管理与 SSE 视图流订阅、以及 ComfyUI 工作流模板抽屉。
// 主进程：modules/ipc/humanToolboxHandlers.js
const { invoke, on, onSignal } = require('../core/define');

module.exports = {
    handlers: ['modules/ipc/humanToolboxHandlers.js'],
    roles: ['utility'],
    api: {
        // 偏好与快捷跳转
        htLoadPrefs: invoke('ht:load-prefs'),
        htSavePrefs: invoke('ht:save-prefs', 'prefs'),
        htOpenPluginManager: invoke('ht:open-plugin-manager'),
        htPinToDesktop: invoke('ht:pin-to-desktop', 'spec'),

        // 同源契约目录与工具执行
        htFetchCatalog: invoke('ht:fetch-catalog', 'forceRefresh'),
        htExecuteTool: invoke('ht:execute-tool', 'payload'),
        htQueryRecords: invoke('ht:query-records', 'query'),
        htGetRecordDetail: invoke('ht:get-record-detail', 'recordId'),

        // 图像涂鸦/上传内容寻址本地暂存 (file://) 与提示词互译
        htStageTempImage: invoke('ht:stage-temp-image', 'payload'),
        htTranslatePrompt: invoke('ht:translate-prompt', 'payload'),
        htCopyImage: invoke('ht:copy-image', 'imageUrl'),
        htSaveImageAs: invoke('ht:save-image-as', 'imageUrl'),

        // 后端无头工作流 CRUD 与 SSE 实时视图投影流
        htListWorkflows: invoke('ht:list-workflows'),
        htGetWorkflow: invoke('ht:get-workflow', 'workflowId'),
        htSaveWorkflow: invoke('ht:save-workflow', 'definition'),
        htDeleteWorkflow: invoke('ht:delete-workflow', 'workflowId'),
        htStartWorkflowRun: invoke('ht:start-workflow-run', 'payload'),
        htCancelWorkflowRun: invoke('ht:cancel-workflow-run', 'payload'),
        htGetWorkflowRun: invoke('ht:get-workflow-run', 'runId'),
        onHtWorkflowEvent: on('ht:workflow-event'),

        // ComfyUI 专属模板抽屉扩展通道
        htComfyGetConfig: invoke('comfyui:get-config'),
        htComfySaveConfig: invoke('comfyui:save-config', 'config'),
        htComfyGetWorkflows: invoke('comfyui:get-workflows'),
        htComfyReadWorkflow: invoke('comfyui:read-workflow', 'payload'),
        htComfySaveWorkflow: invoke('comfyui:save-workflow', 'payload'),
        htComfyDeleteWorkflow: invoke('comfyui:delete-workflow', 'payload'),
        htComfyGetPluginPath: invoke('comfyui:get-plugin-path'),
        htComfyImportWorkflow: invoke('import-and-convert-workflow', 'workflowData', 'workflowName'),
        htComfyValidateWorkflow: invoke('validate-workflow-template', 'workflowData'),
        onHtComfyWorkflowsChanged: onSignal('comfyui:workflows-changed'),
    },
};
