'use strict';
const { createStreamCoreClient } = require('./client');

/**
 * settings.json 顶层 `chatStreamCore`，下一条消息起生效：
 * 'js' 只用 JS；'shadow' JS 处理、Rust 只比对；'rust' 由 Rust 处理，不可用时自动用 JS。
 */
const MODES = Object.freeze(['js', 'shadow', 'rust']);
const DEFAULT_MODE = 'js';
const resolveMode = settings => (MODES.includes(settings?.chatStreamCore) ? settings.chatStreamCore : DEFAULT_MODE);

let client = null;
/** 整个应用共用一个进程，第一次用到时才启动。 */
const streamCore = () => client ??= createStreamCoreClient();

module.exports = {
    MODES, DEFAULT_MODE, resolveMode, streamCore,
    stopStreamCore: () => client?.stop(),
    forceStopStreamCore: () => client?.forceStop(),
};
