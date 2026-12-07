const freezeSelection = value => Object.freeze(value && typeof value === 'object' ? { ...value } : {
    id: null, type: null, name: null, avatarUrl: null, config: null,
});

const cloneReadOnly = value => {
    if (!value || typeof value !== 'object') return value;
    if (Array.isArray(value)) return Object.freeze(value.map(cloneReadOnly));
    return Object.freeze(Object.fromEntries(
        Object.entries(value).map(([key, nested]) => [key, cloneReadOnly(nested)])
    ));
};

/**
 * Owns the main chat's current selection without exposing mutable globals.
 * onHistoryChange 在每次写入当前记录后调用（不带参数），用来发布「记录改了」。
 */
export function createMainChatStateAuthority(initial = {}, { onHistoryChange = null, onSelectionChange = null } = {}) {
    let selectedItem = freezeSelection(initial.selectedItem);
    let topicId = initial.topicId ?? null;
    let conversationRevision = 0;
    let history = Array.isArray(initial.history) ? [...initial.history] : [];

    const snapshot = () => Object.freeze({ selectedItem, topicId, history: Object.freeze([...history]) });
    const consumerSnapshot = () => Object.freeze({
        selectedItem: cloneReadOnly(selectedItem),
        topicId,
        history: cloneReadOnly(history),
    });
    const historyRef = Object.freeze({
        get: () => history,
        set(value) {
            history = Array.isArray(value) ? [...value] : [];
            try { onHistoryChange?.(); } catch (error) { console.error('[MainChatState] history listener failed:', error); }
            return history;
        },
    });
    const selectedItemRef = Object.freeze({
        get: () => selectedItem,
        set(value) {
            const next = freezeSelection(value);
            if (next.id !== selectedItem.id || next.type !== selectedItem.type) conversationRevision++;
            selectedItem = next;
            try { onSelectionChange?.(); } catch (error) { console.error('[MainChatState] selection listener failed:', error); }
            return selectedItem;
        },
    });
    const topicIdRef = Object.freeze({
        get: () => topicId,
        set(value) {
            const next = value ?? null;
            if (next !== topicId) conversationRevision++;
            topicId = next;
            try { onSelectionChange?.(); } catch (error) { console.error('[MainChatState] topic listener failed:', error); }
            return topicId;
        },
    });
    const consumer = Object.freeze({ snapshot: consumerSnapshot });

    return Object.freeze({
        consumer,
        snapshot,
        selectedItemRef,
        topicIdRef,
        getConversationRevision: () => conversationRevision,
        setSelectedItem(value) {
            return selectedItemRef.set(value);
        },
        setTopicId(value) {
            return topicIdRef.set(value);
        },
        historyRef,
    });
}
