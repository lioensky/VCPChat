import { register } from './next-ui-apps.js';
import { createChatSurface } from '../chat/chatSurface.js';
import { createChatCoreClient, toTopic } from '../renderer/chatCoreClient.js';
import { createChatCoreStatus, describeCoreNotice, showCorePause } from '../renderer/chatCoreStatus.js';
import { submitWithReceipt, unconfirmedSubmits } from '../renderer/unconfirmedSubmits.js';

/**
 * 独立聊天：固定在打开时的话题上。发送与停止交给聊天核心，画面来自自己订阅的视图——
 * 主窗口的订阅跟着它的当前话题走，不能借用。这里不组装请求、不写历史；关掉页面不影响回复。
 */
export function mountInteractiveChat(container, context = {}) {
    const api = window.chatAPI || window.electronAPI;
    const repository = context.chat?.repository;
    const chatSnapshot = context.chat?.getSnapshot?.() || null;
    const createRenderer = context.chat?.createRenderer;
    const scope = context.scope?.child?.('next:interactive-chat') || null;
    container.innerHTML = `<section class="vcp-standalone-chat vcp-interactive-chat" aria-label="独立聊天"><header><div><h1>独立聊天</h1><p class="vcp-standalone-chat__status">当前话题</p></div></header><div class="vcp-standalone-chat__messages" tabindex="-1" aria-label="聊天消息"></div><form class="vcp-interactive-chat__composer"><textarea aria-label="消息内容" rows="2"></textarea><button type="submit">发送</button><button type="button" data-action="cancel">取消</button><p role="status" aria-live="polite"></p></form></section>`;
    const root = container.querySelector('.vcp-standalone-chat__messages');
    const form = container.querySelector('form');
    const input = form.querySelector('textarea');
    const status = form.querySelector('[role="status"]');
    const cancelButton = form.querySelector('[data-action="cancel"]');
    let submitInteractiveContent = null;
    if (!repository || typeof createRenderer !== 'function' || !chatSnapshot || typeof api?.chatCoreCommand !== 'function') {
        status.textContent = '聊天能力尚未就绪';
        return async () => { scope?.dispose?.('interactive-chat-unavailable'); container.replaceChildren(); };
    }
    const rendererOwner = createRenderer({
        root,
        mode: 'interactive',
        conversation: chatSnapshot,
        handleSendMessage: text => submitInteractiveContent?.(text),
    });
    const surface = createChatSurface({ root, renderer: rendererOwner.renderer, repository, focusTarget: input, mode: 'interactive', disposeRenderer: () => rendererOwner.dispose(), conversation: rendererOwner.conversation });
    const renderer = surface.renderer;

    const selected = chatSnapshot.selectedItem;
    const chatScope = selected?.id && chatSnapshot.topicId
        ? { itemType: selected.type || 'agent', itemId: selected.id, topicId: chatSnapshot.topicId } : null;
    const agentScope = chatScope?.itemType === 'agent' ? chatScope : null;
    let disposed = false;
    let asked = null; // 本页最后一次提交的消息
    let awaiting = false; // 提交了、回复还没结束
    let submitting = null;
    let queued = [];
    const myEntry = () => queued.find(entry => entry.message.id === asked?.id);

    let shown = null; // 消息标识 → 画面所依据的历史内容
    const snapshotOf = history => new Map(history.map(message => [message.id, JSON.stringify(message)]));
    async function syncHistory() {
        const { itemId, itemType, topicId } = chatScope;
        try {
            if (!shown) {
                const loaded = await surface.loadHistory(itemId, itemType, topicId, { initialBatch: 5, batchSize: 10, batchDelay: 80 });
                if (!loaded.stale) shown = snapshotOf(loaded.history);
                return;
            }
            const latest = await repository.getHistory(itemId, itemType, topicId);
            if (disposed || !Array.isArray(latest)) return;
            const next = snapshotOf(latest);
            // 只改动有变化的气泡：整页重画会抹掉正在接收的回复。
            for (const id of shown.keys()) if (!next.has(id)) await renderer.removeMessage(id, false);
            for (const message of latest) {
                if (!shown.has(message.id)) await renderer.renderMessage(message);
                else if (shown.get(message.id) !== next.get(message.id)) await rendererOwner.renderer.updateMessageUI?.(message.id, message, root);
            }
            shown = next;
        } catch (error) {
            if (!disposed) status.textContent = `加载失败：${error.message}`;
        }
    }

    // 群聊尚未接入聊天核心，只读显示。
    const client = agentScope && createChatCoreClient({
        api,
        getScope: () => agentScope,
        describe: () => {
            const config = selected.config || selected;
            return {
                name: config.name || selected.name,
                avatarUrl: config.avatarUrl || selected.avatarUrl,
                avatarColor: config.avatarCalculatedColor || config.avatarColor,
            };
        },
        stream: {
            startStreamingMessage: message => renderer.startStreaming(message),
            appendStreamChunk: (...args) => renderer.appendStreaming(...args),
            projectStreamTerminal: (...args) => renderer.projectStreamTerminal(...args),
            discardStreamingMessage: id => renderer.discardStreaming(id),
        },
        history: {
            sync: syncHistory,
            confirm: () => false,
            reconcile: () => {},
            remove: id => renderer.removeMessage(id, false),
        },
        queue: {
            set(_scope, entries) {
                queued = entries;
                const mine = myEntry();
                if (mine) status.textContent = mine.state === 'failed' ? `发送失败：${mine.error}` : '已加入队列';
            },
        },
        // 退回的消息由主窗口放回它的输入框并签收；这里签收会让主窗口收不到。
        returned: null,
    });
    client?.onTurn(event => {
        if (event.type === 'start') status.textContent = '正在回复';
        if (event.type !== 'end' && event.type !== 'error') return;
        if (myEntry()) return; // 结束的是排在前面的回复
        awaiting = false;
        if (event.type === 'error') status.textContent = `发送失败：${event.error || '流式连接中断'}`;
        else status.textContent = event.phase === 'completed' ? '已发送' : '已取消';
    });

    // 聊天核心不在运行时：状态行写明现状（与主窗口输入框上方的那句相同），发送先拦下、文字留着，
    // 还在回复中的气泡停在原处；恢复后撤掉。重试在主窗口的那一行上。
    let coreNotice = null;
    const coreStatus = createChatCoreStatus({
        api,
        onChange: state => {
            const shown = coreNotice;
            coreNotice = describeCoreNotice(state)?.text || null;
            if (coreNotice) status.textContent = coreNotice;
            else if (shown && status.textContent === shown) status.textContent = '';
            showCorePause(root, Boolean(coreNotice));
        },
    });

    async function submit(content) {
        const message = {
            role: 'user',
            name: context.chat.settings?.get?.()?.userName || '用户',
            content,
            timestamp: Date.now(),
            id: `msg_${Date.now()}_user_${Math.random().toString(36).substring(2, 9)}`,
            attachments: [],
        };
        asked = message;
        awaiting = true;
        status.textContent = '正在发送';
        form.setAttribute('aria-busy', 'true');
        input.disabled = true;
        try {
            // 上次提交没等到答复的原样重发：带着那次的回执与消息标识，核心已经收下的不会多出一条
            const target = toTopic(agentScope);
            const result = await submitWithReceipt(unconfirmedSubmits(), target, message, (sent, receipt) => api.chatCoreCommand(
                'submit', { topic: target, message: sent, trigger: 'reply', ...(receipt ? { receipt } : {}) },
            ));
            if (!result?.success) throw new Error(result?.error || result?.code || '消息未被接收');
            input.value = '';
            // 回复的事件可能先于答复到达，那时状态已经更新过了。
            if (status.textContent === '正在发送') status.textContent = result.queued ? '已加入队列' : '正在回复';
        } catch (error) {
            asked = null;
            awaiting = false;
            status.textContent = `发送失败：${error.message}`;
        } finally {
            form.removeAttribute('aria-busy');
            input.disabled = false;
            input.focus();
        }
    }
    const onSubmit = event => {
        event.preventDefault();
        const content = input.value.trim();
        if (!content || input.disabled) return;
        if (coreNotice) {
            status.textContent = coreNotice;
            return;
        }
        if (!client) {
            status.textContent = chatScope ? '发送失败：独立群聊尚未接入' : '发送失败：请先选择一个项目和话题。';
            return;
        }
        submitting = submit(content);
    };
    submitInteractiveContent = text => {
        input.value = String(text || '');
        form.requestSubmit();
    };
    const onCancel = async () => {
        if (!client) return;
        await submitting;
        const topic = toTopic(agentScope);
        const mine = myEntry();
        // 本页的消息还在排队时只撤回它，不打断话题里别处发起的回复。
        const withdrawing = mine?.state === 'queued';
        if (!withdrawing && !awaiting && !client.isReplying(agentScope)) return;
        // 停止带上本页看着的那条回复：到达核心时它若已经结束，不会误停话题里的下一条。
        const reply = withdrawing ? null : client.replyOf(agentScope);
        const result = await api.chatCoreCommand(withdrawing ? 'withdraw' : 'stop',
            withdrawing ? { topic, id: mine.entryId } : { topic, ...(reply ? { reply } : {}) });
        if (disposed) return;
        if (!result?.success) {
            status.textContent = `取消失败：${result?.error || '未知错误'}`;
            return;
        }
        if (withdrawing) {
            if (!input.value) input.value = asked.content;
            asked = null;
        }
        awaiting = false;
        status.textContent = '已取消';
    };
    const onInput = () => {
        if (agentScope && !input.value.trim()) unconfirmedSubmits().forget(toTopic(agentScope));
    };
    input.addEventListener('input', onInput);
    form.addEventListener('submit', onSubmit);
    cancelButton.addEventListener('click', onCancel);
    // 先订阅，视图的第一帧到达时再读历史。
    if (client) client.watch();
    else if (chatScope) void syncHistory();
    return async () => {
        disposed = true;
        submitInteractiveContent = null;
        input.removeEventListener('input', onInput);
        form.removeEventListener('submit', onSubmit);
        cancelButton.removeEventListener('click', onCancel);
        client?.dispose();
        coreStatus.dispose();
        await surface.dispose();
        scope?.dispose?.('interactive-chat-unmounted');
        container.replaceChildren();
    };
}

register({ id: 'standalone-chat-compose', title: '独立聊天', icon: 'message-circle', kind: 'internal', discoverable: false, mount: mountInteractiveChat });
