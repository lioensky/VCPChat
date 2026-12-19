'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { once } = require('node:events');
const { ProjectServiceClient } = require('../VCPDistributedServer/Plugin/ProjectForge/serviceClient');
const { RustProjectStore } = require('../VCPDistributedServer/Plugin/ProjectForge/rustStore');
const { createNativeService } = require('../VCPDistributedServer/Plugin/ProjectForge/nativeService');
const { WorkspaceResolver } = require('../VCPDistributedServer/Plugin/ProjectForge/workspace');
const { LedgerRegistry } = require('../VCPDistributedServer/Plugin/ProjectForge/LedgerRegistry');

const { resolveDefaultBinaryPath } = require('../VCPDistributedServer/Plugin/ProjectForge/indexerClient');
const binName = process.platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer';
const deployedBinary = resolveDefaultBinaryPath();
const debugBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/debug', binName);
const releaseBinary = path.resolve(__dirname, '../rust_projectforge_indexer/target/release', binName);
const binaryPath = process.env.PF_SERVICE_BINARY
    || (fs.existsSync(deployedBinary) ? deployedBinary : (fs.existsSync(debugBinary) ? debugBinary : releaseBinary));

async function setupStage2Env() {
    const baseDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pf-stage2-reg-'));
    const appDataDir = path.join(baseDir, 'AppData', 'ProjectForge');
    const pluginDir = path.join(baseDir, 'Plugin', 'ProjectForge');
    const bridgeDir = path.join(pluginDir, 'mcpbridge');
    const repoMain = path.join(baseDir, 'repo-main');
    const repoSub = path.join(repoMain, 'modules');
    const repoWorktree = path.join(baseDir, 'repo-worktree');
    const repoUnregistered = path.join(baseDir, 'repo-unregistered');

    await Promise.all([
        fsp.mkdir(appDataDir, { recursive: true }),
        fsp.mkdir(bridgeDir, { recursive: true }),
        fsp.mkdir(repoSub, { recursive: true }),
        fsp.mkdir(path.join(repoWorktree, 'modules'), { recursive: true }),
        fsp.mkdir(repoUnregistered, { recursive: true }),
    ]);

    const configFor = async (name, roots) => {
        const cfg = path.join(baseDir, `.svc-${name}.json`);
        await fsp.writeFile(cfg, JSON.stringify({
            version: 1,
            allowedRoots: roots,
            nodeExecutable: process.execPath,
            validationWorker: path.resolve(__dirname, '../VCPDistributedServer/Plugin/ProjectForge/validationWorker.cjs'),
            validationCwd: path.resolve(__dirname, '..'),
            validationTimeoutMs: 15000,
        }), 'utf8');
        return cfg;
    };

    const workspaces = [
        { id: 'ws-vchat-uuid-01', alias: 'main-workspace', path: repoMain, enabled: true },
        { id: 'ws-vchat-uuid-02', alias: 'dev-worktree', path: repoWorktree, enabled: true },
    ];
    const resolver = new WorkspaceResolver({
        workspaceService: {
            list: () => workspaces,
            getActiveWorkspaceId: () => 'ws-vchat-uuid-01',
        },
    });

    const openDb = async (dbPath, tag) => {
        const cfg = await configFor(tag, [repoMain, repoWorktree, repoUnregistered]);
        const client = new ProjectServiceClient({ dbPath, configPath: cfg, binaryPath });
        const store = new RustProjectStore({ dbPath, configPath: cfg, binaryPath, client });
        await store.start();
        const svc = createNativeService({ store, client, resolver, indexer: { disabled: true }, logger: console });
        svc.gui.getDatabasePath = () => dbPath;
        return {
            store,
            gui: svc.gui,
            close: () => store.close({ closeClient: true }),
        };
    };

    return {
        baseDir,
        appDataDir,
        pluginDir,
        bridgeDir,
        repoMain,
        repoSub,
        repoWorktree,
        repoUnregistered,
        workspaces,
        resolver,
        openDb,
        cleanup: () => fsp.rm(baseDir, { recursive: true, force: true }),
    };
}

test('Stage 2: LedgerRegistry auto-discovery (ignoring *.index.db), bookmark mount, realpath workspace matching, composite subpath/causal canvas and WAL pulse', async (t) => {
    const env = await setupStage2Env();
    const primaryDb = path.join(env.appDataDir, 'projectforge.db');
    const agyDb = path.join(env.appDataDir, 'mcp-antigravity.db');
    const fakeIndexDb = path.join(env.appDataDir, 'mcp-antigravity.index.db');
    const extArchiveDb = path.join(env.baseDir, 'external-dev.db');

    await fsp.writeFile(fakeIndexDb, 'not-a-ledger-should-be-ignored', 'utf8');
    await fsp.writeFile(path.join(env.bridgeDir, 'config.antigravity.json'), JSON.stringify({
        dbPath: agyDb,
        maid: 'agent-alpha',
        vcpToolKey: 'SENSITIVE_TOKEN_MUST_NEVER_LEAK',
    }), 'utf8');

    const primary = await env.openDb(primaryDb, 'primary');
    const agy = await env.openDb(agyDb, 'agy');
    const extDev = await env.openDb(extArchiveDb, 'extdev');

    t.after(async () => {
        registry.dispose();
        await extDev.close().catch(() => {});
        await agy.close().catch(() => {});
        await primary.close().catch(() => {});
        await env.cleanup();
    });

    const registry = new LedgerRegistry({
        getForge: () => primary.gui,
        pluginDir: env.pluginDir,
        logger: console,
    });

    // Seed Project A in primary (at repoMain root, editing modules/shared.js: H0 -> H1)
    await primary.store.createProject({
        projectId: 'p1001',
        name: 'primary-root-edit',
        workspaceId: 'ws-vchat-uuid-01',
        workspaceAlias: 'main-workspace',
        root: env.repoMain,
        createdBy: 'agent-primary',
    });
    const v0 = 'const count = 0;\nmodule.exports = { count };\n';
    const v1 = 'const count = 1;\nmodule.exports = { count };\n';
    const v2 = 'const count = 2;\nmodule.exports = { count };\n';

    await primary.store.recordBatch({
        projectId: 'p1001',
        kind: 'edit',
        reason: 'bump count 0 -> 1',
        maid: 'agent-primary',
        nodes: [{ filePath: 'modules/shared.js', op: 'edit', beforeContent: v0, afterContent: v1, added: 1, removed: 1 }],
    });

    // Seed Project B in mcp-antigravity with hand-written MCP workspace_id ('vcp-handwritten') and subpath='modules'
    // Editing 'shared.js' (H1 -> H2) — must match VChat workspace by realpath AND merge onto 'modules/shared.js' lane!
    await agy.store.createProject({
        projectId: 'p2002',
        name: 'mcp-subpath-continuation',
        workspaceId: 'vcp-handwritten',
        workspaceAlias: 'mcp-alias',
        root: env.repoSub,
        subpath: 'modules',
        createdBy: 'agent-alpha',
    });
    await agy.store.recordBatch({
        projectId: 'p2002',
        kind: 'edit',
        reason: 'bump count 1 -> 2 from subpath',
        maid: 'agent-alpha',
        nodes: [{ filePath: 'shared.js', op: 'edit', beforeContent: v1, afterContent: v2, added: 1, removed: 1 }],
    });

    // Seed Project C in external-dev.db pointing to unregistered directory
    await extDev.store.createProject({
        projectId: 'p3003',
        name: 'unregistered-dir-project',
        workspaceId: 'ext-ws',
        workspaceAlias: 'ext-ws',
        root: env.repoUnregistered,
        createdBy: 'agent-beta',
    });
    await extDev.store.recordBatch({
        projectId: 'p3003',
        kind: 'create',
        reason: 'seed file in unregistered root',
        maid: 'agent-beta',
        nodes: [{ filePath: 'modules/shared.js', op: 'create', afterContent: '// separate worktree\n', added: 1, removed: 0 }],
    });

    // 1. Discovery ignores *.index.db, detects liveWriter on mcp-antigravity, and never leaks vcpToolKey
    const ledgers = await registry.listLedgers({ probe: true });
    assert.equal(ledgers.some(l => l.dbPath.endsWith('.index.db')), false);
    const agyEntry = ledgers.find(l => l.id === 'mcp-antigravity');
    assert.ok(agyEntry);
    assert.equal(agyEntry.liveWriter, true);
    assert.equal(agyEntry.tier, 'live_observer');
    assert.equal(JSON.stringify(ledgers).includes('SENSITIVE_TOKEN'), false);

    // 2. Mount bookmark external-dev.db & verify All-Ledgers feed + realpath workspace matching
    const mounted = await registry.mountLedger({ dbPath: extArchiveDb, label: 'External Dev Archive' });
    assert.equal(mounted.mounted.id, 'external-dev');

    const allProjects = await registry.listProjects({ ledgerId: 'all' });
    assert.equal(allProjects.length, 3);

    const p2002 = allProjects.find(p => p.id === 'p2002');
    assert.equal(p2002.rootInfo.registeredInVchat, true, 'must match VChat workspace via canonical realpath');
    assert.equal(p2002.rootInfo.vchatWorkspaceId, 'ws-vchat-uuid-01');
    assert.equal(p2002.rootInfo.writable, true);

    const p3003 = allProjects.find(p => p.id === 'p3003');
    assert.equal(p3003.rootInfo.registeredInVchat, false);
    assert.equal(p3003.rootInfo.rootExistsOnDisk, true);

    // 3. Security guard for adopt-workspace: known root true, arbitrary path false
    assert.equal(await registry.isKnownProjectDirectory(env.repoUnregistered), true);
    assert.equal(await registry.isKnownProjectDirectory(os.tmpdir()), false);

    // 4. Cross-ledger project resolution
    const resolved = await registry.resolveProjectAcrossLedgers('p2002');
    assert.equal(resolved.ledgerId, 'mcp-antigravity');

    // 5. Composite Project Group merges subpath 'shared.js' with 'modules/shared.js' and links H0->H1->H2 causally!
    const groupView = await registry.getCompositeGroupView({
        name: 'Cross-Ledger Feature Group',
        members: [
            { ledgerId: 'vchat', projectId: 'p1001' },
            { ledgerId: 'mcp-antigravity', projectId: 'p2002' },
            { ledgerId: 'external-dev', projectId: 'p3003' },
        ],
    });
    assert.equal(groupView.isCompositeGroup, true);
    assert.equal(groupView.multiWorktree, true);
    assert.equal(groupView.lanes.length, 1, 'subpath modules + shared.js must merge into modules/shared.js swimlane');
    assert.equal(groupView.lanes[0].file, 'modules/shared.js');
    assert.equal(groupView.lanes[0].crossFrontend, true);
    assert.equal(groupView.lanes[0].nodes.length, 3);

    const nFirst = groupView.lanes[0].nodes[0];
    const nSecond = groupView.lanes[0].nodes[1];
    assert.equal(nFirst.nodeRef, 'vchat/p1001/n1');
    assert.equal(nSecond.nodeRef, 'mcp-antigravity/p2002/n1');
    assert.equal(nSecond.causalPrevRef, 'vchat/p1001/n1', 'v1 after_hash must causally link to v1 before_hash across DBs');
    assert.equal(nSecond.hashGap, false);

    // 6. Dual-Engine WAL Pulse Watcher detects live external MCP commit without in-process EventEmitter
    registry.watchLedger('mcp-antigravity');
    // Allow initial watermark seed
    await new Promise(r => setTimeout(r, 150));

    const changePromise = once(registry.events, 'changed');
    await agy.store.recordBatch({
        projectId: 'p2002',
        kind: 'edit',
        reason: 'live external pulse test',
        maid: 'agent-alpha',
        nodes: [{ filePath: 'pulse.js', op: 'create', afterContent: 'module.exports = 42;\n', added: 1, removed: 0 }],
    });

    const [evt] = await Promise.race([
        changePromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error('WAL pulse timeout')), 3500)),
    ]);
    assert.equal(evt.action, 'external:wal-advance');
    assert.equal(evt.ledgerId, 'mcp-antigravity');
    assert.deepEqual(evt.projectIds, ['p2002']);

    registry.unwatchLedger('mcp-antigravity');
});

test('Stage 2: Frontend 20Hz rapid ledger-switch race fuzzing guarantees zero stale DOM overwrite and closes transient modals', async () => {
    const pfSource = await fsp.readFile(path.resolve(__dirname, '../ProjectForgemodules/projectforge.js'), 'utf8');

    const elements = new Map();
    const getEl = (id) => {
        if (!elements.has(id)) {
            elements.set(id, {
                id,
                value: '',
                checked: false,
                hidden: true,
                innerHTML: '',
                textContent: '',
                scrollTop: 0,
                dataset: {},
                options: [],
                classList: { toggle() {}, add() {}, remove() {} },
                setAttribute() {},
                addEventListener() {},
                querySelector: () => null,
                querySelectorAll: () => [],
                closest: () => ({ classList: { toggle() {} } }),
            });
        }
        return elements.get(id);
    };

    const unsubscribed = [];
    const subscribed = [];
    const pendingResolvers = [];

    const apiMock = {
        projectForgeListProjects: (opts = {}) => new Promise(resolve => {
            const lid = opts.ledgerId || 'vchat';
            pendingResolvers.push({ lid, resolve });
        }),
        subscribeMainState: (topic, key) => { subscribed.push([topic, key]); return Promise.resolve(); },
        unsubscribeMainState: (topic, key) => { unsubscribed.push([topic, key]); return Promise.resolve(); },
    };

    const sandbox = {
        window: {
            utilityAPI: apiMock,
            addEventListener() {},
        },
        document: {
            getElementById: getEl,
            body: { classList: { contains: () => false, toggle() {} } },
            addEventListener() {},
            querySelector: () => null,
            querySelectorAll: () => [],
        },
        localStorage: {
            getItem: () => null,
            setItem() {},
            removeItem() {},
        },
        CSS: { escape: s => s },
        Set,
        Map,
        Date,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Promise,
        Math,
        JSON,
        setTimeout,
        clearTimeout,
    };

    vm.runInNewContext(pfSource, sandbox);

    // Open node-modal and confirm-modal before switching
    getEl('node-modal').hidden = false;
    getEl('confirm-modal').hidden = false;

    // Fire 20 rapid ledger switches without awaiting intermediate responses
    const sequence = [];
    for (let i = 0; i < 20; i++) {
        const target = i % 2 === 0 ? 'mcp-slow' : 'mcp-fast';
        sequence.push(sandbox.switchNavigation(target));
    }
    assert.equal(getEl('node-modal').hidden, true, 'switching ledger must immediately close open node modal');
    assert.equal(getEl('confirm-modal').hidden, true, 'switching ledger must immediately close open confirm modal');

    // Resolve the LAST request ('mcp-fast') FIRST, and resolve all earlier ('mcp-slow') requests AFTERWARDS!
    const lastReq = pendingResolvers[pendingResolvers.length - 1];
    assert.equal(lastReq.lid, 'mcp-fast');
    lastReq.resolve({
        success: true,
        data: [{ id: 'p-fast-winner', name: 'Fast Winner Project', ledgerId: 'mcp-fast', status: 'active' }],
    });
    await sequence[sequence.length - 1];

    for (let i = 0; i < pendingResolvers.length - 1; i++) {
        pendingResolvers[i].resolve({
            success: true,
            data: [{ id: `p-stale-${i}`, name: `Stale Loser ${i}`, ledgerId: pendingResolvers[i].lid, status: 'active' }],
        });
    }
    await Promise.all(sequence);

    // Only the final epoch ('p-fast-winner') may survive in project-list DOM!
    const renderedHtml = getEl('project-list').innerHTML;
    assert.match(renderedHtml, /p-fast-winner/);
    assert.doesNotMatch(renderedHtml, /p-stale-/);
    assert.ok(unsubscribed.length >= 19, 'every superseded external ledger subscription must be unsubscribed');
});
