'use strict';

(() => {
    const SETTINGS_POS_KEY = 'scriptorium:settings-dialog-pos';

    const FONT_INPUT_SPECS = Object.freeze([
        ['setting-font-ui', 'fontUi'],
        ['setting-font-serif', 'fontSerif'],
        ['setting-font-mono', 'fontMono'],
    ]);

    const SETTINGS_SLIDERS = Object.freeze([
        ['setting-fs-toolbar', 'setting-fs-toolbar-value', 'fsToolbar'],
        ['setting-fs-sidebar', 'setting-fs-sidebar-value', 'fsSidebar'],
        ['setting-fs-inspector', 'setting-fs-inspector-value', 'fsInspector'],
        ['setting-fs-popup', 'setting-fs-popup-value', 'fsPopup'],
        ['setting-fs-reading', 'setting-fs-reading-value', 'fsReading'],
        ['setting-fs-code', 'setting-fs-code-value', 'fsCode'],
        ['setting-fs-heading', 'setting-fs-heading-value', 'fsHeading'],
        ['setting-fs-micro', 'setting-fs-micro-value', 'fsMicro'],
    ]);

    function readSavedSettingsPos() {
        try {
            const raw = globalThis.localStorage?.getItem?.(SETTINGS_POS_KEY);
            if (!raw) return { x: 0, y: 0 };
            const parsed = JSON.parse(raw);
            const x = Number(parsed?.x);
            const y = Number(parsed?.y);
            return {
                x: Number.isFinite(x) ? x : 0,
                y: Number.isFinite(y) ? y : 0,
            };
        } catch {
            return { x: 0, y: 0 };
        }
    }

    function writeSavedSettingsPos(pos) {
        try {
            globalThis.localStorage?.setItem?.(
                SETTINGS_POS_KEY,
                JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) })
            );
        } catch {
            // 测试沙盒或禁用存储时静默跳过
        }
    }

    function parseFontParts(raw) {
        return String(raw || '')
            .replace(/[\r\n;{}<>]/g, ' ')
            .split(',')
            .map((part) => part.replace(/["']/g, '').trim())
            .filter(Boolean);
    }

    const GENERIC_FONT_RE = /^(sans-serif|serif|monospace|system-ui|cursive|fantasy|ui-sans-serif|ui-serif|ui-monospace|emoji|math)$/i;

    function quoteFontPart(name) {
        if (GENERIC_FONT_RE.test(name)) {
            return name.toLowerCase();
        }
        return /[\s()0-9/\\]/.test(name) ? `"${name}"` : name;
    }

    function composePickedFontStack(currentRaw, pickedName, mode) {
        const cleanPicked = String(pickedName || '').replace(/["'\r\n;{}<>]/g, '').trim();
        if (!cleanPicked) return String(currentRaw || '').trim();
        const parts = parseFontParts(currentRaw);
        const pickedLower = cleanPicked.toLowerCase();
        if (mode === 'append') {
            const withoutPicked = parts.filter((item) => item.toLowerCase() !== pickedLower);
            if (GENERIC_FONT_RE.test(cleanPicked)) {
                return [...withoutPicked, cleanPicked].map(quoteFontPart).join(', ');
            }
            const named = withoutPicked.filter((item) => !GENERIC_FONT_RE.test(item));
            const generics = withoutPicked.filter((item) => GENERIC_FONT_RE.test(item));
            return [...named, cleanPicked, ...generics].map(quoteFontPart).join(', ');
        }
        const rest = parts.slice(1).filter((item) => item.toLowerCase() !== pickedLower);
        return [cleanPicked, ...rest].map(quoteFontPart).join(', ');
    }

    function createSettingsDialogController({ elements, settingsPort, signal }) {
        let settingsPos = { x: 0, y: 0 };
        let settingsDragCleanup = null;
        let availableFonts = [];
        let activeFontPickerKey = null;
        let fontPickMode = 'primary';
        let disposed = false;

        function readSetting(name, fallback) {
            try {
                if (settingsPort?.get) {
                    const value = settingsPort.get(name);
                    return value === undefined ? fallback : value;
                }
            } catch {
                // fallback
            }
            return fallback;
        }

        function clampSettingsOffset(rawX, rawY) {
            const dialog = elements['settings-dialog'];
            if (!dialog) return { x: 0, y: 0 };
            const vw = window.innerWidth || 1280;
            const vh = window.innerHeight || 720;
            const width = dialog.offsetWidth || 420;
            const height = dialog.offsetHeight || 520;
            const titleH = Number.parseFloat(
                typeof window.getComputedStyle === 'function'
                    ? window.getComputedStyle(document.documentElement)?.getPropertyValue?.('--scriptorium-titlebar-height')
                    : ''
            ) || 52;
            const baseRight = vw - 16;
            const baseLeft = baseRight - width;
            const baseTop = titleH + 12;
            const margin = 8;
            const minX = margin - baseLeft;
            const maxX = (vw - margin) - baseRight;
            const minY = margin - baseTop;
            const maxY = Math.max(minY, (vh - margin) - (baseTop + height));
            return {
                x: Math.round(Math.max(Math.min(minX, maxX), Math.min(maxX, Number(rawX) || 0))),
                y: Math.round(Math.max(minY, Math.min(maxY, Number(rawY) || 0))),
            };
        }

        function applySettingsOffset(rawX, rawY) {
            const dialog = elements['settings-dialog'];
            if (!dialog?.style?.setProperty) return { x: 0, y: 0 };
            const clamped = clampSettingsOffset(rawX, rawY);
            settingsPos = clamped;
            dialog.style.setProperty('--settings-x', `${clamped.x}px`);
            dialog.style.setProperty('--settings-y', `${clamped.y}px`);
            return clamped;
        }

        function syncUi() {
            if (!settingsPort?.snapshot) return;
            const snap = settingsPort.snapshot();
            SETTINGS_SLIDERS.forEach(([inputId, badgeId, key]) => {
                const input = elements[inputId];
                const badge = elements[badgeId];
                const val = snap[key];
                if (input && val !== undefined && document.activeElement !== input) {
                    input.value = String(val);
                }
                if (badge && val !== undefined) badge.textContent = `${val}px`;
            });
            if (elements['reduce-blur-toggle']) {
                elements['reduce-blur-toggle'].checked = snap.reduceBlur === true;
            }
            FONT_INPUT_SPECS.forEach(([inputId, key]) => {
                const input = elements[inputId];
                const val = String(snap[key] || '');
                if (input && document.activeElement !== input) {
                    input.value = val;
                }
            });
            const resetFontsBtn = elements['settings-reset-fonts-btn'];
            if (resetFontsBtn) {
                const hasCustomFont = Boolean(snap.fontUi || snap.fontSerif || snap.fontMono);
                resetFontsBtn.disabled = !hasCustomFont;
            }
            const trusted = snap.trustNetworkFonts === true;
            if (elements['trust-network-fonts-toggle']) {
                elements['trust-network-fonts-toggle'].checked = trusted;
            }
            const status = elements['network-font-trust-status'];
            if (status) {
                status.textContent = trusted
                    ? '已信任：直接使用并导出 HTTPS 字体 URL'
                    : '受控模式：下载字体并收纳到本地工程';
                status.classList.toggle('trusted', trusted);
            }
        }

        function syncPickModeButtons() {
            const picker = elements['settings-font-picker'];
            if (!picker) return;
            picker.querySelectorAll('[data-pick-mode]').forEach((btn) => {
                const isActive = btn.dataset.pickMode === fontPickMode;
                btn.classList.toggle('active', isActive);
                btn.setAttribute('aria-pressed', String(isActive));
            });
        }

        function closeFontPicker() {
            const picker = elements['settings-font-picker'];
            if (!picker || picker.hidden) return false;
            picker.hidden = true;
            activeFontPickerKey = null;
            return true;
        }

        function renderFontPicker() {
            const list = elements['settings-font-picker-list'];
            const search = elements['settings-font-picker-search'];
            if (!list) return;
            list.replaceChildren();
            const query = String(search?.value || '').trim().toLowerCase();
            const currentParts = parseFontParts(readSetting(activeFontPickerKey, '')).map((p) => p.toLowerCase());
            const matches = [];
            for (const name of availableFonts) {
                if (!query || name.toLowerCase().includes(query)) {
                    matches.push(name);
                    if (matches.length >= 80) break;
                }
            }
            if (!matches.length) {
                const empty = document.createElement('div');
                empty.className = 'scriptorium-dropdown-empty';
                empty.textContent = '没有匹配的可用字体';
                list.appendChild(empty);
                return;
            }
            for (const name of matches) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'scriptorium-dropdown-option';
                const active = currentParts.includes(name.toLowerCase());
                btn.classList.toggle('active', active);
                const span = document.createElement('span');
                span.textContent = name;
                btn.appendChild(span);
                btn.addEventListener('click', () => {
                    const key = activeFontPickerKey;
                    if (!key) return;
                    const currentRaw = String(readSetting(key, '') || '');
                    const nextStack = composePickedFontStack(currentRaw, name, fontPickMode);
                    settingsPort?.set?.(key, nextStack, { persist: true });
                    syncUi();
                    closeFontPicker();
                });
                list.appendChild(btn);
            }
        }

        function openFontPicker(key, anchorBtn) {
            const picker = elements['settings-font-picker'];
            const search = elements['settings-font-picker-search'];
            if (!picker || !anchorBtn) return;
            if (!picker.hidden && activeFontPickerKey === key) {
                closeFontPicker();
                return;
            }
            activeFontPickerKey = key;
            syncPickModeButtons();
            if (search) search.value = '';
            renderFontPicker();
            picker.style.left = '0px';
            picker.style.top = '0px';
            picker.hidden = false;
            const rect = anchorBtn.getBoundingClientRect();
            const margin = 8;
            const measuredRect = picker.getBoundingClientRect();
            const pickerW = Math.min(300, Math.max(220, measuredRect.width || 300), window.innerWidth - margin * 2);
            const pickerH = Math.min(330, measuredRect.height || 330, window.innerHeight - margin * 2);
            const left = Math.max(margin, Math.min(rect.right - pickerW, window.innerWidth - pickerW - margin));
            const rawTop = rect.bottom + pickerH + margin <= window.innerHeight
                ? rect.bottom + 4
                : rect.top - pickerH - 4;
            const top = Math.max(margin, Math.min(rawTop, window.innerHeight - pickerH - margin));
            picker.style.left = `${Math.round(left)}px`;
            picker.style.top = `${Math.round(top)}px`;
            search?.focus?.();
        }

        function setAvailableFonts(fonts = []) {
            const seen = new Set();
            const next = [];
            for (const raw of Array.isArray(fonts) ? fonts : []) {
                const name = String(raw || '').trim();
                if (!name) continue;
                const lower = name.toLowerCase();
                if (seen.has(lower)) continue;
                seen.add(lower);
                next.push(name);
            }
            if (
                next.length === availableFonts.length
                && next.every((item, idx) => item === availableFonts[idx])
            ) {
                return;
            }
            availableFonts = next;
            if (elements['settings-font-picker'] && !elements['settings-font-picker'].hidden) {
                renderFontPicker();
            }
        }

        function toggle(force) {
            const dialog = elements['settings-dialog'];
            if (!dialog) return false;
            const next = typeof force === 'boolean' ? force : dialog.hidden;
            dialog.hidden = !next;
            elements['settings-btn']?.classList?.toggle?.('active', next);
            elements['settings-btn']?.setAttribute?.('aria-expanded', String(next));
            if (next) {
                syncUi();
                const saved = readSavedSettingsPos();
                applySettingsOffset(saved.x, saved.y);
                window.requestAnimationFrame?.(() => {
                    if (!disposed && !dialog.hidden) {
                        applySettingsOffset(settingsPos.x, settingsPos.y);
                    }
                });
            } else {
                closeFontPicker();
                settingsPort?.flush?.();
            }
            return next;
        }

        function handleResize() {
            closeFontPicker();
            if (elements['settings-dialog'] && !elements['settings-dialog'].hidden) {
                applySettingsOffset(settingsPos.x, settingsPos.y);
            }
        }

        function bind() {
            const opts = { signal };
            syncUi();

            elements['settings-btn']?.addEventListener('click', () => toggle(), opts);
            elements['settings-close-btn']?.addEventListener('click', () => toggle(false), opts);
            elements['settings-reset-appearance-btn']?.addEventListener('click', () => {
                closeFontPicker();
                settingsPort?.resetAppearance?.();
                syncUi();
            }, opts);
            elements['settings-reset-fonts-btn']?.addEventListener('click', () => {
                closeFontPicker();
                settingsPort?.setMany?.({ fontUi: '', fontSerif: '', fontMono: '' }, { persist: true });
                syncUi();
            }, opts);

            SETTINGS_SLIDERS.forEach(([inputId, badgeId, key]) => {
                const input = elements[inputId];
                const badge = elements[badgeId];
                input?.addEventListener('input', (event) => {
                    const normalized = settingsPort?.set?.(key, event.target.value, { persist: 'debounced' });
                    if (badge && normalized !== undefined) badge.textContent = `${normalized}px`;
                }, opts);
                input?.addEventListener('change', (event) => {
                    const normalized = settingsPort?.set?.(key, event.target.value, { persist: true });
                    settingsPort?.flush?.();
                    if (badge && normalized !== undefined) badge.textContent = `${normalized}px`;
                }, opts);
            });

            elements['settings-dialog']?.querySelectorAll?.('[data-setting-step]')?.forEach((btn) => {
                btn.addEventListener('click', () => {
                    const key = btn.dataset.settingStep;
                    const delta = Number(btn.dataset.delta);
                    if (!key || !Number.isFinite(delta)) return;
                    settingsPort?.stepSetting?.(key, delta, { persist: 'debounced' });
                    syncUi();
                }, opts);
            });

            elements['reduce-blur-toggle']?.addEventListener('change', (event) => {
                settingsPort?.set?.('reduceBlur', event.target.checked === true, { persist: true });
                syncUi();
            }, opts);

            elements['trust-network-fonts-toggle']?.addEventListener('change', (event) => {
                settingsPort?.set?.('trustNetworkFonts', event.target.checked === true, { persist: true });
                syncUi();
            }, opts);

            FONT_INPUT_SPECS.forEach(([inputId, key]) => {
                const input = elements[inputId];
                input?.addEventListener('input', (event) => {
                    settingsPort?.set?.(key, event.target.value, { persist: 'debounced' });
                }, opts);
                input?.addEventListener('change', (event) => {
                    settingsPort?.set?.(key, event.target.value, { persist: true });
                    settingsPort?.flush?.();
                    syncUi();
                }, opts);
            });

            elements['settings-dialog']?.querySelectorAll?.('[data-pick-font-for]')?.forEach((btn) => {
                btn.addEventListener('click', (event) => {
                    event.stopPropagation();
                    openFontPicker(btn.dataset.pickFontFor, btn);
                }, opts);
            });

            elements['settings-font-picker']?.querySelectorAll?.('[data-pick-mode]')?.forEach((btn) => {
                btn.addEventListener('click', () => {
                    fontPickMode = btn.dataset.pickMode === 'append' ? 'append' : 'primary';
                    syncPickModeButtons();
                }, opts);
            });

            elements['settings-font-picker-search']?.addEventListener('input', () => {
                renderFontPicker();
            }, opts);

            elements['settings-font-picker-search']?.addEventListener('keydown', (event) => {
                if (event.key === 'Enter') {
                    event.preventDefault();
                    elements['settings-font-picker-list']?.querySelector?.('.scriptorium-dropdown-option')?.click?.();
                }
            }, opts);

            window.addEventListener('pointerdown', (event) => {
                const picker = elements['settings-font-picker'];
                if (!picker || picker.hidden) return;
                if (picker.contains(event.target) || event.target.closest?.('[data-pick-font-for]')) return;
                closeFontPicker();
            }, opts);

            const dragHandle = elements['settings-drag-handle'];
            const settingsDialog = elements['settings-dialog'];
            if (dragHandle && settingsDialog) {
                let dragFrame = 0;
                let activeDrag = null;
                const onPointerMove = (event) => {
                    if (!activeDrag) return;
                    const nextX = activeDrag.startOffsetX + (event.clientX - activeDrag.startX);
                    const nextY = activeDrag.startOffsetY + (event.clientY - activeDrag.startY);
                    if (dragFrame) return;
                    const schedule = typeof window.requestAnimationFrame === 'function'
                        ? window.requestAnimationFrame.bind(window)
                        : (cb) => cb();
                    dragFrame = schedule(() => {
                        dragFrame = 0;
                        if (activeDrag) applySettingsOffset(nextX, nextY);
                    });
                };
                const endDrag = () => {
                    if (!activeDrag) return;
                    if (dragFrame) {
                        window.cancelAnimationFrame?.(dragFrame);
                        dragFrame = 0;
                    }
                    activeDrag = null;
                    settingsDialog.classList.remove('dragging');
                    window.removeEventListener('pointermove', onPointerMove);
                    window.removeEventListener('pointerup', endDrag);
                    window.removeEventListener('pointercancel', endDrag);
                    writeSavedSettingsPos(settingsPos);
                };
                settingsDragCleanup = endDrag;
                dragHandle.addEventListener('pointerdown', (event) => {
                    if (event.button !== 0 || event.target.closest?.('button')) return;
                    event.preventDefault();
                    closeFontPicker();
                    activeDrag = {
                        startX: event.clientX,
                        startY: event.clientY,
                        startOffsetX: settingsPos.x,
                        startOffsetY: settingsPos.y,
                    };
                    settingsDialog.classList.add('dragging');
                    window.addEventListener('pointermove', onPointerMove);
                    window.addEventListener('pointerup', endDrag);
                    window.addEventListener('pointercancel', endDrag);
                }, opts);
                settingsDialog.querySelector?.('.settings-dialog-body')?.addEventListener?.('scroll', () => {
                    closeFontPicker();
                }, opts);
            }
        }

        function dispose() {
            disposed = true;
            closeFontPicker();
            settingsDragCleanup?.();
            settingsDragCleanup = null;
        }

        bind();

        return Object.freeze({
            toggle,
            syncUi,
            setAvailableFonts,
            closeFontPicker,
            isFontPickerOpen: () => Boolean(elements['settings-font-picker'] && !elements['settings-font-picker'].hidden),
            isDialogOpen: () => Boolean(elements['settings-dialog'] && !elements['settings-dialog'].hidden),
            handleResize,
            dispose,
        });
    }

    window.ScriptoriumSettingsDialog = Object.freeze({
        composePickedFontStack,
        create: createSettingsDialogController,
    });
})();
