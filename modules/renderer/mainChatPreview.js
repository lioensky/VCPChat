// 只投影当前窗口的点击。真实的消息、回复标识与退回的全文都来自核心。
export function createMainChatPreview({ root, input, manager, render, selected, history, showRows, update, command }) {
    const bubble = id => id && [...root.children].find(node => node.dataset?.messageId === id);
    const pending = new Map();
    let rows = [];
    let thinking = null;
    let active = null;
    let stopping = null;

    function paintRows() {
        const visible = [...rows, ...pending.values()].filter(row => !stopping?.rows.includes(row.message.id));
        showRows(visible);
    }

    function finishPreview(target, reply = null) {
        if (!target || target !== thinking) return;
        thinking = null;
        target.resolve(reply);
        if (!reply) bubble(target.id)?.remove();
    }

    function begin(message = null, guest = null) {
        if (thinking || active) return null;
        const item = selected();
        let resolve;
        const ready = new Promise(done => { resolve = done; });
        const target = thinking = {
            id: 'pending_' + crypto.randomUUID(), message, resolve, ready, at: performance.now(), guestId: guest?.agentId,
        };
        const model = {
            id: target.id, role: 'assistant', name: item.name, isThinking: true, timestamp: Date.now(),
            avatarUrl: item.avatarUrl, avatarColor: item.config?.avatarCalculatedColor, content: '',
            ...(guest ? { ...guest, hostAgentId: item.id, isGuestMessage: true } : {}),
        };
        Promise.resolve(render(model)).then(node => {
            if (thinking !== target && node?.dataset.messageId === target.id) node.remove();
        }).catch(error => console.error('[ChatCore] 思考气泡显示失败', error));
        update();
        return target;
    }

    function enqueue(scope, message) {
        let resolve;
        const receipt = new Promise(done => { resolve = done; });
        const row = { scope, message, entryId: message.id, state: 'queued', receipt, resolve };
        pending.set(message.id, row);
        paintRows();
        return row;
    }

    function submitted(target, result) {
        if (!target) return;
        if (target.receipt) {
            target.resolve(result?.id);
            if (!result?.success || result.replayed || (result.messageId && result.messageId !== target.message.id)) {
                pending.delete(target.message.id);
                paintRows();
            }
        } else if (thinking === target) {
            target.entry = result?.id;
            if (!result?.success || result.queued || result.replayed) finishPreview(target);
        }
        update();
    }

    function setRows(entries) {
        rows = entries;
        for (const row of rows) {
            pending.delete(row.message.id);
            for (const id of row.message._mergedSubmitIds || []) pending.delete(id);
            if ((row.message.id && row.message.id === thinking?.message?.id) || row.entryId === thinking?.entry) {
                finishPreview(thinking);
            }
        }
        paintRows();
    }

    function admit(message) {
        if (pending.delete(message.id)) paintRows();
    }

    function start(turn, message) {
        if (active) end(active);
        // 后端开始答复前，旧消息还在历史中。预览交接后继续收起（含随后分批上屏的旧批次），失败时原地还原。
        const replaceIds = new Set(turn.replaces || []);
        const replaced = new Set();
        const claim = node => {
            if (!node || !replaceIds.has(node.dataset?.messageId) || replaced.has(node)) return;
            node.dataset.pendingReplacement = turn.id;
            node.classList.add('regenerate-hidden');
            replaced.add(node);
        };
        if (replaceIds.size > 0) {
            for (const node of root.children) claim(node);
        }
        const Observer = replaced.size < replaceIds.size ? root?.ownerDocument?.defaultView?.MutationObserver : null;
        const observer = Observer ? new Observer(records => {
            for (const record of records) {
                for (const node of record.addedNodes) claim(node);
            }
            if (replaced.size >= replaceIds.size) observer.disconnect();
        }) : null;
        observer?.observe(root, { childList: true });
        active = {
            id: turn.id, question: turn.questionId, at: performance.now() - turn.questionAgeMs,
            replaced, observer,
        };
        const target = thinking;
        if (!target) return;
        if ((target.entry && target.entry !== turn.entryId)
            || (target.message && target.message.id !== turn.questionId)) {
            finishPreview(target);
            return;
        }
        // 同一气泡交给 streamManager，避免两次入场动画。
        const node = bubble(target.id);
        // 旧占位的署名和头像已画入 DOM，作者不同时由流式渲染器重建。
        if (node && target.guestId !== (message?.isGuestMessage ? message.agentId : undefined)) {
            node.remove();
        } else if (node) {
            node.dataset.messageId = turn.id;
            node._vcpMessageModel = message;
        }
        if (stopping?.id === target.id) stopping.id = turn.id;
        finishPreview(target, turn.id);
    }

    // 确认前只在输入框预览文字，不写草稿、不签收。用户在此期间改过的原样保留。
    function undoText(state) {
        if (!state?.text) return;
        if (input.value === state.text) input.value = state.before;
        else state.edited = true;
        state.text = null;
    }

    function restore(messages, scope) {
        for (const message of messages) admit(message);
        const state = messages.some(m => stopping?.previewed.has(m.id)) ? stopping : null;
        undoText(state);
        manager.restoreSentDrafts(messages, scope, state?.edited ? state.previewed : null);
        if (state?.ended) rollback(state);
    }

    function rollback(state) {
        if (stopping !== state) return;
        stopping = null;
        undoText(state);
        state.user?.classList.remove('regenerate-hidden');
        if (state.node) {
            delete state.node.dataset.stopPending;
            state.node.classList.remove('regenerate-hidden');
            if (!state.ended) state.node.classList.add(...state.classes);
        }
        paintRows();
        update();
    }

    function end(turn) {
        if (active?.id === turn.id) {
            active.observer?.disconnect();
            for (const node of active.replaced) {
                delete node.dataset.pendingReplacement;
                node.classList.remove('regenerate-hidden');
            }
            active = null;
        }
        if (thinking && ((thinking.entry && thinking.entry === turn.entryId)
            || (turn.questionId && thinking.message?.id === turn.questionId))) finishPreview(thinking);
        const state = stopping;
        if (!state || state.id !== turn.id) return;
        state.ended = true;
        if (turn.phase !== 'retracted') {
            state.user?.classList.remove('regenerate-hidden');
            state.node?.classList.remove('regenerate-hidden');
        }
        if (state.node) delete state.node.dataset.stopPending;
        // 退回项和终帧可能分开到达。核心没有退回提问时撤掉预测的那一段。
        const pendingReturn = state.rows.some(id => state.previewed.has(id));
        if (!state.text || (!pendingReturn && turn.phase !== 'retracted')) rollback(state);
    }

    async function stop(body) {
        const target = thinking?.id === body.reply ? thinking : null;
        const source = target || active;
        const id = target?.message?.id || source?.question;
        const question = id && performance.now() - source.at <= body.retractWithinMs
            ? target?.message || history().find(m => m.id === id) : null;
        const queued = [...rows, ...pending.values()].map(row => row.message).filter(m => m.id && m.role === 'user');
        const messages = question ? [question, ...queued] : queued;
        const node = bubble(body.reply);
        const state = stopping = {
            id: body.reply, node, user: bubble(question?.id), before: input.value, previewed: new Set(),
            rows: queued.map(m => m.id), classes: ['streaming', 'thinking'].filter(c => node?.classList.contains(c)),
        };
        if (node) {
            node.dataset.stopPending = 'true';
            node.classList.remove('streaming', 'thinking');
            node.classList.toggle('regenerate-hidden', Boolean(question));
        }
        state.user?.classList.add('regenerate-hidden');
        const texts = [];
        for (const m of messages) {
            // 排队行的 preview 可能截断，只拿窗口里有全文的。
            if (m._mergedSubmitIds?.length) continue; // 等核心退回合并全文，不能预填首条缓存
            const text = manager.getSentDraft(m.id)?.content ?? (m === question ? m.content : '');
            if (typeof text === 'string' && text) {
                texts.push(text);
                state.previewed.add(m.id);
            }
        }
        if (texts.length) input.value = state.text = [...texts, ...(input.value ? [input.value] : [])].join('\n\n');
        paintRows();
        update();
        try {
            // 首帧还在路上时等它的标识，不能无条件中止下一条回复。
            const reply = target ? await target.ready : body.reply;
            const result = reply ? await command('stop', { ...body, reply }) : { success: true, stale: true };
            if (!result?.success || result.stale) rollback(state);
            return result;
        } catch (error) {
            rollback(state);
            throw error;
        }
    }

    function reset() {
        if (stopping) rollback(stopping);
        finishPreview(thinking);
        if (active) end(active);
        rows = [];
        pending.clear();
    }

    return {
        begin, enqueue, submitted, setRows, admit, start, end, restore, stop, reset,
        busy: () => Boolean(thinking || active || rows.length || pending.size),
        interruptible: () => !stopping && thinking ? { id: thinking.id } : null,
        stopping: id => Boolean(stopping && stopping.id === id),
    };
}
