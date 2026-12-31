'use strict';
// P3 链路地图：把索引器 facts（语言层事实）与 preload 声明表装配成模块 / 页面 / IPC / 全局四张图，供 Trace 查询。
//
// 置信度：
// - literal：字面量直连（ipcMain.handle('x') ↔ ipcRenderer.invoke('x')）；const：同文件常量解析；
// - declared：经 preload 声明表（describeApis：API 名 → 通道）或 exposeInMainWorld 键；
// - unresolved：动态参数，列出位置供人工查看。
// 本模块不做函数级调用图，也不做类型推断；页面归属只按 <script> 顺序 + require/import 闭包计算。

const fs = require('fs');
const { isPathInside } = require('../../shared/fileKit/paths');
const path = require('path');
const { execFile } = require('child_process');
const { defaultRegistry: resolverRegistry, JS_CODE_EXTS } = require('./resolvers');

const JS_EXT = [...JS_CODE_EXTS, '.vue'];
const CPP_MODULE_EXT = ['.cppm', '.ixx', '.mxx', '.cxxm'];
const MULTI_EXT = [
    ...JS_EXT,
    '.c', '.h', '.cpp', '.cxx', '.cc', '.hpp', '.hxx', '.hh',
    ...CPP_MODULE_EXT,
    '.go', '.rs', '.py', '.java', '.cs', '.lua',
];

// 强类型语言扩展名亲和度优先寻道映射（Language Affinity Matrix）
const LANG_AFFINITY = Object.freeze({
    '.py': ['.py', '.pyi'],
    '.rs': ['.rs'],
    '.go': ['.go'],
    '.java': ['.java'],
    '.cs': ['.cs'],
    '.js': ['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.vue'],
    '.ts': ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.d.ts'],
    '.cpp': ['.cpp', '.hpp', '.cc', '.cxx', '.h', ...CPP_MODULE_EXT],
    '.cppm': ['.cppm', '.cpp', '.hpp', '.ixx'],
    '.c': ['.c', '.h'],
    '.lua': ['.lua'],
});
// 参与无扩展名 import 补全：import App from './App' → ./App.vue。
// （带全扩展名的 './App.vue' 由 [base] 命中；.vue 的出边提取在 Rust 侧 facts.rs。）
const DEFAULT_ROLE_GLOBALS = Object.freeze({ chat: 'chatAPI', utility: 'utilityAPI', desktop: 'desktopAPI' });
const COMPAT_GLOBAL = 'electronAPI';
const LIMIT = 30;

// ---------------- preload 声明表（子进程取数，不在插件进程执行被分析工程的代码） ----------------

const declCache = new Map();
const DECL_SCRIPT = 'const r=require(process.argv[1]);process.stdout.write(JSON.stringify({apis:r.describeApis(),roleGlobals:r.ROLE_GLOBALS||null}))';

function registrySignature(root) {
    const reg = path.join(root, 'preloads', 'core', 'registry.js');
    if (!fs.existsSync(reg)) return null;
    const parts = [];
    const add = f => { try { const s = fs.statSync(f); parts.push(`${path.basename(f)}:${s.mtimeMs}:${s.size}`); } catch (_e) { /* 忽略 */ } };
    add(reg);
    add(path.join(root, 'preloads', 'core', 'define.js'));
    const apiDir = path.join(root, 'preloads', 'api');
    try { for (const n of fs.readdirSync(apiDir).sort()) if (n.endsWith('.js')) add(path.join(apiDir, n)); } catch (_e) { /* 无 api 目录 */ }
    return { reg, key: parts.join('|') };
}

/** @returns {Promise<{status:'ok'|'absent'|'disabled'|'failed', apis:Array, roleGlobals:object|null, error?:string}>} */
function loadPreloadDecls(root, { timeoutMs = 5000, allowExec = true } = {}) {
    if (allowExec === false) {
        return Promise.resolve({ status: 'disabled', apis: [], roleGlobals: null });
    }
    const sig = registrySignature(root);
    if (!sig) return Promise.resolve({ status: 'absent', apis: [], roleGlobals: null });
    const hit = declCache.get(root);
    if (hit && hit.key === sig.key) return Promise.resolve(hit.value);
    return new Promise(resolve => {
        execFile(process.execPath, ['-e', DECL_SCRIPT, sig.reg], {
            cwd: root, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
        }, (err, stdout, stderr) => {
            let value;
            if (err) {
                value = { status: 'failed', error: String(stderr || err.message).trim().split('\n').slice(-3).join(' | '), apis: [], roleGlobals: null };
            } else {
                try {
                    const d = JSON.parse(stdout);
                    value = { status: 'ok', apis: Array.isArray(d.apis) ? d.apis : [], roleGlobals: d.roleGlobals || null };
                } catch (e) {
                    value = { status: 'failed', error: `输出不是 JSON：${e.message}`, apis: [], roleGlobals: null };
                }
            }
            if (value.status === 'ok') declCache.set(root, { key: sig.key, value });
            resolve(value);
        });
    });
}

function bridgeGlobalsOf(decls) {
    return [...new Set([...Object.values(decls?.roleGlobals || DEFAULT_ROLE_GLOBALS), COMPAT_GLOBAL])];
}

/** facts 中所有顶层桥接别名的名字（超集；是否真为页面级别名由 buildGraph 按经典脚本 + 同页判断）。 */
function aliasNames(factsResult) {
    const names = new Set();
    for (const f of factsResult?.files || []) for (const a of f.bridgeAliases || []) if (a.topLevel) names.add(a.name);
    return [...names];
}

// ---------------- 图装配 ----------------

function push(map, key, val) {
    let a = map.get(key);
    if (!a) map.set(key, (a = []));
    a.push(val);
}

function buildGraph(root, factsResult, decls = { status: 'absent', apis: [], roleGlobals: null }) {
    const files = new Map((factsResult?.files || []).map(f => [f.path, f]));
    const binaryModules = new Map((factsResult?.binaryFiles || []).map(b => [b.path, b]));
    const statCache = new Map();

    // 性能大跃迁（Stage 3 空间哈希索引）：
    // 1. files 集合中的文件天然真实存在，直接预热 statCache，避免百万次 fs.statSync 磁盘 I/O
    const goDirs = new Map(); // dir -> first .go file
    const javaDirs = new Map(); // dir -> first .java file
    const javaClasses = new Map(); // simple class name -> file path (如 "DefaultPlugin" -> ".../DefaultPlugin.java")
    const javaFqns = new Map(); // fully qualified class name -> file path (如 "com.vcp.plugins.impl.DefaultPlugin" -> ".../DefaultPlugin.java")
    const virtualModules = new Map(); // ambient_module name -> defining file path (如 "vcp-virtual-kernel" -> "cataclysm/types.d.ts")
    for (const [p, f] of files.entries()) {
        statCache.set(p, true);
        if (p.endsWith('.go')) {
            const d = path.posix.dirname(p);
            if (!goDirs.has(d)) goDirs.set(d, p);
        } else if (p.endsWith('.java') && !p.endsWith('module-info.java')) {
            const d = path.posix.dirname(p);
            if (!javaDirs.has(d)) javaDirs.set(d, p);
            const className = path.posix.basename(p, '.java');
            if (!javaClasses.has(className)) javaClasses.set(className, p);
            // 依据 package 路径特征智能匹配全限定类名
            const parts = p.split('/');
            for (let i = 0; i < parts.length - 1; i++) {
                if (parts[i] === 'com' || parts[i] === 'org' || parts[i] === 'net' || parts[i] === 'io') {
                    const fqn = parts.slice(i).join('.').replace(/\.java$/, '');
                    javaFqns.set(fqn, p);
                    break;
                }
            }
        }
        for (const g of f.globalsDefined || []) {
            if (g.how === 'ambient_module' && g.name) {
                virtualModules.set(g.name, p);
            }
        }
    }

    // 2. 高性能 go.mod 嗅探：仅检索已由索引器发现的 go.mod 或工程根目录，彻底消灭同步全盘深度扫描！
    const goModules = new Map();
    try {
        const rootMod = path.join(root, 'go.mod');
        if (fs.existsSync(rootMod)) {
            const txt = fs.readFileSync(rootMod, 'utf8');
            const m = /^\s*module\s+([^\s\r\n]+)/m.exec(txt);
            if (m) goModules.set(m[1].trim(), '');
        }
        for (const p of files.keys()) {
            if (p.endsWith('/go.mod') || p === 'go.mod') {
                try {
                    const txt = fs.readFileSync(path.join(root, ...p.split('/')), 'utf8');
                    const m = /^\s*module\s+([^\s\r\n]+)/m.exec(txt);
                    if (m) {
                        const modDir = p === 'go.mod' ? '' : path.posix.dirname(p);
                        goModules.set(m[1].trim(), modDir);
                    }
                } catch (_e) { /* ignore */ }
            }
        }
    } catch (_e) { /* ignore */ }

    // 建立已知工程文件的所有祖先目录集合（O(1) 瞬时剪枝）
    const knownDirs = new Set(['', '.']);
    for (const p of [...files.keys(), ...binaryModules.keys()]) {
        let cur = path.posix.dirname(p);
        while (cur && cur !== '.' && !knownDirs.has(cur)) {
            knownDirs.add(cur);
            cur = path.posix.dirname(cur);
        }
    }

    const isFile = rel => {
        // 纯内存 O(1) 极速短路：已知文件必为 true
        if (files.has(rel) || binaryModules.has(rel)) return true;
        // 剪枝 1：如果其父目录根本不在工程已知目录树中，绝不可能存在，直接 false！
        const parentDir = path.posix.dirname(rel);
        if (!knownDirs.has(parentDir)) return false;

        if (!statCache.has(rel)) {
            let ok = false;
            try { ok = fs.statSync(path.join(root, ...rel.split('/'))).isFile(); } catch (_e) { ok = false; }
            statCache.set(rel, ok);
        }
        return statCache.get(rel);
    };
    // OmniLink 架构跃迁：委托给统一的 LanguageResolver SPI 注册表进行语言自适应寻道
    const resolverContext = {
        isFile,
        virtualModules,
        javaFqns,
        javaClasses,
        javaDirs,
        goDirs,
        goModules,
    };

    const resolveSpec = (fromRel, spec) => {
        return resolverRegistry.resolve(fromRel, spec, resolverContext);
    };
    const resolveSrc = (htmlRel, src) => {
        let s = String(src || '').trim().replace(/[?#].*$/, '');
        try { s = decodeURIComponent(s); } catch (_e) { /* 保留原样 */ }
        if (!s || /^[a-z][a-z0-9+.-]+:/i.test(s) || s.startsWith('//')) return { external: true, spec: src };
        const rel = path.posix.normalize(s.startsWith('/') ? s.slice(1) : path.posix.join(path.posix.dirname(htmlRel), s));
        if (rel.startsWith('../')) return { outside: true, spec: src };
        return { rel, exists: isFile(rel), spec: src };
    };

    // 模块图（Stage 4 边级自洽规范化与严格去重）
    const deps = new Map();
    const rdeps = new Map();
    const unresolvedModules = [];

    // 页面图：脚本顺序 + 每个文件属于哪些页面（经由第几个脚本）
    const pages = new Map();
    const membership = new Map();
    const classic = new Map();

    const apis = decls?.apis || [];
    const apisByName = new Map(apis.map(a => [a.name, a]));
    const apisByChannel = new Map();
    for (const a of apis) if (a.channel) push(apisByChannel, a.channel, a);
    const roleGlobals = decls?.roleGlobals || DEFAULT_ROLE_GLOBALS;
    const roleByGlobal = Object.fromEntries(Object.entries(roleGlobals).map(([role, g]) => [g, role]));
    const rootGlobals = new Set([...Object.values(roleGlobals), COMPAT_GLOBAL]);

    function collectModuleEdgesForFile(f, pushDep, pushRdep, outUnresolved) {
        const edgeSeen = new Map();
        for (const [kind, list] of [['require', f.requires || []], ['import', f.imports || []]]) {
            for (const r of list) {
                if (r.spec.startsWith('<') && r.spec.endsWith('>')) continue;
                const to = resolveSpec(f.path, r.spec);
                if (to) {
                    const edgeKey = `${f.path}->${to}:${r.line}:${kind}`;
                    if (!edgeSeen.has(edgeKey)) {
                        const edge = { path: f.path, line: r.line, kind };
                        edgeSeen.set(edgeKey, edge);
                        reverseRefs.set(edge, []);
                        pushDep(f.path, { to, line: r.line, kind });
                        pushRdep(to, edge);
                    }
                    reverseRefs.get(edgeSeen.get(edgeKey)).push(r);
                } else {
                    const isRelativeOrDynamic = /^\.\.?(\/|$)/.test(r.spec)
                        || r.spec.endsWith('.h')
                        || r.spec.endsWith('.hpp')
                        || r.spec.startsWith('.')
                        || r.spec.startsWith('virtual:')
                        || r.spec.includes(':')
                        || r.dynamic
                        || f.path.endsWith('.lua');
                    if (isRelativeOrDynamic) {
                        outUnresolved.push({ path: f.path, line: r.line, spec: r.spec });
                        const unresKey = `${f.path}->unresolved:${r.spec}:${r.line}`;
                        if (!edgeSeen.has(unresKey)) {
                            edgeSeen.set(unresKey, null);
                            pushDep(f.path, { to: r.spec, line: r.line, kind: r.dynamic ? 'dynamic_import' : `${kind} (unresolved)` });
                        }
                    }
                }
            }
        }
    }

    for (const f of files.values()) {
        collectModuleEdgesForFile(f, (k, v) => push(deps, k, v), (k, v) => push(rdeps, k, v), unresolvedModules);
    }

    for (const f of files.values()) {
        if (f.kind !== 'html') continue;
        const scripts = (f.scripts || []).map((s, i) => {
            const base = { index: i + 1, line: s.line, module: Boolean(s.module), inline: Boolean(s.inline) };
            return s.inline ? { ...base, rel: f.path, exists: true } : { ...base, ...resolveSrc(f.path, s.src) };
        });
        pages.set(f.path, scripts);
        for (const s of scripts) {
            if (!s.rel || !s.exists) continue;
            if (!s.module && !s.inline) {
                if (!classic.has(s.rel)) classic.set(s.rel, new Set());
                classic.get(s.rel).add(f.path);
            }
            const queue = [s.rel];
            const seen = new Set();
            while (queue.length) {
                const cur = queue.shift();
                if (seen.has(cur)) continue;
                seen.add(cur);
                if (!membership.has(cur)) membership.set(cur, new Map());
                const m = membership.get(cur);
                if (!m.has(f.path)) m.set(f.path, { index: s.index, direct: cur === s.rel });
                for (const d of deps.get(cur) || []) queue.push(d.to);
            }
        }
    }

    // IPC 与桥接
    const registers = new Map();
    const pushes = new Map();
    const directCalls = new Map();
    const dynamic = [];
    const bridgeRefs = new Map();
    const unknownBridge = [];
    const gdefs = new Map();
    const guses = new Map();
    const ffiExports = new Map(); // name -> [{ path, line, lang }]

    // 页面级桥接别名：经典 <script> / 内联脚本顶层的 `const api = window.utilityAPI || …`，同页其他经典脚本可直接使用
    const pageAlias = new Map();
    for (const f of files.values()) {
        for (const a of f.bridgeAliases || []) {
            if (a.topLevel && (f.kind === 'html' || classic.has(f.path))) push(pageAlias, a.name, { object: a.object, path: f.path });
        }
    }
    const pagesOfRel = rel => new Set([...(pages.has(rel) ? [rel] : []), ...(membership.get(rel)?.keys() || [])]);
    const resolveAliasRef = (f, b) => {
        if (rootGlobals.has(b.object)) return b;
        const mine = pagesOfRel(f.path);
        const def = (pageAlias.get(b.object) || []).find(d => d.path === f.path || [...pagesOfRel(d.path)].some(p => mine.has(p)));
        return def ? { ...b, alias: b.object, object: def.object } : null;
    };

    function collectRuntimeFactsForFile(f, pushMap, outDynamic, outUnknownBridge, classicSet) {
        for (const exp of f.ffiExports || []) {
            pushMap('ffiExports', exp.name, { path: f.path, line: exp.line, lang: exp.lang });
        }
        for (const i of f.ipc || []) {
            const item = { ...i, path: f.path };
            if (i.via === 'param') continue;
            if (i.via === 'dynamic' || !i.channel) { outDynamic.push(item); continue; }
            if (i.side === 'register') pushMap('registers', i.channel, item);
            else if (i.side === 'push') pushMap('pushes', i.channel, item);
            else pushMap('directCalls', i.channel, item);
        }
        for (const raw of f.bridge || []) {
            const b = resolveAliasRef(f, raw);
            if (!b) continue;
            const item = { ...b, path: f.path };
            if (apisByName.has(b.name)) pushMap('bridgeRefs', b.name, item);
            else if (decls?.status === 'ok') outUnknownBridge.push(item);
        }
        const isHtml = f.kind === 'html';
        for (const d of f.globalsDefined || []) {
            if (d.how === 'window' || isHtml || classicSet.has(f.path)) pushMap('gdefs', d.name, { ...d, path: f.path });
        }
        for (const u of f.globalsUsed || []) pushMap('guses', u.name, { ...u, path: f.path });
    }

    const runtimeMaps = { ffiExports, registers, pushes, directCalls, bridgeRefs, gdefs, guses };
    for (const f of files.values()) {
        collectRuntimeFactsForFile(f, (mapName, k, v) => push(runtimeMaps[mapName], k, v), dynamic, unknownBridge, classic);
    }
    for (const b of binaryModules.values()) {
        for (const expName of b.exports || []) {
            push(ffiExports, expName, { path: b.path, line: 1, lang: 'binary', kind: 'export', format: b.format });
        }
    }

    const built = {
        root, files, deps, rdeps, unresolvedModules, pages, membership, classic,
        registers, pushes, directCalls, dynamic, apisByName, apisByChannel, roleGlobals, roleByGlobal,
        bridgeRefs, unknownBridge, gdefs, guses, ffiExports, binaryModules, decls: decls || { status: 'absent' },
        stats: { scanned: factsResult?.scanned || 0, withFacts: files.size, pages: pages.size, binaryFiles: binaryModules.size, truncated: Boolean(factsResult?.truncated) },
    };
    graphPatchMeta.set(built, { collectModuleEdgesForFile, collectRuntimeFactsForFile });
    return built;
}

// ---------------- 查询辅助 ----------------

function loc(x) {
    return `\`${x.path}:${x.line}\`${x.symbol ? ` · in ${x.symbol}` : ''}`;
}

function capped(list, fmt, limit = LIMIT) {
    if (!list.length) return '- 无';
    const rows = list.slice(0, limit).map(fmt);
    if (list.length > limit) rows.push(`- …另有 ${list.length - limit} 处`);
    return rows.join('\n');
}

/** x 在页面中的加载位置（第几个脚本）；x 在页面自身内联脚本中时按行号定位。 */
function positionIn(g, page, x) {
    if (x.path === page) {
        const scripts = g.pages.get(page) || [];
        let idx = null;
        for (const s of scripts) if (s.line <= x.line) idx = s.index;
        return idx;
    }
    return g.membership.get(x.path)?.get(page)?.index ?? null;
}

function pagesOf(g, rel) {
    const own = g.pages.has(rel) ? [rel] : [];
    return [...new Set([...own, ...(g.membership.get(rel)?.keys() || [])])];
}

function pageSuffix(g, rel) {
    const ps = pagesOf(g, rel);
    if (!ps.length) return '';
    return ` · 页面：${ps.slice(0, 4).join('、')}${ps.length > 4 ? ` 等 ${ps.length} 个` : ''}`;
}

function bridgeFlag(g, ref, api) {
    const role = g.roleByGlobal[ref.object];
    if (role) return api.roles.includes(role) ? '' : ` · ⚠️ \`${ref.object}\` 属于 ${role} 角色，该 API 只对 ${api.roles.join('/')} 可见（调用得到 undefined）`;
    return ref.object === COMPAT_GLOBAL ? ` · 兼容层（可见角色：${api.roles.join('/')}；其他角色为隔离桩）` : '';
}

function suggest(keys, q, limit = 10) {
    const lq = String(q).toLowerCase();
    return [...keys].filter(k => k.toLowerCase().includes(lq)).slice(0, limit);
}

// ---------------- Trace ----------------

function traceIpc(g, query) {
    const notes = [];
    let channel = query;
    const known = ch => g.registers.has(ch) || g.apisByChannel.has(ch) || g.pushes.has(ch) || g.directCalls.has(ch);
    if (!known(channel) && g.apisByName.get(query)?.channel) {
        channel = g.apisByName.get(query).channel;
        notes.push(`\`${query}\` 是 preload API 名，对应通道 \`${channel}\``);
    }
    if (!known(channel)) {
        const pool = new Set([...g.registers.keys(), ...g.apisByChannel.keys(), ...g.pushes.keys(), ...g.directCalls.keys(), ...g.apisByName.keys()]);
        const near = suggest(pool, query);
        return {
            found: false,
            text: `## Trace ipc:${query}\n- 未找到该通道或 API。${near.length ? `\n- 相近的：${near.map(n => `\`${n}\``).join('、')}` : ''}\n- 动态通道参数 ${g.dynamic.length} 处无法静态解析（Trace file:… 可查看某文件内的具体位置）。`,
            details: { found: false, suggestions: near },
        };
    }
    const handlers = g.registers.get(channel) || [];
    const apis = g.apisByChannel.get(channel) || [];
    const pushes = g.pushes.get(channel) || [];
    const direct = g.directCalls.get(channel) || [];
    const apiBlocks = apis.map(api => {
        const refs = g.bridgeRefs.get(api.name) || [];
        const label = api.kind === 'subscription' ? '订阅方' : '调用方';
        return [
            `- \`${api.name}\` · ${api.kind} · 角色 ${api.roles.join('/')} · 领域 ${api.domain}（declared）`,
            `  - ${label} ${refs.length} 处：`,
            capped(refs, r => `    - ${loc(r)} · via \`${r.alias ? `${r.alias}（= ${r.object}）` : r.object}\`${bridgeFlag(g, r, api)}${pageSuffix(g, r.path)}`, 20),
        ].join('\n');
    });
    const warnings = [];
    const callers = apis.filter(a => a.kind !== 'subscription').reduce((n, a) => n + (g.bridgeRefs.get(a.name) || []).length, 0)
        + direct.filter(d => d.method !== 'on' && d.method !== 'once').length;
    if (callers && !handlers.length) warnings.push('⚠️ 有调用方但未找到 `ipcMain` 注册（也可能经动态通道注册，见文末）');
    if (!callers && !handlers.length && apis.some(a => a.kind !== 'subscription')) {
        warnings.push('ℹ️ preload 声明了该通道，但既没有主进程 handler 也没有调用方（疑似遗留声明）');
    }
    const handles = handlers.filter(h => /^handle/.test(h.method));
    const listens = handlers.filter(h => !/^handle/.test(h.method));
    if (apis.some(a => a.kind === 'query') && handlers.length && !handles.length) warnings.push('⚠️ preload 以 invoke 调用，但主进程只有 on/once 注册，invoke 会一直等不到返回');
    if (apis.some(a => a.kind === 'command') && handlers.length && !listens.length) warnings.push('⚠️ preload 以 send 调用，但主进程只有 handle 注册，send 不会被处理');
    if (handles.length > 1) warnings.push(`⚠️ 同一通道有 ${handles.length} 处 handle 注册（同时生效时第二次会抛错，请确认是互斥分支）`);
    if (apis.some(a => a.kind === 'subscription') && !pushes.length) warnings.push('⚠️ 有订阅方但未找到 `webContents.send` 推送方（可能经动态通道或其他对象推送）');
    const totalCallers = apis.reduce((n, a) => n + (g.bridgeRefs.get(a.name) || []).length, 0) + direct.length;
    if (!totalCallers && handlers.length) warnings.push('ℹ️ 未找到任何渲染端调用方（可能是死 handler，或由动态通道 / 非桥接写法调用）');
    const text = [
        `## Trace ipc:${channel}`,
        ...notes.map(n => `- ${n}`),
        `### 主进程 handler（${handlers.length}）`,
        capped(handlers, h => `- ${loc(h)} · ipcMain.${h.method}（${h.via}${h.expr ? ` ${h.expr}` : ''}）`),
        `### preload 暴露（${apis.length}）`,
        apiBlocks.join('\n') || (g.decls.status === 'ok' ? '- 无（该通道未进入 preload 声明表）' : `- 声明表不可用（${g.decls.status}${g.decls.error ? `：${g.decls.error}` : ''}）`),
        `### 直接 ipcRenderer 调用（${direct.length}）`,
        capped(direct, d => `- ${loc(d)} · ipcRenderer.${d.method}（${d.via}）${pageSuffix(g, d.path)}`),
        `### 推送方 webContents.send（${pushes.length}）`,
        capped(pushes, p => `- ${loc(p)} · ${p.method}（${p.via}）`),
        warnings.length ? `### 检查\n${warnings.map(w => `- ${w}`).join('\n')}` : '',
        g.dynamic.length ? `- 全局另有 ${g.dynamic.length} 处动态通道参数无法静态解析（unresolved），不计入上表。` : '',
    ].filter(Boolean).join('\n');
    return {
        found: true, text,
        details: { channel, handlers, apis: apis.map(a => ({ ...a, callers: g.bridgeRefs.get(a.name) || [] })), direct, pushes, warnings },
    };
}

function traceGlobal(g, name) {
    const defs = g.gdefs.get(name) || [];
    const uses = g.guses.get(name) || [];
    if (!defs.length && !uses.length) {
        const near = suggest(new Set([...g.gdefs.keys(), ...g.guses.keys()]), name);
        return { found: false, text: `## Trace global:${name}\n- 未找到 \`window.${name}\` 的定义或使用。${near.length ? `\n- 相近的：${near.map(n => `\`${n}\``).join('、')}` : ''}`, details: { found: false, suggestions: near } };
    }
    const warnings = [];
    const pageSet = new Set([...defs, ...uses].flatMap(x => pagesOf(g, x.path)));
    const perPage = [];
    for (const page of [...pageSet].sort()) {
        const defPos = defs.map(d => positionIn(g, page, d)).filter(v => v !== null);
        const usePos = uses.map(u => ({ u, pos: positionIn(g, page, u) })).filter(x => x.pos !== null);
        const first = defPos.length ? Math.min(...defPos) : null;
        perPage.push(`- \`${page}\`：定义于第 ${first ?? '—'} 个脚本 · 本页使用 ${usePos.length} 处`);
        if (usePos.length && first === null && defs.length) warnings.push(`⚠️ \`${page}\` 使用了 \`${name}\`，但本页未加载任何定义它的脚本`);
        for (const { u, pos } of usePos) {
            if (first !== null && pos < first) warnings.push(`⚠️ \`${page}\`：${loc(u)} 所在脚本（第 ${pos} 个）早于定义脚本（第 ${first} 个）加载；若在顶层同步执行会取到 undefined`);
        }
    }
    const text = [
        `## Trace global:${name}`,
        `### 定义（${defs.length}）`,
        capped(defs, d => `- ${loc(d)} · ${d.how === 'window' ? `window.${name} =` : `顶层 ${d.how}`}${pageSuffix(g, d.path)}`),
        `### 使用 \`window.${name}\`（${uses.length}，只统计显式 window./globalThis. 访问）`,
        capped(uses, u => `- ${loc(u)}${pageSuffix(g, u.path)}`),
        perPage.length ? `### 按页面\n${perPage.join('\n')}` : '',
        warnings.length ? `### 检查\n${capped(warnings, w => `- ${w}`)}` : '',
        !defs.length ? '- ⚠️ 未找到定义（可能由第三方库、非 window.X 写法或 module 脚本定义）' : '',
    ].filter(Boolean).join('\n');
    return { found: true, text, details: { name, defs, uses, warnings } };
}

function findPage(g, q) {
    const target = String(q).replace(/\\/g, '/').replace(/^\.\//, '');
    if (g.pages.has(target)) return { page: target };
    const cands = [...g.pages.keys()].filter(p => p.endsWith(`/${target}`) || path.posix.basename(p) === target);
    if (cands.length === 1) return { page: cands[0] };
    return { candidates: cands.length ? cands : suggest(g.pages.keys(), path.posix.basename(target)) };
}

function closure(g, start) {
    const seen = new Set();
    const queue = [start];
    while (queue.length) {
        const cur = queue.shift();
        if (seen.has(cur)) continue;
        seen.add(cur);
        for (const d of g.deps.get(cur) || []) queue.push(d.to);
    }
    seen.delete(start);
    return seen;
}

function tracePage(g, q) {
    const { page, candidates } = findPage(g, q);
    if (!page) {
        return { found: false, text: `## Trace page:${q}\n- ${candidates.length ? `未唯一确定页面，候选：${candidates.map(c => `\`${c}\``).join('、')}` : '未找到该 HTML 页面（或页面内没有 <script>）'}`, details: { found: false, candidates } };
    }
    const scripts = g.pages.get(page);
    const rows = scripts.map(s => {
        if (s.inline) return `${s.index}. （内联${s.module ? ' module' : ''}脚本）· L${s.line}`;
        if (s.external) return `${s.index}. ${s.spec} · 外部资源 · L${s.line}`;
        if (s.outside) return `${s.index}. ${s.spec} · ⚠️ 越出扫描根 · L${s.line}`;
        const dep = s.exists ? closure(g, s.rel).size : 0;
        return `${s.index}. \`${s.rel}\`${s.module ? ' · module' : ''} · L${s.line}${s.exists ? (dep ? ` · 依赖闭包 ${dep} 个文件` : '') : ' · ⚠️ 文件不存在'}`;
    });
    const members = [...g.membership.entries()].filter(([, m]) => m.has(page)).map(([rel]) => rel);
    const memberSet = new Set([...members, page]);
    const injected = [];
    for (const [name, defs] of g.gdefs) {
        const d = defs.find(x => memberSet.has(x.path));
        if (d) injected.push({ name, ...d, pos: positionIn(g, page, d) });
    }
    injected.sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0) || a.name.localeCompare(b.name));
    const bridgeUsed = new Map();
    const unknown = [];
    for (const rel of memberSet) {
        for (const b of g.files.get(rel)?.bridge || []) {
            const api = g.apisByName.get(b.name);
            if (!api) { if (g.decls.status === 'ok') unknown.push({ ...b, path: rel }); continue; }
            push(bridgeUsed, b.object, b.name);
        }
    }
    const text = [
        `## Trace page:${page}`,
        `### 脚本加载顺序（${scripts.length}）`,
        rows.join('\n') || '- 无',
        `- 页面共加载 ${members.length} 个本地文件（含 require/import 闭包）。`,
        `### 页面内注入的全局（${injected.length}，按加载位置）`,
        capped(injected, x => `- \`${x.name}\` · 第 ${x.pos ?? '?'} 个脚本 · ${loc(x)}`, 60),
        `### preload 桥接使用`,
        [...bridgeUsed].map(([obj, names]) => `- \`${obj}\`：${new Set(names).size} 个 API（${names.length} 处调用）`).join('\n') || '- 无',
        unknown.length ? `### ⚠️ 调用了声明表中不存在的 API（${unknown.length}）\n${capped(unknown, u => `- ${loc(u)} · \`${u.object}.${u.name}\``)}` : '',
    ].filter(Boolean).join('\n');
    return { found: true, text, details: { page, scripts, members, injected: injected.map(x => x.name), unknownBridge: unknown } };
}

function traceFile(g, rel) {
    const f = g.files.get(rel);
    if (!f) {
        // 兼容 go.mod 与 module-info.java 等纯模块顶层事实文件
        try {
            const rawAbs = path.join(g.root, ...rel.split('/'));
            if (fs.existsSync(rawAbs)) {
                const txt = fs.readFileSync(rawAbs, 'utf8');
                if (txt.includes('module ')) {
                    return {
                        found: true,
                        text: `## Trace file:${rel}\n### 模块声明\n- ${txt.split('\n').find(l => l.trim().startsWith('module ')) || txt.slice(0, 100)}`,
                        details: { path: rel }
                    };
                }
            }
        } catch (_e) { /* ignore */ }
        return { found: false, text: `## Trace file:${rel}\n- 该文件没有可提取的链路事实（或被忽略规则排除，或没有任何引用/导出/全局声明）。`, details: { found: false } };
    }
    const ipc = f.ipc || [];
    const ch = i => i.channel ? `\`${i.channel}\`` : `⚠️ 动态 \`${i.expr}\``;
    const bridge = (f.bridge || []).map(b => {
        const api = g.apisByName.get(b.name);
        const tail = api ? ` → \`${api.channel || '（非 IPC）'}\` · ${api.kind}${bridgeFlag(g, b, api)}` : (g.decls.status === 'ok' ? ' · ⚠️ 声明表中不存在' : '');
        return `- \`${b.alias || b.object}.${b.name}\`${b.alias ? `（${b.alias} = ${b.object}）` : ''} · L${b.line}${b.symbol ? ` · in ${b.symbol}` : ''}${tail}`;
    });
    const members = [...(g.membership.get(rel) || new Map())].map(([page, m]) => `- \`${page}\` · 第 ${m.index} 个脚本${m.direct ? '（直接）' : '（经 require/import）'}`);
    const text = [
        `## Trace file:${rel}`,
        `### 被页面加载（${members.length}）`,
        members.join('\n') || '- 无（主进程文件、preload 或未被任何页面引用）',
        (() => {
            const rawDeps = g.deps.get(rel) || [];
            const rawRdeps = g.rdeps.get(rel) || [];
            const normDeps = [];
            const seenD = new Set();
            for (const d of rawDeps) {
                const k = `${d.to}:${d.line}:${d.kind}`;
                if (!seenD.has(k)) { seenD.add(k); normDeps.push(d); }
            }
            const normRdeps = [];
            const seenR = new Set();
            for (const d of rawRdeps) {
                const k = `${d.path}:${d.line}:${d.kind}`;
                if (!seenR.has(k)) { seenR.add(k); normRdeps.push(d); }
            }
            return [
                `### 依赖（${normDeps.length}） / 被依赖（${normRdeps.length}）`,
                capped(normDeps, d => `- → \`${d.to}\` · L${d.line} · ${d.kind}`, 20),
                capped(normRdeps, d => `- ← \`${d.path}:${d.line}\` · ${d.kind}`, 20),
            ].join('\n');
        })(),
        `### IPC 注册（${ipc.filter(i => i.side === 'register').length}）`,
        capped(ipc.filter(i => i.side === 'register'), i => `- ${ch(i)} · ipcMain.${i.method} · L${i.line}${i.symbol ? ` · in ${i.symbol}` : ''}`, 60),
        `### IPC 推送 / 直接调用（${ipc.filter(i => i.side !== 'register').length}）`,
        capped(ipc.filter(i => i.side !== 'register'), i => `- ${ch(i)} · ${i.side === 'push' ? i.method : `ipcRenderer.${i.method}`} · L${i.line}${i.symbol ? ` · in ${i.symbol}` : ''}`),
        `### preload 桥接调用（${bridge.length}）`,
        capped(bridge, x => x),
        `### 全局 定义 ${(f.globalsDefined || []).filter(d => d.how === 'window' || d.how === 'module' || f.kind === 'html' || g.classic.has(rel)).length} / 使用 ${(f.globalsUsed || []).length}`,
        capped((f.globalsDefined || []).filter(d => d.how === 'window' || d.how === 'module' || f.kind === 'html' || g.classic.has(rel)), d => `- 定义 \`${d.name}\` · ${d.how} · L${d.line}`, 20),
        capped(f.globalsUsed || [], u => `- 使用 \`window.${u.name}\` · L${u.line}`, 20),
        (f.exposes || []).length ? `### exposeInMainWorld\n${f.exposes.map(e => `- \`${e.name}\` · L${e.line} · 键：${e.keys.join('、') || '（非字面量对象）'}`).join('\n')}` : '',
        (f.ffiExports || []).length ? `### FFI 导出符号声明（${f.ffiExports.length}）\n${f.ffiExports.map(e => `- \`${e.name}\` · L${e.line} · extern "C"`).join('\n')}` : '',
    ].filter(Boolean).join('\n');
    return { found: true, text, details: { path: rel, facts: f, pages: [...(g.membership.get(rel)?.keys() || [])] } };
}

function traceFfi(g, name) {
    const hits = g.ffiExports.get(name) || [];
    if (!hits.length) {
        return {
            found: false,
            text: `## Trace ffi:${name}\n- 未找到导出名为 \`${name}\` 的 FFI 符号（需声明为 Rust \`extern "C"\` 或 C/C++ \`extern "C"\`）。`,
            details: { found: false, name },
        };
    }
    const lines = hits.map(h => `- \`${h.path}:${h.line}\` · \`${h.lang}\` · extern "C"`);
    const text = [
        `## Trace ffi:${name}`,
        `### FFI 导出符号声明（${hits.length} 处）`,
        lines.join('\n'),
    ].join('\n');
    return { found: true, text, details: { found: true, name, hits } };
}

const TRACE_KINDS = ['ipc', 'api', 'global', 'page', 'file', 'ffi'];
exports.TRACE_KINDS = TRACE_KINDS;

function parseTarget(raw) {
    const m = /^\s*([a-z]+)\s*:\s*(.+?)\s*$/i.exec(String(raw || ''));
    if (!m || !TRACE_KINDS.includes(m[1].toLowerCase())) return null;
    return { kind: m[1].toLowerCase(), value: m[2] };
}

function trace(g, kind, value) {
    if (kind === 'ipc' || kind === 'api') return traceIpc(g, value);
    if (kind === 'global') return traceGlobal(g, value.replace(/^window\./, ''));
    if (kind === 'page') return tracePage(g, value);
    if (kind === 'file') return traceFile(g, value);
    if (kind === 'ffi') return traceFfi(g, value);
    throw new Error(`未知 Trace 类型：${kind}`);
}

const reverseRefs = new WeakMap();
const graphPatchMeta = new WeakMap();

/**
 * O(脏文件度数) 差量改边快路径：当原地编辑既有源码文件（顶点集不变、非 HTML/Java/Go 全局索引文件、
 * 未触动 HTML 页面脚本传递依赖集合）时，仅摘除并重算 dirty 文件的出边/入边/IPC/bridge/globals，
 * 避免在数千文件大仓中每次单文件 EditCode 重跑全表 buildGraph。不满足前置条件时返回 null 回退全量建图。
 */
function patchGraphInPlace(baseGraph, dirtySet, nextFiles, nextBinaries) {
    const meta = graphPatchMeta.get(baseGraph);
    if (!meta || !dirtySet.size) return null;
    if (nextFiles.size !== baseGraph.files.size || nextBinaries.size !== baseGraph.binaryModules.size) return null;
    for (const p of dirtySet) {
        const oldF = baseGraph.files.get(p);
        const newF = nextFiles.get(p);
        if (!oldF || !newF || nextBinaries.has(p)) return null;
        if (oldF.kind === 'html' || newF.kind === 'html' || /\.(?:java|go)$/i.test(p)) return null;
        if (oldF.bridgeAliases?.length || newF.bridgeAliases?.length) return null;
    }

    const cloneCowMap = source => {
        const map = new Map(source);
        const cloned = new Set();
        return {
            map,
            prune(key) {
                const list = map.get(key);
                if (!list) return;
                const kept = list.filter(item => !dirtySet.has(item.path));
                if (kept.length === list.length) return;
                if (kept.length) { map.set(key, kept); cloned.add(key); }
                else { map.delete(key); cloned.delete(key); }
            },
            push(key, value) {
                let list = map.get(key);
                if (!list) { list = []; map.set(key, list); cloned.add(key); }
                else if (!cloned.has(key)) { list = list.slice(); map.set(key, list); cloned.add(key); }
                list.push(value);
            },
        };
    };

    const deps = new Map(baseGraph.deps);
    const rdepsCow = cloneCowMap(baseGraph.rdeps);
    const runtimeCows = {
        ffiExports: cloneCowMap(baseGraph.ffiExports),
        registers: cloneCowMap(baseGraph.registers),
        pushes: cloneCowMap(baseGraph.pushes),
        directCalls: cloneCowMap(baseGraph.directCalls),
        bridgeRefs: cloneCowMap(baseGraph.bridgeRefs),
        gdefs: cloneCowMap(baseGraph.gdefs),
        guses: cloneCowMap(baseGraph.guses),
    };

    for (const p of dirtySet) {
        const oldF = baseGraph.files.get(p);
        for (const edge of baseGraph.deps.get(p) || []) rdepsCow.prune(edge.to);
        deps.delete(p);
        for (const exp of oldF.ffiExports || []) runtimeCows.ffiExports.prune(exp.name);
        for (const i of oldF.ipc || []) {
            if (i.channel) {
                runtimeCows.registers.prune(i.channel);
                runtimeCows.pushes.prune(i.channel);
                runtimeCows.directCalls.prune(i.channel);
            }
        }
        for (const raw of oldF.bridge || []) runtimeCows.bridgeRefs.prune(raw.name);
        for (const d of oldF.globalsDefined || []) runtimeCows.gdefs.prune(d.name);
        for (const u of oldF.globalsUsed || []) runtimeCows.guses.prune(u.name);
    }

    const unresolvedModules = baseGraph.unresolvedModules.filter(x => !dirtySet.has(x.path));
    const dynamic = baseGraph.dynamic.filter(x => !dirtySet.has(x.path));
    const unknownBridge = baseGraph.unknownBridge.filter(x => !dirtySet.has(x.path));

    const pushDep = (k, v) => {
        let list = deps.get(k);
        if (!list) { list = []; deps.set(k, list); }
        list.push(v);
    };

    for (const p of dirtySet) {
        const newF = nextFiles.get(p);
        meta.collectModuleEdgesForFile(newF, pushDep, (k, v) => rdepsCow.push(k, v), unresolvedModules);
        if (baseGraph.pages.size > 0 && baseGraph.membership.has(p)) {
            const prevTargets = new Set((baseGraph.deps.get(p) || []).filter(e => baseGraph.files.has(e.to)).map(e => e.to));
            const nextTargets = new Set((deps.get(p) || []).filter(e => nextFiles.has(e.to)).map(e => e.to));
            if (prevTargets.size !== nextTargets.size || [...prevTargets].some(t => !nextTargets.has(t))) return null;
        }
        meta.collectRuntimeFactsForFile(newF, (mapName, k, v) => runtimeCows[mapName].push(k, v), dynamic, unknownBridge, baseGraph.classic);
    }

    const patched = {
        ...baseGraph,
        files: nextFiles,
        binaryModules: nextBinaries,
        deps,
        rdeps: rdepsCow.map,
        unresolvedModules,
        dynamic,
        unknownBridge,
        ffiExports: runtimeCows.ffiExports.map,
        registers: runtimeCows.registers.map,
        pushes: runtimeCows.pushes.map,
        directCalls: runtimeCows.directCalls.map,
        bridgeRefs: runtimeCows.bridgeRefs.map,
        gdefs: runtimeCows.gdefs.map,
        guses: runtimeCows.guses.map,
    };
    graphPatchMeta.set(patched, meta);
    return patched;
}
const normalizedRel = value => String(value).replace(/\\/g, '/').replace(/^\.\//, '');
const pathList = value => [...new Set((Array.isArray(value) ? value : [value]).filter(Boolean).map(normalizedRel))];
function clearDeclCache() { declCache.clear(); }

function resolveSubprojectRoot(workspaceRoot, file) {
    const root = path.resolve(workspaceRoot);
    if (!file) return root;
    const candidate = path.resolve(root, file);
    if (!isPathInside(candidate, root)) return root;
    const initial = fs.statSync(candidate, { throwIfNoEntry: false })?.isDirectory() ? candidate : path.dirname(candidate);
    for (let dir = initial; dir !== root && isPathInside(dir, root); dir = path.dirname(dir)) {
        if (['package.json','Cargo.toml','go.mod','.git'].some(name => fs.existsSync(path.join(dir, name)))) return dir;
    }
    return root;
}

function projectGraph(graph, glob) {
    const rules = (Array.isArray(glob) ? glob : [glob]).flatMap(x => String(x).split(',')).map(x => x.trim()).filter(Boolean).map(x => {
        const exclude = x.startsWith('!'), raw = exclude ? x.slice(1) : x;
        const pattern = raw.replace(/^\//, '').replace(/\/$/, '');
        return { exclude, pattern, directory: raw.endsWith('/'), basename: !raw.startsWith('/') && !pattern.includes('/') };
    });
    const defaultMatch = !rules.some(r => !r.exclude);
    function matches(rel) {
        const parts = rel.split('/');
        for (let i = rules.length - 1; i >= 0; i--) {
            const r = rules[i];
            for (let n = parts.length - Number(r.directory); n > 0; n--) {
                const candidate = r.basename ? parts[n - 1] : parts.slice(0, n).join('/');
                if (path.posix.matchesGlob(candidate, r.pattern)) return !r.exclude;
            }
        }
        return defaultMatch;
    }
    const select = (map, predicate) => new Map([...map].filter(([k]) => predicate(k)));
    const files = select(graph.files, matches), binaryModules = select(graph.binaryModules, matches);
    const vertex = p => files.has(p) || binaryModules.has(p);
    const deps = new Map(), rdeps = new Map();
    for (const [p, edges] of graph.deps) if (vertex(p)) {
        for (const edge of edges) if (vertex(edge.to) || (!graph.files.has(edge.to) && !graph.binaryModules.has(edge.to))) push(deps, p, edge);
    }
    for (const [p, edges] of graph.rdeps) if (vertex(p)) {
        for (const edge of edges) if (vertex(edge.path)) push(rdeps, p, edge);
    }
    const pages = select(graph.pages, p => files.has(p)), membership = new Map(), classic = new Map();
    for (const [page, scripts] of pages) for (const script of scripts) {
        const p = script.rel;
        if (!script.exists || !p || (graph.files.has(p) && !files.has(p))) continue;
        if (!script.module && !script.inline) {
            if (!classic.has(p)) classic.set(p, new Set());
            classic.get(p).add(page);
        }
        const pending = [p], seen = new Set(pending);
        for (let i = 0; i < pending.length; i++) {
            const rel = pending[i];
            if (!membership.has(rel)) membership.set(rel, new Map());
            if (!membership.get(rel).has(page)) membership.get(rel).set(page, { index: script.index, direct: i === 0 });
            for (const { to } of deps.get(rel) || []) if (!seen.has(to)) { seen.add(to); pending.push(to); }
        }
    }
    const items = list => list.filter(x => files.has(x.path));
    const itemMap = (map, filter = items) => new Map([...map].map(([k, v]) => [k, filter(v)]).filter(([, v]) => v.length));
    return { ...graph, files, binaryModules, deps, rdeps, pages, membership, classic,
        unresolvedModules: items(graph.unresolvedModules), dynamic: items(graph.dynamic), unknownBridge: items(graph.unknownBridge),
        registers: itemMap(graph.registers), pushes: itemMap(graph.pushes), directCalls: itemMap(graph.directCalls), bridgeRefs: itemMap(graph.bridgeRefs),
        gdefs: itemMap(graph.gdefs, list => items(list).filter(x => x.how === 'window' || files.get(x.path)?.kind === 'html' || classic.has(x.path))),
        guses: itemMap(graph.guses), ffiExports: itemMap(graph.ffiExports, list => list.filter(x => vertex(x.path))),
        stats: { ...graph.stats, scanned: files.size + binaryModules.size, withFacts: files.size, binaryFiles: binaryModules.size, pages: pages.size } };
}

// Query uses realRoot; host calls may retain a Windows 8.3 or junction alias.
// Canonicalize only the graph identity, never workspace permissions or display paths.
function graphRoot(root) {
    const abs = path.resolve(root);
    try { return fs.realpathSync.native(abs); } catch { return abs; }
}

function createGraphCache({ maxRoots = 12 } = {}) {
    const entries = new Map();
    const indexerKeys = new WeakMap();
    let nextIndexer = 0;
    const mapFiles = list => new Map((list || []).map(record => {
        const rel = normalizedRel(record.path);
        return [rel, rel === record.path ? record : { ...record, path: rel }];
    }));
    const withBridge = (globals, facts) => [...new Set([...globals, ...aliasNames(facts)])].sort();
    const dirsKey = dirs => Array.isArray(dirs) && dirs.length ? [...new Set(dirs)].sort() : null;
    const result = (graph, cacheHit, builtAt) => ({ graph, cacheHit, decls: graph.decls, builtAt });
    async function getGraph(root, { indexer, glob, ignoreDirs, maxAgeMs = 0, traceMode = 'static', allowPreloadExec = true } = {}) {
        root = graphRoot(root);
        if (typeof indexer?.facts !== 'function') throw new TypeError('Graph cache requires indexer.facts');
        if (!indexerKeys.has(indexer)) indexerKeys.set(indexer, ++nextIndexer);
        const dirs = dirsKey(ignoreDirs);
        const mode = (allowPreloadExec !== false && traceMode === 'registry-assisted') ? traceMode : 'static';
        const signature = mode === 'static' ? null : registrySignature(root)?.key ?? null;
        const fullKey = JSON.stringify([root, indexerKeys.get(indexer), null, dirs, mode]);
        const key = glob ? JSON.stringify([root, indexerKeys.get(indexer), glob, dirs, mode]) : fullKey;
        const warm = entries.get(fullKey);
        if (glob && warm?.graph && !warm.state.facts.truncated) {
            const { graph, cacheHit, builtAt } = await getGraph(root, { indexer, ignoreDirs, maxAgeMs, traceMode: mode });
            if (!graph.stats.truncated) return result(projectGraph(graph, glob), cacheHit, builtAt);
        }
        let entry = entries.get(key);
        if (!entry) entry = { root, indexer, glob, ignoreDirs, mode, dirty: new Set(), stamp: 0 };
        entries.delete(key);
        entries.set(key, entry);
        while (entries.size > Math.max(1, maxRoots)) entries.delete(entries.keys().next().value);
        if (entry.pending) {
            await entry.pending;
            if (!entry.dirty.size && entry.signature === signature) return result(entry.graph, true, entry.stamp);
            return getGraph(root, { indexer, glob, ignoreDirs, maxAgeMs, traceMode: mode });
        }
        const expired = (maxAgeMs > 0 && Date.now() - entry.stamp > maxAgeMs) || entry.signature !== signature || entry.graph?.decls.status === 'failed';
        if (entry.graph && !expired && !entry.dirty.size) return result(entry.graph, true, entry.stamp);
        const dirty = entry.dirty;
        entry.dirty = new Set();
        const scan = async (filter, bridgeGlobals) => {
            const facts = await indexer.facts(root, { glob: filter, ignoreDirs, bridgeGlobals });
            if (!facts) throw new Error('Indexer returned no graph facts');
            return facts;
        };
        const full = async () => {
            const decls = mode === 'static' ? { status: 'disabled', apis: [], roleGlobals: null } : await loadPreloadDecls(root);
            const base = bridgeGlobalsOf(decls);
            let facts = await scan(glob, base);
            const bridge = withBridge(base, facts);
            if (bridge.some(x => !base.includes(x))) facts = await scan(glob, bridge);
            return { facts, bridge, decls, files: mapFiles(facts.files), binaries: mapFiles(facts.binaryFiles) };
        };
        entry.pending = (async () => {
            let state;
            let graph = null;
            if (!entry.graph || expired || glob || entry.state.facts.truncated || [...dirty].some(p => /[?*[\]{}!]|(?:^|\/)(?:\.gitignore|go\.mod|package\.json|Cargo\.toml|tsconfig\.json)$/.test(p))) {
                state = await full();
            } else {
                const previous = entry.state;
                const delta = await scan([...dirty].map(p => `/${p}`), previous.bridge);
                if (delta.truncated || withBridge(previous.bridge, delta).length !== previous.bridge.length ||
                    [...dirty].some(p => previous.files.get(p)?.bridgeAliases?.length)) state = await full();
                else {
                    const files = new Map(previous.files), binaries = new Map(previous.binaries);
                    for (const p of dirty) { files.delete(p); binaries.delete(p); }
                    for (const [p, value] of mapFiles(delta.files)) if (dirty.has(p)) files.set(p, value);
                    for (const [p, value] of mapFiles(delta.binaryFiles)) if (dirty.has(p)) binaries.set(p, value);
                    state = { ...previous, files, binaries };
                    graph = patchGraphInPlace(entry.graph, dirty, files, binaries);
                }
            }
            if (!graph) {
                graph = buildGraph(root, { ...state.facts, files: [...state.files.values()], binaryFiles: [...state.binaries.values()] }, state.decls);
            }
            entry.signature = signature;
            entry.graph = graph;
            entry.state = state;
            entry.stamp = Date.now();
            return graph;
        })();
        try { return result(await entry.pending, false, entry.stamp); }
        catch (error) { if (entries.get(key) === entry) entries.delete(key); throw error; }
        finally { entry.pending = null; }
    }
    function invalidateFiles(root, paths) {
        const base = path.resolve(root);
        const canonical = graphRoot(base);
        // Rebase via the root: a deleted file no longer has a realpath.
        const absolute = pathList(paths).map(p => path.resolve(base, p))
            .map(p => isPathInside(p, base) ? path.resolve(canonical, path.relative(base, p)) : p)
            .filter(p => isPathInside(p, canonical));
        for (const entry of entries.values()) {
            for (const p of absolute) if (p !== entry.root && isPathInside(p, entry.root)) entry.dirty.add(normalizedRel(path.relative(entry.root, p)));
        }
    }
    function invalidateRoot(root) {
        const absolute = graphRoot(root);
        for (const [key, entry] of entries) if (entry.root === absolute) entries.delete(key);
    }
    function peek(root, { traceMode = 'static', ignoreDirs, strictIgnoreDirs = false, maxAgeMs = 0 } = {}) {
        if (!entries.size) return null;
        const resolved = path.resolve(root);
        const absolute = [...entries.values()].some(e => e.root === resolved) ? resolved : graphRoot(resolved);
        const dirs = JSON.stringify(dirsKey(ignoreDirs));
        for (const entry of [...entries.values()].reverse()) {
            if (entry.root !== absolute || entry.mode !== traceMode || entry.glob || !entry.graph || entry.pending || entry.dirty.size) continue;
            if ((strictIgnoreDirs || ignoreDirs) && JSON.stringify(dirsKey(entry.ignoreDirs)) !== dirs) continue;
            if (entry.graph.decls.status === 'failed' || (maxAgeMs > 0 && Date.now() - entry.stamp > maxAgeMs)) continue;
            return result(entry.graph, true, entry.stamp);
        }
        return null;
    }
    async function invalidateFile(root, paths, { indexer } = {}) {
        invalidateFiles(root, paths);
        await Promise.all([...entries.values()].filter(e => e.dirty.size && (!indexer || e.indexer === indexer)).map(e =>
            getGraph(e.root, { indexer: e.indexer, glob: e.glob, ignoreDirs: e.ignoreDirs, traceMode: e.mode })));
    }
    return { getGraph, invalidateFiles, invalidateRoot, peek, invalidateFile, clear: () => entries.clear() };
}
const defaultGraphCache = createGraphCache();

function captureFileExports(graph, paths) {
    const result = new Map();
    for (const rel of pathList(paths)) {
        const file = graph?.files?.get(rel);
        if (!file) continue;
        const names = new Set();
        if (file.hasWildcardExport) names.hasWildcard = true;
        for (const entry of file.exports || []) {
            const name = typeof entry === 'string' ? entry : entry?.name;
            if (name === '*' || entry?.kind === 'wildcard') names.hasWildcard = true;
            else if (name) names.add(name);
        }
        result.set(rel, names);
    }
    return result;
}

function analyzeWriteImpact({ beforeExports, graph, changedPaths, maxCallers = 3, maxTests = 3 } = {}) {
    const changed = pathList(changedPaths);
    const afterExports = captureFileExports(graph, changed);
    const brokenExports = [], affectedTests = [];
    for (const rel of changed) {
        const after = afterExports.get(rel);
        if (!after || after.hasWildcard || graph.files.get(rel).hasError) continue;
        for (const symbol of beforeExports?.get(rel) || []) {
            if (after.has(symbol)) continue;
            const callers = new Map();
            for (const edge of graph.rdeps.get(rel) || []) {
                const refs = reverseRefs.get(edge) || [];
                const exact = refs.some(r => r.bindings?.includes(symbol));
                if (!exact && !refs.some(r => !Array.isArray(r.bindings) || r.bindings.includes('*'))) continue;
                const key = `${edge.path}:${edge.line}`;
                if (exact || !callers.has(key)) callers.set(key, { path: edge.path, line: edge.line, exact });
            }
            const shown = [...callers.values()].sort((a, b) => Number(b.exact) - Number(a.exact)).slice(0, Math.max(0, maxCallers));
            if (shown.length) brokenExports.push({ path: rel, symbol, callers: shown });
        }
    }
    const seen = new Set(changed), queue = changed.map(rel => [rel, 0]);
    for (let i = 0; i < queue.length && affectedTests.length < maxTests; i++) {
        const [rel, depth] = queue[i];
        for (const { path: caller } of graph?.rdeps?.get(rel) || []) {
            if (seen.has(caller)) continue;
            seen.add(caller);
            if (/(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(caller)) affectedTests.push(caller);
            if (affectedTests.length >= maxTests) break;
            if (depth < 2) queue.push([caller, depth + 1]);
        }
    }
    return { brokenExports, affectedTests };
}

function queryCallers(graph, channel) {
    const callers = new Map();
    const add = item => callers.set(`${item.path}:${item.line}:${item.via}`, item);
    for (const api of graph.apisByChannel.get(channel) || []) {
        for (const ref of graph.bridgeRefs.get(api.name) || []) add({ path: ref.path, line: ref.line, via: `${ref.alias || ref.object}.${ref.name}`, api: api.name });
    }
    for (const call of graph.directCalls.get(channel) || []) add({ path: call.path, line: call.line, via: `ipcRenderer.${call.method}`, api: null });
    return [...callers.values()];
}

function extractFileInbound(graph, path) {
    const rel = normalizedRel(path);
    const file = graph.files.get(rel);
    const ipcRegisters = [], ipcCalls = [];
    for (const item of file?.ipc || []) {
        if (!item.channel) continue;
        if (item.side === 'register') ipcRegisters.push({ ...item, callers: queryCallers(graph, item.channel) });
        else ipcCalls.push({ ...item, handlers: graph.registers.get(item.channel) || [] });
    }
    for (const item of file?.bridge || []) {
        const api = graph.apisByName.get(item.name) || null, channel = api?.channel || null;
        ipcCalls.push({ ...item, channel, api, handlers: graph.registers.get(channel) || [] });
    }
    return { rel, rdeps: graph.rdeps.get(rel) || [], pages: [...(graph.membership.get(rel)?.keys() || [])], ipcRegisters, ipcCalls };
}

function extractQueryBridge(graph, rawQuery) {
    const query = String(rawQuery ?? '').trim().replace(/^([`'"])([\s\S]*)\1$/, '$2').replace(/^(?:ipc|api|global)\s*:\s*/i, '').trim();
    if (!graph || !query) return { found: false };
    const member = query.slice(query.lastIndexOf('.') + 1);
    const global = name => {
        const defs = graph.gdefs.get(name) || [];
        return defs.length ? { found: true, kind: 'global', name, defs, uses: graph.guses.get(name) || [] } : null;
    };
    if (/^(?:window|globalThis)\./.test(query)) { const hit = global(member); if (hit) return hit; }
    for (const value of new Set([query, member])) {
        const channel = graph.apisByName.get(value)?.channel || value;
        const handlers = graph.registers.get(channel) || [], pushes = graph.pushes.get(channel) || [];
        const apiNames = (graph.apisByChannel.get(channel) || []).map(api => api.name);
        const callers = queryCallers(graph, channel).map(c => ({ ...c, page: pagesOf(graph, c.path)[0] }));
        if (handlers.length || pushes.length || apiNames.length || callers.length) {
            return { found: true, kind: 'ipc', channel, handlers, pushes, apiNames, callers, pages: [...new Set(callers.map(c => c.page).filter(Boolean))] };
        }
    }
    return global(query) || global(member) || { found: false };
}

module.exports = {
    createGraphCache, defaultGraphCache, captureFileExports, analyzeWriteImpact,
    clearDeclCache, resolveSubprojectRoot, extractFileInbound, extractQueryBridge,
    TRACE_KINDS, COMPAT_GLOBAL, DEFAULT_ROLE_GLOBALS,
    loadPreloadDecls, bridgeGlobalsOf, aliasNames, buildGraph, parseTarget, trace,
    _test: { declCache, positionIn, findPage },
};