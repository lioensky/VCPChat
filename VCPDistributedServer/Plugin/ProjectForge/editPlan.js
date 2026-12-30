'use strict';
/**
 * ProjectForge 公共修改计划与统一事务内核（EditPlan + Prepare + Commit）。
 *
 * 职责边界：
 * - 作为所有修改入口（Query / EditCode / 未来重构原语 / 可选胶囊薄壳）的公共底层基础设施；
 * - 本模块不依赖施工胶囊（editCapsule）也不依赖具体 AST 原语实现（如 queryUnit）；
 * - 负责：
 *   1. 将暂存修改编译归一化为公共 EditPlan（含节点补丁编译、重叠校验、UTF-8/预算/行尾校验）；
 *   2. 统一 Prepare（原生 dryRun 预检 + 写权限门 + 并发语法门禁 + 双哈希字节验真 + 锁定 expectedHash）；
 *   3. 统一 Commit（二次写权限校验 + 写前快照 + 原生原子执行 + 完整/精简回执渲染 + 波及分析）。
 */

const { createHash } = require('node:crypto');
const { recentWriteHint } = require('./nativeEdit');

const P = '[ProjectForge]';
const MAX_PLAN_STEPS = 256;
const MAX_NODE_EDIT_BYTES = 512 * 1024;
const VALID_STAGED_KINDS = new Set(['pf.editPlan.v1', 'pf.editCapsule.v1']);

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

function omitStepReason(step) {
    if (!step || typeof step !== 'object') return {};
    const clean = { ...step };
    delete clean.reason;
    return clean;
}

function planError(prefix, message, code = null) {
    const err = new Error(`${prefix}: ${message}`);
    if (code) err.code = code;
    return err;
}

/**
 * 将单个文件的节点字节补丁折叠为行段替换，并产出前后 sha256 以便原生预检逐字节复核。
 */
function compileFilePatches({ path, bytes, version }, patches, prefix = 'q.unit', capture) {
    patches.sort((x, y) => x.a - y.a);
    const chunks = [];
    let pos = 0;
    let previous = -1;
    for (const { a, b, parts } of patches) {
        if (a < pos || a === previous) throw planError(prefix, 'overlap in ' + path);
        chunks.push(bytes.subarray(pos, a), ...parts);
        pos = b;
        previous = a;
    }
    chunks.push(bytes.subarray(pos));
    const next = Buffer.concat(chunks);
    // Host-only scratch, not a verified preview. Never put buffers on a serialized plan.
    if (capture) capture(path, next, patches.map(({start,end}) => ({path,start,end})));
    const bom = bytes.subarray(0, 3).equals(Buffer.from([239, 187, 191])) ? 3 : 0;
    const first = patches[0].a;
    const start = Math.max(bom, first ? bytes.lastIndexOf(10, first - 1) + 1 : 0);
    const lf = bytes.indexOf(10, pos);
    const stop = lf < 0 ? bytes.length : lf;
    const line = offset => bytes.toString('utf8', 0, offset).split('\n').length;
    const content = next
        .toString('utf8', start, next.length - (bytes.length - stop))
        .replace(/\r$/, '')
        .replace(/\r\n/g, '\n');
    return {
        path,
        beforeHash: version,
        afterHash: sha256(next),
        // Native line replacement strips one terminal LF, then restores the source
        // terminator. Empty means delete the line; encode a blank body as one LF.
        edits: [{ lines: `${line(start)}-${line(stop)}`, content: content === '' || content.endsWith('\n') ? content + '\n' : content }],
    };
}

/**
 * 将 Query 沙箱导出的暂存修改编译为公共 EditPlan。
 * - 若含 node 步，使用外部注入的 resolveNode(handle) 定位原字节区间并编译；
 * - 暂不支持同次查询混用 node 步与文本步，发现混用直接拒绝。
 */
function compileStagedPlan(staged, options = {}) {
    if (!staged || typeof staged !== 'object') return null;
    if (staged.kind !== undefined && !VALID_STAGED_KINDS.has(staged.kind)) return null;
    const edits = Array.isArray(staged.edits) ? staged.edits : [];
    const prefix = options.errorPrefix || 'q.unit';
    const hasNodeSteps = edits.some(e => e && e.op === 'node');

    if (!hasNodeSteps) {
        const rawPlan = Array.isArray(staged.plan) ? staged.plan : [];
        const plan = rawPlan.map(entry => ({
            path: entry.path,
            edits: (Array.isArray(entry.edits) ? entry.edits : []).map(omitStepReason),
        }));
        return {
            ...staged,
            planKind: 'pf.editPlan.v1',
            plan,
            files: plan.map(p => p.path),
            byteVerified: false,
            nodePreview: false,
        };
    }

    const resolveNode = typeof options.resolveNode === 'function' ? options.resolveNode : null;
    if (!resolveNode) throw planError(prefix, 'node resolver unavailable');
    if (edits.length > MAX_PLAN_STEPS || edits.length !== staged.count) {
        throw planError(prefix, 'invalid edit count');
    }

    const groups = new Map();
    let added = 0;
    for (const edit of edits) {
        if (!edit || edit.op !== 'node') {
            throw planError(prefix, 'do not mix node and text steps in one query');
        }
        const node = resolveNode(edit.handle);
        if (!node) throw planError(prefix, 'unknown node');
        const { file, start, end, argc, argListEnd, comma, paramc, paramListEnd, paramComma } = node;
        const { bytes } = file;
        const { action, value } = edit;

        if (!groups.has(file)) {
            const raw = bytes.toString('utf8');
            file.eol = raw.includes('\r\n') ? '\r\n' : '\n';
            if (raw.split(file.eol).some(s => /[\r\n]/.test(s))) {
                throw planError(prefix, 'mixed or unsupported line endings');
            }
            groups.set(file, []);
        }

        const encode = s => {
            if (typeof s !== 'string' || s.includes('\0') || Buffer.from(s).toString() !== s) {
                throw planError(prefix, 'expected UTF-8 edit text');
            }
            added += Buffer.byteLength(s);
            if (added > MAX_NODE_EDIT_BYTES) throw planError(prefix, 'edit budget exceeded');
            return Buffer.from(s.replace(/\r\n?/g, '\n').replace(/\n/g, file.eol));
        };

        let a = start;
        let b = end;
        let parts;
        switch (action) {
            case 'replace':
                parts = [encode(value)];
                break;
            case 'wrap':
                if (!Array.isArray(value) || value.length !== 2) {
                    throw planError(prefix, 'wrap requires [before, after]');
                }
                parts = [encode(value[0]), bytes.subarray(a, b), encode(value[1])];
                break;
            case 'insertBefore':
                b = a;
                parts = [encode(value)];
                break;
            case 'insertAfter':
                a = b;
                parts = [encode(value)];
                break;
            case 'appendArg':
                if (
                    !Number.isInteger(argc)
                    || !Number.isSafeInteger(argListEnd)
                    || argListEnd < 1
                    || argListEnd > bytes.length
                    || bytes[argListEnd - 1] !== 41
                    || typeof value !== 'string'
                    || !value.trim()
                ) {
                    throw planError(prefix, 'appendArg requires a call and expression');
                }
                a = b = argListEnd - 1;
                parts = [encode((argc && !comma ? ', ' : '') + value)];
                break;
            case 'appendParam':
                if (
                    !Number.isInteger(paramc)
                    || !Number.isSafeInteger(paramListEnd)
                    || paramListEnd < 1
                    || paramListEnd > bytes.length
                    || bytes[paramListEnd - 1] !== 41
                    || typeof value !== 'string'
                    || !value.trim()
                ) {
                    throw planError(prefix, 'appendParam requires a function def with parameter list and parameter text');
                }
                a = b = paramListEnd - 1;
                parts = [encode((paramc && !paramComma ? ', ' : '') + value)];
                break;
            default:
                throw planError(prefix, 'unknown action');
        }
        groups.get(file).push({ a, b, parts, start, end });
    }

    const plan = [];
    for (const [file, patches] of groups) {
        plan.push(compileFilePatches(file, patches, prefix, options.captureCandidate));
    }
    return {
        ...staged,
        planKind: 'pf.editPlan.v1',
        plan,
        files: plan.map(p => p.path),
        byteVerified: true,
        nodePreview: true,
    };
}

/**
 * 校验原生 dryRun 预检结果与字节编译期快照的精确一致性（fail-closed）。
 */
function verifyPreparedPreview(plan, results, prefix = 'q.unit') {
    if (!plan || (!plan.byteVerified && !plan.nodePreview)) return;
    const list = Array.isArray(results) ? results : [];
    const matched = new Map(list.map(f => [f.filePath, f]));
    if (matched.size !== plan.plan.length || list.length !== matched.size) {
        throw planError(prefix, 'preview file mismatch', 'PF_PLAN_PREVIEW_MISMATCH');
    }
    for (const p of plan.plan) {
        const f = matched.get(p.path);
        if (!f || f.beforeHash !== p.beforeHash) throw planError(prefix, 'stale snapshot: ' + p.path, 'PF_PLAN_PREVIEW_MISMATCH');
        if (f.afterHash !== p.afterHash) throw planError(prefix, 'preview byte mismatch: ' + p.path, 'PF_PLAN_PREVIEW_MISMATCH');
    }
}

/**
 * 抽取拒绝态下的可读定位摘要（供预检失败与直写失败共用）。
 */
function formatRejectionReason(res) {
    const state = res?.state || res?.status || 'rejected';
    const where = res?.filePath ? ` (${res.filePath}${res.line ? `:${res.line}` : ''})` : '';
    const outcome = res?.outcome || res;
    let detail = res?.message || '';
    if (!detail && Array.isArray(outcome?.errors) && outcome.errors.length) {
        detail = outcome.errors
            .slice(0, 3)
            .map(e => (e.step ? `步 #${e.step}: ` : '') + (e.message || String(e)))
            .join('；');
    }
    if (!detail && Array.isArray(outcome?.ambiguities) && outcome.ambiguities.length) {
        detail = `存在 ${outcome.ambiguities.length} 处多候选歧义，请缩小 target 或改用 symbol 窗口`;
    }
    if (!detail && state === 'syntaxRejected' && res?.review) {
        const errs = res.review.newErrors || res.review.errors || [];
        if (Array.isArray(errs) && errs.length) {
            const first = errs[0];
            detail = first.message ? `语法错误${first.line ? ` (L${first.line})` : ''}: ${first.message}` : '引入新语法错误';
        } else {
            detail = '引入新语法错误';
        }
    }
    if (!detail) {
        detail = state === 'ambiguous' ? '存在多处匹配候选，请缩小 target 或改用 symbol 窗口' : '预检未通过';
    }
    const hint = recentWriteHint(res);
    if (hint) detail += '；' + hint;
    return { state, where, detail, summary: `${state}${where}: ${detail}` };
}

/**
 * 统一 Prepare 阶段：对公共 EditPlan 执行原生 dryRun 预检、权限校验、语法门禁与双哈希锁。
 * 不写磁盘、不建胶囊。
 */
async function prepareEditPlan(deps, { ctx, plan, maid, operationId, reason = 'EditPlan dryRun preflight' }) {
    const { nativeEdit, clientRequest, fileOf, newOperationId } = deps;
    if (!plan || !Array.isArray(plan.plan) || !plan.plan.length) {
        throw new Error(`${P} 修改计划为空，无法预检。`);
    }
    const planFiles = plan.plan.map(entry => ({
        path: entry.path,
        edits: (Array.isArray(entry.edits) ? entry.edits : []).map(omitStepReason),
    }));
    const dryReq = nativeEdit.buildBatchEditRequest({
        projectId: ctx.project.id,
        reason,
        maid,
        operationId: operationId || newOperationId(),
        dryRun: true,
        checkWritable: rel => fileOf(ctx, rel, { write: true }).rel,
    }, { files: planFiles, revertOnSyntaxError: true });

    const dryRes = await clientRequest(dryReq.method, dryReq.params);
    if (dryRes && dryRes.dryRun === true && dryRes.status === 'ok' && Array.isArray(dryRes.files)) {
        verifyPreparedPreview(plan, dryRes.files);
        const hashByPath = new Map(dryRes.files.map(f => [f.filePath, f.beforeHash]));
        const lockedFiles = dryReq.params.files.map(entry => {
            const expectedHash = hashByPath.get(entry.filePath);
            return expectedHash ? { ...entry, expectedHash } : { ...entry };
        });
        const previews = dryRes.files.map(f => ({
            filePath: f.filePath,
            beforeHash: f.beforeHash,
            afterHash: f.afterHash,
            unchanged: Boolean(f.unchanged),
            added: f.diff?.added || 0,
            removed: f.diff?.removed || 0,
        }));
        const totalAdded = previews.reduce((sum, f) => sum + f.added, 0);
        const totalRemoved = previews.reduce((sum, f) => sum + f.removed, 0);
        return {
            ok: true,
            prepared: {
                projectId: ctx.project.id,
                projectRoot: ctx.rootInfo.root,
                files: lockedFiles,
                changedPaths: lockedFiles.map(f => f.filePath),
                stepCount: plan.count ?? planFiles.reduce((n, f) => n + f.edits.length, 0),
                previews,
                totalAdded,
                totalRemoved,
            },
            raw: dryRes,
        };
    }

    const rejected = formatRejectionReason(dryRes);
    return {
        ok: false,
        state: rejected.state,
        filePath: dryRes?.filePath || null,
        line: dryRes?.line ?? null,
        message: rejected.detail,
        error: rejected.summary,
        raw: dryRes,
    };
}

/**
 * 渲染精简直写回执（用于 Query(commit=true, reason) 直写，不吐长篇 unified diff，降低回执 token）。
 */
function renderCompactBatchResult(result, { projectId, stepCount, previews, reason, maid, operationId }) {
    const isCommitted = result && (result.status === 'ok' || result.state === 'committed');
    const isUnchanged = result && result.status === 'unchanged';
    if (isCommitted || isUnchanged) {
        const files = Array.isArray(result.files) ? result.files : [];
        const previewByPath = new Map((previews || []).map(p => [p.filePath, p]));
        const lineCounts = result.review?.lineCounts || {};
        const nodeIds = result.nodeIds || [];
        let totalAdded = 0;
        let totalRemoved = 0;
        const fileLines = files.map((file, i) => {
            const nodeId = file.nodeId ?? nodeIds[i];
            const stats = lineCounts[file.filePath] || previewByPath.get(file.filePath);
            const added = file.added ?? stats?.added ?? 0;
            const removed = file.removed ?? stats?.removed ?? 0;
            totalAdded += Number(added) || 0;
            totalRemoved += Number(removed) || 0;
            return `- ${file.filePath} · ${nodeId == null ? '—' : `n${nodeId}`} · +${added}/-${removed}`;
        });
        const batchId = result.batchId ?? null;
        const lines = [];
        if (isUnchanged) {
            lines.push(`[Query 直写无净变更] 未写入磁盘（${files.length} 个文件 / ${stepCount} 步，内容无变化）`);
        } else {
            const coord = batchId !== null ? `@${projectId} · b${batchId}` : `@${projectId}`;
            lines.push(`[Query 已原子提交] ${coord}（${files.length} 个文件 / ${stepCount} 步 / +${totalAdded}/-${totalRemoved}）`);
        }
        if (fileLines.length) lines.push(...fileLines);
        if (result.review?.unsupported?.length) {
            lines.push(`- ⚠️ 语法检查不支持：${result.review.unsupported.join('、')}`);
        }
        if (!isUnchanged && batchId !== null) {
            lines.push(`- 完整 diff 已入账本：GetNodeDiff(batch="b${batchId}") 或 q.diff("b${batchId}")`);
        }
        const details = {
            status: isUnchanged ? 'unchanged' : 'ok',
            operationId: result.operationId || operationId || null,
            batchId,
            nodeIds,
            reason,
            maid: maid || null,
            fileCount: files.length,
            stepCount,
            totalAdded,
            totalRemoved,
            files,
            review: result.review || null,
        };
        return { committed: !isUnchanged, text: lines.join('\n'), details };
    }

    const rejected = formatRejectionReason(result);
    const outcome = result?.outcome || result || {};
    const details = {
        status: outcome.status || result?.status || 'error',
        state: rejected.state,
        ...(result?.recentWrite ? { recentWrite: result.recentWrite } : {}),
        ...(result?.code ? { code: result.code } : {}),
        operationId: result?.operationId || operationId || null,
        filePath: result?.filePath || null,
        line: result?.line ?? null,
        reason,
        maid: maid || null,
        error: rejected.summary,
        errors: outcome.errors || (result?.message ? [{ message: result.message }] : []),
        ambiguities: outcome.ambiguities || [],
        review: result?.review || null,
    };
    return {
        committed: false,
        text: `[Query 直写未提交] 未写入磁盘 — ${rejected.summary}`,
        details,
    };
}

/**
 * 统一 Commit 阶段（批量文件事务）：
 * - EditCode(files) / EditCode(capsuleId) / Query(commit=true, reason) 共用同一套写权二次校验、快照、原子执行与波及分析。
 */
async function commitBatchFiles(deps, {
    ctx,
    files,
    reason,
    maid,
    todo,
    operationId,
    executionContext,
    command = 'EditCode',
    includeDiff = true,
    renderMode = 'full',
    stepCount = null,
    previews = null,
    onResult = null,
    onError = null,
}) {
    const { nativeEdit, clientRequest, fileOf, captureBeforeWrite, committedDiff, mergeDiffDetails, appendWriteImpact } = deps;
    const batchPaths = files.map(entry => fileOf(ctx, entry.filePath, { write: true }).rel);
    const beforeSnap = captureBeforeWrite(ctx.rootInfo.root, batchPaths);
    let result;
    try {
        result = await clientRequest('edit.execute', {
            operationId,
            projectId: ctx.project.id,
            reason,
            ...(maid ? { maid } : {}),
            ...(todo !== undefined ? { todo } : {}),
            files,
        });
        if (typeof onResult === 'function') onResult(result);
    } catch (err) {
        if (typeof onError === 'function') onError(err);
        throw err;
    }

    const committed = Boolean(result && (result.status === 'ok' || result.state === 'committed'));

    if (renderMode === 'compact') {
        const effectiveSteps = stepCount ?? files.reduce((n, f) => n + (Array.isArray(f.steps) ? f.steps.length : 0), 0);
        const compact = renderCompactBatchResult(result, {
            projectId: ctx.project.id,
            stepCount: effectiveSteps,
            previews,
            reason,
            maid,
            operationId,
        });
        if (!compact.committed) {
            return { result, committed: false, text: compact.text, details: compact.details };
        }
        const final = await appendWriteImpact(compact.text, compact.details, {
            projectRoot: ctx.rootInfo.root,
            beforeSnap,
            changedPaths: batchPaths,
            sessionKey: executionContext?.sessionId || maid || null,
        });
        return { result, committed: true, text: final.text, details: final.details };
    }

    const diff = includeDiff ? await committedDiff(result, ctx.project.id) : null;
    const rendered = nativeEdit.renderEditResult(result, {
        command,
        projectId: ctx.project.id,
        filePath: result.filePath || '',
        reason,
        maid,
        operationId,
        diff,
    });
    const final = await appendWriteImpact(rendered.result, mergeDiffDetails(rendered.details, diff), {
        projectRoot: ctx.rootInfo.root,
        beforeSnap,
        changedPaths: batchPaths,
        sessionKey: executionContext?.sessionId || maid || null,
    });
    return { result, committed, text: final.text, details: final.details };
}

/**
 * 统一 Commit 阶段（单文件编辑事务，供 EditCode(path) 复用统一写前快照与波及分析）。
 */
async function commitSingleFile(deps, {
    ctx,
    rawPath,
    parsedPath,
    args,
    reason,
    maid,
    todo,
    operationId,
    executionContext,
}) {
    const { nativeEdit, clientRequest, fileOf, captureBeforeWrite, committedDiff, mergeDiffDetails, appendWriteImpact } = deps;
    const file = fileOf(ctx, parsedPath, { write: true });
    const beforeSnap = captureBeforeWrite(ctx.rootInfo.root, [file.rel]);
    const request = nativeEdit.buildEditRequest({
        projectId: ctx.project.id,
        filePath: rawPath,
        reason,
        maid,
        todo,
        operationId,
    }, args);
    const result = await clientRequest(request.method, request.params);
    const diff = await committedDiff(result, ctx.project.id);
    const rendered = nativeEdit.renderEditResult(result, {
        command: 'EditCode',
        projectId: ctx.project.id,
        filePath: result.filePath || file.rel,
        reason,
        maid,
        operationId,
        steps: request.params.steps,
        diff,
    });
    const final = await appendWriteImpact(rendered.result, mergeDiffDetails(rendered.details, diff), {
        projectRoot: ctx.rootInfo.root,
        beforeSnap,
        changedPaths: [result.filePath || file.rel],
        sessionKey: executionContext?.sessionId || maid || null,
    });
    const committed = Boolean(result && (result.status === 'ok' || result.state === 'committed'));
    return { result, committed, text: final.text, details: final.details };
}

/**
 * 将公共 EditPlan 直接编译为原生批量编辑 files（供纯文本步直写一跳入 Rust 原子事务，免多余 dryRun IPC）。
 */
function buildDirectBatchFiles(deps, { ctx, plan, maid, operationId, reason }) {
    const { nativeEdit, fileOf, newOperationId } = deps;
    if (!plan || !Array.isArray(plan.plan) || !plan.plan.length) {
        throw new Error(`${P} 修改计划为空，无法提交。`);
    }
    const planFiles = plan.plan.map(entry => ({
        path: entry.path,
        edits: (Array.isArray(entry.edits) ? entry.edits : []).map(omitStepReason),
    }));
    const req = nativeEdit.buildBatchEditRequest({
        projectId: ctx.project.id,
        reason,
        maid,
        operationId: operationId || newOperationId(),
        checkWritable: rel => fileOf(ctx, rel, { write: true }).rel,
    }, { files: planFiles, revertOnSyntaxError: true });
    return {
        files: req.params.files,
        stepCount: plan.count ?? planFiles.reduce((n, f) => n + f.edits.length, 0),
    };
}

/**
 * 公共 EditPlan 直接原子提交入口（供 Query(commit=true, reason) 使用）：
 * - 绝不创建或消费施工胶囊；
 * - 路径越界 / 工作区不可写等安全边界错误直接向上抛出；
 * - 节点字节计划（byteVerified）先经 prepareEditPlan 完成双哈希验真与 expectedHash 锁定，再直调 commitBatchFiles；
 * - 文本计划直接编译为原生 batch files 一跳直达 commitBatchFiles，复用 Rust 原子预检 + 并发语法门禁 + 写前快照 + 波及分析；
 * - 默认采用 compact 精简回执，完整 diff 归档账本按需查询。
 */
async function executeStagedPlanDirect(deps, {
    ctx,
    plan,
    reason,
    maid,
    todo,
    operationId,
    executionContext,
}) {
    const needsByteVerify = Boolean(plan && (plan.byteVerified || plan.nodePreview));
    let filesToCommit;
    let stepCount;
    let previews = null;

    if (needsByteVerify) {
        let prep;
        try {
            prep = await prepareEditPlan(deps, {
                ctx,
                plan,
                maid,
                reason,
            });
        } catch (err) {
            if (err && err.code === 'PF_PLAN_PREVIEW_MISMATCH') {
                const msg = err.message || String(err);
                return {
                    result: null,
                    committed: false,
                    text: `[Query 直写未提交] 未写入磁盘 — ${msg}`,
                    details: {
                        status: 'error',
                        state: 'previewMismatch',
                        operationId: operationId || null,
                        reason,
                        maid: maid || null,
                        error: msg,
                        errors: [{ message: msg }],
                        ambiguities: [],
                        review: null,
                    },
                };
            }
            throw err;
        }
        if (!prep.ok) {
            const compact = renderCompactBatchResult(prep.raw || { state: prep.state, filePath: prep.filePath, line: prep.line, message: prep.message }, {
                projectId: ctx.project.id,
                stepCount: plan.count ?? 0,
                previews: null,
                reason,
                maid,
                operationId,
            });
            return { result: prep.raw || null, committed: false, text: compact.text, details: compact.details };
        }
        filesToCommit = prep.prepared.files;
        stepCount = prep.prepared.stepCount;
        previews = prep.prepared.previews;
    } else {
        const direct = buildDirectBatchFiles(deps, { ctx, plan, maid, operationId, reason });
        filesToCommit = direct.files;
        stepCount = direct.stepCount;
    }

    return commitBatchFiles(deps, {
        ctx,
        files: filesToCommit,
        reason,
        maid,
        todo,
        operationId,
        executionContext,
        command: 'Query',
        includeDiff: false,
        renderMode: 'compact',
        stepCount,
        previews,
    });
}

module.exports = {
    MAX_PLAN_STEPS,
    MAX_NODE_EDIT_BYTES,
    VALID_STAGED_KINDS,
    compileFilePatches,
    compileStagedPlan,
    verifyPreparedPreview,
    formatRejectionReason,
    prepareEditPlan,
    buildDirectBatchFiles,
    executeStagedPlanDirect,
    renderCompactBatchResult,
    commitBatchFiles,
    commitSingleFile,
};
