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
        titleEl.textContent = '话题标记与全局预设';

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
        leftDesc.textContent = '设置此单聊话题的颜色圆点、语义标签、悬浮备注与防误删保护。';
        leftHeadingCopy.append(leftTitle, leftDesc);

        const clearTopicBtn = doc.createElement('button');
        clearTopicBtn.type = 'button';
        clearTopicBtn.className = 'topic-marker-mini-btn is-danger';
        clearTopicBtn.textContent = '清除此话题标记';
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

        // Preset Quick Picker
        const swatchGroup = doc.createElement('div');
        swatchGroup.className = 'topic-marker-field-group';
        const swatchLabelRow = doc.createElement('div');
        swatchLabelRow.className = 'topic-marker-field-label-row';
        const swatchLabel = doc.createElement('span');
        swatchLabel.className = 'topic-marker-field-label';
        swatchLabel.textContent = '快速选择预设色板（自动填入预设语义）';
        swatchLabelRow.appendChild(swatchLabel);
        const swatchGrid = doc.createElement('div');
        swatchGrid.className = 'topic-marker-swatch-grid';
        swatchGroup.append(swatchLabelRow, swatchGrid);

        // Custom color + Semantic label
        const customGroup = doc.createElement('div');
        customGroup.className = 'topic-marker-field-group';
        const customLabelRow = doc.createElement('div');
        customLabelRow.className = 'topic-marker-field-label-row';
        const customLabel = doc.createElement('label');
        customLabel.className = 'topic-marker-field-label';
        customLabel.setAttribute('for', 'topicMarkerLabelInput');
        customLabel.textContent = '自定义颜色与当前话题语义';
        customLabelRow.appendChild(customLabel);

        const customRow = doc.createElement('div');
        customRow.className = 'topic-marker-custom-row';
        const colorPicker = doc.createElement('input');
        colorPicker.type = 'color';
        colorPicker.className = 'topic-marker-color-input';
        colorPicker.setAttribute('aria-label', '选择话题标记颜色');

        const hexInput = doc.createElement('input');
        hexInput.type = 'text';
        hexInput.className = 'topic-marker-text-input';
        hexInput.placeholder = '#8b5cf6';
        hexInput.maxLength = 7;
        hexInput.setAttribute('aria-label', '十六进制颜色值');

        const labelInput = doc.createElement('input');
        labelInput.type = 'text';
        labelInput.id = 'topicMarkerLabelInput';
        labelInput.className = 'topic-marker-text-input';
        labelInput.placeholder = '输入语义名称，如：知识路标 / 进行中';
        labelInput.maxLength = MAX_LABEL_LENGTH;

        customRow.append(colorPicker, hexInput, labelInput);
        customGroup.append(customLabelRow, customRow);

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

        leftPane.append(leftHeading, previewCard, swatchGroup, customGroup, protectionCard, noteGroup);

        // Right Pane: Global Presets & Behavior Settings
        const rightPane = doc.createElement('div');
        rightPane.className = 'topic-marker-pane topic-marker-pane-global';

        const rightHeading = doc.createElement('div');
        rightHeading.className = 'topic-marker-section-header';
        const rightHeadingCopy = doc.createElement('div');
        const rightTitle = doc.createElement('h3');
        rightTitle.className = 'topic-marker-section-title';
        rightTitle.textContent = '总体设置与自定义预设';
        const rightDesc = doc.createElement('p');
        rightDesc.className = 'topic-marker-section-desc';
        rightDesc.textContent = '自定义全局色板与语义标签，并配置悬浮注释与删除确认行为。';
        rightHeadingCopy.append(rightTitle, rightDesc);
        rightHeading.appendChild(rightHeadingCopy);

        const presetList = doc.createElement('div');
        presetList.className = 'topic-marker-preset-list';

        const presetActions = doc.createElement('div');
        presetActions.className = 'topic-marker-preset-actions';
        const addPresetBtn = doc.createElement('button');
        addPresetBtn.type = 'button';
        addPresetBtn.className = 'topic-marker-mini-btn';
        addPresetBtn.append(createIcon('add'), doc.createTextNode('添加预设'));

        const resetPresetsBtn = doc.createElement('button');
        resetPresetsBtn.type = 'button';
        resetPresetsBtn.className = 'topic-marker-mini-btn';
        resetPresetsBtn.append(createIcon('restore'), doc.createTextNode('恢复默认预设'));
        presetActions.append(addPresetBtn, resetPresetsBtn);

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

        rightPane.append(rightHeading, presetList, presetActions, globalOptions);
        body.append(leftPane, rightPane);

        // --- Footer ---
        const footer = doc.createElement('footer');
        footer.className = 'topic-marker-modal-footer';

        const footerHint = doc.createElement('span');
        footerHint.className = 'topic-marker-footer-hint';
        footerHint.textContent = '点击“保存全部设置”将同时保存当前话题标记与全局预设';

        const footerButtons = doc.createElement('div');
        footerButtons.className = 'topic-marker-footer-buttons';
        const cancelBtn = doc.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'topic-marker-btn topic-marker-btn-secondary';
        cancelBtn.textContent = '取消';

        const saveBtn = doc.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'topic-marker-btn topic-marker-btn-primary';
        saveBtn.textContent = '保存全部设置';
        footerButtons.append(cancelBtn, saveBtn);
        footer.append(footerHint, footerButtons);

        modal.append(header, body, footer);
        overlay.appendChild(modal);

        // --- Render / Sync helpers ---
        function syncPreviewAndInputs() {
            const color = normalizeHexColor(draftMarker.color);
            const fallbackPickerColor = color || draftSettings.presets[0]?.color || '#8b5cf6';
            if (colorPicker.value.toLowerCase() !== fallbackPickerColor) {
                colorPicker.value = fallbackPickerColor;
            }
            if (doc.activeElement !== hexInput) {
                hexInput.value = color || '';
            }
            if (doc.activeElement !== labelInput) {
                labelInput.value = draftMarker.label || '';
            }
            if (doc.activeElement !== noteTextarea) {
                noteTextarea.value = draftMarker.note || '';
            }
            protectionCheckbox.checked = draftMarker.deleteProtected === true;
            protectionCard.classList.toggle('is-protected', draftMarker.deleteProtected === true);
            noteCount.textContent = `${(draftMarker.note || '').length} / ${MAX_NOTE_LENGTH}`;

            const hasNoteOnly = !color && Boolean(draftMarker.note.trim() || draftMarker.label.trim());
            previewDot.hidden = !color && !hasNoteOnly;
            previewDot.classList.toggle('is-note-only', hasNoteOnly);
            if (color) {
                previewDot.style.setProperty('--topic-marker-color', color);
            } else {
                previewDot.style.removeProperty('--topic-marker-color');
            }
            previewLock.hidden = !draftMarker.deleteProtected;
            const trimmedLabel = draftMarker.label.trim();
            previewBadge.hidden = !trimmedLabel;
            previewBadge.textContent = trimmedLabel;

            hoverOptionCheckbox.checked = draftSettings.showHoverTooltip !== false;
            confirmOptionCheckbox.checked = draftSettings.confirmColoredDelete !== false;
        }

        function renderSwatchGrid() {
            swatchGrid.replaceChildren();
            const currentColor = normalizeHexColor(draftMarker.color);
            const currentLabel = normalizeLabel(draftMarker.label);

            draftSettings.presets.forEach((preset) => {
                const chip = doc.createElement('button');
                chip.type = 'button';
                chip.className = 'topic-marker-swatch-chip';
                const isSelected = currentColor === preset.color && (!currentLabel || currentLabel === preset.label);
                chip.classList.toggle('is-selected', isSelected);

                const dot = doc.createElement('span');
                dot.className = 'topic-marker-swatch-dot';
                dot.style.setProperty('--topic-marker-color', preset.color);

                const text = doc.createElement('span');
                text.textContent = preset.label;
                chip.append(dot, text);

                chip.addEventListener('click', () => {
                    draftMarker.color = preset.color;
                    draftMarker.label = preset.label;
                    syncPreviewAndInputs();
                    renderSwatchGrid();
                });
                swatchGrid.appendChild(chip);
            });

            const noneChip = doc.createElement('button');
            noneChip.type = 'button';
            noneChip.className = 'topic-marker-swatch-chip';
            noneChip.classList.toggle('is-selected', !currentColor);
            const noneDot = doc.createElement('span');
            noneDot.className = 'topic-marker-swatch-dot is-none';
            const noneText = doc.createElement('span');
            noneText.textContent = '无颜色';
            noneChip.append(noneDot, noneText);
            noneChip.addEventListener('click', () => {
                draftMarker.color = null;
                syncPreviewAndInputs();
                renderSwatchGrid();
            });
            swatchGrid.appendChild(noneChip);
        }

        function renderPresetEditor({ focusIndex = -1 } = {}) {
            presetList.replaceChildren();
            if (draftSettings.presets.length === 0) {
                const empty = doc.createElement('div');
                empty.className = 'topic-marker-preset-empty';
                empty.textContent = '暂无预设色板，可点击下方“添加预设”或“恢复默认预设”。';
                presetList.appendChild(empty);
                addPresetBtn.disabled = false;
                return;
            }

            addPresetBtn.disabled = draftSettings.presets.length >= MAX_PRESETS;

            draftSettings.presets.forEach((preset, index) => {
                const row = doc.createElement('div');
                row.className = 'topic-marker-preset-row';

                const rowColor = doc.createElement('input');
                rowColor.type = 'color';
                rowColor.className = 'topic-marker-color-input';
                rowColor.value = preset.color;
                rowColor.setAttribute('aria-label', `预设 ${index + 1} 颜色`);

                const rowHex = doc.createElement('input');
                rowHex.type = 'text';
                rowHex.className = 'topic-marker-text-input';
                rowHex.maxLength = 7;
                rowHex.value = preset.color;
                rowHex.setAttribute('aria-label', `预设 ${index + 1} 十六进制颜色`);

                const rowLabel = doc.createElement('input');
                rowLabel.type = 'text';
                rowLabel.className = 'topic-marker-text-input';
                rowLabel.maxLength = MAX_LABEL_LENGTH;
                rowLabel.value = preset.label;
                rowLabel.placeholder = '语义标签';
                rowLabel.setAttribute('aria-label', `预设 ${index + 1} 语义名称`);

                const applyBtn = doc.createElement('button');
                applyBtn.type = 'button';
                applyBtn.className = 'topic-marker-mini-btn';
                applyBtn.textContent = '应用';
                applyBtn.title = '将该预设颜色与语义应用到左侧当前话题';

                const removeBtn = doc.createElement('button');
                removeBtn.type = 'button';
                removeBtn.className = 'topic-marker-mini-btn is-danger';
                removeBtn.setAttribute('aria-label', `删除预设 ${preset.label}`);
                removeBtn.title = '删除该预设';
                removeBtn.appendChild(createIcon('delete'));

                rowColor.addEventListener('input', () => {
                    const normalized = normalizeHexColor(rowColor.value);
                    if (!normalized) return;
                    preset.color = normalized;
                    rowHex.value = normalized;
                    renderSwatchGrid();
                });

                rowHex.addEventListener('input', () => {
                    const normalized = normalizeHexColor(rowHex.value);
                    if (!normalized) return;
                    preset.color = normalized;
                    rowColor.value = normalized;
                    renderSwatchGrid();
                });

                rowHex.addEventListener('change', () => {
                    const normalized = normalizeHexColor(rowHex.value);
                    if (normalized) {
                        preset.color = normalized;
                        rowColor.value = normalized;
                        rowHex.value = normalized;
                        renderSwatchGrid();
                    } else {
                        rowHex.value = preset.color;
                    }
                });

                rowLabel.addEventListener('input', () => {
                    preset.label = normalizeLabel(rowLabel.value) || '未命名标记';
                    renderSwatchGrid();
                });

                rowLabel.addEventListener('blur', () => {
                    rowLabel.value = preset.label;
                });

                applyBtn.addEventListener('click', () => {
                    draftMarker.color = preset.color;
                    draftMarker.label = preset.label;
                    syncPreviewAndInputs();
                    renderSwatchGrid();
                });

                removeBtn.addEventListener('click', () => {
                    draftSettings.presets.splice(index, 1);
                    renderPresetEditor();
                    renderSwatchGrid();
                });

                row.append(rowColor, rowHex, rowLabel, applyBtn, removeBtn);
                presetList.appendChild(row);

                if (index === focusIndex) {
                    queueMicrotask(() => {
                        rowLabel.focus();
                        rowLabel.select();
                    });
                }
            });
        }

        // --- Bind Left Pane Events ---
        colorPicker.addEventListener('input', () => {
            const normalized = normalizeHexColor(colorPicker.value);
            if (!normalized) return;
            draftMarker.color = normalized;
            hexInput.value = normalized;
            syncPreviewAndInputs();
            renderSwatchGrid();
        });

        hexInput.addEventListener('input', () => {
            const raw = hexInput.value.trim();
            if (!raw) {
                draftMarker.color = null;
                syncPreviewAndInputs();
                renderSwatchGrid();
                return;
            }
            const normalized = normalizeHexColor(raw);
            if (normalized) {
                draftMarker.color = normalized;
                syncPreviewAndInputs();
                renderSwatchGrid();
            }
        });

        hexInput.addEventListener('blur', () => {
            hexInput.value = normalizeHexColor(draftMarker.color) || '';
        });

        labelInput.addEventListener('input', () => {
            draftMarker.label = labelInput.value.slice(0, MAX_LABEL_LENGTH);
            syncPreviewAndInputs();
            renderSwatchGrid();
        });

        protectionCheckbox.addEventListener('change', () => {
            draftMarker.deleteProtected = protectionCheckbox.checked;
            syncPreviewAndInputs();
        });

        noteTextarea.addEventListener('input', () => {
            draftMarker.note = noteTextarea.value.slice(0, MAX_NOTE_LENGTH);
            syncPreviewAndInputs();
        });

        clearTopicBtn.addEventListener('click', () => {
            draftMarker.color = null;
            draftMarker.label = '';
            draftMarker.note = '';
            draftMarker.deleteProtected = false;
            labelInput.value = '';
            noteTextarea.value = '';
            hexInput.value = '';
            syncPreviewAndInputs();
            renderSwatchGrid();
        });

        // --- Bind Right Pane Events ---
        addPresetBtn.addEventListener('click', () => {
            if (draftSettings.presets.length >= MAX_PRESETS) return;
            const paletteCycle = ['#8b5cf6', '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#06b6d4', '#84cc16'];
            const nextColor = paletteCycle[draftSettings.presets.length % paletteCycle.length];
            draftSettings.presets.push({
                id: `preset_${Math.random().toString(36).slice(2, 10)}`,
                color: nextColor,
                label: `自定义标记 ${draftSettings.presets.length + 1}`,
            });
            renderPresetEditor({ focusIndex: draftSettings.presets.length - 1 });
            renderSwatchGrid();
        });

        resetPresetsBtn.addEventListener('click', () => {
            draftSettings.presets = DEFAULT_PRESETS.map(preset => ({ ...preset }));
            renderPresetEditor();
            renderSwatchGrid();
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
            if (saving) return;
            saving = true;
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

                uiHelper?.showToastNotification?.('话题标记与预设已保存', 'success');
                close();
            } catch (error) {
                console.error('[TopicMarkerModal] Save failed:', error);
                uiHelper?.showToastNotification?.(`保存失败: ${error.message}`, 'error');
                saving = false;
                saveBtn.disabled = false;
                cancelBtn.disabled = false;
                closeBtn.disabled = false;
                saveBtn.textContent = originalSaveText;
            }
        }

        saveBtn.addEventListener('click', handleSave);
        cancelBtn.addEventListener('click', () => { if (!saving) close(); });
        closeBtn.addEventListener('click', () => { if (!saving) close(); });

        overlay.addEventListener('mousedown', (event) => {
            if (event.target === overlay && !saving) {
                close();
            }
        });

        const handleKeydown = (event) => {
            if (!overlay.isConnected) return;
            if (event.key === 'Escape') {
                if (doc.getElementById('confirm-dialog-overlay')) return;
                event.preventDefault();
                event.stopImmediatePropagation();
                if (!saving) close();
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

        renderPresetEditor();
        renderSwatchGrid();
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
