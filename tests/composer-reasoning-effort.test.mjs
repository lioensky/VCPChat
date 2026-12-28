import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

import {
    createReasoningLevelCatalog,
    reasoningEffortAfterModelChange,
    reasoningEffortParam,
    stripChannelPrefix,
} from '../modules/chat/reasoningEffort.js';
import { buildModelConfig } from '../modules/chat/chatContextPipeline.js';

const require = createRequire(import.meta.url);
const { LifecycleScope } = require('../modules/ui-system/lifecycle-scope.js');

const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];

function setup({ cached = [], refreshed = null, config = { model: 'vmp/gpt-a' } } = {}) {
    const dom = new JSDOM(`<!doctype html><html><head></head><body>
        <div class="chat-input-actions"><div class="vcp-model-select"><button>model</button></div><button id="sendMessageBtn"></button></div>
    </body></html>`, { url: 'https://vcp.local/' });
    const { window } = dom;
    globalThis.window = window;
    globalThis.document = window.document;
    globalThis.MutationObserver = window.MutationObserver;

    let agent = { type: 'agent', id: 'agent_1', config: { ...config } };
    const selectedItemRef = { get: () => agent, set: next => { agent = next; } };
    const saves = [];
    let onModels = null;
    let refreshCalls = 0;
    const electronAPI = {
        getCachedModels: async () => cached,
        refreshModels: async () => { refreshCalls += 1; return refreshed; },
        onModelsUpdated: callback => { onModels = callback; return () => { onModels = null; }; },
        saveAgentConfig: async (id, patch) => {
            saves.push({ id, patch });
            return { success: true };
        },
    };
    return {
        window,
        electronAPI,
        selectedItemRef,
        saves,
        modelSelect: window.document.querySelector('.vcp-model-select'),
        agent: () => agent,
        emitModels: models => onModels?.(models),
        refreshCalls: () => refreshCalls,
    };
}

async function mount(env) {
    const { mountComposerReasoningEffort } = await import('../modules/renderer/composerReasoningEffort.js');
    const picker = mountComposerReasoningEffort({
        electronAPI: env.electronAPI,
        selectedItemRef: env.selectedItemRef,
        modelSelect: env.modelSelect,
        LifecycleScope,
        notify: () => {},
    });
    await picker.ready;
    await tick();
    return picker;
}

async function openMenuLabels(env) {
    const trigger = env.window.document.querySelector('.vcp-reasoning-effort-trigger');
    trigger.click();
    await tick();
    await tick();
    const list = env.window.document.querySelector('.vcp-uiux-menu-list');
    const items = [...list.querySelectorAll('.vcp-uiux-menu-item-label')].map(node => node.textContent);
    const notes = [...list.querySelectorAll('.vcp-uiux-menu-label')].map(node => node.textContent);
    trigger.click();
    await tick();
    return { items, notes };
}

test('stripChannelPrefix 去掉渠道前缀，保留 vmp/ 这类带斜杠的 id', () => {
    assert.equal(stripChannelPrefix('cn:deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
    assert.equal(stripChannelPrefix('vmp/gpt-a'), 'vmp/gpt-a');
    assert.equal(stripChannelPrefix(' gpt-a '), 'gpt-a');

    const catalog = createReasoningLevelCatalog();
    catalog.learn({ data: [{ id: 'deepseek-v4.1-flash', reasoning_levels: ['none', 'high', 'bogus'] }] });
    assert.deepEqual(catalog.levelsFor('cn:deepseek-v4.1-flash').map(level => level.id), ['none', 'high']);
    assert.deepEqual(catalog.levelsFor('unknown-model'), []);
});

test('默认不发送；选择只对选择时的模型发送，换了模型或档位无效时不发送', () => {
    assert.deepEqual(reasoningEffortParam({ model: 'vmp/gpt-a' }), {});
    const chosen = { model: 'vmp/gpt-a', reasoningEffort: { model: 'vmp/gpt-a', level: 'high' } };
    assert.deepEqual(reasoningEffortParam(chosen), { reasoning_effort: 'high' });
    assert.deepEqual(reasoningEffortParam({ ...chosen, model: 'other-model' }), {});
    assert.deepEqual(reasoningEffortParam({ ...chosen, reasoningEffort: { model: 'vmp/gpt-a', level: 'turbo' } }), {});

    assert.equal('reasoning_effort' in buildModelConfig({ model: 'vmp/gpt-a' }), false);
    assert.equal(buildModelConfig(chosen).reasoning_effort, 'high');
    assert.equal('reasoning_effort' in buildModelConfig(chosen, { model: 'other-model' }), false);
});

test('换模型：新模型支持当前档位就带过去，不支持就回到默认', () => {
    const config = { model: 'vmp/gpt-a', reasoningEffort: { model: 'vmp/gpt-a', level: 'xhigh' } };
    assert.deepEqual(reasoningEffortAfterModelChange(config, 'vmp/gpt-b', [{ id: 'xhigh' }]),
        { reasoningEffort: { model: 'vmp/gpt-b', level: 'xhigh' } });
    assert.deepEqual(reasoningEffortAfterModelChange(config, 'gpt-c', [{ id: 'low' }]), { reasoningEffort: null });
    assert.equal(reasoningEffortAfterModelChange({ model: 'vmp/gpt-a' }, 'vmp/gpt-b', [{ id: 'xhigh' }]), null);
});

test('菜单选项跟随模型的档位；列表没给档位的模型只有“默认”和说明', async () => {
    const env = setup({ cached: [{ id: 'vmp/gpt-a', reasoning_levels: LEVELS }, { id: 'plain-model' }] });
    const picker = await mount(env);
    const label = env.window.document.querySelector('.vcp-reasoning-effort-label');
    assert.equal(label.textContent, '推理 默认');
    assert.deepEqual((await openMenuLabels(env)).items, ['默认', 'low', 'medium', 'high', 'xhigh', 'max']);

    env.selectedItemRef.set({ ...env.agent(), config: { model: 'plain-model' } });
    picker.refresh();
    const plain = await openMenuLabels(env);
    assert.deepEqual(plain.items, ['默认']);
    assert.equal(plain.notes.length, 1);
    picker.dispose();
});

test('启动时缓存为空：主动刷新一次；之后 models-updated 带来档位，菜单随之可选', async () => {
    const env = setup({ cached: [], refreshed: { success: false, models: [] } });
    const picker = await mount(env);
    assert.equal(env.refreshCalls(), 1);
    assert.deepEqual((await openMenuLabels(env)).items, ['默认']);

    env.emitModels([{ id: 'vmp/gpt-a', reasoning_levels: LEVELS }]);
    await tick();
    assert.deepEqual((await openMenuLabels(env)).items, ['默认', 'low', 'medium', 'high', 'xhigh', 'max']);
    picker.dispose();
});

test('选择档位后写入 Agent 配置并绑定当前模型；选“默认”清除', async () => {
    const env = setup({ cached: [{ id: 'vmp/gpt-a', reasoning_levels: LEVELS }] });
    const picker = await mount(env);
    await picker.choose('high');
    assert.deepEqual(env.saves.at(-1), { id: 'agent_1', patch: { reasoningEffort: { model: 'vmp/gpt-a', level: 'high' } } });
    assert.deepEqual(env.agent().config.reasoningEffort, { model: 'vmp/gpt-a', level: 'high' });
    assert.equal(env.window.document.querySelector('.vcp-reasoning-effort-label').textContent, '推理 high');

    // 模型不支持的档位不保存
    const before = env.saves.length;
    await picker.choose('none');
    assert.equal(env.saves.length, before);

    // 换模型时由模型选择器一并保存
    assert.deepEqual(picker.patchForModel('agent_1', 'plain-model'), { reasoningEffort: null });
    assert.deepEqual(picker.patchForModel('other_agent', 'plain-model'), {});

    await picker.choose('default');
    assert.deepEqual(env.saves.at(-1).patch, { reasoningEffort: null });
    assert.equal(env.window.document.querySelector('.vcp-reasoning-effort-label').textContent, '推理 默认');
    picker.dispose();
});

test('菜单左缘与按钮对齐（不按末端对齐）', async () => {
    const env = setup({ cached: [{ id: 'vmp/gpt-a', reasoning_levels: LEVELS }] });
    const picker = await mount(env);
    const trigger = env.window.document.querySelector('.vcp-reasoning-effort-trigger');
    trigger.click();
    await tick();
    await tick();
    const list = env.window.document.querySelector('.vcp-uiux-menu-list');
    assert.equal(list.classList.contains('vcp-uiux-menu-align-end'), false);
    assert.equal(list.classList.contains('vcp-uiux-menu-compact'), true);
    picker.dispose();
});
