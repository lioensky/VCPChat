'use strict';

// Not a Query primitive. Only for explicitly authorised execution of trusted Node tests.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomBytes } = require('node:crypto');
const { createPrimitives } = require('./queryPrimitives');
const {parseSelection,locatePoints,pointEdits} = require('./observePoints');
const {pointProgram,pointRecorder,collectPoints} = require('./observeWindow');
const LIMIT = 128;
const ident = /^[A-Za-z_$][\w$]*$/;
const sha = /^[\da-f]{64}$/;
function check(ok, msg) { if (!ok) throw new Error('Bash observe: ' + msg); }
function relative(file,points=false) {
    check(typeof file === 'string' && (points ? /\.[cm]?js$/ : /\.(?:cjs|js)$/).test(file) && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\:]/u.test(file) &&
        file.split('/').every(p => p && p !== '.' && p !== '..'), 'expected project-relative JS/CJS path');
    return file;
}
async function planFor({ root, indexer, limits, signal, observe, script, workdir }) {
    check(!workdir || workdir === '.', 'project root only');
    const tokens = typeof script === 'string' ? script.split(/ +/) : [];
    check(tokens.shift() === 'node' && tokens.shift() === '--test', 'expected node --test');
    const names = [];
    for (const arg of tokens) {
        if (!names.length && /^(?:--test-(?:name|skip)-pattern=[A-Za-z0-9_.-]{1,128}|--test-only|--test-concurrency=[1-8])$/.test(arg)) continue;
        check(/^[A-Za-z0-9_.][A-Za-z0-9_./-]*\.[cm]?js$/.test(arg) && !/[\r\n]/.test(arg), 'unsafe test argument');
        const name = arg.replace(/^\.\//,'');
        check(name[0] !== '-' && name.split('/').every(p=>p && p!=='.' && p!=='..'), 'invalid test path');
        names.push(name);
    }
    check(names.length && names.length <= 16 && new Set(names).size === names.length && root, 'need 1..16 distinct project tests');
    const spec=parseSelection(observe);
    if (spec) observe=spec.target;
    const sel = typeof observe === 'string' && /^([^#]+)#([^#]+)$/.exec(observe);
    check(sel && ident.test(sel[2]), 'expected file.js#symbol');
    const file = relative(sel[1],!!spec), symbol = sel[2];
    const real = await fs.realpath(root);
    const tests = names.map(n=>path.join(real,n));
    for (const full of tests) check(await fs.realpath(full) === full && (await fs.stat(full)).isFile(), 'test must be a regular project file, no links');
    const q = await createPrimitives({root:real, indexer, signal, limits});
    try {
        const def = await q.unit(observe);
        check(def.def?.qualified === symbol && sha.test(def.version), 'unverified definition');
        if (spec) {
            const points=await locatePoints(real,file,def,spec);
            return {root:real,tests,target:observe,mode:'points',window:spec.window,count:0,
                files:[{path:file,version:def.version,points,sites:[]}],key:'__pf_'+randomBytes(16).toString('hex')};
        }
        const found = await q.unitCallers(observe, {includeTests:true, maxCalls:LIMIT+1, maxFiles:65});
        check(!found.truncated && found.totalCalls <= LIMIT && found.files.length <= 64, 'truncated or too many candidates');
        const files = new Map([[file, {path:file, version:def.version, sites:[]}]]);
        let count = 0, skipped = 0;
        for (const entry of found.files) {
            for (const c of entry.calls) {
                if (c.kind !== 'call_expression' || c.resolution !== 'import-direct' || c.target?.file !== file ||
                    c.target?.symbol !== symbol || !c.evidence?.includes('cjs') || !c.evidence.includes('def-verified') ||
                    !ident.test(c.callee) || c.callee === 'eval' || !/\.(cjs|js)$/.test(entry.path)) { skipped++; continue; }
                const key = relative(entry.path);
                const item = files.get(key) || {path:key, version:entry.version, sites:[]};
                check(sha.test(item.version) && item.version === entry.version && count < LIMIT, 'snapshot mismatch or site limit');
                item.sites.push({id:count++, line:c.line, start:c.start, end:c.end, callee:c.callee});
                files.set(key, item);
            }
        }
        const target = files.get(file);
        target.entry = await locateEntry(real, target, def.def);
        check(count || target.entry, 'no verified direct calls or supported function body');
        return {root:real, tests, target:observe, files:[...files.values()], count, skipped,
            coverage:found.meta?.coverage || 'unknown', key:'__pf_' + randomBytes(16).toString('hex')};
    } finally { await q.dispose?.(); }
}

// Only a unique top-level declaration can safely supply an original binding.
async function locateEntry(root, file, def) {
    if (!['function_declaration','generator_function_declaration'].includes(def.kind)) return null;
    let parse;
    try { ({parse} = require('@babel/parser')); } catch { return null; }
    const full = path.join(root,file.path);
    check(await fs.realpath(full) === full, 'linked target');
    const raw = await fs.readFile(full);
    check(require('node:crypto').createHash('sha256').update(raw).digest('hex') === file.version,'stale target');
    const text = raw.toString('utf8');
    let body;
    try { body = parse(text,{sourceType:'commonjs'}).program.body; } catch { return null; }
    const matches = body.filter(n=>n.type==='FunctionDeclaration' && n.id.name===def.name);
    const node = matches[0];
    const byte = i=>Buffer.byteLength(text.slice(0,i));
    if (matches.length!==1 || byte(node.start)!==def.start || byte(node.end)!==def.end) return null;
    return {name:def.name, argsSafe:!/(?:\barguments\b|\\u)/.test(text.slice(node.start,node.end)), register:byte(body[0].start), enter:byte(node.body.directives.at(-1)?.end ?? node.body.start+1)};
}

// Copied verbatim into the worker; the host reuses the same cardinality rule.
function bucket(obj,key,n=1,limit=16) {
    if (!Object.hasOwn(obj,key) && Object.keys(obj).length>=limit) return n;
    obj[key]=(obj[key]||0)+n;
    return 0;
}

// Self-contained preload, copied to a private temp directory. Only instrument the test worker.
function validLabel(x) {
    return typeof x==='boolean' || Number.isFinite(x) ||
        (typeof x==='string' && x.length>0 && Buffer.byteLength(x)<=64 && !/\p{Cc}/u.test(x));
}

// Trusted tests only. No live references cross into a probe; no sample payload is persisted.
function makeProbe(code,measure) {
    const vm = require('node:vm');
    const {isProxy} = require('node:util').types;
    const script = new vm.Script(code, {filename:'forge-probe.js'});
    let remaining=1024;
    return (row,phase,args,result,thrown,argc=args.length,id) => {
        if (!remaining) { row.probeSkipped++; return; }
        remaining--;
        let partial=false, left=128;
        // Snapshot enumerable own data only. Keep argument slots even for undefined.
        function copy(x,depth) {
            if (--left<0) { partial=true; return; }
            // The wire marker is longer than any admitted input string, hence unambiguous.
            if (x===undefined) return 'u'.repeat(257);
            if (measure && typeof x==='number' && (!Number.isFinite(x)||Object.is(x,-0)))
                return 'u'.repeat(Object.is(x,-0)?258:Number.isNaN(x)?259:x>0?260:261);
            if (x===null || typeof x==='boolean' || Number.isFinite(x)) return x;
            if (typeof x==='string' && x.length<=256) return x;
            if (!depth || typeof x!=='object' || isProxy(x)) { partial=true; return; }
            const array=Array.isArray(x);
            if (!array && Object.getPrototypeOf(x)!==Object.prototype && Object.getPrototypeOf(x)!==null) { partial=true; return; }
            const out=array?[]:Object.create(null);
            if (array) {
                out.length=Math.min(x.length,32);
                if (out.length!==x.length) partial=true;
                for (let i=0;i<out.length;i++) {
                    const d=Object.getOwnPropertyDescriptor(x,i);
                    if (d && Object.hasOwn(d,'value')) out[i]=copy(d.value,depth-1);
                    else partial=true;
                    if (out[i]===undefined) { partial=true; out[i]='u'.repeat(257); }
                }
            } else {
                let keys=0;
                for (const k of Object.keys(x)) {
                    if (++keys>32 || left<=0) { partial=true; break; }
                    const d=Object.getOwnPropertyDescriptor(x,k);
                    if (k.length>128 || !d || !Object.hasOwn(d,'value')) { partial=true; continue; }
                    out[k]=copy(d.value,depth-1);
                    if (out[k]===undefined) partial=true;
                }
            }
            return out;
        }
        try {
            const input=JSON.stringify({phase,id,args:copy(args,5),argc,result:copy(result,4),thrown,partial});
            if (measure) {
                if (!partial) measure(script,input,id);
                return;
            }
            const tag=script.runInNewContext({input,Promise:undefined},{timeout:25,displayErrors:false,microtaskMode:'afterEvaluate',
                contextCodeGeneration:{strings:false,wasm:false}});
            if (!validLabel(tag)) { row.probeErrors++; return; }
            row.sampleOther+=bucket(row.samples,JSON.stringify(tag));
        } catch (e) {
            row.probeErrors++;
            // Do not inspect an arbitrary object thrown by user code.
            if (row.probeErrors>=16) remaining=0;
        } finally { if (partial) row.probePartial++; }
    };
}

function preload(plan, dir) {
    const fs = require('node:fs'), path = require('node:path');
    if (process.execArgv.includes('--test') || !require('node:worker_threads').isMainThread || !process.argv[1] || !plan.tests.includes(path.resolve(process.argv[1]))) return;
    const { registerHooks } = require('node:module');
    if (!registerHooks) throw Error('Bash observe requires Node registerHooks (22.15+ / 23.5+)');
    const { fileURLToPath } = require('node:url');
    const { createHash } = require('node:crypto');
    const files = new Map(plan.files.map(f => [path.join(plan.root, f.path), f]));
    const stats = Array.from({length:plan.count}, () => ({count:0, shapes:{}, other:0, outcomes:{}, outcomeOther:0,
        identity:{matched:0,different:0,unknown:0}, windows:{'0':0,'1':0,'2+':0}}));
    const loaded = new Set(), originals = new WeakSet();
    const entry = {count:0,outside:0,frames:[],truncated:false};
    let failed = false, known = false, depth = 0, samples = 0;
    const apply = Reflect.apply, getSites = require('node:util').getCallSites;
    const type = v=>v===null?'null':typeof v;
    const points=plan.mode==='points' ? pointRecorder(plan,makeProbe,validLabel) : null;
    const probe=!points && plan.probe ? makeProbe(plan.probe) : null;
    if (probe) for (const row of [entry,...stats]) Object.assign(row,{
        samples:Object.create(null), sampleOther:0, probeErrors:0, probeSkipped:0, probePartial:0
    });
    function entered(readArgs) {
        entry.count++;
        if (probe) {
            try {
                if (!readArgs) entry.probeSkipped++;
                else {
                    const args=readArgs();
                    probe(entry,'entry',Array.prototype.slice.call(args,0,33),undefined,undefined,args.length);
                }
            } catch { entry.probeErrors++; }
        }
        if (depth) return;
        entry.outside++;
        if (++samples>32 || !getSites) { entry.truncated=true; return; }
        try {
            for (const frame of getSites(12).slice(3)) {
                let p = frame.scriptName;
                if (p.startsWith('file:')) p=fileURLToPath(p);
                if (!path.isAbsolute(p)) continue;
                const rel=path.relative(plan.root,p).split(path.sep).join('/');
                if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes('node_modules/')) continue;
                const key=rel+':'+frame.lineNumber;
                if (entry.frames.length<8 && key.length<=512) { if (!entry.frames.includes(key)) entry.frames.push(key); }
                else entry.truncated=true;
                break;
            }
        } catch { entry.truncated=true; }
    }
    Object.defineProperty(globalThis, plan.key, { value(id, fn, ...args) {
        if (points) return points.tap(id,fn);
        if (id===-1) { originals.add(fn); known=true; return; }
        if (id===-2) return entered(fn);
        const s=stats[id], before=entry.count;
        const shape=args.slice(0,8).map(type).join(',')+(args.length>8?',...':'');
        s.count++;
        s.other+=bucket(s.shapes,shape,1,8);
        s.identity[!known?'unknown':originals.has(fn)?'matched':'different']++;
        let outcome='throw', result;
        depth++;
        try {
            result=apply(fn,undefined,args);
            outcome=type(result);
            return result;
        } finally {
            depth--;
            const n=entry.count-before;
            s.windows[n>=2?'2+':String(n)]++;
            s.outcomeOther+=bucket(s.outcomes,JSON.stringify([args.length,shape,outcome]));
            if (probe) probe(s,'call',args,result,outcome==='throw');
        }
    }});
    registerHooks({ load(url, context, next) {
        const result = next(url, context);
        if (!url.startsWith('file:')) return result;
        const f = files.get(fileURLToPath(url));
        if (!f) return result;
        try {
            if ((result.format != null && result.format !== 'commonjs' && !(points && result.format==='module')) || result.source == null)
                throw Error(points?'expected JS source':'expected CommonJS source');
            const raw = Buffer.from(result.source);
            if (createHash('sha256').update(raw).digest('hex') !== f.version) throw Error('stale source');
            const chunks = [], edits=points ? pointEdits(f.points,plan.key) : [];
            if (f.entry) {
                edits.push([f.entry.register,f.entry.register,`;${plan.key}(-1,${f.entry.name});`],
                    [f.entry.enter,f.entry.enter,`;${plan.key}(-2${plan.probe && f.entry.argsSafe ? ",()=>arguments" : ""});`]);
            }
            for (const {start,end,callee,id} of f.sites) {
                const head = raw.subarray(start, Math.min(end,start+callee.length+256)).toString();
                const prefix = /^([\w$]+)(\s*)\(/.exec(head);
                if (!prefix || prefix[1]!==callee || raw[end-1]!==41) throw Error('unsupported call syntax');
                edits.push([start,start+Buffer.byteLength(prefix[0]),`${plan.key}${prefix[2]}(${id},${callee},`]);
            }
            let pos=0;
            for (const [a,b,str] of edits.sort((x,y)=>x[0]-y[0])) {
                if (a<pos) throw Error('overlapping instrumentation');
                chunks.push(raw.subarray(pos,a),Buffer.from(str));
                pos=b;
            }
            loaded.add(f.path);
            if (!chunks.length) return result;
            chunks.push(raw.subarray(pos));
            return {...result, source:Buffer.concat(chunks).toString('utf8')};
        } catch (err) { failed = true; throw Error('Bash observe: ' + f.path + ': ' + err.message); }
    }});
    const index=plan.tests.indexOf(path.resolve(process.argv[1]));
    process.on('exit', () => fs.writeFileSync(path.join(dir,`trace-${index}.json`), JSON.stringify({loaded:[...loaded], stats, failed, entry, depth,points:points?.receipt()}), {flag:'wx',mode:0o600}));
}

async function collect(dir, plan) {
    const target=plan.files[0], loaded=new Set(), valid=n=>Number.isSafeInteger(n)&&n>=0;
    const entry={count:0,outside:0,frames:[],truncated:false};
    const rows=plan.files.flatMap(f=>f.sites.map(c=>({id:c.id,path:f.path,line:c.line,start:c.start,end:c.end,
        count:0,shapes:{},other:0,identity:{matched:0,different:0,unknown:0},windows:{0:0,1:0,'2+':0},outcomes:{},outcomeOther:0})));
    function merge(dest,src,overflow,total,limit,ok) {
        const pairs=Object.entries(src);
        check(valid(overflow) && pairs.length<=limit && pairs.every(([k,n])=>valid(n)&&ok(k)) &&
            pairs.reduce((a,[,n])=>a+n,overflow)===total,'invalid counters');
        for (const [k,n] of pairs) overflow+=bucket(dest,k,n,limit);
        return overflow;
    }
    const shapeOK=k=>typeof k==='string' && k.length<=90 && /^[a-z,.]*$/.test(k);
    for (let i=0;i<plan.tests.length;i++) {
        const file=path.join(dir,`trace-${i}.json`), stat=await fs.lstat(file);
        check(stat.isFile() && stat.size<=1024*1024,'invalid trace file');
        const r=JSON.parse(await fs.readFile(file,'utf8'));
        check(r.failed===false && r.depth===0 && Array.isArray(r.loaded) && r.stats?.length===plan.count,'incomplete trace');
        for (const p of r.loaded) loaded.add(p);
        const e=r.entry;
        check(valid(e.count)&&valid(e.outside)&&e.outside<=e.count&&Array.isArray(e.frames)&&e.frames.length<=8,'invalid entry');
        entry.count+=e.count; entry.outside+=e.outside; entry.truncated ||= !!e.truncated;
        for (const frame of e.frames) {
            check(typeof frame==='string' && frame.length<=512 && !/^(?:[./\\]|[a-z]:)/i.test(frame),'invalid frame');
            if (entry.frames.includes(frame)) continue;
            if (entry.frames.length<8) entry.frames.push(frame); else entry.truncated=true;
        }
        if (plan.probe) for (const dest of [entry,...rows]) {
            const src=dest===entry?e:r.stats[dest.id];
            if (!dest.samples) Object.assign(dest,{samples:Object.create(null),sampleOther:0,probeErrors:0,probeSkipped:0,probePartial:0});
            for (const key of ['probeErrors','probeSkipped','probePartial']) {
                check(valid(src[key]) && src[key]<=src.count,'invalid probe counter');
                dest[key]+=src[key];
            }
            dest.sampleOther+=merge(dest.samples,src.samples,src.sampleOther,src.count-src.probeErrors-src.probeSkipped,16,k=>{
                const tag=JSON.parse(k);
                return validLabel(tag) && JSON.stringify(tag)===k;
            });
        }
        for (const s of rows) {
            const t=r.stats[s.id];
            check(valid(t.count),'invalid count');
            s.count+=t.count;
            s.other+=merge(s.shapes,t.shapes,t.other,t.count,8,shapeOK);
            s.outcomeOther+=merge(s.outcomes,t.outcomes,t.outcomeOther,t.count,16,k=>{
                const a=JSON.parse(k);
                return Array.isArray(a)&&a.length===3&&valid(a[0])&&shapeOK(a[1])&&shapeOK(a[2])&&JSON.stringify(a)===k;
            });
            for (const key of ['identity','windows']) merge(s[key],t[key],0,t.count,3,k=>Object.hasOwn(s[key],k));
        }
    }
    if (plan.probe) for (const row of [entry,...rows]) {
        row.samples=Object.entries(row.samples).map(([k,count])=>({label:JSON.parse(k),count}));
    }
    const targetLoaded=loaded.has(target.path), available=!!target.entry&&targetLoaded;
    const sites=rows.map(({id,outcomes,windows,...s})=>({...s,loaded:loaded.has(s.path),windows:available?windows:null,
        outcomes:Object.entries(outcomes).map(([k,count])=>{const [argc,shape,outcome]=JSON.parse(k);return {argc,shape,outcome,count};})}));
    return {status:'recorded',target:plan.target,targetLoaded,workers:plan.tests.length,
        entry:available?{status:'recorded',...entry}:{status:'unavailable',reason:target.entry?'not-loaded':'unsupported-definition-or-parser'},
        coverage:plan.coverage,skipped:plan.skipped,hit:sites.filter(s=>s.count).length,sites,
        versions:Object.fromEntries(plan.files.map(f=>[f.path,f.version]))};
}

async function runObserved(options, run) {
    const {probe}=options;
    let program;
    if (probe!==undefined) {
        check(typeof probe==='string' && probe.trim() && Buffer.byteLength(probe)<=4096,'expected probe function (1..4096 bytes)');
        let ast;
        try {
            ast=require('@babel/parser').parseExpression(probe);
            program='('+probe+'\n)((function restore(x){'+
                'if(x==="u".repeat(257))return undefined;'+
                'if(typeof x==="string"&&x.length>=258)return [-0,NaN,Infinity,-Infinity][x.length-258];'+
                'if(x && typeof x==="object")for(const k of Object.keys(x))x[k]=restore(x[k]);'+
                'return x;})(JSON.parse(input)))';
            new (require('node:vm').Script)('"use strict"; '+program); // compile only
        } catch { check(false,'invalid probe syntax or parser unavailable'); }
        check(['ArrowFunctionExpression','FunctionExpression'].includes(ast.type),'expected probe function');
        const stack=[ast];
        while (stack.length) {
            const node=stack.pop();
            check(!node.async && !node.generator && !['Import','ImportExpression'].includes(node.type),'synchronous probe only');
            for (const value of Object.values(node)) if (value && typeof value==='object') stack.push(value);
        }
    }
    const plan = await planFor(options);
    const points=plan.mode==='points';
    if (program) {
        plan.probe=points ? pointProgram(program) : '"use strict"; '+program;
        new (require('node:vm').Script)(plan.probe);
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(),'pf-observe-'));
    try {
        const hook = path.join(dir,'observe.cjs');
        const helpers=[bucket,...(program||points?[validLabel,makeProbe]:[]),...(points?[pointRecorder,pointEdits]:[])].map(fn=>fn.toString()).join('\n');
        await fs.writeFile(hook, helpers+'\n('+preload.toString()+')('+JSON.stringify(plan)+', __dirname);', {mode:0o600, flag:'wx'});
        const quoted = "'" + hook.split(path.sep).join('/').replaceAll("'", "'\\''") + "'";
        const value = await run(options.script.replace(/^node /, () => `unset NODE_TEST_CONTEXT; node --require ${quoted} `));
        let observation;
        try {
            check(value.status === 'exited' && !value.signal, 'execution interrupted');
            observation = points ? await collectPoints(dir,plan,validLabel) : await collect(dir,plan);
        } catch { observation = {status:'unavailable', target:plan.target}; }
        return {...value, observation};
    } finally { await fs.rm(dir,{recursive:true,force:true,maxRetries:3}); }
}
function formatObservation(obs) {
    if (obs.status !== 'recorded') return '[observe] unavailable · no usable trace';
    if (obs.mode==='points') {
        const report=[`[observe points] ${obs.hit}/${obs.sites.length} produced values · targetLoaded=${obs.targetLoaded} · incomplete=${obs.incomplete}`];
        for (const s of obs.sites) report.push(`#${s.id} L${s.line} [${s.start},${s.end}) ${s.kind} `+
            (s.loaded?`values=${s.count} truthy=${s.truthy}`:'not loaded'));
        for (const {windows,...summary} of obs.traces) {
            report.push(JSON.stringify(summary));
            for (const w of windows) {
                const line=JSON.stringify(w);
                if (Buffer.byteLength(report.join('\n'))+Buffer.byteLength(line)>8000)
                    return report.concat('… truncated; see details.observation.traces').join('\n');
                report.push(line);
            }
        }
        return report.join('\n');
    }
    const lines = [`[observe] ${obs.hit}/${obs.sites.length} hit · targetLoaded=${obs.targetLoaded} · static=${obs.coverage} · skipped=${obs.skipped}`];
    lines.push('entry='+JSON.stringify(obs.entry));
    let bytes = Buffer.byteLength(lines.join('\n'));
    for (const s of obs.sites) {
        const row = `${JSON.stringify(s.path)}:${s.line}@${s.start} ` + (!s.loaded ? 'not loaded' :
            `x${s.count} ${JSON.stringify(s.shapes)} outcomes=${JSON.stringify(s.outcomes)} other=${s.outcomeOther} identity=${JSON.stringify(s.identity)} windows=${JSON.stringify(s.windows)}` + (s.samples ? ` samples=${JSON.stringify(s.samples)} overflow=${s.sampleOther} errors=${s.probeErrors} skipped=${s.probeSkipped} partial=${s.probePartial}` : ''));
        if ((bytes += Buffer.byteLength(row) + 1) > 8192) { lines.push('… truncated; see details.observation.sites'); break; }
        lines.push(row);
    }
    return lines.join('\n');
}
module.exports = {runObserved, formatObservation};
