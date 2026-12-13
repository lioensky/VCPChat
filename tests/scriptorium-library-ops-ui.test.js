'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

const libraryModule = require('../ScriptoriumModules/scriptorium-library');

function createDomHarness() {
    const dom = new JSDOM(`<!doctype html><html><body>
        <button id="library-filter-btn" aria-pressed="true">文档</button>
        <button id="library-add-btn"></button>
        <button id="library-refresh-btn"></button>
        <div id="document-library-tree"></div>
    </body></html>`, { url: 'https://localhost/' });
    const { window } = dom;
    const { document } = window;
    window.ScriptoriumFileTypes = require('../modules/scriptorium/fileTypes');
    const elements = {
        'library-filter-btn': document.getElementById('library-filter-btn'),
        'library-add-btn': document.getElementById('library-add-btn'),
        'library-refresh-btn': document.getElementById('library-refresh-btn'),
        'document-library-tree': document.getElementById('document-library-tree'),
    };
    return { dom, window, document, elements };
}

test('ScriptoriumLibrary: 展开目录仅局部刷新当前子树并保留其他已展开子目录，且建树不触发误刷新', async () => {
    const { window, document, elements } = createDomHarness();
    const calls = [];
    let currentOverlayDoc = null;
    let currentSessionDoc = null;
    const notices = [];
    const opened = [];

    window.ScriptoriumFileViews = {
        toast: (m) => notices.push(m),
        overlay: () => (currentOverlayDoc ? { doc: () => currentOverlayDoc, leave: () => { currentOverlayDoc = null; } } : null),
        doc: () => currentOverlayDoc || currentSessionDoc,
        on: () => () => {},
    };
    window.ScriptoriumFileSession = {
        current: () => currentSessionDoc,
        showHome: async () => { currentSessionDoc = null; },
        renderRecent: async () => {},
    };
    window.scriptoriumAPI = {
        library: async (cmd, payload) => {
            calls.push({ cmd, payload });
            if (cmd === 'scan-dir') {
                if (payload.dirPath === '/notes/folderB') {
                    return {
                        success: true,
                        accessible: true,
                        children: [
                            { type: 'file', name: 'fresh.md', path: '/notes/folderB/fresh.md', extension: 'md', size: 80 },
                        ],
                    };
                }
                if (payload.dirPath === '/notes/folderA') {
                    return {
                        success: true,
                        accessible: true,
                        children: [
                            { type: 'file', name: 'a1.md', path: '/notes/folderA/a1.md', extension: 'md', size: 42 },
                        ],
                    };
                }
            }
            if (cmd === 'create-dir') {
                return {
                    success: true,
                    dirPath: `${payload.parentDir}/${payload.dirName}`,
                    parentDir: payload.parentDir,
                    name: payload.dirName,
                };
            }
            if (cmd === 'create-file') {
                return {
                    success: true,
                    filePath: `${payload.parentDir}/${payload.fileName || '新建笔记-1800.md'}`,
                    parentDir: payload.parentDir,
                    name: payload.fileName || '新建笔记-1800.md',
                };
            }
            return { success: true, accessible: true, children: [] };
        },
        markdownFile: async () => ({}),
        view: async () => ({}),
    };

    const snapshot = {
        success: true,
        filterMode: 'markdown',
        roots: [
            {
                id: 'notes',
                label: '用户笔记',
                description: '笔记',
                path: '/notes',
                children: [
                    {
                        type: 'directory',
                        name: 'folderA',
                        path: '/notes/folderA',
                        children: [
                            { type: 'file', name: 'a1.md', path: '/notes/folderA/a1.md', extension: 'md', size: 42 },
                        ],
                    },
                    {
                        type: 'directory',
                        name: 'folderB',
                        path: '/notes/folderB',
                        children: [
                            { type: 'file', name: 'old.md', path: '/notes/folderB/old.md', extension: 'md', size: 12 },
                        ],
                    },
                ],
            },
        ],
        externalRoots: [],
    };

    const controller = libraryModule.createLibraryController({
        document,
        elements,
        openPath: async (p) => opened.push(p),
        notificationPort: { show: (m) => notices.push(m) },
        persistencePort: { listDocumentLibrary: async () => snapshot },
    });
    controller.bind();
    await controller.refresh();

    // 等一拍确认初始建树 roots open=true 没有触发任何 scan-dir
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(calls.length, 0);

    // 展开 folderA（不走外部扫描，模拟用户保持展开状态），直接设 open + 派发 toggle
    const dirA = document.querySelector('details[data-dir-path="/notes/folderA"]');
    const dirB = document.querySelector('details[data-dir-path="/notes/folderB"]');
    dirA.open = true;
    dirA.dispatchEvent(new window.Event('toggle'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.filter((c) => c.cmd === 'scan-dir' && c.payload.dirPath === '/notes/folderA').length, 1);

    // 接着展开 folderB：只重扫 folderB，folderA 保持 open=true 且不重扫
    dirB.open = true;
    dirB.dispatchEvent(new window.Event('toggle'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls.filter((c) => c.cmd === 'scan-dir' && c.payload.dirPath === '/notes/folderB').length, 1);
    assert.equal(dirA.open, true);
    assert.ok(dirB.querySelector('.library-file[data-path="/notes/folderB/fresh.md"]'));
    assert.equal(dirB.querySelector('.library-file[data-path="/notes/folderB/old.md"]'), null);

    // 右键 folderB 弹出菜单并创建子文件夹 -> 立即作为空文件夹显示在树中
    dirB.querySelector(':scope > summary').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    const newDirBtn = Array.from(document.querySelectorAll('.scriptorium-menu button')).find((b) => b.textContent.includes('新建文件夹'));
    assert.ok(newDirBtn);
    newDirBtn.click();
    const input = document.querySelector('.scriptorium-dlg input');
    assert.ok(input);
    input.value = 'drafts';
    document.querySelector('.scriptorium-dlg').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 25));

    // 新建的空文件夹在局部刷新后依然保留可见
    assert.ok(document.querySelector('details[data-dir-path="/notes/folderB/drafts"]'));

    // 如果此时底层 session 压着 dirty 的 /notes/folderB/fresh.md（顶层开着另一份 .txt），对 fresh.md 右键重命名必须被拦截！
    currentSessionDoc = { filePath: '/notes/folderB/fresh.md', name: 'fresh.md', dirty: true };
    currentOverlayDoc = { filePath: '/notes/other.txt', name: 'other.txt', dirty: false };
    const freshBtn = dirB.querySelector('.library-file[data-path="/notes/folderB/fresh.md"]');
    freshBtn.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    const renameBtn = Array.from(document.querySelectorAll('.scriptorium-menu button')).find((b) => b.textContent === '重命名');
    assert.ok(renameBtn);
    renameBtn.click();
    assert.equal(document.querySelector('.scriptorium-dlg'), null);
    assert.ok(notices.some((m) => m.includes('未保存修改')));

    controller.dispose();
});

test('ScriptoriumLibrary: 离线外部根目录恢复后动态刷新状态，且已展开文件夹重命名后保持展开', async () => {
    const { window, document, elements } = createDomHarness();
    let remoteOnline = false;
    let folderRenamed = false;

    window.ScriptoriumFileViews = {
        toast: () => {},
        overlay: () => null,
        doc: () => null,
        on: () => () => {},
    };
    window.ScriptoriumFileSession = {
        current: () => null,
        showHome: async () => {},
        renderRecent: async () => {},
    };
    window.scriptoriumAPI = {
        library: async (cmd, payload) => {
            if (cmd === 'scan-dir') {
                if (payload.dirPath === '/mnt/remote/pi5plus4/docs') {
                    return remoteOnline
                        ? {
                            success: true,
                            accessible: true,
                            children: [
                                { type: 'file', name: 'online.md', path: '/mnt/remote/pi5plus4/docs/online.md', extension: 'md', size: 20 },
                            ],
                        }
                        : { success: true, accessible: false, offline: true, children: [] };
                }
                if (payload.dirPath === '/notes') {
                    return {
                        success: true,
                        accessible: true,
                        children: [
                            {
                                type: 'directory',
                                name: folderRenamed ? 'folderB2' : 'folderB',
                                path: folderRenamed ? '/notes/folderB2' : '/notes/folderB',
                                children: [
                                    {
                                        type: 'file',
                                        name: 'x.md',
                                        path: folderRenamed ? '/notes/folderB2/x.md' : '/notes/folderB/x.md',
                                        extension: 'md',
                                        size: 10,
                                    },
                                ],
                            },
                        ],
                    };
                }
            }
            if (cmd === 'rename-item') {
                folderRenamed = true;
                return {
                    success: true,
                    oldPath: payload.oldPath,
                    newPath: '/notes/folderB2',
                    parentDir: '/notes',
                    name: 'folderB2',
                    isDirectory: true,
                };
            }
            return { success: true, accessible: true, children: [] };
        },
    };

    const controller = libraryModule.createLibraryController({
        document,
        elements,
        openPath: async () => {},
        persistencePort: {
            listDocumentLibrary: async () => ({
                success: true,
                filterMode: 'markdown',
                roots: [
                    {
                        id: 'notes',
                        label: '用户笔记',
                        description: '笔记',
                        path: '/notes',
                        children: [
                            {
                                type: 'directory',
                                name: 'folderB',
                                path: '/notes/folderB',
                                children: [{ type: 'file', name: 'x.md', path: '/notes/folderB/x.md', extension: 'md', size: 10 }],
                            },
                        ],
                    },
                ],
                externalRoots: [
                    {
                        id: 'external-1',
                        label: '远端目录',
                        description: '/mnt/remote/pi5plus4/docs · 暂不可达 (ENODEV)',
                        path: '/mnt/remote/pi5plus4/docs',
                        external: true,
                        accessible: false,
                        children: [],
                    },
                ],
            }),
        },
    });
    controller.bind();
    await controller.refresh();

    const extRoot = document.querySelector('details[data-dir-path="/mnt/remote/pi5plus4/docs"]');
    assert.equal(extRoot.classList.contains('library-root--offline'), true);
    assert.equal(extRoot.dataset.offline, '1');

    // 远端恢复后局部刷新 -> 离线态解除、文件出现且右键新建不再禁用
    remoteOnline = true;
    await controller.refreshDirectory('/mnt/remote/pi5plus4/docs', { force: true });
    assert.equal(extRoot.classList.contains('library-root--offline'), false);
    assert.equal(extRoot.dataset.offline, '0');
    assert.ok(extRoot.querySelector('.library-file[data-path="/mnt/remote/pi5plus4/docs/online.md"]'));
    extRoot.querySelector(':scope > summary').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    const createBtn = Array.from(document.querySelectorAll('.scriptorium-menu button')).find((b) => b.textContent === '新建文件');
    assert.equal(createBtn.disabled, false);

    // 展开 folderB 后将其重命名为 folderB2 -> folderB2 保持展开
    const dirB = document.querySelector('details[data-dir-path="/notes/folderB"]');
    dirB.open = true;
    dirB.dispatchEvent(new window.Event('toggle'));
    await new Promise((r) => setTimeout(r, 15));
    dirB.querySelector(':scope > summary').dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    Array.from(document.querySelectorAll('.scriptorium-menu button')).find((b) => b.textContent === '重命名').click();
    const input = document.querySelector('.scriptorium-dlg input');
    input.value = 'folderB2';
    document.querySelector('.scriptorium-dlg').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 25));

    const dirB2 = document.querySelector('details[data-dir-path="/notes/folderB2"]');
    assert.ok(dirB2);
    assert.equal(dirB2.open, true);

    controller.dispose();
});


test('ScriptoriumLibrary: 右键新建文件预填高亮主名、按档位前置拦阻非法后缀，并在关闭弹窗后再调用 openPath', async () => {
    const { window, document, elements } = createDomHarness();
    let scrimStillPresentWhenOpenPathCalled = null;
    let createCalledCount = 0;

    window.ScriptoriumFileViews = {
        toast: () => {},
        overlay: () => null,
        doc: () => null,
        on: () => () => {},
    };
    window.ScriptoriumFileSession = {
        current: () => null,
        showHome: async () => {},
        renderRecent: async () => {},
    };
    window.scriptoriumAPI = {
        library: async (cmd, payload) => {
            if (cmd === 'create-file') {
                createCalledCount += 1;
                return { success: true, filePath: `/notes/${payload.fileName}` };
            }
            if (cmd === 'scan-dir') {
                return {
                    success: true,
                    accessible: true,
                    children: [
                        { type: 'file', name: '中文新文稿.md', path: '/notes/中文新文稿.md', extension: 'md', size: 24 },
                    ],
                };
            }
            return { success: true };
        },
        markdownFile: async () => ({}),
        view: async () => ({}),
    };

    const controller = libraryModule.createLibraryController({
        document,
        elements,
        openPath: async (filePath) => {
            scrimStillPresentWhenOpenPathCalled = Boolean(document.querySelector('.scriptorium-dlg-scrim'));
            assert.equal(filePath, '/notes/中文新文稿.md');
        },
        notificationPort: { show: () => {} },
        persistencePort: {
            listDocumentLibrary: async () => ({
                success: true,
                filterMode: 'markdown',
                roots: [
                    { id: 'notes', label: '用户笔记', description: '笔记', path: '/notes', children: [] },
                ],
                externalRoots: [],
            }),
        },
    });
    controller.bind();
    await controller.refresh();

    const summary = document.querySelector('details[data-dir-path="/notes"] > summary');
    summary.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    Array.from(document.querySelectorAll('.scriptorium-menu button')).find((b) => b.textContent === '新建文件').click();

    const input = document.querySelector('.scriptorium-dlg input');
    assert.match(input.value, /^新建笔记-\d{4}\.md$/);
    assert.equal(input.selectionStart, 0);
    assert.equal(input.selectionEnd, input.value.lastIndexOf('.'));

    // 输入精简档不支持的 .py 后缀：留在弹窗内红字拦截，绝不发 IPC
    input.value = 'bad.py';
    document.querySelector('.scriptorium-dlg').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(createCalledCount, 0);
    assert.ok(document.querySelector('.scriptorium-dlg-scrim'));
    assert.match(document.querySelector('.scriptorium-dlg-err').textContent, /不支持/);

    input.value = '中文新文稿.md';
    document.querySelector('.scriptorium-dlg').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(createCalledCount, 1);
    assert.equal(scrimStillPresentWhenOpenPathCalled, false);
    assert.equal(document.querySelector('.scriptorium-dlg-scrim'), null);

    controller.dispose();
});
