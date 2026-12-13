'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('fs-extra');

const fileAccess = require('../modules/scriptorium/fileAccess');
const externalLibrary = require('../modules/scriptorium/externalLibrary');
const libraryFileOps = require('../modules/scriptorium/libraryFileOps');

function createHarness(tmpDir) {
    const docsRoot = path.join(tmpDir, 'VDOCX');
    const boardsRoot = path.join(docsRoot, 'Boards');
    const notesRoot = path.join(tmpDir, 'Notemodules');
    const extRoot = path.join(tmpDir, 'ExternalNotes');
    const extCfg = path.join(tmpDir, 'Scriptorium', 'external-libraries.json');

    let recent = [];
    const trashed = [];
    const revealed = [];
    let nextSaveDialogResult = { canceled: true };
    let trashImpl = async (p) => {
        trashed.push(p);
        await fs.remove(p);
    };

    const fixedRoots = [
        { id: 'documents', path: docsRoot },
        { id: 'boards', path: boardsRoot },
        { id: 'notes', path: notesRoot },
    ];

    externalLibrary.configure({ filePath: extCfg });
    fileAccess.configure({
        libraryRoots: () => [
            ...fixedRoots.map((r) => r.path),
            ...externalLibrary.getRootPaths(),
        ],
        recentFiles: async () => recent,
    });

    libraryFileOps.configure({
        fixedRoots: () => fixedRoots,
        externalLibrary,
        fileAccess,
        fixedExtensions: new Set(['.vdocx', '.vpptx', '.txt', '.html', '.md', '.excalidraw']),
        dialog: {
            showSaveDialog: async () => nextSaveDialogResult,
        },
        shell: {
            trashItem: (p) => trashImpl(p),
            showItemInFolder: (p) => revealed.push(p),
        },
        ownerOf: () => null,
        rememberRecentFile: async (p) => {
            recent = [{ path: p, name: path.basename(p), openedAt: Date.now() }, ...recent.filter((x) => x.path !== p)];
        },
        updateRecentAfterRename: async (oldP, newP, isDir) => {
            recent = recent.map((item) => {
                if (item.path === oldP) return { ...item, path: newP, name: path.basename(newP) };
                if (isDir && item.path.startsWith(oldP + path.sep)) {
                    const nextP = path.join(newP, path.relative(oldP, item.path));
                    return { ...item, path: nextP, name: path.basename(nextP) };
                }
                return item;
            });
        },
        removeRecentByPrefix: async (targetP) => {
            recent = recent.filter((item) => item.path !== targetP && !item.path.startsWith(targetP + path.sep));
        },
    });

    return {
        docsRoot,
        boardsRoot,
        notesRoot,
        extRoot,
        setRecent: (list) => { recent = list; },
        getRecent: () => recent,
        getTrashed: () => trashed,
        getRevealed: () => revealed,
        setSaveDialog: (val) => { nextSaveDialogResult = val; },
        setTrashImpl: (fn) => { trashImpl = fn; },
    };
}

test('libraryFileOps: scanDir 遵循固定根 boards 过滤与外部目录筛选模式', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptorium-lfo-scan-'));
    try {
        const h = createHarness(tmpDir);
        await fs.ensureDir(h.boardsRoot);
        await fs.writeFile(path.join(h.boardsRoot, 'board.excalidraw'), '{}');
        await fs.writeFile(path.join(h.docsRoot, 'doc.md'), '# doc');
        await fs.ensureDir(path.join(h.extRoot, 'sub'));
        await fs.writeFile(path.join(h.extRoot, 'sub', 'a.md'), '# a');
        await fs.writeFile(path.join(h.extRoot, 'sub', 'raw.json'), '{}');
        await externalLibrary.addRoot(h.extRoot);

        const fixedRes = await libraryFileOps.scanDir({ dirPath: h.docsRoot, rootKind: 'fixed', rootId: 'documents' });
        assert.equal(fixedRes.accessible, true);
        assert.equal(fixedRes.children.some((e) => e.name.toLowerCase() === 'boards'), false);
        assert.equal(fixedRes.children.some((e) => e.name === 'doc.md'), true);

        const extMd = await libraryFileOps.scanDir({ dirPath: path.join(h.extRoot, 'sub'), rootKind: 'external' });
        assert.deepEqual(extMd.children.map((e) => e.name), ['a.md']);

        await fs.writeFile(path.join(h.extRoot, 'sub', 'note.txt'), 'hello');
        await fs.writeFile(path.join(h.extRoot, 'sub', 'debug.log'), 'ignored');
        const extCompact = await libraryFileOps.scanDir({ dirPath: path.join(h.extRoot, 'sub'), rootKind: 'external', filterMode: 'markdown' });
        assert.deepEqual(extCompact.children.map((e) => e.name).sort(), ['a.md', 'note.txt']);

        await externalLibrary.buildExternalLibraryRoots({ filterMode: 'all-docs' });
        const extAll = await libraryFileOps.scanDir({ dirPath: path.join(h.extRoot, 'sub'), rootKind: 'external' });
        assert.deepEqual(extAll.children.map((e) => e.name).sort(), ['a.md', 'note.txt', 'raw.json']);
    } finally {
        await fs.remove(tmpDir);
    }
});

test('libraryFileOps: 按目录档位校验扩展名新建、防重名与空文件/标题模板、嵌套 Boards 保护与符号链接拦截', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptorium-lfo-create-'));
    try {
        const h = createHarness(tmpDir);
        await fs.ensureDir(h.boardsRoot);
        await fs.ensureDir(h.notesRoot);
        await fs.ensureDir(h.extRoot);
        await externalLibrary.addRoot(h.extRoot);

        // 明确指定 .md 创建（写入 # 标题）
        const createdMd = await libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: '方案 v1.2.md' });
        assert.equal(createdMd.name, '方案 v1.2.md');
        assert.equal(await fs.readFile(createdMd.filePath, 'utf8'), '# 方案 v1.2\n\n');

        // 固定文库支持新建 .txt 与 .html（内容为空，绝不强行写东西）
        const createdTxt = await libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: '随记.txt' });
        assert.equal(createdTxt.name, '随记.txt');
        assert.equal(await fs.readFile(createdTxt.filePath, 'utf8'), '');
        const createdHtml = await libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: '空白页.html' });
        assert.equal(createdHtml.name, '空白页.html');
        assert.equal(await fs.readFile(createdHtml.filePath, 'utf8'), '');

        // 固定文库拒绝无扩展名、点开头、尾随点、二进制与未开放的代码/log 后缀
        await assert.rejects(() => libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: '无后缀' }), /请明确填写文件扩展名/);
        await assert.rejects(() => libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: '.md' }), /不能以 "\." 开头/);
        await assert.rejects(() => libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: 'bad.' }), /请明确填写文件扩展名/);
        await assert.rejects(() => libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: 'demo.pdf' }), /不支持新建/);
        await assert.rejects(() => libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: 'script.py' }), /更多类型/);

        // 外部目录「文档」档禁止新建 .yaml；切换至「更多类型」后可新建 .yaml/.py，但依然禁止 .log
        await assert.rejects(() => libraryFileOps.createFile({ parentDir: h.extRoot, fileName: 'cfg.yaml', filterMode: 'markdown' }), /更多类型/);
        const createdYaml = await libraryFileOps.createFile({ parentDir: h.extRoot, fileName: 'cfg.yaml', filterMode: 'all-docs' });
        assert.equal(createdYaml.name, 'cfg.yaml');
        assert.equal(await fs.readFile(createdYaml.filePath, 'utf8'), '');
        await assert.rejects(() => libraryFileOps.createFile({ parentDir: h.extRoot, fileName: 'trace.log', filterMode: 'all-docs' }), /不支持新建/);

        // 后端留空调用保留默认时间戳命名兜底
        const createdAuto = await libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: '' });
        assert.match(createdAuto.name, /^新建笔记-\d{4}\.md$/);

        // 同名拒绝覆盖
        await assert.rejects(() => libraryFileOps.createFile({ parentDir: h.notesRoot, fileName: '方案 v1.2.md' }), /已存在/);

        // 非法名拦截
        await assert.rejects(() => libraryFileOps.createDir({ parentDir: h.notesRoot, dirName: '../escape' }), /非法字符/);
        await assert.rejects(() => libraryFileOps.createDir({ parentDir: h.docsRoot, dirName: 'Boards' }), /保留目录/);

        // 根目录本身（包括嵌套在 VDOCX 下的 Boards）严禁重命名或删除
        await assert.rejects(() => libraryFileOps.renameItem({ oldPath: h.boardsRoot, newName: 'Other' }), /根目录/);
        await assert.rejects(() => libraryFileOps.trashItem({ targetPath: h.boardsRoot }), /根目录/);
        await assert.rejects(() => libraryFileOps.trashItem({ targetPath: h.extRoot }), /根目录/);

        // 符号链接逃逸到允许目录外应被 realpath 拦截
        const outsideDir = path.join(tmpDir, 'outside');
        await fs.ensureDir(outsideDir);
        await fs.writeFile(path.join(outsideDir, 'secret.md'), 'secret');
        const linkPath = path.join(h.notesRoot, 'escape-link');
        await fs.symlink(outsideDir, linkPath);
        await assert.rejects(() => libraryFileOps.renameItem({ oldPath: path.join(linkPath, 'secret.md'), newName: 'x.md' }), /符号链接越界/);
    } finally {
        await fs.remove(tmpDir);
    }
});

test('libraryFileOps: 重命名与移至回收站同步 recent 与 fileAccess，且回收站失败绝不硬删', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scriptorium-lfo-mut-'));
    try {
        const h = createHarness(tmpDir);
        await fs.ensureDir(h.notesRoot);
        await fs.ensureDir(h.extRoot);
        await externalLibrary.addRoot(h.extRoot);

        const mdFile = path.join(h.extRoot, 'draft.md');
        await fs.writeFile(mdFile, '# draft');
        h.setRecent([{ path: mdFile, name: 'draft.md', openedAt: 1 }]);

        // 在外部「文档」模式下把 .md 重命名为 .txt 仍可见（hiddenByFilter: false），改名为 .yaml 则标记隐藏
        const renamedTxt = await libraryFileOps.renameItem({ oldPath: mdFile, newName: 'draft.txt' });
        assert.equal(renamedTxt.hiddenByFilter, false);
        assert.equal(h.getRecent()[0].path, path.join(h.extRoot, 'draft.txt'));
        const renamed = await libraryFileOps.renameItem({ oldPath: renamedTxt.newPath, newName: 'draft.yaml' });
        assert.equal(renamed.hiddenByFilter, true);
        assert.equal(h.getRecent()[0].path, path.join(h.extRoot, 'draft.yaml'));

        // 若 trashItem 失败，绝不物理删除原文件
        h.setTrashImpl(async () => { throw new Error('EXDEV unsupported on sshfs'); });
        await assert.rejects(() => libraryFileOps.trashItem({ targetPath: renamed.newPath }), /未能移至系统回收站/);
        assert.equal(await fs.pathExists(renamed.newPath), true);

        // 恢复正常回收站后，删除同步清理 recent 与 fileAccess 授权
        h.setTrashImpl(async (p) => { await fs.remove(p); });
        fileAccess.grant(renamed.newPath);
        await libraryFileOps.trashItem({ targetPath: renamed.newPath });
        assert.equal(await fs.pathExists(renamed.newPath), false);
        assert.equal(h.getRecent().length, 0);
    } finally {
        await fs.remove(tmpDir);
    }
});

