'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { resolveActorIdentity } = require('./sessionBinding');
const TTL = 600000;
const calls = new AsyncLocalStorage();
const current = () => calls.getStore();
const canonical = p => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);

function annotate(error, evidence) {
    const err = error instanceof Error ? error : new Error(String(error));
    if (err.pfOutcome || err.name === 'AbortError' || err.code === 'ABORT_ERR') return err;
    const busy = /database (?:is locked|service already owned)|SQLITE_(BUSY|LOCKED)/i.test(err.message);
    if (!busy && !evidence.operationId && evidence.phase !== 'executor') return err;
    const recovery = evidence.outcome === 'not_started' ? 'retry_after_recovery' :
        evidence.outcome === 'committed' ? 'do_not_retry' : 'inspect_before_retry';
    const code = busy ? 'PF_DB_BUSY' : 'PF_OPERATION_ERROR';
    const info = { code, ...evidence, recovery };
    const suffix = Object.entries(info).filter(([,v]) => v != null).map(([k,v]) => `${k}=${v}`).join(' ');
    const hint = evidence.outcome === 'committed' ? '已确认提交，请勿重发。' : evidence.outcome === 'not_started'
        ? '目标操作尚未发出，排除故障后再试。' : evidence.phase === 'executor'
        ? '已进入执行器，不能确认脚本是否产生副作用，请勿直接重跑。' : '先核对工程历史与目标文件，请勿直接重发。';
    const wrapped = new Error(err.message + '\n[ProjectForge] ' + suffix + ' · ' + hint, { cause: err });
    Object.assign(wrapped, err, { code: err.code || code, pfOutcome: info, phase: info.phase, outcome: info.outcome });
    return wrapped;
}

function createWindow({ now = Date.now, fileOf, readDisk, describe }) {
    const seen = new Map(), tickets = new Map();
    let bytes = 0, seq = 0;
    const drop = id => { bytes -= tickets.get(id).size; tickets.delete(id); };
    function prune() {
        for (const [id,t] of tickets) { if (t.until > now()) break; drop(id); }
        for (const [k,v] of seen) { if (v.until > now()) break; seen.delete(k); }
    }
    function run(args, context, work) {
        prune();
        const id = resolveActorIdentity(args, context);
        const owner = id.actor && JSON.stringify([Boolean(context?.mcp),context?.vcpContext?.ownerId, context?.vcpContext?.agentId, id.actor, id.topicKey]);
        const c = { owner, seq: ++seq, observations: new Map(), evidence: { phase: 'dispatch', outcome: 'unknown' } };
        return calls.run(c, async () => {
            try {
                const result = await work();
                for (const [key, item] of c.observations) remember(key, item);
                return result;
            } catch (err) {
                if (err instanceof Pending) return err.result;
                throw annotate(err, c.evidence);
            }
        });
    }
    class Pending extends Error { constructor(result) { super('PF_AWARENESS'); this.result = result; } }
    const keyOf = (c, project, abs) => JSON.stringify([c.owner, project, canonical(abs)]);
    function remember(key, item) {
        const old = seen.get(key);
        if (old && (old.seq > item.seq || (item.partial && old.hash !== item.hash))) return;
        seen.delete(key);
        seen.set(key, { ...item, at: now(), until: now() + TTL });
        if (seen.size > 8192) seen.delete(seen.keys().next().value);
    }
    function observe(project, abs, hash, partial = false, c = current()) {
        if (!c?.owner || !hash || c.observations.size >= 512) return;
        c.observations.set(keyOf(c,project,abs), { hash, partial, seq: c.seq });
    }
    function claim(id, project) {
        const t = tickets.get(id);
        if (!t || t.until <= now() || t.owner !== current().owner || t.params.projectId !== project)
            throw new Error('交叉施工票据无效、已消费、已过期或不属于本施工方/工程');
        drop(id);
        current().approval = t.versions;
        return t.params;
    }
    function issue(c, params, versions) {
        const size = Buffer.byteLength(JSON.stringify(params));
        if (size > 8 * 1024 * 1024) return null;
        while (tickets.size >= 64 || bytes + size > 16 * 1024 * 1024) drop(tickets.keys().next().value);
        const id = `aw_${randomUUID()}`;
        tickets.set(id, { owner: c.owner, params: structuredClone(params), versions, size, until: now()+TTL });
        bytes += size;
        return id;
    }
    async function guard(method, params, textResult) {
        const c = current();
        if (!c?.owner || !c.ctx || params.dryRun || !['edit.execute','file.execute'].includes(method)) return params;
        const edit = method === 'edit.execute';
        if (c.approval && !edit) throw new Error('票据只能用于原编辑');
        const files = edit ? (params.files || [params]) :
            [params.filePath, params.from, params.to, ...(params.paths || [])].filter(Boolean).map(filePath => ({filePath}));
        const refs = files.map(entry => {
            const f = fileOf(c.ctx, entry.filePath, {write:true});
            const key = keyOf(c, params.projectId, f.abs);
            const base = seen.get(key);
            return { f, key, entry, base: base?.until > now() ? base : null };
        });
        if (!c.approval && !refs.some(r => r.base)) return params;
        c.evidence = {phase:'version_check',outcome:'not_started'};
        if (c.approval && refs.some(r => !c.approval.has(r.key))) throw new Error('确认路径已变化，请重新规划');
        const conflicts = [], versions = new Map();
        let canConfirm = edit && !c.capsule && !params.bestEffort;
        for (const {f,key,entry,base} of refs) {
            if (!base && !c.approval) continue;
            const disk = await readDisk(f.abs);
            versions.set(key, disk.hash);
            if (!disk.exists || (entry.expectedHash && entry.expectedHash !== disk.hash)) canConfirm = false;
            const prior = c.approval ? c.approval.get(key) : base?.hash;
            if (prior === undefined || prior === disk.hash) continue;
            if (entry.steps?.some(s => !s.expect && (['replace','delete'].includes(s.op) || s.op === 'insert' && !String(s.before ?? s.after).startsWith('symbol:') && s.after !== 'end'))) canConfirm = false;
            const detail = conflicts.length < 6 ? await describe(params.projectId, f.rel, prior, disk) : '';
            conflicts.push({ path:f.rel, elapsedMs:base && !c.approval ? now()-base.at : null, detail });
        }
        if (conflicts.length) {
            if (conflicts.length > 6) canConfirm = false;
            if (canConfirm) for (const {f,key,entry} of refs) {
                if (versions.has(key)) continue;
                const {hash} = await readDisk(f.abs);
                if (!hash || (entry.expectedHash && entry.expectedHash !== hash)) { canConfirm = false; break; }
                versions.set(key,hash);
            }
            const ticket = canConfirm ? issue(c,params,versions) : null;
            const lines = conflicts.slice(0,6).map(x => `${x.path} · ${x.elapsedMs == null ? '确认期间' : Math.floor(x.elapsedMs/1000)+' 秒内'}\n${x.detail}`);
            const action = ticket ? `已保存原编辑，10 分钟内确认：ConfirmEdit(projectId="${params.projectId}", ticketId="${ticket}")` : '请重读最新源码并重新规划，不可强制覆盖。';
            throw new Pending(textResult(['[交叉施工] 本次零写入 · '+conflicts.length+' 个文件发生变化', ...lines, action].join('\n'), {
                command:c.command, projectId:params.projectId, committed:false, outcome:'conflict', status:ticket?'awaiting_confirmation':'replan', ticketId:ticket, conflicts,
            }));
        }
        if (!c.approval) {
            // Preserve explicit replay identities and Rust's independent symbol-history guard.
            if (!edit || !c.generated?.has(params.operationId)) return params;
            const bound = refs.map(({entry,key}) => {
                const hash = versions.get(key);
                return !hash || entry.expectedHash || entry.steps.some(s => s.op === 'symbol') ? entry : {...entry,expectedHash:hash};
            });
            return params.files ? {...params,files:bound} : bound[0];
        }
        if (!canConfirm) throw new Error('确认依据已失效，请重新规划');
        // Only the original normalized edit is replayed. Rust checks this exact version again.
        const pinned = refs.map(({entry,key}) => ({...entry, expectedHash: versions.get(key)}));
        return params.files ? {...params, files:pinned} : pinned[0];
    }
    function record(params, result) {
        const c = current();
        if (!c) return;
        const {batchId,nodeId,nodeIds} = result || {};
        const committed = (result?.status === 'ok' || result?.state === 'committed') && batchId != null;
        const outcome = committed ? 'committed' : result?.status === 'unchanged' ? 'unchanged' :
            ['planningRejected','syntaxRejected'].includes(result?.state) ? 'rejected' : 'unknown';
        c.evidence = {phase:'postprocess', outcome, operationId:params.operationId, batchId,nodeId,nodeIds};
        if (!committed || !c.owner || !c.ctx?.rootInfo) return;
        for (const file of result.files || [result]) {
            if (!file.filePath || file.afterHash === undefined) continue;
            const key = keyOf(c,params.projectId,path.resolve(c.ctx.rootInfo.root,file.filePath));
            remember(key,{hash:file.afterHash,seq:++seq});
        }
    }
    return { run, observe, guard, record, claim };
}
module.exports = {createWindow, current, annotate};