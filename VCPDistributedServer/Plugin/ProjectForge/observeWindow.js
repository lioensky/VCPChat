'use strict';

// Point probes run only inside trusted tests, with the same detached input as call probes.
// Return primitive JSON across the VM boundary, never inspect getters or a proxy outside the timeout.
function pointProgram(program) {
    return `"use strict";let shouldFire;
        (function(v){
            const object = v !== null && typeof v === 'object';
            const key = object ? v.key : 0, label = object ? v.label : v;
            const trigger = object ? v.trigger : true;
            if (typeof trigger==='function') shouldFire=trigger;
            else if (trigger!==undefined && typeof trigger!=='boolean') throw 0;
            for(const x of [key,label]) if (Object.is(x,-0) || !(typeof x==='boolean'||Number.isFinite(x)||
                (typeof x==='string' && x.length<=64))) throw 0;
            return JSON.stringify([key,label,shouldFire ? null : trigger===true]);
        })(${program})`;
}

// Copied verbatim to the preload. A fresh context per measurement, bounded history per key.
function pointRecorder(plan,makeProbe,validLabel) {
    const vm = require('node:vm');
    const {before,after,keys,limit} = plan.window;
    const rows = plan.files[0].points.map(()=>({count:0,truthy:0}));
    const r = {rows,total:0,accepted:0,partial:0,skipped:0,errors:0,overflow:0,fires:0,suppressed:0,windows:[]};
    const groups = new Map();

    function measure(script,input,id) {
        const ctx = vm.createContext({input,Promise:undefined},{microtaskMode:'afterEvaluate',codeGeneration:{strings:false,wasm:false}});
        const opts = {timeout:25,displayErrors:false};
        const out = script.runInContext(ctx,opts);
        if (typeof out!=='string'||out.length>1024) throw 0;
        const data=JSON.parse(out);
        if (!Array.isArray(data)||data.length!==3) throw 0;
        const [key,label,trigger]=data;
        if (!validLabel(key)||!validLabel(label)) throw 0;
        let g=groups.get(key);
        if (!g) {
            if (groups.size>=keys) { r.overflow++; return; }
            groups.set(key,g={history:[],pending:[]});
        }
        let fire=trigger;
        if (trigger===null) {
            const predicate=new vm.Script(`shouldFire(${JSON.stringify(g.history)})`);
            fire=predicate.runInContext(ctx,opts);
        }
        if (typeof fire!=='boolean') throw 0;
        const event={seq:r.total,id,label};
        r.accepted++;
        g.pending=g.pending.filter(w=>{w.after.push(event);return w.after.length<after;});
        if (fire) {
            r.fires++;
            if (r.windows.length<limit) {
                const w={key,before:g.history.slice(),event,after:[]};
                r.windows.push(w);
                if (after) g.pending.push(w);
            } else r.suppressed++;
        }
        if (before) {
            if (g.history.length===before) g.history.shift();
            g.history.push(event);
        }
    }
    const probe=plan.probe ? makeProbe(plan.probe,measure) : null;
    const counts={probeSkipped:0,probePartial:0,probeErrors:0};
    function tap(id,value) {
        rows[id].count++;
        if (value) rows[id].truthy++;
        r.total++;
        if (probe) {
            const gaps=counts.probeSkipped+counts.probePartial+counts.probeErrors;
            probe(counts,'point',[],value,undefined,0,id);
            if (gaps!==counts.probeSkipped+counts.probePartial+counts.probeErrors) groups.clear();
        }
        return value;
    }
    return {tap,receipt:()=>({...r,skipped:counts.probeSkipped,partial:counts.probePartial,errors:counts.probeErrors})};
}

async function collectPoints(dir,plan,validLabel) {
    const fs=require('node:fs/promises'), path=require('node:path');
    const target=plan.files[0], workers=[], w=plan.window;
    const sites=target.points.map(p=>({...p,path:target.path,count:0,truthy:0,loaded:false}));
    const nat=n=>Number.isSafeInteger(n)&&n>=0;
    function ensure(ok) { if (!ok) throw Error('invalid point receipt'); }
    for(let index=0;index<plan.tests.length;index++) {
        const file=path.join(dir,`trace-${index}.json`), st=await fs.lstat(file);
        ensure(st.isFile()&&st.size<=256*1024);
        const {failed,loaded,points:r}=JSON.parse(await fs.readFile(file,'utf8'));
        ensure(failed===false && Array.isArray(loaded) && loaded.length<=1 && (!loaded.length||loaded[0]===target.path));
        const active=loaded.length===1;
        const {total,accepted,partial,skipped,errors,overflow,fires,suppressed}=r;
        ensure([total,accepted,partial,skipped,errors,overflow,fires,suppressed].every(nat) && (active||!total));
        ensure(accepted+partial+errors+overflow<=1024 && fires<=accepted &&
            accepted+partial+skipped+errors+overflow===(plan.probe?total:0));
        ensure(Array.isArray(r.rows)&&r.rows.length===sites.length && Array.isArray(r.windows)&&
            r.windows.length===Math.min(fires,w.limit)&&suppressed===fires-r.windows.length);
        let sum=0;
        const counts=r.rows.map(({count,truthy},id)=>{
            ensure(nat(count)&&nat(truthy)&&truthy<=count);
            sum+=count;
            const site=sites[id];
            site.loaded ||= active; site.count+=count; site.truthy+=truthy;
            ensure(nat(sum)&&nat(site.count));
            return count;
        });
        ensure(sum===total);
        const seen=new Map(), perPoint=counts.map(()=>0);
        let previous=0;
        const windows=r.windows.map(({key,before,event,after})=>{
            ensure(validLabel(key)&&Array.isArray(before)&&before.length<=w.before&&Array.isArray(after)&&after.length<=w.after);
            let last=0;
            function read({seq,id,label}) {
                ensure(nat(seq)&&seq>last&&seq<=Math.min(total,1024)&&nat(id)&&counts[id]>0&&validLabel(label));
                const prior=seen.get(seq);
                if (prior) ensure(prior.key===key && prior.id===id && prior.label===label);
                else {
                    seen.set(seq,{key,id,label});
                    ensure(++perPoint[id]<=counts[id] && seen.size<=accepted);
                }
                last=seq;
                return {seq,id,label};
            }
            const out={key,before:before.map(read),event:read(event),after:after.map(read),
                shortBefore:before.length<w.before,shortAfter:after.length<w.after};
            ensure(event.seq>previous); previous=event.seq;
            return out;
        });
        const incomplete=!active||!!(partial||skipped||errors||overflow||suppressed)||windows.some(x=>x.shortBefore||x.shortAfter);
        workers.push({index,loaded:active,counts,total,accepted,partial,skipped,errors,overflow,fires,suppressed,windows,incomplete});
    }
    return {status:'recorded',mode:'points',target:plan.target,targetLoaded:sites[0].loaded,versions:{[target.path]:target.version},
        coverage:'selected-values',hit:sites.filter(x=>x.count).length,sites,workers:workers.length,probe:!!plan.probe,
        window:plan.window,traces:workers,incomplete:workers.some(x=>x.incomplete)};
}
module.exports={pointProgram,pointRecorder,collectPoints};
