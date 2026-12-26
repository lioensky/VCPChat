import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import {
    MESSAGE_FLOOR_ATTR,
    applyMessageFloor,
    computeFloorMap,
    projectFloorNumbers,
} from '../modules/renderer/floorProjection.js';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(import.meta.dirname, '..');
const topicMemoPath = path.join(repoRoot, 'VCPDistributedServer', 'Plugin', 'TopicMemo', 'TopicMemo.js');

function loadRealTopicMemoPrepareTurns() {
    const source = fs.readFileSync(topicMemoPath, 'utf8');
    const start = source.indexOf('function extractRawEntryContent(');
    const end = source.indexOf('function hydrateTurn(');
    assert.ok(start >= 0 && end > start, 'TopicMemo.js prepareTurns slice anchors must exist');
    const slice = `${source.slice(start, end)}\n({ extractRawEntryContent, stripIndependentNoticeShell, prepareTurns });`;
    return vm.runInNewContext(slice, {}, { filename: 'TopicMemo.slice.js' });
}

test('computeFloorMap matches real TopicMemo.prepareTurns across edge cases', () => {
    const topicMemo = loadRealTopicMemoPrepareTurns();
    const history = [
        null,
        { id: 'no-role', content: 'missing role' },
        { id: 'thinking', role: 'assistant', content: 'thinking...', isThinking: true },
        { id: 'empty-role', role: '', content: 'empty role' },
        { id: 'undef-content', role: 'user' },
        { id: 'null-content', role: 'assistant', content: null },
        { id: 'num-content', role: 'user', content: 123 },
        { id: 'bool-content', role: 'user', content: true },
        { id: 'tool-payload-only', role: 'user', content: '   <!-- VCP_TOOL_PAYLOAD -->\n{"ok":true}' },
        { id: 'tool-payload-with-att', role: 'user', content: '<!-- VCP_TOOL_PAYLOAD -->', attachments: [{}] },
        { id: 'tool-payload-unclosed', role: 'user', content: '<!-- VCP_TOOL_PAYLOAD' },
        { id: 'notice-only-user', role: 'user', content: '  [系统通知]\r\nhello\r\n  [系统通知结束]  ' },
        { id: 'notice-only-assistant', role: 'assistant', content: '[系统通知]\nhello\n[系统通知结束]' },
        { id: 'notice-unclosed-user', role: 'user', content: '[系统通知]\nhello' },
        { id: 'notice-nested-user', role: 'user', content: '[系统通知]\n[系统通知]\na\n[系统通知结束]\n[系统通知结束]' },
        { id: 'notice-with-att', role: 'user', content: '[系统通知]\nonly\n[系统通知结束]', attachments: [null] },
        { id: 'upper-role', role: 'USER', content: 'upper role kept' },
        { id: 'str-thinking', role: 'assistant', content: 'string thinking kept', isThinking: 'true' },
        { id: 'tool-call-only-seg', role: 'assistant', content: '', assistantSegments: [{ tool_calls: [{ name: 'x' }] }] },
        { id: 'data-img-only', role: 'user', content: [{ type: 'image_url', image_url: { url: 'DATA:image/png;base64,abc' } }] },
        { id: 'ext-img-only', role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }] },
        { id: 'array-text-space', role: 'user', content: [{ type: 'text', text: '   ' }] },
        { id: 'system-msg', role: 'system', content: 'network error' },
        { id: 0, role: 'user', content: 'numeric zero id' },
        { id: 'dup', role: 'assistant', content: 'first dup' },
        { id: 'dup', role: 'user', content: 'second dup' },
        { role: 'user', content: 'no id countable entry' },
        { id: 'after-no-id', role: 'assistant', content: 'seq advances past no-id' },
    ];

    const expectedTurns = topicMemo.prepareTurns(history, { name: 'Nova' }, 'Spike');
    const expectedMap = new Map();
    for (const turn of expectedTurns) {
        if (turn.entry?.id !== undefined && turn.entry?.id !== null) {
            const key = String(turn.entry.id);
            if (key !== '' && !expectedMap.has(key)) expectedMap.set(key, turn.seq);
        }
    }

    const actualMap = computeFloorMap(history);
    assert.deepEqual([...actualMap.entries()], [...expectedMap.entries()]);
    assert.equal(actualMap.has('tool-call-only-seg'), false);
    assert.equal(actualMap.get('0'), expectedMap.get('0'));
    assert.equal(actualMap.get('dup'), expectedMap.get('dup'));
    assert.ok(actualMap.get('after-no-id') > actualMap.get('dup') + 1);
});

test('computeFloorMap handles dirty non-string content.text safely and excludes isPendingStream', () => {
    const history = [
        { id: 'dirty', role: 'user', content: { text: 123 } },
        { id: 'pending', role: 'assistant', content: 'streaming...', isPendingStream: true },
        { id: 'real-1', role: 'user', content: 'hello' },
        { id: 'real-2', role: 'assistant', content: 'world' },
    ];
    const map = computeFloorMap(history);
    assert.equal(map.has('dirty'), false);
    assert.equal(map.has('pending'), false);
    assert.equal(map.get('real-1'), 1);
    assert.equal(map.get('real-2'), 2);
});

test('computeFloorMap memoizes per array identity and invalidates on new array reference', () => {
    const h1 = [{ id: 'a', role: 'user', content: 'hi' }];
    const m1 = computeFloorMap(h1);
    const m2 = computeFloorMap(h1);
    assert.equal(m1, m2);

    const h2 = [{ id: 'b', role: 'system', content: 'sys' }, ...h1];
    const m3 = computeFloorMap(h2);
    assert.notEqual(m3, m1);
    assert.equal(m3.get('a'), 2);
});

test('TopicMemo.outlineTopic end-to-end seq aligns with computeFloorMap', async () => {
    const { outlineTopic } = require(topicMemoPath);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-floor-memo-'));
    try {
        const topicDir = path.join(tmpRoot, 'UserData', 'Nova_1', 'topics', 'topic_test');
        fs.mkdirSync(topicDir, { recursive: true });
        const history = [
            { id: 'm1', role: 'user', content: 'first', timestamp: 1700000001000 },
            { id: 'm2', role: 'assistant', content: '', assistantSegments: [{ tool_calls: [{ name: 't' }] }], timestamp: 1700000002000 },
            { id: 'm3', role: 'system', content: 'sys warning', timestamp: 1700000003000 },
            { id: 'm4', role: 'assistant', content: 'reply', timestamp: 1700000004000 },
        ];
        fs.writeFileSync(path.join(topicDir, 'history.json'), JSON.stringify(history));

        const agentInfo = { uuid: 'Nova_1', name: 'Nova', topics: [{ id: 'topic_test', name: 'Test Topic' }] };
        const outline = await outlineTopic(tmpRoot, agentInfo, 'topic_test', 'Spike');
        const map = computeFloorMap(history);
        assert.equal(map.get('m1'), 1);
        assert.equal(map.has('m2'), false);
        assert.equal(map.get('m3'), 2);
        assert.equal(map.get('m4'), 3);
        const outlineSeqs = [...outline.matchAll(/^\s*-\s*#(\d+)\s*\|/gm)].map(match => Number(match[1]));
        assert.deepEqual(outlineSeqs, [1, 2, 3]);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

test('projectFloorNumbers writes only direct .sender-name, ignores nested islands, and is idempotent', () => {
    const dom = new JSDOM(`
        <div id="chatMessages">
            <div class="message-item assistant" data-message-id="a1">
                <div class="details-and-bubble-wrapper">
                    <div class="name-time-block"><div class="sender-name">Nova</div></div>
                    <div class="md-content"><div class="sender-name" id="fake-island-name">Fake</div></div>
                </div>
            </div>
            <div class="message-item system system-message-layout" data-message-id="s1">
                <div class="md-content">sys</div>
            </div>
            <div class="message-item user" data-message-id="u1">
                <div class="details-and-bubble-wrapper">
                    <div class="name-time-block"><div class="sender-name">Spike</div></div>
                    <div class="md-content">hello</div>
                </div>
            </div>
        </div>
    `);
    const root = dom.window.document.getElementById('chatMessages');
    const history = [
        { id: 'a1', role: 'assistant', content: 'hi' },
        { id: 's1', role: 'system', content: 'notice' },
        { id: 'u1', role: 'user', content: 'hello' },
    ];

    assert.equal(projectFloorNumbers(root, history), 2);
    assert.equal(projectFloorNumbers(root, history), 0);

    const a1Sender = root.querySelector('[data-message-id="a1"] > .details-and-bubble-wrapper > .name-time-block > .sender-name');
    const u1Sender = root.querySelector('[data-message-id="u1"] > .details-and-bubble-wrapper > .name-time-block > .sender-name');
    const fakeIsland = dom.window.document.getElementById('fake-island-name');
    assert.equal(a1Sender.getAttribute(MESSAGE_FLOOR_ATTR), '1');
    assert.equal(u1Sender.getAttribute(MESSAGE_FLOOR_ATTR), '3');
    assert.equal(a1Sender.textContent, 'Nova');
    assert.equal(fakeIsland.hasAttribute(MESSAGE_FLOOR_ATTR), false);

    // Deleting a1 shifts u1 down idempotently and removes cleared attr
    assert.equal(applyMessageFloor(root.querySelector('[data-message-id="a1"]'), 'a1', new Map()), true);
    assert.equal(a1Sender.hasAttribute(MESSAGE_FLOOR_ATTR), false);
    assert.equal(applyMessageFloor(root.querySelector('[data-message-id="a1"]'), 'a1', new Map()), false);
});

test('styles/chat.css enforces mutually exclusive ::before/::after floor badges', () => {
    const css = fs.readFileSync(path.join(repoRoot, 'styles', 'chat.css'), 'utf8');
    assert.match(css, /content:\s*"#"\s*attr\(data-vcp-message-floor\);/);
    assert.match(css, /\.sender-name\[data-vcp-message-floor\]::before/);
    assert.match(css, /body:not\(\.chat-presentation-panel\):not\(\.chat-presentation-immersive\)\s+#chatMessages\s+\.message-item\.user:not\(\.user-bubble-ui-disabled\)\s*>\s*\.details-and-bubble-wrapper\s*>\s*\.name-time-block\s*>\s*\.sender-name\[data-vcp-message-floor\]::before\s*\{\s*content:\s*none;/);
    assert.match(css, /body:not\(\.chat-presentation-panel\):not\(\.chat-presentation-immersive\)\s+#chatMessages\s+\.message-item\.user:not\(\.user-bubble-ui-disabled\)\s*>\s*\.details-and-bubble-wrapper\s*>\s*\.name-time-block\s*>\s*\.sender-name\[data-vcp-message-floor\]::after/);
});

test('messageRenderer gates all floor projection writes behind floorProjectionEnabled', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'modules', 'messageRenderer.js'), 'utf8');
    const calls = [...src.matchAll(/\b(?:applyMessageFloor|projectFloorNumbers)\(/g)];
    assert.equal(calls.length, 6, 'expected 6 call sites (schedule + init + reuse + create + batch + updateMessageUI)');
    assert.match(src, /const floorProjectionEnabled = Boolean\(subscribeHistoryChange\);/);
    assert.match(src, /if \(floorProjectionEnabled\)\s*\{\s*projectFloorNumbers\(mainRendererReferences\.chatMessagesDiv/);
    assert.match(src, /if \(floorProjectionEnabled\)\s*\{\s*const historyAtCommit/);
    assert.match(src, /existingMessageDom\.replaceWith\(newMessageDom\);\s*if \(floorProjectionEnabled\)/);
});
