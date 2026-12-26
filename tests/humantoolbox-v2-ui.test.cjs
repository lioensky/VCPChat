'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { fileURLToPath } = require('node:url');

const { describeApis } = require('../preloads/core/registry');
const WINDOW_APP_IDS = require('../modules/services/windowAppIds');
const {
    humanServiceOrigin,
    fetchHumanApi,
    postHumanTool
} = require('../modules/utils/vcpServerRoutes');

function loadHumanToolboxHandlersWithMockElectron() {
    const handlersMap = new Map();
    const ipcMain = {
        handle: (channel, fn) => handlersMap.set(channel, fn)
    };
    let lastCreateFromPathArg = null;
    const mockElectron = {
        BrowserWindow: { fromWebContents: () => null },
        clipboard: { writeImage: () => {} },
        dialog: { showSaveDialog: async () => ({ canceled: true }) },
        nativeImage: {
            createFromDataURL: () => ({}),
            createFromPath: (p) => { lastCreateFromPathArg = p; return {}; },
            createFromBuffer: () => ({})
        }
    };

    const targetPath = require.resolve('../modules/ipc/humanToolboxHandlers');
    delete require.cache[targetPath];
    const originalLoad = Module._load;
    let mod;
    try {
        Module._load = function (request, parent, isMain) {
            if (request === 'electron') return mockElectron;
            return originalLoad.call(this, request, parent, isMain);
        };
        mod = require('../modules/ipc/humanToolboxHandlers');
    } finally {
        Module._load = originalLoad;
    }
    return { mod, ipcMain, handlersMap, getLastCreateFromPathArg: () => lastCreateFromPathArg };
}

test('Phase 2A: utility preload registry & humanToolboxHandlers channel alignment', () => {
    assert.equal(WINDOW_APP_IDS.HUMAN_TOOLBOX, 'human-toolbox');

    const apis = describeApis().filter(a => a.domain === 'humanToolbox');
    assert.ok(apis.length >= 22, 'humanToolbox preload domain exposes full V2 API set');

    const handlerSource = fs.readFileSync(
        path.join(__dirname, '..', 'modules', 'ipc', 'humanToolboxHandlers.js'),
        'utf8'
    );

    for (const apiEntry of apis) {
        assert.deepEqual(apiEntry.roles, ['utility'], `${apiEntry.name} must be strictly utility-scoped`);
        if (apiEntry.name.startsWith('on')) continue; // push event subscriptions
        assert.ok(
            handlerSource.includes(`ipcMain.handle('${apiEntry.channel}'`),
            `Main process humanToolboxHandlers.js must register channel '${apiEntry.channel}' for ${apiEntry.name}`
        );
    }

    // Legacy standalone Electron shell & config files must remain deleted
    const retiredFiles = [
        'VCPHumanToolBox/main.js',
        'VCPHumanToolBox/preload.js',
        'VCPHumanToolBox/package.json',
        'VCPHumanToolBox/start.bat',
        'VCPHumanToolBox/renderer_modules/config.js',
        'VCPHumanToolBox/renderer_modules/tool-manager.js'
    ];
    for (const rel of retiredFiles) {
        assert.equal(
            fs.existsSync(path.join(__dirname, '..', rel)),
            false,
            `Legacy file ${rel} must be physically removed`
        );
    }
});

test('Phase 2A: vcpServerRoutes humanServiceOrigin, fetchHumanApi, and normalized postHumanTool routing', async (t) => {
    assert.equal(humanServiceOrigin({ vcpServerUrl: 'http://127.0.0.1:6005/v1/chat/completions' }), 'http://127.0.0.1:6007');
    assert.equal(humanServiceOrigin({ vcpServerUrl: 'http://127.0.0.1:6005', vcpToolUrl: 'https://vcp.example.com:7007/v1' }), 'https://vcp.example.com:7007');

    const received = [];
    const srv = http.createServer((req, res) => {
        let body = '';
        req.on('data', chunk => { body += chunk; });
        req.on('end', () => {
            received.push({
                method: req.method,
                url: req.url,
                auth: req.headers.authorization,
                ifNoneMatch: req.headers['if-none-match'],
                body: body ? JSON.parse(body) : null
            });
            res.writeHead(200, { 'Content-Type': 'application/json', ETag: 'W/"abc123"' });
            res.end(JSON.stringify({ ok: true }));
        });
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        srv.closeAllConnections?.();
        srv.close();
    });
    const port = srv.address().port;
    const settings = {
        vcpServerUrl: `http://127.0.0.1:${port - 2}/v1/chat/completions`,
        vcpToolUrl: `http://127.0.0.1:${port}`,
        vcpToolKey: 'secret-tool-key'
    };

    const catRes = await fetchHumanApi(settings, '/v1/human/catalog', {
        method: 'GET',
        headers: { 'If-None-Match': 'W/"prev"' }
    });
    assert.equal(catRes.status, 200);

    const toolRes = await postHumanTool(settings, 'SciCalculator', { expression: '6*7' }, { normalized: true });
    assert.equal(toolRes.status, 200);

    assert.equal(received.length, 2);
    assert.equal(received[0].url, '/v1/human/catalog');
    assert.equal(received[0].auth, 'Bearer secret-tool-key');
    assert.equal(received[0].ifNoneMatch, 'W/"prev"');
    assert.equal(received[1].url, '/v1/human/tool?envelope=normalized');
    assert.deepEqual(received[1].body, { name: 'SciCalculator', arguments: { expression: '6*7' } });
});

test('Phase 2A: humanToolboxHandlers isolated prefs, SHA-256 temp image staging, fallback normalizer & SSE frame parser', async (t) => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ht-v2-handlers-'));
    t.after(async () => {
        await fsp.rm(tmpRoot, { recursive: true, force: true });
    });

    const settingsFile = path.join(tmpRoot, 'settings.json');
    await fsp.writeFile(settingsFile, JSON.stringify({ userName: 'Tester', theme: 'dark' }), 'utf8');
    const settingsStatBefore = await fsp.stat(settingsFile);

    const { mod, ipcMain, handlersMap, getLastCreateFromPathArg } = loadHumanToolboxHandlersWithMockElectron();
    mod.initialize({
        app: { getPath: () => tmpRoot },
        ipcMain,
        projectRoot: tmpRoot,
        appDataRoot: tmpRoot,
        getSettings: () => ({ userName: 'Tester' }),
        getToolboxWindow: () => null
    });

    // 1. Isolated humantoolbox-prefs.json read/write without touching settings.json
    const saveRes = await handlersMap.get('ht:save-prefs')({}, {
        pinnedTools: ['BilibiliFetch', 'wf:daily_brief'],
        callerMaid: '程宸Cod',
        drafts: { 'BilibiliFetch#fetch_video': { video: 'BV123' } }
    });
    assert.equal(saveRes.success, true);

    const loadedPrefs = await handlersMap.get('ht:load-prefs')({});
    assert.deepEqual(loadedPrefs.pinnedTools, ['BilibiliFetch', 'wf:daily_brief']);
    assert.equal(loadedPrefs.callerMaid, '程宸Cod');

    const settingsStatAfter = await fsp.stat(settingsFile);
    assert.equal(
        settingsStatAfter.mtimeMs,
        settingsStatBefore.mtimeMs,
        'Saving HumanToolBox prefs MUST NOT touch AppData/settings.json'
    );

    // 2. Content-addressed image staging -> file:// URI & deduplication
    const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const dataUrl = `data:image/png;base64,${pngBase64}`;
    const staged1 = await handlersMap.get('ht:stage-temp-image')({}, { dataUrl });
    const staged2 = await handlersMap.get('ht:stage-temp-image')({}, { dataUrl });
    assert.equal(staged1.success, true);
    assert.match(staged1.fileUrl, /^file:\/\/\//);
    assert.equal(staged1.fileUrl, staged2.fileUrl, 'Identical image bytes deduplicate to same content-addressed file:// URI');
    assert.equal(fs.existsSync(fileURLToPath(staged1.fileUrl)), true);

    const copyRes = await handlersMap.get('ht:copy-image')({}, staged1.fileUrl);
    assert.equal(copyRes.success, true);
    assert.equal(typeof getLastCreateFromPathArg(), 'string', 'nativeImage.createFromPath must receive string filesystem path, not URL object');

    const invalidStage = await handlersMap.get('ht:stage-temp-image')({}, { dataUrl: 'javascript:alert(1)' });
    assert.equal(invalidStage.success, false);

    // 3. fallbackNormalizeEnvelope adversarial cases
    const unwrapped = mod.fallbackNormalizeEnvelope({
        original_plugin_output: '# Markdown Title\nHello',
        tool_call_record_id: 'tcr-99',
        MaidName: 'Tester'
    });
    assert.equal(unwrapped.ok, true);
    assert.equal(unwrapped.text, '# Markdown Title\nHello');
    assert.equal(unwrapped.meta.tcrId, 'tcr-99');

    const failedEnv = mod.fallbackNormalizeEnvelope({ plugin_error: 'Timeout exceeded' });
    assert.equal(failedEnv.ok, false);
    assert.equal(failedEnv.status, 'failed');
    assert.equal(failedEnv.text, 'Timeout exceeded');

    // 4. pumpSseResponse split-chunk UTF-8 frame reconstruction
    const encoder = new TextEncoder();
    const rawFrames = [
        'event: run.started\ndata: {"runId":"wfr-1","layers":[["s1"],["s2"]]}',
        '\n\nevent: step.state\ndata: {"stepId":"s1","status":"cached","label":"琥珀火精"}\n\n',
        'event: run.finished\ndata: {"runId":"wfr-1","ok":true}\n\n'
    ].join('');
    const bytes = encoder.encode(rawFrames);
    // Split mid-character across 7-byte chunks to stress UTF-8 streaming decoder
    const chunks = [];
    for (let i = 0; i < bytes.length; i += 7) {
        chunks.push(bytes.slice(i, i + 7));
    }
    const stream = new ReadableStream({
        start(controller) {
            for (const c of chunks) controller.enqueue(c);
            controller.close();
        }
    });
    const packets = [];
    await mod.pumpSseResponse({ body: stream }, pkt => packets.push(pkt));
    assert.equal(packets.length, 3);
    assert.equal(packets[0].event, 'run.started');
    assert.deepEqual(packets[0].layers, [['s1'], ['s2']]);
    assert.equal(packets[1].label, '琥珀火精');
    assert.equal(packets[2].ok, true);
});

test('Phase 2B: schema-form-builder dual-semantic maid routing, native type coercion, and data:image -> file:// staging', async () => {
    const {
        coerceRawFieldValue,
        resolveAndCollectArgs
    } = await import('../VCPHumanToolBox/renderer_modules/schema-form-builder.js');
    const { createPreferencesStore } = await import('../VCPHumanToolBox/renderer_modules/preferences-store.js');

    // 1. Dual-semantic maid Case A: Ordinary tool (!hasExplicitMaid) -> injects callerMaid
    const ordinaryArgs = await resolveAndCollectArgs({
        rawValues: { query: 'VCP Super Renderer' },
        commandSpec: {
            hasExplicitMaid: false,
            invocation: { injectCommand: true, routeKey: 'command', routeValue: 'search' },
            parametersSchema: {
                type: 'object',
                required: ['query'],
                properties: { query: { type: 'string' } }
            }
        },
        callerMaid: 'Tester'
    });
    assert.deepEqual(ordinaryArgs, { command: 'search', maid: 'Tester', query: 'VCP Super Renderer' });

    // 2. Dual-semantic maid Case B: Target-required tool (DailyNote#create) -> uses explicit target maid
    const dailyNoteArgs = await resolveAndCollectArgs({
        rawValues: { maid: '程宸Cod', folder: '程宸Cod的华空城审计', contentText: '[23:30] 闭环' },
        commandSpec: {
            hasExplicitMaid: true,
            invocation: { injectCommand: true, routeKey: 'command', routeValue: 'create' },
            parametersSchema: {
                type: 'object',
                required: ['maid', 'contentText'],
                properties: {
                    maid: { type: 'string' },
                    folder: { type: 'string' },
                    contentText: { type: 'string' }
                }
            }
        },
        callerMaid: 'Tester'
    });
    assert.equal(dailyNoteArgs.maid, '程宸Cod');

    // 3. Dual-semantic maid Case C: Optional target-scope tool (LightMemo#memory_ab) -> blank maid MUST be omitted
    const lightMemoArgs = await resolveAndCollectArgs({
        rawValues: { maid: '   ', query: '莫比乌斯环', top_k: '8', include_cold: false },
        commandSpec: {
            hasExplicitMaid: true,
            invocation: { injectCommand: true, routeKey: 'command', routeValue: 'memory_ab' },
            parametersSchema: {
                type: 'object',
                required: ['query'],
                properties: {
                    maid: { type: 'string' },
                    query: { type: 'string' },
                    top_k: { type: 'integer', minimum: 1, maximum: 50 },
                    include_cold: { type: 'boolean' },
                    filters: { type: 'object' }
                }
            }
        },
        callerMaid: 'Tester'
    });
    assert.equal(Object.hasOwn(lightMemoArgs, 'maid'), false, 'Blank optional explicit maid must NEVER be overwritten by callerMaid');
    assert.equal(lightMemoArgs.top_k, 8);
    assert.equal(typeof lightMemoArgs.top_k, 'number');
    assert.equal(lightMemoArgs.include_cold, false);

    // 4. Strict validation errors on malformed JSON, non-integer, and out-of-range numbers
    assert.throws(
        () => coerceRawFieldValue('3.5', { type: 'integer' }, 'max_frames', true),
        /必须是整数/
    );
    assert.throws(
        () => coerceRawFieldValue('999', { type: 'integer', maximum: 50 }, 'top_k', false),
        /不能大于 50/
    );
    assert.throws(
        () => coerceRawFieldValue('{bad json', { type: 'object' }, 'filters', false),
        /JSON 语法错误/
    );
    assert.equal(
        coerceRawFieldValue('2', { type: 'integer', enum: [1, 2, 4] }, 'upscale', false),
        2,
        'Numeric enum option from HTML string value restores back to number'
    );

    // 5. Image canvas data:image/* staging to file:// across single field, array, and extraDynamicImages
    const stagedCalls = [];
    const fakeStage = async ({ dataUrl }) => {
        stagedCalls.push(dataUrl);
        return { success: true, fileUrl: `file:///D:/temp/img_${stagedCalls.length}.png` };
    };
    const imgArgs = await resolveAndCollectArgs({
        rawValues: {
            prompt: 'amber spark',
            image_url: 'data:image/png;base64,AAAA',
            ref_images: ['https://example.com/a.png', 'data:image/webp;base64,BBBB']
        },
        extraDynamicImages: {
            image_url_2: 'data:image/jpeg;base64,CCCC'
        },
        commandSpec: {
            hasExplicitMaid: false,
            invocation: { injectCommand: false },
            parametersSchema: {
                type: 'object',
                required: ['prompt'],
                properties: {
                    prompt: { type: 'string' },
                    image_url: { type: 'string', uiWidget: 'image' },
                    ref_images: { type: 'array', uiWidget: 'image' }
                }
            }
        },
        callerMaid: 'Tester',
        stageTempImage: fakeStage
    });
    assert.equal(stagedCalls.length, 3);
    assert.equal(imgArgs.image_url, 'file:///D:/temp/img_1.png');
    assert.deepEqual(imgArgs.ref_images, ['https://example.com/a.png', 'file:///D:/temp/img_2.png']);
    assert.equal(imgArgs.image_url_2, 'file:///D:/temp/img_3.png');

    // 6. Preferences store strips Base64 data:image from persisted drafts
    let savedSnapshot = null;
    const store = createPreferencesStore({
        htLoadPrefs: async () => ({ pinnedTools: [], callerMaid: '', drafts: {} }),
        htSavePrefs: async (snap) => { savedSnapshot = snap; return { success: true }; }
    }, { debounceMs: 5 });
    await store.load();
    store.setDraft('ImgTool#edit', {
        prompt: 'keep me',
        image_url: 'data:image/png;base64,SHOULD_BE_STRIPPED'
    });
    await store.flushSave();
    assert.deepEqual(savedSnapshot.drafts['ImgTool#edit'], { prompt: 'keep me' });
});

test('Phase 3 E2E: ht:start-workflow-run SSE View Projection & window-close disconnect immunity', async (t) => {
    const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ht-v2-wf-e2e-'));
    t.after(async () => {
        await fsp.rm(tmpRoot, { recursive: true, force: true });
    });

    let backendFinishedAfterDisconnect = false;
    const durableRuns = new Map();

    const sseServer = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url === '/v1/human/workflows/resilient_flow/run') {
            let body = '';
            req.on('data', c => { body += c; });
            req.on('end', async () => {
                const parsed = JSON.parse(body || '{}');
                const runId = parsed.pinnedSteps?.step1 ? 'wfr-pinned' : 'wfr-close-immune';
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream; charset=utf-8',
                    'Cache-Control': 'no-cache'
                });
                const safeWrite = (evt, data) => {
                    if (!res.writableEnded && !res.destroyed) {
                        res.write(`event: ${evt}\ndata: ${JSON.stringify(data)}\n\n`);
                    }
                };

                safeWrite('run.started', { runId, workflowId: 'resilient_flow', layers: [['step1'], ['step2']] });
                if (parsed.pinnedSteps?.step1) {
                    safeWrite('step.state', {
                        runId,
                        workflowId: 'resilient_flow',
                        stepId: 'step1',
                        status: 'cached',
                        durationMs: 0,
                        tcrId: parsed.pinnedSteps.step1
                    });
                } else {
                    safeWrite('step.state', { runId, workflowId: 'resilient_flow', stepId: 'step1', status: 'running' });
                    await new Promise(r => setTimeout(r, 60));
                    backendFinishedAfterDisconnect = true;
                }

                const finalSnap = {
                    runId,
                    workflowId: 'resilient_flow',
                    status: 'succeeded',
                    durationMs: 65,
                    layers: [['step1'], ['step2']],
                    steps: {
                        step1: {
                            status: parsed.pinnedSteps?.step1 ? 'cached' : 'succeeded',
                            durationMs: parsed.pinnedSteps?.step1 ? 0 : 60,
                            tcrId: parsed.pinnedSteps?.step1 || 'tcr-fresh-1',
                            preview: 'step1 done'
                        },
                        step2: {
                            status: 'succeeded',
                            durationMs: 5,
                            tcrId: 'tcr-fresh-2',
                            preview: 'step2 done'
                        }
                    },
                    outputs: { text: `Completed ${runId} by ${parsed.maid}` }
                };
                durableRuns.set(runId, finalSnap);
                safeWrite('step.state', { runId, workflowId: 'resilient_flow', stepId: 'step2', status: 'succeeded', durationMs: 5, tcrId: 'tcr-fresh-2' });
                safeWrite('run.finished', { runId, workflowId: 'resilient_flow', ok: true, status: 'succeeded', durationMs: 65, outputs: finalSnap.outputs });
                if (!res.writableEnded && !res.destroyed) res.end();
            });
            return;
        }

        const runMatch = /^\/v1\/human\/workflows\/runs\/([^/]+)$/.exec(req.url || '');
        if (req.method === 'GET' && runMatch) {
            const snap = durableRuns.get(decodeURIComponent(runMatch[1]));
            res.writeHead(snap ? 200 : 404, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(snap || { error: 'Not found' }));
            return;
        }
        res.writeHead(404).end();
    });

    await new Promise(resolve => sseServer.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        sseServer.closeAllConnections?.();
        sseServer.close();
    });
    const port = sseServer.address().port;

    const { mod, ipcMain, handlersMap } = loadHumanToolboxHandlersWithMockElectron();
    mod.initialize({
        app: { getPath: () => tmpRoot },
        ipcMain,
        projectRoot: tmpRoot,
        appDataRoot: tmpRoot,
        getSettings: () => ({
            vcpServerUrl: `http://127.0.0.1:${port - 2}`,
            vcpToolUrl: `http://127.0.0.1:${port}`,
            vcpToolKey: 'e2e-key',
            userName: 'Tester'
        }),
        getToolboxWindow: () => null
    });

    const {
        createEmptyRunViewState,
        applyWorkflowSsePacket,
        restoreRunViewFromSnapshot
    } = await import('../VCPHumanToolBox/renderer_modules/workflow-panel.js');

    const def = { id: 'resilient_flow', steps: { step1: { op: 'tool' }, step2: { op: 'tool' } } };

    // Case 1: Live Pin-Data SSE stream forwards packets to renderer webContents
    const sender1 = new EventEmitter();
    sender1.isDestroyed = () => false;
    const forwarded1 = [];
    sender1.send = (channel, pkt) => {
        if (channel === 'ht:workflow-event') forwarded1.push(pkt);
    };

    const runRes1 = await handlersMap.get('ht:start-workflow-run')(
        { sender: sender1 },
        { workflowId: 'resilient_flow', inputs: {}, pinnedSteps: { step1: 'tcr-pin-007' }, maid: 'Tester' }
    );
    assert.equal(runRes1.success, true);
    let view1 = createEmptyRunViewState(def);
    for (const pkt of forwarded1) {
        view1 = applyWorkflowSsePacket(view1, pkt);
    }
    assert.equal(view1.status, 'succeeded');
    assert.equal(view1.steps.step1.status, 'cached');
    assert.equal(view1.steps.step1.tcrId, 'tcr-pin-007');
    assert.equal(view1.outputs.text, 'Completed wfr-pinned by Tester');

    // Case 2: Window closed mid-run -> SSE stream cleanly aborts in main process while backend finishes & snapshot recovers on reopen!
    let destroyed = false;
    const sender2 = new EventEmitter();
    sender2.isDestroyed = () => destroyed;
    sender2.send = (_ch, pkt) => {
        if (pkt.event === 'step.state' && pkt.status === 'running') {
            destroyed = true;
            sender2.emit('destroyed');
        }
    };

    const runRes2 = await handlersMap.get('ht:start-workflow-run')(
        { sender: sender2 },
        { workflowId: 'resilient_flow', inputs: {}, maid: 'Tester' }
    );
    assert.equal(runRes2.disconnected, true, 'Closing window releases SSE reader cleanly without crashing');

    // Wait briefly for backend to finish persisting wfr-close-immune
    await new Promise(r => setTimeout(r, 90));
    assert.equal(backendFinishedAfterDisconnect, true, 'Backend workflow run continues to completion after client window closes');

    const fetchedSnap = await handlersMap.get('ht:get-workflow-run')({}, 'wfr-close-immune');
    assert.equal(fetchedSnap.success, true);
    const recoveredView = restoreRunViewFromSnapshot(def, fetchedSnap.data);
    assert.equal(recoveredView.status, 'succeeded');
    assert.equal(recoveredView.steps.step1.tcrId, 'tcr-fresh-1');
    assert.equal(recoveredView.steps.step2.tcrId, 'tcr-fresh-2');
    assert.equal(recoveredView.outputs.text, 'Completed wfr-close-immune by Tester');
});
