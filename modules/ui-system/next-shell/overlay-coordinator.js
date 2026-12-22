/*
 * OverlayCoordinator
 *
 * Owns the relationship between renderer overlays and native embedded views.
 * A renderer overlay acquires a lease before it becomes visible. The first
 * lease hides the native view; releasing the last lease reconciles the view
 * selected by AppTabHost. Modal visibility events are translated into the
 * same lease protocol so there is only one overlay authority.
 */
(function installOverlayCoordinator(globalObject, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (globalObject) {
        const namespace = globalObject.VCPNextShell || {};
        globalObject.VCPNextShell = Object.freeze({ ...namespace, ...api });
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function createOverlayCoordinatorApi() {
    'use strict';

    class OverlayCoordinator {
        constructor(options = {}) {
            this.document = options.document || globalThis.document;
            this.hideEmbeddedView = options.hideEmbeddedView || (() => Promise.resolve());
            this.reconcileEmbeddedView = options.reconcileEmbeddedView || (() => {});
            this.warn = options.warn || ((...args) => console.warn(...args));
            this.owners = new Set();
            this.modalOwners = new Map();
            this.scope = null;
            this.abortController = null;
            this.mounted = false;
        }

        get active() {
            this.pruneStaleModalOwners();
            return this.owners.size > 0;
        }

        pruneStaleModalOwners() {
            if (!this.modalOwners.size) return false;
            let pruned = false;
            const view = this.document?.defaultView;
            for (const [modalId, record] of [...this.modalOwners.entries()]) {
                const root = record.root || this.document?.getElementById?.(modalId) || null;
                if (!root) continue;
                const activeClass = root.classList ? root.classList.contains('active') : true;
                if (activeClass) record.hadActiveClass = true;
                const pendingActivation = !activeClass && record.hadActiveClass === false;
                const hiddenAttr = root.hidden === true || root.getAttribute?.('aria-hidden') === 'true';
                const innerOverlay = modalId === 'globalSearchModal'
                    ? (root.querySelector?.('#global-search-modal') || this.document?.getElementById?.('global-search-modal'))
                    : null;
                const computed = root.isConnected && typeof view?.getComputedStyle === 'function'
                    ? view.getComputedStyle(root)
                    : null;
                const hiddenStyle = root.style?.display === 'none'
                    || innerOverlay?.style?.display === 'none'
                    || (!pendingActivation && (computed?.display === 'none' || computed?.visibility === 'hidden'));
                if (!root.isConnected || (!activeClass && !pendingActivation) || hiddenAttr || hiddenStyle) {
                    this.modalOwners.delete(modalId);
                    if (this.owners.delete(record.owner)) pruned = true;
                }
            }
            if (pruned && this.owners.size === 0) this.dispatchState(false);
            return pruned;
        }

        mount(scope = null) {
            if (this.mounted) return;
            this.mounted = true;
            this.scope = scope;
            const handler = event => this.handleModalVisibilityChanged(event);
            if (scope) {
                scope.listen(this.document, 'modal-visibility-changed', handler, undefined, 'overlay:modal-visibility');
                scope.own(() => this.dispose(), 'overlay-coordinator', 'controller');
            } else {
                const AbortControllerConstructor = this.document.defaultView?.AbortController || AbortController;
                this.abortController = new AbortControllerConstructor();
                this.document.addEventListener('modal-visibility-changed', handler, { signal: this.abortController.signal });
            }
            this.reconcileVisibleModals();
        }

        dispatchState(active) {
            const CustomEventConstructor = this.document.defaultView?.CustomEvent || CustomEvent;
            this.document.dispatchEvent(new CustomEventConstructor('next-ui-overlay-changed', { detail: { active } }));
        }

        async acquire(owner = Symbol('next-ui-overlay')) {
            if (!this.mounted) throw new Error('OverlayCoordinator must be mounted before acquiring a lease.');
            const wasEmpty = this.owners.size === 0;
            this.owners.add(owner);
            if (wasEmpty) this.dispatchState(true);
            try {
                await this.hideEmbeddedView();
            } catch (error) {
                const removed = this.owners.delete(owner);
                if (removed && this.owners.size === 0) this.dispatchState(false);
                this.warn('[NextUI] Failed to hide embedded app for overlay:', error);
                throw error;
            } finally {
                // A lease can be released while hide IPC is still pending. A
                // late hide result must never become the final native state.
                if (!this.owners.has(owner)) this.reconcileEmbeddedView();
            }
            return owner;
        }

        release(owner) {
            if (!this.owners.delete(owner)) return false;
            if (this.owners.size === 0) this.dispatchState(false);
            this.reconcileEmbeddedView();
            return true;
        }

        handleModalVisibilityChanged(event) {
            const modalId = event.detail?.modalId;
            if (typeof modalId !== 'string' || !modalId) return;
            if (event.detail?.active === true) {
                const existing = this.modalOwners.get(modalId);
                const nextRoot = event.detail?.root || this.document.getElementById(modalId) || null;
                const hasActiveClass = nextRoot?.classList ? nextRoot.classList.contains('active') : true;
                if (existing) {
                    // Reopening retains its lease, but closes belong to the
                    // latest root/generation emitted by uiHelper.openModal().
                    existing.root = nextRoot || existing.root;
                    existing.generation = event.detail?.generation ?? existing.generation;
                    existing.hadActiveClass = Boolean(existing.root?.classList ? existing.root.classList.contains('active') : true);
                    return;
                }
                const owner = Symbol(`modal-overlay:${modalId}`);
                this.modalOwners.set(modalId, {
                    owner,
                    root: nextRoot,
                    generation: event.detail?.generation ?? null,
                    hadActiveClass: hasActiveClass,
                });
                void this.acquire(owner).catch(error => {
                    if (this.modalOwners.get(modalId)?.owner === owner) this.modalOwners.delete(modalId);
                    this.warn(`[NextUI] Failed to acquire overlay for modal ${modalId}:`, error);
                });
                return;
            }
            const record = this.modalOwners.get(modalId);
            if (!record) return;
            if (event.detail?.root && record.root && event.detail.root !== record.root) return;
            if (event.detail?.generation != null && record.generation != null
                && event.detail.generation !== record.generation) return;
            this.modalOwners.delete(modalId);
            this.release(record.owner);
        }

        reconcileVisibleModals() {
            this.document.querySelectorAll('.modal.active[id]').forEach(modal => {
                this.handleModalVisibilityChanged({ detail: { modalId: modal.id, active: true } });
            });
        }

        snapshot() {
            return Object.freeze({
                mounted: this.mounted,
                active: this.active,
                owners: Object.freeze([...this.owners].map(owner => typeof owner === 'symbol' ? owner.description || 'symbol' : String(owner))),
                modalIds: Object.freeze([...this.modalOwners.keys()]),
            });
        }

        dispose() {
            if (!this.mounted) return;
            this.mounted = false;
            this.abortController?.abort();
            this.abortController = null;
            this.scope = null;
            this.modalOwners.clear();
            if (this.owners.size > 0) this.dispatchState(false);
            this.owners.clear();
            // Disposal can happen while an overlay still owns the native
            // view. Reconcile immediately so teardown never leaves a hidden
            // WebContentsView after the coordinator has gone away.
            this.reconcileEmbeddedView();
        }
    }

    return { OverlayCoordinator };
});
