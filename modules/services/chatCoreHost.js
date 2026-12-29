'use strict';

// 聊天核心在主进程的一端：窗口的意图交给核心，并订阅核心的事件流。
// 单聊的请求体由核心自己组装、发出；只有“先压缩上下文”（prepare 的 kind: compact）还要主窗口来做。
const crypto = require('crypto');
const { createChatCoreEffects } = require('./chatCoreEffects');
const { createChatCoreRuntime } = require('./chatCoreRuntime');
const { createChatCoreMaterials } = require('./chatCoreMaterials');

const COMMANDS = new Set(['submit', 'stop', 'withdraw', 'resume', 'confirm-returned', 'history', 'waiting']);
const SETTLED = new Set(['completed', 'cancelled', 'failed', 'retracted']);
// 语音、划词窗口只交意图：改历史与读排队全文仍只归主窗口。
const AUX_COMMANDS = new Set(['submit', 'stop', 'withdraw', 'resume', 'confirm-returned']);
const RECONNECT_MS = 1000;
// 会让核心开始回复的命令：交出去之前先把这个话题的运行态推到最新。
const STARTS_REPLY = new Set(['submit', 'resume']);
// 提交没有等到答复（超时、连接断开）时，核心可能已经收下：隔这么久带着同一份回执再问，合计约一分半，
// 够核心按最长的退避重启一次。
const SUBMIT_RETRY_MS = [500, 1000, 2000, 5000, 10000, 15000, 30000, 30000];
const FATE_UNKNOWN = new Set(['TIMEOUT', 'UNAVAILABLE']);

function createChatCoreHost({
    ipcMain, getService, getWindow, getAuxWindows = () => [], hooks, runtimeSources = null, materialSources, logger = console,
    submitRetryMs = SUBMIT_RETRY_MS,
}) {
    const waiting = new Map(); // 核心在等主窗口答复的 prepare（单聊只有压缩）
    const listeners = new Set();
    // 核心事件流里各话题的现状：进行中的回复、还有排队或待退回的话题。只供主进程判断“忙不忙”。
    const replying = new Map(); // 回复标识 → { topic, speaker, phase, since }
    // 活跃回合元数据（仅主进程内部可见，绝不透出给窗口）：供访客邀请令牌核验与并发消歧。
    const turnMeta = new Map(); // 回复标识 → { replyId, topic, speaker, questionId, entryId, phase, inviteCap }
    const pending = new Set(); // 话题键
    const starting = new Map(); // 话题键 → 话题：有排队且没停着，下一条回复马上开始
    const keyOf = topic => `${topic?.ownerId}/${topic?.topicId}`.toLowerCase();
    let controller = null;
    let stopped = false;

    // 核心进程的现状（lifecycle 的 state）：窗口据此写明“未运行，正在重新启动”或起不来的原因。
    const STARTING = { status: 'starting', code: null, message: '聊天核心正在启动', attempt: 0, retryAt: null };
    const serviceStateNow = () => getService()?.state || STARTING;
    const down = state => state.status === 'restarting' || state.status === 'blocked' || state.status === 'stopped';
    async function client() {
        const service = getService();
        // start() 不会绕过退避：正在启动的等同一次启动，在等重启或已停下的立即失败。
        const ready = service && (service.client || await service.lifecycle.start().catch(() => null));
        if (!ready) {
            const state = serviceStateNow();
            throw Object.assign(new Error(down(state) && state.message ? state.message : '聊天核心未启动'), { code: 'CORE_UNAVAILABLE' });
        }
        return service.client;
    }
    const liveContents = () => {
        const contents = getWindow()?.webContents;
        return contents && !contents.isDestroyed() ? contents : null;
    };
    const toWindow = (channel, payload) => liveContents()?.send(channel, payload);
    const toChatWindows = (channel, payload) => {
        toWindow(channel, payload);
        for (const window of getAuxWindows()) {
            if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) window.webContents.send(channel, payload);
        }
    };
    // 回复结束之后的事（通知、命名、心流锁、窗口刷新）由 chatReplyFinish 订阅 onFinished，不在这里。
    const finishListeners = new Set();
    const effects = createChatCoreEffects({
        hooks, onFinished: payload => { for (const listener of finishListeners) listener(payload); },
    });
    listeners.add(effects.accept);
    // 核心自己组装请求体要用的两样：推送的运行态、按需取的材料。都只在主进程，不经窗口。
    const runtime = runtimeSources ? createChatCoreRuntime({ client, sources: runtimeSources, logger }) : null;
    listeners.add(createChatCoreMaterials({ client, sources: materialSources, logger }).accept);
    // 事件流断了（核心退出、连接中断）：手里的现状不再可信，全部清掉，
    // 否则退出确认、isBusy、isAgentReplying 会一直以为还有回复在进行。重连后的第一帧（reset）会重建。
    function lost() {
        waiting.clear(); replying.clear(); turnMeta.clear(); pending.clear(); starting.clear();
    }
    function accept(frame) {
        if (frame.reset) lost();
        if (frame.reset) void runtime?.reset();
        if (frame.activity) {
            const before = new Map(replying);
            replying.clear();
            for (const item of frame.activity) {
                replying.set(item.id, {
                    topic: item.topic, speaker: item.speaker || null, phase: item.phase || null,
                    since: before.get(item.id)?.since || Date.now(),
                });
            }
        }
        for (const item of frame.queues || []) {
            // 群话题一轮里两位成员之间没有回复在流，但这一轮还没完。
            if (item.queue?.length || item.returned?.length || item.round) pending.add(keyOf(item.topic));
            else pending.delete(keyOf(item.topic));
            if (item.queue?.length && !item.paused) starting.set(keyOf(item.topic), item.topic);
            else starting.delete(keyOf(item.topic));
        }
        for (const turn of frame.turns || []) {
            // gone：核心已不再保留这条回复，它等的答复也不必再给。
            if (turn.gone || (turn.phase && turn.phase !== 'waiting')) waiting.delete(turn.id);
            if (turn.gone || SETTLED.has(turn.phase)) {
                turnMeta.delete(turn.id);
                continue;
            }
            const prev = turnMeta.get(turn.id);
            turnMeta.set(turn.id, {
                replyId: turn.id,
                topic: turn.topic || prev?.topic || null,
                speaker: turn.speaker !== undefined ? (turn.speaker || null) : (prev?.speaker || null),
                questionId: turn.questionId !== undefined ? (turn.questionId || null) : (prev?.questionId || null),
                entryId: turn.entryId !== undefined ? (turn.entryId || null) : (prev?.entryId || null),
                phase: turn.phase || prev?.phase || 'waiting',
                inviteCap: typeof turn.inviteCap === 'string' && turn.inviteCap ? turn.inviteCap : (prev?.inviteCap || null),
            });
        }
        // 单聊话题（主聊天、辅助对话、语音、划词）的请求体由核心自己组装，到这里的只有“先压缩上下文”。
        // 主窗口刷新期间到的留在 waiting 里，页面起来后经 chat-core:waiting 取走。
        for (const request of frame.prepare || []) {
            // 群话题到这里的只有 JEV 裁决，由主进程答复（chatCoreGroup 订阅同一帧），不转给窗口。
            if (request.topic?.ownerType === 'group') continue;
            // 压缩只有主窗口能做：没有窗口就当场答复，免得核心一直等到超时。
            if (request.kind === 'compact' && !liveContents()) {
                void prepared({ topic: request.topic, id: request.id, error: '上下文需要先压缩，但没有可用的窗口' });
                continue;
            }
            waiting.set(request.id, request);
            toWindow('chat-core:prepare', request);
        }
        for (const listener of listeners) {
            try { listener(frame); } catch (error) { logger.error('[ChatCore] listener failed', error); }
        }
    }
    async function watch() {
        while (!stopped) {
            try {
                controller = new AbortController();
                for await (const frame of (await client()).chatHostFrames({ signal: controller.signal })) accept(frame);
            } catch (error) {
                if (!stopped && error?.code !== 'CORE_UNAVAILABLE') logger.warn('[ChatCore] event stream lost', error?.message || error);
            }
            lost();
            if (!stopped) await new Promise(resolve => setTimeout(resolve, RECONNECT_MS));
        }
    }
    /**
     * 提交一律带回执：没等到答复时，这次提交是否已被收下并不知道，不能就此告诉用户“失败”（核心随后可能照发）。
     * 带着同一份回执再提交是幂等的：已经收下的原样给出当时的答复（replayed），没收下的这次收下。
     * 只有核心明确拒绝、或请求根本没发出去，才算失败；始终问不到结果的，如实说“不确定”。
     */
    async function submit(body) {
        const receipt = body?.receipt || {
            key: `host:${crypto.randomUUID()}`,
            fingerprint: crypto.createHash('sha256').update(JSON.stringify(body ?? null)).digest('hex'),
        };
        const request = { ...body, receipt };
        let maybeAccepted = false;
        for (let attempt = 0; ; attempt++) {
            try {
                return { success: true, ...await (await client()).chat('submit', request) };
            } catch (error) {
                if (FATE_UNKNOWN.has(error?.code)) maybeAccepted = true;
                // 核心给了明确的答复，或从头到尾没发出去过：就是失败。
                if (!maybeAccepted || !(FATE_UNKNOWN.has(error?.code) || error?.code === 'CORE_UNAVAILABLE')) {
                    return { success: false, error: error?.message || String(error), code: error?.code };
                }
                if (stopped || attempt >= submitRetryMs.length) {
                    logger.error('[ChatCore] submit unconfirmed', receipt.key, error?.message || error);
                    // 带上这次用的回执：窗口把草稿放回输入框时记下它，用户原样重发时带着同一份，
                    // 核心已经收下的原样答复（replayed），不会多出一条（modules/renderer/unconfirmedSubmits.js）。
                    return {
                        success: false, code: 'SUBMIT_UNCONFIRMED', unconfirmed: true, receipt,
                        error: '聊天核心没有答复，这次提交是否已被收下尚不确定。草稿已保留，原样重发不会重复。',
                    };
                }
                logger.warn(`[ChatCore] submit got no answer (${error?.code}), asking again with the same receipt`, receipt.key);
                await new Promise(resolve => setTimeout(resolve, submitRetryMs[attempt]));
            }
        }
    }
    async function command(name, body) {
        if (runtime && STARTS_REPLY.has(name)) await runtime.watchTopic(body?.topic?.topicId).catch(() => {});
        if (name === 'submit') return submit(body);
        try {
            return { success: true, ...await (await client()).chat(name, body) };
        } catch (error) {
            return { success: false, error: error?.message || String(error), code: error?.code };
        }
    }
    async function prepared(answer) {
        const result = await command('prepared', answer);
        waiting.delete(answer.id);
        return result;
    }

    // 调用方按本应用自己的窗口对象认，不看页面报来的任何字符串；页面里嵌的子框架一律不认。
    const topFrame = event => event.senderFrame === event.sender?.mainFrame;
    const isMain = event => topFrame(event) && event.sender === getWindow()?.webContents;
    const isAux = event => topFrame(event) && getAuxWindows().some(window => (
        window && !window.isDestroyed() && window.webContents === event.sender
    ));
    const fromWindow = handler => (event, ...args) => (
        isMain(event) ? handler(...args) : { success: false, error: '仅主窗口可用' }
    );
    const fromChatWindow = handler => (event, ...args) => (
        isMain(event) || isAux(event) ? handler(event, ...args) : { success: false, error: '仅聊天窗口可用' }
    );
    ipcMain.handle('chat-core:command', fromChatWindow((event, name, body) => (
        (isMain(event) ? COMMANDS : AUX_COMMANDS).has(name) ? command(name, body) : { success: false, error: '未知命令' }
    )));
    ipcMain.handle('chat-core:prepare-failed', fromWindow((topic, id, error) => prepared({ topic, id, error: String(error || '请求组装失败') })));
    ipcMain.handle('chat-core:compacted', fromWindow((topic, id) => prepared({ topic, id, compacted: true })));
    ipcMain.handle('chat-core:waiting', fromWindow(() => [...waiting.values()]));
    // 窗口用只读令牌直接订阅视图，正文不经主进程转发。
    ipcMain.handle('chat-core:view', fromChatWindow(async () => {
        try {
            await client();
            const { port, viewToken } = getService().lifecycle.handshake;
            return { success: true, url: `http://127.0.0.1:${port}/v1/chat/view`, token: viewToken };
        } catch (error) { return { success: false, error: error?.message || String(error) }; }
    }));
    ipcMain.handle('chat-core:state', fromChatWindow(() => serviceStateNow()));
    // 起不来的故障排除后由用户重试；只认主窗口。
    ipcMain.handle('chat-core:retry', fromWindow(async () => {
        await getService()?.retry?.();
        return serviceStateNow();
    }));
    void watch();

    return {
        command,
        prepared,
        /** 话题即将被删除：停下它的回复且不保存，排队与待退回的消息一并丢弃。只在主进程使用。 */
        discard: topic => command('discard', { topic }),
        /** 推给核心的运行态；来源变了调 refresh()。没有配置来源时为 null。 */
        runtime,
        /** 话题正在回复，或还有排队、待退回的消息。scope 是主进程通用的 { itemId, topicId }。 */
        isBusy(scope) {
            const key = keyOf({ ownerId: scope?.itemId, topicId: scope?.topicId });
            return pending.has(key) || [...replying.values()].some(item => keyOf(item.topic) === key);
        },
        /**
         * 这位助手名下（任一单聊话题）有回复在进行，或有排队马上要开始。except 是正在收尾的那条回复，不算。
         * 读的是事件流已经给到的现状，不另外询问核心；停着等用户处理的排队不算。
         */
        isAgentReplying(agentId, { except = null } = {}) {
            const mine = topic => topic?.ownerType === 'agent' && String(topic.ownerId).toLowerCase() === String(agentId).toLowerCase();
            for (const [id, item] of replying) if (id !== except && mine(item.topic)) return true;
            for (const topic of starting.values()) if (mine(topic)) return true;
            return false;
        },
        /** 仅主进程使用：返回活跃回合元数据快照（不含 inviteCap）。 */
        getActiveTurn(replyId) {
            const entry = typeof replyId === 'string' ? turnMeta.get(replyId) : null;
            if (!entry) return null;
            return {
                replyId: entry.replyId,
                topic: entry.topic ? { ...entry.topic } : null,
                speaker: entry.speaker,
                questionId: entry.questionId,
                entryId: entry.entryId,
                phase: entry.phase,
            };
        },
        /** 仅主进程使用：对 SHA-256 摘要恒定时间比对，按一次性回合令牌定位活跃回合（快照不含 inviteCap）。 */
        findActiveTurnByInviteCap(token) {
            if (typeof token !== 'string' || !token) return null;
            const candidate = crypto.createHash('sha256').update(token, 'utf8').digest();
            let matched = null;
            for (const entry of turnMeta.values()) {
                if (!entry.inviteCap) continue;
                const expected = crypto.createHash('sha256').update(entry.inviteCap, 'utf8').digest();
                if (crypto.timingSafeEqual(candidate, expected)) matched = entry;
            }
            if (!matched) return null;
            return {
                replyId: matched.replyId,
                topic: matched.topic ? { ...matched.topic } : null,
                speaker: matched.speaker,
                questionId: matched.questionId,
                entryId: matched.entryId,
                phase: matched.phase,
            };
        },
        /** 全部进行中的回复，供诊断快照使用。 */
        activity: () => [...replying].map(([id, item]) => ({
            requestId: id, operation: 'chat:reply', state: item.phase,
            ownerType: item.topic?.ownerType, ownerId: item.topic?.ownerId, topicId: item.topic?.topicId,
            ...(item.speaker ? { speaker: item.speaker } : {}),
            ageMs: Date.now() - item.since,
        })),
        /** 有回复正在进行：退出前据此提示。停着等用户处理的排队不算。 */
        hasActiveWork: () => replying.size > 0,
        onFrame(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        /** 每条回复结束（或再也等不到结局）时调用一次：{ id, topic, phase, error, message, pressure, lost? }。 */
        onFinished(listener) { finishListeners.add(listener); return () => finishListeners.delete(listener); },
        /** 核心进程的现状变了（main.js 接 lifecycle 的 state 事件）：告诉各聊天窗口；不在运行时手里的现状作废。 */
        serviceState(state) {
            if (state.status !== 'ready') lost();
            toChatWindows('chat-core:state', state);
        },
        state: serviceStateNow,
        stop() { stopped = true; controller?.abort(); runtime?.stop(); },
    };
}

module.exports = { createChatCoreHost };
