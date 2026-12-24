import { createStreamObserver } from '../chat/streamObserver.js';
import { STREAM_TERMINALS } from '../chat/streamSession.js';

/**
 * 只看一次运行的状态（level 1）或状态加尾部（level 2），不接正文。
 * target 是消息 ID 或话题；没有未提交的运行、或无权查看时返回 null。
 * done 在运行提交、作废或保存失败时完成，值是最后一个事件。
 */
export async function observeChatRun({ chatAPI, target, level = 1, onEvent, onTail }) {
    let finish, subscriptionId = null;
    const done = new Promise(resolve => { finish = resolve; });
    const observer = createStreamObserver({
        ack: chatAPI.ackChatStream,
        onTail,
        onControl(event) {
            onEvent?.(event);
            if (['committed', 'persist_failed', 'withdrawn', 'discarded'].includes(event.type)) finish(event);
        },
    });
    const release = chatAPI.onChatStreamPacket(packet => observer.receive(packet));
    const dispose = () => {
        release?.();
        observer.dispose();
        if (subscriptionId) chatAPI.unsubscribeChatStream(subscriptionId);
        subscriptionId = null;
        finish(null);
    };
    let snapshot = null;
    try { snapshot = await chatAPI.subscribeChatStream(target, level); }
    finally { if (!snapshot) dispose(); }
    if (!snapshot) return null;
    subscriptionId = snapshot.subscriptionId;
    observer.start(snapshot);
    const failed = snapshot.controls.findLast(({ event }) => event.type === 'persist_failed');
    if (failed) finish(failed.event);
    void done.then(dispose);
    return Object.freeze({ messageId: snapshot.messageId, done, dispose,
        ended: snapshot.controls.some(({ event }) => STREAM_TERMINALS.includes(event.type)) });
}
