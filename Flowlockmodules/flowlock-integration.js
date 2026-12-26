// Flowlockmodules/flowlock-integration.js
// Flowlock模块集成脚本 - 负责初始化和事件监听
// 心流的会话与心跳在主进程（modules/services/flowlockService.js）；这里只接标题栏的启停入口与快捷键。

console.log('[Flowlock Integration] Loading integration script (multi-session)...');
let chatManagerProvider = null;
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

    // 初始化flowlockManager：订阅主进程的显示事件并取一份现状
    window.flowlockManager.initialize({
        electronAPI: electronAPI,
        uiHelper: window.uiHelperFunctions,
    });

    console.log('[Flowlock Integration] Flowlock module initialized successfully (multi-session).');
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
        chatManagerProvider = provider;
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
