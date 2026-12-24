'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

test('popover displays enabled rules first without changing store or execution order', () => {
    const dom = new JSDOM('<div class="tavern-popover"><div class="tavern-popover-body"></div></div>', {
        runScripts: 'outside-only'
    });
    try {
        dom.window.eval(fs.readFileSync(path.join(__dirname, '../Tavernmodules/tavern-manager.js'), 'utf8'));
        const manager = dom.window.TavernManager;
        manager.popoverEl = dom.window.document.querySelector('.tavern-popover');
        const rules = [
            { id: 'off1', name: 'match off1', enabled: false },
            { id: 'on1', name: 'match on1', enabled: true },
            { id: 'off2', name: 'other off2', enabled: false },
            { id: 'default', name: 'match default' },
            { id: 'on2', name: 'other on2', enabled: true }
        ];
        manager.store = { version: 1, rules };
        const original = JSON.stringify(manager.store);
        const ids = () => Array.from(manager.popoverEl.querySelectorAll('.tavern-rule-row'), row => row.dataset.ruleId);
        manager._renderPopoverList();
        assert.deepEqual(ids(), ['on1', 'default', 'on2', 'off1', 'off2']);
        assert.deepEqual(Array.from(manager.popoverEl.querySelectorAll('input'), input => input.checked),
            [true, true, true, false, false]);
        assert.equal(JSON.stringify(manager.store), original);
        assert.equal(manager.store.rules, rules);
        assert.deepEqual(Array.from(manager.getActiveRulesForScope('agent'), rule => rule.id), ['on1', 'default', 'on2']);

        manager._renderPopoverList('match');
        assert.deepEqual(ids(), ['on1', 'default', 'off1']);
        assert.equal(JSON.stringify(manager.store), original);

        manager._renderPopoverList('missing');
        assert.deepEqual(ids(), []);
        assert.match(manager.popoverEl.textContent, /未找到匹配的规则/);

        rules.forEach(rule => { rule.enabled = false; });
        manager._renderPopoverList();
        assert.deepEqual(ids(), rules.map(rule => rule.id));
        rules.forEach(rule => { rule.enabled = true; });
        manager._renderPopoverList();
        assert.deepEqual(ids(), rules.map(rule => rule.id));

        manager.store.rules = [];
        manager._renderPopoverList();
        assert.match(manager.popoverEl.textContent, /还没有任何规则/);
    } finally {
        dom.window.close();
    }
});
test('local capsule writes target override, supports keyboard and rolls back failure', async () => {
    const dom = new JSDOM('<div class="tavern-popover"><div class="tavern-popover-body"></div></div>', {
        runScripts: 'outside-only',
    });
    try {
        const calls = [];
        let fail = false;
        let globalEnabled = false;
        const globalCalls = [];
        dom.window.electronAPI = {
            updateConversationOverride: async (owner, patch) => {
                calls.push(JSON.parse(JSON.stringify({ owner, patch })));
                return fail ? { success: false, error: 'disk full' } : { success: true };
            },
            tavernToggleRuleEnabled: async key => {
                globalCalls.push(key);
                if (fail) return { success: false, error: 'disk full' };
                globalEnabled = !globalEnabled;
                return { success: true, store: { rules: [
                    { id: 'r', source: 'official', enabled: globalEnabled },
                ] } };
            },
            tavernSaveRules: () => { throw new Error('local UI must not write global store'); },
        };
        dom.window.eval(fs.readFileSync(path.join(__dirname, '../Tavernmodules/tavern-manager.js'), 'utf8'));
        await new Promise(resolve => setImmediate(resolve));
        const manager = dom.window.TavernManager;
        manager.popoverEl = dom.window.document.querySelector('.tavern-popover');
        manager.overrideOwner = { type: 'group', id: 'g' };
        manager.store = { rules: [{
            id: 'r', name: 'rule', enabled: false, globalEnabled: false,
            overrideEnabled: null, overrideKey: 'official:r',
        }] };
        manager._renderPopoverList();
        const capsule = manager.popoverEl.querySelector('[role="radiogroup"]');
        const buttons = [...capsule.querySelectorAll('[role="radio"]')];
        assert.deepEqual(buttons.map(button => button.textContent), ['全局', '开启', '关闭']);
        assert.equal(capsule.dataset.value, 'inherit');
        buttons[1].click();
        assert.equal(capsule.getAttribute('aria-busy'), 'true');
        buttons[2].click(); // 保存期间不重复发请求
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(calls[0], {
            owner: { type: 'group', id: 'g' },
            patch: { kind: 'rule', key: 'official:r', value: true },
        });
        assert.equal(manager.store.rules[0].enabled, true);
        assert.equal(calls.length, 1);
        fail = true;
        buttons[2].click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(capsule.dataset.value, 'true');
        assert.equal(buttons[1].getAttribute('aria-checked'), 'true');
        assert.equal(capsule.hasAttribute('aria-busy'), false);
        fail = false;
        buttons[1].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(capsule.dataset.value, 'inherit');
        assert.equal(calls.at(-1).patch.value, null);
        buttons[0].dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'End', bubbles: true }));
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(capsule.dataset.value, 'false');
        assert.equal(calls.at(-1).patch.value, false);
        assert.equal(buttons.filter(button => button.tabIndex === 0).length, 1);
        buttons[0].click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(capsule.dataset.value, 'inherit');
        assert.equal(globalCalls.length, 0, 'first click only restores inheritance');
        assert.equal(capsule.dataset.globalEnabled, 'false');
        buttons[0].click();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(globalCalls, ['official:r']);
        assert.equal(capsule.dataset.globalEnabled, 'true');
        assert.equal(manager.store.rules[0].enabled, true);
        fail = true;
        buttons[0].click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(capsule.dataset.globalEnabled, 'true', 'failed global write retains confirmed state');
        assert.equal(manager.store.rules[0].enabled, true);
        fail = false;
        buttons[0].click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(capsule.dataset.globalEnabled, 'false');
        assert.equal(manager.store.rules[0].enabled, false);
    } finally { dom.window.close(); }
});

test('runtimeSwitch rules stay pinned in dedicated top slot without shifting body rule order', async () => {
    const dom = new JSDOM('<div class="tavern-popover"><div class="tavern-popover-body"></div></div>', {
        runScripts: 'outside-only',
    });
    try {
        dom.window.electronAPI = {
            updateConversationOverride: async () => ({ success: true }),
            tavernSaveRules: async store => ({ success: true, store }),
        };
        dom.window.eval(fs.readFileSync(path.join(__dirname, '../Tavernmodules/tavern-manager.js'), 'utf8'));
        await new Promise(resolve => setImmediate(resolve));
        const manager = dom.window.TavernManager;
        manager.popoverEl = dom.window.document.querySelector('.tavern-popover');
        const fcRule = {
            id: 'builtin_hosted_native_fc',
            name: 'VCP 原生函数调用 (FC)',
            type: 'system_suffix',
            runtimeSwitch: true,
            isBuiltin: true,
            source: 'official',
            scope: 'global',
            enabled: false,
            globalEnabled: false,
            overrideEnabled: null,
            overrideKey: 'official:builtin_hosted_native_fc',
        };
        const normalRules = [
            { id: 'off1', name: '普通关闭1', enabled: false, globalEnabled: false, overrideEnabled: null, overrideKey: 'user:off1' },
            { id: 'on1', name: '普通开启1', enabled: true, globalEnabled: true, overrideEnabled: null, overrideKey: 'user:on1' },
            { id: 'on2', name: '普通开启2', enabled: true, globalEnabled: true, overrideEnabled: null, overrideKey: 'user:on2' },
        ];
        manager.overrideOwner = { type: 'agent', id: 'agent-a' };
        manager.store = { version: 3, rules: [...normalRules, fcRule] };

        const runtimeIds = () => Array.from(
            manager.popoverEl.querySelectorAll('.tavern-popover-runtime .tavern-rule-row'),
            row => row.dataset.ruleId
        );
        const bodyIds = () => Array.from(
            manager.popoverEl.querySelectorAll('.tavern-popover-body .tavern-rule-row'),
            row => row.dataset.ruleId
        );

        // 1. 关闭态下依然稳居顶部独立分封槽，下方普通规则顺序恒定
        manager._renderPopoverList();
        const runtimeSlot = manager.popoverEl.querySelector('.tavern-popover-runtime');
        assert.ok(runtimeSlot);
        assert.equal(runtimeSlot.hidden, false);
        assert.equal(runtimeSlot.nextElementSibling, manager.popoverEl.querySelector('.tavern-popover-body'));
        assert.deepEqual(runtimeIds(), ['builtin_hosted_native_fc']);
        assert.deepEqual(bodyIds(), ['on1', 'on2', 'off1']);

        // 2. 开启态下同样稳居顶部独立分封槽，不插入开启组末尾
        fcRule.enabled = true;
        fcRule.overrideEnabled = true;
        manager._renderPopoverList();
        assert.deepEqual(runtimeIds(), ['builtin_hosted_native_fc']);
        assert.deepEqual(bodyIds(), ['on1', 'on2', 'off1']);

        // 3. 搜索仅命中普通规则时，顶部分封槽自动隐藏，不留空白虚线框
        manager._renderPopoverList('普通开启1');
        assert.equal(runtimeSlot.hidden, true);
        assert.deepEqual(runtimeIds(), []);
        assert.deepEqual(bodyIds(), ['on1']);

        // 4. 搜索“请求开关”时，精准命中顶部分封槽，普通规则区为空
        manager._renderPopoverList('请求开关');
        assert.equal(runtimeSlot.hidden, false);
        assert.deepEqual(runtimeIds(), ['builtin_hosted_native_fc']);
        assert.deepEqual(bodyIds(), []);

        // 5. 当下方普通规则区出现纵向滚动条（例如 8px 宽度）时，顶部分封槽自动补偿右侧内边距以保持上下胶囊右边缘严格对齐
        manager._renderPopoverList('');
        const bodyEl = manager.popoverEl.querySelector('.tavern-popover-body');
        const runtimeRow = runtimeSlot.querySelector('.tavern-rule-row');
        const bodyRow = bodyEl.querySelector('.tavern-rule-row');
        runtimeRow.getBoundingClientRect = () => ({ left: 4, right: 396, top: 0, bottom: 32, width: 392, height: 32 });
        bodyRow.getBoundingClientRect = () => ({ left: 4, right: 388, top: 37, bottom: 69, width: 384, height: 32 });
        manager._syncRuntimePadding();
        assert.equal(runtimeSlot.style.paddingRight, '12px');
    } finally {
        dom.window.close();
    }
});

test('readonly overlay UI shows update dot, update banner actions, reset button, and hidden restore bar', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
        runScripts: 'outside-only',
    });
    try {
        const savedPayloads = [];
        dom.window.electronAPI = {
            tavernGetRules: async () => ({ success: true, store: { version: 3, rules: [], hiddenOfficialRules: [] } }),
            tavernSaveRules: async (store) => {
                savedPayloads.push(JSON.parse(JSON.stringify(store)));
                return { success: true, store: JSON.parse(JSON.stringify(store)) };
            },
        };
        dom.window.eval(fs.readFileSync(path.join(__dirname, '../Tavernmodules/tavern-manager.js'), 'utf8'));
        await new Promise(resolve => setImmediate(resolve));
        const manager = dom.window.TavernManager;
        manager.store = {
            version: 3,
            rules: [
                {
                    id: 'builtin_loom',
                    builtinKey: 'loom',
                    name: 'Loom权限',
                    type: 'system_suffix',
                    scope: 'global',
                    enabled: true,
                    wrap: true,
                    content: 'my custom loom',
                    source: 'official',
                    isBuiltin: true,
                    isCustomized: true,
                    hasOfficialUpdate: true,
                    officialDefault: {
                        id: 'builtin_loom',
                        builtinKey: 'loom',
                        name: 'Loom权限',
                        type: 'system_suffix',
                        scope: 'global',
                        enabled: false,
                        wrap: true,
                        content: 'upstream new loom'
                    }
                }
            ],
            hiddenOfficialRules: [
                { id: 'builtin_forbid', builtinKey: 'forbid-tools', key: 'forbid-tools', name: '禁用所有工具', type: 'system_suffix', scope: 'global' }
            ]
        };

        // 1. Popover 底栏显示轻量更新圆点
        manager.showPopover(null);
        assert.ok(manager.popoverEl.querySelector('.tavern-popover-footer .tavern-update-dot'));
        manager.hidePopover();

        // 2. 管理窗口：默认自定义视图在「官方」tab 上提示更新圆点，切到官方视图后展示标签、横幅与隐藏恢复栏
        manager.selectedRuleId = 'builtin_loom';
        manager._buildManagerModal();
        assert.ok(manager.modalEl.querySelector('.tavern-view-tab[data-view="official"] .tavern-update-dot'));
        manager.modalEl.querySelector('.tavern-view-tab[data-view="official"]').click();
        assert.ok(manager.modalEl.querySelector('.tag-official-update'));
        assert.ok(manager.modalEl.querySelector('.tavern-official-update-banner'));
        assert.match(manager.modalEl.querySelector('.tavern-official-diff-preview pre').textContent, /upstream new loom/);
        assert.ok(manager.modalEl.querySelector('[data-action="reset-official"]'));
        assert.equal(manager.modalEl.querySelector('[data-action="delete"]').textContent.trim(), '隐藏规则');

        // 点击「保留当前定制」应携带 _ackOfficialUpdate
        manager.modalEl.querySelector('[data-action="keep-custom"]').click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(savedPayloads.at(-1).rules[0]._ackOfficialUpdate, true);

        // 点击「同步官方新版」应携带 _resetOfficialPatch
        manager.modalEl.querySelector('[data-action="adopt-official"]').click();
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(savedPayloads.at(-1).rules[0]._resetOfficialPatch, true);

        // 点击隐藏官方规则恢复按钮应携带 unhideOfficialKeys
        const restoreBtn = manager.modalEl.querySelector('[data-action="unhide-one"]');
        assert.ok(restoreBtn);
        restoreBtn.click();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(savedPayloads.at(-1).unhideOfficialKeys, ['forbid-tools']);
    } finally {
        dom.window.close();
    }
});