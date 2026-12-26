/**
 * 语音聊天、划词助手这类辅助窗口的会话。
 * 第一次发送时建一个真实话题，此后发送、停止、重新回复都交给聊天核心；窗口只显示核心的视图。
 * 历史由核心写入，窗口不再整段保存：直接关窗或崩溃也不丢。
 */
import { createChatCoreClient, toTopic } from './chatCoreClient.js';
import { unconfirmedSubmits } from './unconfirmedSubmits.js';
import { createChatCoreStatus, describeCoreNotice, showCorePause } from './chatCoreStatus.js';

const EXPECT_MS = 5000;
const SPEECH_GRACE_MS = 1500;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sameScope = (a, b) => (!a && !b) || Boolean(a && b && a.itemId === b.itemId && a.topicId === b.topicId);

/**
 * @param {object} options
 * @param {object} options.api 窗口的 electronAPI
 * @param {() => ({ id: string, name?: string, avatarUrl?: string, avatarColor?: string } | null)} options.getAgent
 * @param {() => string} options.topicTitle 新话题的标题
 * @param {() => (object | undefined)} [options.submitOptions] 随提交交给请求组装方的参数（系统提示追加、强制流式）
 * @param {object} options.stream 本窗口的流式投影（streamManager）
 * @param {object} [options.speech] 边收边读
 * @param {{ getHistory: Function, setHistory: Function, render: Function, remove: Function, redraw: Function, settled?: Function }} options.view
 * @param {{ restore: (message: object) => void, isEmpty?: () => boolean }} options.composer 退回的提问放回输入框；
 *   isEmpty 说明输入框此刻是否空着（文字与附件都没有），签收退回的提问要靠它，见 holdReturned
 * @param {(state: { busy: boolean, replying: string | null, pending: object | null }) => void} [options.onState]
 * @param {(topicId: string | null) => void} [options.onTopic]
 * @param {(history: object[], agentName: string) => Promise<string>} [options.summarize] 关闭时为话题起名
 */
export function createAuxChatSession({
    api, getAgent, topicTitle, submitOptions = () => undefined, stream, speech = null, view, composer,
    unconfirmed = unconfirmedSubmits(),
    onState = () => {}, onTopic = () => {}, summarize = null,
    createClient = createChatCoreClient, reportError = console.error,
}) {
    let agentId = null; // 话题所属的助手：划词窗口复用时可能换人
    let topicId = null;
    let submitting = false;
    let expecting = null;
    let pending = null; // 停着等用户处理的排队：{ id, reason, text }
    let stale = false;
    let closed = false;
    const active = new Set(); // 正在显示的回复
    const optimistic = new Set(); // 已放出气泡、核心还没确认入场的提问
    const heard = new Map(); // 回复标识 -> { total, skip, timer }：重连后核心从头给全文，已经念过的不再念
    // 放回输入框的提问只在窗口内存里：这类窗口没有草稿文件，下次打开又是新话题，存了草稿也没处取。
    // 所以用户把它发出去或清掉之后才向核心签收；没处理就关窗的不签收，核心继续留着，
    // 主窗口打开这个话题时放回它的输入框并写进草稿文件，再签收。
    let held = null; // { promise, release }
    function holdReturned() {
        if (!held) {
            let release;
            const promise = new Promise(resolve => { release = resolve; });
            held = { promise, release };
        }
        return held.promise;
    }
    /** 输入框的内容变了（用户改动、发送后清空）：空了就可以签收。窗口在输入事件里调用。 */
    function composerChanged() {
        if (closed || typeof composer.isEmpty !== 'function' || composer.isEmpty() !== true) return;
        // 输入框清空了：它带着的“没等到答复的提交”记录不再用，之后再写的是新消息
        if (topicId && !submitting) unconfirmed.forget(toTopic(scope()));
        if (!held) return;
        held.release();
        held = null;
    }

    const scope = () => (topicId ? { itemType: 'agent', itemId: agentId, topicId } : null);
    const command = async (name, body) => {
        try { return await api.chatCoreCommand(name, body); }
        catch (error) { return { success: false, error: error?.message || String(error) }; }
    };
    const options = () => {
        const value = submitOptions();
        return value ? { options: value } : {};
    };
    const busy = () => submitting || Boolean(expecting) || active.size > 0 || Boolean(pending)
        || Boolean(topicId && client.isReplying(scope()));
    const notify = () => {
        try { onState({ busy: busy(), replying: [...active].at(-1) || null, pending }); }
        catch (error) { reportError('[AuxChat] state listener failed', error); }
    };
    function settleExpect() {
        clearTimeout(expecting);
        expecting = null;
    }
    // 核心收下以后、回复气泡出现之前也算在忙；重复提交等没有回复的情形由定时器放行。
    function expectReply() {
        settleExpect();
        expecting = setTimeout(() => { expecting = null; notify(); }, EXPECT_MS);
    }
    function retract(messageId) {
        if (!optimistic.delete(messageId)) return;
        view.remove(messageId);
    }

    function speak(id, text, operation) {
        const entry = heard.get(id);
        if (!speech || !entry) return;
        const drop = Math.min(entry.skip, text.length);
        entry.skip -= drop;
        const fresh = text.slice(drop);
        if (!fresh) return;
        entry.total += fresh.length;
        speech.append(id, fresh, operation);
    }
    function forgetSpeech() {
        for (const entry of heard.values()) clearTimeout(entry.timer);
        heard.clear();
        speech?.cancel();
    }

    const client = createClient({
        api,
        getScope: scope,
        describe: () => {
            const agent = getAgent() || {};
            return { name: agent.name, avatarUrl: agent.avatarUrl, avatarColor: agent.avatarColor };
        },
        stream: {
            startStreamingMessage(message) {
                active.add(message.id);
                settleExpect();
                const entry = heard.get(message.id);
                if (entry) {
                    clearTimeout(entry.timer);
                    entry.skip = entry.total;
                } else heard.set(message.id, { total: 0, skip: 0, timer: null });
                speech?.begin(message);
                notify();
                return stream.startStreamingMessage(message);
            },
            appendStreamChunk(id, chunk, context, operation) {
                const accepted = stream.appendStreamChunk(id, chunk, context, operation);
                if (accepted !== false && typeof chunk === 'string') speak(id, chunk, operation);
                return accepted;
            },
            async projectStreamTerminal(id, reason, context, payload) {
                clearTimeout(heard.get(id)?.timer);
                heard.delete(id);
                speech?.finish(id, reason, payload);
                try {
                    const projected = await stream.projectStreamTerminal(id, reason, context, payload);
                    // 画面上这一条换成核心存好的那份，之后与磁盘历史逐条相同，不必为它重画。
                    const saved = payload?.terminalMessage;
                    if (saved) view.setHistory(view.getHistory().map(entry => (entry.id === id ? saved : entry)));
                    return projected;
                } finally {
                    active.delete(id);
                    notify();
                    if (stale && !active.size) sync().catch(error => reportError('[AuxChat] history sync failed', error));
                }
            },
            discardStreamingMessage(id) {
                active.delete(id);
                // 重连时同一条回复随即从头再来：朗读先不打断，过一会儿仍没回来才停。
                const entry = heard.get(id);
                if (entry) {
                    clearTimeout(entry.timer);
                    entry.timer = setTimeout(() => { if (!active.has(id)) speech?.cancel(id); }, SPEECH_GRACE_MS);
                }
                notify();
                return stream.discardStreamingMessage(id);
            },
        },
        history: {
            sync: () => sync(),
            confirm(target, message) {
                if (!sameScope(target, scope()) || !optimistic.delete(message?.id)) return false;
                const history = view.getHistory();
                if (!history.some(entry => entry.id === message.id)) return false;
                view.setHistory(history.map(entry => (entry.id === message.id ? message : entry)));
                return true;
            },
            // 窗口自己刚做的编辑、删除已经是这个样子了。
            shows(target, change) {
                if (!sameScope(target, scope()) || change?.reread) return false;
                const history = view.getHistory();
                if (change.upsert) {
                    const shown = history.find(entry => entry.id === change.upsert.id);
                    return Boolean(shown) && same(shown, change.upsert);
                }
                return Array.isArray(change.remove) && !history.some(entry => change.remove.includes(entry.id));
            },
            // 没能入场的提问由下面的提示行显示，气泡撤掉，免得同一条出现两次。
            reconcile(entries) {
                for (const entry of entries) retract(entry.message?.id);
            },
            remove: id => view.remove(id),
        },
        queue: {
            set(target, entries) {
                if (!sameScope(target, scope())) return;
                settleExpect();
                const first = entries[0];
                pending = first ? { id: first.entryId, reason: first.error || '', text: first.message?.content || '' } : null;
                notify();
            },
        },
        returned: {
            restore(messages, target) {
                if (!sameScope(target, scope())) return;
                for (const message of messages) composer.restore(message);
                if (messages.length) holdReturned();
            },
            flush: () => held?.promise,
        },
        onActivity: notify,
        onChange: notify,
        reportError,
    });

    /** 按磁盘上的历史核对画面：只删、只补时不重画；别处改过内容才整页重画。 */
    async function sync() {
        const target = scope();
        if (!target) return;
        const disk = await api.getChatHistory(target.itemId, target.topicId);
        if (!Array.isArray(disk)) throw new Error(disk?.error || '无法读取话题历史');
        if (!sameScope(target, scope())) return;
        const known = new Set(disk.map(message => message.id));
        for (const id of known) optimistic.delete(id);
        // 还没进历史的留着：正在显示的回复、刚发出还没入场的提问。
        const kept = view.getHistory().filter(message => !known.has(message.id)
            && (active.has(message.id) || optimistic.has(message.id)));
        const next = [...disk, ...kept];
        const wanted = new Set(next.map(message => message.id));
        for (const message of view.getHistory()) if (!wanted.has(message.id)) view.remove(message.id);
        const shown = view.getHistory();
        if (shown.length <= next.length && shown.every((message, index) => same(message, next[index]))) {
            stale = false;
            for (const message of next.slice(shown.length)) {
                view.setHistory([...view.getHistory(), message]);
                await view.render(message);
            }
            return;
        }
        // 重画会丢掉正在显示的回复气泡，等它结束再对一次。
        stale = active.size > 0;
        if (!stale) await view.redraw(next);
    }

    async function ensureTopic(agent) {
        if (topicId && agentId !== agent.id) await reset();
        if (!topicId) {
            const created = await api.createNewTopicForAgent(agent.id, topicTitle());
            if (!created?.success || !created.topicId) throw new Error(created?.error || '无法新建话题');
            agentId = agent.id;
            topicId = created.topicId;
            try { onTopic(topicId); }
            catch (error) { reportError('[AuxChat] topic listener failed', error); }
            client.watch();
        }
        return toTopic(scope());
    }

    /**
     * 发送一条提问。气泡先放出；核心没收下就撤掉并抛错，由调用方把文字留在输入框。
     * 话题正在回复或有待处理的消息时核心直接拒绝，不排队。
     */
    async function send(message, { deadline } = {}) {
        const agent = getAgent();
        if (closed || !agent?.id) throw new Error('会话尚未就绪或正在关闭');
        if (busy()) throw new Error(pending ? '上一条消息还没有发出，请先处理' : '上一条还在回复中');
        submitting = true;
        notify();
        try {
            const topic = await ensureTopic(agent);
            // 上次提交没等到答复、文字留在了输入框：原样重发时沿用那次的消息标识与回执，核心已经收下的不会多出一条。
            const earlier = unconfirmed.take(topic, message);
            if (earlier) message = { ...message, id: earlier.id };
            optimistic.add(message.id);
            view.setHistory([...view.getHistory(), message]);
            await view.render(message);
            if (closed || (Number.isFinite(deadline) && Date.now() > deadline)) {
                retract(message.id);
                throw new Error('会话已关闭或消息投递已过期');
            }
            const accepted = await command('submit', {
                topic, message, trigger: 'reply', immediate: true, ...options(),
                ...(earlier ? { receipt: earlier.receipt } : {}),
            });
            unconfirmed.note(topic, message, accepted);
            if (!accepted?.success) {
                retract(message.id);
                throw new Error(accepted?.error || accepted?.code || '消息未能发出');
            }
            expectReply();
            composerChanged(); // 发出去的若正是放回的那条，输入框此刻已空
            return accepted;
        } finally {
            submitting = false;
            notify();
        }
    }

    /** 重新回复：只提交意图，旧回复在请求发出时才由核心换掉。 */
    async function regenerate(messageId) {
        const target = scope();
        if (closed || !target) return { success: false, error: '会话里还没有可以重新回复的消息' };
        const accepted = await command('submit', {
            topic: toTopic(target), removeFrom: messageId, trigger: 'reply', immediate: true, ...options(),
        });
        if (accepted?.success) {
            expectReply();
            notify();
        }
        return accepted;
    }

    const onTopicCommand = (name, extra = () => ({})) => async () => {
        const target = scope();
        if (!target) return { success: true };
        return command(name, { topic: toTopic(target), ...extra() });
    };
    // 停止带上窗口看着的那条回复：到达核心时它若已经结束，不会误停话题里后来的回复。
    const replyNow = () => [...active].at(-1) || (topicId ? client.replyOf(scope()) : null);
    const stop = onTopicCommand('stop', () => {
        const reply = replyNow();
        return reply ? { reply } : {};
    });
    /**
     * 窗口要离开这个话题（复用、关窗）：有回复在进行就停下它；刚提交、气泡还没出来的不知道标识，停话题。
     * 什么都没在进行时不发：话题留在列表里，之后别处在它里面发起的回复不该被这一下停掉。
     * 停着的排队也不动，留在话题里，主窗口打开时可以继续或撤回。
     */
    async function leave(target, reply, expected) {
        if (!reply && !expected) return;
        const stopped = await command('stop', { topic: toTopic(target), ...(reply ? { reply } : {}) });
        if (!stopped?.success) reportError('[AuxChat] stop failed', stopped?.error);
    }

    /** 窗口复用（再次划词）：停下旧话题的回复，旧话题留在话题列表里；下一次发送另建话题。 */
    async function reset() {
        const target = scope();
        const [reply, expected] = [target ? replyNow() : null, submitting || Boolean(expecting)];
        topicId = null;
        pending = null;
        stale = false;
        settleExpect();
        optimistic.clear();
        forgetSpeech();
        client.watch(); // 退订旧话题，正在显示的回复气泡随之丢弃
        active.clear();
        try { onTopic(null); }
        catch (error) { reportError('[AuxChat] topic listener failed', error); }
        if (target) await leave(target, reply, expected);
        await view.redraw([]);
        notify();
    }

    /** 关窗：停下回复，按内容给话题起名。历史早已由核心存好。 */
    async function close() {
        if (closed) return;
        closed = true;
        const target = scope();
        try {
            if (!target) return;
            await leave(target, replyNow(), submitting || Boolean(expecting));
            if (typeof summarize !== 'function') return;
            const history = await api.getChatHistory(target.itemId, target.topicId);
            if (!Array.isArray(history) || !history.length) return;
            const title = await summarize(history, getAgent()?.name || 'AI');
            if (title) await api.saveAgentTopicTitle(target.itemId, target.topicId, title);
        } catch (error) {
            reportError('[AuxChat] close failed', error);
        } finally {
            settleExpect();
            forgetSpeech();
            client.dispose();
        }
    }

    return Object.freeze({
        send,
        stop,
        regenerate,
        /** 继续暂停的排队（请求没能发出时）。 */
        resume: onTopicCommand('resume'),
        /** 撤回没能发出的那一条：提问退回输入框。 */
        withdraw: onTopicCommand('withdraw', () => ({ id: pending?.id })),
        reset,
        close,
        composerChanged,
        submitOptions: () => submitOptions(),
        topicId: () => topicId,
        isCurrent: context => Boolean(topicId && context?.agentId === agentId && context?.topicId === topicId),
        isBusy: busy,
    });
}

/**
 * 请求没能发出时的提示行：原因，加“继续”“撤回”。放在消息列表之后，随会话状态显示与收起。
 * 给了 api 时，聊天核心不在运行期间这一行改写现状（与主窗口输入框上方的那句相同，不带按钮：重试在主窗口），
 * 还在回复中的气泡停在原处；恢复后撤掉。
 * 返回 update(state)，接在会话的 onState 上。
 */
export function mountAuxChatNotice({ root, getSession, api = null, reportError = console.error }) {
    const document = root.ownerDocument;
    const row = document.createElement('div');
    row.className = 'aux-chat-notice';
    row.setAttribute('role', 'status');
    row.hidden = true;
    const text = document.createElement('span');
    text.className = 'aux-chat-notice-text';
    const button = (label, action) => {
        const element = document.createElement('button');
        element.type = 'button';
        element.className = 'aux-chat-notice-button';
        element.textContent = label;
        element.addEventListener('click', async () => {
            element.disabled = true;
            try {
                const result = await getSession()?.[action]();
                if (result && !result.success) text.textContent = `操作未完成：${result.error || '未知错误'}`;
            } catch (error) {
                reportError('[AuxChat] notice action failed', error);
            } finally {
                element.disabled = false;
            }
        });
        return element;
    };
    const buttons = [button('继续', 'resume'), button('撤回', 'withdraw')];
    row.append(text, ...buttons);
    root.after(row);
    let pending = null;
    let core = null;
    const render = () => {
        const down = describeCoreNotice(core);
        row.hidden = !down && !pending;
        row.replaceChildren(text, ...(down ? [] : buttons));
        if (down) text.textContent = down.text;
        else if (pending) text.textContent = `消息尚未发出：${pending.reason || '等待处理'}`;
        showCorePause(root, Boolean(down));
    };
    if (typeof api?.onChatCoreState === 'function') {
        createChatCoreStatus({ api, reportError, onChange: state => { core = state; render(); } });
    }
    return state => {
        pending = state.pending || null;
        render();
    };
}
