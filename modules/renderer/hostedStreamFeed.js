import { createStreamObserver } from '../chat/streamObserver.js';

export const ACK_DELAY_MS = 12; // 与 Main 数据通道的合批间隔一致

/**
 * 归应用级宿主的运行，主进程只推状态（start / 用量 / 工具返回决定 / 终态），正文由这里按需订阅，
 * 还原成与原通道相同的事件。没有监听者要正文时退订；再次需要时用快照补上缺的部分。
 * 其他事件原样转发，所以开关关闭时这里只是一层直通。
 */
export function createHostedStreamFeed({ chatAPI, isHidden = () => document.hidden, reportError = console.error }) {
    const listeners = new Map(); // 回调 → needsBody
    const runs = new Map(); // streamOperationId → run
    let disposed = false;

    const publish = event => {
        for (const listener of [...listeners.keys()]) {
            try { listener(event); }
            catch (error) { reportError('[HostedStreamFeed] listener failed', error); }
        }
    };
    const data = (run, chunk) => publish({ ...run.head, type: 'data', chunk });
    const wantsBody = run => run.desktopPush
        || [...listeners.values()].some(needsBody => needsBody?.(run.head.context) === true);

    function append(run, start, text) {
        const fresh = text.slice(Math.max(0, run.length - start));
        if (!fresh) return;
        run.length = start + text.length;
        data(run, { choices: [{ delta: { content: fresh } }] });
    }

    /** 按原位置补上还没收到的正文、工具调用和未完成的草稿。 */
    function complete(run, segments, bodyLength) {
        let position = 0, tools = 0;
        for (const { content = '', tool_calls, tool_call_draft } of segments) {
            const text = content.slice(0, bodyLength - position); // 正文之后是错误提示，由窗口自己加
            append(run, position, text);
            position += text.length;
            if (tool_calls && ++tools > run.tools) { run.tools = tools; data(run, { vcpHostedToolCalls: tool_calls }); }
            if (tool_call_draft) data(run, { vcp_fc_preview: { parts: tool_call_draft, replace: true } });
        }
    }

    function close(run) {
        const { observer, subscriptionId } = run;
        run.observer = run.subscriptionId = null;
        run.again = false;
        observer?.dispose();
        if (subscriptionId) chatAPI.unsubscribeChatStream(subscriptionId);
    }

    function open(run) {
        let position = 0, tools = 0;
        const observer = createStreamObserver({
            ack: chatAPI.ackChatStream,
            reportError,
            // 显式停止没有终态事件，由停止方收尾。
            onControl(event) {
                if (event.type !== 'cancelled') return;
                runs.delete(run.head.streamOperationId);
                close(run);
            },
            onFacts(facts, { operationId, catchUp }) {
                if (operationId !== run.head.streamOperationId) return undefined;
                // 上次订阅留下的草稿可能已作废或已成为正式调用，快照里会有现状。
                if (catchUp && run.drafting) { run.drafting = false; data(run, { vcp_fc_preview: null }); }
                for (const fact of facts) {
                    if (fact.type === 'chunk') { append(run, position, fact.text); position += fact.text.length; }
                    else if (fact.type === 'hosted_tool_calls') {
                        run.drafting = false;
                        if (++tools > run.tools) { run.tools = tools; data(run, { vcpHostedToolCalls: fact.tool_calls }); }
                    } else if (fact.type === 'fc_preview') {
                        run.drafting = fact.preview !== null;
                        data(run, { vcp_fc_preview: fact.preview });
                    }
                }
                // 隐藏文档的定时器会被节流到秒级，直接确认。
                return catchUp || isHidden() ? undefined : new Promise(resolve => setTimeout(resolve, ACK_DELAY_MS));
            },
        });
        run.observer = observer;
        Promise.resolve(chatAPI.subscribeChatStream(run.head.messageId)).then(snapshot => {
            if (run.observer !== observer) {
                if (snapshot) chatAPI.unsubscribeChatStream(snapshot.subscriptionId);
            } else if (snapshot) {
                run.subscriptionId = snapshot.subscriptionId;
                observer.start(snapshot);
            } else { // 已经结束，或会话还没就绪；后者会再来一次 stream-body，可能早于这个空回执
                const again = run.again;
                close(run);
                if (again) sync(run);
            }
        }).catch(error => {
            if (run.observer === observer) close(run);
            reportError('[HostedStreamFeed] subscribe failed', error);
        });
    }

    function sync(run) {
        if (!wantsBody(run)) close(run);
        else if (!run.observer) open(run);
    }

    function receive(event) {
        if (disposed) return;
        if (!event?.hosted) return publish(event);
        const id = event.streamOperationId;
        let run = runs.get(id);
        if (!run && event.type === 'start') {
            const { messageId, context, mainLane, hosted, streamFacts } = event;
            run = { head: { messageId, context, mainLane, hosted, streamOperationId: id, ...(streamFacts ? { streamFacts } : {}) },
                length: 0, tools: 0, drafting: false, desktopPush: false, observer: null, subscriptionId: null, again: false };
            runs.set(id, run);
        }
        if (run && event.desktopPush) run.desktopPush = true;
        if (event.type === 'end' || event.type === 'error') {
            if (run) {
                runs.delete(id);
                close(run);
                // 终态可能先于最后一个正文包到达；要正文的监听者从全文里补齐，桌面推送等不会缺尾。
                if (wantsBody(run) && event.segments) complete(run, event.segments, event.bodyLength);
                else if (wantsBody(run)) append(run, 0, (event.body ?? event.terminalMessage.content).slice(0, event.bodyLength));
            }
            return publish(event);
        }
        if (event.type === 'stream-closed') { // 显式停止，终稿由停止方取得
            if (run) { runs.delete(id); close(run); }
            return undefined;
        }
        if (event.type === 'stream-body') { if (run?.observer && !run.subscriptionId) run.again = true; }
        else publish(event);
        if (run) sync(run);
    }

    const releases = [chatAPI.onVCPStreamEvent(receive),
        chatAPI.onChatStreamPacket?.(packet => { for (const run of [...runs.values()]) run.observer?.receive(packet); })];

    return Object.freeze({
        /** needsBody(context) 为 true 时才为它订阅正文；不传表示只要状态和控制事件。 */
        onVCPStreamEvent(callback, needsBody = null) {
            listeners.set(callback, needsBody);
            return () => { listeners.delete(callback); };
        },
        /** 视图或监听者的需要变了，重新核对订阅。 */
        refresh() { if (!disposed) for (const run of [...runs.values()]) sync(run); },
        dispose() {
            if (disposed) return;
            disposed = true;
            for (const run of runs.values()) close(run);
            runs.clear();
            listeners.clear();
            for (const release of releases) release?.();
        },
    });
}
