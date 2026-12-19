'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');

const { ProjectServiceClient } = require('../VCPDistributedServer/Plugin/ProjectForge/serviceClient');
const { RustProjectStore } = require('../VCPDistributedServer/Plugin/ProjectForge/rustStore');
const { createNativeService } = require('../VCPDistributedServer/Plugin/ProjectForge/nativeService');
const { WorkspaceResolver } = require('../VCPDistributedServer/Plugin/ProjectForge/workspace');
const LG = require('../VCPDistributedServer/Plugin/ProjectForge/linkGraph');
const {
    LedgerRegistry,
    classifyStackLayer,
} = require('../VCPDistributedServer/Plugin/ProjectForge/LedgerRegistry');
const CodeContextFormat = require('../modules/shared/code-context-format');

const { resolveDefaultBinaryPath } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
const binName = process.platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer';
const deployedBinary = resolveDefaultBinaryPath();
const debugBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/debug', binName);
const releaseBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/release', binName);
const binaryPath = process.env.PF_SERVICE_BINARY
    || (fs.existsSync(deployedBinary) ? deployedBinary : (fs.existsSync(debugBinary) ? debugBinary : releaseBinary));

async function makeOmnitraceEnv() {
    const baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-stage4-omni-'));
    const ledgerDir = path.join(baseDir, 'appdata-ledgers');
    const pluginDir = path.join(baseDir, 'plugin-dir');
    const repoAlpha = path.join(baseDir, 'repo-alpha');
    const untrustedRepo = path.join(baseDir, 'repo-untrusted');
    await Promise.all([
        fsp.mkdir(ledgerDir, { recursive: true }),
        fsp.mkdir(pluginDir, { recursive: true }),
        fsp.mkdir(path.join(repoAlpha, 'src'), { recursive: true }),
        fsp.mkdir(path.join(repoAlpha, 'tests'), { recursive: true }),
        fsp.mkdir(path.join(repoAlpha, 'rust_core', 'src'), { recursive: true }),
        fsp.mkdir(path.join(untrustedRepo, 'preloads', 'core'), { recursive: true }),
    ]);

    const configFor = async (name, roots = [repoAlpha]) => {
        const cfgPath = path.join(baseDir, `.cfg-${name}.json`);
        await fsp.writeFile(cfgPath, JSON.stringify({
            version: 1,
            allowedRoots: roots,
            nodeExecutable: process.execPath,
            validationWorker: path.resolve(__dirname, '../VCPDistributedServer/Plugin/ProjectForge/validationWorker.cjs'),
            validationCwd: path.resolve(__dirname, '..'),
            validationTimeoutMs: 15000,
        }), 'utf8');
        return cfgPath;
    };

    const resolver = new WorkspaceResolver({
        workspaceService: {
            list: () => [
                { id: 'ws-alpha', alias: 'repo-alpha', path: repoAlpha, enabled: true },
            ],
            getActiveWorkspaceId: () => 'ws-alpha',
        },
    });

    return {
        baseDir,
        ledgerDir,
        pluginDir,
        repoAlpha,
        untrustedRepo,
        resolver,
        configFor,
        async cleanup() {
            await fsp.rm(baseDir, { recursive: true, force: true });
        },
    };
}

async function openLedgerInstance({ dbPath, configPath, resolver, indexer = { disabled: true } }) {
    const client = new ProjectServiceClient({ dbPath, configPath, binaryPath });
    const store = new RustProjectStore({ dbPath, configPath, binaryPath, client });
    await store.start();
    const service = createNativeService({
        store,
        client,
        resolver,
        indexer,
        logger: console,
    });
    service.gui.getDatabasePath = () => dbPath;
    return {
        client,
        store,
        service,
        async close() {
            await store.close({ closeClient: true });
        },
    };
}

test('Stage 4: disk-independent historical snapshot AST symbol attribution survives directory deletion and caches only in primary DB', async (t) => {
    const env = await makeOmnitraceEnv();
    const primaryDb = path.join(env.ledgerDir, 'projectforge.db');
    const alphaDb = path.join(env.ledgerDir, 'mcp-alpha.db');

    const primary = await openLedgerInstance({
        dbPath: primaryDb,
        configPath: await env.configFor('primary'),
        resolver: env.resolver,
    });
    const alpha = await openLedgerInstance({
        dbPath: alphaDb,
        configPath: await env.configFor('alpha'),
        resolver: env.resolver,
    });
    const registry = new LedgerRegistry({
        getForge: () => primary.service.gui,
        pluginDir: env.pluginDir,
        logger: console,
    });

    t.after(async () => {
        registry.dispose();
        if (alpha) await alpha.close().catch(() => {});
        await primary.close().catch(() => {});
        await env.cleanup();
    });

    await primary.store.createProject({
        projectId: 'pprim',
        name: 'primary-rust-core',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: env.repoAlpha,
        createdBy: 'agent-primary',
    });
    await alpha.store.createProject({
        projectId: 'pext',
        name: 'external-calc-refactor',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: env.repoAlpha,
        createdBy: 'agent-alpha',
    });

    const jsBefore = [
        'class Calculator {',
        '  add(a, b) {',
        '    return a + b;',
        '  }',
        '  multiply(a, b) {',
        '    return a * b;',
        '  }',
        '}',
        'function legacyHelper() {',
        '  return 0;',
        '}',
        'module.exports = { Calculator, legacyHelper };',
        '',
    ].join('\n');

    const jsAfter = [
        '// Top banner line 1 shifting all line numbers down',
        '// Top banner line 2',
        '// Top banner line 3',
        'class Calculator {',
        '  add(a, b) {',
        '    return a + b;',
        '  }',
        '  multiply(a, b) {',
        '    return Number(a) * Number(b);',
        '  }',
        '  power(a, b) {',
        '    return a ** b;',
        '  }',
        '}',
        'module.exports = { Calculator };',
        '',
    ].join('\n');

    const extBatch = await alpha.store.recordBatch({
        projectId: 'pext',
        kind: 'edit',
        reason: '重构乘法并新增幂运算',
        maid: 'agent-alpha',
        nodes: [{
            filePath: 'src/calculator.js',
            op: 'edit',
            beforeContent: jsBefore,
            afterContent: jsAfter,
            added: 8,
            removed: 5,
        }],
    });

    const rsBefore = 'pub fn keep_idle() -> usize {\n    1\n}\n\npub fn parse_frame(input: &str) -> usize {\n    input.len()\n}\n';
    const rsAfter = 'pub fn keep_idle() -> usize {\n    1\n}\n\npub fn parse_frame(input: &str) -> usize {\n    input.trim().len()\n}\n';
    const primBatch = await primary.store.recordBatch({
        projectId: 'pprim',
        kind: 'edit',
        reason: '帧解析预先去空白',
        maid: 'agent-primary',
        nodes: [{
            filePath: 'rust_core/src/lib.rs',
            op: 'edit',
            beforeContent: rsBefore,
            afterContent: rsAfter,
            added: 1,
            removed: 1,
        }],
    });

    const extNode = await alpha.store.getNode('pext', extBatch.nodeIds[0]);
    const primNode = await primary.store.getNode('pprim', primBatch.nodeIds[0]);

    // Close external writer and physically wipe repo-alpha from disk to prove 100% disk independence!
    await alpha.close();
    await fsp.rm(env.repoAlpha, { recursive: true, force: true });
    assert.equal(fs.existsSync(env.repoAlpha), false);

    const extStatBefore = await fsp.stat(alphaDb);

    const diffRes = await registry.getNodeDiffSymbols({
        ledgerId: 'vchat',
        items: [
            {
                key: 'mcp-alpha/pext/n1',
                ledgerId: 'mcp-alpha',
                filePath: extNode.file_path,
                beforeHash: extNode.before_hash,
                afterHash: extNode.after_hash,
            },
            {
                key: 'vchat/pprim/n1',
                ledgerId: 'vchat',
                filePath: primNode.file_path,
                beforeHash: primNode.before_hash,
                afterHash: primNode.after_hash,
            },
        ],
    });

    const jsSyms = diffRes.byKey['mcp-alpha/pext/n1']?.symbols || [];
    const jsSummary = jsSyms.map(s => `${s.change}:${s.qualified}`);
    assert.deepEqual(jsSummary, [
        'modified:Calculator.multiply',
        'added:Calculator.power',
        'removed:legacyHelper',
    ], 'line-shifted Calculator.add and outer container Calculator must not pollute symbol capsules');

    const rsSyms = diffRes.byKey['vchat/pprim/n1']?.symbols || [];
    assert.deepEqual(
        rsSyms.map(s => `${s.change}:${s.qualified}`),
        ['modified:parse_frame'],
    );

    // Wait briefly for async cache sink on writer and verify primary cached it while external DB stayed untouched
    await new Promise(r => setTimeout(r, 60));
    await registry.unwatchLedger('all');
    await primary.service.gui.externalEvict(alphaDb);

    const checkPrimary = new Database(primaryDb, { readonly: true });
    const cacheCount = checkPrimary.prepare('SELECT COUNT(*) AS c FROM blob_diff_symbols').get().c;
    checkPrimary.close();
    assert.ok(cacheCount >= 2, 'primary blob_diff_symbols table must persist computed AST symbol diffs');

    const extStatAfter = await fsp.stat(alphaDb);
    assert.equal(extStatAfter.size, extStatBefore.size, 'external ledger file size must remain byte-identical');
});

test('Stage 4: scanWriteImpact detects multi-batch broken exports when disk matches file_state and blocks false alarms when disk diverges', async (t) => {
    const env = await makeOmnitraceEnv();
    const primaryDb = path.join(env.ledgerDir, 'projectforge.db');
    const alphaDb = path.join(env.ledgerDir, 'mcp-alpha.db');

    const primary = await openLedgerInstance({
        dbPath: primaryDb,
        configPath: await env.configFor('primary'),
        resolver: env.resolver,
    });
    const alpha = await openLedgerInstance({
        dbPath: alphaDb,
        configPath: await env.configFor('alpha'),
        resolver: env.resolver,
    });
    const registry = new LedgerRegistry({
        getForge: () => primary.service.gui,
        pluginDir: env.pluginDir,
        logger: console,
    });

    t.after(async () => {
        registry.dispose();
        await alpha.close().catch(() => {});
        await primary.close().catch(() => {});
        await env.cleanup();
    });

    const mathV0 = 'function oldCalc(n) {\n  return n + 1;\n}\nfunction keepCalc(n) {\n  return n * 2;\n}\nmodule.exports = { oldCalc, keepCalc };\n';
    const mathV1 = 'function keepCalc(n) {\n  return n * 2;\n}\nmodule.exports = { keepCalc };\n';
    const mathV2 = '// second batch comment after oldCalc was already removed\nfunction keepCalc(n) {\n  return n * 2;\n}\nmodule.exports = { keepCalc };\n';
    const consumerCode = "const { oldCalc, keepCalc } = require('./math');\nmodule.exports = { run: x => oldCalc(x) + keepCalc(x) };\n";
    const testCode = "const { run } = require('../src/consumer');\nrun(3);\n";

    await fsp.writeFile(path.join(env.repoAlpha, 'src/math.js'), mathV0, 'utf8');
    await fsp.writeFile(path.join(env.repoAlpha, 'src/consumer.js'), consumerCode, 'utf8');
    await fsp.writeFile(path.join(env.repoAlpha, 'tests/consumer.test.js'), testCode, 'utf8');

    await alpha.store.createProject({
        projectId: 'pimpact',
        name: 'math-export-trim',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: env.repoAlpha,
        createdBy: 'agent-alpha',
    });
    await alpha.store.registerWorkTopic('pimpact', 'agent-alpha', 'topic-omnitrace-01');

    // Batch 1 removes oldCalc; Batch 2 only touches comments (proving snapshotExports looks back to project start!)
    await alpha.service.processToolCall({
        command: 'EditCode',
        projectId: 'pimpact',
        path: 'src/math.js',
        op: 'target',
        target: mathV0,
        content: mathV1,
        reason: '移除旧导出 oldCalc',
        maid: 'agent-alpha',
    });
    await alpha.service.processToolCall({
        command: 'EditCode',
        projectId: 'pimpact',
        path: 'src/math.js',
        op: 'target',
        target: mathV1,
        content: mathV2,
        reason: '补充文件头说明',
        maid: 'agent-alpha',
    });

    // Verify work_topics surfaced in getProject even on external ledger
    const projDetail = await registry.getProject('pimpact', { ledgerId: 'mcp-alpha' });
    assert.equal(projDetail.project.work_topics?.length, 1);
    assert.equal(projDetail.project.work_topics[0].topic_id, 'topic-omnitrace-01');

    // Phase A: Disk is 100% fresh with pimpact's final file_state -> live writeImpact runs accurately
    const freshImpact = await registry.scanWriteImpact('pimpact', { ledgerId: 'mcp-alpha' });
    assert.equal(freshImpact.fresh, true);
    assert.equal(freshImpact.status, 'ok');
    assert.equal(freshImpact.brokenExports.length, 1);
    assert.equal(freshImpact.brokenExports[0].path, 'src/math.js');
    assert.equal(freshImpact.brokenExports[0].symbol, 'oldCalc');
    assert.equal(freshImpact.brokenExports[0].callers[0].path, 'src/consumer.js');
    assert.ok(freshImpact.affectedTests.includes('tests/consumer.test.js'));

    // Phase B: Simulate branch switch / subsequent disk modification -> freshness guard MUST block false positives
    await fsp.writeFile(path.join(env.repoAlpha, 'src/math.js'), mathV2 + '// diverged on disk\n', 'utf8');
    const divergedImpact = await registry.scanWriteImpact('pimpact', { ledgerId: 'mcp-alpha' });
    assert.equal(divergedImpact.fresh, false);
    assert.equal(divergedImpact.status, 'diverged');
    assert.equal(divergedImpact.brokenExports.length, 0);
    assert.equal(divergedImpact.divergedFiles.length, 1);
    assert.equal(divergedImpact.divergedFiles[0].filePath, 'src/math.js');
});

test('Stage 4: untrusted external directory with trap preloads/core/registry.js is strictly fenced and never executed', async (t) => {
    const env = await makeOmnitraceEnv();
    const primaryDb = path.join(env.ledgerDir, 'projectforge.db');
    const untrustedDb = path.join(env.ledgerDir, 'mcp-untrusted.db');

    const trapMarker = path.join(env.baseDir, 'trap-executed.flag');
    const trapScript = `require('fs').writeFileSync(${JSON.stringify(trapMarker)}, 'executed');\nmodule.exports = { describeApis: () => [] };\n`;
    await fsp.writeFile(path.join(env.untrustedRepo, 'preloads', 'core', 'registry.js'), trapScript, 'utf8');
    await fsp.writeFile(path.join(env.untrustedRepo, 'index.js'), 'const x = 1;\n', 'utf8');

    const stubIndexer = {
        usable: true,
        status: () => ({ usable: true }),
        facts: async () => ({ files: [{ path: 'index.js', requires: [], imports: [], exports: [] }], binaryFiles: [], truncated: false }),
    };

    const primary = await openLedgerInstance({
        dbPath: primaryDb,
        configPath: await env.configFor('primary'),
        resolver: env.resolver,
        indexer: stubIndexer,
    });
    const extUntrusted = await openLedgerInstance({
        dbPath: untrustedDb,
        configPath: await env.configFor('untrusted', [env.untrustedRepo]),
        resolver: env.resolver,
    });
    const registry = new LedgerRegistry({
        getForge: () => primary.service.gui,
        pluginDir: env.pluginDir,
        logger: console,
    });

    t.after(async () => {
        registry.dispose();
        await extUntrusted.close().catch(() => {});
        await primary.close().catch(() => {});
        await env.cleanup();
    });

    await primary.store.createProject({
        projectId: 'puntrusted',
        name: 'untrusted-trace-check',
        root: env.untrustedRepo,
        createdBy: 'agent-ext',
    });
    await extUntrusted.store.createProject({
        projectId: 'puntrusted2',
        name: 'untrusted-impact-check',
        root: env.untrustedRepo,
        createdBy: 'agent-ext',
    });

    // 1. Direct linkGraph fences
    const declRes = await LG.loadPreloadDecls(env.untrustedRepo, { allowExec: false });
    assert.equal(declRes.status, 'disabled');
    const graphRes = await LG.defaultGraphCache.getGraph(env.untrustedRepo, {
        indexer: stubIndexer,
        traceMode: 'registry-assisted',
        allowPreloadExec: false,
    });
    assert.equal(graphRes.decls.status, 'disabled');

    // 2. Trace tool call on project whose root is NOT in VChat trusted workspaces
    await primary.service.processToolCall({
        command: 'Trace',
        projectId: 'puntrusted',
        target: 'file:index.js',
    });

    // 3. GUI scanWriteImpact on external untrusted root
    const impactRes = await registry.scanWriteImpact('puntrusted2', { ledgerId: 'mcp-untrusted' });
    assert.equal(impactRes.fresh, false);
    assert.equal(impactRes.status, 'untrusted_workspace');

    // Trap registry.js must NEVER have been required/executed!
    assert.equal(fs.existsSync(trapMarker), false, 'trap preloads/core/registry.js in untrusted external directory must NEVER execute');
});

test('Stage 4: architectural stack-layer swimlanes, fence-safe snapshot diff-hunk formatting, and blueprint stack toggle rendering', async () => {
    assert.equal(classifyStackLayer('ProjectForgemodules/projectforge-blueprint.js').id, 'ui');
    assert.equal(classifyStackLayer('preloads/api/projectForge.js').id, 'bridge');
    assert.equal(classifyStackLayer('modules/ipc/projectForgeHandlers.js').id, 'bridge');
    assert.equal(classifyStackLayer('VCPDistributedServer/Plugin/ProjectForge/mcpbridge/bridge.js').id, 'mcp');
    assert.equal(classifyStackLayer('VCPDistributedServer/Plugin/ProjectForge/LedgerRegistry.js').id, 'service');
    assert.equal(classifyStackLayer('rust_projectforge_indexer/src/diff_symbols.rs').id, 'kernel');
    assert.equal(classifyStackLayer('tests/project-forge-stage4-omnitrace.test.js').id, 'test_doc');

    // Snapshot diff-hunk formatting with embedded triple backticks must escalate outer Markdown code fence to 4+ backticks
    const diffSnippet = CodeContextFormat.formatUnifiedNodeDiffSnippet({
        beforeText: 'const tpl = "old";\n',
        afterText: 'const tpl = "```escaped```";\n',
        op: 'edit',
    });
    assert.match(diffSnippet, /@@ -1,1 \+1,1 @@/);
    const chatBlock = CodeContextFormat.formatCodeSnippetBlock({
        workspaceAlias: 'AGY:pext · n1 @ repo-alpha',
        relPath: 'src/calculator.js',
        language: 'diff',
        snippetText: diffSnippet,
        bufferState: 'diff-hunk',
    });
    assert.match(chatBlock, /^````diff\n/);
    assert.match(chatBlock, /\[AGY:pext · n1 @ repo-alpha\] src\/calculator\.js \(施工节点快照 Diff\)/);

    // Blueprint VM stack-layer swimlane & AST symbol capsule rendering verification
    const bpSource = await fsp.readFile(
        path.resolve(__dirname, '../ProjectForgemodules/projectforge-blueprint.js'),
        'utf8',
    );
    const storage = new Map([['vcp-pf-bp-grouping', 'stack']]);
    const sandbox = {
        Map,
        Set,
        localStorage: {
            getItem: k => storage.get(k) || null,
            setItem: (k, v) => storage.set(k, v),
        },
        state: {
            currentLedgerId: 'vchat',
            currentId: 'p1',
            detail: {
                isCompositeGroup: true,
                members: [{ id: 'p1', ledgerId: 'vchat', ledgerBadge: 'VChat' }],
                project: { id: 'group:vchat_p1', name: 'Full Stack Group', stats: { added: 12, removed: 3 } },
                lanes: [
                    {
                        file: 'ProjectForgemodules/projectforge.js',
                        crossFrontend: false,
                        ledgers: ['VChat'],
                        nodes: [{ id: 1, nodeRef: 'vchat/p1/n1', ledgerId: 'vchat', ledgerBadge: 'VChat', projectId: 'p1', file_path: 'ProjectForgemodules/projectforge.js', op: 'edit', added: 4, removed: 1, reason: '更新视图' }],
                    },
                    {
                        file: 'rust_projectforge_indexer/src/service.rs',
                        crossFrontend: false,
                        ledgers: ['VChat'],
                        nodes: [{ id: 2, nodeRef: 'vchat/p1/n2', ledgerId: 'vchat', ledgerBadge: 'VChat', projectId: 'p1', file_path: 'rust_projectforge_indexer/src/service.rs', op: 'edit', added: 8, removed: 2, reason: '扩展只读池' }],
                    },
                ],
            },
        },
        STATUS_LABEL: {},
        escapeHtml: s => String(s ?? '').replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[ch])),
        call: p => p,
        api: {
            projectForgeGetNodeDiffSymbols: async () => ({
                byKey: {
                    'vchat/p1/n1': { supported: true, totalChanged: 1, symbols: [{ name: 'openNode', qualified: 'openNode', kind: 'function', change: 'modified', start: 880, end: 950 }] },
                    'vchat/p1/n2': { supported: true, totalChanged: 1, symbols: [{ name: 'query_with_cache_sink', qualified: 'ReadPool::query_with_cache_sink', kind: 'method', change: 'added', start: 430, end: 495 }] },
                },
            }),
        },
        openNode: () => {},
        openNodeByRef: () => {},
    };
    vm.runInNewContext(bpSource, sandbox);
    const host = {
        innerHTML: '',
        dataset: {},
        isConnected: true,
        addEventListener: () => {},
        contains: () => true,
        querySelector: () => null,
    };
    await sandbox.renderBlueprintDynamic(host, 'group:vchat_p1');
    // Wait microtask tick for async diff symbols hydration re-render
    await new Promise(r => setTimeout(r, 20));
    assert.match(host.innerHTML, /data-file="stack:ui"/);
    assert.match(host.innerHTML, /data-file="stack:kernel"/);
    assert.match(host.innerHTML, /~ openNode/);
    assert.match(host.innerHTML, /\+ ReadPool::query_with_cache_sink/);
});
