'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { ProjectServiceClient } = require('../VCPDistributedServer/Plugin/ProjectForge/serviceClient');
const { RustProjectStore } = require('../VCPDistributedServer/Plugin/ProjectForge/rustStore');
const { createNativeService } = require('../VCPDistributedServer/Plugin/ProjectForge/nativeService');
const { WorkspaceResolver } = require('../VCPDistributedServer/Plugin/ProjectForge/workspace');
const {
    LedgerRegistry,
    EMPTY_FILE_SHA256,
} = require('../VCPDistributedServer/Plugin/ProjectForge/LedgerRegistry');

const { resolveDefaultBinaryPath } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
const binName = process.platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer';
const deployedBinary = resolveDefaultBinaryPath();
const debugBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/debug', binName);
const releaseBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/release', binName);
const binaryPath = process.env.PF_SERVICE_BINARY
    || (fs.existsSync(deployedBinary) ? deployedBinary : (fs.existsSync(debugBinary) ? debugBinary : releaseBinary));

function sha256(text) {
    return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}

async function makeTempFederationEnv() {
    const baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-stage3-prov-'));
    const ledgerDir = path.join(baseDir, 'appdata-ledgers');
    const pluginDir = path.join(baseDir, 'plugin-dir');
    const repoAlpha = path.join(baseDir, 'repo-alpha');
    const repoOmega = path.join(baseDir, 'repo-omega');
    await Promise.all([
        fsp.mkdir(ledgerDir, { recursive: true }),
        fsp.mkdir(pluginDir, { recursive: true }),
        fsp.mkdir(path.join(repoAlpha, 'src'), { recursive: true }),
        fsp.mkdir(path.join(repoOmega, 'src'), { recursive: true }),
    ]);

    const configFor = async (name) => {
        const cfgPath = path.join(baseDir, `.cfg-${name}.json`);
        await fsp.writeFile(cfgPath, JSON.stringify({
            version: 1,
            allowedRoots: [repoAlpha, repoOmega],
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
                { id: 'ws-omega', alias: 'repo-omega', path: repoOmega, enabled: true },
            ],
            getActiveWorkspaceId: () => 'ws-alpha',
        },
    });

    return {
        baseDir,
        ledgerDir,
        pluginDir,
        repoAlpha,
        repoOmega,
        resolver,
        configFor,
        async cleanup() {
            await fsp.rm(baseDir, { recursive: true, force: true });
        },
    };
}

async function openLedgerInstance({ dbPath, configPath, resolver }) {
    const client = new ProjectServiceClient({ dbPath, configPath, binaryPath });
    const store = new RustProjectStore({ dbPath, configPath, binaryPath, client });
    await store.start();
    const service = createNativeService({
        store,
        client,
        resolver,
        indexer: { disabled: true },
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

test('Stage 3: 4-hop cross-ledger SHA-256 chain stitching for both modern hashGap and explicit external drift nodes', async (t) => {
    const env = await makeTempFederationEnv();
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

    await primary.store.createProject({
        projectId: 'pmain',
        name: 'primary-workbench',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: env.repoAlpha,
        createdBy: 'agent-primary',
    });
    await alpha.store.createProject({
        projectId: 'palpha',
        name: 'alpha-mcp-task',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: env.repoAlpha,
        createdBy: 'agent-alpha',
    });

    // 1. Primary creates src/engine.js at state v0
    const v0 = 'function compute(x) {\n  return x;\n}\nmodule.exports = { compute };\n';
    const v1 = 'function compute(x) {\n  return x + 1;\n}\nmodule.exports = { compute };\n';
    const v2 = 'function compute(x) {\n  return (x + 1) * 2;\n}\nmodule.exports = { compute };\n';
    const v3 = 'function compute(x) {\n  return (x + 1) * 2 - 3;\n}\nmodule.exports = { compute };\n';
    const v4 = 'function compute(x) {\n  const base = (x + 1) * 2 - 3;\n  return base;\n}\nmodule.exports = { compute };\n';
    const v5 = 'function compute(x) {\n  const base = (x + 1) * 2 - 3;\n  return Math.max(0, base);\n}\nmodule.exports = { compute };\n';

    await primary.service.processToolCall({
        command: 'CreateFile',
        projectId: 'pmain',
        path: 'src/engine.js',
        content: v0,
        reason: '初始化引擎模块',
        maid: 'agent-primary',
    });

    // 2. External MCP ledger alpha performs 4 consecutive edits on src/engine.js (v0 -> v1 -> v2 -> v3 -> v4)
    const steps = [
        [v0, v1, '第一跳：偏移修正'],
        [v1, v2, '第二跳：倍率放大'],
        [v2, v3, '第三跳：零点校准'],
        [v3, v4, '第四跳：提取局部变量'],
    ];
    for (const [prevText, nextText, why] of steps) {
        await alpha.service.processToolCall({
            command: 'EditCode',
            projectId: 'palpha',
            path: 'src/engine.js',
            op: 'target',
            target: prevText,
            content: nextText,
            reason: why,
            maid: 'agent-alpha',
        });
    }

    // 3. Primary edits src/engine.js from v4 -> v5:
    // Rust commit_journal automatically inserts an op='external' pre-commit snapshot (v0 -> v4) before the edit (v4 -> v5)!
    await primary.service.processToolCall({
        command: 'EditCode',
        projectId: 'pmain',
        path: 'src/engine.js',
        op: 'target',
        target: v4,
        content: v5,
        reason: '主库补齐非负下界保护',
        maid: 'agent-primary',
    });

    // 4. Also test direct recordBatch intra-file hashGap (no op='external' row between l0 and l3 -> l4)
    const l0 = 'const STAGE = 0;\n';
    const l1 = 'const STAGE = 1;\n';
    const l2 = 'const STAGE = 2;\n';
    const l3 = 'const STAGE = 3;\n';
    const l4 = 'const STAGE = 4;\n';
    await primary.store.recordBatch({
        projectId: 'pmain',
        kind: 'create',
        reason: '初始化阶段常量',
        maid: 'agent-primary',
        nodes: [{ filePath: 'src/legacy.js', op: 'create', beforeContent: null, afterContent: l0, added: 1, removed: 0 }],
    });
    for (const [beforeC, afterC, why] of [
        [l0, l1, '外部第一跳'],
        [l1, l2, '外部第二跳'],
        [l2, l3, '外部第三跳'],
    ]) {
        await alpha.store.recordBatch({
            projectId: 'palpha',
            kind: 'edit',
            reason: why,
            maid: 'agent-alpha',
            nodes: [{ filePath: 'src/legacy.js', op: 'edit', beforeContent: beforeC, afterContent: afterC, added: 1, removed: 1, reason: why }],
        });
    }
    const gapRec = await primary.store.recordBatch({
        projectId: 'pmain',
        kind: 'edit',
        reason: '主库在无 external 节点情况下直接推进 STAGE=4',
        maid: 'agent-primary',
        nodes: [{ filePath: 'src/legacy.js', op: 'edit', beforeContent: l3, afterContent: l4, added: 1, removed: 1 }],
    });

    const stitched = await registry.stitchProjectProvenance({
        ledgerId: 'vchat',
        projectId: 'pmain',
    });

    // Verify native EditCode's auto-recorded external snapshot stitched across all 4 hops
    const engineProv = Object.values(stitched.byNodeRef).find(p => p.kind === 'external_node' && p.hopCount === 4);
    assert.ok(engineProv, 'auto-recorded external pre-commit snapshot should stitch all 4 hops from mcp-alpha');
    assert.equal(engineProv.status, 'complete');
    assert.equal(engineProv.unattributedPrefixGap, false);
    assert.equal(engineProv.hopCount, 4);
    assert.equal(engineProv.affinity, 'same-file');
    assert.deepEqual(engineProv.maids, ['agent-alpha']);
    assert.equal(engineProv.hops[0].beforeHash, sha256(v0));
    assert.equal(engineProv.hops[3].afterHash, sha256(v4));
    assert.deepEqual(
        engineProv.hops.map(h => h.reason),
        ['第一跳：偏移修正', '第二跳：倍率放大', '第三跳：零点校准', '第四跳：提取局部变量'],
    );

    // Verify direct intra-file hashGap (no external node) stitched across all 3 hops
    const gapNodeRef = `vchat/pmain/n${gapRec.nodeIds[0]}`;
    assert.ok(stitched.hashGapNodeRefs.includes(gapNodeRef), 'direct intra-file hashGap must be recorded in hashGapNodeRefs');
    const legacyProv = stitched.byNodeRef[gapNodeRef];
    assert.ok(legacyProv, 'direct hashGap node should be stitched');
    assert.equal(legacyProv.kind, 'hash_gap');
    assert.equal(legacyProv.status, 'complete');
    assert.equal(legacyProv.hopCount, 3);
    assert.equal(legacyProv.hops[0].beforeHash, sha256(l0));
    assert.equal(legacyProv.hops[2].afterHash, sha256(l3));

    // Verify Composite Group (vchat:pmain + mcp-alpha:palpha) absorbs the redundant external snapshot
    // and forms an unbroken 6-node causal chain (vchat create -> 4 alpha edits -> vchat edit) with zero false hashGap!
    const mergedGroup = await registry.getCompositeGroupView({
        name: 'Primary + Alpha Full Chain',
        members: [
            { ledgerId: 'vchat', projectId: 'pmain' },
            { ledgerId: 'mcp-alpha', projectId: 'palpha' },
        ],
    });
    const engineLane = mergedGroup.lanes.find(l => l.file === 'src/engine.js');
    assert.ok(engineLane);
    assert.equal(engineLane.nodes.length, 6, 'redundant external observation row must be absorbed when authoring member is in group');
    assert.equal(engineLane.nodes.some(n => n.op === 'external'), false);
    assert.equal(engineLane.nodes.some(n => n.hashGap), false, 'merged 6-node chain must have zero hash gaps');
    assert.match(String(engineLane.nodes[5].causalPrevRef), /^mcp-alpha\/palpha\/n/);
});

test('Stage 3: 0-byte empty file SHA-256 and identical boilerplate across unrelated repositories are strictly rejected', async (t) => {
    const env = await makeTempFederationEnv();
    const primaryDb = path.join(env.ledgerDir, 'projectforge.db');
    const omegaDb = path.join(env.ledgerDir, 'mcp-omega.db');

    const primary = await openLedgerInstance({
        dbPath: primaryDb,
        configPath: await env.configFor('primary'),
        resolver: env.resolver,
    });
    const omega = await openLedgerInstance({
        dbPath: omegaDb,
        configPath: await env.configFor('omega'),
        resolver: env.resolver,
    });
    const registry = new LedgerRegistry({
        getForge: () => primary.service.gui,
        pluginDir: env.pluginDir,
        logger: console,
    });

    t.after(async () => {
        registry.dispose();
        await omega.close().catch(() => {});
        await primary.close().catch(() => {});
        await env.cleanup();
    });

    await primary.store.createProject({
        projectId: 'palpha1',
        name: 'alpha-repo-project',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: env.repoAlpha,
        createdBy: 'agent-primary',
    });
    await omega.store.createProject({
        projectId: 'pomega1',
        name: 'unrelated-omega-project',
        workspaceId: 'ws-omega',
        workspaceAlias: 'repo-omega',
        root: env.repoOmega,
        createdBy: 'agent-omega',
    });

    const boilerplate = 'module.exports = { version: 1 };\n';

    // Unrelated repo-omega writes an empty file AND identical boilerplate at the same relative path
    await omega.store.recordBatch({
        projectId: 'pomega1',
        kind: 'create',
        reason: '无关仓库初始化模板',
        maid: 'agent-omega',
        nodes: [
            { filePath: '.gitkeep', op: 'create', beforeContent: null, afterContent: '', added: 0, removed: 0 },
            { filePath: 'src/shared.js', op: 'create', beforeContent: null, afterContent: boilerplate, added: 1, removed: 0 },
        ],
    });

    // Primary repo-alpha observes an empty file __init__.py AND external src/shared.js with identical hash
    const primaryBatch = await primary.store.recordBatch({
        projectId: 'palpha1',
        kind: 'external',
        reason: '本地外部文件出现',
        maid: null,
        nodes: [
            { filePath: '__init__.py', op: 'external', beforeContent: null, afterContent: '', added: 0, removed: 0 },
            { filePath: 'src/shared.js', op: 'external', beforeContent: null, afterContent: boilerplate, added: 1, removed: 0 },
        ],
    });

    // Rust storage layer itself must filter out EMPTY_FILE_SHA256
    const rawEmptyHits = await omega.store.findNodesByAfterHash([EMPTY_FILE_SHA256]);
    assert.equal(rawEmptyHits.length, 0, 'Rust store.findNodesByAfterHash must never match 0-byte empty file SHA-256');

    const stitched = await registry.stitchProjectProvenance({
        ledgerId: 'vchat',
        projectId: 'palpha1',
    });
    const emptyRef = `vchat/palpha1/n${primaryBatch.nodeIds[0]}`;
    const unrelatedBoilerRef = `vchat/palpha1/n${primaryBatch.nodeIds[1]}`;

    assert.equal(stitched.byNodeRef[emptyRef]?.status, 'unattributed');
    assert.equal(stitched.byNodeRef[emptyRef]?.hopCount, 0);
    assert.equal(stitched.byNodeRef[unrelatedBoilerRef]?.status, 'unattributed');
    assert.equal(stitched.byNodeRef[unrelatedBoilerRef]?.hopCount, 0);
});

test('Stage 3: manual unmanaged disk edit followed by sibling ledger edit produces honest partial attribution + UI rendering', async (t) => {
    const env = await makeTempFederationEnv();
    const primaryDb = path.join(env.ledgerDir, 'projectforge.db');
    const alphaDb = path.join(env.ledgerDir, 'mcp-alpha.db');
    const gammaDb = path.join(env.ledgerDir, 'mcp-gamma.db');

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
    const gamma = await openLedgerInstance({
        dbPath: gammaDb,
        configPath: await env.configFor('gamma'),
        resolver: env.resolver,
    });
    const registry = new LedgerRegistry({
        getForge: () => primary.service.gui,
        pluginDir: env.pluginDir,
        logger: console,
    });

    t.after(async () => {
        registry.dispose();
        await gamma.close().catch(() => {});
        await alpha.close().catch(() => {});
        await primary.close().catch(() => {});
        await env.cleanup();
    });

    await primary.store.createProject({
        projectId: 'pmain2',
        name: 'primary-pipeline',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: env.repoAlpha,
        createdBy: 'agent-primary',
    });
    await alpha.store.createProject({
        projectId: 'palpha2',
        name: 'alpha-helper',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: env.repoAlpha,
        createdBy: 'agent-alpha',
    });
    await gamma.store.createProject({
        projectId: 'pgamma2',
        name: 'gamma-linter',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: env.repoAlpha,
        createdBy: 'agent-gamma',
    });

    const m0 = 'const steps = ["init"];\n';
    const mRawManual = 'const steps = ["init", "manual-hotfix"];\n';
    const m2 = 'const steps = ["init", "manual-hotfix", "gamma-validated"];\n';
    const m3 = 'const steps = ["init", "manual-hotfix", "gamma-validated", "final"];\n';

    // 1. Primary creates src/pipeline.js (m0)
    await primary.service.processToolCall({
        command: 'CreateFile',
        projectId: 'pmain2',
        path: 'src/pipeline.js',
        content: m0,
        reason: '创建管线配置',
        maid: 'agent-primary',
    });

    // 2. Developer manually saves src/pipeline.js directly on disk (bypassing ALL ProjectForge ledgers!)
    await fsp.writeFile(path.join(env.repoAlpha, 'src/pipeline.js'), mRawManual, 'utf8');

    // 3. Gamma MCP ledger edits from mRawManual -> m2
    await gamma.service.processToolCall({
        command: 'EditCode',
        projectId: 'pgamma2',
        path: 'src/pipeline.js',
        op: 'target',
        target: mRawManual,
        content: m2,
        reason: '补齐管线校验阶段',
        maid: 'agent-gamma',
    });

    // 4. Primary edits from m2 -> m3
    await primary.service.processToolCall({
        command: 'EditCode',
        projectId: 'pmain2',
        path: 'src/pipeline.js',
        op: 'target',
        target: m2,
        content: m3,
        reason: '收尾管线终态',
        maid: 'agent-primary',
    });

    // Single-project provenance check (Rust EditCode recorded an external pre-commit snapshot m0 -> m2)
    const stitched = await registry.stitchProjectProvenance({
        ledgerId: 'vchat',
        projectId: 'pmain2',
    });
    const prov = Object.values(stitched.byNodeRef).find(p => p.hopCount === 1);
    assert.ok(prov, 'partial provenance must be resolved for m0 -> mRawManual -> m2');
    assert.equal(prov.status, 'partial');
    assert.equal(prov.unattributedPrefixGap, true);
    assert.equal(prov.hopCount, 1);
    assert.equal(prov.hops[0].ledgerId, 'mcp-gamma');
    assert.equal(prov.hops[0].maid, 'agent-gamma');
    assert.equal(prov.hops[0].beforeHash, sha256(mRawManual));
    assert.equal(prov.hops[0].afterHash, sha256(m2));

    // Composite Group View (merging vchat:pmain2 + mcp-alpha:palpha2 without mcp-gamma) must keep the unabsorbed
    // external observation node and auto-stitch mcp-gamma onto it!
    const groupView = await registry.getCompositeGroupView({
        name: 'Alpha+Primary Group',
        members: [
            { ledgerId: 'vchat', projectId: 'pmain2' },
            { ledgerId: 'mcp-alpha', projectId: 'palpha2' },
        ],
    });
    const pipelineLane = groupView.lanes.find(l => l.file === 'src/pipeline.js');
    assert.ok(pipelineLane);
    const extLaneNode = pipelineLane.nodes.find(n => n.op === 'external');
    assert.ok(extLaneNode, 'external node not authored by group members must remain visible and stitched');
    assert.equal(extLaneNode.provenance?.status, 'partial');
    assert.equal(extLaneNode.provenance?.unattributedPrefixGap, true);
    assert.equal(extLaneNode.provenance?.hops?.[0]?.ledgerId, 'mcp-gamma');

    // Verify blueprint UI helper renders honest partial warning + clickable external hop button
    const bpSource = await fsp.readFile(
        path.resolve(__dirname, '../ProjectForgemodules/projectforge-blueprint.js'),
        'utf8',
    );
    const sandbox = {
        Map,
        Set,
        state: { currentLedgerId: 'vchat', currentId: 'pmain2', detail: { project: { ledgerId: 'vchat' } } },
        STATUS_LABEL: {},
        escapeHtml: s => String(s ?? '').replace(/[&<>"']/g, ch => ({
            '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
        }[ch])),
        call: p => p,
        api: {},
        openNode: () => {},
        openNodeByRef: () => {},
    };
    vm.runInNewContext(bpSource, sandbox);
    const renderedHtml = sandbox.bpLaneBodyHtml(pipelineLane.nodes, new Set(), null, {
        isGroup: true,
        defaultPrefix: 'group/merged',
    });
    assert.match(renderedHtml, /前序含未纳管落盘/);
    assert.match(renderedHtml, /跨端实证 · @agent-gamma/);
    assert.match(renderedHtml, /data-node-ref="mcp-gamma\/pgamma2\/n1"/);
});
