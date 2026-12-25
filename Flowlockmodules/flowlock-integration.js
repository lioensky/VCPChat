// Flowlockmodules/flowlock-integration.js
// Flowlock模块集成脚本 - 负责初始化和事件监听
// 多 Agent 并发架构：续写不再依赖当前 UI 状态，而是按指定 Agent/Topic 后台执行。

console.log('[Flowlock Integration] Loading integration script (multi-session)...');
let chatManagerProvider = null;
let settingsProvider = null;
const mainChatSnapshot = () => window.VCPMainChatState?.snapshot?.() || { selectedItem: null, topicId: null };

/**
 * 初始化Flowlock模块
 * 应在DOMContentLoaded后调用
 */
function initializeFlowlock() {
    console.log('[Flowlock Integration] Initializing Flowlock module...');

    if (!window.flowlockManager) {
        console.error('[Flowlock Integration] flowlockManager not found on window object!');
        return;
    }

    const electronAPI = window.electronAPI || (window.chatAPI);

    // 初始化flowlockManager
    window.flowlockManager.initialize({
        electronAPI: electronAPI,
        uiHelper: window.uiHelperFunctions,
        globalSettingsRef: {
            get: () => settingsProvider?.get?.() || {}
        },
        continueWritingForContext: continueWritingForContext
    });

    // 页面重载后只恢复明确且唯一的 pending 请求；冲突请求保持 pending 供人工处理。
    Promise.resolve(window.flowlockManager.recoverPendingRequests?.()).catch((error) => {
        console.error('[Flowlock Integration] Failed to recover pending requests:', error);
    });

    console.log('[Flowlock Integration] Flowlock module initialized successfully (multi-session).');
}

const FLOWLOCK_SYSTEM_PROMPT_PREFIX = '[系统提示:]';

/**
 * 规范化心跳提示词。若内容已经以 [系统提示:] 开头则保持不变，
 * 否则补充前缀，避免后端将 Flowlock 心跳识别为普通 user 发言。
 */
function normalizeFlowlockHeartbeatPrompt(prompt) {
    const normalized = typeof prompt === 'string' ? prompt.trim() : '';
    if (/^\[系统提示:\]/.test(normalized)) {
        return normalized;
    }
    return `${FLOWLOCK_SYSTEM_PROMPT_PREFIX}${normalized ? ` ${normalized}` : ''}`;
}


/**
 * 按指定 Agent/Topic 提交一轮心跳；不依赖当前 UI 状态。
 * 请求、收流与保存都在聊天核心，这里只提交意图；回复结束由聊天核心的事件通知 flowlockManager。
 * @param {Object} params - { agentId, topicId, prompt, isCurrent, onSubmit }
 */
async function continueWritingForContext(params) {
    const { agentId, topicId, prompt } = params;
    const chatAPI = window.chatAPI || window.electronAPI;
    const globalSettings = settingsProvider?.get?.() || {};

    if (!agentId || !topicId) {
        console.error('[Flowlock] continueWritingForContext: missing agentId or topicId');
        throw new Error('缺少 agentId 或 topicId');
    }

    if (!globalSettings.vcpServerUrl) {
        throw new Error('VCP 服务器 URL 未配置');
    }

    console.log(`[Flowlock] continueWritingForContext: agent=${agentId}, topic=${topicId}, prompt="${(prompt || '').substring(0, 50)}..."`);

    // 历史只用于决定默认提示词和发送前压缩
    let history = await chatAPI.getChatHistory(agentId, topicId);
    if (!history || history.error) {
        throw new Error(`无法读取历史记录: ${history?.error || 'unknown'}`);
    }
    history = history.filter(msg => !msg.isThinking);

    const agentConfig = await chatAPI.getAgentConfig(agentId);
    if (agentConfig && agentConfig.error) {
        throw new Error(`无法获取 Agent 配置: ${agentConfig.error}`);
    }

    if (typeof chatManagerProvider?.prepareFlowlockContext === 'function') {
        history = await chatManagerProvider.prepareFlowlockContext({
            agentId, topicId, history, agentConfig, prompt: prompt || '',
        });
    }

    let temporaryPrompt = prompt;
    if (!temporaryPrompt || !temporaryPrompt.trim()) {
        temporaryPrompt = history.some(msg => msg.role === 'assistant')
            ? globalSettings.continueWritingPrompt || '[系统提示:] 请继续。若当前已无值得继续推进的任务或话题，请输出 [[Flowlock::Stop]] 关闭心流锁心跳。'
            : '';
    }
    // 所有 Flowlock 心跳消息必须使用系统提示标记；已有前缀时不重复添加。
    temporaryPrompt = normalizeFlowlockHeartbeatPrompt(temporaryPrompt);

    if (params.isCurrent && !params.isCurrent()) throw new Error('心流会话已停止、切换或挂起');
    if (chatManagerProvider?.isContextCompacting?.({ itemId: agentId, itemType: 'agent', topicId })) {
        throw new Error('上下文压缩期间不能发送心流心跳');
    }

    // 回复事件可能先于命令返回到达，提交前就开始等
    params.onSubmit?.();
    const result = await chatAPI.chatCoreCommand('submit', {
        topic: { ownerType: 'agent', ownerId: agentId, topicId },
        trigger: 'reply',
        prompt: temporaryPrompt,
        immediate: true,
    });
    if (!result?.success) {
        // 核心因话题忙而拒绝时，沿用改期处理
        throw Object.assign(new Error(`话题暂不可续写：${result?.error || result?.code || '占用中'}`), {
            code: result?.code === 'CONFLICT' ? 'TOPIC_BUSY' : result?.code,
        });
    }
}

/** 心流锁只作用于助手的话题；没有选中时不处理，群聊没有对应的助手配置，启动后只会连续失败 */
function isAgentTopic(item, topicId) {
    return item?.type === 'agent' && Boolean(item.id && topicId);
}

/**
 * 设置右键和中键事件监听
 */
function setupFlowlockInteractions() {
    const chatNameElement = document.getElementById('currentChatAgentName');
    if (!chatNameElement) {
        console.warn('[Flowlock Integration] Chat name element not found.');
        return;
    }

    // 右键菜单 - 启动/停止心流锁
    chatNameElement.addEventListener('contextmenu', async (e) => {
        if (!window.flowlockManager) return;

        e.preventDefault();

        const { selectedItem: currentItem, topicId: currentTopic } = mainChatSnapshot();

        if (!isAgentTopic(currentItem, currentTopic)) {
            if (window.uiHelperFunctions?.showToastNotification) {
                window.uiHelperFunctions.showToastNotification('请先选择一个Agent和话题', 'warning');
            }
            return;
        }

        // 如果该 Agent 已经激活，则停止
        if (window.flowlockManager.isAgentLocked(currentItem.id)) {
            await window.flowlockManager.stop(currentItem.id);
        } else {
            // 启动心流锁（不立即续写）
            await window.flowlockManager.start(currentItem.id, currentTopic, { startImmediately: false });
        }
    });

    // 中键点击 - 启动并立即续写 / 停止
    chatNameElement.addEventListener('mousedown', async (e) => {
        if (e.button !== 1) return; // 只处理中键

        e.preventDefault();
        e.stopPropagation();

        if (!window.flowlockManager) return;

        const { selectedItem: currentItem, topicId: currentTopic } = mainChatSnapshot();

        if (!isAgentTopic(currentItem, currentTopic)) {
            if (window.uiHelperFunctions?.showToastNotification) {
                window.uiHelperFunctions.showToastNotification('请先选择一个Agent和话题', 'warning');
            }
            return;
        }

        if (window.flowlockManager.isAgentLocked(currentItem.id)) {
            // 如果已激活，则停止
            await window.flowlockManager.stop(currentItem.id);
        } else {
            // 启动心流锁并立即续写
            await window.flowlockManager.start(currentItem.id, currentTopic, { startImmediately: true });
        }
    });

    console.log('[Flowlock Integration] Event listeners setup complete.');
}

/**
 * 设置快捷键监听
 */
function setupFlowlockShortcuts() {
    document.addEventListener('keydown', async (e) => {
        // Command/Ctrl + G - 启动心流锁并立即续写 / 停止心流锁
        if ((e.metaKey || e.ctrlKey) && e.key === 'g') {
            e.preventDefault();

            if (!window.flowlockManager) return;

            const { selectedItem: currentItem, topicId: currentTopic } = mainChatSnapshot();

            if (!isAgentTopic(currentItem, currentTopic)) {
                if (window.uiHelperFunctions?.showToastNotification) {
                    window.uiHelperFunctions.showToastNotification('请先选择一个Agent和话题', 'warning');
                }
                return;
            }

            if (window.flowlockManager.isAgentLocked(currentItem.id)) {
                // 如果已激活，则停止
                await window.flowlockManager.stop(currentItem.id);
            } else {
                // 启动心流锁并立即续写
                await window.flowlockManager.start(currentItem.id, currentTopic, { startImmediately: true });
            }
        }
    });

    console.log('[Flowlock Integration] Shortcuts setup complete.');
}

/**
 * 主初始化函数
 */
function initializeFlowlockIntegration(dependencies = {}) {
    try {
        const provider = dependencies.chatManager;
        if (!provider || typeof provider.loadChatHistory !== 'function' || provider.isReady?.() === false) {
            throw new TypeError('Flowlock integration requires a ready ChatManager provider.');
        }
        if (chatManagerProvider && chatManagerProvider !== provider) {
            throw new Error('Flowlock ChatManager provider is already registered.');
        }
        if (!dependencies.settings || typeof dependencies.settings.get !== 'function') {
            throw new TypeError('Flowlock integration requires a settings provider.');
        }
        chatManagerProvider = provider;
        settingsProvider = dependencies.settings;
        initializeFlowlock();
        setupFlowlockInteractions();
        setupFlowlockShortcuts();

        // 页面卸载时清理
        const cleanup = () => {
            if (window.flowlockManager) {
                window.flowlockManager.cleanup();
            }
        };
        if (dependencies.listenerOwner?.add) dependencies.listenerOwner.add(window, 'beforeunload', cleanup, { once: true });
        else window.addEventListener('beforeunload', cleanup, { once: true });

        console.log('[Flowlock Integration] Full integration complete (multi-session).');
    } catch (error) {
        console.error('[Flowlock Integration] Initialization failed:', error);
    }
}

// 导出到全局作用域
window.initializeFlowlockIntegration = initializeFlowlockIntegration;

console.log('[Flowlock Integration] Integration script loaded (multi-session).');
