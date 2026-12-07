'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { put } = require('./paperStore');
const { baseArxiv, versionNumber, validArxivCategory } = require('./sources');

const DAY = 86_400_000;
const VENDORS = ['arxiv', 'openalex'];
const ACTIVE = new Set(['queued', 'running']);
const settings = { radarAgentId: null, matrixAgentId: null };
const day = time => new Date(time).toISOString().slice(0, 10);
const text = (s, max, label, empty = false) => {
    if (typeof s !== 'string' || (!empty && !s.trim()) || s.trim().length > max) throw new Error(`无效的${label}（最多 ${max} 字符）`);
    return s.trim();
};
const idsFor = record => [`${record.source}:${record.id}`, record.doi && `doi:${record.doi.toLowerCase()}`, record.arxiv && `arxiv:${baseArxiv(record.arxiv).toLowerCase()}`].filter(Boolean);
const publicJob = ({ ticket, scope, ...job }) => job.type === 'radar' && job.result
    ? { ...job, result: { ...job.result, sources: job.sources, newCount: job.newCount } } : job;
const statusFor = () => ({ lastAttemptAt: null, lastSuccessAt: null, error: null });
const errorText = error => String(error?.message || '操作失败').replace(/https?:\/\/[^\s]+/gi, '[URL]').slice(0, 400);
const normalizeRows = (rows, expected, key, fn) => {
    if (!Array.isArray(rows) || rows.length !== expected.length) throw new Error(`必须完整返回 ${expected.length} 项`);
    const byId = new Map(rows.map(row => [row?.[key], row]));
    return expected.map(id => {
        if (!byId.has(id)) throw new Error(`缺少 ${key}: ${id}`);
        return fn(byId.get(id), id);
    });
};
function normalizeResult(scope, result) {
    if (scope.type === 'radar') {
        const allowed = new Set(scope.papers.map(p => p.id));
        if (!Array.isArray(result?.selected) || result.selected.length > allowed.size) throw Error('请提交 selected 数组，仅列入选论文');
        const selected = result.selected.map(row => {
            if (!allowed.delete(row?.id)) throw Error('重复或非本批论文 ID');
            return {id: row.id, reason: text(row.reason, 600, '推荐理由')};
        });
        return {selected};
    }
    const ids = scope.papers.map(p => p.id);
    const cells = result?.cells;
    if (!Array.isArray(cells) || cells.length !== ids.length * scope.dimensions.length) throw new Error('必须完整返回所有论文 × 维度');
    return { cells: ids.flatMap(id => normalizeRows(cells.filter(cell => cell?.id === id), scope.dimensions, 'dimension', (cell, dimension) => {
            const conclusion = text(cell.conclusion, 1200, '结论');
            const evidence = text(cell.evidence ?? '', 1200, '依据', true);
            if (conclusion !== '未报告' && !evidence) throw new Error(`缺少依据：${id} / ${dimension}`);
            return { id, dimension, conclusion, evidence };
    })) };
}
function createScholarTasks({ root, listAgents, getLibrary, recent, prepareDispatch, now = Date.now, timeoutMs = 300_000, logger = console }) {
    const file = path.join(root, 'tasks-v1.json');
    let state, stopped = false, pending = Promise.resolve();
    const running = new Map(), scans = new Map();
    async function cancelJobs(ids) {
        const handles = await transact(s => s.jobs.filter(j => ids.includes(j.jobId) && ACTIVE.has(j.status)).map(j => {
            j.status='cancelled'; j.finishedAt=now(); return j.jobId;
        }));
        await Promise.all(handles.map(async id => {const row=running.get(id); if(!row)return; clearTimeout(row.timer); try {await row.handle.interrupt();} finally {row.handle.abort();}}));
    }
    function transact(change) {
        const work = pending.then(async () => {
            if (!state) {
                let saved;
                try { saved = JSON.parse(await fs.readFile(file, 'utf8')); }
                catch (error) { if (error.code !== 'ENOENT') throw error; }
                if (saved && saved.version !== 1) throw new Error('不支持的学术任务存档版本');
                const loaded = saved || { version: 1, settings, rules: [], candidates: [], jobs: [] };
                let dirty = false;
                for (const job of loaded.jobs) if (ACTIVE.has(job.status)) {
                    Object.assign(job, { status: 'failed', error: '客户端已重启，任务未恢复', finishedAt: now() }); dirty = true;
                }
                if (dirty) await put(file, JSON.stringify(loaded));
                state = loaded;
            }
            const copy = structuredClone(state);
            const result = await change(copy);
            if (JSON.stringify(copy) !== JSON.stringify(state)) {
                await put(file, JSON.stringify(copy));
                state = copy;
            }
            return structuredClone(result);
        });
        pending = work.catch(() => {});
        return work;
    }
    const registry = async () => (await listAgents()).map(({ id, name }) => ({ id, name }));
    const getAgent = async id => (await registry()).find(row => row.id === id);
    const jobsFor = (s, type) => s.jobs.filter(j => j.type === type).slice(-40).reverse().map(publicJob);
    function makeJob(s, type, metadata) {
        if (stopped || s.jobs.filter(j => ACTIVE.has(j.status)).length >= 8) throw new Error('任务队列已满或客户端正在退出');
        while (s.jobs.length >= 100) s.jobs.splice(s.jobs.findIndex(j => !ACTIVE.has(j.status)), 1);
        const job = { jobId: randomUUID(), ticket: randomUUID(), type, status: 'queued', createdAt: now(), ...metadata };
        s.jobs.push(job);
        return job;
    }
    async function fail(jobId, error) {
        await transact(s => {
            const job = s.jobs.find(j => j.jobId === jobId);
            if (ACTIVE.has(job?.status)) Object.assign(job, { status: 'failed', error: errorText(error), finishedAt: now() });
        });
    }
    function spawn(jobId, run) {
        void Promise.resolve().then(run).catch(error => fail(jobId, error)).catch(error => logger.error('[Scholar tasks]', errorText(error)));
        return { jobId };
    }
    async function expire(jobId, handle) {
        const expired = await transact(s => {
            const job = s.jobs.find(j => j.jobId === jobId);
            if (job?.status !== 'running') return false;
            Object.assign(job, { status: 'timeout', finishedAt: now(), interruptStatus: 'pending' });
            return true;
        });
        if (!expired) return;
        let accepted = false;
        try { accepted = await handle.interrupt() === true; }
        finally {
            handle.abort();
            await transact(s => {
                const job = s.jobs.find(j => j.jobId === jobId);
                if (job?.status === 'timeout') job.interruptStatus = accepted ? 'accepted' : 'failed';
            });
        }
    }
    async function dispatch(jobId, scope, agent) {
        const messageId = `scholar_${jobId}`;
        const handle = await prepareDispatch({ agent, messageId });
        const ticket = await transact(s => {
            const job = s.jobs.find(j => j.jobId === jobId);
            if (stopped || job?.status !== 'queued') throw new Error('任务不再可派发');
            Object.assign(job, { scope, messageId, agent: { id: agent.id, name: agent.name }, status: 'running', startedAt: now(), deadlineAt: now() + timeoutMs });
            return job.ticket;
        });
        const timer = setTimeout(() => {
            void expire(jobId, handle).catch(error => logger.error('[Scholar interrupt]', errorText(error)));
        }, timeoutMs);
        timer.unref?.();
        running.set(jobId, { timer, handle });
        try {
            await handle.send({ ...scope, taskId: ticket });
            await fail(jobId, new Error('Agent 回复已结束，未收到有效交卷'));
        } finally {
            clearTimeout(timer);
            running.delete(jobId);
        }
    }
    async function submit({ taskId, result }) {
        const receipt = await transact(s => {
            const job = s.jobs.find(j => j.ticket === taskId);
            if (!job) throw new Error('task_not_found：未知交卷凭据');
            if (job.status === 'timeout' || (job.status === 'running' && now() >= job.deadlineAt)) throw new Error('task_expired：交卷已超时');
            if (job.status !== 'running' && job.status !== 'completed') throw new Error('task_closed：任务未运行或已关闭');
            const value = normalizeResult(job.scope, result);
            if (job.status === 'completed') {
                if (JSON.stringify(job.result) !== JSON.stringify(value)) throw new Error('task_conflict：已有不同交卷');
            } else {
                Object.assign(job, { status: 'completed', result: value, finishedAt: now() });
                if (job.type === 'review') {
                    const selected = new Map(value.selected.map(row => [row.id, row.reason]));
                    for (const {id} of job.scope.papers) {
                        const candidate = s.candidates.find(c => c.id === id);
                        if (candidate) candidate.screening = {id, decision:selected.has(id)?'recommend':'not_selected', reason:selected.get(id)||'', agent:job.agent, basis:'abstract', at:job.finishedAt};
                    }
                }
            }
            return { accepted: true, jobId: job.jobId, acceptedAt: job.finishedAt };
        });
        clearTimeout(running.get(receipt.jobId)?.timer);
        return receipt;
    }
    function normalizeRule(a, previous) {
        const name = text(a.name, 80, '订阅名称');
        const keywords = text(a.keywords ?? '', 200, '关键词', true);
        const category = text(a.category ?? '', 40, 'arXiv 分类', true);
        const topic = text(a.topic ?? '', 40, 'OpenAlex 主题', true);
                if (category && !validArxivCategory(category)) throw new Error('arXiv 分类格式不正确，例如 cs.AI 或 physics.plasm-ph');
        if (topic && !/^T\d+$/.test(topic)) throw new Error('OpenAlex 主题 ID 示例：T10001');
        const selected = a.sources ?? VENDORS.filter(src => src === 'arxiv' ? category || /[\p{L}\p{N}]/u.test(keywords) : topic || keywords);
        if (!Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length || selected.some(src => !VENDORS.includes(src))) throw new Error('请选择有效订阅来源');
        if (selected.includes('arxiv') && !category && !/[\p{L}\p{N}]/u.test(keywords)) throw new Error('arXiv 需要分类或关键词');
        if (selected.includes('openalex') && !topic && !keywords) throw new Error('OpenAlex 需要主题或关键词');
        const criteria = text(a.criteria ?? previous?.criteria ?? '', 1500, '筛选要求', true);
        const signature = JSON.stringify([keywords, category, topic, selected]);
        const same = signature === previous?.signature;
        if (a.enabled !== undefined && typeof a.enabled !== 'boolean') throw new Error('无效的启用状态');
        return { id: previous?.id || randomUUID(), name, keywords, category, topic, sources: selected, criteria, signature, enabled: a.enabled ?? previous?.enabled ?? true,
            sourceStatus: same ? previous.sourceStatus : Object.fromEntries(selected.map(src => [src, statusFor()])),
            nextScanAt: same ? previous.nextScanAt : now() };
    }
    function addCandidate(s, record, ruleId) {
        const keys = idsFor(record);
        const matches = s.candidates.filter(c => c.keys.some(key => keys.includes(key)));
        const main = matches[0] || { id: randomUUID(), keys: [], ruleIds: [], record, firstSeenAt: now(), disposition: 'new' };
        const linked = main.ruleIds.includes(ruleId) || matches.some(c => c.ruleIds.includes(ruleId));
        main.keys = [...new Set([...keys, ...matches.flatMap(c => c.keys)])];
        main.records = [...new Map([...matches.flatMap(c => c.records || [c.record]), record].map(row => [`${row.source}:${row.id}:${row.arxiv || ''}`, row])).values()];
        main.ruleIds = [...new Set([...main.ruleIds, ruleId, ...matches.flatMap(c => c.ruleIds)])];
        if (matches.some(c => c.disposition !== 'new')) main.disposition = matches.find(c => c.disposition !== 'new').disposition;
        main.screening ||= matches.find(c => c.screening)?.screening;
        if ((record.source === 'arxiv' && (main.record.source !== 'arxiv' || versionNumber(record.arxiv) > versionNumber(main.record.arxiv))) || (!main.record.abstract && record.abstract)) main.record = record;
        if (!matches.length) s.candidates.push(main);
        else if (matches.length > 1) s.candidates = s.candidates.filter(c => !matches.slice(1).includes(c));
        return !linked && main.disposition === 'new';
    }
    async function scan(jobId, rule, token) {
        const check=()=>{if(token.cancelled || stopped)throw Error('扫描已中止');};
        const found = new Set();
        const to = day(now());
        const sources = {};
        for (const source of rule.sources) {
            const status = { ...rule.sourceStatus[source], lastAttemptAt: now(), error: null };
            const prior = status.lastSuccessAt;
            const from = day(prior === null ? now() - 3 * DAY : prior - 2 * DAY);
            const rows = [];
            try {
                for (let page = 1; page <= 500; page++) {
                    check();
                    const batch = await recent(source, { term: rule.keywords, category: rule.category, topic: rule.topic, from, to, page });
                    rows.push(...batch);
                    if (batch.length < 20) break;
                    if (page === 500) throw new Error('扫描超过分页上限，未推进游标；请缩小订阅范围');
                }
                status.lastSuccessAt = status.lastAttemptAt;
            } catch (error) { status.error = errorText(error); }
            sources[source] = status;
            const discovered = await transact(s => {
                const current = s.rules.find(r => r.id === rule.id && r.signature === rule.signature);
                if (!current) throw new Error('扫描期间订阅已修改或删除');
                check(); current.sourceStatus[source] = status;
                const added = [];
                for (const record of rows) if (addCandidate(s, record, rule.id)) added.push(...idsFor(record));
                const job = s.jobs.find(j => j.jobId === jobId);
                job.sources = { ...job.sources, [source]: status };
                return added;
            });
            for (const key of discovered) found.add(key);
        }
        await transact(s => {
            const current = s.rules.find(r => r.id === rule.id && r.signature === rule.signature);
            if (!current) throw new Error('扫描期间订阅已修改或删除');
            check(); current.nextScanAt = now() + (Object.values(sources).some(row => row.error) ? 30 * 60_000 : DAY);
            const job = s.jobs.find(j => j.jobId === jobId);
            const hits = s.candidates.filter(c => c.ruleIds.includes(rule.id) && c.keys.some(key => found.has(key)));
            job.newCount = hits.length;
            if(Object.values(sources).every(row=>row.error))throw Error('所选来源均扫描失败');
            Object.assign(job,{status:'completed',finishedAt:now()});
        });
    }
    async function startScan(id) {
        const task = await transact(s => {
            const rule = s.rules.find(r => r.id === id);
            if (!rule) throw new Error('订阅不存在');
            const current = s.jobs.find(j => j.ruleId === id && ACTIVE.has(j.status));
            return current ? { existing: current.jobId } : { jobId: makeJob(s, 'radar', { ruleId: id }).jobId, rule };
        });
        if(task.existing)return {jobId:task.existing};
        const token={cancelled:false}; scans.set(task.jobId,token);
        return spawn(task.jobId,()=>scan(task.jobId,task.rule,token).finally(()=>scans.delete(task.jobId)));
    }
    const actions = {
        async 'review.start'({ids,criteria,agentId}) {
            criteria=text(criteria,1500,'初筛要求');
                        if(!Array.isArray(ids)||!ids.length||ids.length>100||new Set(ids).size!==ids.length)throw Error('请选择 1–100 篇不同论文');
            const agent=await getAgent(agentId); if(!agent)throw Error('请选择有效 Agent');
            const {papers,jobId}=await transact(s=>{
                if(s.jobs.some(j=>j.type==='review'&&ACTIVE.has(j.status)))throw Error('已有初筛进行中');
                const papers=ids.map(id=>{const c=s.candidates.find(c=>c.id===id&&c.ruleIds.length&&c.disposition!=='dismissed');if(!c)throw Error('候选已不可用');return {id,title:c.record.title,abstract:(c.record.abstract||'').slice(0,6000)};});
                return {papers,jobId:makeJob(s,'review',{criteria,agent}).jobId};
            });
            return spawn(jobId,()=>dispatch(jobId,{type:'radar',criteria,papers},agent));
        },
        async 'review.stop'({id}) {const valid=await transact(s=>s.jobs.some(j=>j.type==='review'&&j.jobId===id));if(!valid)throw Error('初筛任务不存在');await cancelJobs([id]);},
        async 'radar.stop'() {
            const roots=new Set(scans.keys()); for(const token of scans.values())token.cancelled=true;
            const ids=await transact(s=>s.jobs.filter(j=>roots.has(j.jobId)||roots.has(j.parentJobId)).map(j=>j.jobId)); await cancelJobs(ids);
        },
        async 'settings.get'() { return { agents: await registry(), ...await transact(s => s.settings) }; },
        async 'settings.save'(a) {
            const agents = await registry();
            const next = {};
            for (const key of Object.keys(settings)) {
                const value = a[key];
                if (value !== null && !agents.some(agent => agent.id === value)) throw new Error('请选择已登记的 Agent，或关闭此功能');
                next[key] = value;
            }
            return { agents, ...await transact(s => (s.settings = next)) };
        },
        'radar.list'() { return transact(s => ({ rules: s.rules.map(({ signature, ...r }) => r), candidates: s.candidates.filter(c => c.ruleIds.length).slice().reverse(), jobs: jobsFor(s, 'radar'), review:jobsFor(s,'review')[0] })); },
        'radar.save'(a) { return transact(s => {
            const idx = s.rules.findIndex(r => r.id === a.id);
            if (a.id && idx < 0) throw new Error('订阅不存在');
            if (idx < 0 && s.rules.length >= 40) throw new Error('订阅已达 40 条上限');
            const rule = normalizeRule(a, s.rules[idx]);
            if (idx < 0) s.rules.push(rule);
            else {
                if (rule.signature !== s.rules[idx].signature) for (const c of s.candidates) c.ruleIds = c.ruleIds.filter(id => id !== rule.id);
                s.rules[idx] = rule;
            }
            const { signature, ...view } = rule;
            return view;
        }); },
        'radar.delete'({ id }) { return transact(s => {
            s.rules = s.rules.filter(r => r.id !== id);
            for (const c of s.candidates) c.ruleIds = c.ruleIds.filter(ruleId => ruleId !== id);
            return true;
        }); },
        'radar.scan': ({ id }) => startScan(id),
        'radar.collect'({ id }) { return transact(async s => {
            const candidate = s.candidates.find(row => row.id === id && row.ruleIds.length);
            if (!candidate) throw new Error('候选不存在');
            const library = await getLibrary();
            const paper = library.saveRecords(candidate.records || [candidate.record]);
            candidate.disposition = 'saved';
            candidate.savedId = paper.id;
            return paper;
        }); },
        'radar.dismiss'({ id }) { return transact(s => {
            const c = s.candidates.find(row => row.id === id);
            if (!c) throw new Error('候选不存在');
            c.disposition = 'dismissed';
            return true;
        }); },
        async 'matrix.run'(a) {
            if (!Array.isArray(a.ids) || a.ids.length < 2 || a.ids.length > 6 || a.ids.some(id => typeof id !== 'string') || new Set(a.ids).size !== a.ids.length) throw new Error('请选择 2–6 篇不同论文');
            if (!Array.isArray(a.dimensions) || !a.dimensions.length || a.dimensions.length > 8) throw new Error('请输入 1–8 个比较维度');
            const dimensions = a.dimensions.map(d => text(d, 100, '比较维度'));
            if (new Set(dimensions).size !== dimensions.length) throw new Error('比较维度不能重复');
            if (!['abstract', 'fulltext'].includes(a.mode)) throw new Error('请选择摘要或全文');
            const agentId = await transact(s => s.settings.matrixAgentId);
            const agent = agentId && await getAgent(agentId);
            if (!agent) throw new Error('请先在学术设置选择对比 Agent');
            const library = await getLibrary();
            const papers = a.ids.map(id => {
                const { record, artifacts } = library.get(id);
                const base = { id, title: record.title };
                if (a.mode === 'abstract') return { ...base, abstract: (record.abstract || '').slice(0, 8000) };
                const artifact = ['html', 'pdf', 'tei'].map(kind => artifacts.find(a => a.kind === kind)).find(Boolean);
                if (!artifact) throw new Error(`尚无可读取的全文：${record.title}`);
                return { ...base, ...artifact };
            });
            const { jobId } = await transact(s => makeJob(s, 'matrix', { papers: papers.map(({ abstract, ...p }) => p), dimensions, mode: a.mode }));
            return spawn(jobId, () => dispatch(jobId, { type: 'matrix', papers, dimensions, mode: a.mode }, agent));
        },
        'matrix.list': () => transact(s => ({ jobs: jobsFor(s, 'matrix') })),
        'job.get'({ jobId }) { return transact(s => {
            const job = s.jobs.find(j => j.jobId === jobId);
            if (!job) throw new Error('任务不存在');
            return publicJob(job);
        }); }
    };
    // Only an explicit scan request may enqueue radar work.
    return { submit, has: op => Object.hasOwn(actions, op), request: (op, a = {}) => actions[op](a ?? {}), close() {
        stopped = true;
        for (const { timer, handle } of running.values()) { clearTimeout(timer); handle.abort(); }
    } };
}
module.exports = { createScholarTasks, normalizeResult };
