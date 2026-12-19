'use strict';

// 侧栏终端：VCPChat 自带终端（PowerShellExecutor 的 PTY 会话）在侧栏里的镜像视图
// （挂载 / 输入 / 调整大小 / 清屏 / 关闭视图 / 重启会话 / 跳转到工作区）与其数据、清屏、退出、尺寸变化事件，
// 以及 AI 命令运行记录（列表 / 读取输出 / 开始与停止变更通知）
// 主进程：modules/ipc/terminalHandlers.js（仅主窗口页面可用）
const { invoke, on } = require('../core/define');

module.exports = {
    handlers: ['modules/ipc/terminalHandlers.js'],
    roles: ['chat'],
    api: {
        terminalViewResponse: invoke('terminal:view-response', 'payload'),
        onTerminalViewRequest: on('terminal:view-request'),
        terminalCreate: invoke('terminal:create', 'options'),
        // 区分 xterm 协议应答和用户按键。
        terminalWrite: invoke('terminal:write', 'id', 'data', 'protocol'),
        terminalResize: invoke('terminal:resize', 'id', 'cols', 'rows'),
        terminalClearScreen: invoke('terminal:clear-screen', 'id'),
        terminalKill: invoke('terminal:kill', 'id'),
        terminalRestart: invoke('terminal:restart', 'id'),
        terminalChangeDirectory: invoke('terminal:cd', 'id', 'workspaceId'),
        // 终端池：中断某个终端、列出终端、终端新建或回收时的通知
        terminalInterrupt: invoke('terminal:interrupt', 'id'),
        terminalList: invoke('terminal:list'),
        onTerminalPoolChanged: on('terminal:pool-changed'),
        terminalListCommandRuns: invoke('terminal:command-runs'),
        terminalGetCommandRun: invoke('terminal:command-run', 'id', 'options'),
        terminalWatchCommandRuns: invoke('terminal:watch-command-runs'),
        terminalUnwatchCommandRuns: invoke('terminal:unwatch-command-runs'),
        onTerminalCommandRunChanged: on('terminal:command-run-changed'),
        onTerminalData: on('terminal:data'),
        onTerminalClear: on('terminal:clear'),
        onTerminalExit: on('terminal:exit'),
        onTerminalResized: on('terminal:resized'),
    },
};
