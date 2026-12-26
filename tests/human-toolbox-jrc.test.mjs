import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import Module from 'node:module';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

function createExecuteHandler(settings) {
    const handlers = new Map();
    const mockElectron = {
        BrowserWindow: { fromWebContents: () => null },
        clipboard: { writeImage: () => {} },
        dialog: { showSaveDialog: async () => ({ canceled: true }) },
        nativeImage: {
            createFromDataURL: () => ({}),
            createFromPath: () => ({}),
            createFromBuffer: () => ({})
        }
    };
    const originalLoad = Module._load;
    let mod;
    try {
        Module._load = function (request, parent, isMain) {
            if (request === 'electron') return mockElectron;
            return originalLoad.call(this, request, parent, isMain);
        };
        delete require.cache[require.resolve('../modules/ipc/humanToolboxHandlers')];
        mod = require('../modules/ipc/humanToolboxHandlers');
    } finally {
        Module._load = originalLoad;
    }

    mod.initialize({
        app: { getPath: () => '.' },
        ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
        projectRoot: '.',
        appDataRoot: '.',
        getSettings: () => settings,
        getToolboxWindow: () => null
    });

    return payload => handlers.get('ht:execute-tool')(null, payload);
}

async function withMockHumanServer(t, { status = 200, responseBody = {} } = {}) {
    const requests = [];
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', () => {
            requests.push({
                url: req.url,
                method: req.method,
                headers: req.headers,
                body: raw ? JSON.parse(raw) : null
            });
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(responseBody));
        });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections?.();
        server.close();
    });
    const port = server.address().port;
    const settings = {
        vcpServerUrl: `http://127.0.0.1:${port - 2}`,
        vcpToolUrl: `http://127.0.0.1:${port}`,
        vcpToolKey: 'tool-test-key',
        userName: 'Human'
    };
    return { requests, settings };
}

test('tool card IPC sends native JSON arguments without coercing booleans/arrays or inventing a maid scope', async (t) => {
    const responseBody = {
        raw: { content: [{ type: 'text', text: 'ok' }] },
        normalized: {
            ok: true,
            status: 'succeeded',
            text: 'ok',
            data: null,
            media: [],
            meta: { tcrId: 'tcr-jrc-1', maid: null }
        }
    };
    const { requests, settings } = await withMockHumanServer(t, { status: 200, responseBody });
    const executeTool = createExecuteHandler(settings);
    const args = {
        command: 'memory_ab',
        folder: '公共的知识',
        compare_jev: false,
        choices: ['a,b', 'c'],
        query: '首行\n  「末」'
    };
    const result = await executeTool({ toolName: 'LightMemo', args });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/v1/human/tool?envelope=normalized');
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].headers.authorization, 'Bearer tool-test-key');
    assert.deepEqual(requests[0].body, { name: 'LightMemo', arguments: args });
    assert.equal(result.success, true);
    assert.equal(result.normalized.text, 'ok');
});

test('tool card IPC does not replay an HTTP failure as a legacy text request', async (t) => {
    const { requests, settings } = await withMockHumanServer(t, {
        status: 400,
        responseBody: { error: 'rejected' }
    });
    const executeTool = createExecuteHandler(settings);
    const result = await executeTool({ toolName: 'Example', args: {} });

    assert.equal(requests.length, 1, 'Failed HTTP request must NEVER be replayed as legacy text');
    assert.equal(result.success, false);
    assert.match(result.error, /rejected/);
});
