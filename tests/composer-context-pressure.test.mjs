import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';

import {
    AUTO_COMPACT_RATIO,
    PRESSURE_RING_CIRCUMFERENCE,
    REMIND_RATIO,
    computeContextPressureSnapshot,
    estimateDraftTokens,
    formatPressurePercent,
    formatTokenCount,
    mountComposerContextPressure,
    resolvePressureLevel,
} from '../modules/renderer/composerContextPressure.js';
import { createReplyTokenReader } from '../modules/chat/replyTokenEstimate.js';
import { preflightContextSend } from '../modules/chat/contextCompactionService.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const tick = (ms = 25) => new Promise(resolve => setTimeout(resolve, ms));

test('formatTokenCount / formatPressurePercent / estimateDraftTokens 纯函数契约', () => {
    assert.equal(formatTokenCount(0), '0');
    assert.equal(formatTokenCount(-12), '0');
    assert.equal(formatTokenCount(842), '842');
    assert.equal(formatTokenCount(12400), '12.4K');
    assert.equal(formatTokenCount(10000), '10K');
    assert.equal(formatTokenCount(370400), '370K');
    assert.equal(formatTokenCount(1_000_000), '1M');
    assert.equal(formatTokenCount(1_250_000), '1.25M');

    assert.equal(formatPressurePercent(0), '0%');
    assert.equal(formatPressurePercent(0.004), '<1%');
    assert.equal(formatPressurePercent(0.004, { precise: true }), '0.4%');
    assert.equal(formatPressurePercent(0.376), '38%');
    assert.equal(formatPressurePercent(1.2), '120%');
    assert.equal(formatPressurePercent(1.2, { precise: true }), '120%');

    assert.equal(estimateDraftTokens({ text: '', attachments: [] }), 0);
    const withImage = estimateDraftTokens({
        text: '请帮我分析这张图',
        attachments: [{ type: 'image/png', name: 'shot.png' }],
    });
    assert.ok(withImage >= 765, '图片附件应计入图像 token 估算');
});

test('草稿恢复格式中的图片名称、MIME 和帧都参与估算', () => {
    const restoredImage = {
        originalName: 'shot.png',
        localPath: 'attachments/shot.png',
        file: { name: 'shot.png', type: 'image/png', size: 1024 },
        _fileManagerData: {},
    };
    const count = attachment => estimateDraftTokens({ attachments: [attachment] });
    const nameTokens = count({ name: 'shot.png' });
    assert.ok(nameTokens > 0);
    assert.equal(count(restoredImage), nameTokens + 765);
    assert.equal(count({
        ...restoredImage, file: undefined, _fileManagerData: { fileType: 'image/png' },
    }), nameTokens + 765);
    assert.equal(count({
        ...restoredImage, _fileManagerData: { imageFrames: [] }, imageFrames: ['frame-1', 'frame-2'],
    }), nameTokens + 2 * 765, '空的元数据帧列表不应遮蔽真实帧，也不应额外叠加 MIME 估算');
});

test('resolvePressureLevel 覆盖待命 / 无上限 / 四级水位与自动压缩阈值', () => {
    assert.equal(resolvePressureLevel({ hasConversation: false, totalTokens: 50000, limit: 100000 }), 'idle');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 0, limit: null }), 'idle');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 12000, limit: null }), 'unbounded');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 20000, limit: 100000 }), 'cool');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 52000, limit: 100000 }), 'warm');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 75000, limit: 100000 }), 'high');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 90000, limit: 100000 }), 'critical');
    assert.equal(resolvePressureLevel({ hasConversation: true, totalTokens: 105000, limit: 100000 }), 'critical');
});

test('computeContextPressureSnapshot 锚定上游实报 usage 并对齐 limit * 0.85 自动压缩线', () => {
    const history = [
        { id: 'u1', role: 'user', content: 'hello' },
        {
            id: 'a1',
            role: 'assistant',
            content: 'world',
            contextUsage: {
                inputTokens: 100_000,
                prefixEstimate: 2,
            },
        },
        { id: 'u2', role: 'user', content: '后续追加的一段对话内容' },
    ];
    const snap = computeContextPressureSnapshot({
        selectedItem: {
            id: 'agent-1',
            type: 'agent',
            config: { contextTokenLimit: 200_000, systemPrompt: 'sys' },
        },
        topicId: 'topic-1',
        history,
        settings: { enableContextCompaction: true },
    });

    assert.equal(snap.hasConversation, true);
    assert.equal(snap.source, 'provider_usage');
    assert.ok(snap.totalTokens >= 100_000, '应以 provider_usage 为基准叠加增量');
    assert.equal(snap.autoCompactTokens, Math.floor(200_000 * AUTO_COMPACT_RATIO));
    assert.equal(snap.remindTokens, Math.floor(200_000 * REMIND_RATIO));
    assert.equal(snap.level, 'warm');
    assert.equal(snap.compactionEnabled, true);
    assert.equal(snap.canCompact, true);
});

test('消息窗口采用发送预检的截窗规则：不使用旧锚点，草稿占一条，跳过孤立工具结果', async () => {
    const agentConfig = { contextTokenLimit: 10_000, contextMessageWindowSize: 2 };
    const selectedItem = { id: 'agent-1', type: 'agent', config: agentConfig };
    const topicId = 'topic-1';
    const pendingMessage = { id: 'draft', role: 'user', content: 'new' };
    const assistant = { id: 'a1', role: 'assistant', content: 'hi' };
    const fixtures = [
        [
            { id: 'u1', role: 'user', content: 'hello' },
            { ...assistant, contextUsage: { inputTokens: 9_900 } },
        ],
        [
            { id: 'u1', role: 'user', content: 'hello'.repeat(10_000) },
            assistant,
        ],
        [
            { ...assistant, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'example', arguments: '{}' } }] },
            { id: 'tool-1', role: 'tool', tool_call_id: 'call-1', content: 'result'.repeat(10_000) },
        ],
    ];
    for (const [index, history] of fixtures.entries()) {
        const snapshot = computeContextPressureSnapshot({
            selectedItem, topicId, history, draft: { text: pendingMessage.content },
        });
        const preflight = await preflightContextSend({
            electronAPI: {}, agentConfig, context: { agentId: selectedItem.id, topicId }, history, pendingMessage,
        });
        assert.equal(snapshot.source, 'estimate');
        assert.equal(snapshot.totalTokens, preflight.tokens);
        assert.equal(preflight.shouldCompact, false);
        assert.equal(snapshot.effectiveMessageCount, index === 2 ? 0 : 1);
    }
    const withoutDraft = computeContextPressureSnapshot({ selectedItem, topicId, history: fixtures[0] });
    assert.equal(withoutDraft.source, 'estimate', '即使没有草稿、历史刚好装满窗口，也不能使用整话题锚点');
    assert.equal(withoutDraft.effectiveMessageCount, 2);
});

test('computeContextPressureSnapshot 正确处理未开启压缩、群聊与流式增长', () => {
    const disabledSnap = computeContextPressureSnapshot({
        selectedItem: { id: 'a1', type: 'agent', config: { contextTokenLimit: 100_000 } },
        topicId: 't1',
        history: [{ id: 'u1', role: 'user', content: 'hi' }],
        settings: { enableContextCompaction: false },
    });
    assert.equal(disabledSnap.compactionEnabled, false);
    assert.equal(disabledSnap.canCompact, false);
    assert.match(disabledSnap.compactDisabledReason, /开启上下文智能压缩/);

    const groupSnap = computeContextPressureSnapshot({
        selectedItem: { id: 'g1', type: 'group', config: {} },
        topicId: 't1',
        history: [{ id: 'u1', role: 'user', content: '群聊消息' }],
        settings: { enableContextCompaction: true },
    });
    assert.equal(groupSnap.level, 'unbounded');
    assert.equal(groupSnap.canCompact, false);
    assert.match(groupSnap.compactDisabledReason, /单聊/);

    const streamingSnap = computeContextPressureSnapshot({
        selectedItem: { id: 'a1', type: 'agent', config: { contextTokenLimit: 100_000 } },
        topicId: 't1',
        history: [{ id: 'u1', role: 'user', content: 'hi' }],
        settings: { enableContextCompaction: true },
        liveStream: { active: true, itemId: 'a1', topicId: 't1', messageId: 'm-live', text: '正在流式输出的回复内容'.repeat(40) },
    });
    assert.equal(streamingSnap.isStreaming, true);
    assert.ok(streamingSnap.liveStreamTokens > 0);
    assert.equal(streamingSnap.canCompact, false);
    assert.match(streamingSnap.compactDisabledReason, /回复结束/);
});

test('mountComposerContextPressure JSDOM 交互：SVG 双同步、浮卡展开收起、手动压缩与错误提示', async () => {
    const dom = new JSDOM(`
        <!doctype html><html><body>
            <div class="chat-input-card">
                <textarea id="messageInput"></textarea>
                <div class="chat-input-actions">
                    <button id="contextPressureBtn" class="chat-context-pressure-button" type="button">
                        <svg class="vcp-pressure-ring-svg" viewBox="0 0 24 24">
                            <circle class="vcp-pressure-ring-track" cx="12" cy="12" r="8" />
                            <circle class="vcp-pressure-ring-progress" cx="12" cy="12" r="8" stroke-dasharray="50.27" stroke-dashoffset="50.27" />
                            <circle class="vcp-pressure-ring-core" cx="12" cy="12" r="2.6" />
                        </svg>
                        <span class="vcp-pressure-badge">--</span>
                    </button>
                </div>
            </div>
        </body></html>
    `);
    const { window } = dom;
    const { document } = window;
    const button = document.getElementById('contextPressureBtn');
    const card = document.querySelector('.chat-input-card');
    const input = document.getElementById('messageInput');

    let compactCalls = 0;
    let shouldFail = false;
    const toasts = [];
    const history = [
        { id: 'u1', role: 'user', content: 'hello' },
        { id: 'a1', role: 'assistant', content: 'ok', contextUsage: { inputTokens: 100_000, prefixEstimate: 2 } },
    ];

    const controller = mountComposerContextPressure({
        button,
        composerCard: card,
        input,
        getSelectedItem: () => ({ id: 'agent-1', type: 'agent', config: { contextTokenLimit: 200_000 } }),
        getTopicId: () => 'topic-1',
        getHistory: () => history,
        getSettings: () => ({ enableContextCompaction: true }),
        onCompact: async () => {
            compactCalls++;
            if (shouldFail) throw new Error('模拟压缩失败');
        },
        notify: (msg, type) => toasts.push({ msg, type }),
        debounceMs: 10,
        streamThrottleMs: 10,
    });

    const ring = button.querySelector('.vcp-pressure-ring-progress');
    const attrOffset = Number(ring.getAttribute('stroke-dashoffset'));
    const styleOffset = Number(ring.style.strokeDashoffset);
    assert.ok(Number.isFinite(attrOffset) && attrOffset < PRESSURE_RING_CIRCUMFERENCE, '环弧应按占比推进');
    assert.equal(attrOffset, styleOffset, 'SVG stroke-dashoffset 属性与内联样式应保持双同步');
    assert.equal(button.dataset.pressureLevel, 'warm');

    button.click();
    const popover = card.querySelector('.vcp-context-pressure-popover');
    assert.ok(popover && !popover.hidden, '点击图标应展开详情浮卡');
    assert.equal(popover.querySelector('.vcp-pressure-metric-value').textContent, '上游实报锚定');

    const compactBtn = popover.querySelector('.vcp-pressure-action-btn.is-primary');
    compactBtn.click();
    await tick(20);
    assert.equal(compactCalls, 1);

    shouldFail = true;
    compactBtn.click();
    await tick(20);
    assert.equal(compactCalls, 2);
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0].type, 'error');
    assert.match(toasts[0].msg, /模拟压缩失败/);

    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(popover.hidden, true);

    controller.setLiveStream({ active: true, itemId: 'agent-1', topicId: 'topic-1', messageId: 'm2', text: '流式测试'.repeat(30) });
    assert.equal(button.dataset.streaming, 'true');
    controller.clearLiveStream('m2');
    assert.equal(button.dataset.streaming, 'false');

    controller.dispose();
});

test('后台流式增量与结束不会覆盖前台话题，切回时保留该话题自己的增量', t => {
    const dom = new JSDOM('<div><button type="button">上下文压力</button></div>');
    t.after(() => dom.window.close());
    const button = dom.window.document.querySelector('button');
    let topicId = 'topic-b';
    let selectionChanged;
    let blockReason = '请等待当前回复结束后再压缩';
    const controller = mountComposerContextPressure({
        button,
        getSelectedItem: () => ({ id: 'agent-1', type: 'agent' }),
        getTopicId: () => topicId,
        getHistory: () => [{ id: 'u1', role: 'user', content: 'hello' }],
        getSettings: () => ({ enableContextCompaction: true }),
        getCompactionBlockReason: () => blockReason,
        followConversationSelection(callback) { selectionChanged = callback; },
        onCompact() {},
        streamThrottleMs: 0,
    });
    t.after(() => controller.dispose());

    controller.openPopover();
    const compactBtn = dom.window.document.querySelector('.vcp-pressure-action-btn.is-primary');
    assert.equal(compactBtn.disabled, true, '投影已开始但还没有分片时也不能压缩');
    assert.equal(controller.getSnapshot().liveStreamTokens, 0);

    const update = (id, topic, text) => controller.setLiveStream({
        messageId: id, context: { agentId: 'agent-1', topicId: topic }, text,
    });
    blockReason = '';
    update('b', 'topic-b', 'front reply');
    const frontTokens = controller.getSnapshot().liveStreamTokens;
    assert.ok(frontTokens > 0);
    update('a', 'topic-a', 'background reply '.repeat(30));
    assert.equal(controller.getSnapshot().liveStreamTokens, frontTokens);
    assert.equal(compactBtn.disabled, true);

    topicId = 'topic-a';
    selectionChanged();
    assert.ok(controller.getSnapshot().liveStreamTokens > frontTokens);
    topicId = 'topic-b';
    selectionChanged();
    assert.equal(controller.getSnapshot().liveStreamTokens, frontTokens);

    controller.setLiveStream({ messageId: 'a', active: false });
    assert.equal(controller.getSnapshot().liveStreamTokens, frontTokens);
    controller.setLiveStream({ messageId: 'b', active: false });
    assert.equal(controller.getSnapshot().isStreaming, false);
    assert.equal(compactBtn.disabled, false);
});

test('外观开关实时隐藏压力计、关闭详情并暂停计量，恢复时读取最新状态', t => {
    const dom = new JSDOM('<div><button type="button">上下文压力</button><textarea></textarea></div>');
    t.after(() => dom.window.close());
    const { window } = dom;
    const button = window.document.querySelector('button');
    const input = window.document.querySelector('textarea');
    let settings = { showComposerContextPressure: false, enableContextCompaction: true };
    let historyReads = 0;
    const controller = mountComposerContextPressure({
        button, input,
        getSelectedItem: () => ({ id: 'agent-1', type: 'agent' }),
        getTopicId: () => 'topic-1',
        getHistory: () => { historyReads++; return [{ role: 'user', content: 'hello' }]; },
        getSettings: () => settings,
        settingsEvents: window,
    });
    t.after(() => controller.dispose());
    const popover = window.document.querySelector('.vcp-context-pressure-popover');
    const update = enabled => {
        settings = { ...settings, showComposerContextPressure: enabled };
        window.dispatchEvent(new window.Event('global-settings-updated'));
    };
    assert.equal(button.hidden, true);
    assert.equal(historyReads, 0);
    update(true);
    button.click();
    assert.equal(popover.hidden, false);

    update(false);
    assert.equal(button.hidden, true);
    assert.equal(popover.hidden, true);
    assert.equal(button.getAttribute('aria-expanded'), 'false');
    assert.equal(controller.getSnapshot(), null);
    const readsBefore = historyReads;
    controller.openPopover();
    input.value = '新草稿';
    input.dispatchEvent(new window.Event('input'));
    controller.setLiveStream({ messageId: 'm1', itemId: 'agent-1', topicId: 'topic-1', text: '当前回复' });
    assert.equal(popover.hidden, true);
    assert.equal(historyReads, readsBefore);

    update(true);
    assert.equal(button.hidden, false);
    assert.equal(popover.hidden, true);
    assert.equal(controller.getSnapshot().compactionEnabled, true);
    assert.ok(controller.getSnapshot().draftTokens > 0);
    assert.ok(controller.getSnapshot().liveStreamTokens > 0);
});

test('源码接线守卫：main.html / chat-input.css / renderer.js / 主聊天钩子完整就位', () => {
    const mainHtml = fs.readFileSync(path.join(REPO_ROOT, 'main.html'), 'utf8');
    const css = fs.readFileSync(path.join(REPO_ROOT, 'styles/ui-system/chat-input.css'), 'utf8');
    const renderer = fs.readFileSync(path.join(REPO_ROOT, 'renderer.js'), 'utf8');
    const authority = fs.readFileSync(path.join(REPO_ROOT, 'modules/chat/mainChatStateAuthority.js'), 'utf8');
    const composition = fs.readFileSync(path.join(REPO_ROOT, 'modules/renderer/mainChatComposition.js'), 'utf8');
    const surface = fs.readFileSync(path.join(REPO_ROOT, 'modules/renderer/mainChatSurfaceAdapter.js'), 'utf8');

    assert.match(mainHtml, /id="contextPressureBtn"/);
    assert.match(css, /\.chat-context-pressure-button/);
    assert.match(css, /\.vcp-context-pressure-popover/);
    assert.match(renderer, /mountComposerContextPressure/);
    assert.match(renderer, /onLiveStreamPressure/);
    assert.match(renderer, /getContextCompactionBlockReason/);
    assert.match(authority, /onSelectionChange/);
    assert.match(composition, /onLiveStreamPressure/);
    assert.match(surface, /onLiveStreamPressure/);
});

test('工具轮逐次覆盖，存档先回落、复用不重复提示，后续实报接管', t => {
    const dom = new JSDOM('<div><button></button></div>', { url: 'https://example.test/' });
    const { document, localStorage } = dom.window;
    const notices = [];
    const context = { agentId: 'a', topicId: 't' };
    const history = [{ id: 'm', role: 'assistant', content: 'ok' }];
    let topic = 't';
    const mount = () => mountComposerContextPressure({
        button: document.querySelector('button'), composerCard: document.querySelector('div'),
        getSelectedItem: () => ({ type: 'agent', id: 'a', config: { contextTokenLimit: 10000 } }),
        getHistory: () => history, getTopicId: () => topic,
        getSettings: () => ({ enableContextCompaction: true }), notify: text => notices.push(text),
    });
    let meter = mount();
    t.after(() => { meter.dispose(); dom.window.close(); });
    meter.openPopover();
    const send = chunk => meter.acceptPressureEvent({ type: 'data', messageId: 'm', context, chunk });
    send({ usage: { prompt_tokens: 5000 } });
    assert.equal(meter.getSnapshot().totalTokens, 5000);
    meter.setLiveStream({ messageId: 'm', context, text: 'long text'.repeat(100) });
    send({ usage: { prompt_tokens: 8000, completion_tokens: 200 } });
    assert.equal(meter.getSnapshot().totalTokens, 8200);
    const cp = { tokensBefore: 8200, tokensAfter: 3200, triggerTokens: 8000, waitTokens: 9300,
        tokenParts: { system: 2000, archive: 600, retained: 450, tail: 150 } };
    send({ vcp_checkpoint: cp });
    assert.equal(meter.getSnapshot().totalTokens, 3200);
    assert.match(document.body.textContent, /触发线.*等待线.*保留原文/);
    send({ usage: { prompt_tokens: 3400 }, vcp_input_audit: { items: [
        { kind: 'tool', name: 'Search', round: 2, tokensEstimate: 1700, content: 'private' },
        { kind: 'image', width: 800, height: 600, source: 'private' }, { kind: 'private' },
    ] } });
    send({ vcp_checkpoint: cp });
    assert.equal(meter.getSnapshot().totalTokens, 3400);
    assert.equal(notices.length, 1);
    assert.doesNotMatch(localStorage.getItem(localStorage.key(0)), /private/);
    meter.clearLiveStream('m');
    meter.dispose();
    meter = mount();
    meter.openPopover();
    assert.equal(meter.getSnapshot().totalTokens, 3400);
    const rows = document.querySelectorAll('.vcp-pressure-sources summary');
    assert.equal(rows.length, 2);
    rows[0].click();
    assert.equal(rows[0].parentElement.open, true);
    assert.match(rows[0].parentElement.textContent, /50.0%.*Search/);
    assert.match(rows[1].parentElement.textContent, /未计量.*800×600/);
    topic = 'other';
    assert.equal(meter.refresh().report, null);
    assert.doesNotMatch(document.body.textContent, /Search/);
    topic = 't';
    history.pop();
    assert.equal(meter.refresh().report, null);
});

test('压力计改用增量估算后，生成途中的每次读数与重算全文相同；估算抛错时也相同', t => {
    const warn = t.mock.method(console, 'warn', () => {});
    const dom = new JSDOM('<textarea id="messageInput"></textarea><button id="contextPressureBtn"></button>');
    t.after(() => dom.window.close());
    const doc = dom.window.document;
    const text = (word, times) => word.repeat(times);
    const histories = [
        [],
        [{ id: 'u1', role: 'user', content: text('历史 abc\n', 90) }],
        [{ id: 'u1', role: 'user', content: '问' }, { id: 'a1', role: 'assistant', content: '答', contextUsage: { inputTokens: 5000, prefixEstimate: 3 } }, { id: 'u2', role: 'user', content: '再问' }],
        [{ id: 'u1', role: 'user', content: text('很长', 900) }, { id: 'a1', role: 'assistant', content: '答', contextUsage: { inputTokens: 77, prefixEstimate: 1201 } }, { id: 'm', role: 'assistant', content: '旧占位' }],
    ];
    const freeze = call => Object.freeze({ ...call, function: Object.freeze(call.function) });
    const call = (id, args) => ({ id, type: 'function', function: { name: 'vcptools', arguments: args } });
    const done = freeze(call('c1', '{"q":"中文\\n"}'));
    const pending = call('c2', '{"q":'); // 同一对象继续变长，不能沿用旧数
    const steps = [
        ['先', []], ['先看一下😀', []], ['先看一下😀\n', [done]], ['先看一下😀\n', [done, pending]],
        () => { pending.function.arguments += '"更多内容"}'; return ['先看一下😀\n回执', [done, pending]]; },
        ['重新开始', []], ['重新开始', [done]],
        ...['[[VCP调用结果信息汇总: [HIDDEN]\n', '[[VCP调用结果信息汇总:\n- 注入上下文: 隐藏\n', '[[VCP调用结果信息汇总:\n'].flatMap(open => [
            [`看结果\n${open}- 返回内容: 很长`, []], [`看结果\n${open}- 返回内容: ${text('很长', 200)}\nVCP调用结果结束]]\n完`, []]]),
        ['', []],
    ];
    for (const history of histories) for (const contextMessageWindowSize of [0, 1, 2]) for (const draft of ['', '草稿']) for (const failAt of [-1, 0, 1, 4]) {
        let left = failAt;
        const before = warn.mock.callCount();
        const step = run => { if (left-- === 0) throw new Error('注入'); return run(); };
        doc.getElementById('messageInput').value = draft;
        const settings = { enableContextCompaction: true };
        const meter = mountComposerContextPressure({
            doc, win: dom.window, input: doc.getElementById('messageInput'), button: doc.getElementById('contextPressureBtn'), streamThrottleMs: 0,
            createReplyReader: () => step(() => {
                const read = createReplyTokenReader();
                return (...args) => { read(...args); return step(() => read(...args)); };
            }),
            getSelectedItem: () => ({ id: 'a', type: 'agent', config: { contextTokenLimit: 9000, contextMessageWindowSize, systemPrompt: '系统' } }),
            getTopicId: () => 't', getHistory: () => history, getSettings: () => settings,
        });
        let last = 0;
        for (const item of steps) {
            const [content, tool_calls] = typeof item === 'function' ? item() : item;
            meter.setLiveStream({ messageId: 'm', context: { agentId: 'a', topicId: 't' }, text: content, tool_calls });
            settings.contextPressureStreamFacts = false;
            const old = meter.refresh();
            settings.contextPressureStreamFacts = true;
            assert.deepEqual(meter.refresh(), old);
            last = Math.max(last, old.liveStreamTokens);
        }
        assert.ok(last > 0);
        assert.equal(warn.mock.callCount() - before, failAt < 0 ? 0 : 1);
        pending.function.arguments = '{"q":';
        meter.dispose?.();
    }
});

test('分帧 usage 合并、同步分片水位防双计、草稿隐藏过滤与浮卡实报底噪展示（含 Invalid-Case）', t => {
    const hiddenTool = `[[VCP调用结果信息汇总: [HIDDEN]\n- 工具名称: X\n- 返回内容: ${'秘'.repeat(300)}\nVCP调用结果结束]]`;
    assert.equal(estimateDraftTokens({
        text: `你好\n${hiddenTool}`,
        attachments: [
            { name: 'hide.png', type: 'image/png', hiddenInContext: true },
            { name: 'keep.txt', _fileManagerData: { extractedText: 'abc' } },
        ],
    }), estimateDraftTokens({ text: '你好\n', attachments: [{ name: 'keep.txt', _fileManagerData: { extractedText: 'abc' } }] }));

    const dom = new JSDOM('<div><button></button></div>', { url: 'https://example.test/' });
    const { document } = dom.window;
    const context = { agentId: 'a', topicId: 't-split' };
    const history = [{ id: 'u1', role: 'user', content: 'hi' }, { id: 'm1', role: 'assistant', content: '答'.repeat(150) }];
    const meter = mountComposerContextPressure({
        button: document.querySelector('button'), composerCard: document.querySelector('div'),
        getSelectedItem: () => ({ type: 'agent', id: 'a', config: { contextTokenLimit: 10000 } }),
        getHistory: () => history, getTopicId: () => 't-split', getSettings: () => ({ enableContextCompaction: true }),
    });
    t.after(() => { meter.dispose(); dom.window.close(); });
    meter.openPopover();
    const send = (messageId, chunk) => meter.acceptPressureEvent({ type: 'data', messageId, context, chunk });
    const cells = () => [...document.querySelectorAll('.vcp-pressure-metric-value')].map(el => el.textContent);

    // 首帧只报 input（无 system 审计项）→ 固定底噪诚实显示未单独计量，有效历史仍给出含底噪 Token 读数
    send('m1', { usage: { input_tokens: 4000 } });
    assert.equal(cells()[1], '未单独计量');
    assert.match(cells()[2], /^4K \(含底噪 · 2条\)$/);

    // 紧接同批正文分片与尾帧 output-only usage 早于节流 setLiveStream 到达：不得双计流式正文
    const bodyText = '答'.repeat(150); // 100 est tokens
    send('m1', { choices: [{ index: 0, delta: { content: bodyText } }] });
    send('m1', { usage: { input_tokens: 4000 }, vcp_input_audit: { items: [
        { kind: 'system', tokensEstimate: 1500 }, { kind: 'message', tokensEstimate: 2500 },
    ] } });
    send('m1', { usage: { output_tokens: 120 } });
    meter.setLiveStream({ messageId: 'm1', context, text: bodyText });
    assert.equal(meter.getSnapshot().totalTokens, 4120);
    assert.equal(meter.getSnapshot().fixedTokens, 1500);
    assert.equal(cells()[1], '1.5K tokens');
    assert.equal(cells()[2], '2.6K (2条)');

    // Invalid-Case: estimated 尾帧或异消息 ID 的 output-only 帧绝不能篡改当前实报读数
    send('m1', { usage: { output_tokens: 999, estimated: true } });
    send('m-other', { usage: { output_tokens: 888 } });
    assert.equal(meter.getSnapshot().totalTokens, 4120);
});
