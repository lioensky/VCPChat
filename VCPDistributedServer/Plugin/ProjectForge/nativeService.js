'use strict';
// 异步原生服务门面：工具与 GUI 只通过传入的 RustProjectStore 和 service client 访问权威状态。
// 本文件不 require 旧 engine/tickets/store，不写磁盘，不持 better-sqlite3。

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const EventEmitter = require('events');
const A = require('./args');
const SR = require('./symbolResolver');
const nativeEdit = require('./nativeEdit');
const editPlan = require('./editPlan');
const editCapsule = require('./editCapsule');
const draftCalibration = require('./draftCalibration');
const draftPatch = require('./draftPatch');
const sessionBinding = require('./sessionBinding');
const W = require('./workAwareness');
const homeStore = require('./projectHomeStore');
const nativeFiles = require('./nativeFiles');
const LG = require('./linkGraph');
const ES = require('./evalSymbol');
const { isPathInside, toPosixRelative } = require('../../shared/fileKit/paths');
const T = require('../../shared/fileKit/text');
const { readFilesAsContent } = require('../../shared/fileKit/reader');
const { isBinaryExtension, parseBinaryBuffer } = require('../../shared/fileKit/binaryReader');
const { textResult, partsResult } = require('../../shared/fileKit/output');
const { buildReport, reportFilename } = require('./exportReport');

const P = '[ProjectForge]';
const TODO_ICON = { pending: '[ ]', doing: '[~]', done: '[x]', blocked: '[!]' };
const KIND_LABEL = { edit: '编辑', create: '新建', remove: '删除', move: '移动', rollback: '回退', external: '外部修改' };
const MUTATING_COMMANDS = new Set([
    'createproject', 'registerworktopic', 'updatehome', 'mountrepo', 'removemount', 'updatetodos', 'submitreport', 'deleteprojects', 'restoreprojects', 'purgeprojects',
    'editcode', 'confirmedit', 'resolveedit', 'createfile', 'removefile', 'movefile', 'movecode', 'copycode', 'rollback',
]);

function posInt(value, fallback) {
    const n = parseInt(value, 10);
    return Number.isInteger(n) && n > 0 ? n : fallback;
}
function fmtTime(iso) {
    if (!iso) return '-';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function idNum(ref, prefix, label) {
    const raw = String(ref ?? '').trim();
    const n = Number(raw.replace(new RegExp(`^${prefix}`, 'i'), ''));
    if (!Number.isInteger(n) || n < 1) throw new Error(`${P} ${label} 无效：“${raw}”，应形如 ${prefix}12`);
    return n;
}
function todoProgress(todos) {
    const done = todos.filter(t => t.status === 'done').length;
    return { done, total: todos.length, text: todos.length ? `${done}/${todos.length}` : '无' };
}
function renderTodos(todos) {
    if (!todos.length) return '- （暂无 todo）';
    return todos.map(t => `- ${TODO_ICON[t.status] || '[ ]'} #${t.seq} ${t.title}${t.note ? ` — ${t.note}` : ''}`).join('\n');
}
// Only fold generated sections. Never rewrite conclusions, appended reviews or
// unrecognised reports. The stored report and details.project.report stay raw.
function reportSnapshot(report, current, count) {
    const header = /^# 验收报告：[^\n]*\n- 生成时间：[^\n]*\n- 根目录：[^\n]*\n- 改动统计：[^\n]*\n## Todo 完成情况（(?:\d+\/(\d+)|无)）\n/.exec(report);
    if (!header) return report;
    const start = header[0].length;
    const end = report.indexOf('\n## 改动文件（', start);
    if (end <= start) return report;
    const rows = report.slice(start, end).split('\n');
    const live = current.split('\n');
    const empty = header[1] === undefined;
    if (empty ? rows.length !== 1 || rows[0] !== '- （暂无 todo）'
              : rows.length !== Number(header[1]) || live.length !== count) return report;
    const same = new Set(live);
    let saved = false;
    for (let i = 0; !empty && i < rows.length; i++) {
        const id = /^- \[[ x~!]\] (#\d+) /.exec(rows[i]);
        if (!id) return report;
        if (rows[i].length > 32 && same.has(rows[i])) {
            rows[i] = '- ' + id[1] + ' 同上方当前 Todo（逐字一致）';
            saved = true;
        }
    }
    const tail = report.indexOf('\n## 结论\n', end);
    if (tail <= end || report.indexOf('\n## 遗留问题\n', tail) < 0) return report;
    const history = report.slice(end + 1, tail).split('\n');
    const people = history.indexOf('## 参与者');
    const timeline = history.indexOf('## 开发脉络');
    if (!/^## 改动文件（\d+）$/.test(history[0]) || people < 2 || timeline <= people + 1) return report;
    // Do not silently consume free-form prose or nonstandard section boundaries.
    for (let i = 1; i < history.length; i++) {
        if (i === people || i === timeline) continue;
        if (!(i < people ? /^(?:\||- 无$)/ : i < timeline ? /^- / : /^(?:- b\d+ · |- （暂无改动）$|  - (?:n\d+ · |无文件节点$))/).test(history[i])) return report;
    }
    const head = saved ? report.slice(0, start) + rows.join('\n') : report.slice(0, end);
    const timelineStart = report.indexOf('\n## 开发脉络\n', end);
    if (timelineStart < 0 || timelineStart >= tail) return report;
    const folded = head + '\n[历史文件清单和参与者已折叠；GetProject(full=true) 看原报告]' + report.slice(timelineStart);
    return folded.length < report.length ? folded : report;
}
function whoOf(maid, kind) {
    if (maid) return `@${maid}`;
    return kind === 'external' ? '@外部' : '@未署名';
}
function escapeCell(value) {
    return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/\|/g, '&#124;').replace(/\r?\n/g, '<br>');
}
function renderTimeline(rows) {
    if (!rows.length) return '- （暂无改动）';
    return rows.map(r => {
        if (Array.isArray(r.nodes)) {
            return `- b${r.id} · ${escapeCell(KIND_LABEL[r.kind] || r.kind)} · ${escapeCell(whoOf(r.maid, r.kind))} · ${escapeCell(r.created_at)} · ${escapeCell(r.reason || '（未记录原因）')}\n` +
                (r.nodes.length ? r.nodes.map(n => `  - n${n.id} · ${escapeCell(n.created_at)} · ${escapeCell(n.op)} · ${escapeCell(n.file_path)} · ${escapeCell(n.reason || n.summary || '（未记录原因）')} · +${n.added}/-${n.removed}`).join('\n') : '  - 无文件节点');
        }
        const files = String(r.files || '').split(',').filter(Boolean);
        const shown = files.slice(0, 5).map(f => `\`${f}\``).join('、') + (files.length > 5 ? ` 等 ${files.length} 个` : '');
        return `- \`b${r.id}\` · ${KIND_LABEL[r.kind] || r.kind} · ${whoOf(r.maid, r.kind)} · ${fmtTime(r.created_at)} · ${r.reason || '（未记录原因）'}\n  - ${shown || '-'} (+${r.added || 0}/-${r.removed || 0})`;
    }).join('\n');
}
function renderContributors(rows) {
    if (!rows.length) return '- （暂无）';
    return rows.map(r => `- ${whoOf(r.maid, r.maid ? null : 'external')}：${r.batches} 次改动 · +${r.added}/-${r.removed} · 最近 ${fmtTime(r.last_at)}`).join('\n');
}
function renderWorkTopics(rows) {
    return rows.map(row => `- ${whoOf(row.maid)} · ${fmtTime(row.registered_at)} · \`${row.topic_id}\``).join('\n');
}
function projectHeader(project, rootInfo) {
    return `- 工程：${project.name}（\`${project.id}\`）· 状态 ${project.status}\n- 根目录：${rootInfo.root}${rootInfo.workspaceAlias ? `（工作区 \`${rootInfo.workspaceAlias}\`）` : ''}${rootInfo.writable ? '' : `\n- ⚠️ ${rootInfo.blockedReason}`}`;
}
function maidOf(args, executionContext = null) {
    const identity = sessionBinding.resolveActorIdentity(args, executionContext);
    if (identity.actor) return identity.actor;
    let raw = args?.maid;
    if (raw === undefined || raw === null || raw === '') return null;
    if (typeof raw === 'string' && raw.trim().startsWith('{')) {
        try { raw = JSON.parse(raw); } catch { /* 普通字符串 */ }
    }
    const name = typeof raw === 'object' ? (raw.name || raw.signature || raw.id || '') : raw;
    const value = String(name).trim();
    return value ? value.slice(0, 100) : null;
}
function splitPathRange(entry) {
    const m = String(entry ?? '').match(/^(.*?):(\d+(?:\s*-\s*\d+)?)$/);
    return m ? { path: m[1], lines: m[2].replace(/\s/g, '') } : { path: String(entry ?? ''), lines: undefined };
}
function splitFindQuery(raw) {
    const text = String(raw);
    if (text.includes('\n') || !text.includes('|')) return [text];
    const parts = [];
    let cur = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\\' && text[i + 1] === '|') { cur += '|'; i++; continue; }
        if (ch === '|') {
            if (text[i + 1] === '|') { cur += '||'; i++; continue; }
            parts.push(cur); cur = ''; continue;
        }
        cur += ch;
    }
    parts.push(cur);
    const frags = [...new Set(parts.map(p => p.trim()).filter(Boolean))];
    return frags.length ? frags : [text];
}
function swapQualifier(name) {
    const text = String(name || '');
    if (text.includes('::')) return text.replace(/::/g, '.');
    if (text.includes('.')) return text.replace(/\./g, '::');
    return null;
}
function newOperationId() {
    const id = 'pf-' + crypto.randomUUID();
    const call = W.current();
    if (call) (call.generated ||= new Set()).add(id);
    return id;
}

// Find 结果的大小上限。压缩文件往往整个文件只有一行，原样返回会超出模型上下文。
const FIND_SHOW_LIMIT = 30;
const FIND_LINE_CLIP = 500;
const FIND_CLIP_SIDE = 200;
const FIND_MAX_CHARS = 60000;
const BUILD_ARTIFACT_RE = /(^|\/)(dist|build|out)\/|\.min\.(js|css|mjs)$|\.bundle\.js$|\.map$/i;


function createNativeService(options = {}) {
    const awareness = W.createWindow({ fileOf, readDisk: async abs => {
        const { ctx } = W.current();
        const real = await fsp.realpath(abs).catch(e => { if (e.code !== 'ENOENT') throw e; });
        if (!real) return {exists:false,hash:null,buffer:null};
        const root = await (ctx.realRoot ||= fsp.realpath(ctx.rootInfo.root));
        if (!isPathInside(real,root)) throw new Error('交叉施工复核路径越界');
        const stat = await fsp.stat(real);
        if (stat && (!stat.isFile() || stat.size > runtime.maxEditSize)) throw new Error('交叉施工复核需要可编辑的普通文件');
        return readDisk(real);
    }, describe: async (projectId, rel, prior, disk) => {
        let label = '外部或来源未确认';
        try {
            const rows = await store().searchNodes({projectId,filePattern:rel,limit:16});
            const chain = [];
            let version = disk.hash;
            for (const row of rows) {
                if (row.file_path !== rel) continue;
                if (row.after_hash !== version) break;
                chain.push((row.op === 'external' ? '外部' : row.maid || '未知施工方') + ' · b' + row.batch_id + ' · n' + row.id + ' · ' + row.created_at + ' · ' + String(row.effective_reason || '').slice(0,160));
                version = row.before_hash;
                if (version === prior) break;
            }
            if (chain.length) label = (version === prior ? '' : '更早变更来源未确认；') + chain.reverse().join('\n').slice(0,1400);
            const diff = await nativeNodeDiff(prior,disk.hash,{maxLines:40,maxBytes:3000});
            if (diff?.text) return label + '\n' + diff.text.slice(0,3000);
        } catch { /* An external image might never have entered the ledger. */ }
        if (!disk.exists) return label + ' · 文件已删除';
        try {
            const old = prior && await blobBuffer(prior);
            if (old && old.length + disk.buffer.length <= 262144 && !old.includes(0) && !disk.buffer.includes(0)) {
                const a = old.toString('utf8'), b = disk.buffer.toString('utf8');
                let i = 0, end = 0;
                while (i < a.length && a[i] === b[i]) i++;
                while (end < Math.min(a.length,b.length)-i && a[a.length-1-end] === b[b.length-1-end]) end++;
                return label + ' · 首尾差异区间（各最多 1000 字符）\n- ' + a.slice(i,a.length-end).slice(0,1000) + '\n+ ' + b.slice(i,b.length-end).slice(0,1000);
            }
        } catch { /* no historical blob */ }
        return label + ' · 缺少可核实的完整差异，请用 ReadCode 核对当前文件';
    }});
    const capsuleStore = editCapsule.createCapsuleStore();
    const sessionBindings = options.sessionBindings || sessionBinding.createSessionBindingStore();
    const runtime = {
        store: options.store || null,
        client: options.client || options.store?.client || null,
        resolver: options.resolver || null,
        indexer: options.indexer || null,
        logger: options.logger || console,
        maxEditSize: options.maxEditSize ?? 5 * 1024 * 1024,
        readMaxFiles: options.readMaxFiles ?? 20,
        readMaxBytes: options.readMaxBytes ?? 30 * 1024 * 1024,
        initialized: true,
        events: new EventEmitter(),
        traceBridgeCache: new Map(),
        editCapsules: capsuleStore.entries,
        capsuleStore,
        sessionBindings,
        // 工程首页存在数据库同目录的 homes/（projectHomeStore.js）。
        dbPath: options.dbPath || null,
        homeHint: options.homeHint === true,
    };
    runtime.events.setMaxListeners(50);
    if (!runtime.store) throw new Error('createNativeService 需要 store（RustProjectStore）。');
    if (!runtime.resolver) throw new Error('createNativeService 需要 resolver（WorkspaceResolver）。');

    function store() { return runtime.store; }
    async function clientRequest(method, params = {}) {
        const activeClient = runtime.store?.client || runtime.client;
        if (!activeClient || typeof activeClient.request !== 'function') {
            throw new Error(`${P} 原生服务 client 不可用，无法发送 ${method}。`);
        }
        const call = W.current();
        if (!call || params.dryRun || !['edit.execute','edit.resolve','file.execute'].includes(method)) return activeClient.request(method, params);
        const request = await awareness.guard(method, params, textResult);
        call.evidence = { phase:'native_dispatch', outcome:'unknown', operationId:request.operationId };
        let result;
        try { result = await activeClient.request(method, request); }
        catch (err) {
            // Never attach a prior caller's receipt to a supplied/reused operationId.
            if (call.generated?.has(request.operationId) && activeClient.ready &&
                (err.code === 'OUTCOME_UNKNOWN' || /database is locked/i.test(err.message))) {
                try {
                    const status = await activeClient.request('operation.status',{operationId:request.operationId},{timeoutMs:1200});
                    const saved = status?.result;
                    if (status?.state === 'committed' && saved?.operationId === request.operationId && saved.batchId != null && saved.status === 'ok') {
                        awareness.record(request, saved);
                        call.evidence.phase = 'reconciled';
                    } else if (['prepared','conflict'].includes(status?.state)) call.evidence.outcome = status.state;
                } catch { /* Preserve the original failure and unknown outcome. */ }
            }
            throw err;
        }
        awareness.record(request, result);
        return result;
    }
    function emitProjectChanged(payload = {}) {
        try { runtime.events.emit('changed', { timestamp: Date.now(), ...payload }); }
        catch (error) { runtime.logger?.warn?.(`${P} 广播工程变更事件失败:`, error?.message || error); }
    }

    async function projectOf(args, { write = false } = {}) {
        const id = A.str(args, 'projectId', 'project', 'id');
        if (!id) throw new Error(`${P} 缺少 projectId。可用 ListProjects 查询已有工程。`);
        const call = W.current();
        if (call && call.evidence.phase === 'dispatch') call.evidence = {phase:'project_resolve',outcome:'not_started'};
        const project = await store().getProject(id);
        if (!project) throw new Error(`${P} 工程 ${id} 不存在或已删除。可用 ListProjects 查询。`);
        const rootInfo = runtime.resolver.projectRoot(project);
        if (write && !rootInfo.writable) throw new Error(`${P} ${rootInfo.blockedReason}`);
        let mounts = [];
        if (typeof store().listMounts === 'function') {
            try { mounts = await store().listMounts(project.id); } catch { mounts = []; }
        }
        const ctx = { project, rootInfo, mounts };
        if (call && call.evidence.phase === 'project_resolve') {
            call.ctx = ctx;
            call.evidence = {phase:'planning',outcome:'unknown'};
        }
        return ctx;
    }
    function fileOf(ctx, input, { write = false } = {}) {
        const raw = typeof input === 'string' ? input.trim() : '';
        const mountMatch = raw.match(/^@([a-zA-Z0-9_-]+)[/\\](.+)$/);
        if (mountMatch) {
            const [, alias, relSub] = mountMatch;
            const mount = (ctx.mounts || []).find(m => m.alias === alias);
            if (!mount) {
                throw new Error(`${P} 未找到联邦挂载 @${alias}。可用 ListMounts 查看或 MountRepo 添加挂载。`);
            }
            if (write) {
                const wsHint = mount.workspace_alias ? `（所属工作区 \`${mount.workspace_alias}\`）` : '';
                throw new Error(`${P} 联邦挂载 @${alias}${wsHint} 专司 ReadCode / Outline 跨仓只读瞭望；如需修改该仓源码，请切换到该仓对应的 projectId 施工。`);
            }
            const mountRootInfo = { root: mount.root, writable: runtime.resolver.isWritable(mount.root) };
            const file = runtime.resolver.resolveInProject(mountRootInfo, relSub);
            return { ...file, mountAlias: alias, mountRoot: mount.root, displayPath: `@${alias}/${file.rel}` };
        }
        const file = runtime.resolver.resolveInProject(ctx.rootInfo, input);
        if (write && !runtime.resolver.isWritable(file.abs)) {
            throw new Error(`${P} 路径不在已启用工作区或允许目录内：${file.abs}`);
        }
        return file;
    }
    function todoRefsOf(args) {
        const raw = A.pick(args, 'todo', 'todoId');
        if (raw === undefined) return { value: undefined, refs: [] };
        const refs = A.list(raw)
            .flatMap(v => String(v).split(/[\s，、;；]+/))
            .map(v => v.replace(/^#/, '').trim())
            .filter(Boolean);
        return { value: refs.length === 1 ? Number(refs[0]) : refs.map(Number), refs };
    }
    function pushAutoNote(executionContext, note) {
        if (!executionContext || !note) return;
        if (!Array.isArray(executionContext._pfAutoNotes)) executionContext._pfAutoNotes = [];
        if (!executionContext._pfAutoNotes.includes(note)) executionContext._pfAutoNotes.push(note);
    }

    async function rememberProjectBinding(project, rootInfo, args, executionContext, { persistWorkTopic = false } = {}) {
        if (!project?.id) return;
        const identity = sessionBinding.resolveActorIdentity(args, executionContext);
        sessionBindings.recordProject(identity, project, rootInfo?.root || project.root || null);
        if (persistWorkTopic && identity.hasTrustedTopic && identity.actor && typeof store().registerWorkTopic === 'function') {
            try {
                await store().registerWorkTopic(project.id, identity.actor, identity.topicId);
            } catch {
                // 静默登记失败不阻断主流程
            }
        }
    }

    async function todoOf(project, args, executionContext = null) {
        const rawTodoPresent = args && (
            (Object.hasOwn(args, 'todo') && args.todo !== undefined)
            || (Object.hasOwn(args, 'todoid') && args.todoid !== undefined)
        );
        const hasExplicitTodo = args && (
            (Object.hasOwn(args, 'todo') && args.todo !== undefined && args.todo !== null && String(args.todo).trim() !== '')
            || (Object.hasOwn(args, 'todoid') && args.todoid !== undefined && args.todoid !== null && String(args.todoid).trim() !== '')
        );
        if (rawTodoPresent && !hasExplicitTodo) {
            throw new Error(`${P} todo 不能为空或 null（若无需指定，请直接省略 todo 参数）。`);
        }
        const { value, refs } = hasExplicitTodo ? todoRefsOf(args) : { value: undefined, refs: [] };
        if (!refs.length) {
            // 仅在模型彻底未传 todo 时，按当前可信执行主体明确领取的 doing 项兜底（绝不抢其他 Agent 的 doing）
            if (!executionContext) return { todo: null, value: undefined };
            const identity = sessionBinding.resolveActorIdentity(args, executionContext);
            const claimedSeq = sessionBindings.getTodoClaim(identity, project.id);
            if (!claimedSeq) return { todo: null, value: undefined };
            try {
                const candidate = await store().getTodoBySeq(project.id, claimedSeq);
                if (!candidate || candidate.status !== 'doing') {
                    sessionBindings.clearTodoClaims(identity, project.id, [claimedSeq]);
                    return { todo: null, value: undefined };
                }
                const ownerLower = String(candidate.updated_by || '').trim().toLowerCase();
                const actorLower = String(identity.actor || '').trim().toLowerCase();
                if (ownerLower && actorLower && ownerLower !== actorLower) {
                    sessionBindings.clearTodoClaims(identity, project.id, [claimedSeq]);
                    return { todo: null, value: undefined };
                }
                pushAutoNote(executionContext, `ℹ️ 已兜底 todo=\`#${claimedSeq}\`（本主体当前 doing：${candidate.title}）`);
                return { todo: candidate, value: claimedSeq };
            } catch {
                return { todo: null, value: undefined };
            }
        }
        const todos = [];
        const missing = [];
        for (const ref of refs) {
            const seq = Number(ref);
            const todo = Number.isInteger(seq) ? await store().getTodoBySeq(project.id, seq) : null;
            if (!todo) missing.push(`#${ref}`);
            else if (!todos.some(t => t.id === todo.id)) todos.push(todo);
        }
        if (missing.length) throw new Error(`${P} todo ${missing.join('、')} 不存在（收到 todo=“${args.todo ?? args.todoid}”）。可用 GetProject 查看 todo 列表。`);
        const actor = executionContext ? maidOf(args, executionContext) : null;
        for (const todo of todos) {
            if (todo.status === 'pending') {
                await store().updateTodo(project.id, todo.seq, actor ? { status: 'doing', updatedBy: actor } : { status: 'doing' });
            }
        }
        if (executionContext && todos.length === 1) {
            const identity = sessionBinding.resolveActorIdentity(args, executionContext);
            sessionBindings.recordTodoClaim(identity, project.id, todos[0].seq);
        }
        return { todo: todos[0], value };
    }

    function readDisk(abs) {
        return fsp.stat(abs).then(async stat => {
            if (stat.isDirectory()) throw new Error(`${P} ${abs} 是目录，不是文件。`);
            const buffer = await fsp.readFile(abs);
            return { exists: true, buffer, hash: crypto.createHash('sha256').update(buffer).digest('hex') };
        }).catch(error => {
            if (error.code === 'ENOENT') return { exists: false, buffer: null, hash: null };
            throw error;
        });
    }
    function decodeText(buffer, rel) {
        if (buffer.length > runtime.maxEditSize) {
            throw new Error(`${P} ${rel} 超过可编辑上限 ${T.formatFileSize(runtime.maxEditSize)}。`);
        }
        if (buffer.subarray(0, 8000).includes(0)) {
            throw new Error(`${P} ${rel} 是二进制或 UTF-16 文件，不能按文本编辑。`);
        }
        const bom = buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF;
        const raw = buffer.toString('utf8', bom ? 3 : 0);
        return { bom, lineEnding: T.detectLineEnding(raw), text: T.normalizeEol(raw) };
    }
    async function blobBuffer(hash) {
        if (!hash) return null;
        return store().getBlob(hash);
    }
    async function blobText(hash) {
        const buf = await blobBuffer(hash);
        if (!buf) return '';
        if (buf.subarray(0, 8000).includes(0)) return null;
        return T.normalizeEol(buf.toString('utf8').replace(/^\uFEFF/, ''));
    }
    async function guiBlobText(hash) {
        if (!hash) return { exists: false, binary: false, truncated: false, size: 0, text: '' };
        const buf = await blobBuffer(hash);
        if (!buf) return { exists: false, binary: false, truncated: false, size: 0, text: '' };
        if (buf.subarray(0, 8000).includes(0)) return { exists: true, binary: true, truncated: false, size: buf.length, text: '' };
        const truncated = buf.length > 2 * 1024 * 1024;
        const text = T.normalizeEol(buf.subarray(0, truncated ? 2 * 1024 * 1024 : buf.length).toString('utf8').replace(/^\uFEFF/, ''));
        return { exists: true, binary: false, truncated, size: buf.length, text };
    }

    function astStatusNote() {
        const indexer = runtime.indexer;
        if (!indexer) return '索引器未初始化';
        if (indexer.disabled) return '已通过配置 AST_INDEX_ENABLED=false 关闭';
        const st = typeof indexer.status === 'function' ? indexer.status() : null;
        if (st?.circuit) return st.circuit;
        return null;
    }
    function astUnavailableReason(rel) {
        if (runtime.indexer && typeof runtime.indexer.supports === 'function' && !runtime.indexer.supports(rel)) {
            return '该文件类型不支持 AST 符号（支持 JS/TS/TSX/Vue/Python/Rust/C/C++/Go/Java/C#/Lua/Lean 4 及几何 Outline 等），请用 lines / target 定位';
        }
        return `AST 索引器不可用（${astStatusNote() || '启动失败或暂时降级'}），请用 lines / target 定位`;
    }
    async function outlineOf(rel, text) {
        const indexer = runtime.indexer;
        if (!indexer || typeof indexer.supports === 'function' && !indexer.supports(rel)) return null;
        return indexer.outline(text, rel);
    }
    async function resolveSymbolInFile(file, ref, options = {}) {
        const disk = await readDisk(file.abs);
        if (!disk.exists) throw new Error(`${P} 文件不存在：${file.rel}`);
        const meta = decodeText(disk.buffer, file.rel);
        const outline = await outlineOf(file.rel, meta.text);
        if (!outline) throw new Error(`${P} ${file.rel}：${astUnavailableReason(file.rel)}。`);
        const res = SR.resolveInOutline(outline, ref, options);
        return { disk, meta, outline, res };
    }
    function renderSymbolMiss(file, res, command) {
        if (res.status === 'notFound') {
            return `## ❌ 未找到符号 \`${res.query}\` · \`${file.rel}\`\n- 最相似的符号：\n${SR.renderSuggestions(res.suggestions)}\n- 可用 Outline path=${file.rel} 查看全部符号，或用 FindSymbol 在工程内查找。`;
        }
        return `## ⚠️ 符号 \`${res.query}\` 在 \`${file.rel}\` 中有 ${res.total} 处同名定义，未执行 ${command}${res.tooMany ? `（仅列出前 ${res.candidates.length} 处）` : ''}\n${SR.renderCandidateLines(res.candidates)}\n- 下一步：保留原参数，加 pick=候选序号 或 line=近似行号 重发；也可写更完整的限定名。`;
    }

    function collectReadTargets(ctx, args) {
        const targets = [];
        const single = A.str(args, 'path', 'file', 'filePath');
        const symbolArg = A.str(args, 'symbol');
        if (single) {
            const { path: p0, lines } = splitPathRange(single);
            const { path: p, symbol } = SR.splitPathSymbol(p0);
            targets.push({ ...fileOf(ctx, p), lines: A.str(args, 'lines') || lines, symbol: symbol || symbolArg || null });
        } else if (symbolArg) {
            throw new Error(`${P} ReadCode 的 symbol= 需要配合 path（或直接写 path=文件#符号）。不知道在哪个文件时先用 FindSymbol。`);
        }
        for (const entry of A.list(A.pick(args, 'paths', 'files'))) {
            const { path: p0, lines } = splitPathRange(entry);
            const { path: p, symbol } = SR.splitPathSymbol(p0);
            targets.push({ ...fileOf(ctx, p), lines, symbol });
        }
        const pattern = A.str(args, 'glob', 'pattern');
        if (pattern) {
            const { globSync } = require('glob');
            const matches = globSync(pattern.replace(/\\/g, '/'), {
                cwd: ctx.rootInfo.root, nodir: true, dot: false, absolute: true,
                ignore: ['**/node_modules/**', '**/.git/**'],
            }).sort().slice(0, 200);
            for (const abs of matches) targets.push({ ...fileOf(ctx, abs), lines: A.str(args, 'lines') || undefined });
        }
        if (!targets.length) throw new Error(`${P} ReadCode 需要 path、paths 或 glob。`);
        const seen = new Set();
        return targets.filter(t => {
            const key = `${t.rel}|${t.lines || ''}|${t.symbol || ''}`;
            return seen.has(key) ? false : (seen.add(key), true);
        });
    }
    // 把超长的一行截为首个命中位置前后的一段；没有命中的上下文行只保留开头。
    function clipFindLine(line, queries) {
        if (line.length <= FIND_LINE_CLIP) return line;
        let at = -1;
        let length = 0;
        for (const query of queries) {
            const index = line.indexOf(query);
            if (index >= 0 && (at < 0 || index < at)) { at = index; length = query.length; }
        }
        const start = at < 0 ? 0 : Math.max(0, at - FIND_CLIP_SIDE);
        const end = at < 0 ? FIND_CLIP_SIDE * 2 : Math.min(line.length, at + length + FIND_CLIP_SIDE);
        const piece = line.slice(start, end).slice(0, FIND_LINE_CLIP * 2);
        return `${piece}  ⟪行过长（${line.length} 字），已截取第 ${start + 1}-${start + piece.length} 字⟫`;
    }
    async function findInFiles(ctx, targets, needle) {
        const fragments = splitFindQuery(T.normalizeEol(needle));
        const multi = fragments.length > 1;
        const counts = new Map(fragments.map(fragment => [fragment, 0]));
        const lineQueries = fragments.flatMap(fragment => String(fragment).trim().split('\n'))
            .map(part => part.trim()).filter(Boolean);
        const out = [];
        let total = 0;
        let shown = 0;
        let shownChars = 0;
        let clipped = 0;
        let artifactHits = 0;
        let capped = false;
        // 构建产物照常搜索，但排在源码之后，避免显示名额被压缩文件占满。
        const ordered = [...targets.filter(target => !BUILD_ARTIFACT_RE.test(target.rel)),
            ...targets.filter(target => BUILD_ARTIFACT_RE.test(target.rel))];
        for (const target of ordered) {
            const disk = await readDisk(target.abs);
            if (!disk.exists) { out.push(`- \`${target.rel}\`：文件不存在`); continue; }
            let meta;
            try { meta = decodeText(disk.buffer, target.rel); } catch { continue; }
            const lines = T.splitLines(meta.text).lines;
            const seen = new Set();
            const hits = [];
            for (const fragment of fragments) {
                const query = String(fragment).trim();
                if (!query) continue;
                if (query.includes('\n')) {
                    let from = 0;
                    for (;;) {
                        const at = meta.text.indexOf(query, from);
                        if (at < 0) break;
                        const line = meta.text.slice(0, at).split('\n').length;
                        const endLine = line + query.split('\n').length - 1;
                        const key = `${line}-${endLine}`;
                        if (!seen.has(key)) { seen.add(key); hits.push({ startLine: line, endLine }); }
                        counts.set(fragment, counts.get(fragment) + 1);
                        from = at + Math.max(1, query.length);
                    }
                } else {
                    lines.forEach((line, index) => {
                        if (!line.includes(query)) return;
                        const key = `${index + 1}-${index + 1}`;
                        if (!seen.has(key)) { seen.add(key); hits.push({ startLine: index + 1, endLine: index + 1 }); }
                        counts.set(fragment, counts.get(fragment) + 1);
                    });
                }
            }
            if (hits.length) awareness.observe(ctx.project.id,target.abs,disk.hash,true);
            hits.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
            const outline = hits.length ? await outlineOf(target.rel, meta.text) : null;
            total += hits.length;
            const artifact = BUILD_ARTIFACT_RE.test(target.rel);
            if (artifact) artifactHits += hits.length;
            for (const hit of hits) {
                if (shown >= FIND_SHOW_LIMIT || capped) break;
                const from = Math.max(1, hit.startLine - 2);
                const to = Math.min(lines.length, hit.endLine + 2);
                const source = lines.slice(from - 1, to);
                const visible = source.map(line => clipFindLine(line, lineQueries));
                const body = T.numberLines(visible, from);
                const scope = SR.enclosingChain(outline?.symbols, hit.startLine);
                const label = target.displayPath || target.rel;
                const block = `#### \`${label}\` · L${hit.startLine}-${hit.endLine}${scope ? ` · in ${scope}` : ''}${artifact ? ' · 构建产物' : ''}\n${T.markdownFence(body, T.languageOf(target.rel))}`;
                if (shown && shownChars + block.length > FIND_MAX_CHARS) { capped = true; break; }
                if (visible.some((line, index) => line !== source[index])) clipped += 1;
                out.push(block);
                shownChars += block.length;
                shown += 1;
            }
        }
        const rest = total - shown;
        const notes = [
            rest > 0 ? `- 只显示前 ${shown} 处（${capped ? `结果达到 ${FIND_MAX_CHARS} 字上限` : `最多显示 ${FIND_SHOW_LIMIT} 处`}），还有 ${rest} 处未显示；可缩小 path / glob 范围或使用更具体的查询。` : '',
            clipped ? `- 有 ${clipped} 处包含超过 ${FIND_LINE_CLIP} 字的行，只截取了命中位置前后各 ${FIND_CLIP_SIDE} 字。` : '',
            artifactHits ? `- 其中 ${artifactHits} 处位于构建产物（dist/、build/、*.min.js 等），排在源码之后。` : '',
        ].filter(Boolean).map(line => `\n${line}`).join('');
        const head = `## Find “${String(needle).split('\n')[0].slice(0, 60)}” · 共 ${total} 处${rest > 0 ? `（仅显示前 ${shown} 处）` : ''}\n${projectHeader(ctx.project, ctx.rootInfo)}${notes}`;
        return textResult(`${head}\n\n${out.join('\n\n') || '- 未找到。'}`, {
            command: 'ReadCode', mode: 'find', total,
            fragments: multi ? Object.fromEntries(counts) : undefined,
        });
    }
    async function readCode(args, executionContext) {
        const capsuleId = A.str(args, 'capsuleId', 'capsule');
        if (capsuleId) {
            const ownerKey = resolveDraftOwnerKey(args, executionContext);
            const requestedProjectId = A.str(args, 'projectId', 'project', 'id') || null;
            const inspect = capsuleStore.inspectCapsule || capsuleStore.inspectDraft;
            const capsule = inspect(capsuleId, { projectId: requestedProjectId, ownerKey });
            const view = capsule.kind === 'prepared'
                ? editCapsule.renderPreparedRead(capsule)
                : draftPatch.renderDraftRead(capsule, A.lowerKeys(args));
            return textResult(view.text, view.details);
        }
        const ctx = await projectOf(args);
        const targets = collectReadTargets(ctx, args);
        const needle = A.pick(args, 'find', 'search');
        if (needle !== undefined) return findInFiles(ctx, targets, String(needle));
        const showLine = A.bool(A.pick(args, 'showLine', 'showLines', 'lineNumbers'), true);
        const range = A.str(args, 'range') || 'full';
        const context = Math.max(0, Math.floor(Number(A.pick(args, 'context')) || 0));
        const symNotes = [];
        const misses = [];
        const symbols = [];
        const readable = [];
        for (const target of targets) {
            if (!target.symbol) { readable.push(target); continue; }
            try {
                const resolved = await resolveSymbolInFile(target, target.symbol, { pick: A.pick(args, 'pick'), line: A.pick(args, 'line') });
                if (resolved.res.status !== 'ok') { misses.push(renderSymbolMiss(target, resolved.res, 'ReadCode')); continue; }
                const sym = resolved.res.symbol;
                const rg = SR.symbolRange(sym, { range, context, lineCount: T.splitLines(resolved.meta.text).lines.length });
                symNotes.push(`- \`${target.rel}#${sym.qualified}\` · ${sym.kind} · 读取 L${rg.startLine}-${rg.endLine}${context ? `，上下文 ±${context} 行` : ''}`);
                symbols.push({ path: target.rel, ...sym, readStart: rg.startLine, readEnd: rg.endLine });
                readable.push({ ...target, lines: `${rg.startLine}-${rg.endLine}` });
            } catch (error) {
                misses.push(`## ❌ \`${target.rel}#${target.symbol}\`\n- ${error.message}`);
            }
        }
        const result = await readFilesAsContent(
            readable.map(t => {
                const label = t.displayPath || t.rel;
                return { absPath: t.abs, displayPath: t.symbol ? `${label}#${t.symbol}` : label, lines: t.lines };
            }),
            { withLineNumbers: showLine, maxFiles: runtime.readMaxFiles, maxTotalBytes: runtime.readMaxBytes, maxFileSize: runtime.maxEditSize * 4,
                onSourceBytes: (abs, buffer, partial) => awareness.observe(ctx.project.id,abs,crypto.createHash('sha256').update(buffer).digest('hex'),partial) },
        );
        const head = {
            type: 'text',
            text: [
                `## ReadCode · ${result.read.length} 个文件`,
                projectHeader(ctx.project, ctx.rootInfo),
                showLine ? '- 行号前缀 `N | ` 仅供定位，EditCode 时可直接粘贴，插件会自动剥除。' : '',
                symNotes.length ? `### 符号\n${symNotes.join('\n')}` : '',
            ].filter(Boolean).join('\n'),
        };
        const parts = [head, ...result.parts];
        let projectedContracts = [];
        if (readable.length === 1 && runtime.indexer?.usable && typeof runtime.indexer.projectContracts === 'function') {
            try {
                const proj = await runtime.indexer.projectContracts(readable[0].mountRoot || ctx.rootInfo.root, {
                    path: readable[0].rel,
                    limit: 8,
                    ignoreDirs: ignoreDirsOf(),
                });
                if (proj?.contracts?.length) {
                    projectedContracts = proj.contracts;
                    const lines = projectedContracts.map(c => `- \`${c.targetPath}#${c.name}\` (L${c.line}): \`${c.signature}\``);
                    parts.push({ type: 'text', text: `### 关联契约（直接导入）\n${lines.join('\n')}` });
                }
            } catch { /* 非阻断增强 */ }
        }
        if (misses.length) parts.push({ type: 'text', text: misses.join('\n\n') });
        return partsResult(parts, { command: 'ReadCode', read: result.read, skipped: result.skipped, failed: result.failed, symbols, symbolMisses: misses.length, ...(projectedContracts.length ? { contracts: projectedContracts } : {}) });
    }

    async function outlineCmd(args) {
        const ctx = await projectOf(args);
        const inputs = [A.str(args, 'path', 'file', 'filePath'), ...A.list(A.pick(args, 'paths', 'files'))].filter(Boolean);
        if (!inputs.length) throw new Error(`${P} Outline 需要 path 或 paths（多个用换行或逗号分隔）。`);
        const depth = posInt(A.pick(args, 'depth'), undefined);
        const kinds = A.list(A.pick(args, 'kind', 'kinds'));
        const seen = new Set();
        const files = [];
        for (const input of inputs) {
            const file = fileOf(ctx, SR.splitPathSymbol(splitPathRange(input).path).path);
            if (seen.has(file.rel)) continue;
            seen.add(file.rel);
            files.push(file);
        }
        const blocks = [];
        const details = [];
        for (const file of files.slice(0, runtime.readMaxFiles)) {
            const disk = await readDisk(file.abs);
            if (!disk.exists) { blocks.push(`### \`${file.rel}\`\n- 文件不存在`); continue; }
            if (isBinaryExtension(file.rel)) {
                let outline = await outlineOf(file.rel, null);
                if (!outline) {
                    try { outline = parseBinaryBuffer(disk.buffer, file.rel, disk.buffer.length); } catch { /* 后面统一报错 */ }
                }
                if (!outline) { blocks.push(`### \`${file.rel}\`\n- ${astUnavailableReason(file.rel)}`); continue; }
                if (outline.isBinary) {
                    const secLines = (outline.sections || []).map(s => `  - 节区 \`${s.name}\` · VAddr: ${s.virtualAddress} | Raw: ${(s.rawSize / 1024).toFixed(1)} KB | Perm: ${s.permissions}`);
                    const symLines = (outline.symbols || []).map(s => `  - 导出 \`${s.name}\` · RVA: ${s.rva}${s.demangled && s.demangled !== s.name ? ` (${s.demangled})` : ''}`);
                    blocks.push([`### \`${file.rel}\` · ${outline.format || 'Binary'} / ${outline.architecture || 'unknown'} · 节区 ${outline.sections?.length || 0} / 导出 ${outline.symbols?.length || 0}`, secLines.join('\n') || '- （无节区信息）', symLines.join('\n') || '- （无导出符号）'].join('\n'));
                    details.push({ path: file.rel, isBinary: true, format: outline.format, architecture: outline.architecture, sections: outline.sections, symbols: outline.symbols });
                    continue;
                }
            }
            let meta;
            try { meta = decodeText(disk.buffer, file.rel); } catch (error) { blocks.push(`### \`${file.rel}\`\n- ${error.message}`); continue; }
            const outline = await outlineOf(file.rel, meta.text);
            if (!outline) { blocks.push(`### \`${file.rel}\`\n- ${astUnavailableReason(file.rel)}`); continue; }
            const rendered = SR.renderOutline(outline, { depth, kinds });
            blocks.push([`### \`${file.rel}\` · ${outline.lang} · ${outline.lineCount} 行 · 显示 ${rendered.shown}/${rendered.total} 个符号${outline.hasError ? ' · ⚠️ 文件存在语法错误，区间为尽力提取' : ''}`, rendered.text || '- （无符号）'].join('\n'));
            details.push({ path: file.rel, lang: outline.lang, hasError: outline.hasError, lineCount: outline.lineCount, symbols: outline.symbols });
        }
        if (files.length > runtime.readMaxFiles) blocks.push(`- ⚠️ 仅处理前 ${runtime.readMaxFiles} 个文件（共 ${files.length} 个）。`);
        const head = [`## Outline · ${files.length} 个文件`, projectHeader(ctx.project, ctx.rootInfo), '- `L起-止` 为签名行到结束行，`注释自 L` 为含前置注释 / 装饰器的起点。可用 `path#限定名` 回填 ReadCode / EditCode / MoveCode / CopyCode。'].join('\n');
        return textResult(`${head}\n\n${blocks.join('\n\n')}`, { command: 'Outline', files: details });
    }

    async function findSymbolCmd(args) {
        const ctx = await projectOf(args);
        const name = A.str(args, 'name', 'symbol', 'query');
        if (!name) throw new Error(`${P} FindSymbol 需要 name（符号名或限定名）。`);
        if (!runtime.indexer?.usable) throw new Error(`${P} FindSymbol 需要 AST 索引器：${astStatusNote() || '不可用'}。可改用 ReadCode glob=… find=… 做文本查找。`);
        const scopeArg = A.str(args, 'scope').toLowerCase();
        let root = ctx.rootInfo.root;
        let scopeLabel = '工程根';
        if (scopeArg === 'workspace') {
            const ws = runtime.resolver.list().filter(item => isPathInside(root, item.path) || path.resolve(item.path) === path.resolve(root))
                .sort((a, b) => b.path.length - a.path.length)[0];
            if (ws) { root = path.resolve(ws.path); scopeLabel = `工作区 \`${ws.alias}\`（工程外的结果只读）`; }
            else scopeLabel = '工程根（未找到所属工作区）';
        } else if (scopeArg && scopeArg !== 'project') {
            throw new Error(`${P} scope 只能是 project（默认）或 workspace。`);
        }
        const query = {
            kind: A.str(args, 'kind') || undefined,
            glob: A.str(args, 'glob', 'pattern') || undefined,
            exact: A.bool(A.pick(args, 'exact'), false),
            limit: Math.min(posInt(A.pick(args, 'limit'), 20), 500),
        };
        let usedName = name;
        let result = await runtime.indexer.findSymbols(root, { ...query, name });
        const alt = swapQualifier(name);
        if (result && !result.total && alt) {
            const retry = await runtime.indexer.findSymbols(root, { ...query, name: alt });
            if (retry && retry.total) { result = retry; usedName = alt; }
        }
        if (!result) throw new Error(`${P} FindSymbol 失败：${astStatusNote() || 'AST 索引器暂时不可用'}。`);
        const hits = (result.hits || []).map(hit => {
            const abs = path.resolve(root, ...String(hit.path).split(/[\\/]+/));
            const inProject = isPathInside(abs, ctx.rootInfo.root);
            const rel = inProject ? toPosixRelative(ctx.rootInfo.root, abs) : toPosixRelative(root, abs);
            return { ...hit, rel, inProject };
        });
        const lines = hits.map(hit => `- \`${hit.rel}#${hit.qualified || hit.name}\` · ${SR.lineLabel(hit)} · ${hit.kind}${hit.inProject ? '' : ' · （工程外，只读）'} — ${SR.oneLine(hit.signature)}`);
        const stats = `- 范围：${scopeLabel} · 扫描 ${result.scanned} 个文件 · 解析 ${result.parsed} · ${result.lines} 行 · 命中 ${result.total}${result.total > hits.length ? `（显示前 ${hits.length}）` : ''}${result.truncated ? ' · ⚠️ 扫描已截断' : ''}`;
        return textResult([
            `## FindSymbol “${usedName}”${usedName !== name ? `（按 ${usedName} 重试后命中）` : ''}${query.kind ? ` · kind=${query.kind}` : ''}${query.exact ? ' · exact' : ''}`,
            projectHeader(ctx.project, ctx.rootInfo), stats,
            lines.join('\n') || '- 未找到。',
            hits.length ? '- 每条结果可直接写成 `path=文件#限定名` 交给 ReadCode / EditCode。' : '',
        ].filter(Boolean).join('\n'), {
            command: 'FindSymbol', total: result.total, scanned: result.scanned, parsed: result.parsed, truncated: result.truncated,
            hits: hits.map(({ rel, inProject, name: n, qualified, kind, fullStart, start, end, signature, lang }) => ({ path: rel, inProject, name: n, qualified, kind, fullStart, start, end, signature, lang })),
        });
    }

    function scanRootOf(ctx, args) {
        const scopeArg = A.str(args, 'scope').toLowerCase();
        const root = ctx.rootInfo.root;
        if (!scopeArg || scopeArg === 'project') return { root, label: '工程根' };
        if (scopeArg !== 'workspace') throw new Error(`${P} scope 只能是 project（默认）或 workspace。`);
        const ws = runtime.resolver.list().filter(item => isPathInside(root, item.path))
            .sort((a, b) => b.path.length - a.path.length)[0];
        return ws ? { root: path.resolve(ws.path), label: `工作区 \`${ws.alias}\`` } : { root, label: '工程根（未找到所属工作区）' };
    }
    function ignoreDirsOf() {
        try {
            const { DEFAULT_IGNORED_DIRS } = require('../../../modules/services/workspaceIndex');
            return [...DEFAULT_IGNORED_DIRS];
        } catch {
            return ['node_modules', '.git', 'dist', 'build', 'target'];
        }
    }
    function passiveGraphOf(workspaceRoot, candidateAbs = null, maxAgeMs = 300000) {
        if (!LG.defaultGraphCache?.peek) return null;
        const wsRoot = path.resolve(workspaceRoot);
        const subRoot = candidateAbs && LG.resolveSubprojectRoot
            ? LG.resolveSubprojectRoot(wsRoot, path.dirname(candidateAbs))
            : wsRoot;
        const ignoreDirs = ignoreDirsOf();
        const roots = subRoot === wsRoot ? [wsRoot] : [subRoot, wsRoot];
        for (const root of roots) {
            for (const mode of ['registry-assisted', 'static']) {
                const hit = LG.defaultGraphCache.peek(root, { traceMode: mode, ignoreDirs, strictIgnoreDirs: true, maxAgeMs })
                    || LG.defaultGraphCache.peek(root, { traceMode: mode, maxAgeMs });
                if (hit) return { graph: hit.graph, decls: hit.decls, subRoot: root, builtAt: hit.builtAt };
            }
        }
        return null;
    }
    async function invalidateGraphForFiles(workspaceRoot, absOrRelFiles) {
        if (!runtime.indexer?.usable || !LG.defaultGraphCache?.invalidateFile) return false;
        let timer;
        try {
            return await Promise.race([
                LG.defaultGraphCache.invalidateFile(workspaceRoot, absOrRelFiles, {
                    indexer: runtime.indexer,
                    ignoreDirs: ignoreDirsOf(),
                }).then(() => true),
                new Promise(resolve => { timer = setTimeout(() => resolve(false), 2500); }),
            ]);
        } catch {
            return false;
        } finally {
            clearTimeout(timer);
        }
    }
    function resolveInsideRoot(projectRoot, relOrAbsList = []) {
        const root = path.resolve(projectRoot);
        const out = [];
        const seen = new Set();
        for (const raw of relOrAbsList) {
            if (!raw || typeof raw !== 'string') continue;
            const clean = SR.splitPathSymbol(raw).path.trim();
            if (!clean) continue;
            const abs = path.isAbsolute(clean) ? path.resolve(clean) : path.resolve(root, clean);
            if (!isPathInside(abs, root) || seen.has(abs)) continue;
            seen.add(abs);
            out.push(abs);
        }
        return out;
    }
    function rebaseImpactPaths(impact, subRoot, projectRoot) {
        if (!impact || path.resolve(subRoot) === path.resolve(projectRoot)) return impact;
        const rebase = rel => toPosixRelative(projectRoot, path.resolve(subRoot, rel));
        return {
            brokenExports: (impact.brokenExports || []).map(item => ({
                ...item,
                path: rebase(item.path),
                callers: (item.callers || []).map(c => ({ ...c, path: rebase(c.path) })),
            })),
            affectedTests: (impact.affectedTests || []).map(rebase),
        };
    }
    function captureBeforeWrite(projectRoot, candidatePaths = []) {
        if (!projectRoot || !runtime.indexer?.usable || typeof LG.captureFileExports !== 'function') return null;
        try {
            const absList = resolveInsideRoot(projectRoot, candidatePaths);
            if (!absList.length) return null;
            const hit = passiveGraphOf(projectRoot, absList[0]);
            if (!hit?.graph) return null;
            const subRels = absList.filter(abs => isPathInside(abs, hit.subRoot)).map(abs => toPosixRelative(hit.subRoot, abs));
            return { subRoot: hit.subRoot, exports: LG.captureFileExports(hit.graph, subRels) };
        } catch {
            return null;
        }
    }
    function serializeBeforeExports(beforeExports) {
        if (!beforeExports) return null;
        if (beforeExports instanceof Map) {
            const out = {};
            for (const [rel, names] of beforeExports.entries()) {
                if (typeof rel !== 'string' || !rel) continue;
                out[rel] = names ? [...names] : [];
            }
            return Object.keys(out).length ? out : null;
        }
        if (typeof beforeExports === 'object' && !Array.isArray(beforeExports)) {
            return Object.keys(beforeExports).length ? beforeExports : null;
        }
        return null;
    }
    async function appendWriteImpact(renderedText, details, { projectRoot, beforeSnap, changedPaths = [], sessionKey = null } = {}) {
        if (!projectRoot || !details || !runtime.indexer?.usable) {
            return { text: renderedText, details };
        }
        const committed = details.status === 'ok' || details.batchId !== undefined || details.nodeId !== undefined || Array.isArray(details.nodeIds);
        if (!committed) return { text: renderedText, details };
        try {
            const changedAbs = resolveInsideRoot(projectRoot, changedPaths);
            if (!changedAbs.length) return { text: renderedText, details };
            let impact = null;
            if (typeof runtime.indexer.writeImpact === 'function') {
                const subRoot = beforeSnap?.subRoot || path.resolve(projectRoot);
                const subRels = changedAbs
                    .filter(abs => isPathInside(abs, subRoot))
                    .map(abs => toPosixRelative(subRoot, abs));
                if (subRels.length) {
                    const serializedBefore = serializeBeforeExports(beforeSnap?.exports);
                    let nativeRaw = null;
                    try {
                        nativeRaw = await runtime.indexer.writeImpact(subRoot, {
                            changedPaths: subRels,
                            ...(serializedBefore ? { beforeExports: serializedBefore } : {}),
                            ignoreDirs: ignoreDirsOf(),
                        });
                    } catch {
                        nativeRaw = null;
                    }
                    if (nativeRaw && typeof nativeRaw === 'object'
                        && Array.isArray(nativeRaw.brokenExports)
                        && Array.isArray(nativeRaw.affectedTests)) {
                        impact = rebaseImpactPaths(nativeRaw, subRoot, projectRoot);
                    }
                }
            }
            if (!impact && typeof LG.analyzeWriteImpact === 'function') {
                const refreshed = await invalidateGraphForFiles(projectRoot, changedAbs);
                const afterHit = refreshed ? passiveGraphOf(projectRoot, changedAbs[0]) : null;
                if (afterHit?.graph) {
                    const subRels = changedAbs.filter(abs => isPathInside(abs, afterHit.subRoot)).map(abs => toPosixRelative(afterHit.subRoot, abs));
                    const beforeExports = beforeSnap && beforeSnap.subRoot === afterHit.subRoot ? beforeSnap.exports : null;
                    const rawImpact = LG.analyzeWriteImpact({ beforeExports, graph: afterHit.graph, changedPaths: subRels });
                    impact = rebaseImpactPaths(rawImpact, afterHit.subRoot, projectRoot);
                }
            }
            const CONTRACT_CHECK_MAX_FILES = 16;
            let contractMismatches = [];
            let contractCheckTruncated = null;
            if (runtime.indexer?.usable && typeof runtime.indexer.checkContracts === 'function') {
                const jsTsTargets = [];
                for (const abs of changedAbs) {
                    const rel = toPosixRelative(projectRoot, abs);
                    if (/\.(?:js|mjs|cjs|ts|tsx|jsx)$/i.test(rel)) jsTsTargets.push({ abs, rel });
                }
                const sample = jsTsTargets.slice(0, CONTRACT_CHECK_MAX_FILES);
                let checked = 0;
                for (const { abs, rel } of sample) {
                    try {
                        const text = await fsp.readFile(abs, 'utf8');
                        const res = await runtime.indexer.checkContracts(projectRoot, { path: rel, text, ignoreDirs: ignoreDirsOf() });
                        if (!Array.isArray(res?.mismatches)) continue;
                        contractMismatches.push(...res.mismatches);
                        checked++;
                    } catch { /* Report missing responses without failing the committed edit. */ }
                }
                if (checked < jsTsTargets.length) {
                    contractCheckTruncated = { checked, total: jsTsTargets.length, attempted: sample.length };
                }
            }
            let crossRepoImpacts = [];
            if (details?.projectId && typeof store().listMounts === 'function'
                && runtime.indexer?.usable && typeof runtime.indexer.federatedImpact === 'function') {
                try {
                    const mounts = await store().listMounts(details.projectId);
                    if (Array.isArray(mounts) && mounts.length > 0) {
                        const fedMounts = [{ alias: 'self', root: projectRoot }, ...mounts.map(m => ({ alias: m.alias, root: m.root }))];
                        const fedChanged = changedAbs.map(abs => toPosixRelative(projectRoot, abs));
                        const fedRes = await runtime.indexer.federatedImpact(fedMounts, {
                            changedPaths: fedChanged, ignoreDirs: ignoreDirsOf(), maxHits: 12,
                        });
                        if (fedRes?.crossRepoImpacts?.length) crossRepoImpacts = fedRes.crossRepoImpacts;
                    }
                } catch { /* 非阻断 */ }
            }
            let leanFeedback = null;
            if (changedAbs.some(abs => /\.lean$/i.test(abs))) {
                try {
                    const leanBridge = require('./leanBridge');
                    if (leanBridge.isAutoCheckEnabled()) {
                        leanFeedback = await leanBridge.checkAfterWrite({
                            projectRoot,
                            changedAbs,
                            timeoutMs: 0,
                        });
                    }
                } catch { /* 非阻断增强 */ }
            }
            if (!impact && !contractMismatches.length && !crossRepoImpacts.length && !contractCheckTruncated && !leanFeedback) {
                return { text: renderedText, details };
            }
            const mergedImpact = {
                ...(impact || { brokenExports: [], affectedTests: [] }),
                ...(contractMismatches.length ? { contractMismatches } : {}),
                ...(contractCheckTruncated ? { contractCheckTruncated } : {}),
                ...(crossRepoImpacts.length ? { crossRepoImpacts } : {}),
                ...(leanFeedback ? { leanFeedback } : {}),
            };
            const { formatWriteImpactHint } = require('./writeImpact');
            const hint = formatWriteImpactHint(mergedImpact, { sessionKey, changedPaths: changedAbs });
            if (hint) {
                return {
                    text: `${renderedText}\n${hint}`,
                    details: {
                        ...details,
                        writeImpact: impact,
                        ...(contractMismatches.length ? { contractMismatches } : {}),
                        ...(contractCheckTruncated ? { contractCheckTruncated } : {}),
                        ...(crossRepoImpacts.length ? { crossRepoImpacts } : {}),
                        ...(leanFeedback ? { leanFeedback } : {}),
                    },
                };
            }
        } catch {
            // 图谱刷新与波及计算属于非阻断增强，任何异常不影响主写回执
        }
        return { text: renderedText, details };
    }
    async function traceCmd(args) {
        const ctx = await projectOf(args);
        const raw = A.str(args, 'target', 'query');
        const target = LG.parseTarget(raw);
        if (!target) throw new Error(`${P} Trace 需要 target，形如 ipc:通道名、global:名称、page:xxx.html、file:相对路径。`);
        if (!runtime.indexer?.usable) throw new Error(`${P} Trace 需要 AST 索引器：${astStatusNote() || '不可用'}。`);
        const scan = scanRootOf(ctx, args);
        const started = Date.now();
        const query = { glob: A.str(args, 'glob') || undefined };
        const traceMode = String(A.str(args, 'traceMode') || '').trim().toLowerCase() === 'static'
            ? 'static'
            : 'registry-assisted';
        const allowPreloadExec = Boolean(ctx.rootInfo.writable);
        const staticDecls = () => ({ status: allowPreloadExec ? 'absent' : 'disabled', apis: [], roleGlobals: null });
        let graph;
        let decls;
        if (!query.glob && typeof LG.defaultGraphCache?.getGraph === 'function') {
            const cached = await LG.defaultGraphCache.getGraph(scan.root, {
                indexer: runtime.indexer,
                ignoreDirs: ignoreDirsOf(),
                traceMode,
                allowPreloadExec,
            });
            graph = cached.graph;
            decls = cached.decls || ((traceMode === 'static' || !allowPreloadExec)
                ? staticDecls()
                : await LG.loadPreloadDecls(scan.root, { allowExec: allowPreloadExec }));
        } else {
            decls = (traceMode === 'static' || !allowPreloadExec)
                ? staticDecls()
                : await LG.loadPreloadDecls(scan.root, { allowExec: allowPreloadExec });
            const base = LG.bridgeGlobalsOf(decls);
            let bridge = runtime.traceBridgeCache.get(scan.root) || base;
            let facts = await runtime.indexer.facts(scan.root, { ...query, bridgeGlobals: bridge });
            if (facts) {
                const extended = [...new Set([...base, ...LG.aliasNames(facts)])].sort();
                if (extended.some(name => !bridge.includes(name))) {
                    bridge = [...new Set([...bridge, ...extended])].sort();
                    runtime.traceBridgeCache.set(scan.root, bridge);
                    facts = await runtime.indexer.facts(scan.root, { ...query, bridgeGlobals: bridge });
                }
            }
            if (!facts) throw new Error(`${P} Trace 失败：${astStatusNote() || 'AST 索引器暂时不可用'}。`);
            graph = LG.buildGraph(scan.root, facts, decls);
        }
        let value = target.value;
        if (target.kind === 'file' || target.kind === 'page') {
            const file = fileOf(ctx, value);
            value = isPathInside(file.abs, scan.root) ? toPosixRelative(scan.root, file.abs) : file.rel;
        }
        const result = LG.trace(graph, target.kind, value);
        const declNote = decls.status === 'ok'
            ? `preload 声明表 ${decls.apis.length} 个 API`
            : decls.status === 'disabled'
                ? '静态模式（未加载 preload 声明表）'
                : decls.status === 'absent'
                    ? '无 preload 声明表（只有字面量边）'
                    : `⚠️ preload 声明表读取失败：${decls.error}`;
        const head = [projectHeader(ctx.project, ctx.rootInfo), `- 范围：${scan.label} · ${graph.stats.scanned} 个 JS/HTML 文件 · ${graph.stats.pages} 个页面 · ${declNote} · ${Date.now() - started} ms${graph.stats.truncated ? ' · ⚠️ 扫描已截断' : ''}`, '- 置信度：literal / const 为字面量或同文件常量直连，declared 经 preload 声明表；动态参数不入边。'].join('\n');
        const [title, ...rest] = result.text.split('\n');
        return textResult([title, head, ...rest].join('\n'), { command: 'Trace', kind: target.kind, found: result.found, ...result.details });
    }
    async function referencesCmd(args, _context, signal) {
        const ctx = await projectOf(args);
        const name = A.str(args, 'name', 'symbol', 'query');
        if (!name) throw new Error(`${P} References 需要 name（符号名）。`);
        if (!runtime.indexer?.usable) throw new Error(`${P} References 需要 AST 索引器：${astStatusNote() || '不可用'}。`);
        const scan = scanRootOf(ctx, args);
        const rawPath = A.str(args, 'path', 'file');
        let relPath;
        if (rawPath) {
            const abs = path.resolve(scan.root, rawPath);
            if (!isPathInside(abs, scan.root)) throw new Error(`${P} References path 越出扫描根：${rawPath}`);
            relPath = toPosixRelative(scan.root, abs);
        }
        const REF = require('./references');
        const r = await REF.findReferences({
            indexer: runtime.indexer,
            root: scan.root,
            name,
            ...(relPath ? { path: relPath } : {}),
            glob: A.str(args, 'glob') || undefined,
            includeTests: A.bool(A.pick(args, 'includeTests'), true),
            limit: Math.min(posInt(A.pick(args, 'limit'), 50), 500),
            budgetMs: Math.min(posInt(A.pick(args, 'budgetMs'), 4000), 30000),
            maxPerFile: Math.min(posInt(A.pick(args, 'maxPerFile'), 5), 50),
            signal,
        });
        const rendered = REF.renderReferences(r).split(/\r?\n/);
        const text = [rendered[0], projectHeader(ctx.project, ctx.rootInfo), ...rendered.slice(1)].join('\n');
        return textResult(text, { command: 'References', scope: scan.label, ...r });
    }

    async function evalSymbolCmd(args, _context, signal) {
        const ctx = await projectOf(args, { write: true });
        const parsed = SR.splitPathSymbol(A.str(args, 'path'));
        const ref = parsed.symbol || A.str(args, 'symbol');
        if (!ref) throw new Error('EvalSymbol requires path=file#symbol');
        const file = fileOf(ctx, parsed.path, { write: true });
        const [realRoot, realFile] = await Promise.all([fsp.realpath(ctx.rootInfo.root), fsp.realpath(file.abs)]);
        if (!isPathInside(realFile, realRoot)) throw new Error('EvalSymbol target resolves outside project root');
        const resolved = await resolveSymbolInFile(file, ref, { pick: A.pick(args, 'pick'), line: A.pick(args, 'line') });
        if (resolved.res.status !== 'ok') {
            return textResult(renderSymbolMiss(file, resolved.res, 'EvalSymbol'), { command: 'EvalSymbol', status: resolved.res.status, candidates: resolved.res.candidates, suggestions: resolved.res.suggestions });
        }
        if (resolved.outline.hasError) return textResult('EvalSymbol: source contains syntax errors; execution rejected', { command: 'EvalSymbol', status: 'syntax_error' });
        const result = await ES.evaluate({ root: ctx.rootInfo.root, file: realFile, symbol: resolved.res.symbol.qualified, symbolInfo: resolved.res.symbol, sourceHash: resolved.disk.hash, args, signal });
        return textResult(ES.render(result, file.rel), { command: 'EvalSymbol', projectId: ctx.project.id, path: file.rel, valueEncoding: 'typed-v1', ...result });
    }

    async function projectSummaryPage(args, command = 'ListProjects') {
        const ws = A.str(args, 'workspace', 'workspaceAlias');
        const all = !ws || ws.toLowerCase() === 'all';
        let workspace = null;
        if (!all) {
            workspace = runtime.resolver.find(ws, { includeDisabled: true });
            if (command === 'SearchProjects' && !workspace) throw new Error(`${P} 工作区“${ws}”不存在。可用 ListWorkspaces 查询。`);
        }
        const rawLimit = A.pick(args, 'limit');
        const limit = rawLimit === undefined ? 10 : Number(rawLimit);
        if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`${P} limit 必须是正整数（默认 10）。`);
        const page = await store().listProjectSummaries({
            workspaceId: workspace?.id || null,
            workspaceAlias: all ? null : (workspace?.alias || ws.toLowerCase()),
            includeDeleted: A.bool(A.pick(args, 'includeDeleted'), false),
            query: A.str(args, 'query') || null,
            limit,
        });
        return { page, all, ws, limit };
    }
    function summaryToToolRow(item) {
        const total = Number(item.todo_total) || 0;
        const done = Number(item.todo_done) || 0;
        return {
            ...item,
            todo_progress: total ? `${done}/${total}` : '无',
        };
    }
    async function listWorkspaces() {
        const list = runtime.resolver.list();
        const activeId = typeof runtime.resolver.active === 'function' ? runtime.resolver.active()?.id : null;
        const lines = list.map(ws => `- \`${ws.alias}\`${ws.id === activeId ? '（当前）' : ''} · ${ws.enabled ? '启用' : '停用'} · ${ws.path}`);
        return textResult(`## 工作区\n${lines.join('\n') || '- （无）请先在“全局设置 → 工作区管理”中登记工作区。'}`, { command: 'ListWorkspaces', workspaces: list });
    }
    async function createProject(args, executionContext) {
        const name = A.str(args, 'name', 'projectName');
        if (!name) throw new Error(`${P} CreateProject 需要 name。`);
        const target = runtime.resolver.resolveNewProjectRoot(A.str(args, 'workspace', 'workspaceAlias'), A.str(args, 'dir', 'directory', 'root'));
        const maid = maidOf(args, executionContext);
        const project = await store().createProject({
            createRoot: true,
            createdBy: maid,
            name: name.slice(0, 200),
            workspaceId: target.workspace?.id || null,
            workspaceAlias: target.workspace?.alias || null,
            root: target.root,
            subpath: target.subpath || '',
        });
        const titles = A.list(A.pick(args, 'todos', 'todo'));
        if (titles.length) await store().addTodos(project.id, titles, maid);
        // 建工程时可直接写首页；回执提示按「本话题有没有写了首页的工程」给（开关 PROJECTFORGE_HOME_HINT）。
        const homeText = A.str(args, 'home');
        if (homeText && runtime.dbPath) homeStore.writeHome(runtime.dbPath, project.id, { content: homeText });
        await rememberProjectBinding(project, { root: target.root }, args, executionContext, { persistWorkTopic: true });
        const mainState = homeText ? await claimMain(project, args, executionContext) : null;
        const mainProject = runtime.homeHint && !homeText ? await topicMainProject(args, executionContext) : null;
        const todos = await store().listTodos(project.id);
        return textResult([
            `## ✅ 工程已创建：${project.name}`,
            `- projectId：\`${project.id}\`（后续所有施工命令只需传这个 ID）`,
            `- 创建者：${whoOf(maid)}`,
            `- 根目录：${target.root}${target.workspace ? `（工作区 \`${target.workspace.alias}\`）` : ''}`,
            '- 文件路径请相对根目录书写，例如 `src/index.js`',
            '- 工程目录由原生服务创建；目录已存在时保留原内容。',
            ...(homeText ? [`- 已写首页（GetProject 可看，UpdateHome 可改）。${mainLine(mainState, project)}`] : []),
            ...(runtime.homeHint && !homeText ? [homeStore.createHint({ mainProject })] : []),
            '### Todo', renderTodos(todos),
        ].join('\n'), { command: 'CreateProject', project, todos });
    }
    async function listProjects(args, command = 'ListProjects') {
        const { page, all, ws, limit } = await projectSummaryPage(args, command);
        const rows = page.items.map(summaryToToolRow);
        const lines = rows.map(p => `| \`${p.id}\` | ${p.name} | ${p.workspace_alias || '-'} | ${p.deleted_at ? '已删除' : p.status} | ${p.todo_progress} | ${p.report ? '有' : '-'} | ${fmtTime(p.updated_at)} |`);
        const text = rows.length
            ? `## 工程列表（${all ? '全部工作区' : `工作区 ${ws}`}，${rows.length} 个，按最近更新排序，最多 ${limit} 个）\n| ID | 名称 | 工作区 | 状态 | Todo | 报告 | 更新 |\n|---|---|---|---|---|---|---|\n${lines.join('\n')}\n- 默认显示最新 10 个；可用 limit 指定返回数量。`
            : '## 工程列表\n- 没有匹配的工程。可用 CreateProject 创建。';
        const workTopics = rows.filter(p => p.work_topics?.length)
            .map(p => `### 工程 \`${p.id}\`\n${renderWorkTopics(p.work_topics)}`);
        const output = workTopics.length ? `${text}\n\n## 施工话题（已登记）\n${workTopics.join('\n')}` : text;
        return textResult(output, { command, count: rows.length, limit, total: page.total, projects: rows });
    }
    async function searchProjects(args) {
        const ws = A.str(args, 'workspace', 'workspaceAlias');
        if (!ws || ws.toLowerCase() === 'all') throw new Error(`${P} SearchProjects 需要 workspace（指定工作区别名或 ID，不能为 all）。`);
        if (!runtime.resolver.find(ws, { includeDisabled: true })) throw new Error(`${P} 工作区“${ws}”不存在。可用 ListWorkspaces 查询。`);
        const query = A.str(args, 'query', 'keyword');
        if (!query) throw new Error(`${P} SearchProjects 需要 query（工程名称关键字或完整工程 ID）。`);
        return listProjects({ ...args, query }, 'SearchProjects');
    }
    async function getProject(args, executionContext) {
        const full = A.bool(args.full);
        const { project, rootInfo } = await projectOf(args);
        await rememberProjectBinding(project, rootInfo, args, executionContext, { persistWorkTopic: true });
        const todos = await store().listTodos(project.id);
        const stats = await store().projectStats(project.id);
        const limit = posInt(A.pick(args, 'timeline', 'limit'), 8);
        const contributors = await store().contributors(project.id);
        const timeline = await store().timeline(project.id, { limit });
        const workTopics = await store().listWorkTopics(project.id);
        if (workTopics.length) project.work_topics = workTopics;
        const currentTodos = renderTodos(todos);
        const parts = [
            `## 工程：${project.name}（\`${project.id}\`）`,
            projectHeader(project, rootInfo),
            `- 改动：${stats.nodeCount} 个节点 · ${stats.fileCount} 个文件 · +${stats.added}/-${stats.removed} · 最近 ${fmtTime(stats.lastAt)}`,
            `- 创建者：${whoOf(project.created_by)}${project.report_by ? ` · 报告提交者：@${project.report_by}` : ''}`,
            // 首页是这件工作的计划，放在最前面。
            ...(homeOf(project.id).trim() ? ['### 首页', homeOf(project.id).trim()] : []),
            '### 参与者', renderContributors(contributors),
            `### Todo（${todoProgress(todos).text}）`, currentTodos,
            `### 最近开发脉络（${limit} 条）`, renderTimeline(timeline),
        ];
        if (workTopics.length) parts.push('### 施工话题（已登记）', renderWorkTopics(workTopics));
        if (project.report) parts.push('### 验收报告（历史快照，当前状态以上方工程与 Todo 为准）', full ? project.report : reportSnapshot(project.report, currentTodos, todos.length));
        return textResult(parts.join('\n'), { command: 'GetProject', project, todos, stats, timeline });
    }
    // 工程首页（projectHomeStore.js）。
    function homeOf(projectId) {
        return runtime.dbPath ? homeStore.readHome(runtime.dbPath, projectId) : '';
    }
    /** 话题主工作（homes/_main 指针）。只有可信话题才有；共用的 default 话题不算。 */
    function trustedTopic(args, executionContext) {
        const identity = sessionBinding.resolveActorIdentity(args, executionContext);
        return identity.hasTrustedTopic && identity.topicId && identity.topicId !== 'default' ? identity : null;
    }
    async function liveMain(topicId) {
        const main = homeStore.readMain(runtime.dbPath, topicId);
        if (!main) return null;
        const project = await store().getProject(main.projectId).catch(() => null);
        return project && !project.deleted_at && homeOf(project.id).trim() ? project : null;
    }
    async function topicMainProject(args, executionContext) {
        if (!runtime.dbPath) return null;
        const identity = trustedTopic(args, executionContext);
        return identity ? liveMain(identity.topicId) : null;
    }
    /** 写了首页的工程：话题还没有主工作（或原主工作已删、首页已空）就成为主工作；main=true 时改指到它。 */
    async function claimMain(project, args, executionContext) {
        if (!runtime.dbPath) return null;
        const identity = trustedTopic(args, executionContext);
        if (!identity) return { state: 'no-topic' };
        const current = await liveMain(identity.topicId);
        if (current?.id === project.id) return { state: 'main' };
        if (!current || A.bool(A.pick(args, 'main'), false)) {
            homeStore.writeMain(runtime.dbPath, identity.topicId, project.id, maidOf(args, executionContext) || '');
            return { state: current ? 'switched' : 'main', previous: current };
        }
        return { state: 'other', current };
    }
    function mainLine(mainState, project) {
        switch (mainState?.state) {
            case 'main': return '这是本话题的主工作。';
            case 'switched': return `本话题的主工作已从 \`${mainState.previous.id}\` 改为这个工程。`;
            case 'other': return `本话题的主工作仍是 \`${mainState.current.id}\`（${mainState.current.name}）。要改主工作，UpdateHome 时带 main=true。`;
            default: return '';
        }
    }
    async function updateHome(args, executionContext) {
        if (!runtime.dbPath) throw new Error(`${P} 首页存储不可用。`);
        const { project } = await projectOf(args);
        const content = A.str(args, 'content', 'home', 'text');
        if (!content) throw new Error(`${P} UpdateHome 需要 content（整页，或配合 section 只写一节）。`);
        const section = A.str(args, 'section', 'title') || '';
        const doc = homeStore.writeHome(runtime.dbPath, project.id, { section, content, projectName: project.name });
        const mainState = await claimMain(project, args, executionContext);
        emitProjectChanged({ action: 'updateHome', projectId: project.id, section });
        return textResult([
            `## ✅ 首页已${section ? `更新「${section}」一节` : '整页更新'}：${project.name}（\`${project.id}\`）`,
            `- 共 ${doc.length} 字；其他节${section ? '原样保留' : '已被整页替换'}。${mainLine(mainState, project)}`,
        ].join('\n'), { command: 'UpdateHome', projectId: project.id, section, chars: doc.length, main: mainState?.state || null });
    }
    async function registerWorkTopic(args, executionContext) {
        const projectId = A.str(args, 'projectId', 'project', 'id');
        const identity = sessionBinding.resolveActorIdentity(args, executionContext);
        const rawTopicId = A.pick(args, 'topicId', 'topic_id');
        const topicId = (typeof rawTopicId === 'string' ? rawTopicId.trim() : '') || identity.topicId;
        const maid = maidOf(args, executionContext);
        if (!projectId || !topicId || !maid) throw new Error(`${P} RegisterWorkTopic 需要 projectId、topicId 和操作者署名 maid。`);
        const workTopic = await store().registerWorkTopic(projectId, maid, topicId);
        return textResult(`## 已登记施工话题\n${renderWorkTopics([workTopic])}`, {
            command: 'RegisterWorkTopic', projectId, workTopic,
        });
    }
    async function mountRepo(args) {
        const { project } = await projectOf(args);
        const alias = String(A.str(args, 'alias', 'name') || '').trim().replace(/^@/, '');
        if (!alias) throw new Error(`${P} MountRepo 需要 alias（如 tb、chat、server）。`);
        const target = runtime.resolver.resolveNewProjectRoot(A.str(args, 'workspace', 'workspaceAlias'), A.str(args, 'dir', 'directory', 'root'));
        const mount = await store().addMount(project.id, {
            alias,
            workspaceAlias: target.workspace?.alias || null,
            root: target.root,
        });
        return textResult(`## ✅ 已挂载联邦仓库\n- 别名：\`@${mount.alias}\`\n- 路径：${mount.root}${mount.workspace_alias ? `（工作区 \`${mount.workspace_alias}\`）` : ''}`, {
            command: 'MountRepo', projectId: project.id, mount,
        });
    }
    async function removeMount(args) {
        const { project } = await projectOf(args);
        const alias = String(A.str(args, 'alias', 'name') || '').trim().replace(/^@/, '');
        if (!alias) throw new Error(`${P} RemoveMount 需要 alias。`);
        const res = await store().removeMount(project.id, alias);
        return textResult(res.removed ? `## ✅ 已卸载联邦仓库 \`@${res.alias}\`` : `未找到联邦挂载 \`@${res.alias}\`。`, {
            command: 'RemoveMount', projectId: project.id, ...res,
        });
    }
    async function listMounts(args) {
        const { project, rootInfo, mounts } = await projectOf(args);
        const lines = [`## 联邦挂载列表 · ${project.name} (\`${project.id}\`)`, `- 主仓 \`@self\`：${rootInfo.root}`];
        if (!mounts.length) lines.push('- 暂无附加挂载（可用 MountRepo 添加跨仓协作根）');
        for (const m of mounts) lines.push(`- \`@${m.alias}\`：${m.root}${m.workspace_alias ? `（工作区 \`${m.workspace_alias}\`）` : ''}`);
        return textResult(lines.join('\n'), { command: 'ListMounts', projectId: project.id, mounts });
    }
    async function federatedImpactCmd(args) {
        const { project, rootInfo, mounts } = await projectOf(args);
        if (!runtime.indexer?.usable || typeof runtime.indexer.federatedImpact !== 'function') {
            throw new Error(`${P} FederatedImpact 需要 AST 索引器：${astStatusNote() || '不可用'}。`);
        }
        const fedMounts = [{ alias: 'self', root: rootInfo.root }, ...mounts.map(m => ({ alias: m.alias, root: m.root }))];
        const changedPaths = A.list(A.pick(args, 'paths', 'path', 'changedPaths', 'files'));
        const maxHits = posInt(A.pick(args, 'maxHits', 'limit'), 24);
        const res = await runtime.indexer.federatedImpact(fedMounts, {
            changedPaths, ignoreDirs: ignoreDirsOf(), maxHits,
        });
        const hits = res?.crossRepoImpacts || [];
        const fmtAlias = a => (a ? `@${String(a).replace(/^@/, '')}` : '');
        const fmtLoc = (alias, p, line) => `${fmtAlias(alias)}/${p}${line ? `:${line}` : ''}`;
        const lines = [
            `## 🌐 联邦跨仓协议波及（${res?.mountedRoots || fedMounts.length} 仓 · ${res?.totalEndpoints || 0} 端点）`,
            hits.length
                ? hits.map(h => {
                    const src = fmtLoc(h.sourceAlias, h.sourcePath, h.sourceLine);
                    const peers = Array.isArray(h.peers) && h.peers.length
                        ? h.peers.map(p => `\`${fmtLoc(p.alias, p.path, p.line)}\` (${p.side})`).join('、')
                        : `\`${fmtLoc(h.targetAlias, h.targetPath || '', h.targetLine)}\` (${h.targetSide || ''})`;
                    return `- \`${h.protocol}:${h.endpoint}\` · \`${src}\` (${h.sourceSide}) → ${peers}`;
                }).join('\n')
                : '- 未发现跨仓协议波及命中。',
        ];
        return textResult(lines.join('\n'), { command: 'FederatedImpact', projectId: project.id, ...(res || { crossRepoImpacts: [] }) });
    }
    async function updateTodos(args, executionContext) {
        const { project } = await projectOf(args);
        const maid = maidOf(args, executionContext);
        const identity = sessionBinding.resolveActorIdentity(args, executionContext);
        const changes = [];
        const titles = A.list(A.pick(args, 'add'));
        if (titles.length) { await store().addTodos(project.id, titles, maid); changes.push(`新增 ${titles.length} 项`); }
        const seqs = key => A.list(A.pick(args, key)).map(v => Number(String(v).replace(/^#/, '')));
        const missing = [];
        const doingUpdated = [];
        // The normal change list includes idempotent writes. Only signal a real transition.
        const wasDoing = new Set(seqs('doing').length
            ? (await store().listTodos(project.id)).filter(t => t.status === 'doing').map(t => Number(t.seq))
            : []);
        const clearingSeqs = [];
        for (const status of ['done', 'doing', 'pending', 'blocked']) {
            for (const seq of seqs(status)) {
                if (await store().updateTodo(project.id, seq, { status, updatedBy: maid })) {
                    changes.push(`#${seq}→${status}`);
                    if (status === 'doing') doingUpdated.push(seq);
                    else clearingSeqs.push(seq);
                } else {
                    missing.push(seq);
                }
            }
        }
        for (const seq of seqs('remove')) {
            if (await store().removeTodo(project.id, seq)) {
                changes.push(`删除 #${seq}`);
                clearingSeqs.push(seq);
            } else {
                missing.push(seq);
            }
        }
        if (clearingSeqs.length) sessionBindings.clearTodoClaims(identity, project.id, clearingSeqs);
        if (doingUpdated.length === 1) sessionBindings.recordTodoClaim(identity, project.id, doingUpdated[0]);
        else if (doingUpdated.length > 1) sessionBindings.clearTodoClaims(identity, project.id);
        const seq = A.pick(args, 'seq');
        if (seq !== undefined) {
            const patch = { updatedBy: maid };
            if (A.pick(args, 'title') !== undefined) patch.title = A.str(args, 'title');
            if (A.pick(args, 'note') !== undefined) patch.note = A.str(args, 'note');
            if (await store().updateTodo(project.id, Number(seq), patch)) changes.push(`#${seq} 已更新`);
            else missing.push(seq);
        }
        if (!changes.length && !missing.length) {
            throw new Error(`${P} UpdateTodos 没有任何操作。可用参数：add、done/doing/pending/blocked/remove、seq + title/note。`);
        }
        await store().touchProject(project.id);
        const todos = await store().listTodos(project.id);
        return textResult([
            `## Todo 已更新 · ${project.name}（\`${project.id}\`）`,
            `- 变更：${changes.join('，') || '无'}`,
            doingUpdated.length === 1 && !wasDoing.has(doingUpdated[0]) && !missing.length &&
                todos.some(t => Number(t.seq) === doingUpdated[0] && t.status === 'doing')
                ? `- 新进入 doing：#${doingUpdated[0]}` : '',
            missing.length ? `- ⚠️ 未找到的序号：${[...new Set(missing)].join('、')}` : '',
            `### Todo（${todoProgress(todos).text}）`, renderTodos(todos),
        ].filter(Boolean).join('\n'), { command: 'UpdateTodos', todos });
    }
    async function submitReport(args, executionContext) {
        const full = A.bool(args.full);
        const { project, rootInfo } = await projectOf(args);
        const conclusion = A.str(args, 'conclusion', 'summary', 'report');
        if (!conclusion) throw new Error(`${P} SubmitReport 需要 conclusion（验收结论）。`);
        const status = (A.str(args, 'status') || 'review').toLowerCase();
        if (!['review', 'accepted', 'active'].includes(status)) throw new Error(`${P} status 只能是 review、accepted 或 active。`);
        const todos = await store().listTodos(project.id);
        const files = await store().changedFiles(project.id);
        const stats = await store().projectStats(project.id);
        const contributors = await store().contributors(project.id);
        const history = await store().exportHistory(project.id);
        const issues = A.str(args, 'issues');
        const maid = maidOf(args, executionContext);
        const report = [
            `# 验收报告：${project.name}（${project.id}）`,
            `- 生成时间：${fmtTime(new Date().toISOString())} · 状态：${status} · 提交者：${whoOf(maid)}`,
            `- 根目录：${rootInfo.root}`,
            `- 改动统计：${stats.nodeCount} 个节点 · ${stats.fileCount} 个文件 · +${stats.added}/-${stats.removed}`,
            `## Todo 完成情况（${todoProgress(todos).text}）`, renderTodos(todos),
            `## 改动文件（${files.length}）`,
            files.length ? `| 文件 | 改动次数 | 增删 |\n|---|---|---|\n${files.map(f => `| \`${f.file_path}\` | ${f.edits} | +${f.added}/-${f.removed} |`).join('\n')}` : '- 无',
            '## 参与者', renderContributors(contributors),
            '## 开发脉络', renderTimeline(history),
            '## 结论', conclusion,
            '## 遗留问题', issues || '- 无',
        ].join('\n');
        await store().updateProject(project.id, { report, status, reportBy: maid });
        const ack = `✓ 验收报告已保存 · ${project.id} · ${status} · 提交者：${whoOf(maid)}\n` +
            `Todo ${todoProgress(todos).text} · ${stats.fileCount} 个文件 · +${stats.added}/-${stats.removed} · ${issues ? '已记录遗留问题' : '未填遗留问题'}\n` +
            `GetProject(projectId=${project.id}, full=true) 查看全文。`;
        return textResult(full ? report : ack, { command: 'SubmitReport', projectId: project.id, status });
    }
    function projectIdsOf(args) {
        const ids = A.list(A.pick(args, 'projectIds', 'projectId', 'ids'));
        if (!ids.length) throw new Error(`${P} 需要 projectIds（多个用逗号或换行分隔）。`);
        return [...new Set(ids)];
    }
    async function deleteProjects(args, executionContext) {
        const ids = projectIdsOf(args);
        const done = await store().softDeleteProjects(ids, maidOf(args, executionContext));
        sessionBindings.forgetProjects(done);
        const skipped = ids.filter(id => !done.includes(id));
        return textResult([
            '## 工程已删除（仅数据库记录）',
            `- 已删除：${done.map(id => `\`${id}\``).join('、') || '无'}`,
            skipped.length ? `- 未找到或已删除：${skipped.join('、')}` : '',
            '- 磁盘上的任何文件都未改动。可用 RestoreProjects 恢复；PurgeProjects 可永久清除记录与历史快照。',
        ].filter(Boolean).join('\n'), { command: 'DeleteProjects', deleted: done, skipped });
    }
    async function restoreProjects(args) {
        const ids = projectIdsOf(args);
        const done = await store().restoreProjects(ids);
        return textResult(`## 工程已恢复\n- ${done.map(id => `\`${id}\``).join('、') || '无（需先被 DeleteProjects 删除）'}`, { command: 'RestoreProjects', restored: done });
    }
    async function purgeProjects(args) {
        const ids = projectIdsOf(args);
        if (!A.bool(A.pick(args, 'confirm'), false)) {
            throw new Error(`${P} PurgeProjects 会永久清除工程记录、todo、报告与全部历史快照（无法回退），需要 confirm=true。磁盘文件不受影响。`);
        }
        const notDeleted = [];
        for (const id of ids) {
            const project = await store().getProject(id, { includeDeleted: true });
            if (project && !project.deleted_at) notDeleted.push(id);
        }
        if (notDeleted.length) throw new Error(`${P} 以下工程尚未删除：${notDeleted.join('、')}。请先 DeleteProjects，再 PurgeProjects。`);
        const { purged, freedBlobs } = await store().purgeProjects(ids);
        sessionBindings.forgetProjects(purged);
        // 首页文件跟着清除。
        const homesRemoved = runtime.dbPath ? purged.filter(id => homeStore.removeHome(runtime.dbPath, id)).length : 0;
        return textResult(`## 工程已永久清除（数据库${homesRemoved ? `和 ${homesRemoved} 份首页` : ''}）\n- 已清除：${purged.map(id => `\`${id}\``).join('、') || '无'}\n- 回收快照：${freedBlobs} 个\n- 磁盘文件未改动。`, { command: 'PurgeProjects', purged, freedBlobs });
    }

    async function searchHistory(args) {
        const projectId = A.str(args, 'projectId', 'project');
        if (projectId && !await store().getProject(projectId)) throw new Error(`${P} 工程 ${projectId} 不存在。`);
        const glob = A.str(args, 'file', 'path', 'glob');
        const todoRaw = A.pick(args, 'todo');
        let todoId = null;
        if (todoRaw !== undefined) {
            if (!projectId) throw new Error(`${P} 按 todo 过滤时需要 projectId。`);
            todoId = (await store().getTodoBySeq(projectId, Number(String(todoRaw).replace(/^#/, ''))))?.id ?? -1;
        }
        const contentKw = A.str(args, 'content');
        const limit = posInt(A.pick(args, 'limit'), 30);
        let rows = await store().searchNodes({
            projectId: projectId || null,
            filePattern: glob ? glob.replace(/\\/g, '/').replace(/\*\*\/?/g, '%').replace(/\*/g, '%').replace(/\?/g, '_') : null,
            since: A.str(args, 'since') || null,
            until: A.str(args, 'until') || null,
            todoId,
            op: A.str(args, 'op') || null,
            batchId: A.pick(args, 'batch') !== undefined ? idNum(A.pick(args, 'batch'), 'b', 'batch') : null,
            maid: A.str(args, 'byMaid', 'author') || null,
            keyword: A.str(args, 'keyword', 'query') || null,
            limit: contentKw ? 500 : limit,
        });
        if (contentKw) {
            const filtered = [];
            for (const row of rows) {
                const text = await blobText(row.after_hash);
                if (text !== null && text.includes(contentKw)) filtered.push(row);
                if (filtered.length >= limit) break;
            }
            rows = filtered;
        }
        const lines = rows.map(r => `- \`n${r.id}\` · \`b${r.batch_id}\`${projectId ? '' : ` · \`${r.project_id}\``} · ${whoOf(r.maid, r.batch_kind)} · ${r.op} · \`${r.file_path}\` · +${r.added}/-${r.removed} · ${fmtTime(r.created_at)}\n  - ${r.effective_reason || r.summary || '（未记录原因）'}`);
        return textResult(`## 改动历史（${rows.length} 条）\n${lines.join('\n') || '- 没有匹配的记录。'}\n- 查看具体改动：GetNodeDiff node=nX 或 batch=bX`, { command: 'SearchHistory', count: rows.length, nodes: rows });
    }
    const DIFF_TRUNCATION_NOTE = (total, shown) => `... [diff 已截断，共 ${total} 行，仅显示前 ${shown} 行]`;

    /**
     * 直接由 Rust 只读池按有界预算计算前后快照 unified diff，不再把完整快照拉回 JS 重算。
     */
    async function nativeNodeDiff(beforeHash, afterHash, options = {}) {
        const maxLines = Number.isFinite(options.maxLines) && options.maxLines > 0 ? Math.floor(options.maxLines) : 400;
        const diff = await store().diffBlobs({
            beforeHash,
            afterHash,
            oldLabel: options.oldLabel || 'a',
            newLabel: options.newLabel || 'b',
            context: options.context ?? 3,
            maxLines,
            maxBytes: options.maxBytes,
        });
        if (diff.binary) return null;
        const text = diff.truncated && diff.omittedLines > 0 && diff.text
            ? `${diff.text}\n${DIFF_TRUNCATION_NOTE(diff.totalLines, diff.shownLines)}`
            : diff.text;
        return { ...diff, text };
    }

    async function getNodeDiff(args) {
        const { project } = await projectOf(args);
        let nodes;
        let title;
        const nodeRef = A.pick(args, 'node', 'nodeId');
        const batchRef = A.pick(args, 'batch', 'batchId');
        if (nodeRef !== undefined) {
            const node = await store().getNode(project.id, idNum(nodeRef, 'n', 'node'));
            if (!node) throw new Error(`${P} 节点 ${nodeRef} 不存在。`);
            nodes = [node]; title = `节点 n${node.id}`;
        } else if (batchRef !== undefined) {
            const batch = await store().getBatch(project.id, idNum(batchRef, 'b', 'batch'));
            if (!batch) throw new Error(`${P} 批次 ${batchRef} 不存在。`);
            nodes = await store().getBatchNodes(project.id, batch.id);
            title = `批次 b${batch.id} · ${batch.reason || batch.kind}`;
        } else {
            throw new Error(`${P} GetNodeDiff 需要 node（nX）或 batch（bX）。`);
        }
        const maxLines = posInt(A.pick(args, 'maxLines'), 400);
        const blocks = [];
        const diffs = [];
        for (const node of nodes) {
            const head = `### \`n${node.id}\` · ${node.op} · \`${node.file_path}\` · ${fmtTime(node.created_at)}${node.reason ? `\n- ${node.reason}` : ''}`;
            const diff = await nativeNodeDiff(node.before_hash, node.after_hash, {
                oldLabel: `a/${node.file_path}`,
                newLabel: `b/${node.file_path}`,
                maxLines,
            });
            if (diff === null) { blocks.push(`${head}\n- 二进制内容，省略 diff。`); continue; }
            diffs.push({
                nodeId: node.id, filePath: node.file_path,
                truncated: diff.truncated, totalLines: diff.totalLines,
                shownLines: diff.shownLines, omittedLines: diff.omittedLines,
                hunksTotal: diff.hunksTotal, hunksShown: diff.hunksShown,
                truncationReason: diff.truncationReason,
            });
            blocks.push(`${head}\n${diff.text ? T.markdownFence(diff.text, 'diff') : '- 内容无差异'}`);
            if (diff.truncated) blocks.push(`- ⚠️ diff 已截断：共 ${diff.totalLines} 行，显示 ${diff.shownLines} 行，省略 ${diff.omittedLines} 行（reason=${diff.truncationReason || 'max_lines'}，maxLines=${maxLines}）。`);
        }
        const truncated = diffs.some(item => item.truncated);
        const totalLines = diffs.reduce((sum, item) => sum + item.totalLines, 0);
        const shownLines = diffs.reduce((sum, item) => sum + item.shownLines, 0);
        const omittedLines = diffs.reduce((sum, item) => sum + item.omittedLines, 0);
        const nearest = diffs.find(item => item.truncated) || null;
        return textResult(`## ${title}\n${blocks.join('\n\n')}`, {
            command: 'GetNodeDiff', count: nodes.length,
            truncated, totalLines, shownLines, omittedLines,
            truncationReason: nearest ? nearest.truncationReason : null,
            diffs,
        });
    }

    function assertWritableRequest(ctx, request) {
        const params = request.params;
        const values = [];
        if (params.filePath) {
            if (Array.isArray(params.filePath)) values.push(...params.filePath);
            else values.push(params.filePath);
        }
        if (Array.isArray(params.paths)) values.push(...params.paths);
        if (params.from) values.push(params.from);
        if (params.to) values.push(params.to);
        for (const value of values) fileOf(ctx, value, { write: true });
    }
    function resolveDraftOwnerKey(args, executionContext) {
        const vcpCtx = executionContext && typeof executionContext.vcpContext === 'object'
            ? executionContext.vcpContext
            : null;
        if (vcpCtx) {
            const trustedParts = [
                vcpCtx.ownerId || '',
                vcpCtx.agentId || '',
                vcpCtx.sessionId || vcpCtx.topicId || vcpCtx.currentTopicId || '',
            ];
            if (trustedParts.some(Boolean)) {
                return `vcp:${trustedParts.join('|')}`;
            }
        }
        if (executionContext?.sessionId) {
            return `sess:${String(executionContext.sessionId).trim()}`;
        }
        const maid = maidOf(args);
        return maid ? `maid:${maid}` : null;
    }

    function isNonRetryableDraftError(err) {
        const msg = String(err?.message || err || '');
        if (!msg) return false;
        return /不在已启用工作区|只读|权限|越界|writable|已有变更|正在提交中|已消费|不存在、已过期|属于工程|绑定于其他调用身份|expectedHash|hashMismatch|file changed|already exists in operation|operation already exists/i.test(msg)
            && !/already exists; pass overwrite=true/i.test(msg);
    }

    function safeReadProjectDiskText(projectRoot, relPath) {
        if (!projectRoot || !relPath) return null;
        try {
            const abs = path.resolve(projectRoot, String(relPath));
            if (!isPathInside(abs, projectRoot)) return null;
            return fs.readFileSync(abs, 'utf8');
        } catch {
            return null;
        }
    }

    function buildDraftExtraFeedback({ command, rawArgs, draftView, projectRoot, result }) {
        const slots = draftPatch.extractDraftSlots(command, rawArgs);
        const isSyntaxRejected = Boolean(result && (result.state === 'syntaxRejected' || result.status === 'rejected'));
        if (isSyntaxRejected) {
            const fb = draftPatch.buildSyntaxDraftFeedback({
                command,
                rawArgs,
                capsuleId: draftView.capsuleId,
                revision: draftView.revision || 1,
                projectId: draftView.projectId,
                result,
                readDiskText: rel => safeReadProjectDiskText(projectRoot, rel),
            });
            if (fb) {
                return {
                    slots,
                    feedbackText: fb.text,
                    suppressDefaultCommand: true,
                    sourceMap: { mapped: fb.mapped, slot: fb.slot, draftLine: fb.draftLine, candidateLine: fb.candidateLine },
                };
            }
        }
        const rawJsonFb = draftPatch.buildRawJsonDraftFeedback({
            command,
            rawArgs,
            capsuleId: draftView.capsuleId,
            revision: draftView.revision || 1,
            projectId: draftView.projectId,
        });
        if (rawJsonFb) {
            return {
                slots,
                feedbackText: rawJsonFb.text,
                suppressDefaultCommand: true,
                rawJsonSlot: rawJsonFb.slot,
            };
        }
        return { slots };
    }

    function maybeCaptureDraft({ command, rawArgs, projectId = null, projectRoot = null, ownerKey = null, error = null, result = null, existingDraftId = null, forceCapture = false, mcp = false }) {
        if (error && isNonRetryableDraftError(error)) return null;
        if (result?.ticketId) return null;
        const lower = A.lowerKeys(rawArgs || {});
        if (!existingDraftId && !draftCalibration.shouldCaptureDraft(command, rawArgs, { forceCapture })) return null;
        const analysis = draftCalibration.analyzeDraftDiagnostics({ command, rawArgs, error, result });
        const summary = draftCalibration.summarizePayload(command, rawArgs, 0);
        if (existingDraftId) {
            const updated = capsuleStore.updateDraft(existingDraftId, {
                rawArgs,
                projectId,
                projectRoot,
                payloadSummary: summary,
                diagnostics: analysis.diagnostics,
            });
            if (!updated) return null;
            const draftView = {
                capsuleId: updated.id,
                kind: 'draft',
                revision: updated.revision || 1,
                expiresAt: updated.expiresAt,
                bytes: updated.bytes,
                command: updated.command,
                projectId: updated.projectId,
                payloadSummary: { ...summary, bytes: updated.bytes },
                diagnostics: updated.diagnostics,
            };
            const extra = buildDraftExtraFeedback({ command: updated.command, rawArgs: updated.rawArgs, draftView, projectRoot: updated.projectRoot || projectRoot, result });
            if (mcp) extra.mcp = true;
            return {
                draft: draftView,
                analysis,
                extra,
                hint: draftCalibration.formatDraftHint(draftView, analysis, lower, extra),
            };
        }
        const issued = capsuleStore.issueDraft({
            command,
            rawArgs,
            projectId,
            projectRoot,
            ownerKey,
            payloadSummary: summary,
            diagnostics: analysis.diagnostics,
        });
        if (!issued) return null;
        issued.payloadSummary = { ...summary, bytes: issued.bytes };
        const extra = buildDraftExtraFeedback({ command: issued.command, rawArgs, draftView: issued, projectRoot, result });
        if (mcp) extra.mcp = true;
        return {
            draft: issued,
            analysis,
            extra,
            hint: draftCalibration.formatDraftHint(issued, analysis, lower, extra),
        };
    }

    function applyDraftCalibrationAndEdits(capsule, incomingArgs) {
        const rawDraftEdits = A.pick(incomingArgs, 'draftEdits', 'draft_edits');
        let effectiveCapsule = capsule;
        if (rawDraftEdits !== undefined && rawDraftEdits !== null && String(rawDraftEdits).trim() !== '') {
            const patched = draftPatch.applyDraftEdits(
                capsule.command,
                capsule.rawArgs,
                rawDraftEdits,
                A.pick(incomingArgs, 'slot'),
            );
            effectiveCapsule = { ...capsule, rawArgs: patched.rawArgs };
        }
        return A.lowerKeys(draftCalibration.applyDraftCalibration(effectiveCapsule, incomingArgs));
    }

    function parseExpectedDraftRevision(args) {
        const raw = A.pick(args, 'draftRevision', 'draft_revision');
        if (raw === undefined || raw === null || String(raw).trim() === '') return null;
        const num = Number(raw);
        if (!Number.isInteger(num) || num < 1) {
            throw new Error(`${P} draftRevision 必须是正整数。`);
        }
        return num;
    }

    function appendDraftHintToError(err, captured) {
        if (!captured?.hint) return err;
        const baseMsg = String(err?.message || err || '写入失败');
        const nextErr = new Error(`${baseMsg}\n\n${captured.hint}`);
        nextErr.capsuleId = captured.draft.capsuleId;
        nextErr.draftRevision = captured.draft.revision || 1;
        return nextErr;
    }

    function appendDraftHintToResult(rendered, captured) {
        if (!captured?.hint || !rendered) return rendered;
        return {
            ...rendered,
            text: `${rendered.text}\n\n${captured.hint}`,
            details: {
                ...(rendered.details || {}),
                draftCapsuleId: captured.draft.capsuleId,
                draftRevision: captured.draft.revision || 1,
                draftDiagnostics: captured.analysis?.diagnostics || [],
                ...(captured.extra?.sourceMap ? { draftSourceMap: captured.extra.sourceMap } : {}),
            },
        };
    }

    async function executeCreateFileCore(args, executionContext, existingDraftId = null) {
        const rawArgs = args;
        const ownerKey = resolveDraftOwnerKey(args, executionContext);
        let ctx = null;
        let committedOrCalled = false;
        try {
            const reason = A.requireReason(args, 'CreateFile');
            ctx = await projectOf(args, { write: true });
            const maid = maidOf(args, executionContext);
            const todo = await todoOf(ctx.project, args, executionContext);
            const operationId = A.str(args, 'operationId') || newOperationId();
            const request = nativeFiles.buildFileRequest('CreateFile', {
                operationId, projectId: ctx.project.id, reason, maid, todo: todo.value,
            }, args);
            assertWritableRequest(ctx, request);
            const candidatePaths = request.params.filePath ? [request.params.filePath] : [];
            const beforeSnap = captureBeforeWrite(ctx.rootInfo.root, candidatePaths);
            committedOrCalled = true;
            const result = await clientRequest(request.method, request.params);
            const rendered = nativeFiles.renderFileResult('CreateFile', result, {
                projectId: ctx.project.id, operationId, reason, maid, params: request.params,
            });
            const isCommitted = result && (result.status === 'ok' || result.status === 'unchanged');
            if (!isCommitted && (result?.status === 'rejected' || result?.state === 'syntaxRejected' || result?.state === 'planningRejected')) {
                const captured = maybeCaptureDraft({
                    command: 'CreateFile',
                    rawArgs,
                    projectId: ctx.project.id,
                    projectRoot: ctx.rootInfo.root,
                    ownerKey,
                    result,
                    existingDraftId,
                    mcp: Boolean(executionContext?.mcp),
                });
                const withDraft = appendDraftHintToResult(rendered, captured);
                return { result, committed: false, text: withDraft.text, details: withDraft.details };
            }
            const changedPaths = [
                ...candidatePaths,
                ...(Array.isArray(rendered.details?.files) ? rendered.details.files.map(f => f?.filePath || f?.path).filter(Boolean) : []),
                ...(rendered.details?.filePath ? [rendered.details.filePath] : []),
            ];
            const final = await appendWriteImpact(rendered.text, rendered.details, {
                projectRoot: ctx.rootInfo.root,
                beforeSnap,
                changedPaths,
                sessionKey: executionContext?.sessionId || maid || null,
            });
            return { result, committed: Boolean(isCommitted), text: final.text, details: final.details };
        } catch (err) {
            const isOverwriteReject = /already exists; pass overwrite=true/i.test(String(err?.message || err));
            if (!committedOrCalled || isOverwriteReject) {
                const captured = maybeCaptureDraft({
                    command: 'CreateFile',
                    rawArgs,
                    projectId: ctx?.project?.id || null,
                    projectRoot: ctx?.rootInfo?.root || null,
                    ownerKey,
                    error: err,
                    existingDraftId,
                    mcp: Boolean(executionContext?.mcp),
                });
                throw appendDraftHintToError(err, captured);
            }
            if (existingDraftId && W.current()?.evidence.operationId) {
                capsuleStore.freezeDraft(existingDraftId, `CreateFile 原生请求已发出但返回异常：${err?.message || err}`);
            }
            throw err;
        }
    }

    async function runFileCommand(command, args, executionContext) {
        if (String(command).toLowerCase() === 'createfile') {
            const capsuleId = A.str(args, 'capsuleId', 'capsule');
            if (capsuleId) {
                const ownerKey = resolveDraftOwnerKey(args, executionContext);
                const requestedProjectId = A.str(args, 'projectId', 'project', 'id') || null;
                const expectedRevision = parseExpectedDraftRevision(args);
                const calibrated = await capsuleStore.consume(capsuleId, {
                    projectId: requestedProjectId,
                    ownerKey,
                    expectedRevision,
                    execute: async (capsule, hooks) => {
                        if (capsule.kind !== 'draft') {
                            throw new Error(`${P} 施工胶囊 ${capsuleId} 为已预检修改计划，仅支持通过 EditCode 提交。`);
                        }
                        if (String(capsule.command).toLowerCase() !== 'createfile') {
                            throw new Error(`${P} 草稿胶囊 ${capsuleId} 来自 ${capsule.command}，请使用 ${capsule.command} 进行校准提交。`);
                        }
                        const mergedArgs = applyDraftCalibrationAndEdits(capsule, args);
                        const outcome = await executeCreateFileCore(mergedArgs, executionContext, capsuleId);
                        if (outcome.committed) hooks.markConsumed();
                        return outcome;
                    },
                });
                return textResult(calibrated.text, { ...calibrated.details, capsuleId });
            }
            const outcome = await executeCreateFileCore(args, executionContext, null);
            return textResult(outcome.text, outcome.details);
        }
        const isRollback = String(command).toLowerCase() === 'rollback';
        const reason = isRollback
            ? (A.str(args, 'reason') || '回退到历史快照')
            : A.requireReason(args, command);
        const ctx = await projectOf(args, { write: true });
        const maid = maidOf(args, executionContext);
        let todo = { value: undefined, todo: null };
        if (!isRollback) todo = await todoOf(ctx.project, args, executionContext);
        const operationId = A.str(args, 'operationId') || newOperationId();
        const request = nativeFiles.buildFileRequest(command, {
            operationId, projectId: ctx.project.id, reason, maid, todo: todo.value,
        }, args);
        assertWritableRequest(ctx, request);
        const candidatePaths = [
            ...(Array.isArray(request.params.filePath) ? request.params.filePath : request.params.filePath ? [request.params.filePath] : []),
            ...(Array.isArray(request.params.paths) ? request.params.paths : []),
            ...(request.params.from ? [request.params.from] : []),
            ...(request.params.to ? [request.params.to] : []),
        ];
        const beforeSnap = captureBeforeWrite(ctx.rootInfo.root, candidatePaths);
        const result = await clientRequest(request.method, request.params);
        const rendered = nativeFiles.renderFileResult(command, result, {
            projectId: ctx.project.id, operationId, reason, maid, params: request.params,
        });
        const changedPaths = [
            ...candidatePaths,
            ...(Array.isArray(rendered.details?.files) ? rendered.details.files.map(f => f?.filePath || f?.path).filter(Boolean) : []),
            ...(rendered.details?.filePath ? [rendered.details.filePath] : []),
        ];
        const final = await appendWriteImpact(rendered.text, rendered.details, {
            projectRoot: ctx.rootInfo.root,
            beforeSnap,
            changedPaths,
            sessionKey: executionContext?.sessionId || maid || null,
        });
        return textResult(final.text, final.details);
    }
    async function committedDiff(result, projectId) {
        if (result.status !== 'ok' || !projectId) return null;
        if (result.nodeId) {
            const node = await store().getNode(projectId, result.nodeId);
            if (!node) return null;
            return nativeNodeDiff(node.before_hash, node.after_hash, {
                oldLabel: `a/${node.file_path}`,
                newLabel: `b/${node.file_path}`,
                maxLines: 400,
            });
        }
        if (Array.isArray(result.files) && result.files.length) {
            const texts = [];
            let truncated = false;
            let totalLines = 0;
            let shownLines = 0;
            let omittedLines = 0;
            let hunksTotal = 0;
            let hunksShown = 0;
            let truncationReason = null;
            const perFileMax = Math.max(40, Math.floor(400 / result.files.length));
            for (const f of result.files) {
                if (!f?.nodeId) continue;
                const node = await store().getNode(projectId, f.nodeId);
                if (!node) continue;
                const d = await nativeNodeDiff(node.before_hash, node.after_hash, {
                    oldLabel: `a/${node.file_path}`,
                    newLabel: `b/${node.file_path}`,
                    maxLines: perFileMax,
                });
                if (!d) continue;
                if (d.text) texts.push(d.text);
                truncated = truncated || Boolean(d.truncated);
                totalLines += d.totalLines || 0;
                shownLines += d.shownLines || 0;
                omittedLines += d.omittedLines || 0;
                hunksTotal += d.hunksTotal || 0;
                hunksShown += d.hunksShown || 0;
                if (!truncationReason && d.truncationReason) truncationReason = d.truncationReason;
            }
            if (!texts.length) return null;
            return { text: texts.join('\n'), truncated, totalLines, shownLines, omittedLines, hunksTotal, hunksShown, truncationReason };
        }
        return null;
    }
    function mergeDiffDetails(details, diff) {
        if (!diff) return details;
        return {
            ...details,
            diff: {
                truncated: diff.truncated, totalLines: diff.totalLines,
                shownLines: diff.shownLines, omittedLines: diff.omittedLines,
                hunksTotal: diff.hunksTotal, hunksShown: diff.hunksShown,
                truncationReason: diff.truncationReason,
            },
        };
    }
    const planDeps = {
        nativeEdit,
        clientRequest,
        fileOf,
        newOperationId,
        captureBeforeWrite,
        committedDiff,
        mergeDiffDetails,
        appendWriteImpact,
    };

    async function executeEditCodeCore(args, executionContext, existingDraftId = null) {
        const ownerKey = resolveDraftOwnerKey(args, executionContext);
        let ctx = null;
        let nativeDispatched = false;
        const trackedPlanDeps = {
            ...planDeps,
            clientRequest(method, params) {
                nativeDispatched = true;
                return clientRequest(method, params);
            },
        };
        try {
            const reason = A.requireReason(args, 'EditCode');
            ctx = await projectOf(args, { write: true });
            const maid = maidOf(args, executionContext);
            const todo = await todoOf(ctx.project, args, executionContext);
            const operationId = A.str(args, 'operationId') || newOperationId();
            if (A.pick(args, 'files') !== undefined) {
                const request = nativeEdit.buildBatchEditRequest({
                    projectId: ctx.project.id, reason, maid, todo: todo.value, operationId,
                    checkWritable: rel => fileOf(ctx, rel, { write: true }).rel,
                }, args);
                const committed = await editPlan.commitBatchFiles(trackedPlanDeps, {
                    ctx,
                    files: request.params.files,
                    reason,
                    maid,
                    todo: todo.value,
                    operationId,
                    executionContext,
                    command: 'EditCode',
                    includeDiff: true,
                    renderMode: 'full',
                });
                if (!committed.committed && committed.result && !committed.result.ticketId
                    && ['planningRejected', 'syntaxRejected'].includes(committed.result.state)) {
                    const captured = maybeCaptureDraft({
                        command: 'EditCode',
                        rawArgs: args,
                        projectId: ctx.project.id,
                        projectRoot: ctx.rootInfo.root,
                        ownerKey,
                        result: committed.result,
                        existingDraftId,
                        mcp: Boolean(executionContext?.mcp),
                    });
                    const withDraft = appendDraftHintToResult(committed, captured);
                    return { ...committed, text: withDraft.text, details: withDraft.details };
                }
                return committed;
            }
            const rawPath = A.str(args, 'path', 'file', 'filePath');
            const parsed = SR.splitPathSymbol(rawPath);
            if (!parsed.path) throw new Error(`${P} EditCode 需要 path。`);
            const modeStr = A.str(args, 'mode').toLowerCase();
            const isBestEffort = modeStr === 'besteffort';
            const committed = await editPlan.commitSingleFile(trackedPlanDeps, {
                ctx,
                rawPath,
                parsedPath: parsed.path,
                args,
                reason,
                maid,
                todo: todo.value,
                operationId,
                executionContext,
            });
            if (!committed.committed && !isBestEffort && committed.result && !committed.result.ticketId
                && ['planningRejected', 'syntaxRejected'].includes(committed.result.state)) {
                const captured = maybeCaptureDraft({
                    command: 'EditCode',
                    rawArgs: args,
                    projectId: ctx.project.id,
                    projectRoot: ctx.rootInfo.root,
                    ownerKey,
                    result: committed.result,
                    existingDraftId,
                    mcp: Boolean(executionContext?.mcp),
                });
                const withDraft = appendDraftHintToResult(committed, captured);
                return { ...committed, text: withDraft.text, details: withDraft.details };
            }
            return committed;
        } catch (err) {
            if (!nativeDispatched) {
                const captured = maybeCaptureDraft({
                    command: 'EditCode',
                    rawArgs: args,
                    projectId: ctx?.project?.id || null,
                    projectRoot: ctx?.rootInfo?.root || null,
                    ownerKey,
                    error: err,
                    existingDraftId,
                    mcp: Boolean(executionContext?.mcp),
                });
                throw appendDraftHintToError(err, captured);
            }
            if (existingDraftId && W.current()?.evidence.operationId) {
                capsuleStore.freezeDraft(existingDraftId, `EditCode 原生请求已发出但返回异常：${err?.message || err}`);
            }
            throw err;
        }
    }

    async function editCode(args, executionContext) {
        const capsuleId = A.str(args, 'capsuleId', 'capsule');
        if (capsuleId) {
            const existing = capsuleStore.get(capsuleId);
            if (!existing || existing.kind === 'draft') {
                const ownerKey = resolveDraftOwnerKey(args, executionContext);
                const requestedProjectId = A.str(args, 'projectId', 'project', 'id') || null;
                const expectedRevision = parseExpectedDraftRevision(args);
                const calibrated = await capsuleStore.consume(capsuleId, {
                    projectId: requestedProjectId,
                    ownerKey,
                    expectedRevision,
                    execute: async (capsule, hooks) => {
                        if (String(capsule.command).toLowerCase() !== 'editcode') {
                            throw new Error(`${P} 草稿胶囊 ${capsuleId} 来自 ${capsule.command}，请使用 ${capsule.command} 进行校准提交。`);
                        }
                        const mergedArgs = applyDraftCalibrationAndEdits(capsule, args);
                        const outcome = await executeEditCodeCore(mergedArgs, executionContext, capsuleId);
                        hooks.onResult(outcome.result);
                        return outcome;
                    },
                });
                return textResult(calibrated.text, { ...calibrated.details, capsuleId });
            }
            const reason = A.requireReason(args, 'EditCode');
            const ctx = await projectOf(args, { write: true });
            const maid = maidOf(args, executionContext);
            const todo = await todoOf(ctx.project, args, executionContext);
            const operationId = A.str(args, 'operationId') || newOperationId();
            const lowerArgs = A.lowerKeys(args);
            const conflictFields = Object.keys(lowerArgs).filter(field =>
                ['files', 'path', 'file', 'filepath', 'edits', 'steps', 'expectedhash', 'sourcehash'].includes(field)
                || A.isFlatStepField(field)
                || A.isNumberedStepField(field)
            );
            if (conflictFields.length) {
                throw new Error(`${P} EditCode capsuleId 不能与文件/编辑步骤参数（${conflictFields.join(', ')}）混用，本次未执行写入；只需传 projectId、capsuleId、reason（可选 todo、maid）。`);
            }
            const committed = await capsuleStore.consume(capsuleId, {
                projectId: ctx.project.id,
                execute: (capsule, hooks) => editPlan.commitBatchFiles(planDeps, {
                    ctx,
                    files: capsule.files,
                    reason,
                    maid,
                    todo: todo.value,
                    operationId,
                    executionContext,
                    command: 'EditCode',
                    includeDiff: true,
                    renderMode: 'full',
                    onResult: hooks.onResult,
                    onError: hooks.onError,
                }),
            });
            return textResult(committed.text, { ...committed.details, capsuleId });
        }
        const committed = await executeEditCodeCore(args, executionContext, null);
        return textResult(committed.text, committed.details);
    }
    async function resolveEdit(args, executionContext) {
        const maid = maidOf(args, executionContext);
        const operationId = A.str(args, 'operationId') || newOperationId();
        const request = nativeEdit.buildResolveRequest(args, operationId);
        if (maid) request.params.maid = maid;
        const result = await clientRequest(request.method, request.params);
        const resolvedProjectId = result.projectId || A.str(args, 'projectId');
        let projectRoot = null;
        if (resolvedProjectId) {
            try {
                const ctx = await projectOf({ projectid: resolvedProjectId });
                projectRoot = ctx.rootInfo.root;
                W.current().ctx = ctx;
                awareness.record({...request.params,projectId:resolvedProjectId},result);
            } catch { /* keep the earlier receipt */ }
        }
        const diff = await committedDiff(result, resolvedProjectId);
        const rendered = nativeEdit.renderEditResult(result, {
            command: 'ResolveEdit', projectId: resolvedProjectId,
            filePath: result.filePath || '', reason: result.reason ?? A.str(args, 'reason'), maid: maid || request.params.maid, operationId,
            diff,
        });
        const final = await appendWriteImpact(rendered.result, mergeDiffDetails(rendered.details, diff), {
            projectRoot,
            beforeSnap: null,
            changedPaths: result.filePath ? [result.filePath] : [],
            sessionKey: executionContext?.sessionId || maid || null,
        });
        return textResult(final.text, final.details);
    }

    function formatQueryDiagnosticsNote(diag, value) {
        const { formatBytesHuman } = require('./queryPrimitives');
        const notes = [];
        const searches = Array.isArray(diag?.searches) ? diag.searches : [];
        let recommendCodeSearcher = false;
        if (searches.length > 0) {
            const totalCandidates = searches.reduce((sum, s) => sum + (s.candidateFiles || 0), 0);
            const totalScanned = searches.reduce((sum, s) => sum + (s.scannedFiles || 0), 0);
            const totalCacheHits = searches.reduce((sum, s) => sum + (s.cacheHits || 0), 0);
            const totalSkippedLarge = searches.reduce((sum, s) => sum + (s.skippedLargeFiles || 0), 0);
            const hitLimitedCount = searches.filter(s => s.hitLimitReached && !s.exactFit).length;
            const searchUsed = Number(diag.searchBytesUsed) || 0;
            const searchMax = Number(diag.maxSearchBytes) || Number(diag.maxTotalBytes) || 1;
            const singleMax = Number(diag.maxSearchFileBytes) || Number(diag.maxFileBytes) || 1;
            const nearBudget = searchUsed >= searchMax * 0.5;
            const hasSearchBoundary = totalSkippedLarge > 0 || hitLimitedCount > 0 || diag.workspaceScanTruncated || nearBudget;
            if (hasSearchBoundary) {
                const samples = [];
                for (const s of searches) {
                    for (const sample of (s.skippedLargeSamples || [])) {
                        if (samples.length < 3 && !samples.some((x) => x.path === sample.path)) samples.push(sample);
                    }
                }
                const parts = [];
                if (typeof diag.workspaceTotalFiles === 'number') {
                    parts.push(`工程共索引 ${diag.workspaceTotalFiles} 个文件${diag.workspaceScanTruncated ? `（已达 ${diag.maxFiles} 文件扫描上限）` : ''}`);
                }
                const uniqueFiles = Number(diag.uniqueSearchFiles) || 0;
                const cacheNote = totalCacheHits > 0 ? `，缓存复用 ${totalCacheHits} 次` : '';
                const nativeCount = searches.filter(s => s.native).length;
                parts.push(`本次 q.search 共 ${searches.length} 次（候选 ${totalCandidates}、实扫 ${totalScanned}）`);
                if (nativeCount) parts.push(`原生 ${nativeCount} 次的唯一文件数与读取字节未计量`);
                if (nativeCount < searches.length) {
                    parts.push(`${nativeCount ? '仅 JS 扫描：' : ''}唯一文件 ${uniqueFiles}${cacheNote}，唯一扫描 ${formatBytesHuman(searchUsed)} / ${formatBytesHuman(searchMax)} 上限`);
                }
                if (hitLimitedCount > 0) {
                    parts.push(`有 ${hitLimitedCount} 次达到单次命中上限，可能存在未返回命中`);
                }
                if (totalSkippedLarge > 0) {
                    const sampleText = samples.length
                        ? `（如 ${samples.map((s) => `${s.path} [${formatBytesHuman(s.size)}]`).join('、')}${totalSkippedLarge > samples.length ? ' 等' : ''}）`
                        : '';
                    parts.push(`静默跳过 >${formatBytesHuman(singleMax)} 大文件 ${totalSkippedLarge} 次${sampleText}`);
                    recommendCodeSearcher = true;
                }
                if (nearBudget || diag.workspaceScanTruncated) {
                    recommendCodeSearcher = true;
                }
                notes.push(parts.join('，') + '。');
            }
        } else if (diag?.workspaceScanTruncated) {
            notes.push(`工程文件数超过 ${diag.maxFiles} 个扫描上限，列表已截断。`);
        }
        if (value && typeof value === 'object' && value._truncated === true) {
            notes.push(`返回 JSON 超过输出软上限（原始 ${formatBytesHuman(value.totalBytes)}，已展示 ${formatBytesHuman(value.shownBytes)}），可在脚本内先聚合或分页。`);
        }
        const covGaps = Array.isArray(diag?.coverage?.gaps) ? diag.coverage.gaps : [];
        if (covGaps.length > 0) {
            const seen = new Set();
            const gapParts = [];
            for (const g of covGaps) {
                const reasons = Array.isArray(g.reasons) && g.reasons.length ? g.reasons.join(',') : 'incomplete';
                const countHint = Number.isInteger(g.scannedFiles) && Number.isInteger(g.candidateFiles)
                    ? ` ${g.scannedFiles}/${g.candidateFiles}`
                    : (Number.isInteger(g.scannedFiles) ? ` scanned=${g.scannedFiles}` : '');
                const label = `q.${g.op}(${g.coverage}: ${reasons}${countHint})`;
                if (!seen.has(label)) {
                    seen.add(label);
                    gapParts.push(label);
                }
                if (gapParts.length >= 6) break;
            }
            const more = covGaps.length > gapParts.length ? ` 等 ${covGaps.length} 处` : '';
            notes.push(`证据完整性缺口：${gapParts.join('、')}${more}（基于不完整扫描请勿直接假设全量覆盖）。`);
        }
        if (recommendCodeSearcher) {
            notes.push('若需全仓或超大文件高速文本检索，请使用 CodeSearcher 系列插件。');
        }
        return notes.length ? `[Query 机制摘要] ${notes.join(' ')}` : '';
    }

    async function queryCmd(args, executionContext, signal) {
        return evaluateQuery(args, executionContext, signal);
    }

    async function evaluateQuery(args, executionContext, signal, observed) {
        const { parseFormat, renderQuery } = require('./queryReceipt');
        const format = parseFormat(args.format);
        let hints, budget;
        const intent = A.parseQueryIntent(args, 'Query');
        const isCommit = intent.kind === 'commit';
        if (observed && isCommit) throw new Error('Observation Query is read-only');
        const ctx = observed?.ctx ?? await projectOf(args, { write: isCommit });
        const { project } = ctx;
        const scoped = scanRootOf(ctx, args);
        if (isCommit && scoped.root !== ctx.rootInfo.root) {
            throw new Error(`${P} Query(commit=true) 直写仅支持默认 scope="project"，不能与只读范围 ${scoped.label} 联用，本次未执行写入。`);
        }
        const todo = isCommit ? await todoOf(ctx.project, args, executionContext) : { value: undefined, todo: null };
        let diagnostics = null;
        const warnings = [];
        const ledgerProvider = {
            async history(params = {}) {
                let todoId = null;
                if (params.todo !== undefined && params.todo !== null) {
                    todoId = (await store().getTodoBySeq(project.id, Number(String(params.todo).replace(/^#/, ''))))?.id ?? -1;
                }
                const contentKw = params.content ? String(params.content) : '';
                const limit = Number.isFinite(Number(params.limit))
                    ? Math.min(500, Math.max(1, Math.floor(Number(params.limit))))
                    : 50;
                let rows = await store().searchNodes({
                    projectId: project.id,
                    filePattern: params.path ? String(params.path).replace(/\\/g, '/') : null,
                    since: params.since || null,
                    until: params.until || null,
                    todoId,
                    op: params.op || null,
                    batchId: params.batch !== undefined && params.batch !== null ? idNum(params.batch, 'b', 'batch') : null,
                    maid: params.actor || null,
                    keyword: params.query || null,
                    limit: contentKw ? 500 : limit,
                });
                if (contentKw) {
                    const filtered = [];
                    for (const row of rows) {
                        const text = await blobText(row.after_hash);
                        if (text !== null && text.includes(contentKw)) filtered.push(row);
                        if (filtered.length >= limit) break;
                    }
                    rows = filtered;
                }
                return {
                    nodes: rows.map(r => ({
                        ...r,
                        actor: whoOf(r.maid, r.batch_kind),
                        summary: r.summary || '',
                        reason: r.effective_reason || r.reason || r.summary || '',
                    })),
                };
            },
            async diff(params = {}) {
                let nodes = [];
                let batchReason = '';
                let batchMaid = null;
                let batchKind = null;
                if (params.node !== undefined && params.node !== null) {
                    const node = await store().getNode(project.id, idNum(params.node, 'n', 'node'));
                    if (!node) throw new Error(`${P} 节点 ${params.node} 不存在。`);
                    const batch = node.batch_id ? await store().getBatch(project.id, node.batch_id) : null;
                    batchReason = batch?.reason || '';
                    batchMaid = batch?.maid || null;
                    batchKind = batch?.kind || null;
                    nodes = [node];
                } else if (params.batch !== undefined && params.batch !== null) {
                    const batchId = idNum(params.batch, 'b', 'batch');
                    const batch = await store().getBatch(project.id, batchId);
                    if (!batch) throw new Error(`${P} 批次 ${params.batch} 不存在。`);
                    batchReason = batch.reason || '';
                    batchMaid = batch.maid || null;
                    batchKind = batch.kind || null;
                    nodes = await store().getBatchNodes(project.id, batchId);
                } else {
                    throw new Error(`${P} ledger diff 需要 node 或 batch。`);
                }
                const entries = [];
                for (const node of nodes) {
                    const d = await nativeNodeDiff(node.before_hash, node.after_hash, {
                        oldLabel: `a/${node.file_path}`,
                        newLabel: `b/${node.file_path}`,
                        maxLines: 400,
                    });
                    entries.push({
                        ...node,
                        actor: whoOf(node.maid ?? batchMaid, node.batch_kind ?? batchKind),
                        summary: node.summary || '',
                        reason: node.effective_reason || node.reason || batchReason || node.summary || '',
                        patch: d ? (d.text || '') : '',
                        truncated: Boolean(d?.truncated),
                    });
                }
                return { entries };
            },
        };
        let stagedPlan = null;
        let locations = null;
        const origin = W.current();
        const value = await require('./queryRunner').runQuery({
            locationReceipt: format === 'auto' || format === 'compact',
            root: scoped.root, code: args.code, indexer: runtime.indexer,
            observation: observed?.receipt,
            onSourceVersion: !observed && !isCommit && scoped.root === ctx.rootInfo.root
                ? (abs,hash,partial) => awareness.observe(project.id,abs,hash,partial,origin) : undefined,
            graphCache: LG.defaultGraphCache,
            ledgerProvider,
            timeoutMs: args.timeoutms, limits: options.queryLimits, signal,
            onDiagnostics: (diag) => { diagnostics = diag; },
            onStagedPlan: (plan) => { stagedPlan = plan; },
            onReceipt: (meta, limit, view) => { hints = meta; budget = limit; locations = view; },
            warnings,
        });
        if (observed && stagedPlan?.count) throw new Error('Observation Query cannot stage edits');
        let actionNote = '';
        let capsuleDetails = null;
        let capsuleError = null;
        let commitDetails = null;
        let commitError = null;
        let committed = false;
        const stagedCount = stagedPlan && stagedPlan.count > 0 && Array.isArray(stagedPlan.plan) && stagedPlan.plan.length > 0
            ? stagedPlan.count
            : 0;

        if (isCommit) {
            if (stagedCount === 0) {
                actionNote = '[Query 直写跳过] 本次未调用 q.stageEdit（staged=0），未产生写入批次。';
            } else {
                const operationId = A.str(args, 'operationId') || newOperationId();
                const directRes = await editPlan.executeStagedPlanDirect(planDeps, {
                    ctx,
                    plan: stagedPlan,
                    reason: intent.reason,
                    maid: maidOf(args, executionContext),
                    todo: todo.value,
                    operationId,
                    executionContext,
                });
                actionNote = directRes.text;
                commitDetails = directRes.details;
                committed = Boolean(directRes.committed);
                if (!committed && directRes.details?.status !== 'unchanged' && directRes.details?.error) {
                    commitError = directRes.details.error;
                }
            }
        } else {
            if (intent.legacyReasonOnly) {
                warnings.push(
                    stagedCount > 0
                        ? 'Query 仅传 reason 不再隐式写盘（已安全降级为只读预演并签发施工胶囊）；若需一步原子直写，请显式同时传入 commit=true 与 reason。'
                        : 'Query 的 reason 现仅用于说明原因，不再触发写入；若需一步直写，请显式同时传入 commit=true 与 reason。',
                );
            }
            if (stagedCount > 0) {
                if (scoped.root !== ctx.rootInfo.root) {
                    capsuleError = `q.stageEdit 仅支持默认 scope="project" 签发施工胶囊，当前为 ${scoped.label}，未签发 capsuleId。`;
                    warnings.push(capsuleError);
                } else {
                    try {
                        const prep = await editPlan.prepareEditPlan(planDeps, {
                            ctx,
                            plan: stagedPlan,
                            maid: maidOf(args, executionContext),
                            reason: intent.reason || 'Query q.stageEdit dryRun preflight',
                        });
                        if (prep.ok) {
                            capsuleDetails = capsuleStore.issue({
                                ...prep.prepared,
                                ...(intent.reason ? { proposedReason: intent.reason } : {}),
                            });
                            actionNote = editCapsule.formatCapsuleIssuedNote(capsuleDetails, project.id);
                        } else {
                            capsuleError = prep.error;
                            actionNote = `[施工胶囊预检未通过] 未签发 capsuleId — ${capsuleError}`;
                        }
                    } catch (err) {
                        capsuleError = err && err.message ? err.message : String(err);
                        actionNote = `[施工胶囊预检未通过] 未签发 capsuleId — ${capsuleError}`;
                    }
                }
            }
        }
        const view = value?._truncated === true ? locations : null;
        const note = formatQueryDiagnosticsNote(diagnostics, view ? null : value);
        const warningNote = warnings.length
            ? `[Query 提示]\n${warnings.map(w => `- ${w}`).join('\n')}`
            : '';
        const text = [view || renderQuery(value, format, hints, budget), actionNote, warningNote, note].filter(Boolean).join('\n\n');
        const scopeNote = scoped.root === ctx.rootInfo.root
            ? ''
            : `\n\n[Query 范围] ${scoped.label} · 根 ${scoped.root}（返回路径相对该根，而非工程根）`;
        return textResult(text + scopeNote, {
            command: 'Query', projectId: project.id, scope: scoped.label, root: scoped.root, value,
            intent: intent.kind,
            ...(intent.reason ? { proposedReason: intent.reason } : {}),
            ...(intent.legacyReasonOnly ? { legacyReasonOnly: true } : {}),
            ...(isCommit ? { committed, stagedCount } : (stagedCount > 0 ? { stagedCount } : {})),
            ...(commitDetails ? { commit: commitDetails } : {}),
            ...(committed && commitDetails?.batchId != null ? { batchId: commitDetails.batchId, nodeIds: commitDetails.nodeIds || [] } : {}),
            ...(commitError ? { commitError } : {}),
            ...(capsuleDetails ? { capsule: capsuleDetails } : {}),
            ...(capsuleError ? { capsuleError } : {}),
            ...(diagnostics ? { diagnostics } : {}),
            ...(warnings.length ? { warnings } : {}),
        });
    }

    async function bashCmd(args, context, signal) {
        if (options.bashEnabled !== true && context?.allowBash !== true) throw new Error('ProjectForge Bash is disabled: host permission required');
        const ctx = await projectOf(args, { write: true });
        const { project, rootInfo } = ctx;
        const script = args.script ?? args.cmd;
        const trial = args.experiment !== undefined;
        const full = A.bool(args.full);
        if (!trial && script === '#pf-experiment') throw new Error('Bash experiment body required');
        const { runBash, MAX_TIMEOUT_MS } = require('./bashRunner');
        const requested = trial && args.timeoutms !== undefined ? Number(args.timeoutms) : MAX_TIMEOUT_MS;
        if (trial && (!Number.isSafeInteger(requested) || requested < 1)) throw new Error('Bash experiment timeoutMs must be a positive integer');
        const timeout = Math.min(requested, MAX_TIMEOUT_MS);
        const deadline = performance.now() + timeout;
        if (args.probe !== undefined && args.observe === undefined) throw new Error('Bash probe requires observe');
        if (args.query !== undefined && ((!trial && args.observe === undefined) || typeof args.query !== 'string' || !args.query.trim())) {
            throw new Error('Bash query requires observe or experiment and a non-empty JS body');
        }
        const run = cmd => runBash({ root: rootInfo.root, script: cmd,
            workdir: args.workdir, timeoutMs: args.timeoutms, maxBytes: args.maxbytes, executable: options.bashExecutable || undefined, signal });
        W.current().evidence = {phase:'executor',outcome:'unknown'};
        const value = trial ? await require('./experiment').runExperiment({args,ctx,maid:maidOf(args,context),
            indexer:runtime.indexer,limits:options.queryLimits,signal,deps:planDeps,deadline}) :
            args.observe === undefined ? await run(script) : await require('./observeNode').runObserved({
            root: rootInfo.root, indexer: runtime.indexer, limits: options.queryLimits, signal,
            observe: args.observe, probe: args.probe, script, workdir: args.workdir,
        }, run);
        if (trial && requested > timeout) {
            Object.assign(value, { timeoutClamped: true, requestedTimeoutMs: requested, timeoutMs: timeout });
        }
        const lines = [`Bash: ${value.status}${value.exitCode == null ? '' : ` (exit ${value.exitCode})`}`];
        if (value.timeoutClamped) {
            lines.push(`[timeoutMs clamped from ${value.requestedTimeoutMs}ms to ${value.timeoutMs}ms safety ceiling]`);
        }
        if (value.error) lines.push(String(value.error.message || value.error.code));
        let receiptHint = '', displayOut = value.stdout?.text;
        let truthReceipt = null;
        let binaryDrift = null;
        try {
            const { parseTruthReceipt, probeLiveBinaryDrift, formatTruthReceiptHint } = require('./truthReceipt');
            const cmdText = String(args.script ?? args.cmd ?? '');
            truthReceipt = parseTruthReceipt({
                cmd: cmdText,
                exitCode: value.exitCode,
                stdout: value.stdout?.text || '',
                stderr: value.stderr?.text || '',
                truncated: Boolean(value.stdout?.truncated || value.stderr?.truncated),
            });
            if (truthReceipt || /\b(?:cargo|node\s+--test|pytest)\b/i.test(cmdText)) {
                const binPath = runtime.indexer?.binaryPath
                    || path.join(__dirname, 'bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer');
                binaryDrift = probeLiveBinaryDrift({ root: rootInfo.root, binaryPath: binPath });
            }
            receiptHint = formatTruthReceiptHint(truthReceipt, binaryDrift);
            if (!full && !trial && value.status === 'exited' && !value.signal &&
                !value.stdout?.truncated && !value.stderr?.truncated) {
                displayOut = require('./truthReceipt').testOutputView(cmdText, displayOut, truthReceipt);
            }
        } catch { /* 非阻断 */ }
        for (const key of ['stdout', 'stderr']) {
            const stream = value[key];
            if (stream?.text) lines.push(`[${key}]`, key === 'stdout' ? displayOut : stream.text);
            if (stream?.truncated) lines.push(`[${key} truncated: ${stream.spillPath || 'full output unavailable'}]`);
        }
        if (receiptHint) lines.push(receiptHint);
        if (trial) lines.push(require('./experiment').formatExperiment(value.observation,args.query===undefined));
        if (args.query !== undefined && value.observation && !signal?.aborted) {
            try {
                const remaining = trial ? Math.min(10000,Math.ceil(deadline-performance.now())) : undefined;
                if (trial && remaining<=0) throw new Error('Bash experiment deadline expired before analysis');
                const analysis = await evaluateQuery({ projectid: project.id, code: args.query, timeoutms:remaining }, context, signal,
                    { ctx: {project, rootInfo}, receipt: value.observation });
                value.analysis = {ok:true, value:analysis.details.value};
                lines.push(`[observe query] ${value.observation.status}`, analysis.content[0].text);
            } catch (err) {
                value.analysis = {ok:false, error:String(err?.message || err).slice(0,2048)};
                lines.push(`[observe query failed] ${value.analysis.error}`);
            }
        } else if (!trial && value.observation) lines.push(require('./observeNode').formatObservation(value.observation));
        return textResult(lines.join('\n'), {
            command: 'Bash',
            projectId: project.id,
            ...value,
            ...(truthReceipt ? { truthReceipt } : {}),
            ...(binaryDrift?.drifted ? { binaryDrift } : {}),
        });
    }

    const COMMANDS = {
        query: queryCmd,
        bash: bashCmd,
        listworkspaces: listWorkspaces,
        createproject: createProject,
        listprojects: listProjects,
        searchprojects: searchProjects,
        getproject: getProject,
        registerworktopic: registerWorkTopic,
        updatehome: updateHome,
        mountrepo: mountRepo,
        removemount: removeMount,
        listmounts: listMounts,
        federatedimpact: federatedImpactCmd,
        updatetodos: updateTodos,
        submitreport: submitReport,
        deleteprojects: deleteProjects,
        restoreprojects: restoreProjects,
        purgeprojects: purgeProjects,
        readcode: readCode,
        editcode: editCode,
        async confirmedit(args, context) {
            const ctx = await projectOf(args, {write:true});
            const params = awareness.claim(A.str(args,'ticketId'), ctx.project.id);
            const changedPaths = (params.files || [params]).map(f=>f.filePath);
            const beforeSnap = captureBeforeWrite(ctx.rootInfo.root,changedPaths);
            const result = await clientRequest('edit.execute',params);
            const diff = await committedDiff(result,ctx.project.id);
            const rendered = nativeEdit.renderEditResult(result,{...params,command:'ConfirmEdit',diff});
            const final = await appendWriteImpact(rendered.result,mergeDiffDetails(rendered.details,diff),{
                projectRoot:ctx.rootInfo.root,beforeSnap,changedPaths,sessionKey:context.sessionId || params.maid,
            });
            return textResult(final.text,final.details);
        },
        resolveedit: resolveEdit,
        createfile: (args, context) => runFileCommand('CreateFile', args, context),
        removefile: (args, context) => runFileCommand('RemoveFile', args, context),
        movefile: (args, context) => runFileCommand('MoveFile', args, context),
        movecode: (args, context) => runFileCommand('MoveCode', args, context),
        copycode: (args, context) => runFileCommand('CopyCode', args, context),
        rollback: (args, context) => runFileCommand('Rollback', args, context),
        searchhistory: searchHistory,
        getnodediff: getNodeDiff,
        outline: outlineCmd,
        findsymbol: findSymbolCmd,
        references: referencesCmd,
        trace: traceCmd,
        evalsymbol: evalSymbolCmd,
    };
    const COMMAND_NAMES = 'ListWorkspaces、CreateProject、ListProjects、SearchProjects、GetProject、RegisterWorkTopic、UpdateHome、MountRepo、RemoveMount、ListMounts、FederatedImpact、UpdateTodos、SubmitReport、DeleteProjects、RestoreProjects、PurgeProjects、ReadCode、EditCode、ConfirmEdit、ResolveEdit、CreateFile、RemoveFile、MoveFile、MoveCode、CopyCode、Rollback、SearchHistory、GetNodeDiff、Outline、FindSymbol、References、Trace、EvalSymbol、Query、Bash';

    function inferWriteCommandFromArgs(args) {
        if (!args || typeof args !== 'object') return null;
        if (args.files !== undefined || args.edits !== undefined || args.target !== undefined
            || args.replace !== undefined || args.start !== undefined || args.symbol !== undefined
            || args.after !== undefined || args.before !== undefined || A.hasNumberedSteps(args)) {
            return 'EditCode';
        }
        if (args.path !== undefined || args.file !== undefined || args.filepath !== undefined
            || args.content !== undefined || args.overwrite !== undefined) {
            return 'CreateFile';
        }
        return null;
    }

    function processToolCall(rawArgs = {}, executionContext = {}, signal) {
        return awareness.run(rawArgs || {},executionContext,() => dispatch(rawArgs,executionContext,signal));
    }
    async function dispatch(rawArgs, executionContext, signal) {
        if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) throw new Error(`${P} 无效的工具参数。`);
        const args = A.lowerKeys(rawArgs);
        let command = A.str(args, 'command', 'action').toLowerCase();
        let handler = COMMANDS[command];
        if (!handler) {
            const capsuleId = A.str(args, 'capsuleId', 'capsule');
            const cap = capsuleId ? capsuleStore.get(capsuleId) : null;
            if (!command && cap && cap.kind === 'draft' && cap.command) {
                command = String(cap.command).toLowerCase();
                handler = COMMANDS[command];
            }
            if (!handler) {
                const baseErr = new Error(`${P} 不支持的 command“${command || '(空)'}”。可用：${COMMAND_NAMES}。`);
                const inferred = inferWriteCommandFromArgs(args);
                if (inferred) {
                    const captured = maybeCaptureDraft({
                        command: inferred,
                        rawArgs: args,
                        projectId: A.str(args, 'projectId', 'project', 'id') || null,
                        ownerKey: resolveDraftOwnerKey(args, executionContext),
                        error: baseErr,
                        mcp: Boolean(executionContext?.mcp),
                    });
                    if (captured) throw appendDraftHintToError(baseErr, captured);
                }
                throw baseErr;
            }
        }
        W.current().command = command;
        W.current().capsule = Boolean(A.str(args,'capsuleId','capsule'));
        const result = await handler(args, executionContext, signal);
        if (MUTATING_COMMANDS.has(command) || result?.details?.committed === true) {
            const affectedIds = result?.details?.deleted || result?.details?.restored || result?.details?.purged || null;
            emitProjectChanged({
                action: command,
                projectId: result?.details?.projectId || result?.details?.project?.id || args.projectid || (Array.isArray(affectedIds) && affectedIds.length === 1 ? affectedIds[0] : null),
                projectIds: Array.isArray(affectedIds) ? affectedIds : null,
                details: result?.details || null,
            });
        }
        return result;
    }

    function guiProjectSummary(project, rootInfo) {
        const total = Number(project.todo_total) || 0;
        const done = Number(project.todo_done) || 0;
        return {
            ...project,
            report: undefined,
            hasReport: Boolean(project.report),
            rootInfo,
            progress: { done, total, text: total ? `${done}/${total}` : '无' },
            stats: {
                nodeCount: Number(project.node_count) || 0,
                fileCount: Number(project.file_count) || 0,
                added: Number(project.added) || 0,
                removed: Number(project.removed) || 0,
                lastAt: project.last_at || null,
            },
            maids: Array.isArray(project.maids) ? project.maids.map(maid => maid || null) : [],
        };
    }
    function summaryWithAggregates(project, todos, stats, contributors) {
        return guiProjectSummary({
            ...project,
            todo_total: todos.length,
            todo_done: todos.filter(todo => todo.status === 'done').length,
            node_count: stats.nodeCount || 0,
            file_count: stats.fileCount || 0,
            added: stats.added || 0,
            removed: stats.removed || 0,
            last_at: stats.lastAt || null,
            maids: contributors.map(item => item.maid || null),
        }, runtime.resolver.projectRoot(project));
    }
    async function guiProjectOf(projectId) {
        const id = String(projectId || '').trim();
        const project = await store().getProject(id, { includeDeleted: true });
        if (!project) throw new Error(`${P} 工程 ${id || '(空)'} 不存在。`);
        return project;
    }
    async function timelineOf(projectId, { limit = 100, beforeBatch = null } = {}) {
        const project = await guiProjectOf(String(projectId || '').trim());
        const pageSize = Math.min(Math.max(Math.trunc(Number(limit)) || 100, 1), 100);
        const cursor = beforeBatch === null ? null : Number(beforeBatch);
        if (cursor !== null && (!Number.isSafeInteger(cursor) || cursor <= 0)) throw new Error('非法脉络游标。');
        const rows = await store().timeline(project.id, { limit: pageSize + 1, beforeBatch: cursor });
        return {
            timeline: rows.slice(0, pageSize).map(row => ({ ...row, files: String(row.files || '').split(',').filter(Boolean) })),
            timelineHasMore: rows.length > pageSize,
            timelineBeforeBatch: rows.slice(0, pageSize).at(-1)?.id || null,
        };
    }
    async function guiSearchHistory(filters = {}) {
        const contentKw = String(filters.content || '').trim();
        const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), 500);
        const glob = String(filters.file || '').trim();
        return store().searchNodes({
            projectId: filters.projectId || null,
            filePattern: glob ? `%${glob.replace(/\\/g, '/').replace(/\*/g, '%').replace(/\?/g, '_')}%` : null,
            op: filters.op || null,
            batchId: filters.batchId ? Number(filters.batchId) : null,
            maid: String(filters.byMaid || '').trim() || null,
            keyword: String(filters.keyword || '').trim() || null,
            contentKeyword: contentKw || null,
            since: filters.since || null,
            until: filters.until || null,
            limit,
        });
    }

    // 施工台没有聊天窗口的当前话题：逐个核对已登记话题的主工作指针。
    function mainTopics(project, topics) {
        if (project.deleted_at || !runtime.dbPath) return [];
        const ids = new Set(topics.map(topic => topic.topic_id));
        return [...ids].filter(id => id && id !== 'default'
            && homeStore.readMain(runtime.dbPath, id)?.projectId === project.id);
    }

    async function guiHomeProject(projectId) {
        if (!runtime.dbPath) throw new Error('首页存储不可用。');
        if (typeof projectId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(projectId)) {
            throw new Error('projectId 不合法');
        }
        return guiProjectOf(projectId);
    }

    async function guiGetHome(projectId) {
        const project = await guiHomeProject(projectId);
        let text;
        try {
            text = await fs.promises.readFile(homeStore.homeFile(runtime.dbPath, project.id), 'utf8');
        } catch (error) {
            if (error.code === 'ENOENT') return null;
            throw error;
        }
        if (!text.trim()) return null;
        const topics = await store().listWorkTopics(project.id);
        return { sections: homeStore.planOf(text), mainTopicIds: mainTopics(project, topics) };
    }

    async function guiUpdateHome(projectId, section, content) {
        const project = await guiHomeProject(projectId);
        if (project.deleted_at) throw new Error('已删除的工程不能修改工作计划。');
        if (typeof content !== 'string') throw new Error('工作计划正文必须是文字。');
        const text = homeStore.writeHome(runtime.dbPath, project.id, {
            section, content, projectName: project.name, fromPlan: true,
        });
        emitProjectChanged({ action: 'gui:updateHome', projectId: project.id, section });
        return { sections: homeStore.planOf(text) };
    }

    // 只给施工台列表补一句当前工作。先列目录，没有首页的工程不发起读取。
    async function addPlanSummaries(projects) {
        if (!runtime.dbPath) return;
        const files = new Set(await fs.promises.readdir(homeStore.homeDir(runtime.dbPath)).catch(() => []));
        await Promise.all(projects.map(async project => {
            if (!files.has(project.id + '.md')) return;
            const text = await fs.promises.readFile(homeStore.homeFile(runtime.dbPath, project.id), 'utf8').catch(() => '');
            if (!text.trim()) return;
            const current = homeStore.planOf(text)['当前工作'] || '';
            const line = current.replace(/^(?:[-*+]\s+|\d+[.)、]\s*)/, '');
            const first = line.split(/\n|(?<=[。！？])|(?<=\.)\s/)[0];
            project.home = {
                current: first.trim(),
                mainTopicIds: mainTopics(project, project.work_topics || []),
            };
        }));
    }

    /** 话题主工作的首页和未完成待办，随对话请求带给后端（方向卡、压缩存档）。没有就返回 null。 */
    async function guiTopicHome(topicId) {
        if (!runtime.dbPath || typeof topicId !== 'string' || !topicId || topicId === 'default') return null;
        const project = await liveMain(topicId);
        if (!project) return null;
        const todos = await store().listTodos(project.id).catch(() => []);
        return {
            projectId: project.id,
            name: project.name,
            content: homeOf(project.id),
            todos: todos.filter(todo => todo.status !== 'done')
                .map(todo => ({ seq: todo.seq, title: todo.title, status: todo.status, ...(todo.note ? { note: todo.note } : {}) })),
        };
    }

    const gui = {
        getHome: guiGetHome,
        topicHome: guiTopicHome,
        updateHome: guiUpdateHome,
        async listProjects({ includeDeleted = false, query = '', includeHome = false } = {}) {
            const page = await store().listAllProjectSummaries({
                includeDeleted: Boolean(includeDeleted),
                query: String(query || '').trim() || null,
            });
            // 列表只带摘要，不把完整首页发给施工台。
            const projects = page.items.map(project => guiProjectSummary(project, runtime.resolver.projectRoot(project)));
            if (includeHome) await addPlanSummaries(projects);
            return projects;
        },
        async exportReport(projectId) {
            const id = String(projectId || '').trim();
            await guiProjectOf(id);
            const snapshot = await store().exportSnapshot(id);
            const contributors = await store().contributors(id);
            return {
                filename: reportFilename(snapshot.project),
                markdown: buildReport({
                    project: snapshot.project,
                    todos: snapshot.todos,
                    contributors,
                    batches: snapshot.history,
                }),
            };
        },
        async getProject(projectId, { timelineLimit = 100 } = {}) {
            const id = String(projectId || '').trim();
            const project = await guiProjectOf(id);
            const [todos, contributors, files, stats, tl, workTopics] = await Promise.all([
                store().listTodos(project.id),
                store().contributors(project.id),
                store().changedFiles(project.id),
                store().projectStats(project.id),
                timelineOf(project.id, { limit: timelineLimit }),
                store().listWorkTopics(project.id).catch(() => []),
            ]);
            const summary = summaryWithAggregates(project, todos, stats, contributors);
            const normalizedTopics = Array.isArray(workTopics) ? workTopics : [];
            return {
                project: {
                    ...summary,
                    report: project.report || null,
                    work_topics: normalizedTopics,
                },
                todos,
                contributors,
                files,
                workTopics: normalizedTopics,
                ...tl,
            };
        },
        async getTimeline(projectId, options = {}) {
            return timelineOf(projectId, options || {});
        },
        async searchHistory(filters = {}) {
            return guiSearchHistory(filters || {});
        },
        async getBatchNodes(projectId, batchId) {
            const id = String(projectId || '').trim();
            const batch = await store().getBatch(id, Number(batchId));
            if (!batch) throw new Error(`${P} 批次 b${batchId} 不存在。`);
            return { batch, nodes: await store().getBatchNodes(id, batch.id) };
        },
        async getBatchNodesBulk(projectId, batchIds = []) {
            const id = String(projectId || '').trim();
            const ids = Array.isArray(batchIds)
                ? [...new Set(batchIds.map(Number).filter(n => Number.isSafeInteger(n) && n > 0))]
                : [];
            return store().getBatchNodesBulk(id, ids);
        },
        async getNodeDetail(projectId, nodeId) {
            const id = String(projectId || '').trim();
            const node = await store().getNode(id, Number(nodeId));
            if (!node) throw new Error(`${P} 节点 n${nodeId} 不存在。`);
            const batch = node.batch_id ? await store().getBatch(id, node.batch_id) : null;
            const todos = node.todo_id ? await store().listTodos(id) : [];
            const before = await guiBlobText(node.before_hash);
            const after = await guiBlobText(node.after_hash);
            const laterChanges = (await store().nodesAfter(id, node.id, node.file_path)).length;
            return {
                node,
                batch,
                todo: node.todo_id ? todos.find(todo => todo.id === node.todo_id) || null : null,
                before,
                after,
                laterChanges,
            };
        },
        async revertFileChange({ projectId, nodeId, mode = 'before', signature, reason = '', dryRun = false, force = false, expectedHash } = {}) {
            const maid = String(signature || '').trim().slice(0, 100);
            if (!maid) throw new Error(`${P} 回退需要署名。`);
            if (expectedHash !== undefined && expectedHash !== null
                && (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash))) {
                throw new Error(`${P} 回退预检的文件 hash 无效，请重新预检。`);
            }
            const ctx = await projectOf({ projectid: projectId }, { write: true });
            const node = await store().getNode(ctx.project.id, Number(nodeId));
            if (!node) throw new Error(`${P} 节点 n${nodeId} 不存在。`);
            // 只做路径授权，不读磁盘、不自行判断 conflict/noop；权威预检在 Rust file.execute。
            fileOf(ctx, node.file_path, { write: true });
            const normalizedMode = mode === 'after' ? 'after' : 'before';
            const label = `${normalizedMode === 'after' ? '恢复到' : '撤销'}节点 n${node.id} · ${node.file_path}（GUI 人工回退）`;
            const params = {
                operationId: newOperationId(),
                projectId: ctx.project.id,
                kind: 'revertFile',
                nodeId: node.id,
                mode: normalizedMode,
                reason: String(reason || '').trim().slice(0, 500) || label,
                maid,
                dryRun: Boolean(dryRun),
                force: Boolean(force),
            };
            // 旧 GUI 的 expectedHash 语义：undefined=未预检，null=预检时文件不存在；null 必须保留。
            if (expectedHash !== undefined) params.expectedHash = expectedHash;
            const result = await clientRequest('file.execute', params);
            if (!dryRun) {
                await invalidateGraphForFiles(ctx.rootInfo.root, [path.resolve(ctx.rootInfo.root, node.file_path)]);
            }
            const value = result && typeof result === 'object' ? result : { status: 'unknown', value: result };
            const changes = Array.isArray(value.changes) ? value.changes : [];
            const first = changes[0] || {};
            const conflictDetails = Array.isArray(value.conflicts) ? value.conflicts : [];
            const conflicts = conflictDetails.flatMap(item => {
                if (typeof item === 'string') return [item];
                if (Array.isArray(item?.reasons)) return item.reasons.map(String);
                return item?.reason ? [String(item.reason)] : [];
            });
            const hasAfter = Object.prototype.hasOwnProperty.call(first, 'afterHash');
            const hasBefore = Object.prototype.hasOwnProperty.call(first, 'beforeHash');
            const target = (normalizedMode === 'after' ? node.after_hash : node.before_hash) ?? null;
            let action = first.action || value.action;
            if (!action) {
                if (hasAfter) action = first.afterHash === null ? '删除（履历可回退）' : (first.beforeHash === null ? '重建文件' : '恢复内容');
                else if (value.status === 'ok') {
                    const file = Array.isArray(value.files) ? value.files[0] : null;
                    action = file && (file.op === 'delete' || file.afterHash === null) ? '删除（履历可回退）' : '恢复内容';
                } else action = target === null ? '删除（履历可回退）' : '恢复内容';
            }
            const status = value.status === 'unchanged' ? 'noop' : (value.status || value.state || 'unknown');
            const expected = hasBefore ? first.beforeHash : (Object.prototype.hasOwnProperty.call(value, 'expectedHash') ? value.expectedHash : undefined);
            const mapped = {
                ...value,
                status,
                label: first.summary || value.label || label,
                file: first.filePath || value.filePath || node.file_path,
                action,
                conflicts,
                conflictDetails,
                changes,
                mode: normalizedMode,
                nodeId: value.nodeId ?? (Array.isArray(value.nodeIds) ? value.nodeIds[0] : undefined),
                expectedHash: expected,
                maid: value.maid ?? maid,
            };
            emitProjectChanged({ action: 'gui:revert', projectId: ctx.project.id, batchId: mapped.batchId || null, nodeId: mapped.nodeId || null, maid });
            return mapped;
        },
        getNodeDiffSymbols(items = []) {
            return store().nodeDiffSymbols(items);
        },
        async scanWriteImpact(projectId) {
            const id = String(projectId || '').trim();
            const project = await guiProjectOf(id);
            const rootInfo = runtime.resolver.projectRoot(project);
            if (!rootInfo.rootExistsOnDisk) {
                return {
                    fresh: false,
                    status: 'missing_root',
                    reason: '工程物理目录当前不存在于本机磁盘，仅展示账本历史快照，已停用实况断链扫描。',
                    checkedFiles: 0,
                    divergedFiles: [],
                    brokenExports: [],
                    affectedTests: [],
                };
            }
            if (!rootInfo.writable) {
                return {
                    fresh: false,
                    status: 'untrusted_workspace',
                    reason: '工程目录尚未纳管至 VChat 已启用工作区，出于安全沙箱策略已停用实况索引扫描。',
                    checkedFiles: 0,
                    divergedFiles: [],
                    brokenExports: [],
                    affectedTests: [],
                };
            }
            const changed = (await store().changedFiles(project.id)).slice(0, 40);
            if (!changed.length) {
                return {
                    fresh: true,
                    status: 'clean',
                    reason: '工程尚无改动文件。',
                    checkedFiles: 0,
                    divergedFiles: [],
                    brokenExports: [],
                    affectedTests: [],
                };
            }
            const divergedFiles = [];
            const activeChangedPaths = [];
            const checkFileState = async (entry) => {
                const rel = String(entry.file_path || '').trim();
                if (!rel) return;
                let resolved;
                try {
                    resolved = runtime.resolver.resolveInProject(rootInfo, rel);
                } catch {
                    divergedFiles.push({ filePath: rel, recordedHash: null, diskHash: 'outside_root' });
                    return;
                }
                const [stateHash, disk] = await Promise.all([
                    store().getFileState(project.id, rel),
                    readDisk(resolved.abs),
                ]);
                const recordedHash = typeof stateHash === 'string' ? stateHash : null;
                const diskHash = disk.exists ? disk.hash : null;
                if (recordedHash !== diskHash) {
                    divergedFiles.push({ filePath: rel, recordedHash, diskHash });
                } else if (disk.exists) {
                    activeChangedPaths.push(rel);
                }
            };
            // Leave room in the shared 32-slot storage RPC for other workbench requests.
            const freshnessBatchSize = 8;
            for (let offset = 0; offset < changed.length; offset += freshnessBatchSize) {
                await Promise.all(changed.slice(offset, offset + freshnessBatchSize).map(checkFileState));
            }

            if (divergedFiles.length > 0) {
                divergedFiles.sort((a, b) => a.filePath.localeCompare(b.filePath));
                return {
                    fresh: false,
                    status: 'diverged',
                    reason: `当前磁盘工作树已有 ${divergedFiles.length} 个文件偏离该工程末态快照（如后续其他工程已继续改写或切换了分支），已自动停用实况断链告警以杜绝假阳性。`,
                    checkedFiles: changed.length,
                    divergedFiles: divergedFiles.slice(0, 10),
                    brokenExports: [],
                    affectedTests: [],
                };
            }
            if (!activeChangedPaths.length) {
                return {
                    fresh: true,
                    status: 'clean',
                    reason: '全部涉及文件与工程末态快照严格一致，无存活导出断链。',
                    checkedFiles: changed.length,
                    divergedFiles: [],
                    brokenExports: [],
                    affectedTests: [],
                };
            }
            const snap = await store().snapshotExports(project.id, activeChangedPaths);
            const beforeExports = snap?.beforeExports && typeof snap.beforeExports === 'object'
                ? snap.beforeExports
                : {};
            const impact = await clientRequest('index.writeImpact', {
                root: rootInfo.root,
                changedPaths: activeChangedPaths,
                beforeExports,
                ignoreDirs: ignoreDirsOf(),
                maxCallers: 12,
                maxTests: 15,
            });
            return {
                fresh: true,
                status: 'ok',
                reason: null,
                checkedFiles: changed.length,
                divergedFiles: [],
                brokenExports: Array.isArray(impact?.brokenExports) ? impact.brokenExports : [],
                affectedTests: Array.isArray(impact?.affectedTests) ? impact.affectedTests : [],
            };
        },
        async acceptProject(projectId, signature = '') {
            const id = String(projectId || '').trim();
            const project = await guiProjectOf(id);
            if (project.deleted_at) throw new Error(`${P} 已删除工程不能验收。`);
            if (project.status === 'accepted') return { accepted: true, projectId: id };
            if (project.status !== 'review') throw new Error(`${P} 只有待验收工程可以手动验收，请刷新列表。`);
            const user = String(signature || '').trim() || '用户';
            const record = `## 用户手动验收\n\n已由用户手动验收该工程。\n\n署名：${user} · 时间：${new Date().toISOString()}`;
            await store().updateProject(id, {
                status: 'accepted',
                report: [project.report, record].filter(Boolean).join('\n\n---\n\n'),
            }, { touch: false });
            emitProjectChanged({ action: 'gui:accept', projectId: id, maid: user });
            return { accepted: true, projectId: id };
        },
        async deleteProject(projectId, maid = '') {
            const id = String(projectId || '').trim();
            if (!id) throw new Error(`${P} 删除工程需要指定 projectId。`);
            const done = await store().softDeleteProjects([id], String(maid || '').trim());
            emitProjectChanged({ action: 'gui:delete', projectId: id, maid: maid || null });
            return { deleted: done.includes(id), projectId: id };
        },
    };

    async function handleMissingProjectId({ command, rawArgs, executionContext, fallback }) {
        const baseErr = new Error(`${P} ${fallback?.message || '缺少 projectId。可用 ListProjects 查询已有工程。'}`);
        const canonicalCmd = String(command || '').toLowerCase() === 'editcode'
            ? 'EditCode'
            : (String(command || '').toLowerCase() === 'createfile' ? 'CreateFile' : null);
        if (canonicalCmd) {
            const captured = maybeCaptureDraft({
                command: canonicalCmd,
                rawArgs,
                projectId: null,
                ownerKey: resolveDraftOwnerKey(rawArgs, executionContext),
                error: baseErr,
                forceCapture: true,
                mcp: Boolean(executionContext?.mcp),
            });
            if (captured) throw appendDraftHintToError(baseErr, captured);
        }
        throw baseErr;
    }

    return { processToolCall, handleMissingProjectId, gui, runtime };
}

module.exports = { createNativeService };
