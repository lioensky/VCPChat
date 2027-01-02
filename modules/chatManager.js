import { resolveTargetAttachmentSlot, transferMessageAttachment } from './renderer/messageAttachmentTransfer.js';
// modules/chatManager.js
import { equalHistoryJson } from './chat/historyJsonEquality.js';
import { createOutgoingUserMessage } from './chat/outgoingUserMessage.js';
import { publishConversationSelection } from './ui-system/sources/conversation-current.js';
import { effectiveContextHistory, isContextCheckpoint } from './chat/contextCompactionState.js';
import { createContextCompactionService } from './chat/contextCompactionService.js';
import { unconfirmedSubmits } from './renderer/unconfirmedSubmits.js';
import { createReadingPositionStore } from './chat/readingPositions.js';

function* mentionTextSegments(text) {
    const TAB_WIDTH = 4;
    const clone = cur => ({ text: cur.text, pos: cur.pos, col: cur.col, pad: cur.pad });
    const leadingCols = cur => {
        let cols = cur.pad;
        let col = cur.col + cur.pad;
        for (let i = cur.pos; i < cur.text.length; i++) {
            const ch = cur.text[i];
            if (ch === ' ') {
                cols++;
                col++;
            } else if (ch === '\t') {
                const step = TAB_WIDTH - (col % TAB_WIDTH);
                cols += step;
                col += step;
            } else {
                break;
            }
        }
        return cols;
    };
    const consumeCols = (source, maxCols) => {
        const cur = clone(source);
        let left = maxCols;
        while (left > 0) {
            if (cur.pad > 0) {
                const take = Math.min(cur.pad, left);
                cur.pad -= take;
                cur.col += take;
                left -= take;
                continue;
            }
            const ch = cur.text[cur.pos];
            if (ch === ' ') {
                cur.pos++;
                cur.col++;
                left--;
            } else if (ch === '\t') {
                const step = TAB_WIDTH - (cur.col % TAB_WIDTH);
                cur.pos++;
                if (step <= left) {
                    cur.col += step;
                    left -= step;
                } else {
                    cur.col += left;
                    cur.pad = step - left;
                    left = 0;
                }
            } else {
                break;
            }
        }
        return cur;
    };
    const isBlank = cur => {
        for (let i = cur.pos; i < cur.text.length; i++) {
            const ch = cur.text[i];
            if (ch !== ' ' && ch !== '\t') return false;
        }
        return true;
    };
    const rest = cur => (cur.pad ? ' '.repeat(cur.pad) : '') + cur.text.slice(cur.pos);
    const tryBlockquote = cur => {
        const indent = leadingCols(cur);
        if (indent >= TAB_WIDTH) return null;
        const next = consumeCols(cur, indent);
        if (next.text[next.pos] !== '>') return null;
        next.pos++;
        next.col++;
        return consumeCols(next, 1);
    };
    const tryListMarker = (cur, inParagraph, siblingBullet) => {
        const startCol = cur.col;
        const indent = leadingCols(cur);
        if (indent >= TAB_WIDTH) return null;
        let next = consumeCols(cur, indent);
        const match = /^([-+*]|\d{1,9}[.)])(?=$|[ \t])/u.exec(next.text.slice(next.pos));
        if (!match) return null;
        next.pos += match[0].length;
        next.col += match[0].length;
        const markerEndCol = next.col;
        const wsCols = leadingCols(next);
        const blankAfter = isBlank(next);
        let contentIndent;
        if (blankAfter || wsCols >= 5) {
            if (!blankAfter) next = consumeCols(next, 1);
            contentIndent = markerEndCol + 1 - startCol;
        } else {
            next = consumeCols(next, wsCols);
            contentIndent = markerEndCol + wsCols - startCol;
        }
        const isOrdered = /\d/u.test(match[0][0]);
        const bullet = isOrdered ? match[0].at(-1) : match[0][0];
        if (inParagraph && (blankAfter || (isOrdered && !/^1[.)]$/u.test(match[0]) && bullet !== siblingBullet))) return null;
        return { cur: next, contentIndent, bullet };
    };
    const matchFence = cur => {
        if (leadingCols(cur) >= TAB_WIDTH) return null;
        return /^(`{3,}|~{3,})(.*)$/u.exec(rest(consumeCols(cur, 3)));
    };

    const containers = [];
    let fence = null;
    let indented = false;
    let lines = [];
    function* flush() {
        if (!lines.length) return;
        const block = lines.join('\n');
        lines = [];
        const ticks = Array.from(block.matchAll(/`+/g));
        const next = new Map();
        const ends = [];
        for (let i = ticks.length - 1; i >= 0; i--) {
            const len = ticks[i][0].length;
            ends[i] = next.get(len);
            next.set(len, i);
        }
        let from = 0;
        for (let i = 0; i < ticks.length; i++) {
            if (ends[i] === undefined) continue;
            yield block.slice(from, ticks[i].index);
            i = ends[i];
            from = ticks[i].index + ticks[i][0].length;
        }
        yield block.slice(from);
    }

    for (const line of text.split(/\r?\n/)) {
        let cur = { text: line, pos: 0, col: 0, pad: 0 };
        let matched = 0;
        for (const container of containers) {
            if (container.type === 'blockquote') {
                const next = tryBlockquote(cur);
                if (!next) break;
                cur = next;
                matched++;
            } else if (isBlank(cur)) {
                matched++;
            } else if (leadingCols(cur) >= container.indent) {
                cur = consumeCols(cur, container.indent);
                matched++;
            } else {
                break;
            }
        }

        if (fence) {
            if (matched === containers.length) {
                const marker = matchFence(cur);
                if (marker && marker[1][0] === fence.char && marker[1].length >= fence.len && !marker[2].trim()) {
                    fence = null;
                }
                continue;
            }
            fence = null;
            containers.length = matched;
        }

        let lazyParagraph = false;
        let siblingBullet = null;
        if (matched < containers.length) {
            if (indented) {
                if (isBlank(cur)) continue;
                indented = false;
                yield* flush();
                containers.length = matched;
            } else {
                const popped = containers[matched];
                if (popped?.type === 'list') siblingBullet = popped.bullet;
                lazyParagraph = lines.length > 0 && !isBlank(cur);
                yield* flush();
                containers.length = matched;
            }
        }

        if (indented) {
            if (isBlank(cur) || leadingCols(cur) >= TAB_WIDTH) continue;
            indented = false;
        }

        while (cur) {
            if (isBlank(cur)) {
                yield* flush();
                cur = null;
                break;
            }
            const bq = tryBlockquote(cur);
            if (bq) {
                yield* flush();
                containers.push({ type: 'blockquote' });
                cur = bq;
                lazyParagraph = false;
                siblingBullet = null;
                continue;
            }
            const marker = matchFence(cur);
            if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
                yield* flush();
                fence = { char: marker[1][0], len: marker[1].length };
                cur = null;
                break;
            }
            if (!lazyParagraph && !lines.length && leadingCols(cur) >= TAB_WIDTH) {
                indented = true;
                cur = null;
                break;
            }
            const list = tryListMarker(cur, lazyParagraph || lines.length > 0, siblingBullet);
            if (list) {
                yield* flush();
                containers.push({ type: 'list', indent: list.contentIndent, bullet: list.bullet });
                cur = list.cur;
                lazyParagraph = false;
                siblingBullet = null;
                continue;
            }
            break;
        }
        if (cur) lines.push(rest(cur));
    }
    yield* flush();
}
import {
    ensureAttachmentClientEditUid,
    getAttachmentIdentityKey,
    reconcileAttachmentsOrder,
    seedAndReconcileMessageAttachments,
    toMessageAttachment,
    toComposerAttachment,
} from './renderer/attachmentSortable.js';

export function findAgentTopic(item, topicId) {
    const topics = item?.config?.topics ?? item?.topics;
    return item?.type === 'agent' && Array.isArray(topics) ? topics.find(topic => topic?.id === topicId) : undefined;
}

export function describeGuestAgent(agent) {
    const config = agent?.config || {};
    return {
        name: config.name || agent?.name || agent?.id,
        avatarUrl: config.avatarUrl || agent?.avatarUrl,
        avatarColor: config.avatarCalculatedColor || config.avatarColor || agent?.avatarColor,
    };
}

function collectGuestMentionSpeakers(text, host, eligibleIds, agents) {
    if (!eligibleIds.size || !text?.includes('@')) return undefined;
    const names = new Map();
    const add = agent => {
        const name = describeGuestAgent(agent).name?.toLowerCase();
        if (!name || /[`\r\n]/u.test(name)) return;
        if (names.has(name) && names.get(name) !== agent.id) names.set(name, null);
        else names.set(name, agent.id);
    };
    add(host);
    for (const agent of agents) if (agent?.type === 'agent' && agent.id && agent.id !== host.id) add(agent);
    const candidates = [...names.keys()].sort((a, b) => b.length - a.length);
    const speakers = new Set();
    for (const segment of mentionTextSegments(text)) {
        for (let at = segment.indexOf('@'); at >= 0; at = segment.indexOf('@', at + 1)) {
            if (/[A-Za-z0-9_.+%-]/u.test(segment[at - 1] || '')) continue;
            let escape = at;
            while (segment[escape - 1] === '\\') escape--;
            if ((at - escape) % 2) continue;
            const name = candidates.find(label => segment.slice(at + 1, at + 1 + label.length).toLowerCase() === label
                && !/^[\p{L}\p{M}\p{N}_-]/u.test(segment.slice(at + label.length + 1)));
            // 完整名优先；只接受唯一中文后缀，如「猫娘小克」的「小克」。
            const label = name || /^\p{Script=Han}{2,}(?![\p{L}\p{M}\p{N}_-])/u.exec(segment.slice(at + 1))?.[0];
            if (!label) continue;
            let id = names.get(label);
            if (!name) {
                const matches = candidates.filter(candidate => candidate.endsWith(label));
                if (matches.length === 1) id = names.get(matches[0]);
            }
            if (id && (id === host.id || eligibleIds.has(id))) speakers.add(id);
            at += label.length;
        }
    }
    return [...speakers].some(id => eligibleIds.has(id)) ? [...speakers] : undefined;
}

// Only an explicit allowed guest changes Rust's default single-host reply.
export function resolveGuestMentionSpeakers(text, host, allowedGuests, agents) {
    if (!allowedGuests?.length || !text?.includes('@')) return undefined;
    const allowed = new Set(allowedGuests);
    allowed.delete(host.id);
    return collectGuestMentionSpeakers(text, host, allowed, agents);
}

// Real user input can invite any uniquely named loaded agent directly.
export function resolveDirectGuestMentionSpeakers(text, host, agents) {
    if (!host?.id || !text?.includes('@') || !Array.isArray(agents) || !agents.length) return undefined;
    const eligible = new Set();
    for (const agent of agents) {
        if (agent?.type === 'agent' && agent.id && agent.id !== host.id) eligible.add(agent.id);
    }
    return collectGuestMentionSpeakers(text, host, eligible, agents);
}

export const chatManager = (() => {
    // --- Private Variables ---
    let electronAPI;
    let uiHelper;
    let messageRenderer;
    let chatDomRenderer;
    let itemListManager;
    let topicListManager;
    let groupRenderer;
    let streamProjection;
    let interruptCapability;

    // References to state in renderer.js
    let currentSelectedItemRef;
    let currentTopicIdRef;
    let currentChatHistoryRef;
    let attachedFilesRef;
    let globalSettingsRef;
    let chatContext;
    let chatRepository;
    let historyMutationAuthority;
    let contextCompactionService;
    let compactionFlowlock;
    // 发出去的草稿留一份（原样的文字和附件对象），按停止撤回时放回输入框。
    // 只留最近几条：撤回只针对刚发出的、或还在排队没入场的消息。
    const SENT_DRAFT_LIMIT = 20;
    const sentDrafts = new Map();
    const inFlightAttachmentMutationsByMessage = new Map();
    function rememberSentDraft(messageId, draft) {
        if (!messageId) return;
        sentDrafts.delete(messageId);
        sentDrafts.set(messageId, { ...draft, sentAt: Date.now() });
        while (sentDrafts.size > SENT_DRAFT_LIMIT) sentDrafts.delete(sentDrafts.keys().next().value);
    }
    function getSentDraft(messageId) {
        return sentDrafts.get(messageId) || null;
    }
    // 发送前的总闸（聊天核心不在运行时由它拦下）：返回原因即拒绝，草稿留在输入框里。
    let sendGate = null;
    let preview = null;
    // 按下发送先放出用户气泡，检查和存盘在后面做。存盘确认或撤回之前，这里记着它属于哪个话题。
    const optimisticSends = new Map(); // messageId -> { itemId, itemType, topicId }
    function isScopeVisible(scope) {
        const item = currentSelectedItemRef.get();
        return item?.id === scope?.itemId && item?.type === scope?.itemType && currentTopicIdRef.get() === scope?.topicId;
    }
    function retractOptimisticSend(messageId) {
        const scope = optimisticSends.get(messageId);
        if (!scope) return false;
        optimisticSends.delete(messageId);
        if (isScopeVisible(scope)) {
            messageRenderer?.removeMessageById?.(messageId, false);
            currentChatHistoryRef.set(currentChatHistoryRef.get().filter(message => message.id !== messageId));
        }
        return true;
    }
    // 主进程带回已存盘的那一条：同一个气泡直接转正，不必为它重读整份历史。返回 false 时由调用方照常同步。
    function confirmOptimisticSend(scope, message) {
        if (!message?.id || !optimisticSends.delete(message.id) || !isScopeVisible(scope)) return false;
        const history = currentChatHistoryRef.get();
        if (!history.some(entry => entry.id === message.id)) return false;
        currentChatHistoryRef.set(history.map(entry => (entry.id === message.id ? message : entry)));
        return true;
    }
    // 核心报来的历史改动，窗口里是否已经是这个样子（自己刚做的编辑、删除）：是就不必重读历史。
    function showsHistoryChange(scope, change) {
        if (!isScopeVisible(scope) || change?.reread) return false;
        const history = currentChatHistoryRef.get();
        if (change.upsert) {
            const shown = history.find(entry => entry.id === change.upsert.id);
            return Boolean(shown) && equalHistoryJson(shown, change.upsert);
        }
        return Array.isArray(change.remove) && !history.some(entry => change.remove.includes(entry.id));
    }
    // 没能马上入场的消息（话题正忙、已暂停）由暂挂队列显示，撤掉气泡，避免同一条出现两次。
    function reconcileOptimisticSends(entries) {
        for (const entry of entries || []) {
            if (!entry?.committed && optimisticSends.has(entry?.message?.id)
                && (['recovered', 'failed', 'uncertain'].includes(entry.state)
                    || (entry.state === 'queued' && entry.deferred !== false))) retractOptimisticSend(entry.message.id);
        }
    }

    // 消息里的附件换回输入框的形状
    const toDraftAttachment = ({ src, name, type, size, isLiveReference, _clientEditUid, _fileManagerData = {} }) => ({
        ...(_clientEditUid ? { _clientEditUid } : {}),
        originalName: name, localPath: src, file: { name, type, size }, _fileManagerData,
        ...(isLiveReference ? { isLiveReference } : {}),
    });
    // 把撤回的消息放回输入框：没有草稿留底的（刷新过窗口），用消息里的文字和附件。输入框里已经写了新的，放回的接在前面，两段都不丢。
    // 给出 scope 且该话题已不在前台时，放回它自己的草稿，不动当前输入框。
    function restoreSentDrafts(messages, scope = null, alreadyDisplayed = null) {
        const { messageInput } = elements;
        if (!messageInput || !Array.isArray(messages) || messages.length === 0) return false;
        const texts = [];
        const files = [];
        for (const message of messages) {
            retractOptimisticSend(message?.id);
            const aliases = Array.isArray(message?._mergedSubmitIds) ? message._mergedSubmitIds : [];
            const draft = aliases.length ? null : sentDrafts.get(message?.id);
            for (const id of aliases) sentDrafts.delete(id);
            sentDrafts.delete(message?.id);
            const text = draft ? draft.content : (typeof message?.content === 'string' ? message.content : message?.content?.text || '');
            if (text && !alreadyDisplayed?.has(message.id)) texts.push(text);
            files.push(...(draft?.attachedFiles ?? message?.attachments?.map(toDraftAttachment) ?? []));
        }
        if (!texts.length && !files.length) return false;
        const mergeText = current => {
            const keepTrailingCurrent = Boolean(
                current
                && !(current.trim() === CANVAS_PLACEHOLDER && texts.some(text => text.includes(CANVAS_PLACEHOLDER)))
            );
            return [...texts, ...(keepTrailingCurrent ? [current] : [])].join('\n\n');
        };
        if (scope && mainRendererFunctions.updateInactiveDraft?.(scope, draft => ({
            text: mergeText(draft.text),
            attachments: [...files, ...draft.attachments],
        }))) return true;
        messageInput.value = mergeText(messageInput.value);
        if (files.length) attachedFilesRef.set([...files, ...(attachedFilesRef.get() || [])]);
        mainRendererFunctions.updateAttachmentPreview?.();
        notifyMessageInputChanged(messageInput);
        messageInput.focus?.();
        return true;
    }

    // 聊天核心组装请求前判断上下文需要先压缩时调用。话题不在前台也能压缩；在前台时随后按文件刷新画面。
    async function compactForCoreReply({ agentId, topicId, history, throughMessageId = null, replaces = [] }) {
        const scope = { itemId: agentId, itemType: 'agent', topicId };
        const selected = currentSelectedItemRef.get();
        if (selected?.id === agentId && selected.type === 'agent' && currentTopicIdRef.get() === topicId) {
            uiHelper?.showToastNotification?.('上下文接近容量，自动压缩中', 'warning');
        }
        return contextCompactionService.compact({
            scope, history, settings: globalSettingsRef.get(), throughMessageId, excludeMessageIds: replaces,
            onCommitted: () => syncHistoryFromFile(agentId, 'agent', topicId),
        });
    }

    function currentCompactionScope() {
        const item = currentSelectedItemRef?.get?.();
        return { itemId: item?.id, itemType: item?.type, topicId: currentTopicIdRef?.get?.() };
    }

    function isContextCompacting(scope = currentCompactionScope()) {
        return contextCompactionService?.isBusy(scope) === true;
    }

    function hasActiveWork() {
        if (contextCompactionService?.hasAnyBusy?.() === true) return true;
        if (pendingSendContexts.size > 0) return true;
        return false;
    }

    function cancelContextCompaction(scope = currentCompactionScope()) {
        const cancelled = contextCompactionService?.cancel?.(scope) === true;
        notifySendStateChanged();
        return cancelled;
    }

    // Durable array order, not creation timestamps, owns floor positions.
    // Reuse mounted nodes so inserting a checkpoint does not rebuild old bubbles.
    function orderRenderedHistory(root, history) {
        const nodes = new Map(Array.from(root?.querySelectorAll?.('.message-item[data-message-id]') || [])
            .filter(node => node.parentNode === root)
            .map(node => [node.dataset.messageId, node]));
        let next = null;
        for (let index = history.length - 1; index >= 0; index--) {
            const node = nodes.get(history[index]?.id);
            if (!node) continue;
            if (node.nextSibling !== next) root.insertBefore(node, next);
            next = node;
        }
    }

    function getContextCompactionBlockReason(scope = currentCompactionScope(), { allowPendingSend = false } = {}) {
        if (scope.itemType !== 'agent' || !scope.topicId) return '请先打开一个单聊话题';
        if (!allowPendingSend && pendingSendContexts.has(`${scope.itemId}:${scope.topicId}`)) {
            return '该话题正在发送消息，请稍后压缩';
        }
        if (streamProjection?.snapshotConversation?.(scope)?.length) return '请等待当前回复结束后再压缩';
        return '';
    }

    async function compactContext(options = {}) {
        const scope = options.scope || currentCompactionScope();
        const blocked = getContextCompactionBlockReason(scope, options);
        if (blocked) throw new Error(blocked);
        const historyRef = options.historyRef || currentChatHistoryRef;
        const selectedRef = options.selectedRef || currentSelectedItemRef;
        const topicRef = options.topicRef || currentTopicIdRef;
        const target = options.renderTarget || messageRenderer;
        const isCurrent = () => selectedRef.get()?.id === scope.itemId
            && selectedRef.get()?.type === scope.itemType && topicRef.get() === scope.topicId;
        if (!isCurrent()) throw new Error('当前话题已切换，请重新选择压缩楼层');
        const result = await contextCompactionService.compact({
            scope,
            history: historyRef.get(),
            settings: globalSettingsRef.get(),
            throughMessageId: options.throughMessageId ?? null,
            onCommitted: async (history, message) => {
                if (!isCurrent()) return;
                historyRef.set([...history]);
                const node = await target?.renderMessage?.(message, options.throughMessageId != null);
                if (isCurrent()) {
                    orderRenderedHistory(node?.parentNode || elements.chatMessagesDiv, options.renderedHistoryRef?.get() || history);
                    const fidelity = message?.contextCompaction?.fidelity;
                    const continuity = message?.contextCompaction?.continuity;
                    const missing = Number.isFinite(fidelity?.total) ? fidelity.total - fidelity.preserved : 0;
                    const openDropped = Boolean(continuity?.applicable && continuity.windows > 0 && continuity.openIssuesDropped);
                    if (missing > 0 || openDropped) {
                        const detail = [
                            missing > 0 ? `快照缺失 ${missing} 个历史标识符` : null,
                            openDropped ? `旧快照 ${continuity.windows} 个未决项未再出现` : null,
                        ].filter(Boolean).join('；');
                        uiHelper?.showToastNotification?.(`上下文压缩完成，${detail}，展开压缩卡片查看明细`, 'warning');
                    } else {
                        uiHelper?.showToastNotification?.('上下文压缩完成', 'success');
                    }
                }
            },
        });
        // 手动压缩只提交快照；发送前压缩由原发送流程继续。
        return result;
    }

    function requireHistoryRepository() {
        if (!chatRepository) throw new Error('ChatRepository is required for chat history operations');
        return chatRepository;
    }

    function getHistory(itemId, itemType, topicId) {
        const repository = requireHistoryRepository();
        return repository.getHistory(itemId, itemType, topicId);
    }

    // 整份写入只用于“刚建好的话题填入内容”这类调用方确知基线的场合：expectedHistory 是它读到的那一份。
    function saveHistory(itemId, itemType, topicId, history, { expectedHistory } = {}) {
        if (Array.isArray(history) && topicId) {
            const manager = topicListManager || window.topicListManager;
            manager?.updateTopicMessageCount?.(topicId, history.length, {
                itemId,
                itemType,
                isCurrent: String(topicId) === String(currentTopicIdRef?.get?.())
            });
        }
        if (historyMutationAuthority) {
            return historyMutationAuthority.replace({
                itemId,
                itemType,
                topicId,
                category: 'chat-manager',
            }, history, { expectedHistory }).then(commit => commit.result || { success: true });
        }
        const repository = requireHistoryRepository();
        return repository.saveHistory(itemId, itemType, topicId, history,
            expectedHistory === undefined ? undefined : { expectedHistory });
    }

    // DOM Elements from renderer.js
    let elements = {};

    // Functions from main renderer
    let mainRendererFunctions = {};
    // Narrow capability supplied by the owning Surface. ChatManager must not
    // discover the main-window send button through the ambient window object.
    let notifySendStateChanged = () => {};
    let shouldAutoFillCanvasPlaceholder = false;
    let lastAssistantSuspendAt = 0;
    let activeHistoryLoadToken = 0;
    let historySyncGeneration = 0;
    let itemSelectionGeneration = 0;
    let topicSelectionGeneration = 0;
    let topicCreationGeneration = 0;
    let pendingTopicCreation = null; // 已清成空白页、新话题还没建好
    let pendingItemSelectionToken = null;
    let emptyStateObserver = null;
    let canvasContentDisposer = null;
    let canvasClosedDisposer = null;
    const selectionListeners = new Set();
    const selectionIntentListeners = new Set();

    // 选中话题到它的历史首批上屏之间，聊天核心视图的回复帧先等着：
    // 这时起回复气泡，会被随后的清屏和历史渲染重复一份或排错位置。
    let historyAttach = { promise: Promise.resolve(), open() {} };
    function holdHistoryAttach() {
        historyAttach.open();
        let open;
        const promise = new Promise(resolve => { open = resolve; });
        historyAttach = { promise, open };
    }

    function notifySelectionCommitted() {
        historyAttach.open();
        const item = currentSelectedItemRef?.get?.();
        const topicId = currentTopicIdRef?.get?.();
        publishConversationSelection({ itemId: item?.id, itemType: item?.type, topicId });
        selectionListeners.forEach(listener => {
            try { listener({ item, topicId }); }
            catch (e) { console.error('[ChatManager] selection listener failed:', e); }
        });
    }
    // 选中话题的那一刻就通知（历史还在分批渲染）。侧栏要立刻跟上：
    // 等 notifySelectionCommitted 的话，几百条消息的话题要好几秒，期间还停在上一个话题的辅助对话上
    function notifySelectionIntent() {
        const item = currentSelectedItemRef?.get?.();
        const topicId = currentTopicIdRef?.get?.();
        if (item?.id && topicId) holdHistoryAttach();
        else historyAttach.open();
        selectionIntentListeners.forEach(listener => {
            try { listener({ item, topicId }); }
            catch (e) { console.error('[ChatManager] selection intent listener failed:', e); }
        });
    }
    const pendingSendContexts = new Set();
    const pendingSendChains = new Map(); // 话题 -> 最后一次发送，后来的排在它后面
    const deferredHistorySyncs = new Map();
    const projectingHistoryLoads = new Set();
    const historySyncKey = (itemId, itemType, topicId) => JSON.stringify([itemType, itemId, topicId]);
    function deferHistorySync(itemId, itemType, topicId, syncOptions = {}) {
        const key = historySyncKey(itemId, itemType, topicId);
        const existing = deferredHistorySyncs.get(key);
        const autoRepairMessageIds = existing?.autoRepairMessageIds ? new Set(existing.autoRepairMessageIds) : new Set();
        if (syncOptions?.autoRepairMessageId) autoRepairMessageIds.add(syncOptions.autoRepairMessageId);
        if (syncOptions?.autoRepairMessageIds) {
            for (const id of syncOptions.autoRepairMessageIds) autoRepairMessageIds.add(id);
        }
        deferredHistorySyncs.set(key, {
            itemId,
            itemType,
            topicId,
            ...(autoRepairMessageIds.size > 0 ? { autoRepairMessageIds } : {}),
        });
    }
    async function flushDeferredHistorySync(itemId, itemType, topicId) {
        const key = historySyncKey(itemId, itemType, topicId);
        const entry = deferredHistorySyncs.get(key);
        if (!deferredHistorySyncs.delete(key) || disposed) return;
        await syncHistoryFromFile(
            itemId,
            itemType,
            topicId,
            entry?.autoRepairMessageIds ? { autoRepairMessageIds: entry.autoRepairMessageIds } : {}
        );
    }
    let lastOpenSaveQueue = Promise.resolve();
    let initialized = false;
    let disposed = false;

    function setCurrentItemActionButtonText(button, text) {
        if (!button) return;
        const label = button.querySelector('.button-label');
        if (label) {
            label.textContent = text;
            return;
        }
        button.textContent = text;
    }

    /**
     * Initializes the ChatManager module.
     * @param {object} config - The configuration object.
     */
    function init(config) {
        if (disposed) throw new Error('ChatManager has been disposed');
        initialized = false;
        shouldAutoFillCanvasPlaceholder = false;
        chatContext = config.chatContext || null;
        chatRepository = config.chatRepository || null;
        historyMutationAuthority = config.historyMutationAuthority || null;
        if (!chatRepository) throw new Error('ChatManager requires ChatRepository');
        chatDomRenderer = config.chatDomRenderer || null;
        electronAPI = config.electronAPI;
        uiHelper = config.uiHelper;

        // Modules
        messageRenderer = config.modules.messageRenderer;
        itemListManager = config.modules.itemListManager;
        topicListManager = config.modules.topicListManager;
        groupRenderer = config.modules.groupRenderer;
        streamProjection = config.modules.streamManager || null;
        interruptCapability = config.modules.interruptHandler || null;

        // State References
        currentSelectedItemRef = config.refs.currentSelectedItemRef;
        currentTopicIdRef = config.refs.currentTopicIdRef;
        currentChatHistoryRef = config.refs.currentChatHistoryRef;
        attachedFilesRef = config.refs.attachedFilesRef;
        globalSettingsRef = config.refs.globalSettingsRef;

        // DOM Elements
        elements = config.elements;

        // The empty-state visual is a projection of the chat DOM.  History
        // loads and core updates can complete out of order, so keep a
        // final DOM-level guard against showing it over a real message.
        if (emptyStateObserver) {
            emptyStateObserver.disconnect();
            emptyStateObserver = null;
        }
        if (elements.chatMessagesDiv && typeof MutationObserver !== 'undefined') {
            emptyStateObserver = new MutationObserver(() => {
                syncNextUiEmptyStateWithMessages();
            });
            emptyStateObserver.observe(elements.chatMessagesDiv, { childList: true });
        }

        // Main Renderer Functions
        mainRendererFunctions = config.mainRendererFunctions;
        notifySendStateChanged = typeof config.notifySendStateChanged === 'function'
            ? config.notifySendStateChanged
            : (typeof mainRendererFunctions?.updateSendButtonState === 'function'
                ? mainRendererFunctions.updateSendButtonState
                : () => {});

        contextCompactionService?.dispose();
        compactionFlowlock = config.flowlockManager || null;
        contextCompactionService = createContextCompactionService({
            historyMutationAuthority,
            retryDelaysMs: [2000, 5000],
            flowlock: {
                suspendForContextCompaction: (...args) => compactionFlowlock?.suspendForContextCompaction?.(...args),
                resumeAfterContextCompaction: lease => compactionFlowlock?.resumeAfterContextCompaction?.(lease),
                endContextCompaction: lease => compactionFlowlock?.endContextCompaction?.(lease),
            },
            interruptRequest: requestId => interruptCapability?.interrupt?.(requestId),
            onBusyChanged: () => notifySendStateChanged(),
        });

        // Listen for Canvas events
        if (electronAPI) {
            canvasContentDisposer?.();
            canvasClosedDisposer?.();
            canvasContentDisposer = null;
            canvasClosedDisposer = null;
            try {
                canvasContentDisposer = electronAPI.onCanvasContentUpdate?.(handleCanvasContentUpdate) || null;
                canvasClosedDisposer = electronAPI.onCanvasWindowClosed?.(handleCanvasWindowClosed) || null;
            } catch (error) {
                canvasContentDisposer?.();
                canvasClosedDisposer?.();
                canvasContentDisposer = null;
                canvasClosedDisposer = null;
                emptyStateObserver?.disconnect();
                emptyStateObserver = null;
                throw error;
            }
        }
        initialized = true;
        console.log('[ChatManager] Initialized successfully.');
    }

    /**
     * Saves the last opened item and topic IDs to the settings file.
     * This is a private helper function.
     */
    function _saveLastOpenState() {
        const currentSelectedItem = currentSelectedItemRef.get();
        const currentTopicId = currentTopicIdRef.get();
        if (currentSelectedItem && currentSelectedItem.id) {
            const operation = lastOpenSaveQueue
                .catch(() => {})
                .then(() => electronAPI.saveSettings({ __vcpSessionOnly: true, __vcpSettingsOps: [
                    { op: 'set', path: ['lastOpenItemId'], value: currentSelectedItem.id },
                    { op: 'set', path: ['lastOpenItemType'], value: currentSelectedItem.type },
                    { op: 'set', path: ['lastOpenTopicId'], value: currentTopicId },
                ] }));
            lastOpenSaveQueue = operation;
            return operation.catch(err => {
                console.error('[ChatManager] Failed to save last open state:', err);
                return { success: false, error: err?.message || String(err) };
            });
        }
        return Promise.resolve({ success: false, skipped: true });
    }

    function suspendAssistantListenerForTopicLoad(topicId) {
        if (!topicId || !electronAPI || typeof electronAPI.suspendAssistantListener !== 'function') {
            return;
        }

        const now = Date.now();
        if (now - lastAssistantSuspendAt < 200) {
            return;
        }

        const globalSettings = globalSettingsRef && typeof globalSettingsRef.get === 'function'
            ? globalSettingsRef.get()
            : null;

        if (!globalSettings || globalSettings.assistantEnabled !== true) {
            return;
        }

        lastAssistantSuspendAt = now;
        const durationMs = 800 + Math.floor(Math.random() * 701);
        Promise.resolve(electronAPI.suspendAssistantListener(durationMs)).catch((error) => {
            console.warn('[ChatManager] Failed to suspend assistant listener before topic load:', error);
        });
    }

    function normalizeTopicTitle(topicTitle) {
        if (typeof topicTitle !== 'string') return topicTitle;

        const trimmedTitle = topicTitle.trim();
        if (!trimmedTitle) return trimmedTitle;
        if (trimmedTitle.includes('新话题')) return trimmedTitle;

        const timeMatch = trimmedTitle.match(/(\d{1,2}:\d{2}:\d{2})/);
        if (trimmedTitle.includes('新话') && timeMatch) {
            return `新话题 ${timeMatch[1]}`;
        }

        return trimmedTitle;
    }

    // --- Functions moved from renderer.js ---

    function setNextUiEmptyStateActive(isActive, reason = null) {
        if (isActive && hasRenderableChatMessages()) {
            isActive = false;
            reason = null;
        }

        const mainContent = document.querySelector('.main-content');
        const emptyState = document.getElementById('nextUiEmptyState');

        mainContent?.classList.toggle('next-ui-empty-state-active', isActive);
        if (mainContent) {
            mainContent.dataset.chatEmpty = String(isActive);
            if (isActive && reason) {
                mainContent.dataset.chatEmptyReason = reason;
            } else {
                delete mainContent.dataset.chatEmptyReason;
            }
        }
        emptyState?.setAttribute('aria-hidden', String(!isActive));
    }

    function hasRenderableChatMessages() {
        const chatMessagesDiv = elements.chatMessagesDiv;
        if (!chatMessagesDiv) return false;
        return Boolean(chatMessagesDiv.querySelector(
            '.message-item:not(.welcome-bubble):not(.topic-timestamp-bubble)'
        ));
    }

    function syncNextUiEmptyStateWithMessages() {
        if (hasRenderableChatMessages()) {
            setNextUiEmptyStateActive(false);
        }
    }

    function displayNoItemSelected() {
        const selectedItem = currentSelectedItemRef?.get?.();
        if (pendingItemSelectionToken !== null || selectedItem?.id) {
            setNextUiEmptyStateActive(false);
            return false;
        }

        ++itemSelectionGeneration;
        ++topicSelectionGeneration;
        ++activeHistoryLoadToken;

        const { currentChatNameH3, chatMessagesDiv, currentItemActionBtn, messageInput, sendMessageBtn, attachFileBtn } = elements;
        const voiceChatBtn = document.getElementById('voiceChatBtn');
        if (window.vcpChatHeader) window.vcpChatHeader.clear('选择一个 Agent 或群组开始聊天');
        else currentChatNameH3.textContent = '选择一个 Agent 或群组开始聊天';
        rememberReadingPosition();
        messageRenderer?.clearChat();
        const chatAgentAvatar = document.getElementById('chatAgentAvatar');
        if (chatAgentAvatar) {
            chatAgentAvatar.src = 'assets/icon.png';
            chatAgentAvatar.alt = '';
        }
        chatMessagesDiv.innerHTML = `<div class="message-item system welcome-bubble"><p>欢迎，请从左侧选择 AI 助手或群组，或创建新的对话。</p></div>`;
        currentItemActionBtn.style.display = 'none';
        if (voiceChatBtn) voiceChatBtn.style.display = 'none';
        messageInput.disabled = true;
        sendMessageBtn.disabled = true;
        attachFileBtn.disabled = true;
        setNextUiEmptyStateActive(true, 'no-selection');
        if (mainRendererFunctions.displaySettingsForItem) {
            mainRendererFunctions.displaySettingsForItem();
        }
        if (topicListManager) topicListManager.loadTopicList();
        // 当前助手被删掉时走到这里：跟着主聊天的侧栏、状态面板、调用轨迹都要知道现在没有会话了
        notifySelectionCommitted();
        return true;
    }

    async function selectItem(itemId, itemType, itemName, itemAvatarUrl, itemFullConfig, options = {}) {
        const selectionToken = ++itemSelectionGeneration;
        ++topicSelectionGeneration;
        ++activeHistoryLoadToken;
        pendingItemSelectionToken = selectionToken;
        const isSelectionCurrent = () => selectionToken === itemSelectionGeneration;
        const finishSelection = () => {
            if (pendingItemSelectionToken === selectionToken) {
                pendingItemSelectionToken = null;
            }
        };
        const loadOwnedHistory = (topicId) => loadChatHistory(
            itemId,
            itemType,
            topicId,
            isSelectionCurrent,
        );
        setNextUiEmptyStateActive(false);

        const activeBeforeSelection = currentSelectedItemRef.get();
        if (
            activeBeforeSelection?.id === itemId
            && activeBeforeSelection?.type === itemType
            && currentTopicIdRef.get()
        ) {
            finishSelection();
            await _saveLastOpenState();
            return;
        }

        rememberReadingPosition();
        // Stop old media immediately, before asynchronous topic loading.
        messageRenderer?.clearChat();

        // Flowlock 只绑定目标 Agent 的 Topic，不再阻止用户切换到其他 Agent。
        // 当重新进入已锁 Agent 时，下面会优先恢复它的锁定 Topic。

        if (!isSelectionCurrent()) return;

        const { currentChatNameH3, currentItemActionBtn, messageInput, sendMessageBtn, attachFileBtn } = elements;
        let currentSelectedItem = currentSelectedItemRef.get();

        currentSelectedItem = { id: itemId, type: itemType, name: itemName, avatarUrl: itemAvatarUrl, config: itemFullConfig };
        currentSelectedItemRef.set(currentSelectedItem);
        chatContext?.setSelectedItem(currentSelectedItem);
        // From this point displayNoItemSelected can rely on the selected item
        // itself. Keep generation ownership for the async transaction, but do
        // not retain a separate pending marker that an unrelated renderer
        // exception could strand forever.
        finishSelection();
        currentTopicIdRef.set(null); // Reset topic
        currentChatHistoryRef.set([]);
        chatContext?.setHistory([]);
        notifySendStateChanged();
        notifySelectionCommitted();

        document.querySelectorAll('.topic-list .topic-item.active-topic-glowing').forEach(item => {
            item.classList.remove('active-topic-glowing');
        });

        if (itemType === 'group' && groupRenderer && typeof groupRenderer.handleSelectGroup === 'function') {
            await groupRenderer.handleSelectGroup(itemId, itemName, itemAvatarUrl, itemFullConfig, {
                managedByChatManager: true
            });
            if (!isSelectionCurrent()) return;
        } else if (itemType === 'agent') {
            if (groupRenderer && typeof groupRenderer.clearInviteAgentButtons === 'function') {
                groupRenderer.clearInviteAgentButtons();
            }
        }

        const voiceChatBtn = document.getElementById('voiceChatBtn');

        const itemTypeLabel = itemType === 'group' ? ' (群组)' : '';
        const classicTitle = `与 ${itemName}${itemTypeLabel} 聊天中`;
        if (window.vcpChatHeader) window.vcpChatHeader.setTitle({ classic: classicTitle, capsule: `${itemName}${itemTypeLabel}` });
        else currentChatNameH3.textContent = classicTitle;
        const chatAgentAvatar = document.getElementById('chatAgentAvatar');
        if (chatAgentAvatar) {
            chatAgentAvatar.src = itemAvatarUrl || 'assets/icon.png';
            chatAgentAvatar.alt = itemName || '';
        }
        window.flowlockManager?.syncCurrentHeaderIndicator?.();
        setCurrentItemActionButtonText(currentItemActionBtn, itemType === 'group' ? '新建群聊话题' : '新建聊天话题');
        currentItemActionBtn.title = `为 ${itemName} 新建${itemType === 'group' ? '群聊话题' : '聊天话题'}`;
        currentItemActionBtn.style.display = 'inline-flex';

        if (voiceChatBtn) {
            voiceChatBtn.style.display = itemType === 'agent' ? 'inline-flex' : 'none';
        }

        itemListManager.highlightActiveItem(itemId, itemType);
        if(mainRendererFunctions.displaySettingsForItem) mainRendererFunctions.displaySettingsForItem();

        try {
            let topics;
            if (itemType === 'agent') {
                topics = await electronAPI.getAgentTopics(itemId);
            } else if (itemType === 'group') {
                topics = await electronAPI.getGroupTopics(itemId);
            }
            if (!isSelectionCurrent()) return;

            if (topics && !topics.error && topics.length > 0) {
                const existingItemConfig = currentSelectedItem.config;
                if (existingItemConfig && typeof existingItemConfig === 'object') {
                    currentSelectedItem = {
                        ...currentSelectedItem,
                        config: { ...existingItemConfig, topics },
                    };
                    currentSelectedItemRef.set(currentSelectedItem);
                    chatContext?.setSelectedItem(currentSelectedItem);
                }
                itemListManager?.updateLoadedItemConfig?.(itemId, itemType, { topics });
                let topicToLoadId = topics[0].id;
                const lockedTopicId = itemType === 'agent'
                    ? window.flowlockManager?.getLockedTopicId?.(itemId)
                    : null;
                const preferredTopicId = typeof options.preferredTopicId === 'string'
                    ? options.preferredTopicId
                    : null;
                const rememberedTopicId = localStorage.getItem(`lastActiveTopic_${itemId}_${itemType}`);

                if (lockedTopicId && topics.some(t => t.id === lockedTopicId)) {
                    topicToLoadId = lockedTopicId;
                } else if (preferredTopicId && topics.some(t => t.id === preferredTopicId)) {
                    topicToLoadId = preferredTopicId;
                } else if (rememberedTopicId && topics.some(t => t.id === rememberedTopicId)) {
                    topicToLoadId = rememberedTopicId;
                }
                if (!isSelectionCurrent()) return;
                currentTopicIdRef.set(topicToLoadId);
                notifySelectionIntent();
                await loadOwnedHistory(topicToLoadId);
                if (itemType === 'group' && isSelectionCurrent()) {
                    await groupRenderer?.refreshGroupInviteButtonsForSelection?.(itemId, topicToLoadId, itemFullConfig);
                }
            } else if (topics && topics.error) {
                if (!isSelectionCurrent()) return;
                console.error(`加载 ${itemType} ${itemId} 的话题列表失败`, topics.error);
                if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `加载话题列表失败: ${topics.error}`, timestamp: Date.now() });
                await loadOwnedHistory(null);
            } else if (itemFullConfig?.topicLibraryIntentionalEmpty === true) {
                await loadOwnedHistory(null);
            } else {
                if (itemType === 'agent') {
                    const agentConfig = await electronAPI.getAgentConfig(itemId);
                    if (!isSelectionCurrent()) return;
                    // ⚠️ 检查是否返回错误对象
                    if (agentConfig && agentConfig.error) {
                        console.error(`[ChatManager] Failed to get agent config for ${itemId}:`, agentConfig.error);
                        if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `加载助手配置失败: ${agentConfig.error}`, timestamp: Date.now() });
                        await loadOwnedHistory(null);
                    } else if (agentConfig && (!agentConfig.topics || agentConfig.topics.length === 0)) {
                        const defaultTopicResult = await electronAPI.createNewTopicForAgent(itemId, "主要对话");
                        if (!isSelectionCurrent()) return;
                        if (defaultTopicResult.success) {
                            currentTopicIdRef.set(defaultTopicResult.topicId);
                            notifySelectionIntent();
                            await loadOwnedHistory(defaultTopicResult.topicId);
                        } else {
                            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `创建默认话题失败: ${defaultTopicResult.error}`, timestamp: Date.now() });
                            await loadOwnedHistory(null);
                        }
                    } else {
                         await loadOwnedHistory(null);
                    }
                } else if (itemType === 'group') {
                    const defaultTopicResult = await electronAPI.createNewTopicForGroup(itemId, "主要群聊");
                    if (!isSelectionCurrent()) return;
                    if (defaultTopicResult.success) {
                        currentTopicIdRef.set(defaultTopicResult.topicId);
                        notifySelectionIntent();
                        await loadOwnedHistory(defaultTopicResult.topicId);
                    } else {
                        if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `创建默认群聊话题失败: ${defaultTopicResult.error}`, timestamp: Date.now() });
                        await loadOwnedHistory(null);
                    }
                }
            }
        } catch (e) {
            if (!isSelectionCurrent()) return;
            console.error(`选择 ${itemType} ${itemId} 时发生错误: `, e);
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `选择${itemType === 'group' ? '群组' : '助手'}时出错: ${e.message}`, timestamp: Date.now() });
        }

        if (!isSelectionCurrent()) return;
        messageInput.disabled = false;
        sendMessageBtn.disabled = false;
        attachFileBtn.disabled = false;
        // messageInput.focus();
        if (topicListManager) await Promise.resolve(topicListManager.loadTopicList());
        if (!isSelectionCurrent()) return;
        await _saveLastOpenState(); // Commit before startup/reload can observe the selection.
        finishSelection();
        notifySelectionCommitted();
    }

    /**
     * Restores the last durable chat selection through the same transaction as
     * an explicit user selection. A concurrent click increments the shared
     * selection generation and therefore always supersedes this restoration.
     */
    async function restoreLastOpenState(settings = {}) {
        const itemId = typeof settings.lastOpenItemId === 'string'
            ? settings.lastOpenItemId
            : null;
        const itemType = settings.lastOpenItemType === 'agent' || settings.lastOpenItemType === 'group'
            ? settings.lastOpenItemType
            : null;
        if (!itemId || !itemType || !itemListManager?.findItemById) return false;

        const item = itemListManager.findItemById(itemId, itemType);
        if (!item) return false;

        await selectItem(
            item.id,
            item.type,
            item.name,
            item.avatarUrl,
            item.config || item,
            { preferredTopicId: settings.lastOpenTopicId }
        );

        const selectedItem = currentSelectedItemRef.get();
        return selectedItem?.id === item.id && selectedItem?.type === item.type;
    }

    async function selectTopic(topicId) {
        setNextUiEmptyStateActive(false);
        const selectedItemForLock = currentSelectedItemRef.get();
        const lockedTopicId = selectedItemForLock?.type === 'agent'
            ? window.flowlockManager?.getLockedTopicId?.(selectedItemForLock.id)
            : null;

        if (lockedTopicId && topicId !== lockedTopicId) {
            if (uiHelper?.showToastNotification) {
                uiHelper.showToastNotification('该 Agent 正在锁定话题中运行，请先停止心流锁再切换话题。', 'warning');
            }
            console.log(`[ChatManager] Blocked topic switch for locked Agent ${selectedItemForLock.id}: ${lockedTopicId} -> ${topicId}`);
            return;
        }

        let currentTopicId = currentTopicIdRef.get();
        if (currentTopicId === topicId) {
            await _saveLastOpenState();
            return;
        }

        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentSelectedItem || !currentSelectedItem.id || !currentSelectedItem.type) {
            console.warn('[ChatManager] Ignored selectTopic: no active item selected yet.');
            return;
        }

        const topicToken = ++topicSelectionGeneration;
        ++activeHistoryLoadToken;
        const selectedItemId = currentSelectedItem.id;
        const selectedItemType = currentSelectedItem.type;
        const isTopicOperationCurrent = () => {
            const activeItem = currentSelectedItemRef.get();
            return topicToken === topicSelectionGeneration
                && activeItem?.id === selectedItemId
                && activeItem?.type === selectedItemType;
        };
        const isTopicSelectionCurrent = () => {
            return isTopicOperationCurrent()
                && currentTopicIdRef.get() === topicId;
        };
        let attach = null;
        let saved;

        try {
            currentTopicIdRef.set(topicId);
            if (messageRenderer) {
                rememberReadingPosition();
                // Navigation intent ends the old media lease before any IPC await.
                // 「切话题直接显示」：旧话题留在画面上（媒体已停），新历史首批挂上的那一帧再整体换掉。
                if (topicSwitchSetting('topicSwitchInstant') && messageRenderer.markHistoryStale?.()) {
                    currentChatHistoryRef.set([]);
                } else {
                    messageRenderer.clearChat();
                }
            }
            notifySelectionIntent();
            attach = historyAttach;
            // Persist the selection intent before history work. A
            // renderer reload or crash during that work must restore the
            // topic the user actually selected, not the previous durable one.
            // 历史首批上屏后放行 Core View；订阅 reset 时由核心视图触发校准。
            const historyReady = Promise.resolve(getHistory(selectedItemId, selectedItemType, topicId));
            historyReady.catch(() => {}); // 中途切走就没有人等它了
            // 记录意图仍按点击顺序写入，显示历史不必等设置落盘。
            saved = _saveLastOpenState();
            if (!isTopicSelectionCurrent()) return;
            // Persist the user's selection intent at the same point as the
            // visible state commit. History work is cancellable; if
            // the user immediately switches away, waiting until that work
            // finishes would silently forget the topic they just selected.
            localStorage.setItem(`lastActiveTopic_${currentSelectedItem.id}_${currentSelectedItem.type}`, topicId);

            document.querySelectorAll('#topicList .topic-item').forEach(item => {
                const isClickedItem = item.dataset.topicId === topicId && item.dataset.itemId === currentSelectedItem.id;
                item.classList.toggle('active', isClickedItem);
                item.classList.toggle('active-topic-glowing', isClickedItem);
            });

            await loadChatHistory(
                currentSelectedItem.id,
                currentSelectedItem.type,
                topicId,
                isTopicSelectionCurrent,
                historyReady
            );
            if (!isTopicSelectionCurrent()) return;
            if (currentSelectedItem.type === 'group') {
                await groupRenderer?.refreshGroupInviteButtonsForSelection?.(
                    currentSelectedItem.id,
                    topicId,
                    currentSelectedItem.config || currentSelectedItem
                );
                if (!isTopicSelectionCurrent()) return;
            }
            if (currentSelectedItem.type === 'agent' && window.flowlockManager?.claimPendingTopicForSelection) {
                Promise.resolve(window.flowlockManager.claimPendingTopicForSelection(currentSelectedItem.id, topicId)).catch(err => {
                    console.warn('[ChatManager] Lazy flowlock claim on selectTopic failed:', err);
                });
            }
            await saved;
            if (isTopicSelectionCurrent()) notifySelectionCommitted();
        } catch (error) {
            if (!isTopicSelectionCurrent()) return;
            console.error('[ChatManager] Failed to select topic:', error);
            if (messageRenderer) {
                messageRenderer.renderMessage({
                    role: 'system',
                    content: `打开话题失败: ${error.message}`,
                    timestamp: Date.now()
                });
            }
        } finally {
            // 没走到历史加载就结束（切走或出错）：不会再有首批上屏，放行等着的回复帧。
            attach?.open();
            await saved;
        }
    }

    async function handleTopicDeletion(remainingTopics, deletionContext = null) {
        let currentSelectedItem = currentSelectedItemRef.get();
        if (
            deletionContext
            && (
                currentSelectedItem?.id !== deletionContext.id
                || currentSelectedItem?.type !== deletionContext.type
            )
        ) {
            console.debug('[ChatManager] Ignoring stale topic deletion completion', deletionContext);
            return false;
        }
        const deletedTopicIds = new Set([
            ...(Array.isArray(deletionContext?.deletedTopicIds) ? deletionContext.deletedTopicIds : []),
            ...(deletionContext?.topicId ? [deletionContext.topicId] : []),
        ].filter(Boolean).map(String));
        const sanitizedRemainingTopics = (Array.isArray(remainingTopics) ? remainingTopics : [])
            .filter(topic => !deletedTopicIds.has(String(topic?.id)));
        const currentConfig = currentSelectedItem.config || currentSelectedItem;
        const nextConfig = { ...currentConfig, topics: sanitizedRemainingTopics };
        currentSelectedItem = currentSelectedItem.config
            ? { ...currentSelectedItem, config: nextConfig }
            : { ...currentSelectedItem, ...nextConfig };
        currentSelectedItemRef.set(currentSelectedItem);

        if (sanitizedRemainingTopics.length > 0) {
            const fallbackTopic = deletionContext?.fallbackTopicId
                ? sanitizedRemainingTopics.find(topic => String(topic?.id) === String(deletionContext.fallbackTopicId))
                : null;
            const newSelectedTopic = fallbackTopic || [...sanitizedRemainingTopics]
                .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
            await selectTopic(newSelectedTopic.id);
        } else {
            ++topicSelectionGeneration;
            ++activeHistoryLoadToken;
            currentTopicIdRef.set(null);
            currentChatHistoryRef.set([]);
            if (deletionContext?.archived) {
                chatContext?.setHistory([]);
                notifySendStateChanged();
            }
            notifySelectionCommitted();
            if (messageRenderer) {
                messageRenderer.clearChat();
                messageRenderer.renderMessage({ role: 'system', content: deletionContext?.archived
                    ? '没有活跃话题。可新建话题，或从话题库恢复。'
                    : '所有话题均已删除。请创建一个新话题。', timestamp: Date.now() });
            }
            await displayTopicTimestampBubble(currentSelectedItem.id, currentSelectedItem.type, null);
            if (deletionContext?.archived) await _saveLastOpenState();
        }
        return true;
    }

    function replaceSelectedAgentTopicUnread(targetRef, agentId, targetTopicId, unread, unreadSource = null) {
        const snapshot = targetRef?.get?.();
        if (!snapshot || snapshot.type !== 'agent' || snapshot.id !== agentId) return null;
        const baseConfig = snapshot.config && typeof snapshot.config === 'object' ? snapshot.config : null;
        const existingTopics = Array.isArray(baseConfig?.topics)
            ? baseConfig.topics
            : (Array.isArray(snapshot.topics) ? snapshot.topics : null);
        if (!Array.isArray(existingTopics)) return null;
        let changed = false;
        const nextTopics = existingTopics.map(entry => {
            if (String(entry?.id) !== String(targetTopicId)) return entry;
            changed = true;
            const updated = { ...entry, unread };
            if (unread && unreadSource) updated.unreadSource = unreadSource;
            else delete updated.unreadSource;
            return updated;
        });
        if (!changed) return null;
        const nextSelected = baseConfig
            ? { ...snapshot, config: { ...baseConfig, topics: nextTopics } }
            : { ...snapshot, topics: nextTopics };
        targetRef.set(nextSelected);
        if (targetRef === currentSelectedItemRef) {
            chatContext?.setSelectedItem(nextSelected);
        }
        itemListManager?.updateLoadedItemConfig?.(agentId, 'agent', { topics: nextTopics });
        return nextTopics;
    }

    const topicSwitchSetting = key => globalSettingsRef?.get?.()?.[key] === true;

    // 「回到上次离开的位置」。mountedReadingOwner 是当前画面上的话题；历史还没挂上就切走时，保留它原来记的位置。
    let readingPositions = null;
    let mountedReadingOwner = null;
    function rememberReadingPosition() {
        captureReadingPosition();
        mountedReadingOwner = null;
    }

    function captureReadingPosition() {
        const owner = mountedReadingOwner;
        if (!owner || owner.resuming || !readingPositions) return;
        const root = elements.chatMessagesDiv;
        const port = root?.closest?.('.chat-messages-container');
        if (!port?.clientHeight) return;
        // 停在底部：下次照常落底。
        if (port.scrollHeight - port.clientHeight - port.scrollTop <= 120) {
            readingPositions.save(owner.key, null);
            return;
        }
        const top = port.getBoundingClientRect().top;
        const rows = [...root.querySelectorAll(':scope > .message-item[data-message-id]')];
        const first = rows.find(row => row.getBoundingClientRect().bottom > top);
        if (!first) return;
        // 多记半屏：回来时首批画到这一条就能铺满视口，更新的消息随后接在下面。
        const reach = top + port.clientHeight * 1.5;
        const last = rows.find(row => row.getBoundingClientRect().bottom > reach) || rows.at(-1);
        readingPositions.save(owner.key, {
            id: first.dataset.messageId,
            lastId: last.dataset.messageId,
            offset: first.getBoundingClientRect().top - top,
        });
    }

    function resumeReadingPosition(anchor) {
        const root = elements.chatMessagesDiv;
        const port = root?.closest?.('.chat-messages-container');
        if (!port?.clientHeight || !uiHelper?.releaseChatScrollFollow) return false;
        const row = [...root.querySelectorAll(':scope > .message-item[data-message-id]')]
            .find(node => node.dataset.messageId === anchor.id);
        if (!row) return false;
        uiHelper.releaseChatScrollFollow();
        port.scrollTop += row.getBoundingClientRect().top - port.getBoundingClientRect().top - anchor.offset;
        return true;
    }

    function replaceSelectedAgentTopicGuests(agentId, targetTopicId, allowedGuests, fallbackHost = null) {
        const snapshot = currentSelectedItemRef?.get?.();
        const isCurrentSelected = Boolean(snapshot && snapshot.type === 'agent' && snapshot.id === agentId);
        const loadedItem = !isCurrentSelected
            ? itemListManager?.getLoadedItems?.()?.find?.(item => item?.type === 'agent' && item.id === agentId) || null
            : null;
        const sourceItem = isCurrentSelected ? snapshot : (loadedItem || fallbackHost);
        if (!sourceItem || sourceItem.type !== 'agent' || sourceItem.id !== agentId) return null;
        const baseConfig = sourceItem.config && typeof sourceItem.config === 'object' ? sourceItem.config : null;
        const existingTopics = Array.isArray(baseConfig?.topics)
            ? baseConfig.topics
            : (Array.isArray(sourceItem.topics) ? sourceItem.topics : null);
        if (!Array.isArray(existingTopics)) return null;
        let changed = false;
        const nextTopics = existingTopics.map(entry => {
            if (String(entry?.id) !== String(targetTopicId)) return entry;
            changed = true;
            return { ...entry, allowedGuests };
        });
        if (!changed) return null;
        if (isCurrentSelected) {
            const nextSelected = baseConfig
                ? { ...snapshot, config: { ...baseConfig, topics: nextTopics } }
                : { ...snapshot, topics: nextTopics };
            currentSelectedItemRef.set(nextSelected);
            chatContext?.setSelectedItem(nextSelected);
        }
        itemListManager?.updateLoadedItemConfig?.(agentId, 'agent', { topics: nextTopics });
        return nextTopics;
    }

    async function loadChatHistory(itemId, itemType, topicId, ownershipGuard = null, historyReady = null) {
        const loadToken = ++activeHistoryLoadToken;
        const attach = historyAttach;
        setNextUiEmptyStateActive(false);
        projectingHistoryLoads.add(loadToken);
        try {

        const isLoadStillActive = () => loadToken === activeHistoryLoadToken
            && (!ownershipGuard || ownershipGuard());
        const abortIfStale = () => {
            if (!isLoadStillActive()) {
                console.debug(`[ChatManager] Ignoring stale history load for ${itemType}:${itemId}:${topicId}`);
                return true;
            }
            return false;
        };

        suspendAssistantListenerForTopicLoad(topicId);

        // 旧话题留着等替换时（见 selectTopic）不在这里清。
        if (messageRenderer && !messageRenderer.isHistoryStale?.()) messageRenderer.clearChat();
        currentChatHistoryRef.set([]);
        notifySendStateChanged();


        document.querySelectorAll('.topic-list .topic-item').forEach(item => {
            const isCurrent = item.dataset.topicId === topicId && item.dataset.itemId === itemId && item.dataset.itemType === itemType;
            item.classList.toggle('active', isCurrent);
            item.classList.toggle('active-topic-glowing', isCurrent);
        });

        if (abortIfStale()) return;

        if (!itemId) {
            const errorMsg = `错误：无法加载聊天记录，${itemType === 'group' ? '群组' : '助手'}ID (${itemId}) 缺失。`;
            console.error(errorMsg);
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: errorMsg, timestamp: Date.now() });
            await displayTopicTimestampBubble(null, null, null);
            return;
        }

        if (!topicId) {
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', content: '请选择或创建一个话题以开始聊天。', timestamp: Date.now() });
            await displayTopicTimestampBubble(itemId, itemType, null);
            return;
        }

        let loadingBubbleTimer = null;
        if (messageRenderer && !messageRenderer.isHistoryStale?.()) {
            loadingBubbleTimer = setTimeout(() => {
                loadingBubbleTimer = null;
                if (!isLoadStillActive()) return;
                void messageRenderer.renderMessage({ role: 'system', name: '系统', content: '加载聊天记录中...', timestamp: Date.now(), isThinking: true, id: 'loading_history' });
            }, 80);
        }

        let historyResult;
        try {
            historyResult = await (historyReady ?? getHistory(itemId, itemType, topicId));
        } finally {
            if (loadingBubbleTimer) {
                clearTimeout(loadingBubbleTimer);
                loadingBubbleTimer = null;
            }
        }

        if (abortIfStale()) {
            if (messageRenderer) messageRenderer.removeMessageById('loading_history');
            return;
        }

        const resolveTopicUnreadSnapshot = () => {
            const manager = topicListManager || window.topicListManager;
            const activeSelected = currentSelectedItemRef.get();
            const ownerTopics = (activeSelected?.id === itemId && activeSelected?.type === itemType)
                ? (activeSelected?.config || activeSelected)?.topics
                : null;
            const ownerTopic = Array.isArray(ownerTopics)
                ? ownerTopics.find(t => String(t?.id) === String(topicId))
                : null;
            const topicMeta = manager?.getTopicMeta?.(itemId, itemType, topicId) || ownerTopic;
            const isManualUnread = topicMeta?.unread === true && topicMeta?.unreadSource === 'manual';
            const shouldAutoClearUnread = itemType === 'agent'
                && !String(topicId || '').startsWith('sidechat_')
                && topicMeta?.unread === true
                && !isManualUnread;
            return { manager, ownerTopics, ownerTopic, topicMeta, isManualUnread, shouldAutoClearUnread };
        };

        let pendingAutoUnreadClear = false;
        if (Array.isArray(historyResult)) {
            const { manager, topicMeta, isManualUnread, shouldAutoClearUnread } = resolveTopicUnreadSnapshot();
            pendingAutoUnreadClear = shouldAutoClearUnread;
            const initialUnreadCount = isManualUnread
                ? -1
                : (shouldAutoClearUnread
                    ? (globalThis.topicUnread?.calculateTopicUnreadCount?.(topicMeta, historyResult) ?? -1)
                    : 0);
            manager?.updateTopicMessageCount?.(topicId, historyResult.length, {
                itemId,
                itemType,
                isCurrent: true,
                unreadCount: initialUnreadCount
            });
        }

        const currentSelectedItem = currentSelectedItemRef.get();

        if (abortIfStale()) {
            if (messageRenderer) messageRenderer.removeMessageById('loading_history');
            return;
        }

        if (messageRenderer) messageRenderer.removeMessageById('loading_history');

        await displayTopicTimestampBubble(itemId, itemType, topicId);
        if (abortIfStale()) return;

        // 渐进历史渲染从“最新批次”开始，再把旧批次插到顶部。活动流如果等到
        // 全部旧批次结束后才 reconcile，长历史加载期间会暂时没有呼吸框；若由
        // 其他流式帧抢先补建 DOM，还可能与批次插入交错，视觉上像被排到旧楼层中。
        // 在批处理开始前把 renderer-local 活动流快照合并到投影历史尾部，使它从
        // 第一批起就拥有确定的最后楼层。这里只修改内存/DOM 投影，不写 durable history。
        const activeStreamSnapshots = streamProjection?.snapshotConversation?.({
            itemType,
            itemId,
            topicId,
        }) || [];
        const historyForProjection = Array.isArray(historyResult)
            ? [...historyResult]
            : historyResult;
        if (Array.isArray(historyForProjection)) {
            for (const snapshot of activeStreamSnapshots) {
                if (!snapshot?.messageId || historyForProjection.some(message => message?.id === snapshot.messageId)) {
                    continue;
                }
                const accumulatedText = typeof snapshot.accumulatedText === 'string'
                    ? snapshot.accumulatedText
                    : '';
                historyForProjection.push({
                    ...(snapshot.message || {}),
                    ...(snapshot.context || {}),
                    id: snapshot.messageId,
                    role: snapshot.message?.role || 'assistant',
                    content: accumulatedText || snapshot.message?.content || '',
                    isThinking: accumulatedText.trim() === '',
                    isPendingStream: true,
                    timestamp: snapshot.message?.timestamp || Date.now(),
                    streamOperationId: snapshot.streamOperationId || null,
                });
            }
        }

        const hasHistory = Array.isArray(historyForProjection) && historyForProjection.length > 0;
        if (!hasHistory && messageRenderer?.isHistoryStale?.()) messageRenderer.clearChat();
        if (historyResult && historyResult.error) {
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `加载话题 "${topicId}" 的聊天记录失败: ${historyResult.error}`, timestamp: Date.now() });
        } else if (hasHistory) {
            currentChatHistoryRef.set(historyForProjection);
            notifySendStateChanged();
            if (messageRenderer) {
                // 「回到上次离开的位置」：记下的消息仍在、且没有进行中的回复时，首批只画上次那一屏并直接定位；离开后的新消息接在下方。
                const readingKey = JSON.stringify([itemType, itemId, topicId]);
                const resumeEnabled = topicSwitchSetting('topicResumeReading');
                if (resumeEnabled) readingPositions ??= createReadingPositionStore(elements.chatMessagesDiv, captureReadingPosition);
                const saved = resumeEnabled ? readingPositions.get(readingKey) : null;
                const anchor = saved && !activeStreamSnapshots.length
                    && historyForProjection.some(message => message.id === saved.id) ? saved : null;
                // 使用优化的分批渲染策略
                const renderOptions = {
                    initialBatch: 5,    // 首先显示最新的5条消息
                    batchSize: 10,      // 后续每批10条消息
                    batchDelay: 80,     // 批次间延迟 80ms，平衡性能和用户体验
                    // 最新一批已在画面上：进行中的回复可以接在它后面，不必等更早的历史全部渲染完。
                    onFirstBatchMounted: () => { if (isLoadStillActive()) attach.open(); },
                    replaceExisting: messageRenderer.isHistoryStale?.() === true,
                    anchorRange: anchor ? [anchor.id, anchor.lastId] : null,
                    onFirstMount: resumeEnabled ? () => {
                        if (isLoadStillActive()) mountedReadingOwner = { key: readingKey, resuming: Boolean(anchor) };
                    } : null,
                    resumeReading: anchor ? () => isLoadStillActive() && resumeReadingPosition(anchor) : null,
                };

                console.log(`[ChatManager] 开始加载话题历史，共 ${historyForProjection.length} 条消息`);
                await (chatDomRenderer || messageRenderer).renderHistory(historyForProjection, renderOptions);
                if (abortIfStale()) return;
                if (mountedReadingOwner?.key === readingKey) mountedReadingOwner.resuming = false;
                console.log(`[ChatManager] 话题历史加载完成`);
            }

        } else if (historyResult) { // History is empty
            currentChatHistoryRef.set([]);
            notifySendStateChanged();
            const activeItem = currentSelectedItemRef.get();
            if (
                activeItem?.id === itemId
                && activeItem?.type === itemType
                && currentTopicIdRef.get() === topicId
            ) {
                setNextUiEmptyStateActive(true, 'empty-topic');
            }
        } else {
            if (messageRenderer) messageRenderer.renderMessage({ role: 'system', notice: 'error', content: `加载话题 "${topicId}" 的聊天记录时返回了无效数据。`, timestamp: Date.now() });
        }

        if (abortIfStale()) return;

        // Re-project renderer-local active streams after history/DOM replacement.
        // This never persists partial output; terminal persistence remains coordinator-owned.
        await streamProjection?.reconcileConversation?.({ itemType, itemId, topicId });
        if (abortIfStale()) return;

        // 仅在历史与活动流完整投影至界面且当前会话未被抢占取消后，才将非手动自动未读话题持久化标为已读。
        // 被快速切换/启动恢复覆盖的加载绝不吞掉未读；写盘失败时亦不污染内存状态。
        if (pendingAutoUnreadClear && Array.isArray(historyResult) && typeof electronAPI?.setTopicUnread === 'function') {
            const { manager, shouldAutoClearUnread } = resolveTopicUnreadSnapshot();
            if (shouldAutoClearUnread) {
                try {
                    const readResult = await electronAPI.setTopicUnread(itemId, topicId, false);
                    if (readResult?.success) {
                        replaceSelectedAgentTopicUnread(currentSelectedItemRef, itemId, topicId, false);
                        manager?.markTopicReadInMemory?.(itemId, itemType, topicId);
                        if (!abortIfStale()) {
                            manager?.updateTopicMessageCount?.(topicId, historyResult.length, {
                                itemId,
                                itemType,
                                isCurrent: true,
                                unreadCount: 0
                            });
                        }
                        if (itemListManager && typeof itemListManager.refreshUnreadCounts === 'function') {
                            itemListManager.refreshUnreadCounts();
                        } else if (itemListManager) {
                            itemListManager.loadItems();
                        }
                    } else {
                        console.warn('[ChatManager] Failed to auto-clear topic unread on open:', readResult?.error);
                    }
                } catch (error) {
                    console.warn('[ChatManager] Failed to auto-clear topic unread state:', error);
                }
                if (abortIfStale()) return;
            }
        }

        if (itemId && topicId && !(historyResult && historyResult.error)) {
            localStorage.setItem(`lastActiveTopic_${itemId}_${itemType}`, topicId);
        }
        } finally {
            projectingHistoryLoads.delete(loadToken);
            if (loadToken === activeHistoryLoadToken) {
                attach.open();
                await flushDeferredHistorySync(itemId, itemType, topicId);
            }
        }
    }

    async function runHistoryMutationWithConflictRetry(descriptor, pureTransform, maxRetries = 2) {
        if (!historyMutationAuthority?.mutate) throw new Error('附件修改缺少历史写入权限');
        let attempt = 0;
        while (true) {
            try {
                return await historyMutationAuthority.mutate(descriptor, pureTransform);
            } catch (error) {
                const isConflict = error?.code === 'HISTORY_CONFLICT'
                    || /HISTORY_CONFLICT|版本冲突|已被外部修改/i.test(String(error?.message || ''));
                if (!isConflict || attempt >= maxRetries) throw error;
                attempt += 1;
            }
        }
    }

    async function mutateMessageAttachments(item, topicId, messageId, transform, { skipUiRefresh = false } = {}) {
        if (!historyMutationAuthority?.mutate) throw new Error('附件修改缺少历史写入权限');
        inFlightAttachmentMutationsByMessage.set(
            messageId,
            (inFlightAttachmentMutationsByMessage.get(messageId) || 0) + 1
        );
        try {
            const commit = await runHistoryMutationWithConflictRetry({
                itemId: item.id, itemType: item.type, topicId, category: 'message-attachments',
            }, latest => latest.map(message => message.id === messageId ? transform(message) : message));
            let updated = commit.history.find(message => message.id === messageId);
            // 还在排队或待退回的消息不在历史里：向聊天核心要全文，改完写回，之后入场或退回的就是改过的那份。
            if (!updated && item.type === 'agent' && typeof electronAPI.chatCoreCommand === 'function') {
                const topic = { ownerType: 'agent', ownerId: item.id, topicId };
                const held = await electronAPI.chatCoreCommand('waiting', { topic });
                const waiting = held?.waiting?.find(entry => entry?.message?.id === messageId)?.message;
                if (waiting) {
                    const next = transform(waiting);
                    if (next !== waiting) {
                        const saved = await electronAPI.chatCoreCommand('history', { topic, upsert: [next] });
                        if (!saved?.success) throw new Error(saved?.error || '附件修改未能保存');
                    }
                    updated = next;
                }
            }
            if (disposed || currentSelectedItemRef.get()?.id !== item.id
                || currentSelectedItemRef.get()?.type !== item.type || currentTopicIdRef.get() !== topicId) return null;
            if (!updated) return null;
            currentChatHistoryRef.set(currentChatHistoryRef.get().map(message =>
                message.id === messageId ? { ...message, attachments: updated.attachments, content: updated.content } : message));
            const mountedBubble = elements?.chatMessagesDiv?.querySelector?.(`.message-item[data-message-id="${messageId}"]`);
            if (mountedBubble) {
                mountedBubble._vcpMessageModel = updated;
            }
            if (!skipUiRefresh) {
                await messageRenderer?.updateMessageUI?.(messageId, updated);
            }
            return updated;
        } finally {
            const remaining = (inFlightAttachmentMutationsByMessage.get(messageId) || 1) - 1;
            if (remaining <= 0) inFlightAttachmentMutationsByMessage.delete(messageId);
            else inFlightAttachmentMutationsByMessage.set(messageId, remaining);
        }
    }

    function syncSentDraftForMessage(messageId, updatedAttachments) {
        if (!messageId || !sentDrafts.has(messageId)) return;
        const draft = sentDrafts.get(messageId);
        if (!draft || typeof draft !== 'object') return;
        const list = Array.isArray(updatedAttachments) ? updatedAttachments : [];
        draft.attachedFiles = list
            .map(att => toComposerAttachment(att, { preserveUid: true }))
            .filter(Boolean);
    }

    function notifyIfBeforeCompactionCheckpoint(historyList, messageId) {
        if (!Array.isArray(historyList) || !messageId) return;
        const activeSlice = effectiveContextHistory(historyList);
        const inFull = historyList.some(m => m?.id === messageId);
        const inActive = activeSlice.some(m => m?.id === messageId);
        if (inFull && !inActive) {
            uiHelper?.showToastNotification?.(
                '附件已更新至该历史楼层（注：该楼层位于上下文压缩点之前，需重新压缩后方对后续回复生效）',
                'info'
            );
        }
    }

    function isMessageAttachmentLocked(messageId) {
        if (!messageId) return { locked: true, reason: '缺少消息标识' };
        if (optimisticSends.has(messageId)) {
            return { locked: true, reason: '该消息正在发送入列，请稍候再调整附件' };
        }
        const currentHistory = currentChatHistoryRef.get() || [];
        const msg = currentHistory.find(m => m?.id === messageId);
        if (msg && isContextCheckpoint(msg)) {
            return { locked: true, reason: '上下文压缩快照为只读状态，不可修改附件' };
        }
        return { locked: false, reason: '' };
    }


    function buildNormalizedMessageAttachment(existingAttachment, updatedFileData) {
        const prev = existingAttachment && typeof existingAttachment === 'object' ? existingAttachment : {};
        const fm = updatedFileData && typeof updatedFileData === 'object' ? updatedFileData : {};
        const nextSrc = fm.internalPath || fm.src || prev.src;
        const nextName = fm.name || prev.name;
        const nextType = fm.type || prev.type;
        const nextSize = typeof fm.size === 'number' ? fm.size : prev.size;
        const nextIsLive = fm.isLiveReference === true;
        return {
            ...prev,
            id: fm.id || prev.id,
            name: nextName,
            type: nextType,
            size: nextSize,
            src: nextSrc,
            internalPath: fm.internalPath || nextSrc,
            hash: nextIsLive ? null : (fm.hash ?? prev.hash ?? null),
            isLiveReference: nextIsLive,
            ...(nextIsLive ? {
                liveSource: fm.liveSource || prev.liveSource,
                sourcePath: fm.sourcePath || prev.sourcePath,
            } : {
                liveSource: undefined,
                sourcePath: undefined,
                workspaceRef: undefined,
                binarySkipped: undefined,
                oversizePathOnly: undefined,
            }),
            extractedText: fm.extractedText ?? null,
            imageFrames: fm.imageFrames ?? null,
            pdfMeta: fm.pdfMeta ?? null,
            ...(prev.hiddenInContext === true ? { hiddenInContext: true } : {}),
            ...(prev._clientEditUid ? { _clientEditUid: prev._clientEditUid } : {}),
            _fileManagerData: {
                ...fm,
                ...(prev._clientEditUid ? { _clientEditUid: prev._clientEditUid } : {}),
            },
        };
    }

    async function toggleAttachmentVisibilityInMessage(messageId, attachmentIndex, targetHidden = null, clientEditUid = null) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            return { success: false, error: '当前会话状态不可用' };
        }
        const message = currentChatHistory.find(m => m.id === messageId);
        if (!message || !Array.isArray(message.attachments)) {
            return { success: false, error: '未找到目标附件' };
        }
        const memIdx = resolveTargetAttachmentSlot(
            message.attachments,
            message.attachments[attachmentIndex] || (clientEditUid ? { _clientEditUid: clientEditUid } : null),
            attachmentIndex,
            clientEditUid
        );
        const targetAtt = message.attachments[memIdx];
        if (!targetAtt) {
            return { success: false, error: '未找到目标附件' };
        }
        const nextHidden = typeof targetHidden === 'boolean' ? targetHidden : targetAtt.hiddenInContext !== true;
        const resolvedUid = clientEditUid || getAttachmentIdentityKey(targetAtt);

        try {
            const updated = await mutateMessageAttachments(currentSelectedItem, currentTopicId, messageId, latest => {
                const list = Array.isArray(latest.attachments) ? [...latest.attachments] : [];
                const idx = resolveTargetAttachmentSlot(list, targetAtt, memIdx, resolvedUid);
                if (idx < 0) return latest;
                const current = list[idx];
                const nextAtt = { ...current };
                if (nextHidden) {
                    nextAtt.hiddenInContext = true;
                } else {
                    delete nextAtt.hiddenInContext;
                }
                list[idx] = nextAtt;
                return { ...latest, attachments: list };
            }, { skipUiRefresh: true });

            if (!updated) return { success: false, error: '会话已切换或消息不存在' };
            uiHelper?.showToastNotification?.(
                nextHidden ? '附件已从上下文隐藏（再次点击小眼睛可恢复）' : '附件已恢复注入上下文',
                'info'
            );
            return { success: true, hiddenInContext: nextHidden, message: updated };
        } catch (error) {
            console.error('[ChatManager] Failed to toggle attachment visibility:', error);
            uiHelper?.showToastNotification?.(`切换附件显隐失败: ${error.message}`, 'error');
            return { success: false, error: error.message };
        }
    }

    async function replaceAttachmentInMessage(messageId, matcherOrIndex, updatedFileData) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem || !updatedFileData) {
            return { success: false, error: '缺少替换附件所需会话信息' };
        }
        const matchesTarget = (att, idx) => {
            if (typeof matcherOrIndex === 'number') return idx === matcherOrIndex;
            if (!matcherOrIndex || typeof matcherOrIndex !== 'object') return false;
            if (matcherOrIndex.clientEditUid && (att._clientEditUid === matcherOrIndex.clientEditUid || att._fileManagerData?._clientEditUid === matcherOrIndex.clientEditUid)) return true;
            if (matcherOrIndex.targetKind === 'message' && Number.isInteger(matcherOrIndex.attachmentIndex)) {
                return idx === matcherOrIndex.attachmentIndex;
            }
            if (matcherOrIndex.attachmentId && (att.id === matcherOrIndex.attachmentId || att._fileManagerData?.id === matcherOrIndex.attachmentId)) return true;
            if (matcherOrIndex.src && (att.src === matcherOrIndex.src || att.internalPath === matcherOrIndex.src || att._fileManagerData?.internalPath === matcherOrIndex.src)) return true;
            if (Number.isInteger(matcherOrIndex.attachmentIndex) && idx === matcherOrIndex.attachmentIndex) return true;
            return false;
        };
        let targetMsgId = messageId;
        if (!targetMsgId && matcherOrIndex?.clientEditUid) {
            const matchedMsg = currentChatHistory.find(m => Array.isArray(m.attachments) && m.attachments.some(matchesTarget));
            if (matchedMsg) targetMsgId = matchedMsg.id;
        }
        if (!targetMsgId) return { success: false, error: '未定位到目标消息' };

        try {
            let replacedCount = 0;
            const updated = await mutateMessageAttachments(currentSelectedItem, currentTopicId, targetMsgId, latest => {
                const list = Array.isArray(latest.attachments) ? [...latest.attachments] : [];
                let changed = false;
                const nextList = list.map((att, idx) => {
                    if (!changed && matchesTarget(att, idx)) {
                        changed = true;
                        replacedCount += 1;
                        return buildNormalizedMessageAttachment(att, updatedFileData);
                    }
                    return att;
                });
                return changed ? { ...latest, attachments: nextList } : latest;
            });
            return { success: replacedCount > 0 && Boolean(updated), replacedCount, message: updated };
        } catch (error) {
            console.error('[ChatManager] Failed to replace attachment in message:', error);
            return { success: false, error: error.message };
        }
    }

    async function cascadeRebindHashInCurrentHistory(oldHash, updatedFileData) {
        if (!oldHash || !updatedFileData || !historyMutationAuthority?.mutate) {
            return { success: false, updatedMessages: 0, updatedAttachments: 0 };
        }
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentTopicId || !currentSelectedItem) {
            return { success: false, updatedMessages: 0, updatedAttachments: 0 };
        }
        const normalizedOldHash = String(oldHash).toLowerCase();
        const touchedMessageIds = new Set();
        let updatedAttachments = 0;
        const commit = await historyMutationAuthority.mutate({
            itemId: currentSelectedItem.id,
            itemType: currentSelectedItem.type,
            topicId: currentTopicId,
            category: 'message-attachments-cascade',
        }, latest => latest.map(message => {
            if (!Array.isArray(message?.attachments) || message.attachments.length === 0) return message;
            let msgChanged = false;
            const nextAttachments = message.attachments.map(att => {
                const isLive = att?.isLiveReference === true || att?._fileManagerData?.isLiveReference === true;
                if (isLive) return att;
                const attHash = String(att?.hash || att?._fileManagerData?.hash || '').toLowerCase();
                if (attHash !== normalizedOldHash) return att;
                msgChanged = true;
                updatedAttachments += 1;
                return buildNormalizedMessageAttachment(att, updatedFileData);
            });
            if (!msgChanged) return message;
            touchedMessageIds.add(message.id);
            return { ...message, attachments: nextAttachments };
        }));

        if (disposed || currentSelectedItemRef.get()?.id !== currentSelectedItem.id
            || currentSelectedItemRef.get()?.type !== currentSelectedItem.type
            || currentTopicIdRef.get() !== currentTopicId) {
            return { success: true, updatedMessages: touchedMessageIds.size, updatedAttachments };
        }

        if (touchedMessageIds.size > 0) {
            const byId = new Map(commit.history.map(m => [m.id, m]));
            currentChatHistoryRef.set(currentChatHistoryRef.get().map(msg => {
                if (!touchedMessageIds.has(msg.id)) return msg;
                const fresh = byId.get(msg.id);
                return fresh ? { ...msg, attachments: fresh.attachments, content: fresh.content } : msg;
            }));
            for (const msgId of touchedMessageIds) {
                const fresh = byId.get(msgId);
                if (fresh) await messageRenderer?.updateMessageUI?.(msgId, fresh);
            }
        }
        return { success: true, updatedMessages: touchedMessageIds.size, updatedAttachments };
    }

    async function reorderAttachmentsInMessage(messageId, { fromIndex = -1, toIndex = -1, orderedUids = [] } = {}) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem || !messageId) {
            return { success: false, error: '当前会话状态不可用' };
        }
        const message = currentChatHistory.find(m => m.id === messageId);
        if (!message || !Array.isArray(message.attachments) || message.attachments.length < 2) {
            return { success: false, error: '无可调序附件' };
        }

        message.attachments.forEach(att => ensureAttachmentClientEditUid(att));
        const memoryBefore = [...message.attachments];

        try {
            let didChange = false;
            const updated = await mutateMessageAttachments(currentSelectedItem, currentTopicId, messageId, latest => {
                const list = Array.isArray(latest.attachments) ? latest.attachments : [];
                const reconciled = seedAndReconcileMessageAttachments(
                    list,
                    memoryBefore,
                    { orderedUids, fromIndex, toIndex }
                );
                if (!reconciled.changed) return latest;
                didChange = true;
                return { ...latest, attachments: reconciled.attachments };
            }, { skipUiRefresh: true });

            if (!updated) {
                return { success: false, error: '会话已切换或消息不存在' };
            }

            if (didChange && sentDrafts.has(messageId)) {
                const draft = sentDrafts.get(messageId);
                if (Array.isArray(draft?.attachedFiles) && draft.attachedFiles.length >= 2) {
                    const effectiveUids = (Array.isArray(updated.attachments) ? updated.attachments : [])
                        .map(att => getAttachmentIdentityKey(att))
                        .filter(Boolean);
                    draft.attachedFiles = reconcileAttachmentsOrder(
                        draft.attachedFiles,
                        effectiveUids.length >= 2 ? effectiveUids : orderedUids,
                        { fromIndex, toIndex }
                    );
                }
            }

            return { success: true, changed: didChange, message: updated };
        } catch (error) {
            console.error('[ChatManager] Failed to reorder attachments in message:', error);
            return { success: false, error: error.message };
        }
    }

    async function removeAttachmentFromMessage(messageId, attachmentIndex, clientEditUid = null) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();

        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            console.error('[ChatManager] Cannot remove attachment: missing state.');
            return { success: false, error: '当前会话状态不可用' };
        }

        const lockState = isMessageAttachmentLocked(messageId);
        if (lockState.locked) {
            uiHelper?.showToastNotification?.(lockState.reason, 'warning');
            return { success: false, error: lockState.reason };
        }

        const messageIndex = currentChatHistory.findIndex(m => m.id === messageId);
        if (messageIndex === -1) {
            console.error('[ChatManager] Message not found in history:', messageId);
            return { success: false, error: '未找到目标消息' };
        }

        const message = currentChatHistory[messageIndex];
        if (!Array.isArray(message.attachments) || message.attachments.length === 0) {
            return { success: false, error: '无可移除附件' };
        }

        const memSlot = resolveTargetAttachmentSlot(
            message.attachments,
            message.attachments[attachmentIndex] || (clientEditUid ? { _clientEditUid: clientEditUid } : null),
            attachmentIndex,
            clientEditUid
        );
        const attachmentToRemove = message.attachments[memSlot];
        if (attachmentToRemove) {
            const fileName = attachmentToRemove.name;
            const resolvedUid = clientEditUid || getAttachmentIdentityKey(attachmentToRemove);
            try {
                await mutateMessageAttachments(currentSelectedItem, currentTopicId, messageId, latest => {
                    const updatedMessage = { ...latest, attachments: [...(latest.attachments || [])] };
                    const targetIndex = resolveTargetAttachmentSlot(
                        updatedMessage.attachments,
                        attachmentToRemove,
                        memSlot,
                        resolvedUid
                    );
                    if (targetIndex < 0) return latest;
                    updatedMessage.attachments.splice(targetIndex, 1);

                    const hasRemainingSameName = fileName
                        && updatedMessage.attachments.some(att => att?.name === fileName);
                    if (!hasRemainingSameName && typeof updatedMessage.content === 'string' && fileName) {
                        const escapedFileName = fileName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                        const genericRegex = new RegExp(`\\n*\\s*\\[附加文件: [^\\]]*${escapedFileName}[^\\]]*\\]`, 'g');
                        const imageRegex = new RegExp(`\\n*\\s*\\[附加图片: [^\\]]*${escapedFileName}[^\\]]*\\]`, 'g');
                        const fullBlockRegex = new RegExp(`\\n*\\s*\\[附加文件: [^\\]]*${escapedFileName}[^\\]]*\\][\\s\\S]*?\\[/附加文件结束: [^\\]]*${escapedFileName}[^\\]]*\\]`, 'g');

                        updatedMessage.content = updatedMessage.content
                            .replace(fullBlockRegex, '')
                            .replace(genericRegex, '')
                            .replace(imageRegex, '')
                            .trim();
                    }

                    return updatedMessage;
                });

                if (sentDrafts.has(messageId)) {
                    const draft = sentDrafts.get(messageId);
                    if (Array.isArray(draft?.attachedFiles) && draft.attachedFiles.length > 0) {
                        const draftIdx = resolveTargetAttachmentSlot(
                            draft.attachedFiles,
                            attachmentToRemove,
                            memSlot,
                            resolvedUid
                        );
                        if (draftIdx >= 0) {
                            draft.attachedFiles = draft.attachedFiles.filter((_, i) => i !== draftIdx);
                        }
                    }
                }

                if (uiHelper && uiHelper.showToastNotification) {
                    uiHelper.showToastNotification('附件已移除', 'success');
                }
                return { success: true };
            } catch (error) {
                console.error('[ChatManager] Failed to remove attachment:', error);
                return { success: false, error: error.message };
            }
        }
        return { success: false, error: '未找到目标附件' };
    }

    async function processFilesData(files) {
        if (!files || files.length === 0) return [];

        console.log(`[ChatManager] Processing ${files.length} files...`);
        const filesToProcess = [];

        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            filesToProcess.push(new Promise((resolve) => {
                const reader = new FileReader();
                reader.onload = (e) => {
                    const arrayBuffer = e.target.result;
                    if (!arrayBuffer) {
                        console.warn(`[ChatManager] FileReader received null ArrayBuffer for ${file.name}`);
                        resolve({ name: file.name, error: '无法读取文件内容' });
                        return;
                    }

                    const fileBuffer = new Uint8Array(arrayBuffer);
                    resolve({
                        name: file.name,
                        type: file.type || 'application/octet-stream',
                        data: fileBuffer,
                        size: file.size,
                        path: file.path,
                    });
                };
                reader.onerror = (err) => {
                    console.error(`[ChatManager] FileReader error for ${file.name}:`, err);
                    resolve({ name: file.name, error: `无法读取文件: ${err.message}` });
                };
                reader.readAsArrayBuffer(file);
            }));
        }

        return await Promise.all(filesToProcess);
    }

    async function insertAttachmentsToMessage(messageId, incomingAttachments, {
        insertIndex = null,
        preserveUid = false,
        preserveHidden = false,
        toastMessage = null,
        allowAnyRole = false,
    } = {}) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            return { success: false, error: '当前会话状态不可用' };
        }
        const lockState = isMessageAttachmentLocked(messageId);
        if (lockState.locked) {
            uiHelper?.showToastNotification?.(lockState.reason, 'warning');
            return { success: false, error: lockState.reason };
        }
        const targetMsg = currentChatHistory.find(m => m?.id === messageId);
        if (!targetMsg) {
            return { success: false, error: '未找到目标消息' };
        }
        if (!allowAnyRole && targetMsg.role !== 'user') {
            return { success: false, error: '仅用户消息支持添加附件' };
        }

        const normalizedList = (Array.isArray(incomingAttachments) ? incomingAttachments : [incomingAttachments])
            .map(item => toMessageAttachment(item, { preserveUid, preserveHidden }))
            .filter(Boolean);
        if (normalizedList.length === 0) {
            return { success: false, error: '没有可添加的有效附件' };
        }

        try {
            const updated = await mutateMessageAttachments(currentSelectedItem, currentTopicId, messageId, (message) => {
                const existing = Array.isArray(message.attachments) ? [...message.attachments] : [];
                const clamped = Number.isInteger(insertIndex)
                    ? Math.max(0, Math.min(existing.length, insertIndex))
                    : existing.length;
                existing.splice(clamped, 0, ...normalizedList);
                return { ...message, attachments: existing };
            });
            if (!updated) {
                return { success: false, error: '会话已切换或消息不存在' };
            }
            syncSentDraftForMessage(messageId, updated.attachments);
            notifyIfBeforeCompactionCheckpoint(currentChatHistoryRef.get(), messageId);
            if (toastMessage !== false) {
                const msgText = typeof toastMessage === 'string'
                    ? toastMessage
                    : `成功添加 ${normalizedList.length} 个附件`;
                uiHelper?.showToastNotification?.(msgText, 'success');
            }
            return { success: true, addedCount: normalizedList.length, message: updated };
        } catch (error) {
            console.error('[ChatManager] Failed to insert attachments into message:', error);
            uiHelper?.showToastNotification?.(`附件添加出错: ${error.message}`, 'error');
            return { success: false, error: error.message };
        }
    }

    async function transferAttachmentBetweenMessages({
        sourceMessageId,
        targetMessageId,
        sourceIndex = -1,
        sourceUid = null,
        attachment,
        insertIndex = null,
        mode = 'move',
    } = {}) {
        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            return { success: false, error: '当前会话状态不可用' };
        }
        if (!sourceMessageId || !targetMessageId || sourceMessageId === targetMessageId || !attachment) {
            return { success: false, error: '跨楼层转移参数无效' };
        }
        const targetLock = isMessageAttachmentLocked(targetMessageId);
        if (targetLock.locked) {
            uiHelper?.showToastNotification?.(targetLock.reason, 'warning');
            return { success: false, error: targetLock.reason };
        }
        if (mode === 'move') {
            const sourceLock = isMessageAttachmentLocked(sourceMessageId);
            if (sourceLock.locked) {
                uiHelper?.showToastNotification?.(sourceLock.reason, 'warning');
                return { success: false, error: sourceLock.reason };
            }
        }


        inFlightAttachmentMutationsByMessage.set(sourceMessageId, (inFlightAttachmentMutationsByMessage.get(sourceMessageId) || 0) + 1);
        inFlightAttachmentMutationsByMessage.set(targetMessageId, (inFlightAttachmentMutationsByMessage.get(targetMessageId) || 0) + 1);
        try {
            let targetChanged = false;
            const commit = await runHistoryMutationWithConflictRetry({
                itemId: currentSelectedItem.id,
                itemType: currentSelectedItem.type,
                topicId: currentTopicId,
                category: 'message-attachments-transfer',
            }, (latest) => {
                const next = transferMessageAttachment(latest, {
                    sourceMessageId, targetMessageId, sourceIndex, sourceUid, attachment, insertIndex,
                    mode,
                });
                targetChanged = next !== latest;
                return next;
            });

            if (disposed || currentSelectedItemRef.get()?.id !== currentSelectedItem.id
                || currentSelectedItemRef.get()?.type !== currentSelectedItem.type
                || currentTopicIdRef.get() !== currentTopicId) {
                return { success: false, error: '会话已切换' };
            }
            if (!targetChanged) {
                return { success: false, error: '目标或源附件不存在，未执行变更' };
            }

            const updatedSource = commit.history.find(m => m?.id === sourceMessageId) || null;
            const updatedTarget = commit.history.find(m => m?.id === targetMessageId) || null;
            currentChatHistoryRef.set(currentChatHistoryRef.get().map((m) => {
                if (updatedSource && m?.id === sourceMessageId) {
                    return { ...m, attachments: updatedSource.attachments, content: updatedSource.content };
                }
                if (updatedTarget && m?.id === targetMessageId) {
                    return { ...m, attachments: updatedTarget.attachments, content: updatedTarget.content };
                }
                return m;
            }));

            if (updatedSource && mode === 'move') {
                const srcEl = elements?.chatMessagesDiv?.querySelector?.(`.message-item[data-message-id="${sourceMessageId}"]`);
                if (srcEl) srcEl._vcpMessageModel = updatedSource;
                syncSentDraftForMessage(sourceMessageId, updatedSource.attachments);
                await messageRenderer?.updateMessageUI?.(sourceMessageId, updatedSource);
            }
            if (updatedTarget) {
                const dstEl = elements?.chatMessagesDiv?.querySelector?.(`.message-item[data-message-id="${targetMessageId}"]`);
                if (dstEl) dstEl._vcpMessageModel = updatedTarget;
                syncSentDraftForMessage(targetMessageId, updatedTarget.attachments);
                await messageRenderer?.updateMessageUI?.(targetMessageId, updatedTarget);
            }
            notifyIfBeforeCompactionCheckpoint(currentChatHistoryRef.get(), targetMessageId);
            return { success: true, mode, sourceMessage: updatedSource, targetMessage: updatedTarget };
        } catch (error) {
            console.error('[ChatManager] Failed to transfer attachment between messages:', error);
            uiHelper?.showToastNotification?.(`转移附件失败: ${error.message}`, 'error');
            return { success: false, error: error.message };
        } finally {
            for (const id of [sourceMessageId, targetMessageId]) {
                const rem = (inFlightAttachmentMutationsByMessage.get(id) || 1) - 1;
                if (rem <= 0) inFlightAttachmentMutationsByMessage.delete(id);
                else inFlightAttachmentMutationsByMessage.set(id, rem);
            }
        }
    }

    async function addAttachmentsToMessage(messageId, droppedFilesData) {
        console.log(`[ChatManager] addAttachmentsToMessage triggered for messageId: ${messageId}`, droppedFilesData);

        const currentChatHistory = currentChatHistoryRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();

        if (!currentChatHistory || !currentTopicId || !currentSelectedItem) {
            console.error('[ChatManager] Context missing:', {
                hasHistory: !!currentChatHistory,
                currentTopicId,
                selectedItem: currentSelectedItem?.id,
            });
            return;
        }

        const lockState = isMessageAttachmentLocked(messageId);
        if (lockState.locked) {
            uiHelper?.showToastNotification?.(lockState.reason, 'warning');
            return;
        }

        const messageIndex = currentChatHistory.findIndex(m => m.id === messageId);
        if (messageIndex === -1) {
            console.error(`[ChatManager] Message with ID ${messageId} not found in current history.`);
            return;
        }

        try {
            const results = await electronAPI.handleFileDrop(currentSelectedItem.id, currentTopicId, droppedFilesData);

            const successfulAttachments = (Array.isArray(results) ? results : [])
                .filter(r => r?.success && r.attachment)
                .map(r => toMessageAttachment({
                    ...r.attachment,
                    name: r.name || r.attachment.name,
                }, { preserveUid: false }))
                .filter(Boolean);

            if (successfulAttachments.length === 0) {
                if (uiHelper && uiHelper.showToastNotification) {
                    uiHelper.showToastNotification('附件添加失败：无法处理文件', 'error');
                }
                return;
            }

            await insertAttachmentsToMessage(messageId, successfulAttachments, {
                preserveUid: true,
                allowAnyRole: true,
            });
        } catch (error) {
            console.error('[ChatManager] Failed to add attachments:', error);
            if (uiHelper && uiHelper.showToastNotification) {
                uiHelper.showToastNotification(`附件添加出错: ${error.message}`, 'error');
            }
        }
    }

    async function displayTopicTimestampBubble(itemId, itemType, topicId) {
        const { chatMessagesDiv } = elements;
        const chatMessagesContainer = document.querySelector('.chat-messages-container');

        if (!chatMessagesDiv || !chatMessagesContainer) {
            console.warn('[displayTopicTimestampBubble] Missing chatMessagesDiv or chatMessagesContainer.');
            const existingBubble = document.getElementById('topicTimestampBubble');
            if (existingBubble) existingBubble.style.display = 'none';
            return;
        }

        let timestampBubble = document.getElementById('topicTimestampBubble');
        if (!timestampBubble) {
            timestampBubble = document.createElement('div');
            timestampBubble.id = 'topicTimestampBubble';
            timestampBubble.className = 'topic-timestamp-bubble';
            if (chatMessagesDiv.firstChild) {
                chatMessagesDiv.insertBefore(timestampBubble, chatMessagesDiv.firstChild);
            } else {
                chatMessagesDiv.appendChild(timestampBubble);
            }
        } else {
            if (chatMessagesDiv.firstChild !== timestampBubble) {
                chatMessagesDiv.insertBefore(timestampBubble, chatMessagesDiv.firstChild);
            }
        }

        if (!itemId || !topicId) {
            timestampBubble.style.display = 'none';
            return;
        }

        try {
            const currentSelectedItem = currentSelectedItemRef?.get?.();
            let itemConfigFull = (currentSelectedItem?.id === itemId && currentSelectedItem?.type === itemType)
                ? (currentSelectedItem.config || currentSelectedItem)
                : null;
            let currentTopicObj = itemConfigFull?.topics?.find?.(t => t.id === topicId);

            if (!currentTopicObj?.createdAt) {
                if (itemType === 'agent') {
                    itemConfigFull = await electronAPI.getAgentConfig(itemId);
                } else if (itemType === 'group') {
                    itemConfigFull = await electronAPI.getAgentGroupConfig(itemId);
                }
                currentTopicObj = itemConfigFull && !itemConfigFull.error && itemConfigFull.topics
                    ? itemConfigFull.topics.find(t => t.id === topicId)
                    : null;
            }

            if (itemConfigFull && !itemConfigFull.error && itemConfigFull.topics) {
                if (currentTopicObj && currentTopicObj.createdAt) {
                    const date = new Date(currentTopicObj.createdAt);
                    const formattedDate = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
                    timestampBubble.textContent = `话题创建于 ${formattedDate}`;
                    timestampBubble.style.display = 'block';
                } else {
                    console.warn(`[displayTopicTimestampBubble] Topic ${topicId} not found or has no createdAt for ${itemType} ${itemId}.`);
                    timestampBubble.style.display = 'none';
                }
            } else {
                console.error('[displayTopicTimestampBubble] Could not load config or topics for', itemType, itemId, 'Error:', itemConfigFull?.error);
                timestampBubble.style.display = 'none';
            }
        } catch (error) {
            console.error('[displayTopicTimestampBubble] Error fetching topic creation time for', itemType, itemId, 'topic', topicId, ':', error);
            timestampBubble.style.display = 'none';
        }
    }

    // 新话题还没建好或附件还在处理时按发送：等好了再发这一条，期间再按不会多发。
    const heldSends = new Set();
    function getSendHold() {
        if (pendingTopicCreation?.isCurrent()) return pendingTopicCreation;
        const scope = { itemId: currentSelectedItemRef.get()?.id, itemType: currentSelectedItemRef.get()?.type, topicId: currentTopicIdRef.get() };
        return scope.topicId && attachedFilesRef?.processingIn?.(scope)?.length ? scope : null;
    }
    async function waitForSendHold(hold) {
        const key = hold === pendingTopicCreation ? 'creating' : JSON.stringify(hold);
        if (heldSends.has(key)) return false;
        heldSends.add(key);
        try {
            if (key === 'creating') return await hold.opened;
            const text = elements.messageInput.value;
            const refuse = reason => {
                uiHelper.showToastNotification(`${reason}，消息未发送，草稿已保留`, 'warning');
                return false;
            };
            let processing;
            while ((processing = attachedFilesRef.processingIn(hold)).length) {
                const results = await Promise.all(processing);
                if (disposed) return false;
                if (results.includes(false)) return refuse('有附件处理失败');
            }
            if (!isScopeVisible(hold)) return refuse('附件处理期间切换了话题');
            if (elements.messageInput.value !== text) return refuse('附件处理期间草稿有改动');
            return true;
        } finally {
            heldSends.delete(key);
        }
    }

    async function handleSendMessage(request = null) {
        // 快捷消息不带输入框里的草稿和附件，不用等
        const hold = request ? null : getSendHold();
        if (hold && !await waitForSendHold(hold)) return;
        // 兼容渲染 Surface 的文本发送能力。AI 消息快捷按钮等调用方只提交
        // 一段独立文本；将其规范化为请求对象，避免错误回退到主输入框草稿，
        // 同时禁止把输入框中尚未发送的附件混入快捷消息。
        if (typeof request === 'string') {
            request = {
                content: request,
                attachments: [],
                propagateError: true,
            };
        }

        const { messageInput } = elements;
        const rawInputSnapshot = typeof request?.content === 'string' ? request.content : messageInput.value;
        let content = rawInputSnapshot; // Use let as it might be modified
        const attachedFiles = Array.isArray(request?.attachments) ? request.attachments : attachedFilesRef.get();
        const currentSelectedItem = currentSelectedItemRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const globalSettings = globalSettingsRef.get();
        const sendContext = {
            agentId: currentSelectedItem.id,
            itemType: currentSelectedItem.type || 'agent',
            agentName: currentSelectedItem.name || currentSelectedItem.id,
            topicId: currentTopicId,
            isGroupMessage: currentSelectedItem.type === 'group',
            avatarUrl: currentSelectedItem.avatarUrl,
            avatarColor: (currentSelectedItem.config || currentSelectedItem)?.avatarCalculatedColor
        };
        const isSendContextCurrent = () => {
            const activeItem = currentSelectedItemRef.get();
            return activeItem?.id === sendContext.agentId
                && activeItem?.type === sendContext.itemType
                && currentTopicIdRef.get() === sendContext.topicId;
        };

        if (!content && attachedFiles.length === 0) return;
        if (!currentSelectedItem.id || !currentTopicId) {
            const error = new Error('请先选择一个项目和话题。');
            uiHelper.showToastNotification(error.message, 'error');
            if (request?.propagateError) throw error;
            return;
        }
        if (!globalSettings.vcpServerUrl) {
            const error = new Error('请先在全局设置中配置 VCP 服务器 URL。');
            uiHelper.showToastNotification(error.message, 'error');
            uiHelper.openModal('globalSettingsModal');
            if (request?.propagateError) throw error;
            return;
        }
        const refusal = sendGate?.();
        if (refusal) {
            // 不出气泡、不动输入框：核心恢复后原样再发即可。
            const error = new Error(`${refusal}，消息未发送，草稿已保留`);
            uiHelper.showToastNotification(error.message, 'warning');
            if (request?.propagateError) throw error;
            return;
        }

        setNextUiEmptyStateActive(false);

        if (currentSelectedItem.type === 'group') {
            // 刚编辑的内容先存完再发，主进程读到的才是新内容
            if (await historyMutationAuthority?.settled?.({ itemId: currentSelectedItem.id, itemType: 'group', topicId: currentTopicId }) === false) {
                uiHelper.showToastNotification('刚才的编辑没有保存成功，消息未发送', 'error');
                return;
            }
            let groupResult;
            if (groupRenderer && typeof groupRenderer.handleSendGroupMessage === 'function') {
                groupResult = await groupRenderer.handleSendGroupMessage(
                    currentSelectedItem.id,
                    currentTopicId,
                    { text: content, attachments: attachedFiles.map(af => ({ type: af.file.type, src: af.localPath, name: af.originalName, size: af.file.size })) },
                    globalSettings.userName || '用户'
                );
            } else {
                uiHelper.showToastNotification("群聊功能模块未加载，无法发送消息。", 'error');
                return;
            }
            if (!request && groupResult?.success !== false && isSendContextCurrent()) {
                const clearedByGroupRenderer = messageInput.value === '' && attachedFilesRef.get().length === 0;
                const untouchedLegacyDraft = groupResult === undefined
                    && messageInput.value === rawInputSnapshot
                    && attachedFilesRef.get() === attachedFiles;
                if (clearedByGroupRenderer || untouchedLegacyDraft) {
                    if (untouchedLegacyDraft) {
                        attachedFilesRef.set([]);
                        if (mainRendererFunctions.updateAttachmentPreview) mainRendererFunctions.updateAttachmentPreview();
                    }
                    resetComposerInputValue(messageInput);
                }
            }
            // messageInput.focus();
            return groupResult;
        }

        // --- Standard Agent Message Sending ---
        const sendSignature = `${sendContext.agentId}:${sendContext.topicId}`;
        if (isContextCompacting({ itemId: sendContext.agentId, itemType: sendContext.itemType, topicId: sendContext.topicId })) {
            uiHelper.showToastNotification('上下文正在压缩，请等待完成后再发送', 'warning');
            return;
        }
        // 上一条还在提交时又发一条：不拒绝，排在它后面提交，先后顺序不变。
        const priorSend = pendingSendChains.get(sendSignature);
        let releaseSend;
        const ownSend = new Promise(resolve => { releaseSend = resolve; });
        pendingSendChains.set(sendSignature, ownSend);
        pendingSendContexts.add(sendSignature);
        try {
        notifySendStateChanged();
        let effectiveAttachedFiles = attachedFiles;
        // 仅当由主输入框真实草稿发起（!request）时才展开 @{...} 路径引用，免疫渲染气泡 data-send 快捷回复注入
        if (!request && content && content.includes('@{') && globalThis.VCPSourceLinkHelper?.expandDraftBraceMentions) {
            const expanded = await globalThis.VCPSourceLinkHelper.expandDraftBraceMentions({
                draftText: content,
                chatAPI: electronAPI,
                agentId: sendContext.agentId,
                topicId: sendContext.topicId,
                itemType: 'agent',
                doc: typeof document !== 'undefined' ? document : null,
                toast: (msg, ty) => uiHelper?.showToastNotification?.(msg, ty),
            });
            if (!isSendContextCurrent() || expanded.aborted) return;
            content = expanded.cleanedText;
            if (expanded.composerAttachments?.length > 0) {
                effectiveAttachedFiles = [...attachedFiles, ...expanded.composerAttachments];
            }
            if (!content && effectiveAttachedFiles.length === 0) {
                uiHelper?.showToastNotification?.('已跳过超限文件，当前没有可发送的内容', 'info');
                return;
            }
        }

        const userMessage = createOutgoingUserMessage({
            content, files: effectiveAttachedFiles, userName: globalSettings.userName,
        });

        const sendScope = { itemId: sendContext.agentId, itemType: sendContext.itemType, topicId: sendContext.topicId };
        const coreTopic = { ownerType: 'agent', ownerId: sendContext.agentId, topicId: sendContext.topicId };
        // 上次提交没等到答复、草稿留在了输入框：原样重发时沿用那次的消息标识与回执，核心已经收下的不会多出一条。
        const earlier = unconfirmedSubmits().take(coreTopic, userMessage);
        if (earlier) userMessage.id = earlier.id;
        const historyBeforeSend = currentChatHistoryRef.get();
        const directAgents = !request && content.includes('@') ? (itemListManager?.getLoadedItems?.() ?? []) : [];
        const directSpeakers = directAgents.length ? resolveDirectGuestMentionSpeakers(content, currentSelectedItem, directAgents) : undefined;
        // 主输入框发送且话题空闲时先出气泡、清空输入框；回复进行中的仍走暂挂队列。
        let sentOptimistically = false;
        let local = null;
        const withdrawOptimisticSend = () => {
            preview?.submitted(local, null);
            if (!retractOptimisticSend(userMessage.id) && !local?.receipt) return false;
            if (local) preview.restore([userMessage], sendScope);
            else restoreSentDrafts([userMessage], sendScope);
            return true;
        };
        if (!request && messageRenderer && typeof electronAPI.chatCoreCommand === 'function'
            && isSendContextCurrent() && messageInput.value === rawInputSnapshot && attachedFilesRef.get() === attachedFiles
            && !historyBeforeSend.some(message => message.id === userMessage.id)) {
            const busy = priorSend || preview?.busy() || historyBeforeSend.some(message => message.isThinking || optimisticSends.has(message.id))
                || streamProjection?.snapshotConversation?.(sendScope)?.length;
            if (busy && preview) local = preview.enqueue(sendScope, userMessage);
            if (!busy || local) {
                sentOptimistically = true;
                rememberSentDraft(userMessage.id, { content: rawInputSnapshot, attachedFiles: [...attachedFiles] });
                attachedFilesRef.set([]);
                mainRendererFunctions.updateAttachmentPreview?.();
                resetComposerInputValue(messageInput);
            }
            if (!busy) {
                optimisticSends.set(userMessage.id, sendScope);
                currentChatHistoryRef.set([...historyBeforeSend, userMessage]);
                Promise.resolve(messageRenderer.renderMessage(userMessage)).then(item => {
                    // 渲染完成前已撤回或已切走话题
                    if (!isSendContextCurrent() || !currentChatHistoryRef.get().some(message => message.id === userMessage.id)) item?.remove?.();
                }).catch(error => console.error('[ChatManager] Failed to render outgoing message:', error));
                const first = directSpeakers?.[0];
                const guest = first && first !== currentSelectedItem.id
                    ? directAgents.find(a => a?.type === 'agent' && a.id === first) : null;
                local = preview?.begin(userMessage, guest ? { ...describeGuestAgent(guest), agentId: first } : null);
            }
        }
        // 只串行提交，后一次点击的排队行不等前一次回执。
        if (priorSend) await priorSend;
        // 刚编辑的内容先存完再发，请求里不会带旧内容
        let editsSaved;
        try {
            if (!request) editsSaved = await historyMutationAuthority?.settled?.(sendScope);
        } catch {
            editsSaved = false;
        }
        if (editsSaved === false) {
            withdrawOptimisticSend();
            uiHelper.showToastNotification('刚才的编辑没有保存成功，消息未发送，草稿已保留', 'error');
            return;
        }
        const clearTopicUnreadOnUserSend = async (targetAgentId, targetTopicId) => {
            if (!targetAgentId || !targetTopicId || String(targetTopicId).startsWith('sidechat_')) return;
            let clearedOnDisk = false;
            if (typeof electronAPI?.setTopicUnread === 'function') {
                try {
                    const readResult = await electronAPI.setTopicUnread(targetAgentId, targetTopicId, false);
                    if (readResult?.success) {
                        clearedOnDisk = true;
                    } else {
                        console.warn('[ChatManager] Failed to mark topic as read:', readResult?.error);
                    }
                } catch (error) {
                    console.warn('[ChatManager] Failed to clear persistent topic unread state:', error);
                }
            }
            if (clearedOnDisk) {
                const manager = topicListManager || window.topicListManager;
                manager?.markTopicReadInMemory?.(targetAgentId, 'agent', targetTopicId);
                replaceSelectedAgentTopicUnread(currentSelectedItemRef, targetAgentId, targetTopicId, false);
            }
            if (itemListManager && typeof itemListManager.refreshUnreadCounts === 'function') {
                itemListManager.refreshUnreadCounts();
            } else if (itemListManager) {
                itemListManager.loadItems();
            }
        };

        try {
            // 交给聊天核心：入场、排队、请求与保存都由它负责，这里只等它确认收下。
            const host = isSendContextCurrent() ? currentSelectedItemRef.get() : currentSelectedItem;
            const rawAllowed = findAgentTopic(host, sendContext.topicId)?.allowedGuests;
            const existingAllowed = Array.isArray(rawAllowed) ? rawAllowed : [];
            const speakers = !request ? directSpeakers : (existingAllowed.length && content.includes('@')
                ? resolveGuestMentionSpeakers(content, host, existingAllowed, itemListManager?.getLoadedItems?.() ?? [])
                : undefined);
            // 仅真实用户输入（!request）允许直通扩展当前话题 allowedGuests，阻断气泡快捷回复等注入路径。
            if (!request && speakers?.length && host?.id) {
                const existingSet = new Set(existingAllowed);
                const newGuestIds = speakers.filter(id => id !== host.id && !existingSet.has(id));
                if (newGuestIds.length > 0) {
                    if (typeof electronAPI?.updateAgentTopicGuests !== 'function') {
                        throw new Error('未能更新访客准入名单：接口不可用');
                    }
                    const mergedGuests = [...new Set([...existingAllowed, ...newGuestIds])].filter(id => id !== host.id);
                    const updated = await electronAPI.updateAgentTopicGuests(host.id, sendContext.topicId, mergedGuests);
                    if (!updated?.success || !Array.isArray(updated.allowedGuests)) {
                        throw new Error(updated?.error || '未能更新访客准入名单');
                    }
                    replaceSelectedAgentTopicGuests(host.id, sendContext.topicId, updated.allowedGuests, host);
                }
            }
            const accepted = await electronAPI.chatCoreCommand('submit', {
                topic: coreTopic,
                message: userMessage,
                trigger: 'reply',
                ...(speakers ? { speakers } : {}),
                ...(earlier ? { receipt: earlier.receipt } : {}),
            });
            unconfirmedSubmits().note(coreTopic, userMessage, accepted);
            if (!accepted?.success) {
                throw new Error(accepted?.error || accepted?.code || '消息暂挂失败');
            }
            preview?.submitted(local, accepted);
            if (accepted.messageId && accepted.messageId !== userMessage.id) {
                retractOptimisticSend(userMessage.id);
                sentDrafts.delete(userMessage.id);
                sentDrafts.delete(accepted.messageId);
            } else if (!request && !sentOptimistically) rememberSentDraft(userMessage.id, { content: rawInputSnapshot, attachedFiles: [...attachedFiles] });
            if (!request && !sentOptimistically && isSendContextCurrent() && messageInput.value === rawInputSnapshot
                && attachedFilesRef.get() === attachedFiles) {
                attachedFilesRef.set([]);
                mainRendererFunctions.updateAttachmentPreview?.();
                resetComposerInputValue(messageInput);
            }
            void clearTopicUnreadOnUserSend(sendContext.agentId, sendContext.topicId);
            notifySendStateChanged();
            return accepted;
        } catch (error) {
            if (withdrawOptimisticSend() || isSendContextCurrent()) {
                uiHelper.showToastNotification(`发送失败，草稿已保留：${error.message}`, 'error');
            }
            if (request?.propagateError) throw error;
            return;
        }
        } finally {
            // 展开引用中途退出也不能让后面的提交越过前一条。
            releaseSend(priorSend);
            if (pendingSendChains.get(sendSignature) === ownSend) {
                pendingSendChains.delete(sendSignature);
                pendingSendContexts.delete(sendSignature);
            }
            notifySendStateChanged();
            await flushDeferredHistorySync(sendContext.agentId, sendContext.itemType, sendContext.topicId);
        }
    }

    async function createNewTopicForItem(itemId, itemType) {
        if (!itemId) {
            uiHelper.showToastNotification("请先选择一个项目。", 'error');
            return;
        }

        if (itemType === 'agent' && window.flowlockManager?.isAgentLocked?.(itemId)) {
            uiHelper.showToastNotification('该 Agent 正在心流锁中，无法新建或切换话题。', 'warning');
            return;
        }

        if (pendingTopicCreation?.isCurrent()) return; // 上一个还没建好，连点只算一次
        const currentSelectedItem = currentSelectedItemRef.get();
        const previousTopicId = currentTopicIdRef.get();
        const creationToken = ++topicCreationGeneration;
        const creationItemGeneration = itemSelectionGeneration;
        let creationTopicGeneration = topicSelectionGeneration;
        const isCreationCurrent = () => {
            const activeItem = currentSelectedItemRef.get();
            return !disposed && creationToken === topicCreationGeneration
                && creationItemGeneration === itemSelectionGeneration
                && creationTopicGeneration === topicSelectionGeneration
                && activeItem?.id === itemId
                && activeItem?.type === itemType;
        };
        const itemName = currentSelectedItem.name || (itemType === 'group' ? "当前群组" : "当前助手");
        const newTopicName = `新话题 ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`;

        // 点下先清成空白页，这时没有当前话题，发送会等到新话题建好（见 getSendHold）。
        const creation = { isCurrent: isCreationCurrent };
        creation.opened = new Promise(resolve => { creation.finish = resolve; });
        pendingTopicCreation = creation;
        const finishCreation = opened => {
            creation.finish(opened);
            if (pendingTopicCreation === creation) pendingTopicCreation = null;
        };
        // 切换话题会换上那个话题的草稿，空白页上已经打的字接在后面，不丢。
        const keepTypedText = change => {
            const { messageInput } = elements;
            const typed = messageInput.value;
            const result = change();
            if (typed && messageInput.value !== typed) {
                messageInput.value = messageInput.value ? `${messageInput.value}\n\n${typed}` : typed;
                messageInput.dispatchEvent(new Event('input', { bubbles: true }));
            }
            return result;
        };
        creationTopicGeneration = ++topicSelectionGeneration;
        ++activeHistoryLoadToken;
        currentTopicIdRef.set(null);
        currentChatHistoryRef.set([]);
        notifySelectionIntent();
        notifySendStateChanged();
        if (messageRenderer) {
            rememberReadingPosition();
            messageRenderer.clearChat();
        }
        setNextUiEmptyStateActive(true, 'empty-topic');
        document.querySelectorAll('#topicList .topic-item.active').forEach(row => {
            row.classList.remove('active', 'active-topic-glowing');
        });

        try {
            let result;
            if (itemType === 'agent') {
                result = await electronAPI.createNewTopicForAgent(itemId, newTopicName);
            } else if (itemType === 'group') {
                result = await electronAPI.createNewTopicForGroup(itemId, newTopicName);
            }

            if (result && result.success && result.topicId) {
                // Topic creation is durable for its source item even if the
                // user navigates away, but a late completion must not seize
                // the newly selected conversation's UI.
                if (!isCreationCurrent()) return;
                creationTopicGeneration = ++topicSelectionGeneration;
                ++activeHistoryLoadToken;
                currentTopicIdRef.set(result.topicId);
                currentChatHistoryRef.set([]);
                keepTypedText(notifySelectionIntent);
                finishCreation(true);
                await _saveLastOpenState();
                if (!isCreationCurrent()) return;
                notifySelectionCommitted();
                notifySendStateChanged();
                localStorage.setItem(`lastActiveTopic_${itemId}_${itemType}`, result.topicId);


                // Keep the list projection authoritative even when the topics
                // tab is currently hidden. Otherwise currentTopicId changes
                // while the old row remains highlighted until a later visit.
                if (topicListManager) await topicListManager.loadTopicList();

                await displayTopicTimestampBubble(itemId, itemType, result.topicId);
                // elements.messageInput.focus();
            } else {
                throw new Error(result?.error || '未知错误');
            }
        } catch (error) {
            console.error(`创建新话题时出错:`, error);
            uiHelper.showToastNotification(`创建新话题失败: ${error.message}`, 'error');
            // 还停在空白页上就回到原来的话题；已经打开新话题之后的错误只提示。
            if (isCreationCurrent() && !currentTopicIdRef.get()) {
                finishCreation(false);
                await keepTypedText(() => (previousTopicId
                    ? selectTopic(previousTopicId)
                    : loadChatHistory(itemId, itemType, null)));
                await topicListManager?.loadTopicList?.();
            }
        } finally {
            finishCreation(false);
        }
    }


    async function handleCreateBranch(selectedMessage) {
        const currentSelectedItem = currentSelectedItemRef.get();
        const currentTopicId = currentTopicIdRef.get();
        const selectionGeneration = itemSelectionGeneration;
        const topicGeneration = topicSelectionGeneration;
        const creationGeneration = ++topicCreationGeneration;
        const isBranchCurrent = () => !disposed
            && selectionGeneration === itemSelectionGeneration
            && topicGeneration === topicSelectionGeneration
            && creationGeneration === topicCreationGeneration;

        if (currentSelectedItem?.type === 'agent' && window.flowlockManager?.isAgentLocked?.(currentSelectedItem.id)) {
            uiHelper.showToastNotification('该 Agent 正在心流锁中，无法创建并切换到分支话题。', 'warning');
            return;
        }
        const currentChatHistory = currentChatHistoryRef.get();
        const itemType = currentSelectedItem?.type;

        if ((itemType !== 'agent' && itemType !== 'group') || !currentSelectedItem.id || !currentTopicId || !selectedMessage) {
            uiHelper.showToastNotification("无法创建分支：当前非 Agent/群组聊天或缺少必要信息。", 'error');
            return;
        }

        const messageId = selectedMessage.id;
        const messageIndex = currentChatHistory.findIndex(msg => msg.id === messageId);

        if (messageIndex === -1) {
            uiHelper.showToastNotification("无法创建分支：在当前聊天记录中未找到选定消息。", 'error');
            return;
        }

        const historyForNewBranch = currentChatHistory.slice(0, messageIndex + 1);
        if (historyForNewBranch.length === 0) {
            uiHelper.showToastNotification("无法创建分支：没有可用于创建分支的消息。", 'error');
            return;
        }

        try {
            let itemConfig, originalTopic, createResult, saveResult;
            const itemId = currentSelectedItem.id;

            if (itemType === 'agent') {
                itemConfig = await electronAPI.getAgentConfig(itemId);
            } else { // group
                itemConfig = await electronAPI.getAgentGroupConfig(itemId);
            }

            if (!itemConfig || itemConfig.error) {
                uiHelper.showToastNotification(`创建分支失败：无法获取${itemType === 'agent' ? '助手' : '群组'}配置。${itemConfig?.error || ''}`, 'error');
                return;
            }

            originalTopic = itemConfig.topics.find(t => t.id === currentTopicId);
            const originalTopicName = normalizeTopicTitle(originalTopic ? originalTopic.name : "未命名话题");
            const newBranchTopicName = `${originalTopicName} (分支)`;

            if (itemType === 'agent') {
                createResult = await electronAPI.createNewTopicForAgent(itemId, newBranchTopicName, true);
            } else { // group
                createResult = await electronAPI.createNewTopicForGroup(itemId, newBranchTopicName, true);
            }

            if (!createResult || !createResult.success || !createResult.topicId) {
                uiHelper.showToastNotification(`创建分支话题失败: ${createResult ? createResult.error : '未知错误'}`, 'error');
                return;
            }

            const newTopicId = createResult.topicId;

            // 分支话题刚建好，历史是空的：以空历史为基线填入，其间若已有别的写入就拒绝，不会盖掉它
            saveResult = await saveHistory(itemId, itemType, newTopicId, historyForNewBranch, { expectedHistory: [] })
                .catch(error => ({ success: false, error: error?.message || String(error) }));

            if (!saveResult || !saveResult.success) {
                uiHelper.showToastNotification(`无法将历史记录保存到新的分支话题: ${saveResult ? saveResult.error : '未知错误'}`, 'error');
                // Clean up empty branch topic
                if (itemType === 'agent') {
                    await electronAPI.deleteTopic(itemId, newTopicId);
                } else { // group
                    await electronAPI.deleteGroupTopic(itemId, newTopicId);
                }
                return;
            }

            if (!isBranchCurrent()) return;
            await selectTopic(newTopicId);
            if (disposed || currentSelectedItemRef.get()?.id !== itemId
                || currentTopicIdRef.get() !== newTopicId) return;
            if (topicListManager) await topicListManager.loadTopicList();
            uiHelper.showToastNotification(`已成功创建分支话题 "${newBranchTopicName}" 并切换。`);

        } catch (error) {
            console.error("创建分支时发生错误:", error);
            uiHelper.showToastNotification(`创建分支时发生内部错误: ${error.message}`, 'error');
        }
    }

    async function handleForwardMessage(target, content, attachments) {
        const selectionGeneration = itemSelectionGeneration;
        const topicGeneration = topicSelectionGeneration;
        // 1. Find the target item's full config to select it
        let targetItemFullConfig;
        if (target.type === 'agent') {
            targetItemFullConfig = await electronAPI.getAgentConfig(target.id);
        } else {
            targetItemFullConfig = await electronAPI.getAgentGroupConfig(target.id);
        }

        if (!targetItemFullConfig || targetItemFullConfig.error) {
            uiHelper.showToastNotification(`转发失败: 无法获取目标配置。`, 'error');
            return;
        }

        if (disposed || selectionGeneration !== itemSelectionGeneration || topicGeneration !== topicSelectionGeneration) return;
        // 2. Select the item. This will automatically handle finding the last active topic or creating a new one.
        await selectItem(target.id, target.type, target.name, targetItemFullConfig.avatarUrl, targetItemFullConfig);

        const selected = currentSelectedItemRef.get();
        if (disposed || selected?.id !== target.id || selected?.type !== target.type || !currentTopicIdRef.get()) return;
        const uiAttachments = (attachments || [])
            .map(att => toComposerAttachment(att, { preserveUid: false }))
            .filter(Boolean);
        await handleSendMessage({ content, attachments: uiAttachments });
    }

    // --- Canvas Integration ---
    const CANVAS_PLACEHOLDER = '{{VCPChatCanvas}}';
    const CANVAS_PLACEHOLDER_CLUSTER_RE = /[ \t]*(?:\{\{VCPChatCanvas\}\}[ \t]*)+/g;

    function stripCanvasPlaceholder(rawValue) {
        if (typeof rawValue !== 'string' || !rawValue.includes(CANVAS_PLACEHOLDER)) return rawValue;
        return rawValue.replace(CANVAS_PLACEHOLDER_CLUSTER_RE, (match, offset, source) => {
            const end = offset + match.length;
            const atLineStart = offset === 0 || source[offset - 1] === '\n' || source[offset - 1] === '\r';
            const atLineEnd = end === source.length || source[end] === '\n' || source[end] === '\r';
            if (atLineStart || atLineEnd) return '';
            return match.length > CANVAS_PLACEHOLDER.length ? ' ' : '';
        });
    }

    function notifyMessageInputChanged(messageInput) {
        if (!messageInput) return;
        uiHelper.autoResizeTextarea(messageInput);
        const EventCtor = messageInput.ownerDocument?.defaultView?.Event
            || (typeof Event === 'function' ? Event : null);
        if (typeof EventCtor === 'function' && typeof messageInput.dispatchEvent === 'function') {
            messageInput.dispatchEvent(new EventCtor('input', { bubbles: true }));
        }
    }

    function resetComposerInputValue(targetInput = elements?.messageInput) {
        if (!targetInput) return;
        targetInput.value = shouldAutoFillCanvasPlaceholder ? CANVAS_PLACEHOLDER : '';
        notifyMessageInputChanged(targetInput);
    }

    function handleCanvasContentUpdate(data) {
        if (disposed) return;
        if (data?.autoFillPlaceholder === false) {
            if (shouldAutoFillCanvasPlaceholder) handleCanvasWindowClosed();
            return;
        }
        shouldAutoFillCanvasPlaceholder = true;
        const { messageInput } = elements;
        if (!messageInput) return;
        if (!messageInput.value.includes(CANVAS_PLACEHOLDER)) {
            // Add a space only when following non-whitespace text on the same line
            const prefix = messageInput.value.length > 0 && !/\s$/.test(messageInput.value) ? ' ' : '';
            messageInput.value += prefix + CANVAS_PLACEHOLDER;
            notifyMessageInputChanged(messageInput);
        }
    }

    function handleCanvasWindowClosed() {
        if (disposed) return;
        shouldAutoFillCanvasPlaceholder = false;
        const { messageInput } = elements;
        if (!messageInput) return;
        // Remove the placeholder while preserving user line breaks and intentional indentation
        if (messageInput.value.includes(CANVAS_PLACEHOLDER)) {
            messageInput.value = stripCanvasPlaceholder(messageInput.value);
            notifyMessageInputChanged(messageInput);
        }
    }


    async function syncHistoryFromFile(itemId, itemType, topicId, syncOptions = {}) {
        const syncGeneration = ++historySyncGeneration;
        const itemGeneration = itemSelectionGeneration;
        const topicGeneration = topicSelectionGeneration;
        const isSyncCurrent = () => {
            const selectedItem = currentSelectedItemRef.get();
            return !disposed
                && Boolean(messageRenderer)
                && syncGeneration === historySyncGeneration
                && itemGeneration === itemSelectionGeneration
                && topicGeneration === topicSelectionGeneration
                && selectedItem?.id === itemId
                && selectedItem?.type === itemType
                && currentTopicIdRef.get() === topicId;
        };
        if (!isSyncCurrent()) return;
        if (pendingSendContexts.has(`${itemId}:${topicId}`) || projectingHistoryLoads.has(activeHistoryLoadToken)) {
            deferHistorySync(itemId, itemType, topicId, syncOptions);
            return;
        }

        // 🔧 检查是否有正在进行的编辑操作
        const isEditing = document.querySelector('.message-item-editing');
        if (isEditing) {
            console.log('[Sync] Aborting sync because a message is currently being edited.');
            return;
        }

        // Capture active stream ownership before the async read. A stream may
        // reach terminal while the read is in flight; that terminal must not
        // be mistaken for a file-side deletion when the active id disappears.
        const collectActiveIds = () => [
            ...(streamProjection?.snapshotConversation?.({ itemType, itemId, topicId }) || []).map(snapshot => snapshot.messageId),
            streamProjection?.getActiveStreamingMessageId?.(),
        ].filter(Boolean);
        const activeStreamingIdsAtRead = collectActiveIds();

        // 1. Fetch the latest history from the file
        let newHistory;
        if (itemType === 'agent') {
            newHistory = await getHistory(itemId, itemType, topicId);
        } else if (itemType === 'group') {
            newHistory = await getHistory(itemId, itemType, topicId);
        }

        // A file notification may resolve after navigation, a newer sync, or
        // teardown. Only the still-selected conversation may update its view.
        if (!isSyncCurrent()) return;
        if (pendingSendContexts.has(`${itemId}:${topicId}`) || projectingHistoryLoads.has(activeHistoryLoadToken)) {
            deferHistorySync(itemId, itemType, topicId, syncOptions);
            return;
        }

        if (!newHistory || newHistory.error) {
            console.error("Sync failed: Could not fetch new history.", newHistory?.error);
            return;
        }

        const oldHistory = currentChatHistoryRef.get();
        const historyInMem = [...oldHistory];
        const oldHistoryIds = new Set(oldHistory.map(msg => msg.id));
        const newHistoryMap = new Map(newHistory.map(msg => [msg.id, msg]));
        for (const id of [...optimisticSends.keys()]) if (newHistoryMap.has(id)) optimisticSends.delete(id);
        const protectedStreamingIds = new Set([...activeStreamingIdsAtRead, ...collectActiveIds()]);

        // --- Perform UI and Memory updates ---

        // Only the tail of a long history is mounted. Index mounted bubbles once
        // instead of querying the whole message list for every history entry.
        let mountedBubbles = null;
        const isAttachmentSorting = (id) => {
            if (!mountedBubbles) {
                mountedBubbles = new Map();
                const nodes = elements?.chatMessagesDiv?.querySelectorAll?.('.message-item[data-message-id]');
                for (const node of nodes || []) {
                    const key = node.dataset.messageId;
                    if (!mountedBubbles.has(key)) mountedBubbles.set(key, node);
                }
            }
            return mountedBubbles.get(String(id))?.dataset.vcpAttachmentSorting === 'true';
        };

        // 2. Handle DELETED and MODIFIED messages
        for (let index = 0; index < oldHistory.length; index++) {
            const oldMsg = oldHistory[index];
            if (protectedStreamingIds.has(oldMsg.id)
                || optimisticSends.has(oldMsg.id)
                || oldMsg.isThinking === true) {
                continue; // Active local placeholders are not file-side deletions.
            }

            const newMsgData = newHistoryMap.get(oldMsg.id);
            if (!newMsgData) {
                // Message was DELETED from the file
                messageRenderer.removeMessageById(oldMsg.id, false); // Update UI
                mountedBubbles = null;
                historyInMem[index] = null;
            } else {
                // Message exists, check for MODIFICATION
                const attachmentSortingBusy = (inFlightAttachmentMutationsByMessage.get(oldMsg.id) || 0) > 0
                    || isAttachmentSorting(oldMsg.id);
                if (attachmentSortingBusy) {
                    historyInMem[index] = { ...newMsgData, attachments: oldMsg.attachments };
                    continue;
                }
                const contentChanged = !equalHistoryJson(oldMsg.content, newMsgData.content);
                const attachmentsChanged = !equalHistoryJson(oldMsg.attachments || [], newMsgData.attachments || []);
                if (attachmentsChanged && typeof messageRenderer.updateMessageUI === 'function') {
                    await messageRenderer.updateMessageUI(oldMsg.id, newMsgData);
                    if (!isSyncCurrent()) return;
                    // The bubble may have been replaced, or a drag may have started, while awaiting.
                    mountedBubbles = null;
                } else if (contentChanged && typeof messageRenderer.updateMessageContent === 'function') {
                    messageRenderer.updateMessageContent(oldMsg.id, newMsgData.content); // Update UI
                    mountedBubbles = null;
                }
                // Durable metadata can change without changing rendered text.
                historyInMem[index] = newMsgData;
            }
        }

        // 3. Handle ADDED messages
        for (const newMsg of newHistory) {
            if (!oldHistoryIds.has(newMsg.id)) {
                // Message was ADDED
                const allowAutoMermaidRepair = Boolean(
                    (syncOptions?.autoRepairMessageId === newMsg.id || syncOptions?.autoRepairMessageIds?.has?.(newMsg.id))
                    && newMsg.role === 'assistant'
                );
                await messageRenderer.renderMessage(
                    newMsg,
                    true,
                    true,
                    null,
                    allowAutoMermaidRepair ? { allowAutoMermaidRepair: true } : undefined
                ); // Update UI without replay animation.
                if (!isSyncCurrent()) return;
                historyInMem.push(newMsg); // Update Memory
            }
        }

        // 4. Preserve durable floor order: a newly created checkpoint may belong
        // in the middle of history. Timestamp sorting would silently break relay.
        const durableOrder = new Map(newHistory.map((message, index) => [message.id, index]));
        const orderedHistory = historyInMem.filter(message => message !== null);
        // 回执后，终稿和暂挂消息可能已经一起落盘，流式保护只管内容，不能把终稿挪到暂挂消息之后。
        const floor = id => durableOrder.get(id) ?? (newHistory.length + Number(protectedStreamingIds.has(id)));
        orderedHistory.sort((a, b) => floor(a.id) - floor(b.id));

        // 5. Keep memory and mounted bubbles in the same authoritative order.
        currentChatHistoryRef.set(orderedHistory);
        orderRenderedHistory(elements.chatMessagesDiv, orderedHistory);
    }



    async function dispose() {
        if (disposed) return;
        disposed = true;
        initialized = false;
        contextCompactionService?.dispose();
        itemSelectionGeneration += 1;
        topicSelectionGeneration += 1;
        topicCreationGeneration += 1;
        activeHistoryLoadToken += 1;
        historySyncGeneration += 1;
        pendingItemSelectionToken = null;
        emptyStateObserver?.disconnect();
        emptyStateObserver = null;
        canvasContentDisposer?.();
        canvasClosedDisposer?.();
        canvasContentDisposer = null;
        canvasClosedDisposer = null;
        shouldAutoFillCanvasPlaceholder = false;
        selectionListeners.clear();
        selectionIntentListeners.clear();
        await Promise.allSettled([lastOpenSaveQueue]);
        pendingSendContexts.clear();
        pendingSendChains.clear();
        optimisticSends.clear();
        preview = null;
        deferredHistorySyncs.clear();
        projectingHistoryLoads.clear();
        inFlightAttachmentMutationsByMessage.clear();
    }

    // --- Public API ---
    return {
        init,
        dispose,
        isReady: () => initialized,
        selectItem,
        restoreLastOpenState,
        selectTopic,
        handleTopicDeletion,
        loadChatHistory,
        handleSendMessage,
        compactContext,
        getContextCompactionBlockReason,
        isContextCompacting,
        setPreview(owner) { preview = owner; },
        get preview() { return preview; },
        setSendGate(gate) { sendGate = typeof gate === 'function' ? gate : null; },
        hasActiveWork,
        cancelContextCompaction,
        compactForCoreReply,
        getSentDraft,
        restoreSentDrafts,
        confirmOptimisticSend,
        showsHistoryChange,
        reconcileOptimisticSends,
        isCanvasAutoFillActive: () => shouldAutoFillCanvasPlaceholder,
        sendMessage: handleSendMessage,
        createNewTopicForItem,
        displayNoItemSelected,
        syncNextUiEmptyStateWithMessages,
        handleCreateBranch,
        handleForwardMessage,
        removeAttachmentFromMessage,
        toggleAttachmentVisibilityInMessage,
        replaceAttachmentInMessage,
        reorderAttachmentsInMessage,
        cascadeRebindHashInCurrentHistory,
        addAttachmentsToMessage,
        insertAttachmentsToMessage,
        transferAttachmentBetweenMessages,
        isMessageAttachmentLocked,
        processFilesData,
        syncHistoryFromFile, // Expose the new function
        onSelectionChange(callback) {
            if (typeof callback === 'function') {
                selectionListeners.add(callback);
                return () => selectionListeners.delete(callback);
            }
            return () => {};
        },
        /** 刚选中的话题可以接上回复气泡时兑现（历史首批已上屏，或没有历史要加载）。供聊天核心视图在处理帧之前等待。 */
        whenHistoryAttachable: () => historyAttach.promise,
        /** 选中话题时立刻回调（不等历史渲染完）；回调参数同 onSelectionChange */
        onSelectionIntent(callback) {
            if (typeof callback === 'function') {
                selectionIntentListeners.add(callback);
                return () => selectionIntentListeners.delete(callback);
            }
            return () => {};
        },
    };
})();
