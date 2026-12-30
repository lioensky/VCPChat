'use strict';

// Trace discovers candidates. Only a re-read, bounded AST can supply a byte anchor.
const {createHash} = require('node:crypto');
const {extractQueryBridge} = require('./linkGraph');
const forward=require('./queryForward');
const domainPath=p=>/(?:^|\/)preloads\/api\/[^/]+\.js$/.test(p);
const corePath=p=>/(?:^|\/)preloads\/core\/(?:define|registry|expose)\.js$/.test(p);
const testPath=p=>/(?:^|\/)(?:__tests__|tests?|spec|fixtures?)\/|(?:^|\/)(?:test-|smoke-)|[.-](?:test|spec|smoke)\.[cm]?[jt]sx?$/i.test(p);
const id = n => n?.type === 'Identifier' ? n.name : null;
const str = n => n?.type === 'StringLiteral' ? n.value : null;
const key = n => n && !n.computed ? id(n.key) || str(n.key) : null;
const member = n => n?.type === 'MemberExpression' && !n.computed ? id(n.property) : null;
function each(root, visit) {
    const stack = [[root,null]];
    while (stack.length) {
        const [n,parent] = stack.pop();
        if (!n?.type) continue;
        visit(n,parent);
        for (const [k,v] of Object.entries(n)) {
            if (k.endsWith('Comments') || k === 'comments') continue;
            if (Array.isArray(v)) { for (const c of v) if (c?.type) stack.push([c,n]); }
            else if (v?.type) stack.push([v,n]);
        }
    }
}
function parseFile(path, raw, project) {
    const src = raw.toString('utf8');
    const program = require('@babel/parser').parse(src,{sourceType:'unambiguous',plugins:[/\.[cm]?tsx?$/.test(path)?'typescript':null,/\.[jt]sx?$/.test(path)?'jsx':null].filter(Boolean)}).program;
    const version = createHash('sha256').update(raw).digest('hex');
    const offsets = new Uint32Array(src.length+1);
    for (let i=0,b=0;i<src.length;) {
        const cp=src.codePointAt(i); b+=cp<128?1:cp<2048?2:cp<65536?3:4;
        i+=cp>65535?2:1; offsets[i]=b;
    }
    const span = n => ({start:offsets[n.start],end:offsets[n.end],line:n.loc.start.line});
    const point = n => ({path,version,...span(n)});
    if(project)return project(program,point,each);
    const desc=(domainPath(path)||corePath(path))?forward.describe(program,point,each):null;
    const windows=[], calls=[], exposures=[], declarations=desc?forward.declarations(desc,point):[], handlers=[], parents=new WeakMap();
    const byName=new Map(), constants=new Map();
    const globalOf = n => ['window','globalThis'].includes(id(n?.object)) ? member(n) : null;
    // One immutable binding is a candidate only. Rust verifies the receiver at the use site.
    const initializer = ref => {
        const decl=constants.get(id(ref));
        if (!decl || decl.end>ref.start) return null;
        const block=parents.get(parents.get(decl));
        return ['Program','BlockStatement'].includes(block?.type) && ref.end<=block.end ? decl.init : null;
    };
    const exposedObject = ref => {
        if (ref?.type==='ObjectExpression') return ref;
        const value=id(ref)?initializer(ref):ref;
        if (value?.type==='CallExpression' && id(value.callee.object)==='Object' && member(value.callee)==='freeze' &&
            value.arguments.length===1 && value.arguments[0].type==='ObjectExpression') return value.arguments[0];
        return null;
    };
    each(program,(n,p)=>{
        parents.set(n,p);
        if(n.type==='Program'||n.type==='BlockStatement') windows.push(...forward.windowPair(n,path,point));
        if (n.type==='VariableDeclarator' && id(n.id)) {
            const name=id(n.id);
            constants.set(name,p.kind==='const' && !constants.has(name) ? n : null);
        }
        if (!member(n) || !id(n.object)) return;
        const name=id(n.object);
        if (!byName.has(name)) byName.set(name,[]);
        byName.get(name).push(n);
    });
    for (const refs of byName.values()) refs.sort((a,b)=>a.start-b.start);
    const fieldReads = n => {
        let v=parents.get(n);
        if (v?.type==='AwaitExpression') v=parents.get(v);
        if (v?.type!=='VariableDeclarator'||!id(v.id)) return [];
        const refs=[],list=byName.get(id(v.id))||[],scope=parents.get(parents.get(v));
        let lo=0,hi=list.length;
        while (lo<hi) { const m=(lo+hi)>>1; if (list[m].start<=v.end) lo=m+1; else hi=m; }
        for (let i=lo;i<list.length && refs.length<32;i++) {
            const x=list[i];
            if (!scope || x.end>scope.end) break;
            refs.push({...span(x),field:member(x),offset:offsets[x.property.start]});
        }
        return refs;
    };
    each(program,(n,p)=>{
        if (n.type!=='CallExpression') return;
        const cal=n.callee, method=member(cal), obj=id(cal.object), [first,second]=n.arguments;
        const channel=str(first);
        if (obj==='ipcMain' && method==='handle' && channel) {
            const fn=['FunctionExpression','ArrowFunctionExpression'].includes(second?.type) && !second.generator ? second : null;
            handlers.push({...point(n),channel,callback:fn?span(fn):null,params:fn?fn.params.map(x=>({...span(x),name:id(x)})):[],
                mapping:fn && fn.params.every((v,i)=>id(v) || (i>0 && v.type==='AssignmentPattern' && id(v.left))) && n.arguments.length===2?'event-first':'unsupported'});
        }
        const exposed=obj==='contextBridge' && method==='exposeInMainWorld' && channel && n.arguments.length===2 &&
            (!id(second) || parents.get(p)===program) && exposedObject(second);
        if (exposed) {
            for (const prop of exposed.properties) {
                const api=key(prop), f=prop.value;
                if (!api || !f?.body) continue;
                each(f.body,x=>{
                    if (x.type!=='CallExpression'||member(x.callee)!=='invoke'||id(x.callee.object)!=='ipcRenderer'||!str(x.arguments[0])) return;
                    const args=x.arguments.slice(1), names=f.params.map(id);
                    const {order,rest}=f.type==='ArrowFunctionExpression' && f.body===x && exposed.properties.every(key) && exposed.properties.filter(a=>key(a)===api).length===1 ? forward.routeSlots(f,args):{};
                    exposures.push({...point(x),channel:str(x.arguments[0]),api,global:channel,slots:names,order:order||null,rest,mapping:order?(rest!==undefined?'rest':order.length===names.length&&order.every((v,i)=>v===i)?'positional':'fixed'):'transform'});
                });
            }
        }
        if (id(cal)==='invoke' && channel && p?.type==='ObjectProperty' && key(p) && !declarations.some(d=>d.start===offsets[n.start])) {
            const slots=n.arguments.slice(1).map(str);
            declarations.push({...point(n),channel,api:key(p),slots,mapping:slots.every(x=>x!==null)?'declared-positional':'transform'});
        }
        const direct=obj==='ipcRenderer' && method==='invoke' && channel;
        const global=cal.type==='MemberExpression' && (globalOf(cal.object) || (obj && globalOf(initializer(cal.object))));
        if (!direct && !global) return;
        const args=n.arguments.slice(direct?1:0);
        const variants=direct||method?[{name:direct?null:method,when:[]}]:forward.choices(cal.property,point);
        for(const {name,when} of variants) calls.push({...point(n),channel:direct?channel:null,api:name,global:direct?null:global,when,
            args:args.map(span),spread:args.some(a=>a.type==='SpreadElement'),reads:fieldReads(n)});
    });
    return {calls,handlers,exposures,declarations,version,windows,proof:desc?.proof};
}

function createBridgeReader({read,graph,find}) {
    // A query-local Buffer belongs to a checked version; cache projected facts, not parser trees.
    const parsed=new WeakMap();
    function document(path,raw) {
        const hit=parsed.get(raw);
        if (hit?.path===path) return hit.doc;
        const doc=parseFile(path,raw);
        parsed.set(raw,{path,doc});
        return doc;
    }
    async function forwards(g,routes) {
        const candidates=[], gaps=new Set();
        let scans=0;
        async function project(path,fn) {
            if(!g.files.has(path)||testPath(path))return [];
            if(scans>=24){gaps.add('file-limit');return [];}
            scans++;
            try {
                const rows=parseFile(path,await read(path),fn);
                if(rows.length>8)gaps.add('candidate-limit');
                return rows.slice(0,8);
            }
            catch(e) {
                if(e instanceof SyntaxError){gaps.add('unparsed');return [];}
                if(e.message?.includes('invalid file or size limit:')){gaps.add('size-limit');return [];}
                throw e;
            }
        }
        const eligible=routes.filter(r=>r.support&&r.globals&&r.mapping==='declared-positional');
        if(!eligible.length)gaps.add('no-verified-declaration');
        if(eligible.length>2)gaps.add('route-limit');
        outer:for(const route of eligible.slice(0,2)) {
            const hits=await find(route.api);
            if(hits.meta?.coverage!=='complete')gaps.add('partial-search');
            for(const file of new Set(hits.map(x=>x.path))) {
                if(domainPath(file))continue;
                const rows=await project(file,(p,pt,walk)=>forward.adapters(p,pt,walk,route.api));
                for(const a of rows) for(const path of new Set((g.rdeps.get(file)||[]).map(e=>e.path))) {
                    const wires=await project(path,(p,pt)=>forward.injections(p,pt,path,a,route.globals));
                    for(const wire of wires) {
                        if(!(g.deps.get(path)||[]).some(e=>e.to===wire.consumer.path))continue;
                        const calls=await project(wire.consumer.path,(p,pt,walk)=>forward.businessCalls(p,pt,walk,wire,a.method));
                        for(const c of calls) {
                            if(candidates.length>=8){gaps.add('candidate-limit');break outer;}
                            candidates.push({api:route.api,global:wire.global,method:a.method,route:anchor(route),
                                chain:[wire.create,wire.inject,a.dispatch,a.spread,a.bind],when:[...wire.when,...a.when],
                                order:a.order,...c});
                        }
                    }
                    if(scans>=24){gaps.add('file-limit');break outer;}
                }
            }
        }
        return {coverage:'conditional-syntax',candidates,gaps:[...gaps],scans};
    }
    async function bridge(channel,entry,session,withForwards=false) {
        if (typeof channel!=='string'||!channel.trim()||channel.length>256) throw Error('q.graph.bridge: expected IPC channel');
        const g=session?.g || await graph();
        const facts=extractQueryBridge(g,channel);
        const issues=new Set(), handlers=[], callers=[], routes=[];
        if (g.stats?.truncated) issues.add('graph-truncated');
        const regs=(g.registers.get(channel)||[]).filter(x=>x.method==='handle'||x.method==='handleOnce');
        const sends=(g.directCalls.get(channel)||[]).filter(x=>x.method==='invoke');
        const selected=new Set([...regs,...sends].map(x=>x.path));
        if (entry) selected.add(entry);
        const docs=new Map();
        async function load(path) {
            if (docs.has(path)) return;
            if (docs.size>=96) { issues.add('file-limit'); return; }
            if (session?.docs.has(path)) { docs.set(path,session.docs.get(path)); return; }
            const raw=await read(path);
            try { docs.set(path,document(path,raw)); }
            catch (e) { if (!(e instanceof SyntaxError)) throw e; issues.add('unparsed'); docs.set(path,null); }
        }
        if (!sends.length) for (const path of g.files.keys()) if (domainPath(path)||corePath(path)) selected.add(path);
        for (const path of selected) await load(path);
        for (const doc of docs.values()) if (doc) {
            handlers.push(...doc.handlers.filter(h=>h.channel===channel));
            routes.push(...[...doc.exposures,...doc.declarations].filter(r=>r.channel===channel));
        }
        for (const handler of handlers) handler.test=testPath(handler.path);
        for (const route of routes) if (route.mapping==='declared-positional') {
            const core=route.path.replace(/api\/[^/]+$/, 'core/');
            const d=docs.get(core+'define.js')?.proof, reg=docs.get(core+'registry.js')?.proof?.registry;
            const expose=docs.get(core+'expose.js')?.proof?.expose;
            const globals=route.roles?.map(role=>reg?.roles.find(([k])=>k===role)?.[1]);
            if(globals?.some(global=>[...g.files.values()].some(f=>f.exposes?.some(e=>e.name===global&&(!e.keys?.length||e.keys.includes(route.api))))))continue;
            if (d?.factory && (!route.override||d.roleOverride) && reg && expose && globals?.length && globals.every(Boolean)) {
                route.globals=globals;
                route.support=[d.factory,anchor(reg),expose];
            }
        }
        if (regs.length!==handlers.length || regs.some(r=>!handlers.some(h=>h.path===r.path && h.line===r.line))) issues.add('registration-mismatch');
        if (handlers.length!==1) issues.add(handlers.length?'multiple-handlers':'missing-handler');
        if (handlers.some(h=>!h.callback||h.mapping==='unsupported')) issues.add('handler-shape');
        if (routes.length>32) { issues.add('endpoint-limit'); routes.length=32; }
        if (routes.length) for (const [path,f] of g.files) {
            if (f.bridge?.some(b=>routes.some(r=>r.api===b.name)) ||
                f.globalsUsed?.some(u=>routes.some(r=>r.global===u.name))) await load(path);
        }
        // A second preload can expose the same name to a different window / channel.
        const ambiguous=new Set();
        for (const r of routes) if (r.global) {
            let count=0;
            for (const f of g.files.values()) for (const e of f.exposes||[]) {
                if (e.name===r.global && (!e.keys?.length || e.keys.includes(r.api))) count++;
            }
            if (count!==1) ambiguous.add(r);
        }
        outer: for (const doc of docs.values()) if (doc) for (const c of doc.calls) {
            if (callers.length>128) break outer;
            if (c.channel===channel && !routes.some(r=>r.path===c.path && r.start===c.start)) callers.push({...c,mapping:'direct'});
            if (!c.api) continue;
            for (const r of routes) if (c.api===r.api && (!r.global || r.global===c.global))
                callers.push({...c,channel,route:r,mapping:ambiguous.has(r)?'ambiguous':r.mapping==='declared-positional'&&!r.globals?.includes(c.global)?'unverified-declaration':r.mapping,pages:[...(g.membership?.get(c.path)?.keys()||[])].slice(0,32)});
        }
        if (callers.length>128 || handlers.length>32 || routes.length>32) issues.add('endpoint-limit');
        const windows=[...docs.values()].flatMap(d=>d?.windows||[]);
        for(const c of callers) {
            c.test=testPath(c.path);
            if(c.mapping!=='ambiguous'||c.pages?.length!==1) continue;
            const matches=windows.filter(w=>w.page===c.pages[0] && testPath(w.create.path)===c.test);
            if(matches.length===1 && matches[0].preload===c.route.path && g.membership.get(c.path)?.size===1) c.window=matches[0];
        }
        return {kind:'ipc',channel,coordinates:'raw-utf8',coverage:'static-candidates',dynamic:g.dynamic?.length||0,
            handlers:handlers.slice(0,32),routes:routes.slice(0,32),callers:callers.slice(0,128),issues:[...issues],
            ...(withForwards?{forwards:await forwards(g,routes)}:{}),
            trace:facts.kind==='ipc'&&facts.channel===channel?{pages:facts.pages,apiNames:facts.apiNames}:null};
    }
    const anchor=({path,version,start,end,line})=>({path,version,start,end,line});
    const same=(n,span)=>span && n.start===span.start && n.end===span.end;
    async function follow(base,payload,option,solve) {
        const gap=(reason,extra={})=>({...base,crossings:[],bridgeGap:{reason,...extra}});
        if (base.virtual) return gap('virtual-sources');
        if (base.coordinates!=='raw-utf8'||typeof base.bridgeUsed!=='boolean') return gap('unsupported-indexer');
        const at=base.stop?.at;
        if (!at) return {...base,crossings:[]};
        if (!base.versions?.[at.file]) return gap('missing-version');
        const raw=await read(at.file);
        let doc;
        try { doc=document(at.file,raw); }
        catch(e) { if (e instanceof SyntaxError) return gap('unparsed'); throw e; }
        if (doc.version!==base.versions[at.file]) return gap('stale-source');
        const request=base.stop.reason==='parameter';
        const endpoints=request ? doc.handlers.filter(h=>h.params.some(p=>same(p,at))) :
            doc.calls.filter(c=>base.trace.some(([op,loc])=>op==='eval' && loc.file===at.file && same(c,loc)));
        if (endpoints.length!==1) return gap(endpoints.length?'multiple-endpoints':'no-static-endpoint');
        const point=endpoints[0];
        const session={g:await graph(),docs:new Map([[at.file,doc]])};
        let channel=point.channel;
        if (!channel) {
            // Search only statically exposed globals. Never load the project's preload registry.
            const paths=new Set();
            for (const [path,f] of session.g.files) if (f.exposes?.some(e=>e.name===point.global)) paths.add(path);
            if (paths.size>96) return gap('route-budget');
            const matches=[];
            for (const path of paths) {
                if (!session.docs.has(path)) {
                    const src=await read(path);
                    try { session.docs.set(path,document(path,src)); }
                    catch(e) { if (e instanceof SyntaxError) return gap('unparsed-route',{path}); throw e; }
                }
                for (const r of session.docs.get(path).exposures) if (r.global===point.global && r.api===point.api) matches.push(r);
            }
            if (!matches.length) for(const path of session.g.files.keys()) if(domainPath(path)) {
                if(session.docs.size>=96) return gap('route-budget');
                if(!session.docs.has(path)) {
                    const src=await read(path);
                    try {session.docs.set(path,document(path,src));} catch(e){if(e instanceof SyntaxError)return gap('unparsed-route',{path});throw e;}
                }
                for(const r of session.docs.get(path).declarations) if(r.api===point.api) matches.push(r);
            }
            if (matches.length!==1) return gap(matches.length?'ambiguous-route':'missing-route',{routes:matches.slice(0,8)});
            channel=matches[0].channel;
        }
        const edge=await bridge(channel,at.file,session,request && option.forwards===true);
        const param=request?point.params.findIndex(p=>same(p,at)):null;
        const info={channel,direction:request?'request':'response',coverage:edge.coverage,
            ...(request?{parameter:param,argument:param>0?param-1:null}:{}),issues:edge.issues};
        const blocked=reason=>gap(reason,{...info,handlers:edge.handlers.slice(0,8).map(anchor),
            callers:edge.callers.slice(0,16).map(c=>({...anchor(c),test:c.test,mapping:c.mapping,when:c.when})),routes:edge.routes.slice(0,8),
            truncated:edge.handlers.length>8||edge.callers.length>16||edge.routes.length>8});
        if(edge.forwards) info.forwards={...edge.forwards,candidates:edge.forwards.candidates.map(c=>{
            const index=param>0?c.order[param-1]:undefined;
            return {...c,index:index??null,argument:c.args[index]||null,args:undefined};
        })};
        if (edge.issues.length) return blocked(edge.issues[0]);
        if(info.forwards?.candidates.length && !option.caller && param>0) return blocked('conditional-forward');
        const handler=edge.handlers[0];
        if (request && (!same(handler,point)||handler.path!==point.path)) return blocked('handler-mismatch');
        if (request && param===0) return blocked('ipc-event');
        const insideRoute=!request && edge.routes.some(r=>r.path===point.path && same(r,point));
        let calls=edge.callers.filter(c=>{
            if (request) return true;
            if (!insideRoute) return c.path===point.path && same(c,point);
            return c.route?.path===point.path && same(c.route,point) && base.versions[c.path]===c.version &&
                base.trace.some(([op,loc])=>op==='eval' && loc.file===c.path && same(c,loc));
        });
        const selector=option.caller;
        if (selector) calls=calls.filter(c=>c.path===selector.path && c.version===selector.version && same(c,selector));
        if (calls.length!==1) return blocked(calls.length?'multiple-callers':selector?'stale-or-unmatched-caller':'missing-caller');
        const call=calls[0];
        const scoped=call.mapping==='ambiguous' && call.window && selector && request && selector.window &&
            ['create','load'].every(k=>call.window[k].version===selector.window[k]?.version && call.window[k].path===selector.window[k]?.path && same(call.window[k],selector.window[k])) &&
            selector.window.page===call.window.page && selector.window.preload===call.window.preload;
        if (call.mapping==='ambiguous'&&!scoped) return blocked('ambiguous-route');
        const mapping=scoped?call.route.mapping:call.mapping;

        if (!['positional','fixed','rest','direct','declared-positional'].includes(mapping)) return blocked('unsupported-mapping');
        if (call.spread) return blocked('spread-arguments');
        if (request && !selector && call.test && !handler.test) return blocked('test-only-caller');
        if (request && !selector && call.when?.length) return blocked('conditional-caller');
        const rest=call.route?.rest;
        const order=rest===undefined?call.route?.order:[...call.route.order,...call.args.slice(rest).map((_,i)=>i+rest)];
        if(request && order) info.argument=order[param-1];
        if(request && (!Number.isInteger(info.argument)||!call.args[info.argument]|| (call.route && rest===undefined && info.argument>=call.route.slots.length))) return blocked('missing-argument');
        const spec={channel,request,call:anchor(call),handler:anchor(handler),route:call.route?anchor(call.route):null,
            ...(call.route?{exposure:{global:call.global,api:call.api,order,rest,support:call.route.support}}:{})};
        const r=await solve({...payload,bridge:spec});
        if (!r?.bridgeUsed) return blocked(r?.stop?.reason || 'unused-bridge');
        if ((call.route?.order || call.route?.support) && mapping!=='positional' && r.mappingChecked!==true) return blocked('unsupported-indexer');
        for (const [path,hash] of Object.entries(base.versions)) if (r.versions?.[path] && hash!==r.versions[path]) return blocked('stale-source');
        for (const node of [spec.call,spec.handler,spec.route,...(spec.exposure?.support||[])].filter(Boolean)) if (r.versions?.[node.path]!==node.version) return blocked('stale-endpoint');
        return {...r,crossings:[{...info,...spec,mapping,selected:!!selector,test:call.test,when:call.when,...(scoped?{window:call.window,scope:'selected-window-candidate'}:{}),
            callback:handler.callback,...(request?{arg:call.args[info.argument]}:{})}],evidence:'static-guarded-ipc-candidate'};
    }
    return {bridge: async (channel,withForwards)=>structuredClone(await bridge(channel,null,null,withForwards)),
        async follow(base,payload,option,solve) {
            const result=await follow(base,payload,option,solve);
            return option?.forwards ? {...result,forwardSearchRequested:true} : result;
        }};
}
module.exports={createBridgeReader,parseFile};
