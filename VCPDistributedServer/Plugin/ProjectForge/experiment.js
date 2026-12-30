'use strict';
// Trusted project execution only. A private source copy is not an OS sandbox.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {runProcess,OUTPUT_LIMIT} = require('./evalProcess');
const {scrubbedParentEnv} = require('./bashRunner');
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const validHash = h => typeof h === 'string' && /^[a-f0-9]{64}$/.test(h);
function check(ok,msg) { if (!ok) throw Error('Bash experiment: '+msg); }
function fields(v,names) {
    return v && typeof v==='object' && !Array.isArray(v) && Object.keys(v).every(k=>names.includes(k));
}
function relative(s) {
    check(typeof s==='string' && s.length<=384 && !/[\p{C}\p{Zl}\p{Zp}<>:"\\|?*]/u.test(s) &&
        s.split('/').every(p=>p && p.trim()===p && !p.endsWith('.') &&
            !/^(?:@|\.git$|__pycache__$|(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$))/i.test(p)) &&
        !/\.py[co]$/i.test(s),'invalid relative file');
    return s;
}
function select(spec,previews,candidates) {
    check(fields(spec,['entry','files','args']),'return {entry,files?,args?}');
    const {entry,files=[],args=[]}=spec;
    check(/\.(?:[cm]?js|py|rs)$/.test(relative(entry)),'unsupported entry');
    check(Array.isArray(args) && args.length<=32 && args.every(v=>typeof v==='string' && !v.includes('\0') && Buffer.byteLength(v)<=512),'invalid args');
    check(Array.isArray(files) && previews.length && candidates.size===previews.length && files.length+previews.length<=32,'file limit or candidate mismatch');
    const records=[],names=new Set();
    const add=(name,before,after,bytes)=>{
        relative(name);
        check(!names.has(name.toLowerCase()) && validHash(before) && validHash(after),'duplicate file or missing hash');
        names.add(name.toLowerCase()); records.push({name,before,after,bytes});
    };
    for (const {filePath,beforeHash,afterHash} of previews) {
        const c=candidates.get(filePath);
        check(c && Buffer.isBuffer(c.bytes) && hash(c.bytes)===afterHash && beforeHash!==afterHash,'unchanged or unverified candidate');
        add(filePath,beforeHash,afterHash,c.bytes);
    }
    for (const f of files) {
        check(fields(f,['path','sha256']),'expected {path,sha256}');
        add(f.path,f.sha256,f.sha256);
    }
    check(records.some(r=>r.name===entry),'entry must be a candidate or an explicit versioned file');
    return {entry,args,records};
}

// Read no more than the declared size, even if the file grows during capture.
async function regular(name,limit) {
    const st=await fs.lstat(name);
    check(st.isFile() && st.size<=limit && st.nlink===1 && await fs.realpath(name)===name,'linked, nonregular or oversized file');
    const h=await fs.open(name,'r');
    try {
        const now=await h.stat();
        check(now.isFile() && st.ino===now.ino && st.dev===now.dev && st.size===now.size,'file changed');
        const b=Buffer.alloc(st.size+1);
        let used=0;
        while (used<b.length) {
            const {bytesRead}=await h.read(b,used,b.length-used,null);
            if (!bytesRead) break;
            used+=bytesRead;
        }
        check(used===st.size,'file changed size');
        return b.subarray(0,used);
    } finally { await h.close(); }
}
async function materialize(root,cwd,records,resolve) {
    const base=await fs.realpath(root);
    let remaining=8*1024*1024;
    for (const {name,before,bytes} of records) {
        check(resolve(name)===name,'path mismatch');
        const src=await regular(path.join(base,name),Math.min(remaining,2*1024*1024));
        check(hash(src)===before,'stale source: '+name);
        const buf=bytes??src;
        remaining-=Math.max(src.length,buf.length);
        check(remaining>=0 && buf.length<=2*1024*1024,'copy budget exceeded');
        const dest=path.join(cwd,name);
        await fs.mkdir(path.dirname(dest),{recursive:true});
        await fs.writeFile(dest,buf,{flag:'wx',mode:0o600});
    }
}
async function verify(cwd,records) {
    for(const {name,after} of records) check(hash(await regular(path.join(cwd,name),2*1024*1024))===after,'copy drift: '+name);
}

// One envelope, not stdout, not a trusted source of locations, hashes or exit status.
function measurement(wire) {
    if (!wire || !wire.bytes) return {status:'missing'};
    if (wire.truncated || wire.bytes>65536) return {status:'limit'};
    try {
        if (wire.text.includes('\ufffd')) throw 0;
        const v=JSON.parse(wire.text);
        if (!fields(v,['rows','complete']) || typeof v.complete!=='boolean' || !Array.isArray(v.rows) || v.rows.length>1024) throw 0;
        let layer=v.rows;
        for(let d=0;layer.length;d++) {
            if (d>=12) throw 0;
            const next=[];
            for (const x of layer) {
                if (typeof x==='number' && !Number.isFinite(x)) throw 0;
                if (x && typeof x==='object') for (const val of Object.values(x)) next.push(val);
            }
            layer=next;
        }
        return {status:v.complete?'reported':'partial',rows:v.rows};
    } catch { return {status:'invalid'}; }
}
async function rustWire(name) {
    try {
        const stat=await fs.lstat(name);
        if(stat.size>65536) return {status:'limit'};
        const b=await regular(name,65536);
        return measurement({bytes:b.length,text:b.toString()});
    } catch(e) {return {status:e.code==='ENOENT'?'missing':'invalid'};}
}
async function tool(name,env) {
    const dirs=Object.entries(env).find(([k])=>k.toUpperCase()==='PATH')?.[1] || '';
    for(const dir of dirs.split(path.delimiter)) {
        if (!path.isAbsolute(dir)) continue;
        const file=path.join(dir,name+(process.platform==='win32'?'.exe':''));
        try { if ((await fs.stat(file)).isFile()) return file; } catch { /* absent */ }
    }
    throw Error('Bash experiment: runtime unavailable: '+name);
}
async function execute({root,resolve,spec,previews,candidates,deadline,signal,maxBytes=OUTPUT_LIMIT}) {
    const {entry,args,records}=select(spec,previews,candidates);
    check(Number.isInteger(maxBytes)&&maxBytes>0&&maxBytes<=1024*1024,'invalid maxBytes');
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),'pf-experiment-'));
    try {
        const base=await fs.realpath(dir), cwd=path.join(base,'src');
        await fs.mkdir(cwd);
        await materialize(root,cwd,records,resolve);
        const env=scrubbedParentEnv();
        for (const k of Object.keys(env)) if (/^(PYTHON|NODE_COMPILE_CACHE|PF_RESULT_PATH)/i.test(k)) delete env[k];
        const run=(exe,argv,resultChannel=false)=>{
            signal?.throwIfAborted();
            const timeoutMs=Math.ceil(deadline-performance.now());
            check(timeoutMs>0,'deadline expired before launch');
            return runProcess(exe,argv,{cwd,env,signal,maxBytes,timeoutMs,stdin:'ignore',resultChannel});
        };
        const rust=entry.endsWith('.rs'), py=entry.endsWith('.py');
        const main=path.join(cwd,entry);
        const runtime=rust?'rustc':py?'python':'node';
        let exe=await tool(runtime,env), argv=[main,...args];
        const versions=Object.fromEntries(records.map(r=>[r.name,r.before]));
        const copies=Object.fromEntries(records.map(r=>[r.name,r.after]));
        const sites=previews.flatMap(p=>candidates.get(p.filePath).sites);
        const observation={mode:'experiment',status:'recorded',versions,copies,sites,entry,runtime,
            measurement:{status:'missing'},phase:rust?'build':'run',scope:'copy-verified-not-coverage'};
        const finish=proc=>{
            delete proc.result; // Never relay the raw channel, including malformed envelopes.
            observation.execution={status:proc.status,exitCode:proc.exitCode,signal:proc.signal};
            return {...proc,observation};
        };
        await verify(cwd,records);
        if (rust) {
            const bin=path.join(base,process.platform==='win32'?'trial.exe':'trial');
            const build=await run(exe,['--edition=2021','--crate-name','trial',main,'-o',bin]);
            if (build.status!=='exited'||build.exitCode!==0||build.signal) return finish(build);
            observation.buildMs=build.durationMs;
            await verify(cwd,records);
            observation.artifact=hash(await regular(bin,64*1024*1024));
            env.PF_RESULT_PATH=path.join(base,'measurement.json');
            exe=bin; argv=args; observation.phase='run';
        } else if (py) {
            // -B alone still reads stale timestamp caches. Only expose the copied entry's siblings.
            argv=['-I','-S','-B','-X','pycache_prefix='+path.join(base,'cache'),'-c',
                'import runpy,sys,os;sys.argv.pop(0);sys.path.insert(0,os.path.dirname(sys.argv[0]));runpy.run_path(sys.argv[0],run_name="__main__")',main,...args];
        }
        const proc=await run(exe,argv,!rust);
        observation.measurement=rust?await rustWire(env.PF_RESULT_PATH):measurement(proc.result);
        observation.copyAfter='matched';
        try { await verify(cwd,records); } catch { observation.copyAfter='changed-or-unavailable'; }
        return finish(proc);
    } finally { await fs.rm(dir,{recursive:true,force:true,maxRetries:3}); }
}
async function runExperiment({args,ctx,maid,indexer,limits,signal,deps,deadline}) {
    check(args.script==='#pf-experiment' && args.cmd===undefined && (args.workdir===undefined||args.workdir==='.') &&
        ['commit','observe','probe','scope','capsuleid'].every(k=>args[k]===undefined),'use script=#pf-experiment only; no observe, probe, commit, capsule or scope');
    const code=args.experiment;
    check(typeof code==='string' && code.trim() && Buffer.byteLength(code)<=65536,'expected experiment JS body');
    const candidates=new Map(),root=ctx.rootInfo.root;
    let plan;
    const spec=await require('./queryRunner').runQuery({root,indexer,limits,signal,code,
        timeoutMs:Math.min(10000,Math.ceil(deadline-performance.now())),
        onStagedPlan:value=>{plan=value;},
        captureCandidate:(name,bytes,sites)=>{
            check(!candidates.has(name) && candidates.size<32 && bytes.length<=2*1024*1024,'candidate budget');
            candidates.set(name,{bytes,sites});
        }});
    check(plan?.byteVerified===true && plan.count>0 && candidates.size===plan.plan.length,'only staged AST nodes are supported');
    signal?.throwIfAborted();
    const prep=await require('./editPlan').prepareEditPlan(deps,{ctx,plan,maid,reason:'Bash experiment dryRun'});
    check(prep.ok,prep.error);
    return execute({root,resolve:name=>deps.fileOf(ctx,name,{write:true}).rel,spec,previews:prep.prepared.previews,
        candidates,deadline,signal,maxBytes:args.maxbytes===undefined?undefined:Number(args.maxbytes)});
}
function formatExperiment(o,withRows) {
    const m=o.measurement, rows=withRows&&m.rows?JSON.stringify(m.rows):'';
    const note=`[experiment] ${o.phase} ${o.entry} · ${o.runtime} · copyAfter=${o.copyAfter??'not-run'} · ${o.scope} · measurement=${m.status} rows=${m.rows?.length??'-'}`;
    return rows ? note+'\n'+(Buffer.byteLength(rows)>8192?'… see details.observation.measurement.rows':rows) : note;
}
module.exports={runExperiment,formatExperiment,execute,select,measurement};
