'use strict';

// 恢复任务在核心每次 ready 时追加。只等第一次启动的 Promise 会漏掉后续恢复。
async function waitForStableTask(current) {
    let pending;
    do {
        pending = current();
        await pending;
    } while (pending !== current());
}

// 调用方按依赖顺序列出步骤。某个插件释放失败不能阻止后续持久化或进程回收。
async function runCleanupSteps(steps, logger = console) {
    const failures = [];
    for (const [name, stop] of steps) {
        try {
            await stop();
        } catch (error) {
            failures.push({ name, error });
            logger.warn(`[Main] Cleanup failed: ${name}`, error);
        }
    }
    return failures;
}

module.exports = { waitForStableTask, runCleanupSteps };