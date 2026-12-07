'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const engine = require('../modules/tavernRulesEngine');

const officialStore = JSON.parse(
    fs.readFileSync(path.join(__dirname, '..', 'AppData', 'VCPChatTarven.official.json'), 'utf8')
);

test('official presets are loaded from the independent official JSON file', () => {
    const names = officialStore.rules.map(rule => rule.name);

    assert.equal(Object.hasOwn(engine, 'BUILTIN_RULES'), false);
    // 核心预设必须存在；新增官方预设不应让本用例失败。
    const requiredNames = [
        'Agent输出动画气泡',
        '工作区目录感知',
        '心流锁系统',
        'Loom权限',
        'VCP桌面权限',
        '文坊权限',
        '禁用所有工具',
        '获取服务器验证码',
        '窗口控制权限',
        '启用HTML多媒体能力'
    ];
    for (const name of requiredNames) {
        assert.ok(names.includes(name), `缺少核心官方预设：${name}`);
    }
    const keys = officialStore.rules.map(rule => rule.builtinKey);
    assert.ok(keys.every(key => typeof key === 'string' && key.trim().length > 0), 'builtinKey 必须是非空字符串');
    assert.equal(new Set(keys).size, keys.length, 'builtinKey 出现重复');
    assert.equal(names.includes('插件管理员'), false);
});

test('combining files marks source according to the source file', () => {
    const combined = engine.combineRuleStores(
        {
            version: 3,
            rules: [{
                id: 'official_rule',
                name: '官方规则',
                type: 'system_suffix',
                enabled: true,
                content: 'official',
                scope: 'global',
                source: 'user'
            }]
        },
        {
            version: 3,
            rules: [{
                id: 'user_rule',
                name: '用户规则',
                type: 'user_suffix',
                enabled: true,
                content: 'user',
                scope: 'agent',
                source: 'official',
                isBuiltin: true
            }]
        }
    );

    assert.equal(combined.rules[0].source, 'official');
    assert.equal(combined.rules[0].isBuiltin, true);
    assert.equal(combined.rules[1].source, 'user');
    assert.equal(combined.rules[1].isBuiltin, false);
});

test('official and user rules share the same runtime behavior', () => {
    const combined = engine.combineRuleStores(
        {
            version: 3,
            rules: [{
                id: 'official_suffix',
                name: '官方注入',
                type: 'system_suffix',
                enabled: true,
                content: 'official content',
                scope: 'global',
                wrap: false,
                order: 0
            }]
        },
        {
            version: 3,
            rules: [{
                id: 'user_suffix',
                name: '用户注入',
                type: 'system_suffix',
                enabled: true,
                content: 'user content',
                scope: 'global',
                wrap: false,
                order: 1
            }]
        }
    );

    assert.equal(
        engine.applySystemSuffix('base', combined.rules, 'agent'),
        'base\n\nofficial content\n\nuser content'
    );
});

test('pure ordering and enabled toggle keep official store untouched and omit patch', () => {
    const baseOfficial = {
        version: 3,
        rules: [{
            id: 'builtin_official_rule',
            builtinKey: 'official-rule',
            name: '官方规则',
            type: 'system_suffix',
            enabled: false,
            content: 'official v1',
            scope: 'global',
            wrap: true,
            order: 0
        }]
    };
    const baseUser = {
        version: 3,
        rules: [{
            id: 'user_rule',
            name: '用户规则',
            type: 'system_suffix',
            enabled: true,
            content: 'user',
            scope: 'global',
            wrap: true,
            order: 1
        }],
        officialOverrides: {
            'official-rule': { enabled: false, order: 0 }
        }
    };
    const officialSnapshot = JSON.stringify(baseOfficial);

    const combined = engine.combineRuleStores(baseOfficial, baseUser);
    assert.deepEqual(combined.rules.map(r => r.id), ['builtin_official_rule', 'user_rule']);
    const officialRule = combined.rules.find(rule => rule.id === 'builtin_official_rule');
    officialRule.enabled = true;
    combined.rules.reverse();

    const split = engine.splitRuleStore(combined, baseOfficial, baseUser);

    assert.equal(JSON.stringify(split.officialStore), officialSnapshot);
    assert.equal(split.userStore.rules[0].id, 'user_rule');
    assert.equal(split.userStore.rules[0].order, 0);
    assert.deepEqual(split.userStore.officialOverrides['official-rule'], {
        enabled: true,
        order: 1
    });
    assert.equal(split.userStore.officialOverrides['official-rule'].patch, undefined);

    const recombined = engine.combineRuleStores(baseOfficial, split.userStore);
    assert.deepEqual(recombined.rules.map(r => r.id), ['user_rule', 'builtin_official_rule']);
    assert.equal(recombined.rules[1].enabled, true);
    assert.equal(recombined.rules[1].isCustomized, false);
    assert.equal(recombined.rules[1].hasOfficialUpdate, false);
});

test('explicit official edit writes patch and baseHash, detects upstream update, and supports reset/ack', () => {
    const officialV1 = {
        version: 3,
        rules: [
            {
                id: 'builtin_loom',
                builtinKey: 'loom',
                name: 'Loom权限',
                type: 'system_suffix',
                enabled: false,
                content: 'loom v1',
                scope: 'global',
                wrap: true,
                order: 0
            },
            {
                id: 'builtin_flowlock',
                builtinKey: 'flowlock',
                name: '心流锁系统',
                type: 'system_suffix',
                enabled: false,
                content: 'flowlock v1',
                scope: 'global',
                wrap: true,
                order: 1
            }
        ]
    };
    const userV0 = { version: 3, rules: [], officialOverrides: {} };

    const combinedV1 = engine.combineRuleStores(officialV1, userV0);
    const loom = combinedV1.rules.find(r => r.builtinKey === 'loom');
    loom.content = 'my custom loom';
    loom.enabled = true;
    loom._patchOfficial = true;

    const saved1 = engine.splitRuleStore(combinedV1, officialV1, userV0);
    assert.deepEqual(saved1.userStore.officialOverrides.loom.patch, { content: 'my custom loom' });
    assert.equal(saved1.userStore.officialOverrides.loom.baseHash, engine.hashOfficialRule(officialV1.rules[0]));
    assert.equal(saved1.userStore.officialOverrides.flowlock.patch, undefined);

    // 模拟上游同时升级两条官方规则
    const officialV2 = {
        version: 3,
        rules: [
            { ...officialV1.rules[0], content: 'loom v2' },
            { ...officialV1.rules[1], content: 'flowlock v2' }
        ]
    };
    const combinedV2 = engine.combineRuleStores(officialV2, saved1.userStore);
    const loomV2 = combinedV2.rules.find(r => r.builtinKey === 'loom');
    const flowlockV2 = combinedV2.rules.find(r => r.builtinKey === 'flowlock');

    assert.equal(flowlockV2.content, 'flowlock v2');
    assert.equal(flowlockV2.isCustomized, false);
    assert.equal(flowlockV2.hasOfficialUpdate, false);

    assert.equal(loomV2.content, 'my custom loom');
    assert.equal(loomV2.isCustomized, true);
    assert.equal(loomV2.hasOfficialUpdate, true);
    assert.equal(loomV2.officialDefault.content, 'loom v2');

    // 确认保留定制（_ackOfficialUpdate）应更新 baseHash 消除更新提示
    const ackInput = structuredClone(combinedV2);
    ackInput.rules.find(r => r.builtinKey === 'loom')._ackOfficialUpdate = true;
    const afterAck = engine.splitRuleStore(ackInput, officialV2, saved1.userStore);
    assert.equal(afterAck.userStore.officialOverrides.loom.baseHash, engine.hashOfficialRule(officialV2.rules[0]));
    const combinedAfterAck = engine.combineRuleStores(officialV2, afterAck.userStore);
    const loomAck = combinedAfterAck.rules.find(r => r.builtinKey === 'loom');
    assert.equal(loomAck.content, 'my custom loom');
    assert.equal(loomAck.isCustomized, true);
    assert.equal(loomAck.hasOfficialUpdate, false);

    // 重置官方默认（_resetOfficialPatch）应同步新版正文并保留 order 与 enabled
    const resetInput = structuredClone(combinedV2);
    resetInput.rules.find(r => r.builtinKey === 'loom')._resetOfficialPatch = true;
    const afterReset = engine.splitRuleStore(resetInput, officialV2, saved1.userStore);
    assert.equal(afterReset.userStore.officialOverrides.loom.patch, undefined);
    assert.equal(afterReset.userStore.officialOverrides.loom.baseHash, undefined);
    assert.equal(afterReset.userStore.officialOverrides.loom.enabled, true);
    assert.equal(afterReset.userStore.officialOverrides.loom.order, 0);
    const combinedAfterReset = engine.combineRuleStores(officialV2, afterReset.userStore);
    const loomReset = combinedAfterReset.rules.find(r => r.builtinKey === 'loom');
    assert.equal(loomReset.content, 'loom v2');
    assert.equal(loomReset.isCustomized, false);
    assert.equal(loomReset.hasOfficialUpdate, false);
    assert.equal(loomReset.enabled, true);
});

test('stale modal drag reorder does not overwrite upstream official content', () => {
    const officialV1 = {
        version: 3,
        rules: [
            { id: 'o1', builtinKey: 'k1', name: '官方1', type: 'system_suffix', enabled: false, content: 'v1 text', scope: 'global', wrap: true, order: 0 },
            { id: 'o2', builtinKey: 'k2', name: '官方2', type: 'system_suffix', enabled: false, content: 'v1 two', scope: 'global', wrap: true, order: 1 }
        ]
    };
    const officialV2 = {
        version: 3,
        rules: [
            { ...officialV1.rules[0], content: 'v2 upstream text' },
            { ...officialV1.rules[1], content: 'v2 upstream two' }
        ]
    };
    const currentUser = { version: 3, rules: [], officialOverrides: {} };

    // 前端内存仍持有 v1 视图，但磁盘已 git pull 到 v2；前端仅拖拽反转排序（不带 _patchOfficial）
    const staleCombined = engine.combineRuleStores(officialV1, currentUser);
    staleCombined.rules.reverse();

    const split = engine.splitRuleStore(staleCombined, officialV2, currentUser);
    assert.equal(split.userStore.officialOverrides.k1.patch, undefined);
    assert.equal(split.userStore.officialOverrides.k2.patch, undefined);
    assert.equal(split.userStore.officialOverrides.k2.order, 0);
    assert.equal(split.userStore.officialOverrides.k1.order, 1);

    const fresh = engine.combineRuleStores(officialV2, split.userStore);
    assert.deepEqual(fresh.rules.map(r => r.builtinKey), ['k2', 'k1']);
    assert.equal(fresh.rules[0].content, 'v2 upstream two');
    assert.equal(fresh.rules[1].content, 'v2 upstream text');

    // 若后台 git pull 同时新增了前端未曾见过的第 3 条官方规则 k3，旧窗口拖拽保存不应将其误标为 hidden
    const officialV3 = {
        version: 3,
        rules: [
            ...officialV2.rules,
            { id: 'o3', builtinKey: 'k3', name: '官方新增3', type: 'system_suffix', enabled: false, content: 'v3 brand new', scope: 'global', wrap: true, order: 2 }
        ]
    };
    const splitAfterNewUpstream = engine.splitRuleStore(fresh, officialV3, split.userStore);
    assert.equal(splitAfterNewUpstream.userStore.officialOverrides.k3, undefined);
    const combinedWithNew = engine.combineRuleStores(officialV3, splitAfterNewUpstream.userStore);
    assert.deepEqual(combinedWithNew.rules.map(r => r.builtinKey), ['k2', 'k1', 'k3']);
});

test('hiding an official rule records soft-hide and unhideOfficialKeys restores it', () => {
    const baseUser = { version: 3, rules: [], officialOverrides: {} };
    const combined = engine.combineRuleStores(officialStore, baseUser);
    const remaining = {
        ...combined,
        rules: combined.rules.filter(rule => rule.builtinKey !== 'forbid-tools')
    };

    const split = engine.splitRuleStore(remaining, officialStore, baseUser);
    assert.equal(split.userStore.officialOverrides['forbid-tools'].hidden, true);
    assert.equal(split.officialStore.rules.length, officialStore.rules.length);

    const hiddenCombined = engine.combineRuleStores(officialStore, split.userStore);
    assert.equal(hiddenCombined.rules.some(rule => rule.builtinKey === 'forbid-tools'), false);
    assert.equal(hiddenCombined.rules.length, officialStore.rules.length - 1);
    assert.equal(hiddenCombined.hiddenOfficialRules.some(item => item.key === 'forbid-tools'), true);

    const unhideSplit = engine.splitRuleStore(
        { ...hiddenCombined, unhideOfficialKeys: ['forbid-tools'] },
        officialStore,
        split.userStore
    );
    assert.equal(unhideSplit.userStore.officialOverrides['forbid-tools']?.hidden, undefined);

    const restored = engine.combineRuleStores(officialStore, unhideSplit.userStore);
    assert.equal(restored.rules.some(rule => rule.builtinKey === 'forbid-tools'), true);
    assert.equal(restored.hiddenOfficialRules.length, 0);
    assert.equal(restored.rules.length, officialStore.rules.length);
});

test('new upstream official rules anchor at tail and orphan override keys are preserved', () => {
    const officialWithNew = {
        version: 3,
        rules: [
            { id: 'o1', builtinKey: 'k1', name: '既有1', type: 'system_suffix', enabled: false, content: 'c1', scope: 'global', wrap: true, order: 0 },
            { id: 'o_new', builtinKey: 'k_new', name: '上游新增', type: 'system_suffix', enabled: false, content: 'new', scope: 'global', wrap: true, order: 0 }
        ]
    };
    const userWithLayout = {
        version: 3,
        rules: [{ id: 'u1', name: '用户1', type: 'system_suffix', enabled: true, content: 'u', scope: 'global', wrap: true, order: 0 }],
        officialOverrides: {
            k1: { enabled: true, order: 1 },
            'orphan-branch-key': { enabled: true, order: 9, patch: { content: 'branch specific' }, baseHash: '12345678' }
        }
    };

    const combined = engine.combineRuleStores(officialWithNew, userWithLayout);
    assert.deepEqual(combined.rules.map(r => r.id), ['u1', 'o1', 'o_new']);

    const split = engine.splitRuleStore(combined, officialWithNew, userWithLayout);
    assert.deepEqual(split.userStore.officialOverrides['orphan-branch-key'], {
        enabled: true,
        order: 9,
        patch: { content: 'branch specific' },
        baseHash: '12345678'
    });
});

test('harvestLegacyOfficialState migrates dirty official order/enabled into user officialOverrides', () => {
    const dirtyOfficial = {
        version: 3,
        rules: [{
            id: 'builtin_flowlock',
            builtinKey: 'flowlock',
            name: '心流锁系统',
            type: 'system_suffix',
            enabled: true,
            content: 'official content',
            scope: 'global',
            wrap: true,
            order: 40
        }]
    };
    const legacyUser = {
        version: 3,
        hostedNativeFcEnabled: true,
        rules: [{
            id: 'user_custom',
            name: '个人规则',
            type: 'system_suffix',
            enabled: true,
            content: 'user content',
            scope: 'global',
            wrap: true,
            order: 5
        }]
    };

    const harvested = engine.harvestLegacyOfficialState(dirtyOfficial, legacyUser);
    assert.equal(harvested.hostedNativeFcEnabled, true);
    assert.equal(harvested.officialOverrides.flowlock.order, 40);
    assert.equal(harvested.officialOverrides.flowlock.enabled, true);

    const cleanOfficial = {
        version: 3,
        rules: [{
            ...dirtyOfficial.rules[0],
            enabled: false,
            order: 1
        }]
    };
    const merged = engine.combineRuleStores(cleanOfficial, harvested);
    const flowlock = merged.rules.find(r => r.builtinKey === 'flowlock');
    assert.equal(flowlock.order, 40);
    assert.equal(flowlock.enabled, true);
    assert.deepEqual(merged.rules.map(r => r.id), ['user_custom', 'builtin_flowlock']);
});

test('only base capabilities are enabled in the shipped official file', () => {
    const combined = engine.combineRuleStores(officialStore, { version: 3, rules: [] });
    const enabled = combined.rules.filter(rule => rule.enabled !== false);

    const allowedBaseBuiltinKeys = new Set(['agent-div-render', 'workspace-tree']);
    for (const rule of enabled) {
        assert.ok(
            allowedBaseBuiltinKeys.has(rule.builtinKey),
            `Rule "${rule.name}" (${rule.builtinKey}) should not be enabled by default`
        );
    }
    assert.ok(enabled.length > 0, 'at least one base capability must be enabled by default');

    const systemPrompt = engine.applySystemSuffix('base', combined.rules, 'agent');
    if (enabled.some(rule => rule.builtinKey === 'agent-div-render')) {
        assert.match(systemPrompt, /\{\{VarDivRender\}\}/);
    }
    if (enabled.some(rule => rule.builtinKey === 'workspace-tree')) {
        assert.match(systemPrompt, /\{\{VCPChatWorkSpace\}\}/);
    }
    assert.doesNotMatch(systemPrompt, /\{\{USER_AUTH_CODE\}\}/);
    assert.doesNotMatch(systemPrompt, /\{\{VCPScreenPilot\}\}/);
    assert.doesNotMatch(systemPrompt, /\{\{VCPLoomController\}\}/);
    assert.doesNotMatch(systemPrompt, /\[\[Flowlock::Start\]\]/);
});