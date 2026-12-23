import { createNativeToolCallStream } from '../chat/nativeToolCallStream.js';
import { findToolReturnBoundary } from './toolReturnBoundary.js';
import { TOOL_BATCH_END_PREFIX } from './toolBatchRegions.js';
import { TOOL_RESULT_END_MARKER } from './toolResultRegions.js';
import { splitLeadingReceipt } from '../chat/hostedToolHistory.js';

// 结束标记可能跨任意多个分片，保留这么多尾部字符即可在下一片拼出完整标记。
const CLOSE_OVERLAP = Math.max(TOOL_BATCH_END_PREFIX.length, TOOL_RESULT_END_MARKER.length) - 1;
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

// 回执后面跟着的角色结束标记（可能只收到一半）不算正文。
const RECEIPT_ROLE_END = '<<<[END_ROLE_DIVIDE_USER]>>>';
function hasTextAfterReceipt(tail) {
    const text = tail.trim();
    return text.startsWith(RECEIPT_ROLE_END)
        ? text.length > RECEIPT_ROLE_END.length
        : !RECEIPT_ROLE_END.startsWith(text);
}

/** Main-window projection of stream facts. All powers are explicit capabilities. */
export function createMainChatStreamConsumer(initialEvent, capabilities) {
    const { messageId } = initialEvent;
    const operationId = initialEvent.streamOperationId || initialEvent.operationId || messageId;
    let context = initialEvent.context || {};
    let preparedType = null;
    const projection = capabilities.resolveProjection?.(messageId) || null;
    let accumulatedText = '';
    const nativeCalls = createNativeToolCallStream();
    const drafts = new Map();
    let tool_calls = [];
    let pendingHostedOffset = null;
    let lastHostedReceiptEnd = 0;

    function currentToolBoundary() {
        if (pendingHostedOffset !== null || nativeCalls.hasPending()) return 0;
        const boundary = findToolReturnBoundary(accumulatedText);
        return boundary >= lastHostedReceiptEnd ? boundary : 0;
    }
    let checkedBoundary = 0;
    let lastCloseStart = -1;
    let closeTail = '';
    let checkingBoundary = false;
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

    function checkToolReturn() {
        if (!active || checkingBoundary || context.isGroupMessage || context.groupId) return;
        // 新的安全点必然以更晚的结束标记收尾；没有就不必重扫全文。
        // 有候选但暂不安全时保留候选，后续分片继续复查。
        if (lastCloseStart < checkedBoundary) return;
        const boundary = currentToolBoundary();
        if (!boundary || boundary <= checkedBoundary) return;
        checkedBoundary = boundary;
        checkingBoundary = true;
        const isCurrentBoundary = () => active && currentToolBoundary() === boundary;
        Promise.resolve().then(() => {
            if (!isCurrentBoundary()) return;
            return capabilities.onToolReturnBoundary?.({
                messageId, context, text: accumulatedText, tool_calls,
                isActive: isCurrentBoundary,
                hasNewText: () => hasTextAfterReceipt(accumulatedText.slice(boundary)),
            });
        }).catch(error => capabilities.reportError?.('[ContextCompaction] Boundary check failed', error))
            .finally(() => {
                checkingBoundary = false;
                // 较慢的预算查询期间若又完整返回了一批工具，只检查最新安全点。
                checkToolReturn();
            });
    }

    return Object.freeze({
        surfaceGeneration: capabilities.getSurfaceGeneration?.(),
        normalizeChunks(chunk) {
            if (Object.hasOwn(chunk ?? {}, 'vcp_fc_preview')) {
                const preview = chunk.vcp_fc_preview;
                if (preview === null) drafts.clear();
                else if (!Array.isArray(preview?.parts)) return [];
                for (const part of preview?.parts ?? []) {
                    const i = part?.index;
                    if (!Number.isSafeInteger(i) || i < 0 || i >= 1024) continue;
                    const draft = drafts.get(i) ?? { index: i, name: '', arguments: '' };
                    for (const key of ['name', 'arguments']) if (typeof part[key] === 'string') {
                        draft[key] = preview.replace ? part[key] : draft[key] + part[key];
                    }
                    drafts.set(i, draft);
                }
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
                pendingHostedOffset = accumulatedText.length;
                (projection?.append || capabilities.append)(messageId, { vcpHostedToolCalls: event.tool_calls }, context, operationId);
                demandVersion += 1;
                checkDemand();
            }
            if (event.type === 'chunk') {
                (projection?.append || capabilities.append)(messageId, event.text, context, operationId);
                // 批次号长度不限，只匹配结束标记的固定前缀。
                const closeWindow = closeTail + event.text;
                const closeAt = Math.max(closeWindow.lastIndexOf(TOOL_BATCH_END_PREFIX),
                    closeWindow.lastIndexOf(TOOL_RESULT_END_MARKER));
                if (closeAt >= 0) lastCloseStart = accumulatedText.length - closeTail.length + closeAt;
                closeTail = closeWindow.slice(-CLOSE_OVERLAP);
                accumulatedText += event.text;
                // 回执必须整批闭合才能封存，结束标记出现前不截取、不解析。
                if (pendingHostedOffset !== null && lastCloseStart >= pendingHostedOffset) {
                    const sealed = splitLeadingReceipt(accumulatedText.slice(pendingHostedOffset));
                    if (sealed) {
                        lastHostedReceiptEnd = pendingHostedOffset + sealed.receipt.length
                            + sealed.raw.indexOf(sealed.receipt);
                        pendingHostedOffset = null;
                    }
                }
                demandVersion += 1;
                checkDemand();
                checkToolReturn();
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
            let assistantSegments = value.snapshot?.assistantSegments;
            if (drafts.size) {
                const text = value.snapshot?.text || '';
                assistantSegments = [...(assistantSegments ?? (text ? [{ content: text }] : [])),
                    { tool_call_draft: [...drafts.values()].sort((a, b) => a.index - b.index), status: 'interrupted' }];
                drafts.clear();
            }
            let fullResponse = assistantSegments ? value.snapshot.text : (terminal.fullResponse || value.snapshot?.text || '');
            if (terminal.kind === 'cancelled' && terminal.reason === 'user-stop' && !fullResponse.trim() && !assistantSegments) {
                fullResponse = '用户已中止消息';
            }
            const error = terminal.error?.message || terminal.error || '';
            if (terminal.kind === 'failed' && (fullResponse.trim() || assistantSegments)) {
                const warning = `\n\n> [!WARNING]\n> **流式响应中断**: ${error || '未知连接错误'}。已保存已接收的部分内容。`;
                fullResponse += warning;
                if (assistantSegments) assistantSegments = [...assistantSegments, { content: warning }];
            }
            const projectTerminal = projection?.projectTerminal || capabilities.projectTerminal;
            const projected = await projectTerminal(
                messageId,
                terminal.kind === 'completed' ? (terminal.finishReason || 'completed') : terminal.kind,
                terminal.context || context,
                { fullResponse, error, streamOperationId: operationId, usage: terminal.kind === 'completed' ? terminal.usage : undefined,
                    ...(assistantSegments ? { assistantSegments } : {}) },
            );
            if (!projected) throw new Error(`Stream terminal projection failed: ${messageId}`);

            // projectTerminal 已经同步撤销活动流所有权及 DOM 的 streaming/thinking
            // 状态。发送按钮只依赖这份运行态，不应继续等待随后可能较慢的历史落盘、
            // Flowlock 或话题摘要副作用；否则终稿已显示时按钮仍会偶发保持方形。
            capabilities.onProjectionSettled?.({ terminal, projected, context, messageId });

            capabilities.setPersistenceState?.(messageId, 'saving');
            let finalized;
            try {
                finalized = await capabilities.persistTerminal(projected);
                capabilities.setPersistenceState?.(messageId, 'saved');
            } catch (persistenceError) {
                // 最终 DOM 已按乐观策略完成投影；持久化失败必须留下明确、可诊断的未保存状态，
                // 不能让用户把当前可见消息误认为已经写入 durable history。
                capabilities.setPersistenceState?.(
                    messageId,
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
