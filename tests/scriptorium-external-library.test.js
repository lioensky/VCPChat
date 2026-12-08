'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const { scanExternalLibraryDirectory } = require('../modules/ipc/docxHandlers');
const dropOpen = require('../modules/scriptorium/dropOpen');
const libraryModule = require('../ScriptoriumModules/scriptorium-library');

test('scanExternalLibraryDirectory 默认只扫 Markdown 且跳过工程目录与深层目录', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptorium-ext-scan-'));
    try {
        await fs.writeFile(path.join(tmp, 'README.md'), '# Hello\n', 'utf8');
        await fs.writeFile(path.join(tmp, 'guide.markdown'), '## Guide\n', 'utf8');
        await fs.writeFile(path.join(tmp, 'notes.txt'), 'plain text\n', 'utf8');
        await fs.writeFile(path.join(tmp, 'ignored.json'), '{}', 'utf8');
        await fs.mkdir(path.join(tmp, 'node_modules', 'pkg'), { recursive: true });
        await fs.writeFile(path.join(tmp, 'node_modules', 'pkg', 'README.md'), 'skip me', 'utf8');
        await fs.mkdir(path.join(tmp, '.git'), { recursive: true });
        await fs.writeFile(path.join(tmp, '.git', 'COMMIT.md'), 'skip me', 'utf8');
        await fs.mkdir(path.join(tmp, 'sub'), { recursive: true });
        await fs.writeFile(path.join(tmp, 'sub', 'chap.md'), '# Chapter\n', 'utf8');

        const mdOnly = await scanExternalLibraryDirectory(tmp);
        assert.equal(mdOnly.accessible, true);
        const flatNames = mdOnly.children.map((x) => x.name);
        assert.ok(flatNames.includes('README.md'));
        assert.ok(flatNames.includes('guide.markdown'));
        assert.ok(flatNames.includes('sub'));
        assert.ok(!flatNames.includes('notes.txt'));
        assert.ok(!flatNames.includes('ignored.json'));
        assert.ok(!flatNames.includes('node_modules'));
        assert.ok(!flatNames.includes('.git'));

        const allDocs = await scanExternalLibraryDirectory(tmp, {
            extensions: new Set(['.md', '.markdown', '.txt']),
        });
        assert.ok(allDocs.children.some((x) => x.name === 'notes.txt'));
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('scanExternalLibraryDirectory 遇到离线挂载错误码时优雅返回 accessible=false', async () => {
    const missing = path.join(os.tmpdir(), `scriptorium-nonexistent-${Date.now()}`);
    const res = await scanExternalLibraryDirectory(missing);
    assert.equal(res.accessible, false);
    assert.equal(res.errorCode, 'ENOENT');
    assert.deepEqual(res.children, []);
});

test('dropOpen 支持拖入文件夹并优先打开目录首篇文档', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptorium-drop-dir-'));
    try {
        const readme = path.join(tmp, 'README.md');
        await fs.writeFile(readme, '# Readme\n', 'utf8');
        const sent = [];
        const sender = {
            isDestroyed: () => false,
            send: (channel, payload) => sent.push({ channel, payload }),
        };
        let droppedDir = null;
        const result = await dropOpen.dispatch(
            { paths: [tmp] },
            {
                importable: () => false,
                onDropDirectory: async (dirPath) => {
                    droppedDir = dirPath;
                    return { added: true, firstFilePath: readme };
                },
            },
            sender
        );
        assert.equal(droppedDir, tmp);
        assert.equal(result.ok, true);
        assert.equal(result.externalLibraryUpdated, true);
        assert.equal(result.firstFilePath, readme);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].channel, 'docx:open-path-request');
        assert.equal(sent[0].payload, readme);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('ScriptoriumLibrary 支持外部目录渲染、离线状态、小 × 移除与切换栏', async () => {
    const dom = new JSDOM(`<!DOCTYPE html><body>
        <aside id="outline-panel" class="outline-panel">
            <section id="document-library">
                <button id="library-filter-btn" type="button"></button>
                <button id="library-add-btn" type="button"></button>
                <button id="library-refresh-btn" type="button"></button>
                <div id="document-library-tree"></div>
            </section>
            <div class="sidebar-tab-bar">
                <button id="sidebar-tab-outline" type="button"></button>
                <button id="sidebar-tab-library" type="button"></button>
            </div>
        </aside>
    </body>`, { url: 'http://localhost/' });
    const doc = dom.window.document;
    const elements = {};
    doc.querySelectorAll('[id]').forEach((el) => { elements[el.id] = el; });

    let externalRoots = [
        {
            id: 'ext:/tmp/docs',
            external: true,
            label: 'docs',
            description: '/tmp/docs',
            path: '/tmp/docs',
            accessible: true,
            children: [{ type: 'file', name: 'a.md', path: '/tmp/docs/a.md', extension: 'md', size: 120 }],
        },
        {
            id: 'ext:/mnt/remote/pi5plus4/docs',
            external: true,
            label: 'pi-docs',
            description: '/mnt/remote/pi5plus4/docs',
            path: '/mnt/remote/pi5plus4/docs',
            accessible: false,
            errorCode: 'ENODEV',
            children: [],
        },
    ];
    let filterMode = 'markdown';
    const opened = [];
    const removed = [];

    const controller = libraryModule.createLibraryController({
        document: doc,
        window: dom.window,
        elements,
        openPath: (p) => opened.push(p),
        persistencePort: {
            listDocumentLibrary: async () => ({
                success: true,
                roots: [{ id: 'notes', label: '用户笔记', description: '笔记', path: '/notes', children: [] }],
                externalRoots,
                filterMode,
            }),
            removeExternalLibraryRoot: async (rootPath) => {
                removed.push(rootPath);
                externalRoots = externalRoots.filter((r) => r.path !== rootPath);
                return {
                    success: true,
                    roots: [{ id: 'notes', label: '用户笔记', description: '笔记', path: '/notes', children: [] }],
                    externalRoots,
                    filterMode,
                };
            },
            setLibraryFilterMode: async (next) => {
                filterMode = next;
                return {
                    success: true,
                    roots: [{ id: 'notes', label: '用户笔记', description: '笔记', path: '/notes', children: [] }],
                    externalRoots,
                    filterMode,
                };
            },
        },
    });
    controller.bind();
    await controller.refresh();

    assert.ok(doc.body.textContent.includes('路径暂不可达'));
    elements['sidebar-tab-library'].click();
    assert.equal(elements['outline-panel'].dataset.sidebarTab, 'library');

    const fileBtn = doc.querySelector('.library-file[data-path="/tmp/docs/a.md"]');
    assert.ok(fileBtn);
    fileBtn.click();
    assert.deepEqual(opened, ['/tmp/docs/a.md']);
    assert.equal(elements['outline-panel'].dataset.sidebarTab, 'library');

    const removeBtn = doc.querySelector('.library-root-remove');
    assert.ok(removeBtn);
    removeBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(removed, ['/tmp/docs']);
    assert.equal(doc.querySelectorAll('.library-root--external').length, 1);

    controller.dispose();
});
