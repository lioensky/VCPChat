import test from 'node:test';
import assert from 'node:assert/strict';
import {
    coerceRawFieldValue,
    resolveAndCollectArgs
} from '../VCPHumanToolBox/renderer_modules/schema-form-builder.js';
import { createPreferencesStore } from '../VCPHumanToolBox/renderer_modules/preferences-store.js';

const lightMemoAbSpec = {
    id: 'memory_ab',
    commandIdentifier: 'memory_ab',
    hasExplicitMaid: true,
    invocation: { injectCommand: true, routeKey: 'command', routeValue: 'memory_ab' },
    parametersSchema: {
        type: 'object',
        properties: {
            maid: { type: 'string' },
            compare_rerank: { type: 'boolean', default: true },
            compare_jev: { type: 'boolean', default: false }
        }
    }
};

for (const rerank of [true, false]) {
    for (const jev of [true, false]) {
        test(`A/B sends explicit booleans: rerank=${rerank}, jev=${jev}`, async () => {
            const args = await resolveAndCollectArgs({
                rawValues: {
                    maid: '',
                    compare_rerank: rerank,
                    compare_jev: jev
                },
                commandSpec: lightMemoAbSpec,
                callerMaid: 'Human'
            });
            assert.deepEqual(args, {
                command: 'memory_ab',
                compare_rerank: rerank,
                compare_jev: jev
            });
        });
    }
}

test('disabled/inactive fields are omitted and array parameters retain array semantics', async () => {
    const args = await resolveAndCollectArgs({
        rawValues: {
            inactive: true,
            choices: '["one"]'
        },
        inactiveFields: new Set(['inactive']),
        commandSpec: {
            hasExplicitMaid: true,
            invocation: { injectCommand: false },
            parametersSchema: {
                type: 'object',
                properties: {
                    maid: { type: 'string' },
                    inactive: { type: 'boolean' },
                    choices: { type: 'array' }
                }
            }
        },
        callerMaid: 'Human'
    });
    assert.deepEqual(args, { choices: ['one'] });
});

test('boolean coercion does not treat string "false" or "0" as true', () => {
    assert.equal(coerceRawFieldValue(true, { type: 'boolean' }, 'compare_jev'), true);
    assert.equal(coerceRawFieldValue(false, { type: 'boolean' }, 'compare_jev'), false);
    assert.equal(coerceRawFieldValue('true', { type: 'boolean' }, 'compare_jev'), true);
    assert.equal(coerceRawFieldValue('false', { type: 'boolean' }, 'compare_jev'), false);
    assert.equal(coerceRawFieldValue('0', { type: 'boolean' }, 'compare_jev'), false);
    assert.equal(coerceRawFieldValue(undefined, { type: 'boolean' }, 'compare_jev'), false);
});

test('isolated preferences store preserves false boolean draft values across command switches', async () => {
    const store = createPreferencesStore({
        htLoadPrefs: async () => ({
            pinnedTools: [],
            callerMaid: '',
            drafts: {
                'LightMemo#memory_ab': { compare_jev: false, compare_rerank: true }
            }
        }),
        htSavePrefs: async () => ({ success: true })
    });
    await store.load();
    const restored = store.getDraft('LightMemo#memory_ab');
    assert.deepEqual(restored, { compare_jev: false, compare_rerank: true });
});
