'use strict';
/**
 * ProjectForge 施工胶囊（EditCapsule）极薄延迟提交层。
 *
 * 职责边界：
 * - 作为公共 EditPlan（./editPlan.js）的可选延迟提交消费者，以及写入失败时的待校准草稿暂存层；
 * - 不感知 q.unit / AST 原语，不做 diff、不做语法检查；
 * - 管理两种胶囊（共用同一 TTL 生命周期与并发锁）：
 *   1. kind='prepared'：已通过 editPlan.prepareEditPlan 预检的冻结计划，只允许纯提交；
 *   2. kind='draft'：EditCode/CreateFile 参数/定位/语法失败时自动抢救的原始正文载荷，
 *      绑定可信身份与容量预算，允许下轮仅传差量修正后重新走完整校验与落盘。
 */

const crypto = require('node:crypto');

const P = '[ProjectForge]';
const DEFAULT_CAPSULE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_CAPSULES = 64;
const DEFAULT_MAX_DRAFT_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_DRAFT_BYTES = 32 * 1024 * 1024;
const DEFAULT_MAX_DRAFTS_PER_OWNER = 8;

const TERMINAL_STATUSES = new Set(['ok', 'unchanged', 'error']);
const TERMINAL_STATES = new Set(['committed', 'hashMismatch', 'planningRejected', 'syntaxRejected', 'conflict']);
const DRIFT_ERROR_RE = /expectedHash|file changed|hashMismatch/i;
const SENSITIVE_DRAFT_KEYS = new Set([
    'operationid', 'tool_password', 'expectedhash', 'sourcehash',
    'capsuleid', 'capsule', 'acceptfix', 'rename',
    'overwrite', 'force', 'revertonsyntaxerror',
    'draftedits', 'draft_edits', 'draftrevision', 'draft_revision', 'slot', 'fixes',
]);

function stripSensitiveDraftKeys(rawArgs) {
    const out = {};
    for (const [k, v] of Object.entries(rawArgs || {})) {
        const low = k.toLowerCase();
        if (SENSITIVE_DRAFT_KEYS.has(low) || /^fix\d+$/i.test(low)) continue;
        out[k] = v;
    }
    return out;
}

function estimatePayloadBytes(obj) {
    try {
        return Buffer.byteLength(JSON.stringify(obj || {}), 'utf8');
    } catch {
        return 0;
    }
}

function isTerminalCommitResult(result) {
    if (!result || typeof result !== 'object') return false;
    return TERMINAL_STATUSES.has(result.status) || TERMINAL_STATES.has(result.state);
}

function createCapsuleStore(options = {}) {
    const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? options.ttlMs
        : DEFAULT_CAPSULE_TTL_MS;
    const maxCapsules = Number.isInteger(options.maxCapsules) && options.maxCapsules > 0
        ? options.maxCapsules
        : DEFAULT_MAX_CAPSULES;
    const maxDraftBytes = Number.isInteger(options.maxDraftBytes) && options.maxDraftBytes > 0
        ? options.maxDraftBytes
        : DEFAULT_MAX_DRAFT_BYTES;
    const maxTotalDraftBytes = Number.isInteger(options.maxTotalDraftBytes) && options.maxTotalDraftBytes > 0
        ? options.maxTotalDraftBytes
        : DEFAULT_MAX_TOTAL_DRAFT_BYTES;
    const maxDraftsPerOwner = Number.isInteger(options.maxDraftsPerOwner) && options.maxDraftsPerOwner > 0
        ? options.maxDraftsPerOwner
        : DEFAULT_MAX_DRAFTS_PER_OWNER;
    const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
    const entries = new Map();

    function newId(prefix = 'cap_') {
        return `${prefix}${crypto.randomBytes(6).toString('hex')}`;
    }

    function totalDraftBytes() {
        let total = 0;
        for (const entry of entries.values()) {
            if (entry && entry.kind === 'draft' && !entry.consumed) total += entry.bytes || 0;
        }
        return total;
    }

    function ownerDraftIds(ownerKey) {
        if (!ownerKey) return [];
        const ids = [];
        for (const [id, entry] of entries.entries()) {
            if (entry && entry.kind === 'draft' && !entry.consumed && entry.ownerKey === ownerKey) {
                ids.push(id);
            }
        }
        return ids;
    }

    function prune(ts = nowFn(), { reserve = 0, reserveDraftBytes = 0, ownerKey = null } = {}) {
        for (const [id, entry] of entries.entries()) {
            if (!entry || entry.consumed || entry.expiresAt <= ts) {
                entries.delete(id);
            }
        }
        if (ownerKey) {
            const owned = ownerDraftIds(ownerKey);
            while (owned.length >= maxDraftsPerOwner) {
                const evictId = owned.shift();
                if (evictId !== undefined) entries.delete(evictId);
            }
        }
        if (reserveDraftBytes > 0) {
            while (totalDraftBytes() + reserveDraftBytes > maxTotalDraftBytes) {
                let oldestDraftId;
                for (const [id, entry] of entries.entries()) {
                    if (entry && entry.kind === 'draft') {
                        oldestDraftId = id;
                        break;
                    }
                }
                if (oldestDraftId === undefined) break;
                entries.delete(oldestDraftId);
            }
        }
        const limit = Math.max(0, maxCapsules - reserve);
        while (entries.size > limit) {
            const oldestKey = entries.keys().next().value;
            if (oldestKey === undefined) break;
            entries.delete(oldestKey);
        }
    }

    /**
     * 冻结已通过 editPlan.prepareEditPlan 预检的计划，签发一次性 capsuleId。
     */
    function issue(prepared) {
        if (!prepared || typeof prepared !== 'object' || !Array.isArray(prepared.files) || !prepared.files.length) {
            throw new Error(`${P} 无法签发施工胶囊：缺少已预检的修改计划。`);
        }
        const ts = nowFn();
        prune(ts, { reserve: 1 });
        const capsuleId = newId('cap_');
        const expiresAt = ts + ttlMs;
        const proposedReason = typeof prepared.proposedReason === 'string' && prepared.proposedReason.trim()
            ? prepared.proposedReason.trim().slice(0, 500)
            : null;
        entries.set(capsuleId, {
            kind: 'prepared',
            id: capsuleId,
            projectId: prepared.projectId,
            projectRoot: prepared.projectRoot,
            createdAt: ts,
            expiresAt,
            files: prepared.files,
            previews: prepared.previews || [],
            totalAdded: prepared.totalAdded || 0,
            totalRemoved: prepared.totalRemoved || 0,
            changedPaths: prepared.changedPaths || prepared.files.map(f => f.filePath),
            stepCount: prepared.stepCount ?? prepared.files.length,
            proposedReason,
            consumed: false,
            inFlight: false,
        });
        return {
            capsuleId,
            expiresAt,
            fileCount: prepared.files.length,
            stepCount: prepared.stepCount ?? prepared.files.length,
            totalAdded: prepared.totalAdded || 0,
            totalRemoved: prepared.totalRemoved || 0,
            ...(proposedReason ? { proposedReason } : {}),
            files: prepared.previews || [],
        };
    }

    /**
     * 写入失败时自动签发 Draft 待校准胶囊（只保存待修正载荷，不带已预检信任）。
     */
    function issueDraft(draftInput) {
        if (!draftInput || typeof draftInput !== 'object' || !draftInput.command) return null;
        const sanitizedArgs = stripSensitiveDraftKeys(draftInput.rawArgs);
        const bytes = estimatePayloadBytes(sanitizedArgs);
        if (bytes <= 0 || bytes > maxDraftBytes || bytes > maxTotalDraftBytes) {
            return null;
        }
        const ts = nowFn();
        const ownerKey = draftInput.ownerKey || null;
        prune(ts, { reserve: 1, reserveDraftBytes: bytes, ownerKey });
        const capsuleId = newId('cap_d_');
        const expiresAt = ts + ttlMs;
        entries.set(capsuleId, {
            kind: 'draft',
            id: capsuleId,
            command: String(draftInput.command),
            projectId: draftInput.projectId || null,
            projectRoot: draftInput.projectRoot || null,
            ownerKey,
            createdAt: ts,
            expiresAt,
            bytes,
            rawArgs: sanitizedArgs,
            payloadSummary: draftInput.payloadSummary || null,
            diagnostics: Array.isArray(draftInput.diagnostics) ? draftInput.diagnostics : [],
            revision: 1,
            calibrationCount: 0,
            frozen: false,
            frozenReason: null,
            consumed: false,
            inFlight: false,
        });
        return {
            capsuleId,
            kind: 'draft',
            revision: 1,
            expiresAt,
            bytes,
            command: String(draftInput.command),
            projectId: draftInput.projectId || null,
            payloadSummary: draftInput.payloadSummary || null,
            diagnostics: Array.isArray(draftInput.diagnostics) ? draftInput.diagnostics : [],
        };
    }

    function updateDraft(capsuleId, nextData = {}) {
        const entry = entries.get(capsuleId);
        if (!entry || entry.kind !== 'draft' || entry.consumed || entry.frozen) return null;
        const sanitizedArgs = nextData.rawArgs !== undefined
            ? stripSensitiveDraftKeys(nextData.rawArgs)
            : entry.rawArgs;
        const bytes = estimatePayloadBytes(sanitizedArgs);
        if (bytes <= 0 || bytes > maxDraftBytes || bytes > maxTotalDraftBytes) {
            return null;
        }
        // 原地校准不无限续期：保留首次创建时的 expiresAt
        const prevBytes = entry.bytes || 0;
        const delta = Math.max(0, bytes - prevBytes);
        if (delta > 0 && totalDraftBytes() + delta > maxTotalDraftBytes) {
            prune(nowFn(), { reserveDraftBytes: delta });
        }
        entry.rawArgs = sanitizedArgs;
        entry.bytes = bytes;
        if (nextData.projectId !== undefined && !entry.projectId) {
            entry.projectId = nextData.projectId || null;
        }
        if (nextData.projectRoot !== undefined && !entry.projectRoot) {
            entry.projectRoot = nextData.projectRoot || null;
        }
        if (nextData.payloadSummary !== undefined) entry.payloadSummary = nextData.payloadSummary;
        if (Array.isArray(nextData.diagnostics)) entry.diagnostics = nextData.diagnostics;
        entry.revision = (entry.revision || 1) + 1;
        entry.calibrationCount += 1;
        return entry;
    }

    function freezeDraft(capsuleId, reason = '提交状态未知，禁止盲目重放') {
        const entry = entries.get(capsuleId);
        if (!entry || entry.kind !== 'draft' || entry.consumed) return null;
        entry.frozen = true;
        entry.frozenReason = String(reason || '提交状态未知，禁止盲目重放');
        return entry;
    }

    function assertDraftAccessible(capsule, { projectId, ownerKey, readOnly = false } = {}) {
        if (capsule.ownerKey && capsule.ownerKey !== ownerKey) {
            throw new Error(`${P} 草稿胶囊 ${capsule.id} 绑定于其他调用身份/会话，当前身份无权取回。`);
        }
        if (capsule.projectId && projectId && capsule.projectId !== projectId) {
            throw new Error(`${P} 草稿胶囊 ${capsule.id} 属于工程 ${capsule.projectId}，不能在工程 ${projectId} 中${readOnly ? '查阅' : '校准提交'}。`);
        }
        if (!readOnly && capsule.frozen) {
            throw new Error(`${P} 草稿胶囊 ${capsule.id} 已冻结（${capsule.frozenReason || '上次提交状态未知'}），禁止盲目重放；请先用 ReadCode/SearchHistory 核实磁盘状态。`);
        }
    }

    function inspectDraft(capsuleId, { projectId = null, ownerKey = null } = {}) {
        prune();
        const capsule = entries.get(capsuleId);
        if (!capsule || capsule.kind !== 'draft' || capsule.consumed) {
            throw new Error(`${P} 草稿胶囊 ${capsuleId} 不存在、已过期或已消费。`);
        }
        assertDraftAccessible(capsule, { projectId, ownerKey, readOnly: true });
        return capsule;
    }

    function inspectCapsule(capsuleId, { projectId = null, ownerKey = null } = {}) {
        prune();
        const capsule = entries.get(capsuleId);
        if (!capsule || capsule.consumed) {
            throw new Error(`${P} 施工胶囊 ${capsuleId} 不存在、已过期或已消费。`);
        }
        if (capsule.kind === 'draft') {
            assertDraftAccessible(capsule, { projectId, ownerKey, readOnly: true });
            return capsule;
        }
        if (capsule.projectId && projectId && capsule.projectId !== projectId) {
            throw new Error(`${P} 施工胶囊 ${capsule.id} 属于工程 ${capsule.projectId}，不能在工程 ${projectId} 中查阅。`);
        }
        return capsule;
    }

    /**
     * 校验胶囊状态并交给公共提交执行器落盘，负责一次性消费与并发锁。
     */
    async function consume(capsuleId, { projectId, ownerKey, expectedRevision = null, execute }) {
        prune();
        const capsule = entries.get(capsuleId);
        if (!capsule) {
            throw new Error(`${P} 施工胶囊 ${capsuleId} 不存在、已过期或已消费，请重新发起操作。`);
        }
        if (capsule.kind === 'draft') {
            assertDraftAccessible(capsule, { projectId, ownerKey, readOnly: false });
            if (expectedRevision !== null && expectedRevision !== undefined && Number(expectedRevision) !== (capsule.revision || 1)) {
                throw new Error(`${P} 草稿胶囊 ${capsuleId} 版本已更新（请求 revision=${expectedRevision}，当前 revision=${capsule.revision || 1}），已拒绝应用旧坐标修补；请先用 ReadCode(capsuleId="${capsuleId}") 确认最新内容。`);
            }
        } else if (capsule.projectId !== projectId) {
            throw new Error(`${P} 施工胶囊 ${capsuleId} 属于工程 ${capsule.projectId}，不能在工程 ${projectId} 中提交。`);
        }
        if (capsule.consumed) {
            entries.delete(capsuleId);
            throw new Error(`${P} 施工胶囊 ${capsuleId} 已消费，不可重复提交。`);
        }
        if (capsule.inFlight) {
            throw new Error(`${P} 施工胶囊 ${capsuleId} 正在提交中，请勿并发重复提交。`);
        }

        const markConsumed = () => {
            capsule.consumed = true;
            entries.delete(capsuleId);
        };
        const freeze = reason => freezeDraft(capsuleId, reason);
        const hooks = {
            markConsumed,
            freeze,
            onResult(result) {
                if (capsule.kind === 'draft') {
                    // Draft 只有在真正写入终结或签发了 ResolveEdit ticketId 时才销毁；
                    // 定位失败/语法拒绝允许留在原地继续校准
                    if (result && (result.status === 'ok' || result.status === 'unchanged' || result.state === 'committed' || result.ticketId)) {
                        markConsumed();
                    }
                    return;
                }
                if (isTerminalCommitResult(result)) markConsumed();
            },
            onError(err) {
                if (capsule.kind === 'draft') return;
                if (DRIFT_ERROR_RE.test(String(err?.message || err))) markConsumed();
            },
        };

        capsule.inFlight = true;
        try {
            return await execute(capsule, hooks);
        } finally {
            capsule.inFlight = false;
        }
    }

    return {
        entries,
        prune,
        issue,
        issueDraft,
        updateDraft,
        freezeDraft,
        inspectDraft,
        inspectCapsule,
        consume,
        totalDraftBytes,
        get(capsuleId) { return entries.get(capsuleId); },
        size() { return entries.size; },
        clear() { entries.clear(); },
    };
}

function formatCapsuleIssuedNote(details, projectId) {
    const fileLines = (details.files || [])
        .map(f => `- ${f.filePath} (${f.unchanged ? '无净变更' : `+${f.added}/-${f.removed}`})`)
        .join('\n');
    const reasonLiteral = details.proposedReason ? JSON.stringify(details.proposedReason) : '"..."';
    return `[施工胶囊已预检签发] capsuleId=${details.capsuleId}（${details.fileCount} 个文件 / ${details.stepCount} 步 / +${details.totalAdded}/-${details.totalRemoved}，已锁定 expectedHash，15 分钟内一次性有效）\n${fileLines}\n落盘命令：EditCode(projectId="${projectId}", capsuleId="${details.capsuleId}", reason=${reasonLiteral})`;
}

function renderPreparedRead(capsule) {
    const previews = Array.isArray(capsule.previews) ? capsule.previews : [];
    const fileLines = previews.length
        ? previews.map(f => `- \`${f.filePath}\` (${f.unchanged ? '无净变更' : `+${f.added}/-${f.removed}`}${f.beforeHash ? ` · expectedHash=${String(f.beforeHash).slice(0, 12)}…` : ''})`)
        : (capsule.changedPaths || []).map(p => `- \`${p}\``);
    const reasonLiteral = capsule.proposedReason ? JSON.stringify(capsule.proposedReason) : '"..."';
    const text = [
        `## ReadCode · 预检施工胶囊 \`${capsule.id}\`（已通过语法与锚点预检）`,
        `- 关联工程：\`${capsule.projectId}\` · 规模：${(capsule.files || []).length} 个文件 / ${capsule.stepCount || 0} 步 / +${capsule.totalAdded || 0}/-${capsule.totalRemoved || 0}`,
        ...(capsule.proposedReason ? [`- 拟议原因：${capsule.proposedReason}`] : []),
        '### 变更文件清单',
        ...(fileLines.length ? fileLines : ['- （无变更条目）']),
        '',
        `落盘命令：EditCode(projectId="${capsule.projectId}", capsuleId="${capsule.id}", reason=${reasonLiteral})`,
    ].join('\n');
    return {
        text,
        details: {
            command: 'ReadCode',
            mode: 'prepared',
            capsuleId: capsule.id,
            projectId: capsule.projectId,
            fileCount: (capsule.files || []).length,
            stepCount: capsule.stepCount || 0,
            totalAdded: capsule.totalAdded || 0,
            totalRemoved: capsule.totalRemoved || 0,
            ...(capsule.proposedReason ? { proposedReason: capsule.proposedReason } : {}),
            files: previews,
        },
    };
}

module.exports = {
    DEFAULT_CAPSULE_TTL_MS,
    DEFAULT_MAX_CAPSULES,
    DEFAULT_MAX_DRAFT_BYTES,
    DEFAULT_MAX_TOTAL_DRAFT_BYTES,
    DEFAULT_MAX_DRAFTS_PER_OWNER,
    isTerminalCommitResult,
    createCapsuleStore,
    formatCapsuleIssuedNote,
    renderPreparedRead,
};
