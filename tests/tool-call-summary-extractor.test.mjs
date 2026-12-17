import test from 'node:test';
import assert from 'node:assert/strict';

import { extractToolCallHighlights } from '../modules/renderer/toolCallSummaryExtractor.js';

test('extractToolCallHighlights unwraps { tool_name, arguments } envelope cleanly without hardcoding tools', () => {
    const res = extractToolCallHighlights({
        tool_name: 'FileOperator',
        arguments: {
            maid: 'Nova',
            command: 'ReadFile',
            filePath: '/home/spike/workspace/Agents-Driven-Projects/vcp-chat/styles/ui-system/tool-record-viewer.css',
            lines: '1-85'
        }
    }, 'FileOperator');

    assert.equal(res.headline, 'ReadFile · …/ui-system/tool-record-viewer.css');
    assert.deepEqual(
        res.chips.map(c => [c.label, c.value]),
        [
            ['指令', 'ReadFile'],
            ['文件', '…/ui-system/tool-record-viewer.css'],
            ['行范围', '1-85']
        ]
    );
});

test('extractToolCallHighlights treats long shell command strings as target instead of action verb', () => {
    const res = extractToolCallHighlights({
        tool_name: 'LinuxShellExecutor',
        arguments: {
            hostId: 'laptop',
            command: 'rg -n "openModal" modules/ui-system/'
        }
    }, 'LinuxShellExecutor');

    assert.equal(res.headline, 'rg -n "openModal" modules/ui-system/');
    assert.equal(res.chips[0].label, '指令');
    assert.equal(res.chips[1].label, '主机');
    assert.equal(res.chips[1].value, 'laptop');
});

test('extractToolCallHighlights works generically on unknown MCP tools and batch numbered keys', () => {
    const unknownMcp = extractToolCallHighlights({
        tool_name: 'StockTickerMCP',
        arguments: {
            symbol: 'NVDA',
            period: '1d',
            includePreMarket: true
        }
    }, 'StockTickerMCP');
    assert.equal(unknownMcp.headline, 'NVDA');
    assert.equal(unknownMcp.chips.length, 3);
    assert.equal(unknownMcp.chips[0].key, 'symbol');

    const batchDiff = extractToolCallHighlights({
        tool_name: 'FileOperator',
        arguments: {
            command1: 'ApplyDiff',
            filePath1: '/tmp/proj/src/app.js',
            target1: 'old',
            replace1: 'new'
        }
    }, 'FileOperator');
    assert.equal(batchDiff.headline, 'ApplyDiff · …/src/app.js');
    assert.equal(batchDiff.chips[0].label, '指令1');
});

test('extractToolCallHighlights handles truncated vcptools JSON strings safely', () => {
    const truncated = '{"tool_name":"FileOperator","maid":"Nova","archery":"no_reply","command":"WriteFile","filePath":"/a/b/demo.js","content":"very long truncated...';
    const res = extractToolCallHighlights(truncated, 'FileOperator');
    assert.equal(res.headline, 'WriteFile · …/b/demo.js');
    assert.equal(res.chips.some(c => c.key === 'maid' || c.key === 'archery' || c.key === 'tool_name'), false);
    assert.equal(res.chips.some(c => c.key === 'filePath'), true);
});
