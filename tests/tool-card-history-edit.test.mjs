import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { Marked } from 'marked';
import { createContentProcessor } from '../modules/renderer/contentProcessor.js';
import { createRenderTemplateCompiler } from '../modules/renderer/renderTemplateCompiler.js';
import { renderHostedAssistantSegments } from '../modules/renderer/hostedToolCallRendering.js';
import { createMessageContextMenu } from '../modules/renderer/messageContextMenu.js';
import { identifyToolCard, removeToolCard } from '../modules/renderer/toolCardHistoryEdit.js';

const open = '<<<[TOOL_REQUEST]>>>';
const close = '<<<[END_TOOL_REQUEST]>>>';
const body = '\ntool_name:「始」Lookup「末」,\nquery:「始ESCAPE」literal ' + close + ' and "quotes"「末ESCAPE」\n';
const request = open + body + close;
const diary = open + '\ntool_name:「始」DailyNote「末」,\ncommand:「始」create「末」,\nContent:「始」diary "quotes"「末」\n' + close;
const legacy = '<<<DailyNoteStart>>>\nMaid: Kerr\nContent: legacy note\n<<<DailyNoteEnd>>>';
const result = name => `[[VCP调用结果信息汇总:\n- 工具名称: ${name}\n- 执行状态: ✅ SUCCESS\n- 返回内容: contents\nVCP调用结果结束]]`;
const receipt = `<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b]>>>\n${result('first')}\n\n${result('second')}\n<<<[VCP_TOOL_BATCH_END:b]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
const call = (id, name = 'Lookup') => ({ id, function: { name: 'vcptools', arguments: JSON.stringify({ tool_name: name, Content: 'note' }) } });
const model = segments => ({ id: 'm1', role: 'assistant', content: segments.map(s => s.content ?? '').join(''), assistantSegments: segments });

function fixture(t, message, lazy = false) {
    const dom = new JSDOM('<div id="chat"><div class="message-item"><div class="md-content"></div></div></div>');
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const chat = document.querySelector('#chat');
    const item = chat.firstElementChild;
    const root = item.firstElementChild;
    const marked = new Marked();
    dom.window.marked = marked;
    const compiler = createRenderTemplateCompiler({ mainRendererReferences: { markedInstance: marked, realm: dom.window, document }, contentProcessor: createContentProcessor(), ...(lazy ? { registerLazyTool: () => 'lazy' } : {}) });
    root.innerHTML = renderHostedAssistantSegments(message.assistantSegments, text => compiler.renderMarkdownToHtmlUncached(text, { settings: {} }), document);
    item._vcpMessageModel = message;
    return { document, chat, item, root, hash: compiler.hashStringFNV1a };
}

for (const lazy of [false, true]) test(`text requests, DailyNote and result cards use source-matched locators (lazy=${lazy})`, t => {
    const original = model([{ content: `before\n\n${request}\n\n${diary}\n\n${legacy}\n\n` }, { tool_calls: [call('a'), call('note', 'DailyNote')] }, { content: receipt, receipt: true }, { content: 'after' }]);
    const { item, root, hash } = fixture(t, original, lazy);
    const cases = [
        ['.vcp-tool-use-bubble:not([data-vcp-tool-call-id]) .vcp-tool-summary', request],
        ['[data-vcp-tool-request-hash].maid-diary-bubble .diary-title', diary],
        ['[data-vcp-legacy-note-hash] .diary-title', legacy],
        ['.vcp-tool-result-bubble .vcp-tool-result-name', result('first')],
    ];
    for (const [selector, raw] of cases) {
        const target = identifyToolCard(root.querySelector(selector), item);
        assert.ok(target, selector);
        const edited = removeToolCard(original, target, hash);
        assert.ok(edited, selector);
        assert.equal(edited.content, original.content.replace(raw, ''));
        assert.equal(edited.assistantSegments.map(s => s.content ?? '').join(''), edited.content);
        assert.deepEqual(edited.assistantSegments[1], original.assistantSegments[1]);
    }
    const note = identifyToolCard(root.querySelector('[data-vcp-tool-call-id="note"] .diary-title'), item);
    const edited = removeToolCard(original, note, hash);
    assert.equal(edited.content, original.content);
    assert.deepEqual(edited.assistantSegments[1].tool_calls.map(c => c.id), ['a']);
    assert.deepEqual(removeToolCard(edited, { kind: 'fc', key: 'a' }, hash).assistantSegments[1], original.assistantSegments[2]);
});

test('ambiguous, quoted and unclosed targets fail closed', () => {
    const hash = text => text;
    const locator = { kind: 'request', key: body };
    for (const content of [request + '\n' + request, '```text\n' + request + '\n```', open + body]) {
        assert.equal(removeToolCard({ role: 'assistant', content }, locator, hash), null);
    }
    assert.equal(removeToolCard(model([{ tool_calls: [call('a')] }, { tool_calls: [call('a')] }]), { kind: 'fc', key: 'a' }, hash), null);
});

test('tool-card menu persists only the target and rejects old history before writing', async t => {
    const original = model([{ content: request }, { content: '\n' + receipt }]);
    const { document, chat, item, root, hash } = fixture(t, original);
    let history = [original];
    let refreshed = 0;
    const messages = [];
    const menu = createMessageContextMenu();
    menu.initializeContextMenu({
        chatMessagesDiv: chat,
        currentSelectedItemRef: { get: () => ({ id: 'agent', type: 'agent' }) },
        currentTopicIdRef: { get: () => 'topic' },
        currentChatHistoryRef: { get: () => history, set: next => { history = next; } },
        historyMutationAuthority: { mutate: async (_scope, update) => ({ history: update(history) }) },
        uiHelper: { showToastNotification: (text, type) => messages.push({ text, type }) },
    }, { hashToolCard: hash, updateMessageContent: () => refreshed++ });
    const target = root.querySelector('.vcp-tool-result-name');
    const openTargetMenu = () => menu.showContextMenu({ target, clientX: 0, clientY: 0 }, item, original);
    const flush = () => new Promise(resolve => setImmediate(resolve));
    openTargetMenu();
    assert.equal(document.querySelector('#chatContextMenu').textContent, '仅删除此工具结果');
    history = [{ ...original, updatedAt: 2 }];
    document.querySelector('#chatContextMenu .context-menu-item').click();
    await flush();
    assert.equal(messages.at(-1).type, 'warning');
    assert.equal(refreshed, 0);
    history = [original];
    openTargetMenu();
    document.querySelector('#chatContextMenu .context-menu-item').click();
    await flush();
    assert.equal(messages.at(-1).type, 'success');
    assert.equal(refreshed, 1);
    assert.equal(history[0].content, original.content.replace(result('first'), ''));
});
