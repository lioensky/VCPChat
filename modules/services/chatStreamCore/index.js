'use strict';
const { createStreamCoreClient } = require('./client');

/**
 * settings.json 顶层 `chatStreamCore`，下一条消息起生效：
 * 'rust'（没有写入时）由 Rust 处理，不可用时自动用 JS；'shadow' JS 处理、Rust 只比对；'js' 或 false 退回 JS。
 */
const MODES = Object.freeze(['js', 'shadow', 'rust']);
const DEFAULT_MODE = 'rust';
function resolveMode(settings) {
    const value = settings?.chatStreamCore;
    if (value === false) return 'js';
    return MODES.includes(value) ? value : DEFAULT_MODE;
}

let client = null;
/** 整个应用共用一个进程，第一次用到时才启动。 */
const streamCore = () => client ??= createStreamCoreClient();

module.exports = {
    MODES, DEFAULT_MODE, resolveMode, streamCore,
    stopStreamCore: () => client?.stop(),
    forceStopStreamCore: () => client?.forceStop(),
};
