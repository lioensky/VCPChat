'use strict';

(() => {
    const RECENT_FONTS_KEY = 'scriptorium:recent-fonts';
    const MAX_RECENT_FONTS = 6;
    const MAX_RENDER_ITEMS = 80;
    const PINNED_FONT_CANDIDATES = Object.freeze([
        'Noto Sans CJK SC',
        'Noto Serif CJK SC',
        'Source Han Sans SC',
        'Source Han Serif SC',
        'LXGW WenKai',
        'LXGW WenKai GB',
        '霞鹜文楷',
        'PingFang SC',
        'Microsoft YaHei',
        'SimSun',
        'SimHei',
        'KaiTi',
        'FangSong',
        'Inter',
        'Segoe UI',
        'Liberation Sans',
        'Liberation Serif',
        'DejaVu Sans',
        'DejaVu Serif',
        'Georgia',
        'Times New Roman',
        'Consolas',
        'JetBrains Mono',
        'Maple Mono',
    ]);

    function readRecentFonts(storage) {
        try {
            const raw = storage?.getItem?.(RECENT_FONTS_KEY);
            if (!raw) return [];
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return [];
            return parsed
                .map((item) => String(item || '').trim())
                .filter(Boolean)
                .slice(0, MAX_RECENT_FONTS);
        } catch {
            return [];
        }
    }

    function writeRecentFonts(storage, list) {
        try {
            storage?.setItem?.(RECENT_FONTS_KEY, JSON.stringify(list));
        } catch {
            // 沙盒或受限环境静默跳过
        }
    }

    function ensureNativeSelectOption(select, value, label) {
        if (!select) return;
        const targetVal = String(value ?? '');
        const existing = [...select.options].find((opt) => opt.value === targetVal);
        if (existing) {
            if (label && existing.textContent !== label) {
                existing.textContent = label;
            }
            return;
        }
        const option = document.createElement('option');
        option.value = targetVal;
        option.textContent = label || targetVal || '默认字体';
        select.appendChild(option);
    }

    function createDropdownManager(options = {}) {
        const storage = options.storage !== undefined ? options.storage : globalThis.localStorage;
        const onSearchBlur = typeof options.onSearchBlur === 'function' ? options.onSearchBlur : null;
        const controllers = new Map();
        const abortController = new AbortController();
        const signal = abortController.signal;

        let allFonts = [];
        let fontLookup = new Map();
        let recentFonts = readRecentFonts(storage);
        let openController = null;
        let disposed = false;

        function recordRecentFont(fontName) {
            const clean = String(fontName || '').trim();
            if (!clean) return;
            const next = [clean, ...recentFonts.filter((item) => item !== clean)].slice(0, MAX_RECENT_FONTS);
            recentFonts = next;
            writeRecentFonts(storage, next);
        }

        function setFontOptions(fonts = []) {
            const dedup = [];
            const seen = new Set();
            for (const raw of Array.isArray(fonts) ? fonts : []) {
                const name = String(raw || '').trim();
                if (!name) continue;
                const lower = name.toLocaleLowerCase();
                if (seen.has(lower)) continue;
                seen.add(lower);
                dedup.push(name);
            }
            if (
                dedup.length === allFonts.length
                && dedup.every((item, idx) => item === allFonts[idx])
            ) {
                return;
            }
            allFonts = dedup;
            fontLookup = new Map(dedup.map((name) => [name.toLocaleLowerCase(), name]));
            controllers.forEach((ctrl) => {
                if (ctrl.searchable) {
                    ctrl.syncFromNative();
                    if (ctrl === openController) {
                        ctrl.renderList();
                    }
                }
            });
        }

        function resolveNativeDisplayLabel(select, fallbackEmpty) {
            if (!select) return fallbackEmpty;
            const val = String(select.value || '');
            if (!val) {
                const emptyOpt = [...select.options].find((opt) => opt.value === '');
                return emptyOpt?.textContent || fallbackEmpty;
            }
            const opt = [...select.options].find((item) => item.value === val);
            return opt?.textContent || val;
        }

        function mountOne(spec = {}) {
            const select = typeof spec.select === 'string'
                ? document.getElementById(spec.select)
                : spec.select;
            if (!select || controllers.has(select)) {
                return controllers.get(select) || null;
            }

            const searchable = spec.searchable === true;
            const emptyLabel = spec.emptyLabel || (searchable ? '系统字体' : '—');
            const preventFocusSteal = spec.preventFocusSteal !== false;
            const hostParent = select.parentElement;

            select.classList.add('scriptorium-native-select-hidden');
            select.setAttribute('aria-hidden', 'true');
            select.tabIndex = -1;

            const wrapper = document.createElement('div');
            wrapper.className = 'scriptorium-dropdown';
            if (select.id) {
                wrapper.dataset.dropdownFor = select.id;
            }

            const trigger = document.createElement('button');
            trigger.type = 'button';
            trigger.className = 'scriptorium-dropdown-trigger';
            trigger.setAttribute('aria-haspopup', 'listbox');
            trigger.setAttribute('aria-expanded', 'false');
            if (select.getAttribute('aria-label')) {
                trigger.setAttribute('aria-label', select.getAttribute('aria-label'));
            }

            const labelSpan = document.createElement('span');
            labelSpan.className = 'scriptorium-dropdown-label';

            const caretSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            caretSvg.setAttribute('class', 'scriptorium-dropdown-caret');
            caretSvg.setAttribute('viewBox', '0 0 24 24');
            caretSvg.setAttribute('fill', 'none');
            caretSvg.setAttribute('stroke', 'currentColor');
            caretSvg.setAttribute('stroke-width', '2');
            caretSvg.setAttribute('stroke-linecap', 'round');
            caretSvg.setAttribute('stroke-linejoin', 'round');
            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', 'm6 9 6 6 6-6');
            caretSvg.appendChild(path);

            trigger.append(labelSpan, caretSvg);

            const menu = document.createElement('div');
            menu.className = 'scriptorium-dropdown-menu';
            menu.hidden = true;
            menu.setAttribute('role', 'listbox');

            let searchInput = null;
            if (searchable) {
                const searchWrap = document.createElement('div');
                searchWrap.className = 'scriptorium-dropdown-search-wrap';
                searchInput = document.createElement('input');
                searchInput.type = 'search';
                searchInput.className = 'scriptorium-dropdown-search';
                searchInput.placeholder = spec.searchPlaceholder || '搜索字体名…';
                searchInput.autocomplete = 'off';
                searchInput.spellcheck = false;
                searchWrap.appendChild(searchInput);
                menu.appendChild(searchWrap);
            }

            const listEl = document.createElement('div');
            listEl.className = 'scriptorium-dropdown-list';
            menu.appendChild(listEl);

            wrapper.append(trigger, menu);
            if (hostParent) {
                hostParent.insertBefore(wrapper, select);
            }

            function positionMenu() {
                const rect = trigger.getBoundingClientRect();
                const margin = 8;
                const minW = searchable ? Math.max(220, rect.width) : Math.max(132, rect.width);
                menu.style.minWidth = `${Math.round(minW)}px`;
                menu.style.left = '0px';
                menu.style.top = '0px';
                const menuRect = menu.getBoundingClientRect();
                const menuW = Math.min(320, Math.max(minW, menuRect.width || minW));
                const menuH = Math.min(340, menuRect.height || 240);

                let left = rect.left;
                if (left + menuW > window.innerWidth - margin) {
                    left = Math.max(margin, window.innerWidth - menuW - margin);
                }
                left = Math.max(margin, left);

                const spaceBelow = window.innerHeight - rect.bottom - margin;
                const spaceAbove = rect.top - margin;
                let top = rect.bottom + 4;
                if (spaceBelow < Math.min(menuH, 190) && spaceAbove > spaceBelow) {
                    top = Math.max(margin, rect.top - menuH - 4);
                } else if (top + menuH > window.innerHeight - margin) {
                    top = Math.max(margin, window.innerHeight - menuH - margin);
                }

                menu.style.left = `${Math.round(left)}px`;
                menu.style.top = `${Math.round(top)}px`;
            }

            function appendGroupTitle(title) {
                const heading = document.createElement('div');
                heading.className = 'scriptorium-dropdown-group';
                heading.textContent = title;
                listEl.appendChild(heading);
            }

            function appendOptionItem(value, label, currentValue) {
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.className = 'scriptorium-dropdown-option';
                btn.setAttribute('role', 'option');
                const isActive = value === currentValue;
                btn.classList.toggle('active', isActive);
                btn.setAttribute('aria-selected', String(isActive));
                btn.dataset.value = value;
                const textSpan = document.createElement('span');
                textSpan.textContent = label;
                btn.appendChild(textSpan);
                btn.addEventListener('mousedown', (event) => {
                    if (preventFocusSteal) event.preventDefault();
                });
                btn.addEventListener('click', (event) => {
                    event.stopPropagation();
                    selectOption(value, label);
                });
                listEl.appendChild(btn);
            }

            function renderSearchableFonts() {
                listEl.replaceChildren();
                const currentValue = String(select.value || '');
                const query = String(searchInput?.value || '').trim().toLocaleLowerCase();
                let rendered = 0;

                if (!query) {
                    appendOptionItem('', emptyLabel, currentValue);
                    rendered += 1;

                    const validRecent = recentFonts
                        .map((name) => fontLookup.get(name.toLocaleLowerCase()) || (name === currentValue ? name : ''))
                        .filter(Boolean);
                    if (validRecent.length) {
                        appendGroupTitle('最近使用');
                        for (const name of validRecent) {
                            if (rendered >= MAX_RENDER_ITEMS) break;
                            appendOptionItem(name, name, currentValue);
                            rendered += 1;
                        }
                    }

                    const recentSet = new Set(validRecent.map((n) => n.toLocaleLowerCase()));
                    const pinned = [];
                    for (const candidate of PINNED_FONT_CANDIDATES) {
                        const hit = fontLookup.get(candidate.toLocaleLowerCase());
                        if (hit && !recentSet.has(hit.toLocaleLowerCase()) && !pinned.includes(hit)) {
                            pinned.push(hit);
                        }
                    }
                    if (pinned.length && rendered < MAX_RENDER_ITEMS) {
                        appendGroupTitle('常用字体');
                        for (const name of pinned) {
                            if (rendered >= MAX_RENDER_ITEMS) break;
                            appendOptionItem(name, name, currentValue);
                            rendered += 1;
                        }
                    }

                    const skipSet = new Set([
                        ...recentSet,
                        ...pinned.map((n) => n.toLocaleLowerCase()),
                    ]);
                    if (allFonts.length && rendered < MAX_RENDER_ITEMS) {
                        appendGroupTitle(`全部字体 (${allFonts.length})`);
                        for (const name of allFonts) {
                            if (rendered >= MAX_RENDER_ITEMS) break;
                            if (skipSet.has(name.toLocaleLowerCase())) continue;
                            appendOptionItem(name, name, currentValue);
                            rendered += 1;
                        }
                    }
                    return;
                }

                const prefixMatches = [];
                const substringMatches = [];
                for (const name of allFonts) {
                    const lower = name.toLocaleLowerCase();
                    if (lower.startsWith(query)) {
                        prefixMatches.push(name);
                    } else if (lower.includes(query)) {
                        substringMatches.push(name);
                    }
                }
                const matches = [...prefixMatches, ...substringMatches].slice(0, MAX_RENDER_ITEMS);
                if (!matches.length) {
                    const empty = document.createElement('div');
                    empty.className = 'scriptorium-dropdown-empty';
                    empty.textContent = '没有匹配的可用字体';
                    listEl.appendChild(empty);
                    return;
                }
                for (const name of matches) {
                    appendOptionItem(name, name, currentValue);
                }
            }

            function renderStaticOptions() {
                listEl.replaceChildren();
                const currentValue = String(select.value || '');
                const opts = [...select.options];
                if (!opts.length) {
                    const empty = document.createElement('div');
                    empty.className = 'scriptorium-dropdown-empty';
                    empty.textContent = '暂无选项';
                    listEl.appendChild(empty);
                    return;
                }
                for (const opt of opts) {
                    appendOptionItem(opt.value, opt.textContent || opt.value, currentValue);
                }
            }

            function renderList() {
                if (searchable) {
                    renderSearchableFonts();
                } else {
                    renderStaticOptions();
                }
            }

            function syncFromNative() {
                const disabled = Boolean(select.disabled);
                trigger.disabled = disabled;
                wrapper.classList.toggle('disabled', disabled);
                if (disabled && openController === ctrl) {
                    close();
                }
                labelSpan.textContent = resolveNativeDisplayLabel(select, emptyLabel);
                labelSpan.title = labelSpan.textContent;
            }

            function selectOption(value, label) {
                const valStr = String(value ?? '');
                if (searchable) {
                    ensureNativeSelectOption(select, valStr, label || valStr || emptyLabel);
                    if (valStr) recordRecentFont(valStr);
                }
                select.value = valStr;
                syncFromNative();
                close();
                select.dispatchEvent(new Event('change', { bubbles: true }));
            }

            function open() {
                if (disposed || select.disabled) return;
                if (openController && openController !== ctrl) {
                    openController.close();
                }
                if (searchInput) {
                    searchInput.value = '';
                }
                renderList();
                menu.hidden = false;
                wrapper.classList.add('open');
                trigger.setAttribute('aria-expanded', 'true');
                openController = ctrl;
                positionMenu();
                const activeEl = listEl.querySelector('.scriptorium-dropdown-option.active');
                activeEl?.scrollIntoView?.({ block: 'nearest' });
            }

            function close() {
                if (menu.hidden) return;
                menu.hidden = true;
                wrapper.classList.remove('open');
                trigger.setAttribute('aria-expanded', 'false');
                if (openController === ctrl) {
                    openController = null;
                }
            }

            menu.addEventListener('click', (event) => {
                if (event.target === menu || !event.target.closest?.('button, input')) {
                    event.preventDefault();
                }
            }, { signal });

            trigger.addEventListener('mousedown', (event) => {
                if (preventFocusSteal) {
                    event.preventDefault();
                }
            }, { signal });

            trigger.addEventListener('click', (event) => {
                event.stopPropagation();
                if (menu.hidden) {
                    open();
                } else {
                    close();
                }
            }, { signal });

            if (searchInput) {
                searchInput.addEventListener('mousedown', (event) => {
                    event.stopPropagation();
                }, { signal });
                searchInput.addEventListener('input', () => {
                    renderSearchableFonts();
                    positionMenu();
                }, { signal });
                searchInput.addEventListener('keydown', (event) => {
                    if (event.key === 'Enter') {
                        event.preventDefault();
                        const first = listEl.querySelector('.scriptorium-dropdown-option');
                        if (first) {
                            selectOption(first.dataset.value, first.textContent);
                        }
                    } else if (event.key === 'Escape') {
                        event.preventDefault();
                        event.stopPropagation();
                        close();
                    }
                }, { signal });
                searchInput.addEventListener('blur', () => {
                    window.requestAnimationFrame?.(() => {
                        if (!disposed && onSearchBlur) {
                            onSearchBlur();
                        }
                    });
                }, { signal });
            }

            select.addEventListener('change', () => {
                syncFromNative();
            }, { signal });

            const ctrl = {
                select,
                wrapper,
                trigger,
                menu,
                searchInput,
                searchable,
                open,
                close,
                renderList,
                syncFromNative,
                dispose() {
                    close();
                    wrapper.remove();
                    select.classList.remove('scriptorium-native-select-hidden');
                    select.removeAttribute('aria-hidden');
                    select.tabIndex = 0;
                },
            };

            controllers.set(select, ctrl);
            syncFromNative();
            return ctrl;
        }

        function mountAll(specs = []) {
            for (const spec of specs) {
                mountOne(spec);
            }
            return api;
        }

        function syncValue(selectOrId) {
            const select = typeof selectOrId === 'string'
                ? document.getElementById(selectOrId)
                : selectOrId;
            const ctrl = controllers.get(select);
            if (ctrl) {
                ctrl.syncFromNative();
            }
        }

        function syncAll() {
            controllers.forEach((ctrl) => ctrl.syncFromNative());
        }

        function setDisplayValue(selectOrId, value) {
            const select = typeof selectOrId === 'string'
                ? document.getElementById(selectOrId)
                : selectOrId;
            if (!select) return false;
            const valStr = String(value ?? '');
            const ctrl = controllers.get(select);
            if (ctrl?.searchable && valStr) {
                ensureNativeSelectOption(select, valStr, valStr);
            }
            if ([...select.options].some((opt) => opt.value === valStr)) {
                select.value = valStr;
                ctrl?.syncFromNative();
                return true;
            }
            ctrl?.syncFromNative();
            return false;
        }

        function closeAll() {
            if (!openController) return false;
            openController.close();
            return true;
        }

        function isOpen() {
            return Boolean(openController);
        }

        function isSearchFocused() {
            if (!openController?.searchInput) return false;
            return document.activeElement === openController.searchInput;
        }

        window.addEventListener('pointerdown', (event) => {
            if (!openController) return;
            if (openController.wrapper.contains(event.target)) return;
            openController.close();
        }, { signal });

        window.addEventListener('resize', () => {
            closeAll();
        }, { signal });

        window.addEventListener('scroll', (event) => {
            if (!openController) return;
            const target = event.target;
            if (target && openController.menu.contains(target)) return;
            closeAll();
        }, { capture: true, signal });

        window.addEventListener('blur', () => {
            closeAll();
        }, { signal });

        function dispose() {
            if (disposed) return;
            closeAll();
            abortController.abort();
            controllers.forEach((ctrl) => ctrl.dispose());
            controllers.clear();
            disposed = true;
        }

        const api = Object.freeze({
            mountAll,
            mountOne,
            setFontOptions,
            setDisplayValue,
            syncValue,
            syncAll,
            closeAll,
            isOpen,
            isSearchFocused,
            dispose,
        });

        return api;
    }

    window.ScriptoriumDropdowns = Object.freeze({
        RECENT_FONTS_KEY,
        PINNED_FONT_CANDIDATES,
        createDropdownManager,
    });
})();
