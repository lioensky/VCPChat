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

test('tool-card menu appends delete-card after 删除消息 in full action menu and rejects old history before writing', async t => {
    const original = model([{ content: `intro\n\n${request}` }, { tool_calls: [call('fc-1', 'Lookup')] }, { content: '\n' + receipt }]);
    const { document, chat, item, root, hash } = fixture(t, original);
    let history = [original];
    let refreshed = 0;
    const messages = [];
    const menu = createMessageContextMenu();
    document.defaultView.VCPContributions = {
        commands: {
            list: pattern => [
                { id: 'message-menu.copy-image', label: '复制为图片', icon: 'fas fa-image', handler: () => {} },
                { id: 'message-menu.pick', label: '多选', icon: 'fas fa-check-double', handler: () => {} },
            ].filter(pattern),
            get: id => id === 'sidepane.open-trajectory',
            execute: () => {},
        },
    };
    document.defaultView.openSideChatWithSelection = async () => {};
    menu.initializeContextMenu({
        chatMessagesDiv: chat,
        currentSelectedItemRef: { get: () => ({ id: 'agent', type: 'agent' }) },
        currentTopicIdRef: { get: () => 'topic' },
        currentChatHistoryRef: { get: () => history, set: next => { history = next; } },
        historyMutationAuthority: { mutate: async (_scope, update) => ({ history: update(history) }) },
        handleCreateBranch: () => {},
        uiHelper: { showToastNotification: (text, type) => messages.push({ text, type }) },
    }, { hashToolCard: hash, compactContext: async () => {}, updateMessageContent: () => refreshed++ });

    const menuLabels = () => [...document.querySelectorAll('#chatContextMenu .context-menu-item')].map(el => el.textContent.trim());
    const findMenuItem = label => [...document.querySelectorAll('#chatContextMenu .context-menu-item')].find(el => el.textContent.trim() === label);
    const openMenuAt = target => menu.showContextMenu({ target, clientX: 0, clientY: 0 }, item, original);
    const flush = () => new Promise(resolve => setImmediate(resolve));

    // 1. 普通正文上右键：保留常规操作栏，不显示“仅删工具/仅删结果”
    openMenuAt(root.querySelector('p'));
    const plainLabels = menuLabels();
    assert.ok(plainLabels.includes('编辑消息'));
    assert.equal(plainLabels.at(-1), '删除消息');
    assert.equal(findMenuItem('仅删工具'), undefined);
    assert.equal(findMenuItem('仅删结果'), undefined);

    assert.ok(plainLabels.includes('创建分支'));
    const bar = menu.createQuickActions(item, original);
    item.append(bar);
    Object.defineProperty(bar, 'offsetWidth', { value: 300 });
    assert.equal(bar.querySelector('[data-action="delete"]'), null);
    let opened = false;
    document.defaultView.openSideChatWithSelection = async () => { opened = true; };
    bar.querySelector('[data-action="ask"]').click();
    assert.equal(opened, true);
    assert.equal(document.querySelector('#chatContextMenu'), null);

    // 工具卡保留单独删除，普通操作不再铺成双列。
    const resultTarget = root.querySelector('.vcp-tool-result-name');
    openMenuAt(resultTarget);
    const resultLabels = menuLabels();
    const deleteIdx = resultLabels.indexOf('删除消息');
    assert.ok(deleteIdx >= 0);
    assert.equal(resultLabels[deleteIdx + 1], '仅删结果');
    assert.ok(resultLabels.includes('复制文本'));
    assert.ok(!resultLabels.includes('创建分支'));
    assert.equal(document.querySelector('#chatContextMenu').classList.contains('context-menu--two-columns'), false);
    const deleteResultOption = findMenuItem('仅删结果');
    assert.equal(document.querySelector('#chatContextMenu i, #chatContextMenu svg'), null);
    assert.ok(deleteResultOption.classList.contains('danger-item'));
    assert.match(deleteResultOption.title, /仅删除此工具结果/);

    history = [{ ...original, updatedAt: 2 }];
    deleteResultOption.click();
    await flush();
    assert.equal(messages.at(-1).type, 'warning');
    assert.equal(refreshed, 0);

    history = [original];
    openMenuAt(resultTarget);
    findMenuItem('仅删结果').click();
    await flush();
    assert.equal(messages.at(-1).type, 'success');
    assert.equal(refreshed, 1);
    assert.equal(history[0].content, original.content.replace(result('first'), ''));

    // 3. 结构化工具调用（fc）上右键：同样并入单列菜单并支持单删
    const currentModel = history[0];
    item._vcpMessageModel = currentModel;
    menu.showContextMenu({ target: root.querySelector('[data-vcp-tool-call-id="fc-1"] .vcp-tool-summary'), clientX: 0, clientY: 0 }, item, currentModel);
    const fcLabels = menuLabels();
    assert.equal(fcLabels[fcLabels.indexOf('删除消息') + 1], '仅删工具');
    const deleteCallOption = findMenuItem('仅删工具');
    assert.equal(deleteCallOption.querySelector('i, svg'), null);
    assert.match(deleteCallOption.title, /仅删除此工具调用/);
    deleteCallOption.click();
    await flush();
    assert.equal(messages.at(-1).type, 'success');
    assert.equal(refreshed, 2);
    assert.equal(history[0].assistantSegments.some(s => Array.isArray(s.tool_calls)), false);
});
