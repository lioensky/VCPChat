import { createChatOperations } from '../chat/chatOperation.js';
import { createChatSurface } from '../chat/chatSurface.js';

/**
 * Owns the main chat Surface composition. This module deliberately receives
 * already-created providers; it does not discover renderer globals or bind
 * application services itself. Replies are projected by the chat core client
 * (chatCoreClient → streamProjection); nothing here sends or receives them.
 */
export function createMainChatComposition({
    root,
    messageInput,
    messageRenderer,
    streamProjection,
    chatRepository,
    presentationState,
    renderDependencies,
    chatManager,
    currentSelection,
    currentTopicId,
    chatWindow,
    interrupt,
    showForwardModal,
    provideCapabilities,
    capabilitySnapshot,
    settings,
    createInternalRenderer,
    disposeCapabilities,
}) {
    if (!root || !messageRenderer || !chatRepository) {
        throw new TypeError('MainChatComposition requires root, renderer and repository');
    }
    let focusRecoveryGeneration = 0;
    const recoverFocusedConversation = () => {
        const selection = currentSelection?.();
        const topicId = currentTopicId?.();
        const itemId = selection?.id;
        const itemType = selection?.type || 'agent';
        if (!itemId || !topicId || typeof streamProjection?.reconcileConversation !== 'function') return;

        const generation = ++focusRecoveryGeneration;
        Promise.resolve(streamProjection.reconcileConversation({ itemType, itemId, topicId }))
            .catch(error => {
                if (generation === focusRecoveryGeneration) {
                    console.warn('[MainChatComposition] Focus recovery failed:', error);
                }
            });
    };
    chatWindow?.addEventListener?.('focus', recoverFocusedConversation);
    const surface = createChatSurface({
        root,
        renderer: messageRenderer,
        repository: chatRepository,
        focusTarget: messageInput,
        mode: 'interactive',
        operations: createChatOperations({
            send: request => chatManager?.sendMessage?.(request),
            cancel: () => interrupt(),
        }),
        presentationState,
        disposeRenderer: async () => {
            await messageRenderer.disposeRootResources(root);
            messageRenderer.disposeRendererResources();
            await streamProjection?.dispose?.();
        },
    });
    messageRenderer.initializeMessageRenderer({
        ...renderDependencies,
        chatDomRenderer: surface.renderer,
    });

    let disposed = false;
    const dispose = async () => {
        if (disposed) return;
        disposed = true;
        chatWindow?.removeEventListener?.('beforeunload', unloadHandler);
        await surface.dispose();
        focusRecoveryGeneration += 1;
        chatWindow?.removeEventListener?.('focus', recoverFocusedConversation);
        await disposeCapabilities?.();
    };
    const unloadHandler = () => { void dispose(); };
    chatWindow?.addEventListener?.('beforeunload', unloadHandler, { once: true });

    const release = provideCapabilities?.({
        repository: chatRepository,
        getSnapshot: capabilitySnapshot,
        createRenderer: createInternalRenderer,
        manager: chatManager,
        presentation: presentationState,
        settings,
    }) || null;

    messageRenderer.setContextMenuDependencies({ showForwardModal });

    return Object.freeze({
        surface,
        domRenderer: surface.renderer,
        releaseCapabilities: release,
        dispose,
    });
}
