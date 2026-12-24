import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const root = process.cwd();
const tavernManagerSource = fs.readFileSync(path.join(root, 'Tavernmodules/tavern-manager.js'), 'utf8');

function sampleRules() {
    return [
        { id: 'off_1', builtinKey: 'off_1', name: '官方一', type: 'system_suffix', source: 'official', isBuiltin: true, enabled: true, wrap: true, scope: 'global', content: 'o1', hasOfficialUpdate: true, officialDefault: { name: '官方一', type: 'system_suffix', scope: 'global', wrap: true, content: 'o2' } },
        { id: 'c1', name: '自定义一', type: 'system_suffix', source: 'user', isBuiltin: false, enabled: true, wrap: true, scope: 'global', content: '1' },
        { id: 'c2', name: '自定义二', type: 'user_suffix', source: 'user', isBuiltin: false, enabled: false, wrap: false, scope: 'global', content: '2' },
    ];
}

function createHarness(rules = sampleRules()) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'http://localhost',
        runScripts: 'outside-only',
    });
    const { window } = dom;
    let disk = structuredClone(rules);
    window.chatAPI = {
        async tavernGetRules() {
            return { success: true, store: { version: 1, rules: structuredClone(disk) } };
        },
        async tavernSaveRules(store) {
            disk = structuredClone(store.rules);
            return { success: true, store: { version: 1, rules: structuredClone(disk) } };
        },
    };
    window.uiHelperFunctions = {};
    window.eval(tavernManagerSource);
    return {
        window,
        document: window.document,
        manager: window.TavernManager,
        getDisk: () => disk,
        setDisk: (next) => { disk = structuredClone(next); },
        cleanup() {
            window.TavernManager?.hidePopover?.();
            window.TavernManager?.closeManagerModal?.({ emitVisibilityEvent: false });
            dom.window.close();
        },
    };
}

test('write queue serializes load/add/edit/delete and recovers after failures', async () => {
    const h = createHarness();
    try {
        await h.manager.openManagerModal();
        const calls = [];
        let getCalls = 0;
        h.window.chatAPI.tavernGetRules = async () => {
            getCalls += 1;
            return { success: true, store: { version: 1, rules: structuredClone(h.getDisk()) } };
        };
        h.window.chatAPI.tavernSaveRules = (store) => new Promise(resolve => {
            calls.push({ snapshot: structuredClone(store), resolve });
        });

        const c1 = Array.from(h.document.querySelectorAll('.tavern-manager-list-item')).find(el => el.dataset.id === 'c1');
        c1.click();
        h.document.querySelector('input[data-field="name"]').value = 'c1-edited';
        const pEdit = h.manager._saveCurrentEdit();
        const pAdd = h.manager._addNewRule('system_suffix');
        const pLoad = h.manager.loadStore();
        await new Promise(r => setTimeout(r, 10));
        assert.equal(calls.length, 1);
        assert.equal(getCalls, 0);

        h.setDisk(calls[0].snapshot.rules);
        calls[0].resolve({ success: true, store: calls[0].snapshot });
        await pEdit;
        await new Promise(r => setTimeout(r, 10));
        assert.equal(calls.length, 2);
        calls[1].resolve({ success: false, error: 'ENOSPC' });
        await pAdd;
        await pLoad;
        assert.equal(getCalls, 1);
        assert.equal(h.manager.store.rules.find(r => r.id === 'c1').name, 'c1-edited');
        assert.equal(h.manager.store.rules.length, 3);
    } finally {
        h.cleanup();
    }
});

test('popover override snapshot stays isolated from store and global toggles sync edit panel without losing draft', async () => {
    const h = createHarness();
    try {
        await h.manager.openManagerModal();
        h.window.VCPStateChannels = {
            get(name) {
                return name === 'conversation.current' ? { get: () => ({ itemType: 'agent', itemId: 'nova' }) } : null;
            },
        };
        h.window.chatAPI.resolveConversationContext = async () => ({
            success: true,
            rules: h.getDisk().map(r => r.id === 'c1'
                ? { ...r, enabled: false, globalEnabled: true, overrideEnabled: false, overrideKey: 'user:c1' }
                : { ...r, globalEnabled: r.enabled !== false, overrideEnabled: null, overrideKey: `${r.source || 'user'}:${r.id}` }),
        });
        h.window.chatAPI.tavernToggleRuleEnabled = async (key) => {
            const next = h.getDisk().map(r => `${r.source || 'user'}:${r.id}` === key ? { ...r, enabled: !r.enabled } : r);
            h.setDisk(next);
            return { success: true, store: { version: 1, rules: structuredClone(next) } };
        };

        await h.manager.togglePopover(h.document.body);
        const storeC1 = h.manager.store.rules.find(r => r.id === 'c1');
        assert.equal(storeC1.enabled, true);
        assert.equal('overrideEnabled' in storeC1, false);
        assert.equal(h.manager.popoverRules.find(r => r.id === 'c1').overrideEnabled, false);

        const c2Item = Array.from(h.document.querySelectorAll('.tavern-manager-list-item')).find(el => el.dataset.id === 'c2');
        c2Item.click();
        h.document.querySelector('input[data-field="name"]').value = 'c2-draft';
        const c2Pop = Array.from(h.document.querySelectorAll('.tavern-popover .tavern-rule-row')).find(el => el.textContent.includes('自定义二'));
        c2Pop.querySelector('.tavern-override-segment[data-value="inherit"]').click();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(h.document.querySelector('[data-role="edit"] [data-field="enabled"]').checked, true);
        assert.equal(h.document.querySelector('input[data-field="name"]').value, 'c2-draft');

        h.window.chatAPI.tavernToggleRuleEnabled = async () => ({ success: true, store: { version: 1, rules: [] } });
        c2Pop.querySelector('.tavern-override-segment[data-value="inherit"]').click();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(h.manager.store.rules.length, 3);
        h.manager.hidePopover();
        assert.equal(h.manager.popoverRules, null);
    } finally {
        h.cleanup();
    }
});
