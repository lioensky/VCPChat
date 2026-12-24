import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const root = process.cwd();
const tavernManagerSource = fs.readFileSync(path.join(root, 'Tavernmodules/tavern-manager.js'), 'utf8');
const sidebarResizerSource = fs.readFileSync(path.join(root, 'modules/ui-system/sidebar-resizer.js'), 'utf8');
const rulesEngineSource = fs.readFileSync(path.join(root, 'modules/tavernRulesEngine.js'), 'utf8');
const UI_STATE_KEY = 'vcp_tavern_manager_ui_v1';

function createDataTransfer() {
    const store = new Map();
    return {
        effectAllowed: 'uninitialized',
        dropEffect: 'none',
        get types() { return Array.from(store.keys()); },
        setData(type, value) { store.set(type, String(value)); },
        getData(type) { return store.get(type) ?? ''; },
        clearData() { store.clear(); },
    };
}

function makeDragEvent(win, type, { clientY = 0, dataTransfer = null, relatedTarget = null } = {}) {
    const event = new win.Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clientY', { value: clientY });
    Object.defineProperty(event, 'dataTransfer', { value: dataTransfer });
    Object.defineProperty(event, 'relatedTarget', { value: relatedTarget });
    return event;
}

function setRect(el, rect) {
    Object.defineProperty(el, 'getBoundingClientRect', {
        configurable: true,
        value: () => ({
            top: 0,
            left: 0,
            width: 0,
            height: 0,
            right: (rect.left || 0) + (rect.width || 0),
            bottom: (rect.top || 0) + (rect.height || 0),
            ...rect,
        }),
    });
}

function createHarness({
    rules = [],
    initialUiState = undefined,
    withResizer = true,
    withEngine = false,
    throwStorage = false,
    confirmImpl = null,
} = {}) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'http://localhost',
        runScripts: 'outside-only',
    });
    const { window } = dom;
    const savedCalls = [];
    const observers = [];

    window.requestAnimationFrame = (cb) => {
        cb(16);
        return 1;
    };
    window.cancelAnimationFrame = () => {};
    window.ResizeObserver = class FakeResizeObserver {
        constructor(cb) {
            this.cb = cb;
            this.disconnected = false;
            this.targets = [];
            observers.push(this);
        }
        observe(target) { this.targets.push(target); }
        disconnect() { this.disconnected = true; }
        trigger() { if (!this.disconnected) this.cb(); }
    };

    if (throwStorage) {
        Object.defineProperty(window, 'localStorage', {
            configurable: true,
            get() { throw new Error('SecurityError: storage blocked'); },
        });
    } else if (initialUiState !== undefined) {
        window.localStorage.setItem(
            UI_STATE_KEY,
            typeof initialUiState === 'string' ? initialUiState : JSON.stringify(initialUiState)
        );
    }

    const currentRules = structuredClone(rules);
    window.chatAPI = {
        async tavernGetRules() {
            return { success: true, store: { version: 1, rules: structuredClone(currentRules) } };
        },
        async tavernSaveRules(store) {
            const snapshot = structuredClone(store);
            savedCalls.push(snapshot);
            currentRules.length = 0;
            currentRules.push(...snapshot.rules);
            return { success: true, store: snapshot };
        },
    };
    window.uiHelperFunctions = confirmImpl ? { showConfirmDialog: confirmImpl } : {};

    if (withEngine) window.eval(rulesEngineSource);
    if (withResizer) window.eval(sidebarResizerSource);
    window.eval(tavernManagerSource);

    return {
        dom,
        window,
        document: window.document,
        manager: window.TavernManager,
        savedCalls,
        observers,
        readUiState() {
            if (throwStorage) return null;
            const raw = window.localStorage.getItem(UI_STATE_KEY);
            return raw ? JSON.parse(raw) : null;
        },
        cleanup() {
            window.TavernManager?.closeManagerModal?.({ emitVisibilityEvent: false });
            dom.window.close();
        },
    };
}

function sampleRules() {
    return [
        { id: 'off_1', name: '官方普通规则', type: 'system_suffix', source: 'official', isBuiltin: true, enabled: true, wrap: true, scope: 'global', content: 'o1' },
        { id: 'builtin_hosted_native_fc', name: '原生 FC', type: 'system_suffix', source: 'official', isBuiltin: true, runtimeSwitch: true, enabled: false, scope: 'global', functionDescription: 'fc' },
        { id: 'off_2', name: '仅source官方', type: 'user_suffix', source: 'official', enabled: true, wrap: true, scope: 'global', content: 'o2' },
        { id: 'c1', name: '自定义一', type: 'system_suffix', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', content: '1' },
        { id: 'c2', name: '自定义二', type: 'user_suffix', source: 'user', isBuiltin: false, enabled: false, wrap: false, scope: 'global', content: '2' },
        { id: 'c3', name: '自定义三', type: 'context_inject', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', role: 'user', depth: 0, content: '3' },
    ];
}

function rowIds(doc) {
    return Array.from(doc.querySelectorAll('.tavern-manager-list-item')).map(el => el.dataset.id);
}

function findRow(doc, id) {
    return Array.from(doc.querySelectorAll('.tavern-manager-list-item')).find(el => el.dataset.id === id) || null;
}

test('dual view splits custom/official, pins runtimeSwitch, omits sort hint, and switches cleanly', async () => {
    const h = createHarness({ rules: sampleRules() });
    try {
        await h.manager.openManagerModal();
        const tabs = h.document.querySelectorAll('.tavern-view-tab');
        assert.equal(tabs.length, 2);
        assert.deepEqual(Array.from(tabs).map(t => t.textContent), ['自定义', '官方']);
        assert.deepEqual(rowIds(h.document), ['c1', 'c2', 'c3']);
        assert.equal(h.manager.selectedRuleId, 'c1');
        assert.equal(findRow(h.document, 'c1').draggable, true);

        tabs[1].click();
        assert.deepEqual(rowIds(h.document), ['builtin_hosted_native_fc', 'off_1', 'off_2']);
        assert.equal(h.manager.selectedRuleId, 'builtin_hosted_native_fc');
        assert.equal(findRow(h.document, 'builtin_hosted_native_fc').draggable, false);
        assert.equal(findRow(h.document, 'off_1').querySelectorAll('button[data-tree-action]').length, 0);

        findRow(h.document, 'off_2').click();
        assert.equal(h.manager.selectedRuleId, 'off_2');
        assert.equal(h.document.querySelector('.tavern-manager-edit-panel input[data-field="name"]').value, '仅source官方');

        // Modified/IME ArrowRight on tab must not switch view
        tabs[1].dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }));
        assert.equal(h.manager.uiState.view, 'official');
        tabs[1].dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', isComposing: true, bubbles: true, cancelable: true }));
        assert.equal(h.manager.uiState.view, 'official');

        tabs[1].dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
        assert.equal(h.manager.uiState.view, 'custom');
        assert.deepEqual(rowIds(h.document), ['c1', 'c2', 'c3']);
    } finally {
        h.cleanup();
    }
});

test('new rule defaults enabled/wrap to false in both engine and fallback modes and appends to end', async () => {
    for (const withEngine of [true, false]) {
        const h = createHarness({ rules: sampleRules(), withEngine });
        try {
            await h.manager.openManagerModal();
            h.document.querySelector('.tavern-view-tab[data-view="official"]').click();
            assert.equal(h.manager.uiState.view, 'official');

            const addBtn = h.document.querySelector('[data-action="add"]');
            addBtn.click();
            // Before saveStore() settles, UI remains consistent on official view instead of pointing at an unsaved rule
            assert.equal(h.manager.uiState.view, 'official');
            assert.equal(h.document.querySelector('.tavern-view-tab[data-view="official"]').classList.contains('active'), true);
            // Second click queues cleanly behind the first save and both rules persist in order at the end
            addBtn.click();
            await new Promise(resolve => setTimeout(resolve, 30));

            const created = h.manager.store.rules.filter(r => !['off_1', 'builtin_hosted_native_fc', 'off_2', 'c1', 'c2', 'c3'].includes(r.id));
            assert.equal(created.length, 2);
            for (const rule of created) {
                assert.equal(rule.enabled, false, `withEngine=${withEngine}`);
                assert.equal(rule.wrap, false, `withEngine=${withEngine}`);
                assert.equal(rule.source, 'user');
                assert.equal(rule.isBuiltin, false);
            }
            assert.equal(h.manager.uiState.view, 'custom');
            assert.deepEqual(rowIds(h.document), ['c1', 'c2', 'c3', created[0].id, created[1].id]);
            assert.equal(h.document.querySelector('[data-field="enabled"]').checked, false);
            assert.equal(h.document.querySelector('[data-field="wrap"]').checked, false);
        } finally {
            h.cleanup();
        }
    }
});

test('sanitizeTree handles broken JSON, blocked storage, prototype keys, cycles, stale collapse, and cross-view parents', async () => {
    const blocked = createHarness({ rules: sampleRules(), throwStorage: true });
    try {
        await blocked.manager.openManagerModal();
        assert.deepEqual(rowIds(blocked.document), ['c1', 'c2', 'c3']);
    } finally {
        blocked.cleanup();
    }

    const corrupt = createHarness({ rules: sampleRules(), initialUiState: '{broken json' });
    try {
        await corrupt.manager.openManagerModal();
        assert.deepEqual(rowIds(corrupt.document), ['c1', 'c2', 'c3']);
    } finally {
        corrupt.cleanup();
    }

    const crafted = '{"version":1,"view":"custom","listWidth":99999,"tree":{"order":["c1","__proto__","off_1","c2","c2"],"parentById":{"c1":"c2","c2":"c3","c3":"c1","__proto__":"c1","c1_missing":"c1"},"collapsedById":{"c1":true,"c2":true,"c3":true,"constructor":true}}}';
    const h = createHarness({ rules: sampleRules(), initialUiState: crafted });
    try {
        await h.manager.openManagerModal();
        assert.equal(h.manager.uiState.listWidth, 480);
        // Deterministic break of c1->c2->c3->c1 promotes c1 to root, producing c1 <- c3 <- c2;
        // render filters off_1/c1_missing without wiping persisted ids in uiState.tree.
        assert.equal(h.manager.uiState.tree.order.includes('__proto__'), false);
        assert.equal(h.manager.uiState.tree.order.filter(id => id === 'c2').length, 1);
        assert.equal(({}).c1, undefined);
        assert.equal(h.manager.uiState.tree.parentById.c1, undefined);
        assert.equal(h.manager.uiState.tree.parentById.c3, 'c1');
        assert.equal(h.manager.uiState.tree.parentById.c2, 'c3');
        assert.equal(h.manager.uiState.tree.collapsedById.c2, undefined);
        // c1 and c3 still have children after breaking the cycle, so their collapsed markers remain active
        assert.deepEqual(rowIds(h.document), ['c1']);
        findRow(h.document, 'c1').querySelector('button[data-tree-action="toggle"]').click();
        assert.deepEqual(rowIds(h.document), ['c1', 'c3']);
        findRow(h.document, 'c3').querySelector('button[data-tree-action="toggle"]').click();
        assert.deepEqual(rowIds(h.document), ['c1', 'c3', 'c2']);
    } finally {
        h.cleanup();
    }

    const xssRules = [
        { id: 'x1', name: '<img src=x onerror=alert(1)>', type: '<script>bad</script>', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', content: '' },
        { id: 'xo', name: 'off', type: '<img src=y>', source: 'official', isBuiltin: true, enabled: true, wrap: true, scope: 'global', content: '' },
    ];
    const hXss = createHarness({ rules: xssRules });
    try {
        await hXss.manager.openManagerModal();
        assert.equal(hXss.document.querySelectorAll('.tavern-manager-list img, .tavern-manager-list script').length, 0);
        hXss.document.querySelector('.tavern-view-tab[data-view="official"]').click();
        assert.equal(hXss.document.querySelectorAll('.tavern-manager-list img, .tavern-manager-list script').length, 0);
    } finally {
        hXss.cleanup();
    }
});

test('delete promotes children without cascading, picks sibling in same view, and respects concurrent selection change', async () => {
    let resolveConfirm;
    const h = createHarness({
        rules: sampleRules(),
        initialUiState: {
            version: 1,
            view: 'custom',
            listWidth: null,
            tree: {
                order: ['c1', 'c2', 'c3'],
                parentById: { c2: 'c1' },
                collapsedById: {},
            },
        },
        confirmImpl: () => new Promise(resolve => { resolveConfirm = resolve; }),
    });
    try {
        await h.manager.openManagerModal();
        assert.equal(h.manager.selectedRuleId, 'c1');

        const deletePromise = h.manager._deleteCurrentRule();
        findRow(h.document, 'c3').click();
        assert.equal(h.manager.selectedRuleId, 'c3');
        h.document.querySelector('textarea[data-field="content"]').value = 'c3 unsaved draft';
        resolveConfirm(true);
        await deletePromise;

        assert.deepEqual(rowIds(h.document), ['c2', 'c3']);
        assert.equal(h.manager.uiState.tree.parentById.c2, undefined);
        assert.equal(h.manager.selectedRuleId, 'c3');
        assert.equal(h.document.querySelector('textarea[data-field="content"]').value, 'c3 unsaved draft');

        // saveStore failure rolls back rules and leaves UI tree untouched
        const origSave = h.window.chatAPI.tavernSaveRules;
        h.window.chatAPI.tavernSaveRules = async () => ({ success: false, error: 'disk full' });
        const failDelete = h.manager._deleteCurrentRule();
        resolveConfirm(true);
        await failDelete;
        assert.deepEqual(rowIds(h.document), ['c2', 'c3']);
        h.window.chatAPI.tavernSaveRules = origSave;

        // Closing modal while confirm is pending cancels deletion without touching state
        const canceledDelete = h.manager._deleteCurrentRule();
        h.manager.closeManagerModal({ emitVisibilityEvent: false });
        resolveConfirm(true);
        await canceledDelete;
        assert.equal(h.manager.store.rules.some(r => r.id === 'c3'), true);

        await h.manager.openManagerModal();
        findRow(h.document, 'c3').click();
        const secondDelete = h.manager._deleteCurrentRule();
        resolveConfirm(true);
        await secondDelete;
        assert.deepEqual(rowIds(h.document), ['c2']);
        assert.equal(h.manager.selectedRuleId, 'c2');
    } finally {
        h.cleanup();
    }
});

test('HTML5 DnD supports before/inside/after, expands collapsed targets, rejects cycles/depth>8, ignores external drags, and cleans indicators', async () => {
    const deepRules = Array.from({ length: 10 }, (_, idx) => ({
        id: `d${idx}`,
        name: `层${idx}`,
        type: 'system_suffix',
        source: 'user',
        isBuiltin: false,
        enabled: true,
        wrap: true,
        scope: 'global',
        content: '',
    }));
    const h = createHarness({
        rules: deepRules,
        initialUiState: {
            version: 1,
            view: 'custom',
            listWidth: null,
            tree: {
                order: deepRules.map(r => r.id),
                parentById: { d1: 'd0', d2: 'd1', d3: 'd2', d4: 'd3', d5: 'd4', d6: 'd5', d7: 'd6', d8: 'd7' },
                collapsedById: { d0: true },
            },
        },
    });
    try {
        await h.manager.openManagerModal();
        const rowD0 = findRow(h.document, 'd0');
        const rowD9 = findRow(h.document, 'd9');
        setRect(rowD0, { top: 0, height: 40 });
        setRect(rowD9, { top: 40, height: 40 });

        const externalDt = createDataTransfer();
        externalDt.setData('text/plain', 'external text');
        const extOver = makeDragEvent(h.window, 'dragover', { clientY: 20, dataTransfer: externalDt });
        assert.equal(rowD0.dispatchEvent(extOver), true);
        assert.equal(extOver.defaultPrevented, false);

        const dt = createDataTransfer();
        rowD9.dispatchEvent(makeDragEvent(h.window, 'dragstart', { dataTransfer: dt }));
        assert.equal(dt.getData('application/x-vcp-tavern-rule'), 'd9');
        assert.equal(dt.getData('text/plain'), '');

        const overInside = makeDragEvent(h.window, 'dragover', { clientY: 20, dataTransfer: dt });
        rowD0.dispatchEvent(overInside);
        assert.equal(overInside.defaultPrevented, true);
        assert.equal(rowD0.getAttribute('data-drop-zone'), 'inside');

        rowD0.dispatchEvent(makeDragEvent(h.window, 'dragleave', { relatedTarget: rowD0.querySelector('.item-name') }));
        assert.equal(rowD0.classList.contains('tavern-drop-inside'), true);

        rowD0.dispatchEvent(makeDragEvent(h.window, 'drop', { clientY: 20, dataTransfer: dt }));
        assert.equal(h.manager.uiState.tree.collapsedById.d0, undefined);
        assert.equal(h.manager.uiState.tree.parentById.d9, 'd0');
        assert.equal(h.document.querySelectorAll('[data-drop-zone], .is-dragging').length, 0);

        const freshD9 = findRow(h.document, 'd9');
        const freshD8 = findRow(h.document, 'd8');
        setRect(freshD8, { top: 320, height: 40 });
        freshD9.dispatchEvent(makeDragEvent(h.window, 'dragstart', { dataTransfer: dt }));
        const overDepth = makeDragEvent(h.window, 'dragover', { clientY: 340, dataTransfer: dt });
        freshD8.dispatchEvent(overDepth);
        assert.equal(overDepth.defaultPrevented, false);
        assert.equal(dt.dropEffect, 'none');
        freshD9.dispatchEvent(makeDragEvent(h.window, 'dragend', { dataTransfer: dt }));
        assert.equal(h.manager._draggedRuleId, null);

        const curD0 = findRow(h.document, 'd0');
        const curD2 = findRow(h.document, 'd2');
        setRect(curD2, { top: 80, height: 40 });
        curD0.dispatchEvent(makeDragEvent(h.window, 'dragstart', { dataTransfer: dt }));
        const overCycle = makeDragEvent(h.window, 'dragover', { clientY: 100, dataTransfer: dt });
        curD2.dispatchEvent(overCycle);
        assert.equal(overCycle.defaultPrevented, false);
        assert.equal(dt.dropEffect, 'none');

        h.manager.closeManagerModal({ emitVisibilityEvent: false });
        assert.equal(h.manager._draggedRuleId, null);
    } finally {
        h.cleanup();
    }
});

test('dropping after an expanded parent lands after its entire subtree and before zone moves before', async () => {
    const h = createHarness({
        rules: sampleRules(),
        initialUiState: {
            version: 1,
            view: 'custom',
            listWidth: null,
            tree: {
                order: ['c1', 'c2', 'c3'],
                parentById: { c2: 'c1' },
                collapsedById: {},
            },
        },
    });
    try {
        await h.manager.openManagerModal();
        const dt = createDataTransfer();
        const r1 = findRow(h.document, 'c1');
        const r3 = findRow(h.document, 'c3');
        setRect(r1, { top: 0, height: 40 });

        // Drop c3 onto top 25% (before) of c1 -> [c3, c1, c2]
        r3.dispatchEvent(makeDragEvent(h.window, 'dragstart', { dataTransfer: dt }));
        r1.dispatchEvent(makeDragEvent(h.window, 'drop', { clientY: 4, dataTransfer: dt }));
        assert.deepEqual(rowIds(h.document), ['c3', 'c1', 'c2']);

        // Drop c3 onto bottom 25% (after) of expanded c1 -> [c1, c2, c3]
        const nextR1 = findRow(h.document, 'c1');
        const nextR3 = findRow(h.document, 'c3');
        setRect(nextR1, { top: 40, height: 40 });
        nextR3.dispatchEvent(makeDragEvent(h.window, 'dragstart', { dataTransfer: dt }));
        nextR1.dispatchEvent(makeDragEvent(h.window, 'drop', { clientY: 76, dataTransfer: dt }));
        assert.deepEqual(rowIds(h.document), ['c1', 'c2', 'c3']);
    } finally {
        h.cleanup();
    }
});

test('keyboard keeps Tab free, supports Alt+Arrow indent/outdent with IME guard, protects draft on toggle, and restores focus', async () => {
    const specialRules = [
        { id: 'r"a:1', name: '第一项', type: 'system_suffix', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', content: 'draft' },
        { id: 'r"b:2', name: '第二项', type: 'system_suffix', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', content: '' },
    ];
    const h = createHarness({ rules: specialRules });
    try {
        await h.manager.openManagerModal();
        const ta = h.document.querySelector('textarea[data-field="content"]');
        ta.value = 'unsaved edit';

        const row2 = findRow(h.document, 'r"b:2');
        const tabEvent = new h.window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
        row2.dispatchEvent(tabEvent);
        assert.equal(tabEvent.defaultPrevented, false);

        row2.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, isComposing: true, bubbles: true, cancelable: true }));
        assert.equal(h.manager.uiState.tree.parentById['r"b:2'], undefined);

        row2.focus();
        row2.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, bubbles: true, cancelable: true }));
        assert.equal(h.manager.uiState.tree.parentById['r"b:2'], 'r"a:1');
        assert.equal(h.document.activeElement?.dataset?.id, 'r"b:2');
        assert.equal(h.document.querySelector('textarea[data-field="content"]').value, 'unsaved edit');

        const toggleBtn = findRow(h.document, 'r"a:1').querySelector('button[data-tree-action="toggle"]');
        toggleBtn.click();
        assert.deepEqual(rowIds(h.document), ['r"a:1']);
        assert.equal(h.document.activeElement?.dataset?.treeAction, 'toggle');
        assert.equal(h.document.querySelector('textarea[data-field="content"]').value, 'unsaved edit');

        findRow(h.document, 'r"a:1').querySelector('button[data-tree-action="toggle"]').click();
        findRow(h.document, 'r"b:2').querySelector('button[data-tree-action="outdent"]').click();
        assert.equal(h.manager.uiState.tree.parentById['r"b:2'], undefined);
        assert.equal(h.document.activeElement?.closest?.('.tavern-manager-list-item')?.dataset?.id, 'r"b:2');
    } finally {
        h.cleanup();
    }
});

test('sidebar resizer clamps width, falls back when layout=0, preserves preference across shrink/grow, ignores 0px/clamped taps, resets on dblclick, and disposes cleanly', async () => {
    const h = createHarness({ rules: sampleRules(), withResizer: true });
    try {
        await h.manager.openManagerModal();
        const layout = h.document.querySelector('.tavern-manager-layout');
        const listPanel = h.document.querySelector('.tavern-manager-list-panel');
        const handle = h.document.querySelector('[data-role="list-resizer"]');

        // Unlaid-out environment (width=0) still allows keyboard resize up to 480px max
        handle.dispatchEvent(new h.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
        assert.equal(h.manager.uiState.listWidth, 280);
        handle.dispatchEvent(new h.window.MouseEvent('dblclick', { bubbles: true }));
        assert.equal(h.manager.uiState.listWidth, null);

        let layoutWidth = 920;
        let rectWidth = 260;
        Object.defineProperty(layout, 'getBoundingClientRect', { configurable: true, value: () => ({ width: layoutWidth, height: 600, top: 0, left: 0, right: layoutWidth, bottom: 600 }) });
        Object.defineProperty(listPanel, 'getBoundingClientRect', { configurable: true, value: () => ({ width: rectWidth, height: 600, top: 0, left: 0, right: rectWidth, bottom: 600 }) });

        const makePtr = (type, clientX) => {
            const Ctor = h.window.PointerEvent || h.window.MouseEvent;
            return new Ctor(type, { clientX, bubbles: true, cancelable: true, pointerId: 1, button: 0 });
        };

        // 0px accidental tap must not persist or leave dirty inline width/ARIA
        rectWidth = 0;
        handle.dispatchEvent(makePtr('pointerdown', 260));
        h.document.dispatchEvent(makePtr('pointerup', 260));
        assert.equal(h.manager.uiState.listWidth, null);
        assert.equal(layout.style.getPropertyValue('--tavern-list-width'), '');
        assert.equal(handle.hasAttribute('aria-valuenow'), false);

        // Cancelled drag must revert inline width and ARIA back to saved state
        rectWidth = 260;
        handle.dispatchEvent(makePtr('pointerdown', 260));
        h.document.dispatchEvent(makePtr('pointermove', 430));
        h.document.dispatchEvent(makePtr('pointercancel', 430));
        assert.equal(h.manager.uiState.listWidth, null);
        assert.equal(layout.style.getPropertyValue('--tavern-list-width'), '');
        assert.equal(handle.hasAttribute('aria-valuenow'), false);

        // Zero-move click while on fluid default width must not freeze it to fixed px
        rectWidth = 260;
        handle.dispatchEvent(makePtr('pointerdown', 260));
        h.document.dispatchEvent(makePtr('pointerup', 260));
        assert.equal(h.manager.uiState.listWidth, null);
        assert.equal(layout.style.getPropertyValue('--tavern-list-width'), '');
        assert.equal(handle.hasAttribute('aria-valuenow'), false);

        // Real drag to 420px persists and writes CSS var + aria
        rectWidth = 260;
        handle.dispatchEvent(makePtr('pointerdown', 260));
        h.document.dispatchEvent(makePtr('pointermove', 420));
        h.document.dispatchEvent(makePtr('pointerup', 420));
        assert.equal(h.manager.uiState.listWidth, 420);
        assert.equal(layout.style.getPropertyValue('--tavern-list-width'), '420px');
        assert.equal(handle.getAttribute('aria-valuenow'), '420');

        // Narrowing layout to 640px visually clamps to 354px without overwriting stored 420px preference
        layoutWidth = 640;
        h.observers[0].trigger();
        assert.equal(layout.style.getPropertyValue('--tavern-list-width'), '354px');
        assert.equal(h.manager.uiState.listWidth, 420);

        // Simple click while clamped must NOT overwrite original 420px preference
        rectWidth = 354;
        handle.dispatchEvent(makePtr('pointerdown', 354));
        h.document.dispatchEvent(makePtr('pointerup', 354));
        assert.equal(h.manager.uiState.listWidth, 420);

        // Expanding back restores 420px preference
        layoutWidth = 920;
        h.observers[0].trigger();
        assert.equal(layout.style.getPropertyValue('--tavern-list-width'), '420px');

        // Double click resets width and clears aria-value*
        handle.dispatchEvent(new h.window.MouseEvent('dblclick', { bubbles: true }));
        assert.equal(h.manager.uiState.listWidth, null);
        assert.equal(layout.style.getPropertyValue('--tavern-list-width'), '');
        assert.equal(handle.hasAttribute('aria-valuenow'), false);

        // Closing modal disconnects observer and clears resizing body class
        h.manager.closeManagerModal({ emitVisibilityEvent: false });
        assert.equal(h.observers[0].disconnected, true);
        assert.equal(h.document.body.classList.contains('vcp-sidebar-resizing'), false);
    } finally {
        h.cleanup();
    }
});

test('missing VCPSidebarResizer degrades gracefully without fake separator role, and tree ops never mutate store.rules', async () => {
    const h = createHarness({ rules: sampleRules(), withResizer: false });
    try {
        await h.manager.openManagerModal();
        const beforeSnapshot = structuredClone(h.manager.store.rules);

        const handle = h.document.querySelector('[data-role="list-resizer"]');
        assert.equal(handle.classList.contains('is-static'), true);
        assert.equal(handle.hasAttribute('role'), false);
        assert.equal(handle.hasAttribute('tabindex'), false);

        // External store replacement after render must not be dropped by stale row closures
        h.manager.store = {
            version: 1,
            rules: [...h.manager.store.rules, { id: 'c4', name: '新注入规则', type: 'system_suffix', source: 'user', isBuiltin: false, enabled: false, wrap: false, scope: 'global', content: '' }],
        };
        findRow(h.document, 'c2').querySelector('button[data-tree-action="indent"]').click();
        assert.equal(h.manager.uiState.tree.order.includes('c4'), true);
        assert.equal(rowIds(h.document).includes('c4'), true);
        h.document.querySelector('.tavern-view-tab[data-view="official"]').click();
        h.document.querySelector('.tavern-view-tab[data-view="custom"]').click();

        assert.deepEqual(h.manager.store.rules.slice(0, beforeSnapshot.length), beforeSnapshot);
        assert.equal(h.savedCalls.length, 0);
    } finally {
        h.cleanup();
    }
});

test('add/delete/edit write queue serialization, tree preservation across reopen, over-deep outdent, stale drag MIME, modified Alt, and no-op drop', async () => {
    // 1. Two queued add failures leave no ghost rules, preserve view/selection, and never corrupt tree
    const addResolvers = [];
    const hAdd = createHarness({ rules: sampleRules() });
    try {
        await hAdd.manager.openManagerModal();
        hAdd.document.querySelector('.tavern-view-tab[data-view="official"]').click();
        hAdd.manager.selectedRuleId = 'off_1';
        hAdd.window.chatAPI.tavernSaveRules = () => new Promise(r => { addResolvers.push(r); });

        const p1 = hAdd.manager._addNewRule('system_suffix');
        const p2 = hAdd.manager._addNewRule('system_suffix');
        await new Promise(r => setTimeout(r, 10));
        assert.equal(addResolvers.length, 1);
        addResolvers[0]({ success: false, error: 'ENOSPC' });
        await p1;
        await new Promise(r => setTimeout(r, 10));
        assert.equal(addResolvers.length, 2);
        addResolvers[1]({ success: false, error: 'ENOSPC' });
        await p2;

        assert.equal(hAdd.manager.store.rules.length, 6);
        assert.equal(hAdd.manager.uiState.view, 'official');
        assert.equal(hAdd.manager.selectedRuleId, 'off_1');
        assert.equal(hAdd.readUiState()?.view, 'official');
        assert.deepEqual(hAdd.readUiState()?.tree?.order, []);

        // Concurrent edit save while add is pending runs strictly after add fails (no disk/memory split)
        let diskRules = structuredClone(hAdd.manager.store.rules);
        const queuedSaves = [];
        hAdd.window.chatAPI.tavernSaveRules = (store) => new Promise(resolve => {
            queuedSaves.push({ snapshot: structuredClone(store), resolve });
        });
        hAdd.document.querySelector('.tavern-view-tab[data-view="custom"]').click();
        findRow(hAdd.document, 'c1').click();
        hAdd.document.querySelector('input[data-field="name"]').value = 'c1-edited';
        const pendingAdd = hAdd.manager._addNewRule('system_suffix');
        const pendingEdit = hAdd.manager._saveCurrentEdit();
        await new Promise(r => setTimeout(r, 10));
        assert.equal(queuedSaves.length, 1);
        queuedSaves[0].resolve({ success: false, error: 'IO' });
        await pendingAdd;
        await new Promise(r => setTimeout(r, 10));
        assert.equal(queuedSaves.length, 2);
        diskRules = queuedSaves[1].snapshot.rules;
        queuedSaves[1].resolve({ success: true, store: queuedSaves[1].snapshot });
        await pendingEdit;
        assert.deepEqual(hAdd.manager.store.rules.map(r => r.name), diskRules.map(r => r.name));
        assert.equal(hAdd.manager.store.rules.find(r => r.id === 'c1').name, 'c1-edited');
        assert.equal(hAdd.manager.store.rules.length, 6);
    } finally {
        hAdd.cleanup();
    }

    // 2. Delete keeps unrelated tree mutations intact during save (both success & failure), serializes edit save, and refreshes reopened Modal B
    const extraRules = [...sampleRules(), { id: 'c4', name: '自定义四', type: 'system_suffix', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', content: '4' }];
    const delCalls = [];
    const hDel = createHarness({
        rules: extraRules,
        initialUiState: {
            version: 1,
            view: 'custom',
            listWidth: null,
            tree: { order: ['c1', 'c2', 'c3', 'c4'], parentById: { c2: 'c1', c3: 'c2' }, collapsedById: {} },
        },
    });
    try {
        await hDel.manager.openManagerModal();
        hDel.window.confirm = () => true;
        hDel.window.chatAPI.tavernSaveRules = (store) => new Promise(resolve => {
            delCalls.push({ snapshot: structuredClone(store), resolve });
        });

        // Delete c2 fails after user indents c4 under its previous sibling c1 -> full chain c1->c2->c3 and c4->c1 preserved
        findRow(hDel.document, 'c2').click();
        const delFail = hDel.manager._deleteCurrentRule();
        await new Promise(r => setTimeout(r, 10));
        findRow(hDel.document, 'c4').querySelector('button[data-tree-action="indent"]').click();
        assert.equal(hDel.manager.uiState.tree.parentById.c4, 'c1');
        assert.equal(hDel.manager.uiState.tree.parentById.c2, 'c1');
        delCalls[0].resolve({ success: false, error: 'IO' });
        await delFail;
        assert.equal(hDel.manager.store.rules.some(r => r.id === 'c2'), true);
        assert.equal(hDel.manager.uiState.tree.parentById.c2, 'c1');
        assert.equal(hDel.manager.uiState.tree.parentById.c3, 'c2');
        assert.equal(hDel.manager.uiState.tree.parentById.c4, 'c1');

        // Delete c2 succeeds while user closes Modal A and queues reopening Modal B -> Modal B waits for write and shows c3 at depth 1
        const delOk = hDel.manager._deleteCurrentRule();
        await new Promise(r => setTimeout(r, 10));
        hDel.manager.closeManagerModal({ emitVisibilityEvent: false });
        const reopenPromise = hDel.manager.openManagerModal();
        await new Promise(r => setTimeout(r, 10));
        delCalls[1].resolve({ success: true, store: delCalls[1].snapshot });
        await Promise.all([delOk, reopenPromise]);
        assert.equal(hDel.manager.uiState.tree.parentById.c3, 'c1');
        assert.equal(hDel.manager.uiState.tree.parentById.c4, 'c1');
        assert.equal(findRow(hDel.document, 'c3').getAttribute('data-depth'), '1');

        // Delete c1 fails while edit of c3 is queued -> edit runs strictly after rollback, zero disk/memory split
        findRow(hDel.document, 'c1').click();
        const delC1 = hDel.manager._deleteCurrentRule();
        await new Promise(r => setTimeout(r, 10));
        findRow(hDel.document, 'c3').click();
        hDel.document.querySelector('input[data-field="name"]').value = 'c3-edited';
        const editC3 = hDel.manager._saveCurrentEdit();
        assert.equal(delCalls.length, 3);
        delCalls[2].resolve({ success: false, error: 'IO' });
        await delC1;
        await new Promise(r => setTimeout(r, 10));
        assert.equal(delCalls.length, 4);
        assert.equal(delCalls[3].snapshot.rules.some(r => r.id === 'c1'), true);
        assert.equal(delCalls[3].snapshot.rules.find(r => r.id === 'c3').name, 'c3-edited');
        delCalls[3].resolve({ success: true, store: delCalls[3].snapshot });
        await editC3;
        assert.equal(hDel.manager.store.rules.some(r => r.id === 'c1'), true);
        assert.equal(hDel.manager.store.rules.find(r => r.id === 'c3').name, 'c3-edited');
    } finally {
        hDel.cleanup();
    }

    // Transient loadStore failure returning empty rules must not wipe persisted tree
    const hEmpty = createHarness({
        rules: [],
        initialUiState: {
            version: 1,
            view: 'custom',
            listWidth: null,
            tree: { order: ['c1', 'c2'], parentById: { c2: 'c1' }, collapsedById: { c1: true } },
        },
    });
    try {
        await hEmpty.manager.openManagerModal();
        assert.deepEqual(Array.from(hEmpty.manager.uiState.tree.order), ['c1', 'c2']);
        assert.equal(hEmpty.manager.uiState.tree.parentById.c2, 'c1');
    } finally {
        hEmpty.cleanup();
    }

    // 3. Over-deep legacy chain can outdent; Ctrl+Alt+ArrowRight ignored; stale _draggedRuleId rejects text/plain; no-op drop stays unhighlighted
    const overDeepRules = Array.from({ length: 11 }, (_, i) => ({
        id: `d${i}`, name: `D${i}`, type: 'system_suffix', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', content: '',
    }));
    const parentById = {};
    for (let i = 1; i <= 10; i++) parentById[`d${i}`] = `d${i - 1}`;
    const hTree = createHarness({
        rules: overDeepRules,
        initialUiState: { version: 1, view: 'custom', listWidth: null, tree: { order: overDeepRules.map(r => r.id), parentById, collapsedById: {} } },
    });
    try {
        await hTree.manager.openManagerModal();
        findRow(hTree.document, 'd10').querySelector('button[data-tree-action="outdent"]').click();
        assert.equal(hTree.manager.uiState.tree.parentById.d10, 'd8');

        const hSmall = createHarness({ rules: sampleRules() });
        try {
            await hSmall.manager.openManagerModal();
            const r1 = findRow(hSmall.document, 'c1');
            const r2 = findRow(hSmall.document, 'c2');
            setRect(r1, { top: 0, height: 40 });
            r2.dispatchEvent(new hSmall.window.KeyboardEvent('keydown', { key: 'ArrowRight', altKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
            assert.equal(hSmall.manager.uiState.tree.parentById.c2, undefined);

            // Stale _draggedRuleId must not hijack external text/plain dragover
            hSmall.manager._draggedRuleId = 'c2';
            const extDt = createDataTransfer();
            extDt.setData('text/plain', 'external');
            const extOver = makeDragEvent(hSmall.window, 'dragover', { clientY: 20, dataTransfer: extDt });
            r1.dispatchEvent(extOver);
            assert.equal(extOver.defaultPrevented, false);

            // No-op drop (c2 after c1) must not light drop indicator
            const ownDt = createDataTransfer();
            ownDt.setData('application/x-vcp-tavern-rule', 'c2');
            const noopOver = makeDragEvent(hSmall.window, 'dragover', { clientY: 38, dataTransfer: ownDt });
            r1.dispatchEvent(noopOver);
            assert.equal(noopOver.defaultPrevented, false);
            assert.equal(r1.hasAttribute('data-drop-zone'), false);
        } finally {
            hSmall.cleanup();
        }
    } finally {
        hTree.cleanup();
    }
});

test('partial/empty snapshots preserve persisted tree, reopen mid-delete promotes children, and popover toggle queues immutably', async () => {
    // 1. Partial snapshot + tab switch must not wipe missing rules from persisted tree
    const fullTree = {
        version: 1,
        view: 'custom',
        listWidth: null,
        tree: { order: ['c1', 'c2', 'c3'], parentById: { c2: 'c1', c3: 'c2' }, collapsedById: { c1: true } },
    };
    const hPartial = createHarness({
        rules: [sampleRules().find(r => r.id === 'c3'), sampleRules().find(r => r.id === 'off_1')],
        initialUiState: fullTree,
    });
    try {
        await hPartial.manager.openManagerModal();
        assert.deepEqual(rowIds(hPartial.document), ['c3']);
        hPartial.document.querySelector('.tavern-view-tab[data-view="official"]').click();
        const persisted = hPartial.readUiState();
        assert.deepEqual(persisted.tree.order, ['c1', 'c2', 'c3']);
        assert.deepEqual(persisted.tree.parentById, { c2: 'c1', c3: 'c2' });
        assert.deepEqual(persisted.tree.collapsedById, { c1: true });
    } finally {
        hPartial.cleanup();
    }

    // 2. Adding a rule while store is transiently empty preserves old tree metadata
    const hEmptyAdd = createHarness({ rules: [], initialUiState: fullTree });
    try {
        await hEmptyAdd.manager.openManagerModal();
        hEmptyAdd.document.querySelector('[data-action="add"]').click();
        await new Promise(r => setTimeout(r, 20));
        const newId = hEmptyAdd.manager.store.rules[0].id;
        const persisted = hEmptyAdd.readUiState();
        assert.deepEqual(persisted.tree.order, ['c1', 'c2', 'c3', newId]);
        assert.deepEqual(persisted.tree.parentById, { c2: 'c1', c3: 'c2' });
    } finally {
        hEmptyAdd.cleanup();
    }

    // 3. Reopening Modal B when disk already dropped c2 while delete(c2) is still settling still promotes c3 -> c1
    let resolveDel;
    const hReopen = createHarness({ rules: sampleRules(), initialUiState: fullTree });
    try {
        await hReopen.manager.openManagerModal();
        hReopen.window.confirm = () => true;
        const origGet = hReopen.window.chatAPI.tavernGetRules;
        let disk = structuredClone(sampleRules());
        hReopen.window.chatAPI.tavernGetRules = async () => ({ success: true, store: { version: 1, rules: structuredClone(disk) } });
        hReopen.window.chatAPI.tavernSaveRules = (store) => new Promise(resolve => {
            disk = structuredClone(store.rules);
            resolveDel = () => resolve({ success: true, store: structuredClone(store) });
        });
        findRow(hReopen.document, 'c1').querySelector('button[data-tree-action="toggle"]').click();
        findRow(hReopen.document, 'c2').click();
        const delPromise = hReopen.manager._deleteCurrentRule();
        await new Promise(r => setTimeout(r, 10));
        hReopen.manager.closeManagerModal({ emitVisibilityEvent: false });
        // Simulate Modal B reopening while delete(c2) is in flight; loadStore waits behind the write
        // so Modal B always sees the promoted tree (c3 -> c1) with zero stale-read race.
        const reopenPromise = hReopen.manager.openManagerModal();
        await new Promise(r => setTimeout(r, 10));
        resolveDel();
        await Promise.all([delPromise, reopenPromise]);
        assert.equal(hReopen.manager.uiState.tree.parentById.c3, 'c1');
        assert.equal(hReopen.readUiState().tree.parentById.c3, 'c1');
        assert.equal(findRow(hReopen.document, 'c3').getAttribute('data-depth'), '1');
        hReopen.window.chatAPI.tavernGetRules = origGet;
    } finally {
        hReopen.cleanup();
    }

    // 4. Popover checkbox toggle queued behind an in-flight edit save must not be overwritten or lost
    const hPop = createHarness({ rules: sampleRules() });
    try {
        await hPop.manager.openManagerModal();
        hPop.manager.overrideOwner = null;
        hPop.manager.showPopover(hPop.document.body);
        const popSaves = [];
        hPop.window.chatAPI.tavernSaveRules = (store) => new Promise(resolve => {
            popSaves.push({ snapshot: structuredClone(store), resolve });
        });
        findRow(hPop.document, 'c1').click();
        hPop.document.querySelector('input[data-field="name"]').value = 'c1-new-name';
        const editPromise = hPop.manager._saveCurrentEdit();
        await new Promise(r => setTimeout(r, 10));

        const popRow = Array.from(hPop.document.querySelectorAll('.tavern-popover .tavern-rule-row'))
            .find(el => el.textContent.includes('自定义二'));
        const checkbox = popRow.querySelector('input[type="checkbox"]');
        checkbox.click();
        await new Promise(r => setTimeout(r, 10));

        assert.equal(popSaves.length, 1);
        popSaves[0].resolve({ success: true, store: popSaves[0].snapshot });
        await editPromise;
        await new Promise(r => setTimeout(r, 10));
        assert.equal(popSaves.length, 2);
        assert.equal(popSaves[1].snapshot.rules.find(r => r.id === 'c1').name, 'c1-new-name');
        assert.equal(popSaves[1].snapshot.rules.find(r => r.id === 'c2').enabled, true);
        popSaves[1].resolve({ success: true, store: popSaves[1].snapshot });
        await new Promise(r => setTimeout(r, 10));
        assert.equal(hPop.manager.store.rules.find(r => r.id === 'c1').name, 'c1-new-name');
        assert.equal(hPop.manager.store.rules.find(r => r.id === 'c2').enabled, true);
    } finally {
        hPop.cleanup();
    }
});

test('non-modal popover override snapshot stays isolated from store, loadStore serializes behind writes, and popover escapes type tags', async () => {
    const baseRules = [
        ...sampleRules(),
        { id: 'xss_type', name: 'XSS标签', type: '<img src=x onerror=alert(1)>', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', content: '' },
    ];
    const h = createHarness({ rules: baseRules });
    try {
        await h.manager.openManagerModal();
        h.window.VCPStateChannels = {
            get(name) {
                return name === 'conversation.current' ? { get: () => ({ itemType: 'agent', itemId: 'nova' }) } : null;
            },
        };
        let resolveSave;
        let getCalls = 0;
        let disk = structuredClone(baseRules);
        h.window.chatAPI.tavernGetRules = async () => {
            getCalls += 1;
            return { success: true, store: { version: 1, rules: structuredClone(disk) } };
        };
        h.window.chatAPI.tavernSaveRules = (store) => new Promise(resolve => {
            resolveSave = () => {
                disk = structuredClone(store.rules);
                resolve({ success: true, store: structuredClone(store) });
            };
        });
        h.window.chatAPI.resolveConversationContext = async () => ({
            success: true,
            rules: disk.map(r => r.id === 'c1'
                ? { ...r, enabled: false, globalEnabled: true, overrideEnabled: false, overrideKey: 'user:c1' }
                : { ...r, globalEnabled: r.enabled !== false, overrideEnabled: null, overrideKey: `${r.source || 'user'}:${r.id}` }),
        });
        h.window.chatAPI.tavernToggleRuleEnabled = async (key) => {
            disk = disk.map(r => `${r.source || 'user'}:${r.id}` === key ? { ...r, enabled: !r.enabled } : r);
            return { success: true, store: { version: 1, rules: structuredClone(disk) } };
        };

        // 1. loadStore() called while an edit save is in flight waits for the write instead of reading stale data
        findRow(h.document, 'c1').click();
        h.document.querySelector('input[data-field="name"]').value = 'c1-saved-first';
        const savePromise = h.manager._saveCurrentEdit();
        await new Promise(r => setTimeout(r, 10));
        const popPromise = h.manager.togglePopover(h.document.body);
        await new Promise(r => setTimeout(r, 10));
        assert.equal(getCalls, 0);
        resolveSave();
        await Promise.all([savePromise, popPromise]);
        assert.equal(getCalls, 1);

        // 2. Popover holds override snapshot separately; global store stays completely clean and type tag is escaped
        const storeC1 = h.manager.store.rules.find(r => r.id === 'c1');
        assert.equal(storeC1.name, 'c1-saved-first');
        assert.equal(storeC1.enabled, true);
        assert.equal('overrideEnabled' in storeC1, false);
        assert.equal('globalEnabled' in storeC1, false);
        assert.equal('overrideKey' in storeC1, false);
        assert.equal(h.manager.popoverRules.find(r => r.id === 'c1').overrideEnabled, false);
        assert.equal(h.document.querySelectorAll('.tavern-popover img').length, 0);

        // 3. Global toggle via override capsule updates store, open manager list row, and selected edit checkbox without losing draft
        findRow(h.document, 'c2').click();
        h.document.querySelector('input[data-field="name"]').value = 'c2-unsaved-draft';
        const c2Row = Array.from(h.document.querySelectorAll('.tavern-popover .tavern-rule-row'))
            .find(el => el.textContent.includes('自定义二'));
        c2Row.querySelector('.tavern-override-segment[data-value="inherit"]').click();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(h.manager.store.rules.find(r => r.id === 'c2').enabled, true);
        assert.equal(findRow(h.document, 'c2').classList.contains('disabled'), false);
        assert.equal(h.document.querySelector('[data-role="edit"] [data-field="enabled"]').checked, true);
        assert.equal(h.document.querySelector('input[data-field="name"]').value, 'c2-unsaved-draft');

        // 4. Malformed tavernToggleRuleEnabled receipt (missing target rule) must not wipe store.rules
        const beforeCount = h.manager.store.rules.length;
        h.window.chatAPI.tavernToggleRuleEnabled = async () => ({ success: true, store: { version: 1, rules: [] } });
        c2Row.querySelector('.tavern-override-segment[data-value="inherit"]').click();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(h.manager.store.rules.length, beforeCount);

        h.manager.hidePopover();
        assert.equal(h.manager.popoverRules, null);

        // 5. Global popover checkbox also syncs selected edit panel enabled state without clobbering draft
        h.window.chatAPI.tavernSaveRules = async (store) => {
            disk = structuredClone(store.rules);
            return { success: true, store: structuredClone(store) };
        };
        h.manager.overrideOwner = null;
        h.manager.showPopover(h.document.body);
        const c2GlobalRow = Array.from(h.document.querySelectorAll('.tavern-popover .tavern-rule-row'))
            .find(el => el.textContent.includes('自定义二'));
        c2GlobalRow.querySelector('input[type="checkbox"]').click();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(h.manager.store.rules.find(r => r.id === 'c2').enabled, false);
        assert.equal(h.document.querySelector('[data-role="edit"] [data-field="enabled"]').checked, false);
        assert.equal(h.document.querySelector('input[data-field="name"]').value, 'c2-unsaved-draft');
    } finally {
        h.cleanup();
    }
});

test('move/indent preserves missing and cross-view tree entries and treats visual no-op after expanded parent as unchanged', async () => {
    const h = createHarness({
        rules: sampleRules(),
        initialUiState: {
            version: 1,
            view: 'custom',
            listWidth: null,
            tree: {
                order: ['c1', 'c2', 'c3', 'c_missing', 'c_missing_child', 'off_1'],
                parentById: { c_missing_child: 'c_missing', c3: 'off_1' },
                collapsedById: { c_missing: true },
            },
        },
    });
    try {
        await h.manager.openManagerModal();
        findRow(h.document, 'c2').querySelector('button[data-tree-action="indent"]').click();
        const persisted = h.readUiState();
        assert.deepEqual(persisted.tree.order, ['c1', 'c2', 'c3', 'c_missing', 'c_missing_child', 'off_1']);
        assert.equal(persisted.tree.parentById.c2, 'c1');
        assert.equal(persisted.tree.parentById.c_missing_child, 'c_missing');
        assert.equal(persisted.tree.parentById.c3, 'off_1');
        assert.equal(persisted.tree.collapsedById.c_missing, true);

        // Dragging c3 onto bottom edge ("after") of expanded parent c1 (rows already [c1, c2, c3]) is a visual no-op
        const r1 = findRow(h.document, 'c1');
        const r3 = findRow(h.document, 'c3');
        setRect(r1, { top: 0, height: 40 });
        const dt = createDataTransfer();
        r3.dispatchEvent(makeDragEvent(h.window, 'dragstart', { dataTransfer: dt }));
        const overNoop = makeDragEvent(h.window, 'dragover', { clientY: 38, dataTransfer: dt });
        r1.dispatchEvent(overNoop);
        assert.equal(overNoop.defaultPrevented, false);
        assert.equal(r1.hasAttribute('data-drop-zone'), false);
    } finally {
        h.cleanup();
    }
});
