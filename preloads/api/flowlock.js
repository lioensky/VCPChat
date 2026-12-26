'use strict';

// Flowlock（心流锁）：会话与心跳在主进程，窗口取现状、发启停、收显示事件；另有插件对输入框的远程指令。
// 主进程：modules/ipc/flowlockHandlers.js（flowlock:state / control / event）、modules/ipc/desktopRemoteHandlers.js（flowlock-command）
// 渲染端：Flowlockmodules/
const { invoke, send, on } = require('../core/define');

module.exports = {
    handlers: ['modules/ipc/desktopRemoteHandlers.js', 'modules/ipc/flowlockHandlers.js'],
    roles: ['chat'],
    api: {
        onFlowlockCommand: on('flowlock-command'),
        onFlowlockRequest: on('flowlock:request'),
        sendFlowlockRpcResponse: send('flowlock:response', 'data'),
        flowlockState: invoke('flowlock:state'),
        flowlockControl: invoke('flowlock:control', (command, payload = {}) => [command, payload]),
        onFlowlockEvent: on('flowlock:event'),
    },
};