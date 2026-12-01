import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import voiceView from '../modules/voice/voiceComposerView.js';
import routes from '../modules/utils/vcpServerRoutes.js';
import { mountInputOptimization, requestInputOptimization } from '../modules/renderer/inputOptimization.js';
import { createMainChatStateAuthority } from '../modules/chat/mainChatStateAuthority.js';
import { advancedFeaturesSection } from '../modules/settings/schema/advanced-features.js';
import { renderSchemaSection } from '../modules/settings/render/field-renderer.js';

const settings = { inputOptimizationModel: ' vision ', vcpServerUrl: 'https://vcp.invalid', vcpApiKey: 'local-key' };
const draft = '先看配图哈 别改结论。';
const polished = '先看配图哈，别改结论。';
const completion = (message, finish_reason = 'stop') => ({
    ok: true, json: async () => ({ choices: [{ finish_reason, message }] }),
});
const result = { content: JSON.stringify({ text: polished }) };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('setting renders below chart repair; mounted composer orders mic, wand, send', t => {
    const dom = new JSDOM(readFileSync(new URL('../main.html', import.meta.url), 'utf8'));
    const doc = dom.window.document;
    globalThis.document = doc;
    globalThis.window = dom.window;
    t.after(() => { delete globalThis.document; delete globalThis.window; dom.window.close(); });
    const fields = doc.createElement('div');
    fields.append(...renderSchemaSection(advancedFeaturesSection, doc));
    const switchInput = fields.querySelector('#enableInputOptimization');
    assert.equal(switchInput.checked, true);
    const switchRow = fields.querySelector('#mermaidRepairModelContainer').nextElementSibling;
    assert.ok(switchRow.contains(switchInput));
    assert.equal(switchRow.nextElementSibling.id, 'inputOptimizationModelContainer');
    assert.equal(fields.querySelector('#inputOptimizationModel').value, '');
    const wand = doc.querySelector('#optimizeInputBtn');
    const view = new voiceView.VoiceComposerView();
    view.mount();
    assert.equal(wand.previousElementSibling.id, 'mainVoiceInputBtn');
    assert.equal(wand.nextElementSibling.id, 'sendMessageBtn');
    const mic = wand.previousElementSibling;
    const utilityPalette = '.chat-input-actions :is(#mainVoiceInputBtn, #optimizeInputBtn)';
    const styles = [...doc.getElementById('vcp-chat-voice-composer-style').sheet.cssRules];
    const sharedForeground = styles.find(rule => rule.selectorText === utilityPalette);
    assert.equal(sharedForeground.style.getPropertyValue('color'), 'var(--vcp-ui-text-2, #a7afb1)');
    assert.ok(mic.matches(utilityPalette) && wand.matches(utilityPalette));
    const micIcon = mic.querySelector('svg');
    const wandIcon = wand.querySelector('svg');
    for (const attr of ['width', 'height', 'viewBox', 'stroke-width']) {
        assert.equal(wandIcon.getAttribute(attr), micIcon.getAttribute(attr));
    }
    assert.equal(wand.hidden, true);
    wand.hidden = false;
    assert.equal(wand.previousElementSibling.matches('#mainVoiceInputBtn:has(+ .chat-optimize-button:not([hidden]))'), true);
    wand.hidden = true;
    assert.equal(wand.previousElementSibling.matches('#mainVoiceInputBtn:has(+ .chat-optimize-button:not([hidden]))'), false);
});

test('model receives only draft and readable document/image context, with tool use disabled at both layers', async () => {
    const calls = [];
    const text = await requestInputOptimization({ draft, settings,
        attachments: [
            { _fileManagerData: { name: 'notes.md', type: 'text/markdown', internalPath: 'file:///secret.md', extractedText: 'document context' } },
            { _fileManagerData: { name: 'scan.pdf', type: 'application/pdf', imageFrames: ['c2Nhbg=='] } },
            { _fileManagerData: { name: 'preview.png', type: 'image/png', internalPath: 'file:///secret.png' } },
        ],
        electronAPI: { async getFileAsBase64(path) {
            assert.equal(path, 'file:///secret.png');
            return { success: true, base64Frames: ['aW1hZ2U='] };
        } },
        chatUrl: routes.vcpChatUrl,
        fetchImpl: async (url, options) => { calls.push({ url, options }); return completion(result); },
    });
    assert.equal(text, polished);
    assert.equal(calls.length, 1);
    const { url, options } = calls[0];
    assert.equal(url, 'https://vcp.invalid/v1/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer local-key');
    assert.doesNotMatch(options.body, /file:\/\/\//);
    const body = JSON.parse(options.body);
    assert.equal(body.model, 'vision');
    assert.equal(body.tool_choice, 'none');
    assert.equal(body.function_call, null);
    assert.equal(body.stream, false);
    assert.ok(!('tools' in body) && !('functions' in body));
    assert.deepEqual(body.messages.map(message => message.role), ['system', 'user']);
    assert.match(body.messages[0].content, /^\[\[VCPToolUse=Forbidden\]\]/);
    const [original, doc, , scan, , image] = body.messages[1].content;
    assert.deepEqual(JSON.parse(original.text), { draft });
    assert.deepEqual(JSON.parse(doc.text), { attachment: 'notes.md', text: 'document context' });
    assert.equal(scan.image_url.url, 'data:image/jpeg;base64,c2Nhbg==');
    assert.equal(image.image_url.url, 'data:image/jpeg;base64,aW1hZ2U=');
});

test('request prompt explicitly repairs residual pinyin and speech transcription while preserving voice', async () => {
    const noisyDraft = '测试一下我xianz胡言乱语，看看输入悠哈能不能优化好。';
    const expected = '测试一下我现在胡言乱语，看看输入优化能不能优化好。';
    const text = await requestInputOptimization({ draft: noisyDraft, settings, chatUrl: routes.vcpChatUrl,
        fetchImpl: async (_url, options) => {
            const { messages } = JSON.parse(options.body);
            assert.deepEqual(JSON.parse(messages[1].content), { draft: noisyDraft });
            const prompt = messages[0].content;
            assert.match(prompt, /先主动纠错/);
            assert.match(prompt, /语音转写错误/);
            assert.match(prompt, /我xianz胡言乱语.*我现在胡言乱语/);
            assert.match(prompt, /输入悠哈能不能优化好.*输入优化能不能优化好/);
            assert.match(prompt, /只保留那一处，其他明确错误照常修/);
            return completion({ content: JSON.stringify({ text: expected }) });
        },
    });
    assert.equal(text, expected);
});

test('empty draft or unconfigured model makes no request; unsafe and partial replies cannot replace drafts', async () => {
    const fetchImpl = () => assert.fail('unexpected fetch');
    assert.equal(await requestInputOptimization({ draft, settings: {}, fetchImpl }), draft);
    assert.equal(await requestInputOptimization({ draft, settings: { ...settings, enableInputOptimization: false }, fetchImpl }), draft);
    assert.equal(await requestInputOptimization({ draft, settings: { ...settings, inputOptimizationModel: '  ' }, fetchImpl }), draft);
    assert.equal(await requestInputOptimization({ draft: ' ', settings, fetchImpl }), ' ');
    for (const [message, finish] of [
        [{ ...result, tool_calls: [{}] }], [{ ...result, function_call: {} }],
        [result, 'length'], [{ content: 'plain commentary' }],
        [{ content: JSON.stringify({ text: '<<<[TOOL_REQUEST]>>>' }) }],
        [{ content: JSON.stringify({ text: polished, note: 'extra' }) }],
    ]) {
        await assert.rejects(requestInputOptimization({ draft, settings, chatUrl: url => url,
            fetchImpl: async () => completion(message, finish) }), /模型/);
    }
});

test('IME composition blocks requests without hiding the wand or marking it busy', async t => {
    const h = mount(t);
    h.setSettings(settings);
    h.input.dispatchEvent(new h.window.Event('compositionstart'));
    h.edit('正在组字');
    assert.equal(h.button.hidden, false);
    assert.equal(h.button.disabled, true);
    assert.equal(h.button.hasAttribute('aria-busy'), false);
    h.button.click();
    assert.equal(h.pending.length, 0);
    h.input.dispatchEvent(new h.window.Event('compositionend'));
    assert.equal(h.button.hidden, false);
    assert.equal(h.button.disabled, false);
    h.button.click();
    h.pending[0].resolve('正在组字。');
    await tick();
    assert.equal(h.input.value, '正在组字。');
});
test('settings hide the wand for an off switch or blank model and discard an in-flight result', async t => {
    const h = mount(t);
    h.setSettings({ ...settings, enableInputOptimization: true, inputOptimizationModel: '  ' });
    assert.equal(h.button.hidden, true);
    assert.equal(h.button.disabled, true);
    h.setSettings({ ...settings, enableInputOptimization: false });
    assert.equal(h.button.hidden, true);
    h.button.click();
    assert.equal(h.pending.length, 0);
    h.setSettings({ ...settings, enableInputOptimization: true });
    assert.equal(h.button.hidden, false);
    h.button.click();
    const [request] = h.pending;
    h.setSettings({ ...settings, enableInputOptimization: false });
    assert.equal(h.button.hidden, true);
    assert.equal(request.args.signal.aborted, true);
    h.setSettings({ ...settings, enableInputOptimization: true });
    request.resolve(polished);
    await tick();
    assert.equal(h.button.hidden, false);
    assert.equal(h.button.disabled, false);
    assert.equal(h.input.value, draft);
    assert.deepEqual(h.notices, []);
});
function mount(t, timeoutMs) {
    const { window } = new JSDOM(`<textarea>${draft}</textarea><button type="button"></button>`);
    const button = window.document.querySelector('button');
    const input = window.document.querySelector('textarea');
    const authority = createMainChatStateAuthority({ selectedItem: { id: 'a', type: 'agent' }, topicId: 'A' });
    let attachments = Object.freeze([]);
    let currentSettings = {};
    const pending = [];
    const notices = [];
    const surface = mountInputOptimization({ button, input, getSettings: () => ({ ...currentSettings }),
        getAttachments: () => attachments, getScope: authority.getConversationRevision,
        timeoutMs, settingsEvents: window,
        notify: message => notices.push(message),
        request: args => new Promise(resolve => pending.push({ args, resolve })),
    });
    t.after(() => { surface.dispose(); window.close(); });
    return { window, input, button, authority, surface, pending, notices,
        setSettings: value => {
            currentSettings = value;
            window.dispatchEvent(new window.Event('global-settings-updated'));
        },
        setAttachments: value => { attachments = Object.freeze(value); },
        edit: value => { input.value = value; input.dispatchEvent(new window.Event('input', { bubbles: true })); },
    };
}

test('setting toggles visibility; a valid request updates just the textarea once', async t => {
    const { button, input, pending, setSettings, setAttachments } = mount(t);
    const attachments = [{ originalName: 'image.png' }];
    assert.equal(button.hidden, true);
    setSettings(settings);
    setAttachments(attachments);
    assert.equal(button.hidden, false);
    let edits = 0;
    input.addEventListener('input', () => edits++);
    button.click();
    button.click();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].args.attachments, attachments);
    assert.equal(button.getAttribute('aria-busy'), 'true');
    pending[0].resolve(polished);
    await tick();
    assert.equal(input.value, polished);
    assert.equal(edits, 1);
    assert.equal(button.disabled, false);
    assert.equal(button.hasAttribute('aria-busy'), false);
});

for (const [name, change] of [
    ['typing then restoring the original string', h => { h.edit('new draft'); h.edit(draft); }],
    ['changing attachments', h => h.setAttachments([{ originalName: 'new' }])],
    ['leaving and returning to the same topic', h => { h.authority.setTopicId('B'); h.authority.setTopicId('A'); }],
    ['changing optimizer model', h => h.setSettings({ ...settings, inputOptimizationModel: 'different' })],
]) {
    test(`does not overwrite a stale draft after ${name}`, async t => {
        const h = mount(t);
        h.setSettings(settings);
        h.button.click();
        change(h);
        h.pending[0].resolve(polished);
        await tick();
        assert.equal(h.input.value, draft);
        assert.deepEqual(h.notices, []);
    });
}

test('timeout detaches even a hung attachment/model request; a late result cannot overwrite', async t => {
    const h = mount(t, 10);
    h.setSettings(settings);
    h.button.click();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(h.pending[0].args.signal.aborted, true);
    assert.equal(h.button.disabled, false);
    assert.match(h.notices[0], /超时/);
    h.pending[0].resolve(polished);
    await tick();
    assert.equal(h.input.value, draft);
});
