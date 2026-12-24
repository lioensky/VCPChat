import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const root = process.cwd();
const tavernManagerSource = fs.readFileSync(path.join(root, 'Tavernmodules/tavern-manager.js'), 'utf8');
const rulesEngineSource = fs.readFileSync(path.join(root, 'modules/tavernRulesEngine.js'), 'utf8');

function createHarness({ rules = [], withEngine = false } = {}) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'http://localhost',
        runScripts: 'outside-only',
    });
    const { window } = dom;
    const current = structuredClone(rules);
    window.chatAPI = {
        async tavernGetRules() {
            return { success: true, store: { version: 1, rules: structuredClone(current) } };
        },
        async tavernSaveRules(store) {
            const snap = structuredClone(store);
            current.length = 0;
            current.push(...snap.rules);
            return { success: true, store: snap };
        },
    };
    window.uiHelperFunctions = {};
    if (withEngine) window.eval(rulesEngineSource);
    window.eval(tavernManagerSource);
    return {
        window,
        document: window.document,
        manager: window.TavernManager,
        cleanup() {
            window.TavernManager?.hidePopover?.();
            window.TavernManager?.closeManagerModal?.({ emitVisibilityEvent: false });
            dom.window.close();
        },
    };
}

test('new rules default enabled and wrap to false in both engine and fallback modes', async () => {
    for (const withEngine of [true, false]) {
        const h = createHarness({ withEngine });
        try {
            await h.manager.openManagerModal();
            h.document.querySelector('[data-action="add"]').click();
            await new Promise(resolve => setTimeout(resolve, 20));
            const created = h.manager.store.rules[0];
            assert.equal(created.enabled, false, `withEngine=${withEngine}`);
            assert.equal(created.wrap, false, `withEngine=${withEngine}`);
            assert.equal(h.document.querySelector('[data-field="enabled"]').checked, false);
            assert.equal(h.document.querySelector('[data-field="wrap"]').checked, false);
        } finally {
            h.cleanup();
        }
    }
});

test('rule type labels are HTML-escaped in both manager list and popover', async () => {
    const h = createHarness({
        rules: [
            { id: 'x1', name: 'bad', type: '<script>alert(1)</script>', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', content: '' },
            { id: 'x2', name: 'bad2', type: '<img src=x>', source: 'user', isBuiltin: false, enabled: false, wrap: false, scope: 'global', content: '' },
        ],
    });
    try {
        await h.manager.openManagerModal();
        assert.equal(h.document.querySelectorAll('.tavern-manager-list script, .tavern-manager-list img').length, 0);
        h.manager.showPopover(h.document.body);
        assert.equal(h.document.querySelectorAll('.tavern-popover script, .tavern-popover img').length, 0);
    } finally {
        h.cleanup();
    }
});
