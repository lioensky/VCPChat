'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const ProjectForgeService = require('../VCPDistributedServer/Plugin/ProjectForge/ProjectForgeService');
const codeContextFormat = require('../modules/shared/code-context-format');

function extractProjectId(res) {
    return res?.details?.project?.id
        || /projectId[：:]\s*`([^`]+)`/.exec(res?.content?.[0]?.text || '')?.[1];
}

test('Central Workbench Omnitrace: >32 batches bulk fetch, disk-independent AST symbol capsules, freshness-gated writeImpact, and untrusted preload fence', { timeout: 90000 }, async t => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-omnitrace-'));
    const wsActive = path.join(tmpRoot, 'ws-active');
    const wsUntrusted = path.join(tmpRoot, 'ws-untrusted');
    const dbPath = path.join(tmpRoot, 'central.db');
    fs.mkdirSync(wsActive, { recursive: true });
    fs.mkdirSync(wsUntrusted, { recursive: true });

    let workspaces = [
        { id: 'ws_1', alias: 'core', path: wsActive, enabled: true },
        { id: 'ws_2', alias: 'sandbox', path: wsUntrusted, enabled: true },
    ];

    const workspaceService = {
        list: () => workspaces.map(w => ({ ...w })),
        getActiveWorkspaceId: () => 'ws_1',
    };

    ProjectForgeService.initialize({
        config: { PROJECTFORGE_DB_PATH: dbPath, AST_INDEX_ENABLED: true },
        workspaceService,
        logger: { warn() {}, error() {}, info() {}, debug() {} },
    });

    t.after(async () => {
        await ProjectForgeService.cleanup();
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const callTool = (args) => ProjectForgeService.processToolCall({ maid: 'AgentAlpha', ...args });

    // 1. >32 batches bulk node hydration + bounded Rust-side contentKeyword search + work_topics
    const created = await callTool({
        command: 'CreateProject',
        name: 'Omnitrace Bulk Suite',
        workspace: 'core',
        dir: 'pkg-bulk',
        todos: 'Implement engine\nVerify bulk canvas',
    });
    const projectId = extractProjectId(created);
    assert.ok(projectId);

    await callTool({
        command: 'RegisterWorkTopic',
        projectId,
        topicId: 'vtopic_11112222-3333-4444-5555-666677778888',
        maid: 'HarnessExt',
    });

    await callTool({
        command: 'CreateFile',
        projectId,
        path: 'src/engine.js',
        content: [
            'class Engine {',
            '  alpha() {',
            '    return 1;',
            '  }',
            '  beta() {',
            '    return 2;',
            '  }',
            '  legacy() {',
            '    return 0;',
            '  }',
            '}',
            'module.exports = { Engine };',
            '',
        ].join('\n'),
        reason: 'initial engine',
    });

    // Generate 36 additional batches (> MAX_PENDING = 32)
    for (let i = 1; i <= 36; i++) {
        const prev = i === 1 ? 'return 2;' : `return ${100 + i - 1}; // step-${i - 1}`;
        const next = i === 36
            ? 'return 999; // OMNITRACE_CONTENT_NEEDLE_36'
            : `return ${100 + i}; // step-${i}`;
        await callTool({
            command: 'EditCode',
            projectId,
            path: 'src/engine.js#Engine.beta',
            target: prev,
            replace: next,
            reason: `iteration ${i}`,
        });
    }

    // Final structural edit: shift line numbers with top comment, modify beta, add gamma, remove legacy
    const finalEdit = await callTool({
        command: 'EditCode',
        projectId,
        path: 'src/engine.js',
        reason: 'structural method evolution',
        edits: [
            {
                target: 'class Engine {',
                replace: '// banner line 1\n// banner line 2\nclass Engine {',
            },
            {
                symbol: 'Engine.legacy',
                target: '  legacy() {\n    return 0;\n  }',
                replace: '  gamma() {\n    return 42;\n  }',
            },
        ],
    });
    assert.equal(finalEdit.details.status, 'ok');

    const detail = await ProjectForgeService.gui.getProject(projectId, { timelineLimit: 100 });
    assert.ok(detail.timeline.length >= 38, `expected >=38 batches, got ${detail.timeline.length}`);
    assert.equal(detail.workTopics.length, 1);
    assert.equal(detail.workTopics[0].topic_id, 'vtopic_11112222-3333-4444-5555-666677778888');

    const allBatchIds = detail.timeline.map(b => b.id);
    const bulk = await ProjectForgeService.gui.getBatchNodesBulk(projectId, allBatchIds);
    assert.equal(Object.keys(bulk.byBatch).length, allBatchIds.length);
    assert.equal(bulk.totalNodes, allBatchIds.length);

    const hits = await ProjectForgeService.gui.searchHistory({
        projectId,
        content: 'OMNITRACE_CONTENT_NEEDLE_36',
    });
    assert.ok(hits.length >= 1, 'Rust-side bounded contentKeyword search must locate matching historical snapshot');

    // 2. Freshness-gated live writeImpact: detect broken export when fresh, block false positive when diverged
    const impactProj = extractProjectId(await callTool({
        command: 'CreateProject',
        name: 'Write Impact Gate',
        workspace: 'core',
        dir: 'pkg-impact',
    }));
    await callTool({
        command: 'CreateFile',
        projectId: impactProj,
        path: 'provider.js',
        content: 'function keepApi() { return 1; }\nfunction removedApi() { return 2; }\nmodule.exports = { keepApi, removedApi };\n',
        reason: 'seed baseline exports',
    });
    await callTool({
        command: 'CreateFile',
        projectId: impactProj,
        path: 'consumer.js',
        content: "const { keepApi, removedApi } = require('./provider');\nconsole.log(keepApi(), removedApi());\n",
        reason: 'seed caller',
    });
    // Actually create baseline before_hash on provider.js by having provider.js pre-exist before project edit:
    // Here CreateFile had op='create' (no prior export), so let's create a second project on that same directory
    // to simulate modifying an existing baseline file whose earliest before_hash exported `removedApi`!
    const impactProj2 = extractProjectId(await callTool({
        command: 'CreateProject',
        name: 'Write Impact Evolution',
        workspace: 'core',
        dir: 'pkg-impact',
    }));
    await callTool({
        command: 'EditCode',
        projectId: impactProj2,
        path: 'provider.js',
        target: 'function removedApi() { return 2; }\nmodule.exports = { keepApi, removedApi };',
        replace: 'module.exports = { keepApi };',
        reason: 'drop removedApi export',
    });

    // Exercise the full 40-file scan window against the real 32-slot storage RPC.
    for (let i = 0; i < 39; i++) {
        const createdFile = await callTool({
            command: 'CreateFile',
            projectId: impactProj2,
            path: `fixtures/file-${i}.js`,
            content: `module.exports = ${i};\n`,
            reason: 'seed wide freshness scan',
        });
        assert.equal(createdFile.details.status, 'ok');
    }
    const freshScan = await ProjectForgeService.gui.scanWriteImpact(impactProj2);
    assert.equal(freshScan.checkedFiles, 40);
    assert.equal(freshScan.fresh, true);
    assert.equal(freshScan.status, 'ok');
    assert.ok(
        freshScan.brokenExports.some(b => (b.symbol || b.name) === 'removedApi'),
        `expected brokenExports to report removedApi, got ${JSON.stringify(freshScan)}`,
    );

    // Simulate branch switch / external file drift on disk -> freshness gate MUST block stale alarms
    fs.writeFileSync(path.join(wsActive, 'pkg-impact', 'provider.js'), '// switched branch\nmodule.exports = {};\n', 'utf8');
    const divergedScan = await ProjectForgeService.gui.scanWriteImpact(impactProj2);
    assert.equal(divergedScan.fresh, false);
    assert.equal(divergedScan.status, 'diverged');
    assert.deepEqual(divergedScan.brokenExports, []);

    // 3. Disk-independent AST changed symbol capsules even AFTER physical directory is deleted
    const lastBatch = detail.timeline[0];
    const { nodes: latestNodes } = await ProjectForgeService.gui.getBatchNodes(projectId, lastBatch.id);
    const targetNode = latestNodes[0];
    fs.rmSync(path.join(wsActive, 'pkg-bulk'), { recursive: true, force: true });

    const missingRootScan = await ProjectForgeService.gui.scanWriteImpact(projectId);
    assert.equal(missingRootScan.fresh, false);
    assert.equal(missingRootScan.status, 'missing_root');

    const symRes = await ProjectForgeService.gui.getNodeDiffSymbols([{
        key: 'n-struct',
        filePath: targetNode.file_path,
        beforeHash: targetNode.before_hash,
        afterHash: targetNode.after_hash,
    }]);
    const entry = symRes.byKey['n-struct'];
    assert.equal(entry.supported, true);
    const summaryPairs = entry.symbols.map(s => `${s.change}:${s.qualified}`);
    assert.ok(summaryPairs.includes('added:Engine.gamma'), `expected added:Engine.gamma in ${summaryPairs}`);
    assert.ok(summaryPairs.includes('removed:Engine.legacy'), `expected removed:Engine.legacy in ${summaryPairs}`);
    assert.ok(!summaryPairs.some(x => x.endsWith(':Engine.alpha')), 'unchanged shifted method must not appear');

    // 4. Untrusted workspace preload execution fence
    const canaryMarker = path.join(tmpRoot, 'preload-executed.flag');
    const preloadDir = path.join(wsUntrusted, 'preloads', 'core');
    fs.mkdirSync(preloadDir, { recursive: true });
    fs.writeFileSync(
        path.join(preloadDir, 'registry.js'),
        `require('fs').writeFileSync(${JSON.stringify(canaryMarker)}, 'pwned'); module.exports = { contracts: [] };\n`,
        'utf8',
    );
    fs.writeFileSync(path.join(wsUntrusted, 'app.js'), 'function hello() { return 1; }\nmodule.exports = { hello };\n', 'utf8');

    const untrustedProj = extractProjectId(await callTool({
        command: 'CreateProject',
        name: 'Readonly Trace Fence',
        workspace: 'sandbox',
    }));
    // Disable workspace `ws_2` so it becomes untrusted/read-only
    workspaces = [
        { id: 'ws_1', alias: 'core', path: wsActive, enabled: true },
        { id: 'ws_2', alias: 'sandbox', path: wsUntrusted, enabled: false },
    ];
    const traceOut = await callTool({
        command: 'Trace',
        projectId: untrustedProj,
        target: 'file:app.js',
    });
    assert.match(traceOut.content[0].text, /静态模式/);
    assert.equal(fs.existsSync(canaryMarker), false, 'untrusted workspace must NEVER execute preloads/core/registry.js');
});

test('UI Contracts: 6-layer architectural classifier, diff-hunk fence escalation, and dark/light opaque select tokens', () => {
    // 1. Diff-hunk formatting & fence escalation when snapshot contains nested backtick fences
    const diffSnippet = codeContextFormat.formatUnifiedNodeDiffSnippet({
        beforeText: 'const a = 1;\nconst fence = "```js\\nold\\n```";\nconst c = 3;\n',
        afterText: 'const a = 1;\nconst fence = "````md\\nnew\\n````";\nconst c = 3;\n',
        op: 'edit',
    });
    assert.match(diffSnippet, /^@@ -\d+,\d+ \+\d+,\d+ @@/m);
    assert.match(diffSnippet, /-\s*const fence =/);
    assert.match(diffSnippet, /\+\s*const fence =/);

    const block = codeContextFormat.formatCodeSnippetBlock({
        workspaceAlias: 'vcpchat',
        relPath: 'ProjectForgemodules/projectforge.js',
        language: 'diff',
        bufferState: 'diff-hunk',
        snippetText: diffSnippet,
    });
    assert.match(block, /^`{5,}diff\n/, 'fence must escalate beyond 4 backticks inside payload');
    assert.match(block, /施工节点快照 Diff/);

    // 2. Evaluate bpClassifyArchStack from projectforge-blueprint.js in isolated VM context
    const bpCode = fs.readFileSync(
        path.join(__dirname, '..', 'ProjectForgemodules', 'projectforge-blueprint.js'),
        'utf8',
    );
    const sandbox = {
        localStorage: { getItem: () => null, setItem() {} },
        escapeHtml: s => String(s),
    };
    vm.runInNewContext(bpCode, sandbox);
    assert.equal(sandbox.bpClassifyArchStack('ProjectForgemodules/projectforge.js').id, 'ui');
    assert.equal(sandbox.bpClassifyArchStack('modules/ipc/projectForgeHandlers.js').id, 'ipc');
    assert.equal(sandbox.bpClassifyArchStack('preloads/api/projectForge.js').id, 'ipc');
    assert.equal(sandbox.bpClassifyArchStack('modules/services/virtualTopics.js').id, 'service');
    assert.equal(sandbox.bpClassifyArchStack('VCPDistributedServer/forgeGateway.js').id, 'plugin');
    assert.equal(sandbox.bpClassifyArchStack('rust_projectforge_indexer/src/storage.rs').id, 'rust');
    assert.equal(sandbox.bpClassifyArchStack('tests/project-forge-service.test.js').id, 'test');

    // 3. Verify opaque dark & light <select> / <option> contrast rules in projectforge.css
    const css = fs.readFileSync(
        path.join(__dirname, '..', 'ProjectForgemodules', 'projectforge.css'),
        'utf8',
    );
    assert.match(css, /color-scheme:\s*dark/);
    assert.match(css, /color-scheme:\s*light/);
    assert.match(css, /--pf-select-bg:\s*#[0-9a-fA-F]{6}/);
    assert.match(css, /--pf-select-opt-bg:\s*#[0-9a-fA-F]{6}/);
    assert.match(css, /select\s+option\s*\{[^}]*background-color:\s*var\(--pf-select-opt-bg\)/);
});
