'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const fs = require('fs-extra');

const remotePaths = require('../modules/scriptorium/remotePaths');
const markdownFiles = require('../modules/scriptorium/markdownFiles');

test('isRemoteMountPath 识别 Linux 远端挂载前缀与 UNC 路径，忽略常规本地路径', () => {
    assert.equal(remotePaths.isRemoteMountPath('/mnt/remote/pi5plus4/docs/readme.md'), true);
    assert.equal(remotePaths.isRemoteMountPath('/media/spike/usb/note.md'), true);
    assert.equal(remotePaths.isRemoteMountPath('/run/media/spike/nas/a.md'), true);
    assert.equal(remotePaths.isRemoteMountPath('\\\\nas-server\\share\\doc.md'), true);
    assert.equal(remotePaths.isRemoteMountPath('/home/spike/notes/readme.md'), false);
});

test('markdownFiles 对远端挂载路径跳过 fs.watch 与轮询且离线检查不误报删除', async () => {
    const ipcHandlers = new Map();
    const fakeIpc = {
        removeHandler(ch) { ipcHandlers.delete(ch); },
        handle(ch, fn) { ipcHandlers.set(ch, fn); },
    };
    markdownFiles.register(fakeIpc, { shell: { openExternal() {}, showItemInFolder() {} } });
    const handler = ipcHandlers.get('scriptorium:markdown-file');

    const events = [];
    const fakeSender = {
        id: 901,
        once() {},
        isDestroyed: () => false,
        send(channel, payload) {
            events.push({ channel, payload });
        },
    };
    const result = await handler({ sender: fakeSender }, {
        command: 'watch-file',
        path: '/mnt/remote/pi5plus4/offline/test.md',
    });
    assert.equal(result.watching, false);
    assert.equal(result.remote, true);
    assert.equal(result.notifications, false);

    const origReadFile = fs.readFile;
    fs.readFile = async () => {
        const err = new Error('Host is down');
        err.code = 'EHOSTUNREACH';
        throw err;
    };
    try {
        const checked = await handler({ sender: fakeSender }, {
            command: 'check-file',
            path: '/mnt/remote/pi5plus4/offline/test.md',
        });
        assert.equal(checked.state, 'offline');
        assert.equal(events.length, 0);
    } finally {
        fs.readFile = origReadFile;
        await handler({ sender: fakeSender }, { command: 'watch-file', path: '' });
    }
});

test('docx:recent-list 对远端挂载条目跳过启动探活直接保留', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptorium-remote-recent-'));
    const origLoad = Module._load;
    const ipcHandlers = new Map();
    const electronMock = {
        app: {
            getAppPath: () => tmpDir,
            getPath: () => tmpDir,
        },
        BrowserWindow: { fromWebContents: () => null },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
        ipcMain: {
            removeHandler(ch) { ipcHandlers.delete(ch); },
            handle(ch, fn) { ipcHandlers.set(ch, fn); },
            on() {},
        },
        nativeTheme: { shouldUseDarkColors: false, on() {}, off() {} },
        screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }) },
        shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder() {} },
    };

    try {
        Module._load = function patchedLoad(request, ...rest) {
            if (request === 'electron') return electronMock;
            return origLoad.call(this, request, ...rest);
        };
        for (const f of Object.keys(require.cache)) {
            if (/modules[\\/](ipc[\\/]docxHandlers|services[\\/](windowService|scriptoriumFontCacheService))/.test(f)) {
                delete require.cache[f];
            }
        }
        const docxHandlers = require('../modules/ipc/docxHandlers');
        docxHandlers.initialize({
            mainWindow: null,
            openChildWindows: [],
            projectRoot: tmpDir,
            appDataRoot: tmpDir,
        });

        const localOk = path.join(tmpDir, 'local.md');
        const localMissing = path.join(tmpDir, 'missing.md');
        const remotePath = '/mnt/remote/pi5plus4/offline-note.md';
        await fs.writeFile(localOk, '# ok', 'utf8');

        const targetRecent = path.join(tmpDir, 'Scriptorium', 'recent.json');
        await fs.ensureDir(path.dirname(targetRecent));
        await fs.writeJson(targetRecent, [
            { path: remotePath, name: 'offline-note.md', openedAt: 3 },
            { path: localMissing, name: 'missing.md', openedAt: 2 },
            { path: localOk, name: 'local.md', openedAt: 1 },
        ]);

        const origExists = fs.pathExists;
        const probed = [];
        fs.pathExists = async (p) => {
            probed.push(p);
            return origExists(p);
        };
        try {
            const recentHandler = ipcHandlers.get('docx:recent-list');
            const list = await recentHandler();
            assert.deepEqual(list.map((x) => x.path), [remotePath, localOk]);
            assert.equal(probed.includes(remotePath), false);
            assert.equal(probed.includes(localMissing), true);
        } finally {
            fs.pathExists = origExists;
        }
    } finally {
        Module._load = origLoad;
        await fs.remove(tmpDir);
    }
});
