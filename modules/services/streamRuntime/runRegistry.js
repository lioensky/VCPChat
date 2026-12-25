'use strict';

const CONVERSATION = /^(agent|group):(.+)\/topic:(.+)$/;
const TAIL_CHARS = 120; // 与订阅层的 L2 相同
const TEMPORARY = /^(?:assistant_chat$|voicechat_)/; // 划词助手、语音是临时会话

/**
 * 当前正在生成的回复，设计见 docs/VChat-Stream-Core-Pn-Runtime.md。
 * 只在宿主登记正文订阅的地方旁听（observe），不解释正文、不写历史，自己出错也不影响宿主。
 *
 * 每次运行交给监听者的事件：open、change（状态变了）、text（收到新内容）、end（saved | closed | replaced | unsaved），
 * settled（以 unsaved 结束的，后来由窗口写进了历史，或用户不要了）。
 * 状态：generating 生成中，tools 工具执行中，saving 已生成正在保存，unsaved 没存上、宿主还会再试。
 */
function createRunRegistry({ logger = console, now = Date.now } = {}) {
    const runs = new Map(); // messageId → 当前代际
    const listeners = new Set();

    const safely = (what, action) => {
        try { return action(); }
        catch (error) { logger.warn(`[StreamRuntime] ${what} failed:`, error?.message || error); return undefined; }
    };
    const emit = (type, run) => { for (const listener of [...listeners]) safely(type, () => listener(type, run)); };

    function change(run, state) {
        if (run.state === state || runs.get(run.messageId) !== run) return;
        run.state = state;
        emit('change', run);
    }

    function end(run, outcome) {
        if (run.outcome) return;
        run.outcome = outcome;
        run.detach?.();
        if (runs.get(run.messageId) === run) runs.delete(run.messageId);
        emit('end', run);
        run.session = null;
    }

    function open({ messageId, operationId, session, context }, source, subscriptions) {
        const [, itemType, itemId, topicId] = CONVERSATION.exec(session.snapshot.conversationKey) ?? [];
        if (!itemType) return null;
        const previous = runs.get(messageId);
        const run = { messageId, operationId, generation: source.generation, itemType, itemId, topicId, name: String(context?.agentName ?? ''),
            temporary: TEMPORARY.test(topicId), state: 'generating', startedAt: now(), outcome: null, context, session, subscriptions };
        runs.set(messageId, run);
        if (previous) end(previous, 'replaced');
        run.detach = session.subscribe(event => {
            if (event.type === 'chunk') { change(run, 'generating'); emit('text', run); }
            else if (event.type === 'hosted_tool_calls') change(run, 'tools');
            else change(run, 'saving');
        });
        emit('open', run);
        return run;
    }

    /** 包一层订阅表：原有行为不变，只是登记、保存、结束时各记一笔。 */
    function observe(subscriptions) {
        return Object.freeze({ ...subscriptions, open(options) {
            const source = subscriptions.open(options);
            const run = safely('open', () => open(options, source, subscriptions));
            if (!run) return source;
            return Object.freeze({ ...source,
                control(event) {
                    const accepted = source.control(event);
                    if (event?.type === 'persist_failed') safely('control', () => change(run, 'unsaved'));
                    return accepted;
                },
                commit(history) {
                    const accepted = source.commit(history);
                    safely('commit', () => end(run, 'saved'));
                    return accepted;
                },
                settled() { safely('settled', () => emit('settled', run)); },
                /** unsaved：没有写进历史，宿主不会再试；message 是没写成的那条。 */
                close({ unsaved = false, message = null } = {}) {
                    const accepted = source.close();
                    safely('close', () => { run.message = message; end(run, unsaved ? 'unsaved' : 'closed'); });
                    return accepted;
                },
            });
        } });
    }

    /** 给观察者看的一行：只有状态，没有正文、话题名和工具参数。 */
    const describe = ({ messageId, operationId, generation, itemType, itemId, topicId, name, state, startedAt, temporary }) =>
        ({ messageId, operationId, generation, itemType, itemId, topicId, name, state, startedAt, temporary });

    /** 已收到正文的最后一小段，不从代理对中间切开。 */
    function tailOf(run) {
        const { text } = run.session.snapshot;
        return { length: text.length, text: [...text.slice(-2 * TAIL_CHARS)].slice(-TAIL_CHARS).join('') };
    }

    /** 收到过内容，不只是开了头。 */
    const received = run => Boolean(run.session.snapshot.text.trim() || run.session.snapshot.assistantSegments);

    return Object.freeze({
        observe, describe, tailOf, received,
        get: messageId => runs.get(messageId),
        /** 三项都对上才算同一次运行；重试、重新回复之后旧的一律对不上。 */
        match({ messageId, operationId, generation } = {}) {
            const run = runs.get(messageId);
            return run && run.operationId === operationId && run.generation === generation ? run : null;
        },
        list: () => [...runs.values()],
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    });
}

module.exports = { createRunRegistry };
