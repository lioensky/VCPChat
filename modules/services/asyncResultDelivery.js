'use strict';

// 后台结果送回发起的话题。
// 派出后台任务时，工具结果里有占位符 {{VCP_ASYNC_RESULT::插件::任务}}，它存在哪个话题的历史里，结果就属于哪个话题。
// VCPToolBox 写好异步结果后在 VCPLog 推一条 plugin_callback_notification（payload 里有 pluginName、requestId、status）；
// 收到时在近一天动过的话题里找这个占位符，找到就作为署名“后台任务”的来信交给那个话题，请发起的 Agent 接着做。
// 派出它的回复还没结束（还没写进历史）时稍后再找；始终找不到（不是从 Chat 话题派出的，或话题已删除）就不管。
// 服务器不需要知道结果送去哪里。
//
// 何时回应由核心的排队决定：unlessSent——排队期间这个话题已有请求发出（它已看到结果）就不再多一轮；
// 群话题用 speakers 请发起的成员接着说。
// 结果正文不写进来信：服务器在下一次请求时把历史里的占位符换成结果。
// Chat 没连着时推送收不到：结果照样会在下一次对话时填进占位符，只是不另写来信、不叫醒。

const { createHash } = require('crypto');
const fs = require('fs/promises');
const path = require('path');

const LOOKBACK_MS = 24 * 60 * 60 * 1000;
const RETRY_MS = [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000];
const NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const SPEAKER = '后台任务';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function statusText(status) {
    if (/^succe/i.test(status)) return '已完成';
    if (/^(fail|error)/i.test(status)) return '失败';
    if (/^(stop|cancel)/i.test(status)) return '已中止';
    return '已结束';
}

function letterOf({ pluginName, taskId, status }, scope, now) {
    const done = statusText(status);
    const group = scope.itemType === 'group';
    return {
        message: {
            id: `msg_async_${hash([pluginName, taskId]).slice(0, 32)}`,
            role: 'assistant',
            name: SPEAKER,
            content: `[${SPEAKER}的发言]:\n后台任务 ${pluginName}（任务 ${taskId}）${done}，结果已填入对话里对应的占位符。`,
            timestamp: now,
            isThinking: false,
            finishReason: 'completed',
            avatarColor: 'rgb(96,106,116)',
            isGroupMessage: group,
            ...(group ? { groupId: scope.itemId, topicId: scope.topicId } : {}),
            _metadata: { createdBy: 'plugin', isPluginReply: true, asyncResult: { pluginName, taskId, status } },
        },
        invitePrompt: `[系统提示:] 你之前在后台运行的 ${pluginName}（任务 ${taskId}）${done}，结果已填入对话里对应的占位符。`
            + '请结合结果继续原来的工作；没有需要继续的就简短告知结果。',
    };
}

const textOf = message => (typeof message?.content === 'string' ? message.content
    : Array.isArray(message?.content) ? message.content.map(part => (typeof part?.text === 'string' ? part.text : '')).join('\n') : '');

/** UserData 下近一天写过的话题历史，最近的在前。单聊与群聊目录结构相同，归属由 resolver 认。 */
async function recentHistories(userDataDir, since) {
    const found = [];
    const items = await fs.readdir(userDataDir, { withFileTypes: true }).catch(() => []);
    for (const item of items) {
        if (!item.isDirectory()) continue;
        const topics = await fs.readdir(path.join(userDataDir, item.name, 'topics'), { withFileTypes: true }).catch(() => []);
        for (const topic of topics) {
            if (!topic.isDirectory()) continue;
            const file = path.join(userDataDir, item.name, 'topics', topic.name, 'history.json');
            const stat = await fs.stat(file).catch(() => null);
            if (stat && stat.mtimeMs >= since) found.push({ itemId: item.name, topicId: topic.name, file, mtimeMs: stat.mtimeMs });
        }
    }
    return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function createAsyncResultDelivery({ submission, resolver, userDataDir, logger = console, now = Date.now, schedule = setTimeout }) {
    // 历史目录不分单聊群聊，按归属的配置认是哪一种。
    async function locate({ itemId, topicId }) {
        for (const itemType of ['agent', 'group']) {
            try { return (await resolver.resolve({ topicId, itemId, itemType })).scope; } catch { /* 不是这一种 */ }
        }
        return null;
    }

    /** 占位符所在的话题与发出它的那条回复；已有这项结果的来信时 { done: true }，找不到时 null。 */
    async function find({ pluginName, taskId }) {
        const marker = `VCP_ASYNC_RESULT::${pluginName}::${taskId}}}`;
        for (const candidate of await recentHistories(userDataDir, now() - LOOKBACK_MS)) {
            const text = await fs.readFile(candidate.file, 'utf8').catch(() => '');
            if (!text.includes(marker)) continue;
            let history;
            try { history = JSON.parse(text); } catch { continue; }
            if (!Array.isArray(history)) continue;
            // 只认助手回复里的（工具结果在那里）；用户转述的占位符不算派出。
            const origin = history.find(message => message?.role === 'assistant' && textOf(message).includes(marker));
            if (!origin) continue;
            if (history.some(message => message?._metadata?.asyncResult?.taskId === taskId
                && message._metadata.asyncResult.pluginName === pluginName)) return { done: true };
            const scope = await locate(candidate);
            return scope ? { scope, origin } : { done: true };
        }
        return null;
    }

    async function deliver(result) {
        const found = await find(result);
        if (!found) return false;
        if (found.done) return true;
        const { scope, origin } = found;
        const { message, invitePrompt } = letterOf(result, scope, now());
        const speaker = scope.itemType === 'group' && typeof origin.agentId === 'string' ? origin.agentId : null;
        await submission.submit({
            scope, message, triggerPolicy: 'reply', invitePrompt, unlessSent: true,
            ...(speaker ? { speakers: [speaker] } : {}),
            dispatch: { key: `async-result:${result.pluginName}:${result.taskId}`, fingerprint: hash([message.id, scope.itemType, scope.itemId, scope.topicId]) },
        });
        return true;
    }

    /**
     * 交不成的、还找不到占位符的，过一会儿再来（30 秒、2 分钟、10 分钟）：派出它的回复可能还在进行，
     * 要等回复结束才写进历史。消息标识与回执由“插件 + 任务”决定，重交不多一条、不多一轮。
     */
    function attempt(result, tries = 0) {
        const later = () => { if (tries < RETRY_MS.length) schedule(() => attempt(result, tries + 1), RETRY_MS[tries])?.unref?.(); };
        return deliver(result).then(delivered => { if (!delivered) later(); }, error => {
            logger.warn?.(`[AsyncResult] ${result.pluginName}/${result.taskId} 未送达${tries < RETRY_MS.length ? '，稍后再交' : ''}: ${error?.message || error}`);
            later();
        });
    }

    /** VCPLog 的推送：异步结果就去找它的话题；通知照常显示，由调用方转给窗口。 */
    function handlePush(push) {
        if (push?.type !== 'plugin_callback_notification') return false;
        const { pluginName, requestId, status } = push.data || {};
        if (![pluginName, requestId].every(id => typeof id === 'string' && NAME.test(id))) return false;
        void attempt({ pluginName, taskId: requestId, status: typeof status === 'string' ? status : '' });
        return true;
    }

    return { handlePush, deliver };
}

module.exports = { createAsyncResultDelivery };
