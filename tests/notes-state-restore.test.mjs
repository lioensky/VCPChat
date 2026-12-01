import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Marked } = require('marked');

const loadNoteFile = name => fs.readFileSync(path.resolve('Notemodules', name), 'utf8');
const htmlSource = loadNoteFile('notes.html');
const notesSource = loadNoteFile('notes.js')
    .replace(/^import \{ createDocumentContentSurface \} from '[^']+';\r?\n/m, '');
const purifySource = fs.readFileSync(path.resolve('vendor/purify.min.js'), 'utf8');

function createStorage(backing = new Map()) {
    return {
        getItem: key => (backing.has(key) ? backing.get(key) : null),
        setItem: (key, value) => backing.set(key, String(value)),
        removeItem: key => backing.delete(key),
        clear: () => backing.clear(),
    };
}

async function flush(ms = 25) {
    await new Promise(resolve => setTimeout(resolve, ms));
}

async function mountNotesWindow({ backingStorage, localTree, networkTree = [] }) {
    const { createDocumentContentSurface } = await import('../modules/renderer/documentContentSurface.js');
    const dom = new JSDOM(htmlSource, { url: 'https://notes.test/', runScripts: 'outside-only', pretendToBeVisual: true });
    const { window } = dom;
    const storage = createStorage(backingStorage);
    Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
    window.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0);
    window.cancelAnimationFrame = id => clearTimeout(id);
    window.CSS = { escape: value => String(value).replace(/([^\w-])/g, '\\$1') };
    window.marked = new Marked();
    window.eval(purifySource);
    window.hljs = { highlightElement: () => {} };
    window.renderMathInElement = () => {};
    window.createDocumentContentSurface = createDocumentContentSurface;
    window.electronPath = {
        extname: async p => path.extname(p),
        dirname: async p => path.dirname(p),
    };

    let networkScannedHandler = null;
    let readyResolve;
    const readyPromise = new Promise(resolve => { readyResolve = resolve; });
    const savedCalls = [];
    let closedCount = 0;

    window.utilityAPI = {
        onThemeUpdated: () => () => {},
        getCurrentTheme: async () => 'dark',
        loadSettings: async () => ({ userName: 'Spike' }),
        getNotesRootDir: async () => '/notes',
        readNotesTree: async () => structuredClone(localTree),
        getCachedNetworkNotes: async () => [],
        scanNetworkNotes: () => {},
        onNetworkNotesScanned: cb => { networkScannedHandler = cb; },
        onLocalNotesChanged: () => {},
        onSharedNoteData: () => {},
        windowReady: () => readyResolve(),
        writeTxtNote: async payload => {
            savedCalls.push(payload);
            return { success: true, revision: 'rev-next' };
        },
        closeWindow: () => { closedCount += 1; },
        minimizeWindow: () => {},
        maximizeWindow: () => {},
    };

    window.eval(notesSource);
    await readyPromise;
    await flush(10);

    return {
        window,
        savedCalls,
        getClosedCount: () => closedCount,
        emitNetworkScanned: () => networkScannedHandler?.(structuredClone(networkTree)),
        dispose: () => dom.window.close(),
    };
}

test('notes window remembers folder, editor stage, selected note, expanded folders, filters and flushes edits on close', async t => {
    const backing = new Map();
    const localTree = [
        {
            id: 'folder-work',
            type: 'folder',
            name: '工作区',
            path: '/notes/工作区',
            timestamp: 1000,
            children: [
                {
                    id: 'folder-sub',
                    type: 'folder',
                    name: '子目录',
                    path: '/notes/工作区/子目录',
                    timestamp: 1100,
                    children: [],
                },
                {
                    id: 'note-alpha',
                    type: 'note',
                    name: 'alpha.md',
                    title: 'Alpha 笔记',
                    path: '/notes/工作区/alpha.md',
                    content: '# Alpha\n标签：#架构\n内容第一行',
                    revision: 'r1',
                    timestamp: 2000,
                },
            ],
        },
    ];

    const session1 = await mountNotesWindow({ backingStorage: backing, localTree });
    t.after(() => session1.dispose());
    const doc1 = session1.window.document;

    // 1. 展开左侧文件夹树、进入目录、修改筛选条件和搜索词
    doc1.querySelector('li[data-id="folder-work"] .folder-toggle')
        .dispatchEvent(new session1.window.MouseEvent('click', { bubbles: true }));
    await flush();
    assert.equal(doc1.querySelector('li[data-id="folder-work"] .folder-toggle').classList.contains('collapsed'), false);

    doc1.querySelector('li[data-id="folder-work"] > .folder-header-row').click();
    await flush();

    const scopeSelect = doc1.getElementById('noteScopeFilter');
    scopeSelect.value = 'local';
    scopeSelect.dispatchEvent(new session1.window.Event('change'));

    const sortSelect = doc1.getElementById('noteSortSelect');
    sortSelect.value = 'title';
    sortSelect.dispatchEvent(new session1.window.Event('change'));

    const listLayoutBtn = doc1.getElementById('galleryListLayoutBtn');
    listLayoutBtn.click();
    assert.equal(doc1.getElementById('noteCardGrid').classList.contains('list-layout'), true);
    assert.equal(listLayoutBtn.classList.contains('is-active'), true);
    assert.equal(backing.get('notesGalleryLayout'), 'list');

    const searchInput = doc1.getElementById('searchInput');
    searchInput.value = 'Alpha';
    searchInput.dispatchEvent(new session1.window.Event('input'));
    await flush(250);

    // 2. 点击卡片进入编辑器，修改内容后立刻关闭（未满 3 秒防抖）
    doc1.querySelector('.note-card[data-id="note-alpha"]').click();
    await flush();
    assert.equal(doc1.getElementById('editorView').hidden, false);
    assert.equal(doc1.getElementById('noteTitle').value, 'Alpha 笔记');

    const contentEl = doc1.getElementById('noteContent');
    contentEl.value = '# Alpha\n标签：#架构\n修改后尚未到3秒的内容';
    contentEl.dispatchEvent(new session1.window.Event('input'));

    doc1.getElementById('close-notes-btn').click();
    await flush(30);
    assert.equal(session1.savedCalls.length, 1);
    assert.match(session1.savedCalls[0].content, /修改后尚未到3秒的内容/);
    assert.equal(session1.getClosedCount(), 1);

    localTree[0].children[1].content = session1.savedCalls[0].content;
    localTree[0].children[1].revision = 'rev-next';

    // 3. 重开第二个笔记窗口，共享同一个 localStorage
    const session2 = await mountNotesWindow({ backingStorage: backing, localTree });
    t.after(() => session2.dispose());
    const doc2 = session2.window.document;

    assert.equal(doc2.getElementById('noteScopeFilter').value, 'local');
    assert.equal(doc2.getElementById('noteSortSelect').value, 'title');
    assert.equal(doc2.getElementById('searchInput').value, 'Alpha');
    assert.equal(doc2.getElementById('noteCardGrid').classList.contains('list-layout'), true);
    assert.equal(doc2.getElementById('galleryListLayoutBtn').classList.contains('is-active'), true);
    assert.equal(doc2.querySelector('li[data-id="folder-work"] .folder-toggle').classList.contains('collapsed'), false);
    assert.equal(doc2.querySelector('li[data-id="folder-work"] > .folder-header-row').classList.contains('active'), true);
    assert.equal(doc2.getElementById('editorView').hidden, false);
    assert.equal(doc2.getElementById('noteTitle').value, 'Alpha 笔记');
    assert.match(doc2.getElementById('noteContent').value, /修改后尚未到3秒的内容/);
    assert.match(doc2.getElementById('backToGalleryLabel').textContent, /工作区/);
});

test('notes window honors autosave off on close and restores async network note/folder/tag', async t => {
    const backing = new Map();
    backing.set('notesAutoSaveEnabled', 'false');
    backing.set('lastActiveNoteId', 'note-cloud-1');
    backing.set('notesCurrentFolderId', 'folder-cloud');
    backing.set('notesStageView', 'editor');
    backing.set('notesTagFilter', '云端');

    const networkTree = [
        {
            id: 'folder-cloud',
            type: 'folder',
            name: '云盘笔记',
            path: '/cloud',
            timestamp: 1000,
            children: [
                {
                    id: 'note-cloud-1',
                    type: 'note',
                    name: 'cloud.md',
                    title: '云端笔记',
                    path: '/cloud/cloud.md',
                    content: '# 云端\n标签：#云端\n正文',
                    revision: 'c1',
                    timestamp: 3000,
                },
            ],
        },
    ];

    const session = await mountNotesWindow({ backingStorage: backing, localTree: [], networkTree });
    t.after(() => session.dispose());
    const doc = session.window.document;

    // 尚未扫描到网络笔记前，不误删持久化的 ID
    assert.equal(backing.get('lastActiveNoteId'), 'note-cloud-1');
    assert.equal(backing.get('notesCurrentFolderId'), 'folder-cloud');

    session.emitNetworkScanned();
    await flush(30);

    assert.equal(doc.getElementById('editorView').hidden, false);
    assert.equal(doc.getElementById('noteTitle').value, '云端笔记');
    assert.equal(doc.getElementById('noteTagFilter').value, '云端');
    assert.match(doc.getElementById('backToGalleryLabel').textContent, /云盘笔记/);

    // 自动保存关闭时，点关闭不应强行触发写盘
    const contentEl = doc.getElementById('noteContent');
    contentEl.value = '# 云端\n标签：#云端\n未保存草稿';
    contentEl.dispatchEvent(new session.window.Event('input'));
    doc.getElementById('close-notes-btn').click();
    await flush(30);
    assert.equal(session.savedCalls.length, 0);
    assert.equal(session.getClosedCount(), 1);
});
