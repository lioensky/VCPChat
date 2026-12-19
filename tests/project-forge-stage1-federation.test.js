'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { ProjectServiceClient } = require('../VCPDistributedServer/Plugin/ProjectForge/serviceClient');
const { RustProjectStore } = require('../VCPDistributedServer/Plugin/ProjectForge/rustStore');
const { createNativeService } = require('../VCPDistributedServer/Plugin/ProjectForge/nativeService');
const { WorkspaceResolver } = require('../VCPDistributedServer/Plugin/ProjectForge/workspace');

const { resolveDefaultBinaryPath } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
const binName = process.platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer';
const deployedBinary = resolveDefaultBinaryPath();
const debugBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/debug', binName);
const releaseBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/release', binName);
const binaryPath = process.env.PF_SERVICE_BINARY
    || (fs.existsSync(deployedBinary) ? deployedBinary : (fs.existsSync(debugBinary) ? debugBinary : releaseBinary));

async function makeTempContext() {
    const baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-stage1-fed-'));
    const repoDir = path.join(baseDir, 'repo-alpha');
    await fsp.mkdir(repoDir, { recursive: true });
    const configFor = async (name) => {
        const cfgPath = path.join(baseDir, `.cfg-${name}.json`);
        await fsp.writeFile(cfgPath, JSON.stringify({
            version: 1,
            allowedRoots: [repoDir],
            nodeExecutable: process.execPath,
            validationWorker: path.resolve(__dirname, '../VCPDistributedServer/Plugin/ProjectForge/validationWorker.cjs'),
            validationCwd: path.resolve(__dirname, '..'),
            validationTimeoutMs: 15000,
        }), 'utf8');
        return cfgPath;
    };
    const resolver = new WorkspaceResolver({
        workspaceService: {
            list: () => [{ id: 'ws-alpha', alias: 'repo-alpha', path: repoDir, enabled: true }],
            getActiveWorkspaceId: () => 'ws-alpha',
        },
    });
    return {
        baseDir,
        repoDir,
        resolver,
        configFor,
        async cleanup() {
            await fsp.rm(baseDir, { recursive: true, force: true });
        },
    };
}

async function openInstance({ dbPath, configPath, resolver }) {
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
    return {
        client,
        store,
        service,
        async close() {
            await store.close({ closeClient: true });
        },
    };
}

test('Stage 1: ExternalLedgerPool concurrent live writer detection, watermark delta, Rust content search and forward-schema tolerance', async (t) => {
    const ctx = await makeTempContext();
    const primaryDb = path.join(ctx.baseDir, 'primary.db');
    const externalDb = path.join(ctx.baseDir, 'mcp-alpha.db');
    const primary = await openInstance({
        dbPath: primaryDb,
        configPath: await ctx.configFor('primary'),
        resolver: ctx.resolver,
    });
    let external = await openInstance({
        dbPath: externalDb,
        configPath: await ctx.configFor('external'),
        resolver: ctx.resolver,
    });
    t.after(async () => {
        if (external) await external.close().catch(() => {});
        await primary.close().catch(() => {});
        await ctx.cleanup();
    });

    await external.store.createProject({
        projectId: 'pext1',
        name: 'external-feature-alpha',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: ctx.repoDir,
        createdBy: 'agent-alpha',
    });

    await external.store.recordBatch({
        projectId: 'pext1',
        kind: 'create',
        reason: 'initial module creation',
        maid: 'agent-alpha',
        nodes: [{
            filePath: 'src/alpha.js',
            op: 'create',
            afterContent: 'function alphaSeed() { return "UNIQUE_NEEDLE_V1"; }\nmodule.exports = { alphaSeed };\n',
            added: 2,
            removed: 0,
        }],
    });

    // Live writer lock must be detected while external service is active
    const liveInfo = await primary.service.gui.externalInspect(externalDb);
    assert.equal(liveInfo.valid, true);
    assert.equal(liveInfo.liveWriter, true);
    assert.equal(liveInfo.watermark.maxBatchId, 1);
    assert.equal(liveInfo.watermark.maxNodeId, 1);

    // Concurrent external write while primary queries external DB
    await external.store.recordBatch({
        projectId: 'pext1',
        kind: 'edit',
        reason: 'upgrade needle payload',
        maid: 'agent-alpha',
        nodes: [{
            filePath: 'src/alpha.js',
            op: 'edit',
            beforeContent: 'function alphaSeed() { return "UNIQUE_NEEDLE_V1"; }\nmodule.exports = { alphaSeed };\n',
            afterContent: 'function alphaSeed() { return "UNIQUE_NEEDLE_V2"; }\nmodule.exports = { alphaSeed };\n',
            added: 1,
            removed: 1,
        }],
    });

    const deltaWm = await primary.service.gui.watermark({ dbPath: externalDb, sinceBatchId: 1 });
    assert.equal(deltaWm.maxBatchId, 2);
    assert.deepEqual(deltaWm.changedProjectIds, ['pext1']);

    // GUI read methods transparently read from externalDb
    const extProjects = await primary.service.gui.listProjects({ dbPath: externalDb });
    assert.equal(extProjects.length, 1);
    assert.equal(extProjects[0].id, 'pext1');
    assert.equal(extProjects[0].stats.nodeCount, 2);

    // Rust-side contentKeyword search finds V2 node in 1 RPC without JS blob loop
    const hits = await primary.service.gui.searchHistory({
        dbPath: externalDb,
        projectId: 'pext1',
        content: 'UNIQUE_NEEDLE_V2',
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, 2);

    // Disallowed mutation and primary-self mount must be strictly rejected
    await assert.rejects(
        () => primary.store.externalQuery(externalDb, 'store.createProject', { projectId: 'pbad', name: 'bad', root: ctx.repoDir }),
        /disallowed external read method/,
    );
    await assert.rejects(
        () => primary.service.gui.externalInspect(primaryDb),
        /primary authority database/,
    );

    // Evict external handles & close external writer -> liveWriter transitions to false cleanly
    await primary.service.gui.externalEvict(externalDb);
    await external.close();
    external = null;

    const dormantInfo = await primary.service.gui.externalInspect(externalDb);
    assert.equal(dormantInfo.liveWriter, false);

    // Forward service_schema_version tolerance (e.g. external dev binary bumped service_schema_version to 99)
    await primary.service.gui.externalEvict(externalDb);
    const rawSql = new Database(externalDb);
    rawSql.prepare("UPDATE meta SET value='99' WHERE key='service_schema_version'").run();
    rawSql.close();

    const futureInfo = await primary.service.gui.externalInspect(externalDb);
    assert.equal(futureInfo.valid, true);
    assert.equal(futureInfo.serviceSchemaVersion, '99');
    const futureDetail = await primary.service.gui.getProject('pext1', { dbPath: externalDb, ledgerId: 'mcp-alpha' });
    assert.equal(futureDetail.project.id, 'pext1');
});

test('Stage 1: getBatchNodesBulk eliminates >32 batches MAX_PENDING truncation on both primary and external ledgers', async (t) => {
    const ctx = await makeTempContext();
    const externalDb = path.join(ctx.baseDir, 'mcp-bulk.db');
    const primaryDb = path.join(ctx.baseDir, 'primary-bulk.db');
    const external = await openInstance({
        dbPath: externalDb,
        configPath: await ctx.configFor('ext-bulk'),
        resolver: ctx.resolver,
    });
    const primary = await openInstance({
        dbPath: primaryDb,
        configPath: await ctx.configFor('pri-bulk'),
        resolver: ctx.resolver,
    });
    t.after(async () => {
        await external.close().catch(() => {});
        await primary.close().catch(() => {});
        await ctx.cleanup();
    });

    await external.store.createProject({
        projectId: 'pbulk',
        name: 'bulk-85-batches',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: ctx.repoDir,
        createdBy: 'agent-bulk',
    });

    const totalBatches = 85;
    const batchIds = [];
    for (let i = 1; i <= totalBatches; i++) {
        const res = await external.store.recordBatch({
            projectId: 'pbulk',
            kind: 'edit',
            reason: `step-${i}`,
            maid: 'agent-bulk',
            nodes: [{
                filePath: `src/mod_${i % 7}.js`,
                op: i <= 7 ? 'create' : 'edit',
                afterContent: `// version ${i}\nmodule.exports = ${i};\n`,
                added: 2,
                removed: i <= 7 ? 0 : 2,
            }],
        });
        batchIds.push(res.batchId);
    }

    const bulk = await primary.service.gui.getBatchNodesBulk('pbulk', batchIds, { dbPath: externalDb });
    assert.equal(bulk.totalNodes, totalBatches);
    for (const bid of batchIds) {
        const arr = bulk.byBatch[String(bid)];
        assert.ok(Array.isArray(arr) && arr.length === 1, `batch ${bid} must contain exactly 1 node`);
    }
});

test('Stage 1: revertExternalFileChange isolates same-ID collisions via px_* Guardian Project, preserves zero external writes and stitches bidirectional badges', async (t) => {
    const ctx = await makeTempContext();
    const primaryDb = path.join(ctx.baseDir, 'primary-rev.db');
    const externalDb = path.join(ctx.baseDir, 'mcp-rev.db');
    const primary = await openInstance({
        dbPath: primaryDb,
        configPath: await ctx.configFor('pri-rev'),
        resolver: ctx.resolver,
    });
    const external = await openInstance({
        dbPath: externalDb,
        configPath: await ctx.configFor('ext-rev'),
        resolver: ctx.resolver,
    });
    t.after(async () => {
        await external.close().catch(() => {});
        await primary.close().catch(() => {});
        await ctx.cleanup();
    });

    // Intentional projectId collision: both ledgers have project 'p0001'
    await primary.store.createProject({
        projectId: 'p0001',
        name: 'primary-unrelated-project',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: ctx.repoDir,
        createdBy: 'agent-primary',
    });
    await external.store.createProject({
        projectId: 'p0001',
        name: 'external-target-project',
        workspaceId: 'ws-alpha',
        workspaceAlias: 'repo-alpha',
        root: ctx.repoDir,
        createdBy: 'agent-external',
    });

    const targetFile = path.join(ctx.repoDir, 'feature.js');
    const v1 = 'function calc() { return 1; }\nmodule.exports = { calc };\n';
    const v2 = 'function calc() { return 2; }\nmodule.exports = { calc };\n';
    const v3 = 'function calc() { return 3; }\nmodule.exports = { calc };\n';

    await fsp.writeFile(targetFile, v3, 'utf8');
    await external.store.recordBatch({
        projectId: 'p0001',
        kind: 'create',
        reason: 'v1 seed',
        maid: 'agent-external',
        nodes: [{ filePath: 'feature.js', op: 'create', afterContent: v1, added: 2, removed: 0 }],
    });
    const b2 = await external.store.recordBatch({
        projectId: 'p0001',
        kind: 'edit',
        reason: 'v2 edit',
        maid: 'agent-external',
        nodes: [{ filePath: 'feature.js', op: 'edit', beforeContent: v1, afterContent: v2, added: 1, removed: 1 }],
    });
    await external.store.recordBatch({
        projectId: 'p0001',
        kind: 'edit',
        reason: 'v3 edit',
        maid: 'agent-external',
        nodes: [{ filePath: 'feature.js', op: 'edit', beforeContent: v2, afterContent: v3, added: 1, removed: 1 }],
    });

    const extWmBefore = await primary.service.gui.watermark({ dbPath: externalDb });

    // 1. Dry-run precheck detects laterChanges conflict and creates ZERO ghost projects in primary.db
    const plan = await primary.service.gui.revertExternalFileChange({
        sourceLedger: 'mcp-alpha',
        sourceDbPath: externalDb,
        projectId: 'p0001',
        nodeId: b2.nodeIds[0],
        mode: 'before',
        signature: 'reviewer-one',
        reason: 'rollback faulty v2',
        dryRun: true,
    });
    assert.equal(plan.status, 'conflict');
    assert.ok(plan.conflicts.length >= 1);
    assert.match(plan.guardianProjectId, /^px_[a-f0-9]{12}$/);

    const priProjectsDuringDryRun = await primary.service.gui.listProjects({});
    assert.equal(priProjectsDuringDryRun.some(p => p.id === plan.guardianProjectId), false, 'dryRun must not create guardian project');

    // 2. Confirmed force revert writes v1 to disk, creates px_* guardian project, leaves primary p0001 & external DB untouched
    const committed = await primary.service.gui.revertExternalFileChange({
        sourceLedger: 'mcp-alpha',
        sourceDbPath: externalDb,
        projectId: 'p0001',
        nodeId: b2.nodeIds[0],
        mode: 'before',
        signature: 'reviewer-one',
        reason: 'rollback faulty v2',
        force: true,
        expectedHash: plan.expectedHash,
    });
    assert.equal(committed.status, 'ok');
    assert.equal(await fsp.readFile(targetFile, 'utf8'), v1);

    const extWmAfter = await primary.service.gui.watermark({ dbPath: externalDb });
    assert.equal(extWmAfter.maxBatchId, extWmBefore.maxBatchId, 'external DB must receive zero writes');
    assert.equal(extWmAfter.maxNodeId, extWmBefore.maxNodeId, 'external DB nodes must remain unchanged');

    const priUnrelated = await primary.service.gui.getProject('p0001');
    assert.equal(priUnrelated.project.stats.nodeCount, 0, 'primary colliding p0001 must remain completely untouched');

    // 3. Bidirectional crossLedgerReverts links appear on both external node view and primary guardian project view
    const extNodeDetail = await primary.service.gui.getNodeDetail('p0001', b2.nodeIds[0], {
        dbPath: externalDb,
        ledgerId: 'mcp-alpha',
    });
    assert.equal(extNodeDetail.crossLedgerReverts.length, 1);
    assert.equal(extNodeDetail.crossLedgerReverts[0].guardian_project_id, committed.guardianProjectId);
    assert.equal(extNodeDetail.crossLedgerReverts[0].maid, 'reviewer-one');

    const guardianDetail = await primary.service.gui.getProject(committed.guardianProjectId);
    assert.equal(guardianDetail.project.stats.nodeCount, 1);
    assert.equal(guardianDetail.crossLedgerReverts.length, 1);
    assert.equal(guardianDetail.crossLedgerReverts[0].source_ledger, 'mcp-alpha');

    // 4. The cross-ledger revert itself is reversible from the primary guardian project
    const undoRevert = await primary.service.gui.revertFileChange({
        projectId: committed.guardianProjectId,
        nodeId: committed.nodeId,
        mode: 'before',
        signature: 'reviewer-one',
        reason: 'restore v3 before cross-ledger revert',
    });
    assert.equal(undoRevert.status, 'ok');
    assert.equal(await fsp.readFile(targetFile, 'utf8'), v3);

    // 5. Federation overlays CRUD
    await primary.service.gui.setOverlay('project_group', 'grp-alpha', {
        name: 'Sprint Group Alpha',
        members: [{ ledgerId: 'mcp-alpha', projectId: 'p0001' }, { ledgerId: 'vchat', projectId: 'p0001' }],
    });
    const overlays = await primary.service.gui.listOverlays('project_group');
    assert.equal(overlays.length, 1);
    assert.equal(overlays[0].item_key, 'grp-alpha');
    assert.equal(overlays[0].payload.members.length, 2);
    await primary.service.gui.deleteOverlay('project_group', 'grp-alpha');
    assert.equal((await primary.service.gui.listOverlays('project_group')).length, 0);
});
