'use strict';

/*
 * 后台任务记录。ExecutePowerShell 带 isLongRunning:true，或同步等待超时，命令就转为后台任务：
 * 调用先返回 taskId，命令在原终端里继续跑，回执回来后结果写进这里，供 QueryBackgroundTask / ListBackgroundTasks 读取。
 * - 元数据落盘（先写 .tmp 再改名，读的一方不会看到半截文件），Chat 重启后还查得到；当时还在跑的任务标成 lost
 *   （PTY 随 Chat 一起结束了，结果拿不回来）。
 * - 条数上限和保留期：超出条数先删最早结束的；结束超过保留期的删掉。正在跑的不删。
 * - 输出只留尾部，落盘再截短。写入前已经打码（调用方传进来的是 redactSecrets 之后的文本）。
 * 参考上游 VCPToolBox Plugin/LinuxShellExecutor/core/TaskStore.js。本模块不碰 PTY，没有加载副作用。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const STATE_VERSION = 1;
const DEFAULT_STORE_OPTIONS = Object.freeze({
    maxTasks: 50,
    retentionMs: 24 * 60 * 60 * 1000,
    outputTailChars: 64 * 1024,
    persistedTailChars: 16 * 1024,
    persistDelayMs: 250,
});
const FINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'lost']);

function createTaskId(now) {
    return `bg-${now.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function createBackgroundTaskStore(options = {}) {
    const config = { ...DEFAULT_STORE_OPTIONS, ...options };
    const file = config.file || null;
    const now = config.now || Date.now;
    /** @type {Map<string, object>} */
    const tasks = new Map();
    let persistTimer = null;

    function isFinal(task) {
        return FINAL_STATUSES.has(task.status);
    }

    function load() {
        if (!file) return;
        let parsed;
        try {
            parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('[PowerShellExecutor] 后台任务记录读取失败:', error.message);
            return;
        }
        let changed = false;
        for (const item of Array.isArray(parsed?.tasks) ? parsed.tasks : []) {
            if (!item || typeof item.taskId !== 'string') continue;
            const task = { ...item, output: typeof item.output === 'string' ? item.output : '' };
            if (!isFinal(task)) {
                // 上次 Chat 退出时还在跑：PTY 已经没了，结果拿不回来
                task.status = 'lost';
                task.endedAt = task.endedAt || now();
                task.note = 'Chat 重启时任务仍在运行，终端已随之结束，结果没有取回。';
                changed = true;
            }
            tasks.set(task.taskId, task);
        }
        if (prune() || changed) schedulePersist();
    }

    function persistNow() {
        if (!file) return;
        if (persistTimer) {
            clearTimeout(persistTimer);
            persistTimer = null;
        }
        const payload = {
            version: STATE_VERSION,
            savedAt: new Date(now()).toISOString(),
            tasks: [...tasks.values()].map(task => ({
                ...task,
                output: task.output.slice(-config.persistedTailChars),
            })),
        };
        try {
            fs.mkdirSync(path.dirname(file), { recursive: true });
            const temp = `${file}.${process.pid}.tmp`;
            fs.writeFileSync(temp, JSON.stringify(payload, null, 2), 'utf8');
            fs.renameSync(temp, file);
        } catch (error) {
            console.warn('[PowerShellExecutor] 后台任务记录写入失败:', error.message);
        }
    }

    function schedulePersist() {
        if (!file || persistTimer) return;
        persistTimer = setTimeout(persistNow, config.persistDelayMs);
        persistTimer.unref?.();
    }

    /** 删掉过期和超额的已结束任务；返回是否删过 */
    function prune() {
        let removed = false;
        const cutoff = now() - config.retentionMs;
        for (const task of tasks.values()) {
            if (isFinal(task) && (task.endedAt || task.startedAt) < cutoff) {
                tasks.delete(task.taskId);
                removed = true;
            }
        }
        if (tasks.size > config.maxTasks) {
            const finished = [...tasks.values()].filter(isFinal)
                .sort((a, b) => (a.endedAt || a.startedAt) - (b.endedAt || b.startedAt));
            while (tasks.size > config.maxTasks && finished.length > 0) {
                tasks.delete(finished.shift().taskId);
                removed = true;
            }
        }
        return removed;
    }

    function create({ terminalId, command, mode, startedAt = null }) {
        const at = now();
        const task = {
            taskId: createTaskId(at),
            terminalId,
            command,
            mode, // long-running：调用方要求立即返回；timeout：同步等待超时转来
            status: 'running',
            startedAt: Number.isFinite(startedAt) ? startedAt : at, // 命令真正开始的时间，不是转后台的时间
            endedAt: null,
            receipts: [],
            output: '',
            note: '',
        };
        tasks.set(task.taskId, task);
        prune();
        schedulePersist();
        return task;
    }

    function get(taskId) {
        return typeof taskId === 'string' ? tasks.get(taskId) || null : null;
    }

    function update(taskId, patch) {
        const task = get(taskId);
        if (!task) return null;
        Object.assign(task, patch);
        if (isFinal(task) && !task.endedAt) task.endedAt = now();
        if (isFinal(task)) prune();
        schedulePersist();
        return task;
    }

    function setOutput(taskId, text) {
        const task = get(taskId);
        if (!task) return;
        task.output = String(text || '').slice(-config.outputTailChars);
        schedulePersist();
    }

    function list() {
        return [...tasks.values()].sort((a, b) => b.startedAt - a.startedAt);
    }

    function flush() {
        persistNow();
    }

    return { config, load, create, get, update, setOutput, list, prune, flush, isFinal };
}

module.exports = { createBackgroundTaskStore, DEFAULT_STORE_OPTIONS };
