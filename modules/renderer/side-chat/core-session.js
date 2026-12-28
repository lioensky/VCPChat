/* side-chat/core-session.js
 * 辅助对话在聊天核心的一端：提交意图，订阅这个子话题的视图，把内容交给侧栏自己的渲染器。
 * 请求、收流、排队与保存都在核心；这里不发请求、不保存回复。
 */
'use strict';

import { createChatCoreClient } from '../chatCoreClient.js';
import { createTopicAdmissionQueueView } from '../topicAdmissionQueueView.js';

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// 画面上的消息可能多出渲染时加的字段：存下的每个字段都一致就算同一条
const sameStored = (stored, shown) => Boolean(shown)
    && Object.keys(stored).every(key => sameJson(stored[key], shown[key]));

export function createSideChatCoreSession({
    api,
    createClient = createChatCoreClient,
    scope, // { itemType: 'agent', itemId, topicId }：子话题
    describe,
    renderer,
    historyRef,
    repository,
    queueParent,
    queueBefore = null,
    notify,
    whenLoaded = () => Promise.resolve(),
    // 没在看的时候（标签不可见）问主窗口的视图：它带着全部话题进行中的回复
    isReplyingElsewhere = () => false,
    // 同上：那条回复的标识（停止时带上）；不知道时为 null
    replyElsewhere = () => null,
    restoreReturned,
    flushDraft = () => {},
    onChange = () => {},
    reportError = console.error,
}) {
    const topic = { ownerType: 'agent', ownerId: scope.itemId, topicId: scope.topicId };
    const live = new Set(); // 画面上进行中的回复
    const optimistic = new Set(); // 先出了气泡、核心还没确认入场的提问
    let hidden = new Set(); // 重新回复时先收起的消息；请求发出前它们还在历史里
    let queued = [];
    let client = null;
    let disposed = false;
    let syncing = Promise.resolve();

    const queueView = createTopicAdmissionQueueView({
        parent: queueParent,
        before: queueBefore,
        // 群聊的排队不在侧栏显示
        api: { chatCoreCommand: (...args) => api.chatCoreCommand(...args) },
        getScope: () => scope,
        notify,
    });

    const history = () => historyRef.get() || [];
    function drop(ids) {
        const gone = new Set(ids);
        if (!history().some(message => gone.has(message?.id))) return;
        for (const id of gone) renderer.removeMessageById?.(id, false);
        historyRef.set(history().filter(message => !gone.has(message?.id)));
    }

    /** 按磁盘上的历史校正画面：只动有变化的消息，进行中的回复与还没确认的提问留在原处。 */
    async function syncNow() {
        await whenLoaded();
        if (disposed) return;
        // 读盘期间收尾的回复可能还不在读到的那份里，不能当成被删掉了
        const liveAtRead = new Set(live);
        const disk = await repository.getHistory(scope.itemId, 'agent', scope.topicId);
        if (disposed || !Array.isArray(disk)) return;
        const current = history();
        const stored = disk.filter(message => !hidden.has(message?.id));
        const ids = new Set(stored.map(message => message.id));
        for (const id of [...optimistic]) if (ids.has(id)) optimistic.delete(id);
        const pending = current.filter(message => !ids.has(message?.id)
            && (live.has(message?.id) || liveAtRead.has(message?.id) || optimistic.has(message?.id)));
        const next = [...stored, ...pending];
        const kept = new Set(next.map(message => message.id));
        const before = new Map(current.map(message => [message?.id, message]));
        for (const message of current) if (!kept.has(message?.id)) renderer.removeMessageById?.(message.id, false);
        // 已有消息次序没变、新消息都排在它们之后时逐条补；否则整体重画。
        const survivors = current.filter(message => kept.has(message?.id)).map(message => message.id);
        const order = next.filter(message => before.has(message.id)).map(message => message.id);
        const firstNew = stored.findIndex(message => !before.has(message.id));
        const lastOld = stored.findLastIndex(message => before.has(message.id));
        const appendOnly = sameJson(survivors, order) && (firstNew === -1 || firstNew > lastOld);
        historyRef.set(next.map(message => (pending.includes(message) || !before.has(message.id) || !sameStored(message, before.get(message.id))
            ? message : before.get(message.id))));
        if (!appendOnly) {
            await renderer.renderHistory?.(next);
        } else {
            for (const message of stored) {
                const was = before.get(message.id);
                if (!was) await renderer.renderMessage(message);
                else if (!sameStored(message, was)) await renderer.updateMessageUI?.(message.id, message);
            }
        }
        onChange();
    }
    function sync() {
        syncing = syncing.catch(() => {}).then(syncNow);
        return syncing;
    }

    function settle(id) {
        if (!live.delete(id)) return;
        // 重新回复没能发出请求时旧回答还在历史里，按磁盘放回来
        if (hidden.size) {
            hidden = new Set();
            sync().catch(error => reportError('[SideChat] history sync failed', error));
        }
        onChange();
    }

    function start() {
        if (disposed || client) return;
        client = createClient({
            api,
            getScope: () => scope,
            describe,
            preview: {
                start(turn) {
                    if (!turn.replaces?.length) return;
                    for (const id of turn.replaces) hidden.add(id);
                    drop(turn.replaces);
                },
                end() {},
                admit() {},
                reset() {},
            },
            stream: {
                startStreamingMessage: message => renderer.startStreamingMessage(message),
                appendStreamChunk: (id, chunk, context) => renderer.appendStreamChunk(id, chunk, context),
                projectStreamTerminal: (...args) => renderer.projectStreamTerminal(...args),
                discardStreamingMessage: id => renderer.discardStreamingMessage?.(id),
            },
            history: {
                sync,
                confirm(_scope, message) {
                    const shown = history().find(item => item?.id === message?.id);
                    if (!shown) return false;
                    if (optimistic.delete(message.id)) {
                        historyRef.set(history().map(item => item.id === message.id ? message : item));
                        return true;
                    }
                    return sameStored(message, shown);
                },
                shows(_scope, change) {
                    if (!Array.isArray(change?.remove)) return false;
                    for (const id of change.remove) hidden.delete(id);
                    drop(change.remove);
                    onChange();
                    return true;
                },
                reconcile(entries) {
                    // 先出了气泡却被排进队里的提问：气泡收回，排队那一行显示它
                    const waiting = entries.map(entry => entry.message?.id).filter(id => optimistic.has(id));
                    for (const id of waiting) optimistic.delete(id);
                    drop(waiting);
                },
                remove: id => drop([id]),
            },
            queue: {
                set(target, entries) {
                    queued = entries;
                    queueView.setCore(target, entries);
                    onChange();
                },
            },
            returned: {
                restore: messages => {
                    drop(messages.map(message => message?.id).filter(id => optimistic.delete(id)));
                    restoreReturned(messages);
                },
                flush: () => flushDraft(),
            },
            // 进行中的回复在一帧的最后才更新（通知先于更新发出），按钮等它更新完再摆一次
            onActivity: () => queueMicrotask(() => { if (!disposed) onChange(); }),
            onChange,
            reportError,
        });
        client.onTurn(event => {
            if (event.type === 'start') { live.add(event.messageId); onChange(); }
            else if (event.type !== 'data') settle(event.messageId);
        });
        client.watch();
    }

    /** 不可见时断开视图（同源连接有上限）；画面上进行中的回复先收起，重新可见时由第一帧带回全文。 */
    function stop() {
        if (!client) return;
        client.dispose();
        client = null;
        for (const id of [...live]) {
            renderer.discardStreamingMessage?.(id);
            drop([id]);
        }
        live.clear();
        // 收起的旧回答此后是否被换掉，由重新可见时读到的磁盘内容决定
        hidden = new Set();
        onChange();
    }

    const command = (name, body = {}) => api.chatCoreCommand(name, { topic, ...body });
    const isReplying = () => live.size > 0 || (client ? client.isReplying(scope) : isReplyingElsewhere(scope) === true);

    return Object.freeze({
        resume: start,
        suspend: stop,
        get watching() { return Boolean(client); },
        isReplying,
        hasQueue: () => queued.length > 0,
        /** 排队暂停的原因；没有暂停时为空。 */
        pausedReason: () => queued.find(entry => entry.state === 'failed')?.error || '',
        isBusy: () => isReplying() || queued.length > 0,
        sync,
        /** 这个子话题在核心里的地址。 */
        topic: () => topic,
        submit: body => command('submit', body),
        /** 带上此刻显示着的那条回复：停止到达核心时它若已经结束，不会误停下一条。没有回复在显示时（只清排队）不带。 */
        stopReply(body) {
            const reply = [...live].at(-1) || (client ? client.replyOf?.(scope) : replyElsewhere(scope)) || null;
            return command('stop', { ...body, ...(reply ? { reply } : {}) });
        },
        /** 话题空闲时先把提问画出来；核心确认入场后换成存下的那条。 */
        async showOptimistic(message) {
            optimistic.add(message.id);
            historyRef.set([...history(), message]);
            await renderer.renderMessage?.(message);
        },
        retractOptimistic(id) {
            if (optimistic.delete(id)) drop([id]);
        },
        /** 重新回复：先按换掉后的样子显示；没能发出请求的，回复收尾时按磁盘放回。 */
        hide(ids) {
            hidden = new Set([...hidden, ...ids]);
            drop(ids);
        },
        unhide() {
            hidden = new Set();
            return sync();
        },
        dispose() {
            if (disposed) return;
            stop();
            disposed = true;
            queueView.dispose();
        },
    });
}
