/**
 * settingsManager.js
 *
 * Manages the settings panel for both Agents and Groups.
 * Handles displaying, populating, saving, and deleting items.
 */
const settingsManager = (() => {
    function completeVcpUrl(url) {
        return globalThis.vcpServerRoutes.normalizeVcpServerUrl(url) || String(url ?? '').trim();
    }

    // --- Private Variables ---
    let electronAPI = null;
    let initialized = false;
    let modelsUpdatedDisposer = null;
    let uiHelper = null;
    let refs = {}; // To hold references to currentSelectedItem, etc.
    let mainRendererFunctions = {}; // To call back to renderer.js functions if needed
    let messageRenderer = null;
    let getGlobalSettings = () => ({});

    // DOM Elements
    let agentSettingsContainer, groupSettingsContainer, selectItemPromptForSettings;
    let itemSettingsContainerTitle, selectedItemNameForSettingsSpan, deleteItemBtn;
    let agentSettingsForm, editingAgentIdInput, agentNameInput, agentAvatarInput, agentAvatarPreview;
    let agentModelInput, agentTemperatureInput;
    let agentContextTokenLimitInput, agentMaxOutputTokensInput, agentTopPInput, agentTopKInput;
    let agentAvatarBorderColorInput, agentAvatarBorderColorTextInput;
    let agentNameTextColorInput, agentNameTextColorTextInput;
    let agentCustomCssInput, resetAvatarColorsBtn;
    let promptManager = null; // PromptManager instance
    let openModelSelectBtn, modelSelectModal, modelList, modelSearchInput, refreshModelsBtn;
    let topicSummaryModelInput, openTopicSummaryModelSelectBtn; // New elements for topic summary model
    let mermaidRepairModelInput, openMermaidRepairModelSelectBtn;
    let agentTtsVoicePrimarySelect, agentTtsRegexPrimaryInput, agentTtsVoiceSecondarySelect, agentTtsRegexSecondaryInput, refreshTtsModelsBtn, agentTtsSpeedSlider;
    let currentAgentTtsDirectorPrompts = [];
    const TTS_DIRECTOR_TEMPLATE = `【角色】
写清人物的身份、年龄、性格底色、外形气质与说话习惯。

【场景】
交代此刻发生了什么、和谁说话、情绪处在什么位置。

【指导】
像导演一样下达演绎要领：
- 语速与顿挫：
- 气息与虚实：
- 停顿与重音：
- 共鸣位置：
- 音色质感：
- 情绪起伏：`;
    let stripRegexListContainer;

    // --- New Regex Modal Elements ---
    let regexRuleModal, regexRuleForm, editingRegexRuleId, regexRuleTitle, regexRuleFind, regexRuleReplace;
    let regexRuleMinDepth, regexRuleMaxDepth, cancelRegexRuleBtn, closeRegexRuleModalBtn;

    // A private variable to hold the regex rules for the currently edited agent
    let currentAgentRegexes = [];
    let currentModelSelectCallback = null;
    // 保留模型选择器本次打开时的目标。收藏模型会刷新列表，不能在刷新时
    // 错误地退回到 Agent 模型输入框。
    let currentModelSelectTarget = null;
    const sectionControllers = new Map();
    let lastPersistedCollapseStateSignature = '';
    let scheduleStickyButtonsRefresh = () => { };
    let agentSettingsPopulateToken = 0;
    let agentSettingsPopulateQueue = Promise.resolve();
    let isAgentSettingsDirty = false;
    let agentSettingsRevision = 0;
    let agentSettingsAutosaveTimer = null;

    // Unsaved Agent drafts kept per agent while the shared form shows another
    // one. Settings save only on the Save button and every Agent reuses one
    // form, so switching away used to drop the edits (also after a failed
    // save). Like per-scope composer drafts, the draft comes back when that
    // Agent is shown again; Save or delete clears it.
    const unsavedAgentDrafts = new Map();
    // The Agent whose values the form fully holds. Cleared while a populate is
    // writing the form, so a half-written form is never kept as a draft.
    let settledAgentId = '';

    // Edits that live outside the form's own input/change events (the regex
    // modal, MiMo add/remove buttons) report here so the unsaved-changes dot
    // shows them like any other field.
    function markAgentSettingsDirty() {
        isAgentSettingsDirty = true;
        ++agentSettingsRevision;
        if (typeof globalThis.vcpUpdateFormStateDot === 'function') {
            globalThis.vcpUpdateFormStateDot('warning');
        }
    }
    const initializedCollapseStateAgents = new Set();
    const promptModeFallbackLabels = {
        original: '文本',
        modular: '模块',
        preset: '预置'
    };

    function resolveAgentForm() {
        if (agentSettingsForm && (agentSettingsForm.isConnected || !document.contains(agentSettingsForm))) {
            const surfaceHost = window.VCPSettingsSidebar?.getView?.('agent');
            if (surfaceHost && (surfaceHost === agentSettingsForm || surfaceHost.contains(agentSettingsForm))) {
                return agentSettingsForm;
            }
        }
        const surfaceHost = window.VCPSettingsSidebar?.getView?.('agent') || document.getElementById('agentSettingsContainer');
        const form = surfaceHost?.querySelector?.('#agentSettingsForm') || document.getElementById('agentSettingsForm');
        if (form) agentSettingsForm = form;
        return agentSettingsForm;
    }

    // 首页立绘一栏的行为（modules/ui-system/agent-portrait-settings.js）；表单 DOM 换了就重建
    let portraitSettings = null;
    let portraitSettingsHost = null;
    function ensurePortraitSettings() {
        const host = getAgentControl('agentPortraitSettings');
        if (!host || !window.VCPAgentPortraitSettings?.create) return null;
        if (portraitSettings && portraitSettingsHost === host) return portraitSettings;
        portraitSettings?.dispose?.();
        portraitSettingsHost = host;
        portraitSettings = window.VCPAgentPortraitSettings.create({
            host,
            api: electronAPI,
            onChange: () => {},
            notify: (message, type) => uiHelper?.showToastNotification?.(message, type)
        });
        return portraitSettings;
    }

    function getAgentControl(id) {
        if (!id) return null;
        const form = resolveAgentForm();
        let el = form?.querySelector?.(`#${id}`) || document.getElementById(id);
        if (!el) {
            if (id === 'agentModelInput') el = form?.querySelector?.('#agentModel') || document.getElementById('agentModel');
            else if (id === 'agentModel') el = form?.querySelector?.('#agentModelInput') || document.getElementById('agentModelInput');
            else if (id.endsWith('Input')) {
                const altId = id.slice(0, -5);
                el = form?.querySelector?.(`#${altId}`) || document.getElementById(altId);
            } else {
                const altId = `${id}Input`;
                el = form?.querySelector?.(`#${altId}`) || document.getElementById(altId);
            }
        }
        return el || null;
    }

    function refreshAgentControls() {
        agentSettingsForm = resolveAgentForm();
        editingAgentIdInput = getAgentControl('editingAgentId') || editingAgentIdInput;
        agentNameInput = getAgentControl('agentNameInput') || getAgentControl('agentName') || agentNameInput;
        agentAvatarInput = getAgentControl('agentAvatarInput') || getAgentControl('agentAvatar') || agentAvatarInput;
        agentAvatarPreview = getAgentControl('agentAvatarPreview') || agentAvatarPreview;
        agentModelInput = getAgentControl('agentModel') || getAgentControl('agentModelInput') || agentModelInput;
        agentTemperatureInput = getAgentControl('agentTemperature') || agentTemperatureInput;
        agentContextTokenLimitInput = getAgentControl('agentContextTokenLimit') || agentContextTokenLimitInput;
        agentMaxOutputTokensInput = getAgentControl('agentMaxOutputTokens') || agentMaxOutputTokensInput;
        agentTopPInput = getAgentControl('agentTopP') || agentTopPInput;
        agentTopKInput = getAgentControl('agentTopK') || agentTopKInput;

        agentAvatarBorderColorInput = getAgentControl('agentAvatarBorderColor') || agentAvatarBorderColorInput;
        agentAvatarBorderColorTextInput = getAgentControl('agentAvatarBorderColorText') || agentAvatarBorderColorTextInput;
        agentNameTextColorInput = getAgentControl('agentNameTextColor') || agentNameTextColorInput;
        agentNameTextColorTextInput = getAgentControl('agentNameTextColorText') || agentNameTextColorTextInput;
        agentCustomCssInput = getAgentControl('agentCustomCss') || agentCustomCssInput;
        resetAvatarColorsBtn = getAgentControl('resetAvatarColorsBtn') || resetAvatarColorsBtn;
        openModelSelectBtn = getAgentControl('openModelSelectBtn') || openModelSelectBtn;

        agentTtsVoicePrimarySelect = getAgentControl('agentTtsVoicePrimary') || agentTtsVoicePrimarySelect;
        agentTtsRegexPrimaryInput = getAgentControl('agentTtsRegexPrimary') || agentTtsRegexPrimaryInput;
        agentTtsVoiceSecondarySelect = getAgentControl('agentTtsVoiceSecondary') || agentTtsVoiceSecondarySelect;
        agentTtsRegexSecondaryInput = getAgentControl('agentTtsRegexSecondary') || agentTtsRegexSecondaryInput;
        refreshTtsModelsBtn = getAgentControl('refreshTtsModelsBtn') || refreshTtsModelsBtn;
        agentTtsSpeedSlider = getAgentControl('agentTtsSpeed') || agentTtsSpeedSlider;
    }

    function reportSettingsSaveResult(form, success, error = '') {
        form?.dispatchEvent(new CustomEvent('vcp-settings-save-result', {
            detail: { success: Boolean(success), error }
        }));
    }

    function reportSettingsDeleteResult(form, success, { cancelled = false, error = '' } = {}) {
        form?.dispatchEvent(new CustomEvent('vcp-settings-delete-result', {
            detail: { success: Boolean(success), cancelled: Boolean(cancelled), error }
        }));
    }

    let settingsDisplayToken = 0;

    /**
     * Displays the appropriate settings view (agent, group, or default prompt)
     * based on the currently selected item.
     */
    async function displaySettingsForItem(item = null, type = 'agent') {
        const displayToken = ++settingsDisplayToken;
        let currentSelectedItem;
        if (typeof item === 'string') {
            const refItem = refs.currentSelectedItemRef?.get?.();
            if (refItem && refItem.id === item) {
                currentSelectedItem = refItem;
            } else {
                currentSelectedItem = { id: item, type: type || 'agent' };
            }
        } else if (item && typeof item === 'object') {
            currentSelectedItem = item;
        } else {
            currentSelectedItem = refs.currentSelectedItemRef?.get?.() || {};
        }

        // Settings rendering owns a local snapshot, never the borrowed selection.
        currentSelectedItem = { ...currentSelectedItem, type: currentSelectedItem.type || type || 'agent' };
        const settingsSurface = window.VCPSettingsSidebar;

        const agentSettingsExists = agentSettingsContainer && typeof agentSettingsContainer.style !== 'undefined';
        const groupSettingsExists = groupSettingsContainer && typeof groupSettingsContainer.style !== 'undefined';

        if (currentSelectedItem.id) {
            if (selectedItemNameForSettingsSpan) {
                selectedItemNameForSettingsSpan.textContent = currentSelectedItem.name || currentSelectedItem.id;
            }

            if (currentSelectedItem.type === 'agent') {
                let agentConfig = currentSelectedItem.config;
                if (!agentConfig && electronAPI?.getAgentConfig) {
                    try {
                        agentConfig = await electronAPI.getAgentConfig(currentSelectedItem.id);
                    } catch (err) {
                        console.warn(`[SettingsManager] Failed to fetch agent config for ${currentSelectedItem.id}:`, err);
                    }
                }
                if (displayToken !== settingsDisplayToken) return;
                const viewToken = settingsSurface?.show?.('agent', { id: currentSelectedItem.id });
                if (itemSettingsContainerTitle) itemSettingsContainerTitle.textContent = 'Agent 设置: ';
                if (deleteItemBtn) deleteItemBtn.textContent = '删除此 Agent';
                agentConfig ||= currentSelectedItem;
                // List selections carry the resolved avatar outside config; full IPC configs
                // already include it (null explicitly means no saved avatar).
                const listAvatar = currentSelectedItem.avatarUrl;
                if (!Object.hasOwn(agentConfig, 'avatarUrl') && listAvatar
                    && !globalThis.vcpDefaultAvatar?.isDefaultAgent(listAvatar)) {
                    agentConfig = { ...agentConfig, avatarUrl: listAvatar };
                }
                await populateAgentSettingsForm(currentSelectedItem.id, agentConfig, viewToken);
            } else if (currentSelectedItem.type === 'group') {
                settingsSurface?.show?.('group', { id: currentSelectedItem.id });
                if (itemSettingsContainerTitle) itemSettingsContainerTitle.textContent = '群组设置: ';
                if (deleteItemBtn) deleteItemBtn.textContent = '删除此群组';
                if (window.GroupRenderer && typeof window.GroupRenderer.displayGroupSettingsPage === 'function') {
                    await window.GroupRenderer.displayGroupSettingsPage(currentSelectedItem.id);
                } else {
                    console.error("GroupRenderer or displayGroupSettingsPage not available.");
                    if (groupSettingsExists) groupSettingsContainer.innerHTML = "<p>无法加载群组设置界面。</p>";
                }
            }
            if (displayToken !== settingsDisplayToken) {
                console.debug(`[SettingsManager] Stale displaySettingsForItem completed for item ${currentSelectedItem.id}, discarded.`);
                return;
            }
        } else {
            settingsSurface?.show?.('prompt', { message: '请先在左侧选择一个 Agent 或群组以查看或修改其设置。' });
            selectItemPromptForSettings.textContent = '请先在左侧选择一个 Agent 或群组以查看或修改其设置。';
            itemSettingsContainerTitle.textContent = '设置';
            selectedItemNameForSettingsSpan.textContent = '';
        }
    }

    /**
     * Populates the agent settings form with the config of the selected agent.
     * @param {string} agentId - The ID of the agent.
     * @param {object} agentConfig - The configuration object for the agent.
     */
    function populateAgentSettingsForm(agentId, agentConfig, viewToken = null) {
        const populateToken = ++agentSettingsPopulateToken;

        const previousAgentId = editingAgentIdInput?.value;
        if (previousAgentId && previousAgentId === settledAgentId && isAgentSettingsDirty) {
            try {
                const draft = collectAgentDraftConfig(previousAgentId);
                // 名称框清空时 collectAgentDraftConfig 会回退到 currentSelectedItemRef，切换途中它已经指向新的 Agent，
                // 草稿里留着就会在恢复后把这个 Agent 存成别人的名字；不记名称，恢复时用磁盘上的
                if (!agentNameInput?.value?.trim?.()) delete draft.name;
                unsavedAgentDrafts.set(previousAgentId, draft);
            } catch (error) {
                console.warn(`[SettingsManager] Could not keep the unsaved draft for ${previousAgentId}:`, error);
            }
        }
        settledAgentId = '';
        const retainedDraft = agentConfig && !agentConfig.error ? unsavedAgentDrafts.get(agentId) : null;
        if (retainedDraft) {
            agentConfig = { ...agentConfig, ...structuredClone(retainedDraft) };
        }

        // 新增提示词编辑器只是尚未提交到列表的临时草稿，不属于 Agent 配置。
        // 表单 DOM 会被所有 Agent 复用，因此切换 Agent 时必须立即清空，否则 A 的
        // 草稿会继续显示在 B 的设置中，并可能被误添加、误保存到 B。
        if (editingAgentIdInput?.value !== agentId) {
            window.VCPSettingsSlots?.mimoDirector?.clearDraft?.();
        }

        // 所有 Agent 共用同一套表单和 PromptManager。串行切换上下文，并让较新的请求淘汰
        // 尚未开始写 DOM 的旧请求，避免异步初始化/保存交错后把 A 的内容显示或保存到 B。
        const populateTask = async () => {
            if (populateToken !== agentSettingsPopulateToken) {
                console.debug(`[SettingsManager] Skipping stale settings population for agent ${agentId}.`);
                return { stale: true };
            }

            if (viewToken && !window.VCPSettingsSidebar?.isCurrent?.(viewToken)) {
                return { stale: true };
            }

            if (!agentConfig || agentConfig.error) {
                uiHelper.showToastNotification(`加载Agent配置失败: ${agentConfig?.error || '未知错误'}`, 'error');
                window.VCPSettingsSidebar?.show?.('prompt', { message: `加载 ${agentId} 配置失败。` });
                selectItemPromptForSettings.textContent = `加载 ${agentId} 配置失败。`;
                return;
            }

            // Quiescent Unmount discipline: commit active input value before switching agent context
            const activeEl = document.activeElement;
            if (activeEl && (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA') && activeEl.closest('#agentSettingsForm')) {
                try { activeEl.blur(); } catch (_) {}
            }

            // 加载/切换只读，禁止通过保存旧表单来完成上下文交接。

            // Initialize PromptManager (Singleton Pattern)
            const systemPromptContainer = getAgentControl('systemPromptContainer');
            if (systemPromptContainer && window.PromptManager) {
                if (!promptManager) {
                    promptManager = new window.PromptManager();
                    await promptManager.init({
                        containerElement: systemPromptContainer,
                        electronAPI: electronAPI
                    });
                }

                if (populateToken !== agentSettingsPopulateToken) {
                    console.debug(`[SettingsManager] Aborting stale prompt context switch for agent ${agentId}.`);
                    return { stale: true };
                }

                await promptManager.updateAgentContext(agentId, agentConfig);
            }

            if (populateToken !== agentSettingsPopulateToken) {
                console.debug(`[SettingsManager] Aborting stale settings render for agent ${agentId}.`);
                return { stale: true };
            }

            if (viewToken && !window.VCPSettingsSidebar?.isCurrent?.(viewToken)) {
                return { stale: true };
            }

        refreshAgentControls();

        if (editingAgentIdInput) editingAgentIdInput.value = agentId;
        if (agentNameInput) agentNameInput.value = agentConfig.name || agentId;

        if (agentModelInput) agentModelInput.value = agentConfig.model || '';
        if (agentTemperatureInput) agentTemperatureInput.value = agentConfig.temperature === null ? '' : (agentConfig.temperature !== undefined ? agentConfig.temperature : 0.7);
        if (agentContextTokenLimitInput) agentContextTokenLimitInput.value = agentConfig.contextTokenLimit === null ? '' : (agentConfig.contextTokenLimit ?? '');
        if (agentMaxOutputTokensInput) agentMaxOutputTokensInput.value = agentConfig.maxOutputTokens === null ? '' : (agentConfig.maxOutputTokens ?? '');
        if (agentTopPInput) agentTopPInput.value = agentConfig.top_p === null ? '' : (agentConfig.top_p !== undefined ? agentConfig.top_p : '');
        if (agentTopKInput) agentTopKInput.value = agentConfig.top_k === null ? '' : (agentConfig.top_k !== undefined ? agentConfig.top_k : '');
        const windowSizeInput = getAgentControl('agentContextMessageWindowSize');
        if (windowSizeInput) windowSizeInput.value = agentConfig.contextMessageWindowSize ?? '';

        const streamOutput = agentConfig.streamOutput !== undefined ? agentConfig.streamOutput : true;
        const streamOutputTrue = getAgentControl('agentStreamOutputTrue');
        const streamOutputFalse = getAgentControl('agentStreamOutputFalse');
        if (streamOutputTrue) streamOutputTrue.checked = streamOutput === true || String(streamOutput) === 'true';
        if (streamOutputFalse) streamOutputFalse.checked = streamOutput === false || String(streamOutput) === 'false';

        // 获取头像包装器元素
        const avatarWrapper = agentAvatarPreview?.closest('.agent-avatar-wrapper');

        if (agentAvatarPreview) {
            if (agentConfig.avatarUrl) {
                agentAvatarPreview.src = `${agentConfig.avatarUrl}${agentConfig.avatarUrl.includes('?') ? '&' : '?'}t=${Date.now()}`;
                agentAvatarPreview.hidden = false;
                // 有头像时移除 no-avatar 类
                if (avatarWrapper) {
                    avatarWrapper.classList.remove('no-avatar');
                }
            } else {
                // 头像为空时显示默认头像，不进行颜色提取
                agentAvatarPreview.src = globalThis.vcpDefaultAvatar?.forAgent(agentId) || 'assets/default_avatar.png';
                agentAvatarPreview.hidden = false;
                // 无头像时添加 no-avatar 类，确保相机图标始终显示
                if (avatarWrapper) {
                    avatarWrapper.classList.add('no-avatar');
                }
            }
        }
        if (agentAvatarInput) agentAvatarInput.value = '';
        if (mainRendererFunctions.setCroppedFile) {
            mainRendererFunctions.setCroppedFile('agent', null);
        }
        void ensurePortraitSettings()?.load(agentId, agentConfig);

        // Populate custom style settings.  Programmatic populate writes must
        // signal the mounted presentation primitives (vcp-uiux-sync, matching
        // the settings-bridge set() contract) so mirrored displays — the TTS
        // speed readout and the avatar preview border — converge on the newly
        // selected Agent instead of keeping the previous one's values.
        const signalPresentationSync = (node) => {
            if (!node) return;
            const EventCtor = node.ownerDocument?.defaultView?.CustomEvent ?? CustomEvent;
            node.dispatchEvent(new EventCtor('vcp-uiux-sync', { bubbles: true }));
        };
        if (agentAvatarBorderColorInput) {
            agentAvatarBorderColorInput.value = agentConfig.avatarBorderColor || '#3d5a80';
            signalPresentationSync(agentAvatarBorderColorInput);
        }
        if (agentAvatarBorderColorTextInput) {
            agentAvatarBorderColorTextInput.value = agentConfig.avatarBorderColor || '#3d5a80';
        }
        if (agentNameTextColorInput) {
            agentNameTextColorInput.value = agentConfig.nameTextColor || '#ffffff';
            signalPresentationSync(agentNameTextColorInput);
        }
        if (agentNameTextColorTextInput) {
            agentNameTextColorTextInput.value = agentConfig.nameTextColor || '#ffffff';
        }
        if (agentCustomCssInput) {
            agentCustomCssInput.value = agentConfig.customCss || '';
        }

        for (const key of ['toolPresentation', 'toolExpansion']) {
            const control = getAgentControl(`agent${key[0].toUpperCase()}${key.slice(1)}`);
            if (control) {
                control.value = agentConfig[key] || 'inherit';
                if (!control.value) control.value = 'inherit';
                signalPresentationSync(control);
            }
        }

        // Load card CSS
        const agentCardCssInput = getAgentControl('agentCardCss');
        if (agentCardCssInput) {
            agentCardCssInput.value = agentConfig.cardCss || '';
        }

        // Load chat CSS
        const agentChatCssInput = getAgentControl('agentChatCss');
        if (agentChatCssInput) {
            agentChatCssInput.value = agentConfig.chatCss || '';
        }

        // Apply card CSS to the identity container in settings page
        applyCardCssToIdentityContainer(agentConfig.cardCss || '');

        // Load disableCustomColors setting
        const disableCustomColorsCheckbox = getAgentControl('disableCustomColors');
        if (disableCustomColorsCheckbox) {
            disableCustomColorsCheckbox.checked = agentConfig.disableCustomColors || false;
        }

        // Load useThemeColorsInChat setting
        const useThemeColorsInChatCheckbox = getAgentControl('useThemeColorsInChat');
        if (useThemeColorsInChatCheckbox) {
            useThemeColorsInChatCheckbox.checked = agentConfig.useThemeColorsInChat || false;
        }

        // Populate bilingual TTS settings
        await populateTtsModels(agentConfig.ttsVoicePrimary, agentConfig.ttsVoiceSecondary);

        // Voice lookup is asynchronous.  A newer Agent selection owns the
        // shared form, so a stale lookup must not write prompts, regexes, or
        // speed into the replacement Agent's canonical controls.
        if (populateToken !== agentSettingsPopulateToken) {
            console.debug(`[SettingsManager] Aborting stale TTS settings render for agent ${agentId}.`);
            return { stale: true };
        }

        if (agentTtsRegexPrimaryInput) {
            agentTtsRegexPrimaryInput.value = agentConfig.ttsRegexPrimary || '';
        }
        if (agentTtsRegexSecondaryInput) {
            agentTtsRegexSecondaryInput.value = agentConfig.ttsRegexSecondary || '';
        }
        currentAgentTtsDirectorPrompts = Array.isArray(agentConfig.ttsDirectorPrompts)
            ? agentConfig.ttsDirectorPrompts.map(item => String(item || '').trim()).filter(Boolean)
            : [];
        window.VCPSettingsSlots?.mimoDirector?.setPrompts?.(currentAgentTtsDirectorPrompts);

        if (agentTtsSpeedSlider) {
            agentTtsSpeedSlider.value = agentConfig.ttsSpeed !== undefined ? agentConfig.ttsSpeed : 1.0;
            signalPresentationSync(agentTtsSpeedSlider);
            const speedValueDisplay = getAgentControl('ttsSpeedValue');
            if (speedValueDisplay) {
                speedValueDisplay.textContent = Number(agentTtsSpeedSlider.value).toFixed(1);
            }
        }

        // Load and render regex rules
        currentAgentRegexes = JSON.parse(JSON.stringify(agentConfig.stripRegexes || [])); // Deep copy
        renderRegexList();

            // Restore collapse states after dynamic content is ready
            restoreCollapseStates(agentConfig);
            updateAllSectionSummaries();
            scheduleStickyButtonsRefresh();
            isAgentSettingsDirty = false;
            agentSettingsRevision = 0;
            settledAgentId = agentId;
            if (typeof globalThis.vcpUpdateFormStateDot === 'function') {
                globalThis.vcpUpdateFormStateDot('done');
            }
            if (retainedDraft) {
                markAgentSettingsDirty();
                uiHelper.showToastNotification(`已恢复 ${agentConfig.name || agentId} 未保存的修改，点击保存后生效。`, 'info');
            }
            document.dispatchEvent(new CustomEvent('vcp-settings-surface-updated', {
                detail: { kind: 'agent', root: agentSettingsForm }
            }));
        };

        const queuedTask = agentSettingsPopulateQueue
            .catch(error => {
                console.error('[SettingsManager] Previous settings population failed:', error);
            })
            .then(populateTask);

        agentSettingsPopulateQueue = queuedTask;
        return queuedTask;
    }

    function parseOptionalNumberInput(input, parser) {
        const rawValue = input?.value?.trim() ?? '';
        if (rawValue === '') return null;

        const parsedValue = parser(rawValue);
        return Number.isFinite(parsedValue) ? parsedValue : null;
    }

    // The form's current values as an Agent config patch. Save persists it;
    // switching away keeps it as the Agent's unsaved draft.
    function collectAgentDraftConfig(agentId) {
        const systemPromptData = promptManager ? (promptManager.collectDraft?.() || {}) : {};
        const currentConfig = refs.currentSelectedItemRef?.get?.()?.config;
        const resolvedModelInput = getAgentControl('agentModel') || agentModelInput;
        const resolvedModel = resolvedModelInput ? resolvedModelInput.value.trim() : (currentConfig?.model || 'gemini-pro');
        return {
            name: agentNameInput?.value?.trim?.() || (currentConfig ? currentConfig.name : agentId),
            ...systemPromptData,
            model: resolvedModel || 'gemini-pro',
            temperature: parseOptionalNumberInput(agentTemperatureInput, Number.parseFloat),
            contextTokenLimit: parseOptionalNumberInput(agentContextTokenLimitInput, value => Number.parseInt(value, 10)),
            contextMessageWindowSize: parseOptionalNumberInput(getAgentControl('agentContextMessageWindowSize'), Number),
            maxOutputTokens: parseOptionalNumberInput(agentMaxOutputTokensInput, value => Number.parseInt(value, 10)),
            top_p: parseOptionalNumberInput(agentTopPInput, Number.parseFloat),
            top_k: parseOptionalNumberInput(agentTopKInput, value => Number.parseInt(value, 10)),
            streamOutput: getAgentControl('agentStreamOutputTrue')?.checked ?? true,
            ttsVoicePrimary: agentTtsVoicePrimarySelect?.value || '',
            ttsRegexPrimary: agentTtsRegexPrimaryInput?.value?.trim?.() || '',
            ttsVoiceSecondary: agentTtsVoiceSecondarySelect?.value || '',
            ttsRegexSecondary: agentTtsRegexSecondaryInput?.value?.trim?.() || '',
            ttsDirectorPrompts: [...currentAgentTtsDirectorPrompts],
            ttsSpeed: parseFloat(agentTtsSpeedSlider?.value || 1),
            stripRegexes: structuredClone(currentAgentRegexes),
            avatarBorderColor: agentAvatarBorderColorInput?.value || '',
            nameTextColor: agentNameTextColorInput?.value || '',
            customCss: agentCustomCssInput?.value?.trim?.() || '',
            cardCss: getAgentControl('agentCardCss')?.value?.trim?.() || '',
            chatCss: getAgentControl('agentChatCss')?.value?.trim?.() || '',
            toolPresentation: getAgentControl('agentToolPresentation')?.value || 'inherit',
            toolExpansion: getAgentControl('agentToolExpansion')?.value || 'inherit',
            disableCustomColors: getAgentControl('disableCustomColors')?.checked || false,
            useThemeColorsInChat: getAgentControl('useThemeColorsInChat')?.checked || false,
            ...(portraitSettings ? { portraitDisplay: portraitSettings.getDisplay() } : {}),
            uiCollapseStates: getCurrentCollapseStates()
        };
    }

    /**
     * Handles the submission of the agent settings form, saving the changes.
     * @param {Event} event - The form submission event.
     */
    async function saveCurrentAgentSettings(event) {
        if (event?.preventDefault) {
            event.preventDefault();
        }
        refreshAgentControls();
        const saveToken = agentSettingsPopulateToken;
        const saveDisplayToken = settingsDisplayToken;
        const isSaveContextCurrent = () =>
            saveToken === agentSettingsPopulateToken && saveDisplayToken === settingsDisplayToken;
        const saveButton = agentSettingsForm?.querySelector?.('button[type="submit"]') || null;
        const agentId = editingAgentIdInput?.value;
        if (!agentId) {
            console.error("[SettingsManager] Cannot save agent settings: agentId is missing.");
            uiHelper.showToastNotification("保存失败：未指定 Agent ID", 'error');
            reportSettingsSaveResult(agentSettingsForm, false, 'missing-agent-id');
            return { success: false, error: 'missing-agent-id' };
        }
        if (promptManager?.getAgentId?.() && promptManager.getAgentId() !== agentId) {
            console.warn(`[SettingsManager] Blocked save for ${agentId}: PromptManager is bound to ${promptManager.getAgentId()}.`);
            uiHelper.showToastNotification('Agent 正在切换，请稍后再保存。', 'warning');
            reportSettingsSaveResult(agentSettingsForm, false, 'agent-switching');
            return { success: false, error: 'agent-switching' };
        }

        // Prompt 子模块只维护草稿；统一保存时一次性收集快照。
        const saveRevision = agentSettingsRevision;
        const newConfig = collectAgentDraftConfig(agentId);
        if (editingAgentIdInput?.value !== agentId || (promptManager && promptManager.getAgentId?.() !== agentId)) {
            reportSettingsSaveResult(agentSettingsForm, false, 'stale-agent');
            return { success: false, error: 'stale-agent' };
        }

        if (!newConfig.name) {
            uiHelper.showToastNotification("Agent名称不能为空！", 'error');
            reportSettingsSaveResult(agentSettingsForm, false, 'missing-name');
            return { success: false, error: 'missing-name' };
        }

        const windowSizeInput = getAgentControl('agentContextMessageWindowSize');
        const windowSize = newConfig.contextMessageWindowSize;
        if (windowSizeInput?.validity?.badInput
            || (windowSize !== null && (!Number.isInteger(windowSize) || windowSize < 1 || windowSize > 10000))) {
            uiHelper.showToastNotification('单聊上下文楼层上限必须留空，或填写 1 到 10000 的整数。', 'error');
            windowSizeInput?.focus?.();
            reportSettingsSaveResult(agentSettingsForm, false, 'invalid-context-message-window-size');
            return { success: false, error: 'invalid-context-message-window-size' };
        }

        const croppedFile = mainRendererFunctions.getCroppedFile('agent');
        if (croppedFile) {
            try {
                const arrayBuffer = await croppedFile.arrayBuffer();
                const avatarResult = await electronAPI.saveAvatar(agentId, {
                    name: croppedFile.name,
                    type: croppedFile.type,
                    buffer: arrayBuffer
                });

                if (avatarResult.error) {
                    uiHelper.showToastNotification(`保存Agent头像失败: ${avatarResult.error}`, 'error');
                    reportSettingsSaveResult(agentSettingsForm, false, avatarResult.error);
                    // 如果头像保存失败，视情况决定是否继续保存其他配置。这里选择报错并中断。
                    return { success: false, error: avatarResult.error };
                } else {
                    // 只在成功保存真实头像文件后才提取颜色
                    if (avatarResult.needsColorExtraction && avatarResult.avatarUrl && electronAPI.saveAvatarColor) {
                        // 这里不阻塞主流程，但也进行错误处理
                        uiHelper.getAverageColorFromAvatar(avatarResult.avatarUrl, (avgColor) => {
                            if (avgColor) {
                                electronAPI.saveAvatarColor({ type: 'agent', id: agentId, color: avgColor })
                                    .then((saveColorResult) => {
                                        if (saveColorResult && saveColorResult.success) {
                                            if (refs.currentSelectedItemRef.get().id === agentId && refs.currentSelectedItemRef.get().type === 'agent' && messageRenderer) {
                                                messageRenderer.setCurrentItemAvatarColor(avgColor);
                                            }
                                        } else {
                                            console.warn(`Failed to save agent ${agentId} avatar color:`, saveColorResult?.error);
                                        }
                                    }).catch(err => console.error(`Error saving agent ${agentId} avatar color:`, err));
                            }
                        });
                    }
                    if (isSaveContextCurrent() && mainRendererFunctions.getCroppedFile('agent') === croppedFile) {
                        if (agentAvatarPreview) agentAvatarPreview.src = avatarResult.avatarUrl;
                        mainRendererFunctions.setCroppedFile('agent', null);
                        if (agentAvatarInput) agentAvatarInput.value = '';
                    }
                }
            } catch (readError) {
                console.error("读取Agent头像文件失败:", readError);
                uiHelper.showToastNotification(`读取Agent头像文件失败: ${readError.message}`, 'error');
                reportSettingsSaveResult(agentSettingsForm, false, readError.message);
                return { success: false, error: readError.message }; // 中断保存
            }
        }

        // 暂存的立绘图片和头像一样，点保存时才写进 Agent 目录
        let portraitFilesChanged = false;
        if (portraitSettings?.hasPendingFiles?.(agentId)) {
            const portraitResult = await portraitSettings.commit(agentId);
            if (!portraitResult?.success) {
                uiHelper.showToastNotification(`保存立绘失败: ${portraitResult?.error || '未知错误'}`, 'error');
                reportSettingsSaveResult(agentSettingsForm, false, portraitResult?.error || 'portrait-save-failed');
                return { success: false, error: portraitResult?.error || 'portrait-save-failed' };
            }
            portraitFilesChanged = portraitResult.changed === true;
        }

        let result;
        try {
            result = await electronAPI.saveAgentConfig(agentId, newConfig);
        } catch (error) {
            console.error('[SettingsManager] Failed to save agent settings:', error);
            uiHelper.showToastNotification(`保存Agent设置时出错: ${error.message}`, 'error');
            reportSettingsSaveResult(agentSettingsForm, false, error.message);
            return { success: false, error: error.message };
        }
        if (!isSaveContextCurrent()) {
            return { success: result?.success === true, stale: true, result };
        }
        if (!result?.success) {
            reportSettingsSaveResult(agentSettingsForm, false, result?.error || result?.message || 'save-failed');
            if (saveButton) uiHelper.showSaveFeedback(saveButton, false, '保存失败', '保存 Agent 设置');
            uiHelper.showToastNotification(`保存Agent设置失败: ${result?.error || '未知错误'}`, 'error');
            return { success: false, error: result?.error || 'save-failed' };
        }

        unsavedAgentDrafts.delete(agentId);
        if (agentSettingsRevision === saveRevision) {
            isAgentSettingsDirty = false;
        }
        if (saveButton) uiHelper.showSaveFeedback(saveButton, true, '已保存!', '保存 Agent 设置');
        try {
            if (window.itemListManager?.loadItems) {
                await window.itemListManager.loadItems();
            }

            const currentSelectedItem = refs.currentSelectedItemRef?.get?.();
            if (currentSelectedItem && currentSelectedItem.id === agentId && currentSelectedItem.type === 'agent') {
                const updatedAgentConfig = await electronAPI.getAgentConfig(agentId);
                const selectedNow = refs.currentSelectedItemRef?.get?.();
                if (!isSaveContextCurrent() || selectedNow?.id !== agentId || selectedNow?.type !== 'agent') {
                    return { success: true, stale: true, result };
                }

                // ⚠️ 检查是否返回错误对象
                if (updatedAgentConfig && updatedAgentConfig.error) {
                    console.error(`[SettingsManager] Failed to get updated agent config:`, updatedAgentConfig.error);
                    uiHelper.showToastNotification(`无法刷新Agent配置: ${updatedAgentConfig.error}`, 'warning');
                    // 仍然更新名称，但不更新其他可能缺失的属性
                    refs.currentSelectedItemRef.set({ ...currentSelectedItem, name: newConfig.name });
                    if (selectedItemNameForSettingsSpan) {
                        selectedItemNameForSettingsSpan.textContent = newConfig.name;
                    }
                    if (mainRendererFunctions.updateChatHeader) {
                        mainRendererFunctions.updateChatHeader(`与 ${newConfig.name} 聊天中`);
                    }
                } else if (updatedAgentConfig) {
                    const nextSelectedItem = currentSelectedItem.config
                        ? { ...currentSelectedItem, name: newConfig.name, config: updatedAgentConfig }
                        : { ...currentSelectedItem, ...updatedAgentConfig, name: newConfig.name };
                    refs.currentSelectedItemRef.set(nextSelectedItem);
                    window.dispatchEvent(new CustomEvent('vcp-tool-presentation-changed'));

                    // Update other UI parts via callbacks or direct calls if modules are passed in
                    if (mainRendererFunctions.updateChatHeader) {
                        mainRendererFunctions.updateChatHeader(`与 ${newConfig.name} 聊天中`);
                    }
                    if (messageRenderer) {
                        messageRenderer.setCurrentItemAvatar(updatedAgentConfig.avatarUrl);
                        messageRenderer.setCurrentItemAvatarColor(updatedAgentConfig.avatarCalculatedColor || null);
                    }
                    if (selectedItemNameForSettingsSpan) {
                        selectedItemNameForSettingsSpan.textContent = newConfig.name;
                    }
                }
            }
        } catch (projectionError) {
            console.error('[SettingsManager] Agent settings saved, but UI projection failed:', projectionError);
            uiHelper.showToastNotification(`Agent设置已保存，但界面刷新失败: ${projectionError.message || projectionError}`, 'warning');
        }
        // 侧栏首页按新的立绘和位置重画（没改立绘时也发：焦点、高度跟着配置走）
        window.dispatchEvent(new CustomEvent('vcp-agent-portrait-changed', {
            detail: { agentId, filesChanged: portraitFilesChanged }
        }));
        if (isSaveContextCurrent()) reportSettingsSaveResult(agentSettingsForm, true);
        return { success: true, stale: !isSaveContextCurrent(), result };
    }

    /**
     * Handles the deletion of the currently selected item (agent or group).
     */
    async function handleDeleteCurrentItem() {
        const currentSelectedItem = refs.currentSelectedItemRef.get();
        if (!currentSelectedItem.id) {
            uiHelper.showToastNotification("没有选中的项目可删除。", 'info');
            reportSettingsDeleteResult(agentSettingsForm, false, { error: 'missing-selection' });
            return;
        }

        const itemTypeDisplay = currentSelectedItem.type === 'group' ? '群组' : 'Agent';
        const itemName = currentSelectedItem.name || '当前选中的项目';

        let confirmed = false;
        if (window.VCPUIUX?.mountRiskConfirmation) {
            confirmed = await new Promise(resolve => {
                const createRiskScope = () => {
                    if (window.VCPLifecycle?.LifecycleScope) {
                        return new window.VCPLifecycle.LifecycleScope('agent-delete-risk');
                    }
                    const disposers = new Set();
                    let active = true;
                    const scope = {
                        label: 'agent-delete-risk',
                        get active() { return active; },
                        own(disposer) { disposers.add(disposer); return disposer; },
                        listen(target, type, handler, options) {
                            target.addEventListener(type, handler, options);
                            return scope.own(() => target.removeEventListener(type, handler, options));
                        },
                        child(childLabel) {
                            return createRiskScope();
                        },
                        dispose: async () => {
                            active = false;
                            for (const d of disposers) {
                                try { d(); } catch (_) {}
                            }
                            disposers.clear();
                        }
                    };
                    return scope;
                };
                const scope = createRiskScope();
                let settled = false;
                let modal = null;
                const finish = async (result) => {
                    if (settled) return;
                    settled = true;
                    if (modal) modal.setOpen(false);
                    try {
                        await scope.dispose();
                    } catch (_) {}
                    resolve(result);
                };
                modal = window.VCPUIUX.mountRiskConfirmation({
                    title: `删除 ${itemTypeDisplay}`,
                    description: `确定要删除 ${itemTypeDisplay} "${itemName}" 吗？该操作将永久清除其所有聊天记录与设置，不可撤销。`,
                    acknowledgeLabel: `我已知晓并确认删除该 ${itemTypeDisplay}`,
                    cancelLabel: '取消',
                    confirmLabel: '确认删除',
                    open: true,
                    acknowledged: false,
                    onAcknowledgedChange: (val) => {
                        modal?.setAcknowledged(val);
                    },
                    onConfirm: () => {
                        void finish(true);
                    },
                    onCancel: () => {
                        void finish(false);
                    }
                }, scope);
            });
        } else {
            confirmed = await uiHelper.showConfirmDialog(`您确定要删除 ${itemTypeDisplay} "${itemName}" 吗？其所有聊天记录和设置都将被删除，此操作不可撤销！`, '删除确认', '删除', '取消', true);
        }

        if (!confirmed) {
            reportSettingsDeleteResult(agentSettingsForm, false, { cancelled: true });
            return;
        }

        try {
            let result;
            if (currentSelectedItem.type === 'agent') {
                result = await electronAPI.deleteAgent(currentSelectedItem.id);
            } else if (currentSelectedItem.type === 'group') {
                result = await electronAPI.deleteAgentGroup(currentSelectedItem.id);
            }

            if (result && result.success) {
                const deletedItem = { itemId: currentSelectedItem.id, itemType: currentSelectedItem.type };
                if (currentSelectedItem.type === 'agent') {
                    unsavedAgentDrafts.delete(currentSelectedItem.id);
                    if (settledAgentId === currentSelectedItem.id) settledAgentId = '';
                }
                reportSettingsDeleteResult(agentSettingsForm, true);
                // Reset state in renderer via refs
                refs.currentSelectedItemRef.set({ id: null, type: null, name: null, avatarUrl: null, config: null });
                refs.currentTopicIdRef.set(null);
                refs.currentChatHistoryRef.set([]);

                // Call back to renderer to update UI
                if (mainRendererFunctions.onItemDeleted) {
                    mainRendererFunctions.onItemDeleted(deletedItem);
                }
            } else {
                reportSettingsDeleteResult(agentSettingsForm, false, { error: result?.error || 'unknown-error' });
                uiHelper.showToastNotification(`删除${itemTypeDisplay}失败: ${result?.error || '未知错误'}`, 'error');
            }
        } catch (error) {
            console.error('[SettingsManager] Failed to delete item:', error);
            reportSettingsDeleteResult(agentSettingsForm, false, { error: error.message });
            uiHelper.showToastNotification(`删除${itemTypeDisplay}时出错: ${error.message}`, 'error');
        }
    }

    /**
     * Populates the assistant agent select dropdown with available agents.
     */
    async function populateAssistantAgentSelect() {
        const assistantAgentSelect = document.getElementById('assistantAgent');
        if (!assistantAgentSelect) {
            console.warn('[SettingsManager] populateAssistantAgentSelect: assistantAgentSelect element not found');
            return;
        }

        const agents = await electronAPI.getAgents();
        if (agents && !agents.error) {
            assistantAgentSelect.innerHTML = '<option value="">请选择一个Agent</option>'; // Clear and add placeholder
            agents.forEach(agent => {
                const option = document.createElement('option');
                option.value = agent.id;
                option.textContent = agent.name || agent.id;
                assistantAgentSelect.appendChild(option);
            });
        } else {
            console.error('[SettingsManager] Failed to load agents for assistant select:', agents?.error);
            assistantAgentSelect.innerHTML = '<option value="">加载Agent失败</option>';
        }
    }

    /**
     * Populates the primary and secondary TTS voice model select dropdowns.
     * @param {string} currentPrimaryVoice - The currently selected primary voice.
     * @param {string} currentSecondaryVoice - The currently selected secondary voice.
     */
    function ensureThemedTtsSelects() {
        // Completely stop injecting WebAwesome into the sidebar TTS selects.
        // Sidebar selects are exclusively styled by styles/ui-system/settings-sidebar.css
        // with strict 32px height, 8px radius, and unified borders identical to adjacent inputs.
        return;
    }

    async function populateTtsModels(currentPrimaryVoice, currentSecondaryVoice) {
        if (!agentTtsVoicePrimarySelect || !agentTtsVoiceSecondarySelect) return;

        const populateToken = agentSettingsPopulateToken;
        const primarySelect = agentTtsVoicePrimarySelect;
        const secondarySelect = agentTtsVoiceSecondarySelect;
        const isCurrent = () => populateToken === agentSettingsPopulateToken
            && primarySelect === agentTtsVoicePrimarySelect
            && secondarySelect === agentTtsVoiceSecondarySelect;
        ensureThemedTtsSelects();
        const globalSettings = getGlobalSettings();
        const isNetworkMode = globalSettings.voiceMode === 'network';
        const commitOptions = (select, options, selectedValue = '') => {
            const current = [...select.options];
            const nextFlatOptions = options.flatMap(node => (
                node.tagName === 'OPTGROUP' ? [...node.querySelectorAll('option')] : [node]
            ));
            const sameStructure = current.length === nextFlatOptions.length
                && nextFlatOptions.every((option, index) => (
                    current[index]?.value === option.value
                    && current[index]?.textContent === option.textContent
                    && current[index]?.disabled === option.disabled
                    && current[index]?.parentElement?.label === option.parentElement?.label
                ));
            if (!sameStructure) select.replaceChildren(...options);
            select.value = selectedValue || '';
            // Property writes do not trigger MutationObserver or change.
            // Refresh presentation only; loading an Agent must not dirty its form.
            const EventCtor = select.ownerDocument?.defaultView?.CustomEvent ?? CustomEvent;
            select.dispatchEvent(new EventCtor('vcp-uiux-sync', { bubbles: true }));
        };

        try {
            let optionList = [];

            // Both local and network modes use the upstream TTS capability.
            // The retired WebIndexTTS2 catalog is no longer part of the runtime.
            const models = await electronAPI.sovitsGetModels();
            if (!isCurrent()) return;
            if (Array.isArray(models)) {
                optionList = models;
            } else if (models && typeof models === 'object') {
                optionList = Object.keys(models).map(modelName => ({
                    id: modelName,
                    voice: modelName,
                    displayName: modelName,
                    type: isNetworkMode ? 'preset' : 'local'
                }));
            }

            const seenVoices = new Set();
            optionList = optionList
                .map(item => ({
                    ...item,
                    id: item?.id || item?.voice || item?.uri,
                    voice: item?.voice || item?.uri || item?.id,
                    displayName: item?.displayName || item?.customName || item?.name || item?.voice || item?.uri || item?.id
                }))
                .filter(item => {
                    const optionValue = item.voice || item.id;
                    if (!optionValue || seenVoices.has(optionValue)) {
                        return false;
                    }
                    seenVoices.add(optionValue);
                    return true;
                });

            // Build the complete option trees off-DOM and commit each Select
            // once. Clearing before the async model lookup exposed an
            // intermediate option set to the Next Web Awesome proxy. Repeated
            // settings visits then made the custom element retain discarded
            // wa-option instances and listeners.
            const createOption = (value, label, { disabled = false, selected = false } = {}) => {
                const option = document.createElement('option');
                option.value = value;
                option.textContent = label;
                option.disabled = disabled;
                option.selected = selected;
                return option;
            };
            const createOptionGroups = (emptyLabel, selectedValue) => {
                const nodes = [createOption('', emptyLabel)];
                if (!isNetworkMode) {
                    optionList.forEach(item => {
                        const optionValue = item.voice || item.id;
                        nodes.push(createOption(optionValue, item.displayName || optionValue, {
                            selected: optionValue === selectedValue
                        }));
                    });
                    return nodes;
                }
                const groupDefinitions = [
                    ['preset', 'MiMo 预置音色'],
                    ['voicedesign', 'MiMo 自然语言控制'],
                    ['voiceclone', 'MiMo 克隆音色（AppData/mimotts）']
                ];
                groupDefinitions.forEach(([type, label]) => {
                    const items = optionList.filter(item => item.type === type);
                    if (!items.length) return;
                    const group = document.createElement('optgroup');
                    group.label = label;
                    items.forEach(item => {
                        const optionValue = item.voice || item.id;
                        group.appendChild(createOption(optionValue, item.displayName || optionValue, {
                            selected: optionValue === selectedValue
                        }));
                    });
                    nodes.push(group);
                });
                return nodes;
            };
            const primaryOptions = createOptionGroups('不使用语音', currentPrimaryVoice);
            const secondaryOptions = createOptionGroups('不使用', currentSecondaryVoice);
            if (optionList.length === 0) {
                const emptyLabel = isNetworkMode ? '未找到 MiMo 音色' : '暂无预设，请在 sovits5cppmanager 创建';
                primaryOptions.push(createOption('', emptyLabel, { disabled: true }));
                secondaryOptions.push(createOption('', emptyLabel, { disabled: true }));
            }
            commitOptions(agentTtsVoicePrimarySelect, primaryOptions, currentPrimaryVoice);
            commitOptions(agentTtsVoiceSecondarySelect, secondaryOptions, currentSecondaryVoice);
            ensureThemedTtsSelects();
        } catch (error) {
            if (!isCurrent()) return;
            console.error('Failed to get TTS models:', error);
            const errorLabel = isNetworkMode ? '获取网络音色失败' : '获取模型失败';
            const primaryErrorOption = document.createElement('option');
            const secondaryErrorOption = document.createElement('option');
            primaryErrorOption.value = '';
            secondaryErrorOption.value = '';
            primaryErrorOption.disabled = true;
            secondaryErrorOption.disabled = true;
            primaryErrorOption.textContent = errorLabel;
            secondaryErrorOption.textContent = errorLabel;
            commitOptions(agentTtsVoicePrimarySelect, [primaryErrorOption]);
            commitOptions(agentTtsVoiceSecondarySelect, [secondaryErrorOption]);
            ensureThemedTtsSelects();
            uiHelper.showToastNotification(isNetworkMode ? '获取网络音色失败' : '读取 GSV 本地声音预设失败', 'error');
        }
    }

    /**
     * 设置鼠标快捷键事件监听器
     */
    function setupMouseShortcuts() {
        const settingsContainer = document.getElementById('tabContentSettings');
        if (!settingsContainer) {
            console.warn('[SettingsManager] 设置容器未找到，跳过鼠标快捷键设置');
            return;
        }

        let lastRightClickTime = 0;

        // 双击右键：返回助手页面
        settingsContainer.addEventListener('contextmenu', (e) => {
            const currentTime = Date.now();
            const timeDiff = currentTime - lastRightClickTime;

            if (timeDiff < 300) { // 双击检测（300ms内）
                console.log('[SettingsManager] 检测到双击右键，返回助手页面');
                e.preventDefault();
                e.stopPropagation();

                // 切换到助手页面
                if (window.uiManager && typeof window.uiManager.switchToTab === 'function') {
                    window.uiManager.switchToTab('agents');
                    // 重置助手页面的鼠标事件状态，确保双击功能正常工作
                    if (window.itemListManager && typeof window.itemListManager.resetMouseEventStates === 'function') {
                        window.itemListManager.resetMouseEventStates();
                    }
                } else {
                    console.warn('[SettingsManager] uiManager不可用，无法切换到助手页面');
                }
            }

            lastRightClickTime = currentTime;
        });

        // 中键点击：进入话题页面
        settingsContainer.addEventListener('auxclick', (e) => {
            if (e.button === 1) { // 中键
                console.log('[SettingsManager] 检测到中键点击，进入话题页面');
                e.preventDefault();
                e.stopPropagation();

                // 切换到话题页面
                if (window.uiManager && typeof window.uiManager.switchToTab === 'function') {
                    window.uiManager.switchToTab('topics');
                } else {
                    console.warn('[SettingsManager] uiManager不可用，无法切换到话题页面');
                }
            }
        });

        // 防止中键点击的默认行为
        settingsContainer.addEventListener('mousedown', (e) => {
            if (e.button === 1) { // 中键
                e.preventDefault();
            }
        });

        console.log('[SettingsManager] 鼠标快捷键设置完成');
    }

    // --- Public API ---
    return {
        configureCapabilities: ({ settings = null } = {}) => {
            getGlobalSettings = typeof settings?.get === 'function'
                ? () => settings.get() || {}
                : () => ({});
        },
        init: (options) => {
            if (initialized) {
                console.warn('[SettingsManager] Ignored duplicate initialization.');
                return;
            }
            initialized = true;
            electronAPI = options.electronAPI;
            uiHelper = options.uiHelper;
            refs = options.refs;
            mainRendererFunctions = options.mainRendererFunctions;
            messageRenderer = options.messageRenderer || null;

            // DOM Elements (Always present)
            agentSettingsContainer = options.elements.agentSettingsContainer;
            groupSettingsContainer = options.elements.groupSettingsContainer;
            selectItemPromptForSettings = options.elements.selectItemPromptForSettings;
            itemSettingsContainerTitle = options.elements.itemSettingsContainerTitle;
            selectedItemNameForSettingsSpan = options.elements.selectedItemNameForSettingsSpan;
            deleteItemBtn = options.elements.deleteItemBtn;
            refreshAgentControls();
            topicSummaryModelInput = options.elements.topicSummaryModelInput;
            openTopicSummaryModelSelectBtn = options.elements.openTopicSummaryModelSelectBtn;
            // 🟢 监听模态框就绪事件，动态绑定延迟加载的元素
            document.addEventListener('modal-ready', (e) => {
                const { modalId } = e.detail;
                if (modalId === 'modelSelectModal') {
                    modelSelectModal = document.getElementById('modelSelectModal');
                    modelList = document.getElementById('modelList');
                    modelSearchInput = document.getElementById('modelSearchInput');
                    refreshModelsBtn = document.getElementById('refreshModelsBtn');

                    if (modelSearchInput) modelSearchInput.addEventListener('input', filterModels);
                    if (refreshModelsBtn) refreshModelsBtn.addEventListener('click', handleRefreshModels);
                }
                if (modalId === 'regexRuleModal') {
                    regexRuleModal = document.getElementById('regexRuleModal');
                    regexRuleForm = document.getElementById('regexRuleForm');
                    editingRegexRuleId = document.getElementById('editingRegexRuleId');
                    regexRuleTitle = document.getElementById('regexRuleTitle');
                    regexRuleFind = document.getElementById('regexRuleFind');
                    regexRuleReplace = document.getElementById('regexRuleReplace');
                    regexRuleMinDepth = document.getElementById('regexRuleMinDepth');
                    regexRuleMaxDepth = document.getElementById('regexRuleMaxDepth');
                    cancelRegexRuleBtn = document.getElementById('cancelRegexRule');
                    closeRegexRuleModalBtn = document.getElementById('closeRegexRuleModal');

                    if (regexRuleForm) regexRuleForm.addEventListener('submit', handleRegexFormSubmit);
                    if (cancelRegexRuleBtn) cancelRegexRuleBtn.addEventListener('click', closeRegexModal);
                    if (closeRegexRuleModalBtn) closeRegexRuleModalBtn.addEventListener('click', closeRegexModal);
                    if (regexRuleModal) {
                        regexRuleModal.addEventListener('click', (ev) => {
                            if (ev.target === regexRuleModal) closeRegexModal();
                        });
                    }
                }
                if (modalId === 'globalSettingsModal') {
                    topicSummaryModelInput = document.getElementById('topicSummaryModel');
                    openTopicSummaryModelSelectBtn = document.getElementById('openTopicSummaryModelSelectBtn');
                    mermaidRepairModelInput = document.getElementById('mermaidRepairModel');
                    openMermaidRepairModelSelectBtn = document.getElementById('openMermaidRepairModelSelectBtn');

                    if (openTopicSummaryModelSelectBtn) {
                        openTopicSummaryModelSelectBtn.addEventListener('click', () => handleOpenModelSelect(topicSummaryModelInput));
                    }
                    if (openMermaidRepairModelSelectBtn) {
                        openMermaidRepairModelSelectBtn.addEventListener('click', () => handleOpenModelSelect(mermaidRepairModelInput));
                    }
                }
            });

            if (!globalThis.vcpTopicSummaryClickDelegated) {
                globalThis.vcpTopicSummaryClickDelegated = true;
                document.addEventListener('click', (ev) => {
                    const topicBtn = ev.target?.closest?.('#openTopicSummaryModelSelectBtn');
                    if (topicBtn) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        handleOpenModelSelect(document.getElementById('topicSummaryModel'));
                        return;
                    }
                    const mermaidBtn = ev.target?.closest?.('#openMermaidRepairModelSelectBtn');
                    if (mermaidBtn) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        handleOpenModelSelect(document.getElementById('mermaidRepairModel'));
                        return;
                    }
                    const optimizeBtn = ev.target?.closest?.('#openInputOptimizationModelSelectBtn');
                    if (optimizeBtn && optimizeBtn.dataset.vcpTypedInputOptimizationModelPicker !== 'true') {
                        ev.preventDefault();
                        ev.stopPropagation();
                        handleOpenModelSelect(document.getElementById('inputOptimizationModel'));
                        return;
                    }
                    const lyricsModelBtn = ev.target?.closest?.('#openMusicLyricsTranslateModelSelectBtn');
                    if (lyricsModelBtn && lyricsModelBtn.dataset.vcpTypedMusicLyricsTranslateModelPicker !== 'true') {
                        ev.preventDefault();
                        ev.stopPropagation();
                        handleOpenModelSelect(document.getElementById('musicLyricsTranslateModel'));
                        return;
                    }
                    const desktopWidgetModelBtn = ev.target?.closest?.('#openDesktopWidgetModelSelectBtn');
                    if (desktopWidgetModelBtn && desktopWidgetModelBtn.dataset.vcpTypedDesktopWidgetModelPicker !== 'true') {
                        ev.preventDefault();
                        ev.stopPropagation();
                        handleOpenModelSelect(document.getElementById('desktopWidgetModel'));
                        return;
                    }
                    const refreshRowBtn = ev.target?.closest?.('#refreshTopicSummaryModelsBtn, #refreshMermaidRepairModelsBtn, #refreshInputOptimizationModelsBtn, #refreshMusicLyricsTranslateModelsBtn, #refreshDesktopWidgetModelsBtn');
                    if (refreshRowBtn && refreshRowBtn.dataset.vcpModelRefreshBound !== 'true') {
                        ev.preventDefault();
                        ev.stopPropagation();
                        void handleRefreshModels();
                    }
                });
            }

            // Event Listeners for always-present elements
            if (agentSettingsForm) {
                const updateStateDotIndicator = (state = 'done') => {
                    const indicator = getAgentControl('formSaveStateIndicator');
                    const dotHost = getAgentControl('formStateDotHost');
                    const label = getAgentControl('formStateDotLabel');
                    if (!indicator || !dotHost || !label) return;
                    indicator.dataset.state = state;
                    label.textContent = state === 'warning' ? '未保存更改' : (state === 'ongoing' ? '保存中...' : '已保存');
                    dotHost.replaceChildren();
                    if (window.VCPUIUX?.mountStateDot) {
                        try {
                            window.VCPUIUX.mountStateDot(dotHost, { state, size: 7 }, {
                                own: () => {},
                                child: () => ({ own: () => {}, listen: () => {}, dispose: () => {} }),
                                listen: () => {},
                                dispose: () => {}
                            });
                        } catch (_) {}
                    }
                };
                globalThis.vcpUpdateFormStateDot = updateStateDotIndicator;

                agentSettingsForm.addEventListener('submit', async (ev) => {
                    ev.preventDefault();
                    const submitToken = agentSettingsPopulateToken;
                    const submitDisplayToken = settingsDisplayToken;
                    clearTimeout(agentSettingsAutosaveTimer);
                    updateStateDotIndicator('ongoing');
                    try {
                        const saveResult = await saveCurrentAgentSettings(ev);
                        if (submitToken !== agentSettingsPopulateToken ||
                            submitDisplayToken !== settingsDisplayToken || saveResult?.stale) return;
                        if (saveResult && saveResult.success) {
                            updateStateDotIndicator(isAgentSettingsDirty ? 'warning' : 'done');
                        } else {
                            updateStateDotIndicator('warning');
                        }
                    } catch (err) {
                        console.error('[SettingsManager] Save submit error:', err);
                        if (submitToken === agentSettingsPopulateToken && submitDisplayToken === settingsDisplayToken) {
                            updateStateDotIndicator('warning');
                        }
                    }
                });
                agentSettingsForm.addEventListener('input', markAgentSettingsDirty);
                agentSettingsForm.addEventListener('change', markAgentSettingsDirty);
            }
            if (deleteItemBtn) {
                deleteItemBtn.addEventListener('click', handleDeleteCurrentItem);
            }
            if (agentAvatarInput) {
                window.VCPAvatarPicker?.bindInput({
                    input: agentAvatarInput,
                    preview: agentAvatarPreview,
                    cropType: 'agent',
                    onError: (error) => console.error('[SettingsManager] Agent avatar crop failed:', error),
                    onCommit: async (croppedFileResult, previewUrl) => {
                            mainRendererFunctions.setCroppedFile('agent', croppedFileResult);
                            if (agentAvatarPreview) {
                                // 只对用户上传的真实头像进行颜色提取，不对默认头像提取
                                // 裁切完成后立即计算颜色并填充到输入框
                                // 使用与全局设置相同的getDominantAvatarColor函数以保持一致性
                                if (window.getDominantAvatarColor) {
                                    window.getDominantAvatarColor(previewUrl).then((avgColor) => {
                                        if (avgColor && agentAvatarBorderColorInput && agentNameTextColorInput) {
                                            // 将rgb格式转换为hex格式
                                            const rgbMatch = avgColor.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
                                            if (rgbMatch) {
                                                const r = parseInt(rgbMatch[1]);
                                                const g = parseInt(rgbMatch[2]);
                                                const b = parseInt(rgbMatch[3]);
                                                const hexColor = '#' + [r, g, b].map(x => {
                                                    const hex = x.toString(16);
                                                    return hex.length === 1 ? '0' + hex : hex;
                                                }).join('');

                                                // 填充到两个颜色输入框
                                                agentAvatarBorderColorInput.value = hexColor;
                                                agentAvatarBorderColorTextInput.value = hexColor;
                                                agentNameTextColorInput.value = hexColor;
                                                agentNameTextColorTextInput.value = hexColor;

                                                // 更新头像预览的边框颜色
                                                agentAvatarPreview.style.borderColor = hexColor;

                                                console.log('[SettingsManager] Auto-filled colors from avatar:', hexColor);
                                            }
                                        }
                                    }).catch(err => {
                                        console.error('[SettingsManager] Error extracting color:', err);
                                    });
                                } else {
                                    console.warn('[SettingsManager] getDominantAvatarColor not available, using fallback');
                                    // 降级使用原来的方法
                                    uiHelper.getAverageColorFromAvatar(previewUrl, (avgColor) => {
                                        if (avgColor && agentAvatarBorderColorInput && agentNameTextColorInput) {
                                            const rgbMatch = avgColor.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
                                            if (rgbMatch) {
                                                const r = parseInt(rgbMatch[1]);
                                                const g = parseInt(rgbMatch[2]);
                                                const b = parseInt(rgbMatch[3]);
                                                const hexColor = '#' + [r, g, b].map(x => {
                                                    const hex = x.toString(16);
                                                    return hex.length === 1 ? '0' + hex : hex;
                                                }).join('');

                                                agentAvatarBorderColorInput.value = hexColor;
                                                agentAvatarBorderColorTextInput.value = hexColor;
                                                agentNameTextColorInput.value = hexColor;
                                                agentNameTextColorTextInput.value = hexColor;
                                                agentAvatarPreview.style.borderColor = hexColor;

                                                console.log('[SettingsManager] Auto-filled colors from avatar (fallback):', hexColor);
                                            }
                                        }
                                    });
                                }
                            }
                    },
                });
            }

            if (openModelSelectBtn) {
                openModelSelectBtn.addEventListener('click', () => handleOpenModelSelect(getAgentControl('agentModel') || agentModelInput));
            }
            if (modelSearchInput) {
                modelSearchInput.addEventListener('input', filterModels);
            }
            if (refreshModelsBtn) {
                refreshModelsBtn.addEventListener('click', handleRefreshModels);
            }
            if (electronAPI.onModelsUpdated) {
                modelsUpdatedDisposer = electronAPI.onModelsUpdated(async (models) => {
                    console.log('[SettingsManager] Received models-updated event. Repopulating list.');
                    let hotModelIds = [];
                    let favoriteModelIds = [];
                    try {
                        if (electronAPI.getHotModels) {
                            hotModelIds = await electronAPI.getHotModels();
                        }
                        if (electronAPI.getFavoriteModels) {
                            favoriteModelIds = await electronAPI.getFavoriteModels();
                        }
                    } catch (e) { /* ignore */ }
                    populateModelList(models, currentModelSelectCallback, hotModelIds, favoriteModelIds);
                });
            }

            window.addEventListener('pagehide', () => {
                modelsUpdatedDisposer?.();
                modelsUpdatedDisposer = null;
                promptManager?.destroy?.();
                promptManager = null;
            }, { once: true });

            if (refreshTtsModelsBtn) {
                refreshTtsModelsBtn.addEventListener('click', async () => {
                    const isNetworkMode = getGlobalSettings().voiceMode === 'network';
                    uiHelper.showToastNotification(isNetworkMode ? '正在刷新 MiMo 预置音色并扫描 AppData/mimotts...' : '正在刷新语音模型...', 'info');
                    try {
                        if (electronAPI.sovitsGetModels) {
                            await electronAPI.sovitsGetModels(true);
                        }
                        await populateTtsModels(agentTtsVoicePrimarySelect.value, agentTtsVoiceSecondarySelect.value);
                        uiHelper.showToastNotification(isNetworkMode ? 'MiMo 模式与克隆音频列表已刷新' : '语音模型列表已刷新', 'success');
                    } catch (e) {
                        uiHelper.showToastNotification(isNetworkMode ? '刷新网络音色失败' : '刷新语音模型失败', 'error');
                    }
                });
            }

            // 创建正则设置UI
            resolveRegexSlots();

            // 添加Agent设置滚动条粘性按钮逻辑
            setupAgentSettingsStickyButtons();

            // 设置鼠标快捷键
            setupMouseShortcuts();

            // Setup unified collapsible sections
            setupAgentSettingsSections();

            // Setup reset colors button
            if (resetAvatarColorsBtn) {
                resetAvatarColorsBtn.addEventListener('click', handleResetAvatarColors);
            }

            // Setup real-time two-way sync for avatar border color and name text color
            const syncColorPair = (picker, textInput, onColorChange) => {
                if (!picker || !textInput) return;
                picker.addEventListener('input', () => {
                    textInput.value = picker.value;
                    onColorChange?.(picker.value);
                });
                textInput.addEventListener('input', () => {
                    let val = textInput.value.trim();
                    if (!val.startsWith('#') && /^[0-9a-fA-F]{6}$/.test(val)) {
                        val = '#' + val;
                    }
                    if (/^#[0-9a-fA-F]{6}$/i.test(val)) {
                        picker.value = val;
                        onColorChange?.(val);
                    }
                });
            };

            syncColorPair(agentAvatarBorderColorInput, agentAvatarBorderColorTextInput, (hex) => {
                if (agentAvatarPreview) {
                    agentAvatarPreview.style.borderColor = hex;
                }
            });

            syncColorPair(agentNameTextColorInput, agentNameTextColorTextInput, (hex) => {
                const nameInput = getAgentControl('agentNameInput');
                if (nameInput) {
                    nameInput.style.color = hex;
                }
            });

            // Setup card CSS input real-time preview
            const agentCardCssInput = getAgentControl('agentCardCss');
            if (agentCardCssInput) {
                agentCardCssInput.addEventListener('input', (e) => {
                    applyCardCssToIdentityContainer(e.target.value);
                });
            }

            console.log('settingsManager initialized.');
            document.dispatchEvent(new CustomEvent('vcp-settings-surface-updated', {
                detail: { kind: 'agent', root: agentSettingsForm }
            }));

            // --- Global Settings Enhancements ---
            const vcpServerUrlInput = document.getElementById('vcpServerUrl');
            if (vcpServerUrlInput) {
                vcpServerUrlInput.addEventListener('blur', () => {
                    const rootUrl = completeVcpUrl(vcpServerUrlInput.value);
                    vcpServerUrlInput.value = rootUrl;
                });
            }
        },
        prewarmPromptManager: async () => {
            const systemPromptContainer = getAgentControl('systemPromptContainer');
            if (systemPromptContainer && window.PromptManager && !promptManager) {
                console.log('[SettingsManager] Pre-warming PromptManager...');
                promptManager = new window.PromptManager();
                await promptManager.init({
                    containerElement: systemPromptContainer,
                    electronAPI: electronAPI
                });
            }
        },
        displaySettingsForItem: displaySettingsForItem,
        populateAssistantAgentSelect: populateAssistantAgentSelect,
        // Expose for external use if needed, e.g., in the save function
        completeVcpUrl: completeVcpUrl,
        openModelSelectForInput: async (targetInputElement) => {
            await handleOpenModelSelect(targetInputElement);
        },
        // The MiMo director editor is a dynamic settings slot. Keep its
        // canonical array and persistence contract in the manager while the
        // slot owns rows, shortcuts and editor geometry.
        getTtsDirectorPrompts: () => [...currentAgentTtsDirectorPrompts],
        setTtsDirectorPrompts: (prompts) => {
            const nextPrompts = Array.isArray(prompts)
                ? prompts.map(prompt => String(prompt ?? '').trim()).filter(Boolean)
                : [];
            const changed = nextPrompts.length !== currentAgentTtsDirectorPrompts.length
                || nextPrompts.some((prompt, index) => prompt !== currentAgentTtsDirectorPrompts[index]);
            currentAgentTtsDirectorPrompts = nextPrompts;
            if (changed) markAgentSettingsDirty();
            updateSectionSummary('tts');
        },
        getTtsDirectorTemplate: () => TTS_DIRECTOR_TEMPLATE,
        // Presentation owners must use this narrow command rather than
        // reproducing the collapse-state projection themselves.  The manager
        // remains the only place that knows how the current Agent, summaries
        // and persisted uiCollapseStates fit together.
        toggleAgentSettingsSection: (key) => toggleAgentSettingsSection(key),
        persistCollapseStatesForCurrentSelection: () => persistCollapseStatesForCurrentSelection(),
        // Regex business actions.  The schema surface owns the buttons and the
        // listeners; the manager owns what a click actually does.  Exposed as
        // narrow commands so no presentation owner needs to reach into the
        // regex DOM or duplicate the modal/import flow.
        openRegexModal: (ruleData = null) => openRegexModal(ruleData),
        cancelAutosave: () => {
            if (agentSettingsAutosaveTimer) {
                clearTimeout(agentSettingsAutosaveTimer);
                agentSettingsAutosaveTimer = null;
            }
        },
        handleImportRegex: () => handleImportRegex(),
        // 兼容旧扩展调用，但禁止绕过保存按钮持久化共享表单。
        triggerAgentSave: async () => ({
            success: false,
            skipped: true,
            reason: 'manual-save-only',
            error: '请点击保存 Agent 设置按钮提交更改。'
        }),

        /**
         * 切 Tab 或关闭前不隐式提交设置，保留旧生命周期接口。
         */
        flushPendingSave: async () => ({ skipped: true, reason: 'manual-save-only' }),

        /**
         * 重新加载当前 Agent 的设置（用于外部触发刷新）
         * @param {string} agentId - Agent ID
         */
        reloadAgentSettings: async (agentId) => {
            // 检查是否正在编辑该 Agent
            if (editingAgentIdInput && editingAgentIdInput.value === agentId) {
                console.log('[SettingsManager] Reloading settings for agent:', agentId);

                // 确保设置页面是激活状态
                const settingsTab = document.getElementById('tabContentSettings');
                const isSettingsVisible = settingsTab && settingsTab.classList.contains('active');

                if (!isSettingsVisible) {
                    console.log('[SettingsManager] Settings tab not visible, performing silent config reload');
                    try {
                        const config = await electronAPI.getAgentConfig(agentId);
                        if (!config || config.error) {
                            console.error('[SettingsManager] Failed to load config for silent reload:', config?.error);
                            return await performFullTabSwitch(agentId);
                        }
                        // The Surface keeps the canonical form detached while the
                        // tab is inactive. Populate it in place without changing
                        // tab classes or creating a temporary hit area.
                        const viewToken = window.VCPSettingsSidebar?.show?.('agent', { id: agentId });
                        const result = await populateAgentSettingsForm(agentId, config, viewToken);
                        if (result?.stale) return result;
                        console.log('[SettingsManager] Agent settings reloaded silently');
                        return { success: true, silent: true };
                    } catch (error) {
                        console.error('[SettingsManager] Error during silent reload:', error);
                        return await performFullTabSwitch(agentId);
                    }
                }

                // 重新加载配置（设置页面可见的情况）
                const config = await electronAPI.getAgentConfig(agentId);
                if (config && !config.error) {
                    await new Promise(resolve => setTimeout(resolve, 50));
                    const viewToken = window.VCPSettingsSidebar?.show?.('agent', { id: agentId });
                    await populateAgentSettingsForm(agentId, config, viewToken);
                    console.log('[SettingsManager] Agent settings reloaded successfully');
                    sessionStorage.removeItem('pendingAgentReload');
                    return { success: true };
                } else {
                    console.error('[SettingsManager] Failed to reload agent config:', config?.error);
                    return { success: false, error: config?.error || 'Failed to load config' };
                }
            } else {
                console.log('[SettingsManager] Agent not currently being edited, skipping reload');
                return { success: true, skipped: true };
            }
        }
    };

    /**
     * 执行完整的标签切换刷新（降级方案 - 内部辅助函数）
     * @param {string} agentId - Agent ID
     */
    async function performFullTabSwitch(agentId) {
        console.log('[SettingsManager] Falling back to full tab switch method');

        const currentActiveTab = document.querySelector('.sidebar-tab-button.active');
        const currentTabName = currentActiveTab ? currentActiveTab.dataset.tab : 'agents';

        if (window.uiManager && typeof window.uiManager.switchToTab === 'function') {
            window.uiManager.switchToTab('settings');
            await new Promise(resolve => setTimeout(resolve, 100));

            try {
                const config = await electronAPI.getAgentConfig(agentId);
                if (config && !config.error) {
                    await populateAgentSettingsForm(agentId, config);
                    console.log('[SettingsManager] Agent settings reloaded (full tab switch)');
                }
            } catch (error) {
                console.error('[SettingsManager] Error during full tab switch:', error);
            }

            await new Promise(resolve => setTimeout(resolve, 50));
            window.uiManager.switchToTab(currentTabName);
            console.log('[SettingsManager] Switched back to:', currentTabName);

            return { success: true, fullSwitch: true };
        } else {
            console.warn('[SettingsManager] uiManager.switchToTab not available');
            sessionStorage.setItem('pendingAgentReload', agentId);
            return { success: true, deferred: true };
        }
    }

    /**
 * Opens the model selection modal and populates it with cached models.
 */
    async function handleOpenModelSelect(targetInputElement) {
        try {
            // 并行获取模型列表、热门模型和收藏模型
            let [models, hotModelIds, favoriteModelIds] = await Promise.all([
                electronAPI.getCachedModels(),
                electronAPI.getHotModels ? electronAPI.getHotModels() : Promise.resolve([]),
                electronAPI.getFavoriteModels ? electronAPI.getFavoriteModels() : Promise.resolve([])
            ]);

            // 如果缓存为空，尝试触发一次刷新并等待
            if (!models || models.length === 0) {
                console.log('[SettingsManager] Cached models empty, requesting refresh...');
                if (electronAPI.refreshModels) {
                    electronAPI.refreshModels();
                    // 等待一小会儿让主进程获取模型
                    await new Promise(resolve => setTimeout(resolve, 1500));
                    models = await electronAPI.getCachedModels();
                }
            }
            currentModelSelectTarget = targetInputElement || null;
            currentModelSelectCallback = (modelId) => {
                const activeTarget = currentModelSelectTarget;
                if (activeTarget?.isConnected) {
                    activeTarget.value = modelId;
                    activeTarget.dispatchEvent(new Event('input', { bubbles: true }));
                    activeTarget.dispatchEvent(new Event('change', { bubbles: true }));
                }
                uiHelper.closeModal('modelSelectModal');
                updateSectionSummary('model');
            };
            uiHelper.openModal('modelSelectModal');
            // 确保在模态框打开后（DOM 元素已从模板实例化）再填充列表
            setTimeout(() => {
                populateModelList(models, currentModelSelectCallback, hotModelIds || [], favoriteModelIds || []);
            }, 0);
        } catch (error) {
            console.error('Failed to get cached models:', error);
            uiHelper.showToastNotification('获取模型列表失败', 'error');
        }
    }
    /**
 * Populates the model list in the modal.
 * @param {Array} models - An array of model objects.
 * @param {Function} onModelSelect - Callback when a model is selected.
 * @param {Array<string>} hotModelIds - Array of hot model IDs (top N most used).
 * @param {Array<string>} favoriteModelIds - Array of favorited model IDs.
 */
    function populateModelList(models, onModelSelect, hotModelIds = [], favoriteModelIds = []) {
        // 重新获取元素引用，因为它们可能是动态从模板生成的
        modelList = document.getElementById('modelList');
        if (!modelList) {
            console.warn('[SettingsManager] modelList element not found during populateModelList');
            return;
        }
        modelList.innerHTML = ''; // Clear existing list

        const isSingleModelObject = models
            && typeof models === 'object'
            && !Array.isArray(models)
            && typeof models.id === 'string';

        const normalizedModels = Array.isArray(models)
            ? models
            : Array.isArray(models?.data)
                ? models.data
                : Array.isArray(models?.models)
                    ? models.models
                    : isSingleModelObject
                        ? [models]
                        : [];
        const normalizedHotModelIds = Array.isArray(hotModelIds) ? hotModelIds : [];
        const normalizedFavoriteModelIds = Array.isArray(favoriteModelIds) ? favoriteModelIds : [];

        if (!Array.isArray(models) && !isSingleModelObject && !Array.isArray(models?.data) && !Array.isArray(models?.models)) {
            console.warn('[SettingsManager] populateModelList received unsupported models payload:', models);
        }

        if (normalizedModels.length === 0) {
            modelList.innerHTML = '<li>没有可用的模型。请检查您的 VCP 服务器 URL 或刷新列表。</li>';
            return;
        }

        const favSet = new Set(normalizedFavoriteModelIds);

        // 创建模型列表项的辅助函数
        function createModelLi(model, isHot, isFavoriteSection) {
            const li = document.createElement('li');
            li.dataset.modelId = model.id;

            // 热门标记
            if (isHot) {
                li.classList.add('hot-model');
                const badge = document.createElement('span');
                badge.className = 'hot-model-badge';
                badge.textContent = '🔥';
                li.appendChild(badge);
            }

            const nameSpan = document.createElement('span');
            nameSpan.className = 'model-name-text';
            nameSpan.textContent = model.id;
            li.appendChild(nameSpan);

            // 收藏星星
            const starSpan = document.createElement('span');
            starSpan.className = 'model-favorite-star';
            const isFavorited = favSet.has(model.id);
            if (isFavorited) {
                starSpan.classList.add('favorited');
                starSpan.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>';
            } else {
                starSpan.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"></polygon></svg>';
            }
            starSpan.title = isFavorited ? "取消收藏" : "收藏模型";

            // 星星点击事件：切换收藏状态
            starSpan.addEventListener('click', async (e) => {
                e.stopPropagation(); // 阻止触发模型选择
                if (electronAPI.toggleFavoriteModel) {
                    const result = await electronAPI.toggleFavoriteModel(model.id);
                    if (result && result.favorited !== undefined) {
                        // 刷新列表时沿用本次打开选择器的目标，避免从“话题总结模型”
                        // 打开后因收藏操作而错误切换到 Agent 模型输入框。
                        handleOpenModelSelect(currentModelSelectTarget);
                    }
                }
            });
            li.appendChild(starSpan);

            li.addEventListener('click', () => {
                if (typeof onModelSelect === 'function') {
                    onModelSelect(model.id);
                }
            });
            return li;
        }

        // 🔥 热门模型分区
        if (normalizedHotModelIds.length > 0) {
            // 按热门列表顺序筛选出存在于当前模型列表中的热门模型
            const hotModels = normalizedHotModelIds
                .map(id => normalizedModels.find(m => m.id === id))
                .filter(Boolean);

            if (hotModels.length > 0) {
                const hotTitle = document.createElement('li');
                hotTitle.className = 'model-section-title';
                hotTitle.textContent = '🔥 热门模型';
                modelList.appendChild(hotTitle);

                hotModels.forEach(model => {
                    modelList.appendChild(createModelLi(model, true, false));
                });
            }
        }

        // ⭐ 收藏模型分区
        if (normalizedFavoriteModelIds.length > 0) {
            const favoriteModels = normalizedFavoriteModelIds
                .map(id => normalizedModels.find(m => m.id === id))
                .filter(Boolean);

            if (favoriteModels.length > 0) {
                const favTitle = document.createElement('li');
                favTitle.className = 'model-section-title';
                favTitle.textContent = '⭐ 收藏模型';
                modelList.appendChild(favTitle);

                favoriteModels.forEach(model => {
                    modelList.appendChild(createModelLi(model, false, true));
                });
            }
        }

        // 📋 全部模型分区
        if (normalizedModels.length > 0) {
            const allTitle = document.createElement('li');
            allTitle.className = 'model-section-title';
            allTitle.textContent = '📋 全部模型';
            modelList.appendChild(allTitle);

            normalizedModels.forEach(model => {
                modelList.appendChild(createModelLi(model, false, false));
            });
        }
    }

    /**
     * Filters the legacy model list case-insensitively. Whitespace-separated
     * terms use AND semantics, matching the shared typed model picker.
     */
    function filterModels() {
        const terms = modelSearchInput.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const hasFilter = terms.length > 0;
        const items = modelList.getElementsByTagName('li');

        for (let i = 0; i < items.length; i++) {
            const item = items[i];
            // 搜索时隐藏分区标题以得到扁平化结果；无搜索时恢复分区标题。
            if (item.classList.contains('model-section-title')) {
                item.style.display = hasFilter ? 'none' : '';
                continue;
            }
            const searchableText = (item.textContent || item.innerText || '').toLowerCase();
            item.style.display = !hasFilter || terms.every(term => searchableText.includes(term))
                ? ''
                : 'none';
        }
    }

    /**
     * Handles the refresh models button click.
     */
    async function handleRefreshModels() {
        if (!electronAPI.refreshModels) {
            uiHelper.showToastNotification('当前环境不支持刷新模型列表', 'error');
            return;
        }

        uiHelper.showToastNotification('正在刷新模型列表...', 'info');

        try {
            const result = await electronAPI.refreshModels();
            const models = Array.isArray(result?.models) ? result.models : await electronAPI.getCachedModels();

            let hotModelIds = [];
            let favoriteModelIds = [];
            try {
                if (electronAPI.getHotModels) {
                    hotModelIds = await electronAPI.getHotModels();
                }
                if (electronAPI.getFavoriteModels) {
                    favoriteModelIds = await electronAPI.getFavoriteModels();
                }
            } catch (e) {
                console.warn('[SettingsManager] Failed to refresh model metadata:', e);
            }

            populateModelList(models, currentModelSelectCallback, hotModelIds, favoriteModelIds);

            if (Array.isArray(models) && models.length > 0) {
                uiHelper.showToastNotification(`模型列表已刷新，共 ${models.length} 个模型`, 'success');
            } else {
                uiHelper.showToastNotification('模型列表刷新完成，但服务器未返回可用模型', 'warning');
            }
        } catch (error) {
            console.error('[SettingsManager] Failed to refresh models:', error);
            uiHelper.showToastNotification(`刷新模型列表失败: ${error.message || error}`, 'error');
        }
    }

    /**
     * Creates the strip regex UI section
     */
    // --- Regex Settings V2 ---

function resolveRegexSlots() {
        const section = getSectionContainer('regex');
        if (!section) {
            console.warn('[SettingsManager] regex section slot not found; the schema surface must render it');
            stripRegexListContainer = null;
            return;
        }
        stripRegexListContainer = section.querySelector('#stripRegexListContainer');
    }

    function renderRegexList() {
        if (!stripRegexListContainer) return;
        stripRegexListContainer.innerHTML = '';
        if (currentAgentRegexes.length === 0) {
            const emptyNotice = document.createElement('div');
            emptyNotice.className = 'strip-regex-empty';
            emptyNotice.textContent = '暂无正则规则';
            stripRegexListContainer.appendChild(emptyNotice);
        } else {
            currentAgentRegexes.forEach(rule => {
                const row = createRegexRow(rule);
                stripRegexListContainer.appendChild(row);
            });
        }
        updateSectionSummary('regex');
        scheduleStickyButtonsRefresh();
    }

    function createRegexRow(rule) {
        const row = document.createElement('div');
        row.className = 'strip-regex-row';
        row.dataset.ruleId = rule.id;

        const title = document.createElement('span');
        title.className = 'strip-regex-title';
        title.textContent = rule.title || '(无标题)';
        title.title = rule.findPattern || '无查找内容';

        const buttonsContainer = document.createElement('div');
        buttonsContainer.className = 'strip-regex-row-actions';

        const editBtn = document.createElement('button');
        editBtn.type = 'button';
        editBtn.className = 'btn-edit-regex';
        editBtn.title = '编辑规则';
        editBtn.setAttribute('aria-label', `编辑规则: ${rule.title || '未命名'}`);
        editBtn.innerHTML = window.VCPIcons?.markup('pencil', { size: 15 }) || '<span class="vcp-ui-icon" aria-hidden="true">pencil</span>';
        editBtn.addEventListener('click', () => openRegexModal(rule));

        const deleteBtn = document.createElement('button');
        deleteBtn.type = 'button';
        deleteBtn.className = 'btn-delete-regex';
        deleteBtn.title = '删除规则';
        deleteBtn.setAttribute('aria-label', `删除规则: ${rule.title || '未命名'}`);
        deleteBtn.innerHTML = window.VCPIcons?.markup('trash-2', { size: 15 }) || '<span class="vcp-ui-icon" aria-hidden="true">trash-2</span>';
        deleteBtn.addEventListener('click', async () => {
            if (await uiHelper.showConfirmDialog(`确定要删除规则 "${rule.title}" 吗？`, '删除确认', '删除', '取消', true)) {
                currentAgentRegexes = currentAgentRegexes.filter(r => r.id !== rule.id);
                renderRegexList();
                markAgentSettingsDirty();
            }
        });

        buttonsContainer.appendChild(editBtn);
        buttonsContainer.appendChild(deleteBtn);
        row.appendChild(title);
        row.appendChild(buttonsContainer);
        return row;
    }

    function openRegexModal(ruleData = null) {
        uiHelper.openModal('regexRuleModal');

        // Ensure elements are captured if they weren't already
        if (!regexRuleForm) {
            regexRuleModal = document.getElementById('regexRuleModal');
            regexRuleForm = document.getElementById('regexRuleForm');
            editingRegexRuleId = document.getElementById('editingRegexRuleId');
            regexRuleTitle = document.getElementById('regexRuleTitle');
            regexRuleFind = document.getElementById('regexRuleFind');
            regexRuleReplace = document.getElementById('regexRuleReplace');
            regexRuleMinDepth = document.getElementById('regexRuleMinDepth');
            regexRuleMaxDepth = document.getElementById('regexRuleMaxDepth');
            cancelRegexRuleBtn = document.getElementById('cancelRegexRule');
            closeRegexRuleModalBtn = document.getElementById('closeRegexRuleModal');
        }

        if (!regexRuleForm) return;

        regexRuleForm.reset();
        if (ruleData) {
            // Edit mode
            editingRegexRuleId.value = ruleData.id;
            regexRuleTitle.value = ruleData.title || '';
            regexRuleFind.value = ruleData.findPattern || '';
            regexRuleReplace.value = ruleData.replaceWith || '';

            (ruleData.applyToRoles || []).forEach(role => {
                const checkbox = regexRuleForm.querySelector(`input[name="applyToRoles"][value="${role}"]`);
                if (checkbox) checkbox.checked = true;
            });

            // 设置应用范围
            if (ruleData.applyToFrontend !== undefined) {
                document.getElementById('applyToFrontend').checked = ruleData.applyToFrontend;
            } else if (ruleData.applyToScopes) {
                // 兼容旧数据结构
                document.getElementById('applyToFrontend').checked = ruleData.applyToScopes.includes('frontend');
            } else {
                document.getElementById('applyToFrontend').checked = true;
            }

            if (ruleData.applyToContext !== undefined) {
                document.getElementById('applyToContext').checked = ruleData.applyToContext;
            } else if (ruleData.applyToScopes) {
                // 兼容旧数据结构
                document.getElementById('applyToContext').checked = ruleData.applyToScopes.includes('context');
            } else {
                document.getElementById('applyToContext').checked = true;
            }

            regexRuleMinDepth.value = ruleData.minDepth !== undefined ? ruleData.minDepth : 0;
            regexRuleMaxDepth.value = ruleData.maxDepth !== undefined ? ruleData.maxDepth : -1;
        } else {
            // New rule mode
            editingRegexRuleId.value = '';
            regexRuleMinDepth.value = 0;
            regexRuleMaxDepth.value = -1;
        }
    }

    function closeRegexModal() {
        uiHelper.closeModal('regexRuleModal');
    }

    function handleRegexFormSubmit(event) {
        event.preventDefault();

        const id = editingRegexRuleId.value || `rule_${Date.now()}`;
        const title = regexRuleTitle.value.trim();
        const findPattern = regexRuleFind.value.trim();

        if (!title || !findPattern) {
            uiHelper.showToastNotification('规则标题和查找内容不能为空！', 'error');
            return;
        }

        const newRule = {
            id,
            title,
            findPattern,
            replaceWith: regexRuleReplace.value,
            applyToRoles: Array.from(regexRuleForm.querySelectorAll('input[name="applyToRoles"]:checked')).map(cb => cb.value),
            applyToFrontend: document.getElementById('applyToFrontend').checked,
            applyToContext: document.getElementById('applyToContext').checked,
            minDepth: parseInt(regexRuleMinDepth.value, 10),
            maxDepth: parseInt(regexRuleMaxDepth.value, 10)
        };

        const existingIndex = currentAgentRegexes.findIndex(r => r.id === id);
        if (existingIndex > -1) {
            currentAgentRegexes[existingIndex] = newRule;
        } else {
            currentAgentRegexes.push(newRule);
        }

        renderRegexList();
        markAgentSettingsDirty();
        closeRegexModal();
    }

    /**
     * 处理导入正则规则（暂时未实现）
     */
    async function handleImportRegex() {
        const agentId = editingAgentIdInput.value;
        const populateToken = agentSettingsPopulateToken;
        if (!agentId) {
            uiHelper.showToastNotification('请先选择一个Agent。', 'warning');
            return;
        }

        try {
            const result = await electronAPI.importRegexRules(agentId);
            if (editingAgentIdInput?.value !== agentId ||
                agentSettingsPopulateToken !== populateToken) return;

            if (result.success) {
                const existingKeys = new Set(currentAgentRegexes.map(rule => rule.id || rule.title));
                for (const rule of result.rules || []) {
                    const key = rule.id || rule.title;
                    if (existingKeys.has(key)) continue;
                    currentAgentRegexes.push(structuredClone(rule));
                    existingKeys.add(key);
                }
                renderRegexList();
                agentSettingsForm?.dispatchEvent(new CustomEvent('input', { bubbles: true }));
                uiHelper.showToastNotification('正则规则已导入草稿，请点击保存 Agent 设置以生效。', 'info');
            } else if (!result.canceled) {
                // Don't show an error if the user just canceled the dialog
                uiHelper.showToastNotification(`导入失败: ${result.error}`, 'error');
            }
        } catch (error) {
            console.error('导入正则规则时发生意外错误:', error);
            uiHelper.showToastNotification(`导入失败: ${error.message}`, 'error');
        }
    }

    /**
     * 设置Agent设置的粘性按钮效果
     */
    /**
     * 设置设置页面的粘性按钮效果（通用逻辑，支持 Agent 和群组）
     */
    function setupAgentSettingsStickyButtons() {
        const settingsTab = document.getElementById('tabContentSettings');
        if (!settingsTab) return;

        let isCurrentlyAtBottom = false;

        const updateButtonsState = () => {
            const allFormActions = settingsTab.querySelectorAll('.form-actions');
            if (allFormActions.length === 0) return;

            // 检测是否到达底部（引入滞后性/Hysteresis逻辑以消除抖动）
            const distanceToBottom = settingsTab.scrollHeight - settingsTab.scrollTop - settingsTab.clientHeight;

            // 判定逻辑：
            // 1. 如果当前未显示（isCurrentlyAtBottom = false），则在距离底部 < 10px 时触发显示
            // 2. 如果当前已显示（isCurrentlyAtBottom = true），则只有在向上滚动超过 60px 时才隐藏
            //    (60px 略大于增加的按钮区域高度，防止高度变化导致的判定循环)
            const threshold = isCurrentlyAtBottom ? 60 : 10;
            const isAtBottom = distanceToBottom <= threshold;

            if (isAtBottom !== isCurrentlyAtBottom) {
                isCurrentlyAtBottom = isAtBottom;
                allFormActions.forEach(formActions => {
                    if (isAtBottom) {
                        formActions.classList.add('scrolled-to-bottom');
                    } else {
                        formActions.classList.remove('scrolled-to-bottom');
                    }
                });
            }
        };



        // 监听滚动事件
        settingsTab.addEventListener('scroll', updateButtonsState);

        // 暴露刷新方法给外部调用
        scheduleStickyButtonsRefresh = () => {
            window.requestAnimationFrame(updateButtonsState);
        };

        // 初始检查
        setTimeout(updateButtonsState, 100);

        // 定期检查（处理动态内容加载导致的滚动条变化）
        setInterval(updateButtonsState, 1000);

        console.log('[SettingsManager] Settings sticky buttons initialized with generic scroll detection.');
    }



    /**
     * 获取当前所有折叠区域的状态
     */
    function getCurrentCollapseStates() {
        return {
            identityCollapsed: getSectionContainer('identity')?.classList.contains('collapsed') ?? true,
            promptCollapsed: getSectionContainer('prompt')?.classList.contains('collapsed') ?? true,
            modelCollapsed: getSectionContainer('model')?.classList.contains('collapsed') ?? true,
            paramsCollapsed: getSectionContainer('params')?.classList.contains('collapsed') ?? true,
            ttsCollapsed: getSectionContainer('tts')?.classList.contains('collapsed') ?? true,
            regexCollapsed: getSectionContainer('regex')?.classList.contains('collapsed') ?? true,
            styleCollapsed: document.querySelector('.agent-style-collapsible-container')?.classList.contains('collapsed') ?? true
        };
    }

    function getSectionContainer(key) {
        return agentSettingsForm?.querySelector(`.agent-settings-section[data-section-key="${key}"]`) || null;
    }

    function createSectionController(key, buildSummary) {
        const container = getSectionContainer(key);
        if (!container) {
            return null;
        }

        const header = container.querySelector('.agent-settings-section-header');
        const summary = container.querySelector('.agent-settings-section-summary');
        const toggleBtn = container.querySelector('.agent-settings-toggle-btn, .agent-settings-section-toggle');
        if (!header || !summary || !toggleBtn) {
            console.warn(`[SettingsManager] Missing collapsible controls for section "${key}"`);
            return null;
        }

        const controller = {
            key,
            container,
            header,
            summary,
            toggleBtn,
            buildSummary,
            setCollapsed(collapsed) {
                const isCollapsed = !!collapsed;
                this.container.classList.toggle('collapsed', isCollapsed);
                const isExpanded = !isCollapsed;
                this.header?.setAttribute('aria-expanded', String(isExpanded));
                this.toggleBtn?.setAttribute('aria-expanded', String(isExpanded));
            }
        };

        sectionControllers.set(key, controller);
        return controller;
    }

    // Keep the Agent configuration's uiCollapseStates as the canonical durable
    // state.  UI presentation owners only request this command; they neither
    // write the config directly nor retain a duplicate collapsed-state store.
    function toggleAgentSettingsSection(key) {
        const controller = sectionControllers.get(key);
        if (!controller) return false;

        controller.setCollapsed(!controller.container.classList.contains('collapsed'));
        void updateSectionSummary(key);
        void persistCollapseStatesForCurrentSelection();
        scheduleStickyButtonsRefresh();
        return true;
    }

    function buildIdentitySummary() {
        const name = agentNameInput?.value?.trim() || '未命名 Agent';
        const avatarSrc = agentAvatarPreview?.getAttribute('src') || 'assets/default_avatar.png';
        return {
            kind: 'identity',
            text: name,
            avatarSrc: avatarSrc || 'assets/default_avatar.png'
        };
    }

    async function buildPromptSummary() {
        const mode = promptManager?.getMode?.() || 'original';
        const modeLabel = promptManager?.getModeName?.(mode) || promptModeFallbackLabels[mode] || mode;
        let promptContent = '';

        try {
            promptContent = promptManager?.getCurrentSystemPrompt
                ? await promptManager.getCurrentSystemPrompt()
                : '';
        } catch (error) {
            console.warn('[SettingsManager] Failed to build prompt summary from PromptManager:', error);
        }

        if (!promptContent) {
            const promptTextarea = document.querySelector('#systemPromptContainer textarea');
            promptContent = promptTextarea?.value?.trim() || '';
        }

        return buildPromptSummaryText(`模式: ${modeLabel}`, promptContent);
    }

    function buildPromptSummaryText(modeLine, promptContent) {
        const normalizedPrompt = (promptContent || '')
            .replace(/\s+/g, ' ')
            .trim();

        if (!normalizedPrompt) {
            return `${modeLine}\n暂无提示词内容`;
        }

        const preview = normalizedPrompt.length > 96
            ? `${normalizedPrompt.slice(0, 96)}...`
            : normalizedPrompt;

        return `${modeLine}\n${preview}`;
    }

    function buildModelSummary() {
        const resolvedModelInput = getAgentControl('agentModel') || agentModelInput;
        return resolvedModelInput?.value?.trim() || '未选择模型';
    }

    function buildParamsSummary() {
        const temperature = agentTemperatureInput?.value || '未设置';
        const contextLimit = agentContextTokenLimitInput?.value || '未设置';
        const maxOutput = agentMaxOutputTokensInput?.value || '未设置';
        const topP = agentTopPInput?.value || '未设置';
        const topK = agentTopKInput?.value || '未设置';
        const isStream = getAgentControl('agentStreamOutputTrue')?.checked;

        const formatTokens = val => {
            const num = parseInt(val, 10);
            if (!Number.isFinite(num)) return val;
            if (num >= 1000000) return `${(num / 1000000).toFixed(num % 1000000 === 0 ? 0 : 1)}M`;
            if (num >= 1000) return `${(num / 1000).toFixed(num % 1000 === 0 ? 0 : 1)}k`;
            return String(num);
        };

        const pills = [
            { label: `Temp: ${temperature}`, active: temperature !== '未设置' },
            { label: `上下文: ${formatTokens(contextLimit)}` },
            { label: `输出: ${formatTokens(maxOutput)}` },
            { label: isStream ? '流式' : '非流式', active: isStream }
        ];

        return {
            kind: 'pills',
            pills,
            text: `Temperature: ${temperature} 上下文: ${contextLimit} 输出: ${isStream ? '流式' : '非流式'}`
        };
    }

    function buildTtsSummary() {
        const primaryVoice = agentTtsVoicePrimarySelect?.selectedOptions?.[0]?.textContent?.trim()
            || agentTtsVoicePrimarySelect?.value
            || '不使用语音';
        const speed = agentTtsSpeedSlider?.value || '1.0';
        const directorCount = currentAgentTtsDirectorPrompts.length;

        const pills = [
            { label: `音色: ${primaryVoice}`, active: primaryVoice !== '不使用语音' },
            { label: `语速: ${speed}x` },
            { label: directorCount ? `导演词: ${directorCount}条` : '无导演词', active: directorCount > 0 }
        ];

        return {
            kind: 'pills',
            pills,
            text: `主语言: ${primaryVoice} 语速: ${speed}`
        };
    }

    function buildRegexSummary() {
        const count = Array.isArray(currentAgentRegexes) ? currentAgentRegexes.length : 0;
        return count > 0 ? `${count} 条规则` : '暂无规则';
    }

    function setupAgentSettingsSections() {
        refreshAgentControls();
        sectionControllers.clear();

        createSectionController('identity', buildIdentitySummary);
        ensurePortraitSettings();
        createSectionController('prompt', buildPromptSummary);
        createSectionController('model', buildModelSummary);
        createSectionController('params', buildParamsSummary);
        createSectionController('tts', buildTtsSummary);
        createSectionController('regex', buildRegexSummary);

        if (!agentSettingsForm?.dataset.sectionSummaryBindings) {
            const bindSummaryRefresh = (element, events = ['input']) => {
                if (!element || element.dataset.summaryRefreshBound) return;
                events.forEach(eventName => {
                    element.addEventListener(eventName, () => updateAllSectionSummaries());
                });
                element.dataset.summaryRefreshBound = 'true';
            };

            [
                agentNameInput,
                agentTemperatureInput,
                agentContextTokenLimitInput,
                getAgentControl('agentContextMessageWindowSize'),
                agentMaxOutputTokensInput,
                agentTopPInput,
                agentTopKInput,
                agentTtsRegexPrimaryInput,
                agentTtsRegexSecondaryInput,
                agentTtsSpeedSlider,
                agentModelInput || getAgentControl('agentModel'),
                getAgentControl('agentStreamOutputTrue'),
                getAgentControl('agentStreamOutputFalse'),
                agentTtsVoicePrimarySelect,
                agentTtsVoiceSecondarySelect
            ].filter(Boolean).forEach(element => bindSummaryRefresh(element, ['input', 'change']));

            const systemPromptContainer = getAgentControl('systemPromptContainer');
            if (systemPromptContainer && !systemPromptContainer.dataset.summaryRefreshBound) {
                const schedulePromptRefresh = () => {
                    window.setTimeout(() => updateSectionSummary('prompt'), 0);
                    scheduleStickyButtonsRefresh();
                };
                ['input', 'change', 'click'].forEach(eventName => {
                    systemPromptContainer.addEventListener(eventName, schedulePromptRefresh);
                });
                const promptObserver = new MutationObserver(() => schedulePromptRefresh());
                promptObserver.observe(systemPromptContainer, {
                    childList: true,
                    subtree: true,
                    characterData: true
                });
                systemPromptContainer.dataset.summaryRefreshBound = 'true';
            }

            if (agentAvatarPreview && !agentAvatarPreview.dataset.summaryObserverBound) {
                const avatarObserver = new MutationObserver(() => updateSectionSummary('identity'));
                avatarObserver.observe(agentAvatarPreview, { attributes: true, attributeFilter: ['src'] });
                agentAvatarPreview.dataset.summaryObserverBound = 'true';
            }

            agentSettingsForm.dataset.sectionSummaryBindings = 'true';
        }

        updateAllSectionSummaries();
    }

    async function updateSectionSummary(key) {
        const controller = sectionControllers.get(key);
        if (!controller) return;

        const summaryValue = await Promise.resolve(controller.buildSummary());

        if (summaryValue && typeof summaryValue === 'object') {
            if (summaryValue.kind === 'identity') {
                controller.summary.classList.add('summary-with-avatar');
                controller.summary.classList.remove('summary-pills-row');
                controller.summary.innerHTML = '';

                const avatar = document.createElement('img');
                avatar.className = 'agent-settings-summary-avatar';
                avatar.src = summaryValue.avatarSrc || 'assets/default_avatar.png';
                avatar.alt = '';
                avatar.width = 30;
                avatar.height = 30;

                const label = document.createElement('span');
                label.className = 'agent-settings-summary-label';
                label.textContent = summaryValue.text || '未命名 Agent';

                controller.summary.appendChild(avatar);
                controller.summary.appendChild(label);
                return;
            }

            if (summaryValue.kind === 'pills') {
                controller.summary.classList.remove('summary-with-avatar');
                controller.summary.classList.add('summary-pills-row');
                controller.summary.innerHTML = '';

                summaryValue.pills.forEach(item => {
                    const pill = document.createElement('span');
                    pill.className = `vcp-uiux-pill pill${item.active ? ' active' : ''}`;
                    pill.textContent = item.label;
                    controller.summary.appendChild(pill);
                });
                return;
            }
        }

        controller.summary.classList.remove('summary-with-avatar', 'summary-pills-row');
        controller.summary.textContent = typeof summaryValue === 'string' ? summaryValue : '';
    }

    function updateAllSectionSummaries() {
        sectionControllers.forEach((_, key) => {
            updateSectionSummary(key);
        });
    }

    function getCollapseStatesFromConfig(agentConfig) {
        return agentConfig?.uiCollapseStates || {};
    }

    function syncCollapseStatesToCurrentSelection(collapseStates = getCurrentCollapseStates()) {
        const currentSelectedItem = refs.currentSelectedItemRef?.get?.();
        if (!currentSelectedItem || currentSelectedItem.type !== 'agent') {
            return;
        }

        const nextSelectedItem = currentSelectedItem.config
            ? { ...currentSelectedItem, config: { ...currentSelectedItem.config, uiCollapseStates: { ...collapseStates } } }
            : { ...currentSelectedItem, uiCollapseStates: { ...collapseStates } };
        refs.currentSelectedItemRef.set(nextSelectedItem);
    }

    async function persistCollapseStatesForCurrentSelection() {
        // 兼容展示层命令名称；折叠状态随保存按钮提交，不单独写配置。
        return { skipped: true, reason: 'manual-save-only' };
    }

    /**
     * 恢复折叠区域的状态
     */
    function restoreCollapseStates(agentConfig) {
        const agentId = editingAgentIdInput?.value || agentConfig?.id || '';
        const isFirstSettingsLoadThisSession = agentId && !initializedCollapseStateAgents.has(agentId);
        const states = {
            identityCollapsed: true,
            promptCollapsed: true,
            modelCollapsed: true,
            paramsCollapsed: true,
            ttsCollapsed: true,
            regexCollapsed: true,
            styleCollapsed: true,
            ...(isFirstSettingsLoadThisSession ? {} : getCollapseStatesFromConfig(agentConfig))
        };

        if (agentId) {
            initializedCollapseStateAgents.add(agentId);
        }

        [
            ['identity', states.identityCollapsed],
            ['prompt', states.promptCollapsed],
            ['model', states.modelCollapsed],
            ['params', states.paramsCollapsed],
            ['tts', states.ttsCollapsed],
            ['regex', states.regexCollapsed]
        ].forEach(([key, collapsed]) => {
            const controller = sectionControllers.get(key);
            if (controller) {
                controller.setCollapsed(collapsed);
            }
        });

        const styleContainer = document.querySelector('.agent-style-collapsible-container');
        if (styleContainer) {
            styleContainer.classList.toggle('collapsed', !!states.styleCollapsed);
        }

        syncCollapseStatesToCurrentSelection(states);
        lastPersistedCollapseStateSignature = `${editingAgentIdInput?.value || agentConfig?.id || ''}:${JSON.stringify(states)}`;
        updateAllSectionSummaries();

        console.log('[SettingsManager] Collapse states restored:', states);
    }

    /**
     * 处理重置头像颜色按钮点击
     */
    function handleResetAvatarColors() {
        const agentAvatarPreview = getAgentControl('agentAvatarPreview');

        if (!agentAvatarPreview || !agentAvatarPreview.src || agentAvatarPreview.src === '#' || /default_avatar(?:_\d)?\.png/.test(agentAvatarPreview.src)) {
            uiHelper.showToastNotification('请先上传头像后再重置颜色', 'warning');
            return;
        }

        // 从当前头像中提取颜色，使用与全局设置相同的方法
        if (window.getDominantAvatarColor) {
            window.getDominantAvatarColor(agentAvatarPreview.src).then((avgColor) => {
                if (avgColor && agentAvatarBorderColorInput && agentNameTextColorInput) {
                    // 将rgb格式转换为hex格式
                    const rgbMatch = avgColor.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
                    if (rgbMatch) {
                        const r = parseInt(rgbMatch[1]);
                        const g = parseInt(rgbMatch[2]);
                        const b = parseInt(rgbMatch[3]);
                        const hexColor = '#' + [r, g, b].map(x => {
                            const hex = x.toString(16);
                            return hex.length === 1 ? '0' + hex : hex;
                        }).join('');

                        // 填充到两个颜色输入框
                        agentAvatarBorderColorInput.value = hexColor;
                        agentAvatarBorderColorTextInput.value = hexColor;
                        agentNameTextColorInput.value = hexColor;
                        agentNameTextColorTextInput.value = hexColor;

                        // 更新头像预览的边框颜色
                        agentAvatarPreview.style.borderColor = hexColor;

                        uiHelper.showToastNotification('已重置为头像默认颜色', 'success');
                        console.log('[SettingsManager] Colors reset to avatar default:', hexColor);
                    }
                } else {
                    uiHelper.showToastNotification('无法从头像提取颜色', 'error');
                }
            }).catch(err => {
                console.error('[SettingsManager] Error extracting color:', err);
                uiHelper.showToastNotification('提取颜色时出错', 'error');
            });
        } else {
            console.warn('[SettingsManager] getDominantAvatarColor not available, using fallback');
            // 降级使用原来的方法
            uiHelper.getAverageColorFromAvatar(agentAvatarPreview.src, (avgColor) => {
                if (avgColor && agentAvatarBorderColorInput && agentNameTextColorInput) {
                    const rgbMatch = avgColor.match(/rgb\((\d+),\s*(\d+),\s*(\d+)\)/);
                    if (rgbMatch) {
                        const r = parseInt(rgbMatch[1]);
                        const g = parseInt(rgbMatch[2]);
                        const b = parseInt(rgbMatch[3]);
                        const hexColor = '#' + [r, g, b].map(x => {
                            const hex = x.toString(16);
                            return hex.length === 1 ? '0' + hex : hex;
                        }).join('');

                        agentAvatarBorderColorInput.value = hexColor;
                        agentAvatarBorderColorTextInput.value = hexColor;
                        agentNameTextColorInput.value = hexColor;
                        agentNameTextColorTextInput.value = hexColor;
                        agentAvatarPreview.style.borderColor = hexColor;

                        uiHelper.showToastNotification('已重置为头像默认颜色', 'success');
                        console.log('[SettingsManager] Colors reset to avatar default (fallback):', hexColor);
                    }
                } else {
                    uiHelper.showToastNotification('无法从头像提取颜色', 'error');
                }
            });
        }
    }
    /**
     * 应用名片CSS到设置页面的Agent身份容器
     */
    function applyCardCssToIdentityContainer(cardCss) {
        const agentHost = window.VCPSettingsSidebar?.getView?.('agent') || document.getElementById('agentSettingsContainer');
        const identityContainer = agentHost?.querySelector?.('.agent-identity-container') || document.querySelector('#agentSettingsContainer .agent-identity-container');
        if (!identityContainer) return;

        if (cardCss && cardCss.trim()) {
            console.log('[SettingsManager] Applying card CSS to identity container:', cardCss);
            // 解析并应用CSS
            const styleDeclarations = cardCss.split(';').filter(s => s.trim());
            styleDeclarations.forEach(declaration => {
                const [property, value] = declaration.split(':').map(s => s.trim());
                if (property && value) {
                    identityContainer.style.setProperty(property, value);
                }
            });
        } else {
            // 清除之前的自定义样式
            identityContainer.removeAttribute('style');
        }
    }

})();

window.settingsManager = settingsManager;
