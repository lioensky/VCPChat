/* side-chat/message-edit.js
 * In-place editing of a side chat message. The edited text is written back to
 * the side topic only; the main chat history watcher is left alone.
 */
'use strict';

export function createSideChatMessageEditor({
    doc,
    getHistory,
    setHistory,
    mutateHistory,
    rerender,
    isBusy,
    onSavingChange,
    toast
}) {
    let active = null;

    function textOf(message) {
        const content = message?.content;
        if (typeof content === 'string') return content;
        return typeof content?.text === 'string' ? content.text : '';
    }

    function removeEditor() {
        if (!active) return;
        const { messageItem, editor } = active;
        editor.remove();
        messageItem.classList.remove('side-chat-editing');
        active = null;
    }

    function close() {
        if (!active?.saving) removeEditor();
    }

    async function save() {
        if (!active || active.saving) return;
        const { messageItem, messageId, input } = active;
        if (isBusy?.()) {
            toast?.('回复生成中，结束后再保存', 'warning');
            return;
        }
        const history = getHistory() || [];
        const index = history.findIndex(m => m?.id === messageId);
        if (index === -1) {
            toast?.('这条消息已不在历史中', 'warning');
            close();
            return;
        }
        const newText = input.value;
        if (newText === textOf(history[index])) {
            close();
            return;
        }
        // 只改这一条的正文：在哪一份历史上做都一样（画面上的、刚从磁盘读到的），其余字段与别的消息不动。
        const applyEdit = list => {
            const at = list.findIndex(m => m?.id === messageId);
            if (at === -1) return null;
            const base = list[at];
            const next = list.slice();
            next[at] = {
                ...base,
                content: base.content && typeof base.content === 'object' ? { ...base.content, text: newText } : newText,
            };
            return next;
        };

        const editing = active;
        editing.saving = true;
        editing.input.disabled = true;
        editing.saveBtn.disabled = true;
        editing.cancelBtn.disabled = true;
        editing.editor.setAttribute('aria-busy', 'true');
        onSavingChange?.(true);
        try {
            // 交的不是窗口手里的整份历史：在最新历史上改这一条，核心其间存下的回复不受影响。
            const result = await mutateHistory(latest => {
                const next = applyEdit(latest);
                if (!next) throw new Error('这条消息已不在历史中');
                return next;
            });
            if (active !== editing) return;
            if (result && (result.success === false || result.error)) {
                throw new Error(result.error || '未知错误');
            }
            // Publish the acknowledged history before admitting another send.
            const shown = getHistory() || history;
            setHistory(applyEdit(shown) || shown);
            editing.saving = false;
            close();
            rerender(messageId, newText);
        } catch (error) {
            if (active === editing) {
                console.warn('[SideChat] Failed to save edited message:', error);
                const detail = error?.message || String(error);
                const reason = /\b(EPERM|EACCES)\b/.test(detail) ? '文件被占用或没有写入权限'
                    : /\bENOSPC\b/.test(detail) ? '磁盘空间不足' : String(detail).slice(0, 80);
                toast?.(`保存失败：${reason}。编辑内容已保留，请稍后重试。`, 'error');
            }
        } finally {
            editing.saving = false;
            editing.input.disabled = false;
            editing.saveBtn.disabled = false;
            editing.cancelBtn.disabled = false;
            editing.editor.removeAttribute('aria-busy');
            onSavingChange?.(false);
        }
    }

    function start(messageItem, message) {
        if (active?.saving || isBusy?.()) return;
        if (!messageItem || !message?.id) return;
        if (active?.messageItem === messageItem) {
            active.input.focus();
            return;
        }
        close();

        const editor = doc.createElement('div');
        editor.className = 'side-chat-message-editor';
        const input = doc.createElement('textarea');
        input.className = 'message-edit-textarea';
        input.value = textOf(message);
        input.setAttribute('aria-label', '编辑消息');

        const controls = doc.createElement('div');
        controls.className = 'message-edit-controls';
        const saveBtn = doc.createElement('button');
        saveBtn.type = 'button';
        saveBtn.dataset.sideChatEdit = 'save';
        saveBtn.innerHTML = '<i class="fas fa-save"></i> 保存';
        const cancelBtn = doc.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.dataset.sideChatEdit = 'cancel';
        cancelBtn.innerHTML = '<i class="fas fa-times"></i> 取消';
        controls.append(saveBtn, cancelBtn);
        editor.append(input, controls);

        saveBtn.addEventListener('click', (e) => { e.stopPropagation(); void save(); });
        cancelBtn.addEventListener('click', (e) => { e.stopPropagation(); close(); });
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                close();
            } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                void save();
            }
        });

        const column = messageItem.querySelector('.details-and-bubble-wrapper') || messageItem;
        const contentDiv = column.querySelector('.md-content');
        if (contentDiv?.nextSibling) column.insertBefore(editor, contentDiv.nextSibling);
        else column.appendChild(editor);
        messageItem.classList.add('side-chat-editing');
        active = { messageItem, messageId: message.id, input, editor, saveBtn, cancelBtn, saving: false };
        input.focus();
        input.setSelectionRange?.(input.value.length, input.value.length);
    }

    return Object.freeze({
        start,
        close,
        isEditing: (messageId) => Boolean(active && (!messageId || active.messageId === messageId)),
        dispose: removeEditor
    });
}
