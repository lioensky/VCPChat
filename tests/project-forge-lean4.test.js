'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');

const { parseTruthReceipt } = require('../VCPDistributedServer/Plugin/ProjectForge/truthReceipt');
const { formatWriteImpactHint } = require('../VCPDistributedServer/Plugin/ProjectForge/writeImpact');
const evalSymbol = require('../VCPDistributedServer/Plugin/ProjectForge/evalSymbol');
const leanBridge = require('../VCPDistributedServer/Plugin/ProjectForge/leanBridge');
const { IndexerClient, langOf } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');

// Optional live Lake E2E target configured strictly via environment variables (no host-specific paths).
const LIVE_LEAN_ROOT = process.env.PROJECTFORGE_LEAN_TEST_ROOT || '';
const LIVE_LEAN_FILE = process.env.PROJECTFORGE_LEAN_TEST_FILE || '';
const LIVE_LEAN_SYMBOL = process.env.PROJECTFORGE_LEAN_TEST_SYMBOL || '';
const LIVE_LEAN_TACTIC_LINE_PATTERN = process.env.PROJECTFORGE_LEAN_TEST_TACTIC_PATTERN || 'grind';

test('truthReceipt detects Lean sorry fake-green, real errors, clean pass, and ignores non-Lean commands', () => {
    const fakeGreen = parseTruthReceipt({
        cmd: 'lake build MyPkg.Demo.Solution',
        exitCode: 0,
        stdout: "warning: MyPkg/Demo/Solution.lean:40:8: declaration uses 'sorry'\nBuild completed successfully.\n",
        stderr: '',
    });
    assert.equal(fakeGreen?.runner, 'lean');
    assert.equal(fakeGreen?.verdict, 'FAKE_GREEN');
    assert.ok(fakeGreen.fakeGreenReasons.some(r => r.startsWith('CONTAINS_SORRY_')));

    const realFail = parseTruthReceipt({
        cmd: 'lake env lean Foo.lean',
        exitCode: 1,
        stdout: 'Foo.lean:12:4: error: unsolved goals\n',
        stderr: '',
    });
    assert.equal(realFail?.verdict, 'FAIL');

    const cleanPass = parseTruthReceipt({
        cmd: 'lake build MyPkg.Basic',
        exitCode: 0,
        stdout: 'Build completed successfully (4 jobs).\n',
        stderr: '',
    });
    assert.equal(cleanPass?.verdict, 'PASS');

    const nonLean = parseTruthReceipt({
        cmd: 'echo hello',
        exitCode: 0,
        stdout: 'hello\n',
        stderr: '',
    });
    assert.equal(nonLean, null);
});

test('writeImpact renders Lean 4 hot feedback with goals, suggestions, and upstream cascade suppression', () => {
    const text = formatWriteImpactHint({
        leanFeedback: {
            available: true,
            mode: 'dag_incremental_plus_lsp',
            elapsedMs: 1420,
            externalBuildBusy: false,
            timedOut: false,
            files: [
                { path: 'MyPkg/Core/Entropy.lean', verdict: 'PROVED', errors: 0, sorries: 0, linters: 0, items: [] },
                {
                    path: 'MyPkg/Proofs/Main.lean',
                    verdict: 'ERRORS',
                    errors: 1,
                    sorries: 1,
                    linters: 2,
                    suggestions: [{ line: 18, suggestion: 'exact le_rfl' }],
                    items: [{
                        line: 42,
                        column: 6,
                        severity: 'error',
                        category: 'unsolvedGoals',
                        message: 'unsolved goals',
                        hint: 'add `classical` locally',
                        goals: ['n : ℕ\n⊢ n ≤ n + 1'],
                    }],
                },
                { path: 'MyPkg/Proofs/Downstream.lean', verdict: 'BLOCKED_BY_UPSTREAM', errors: 0, sorries: 0, items: [] },
            ],
        },
    });
    assert.match(text, /Lean 4 热态核验/);
    assert.match(text, /DAG incremental \+ warm LSP/);
    assert.match(text, /PROVED \(0 errors · 0 sorry\)/);
    assert.match(text, /Try this: `exact le_rfl`/);
    assert.match(text, /⊢ n ≤ n \+ 1/);
    assert.match(text, /上游同批模块编译未过，暂免级联噪声/);
});

test('leanBridge detects Lake roots and intra-batch upstream module dependencies', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-lean-dag-'));
    try {
        await fsp.writeFile(path.join(tmp, 'lakefile.toml'), 'name = "Demo"\n', 'utf8');
        await fsp.mkdir(path.join(tmp, 'Demo'), { recursive: true });
        const fileA = path.join(tmp, 'Demo', 'A.lean');
        const fileB = path.join(tmp, 'Demo', 'B.lean');
        await fsp.writeFile(fileA, 'theorem a : True := trivial\n', 'utf8');
        await fsp.writeFile(fileB, 'public import Demo.A\ntheorem b : True := a\n', 'utf8');

        assert.equal(leanBridge.findLakeRoot(tmp, fileB), path.resolve(tmp));
        const { upstreamModules, upstreamFiles } = await leanBridge._internal.detectUpstreamInBatch(
            tmp,
            ['Demo/A.lean', 'Demo/B.lean'],
        );
        assert.deepEqual(upstreamModules, ['Demo.A']);
        assert.deepEqual(upstreamFiles, ['Demo/A.lean']);
        assert.equal(evalSymbol.languageOf(fileA), 'lean');
        assert.equal(langOf(fileA), 'lean');
    } finally {
        await fsp.rm(tmp, { recursive: true, force: true });
    }
});

test('IndexerClient accepts .lean via SUPPORTED_EXT and outlines Lean 4 symbols end-to-end', async t => {
    const client = new IndexerClient({ logger: { warn() {} } });
    assert.equal(langOf('MyPkg/Core/Sample.lean'), 'lean');
    assert.equal(langOf('MyPkg/Core/Sample.LEAN'), 'lean');
    assert.equal(client.supports('MyPkg/Core/Sample.lean'), true);
    if (!fs.existsSync(client.binaryPath)) {
        t.skip('Native projectforge_indexer binary not present on this host');
        return;
    }
    try {
        const sample = [
            'namespace MyPkg.Core',
            '/-- Sample theorem docstring. -/',
            'theorem sample_bound (n : Nat) : n ≤ n := by',
            '  exact le_rfl',
            'end MyPkg.Core',
            '',
        ].join('\n');
        const outline = await client.outline(sample, 'MyPkg/Core/Sample.lean');
        assert.ok(outline, 'IndexerClient.outline should return a Lean outline instead of null');
        assert.equal(outline.lang, 'lean');
        assert.equal(outline.hasError, false);
        assert.ok(outline.symbols.some(s => s.qualified === 'MyPkg.Core.sample_bound' && s.kind === 'theorem'));
    } finally {
        await client.stop();
    }
});

test('leanBridge config.env parsing, auto-check gating, and cross-platform env/python resolution priority', async () => {
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-lean-cfg-'));
    try {
        const parsed = leanBridge._internal.parseEnvText(
            '# comment\nPROJECTFORGE_LEAN_AUTO_CHECK=false\nPROJECTFORGE_LEAN_TIMEOUT_MS=18000\nPROJECTFORGE_LEAN_PYTHON="/opt/lean/bin/python"\n',
        );
        assert.equal(parsed.PROJECTFORGE_LEAN_AUTO_CHECK, 'false');
        assert.equal(parsed.PROJECTFORGE_LEAN_TIMEOUT_MS, '18000');
        assert.equal(parsed.PROJECTFORGE_LEAN_PYTHON, '/opt/lean/bin/python');
        assert.equal(leanBridge._internal.isAutoCheckEnabled({}, parsed), false);
        assert.equal(leanBridge._internal.isAutoCheckEnabled({ leanAutoCheck: true }, parsed), true);
        assert.equal(leanBridge._internal.resolveWriteTimeoutMs({}, parsed), 18000);

        const fakePy = path.join(tmp, process.platform === 'win32' ? 'python.exe' : 'python');
        await fsp.writeFile(fakePy, '', 'utf8');
        const fakeElanBin = path.join(tmp, 'elan', 'bin');
        await fsp.mkdir(fakeElanBin, { recursive: true });
        const resolvedPy = leanBridge._internal.resolveLeanPython(tmp, { leanPython: fakePy }, {});
        assert.equal(resolvedPy, path.resolve(fakePy));
        const resolvedEnv = leanBridge._internal.resolveLeanEnv({ elanHome: path.join(tmp, 'elan') }, {});
        assert.equal(resolvedEnv.ELAN_HOME, path.join(tmp, 'elan'));
        assert.ok(String(resolvedEnv.PATH || '').toLowerCase().includes(fakeElanBin.toLowerCase()));
    } finally {
        await fsp.rm(tmp, { recursive: true, force: true });
    }
});

test('E2E hot Lean 4 LSP checkAfterWrite & zero-write EvalSymbol (axioms / tactics / #eval) when PROJECTFORGE_LEAN_TEST_ROOT is set', async t => {
    const targetFile = LIVE_LEAN_ROOT && LIVE_LEAN_FILE
        ? (path.isAbsolute(LIVE_LEAN_FILE) ? LIVE_LEAN_FILE : path.join(LIVE_LEAN_ROOT, LIVE_LEAN_FILE))
        : '';
    if (!LIVE_LEAN_ROOT || !targetFile || !LIVE_LEAN_SYMBOL || !fs.existsSync(targetFile)) {
        t.skip('Set PROJECTFORGE_LEAN_TEST_ROOT, PROJECTFORGE_LEAN_TEST_FILE and PROJECTFORGE_LEAN_TEST_SYMBOL to run live Lake E2E');
        return;
    }
    const shaOf = p => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    const hashBefore = shaOf(targetFile);
    const shortSym = LIVE_LEAN_SYMBOL.split('.').pop();

    try {
        const fb = await leanBridge.checkAfterWrite({
            projectRoot: LIVE_LEAN_ROOT,
            changedAbs: [targetFile],
            timeoutMs: 35_000,
        });
        assert.equal(fb?.available, true, `Lean daemon should be available: ${JSON.stringify(fb)}`);
        assert.equal(fb.files.length, 1);
        assert.equal(fb.files[0].verdict, 'PROVED', `Expected PROVED on target file, got: ${JSON.stringify(fb.files[0])}`);
        assert.equal(fb.files[0].errors, 0);
        assert.equal(fb.files[0].sorries, 0);

        const solLines = fs.readFileSync(targetFile, 'utf8').split(/\r?\n/);
        const thmRe = new RegExp(`^(?:(?:public|private|protected|noncomputable)\\s+)*(?:theorem|lemma)\\s+${shortSym}\\b`);
        const thmStart = solLines.findIndex(l => thmRe.test(l.trim())) + 1;
        const tacticLine = solLines.findIndex((l, idx) => idx >= thmStart && l.trim() === LIVE_LEAN_TACTIC_LINE_PATTERN) + 1;
        assert.ok(thmStart > 0 && tacticLine > thmStart, `Failed to locate ${shortSym} (${thmStart}) / ${LIVE_LEAN_TACTIC_LINE_PATTERN} (${tacticLine})`);

        const axRes = await evalSymbol.evaluate({
            root: LIVE_LEAN_ROOT,
            file: targetFile,
            symbol: LIVE_LEAN_SYMBOL,
            symbolInfo: { start: thmStart, end: tacticLine },
            sourceHash: hashBefore,
            args: { timeoutms: 35000 },
        });
        assert.equal(axRes.status, 'passed', `Axiom check failed: ${JSON.stringify(axRes)}`);
        assert.equal(axRes.value?.axiomVerdict, 'standard');
        assert.ok(Array.isArray(axRes.value?.axioms));

        const tacRes = await evalSymbol.evaluate({
            root: LIVE_LEAN_ROOT,
            file: targetFile,
            symbol: LIVE_LEAN_SYMBOL,
            symbolInfo: { start: thmStart, end: tacticLine },
            sourceHash: hashBefore,
            args: { args: JSON.stringify(['rfl', 'omega', 'grind']), line: tacticLine, timeoutms: 35000 },
        });
        assert.equal(tacRes.status, 'passed', `Multi-tactic trial failed: ${JSON.stringify(tacRes)}`);
        assert.ok(
            tacRes.value?.winningTactic === 'omega' || tacRes.value?.winningTactic === 'grind',
            `Expected omega or grind to close goal, got: ${JSON.stringify(tacRes.value)}`,
        );

        const evalRes = await evalSymbol.evaluate({
            root: LIVE_LEAN_ROOT,
            file: targetFile,
            symbol: LIVE_LEAN_SYMBOL,
            symbolInfo: { start: thmStart, end: tacticLine },
            sourceHash: hashBefore,
            args: { setup: '#eval (2 + 2 : Nat)', timeoutms: 35000 },
        });
        assert.equal(evalRes.status, 'returned', `Eval mode failed: ${JSON.stringify(evalRes)}`);
        assert.match(String(evalRes.value?.output || ''), /\b4\b/);

        assert.equal(shaOf(targetFile), hashBefore, 'Zero-write ScratchPool invariant violated!');
    } finally {
        await leanBridge.cleanup();
    }
});