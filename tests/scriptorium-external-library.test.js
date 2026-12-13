'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('fs-extra');
const { JSDOM } = require('jsdom');

const externalLibrary = require('../modules/scriptorium/externalLibrary');
const fileAccess = require('../modules/scriptorium/fileAccess');
const dropOpen = require('../modules/scriptorium/dropOpen');
const libraryModule = require('../ScriptoriumModules/scriptorium-library');

test('externalLibrary 支持持久化、筛选切换、移除保留在读文件授权以及同前缀熔断', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptorium-extlib-'));
    try {
        const cfgFile = path.join(tmpDir, 'Scriptorium', 'external-library-roots.json');
        const extDir = path.join(tmpDir, 'notes');
        await fs.ensureDir(path.join(extDir, 'sub'));
        await fs.writeFile(path.join(extDir, 'README.md'), '# 目录说明', 'utf8');
        await fs.writeFile(path.join(extDir, 'plain.txt'), '普通文本', 'utf8');
        await fs.writeFile(path.join(extDir, 'sub', 'data.json'), '{"a":1}', 'utf8');
        await fs.writeFile(path.join(extDir, 'sub', 'script.py'), 'print(1)', 'utf8');
        await fs.writeFile(path.join(extDir, 'sub', 'app.log'), 'debug log', 'utf8');

        externalLibrary.configure({ filePath: cfgFile });
        fileAccess.configure({
            libraryRoots: () => externalLibrary.getRootPaths(),
            recentFiles: async () => [],
        });

        const added = await externalLibrary.addRoot(extDir);
        assert.equal(added.added, true);
        assert.equal(added.firstFilePath, path.join(extDir, 'README.md'));
        assert.equal(await fileAccess.allowed(path.join(extDir, 'README.md')), true);

        // 默认「文档」筛选（markdown 枚举）包含 .md 与 .txt，不含 .json/.py/.log
        const mdSnap = await externalLibrary.buildExternalLibraryRoots();
        assert.equal(mdSnap.filterMode, 'markdown');
        assert.equal(mdSnap.externalRoots.length, 1);
        assert.deepEqual(
            mdSnap.externalRoots[0].children.map((c) => c.name).sort(),
            ['README.md', 'plain.txt']
        );

        // 切换「更多类型的文档」（all-docs 枚举）后可见 sub/data.json 与 sub/script.py，但仍过滤 sub/app.log
        const allSnap = await externalLibrary.buildExternalLibraryRoots({ filterMode: 'all-docs' });
        const subDir = allSnap.externalRoots[0].children.find((c) => c.type === 'directory' && c.name === 'sub');
        assert.ok(subDir);
        assert.deepEqual(subDir.children.map((c) => c.name).sort(), ['data.json', 'script.py']);

        // 重置加载验证磁盘持久化
        externalLibrary.configure({ filePath: cfgFile });
        const reloaded = await externalLibrary.ensureLoaded();
        assert.equal(reloaded.roots.length, 1);
        assert.equal(reloaded.roots[0].path, extDir);

        // 移除目录时若传入 activeFilePath，应保留正在阅读文件的权限
        const activeFile = path.join(extDir, 'README.md');
        const removed = await externalLibrary.removeRoot(extDir, { activeFilePath: activeFile });
        assert.equal(removed.removed, true);
        assert.equal(await fileAccess.allowed(activeFile), true);
        assert.equal(await fileAccess.allowed(path.join(extDir, 'sub', 'data.json')), false);

        // 同远端挂载前缀熔断测试：第一个离线报错后，第二个同前缀直接跳过 readdir
        externalLibrary.configure({ filePath: path.join(tmpDir, 'Scriptorium', 'ext-fuse.json') });
        await externalLibrary.ensureLoaded();
        // 直接往配置里写入两个 /mnt/remote/pi5plus4 路径模拟远端挂载
        const origReaddir = fs.readdir;
        const readdirCalls = [];
        fs.readdir = async (dir, ...args) => {
            if (String(dir).startsWith('/mnt/remote/pi5plus4')) {
                readdirCalls.push(dir);
                const err = new Error('No such device');
                err.code = 'ENODEV';
                throw err;
            }
            return origReaddir(dir, ...args);
        };
        try {
            await fs.ensureDir(path.join(tmpDir, 'Scriptorium'));
            await fs.writeJson(path.join(tmpDir, 'Scriptorium', 'ext-fuse.json'), {
                filterMode: 'markdown',
                roots: [
                    { path: '/mnt/remote/pi5plus4/a', label: 'A' },
                    { path: '/mnt/remote/pi5plus4/b', label: 'B' },
                ],
            });
            externalLibrary.configure({ filePath: path.join(tmpDir, 'Scriptorium', 'ext-fuse.json') });
            const fuseSnap = await externalLibrary.buildExternalLibraryRoots();
            assert.equal(fuseSnap.externalRoots.length, 2);
            assert.equal(fuseSnap.externalRoots[0].accessible, false);
            assert.equal(fuseSnap.externalRoots[1].accessible, false);
            assert.equal(readdirCalls.length, 1);
        } finally {
            fs.readdir = origReaddir;
        }
    } finally {
        await fs.remove(tmpDir);
    }
});

test('dropOpen 拖入文件夹自动挂载外部目录并打开默认文档', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptorium-dropdir-'));
    try {
        const dropDir = path.join(tmpDir, 'dropped');
        await fs.ensureDir(dropDir);
        await fs.writeFile(path.join(dropDir, 'intro.md'), '# hello', 'utf8');
        externalLibrary.configure({ filePath: path.join(tmpDir, 'ext.json') });

        const sent = [];
        const sender = {
            isDestroyed: () => false,
            send: (ch, val) => sent.push({ ch, val }),
        };
        const res = await dropOpen.dispatch(
            { paths: [dropDir] },
            { onDropDirectory: (dir) => externalLibrary.addRoot(dir), importable: () => false },
            sender
        );
        assert.equal(res.ok, true);
        assert.equal(res.externalLibraryUpdated, true);
        assert.equal(res.fromDrop, true);
        assert.equal(res.firstFilePath, path.join(dropDir, 'intro.md'));
        assert.deepEqual(sent, [{ ch: 'docx:open-path-request', val: path.join(dropDir, 'intro.md') }]);
    } finally {
        await fs.remove(tmpDir);
    }
});

test('ScriptoriumLibrary 渲染外部目录、离线卡片、筛选切换与行内移除', async () => {
    const dom = new JSDOM(`<!doctype html><html><body>
        <button id="library-filter-btn" aria-pressed="true">仅 MD</button>
        <button id="library-add-btn"></button>
        <button id="library-refresh-btn"></button>
        <div id="document-library-tree"></div>
    </body></html>`);
    const { window } = dom;
    const { document } = window;
    const elements = {
        'library-filter-btn': document.getElementById('library-filter-btn'),
        'library-add-btn': document.getElementById('library-add-btn'),
        'library-refresh-btn': document.getElementById('library-refresh-btn'),
        'document-library-tree': document.getElementById('document-library-tree'),
    };
    const calls = [];
    const baseSnapshot = {
        success: true,
        filterMode: 'markdown',
        roots: [
            { id: 'notes', label: '用户笔记', description: '笔记', path: '/notes', children: [] },
        ],
        externalRoots: [
            {
                id: 'external-1',
                label: '外挂库',
                description: '/ext/a',
                path: '/ext/a',
                external: true,
                accessible: true,
                children: [{ type: 'file', name: 'note.md', path: '/ext/a/note.md', extension: 'md', size: 120 }],
            },
            {
                id: 'external-2',
                label: '远端离线',
                description: '/mnt/remote/pi5plus4/docs · 暂不可达',
                path: '/mnt/remote/pi5plus4/docs',
                external: true,
                accessible: false,
                children: [],
            },
        ],
    };
    const controller = libraryModule.createLibraryController({
        document,
        elements,
        openPath: (p) => calls.push(['open', p]),
        documentPort: { status: () => ({ currentPath: '/ext/a/note.md' }) },
        persistencePort: {
            listDocumentLibrary: async () => baseSnapshot,
            addExternalLibraryRoot: async () => baseSnapshot,
            removeExternalLibraryRoot: async (rootPath, activeFilePath) => {
                calls.push(['remove', rootPath, activeFilePath]);
                return { ...baseSnapshot, externalRoots: [] };
            },
            setLibraryFilterMode: async (mode) => {
                calls.push(['filter', mode]);
                return { ...baseSnapshot, filterMode: mode };
            },
        },
    });
    controller.bind();
    await controller.refresh();

    assert.equal(document.querySelectorAll('.library-root--external').length, 2);
    assert.equal(document.querySelectorAll('.library-root--offline').length, 1);
    assert.equal(document.querySelector('.library-file.is-active')?.dataset.path, '/ext/a/note.md');

    // 点击行内移除按钮应携带 activeFilePath
    document.querySelector('.library-root-remove').click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls[0], ['remove', '/ext/a', '/ext/a/note.md']);

    // 点击筛选切换
    elements['library-filter-btn'].click();
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(calls[1], ['filter', 'all-docs']);
    assert.equal(elements['library-filter-btn'].textContent, '更多类型');
    controller.dispose();
});

test('externalLibrary 并发调用 ensureLoaded 时共享同一加载 Promise 且支持旧配置回退迁移', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptorium-extlib-race-'));
    try {
        const cfgFile = path.join(tmpDir, 'Scriptorium', 'external-libraries.json');
        const legacyFile = path.join(tmpDir, 'Scriptorium', 'external-library-roots.json');
        const extDir = path.join(tmpDir, 'notes');
        await fs.ensureDir(path.dirname(legacyFile));
        await fs.ensureDir(extDir);
        await fs.writeFile(path.join(extDir, 'doc.md'), '# hello', 'utf8');
        await fs.writeJson(legacyFile, {
            format: 'vcp-scriptorium-external-library',
            version: 1,
            filterMode: 'markdown',
            roots: [{ path: extDir, label: 'notes' }],
        });

        externalLibrary.configure({ filePath: cfgFile, legacyFilePath: legacyFile });
        void externalLibrary.ensureLoaded();
        const snap = await externalLibrary.buildExternalLibraryRoots();
        assert.equal(snap.externalRoots.length, 1);
        assert.equal(snap.externalRoots[0].path, extDir);
        assert.equal(snap.externalRoots[0].children.length, 1);

        // 移除目录写空新配置文件后，不再回退读取旧配置文件
        await externalLibrary.removeRoot(extDir);
        externalLibrary.configure({ filePath: cfgFile, legacyFilePath: legacyFile });
        const afterRemove = await externalLibrary.buildExternalLibraryRoots();
        assert.equal(afterRemove.externalRoots.length, 0);
    } finally {
        await fs.remove(tmpDir);
    }
});
