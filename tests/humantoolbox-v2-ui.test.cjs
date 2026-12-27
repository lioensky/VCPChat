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

test('Phase 5 (B01-B04, A05 UI, C11-C12): RFC 8895 9-cell SSE framing, 6 terminal stream outcomes, latest-wins prefs serialization, and strict pin/boolean/enum guards', async (t) => {
    const tmpAppData = await fsp.mkdtemp(path.join(os.tmpdir(), 'ht-p5-ui-'));
    t.after(async () => {
        await fsp.rm(tmpAppData, { recursive: true, force: true });
    });

    const { mod, ipcMain, handlersMap } = loadHumanToolboxHandlersWithMockElectron();
    const { pumpSseResponse } = mod;

    // 1. B02: 9-cell SSE framing matrix (LF / CRLF / CR × 1B / 7B / 4096B byte chunks with multi-byte UTF-8 & heartbeat comments)
    const makeChunkedResponse = (rawBytes, chunkSize) => ({
        body: {
            getReader() {
                let offset = 0;
                return {
                    async read() {
                        if (offset >= rawBytes.length) return { value: undefined, done: true };
                        const slice = rawBytes.subarray(offset, Math.min(offset + chunkSize, rawBytes.length));
                        offset += chunkSize;
                        return { value: slice, done: false };
                    },
                    releaseLock() {}
                };
            }
        }
    });

    for (const [eolLabel, eol] of [['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']]) {
        const rawStream = [
            `: heartbeat`,
            ``,
            `event: run.started`,
            `data: {"runId":"wfr-101","workflowName":"测试流🌊"}`,
            ``,
            `event: step.state`,
            `data: {"stepId":"s1","status":"succeeded","preview":"琥珀织机✦READY"}`,
            ``,
            `event: run.finished`,
            `data: {"runId":"wfr-101","ok":true,"status":"succeeded"}`,
            ``,
            ``
        ].join(eol);
        const encoded = Buffer.from(rawStream, 'utf8');

        for (const chunkSize of [1, 7, 4096]) {
            const packets = [];
            await pumpSseResponse(makeChunkedResponse(encoded, chunkSize), (pkt) => packets.push(pkt));
            assert.equal(packets.length, 3, `B02 failed packet count for ${eolLabel} @ ${chunkSize}B`);
            assert.equal(packets[0].event, 'run.started');
            assert.equal(packets[0].workflowName, '测试流🌊');
            assert.equal(packets[1].event, 'step.state');
            assert.equal(packets[1].preview, '琥珀织机✦READY');
            assert.equal(packets[2].event, 'run.finished');
            assert.equal(packets[2].ok, true);
        }
    }

    // 2. B01 & B02 & C11: Mock HTTP server exercising all 6 SSE stream outcomes + records query passthrough
    let lastRecordsQueryUrl = '';
    const srv = http.createServer((req, res) => {
        if (req.url.startsWith('/v1/human/records?')) {
            lastRecordsQueryUrl = req.url;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ total: 0, records: [] }));
            return;
        }
        if (req.url === '/v1/human/workflows/runs/wfr-dropped-running') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ runId: 'wfr-dropped-running', status: 'running' }));
            return;
        }
        if (req.url === '/v1/human/workflows/empty_stream/run') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('');
            return;
        }
        if (req.url === '/v1/human/workflows/started_then_drop/run') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('event: run.started\r\ndata: {"runId":"wfr-dropped-running"}\r\n\r\n');
            return;
        }
        if (req.url === '/v1/human/workflows/run_error_frame/run') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('event: run.error\r\ndata: {"error":"Schema invalid","errors":["bad count"]}\r\n\r\n');
            return;
        }
        if (req.url === '/v1/human/workflows/finished_ok/run') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('event: run.finished\r\ndata: {"runId":"wfr-ok-1","ok":true,"status":"succeeded"}\r\n\r\n');
            return;
        }
        if (req.url === '/v1/human/workflows/finished_fail/run') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.end('event: run.finished\r\ndata: {"runId":"wfr-fail-1","ok":false,"status":"failed","error":"Boom"}\r\n\r\n');
            return;
        }
        res.destroy();
    });
    await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => srv.close(resolve)));
    const port = srv.address().port;

    let useUnreachablePort = false;
    mod.initialize({
        app: {},
        ipcMain,
        projectRoot: path.join(__dirname, '..'),
        appDataRoot: tmpAppData,
        getSettings: () => ({
            vcpServerUrl: `http://127.0.0.1:${useUnreachablePort ? 1 : port}`,
            vcpToolUrl: `http://127.0.0.1:${useUnreachablePort ? 1 : port}`,
            vcpToolKey: 'test-key',
            userName: 'Tester'
        }),
        getToolboxWindow: () => null
    });

    const makeSender = () => {
        const s = new EventEmitter();
        s.isDestroyed = () => false;
        s.send = () => {};
        return s;
    };

    const sEmpty = makeSender();
    const resEmpty = await handlersMap.get('ht:start-workflow-run')({ sender: sEmpty }, { workflowId: 'empty_stream' });
    assert.equal(resEmpty.success, false, 'B01: empty SSE stream must NOT report success:true');
    assert.equal(resEmpty.status, 'incomplete');
    assert.equal(sEmpty.listenerCount('destroyed'), 0);

    const sDrop = makeSender();
    const resDrop = await handlersMap.get('ht:start-workflow-run')({ sender: sDrop }, { workflowId: 'started_then_drop' });
    assert.equal(resDrop.success, false, 'B01: started-only dropped SSE stream must NOT report success:true');
    assert.equal(resDrop.status, 'incomplete');
    assert.equal(sDrop.listenerCount('destroyed'), 0);

    const sRunErr = makeSender();
    const resRunErr = await handlersMap.get('ht:start-workflow-run')({ sender: sRunErr }, { workflowId: 'run_error_frame' });
    assert.equal(resRunErr.success, false, 'B01: run.error frame must NOT report success:true');
    assert.equal(resRunErr.status, 'failed');
    assert.deepEqual(resRunErr.errors, ['bad count']);
    assert.equal(sRunErr.listenerCount('destroyed'), 0);

    const sOk = makeSender();
    const resOk = await handlersMap.get('ht:start-workflow-run')({ sender: sOk }, { workflowId: 'finished_ok' });
    assert.equal(resOk.success, true);
    assert.equal(resOk.status, 'succeeded');
    assert.equal(sOk.listenerCount('destroyed'), 0);

    const sFail = makeSender();
    const resFail = await handlersMap.get('ht:start-workflow-run')({ sender: sFail }, { workflowId: 'finished_fail' });
    assert.equal(resFail.success, false);
    assert.equal(resFail.status, 'failed');
    assert.equal(sFail.listenerCount('destroyed'), 0);

    useUnreachablePort = true;
    const sReject = makeSender();
    const resReject = await handlersMap.get('ht:start-workflow-run')({ sender: sReject }, { workflowId: 'network_reject' });
    assert.equal(resReject.success, false);
    assert.equal(sReject.listenerCount('destroyed'), 0, 'B02: fetch rejection before response must not leak destroyed listener on sender');
    useUnreachablePort = false;

    // C11: ht:query-records forwards search, offset, and detail
    await handlersMap.get('ht:query-records')({}, {
        toolName: 'LightMemo',
        search: 'RiverMemo',
        offset: 40,
        detail: true,
        limit: 20
    });
    assert.match(lastRecordsQueryUrl, /search=RiverMemo/);
    assert.match(lastRecordsQueryUrl, /offset=40/);
    assert.match(lastRecordsQueryUrl, /detail=true/);

    // 3. B04: Renderer createPreferencesStore out-of-order delayed storage race + main-process serialized ht:save-prefs
    const { createPreferencesStore } = await import('../VCPHumanToolBox/renderer_modules/preferences-store.js');
    let activeWrites = 0;
    let peakConcurrency = 0;
    let simulatedDisk = null;
    const delayedStore = createPreferencesStore({
        htLoadPrefs: async () => ({ pinnedTools: [], callerMaid: 'init', drafts: {} }),
        htSavePrefs: async (snap) => {
            activeWrites += 1;
            peakConcurrency = Math.max(peakConcurrency, activeWrites);
            const delayMs = snap.callerMaid === 'old' ? 50 : 5;
            await new Promise(r => setTimeout(r, delayMs));
            simulatedDisk = snap;
            activeWrites -= 1;
            return { success: true };
        }
    }, { debounceMs: 500 });

    delayedStore.setCallerMaid('old');
    const pOld = delayedStore.flushSave();
    delayedStore.setCallerMaid('new');
    const pNew = delayedStore.flushSave();
    await Promise.all([pOld, pNew]);

    assert.equal(peakConcurrency, 1, 'B04: preferences-store must serialize concurrent saves (peakConcurrency === 1)');
    assert.equal(delayedStore.getSnapshot().callerMaid, 'new');
    assert.equal(simulatedDisk?.callerMaid, 'new', 'B04: latest state must win on storage even when older write is slower');

    await Promise.all([1, 2, 3, 4, 5].map(idx =>
        handlersMap.get('ht:save-prefs')({}, { pinnedTools: [`tool_${idx}`], callerMaid: `v_${idx}`, drafts: {} })
    ));
    const loadedPrefs = await handlersMap.get('ht:load-prefs')();
    assert.equal(loadedPrefs.callerMaid, 'v_5');
    const leftoverTmp = (await fsp.readdir(tmpAppData)).filter(f => f.endsWith('.tmp'));
    assert.equal(leftoverTmp.length, 0, 'B04: zero temporary .tmp files left behind after concurrent ht:save-prefs');

    // 4. A05 UI getValidPinnableTcrId + C12 coerceRawFieldValue optional boolean & strict enum checks
    const { getValidPinnableTcrId } = await import('../VCPHumanToolBox/renderer_modules/workflow-panel.js');
    assert.equal(getValidPinnableTcrId({ status: 'failed', tcrId: 'tcr-fail-1' }), null);
    assert.equal(getValidPinnableTcrId({ status: 'rescued', tcrId: 'tcr-primary-fail', effectiveTcrId: null }), null);
    assert.equal(getValidPinnableTcrId({ status: 'rescued', tcrId: 'tcr-primary-fail', effectiveTcrId: 'tcr-backup-ok' }), 'tcr-backup-ok');
    assert.equal(getValidPinnableTcrId({ status: 'succeeded', tcrId: 'tcr-ok-1' }), 'tcr-ok-1');

    const { coerceRawFieldValue, resolveAndCollectArgs } = await import('../VCPHumanToolBox/renderer_modules/schema-form-builder.js');
    assert.equal(coerceRawFieldValue(false, { type: 'boolean' }, 'optBool', false), false);
    assert.throws(
        () => coerceRawFieldValue('not_a_boolean', { type: 'boolean' }, 'optBool', false),
        /必须是布尔值/
    );
    assert.throws(
        () => coerceRawFieldValue('invalid_choice', { type: 'string', enum: ['alpha', 'beta'] }, 'mode', true),
        /不在允许的选项列表/
    );
    const omittedOptBoolArgs = await resolveAndCollectArgs({
        rawValues: { query: 'test' },
        commandSpec: {
            hasExplicitMaid: false,
            invocation: { injectCommand: false },
            parametersSchema: {
                type: 'object',
                required: ['query'],
                properties: {
                    query: { type: 'string' },
                    include_cold: { type: 'boolean' }
                }
            }
        },
        callerMaid: 'Tester'
    });
    assert.equal(Object.hasOwn(omittedOptBoolArgs, 'include_cold'), false, 'C12: unset optional boolean without default must be omitted');
});

test('Phase 5.1 Modular Invariants & jsdom Real-DOM Subtests (D02, D03, D05, D06, D07)', async (t) => {
    const { JSDOM } = require('jsdom');

    await t.test('D03: mid-stream reader.read() network error probes snapshot by runId and recovers full step states; contradictory & duplicate terminal frames are guarded', async (tSub) => {
        const tmpAppData = await fsp.mkdtemp(path.join(os.tmpdir(), 'ht-p51-d03-'));
        tSub.after(async () => {
            await fsp.rm(tmpAppData, { recursive: true, force: true });
        });

        let snapshotRequests = 0;
        const srv = http.createServer((req, res) => {
            if (req.url === '/v1/human/workflows/mid_stream_reset/run') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.write('event: run.started\n');
                res.write('data: {"runId":"wfr-mid-drop-01","layers":[["stepA","stepB"]]}\n\n');
                // Abruptly destroy TCP socket mid-stream so reader.read() throws network error!
                setTimeout(() => req.socket.destroy(), 15);
                return;
            }
            if (req.url === '/v1/human/workflows/runs/wfr-mid-drop-01') {
                snapshotRequests += 1;
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({
                    runId: 'wfr-mid-drop-01',
                    workflowId: 'mid_stream_reset',
                    status: 'succeeded',
                    durationMs: 42,
                    layers: [['stepA', 'stepB']],
                    steps: {
                        stepA: { stepId: 'stepA', status: 'succeeded', durationMs: 20, tcrId: 'tcr-rec-a', preview: 'A_OK', error: null },
                        stepB: { stepId: 'stepB', status: 'succeeded', durationMs: 22, tcrId: 'tcr-rec-b', preview: 'B_OK', error: null }
                    },
                    outputs: { final: 'RECOVERED_FULL_SNAPSHOT' }
                }));
                return;
            }
            if (req.url === '/v1/human/workflows/contradictory_frame/run') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.end('event: run.finished\ndata: {"runId":"wfr-contra","ok":true,"status":"failed","error":"Contradiction"}\n\n');
                return;
            }
            if (req.url === '/v1/human/workflows/duplicate_terminal/run') {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                res.end([
                    'event: run.finished',
                    'data: {"runId":"wfr-dup","ok":false,"status":"failed","error":"First failure wins"}',
                    '',
                    'event: run.finished',
                    'data: {"runId":"wfr-dup","ok":true,"status":"succeeded"}',
                    '',
                    ''
                ].join('\n'));
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
        tSub.after(() => new Promise(resolve => srv.close(resolve)));
        const port = srv.address().port;

        const { mod, ipcMain, handlersMap } = loadHumanToolboxHandlersWithMockElectron();
        mod.initialize({
            app: {},
            ipcMain,
            projectRoot: path.join(__dirname, '..'),
            appDataRoot: tmpAppData,
            getSettings: () => ({
                vcpServerUrl: `http://127.0.0.1:${port}`,
                vcpToolUrl: `http://127.0.0.1:${port}`,
                vcpToolKey: 'd03-key',
                userName: 'Tester'
            }),
            getToolboxWindow: () => null
        });

        const makeSender = () => {
            const s = new EventEmitter();
            s.isDestroyed = () => false;
            s.send = () => {};
            return s;
        };

        const midRes = await handlersMap.get('ht:start-workflow-run')({ sender: makeSender() }, { workflowId: 'mid_stream_reset' });
        assert.equal(snapshotRequests, 1, 'D03: reader.read() error after run.started must probe snapshot endpoint');
        assert.equal(midRes.success, true);
        assert.equal(midRes.runId, 'wfr-mid-drop-01');
        assert.equal(midRes.recoveredSnapshot?.steps?.stepA?.tcrId, 'tcr-rec-a');
        assert.equal(midRes.recoveredSnapshot?.steps?.stepB?.tcrId, 'tcr-rec-b');

        const { restoreRunViewFromSnapshot } = await import('../VCPHumanToolBox/renderer_modules/workflow-panel.js');
        const restoredView = restoreRunViewFromSnapshot(
            { id: 'mid_stream_reset', steps: { stepA: { op: 'tool' }, stepB: { op: 'tool' } } },
            midRes.recoveredSnapshot
        );
        assert.equal(restoredView.steps.stepA.status, 'succeeded');
        assert.equal(restoredView.steps.stepB.status, 'succeeded');
        assert.equal(restoredView.outputs.final, 'RECOVERED_FULL_SNAPSHOT');

        const contraRes = await handlersMap.get('ht:start-workflow-run')({ sender: makeSender() }, { workflowId: 'contradictory_frame' });
        assert.equal(contraRes.success, false, 'D03: ok:true + status:failed contradictory frame must NOT return success:true');
        assert.equal(contraRes.status, 'failed');

        const dupRes = await handlersMap.get('ht:start-workflow-run')({ sender: makeSender() }, { workflowId: 'duplicate_terminal' });
        assert.equal(dupRes.success, false, 'D03: first terminal frame must lock outcome against trailing duplicate frames');
        assert.equal(dupRes.error, 'First failure wins');
    });

    await t.test('D07 Invariant 3: Fold(SSE Events) === Restore(Disk Snapshot) across retry error-clear, continue-fail, mapStats, rescueChain, and cancelled siblings', async () => {
        const {
            createEmptyRunViewState,
            applyWorkflowSsePacket,
            restoreRunViewFromSnapshot
        } = await import('../VCPHumanToolBox/renderer_modules/workflow-panel.js');

        const def = {
            id: 'd07_fold_eq_restore',
            steps: {
                retryStep: { op: 'tool' },
                mapStep: { op: 'map' },
                rescuedStep: { op: 'tool', fallbackStepId: 'fbStep' },
                fbStep: { op: 'transform' },
                cancelledStep: { op: 'tool' }
            }
        };

        const mapStatsSample = { totalInput: 5, processed: 2, maxItems: 2, truncated: true, truncatedCount: 3, succeededCount: 1, failedCount: 1, items: [] };
        const events = [
            { event: 'run.started', runId: 'wfr-fold-1', workflowId: 'd07_fold_eq_restore', layers: [['retryStep', 'mapStep', 'rescuedStep', 'cancelledStep']], fallbackOnlySteps: ['fbStep'] },
            { event: 'step.state', stepId: 'retryStep', status: 'retrying', error: 'First attempt timeout' },
            { event: 'step.state', stepId: 'retryStep', status: 'succeeded', durationMs: 25, tcrId: 'tcr-retry-ok', preview: 'OK', error: null },
            { event: 'step.state', stepId: 'mapStep', status: 'succeeded', durationMs: 12, mapStats: mapStatsSample, preview: 'MAP', error: null },
            { event: 'step.state', stepId: 'rescuedStep', status: 'rescued', durationMs: 18, tcrId: 'tcr-p-fail', rescuedBy: 'fbStep', effectiveTcrId: null, rescueChain: ['fbStep'], originalError: 'Primary failed', preview: 'RESCUED', error: null },
            { event: 'step.state', stepId: 'fbStep', status: 'succeeded', durationMs: 1, fallbackFor: 'rescuedStep', preview: 'RESCUED', error: null },
            { event: 'step.state', stepId: 'cancelledStep', status: 'running', error: null },
            { event: 'step.state', stepId: 'cancelledStep', status: 'cancelled', error: 'Cancelled by user' },
            { event: 'run.finished', ok: false, status: 'cancelled', durationMs: 55, persisted: true, error: 'Cancelled by user' }
        ];

        let folded = createEmptyRunViewState(def);
        for (const pkt of events) {
            folded = applyWorkflowSsePacket(folded, pkt);
        }

        const diskSnapshot = {
            runId: 'wfr-fold-1',
            workflowId: 'd07_fold_eq_restore',
            status: 'cancelled',
            durationMs: 55,
            persisted: true,
            layers: [['retryStep', 'mapStep', 'rescuedStep', 'cancelledStep']],
            error: 'Cancelled by user',
            outputs: null,
            steps: {
                retryStep: { stepId: 'retryStep', status: 'succeeded', durationMs: 25, tcrId: 'tcr-retry-ok', preview: 'OK', error: null },
                mapStep: { stepId: 'mapStep', status: 'succeeded', durationMs: 12, mapStats: mapStatsSample, preview: 'MAP', error: null },
                rescuedStep: { stepId: 'rescuedStep', status: 'rescued', durationMs: 18, tcrId: 'tcr-p-fail', rescuedBy: 'fbStep', effectiveTcrId: null, rescueChain: ['fbStep'], originalError: 'Primary failed', preview: 'RESCUED', error: null },
                fbStep: { stepId: 'fbStep', status: 'succeeded', durationMs: 1, fallbackFor: 'rescuedStep', preview: 'RESCUED', error: null },
                cancelledStep: { stepId: 'cancelledStep', status: 'cancelled', durationMs: null, preview: '', error: 'Cancelled by user' }
            }
        };

        const restored = restoreRunViewFromSnapshot(def, diskSnapshot);
        assert.equal(folded.steps.retryStep.error, null, 'D07: retry error must be cleared by explicit error: null');
        assert.deepEqual(folded.steps.mapStep.mapStats, mapStatsSample, 'D07: mapStats must survive SSE projection');
        assert.deepEqual(folded.steps.rescuedStep.rescueChain, ['fbStep'], 'D07: rescueChain must survive SSE projection');
        assert.deepEqual(folded, restored, 'D07 Invariant 3: Fold(SSE Events) must equal Restore(Disk Snapshot)');
    });

    await t.test('D06 Invariant 4 (jsdom real DOM): buildSchemaForm tri-state optional boolean omits untouched, preserves false on "false"/"0" refill, round-trips check/uncheck, and resets cleanly', async () => {
        const dom = new JSDOM('<!doctype html><html><body><div id="mount"></div></body></html>');
        const mount = dom.window.document.getElementById('mount');
        const { buildSchemaForm } = await import('../VCPHumanToolBox/renderer_modules/schema-form-builder.js');

        const spec = {
            hasExplicitMaid: true,
            invocation: { injectCommand: false },
            parametersSchema: {
                type: 'object',
                required: ['query'],
                properties: {
                    query: { type: 'string', default: 'hello' },
                    optNoDefault: { type: 'boolean', description: '可选三态布尔' },
                    withFalseDefault: { type: 'boolean', default: false }
                }
            }
        };

        const formCtrl = buildSchemaForm(mount, spec, {
            toolName: 'TriBoolTool',
            callerMaid: 'Tester',
            injectImplicitMaid: false
        });

        // 1. Untouched optional no-default boolean MUST be omitted, while withFalseDefault is false
        const argsUntouched = await formCtrl.collectArgs();
        assert.equal(Object.hasOwn(argsUntouched, 'optNoDefault'), false, 'D06: untouched optional boolean without default must be omitted in real DOM');
        assert.equal(argsUntouched.withFalseDefault, false);

        const optCheckbox = mount.querySelector('input[type="checkbox"][name="optNoDefault"]');
        assert.ok(optCheckbox, 'Checkbox element exists in real DOM');
        assert.equal(optCheckbox.indeterminate, true);

        // 2. Refilling string "false" and "0" via applyValues must yield false, NOT true!
        formCtrl.applyValues({ optNoDefault: 'false', withFalseDefault: '0' });
        assert.equal(optCheckbox.checked, false);
        assert.equal(optCheckbox.indeterminate, false);
        const argsRefilledFalse = await formCtrl.collectArgs();
        assert.equal(argsRefilledFalse.optNoDefault, false, 'D06: applyValues("false") must submit false');
        assert.equal(argsRefilledFalse.withFalseDefault, false, 'D06: applyValues("0") must submit false');

        // 3. Explicit check -> true; explicit uncheck -> false
        optCheckbox.checked = true;
        optCheckbox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
        assert.equal((await formCtrl.collectArgs()).optNoDefault, true);

        optCheckbox.checked = false;
        optCheckbox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
        assert.equal((await formCtrl.collectArgs()).optNoDefault, false);

        // 4. Form reset button restores optional no-default boolean back to unset (omitted)
        const resetBtn = [...mount.querySelectorAll('button')].find(b => b.textContent.includes('重置表单'));
        resetBtn.click();
        assert.equal(optCheckbox.indeterminate, true);
        assert.equal(Object.hasOwn(await formCtrl.collectArgs(), 'optNoDefault'), false, 'D06: resetting form must restore optional no-default boolean to omitted state');
    });

    await t.test('D05 Invariant 5 (jsdom real DOM): mountWorkflowWorkspace Lens View preserves unsaved step JSON textarea element, draft text, and cursor selection across SSE updates', async () => {
        const dom = new JSDOM('<!doctype html><html><body><div id="wf-root"></div></body></html>');
        const prevRaf = globalThis.requestAnimationFrame;
        const prevDoc = globalThis.document;
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        globalThis.document = dom.window.document;

        try {
            const { mountWorkflowWorkspace } = await import('../VCPHumanToolBox/renderer_modules/workflow-panel.js');
            let sseListener = null;
            const betaDef = {
                id: 'Beta',
                name: 'Beta Flow',
                steps: {
                    A: { op: 'transform', input: 'A' },
                    B: { op: 'transform', input: '$steps.A.text' }
                }
            };
            const compiled = {
                valid: true,
                id: 'Beta',
                name: 'Beta Flow',
                layers: [['A'], ['B']],
                dependencies: { A: [], B: ['A'] },
                fallbackOnlySteps: []
            };

            const root = dom.window.document.getElementById('wf-root');
            const workspace = mountWorkflowWorkspace(root, {
                api: {
                    onHtWorkflowEvent: (fn) => {
                        sseListener = fn;
                        return () => { sseListener = null; };
                    },
                    htListWorkflows: async () => ({
                        success: true,
                        data: {
                            workflows: [{ id: 'Beta', name: 'Beta Flow', stepCount: 2, valid: true }],
                            recentRuns: []
                        }
                    }),
                    htGetWorkflow: async () => ({
                        success: true,
                        data: { definition: betaDef, compiled, recentRuns: [] }
                    }),
                    htSaveWorkflow: async () => ({ success: true })
                },
                prefs: { isPinned: () => false, getDraft: () => ({}), setDraft: () => {} },
                getCallerMaid: () => 'Tester'
            });

            // Wait for initial async refresh() -> selectWorkflow('Beta')
            await new Promise(r => setTimeout(r, 30));

            // Switch to Lens View
            const openLensBtn = [...root.querySelectorAll('button')].find(b => b.textContent.includes('拓扑镜'));
            assert.ok(openLensBtn, 'Open Lens View button must exist');
            openLensBtn.click();

            const textareaBefore = root.querySelector('.ht-inspector-editor-slot textarea');
            assert.ok(textareaBefore, 'Inspector JSON textarea must be mounted in Lens View');

            // User types unsaved draft into Step A's editor and sets cursor selection
            const unsavedText = '{"op":"transform",\n "input":"UNSAVED_DRAFT"}';
            textareaBefore.value = unsavedText;
            textareaBefore.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
            textareaBefore.setSelectionRange(5, 14);

            // Inject SSE step.state frames for Step B (and Step A!) and wait for requestAnimationFrame flush
            sseListener({ event: 'run.started', runId: 'wfr-live-99', workflowId: 'Beta', layers: [['A'], ['B']], fallbackOnlySteps: [] });
            sseListener({ event: 'step.state', runId: 'wfr-live-99', workflowId: 'Beta', stepId: 'B', status: 'running' });
            sseListener({ event: 'step.state', runId: 'wfr-live-99', workflowId: 'Beta', stepId: 'A', status: 'succeeded', durationMs: 4, preview: 'A_DONE', error: null });
            await new Promise(r => setTimeout(r, 25));

            const textareaAfter = root.querySelector('.ht-inspector-editor-slot textarea');
            assert.equal(textareaAfter, textareaBefore, 'D05: SSE updates must NOT replace the active textarea DOM element (sameElement === true)');
            assert.equal(textareaAfter.value, unsavedText, 'D05: unsaved step JSON draft must remain intact across SSE updates');
            assert.equal(textareaAfter.selectionStart, 5, 'D05: cursor selectionStart must remain intact');
            assert.equal(textareaAfter.selectionEnd, 14, 'D05: cursor selectionEnd must remain intact');

            // Runtime status slot above the editor DID update to succeeded!
            const statusText = root.querySelector('.ht-inspector-runtime-slot')?.textContent || '';
            assert.match(statusText, /已完成/);

            workspace.dispose();
        } finally {
            globalThis.requestAnimationFrame = prevRaf;
            globalThis.document = prevDoc;
        }
    });
});

test('Phase 5.2 Final Closure: E02 concurrent step save draft/epoch preservation, E04 pre-dispatch terminal adjudication, and Cross-Repo Projection Identity', async (t) => {
    const { JSDOM } = require('jsdom');

    await t.test('E02 (jsdom real DOM): saving step V1 while user continues typing V2 preserves V2 draft, DOM element, cursor selection, and respects cross-workflow navigation epoch', async () => {
        const dom = new JSDOM('<!doctype html><html><body><div id="wf-e02-root"></div></body></html>');
        const prevRaf = globalThis.requestAnimationFrame;
        const prevDoc = globalThis.document;
        globalThis.requestAnimationFrame = (cb) => setTimeout(cb, 0);
        globalThis.document = dom.window.document;

        try {
            const { mountWorkflowWorkspace } = await import('../VCPHumanToolBox/renderer_modules/workflow-panel.js');
            const storedDefs = {
                Beta: {
                    id: 'Beta',
                    name: 'Beta Flow',
                    steps: {
                        A: { op: 'transform', input: 'INITIAL_V0' },
                        B: { op: 'transform', input: '$steps.A.text' }
                    }
                },
                Gamma: {
                    id: 'Gamma',
                    name: 'Gamma Flow',
                    steps: {
                        G1: { op: 'transform', input: 'GAMMA_STEP' }
                    }
                }
            };
            const compiledMap = {
                Beta: { valid: true, id: 'Beta', name: 'Beta Flow', layers: [['A'], ['B']], dependencies: { A: [], B: ['A'] }, fallbackOnlySteps: [] },
                Gamma: { valid: true, id: 'Gamma', name: 'Gamma Flow', layers: [['G1']], dependencies: { G1: [] }, fallbackOnlySteps: [] }
            };

            let pendingSaveResolve = null;
            const root = dom.window.document.getElementById('wf-e02-root');
            const workspace = mountWorkflowWorkspace(root, {
                api: {
                    onHtWorkflowEvent: () => () => {},
                    htListWorkflows: async () => ({
                        success: true,
                        data: {
                            workflows: [
                                { id: 'Beta', name: 'Beta Flow', stepCount: 2, valid: true },
                                { id: 'Gamma', name: 'Gamma Flow', stepCount: 1, valid: true }
                            ],
                            recentRuns: []
                        }
                    }),
                    htGetWorkflow: async (wfId) => ({
                        success: true,
                        data: {
                            definition: JSON.parse(JSON.stringify(storedDefs[wfId])),
                            compiled: compiledMap[wfId],
                            recentRuns: []
                        }
                    }),
                    htSaveWorkflow: async (nextDef) => {
                        await new Promise(resolve => { pendingSaveResolve = resolve; });
                        storedDefs[nextDef.id] = JSON.parse(JSON.stringify(nextDef));
                        return { success: true };
                    }
                },
                prefs: { isPinned: () => false, getDraft: () => ({}), setDraft: () => {} },
                getCallerMaid: () => 'Tester'
            });

            await new Promise(r => setTimeout(r, 35));
            const openLensBtn = [...root.querySelectorAll('button')].find(b => b.textContent.includes('拓扑镜'));
            openLensBtn.click();

            const textarea = root.querySelector('.ht-inspector-editor-slot textarea');
            const saveBtn = [...root.querySelectorAll('.ht-inspector-editor-slot button')].find(b => b.textContent.includes('保存节点微调'));
            const revertBtn = [...root.querySelectorAll('.ht-inspector-editor-slot button')].find(b => b.textContent.includes('还原草稿'));
            assert.ok(textarea && saveBtn && revertBtn);

            // 1. User types V1 and clicks Save (network request stays in flight)
            const v1Text = '{"op":"transform","input":"SAVE_VERSION_1"}';
            textarea.value = v1Text;
            textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
            saveBtn.click();
            while (!pendingSaveResolve) await new Promise(r => setTimeout(r, 5));

            // 2. While V1 save is still pending, user continues typing V2 and sets cursor selection
            const v2Text = '{"op":"transform","input":"NEW_DRAFT_VERSION_2"}';
            textarea.focus();
            textarea.value = v2Text;
            textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
            textarea.setSelectionRange(6, 15);

            // 3. V1 save resolves: stored backend has V1, but active editor MUST keep V2, DOM node, and selection!
            const finishFirstSave = pendingSaveResolve;
            pendingSaveResolve = null;
            finishFirstSave();
            await new Promise(r => setTimeout(r, 35));

            const textareaAfterSave = root.querySelector('.ht-inspector-editor-slot textarea');
            assert.equal(storedDefs.Beta.steps.A.input, 'SAVE_VERSION_1');
            assert.equal(textareaAfterSave, textarea, 'E02: in-place save ACK must not destroy active textarea DOM node');
            assert.equal(textareaAfterSave.value, v2Text, 'E02: V1 save ACK must NOT overwrite newer unsaved draft V2');
            assert.equal(textareaAfterSave.selectionStart, 6);
            assert.equal(textareaAfterSave.selectionEnd, 15);

            // Clicking Revert now reverts to newly persisted V1 (not stale INITIAL_V0!)
            revertBtn.click();
            assert.equal(JSON.parse(textareaAfterSave.value).input, 'SAVE_VERSION_1', 'E02: baseline canonicalJson must advance to newly saved V1');

            // 4. Cross-workflow navigation guard: start another save on Beta, switch to Gamma mid-flight
            textareaAfterSave.value = '{"op":"transform","input":"BETA_V3"}';
            textareaAfterSave.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
            saveBtn.click();
            while (!pendingSaveResolve) await new Promise(r => setTimeout(r, 5));

            const gammaNavItem = [...root.querySelectorAll('.ht-wf-nav-item')].find(el => el.textContent.includes('Gamma'));
            assert.ok(gammaNavItem);
            gammaNavItem.click();
            await new Promise(r => setTimeout(r, 25));
            assert.equal(root.querySelector('.ht-code-chip')?.textContent, 'Gamma');

            const finishSecondSave = pendingSaveResolve;
            pendingSaveResolve = null;
            finishSecondSave();
            await new Promise(r => setTimeout(r, 35));

            assert.equal(storedDefs.Beta.steps.A.input, 'BETA_V3');
            assert.equal(root.querySelector('.ht-code-chip')?.textContent, 'Gamma', 'E02: completing Beta save after switching to Gamma must NOT yank user back to Beta');

            workspace.dispose();
        } finally {
            globalThis.requestAnimationFrame = prevRaf;
            globalThis.document = prevDoc;
        }
    });

    await t.test('E04: contradictory terminal SSE frames are adjudicated once before forwarding so IPC return and renderer projection never diverge', async (tSub) => {
        const { applyWorkflowSsePacket, createEmptyRunViewState } = await import('../VCPHumanToolBox/renderer_modules/workflow-panel.js');
        const { mod, ipcMain, handlersMap } = loadHumanToolboxHandlersWithMockElectron();
        const tmpE04AppData = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-e04-appdata-'));
        tSub.after(() => fs.rmSync(tmpE04AppData, { recursive: true, force: true }));

        let nextFrames = [];
        const sseServer = http.createServer((req, res) => {
            if (req.url.endsWith('/run')) {
                res.writeHead(200, { 'Content-Type': 'text/event-stream' });
                for (const frame of nextFrames) {
                    res.write(`data: ${JSON.stringify(frame)}\n\n`);
                }
                res.end();
                return;
            }
            res.writeHead(404).end();
        });
        await new Promise(resolve => sseServer.listen(0, '127.0.0.1', resolve));
        tSub.after(() => new Promise(resolve => sseServer.close(resolve)));
        const ssePort = sseServer.address().port;

        mod.initialize({
            app: {},
            ipcMain,
            projectRoot: path.join(__dirname, '..'),
            appDataRoot: tmpE04AppData,
            getSettings: () => ({
                vcpServerUrl: `http://127.0.0.1:${ssePort}`,
                vcpToolUrl: `http://127.0.0.1:${ssePort}`,
                vcpToolKey: 'e04-key',
                userName: 'Tester'
            }),
            getToolboxWindow: () => null
        });

        const startRunHandler = handlersMap.get('ht:start-workflow-run');
        for (const contradictoryTerminal of [
            { event: 'run.finished', runId: 'wfr-contra-1', ok: false, status: 'succeeded' },
            { event: 'run.finished', runId: 'wfr-contra-2', ok: true, status: 'failed' }
        ]) {
            nextFrames = [
                { event: 'run.started', runId: contradictoryTerminal.runId, workflowId: 'contra_wf', layers: [['s1']], fallbackOnlySteps: [] },
                { event: 'step.state', runId: contradictoryTerminal.runId, workflowId: 'contra_wf', stepId: 's1', status: 'running' },
                contradictoryTerminal
            ];

            const pushedPackets = [];
            const sender = Object.assign(new EventEmitter(), {
                isDestroyed: () => false,
                send: (_ch, pkt) => pushedPackets.push(pkt)
            });

            const ipcRes = await startRunHandler({ sender }, { workflowId: 'contra_wf', inputs: {} });
            let view = createEmptyRunViewState({ id: 'contra_wf', steps: { s1: { op: 'transform', input: 1 } } });
            for (const pkt of pushedPackets) {
                view = applyWorkflowSsePacket(view, pkt);
            }

            assert.equal(ipcRes.success, false);
            assert.equal(ipcRes.status, 'failed');
            assert.equal(view.status, 'failed', 'E04: renderer view status folded from pushed SSE events must match IPC failed adjudication');
            assert.equal(view.steps.s1.status, 'failed', 'E04: running step converges to failed on adjudicated failure');

            // Direct pure-function check on raw un-normalized packet as defense-in-depth
            const directRawView = applyWorkflowSsePacket(
                createEmptyRunViewState({ id: 'contra_wf', steps: { s1: { op: 'transform', input: 1 } } }),
                contradictoryTerminal
            );
            assert.equal(directRawView.status, 'failed');
        }
    });

    await t.test('Cross-Repo Projection Identity: real WorkflowEngine SSE stream fold equals disk snapshot restore across multi-spectrum DAG paths', async (tSub) => {
        const siblingEnginePath = path.resolve(__dirname, '../../VCPToolBox/modules/workflowEngine.js');
        if (!fs.existsSync(siblingEnginePath)) {
            tSub.skip('Sibling VCPToolBox repository not found for cross-repo projection identity check');
            return;
        }

        const { WorkflowEngine } = require(siblingEnginePath);
        const {
            createEmptyRunViewState,
            applyWorkflowSsePacket,
            restoreRunViewFromSnapshot
        } = await import('../VCPHumanToolBox/renderer_modules/workflow-panel.js');

        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ht-xrepo-proj-'));
        const workflowsDir = path.join(tmpRoot, 'Workflows');
        const runsDir = path.join(tmpRoot, 'Runs');
        fs.mkdirSync(workflowsDir, { recursive: true });
        fs.mkdirSync(runsDir, { recursive: true });
        tSub.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

        let retryCounter = 0;
        const mockRecords = new Map([
            ['tcr-pin-ok-1', { id: 'tcr-pin-ok-1', toolName: 'MockTool', status: 'success', success: true, returnContent: { pinnedVal: 42 } }]
        ]);

        const engine = new WorkflowEngine({
            workflowsDir,
            runsDir,
            recordStore: {
                getRecordById: (id) => mockRecords.get(id) || null
            },
            llmClient: async ({ prompt }) => `SIM_LLM:${prompt}`,
            toolDispatcher: async (toolName, args) => {
                if (toolName === 'FlakyOnce') {
                    retryCounter += 1;
                    if (retryCounter === 1) {
                        const e = new Error(JSON.stringify({ plugin_execution_error: 'transient', tool_call_record_id: 'tcr-flaky-fail-1' }));
                        throw e;
                    }
                    return { recovered: true, tool_call_record_id: 'tcr-flaky-ok-2' };
                }
                if (toolName === 'AlwaysFailA') {
                    throw new Error(JSON.stringify({ plugin_execution_error: 'fail-A', tool_call_record_id: 'tcr-fail-a' }));
                }
                if (toolName === 'AlwaysFailB') {
                    throw new Error(JSON.stringify({ plugin_execution_error: 'fail-B', tool_call_record_id: 'tcr-fail-b' }));
                }
                if (toolName === 'SlowCancelTarget') {
                    await new Promise(r => setTimeout(r, 80));
                    return { late: true, tool_call_record_id: 'tcr-late' };
                }
                if (toolName === 'MapItemTool') {
                    if (args.v === 2) {
                        throw new Error(JSON.stringify({ plugin_execution_error: 'bad-item-2', tool_call_record_id: 'tcr-map-fail-2' }));
                    }
                    return { v: args.v * 10, tool_call_record_id: `tcr-map-ok-${args.v}` };
                }
                return { echo: args, tool_call_record_id: `tcr-ok-${toolName}` };
            }
        });

        const scenarios = [
            {
                name: 'normal-and-when-pruned',
                def: {
                    id: 'xr_normal_prune',
                    steps: {
                        a: { op: 'tool', tool: 'MockTool', args: { x: 1 } },
                        skipped: { op: 'transform', when: { left: 1, op: '==', right: 2 }, input: 'NO' },
                        b: { op: 'transform', input: '$steps.a.data' }
                    }
                }
            },
            {
                name: 'retry-then-succeed-and-continue-on-error',
                def: {
                    id: 'xr_retry_continue',
                    steps: {
                        flaky: { op: 'tool', tool: 'FlakyOnce', retry: { maxRetries: 1, initialDelayMs: 5 }, args: {} },
                        softFail: { op: 'tool', tool: 'AlwaysFailA', onError: 'continue', args: {} }
                    }
                }
            },
            {
                name: 'two-level-transform-rescue',
                def: {
                    id: 'xr_two_level_tf_rescue',
                    steps: {
                        p: { op: 'tool', tool: 'AlwaysFailA', fallbackStepId: 'fb1', args: {} },
                        fb1: { op: 'tool', tool: 'AlwaysFailB', fallbackStepId: 'fb2', args: {} },
                        fb2: { op: 'transform', input: 'PURE_RESCUE_OK' }
                    }
                }
            },
            {
                name: 'dual-primary-fallback-failure',
                def: {
                    id: 'xr_dual_fail',
                    steps: {
                        p: { op: 'tool', tool: 'AlwaysFailA', fallbackStepId: 'fb1', args: {} },
                        fb1: { op: 'tool', tool: 'AlwaysFailB', args: {} }
                    }
                }
            },
            {
                name: 'map-partial-failure-and-pinned-replay',
                def: {
                    id: 'xr_map_and_pin',
                    steps: {
                        pinned: { op: 'tool', tool: 'MockTool', args: {} },
                        batch: {
                            op: 'map',
                            items: [1, 2, 3],
                            itemErrorPolicy: 'continue',
                            iterator: { op: 'tool', tool: 'MapItemTool', args: { v: '$item' } }
                        }
                    }
                },
                options: { pinnedSteps: { pinned: 'tcr-pin-ok-1' } }
            },
            {
                name: 'active-cancellation',
                def: {
                    id: 'xr_cancelled',
                    steps: {
                        slow: { op: 'tool', tool: 'SlowCancelTarget', args: {} }
                    }
                },
                cancelAfterStartMs: 15
            }
        ];

        const projectComparable = (view) => ({
            runId: view.runId,
            workflowId: view.workflowId,
            status: view.status,
            persisted: view.persisted,
            outputs: view.outputs,
            error: view.error,
            steps: Object.fromEntries(
                Object.entries(view.steps).sort(([a], [b]) => a.localeCompare(b)).map(([sId, st]) => [
                    sId,
                    {
                        status: st.status,
                        tcrId: st.tcrId,
                        effectiveTcrId: st.effectiveTcrId,
                        rescuedBy: st.rescuedBy,
                        rescueChain: st.rescueChain,
                        fallbackFor: st.fallbackFor,
                        originalError: st.originalError,
                        mapStats: st.mapStats,
                        error: st.error
                    }
                ])
            )
        });

        for (const sc of scenarios) {
            const compiled = engine.compileTopology(sc.def, { verifyPlugins: false });
            assert.equal(compiled.valid, true, `Scenario ${sc.name} must compile`);
            const serializedEvents = [];
            const abortCtrl = sc.cancelAfterStartMs ? new AbortController() : null;
            if (abortCtrl) {
                const timer = setTimeout(() => abortCtrl.abort(new Error('User cancelled run')), sc.cancelAfterStartMs);
                timer.unref?.();
            }

            let memSnap = null;
            try {
                memSnap = await engine.runWorkflow(sc.def, {}, {
                    ...(sc.options || {}),
                    ...(abortCtrl ? { signal: abortCtrl.signal } : {}),
                    onEvent: (pkt) => {
                        serializedEvents.push(JSON.parse(JSON.stringify(pkt)));
                    }
                });
            } catch {
                // Hard-failure and cancellation scenarios reject after persisting snapshot & emitting run.finished(ok:false)
            }

            const terminalEvents = serializedEvents.filter(e => e.event === 'run.finished' || e.event === 'run.error');
            assert.equal(terminalEvents.length, 1, `Scenario ${sc.name} must emit exactly 1 terminal frame`);

            let foldedView = createEmptyRunViewState(sc.def, compiled);
            for (const pkt of serializedEvents) {
                foldedView = applyWorkflowSsePacket(foldedView, pkt);
            }

            const targetRunId = memSnap?.runId || serializedEvents.find(e => e.runId)?.runId;
            assert.ok(targetRunId, `Scenario ${sc.name} must produce runId`);
            const diskSnap = engine._readRunFromDisk(targetRunId);
            assert.ok(diskSnap, `Scenario ${sc.name} must persist disk snapshot`);
            const restoredView = restoreRunViewFromSnapshot(sc.def, diskSnap);

            assert.deepEqual(
                projectComparable(foldedView),
                projectComparable(restoredView),
                `Cross-Repo Projection Identity violated on scenario "${sc.name}"`
            );
        }
    });
});
