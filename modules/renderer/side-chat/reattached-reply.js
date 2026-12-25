/* side-chat/reattached-reply.js
 * 侧聊刷新或重开后，把仍归应用级宿主的那条回复接回画面：先用快照补齐，再随正文继续。
 * 只画，不写历史；写历史仍只有宿主。
 */
'use strict';

import { buildTerminalPayload } from '../../chat/streamTerminalPayload.js';
import { ACK_DELAY_MS } from '../hostedStreamFeed.js';
import { markPersistence } from '../persistenceMark.js';

const startedAt = messageId => Number(/^msg_(\d{13})_/.exec(messageId)?.[1]) || null;

export function createReattachedReply({ store, surface, renderer, conversation, selectedItem, topicId, loaded }) {
    const view = surface.renderer;
    let run = null, context = null;
    let state = 'waiting'; // waiting → streaming → unsaved；over 之后不再画
    let over = false, begun = null, attached, frozen, reason = '';
    const ready = new Promise(resolve => { attached = resolve; });
    const unsaved = new Promise(resolve => { frozen = resolve; });
    let queue = Promise.resolve();
    const history = () => conversation.historyRef.get() || [];
    const active = () => !over && !store.isDisposed;

    // 历史读完才画，否则会被整份渲染清掉。历史里已有它，或它不在末尾（后面还有提问），就等存上后随历史显示。
    async function start() {
        await ready;
        await loaded();
        while (active() && !store.isHistoryLoaded) await new Promise(resolve => setTimeout(resolve, 100)); // 读失败，等用户重试
        const id = run?.messageId, timestamp = startedAt(id);
        if (!active() || !id || history().some(message => message?.id === id
            || (timestamp && Number(message?.timestamp) > timestamp))) return false;
        // 标签描述符不带名字和头像，与发送时一样取自助手配置。
        const { config } = selectedItem, name = config?.name || selectedItem.name;
        context = { agentId: selectedItem.id, topicId, agentName: name, isGroupMessage: false,
            avatarUrl: selectedItem.avatarUrl || config?.avatarUrl, avatarColor: config?.avatarCalculatedColor, streamOperationId: run.operationId };
        const item = await view.startStreaming({
            id, role: 'assistant', name, content: '思考中', isThinking: true, timestamp: timestamp || Date.now(),
            replyToMessageId: history().findLast(message => message?.role === 'user')?.id,
            ...context, context,
        });
        if (item) state = 'streaming';
        return Boolean(item);
    }
    const begin = () => (begun ||= start().catch(error => { console.warn('[SideChat] reattach failed', error); return false; }));

    async function apply(facts) {
        if (!await begin()) return;
        for (const fact of facts) {
            if (!active()) return;
            if (fact.type === 'persist_failed') await freeze(fact.error);
            else if (state !== 'streaming') continue;
            else if (fact.type === 'chunk') append(fact.text);
            else if (fact.type === 'hosted_tool_calls') append({ vcpHostedToolCalls: fact.tool_calls });
            else if (fact.type === 'fc_preview') append({ vcpFcPreview: fact.preview });
        }
    }
    const append = chunk => view.appendStreaming(run.messageId, chunk, context, run.operationId);

    /** 写完了但没存上：先按已收到的全文定稿，标为未保存。 */
    async function freeze(error) {
        if (state === 'streaming') {
            const { terminal, drafts, ...snapshot } = run.snapshot;
            state = 'unsaved';
            const kind = terminal?.kind ?? 'completed';
            await view.projectStreamTerminal(run.messageId, kind === 'completed' ? terminal?.finishReason || kind : kind, context,
                buildTerminalPayload(terminal ?? { kind }, snapshot, new Map(drafts.map(draft => [draft.index, draft])), run.operationId));
        }
        reason = error;
        frozen();
    }

    async function finish() {
        over = true;
        frozen();
        await queue;
        await begun;
        return state !== 'waiting' && !store.isDisposed;
    }

    return Object.freeze({
        /** 观察已建立；此前到达的正文排着队。 */
        attach(value) { run = value; attached(); void begin(); },
        /** 交给 observeChatRun 的 onFacts：画完并隔一小段再确认，形成背压。 */
        project(facts, { catchUp }) {
            queue = queue.then(() => apply(facts)).catch(error => console.warn('[SideChat] reattach failed', error));
            const { ownerDocument } = surface.root;
            return catchUp || ownerDocument.hidden ? queue
                : Promise.all([queue, new Promise(resolve => setTimeout(resolve, ACK_DELAY_MS))]);
        },
        /** 没存上：等正文画完再返回；画面上没有这条时返回 false。 */
        async settleUnsaved() {
            if (!await begin()) return false;
            await unsaved;
            if (state === 'unsaved' && !over) markPersistence(surface.root, run.messageId, 'unsaved', reason);
            return state === 'unsaved';
        },
        /** 没存上、仍由宿主重试时的消息 ID。 */
        get unsavedId() { return state === 'unsaved' && !over ? run.messageId : null; },
        /** 存上了：以磁盘上的终稿收尾，仍是同一个气泡。read 读出终稿；画面上没有这条时返回 false。 */
        async settleSaved(read) {
            if (!await finish()) return false;
            const message = await read(run.messageId);
            if (store.isDisposed || !message || !history().some(item => item?.id === message.id)) return false;
            if (state === 'streaming') {
                const { content, assistantSegments, finishReason } = message;
                const projected = await view.projectStreamTerminal(message.id, finishReason || 'completed', context,
                    { fullResponse: content, assistantSegments, terminalMessage: message, streamOperationId: run.operationId });
                if (!projected) return false;
            }
            markPersistence(surface.root, message.id, 'saved');
            return true;
        },
        /** 没有留下内容：撤掉气泡。 */
        async withdraw() {
            if (!await finish()) return;
            view.discardStreaming(run.messageId);
            renderer.removeMessageById?.(run.messageId, false);
        },
        /** 不再由宿主负责，气泡留给窗口。 */
        release() { over = true; frozen(); },
    });
}
