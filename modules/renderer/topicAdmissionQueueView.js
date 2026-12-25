const sameScope = (a, b) => a && b && a.itemType === b.itemType
    && a.itemId === b.itemId && a.topicId === b.topicId;

/** 暂挂消息的显示。排队在聊天核心里（单聊与群聊），这里只画它报来的行，撤回与继续都是发给核心的命令。 */
export function createTopicAdmissionQueueView({ parent, before = null, api, getScope, notify }) {
    const doc = parent.ownerDocument;
    const root = doc.createElement('section');
    root.className = 'topic-admission-queue';
    root.setAttribute('aria-label', '暂挂消息');
    root.setAttribute('aria-live', 'polite');
    root.hidden = true;
    const style = doc.createElement('style');
    style.textContent = `
.topic-admission-queue{margin:0 0 8px;padding:8px;border:1px solid var(--border-color);border-radius:12px;background:rgba(127,127,127,.06);max-height:180px;overflow:auto}
.topic-admission-row{display:flex;align-items:center;gap:8px;padding:6px;font-size:12px}
.topic-admission-avatar{width:24px;height:24px;border-radius:50%;object-fit:cover}
.topic-admission-label{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.topic-admission-status{color:var(--secondary-text);font-size:11px}
.topic-admission-action{border:0;border-radius:6px;background:rgba(127,127,127,.12);color:inherit;cursor:pointer;padding:3px 7px}
.topic-admission-action:disabled{opacity:.45;cursor:wait}`;
    root.append(style);
    parent.insertBefore(root, before);
    const coreEntries = new Map(); // 话题 -> 排队
    let disposed = false;
    const pending = new Set();
    const labels = { queued: '等待入场', failed: '已暂停' };

    const act = async (entry, resume) => {
        if (disposed || pending.has(entry.entryId)) return;
        pending.add(entry.entryId);
        render();
        try {
            const topic = entry.topic || { ownerType: 'agent', ownerId: entry.scope.itemId, topicId: entry.scope.topicId };
            // 停着的一轮群聊不是一条排队：“×”是结束这一轮
            const result = resume ? await api.chatCoreCommand('resume', { topic })
                : entry.round ? await api.chatCoreCommand('stop', { topic })
                    : await api.chatCoreCommand('withdraw', { topic, id: entry.entryId });
            if (!result?.success) throw new Error(result?.error || result?.code || '操作失败');
        } catch (error) {
            notify?.(error.message || String(error), 'warning');
        } finally {
            pending.delete(entry.entryId);
            render();
        }
    };
    function render() {
        if (disposed) return;
        for (const child of [...root.children]) if (child !== style) child.remove();
        const visible = [...coreEntries.values()].flat().filter(entry => sameScope(entry.scope, getScope()));
        root.hidden = !visible.length;
        for (const entry of visible) {
            const row = doc.createElement('div');
            row.className = 'topic-admission-row';
            if (entry.message.avatarUrl) {
                const avatar = doc.createElement('img');
                avatar.className = 'topic-admission-avatar';
                avatar.src = entry.message.avatarUrl;
                avatar.alt = '';
                row.append(avatar);
            }
            const label = doc.createElement('span');
            label.className = 'topic-admission-label';
            const content = typeof entry.message.content === 'string'
                ? entry.message.content : entry.message.content?.text || '';
            label.textContent = `${entry.message.name || '用户'}：${content || '附件消息'}`;
            label.title = label.textContent;
            const status = doc.createElement('span');
            status.className = 'topic-admission-status';
            status.textContent = labels[entry.state] || entry.state;
            status.title = entry.error || status.textContent;
            row.append(label, status);
            if (entry.state === 'failed') {
                const resume = doc.createElement('button');
                resume.type = 'button';
                resume.className = 'topic-admission-action';
                resume.textContent = '继续';
                resume.disabled = pending.has(entry.entryId);
                resume.addEventListener('click', () => { void act(entry, true); });
                row.append(resume);
            }
            const cancel = doc.createElement('button');
            cancel.type = 'button';
            cancel.className = 'topic-admission-action';
            cancel.textContent = '×';
            cancel.setAttribute('aria-label', entry.round ? '结束这一轮发言' : '撤回暂挂消息');
            cancel.title = entry.round ? '结束这一轮发言' : '撤回暂挂消息';
            cancel.disabled = pending.has(entry.entryId);
            cancel.addEventListener('click', () => { void act(entry, false); });
            row.append(cancel);
            root.append(row);
        }
    }
    return {
        setCore(scope, list) {
            const key = `${scope.itemType}/${scope.itemId}/${scope.topicId}`;
            if (list.length) coreEntries.set(key, list);
            else coreEntries.delete(key);
            render();
        },
        selectionChanged: render,
        dispose() {
            disposed = true;
            root.remove();
        },
    };
}