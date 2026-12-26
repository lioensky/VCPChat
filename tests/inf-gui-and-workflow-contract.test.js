'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function loadSchemaFormBuilder() {
    return import('../VCPHumanToolBox/renderer_modules/schema-form-builder.js');
}

async function loadWorkflowLens() {
    return import('../VCPHumanToolBox/renderer_modules/workflow-lens.js');
}

async function loadWorkflowPanel() {
    return import('../VCPHumanToolBox/renderer_modules/workflow-panel.js');
}

test('HumanToolBox V2 schema-form-builder compiles SSOT JSON Schema, preserves native types, and routes dynamic routeKey & shell command params', async () => {
    const {
        classifyFieldWidget,
        partitionSchemaFields,
        resolveAndCollectArgs
    } = await loadSchemaFormBuilder();

    // 1. JSON Schema object (BilibiliFetch style) -> native integer & enum preservation + implicit maid
    const biliCmd = {
        id: 'fetch_video',
        commandIdentifier: 'FetchBilibiliVideo',
        invocation: { injectCommand: true, routeKey: 'command', routeValue: 'fetch_video' },
        hasExplicitMaid: false,
        parametersSchema: {
            type: 'object',
            required: ['video'],
            properties: {
                video: { type: 'string', description: 'BV号或链接' },
                mode: { type: 'string', enum: ['text', 'frames', 'hybrid'], default: 'text' },
                max_frames: { type: 'integer', default: 12, dependsOn: { mode: ['frames', 'hybrid'] } }
            }
        }
    };
    const biliParts = partitionSchemaFields(biliCmd);
    assert.deepEqual(biliParts.primaryFields.map(f => f.name), ['video']);
    assert.deepEqual(biliParts.advancedFields.map(f => f.name), ['mode', 'max_frames']);
    assert.equal(classifyFieldWidget('mode', biliCmd.parametersSchema.properties.mode), 'segmented-enum');

    const biliArgsFrames = await resolveAndCollectArgs({
        rawValues: { video: 'BV1xx411c7mD', mode: 'frames', max_frames: '16' },
        commandSpec: biliCmd,
        callerMaid: 'Tester'
    });
    assert.deepEqual(biliArgsFrames, {
        command: 'fetch_video',
        maid: 'Tester',
        video: 'BV1xx411c7mD',
        mode: 'frames',
        max_frames: 16
    });

    // When mode === 'text', max_frames dependsOn is inactive and automatically omitted
    const biliArgsText = await resolveAndCollectArgs({
        rawValues: { video: 'BV1xx411c7mD', mode: 'text', max_frames: '16' },
        commandSpec: biliCmd,
        callerMaid: 'Tester'
    });
    assert.deepEqual(biliArgsText, {
        command: 'fetch_video',
        maid: 'Tester',
        video: 'BV1xx411c7mD',
        mode: 'text'
    });

    // 2. Direct single-command plugin (SciCalculator style, injectCommand: false)
    const calcCmd = {
        id: 'Calculate',
        commandIdentifier: 'Calculate',
        invocation: { injectCommand: false, routeKey: null, routeValue: null },
        hasExplicitMaid: false,
        parametersSchema: {
            type: 'object',
            required: ['expression'],
            properties: {
                expression: { type: 'string', description: '数学表达式' }
            }
        }
    };
    const calcArgs = await resolveAndCollectArgs({
        rawValues: { expression: '2^10 + 24' },
        commandSpec: calcCmd,
        callerMaid: 'Tester'
    });
    assert.deepEqual(calcArgs, { maid: 'Tester', expression: '2^10 + 24' });
    assert.equal(Object.hasOwn(calcArgs, 'command'), false);

    // 3. Non-standard routeKey: 'action' (TomatoNovel style)
    const tomatoSearchCmd = {
        id: 'search',
        commandIdentifier: 'SearchNovel',
        invocation: { injectCommand: true, routeKey: 'action', routeValue: 'search' },
        hasExplicitMaid: false,
        parametersSchema: {
            type: 'object',
            required: ['keyword'],
            properties: {
                keyword: { type: 'string', description: '关键词' }
            }
        }
    };
    const tomatoArgs = await resolveAndCollectArgs({
        rawValues: { keyword: '诡秘之主' },
        commandSpec: tomatoSearchCmd,
        callerMaid: 'Tester'
    });
    assert.deepEqual(tomatoArgs, {
        action: 'search',
        maid: 'Tester',
        keyword: '诡秘之主'
    });
    assert.equal(Object.hasOwn(tomatoArgs, 'command'), false);

    // 4. Shell executor with injectCommand:false and business parameter named 'command'
    const psCmd = {
        id: 'ExecutePowerShell',
        commandIdentifier: 'ExecutePowerShell',
        invocation: { injectCommand: false, routeKey: null, routeValue: null },
        hasExplicitMaid: false,
        parametersSchema: {
            type: 'object',
            required: ['command'],
            properties: {
                command: { type: 'string', description: '要执行的PowerShell脚本' },
                cwd: { type: 'string', description: '工作目录' }
            }
        }
    };
    const psArgs = await resolveAndCollectArgs({
        rawValues: { command: 'Get-ChildItem -Force', cwd: '' },
        commandSpec: psCmd,
        callerMaid: 'Tester'
    });
    assert.deepEqual(psArgs, {
        maid: 'Tester',
        command: 'Get-ChildItem -Force'
    });
});

test('HumanToolBox V2 workflow-lens computes collision-free layered SVG DAG layout and Bezier edges', async () => {
    const { computeWorkflowDagLayout, buildCubicBezierPath } = await loadWorkflowLens();

    const definition = {
        id: 'multi_branch_digest',
        name: '双路并发调研合流',
        steps: {
            fetch_arxiv: { op: 'tool', tool: 'ArxivSearch', args: { query: '$inputs.topic' }, fallbackStepId: 'fallback_cache' },
            fetch_web: { op: 'tool', tool: 'TavilySearch', args: { query: '$inputs.topic' } },
            merge_report: {
                op: 'llm',
                prompt: '合并 {{$steps.fetch_arxiv.text}} 与 {{$steps.fetch_web.text}}'
            },
            fallback_cache: { op: 'transform', transformOp: 'template', input: 'offline', template: '{{$value}}' }
        }
    };
    const compiled = {
        layers: [['fetch_arxiv', 'fetch_web'], ['merge_report']],
        dependencies: {
            fetch_arxiv: [],
            fetch_web: [],
            merge_report: ['fetch_arxiv', 'fetch_web'],
            fallback_cache: []
        },
        fallbackOnlySteps: ['fallback_cache']
    };

    const layout = computeWorkflowDagLayout(definition, compiled);
    assert.equal(layout.nodes.length, 4);

    const byId = new Map(layout.nodes.map(n => [n.stepId, n]));
    // Layer 0 parallel nodes share X and have non-overlapping Y coordinates
    assert.equal(byId.get('fetch_arxiv').x, byId.get('fetch_web').x);
    assert.ok(byId.get('fetch_web').y >= byId.get('fetch_arxiv').y + byId.get('fetch_arxiv').height);
    // Layer 1 node sits strictly to the right of Layer 0
    assert.ok(byId.get('merge_report').x > byId.get('fetch_arxiv').x + byId.get('fetch_arxiv').width);
    // Fallback-only node is marked isFallback
    assert.equal(byId.get('fallback_cache').isFallback, true);

    // 2 primary data edges + 1 fallback edge, all valid cubic Bezier SVG paths
    assert.equal(layout.edges.filter(e => e.kind === 'data').length, 2);
    assert.equal(layout.edges.filter(e => e.kind === 'fallback').length, 1);
    for (const edge of layout.edges) {
        assert.match(edge.path, /^M \d+ \d+ C \d+ \d+, \d+ \d+, \d+ \d+$/);
    }
    assert.match(buildCubicBezierPath(100, 50, 260, 120), /^M 100 50 C /);
});

test('HumanToolBox V2 workflow-panel projects SSE events, Pin-Data payloads, snapshot recovery, and zero legacy WorkflowEditor remnants', async () => {
    const {
        createEmptyRunViewState,
        applyWorkflowSsePacket,
        restoreRunViewFromSnapshot,
        assemblePinnedStepsPayload,
        projectWorkflowOutputsToEnvelope
    } = await loadWorkflowPanel();

    const def = {
        id: 'pin_demo',
        steps: {
            s1: { op: 'tool', tool: 'VSearch' },
            s2_pruned: { op: 'tool', tool: 'VCPAlarm' },
            s3_final: { op: 'transform', transformOp: 'template' }
        }
    };

    let state = createEmptyRunViewState(def);
    state = applyWorkflowSsePacket(state, { event: 'run.started', runId: 'wfr-900', layers: [['s1'], ['s2_pruned', 's3_final']] });
    assert.equal(state.status, 'running');
    assert.equal(state.steps.s1.status, 'queued');

    state = applyWorkflowSsePacket(state, { event: 'step.state', stepId: 's1', status: 'cached', durationMs: 0, tcrId: 'tcr-101', preview: 'cached search' });
    state = applyWorkflowSsePacket(state, { event: 'step.state', stepId: 's2_pruned', status: 'pruned', durationMs: 0 });
    state = applyWorkflowSsePacket(state, {
        event: 'step.state',
        stepId: 's3_final',
        status: 'succeeded',
        durationMs: 42,
        tcrId: 'tcr-102',
        media: [{ type: 'image', url: 'file:///D:/chart.png' }]
    });
    state = applyWorkflowSsePacket(state, {
        event: 'run.finished',
        ok: true,
        status: 'succeeded',
        durationMs: 45,
        outputs: { text: '## 最终简报\n全部完成' }
    });

    assert.equal(state.status, 'succeeded');
    assert.equal(state.steps.s1.status, 'cached');
    assert.equal(state.steps.s2_pruned.status, 'pruned');

    const env = projectWorkflowOutputsToEnvelope(state);
    assert.equal(env.ok, true);
    assert.equal(env.text, '## 最终简报\n全部完成');
    assert.equal(env.media.length, 1);
    assert.equal(env.meta.tcrId, 'tcr-102');

    // Pin-Data payload filters out deleted/unknown step IDs
    const pins = assemblePinnedStepsPayload({ s1: ' tcr-101 ', stale_step: 'tcr-old', s3_final: '' }, def);
    assert.deepEqual(pins, { s1: 'tcr-101' });

    // Window-close snapshot recovery
    const recovered = restoreRunViewFromSnapshot(def, {
        runId: 'wfr-background-done',
        workflowId: 'pin_demo',
        status: 'succeeded',
        durationMs: 1280,
        steps: {
            s1: { status: 'succeeded', durationMs: 900, tcrId: 'tcr-801', preview: 'ok' },
            s2_pruned: { status: 'pruned', durationMs: 0 },
            s3_final: { status: 'succeeded', durationMs: 380, tcrId: 'tcr-802', preview: 'done' }
        },
        outputs: { text: '关窗后台完成报告' }
    });
    assert.equal(recovered.runId, 'wfr-background-done');
    assert.equal(recovered.steps.s1.tcrId, 'tcr-801');
    assert.equal(projectWorkflowOutputsToEnvelope(recovered).text, '关窗后台完成报告');

    // Zero legacy WorkflowEditormodules directory & zero forbidden tokens across VCPHumanToolBox
    const toolboxRoot = path.join(__dirname, '..', 'VCPHumanToolBox');
    assert.equal(
        fs.existsSync(path.join(toolboxRoot, 'WorkflowEditormodules')),
        false,
        '703KB legacy WorkflowEditormodules directory must be completely gone'
    );

    const forbiddenRe = /jsPlumb|WorkflowEditor_|pluginManager_apiConfig|49\.235\.138\.100|workflowEditor_savedWorkflows/i;
    function walkDir(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                walkDir(full);
            } else if (/\.(js|css|html|md|json)$/i.test(entry.name)) {
                const content = fs.readFileSync(full, 'utf8');
                assert.equal(
                    forbiddenRe.test(content),
                    false,
                    `Forbidden legacy token matched inside ${path.relative(toolboxRoot, full)}`
                );
            }
        }
    }
    walkDir(toolboxRoot);
});

test('Phase 4: target-agent distributed plugin manifests declare explicit properties.maid and workflow-panel preserves standby/rescued states', async () => {
    const pluginRoot = path.join(__dirname, '..', 'VCPDistributedServer', 'Plugin');
    const readManifest = (name) => JSON.parse(fs.readFileSync(path.join(pluginRoot, name, 'plugin-manifest.json'), 'utf8'));

    const topicMemo = readManifest('TopicMemo');
    for (const cmd of topicMemo.capabilities.invocationCommands) {
        assert.ok(cmd.parameters?.properties?.maid, `TopicMemo#${cmd.commandIdentifier} must declare explicit properties.maid`);
        if (cmd.commandIdentifier === 'ListTopics') {
            assert.ok(cmd.parameters.required.includes('maid'), 'TopicMemo#ListTopics maid must be required');
        } else {
            assert.ok(!(cmd.parameters.required || []).includes('maid'), `TopicMemo#${cmd.commandIdentifier} maid must remain optional for global topicId lookup`);
        }
    }

    const topicSponsor = readManifest('TopicSponsor');
    const findCmd = (m, id) => m.capabilities.invocationCommands.find(c => (c.commandIdentifier || c.command) === id);
    assert.ok(findCmd(topicSponsor, 'CreateTopic').parameters.required.includes('maid'));
    assert.ok(findCmd(topicSponsor, 'CreateFlowlockTopic').parameters.required.includes('maid'));
    assert.ok(findCmd(topicSponsor, 'CheckNewTopics').parameters.properties.maid);
    assert.ok(findCmd(topicSponsor, 'CheckUnreadMessages').parameters.properties.maid);
    assert.ok(findCmd(topicSponsor, 'CheckTopicOwnership').parameters.properties.maid);
    assert.equal(findCmd(topicSponsor, 'ReplyToTopic').parameters.properties.maid, undefined, 'ReplyToTopic uses maid only as caller attribution');

    const deepMemo = readManifest('DeepMemo');
    assert.ok(findCmd(deepMemo, 'DeepMemo').parameters.required.includes('maid'));

    const bladeGame = readManifest('BladeGame');
    assert.ok(findCmd(bladeGame, 'StartGame').parameters.required.includes('maid'));

    // Standby & rescued state machine projection
    const { STATUS_LABELS } = await loadWorkflowLens();
    assert.equal(STATUS_LABELS.standby, '候命备用');
    assert.equal(STATUS_LABELS.retrying, '重试中');
    assert.equal(STATUS_LABELS.rescued, '已降级救场');
    assert.equal(STATUS_LABELS.cancelled, '已取消');

    const { createEmptyRunViewState, applyWorkflowSsePacket } = await loadWorkflowPanel();
    const fbDef = {
        id: 'fb_standby_test',
        steps: {
            primary: { op: 'tool', tool: 'GoogleSearch', fallbackStepId: 'backup_used' },
            backup_used: { op: 'tool', tool: 'TavilySearch' },
            ok_node: { op: 'tool', tool: 'UrlFetch', fallbackStepId: 'backup_unused' },
            backup_unused: { op: 'transform', transformOp: 'template' }
        }
    };
    let view = createEmptyRunViewState(fbDef, { fallbackOnlySteps: ['backup_used', 'backup_unused'] });
    assert.equal(view.steps.backup_unused.status, 'standby');
    view = applyWorkflowSsePacket(view, {
        event: 'run.started',
        runId: 'wfr-fb-1',
        layers: [['primary', 'ok_node']],
        fallbackOnlySteps: ['backup_used', 'backup_unused']
    });
    assert.equal(view.steps.primary.status, 'queued');
    assert.equal(view.steps.backup_unused.status, 'standby', 'run.started must keep fallbackOnlySteps in standby instead of queued');

    view = applyWorkflowSsePacket(view, {
        event: 'step.state',
        stepId: 'backup_used',
        status: 'succeeded',
        tcrId: 'tcr-bak-2'
    });
    view = applyWorkflowSsePacket(view, {
        event: 'step.state',
        stepId: 'primary',
        status: 'rescued',
        tcrId: 'tcr-pri-fail-1',
        rescuedBy: 'backup_used',
        effectiveTcrId: 'tcr-bak-2'
    });
    assert.equal(view.steps.primary.status, 'rescued');
    assert.equal(view.steps.primary.tcrId, 'tcr-pri-fail-1');
    assert.equal(view.steps.primary.effectiveTcrId, 'tcr-bak-2');
    assert.equal(view.steps.backup_unused.status, 'standby');
});
