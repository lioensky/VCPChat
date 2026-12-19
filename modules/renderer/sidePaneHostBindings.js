export function createSidePaneHostBindings({ win, chatAPI, uiHelper, chatManager, selectedItemRef, topicIdRef, toggleChatBtn, controller, restoreSessions, terminalPool }) {
    const notify = (message, type) => uiHelper?.showToastNotification?.(message, type);
    const owners = [];
    const subscriptions = { add: owner => owners.push(owner) };
    // 侧栏按钮取代了铃铛，右键照旧打开监控面板
    if (toggleChatBtn) {
        const onToggleContextMenu = (e) => {
            e.preventDefault();
            if (chatAPI?.openRAGObserverWindow) {
                chatAPI.openRAGObserverWindow();
            } else {
                notify('功能缺失: preload.js需要更新。', 'error');
            }
        };
        toggleChatBtn.addEventListener('contextmenu', onToggleContextMenu);
        subscriptions.add({ dispose: () => toggleChatBtn.removeEventListener('contextmenu', onToggleContextMenu) });
    }

    // 跟随主聊天：切换助手或话题时，侧栏换成那个话题的标签
    const syncSidePaneParent = async ({ item, topicId }) => {
        // 终端只跟随话题，群聊用群编号匹配。先切换再等历史加载。
        const topic = item?.id ? { itemType: item.type, itemId: item.id, topicId } : null;
        terminalPool?.setTopic(topic);
        if (item?.type !== 'agent') {
            // 群聊不挂辅助对话，但收起偏好仍属于当前群话题。
            controller.setParent(null, topic);
            return;
        }
        controller.setParent({ itemType: 'agent', itemId: item.id, topicId: topicId || '' });
        if (topicId) await restoreSessions?.(item.id, topicId);
    };
    const unbindSelection = chatManager?.onSelectionChange?.(syncSidePaneParent);
    if (unbindSelection) subscriptions.add({ dispose: unbindSelection });
    // 选中话题当下就换：长话题的历史要渲染好几秒，等提交的话侧栏一直停在上一个话题的辅助对话上
    const unbindIntent = chatManager?.onSelectionIntent?.(syncSidePaneParent);
    if (unbindIntent) subscriptions.add({ dispose: unbindIntent });
    const initialItem = selectedItemRef.get();
    if (initialItem?.id) syncSidePaneParent({ item: initialItem, topicId: topicIdRef.get() });


    return Object.freeze({ dispose() { owners.splice(0).forEach(owner => owner.dispose?.()); } });
}
