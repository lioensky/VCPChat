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
        result.roots.forEach((root) => {
            if (!root || typeof root.id !== 'string'
                || typeof root.label !== 'string'
                || !Array.isArray(root.children)) {
                throw new Error('文档目录包含无效根节点。');
            }
        });
        const externalRoots = Array.isArray(result.externalRoots)
            ? result.externalRoots.filter((root) =>
                root && typeof root.id === 'string'
                && typeof root.label === 'string'
                && Array.isArray(root.children)
            )
            : [];
        return {
            ...result,
            externalRoots,
            filterMode: result.filterMode === 'all-docs' ? 'all-docs' : 'markdown',
        };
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
        const documentPort = context.documentPort || null;
        const notificationPort = context.notificationPort || null;
        const documentRef = context.document
            || (typeof document !== 'undefined' ? document : null);
        const windowRef = context.window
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
        let outlineTabListener = null;
        let libraryTabListener = null;
        let windowDropListener = null;
        let homeClassObserver = null;
        let docSubscriptionDisposer = null;
        let contextMenuElement = null;
        let menuDismissListener = null;
        let menuKeyListener = null;
        let currentFilterMode = 'markdown';
        let activeSidebarTab = documentRef?.body?.classList?.contains?.('home-state') ? 'library' : 'outline';
        let hasRenderedTree = false;
        let lastDropUpdatedAt = 0;

        function setElements(nextElements) {
            elements = nextElements || {};
        }

        function currentActiveFilePath() {
            return String(documentPort?.status?.()?.currentPath || '');
        }

        function syncActiveFileHighlight() {
            const host = elements['document-library-tree'];
            if (!host?.querySelectorAll) return;
            const currentPath = currentActiveFilePath();
            host.querySelectorAll('.library-file').forEach((button) => {
                const matched = Boolean(currentPath && button.dataset.path === currentPath);
                button.classList.toggle('is-active', matched);
            });
        }

        function setSidebarTab(tab) {
            activeSidebarTab = tab === 'library' ? 'library' : 'outline';
            const panel = elements['outline-panel'];
            if (panel?.dataset) {
                panel.dataset.sidebarTab = activeSidebarTab;
            }
            const outlineBtn = elements['sidebar-tab-outline'];
            const libraryBtn = elements['sidebar-tab-library'];
            if (outlineBtn) {
                outlineBtn.classList.toggle('is-active', activeSidebarTab === 'outline');
                outlineBtn.setAttribute('aria-selected', String(activeSidebarTab === 'outline'));
            }
            if (libraryBtn) {
                libraryBtn.classList.toggle('is-active', activeSidebarTab === 'library');
                libraryBtn.setAttribute('aria-selected', String(activeSidebarTab === 'library'));
            }
        }

        function syncFilterButton(mode) {
            currentFilterMode = mode === 'all-docs' ? 'all-docs' : 'markdown';
            const btn = elements['library-filter-btn'];
            if (!btn) return;
            const isMarkdownOnly = currentFilterMode === 'markdown';
            btn.textContent = isMarkdownOnly ? '仅 MD' : '全部文档';
            btn.setAttribute('aria-pressed', String(isMarkdownOnly));
        }

        function closeContextMenu() {
            if (contextMenuElement) {
                contextMenuElement.remove();
                contextMenuElement = null;
            }
            if (menuDismissListener && documentRef) {
                documentRef.removeEventListener('pointerdown', menuDismissListener, true);
                menuDismissListener = null;
            }
            if (menuKeyListener && documentRef) {
                documentRef.removeEventListener('keydown', menuKeyListener, true);
                menuKeyListener = null;
            }
        }

        async function removeExternalRoot(rootNode) {
            if (!rootNode?.path || !persistencePort.removeExternalLibraryRoot) return;
            closeContextMenu();
            try {
                const res = await persistencePort.removeExternalLibraryRoot(rootNode.path);
                if (res?.success) {
                    applyLibraryResult(validateLibraryResult(res));
                } else {
                    await refresh();
                }
                notificationPort?.show?.(`已移出目录：${rootNode.label}`, 'info', 2200);
            } catch (error) {
                notificationPort?.show?.(`移出目录失败：${error.message}`, 'error', 3500);
            }
        }

        function openRootContextMenu(event, rootNode) {
            closeContextMenu();
            if (!documentRef.body) return;
            const menu = documentRef.createElement('div');
            menu.className = 'library-context-menu';
            menu.setAttribute('role', 'menu');

            const refreshItem = documentRef.createElement('button');
            refreshItem.type = 'button';
            refreshItem.textContent = '刷新目录';
            refreshItem.addEventListener('click', () => {
                closeContextMenu();
                void refresh();
            });

            const removeItem = documentRef.createElement('button');
            removeItem.type = 'button';
            removeItem.className = 'danger';
            removeItem.textContent = '移出列表（不删本地文件）';
            removeItem.addEventListener('click', () => {
                void removeExternalRoot(rootNode);
            });

            menu.append(refreshItem, removeItem);
            documentRef.body.append(menu);
            const left = Math.max(8, Math.min(Number(event.clientX) || 16, (windowRef?.innerWidth || 900) - 180));
            const top = Math.max(8, Math.min(Number(event.clientY) || 16, (windowRef?.innerHeight || 700) - 96));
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

        function openFromTree(entryPath) {
            const inHome = Boolean(documentRef?.body?.classList?.contains?.('home-state'));
            if (!inHome && activeSidebarTab === 'library') {
                setSidebarTab('library');
            } else {
                setSidebarTab('outline');
            }
            return openPath(entryPath);
        }

        function renderEntries(entries = [], options = {}) {
            const isExternal = Boolean(options.isExternal);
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
                    children.appendChild(renderEntries(entry.children, { isExternal }));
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
                button.addEventListener('click', () => openFromTree(entry.path, isExternal));
                fragment.appendChild(button);
            });
            return fragment;
        }

        function renderRoot(rootNode, index) {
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
                summary.title = `${rootNode.path}（右键可刷新或移出）`;
                summary.addEventListener('contextmenu', (event) => {
                    event.preventDefault();
                    openRootContextMenu(event, rootNode);
                });
            }

            const icon = documentRef.createElement('span');
            icon.className = 'library-root-icon';
            icon.textContent = isExternal
                ? 'F'
                : (rootIcons[rootNode.id] || String(index + 1));

            const copy = documentRef.createElement('span');
            copy.className = 'library-root-copy';
            const label = documentRef.createElement('strong');
            label.textContent = rootNode.label;
            const description = documentRef.createElement('small');
            if (isOffline) {
                description.textContent = `${rootNode.path} · 路径暂不可达`;
            } else {
                const suffix = rootNode.truncated ? '（已达显示上限）' : '';
                description.textContent = `${rootNode.description || ''} · ${
                    countFiles(rootNode.children)
                } 个文件${suffix}`;
            }
            copy.append(label, description);

            if (isExternal) {
                const removeBtn = documentRef.createElement('button');
                removeBtn.type = 'button';
                removeBtn.className = 'library-root-remove';
                removeBtn.textContent = '×';
                removeBtn.title = '移出左侧目录（不删除本地文件）';
                removeBtn.setAttribute('aria-label', `移出目录 ${rootNode.label}`);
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
                children.appendChild(renderEntries(rootNode.children, { isExternal }));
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
            const nodes = result.roots.map(renderRoot);
            if (persistencePort.addExternalLibraryRoot || result.externalRoots.length) {
                const divider = documentRef.createElement('div');
                divider.className = 'library-section-divider';
                divider.textContent = '外部目录';
                nodes.push(divider);
                if (result.externalRoots.length) {
                    nodes.push(...result.externalRoots.map((r, i) => renderRoot(r, i)));
                } else {
                    const tip = documentRef.createElement('div');
                    tip.className = 'library-external-empty';
                    tip.textContent = '暂无挂载目录。点击上方 ＋ 添加，或把文件夹直接拖进窗口。';
                    nodes.push(tip);
                }
            }
            host.replaceChildren(...nodes);
            hasRenderedTree = true;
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
            if (disposed || !persistencePort.addExternalLibraryRoot) return;
            try {
                const res = await persistencePort.addExternalLibraryRoot();
                if (!res || res.canceled) return;
                if (res.success && Array.isArray(res.roots)) {
                    applyLibraryResult(validateLibraryResult(res));
                } else {
                    await refresh();
                }
                if (res.firstFilePath) {
                    setSidebarTab('library');
                    await openPath(res.firstFilePath);
                } else {
                    notificationPort?.show?.('已挂载目录，当前筛选下暂无匹配文档。', 'info', 2600);
                }
            } catch (error) {
                notificationPort?.show?.(`添加目录失败：${error.message}`, 'error', 4000);
            }
        }

        async function handleToggleFilter() {
            if (disposed || !persistencePort.setLibraryFilterMode) return;
            const nextMode = currentFilterMode === 'markdown' ? 'all-docs' : 'markdown';
            try {
                const res = await persistencePort.setLibraryFilterMode(nextMode);
                if (res?.success) {
                    applyLibraryResult(validateLibraryResult(res));
                }
            } catch (error) {
                notificationPort?.show?.(`切换筛选失败：${error.message}`, 'error', 3000);
            }
        }

        function bind() {
            if (bound || disposed) return;
            const refreshButton = elements['library-refresh-btn'];
            if (refreshButton) {
                refreshListener = () => refresh();
                refreshButton.addEventListener('click', refreshListener);
            }
            const addButton = elements['library-add-btn'];
            if (addButton) {
                addListener = () => handleAddDirectory();
                addButton.addEventListener('click', addListener);
            }
            const filterButton = elements['library-filter-btn'];
            if (filterButton) {
                filterListener = () => handleToggleFilter();
                filterButton.addEventListener('click', filterListener);
            }
            const tabOutline = elements['sidebar-tab-outline'];
            if (tabOutline) {
                outlineTabListener = () => setSidebarTab('outline');
                tabOutline.addEventListener('click', outlineTabListener);
            }
            const tabLibrary = elements['sidebar-tab-library'];
            if (tabLibrary) {
                libraryTabListener = () => {
                    setSidebarTab('library');
                    if (!hasRenderedTree) void refresh();
                };
                tabLibrary.addEventListener('click', libraryTabListener);
            }
            if (windowRef?.addEventListener) {
                windowDropListener = () => {
                    lastDropUpdatedAt = Date.now();
                    setSidebarTab('library');
                    void refresh();
                };
                windowRef.addEventListener('scriptorium:library-updated', windowDropListener);
            }
            if (typeof documentPort?.subscribe === 'function') {
                docSubscriptionDisposer = documentPort.subscribe('*', () => {
                    syncActiveFileHighlight();
                });
            }
            if (typeof windowRef?.MutationObserver === 'function' && documentRef?.body) {
                let wasPureHome = Boolean(
                    documentRef.body.classList?.contains?.('home-state')
                    && !documentRef.body.classList?.contains?.('scriptorium-file-view-open')
                );
                homeClassObserver = new windowRef.MutationObserver(() => {
                    const isPureHome = Boolean(
                        documentRef.body.classList?.contains?.('home-state')
                        && !documentRef.body.classList?.contains?.('scriptorium-file-view-open')
                    );
                    if (isPureHome && !wasPureHome) {
                        setSidebarTab('library');
                    } else if (!isPureHome && wasPureHome && Date.now() - lastDropUpdatedAt > 1500) {
                        setSidebarTab('outline');
                    }
                    wasPureHome = isPureHome;
                });
                homeClassObserver.observe(documentRef.body, {
                    attributes: true,
                    attributeFilter: ['class'],
                });
            }
            setSidebarTab(activeSidebarTab);
            bound = true;
        }

        function dispose() {
            if (disposed) return;
            closeContextMenu();
            if (refreshListener) {
                elements['library-refresh-btn']?.removeEventListener('click', refreshListener);
            }
            if (addListener) {
                elements['library-add-btn']?.removeEventListener('click', addListener);
            }
            if (filterListener) {
                elements['library-filter-btn']?.removeEventListener('click', filterListener);
            }
            if (outlineTabListener) {
                elements['sidebar-tab-outline']?.removeEventListener('click', outlineTabListener);
            }
            if (libraryTabListener) {
                elements['sidebar-tab-library']?.removeEventListener('click', libraryTabListener);
            }
            if (windowDropListener && windowRef?.removeEventListener) {
                windowRef.removeEventListener('scriptorium:library-updated', windowDropListener);
            }
            docSubscriptionDisposer?.();
            docSubscriptionDisposer = null;
            homeClassObserver?.disconnect?.();
            homeClassObserver = null;
            refreshListener = null;
            addListener = null;
            filterListener = null;
            outlineTabListener = null;
            libraryTabListener = null;
            windowDropListener = null;
            bound = false;
            disposed = true;
        }

        return Object.freeze({
            setElements,
            setSidebarTab,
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