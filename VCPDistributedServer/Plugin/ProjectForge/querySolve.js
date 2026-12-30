'use strict';

// Pure constraints, not claims about the source program. Only the host chooses the
// trusted Z3 binary. Neither workspace files nor Query strings are executable here.
const path = require('node:path');
const { getSetting } = require('./pluginConfig');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const unknown = reason => ({ status: 'unknown', reason });
const MAX_OUTPUT = 16 * 1024;
let active = 0;

function requireThat(ok, why) {
    if (!ok) throw new Error('q.solve: ' + why);
}
function record(x) {
    return !!x && typeof x === 'object' && !Array.isArray(x);
}

// Each operator specifies both its SMT encoding and the exact concrete check.
// Except for unary not and polymorphic ite. Multiplication requires a literal factor.
const integer = n => n < 0 ? `(- ${-n})` : String(n);
const portable = v => typeof v === 'boolean' ? v : Number.isSafeInteger(Number(v)) ? Number(v) : String(v);
const ops = new Map([
    ['+', ['Int', 'Int', (a,b) => a+b]], ['-', ['Int', 'Int', (a,b) => a-b]],
    ['*', ['Int', 'Int', (a,b) => a*b]], ['<', ['Int', 'Bool', (a,b) => a<b]],
    ['<=', ['Int', 'Bool', (a,b) => a<=b]], ['>', ['Int', 'Bool', (a,b) => a>b]],
    ['>=', ['Int', 'Bool', (a,b) => a>=b]], ['=', [null, 'Bool', (a,b) => a===b]],
    ['!=', [null, 'Bool', (a,b) => a!==b]], ['and', ['Bool', 'Bool', (a,b) => a&&b]],
    ['or', ['Bool', 'Bool', (a,b) => a||b]], ['not', ['Bool', 'Bool', a => !a]],
]);

function compile(spec) {
    const keys = ['vars','constraints','timeoutMs','cases','core','minimize','maximize'];
    requireThat(record(spec) && Object.keys(spec).every(k => keys.includes(k)), 'expected {vars,constraints,timeoutMs?,cases?,core?,minimize?|maximize?}');
    const { vars, constraints, timeoutMs = 200, cases, core = false } = spec;
    requireThat(typeof core === 'boolean', 'expected boolean core');
    const goals = ['minimize','maximize'].filter(k => Object.hasOwn(spec,k));
    requireThat(goals.length <= 1, 'choose one objective');
    if (cases !== undefined) requireThat(Array.isArray(cases) && cases.length >= 1 && cases.length <= 16 &&
        cases.every(c => Array.isArray(c) && c.length > 0), 'expected 1..16 nonempty constraint arrays');
    requireThat(Number.isSafeInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 3000, 'timeoutMs must be 1..3000');
    requireThat(record(vars) && Object.keys(vars).length <= 64, 'expected at most 64 variables');
    requireThat(Array.isArray(constraints) && constraints.length > 0 && constraints.length <= 128, 'expected 1..128 constraints');
    requireThat((cases || []).reduce((n,c) => n+c.length, constraints.length) <= 128, 'shared constraint budget exceeded');
    const symbols = new Map();
    const program = ['(set-logic QF_LIA)', '(set-option :produce-models true)'];
    if (core) program.unshift('(set-option :produce-unsat-cores true)');
    for (const [name, type] of Object.entries(vars)) {
        requireThat(/^[A-Za-z][A-Za-z0-9_]{0,47}$/.test(name) && !Object.hasOwn(Object.prototype, name), 'invalid variable name');
        requireThat(type === 'Bool' || type === 'Int', 'expected Bool or Int');
        const id = 'v' + symbols.size;
        symbols.set(name, { type, text:id, eval:m => m.get(id) });
        program.push(`(declare-const ${id} ${type})`);
    }
    let nodes = 0;
    function expr(x, depth) {
        requireThat(++nodes <= 1024 && depth <= 32, 'expression budget exceeded');
        if (typeof x === 'boolean') return { type:'Bool', text:String(x), eval:() => x };
        if (Number.isSafeInteger(x)) return { type:'Int', text:integer(x), eval:() => BigInt(x) };
        if (Array.isArray(x) && x[0] === 'ite') {
            requireThat(x.length === 4, 'ite expects a condition and two alternatives');
            const [test,yes,no] = x.slice(1).map(a => expr(a,depth+1));
            requireThat(test.type === 'Bool' && yes.type === no.type, 'ite operand type mismatch');
            return {type:yes.type, text:`(ite ${test.text} ${yes.text} ${no.text})`,
                eval:m => test.eval(m) ? yes.eval(m) : no.eval(m)};
        }
        if (typeof x === 'string') {
            requireThat(symbols.has(x), 'undeclared variable');
            return symbols.get(x);
        }
        requireThat(Array.isArray(x) && ops.has(x[0]), 'expected variable, safe integer, boolean or supported prefix array');
        const op = x[0];
        requireThat(x.length === (op === 'not' ? 2 : 3), 'wrong operator arity');
        if (op === '*') requireThat(Number.isSafeInteger(x[1]) || Number.isSafeInteger(x[2]), 'nonlinear multiplication');
        const [input, type, evaluate] = ops.get(op);
        const args = x.slice(1).map(a => expr(a, depth+1));
        requireThat(args.every(a => a.type === (input || args[0].type)), 'operand type mismatch');
        return { type, text:`(${op === '!=' ? 'distinct' : op} ${args.map(a => a.text).join(' ')})`,
            eval:m => evaluate(...args.map(a => a.eval(m))) };
    }
    const assertion = x => {
        const a = expr(x,0);
        requireThat(a.type === 'Bool', 'expected Boolean constraint');
        return a;
    };
    const assertions = constraints.map(assertion);
    const groups = cases?.map(c => c.map(assertion));
    const direction = goals[0];
    const objective = direction && expr(spec[direction],0);
    if (objective) requireThat(objective.type === 'Int', 'expected integer objective');
    const emit = (a,i) => `(assert ${core ? `(! ${a.text} :named a${i})` : a.text})`;
    program.push(...assertions.map(emit));
    const ids = [...symbols.values()].map(s => s.text);
    return {timeoutMs, symbols, assertions, groups, core, direction, objective, emit,
        script:program.join('\n')+'\n', values:ids.length ? `(get-value (${ids.join(' ')}))\n` : ''};
}

// Core indices refer to base.concat(currentCase), never other cases or user strings.
function receipt(plan, output) {
    const bad = unknown('invalid-response');
    const text = output.trim();
    if (plan.core && /^unsat\s/.test(text)) {
        const list = text.slice(5).trim();
        if (!/^\(\s*a\d{1,3}(?:\s+a\d{1,3})*\s*\)$/.test(list)) return bad;
        const ids = list.slice(1,-1).trim().split(/\s+/);
        const core = ids.map(id => Number(id.slice(1)));
        if (new Set(core).size !== core.length || core.some((v,i) => v >= plan.assertions.length || ids[i] !== 'a'+v)) return bad;
        return {status:'unsat',core:core.sort((a,b)=>a-b)};
    }
    if (text === 'unsat' && !plan.core) return { status:'unsat' };
    if (text === 'unknown') return unknown('solver-unknown');
    if (!/^sat(?:\s|$)/.test(text)) return bad;
    const body = text.slice(3).trim();
    const values = new Map();
    if (plan.values) {
        if (!body.startsWith('(') || !body.endsWith(')')) return bad;
        const pair = /\s*\(\s*(v\d+)\s+(true|false|\d{1,512}|\(\s*-\s+\d{1,512}\s*\))\s*\)/y;
        pair.lastIndex = 1;
        for (let i=0; i<plan.symbols.size; ++i) {
            const hit = pair.exec(body);
            if (!hit || values.has(hit[1])) return bad;
            const raw = hit[2];
            values.set(hit[1], raw === 'true' || raw === 'false' ? raw === 'true' : BigInt(raw.replace(/[()\s]/g,'')));
        }
        if (body.slice(pair.lastIndex).trim() !== ')') return bad;
    } else if (body) return bad;
    const model = {};
    for (const [name, sym] of plan.symbols) {
        const v = values.get(sym.text);
        if (typeof v !== (sym.type === 'Int' ? 'bigint' : 'boolean')) return bad;
        // Preserve arbitrary precision across JSON RPC. Unsafe integers are decimal strings.
        model[name] = portable(v);
    }
    if (!plan.assertions.every(a => a.eval(values))) return unknown('invalid-model');
    if (Buffer.byteLength(JSON.stringify(model)) > 8192) return unknown('output-limit');
    return { status:'sat', model };
}

// Only generated commands cross the pipe. Each yield consumes one framed reply.
function* dialogue(plan) {
    const results = [];
    let prefix = plan.script;
    for (const extra of plan.groups || [[]]) {
        const frame = {...plan, assertions:plan.assertions.concat(extra)};
        const local = extra.map((a,i) => plan.emit(a,plan.assertions.length+i));
        let request = prefix + '(push 1)\n' + local.join('\n') + '\n';
        if (plan.objective) request += `(push 1)\n(${plan.direction} ${plan.objective.text})\n`;
        const status = yield request + '(check-sat)\n';
        if (!['sat','unsat','unknown'].includes(status)) return unknown('invalid-response');
        const detail = status === 'sat' ? plan.values : status === 'unsat' && plan.core ? '(get-unsat-core)\n' : '';
        let result = receipt(frame, detail ? status + '\n' + (yield detail) : status);
        if (result.status === 'unknown' && status !== 'unknown') return result;
        prefix = '';
        if (plan.objective) {
            prefix = '(pop 1)\n'; // remove Optimize before asking an ordinary strict-improvement question
            if (result.status === 'sat') {
                const values = new Map();
                for (const [name,sym] of plan.symbols) values.set(sym.text,
                    sym.type === 'Int' ? BigInt(result.model[name]) : result.model[name]);
                const candidate = plan.objective.eval(values);
                const cmp = plan.direction === 'minimize' ? '<' : '>';
                const better = yield prefix + `(assert (${cmp} ${plan.objective.text} ${integer(candidate)}))\n(check-sat)\n`;
                prefix = '';
                if (better === 'unsat') result.optimum = portable(candidate);
                else if (better === 'sat' || better === 'unknown') result = unknown('optimum-unconfirmed');
                else return unknown('invalid-response');
            }
        }
        results.push(result);
        prefix += '(pop 1)\n';
    }
    return plan.groups ? {status:'batch',results} : results[0];
}

function run(plan, binary, ms, signal) {
    if (signal.aborted) return Promise.resolve(unknown('cancelled'));
    if (ms < 1) return Promise.resolve(unknown('timeout'));
    if (!binary) return Promise.resolve(unknown('not-configured'));
    if (!path.isAbsolute(binary) || (process.platform === 'win32' && !/^[a-z]:[\\/].*\.exe$/i.test(binary)))
        return Promise.resolve(unknown('invalid-binary-path'));
    if (active >= 2) return Promise.resolve(unknown('busy'));
    return new Promise(resolve => {
        let child;
        try {
            // -memory is a Z3 allocator budget, not a hard OS RSS limit.
            child = spawn(binary, ['-in','-smt2','-memory:128',`-t:${ms}`], {
                cwd:path.dirname(binary), windowsHide:true, shell:false, stdio:'pipe',
                env:process.platform === 'win32' ? { SystemRoot:process.env.SystemRoot } : { LC_ALL:'C' },
            });
        } catch { resolve(unknown('unavailable')); return; }
        active++;
        let output = '', bytes = 0, result, failure, seq = 0;
        const exchange = dialogue(plan);
        function advance(reply) {
            const next = exchange.next(reply);
            if (next.done) {
                result = next.value;
                child.stdin.end('(exit)\n');
            } else child.stdin.write(next.value + `(echo "frame${++seq}")\n`);
        }
        function stop(reason) {
            if (failure) return;
            failure = reason;
            child.kill('SIGKILL');
        }
        const cancel = () => stop('cancelled');
        const timer = setTimeout(() => stop('timeout'), ms);
        signal.addEventListener('abort', cancel, { once:true });
        child.on('error', () => stop('unavailable'));
        for (const stream of [child.stdin,child.stdout,child.stderr]) stream.on('error', () => stop('io-error'));
        child.stderr.on('data', () => stop('solver-error'));
        child.stdout.on('data', chunk => {
            if (failure) return;
            if ((bytes += chunk.length) > MAX_OUTPUT) return stop('output-limit');
            output += chunk.toString('latin1');
            const marker = /(?:^|\n)frame(\d+)\r?\n/.exec(output);
            if (!marker) return;
            if (result || marker[1] !== String(seq) || marker.index + marker[0].length !== output.length)
                return stop('invalid-response');
            const frame = output.slice(0,marker.index).trim();
            output = '';
            try { advance(frame); } catch { stop('invalid-response'); }
        });
        child.once('close', code => {
            active--;
            clearTimeout(timer);
            signal.removeEventListener('abort', cancel);
            if (failure || code !== 0 || !result) return resolve(unknown(failure || 'solver-error'));
            if (output.trim()) return resolve(unknown('invalid-response'));
            resolve(result);
        });
        advance();
    });
}

function createSolver({ signal, deadlineAt = Infinity } = {}) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once:true });
    let calls = 0, remaining = 3000;
    return {
        async solve(spec) {
            if (++calls > 16) return unknown('call-limit');
            const plan = compile(spec);
            if (plan.groups) {
                if (calls + plan.groups.length - 1 > 16) return unknown('call-limit');
                calls += plan.groups.length - 1;
            }
            const ms = Math.min(plan.timeoutMs, remaining, Math.floor(deadlineAt - Date.now()));
            if (ms < 1) return unknown('timeout');
            remaining -= ms;
            const start = performance.now();
            try { return await run(plan, getSetting('PROJECTFORGE_Z3_BINARY'), ms, controller.signal); }
            finally { remaining += Math.max(0, ms - Math.ceil(performance.now() - start)); }
        },
        dispose() { signal?.removeEventListener('abort', cancel); cancel(); },
    };
}

module.exports = { createSolver, compile, receipt };
