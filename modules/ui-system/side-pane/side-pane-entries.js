/* Launcher entry ordering, availability and execution. */
'use strict';

export function createSidePaneEntries({ doc, list, addButton, hideMenus, syncSections, onEntriesChanged }) {
    let disposed = false;
    // parentId 将入口收进一个可展开的顶层入口；子项不参与顶层入口计数。
    const expandedEntries = new Set();
    const entryMap = new Map();
    let entrySeq = 0;

    function availableEntries(parentId = null) {
        return Array.from(entryMap.values())
            .filter(entry => entry.parentId === parentId)
            .filter(entry => {
                try { return entry.isAvailable?.() !== false; } catch { return false; }
            })
            .sort((a, b) => a.order - b.order || a.seq - b.seq);
    }

    function createEntryRow({ icon, label }) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.className = 'side-pane-open-tab-button';
        const iconEl = doc.createElement('span');
        iconEl.className = 'vcp-ui-icon';
        iconEl.setAttribute('aria-hidden', 'true');
        iconEl.textContent = icon || 'tab';
        const labelEl = doc.createElement('span');
        labelEl.className = 'side-pane-open-tab-button-label';
        labelEl.textContent = label;
        btn.append(iconEl, labelEl);
        return btn;
    }

    function renderEntries() {
        const entries = availableEntries();
        if (list) {
            const focused = doc.activeElement;
            const toggleId = list.contains(focused) ? focused.dataset.openTabToggle : null;
            const entryId = list.contains(focused) ? focused.dataset.openTabEntry : null;
            const parentId = entryMap.get(entryId)?.parentId || focused?.closest('[data-open-tab-group]')?.dataset.openTabGroup;
            const buttons = new Map();
            const toggles = new Map();
            const makeButton = entry => {
                const button = createEntryRow(entry);
                button.dataset.openTabEntry = entry.id;
                buttons.set(entry.id, button);
                return button;
            };
            list.replaceChildren(...entries.map(entry => {
                const button = makeButton(entry);
                if (!entry.group) return button;
                const expanded = expandedEntries.has(entry.id);
                const group = doc.createElement('div');
                group.dataset.openTabGroup = entry.id;
                const row = doc.createElement('div');
                row.className = 'side-pane-open-tab-split';
                const toggle = createEntryRow({ icon: expanded ? 'expand_more' : entry.icon, label: '' });
                toggle.lastElementChild.remove();
                toggle.dataset.openTabToggle = entry.id;
                toggle.title = entry.group.label;
                toggle.setAttribute('aria-label', entry.group.label);
                toggle.setAttribute('aria-expanded', String(expanded));
                toggle.addEventListener('click', () => {
                    if (expandedEntries.delete(entry.id)) {
                        renderEntries();
                        return;
                    }
                    expandedEntries.add(entry.id);
                    renderEntries();
                    entry.group.onExpand?.();
                });
                toggles.set(entry.id, toggle);
                button.firstElementChild.remove();
                row.append(toggle, button);
                group.append(row);
                if (expanded) {
                    const children = doc.createElement('div');
                    children.className = 'side-pane-open-tab-children';
                    children.append(...availableEntries(entry.id).map(makeButton));
                    if (!children.childElementCount) {
                        const empty = doc.createElement('span');
                        empty.className = 'side-pane-open-tab-empty';
                        empty.textContent = entry.group.emptyLabel;
                        children.append(empty);
                    }
                    group.append(children);
                }
                return group;
            }));
            (toggles.get(toggleId) || buttons.get(entryId) || toggles.get(parentId))?.focus();
        }
        syncSections();
        if (addButton) {
            addButton.hidden = entries.length === 0;
            const label = entries.length === 1 ? entries[0].label : '新标签页';
            addButton.title = label;
            addButton.setAttribute('aria-label', label);
        }
        onEntriesChanged();
    }

    async function runEntry(entryId) {
        const entry = entryMap.get(entryId);
        hideMenus();
        if (!entry || disposed) return;
        try {
            await entry.open();
        } catch (error) {
            console.error(`[SidePaneLauncher] Failed to open "${entryId}":`, error);
        }
    }

    function registerEntry(entry) {
        if (disposed) return () => {};
        if (!entry || typeof entry.id !== 'string' || !entry.id || typeof entry.label !== 'string' || typeof entry.open !== 'function') {
            throw new TypeError('registerOpenTabEntry requires { id, label, open }');
        }
        const stored = Object.freeze({
            id: entry.id,
            label: entry.label,
            icon: entry.icon ? String(entry.icon) : 'tab',
            order: Number.isFinite(entry.order) ? entry.order : 100,
            seq: entrySeq++,
            parentId: entry.parentId || null,
            group: entry.group || null,
            open: entry.open,
            isAvailable: typeof entry.isAvailable === 'function' ? entry.isAvailable : null
        });
        entryMap.set(stored.id, stored);
        renderEntries();
        return () => {
            if (entryMap.get(stored.id) !== stored) return;
            entryMap.delete(stored.id);
            expandedEntries.delete(stored.id);
            if (!disposed) renderEntries();
        };
    }


    return Object.freeze({ availableEntries, registerEntry, renderEntries, runEntry,
        dispose() { disposed = true; entryMap.clear(); }
    });
}
