'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { HOSTED_NATIVE_FC_KEY, HOSTED_NATIVE_FC_RULE } = require('../modules/chat/hostedNativeFc');

function initialize(dir) {
    const filename = require.resolve('../modules/ipc/tavernHandlers');
    const localRequire = createRequire(filename);
    const handlers = new Map();
    const module = { exports: {} };
    const load = name => name === 'electron' ? { ipcMain: { handle: (key, fn) => handlers.set(key, fn) } } : localRequire(name);
    vm.runInThisContext(`(function(require, module) {${fs.readFileSync(filename, 'utf8')}\n})`, { filename })(load, module);
    module.exports.initialize({ APP_DATA_ROOT_IN_PROJECT: dir });
    return { ...module.exports, invoke: (key, ...args) => handlers.get(`tavern:${key}`)(null, ...args) };
}

test('global hosted FC is a JS-backed preference, not a persisted rule', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-fc-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const officialPath = path.join(dir, 'VCPChatTarven.official.json');
    const userPath = path.join(dir, 'VCPChatTarven.json');
    fs.writeFileSync(officialPath, JSON.stringify({ version: 3, rules: [] }, null, 2));
    const a = initialize(dir);
    const fc = store => store.rules.find(rule => rule.id === HOSTED_NATIVE_FC_RULE.id);
    const initial = (await a.invoke('get-rules')).store;
    assert.equal(fc(initial).enabled, false);
    assert.equal(initial.rules[0].id, HOSTED_NATIVE_FC_RULE.id);
    const defaultDescription = fc(initial).functionDescription;
    assert.match(defaultDescription, /Parallel independent calls/);
    await a.invoke('save-hosted-native-fc', { enabled: false, scope: 'group', description: 'Custom native FC instructions.' });
    const official = fs.readFileSync(officialPath, 'utf8');
    assert.equal(fc((await a.invoke('set-rule-enabled', HOSTED_NATIVE_FC_RULE.id, true)).store).enabled, true);
    assert.equal(fs.readFileSync(officialPath, 'utf8'), official);
    assert.equal((await a.readStore()).hostedNativeFcEnabled, true);
    assert.equal(fc(await a.readStore()), undefined);
    assert.equal(fc((await a.invoke('save-rules', initial)).store).enabled, true);
    assert.equal(fc(JSON.parse(fs.readFileSync(officialPath, 'utf8'))), undefined);
    assert.equal(fc(JSON.parse(fs.readFileSync(userPath, 'utf8'))), undefined);
    const b = initialize(dir);
    const persisted = fc((await b.invoke('get-rules')).store);
    assert.equal(persisted.enabled, true);
    assert.equal(persisted.scope, 'group');
    assert.equal(persisted.functionDescription, 'Custom native FC instructions.');
    const reset = await b.invoke('save-hosted-native-fc', { enabled: true, scope: 'global', description: ' ' });
    assert.equal(fc(reset.store).functionDescription, defaultDescription);
    assert.equal(fc(reset.store).scope, 'global');
    assert.equal(fc((await b.invoke('toggle-rule-enabled', HOSTED_NATIVE_FC_KEY)).store).enabled, false);
});

test('readonly official store is never written by save, toggle, set-enabled, edit or soft-hide', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-tavern-ro-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const officialPath = path.join(dir, 'VCPChatTarven.official.json');
    const userPath = path.join(dir, 'VCPChatTarven.json');
    const backupPath = path.join(dir, 'VCPChatTarven.json.backup');
    const officialFixture = {
        version: 3,
        rules: [
            {
                id: 'builtin_alpha',
                builtinKey: 'alpha',
                name: '官方甲',
                type: 'system_suffix',
                enabled: false,
                content: 'alpha default',
                scope: 'global',
                wrap: true,
                order: 0
            },
            {
                id: 'builtin_beta',
                builtinKey: 'beta',
                name: '官方乙',
                type: 'system_suffix',
                enabled: true,
                content: 'beta default',
                scope: 'global',
                wrap: true,
                order: 1
            }
        ]
    };
    const officialRaw = JSON.stringify(officialFixture, null, 2);
    fs.writeFileSync(officialPath, officialRaw, 'utf8');
    const statBefore = fs.statSync(officialPath);

    const h = initialize(dir);
    let current = (await h.invoke('get-rules')).store;
    // 拖拽重排并编辑官方规则
    const nonFc = current.rules.filter(r => r.id !== HOSTED_NATIVE_FC_RULE.id).reverse();
    nonFc.find(r => r.builtinKey === 'alpha').content = 'alpha custom';
    nonFc.find(r => r.builtinKey === 'alpha')._patchOfficial = true;
    const saved = await h.invoke('save-rules', { ...current, rules: nonFc });
    assert.equal(saved.success, true);

    // toggle & set-rule-enabled
    const toggled = await h.invoke('toggle-rule-enabled', 'official:builtin_alpha');
    assert.equal(toggled.success, true);
    const setRes = await h.invoke('set-rule-enabled', 'builtin_beta', false);
    assert.equal(setRes.success, true);

    // 软隐藏官方乙
    const afterHide = await h.invoke('save-rules', {
        ...setRes.store,
        rules: setRes.store.rules.filter(r => r.id !== 'builtin_beta')
    });
    assert.equal(afterHide.success, true);
    assert.equal(afterHide.store.hiddenOfficialRules.some(item => item.key === 'beta'), true);

    // 验证官方文件字节与状态纹丝不动，且滚动备份已生成
    assert.equal(fs.readFileSync(officialPath, 'utf8'), officialRaw);
    assert.equal(fs.statSync(officialPath).mtimeMs, statBefore.mtimeMs);
    assert.equal(fs.existsSync(backupPath), true);
    const persistedUser = JSON.parse(fs.readFileSync(userPath, 'utf8'));
    assert.equal(persistedUser.officialOverrides.alpha.patch.content, 'alpha custom');
    assert.equal(persistedUser.officialOverrides.alpha.enabled, true);
    assert.equal(persistedUser.officialOverrides.beta.hidden, true);
});

test('first startup harvests legacy official state and creates migration backup', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-tavern-mig-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const officialPath = path.join(dir, 'VCPChatTarven.official.json');
    const userPath = path.join(dir, 'VCPChatTarven.json');
    const migBackupPath = path.join(dir, 'VCPChatTarven.migration-backup.json');

    const dirtyOfficial = {
        version: 3,
        rules: [
            {
                id: 'builtin_loom',
                builtinKey: 'loom',
                name: 'Loom权限',
                type: 'system_suffix',
                enabled: true,
                content: 'loom body',
                scope: 'global',
                wrap: true,
                order: 40
            }
        ]
    };
    const legacyUser = {
        version: 3,
        rules: [
            {
                id: 'u_first',
                name: '用户首条',
                type: 'system_suffix',
                enabled: true,
                content: 'user body',
                scope: 'global',
                wrap: true,
                order: 2
            }
        ]
    };
    fs.writeFileSync(officialPath, JSON.stringify(dirtyOfficial, null, 2));
    fs.writeFileSync(userPath, JSON.stringify(legacyUser, null, 2));

    const h = initialize(dir);
    assert.equal(fs.existsSync(migBackupPath), true);
    const migSnap = JSON.parse(fs.readFileSync(migBackupPath, 'utf8'));
    assert.equal(migSnap.officialStore.rules[0].order, 40);
    assert.equal(migSnap.userStore.rules[0].id, 'u_first');

    const migratedUser = JSON.parse(fs.readFileSync(userPath, 'utf8'));
    assert.equal(migratedUser.officialOverrides.loom.order, 40);
    assert.equal(migratedUser.officialOverrides.loom.enabled, true);

    // 模拟将磁盘官方文件还原为出厂默认（order: 0, enabled: false）
    const cleanOfficial = {
        version: 3,
        rules: [{ ...dirtyOfficial.rules[0], order: 0, enabled: false }]
    };
    fs.writeFileSync(officialPath, JSON.stringify(cleanOfficial, null, 2));

    const afterClean = (await h.invoke('get-rules')).store;
    const loom = afterClean.rules.find(r => r.builtinKey === 'loom');
    assert.equal(loom.order, 40);
    assert.equal(loom.enabled, true);
    const nonFcIds = afterClean.rules.filter(r => r.id !== HOSTED_NATIVE_FC_RULE.id).map(r => r.id);
    assert.deepEqual(nonFcIds, ['u_first', 'builtin_loom']);
});

test('missing official file stays absent and corrupt user JSON falls back to backup then quarantines on write', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vchat-tavern-corrupt-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const officialPath = path.join(dir, 'VCPChatTarven.official.json');
    const userPath = path.join(dir, 'VCPChatTarven.json');

    const h = initialize(dir);
    // 官方文件缺失时不自动创建
    assert.equal(fs.existsSync(officialPath), false);

    // 写入两次合法用户数据以产生 .backup
    const r1 = await h.invoke('save-rules', {
        version: 3,
        rules: [{ id: 'u1', name: '安全规则1', type: 'system_suffix', enabled: true, content: 'ok1', scope: 'global', wrap: true }]
    });
    assert.equal(r1.success, true);
    const r2 = await h.invoke('save-rules', {
        version: 3,
        rules: [
            { id: 'u1', name: '安全规则1', type: 'system_suffix', enabled: true, content: 'ok1', scope: 'global', wrap: true },
            { id: 'u2', name: '安全规则2', type: 'system_suffix', enabled: true, content: 'ok2', scope: 'global', wrap: true }
        ]
    });
    assert.equal(r2.success, true);

    // 写入损坏 JSON 破坏正本
    fs.writeFileSync(userPath, '{bad', 'utf8');
    const recovered = (await h.invoke('get-rules')).store;
    assert.equal(recovered.rules.some(r => r.id === 'u1'), true);

    // 后续写入前必须把损坏正本隔离存证为 VCPChatTarven.corrupt.*.json
    const r3 = await h.invoke('save-rules', {
        version: 3,
        rules: [{ id: 'u3', name: '恢复后新规则', type: 'system_suffix', enabled: true, content: 'ok3', scope: 'global', wrap: true }]
    });
    assert.equal(r3.success, true);
    const corruptFiles = fs.readdirSync(dir).filter(f => /^VCPChatTarven\.corrupt\..*\.json$/.test(f));
    assert.equal(corruptFiles.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, corruptFiles[0]), 'utf8'), '{bad');
    assert.equal(JSON.parse(fs.readFileSync(userPath, 'utf8')).rules[0].id, 'u3');
    assert.equal(fs.existsSync(officialPath), false);
});
