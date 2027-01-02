import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

import { buildTimeline } from '../modules/ui-system/side-pane/modelTrajectoryModel.js';
import {
    buildToolViewerIndex,
    formatToolPayloadText,
    openToolRecordViewerModal
} from '../modules/ui-system/tool-record-viewer-modal.js';

function makeSampleItems() {
    const recs = [
        {
            id: 'turn-1',
            startedAt: Date.parse('2026-12-16T00:10:00Z'),
            request: { model: 'gemini-3-pro', messages: [{ role: 'user', content: 'q1' }] },
            response: {
                text: [
                    '<<<[ROLE_DIVIDE_USER]>>>',
                    '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                    '[本轮工具调用摘要:]',
                    'FileOperator 调用成功 (记录ID: tcr-1)；ToolCallRecordQuery 调用成功。',
                    '[本轮工具调用摘要结束]',
                    '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                    '<<<[END_ROLE_DIVIDE_USER]>>>',
                    '\n<<<[ROLE_DIVIDE_USER]>>>',
                    '<<<[VCP_TOOL_BATCH_START:b1]>>>',
                    '[本轮工具调用摘要:]',
                    'LinuxShellExecutor 调用失败 (记录ID: tcr-2)。',
                    '[本轮工具调用摘要结束]',
                    '<<<[VCP_TOOL_BATCH_END:b1]>>>',
                    '<<<[END_ROLE_DIVIDE_USER]>>>',
                    'done1'
                ].join('\n'),
                toolCalls: [
                    { kind: 'tool-call', toolCallId: 'call_a', toolName: 'vcptools', input: '{"tool_name":"FileOperator","filePath":"a.js"}' },
                    { kind: 'tool-call', toolCallId: 'call_b', toolName: 'vcptools', input: '{"tool_name":"ToolCallRecordQuery","id":"tcr-0"}' },
                    { kind: 'tool-call', toolCallId: 'call_c', toolName: 'vcptools', input: '{"tool_name":"LinuxShellExecutor","command":"ls"}' }
                ],
                toolCallBatchIndices: [0, 0, 1]
            }
        },
        {
            id: 'turn-2-prose-only',
            startedAt: Date.parse('2026-12-16T00:11:00Z'),
            request: { model: 'gemini-3-pro', messages: [{ role: 'user', content: 'q2' }] },
            response: { text: '纯文字回复，无工具' }
        },
        {
            id: 'turn-3',
            startedAt: Date.parse('2026-12-16T00:12:00Z'),
            request: { model: 'claude-4', messages: [{ role: 'user', content: 'q3' }] },
            response: {
                text: [
                    '<<<[ROLE_DIVIDE_USER]>>>',
                    '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                    '[本轮工具调用摘要:]',
                    'VSearch 调用成功 (记录ID: tcr-3)。',
                    '[本轮工具调用摘要结束]',
                    '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                    '<<<[END_ROLE_DIVIDE_USER]>>>',
                    'done3'
                ].join('\n'),
                toolCalls: [
                    { kind: 'tool-call', toolCallId: 'call_d', toolName: 'vcptools', input: '{"tool_name":"VSearch","query":"VCP"}' }
                ],
                toolCallBatchIndices: [0]
            }
        }
    ];
    return buildTimeline(recs);
}

test('formatToolPayloadText extracts MCP text blocks cleanly and supports raw JSON mode', () => {
    const mcp = { content: [{ type: 'text', text: '第一行\n第二行' }] };
    assert.equal(formatToolPayloadText(mcp), '第一行\n第二行');
    assert.match(formatToolPayloadText(mcp, { rawJson: true }), /"content": \[/);
    assert.equal(formatToolPayloadText('{"k":1}'), '{\n  "k": 1\n}');
});

test('buildToolViewerIndex indexes tool turns across rounds and skips prose-only turns', () => {
    const items = makeSampleItems();
    const index = buildToolViewerIndex(items);
    assert.equal(index.turns.length, 2);
    assert.equal(index.entries.length, 4);
    assert.deepEqual(
        index.entries.map(e => [e.itemKey, e.roundIndex, e.toolName, e.tcrId]),
        [
            ['turn-1', 1, 'FileOperator', 'tcr-1'],
            ['turn-1', 1, 'ToolCallRecordQuery', null],
            ['turn-1', 2, 'LinuxShellExecutor', 'tcr-2'],
            ['turn-3', 1, 'VSearch', 'tcr-3']
        ]
    );
    assert.match(index.entries[0].localInputText, /"filePath": "a\.js"/);
});

test('openToolRecordViewerModal navigates turns/rounds/tools, searches, switches layout, degrades gracefully, and does not acquire blocking overlay', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    let acquireCalls = 0;
    win.topTabManager = {
        async acquireOverlay() {
            acquireCalls += 1;
        },
        releaseOverlay() {}
    };

    const fetchCalls = [];
    const items = makeSampleItems();
    const viewer = openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        sessionKey: 'nova__t1',
        win,
        doc,
        fetchRecords: async ({ ids, forceRefresh }) => {
            fetchCalls.push({ ids, forceRefresh });
            if (ids.includes('tcr-1') || ids.includes('tcr-2')) {
                return {
                    records: {
                        'tcr-1': {
                            id: 'tcr-1',
                            toolName: 'FileOperator',
                            status: 'success',
                            success: true,
                            durationMs: 42,
                            callContent: { command: 'ReadFile', filePath: 'a.js' },
                            returnContent: { content: [{ type: 'text', text: '完整文件内容 hello world' }] }
                        },
                        'tcr-2': {
                            id: 'tcr-2',
                            toolName: 'LinuxShellExecutor',
                            status: 'error',
                            success: false,
                            durationMs: 90,
                            callContent: { command: 'ls' },
                            returnContent: 'permission denied'
                        }
                    },
                    missingIds: [],
                    authStatus: 'ok',
                    errorMessage: ''
                };
            }
            return {
                records: {},
                missingIds: ids,
                authStatus: 'no-credentials',
                errorMessage: '未配置面板凭据'
            };
        }
    });

    await new Promise(r => setTimeout(r, 15));
    // 同轮只拉当前选择项
    assert.equal(fetchCalls.length, 1);
    assert.deepEqual(fetchCalls[0].ids, ['tcr-1']);

    const preText = () => [...doc.querySelectorAll('.tcr-viewer-pre')].map(el => el.textContent);
    assert.match(preText()[0], /"command": "ReadFile"/);
    assert.match(preText()[1], /完整文件内容 hello world/);

    // 页内搜索高亮
    const searchInput = doc.querySelector('.tcr-viewer-search-input');
    searchInput.value = 'hello';
    searchInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.equal(doc.querySelectorAll('.tcr-viewer-mark').length, 1);

    // 布局与原始 JSON 切换
    doc.querySelector('[data-tcr-layout="output"]').click();
    assert.equal(doc.querySelector('.tcr-viewer-shell').dataset.layout, 'output');
    doc.querySelector('[data-tcr-action="toggle-raw"]').click();
    assert.match(preText()[1], /"content": \[/);

    // 下一个工具 -> ToolCallRecordQuery（无 tcrId，本地入参+摘要降级）
    doc.querySelector('[data-tcr-nav="next-tool"]').click();
    assert.equal(viewer.getActiveEntry().toolName, 'ToolCallRecordQuery');
    assert.match(preText()[0], /"tool_name": "ToolCallRecordQuery"/);
    assert.match(preText()[1], /ToolCallRecordQuery 调用成功/);

    // 点击左轨 Round 2 步骤 -> LinuxShellExecutor (命中 turn-1 已预取缓存，0 额外请求)
    const r2Step = doc.querySelector('[data-tcr-step-index="2"]');
    assert.ok(r2Step);
    r2Step.click();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(viewer.getActiveEntry().toolName, 'LinuxShellExecutor');
    assert.match(preText()[1], /permission denied/);
    assert.deepEqual(fetchCalls[1].ids, ['tcr-2']);

    // 下一主轮 -> turn-3 (触发新轮拉取，遇到 no-credentials 优雅降级并展示状态栏)
    doc.querySelector('[data-tcr-nav="next-turn"]').click();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(viewer.getActiveEntry().toolName, 'VSearch');
    assert.equal(doc.querySelector('.tcr-viewer-status-banner').hidden, false);
    assert.match(doc.querySelector('.tcr-viewer-status-banner').textContent, /未配置面板凭据/);
    assert.match(preText()[0], /"query": "VCP"/);

    viewer.close();
    assert.equal(doc.querySelector('.tcr-viewer-scope'), null);
    assert.equal(acquireCalls, 0);
    dom.window.close();
});

test('CSS uses only defined tokens and non-modal floating window supports copy label feedback', async () => {
    const { readFileSync } = await import('node:fs');
    const tokensText = readFileSync(new URL('../styles/ui-system/tokens.css', import.meta.url), 'utf8');
    const cssText = readFileSync(new URL('../styles/ui-system/tool-record-viewer.css', import.meta.url), 'utf8');
    const referencedTokens = [...cssText.matchAll(/var\((--[a-zA-Z0-9_-]+)/g)].map(m => m[1]);
    assert.ok(referencedTokens.length > 0);
    for (const token of referencedTokens) {
        const definedInTokens = tokensText.includes(`${token}:`);
        const definedLocally = token.startsWith('--tcr-') && cssText.includes(`${token}:`);
        assert.equal(definedInTokens || definedLocally, true, `CSS token ${token} must exist in tokens.css or local component scope`);
    }

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const items = makeSampleItems();

    let closedCount = 0;
    openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc,
        onClose: () => { closedCount += 1; }
    });
    const scope = doc.querySelector('.tcr-viewer-scope');
    assert.ok(scope.classList.contains('modal-floating-nonmodal'));
    assert.ok(doc.querySelector('.tcr-viewer-window[role="dialog"][aria-modal="false"]'));

    // 点击复制按钮在存在 label class 时正常切换文案
    const copyInputBtn = doc.querySelector('[data-pane="input"] .tcr-viewer-btn');
    let copied = '';
    win.navigator.clipboard = { writeText: async (txt) => { copied = txt; } };
    copyInputBtn.click();
    await new Promise(r => setTimeout(r, 10));
    assert.match(copied, /"filePath": "a\.js"/);
    assert.equal(copyInputBtn.querySelector('.tcr-viewer-btn-label')?.textContent, '已复制');

    doc.querySelector('.tcr-viewer-close-btn').click();
    assert.equal(closedCount, 1);
    assert.equal(doc.querySelector('.tcr-viewer-scope'), null);
    dom.window.close();
});

test('openToolRecordViewerModal keeps per-turn loading/banner isolated, restores copy label on rapid clicks, and hides [hidden] flex controls in CSS', async () => {
    const { readFileSync } = await import('node:fs');
    const cssText = readFileSync(new URL('../styles/ui-system/tool-record-viewer.css', import.meta.url), 'utf8');
    assert.match(cssText, /\.tcr-viewer-chip\[hidden\]/);
    assert.match(cssText, /\.tcr-viewer-btn\[hidden\]/);

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const items = makeSampleItems();

    let resolveTurn1;
    let resolveTurn3;
    const viewer = openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc,
        fetchRecords: ({ ids }) => new Promise(resolve => {
            if (ids.includes('tcr-1')) resolveTurn1 = resolve;
            else resolveTurn3 = resolve;
        })
    });

    // 快速切换至 turn-3，再让 turn-1 先返回，turn-3 仍应保持加载状态且 turn-3 报错不会串到 turn-1
    doc.querySelector('[data-tcr-nav="next-turn"]').click();
    resolveTurn1({ records: { 'tcr-1': { id: 'tcr-1', toolName: 'FileOperator', success: true, callContent: {}, returnContent: 'ok' } }, missingIds: ['tcr-2'], authStatus: 'ok' });
    await new Promise(r => setTimeout(r, 10));
    assert.match(doc.querySelector('.tcr-viewer-titlebar').textContent, /拉取详情中/);

    resolveTurn3({ records: {}, missingIds: ['tcr-3'], authStatus: 'no-credentials', errorMessage: 'turn3未配置凭据' });
    await new Promise(r => setTimeout(r, 10));
    assert.equal(doc.querySelector('.tcr-viewer-status-banner').hidden, false);
    assert.match(doc.querySelector('.tcr-viewer-status-banner').textContent, /turn3未配置凭据/);

    // 切回 turn-1 的 tcr-1（已有完整记录），横幅不应再显示 turn-3 的报错
    doc.querySelector('[data-tcr-nav="prev-turn"]').click();
    assert.equal(doc.querySelector('.tcr-viewer-status-banner').hidden, true);

    // 连续快速两次点击复制按钮，1250ms 后仍应准确恢复原始文案「复制输入」
    const copyInputBtn = doc.querySelector('[data-pane="input"] .tcr-viewer-btn');
    win.navigator.clipboard = { writeText: async () => {} };
    copyInputBtn.click();
    await new Promise(r => setTimeout(r, 20));
    copyInputBtn.click();
    await new Promise(r => setTimeout(r, 1250));
    assert.equal(copyInputBtn.querySelector('.tcr-viewer-btn-label')?.textContent, '复制输入');

    viewer.close();
    dom.window.close();
});

test('buildToolViewerIndex keeps unpaired Round-1 silent archery calls in Round-1 order and resolves real vcptools name', () => {
    const items = buildTimeline([{
        id: 'turn-archery-order',
        startedAt: Date.parse('2026-12-16T08:00:00Z'),
        request: { model: 'gemini-3-pro', messages: [{ role: 'user', content: 'q' }] },
        response: {
            text: [
                '<<<[ROLE_DIVIDE_USER]>>>',
                '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                '[本轮工具调用摘要:]',
                'FileOperator 调用成功 (记录ID: tcr-r1)。',
                '[本轮工具调用摘要结束]',
                '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                '<<<[END_ROLE_DIVIDE_USER]>>>',
                '\n<<<[ROLE_DIVIDE_USER]>>>',
                '<<<[VCP_TOOL_BATCH_START:b1]>>>',
                '[本轮工具调用摘要:]',
                'LinuxShellExecutor 调用成功 (记录ID: tcr-r2)。',
                '[本轮工具调用摘要结束]',
                '<<<[VCP_TOOL_BATCH_END:b1]>>>',
                '<<<[END_ROLE_DIVIDE_USER]>>>',
                'done'
            ].join('\n'),
            toolCalls: [
                { kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"tool_name":"FileOperator"}' },
                { kind: 'tool-call', toolCallId: 'c_silent', toolName: 'vcptools', input: '{"tool_name":"DailyNote","archery":"no_reply"}' },
                { kind: 'tool-call', toolCallId: 'c2', toolName: 'vcptools', input: '{"tool_name":"LinuxShellExecutor"}' }
            ],
            toolCallBatchIndices: [0, 0, 1]
        }
    }]);

    const index = buildToolViewerIndex(items);
    assert.deepEqual(
        index.entries.map(e => [e.roundIndex, e.toolName, e.pendingCallOnly]),
        [
            [1, 'FileOperator', false],
            [1, 'DailyNote', true],
            [2, 'LinuxShellExecutor', false]
        ]
    );
});

test('formatToolPayloadText unlocks untruncated results[].output while preserving non-shell results objects', () => {
    const shellResult = {
        status: 'success',
        content: [{ type: 'text', text: '前100行...\n... 输出已截断（显示 100/229 行）' }],
        output: '前100行...',
        results: [{
            hostId: 'laptop',
            success: true,
            exitCode: 0,
            durationMs: 12,
            output: 'line1\n=== list.css 160-205 ===\nline229'
        }]
    };
    const extracted = formatToolPayloadText(shellResult);
    assert.match(extracted, /\[laptop \| 成功 \| exit: 0 \| 12ms\]/);
    assert.match(extracted, /=== list\.css 160-205 ===/);
    assert.doesNotMatch(extracted, /输出已截断/);
    assert.match(formatToolPayloadText(shellResult, { rawJson: true }), /"content": \[/);

    // 非 shell 的 results 数组（无 output/stdout 字段）不应误按终端格式展开
    const searchResult = { results: [{ title: 'doc1', url: 'https://example.com' }] };
    assert.match(formatToolPayloadText(searchResult), /"title": "doc1"/);
});

test('splitTextIntoChunks splits 229 lines and huge single-line text cleanly, and modal expands chunks, copies full text, and auto-expands on search', async () => {
    const { splitTextIntoChunks } = await import('../modules/ui-system/tool-record-viewer-modal.js');
    const lines229 = Array.from({ length: 229 }, (_, i) => `row-${i + 1}: payload`).join('\n');
    const split229 = splitTextIntoChunks(lines229);
    assert.equal(split229.totalLines, 229);
    assert.equal(split229.chunks.length, 2);
    assert.equal(split229.chunks[0].endLine, 150);
    assert.equal(split229.chunks[1].startLine, 151);
    assert.equal(split229.chunks[1].endLine, 229);

    const hugeOneLine = 'Z'.repeat(60_000);
    const splitHuge = splitTextIntoChunks(hugeOneLine);
    assert.equal(splitHuge.chunks.length, 3);
    assert.equal(splitHuge.chunks[0].partialLongLine, true);

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const items = makeSampleItems();

    const viewer = openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc,
        fetchRecords: async () => ({
            records: {
                'tcr-1': {
                    id: 'tcr-1',
                    toolName: 'LinuxShellExecutor',
                    success: true,
                    callContent: { command: 'cat a && sed b' },
                    returnContent: {
                        content: [{ type: 'text', text: 'truncated 100/229' }],
                        results: [{ hostId: 'laptop', success: true, exitCode: 0, output: lines229 }]
                    }
                }
            },
            missingIds: [],
            authStatus: 'ok'
        })
    });

    await new Promise(r => setTimeout(r, 15));

    // 首屏仅渲染第 1 块（150 行 + 1 行 host header = 151 行 -> 150 行第 1 块 + 80 行第 2 块）
    const outPane = doc.querySelector('[data-pane="output"]');
    const chunkBar = outPane.querySelector('.tcr-viewer-chunk-bar');
    assert.equal(chunkBar.hidden, false);
    assert.equal(outPane.querySelectorAll('.tcr-viewer-pre').length, 1);
    assert.match(chunkBar.textContent, /已显示 150 \/ 230 行/);

    // 折叠状态下点击「复制输出」，仍必须复制完整的 230 行全文
    let copied = '';
    win.navigator.clipboard = { writeText: async (txt) => { copied = txt; } };
    outPane.querySelector('.tcr-viewer-pane-head .tcr-viewer-btn').click();
    await new Promise(r => setTimeout(r, 10));
    assert.match(copied, /row-229: payload/);

    // 搜索仅存在于第 2 块的 row-215：命中后自动追加第 2 块并高亮
    const searchInput = doc.querySelector('.tcr-viewer-search-input');
    searchInput.value = 'row-215';
    searchInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.equal(doc.querySelector('.tcr-viewer-search-wrap .tcr-viewer-chip').textContent, '1/1');
    assert.equal(outPane.querySelectorAll('.tcr-viewer-pre').length, 2);
    assert.equal(chunkBar.hidden, true);
    assert.equal(doc.querySelector('.tcr-viewer-mark.is-current')?.textContent, 'row-215');

    viewer.close();
    dom.window.close();
});

test('splitTextIntoChunks ignores trailing newline phantom chunk and manual +100 / show-all buttons append chunks cleanly', async () => {
    const { splitTextIntoChunks } = await import('../modules/ui-system/tool-record-viewer-modal.js');
    const exact150WithNl = `${Array.from({ length: 150 }, (_, i) => `l-${i + 1}`).join('\n')}\n`;
    const sp150 = splitTextIntoChunks(exact150WithNl);
    assert.equal(sp150.totalLines, 150);
    assert.equal(sp150.chunks.length, 1);

    const errHost = {
        results: [{ hostId: 'pi5plus4', success: false, exitCode: 255, error: 'ssh connection refused' }]
    };
    assert.match(formatToolPayloadText(errHost), /\[pi5plus4 \| 失败 \| exit: 255\][\s\S]*ssh connection refused/);

    const lines360 = Array.from({ length: 360 }, (_, i) => `item-${i + 1}`).join('\n');
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const viewer = openToolRecordViewerModal({
        items: makeSampleItems(),
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc,
        fetchRecords: async () => ({
            records: {
                'tcr-1': {
                    id: 'tcr-1',
                    toolName: 'LinuxShellExecutor',
                    success: true,
                    callContent: { command: 'seq 360' },
                    returnContent: { results: [{ hostId: 'laptop', success: true, exitCode: 0, output: lines360 }] }
                }
            },
            missingIds: [],
            authStatus: 'ok'
        })
    });

    await new Promise(r => setTimeout(r, 15));
    const outPane = doc.querySelector('[data-pane="output"]');
    assert.equal(outPane.querySelectorAll('.tcr-viewer-pre').length, 1);
    const firstPre = outPane.querySelector('.tcr-viewer-pre');

    // 点击 +100 行：原第 1 块 DOM 节点应原封不动保留，仅尾部追加第 2 块
    outPane.querySelector('[data-tcr-chunk-action="more-output"]').click();
    assert.equal(outPane.querySelectorAll('.tcr-viewer-pre').length, 2);
    assert.equal(outPane.querySelector('.tcr-viewer-pre'), firstPre);

    // 点击显示全部：一次性追加剩余全部块并隐藏底栏
    outPane.querySelector('[data-tcr-chunk-action="all-output"]').click();
    assert.equal(outPane.querySelectorAll('.tcr-viewer-pre').length, 4);
    assert.equal(outPane.querySelector('.tcr-viewer-chunk-bar').hidden, true);

    viewer.close();
    dom.window.close();
});

test('formatToolPayloadText extracts top-level content-block arrays and search does not highlight placeholder text', () => {
    const directArr = [{ type: 'text', text: '[错误] 执行错误: demo' }];
    assert.equal(formatToolPayloadText(directArr), '[错误] 执行错误: demo');
    assert.match(formatToolPayloadText(directArr, { rawJson: true }), /"type": "text"/);

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const items = buildTimeline([{
        id: 'turn-empty-in',
        startedAt: Date.parse('2026-12-16T09:00:00Z'),
        request: { model: 'm', messages: [{ role: 'user', content: 'q' }] },
        response: {
            text: [
                '<<<[ROLE_DIVIDE_USER]>>>',
                '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                '[本轮工具调用摘要:]',
                'Demo 调用成功。',
                '[本轮工具调用摘要结束]',
                '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                '<<<[END_ROLE_DIVIDE_USER]>>>',
                'done'
            ].join('\n'),
            toolCalls: [],
            toolCallBatchIndices: []
        }
    }]);
    const viewer = openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-empty-in:0',
        initialRowKey: 'tool-result:0',
        win,
        doc
    });
    const searchInput = doc.querySelector('.tcr-viewer-search-input');
    searchInput.value = '入参';
    searchInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    // 占位文案「（本次调用未记录本地入参）」不应被高亮为命中
    assert.equal(doc.querySelectorAll('[data-pane="input"] .tcr-viewer-mark').length, 0);
    viewer.close();
    dom.window.close();
});

test('formatHostHeader infers failure/timeout from non-zero exitCode and status even when success is omitted', () => {
    const res = formatToolPayloadText({
        results: [{ hostId: 'laptop', status: 'completed', exitCode: 1, durationMs: 39, output: '' }]
    });
    assert.equal(res, '[laptop | 失败 | exit: 1 | 39ms]\n（无输出）');

    const stderrOnly = formatToolPayloadText({
        results: [{ hostId: 'pi5plus4', exitCode: 127, stderr: 'command not found' }]
    });
    assert.match(stderrOnly, /\[pi5plus4 \| 失败 \| exit: 127\][\s\S]*command not found/);
});

test('openToolRecordViewerModal falls back to errorText when returnContent is empty string and navigates matches via Enter', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const items = makeSampleItems();
    const viewer = openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc,
        fetchRecords: async () => ({
            records: {
                'tcr-1': {
                    id: 'tcr-1',
                    toolName: 'FileOperator',
                    success: false,
                    callContent: { command: 'ReadFile', note: 'errMatch' },
                    returnContent: '',
                    errorText: 'errMatch: access denied'
                }
            },
            missingIds: [],
            authStatus: 'ok'
        })
    });

    await new Promise(r => setTimeout(r, 15));
    assert.match(doc.querySelector('[data-pane="output"] .tcr-viewer-pre')?.textContent || '', /access denied/);

    const searchInput = doc.querySelector('.tcr-viewer-search-input');
    searchInput.value = 'errMatch';
    searchInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.equal(doc.querySelector('.tcr-viewer-search-wrap .tcr-viewer-chip').textContent, '1/2');

    searchInput.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert.equal(doc.querySelector('.tcr-viewer-search-wrap .tcr-viewer-chip').textContent, '2/2');

    viewer.close();
    dom.window.close();
});

test('openToolRecordViewerModal supports drag, resize, split divider, wrap toggle, persistence and polite Escape close', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    win.innerWidth = 1280;
    win.innerHeight = 860;

    const ptr = (type, clientX, clientY) => {
        const ev = new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 });
        return ev;
    };

    openToolRecordViewerModal({
        items: makeSampleItems(),
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc
    });

    const readVar = (name) => {
        const text = doc.querySelector('style[data-tcr-runtime-vars]')?.textContent || '';
        const match = text.match(new RegExp(`${name}:\\s*([^;]+);`));
        return match ? match[1].trim() : '';
    };

    const shell = doc.querySelector('.tcr-viewer-window');
    const titleBar = doc.querySelector('.tcr-viewer-titlebar');
    const resizeHandle = doc.querySelector('.tcr-viewer-resize-handle');
    const splitDivider = doc.querySelector('.tcr-viewer-split-resizer');
    const wrapOutputBtn = doc.querySelector('[data-tcr-wrap="output"]');
    const outputPane = doc.querySelector('[data-pane="output"]');

    // 行数与字节数显示
    assert.match(doc.querySelector('[data-pane="input"] .tcr-viewer-pane-meta').textContent, /行/);

    // 标题栏拖拽移动并持久化（点击按钮时不触发拖拽）
    const initLeft = parseInt(readVar('--tcr-win-left'), 10);
    const initTop = parseInt(readVar('--tcr-win-top'), 10);
    doc.querySelector('[data-tcr-action="toggle-raw"]').dispatchEvent(ptr('pointerdown', initLeft + 10, initTop + 10));
    assert.equal(shell.classList.contains('is-floating-dragging'), false);

    titleBar.dispatchEvent(ptr('pointerdown', 300, 100));
    assert.equal(shell.classList.contains('is-floating-dragging'), true);
    doc.dispatchEvent(ptr('pointermove', 340, 120));
    doc.dispatchEvent(ptr('pointerup', 340, 120));
    assert.equal(shell.classList.contains('is-floating-dragging'), false);
    assert.equal(parseInt(readVar('--tcr-win-left'), 10), initLeft + 40);
    assert.equal(parseInt(readVar('--tcr-win-top'), 10), initTop + 20);

    // 窗口失焦(blur)也应安全结束拖拽
    titleBar.dispatchEvent(ptr('pointerdown', 340, 120));
    assert.equal(shell.classList.contains('is-floating-dragging'), true);
    win.dispatchEvent(new win.Event('blur'));
    assert.equal(shell.classList.contains('is-floating-dragging'), false);

    // 右下角缩放（缩小至 compact <= 680 时触发紧凑模式并隐藏分隔条）
    const initW = parseInt(readVar('--tcr-win-width'), 10);
    const initH = parseInt(readVar('--tcr-win-height'), 10);
    resizeHandle.dispatchEvent(ptr('pointerdown', initLeft + initW, initTop + initH));
    assert.equal(shell.classList.contains('is-floating-resizing'), true);
    doc.dispatchEvent(ptr('pointermove', initLeft + 560, initTop + 500));
    doc.dispatchEvent(ptr('pointerup', initLeft + 560, initTop + 500));
    assert.equal(shell.classList.contains('is-floating-resizing'), false);
    assert.equal(parseInt(readVar('--tcr-win-width'), 10), 560);
    assert.equal(parseInt(readVar('--tcr-win-height'), 10), 500);
    assert.equal(shell.dataset.compact, 'true');
    assert.equal(splitDivider.hidden, true);

    // 拉宽到 940x780（扣除 224px 步骤流后有效内容宽度 716 > 680），分隔条恢复且可拖动/双击重置
    resizeHandle.dispatchEvent(ptr('pointerdown', 560, 500));
    doc.dispatchEvent(ptr('pointermove', 940, 780));
    doc.dispatchEvent(ptr('pointerup', 940, 780));
    assert.equal(shell.dataset.compact, 'false');
    assert.equal(splitDivider.hidden, false);

    splitDivider.dispatchEvent(ptr('pointerdown', 450, 300));
    doc.dispatchEvent(ptr('pointermove', 540, 300));
    doc.dispatchEvent(ptr('pointerup', 540, 300));
    assert.notEqual(readVar('--tcr-split-left'), '50.00fr');

    splitDivider.dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
    assert.equal(readVar('--tcr-split-left'), '50.00fr');
    assert.equal(readVar('--tcr-split-right'), '50.00fr');

    // Wrap 换行开关切换与记忆
    assert.equal(outputPane.dataset.wrap, 'true');
    wrapOutputBtn.click();
    assert.equal(outputPane.dataset.wrap, 'false');
    assert.equal(wrapOutputBtn.getAttribute('aria-pressed'), 'false');

    // 验证多浮窗叠放时能自动置顶（不超过 1489 以让位 1500 Toast）
    const otherFloating = doc.createElement('div');
    otherFloating.className = 'modal-floating-nonmodal active';
    otherFloating.style.zIndex = '1422';
    doc.body.appendChild(otherFloating);
    shell.dispatchEvent(ptr('pointerdown', 400, 300));
    assert.equal(readVar('--tcr-z-index'), '1423');
    otherFloating.remove();

    // Escape 当上方有阻塞弹出层时不关闭，否则关闭
    const blocker = doc.createElement('div');
    blocker.className = 'vcp-ui-modal-overlay';
    doc.body.appendChild(blocker);
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.ok(doc.querySelector('.tcr-viewer-scope'));
    blocker.remove();

    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(doc.querySelector('.tcr-viewer-scope'), null);

    // 重开后恢复位置、尺寸与换行状态，且小视口自动钳制
    win.innerWidth = 700;
    win.innerHeight = 520;
    const reopened = openToolRecordViewerModal({
        items: makeSampleItems(),
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc
    });
    assert.equal(parseInt(readVar('--tcr-win-width'), 10), 684);
    assert.equal(parseInt(readVar('--tcr-win-height'), 10), 504);
    assert.equal(doc.querySelector('[data-pane="output"]').dataset.wrap, 'false');

    reopened.close();
    dom.window.close();
});

test('openToolRecordViewerModal supports independent Ctrl+wheel font zoom, threshold, reset and persistence', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;

    let windowWheelReached = 0;
    win.addEventListener('wheel', () => { windowWheelReached += 1; });

    const wheel = (deltaY, { ctrlKey = true, deltaMode = 0 } = {}) =>
        new win.WheelEvent('wheel', { bubbles: true, cancelable: true, deltaY, ctrlKey, deltaMode });

    const viewer = openToolRecordViewerModal({
        items: makeSampleItems(),
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc
    });

    const readVar = (name) => {
        const text = doc.querySelector('style[data-tcr-runtime-vars]')?.textContent || '';
        const match = text.match(new RegExp(`${name}:\\s*([^;]+);`));
        return match ? match[1].trim() : '';
    };

    const inputBody = doc.querySelector('[data-pane="input"] .tcr-viewer-pane-body');
    const outputBody = doc.querySelector('[data-pane="output"] .tcr-viewer-pane-body');
    const inputReset = doc.querySelector('[data-tcr-font-reset="input"]');
    const outputReset = doc.querySelector('[data-tcr-font-reset="output"]');

    assert.equal(readVar('--tcr-input-font-size'), '12px');
    assert.equal(readVar('--tcr-output-font-size'), '12px');
    assert.equal(inputReset.hidden, true);
    assert.equal(outputReset.hidden, true);

    // 未按 Ctrl 的普通滚轮不缩放也不拦截
    outputBody.dispatchEvent(wheel(-120, { ctrlKey: false }));
    assert.equal(readVar('--tcr-output-font-size'), '12px');
    assert.equal(windowWheelReached, 1);

    // 触控板微颤 deltaY=-25 先不跳，累加到 -50 时放大 1px 且不冒泡到 window
    outputBody.dispatchEvent(wheel(-25));
    assert.equal(readVar('--tcr-output-font-size'), '12px');
    outputBody.dispatchEvent(wheel(-25));
    assert.equal(readVar('--tcr-output-font-size'), '13px');
    assert.equal(outputReset.hidden, false);
    assert.equal(outputReset.textContent, '13px');
    assert.equal(readVar('--tcr-input-font-size'), '12px');
    assert.equal(inputReset.hidden, true);
    assert.equal(windowWheelReached, 1);

    // 继续独立放大输出栏两格（每次滚轮一格稳步跳 1px），独立缩小输入栏一格
    outputBody.dispatchEvent(wheel(-100));
    outputBody.dispatchEvent(wheel(-100));
    assert.equal(readVar('--tcr-output-font-size'), '15px');
    assert.equal(outputReset.textContent, '15px');
    inputBody.dispatchEvent(wheel(60));
    assert.equal(readVar('--tcr-input-font-size'), '11px');
    assert.equal(inputReset.hidden, false);
    assert.equal(inputReset.textContent, '11px');

    // Ctrl+0 悬停在输入栏时只复位输入栏，输出栏保持 15px
    doc.querySelector('[data-pane="input"]').dispatchEvent(new win.MouseEvent('pointerenter', { bubbles: true }));
    doc.dispatchEvent(new win.KeyboardEvent('keydown', { key: '0', code: 'Digit0', ctrlKey: true, bubbles: true, cancelable: true }));
    assert.equal(readVar('--tcr-input-font-size'), '12px');
    assert.equal(inputReset.hidden, true);
    assert.equal(readVar('--tcr-output-font-size'), '15px');

    // 上下限钳制（10..24px）
    for (let i = 0; i < 12; i += 1) outputBody.dispatchEvent(wheel(-120));
    assert.equal(readVar('--tcr-output-font-size'), '24px');
    for (let i = 0; i < 20; i += 1) inputBody.dispatchEvent(wheel(120));
    assert.equal(readVar('--tcr-input-font-size'), '10px');

    viewer.close();

    // 重开后独立恢复两栏持久化字号，点击胶囊复位
    const reopened = openToolRecordViewerModal({
        items: makeSampleItems(),
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc
    });
    assert.equal(readVar('--tcr-input-font-size'), '10px');
    assert.equal(readVar('--tcr-output-font-size'), '24px');
    doc.querySelector('[data-tcr-font-reset="output"]').click();
    assert.equal(readVar('--tcr-output-font-size'), '12px');
    assert.equal(doc.querySelector('[data-tcr-font-reset="output"]').hidden, true);
    assert.equal(readVar('--tcr-input-font-size'), '10px');

    reopened.close();
    dom.window.close();
});

test('Stage 2.5 removes redundant highlights bar, applies hljs JSON syntax colors compatible with search, supports rail resize & viewMode=message', async () => {
    const { readFileSync } = await import('node:fs');
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const hljs = require('../vendor/highlight.min.js');
    const cssText = readFileSync(new URL('../styles/ui-system/tool-record-viewer.css', import.meta.url), 'utf8');
    assert.match(cssText, /\.tcr-viewer-rail-list:where\([^)]+\)\s*\{[^}]*scrollbar-width:\s*none/u);
    assert.match(cssText, /\.tcr-viewer-rail-list:where\([^)]+\)::-webkit-scrollbar\s*\{\s*display:\s*none/u);

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const items = makeSampleItems();

    let resolveRemote;
    const viewer = openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc,
        hljs,
        fetchRecords: () => new Promise(resolve => { resolveRemote = resolve; })
    });

    // 已移除重复的参数速览框
    assert.equal(doc.querySelector('.tcr-viewer-highlights'), null);
    assert.equal(doc.querySelector('.tcr-viewer-rail').hidden, false);
    assert.deepEqual(
        [...doc.querySelectorAll('.tcr-viewer-rail-divider')].map(d => d.textContent),
        ['R1', 'R2']
    );
    assert.equal(doc.querySelector('.tcr-viewer-nav-group').hidden, false);

    // 输入区本地 JSON 直接带 hljs 语法高亮 span
    const inputPre = doc.querySelector('[data-pane="input"] .tcr-viewer-pre');
    assert.equal(inputPre.classList.contains('hljs'), true);
    assert.ok(inputPre.querySelector('.hljs-attr'));
    assert.ok(inputPre.querySelector('.hljs-string'));

    // 远端回包后左轨短摘要实时升级，且跨 hljs span 搜索计数与 <mark> 高亮一致
    resolveRemote({
        records: {
            'tcr-1': {
                id: 'tcr-1',
                toolName: 'FileOperator',
                success: true,
                callContent: { tool_name: 'FileOperator', arguments: { command: 'ReadFile', filePath: '/proj/src/remote-target.js', lines: '10-20' } },
                returnContent: 'line10'
            }
        },
        missingIds: [],
        authStatus: 'ok'
    });
    await new Promise(r => setTimeout(r, 15));
    assert.match(doc.querySelector('[data-tcr-step-index="0"] .tcr-viewer-rail-sub')?.textContent || '', /remote-target\.js/);

    const searchInput = doc.querySelector('.tcr-viewer-search-input');
    searchInput.value = 'remote-target.js';
    searchInput.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.equal(doc.querySelector('.tcr-viewer-search-wrap .tcr-viewer-chip').textContent, '1/1');
    assert.equal(doc.querySelectorAll('[data-pane="input"] .tcr-viewer-mark').length, 1);
    assert.ok(doc.querySelector('[data-pane="input"] .hljs-string .tcr-viewer-mark.is-current'));

    const readVar = (name) => {
        const text = doc.querySelector('style[data-tcr-runtime-vars]')?.textContent || '';
        const match = text.match(new RegExp(`${name}:\\s*([^;]+);`));
        return match ? match[1].trim() : '';
    };

    // 拖动左侧步骤流竖线调节宽度并持久化，双击复位 224px
    const railEl = doc.querySelector('.tcr-viewer-rail');
    const railResizer = doc.querySelector('.tcr-viewer-rail-resizer');
    const ptr = (type, x, y) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
    assert.equal(readVar('--tcr-rail-width'), '224px');
    railResizer.dispatchEvent(ptr('pointerdown', 224, 300));
    doc.dispatchEvent(ptr('pointermove', 310, 300));
    doc.dispatchEvent(ptr('pointerup', 310, 300));
    assert.equal(readVar('--tcr-rail-width'), '310px');
    assert.equal(win.localStorage.getItem('vcp.toolRecordViewer.railWidth.v1'), '310');

    // 将整个窗拉窄到最小极限后再显式展开步骤流，步骤流保持展开且实际宽度钳制在 160px 保护正文，同时绝不改写 310px 宽度记忆
    const resizeHandle = doc.querySelector('.tcr-viewer-resize-handle');
    resizeHandle.dispatchEvent(ptr('pointerdown', 1040, 720));
    doc.dispatchEvent(ptr('pointermove', 460, 500));
    doc.dispatchEvent(ptr('pointerup', 460, 500));
    doc.querySelector('[data-tcr-action="toggle-rail"]').click();
    assert.equal(railEl.hidden, false);
    assert.equal(readVar('--tcr-rail-width'), '160px');
    assert.equal(win.localStorage.getItem('vcp.toolRecordViewer.railWidth.v1'), '310');
    resizeHandle.dispatchEvent(ptr('pointerdown', 460, 500));
    doc.dispatchEvent(ptr('pointermove', 1040, 720));
    doc.dispatchEvent(ptr('pointerup', 1040, 720));
    assert.equal(readVar('--tcr-rail-width'), '310px');

    // 重新打开弹窗时，上次拖好的 310px 宽度与几何尺寸仍保留；双击竖线可复位 224px
    viewer.close();
    const reopenedForWidth = openToolRecordViewerModal({ items, initialItemKey: 'turn-1', initialRowKey: 'tool-result:0', win, doc, hljs });
    assert.equal(readVar('--tcr-rail-width'), '310px');
    doc.querySelector('.tcr-viewer-rail-resizer').dispatchEvent(new win.MouseEvent('dblclick', { bubbles: true }));
    assert.equal(readVar('--tcr-rail-width'), '224px');
    assert.equal(win.localStorage.getItem('vcp.toolRecordViewer.railWidth.v1'), '224');
    reopenedForWidth.close();

    // 清除显式偏好后，验证 viewMode = 'message' 时彻底隐去 Round 分割线与主轮次导航栏，且单步默认自动收起
    win.localStorage.removeItem('vcp.toolRecordViewer.railOpen.v1');
    const msgViewer = openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        viewMode: 'message',
        win,
        doc
    });
    assert.equal(doc.querySelectorAll('.tcr-viewer-rail-divider').length, 0);
    assert.equal(doc.querySelector('.tcr-viewer-nav-group').hidden, true);
    // 单条消息仅 1 步（turn-3）时自动收起左轨让位正文，且不污染用户显式偏好
    doc.querySelector('[data-tcr-nav="next-tool"]').click();
    doc.querySelector('[data-tcr-nav="next-tool"]').click();
    doc.querySelector('[data-tcr-nav="next-tool"]').click();
    assert.equal(msgViewer.getActiveEntry().itemKey, 'turn-3');
    assert.equal(doc.querySelector('.tcr-viewer-rail').hidden, true);

    msgViewer.close();
    dom.window.close();
});

test('Stage 2.5 persists rail open/collapsed state and width across reopen just like split divider, while auto-adapting when unset', async () => {
    const { readFileSync } = await import('node:fs');
    const cssText = readFileSync(new URL('../styles/ui-system/tool-record-viewer.css', import.meta.url), 'utf8');
    assert.equal(/::(?:before|after):where\(/u.test(cssText), false, 'pseudo-elements must follow :where(...)');
    assert.match(cssText, /\.tcr-viewer-rail-divider:where\([^)]+\)::after/);

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const items = makeSampleItems();

    const viewer = openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc
    });

    const shell = doc.querySelector('.tcr-viewer-shell');
    const resizeHandle = doc.querySelector('.tcr-viewer-resize-handle');
    const ptr = (type, x, y) => new win.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });

    // 未曾手动切换前，宽屏展开、缩窄到 700px 自动收起、拉回宽屏自动恢复
    assert.equal(shell.dataset.rail, 'open');
    resizeHandle.dispatchEvent(ptr('pointerdown', 1040, 720));
    doc.dispatchEvent(ptr('pointermove', 700, 620));
    doc.dispatchEvent(ptr('pointerup', 700, 620));
    assert.equal(shell.dataset.rail, 'closed');
    resizeHandle.dispatchEvent(ptr('pointerdown', 700, 620));
    doc.dispatchEvent(ptr('pointermove', 1040, 720));
    doc.dispatchEvent(ptr('pointerup', 1040, 720));
    assert.equal(shell.dataset.rail, 'open');

    // 用户手动折叠步骤流并关闭弹窗 -> 必须记住折叠状态，下次打开仍然保持折叠
    doc.querySelector('[data-tcr-action="toggle-rail"]').click();
    assert.equal(shell.dataset.rail, 'closed');
    assert.equal(win.localStorage.getItem('vcp.toolRecordViewer.railOpen.v1'), 'false');
    viewer.close();

    const reopenedCollapsed = openToolRecordViewerModal({ items, initialItemKey: 'turn-1', initialRowKey: 'tool-result:0', win, doc });
    assert.equal(doc.querySelector('.tcr-viewer-shell').dataset.rail, 'closed');

    // 在窄窗或单步下手动展开步骤流并关闭 -> 也必须记住展开状态
    doc.querySelector('.tcr-viewer-resize-handle').dispatchEvent(ptr('pointerdown', 1040, 720));
    doc.dispatchEvent(ptr('pointermove', 700, 620));
    doc.dispatchEvent(ptr('pointerup', 700, 620));
    doc.querySelector('[data-tcr-action="toggle-rail"]').click();
    assert.equal(doc.querySelector('.tcr-viewer-shell').dataset.rail, 'open');
    assert.equal(win.localStorage.getItem('vcp.toolRecordViewer.railOpen.v1'), 'true');
    reopenedCollapsed.close();

    const reopenedExpanded = openToolRecordViewerModal({ items, initialItemKey: 'turn-3', initialRowKey: 'tool-result:0', win, doc });
    assert.equal(doc.querySelector('.tcr-viewer-shell').dataset.rail, 'open');
    reopenedExpanded.close();
    dom.window.close();
});

test('hljs skips bracketed shell logs that are not valid JSON while still highlighting truncated JSON inputs', async () => {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const hljs = require('../vendor/highlight.min.js');

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const items = buildTimeline([{
        id: 'turn-json-guard',
        startedAt: Date.parse('2026-12-17T09:50:00Z'),
        request: { model: 'm', messages: [{ role: 'user', content: 'q' }] },
        response: {
            text: [
                '<<<[ROLE_DIVIDE_USER]>>>',
                '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                '[本轮工具调用摘要:]',
                'LinuxShellExecutor 调用成功 (记录ID: tcr-jg-1)。',
                '[本轮工具调用摘要结束]',
                '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                '<<<[END_ROLE_DIVIDE_USER]>>>',
                'done'
            ].join('\n'),
            toolCalls: [{
                kind: 'tool-call',
                toolCallId: 'call_jg',
                toolName: 'vcptools',
                input: '{"tool_name":"LinuxShellExecutor","command":"echo [done]...truncated'
            }],
            toolCallBatchIndices: [0]
        }
    }]);

    const viewer = openToolRecordViewerModal({
        items,
        initialItemKey: 'turn-json-guard',
        initialRowKey: 'tool-result:0',
        win,
        doc,
        hljs,
        fetchRecords: async () => ({
            records: {
                'tcr-jg-1': {
                    id: 'tcr-jg-1',
                    toolName: 'LinuxShellExecutor',
                    success: true,
                    callContent: '{"tool_name":"LinuxShellExecutor","command":"echo [done]...truncated',
                    returnContent: { results: [{ hostId: 'laptop', success: true, exitCode: 0, output: '[done]' }] }
                }
            },
            missingIds: [],
            authStatus: 'ok'
        })
    });

    await new Promise(r => setTimeout(r, 15));
    const inputPre = doc.querySelector('[data-pane="input"] .tcr-viewer-pre');
    const outputPre = doc.querySelector('[data-pane="output"] .tcr-viewer-pre');
    assert.equal(inputPre.classList.contains('hljs'), true);
    assert.ok(inputPre.querySelector('.hljs-attr'));
    // 输出以 [laptop ...] 开头、[done] 结尾，绝不能被误判成 JSON
    assert.equal(outputPre.classList.contains('hljs'), false);
    assert.equal(outputPre.querySelector('.hljs-attr'), null);

    viewer.close();
    dom.window.close();
});

test('formatToolPayloadText 预览态折叠多模态 image_url Base64 数据块，Raw JSON 模式完整保留', () => {
    const fakeBase64 = 'A'.repeat(4096);
    const payload = {
        content: [
            { type: 'text', text: '【视频信息】BV1CC4y1a7ee\n【字幕来源：B站CC字幕】' },
            { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${fakeBase64}` } }
        ]
    };

    const preview = formatToolPayloadText(payload, { rawJson: false });
    assert.match(preview, /【视频信息】BV1CC4y1a7ee/);
    assert.match(preview, /\[多模态图片: image\/jpeg, 约 3\.0 KB/);
    assert.equal(preview.includes(fakeBase64), false);

    const raw = formatToolPayloadText(payload, { rawJson: true });
    assert.equal(raw.includes(fakeBase64), true);
});

test('splitTextIntoChunks avoids tiny stub first chunk before a giant JSON line, modal renders 37KB WriteFile input intact, and ultra-huge continuations stitch seamlessly', async () => {
    const { splitTextIntoChunks } = await import('../modules/ui-system/tool-record-viewer-modal.js');
    const writeFileObj = {
        tool_name: 'FileOperator',
        arguments: {
            command: 'WriteFile',
            content: `package main\n${'const line = "hello world";\n'.repeat(1300)}// TAIL_MARKER`,
            filePath: '/tmp/ip_guard.go',
            maid: 'Nova'
        }
    };
    const formatted = formatToolPayloadText(writeFileObj);
    assert.ok(formatted.length > 35_000 && formatted.length < 60_000);

    // 1) 在默认 24KB 限制下，Chunk 0 应包含前导键并填满预算，而不是只剩 77 字节残废头块
    const split24k = splitTextIntoChunks(formatted);
    assert.ok(split24k.chunks[0].charCount >= 24_000, 'first chunk should pack giant line head up to budget');
    assert.equal(split24k.chunks[0].partialLongLine, true);
    assert.equal(split24k.chunks[0].continuesPreviousLine, false);
    assert.equal(split24k.chunks[1].continuesPreviousLine, true);
    // 按 continuesPreviousLine 无缝拼回完整原文应逐字一致
    const stitched = split24k.chunks.reduce(
        (acc, c, i) => (i === 0 ? c.text : `${acc}${c.continuesPreviousLine ? '' : '\n'}${c.text}`),
        ''
    );
    assert.equal(stitched, formatted);

    // 1b) 贴边边界：前导 77B + 恰好略小于 24KB（24,520B）的长行，也不能退回 77B 残废头块
    const nearEdgeFormatted = formatToolPayloadText({
        tool_name: 'FileOperator',
        arguments: {
            command: 'WriteFile',
            content: 'B'.repeat(24_500),
            filePath: '/tmp/near_edge.txt'
        }
    });
    const splitNearEdge = splitTextIntoChunks(nearEdgeFormatted);
    assert.ok(splitNearEdge.chunks[0].charCount >= 24_000, 'near-threshold long line must also pack into first chunk');
    assert.equal(splitNearEdge.chunks[1].continuesPreviousLine, true);
    const stitchedNearEdge = splitNearEdge.chunks.reduce(
        (acc, c, i) => (i === 0 ? c.text : `${acc}${c.continuesPreviousLine ? '' : '\n'}${c.text}`),
        ''
    );
    assert.equal(stitchedNearEdge, nearEdgeFormatted);

    // 2) 大屏查看器打开 37KB WriteFile 入参：首屏一次性完整显示，不出现残废截断与多余分块栏
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    const hljs = require('../vendor/highlight.min.js');
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const doc = dom.window.document;
    const win = dom.window;
    const viewer = openToolRecordViewerModal({
        items: makeSampleItems(),
        initialItemKey: 'turn-1',
        initialRowKey: 'tool-result:0',
        win,
        doc,
        hljs,
        fetchRecords: async () => ({
            records: {
                'tcr-1': {
                    id: 'tcr-1',
                    toolName: 'FileOperator',
                    success: true,
                    callContent: writeFileObj,
                    returnContent: {
                        status: 'ok',
                        blob: 'R'.repeat(40_000)
                    }
                },
                'tcr-2': {
                    id: 'tcr-2',
                    toolName: 'FileOperator',
                    success: true,
                    callContent: {
                        tool_name: 'FileOperator',
                        arguments: {
                            command: 'WriteFile',
                            content: `${'A'.repeat(150_000)}__END_HUGE__`,
                            filePath: '/tmp/giant.txt'
                        }
                    },
                    returnContent: 'ok'
                }
            },
            missingIds: [],
            authStatus: 'ok'
        })
    });

    await new Promise(r => setTimeout(r, 15));
    const inPane = doc.querySelector('[data-pane="input"]');
    const outPane = doc.querySelector('[data-pane="output"]');
    assert.equal(inPane.querySelector('.tcr-viewer-chunk-bar').hidden, true);
    assert.equal(inPane.querySelectorAll('.tcr-viewer-pre').length, 1);
    // 37KB 超过 24KB hljs 性能护栏降级纯文本时，不应残留空 .hljs 类名
    assert.equal(inPane.querySelector('.tcr-viewer-pre').classList.contains('hljs'), false);
    assert.match(inPane.querySelector('.tcr-viewer-pre').textContent, /TAIL_MARKER/);
    assert.match(inPane.querySelector('.tcr-viewer-pre').textContent, /"filePath": "\/tmp\/ip_guard\.go"/);
    // UTF-16 代理对切缝保护：Emoji 恰好跨在 maxChunkChars 边界时绝不被劈成孤立高低代理
    const emojiLine = `${'x'.repeat(24_575)}🚀${'y'.repeat(100)}`;
    const splitEmoji = splitTextIntoChunks(emojiLine);
    assert.equal(splitEmoji.chunks.length, 2);
    assert.equal(splitEmoji.chunks[0].text.endsWith('\uD83D'), false);
    assert.equal(splitEmoji.chunks[1].text.startsWith('🚀'), true);
    assert.equal(splitEmoji.chunks[0].text + splitEmoji.chunks[1].text, emojiLine);
    // 右栏 40KB 输出（< 64KB）也一镜到底完整显示
    assert.equal(outPane.querySelector('.tcr-viewer-chunk-bar').hidden, true);
    assert.equal(outPane.querySelectorAll('.tcr-viewer-pre').length, 1);

    // 3) 切到 >150KB 的巨型单行入参：
    //    - 底部应提示“未完”而不是误导性的“已显示 N / M 行”；
    //    - 续块无缝拼接在第一个 <pre> 内部；
    //    - 分块尾巴不单独染成 hljs 彩色，通篇视觉一致。
    doc.querySelector('[data-tcr-step-index="2"]').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(inPane.querySelector('.tcr-viewer-chunk-bar').hidden, false);
    assert.match(inPane.querySelector('.tcr-viewer-chunk-meta').textContent, /未完/);
    assert.equal(inPane.querySelectorAll('.tcr-viewer-pre').length, 1);
    assert.ok(inPane.querySelector('.tcr-viewer-pre').textContent.length >= 120_000);

    inPane.querySelector('[data-tcr-chunk-action="all-input"]').click();
    assert.equal(inPane.querySelector('.tcr-viewer-chunk-bar').hidden, true);
    // 块0+块1（同一行续块）共用第1个 <pre>，后续的 filePath 与闭合括号在第2个 <pre>
    const pres = [...inPane.querySelectorAll('.tcr-viewer-pre')];
    assert.equal(pres.length, 2);
    assert.ok(pres[0].querySelector('.tcr-viewer-pre-cont'));
    assert.match(pres[0].textContent, /__END_HUGE__/);
    assert.match(pres[1].textContent, /"filePath": "\/tmp\/giant\.txt"/);
    assert.equal(pres[1].classList.contains('hljs'), false);
    assert.equal(pres[1].querySelector('.hljs-attr'), null);

    viewer.close();
    dom.window.close();
});

test('pending revisits reuse the request and search keeps the step rail intact', async () => {
    const { window: win } = new JSDOM('<body></body>', { pretendToBeVisual: true });
    const doc = win.document;
    const items = [{ key: 'a', outputRows: [0, 1, 2, 3].map(i => ({
        key: `r${i}`, visualRole: 'tool-result',
        message: { parts: [{ kind: 'tool-result', toolName: 'Demo', status: 'success',
            tcrId: i === 3 ? null : `tcr-${i}`, text: 'sample' }] }
    })) }];
    let count = 0;
    let resolveFirst;
    const calls = [];
    const append = win.Node.prototype.appendChild;
    win.Node.prototype.appendChild = function (node) {
        if (node.classList?.contains('tcr-viewer-rail-item')) count++;
        return append.call(this, node);
    };
    const modal = openToolRecordViewerModal({
        items, win, doc, sessionKey: 'sample',
        fetchRecords: ({ ids: [id] }) => {
            calls.push(id);
            if (id === 'tcr-0') return new Promise(resolve => { resolveFirst = resolve; });
            if (id === 'tcr-1') return { missingIds: [id] };
            throw new Error('offline-fixture');
        }
    });
    const rail = i => doc.querySelectorAll('.tcr-viewer-rail-item')[i];
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    try {
        assert.equal(count, 4);
        rail(3).click();
        rail(0).click();
        assert.equal(calls.length, 1);
        resolveFirst({ records: { 'tcr-0': { toolName: 'Demo', success: true,
            callContent: '{}', returnContent: 'needle ' + 'abcdefgh '.repeat(30000) + 'needle' } } });
        await tick();
        const first = rail(0);
        const search = doc.querySelector('.tcr-viewer-search-input');
        for (const query of ['n', 'ne', 'nee', 'need', 'needl', 'needle']) {
            search.value = query;
            search.dispatchEvent(new win.Event('input', { bubbles: true }));
            assert.equal(rail(0), first);
        }
        assert.equal(doc.querySelector('.tcr-viewer-mark.is-current').textContent, 'needle');
        search.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        assert.equal(doc.querySelector('.tcr-viewer-search-wrap .tcr-viewer-chip').textContent, '2/2');
        search.value = '';
        search.dispatchEvent(new win.Event('input', { bubbles: true }));
        assert.equal(doc.querySelectorAll('.tcr-viewer-mark').length, 0);
        rail(1).click();
        await tick();
        assert.match(doc.body.textContent, /未在服务端找到/);
        rail(2).click();
        await tick();
        assert.match(doc.body.textContent, /offline-fixture/);
        rail(0).click();
        assert.deepEqual(calls, ['tcr-0', 'tcr-1', 'tcr-2']);
    } finally {
        modal.close();
        win.close();
    }
});

test('sourceChip displays truncated status ahead of sanitized and full record', async () => {
    const { window: win } = new JSDOM('<body></body>', { pretendToBeVisual: true });
    const doc = win.document;
    const items = [{ key: 'a', outputRows: [0, 1, 2, 3].map(i => ({
        key: `r${i}`, visualRole: 'tool-result',
        message: { parts: [{ kind: 'tool-result', toolName: 'Demo', status: 'success',
            tcrId: `tcr-${i}`, text: 'sample' }] }
    })) }];
    const fixture = {
        'tcr-0': { toolName: 'Demo', success: true, callContent: '{}', returnContent: 'truncated only', truncated: true, sanitized: false },
        'tcr-1': { toolName: 'Demo', success: true, callContent: '{}', returnContent: 'truncated + sanitized', truncated: true, sanitized: true },
        'tcr-2': { toolName: 'Demo', success: true, callContent: '{}', returnContent: 'sanitized only', truncated: false, sanitized: true },
        'tcr-3': { toolName: 'Demo', success: true, callContent: '{}', returnContent: 'full record', truncated: false, sanitized: false }
    };
    const modal = openToolRecordViewerModal({
        items, win, doc, sessionKey: 'source-chip',
        fetchRecords: async ({ ids: [id] }) => ({ records: { [id]: fixture[id] } })
    });
    const rail = i => doc.querySelectorAll('.tcr-viewer-rail-item')[i];
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    try {
        await tick();
        const headerText = () => doc.querySelector('.tcr-viewer-title-left')?.textContent || '';
        assert.match(headerText(), /来源: 服务端详情（已截断）/);

        rail(1).click();
        await tick();
        assert.match(headerText(), /来源: 服务端详情（已截断）/);

        rail(2).click();
        await tick();
        assert.match(headerText(), /来源: 服务端详情（已精简）/);

        rail(3).click();
        await tick();
        assert.match(headerText(), /来源: 完整记录/);
    } finally {
        modal.close();
        win.close();
    }
});

test('formatToolPayloadText renders ToolCallRecordQuery expandedRecords cleanly and preserves raw JSON mode', () => {
    const hydrated = {
        queryRef: {
            version: 1,
            mode: 'detail',
            format: 'markdown',
            requestedIds: ['tcr-a', 'tcr-b', 'tcr-gone'],
            matchedIds: ['tcr-a', 'tcr-b'],
            missingIds: ['tcr-gone'],
            total: 2
        },
        expandedCount: 2,
        deletedIds: ['tcr-del'],
        unexpandedIds: ['tcr-extra'],
        expandedRecords: [
            {
                id: 'tcr-a',
                toolName: 'FileOperator',
                status: 'success',
                success: true,
                durationMs: 120,
                truncated: true,
                sanitized: true,
                returnContent: '第一行\n第二行 "引号"'
            },
            {
                id: 'tcr-b',
                toolName: 'ToolCallRecordQuery',
                status: 'success',
                success: true,
                durationMs: 5,
                returnContent: {
                    queryRef: {
                        mode: 'list',
                        format: 'markdown',
                        matchedIds: ['tcr-0']
                    }
                }
            }
        ]
    };
    const formatted = formatToolPayloadText(hydrated);
    assert.match(formatted, /\[查询引用 \| 模式: detail \| 格式: markdown \| 命中: 2 条 \| 已展开: 2 条\]/);
    assert.match(formatted, /缺失: tcr-gone/);
    assert.match(formatted, /已删除: tcr-del/);
    assert.match(formatted, /未展开\(1\): tcr-extra/);
    assert.match(formatted, /\[1\] FileOperator \| 成功 \| 120ms \| tcr-a \| 已截断\/已精简\n第一行\n第二行 "引号"/);
    assert.match(formatted, /\[2\] ToolCallRecordQuery \| 成功 \| 5ms \| tcr-b\n\(单层展开到此为止\) mode=list, format=markdown, matchedIds=\[tcr-0\]/);
    assert.ok(!formatted.includes('\\n'), 'should not double-escape newlines');

    const raw = formatToolPayloadText(hydrated, { rawJson: true });
    assert.match(raw, /"expandedRecords": \[/);
});
