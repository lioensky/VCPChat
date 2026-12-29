import { isContextCheckpoint } from '../chat/contextCompactionState.js';

export function createPretextEstimateQueue(getReferences) {
    function scheduleMessagePretextEstimate(messageId, text, contentDiv) {
        if (!getReferences().pretextBridge || !getReferences().pretextBridge.isReady() || !messageId || !text) return;
        if (isContextCheckpoint(getReferences().currentChatHistoryRef.get().find(message => message.id === messageId))) return;

        /*
         * Pretext 只能估算纯文本换行，无法复现 ToolUse 折叠态、角色分隔器、
         * 图片、表格和任意 HTML 的真实 DOM 高度。把这类结果写进墓碑缓存，
         * 会在 content-visibility 切换时以错误高度替换真实消息，反而造成跳动。
         * 结构化消息由 visibilityOptimizer 的实测高度路径负责。
         */
        const containsStructuredLayout =
            /<<<\[(?:TOOL_REQUEST|ROLE_DIVIDE_|END_ROLE_DIVIDE_|DESKTOP_PUSH)|\[\[VCP调用结果信息汇总:|<\s*(?:img|table|audio|video|canvas|svg|iframe|style|script)\b|```|!\[[^\]]*\]\(/i.test(text);
        if (containsStructuredLayout) return;

        const run = () => {
            try {
                const messageItem = contentDiv?.closest?.('.message-item');
                const widthSource = contentDiv || messageItem?.parentElement;
                const containerWidth = widthSource?.clientWidth || 800;
                getReferences().pretextBridge.estimateHeight(messageId, text, 'body', containerWidth);
            } catch (e) {
                // Pretext 失败不影响正常渲染
            }
        };

        const ownerWindow = contentDiv?.ownerDocument?.defaultView;
        enqueuePretextEstimate(ownerWindow, contentDiv || messageId, run);
    }

    /*
     * 每条消息各占一个 requestIdleCallback 时，40 条历史就是 40 个排在前面的回调，
     * 历史分批插入的 idle 回调只能等它们逐个跑完（每个还要读一次 clientWidth 触发布局），
     * 大话题打开因此慢约 0.4s。这里每个窗口只挂一个 idle 回调，按 deadline 分片消费队列，
     * 没做完就重新排队，让已经排着的分批插入先执行。同一节点重复渲染时覆盖旧任务。
     */
    const pretextEstimateQueues = new WeakMap();

    function getPretextQueueOwner(ownerWindow) {
        return typeof ownerWindow?.requestIdleCallback === 'function' ? ownerWindow : globalThis;
    }

    function enqueuePretextEstimate(ownerWindow, key, run) {
        const queueOwner = getPretextQueueOwner(ownerWindow);
        let state = pretextEstimateQueues.get(queueOwner);
        if (!state) {
            state = { jobs: new Map(), scheduled: false };
            pretextEstimateQueues.set(queueOwner, state);
        }
        state.jobs.delete(key);
        state.jobs.set(key, run);
        if (state.scheduled) return;

        const schedule = () => {
            state.scheduled = true;
            if (typeof queueOwner.requestIdleCallback === 'function') queueOwner.requestIdleCallback(drain, { timeout: 300 });
            else setTimeout(drain, 0);
        };
        const drain = (deadline) => {
            state.scheduled = false;
            for (const [jobKey, job] of state.jobs) {
                state.jobs.delete(jobKey);
                job();
                if (!deadline || deadline.didTimeout || deadline.timeRemaining() <= 1) break;
            }
            if (state.jobs.size > 0) schedule();
        };
        schedule();
    }

    function cancelPretextEstimate(contentDiv) {
        const queueOwner = getPretextQueueOwner(contentDiv?.ownerDocument?.defaultView);
        pretextEstimateQueues.get(queueOwner)?.jobs.delete(contentDiv);
    }

    return { scheduleMessagePretextEstimate, cancelPretextEstimate };
}
