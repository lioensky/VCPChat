'use strict';
/**
 * ProjectForge 会话绑定与漏参兜底内核（sessionBinding.js）。
 *
 * 设计铁律（Postel 定律 · 正常显式传参，漏参确定性接球，歧义保守入草稿）：
 * 1. 只在调用参数显式缺失时兜底；模型显式传入的值永远拥有最高优先级（不做 Number('') === 0 折算）。
 * 2. 所有状态按可信执行主体隔离：(topicKey, actorKey)；影分身自带独立 delegation/sessionId，绝不串槽。
 * 3. projectId 四级接球瀑布：
 *    - T0: 显式传入 → 原样放行，并在成功后登记至会话已触达槽（不破坏显式多工程语义）。
 *    - T1: 带有 capsuleId / ticketId → 直接反查内存胶囊锁死的真实 projectId。
 *    - T2: ① 若当前 (topicKey, actorKey) 仅绑定 1 个有效工程 → 直接补齐并标头；
 *          ② 若当前已绑多个工程，且是非高危且带既有文件路径的 EditCode/ReadCode/Outline/EvalSymbol →
 *             仅当相对路径在候选工程中**唯一存在**（可选校验单步 target 命中）时补齐并标头。
 *    - T3: 无绑定 / 多工程歧义 / 高危命令 / CreateFile → 不盲猜，返回 structured miss 供准入层保草稿并列候选。
 * 4. command 仅在漏传且特征 100% 互斥时推断（code→Query / capsuleId→原命令或只读查阅 / conclusion→SubmitReport），
 *    绝不自动推断 Bash / RemoveFile / Rollback / DeleteProjects / RestoreProjects / PurgeProjects。
 * 5. 本模块纯内存 + 可选异步冷恢复（复用现有 project_work_topics 表），不直接持有数据库句柄。
 */

const fs = require('node:fs');
const path = require('node:path');
const A = require('./args');

const MAX_SESSIONS = 256;
const MAX_PROJECTS_PER_SESSION = 16;

const HIGH_RISK_COMMANDS = new Set([
    'confirmedit',
    'bash',
    'removefile',
    'rollback',
    'deleteprojects',
    'restoreprojects',
    'purgeprojects',
    'mountrepo',
    'removemount',
]);

const NO_PROJECT_COMMANDS = new Set([
    'listworkspaces',
    'createworkspace',
    'createproject',
    'listprojects',
    'searchprojects',
    'deleteprojects',
    'restoreprojects',
    'purgeprojects',
    'resolveedit',
    'searchhistory',
]);

const PATH_VERIFY_COMMANDS = new Set([
    'editcode',
    'readcode',
    'outline',
    'evalsymbol',
]);

function normalizeText(value) {
    if (typeof value !== 'string') return '';
    return value.trim();
}

function maidFromRawArgs(rawArgs) {
    const lower = A.lowerKeys(rawArgs || {});
    let raw = lower.maid;
    if (raw === undefined || raw === null || raw === '') return '';
    if (typeof raw === 'string' && raw.trim().startsWith('{')) {
        try { raw = JSON.parse(raw); } catch { /* plain text */ }
    }
    const name = typeof raw === 'object' ? (raw.name || raw.signature || raw.id || '') : raw;
    return normalizeText(String(name || '')).slice(0, 100);
}

/**
 * 解析可信操作主体与会话键：
 * 优先使用宿主注入的 executionContext.vcpContext，绝不轻易被伪造/漂移的 toolArgs.maid 覆盖。
 */
function resolveActorIdentity(rawArgs, executionContext = {}) {
    const vcpCtx = executionContext && typeof executionContext.vcpContext === 'object'
        ? executionContext.vcpContext
        : null;
    const trustedMaid = normalizeText(vcpCtx?.maid || vcpCtx?.agentName || vcpCtx?.agentId || '');
    const argMaid = maidFromRawArgs(rawArgs);
    const actor = trustedMaid || argMaid || '';
    const actorSource = trustedMaid ? 'vcpContext' : (argMaid ? 'args' : 'none');

    const trustedTopic = normalizeText(vcpCtx?.topicId || vcpCtx?.currentTopicId || '');
    const trustedSession = normalizeText(vcpCtx?.sessionId || executionContext?.sessionId || '');
    // 若宿主为影分身注入了独立的 delegation / sessionId，则以 sessionId 优先隔离并发分身槽位
    const isDelegationSession = Boolean(trustedSession && /^aa-del/i.test(trustedSession));
    const topicKey = isDelegationSession
        ? `del:${trustedSession}`
        : (trustedTopic ? `topic:${trustedTopic}` : (trustedSession ? `sess:${trustedSession}` : ''));

    return {
        actor: actor ? actor.slice(0, 100) : '',
        actorSource,
        topicId: isDelegationSession ? '' : trustedTopic,
        sessionId: trustedSession,
        topicKey,
        isDelegationSession,
        slotKey: topicKey ? `${topicKey}::${(actor || '_anon').toLowerCase()}` : '',
        hasTrustedTopic: Boolean(trustedTopic && !isDelegationSession),
    };
}

/**
 * 仅在 command 显式缺失且参数特征 100% 互斥时推断命令。
 * 严禁推断 Bash / RemoveFile / Rollback / DeleteProjects / RestoreProjects / PurgeProjects。
 */
function inferSafeCommand(lowerArgs, { capsuleEntry = null } = {}) {
    if (!lowerArgs || typeof lowerArgs !== 'object') return null;

    // 危险字段护栏：出现明确危险/回退意图参数时绝不猜测执行
    const hasScript = lowerArgs.script !== undefined || lowerArgs.cmd !== undefined;
    const hasBatchRollback = lowerArgs.batch !== undefined || lowerArgs.tonode !== undefined || lowerArgs.confirm !== undefined;
    if (hasScript || hasBatchRollback) return null;

    // 1. capsuleId 强锚点
    const capsuleId = A.str(lowerArgs, 'capsuleId', 'capsule');
    if (capsuleId) {
        if (capsuleEntry && capsuleEntry.kind === 'draft') {
            const hasReadOnlySlice = (lowerArgs.slot !== undefined || lowerArgs.lines !== undefined || lowerArgs.find !== undefined)
                && lowerArgs.draftedits === undefined
                && lowerArgs.draft_edits === undefined
                && lowerArgs.acceptfix === undefined
                && lowerArgs.rename === undefined
                && lowerArgs.reason === undefined;
            if (hasReadOnlySlice) return { command: 'ReadCode', source: 'capsuleId(inspect)' };
            if (capsuleEntry.command) return { command: String(capsuleEntry.command), source: 'capsuleId(draft)' };
        }
        return { command: 'EditCode', source: 'capsuleId' };
    }

    // 2. ticketId + pick → ResolveEdit
    if (A.str(lowerArgs, 'ticketId', 'ticket') && lowerArgs.pick !== undefined) {
        return { command: 'ResolveEdit', source: 'ticketId+pick' };
    }

    // 3. 互斥单特征：Query code
    const hasCode = typeof lowerArgs.code === 'string' && lowerArgs.code.trim().length > 0;
    const hasEditPayload = lowerArgs.files !== undefined || lowerArgs.edits !== undefined
        || lowerArgs.target !== undefined || lowerArgs.replace !== undefined
        || lowerArgs.content !== undefined || lowerArgs.start !== undefined
        || lowerArgs.after !== undefined || lowerArgs.before !== undefined
        || A.hasNumberedSteps(lowerArgs);
    const hasReport = typeof lowerArgs.conclusion === 'string' && lowerArgs.conclusion.trim().length > 0;
    const hasTodoOp = ['add', 'done', 'doing', 'pending', 'blocked', 'remove'].some(k => lowerArgs[k] !== undefined);

    if (hasCode && !hasEditPayload && !hasReport && !hasTodoOp) {
        return { command: 'Query', source: 'code' };
    }
    if (hasReport && !hasCode && !hasEditPayload && !hasTodoOp) {
        return { command: 'SubmitReport', source: 'conclusion' };
    }
    return null;
}

function extractRelativePathCandidates(lowerArgs) {
    const out = [];
    const single = A.str(lowerArgs, 'path', 'file', 'filePath');
    if (single) {
        const clean = single.split('#')[0].split(':')[0].trim();
        if (clean && !clean.startsWith('@') && !path.isAbsolute(clean)) out.push(clean);
    }
    if (lowerArgs.files !== undefined) {
        let parsed = null;
        if (Array.isArray(lowerArgs.files)) parsed = lowerArgs.files;
        else if (typeof lowerArgs.files === 'string') {
            try { parsed = JSON.parse(lowerArgs.files); } catch { parsed = null; }
        }
        if (Array.isArray(parsed)) {
            for (const entry of parsed) {
                const raw = entry && typeof entry === 'object' ? A.str(A.lowerKeys(entry), 'path', 'file', 'filePath') : '';
                const clean = raw.split('#')[0].split(':')[0].trim();
                if (clean && !clean.startsWith('@') && !path.isAbsolute(clean)) out.push(clean);
            }
        }
    }
    return [...new Set(out)];
}

function extractSingleTargetHint(lowerArgs) {
    if (lowerArgs.files !== undefined || lowerArgs.edits !== undefined) return '';
    const t = typeof lowerArgs.target === 'string' ? lowerArgs.target.trim() : '';
    if (!t || t.includes('\n...') || t.includes('\r\n...')) return '';
    return t.length >= 6 ? t.slice(0, 240) : '';
}

function stripLeadingLinePrefix(text) {
    return String(text || '').replace(/^\s*\d+\s*\|\s?/, '');
}

function fileExistsWithOptionalTarget(rootDir, relPath, targetHint) {
    const abs = path.resolve(rootDir, ...relPath.split(/[/\\]+/).filter(Boolean));
    const normRoot = path.resolve(rootDir);
    const rel = path.relative(normRoot, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    let stat;
    try {
        stat = fs.statSync(abs);
    } catch {
        return false;
    }
    if (!stat.isFile()) return false;
    if (!targetHint) return true;
    if (stat.size > 2 * 1024 * 1024) return true;
    try {
        const text = fs.readFileSync(abs, 'utf8');
        if (text.includes(targetHint)) return true;
        const trimmedFirst = stripLeadingLinePrefix(targetHint.split(/\r?\n/)[0]).trim();
        return Boolean(trimmedFirst && trimmedFirst.length >= 8 && text.includes(trimmedFirst));
    } catch {
        return true;
    }
}

function createSessionBindingStore() {
    /** @type {Map<string, { updatedAt: number, projects: Map<string, { id: string, name: string, root: string, lastUsedAt: number }>, todos: Map<string, number> }>} */
    const sessions = new Map();

    function ensureSlot(slotKey) {
        let slot = sessions.get(slotKey);
        if (slot) {
            sessions.delete(slotKey);
            sessions.set(slotKey, slot);
            slot.updatedAt = Date.now();
            if (!slot.todos) slot.todos = new Map();
            return slot;
        }
        if (sessions.size >= MAX_SESSIONS) {
            const oldestKey = sessions.keys().next().value;
            if (oldestKey !== undefined) sessions.delete(oldestKey);
        }
        slot = { updatedAt: Date.now(), projects: new Map(), todos: new Map() };
        sessions.set(slotKey, slot);
        return slot;
    }

    function recordTodoClaim(identity, projectId, seq) {
        const n = Number(seq);
        if (!identity?.slotKey || !projectId || !Number.isInteger(n) || n < 1) return;
        const slot = ensureSlot(identity.slotKey);
        slot.todos.set(projectId, n);
    }

    function clearTodoClaims(identity, projectId, seqs = null) {
        if (!identity?.slotKey || !projectId) return;
        const slot = sessions.get(identity.slotKey);
        if (!slot?.todos) return;
        const current = slot.todos.get(projectId);
        if (current === undefined) return;
        if (seqs === null) {
            slot.todos.delete(projectId);
            return;
        }
        const dropSet = new Set(seqs.map(v => Number(v)).filter(Number.isInteger));
        if (dropSet.has(current)) slot.todos.delete(projectId);
    }

    function getTodoClaim(identity, projectId) {
        if (!identity?.slotKey || !projectId) return null;
        const slot = sessions.get(identity.slotKey);
        const val = slot?.todos?.get(projectId);
        return Number.isInteger(val) && val >= 1 ? val : null;
    }

    function recordProject(identity, project, rootPath = null) {
        if (!identity?.slotKey || !project?.id) return;
        const slot = ensureSlot(identity.slotKey);
        const existing = slot.projects.get(project.id);
        slot.projects.delete(project.id);
        slot.projects.set(project.id, {
            id: project.id,
            name: String(project.name || existing?.name || project.id),
            root: rootPath ? path.resolve(rootPath) : (existing?.root || (project.root ? path.resolve(project.root) : '')),
            lastUsedAt: Date.now(),
        });
        while (slot.projects.size > MAX_PROJECTS_PER_SESSION) {
            const oldestId = slot.projects.keys().next().value;
            if (oldestId !== undefined) slot.projects.delete(oldestId);
        }
    }

    function forgetProjects(projectIds = []) {
        const dropSet = new Set(projectIds.filter(Boolean));
        if (!dropSet.size) return;
        for (const slot of sessions.values()) {
            for (const id of dropSet) {
                slot.projects.delete(id);
                slot.todos?.delete(id);
            }
        }
    }

    function getCandidates(identity) {
        if (!identity?.slotKey) return [];
        const slot = sessions.get(identity.slotKey);
        if (!slot) return [];
        return [...slot.projects.values()].sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    }

    async function hydrateFromWorkTopicsIfEmpty(identity, { store, resolver }) {
        if (!identity?.hasTrustedTopic || !store || typeof store.listAllProjectSummaries !== 'function') {
            return getCandidates(identity);
        }
        const current = getCandidates(identity);
        if (current.length) return current;
        try {
            const page = await store.listAllProjectSummaries({ includeDeleted: false, limit: 100 });
            const items = Array.isArray(page?.items) ? page.items : [];
            const actorLower = (identity.actor || '').toLowerCase();
            for (const item of items) {
                const topics = Array.isArray(item.work_topics) ? item.work_topics : [];
                const hit = topics.find(wt => {
                    if (!wt || wt.topic_id !== identity.topicId) return false;
                    if (!actorLower) return true;
                    return String(wt.maid || '').trim().toLowerCase() === actorLower;
                });
                if (hit) {
                    let rootPath = item.root || '';
                    try {
                        if (resolver?.projectRoot) rootPath = resolver.projectRoot(item).root || rootPath;
                    } catch { /* ignore */ }
                    recordProject(identity, item, rootPath);
                }
            }
        } catch {
            // 冷恢复失败不阻断正常显式报错链路
        }
        return getCandidates(identity);
    }

    function formatCandidateList(candidates) {
        return candidates.map(c => `- \`${c.id}\` · ${c.name}`).join('\n');
    }

    /**
     * 四级接球瀑布解析缺失的 projectId。
     * 返回：
     * - { resolved: true, projectId, source, note, explicit }
     * - { resolved: false, reason, candidates, message }
     */
    async function resolveMissingProjectId({
        command,
        lowerArgs,
        identity,
        capsuleEntry = null,
        store = null,
        resolver = null,
    }) {
        const cmd = String(command || '').toLowerCase();
        if (NO_PROJECT_COMMANDS.has(cmd)) {
            return { resolved: true, projectId: '', source: 'not-required', note: null, explicit: false };
        }

        // T1: capsuleId 强锚点反查
        if (capsuleEntry?.projectId) {
            return {
                resolved: true,
                projectId: capsuleEntry.projectId,
                source: 'capsule',
                note: `ℹ️ 已从胶囊 \`${capsuleEntry.id || capsuleEntry.capsuleId || ''}\` 关联工程 \`${capsuleEntry.projectId}\``,
                explicit: false,
            };
        }

        // T2 准备：取本 (topic/delegation, actor) 绑定候选，必要时从 project_work_topics 冷恢复
        let candidates = await hydrateFromWorkTopicsIfEmpty(identity, { store, resolver });

        // 过滤已删除/不可解析工程（若有 store）
        if (store && typeof store.getProject === 'function' && candidates.length) {
            const alive = [];
            for (const cand of candidates) {
                try {
                    const p = await store.getProject(cand.id);
                    if (p && !p.deleted_at) {
                        let rootPath = cand.root || p.root || '';
                        try {
                            if (resolver?.projectRoot) rootPath = resolver.projectRoot(p).root || rootPath;
                        } catch { /* ignore */ }
                        alive.push({ ...cand, name: p.name || cand.name, root: rootPath });
                    }
                } catch { /* keep silent */ }
            }
            candidates = alive;
        }

        if (!candidates.length) {
            return {
                resolved: false,
                reason: 'no-binding',
                candidates: [],
                message: '缺少 projectId，且当前会话尚未绑定任何工程。请先显式传入 projectId（可用 ListProjects 查询）。',
            };
        }

        // T2-①: 唯一绑定工程
        if (candidates.length === 1) {
            const only = candidates[0];
            if (HIGH_RISK_COMMANDS.has(cmd)) {
                return {
                    resolved: false,
                    reason: 'high-risk-requires-explicit',
                    candidates,
                    message: `命令 \`${command}\` 属于高危/外部副作用操作，省略 projectId 时不做隐式兜底。请显式指定 projectId：\n${formatCandidateList(candidates)}`,
                };
            }
            return {
                resolved: true,
                projectId: only.id,
                source: 'session-single',
                note: `ℹ️ 已兜底 projectId=\`${only.id}\`（本会话唯一绑定工程：${only.name}）`,
                explicit: false,
            };
        }

        // T2-②: 多工程下仅对非高危且带既有相对路径的命令做唯一路径反证
        if (!HIGH_RISK_COMMANDS.has(cmd) && PATH_VERIFY_COMMANDS.has(cmd)) {
            const relPaths = extractRelativePathCandidates(lowerArgs);
            if (relPaths.length > 0) {
                const targetHint = cmd === 'editcode' ? extractSingleTargetHint(lowerArgs) : '';
                const matched = candidates.filter(cand =>
                    cand.root && relPaths.every(rel => fileExistsWithOptionalTarget(cand.root, rel, ''))
                );
                let finalMatches = matched;
                if (matched.length > 1 && targetHint) {
                    const byTarget = matched.filter(cand =>
                        relPaths.length === 1 && fileExistsWithOptionalTarget(cand.root, relPaths[0], targetHint)
                    );
                    if (byTarget.length === 1) finalMatches = byTarget;
                }
                if (finalMatches.length === 1) {
                    const hit = finalMatches[0];
                    return {
                        resolved: true,
                        projectId: hit.id,
                        source: 'path-unique',
                        note: `ℹ️ 已兜底 projectId=\`${hit.id}\`（路径 \`${relPaths[0]}\` 在本会话候选工程中唯一命中：${hit.name}）`,
                        explicit: false,
                    };
                }
            }
        }

        // T3: 仍歧义 → 保草稿拒盲猜
        return {
            resolved: false,
            reason: 'ambiguous-binding',
            candidates,
            message: `缺少 projectId，当前会话同时绑定了 ${candidates.length} 个工程，为防误改拒绝盲猜。请补充 projectId：\n${formatCandidateList(candidates)}`,
        };
    }

    function clear() {
        sessions.clear();
    }

    return {
        resolveActorIdentity,
        inferSafeCommand,
        recordProject,
        recordTodoClaim,
        clearTodoClaims,
        getTodoClaim,
        forgetProjects,
        getCandidates,
        resolveMissingProjectId,
        clear,
    };
}

/**
 * 为回执对象首行追加醒目但不吵闹的自动兜底提示标签。
 */
function prependNotice(result, notes = []) {
    const cleanNotes = (notes || []).map(s => String(s || '').trim()).filter(Boolean);
    if (!cleanNotes.length || !result) return result;
    const prefix = cleanNotes.join('\n') + '\n';
    const patchParts = parts => parts.map((part, idx) => {
        if (idx === 0 && part && part.type === 'text' && typeof part.text === 'string') {
            return { ...part, text: prefix + part.text };
        }
        return part;
    });
    const next = { ...result };
    let patched = false;
    if (Array.isArray(result.content) && result.content.length) {
        next.content = patchParts(result.content);
        patched = true;
    }
    if (Array.isArray(result.contentForAI) && result.contentForAI.length) {
        next.contentForAI = patchParts(result.contentForAI);
        patched = true;
    }
    if (typeof result.result === 'string') {
        next.result = prefix + result.result;
        patched = true;
    }
    if (patched) {
        next.details = {
            ...(result.details || {}),
            autoFallback: cleanNotes,
        };
    }
    return patched ? next : result;
}

module.exports = {
    HIGH_RISK_COMMANDS,
    NO_PROJECT_COMMANDS,
    PATH_VERIFY_COMMANDS,
    resolveActorIdentity,
    inferSafeCommand,
    createSessionBindingStore,
    prependNotice,
};
