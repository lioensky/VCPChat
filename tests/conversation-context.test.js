'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const service = require('../modules/services/conversationContext');
const { HOSTED_NATIVE_FC_KEY } = require('../modules/chat/hostedNativeFc');

test('target context isolates agent/group, serializes patches, and never mutates global rules', async () => {
    const configs = new Map([
        ['agent:a', { name: 'A' }], ['agent:b', { name: 'B' }], ['group:a', { name: 'Group A' }],
    ]);
    const rules = [{ id: 'r', source: 'official', enabled: false, content: 'rule' }];
    let activeWorkspaceId = 'one';
    let hostedNativeFcEnabled = false;
    let hostedNativeFcScope = 'agent';
    service.initialize({
        load: async owner => structuredClone(configs.get(`${owner.type}:${owner.id}`)),
        update: async (owner, mutate) => {
            await new Promise(resolve => setTimeout(resolve, 2));
            const key = `${owner.type}:${owner.id}`;
            configs.set(key, mutate(structuredClone(configs.get(key))));
            return { success: true };
        },
        workspace: () => ({
            workspaces: [{ id: 'one', enabled: true }, { id: 'two', enabled: true }],
            activeWorkspaceId,
        }),
        rules: async () => ({ rules, hostedNativeFcEnabled, hostedNativeFcScope }),
    });
    await Promise.all([
        service.update({ type: 'agent', id: 'a' }, { kind: 'workspace', value: 'two' }),
        service.update({ type: 'agent', id: 'a' }, { kind: 'rule', key: 'official:r', value: true }),
        service.update({ type: 'group', id: 'a' }, { kind: 'workspace', value: null }),
    ]);
    const a = await service.resolve({ type: 'agent', id: 'a' });
    assert.equal(a.activeWorkspaceId, 'two');
    assert.equal(a.rules[0].enabled, true);
    assert.equal((await service.resolve({ type: 'group', id: 'a' })).activeWorkspaceId, null);
    assert.equal((await service.resolve({ type: 'agent', id: 'b' })).activeWorkspaceId, null);
    assert.equal((await service.resolve(null)).activeWorkspaceId, 'one');
    const agentA = { type: 'agent', id: 'a' };
    const agentB = { type: 'agent', id: 'b' };
    const groupA = { type: 'group', id: 'a' };
    const fc = snapshot => snapshot.rules.find(rule => rule.overrideKey === HOSTED_NATIVE_FC_KEY);
    const patch = { kind: 'rule', key: HOSTED_NATIVE_FC_KEY, value: true };
    assert.equal(fc(a).enabled, false);
    assert.equal(fc(await service.update(agentA, patch)).enabled, true);
    assert.equal(configs.get('agent:a').conversationOverrides.rules[HOSTED_NATIVE_FC_KEY], true);
    assert.equal(fc(await service.resolve(agentB)).enabled, false);
    assert.equal(fc(await service.resolve(groupA)), undefined);
    assert.equal(fc(await service.resolve(null)), undefined);
    await assert.rejects(service.update(groupA, patch), /规则/);
    assert.equal(fc(await service.update(agentA, { ...patch, value: null })).enabled, false);
    hostedNativeFcEnabled = true;
    assert.equal(fc(await service.resolve(agentA)).enabled, true);
    assert.equal(fc(await service.resolve(agentB)).enabled, true);
    assert.equal(fc(await service.update(agentA, { ...patch, value: false })).enabled, false);
    assert.equal(fc(await service.resolve(agentB)).enabled, true);
    assert.equal(fc(await service.resolve(groupA)), undefined);
    hostedNativeFcScope = 'group';
    assert.equal(fc(await service.resolve(agentB)), undefined);
    assert.equal(fc(await service.resolve(groupA)).enabled, true);
    assert.equal(fc(await service.update(groupA, { ...patch, value: false })).enabled, false);
    hostedNativeFcScope = 'global';
    assert.equal(fc(await service.resolve(groupA)).enabled, false);
    assert.equal(fc(await service.resolve(agentB)).enabled, true);
    assert.equal(rules.length, 1);
    activeWorkspaceId = 'two';
    assert.equal(a.rules[0].enabled, true);
    assert.equal(rules[0].enabled, false);
    await service.update({ type: 'agent', id: 'a' }, { kind: 'rule', key: 'official:r', value: null });
    assert.equal((await service.resolve({ type: 'agent', id: 'a' })).rules[0].enabled, false);
    await assert.rejects(service.resolve({ type: 'agent', id: '../bad' }), /归属/);
    await assert.rejects(service.update({ type: 'agent', id: 'a' }, { kind: 'workspace', value: 'missing' }), /工作区/);
    await assert.rejects(service.update({ type: 'agent', id: 'a' }, { kind: 'rule', key: 'missing', value: true }), /规则/);
});