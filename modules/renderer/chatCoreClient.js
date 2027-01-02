/**
 * 聊天核心在窗口的一端：订阅视图，把内容交给渲染器。
 * 这里只显示：不发请求、不保存、不判断排队。窗口处理完一帧才取下一帧，画得慢时由核心合并内容。
 */
const SETTLED = new Set(['completed', 'cancelled', 'failed', 'retracted']);
const FRAME_MS = 16;
const RETRY_MS = [200, 500, 1000, 2000, 5000];

const kindOf = type => (type === 'group' ? 'group' : 'agent');
export const toTopic = scope => ({ ownerType: kindOf(scope.itemType), ownerId: scope.itemId, topicId: scope.topicId });
export const toScope = topic => ({ itemType: kindOf(topic.ownerType), itemId: topic.ownerId, topicId: topic.topicId });
const sameScope = (a, b) => (!a && !b) || (a && b && kindOf(a.itemType) === kindOf(b.itemType)
    && a.itemId === b.itemId && a.topicId === b.topicId);
const keyOf = scope => `${kindOf(scope.itemType)}/${scope.itemId}/${scope.topicId}`;

async function* readFrames(body) {
    let buffer = '';
    for await (const chunk of body.pipeThrough(new TextDecoderStream())) {
        buffer += chunk;
        for (let end; (end = buffer.indexOf('\n\n')) >= 0;) {
            const event = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (event.startsWith('data:')) yield JSON.parse(event.slice(5));
        }
    }
}

export function createChatCoreClient({
    api, getScope, describe, stream, history, queue, returned, preview, onActivity, onChange, onRound, reportError = console.error,
}) {
    const turns = new Map(); // 回复标识 -> { topic, speaker, context, started, terminal }
    const restored = new Set();
    const signing = new Set(); // 正在签收、或已经签收成的退回项
    const rounds = new Map(); // 群话题 -> 进行中的一轮（queues.round）
    const members = new Map(); // 成员标识 -> { name, avatarUrl }，排队行上的点名用
    const shownQueue = new Map(); // 话题 -> 当前显示的那一批排队行
    // 视图断开或重置时丢下的回复：流式状态清了，气泡还留在画面上（重连后多半接着画）。
    // 重连后的第一帧里没有接着来的（核心重启后补存为失败、或早已结束），要按历史重画，见 accept。
    const orphans = new Set();
    let speaking = new Map();
    let controller = null;
    let watched = null;
    let generation = 0;
    let disposed = false;
    const turnListeners = new Set();

    const command = (name, body) => api.chatCoreCommand(name, body);

    // 群成员与单聊访客用各自的显示资料；访客发言不改变单聊话题的归属。
    async function speakerContext(topic, speaker) {
        const member = await Promise.resolve().then(() => describe(toScope(topic), speaker)).catch(() => null) || {};
        if (topic.ownerType === 'agent') {
            return {
                agentId: topic.ownerId, hostAgentId: topic.ownerId, speakerAgentId: speaker,
                agentName: member.name || speaker, avatarUrl: member.avatarUrl ?? null, avatarColor: member.avatarColor ?? null,
                topicId: topic.topicId, isGuestMessage: true, isGroupMessage: false,
            };
        }
        return {
            groupId: topic.ownerId, topicId: topic.topicId, agentId: speaker || undefined,
            agentName: member.name || speaker || undefined,
            avatarUrl: member.avatarUrl ?? null, avatarColor: member.avatarColor ?? null,
            isGroupMessage: true,
        };
    }

    // 当前话题回复的起、正文、收尾：{ type: start|data|end|error|discard, messageId, context, chunk }；
    // 另有读数：{ type: 'usage', usage: { inputTokens, outputTokens, at }, inputAudit } 与 { type: 'checkpoint', checkpoint }。
    function emitTurn(event) {
        for (const listener of turnListeners) {
            try { listener(event); }
            catch (error) { reportError('[ChatCore] turn listener failed', error); }
        }
    }

    function forget() {
        for (const [id, state] of turns) {
            if (!state.started) continue;
            stream.discardStreamingMessage(id);
            orphans.add(id);
            emitTurn({ type: 'discard', messageId: id });
        }
        turns.clear();
    }

    async function applyTurn(turn, scope, live) {
        const id = turn.id;
        if (turn.gone) {
            preview?.end(turn);
            if (turns.get(id)?.started) {
                stream.discardStreamingMessage(id);
                history.remove(id); // 留下的气泡还是“正在回复”的样子：拿掉，由下面的重读按历史画
                emitTurn({ type: 'discard', messageId: id });
            }
            turns.delete(id);
            await history.sync(scope);
            return;
        }
        let state = turns.get(id);
        if (!state) {
            if (!turn.topic) return;
            state = { topic: turn.topic, speaker: turn.speaker, context: null, started: false, terminal: null };
            turns.set(id, state);
        }
        const settled = SETTLED.has(turn.phase);
        const guest = state.topic.ownerType === 'agent' && state.speaker && state.speaker !== state.topic.ownerId;
        if (!state.context && state.topic.ownerType !== 'group' && !guest) {
            state.context = { agentId: state.topic.ownerId, topicId: state.topic.topicId };
        } else if (!state.context) {
            const context = await speakerContext(state.topic, state.speaker);
            if (!live()) return;
            state.context ||= context;
        }
        const context = state.context;
        const resuming = state.started;
        if (!state.started && !(settled && !turn.append?.length)) {
            const author = context.isGroupMessage ? {
                name: context.agentName, avatarUrl: context.avatarUrl, avatarColor: context.avatarColor,
                isGroupMessage: true, groupId: context.groupId,
            } : context.isGuestMessage ? {
                name: context.agentName, avatarUrl: context.avatarUrl, avatarColor: context.avatarColor,
                hostAgentId: context.hostAgentId, speakerAgentId: context.speakerAgentId, isGuestMessage: true,
            } : describe(scope);
            const message = {
                id, role: 'assistant', ...author, agentId: context.isGuestMessage ? context.speakerAgentId : context.agentId, topicId: context.topicId,
                content: '', isThinking: true, timestamp: Date.now(), context, streamOperationId: id,
            };
            if (!context.isGroupMessage) preview?.start(turn, message);
            await stream.startStreamingMessage(message);
            // 起气泡期间换了订阅：这条回复没人收尾了，丢掉（新订阅已接手同一条时除外）。
            if (!live()) {
                if (!turns.has(id)) stream.discardStreamingMessage(id);
                return;
            }
            state.started = true;
            emitTurn({ type: 'start', messageId: id, context });
            onChange?.();
        }
        for (const item of turn.append || []) {
            if (typeof item.text === 'string') {
                stream.appendStreamChunk(id, item.text, context, id);
                emitTurn({ type: 'data', messageId: id, context, chunk: item.text });
            } else if (item.calls) stream.appendStreamChunk(id, { vcpHostedToolCalls: item.calls }, context, id);
            else if ('preview' in item) stream.appendStreamChunk(id, { vcpFcPreview: item.preview }, context, id);
        }
        // 刚接上的回复（切回话题、重连）：已生成的正文随气泡同一帧画出，不先露出“思考中”再长高。
        if (!resuming && state.started && turn.append?.length) stream.catchUpStreamFrame?.(id);
        // 上下文读数用的三样，不是正文：原样交给订阅者。存档通知在前，它之后的用量才作数。
        if (state.started && turn.checkpoint) emitTurn({ type: 'checkpoint', messageId: id, context, checkpoint: turn.checkpoint });
        if (state.started && turn.usage) emitTurn({ type: 'usage', messageId: id, context, usage: turn.usage, inputAudit: turn.inputAudit ?? null });
        if (state.started && 'draft' in turn) {
            // 权威快照只用于首次订阅和超出增量尾窗的恢复。先丢弃旧卡片与未播内容。
            if (resuming && turn.draft) stream.appendStreamChunk(id, { vcpFcPreview: null }, context, id);
            const preview = turn.draft ? { replace: true, parts: turn.draft } : null;
            stream.appendStreamChunk(id, { vcpFcPreview: preview }, context, id);
        }
        if (!settled) return;
        turns.delete(id);
        preview?.end(turn);
        const message = state.terminal;
        if (state.started && message) {
            await stream.projectStreamTerminal(id, message.finishReason, context, {
                fullResponse: message.content, assistantSegments: message.assistantSegments,
                terminalMessage: message, error: turn.error, streamOperationId: id,
            });
        } else if (state.started) {
            // 请求没有发出：没有回复可显示，原因在排队那一行。
            stream.discardStreamingMessage(id);
            history.remove(id);
        } else if (message) await history.sync(scope);
        if (state.started) emitTurn({ type: turn.phase === 'failed' ? 'error' : 'end', messageId: id, context, phase: turn.phase, error: turn.error });
        onChange?.();
    }

    function applyQueues(queues) {
        for (const item of queues) {
            const scope = toScope(item.topic);
            if (item.topic.ownerType === 'group') {
                const key = keyOf(scope);
                const before = rounds.get(key) || null;
                const round = item.round || null;
                if (round) rounds.set(key, round);
                else rounds.delete(key);
                if (JSON.stringify(before) !== JSON.stringify(round)) {
                    try { onRound?.(scope, round); }
                    catch (error) { reportError('[ChatCore] round listener failed', error); }
                }
            }
            const unnamed = new Set();
            const entries = item.queue.map((entry, index) => {
                // 没有正文的点名（邀请发言、重新回复）：写明是谁、做什么。
                const invited = !entry.preview && entry.speakers?.length
                    ? { ...members.get(entry.speakers[0]), content: entry.redo ? '重新回复' : '邀请发言' } : null;
                if (invited) unnamed.add(entry.speakers[0]); // 每次都再问一遍：名字、头像中途改过也跟得上
                return {
                    entryId: entry.id, core: true, scope, topic: item.topic, committed: false, deferred: true,
                    continuation: Boolean(entry.continuation),
                    state: item.paused && index === 0 ? 'failed' : 'queued', error: item.paused || '',
                    message: invited ? { id: entry.messageId, name: invited.name || '成员', avatarUrl: invited.avatarUrl, content: invited.content }
                        : { id: entry.messageId, role: entry.role, content: entry.preview || (entry.continuation ? '继续未完成的任务' : ''),
                            ...(!entry.preview && entry.continuation && !entry.name ? { name: '系统接续' } : {}),
                            ...(entry.name ? { name: entry.name } : {}),
                            ...(entry.mergedSubmitIds?.length ? { _mergedSubmitIds: entry.mergedSubmitIds } : {}) },
                };
            });
            // 群聊的一轮停着而没有排队（成员的请求没组装成、裁决失败、重启后）：原因与“继续”也要有一行可看可点。
            if (item.paused && !entries.length && item.topic.ownerType === 'group') {
                entries.push({
                    entryId: `paused:${item.round?.id || ''}`, core: true, round: true, roundId: item.round?.id || null, scope, topic: item.topic,
                    committed: false, deferred: true, state: 'failed', error: item.paused,
                    message: { name: '本轮发言', content: item.paused },
                });
            }
            queue.set(scope, entries);
            history.reconcile(entries);
            // 成员的名字与头像要去问：问到后补到这一批行上，期间换了新的一批就不补。
            const shownKey = keyOf(scope);
            shownQueue.set(shownKey, entries);
            for (const id of unnamed) {
                Promise.resolve(describe?.(scope, id)).catch(() => null).then(member => {
                    if (!member) return;
                    const known = members.get(id);
                    if (known?.name === member.name && known?.avatarUrl === member.avatarUrl) return;
                    members.set(id, { name: member.name, avatarUrl: member.avatarUrl });
                    if (disposed || shownQueue.get(shownKey) !== entries) return;
                    for (const [index, entry] of item.queue.entries()) {
                        if (!entry.preview && entry.speakers?.[0] === id) Object.assign(entries[index].message, members.get(id));
                    }
                    queue.set(scope, entries);
                });
            }
            if (!returned) continue; // 没有输入框接手的订阅方不签收
            const fresh = item.returned.filter(entry => !restored.has(entry.id));
            for (const entry of fresh) restored.add(entry.id);
            if (fresh.length) returned.restore(fresh.map(entry => entry.message).filter(Boolean), scope);
            // 放回过、核心却还列着的（上次草稿没存成，或签收没送到）：不再放回，只重新签收。
            const unsigned = item.returned.map(entry => entry.id).filter(id => !signing.has(id));
            if (unsigned.length) void sign(item.topic, unsigned);
        }
    }

    // 签收退回的消息：草稿写到磁盘之后才签。先签后存的话，中间程序被强行结束，核心已经忘了这条，输入框里的字也没了。
    // 没存成就不签，核心下一次给出排队时再试。
    async function sign(topic, ids) {
        for (const id of ids) signing.add(id);
        try {
            await returned.flush();
            const result = await command('confirm-returned', { topic, ids });
            if (!result?.success) throw new Error(result?.error || '签收失败');
        } catch (error) {
            for (const id of ids) signing.delete(id); // 没签成的下次再试
            reportError('[ChatCore] returned messages', error);
        }
    }

    function applyActivity(list) {
        const next = new Map(list.map(item => [item.id, item]));
        const event = (type, item) => onActivity?.({
            type, messageId: item.id, streamOperationId: item.id,
            context: item.topic.ownerType === 'group'
                ? { groupId: item.topic.ownerId, topicId: item.topic.topicId, agentId: item.speaker, isGroupMessage: true }
                : { agentId: item.topic.ownerId, topicId: item.topic.topicId },
        });
        // 先换成新的名单再通知：收到通知的一方马上来问“还在回复吗”，要拿到新的答案。
        const before = speaking;
        speaking = next;
        for (const [id, item] of before) if (!next.has(id)) event('end', item);
        for (const [id, item] of next) if (!before.has(id)) event('start', item);
    }

    // 窗口自己做的改动（发送、编辑、删除）画面上已经是这样了，不必为它重读历史。
    // 核心按标识删掉的消息（群聊重做换下的那一条）就地拿掉，同样不重读。
    const shown = (target, change) => Boolean(
        (change.upsert && history.confirm(target, change.upsert)) || history.shows?.(target, change)
        || (Array.isArray(change.remove) && history.drop?.(target, change.remove)));

    async function accept(frame, scope, live) {
        // 刚选中的话题历史首批还没上屏：先等，免得回复气泡被随后的清屏和历史渲染重复或排错位置。
        // 核心在窗口取下一帧之前会合并内容，等待期间不丢正文。
        if (scope) await history.ready?.(scope);
        if (!live()) return;
        let sync = false;
        let settledOrphans = false;
        if (frame.reset) {
            forget();
            sync = Boolean(scope); // 订阅之前的改动不会再给
            // 重置之前正在显示的回复：这一帧里还在进行的，下面接着画。不在了的，气泡还停在“正在回复”，
            // 内容是窗口内存里的那份，可能比存下的长。拿掉它，随后的重读按历史把存下的那条画出来（没存下的就没有）。
            const continuing = new Set((frame.turns || [])
                .filter(turn => turn.topic && !turn.gone && !SETTLED.has(turn.phase)).map(turn => turn.id));
            for (const id of orphans) {
                if (continuing.has(id)) continue;
                history.remove(id);
                settledOrphans = true;
            }
            orphans.clear();
        }
        if (frame.reread?.length) sync = true;
        for (const turn of frame.turns || []) {
            if (turn.topic && !turns.has(turn.id) && !turn.gone) {
                turns.set(turn.id, { topic: turn.topic, speaker: turn.speaker, context: null, started: false, terminal: null });
            }
        }
        for (const change of frame.changes || []) {
            if (change.upsert) preview?.admit(change.upsert);
            const reply = change.upsert && turns.get(change.upsert.id);
            if (reply) reply.terminal = change.upsert;
            else if (!shown(toScope(change.topic), change)) sync = true;
        }
        if (frame.queues) {
            applyQueues(frame.queues);
            onChange?.(); // 群聊的一轮在两位成员之间没有回复在流，发送按钮照 round 显示
        }
        if (sync && scope) await history.sync(scope);
        if (settledOrphans) onChange?.(); // 发送键不再是“中止”
        // 处理期间可能换了话题：旧帧余下的部分作废，不然会在新订阅里留下没人收尾的回复。
        for (const turn of frame.turns || []) {
            if (!live()) return;
            await applyTurn(turn, scope, live);
        }
        if (frame.activity && live()) applyActivity(frame.activity);
    }

    async function run(mine, signal, scope) {
        const live = () => mine === generation && !disposed;
        for (let attempt = 0; mine === generation && !disposed;) {
            try {
                const endpoint = await api.chatCoreView();
                if (!endpoint?.success) throw new Error(endpoint?.error || '聊天核心未启动');
                const response = await fetch(endpoint.url, {
                    method: 'POST', signal,
                    headers: { Authorization: `Bearer ${endpoint.token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({ topics: scope ? [toTopic(scope)] : [], intervalMs: FRAME_MS }),
                });
                if (!response.ok) throw new Error(`视图订阅失败（HTTP ${response.status}）`);
                attempt = 0;
                for await (const frame of readFrames(response.body)) {
                    if (!live()) return;
                    try { await accept(frame, scope, live); }
                    catch (error) { reportError('[ChatCore] frame failed', error); }
                }
            } catch (error) {
                if (signal.aborted) return;
                reportError('[ChatCore] view lost', error);
            }
            // 视图断了（核心退出、连接中断）：进行中的回复不再有人收尾，“正在回复”的名单也不再可信。
            // 都放掉，否则发送键一直停在“中止”上；重连后的第一帧带着仍在进行的回复的全部内容，会重建。
            if (live()) {
                preview?.reset();
                const had = turns.size || speaking.size;
                forget();
                applyActivity([]);
                if (had) onChange?.();
            }
            await new Promise(resolve => setTimeout(resolve, RETRY_MS[Math.min(attempt++, RETRY_MS.length - 1)]));
        }
    }

    /** 当前话题变了就换订阅；新订阅的第一帧带着进行中回复的全部内容。 */
    function watch() {
        if (disposed) return;
        const scope = getScope();
        const next = ['agent', 'group'].includes(scope?.itemType) && scope.itemId && scope.topicId ? scope : null;
        if (controller && sameScope(next, watched)) return;
        controller?.abort();
        preview?.reset();
        forget();
        orphans.clear(); // 换了话题，画面整个重建
        watched = next;
        controller = new AbortController();
        void run(++generation, controller.signal, next);
    }

    return {
        watch,
        command,
        /** 订阅当前话题回复的实时事件，返回退订函数。别的话题的结局走主进程的 chat-core:finished。 */
        onTurn(listener) {
            turnListeners.add(listener);
            return () => turnListeners.delete(listener);
        },
        /** 进行中回复所在的话题（任何话题）；已结束或不归核心的回复返回 null。 */
        topicOf: messageId => speaking.get(messageId)?.topic || null,
        isReplying: scope => [...speaking.values()].some(item => sameScope(toScope(item.topic), scope)),
        /** 这个话题里窗口此刻看到的进行中的回复标识（停止时带上，迟到的停止不误停下一条）；没有时为 null。 */
        replyOf(scope) {
            for (const [id, item] of speaking) if (sameScope(toScope(item.topic), scope)) return id;
            for (const [id, state] of turns) if (sameScope(toScope(state.topic), scope)) return id;
            return null;
        },
        /** 群话题进行中的一轮：{ id, mode, speaking, plan, deciding, closing }；没有时为 null。只知道订阅着的话题。 */
        roundOf: scope => (scope ? rounds.get(keyOf(scope)) || null : null),
        dispose() {
            disposed = true;
            turnListeners.clear();
            ++generation;
            controller?.abort();
        },
    };
}
