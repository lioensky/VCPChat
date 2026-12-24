import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import SettingsManager from '../modules/utils/appSettingsManager.js';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const mainHtml = read('main.html');
const template = id => {
    const start = mainHtml.indexOf(`<template id="${id}Template">`);
    const body = mainHtml.slice(mainHtml.indexOf('>', start) + 1, mainHtml.indexOf('</template>', start));
    assert.ok(start >= 0, id);
    return body;
};
const modals = ['filterRulesModal', 'filterRuleEditorModal', 'toolAutoApprovalRuleEditorModal'];

/** 真实的规则界面接真实的 settings.json 读写；save 可替换成失败或挂起的结果。 */
async function setup(t, { initial = {} } = {}) {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'vcp-filter-rules-'));
    const file = path.join(dir, 'settings.json');
    const manager = new SettingsManager(file);
    await manager.updateSettings(initial);
    const { window: win } = new JSDOM(modals.map(template).join(''), { runScripts: 'outside-only', url: 'http://localhost/' });
    t.after(() => { win.close(); rmSync(dir, { recursive: true, force: true }); });
    const doc = win.document;
    let settings = await manager.readSettings();
    const toasts = [], closed = [];
    let failNextSet = false;
    let pending = 0;
    const api = { saveSettings: payload => manager.updateSettings(payload) };
    win.eval(read('modules/filterManager.js'));
    win.filterManager.init({
        electronAPI: { saveSettings: async payload => {
            pending += 1;
            try { return await api.saveSettings(structuredClone(payload)); } finally { pending -= 1; }
        } },
        uiHelper: {
            showToastNotification: (message, type) => toasts.push({ message, type }),
            showConfirmDialog: async () => true,
            openModal: id => doc.getElementById(id).classList.add('active'),
            closeModal: id => { closed.push(id); doc.getElementById(id).classList.remove('active'); },
        },
        refs: { globalSettingsRef: { get: () => settings, set: value => {
            if (failNextSet) { failNextSet = false; throw new Error('listener failed'); }
            settings = value;
        } } },
    });
    for (const modalId of modals) doc.dispatchEvent(new win.CustomEvent('modal-ready', { detail: { modalId } }));
    const $ = selector => doc.querySelector(selector);
    // 等在途的写盘全部返回，并留出几轮让界面更新
    const settle = async () => {
        for (let quiet = 0; quiet < 5; quiet = pending ? 0 : quiet + 1) await new Promise(resolve => setTimeout(resolve, 2));
    };
    return {
        win, $, api, toasts, closed, settle,
        settings: () => settings,
        failNextSet: () => { failNextSet = true; },
        restarted: () => new SettingsManager(file).readSettings(),
        submit: async form => {
            $(form).dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
            await settle();
        },
        toggleAutoApproval: async checked => {
            const box = $('#toolAutoApprovalEnabled');
            box.checked = checked;
            box.dispatchEvent(new win.Event('change', { bubbles: true }));
            await settle();
        },
    };
}

const approvalRule = { id: 'a', name: '读取文件', toolPattern: 'FileRead', matchMode: 'exact', enabled: true, order: 1 };

test('tool auto-approval switch and rules survive a restart', async t => {
    const f = await setup(t);
    assert.equal((await f.restarted()).toolAutoApprovalEnabled, false);
    await f.toggleAutoApproval(true);
    f.$('#addToolAutoApprovalRuleBtn').click();
    f.$('#toolAutoApprovalRuleName').value = '读取文件';
    f.$('#toolAutoApprovalPattern').value = 'FileRead';
    await f.submit('#toolAutoApprovalRuleEditorForm');
    const saved = await f.restarted();
    assert.equal(saved.toolAutoApprovalEnabled, true);
    assert.deepEqual(saved.toolAutoApprovalRules.map(rule => rule.toolPattern), ['FileRead']);
});

test('turning auto-approval off stays off after a restart', async t => {
    const f = await setup(t, { initial: { toolAutoApprovalEnabled: true, toolAutoApprovalRules: [approvalRule] } });
    await f.toggleAutoApproval(false);
    const saved = await f.restarted();
    assert.equal(saved.toolAutoApprovalEnabled, false);
    assert.equal(saved.toolAutoApprovalRules.length, 1);
});

test('a failed auto-approval switch reverts and never reports success', async t => {
    const f = await setup(t);
    for (const save of [async () => ({ success: false, error: 'disk full' }), async () => { throw new Error('ipc closed'); }]) {
        f.api.saveSettings = save;
        f.toasts.length = 0;
        await f.toggleAutoApproval(true);
        assert.equal(f.settings().toolAutoApprovalEnabled, false);
        assert.equal(f.$('#toolAutoApprovalEnabled').checked, false);
        assert.deepEqual(f.toasts.map(toast => toast.type), ['error']);
    }
});

const filterRule = { id: 'f', name: '日记', type: 'whitelist', pattern: 'DailyNote', matchPositions: ['contain'], duration: 7, durationInfinite: false, enabled: true, order: 1 };
const failed = async () => ({ success: false, error: 'disk full' });

test('a rule that fails to save keeps the editor open and the list unchanged', async t => {
    const f = await setup(t, { initial: { filterRules: [filterRule], toolAutoApprovalRules: [approvalRule] } });
    f.api.saveSettings = failed;
    f.$('#addFilterRuleBtn').click();
    f.$('#filterRuleName').value = '新规则';
    f.$('#filterRulePattern').value = 'X';
    f.$('input[name="matchPosition"]').checked = true;
    await f.submit('#filterRuleEditorForm');
    f.$('#addToolAutoApprovalRuleBtn').click();
    f.$('#toolAutoApprovalRuleName').value = '新工具';
    f.$('#toolAutoApprovalPattern').value = 'Shell';
    await f.submit('#toolAutoApprovalRuleEditorForm');
    assert.deepEqual(f.closed, []);
    assert.equal(f.$('#filterRuleName').value, '新规则');
    assert.deepEqual(f.settings().filterRules.map(rule => rule.id), ['f']);
    assert.deepEqual(f.settings().toolAutoApprovalRules.map(rule => rule.id), ['a']);
    assert.deepEqual(f.toasts.map(toast => toast.type), ['error', 'error']);
});

test('toggling or deleting a rule takes effect only after it is saved', async t => {
    const f = await setup(t, { initial: { filterRules: [filterRule], toolAutoApprovalRules: [approvalRule] } });
    const save = f.api.saveSettings;
    f.win.filterManager.openFilterRulesModal();
    const button = (list, text) => [...f.$(list).querySelectorAll('button')].find(node => node.textContent === text);
    f.api.saveSettings = failed;
    for (const list of ['#filterRulesList', '#toolAutoApprovalRulesList']) {
        button(list, '启用').click();
        await f.settle();
        button(list, '删除').click();
        await f.settle();
        assert.ok(button(list, '启用'), list);
    }
    assert.equal(f.settings().filterRules[0].enabled, true);
    assert.equal(f.settings().toolAutoApprovalRules[0].enabled, true);
    f.api.saveSettings = save;
    for (const list of ['#filterRulesList', '#toolAutoApprovalRulesList']) button(list, '启用').click();
    await f.settle();
    const saved = await f.restarted();
    assert.equal(saved.filterRules[0].enabled, false);
    assert.equal(saved.toolAutoApprovalRules[0].enabled, false);
});

test('submitting twice while saving adds one rule, and a late save leaves a reopened editor alone', async t => {
    const f = await setup(t);
    const save = f.api.saveSettings;
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    f.api.saveSettings = async payload => { await gate; return save(payload); };
    const fill = value => {
        f.$('#toolAutoApprovalRuleName').value = value;
        f.$('#toolAutoApprovalPattern').value = value;
    };
    f.$('#addToolAutoApprovalRuleBtn').click();
    fill('First');
    f.submit('#toolAutoApprovalRuleEditorForm');
    f.submit('#toolAutoApprovalRuleEditorForm');
    f.$('#cancelToolAutoApprovalRuleEditor').click();
    f.$('#addToolAutoApprovalRuleBtn').click();
    fill('Second');
    release();
    await f.settle();
    assert.deepEqual((await f.restarted()).toolAutoApprovalRules.map(rule => rule.name), ['First']);
    assert.ok(f.$('#toolAutoApprovalRuleEditorModal').classList.contains('active'));
    assert.equal(f.$('#toolAutoApprovalRuleName').value, 'Second');
});

test('an unexpected error while saving one rule does not block later saves', async t => {
    const f = await setup(t);
    f.$('#addToolAutoApprovalRuleBtn').click();
    f.$('#toolAutoApprovalRuleName').value = '读取文件';
    f.$('#toolAutoApprovalPattern').value = 'FileRead';
    f.failNextSet();
    await f.submit('#toolAutoApprovalRuleEditorForm');
    assert.deepEqual(f.closed, [], 'the editor stays open so the rule can be submitted again');
    assert.deepEqual(f.toasts.map(toast => toast.type), ['error']);

    await f.submit('#toolAutoApprovalRuleEditorForm');
    assert.deepEqual(f.closed, ['toolAutoApprovalRuleEditorModal']);
    assert.deepEqual((await f.restarted()).toolAutoApprovalRules.map(rule => rule.toolPattern), ['FileRead']);
});
