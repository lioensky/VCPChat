'use strict';

// 后台结果送回发起的话题。VCPToolBox 为带发起对话 conversation: { agentId, topicId } 的异步结果记着“未确认”，
// 这里只有一条路径 sync()：取未确认的结果，逐条作为“后台任务”的来信交给聊天核心，核心收下后确认。
// 核心就绪、VCPLog 连上、收到带 conversation 的推送时各同步一次；推送只当提醒，不按推送内容投递。
// 交不成、确认没送到的，下次同步再来：消息标识与回执键只由“插件 + 任务”决定，核心认出重交的不多一条、不多一轮。
//
// 发布不超过 10 分钟的请求回复（何时回应由核心的排队决定，unlessSent：排队期间已有请求看到结果就不再多一轮；
// 群话题用 speakers 请发起的成员接着说）。更早的只放进话题、不请求回复：短暂断线时用户多半还在，
// 长时间关着 Chat 是有意离开，回来时不该看到 Agent 在无人时自顾自接着做。
// 结果正文不写进来信：服务器在下一次请求时把历史里的 {{VCP_ASYNC_RESULT::插件::任务}} 换成结果。

const { createHash } = require('crypto');
const { vcpServerEndpoint } = require('../utils/vcpServerRoutes');

const WAKE_WINDOW_MS = 10 * 60 * 1000;
const RETRY_MIN_MS = 30 * 1000;
const RETRY_MAX_MS = 10 * 60 * 1000;
const SIMPLE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const SPEAKER = '后台任务';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** 服务器列出的一项；不合格就返回 null。 */
function readItem(item) {
    const { agentId, topicId } = item?.conversation || {};
    if (![agentId, topicId].every(id => typeof id === 'string' && SIMPLE_ID.test(id))) return null;
    if (![item.pluginName, item.taskId].every(id => typeof id === 'string' && NAME.test(id))) return null;
    if (!Number.isFinite(item.publishedAt)) return null;
    const status = typeof item.status === 'string' ? item.status : '';
    return { agentId, topicId, pluginName: item.pluginName, taskId: item.taskId, status, publishedAt: item.publishedAt };
}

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

/** VCPToolBox 的两个接口，用聊天设置里的服务器地址与密钥。旧版服务器（404）或未配置时当作没有可取的。
 * list() 给出 { now, results }：now 是服务器的当前时间，结果多久以前发布按服务器的钟算。 */
function createAsyncResultLedger({ readSettings, fetchImpl = fetch }) {
    async function request(subPath, init = {}) {
        const settings = await readSettings() || {};
        if (!settings.vcpServerUrl || !settings.vcpApiKey) return null;
        const response = await fetchImpl(`${vcpServerEndpoint(settings.vcpServerUrl, 'asyncResults')}${subPath}`, {
            ...init, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.vcpApiKey}` },
        });
        if (response.status === 404) return null;
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
    }
    return {
        list: async () => {
            const body = await request('/undelivered');
            return { now: body?.now, results: Array.isArray(body?.results) ? body.results : [] };
        },
        acknowledge: ({ pluginName, taskId }) => request('/ack', { method: 'POST', body: JSON.stringify({ pluginName, taskId }) }),
    };
}

function createAsyncResultDelivery({ submission, resolver, ledger, logger = console, now = Date.now, schedule = setTimeout }) {
    async function locate({ agentId, topicId }) {
        try {
            return (await resolver.resolve({ topicId, itemId: agentId, itemType: 'agent' })).scope;
        } catch { /* 不是这个 Agent 的单聊话题，再看群聊 */ }
        try {
            const { scope, config } = await resolver.resolve({ topicId, itemType: 'group' });
            return Array.isArray(config?.members) && config.members.includes(agentId) ? scope : null;
        } catch { return null; }
    }

    async function deliver(result, serverNow) {
        const scope = await locate(result);
        // 话题已删除或不属于发起的 Agent：不确认，24 小时后服务器不再列出。
        if (!scope) return;
        const { message, invitePrompt } = letterOf(result, scope, now());
        const wake = serverNow - result.publishedAt <= WAKE_WINDOW_MS;
        await submission.submit({
            scope, message,
            dispatch: { key: `async-result:${result.pluginName}:${result.taskId}`, fingerprint: hash([message.id, scope.itemType, scope.itemId, scope.topicId]) },
            ...(wake
                ? { triggerPolicy: 'reply', invitePrompt, unlessSent: true, ...(scope.itemType === 'group' ? { speakers: [result.agentId] } : {}) }
                : { triggerPolicy: 'none' }),
        });
        await ledger.acknowledge(result);
    }

    // 同一时刻只跑一次；跑的时候又被叫，跑完再跑一遍。
    let running = null;
    let again = false;
    // 有条目没交成时，过一会儿再同步一次（30 秒起，逐次加倍，最长 10 分钟）；全部交成后复位。
    let retryDelay = RETRY_MIN_MS;
    let retryTimer = null;
    function retryLater() {
        if (retryTimer) return;
        retryTimer = schedule(() => { retryTimer = null; return sync(); }, retryDelay);
        retryTimer?.unref?.();
        retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS);
    }
    function sync() {
        if (running) {
            again = true;
            return running;
        }
        running = (async () => {
            let failed = false;
            do {
                again = false;
                failed = false;
                const { now: serverNow, results } = await ledger.list();
                for (const result of results.map(readItem).filter(Boolean)) {
                    await deliver(result, Number.isFinite(serverNow) ? serverNow : now()).catch(error => {
                        failed = true;
                        logger.warn?.(`[AsyncResult] ${result.pluginName}/${result.taskId} 未送达，稍后再交: ${error?.message || error}`);
                    });
                }
            } while (again);
            if (failed) retryLater();
            else retryDelay = RETRY_MIN_MS;
        })().catch(error => logger.warn?.(`[AsyncResult] 同步失败: ${error?.message || error}`))
            .finally(() => { running = null; });
        return running;
    }

    /** VCPLog 推送：带 conversation 的异步结果只是提醒，去同步。 */
    function handlePush(push) {
        if (!push?.data?.conversation) return false;
        void sync();
        return true;
    }

    return { sync, handlePush };
}

module.exports = { createAsyncResultDelivery, createAsyncResultLedger, WAKE_WINDOW_MS };
