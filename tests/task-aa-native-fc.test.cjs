const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../Agenttaskmodules/task.js'), 'utf8');
const configUrl = 'http://test.invalid/admin_api/agent-assistant/config';

async function loadTask(initialConfig) {
    let config = initialConfig;
    const elements = new Map();
    function element(id) {
        if (!elements.has(id)) elements.set(id, {
            innerHTML: '',
            addEventListener() {},
            classList: { add() {}, remove() {} }
        });
        return elements.get(id);
    }
    const posted = [];
    const context = vm.createContext({
        document: {
            getElementById: element,
            querySelectorAll: () => [],
            addEventListener() {},
            createElement: () => ({ addEventListener() {}, querySelector: () => ({ style: {} }) })
        },
        console,
        setTimeout() {},
        async fetch(url, options) {
            assert.equal(url, configUrl);
            if (options.method === 'POST') {
                config = { ...config, ...JSON.parse(options.body) };
                posted.push(JSON.parse(options.body));
                return { ok: true, json: async () => ({ success: true }) };
            }
            return { ok: true, json: async () => config };
        }
    });
    context.window = context;
    element('agent-list-container').appendChild = () => {};

    const evaluate = code => vm.runInContext(code, context);
    evaluate(source);
    evaluate(`serverBaseUrl = 'http://test.invalid/'; apiAuthHeader = 'Basic stub'`);
    const reload = () => evaluate('fetchAAConfig()');
    await reload();
    const settings = element('aa-global-settings');
    const markup = key => settings.innerHTML.match(new RegExp(`<(?:input|textarea)\\b[^>]*\\bdata-key="${key}"[^>]*>`))[0];
    return {
        settings, markup, posted, reload,
        save: () => evaluate('saveAAConfig()'),
        change(key, input) {
            context.changedInput = input;
            const handler = markup(key).match(/onchange="([^"]+)"/)[1];
            evaluate(`(function () { ${handler}; }).call(changedInput)`);
        }
    };
}

const enabled = 'nativeFcEnabled';
const description = 'nativeFcDescription';

test('old and malformed configs render FC off without inferring truth from a string', async () => {
    for (const config of [{}, { [enabled]: 'true', [description]: 7 }]) {
        const task = await loadTask(config);
        assert.match(task.markup(enabled), /type="checkbox"/);
        assert.doesNotMatch(task.markup(enabled), /\schecked\s/);
        assert.match(task.settings.innerHTML, /留空使用 VCP 默认函数说明[^>]*><\/textarea>/);
        assert.equal(task.posted.length, 0);
        await task.save();
        assert.equal(task.posted[0][enabled], false);
        assert.equal(task.posted[0][description], '');
    }
});

test('checking FC and editing its description POSTs top-level fields without changing prompts or agents', async () => {
    const agents = [{ baseName: 'nova', systemPrompt: 'agent prompt' }];
    const task = await loadTask({ agents, globalSystemPrompt: 'shared prompt', extensionSetting: { keep: true } });
    const custom = '第一行 <函数>\n第二行 & 参数';
    task.change(enabled, { checked: true, value: 'on' });
    task.change(description, { value: custom });
    await task.save();
    assert.deepEqual(task.posted.map(body => [body[enabled], body[description]]), [[true, custom]]);
    assert.deepEqual(task.posted[0].agents, agents);
    assert.equal(task.posted[0].globalSystemPrompt, 'shared prompt');
    assert.deepEqual(task.posted[0].extensionSetting, { keep: true });
    await task.reload();
    assert.match(task.markup(enabled), /\schecked\s/);
    assert.ok(task.settings.innerHTML.includes('第一行 &lt;函数&gt;\n第二行 &amp; 参数'));
});

test('unchecking FC keeps the saved description, and explicitly clearing it restores the backend default', async () => {
    const task = await loadTask({ [enabled]: true, [description]: 'custom' });
    assert.match(task.markup(enabled), /\schecked\s/);
    task.change(enabled, { checked: false, value: 'on' });
    await task.save();
    await task.reload();
    assert.doesNotMatch(task.markup(enabled), /\schecked\s/);
    task.change(description, { value: '' });
    await task.save();
    assert.deepEqual(task.posted.map(body => [body[enabled], body[description]]), [[false, 'custom'], [false, '']]);
});
