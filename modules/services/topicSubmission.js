'use strict';

// 主进程里往话题投递消息的唯一入口：单聊话题交给聊天核心，群聊话题仍走群聊排队。
// 调用方看到的回执形状与旧排队服务相同：{ success, queued, entryId }。
const coreTopic = scope => ({ ownerType: 'agent', ownerId: scope.itemId, topicId: scope.topicId });

function createTopicSubmission({ groupAdmission, getChatCore }) {
    if (!groupAdmission?.submit || typeof getChatCore !== 'function') {
        throw new TypeError('话题投递缺少群聊排队或聊天核心');
    }
    async function submitToCore({ scope, message, triggerPolicy = 'none', invitePrompt = '' }) {
        if (!scope?.itemId || !scope.topicId) throw new TypeError('投递目标无效');
        if (!message?.id || !['user', 'assistant'].includes(message.role)) {
            throw new TypeError('Message id and role required');
        }
        if (!['none', 'reply'].includes(triggerPolicy)) throw new TypeError('Invalid trigger policy');
        const core = getChatCore();
        if (!core?.command) throw Object.assign(new Error('聊天核心未启动'), { code: 'CORE_UNAVAILABLE' });
        const reply = triggerPolicy === 'reply';
        const receipt = await core.command('submit', {
            topic: coreTopic(scope), message, trigger: reply ? 'reply' : 'none',
            ...(reply && invitePrompt ? { prompt: String(invitePrompt) } : {}),
        });
        // 核心没有接受：与旧服务校验失败时一样抛出，由调用方保留原文。
        if (!receipt?.success) throw Object.assign(new Error(receipt?.error || '聊天核心没有接受这条消息'), { code: receipt?.code });
        return { success: true, queued: true, entryId: receipt.id };
    }
    return {
        coreTopic,
        submit(request) {
            return request?.scope?.itemType === 'group' ? groupAdmission.submit(request) : submitToCore(request);
        },
    };
}

/**
 * 归档、搬移话题前确认它是空闲的。群聊由群聊排队在自己的串行锁里把关。
 * 【待接通：聊天核心的独占】单聊现在只能看核心事件流里的状态，检查与执行之间到达的提交拦不住；
 * 核心提供“占住空闲话题”的命令后，这一处改为先占住、执行、再放开（见交接报告）。
 */
function createTopicIdleGate({ groupAdmission, getChatCore }) {
    if (!groupAdmission?.withIdleTopic || typeof getChatCore !== 'function') {
        throw new TypeError('话题空闲检查缺少群聊排队或聊天核心');
    }
    return {
        async withIdleTopic(scope, operation) {
            if (scope?.itemType === 'group') return groupAdmission.withIdleTopic(scope, operation);
            if (typeof operation !== 'function') throw new TypeError('Topic operation required');
            if (getChatCore()?.isBusy?.(scope)) {
                throw Object.assign(new Error('话题正在生成或有待处理消息'), { code: 'TOPIC_BUSY' });
            }
            return operation();
        },
    };
}

/**
 * 附件编辑要看、要改“还在排队、没进历史”的消息里的附件。
 * 【待接通：聊天核心的排队附件】现在只覆盖群聊排队；单聊排队在核心里，主进程看不到完整消息。
 * 核心提供读取与改写排队附件的命令后，在这两个方法里并入单聊的结果（见交接报告）。
 */
function createQueuedAttachmentAccess({ groupAdmission }) {
    return {
        snapshot: () => groupAdmission.snapshot(),
        mutateQueuedMessageAttachments: request => groupAdmission.mutateQueuedMessageAttachments(request),
    };
}

module.exports = { createTopicSubmission, createTopicIdleGate, createQueuedAttachmentAccess, coreTopic };
