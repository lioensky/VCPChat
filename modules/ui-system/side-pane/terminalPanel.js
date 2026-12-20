// 一个全局标签。每个看过的终端保留自己的 xterm、滚动位置和 IPC 视图。
import { terminalTab, normalizeTerminalId, USER_TERMINAL_ID as USER } from './terminalTabIds.js';
import { moveMenuFocus, placeMenuAt } from './menu-position.js';

const INPUT_GRACE_MS = 5000;
const RUNNING = new Set(['busy', 'background', 'interactive']);
let menuSequence = 0;

export function createTerminalPanel({ doc, controller, pool, mountSession, querySnapshot, uiHelper }) {
    let current = null;
    let requested = null;
    const lifetimes = new WeakMap();

    function createLifetime(occurrence) {
        const slots = new Map();
        let selected = requested || pool.recent()?.id || USER;
        let lastInput = -Infinity;
        let composing = false;
        let view = null;
        let closed = false;
        let items = [];
        let userDirectory = '';
        const protectedInput = () => composing || Date.now() - lastInput < INPUT_GRACE_MS;
        const noteInput = id => { if (selected === id) lastInput = Date.now(); };

        // 隐藏或失焦时输入法可能不再送达 compositionend，按刚结束输入保护五秒。
        function endComposition() {
            if (!composing) return;
            composing = false;
            lastInput = Date.now();
        }

        function release(slot) {
            slot.handle?.dispose();
            slot.host?.remove();
            slot.handle = slot.host = slot.pending = null;
        }

        function drop(id) {
            const slot = slots.get(id);
            if (!slot) return;
            slots.delete(id);
            slot.owner.abort();
            release(slot);
        }

        function ensure(id) {
            if (!view || closed) return Promise.resolve(null);
            let slot = slots.get(id);
            if (!slot) {
                slot = { owner: new doc.defaultView.AbortController() };
                slots.set(id, slot);
            }
            if (slot.pending) return slot.pending;
            const host = doc.createElement('div');
            host.dataset.terminalPane = id;
            host.hidden = selected !== id;
            host.addEventListener('compositionstart', () => { if (id === selected) composing = true; });
            host.addEventListener('compositionend', () => { if (id === selected) endComposition(); });
            slot.host = host;
            view.body.append(host);
            slot.pending = mountSession({ terminalId: id }, host, {
                scope: view.scope, occurrence: slot.owner, onInput: () => noteInput(id),
                onDirectory: id === USER ? updateDirectory : undefined,
                onRemoved: () => pool.remove(id),
                isDisplayed: () => !host.hidden && host.isConnected && occurrence?.isVisible?.() !== false,
            }).then(handle => {
                if (slot.host !== host || closed) {
                    handle?.dispose();
                    return null;
                }
                slot.handle = handle;
                return handle;
            }).catch(error => {
                if (slot.host === host) drop(id);
                throw error;
            });
            if (id === selected) dockSwitcher(host);
            return slot.pending;
        }

        function dockSwitcher(host) {
            const pill = host?.querySelector('.side-terminal-select-pill');
            if (pill && view && view.bar.parentNode !== pill) pill.prepend(view.bar);
        }

        function paint() {
            if (!view) return;
            for (const [id, slot] of slots) if (slot.host) slot.host.hidden = selected !== id;
            dockSwitcher(slots.get(selected)?.host);
            const item = items.find(entry => entry.id === selected);
            view.name.textContent = item ? nameOf(item) : '终端';
            view.trigger.setAttribute('aria-label', '切换终端，当前为' + view.name.textContent);
            view.trigger.dataset.running = String(Boolean(item && RUNNING.has(item.state)));
            for (const option of view.menu.children) {
                option.setAttribute('aria-selected', String(option.dataset.terminalId === selected));
            }
        }

        function openMenu(open) {
            if (!view) return;
            view.menu.hidden = !open;
            view.trigger.setAttribute('aria-expanded', String(open));
            if (open) {
                const rect = view.trigger.getBoundingClientRect();
                placeMenuAt(view.menu, rect.left, rect.bottom + 4, doc.defaultView, 8);
                view.menu.querySelector('[aria-selected="true"]')?.focus();
            }
        }

        async function select(id, manual = false) {
            if (!id || closed) return;
            if (manual) {
                lastInput = -Infinity;
                composing = false;
            }
            selected = id;
            paint();
            const pending = ensure(id);
            if (manual) view?.trigger.focus({ preventScroll: true });
            const origin = doc.activeElement;
            const handle = await pending;
            if (selected === id && view && handle) {
                handle.fit?.();
                if (manual && origin === doc.activeElement && view.body.isConnected
                    && occurrence?.isVisible?.() !== false) handle.focus?.();
            }
        }

        function report(error) {
            uiHelper?.showToastNotification?.(error.message, 'error');
        }

        function updateDirectory(cwd) {
            if (closed || userDirectory === cwd) return;
            userDirectory = cwd;
            render(items);
        }

        function nameOf({ id, label }) {
            if (id !== USER) return label || '执行命令';
            return userDirectory.split(/[\\/]/).filter(Boolean).pop() || '终端';
        }

        function render(next) {
            items = next;
            if (!view) return;
            const { menu } = view;
            const existing = new Map([...menu.children].map(option => [option.dataset.terminalId, option]));
            for (const [index, item] of items.entries()) {
                const { id, state } = item;
                let option = existing.get(id);
                if (!option) {
                    option = doc.createElement('button');
                    option.type = 'button';
                    option.className = 'side-pane-menu-item';
                    option.tabIndex = -1;
                    option.setAttribute('role', 'option');
                    option.dataset.terminalId = id;
                    option.append(doc.createElement('span'));
                    option.addEventListener('click', () => {
                        openMenu(false);
                        void select(id, true).catch(report);
                    });
                }
                if (menu.children[index] !== option) menu.insertBefore(option, menu.children[index] || null);
                existing.delete(id);
                const running = RUNNING.has(state);
                const name = nameOf(item);
                option.firstChild.textContent = name;
                option.dataset.running = String(running);
                option.setAttribute('aria-label', [name, id === USER ? '' : id, running ? '运行中' : '空闲']
                    .filter(Boolean).join('，'));
            }
            for (const option of existing.values()) option.remove();
            view.bar.hidden = items.length < 2;
            if (view.bar.hidden || (!menu.hidden && !menu.contains(doc.activeElement))) openMenu(false);
            paint();
        }

        const off = pool.subscribe((items, follow) => {
            const ids = new Set(items.map(item => item.id));
            for (const id of slots.keys()) if (!ids.has(id)) drop(id);
            render(items);
            if (!ids.has(selected)) {
                composing = false;
                lastInput = -Infinity;
                void select(pool.recent()?.id || USER).catch(report);
            } else if (follow && follow !== selected && !protectedInput()) {
                void select(follow).catch(report);
            }
        });

        doc.defaultView.addEventListener('blur', endComposition);
        const offVisible = occurrence?.visible?.subscribe(visible => {
            if (!visible) {
                openMenu(false);
                return endComposition();
            }
            queueMicrotask(() => {
                if (!view || closed) return;
                paint();
                slots.get(selected)?.handle?.fit?.();
            });
        });

        function close() {
            if (closed) return;
            closed = true;
            view?.disposeMenu();
            doc.defaultView.removeEventListener('blur', endComposition);
            off();
            offVisible?.();
            for (const id of slots.keys()) drop(id);
            if (current === lifetime) current = null;
        }

        async function mount(element, scope) {
            // 一个下拉按钮显示当前终端，点开列出全部终端；开多少个都只占一个位置。
            const bar = doc.createElement('div');
            bar.className = 'side-terminal-switcher';
            const trigger = doc.createElement('button');
            trigger.type = 'button';
            trigger.className = 'side-terminal-switch-trigger';
            trigger.setAttribute('aria-haspopup', 'listbox');
            trigger.setAttribute('aria-expanded', 'false');
            const name = doc.createElement('span');
            const chevron = doc.createElement('span');
            chevron.className = 'vcp-ui-icon';
            chevron.setAttribute('aria-hidden', 'true');
            chevron.textContent = 'expand_more';
            trigger.append(name, chevron);
            const menu = doc.createElement('div');
            // 和侧栏右键菜单一样挂到 body，避免窄栏裁切和外层滤镜改变定位。
            menu.className = 'side-pane-context-menu side-terminal-switch-menu vcp-ui-scope';
            menu.id = 'terminal-switch-menu-' + ++menuSequence;
            menu.setAttribute('role', 'listbox');
            menu.setAttribute('aria-label', '切换终端');
            menu.hidden = true;
            trigger.setAttribute('aria-controls', menu.id);
            bar.append(trigger);
            doc.body.append(menu);

            const listeners = new doc.defaultView.AbortController();
            const disposeMenu = () => {
                listeners.abort();
                menu.remove();
            };
            const dismiss = event => {
                if (!menu.hidden && !bar.contains(event.target) && !menu.contains(event.target)) openMenu(false);
            };
            const { signal } = listeners;
            doc.addEventListener('pointerdown', dismiss, { capture: true, signal });
            doc.addEventListener('focusin', dismiss, { signal });
            doc.defaultView.addEventListener('blur', () => openMenu(false), { signal });
            doc.defaultView.addEventListener('resize', () => openMenu(false), { signal });
            trigger.addEventListener('click', () => openMenu(menu.hidden));
            trigger.addEventListener('keydown', event => {
                if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
                event.preventDefault();
                openMenu(true);
            });
            menu.addEventListener('keydown', event => {
                if (event.key === 'Escape' || event.key === 'Tab') {
                    event.preventDefault();
                    event.stopPropagation();
                    openMenu(false);
                    trigger.focus({ preventScroll: true });
                } else if (moveMenuFocus(event, [...menu.children])) {
                    event.stopPropagation();
                }
            });
            const body = doc.createElement('div');
            body.className = 'side-terminal-panes';
            element.classList.add('side-terminal-panel');
            element.replaceChildren(body);
            const mounted = { body, bar, trigger, name, menu, scope, disposeMenu };
            view = mounted;
            if (requested) selected = requested;
            render(pool.list());
            try {
                await ensure(selected);
                if (view === mounted) paint();
            } catch (error) {
                disposeMenu();
                if (view === mounted) view = null;
                throw error;
            }
            return {
                focus: () => slots.get(selected)?.handle?.focus(),
                getSessionId: () => slots.get(selected)?.handle?.getSessionId?.(),
                handleTerminalRequest: request => route(request, request.terminalId || selected),
                dispose() {
                    if (view !== mounted) return;
                    endComposition();
                    disposeMenu();
                    view = null;
                    for (const slot of slots.values()) release(slot);
                    element.replaceChildren();
                    if (!occurrence) close();
                },
            };
        }

        const lifetime = {
            mount, select, ensure,
            existing: id => slots.get(id)?.pending,
            get mounted() { return Boolean(view); },
        };
        occurrence?.signal.addEventListener('abort', close, { once: true });
        return lifetime;
    }

    async function route(request, id) {
        // 即便面板已打开，未看过的池位也不能因读屏而挂载新会话。
        if (request.action === 'query') {
            const handle = await current?.existing(id);
            if (!handle?.getSessionId?.()) return querySnapshot(id, request.maxLines);
            return handle.handleTerminalRequest(request);
        }
        if (current?.mounted) {
            const handle = await current.ensure(id);
            if (!handle?.getSessionId?.()) throw new Error('终端视图已关闭。');
            return handle.handleTerminalRequest(request);
        }
        // 后台粘贴仍需 xterm 解析回放，不能因此展开侧栏或改变当前终端。
        const host = doc.createElement('div');
        const handle = await mountSession({ terminalId: id }, host, { isDisplayed: () => false });
        try {
            return await handle.handleTerminalRequest(request);
        } finally {
            handle?.dispose();
        }
    }

    async function handleRequest(request) {
        const id = normalizeTerminalId(request.terminalId);
        if (request.terminalId != null && request.terminalId !== id) throw new Error('无效的终端编号。');
        await pool.ensureWatching();
        if (request.action !== 'open') return route(request, id);
        const follow = request.activity ? pool.started(id, request.activity) : !request.terminalId;
        // 未传话题的服务端仍能首次打开本次调用的终端，后续调用不改变用户的选择。
        const unscoped = request.activity && !request.activity.topicId && !request.activity.inWindow
            && pool.list().some(item => item.id === id && !item.inWindow
                && item.useOrder === request.activity.useOrder);
        if ((follow || unscoped) && !controller.getSnapshot().tabs.some(tab => tab.kind === 'terminal')) {
            // 主动收起后只补入口，等用户展开时再挂载画面。
            if (controller.isManuallyCollapsed()) await controller.restoreTabs([terminalTab()]);
            else {
                if (unscoped) requested = id;
                try {
                    await controller.openTab(terminalTab(), { focus: false });
                } finally {
                    if (unscoped && requested === id) requested = null;
                }
            }
        }
        return { tabId: terminalTab().id };
    }

    return {
        kind: 'terminal',
        handleRequest,
        async openTerminalTab({ terminalId } = {}) {
            requested = terminalId ? normalizeTerminalId(terminalId) : null;
            const mounted = current?.mounted;
            try {
                const handle = await controller.openTab(terminalTab());
                if (mounted && requested) await current?.select(requested, true);
                return handle;
            } finally {
                requested = null;
            }
        },
        async mountTab(tab, element, { occurrence, scope } = {}) {
            await pool.ensureWatching();
            if (occurrence?.signal.aborted) return null;
            let lifetime = occurrence && lifetimes.get(occurrence);
            if (!lifetime) {
                lifetime = createLifetime(occurrence);
                if (occurrence) lifetimes.set(occurrence, lifetime);
            }
            current = lifetime;
            return lifetime.mount(element, scope);
        },
    };
}
