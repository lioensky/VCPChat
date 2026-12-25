// Grouprenderer.js - Handles UI and logic for Agent Groups

window.GroupRenderer = (() => {
    let electronAPI;
    let globalSettings;
    let currentSelectedItemRef; // Reference to renderer's currentSelectedItem { get, set }
    let currentTopicIdRef;      // Reference to renderer's currentTopicId { get, set }
    let currentChatHistoryRef;  // Reference to renderer's current chat history { get, set }
    let messageRenderer;        // Reference to messageRenderer module
    let uiHelper;               // Reference to UI helper functions from renderer.js (openModal, closeModal, etc.)
    let mainRendererElements;   // Restore module-level mainRendererElements
    let selectAgentPromptForSettingsElementFromRenderer; // Specific variable for this element
    let agentSettingsContainerFromRenderer; // Specific variable for this element
    let selectedItemNameForSettingsElementFromRenderer; // 新增：用于存储 selectedItemNameForSettingsSpan 的引用
    let mainRendererFunctions;  // Reference to shared functions from renderer.js (loadItems, highlightActiveItem, etc.)
    let inviteAgentButtonsContainerRef; // 新增：用于存储邀请发言按钮容器的引用

    // DOM Elements specific to Group functionality (some might be created dynamically)
    let groupSettingsContainer;
    let groupSettingsForm;
    let groupNameInput, groupAvatarInput, groupAvatarPreview;
    let groupMembersListDiv, addRemoveMembersBtn;
    let groupChatModeSelect;
    let sequentialOrderContainer, sequentialSpeakerOrderList;
    let memberTagsContainer, memberTagsInputsDiv;
    let tagMatchModeSelect;
    let jevModeSettingsContainer, jevMemberStylesInputs;
    let jevNavigatorPrompt, jevSpeakerThreshold, jevContinueThreshold, jevStopThreshold;
    let jevMaxSpeakersPerRound, jevMaxAutonomousRounds, jevHistoryWindow, jevContinueDebounceMs;
    let groupPromptTextarea, invitePromptTextarea;
    let groupUseUnifiedModel, groupUnifiedModelContainer, groupUnifiedModelInput, openGroupModelSelectBtn;
    let groupEnableContextMessageWindow, groupContextMessageWindowContainer, groupContextMessageWindowSize;
    let deleteGroupBtn;

    // State for group settings
    let availableAgentsForGroup = []; // To populate member selection
    const groupSectionControllers = new Map();
    // 用户气泡从前端乐观提交到主进程确认期间，文件监听可能读到尚未包含
    // 该消息的旧快照。显式持有这些 ID，避免同步器把它们误判为外部删除。
    const pendingGroupUserMessageIds = new Set();
    let groupSettingsGeneration = 0;
    let groupSettingsReady = false;
    // Group settings save only on the Save button, like Agent settings. Track
    // unsaved edits the same way so the form shows 未保存更改 before a switch
    // throws them away.
    let groupSettingsDirty = false;
    let groupSettingsRevision = 0;
    let groupSlotsLoadPromise = null;

    function ensureGroupSlotsBridge() {
        if (window.VCPGroupSettingsSlots) return Promise.resolve(true);
        if (groupSlotsLoadPromise) return groupSlotsLoadPromise;

        // main.html 同步加载插槽脚本。这里仅容忍正在完成的脚本执行，
        // 不由业务 Renderer 动态创建 DOM 或注入第二份脚本。
        groupSlotsLoadPromise = new Promise(resolve => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                window.removeEventListener('vcp-group-settings-slots-ready', onReady);
                clearTimeout(timeoutId);
                resolve(Boolean(window.VCPGroupSettingsSlots));
            };
            const onReady = () => finish();
            const timeoutId = setTimeout(finish, 1000);
            window.addEventListener('vcp-group-settings-slots-ready', onReady, { once: true });
            queueMicrotask(() => {
                if (window.VCPGroupSettingsSlots) finish();
            });
        }).finally(() => {
            if (!window.VCPGroupSettingsSlots) groupSlotsLoadPromise = null;
        });

        return groupSlotsLoadPromise;
    }

    function setCurrentItemActionButtonText(button, text) {
        if (!button) return;
        const label = button.querySelector('.button-label');
        if (label) {
            label.textContent = text;
            return;
        }
        button.textContent = text;
    }

    function init(dependencies) {
        console.log('[GroupRenderer] init function CALLED. Dependencies received:', Object.keys(dependencies));
        electronAPI = dependencies.electronAPI;
        globalSettings = dependencies.globalSettingsRef;
        currentSelectedItemRef = dependencies.currentSelectedItemRef;
        currentTopicIdRef = dependencies.currentTopicIdRef;
        currentChatHistoryRef = dependencies.currentChatHistoryRef;
        messageRenderer = dependencies.messageRenderer;
        uiHelper = dependencies.uiHelper;
        mainRendererElements = dependencies.mainRendererElements; // Restore assignment
        console.log('[GroupRenderer INIT] mainRendererElements assigned in init. Value:', mainRendererElements);
        if (mainRendererElements) {
            console.log('[GroupRenderer INIT] mainRendererElements.currentChatNameH3 is:', mainRendererElements.currentChatNameH3 || mainRendererElements.currentChatAgentNameH3);
            console.log('[GroupRenderer INIT] mainRendererElements.currentAgentSettingsBtn is:', mainRendererElements.currentItemActionBtn); // Note: renderer.js uses currentItemActionBtn for this
        }
        mainRendererFunctions = dependencies.mainRendererFunctions;
        inviteAgentButtonsContainerRef = dependencies.inviteAgentButtonsContainerRef; // 新增

        if (mainRendererElements) {
            // console.log('[GroupRenderer INIT] Received mainRendererElements (already logged above):', mainRendererElements);
            // Still assign to specific vars for clarity in displayGroupSettingsPage and logging
            selectAgentPromptForSettingsElementFromRenderer = mainRendererElements.selectItemPromptForSettings;
            agentSettingsContainerFromRenderer = mainRendererElements.agentSettingsContainer;
            selectedItemNameForSettingsElementFromRenderer = mainRendererElements.selectedItemNameForSettingsSpan;

            console.log('[GroupRenderer INIT] mainRendererElements.selectItemPromptForSettings IS:', selectAgentPromptForSettingsElementFromRenderer);
            console.log('[GroupRenderer INIT] mainRendererElements.agentSettingsContainer IS:', agentSettingsContainerFromRenderer);
            console.log('[GroupRenderer INIT] mainRendererElements.selectedItemNameForSettingsSpan IS:', selectedItemNameForSettingsElementFromRenderer);

            if (selectAgentPromptForSettingsElementFromRenderer) {
                console.log('[GroupRenderer INIT] Attempting to access style of selectAgentPromptForSettingsElementFromRenderer:', selectAgentPromptForSettingsElementFromRenderer.style.display);
            } else {
                console.error('[GroupRenderer INIT] selectAgentPromptForSettingsElementFromRenderer is FALSY after assignment!');
            }
        } else {
            console.error('[GroupRenderer INIT] dependencies.mainRendererElements (and thus mainRendererElements) is undefined or null!');
        }

        // Resolve the schema-owned controls after the host is mounted.
        ensureGroupSettingsDOM(); // Ensure DOM for group settings is ready
        console.log('[GroupRenderer] Initialized with dependencies.');
        console.log('[GroupRenderer INIT] inviteAgentButtonsContainerRef received:', inviteAgentButtonsContainerRef ? 'Exists' : 'MISSING');
    }

    function ensureGroupSettingsDOM() {
        const settingsTab = document.getElementById('tabContentSettings');
        if (!settingsTab) {
            console.error("[GroupRenderer] tabContentSettings is not currently attached.");
            return false;
        }
        if (!window.VCPGroupSettingsSlots) {
            console.warn("[GroupRenderer] Group settings slots are not ready.");
            return false;
        }
        groupSettingsContainer = window.VCPGroupSettingsSlots.ensureSettingsSurface({ document, settingsTab });
        if (!groupSettingsContainer) return false;
        console.log("[GroupRenderer] schema-driven group settings surface ready.");
        // Now that DOM is ensured and populated, get element references
        return getGroupSettingsElements(); // Return true if elements are successfully retrieved
    }

    function resolveGroupContainer() {
        if (groupSettingsContainer && (groupSettingsContainer.isConnected || !document.contains(groupSettingsContainer))) {
            const surfaceHost = window.VCPSettingsSidebar?.getView?.('group');
            if (surfaceHost && (surfaceHost === groupSettingsContainer || surfaceHost.contains(groupSettingsContainer))) {
                return groupSettingsContainer;
            }
        }
        const surfaceHost = window.VCPSettingsSidebar?.getView?.('group') || document.getElementById('groupSettingsContainer');
        if (surfaceHost) groupSettingsContainer = surfaceHost;
        return groupSettingsContainer;
    }

    function resolveGroupForm() {
        if (groupSettingsForm && (groupSettingsForm.isConnected || !document.contains(groupSettingsForm))) {
            return groupSettingsForm;
        }
        const container = resolveGroupContainer();
        const form = container?.querySelector?.('#groupSettingsForm') || document.getElementById('groupSettingsForm');
        if (form) groupSettingsForm = form;
        return groupSettingsForm;
    }

    function getGroupControl(id) {
        if (!id) return null;
        const form = resolveGroupForm();
        return form?.querySelector?.(`#${id}`) || document.getElementById(id) || null;
    }

    function getGroupSettingsElements() {
        groupSettingsContainer = resolveGroupContainer();
        if (!groupSettingsContainer) {
            console.error('[GroupRenderer] groupSettingsContainer not found in DOM!');
            return false;
        }
        groupSettingsForm = resolveGroupForm();
        groupNameInput = getGroupControl('groupNameInput');
        groupAvatarInput = getGroupControl('groupAvatarInput');
        groupAvatarPreview = getGroupControl('groupAvatarPreview');
        groupMembersListDiv = getGroupControl('groupMembersList');
        groupChatModeSelect = getGroupControl('groupChatMode');
        sequentialOrderContainer = getGroupControl('sequentialOrderContainer');
        sequentialSpeakerOrderList = getGroupControl('sequentialSpeakerOrderList');
        // 新增：获取统一模型UI元素的引用
        groupUseUnifiedModel = getGroupControl('groupUseUnifiedModel');
        groupUnifiedModelContainer = getGroupControl('groupUnifiedModelContainer');
        groupUnifiedModelInput = getGroupControl('groupUnifiedModelInput');
        openGroupModelSelectBtn = getGroupControl('openGroupModelSelectBtn');
        groupEnableContextMessageWindow = getGroupControl('groupEnableContextMessageWindow');
        groupContextMessageWindowContainer = getGroupControl('groupContextMessageWindowContainer');
        groupContextMessageWindowSize = getGroupControl('groupContextMessageWindowSize');

        memberTagsContainer = getGroupControl('memberTagsContainer');
        memberTagsInputsDiv = getGroupControl('memberTagsInputs');
        tagMatchModeSelect = getGroupControl('tagMatchMode');
        jevModeSettingsContainer = getGroupControl('jevModeSettingsContainer');
        jevMemberStylesInputs = getGroupControl('jevMemberStylesInputs');
        jevNavigatorPrompt = getGroupControl('jevNavigatorPrompt');
        jevSpeakerThreshold = getGroupControl('jevSpeakerThreshold');
        jevContinueThreshold = getGroupControl('jevContinueThreshold');
        jevStopThreshold = getGroupControl('jevStopThreshold');
        jevMaxSpeakersPerRound = getGroupControl('jevMaxSpeakersPerRound');
        jevMaxAutonomousRounds = getGroupControl('jevMaxAutonomousRounds');
        jevHistoryWindow = getGroupControl('jevHistoryWindow');
        jevContinueDebounceMs = getGroupControl('jevContinueDebounceMs');
        groupPromptTextarea = getGroupControl('groupPrompt');
        invitePromptTextarea = getGroupControl('invitePrompt');
        deleteGroupBtn = getGroupControl('deleteGroupBtn'); // This is the button inside the group settings form

        const requiredControls = [
            groupSettingsForm,
            groupNameInput,
            groupAvatarInput,
            groupAvatarPreview,
            groupMembersListDiv,
            groupChatModeSelect,
            groupUseUnifiedModel,
            groupUnifiedModelContainer,
            groupUnifiedModelInput,
            groupEnableContextMessageWindow,
            groupContextMessageWindowContainer,
            groupContextMessageWindowSize,
            groupPromptTextarea,
            invitePromptTextarea
        ];
        if (requiredControls.some(control => !control)) {
            console.error('[GroupRenderer] Group settings surface is incomplete.');
            return false;
        }
        return true;
    }

    function getGroupSectionContainer(key) {
        return resolveGroupForm()?.querySelector(`.group-settings-section[data-section-key="${key}"]`) || null;
    }

    function createGroupSectionController(key, buildSummary) {
        const container = getGroupSectionContainer(key);
        if (!container) return null;

        const header = container.querySelector('.group-settings-section-header');
        const summary = container.querySelector('.group-settings-section-summary');
        const toggleBtn = container.querySelector('.group-settings-toggle-btn');
        if (!header || !summary || !toggleBtn) return null;

        const controller = {
            key,
            container,
            header,
            summary,
            toggleBtn,
            buildSummary,
            setCollapsed(collapsed) {
                this.container.classList.toggle('collapsed', !!collapsed);
            }
        };

        groupSectionControllers.set(key, controller);
        return controller;
    }

    function buildGroupPromptPreviewText(primaryText, secondaryText = '') {
        const normalizedPrimary = (primaryText || '').replace(/\s+/g, ' ').trim();
        const normalizedSecondary = (secondaryText || '').replace(/\s+/g, ' ').trim();

        if (!normalizedPrimary && !normalizedSecondary) {
            return '暂无提示词内容';
        }

        const previewSource = normalizedPrimary || normalizedSecondary;
        const preview = previewSource.length > 96
            ? `${previewSource.slice(0, 96)}...`
            : previewSource;

        if (!normalizedPrimary || !normalizedSecondary) {
            return preview;
        }

        return `${preview}\nInvitePrompt 已配置`;
    }

    function buildGroupIdentitySummary() {
        const name = groupNameInput?.value?.trim() || '未命名群组';
        const avatarSrc = groupAvatarPreview?.getAttribute('src') || 'assets/default_group_avatar.png';
        const memberCount = groupMembersListDiv
            ? groupMembersListDiv.querySelectorAll('input[type="checkbox"]:checked').length
            : 0;

        return {
            kind: 'identity',
            text: name,
            avatarSrc,
            meta: memberCount > 0 ? `${memberCount} 名成员` : '暂无成员'
        };
    }

    function buildGroupModeSummary() {
        const modeLabels = {
            sequential: '顺序发言',
            naturerandom: '自然随机',
            invite_only: '邀请发言',
            jev: 'JEV 智能群聊'
        };
        const tagModeLabels = {
            strict: '严格模式',
            natural: '自然模式'
        };

        const lines = [`模式: ${modeLabels[groupChatModeSelect?.value] || '未设置'}`];
        if (groupChatModeSelect?.value === 'sequential') {
            const orderedNames = Array.from(sequentialSpeakerOrderList?.querySelectorAll('.sequential-speaker-name') || [])
                .map(element => element.textContent.trim())
                .filter(Boolean);
            if (orderedNames.length > 0) {
                lines.push(`次序: ${orderedNames.join(' → ')}`);
            }
        } else if (groupChatModeSelect?.value === 'naturerandom') {
            lines.push(`Tag: ${tagModeLabels[tagMatchModeSelect?.value] || '严格模式'}`);
        } else if (groupChatModeSelect?.value === 'jev') {
            lines.push(`K: ${jevMaxSpeakersPerRound?.value || 3} · 截断: ${jevSpeakerThreshold?.value || 0.16}`);
        }
        return lines.join('\n');
    }

    function buildGroupModelSummary() {
        const modelSummary = groupUseUnifiedModel?.checked
            ? (groupUnifiedModelInput?.value?.trim() || '已启用统一模型，尚未选择')
            : '跟随成员模型';
        const contextSummary = groupEnableContextMessageWindow?.checked
            ? `上下文: 最近 ${groupContextMessageWindowSize?.value || 100} 楼`
            : '上下文: 不限制楼层';
        return `${modelSummary}\n${contextSummary}`;
    }

    function buildGroupPromptSummary() {
        return buildGroupPromptPreviewText(groupPromptTextarea?.value, invitePromptTextarea?.value);
    }

    function updateGroupSectionSummary(key) {
        const controller = groupSectionControllers.get(key);
        if (!controller) return;

        const summaryValue = controller.buildSummary();
        if (summaryValue && typeof summaryValue === 'object' && summaryValue.kind === 'identity') {
            window.VCPGroupSettingsSlots.renderSummary(controller.summary, summaryValue);
            return;
        }

        window.VCPGroupSettingsSlots.renderSummary(controller.summary, summaryValue);
    }

    function updateAllGroupSectionSummaries() {
        groupSectionControllers.forEach((_, key) => updateGroupSectionSummary(key));
    }

    function setupGroupSettingsSections() {
        groupSectionControllers.clear();
        createGroupSectionController('identity', buildGroupIdentitySummary);
        createGroupSectionController('mode', buildGroupModeSummary);
        createGroupSectionController('model', buildGroupModelSummary);
        createGroupSectionController('prompt', buildGroupPromptSummary);

        if (!groupSettingsForm?.dataset.summaryBindings) {
            const bindSummaryRefresh = (element, events = ['input']) => {
                if (!element || element.dataset.groupSummaryBound) return;
                events.forEach((eventName) => {
                    element.addEventListener(eventName, () => updateAllGroupSectionSummaries());
                });
                element.dataset.groupSummaryBound = 'true';
            };

            [
                groupNameInput,
                groupChatModeSelect,
                tagMatchModeSelect,
                groupUseUnifiedModel,
                groupUnifiedModelInput,
                groupEnableContextMessageWindow,
                groupContextMessageWindowSize,
                groupPromptTextarea,
                invitePromptTextarea
            ].forEach((element) => bindSummaryRefresh(element, ['input', 'change']));

            if (groupAvatarPreview && !groupAvatarPreview.dataset.groupSummaryObserverBound) {
                const avatarObserver = new MutationObserver(() => updateGroupSectionSummary('identity'));
                avatarObserver.observe(groupAvatarPreview, { attributes: true, attributeFilter: ['src'] });
                groupAvatarPreview.dataset.groupSummaryObserverBound = 'true';
            }

            groupSettingsForm.dataset.summaryBindings = 'true';
        }

        ['identity', 'mode', 'model', 'prompt'].forEach((key) => {
            const controller = groupSectionControllers.get(key);
            if (controller) controller.setCollapsed(true);
        });

        updateAllGroupSectionSummaries();
        document.dispatchEvent(new CustomEvent('vcp-settings-surface-updated', {
            detail: { kind: 'group', root: groupSettingsForm }
        }));
    }


    // Called by renderer.js when a group item is selected
    async function refreshGroupInviteButtonsForSelection(groupId, topicId, groupConfig) {
        if (groupConfig && ['invite_only', 'jev'].includes(groupConfig.mode)) {
            const membersDetails = await Promise.all(
                (groupConfig.members || []).map(async (id) => {
                    const config = await electronAPI.getAgentConfig(id);
                    return config;
                })
            );
            const selectedNow = currentSelectedItemRef?.get?.();
            if (selectedNow?.type !== 'group' || selectedNow.id !== groupId) return;
            const effectiveTopicId = topicId || currentTopicIdRef?.get?.();
            const validMembers = membersDetails.filter(m => m && !m.error);
            await displayInviteAgentButtons(groupId, effectiveTopicId, validMembers, groupConfig);
        } else {
            clearInviteAgentButtons();
        }
    }

    async function handleSelectGroup(groupId, groupName, groupAvatarUrl, groupConfig, options = {}) {
        const currentSelectedItem = currentSelectedItemRef.get();
        const managedByChatManager = options?.managedByChatManager === true;
        if (!managedByChatManager
            && currentSelectedItem.id === groupId
            && currentSelectedItem.type === 'group'
            && currentTopicIdRef.get()) {
            return; // Already selected this group and a topic is loaded
        }

        if (!managedByChatManager) {
            currentSelectedItemRef.set({ id: groupId, type: 'group', name: groupName, avatarUrl: groupAvatarUrl, config: groupConfig });
            currentTopicIdRef.set(null); // Reset topic
            messageRenderer.setCurrentSelectedItem(currentSelectedItemRef.get());
            messageRenderer.setCurrentTopicId(null);
            messageRenderer.setCurrentItemAvatar(groupAvatarUrl);
            messageRenderer.setCurrentItemAvatarColor(groupConfig?.avatarCalculatedColor || null);

            if (mainRendererElements.currentChatNameH3) {
                if (window.vcpChatHeader) window.vcpChatHeader.setTitle({ classic: `与群组 ${groupName} 聊天中`, capsule: `${groupName} (群组)` });
                else mainRendererElements.currentChatNameH3.textContent = `与群组 ${groupName} 聊天中`;
            }
            const chatAgentAvatar = document.getElementById('chatAgentAvatar');
            if (chatAgentAvatar) {
                chatAgentAvatar.src = groupAvatarUrl || 'assets/icon.png';
                chatAgentAvatar.alt = groupName || '';
            }
            if (mainRendererElements.currentItemActionBtn) {
                setCurrentItemActionButtonText(mainRendererElements.currentItemActionBtn, '新建群聊话题');
                mainRendererElements.currentItemActionBtn.title = `为群组 ${groupName} 新建群聊话题`;
                mainRendererElements.currentItemActionBtn.style.display = 'inline-flex';
            }

            mainRendererFunctions.highlightActiveItem(groupId, 'group');

            try {
                const topics = await electronAPI.getGroupTopics(groupId);
                if (topics && !topics.error && topics.length > 0) {
                    let topicToLoadId = topics[0].id;
                    const rememberedTopicId = localStorage.getItem(`lastActiveTopic_${groupId}_group`);
                    if (rememberedTopicId && topics.some(t => t.id === rememberedTopicId)) {
                        topicToLoadId = rememberedTopicId;
                    }
                    currentTopicIdRef.set(topicToLoadId);
                    messageRenderer.setCurrentTopicId(topicToLoadId);
                    await loadGroupChatHistory(groupId, topicToLoadId);
                } else if (topics.error) {
                    console.error(`加载群组 ${groupId} 的话题列表失败:`, topics.error);
                    messageRenderer.renderMessage({ role: 'system', content: `加载话题列表失败: ${topics.error}`, timestamp: Date.now() });
                } else if (groupConfig?.topicLibraryIntentionalEmpty === true) {
                    await loadGroupChatHistory(groupId, null);
                } else {
                    const defaultTopicResult = await electronAPI.createNewTopicForGroup(groupId, "主要群聊");
                    if (defaultTopicResult.success) {
                        currentTopicIdRef.set(defaultTopicResult.topicId);
                        messageRenderer.setCurrentTopicId(defaultTopicResult.topicId);
                        await loadGroupChatHistory(groupId, defaultTopicResult.topicId);
                    } else {
                        messageRenderer.renderMessage({ role: 'system', content: `创建默认话题失败: ${defaultTopicResult.error}`, timestamp: Date.now() });
                        await loadGroupChatHistory(groupId, null);
                    }
                }
            } catch (e) {
                console.error(`选择群组 ${groupId} 时发生错误: `, e);
                messageRenderer.renderMessage({ role: 'system', content: `选择群组时出错: ${e.message}`, timestamp: Date.now() });
            }

            mainRendererElements.messageInput.disabled = false;
            mainRendererElements.sendMessageBtn.disabled = false;
            mainRendererElements.attachFileBtn.disabled = false;
        }

        // 统一刷新群聊邀请/JEV控制栏（managedByChatManager 模式下话题与历史由 chatManager 原子接管，不重复加载）
        await refreshGroupInviteButtonsForSelection(groupId, currentTopicIdRef.get(), groupConfig);
    }


    async function displayGroupSettingsPage(groupId) {
        console.log('[GroupRenderer] displayGroupSettingsPage called for groupId:', groupId);
        const generation = ++groupSettingsGeneration;
        groupSettingsReady = false;

        const settingsSurface = window.VCPSettingsSidebar;
        let viewToken = settingsSurface?.show?.('group', { id: groupId });

        if (!window.VCPGroupSettingsSlots && !await ensureGroupSlotsBridge()) {
            console.error('[GroupRenderer] Failed to load the group settings slots bridge.');
            uiHelper?.showToastNotification?.('群组设置组件加载失败，请重新打开设置页面。', 'error');
            return;
        }
        if (generation !== groupSettingsGeneration) return;

        // Surface 可能在初始化阶段处于物理卸载状态；打开页面时必须重新挂载并解析。
        viewToken = settingsSurface?.show?.('group', { id: groupId }) || viewToken;
        if (!ensureGroupSettingsDOM()) {
            console.error('[GroupRenderer] Group settings DOM is unavailable after surface activation.');
            uiHelper?.showToastNotification?.('群组设置页面尚未准备完成，请重试。', 'error');
            return;
        }

        // Use the module-level specific references that were set during init
        // const localSelectPrompt = selectAgentPromptForSettingsElementFromRenderer; // No longer needed if mainRendererElements is used directly
        // const localAgentSettingsContainer = agentSettingsContainerFromRenderer; // No longer needed

        console.log('[GroupRenderer] selectAgentPromptForSettingsElementFromRenderer at start of displayGroupSettingsPage:', selectAgentPromptForSettingsElementFromRenderer);
        console.log('[GroupRenderer] agentSettingsContainerFromRenderer at start of displayGroupSettingsPage:', agentSettingsContainerFromRenderer);


        if (!getGroupSettingsElements()) {
            console.error('[GroupRenderer] getGroupSettingsElements() failed in displayGroupSettingsPage.');
            uiHelper?.showToastNotification?.('群组设置表单不完整，请重新打开设置页面。', 'error');
            return;
        }

        const groupConfig = await electronAPI.getAgentGroupConfig(groupId);
        if (generation !== groupSettingsGeneration || (settingsSurface && !settingsSurface.isCurrent(viewToken))) return;
        if (!groupConfig || groupConfig.error) {
            uiHelper?.showToastNotification ? uiHelper.showToastNotification(`加载群组配置失败: ${groupConfig?.error || '未知错误'}`, 'error') : console.error(`加载群组配置失败: ${groupConfig?.error || '未知错误'}`);
            settingsSurface?.show?.('prompt', { message: `加载群组 ${groupId} 配置失败。` });
            if (selectAgentPromptForSettingsElementFromRenderer) { // Use direct module-level ref
                selectAgentPromptForSettingsElementFromRenderer.textContent = `加载群组 ${groupId} 配置失败。`;
            } else {
                console.error('[GroupRenderer] selectAgentPromptForSettingsElementFromRenderer is undefined when trying to show error for groupConfig load failure.');
            }
            return;
        }

        // The surface owns view attachment/detachment. Keep the historical
        // references only for text compatibility with upstream callers.
        // 保留本次加载的 viewToken，不重复 show 使令牌失效。

        const titleSpan = selectedItemNameForSettingsElementFromRenderer || document.getElementById('selectedItemNameForSettings') || document.getElementById('selectedAgentNameForSettings');
        if (titleSpan) {
            titleSpan.textContent = groupConfig.name || groupId;
        }
        const editingGroupIdInput = getGroupControl('editingGroupId');
        if (editingGroupIdInput) editingGroupIdInput.value = groupId;

        groupNameInput.value = groupConfig.name || '';
        for (const key of ['toolPresentation', 'toolExpansion']) {
            const control = getGroupControl(`group${key[0].toUpperCase()}${key.slice(1)}`);
            if (control) {
                control.value = groupConfig[key] || 'inherit';
                if (!control.value) control.value = 'inherit';
                control.dispatchEvent(new (control.ownerDocument.defaultView.CustomEvent)('vcp-uiux-sync', { bubbles: true }));
            }
        }
        groupAvatarPreview.hidden = false;
        groupAvatarPreview.src = groupConfig.avatarUrl
            ? `${groupConfig.avatarUrl}?t=${Date.now()}`
            : 'assets/default_group_avatar.png';
        groupAvatarInput.value = ''; // Clear file input
        mainRendererFunctions.setCroppedFile?.('group', null);
        sequentialSpeakerOrderList?.replaceChildren();
        memberTagsInputsDiv?.replaceChildren();
        jevMemberStylesInputs?.replaceChildren();

        groupChatModeSelect.value = groupConfig.mode || 'sequential';
        const persistedNaturalSettings = groupConfig.modeSettings?.naturerandom || {};
        if (tagMatchModeSelect) {
            tagMatchModeSelect.value = persistedNaturalSettings.tagMatchMode || groupConfig.tagMatchMode || 'strict';
        }
        const jevSettings = groupConfig.modeSettings?.jev || {};
        jevNavigatorPrompt.value = jevSettings.navigatorPrompt || '';
        jevSpeakerThreshold.value = jevSettings.speakerThreshold ?? 0.16;
        jevContinueThreshold.value = jevSettings.continueThreshold ?? 0.45;
        jevStopThreshold.value = jevSettings.stopThreshold ?? 0.55;
        jevMaxSpeakersPerRound.value = jevSettings.maxSpeakersPerRound ?? 3;
        jevMaxAutonomousRounds.value = jevSettings.maxAutonomousRounds ?? 12;
        jevHistoryWindow.value = jevSettings.historyWindow ?? 12;
        jevContinueDebounceMs.value = jevSettings.continueDebounceMs ?? 800;
        groupPromptTextarea.value = groupConfig.groupPrompt || '';
        invitePromptTextarea.value = groupConfig.invitePrompt ?? '[系统邀请指令:] 现在轮到你{{VCPChatAgentName}}发言了。';

        const isCurrentLoad = () => generation === groupSettingsGeneration &&
            (!settingsSurface || settingsSurface.isCurrent(viewToken));
        const settingsScopeKey = `${groupId}:${generation}`;
        const membersLoaded = await populateGroupMembersSettings(groupConfig, isCurrentLoad, settingsScopeKey);
        if (!isCurrentLoad() || !membersLoaded) return;
        toggleModeSettingsVisibility(groupConfig.mode);

        // 新增：处理统一模型与模型上下文窗口 UI
        groupUseUnifiedModel.checked = groupConfig.useUnifiedModel === true;
        groupUnifiedModelInput.value = groupConfig.unifiedModel || '';
        groupUnifiedModelContainer.hidden = !groupUseUnifiedModel.checked;
        groupEnableContextMessageWindow.checked = groupConfig.enableContextMessageWindow === true;
        groupContextMessageWindowSize.value = groupConfig.contextMessageWindowSize ?? 100;
        groupContextMessageWindowContainer.hidden = !groupEnableContextMessageWindow.checked;

        setupGroupSettingsSections();

        groupUseUnifiedModel.onchange = () => {
            groupUnifiedModelContainer.hidden = !groupUseUnifiedModel.checked;
            updateGroupSectionSummary('model');
        };
        groupEnableContextMessageWindow.onchange = () => {
            groupContextMessageWindowContainer.hidden = !groupEnableContextMessageWindow.checked;
            updateGroupSectionSummary('model');
        };

        if (openGroupModelSelectBtn) {
            if (openGroupModelSelectBtn._modelSelectListenerAttached) {
                openGroupModelSelectBtn.removeEventListener('click', openGroupModelSelectBtn._modelSelectListenerAttached);
            }
            const openGroupModelSelect = event => {
                event.preventDefault();
                event.stopPropagation();
                window.settingsManager?.openModelSelectForInput?.(groupUnifiedModelInput);
            };
            openGroupModelSelectBtn.addEventListener('click', openGroupModelSelect);
            openGroupModelSelectBtn._modelSelectListenerAttached = openGroupModelSelect;
        }

        groupChatModeSelect.onchange = () => {
            toggleModeSettingsVisibility(groupChatModeSelect.value);
            updateGroupSectionSummary('mode');
        };

        if (groupSettingsForm._eventListenerAttached) {
            groupSettingsForm.removeEventListener('submit', handleSaveGroupSettings);
        }
        groupSettingsForm.addEventListener('submit', handleSaveGroupSettings);
        groupSettingsForm._eventListenerAttached = true;
        if (!groupSettingsForm._dirtyListenerAttached) {
            groupSettingsForm.addEventListener('input', markGroupSettingsDirty);
            groupSettingsForm.addEventListener('change', markGroupSettingsDirty);
            groupSettingsForm._dirtyListenerAttached = true;
        }


        if (deleteGroupBtn?._eventListenerAttached) {
            deleteGroupBtn.removeEventListener('click', handleDeleteCurrentGroup);
        }
        if (deleteGroupBtn) {
            deleteGroupBtn.addEventListener('click', handleDeleteCurrentGroup);
            deleteGroupBtn._eventListenerAttached = true;
        }

        if (groupAvatarInput._eventListenerAttached) {
            groupAvatarInput.removeEventListener('change', handleGroupAvatarChange);
        }
        groupAvatarInput.addEventListener('change', handleGroupAvatarChange);
        groupAvatarInput._eventListenerAttached = true;

        groupSettingsReady = true;
        resetGroupSettingsDirty();
        updateAllGroupSectionSummaries();
    }


    function handleGroupAvatarChange(event) {
        const generation = groupSettingsGeneration;
        const file = event.target.files[0];
        if (file) {
            uiHelper.openAvatarCropper(file, (croppedFile) => {
                if (generation !== groupSettingsGeneration || !groupSettingsReady) return;
                mainRendererFunctions.setCroppedFile('group', croppedFile); // Use renderer's central cropped file store
                if (groupAvatarPreview) {
                    groupAvatarPreview.src = URL.createObjectURL(croppedFile);
                    groupAvatarPreview.hidden = false;
                }
                updateGroupSectionSummary('identity');
            });
        }
    }


    async function populateGroupMembersSettings(groupConfig, isCurrentLoad = () => true, scopeKey = '') {
        if (!groupMembersListDiv) {
            console.error("groupMembersListDiv not found for populating members.");
            return;
        }
        window.VCPGroupSettingsSlots.message(groupMembersListDiv, '加载Agent列表中...');
        window.VCPGroupSettingsSlots.message(memberTagsInputsDiv, '');
        window.VCPGroupSettingsSlots.message(jevMemberStylesInputs, '');

        try {
            const agents = await electronAPI.getAgents();
            if (!isCurrentLoad()) return false;
            if (agents.error) {
                window.VCPGroupSettingsSlots.message(groupMembersListDiv, `加载Agent列表失败: ${agents.error}`);
                return;
            }
            availableAgentsForGroup = agents; // Store for later use
            window.VCPGroupSettingsSlots.renderMemberList({
                container: groupMembersListDiv,
                tagsContainer: memberTagsInputsDiv,
                jevStylesContainer: jevMemberStylesInputs,
                sequentialList: sequentialSpeakerOrderList,
                agents,
                groupConfig,
                onChange: () => {
                    updateMemberTagsInputs(groupConfig, scopeKey);
                    updateSequentialSpeakerOrder(groupConfig, scopeKey);
                    updateJevMemberStyles(groupConfig, scopeKey);
                    updateGroupSectionSummary('identity');
                    updateGroupSectionSummary('mode');
                }
            });
            updateMemberTagsInputs(groupConfig, scopeKey); // Initial population of tag inputs
            updateSequentialSpeakerOrder(groupConfig, scopeKey);
            updateJevMemberStyles(groupConfig, scopeKey);
            updateGroupSectionSummary('identity');
            updateGroupSectionSummary('mode');
            return true;
        } catch (error) {
            if (!isCurrentLoad()) return false;
            window.VCPGroupSettingsSlots.message(groupMembersListDiv, `加载Agent列表时出错: ${error.message}`);
            console.error("Error populating group members settings:", error);
        }
    }

    function getSelectedMemberIds() {
        return window.VCPGroupSettingsSlots.readSelectedMemberIds(groupMembersListDiv);
    }

    function getSequentialSpeakerOrder() {
        return window.VCPGroupSettingsSlots.readSequentialSpeakerOrder(sequentialSpeakerOrderList);
    }

    function updateSequentialSpeakerOrder(groupConfig = {}, scopeKey = '') {
        window.VCPGroupSettingsSlots.renderSequentialSpeakerOrder({
            list: sequentialSpeakerOrderList,
            membersContainer: groupMembersListDiv,
            agents: availableAgentsForGroup,
            groupConfig,
            scopeKey,
            onChanged: () => {
                updateGroupSectionSummary('mode');
                markGroupSettingsDirty();
            }
        });
    }

    function updateMemberTagsInputs(groupConfig, scopeKey = '') {
        window.VCPGroupSettingsSlots.renderMemberTags({
            container: memberTagsInputsDiv,
            membersContainer: groupMembersListDiv,
            agents: availableAgentsForGroup,
            groupConfig,
            scopeKey,
            onChanged: () => {
                updateGroupSectionSummary('mode');
                markGroupSettingsDirty();
            }
        });
    }


    function updateJevMemberStyles(groupConfig = {}, scopeKey = '') {
        window.VCPGroupSettingsSlots.renderJevMemberStyles({
            container: jevMemberStylesInputs,
            membersContainer: groupMembersListDiv,
            agents: availableAgentsForGroup,
            groupConfig,
            scopeKey,
            onChanged: () => {
                updateGroupSectionSummary('mode');
                markGroupSettingsDirty();
            }
        });
    }

    function toggleModeSettingsVisibility(mode) {
        window.VCPGroupSettingsSlots.setModeVisibility({
            sequentialContainer: sequentialOrderContainer,
            tagsContainer: memberTagsContainer,
            jevContainer: jevModeSettingsContainer,
            mode
        });
        updateGroupSectionSummary('mode');
    }

    function setGroupSaveState(state) {
        const indicator = groupSettingsForm?.querySelector('.form-save-state-indicator');
        if (!indicator) return;
        indicator.dataset.state = state;
        const label = indicator.querySelector('.form-state-dot-label');
        if (label) label.textContent = state === 'warning' ? '未保存更改' : (state === 'ongoing' ? '保存中...' : '已保存');
        const dotHost = indicator.querySelector('.form-state-dot-host');
        if (!dotHost) return;
        dotHost.replaceChildren();
        try {
            window.VCPUIUX?.mountStateDot?.(dotHost, { state, size: 7 }, {
                own: () => {},
                child: () => ({ own: () => {}, listen: () => {}, dispose: () => {} }),
                listen: () => {},
                dispose: () => {}
            });
        } catch (_) {}
    }

    function markGroupSettingsDirty() {
        if (!groupSettingsReady) return;
        groupSettingsDirty = true;
        ++groupSettingsRevision;
        setGroupSaveState('warning');
    }

    function resetGroupSettingsDirty() {
        groupSettingsDirty = false;
        groupSettingsRevision = 0;
        setGroupSaveState('done');
    }

    function reportSettingsSaveResult(success, error = '', saveRevision = null) {
        if (success && saveRevision === groupSettingsRevision) groupSettingsDirty = false;
        setGroupSaveState(success && !groupSettingsDirty ? 'done' : 'warning');
        groupSettingsForm?.dispatchEvent(new CustomEvent('vcp-settings-save-result', {
            detail: { success: Boolean(success), error }
        }));
    }

    function reportSettingsDeleteResult(success, { cancelled = false, error = '' } = {}) {
        groupSettingsForm?.dispatchEvent(new CustomEvent('vcp-settings-delete-result', {
            detail: { success: Boolean(success), cancelled: Boolean(cancelled), error }
        }));
    }

    async function handleSaveGroupSettings(event) {
        event.preventDefault();
        if (!getGroupSettingsElements()) {
            uiHelper?.showToastNotification ? uiHelper.showToastNotification("无法保存群组设置，表单元素未找到。", 'error') : console.error("无法保存群组设置，表单元素未找到。");
            reportSettingsSaveResult(false, 'missing-form-elements');
            return;
        }

        const groupId = getGroupControl('editingGroupId')?.value || currentSelectedItemRef?.get?.()?.id;
        if (!groupId) {
            uiHelper?.showToastNotification ? uiHelper.showToastNotification("无法保存群组设置，群组 ID 未找到。", 'error') : console.error("无法保存群组设置，群组 ID 未找到。");
            reportSettingsSaveResult(false, 'missing-group-id');
            return;
        }
        if (!groupSettingsReady) {
            reportSettingsSaveResult(false, 'group-loading');
            return;
        }
        const selectedMemberIds = [...getSelectedMemberIds()];
        const targetGroupId = groupId;
        const saveGeneration = groupSettingsGeneration;
        const saveRevision = groupSettingsRevision;
        setGroupSaveState('ongoing');
        const saveSurface = window.VCPSettingsSidebar;
        const saveSnapshot = saveSurface?.getSnapshot?.();
        const isCurrentSave = () => {
            const snapshot = saveSurface?.getSnapshot?.();
            return saveGeneration === groupSettingsGeneration &&
                getGroupControl('editingGroupId')?.value === targetGroupId &&
                (!saveSnapshot || (snapshot?.generation === saveSnapshot.generation &&
                    snapshot?.activeKind === 'group' && snapshot?.activeId === targetGroupId));
        };
        const croppedGroupAvatar = mainRendererFunctions.getCroppedFile('group');
        const readFormDraft = () => ({
            name: groupNameInput?.value?.trim?.() || '',
            toolPresentation: getGroupControl('groupToolPresentation')?.value || 'inherit',
            toolExpansion: getGroupControl('groupToolExpansion')?.value || 'inherit',
            members: [...selectedMemberIds],
            mode: groupChatModeSelect?.value || 'sequential',
            useUnifiedModel: groupUseUnifiedModel?.checked === true,
            unifiedModel: groupUnifiedModelInput?.value?.trim?.() || '',
            enableContextMessageWindow: groupEnableContextMessageWindow?.checked === true,
            contextMessageWindowSize: Number(groupContextMessageWindowSize?.value || 100),
            groupPrompt: groupPromptTextarea?.value?.trim?.() || '',
            invitePrompt: invitePromptTextarea?.value?.trim?.() || '',
            tagMatchMode: tagMatchModeSelect?.value || 'strict',
            memberTags: window.VCPGroupSettingsSlots.readMemberTags(memberTagsInputsDiv),
            sequentialSpeakerOrder: getSequentialSpeakerOrder(),
            jev: {
                navigatorPrompt: jevNavigatorPrompt?.value?.trim?.() || '',
                speakerThreshold: Number(jevSpeakerThreshold?.value),
                continueThreshold: Number(jevContinueThreshold?.value),
                stopThreshold: Number(jevStopThreshold?.value),
                maxSpeakersPerRound: Number(jevMaxSpeakersPerRound?.value),
                maxAutonomousRounds: Number(jevMaxAutonomousRounds?.value),
                historyWindow: Number(jevHistoryWindow?.value),
                continueDebounceMs: Number(jevContinueDebounceMs?.value),
                fallbackPolicy: 'stop',
                memberStyles: window.VCPGroupSettingsSlots.readJevMemberStyles(jevMemberStylesInputs)
            }
        });
        const formDraft = readFormDraft();

        // 保留每种模式已有的独立设置，切换模式并保存时不会覆盖其他模式。
        // 先获取服务端已有的完整 memberTags 作为基础
        let existingMemberTags = {};
        let existingModeSettings = {};
        try {
            const existingConfig = await electronAPI.getAgentGroupConfig(groupId);
            if (!existingConfig || existingConfig.error) throw new Error(existingConfig?.error || '群组配置读取失败');
            existingModeSettings = { ...(existingConfig?.modeSettings || {}) };
            existingMemberTags = {
                ...(existingConfig?.memberTags || {}),
                ...(existingModeSettings.naturerandom?.memberTags || {})
            };
        } catch (e) {
            console.error('[GroupRenderer] 获取现有模式设置失败，取消保存:', e);
            if (isCurrentSave()) reportSettingsSaveResult(false, e.message);
            return;
        }

        // 用保存开始时冻结的 DOM 草稿覆盖（等待期间不再重新读取共享表单）。
        const memberTags = { ...existingMemberTags };
        Object.assign(memberTags, formDraft.memberTags);

        const sequentialSpeakerOrder = formDraft.sequentialSpeakerOrder
            .filter(agentId => selectedMemberIds.includes(agentId));
        const normalizedSequentialOrder = [
            ...sequentialSpeakerOrder,
            ...selectedMemberIds.filter(agentId => !sequentialSpeakerOrder.includes(agentId))
        ];
        const naturalSettings = {
            ...(existingModeSettings.naturerandom || {}),
            tagMatchMode: formDraft.tagMatchMode,
            memberTags
        };
        const sequentialSettings = {
            ...(existingModeSettings.sequential || {}),
            speakerOrder: normalizedSequentialOrder
        };

        const newConfig = {
            name: formDraft.name,
            toolPresentation: formDraft.toolPresentation,
            toolExpansion: formDraft.toolExpansion,
            members: selectedMemberIds,
            mode: formDraft.mode,
            modeSettings: {
                ...existingModeSettings,
                sequential: sequentialSettings,
                naturerandom: naturalSettings,
                invite_only: { ...(existingModeSettings.invite_only || {}) },
                jev: {
                    ...(existingModeSettings.jev || {}),
                    ...formDraft.jev,
                    memberStyles: Object.fromEntries(
                        selectedMemberIds.map(agentId => [
                            agentId,
                            Object.prototype.hasOwnProperty.call(formDraft.jev.memberStyles, agentId)
                                ? formDraft.jev.memberStyles[agentId]
                                : (existingModeSettings.jev?.memberStyles?.[agentId] || '')
                        ])
                    )
                }
            },
            // 保留旧字段供旧版本读取；权威数据位于 modeSettings。
            sequentialSpeakerOrder: normalizedSequentialOrder,
            tagMatchMode: naturalSettings.tagMatchMode,
            // 新增：读取保存开始时冻结的统一模型、上下文窗口与提示词设置
            useUnifiedModel: formDraft.useUnifiedModel,
            unifiedModel: formDraft.unifiedModel,
            enableContextMessageWindow: formDraft.enableContextMessageWindow,
            contextMessageWindowSize: formDraft.contextMessageWindowSize,
            memberTags: memberTags,
            groupPrompt: formDraft.groupPrompt,
            invitePrompt: formDraft.invitePrompt
        };

        if (!newConfig.name) {
            uiHelper?.showToastNotification ? uiHelper.showToastNotification("群组名称不能为空！", 'warning') : console.warn("群组名称不能为空！");
            reportSettingsSaveResult(false, 'missing-name');
            return;
        }

        if (newConfig.useUnifiedModel && !newConfig.unifiedModel) {
            const errorMessage = "启用群组统一模型时，群组统一模型不能为空。";
            if (uiHelper && typeof uiHelper.showToastNotification === 'function') {
                uiHelper.showToastNotification(errorMessage, 'error');
            } else {
                uiHelper?.showToastNotification ? uiHelper.showToastNotification(errorMessage, 'warning') : console.warn(errorMessage);
            }
            if (groupUnifiedModelInput) {
                groupUnifiedModelInput.focus();
            }
            reportSettingsSaveResult(false, 'missing-unified-model');
            return;
        }

        if (newConfig.enableContextMessageWindow && (
            !Number.isInteger(newConfig.contextMessageWindowSize)
            || newConfig.contextMessageWindowSize < 1
            || newConfig.contextMessageWindowSize > 10000
        )) {
            const errorMessage = '上下文楼层数必须是 1 到 10000 之间的整数。';
            uiHelper?.showToastNotification?.(errorMessage, 'error');
            groupContextMessageWindowSize?.focus?.();
            reportSettingsSaveResult(false, 'invalid-context-message-window-size');
            return;
        }

        if (croppedGroupAvatar) {
            try {
                const arrayBuffer = await croppedGroupAvatar.arrayBuffer();
                const avatarResult = await electronAPI.saveAgentGroupAvatar(groupId, {
                    name: croppedGroupAvatar.name,
                    type: croppedGroupAvatar.type,
                    buffer: arrayBuffer
                });
                if (avatarResult.success) {
                    newConfig.avatar = avatarResult.avatarFileName; // Save filename to config
                    if (isCurrentSave() && mainRendererFunctions.getCroppedFile('group') === croppedGroupAvatar) {
                        groupAvatarPreview.src = avatarResult.avatarUrl;
                        mainRendererFunctions.setCroppedFile('group', null);
                        groupAvatarInput.value = '';
                    }
                    // Potentially update avatar color if groups also have calculated colors
                } else {
                    uiHelper?.showToastNotification ? uiHelper.showToastNotification(`保存群组头像失败: ${avatarResult.error}`, 'error') : console.error(`保存群组头像失败: ${avatarResult.error}`);
                }
            } catch (readError) {
                uiHelper?.showToastNotification ? uiHelper.showToastNotification(`读取群组头像文件失败: ${readError.message}`, 'error') : console.error(`读取群组头像文件失败: ${readError.message}`);
            }
        }

        try {
            const result = await electronAPI.saveAgentGroupConfig(targetGroupId, newConfig);
            if (!isCurrentSave()) return;
            const saveButton = groupSettingsForm.querySelector('button[type="submit"]');

            if (result.success && result.agentGroup) {
                reportSettingsSaveResult(true, '', saveRevision);
                if (saveButton) uiHelper.showSaveFeedback(saveButton, true, "已保存!", "保存群组设置");
                await mainRendererFunctions.loadItems(); // Reload list to reflect name/avatar changes
                if (!isCurrentSave()) return;
                // If current selected group is this one, update its details
                const currentSelected = currentSelectedItemRef.get();
                if (currentSelected.id === targetGroupId && currentSelected.type === 'group') {
                    currentSelectedItemRef.set({
                        ...currentSelected,
                        ...result.agentGroup,
                        config: result.agentGroup
                    });
                    window.dispatchEvent(new CustomEvent('vcp-tool-presentation-changed'));
                    const chatHeaderEl = mainRendererElements?.currentChatNameH3 || mainRendererElements?.currentChatAgentNameH3;
                    if (chatHeaderEl) {
                        const groupTitle = { classic: `与群组 ${result.agentGroup.name} 聊天中`, capsule: `${result.agentGroup.name} (群组)` };
                        if (window.vcpChatHeader) window.vcpChatHeader.setTitle(groupTitle);
                        else chatHeaderEl.textContent = groupTitle.classic;
                    }
                    const chatAgentAvatar = document.getElementById('chatAgentAvatar');
                    if (chatAgentAvatar && result.agentGroup.avatarUrl) {
                        chatAgentAvatar.src = result.agentGroup.avatarUrl;
                    }
                    messageRenderer.setCurrentItemAvatar(result.agentGroup.avatarUrl);
                    messageRenderer.setCurrentItemAvatarColor(result.agentGroup.avatarCalculatedColor); // Update avatar color
                }
                const titleSpan = selectedItemNameForSettingsElementFromRenderer || document.getElementById('selectedItemNameForSettings') || document.getElementById('selectedAgentNameForSettings');
                if (titleSpan) {
                    titleSpan.textContent = result.agentGroup.name;
                }
                // uiHelper.showToastNotification(`群组 "${result.agentGroup.name}" 设置已保存。`); // Removed successful save notification
            } else {
                reportSettingsSaveResult(false, result.error || 'save-failed');
                if (saveButton) uiHelper.showSaveFeedback(saveButton, false, "保存失败", "保存群组设置");
                uiHelper?.showToastNotification ? uiHelper.showToastNotification(`保存群组设置失败: ${result.error}`, 'error') : console.error(`保存群组设置失败: ${result.error}`);
            }

            if (!result.success || !isCurrentSave() ||
                currentSelectedItemRef.get()?.id !== targetGroupId ||
                currentSelectedItemRef.get()?.type !== 'group') return;
            // Update invite buttons based on new mode after saving
            const updatedGroupConfig = result.agentGroup || newConfig; // Use result if available, else optimistic newConfig
            if (['invite_only', 'jev'].includes(updatedGroupConfig.mode)) {
                const membersDetails = await Promise.all(
                    (updatedGroupConfig.members || []).map(id => electronAPI.getAgentConfig(id))
                );
                if (!isCurrentSave() || currentSelectedItemRef.get()?.id !== targetGroupId ||
                    currentSelectedItemRef.get()?.type !== 'group') return;
                const validMembers = membersDetails.filter(m => m && !m.error);
                displayInviteAgentButtons(groupId, currentTopicIdRef.get(), validMembers, updatedGroupConfig);
            } else {
                clearInviteAgentButtons();
            }

        } catch (error) {
            console.error("Error saving group settings:", error);
            if (!isCurrentSave()) return;
            reportSettingsSaveResult(false, error.message);
            // 使用 uiHelper.showToastNotification 替换 alert
            if (uiHelper && typeof uiHelper.showToastNotification === 'function') {
                uiHelper.showToastNotification(`保存群组设置时出错: ${error.message}`, 'error');
            } else {
                // Fallback if uiHelper is not available for some reason
                console.error(`保存群组设置时出错 (uiHelper not available): ${error.message}`);
            }
        }
    }

    async function handleDeleteCurrentGroup() {
        if (!getGroupSettingsElements()) {
            reportSettingsDeleteResult(false, { error: 'missing-form-elements' });
            return;
        }
        const groupId = getGroupControl('editingGroupId')?.value || currentSelectedItemRef?.get?.()?.id;
        if (!groupId) {
            reportSettingsDeleteResult(false, { error: 'missing-group-id' });
            return;
        }
        const groupName = groupNameInput?.value || '当前选中的群组';

        const confirmed = await uiHelper.showConfirmDialog(`您确定要删除群组 "${groupName}" 吗？其所有聊天记录和设置都将被删除，此操作不可撤销！`, '删除确认', '删除', '取消', true);
        if (!confirmed) {
            reportSettingsDeleteResult(false, { cancelled: true });
            return;
        }

        try {
                const result = await electronAPI.deleteAgentGroup(groupId);
                if (result.success) {
                    reportSettingsDeleteResult(true);
                    // alert(`群组 ${groupName} 已删除。`); // 移除成功提示
                    const currentSelected = currentSelectedItemRef.get();
                    if (currentSelected.id === groupId && currentSelected.type === 'group') {
                        currentSelectedItemRef.set({ id: null, type: null, name: null, avatarUrl: null, config: null });
                        currentTopicIdRef.set(null);
                        const chatHeaderEl = mainRendererElements?.currentChatNameH3 || mainRendererElements?.currentChatAgentNameH3;
                        if (chatHeaderEl) {
                            if (window.vcpChatHeader) window.vcpChatHeader.clear('选择一个Agent或群组开始聊天');
                            else chatHeaderEl.textContent = '选择一个Agent或群组开始聊天';
                        }
                        if (messageRenderer) messageRenderer.clearChat();
                        if (mainRendererElements && mainRendererElements.currentAgentSettingsBtn) mainRendererElements.currentAgentSettingsBtn.style.display = 'none';
                        if (mainRendererElements && mainRendererElements.clearCurrentChatBtn) mainRendererElements.clearCurrentChatBtn.style.display = 'none';
                        if (mainRendererElements && mainRendererElements.messageInput) mainRendererElements.messageInput.disabled = true;
                        if (mainRendererElements && mainRendererElements.sendMessageBtn) mainRendererElements.sendMessageBtn.disabled = true;
                        if (mainRendererElements && mainRendererElements.attachFileBtn) mainRendererElements.attachFileBtn.disabled = true;
                        if (messageRenderer) {
                            messageRenderer.setCurrentItemAvatar(null);
                            messageRenderer.setCurrentItemAvatarColor(null);
                        }
                        clearInviteAgentButtons(); // Clear invite buttons on delete

                        // Reset the owned settings surface. It physically
                        // detaches the active form and releases its hit area.
                        window.VCPSettingsSidebar?.show?.('prompt', { message: '请选择一个Agent或群组进行设置。' });
                        // selectAgentPromptForSettingsElementFromRenderer 是从 renderer.js 传入的提示元素
                        if (selectAgentPromptForSettingsElementFromRenderer) {
                            selectAgentPromptForSettingsElementFromRenderer.textContent = '请选择一个Agent或群组进行设置。';
                        }
                        // selectedItemNameForSettingsElementFromRenderer 是从 renderer.js 传入的显示名称的元素
                        if (selectedItemNameForSettingsElementFromRenderer) {
                            selectedItemNameForSettingsElementFromRenderer.textContent = ''; // 清空顶部显示的名称
                        }
                    }
                    if (mainRendererFunctions && mainRendererFunctions.loadItems) await mainRendererFunctions.loadItems();

                    // 调用 displaySettingsForItem。
                    // 如果 currentSelectedItemRef.get().id 仍然为 null (例如，列表为空或没有自动选择),
                    // 它应该基于我们上面设置的UI状态正确显示“请选择”提示。
                    // 如果 loadItems 导致了新的选择, 它将显示新选定项的设置。
                    if (mainRendererFunctions && mainRendererFunctions.displaySettingsForItem) {
                        mainRendererFunctions.displaySettingsForItem();
                    }
                } else {
                    reportSettingsDeleteResult(false, { error: result.error || 'unknown-error' });
                    uiHelper?.showToastNotification ? uiHelper.showToastNotification(`删除群组失败: ${result.error}`, 'error') : console.error(`删除群组失败: ${result.error}`);
                }
        } catch (error) {
            console.error("Error deleting group:", error);
            reportSettingsDeleteResult(false, { error: error.message });
            uiHelper?.showToastNotification ? uiHelper.showToastNotification(`删除群组时出错: ${error.message}`, 'error') : console.error(`删除群组时出错: ${error.message}`);
        }
    }

    // --- Group Topic Management ---
    async function loadTopicsForGroup(groupId, searchTerm = '') {
        const topicListUl = mainRendererElements.topicListUl;
        if (!topicListUl) {
            console.error("Topic list UL not found for group topics.");
            return;
        }
        window.VCPGroupSettingsSlots.message(topicListUl, `正在加载群组 ${groupId} 的话题...`, 'li');
        try {
            let topics = await electronAPI.getGroupTopics(groupId);
            if (topics && !topics.error && searchTerm) {
                topics = topics.filter(topic =>
                    topic.name.toLowerCase().includes(searchTerm.toLowerCase())
                );
            }
            renderGroupTopicList(topics, topicListUl, groupId);
        } catch (error) {
            console.error(`加载群组 ${groupId} 话题失败:`, error);
            window.VCPGroupSettingsSlots.message(topicListUl, `加载话题失败: ${error.message}`, 'li');
        }
    }

    function renderGroupTopicList(topics, container, groupId) {
        const groupConfig = currentSelectedItemRef.get()?.config;
        window.VCPGroupSettingsSlots.renderTopicList({
            topics,
            container,
            groupId,
            currentTopicId: currentTopicIdRef.get(),
            avatarSrc: groupConfig?.avatarUrl,
            onSelect: topicId => handleGroupTopicSelection(groupId, topicId),
            onContextMenu: (event, topic) => uiHelper.showTopicContextMenu(
                event,
                groupId,
                'group',
                topic.id,
                topic.name,
                handleRenameGroupTopic,
                handleDeleteGroupTopic,
                handleExportGroupTopic
            )
        });
        mainRendererFunctions.initializeTopicSortable(groupId, 'group');
    }

    async function handleGroupTopicSelection(groupId, topicId) {
        if (typeof mainRendererFunctions?.selectTopic === 'function'
            && currentSelectedItemRef?.get?.()?.type === 'group'
            && currentSelectedItemRef?.get?.()?.id === groupId) {
            await mainRendererFunctions.selectTopic(topicId);
        } else {
            currentTopicIdRef.set(topicId);
            messageRenderer.setCurrentTopicId(topicId);
            await loadGroupChatHistory(groupId, topicId);
            localStorage.setItem(`lastActiveTopic_${groupId}_group`, topicId);
        }

        const currentSelected = currentSelectedItemRef.get();
        if (currentSelected && currentSelected.type === 'group' && currentSelected.id === groupId && currentSelected.config) {
            await refreshGroupInviteButtonsForSelection(groupId, topicId, currentSelected.config);
        }
    }

    async function handleRenameGroupTopic(groupId, topicId, oldName) {
        const newName = prompt(`重命名群组话题 "${oldName}":`, oldName);
        if (newName && newName.trim() !== oldName) {
            const result = await electronAPI.saveGroupTopicTitle(groupId, topicId, newName.trim());
            if (result.success) {
                await mainRendererFunctions.loadTopicList(); // Reload topics for current item
            } else {
                uiHelper?.showToastNotification ? uiHelper.showToastNotification(`重命名群组话题失败: ${result.error}`, 'error') : console.error(`重命名群组话题失败: ${result.error}`);
            }
        }
    }

    async function handleDeleteGroupTopic(groupId, topicId, topicName) {
        if (await uiHelper.showConfirmDialog(`确定要删除群组话题 "${topicName}" 吗？此操作不可撤销。`, '删除确认', '删除', '取消', true)) {
            const result = await electronAPI.deleteGroupTopic(groupId, topicId);
            if (result.success) {
                // uiHelper.showToastNotification(`群组话题 "${topicName}" 已删除。`); // 移除成功提示
                if (currentTopicIdRef.get() === topicId) {
                    currentTopicIdRef.set(null);
                    messageRenderer.setCurrentTopicId(null);
                    messageRenderer.clearChat();
                    // Load first available topic or show "no topic"
                    const topics = await electronAPI.getGroupTopics(groupId);
                    if (topics && topics.length > 0) {
                        handleGroupTopicSelection(groupId, topics[0].id);
                    }
                }
                await mainRendererFunctions.loadTopicList();
            } else {
                uiHelper?.showToastNotification ? uiHelper.showToastNotification(`删除群组话题失败: ${result.error}`, 'error') : console.error(`删除群组话题失败: ${result.error}`);
            }
        }
    }

    async function handleExportGroupTopic(groupId, topicId, topicName) {
        const currentTopicId = currentTopicIdRef.get();
        if (topicId !== currentTopicId) {
            uiHelper.showToastNotification('请先点击并加载此话题，然后再导出。', 'info');
            return;
        }

        console.log(`[GroupRenderer] Exporting currently visible topic: ${topicName} (ID: ${topicId})`);

        try {
            const chatMessagesDiv = document.getElementById('chatMessages');
            if (!chatMessagesDiv) {
                console.error('[Export Debug] chatMessagesDiv not found!');
                uiHelper.showToastNotification('错误：找不到聊天内容容器。', 'error');
                return;
            }

            const messageItems = chatMessagesDiv.querySelectorAll('.message-item');
            console.log(`[Export Debug] Found ${messageItems.length} message items.`);
            if (messageItems.length === 0) {
                uiHelper.showToastNotification('此话题没有可见的聊天内容可导出。', 'info');
                return;
            }

            let markdownContent = `# 话题: ${topicName}\n\n`;
            let extractedCount = 0;

            messageItems.forEach((item, index) => {
                if (item.classList.contains('system') || item.classList.contains('thinking')) {
                    console.log(`[Export Debug] Skipping system/thinking message at index ${index}.`);
                    return;
                }

                const senderElement = item.querySelector('.sender-name');
                const contentElement = item.querySelector('.md-content');

                if (senderElement && contentElement) {
                    const sender = senderElement.textContent.trim().replace(':', '');
                    // 克隆节点，移除思维链气泡后再取文本（<think> 已渲染为 DOM 节点）
                    const contentClone = contentElement.cloneNode(true);
                    contentClone.querySelectorAll('.vcp-thought-chain-bubble').forEach(el => el.remove());
                    let content = contentClone.innerText || contentClone.textContent || "";
                    // 兜底：仅清理起止标签分别独占一行的明文思维链。
                    content = content.replace(/^[ \t]*\[--- VCP元思考链(?::\s*"[^"]*")?\s*---\][ \t]*\r?\n[\s\S]*?^[ \t]*\[--- 元思考链结束 ---\][ \t]*(?:\r?\n|$)/gm, '');
                    content = content.replace(/^[ \t]*<think(?:ing)?>[ \t]*\r?\n[\s\S]*?^[ \t]*<\/think(?:ing)?>[ \t]*(?:\r?\n|$)/gim, '');
                    content = content.trim();

                    if (sender && content) {
                        markdownContent += `**${sender}**: ${content}\n\n---\n\n`;
                        extractedCount++;
                    } else {
                        console.log(`[Export Debug] Skipping message at index ${index} due to empty sender or content. Sender: "${sender}", Content: "${content}"`);
                    }
                } else {
                    console.log(`[Export Debug] Skipping message at index ${index} because sender or content element was not found.`);
                }
            });

            console.log(`[Export Debug] Extracted ${extractedCount} messages. Final markdown length: ${markdownContent.length}`);

            if (extractedCount === 0) {
                uiHelper.showToastNotification('未能从当前话题中提取任何有效对话内容。', 'warning');
                return;
            }

            const result = await electronAPI.exportTopicAsMarkdown({
                topicName: topicName,
                markdownContent: markdownContent
            });

            if (result.success) {
                uiHelper.showToastNotification(`话题 "${topicName}" 已成功导出到: ${result.path}`);
            } else {
                uiHelper.showToastNotification(`导出话题失败: ${result.error}`, 'error');
            }
        } catch (error) {
            console.error(`[GroupRenderer] 导出话题时发生错误:`, error);
            uiHelper.showToastNotification(`导出话题时发生前端错误: ${error.message}`, 'error');
        }
    }

    // --- Group Chat Message Handling ---
    async function interruptGroupChatQueue(groupId, topicId) {
        const currentSelected = currentSelectedItemRef?.get?.();
        const effectiveGroupId = groupId || (
            currentSelected?.type === 'group' ? currentSelected.id : null
        );
        const effectiveTopicId = topicId || currentTopicIdRef?.get?.();

        if (!effectiveGroupId || !effectiveTopicId) {
            uiHelper?.showToastNotification?.('无法中止群聊队列：群组或话题上下文不完整。', 'error');
            return { success: false, error: 'missing-group-context' };
        }

        if (typeof electronAPI?.interruptGroupChatQueue !== 'function') {
            uiHelper?.showToastNotification?.('无法中止群聊队列：接口不可用。', 'error');
            return { success: false, error: 'interrupt-group-chat-queue-unavailable' };
        }

        try {
            const result = await electronAPI.interruptGroupChatQueue(effectiveGroupId, effectiveTopicId);
            if (result?.success) {
                uiHelper?.showToastNotification?.(
                    result.currentReplyContinues
                        ? '已停止后续群聊队列，当前回复将继续完成。'
                        : '已停止后续群聊队列。',
                    'success'
                );
            } else {
                uiHelper?.showToastNotification?.(`中止群聊队列失败：${result?.error || '未知错误'}`, 'error');
            }
            return result;
        } catch (error) {
            console.error('[GroupRenderer] Failed to interrupt group chat queue:', error);
            uiHelper?.showToastNotification?.(`中止群聊队列失败：${error.message}`, 'error');
            return { success: false, error: error.message };
        }
    }

    async function handleSendGroupMessage() {
        const rawDraft = mainRendererElements.messageInput.value;
        let content = rawDraft.trim();
        const attachedFiles = mainRendererFunctions.getAttachedFiles(); // Get from renderer.js

        if (!content && attachedFiles.length === 0) return;

        const currentSelected = currentSelectedItemRef.get();
        const currentTopic = currentTopicIdRef.get();

        if (!currentSelected.id || currentSelected.type !== 'group' || !currentTopic) {
            // alert('请先选择一个群组和话题！'); // 使用 uiHelper
            if (uiHelper && uiHelper.showToastNotification) uiHelper.showToastNotification('请先选择一个群组和话题！', 'error'); else console.warn('请先选择一个群组和话题！');
            return;
        }

        if (!globalSettings) {
            console.error("[GroupRenderer] handleSendGroupMessage called before settings reference was initialized. Aborting.");
            if (uiHelper && uiHelper.showToastNotification) uiHelper.showToastNotification('群组模块尚未完全初始化，请稍后再试。', 'error');
            return;
        }
        const currentGlobalSettings = globalSettings.get(); // 获取实际的设置对象
        if (!currentGlobalSettings.vcpServerUrl) {
            // alert('请先在全局设置中配置VCP服务器URL！'); // 使用 uiHelper
            if (uiHelper && uiHelper.showToastNotification) uiHelper.showToastNotification('请先在全局设置中配置VCP服务器URL！', 'error'); else console.warn('请先在全局设置中配置VCP服务器URL！');
            if (uiHelper && uiHelper.openModal) uiHelper.openModal('globalSettingsModal');
            return;
        }

        let effectiveAttachedFiles = attachedFiles;
        if (content && content.includes('@{') && globalThis.VCPSourceLinkHelper?.expandDraftBraceMentions) {
            const expanded = await globalThis.VCPSourceLinkHelper.expandDraftBraceMentions({
                draftText: content,
                chatAPI: electronAPI,
                agentId: currentSelected.id,
                topicId: currentTopic,
                itemType: 'group',
                doc: typeof document !== 'undefined' ? document : null,
                toast: (msg, ty) => uiHelper?.showToastNotification?.(msg, ty),
            });
            if (expanded.aborted) return;
            content = expanded.cleanedText;
            if (expanded.composerAttachments?.length > 0) {
                effectiveAttachedFiles = [...attachedFiles, ...expanded.composerAttachments];
            }
            if (!content && effectiveAttachedFiles.length === 0) {
                uiHelper?.showToastNotification?.('已跳过超限文件，当前没有可发送的内容', 'info');
                return;
            }
        }

        let combinedTextContent = content;
        const uiAttachments = []; // For UI rendering and passing full metadata

        if (effectiveAttachedFiles.length > 0) {
            for (const af of effectiveAttachedFiles) {
                const fileManagerData = af._fileManagerData || {};
                const isLiveRef = af.isLiveReference === true || fileManagerData.isLiveReference === true;
                const liveSource = af.liveSource || fileManagerData.liveSource || null;
                const sourcePath = af.sourcePath || fileManagerData.sourcePath || null;
                const workspaceRef = af.workspaceRef || fileManagerData.workspaceRef || null;
                const internalPath = af.internalPath || fileManagerData.internalPath || null;
                const fileHash = isLiveRef ? null : (af.hash || fileManagerData.hash || null);
                // af should contain _fileManagerData which has originalName, internalPath, type, size, extractedText
                const attachmentInfoForUI = {
                    ...(fileManagerData.id || af.id ? { id: fileManagerData.id || af.id } : {}),
                    type: af.file?.type || fileManagerData.type || af.type || 'application/octet-stream',
                    src: af.localPath || internalPath || af.src || '',
                    ...(internalPath ? { internalPath } : {}),
                    name: af.originalName || fileManagerData.originalName || af.name || 'attachment',
                    size: af.file?.size ?? fileManagerData.size ?? af.size ?? 0,
                    ...(fileHash ? { hash: fileHash } : {}),
                    ...(isLiveRef ? {
                        isLiveReference: true,
                        ...(liveSource ? { liveSource } : {}),
                        ...(sourcePath ? { sourcePath } : {}),
                        ...(workspaceRef ? { workspaceRef: { ...workspaceRef } } : {}),
                    } : {}),
                    ...(af.binarySkipped || fileManagerData.binarySkipped ? { binarySkipped: true } : {}),
                    ...(af.oversizePathOnly || fileManagerData.oversizePathOnly ? { oversizePathOnly: true } : {}),
                    ...(typeof fileManagerData.extractedText === 'string' ? { extractedText: fileManagerData.extractedText } : {}),
                    ...(Array.isArray(fileManagerData.imageFrames) ? { imageFrames: fileManagerData.imageFrames } : {}),
                    ...(fileManagerData.pdfMeta ? { pdfMeta: fileManagerData.pdfMeta } : {}),
                    ...(af._clientEditUid ? { _clientEditUid: af._clientEditUid } : {}),
                    // Crucially, pass _fileManagerData so groupchat.js can access extractedText and internalPath
                    _fileManagerData: af._fileManagerData
                };
                uiAttachments.push(attachmentInfoForUI);

                // 🔴 关键修复：在群聊发送前就准备好完整路径
                // 🟢 极其关键：优先使用 internalPath (物理路径)
                const filePathForContext = (fileManagerData && fileManagerData.internalPath) ||
                                           af.localPath ||
                                           af.src ||
                                           af.originalName;

                if (isLiveRef) {
                    const wsRef = fileManagerData.workspaceRef;
                    const originLabel = (fileManagerData.liveSource === 'workspace' || wsRef)
                        ? `工作区${wsRef?.alias && wsRef?.relPath ? ` ${wsRef.alias}: ${wsRef.relPath}` : ''}`
                        : (fileManagerData.liveSource === 'external' ? '外部源文件引用' : '笔记区实时文件');
                    if (fileManagerData.binarySkipped === true) {
                        combinedTextContent += `\n\n[附加文件: ${filePathForContext} (${originLabel} · 二进制文件数据已拦截未内联，可按需通过工具读取该路径)]`;
                    } else if (fileManagerData.oversizePathOnly === true) {
                        combinedTextContent += `\n\n[附加文件: ${filePathForContext} (${originLabel} · 超大文件未内联全文，可按需通过工具分片读取该路径)]`;
                    } else {
                        const liveDesc = (fileManagerData.liveSource === 'workspace' || wsRef)
                            ? `${originLabel}，实时文件，可直接修改`
                            : (fileManagerData.liveSource === 'external' ? '外部源文件实时引用，可直接修改' : '笔记区实时文件，可直接修改');
                        combinedTextContent += `\n\n[附加文件: ${filePathForContext} (${liveDesc})]\n${fileManagerData.extractedText || ''}\n[/附加文件结束: ${af.originalName}]`;
                    }
                } else if (af._fileManagerData && af._fileManagerData.extractedText) {
                    combinedTextContent += `\n\n[附加文件: ${filePathForContext}]\n${af._fileManagerData.extractedText}\n[/附加文件结束: ${af.originalName}]`;
                } else if (af.file.type.startsWith('audio/')) {
                    combinedTextContent += `\n\n[附加音频: ${filePathForContext}]`;
                } else if (af.file.type.startsWith('video/')) {
                    combinedTextContent += `\n\n[附加视频: ${filePathForContext}]`;
                } else if (af.file.type.startsWith('image/')) {
                    combinedTextContent += `\n\n[附加图片: ${filePathForContext}]`;
                } else if (af._fileManagerData && af.file.type && !af.file.type.startsWith('image/')) {
                    combinedTextContent += `\n\n[附加文件: ${filePathForContext} (无法预览文本内容)]`;
                }
            }
        }

        // Message object for UI rendering (uses original user input text 'content')
        // 'content' variable is from: const content = mainRendererElements.messageInput.value.trim();
        const userMessageForUI = {
            role: 'user',
            name: currentGlobalSettings.userName || '用户',
            content: {
                text: content
            },
            timestamp: Date.now(),
            id: `msg_${Date.now()}_user_${Math.random().toString(36).substring(2, 9)}`,
            attachments: uiAttachments
        };

        try {
            if (typeof electronAPI.topicAdmissionSubmit !== 'function') {
                throw new Error('中央消息入场服务不可用，草稿已保留');
            }
            const result = await electronAPI.topicAdmissionSubmit({
                scope: { itemType: 'group', itemId: currentSelected.id, topicId: currentTopic },
                message: {
                    ...userMessageForUI,
                    content,
                    isGroupMessage: true,
                    groupId: currentSelected.id,
                    topicId: currentTopic,
                    _metadata: { groupRequestText: combinedTextContent },
                },
                requestId: userMessageForUI.id,
                triggerPolicy: 'reply',
            });
            if (!result?.success) throw new Error(result?.error || result?.code || '群聊消息入队失败');
            const selectedNow = currentSelectedItemRef.get();
            if (selectedNow?.type === 'group' && selectedNow.id === currentSelected.id
                && currentTopicIdRef.get() === currentTopic
                && mainRendererElements.messageInput.value === rawDraft
                && mainRendererFunctions.getAttachedFiles() === attachedFiles) {
                mainRendererElements.messageInput.value = '';
                mainRendererFunctions.clearAttachedFiles();
                mainRendererFunctions.updateAttachmentPreview();
                uiHelper?.autoResizeTextarea?.(mainRendererElements.messageInput);
            }
            return result;
        } catch (error) {
            uiHelper?.showToastNotification?.(`群聊消息未入队：${error.message}`, 'error');
            return { success: false, error: error.message };
        }
    }


    async function loadGroupChatHistory(groupId, topicId) {
        messageRenderer.clearChat();
        const currentSelected = currentSelectedItemRef.get();

        if (!groupId || !topicId) {
            const errorMsg = `错误：无法加载群聊记录，群组ID (${groupId}) 或话题ID (${topicId}) 缺失。`;
            console.error(errorMsg);
            messageRenderer.renderMessage({ role: 'system', content: errorMsg, timestamp: Date.now() });
            return;
        }

        messageRenderer.renderMessage({ role: 'system', name: '系统', content: '加载聊天记录中...', timestamp: Date.now(), isThinking: true, id: 'loading_history' });

        try {
            const history = await electronAPI.getGroupChatHistory(groupId, topicId);
            messageRenderer.removeMessageById('loading_history');

            await mainRendererFunctions.displayTopicTimestampBubble(groupId, 'group', topicId);

            if (history.error) {
                messageRenderer.renderMessage({ role: 'system', content: `加载群聊记录失败: ${history.error}`, timestamp: Date.now() });
            } else {
                mainRendererFunctions.setCurrentChatHistory(history); // Update history in renderer.js
                history.forEach(msg => messageRenderer.renderMessage(msg, true)); // Render silently
            }
        } catch (error) {
            messageRenderer.removeMessageById('loading_history');
            messageRenderer.renderMessage({ role: 'system', content: `加载群聊记录时出错: ${error.message}`, timestamp: Date.now() });
        }
        uiHelper.scrollToBottom();
        if (groupId && topicId) {
            localStorage.setItem(`lastActiveTopic_${groupId}_group`, topicId);
        }
    }

    function clearInviteAgentButtons() {
        const container = inviteAgentButtonsContainerRef?.get?.() || null;
        const clearInviteButtons = window.VCPGroupSettingsSlots?.clearInviteButtons;
        if (typeof clearInviteButtons === 'function') {
            clearInviteButtons(container);
            return;
        }
        // 邀请按钮属于聊天通知栏，不应因设置表面插槽尚未安装而阻断开局。
        container?.replaceChildren?.();
        if (container) container.hidden = true;
    }

    async function displayInviteAgentButtons(groupId, topicId, membersConfigs, groupConfig) {
        const container = inviteAgentButtonsContainerRef?.get?.() || null;
        if (!container) {
            console.warn("[GroupRenderer] Invite agent buttons container is not attached yet.");
            return;
        }
        if (!window.VCPGroupSettingsSlots && !await ensureGroupSlotsBridge()) {
            clearInviteAgentButtons();
            return;
        }
        const renderInviteButtons = window.VCPGroupSettingsSlots?.renderInviteButtons;
        if (typeof renderInviteButtons !== 'function') {
            clearInviteAgentButtons();
            return;
        }
        renderInviteButtons({
            container,
            membersConfigs,
            groupConfig,
            groupId,
            topicId,
            onInvite: handleInviteAgentButtonClick,
            onStartJev: handleStartJevGroupChat,
            onContinueJev: handleContinueJevGroupChat
        });
    }

    async function handleStartJevGroupChat(groupId) {
        const topicId = currentTopicIdRef.get();
        if (!topicId) {
            uiHelper.showToastNotification('请先选择一个群聊话题。', 'error');
            return;
        }
        const result = await electronAPI.startJevGroupChat(groupId, topicId);
        if (!result?.success) {
            uiHelper.showToastNotification(`发起 JEV 群聊失败：${result?.error || '未知错误'}`, 'error');
        }
    }

    async function handleContinueJevGroupChat(groupId) {
        const topicId = currentTopicIdRef.get();
        if (!topicId) {
            uiHelper.showToastNotification('请先选择一个群聊话题。', 'error');
            return;
        }
        const result = await electronAPI.continueJevGroupChat(groupId, topicId);
        if (!result?.success) {
            uiHelper.showToastNotification(`继续 JEV 群聊失败：${result?.error || '未知错误'}`, 'error');
        }
    }

    async function handleInviteAgentButtonClick(groupId, _topicId, agentId, agentName) { // _topicId is ignored
        const topicId = currentTopicIdRef.get(); // Always use the current topic ID
        console.log(`[GroupRenderer] Invite button clicked for agent: ${agentName} (ID: ${agentId}) in group ${groupId}, topic ${topicId}`);
        if (!topicId) {
            uiHelper.showToastNotification('错误：无法邀请发言，当前话题ID未知。', 'error');
            return;
        }
        try {
            const currentGlobalSettings = globalSettings.get();
            if (!currentGlobalSettings.vcpServerUrl) {
                if (uiHelper && uiHelper.showToastNotification) uiHelper.showToastNotification('请先在全局设置中配置VCP服务器URL！', 'error'); else console.warn('请先在全局设置中配置VCP服务器URL！');
                if (uiHelper && uiHelper.openModal) uiHelper.openModal('globalSettingsModal');
                return;
            }
            // Renderer informs main process to trigger the invitation.
            // Main process will then call groupchat.js's handleInviteAgentToSpeak.
            // Responses (thinking, data, end, error) will come via 'vcp-group-stream-chunk'.
            await electronAPI.inviteAgentToSpeak(groupId, topicId, agentId); // Use the fresh topicId
            // Optionally, provide some immediate UI feedback, e.g., a small spinner on the button,
            // or a toast "正在邀请 AgentName 发言..."
            // The actual message rendering will be handled by the vcp-group-stream-chunk listener.
        } catch (error) {
            console.error(`[GroupRenderer] Error inviting agent ${agentName}:`, error);
            if (uiHelper && uiHelper.showToastNotification) {
                uiHelper.showToastNotification(`邀请 ${agentName} 发言失败: ${error.message}`, 'error');
            } else {
                uiHelper?.showToastNotification ? uiHelper.showToastNotification(`邀请 ${agentName} 发言失败: ${error.message}`, 'error') : console.error(`邀请 ${agentName} 发言失败: ${error.message}`);
            }
        }
    }

    // Public API for GroupRenderer
    console.log('[GroupRenderer] Preparing to return public API.');
    return {
        init,
        isPendingUserMessage: messageId => pendingGroupUserMessageIds.has(messageId),
        acknowledgePendingUserMessage: messageId => pendingGroupUserMessageIds.delete(messageId),
        handleSelectGroup,
        refreshGroupInviteButtonsForSelection,
        displayGroupSettingsPage,
        loadTopicsForGroup, // Called when topics tab is selected for a group
        handleSendGroupMessage, // Called by renderer's send button if current chat is group
        interruptGroupChatQueue,
        loadGroupChatHistory,
        handleGroupTopicSelection,
        handleRenameGroupTopic,
        handleDeleteGroupTopic,
        handleExportGroupTopic,
        displayInviteAgentButtons, // Export for potential external calls if needed
        clearInviteAgentButtons,   // Export for potential external calls
        // Potentially other methods if renderer.js needs to interact more
    };
})();

// Note: This file will be included in main.html AFTER renderer.js,
// or renderer.js will need to dynamically load it.
// For simplicity, assume it's loaded via script tag, and renderer.js calls GroupRenderer.init().
