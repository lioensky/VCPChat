// Flowlockmodules/flowlock.js
// 心流锁在窗口里的一面：只显示状态、发启停。
// 会话、心跳定时与“下一轮发不发”的判断都在主进程（modules/services/flowlockService.js），
// 所以窗口刷新或关掉，心流照常进行；窗口（重新）载入时取一份现状，不靠补发错过的事件。

console.log('[Flowlock] Module loaded (display mirror).');

class FlowlockManager {
    constructor() {
        /** @type {Map<string, object>} agentId -> 主进程给的会话现状 */
        this.sessions = new Map();
        this.electronAPI = null;
        this.uiHelper = null;
        this.stopEvents = null;
        this.revision = 0; // 每换一次现状加一：迟到的首次读取不盖掉更新的事件
        this.ready = Promise.resolve();
    }

    /**
     * @param {Object} refs - { electronAPI, uiHelper }
     */
    initialize(refs) {
        if (!refs.electronAPI || !refs.uiHelper) {
            console.error('[Flowlock] Initialization failed: Missing required references.');
            return;
        }
        this.electronAPI = refs.electronAPI;
        this.uiHelper = refs.uiHelper;

        this.stopEvents?.();
        this.stopEvents = this.electronAPI.onFlowlockEvent?.(event => this.handleEvent(event)) || null;
        // 先订阅、再取现状：中间到的事件带的是更新的那一份。
        const revision = this.revision;
        this.ready = Promise.resolve(this.electronAPI.flowlockState?.())
            .then(sessions => { if (Array.isArray(sessions) && this.revision === revision) this.applySessions(sessions); })
            .catch(error => console.error('[Flowlock] Failed to read state:', error));
    }

    /** 主进程的显示事件：state（全部会话的现状）、toast、heartbeat（一轮心跳发出）、topics（话题列表该重读）。 */
    handleEvent(event) {
        if (!event) return;
        if (event.type === 'state') this.applySessions(event.sessions);
        else if (event.type === 'toast') this.uiHelper?.showToastNotification?.(event.message, event.level);
        else if (event.type === 'heartbeat') {
            this.triggerSidebarHeartbeat(event.agentId);
            this.triggerCurrentHeaderHeartbeat(event.agentId);
        } else if (event.type === 'topics') this.refreshTopicListIfSelected(event.agentId);
    }

    /** 换成主进程给的现状，并把变了的 Agent 的指示（侧栏光环、标题）跟上。 */
    applySessions(list) {
        const next = new Map((Array.isArray(list) ? list : []).map(session => [session.agentId, session]));
        const before = this.sessions;
        this.sessions = next;
        this.revision++;
        for (const agentId of new Set([...before.keys(), ...next.keys()])) {
            const was = before.get(agentId)?.status === 'active';
            const now = next.get(agentId)?.status === 'active';
            if (was === now) continue;
            this.updateSidebarIndicator(agentId, now);
            this.updateCurrentHeaderIndicator(agentId, now);
        }
    }

    /** 把意图交给主进程；答复里带着做完之后的现状，调用方随后的同步查询就是新的。 */
    async control(command, payload = {}) {
        if (!this.electronAPI?.flowlockControl) return { success: false, message: '心流锁不可用' };
        const result = await this.electronAPI.flowlockControl(command, payload);
        if (Array.isArray(result?.sessions)) this.applySessions(result.sessions);
        return result;
    }

    /**
     * 启动心流锁
     * @param {string} agentId
     * @param {string} topicId
     * @param {Object} options - { startImmediately, prompt, delaySeconds }
     */
    async start(agentId, topicId, options = {}) {
        // 兼容旧接口 start(agentId, topicId, startImmediately)。
        if (typeof options === 'boolean') options = { startImmediately: options };
        if (!agentId || !topicId) return { success: false, message: '缺少 agentId 或 topicId' };
        return this.control('start', { agentId, topicId, options });
    }

    /**
     * 停止指定 Agent 的心流锁；不给 agentId 时停当前可见的 Agent。
     * @param {string} [agentId]
     * @param {Object} [options] - { silent?: boolean }
     */
    async stop(agentId, options = {}) {
        if (typeof agentId === 'object' && agentId !== null) {
            options = agentId;
            agentId = null;
        }
        const resolvedAgentId = agentId || window.VCPMainChatState?.snapshot?.()?.selectedItem?.id;
        if (!this.sessions.has(resolvedAgentId)) return { success: false, message: '心流锁未运行' };
        return this.control('stop', { agentId: resolvedAgentId, options });
    }

    async stopAll() {
        return this.control('stop-all');
    }

    /** 用户切到某个话题：它有还没认领的派工请求时，请主进程按话题认领并点火。 */
    async claimPendingTopicForSelection(agentId, topicId) {
        if (!agentId || !topicId) return { success: false, code: 'INVALID_ARGS' };
        if (this.isTopicLocked(agentId, topicId)) return { success: true, alreadyLocked: true };
        return this.control('claim-selection', { agentId, topicId });
    }

    refreshTopicListIfSelected(agentId) {
        try {
            const currentSelected = window.VCPMainChatState?.snapshot?.()?.selectedItem;
            if (currentSelected?.type === 'agent' && currentSelected.id === agentId) {
                window.topicListManager?.loadTopicList?.();
            }
        } catch (refreshError) {
            console.warn('[Flowlock] Failed to refresh topic list after claim:', refreshError);
        }
    }

    /**
     * 窗口开始压缩一个话题的上下文：请主进程让这个话题的心跳让路。
     * 立刻返回一张凭据（主进程的答复在里面），压缩存好后交给 resumeAfterContextCompaction。
     */
    suspendForContextCompaction(agentId, topicId) {
        if (!this.electronAPI?.flowlockControl) return null;
        const granted = this.electronAPI.flowlockControl('suspend', { agentId, topicId })
            .then(result => {
                if (Array.isArray(result?.sessions)) this.applySessions(result.sessions);
                return result?.lease || null;
            })
            .catch(error => { console.error('[Flowlock] suspend failed:', error); return null; });
        return Object.freeze({ agentId, topicId, granted });
    }

    /** 压缩已经存好：恢复心跳。 */
    resumeAfterContextCompaction(lease) {
        if (!lease) return false;
        void lease.granted.then(token => token && this.control('resume', { lease: token }))
            .catch(error => console.error('[Flowlock] resume failed:', error));
        return true;
    }

    /** 压缩结束（成败都算）。失败的会话保持挂起，等下一次压缩成功。 */
    endContextCompaction(lease) {
        if (!lease) return;
        void lease.granted.then(token => token && this.control('compaction-ended', { lease: token }))
            .catch(error => console.error('[Flowlock] compaction end failed:', error));
    }

    setCustomPrompt(agentId, prompt) {
        if (!this.sessions.has(agentId)) {
            console.warn(`[Flowlock] Cannot set prompt: no active session for ${agentId}`);
            return;
        }
        void this.control('prompt', { agentId, prompt }).catch(error => console.error('[Flowlock] prompt failed:', error));
    }

    setNextHeartbeat(agentId, seconds) {
        if (!this.sessions.has(agentId)) return;
        void this.control('heartbeat', { agentId, seconds }).catch(error => console.error('[Flowlock] heartbeat failed:', error));
    }

    isAgentLocked(agentId) {
        return this.sessions.get(agentId)?.status === 'active';
    }

    isTopicLocked(agentId, topicId) {
        const session = this.sessions.get(agentId);
        return !!(session && session.status === 'active' && session.topicId === topicId);
    }

    getLockedTopicId(agentId) {
        const session = this.sessions.get(agentId);
        return (session && session.status === 'active') ? session.topicId : null;
    }

    getActiveAgents() {
        return [...this.sessions.values()].filter(session => session.status === 'active').map(session => ({
            agentId: session.agentId,
            topicId: session.topicId,
            round: session.round,
            startedAt: session.startedAt,
            nextHeartbeatAt: session.nextHeartbeatAt
        }));
    }

    getSession(agentId) {
        const session = this.sessions.get(agentId);
        return session ? { ...session } : null;
    }

    /**
     * 兼容旧接口：返回全局状态
     * 如果有任何活动 Session，返回第一个；否则返回非活动状态。
     */
    getState() {
        for (const session of this.sessions.values()) {
            if (session.status === 'active') {
                return {
                    isActive: true,
                    isProcessing: !!session.activeMessageId,
                    currentAgentId: session.agentId,
                    currentTopicId: session.topicId,
                    retryCount: session.retryCount,
                    maxRetries: session.maxRetries,
                    round: session.round
                };
            }
        }
        return {
            isActive: false,
            isProcessing: false,
            currentAgentId: null,
            currentTopicId: null,
            retryCount: 0,
            maxRetries: 3,
            round: 0
        };
    }

    /**
     * 同步当前可见聊天标题的 Flowlock 状态。
     * 切换 Agent 后也可无参数调用，以当前可见 Agent 的真实 Session 为准。
     */
    syncCurrentHeaderIndicator() {
        const currentItem = window.VCPMainChatState?.snapshot?.()?.selectedItem;
        const header = document.getElementById('currentChatAgentName');
        if (!header) return;

        const shouldActivate = currentItem?.type === 'agent'
            && this.isAgentLocked(currentItem.id);
        header.classList.toggle('flowlock-active', shouldActivate);

        if (!shouldActivate) {
            header.classList.remove('flowlock-heartbeat');
            header.style.removeProperty('--flowlock-rotate-direction');
            header.style.removeProperty('--flowlock-heartbeat-rotate');
        }
    }

    updateCurrentHeaderIndicator(agentId, active) {
        const currentItem = window.VCPMainChatState?.snapshot?.()?.selectedItem;
        if (currentItem?.type !== 'agent' || currentItem.id !== agentId) return;

        const header = document.getElementById('currentChatAgentName');
        if (!header) return;

        header.classList.toggle('flowlock-active', active);
        header.style.setProperty('--flowlock-rotate-direction', Math.random() < 0.5 ? '-1' : '1');

        if (!active) {
            header.classList.remove('flowlock-heartbeat');
            header.style.removeProperty('--flowlock-heartbeat-rotate');
        }
    }

    triggerCurrentHeaderHeartbeat(agentId) {
        const currentItem = window.VCPMainChatState?.snapshot?.()?.selectedItem;
        if (currentItem?.type !== 'agent' || currentItem.id !== agentId) return;

        const header = document.getElementById('currentChatAgentName');
        if (!header) return;

        header.style.setProperty('--flowlock-heartbeat-rotate', Math.random() < 0.5 ? '-1' : '1');
        // 重置类以保证连续两次心跳均可重新触发动画。
        header.classList.remove('flowlock-heartbeat');
        void header.offsetWidth;
        header.classList.add('flowlock-heartbeat');
        setTimeout(() => header.classList.remove('flowlock-heartbeat'), 800);
    }

    /**
     * 更新侧栏 Agent 状态指示器
     * @param {string} agentId
     * @param {boolean} active
     */
    updateSidebarIndicator(agentId, active) {
        const escapedAgentId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(agentId)
            : String(agentId).replace(/["\\]/g, '\\$&');
        const itemElement = document.querySelector(`#agentList li[data-item-id="${escapedAgentId}"][data-item-type="agent"]`);
        if (!itemElement) return;

        const avatarWrapper = itemElement.querySelector('.avatar-wrapper');
        if (!avatarWrapper) return;

        if (active) {
            avatarWrapper.classList.add('flowlock-active-ring');
        } else {
            avatarWrapper.classList.remove('flowlock-active-ring');
            avatarWrapper.classList.remove('flowlock-heartbeat-ring');
        }
    }

    /**
     * 触发侧栏心跳动画
     * @param {string} agentId
     */
    triggerSidebarHeartbeat(agentId) {
        const escapedAgentId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(agentId)
            : String(agentId).replace(/["\\]/g, '\\$&');
        const itemElement = document.querySelector(`#agentList li[data-item-id="${escapedAgentId}"][data-item-type="agent"]`);
        if (!itemElement) return;

        const avatarWrapper = itemElement.querySelector('.avatar-wrapper');
        if (!avatarWrapper) return;

        avatarWrapper.classList.add('flowlock-heartbeat-ring');
        setTimeout(() => {
            avatarWrapper.classList.remove('flowlock-heartbeat-ring');
        }, 800);
    }


    /**
     * 页面卸载时调用：只收起显示。会话在主进程，不随窗口结束。
     */
    cleanup() {
        const header = document.getElementById('currentChatAgentName');
        header?.classList.remove('flowlock-active', 'flowlock-heartbeat');
        this.stopEvents?.();
        this.stopEvents = null;
        this.sessions = new Map();
    }
}

// 创建全局单例
const flowlockManager = new FlowlockManager();

// 导出到window对象供其他模块使用
window.flowlockManager = flowlockManager;

console.log('[Flowlock] Manager instance created and exposed globally (display mirror).');
