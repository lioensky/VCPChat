'use strict';

const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { JSDOM } = require('jsdom');

const load = name => readFileSync(path.join(__dirname, '..', 'Notemodules', name), 'utf8');
const html = load('notes.html');
const source = load('notes.js');

async function fixture(t, preference, viewMode) {
  const { createDocumentContentSurface } = await import('../modules/renderer/documentContentSurface.js');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://notes.test/', pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const { window } = dom;
  const { document, localStorage } = window;
  const timers = new Map();
  const nativeSetTimeout = window.setTimeout.bind(window);
  const nativeClearTimeout = window.clearTimeout.bind(window);
  let timerId = 100000;
  window.setTimeout = (callback, delay, ...args) => {
    if (delay !== 3000) return nativeSetTimeout(callback, delay, ...args);
    timers.set(++timerId, () => callback(...args));
    return timerId;
  };
  window.clearTimeout = id => {
    if (!timers.delete(id)) nativeClearTimeout(id);
  };
  const preferenceKey = 'notesAutoSaveEnabled';
  if (preference !== undefined) localStorage.setItem(preferenceKey, preference);
  if (viewMode) {
    localStorage.setItem('notesViewMode', viewMode);
    localStorage.setItem('notesPreviewCollapsed', 'true');
  }
  const style = document.createElement('style');
  style.textContent = load('notes.css');
  document.head.append(style);
  const notes = ['a', 'b'].map(id => ({ id, type: 'note', path: `/notes/${id}.md`, title: id, content: id, revision: id, timestamp: 1 }));
  const writes = [];
  let localNotesChanged;
  let ready;
  const initialized = new Promise(resolve => { ready = resolve; });
  window.CSS = { escape: value => value }; // Fixture note IDs are alphanumeric.
  window.electronPath = { extname: path.extname };
  window.utilityAPI = {
    onThemeUpdated() {}, getCurrentTheme: async () => 'dark',
    loadSettings: async () => ({}), getNotesRootDir: async () => '/notes',
    readNotesTree: async () => structuredClone(notes), getCachedNetworkNotes: async () => [],
    scanNetworkNotes() {}, onNetworkNotesScanned() {}, onSharedNoteData() {},
    onLocalNotesChanged(handler) { localNotesChanged = handler; },
    writeTxtNote: async note => {
      const disk = notes.find(item => item.id === note.id);
      if (!disk || disk.revision !== note.expectedRevision) return { success: false, code: 'NOTE_CONFLICT' };
      writes.push([note.id, note.content]);
      const revision = disk.revision + '1';
      Object.assign(disk, { content: note.content, revision });
      return { success: true, revision };
    },
    windowReady: ready,
  };
  window.marked = new (require('marked').Marked)();
  window.eval(readFileSync(path.join(__dirname, '../vendor/purify.min.js'), 'utf8'));
  window.createDocumentContentSurface = createDocumentContentSurface;
  window.eval(source.replace(/^import \{ createDocumentContentSurface \} from '[^']+';\r?\n/m, ''));
  await initialized;
  const select = id => {
    if (document.getElementById('galleryView').hidden) document.getElementById('backToGalleryBtn').click();
    document.querySelector(`.note-card[data-id="${id}"]`).click();
  };
  const edit = value => {
    const input = document.getElementById('noteContent');
    input.value = value;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  };
  const tick = async () => {
    for (const [id, run] of timers) {
      timers.delete(id);
      run();
    }
    await new Promise(resolve => setImmediate(resolve));
  };
  const externalWrite = async (id, content, { notify = true } = {}) => {
    const disk = notes.find(item => item.id === id);
    Object.assign(disk, { content, revision: disk.revision + 'e' });
    if (notify) localNotesChanged();
    await new Promise(resolve => setImmediate(resolve));
  };
  return { document, toggle: document.getElementById('noteAutoSaveToggle'), select, edit, tick, timers, writes, localStorage, preferenceKey, externalWrite };
}

test('turning autosave off cancels queued writes and leaves manual save available', { timeout: 3000 }, async t => {
  const f = await fixture(t);
  assert.equal(f.toggle.getAttribute('aria-pressed'), 'true');
  assert.equal(f.toggle.parentElement, f.document.getElementById('saveNoteBtn').parentElement);
  f.select('a');
  f.edit('queued draft');
  assert.equal(f.timers.size, 1);
  f.toggle.click();
  assert.equal(f.toggle.getAttribute('aria-pressed'), 'false');
  assert.equal(f.localStorage.getItem(f.preferenceKey), 'false');
  assert.equal(f.timers.size, 0);
  await f.tick();
  assert.deepEqual(f.writes, []);
  f.document.getElementById('saveNoteBtn').click();
  await f.tick();
  assert.deepEqual(f.writes, [['a', 'queued draft']]);
});

test('stored off is honored; re-enabling waits for input and autosave stays on the selected note', { timeout: 3000 }, async t => {
  const f = await fixture(t, 'false');
  assert.equal(f.toggle.getAttribute('aria-pressed'), 'false');
  f.select('a');
  f.edit('manual draft');
  assert.equal(f.timers.size, 0);
  f.toggle.click();
  assert.equal(f.timers.size, 0);
  f.edit('a queued');
  f.select('b');
  assert.equal(f.timers.size, 0);
  await f.tick();
  assert.deepEqual(f.writes, []);
  f.edit('b first');
  f.edit('b latest');
  assert.equal(f.timers.size, 1);
  await f.tick();
  assert.deepEqual(f.writes, [['b', 'b latest']]);
});


test('external change refreshes a clean editor even with autosave off', { timeout: 3000 }, async t => {
  const f = await fixture(t, 'false');
  f.select('a');
  await f.externalWrite('a', 'Agent update');
  assert.equal(f.document.getElementById('noteContent').value, 'Agent update');
  assert.equal(f.document.getElementById('noteDiskConflict').hidden, true);
});

test('unrelated changes preserve the draft; competing changes pause autosave and offer reload', { timeout: 3000 }, async t => {
  const f = await fixture(t);
  f.select('a');
  f.edit('my draft');
  await f.externalWrite('b', 'other note');
  assert.equal(f.document.getElementById('noteContent').value, 'my draft');
  assert.equal(f.timers.size, 1);
  await f.externalWrite('a', 'Agent update');
  assert.equal(f.timers.size, 0);
  assert.equal(f.document.getElementById('noteDiskConflict').hidden, false);
  assert.match(f.document.getElementById('noteDiskVersion').textContent, /Agent update/);
  f.select('a');
  f.document.getElementById('saveNoteBtn').click();
  await f.tick();
  assert.deepEqual(f.writes, []);
  assert.equal(f.document.getElementById('noteContent').value, 'my draft');
  f.document.getElementById('reloadDiskNoteBtn').click();
  assert.equal(f.document.getElementById('noteDiskConflict').hidden, true);
  assert.equal(f.document.getElementById('noteContent').value, 'Agent update');
  f.edit('based on latest');
  await f.tick();
  assert.deepEqual(f.writes, [['a', 'based on latest']]);
});

test('a write conflict before watcher notification still keeps the draft and shows disk content', { timeout: 3000 }, async t => {
  const f = await fixture(t);
  f.select('a');
  f.edit('stale draft');
  await f.externalWrite('a', 'new disk version', { notify: false });
  await f.tick();
  assert.deepEqual(f.writes, []);
  assert.equal(f.document.getElementById('noteContent').value, 'stale draft');
  assert.equal(f.document.getElementById('noteDiskConflict').hidden, false);
  assert.match(f.document.getElementById('noteDiskVersion').textContent, /new disk version/);
});


test('preview opens directly from zen with the unsaved draft visible', { timeout: 3000 }, async t => {
  const f = await fixture(t, 'false', 'editor');
  f.select('a');
  f.edit('latest unsaved draft');
  const { document } = f;
  const display = selector => document.defaultView.getComputedStyle(document.querySelector(selector)).display;
  assert.equal(display('.preview-container'), 'none');
  document.querySelector('[data-view-mode="preview"]').click();
  assert.equal(display('.editor-container'), 'none');
  assert.equal(display('.preview-container'), 'flex');
  await new Promise(resolve => setTimeout(resolve, 330));
  assert.equal(document.getElementById('previewContent').textContent.trimEnd(), 'latest unsaved draft');
  assert.equal(f.localStorage.getItem('notesViewMode'), 'preview');
  assert.deepEqual(f.writes, []);
});

test('restoring preview ignores a legacy collapsed flag', { timeout: 3000 }, async t => {
  const f = await fixture(t, 'false', 'preview');
  f.select('a');
  const { document } = f;
  assert.equal(document.body.dataset.noteViewMode, 'preview');
  assert.equal(document.defaultView.getComputedStyle(document.querySelector('.preview-container')).display, 'flex');
});


test('returning reuses the directory; a disk update refreshes its cards on return', { timeout: 3000 }, async t => {
  const f = await fixture(t, 'false');
  const { document } = f;
  const card = id => document.querySelector(`.note-card[data-id="${id}"]`);
  const back = () => document.getElementById('backToGalleryBtn').click();
  const original = card('a');
  const sidebar = document.querySelector('#noteList > :first-child');
  const tag = document.querySelector('#noteTagFilter > :first-child');
  f.select('a');
  back();
  assert.equal(card('a'), original);
  assert.equal(document.querySelector('#noteList > :first-child'), sidebar);
  assert.equal(document.querySelector('#noteTagFilter > :first-child'), tag);
  assert.ok(card('a').classList.contains('selected'));

  original.click();
  document.getElementById('rootReturnBtn').click();
  assert.equal(card('a'), original);
  assert.equal(document.querySelector('#noteList > :first-child'), sidebar);
  assert.ok(!card('a').classList.contains('selected'));

  f.select('a');
  await f.externalWrite('b', 'fresh excerpt');
  assert.equal(card('a'), original);
  back();
  assert.notEqual(card('a'), original);
  assert.match(card('b').querySelector('.note-card-excerpt').textContent, /fresh excerpt/);

  const sort = document.getElementById('noteSortSelect');
  sort.value = 'title';
  const beforeSort = card('a');
  sort.dispatchEvent(new document.defaultView.Event('change'));
  assert.notEqual(card('a'), beforeSort);
});
