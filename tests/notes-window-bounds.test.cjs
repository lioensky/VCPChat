// 验证笔记独立窗口关闭/调整尺寸后记录边界，并在下次打开时恢复上次窗口大小和位置。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const { EventEmitter } = require('node:events');

const primary = { x: 0, y: 0, width: 1920, height: 1040 };

test('notes window saves its bounds on close/resize and restores them on next open', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-bounds-'));
    const created = [];

    class FakeWindow extends EventEmitter {
        constructor(options) {
            super();
            this.options = options;
            this.maximized = false;
            this.bounds = { x: 180, y: 90, width: 1380, height: 860 };
            this.webContents = new EventEmitter();
            this.webContents.send = () => {};
            this.webContents.isDestroyed = () => false;
            created.push(this);
        }
        loadURL() {}
        setMenu() {}
        show() {}
        focus() {}
        hide() {}
        isDestroyed() { return false; }
        isVisible() { return true; }
        isMaximized() { return this.maximized; }
        maximize() { this.maximized = true; }
        getNormalBounds() { return this.bounds; }
        getBounds() { return this.bounds; }
    }

    const electron = {
        ipcMain: new EventEmitter(),
        BrowserWindow: FakeWindow,
        dialog: {},
        shell: {},
        clipboard: {},
        app: { isQuitting: true },
        screen: { getAllDisplays: () => [{ workArea: primary }] },
    };
    electron.ipcMain.handle = () => {};

    const original = Module._load;
    Module._load = function (request, ...rest) {
        if (request === 'electron') return electron;
        return original.call(this, request, ...rest);
    };

    let notesHandlers;
    try {
        for (const f of Object.keys(require.cache)) {
            if (/modules[\\/](ipc[\\/]notesHandlers|services[\\/]windowService)/.test(f)) {
                delete require.cache[f];
            }
        }
        notesHandlers = require('../modules/ipc/notesHandlers.js');
        notesHandlers.initialize({
            openChildWindows: [],
            APP_DATA_ROOT_IN_PROJECT: dir,
            SETTINGS_FILE: path.join(dir, 'settings.json'),
        });
    } finally {
        Module._load = original;
    }

    const first = notesHandlers.createOrFocusNotesWindow();
    assert.equal(first.options.width, 1120);
    assert.equal(first.options.height, 760);
    assert.equal(first.options.x, undefined);

    first.bounds = { x: 240, y: 110, width: 1440, height: 900 };
    first.emit('resize');
    await new Promise((r) => setTimeout(r, 350));
    first.emit('closed');

    const second = notesHandlers.createOrFocusNotesWindow();
    assert.deepEqual(
        [second.options.x, second.options.y, second.options.width, second.options.height],
        [240, 110, 1440, 900]
    );

    second.bounds = { x: 300, y: 140, width: 1260, height: 820 };
    second.maximized = true;
    second.emit('close', { preventDefault() {} });
    second.emit('closed');

    const third = notesHandlers.createOrFocusNotesWindow();
    assert.deepEqual(
        [third.options.x, third.options.y, third.options.width, third.options.height],
        [300, 140, 1260, 820]
    );
    third.emit('ready-to-show');
    assert.equal(third.maximized, true);
    third.emit('closed');

    fs.rmSync(dir, { recursive: true, force: true });
});
