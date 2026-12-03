// modules/topicMarkerModal.js

(() => {
    const DEFAULT_PRESETS = Object.freeze([
        Object.freeze({ id: 'knowledge', color: '#8b5cf6', label: '知识路标' }),
        Object.freeze({ id: 'project', color: '#3b82f6', label: '工程项目' }),
        Object.freeze({ id: 'archived', color: '#10b981', label: '定案归档' }),
        Object.freeze({ id: 'pending', color: '#f59e0b', label: '待续未完' }),
        Object.freeze({ id: 'pinned', color: '#ef4444', label: '重点置顶' }),
    ]);

    const DEFAULT_SETTINGS = Object.freeze({
        presets: DEFAULT_PRESETS.map(preset => ({ ...preset })),
        showHoverTooltip: true,
        confirmColoredDelete: true,
    });

    const MAX_PRESETS = 24;
    const MAX_LABEL_LENGTH = 40;
    const MAX_NOTE_LENGTH = 1000;

    let activeSession = null;
    let modalGeneration = 0;

    function normalizeHexColor(value) {
        if (typeof value !== 'string') return null;
        const trimmed = value.trim().toLowerCase();
        if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
        if (/^#[0-9a-f]{3}$/.test(trimmed)) {
            const [, r, g, b] = trimmed;
            return `#${r}${r}${g}${g}${b}${b}`;
        }
        return null;
    }

    function normalizeLabel(value) {
        if (typeof value !== 'string') return '';
        return value.replace(/\s+/g, ' ').trim().slice(0, MAX_LABEL_LENGTH);
    }

    function normalizeNote(value) {
        if (typeof value !== 'string') return '';
        return value.replace(/\r\n?/g, '\n').trim().slice(0, MAX_NOTE_LENGTH);
    }

    function normalizeMarker(raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const color = normalizeHexColor(raw.color);
        const label = normalizeLabel(raw.label);
        const note = normalizeNote(raw.note);
        const deleteProtected = raw.deleteProtected === true;
        if (!color && !label && !note && !deleteProtected) return null;
        return {
            color,
            label,
            note,
            deleteProtected,
            updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : Date.now(),
        };
    }

    function normalizeMarkerSettings(raw) {
        const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
        let presets;
        if (!Array.isArray(source.presets)) {
            presets = DEFAULT_PRESETS.map(preset => ({ ...preset }));
        } else {
            const seen = new Set();
            presets = [];
            for (const item of source.presets) {
                if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
                const color = normalizeHexColor(item.color);
                if (!color) continue;
                const label = normalizeLabel(item.label) || '未命名标记';
                let id = typeof item.id === 'string' ? item.id.trim().replace(/[^a-zA-Z0-9_-]/g, '') : '';
                if (!id || seen.has(id)) {
                    id = `preset_${Math.random().toString(36).slice(2, 10)}`;
                }
                seen.add(id);
                presets.push({ id, color, label });
                if (presets.length >= MAX_PRESETS) break;
            }
        }
        return {
            presets,
            showHoverTooltip: source.showHoverTooltip !== false,
            confirmColoredDelete: source.confirmColoredDelete !== false,
        };
    }

    function createIcon(name) {
        if (window.VCPIcons?.create) {
            return window.VCPIcons.create(name);
        }
        const span = document.createElement('span');
        span.className = 'vcp-ui-icon';
        span.setAttribute('aria-hidden', 'true');
        span.textContent = name;
        return span;
    }

    function close() {
        if (!activeSession) return false;
        const session = activeSession;
        activeSession = null;
        session.cleanup();
        return true;
    }

    function open(options = {}) {
        close();

        const {
            agentId,
            agentName = '',
            topic,
            markerSettings,
            electronAPI,
            uiHelper,
            onSaved,
            categories = [],
            onApplyCategory,
        } = options;

        if (!agentId || !topic?.id) return null;

        const doc = document;
        const previousFocus = doc.activeElement;
        const generation = ++modalGeneration;
        const normalizedSettings = normalizeMarkerSettings(markerSettings);
        const initialMarker = normalizeMarker(topic.marker);

        const draftMarker = {
            color: initialMarker?.color || null,
            label: initialMarker?.label || '',
            note: initialMarker?.note || '',
            deleteProtected: initialMarker?.deleteProtected === true,
        };

        const draftSettings = {
            presets: normalizedSettings.presets.map(preset => ({ ...preset })),
            showHoverTooltip: normalizedSettings.showHoverTooltip,
            confirmColoredDelete: normalizedSettings.confirmColoredDelete,
        };

        const overlay = doc.createElement('div');
        overlay.id = 'topicMarkerModal';
        overlay.className = 'topic-marker-modal-overlay vcp-ui-scope';

        const modal = doc.createElement('section');
        modal.className = 'topic-marker-modal';
        modal.setAttribute('role', 'dialog');
        modal.setAttribute('aria-modal', 'true');
        modal.setAttribute('aria-labelledby', 'topicMarkerModalTitle');
        modal.tabIndex = -1;

        // --- Header ---
        const header = doc.createElement('header');
        header.className = 'topic-marker-modal-header';

        const titleGroup = doc.createElement('div');
        titleGroup.className = 'topic-marker-modal-title-group';

        const titleEl = doc.createElement('h2');
        titleEl.id = 'topicMarkerModalTitle';
        titleEl.textContent = '话题分类与备注';

        const subtitleEl = doc.createElement('div');
        subtitleEl.className = 'topic-marker-modal-subtitle';
        const targetLabel = doc.createElement('span');
        targetLabel.textContent = '当前对象';
        const targetPill = doc.createElement('span');
        targetPill.className = 'topic-marker-modal-target-pill';
        const topicTitle = topic.name || `话题 ${topic.id}`;
        targetPill.textContent = agentName ? `${agentName} · ${topicTitle}` : topicTitle;
        subtitleEl.append(targetLabel, targetPill);
        titleGroup.append(titleEl, subtitleEl);

        const closeBtn = doc.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'topic-marker-modal-close';
        closeBtn.setAttribute('aria-label', '关闭窗口');
        closeBtn.title = '关闭窗口';
        closeBtn.appendChild(createIcon('close'));

        header.append(titleGroup, closeBtn);

        // --- Body ---
        const body = doc.createElement('div');
        body.className = 'topic-marker-modal-body';

        // Left Pane: Selected Topic Marker & Note
        const leftPane = doc.createElement('div');
        leftPane.className = 'topic-marker-pane topic-marker-pane-topic';

        const leftHeading = doc.createElement('div');
        leftHeading.className = 'topic-marker-section-header';
        const leftHeadingCopy = doc.createElement('div');
        const leftTitle = doc.createElement('h3');
        leftTitle.className = 'topic-marker-section-title';
        leftTitle.textContent = '当前话题备注与保护';
        const leftDesc = doc.createElement('p');
        leftDesc.className = 'topic-marker-section-desc';
        leftDesc.textContent = '设置此话题的悬浮备注与防误删保护。分类色签在话题库中创建。';
        leftHeadingCopy.append(leftTitle, leftDesc);

        const clearTopicBtn = doc.createElement('button');
        clearTopicBtn.type = 'button';
        clearTopicBtn.className = 'topic-marker-mini-btn is-danger';
        clearTopicBtn.textContent = '清除备注与保护';
        leftHeading.append(leftHeadingCopy, clearTopicBtn);

        // Preview Card
        const previewCard = doc.createElement('div');
        previewCard.className = 'topic-marker-preview-card';
        const previewCaption = doc.createElement('span');
        previewCaption.className = 'topic-marker-preview-caption';
        previewCaption.textContent = '列表实时预览';
        const previewRow = doc.createElement('div');
        previewRow.className = 'topic-marker-preview-row';
        const previewAvatar = doc.createElement('span');
        previewAvatar.className = 'topic-marker-preview-avatar';
        previewAvatar.textContent = (agentName || topicTitle || '?').trim().slice(0, 1).toUpperCase();
        const previewDot = doc.createElement('span');
        previewDot.className = 'topic-marker-preview-dot';
        const previewLock = doc.createElement('span');
        previewLock.className = 'topic-marker-preview-lock';
        previewLock.appendChild(createIcon('lock'));
        const previewTitle = doc.createElement('span');
        previewTitle.className = 'topic-marker-preview-title';
        previewTitle.textContent = topicTitle;
        const previewBadge = doc.createElement('span');
        previewBadge.className = 'topic-marker-preview-badge';
        previewRow.append(previewAvatar, previewDot, previewLock, previewTitle, previewBadge);
        previewCard.append(previewCaption, previewRow);

        // Delete Protection Toggle
        const protectionCard = doc.createElement('label');
        protectionCard.className = 'topic-marker-protection-card';
        const protectionCheckbox = doc.createElement('input');
        protectionCheckbox.type = 'checkbox';
        protectionCheckbox.id = 'topicMarkerDeleteProtected';
        const protectionCopy = doc.createElement('span');
        protectionCopy.className = 'topic-marker-protection-copy';
        const protectionTitle = doc.createElement('span');
        protectionTitle.className = 'topic-marker-protection-title';
        protectionTitle.append(createIcon('lock'), doc.createTextNode('开启防误删保护（勾选后禁止删除此话题）'));
        const protectionDesc = doc.createElement('span');
        protectionDesc.className = 'topic-marker-protection-desc';
        protectionDesc.textContent = '与所选颜色无关。开启后会在圆点旁显示保护标记，单条删除和批量删除均会被拦截。';
        protectionCopy.append(protectionTitle, protectionDesc);
        protectionCard.append(protectionCheckbox, protectionCopy);

        // Hover Note
        const noteGroup = doc.createElement('div');
        noteGroup.className = 'topic-marker-field-group';
        const noteLabelRow = doc.createElement('div');
        noteLabelRow.className = 'topic-marker-field-label-row';
        const noteLabel = doc.createElement('label');
        noteLabel.className = 'topic-marker-field-label';
        noteLabel.setAttribute('for', 'topicMarkerNoteInput');
        noteLabel.textContent = '悬浮注释内容';
        const noteCount = doc.createElement('span');
        noteCount.className = 'topic-marker-char-count';
        noteLabelRow.append(noteLabel, noteCount);

        const noteTextarea = doc.createElement('textarea');
        noteTextarea.id = 'topicMarkerNoteInput';
        noteTextarea.className = 'topic-marker-textarea';
        noteTextarea.rows = 4;
        noteTextarea.maxLength = MAX_NOTE_LENGTH;
        noteTextarea.placeholder = '输入鼠标悬停在该话题或标记圆点上时展示的备注内容（支持换行）...';
        noteGroup.append(noteLabelRow, noteTextarea);

        const categoryById = new Map(categories.map(category => [category.id, category]));
        let savedCategoryId = categoryById.has(topic.categoryId) ? topic.categoryId : '';
        let applyingCategory = false;
        leftPane.append(leftHeading, previewCard, protectionCard, noteGroup);

        const rightPane = doc.createElement('div');
        rightPane.className = 'topic-marker-pane topic-marker-pane-options';
        let categoryFieldset;
        if (typeof onApplyCategory === 'function') {
            categoryFieldset = doc.createElement('fieldset');
            categoryFieldset.className = 'topic-marker-category';
            const legend = doc.createElement('legend');
            legend.className = 'topic-marker-section-title';
            legend.textContent = `${agentName || '当前 Agent'}的分类`;
            const hint = doc.createElement('p');
            hint.className = 'topic-marker-section-desc';
            hint.textContent = categories.length ? '单选，即选即保存。' : '还没有分类，可在话题库中创建。';
            const status = doc.createElement('p');
            status.className = 'topic-marker-section-desc topic-marker-category-status';
            status.setAttribute('role', 'status');
            const choices = doc.createElement('div');
            choices.className = 'topic-marker-category-choices';
            const radios = new Map();
            for (const category of [{ id: '', name: '未分类' }, ...categoryById.values()]) {
                const choice = doc.createElement('label');
                choice.className = 'topic-marker-category-choice';
                const radio = doc.createElement('input');
                radio.type = 'radio';
                radio.name = `topicMarkerCategory-${generation}`;
                radio.value = category.id;
                radio.checked = category.id === savedCategoryId;
                radios.set(category.id, radio);
                const dot = doc.createElement('span');
                dot.className = 'topic-marker-swatch-dot';
                dot.setAttribute('aria-hidden', 'true');
                const color = normalizeHexColor(category.color);
                if (color) dot.style.setProperty('--topic-marker-color', color);
                else dot.classList.add('is-none');
                const name = doc.createElement('span');
                name.textContent = category.name;
                choice.append(radio, dot, name);
                choices.append(choice);
                radio.addEventListener('change', async () => {
                    if (!radio.checked || applyingCategory || saving || category.id === savedCategoryId) return;
                    const hadFocus = doc.activeElement === radio;
                    applyingCategory = true;
                    categoryFieldset.disabled = saveBtn.disabled = true;
                    status.textContent = '正在保存分类…';
                    try {
                        const result = await onApplyCategory(category.id || null);
                        if (!result?.success) throw new Error(result?.error || '未能保存分类');
                        savedCategoryId = category.id;
                        syncPreviewAndInputs();
                        status.textContent = '分类已保存';
                    } catch (error) {
                        status.textContent = `分类保存失败：${error?.message || '请重试'}`;
                    } finally {
                        const savedRadio = radios.get(savedCategoryId);
                        savedRadio.checked = true;
                        applyingCategory = false;
                        categoryFieldset.disabled = saveBtn.disabled = false;
                        if (hadFocus && overlay.isConnected && (doc.activeElement === doc.body || doc.activeElement === radio)) {
                            savedRadio.focus({ preventScroll: true });
                        }
                    }
                });
            }
            categoryFieldset.append(legend, hint, choices, status);
            rightPane.append(categoryFieldset);
        }

        const globalSection = doc.createElement('section');
        globalSection.className = 'topic-marker-global-settings';
        const globalTitle = doc.createElement('h3');
        globalTitle.className = 'topic-marker-section-title';
        globalTitle.textContent = '全局行为设置';

        const globalOptions = doc.createElement('div');
        globalOptions.className = 'topic-marker-global-options';

        const hoverOptionLabel = doc.createElement('label');
        hoverOptionLabel.className = 'topic-marker-option-check';
        const hoverOptionCheckbox = doc.createElement('input');
        hoverOptionCheckbox.type = 'checkbox';
        hoverOptionCheckbox.id = 'topicMarkerShowHoverTooltip';
        const hoverOptionText = doc.createElement('span');
        hoverOptionText.textContent = '鼠标悬停在话题行或颜色标记上时，显示悬浮注释气泡';
        hoverOptionLabel.append(hoverOptionCheckbox, hoverOptionText);

        const confirmOptionLabel = doc.createElement('label');
        confirmOptionLabel.className = 'topic-marker-option-check';
        const confirmOptionCheckbox = doc.createElement('input');
        confirmOptionCheckbox.type = 'checkbox';
        confirmOptionCheckbox.id = 'topicMarkerConfirmColoredDelete';
        const confirmOptionText = doc.createElement('span');
        confirmOptionText.textContent = '删除带有颜色或备注的未锁定话题时，在确认窗口高亮展示备注警告';
        confirmOptionLabel.append(confirmOptionCheckbox, confirmOptionText);

        globalOptions.append(hoverOptionLabel, confirmOptionLabel);

        globalSection.append(globalTitle, globalOptions);
        rightPane.append(globalSection);
        body.append(leftPane, rightPane);

        // --- Footer ---
        const footer = doc.createElement('footer');
        footer.className = 'topic-marker-modal-footer';

        const footerHint = doc.createElement('span');
        footerHint.className = 'topic-marker-footer-hint';
        footerHint.textContent = '分类选中即保存；下方按钮只保存备注、防误删保护和全局设置。';

        const footerButtons = doc.createElement('div');
        footerButtons.className = 'topic-marker-footer-buttons';
        const cancelBtn = doc.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'topic-marker-btn topic-marker-btn-secondary';
        cancelBtn.textContent = '取消';

        const saveBtn = doc.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'topic-marker-btn topic-marker-btn-primary';
        saveBtn.textContent = '保存备注与设置';
        footerButtons.append(cancelBtn, saveBtn);
        footer.append(footerHint, footerButtons);

        modal.append(header, body, footer);
        overlay.appendChild(modal);

        // --- Render / Sync helpers ---
        function syncPreviewAndInputs() {
            if (doc.activeElement !== noteTextarea) {
                noteTextarea.value = draftMarker.note || '';
            }
            protectionCheckbox.checked = draftMarker.deleteProtected === true;
            protectionCard.classList.toggle('is-protected', draftMarker.deleteProtected === true);
            noteCount.textContent = `${(draftMarker.note || '').length} / ${MAX_NOTE_LENGTH}`;

            const category = categoryById.get(savedCategoryId);
            const displayColor = normalizeHexColor(category?.color);
            const hasNoteOnly = !displayColor && Boolean(draftMarker.note.trim());
            previewDot.hidden = !displayColor && !hasNoteOnly;
            previewDot.classList.toggle('is-note-only', hasNoteOnly);
            if (displayColor) {
                previewDot.style.setProperty('--topic-marker-color', displayColor);
            } else {
                previewDot.style.removeProperty('--topic-marker-color');
            }
            previewLock.hidden = !draftMarker.deleteProtected;
            const trimmedLabel = category?.name || '';
            previewBadge.hidden = !trimmedLabel;
            previewBadge.textContent = trimmedLabel;

            hoverOptionCheckbox.checked = draftSettings.showHoverTooltip !== false;
            confirmOptionCheckbox.checked = draftSettings.confirmColoredDelete !== false;
        }


        protectionCheckbox.addEventListener('change', () => {
            draftMarker.deleteProtected = protectionCheckbox.checked;
            syncPreviewAndInputs();
        });

        noteTextarea.addEventListener('input', () => {
            draftMarker.note = noteTextarea.value.slice(0, MAX_NOTE_LENGTH);
            syncPreviewAndInputs();
        });

        clearTopicBtn.addEventListener('click', () => {
            draftMarker.note = '';
            draftMarker.deleteProtected = false;
            noteTextarea.value = '';
            syncPreviewAndInputs();
        });

        hoverOptionCheckbox.addEventListener('change', () => {
            draftSettings.showHoverTooltip = hoverOptionCheckbox.checked;
        });

        confirmOptionCheckbox.addEventListener('change', () => {
            draftSettings.confirmColoredDelete = confirmOptionCheckbox.checked;
        });

        // --- Save & Close ---
        let saving = false;

        async function handleSave() {
            if (saving || applyingCategory) return;
            saving = true;
            if (categoryFieldset) categoryFieldset.disabled = true;
            saveBtn.disabled = true;
            cancelBtn.disabled = true;
            closeBtn.disabled = true;
            const originalSaveText = saveBtn.textContent;
            saveBtn.textContent = '保存中...';

            try {
                const nextMarker = normalizeMarker(draftMarker);
                const nextSettings = normalizeMarkerSettings(draftSettings);

                let savedSettings = nextSettings;
                if (typeof electronAPI?.saveTopicMarkerSettings === 'function') {
                    const settingsResult = await electronAPI.saveTopicMarkerSettings(nextSettings);
                    if (!settingsResult?.success) {
                        throw new Error(settingsResult?.error || '保存全局预设失败');
                    }
                    savedSettings = normalizeMarkerSettings(settingsResult.settings || nextSettings);
                }

                let savedTopics = null;
                let savedMarker = nextMarker;
                if (typeof electronAPI?.saveAgentTopicMarker === 'function') {
                    const markerResult = await electronAPI.saveAgentTopicMarker(agentId, topic.id, nextMarker);
                    if (!markerResult?.success) {
                        throw new Error(markerResult?.error || '保存话题标记失败');
                    }
                    savedMarker = markerResult.marker ?? null;
                    savedTopics = markerResult.topics || null;
                }

                await onSaved?.({
                    marker: savedMarker,
                    markerSettings: savedSettings,
                    topics: savedTopics,
                });

                                uiHelper?.showToastNotification?.('话题备注与设置已保存', 'success');
                close();
            } catch (error) {
                console.error('[TopicMarkerModal] Save failed:', error);
                uiHelper?.showToastNotification?.(`保存失败: ${error.message}`, 'error');
                saving = false;
                if (categoryFieldset) categoryFieldset.disabled = false;
                saveBtn.disabled = false;
                cancelBtn.disabled = false;
                closeBtn.disabled = false;
                saveBtn.textContent = originalSaveText;
            }
        }

        saveBtn.addEventListener('click', handleSave);
        const canClose = () => !saving && !applyingCategory;
        cancelBtn.addEventListener('click', () => { if (canClose()) close(); });
        closeBtn.addEventListener('click', () => { if (canClose()) close(); });

        overlay.addEventListener('mousedown', (event) => {
            if (event.target === overlay && canClose()) {
                close();
            }
        });

        const handleKeydown = (event) => {
            if (!overlay.isConnected) return;
            if (event.key === 'Escape') {
                if (doc.getElementById('confirm-dialog-overlay')) return;
                event.preventDefault();
                event.stopImmediatePropagation();
                if (canClose()) close();
                return;
            }
            if (event.key === 'Tab') {
                const focusables = [...modal.querySelectorAll(
                    'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])'
                )].filter(el => el.offsetParent !== null || el === doc.activeElement);
                if (!focusables.length) return;
                const first = focusables[0];
                const last = focusables[focusables.length - 1];
                if (event.shiftKey && doc.activeElement === first) {
                    event.preventDefault();
                    last.focus();
                } else if (!event.shiftKey && doc.activeElement === last) {
                    event.preventDefault();
                    first.focus();
                }
            }
        };

        const keyTarget = doc.defaultView || doc;
        keyTarget.addEventListener('keydown', handleKeydown, true);

        const cleanup = () => {
            keyTarget.removeEventListener('keydown', handleKeydown, true);
            overlay.classList.remove('active');
            doc.dispatchEvent(new CustomEvent('modal-visibility-changed', {
                detail: { modalId: 'topicMarkerModal', active: false, root: overlay, generation }
            }));
            overlay.remove();
            if (previousFocus instanceof HTMLElement && previousFocus.isConnected) {
                previousFocus.focus();
            }
        };

        activeSession = { overlay, modal, cleanup };

        syncPreviewAndInputs();

        doc.body.appendChild(overlay);
        doc.dispatchEvent(new CustomEvent('modal-visibility-changed', {
            detail: { modalId: 'topicMarkerModal', active: true, root: overlay, generation }
        }));

        requestAnimationFrame(() => {
            if (overlay.isConnected) overlay.classList.add('active');
        });
        noteTextarea.focus();

        return activeSession;
    }

    window.topicMarkerModal = Object.freeze({
        open,
        close,
        DEFAULT_PRESETS,
        DEFAULT_SETTINGS,
        normalizeHexColor,
        normalizeMarker,
        normalizeMarkerSettings,
    });
})();
