'use strict';

// 主进程里往话题投递消息的唯一入口：单聊与群聊话题都交给聊天核心。
// 调用方看到的回执形状与旧排队服务相同：{ success, queued, entryId }。
const coreTopic = scope => ({
    ownerType: scope.itemType === 'group' ? 'group' : 'agent', ownerId: scope.itemId, topicId: scope.topicId,
});

function createTopicSubmission({ getChatCore }) {
    if (typeof getChatCore !== 'function') throw new TypeError('话题投递缺少聊天核心');
    async function submitToCore({ scope, message, triggerPolicy = 'none', invitePrompt = '', pinnedSpeakerId, turnInstruction, dispatch = null, unlessSent = false, speakers, expectedHostReply }) {
        if (!scope?.itemId || !scope.topicId) throw new TypeError('投递目标无效');
        const group = scope.itemType === 'group';
        const guestInviteOnly = !message && triggerPolicy === 'reply' && !group && Array.isArray(speakers) && speakers.length > 0;
        if (!guestInviteOnly && (!message?.id || !['user', 'assistant'].includes(message.role))) {
            throw new TypeError('Message id and role required');
        }
        if (!['none', 'reply'].includes(triggerPolicy)) throw new TypeError('Invalid trigger policy');
        const core = getChatCore();
        if (!core?.command) throw Object.assign(new Error('聊天核心未启动'), { code: 'CORE_UNAVAILABLE' });
        const reply = triggerPolicy === 'reply';
        const receipt = await core.command('submit', {
            topic: coreTopic(scope),
            ...(message ? { message } : {}),
            trigger: reply ? 'reply' : 'none',
            ...(reply && group && pinnedSpeakerId ? { options: { pinnedSpeakerId, turnInstruction, invitePrompt } } : {}),
            ...(reply && invitePrompt && !group ? { prompt: String(invitePrompt) } : {}),
            // 群聊请这几位成员接着说；单聊仅在无 message 的纯访客邀请（InviteGuest 暂挂）时透传 speakers。
            ...(reply && group && Array.isArray(speakers) && speakers.length
                ? { speakers, ...(invitePrompt ? { prompt: String(invitePrompt) } : {}) } : {}),
            ...(guestInviteOnly ? { speakers, ...(expectedHostReply ? { expectedHostReply } : {}) } : {}),
            // 派工的幂等凭据：同一个键再来时，核心给出第一次的答复；内容不同则拒绝。
            ...(dispatch ? { receipt: { key: dispatch.key, fingerprint: dispatch.fingerprint } } : {}),
            // 排队期间这个话题已有请求发出（它已看到这封信报告的事）时，入场不再请求回复。
            ...(reply && unlessSent === true ? { unlessSent: true } : {}),
        });
        // 核心没有接受：与旧服务校验失败时一样抛出，由调用方保留原文。
        if (!receipt?.success) throw Object.assign(new Error(receipt?.error || '聊天核心没有接受这条消息'), { code: receipt?.code });
        return { success: true, queued: true, entryId: receipt.id, ...(dispatch ? { replayed: receipt.replayed === true } : {}) };
    }
    return {
        coreTopic,
        submit: submitToCore,
    };
}

/**
 * 归档、搬移话题前确认它是空闲的：向聊天核心占住话题（hold），忙就拒绝；群话题有一轮在进行也算忙。
 * 占住期间到达的提交在核心里等着，放开（release）后照常处理，话题若已搬走则不被接受。
 * 核心 30 秒后自动放开，操作不应超过这个时间。核心没启动时没有事务可冲突。
 */
function createTopicIdleGate({ getChatCore }) {
    if (typeof getChatCore !== 'function') throw new TypeError('话题空闲检查缺少聊天核心');
    return {
        async withIdleTopic(scope, operation) {
            if (typeof operation !== 'function') throw new TypeError('Topic operation required');
            const core = getChatCore();
            const topic = coreTopic(scope);
            const held = core?.command ? await core.command('hold', { topic }) : { success: false, code: 'CORE_UNAVAILABLE' };
            if (!held.success) {
                if (held.code === 'CORE_UNAVAILABLE') return operation();
                if (held.code === 'CONFLICT') throw Object.assign(new Error('话题正在生成或有待处理消息'), { code: 'TOPIC_BUSY' });
                throw Object.assign(new Error(held.error || '无法占住话题'), { code: held.code });
            }
            try { return await operation(); }
            finally { await core.command('release', { topic, lease: held.lease }); }
        },
    };
}

module.exports = { createTopicSubmission, createTopicIdleGate, coreTopic };
