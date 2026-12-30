'use strict';

// Static syntax only. Conditions are obligations, never evidence that a branch ran.
const id=n=>n?.type==='Identifier'?n.name:null;
const str=n=>n?.type==='StringLiteral'?n.value:null;
const key=p=>p?.type==='ObjectProperty'&&!p.computed?(id(p.key)||str(p.key)):null;
const member=n=>n?.type==='MemberExpression'&&!n.computed?id(n.property):null;
function choices(expr,point) {
    const out=[];
    function walk(n,when) {
        if (out.length>=8 || when.length>4) return false;
        if (str(n)) { out.push({name:str(n),when});return true; }
        return n?.type==='ConditionalExpression' && [true,false].every(truth=>
            walk(truth?n.consequent:n.alternate,[...when,{...point(n.test),truth}]));
    }
    return walk(expr,[])?out:[];
}
function fixedSlots(params,args) {
    const names=params.map(id);
    if (!names.every(Boolean)||new Set(names).size!==names.length) return null;
    const slots=args.map(a=>names.indexOf(id(a)));
    return slots.every(i=>i>=0)?slots:null;
}
const prop=(obj,name)=>{
    if(obj?.type!=='ObjectExpression'||obj.properties.some(p=>!key(p))) return null;
    const xs=obj.properties.filter(p=>key(p)===name);
    return xs.length===1?xs[0].value:null;
};
const literalRoles=xs=>xs?.length&&xs.length<=16&&xs.every(str)?xs.map(str):[];
// Compare AST structure, not substrings or whitespace. A changed mapper must lose the proof.
function syntax(node) {
    return JSON.stringify(node,(k,v)=>/^(?:start|end|loc|extra|.*Comments|comments|errors|tokens)$/.test(k)?undefined:v);
}
const patterns=new Map();
function matches(node,src) {
    if (!node) return false;
    if (!patterns.has(src)) patterns.set(src,syntax(require('@babel/parser').parse(src).program.body[0]));
    return syntax(node)===patterns.get(src);
}
// Require the loop binding as well as the expressions that consume it. No role/name inference by spelling alone.
function loopHead(loop,src) {
    return loop?.body?.type==='BlockStatement' && matches({...loop,body:{...loop.body,body:[]}},src);
}
function describe(program,point,each) {
    const body=program.body;
    const named=name=>body.filter(s=>s.type==='FunctionDeclaration'&&id(s.id)===name);
    const fn=name=>named(name).length===1?named(name)[0]:null;
    const decl=name=>body.flatMap(s=>s.kind==='const'?s.declarations:[]).find(d=>id(d.id)===name)?.init;
    const exported=body.filter(s=>s.type==='ExpressionStatement'&&s.expression.operator==='='&&id(s.expression.left?.object)==='module'&&member(s.expression.left)==='exports');
    const obj=exported.length===1&&exported[0]===body.at(-1)?exported[0].expression.right:null;
    const required=(name,from)=>body.some(s=>s.kind==='const'&&s.declarations.some(d=>d.id.type==='ObjectPattern'&&d.id.properties.some(p=>key(p)===name&&id(p.value)===name)&&id(d.init?.callee)==='require'&&d.init.arguments.length===1&&str(d.init.arguments[0])===from));
    const api=prop(obj,'api');
    const domain=required('invoke','../core/define')&&api?.type==='ObjectExpression'&&api.properties.every(p=>key(p))&&new Set(api.properties.map(key)).size===api.properties.length;
    const roles=literalRoles(prop(obj,'roles')?.elements);
    const proof={};
    if(id(prop(obj,'invoke'))==='invoke' && matches(fn('invoke'),`function invoke(channel,...argSpec){const toArgs=toArgsMapper(argSpec);return new ApiEntry('query',channel,({ipcRenderer})=>(...args)=>ipcRenderer.invoke(channel,...toArgs(...args)));}`) &&
        matches(fn('toArgsMapper'),`function toArgsMapper(argSpec){if(argSpec.length===1&&typeof argSpec[0]==='function'){return argSpec[0];}const count=argSpec.length;return (...args)=>Array.from({length:count},(_,index)=>args[index]);}`)) {
        const cls=body.find(s=>s.type==='ClassDeclaration'&&id(s.id)==='ApiEntry');
        const ctor=cls?.body.body.find(m=>m.kind==='constructor');
        const fields=['this.kind=kind;','this.channel=channel;','this.build=build;','this.allowedRoles=null;'];
        const init=ctor?.body?.body;
        if(init?.length===5 && !cls.superClass && ctor.params.map(id).join(',')==='kind,channel,build' &&
            init[0].type==='IfStatement' && !init[0].alternate && init[0].consequent?.body?.length===1 && init[0].consequent.body[0].type==='ThrowStatement' &&
            matches({type:'ExpressionStatement',expression:init[0].test},'!KINDS.includes(kind);') && fields.every((s,i)=>matches(init[i+1],s)) &&
            body.every(s=>s===exported[0]||['ClassDeclaration','FunctionDeclaration','VariableDeclaration'].includes(s.type))) {
            proof.factory=point(fn('invoke'));
            const role=cls.body.body.find(m=>id(m.key)==='roles');
            proof.roleOverride=role?.type==='ClassMethod'&&!role.static&&!role.computed&&!role.async&&!role.generator&&role.params.length===1&&role.params[0].type==='RestElement'&&id(role.params[0].argument)==='roleNames'&&role.body.body.length===2&&matches(role.body.body[0],'this.allowedRoles=roleNames;')&&role.body.body[1].type==='ReturnStatement'&&role.body.body[1].argument?.type==='ThisExpression';
        }
    }
    const table=decl('ROLE_GLOBALS');
    const registryBody=fn('loadRegistry')?.body.body;
    const outer=registryBody?.find(s=>s.type==='ForOfStatement'&&id(s.right?.callee)==='listDomainFiles');
    const inner=outer?.body?.body?.find(s=>s.type==='ForOfStatement'&&member(s.right?.callee)==='entries');
    const writes=inner?.body?.body?.filter(s=>!(s.type==='IfStatement' && !s.alternate && s.consequent?.body?.length===1 && s.consequent.body[0].type==='ThrowStatement'));
    if(id(prop(obj,'ROLE_GLOBALS'))==='ROLE_GLOBALS' && id(prop(obj,'loadRegistry'))==='loadRegistry' &&
        registryBody?.at(-1)?.type==='ReturnStatement' && id(registryBody.at(-1).argument)==='registry' &&
        registryBody.at(-3)===outer && matches(registryBody.at(-4),'const registry=new Map();') &&
        matches(registryBody.at(-2),'cachedRegistries.set(cacheKey,registry);') &&
        loopHead(outer,'for(const {domain,file,where} of listDomainFiles(skipFeatures)){}') &&
        outer.body.body.length===4 && outer.body.body.at(-1)===inner && matches(outer.body.body[0],'const definition=require(file);') &&
        matches(outer.body.body[2],'assertRoles(definition.roles,where);') &&
        loopHead(inner,'for(const [name,entry] of Object.entries(definition.api)){}') &&
        writes?.length===3 && matches(writes[0],'const roles=entry.allowedRoles||definition.roles;') &&
        id(writes[1].expression?.callee)==='assertRoles' && id(writes[1].expression.arguments[0])==='roles' &&
        matches(writes[2],'registry.set(name,{entry,domain,where,roles:[...roles]});') &&
        id(table?.callee?.object)==='Object' && member(table.callee)==='freeze') {
        const rows=table.arguments[0]?.properties;
        if(rows?.length&&rows.every(p=>key(p)&&str(p.value))&&new Set(rows.map(key)).size===rows.length)
            proof.registry={...point(table),roles:rows.map(p=>[key(p),str(p.value)])};
    }
    const expose=fn('exposeRole');
    if(expose&&required('ROLE_GLOBALS','./registry')&&required('loadRegistry','./registry')) {
        const stmts=expose.body.body, loop=stmts.find(s=>s.type==='ForOfStatement'&&id(s.right?.callee)==='loadRegistry');
        const context=fn('createContext');
        const provided=context?.body?.body?.[0];
        const visible=stmts.filter(s=>{
            if(s===loop)return false;
            let used=false;
            each(s,n=>{if(id(n)==='roleApi')used=true;});
            return used;
        });
        if(required('ipcRenderer','electron') && required('contextBridge','electron') &&
            context?.body.body.length===1 && provided.type==='ReturnStatement' && id(prop(provided.argument,'ipcRenderer'))==='ipcRenderer' &&
            expose.params.length===1 && id(expose.params[0])==='role' && stmts.some(s=>matches(s,'const globalName=ROLE_GLOBALS[role];')) &&
            id(prop(obj,'exposeRole'))==='exposeRole' && stmts.some(s=>matches(s,'const ctx=createContext(role);')) &&
            visible.length===3 && matches(visible[0],'const roleApi={};') && visible[0].end<loop?.start &&
            matches(visible[1],'contextBridge.exposeInMainWorld(globalName,roleApi);') && visible[1].start>loop.end &&
            visible[2].type==='ReturnStatement' && matches(loop,`for(const [name,{entry,roles}] of loadRegistry({skipFeatures:inactiveFeatureFolders()})){
                if(roles.includes(role)){const fn=entry.build(ctx);roleApi[name]=fn;compatApi[name]=fn;}
                else{compatApi[name]=createIsolationStub(name,entry.kind);}
            }`)) proof.expose=point(expose);
    }
    return {proof,domain,api,roles};
}
function declarations(desc,point) {
    if (!desc.domain) return [];
    const rows=[];
    for(const p of desc.api.properties){
        let expr=p.value,roles=desc.roles,override=false;
        if(expr.type==='CallExpression'&&member(expr.callee)==='roles'){
            override=true;roles=literalRoles(expr.arguments);expr=expr.callee.object;
        }
        if(expr.type!=='CallExpression'||id(expr.callee)!=='invoke'||!str(expr.arguments[0])) continue;
        const slots=expr.arguments.slice(1).map(str);
        rows.push({...point(expr),api:key(p),channel:str(expr.arguments[0]),roles,override,slots,
            mapping:roles.length&&slots.every(Boolean)?'declared-positional':'transform'});
    }
    return rows;
}
function routeSlots(fn,args) {
    const rest=fn.params.at(-1), tail=args.at(-1);
    if(rest?.type!=='RestElement') return {order:fixedSlots(fn.params,args)};
    if(!id(rest.argument)||tail?.type!=='SpreadElement'||id(tail.argument)!==id(rest.argument)) return {};
    const head=fn.params.slice(0,-1);
    if(head.some(n=>id(n)===id(rest.argument))) return {};
    return {rest:head.length,order:fixedSlots(head,args.slice(0,-1))};
}
// Only pair immutable, adjacent construction and load statements. No inferred runtime window identity.
function windowPair(block,path,point) {
    const found=[],posix=require('node:path').posix;
    function resolve(n) {
        if(n?.type!=='CallExpression'||id(n.callee.object)!=='path'||member(n.callee)!=='join'||id(n.arguments[0])!=='__dirname') return null;
        const parts=n.arguments.slice(1).map(str);
        if(!parts.length || parts.some(x=>!x||x.includes('\\')||x.includes(':')||x.startsWith('/'))) return null;
        const rel=posix.join(posix.dirname(path),...parts);
        return rel.startsWith('../')?null:rel;
    }
    for(let i=1;i<block.body.length;i++) {
        const decl=block.body[i-1],load=block.body[i].expression;
        if(decl.kind!=='const'||decl.declarations?.length!==1||load?.type!=='CallExpression'||member(load.callee)!=='loadFile')continue;
        const {id:name,init}=decl.declarations[0];
        if(!id(name)||id(load.callee.object)!==id(name)||init?.type!=='NewExpression'||id(init.callee)!=='BrowserWindow')continue;
        const preload=resolve(prop(prop(init.arguments[0],'webPreferences'),'preload')),page=resolve(load.arguments[0]);
        if(preload&&page)found.push({preload,page,create:point(init),load:point(load)});
    }
    return found;
}
// Projections for conditional factory adapters. These are search leads, not callable edges.
// Follow syntax and explicit imports only; never load an application module in the host.
function adapters(program,point,each,api) {
    const rows=[];
    for(const stmt of program.body) {
        const fn=stmt.type==='ExportNamedDeclaration' && stmt.declaration;
        if(fn?.type!=='FunctionDeclaration'||!id(fn.id)||!id(fn.params[0])) continue;
        const receiver=id(fn.params[0]), defs=new Map();
        if(fn.params.length!==1||fn.body.body.length>128)continue;
        for(const s of fn.body.body) if(s.kind==='const') for(const d of s.declarations) {
            if(id(d.id)&&d.init?.type==='ArrowFunctionExpression') defs.set(id(d.id),d.init);
        }
        const last=fn.body.body.at(-1);
        if(last?.type!=='ReturnStatement') continue;
        let obj=last.argument;
        if(member(obj?.callee)==='freeze'&&id(obj.callee.object)==='Object') obj=obj.arguments[0];
        if(obj?.type!=='ObjectExpression'||obj.properties.some(p=>p.type!=='ObjectMethod'||p.computed))continue;
        for(const method of obj.properties) {
            const methodName=id(method.key)||str(method.key);
            if(!methodName||!method.params.every(id)||method.params.length>32)continue;
            for(const s of method.body.body) {
                let call=s.type==='ReturnStatement'?s.argument:s.kind==='const'&&s.declarations.length===1?s.declarations[0].init:null;
                if(call?.type==='AwaitExpression')call=call.argument;
                if(call?.type!=='CallExpression'||call.arguments.length>33)continue;
                const dispatch=defs.get(id(call.callee));
                if(dispatch?.params.length!==2||dispatch.params[1].type!=='RestElement')continue;
                const keyName=id(dispatch.params[0]),rest=id(dispatch.params[1].argument);
                const order=fixedSlots(method.params,call.arguments.slice(1));
                const variants=choices(call.arguments[0],point).filter(x=>x.name===api);
                if(!rest||!keyName||!order||!variants.length||method.params.some(p=>id(p)===id(call.callee)))continue;
                let use=null,refs=0,keys=0;
                each(dispatch.body,n=>{
                    if(id(n)===rest||n.type==='StringLiteral'&&n.value===rest)refs++;
                    if(id(n)===keyName)keys++;
                    if(n.type==='CallExpression'&&n.arguments.length===1&&n.arguments[0].type==='SpreadElement'&&id(n.arguments[0].argument)===rest)use=n;
                });
                if(!use||refs!==1||keys!==1)continue;
                const getter=use.callee;
                if(getter.type!=='CallExpression'||getter.arguments.length!==1||id(getter.arguments[0])!==keyName)continue;
                const helper=defs.get(id(getter.callee));
                if(helper?.params.length!==1||!id(helper.params[0]))continue;
                const body=helper.body, ret=body.type==='BlockStatement'?body.body.at(-1):null;
                if(ret && (ret.type!=='ReturnStatement'||!body.body.slice(0,-1).every(x=>x.type==='IfStatement'&&!x.alternate&&x.consequent.type==='ThrowStatement')))continue;
                const bind=ret?ret.argument:body, access=bind?.callee?.object;
                if(member(bind?.callee)!=='bind'||!access?.computed||id(access.object)!==receiver||id(access.property)!==id(helper.params[0])||
                    bind.arguments.length!==1||id(bind.arguments[0])!==receiver)continue;
                for(const {when} of variants){
                    rows.push({factory:id(fn.id),method:methodName,order,when,bind:point(bind),spread:point(use),dispatch:point(call)});
                    if(rows.length>8)return rows;
                }
            }
        }
    }
    return rows;
}
function injections(program,point,path,adapter,globals) {
    const posix=require('node:path').posix, imports=new Map(), constants=new Map(), out=[];
    for(const s of program.body) {
        if(s.type==='ImportDeclaration'&&str(s.source)?.startsWith('.')) for(const i of s.specifiers) {
            if(i.type==='ImportSpecifier')imports.set(id(i.local),{name:id(i.imported),path:posix.join(posix.dirname(path),str(s.source))});
        }
        if(s.kind==='const')for(const d of s.declarations)if(id(d.id))constants.set(id(d.id),d.init);
    }
    for(const [repo,create] of constants) {
        if(create?.type!=='CallExpression')continue;
        const target=imports.get(id(create.callee));
        if(target?.name!==adapter.factory||target.path!==adapter.dispatch.path)continue;
        const ref=create.arguments[0],value=id(ref)?constants.get(id(ref)):ref;
        const choice=value?.type==='LogicalExpression'&&value.operator==='||';
        const access=choice?value.left:value;
        if(!['window','globalThis'].includes(id(access?.object))||!globals.includes(member(access)))continue;
        for(const inject of constants.values()) {
            if(inject?.type!=='CallExpression'||inject.start<=create.end)continue;
            const consumer=imports.get(id(inject.callee)),options=inject.arguments[0];
            if(!consumer||options?.type!=='ObjectExpression')continue;
            for(const p of options.properties)if(key(p)&&id(prop(options,key(p)))===repo) {
                out.push({consumer,slot:key(p),global:member(access),create:point(create),inject:point(inject),
                    when:choice?[{...point(access),truth:true}]:[]});
                if(out.length>8)return out;
            }
        }
    }
    return out;
}
function businessCalls(program,point,each,injection,method) {
    const calls=[];
    for(const stmt of program.body) {
        const fn=stmt.type==='ExportNamedDeclaration'&&stmt.declaration;
        if(fn?.type!=='FunctionDeclaration'||id(fn.id)!==injection.consumer.name)continue;
        let param=fn.params[0];
        if(param?.type==='AssignmentPattern')param=param.left;
        if(param?.type!=='ObjectPattern')continue;
        const receiver=id(param.properties.find(p=>key(p)===injection.slot)?.value);
        if(!receiver)continue;
        let invalid=false;
        each(fn.body,(n,parent)=>{
            if(id(n)===receiver && !(parent.type==='UnaryExpression'&&parent.operator==='!') &&
                (parent.type!=='MemberExpression'||parent.object!==n))invalid=true;
            if(n.type!=='CallExpression'||member(n.callee)!==method||id(n.callee.object)!==receiver||n.arguments.length>32||n.arguments.some(a=>a.type==='SpreadElement'))return;
            if(calls.length>8)return;
            calls.push({call:point(n),args:n.arguments.map(a=>({ ...point(a),...(a.type==='ConditionalExpression'?{
                branches:[true,false].map(truth=>({when:{...point(a.test),truth},value:point(truth?a.consequent:a.alternate)}))}:{} )}))});
        });
        if(invalid)return [];
    }
    return calls;
}
module.exports={choices,routeSlots,describe,declarations,windowPair,adapters,injections,businessCalls};
