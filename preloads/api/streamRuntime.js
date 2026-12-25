'use strict';

// 正在生成的回复的运行状态，只读。桌面的性能监视器按自己的节奏取，V工程订阅 stream-runtime 主题后收推送。
// 主进程：modules/services/streamRuntime/host.js（按调用页面校验，其他窗口拿到 null）
const { invoke, on } = require('../core/define');

module.exports = {
    handlers: ['modules/services/streamRuntime/host.js'],
    roles: ['desktop', 'utility'],
    api: {
        getStreamRuntime: invoke('stream-runtime:snapshot'),
        onStreamRuntimeChanged: on('stream-runtime:changed').roles('utility'),
    },
};
