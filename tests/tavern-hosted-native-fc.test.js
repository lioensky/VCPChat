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
