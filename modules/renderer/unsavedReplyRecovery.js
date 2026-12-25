// Keep the failed terminal in memory for this window, independently of its DOM.
export function createUnsavedReplyRecovery(root, services) {
    const doc = root.ownerDocument;
    const pending = new Map();
    const ownerOf = context => (context?.isGroupMessage ? context.groupId : context?.agentId);
    const keyOf = (context, id) => JSON.stringify([ownerOf(context), context?.topicId, id]);
    let observer;

    function refresh() {
        const itemId = services.getSelection()?.id;
        const topicId = services.getTopicId();
        for (const entry of pending.values()) {
            if (ownerOf(entry.context) !== itemId || entry.context.topicId !== topicId) {
                entry.notice.remove();
                entry.preview?.remove();
                continue;
            }
            const nodes = root.querySelectorAll('.message-item[data-message-id]');
            const original = Array.from(nodes).find(node => node !== entry.preview
                && node.dataset.messageId === entry.message.id);
            if (original) entry.preview?.remove();
            else if (entry.context.isGroupMessage) { entry.notice.remove(); continue; } // 历史读取时带着它，不用另画
            if (!original && !root.contains(entry.preview)) {
                const bubble = doc.createElement('article');
                bubble.className = 'message-item assistant';
                bubble.dataset.messageId = entry.message.id;
                bubble._vcpMessageModel = entry.message; // 右键菜单从这里认出它
                const body = doc.createElement('div');
                body.className = 'md-content';
                body.style.whiteSpace = 'pre-wrap';
                body.textContent = entry.message.content;
                bubble.append(body);
                entry.preview = bubble;
            }
            if (!original) place(entry, Array.from(nodes));
            const host = original || entry.preview;
            host.dataset.vcpPersistenceState = 'unsaved';
            if (entry.notice.parentNode !== host) host.append(entry.notice);
        }
    }

    /** 补画的气泡放在比它早的消息后面：切回话题时历史还在陆续画出来，先画的位置会不对。 */
    function place({ preview, message }, nodes) {
        const earlier = nodes.findLast(node => node !== preview && !(Number(node._vcpMessageModel?.timestamp) > message.timestamp));
        if (!earlier) { if (!root.contains(preview)) root.append(preview); }
        else if (nodes[nodes.indexOf(earlier) + 1] !== preview) earlier.after(preview);
    }

    function settle(context, id) {
        const entry = pending.get(keyOf(context, id));
        if (!entry) return false;
        drop(keyOf(context, id));
        const host = entry.notice.parentNode;
        entry.notice.remove();
        if (host) {
            host.dataset.vcpPersistenceState = 'saved';
            delete host.dataset.vcpPersistenceError;
            host.removeAttribute('aria-label');
            host.removeAttribute('title');
        }
        return true;
    }

    function drop(key) {
        pending.delete(key);
        if (!pending.size) { observer?.disconnect(); observer = null; }
    }

    /** 用户删掉了它：气泡和提示都不再补画。返回它的上下文；没有这一条时返回 null。 */
    function discard(id) {
        const [key, entry] = [...pending].find(([, value]) => value.message.id === id) ?? [];
        if (!entry) return null;
        drop(key);
        entry.notice.remove();
        entry.preview?.remove();
        return entry.context;
    }

    function watch(key, entry) {
        pending.set(key, entry);
        if (!observer) {
            observer = new doc.defaultView.MutationObserver(refresh);
            observer.observe(root, { childList: true, subtree: true });
        }
        refresh();
    }

    /** 群聊回复没存上：由主进程重试，这里只提示，直到 settle。 */
    function note(context, id) {
        const key = keyOf(context, id);
        if (!context?.isGroupMessage || !context.topicId || pending.has(key)) return;
        const notice = doc.createElement('div');
        notice.setAttribute('role', 'status');
        notice.textContent = '保存失败';
        watch(key, { context: { ...context }, message: { id }, notice, preview: null });
    }

    function retain(projected, error) {
        const { context, messageId } = projected;
        if (!context?.agentId || !context.topicId || context.isGroupMessage ||
            context.topicId === 'assistant_chat' || context.topicId.startsWith('sidechat_')) return;
        const key = keyOf(context, messageId);
        const terminal = projected.history?.find(m => m.id === messageId && m.role === 'assistant');
        if (!terminal || pending.has(key)) return;
        const message = structuredClone(terminal);
        const notice = doc.createElement('div');
        notice.setAttribute('role', 'status');
        const label = doc.createElement('span');
        const button = doc.createElement('button');
        button.type = 'button';
        button.textContent = '重试保存';
        const failed = reason => { label.textContent = `回复未保存：${reason?.message || reason} `; };
        failed(error);
        notice.append(label, button);
        const entry = { context: { ...context }, message, notice, preview: null };
        button.addEventListener('click', async () => {
            if (button.disabled || !pending.has(key)) return;
            button.disabled = true;
            label.textContent = '正在保存原回复 ';
            try {
                await services.historyPersistence.commit({ messageId, context: entry.context,
                    content: message.content, history: [message], finishReason: message.finishReason });
            } catch (writeError) {
                failed(writeError);
                button.disabled = false;
                return;
            }
            settle(entry.context, message.id);
        });
        watch(key, entry);
    }
    return {
        retain, note, discard,
        settle, // 已存上（点重试，或宿主自动补存）
        has: (context, id) => pending.has(keyOf(context, id)),
        dispose() {
            observer?.disconnect();
            for (const entry of pending.values()) {
                entry.notice.remove();
                entry.preview?.remove();
            }
            pending.clear();
        },
    };
}