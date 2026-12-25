'use strict';
// 工具审批等待期间，服务端不往聊天流里写任何数据（心跳只在模型输出时有），
// 游戏请求的静默时限会把「正在等人点允许」的决策当成僵死中止：工具却在批准后照样执行。
// main.js 把 VCPLog 的审批请求、渲染端发出的审批回应转到这里；某个助手还有审批挂着时，时限只续期不中止。
// （群聊的回复由聊天核心收流，它有自己的静默与工具等待两档时限。）

// 服务端审批默认 5 分钟超时；没收到回应（例如在别的客户端批了）的记录最多挂这么久
const MAX_HOLD_MS = 15 * 60 * 1000;

const pending = new Map(); // requestId → { maid, at }

const normalizeName = (name) => String(name ?? '').trim().toLowerCase();

function noteToolApprovalMessage(message, now = Date.now()) {
    const data = message && typeof message.data === 'object' && message.data ? message.data : {};
    const requestId = data.requestId;
    if (!requestId) return;
    if (message.type === 'tool_approval_request') {
        pending.set(requestId, { maid: normalizeName(data.maid), at: now });
    } else if (message.type === 'tool_approval_response') {
        pending.delete(requestId);
    }
}

/** 这个助手是否有审批在等人处理；审批没写 maid 时无法区分是谁的，按都在等处理。 */
function isWaitingForToolApproval(agentName, now = Date.now()) {
    const name = normalizeName(agentName);
    let waiting = false;
    for (const [requestId, entry] of pending) {
        if (now - entry.at > MAX_HOLD_MS) {
            pending.delete(requestId);
            continue;
        }
        if (!entry.maid || entry.maid === name) waiting = true;
    }
    return waiting;
}

function clearToolApprovals() {
    pending.clear();
}

module.exports = { noteToolApprovalMessage, isWaitingForToolApproval, clearToolApprovals, MAX_HOLD_MS };
