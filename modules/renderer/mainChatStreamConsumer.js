import { buildTerminalPayload, updateDrafts } from '../chat/streamTerminalPayload.js';
import { createNativeToolCallStream } from '../chat/nativeToolCallStream.js';

const terminalTypes = new Set(['completed', 'failed', 'cancelled', 'discarded']);

const buildMessage = event => {
    const context = event.context || {};
    return {
        id: event.messageId,
        role: 'assistant',
        name: context.agentName,
        agentId: context.agentId,
        admissionToken: context.admissionToken,
        avatarUrl: context.avatarUrl,
        avatarColor: context.avatarColor,
        content: event.type === 'agent_thinking' ? '思考中' : '',
        timestamp: Date.now(),
        isThinking: event.type === 'agent_thinking',
        isGroupMessage: context.isGroupMessage || false,
        groupId: context.groupId,
        topicId: context.topicId,
        context,
        streamOperationId: event.streamOperationId || event.operationId || null,
    };
};

/** Main-window projection of stream facts. All powers are explicit capabilities. */
export function createMainChatStreamConsumer(initialEvent, capabilities) {
    const { messageId } = initialEvent;
    const operationId = initialEvent.streamOperationId || initialEvent.operationId || messageId;
    let context = initialEvent.context || {};
    let preparedType = null;
    const managed = initialEvent.mainLane === true;
    let mainMessage = null;
    const projection = capabilities.resolveProjection?.(messageId) || null;
    let accumulatedText = '';
    const nativeCalls = createNativeToolCallStream();
    const drafts = new Map();
    let tool_calls = [];
    let active = true;
    let checkingDemand = false;
    let demandVersion = 0;
    let demandTimer = null;
    let lastDemandCheck = -Infinity;

    function deactivate() {
        active = false;
        clearTimeout(demandTimer);
        demandTimer = null;
    }

    function checkDemand() {
        if (!active || checkingDemand || demandTimer !== null || !capabilities.onStreamContextGrowth) return;
        const delay = 100 - (Date.now() - lastDemandCheck);
        if (delay > 0) {
            demandTimer = setTimeout(() => {
                demandTimer = null;
                checkDemand();
            }, delay);
            return;
        }
        lastDemandCheck = Date.now();
        checkingDemand = true;
        const version = demandVersion;
        Promise.resolve().then(() => {
            if (!active) return;
            return capabilities.onStreamContextGrowth({
                messageId, context, text: accumulatedText,
                tool_calls: nativeCalls.hasPending() ? [...tool_calls, ...nativeCalls.snapshotPending()] : tool_calls,
                isActive: () => active,
            });
        }).catch(error => capabilities.reportError?.('[ContextCompaction] Ready check failed', error))
            .finally(() => {
                checkingDemand = false;
                if (active && demandVersion !== version) checkDemand();
            });
    }

    return Object.freeze({
        surfaceGeneration: capabilities.getSurfaceGeneration?.(),
        normalizeChunks(chunk) {
            if (Object.hasOwn(chunk ?? {}, 'vcp_fc_preview')) {
                const preview = chunk.vcp_fc_preview;
                if (!updateDrafts(drafts, preview)) return [];
                if (!projection?.suppressed) (projection?.append || capabilities.append)(messageId, { vcpFcPreview: preview }, context, operationId);
                return [];
            }
            const normalized = nativeCalls.push(chunk);
            if (nativeCalls.hasPending()) {
                demandVersion += 1;
                checkDemand();
            }
            return normalized;
        },
        flushChunks: nativeCalls.flush,
        async prepare(event) {
            if (managed && event.mainLane && ['end','error'].includes(event.type)) {
                const msg = event.terminalMessage;
                if (msg?.id !== messageId || msg.agentId !== context.agentId || msg.topicId !== context.topicId
                    || msg.role !== 'assistant' || event.streamOperationId !== operationId) throw new Error('Invalid stream terminal identity');
                mainMessage = msg;
            }
            context = { ...context, ...(event.context || {}) };
            if (preparedType === null) {
                preparedType = event.type;
                await (projection?.start || capabilities.start)(buildMessage({ ...event, context, streamOperationId: operationId }));
            }
        },
        consume(event) {
            const terminal = terminalTypes.has(event.type);
            if (terminal) deactivate();
            if (projection?.suppressed) {
                if (terminal) projection.settle?.({ event, finalized: event.outcome?.persistence?.value, context, messageId });
                return;
            }
            if (event.type === 'hosted_tool_calls') {
                drafts.clear();
                tool_calls = [...tool_calls, ...event.tool_calls];
                (projection?.append || capabilities.append)(messageId, { vcpHostedToolCalls: event.tool_calls }, context, operationId);
                demandVersion += 1;
                checkDemand();
            }
            if (event.type === 'chunk') {
                (projection?.append || capabilities.append)(messageId, event.text, context, operationId);
                accumulatedText += event.text;
                demandVersion += 1;
                checkDemand();
            }
            if (!terminal) return;
            const finalized = event.outcome?.persistence?.value;
            capabilities.dispatchTerminal?.({
                type: event.outcome?.transport?.kind === 'failed' ? 'error' : event.type,
                messageId,
                context,
                error: event.outcome?.transport?.error || event.outcome?.persistence?.error || null,
            });
            if (event.type === 'failed') capabilities.renderError?.({ event, finalized, context, messageId });
            projection?.settle?.({ event, finalized, context, messageId, streamOperationId: operationId });
            const settledEvent = event.type === 'end'
                ? { ...event, type: event.finish_reason === 'cancelled' ? 'cancelled' : 'completed' }
                : event;
            capabilities.onSettled?.({ event: settledEvent, finalized, context, messageId });
        },
        async persist(value) {
            deactivate();
            if (projection?.suppressed) return null;
            const terminal = value.terminal || {};
            if (terminal.phase === 'projection') {
                throw terminal.error || new Error(`Stream projection failed: ${messageId}`);
            }
            const authoritative = mainMessage;
            const payload = authoritative ? {
                fullResponse: authoritative.content, assistantSegments: authoritative.assistantSegments,
                terminalMessage: authoritative, streamOperationId: operationId, usage: terminal.usage,
            } : buildTerminalPayload(terminal, value.snapshot, drafts, operationId);
            drafts.clear();
            const projectTerminal = projection?.projectTerminal || capabilities.projectTerminal;
            const projected = await projectTerminal(messageId,
                terminal.kind === 'completed' ? (terminal.finishReason || 'completed') : terminal.kind,
                terminal.context || context, payload);
            if (!projected) throw new Error(`Stream terminal projection failed: ${messageId}`);

            // 主单聊在终稿就绪后即可提交，DOM 补建或装饰可能仍在进行。
            // UI 回调既不能否决保存，也不能把成功的写入误报为失败。
            const notify = (name, ...args) => {
                try { capabilities[name]?.(...args); }
                catch (error) { console.warn('[MainChatStreamConsumer] UI notification failed', name, error); }
            };
            notify('onProjectionSettled', { terminal, projected, context, messageId });
            notify('setPersistenceState', messageId, 'saving');
            let finalized;
            try {
                finalized = await capabilities.persistTerminal(projected);
                notify('setPersistenceState', messageId, 'saved');
            } catch (persistenceError) {
                // 最终 DOM 已按乐观策略完成投影；持久化失败必须留下明确、可诊断的未保存状态，
                // 不能让用户把当前可见消息误认为已经写入 durable history。
                notify('setPersistenceState', messageId,
                    'unsaved',
                    persistenceError?.message || String(persistenceError)
                );
                throw persistenceError;
            }

            try {
                await capabilities.afterPersist?.({ terminal, finalized, context, messageId });
            } catch (sideEffectError) {
                capabilities.reportError?.('[MainChatStreamConsumer] post-commit side effect failed', sideEffectError);
            }
            return finalized;
        },
        dispose() { deactivate(); projection?.release?.(); },
    });
}
