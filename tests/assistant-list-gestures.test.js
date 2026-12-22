const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { CreationController } = require('../modules/ui-system/next-shell/creation-controller.js');
const { LifecycleScope } = require('../modules/ui-system/lifecycle-scope.js');
const { SurfaceController } = require('../modules/ui-system/surface-controller.js');

const ROOT = path.resolve(__dirname, '..');

test('Stage 2: right-drag swap >= 5px swaps in place, < 5px preserves avatar-only drawer, Escape & disabled guard', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div class="sidebar vcp-ui-scope"><ul id="agentList"></ul></div></body></html>', {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
    });
    const w = dom.window;
    try {
        w.Sortable = function () { this.destroy = () => {}; };
        w.eval(fs.readFileSync(path.join(ROOT, 'modules/itemListManager.js'), 'utf8'));

        let swapEnabled = true;
        const orderSaves = [];
        const drawerEvents = [];
        w.document.addEventListener('compact-sidebar-open-topics', e => drawerEvents.push(e.detail));

        const ul = w.document.getElementById('agentList');
        w.itemListManager.init({
            elements: { itemListUl: ul },
            electronAPI: {
                getAgents: async () => [
                    { id: 'a1', name: '可可' },
                    { id: 'a2', name: '诺瓦' },
                    { id: 'a3', name: '莱恩' },
                ],
                getAgentGroups: async () => [],
                loadSettings: async () => ({
                    combinedItemOrder: [
                        { id: 'a1', type: 'agent' },
                        { id: 'a2', type: 'agent' },
                        { id: 'a3', type: 'agent' },
                    ],
                }),
                getUnreadTopicCounts: async () => ({ success: true, counts: {} }),
                saveCombinedItemOrder: async order => {
                    orderSaves.push(Array.from(order, x => x.id));
                    return { success: true };
                },
            },
            refs: {
                currentSelectedItemRef: { get: () => null, set() {} },
                globalSettingsRef: { get: () => ({ enableAssistantRightDragSwap: swapEnabled }) },
            },
            mainRendererFunctions: { selectItem: async () => {} },
            uiHelper: { showToastNotification() {} },
        });

        await w.itemListManager.loadItems();
        const assignRects = () => {
            const rows = Array.from(ul.querySelectorAll('li[data-item-id]'));
            rows.forEach((row, idx) => {
                const top = idx * 40;
                row.getBoundingClientRect = () => ({ left: 0, right: 200, top, bottom: top + 36, width: 200, height: 36 });
            });
            return rows;
        };

        // 1. >= 5px right drag swaps first and last
        let rows = assignRects();
        rows[0].dispatchEvent(new w.MouseEvent('pointerdown', { button: 2, clientX: 50, clientY: 18, bubbles: true, cancelable: true }));
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 50, clientY: 98, bubbles: true }));
        assert.ok(w.document.querySelector('.vcp-agent-drag-proxy.vcp-ui-scope'), 'drag proxy should exist during right drag');
        w.document.dispatchEvent(new w.MouseEvent('pointerup', { button: 2, clientX: 50, clientY: 98, bubbles: true }));
        await new Promise(r => setTimeout(r, 10));

        assert.deepEqual(Array.from(ul.querySelectorAll('li[data-item-id]'), li => li.dataset.itemId), ['a3', 'a2', 'a1']);
        assert.deepEqual(Array.from(w.itemListManager.getLoadedItems(), x => x.id), ['a3', 'a2', 'a1']);
        assert.equal(orderSaves.length, 1);
        assert.deepEqual(orderSaves[0], ['a3', 'a2', 'a1']);
        assert.equal(w.document.querySelector('.vcp-agent-drag-proxy'), null);

        // Next contextmenu immediately after swap is suppressed
        const ctxAfterSwap = new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
        rows[0].dispatchEvent(ctxAfterSwap);
        assert.equal(ctxAfterSwap.defaultPrevented, true);

        // 2. < 5px click in avatar-only preserves topic drawer
        w.document.querySelector('.sidebar').classList.add('avatar-only');
        rows = assignRects();
        rows[1].dispatchEvent(new w.MouseEvent('pointerdown', { button: 2, clientX: 50, clientY: 58, bubbles: true, cancelable: true }));
        w.document.dispatchEvent(new w.MouseEvent('pointerup', { button: 2, clientX: 52, clientY: 59, bubbles: true }));
        rows[1].dispatchEvent(new w.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 10));
        assert.equal(drawerEvents.length, 1);
        assert.equal(drawerEvents[0].itemId, 'a2');
        assert.equal(orderSaves.length, 1);

        // 3. Escape cancels without saving
        rows = assignRects();
        rows[0].dispatchEvent(new w.MouseEvent('pointerdown', { button: 2, clientX: 50, clientY: 18, bubbles: true, cancelable: true }));
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 50, clientY: 98, bubbles: true }));
        w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        w.document.dispatchEvent(new w.MouseEvent('pointerup', { button: 2, clientX: 50, clientY: 98, bubbles: true }));
        assert.equal(orderSaves.length, 1);

        // 4. Disabled negative case
        swapEnabled = false;
        rows = assignRects();
        rows[0].dispatchEvent(new w.MouseEvent('pointerdown', { button: 2, clientX: 50, clientY: 18, bubbles: true, cancelable: true }));
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 50, clientY: 98, bubbles: true }));
        assert.equal(w.document.querySelector('.vcp-agent-drag-proxy'), null);
        w.document.dispatchEvent(new w.MouseEvent('pointerup', { button: 2, clientX: 50, clientY: 98, bubbles: true }));
        assert.equal(orderSaves.length, 1);

        w.itemListManager.resetMouseEventStates();
    } finally {
        dom.window.close();
    }
});

test('Stage 3: CreationController group preset prefills name, deduplicates member chips, and passes initialMembers', async () => {
    const dom = new JSDOM('<!doctype html><html data-ui-mode="next"><body></body></html>', { pretendToBeVisual: true });
    try {
        dom.window.VCPLifecycle = { LifecycleScope };
        dom.window.VCPUISurface = { SurfaceController };
        dom.window.VCPWebAwesome = {
            getRuntimeState: () => ({ state: 'ready' }),
            loadComponents: async () => {},
            isDefined: () => true,
            mountScope: () => () => {},
        };
        const controls = [];
        const ui = {
            controls,
            feedback: { toast() {} },
            create(name, options = {}) {
                const el = dom.window.document.createElement(
                    name === 'Input' ? 'input' : name === 'Select' ? 'select' : name === 'Button' ? 'button' : 'div'
                );
                if (name === 'Input' && options.value) el.value = options.value;
                if (name === 'SegmentedControl') {
                    const currentVal = options.value || 'agent';
                    (options.items || []).forEach(item => {
                        const btn = dom.window.document.createElement('button');
                        btn.type = 'button';
                        btn.setAttribute('role', 'radio');
                        btn.dataset.value = item.value;
                        btn.setAttribute('aria-checked', String(item.value === currentVal));
                        el.appendChild(btn);
                    });
                }
                const ctrl = {
                    element: el,
                    control: el,
                    options: { ...options },
                    update(patch) { Object.assign(this.options, patch); },
                    getValue: () => el.value || '',
                    focus: () => {},
                    destroy: () => el.remove(),
                };
                if (name === 'Field') {
                    el.append(options.control.element);
                    ctrl.control = options.control.control;
                }
                if (name === 'Modal') {
                    el.append(options.content, ...options.actions.map(a => a.element));
                    ctrl.close = val => { options.onClose?.(val); el.remove(); };
                }
                controls.push(ctrl);
                return ctrl;
            },
        };
        const createdGroups = [];
        const controller = new CreationController({
            window: dom.window,
            document: dom.window.document,
            getUi: () => ui,
            getApi: () => ({ getCachedModels: async () => [] }),
            commands: () => ({
                createAgent: async () => ({ success: true }),
                createGroup: async payload => {
                    createdGroups.push(payload);
                    return { success: true };
                },
            }),
        });
        controller.mount();
        await controller.open({
            type: 'group',
            name: '可可、诺瓦 的讨论组',
            members: [{ id: 'a1', name: '可可' }, { id: 'a2', name: '诺瓦' }, { id: 'a1', name: '可可' }],
        });
        const form = dom.window.document.querySelector('.next-ui-create-dialog-form');
        assert.equal(form.querySelector('input').value, '可可、诺瓦 的讨论组');
        assert.deepEqual(Array.from(form.querySelectorAll('.next-ui-create-dialog-member-chip'), c => c.textContent), ['可可', '诺瓦']);
        form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
        await new Promise(r => setImmediate(r));
        assert.equal(createdGroups.length, 1);
        assert.deepEqual(Array.from(createdGroups[0].initialMembers), ['a1', 'a2']);
        controller.dispose();
    } finally {
        dom.window.close();
    }
});

test('Stage 3: left-drag >= 35% merge locks target, opens prefilled create group, adds to group with dedup, and respects disabled flag', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div class="sidebar vcp-ui-scope"><ul id="agentList"></ul></div></body></html>', {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only',
    });
    const w = dom.window;
    try {
        let sortableOpts = null;
        w.Sortable = function (_el, opts) { sortableOpts = opts; this.destroy = () => {}; };
        w.eval(fs.readFileSync(path.join(ROOT, 'modules/itemListManager.js'), 'utf8'));

        let mergeEnabled = true;
        const orderSaves = [];
        const groupSaves = [];
        const openedPresets = [];
        const toasts = [];
        let confirmResponse = true;
        let confirmCalls = 0;

        w.topTabManager = { openCreateDialog: async preset => { openedPresets.push(preset); } };
        w.VCPUI = {
            feedback: {
                confirm: async () => {
                    confirmCalls += 1;
                    return confirmResponse;
                },
            },
        };

        const groupsData = [{ id: 'g_existing', name: '项目组', mode: 'sequential', members: ['member_0'] }];
        const ul = w.document.getElementById('agentList');
        w.itemListManager.init({
            elements: { itemListUl: ul },
            electronAPI: {
                getAgents: async () => [
                    { id: 'a1', name: '可可' },
                    { id: 'a2', name: '诺瓦' },
                    { id: 'member_0', name: '老成员' },
                ],
                getAgentGroups: async () => groupsData.map(g => ({ ...g, members: [...g.members] })),
                loadSettings: async () => ({
                    combinedItemOrder: [
                        { id: 'a1', type: 'agent' },
                        { id: 'a2', type: 'agent' },
                        { id: 'member_0', type: 'agent' },
                        { id: 'g_existing', type: 'group' },
                    ],
                }),
                getUnreadTopicCounts: async () => ({ success: true, counts: {} }),
                saveCombinedItemOrder: async order => { orderSaves.push(order); return { success: true }; },
                saveAgentGroupConfig: async (groupId, patch) => {
                    groupSaves.push({ groupId, patch });
                    const g = groupsData.find(x => x.id === groupId);
                    if (g && Array.isArray(patch.members)) g.members = [...patch.members];
                    return { success: true };
                },
            },
            refs: {
                currentSelectedItemRef: { get: () => null, set() {} },
                globalSettingsRef: { get: () => ({ enableAssistantMergeToGroup: mergeEnabled }) },
            },
            mainRendererFunctions: { selectItem() {} },
            uiHelper: { showToastNotification: (msg, type) => toasts.push({ msg, type }) },
        });

        await w.itemListManager.loadItems();
        const assignRects = () => {
            const rows = Array.from(ul.querySelectorAll('li[data-item-id]'));
            rows.forEach((row, idx) => {
                const top = idx * 40;
                row.getBoundingClientRect = () => ({ left: 0, right: 200, top, bottom: top + 36, width: 200, height: 36 });
            });
            return rows;
        };

        // 1. Agent a1 onto Agent a2 -> opens create group modal, restores DOM, no order save
        let rows = assignRects();
        await sortableOpts.onStart({ item: rows[0] });
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 100, clientY: 58, bubbles: true }));
        assert.equal(rows[1].classList.contains('is-merge-target'), true);
        assert.equal(sortableOpts.onMove(), false);
        ul.insertBefore(rows[1], rows[0]);
        await sortableOpts.onEnd({ from: ul, to: ul, oldIndex: 0, newIndex: 1 });
        assert.equal(orderSaves.length, 0);
        assert.equal(openedPresets.length, 1);
        assert.equal(openedPresets[0].type, 'group');
        assert.deepEqual(Array.from(openedPresets[0].members, m => m.id), ['a1', 'a2']);
        assert.deepEqual(Array.from(ul.children, el => el.dataset.itemId), ['a1', 'a2', 'member_0', 'g_existing']);

        // 2. Duplicate member_0 onto Group g_existing -> info toast, no confirm/save
        rows = assignRects();
        await sortableOpts.onStart({ item: rows[2] });
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 100, clientY: 138, bubbles: true }));
        await sortableOpts.onEnd({ from: ul, to: ul, oldIndex: 2, newIndex: 3 });
        assert.equal(confirmCalls, 0);
        assert.equal(groupSaves.length, 0);
        assert.ok(toasts.some(t => t.type === 'info'));

        // 3. Cancelled confirm when dragging a1 onto Group g_existing -> no save
        confirmResponse = false;
        rows = assignRects();
        await sortableOpts.onStart({ item: rows[0] });
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 100, clientY: 138, bubbles: true }));
        await sortableOpts.onEnd({ from: ul, to: ul, oldIndex: 0, newIndex: 3 });
        assert.equal(confirmCalls, 1);
        assert.equal(groupSaves.length, 0);

        // 4. Confirmed add a1 onto Group g_existing -> minimal members patch saved
        confirmResponse = true;
        rows = assignRects();
        await sortableOpts.onStart({ item: rows[0] });
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 100, clientY: 138, bubbles: true }));
        await sortableOpts.onEnd({ from: ul, to: ul, oldIndex: 0, newIndex: 3 });
        assert.equal(confirmCalls, 2);
        assert.equal(groupSaves.length, 1);
        assert.deepEqual(Array.from(Object.keys(groupSaves[0].patch)), ['members']);
        assert.deepEqual(Array.from(groupSaves[0].patch.members), ['member_0', 'a1']);

        // 5. Scheme A vertical band check (enabled): near 28% edge does not lock, middle 44% core locks, crossing far 28% edge unlocks & allows Sortable reorder
        rows = assignRects(); // rows[1] rect: top=40, bottom=76, height=36 -> core is [50.08, 65.92]
        assert.equal(sortableOpts.invertSwap, true);
        assert.ok(Math.abs(sortableOpts.invertedSwapThreshold - 0.56) < 1e-9);
        await sortableOpts.onStart({ item: rows[0] });
        // Gap / near 28% band (clientY = 45 -> relY = 5/36 ≈ 13.9% < 28%): no premature merge lock
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 100, clientY: 45, bubbles: true }));
        assert.equal(rows[1].classList.contains('is-merge-target'), false);
        assert.equal(sortableOpts.onMove({}, { clientX: 100, clientY: 45 }), true);
        // Middle 44% core (clientY = 58 -> relY = 18/36 = 50%): locks merge target
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 100, clientY: 58, bubbles: true }));
        assert.equal(rows[1].classList.contains('is-merge-target'), true);
        assert.equal(sortableOpts.onMove({}, { clientX: 100, clientY: 58 }), false);
        // Far 28% edge band (clientY = 72 -> relY = 32/36 ≈ 88.9% > 72%): immediately unlocks for reorder
        assert.equal(sortableOpts.onMove({}, { clientX: 100, clientY: 72 }), true);
        assert.equal(rows[1].classList.contains('is-merge-target'), false);
        assert.equal(rows[0].classList.contains('is-merge-source'), false);
        ul.insertBefore(rows[1], rows[0]);
        await sortableOpts.onEnd({ from: ul, to: ul, oldIndex: 0, newIndex: 1 });
        assert.equal(orderSaves.length, 1);
        assert.deepEqual(Array.from(orderSaves[0], x => x.id), ['a2', 'a1', 'member_0', 'g_existing']);
        assert.equal(openedPresets.length, 1); // did not trigger another group creation modal
        // Restore DOM order for subsequent negative check
        ul.insertBefore(rows[0], rows[1]);

        // 5b. Animated FLIP guard: a swapped neighbor still mid-animation (getBoundingClientRect under cursor, but toRect moved away) must NOT re-lock merge
        rows = assignRects();
        await sortableOpts.onStart({ item: rows[1] });
        // Simulate rows[0] having already swapped down in layout (toRect at 40..76) while its visual rect is still mid-transition at 40..76, or vice versa:
        rows[0].animated = 1;
        rows[0].toRect = { left: 0, right: 200, top: 0, bottom: 36, width: 200, height: 36 };
        rows[0].getBoundingClientRect = () => ({ left: 0, right: 200, top: 40, bottom: 76, width: 200, height: 36 });
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 100, clientY: 58, bubbles: true }));
        assert.equal(rows[0].classList.contains('is-merge-target'), false);
        assert.equal(sortableOpts.onMove({}, { clientX: 100, clientY: 58 }), true);
        rows[0].animated = 0;
        rows[0].toRect = null;
        await sortableOpts.onEnd({ from: ul, to: ul, oldIndex: 1, newIndex: 1 });

        // 6. Disabled negative case -> even in middle 44% core, normal reorder save proceeds
        mergeEnabled = false;
        rows = assignRects();
        await sortableOpts.onStart({ item: rows[0] });
        w.document.dispatchEvent(new w.MouseEvent('pointermove', { clientX: 100, clientY: 58, bubbles: true }));
        assert.equal(rows[1].classList.contains('is-merge-target'), false);
        ul.insertBefore(rows[1], rows[0]);
        await sortableOpts.onEnd({ from: ul, to: ul, oldIndex: 0, newIndex: 1 });
        assert.equal(orderSaves.length, 2);

        w.itemListManager.resetMouseEventStates();
    } finally {
        dom.window.close();
    }
});

test('Stage 4: middle-click minimal topic popover, no middle drag, wheel zone routing, 120ms debounce, Esc/Enter & mode shunting', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div class="sidebar vcp-ui-scope"><ul id="agentList"></ul></div></body></html>', {
        url: 'https://vcpchat.local/main.html',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
    });
    const w = dom.window;
    try {
        w.Sortable = function () { this.destroy = () => {}; };
        w.eval(fs.readFileSync(path.join(ROOT, 'modules/assistantTopicPopover.js'), 'utf8'));
        w.eval(fs.readFileSync(path.join(ROOT, 'modules/itemListManager.js'), 'utf8'));

        let middleMode = 'topic-popover';
        let wheelZone = 'anchor';
        let currentSelected = null;
        let currentTopicId = null;
        const selectItemCalls = [];
        const selectTopicCalls = [];
        const createdTopicCalls = [];
        const tabSwitches = [];

        w.uiManager = { switchToTab: tab => tabSwitches.push(tab) };
        const topicsByItem = {
            a1: [
                { id: 't_old', name: '早期话题', createdAt: Date.now() - 3600_000 },
                { id: 't_recent', name: '最近话题', createdAt: Date.now() - 30_000 },
                { id: 't_mid', name: '中间话题', createdAt: Date.now() - 600_000 },
            ],
        };

        const ul = w.document.getElementById('agentList');
        w.itemListManager.init({
            elements: { itemListUl: ul },
            electronAPI: {
                getAgents: async () => [{ id: 'a1', name: '可可' }, { id: 'a2', name: '诺瓦' }],
                getAgentGroups: async () => [],
                loadSettings: async () => ({
                    combinedItemOrder: [{ id: 'a1', type: 'agent' }, { id: 'a2', type: 'agent' }],
                }),
                getUnreadTopicCounts: async () => ({ success: true, counts: {} }),
                getAgentTopics: async id => topicsByItem[id] || [],
                getTopicActivityTimes: async id => id === 'a1'
                    ? new Map([['t_old', Date.now() - 3600_000], ['t_recent', Date.now() - 20_000], ['t_mid', Date.now() - 600_000]])
                    : new Map(),
            },
            refs: {
                currentSelectedItemRef: { get: () => currentSelected, set: v => { currentSelected = v; } },
                currentTopicIdRef: { get: () => currentTopicId, set: v => { currentTopicId = v; } },
                globalSettingsRef: { get: () => ({ assistantMiddleClickMode: middleMode, assistantTopicWheelZone: wheelZone }) },
            },
            mainRendererFunctions: {
                selectItem: async (id, type, name, avatarUrl, cfg, options) => {
                    selectItemCalls.push({ id, type, options });
                    currentSelected = { id, type, name, avatarUrl, config: cfg };
                    currentTopicId = options?.preferredTopicId || (topicsByItem[id]?.[0]?.id ?? 'default');
                },
                selectTopic: async topicId => {
                    selectTopicCalls.push(topicId);
                    currentTopicId = topicId;
                },
                createNewTopicForItem: async (itemId, itemType) => {
                    createdTopicCalls.push({ itemId, itemType });
                },
            },
            uiHelper: { showToastNotification() {} },
        });

        await w.itemListManager.loadItems();
        const rows = Array.from(ul.querySelectorAll('li[data-item-id]'));
        rows.forEach((row, idx) => {
            row.getBoundingClientRect = () => ({ left: 12, right: 212, top: 40 + idx * 40, bottom: 76 + idx * 40, width: 200, height: 36 });
        });

        // 1. Middle mousedown prevents default (no middle drag)
        const midDown = new w.MouseEvent('mousedown', { button: 1, bubbles: true, cancelable: true });
        rows[0].dispatchEvent(midDown);
        assert.equal(midDown.defaultPrevented, true);

        // 2. Middle auxclick opens popover & selects item
        rows[0].dispatchEvent(new w.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 25));
        assert.equal(selectItemCalls.length, 1);
        const popover = w.document.querySelector('.vcp-topic-popover.vcp-ui-scope');
        assert.ok(popover, 'topic popover should render');
        assert.equal(popover.getAttribute('draggable'), 'false');

        // Sorted by activity desc: t_recent, t_mid, t_old
        const items = Array.from(popover.querySelectorAll('.vcp-topic-popover-item'));
        assert.deepEqual(Array.from(items, el => el.dataset.topicId), ['t_recent', 't_mid', 't_old']);

        // 3. Wheel inside popover list in 'anchor' zone only browses (does not switch topic)
        const listEl = popover.querySelector('.vcp-topic-popover-list');
        const headerEl = popover.querySelector('.vcp-topic-popover-header');
        const listWheel = new w.WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true });
        listEl.dispatchEvent(listWheel);
        assert.equal(listWheel.defaultPrevented, false);
        await new Promise(r => setTimeout(r, 150));
        assert.equal(selectTopicCalls.length, 0);

        // Wheel on anchor in 'anchor' zone switches topic after 120ms debounce (t_old -> wraps to t_recent)
        rows[0].dispatchEvent(new w.WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 150));
        assert.deepEqual(selectTopicCalls, ['t_recent']);

        // 4. Zone = 'header'
        wheelZone = 'header';
        rows[0].dispatchEvent(new w.WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 150));
        assert.equal(selectTopicCalls.length, 1);
        headerEl.dispatchEvent(new w.WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 150));
        assert.deepEqual(selectTopicCalls, ['t_recent', 't_mid']);

        // 5. Zone = 'alt'
        wheelZone = 'alt';
        listEl.dispatchEvent(new w.WheelEvent('wheel', { deltaY: 120, altKey: false, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 150));
        assert.equal(selectTopicCalls.length, 2);
        listEl.dispatchEvent(new w.WheelEvent('wheel', { deltaY: 120, altKey: true, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 150));
        assert.deepEqual(selectTopicCalls, ['t_recent', 't_mid', 't_old']);

        // 6. Keyboard ArrowDown + Enter selects topic and closes
        w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
        w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        await new Promise(r => setTimeout(r, 25));
        assert.equal(w.assistantTopicPopover.isOpen(), false);
        assert.equal(selectTopicCalls.at(-1), 't_recent');

        // 7. Reopen + Escape closes without switching
        const prevTopicCalls = selectTopicCalls.length;
        rows[0].dispatchEvent(new w.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 25));
        w.document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        assert.equal(w.assistantTopicPopover.isOpen(), false);
        assert.equal(selectTopicCalls.length, prevTopicCalls);

        // 8. Reopen + click '+ 新话题' invokes callback and closes
        rows[0].dispatchEvent(new w.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 25));
        w.document.querySelector('.vcp-topic-popover-new-btn').click();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(w.assistantTopicPopover.isOpen(), false);
        assert.deepEqual(createdTopicCalls, [{ itemId: 'a1', itemType: 'agent' }]);

        // 9. Mode shunting: topics-tab and disabled
        middleMode = 'topics-tab';
        rows[1].dispatchEvent(new w.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 130));
        assert.equal(w.assistantTopicPopover.isOpen(), false);
        assert.deepEqual(tabSwitches, ['topics']);

        middleMode = 'disabled';
        const beforeDisabled = selectItemCalls.length;
        rows[0].dispatchEvent(new w.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 25));
        assert.equal(selectItemCalls.length, beforeDisabled);
        assert.equal(w.assistantTopicPopover.isOpen(), false);

        w.itemListManager.resetMouseEventStates();
    } finally {
        dom.window.close();
    }
});