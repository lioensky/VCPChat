'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const editPlan = require('../VCPDistributedServer/Plugin/ProjectForge/editPlan');
const editCapsule = require('../VCPDistributedServer/Plugin/ProjectForge/editCapsule');
const queryUnit = require('../VCPDistributedServer/Plugin/ProjectForge/queryUnit');
const writeImpact = require('../VCPDistributedServer/Plugin/ProjectForge/writeImpact');
const forge = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');

const exe = 'projectforge_indexer' + (process.platform === 'win32' ? '.exe' : '');
const targetDir = path.resolve(__dirname, '../rust_projectforge_indexer/target');
const binary = process.env.PF_SERVICE_BINARY
    || ['debug', 'release'].map(p => path.join(targetDir, p, exe)).find(p => fs.existsSync(p))
    || require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient').resolveDefaultBinaryPath();

async function createRepoFixture(t, files, opts = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-edit-plan-'));
    const wsRoot = path.join(dir, 'ws');
    const subDir = opts.dir ? path.join(wsRoot, opts.dir) : wsRoot;
    fs.mkdirSync(subDir, { recursive: true });
    t.after(async () => {
        await forge._test.resetForTests().catch(() => {});
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    for (const [rel, text] of Object.entries(files)) {
        const full = path.join(subDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, text);
    }
    if (opts.extraWsFiles) {
        for (const [rel, text] of Object.entries(opts.extraWsFiles)) {
            const full = path.join(wsRoot, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, text);
        }
    }
    const ws = { id: 'plan-ws', alias: 'plan', path: wsRoot, enabled: opts.enabled !== false };
    await forge._test.resetForTests();
    forge.initialize({
        dbPath: path.join(dir, 'plan.db'),
        serviceBinaryPath: binary,
        workspaceService: {
            list: () => [ws],
            getActiveWorkspaceId: () => ws.id,
        },
    });
    const made = await forge.processToolCall({
        command: 'CreateProject',
        name: opts.name || 'edit-plan-fixture',
        workspace: ws.alias,
        ...(opts.dir ? { dir: opts.dir } : {}),
        ...(opts.todos ? { todos: opts.todos } : {}),
        maid: 'test',
    });
    const projectId = made.details.project.id;
    const call = (command, args = {}) => forge.processToolCall({ command, projectId, maid: 'test', ...args });
    return {
        ws,
        wsRoot,
        root: subDir,
        projectId,
        call,
        read: rel => fs.readFileSync(path.join(subDir, rel), 'utf8'),
        readBuf: rel => fs.readFileSync(path.join(subDir, rel)),
        write: (rel, text) => fs.writeFileSync(path.join(subDir, rel), text),
    };
}

test('node replacement keeps the exact frame including blank lines, BOM and literal bitwise OR', async t => {
    const cases = [
        ['a.js', '', '\nbar()\n', ''], ['b.js', '\uFEFF', '\r\nbar()\r\n', ''],
        ['c.js', '', '', ''], ['d.js', '', '\n', '(1 | mask)'], ['e.js', '', '\r\n', ''],
    ];
    const f = await createRepoFixture(t, { ...Object.fromEntries(cases.map(([p, pre, post]) => [p, pre + 'foo()' + post])), 'delete.js': 'foo()\nbar()\n' });
    for (const [p, pre, post, replace] of cases) {
        const r = await f.call('Query', { commit: true, reason: 'exact call edit',
            code: 'const u = await q.unit(' + JSON.stringify(p) + '); q.stageEdit(u.calls[0], {replace:' + JSON.stringify(replace) + '}); return 1;' });
        assert.deepEqual(f.readBuf(p), Buffer.from(pre + replace + post), p + ': ' + r.content[0].text);
    }
    await f.call('EditCode', {path:'delete.js', op:'delete', lines:'1-1', reason:'remove line'});
    assert.equal(f.read('delete.js'), 'bar()\n');
});

test('native conflicts: interleaved agents and external snapshots keep original diagnostics', async t => {
    const f = await createRepoFixture(t, { 'a.js': 'function alpha() { return 1; }\nfunction beta() {}\n', 'b.txt':'same\n' });
    const edit = (maid, fields) => f.call('EditCode', { maid, reason: 'guard-test', ...fields });
    const miss = { path:'a.js', target:'no_such_anchor_984', replace:'new' };
    const clean = await edit('B', miss);
    assert.equal(clean.details.recentWrite, undefined);
    const first = await edit('A', { path:'a.js', target:'return 1;', replace:'return 2;' });
    assert.equal(first.details.status, 'ok');
    const failed = await edit('B', miss);
    assert.equal(failed.details.recentWrite?.actor, 'A', failed.content[0].text);
    assert.equal(failed.details.recentWrite.batchId, first.details.batchId);
    assert.match(failed.content[0].text, /target not found/);
    assert.match(failed.content[0].text, /@A · b\d+/);
    assert.equal((await edit('A', miss)).details.recentWrite, undefined);
    const refused = await edit('B', { files: [
        { path:'b.txt', target:'same', replace:'changed' },
        { path:'a.js', symbol:'alpha', content:'function alpha() {}' },
    ] });
    assert.equal(refused.details.code, 'SYMBOL_WRITE_CONFLICT', refused.content[0].text);
    assert.equal(f.read('b.txt'), 'same\n');
    assert.match(f.read('a.js'), /return 2/);
    f.write('a.js', f.read('a.js').replace('return 2', 'return 3'));
    const live = await edit('B', { files:[miss] });
    assert.equal(live.details.recentWrite.external, true);
    assert.equal(live.details.recentWrite.batchId, null);
    assert.match(live.content[0].text, /@外部，未入账/);
    const other = await edit('B', { path:'a.js', symbol:'beta', content:'function beta() { return 4; }' });
    assert.equal(other.details.status, 'ok', other.content[0].text);
    const recorded = await edit('B', miss);
    assert.equal(recorded.details.recentWrite.external, true);
    assert.ok(recorded.details.recentWrite.batchId > first.details.batchId);
    assert.match(recorded.content[0].text, /@外部 · b\d+/);
    assert.match(f.read('a.js'), /return 3/);
    const summary = editPlan.formatRejectionReason({state:'planningRejected', filePath:'a.js',
        outcome:{errors:[{step:1,message:'target not found'}]}, recentWrite: recorded.details.recentWrite});
    assert.match(summary.summary, /target not found.*@外部 · b\d+/);
});

test('architecture boundaries: EditPlan is independent infrastructure, Capsule is a thin shell, queryUnit has no capsule coupling', () => {
    const pfDir = path.resolve(__dirname, '../VCPDistributedServer/Plugin/ProjectForge');
    const editPlanSrc = fs.readFileSync(path.join(pfDir, 'editPlan.js'), 'utf8');
    const editCapsuleSrc = fs.readFileSync(path.join(pfDir, 'editCapsule.js'), 'utf8');
    const queryUnitSrc = fs.readFileSync(path.join(pfDir, 'queryUnit.js'), 'utf8');

    // EditPlan must NOT depend on Capsule or queryUnit (strip comments before checking identifier isolation)
    const editPlanCodeOnly = editPlanSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.doesNotMatch(editPlanSrc, /require\(['"]\.\/editCapsule['"]\)/);
    assert.doesNotMatch(editPlanSrc, /require\(['"]\.\/queryUnit['"]\)/);
    assert.doesNotMatch(editPlanCodeOnly, /\bcapsuleId\b|createCapsuleStore/);

    // EditCapsule must NOT depend on queryUnit or compile patches itself
    assert.doesNotMatch(editCapsuleSrc, /require\(['"]\.\/queryUnit['"]\)/);
    assert.doesNotMatch(editCapsuleSrc, /compileFilePatches|compileStagedPlan/);

    // queryUnit must NOT know about capsules
    assert.doesNotMatch(queryUnitSrc, /\bcapsule\b|\bcapsuleId\b|editCapsule/i);
});

test('editCapsule thin shell: issue, TTL expiry, LRU cap, cross-project/inFlight/replay rejection', async () => {
    let now = 1000;
    const store = editCapsule.createCapsuleStore({ ttlMs: 500, maxCapsules: 2, now: () => now });
    const makePrepared = (projectId, filePath) => ({
        projectId,
        projectRoot: '/repo',
        files: [{ filePath, steps: [{ op: 'target', target: 'a', replace: 'b' }], expectedHash: '0'.repeat(64) }],
        changedPaths: [filePath],
        stepCount: 1,
        previews: [{ filePath, beforeHash: '0'.repeat(64), afterHash: '1'.repeat(64), unchanged: false, added: 1, removed: 1 }],
        totalAdded: 1,
        totalRemoved: 1,
    });

    const d1 = store.issue(makePrepared('p1', 'a.js'));
    assert.match(d1.capsuleId, /^cap_[0-9a-f]{12}$/);
    assert.equal(store.size(), 1);

    // Cross-project lookup rejected
    await assert.rejects(
        () => store.consume(d1.capsuleId, { projectId: 'p2', execute: async () => 'no' }),
        /属于工程 p1/,
    );

    // Concurrent inFlight rejection + terminal consumption
    let releaseFirst;
    const firstPending = store.consume(d1.capsuleId, {
        projectId: 'p1',
        execute: async (capsule, hooks) => {
            assert.equal(capsule.inFlight, true);
            await new Promise(resolve => { releaseFirst = resolve; });
            hooks.onResult({ status: 'ok' });
            return 'done';
        },
    });
    await assert.rejects(
        () => store.consume(d1.capsuleId, { projectId: 'p1', execute: async () => 'dup' }),
        /正在提交中/,
    );
    releaseFirst();
    assert.equal(await firstPending, 'done');
    assert.equal(store.size(), 0);
    await assert.rejects(
        () => store.consume(d1.capsuleId, { projectId: 'p1', execute: async () => 'replay' }),
        /不存在、已过期或已消费/,
    );

    // LRU cap evicts oldest on issue, without evicting oldest when consuming at exact capacity
    const a = store.issue(makePrepared('p1', '1.js'));
    const b = store.issue(makePrepared('p1', '2.js'));
    const c = store.issue(makePrepared('p1', '3.js'));
    assert.equal(store.size(), 2);
    await assert.rejects(
        () => store.consume(a.capsuleId, { projectId: 'p1', execute: async () => 'gone' }),
        /不存在|已过期/,
    );
    const bRes = await store.consume(b.capsuleId, {
        projectId: 'p1',
        execute: async (cap, hooks) => {
            hooks.onResult({ status: 'ok' });
            return cap.changedPaths[0];
        },
    });
    assert.equal(bRes, '2.js');

    // TTL expiry prunes remaining capsule
    now += 600;
    await assert.rejects(
        () => store.consume(c.capsuleId, { projectId: 'p1', execute: async () => 'expired' }),
        /不存在、已过期或已消费/,
    );
    assert.equal(store.size(), 0);
});

test('editPlan.compileStagedPlan + verifyPreparedPreview: compiles node spans via unitStore resolver and fails closed on drift/mismatch', () => {
    const unitStore = queryUnit.createUnitStore();
    const bytes = Buffer.from('function f(x) { return g(x); }\n', 'utf8');
    const callStart = bytes.indexOf('g(x)');
    const callEnd = callStart + 'g(x)'.length;
    const reg = unitStore.register('src/a.js', bytes, {
        calls: [{ start: callStart, end: callEnd, args: [{ start: callStart + 2, end: callStart + 3 }], argListEnd: callEnd, trailingComma: false }],
    });
    const rawPlan = {
        kind: 'pf.editPlan.v1',
        count: 1,
        files: ['src/a.js'],
        edits: [{ index: 0, path: 'src/a.js', handle: reg.calls[0].handle, op: 'node', action: 'appendArg', value: 'ctx' }],
        plan: [{ path: 'src/a.js', edits: [{ handle: reg.calls[0].handle, action: 'appendArg', value: 'ctx' }] }],
    };
    const compiled = editPlan.compileStagedPlan(rawPlan, { resolveNode: unitStore.get });
    assert.equal(compiled.nodePreview, true);
    assert.equal(compiled.plan.length, 1);
    assert.equal(compiled.plan[0].path, 'src/a.js');
    assert.equal(compiled.plan[0].edits[0].content, 'function f(x) { return g(x, ctx); }');

    // Exact match passes
    assert.doesNotThrow(() => editPlan.verifyPreparedPreview(compiled, [{
        filePath: 'src/a.js',
        beforeHash: compiled.plan[0].beforeHash,
        afterHash: compiled.plan[0].afterHash,
    }]));

    // Stale beforeHash or divergent afterHash fails closed
    assert.throws(() => editPlan.verifyPreparedPreview(compiled, [{
        filePath: 'src/a.js',
        beforeHash: 'deadbeef',
        afterHash: compiled.plan[0].afterHash,
    }]), /stale snapshot/);
    assert.throws(() => editPlan.verifyPreparedPreview(compiled, [{
        filePath: 'src/a.js',
        beforeHash: compiled.plan[0].beforeHash,
        afterHash: 'deadbeef',
    }]), /preview byte mismatch/);
});

test('E2E equivalence: Query(commit=true, reason) direct commit matches Query -> EditCode(capsuleId) byte-for-byte on AST unit nodes, ledger, impact hints, todo & Rollback', async t => {
    const baseFiles = {
        'lib/api.js': '\uFEFFexport function send(payload) {\r\n    return payload;\r\n}\r\n',
        'app/caller.js': "import { send } from '../lib/api.js';\nexport function run(x) {\n    return send(x);\n}\n",
        'tests/api.test.js': "const { run } = require('../app/caller.js');\nconsole.log(run(1));\n",
    };
    const script = `
        const defUnit = await q.unit('lib/api.js#send');
        const callers = await q.unitCallers('lib/api.js#send');
        if (!defUnit.def || callers.calls.length !== 1 || callers.truncated) {
            throw new Error('unexpected caller count: ' + callers.calls.length);
        }
        q.stageEdit(defUnit.def, { appendParam: 'opts = {}' });
        for (const c of callers.calls) {
            q.stageEdit(c, { appendArg: '{ trace: true }' });
        }
        return { matched: callers.calls.length, staged: q.stagedEdits().count };
    `;

    // Path A: Direct Query(reason) without creating any capsule
    writeImpact.clearWriteImpactCooldowns();
    const fDirect = await createRepoFixture(t, baseFiles, { name: 'direct-eq', todos: '统一追加 opts 参数' });
    const eventsDirect = [];
    const onDirectChanged = ev => eventsDirect.push(ev);
    forge.events.on('changed', onDirectChanged);
    t.after(() => forge.events.off('changed', onDirectChanged));

    const beforeApiBuf = fDirect.readBuf('lib/api.js');
    const beforeCallerBuf = fDirect.readBuf('app/caller.js');

    // Spy on editCapsules.set to prove direct Query(reason) NEVER creates even a transient capsule
    const directRuntime = forge._test.getRuntime();
    const capsuleMap = directRuntime.facade.runtime.editCapsules;
    let capsuleWrites = 0;
    const origSet = capsuleMap.set.bind(capsuleMap);
    capsuleMap.set = (...args) => {
        capsuleWrites += 1;
        return origSet(...args);
    };
    t.after(() => { capsuleMap.set = origSet; });

    const directRes = await fDirect.call('Query', {
        code: script,
        commit: true,
        reason: '为 send 及其唯一调用方追加 opts 参数',
        todo: '1',
    });
    const directText = directRes.content[0].text;
    const directDetails = directRes.details;

    assert.deepEqual(directDetails.value, { matched: 1, staged: 2 });
    assert.equal(directDetails.committed, true);
    assert.equal(directDetails.stagedCount, 2);
    assert.equal(directDetails.capsule, undefined, 'direct commit must NOT issue a capsule');
    assert.ok(directDetails.commit && directDetails.commit.status === 'ok');
    assert.ok(Number.isInteger(directDetails.batchId) && directDetails.batchId >= 1);
    assert.equal(directDetails.commit.fileCount, 2);
    assert.equal(directDetails.commit.stepCount, 2);

    // Compact receipt: has summary + batch coord + no full ```diff fence
    assert.match(directText, /\[Query 已原子提交\]/);
    assert.match(directText, new RegExp(`b${directDetails.batchId}`));
    assert.doesNotMatch(directText, /```diff/);

    // Verify capsule store remained completely untouched (zero capsules ever created, not even transiently)
    assert.equal(capsuleWrites, 0, 'direct Query(reason) must bypass capsuleStore completely');
    assert.equal(capsuleMap.size, 0);

    // Verify changed event fired for committing Query
    assert.ok(eventsDirect.some(ev => ev.action === 'query' && ev.projectId === fDirect.projectId));

    // Verify todo #1 automatically marked doing
    const directProj = await fDirect.call('GetProject');
    assert.match(directProj.content[0].text, /\[~\] #1/);

    const directApiBuf = fDirect.readBuf('lib/api.js');
    const directCallerBuf = fDirect.readBuf('app/caller.js');
    const directLedgerDiff = (await fDirect.call('Query', {
        code: `return (await q.diff('b${directDetails.batchId}')).map(e => ({ path: e.path, reason: e.reason, patch: e.patch }));`,
    })).details.value;

    // Verify exact Rollback restores original bytes (including BOM + CRLF)
    await fDirect.call('Rollback', { batch: `b${directDetails.batchId}`, reason: 'verify rollback' });
    assert.ok(fDirect.readBuf('lib/api.js').equals(beforeApiBuf));
    assert.ok(fDirect.readBuf('app/caller.js').equals(beforeCallerBuf));

    // Path B: Capsule path Query -> EditCode(capsuleId, reason)
    writeImpact.clearWriteImpactCooldowns();
    const fCap = await createRepoFixture(t, baseFiles, { name: 'capsule-eq', todos: '统一追加 opts 参数' });
    const previewRes = await fCap.call('Query', { code: script });
    assert.ok(previewRes.details.capsule?.capsuleId, previewRes.details.capsuleError);
    assert.equal(previewRes.details.committed, undefined);
    // Disk untouched before EditCode
    assert.ok(fCap.readBuf('lib/api.js').equals(beforeApiBuf));

    const capCommitRes = await fCap.call('EditCode', {
        capsuleId: previewRes.details.capsule.capsuleId,
        reason: '为 send 及其唯一调用方追加 opts 参数',
        todo: '1',
    });
    assert.equal(capCommitRes.details.status, 'ok');
    const capApiBuf = fCap.readBuf('lib/api.js');
    const capCallerBuf = fCap.readBuf('app/caller.js');
    const capLedgerDiff = (await fCap.call('Query', {
        code: `return (await q.diff('b${capCommitRes.details.batchId}')).map(e => ({ path: e.path, reason: e.reason, patch: e.patch }));`,
    })).details.value;

    // Byte-for-byte identical files & identical ledger diff patches
    assert.ok(directApiBuf.equals(capApiBuf), 'lib/api.js must match byte-for-byte between direct and capsule paths');
    assert.ok(directCallerBuf.equals(capCallerBuf), 'app/caller.js must match byte-for-byte between direct and capsule paths');
    assert.equal(directLedgerDiff.length, 2);
    assert.deepEqual(directLedgerDiff, capLedgerDiff, 'ledger diffs (path, reason, unified patch) must be identical');

    // Impact hints equivalence (test hint triggered on both paths when cooldown is cleared)
    assert.equal(
        Boolean(directDetails.commit?.writeImpact || directText.includes('波及测试')),
        Boolean(capCommitRes.details?.writeImpact || capCommitRes.content[0].text.includes('波及测试')),
    );

    // Capsule Rollback also restores original bytes
    await fCap.call('Rollback', { batch: `b${capCommitRes.details.batchId}`, reason: 'verify rollback' });
    assert.ok(fCap.readBuf('lib/api.js').equals(beforeApiBuf));
    assert.ok(fCap.readBuf('app/caller.js').equals(beforeCallerBuf));
});

test('E2E guards: commit/reason orthogonal matrix, safe downgrade, staged=0 empty plan, read-only workspace, scope=workspace, script assertion, syntax gate & ambiguity', async t => {
    const f = await createRepoFixture(t, {
        'a.js': 'const x = 1;\nmodule.exports = { x };\n',
        'b.js': 'const y = 2;\nconst dup = 1;\nconst dup2 = 1;\nmodule.exports = { y };\n',
    }, {
        dir: 'sub',
        extraWsFiles: { 'outside.js': 'const z = 9;\n' },
    });

    const events = [];
    const onChanged = ev => events.push(ev);
    forge.events.on('changed', onChanged);
    t.after(() => forge.events.off('changed', onChanged));

    // 0. Strict commit/reason orthogonal unit checks (parseQueryIntent + isQueryCommitRequested)
    const A = require('../VCPDistributedServer/Plugin/ProjectForge/args');
    assert.deepEqual(A.parseQueryIntent({}), {
        kind: 'preview', commit: false, commitSpecified: false, reason: null, reasonProvided: false, legacyReasonOnly: false,
    });
    assert.deepEqual(A.parseQueryIntent({ reason: '仅预演' }), {
        kind: 'preview', commit: false, commitSpecified: false, reason: '仅预演', reasonProvided: true, legacyReasonOnly: true,
    });
    assert.deepEqual(A.parseQueryIntent({ commit: 'false', reason: '明确预演' }), {
        kind: 'preview', commit: false, commitSpecified: true, reason: '明确预演', reasonProvided: true, legacyReasonOnly: false,
    });
    assert.deepEqual(A.parseQueryIntent({ COMMIT: ' True ', Reason: '文本协议直写' }), {
        kind: 'commit', commit: true, commitSpecified: true, reason: '文本协议直写', reasonProvided: true, legacyReasonOnly: false,
    });
    assert.equal(A.isQueryCommitRequested({ reason: '仅预演' }), false);
    assert.equal(A.isQueryCommitRequested({ commit: 'false', reason: '预演' }), false);
    assert.equal(A.isQueryCommitRequested({ commit: 'true', reason: '提交' }), true);
    assert.equal(A.isQueryCommitRequested({ commit: 'yes', reason: '非法值' }), false);

    // 1a. Invalid commit values are hard-rejected up front with zero disk writes
    for (const badCommit of ['', '   ', 'yes', 'no', '1', '0', 1, 0, null, {}]) {
        await assert.rejects(
            () => f.call('Query', {
                code: "q.stageEdit('a.js', { target: 'const x = 1;', replace: 'const x = 9;' }); return 1;",
                commit: badCommit,
                reason: '非法 commit 值不得写入',
            }),
            /commit/i,
        );
    }
    // 1b. commit=true without reason or with blank/non-string reason is hard-rejected up front
    for (const badReason of [undefined, '', '   ', '\t\n', null, 123, { text: 'bad' }]) {
        await assert.rejects(
            () => f.call('Query', {
                code: "q.stageEdit('a.js', { target: 'const x = 1;', replace: 'const x = 9;' }); return 1;",
                commit: true,
                ...(badReason === undefined ? {} : { reason: badReason }),
            }),
            /reason/i,
        );
    }
    // 1c. Malformed reason even without commit is still rejected (never silently dropped)
    for (const badReason of ['', '   ', null, 123]) {
        await assert.rejects(
            () => f.call('Query', {
                code: "return 1;",
                reason: badReason,
            }),
            /reason/i,
        );
    }
    assert.equal(f.read('a.js'), 'const x = 1;\nmodule.exports = { x };\n');

    // 1d. Legacy reason-only with staged edits safely downgrades to preview + capsule + migration hint (ZERO writes!)
    const legacyPreview = await f.call('Query', {
        code: "q.stageEdit('a.js', { target: 'const x = 1;', replace: 'const x = 9;' }); return { staged: q.stagedEdits().count };",
        reason: '预演将所有请求迁移至新接口，检查影响面，暂不执行',
    });
    assert.equal(legacyPreview.details.intent, 'preview');
    assert.equal(legacyPreview.details.committed, undefined);
    assert.equal(legacyPreview.details.legacyReasonOnly, true);
    assert.equal(legacyPreview.details.proposedReason, '预演将所有请求迁移至新接口，检查影响面，暂不执行');
    assert.ok(legacyPreview.details.capsule?.capsuleId, 'legacy reason-only must issue a preview capsule');
    assert.equal(legacyPreview.details.capsule.proposedReason, '预演将所有请求迁移至新接口，检查影响面，暂不执行');
    assert.match(legacyPreview.content[0].text, /不再隐式写盘/);
    assert.match(legacyPreview.content[0].text, /commit=true/);
    assert.equal(f.read('a.js'), 'const x = 1;\nmodule.exports = { x };\n', 'reason-only Query must NEVER write to disk');
    assert.equal(events.length, 0);

    // 1e. Explicit commit=false and string commit="false" with reason preview cleanly WITHOUT migration warning
    for (const explicitFalse of [false, 'false', ' FALSE ']) {
        const expPreview = await f.call('Query', {
            code: "q.stageEdit('a.js', { target: 'const x = 1;', replace: 'const x = 8;' }); return 1;",
            commit: explicitFalse,
            reason: '显式预演检查 diff',
        });
        assert.equal(expPreview.details.intent, 'preview');
        assert.equal(expPreview.details.committed, undefined);
        assert.equal(expPreview.details.legacyReasonOnly, undefined);
        assert.equal(expPreview.details.proposedReason, '显式预演检查 diff');
        assert.ok(expPreview.details.capsule?.capsuleId);
        assert.equal(expPreview.details.capsule.proposedReason, '显式预演检查 diff');
        assert.equal(expPreview.details.warnings, undefined, `commit=${JSON.stringify(explicitFalse)} must not emit legacy warning`);
        assert.equal(f.read('a.js'), 'const x = 1;\nmodule.exports = { x };\n', `commit=${JSON.stringify(explicitFalse)} must never write`);
    }

    // 2. Valid commit=true + reason with staged=0 skips commit, creates no empty batch, emits no changed event
    const emptyRes = await f.call('Query', {
        code: 'const files = await q.files(); return { count: files.length };',
        commit: true,
        reason: '检查后发现无需修改',
    });
    assert.equal(emptyRes.details.intent, 'commit');
    assert.equal(emptyRes.details.committed, false);
    assert.equal(emptyRes.details.stagedCount, 0);
    assert.equal(emptyRes.details.batchId, undefined);
    assert.equal(emptyRes.details.capsule, undefined);
    assert.match(emptyRes.content[0].text, /staged=0/);
    assert.equal(events.length, 0);
    const histAfterEmpty = await f.call('SearchHistory');
    assert.equal(histAfterEmpty.details.nodes?.length || 0, 0);

    // 3. Query(commit=true) with scope="workspace" is hard-rejected up front
    await assert.rejects(
        () => f.call('Query', {
            scope: 'workspace',
            commit: true,
            reason: '试图跨范围写盘',
            code: "q.stageEdit('outside.js', { target: '9', replace: '0' }); return 1;",
        }),
        /scope="project"/,
    );
    assert.equal(fs.readFileSync(path.join(f.wsRoot, 'outside.js'), 'utf8'), 'const z = 9;\n');

    // 4. Deterministic script assertion failure after q.stageEdit writes nothing & creates no batch/capsule
    await assert.rejects(
        () => f.call('Query', {
            commit: true,
            reason: '断言失败应中止',
            code: `
                q.stageEdit('a.js', { target: 'const x = 1;', replace: 'const x = 99;' });
                throw new Error('guard: unexpected target count');
            `,
        }),
        /unexpected target count/,
    );
    assert.equal(f.read('a.js'), 'const x = 1;\nmodule.exports = { x };\n');

    // 5. Multi-file syntax gate failure rejects entire batch (zero writes across all files, no capsule, no batch)
    const synRes = await f.call('Query', {
        commit: true,
        reason: '故意在第二个文件引入语法错',
        code: `
            q.stageEdit('a.js', { target: 'const x = 1;', replace: 'const x = 42;' });
            q.stageEdit('b.js', { target: 'const y = 2;', replace: 'const y = (((;' });
            return { staged: q.stagedEdits().count };
        `,
    });
    assert.equal(synRes.details.committed, false);
    assert.equal(synRes.details.capsule, undefined);
    assert.ok(synRes.details.commitError);
    assert.match(synRes.content[0].text, /Query 直写未提交/);
    assert.equal(f.read('a.js'), 'const x = 1;\nmodule.exports = { x };\n', 'first valid file must remain untouched on atomic syntax rejection');
    assert.equal(f.read('b.js'), 'const y = 2;\nconst dup = 1;\nconst dup2 = 1;\nmodule.exports = { y };\n');
    assert.equal(events.length, 0);

    // 6. Ambiguous/missing target rejects entire batch with zero writes
    const ambRes = await f.call('Query', {
        commit: true,
        reason: '重复命中拒绝提交',
        code: `
            q.stageEdit('a.js', { target: 'const x = 1;', replace: 'const x = 77;' });
            q.stageEdit('b.js', { target: '= 1;', replace: '= 2;' });
            return { staged: q.stagedEdits().count };
        `,
    });
    assert.equal(ambRes.details.committed, false);
    assert.ok(ambRes.details.commitError);
    assert.equal(f.read('a.js'), 'const x = 1;\nmodule.exports = { x };\n');

    // 7. Read-only workspace (enabled=false): plain read & reason-only preview read work, commit=true is rejected by write gate
    f.ws.enabled = false;
    const roRead = await f.call('Query', { code: "return await q.read('a.js');" });
    assert.match(roRead.details.value, /const x = 1/);
    const roReasonRead = await f.call('Query', { code: "return await q.read('a.js');", reason: '只读环境附带调查说明' });
    assert.match(roReasonRead.details.value, /const x = 1/);
    assert.equal(roReasonRead.details.intent, 'preview');
    await assert.rejects(
        () => f.call('Query', {
            commit: true,
            reason: '只读工作区不应允许直写',
            code: "q.stageEdit('a.js', { target: 'const x = 1;', replace: 'const x = 5;' }); return 1;",
        }),
        /已停用|不可写|只读|工作区/,
    );
    assert.equal(f.read('a.js'), 'const x = 1;\nmodule.exports = { x };\n');
});

test('E2E concurrency: parallel Query(commit=true, reason) calls serialize on projectLane without lost updates', async t => {
    const f = await createRepoFixture(t, {
        'counter.js': 'const a = 1;\nconst b = 2;\nmodule.exports = { a, b };\n',
    });
    const [r1, r2] = await Promise.all([
        f.call('Query', {
            commit: true,
            reason: '并发直写更新 a',
            code: `
                q.stageEdit('counter.js', { target: 'const a = 1;', replace: 'const a = 10;' });
                return 'a';
            `,
        }),
        f.call('Query', {
            commit: 'true',
            reason: '并发直写更新 b（文本协议字符串 true）',
            code: `
                q.stageEdit('counter.js', { target: 'const b = 2;', replace: 'const b = 20;' });
                return 'b';
            `,
        }),
    ]);
    assert.equal(r1.details.committed, true);
    assert.equal(r2.details.committed, true);
    assert.notEqual(r1.details.batchId, r2.details.batchId);
    assert.equal(f.read('counter.js'), 'const a = 10;\nconst b = 20;\nmodule.exports = { a, b };\n');
});

test('E2E equivalence (text steps): Query(commit=true, reason) direct commit matches capsule commit on multi-file text edits & unchanged no-op', async t => {
    const baseFiles = {
        'src/a.js': 'const alpha = 1;\nmodule.exports = { alpha };\n',
        'src/b.js': 'const beta = 2;\nmodule.exports = { beta };\n',
    };
    const script = `
        q.stageEdit('src/a.js', { target: 'const alpha = 1;', replace: 'const alpha = 100;' });
        q.stageEdit('src/b.js', { target: 'const beta = 2;', replace: 'const beta = 200;' });
        return { files: q.stagedEdits().files, count: q.stagedEdits().count };
    `;

    const fDirect = await createRepoFixture(t, baseFiles, { name: 'text-direct' });
    const dRes = await fDirect.call('Query', { code: script, commit: true, reason: '批量更新常量' });
    assert.equal(dRes.details.committed, true);
    assert.equal(dRes.details.capsule, undefined);
    assert.match(dRes.content[0].text, /\[Query 已原子提交\]/);

    // No-op text edit reports unchanged cleanly without creating error
    const noopRes = await fDirect.call('Query', {
        code: "q.stageEdit('src/a.js', { target: 'const alpha = 100;', replace: 'const alpha = 100;' }); return 'noop';",
        commit: true,
        reason: '无净变更测试',
    });
    assert.equal(noopRes.details.committed, false);
    assert.equal(noopRes.details.commit?.status, 'unchanged');
    assert.equal(noopRes.details.commitError, undefined);
    assert.match(noopRes.content[0].text, /无净变更/);

    const fCap = await createRepoFixture(t, baseFiles, { name: 'text-capsule' });
    const pRes = await fCap.call('Query', { code: script });
    const cRes = await fCap.call('EditCode', { capsuleId: pRes.details.capsule.capsuleId, reason: '批量更新常量' });
    assert.equal(cRes.details.status, 'ok');

    assert.equal(fDirect.read('src/a.js'), fCap.read('src/a.js'));
    assert.equal(fDirect.read('src/b.js'), fCap.read('src/b.js'));
});
