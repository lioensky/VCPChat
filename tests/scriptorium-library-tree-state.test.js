'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const libraryModule = require('../ScriptoriumModules/scriptorium-library');

function createDomHarness() {
    const dom = new JSDOM(`<!doctype html><html><body>
        <button id="library-filter-btn" aria-pressed="true">仅 MD</button>
        <button id="library-add-btn"></button>
        <button id="library-refresh-btn"></button>
        <div id="document-library-tree"></div>
    </body></html>`, { url: 'https://localhost/' });
    const { window } = dom;
    const { document } = window;
    const elements = {
        'library-filter-btn': document.getElementById('library-filter-btn'),
        'library-add-btn': document.getElementById('library-add-btn'),
        'library-refresh-btn': document.getElementById('library-refresh-btn'),
        'document-library-tree': document.getElementById('document-library-tree'),
    };
    return { dom, window, document, elements };
}

test('ScriptoriumLibrary: 持久化目录树展开与折叠状态，支持重开恢复、刷新/切筛选保留、重命名迁移、删除清理及坏 JSON 容错', async () => {
    const { window, document, elements } = createDomHarness();
    const memory = new Map([['scriptorium:library-tree-state', '{bad-json']]);
    const storage = {
        getItem: (k) => (memory.has(k) ? memory.get(k) : null),
        setItem: (k, v) => memory.set(k, String(v)),
    };

    let folderAName = 'folderA';
    let folderRemoved = false;
    let extRemoved = false;
    let scanCalls = 0;

    const makeSnapshot = (filterMode = 'markdown') => ({
        success: true,
        filterMode,
        roots: [
            {
                id: 'notes',
                label: '用户笔记',
                description: '笔记',
                path: '/notes',
                children: folderRemoved ? [] : [
                    {
                        type: 'directory',
                        name: folderAName,
                        path: `/notes/${folderAName}`,
                        children: [
                            {
                                type: 'directory',
                                name: 'nested',
                                path: `/notes/${folderAName}/nested`,
                                children: [
                                    { type: 'file', name: 'deep.md', path: `/notes/${folderAName}/nested/deep.md`, extension: 'md', size: 12 },
                                ],
                            },
                        ],
                    },
                ],
            },
            {
                id: 'docs',
                label: '用户文档',
                description: '文档',
                path: '/docs',
                children: [],
            },
        ],
        externalRoots: extRemoved ? [] : [
            {
                id: 'ext-1',
                label: '外部项目',
                description: '/ext',
                path: '/ext',
                external: true,
                accessible: true,
                children: [
                    {
                        type: 'directory',
                        name: 'extSub',
                        path: '/ext/extSub',
                        children: [
                            { type: 'file', name: 'readme.md', path: '/ext/extSub/readme.md', extension: 'md', size: 10 },
                        ],
                    },
                ],
            },
        ],
    });

    const modeRef = { mode: 'markdown' };
    window.ScriptoriumFileViews = { toast: () => {}, overlay: () => null, doc: () => null, on: () => () => {} };
    window.ScriptoriumFileSession = { current: () => null, showHome: async () => {}, renderRecent: async () => {} };
    window.scriptoriumAPI = {
        library: async (cmd, payload) => {
            if (cmd === 'scan-dir') {
                scanCalls += 1;
                if (payload.dirPath === `/notes/${folderAName}`) {
                    return {
                        success: true,
                        accessible: true,
                        children: [
                            {
                                type: 'directory',
                                name: 'nested',
                                path: `/notes/${folderAName}/nested`,
                                children: [
                                    { type: 'file', name: 'deep.md', path: `/notes/${folderAName}/nested/deep.md`, extension: 'md', size: 12 },
                                ],
                            },
                        ],
                    };
                }
                if (payload.dirPath === '/notes') {
                    return { success: true, accessible: true, children: makeSnapshot(modeRef.mode).roots[0].children };
                }
                return { success: true, accessible: true, children: [] };
            }
            if (cmd === 'rename-item') {
                folderAName = payload.newName;
                return { success: true, parentDir: '/notes', newPath: `/notes/${folderAName}` };
            }
            if (cmd === 'trash-item') {
                folderRemoved = true;
                return { success: true, parentDir: '/notes' };
            }
            if (cmd === 'remove-external-root') {
                extRemoved = true;
                return makeSnapshot(modeRef.mode);
            }
            if (cmd === 'set-filter-mode') {
                modeRef.mode = payload.filterMode;
                return makeSnapshot(modeRef.mode);
            }
            return { success: true };
        },
        markdownFile: async () => ({}),
        view: async () => ({}),
    };

    // 1. 坏 JSON 容错加载：正常初始化并展开多层目录、折叠一个根目录
    const c1 = libraryModule.createLibraryController({
        document,
        elements,
        storage,
        openPath: async () => {},
        notificationPort: { show: () => {} },
        persistencePort: { listDocumentLibrary: async () => makeSnapshot(modeRef.mode) },
    });
    c1.bind();
    await c1.refresh();

    const dirA = document.querySelector('details[data-dir-path="/notes/folderA"]');
    const dirNested = document.querySelector('details[data-dir-path="/notes/folderA/nested"]');
    const dirExtSub = document.querySelector('details[data-dir-path="/ext/extSub"]');
    const docsRoot = document.querySelector('details.library-root[data-dir-path="/docs"]');
    assert.equal(dirA.open, false);
    assert.equal(docsRoot.open, true);

    dirA.open = true;
    dirA.dispatchEvent(new window.Event('toggle'));
    dirNested.open = true;
    dirNested.dispatchEvent(new window.Event('toggle'));
    dirExtSub.open = true;
    dirExtSub.dispatchEvent(new window.Event('toggle'));
    docsRoot.open = false;
    docsRoot.dispatchEvent(new window.Event('toggle'));
    await new Promise((r) => setTimeout(r, 20));

    // 点击筛选切换与全量刷新后，状态依然保持
    elements['library-filter-btn'].click();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(document.querySelector('details[data-dir-path="/notes/folderA"]').open, true);
    assert.equal(document.querySelector('details[data-dir-path="/notes/folderA/nested"]').open, true);
    assert.equal(document.querySelector('details.library-root[data-dir-path="/docs"]').open, false);
    c1.dispose();

    // 2. 模拟重开窗口（全新 controller 实例复用同一 storage）：无多余扫盘且全部状态自动恢复
    const scanCallsBeforeReopen = scanCalls;
    const c2 = libraryModule.createLibraryController({
        document,
        elements,
        storage,
        openPath: async () => {},
        notificationPort: { show: () => {} },
        persistencePort: { listDocumentLibrary: async () => makeSnapshot(modeRef.mode) },
    });
    c2.bind();
    await c2.refresh();
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(scanCalls, scanCallsBeforeReopen, '重开恢复展开态不应触发额外 scan-dir 风暴');
    assert.equal(document.querySelector('details[data-dir-path="/notes/folderA"]').open, true);
    assert.equal(document.querySelector('details[data-dir-path="/notes/folderA/nested"]').open, true);
    assert.equal(document.querySelector('details[data-dir-path="/ext/extSub"]').open, true);
    assert.equal(document.querySelector('details.library-root[data-dir-path="/docs"]').open, false);

    // 3. 重命名已展开的文件夹：子孙路径前缀同步迁移并保持展开
    const sumA = document.querySelector('details[data-dir-path="/notes/folderA"] > summary');
    sumA.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    Array.from(document.querySelectorAll('.scriptorium-menu button')).find((b) => b.textContent === '重命名').click();
    const renameInput = document.querySelector('.scriptorium-dlg input');
    renameInput.value = 'folderB';
    document.querySelector('.scriptorium-dlg').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(document.querySelector('details[data-dir-path="/notes/folderB"]').open, true);
    assert.equal(document.querySelector('details[data-dir-path="/notes/folderB/nested"]').open, true);

    // 4. 删除目录与移除外部根目录后，清理对应状态
    const sumB = document.querySelector('details[data-dir-path="/notes/folderB"] > summary');
    sumB.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    Array.from(document.querySelectorAll('.scriptorium-menu button')).find((b) => b.textContent === '移至回收站').click();
    document.querySelector('.scriptorium-dlg').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 30));

    document.querySelector('details.library-root[data-dir-path="/ext"] .library-root-remove').click();
    await new Promise((r) => setTimeout(r, 30));

    const persisted = JSON.parse(storage.getItem('scriptorium:library-tree-state'));
    assert.deepEqual(persisted.expandedDirs, []);
    assert.deepEqual(persisted.collapsedRoots, ['/docs']);

    c2.dispose();
});
