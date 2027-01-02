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
.topic-admission-status{color:var(--secondary-text);font-size:11px;flex:0 1 auto;max-width:50%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.topic-admission-action{border:0;border-radius:6px;background:rgba(127,127,127,.12);color:inherit;cursor:pointer;padding:3px 7px;flex:none}
.topic-admission-action:disabled{opacity:.45;cursor:wait}
.topic-admission-notice{flex:1;min-width:0;white-space:normal;overflow-wrap:anywhere}`;
    root.append(style);
    parent.insertBefore(root, before);
    const coreEntries = new Map(); // 话题 -> 排队
    let disposed = false;
    const pending = new Set();
    const withdrawing = new Set();
    const keyOf = entry => entry.message.id || entry.entryId;
    let notice = null; // 聊天核心不在运行时的说明：{ text, action, onAction }
    let noticeBusy = false;
    const labels = { queued: '等待入场', failed: '已暂停' };

    const act = async (entry, resume) => {
        if (disposed || pending.has(entry.entryId)) return;
        pending.add(entry.entryId);
        if (!resume) withdrawing.add(keyOf(entry));
        render();
        try {
            const topic = entry.topic || { ownerType: 'agent', ownerId: entry.scope.itemId, topicId: entry.scope.topicId };
            // 停着的一轮群聊不是一条排队：“×”是结束这一行说的那一轮（已经换了一轮的话核心不动）
            const result = resume ? await api.chatCoreCommand('resume', { topic })
                : entry.round ? await api.chatCoreCommand('stop', { topic, ...(entry.roundId ? { round: entry.roundId } : {}) })
                    : await withdraw(topic, entry);
            if (!result?.success) throw new Error(result?.error || result?.code || '操作失败');
        } catch (error) {
            withdrawing.delete(keyOf(entry));
            notify?.(error.message || String(error), 'warning');
        } finally {
            pending.delete(entry.entryId);
            render();
        }
    };
    async function withdraw(topic, entry) {
        const id = entry.receipt ? await entry.receipt : entry.entryId;
        if (!id) throw new Error('该消息未进入排队');
        return api.chatCoreCommand('withdraw', { topic, id });
    }
    function render() {
        if (disposed) return;
        for (const child of [...root.children]) if (child !== style) child.remove();
        const visible = [...coreEntries.values()].flat().filter(entry => sameScope(entry.scope, getScope()) && !withdrawing.has(keyOf(entry)));
        root.hidden = !visible.length && !notice;
        if (notice) {
            // 与排队行同一种行：整句显示、不截断，起不来的故障带一个“重试”。
            const row = doc.createElement('div');
            row.className = 'topic-admission-row';
            row.dataset.coreNotice = 'true';
            row.setAttribute('role', 'status');
            const text = doc.createElement('span');
            text.className = 'topic-admission-notice';
            text.textContent = notice.text;
            row.append(text);
            if (notice.action && typeof notice.onAction === 'function') {
                const retry = doc.createElement('button');
                retry.type = 'button';
                retry.className = 'topic-admission-action';
                retry.textContent = notice.action;
                retry.disabled = noticeBusy;
                const shown = notice;
                retry.addEventListener('click', async () => {
                    if (noticeBusy) return;
                    noticeBusy = true;
                    render();
                    try { await shown.onAction(); }
                    finally { noticeBusy = false; render(); }
                });
                row.append(retry);
            }
            root.append(row);
        }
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
            const sender = entry.message.name || (entry.continuation ? '系统接续' : '用户');
            label.textContent = `${sender}：${content || '附件消息'}`;
            label.title = label.textContent;
            const status = doc.createElement('span');
            status.className = 'topic-admission-status';
            const baseStatus = labels[entry.state] || entry.state;
            status.textContent = entry.state === 'failed' && entry.error
                ? `${baseStatus}：${entry.error}`
                : baseStatus;
            status.title = entry.error || baseStatus;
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
            cancel.title = entry.round ? '结束这一轮发言' : entry.message.role === 'user' ? '撤回并放回输入框' : entry.continuation ? '取消续写任务' : '撤回暂挂消息';
            cancel.setAttribute('aria-label', cancel.title);
            cancel.disabled = pending.has(entry.entryId);
            cancel.addEventListener('click', () => { void act(entry, false); });
            row.append(cancel);
            root.append(row);
        }
    }
    return {
        setCore(scope, list) {
            const key = `${scope.itemType}/${scope.itemId}/${scope.topicId}`;
            for (const old of coreEntries.get(key) || []) {
                if (!list.some(entry => keyOf(entry) === keyOf(old))) withdrawing.delete(keyOf(old));
            }
            if (list.length) coreEntries.set(key, list);
            else coreEntries.delete(key);
            render();
        },
        /** 输入框上方的一行说明（聊天核心未运行等）；传 null 撤掉。不随话题切换。 */
        setNotice(next) {
            notice = next?.text ? next : null;
            render();
        },
        selectionChanged: render,
        dispose() {
            disposed = true;
            root.remove();
        },
    };
}