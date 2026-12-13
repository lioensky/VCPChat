'use strict';

((root, factory) => {
    const libraryModule = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = libraryModule;
    }
    if (root) root.ScriptoriumLibrary = libraryModule;
})(typeof window !== 'undefined' ? window : null, () => {
    const ROOT_ICONS = Object.freeze({
        notes: 'N',
        documents: 'D',
        presentations: 'P',
        boards: 'B',
        fonts: 'F',
        styles: 'S',
        graphics: 'G',
    });

    const LOCAL_REFRESH_COOLDOWN_MS = 1500;
    const TREE_STATE_STORAGE_KEY = 'scriptorium:library-tree-state';
    const MAX_PERSISTED_EXPANDED_DIRS = 300;

    function formatFileSize(value) {
        const size = Math.max(0, Number(value) || 0);
        if (size < 1024) return `${size} B`;
        if (size < 1024 * 1024) {
            return `${Math.max(0.1, size / 1024).toFixed(1)} KB`;
        }
        return `${(size / (1024 * 1024)).toFixed(1)} MB`;
    }

    function countFiles(entries = []) {
        return entries.reduce(
            (count, entry) => count + (
                entry?.type === 'directory'
                    ? countFiles(entry.children)
                    : entry?.type === 'file' ? 1 : 0
            ),
            0
        );
    }

    function normalizePathKey(targetPath) {
        const raw = String(targetPath || '').replace(/[\\/]+$/, '');
        if (!raw) return '';
        const isWin = typeof process !== 'undefined' && process.platform === 'win32';
        return isWin ? raw.toLowerCase() : raw;
    }

    function isSameOrInsidePath(targetPath, parentPath) {
        const t = normalizePathKey(targetPath);
        const p = normalizePathKey(parentPath);
        if (!t || !p) return false;
        if (t === p) return true;
        return t.startsWith(`${p}/`) || t.startsWith(`${p}\\`);
    }

    function parentDirOf(targetPath) {
        const normalized = String(targetPath || '').replace(/[\\/]+$/, '');
        const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
        return idx > 0 ? normalized.slice(0, idx) : '';
    }

    function baseNameOf(targetPath) {
        const normalized = String(targetPath || '').replace(/[\\/]+$/, '');
        const idx = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'));
        return idx >= 0 ? normalized.slice(idx + 1) : normalized;
    }

    function remapPathPrefix(targetPath, oldPrefix, newPrefix) {
        if (normalizePathKey(targetPath) === normalizePathKey(oldPrefix)) return newPrefix;
        if (!isSameOrInsidePath(targetPath, oldPrefix)) return targetPath;
        const suffix = String(targetPath).slice(String(oldPrefix).replace(/[\\/]+$/, '').length);
        return `${String(newPrefix).replace(/[\\/]+$/, '')}${suffix}`;
    }

    function isRemotePathHint(targetPath) {
        const raw = String(targetPath || '').trim();
        if (!raw) return false;
        if (/^\\\\[^\\]+\\[^\\]+/.test(raw)) return true;
        return /^\/(?:mnt|media|run\/media)\//.test(raw.replace(/\\/g, '/'));
    }

    function validateLibraryResult(result) {
        if (!result?.success || !Array.isArray(result.roots)) {
            throw new Error('文档目录返回了无效数据。');
        }
        const validateRoot = (item) => {
            if (!item || typeof item.id !== 'string'
                || typeof item.label !== 'string'
                || !Array.isArray(item.children)) {
                throw new Error('文档目录包含无效根节点。');
            }
        };
        result.roots.forEach(validateRoot);
        if (Array.isArray(result.externalRoots)) {
            result.externalRoots.forEach(validateRoot);
        }
        return result;
    }

    function createChevron(documentRef) {
        const svg = documentRef.createElementNS(
            'http://www.w3.org/2000/svg',
            'svg'
        );
        svg.classList.add('library-chevron');
        svg.setAttribute('viewBox', '0 0 24 24');
        svg.setAttribute('aria-hidden', 'true');
        const pathNode = documentRef.createElementNS(
            'http://www.w3.org/2000/svg',
            'path'
        );
        pathNode.setAttribute('d', 'm9 6 6 6-6 6');
        svg.appendChild(pathNode);
        return svg;
    }

    function createLibraryController(context = {}) {
        const persistencePort = context.persistencePort;
        const documentRef = context.document
            || (typeof document !== 'undefined' ? document : null);
        const windowRef = documentRef?.defaultView
            || (typeof window !== 'undefined' ? window : null);
        const openPath = context.openPath;
        const rootIcons = {
            ...ROOT_ICONS,
            ...(context.rootIcons || {}),
        };
        if (!persistencePort?.listDocumentLibrary || !documentRef) {
            throw new TypeError(
                'Library controller requires PersistencePort and document.'
            );
        }
        if (typeof openPath !== 'function') {
            throw new TypeError('Library controller requires openPath.');
        }

        let elements = context.elements || {};
        let bound = false;
        let disposed = false;
        let refreshListener = null;
        let addListener = null;
        let filterListener = null;
        let dropListener = null;
        let dirChangedListener = null;
        let docSubscriptionDisposer = null;
        let fileViewListener = null;
        let fallbackMenuElement = null;
        let fallbackMenuDismissListener = null;
        let fallbackMenuKeyListener = null;
        let activeDialogScrim = null;
        let currentFilterMode = 'markdown';
        let lastExternalRootsSnapshot = [];
        const localRefreshCooldown = new Map();
        const directoryScanSeq = new Map();
        const pinnedEmptyDirs = new Map(); // normPath -> { path, name, parentKey }

        function resolveStorage() {
            if (context.storage) return context.storage;
            try {
                return windowRef?.localStorage || null;
            } catch {
                return null;
            }
        }

        function loadTreeState() {
            const empty = { collapsedRoots: new Set(), expandedDirs: new Set() };
            const storage = resolveStorage();
            if (!storage?.getItem) return empty;
            try {
                const raw = storage.getItem(TREE_STATE_STORAGE_KEY);
                if (!raw) return empty;
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object') return empty;
                const collapsed = Array.isArray(parsed.collapsedRoots)
                    ? parsed.collapsedRoots.map((item) => normalizePathKey(item) || String(item || '')).filter(Boolean)
                    : [];
                const expanded = Array.isArray(parsed.expandedDirs)
                    ? parsed.expandedDirs.map((item) => normalizePathKey(item)).filter(Boolean).slice(-MAX_PERSISTED_EXPANDED_DIRS)
                    : [];
                return {
                    collapsedRoots: new Set(collapsed),
                    expandedDirs: new Set(expanded),
                };
            } catch {
                return empty;
            }
        }

        const treeState = loadTreeState();

        function saveTreeState() {
            const storage = resolveStorage();
            if (!storage?.setItem) return;
            try {
                while (treeState.expandedDirs.size > MAX_PERSISTED_EXPANDED_DIRS) {
                    const oldest = treeState.expandedDirs.values().next().value;
                    if (!oldest) break;
                    treeState.expandedDirs.delete(oldest);
                }
                storage.setItem(TREE_STATE_STORAGE_KEY, JSON.stringify({
                    collapsedRoots: Array.from(treeState.collapsedRoots),
                    expandedDirs: Array.from(treeState.expandedDirs),
                }));
            } catch {
                // 隐私模式或存储配额已满时安全降级为内存状态
            }
        }

        function rootKeyForDetails(details) {
            return normalizePathKey(details?.dataset?.dirPath) || String(details?.dataset?.rootId || '');
        }

        function rootKeyForNode(rootNode) {
            return normalizePathKey(rootNode?.path) || String(rootNode?.id || '');
        }

        function recordToggleState(details, isOpen) {
            if (!details) return;
            const isRoot = details.classList?.contains('library-root');
            if (isRoot) {
                const key = rootKeyForDetails(details);
                if (!key) return;
                if (isOpen) treeState.collapsedRoots.delete(key);
                else treeState.collapsedRoots.add(key);
                saveTreeState();
                return;
            }
            const dirKey = normalizePathKey(details.dataset?.dirPath);
            if (!dirKey) return;
            if (isOpen) {
                treeState.expandedDirs.delete(dirKey);
                treeState.expandedDirs.add(dirKey);
            } else {
                treeState.expandedDirs.delete(dirKey);
            }
            saveTreeState();
        }

        function pruneTreeStatePrefix(targetPath) {
            if (!targetPath) return;
            let changed = false;
            for (const key of Array.from(treeState.expandedDirs)) {
                if (isSameOrInsidePath(key, targetPath)) {
                    treeState.expandedDirs.delete(key);
                    changed = true;
                }
            }
            for (const key of Array.from(treeState.collapsedRoots)) {
                if (isSameOrInsidePath(key, targetPath)) {
                    treeState.collapsedRoots.delete(key);
                    changed = true;
                }
            }
            if (changed) saveTreeState();
        }

        const showNotice = (msg, type = 'info', duration = 3400) => {
            if (context.notificationPort?.show) {
                context.notificationPort.show(msg, type, duration);
                return;
            }
            windowRef?.ScriptoriumFileViews?.toast?.(msg);
        };

        const callLibrary = (cmd, payload = {}) => {
            if (cmd === 'add-external-root' && persistencePort.addExternalLibraryRoot) {
                return persistencePort.addExternalLibraryRoot(payload);
            }
            if (cmd === 'remove-external-root' && persistencePort.removeExternalLibraryRoot) {
                return persistencePort.removeExternalLibraryRoot(payload.path, payload.activeFilePath);
            }
            if (cmd === 'clear-invalid-roots' && persistencePort.clearInvalidExternalLibraryRoots) {
                return persistencePort.clearInvalidExternalLibraryRoots(payload);
            }
            if (cmd === 'set-filter-mode' && persistencePort.setLibraryFilterMode) {
                return persistencePort.setLibraryFilterMode(payload.filterMode);
            }
            if (cmd === 'scan-dir' && persistencePort.scanLibraryDirectory) {
                return persistencePort.scanLibraryDirectory(payload);
            }
            return windowRef?.scriptoriumAPI?.library?.(cmd, payload);
        };

        const hasExternalSupport = () => Boolean(
            persistencePort.addExternalLibraryRoot || windowRef?.scriptoriumAPI?.library
        );

        const hasLibraryOpsSupport = () => Boolean(
            persistencePort.scanLibraryDirectory || windowRef?.scriptoriumAPI?.library
        );

        function setElements(nextElements) {
            elements = nextElements || {};
        }

        function currentActiveFilePath() {
            const viewPath = windowRef?.ScriptoriumFileViews?.doc?.()?.filePath;
            if (viewPath) return String(viewPath);
            const sessionPath = windowRef?.ScriptoriumFileSession?.current?.()?.filePath;
            if (sessionPath) return String(sessionPath);
            return String(context.documentPort?.status?.()?.currentPath || '');
        }

        function syncActiveFileHighlight() {
            const host = elements['document-library-tree'];
            if (!host?.querySelectorAll) return;
            const currentPath = currentActiveFilePath();
            host.querySelectorAll('.library-file').forEach((button) => {
                button.classList.toggle('is-active', Boolean(currentPath && button.dataset.path === currentPath));
            });
        }

        function resolveFileTypes() {
            if (windowRef?.ScriptoriumFileTypes) return windowRef.ScriptoriumFileTypes;
            if (globalThis?.ScriptoriumFileTypes) return globalThis.ScriptoriumFileTypes;
            if (typeof require === 'function') {
                try {
                    return require('../modules/scriptorium/fileTypes');
                } catch {
                    return null;
                }
            }
            return null;
        }

        function defaultNewNoteFileName() {
            const now = new Date();
            const hh = String(now.getHours()).padStart(2, '0');
            const mm = String(now.getMinutes()).padStart(2, '0');
            return `新建笔记-${hh}${mm}.md`;
        }

        function createScopeForRootKind(rootKind) {
            return rootKind === 'external' && currentFilterMode === 'all-docs'
                ? 'extended'
                : 'compact';
        }

        function syncFilterButton(mode) {
            currentFilterMode = mode === 'all-docs' ? 'all-docs' : 'markdown';
            const btn = elements['library-filter-btn'];
            if (!btn) return;
            const compactMode = currentFilterMode === 'markdown';
            btn.setAttribute('aria-pressed', String(compactMode));
            btn.textContent = compactMode ? '文档' : '更多类型';
            btn.title = compactMode
                ? '外部目录当前显示日常文档；点击切换为显示更多类型（配置与代码，不含 .log）'
                : '外部目录当前显示更多类型的文档；点击切回日常文档';
        }

        function closeFallbackMenu() {
            if (fallbackMenuElement) {
                fallbackMenuElement.remove();
                fallbackMenuElement = null;
            }
            if (fallbackMenuDismissListener) {
                documentRef.removeEventListener('pointerdown', fallbackMenuDismissListener, true);
                fallbackMenuDismissListener = null;
            }
            if (fallbackMenuKeyListener) {
                documentRef.removeEventListener('keydown', fallbackMenuKeyListener, true);
                fallbackMenuKeyListener = null;
            }
        }

        function openContextMenu(event, items = []) {
            event.preventDefault();
            event.stopPropagation();
            closeFallbackMenu();
            if (!items.length) return;

            const uiMenu = windowRef?.ScriptoriumFileViews?.openMenu;
            if (typeof uiMenu === 'function') {
                const x = Number(event.clientX) || 16;
                const y = Number(event.clientY) || 16;
                uiMenu(items, { left: x, right: x, top: y, bottom: y });
                return;
            }

            // 纯 JSDOM 单测等无 ScriptoriumFileViews 环境下的轻量回退菜单
            const menu = documentRef.createElement('div');
            menu.className = 'scriptorium-menu';
            menu.setAttribute('role', 'menu');
            items.forEach((item) => {
                if (!item) return;
                if (item.sep) {
                    menu.append(documentRef.createElement('hr'));
                    return;
                }
                const btn = documentRef.createElement('button');
                btn.type = 'button';
                if (item.danger) btn.classList.add('danger');
                btn.setAttribute('role', 'menuitem');
                btn.disabled = Boolean(item.disabled);
                btn.textContent = item.label;
                btn.addEventListener('click', () => {
                    closeFallbackMenu();
                    item.act?.();
                });
                menu.append(btn);
            });
            documentRef.body.append(menu);
            menu.style.left = `${Math.max(8, Number(event.clientX) || 16)}px`;
            menu.style.top = `${Math.max(8, Number(event.clientY) || 16)}px`;
            fallbackMenuElement = menu;
            fallbackMenuDismissListener = (e) => {
                if (!menu.contains(e.target)) closeFallbackMenu();
            };
            fallbackMenuKeyListener = (e) => {
                if (e.key === 'Escape') closeFallbackMenu();
            };
            documentRef.addEventListener('pointerdown', fallbackMenuDismissListener, true);
            documentRef.addEventListener('keydown', fallbackMenuKeyListener, true);
        }

        function closeActiveDialog() {
            if (activeDialogScrim) {
                activeDialogScrim.remove();
                activeDialogScrim = null;
            }
        }

        function openModalDialog({
            title,
            description = '',
            inputLabel = '',
            initialValue = '',
            placeholder = '',
            selectStemOnly = false,
            confirmLabel = '确定',
            danger = false,
            onConfirm,
        }) {
            closeActiveDialog();
            const previousFocus = documentRef.activeElement;
            const scrim = documentRef.createElement('div');
            scrim.className = 'scriptorium-dlg-scrim';
            scrim.setAttribute('role', 'dialog');
            scrim.setAttribute('aria-modal', 'true');

            const dlg = documentRef.createElement('form');
            dlg.className = 'scriptorium-dlg';

            const heading = documentRef.createElement('h4');
            heading.textContent = title;
            dlg.append(heading);

            if (description) {
                const desc = documentRef.createElement('p');
                desc.style.margin = '0';
                desc.style.color = 'var(--secondary-text)';
                desc.style.fontSize = 'var(--scriptorium-file-fs-meta)';
                desc.textContent = description;
                dlg.append(desc);
            }

            let inputEl = null;
            if (inputLabel !== null) {
                const field = documentRef.createElement('label');
                field.className = 'scriptorium-field';
                const span = documentRef.createElement('span');
                span.className = 'lab';
                span.textContent = inputLabel;
                inputEl = documentRef.createElement('input');
                inputEl.type = 'text';
                inputEl.value = initialValue;
                if (placeholder) inputEl.placeholder = placeholder;
                field.append(span, inputEl);
                dlg.append(field);
            }

            const errBox = documentRef.createElement('p');
            errBox.className = 'scriptorium-dlg-err';
            errBox.hidden = true;
            errBox.style.color = 'var(--danger-color, #ef4444)';
            errBox.style.margin = '0';
            errBox.style.fontSize = 'var(--scriptorium-file-fs-meta)';
            dlg.append(errBox);

            const foot = documentRef.createElement('div');
            foot.className = 'acts';
            const cancelBtn = documentRef.createElement('button');
            cancelBtn.type = 'button';
            cancelBtn.className = 'scriptorium-file-button';
            cancelBtn.textContent = '取消';
            const submitBtn = documentRef.createElement('button');
            submitBtn.type = 'submit';
            submitBtn.className = `scriptorium-file-button ${danger ? 'danger' : 'primary'}`;
            submitBtn.textContent = confirmLabel;
            foot.append(cancelBtn, submitBtn);
            dlg.append(foot);
            scrim.append(dlg);

            const closeAndRestore = () => {
                closeActiveDialog();
                try { previousFocus?.focus?.(); } catch { /* 忽略 */ }
            };

            let busy = false;
            const setError = (msg) => {
                if (!msg) {
                    errBox.hidden = true;
                    errBox.textContent = '';
                    return;
                }
                errBox.hidden = false;
                errBox.textContent = msg;
            };

            cancelBtn.addEventListener('click', closeAndRestore);
            scrim.addEventListener('pointerdown', (e) => {
                if (e.target === scrim && !busy) closeAndRestore();
            });
            scrim.addEventListener('keydown', (e) => {
                e.stopPropagation();
                if (e.key === 'Escape' && !busy) {
                    e.preventDefault();
                    closeAndRestore();
                }
            });

            if (inputEl) {
                inputEl.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter' && e.isComposing) {
                        e.preventDefault();
                    }
                });
            }

            dlg.addEventListener('submit', async (e) => {
                e.preventDefault();
                if (busy) return;
                busy = true;
                submitBtn.disabled = true;
                cancelBtn.disabled = true;
                setError('');
                let afterCloseTask = null;
                try {
                    const result = await onConfirm?.(inputEl ? inputEl.value : '');
                    if (result !== false) {
                        if (typeof result === 'function') afterCloseTask = result;
                        closeAndRestore();
                    }
                } catch (error) {
                    setError(error?.message || String(error));
                } finally {
                    busy = false;
                    if (activeDialogScrim === scrim) {
                        submitBtn.disabled = false;
                        cancelBtn.disabled = false;
                        inputEl?.focus?.();
                    }
                }
                if (typeof afterCloseTask === 'function') {
                    await afterCloseTask();
                }
            });

            documentRef.body.append(scrim);
            activeDialogScrim = scrim;

            if (inputEl) {
                inputEl.focus();
                if (selectStemOnly && initialValue) {
                    const dotIdx = initialValue.lastIndexOf('.');
                    if (dotIdx > 0) inputEl.setSelectionRange(0, dotIdx);
                    else inputEl.select();
                } else {
                    inputEl.select();
                }
            } else {
                submitBtn.focus();
            }
        }

        function inspectOpenConflicts(targetPath, isDirectory) {
            const match = (docPath) => {
                if (!docPath) return false;
                return isDirectory
                    ? isSameOrInsidePath(docPath, targetPath)
                    : normalizePathKey(docPath) === normalizePathKey(targetPath);
            };
            const overlay = windowRef?.ScriptoriumFileViews?.overlay?.() || null;
            const overlayDoc = overlay?.doc?.() || null;
            const sessionApi = windowRef?.ScriptoriumFileSession || null;
            const sessionDoc = sessionApi?.current?.() || null;

            const overlayHit = overlayDoc?.filePath && match(overlayDoc.filePath) ? overlayDoc : null;
            const sessionHit = sessionDoc?.filePath && match(sessionDoc.filePath) ? sessionDoc : null;
            const dirtyDoc = (overlayHit?.dirty && overlayHit) || (sessionHit?.dirty && sessionHit) || null;
            return {
                overlay,
                overlayHit,
                sessionApi,
                sessionHit,
                dirtyDoc,
            };
        }

        async function stopWatchersFor(conflicts) {
            const api = windowRef?.scriptoriumAPI;
            if (!api) return;
            if (conflicts.sessionHit?.filePath && /\.(md|markdown)$/i.test(conflicts.sessionHit.filePath)) {
                await api.markdownFile?.('watch-file', { path: null }).catch(() => {});
            }
            if (conflicts.overlayHit?.filePath) {
                await api.view?.('watch', { file: null }).catch(() => {});
            }
        }

        function findDirectoryDetailsNode(dirPath) {
            const host = elements['document-library-tree'];
            if (!host?.querySelectorAll) return null;
            const wanted = normalizePathKey(dirPath);
            if (!wanted) return null;
            const nodes = host.querySelectorAll('details[data-dir-path]');
            for (const node of nodes) {
                if (normalizePathKey(node.dataset.dirPath) === wanted) return node;
            }
            return null;
        }

        function mergePinnedEmptyDirs(parentDir, entries = []) {
            const parentKey = normalizePathKey(parentDir);
            const result = Array.isArray(entries) ? [...entries] : [];
            const existingDirKeys = new Set(
                result.filter((e) => e.type === 'directory').map((e) => normalizePathKey(e.path))
            );
            for (const [key, item] of pinnedEmptyDirs.entries()) {
                if (item.parentKey !== parentKey) continue;
                if (existingDirKeys.has(key)) {
                    pinnedEmptyDirs.delete(key);
                    continue;
                }
                result.unshift({
                    type: 'directory',
                    name: item.name,
                    path: item.path,
                    children: [],
                    pinnedEmpty: true,
                });
            }
            return result;
        }

        function updateParentCountsUpward(startDetails) {
            let cursor = startDetails?.parentElement?.closest?.('details[data-dir-path]');
            while (cursor) {
                const fileCount = cursor.querySelectorAll('.library-file').length;
                const isRoot = cursor.classList.contains('library-root');
                if (isRoot) {
                    const descEl = cursor.querySelector(':scope > summary .library-root-copy small');
                    if (descEl && cursor.dataset.baseDescription !== undefined) {
                        descEl.textContent = cursor.dataset.baseDescription
                            ? `${cursor.dataset.baseDescription} · ${fileCount} 个文件`
                            : `${fileCount} 个文件`;
                    }
                } else {
                    const countEl = cursor.querySelector(':scope > summary .library-directory-count');
                    if (countEl) countEl.textContent = String(fileCount);
                }
                cursor = cursor.parentElement?.closest?.('details[data-dir-path]');
            }
        }

        function collectExpandedSubdirKeys(childrenHost) {
            const set = new Set();
            childrenHost?.querySelectorAll?.('details.library-directory[open]')?.forEach?.((el) => {
                const key = normalizePathKey(el.dataset.dirPath);
                if (key) set.add(key);
            });
            return set;
        }

        function bindDirectoryToggle(details, initialOpen) {
            let lastKnownOpen = Boolean(initialOpen);
            details.__setKnownOpen = (nextOpen) => {
                lastKnownOpen = Boolean(nextOpen);
                details.open = Boolean(nextOpen);
            };
            details.addEventListener('toggle', () => {
                const isOpen = Boolean(details.open);
                if (isOpen === lastKnownOpen) return;
                if (isOpen) {
                    lastKnownOpen = true;
                    recordToggleState(details, true);
                    if (!disposed && hasLibraryOpsSupport() && details.dataset.dirPath) {
                        void refreshDirectory(details.dataset.dirPath);
                    }
                    return;
                }
                lastKnownOpen = false;
                recordToggleState(details, false);
            });
        }

        async function refreshDirectory(dirPath, { force = false, openAfter = false, remapExpanded = null } = {}) {
            if (disposed || !hasLibraryOpsSupport() || !dirPath) return false;
            const details = findDirectoryDetailsNode(dirPath);
            if (!details) return false;

            const key = normalizePathKey(dirPath);
            const now = Date.now();
            if (!force) {
                const prevTs = localRefreshCooldown.get(key) || 0;
                if (now - prevTs < LOCAL_REFRESH_COOLDOWN_MS) return false;
            }
            localRefreshCooldown.set(key, now);

            const seq = (directoryScanSeq.get(key) || 0) + 1;
            directoryScanSeq.set(key, seq);

            const rootKind = details.dataset.rootKind === 'external' ? 'external' : 'fixed';
            const rootId = details.dataset.rootId || '';
            const isRoot = details.classList.contains('library-root');

            let res;
            try {
                res = await callLibrary('scan-dir', {
                    dirPath,
                    rootKind,
                    rootId,
                    filterMode: currentFilterMode,
                });
            } catch (error) {
                if (force) showNotice(`刷新目录失败：${error.message}`, 'error', 4000);
                return false;
            }
            if (disposed || directoryScanSeq.get(key) !== seq) return false;
            const currentDetails = findDirectoryDetailsNode(dirPath);
            if (!currentDetails) return false;

            const childrenHost = currentDetails.querySelector(':scope > .library-children');
            if (!childrenHost) return false;

            if (res?.accessible === false) {
                if (res.missing && !isRoot) {
                    pinnedEmptyDirs.delete(key);
                    const pDir = parentDirOf(dirPath);
                    if (pDir) void refreshDirectory(pDir, { force: true });
                    return false;
                }
                if (isRoot && rootKind === 'external') {
                    currentDetails.dataset.offline = '1';
                    currentDetails.classList.add('library-root--offline');
                }
                const tip = documentRef.createElement('div');
                tip.className = 'library-root-empty';
                tip.textContent = res.offline
                    ? '路径暂不可达（如远端设备未开机），恢复后点击刷新重试。'
                    : (res.message || '该目录暂不可访问。');
                childrenHost.replaceChildren(tip);
                return false;
            }

            const expandedKeys = collectExpandedSubdirKeys(childrenHost);
            for (const savedKey of treeState.expandedDirs) {
                expandedKeys.add(savedKey);
            }
            if (Array.isArray(remapExpanded) && remapExpanded.length === 2) {
                const [oldP, newP] = remapExpanded;
                const oldKey = normalizePathKey(oldP);
                const newKey = normalizePathKey(newP);
                if (expandedKeys.has(oldKey)) {
                    expandedKeys.delete(oldKey);
                    expandedKeys.add(newKey);
                }
            }
            const merged = mergePinnedEmptyDirs(dirPath, res?.children || []);
            const meta = { rootKind, rootId };

            if (isRoot && rootKind === 'external') {
                currentDetails.dataset.offline = '0';
                currentDetails.classList.remove('library-root--offline');
                if (currentDetails.dataset.baseDescription?.includes('暂不可达')) {
                    currentDetails.dataset.baseDescription = dirPath;
                }
            }

            if (merged.length) {
                childrenHost.replaceChildren(renderEntries(merged, meta, expandedKeys));
            } else {
                const empty = documentRef.createElement('div');
                empty.className = 'library-root-empty';
                empty.textContent = isRoot
                    ? (rootKind === 'external' ? '当前筛选条件下暂无匹配文档。' : '目录为空。保存或放入支持的文件后刷新。')
                    : '文件夹为空，可右键新建文件。';
                childrenHost.replaceChildren(empty);
            }

            if (isRoot) {
                const descEl = currentDetails.querySelector(':scope > summary .library-root-copy small');
                if (descEl && currentDetails.dataset.baseDescription !== undefined) {
                    const count = countFiles(merged);
                    descEl.textContent = currentDetails.dataset.baseDescription
                        ? `${currentDetails.dataset.baseDescription} · ${count} 个文件`
                        : `${count} 个文件`;
                }
            } else {
                const countEl = currentDetails.querySelector(':scope > summary .library-directory-count');
                if (countEl) countEl.textContent = String(countFiles(merged));
                updateParentCountsUpward(currentDetails);
            }

            if (openAfter) {
                if (!currentDetails.open) {
                    currentDetails.__setKnownOpen?.(true);
                }
                recordToggleState(currentDetails, true);
            }
            syncActiveFileHighlight();
            return true;
        }

        async function removeExternalRoot(rootNode) {
            if (disposed || !rootNode?.path || !hasExternalSupport()) return;
            try {
                const res = await callLibrary('remove-external-root', {
                    path: rootNode.path,
                    activeFilePath: currentActiveFilePath(),
                });
                if (res?.success !== false) {
                    pruneTreeStatePrefix(rootNode.path || rootNode.id);
                }
                if (res?.success && Array.isArray(res.roots)) {
                    applyLibraryResult(validateLibraryResult(res));
                } else {
                    await refresh();
                }
            } catch (error) {
                showNotice(`移除目录失败：${error.message}`, 'error', 4000);
            }
        }

        async function clearInvalidRoots() {
            if (disposed || !hasExternalSupport()) return;
            const prevPaths = lastExternalRootsSnapshot.map((item) => item?.path).filter(Boolean);
            try {
                const res = await callLibrary('clear-invalid-roots');
                if (res?.success !== false && Array.isArray(res?.externalRoots)) {
                    const nextSet = new Set(
                        res.externalRoots.map((item) => normalizePathKey(item?.path)).filter(Boolean)
                    );
                    for (const prevPath of prevPaths) {
                        if (!nextSet.has(normalizePathKey(prevPath))) {
                            pruneTreeStatePrefix(prevPath);
                        }
                    }
                }
                if (res?.success && Array.isArray(res.roots)) {
                    applyLibraryResult(validateLibraryResult(res));
                } else {
                    await refresh();
                }
            } catch (error) {
                showNotice(`清除失效目录失败：${error.message}`, 'error', 4000);
            }
        }

        function promptCreateFile(dirPath, rootKind = 'fixed') {
            const scope = createScopeForRootKind(rootKind);
            const fileTypes = resolveFileTypes();
            const hint = fileTypes?.buildCreatableHint?.(scope)
                || '当前目录支持新建：.md、.markdown、.txt、.html、.htm';
            const defaultName = defaultNewNoteFileName();
            openModalDialog({
                title: '新建文件',
                description: `将在「${baseNameOf(dirPath)}」下创建新文件。${hint}。`,
                inputLabel: '文件名（含扩展名）',
                initialValue: defaultName,
                selectStemOnly: true,
                placeholder: '例如：会议纪要.md 或 备忘.txt',
                confirmLabel: '创建并打开',
                onConfirm: async (rawName) => {
                    const trimmed = String(rawName || '').trim();
                    if (fileTypes?.validateCreatableFileName) {
                        const check = fileTypes.validateCreatableFileName(trimmed, scope);
                        if (!check.ok) {
                            throw new Error(check.error);
                        }
                    } else if (!trimmed) {
                        throw new Error('请输入文件名（包含扩展名）。');
                    }
                    const res = await callLibrary('create-file', {
                        parentDir: dirPath,
                        fileName: trimmed,
                        filterMode: currentFilterMode,
                    });
                    pinnedEmptyDirs.delete(normalizePathKey(dirPath));
                    await refreshDirectory(dirPath, { force: true, openAfter: true });
                    // 先关闭新建弹窗再打开新文档，避免当前文档有未保存修改时
                    // #unsaved-dialog 被同 z-index 的 .scriptorium-dlg-scrim 遮挡卡死。
                    return res?.filePath
                        ? () => openPath(res.filePath)
                        : true;
                },
            });
        }

        function promptCreateDir(dirPath) {
            openModalDialog({
                title: '新建子文件夹',
                description: `将在「${baseNameOf(dirPath)}」下创建新文件夹。`,
                inputLabel: '文件夹名称',
                initialValue: '',
                placeholder: '输入文件夹名称',
                confirmLabel: '创建',
                onConfirm: async (rawName) => {
                    const res = await callLibrary('create-dir', {
                        parentDir: dirPath,
                        dirName: rawName,
                    });
                    if (res?.dirPath) {
                        pinnedEmptyDirs.set(normalizePathKey(res.dirPath), {
                            path: res.dirPath,
                            name: res.name,
                            parentKey: normalizePathKey(dirPath),
                        });
                    }
                    await refreshDirectory(dirPath, { force: true, openAfter: true });
                    return true;
                },
            });
        }

        function migratePathPrefixes(oldDir, newDir) {
            const nextPinned = new Map();
            for (const [k, item] of pinnedEmptyDirs.entries()) {
                if (isSameOrInsidePath(item.path, oldDir)) {
                    const remapped = remapPathPrefix(item.path, oldDir, newDir);
                    const remappedParent = parentDirOf(remapped);
                    nextPinned.set(normalizePathKey(remapped), {
                        path: remapped,
                        name: baseNameOf(remapped),
                        parentKey: normalizePathKey(remappedParent),
                    });
                } else {
                    nextPinned.set(k, item);
                }
            }
            pinnedEmptyDirs.clear();
            for (const [k, v] of nextPinned.entries()) pinnedEmptyDirs.set(k, v);

            const nextCooldown = new Map();
            for (const [k, ts] of localRefreshCooldown.entries()) {
                if (isSameOrInsidePath(k, oldDir)) {
                    nextCooldown.set(normalizePathKey(remapPathPrefix(k, oldDir, newDir)), ts);
                } else {
                    nextCooldown.set(k, ts);
                }
            }
            localRefreshCooldown.clear();
            for (const [k, v] of nextCooldown.entries()) localRefreshCooldown.set(k, v);

            let treeChanged = false;
            const nextExpanded = new Set();
            for (const key of treeState.expandedDirs) {
                if (isSameOrInsidePath(key, oldDir)) {
                    nextExpanded.add(normalizePathKey(remapPathPrefix(key, oldDir, newDir)));
                    treeChanged = true;
                } else {
                    nextExpanded.add(key);
                }
            }
            const nextCollapsed = new Set();
            for (const key of treeState.collapsedRoots) {
                if (isSameOrInsidePath(key, oldDir)) {
                    nextCollapsed.add(normalizePathKey(remapPathPrefix(key, oldDir, newDir)));
                    treeChanged = true;
                } else {
                    nextCollapsed.add(key);
                }
            }
            if (treeChanged) {
                treeState.expandedDirs = nextExpanded;
                treeState.collapsedRoots = nextCollapsed;
                saveTreeState();
            }
        }

        function promptRenameItem(targetPath, isDirectory) {
            const oldName = baseNameOf(targetPath);
            const conflicts = inspectOpenConflicts(targetPath, isDirectory);
            if (conflicts.dirtyDoc) {
                showNotice(
                    `「${conflicts.dirtyDoc.name || oldName}」有未保存修改，请先保存或舍弃后再重命名。`,
                    'warning',
                    4200
                );
                return;
            }
            openModalDialog({
                title: isDirectory ? '重命名文件夹' : '重命名文件',
                description: `当前名称：${oldName}`,
                inputLabel: '新名称',
                initialValue: oldName,
                selectStemOnly: !isDirectory,
                confirmLabel: '重命名',
                onConfirm: async (newName) => {
                    const freshConflicts = inspectOpenConflicts(targetPath, isDirectory);
                    if (freshConflicts.dirtyDoc) {
                        throw new Error(`「${freshConflicts.dirtyDoc.name || oldName}」有未保存修改，无法重命名。`);
                    }
                    await stopWatchersFor(freshConflicts);
                    const res = await callLibrary('rename-item', { oldPath: targetPath, newName });
                    if (res?.unchanged) return true;

                    const parentDir = res?.parentDir || parentDirOf(targetPath);
                    if (isDirectory && res?.newPath) {
                        migratePathPrefixes(targetPath, res.newPath);
                    }
                    await refreshDirectory(parentDir, {
                        force: true,
                        remapExpanded: isDirectory && res?.newPath ? [targetPath, res.newPath] : null,
                    });

                    if (res?.hiddenByFilter) {
                        showNotice('已重命名；在当前目录筛选下已从目录树隐藏。', 'info', 4200);
                    }

                    if (res?.newPath) {
                        const oldOverlayPath = freshConflicts.overlayHit?.filePath;
                        const oldSessionPath = freshConflicts.sessionHit?.filePath;
                        if (oldOverlayPath) {
                            const nextOverlay = isDirectory
                                ? remapPathPrefix(oldOverlayPath, targetPath, res.newPath)
                                : res.newPath;
                            return async () => {
                                if (oldSessionPath) {
                                    await freshConflicts.sessionApi?.showHome?.({ refreshLibrary: false });
                                }
                                await openPath(nextOverlay);
                            };
                        }
                        if (oldSessionPath) {
                            const nextSession = isDirectory
                                ? remapPathPrefix(oldSessionPath, targetPath, res.newPath)
                                : res.newPath;
                            return async () => {
                                if (!/\.(vdocx|md|markdown|vpptx)$/i.test(nextSession)) {
                                    await freshConflicts.sessionApi?.showHome?.({ refreshLibrary: false });
                                }
                                await openPath(nextSession);
                            };
                        }
                        await freshConflicts.sessionApi?.renderRecent?.();
                    }
                    return true;
                },
            });
        }

        function promptTrashItem(targetPath, isDirectory) {
            const label = baseNameOf(targetPath);
            const conflicts = inspectOpenConflicts(targetPath, isDirectory);
            if (conflicts.dirtyDoc) {
                showNotice(
                    `「${conflicts.dirtyDoc.name || label}」有未保存修改，请先保存或舍弃后再移至回收站。`,
                    'warning',
                    4200
                );
                return;
            }
            const remoteNote = isRemotePathHint(targetPath)
                ? '（远端挂载路径可能不支持本地回收站；若失败请在文件管理器中处理。）'
                : '可在系统回收站中找回。';
            openModalDialog({
                title: isDirectory ? '移至回收站（文件夹）' : '移至回收站',
                description: `确定将「${label}」${isDirectory ? '及其全部内容' : ''}移至系统回收站吗？${remoteNote}`,
                inputLabel: null,
                confirmLabel: '移至回收站',
                danger: true,
                onConfirm: async () => {
                    const freshConflicts = inspectOpenConflicts(targetPath, isDirectory);
                    if (freshConflicts.dirtyDoc) {
                        throw new Error(`「${freshConflicts.dirtyDoc.name || label}」有未保存修改，无法删除。`);
                    }
                    await stopWatchersFor(freshConflicts);
                    const res = await callLibrary('trash-item', { targetPath });
                    for (const k of Array.from(pinnedEmptyDirs.keys())) {
                        if (isSameOrInsidePath(k, targetPath)) pinnedEmptyDirs.delete(k);
                    }
                    if (isDirectory) {
                        pruneTreeStatePrefix(targetPath);
                    }
                    const parentDir = res?.parentDir || parentDirOf(targetPath);
                    await refreshDirectory(parentDir, { force: true });

                    if (freshConflicts.overlayHit) {
                        freshConflicts.overlay?.leave?.();
                    }
                    if (freshConflicts.sessionHit) {
                        await freshConflicts.sessionApi?.showHome?.({ refreshLibrary: false });
                    } else {
                        await freshConflicts.sessionApi?.renderRecent?.();
                    }
                    return true;
                },
            });
        }

        function showDirectoryContextMenu(event, dirInfo) {
            if (!hasLibraryOpsSupport() && !dirInfo.isExternalRoot) return;
            const offline = Boolean(dirInfo.offline);
            const items = [];
            if (hasLibraryOpsSupport()) {
                const targetRootKind = dirInfo.rootKind === 'external' || dirInfo.isExternalRoot
                    ? 'external'
                    : 'fixed';
                items.push(
                    {
                        label: '新建文件',
                        disabled: offline,
                        act: () => promptCreateFile(dirInfo.path, targetRootKind),
                    },
                    {
                        label: '新建文件夹',
                        disabled: offline,
                        act: () => promptCreateDir(dirInfo.path),
                    },
                    {
                        label: '刷新此目录',
                        act: () => { void refreshDirectory(dirInfo.path, { force: true }); },
                    }
                );
                if (!dirInfo.isRoot) {
                    items.push(
                        { sep: true },
                        {
                            label: '重命名',
                            disabled: offline,
                            act: () => promptRenameItem(dirInfo.path, true),
                        },
                        {
                            label: '移至回收站',
                            danger: true,
                            disabled: offline,
                            act: () => promptTrashItem(dirInfo.path, true),
                        }
                    );
                }
                items.push(
                    { sep: true },
                    {
                        label: '在文件管理器中打开',
                        act: () => {
                            void callLibrary('reveal-item', { targetPath: dirInfo.path })
                                .catch((err) => showNotice(`打开文件管理器失败：${err.message}`, 'error'));
                        },
                    }
                );
            }
            if (dirInfo.isExternalRoot) {
                if (items.length) items.push({ sep: true });
                items.push(
                    {
                        label: '移除此外部目录',
                        danger: true,
                        act: () => { void removeExternalRoot(dirInfo.rootNode); },
                    }
                );
                if (lastExternalRootsSnapshot.some((r) => r.accessible === false)) {
                    items.push({
                        label: '清除全部失效目录',
                        danger: true,
                        act: () => { void clearInvalidRoots(); },
                    });
                }
            }
            openContextMenu(event, items);
        }

        function showFileContextMenu(event, entry) {
            if (!hasLibraryOpsSupport() || !entry?.path) return;
            const items = [
                {
                    label: '重命名',
                    act: () => promptRenameItem(entry.path, false),
                },
                {
                    label: '移至回收站',
                    danger: true,
                    act: () => promptTrashItem(entry.path, false),
                },
                { sep: true },
                {
                    label: '在文件管理器中打开',
                    act: () => {
                        void callLibrary('reveal-item', { targetPath: entry.path })
                            .catch((err) => showNotice(`打开文件管理器失败：${err.message}`, 'error'));
                    },
                },
            ];
            openContextMenu(event, items);
        }

        function renderEntries(entries = [], rootMeta = {}, expandedKeys = treeState.expandedDirs) {
            const fragment = documentRef.createDocumentFragment();
            const currentPath = currentActiveFilePath();
            entries.forEach((entry) => {
                if (entry.type === 'directory') {
                    const details = documentRef.createElement('details');
                    details.className = 'library-directory';
                    if (entry.path) details.dataset.dirPath = entry.path;
                    if (rootMeta.rootKind) details.dataset.rootKind = rootMeta.rootKind;
                    if (rootMeta.rootId) details.dataset.rootId = rootMeta.rootId;

                    const dirKey = normalizePathKey(entry.path);
                    const shouldOpen = Boolean(expandedKeys?.has?.(dirKey));
                    details.open = shouldOpen;
                    bindDirectoryToggle(details, shouldOpen);

                    const summary = documentRef.createElement('summary');
                    summary.className = 'library-directory-summary';
                    summary.appendChild(createChevron(documentRef));

                    if (entry.path) {
                        summary.addEventListener('contextmenu', (event) => {
                            showDirectoryContextMenu(event, {
                                path: entry.path,
                                isRoot: false,
                                isExternalRoot: false,
                                rootKind: rootMeta.rootKind === 'external' ? 'external' : 'fixed',
                                offline: false,
                            });
                        });
                    }

                    const name = documentRef.createElement('span');
                    name.className = 'library-node-name';
                    name.textContent = entry.name;
                    const count = documentRef.createElement('span');
                    count.className = 'library-directory-count';
                    count.textContent = String(countFiles(entry.children));
                    summary.append(name, count);

                    const children = documentRef.createElement('div');
                    children.className = 'library-children';
                    if (entry.children?.length) {
                        children.appendChild(renderEntries(entry.children, rootMeta, expandedKeys));
                    } else if (entry.pinnedEmpty) {
                        const tip = documentRef.createElement('div');
                        tip.className = 'library-root-empty';
                        tip.textContent = '文件夹为空，可右键新建文件。';
                        children.appendChild(tip);
                    }
                    details.append(summary, children);
                    fragment.appendChild(details);
                    return;
                }
                if (entry.type !== 'file') return;

                const button = documentRef.createElement('button');
                button.type = 'button';
                button.className = 'library-file';
                button.dataset.extension = entry.extension;
                button.dataset.path = entry.path;
                if (currentPath && entry.path === currentPath) {
                    button.classList.add('is-active');
                }
                button.title = entry.path;
                button.setAttribute('role', 'treeitem');

                const badge = documentRef.createElement('span');
                badge.className = 'library-file-badge';
                const extension = String(entry.extension || 'FILE').toUpperCase();
                badge.textContent = extension.replace(/^\./, '') === 'EXCALIDRAW' ? 'BOARD' : extension;

                const copy = documentRef.createElement('span');
                copy.className = 'library-file-copy';
                const name = documentRef.createElement('strong');
                name.textContent = entry.name;
                const metadata = documentRef.createElement('small');
                metadata.textContent = formatFileSize(entry.size);
                copy.append(name, metadata);
                button.append(badge, copy);
                button.addEventListener('click', () => openPath(entry.path));
                button.addEventListener('contextmenu', (event) => showFileContextMenu(event, entry));
                fragment.appendChild(button);
            });
            return fragment;
        }

        function renderRoot(rootNode, index) {
            const isExternal = Boolean(rootNode.external);
            const isOffline = isExternal && rootNode.accessible === false;
            const rootKind = isExternal ? 'external' : 'fixed';
            const details = documentRef.createElement('details');
            details.className = isExternal
                ? `library-root library-root--external${isOffline ? ' library-root--offline' : ''}`
                : 'library-root';
            if (rootNode.path) details.dataset.dirPath = rootNode.path;
            details.dataset.rootKind = rootKind;
            details.dataset.rootId = rootNode.id;
            details.dataset.offline = isOffline ? '1' : '0';
            details.dataset.baseDescription = String(rootNode.description || '');
            const initialOpen = !treeState.collapsedRoots.has(rootKeyForNode(rootNode));
            details.open = initialOpen;
            bindDirectoryToggle(details, initialOpen);

            const summary = documentRef.createElement('summary');
            summary.className = 'library-root-summary';
            summary.setAttribute('role', 'treeitem');
            summary.setAttribute('aria-level', '1');
            summary.addEventListener('contextmenu', (event) => {
                showDirectoryContextMenu(event, {
                    path: rootNode.path,
                    isRoot: true,
                    isExternalRoot: isExternal,
                    offline: details.dataset.offline === '1',
                    rootNode,
                });
            });

            const icon = documentRef.createElement('span');
            icon.className = 'library-root-icon';
            icon.textContent = isExternal
                ? 'E'
                : (rootIcons[rootNode.id] || String(index + 1));

            const copy = documentRef.createElement('span');
            copy.className = 'library-root-copy';
            const label = documentRef.createElement('strong');
            label.textContent = rootNode.label;
            const description = documentRef.createElement('small');
            description.textContent = isOffline
                ? (rootNode.description || `${rootNode.path} · 暂不可达`)
                : `${rootNode.description || ''} · ${countFiles(rootNode.children)} 个文件`;
            copy.append(label, description);

            if (isExternal) {
                const removeBtn = documentRef.createElement('button');
                removeBtn.type = 'button';
                removeBtn.className = 'library-root-remove';
                removeBtn.title = '从左侧导航移除该外部目录（不删除磁盘文件）';
                removeBtn.setAttribute('aria-label', `移除外部目录 ${rootNode.label}`);
                removeBtn.textContent = '×';
                removeBtn.addEventListener('click', (event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    void removeExternalRoot(rootNode);
                });
                summary.append(icon, copy, removeBtn, createChevron(documentRef));
            } else {
                summary.append(icon, copy, createChevron(documentRef));
            }

            const children = documentRef.createElement('div');
            children.className = 'library-children';
            const meta = { rootKind, rootId: rootNode.id };
            if (isOffline) {
                const empty = documentRef.createElement('div');
                empty.className = 'library-root-empty';
                empty.textContent = '路径暂不可达（如远端设备未开机），恢复后点击刷新重试。';
                children.appendChild(empty);
            } else if (rootNode.children.length) {
                children.appendChild(renderEntries(rootNode.children, meta, treeState.expandedDirs));
            } else {
                const empty = documentRef.createElement('div');
                empty.className = 'library-root-empty';
                empty.textContent = isExternal
                    ? '当前筛选条件下暂无匹配文档。'
                    : '目录为空。保存或放入支持的文件后刷新。';
                children.appendChild(empty);
            }
            details.append(summary, children);
            return details;
        }

        function applyLibraryResult(result) {
            const host = elements['document-library-tree'];
            if (!host) return;
            syncFilterButton(result.filterMode);
            const nodes = result.roots.map((item, idx) => renderRoot(item, idx));
            const externalRoots = Array.isArray(result.externalRoots) ? result.externalRoots : [];
            lastExternalRootsSnapshot = externalRoots;
            if (hasExternalSupport() || externalRoots.length) {
                const divider = documentRef.createElement('div');
                divider.className = 'library-section-divider';
                divider.textContent = '外部目录';
                nodes.push(divider);
                if (externalRoots.length) {
                    nodes.push(...externalRoots.map((item, idx) => renderRoot(item, idx)));
                } else {
                    const tip = documentRef.createElement('div');
                    tip.className = 'library-external-empty';
                    tip.textContent = '暂无挂载目录。点击上方 ＋ 添加，或把文件夹直接拖进窗口。';
                    nodes.push(tip);
                }
            }
            host.replaceChildren(...nodes);
            syncActiveFileHighlight();
        }

        async function refresh() {
            if (disposed) return false;
            const host = elements['document-library-tree'];
            const refreshButton = elements['library-refresh-btn'];
            if (!host) return false;
            pinnedEmptyDirs.clear();
            localRefreshCooldown.clear();
            if (refreshButton) refreshButton.disabled = true;
            host.setAttribute('aria-busy', 'true');
            try {
                const result = validateLibraryResult(
                    await persistencePort.listDocumentLibrary()
                );
                applyLibraryResult(result);
                return true;
            } catch (error) {
                const failure = documentRef.createElement('div');
                failure.className = 'library-error';
                failure.setAttribute('role', 'alert');
                failure.textContent = `文档目录读取失败：${error.message}`;
                host.replaceChildren(failure);
                return false;
            } finally {
                host.removeAttribute('aria-busy');
                if (refreshButton) refreshButton.disabled = false;
            }
        }

        async function handleAddDirectory() {
            if (disposed || !hasExternalSupport()) return;
            try {
                const res = await callLibrary('add-external-root');
                if (!res || res.canceled) return;
                if (res.success && Array.isArray(res.roots)) {
                    applyLibraryResult(validateLibraryResult(res));
                } else {
                    await refresh();
                }
                if (res.firstFilePath) {
                    await openPath(res.firstFilePath);
                } else {
                    showNotice('已挂载目录，当前筛选下暂无匹配文档。', 'info', 2600);
                }
            } catch (error) {
                showNotice(`添加目录失败：${error.message}`, 'error', 4000);
            }
        }

        async function handleToggleFilter() {
            if (disposed || !hasExternalSupport()) return;
            const nextMode = currentFilterMode === 'markdown' ? 'all-docs' : 'markdown';
            try {
                const res = await callLibrary('set-filter-mode', { filterMode: nextMode });
                if (res?.success && Array.isArray(res.roots)) {
                    applyLibraryResult(validateLibraryResult(res));
                } else {
                    await refresh();
                }
            } catch (error) {
                showNotice(`切换筛选失败：${error.message}`, 'error', 4000);
            }
        }

        function bind() {
            if (bound || disposed) return false;
            bound = true;
            const refreshButton = elements['library-refresh-btn'];
            if (refreshButton) {
                refreshListener = () => void refresh();
                refreshButton.addEventListener('click', refreshListener);
            }
            const addButton = elements['library-add-btn'];
            if (addButton) {
                addListener = () => void handleAddDirectory();
                addButton.addEventListener('click', addListener);
            }
            const filterButton = elements['library-filter-btn'];
            if (filterButton) {
                filterListener = () => void handleToggleFilter();
                filterButton.addEventListener('click', filterListener);
            }
            if (windowRef?.addEventListener) {
                dropListener = () => { void refresh(); };
                windowRef.addEventListener('scriptorium:library-updated', dropListener);
                dirChangedListener = (event) => {
                    const targetDir = event?.detail?.dirPath;
                    if (targetDir) void refreshDirectory(targetDir, { force: true });
                };
                windowRef.addEventListener('scriptorium:library-directory-changed', dirChangedListener);
            }
            if (context.documentPort?.subscribe) {
                if (context.documentPort.subscribe.length >= 2) {
                    docSubscriptionDisposer = context.documentPort.subscribe('*', () => syncActiveFileHighlight());
                } else {
                    docSubscriptionDisposer = context.documentPort.subscribe(() => syncActiveFileHighlight());
                }
            } else if (windowRef?.ScriptoriumFileSession?.subscribe) {
                docSubscriptionDisposer = windowRef.ScriptoriumFileSession.subscribe(() => syncActiveFileHighlight());
            }
            if (windowRef?.ScriptoriumFileViews?.on) {
                fileViewListener = windowRef.ScriptoriumFileViews.on('document', () => syncActiveFileHighlight());
            }
            return true;
        }

        function dispose() {
            if (disposed) return;
            closeFallbackMenu();
            closeActiveDialog();
            if (refreshListener && elements['library-refresh-btn']) {
                elements['library-refresh-btn'].removeEventListener('click', refreshListener);
            }
            if (addListener && elements['library-add-btn']) {
                elements['library-add-btn'].removeEventListener('click', addListener);
            }
            if (filterListener && elements['library-filter-btn']) {
                elements['library-filter-btn'].removeEventListener('click', filterListener);
            }
            if (dropListener && windowRef?.removeEventListener) {
                windowRef.removeEventListener('scriptorium:library-updated', dropListener);
            }
            if (dirChangedListener && windowRef?.removeEventListener) {
                windowRef.removeEventListener('scriptorium:library-directory-changed', dirChangedListener);
            }
            docSubscriptionDisposer?.();
            fileViewListener?.();
            refreshListener = null;
            addListener = null;
            filterListener = null;
            dropListener = null;
            dirChangedListener = null;
            docSubscriptionDisposer = null;
            fileViewListener = null;
            bound = false;
            disposed = true;
        }

        return Object.freeze({
            setElements,
            refresh,
            refreshDirectory,
            bind,
            dispose,
        });
    }

    return Object.freeze({
        ROOT_ICONS,
        formatFileSize,
        countFiles,
        validateLibraryResult,
        createLibraryController,
    });
});
