'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createRunRegistry } = require('./runRegistry');
const { createRunJournal } = require('./journal');
const { createPartialReplies, INTERRUPTED } = require('./partialReplies');
const { createResidency } = require('./residency');
const { STREAM_LEVELS } = require('../streamSubscriptions');
const { readStartupSettings } = require('../../utils/startupSettings');

/**
 * settings.json 的 streamRuntime。没写就是默认值；某一项或整个设为 false 退回原来的行为。
 * 会让别的程序连进来的 remote、以及把正文给桌面挂件看的 monitorTail 默认关闭，只有写 true 才开。
 */
function readRuntimeSettings(file) {
    let saved = readStartupSettings(file).streamRuntime ?? {};
    if (saved === false) saved = { resident: false, monitor: false, recovery: false };
    const { resident, monitor, recovery, monitorTail, remote, port } = saved;
    return { resident: resident !== false, monitor: monitor !== false, recovery: recovery !== false,
        monitorTail: monitorTail === true, remote: remote === true, port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 0 };
}

/**
 * 运行态的共享、驻留和崩溃恢复，设计见 docs/VChat-Stream-Core-Pn-Runtime.md。
 * historyQueue：没存上的群聊回复当场交给它补回；侧聊由窗口重试，不交。onReplySettled：交出的那条已有着落。
 * stopReply、stopGroupReply 是应用已有的停止，这里只在核对代际之后调用。
 */
function createStreamRuntime({ settings, dir, pendingDir, stopReply, stopGroupReply, confirm, residency: windows, onGrantsChanged = () => {},
    historyQueue = null, onReplySettled = () => {}, onInterruptedChanged = () => {}, log = () => {}, logger = console, timing = {} }) {
    const registry = createRunRegistry({ logger });
    const journal = settings.recovery ? createRunJournal({ file: path.join(dir, 'runs.jsonl'), logger }) : null;
    const partials = settings.recovery ? createPartialReplies({ dir: pendingDir, logger, ...timing.partials }) : null;
    let access = null, grants = null;
    const endpointFile = path.join(dir, 'endpoint.json');

    if (journal) registry.subscribe((type, run) => {
        if (run.temporary) return; // 临时会话随窗口消失，没有可恢复的
        if (type === 'open') { journal.open(run); partials.open(run); }
        else if (type === 'text') partials.text(run);
        else if (type === 'change' && run.state === 'saving') partials.settle(run);
        else if (type === 'change' && run.state === 'unsaved') partials.save(run);
        else if (type === 'settled') partials.release(run);
        else if (type === 'end') {
            journal.done(run.operationId);
            const { messageId, context } = run;
            if (run.outcome === 'unsaved') partials.keep(run, run.itemType === 'group' && historyQueue
                ? kept => historyQueue.adopt({ ...kept, onSettled: () => onReplySettled({ messageId, context }) }) : null);
            else partials.remove(run);
        }
    });

    const snapshot = ({ level = STREAM_LEVELS.STATUS } = {}) => ({
        runs: registry.list().map(run => ({ ...registry.describe(run),
            ...(level === STREAM_LEVELS.TAIL && !run.temporary ? { tail: registry.tailOf(run).text } : {}) })),
        interrupted: journal?.interrupted ?? [],
    });

    const residency = settings.resident && windows ? createResidency({ generating: () => registry.list().some(run => run.state !== 'unsaved'), ...windows, connections: () => access?.connections ?? 0, log, logger, ...timing.residency }) : null;

    let history = historyQueue;
    const inTopic = ({ itemId, topicId }) => run => run.itemId === itemId && (!topicId || run.topicId === topicId);

    /** 上次中断的一条还该不该报，不该报时返回 null。reported：报过时消息在，之后不在就是用户删了。 */
    function stillInterrupted(run, messages) {
        const message = messages?.find(item => item?.id === run.messageId && !item.isThinking);
        if (message ? !JSON.stringify(message.content ?? '').includes(INTERRUPTED) : !messages || run.reported) return null;
        return { ...run, reported: Boolean(message) };
    }

    /** 当场换上新的中断列表；条数变了才通知界面。 */
    function updateInterrupted(left) {
        const before = journal.interrupted.length;
        void journal.settle(left);
        if (left.length !== before) onInterruptedChanged();
    }

    /** 历史队列刚写完一份历史：里面删掉或改写了的中断消息不再报。 */
    function historyWritten({ history: messages, ...written }) {
        const listed = journal?.interrupted ?? [], here = inTopic(written);
        if (!listed.some(here)) return;
        const left = listed.map(run => (here(run) ? stillInterrupted(run, messages) : run)).filter(Boolean);
        if (left.length !== listed.length || left.some((run, index) => run.reported !== listed[index].reported)) updateInterrupted(left);
    }

    /** 话题（不给 topicId 就是整个助手或群）已删除：正在生成的不再另存，中断记录也不留。 */
    function topicDeleted(scope) {
        if (!journal) return;
        const here = inTopic(scope), listed = journal.interrupted;
        for (const run of registry.list()) {
            if (!here(run)) continue;
            journal.done(run.operationId);
            partials.remove(run);
        }
        if (listed.some(here)) updateInterrupted(listed.filter(run => !here(run)));
    }

    /** 上次没做完的运行现在还该不该报：终稿已在、消息或话题已删除的不报；读不到历史的留着。 */
    async function verify(runs) {
        const left = [];
        for (const run of runs) {
            let messages;
            try { messages = await history.peek(run); }
            catch { left.push(run); continue; }
            const kept = stillInterrupted(run, messages);
            if (kept) left.push(kept);
        }
        return left;
    }

    /**
     * 历史已由历史队列并好（mergePending）之后调用：核对上次没结束的运行。
     * 只报告，不重新请求模型，也不重放工具。
     */
    async function recover(queue) {
        if (!journal) return [];
        history = queue;
        const { pending, lost } = await journal.load();
        const plain = ({ event: _event, ...run }) => run;
        const known = await verify(lost.map(plain)), found = await verify(pending.map(plain));
        await journal.settle([...known, ...found]);
        if (found.length) log('replies-interrupted', { count: found.length });
        return found;
    }

    /** 中断列表：给出之前再核对一次，其间删掉的不再报。 */
    async function refresh() {
        const listed = journal?.interrupted ?? [];
        if (!listed.length || !history) return;
        const left = await verify(listed);
        if (left.length !== listed.length && journal.interrupted.length === listed.length) await journal.settle(left);
    }

    /** 正常退出时还没收到内容的：没有可留的，也不算中断。 */
    const unanswered = () => (journal ? registry.list().filter(run => !run.temporary && !registry.received(run)) : []);

    async function startAccess() {
        if (!settings.remote || access) return null;
        const { createGrants } = require('./grants');
        const { createAccessServer } = require('./accessServer');
        grants = createGrants({ file: path.join(dir, 'grants.json'), onRevoke: id => access?.disconnect(id), logger });
        await grants.load();
        const server = createAccessServer({ registry, grants, snapshot, refresh, confirm, port: settings.port, logger, onChange: onGrantsChanged,
            stop: run => (run.itemType === 'group' ? stopGroupReply(run) : stopReply(run)), ...timing.access });
        const port = await server.listen();
        access = server;
        await fs.promises.mkdir(dir, { recursive: true });
        await fs.promises.writeFile(endpointFile, JSON.stringify({ port, pid: process.pid, key: server.key }), { mode: 0o600 });
        onGrantsChanged();
        return port;
    }

    return Object.freeze({
        settings, observe: registry.observe, subscribe: registry.subscribe, snapshot, recover, startAccess,
        hold: window => residency?.hold(window) ?? false,
        refresh, historyWritten, topicDeleted,
        clearInterrupted: async () => { await journal?.settle([]); },
        /** 系统关机：当场了结，不等异步写入。 */
        finishSync() {
            for (const run of unanswered()) { journal.doneSync(run.operationId); partials.remove(run); }
            partials?.flushRemovedSync();
        },
        grants: () => grants?.list() ?? [],
        async revoke(id) {
            try { return await grants?.revoke(id) ?? false; }
            finally { onGrantsChanged(); }
        },
        async dispose() {
            residency?.dispose();
            for (const run of unanswered()) { journal.done(run.operationId); partials.remove(run); }
            if (access) {
                await access.close();
                await fs.promises.rm(endpointFile, { force: true }).catch(() => {});
            }
            await partials?.stop();
            await journal?.flush();
        },
    });
}

module.exports = { createStreamRuntime, readRuntimeSettings };
