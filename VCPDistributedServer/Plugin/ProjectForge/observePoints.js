'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {createHash} = require('node:crypto');
function check(ok, reason) { if (!ok) throw Error('Bash observe points: ' + reason); }
function fields(x, names) {
    return x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).every(k => names.includes(k));
}
function parseSelection(text) {
    if (typeof text !== 'string' || !text.trimStart().startsWith('{')) return null;
    check(Buffer.byteLength(text) <= 8192, 'selection too large');
    let s;
    try { s = JSON.parse(text); } catch { check(false, 'invalid JSON'); }
    check(fields(s, ['target','version','points','window']) && typeof s.target === 'string' &&
        typeof s.version === 'string' && /^[a-f0-9]{64}$/.test(s.version), 'expected target and SHA256 version');
    check(Array.isArray(s.points) && s.points.length >= 1 && s.points.length <= 16 &&
        s.points.every(p => Array.isArray(p) && p.length === 2 && p.every(Number.isSafeInteger) && p[0] >= 0 && p[1] > p[0]) &&
        new Set(s.points.map(String)).size === s.points.length, 'expected 1..16 distinct [start,end] byte spans');
    const bounds = {before:32, after:16, keys:64, limit:4};
    check(s.window === undefined || fields(s.window, Object.keys(bounds)), 'invalid window');
    const window = {before:8, after:2, keys:16, limit:2, ...s.window};
    for (const [k,n] of Object.entries(window)) {
        check(Number.isInteger(n) && n >= (k === 'keys' || k === 'limit' ? 1 : 0) && n <= bounds[k], 'invalid window.' + k);
    }
    return {...s,window};
}

// Only GetValue contexts. Never instrument a Reference, a binding, a callee,
// an optional-chain link, a directive or an expression with inferred function name.
const values = new Set(['Identifier','MemberExpression','CallExpression','BinaryExpression','LogicalExpression',
    'ConditionalExpression','UnaryExpression','UpdateExpression','AwaitExpression','AssignmentExpression']);
function valueSlot(n, parent, slot) {
    if (!values.has(n.type) || n.optional) return false;
    switch (parent.type) {
        case 'IfStatement': case 'WhileStatement': case 'DoWhileStatement': case 'ForStatement': return slot === 'test';
        case 'ConditionalExpression': case 'LogicalExpression': case 'BinaryExpression': return true;
        case 'ReturnStatement': case 'ThrowStatement': case 'AwaitExpression': return slot === 'argument';
        case 'VariableDeclarator': return slot === 'init';
        case 'AssignmentExpression': return slot === 'right';
        case 'UnaryExpression': return !['typeof','delete'].includes(parent.operator);
        case 'CallExpression': case 'NewExpression': return slot === 'arguments';
        case 'ArrowFunctionExpression': return slot === 'body';
        default: return false;
    }
}

async function locatePoints(root, file, unit, spec) {
    check(unit.path === file && unit.version === spec.version, 'snapshot mismatch');
    const name = path.join(root,file);
    check(await fs.realpath(name) === name, 'linked target');
    const stat = await fs.stat(name);
    check(stat.isFile() && stat.size <= 2*1024*1024, 'expected regular JS source <=2 MiB');
    const raw = await fs.readFile(name);
    check(createHash('sha256').update(raw).digest('hex') === spec.version, 'stale target');
    const text = raw.toString('utf8');
    check(raw.equals(Buffer.from(text)), 'invalid UTF-8');
    const ast = require('@babel/parser').parse(text, {sourceType:file.endsWith('.mjs')?'module':file.endsWith('.cjs')?'commonjs':'unambiguous'});
    // Translate only requested offsets; never round a split UTF-8 character.
    const wanted = new Map();
    const {start,end} = unit.def;
    for (const [i,[a,b]] of spec.points.entries()) {
        check(a >= start && b <= end && b <= raw.length, 'outside selected function');
        const decode = x => {
            check((raw[x] & 192) !== 128, 'split UTF-8 character');
            return raw.toString('utf8',0,x).length;
        };
        wanted.set(`${decode(a)}:${decode(b)}`,i);
    }
    const found = Array(spec.points.length).fill(null);
    const ownerStart = raw.toString('utf8',0,start).length;
    const ownerEnd = raw.toString('utf8',0,end).length;
    const stack = [[ast.program,null,null,false]];
    while (stack.length) {
        const [node,parent,slot,inside] = stack.pop();
        if (node.end <= ownerStart || node.start >= ownerEnd) continue;
        const owner = node.start === ownerStart && node.end === ownerEnd &&
            ['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'].includes(node.type);
        if (inside && /Function|Method|^Class/.test(node.type)) continue;
        check(node.type !== 'WithStatement', 'dynamic scope unsupported');
        const id = wanted.get(`${node.start}:${node.end}`);
        if (id !== undefined) {
            check(inside && !found[id] && parent && valueSlot(node,parent,slot), 'unsafe or ambiguous value context at point ' + id);
            const [a,b] = spec.points[id];
            found[id] = {id,start:a,end:b,line:node.loc.start.line,kind:node.type};
        }
        for (const [k,v] of Object.entries(node)) {
            if (Array.isArray(v)) {
                for (const item of v) if (item?.type) stack.push([item,node,k,inside]);
            } else if (v?.type) stack.push([v,node,k,inside || (owner && k === 'body')]);
        }
    }
    check(found.every(Boolean), 'not an exact expression');
    return found;
}

// Copied into the trusted test worker. Open outermost first; close before opening.
function pointEdits(points, key) {
    return points.flatMap(({id,start,end}) => [
        [start,start,`${key}(${id},(`, -end], [end,end,'))', -Number.MAX_SAFE_INTEGER]
    ]).sort((a,b) => a[0]-b[0] || a[3]-b[3]);
}
module.exports = {parseSelection,locatePoints,pointEdits};
