const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
    noteToolApprovalMessage, isWaitingForToolApproval, clearToolApprovals, MAX_HOLD_MS
} = require('../Groupmodules/streamWatchdog');

// 真实 VCPLog 消息形状
const request = (requestId, maid) => ({ type: 'tool_approval_request', data: { requestId, toolName: 'ProjectForge', maid, args: { command: 'CreateFile' } } });
const response = (requestId) => ({ type: 'tool_approval_response', data: { requestId, approved: true } });

test('an agent waiting for a tool approval holds the watchdog until the approval is answered', () => {
    clearToolApprovals();
    assert.equal(isWaitingForToolApproval('Nova'), false);
    noteToolApprovalMessage(request('r1', 'Nova'));
    assert.equal(isWaitingForToolApproval('Nova'), true);
    assert.equal(isWaitingForToolApproval(' nova '), true, 'maid matching ignores case and padding');
    assert.equal(isWaitingForToolApproval('Ulka'), false, "another agent's approval does not hold this one");
    noteToolApprovalMessage(response('r1'));
    assert.equal(isWaitingForToolApproval('Nova'), false);
});

test('approvals without a maid hold everyone, stale ones expire, junk is ignored', () => {
    clearToolApprovals();
    noteToolApprovalMessage(request('r2', ''));
    assert.equal(isWaitingForToolApproval('Ulka'), true);
    const now = Date.now();
    assert.equal(isWaitingForToolApproval('Ulka', now + MAX_HOLD_MS + 1), false, 'answered elsewhere and never reported: give up eventually');
    noteToolApprovalMessage(null);
    noteToolApprovalMessage({ type: 'vcp_log', data: 'x' });
    noteToolApprovalMessage({ type: 'tool_approval_request', data: {} });
    assert.equal(isWaitingForToolApproval('Nova'), false);
});

// 群聊成员的流由聊天核心看着；这里的等待审批只剩游戏自己发的请求在用。
test('game requests hold their idle timer on it, main.js feeds it both directions', () => {
    const root = path.resolve(__dirname, '..');
    const game = fs.readFileSync(path.join(root, 'modules/ipc/gameHandlers.js'), 'utf8');
    assert.match(game, /isWaitingForToolApproval\(/);
    const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
    assert.equal(main.match(/require\('\.\/Groupmodules\/streamWatchdog'\)\.noteToolApprovalMessage\(data\)/g)?.length, 2);
});
