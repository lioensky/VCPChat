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
        let docSubscriptionDisposer = null;
        let fileViewListener = null;
        let contextMenuElement = null;
        let menuDismissListener = null;
        let menuKeyListener = null;
        let currentFilterMode = 'markdown';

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
            return windowRef?.scriptoriumAPI?.library?.(cmd, payload);
        };

        const hasExternalSupport = () => Boolean(
            persistencePort.addExternalLibraryRoot || windowRef?.scriptoriumAPI?.library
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

        function syncFilterButton(mode) {
            currentFilterMode = mode === 'all-docs' ? 'all-docs' : 'markdown';
            const btn = elements['library-filter-btn'];
            if (!btn) return;
            const mdOnly = currentFilterMode === 'markdown';
            btn.setAttribute('aria-pressed', String(mdOnly));
            btn.textContent = mdOnly ? '仅 MD' : '全部文档';
            btn.title = mdOnly
                ? '外部目录当前仅显示 Markdown；点击切换为全部可读文档'
                : '外部目录当前显示全部可读文档；点击切回仅 Markdown';
        }

        function closeContextMenu() {
            if (contextMenuElement) {
                contextMenuElement.remove();
                contextMenuElement = null;
            }
            if (menuDismissListener) {
                documentRef.removeEventListener('pointerdown', menuDismissListener, true);
                menuDismissListener = null;
            }
            if (menuKeyListener) {
                documentRef.removeEventListener('keydown', menuKeyListener, true);
                menuKeyListener = null;
            }
        }

        async function removeExternalRoot(rootNode) {
            if (disposed || !rootNode?.path || !hasExternalSupport()) return;
            try {
                const res = await callLibrary('remove-external-root', {
                    path: rootNode.path,
                    activeFilePath: currentActiveFilePath(),
                });
                if (res?.success && Array.isArray(res.roots)) {
                    applyLibraryResult(validateLibraryResult(res));
                } else {
                    await refresh();
                }
            } catch (error) {
                context.notificationPort?.show?.(`移除目录失败：${error.message}`, 'error', 4000);
            }
        }

        async function clearInvalidRoots() {
            if (disposed || !hasExternalSupport()) return;
            try {
                const res = await callLibrary('clear-invalid-roots');
                if (res?.success && Array.isArray(res.roots)) {
                    applyLibraryResult(validateLibraryResult(res));
                } else {
                    await refresh();
                }
            } catch (error) {
                context.notificationPort?.show?.(`清除失效目录失败：${error.message}`, 'error', 4000);
            }
        }

        function showRootContextMenu(event, rootNode, allExternalRoots = []) {
            event.preventDefault();
            event.stopPropagation();
            closeContextMenu();
            if (!rootNode?.external) return;

            const menu = documentRef.createElement('div');
            menu.className = 'library-context-menu';
            menu.setAttribute('role', 'menu');

            const refreshItem = documentRef.createElement('button');
            refreshItem.type = 'button';
            refreshItem.setAttribute('role', 'menuitem');
            refreshItem.textContent = '刷新文档目录';
            refreshItem.addEventListener('click', () => {
                closeContextMenu();
                void refresh();
            });

            const removeItem = documentRef.createElement('button');
            removeItem.type = 'button';
            removeItem.className = 'danger';
            removeItem.setAttribute('role', 'menuitem');
            removeItem.textContent = '移除此外部目录';
            removeItem.addEventListener('click', () => {
                closeContextMenu();
                void removeExternalRoot(rootNode);
            });

            menu.append(refreshItem, removeItem);
            if (allExternalRoots.some((item) => item.accessible === false)) {
                const clearItem = documentRef.createElement('button');
                clearItem.type = 'button';
                clearItem.className = 'danger';
                clearItem.setAttribute('role', 'menuitem');
                clearItem.textContent = '清除全部失效目录';
                clearItem.addEventListener('click', () => {
                    closeContextMenu();
                    void clearInvalidRoots();
                });
                menu.append(clearItem);
            }

            documentRef.body.append(menu);
            const left = Math.max(8, Math.min(Number(event.clientX) || 16, (windowRef?.innerWidth || 900) - 180));
            const top = Math.max(8, Math.min(Number(event.clientY) || 16, (windowRef?.innerHeight || 700) - 120));
            menu.style.left = `${left}px`;
            menu.style.top = `${top}px`;
            contextMenuElement = menu;

            menuDismissListener = (pointerEvent) => {
                if (!menu.contains(pointerEvent.target)) closeContextMenu();
            };
            menuKeyListener = (keyEvent) => {
                if (keyEvent.key === 'Escape') closeContextMenu();
            };
            documentRef.addEventListener('pointerdown', menuDismissListener, true);
            documentRef.addEventListener('keydown', menuKeyListener, true);
        }

        function renderEntries(entries = []) {
            const fragment = documentRef.createDocumentFragment();
            const currentPath = currentActiveFilePath();
            entries.forEach((entry) => {
                if (entry.type === 'directory') {
                    const details = documentRef.createElement('details');
                    details.className = 'library-directory';
                    const summary = documentRef.createElement('summary');
                    summary.className = 'library-directory-summary';
                    summary.appendChild(createChevron(documentRef));

                    const name = documentRef.createElement('span');
                    name.className = 'library-node-name';
                    name.textContent = entry.name;
                    const count = documentRef.createElement('span');
                    count.className = 'library-directory-count';
                    count.textContent = String(countFiles(entry.children));
                    summary.append(name, count);

                    const children = documentRef.createElement('div');
                    children.className = 'library-children';
                    children.appendChild(renderEntries(entry.children));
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
                fragment.appendChild(button);
            });
            return fragment;
        }

        function renderRoot(rootNode, index, allExternalRoots = []) {
            const isExternal = Boolean(rootNode.external);
            const isOffline = isExternal && rootNode.accessible === false;
            const details = documentRef.createElement('details');
            details.className = isExternal
                ? `library-root library-root--external${isOffline ? ' library-root--offline' : ''}`
                : 'library-root';
            details.open = true;

            const summary = documentRef.createElement('summary');
            summary.className = 'library-root-summary';
            summary.setAttribute('role', 'treeitem');
            summary.setAttribute('aria-level', '1');
            if (isExternal) {
                summary.addEventListener('contextmenu', (event) => showRootContextMenu(event, rootNode, allExternalRoots));
            }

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
            if (isOffline) {
                const empty = documentRef.createElement('div');
                empty.className = 'library-root-empty';
                empty.textContent = '路径暂不可达（如远端设备未开机），恢复后点击刷新重试。';
                children.appendChild(empty);
            } else if (rootNode.children.length) {
                children.appendChild(renderEntries(rootNode.children));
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
            if (hasExternalSupport() || externalRoots.length) {
                const divider = documentRef.createElement('div');
                divider.className = 'library-section-divider';
                divider.textContent = '外部目录';
                nodes.push(divider);
                if (externalRoots.length) {
                    nodes.push(...externalRoots.map((item, idx) => renderRoot(item, idx, externalRoots)));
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
                    context.notificationPort?.show?.('已挂载目录，当前筛选下暂无匹配文档。', 'info', 2600);
                }
            } catch (error) {
                context.notificationPort?.show?.(`添加目录失败：${error.message}`, 'error', 4000);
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
                context.notificationPort?.show?.(`切换筛选失败：${error.message}`, 'error', 4000);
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
            }
            if (context.documentPort?.subscribe) {
                docSubscriptionDisposer = context.documentPort.subscribe(() => syncActiveFileHighlight());
            }
            if (windowRef?.ScriptoriumFileViews?.on) {
                fileViewListener = windowRef.ScriptoriumFileViews.on('document', () => syncActiveFileHighlight());
            }
            return true;
        }

        function dispose() {
            if (disposed) return;
            closeContextMenu();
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
            docSubscriptionDisposer?.();
            fileViewListener?.();
            refreshListener = null;
            addListener = null;
            filterListener = null;
            dropListener = null;
            docSubscriptionDisposer = null;
            fileViewListener = null;
            bound = false;
            disposed = true;
        }

        return Object.freeze({
            setElements,
            refresh,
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
