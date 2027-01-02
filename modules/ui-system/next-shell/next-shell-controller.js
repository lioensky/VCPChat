(() => {
    const TAB_SESSION_KEY = 'vcpchat.nextUi.openTabs.v1';
    let appTabHost = null;
    let assistantSearchController = null;
    let launchpadController = null;
    let initialized = false;
    let mounted = false;
    let mountGeneration = 0;
    let mountAbortController = null;
    let mountScope = null;
    let accountMenuController = null;
    let notificationMenuController = null;
    let escapeDispatcher = null;
    let settingsEscapeDisposer = null;
    let sidebarResizeObserver = null;
    let creationController = null;
    let embeddedAppController = null;
    let restoringTabs = false;
    let pendingTabRestore = null;
    let teardownPromise = null;
    let overlayCoordinator = null;
    let chatCapabilities = null;
    let releaseWindowState = null;
    let tabOperationId = 0;
    let tabOperationRevision = 0;
    const pendingTabOperations = new Map();
    const tabOperationListeners = new Set();
    const suppressedTabClicks = new Set();

    function getTabSettlementSnapshot() {
        return Object.freeze({
            revision: tabOperationRevision,
            operationId: tabOperationId,
            generation: mountGeneration,
            pending: Object.freeze([...pendingTabOperations.entries()].map(([id, label]) => Object.freeze({ id, label }))),
            restoring: restoringTabs,
            tearingDown: Boolean(teardownPromise),
            hostRevision: appTabHost?.revision || 0,
        });
    }

    function publishTabSettlement() {
        tabOperationRevision += 1;
        const snapshot = getTabSettlementSnapshot();
        tabOperationListeners.forEach(listener => {
            try { listener(snapshot, snapshot); } catch (error) { console.error('[NextUI] AppTab settlement subscriber failed:', error); }
        });
        return snapshot;
    }

    function beginTabOperation(label) {
        const id = ++tabOperationId;
        pendingTabOperations.set(id, label);
        publishTabSettlement();
        let active = true;
        return () => {
            if (!active) return;
            active = false;
            pendingTabOperations.delete(id);
            publishTabSettlement();
        };
    }

    function trackTabPromise(label, promise) {
        const finish = beginTabOperation(label);
        return Promise.resolve(promise).finally(finish);
    }

    function subscribeTabSettlement(listener, options = {}) {
        tabOperationListeners.add(listener);
        if (options.immediate !== false) listener(getTabSettlementSnapshot(), getTabSettlementSnapshot());
        return () => tabOperationListeners.delete(listener);
    }

    function whenTabsSettled(options = {}) {
        const wait = window.VCPSettlement?.waitForSettlement;
        if (!wait) return Promise.reject(new Error('VCPSettlement is unavailable.'));
        const operationId = Number.isFinite(options.operationId) ? Number(options.operationId) : tabOperationId;
        const generation = Number.isFinite(options.generation) ? Number(options.generation) : mountGeneration;
        return wait({
            ...options,
            label: 'AppTab controller',
            getSnapshot: getTabSettlementSnapshot,
            subscribe: subscribeTabSettlement,
            predicate: snapshot => snapshot.operationId >= operationId
                && snapshot.generation >= generation
                && snapshot.pending.length === 0
                && !snapshot.restoring
                && !snapshot.tearingDown,
        });
    }

    function listen(target, type, handler, options = {}) {
        if (!target || (!mountScope && !mountAbortController)) return;
        if (mountScope) return mountScope.listen(target, type, handler, options, `tab-host:${type}`);
        target.addEventListener(type, handler, { ...options, signal: mountAbortController.signal });
    }

    function readTabSession() {
        return appTabHost?.readSession() || null;
    }

    function persistTabSession() {
        appTabHost?.persist();
    }

    function getDesktopApi() {
        return window.chatAPI || window.electronAPI;
    }

    function getDensity() {
        return localStorage.getItem('vcpchat.uiDensity') === 'compact' ? 'compact' : 'comfortable';
    }

    function syncDensity(density = getDensity()) {
        document.querySelectorAll('.next-ui-topbar.vcp-ui-scope, .next-ui-launchpad.vcp-ui-scope, #nextUiInternalAppHost.vcp-ui-scope').forEach(scope => {
            scope.dataset.density = density;
        });
    }

    function syncWindowControl(state) {
        const button = document.getElementById('nextUiMaximizeBtn');
        if (!button || !state?.ready) return;
        const icon = button.querySelector('.vcp-ui-icon');
        const label = state.maximized ? '还原窗口' : '最大化窗口';
        if (icon) {
            if (window.VCPIcons?.set) window.VCPIcons.set(icon, state.maximized ? 'filter_none' : 'crop_square');
            else icon.textContent = state.maximized ? 'filter_none' : 'crop_square';
        }
        button.title = label;
        button.setAttribute('aria-label', label);
        button.setAttribute('aria-pressed', String(state.maximized));
    }

    function observeSidebarWidth() {
        const sidebar = document.querySelector('.sidebar');
        if (!sidebar || typeof ResizeObserver === 'undefined') return;
        const syncWidth = () => document.documentElement.style.setProperty('--next-sidebar-width', `${Math.max(0, sidebar.getBoundingClientRect().width)}px`);
        syncWidth();
        sidebarResizeObserver = new ResizeObserver(syncWidth);
        if (mountScope) mountScope.observe(sidebarResizeObserver, sidebar, undefined, 'sidebar-resize');
        else sidebarResizeObserver.observe(sidebar);
    }

    function createTab({ id, title, icon, iconSvg, closeLabel, scope = mountScope }) {
        return appTabHost.createTab({ id, title, icon, iconSvg, closeLabel, scope });
    }

    function getEmbeddedBounds(container) {
        const rect = container.getBoundingClientRect();
        return {
            x: Math.round(rect.left),
            y: Math.round(rect.top),
            width: Math.max(1, Math.round(rect.width)),
            height: Math.max(1, Math.round(rect.height))
        };
    }

    function syncEmbeddedBounds(view) {
        if (view?.kind !== 'embedded' || !view.container.isConnected) return;
        const bounds = getEmbeddedBounds(view.container);
        if (bounds.width <= 1 || bounds.height <= 1) return;
        embeddedAppController?.setBounds(view.action, bounds)?.catch(error => {
            console.warn(`[NextUI] Failed to resize embedded app ${view.action}:`, error);
        });
    }

    function dismissNonModalFloatingOverlays() {
        const floatingModals = [...document.querySelectorAll('.modal-floating-nonmodal.active')];
        if (!floatingModals.length) return;
        for (const modal of floatingModals) {
            if (!modal.isConnected || !modal.classList.contains('active')) continue;
            if (typeof modal._closeModal === 'function') {
                modal._closeModal({ restoreFocus: false });
                continue;
            }
            if (modal.id === 'tavernManagerModal' && typeof window.TavernManager?.closeManagerModal === 'function') {
                window.TavernManager.closeManagerModal();
                continue;
            }
            if (modal.id && typeof window.uiHelperFunctions?.closeModal === 'function') {
                window.uiHelperFunctions.closeModal(modal.id);
                continue;
            }
            modal.querySelector?.('.close-button, [data-action="close"], [data-tcr-action="close"]')?.click?.();
        }
    }

    function syncEmbeddedActivation() {
        const activeViewId = appTabHost.activeViewId;
        const activeView = appTabHost.views.get(activeViewId);
        const action = mounted && !restoringTabs && !overlayCoordinator?.active && activeView?.kind === 'embedded'
            ? activeView.action
            : null;
        if (action && activeView?.kind === 'embedded') {
            syncEmbeddedBounds(activeView);
        }
        const activation = embeddedAppController?.activate(action);
        if (!activation) return;
        trackTabPromise(`activate:${action || 'home'}`, activation).then(result => {
            if (!mounted || appTabHost.activeViewId !== activeViewId) return;
            if (result?.success && activeView?.kind === 'embedded') {
                syncEmbeddedBounds(activeView);
                const scheduleFrame = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
                    ? window.requestAnimationFrame
                    : (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : fn => setTimeout(fn, 16));
                scheduleFrame(() => {
                    if (mounted && appTabHost.activeViewId === activeViewId) {
                        syncEmbeddedBounds(activeView);
                    }
                });
            }
        }).catch(error => console.warn('[NextUI] Failed to activate embedded app:', error));
    }

    function ensureInternalHost() {
        let host = document.getElementById('nextUiInternalAppHost');
        if (host) return host;
        host = document.createElement('main');
        host.id = 'nextUiInternalAppHost';
        host.className = 'next-ui-internal-app-host vcp-ui-scope';
        host.setAttribute('aria-hidden', 'true');
        host.dataset.density = getDensity();
        host.hidden = true;
        document.querySelector('.container')?.before(host);
        return host;
    }

    function updateVisibility() { appTabHost?.updateVisibility(); }

    function setView(viewId) {
        appTabHost?.setView(viewId);
    }

    function openLaunchpad() {
        if (!mounted) return;
        launchpadController?.render();
        setView('launchpad');
    }

    function closeLaunchpad() {
        if (appTabHost?.activeViewId === 'launchpad') setView('home');
    }

    function openInternalApp(appId) {
        if (!mounted) return;
        const app = window.nextUiApps?.get(appId);
        if (!app) return;
        if (app.windowOnly) return app.openWindow();
        const native = nativeDescriptor(app);
        if (native && embeddedAppController?.supported) return openEmbeddedApp(native);
        const viewId = `app:${app.id}`;
        if (appTabHost.views.has(viewId)) {
            setView(viewId);
            return;
        }
        const host = ensureInternalHost();
        const container = document.createElement('section');
        container.className = 'next-ui-internal-app-view';
        container.dataset.appId = app.id;
        container.hidden = true;
        host.append(container);
        const viewScope = mountScope?.child(`next:internal-app:${app.id}`) || null;
        const tab = createTab({ id: viewId, title: app.title, icon: app.icon, iconSvg: app.iconSvg, scope: viewScope });
        const context = Object.freeze({
            close: () => closeView(viewId),
            activate: () => setView(viewId),
            feedback: window.VCPUI?.feedback,
            scope: viewScope,
            chat: chatCapabilities,
        });
        let disposer = null;
        try {
            disposer = app.mount(container, context) || null;
        } catch (error) {
            console.error(`[NextUiApps] Failed to mount ${app.id}:`, error?.stack || error?.message || error);
            container.textContent = `应用加载失败：${error.message}`;
        }
        if (viewScope) {
            viewScope.own(() => app.unmount?.(), `app-unmount:${app.id}`, 'ui-registration');
            if (typeof disposer === 'function' || typeof disposer?.dispose === 'function') {
                viewScope.own(disposer, `app-disposer:${app.id}`, 'ui-registration');
            }
        }
        appTabHost.register(viewId, { kind: 'internal', app, tab, container, disposer, scope: viewScope });
        setView(viewId);
    }

    function shouldDetachTab(event, startPoint) {
        const moved = Math.hypot(event.clientX - startPoint.clientX, event.clientY - startPoint.clientY);
        if (moved < 18) return false;
        const outsideWindow = event.screenX < window.screenX - 4
            || event.screenX > window.screenX + window.outerWidth + 4
            || event.screenY < window.screenY - 4
            || event.screenY > window.screenY + window.outerHeight + 4;
        const strip = document.querySelector('.next-ui-tab-strip')?.getBoundingClientRect();
        const pulledAwayFromStrip = strip
            ? event.clientY < strip.top - 32 || event.clientY > strip.bottom + 48
            : false;
        return outsideWindow || pulledAwayFromStrip;
    }

    function installDetachDrag(tab, viewId, scope = mountScope) {
        tab.title = '拖出标签可在独立窗口中打开';
        const bind = (target, type, handler, options) => scope
            ? scope.listen(target, type, handler, options, `detach:${viewId}:${type}`)
            : target.addEventListener(type, handler, options);
        bind(tab, 'pointerdown', event => {
            if (event.button !== 0 || event.target.closest('.next-ui-tab-close')) return;
            const startPoint = {
                clientX: event.clientX,
                clientY: event.clientY,
                screenX: event.screenX,
                screenY: event.screenY
            };
            let dragging = false;
            let releaseMove;
            let releaseUp;
            let releaseCancel;
            tab.setPointerCapture?.(event.pointerId);

            const finish = async (finishEvent, cancelled = false) => {
                if (scope) {
                    void releaseMove?.();
                    void releaseUp?.();
                    void releaseCancel?.();
                } else {
                    tab.removeEventListener('pointermove', move);
                    tab.removeEventListener('pointerup', up);
                    tab.removeEventListener('pointercancel', cancel);
                }
                tab.classList.remove('is-dragging');
                document.body.classList.remove('next-ui-tab-dragging');
                if (!dragging || cancelled || !shouldDetachTab(finishEvent, startPoint)) return;
                suppressedTabClicks.add(viewId);
                await detachView(viewId, { x: finishEvent.screenX, y: finishEvent.screenY });
            };
            const move = moveEvent => {
                if (!dragging && Math.hypot(moveEvent.clientX - startPoint.clientX, moveEvent.clientY - startPoint.clientY) >= 6) {
                    dragging = true;
                    tab.classList.add('is-dragging');
                    document.body.classList.add('next-ui-tab-dragging');
                }
            };
            const up = upEvent => finish(upEvent);
            const cancel = cancelEvent => finish(cancelEvent, true);
            releaseMove = bind(tab, 'pointermove', move);
            releaseUp = bind(tab, 'pointerup', up, { once: true });
            releaseCancel = bind(tab, 'pointercancel', cancel, { once: true });
        });
    }

    function nativeDescriptor(app) {
        if (typeof app?.nativeView !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(app.nativeView)) return null;
        return { id: app.id, name: app.title, icon: app.launchpadIcon, embed: true,
            action: `native-${app.nativeView}`, detachable: typeof app.openWindow === 'function' };
    }

    async function openEmbeddedAppInternal(app) {
        if (!mounted) return;
        const generation = mountGeneration;
        if (!embeddedAppController?.supported) {
            await window.trayManager?.launchApp(app);
            return;
        }
        const viewId = `app:${app.id}`;
        const existingView = appTabHost.views.get(viewId);
        if (existingView) {
            // A child WebContents can close before its asynchronous state
            // notification removes the renderer tab. Reusing that stale tab
            // leaves the user looking at an empty native Surface and prevents
            // a new session from being created. Main is the session authority:
            // reconcile before treating an existing renderer view as reusable.
            try {
                const authoritative = await embeddedAppController.list();
                if (!mounted || generation !== mountGeneration) return;
                const sessionExists = authoritative?.sessions?.some(session => session.action === existingView.action);
                if (sessionExists) {
                    setView(viewId);
                    return;
                }
                closeView(viewId, { skipEmbeddedClose: true });
            } catch (error) {
                // If Main cannot be queried, preserve the existing renderer
                // view rather than risk creating a duplicate native session.
                console.warn(`[NextUI] Failed to reconcile embedded app ${app.id} before reopen:`, error);
                setView(viewId);
                return;
            }
        }
        const host = ensureInternalHost();
        const container = document.createElement('section');
        container.className = 'next-ui-internal-app-view next-ui-embedded-app-view';
        container.dataset.appId = app.id;
        container.dataset.state = 'loading';
        container.hidden = true;
        container.innerHTML = '<div class="next-ui-embedded-app-status"><span class="vcp-ui-icon" aria-hidden="true">progress_activity</span><span>正在打开应用…</span></div>';
        host.append(container);
        const viewScope = mountScope?.child(`next:embedded-app:${app.id}`) || null;
        const tab = createTab({
            id: viewId,
            title: app.name,
            iconSvg: window.trayManager?.getIcon(app.icon),
            closeLabel: `关闭${app.name}标签`,
            scope: viewScope
        });
        const resizeObserver = typeof ResizeObserver === 'undefined'
            ? null
            : new ResizeObserver(() => {
                const view = appTabHost.views.get(viewId);
                if (view && appTabHost.activeViewId === viewId) syncEmbeddedBounds(view);
            });
        const view = { kind: 'embedded', app, action: app.action, tab, container, resizeObserver, scope: viewScope };
        appTabHost.register(viewId, view);
        if (resizeObserver && viewScope) viewScope.observe(resizeObserver, container, undefined, `embedded-resize:${app.id}`);
        else resizeObserver?.observe(container);
        if (app.detachable !== false) installDetachDrag(tab, viewId, viewScope);
        setView(viewId);

        try {
            const result = await embeddedAppController.create(app.action, viewScope);
            if (!mounted || generation !== mountGeneration || !appTabHost.views.has(viewId)) {
                if (result?.success) await embeddedAppController.close(app.action);
                return;
            }
            if (!result?.success) throw new Error(result?.error || '应用无法内嵌打开。');
            container.dataset.state = 'ready';
            const statusNode = container.querySelector('.next-ui-embedded-app-status');
            if (statusNode) statusNode.remove();
            if (appTabHost.activeViewId === viewId && !restoringTabs) {
                syncEmbeddedActivation();
            }
        } catch (error) {
            console.error(`[NextUI] Failed to open embedded app ${app.id}:`, error);
            container.dataset.state = 'error';
            container.replaceChildren(createEmbeddedAppError(error.message || '应用加载失败'));
        }
    }

    // The error text comes from the app or its process, so it goes in as text.
    function createEmbeddedAppError(message) {
        const status = document.createElement('div');
        status.className = 'next-ui-embedded-app-status is-error';
        const icon = document.createElement('span');
        icon.className = 'vcp-ui-icon';
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = 'error';
        const text = document.createElement('span');
        text.textContent = String(message);
        status.append(icon, text);
        return status;
    }

    function openEmbeddedApp(app) {
        return trackTabPromise(`open:${app?.action || app?.id || 'unknown'}`, openEmbeddedAppInternal(app));
    }

    async function detachView(viewId, point) {
        const view = appTabHost.views.get(viewId);
        if (!view || view.kind !== 'embedded') return;
        view.tab.classList.add('is-detaching');
        try {
            const result = await embeddedAppController?.detach(view.action, point, view.scope || mountScope);
            if (!result?.success) throw new Error(result?.error || '无法打开独立窗口。');
            closeView(viewId, { skipEmbeddedClose: true });
        } catch (error) {
            view.tab.classList.remove('is-detaching');
            window.VCPUI?.feedback?.toast?.(error.message || '标签拖出失败', { variant: 'error' });
        }
    }

    function closeView(viewId, options = {}) {
        if (viewId === 'launchpad') {
            closeLaunchpad();
            return;
        }
        const view = appTabHost.views.get(viewId);
        if (!view) return;
        try {
            if (view.kind === 'embedded') {
                // Disconnect before detaching the observed container. Waiting
                // for asynchronous Scope unwinding lets ResizeObserver queue a
                // final record that retains the removed view subtree.
                view.resizeObserver?.disconnect();
                if (!options.skipEmbeddedClose) {
                    trackTabPromise(`close:${view.action}`, embeddedAppController?.close(view.action) || Promise.resolve()).catch(error => {
                        console.warn(`[NextUI] Failed to close embedded app ${view.action}:`, error);
                    });
                }
                view.container.replaceChildren();
            } else {
                if (!view.scope) {
                    if (typeof view.disposer === 'function') view.disposer();
                    view.app.unmount?.();
                }
            }
        } catch (error) {
            console.error(`[NextUiApps] Failed to unmount ${view.app?.id || view.action}:`, error);
        }
        if (view.scope) {
            trackTabPromise(`dispose:${viewId}`, view.scope.dispose(`view-closed:${viewId}`)).catch(error => {
                console.error(`[NextUiApps] Failed to dispose ${viewId}:`, error);
            });
        }
        appTabHost.unregister(viewId);
    }

    async function restoreTabSessionInternal() {
        if (!mounted || restoringTabs) return;
        const generation = mountGeneration;
        restoringTabs = true;
        try {
            const apps = window.trayManager?.getApps?.() || [];
            let authoritative = { sessions: [], activeAction: null };
            try {
                authoritative = await embeddedAppController?.list() || authoritative;
            } catch (error) {
                console.warn('[NextUI] Failed to reconcile embedded app sessions:', error);
            }
            if (!mounted || generation !== mountGeneration) return;

            // Reconciliation can be retriggered by a late catalog event after
            // the persisted restore has already completed. Use the live tab
            // snapshot as the fallback; resetting to a synthetic Home state
            // would hide the just-restored native application.
            const restoreState = pendingTabRestore || appTabHost.snapshot();
            const descriptors = [...restoreState.tabs];
            for (const session of authoritative.sessions || []) {
                const app = apps.find(candidate => candidate.action === session.action && candidate.embed);
                if (!app || descriptors.some(descriptor => descriptor.kind === 'embedded' && descriptor.id === app.id)) continue;
                descriptors.push({ kind: 'embedded', id: app.id });
            }
            if (!descriptors.length) {
                pendingTabRestore = null;
                return;
            }
            const authoritativeActiveApp = apps.find(candidate => (
                candidate.action === authoritative.activeAction && candidate.embed
            ));
            const requestedActive = authoritativeActiveApp
                ? `app:${authoritativeActiveApp.id}`
                : restoreState.activeViewId;
            const unresolved = [];
            for (const descriptor of descriptors) {
                if (!mounted || generation !== mountGeneration) return;
                if (descriptor.kind === 'internal') {
                    if (!window.nextUiApps?.get(descriptor.id)) {
                        unresolved.push(descriptor);
                        continue;
                    }
                    if (!window.nextUiApps.get(descriptor.id)?.windowOnly) openInternalApp(descriptor.id);
                    continue;
                }
                const app = nativeDescriptor(window.nextUiApps?.get?.(descriptor.id)) ||
                    window.trayManager?.getApps?.().find(candidate => candidate.id === descriptor.id && candidate.embed);
                if (!app) {
                    unresolved.push(descriptor);
                    continue;
                }
                await openEmbeddedApp(app);
                if (!mounted || generation !== mountGeneration) return;
            }
            pendingTabRestore = unresolved.length ? { ...restoreState, tabs: unresolved } : null;
            if (requestedActive === 'home' || requestedActive === 'launchpad' || appTabHost.views.has(requestedActive)) {
                appTabHost.setView(requestedActive, { persist: false });
            }
        } finally {
            restoringTabs = false;
            persistTabSession();
            if (mounted && generation === mountGeneration) syncEmbeddedActivation();
        }
    }

    function restoreTabSession() {
        return trackTabPromise('restore-session', restoreTabSessionInternal());
    }

    async function closeAllInternalApps(options = {}) {
        const preservedSession = options.preserveSession ? appTabHost.snapshot() : null;
        const embeddedActions = [...appTabHost.views.values()]
            .filter(view => view.kind === 'embedded')
            .map(view => view.action);
        // Native WebContentsViews paint above the renderer DOM. Hide them in
        // Main before the page is allowed to cross back to Classic, then
        // destroy the sessions. The local host can be removed immediately.
        const hidePromise = embeddedAppController?.hide?.() || Promise.resolve({ success: true });
        if (preservedSession) restoringTabs = true;
        [...appTabHost.views.keys()].forEach(viewId => closeView(viewId, { skipEmbeddedClose: true }));
        closeLaunchpad();
        window.VCPUI?.feedback.cancelAll();
        document.getElementById('nextUiInternalAppHost')?.remove();
        setView('home');
        if (preservedSession) {
            restoringTabs = false;
            sessionStorage.setItem(TAB_SESSION_KEY, JSON.stringify(preservedSession));
        }
        try {
            await hidePromise;
        } catch (error) {
            console.warn('[NextUI] Failed to hide embedded apps before teardown:', error);
        }
        try {
            await embeddedAppController?.closeAll(embeddedActions);
        } catch (error) {
            console.warn('[NextUI] Failed to close all embedded apps:', error);
        }
    }

    function closeCreateDialog() { creationController?.close(); }

    function openCreateDialog() { return creationController?.open(); }

    function setupEmbeddedAppState() {
        embeddedAppController?.mount(mountScope, payload => {
            const view = [...appTabHost.views.values()].find(candidate => candidate.kind === 'embedded' && candidate.action === payload?.action);
            if (!view) return;
            if (payload?.state === 'closed') {
                const generation = mountGeneration;
                const viewId = `app:${view.app.id}`;
                // A close notification can cross a renderer reload after Main
                // has already created/reused a newer session for the same
                // action. Reconcile with Main before removing the replacement
                // renderer's tab; the event itself has no session generation.
                Promise.resolve(embeddedAppController.list()).then(state => {
                    if (!mounted || generation !== mountGeneration || appTabHost.views.get(viewId) !== view) return;
                    const stillOpen = state?.sessions?.some(session => session.action === view.action);
                    if (stillOpen) {
                        syncEmbeddedActivation();
                        return;
                    }
                    closeView(viewId, { skipEmbeddedClose: true });
                }).catch(error => {
                    console.warn(`[NextUI] Failed to reconcile closed embedded app ${view.action}:`, error);
                    if (mounted && generation === mountGeneration && appTabHost.views.get(viewId) === view) {
                        closeView(viewId, { skipEmbeddedClose: true });
                    }
                });
                return;
            }
            if (payload?.state !== 'error') return;
            view.container.dataset.state = 'error';
            view.container.replaceChildren(createEmbeddedAppError(payload.error || '应用运行异常'));
        });
    }

    function mountNativeTooltipBridge(scope) {
        if (!scope) return;
        // 只按元素记原始属性，不持有元素：被移出页面的节点要能回收。卸载时从页面上还在的节点里还原
        const converted = new WeakMap();
        const isExcluded = element => element.closest?.('#nextUiInternalAppHost, #vchatAppTray') || (element.matches?.('input, select, textarea') && element.closest?.('.vcp-settings-schema-surface, .settings-sidebar-surface-view'));
        const convert = element => {
            if (!(element instanceof Element) || isExcluded(element) || !element.hasAttribute('title')) return;
            const title = element.getAttribute('title')?.trim();
            if (!title) return;
            const existing = converted.get(element);
            if (existing) {
                existing.title = title;
                element.dataset.tooltip = title;
                element.removeAttribute('title');
                return;
            }
            const originalDataTooltip = element.getAttribute('data-tooltip');
            const originalAriaLabel = element.getAttribute('aria-label');
            const addedAriaLabel = !originalAriaLabel && element.matches('button, a, input, select, textarea, [role]');
            converted.set(element, { title, originalDataTooltip, originalAriaLabel, addedAriaLabel });
            element.dataset.tooltip = title;
            element.removeAttribute('title');
            if (addedAriaLabel) element.setAttribute('aria-label', title);
        };
        const scan = root => {
            if (root instanceof Element) convert(root);
            root?.querySelectorAll?.('[title]').forEach(convert);
        };
        scan(document.body);
        const observer = new MutationObserver(records => {
            records.forEach(record => {
                if (record.type === 'attributes') scan(record.target);
                record.addedNodes.forEach(node => scan(node));
            });
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['title'] });

        const host = document.createElement('div');
        host.className = 'next-ui-tooltip-layer vcp-ui-scope';
        host.hidden = true;
        host.setAttribute('aria-hidden', 'true');
        const bubble = document.createElement('div');
        bubble.className = 'next-ui-tooltip-bubble';
        bubble.setAttribute('role', 'tooltip');
        host.append(bubble);
        document.body.append(host);
        let activeTarget = null;
        let showTimer = null;
        const hide = () => {
            if (showTimer) clearTimeout(showTimer);
            showTimer = null;
            activeTarget = null;
            host.hidden = true;
            host.style.removeProperty('z-index');
        };
        const position = () => {
            if (!activeTarget || host.hidden) return;
            const rect = activeTarget.getBoundingClientRect();
            const bubbleRect = bubble.getBoundingClientRect();
            const gap = 8;
            const margin = 8;
            let placement = activeTarget.dataset.tooltipPlacement;
            if (placement !== 'bottom' && placement !== 'top') placement = rect.top < bubbleRect.height + gap + margin ? 'bottom' : 'top';
            let left = rect.left + rect.width / 2;
            left = Math.max(margin + bubbleRect.width / 2, Math.min(window.innerWidth - margin - bubbleRect.width / 2, left));
            let top = placement === 'bottom' ? rect.bottom + gap : rect.top - bubbleRect.height - gap;
            if (placement === 'top' && top < margin) {
                placement = 'bottom';
                top = rect.bottom + gap;
            }
            host.dataset.placement = placement;
            host.style.left = `${left}px`;
            host.style.top = `${Math.max(margin, top)}px`;
        };
        const show = target => {
            if (!target?.isConnected || isExcluded(target)) return;
            activeTarget = target;
            // Body portal does not inherit its anchor's stacking context.
            // Lift tooltip only when its anchor belongs to an elevated popover/modal/floating window.
            const ownerLayer = target.closest('.tavern-popover, .modal-floating-nonmodal, .vcp-ui-modal-overlay, .modal.active');
            if (ownerLayer) {
                const layer = Number.parseInt(window.getComputedStyle(ownerLayer).zIndex, 10);
                const fallbackLayer = ownerLayer.classList.contains('tavern-popover') ? 5000 : 1400;
                host.style.zIndex = String((Number.isFinite(layer) ? layer : fallbackLayer) + 1);
            } else {
                host.style.removeProperty('z-index');
            }
            bubble.textContent = target.dataset.tooltip || '';
            host.hidden = false;
            requestAnimationFrame(position);
        };
        const targetFor = event => event.target?.closest?.('[data-tooltip]');
        const onPointerOver = event => {
            const target = targetFor(event);
            if (!target || isExcluded(target) || (event.relatedTarget && target.contains(event.relatedTarget))) return;
            if (showTimer) clearTimeout(showTimer);
            showTimer = setTimeout(() => show(target), 120);
        };
        const onPointerOut = event => {
            const target = targetFor(event);
            if (target && event.relatedTarget && target.contains(event.relatedTarget)) return;
            hide();
        };
        const onFocusIn = event => {
            const target = targetFor(event);
            if (target && !isExcluded(target)) showTimer = setTimeout(() => show(target), 120);
        };
        const onFocusOut = () => hide();
        scope.listen(document, 'mouseover', onPointerOver, undefined, 'tooltip-pointer-over');
        scope.listen(document, 'mouseout', onPointerOut, undefined, 'tooltip-pointer-out');
        scope.listen(document, 'focusin', onFocusIn, undefined, 'tooltip-focus-in');
        scope.listen(document, 'focusout', onFocusOut, undefined, 'tooltip-focus-out');
        scope.listen(window, 'scroll', hide, true, 'tooltip-scroll');
        scope.listen(window, 'resize', hide, undefined, 'tooltip-resize');
        scope.own(() => {
            hide();
            host.remove();
            observer.disconnect();
            document.querySelectorAll('[data-tooltip]').forEach(element => {
                const record = converted.get(element);
                if (!record) return;
                converted.delete(element);
                const { title, originalDataTooltip, originalAriaLabel, addedAriaLabel } = record;
                element.setAttribute('title', title);
                if (originalDataTooltip === null) delete element.dataset.tooltip;
                else element.setAttribute('data-tooltip', originalDataTooltip);
                if (addedAriaLabel) {
                    if (originalAriaLabel === null) element.removeAttribute('aria-label');
                    else element.setAttribute('aria-label', originalAriaLabel);
                }
            });
        }, 'next:native-tooltip-bridge', 'observer');
    }

    function mount() {
        if (mounted) return;
        if (teardownPromise) return teardownPromise.then(() => mount());
        const finishMountTiming = window.VCPPerformance?.begin?.('next.mount');
        const OverlayCoordinator = window.VCPNextShell?.OverlayCoordinator;
        const EscapeDispatcher = window.VCPNextShell?.EscapeDispatcher;
        const EmbeddedAppController = window.VCPNextShell?.EmbeddedAppController;
        const AppTabHost = window.VCPNextShell?.AppTabHost;
        const AssistantSearchController = window.VCPNextShell?.AssistantSearchController;
        const AccountMenuController = window.VCPNextShell?.AccountMenuController;
        const NotificationMenuController = window.VCPNextShell?.NotificationMenuController;
        const LaunchpadController = window.VCPNextShell?.LaunchpadController;
        const CreationController = window.VCPNextShell?.CreationController;
        if (!OverlayCoordinator) throw new Error('OverlayCoordinator is unavailable.');
        if (!EscapeDispatcher) throw new Error('EscapeDispatcher is unavailable.');
        if (!EmbeddedAppController) throw new Error('EmbeddedAppController is unavailable.');
        if (!AppTabHost) throw new Error('AppTabHost is unavailable.');
        if (!AssistantSearchController) throw new Error('AssistantSearchController is unavailable.');
        if (!AccountMenuController) throw new Error('AccountMenuController is unavailable.');
        if (!NotificationMenuController) throw new Error('NotificationMenuController is unavailable.');
        if (!LaunchpadController) throw new Error('LaunchpadController is unavailable.');
        if (!CreationController) throw new Error('CreationController is unavailable.');
        mounted = true;
        mountGeneration += 1;
        const LifecycleScope = window.VCPLifecycle?.LifecycleScope;
        mountScope = LifecycleScope ? new LifecycleScope('next:tab-host') : null;
        mountAbortController = mountScope ? null : new AbortController();
        escapeDispatcher = new EscapeDispatcher({ document });
        escapeDispatcher.mount(mountScope);
        settingsEscapeDisposer = escapeDispatcher.register({
            priority: 20,
            isActive: () => {
                const modal = document.getElementById('globalSettingsModal');
                if (modal?.classList.contains('active') !== true) return false;
                // 设置搜索和改名自己处理 Esc，不能连整页一起关掉
                if (modal.querySelector('.vcp-uiux-settings-search.is-open .vcp-uiux-settings-search-input:focus, .agent-name-wrapper.is-editing #userName:focus')) {
                    return false;
                }
                if (document.querySelector(
                    '.vcp-ui-modal-overlay, .vcp-uiux-modal-root, .vcp-uiux-primitive-menu:not([hidden]), .vcp-uiux-menu-portal:not([hidden]), .vcp-uiux-popup-select-card:not([hidden]), wa-dialog[open], .confirm-dialog-overlay.visible, [data-vcp-modal-shell="true"], #regexRuleModal.active, #avatarCropperModal.active, #modelSelectModal.active, #createGroupModal.active, #forwardMessageModal.active, #filterRuleEditorModal.active, #toolAutoApprovalRuleEditorModal.active'
                )) {
                    return false;
                }
                const globalZ = Number.parseInt(window.getComputedStyle(modal).zIndex || '0', 10) || 0;
                const higherFloating = [...document.querySelectorAll('.modal-floating-nonmodal.active')]
                    .some(other => other !== modal && (Number.parseInt(window.getComputedStyle(other).zIndex || '0', 10) || 0) >= globalZ);
                return !higherFloating;
            },
            close: () => {
                if (typeof window.uiHelperFunctions?.closeModal !== 'function') return false;
                window.uiHelperFunctions.closeModal('globalSettingsModal');
                return true;
            },
        });
        if (mountScope) mountScope.own(settingsEscapeDisposer, 'next:settings-escape-owner', 'controller');
        releaseWindowState = window.MainChatCommands?.subscribeWindowState?.(syncWindowControl) || null;
        if (mountScope && releaseWindowState) mountScope.own(releaseWindowState, 'next:window-state', 'subscription');
        appTabHost = new AppTabHost({
            document,
            storage: sessionStorage,
            sessionKey: TAB_SESSION_KEY,
            canPersist: () => !restoringTabs,
            onActivate: (viewId, activeView) => {
                launchpadController?.setActive(mounted && viewId === 'launchpad');
                if (mounted && !restoringTabs && activeView?.kind === 'embedded') {
                    dismissNonModalFloatingOverlays();
                }
                syncEmbeddedActivation();
                if (mounted && viewId === 'home') {
                    const messageInput = document.getElementById('messageInput');
                    if (messageInput) window.uiHelperFunctions?.autoResizeTextarea?.(messageInput);
                }
            },
            onCloseRequested: closeView,
            suppressedClicks: suppressedTabClicks,
        });
        appTabHost.mount(mountScope);
        assistantSearchController = new AssistantSearchController({
            document,
            filter: value => window.uiHelperFunctions?.filterAgentList?.(value),
            escapeDispatcher,
        });
        assistantSearchController.mount(mountScope);
        accountMenuController = new AccountMenuController({
            window,
            document,
            getSettings: () => chatCapabilities?.settings?.get?.() || {},
            openSettings: () => window.uiHelperFunctions?.openModal?.('globalSettingsModal'),
            openAppearance: trigger => window.VCPAppearanceStudio?.open?.({ trigger }),
            openThemes: () => (window.chatAPI || window.electronAPI)?.openThemesWindow?.(),
            setThemeMode: mode => window.VCPAppearanceStudio?.setThemeMode?.(mode, { source: 'account-menu' }),
            toggleTheme: () => window.MainChatCommands?.toggleTheme?.(),
            syncAppearance: () => window.VCPAppearanceStudio?.syncAccountMenuValue?.(),
            setIcon: (element, icon) => window.VCPIcons?.set?.(element, icon),
            subscribeTheme: (listener, options) => window.uiManager?.subscribeTheme?.(listener, options),
            escapeDispatcher,
        });
        accountMenuController.mount(mountScope);
        notificationMenuController = new NotificationMenuController({
            window,
            document,
            commands: () => window.MainChatCommands,
            filterManager: window.filterManager,
            showToast: (message, variant) => window.uiHelperFunctions?.showToastNotification?.(message, variant),
            escapeDispatcher,
        });
        notificationMenuController.mount(mountScope);
        launchpadController = new LaunchpadController({
            document,
            getExternalApps: () => window.trayManager?.getApps?.() || [],
            getInternalApps: () => window.nextUiApps?.list?.() || [],
            getIcon: icon => window.trayManager?.getIcon?.(icon) || '',
            openExternal: app => window.trayManager?.launchApp?.(app),
            openEmbedded: openEmbeddedApp,
            openInternal: openInternalApp,
        });
        launchpadController.mount(mountScope);
        embeddedAppController = new EmbeddedAppController({ getApi: getDesktopApi });
        overlayCoordinator = new OverlayCoordinator({
            document,
            hideEmbeddedView: () => embeddedAppController?.hide(),
            reconcileEmbeddedView: syncEmbeddedActivation,
        });
        overlayCoordinator.mount(mountScope);
        const creationOverlayCoordinator = overlayCoordinator;
        creationController = new CreationController({
            window,
            document,
            getUi: () => window.VCPUI,
            getApi: getDesktopApi,
            commands: () => window.MainChatCommands,
            getDensity,
            acquireOverlay: owner => creationOverlayCoordinator.acquire(owner),
            releaseOverlay: owner => creationOverlayCoordinator.release(owner),
            showUnavailable: message => window.uiHelperFunctions?.showToastNotification?.(
                message || '创建功能尚未准备好，请稍后重试。',
                'error'
            ),
        });
        creationController.mount(mountScope);
        const stopWeather = window.VCPNextShell?.mountTopbarWeather?.(document.getElementById('nextUiWeather'), getDesktopApi());
        if (stopWeather) {
            if (mountScope) mountScope.own(stopWeather, 'next:topbar-weather', 'controller');
            else mountAbortController.signal.addEventListener('abort', stopWeather, { once: true });
        }
        mountNativeTooltipBridge(mountScope);
        syncDensity();
        observeSidebarWidth();
        setupEmbeddedAppState();
        pendingTabRestore = readTabSession();
        listen(document.getElementById('nextUiCreateItemBtn'), 'click', openCreateDialog);
        listen(document.getElementById('nextUiHomeTab'), 'click', () => setView('home'));
        listen(document.getElementById('nextUiAddTabBtn'), 'click', openLaunchpad);
        listen(document.getElementById('nextUiThemeStoreBtn'), 'click', () => window.MainChatCommands?.openThemes?.());
        listen(document.getElementById('nextUiThemeBtn'), 'click', () => window.MainChatCommands?.toggleTheme?.());
        listen(document.getElementById('nextUiSettingsBtn'), 'click', () => window.MainChatCommands?.openSettings?.());
        listen(document.getElementById('nextUiMinimizeToTrayBtn'), 'click', () => window.MainChatCommands?.minimizeToTray?.());
        listen(document.getElementById('nextUiMinimizeBtn'), 'click', () => window.MainChatCommands?.minimize?.());
        listen(document.getElementById('nextUiMaximizeBtn'), 'click', () => window.MainChatCommands?.toggleMaximize?.());
        listen(document.getElementById('nextUiCloseBtn'), 'click', () => window.MainChatCommands?.close?.());
        listen(window, 'next-ui-apps-changed', event => {
            if (event.detail?.action === 'unregistered') closeView(`app:${event.detail.id}`);
            launchpadController?.render();
            void restoreTabSession();
        });
        listen(window, 'vcp-ui-density-changed', event => {
            const density = event.detail?.density;
            if (!density) return;
            localStorage.setItem('vcpchat.uiDensity', density);
            syncDensity(density);
        });
        queueMicrotask(() => { void restoreTabSession(); });
        finishMountTiming?.({ status: 'mounted' });
    }

    function unmount() {
        if (!mounted) return teardownPromise || Promise.resolve();
        mounted = false;
        launchpadController?.setActive(false);
        mountGeneration += 1;
        if (!mountScope) mountAbortController?.abort();
        if (!mountScope) {
            notificationMenuController?.dispose();
            escapeDispatcher?.dispose();
        }
        if (!mountScope) releaseWindowState?.();
        releaseWindowState = null;
        mountAbortController = null;
        sidebarResizeObserver?.disconnect();
        sidebarResizeObserver = null;
        if (!mountScope) {
            embeddedAppController?.dispose();
            appTabHost?.dispose();
            assistantSearchController?.dispose();
            accountMenuController?.dispose();
            notificationMenuController?.dispose();
            launchpadController?.dispose();
            creationController?.dispose();
        }
        pendingTabRestore = null;
        restoringTabs = false;
        closeCreateDialog();
        const coordinatorToDispose = overlayCoordinator;
        overlayCoordinator = null;
        coordinatorToDispose?.dispose();
        const scopeToDispose = mountScope;
        mountScope = null;
        const pending = Promise.allSettled([
            closeAllInternalApps({ preserveSession: true }),
            scopeToDispose?.dispose('leave-next') || Promise.resolve(),
        ]).then(results => {
            results.forEach(result => {
                if (result.status === 'rejected') {
                    console.error('[NextUI] Teardown resource failed; mode transition will continue:', result.reason);
                }
            });
        });
        const wrapped = pending.finally(() => {
            if (teardownPromise === wrapped) teardownPromise = null;
        });
        teardownPromise = wrapped;
        publishTabSettlement();
        wrapped.finally(publishTabSettlement).catch(() => {});
        document.body.classList.remove('next-ui-tab-dragging');
        return wrapped;
    }

    async function acquireOverlay(owner = Symbol('next-ui-overlay')) {
        if (!overlayCoordinator) throw new Error('Next UI overlay coordinator is not mounted.');
        return overlayCoordinator.acquire(owner);
    }

    function releaseOverlay(owner) {
        overlayCoordinator?.release(owner);
    }

    function init() {
        if (initialized) return;
        initialized = true;
        mount();
    }

    function provideChatCapabilities(capabilities) {
        if (!capabilities || !capabilities.repository || typeof capabilities.getSnapshot !== 'function'
            || typeof capabilities.createRenderer !== 'function' || !capabilities.manager) {
            throw new TypeError('Next UI chat capabilities require repository, state snapshot, renderer factory and manager.');
        }
        chatCapabilities = Object.freeze({
            repository: capabilities.repository,
            getSnapshot: capabilities.getSnapshot,
            createRenderer: capabilities.createRenderer,
            manager: capabilities.manager,
            presentation: capabilities.presentation || null,
            settings: capabilities.settings || null,
        });
        return () => {
            if (chatCapabilities?.repository === capabilities.repository) chatCapabilities = null;
        };
    }

    // Internal applications may need to enter the shared VCPChat Agent/Group
    // creation flow.  Expose the action itself rather than asking them to
    // synthesize a click on #nextUiCreateItemBtn: that element is part of a
    // renderable sidebar and may be replaced while the Next UI changes mode.
    // The action owns no Agent Runtime state; it only opens the existing
    // VCPChat configuration modal.
    window.VCPNextShellController = Object.freeze({
        init,
        mount,
        unmount,
        isMounted: () => mounted,
        openAccountMenu: () => accountMenuController?.open(),
        openLaunchpad,
        openCreateDialog,
        openInternalApp,
        openEmbeddedApp,
        closeView,
        setView,
        acquireOverlay,
        releaseOverlay,
        provideChatCapabilities,
        getDiagnostics: () => Object.freeze({
            mounted,
            generation: mountGeneration,
            activeViewId: appTabHost?.activeViewId || 'home',
            openViews: Object.freeze([...(appTabHost?.views?.keys?.() || [])]),
            overlay: overlayCoordinator?.snapshot?.() || null,
            embedded: embeddedAppController?.getState?.() || null,
            appTabs: getTabSettlementSnapshot(),
        }),
        getAppTabSnapshot: getTabSettlementSnapshot,
        whenAppTabsSettled: whenTabsSettled,
    });
})();
