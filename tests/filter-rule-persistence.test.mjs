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
    const api = { saveSettings: payload => manager.updateSettings(payload) };
    win.eval(read('modules/filterManager.js'));
    win.filterManager.init({
        electronAPI: { saveSettings: payload => api.saveSettings(structuredClone(payload)) },
        uiHelper: {
            showToastNotification: (message, type) => toasts.push({ message, type }),
            showConfirmDialog: async () => true,
            openModal: id => doc.getElementById(id).classList.add('active'),
            closeModal: id => { closed.push(id); doc.getElementById(id).classList.remove('active'); },
        },
        refs: { globalSettingsRef: { get: () => settings, set: value => { settings = value; } } },
    });
    for (const modalId of modals) doc.dispatchEvent(new win.CustomEvent('modal-ready', { detail: { modalId } }));
    const $ = selector => doc.querySelector(selector);
    const settle = () => new Promise(resolve => setTimeout(resolve, 40));
    return {
        win, $, api, toasts, closed, settle,
        settings: () => settings,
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
