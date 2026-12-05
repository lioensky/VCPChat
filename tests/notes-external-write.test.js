'use strict';

const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vchat-notes-test-'));
  const filename = require.resolve('../modules/ipc/notesHandlers');
  const source = await fs.readFile(filename, 'utf8');
  const resolve = createRequire(filename);
  const ipc = new Map();
  let watcher;
  let ready;
  class NotesWindow extends EventEmitter {
    webContents = { send: channel => this.emit(channel) };
    loadURL() {}
    setMenu() {}
    isDestroyed() { return false; }
  }
  const deps = {
    electron: { BrowserWindow: NotesWindow, ipcMain: { handle: (name, handler) => ipc.set(name, handler), on() {} } },
    '../services/windowService': { attachWindow() {} },
    '../services/preloadPaths': { PRELOAD_ROLES: {}, resolveProjectPreload() {} },
    '../services/networkNotesCacheStore': class {},
    chokidar: { watch(...args) {
      watcher = resolve('chokidar').watch(...args);
      ready = once(watcher, 'ready');
      return watcher;
    } },
  };
  const mod = { exports: {} };
  new Function('require', 'module', '__dirname', source)(id => deps[id] ?? resolve(id), mod, path.dirname(filename));
  mod.exports.initialize({ APP_DATA_ROOT_IN_PROJECT: root, SETTINGS_FILE: path.join(root, 'settings.json'), openChildWindows: [] });
  t.after(async () => {
    await watcher?.close();
    await fs.rm(root, { recursive: true, force: true });
  });
  const notePath = path.join(root, 'Notemodules', 'original.md');
  const invoke = (name, data, sender) => ipc.get(name)(sender ? { sender } : null, data);
  return { notePath, invoke, async openTab() {
    const tab = new EventEmitter();
    tab.send = channel => tab.emit(channel);
    tab.isDestroyed = () => false;
    await invoke('read-notes-tree', undefined, tab);
    await ready;
    t.after(() => tab.emit('destroyed'));
    return tab;
  }, async openWindow() {
    const win = mod.exports.createOrFocusNotesWindow();
    await ready;
    return win;
  } };
}

test('an in-place external write emits the existing local note signal', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await fs.writeFile(f.notePath, 'original-test-123\nold');
  const win = await f.openWindow();
  const signal = once(win, 'local-notes-changed');
  await fs.writeFile(f.notePath, 'original-test-123\nnew value');
  await signal;
  assert.equal((await f.invoke('read-notes-tree'))[0].content, 'new value');
});

test('the notes tab receives external changes without a standalone notes window', { timeout: 8000 }, async t => {
  const f = await fixture(t);
  await fs.writeFile(f.notePath, 'original-test-123\nold');
  const tab = await f.openTab();
  const signal = once(tab, 'local-notes-changed');
  await fs.writeFile(f.notePath, 'original-test-123\nnew tab value');
  await signal;
  assert.equal((await f.invoke('read-notes-tree'))[0].content, 'new tab value');
});

test('stale content saves and renames reject same-size external edits and deleted notes', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.notePath, 'original-test-123\nold');
  const [base] = await f.invoke('read-notes-tree');
  const write = { oldFilePath: f.notePath, title: 'original', username: 'test', timestamp: 124, content: 'draft', expectedRevision: base.revision };
  const rename = { oldPath: f.notePath, newName: 'renamed', newContentBody: 'draft', expectedRevision: base.revision };
  await fs.writeFile(f.notePath, 'original-test-123\nnew');
  assert.equal((await f.invoke('write-txt-note', write)).code, 'NOTE_CONFLICT');
  assert.equal((await f.invoke('rename-item', rename)).code, 'NOTE_CONFLICT');
  assert.equal(await fs.readFile(f.notePath, 'utf8'), 'original-test-123\nnew');
  await assert.rejects(fs.stat(path.join(path.dirname(f.notePath), 'renamed.md')), { code: 'ENOENT' });
  const [latest] = await f.invoke('read-notes-tree');
  const saved = await f.invoke('write-txt-note', { ...write, expectedRevision: latest.revision });
  assert.equal(saved.success, true);
  assert.equal((await f.invoke('read-notes-tree'))[0].revision, saved.revision);
  const renamed = await f.invoke('rename-item', { ...rename, expectedRevision: saved.revision });
  assert.equal(renamed.success, true);
  assert.equal((await f.invoke('read-notes-tree'))[0].revision, renamed.revision);
  await fs.unlink(renamed.newPath);
  assert.equal((await f.invoke('write-txt-note', { ...write, oldFilePath: renamed.newPath, expectedRevision: renamed.revision })).code, 'NOTE_CONFLICT');
  await assert.rejects(fs.stat(renamed.newPath), { code: 'ENOENT' });
});
