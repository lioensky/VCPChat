'use strict';

(function expose(root, make) {
    const api = make();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root && typeof root === 'object') root.topicUnread = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, () => {
    const AUTHORITATIVE_UNREAD_SOURCES = Object.freeze([
        'manual',
        'plugin',
        'deskpet',
        'sync',
        'auto',
    ]);
    const AUTHORITATIVE_SOURCE_SET = new Set(AUTHORITATIVE_UNREAD_SOURCES);

    const COMPACTION_CHECKPOINT_KIND = 'vchat-context-checkpoint';

    function isAuthoritativeUnreadSource(source) {
        return typeof source === 'string' && AUTHORITATIVE_SOURCE_SET.has(source);
    }

    /**
     * 对齐 modules/chat/contextCompactionState.js 的压缩快照判定，
     * 防止后台自主 Flowlock 自动上下文压缩产生的 role='user' 快照被误判为真人参与发言。
     */
    function isContextCheckpoint(message) {
        return Boolean(
            message &&
            message.role === 'user' &&
            message.contextCompaction?.kind === COMPACTION_CHECKPOINT_KIND &&
            message.contextCompaction?.version === 1 &&
            typeof message.contextCompaction.checkpoint === 'string'
        );
    }

    function isRealUserMessage(message) {
        return Boolean(
            message &&
            message.role === 'user' &&
            message.isThinking !== true &&
            !isContextCheckpoint(message)
        );
    }

    function hasUserParticipation(history) {
        return Array.isArray(history) && history.some(isRealUserMessage);
    }

    /**
     * 统计完全由 AI/插件主动发起、尚无真人发言的新话题消息条数。
     * 系统消息、思考占位与上下文压缩快照不参与计数；一旦出现过真人用户消息则返回 0。
     */
    function countAutoUnreadMessages(history) {
        if (!Array.isArray(history) || history.length === 0) return 0;
        let assistantCount = 0;
        for (const message of history) {
            if (!message || message.role === 'system' || message.isThinking === true || isContextCheckpoint(message)) {
                continue;
            }
            if (message.role === 'user') return 0;
            if (message.role === 'assistant') assistantCount += 1;
        }
        return assistantCount;
    }

    /**
     * 仅针对历史遗留数据（topic.unread === true 但无显式 unreadSource）判断是否为
     * 用户早已参与发言却未落盘清零的残留标记。凡带显式权威 unreadSource 的未读标记均有效。
     */
    function isStaleLegacyUnreadMarker(topic, history) {
        if (topic?.unread !== true) return false;
        if (isAuthoritativeUnreadSource(topic.unreadSource)) return false;
        return hasUserParticipation(history);
    }

    function hasValidPersistentUnreadMarker(topic, history) {
        if (topic?.unread !== true) return false;
        return !isStaleLegacyUnreadMarker(topic, history);
    }

    /**
     * 统一未读状态推导（唯信磁盘持久化 topic.unread === true 为唯一前置门控）：
     * - 0: 已读（topic.unread !== true，或无 unreadSource 的历史遗留残留标记）
     * - >0: AI/插件主动新建且用户尚未参与发言的话题未读消息条数
     * - -1: 仅显示未读标记/圆点（手动未读、已有用户发言话题的新增桌宠/同步/插件未读、或刚建题待入场）
     */
    function calculateTopicUnreadCount(topic, history) {
        if (topic?.unread !== true) return 0;
        if (topic.unreadSource === 'manual') return -1;

        const autoCount = countAutoUnreadMessages(history);
        if (autoCount > 0) return autoCount;

        return hasValidPersistentUnreadMarker(topic, history) ? -1 : 0;
    }

    return Object.freeze({
        AUTHORITATIVE_UNREAD_SOURCES,
        COMPACTION_CHECKPOINT_KIND,
        isAuthoritativeUnreadSource,
        isContextCheckpoint,
        isRealUserMessage,
        hasUserParticipation,
        countAutoUnreadMessages,
        isStaleLegacyUnreadMarker,
        hasValidPersistentUnreadMarker,
        calculateTopicUnreadCount,
    });
});
