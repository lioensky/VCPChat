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
    assert.match(authority, /onSelectionChange/);
    assert.match(composition, /onLiveStreamPressure/);
    assert.match(surface, /onLiveStreamPressure/);
});
