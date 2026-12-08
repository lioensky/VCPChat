'use strict';

(() => {
    const nativeApi = window.scriptoriumAPI;
    const core = window.VDocCore;
    const containerModule = window.VDocContainer;
    const hybridCompiler = window.VDocHybridCompiler;
    const styleLibrary = window.VDocStyleLibrary;
    const pagination = window.VDocPagination;

    const requiredModules = {
        nativeApi,
        core,
        containerModule,
        hybridCompiler,
        styleLibrary,
        pagination,
        settings: window.ScriptoriumSettings,
        documentStore: window.ScriptoriumDocumentStore,
        flowAdapter: window.ScriptoriumFlowAdapter,
        deckAdapter: window.ScriptoriumDeckAdapter,
        selection: window.ScriptoriumDomSelection,
        flowEditor: window.ScriptoriumFlowEditor,
        deckEditor: window.ScriptoriumDeckEditor,
        formatting: window.ScriptoriumFormatting,
        primitives: window.ScriptoriumRenderPrimitives,
        svgAssetLibrary: window.VDocSvgAssetLibrary,
        svgAssets: window.ScriptoriumSvgAssets,
        renderedText: window.ScriptoriumRenderedText,
        flowRenderer: window.ScriptoriumFlowRenderer,
        deckRenderer: window.ScriptoriumDeckRenderer,
        renderCoordinator: window.ScriptoriumRenderCoordinator,
        history: window.ScriptoriumEditHistory,
        flowExport: window.ScriptoriumFlowExport,
        deckExport: window.ScriptoriumDeckExport,
        exportController: window.ScriptoriumExport,
        media: window.ScriptoriumMedia,
        find: window.ScriptoriumFind,
        navigation: window.ScriptoriumNavigation,
        styleUi: window.ScriptoriumStyleUi,
        lineageStore: window.ScriptoriumLineageStore,
        lineageUi: window.ScriptoriumLineageUi,
        prDiff: window.ScriptoriumPrDiff,
        agentPort: window.ScriptoriumAgentPort,
        runtime: window.ScriptoriumRuntime,
        networkFonts: window.ScriptoriumNetworkFonts,
        sourceEditor: window.ScriptoriumSourceEditor,
        library: window.ScriptoriumLibrary,
        session: window.ScriptoriumSession,
        shell: window.ScriptoriumShell,
    };

    const missing = Object.entries(requiredModules)
        .filter(([, value]) => !value)
        .map(([name]) => name);
    if (missing.length) {
        throw new Error(
            `Scriptorium modules are unavailable: ${missing.join(', ')}`
        );
    }

    if (window.VCPTextZoom) {
        [
            ['svg-asset-description-input', '资产内容描述', 'prose'],
            ['svg-asset-source-input', '资产 SVG 源码', 'code'],
            ['object-description-input', '对象内容描述', 'prose'],
            ['object-svg-source-input', '对象 SVG 源码', 'code'],
            ['object-css-source-input', '对象附加 CSS', 'code'],
            ['pr-review-receipt', 'PR 审阅回执', 'prose'],
        ].forEach(([id, title, mode]) => {
            const el = document.getElementById(id);
            if (el) {
                window.VCPTextZoom.attach(el, { placement: 'corner', title, mode });
            }
        });
    }

    // 网页、PDF、表格、文本等由文件视图打开（scriptorium-file-views.js）：主进程对这些文件返回 kind 'web-page' 或 'overlay'，
    // 这里交给对应视图，后面的文档保持不动。打开的是文档、而上面的视图有未保存的修改时，先询问；选择留在此处则不打开。
    const openedByFileView = async (result) => {
        const views = window.ScriptoriumFileViews;
        if (!views || !result?.success) return false;
        if (result.kind !== 'web-page' && result.kind !== 'overlay') return !await views.settle(result.filePath);
        if (result.asText) window.ScriptoriumFileTypes?.markText(result.filePath);
        await views.routeOverlay(result.filePath);
        return true;
    };
    const persistencePort = Object.freeze({
        chooseOpen: async () => {
            const result = await nativeApi.chooseOpen();
            return await openedByFileView(result) ? { success: false } : result;
        },
        chooseImport: () => nativeApi.chooseImport(),
        readPath: async (path) => {
            const result = await nativeApi.readPath(path);
            return await openedByFileView(result) ? { success: false } : result;
        },
        readExternalResource: (payload) =>
            nativeApi.readExternalResource(payload),
        resolveFontStylesheet: (payload) =>
            nativeApi.resolveFontStylesheet(payload),
        resolveFontUrl: (payload) =>
            nativeApi.resolveFontUrl(payload),
        save: (payload) => nativeApi.save(payload),
        exportRichDocument: (payload) =>
            nativeApi.exportRichDocument(payload),
        listDocumentLibrary: () =>
            nativeApi.listDocumentLibrary(),
        addExternalLibraryRoot: () =>
            nativeApi.library?.('add-external-root'),
        removeExternalLibraryRoot: (rootPath) =>
            nativeApi.library?.('remove-external-root', { path: rootPath }),
        setLibraryFilterMode: (filterMode) =>
            nativeApi.library?.('set-filter-mode', { filterMode }),
        listRecent: () => nativeApi.listRecent(),
        loadStylePacks: () =>
            nativeApi.loadStylePacks?.() || [],
        saveStylePacks: (packs) =>
            nativeApi.saveStylePacks?.(packs),
        loadSvgAssetPacks: () =>
            nativeApi.loadSvgAssetPacks?.() || [],
        saveSvgAssetPacks: (packs) =>
            nativeApi.saveSvgAssetPacks?.(packs),
        loadPreferences: () =>
            nativeApi.loadPreferences?.() ?? null,
        savePreferences: (settings) =>
            nativeApi.savePreferences?.(settings),
        listSystemFonts: (force) => nativeApi.listSystemFonts(force),
        loadAgentsList: () => nativeApi.loadAgentsList?.() || [],
        loadUserAvatar: () => nativeApi.loadUserAvatar?.() || null,
        loadAgentAvatar: (folderName) =>
            nativeApi.loadAgentAvatar?.(folderName) || null,
        getCurrentTheme: () => nativeApi.getCurrentTheme(),
        onThemeUpdated: (listener) =>
            nativeApi.onThemeUpdated(listener),
        onOpenPathRequest: (listener) =>
            nativeApi.onOpenPathRequest(listener),
        minimizeWindow: () => nativeApi.minimizeWindow(),
        maximizeWindow: () => nativeApi.maximizeWindow(),
        closeWindow: () => nativeApi.closeWindow(),
        windowReady: (payload) => nativeApi.windowReady(payload),
        onAgentCheckpointProposed: (listener) =>
            nativeApi.onAgentCheckpointProposed?.(listener),
        onAgentRequest: (listener) =>
            nativeApi.onAgentRequest?.(listener),
        respondAgentRequest: (payload) =>
            nativeApi.respondAgentRequest?.(payload),
    });

    const settingsPort =
        window.ScriptoriumSettings.createSettingsStore({
            onPersist: (snapshot) =>
                persistencePort.savePreferences?.(snapshot),
        });

    const documentPort =
        window.ScriptoriumDocumentStore.createDocumentStore({
            core,
            containerModule,
            settingsPort,
        });

    let activeAdapter = null;
    let activeEditor = null;
    let renderPort = null;
    let sourcePort = null;
    let sourceRightPort = null;
    let exportPort = null;
    let sessionPort = null;
    let libraryPort = null;
    let mediaPort = null;
    let findPort = null;
    let navigationPort = null;
    let dropdownsPort = null;
    let formattingPort = null;
    let stylePort = null;
    let systemFontsList = [];
    let lineageUiPort = null;
    let prDiffPort = null;
    let agentPort = null;
    let objectPort = null;
    let svgAssetPort = null;
    let networkFontPort = null;
    let shell = null;
    let pathRequestDisposer = null;
    let agentRequestDisposer = null;
    let agentCheckpointDisposer = null;
    let initialized = false;
    let disposed = false;

    const editorResolver = () => activeEditor;
    const adapterResolver = () => activeAdapter;
    const notificationFacade = Object.freeze({
        show: (...args) =>
            shell?.notificationPort?.show?.(...args),
    });

    const renderFacade = Object.freeze({
        setAdapter: (...args) => renderPort?.setAdapter(...args),
        setMode: (...args) => renderPort?.setMode(...args),
        setZoom: (...args) => renderPort?.setZoom(...args) ?? 100,
        renderEdit: (...args) => renderPort?.renderEdit(...args),
        renderRead: (...args) => renderPort?.renderRead(...args),
        renderCurrent: (...args) => renderPort?.renderCurrent(...args),
        disposeSurface: (...args) => renderPort?.disposeSurface(...args),
        patchRegion: (...args) =>
            activeAdapter?.kind === 'flow'
                ? flowRenderer?.patchRegion?.(...args)
                : false,
        invalidate: (...args) => renderPort?.invalidate(...args),
        status: () => renderPort?.status?.() || null,
    });

    const editorFacade = Object.freeze({
        flush: (...args) => activeEditor?.flush?.(...args) ?? true,
        captureViewState: (...args) =>
            activeEditor?.captureViewState?.(...args) || null,
        restoreViewState: (...args) =>
            activeEditor?.restoreViewState?.(...args) ?? false,
        disposeSurface: (...args) =>
            activeEditor?.disposeSurface?.(...args),
    });

    function historyBranchKey() {
        const mode = shell?.surfacePort?.mode?.() || 'edit';
        if (activeAdapter?.kind !== 'deck') {
            return `${mode}|flow|document`;
        }
        if (mode === 'source-css') return `${mode}|deck|global-css`;
        const slideId = activeAdapter.activeSlide?.()?.id
            || `index-${activeAdapter.activeSlideIndex?.() ?? 0}`;
        return `${mode}|deck|slide:${encodeURIComponent(slideId)}`;
    }

    function restoreHistorySnapshot(serialized, branchKey) {
        const captured = core.parse(serialized);
        if (activeAdapter?.kind !== 'deck') return captured;

        const current = documentPort.document();
        if (!current) return captured;
        const merged = core.parse(core.serialize(current));
        if (branchKey === 'source-css|deck|global-css') {
            merged.source.deckCss = String(captured.source?.deckCss || '');
            return merged;
        }

        const encodedSlideId = String(branchKey || '')
            .match(/\|deck\|slide:(.*)$/)?.[1];
        const slideId = encodedSlideId
            ? decodeURIComponent(encodedSlideId)
            : '';
        const capturedSlide = (captured.source?.slides || []).find(
            (slide) => slide.id === slideId
        );
        const currentIndex = (merged.source?.slides || []).findIndex(
            (slide) => slide.id === slideId
        );
        if (capturedSlide && currentIndex >= 0) {
            merged.source.slides[currentIndex] =
                JSON.parse(JSON.stringify(capturedSlide));
        }
        return merged;
    }

    const historyPort = window.ScriptoriumEditHistory.createEditHistory({
        documentPort,
        core,
        editorPort: editorFacade,
        adapterResolver,
        renderPort: renderFacade,
        branchKeyResolver: historyBranchKey,
        restoreSnapshot: restoreHistorySnapshot,
        onChange: () => formattingPort?.syncHistoryControls?.(),
    });

    const lineagePort =
        window.ScriptoriumLineageStore.createLineageStore({
            documentPort,
            core,
        });

    const renderedTextPort =
        window.ScriptoriumRenderedText.createRenderedTextController({
            historyPort,
            notificationPort: notificationFacade,
            // 延迟读取，避免在 visibilityPort 声明前触发词法作用域暂存死区；
            // 编辑事件发生时该端口已经完成初始化。
            getVisibilityPort: () => visibilityPort,
        });

    const runtimePort =
        window.ScriptoriumRuntime.createRuntimeController({
            documentPort,
        });

    const visibilityObservers = new Map();
    const visibilityPort = Object.freeze({
        pause(surface) {
            if (!surface) return false;
            window.ScriptoriumVisibility.pause(surface);
            return true;
        },
        resume(surface) {
            if (!surface) return false;
            window.ScriptoriumVisibility.resume(surface);
            return true;
        },
        isPaused(surface) {
            return Boolean(
                surface
                && window.ScriptoriumVisibility.isPaused(surface)
            );
        },
        observe(root, host, options = {}) {
            const previous = visibilityObservers.get(root);
            previous?.disconnect?.();
            const observer = window.ScriptoriumVisibility.observePages(
                root,
                host,
                options
            );
            visibilityObservers.set(root, observer);
            return observer;
        },
        disconnect(root) {
            visibilityObservers.get(root)?.disconnect?.();
            visibilityObservers.delete(root);
        },
        dispose() {
            visibilityObservers.forEach((observer) =>
                observer.disconnect?.()
            );
            visibilityObservers.clear();
        },
    });

    const primitives =
        window.ScriptoriumRenderPrimitives.createRenderPrimitives({
            core,
            styleLibrary,
            hybridCompiler,
            settingsPort,
            // 原位打开的 .md：相对路径的图片按文件所在文件夹解析（scriptorium-markdown-file.js）。
            resourceResolver: () => window.ScriptoriumMarkdownFile?.resolver?.(documentPort.resourceResolver())
                ?? documentPort.resourceResolver(),
        });

    const flowAdapter =
        window.ScriptoriumFlowAdapter.createFlowAdapter({
            documentPort,
            core,
            hybridCompiler,
            onInvalidate: () =>
                renderFacade.invalidate('flow-adapter-invalidated'),
        });

    const deckAdapter =
        window.ScriptoriumDeckAdapter.createDeckAdapter({
            documentPort,
            core,
            onActiveSlideChange: () => {
                renderFacade.invalidate('active-slide-changed');
                historyPort.activate(undefined, {
                    reason: 'active-slide-changed',
                });
                if (initialized) {
                    renderFacade.renderEdit({ force: true });
                    navigationPort?.render?.();
                    sourcePort?.refresh?.();
                }
            },
        });

    let flowRenderer = null;
    let deckRenderer = null;

    const flowEditor =
        window.ScriptoriumFlowEditor.createFlowEditor({
            adapter: flowAdapter,
            documentPort,
            selectionPrimitives: window.ScriptoriumDomSelection,
            hybridCompiler,
            historyPort,
            renderPort: renderFacade,
            mediaPort: {
                open: () => mediaPort?.open?.(),
            },
            notificationPort: notificationFacade,
            onTransaction: () =>
                navigationPort?.render?.(),
            onSelectionChange: () =>
                formattingPort?.scheduleSync?.(),
            onContextMenu: (input) =>
                formattingPort?.openContextMenu?.(input),
            onIslandContextMenu: (input) => {
                const islandId = String(
                    input?.island?.dataset?.vdocIsland || ''
                );
                if (!islandId || activeAdapter?.kind !== 'flow') return false;
                const compiled = activeAdapter.compile();
                const island = compiled.islands?.find(
                    (candidate) => candidate.id === islandId
                );
                if (!island?.sourceRange) return false;
                return shell?.showIslandContextMenu?.(
                    input.event.clientX,
                    input.event.clientY,
                    {
                        islandId,
                        sourceOffset: island.sourceRange.start,
                    }
                ) || false;
            },
            isContextMenuOpen: () =>
                formattingPort?.contextMenuOpen?.() === true,
            shouldDeferBlur: () =>
                dropdownsPort?.isSearchFocused?.() === true,
        });

    const deckEditor =
        window.ScriptoriumDeckEditor.createDeckEditor({
            adapter: deckAdapter,
            documentPort,
            selectionPrimitives: window.ScriptoriumDomSelection,
            core,
            historyPort,
            notificationPort: notificationFacade,
            restoreSemantics: node => {
                primitives.restoreMathSemantics(node);
                primitives.restoreRuntimeResources(node);
            },
            mediaPort: {
                open: () => mediaPort?.open?.(),
            },
            onSelectionChange: () =>
                formattingPort?.scheduleSync?.(),
            onFormattingTarget: (target) =>
                formattingPort?.scheduleSync?.(target),
        });

    const objectFacade = Object.freeze({
        bindRoot: (...args) => objectPort?.bindRoot?.(...args),
        clearSelection: (...args) =>
            objectPort?.clearSelection?.(...args),
    });

    flowRenderer =
        window.ScriptoriumFlowRenderer.createFlowRenderer({
            primitives,
            pagination,
            documentPort,
            editorPort: flowEditor,
            objectPort: objectFacade,
            renderedTextPort,
            runtimePort,
            visibilityPort,
            adapter: flowAdapter,
        });

    deckRenderer =
        window.ScriptoriumDeckRenderer.createDeckRenderer({
            primitives,
            pagination,
            documentPort,
            core,
            editorPort: deckEditor,
            objectPort: objectFacade,
            renderedTextPort,
            runtimePort,
            visibilityPort,
            escapeHtml(value) {
                return String(value || '').replace(
                    /[&<>"']/g,
                    (character) =>
                        `&#${character.charCodeAt(0)};`
                );
            },
        });

    const flowExporter =
        window.ScriptoriumFlowExport.createFlowExporter({
            documentPort,
            primitives,
            pagination,
        });

    const deckExporter =
        window.ScriptoriumDeckExport.createDeckExporter({
            documentPort,
            core,
            primitives,
            pagination,
        });

    flowAdapter
        .attachEditor(flowEditor)
        .attachRenderer(flowRenderer)
        .attachExporter(flowExporter);
    deckAdapter
        .attachEditor(deckEditor)
        .attachRenderer(deckRenderer)
        .attachExporter(deckExporter);

    function resolveAdapter(documentModel = documentPort.document()) {
        return documentModel?.manifest?.scene?.kind
            === core.PROJECT_KINDS.SLIDE_DECK
            ? deckAdapter
            : flowAdapter;
    }

    function activateAdapter(adapter) {
        if (!adapter) return null;
        if (activeEditor?.flush?.() === false) return null;
        if (activeAdapter?.disposeSurface?.() === false) return null;
        activeAdapter = adapter;
        activeEditor = adapter.kind === 'deck'
            ? deckEditor
            : flowEditor;
        if (adapter.kind === 'deck') {
            deckAdapter.resetActiveSlide();
        }
        renderPort?.setAdapter(adapter);
        sourcePort?.setAdapter(adapter);
        sourceRightPort?.setAdapter(adapter);
        exportPort?.setAdapter(adapter);
        mediaPort?.setAdapter(adapter);
        navigationPort?.setAdapter(adapter);
        formattingPort?.setEditorPort(activeEditor);
        stylePort?.setEditorPort(activeEditor);
        lineageUiPort?.setAdapter(adapter);
        return adapter;
    }

    function mutateObject(mutation) {
        if (!activeAdapter || !mutation?.objectId) return false;
        const result = window.ScriptoriumObjects.applyMutationToSource(
            activeAdapter.currentSource(),
            mutation,
            activeAdapter.kind === 'deck',
            core
        );
        if (!result.changed) return false;
        activeAdapter.replaceCurrentSource(result.source, {
            reason: `object-${mutation.type}`,
        });
        historyPort.capture({ reason: `object-${mutation.type}` });
        renderFacade.invalidate('object-mutated');
        renderFacade.renderEdit({ force: true });
        return true;
    }

    function insertObject(node) {
        if (!node || !activeAdapter) return false;
        window.ScriptoriumObjects.normalizeObjectNode(
            node,
            activeAdapter.kind === 'deck'
        );
        const offset = activeAdapter.kind === 'flow'
            ? activeEditor?.insertionOffset?.()
            : undefined;
        const inserted = activeAdapter.insertContent(node.outerHTML, {
            reason: 'object-inserted',
            ...(Number.isFinite(offset) ? { offset } : {}),
        });
        if (!inserted) return false;
        historyPort.capture({ reason: 'object-inserted' });
        renderFacade.invalidate('object-inserted');
        renderFacade.renderEdit({ force: true });
        return true;
    }

    const sessionFacade = Object.freeze({
        create: (...args) => sessionPort?.create(...args),
        createDeck: (...args) => sessionPort?.createDeck(...args),
        showHome: (...args) => sessionPort?.showHome(...args),
        open: (...args) => sessionPort?.open(...args),
        // 由文件视图负责的文件交给视图打开（scriptorium-file-views.js）。
        openPath: async (...args) => {
            const routed = await window.ScriptoriumFileViews?.routeOverlay(args[0]);
            return routed ?? sessionPort?.openPath(...args);
        },
        import: (...args) => sessionPort?.import(...args),
        save: (...args) => sessionPort?.save(...args),
        close: (...args) => sessionPort?.close(...args),
    });
    // 文件视图读取的当前文档信息（scriptorium-file-views.js、scriptorium-markdown-file.js）。
    window.ScriptoriumFileSession = Object.freeze({
        openPath: sessionFacade.openPath,
        current() {
            const status = documentPort.status();
            const model = status.ready ? documentPort.document() : null;
            if (!model) return null;
            return Object.freeze({
                kind: model.manifest.scene.kind,
                filePath: status.currentPath || null,
                name: status.currentPath ? String(status.currentPath).split(/[\\/]/).pop() : '',
                dirty: status.dirty,
                saving: status.saving,
                revision: status.revision,
                generation: status.generation,
                markdownFile: model.manifest.markdownFile || null,
            });
        },
        subscribe: (listener) => documentPort.subscribe('*', listener),
        flush: () => editorFacade.flush(),
        // 文稿正文（Markdown 混合源码）；替换后重绘当前工作面，源码编辑器也从模型重新载入。
        source() {
            const model = documentPort.status().ready ? documentPort.document() : null;
            return model && model.manifest.scene.kind !== core.PROJECT_KINDS.SLIDE_DECK ? String(model.source.content || '') : null;
        },
        replaceSource(next, reason = 'file-view-source') {
            if (typeof next !== 'string' || !documentPort.status().ready) return false;
            editorFacade.flush();
            const changed = documentPort.mutate((model) => {
                if (model.manifest.scene.kind === core.PROJECT_KINDS.SLIDE_DECK) return false;
                if (model.source.content === next) return false;
                model.source.content = next;
                return true;
            }, { reason });
            if (!changed) return false;
            historyPort.capture?.({ reason });
            renderFacade.invalidate(reason);
            const mode = shell?.surfacePort?.mode?.() || 'edit';
            shell?.surfacePort?.switchMode?.(mode, { force: true });
            return true;
        },
    });
    const exportFacade = Object.freeze({
        execute: (...args) => exportPort?.execute(...args),
    });
    const findFacade = Object.freeze({
        open: (...args) => findPort?.open(...args),
        close: (...args) => findPort?.close(...args),
        refresh: (...args) => findPort?.refresh(...args),
    });
    const mediaFacade = Object.freeze({
        open: (...args) => mediaPort?.open(...args),
        close: (...args) => mediaPort?.close(...args),
    });
    const styleFacade = Object.freeze({
        close: (...args) => stylePort?.close(...args),
    });
    const metricsPort = Object.freeze({
        text() {
            const documentModel = documentPort.document();
            if (!documentModel) return '';
            const html = documentModel.manifest?.scene?.kind
                === core.PROJECT_KINDS.SLIDE_DECK
                ? (documentModel.source?.slides || [])
                    .map((slide) => core.splitSlideSource(slide.source).html)
                    .join('\n')
                : hybridCompiler.compile(
                    String(documentModel.source?.content || ''),
                    { sanitizeHtml: core.sanitizeHtml }
                ).html;
            const template = document.createElement('template');
            template.innerHTML = html;
            return template.content.textContent || '';
        },
    });

    shell = window.ScriptoriumShell.createShell({
        core,
        documentPort,
        persistencePort,
        renderPort: renderFacade,
        sourcePort: {
            editor: () => sourcePort?.editor?.() || null,
            open: (...args) => sourcePort?.open(...args),
            apply: (...args) => sourcePort?.apply(...args),
            format: (...args) => sourcePort?.format(...args),
            refresh: (...args) => sourcePort?.refresh?.(...args),
            valueForMode: (...args) => sourcePort?.valueForMode?.(...args) || '',
            revealOffset: (...args) => sourcePort?.revealOffset(...args),
        },
        sourceRightPort: {
            editor: () => sourceRightPort?.editor?.() || null,
            open: (...args) => sourceRightPort?.open(...args),
            syncFromModel: (...args) =>
                sourceRightPort?.syncFromModel?.(...args),
            refresh: (...args) => sourceRightPort?.refresh?.(...args),
            valueForMode: (...args) =>
                sourceRightPort?.valueForMode?.(...args) || '',
            revealOffset: (...args) =>
                sourceRightPort?.revealOffset?.(...args),
        },
        sessionPort: sessionFacade,
        exportPort: exportFacade,
        historyPort,
        findPort: findFacade,
        mediaPort: mediaFacade,
        stylePort: styleFacade,
        formattingPort: {
            contextMenuOpen: () => formattingPort?.contextMenuOpen?.() === true,
            hideContextMenu: () => formattingPort?.hideContextMenu?.(),
        },
        dropdownsPort: {
            isOpen: () => dropdownsPort?.isOpen?.() === true,
            closeAll: () => dropdownsPort?.closeAll?.() || false,
        },
        metricsPort,
        settingsPort,
        editorResolver,
        bindElements,
        onInitialize,
    });

    function bindElements(elements, notificationPort, surfacePort) {
        renderPort =
            window.ScriptoriumRenderCoordinator.createRenderCoordinator({
            documentPort,
            primitives,
            runtimePort,
            editorPort: flowEditor,
            editHost: elements['page-stream'],
                readHost: elements['read-page-stream'],
                editScrollHost: elements['render-host'],
                readScrollHost: elements['read-host'],
                onRendered: () => {
                    navigationPort?.render?.();
                    syncAvailableFonts();
                },
            });

        networkFontPort =
            window.ScriptoriumNetworkFonts.createNetworkFontController({
                documentPort,
                containerModule,
                persistencePort,
                notificationPort,
                settingsPort,
            });

        sourcePort =
            window.ScriptoriumSourceEditor.createSourceEditorController({
                core,
                hybridCompiler,
                documentPort,
                elements,
                notificationPort,
                historyPort,
                renderPort: renderFacade,
                networkFontPort,
                getAdapter: adapterResolver,
            });
        sourcePort.initialize();

        const rightElementMap = Object.freeze({
            'source-host': 'source-right-host',
            'source-editor': 'source-editor-right',
            'source-title': 'source-right-title',
            'source-description': 'source-right-description',
            'source-diagnostics': 'source-right-diagnostics',
        });
        const rightElements = new Proxy(elements, {
            get(target, property, receiver) {
                const mapped = rightElementMap[property] || property;
                return Reflect.get(target, mapped, receiver);
            },
        });
        sourceRightPort =
            window.ScriptoriumSourceEditor.createSourceEditorController({
                core,
                hybridCompiler,
                documentPort,
                elements: rightElements,
                notificationPort,
                historyPort,
                renderPort: renderFacade,
                networkFontPort,
                getAdapter: adapterResolver,
            });
        sourceRightPort.initialize();

        exportPort =
            window.ScriptoriumExport.createExportController({
                documentPort,
                persistencePort,
                exportResourcesModule:
                    window.ScriptoriumExportResources,
                containerModule,
                notificationPort,
                editorPort: editorFacade,
                historyPort,
                surfacePort,
                getAdapter: adapterResolver,
            });

        mediaPort =
            window.ScriptoriumMedia.createMediaController({
                elements,
                documentPort,
                containerModule,
                notificationPort,
                getAdapter: adapterResolver,
                hash: hybridCompiler.simpleHash,
            });

        findPort =
            window.ScriptoriumFind.createFindController({
                elements,
                surfacePort,
                getAdapter: adapterResolver,
            });

        const flowNavigation =
            window.ScriptoriumNavigation
                .createFlowNavigationStrategy({ surfacePort });
        const deckNavigation =
            window.ScriptoriumNavigation
                .createDeckNavigationStrategy({
                    renderer: deckRenderer,
                    renderPort: renderFacade,
                    sourcePort,
                });
        navigationPort =
            window.ScriptoriumNavigation.createNavigationController({
                elements,
                strategies: {
                    flow: flowNavigation,
                    deck: deckNavigation,
                },
                renderPort: renderFacade,
                getAdapter: adapterResolver,
            });

        dropdownsPort = window.ScriptoriumDropdowns?.createDropdownManager?.({
            onSearchBlur: () => {
                if (activeAdapter?.kind !== 'flow') return;
                if (dropdownsPort?.isSearchFocused?.() || formattingPort?.contextMenuOpen?.()) return;
                const renderHost = elements['render-host'];
                const activeEl = document.activeElement;
                if (renderHost && activeEl && renderHost.contains(activeEl)) return;
                flowEditor?.flush?.();
            },
        }) || null;

        dropdownsPort?.mountAll([
            { select: elements['font-family-select'], searchable: true, emptyLabel: '系统字体', searchPlaceholder: '搜索字体名…' },
            { select: elements['font-size-select'], searchable: false },
            { select: elements['line-height-select'], searchable: false },
            { select: elements['block-type-select'], searchable: false },
            { select: elements['selection-font-family'], searchable: true, emptyLabel: '系统字体', searchPlaceholder: '搜索字体名…' },
            { select: elements['selection-font-size'], searchable: false },
        ]);

        formattingPort =
            window.ScriptoriumFormatting.createFormattingController({
                elements,
                notificationPort,
                historyPort,
                dropdownsPort,
                getEditorPort: editorResolver,
            });

        stylePort =
            window.ScriptoriumStyleUi.createStyleUiController({
                elements,
                styleLibrary,
                persistencePort,
                notificationPort,
                getEditorPort: editorResolver,
                onStyleUsed(style) {
                    documentPort.mutate((model) => {
                        const ids = new Set(
                            model.manifest.styleDependencies || []
                        );
                        ids.add(style.id);
                        model.manifest.styleDependencies = [...ids];
                        model.manifest.embeddedStyles = [...ids]
                            .map((id) => styleLibrary.get(id))
                            .filter(Boolean);
                    }, { reason: 'advanced-style-used' });

                    // 局部文字补丁只会更新内容节点，不会重建 Shadow DOM
                    // 中的样式表。样式依赖写入后强制刷新编辑面，确保首次
                    // 使用的高级样式无需手动刷新即可立即获得对应 CSS。
                    renderFacade.invalidate('advanced-style-used');
                    renderFacade.renderEdit({ force: true });
                },
            });

        libraryPort =
            window.ScriptoriumLibrary.createLibraryController({
                elements,
                persistencePort,
                documentPort,
                notificationPort,
                openPath: (filePath) =>
                    sessionFacade.openPath(filePath),
            });

        sessionPort =
            window.ScriptoriumSession.createSessionController({
                documentPort,
                persistencePort,
                containerModule,
                core,
                elements,
                notificationPort,
                renderPort: renderFacade,
                surfacePort,
                sourcePort,
                networkFontPort,
                historyPort,
                lineagePort,
                navigationPort,
                lineageUiPort,
                libraryPort,
                editorResolver,
                getAdapter: adapterResolver,
                resolveAdapter,
                activateAdapter,
            });

        prDiffPort =
            window.ScriptoriumPrDiff.createPrDiffController({
                elements,
                getAdapter: adapterResolver,
            });

        const reviewFacade = Object.freeze({
            open: (record) => lineageUiPort?.openReview?.(record),
        });
        lineageUiPort =
            window.ScriptoriumLineageUi.createLineageUiController({
                elements,
                lineagePort,
                documentPort,
                notificationPort,
                identityPort: {
                    loadAgentsList: () =>
                        persistencePort.loadAgentsList(),
                    loadUserAvatar: () =>
                        persistencePort.loadUserAvatar(),
                    loadAgentAvatar: (folderName) =>
                        persistencePort.loadAgentAvatar(folderName),
                },
                historyPort,
                renderPort: renderFacade,
                editorResolver,
                getAdapter: adapterResolver,
                resolveAdapter,
                activateAdapter,
                prDiffPort,
                reviewPort: reviewFacade,
                getAgentPort: () => agentPort,
                persist: (reason) =>
                    sessionPort.persistCheckpoint(reason),
            });

        agentPort =
            window.ScriptoriumAgentPort.createAgentController({
                documentPort,
                lineagePort,
                core,
                containerModule,
                hybridCompiler,
                styleLibrary,
                svgAssetLibrary: window.VDocSvgAssetLibrary,
                programmableContent: window.ScriptoriumProgrammableContent,
                prDiff: window.ScriptoriumPrDiff,
                historyPort,
                renderPort: renderFacade,
                surfacePort: shell.surfacePort,
                getAdapter: adapterResolver,
                persist: (reason) =>
                    sessionPort.persistCheckpoint(reason),
                onStyleLibraryChange: async () => {
                    await stylePort.persist();
                    renderFacade.invalidate('style-library-changed');
                    renderFacade.renderCurrent({ force: true });
                },
                persistSvgAssets: () =>
                    persistencePort.saveSvgAssetPacks(
                        window.VDocSvgAssetLibrary.exportUserPacks()
                    ),
            });
        window.ScriptoriumAgent = agentPort;

        objectPort =
            window.ScriptoriumObjects.createObjectController({
                elements,
                getRoot: () => shell.surfacePort.editRoot(),
                getZoom: () => renderPort.status().zoom,
                layoutPort: Object.freeze({
                    mode: () => activeAdapter?.kind === 'deck'
                        ? 'free-canvas'
                        : 'flow',
                }),
                canInsert: () =>
                    documentPort.status().ready
                    && shell.surfacePort.mode() === 'edit',
                insertObject,
                commitMutation: mutateObject,
            });

        svgAssetPort =
            window.ScriptoriumSvgAssets.createSvgAssetController({
                elements,
                library: window.VDocSvgAssetLibrary,
                objects: window.ScriptoriumObjects,
                persistencePort,
                notificationPort,
                canInsert: () =>
                    documentPort.status().ready
                    && shell.surfacePort.mode() === 'edit',
                freeCanvas: () => activeAdapter?.kind === 'deck',
                insertObject,
            });

        [
            sessionPort,
            libraryPort,
            mediaPort,
            findPort,
            navigationPort,
            dropdownsPort,
            formattingPort,
            stylePort,
            lineageUiPort,
            svgAssetPort,
        ].filter(Boolean).forEach(shell.register);
    }

    function syncAvailableFonts() {
        if (!dropdownsPort) return;
        const extras = [];
        try {
            document.fonts?.forEach?.((face) => {
                const name = String(face?.family || '').trim().replace(/^["']|["']$/g, '');
                if (name) extras.push(name);
            });
        } catch { /* document.fonts unavailable */ }
        if (!systemFontsList.length && !extras.length) return;
        const merged = [...extras, ...systemFontsList];
        dropdownsPort.setFontOptions(merged);
        shell.setAvailableFonts?.(merged);
    }

    async function loadFonts() {
        const elements = shell.elements;
        try {
            const fonts = await persistencePort.listSystemFonts();
            systemFontsList = Array.isArray(fonts) ? fonts : [];
            [
                elements['font-family-select'],
                elements['selection-font-family'],
            ].forEach((select) => {
                if (!select) return;
                const current = String(select.value || '');
                const emptyOpt = document.createElement('option');
                emptyOpt.value = '';
                emptyOpt.textContent = '系统字体';
                const nextOptions = [emptyOpt];
                if (current) {
                    const curOpt = document.createElement('option');
                    curOpt.value = current;
                    curOpt.textContent = current;
                    nextOptions.push(curOpt);
                }
                select.replaceChildren(...nextOptions);
                select.value = current;
            });
            syncAvailableFonts();
            if (elements['font-status']) {
                elements['font-status'].textContent =
                    `${systemFontsList.length} 种系统字体可用`;
            }
        } catch {
            if (elements['font-status']) {
                elements['font-status'].textContent =
                    '系统字体读取失败';
            }
        }
    }

    async function onInitialize() {
        pathRequestDisposer = persistencePort.onOpenPathRequest(
            (path) => sessionPort.openPath(path)
        );
        agentRequestDisposer = persistencePort.onAgentRequest(
            async (request) => {
                const requestId = request?.requestId;
                try {
                    // 网页、PDF、表格、文本、图片、白板显示时，Agent 的读取与截图作用于该文件（scriptorium-file-agent.js）。
                    const fileAnswer = await window.ScriptoriumFileAgent?.answer(request);
                    if (fileAnswer) {
                        persistencePort.respondAgentRequest({ requestId, result: fileAnswer });
                        return;
                    }
                    const endpoint = request?.endpoint === 'current'
                        || !request?.endpoint
                        ? agentPort.current()
                        : agentPort[request.endpoint];
                    const method = endpoint?.[request?.method];
                    if (typeof method !== 'function') {
                        throw new Error(
                            `未知 Agent 方法：${request?.method || '—'}`
                        );
                    }
                    const result = await method(request.payload || {});
                    persistencePort.respondAgentRequest({
                        requestId,
                        result,
                    });
                } catch (error) {
                    persistencePort.respondAgentRequest({
                        requestId,
                        error: {
                            code: 'AGENT_REQUEST_FAILED',
                            message: error.message,
                        },
                    });
                }
            }
        );
        agentCheckpointDisposer =
            persistencePort.onAgentCheckpointProposed((payload) => {
                if (!payload) return;
                lineagePort.add({
                    ...payload,
                    source: 'agent',
                    status: payload.status || 'applied',
                });
                sessionPort.persistCheckpoint('AI 刻点');
            });
        async function syncInitialPreferences() {
            try {
                const prefs = await persistencePort.loadPreferences?.();
                if (!prefs || typeof prefs !== 'object') {
                    return;
                }
                if (
                    prefs.settings
                    && typeof prefs.settings === 'object'
                    && Object.keys(prefs.settings).length > 0
                    && !settingsPort.hasLocalChanges?.()
                ) {
                    settingsPort.applyExternalSnapshot(prefs.settings, { startup: true });
                    settingsPort.persist({ silentRemote: true });
                }
            } catch { /* preferences ipc unavailable in isolated tests */ }
        }

        await Promise.all([
            syncInitialPreferences(),
            loadFonts(),
            sessionPort.renderRecent(),
            libraryPort.refresh(),
            stylePort.initialize(),
            svgAssetPort.initialize(),
        ]);
        document.fonts?.addEventListener?.('loadingdone', syncAvailableFonts);
        initialized = true;
    }

    function dispose() {
        if (disposed) return;
        document.fonts?.removeEventListener?.('loadingdone', syncAvailableFonts);
        activeEditor?.flush?.();
        historyPort.finalize({ force: true });
        pathRequestDisposer?.();
        agentRequestDisposer?.();
        agentCheckpointDisposer?.();
        visibilityPort.dispose();
        objectPort?.dispose?.();
        networkFontPort?.dispose?.();
        renderedTextPort.dispose();
        shell.dispose();
        runtimePort.dispose();
        agentPort?.dispose?.();
        sourceRightPort?.dispose?.();
        sourcePort?.dispose?.();
        renderPort?.dispose?.();
        flowEditor.dispose();
        deckEditor.dispose();
        flowAdapter.dispose();
        deckAdapter.dispose();
        historyPort.dispose();
        lineagePort.dispose();
        documentPort.dispose();
        settingsPort.dispose();
        disposed = true;
    }

    window.addEventListener('beforeunload', dispose, { once: true });
    document.addEventListener('DOMContentLoaded', () => {
        shell.initialize().catch((error) => {
            console.error('[Scriptorium] Initialization failed:', error);
            shell.notificationPort.show(
                `Scriptorium 初始化失败：${error.message}`,
                'error',
                8000
            );
        });
    }, { once: true });
})();
