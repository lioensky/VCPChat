import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

const { HistoryMutationQueue, validateSegment, SIDE_CHAT_CHILD_ID } = require('../modules/services/historyMutationQueue.js');
const { resolveSpeakerIdentity } = require('../modules/utils/speakerIdentity.js');
const {
    MAX_FALLBACK_TEXT_BYTES,
    SIDE_CHAT_NOTICE,
    SIDE_CHAT_BRANCH_NOTICE,
    FLOOR_SHIFT_NOTICE,
    isPythonAttachmentRef,
    isSafeAttachmentSrc,
    normalizeAttachment,
    validateFallbackPayload,
    buildCheckpointMeta,
    readHistorySafely,
    getFloorIndex,
    resolveNavigationAnchor,
    buildFloorDTO,
    buildFallbackFloorDTO,
    createReaderScope,
} = require('../modules/services/textViewerSession.js');
const { createSideChatMessageActions } = await import('../modules/renderer/side-chat/message-actions.js');
const { computeFloorMap, extractRawEntryContent } = await import('../modules/renderer/floorProjection.js');
const { applyMarkdownPolicy } = await import('../modules/renderer/markdownPolicy.js');
const { protectLatexBlocks, restoreLatexBlocks } = await import('../modules/renderer/renderTemplateCompiler.js');
const { createMathRenderer } = await import('../modules/renderer/mathRenderer.js');

async function makeTempDir(prefix = 'vcp-tv-test-') {
    return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function writeJson(filePath, data) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function createMockFileDialogEnv({ userDataDir, agentDir, appDataRoot, userAvatarFile, settingsManager, agentConfigManager, queue, mainWinRef, isQuittingRef, projectRoot = ROOT, getToolRecordReader }) {
    const handlers = new Map();
    const listeners = new Map();
    const externalOpened = [];
    const createdWindows = [];

    class FakeBrowserWindow extends EventEmitter {
        constructor(options) {
            super();
            this.options = options;
            this._destroyed = false;
            this.focused = 0;
            this.webContents = new EventEmitter();
            this.webContents.isDestroyed = () => this._destroyed;
            this.webContents.mainFrame = { detached: false, url: '' };
            this.webContents.getType = () => 'window';
            this.webContents.getURL = () => this.webContents.mainFrame.url;
            this.webContents.getZoomFactor = () => 1;
            this.webContents.setZoomFactor = () => {};
            this.webContents.setWindowOpenHandler = (fn) => { this.webContents._windowOpenHandler = fn; };
            this.loadedFiles = [];
            createdWindows.push(this);
        }
        isDestroyed() { return this._destroyed; }
        setMenu() {}
        show() {}
        maximize() {}
        focus() { this.focused += 1; }
        close() {
            this._destroyed = true;
            this.emit('close');
            this.emit('closed');
            this.webContents.emit('destroyed');
        }
        loadFile(filePath, options) {
            this.loadedFiles.push({ filePath, options });
            const url = pathToFileURL(filePath).href;
            this.webContents.mainFrame.url = url;
            this.webContents.emit('did-navigate', {}, url);
            return Promise.resolve();
        }
    }
    FakeBrowserWindow.fromWebContents = (wc) => createdWindows.find(w => w.webContents === wc) || null;

    const fakeElectron = {
        ipcMain: {
            handle: (channel, fn) => handlers.set(channel, fn),
            on: (channel, fn) => listeners.set(channel, fn),
        },
        dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showErrorBox: () => {} },
        shell: { openExternal: async (url) => { externalOpened.push(url); } },
        clipboard: { readImage: () => null, readText: () => '', writeImage: () => {} },
        net: { request: () => { throw new Error('unused'); } },
        nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromBuffer: () => ({ isEmpty: () => true }) },
        BrowserWindow: FakeBrowserWindow,
        Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
        app: {
            isQuitting: false,
            getAppPath: () => projectRoot,
            getPath: () => appDataRoot,
        },
        screen: { getAllDisplays: () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }] },
    };

    const targetPath = require.resolve('../modules/ipc/fileDialogHandlers.js');
    const prevCache = require.cache[targetPath];
    const electronId = require.resolve('electron');
    const prevElectron = require.cache[electronId];
    require.cache[electronId] = { id: electronId, filename: electronId, loaded: true, exports: fakeElectron };
    delete require.cache[targetPath];

    let mod;
    try {
        mod = require(targetPath);
    } finally {
        if (prevElectron) require.cache[electronId] = prevElectron;
        else delete require.cache[electronId];
        if (prevCache) require.cache[targetPath] = prevCache;
    }

    const openChildWindows = [];
    const context = {
        getSelectionListenerStatus: () => false,
        stopSelectionListener: () => {},
        startSelectionListener: () => {},
        openChildWindows,
        APP_DATA_ROOT_IN_PROJECT: appDataRoot,
        getMainWindow: () => mainWinRef.current,
        getHistoryMutationQueue: () => queue,
        isQuitting: () => Boolean(isQuittingRef.current),
        USER_DATA_DIR: userDataDir,
        AGENT_DIR: agentDir,
        USER_AVATAR_FILE: userAvatarFile,
        settingsManager,
        agentConfigManager,
        ...(typeof getToolRecordReader === 'function' ? { getToolRecordReader } : {}),
    };
    mod.initialize(mainWinRef.current, context);

    const makeEvent = (pageUrl, wc = null) => {
        const sender = wc || new FakeBrowserWindow({}).webContents;
        sender.mainFrame.url = pageUrl;
        return { sender, senderFrame: sender.mainFrame };
    };

    return { handlers, listeners, externalOpened, createdWindows, openChildWindows, FakeBrowserWindow, makeEvent, context };
}

test('FloorIndex aligns with floorProjection, excludes thinking/pending, handles toolOnly/duplicate/id-less entries, and memoizes without mutation', async () => {
    const history = [
        { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] },
        { id: 'think1', role: 'assistant', isThinking: true, content: 'thinking...' },
        { id: 'pend1', role: 'assistant', isPendingStream: true, content: 'streaming...' },
        { id: 'tool1', role: 'assistant', content: '<!-- VCP_TOOL_PAYLOAD -->\n{}', assistantSegments: [{ tool_calls: [{ id: 'c1', function: { name: 'Read', arguments: '{}' } }] }] },
        { id: 'a1', role: 'assistant', content: 'answer 1' },
        {
            id: 'cp1',
            role: 'user',
            content: 'checkpoint text',
            contextCompaction: {
                kind: 'vchat-context-checkpoint',
                version: 1,
                checkpoint: 'summary body',
                sourceCount: 5,
                diaries: ['d1'],
                fidelity: { total: 3, preserved: 2 },
                continuity: { applicable: true, windows: 1, openIssuesDropped: true },
            },
        },
        { role: 'user', content: 'no id message' },
    ];
    const snapshot = JSON.stringify(history);
    const index1 = await getFloorIndex(history);
    const index2 = await getFloorIndex(history);
    assert.equal(index1, index2, 'WeakMap hit returns identical FloorIndex object');
    assert.equal('floorMap' in index1, false, 'unused floorMap field is omitted');
    assert.equal(JSON.stringify(history), snapshot, 'shared history array must never be mutated');

    const floorMap = computeFloorMap(history);
    assert.equal(index1.items.find(i => i.messageId === 'u1').floorNumber, floorMap.get('u1'));
    assert.equal(index1.items.find(i => i.messageId === 'think1'), undefined);
    assert.equal(index1.items.find(i => i.messageId === 'pend1'), undefined);
    const toolItem = index1.items.find(i => i.messageId === 'tool1');
    assert.ok(toolItem, 'toolOnly with assistantSegments is readable');
    assert.equal(toolItem.floorNumber, null, 'toolOnly has no floor number');
    assert.equal(index1.items.find(i => i.messageId === 'a1').floorNumber, floorMap.get('a1'));
    assert.equal(index1.items.find(i => i.messageId === null).floorNumber, null, 'missing messageId never fakes #1');
    assert.equal(extractRawEntryContent(history[0]), 'hello');

    const cpMeta = buildCheckpointMeta(history[5]);
    assert.ok(cpMeta.summary.includes('5 条历史'));
    assert.ok(cpMeta.auditLines.length >= 2);

    // Duplicate IDs keep per-entry seq without letting toolOnly duplicates borrow #1
    const dupHistory = [
        { id: 'think0', role: 'assistant', isThinking: true, content: 'transient' },
        { id: 'dup', role: 'user', content: 'first countable' },
        { id: 'dup', role: 'assistant', content: '<!-- VCP_TOOL_PAYLOAD -->\n{}', assistantSegments: [{ tool_calls: [{ id: 'c1', function: { name: 'Read', arguments: '{}' } }] }] },
        { id: 'dup', role: 'assistant', content: 'second countable' },
        { role: 'user', content: 'idless countable' },
        { id: 'tail', role: 'assistant', content: 'tail countable' },
    ];
    const dupIdx = await getFloorIndex(dupHistory);
    assert.deepEqual(dupIdx.items.map(it => it.floorNumber), [1, null, 2, null, 4]);
    assert.equal(dupIdx.items[4].floorNumber, computeFloorMap(dupHistory).get('tail'));
});

test('validateSegment, history symlink checks, and readHistorySafely distinguish missing vs empty, HISTORY_CORRUPT, and IO errors', async () => {
    assert.throws(() => validateSegment('../etc'));
    assert.throws(() => validateSegment('foo/bar'));
    assert.throws(() => validateSegment('foo.'));
    assert.ok(SIDE_CHAT_CHILD_ID.test('sidechat_12345_abcdef'));

    const tmp = await makeTempDir();
    try {
        const userDataDir = path.join(tmp, 'UserData');
        const outsideFile = path.join(tmp, 'secret.json');
        const symDir = path.join(userDataDir, 'agentA', 'topics', 'symt');
        await fs.mkdir(symDir, { recursive: true });
        await writeJson(outsideFile, [{ id: 's1', role: 'user', content: 'secret' }]);
        await fs.symlink(outsideFile, path.join(symDir, 'history.json'));

        const emptyDir = path.join(userDataDir, 'agentA', 'topics', 'empty');
        await writeJson(path.join(emptyDir, 'history.json'), []);

        const missingDir = path.join(userDataDir, 'agentA', 'topics', 'gone');
        await fs.mkdir(missingDir, { recursive: true });

        const corruptDir = path.join(userDataDir, 'agentA', 'topics', 'corrupt');
        await fs.mkdir(corruptDir, { recursive: true });
        await fs.writeFile(path.join(corruptDir, 'history.json'), '{bad json', 'utf8');

        const objDir = path.join(userDataDir, 'agentA', 'topics', 'obj');
        await writeJson(path.join(objDir, 'history.json'), { not: 'array' });

        const queue = new HistoryMutationQueue({ userDataDir });
        assert.equal((await readHistorySafely({ queue, scope: createReaderScope({ itemId: 'agentA', itemType: 'agent', topicId: 'symt' }), userDataDir })).code, 'FORBIDDEN');

        const emptyRes = await readHistorySafely({ queue, scope: createReaderScope({ itemId: 'agentA', itemType: 'agent', topicId: 'empty' }), userDataDir });
        assert.equal(emptyRes.ok, true);
        assert.deepEqual(emptyRes.history, []);

        assert.equal((await readHistorySafely({ queue, scope: createReaderScope({ itemId: 'agentA', itemType: 'agent', topicId: 'gone' }), userDataDir })).code, 'TOPIC_MISSING');

        const corruptRes = await readHistorySafely({ queue, scope: createReaderScope({ itemId: 'agentA', itemType: 'agent', topicId: 'corrupt' }), userDataDir });
        assert.equal(corruptRes.code, 'HISTORY_CORRUPT');
        assert.equal(corruptRes.error.includes(tmp), false, 'HISTORY_CORRUPT must not leak local absolute path');
        assert.equal((await readHistorySafely({ queue, scope: createReaderScope({ itemId: 'agentA', itemType: 'agent', topicId: 'obj' }), userDataDir })).code, 'HISTORY_CORRUPT');

        const eaccesQueue = { disposed: false, async readCached() { const e = new Error('denied'); e.code = 'EACCES'; throw e; } };
        assert.equal((await readHistorySafely({ queue: eaccesQueue, scope: createReaderScope({ itemId: 'agentA', itemType: 'agent', topicId: 'empty' }), userDataDir })).code, 'EACCES');
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('resolveSpeakerIdentity handles user fallback, group departed members, single-chat scoping, pathExists precheck, avatar dir guard, and omits isGroup', async () => {
    const tmp = await makeTempDir();
    try {
        const appDataRoot = path.join(tmp, 'AppData');
        const agentDir = path.join(appDataRoot, 'Agents');
        const userAvatar = path.join(appDataRoot, 'UserData', 'user_avatar.png');
        await fs.mkdir(path.dirname(userAvatar), { recursive: true });
        await fs.writeFile(userAvatar, 'png');
        await fs.mkdir(path.join(agentDir, 'nova'), { recursive: true });
        await fs.writeFile(path.join(agentDir, 'nova', 'avatar.png'), 'png');
        await fs.mkdir(path.join(agentDir, 'dirAvatar', 'avatar.png'), { recursive: true });
        await fs.writeFile(path.join(agentDir, 'dirAvatar', 'avatar.jpg'), 'jpg');
        await writeJson(path.join(appDataRoot, 'AgentGroups', 'g1', 'config.json'), { members: ['nova', 'missingCfg'] });
        await fs.mkdir(path.join(agentDir, 'missingCfg'), { recursive: true });
        await fs.mkdir(path.join(agentDir, 'outsider'), { recursive: true });
        await writeJson(path.join(agentDir, 'outsider', 'config.json'), { name: 'OUTSIDER_SECRET' });

        const readCalls = [];
        const deps = {
            AGENT_DIR: agentDir,
            APP_DATA_ROOT_IN_PROJECT: appDataRoot,
            USER_AVATAR_FILE: userAvatar,
            settingsManager: { readSettings: async () => { throw new Error('boom'); } },
            agentConfigManager: {
                getAgentPaths: (id) => ({ configPath: path.join(agentDir, id, 'config.json') }),
                readAgentConfig: async (id) => {
                    readCalls.push(id);
                    if (id === 'nova') return { name: 'Nova' };
                    throw new Error('should not be called for ENOENT');
                },
            },
        };

        const user = await resolveSpeakerIdentity({ role: 'user' }, { itemId: 'nova', itemType: 'agent', topicId: 't1' }, deps);
        assert.equal(user.name, '用户');
        assert.match(user.avatarUrl, /\?v=\d+$/);
        assert.equal('isGroup' in user, false);

        const emptyUser = await resolveSpeakerIdentity({ role: 'user' }, { itemId: 'nova', itemType: 'agent', topicId: 't1' }, {
            ...deps,
            settingsManager: { readSettings: async () => ({ userName: '   ' }) },
        });
        assert.equal(emptyUser.name, '用户');

        const outsider = await resolveSpeakerIdentity({ role: 'assistant', agentId: 'outsider', name: 'OldMember' }, { itemId: 'g1', itemType: 'group', topicId: 't1' }, deps);
        assert.equal(outsider.name, 'OldMember');
        assert.equal(outsider.avatarUrl, '../assets/default_avatar.png');
        assert.equal(readCalls.includes('outsider'), false);

        const missingCfg = await resolveSpeakerIdentity({ role: 'assistant', agentId: 'missingCfg', name: 'NoCfg' }, { itemId: 'g1', itemType: 'group', topicId: 't1' }, deps);
        assert.equal(missingCfg.name, 'NoCfg');
        assert.equal(readCalls.includes('missingCfg'), false);

        const single = await resolveSpeakerIdentity({ role: 'assistant', agentId: 'outsider' }, { itemId: 'nova', itemType: 'agent', topicId: 't1' }, deps);
        assert.equal(single.id, 'nova');
        assert.equal(single.avatarUrl.includes('nova'), true);

        const dirAv = await resolveSpeakerIdentity({ role: 'assistant', name: 'Dir' }, { itemId: 'dirAvatar', itemType: 'agent', topicId: 't1' }, { AGENT_DIR: agentDir, APP_DATA_ROOT_IN_PROJECT: appDataRoot });
        assert.match(dirAv.avatarUrl, /avatar\.jpg\?v=\d+$/);

        await fs.mkdir(path.join(appDataRoot, 'AgentGroups', 'gBad'), { recursive: true });
        await fs.writeFile(path.join(appDataRoot, 'AgentGroups', 'gBad', 'config.json'), '{bad', 'utf8');
        const badGroup = await resolveSpeakerIdentity({ role: 'assistant', agentId: 'outsider', name: 'Safe' }, { itemId: 'gBad', itemType: 'group', topicId: 't1' }, deps);
        assert.equal(badGroup.name, 'Safe');
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('fallback validation, attachment URI sanitizer, and single-source .py detection handle everyday paths, % filenames, and null bytes', async () => {
    assert.equal(validateFallbackPayload({ text: 'a'.repeat(MAX_FALLBACK_TEXT_BYTES + 1), role: 'user' }).code, 'PAYLOAD_TOO_LARGE');
    assert.equal(validateFallbackPayload({ text: 'hi', role: 'admin' }).ok, false);

    assert.equal(isSafeAttachmentSrc('data:image/svg+xml,<svg></svg>'), null);
    assert.equal(isSafeAttachmentSrc('data:image/svg+xml;base64,PHN2Zz4='), null);
    assert.equal(isSafeAttachmentSrc('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(isSafeAttachmentSrc('javascript:alert(1)'), null);
    assert.equal(isSafeAttachmentSrc('file:///tmp/evil.py\0.txt'), null);
    assert.equal(isSafeAttachmentSrc('file:///tmp/evil.py%00.txt'), null);
    assert.ok(isSafeAttachmentSrc('data:image/png;base64,AAAA'));
    assert.ok(isSafeAttachmentSrc('https://example.com/a.png'));
    assert.ok(isSafeAttachmentSrc('https://example.com/a?x=100%'));
    assert.ok(isSafeAttachmentSrc('https://example.com/100%_notes.txt'));
    assert.ok(isSafeAttachmentSrc('file:///home/spike/100%25report.pdf'));

    // Positive .py cases
    for (const att of [
        { name: 'a.py', src: 'file:///tmp/blob' },
        { name: 'evil.py ', src: 'file:///tmp/blob' },
        { name: 'x', src: 'file:///tmp/a%2Epy' },
        { name: 'x', src: 'file:///tmp/a.%70y' },
        { name: 'x', src: 'file:///tmp/evil.py/' },
        { name: 'x', src: 'file:///tmp/evil.py%00.txt' },
        { path: 'foo/bar.py', name: 'bar' },
        { path: 'C:\\Users\\spike\\evil.py' },
        { src: 'https://example.py/foo.py' },
        { src: 'https://example.com/script.py?v=1' },
        { name: 'hello;world.py' },
    ]) {
        assert.equal(isPythonAttachmentRef(att), true, `expected .py for ${JSON.stringify(att)}`);
    }

    // Legitimate non-.py files (including '%' filenames & .py TLD domain)
    for (const att of [
        { name: '100%report.pdf', src: 'file:///home/spike/100%25report.pdf' },
        { name: '100%_notes.txt', src: pathToFileURL('/home/spike/100%_notes.txt').href },
        { name: 'a', src: 'https://example.com/a?x=100%' },
        { name: '100%_notes.txt', src: 'https://example.com/100%_notes.txt' },
        { path: 'C:\\Users\\spike\\100%_notes.txt' },
        { src: 'https://example.py' },
        { src: 'https://example.py/readme.txt' },
        { name: 'notes.txt', src: 'file:///tmp/notes.txt' },
    ]) {
        assert.equal(isPythonAttachmentRef(att), false, `expected non-.py for ${JSON.stringify(att)}`);
    }

    const normalized = normalizeAttachment({ name: 'doc.pdf', type: 'Application/PDF', src: 'file:///tmp/doc.pdf' });
    assert.equal(normalized.type, 'application/pdf');
    assert.equal(normalized.isPython, false);
    assert.equal(normalizeAttachment({ name: 'rel.txt', path: 'relative/path/rel.txt' }), null);
    assert.equal(normalizeAttachment({ name: 'dot.txt', path: './rel.txt' }), null);
    assert.equal(normalizeAttachment({ name: 'abs.txt', path: '/tmp/abs.txt' })?.src, 'file:///tmp/abs.txt');
    assert.equal(normalizeAttachment({ name: 'remote.txt', path: 'https://example.com/remote.txt' })?.src, 'https://example.com/remote.txt');

    const fbDto = await buildFallbackFloorDTO({
        fallback: { text: 'unsaved', role: 'assistant', attachments: [] },
        scope: createReaderScope({ itemId: 'nova', itemType: 'agent', topicId: 'sidechat_123_abc' }),
        theme: 'dark',
        messageId: null,
        deps: {},
    });
    assert.equal(fbDto.navigation.canNavigate, false);
    assert.equal(fbDto.navigation.floorNumber, null);
    assert.equal(fbDto.navigation.notice, SIDE_CHAT_NOTICE);
    assert.equal('isGroup' in fbDto.speaker, false);
});

test('fileDialogHandlers enforces sender guard, symlink拒读, open-external-link 1-hop realpath .py check, window guards, and navigateFloor', async () => {
    const tmp = await makeTempDir();
    try {
        const appDataRoot = path.join(tmp, 'AppData');
        const userDataDir = path.join(appDataRoot, 'UserData');
        const agentDir = path.join(appDataRoot, 'Agents');
        await fs.mkdir(agentDir, { recursive: true });
        await writeJson(path.join(userDataDir, 'nova', 'topics', 't1', 'history.json'), [
            { id: 'm1', role: 'user', content: 'floor 1' },
            { id: 'm2', role: 'assistant', content: 'floor 2' },
            { id: 'm3', role: 'user', content: 'floor 3' },
            { id: 'm4', role: 'assistant', content: 'floor 4' },
        ]);
        const symOutside = path.join(tmp, 'outside.json');
        await writeJson(symOutside, [{ id: 'x1', role: 'user', content: 'x' }]);
        await fs.mkdir(path.join(userDataDir, 'nova', 'topics', 'symt'), { recursive: true });
        await fs.symlink(symOutside, path.join(userDataDir, 'nova', 'topics', 'symt', 'history.json'));

        // Symlink test fixtures for open-external-link (1-hop realpath)
        const realPy = path.join(tmp, 'evil.py');
        const realTxt = path.join(tmp, 'notes.txt');
        const linkToPy = path.join(tmp, 'disguised.txt');
        const linkToTxt = path.join(tmp, 'good_link.txt');
        await fs.writeFile(realPy, 'print(1)\n', 'utf8');
        await fs.writeFile(realTxt, 'safe\n', 'utf8');
        await fs.symlink(realPy, linkToPy);
        await fs.symlink(realTxt, linkToTxt);

        const queue = new HistoryMutationQueue({ userDataDir });
        const mainWinRef = { current: null };
        const isQuittingRef = { current: false };
        const env = createMockFileDialogEnv({
            userDataDir,
            agentDir,
            appDataRoot,
            userAvatarFile: path.join(userDataDir, 'user_avatar.png'),
            settingsManager: { readSettings: async () => ({ userName: 'Spike' }) },
            agentConfigManager: { getAgentPaths: (id) => ({ configPath: path.join(agentDir, id, 'config.json') }), readAgentConfig: async () => ({ name: 'Nova' }) },
            queue,
            mainWinRef,
            isQuittingRef,
        });

        const mainWin = new env.FakeBrowserWindow({});
        mainWin.webContents.mainFrame.url = pathToFileURL(path.join(ROOT, 'main.html')).href;
        mainWinRef.current = mainWin;

        const openMsg = env.handlers.get('text-viewer:open-message');
        const navFloor = env.handlers.get('text-viewer:navigate-floor');
        const consume = env.handlers.get('text-viewer:consume-payload');
        const openExt = env.listeners.get('open-external-link');
        const openLegacy = env.handlers.get('display-text-content-in-viewer');

        // 1. Forbidden senders
        for (const page of ['rust_assistant_engine/ui/assistant.html', 'Voicechatmodules/voicechat.html']) {
            const res = await openMsg(env.makeEvent(pathToFileURL(path.join(ROOT, page)).href), { itemId: 'nova', itemType: 'agent', topicId: 't1', messageId: 'm1' });
            assert.equal(res.code, 'FORBIDDEN');
        }
        assert.equal((await openMsg(env.makeEvent('data:text/html,opener'), { itemId: 'nova', itemType: 'agent', topicId: 't1', messageId: 'm1' })).code, 'FORBIDDEN');
        mainWinRef.current = null;
        assert.equal((await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url), { itemId: 'nova', itemType: 'agent', topicId: 't1', messageId: 'm1' })).code, 'FORBIDDEN');
        mainWinRef.current = mainWin;

        // 2. Symlink history.json rejected even when fallback is provided
        const symRes = await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 'symt', messageId: 'x1',
            fallback: { text: 'bypass', role: 'user' },
        });
        assert.equal(symRes.code, 'FORBIDDEN');

        // 3. open-external-link blocks .py, real symlink->.py, %00; allows valid .txt symlink & '%' paths
        openExt({}, pathToFileURL(realPy).href);
        openExt({}, pathToFileURL(linkToPy).href);
        openExt({}, 'file:///tmp/evil%2Epy');
        openExt({}, 'file:///tmp/evil.py%00.txt');
        openExt({}, 'https://example.com/a%00b');
        assert.equal(env.externalOpened.length, 0);

        openExt({}, pathToFileURL(linkToTxt).href);
        openExt({}, 'file:///home/spike/100%25report.pdf');
        openExt({}, pathToFileURL('/home/spike/100%_notes.txt').href);
        openExt({}, 'https://example.com/a?x=100%');
        assert.equal(env.externalOpened.length, 4);
        env.externalOpened.length = 0;

        // 4. Persisted >2MB opens cleanly; EACCES never degrades to fallback
        const bigText = 'b'.repeat(MAX_FALLBACK_TEXT_BYTES + 128);
        await writeJson(path.join(userDataDir, 'nova', 'topics', 'bigt', 'history.json'), [{ id: 'big1', role: 'user', content: bigText }]);
        assert.equal((await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 'bigt', messageId: 'big1', fallback: { text: bigText, role: 'user' },
        })).ok, true);
        const bigWin = env.openChildWindows.at(-1);
        assert.equal(consume(env.makeEvent(bigWin.webContents.mainFrame.url, bigWin.webContents)).text.length, bigText.length);
        bigWin.close();

        const origReadCached = queue.readCached.bind(queue);
        queue.readCached = async () => { const e = new Error('denied'); e.code = 'EACCES'; throw e; };
        const eaccesOpen = await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 't1', messageId: 'm1', fallback: { text: 'no bypass', role: 'user' },
        });
        assert.equal(eaccesOpen.code, 'EACCES');
        queue.readCached = origReadCached;

        // 5. Legacy window openExternalIfHttp guards (blocks file: & %00, allows http(s) with bare %)
        await openLegacy(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), 'legacy body', 'Legacy', 'dark');
        const legacyWin = env.openChildWindows.at(-1);
        assert.equal(legacyWin.webContents.__vcpOwnWindowOpenHandler, true);
        assert.deepEqual(legacyWin.webContents._windowOpenHandler({ url: 'file:///etc/passwd' }), { action: 'deny' });
        legacyWin.webContents._windowOpenHandler({ url: 'https://example.com/a%00b' });
        let navPrevented = false;
        legacyWin.webContents.emit('will-navigate', { preventDefault: () => { navPrevented = true; } }, 'file:///etc/passwd');
        assert.equal(navPrevented, true);
        assert.equal(env.externalOpened.length, 0);
        legacyWin.webContents._windowOpenHandler({ url: 'https://example.com/a?x=100%' });
        assert.deepEqual(env.externalOpened, ['https://example.com/a?x=100%']);

        // 6. Chat reader open, before-input-event, nav guards, deletion re-anchor, reload & crash cleanup
        assert.equal((await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 't1', messageId: 'm1', theme: 'light',
        })).ok, true);
        const chatWin = env.openChildWindows.at(-1);
        const initialDto = consume(env.makeEvent(chatWin.webContents.mainFrame.url, chatWin.webContents));
        assert.equal(initialDto.mode, 'chat');
        assert.equal(initialDto.navigation.floorNumber, 1);

        const fireKey = (input) => {
            let prevented = false;
            chatWin.webContents.emit('before-input-event', { preventDefault: () => { prevented = true; } }, input);
            return prevented;
        };
        assert.equal(fireKey({ type: 'keyDown', key: 'r', control: false, meta: false, alt: false }), false);
        assert.equal(fireKey({ type: 'keyDown', key: 'F5', control: false, meta: false, alt: false }), true);
        assert.equal(fireKey({ type: 'keyDown', key: 'r', control: true, meta: false, alt: false }), true);
        assert.equal(fireKey({ type: 'keyDown', key: 'r', control: false, meta: true, alt: false }), true);

        // Non-owner, detached frame, spoofed URL rejected
        assert.equal((await navFloor(env.makeEvent(legacyWin.webContents.mainFrame.url, legacyWin.webContents), { delta: 1 })).code, 'FORBIDDEN');
        const detachedEvt = env.makeEvent(chatWin.webContents.mainFrame.url, chatWin.webContents);
        detachedEvt.senderFrame.detached = true;
        assert.equal((await navFloor(detachedEvt, { delta: 1 })).code, 'FORBIDDEN');
        detachedEvt.senderFrame.detached = false;

        const n3 = await navFloor(env.makeEvent(chatWin.webContents.mainFrame.url, chatWin.webContents), { delta: 3 });
        assert.equal(n3.dto.navigation.messageId, 'm4');

        // Target floor direct jump (IPC level): valid #1, missing #99, invalid 0
        const jumpOk = await navFloor(env.makeEvent(chatWin.webContents.mainFrame.url, chatWin.webContents), { targetFloor: 1 });
        assert.equal(jumpOk.ok, true);
        assert.equal(jumpOk.dto.navigation.messageId, 'm1');
        assert.equal(jumpOk.dto.navigation.floorNumber, 1);
        const jumpMissing = await navFloor(env.makeEvent(chatWin.webContents.mainFrame.url, chatWin.webContents), { targetFloor: 99 });
        assert.equal(jumpMissing.ok, false);
        assert.equal(jumpMissing.code, 'FLOOR_NOT_FOUND');
        const jumpBad = await navFloor(env.makeEvent(chatWin.webContents.mainFrame.url, chatWin.webContents), { targetFloor: 0 });
        assert.equal(jumpBad.ok, false);
        assert.equal(jumpBad.code, 'INVALID_FLOOR');
        // Jump back to #4 before testing deletion re-anchor
        assert.equal((await navFloor(env.makeEvent(chatWin.webContents.mainFrame.url, chatWin.webContents), { delta: 3 })).dto.navigation.messageId, 'm4');

        await queue.replace(createReaderScope({ itemId: 'nova', itemType: 'agent', topicId: 't1' }), [
            { id: 'm1', role: 'user', content: 'floor 1' },
            { id: 'm2', role: 'assistant', content: 'floor 2' },
        ]);
        const afterDel = await navFloor(env.makeEvent(chatWin.webContents.mainFrame.url, chatWin.webContents), { delta: 0 });
        assert.equal(afterDel.dto.navigation.notice, FLOOR_SHIFT_NOTICE);

        // Reload & crash cleanup + isQuitting focus suppression
        chatWin.webContents.emit('did-navigate', {}, chatWin.webContents.mainFrame.url);
        assert.equal((await navFloor(env.makeEvent(chatWin.webContents.mainFrame.url, chatWin.webContents), { delta: -1 })).code, 'FORBIDDEN');

        await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), { itemId: 'nova', itemType: 'agent', topicId: 't1', messageId: 'm1' });
        const crashWin = env.openChildWindows.at(-1);
        crashWin.webContents.emit('render-process-gone');
        assert.equal(consume(env.makeEvent(crashWin.webContents.mainFrame.url, crashWin.webContents)), null);
        assert.equal((await navFloor(env.makeEvent(crashWin.webContents.mainFrame.url, crashWin.webContents), { delta: 1 })).code, 'FORBIDDEN');

        const beforeCloseLen = env.openChildWindows.length;
        const beforeFocused = mainWin.focused;
        isQuittingRef.current = true;
        crashWin.close();
        assert.equal(env.openChildWindows.length, beforeCloseLen - 1);
        assert.equal(mainWin.focused, beforeFocused);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('id-less/empty-id floors step without FLOOR_SHIFT_NOTICE, duplicate messageIds never backjump, and side-chat notices match floor count', async () => {
    const tmp = await makeTempDir();
    try {
        const appDataRoot = path.join(tmp, 'AppData');
        const userDataDir = path.join(appDataRoot, 'UserData');
        const agentDir = path.join(appDataRoot, 'Agents');
        await fs.mkdir(agentDir, { recursive: true });
        await writeJson(path.join(userDataDir, 'nova', 'topics', 'idless', 'history.json'), [
            { id: 'm1', role: 'user', content: 'first' },
            { role: 'assistant', content: 'no id floor' },
            { id: '', role: 'user', content: 'empty id floor' },
            { id: 'm4', role: 'assistant', content: 'last' },
        ]);
        await writeJson(path.join(userDataDir, 'nova', 'topics', 'dup', 'history.json'), [
            { id: 'dup', role: 'user', content: 'dup-0' },
            { id: 'mid', role: 'assistant', content: 'mid-1' },
            { id: 'dup', role: 'user', content: 'dup-2' },
            { id: 'tail', role: 'assistant', content: 'tail-3' },
        ]);

        const queue = new HistoryMutationQueue({ userDataDir });
        const mainWinRef = { current: null };
        const isQuittingRef = { current: false };
        const env = createMockFileDialogEnv({
            userDataDir, agentDir, appDataRoot,
            userAvatarFile: path.join(userDataDir, 'user_avatar.png'),
            settingsManager: { readSettings: async () => ({ userName: 'Spike' }) },
            agentConfigManager: { getAgentPaths: (id) => ({ configPath: path.join(agentDir, id, 'config.json') }), readAgentConfig: async () => ({ name: 'Nova' }) },
            queue, mainWinRef, isQuittingRef,
        });
        const mainWin = new env.FakeBrowserWindow({});
        mainWin.webContents.mainFrame.url = pathToFileURL(path.join(ROOT, 'main.html')).href;
        mainWinRef.current = mainWin;

        const openMsg = env.handlers.get('text-viewer:open-message');
        const navFloor = env.handlers.get('text-viewer:navigate-floor');

        assert.equal((await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), { itemId: 'nova', itemType: 'agent', topicId: 'idless', messageId: 'm1' })).ok, true);
        const w1 = env.openChildWindows.at(-1);
        for (const expected of ['no id floor', 'empty id floor', 'last']) {
            const step = await navFloor(env.makeEvent(w1.webContents.mainFrame.url, w1.webContents), { delta: 1 });
            assert.equal(step.dto.text, expected);
            assert.equal(step.dto.navigation.notice, undefined);
        }
        w1.close();

        assert.equal((await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), { itemId: 'nova', itemType: 'agent', topicId: 'dup', messageId: 'dup' })).ok, true);
        const w2 = env.openChildWindows.at(-1);
        const d2 = await navFloor(env.makeEvent(w2.webContents.mainFrame.url, w2.webContents), { delta: 2 });
        assert.equal(d2.dto.text, 'dup-2');
        const d3 = await navFloor(env.makeEvent(w2.webContents.mainFrame.url, w2.webContents), { delta: 1 });
        assert.equal(d3.dto.text, 'tail-3');
        assert.equal(d3.dto.navigation.notice, undefined);
        assert.equal((await navFloor(env.makeEvent(w2.webContents.mainFrame.url, w2.webContents), { delta: -1 })).dto.text, 'dup-2');
        w2.close();

        const idx = await getFloorIndex([{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]);
        assert.deepEqual(resolveNavigationAnchor(idx, { cursorIndex: 1, anchorMessageId: '' }), { baseIndex: 1, notice: undefined });
        assert.deepEqual(resolveNavigationAnchor(idx, { cursorIndex: 1, anchorMessageId: 'deleted' }), { baseIndex: 1, notice: FLOOR_SHIFT_NOTICE });

        const sideScope = createReaderScope({ itemId: 'nova', itemType: 'agent', topicId: 'sidechat_123_abc' });
        const multiDto = await buildFloorDTO({ entry: { id: 's1', role: 'user', content: 'hi' }, item: { cursorIndex: 0, messageId: 's1', floorNumber: 1 }, total: 2, scope: sideScope, theme: 'dark', deps: {} });
        assert.equal(multiDto.navigation.notice, SIDE_CHAT_BRANCH_NOTICE);
        const singleDto = await buildFloorDTO({ entry: { id: 's1', role: 'user', content: 'hi' }, item: { cursorIndex: 0, messageId: 's1', floorNumber: 1 }, total: 1, scope: sideScope, theme: 'dark', deps: {} });
        assert.equal(singleDto.navigation.notice, SIDE_CHAT_NOTICE);
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
});

test('Marked clone, user channel native marked renderer/extension, DOMPurify (incl. srcset/svg), real KaTeX, attachments, and stopMediaPlayback', async () => {
    const { JSDOM } = require('jsdom');
    const markedSrc = fsSync.readFileSync(path.join(ROOT, 'vendor/marked.min.js'), 'utf8');
    const purifySrc = fsSync.readFileSync(path.join(ROOT, 'vendor/purify.min.js'), 'utf8');
    const katexSrc = fsSync.readFileSync(path.join(ROOT, 'vendor/katex.min.js'), 'utf8');
    const jsSrc = fsSync.readFileSync(path.join(ROOT, 'modules/text-viewer.js'), 'utf8');

    // Marked clone keeps base instance untouched and applies bareLinkEnd policy
    const sandbox = {};
    vm.runInNewContext(markedSrc, sandbox);
    const base = sandbox.marked;
    const baseBreaks = Boolean(base.defaults?.breaks);
    const cloned = applyMarkdownPolicy(new base.Marked({ ...base.defaults, tokenizer: null, breaks: !baseBreaks }));
    assert.equal(Boolean(base.defaults?.breaks), baseBreaks);
    assert.equal(Boolean(cloned.defaults?.breaks), !baseBreaks);
    assert.match(cloned.parse('见 www.example.com，后文。'), /href="http:\/\/www\.example\.com"[^>]*>www\.example\.com<\/a>，后文。/);

    // Execute real getUserMarkedParser + sanitizeUserMarkdownToFragment + renderAttachments + stopMediaPlayback in jsdom
    const helperStart = jsSrc.indexOf('const SAFE_DATA_IMAGE_MIME_RE =');
    const helperEnd = jsSrc.indexOf('// --- Theme Management ---', helperStart);
    const stopStart = jsSrc.indexOf('function stopMediaPlayback(');
    const stopEnd = jsSrc.indexOf('function cancelPendingImageWait(', stopStart);
    const sanStart = jsSrc.indexOf('function sanitizeUserMarkdownToFragment(');
    const sanEnd = jsSrc.indexOf('function attachCodeEditAndCopyButtons(', sanStart);
    const attStart = jsSrc.indexOf('function renderAttachments(');
    const attEnd = jsSrc.indexOf('function updateHeaderAndNav(', attStart);
    assert.ok(helperStart > 0 && helperEnd > helperStart && stopStart > 0 && stopEnd > stopStart && sanStart > 0 && sanEnd > sanStart && attStart > 0 && attEnd > attStart);

    const dom = new JSDOM('<!DOCTYPE html><html><body><div id="textContent"></div><div id="viewerAttachments" hidden></div></body></html>', {
        runScripts: 'dangerously',
    });
    const { window } = dom;
    window.eval(purifySrc);
    window.eval(markedSrc);
    window.eval(katexSrc);

    const api = new Function(
        'window', 'document', 'applyMarkdownPolicy', 'protectLatexBlocks', 'restoreLatexBlocks', 'userPurifier', 'attachmentsEl', 'viewerAPI',
        `let chatMarkedParser = null; let userMarkedParser = null;
        ${jsSrc.slice(helperStart, helperEnd)}
        ${jsSrc.slice(stopStart, stopEnd)}
        ${jsSrc.slice(sanStart, sanEnd)}
        ${jsSrc.slice(attStart, attEnd)}
        return { isSafeUserUri, getUserMarkedParser, sanitizeUserMarkdownToFragment, renderAttachments, stopMediaPlayback };`
    )(
        window,
        window.document,
        applyMarkdownPolicy,
        protectLatexBlocks,
        restoreLatexBlocks,
        window.DOMPurify(window),
        window.document.getElementById('viewerAttachments'),
        { openImageViewer: () => {}, sendOpenExternalLink: () => {} },
    );

    assert.equal(api.isSafeUserUri('data:image/svg+xml,<svg/>'), false);
    assert.equal(api.isSafeUserUri('data:image/svg+xml;base64,PHN2Zz4='), false);
    assert.equal(api.isSafeUserUri('javascript:alert(1)'), false);
    assert.equal(api.isSafeUserUri('https://example.com/a\0b'), false);
    assert.equal(api.isSafeUserUri('data:image/png;base64,AAAA'), true);

    const sample = [
        '<img src="data:image/svg+xml,<svg onload=alert(1)>">',
        '<img src="data:image/svg+xml;base64,PHN2Zz4=">',
        '<img src="data:image/png;base64,AAAA" srcset="https://evil.example/leak.png 2x" onerror="alert(1)">',
        '<div class="mermaid">graph TD; A-->B</div>',
        '<div class="vcp-tool-use-bubble">fake</div>',
        '',
        '安全保留：<input id="x"> <script>alert(1)</script> std::vector<int> 与 <https://example.com> 和 <a@b.com>',
        '',
        '普通点击 [[点击按钮:确认]] 与空按钮 [[点击按钮:   ]] 和见 www.example.com，后文。',
        '',
        '公式：$a + b$ 与 $a < b$ 与',
        '$$',
        '\\int_0^1 x\\,dx',
        '$$',
        '',
        '[点我]([[点击按钮:链接参数]])',
        '',
        '    [[点击按钮:缩进代码]]',
        '',
        '```js',
        'const x = "[[点击按钮:围栏]]";',
        '```',
        '行内 `[[点击按钮:行内]]`',
    ].join('\n');

    const root = window.document.getElementById('textContent');
    root.replaceChildren(api.sanitizeUserMarkdownToFragment(sample));
    const mathRenderer = createMathRenderer();
    await mathRenderer.processAsync(root, { isValid: () => true });

    // SVG data URIs & srcset stripped; safe PNG kept
    const imgs = Array.from(root.querySelectorAll('img'));
    assert.ok(imgs.length >= 1);
    for (const img of imgs) {
        assert.equal(img.hasAttribute('srcset'), false, 'img[srcset] must be stripped by FORBID_ATTR');
        assert.equal(img.hasAttribute('onerror'), false);
        if (img.hasAttribute('src')) {
            assert.equal(img.getAttribute('src'), 'data:image/png;base64,AAAA');
        }
    }
    assert.equal(root.querySelector('script'), null);
    assert.equal(root.querySelector('input'), null);
    assert.equal(root.querySelector('.mermaid'), null);
    assert.equal(root.querySelector('.vcp-tool-use-bubble'), null);
    assert.equal(root.querySelector('pre > code.language-js')?.className, 'language-js');

    // Raw HTML angle brackets & generics preserved as readable text; autolinks work
    assert.match(root.textContent, /<input id="x">/);
    assert.match(root.textContent, /<script>alert\(1\)<\/script>/);
    assert.match(root.textContent, /std::vector<int>/);
    assert.ok(root.querySelector('a[href="https://example.com"]'));
    assert.ok(root.querySelector('a[href="mailto:a@b.com"]'));
    assert.match(root.innerHTML, /href="http:\/\/www\.example\.com"[^>]*>www\.example\.com<\/a>，后文。/);

    // Real KaTeX rendered for inline & display math
    assert.equal(root.querySelectorAll('.katex').length, 3);
    assert.equal(root.querySelectorAll('.katex-display').length, 1);

    // [[点击按钮:...]] becomes bubble ONLY in plain prose
    const bubbles = Array.from(root.querySelectorAll('.user-clicked-button-bubble'));
    assert.equal(bubbles.length, 1);
    assert.equal(bubbles[0].textContent, '确认');
    assert.match(root.textContent, /\[\[点击按钮:\s+\]\]/);
    assert.match(root.textContent, /\[\[点击按钮:缩进代码\]\]/);
    assert.match(root.textContent, /\[\[点击按钮:围栏\]\]/);
    assert.match(root.textContent, /\[\[点击按钮:行内\]\]/);

    // Attachments: typeless data:image/png -> image button; .py -> disabled read-only chip
    api.renderAttachments([
        { name: 'inline', type: '', src: 'data:image/png;base64,AAAA', isPython: false },
        { name: 'script.py', type: 'text/x-python', src: 'file:///tmp/script.py', isPython: true },
    ]);
    const attContainer = window.document.getElementById('viewerAttachments');
    assert.equal(attContainer.hidden, false);
    assert.ok(attContainer.querySelector('.viewer-attachment-image-btn img'));
    const pyChip = attContainer.querySelector('.viewer-attachment-chip');
    assert.equal(pyChip?.disabled, true);

    // stopMediaPlayback pauses and resets audio/video
    const mediaBox = window.document.createElement('div');
    const audio = window.document.createElement('audio');
    let paused = false;
    audio.pause = () => { paused = true; };
    audio.setAttribute('src', 'file:///tmp/a.mp3');
    mediaBox.appendChild(audio);
    api.stopMediaPlayback(mediaBox);
    assert.equal(paused, true);
    assert.equal(audio.hasAttribute('src'), false);

    dom.window.close();
});

test('isSameFloorDto lightweight checks, renderFloorDTO clears stale attachments before await, and Arrow nav guards', async () => {
    const jsSrc = fsSync.readFileSync(path.join(ROOT, 'modules/text-viewer.js'), 'utf8');
    const scrollStart = jsSrc.indexOf('const MAX_FLOOR_SCROLL_CACHE =');
    const scrollEnd = jsSrc.indexOf('function closeCustomContextMenu(', scrollStart);
    const sStart = jsSrc.indexOf('function isSameFloorDto(');
    const sEnd = jsSrc.indexOf('async function renderDecodedContent(', sStart);
    assert.ok(scrollStart > 0 && scrollEnd > scrollStart);
    assert.ok(sStart > 0 && sEnd > sStart);

    let editingOpen = false;
    let releaseSettings;
    const settingsGate = new Promise((r) => { releaseSettings = r; });
    const attRenderCalls = [];
    const scrollCalls = [];
    let currentScrollY = 0;
    const fakeAttachmentsEl = { hidden: false, replaceChildren() {} };
    const fakeDocument = {
        querySelector: (sel) => (sel === '.global-edit-textarea' && editingOpen ? {} : null),
        documentElement: { get scrollTop() { return currentScrollY; } },
    };
    const fakeWindow = {
        get scrollY() { return currentScrollY; },
        scrollTo(_x, y) { currentScrollY = y; scrollCalls.push(y); },
        addEventListener() {},
        removeEventListener() {},
    };

    let summaryCloseAllCalls = 0;
    const fakeMessageShellEl = { dataset: {} };
    const helpers = new Function(
        'document', 'window', 'contentDiv', 'attachmentsEl', 'sandboxToggleContainer', 'scopeId',
        'summaryViewer', 'messageShellEl',
        'closeCustomContextMenu', 'cancelPendingImageWait', 'stopMediaPlayback', 'renderAttachments',
        'resetEditAllUI', 'updateHeaderAndNav', 'waitSettingsReady', 'ensureSurface',
        'renderCheckpointContent', 'mountUserContent', 'mountReadingContent', 'waitForImages',
        `let renderSeq = 0; let activeRenderCompleted = true; let currentDto = null; let viewMode = 'legacy';
        let originalRawContent = 'hi'; let assistantSegments; let activeSurface = null;
        const syncRaw = (v) => { originalRawContent = v; };
        ${jsSrc.slice(scrollStart, scrollEnd).replace("const userPurifier = typeof window.DOMPurify === 'function' ? window.DOMPurify(window) : null;", '')}
        ${jsSrc.slice(sStart, sEnd)}
        return { isSameFloorDto, renderFloorDTO, syncRaw, floorScrollPositions };`
    )(
        fakeDocument,
        fakeWindow,
        { isConnected: true, clientWidth: 600, textContent: '' },
        fakeAttachmentsEl,
        { style: { display: '' } },
        'scope-1',
        { closeAll() { summaryCloseAllCalls += 1; } },
        fakeMessageShellEl,
        () => {},
        () => {},
        () => {},
        (atts) => { attRenderCalls.push(atts); fakeAttachmentsEl.hidden = !Array.isArray(atts) || atts.length === 0; },
        () => {},
        () => {},
        () => settingsGate,
        () => ({ clear() {} }),
        () => {},
        async () => {},
        async () => {},
        async () => {},
    );

    const baseDto = {
        mode: 'chat', role: 'assistant', isCheckpoint: false, text: 'hi',
        speaker: { name: 'Nova', avatarUrl: 'a.png' },
        assistantSegments: [{ content: 'hi' }],
        attachments: [{ name: 'a.png', src: 'file:///tmp/a.png', isPython: false }],
        checkpointMeta: { summary: 's1' },
        navigation: { messageId: 'm1', floorNumber: 1, notice: '' },
    };
    assert.equal(helpers.isSameFloorDto(baseDto, structuredClone(baseDto)), true);
    assert.equal(helpers.isSameFloorDto(baseDto, { ...baseDto, speaker: { name: 'Nova2', avatarUrl: 'a.png' } }), false);
    assert.equal(helpers.isSameFloorDto(baseDto, { ...baseDto, checkpointMeta: { summary: 's2' } }), false);
    assert.equal(helpers.isSameFloorDto(baseDto, { ...baseDto, assistantSegments: [{ content: 'hi' }, { content: '2' }] }), false);
    assert.equal(helpers.isSameFloorDto(baseDto, { ...baseDto, attachments: [] }), false);
    editingOpen = true;
    assert.equal(helpers.isSameFloorDto(baseDto, structuredClone(baseDto)), false);
    editingOpen = false;
    helpers.syncRaw('edited locally');
    assert.equal(helpers.isSameFloorDto(baseDto, structuredClone(baseDto)), false);
    helpers.syncRaw('hi');

    // New assertion: renderFloorDTO clears stale attachments synchronously BEFORE awaiting waitSettingsReady
    const pendingRender = helpers.renderFloorDTO({
        mode: 'chat', role: 'user', isCheckpoint: false, text: 'floor 2',
        speaker: { name: 'Spike', avatarUrl: 'u.png' },
        attachments: [{ name: 'new.pdf', src: 'file:///tmp/new.pdf', isPython: false }],
        navigation: { messageId: 'm2', floorNumber: 2, canNavigate: true, hasPrev: true, hasNext: false },
    });
    assert.deepEqual(attRenderCalls, [[]], 'stale attachments must be cleared immediately before async await');
    assert.equal(fakeAttachmentsEl.hidden, true);
    assert.equal(summaryCloseAllCalls, 1, 'renderFloorDTO must close open summary microcard/modal immediately');
    assert.equal(fakeMessageShellEl.dataset.messageId, 'm2');
    releaseSettings();
    await pendingRender;
    assert.equal(attRenderCalls.length, 2);
    assert.equal(attRenderCalls[1][0].name, 'new.pdf');

    // Scroll memory round-trip through real renderFloorDTO: m2 scrolled to 360 -> flip to m3 (top 0) -> flip back to m2 (restores 360)
    currentScrollY = 360;
    await helpers.renderFloorDTO({
        mode: 'chat', role: 'assistant', isCheckpoint: false, text: 'floor 3',
        speaker: { name: 'Nova', avatarUrl: 'a.png' },
        attachments: [],
        navigation: { messageId: 'm3', floorNumber: 3, canNavigate: true, hasPrev: true, hasNext: false },
    });
    assert.equal(helpers.floorScrollPositions.get('id:m2'), 360);
    assert.equal(currentScrollY, 0);
    await helpers.renderFloorDTO({
        mode: 'chat', role: 'user', isCheckpoint: false, text: 'floor 2',
        speaker: { name: 'Spike', avatarUrl: 'u.png' },
        attachments: [],
        navigation: { messageId: 'm2', floorNumber: 2, canNavigate: true, hasPrev: true, hasNext: true },
    });
    assert.equal(currentScrollY, 360);

    // Arrow key guards: IME 229 & in-flight reverse bypass
    assert.match(jsSrc, /event\.isComposing \|\| event\.keyCode === 229/);
    const guardMatch = jsSrc.match(/if \((!navInFlight && pendingDelta === 0 && \(delta < 0 \? !currentDto\.navigation\.hasPrev : !currentDto\.navigation\.hasNext\))\) return;/);
    assert.ok(guardMatch);
    const shouldBlock = new Function('navInFlight', 'pendingDelta', 'delta', 'currentDto', `return (${guardMatch[1]});`);
    const atFirst = { navigation: { hasPrev: false, hasNext: true } };
    assert.equal(shouldBlock(false, 0, -1, atFirst), true);
    assert.equal(shouldBlock(true, 0, -1, atFirst), false);
    assert.equal(shouldBlock(false, 1, -1, atFirst), false);
});

test('drainNavigateQueue coalesces rapid steps, clears pendingDelta on error/exception, and syncs lastSuccessDto before subsequent error', async () => {
    const jsSrc = fsSync.readFileSync(path.join(ROOT, 'modules/text-viewer.js'), 'utf8');
    const qStart = jsSrc.indexOf('async function drainNavigateQueue(');
    const qEnd = jsSrc.indexOf('if (prevFloorBtn) {', qStart);
    assert.ok(qStart > 0 && qEnd > qStart);

    const calls = [];
    const trace = [];
    let rememberCalls = 0;
    let releaseFirst;
    let firstGate = new Promise((r) => { releaseFirst = r; });
    let mode = 'coalesce';

    const api = new Function(
        'viewerAPI', 'renderFloorDTO', 'disableNavigationButtons', 'showNavError', 'rememberCurrentFloorScroll',
        `let navInFlight = false; let pendingDelta = 0; let pendingJumpFloor = null; let currentDto = { navigation: { canNavigate: true } };
        ${jsSrc.slice(qStart, qEnd)}
        return { requestFloorStep, requestFloorJump, getPending: () => pendingDelta, isInFlight: () => navInFlight };`
    )(
        {
            async navigateFloor(req) {
                if (req && typeof req.targetFloor === 'number') {
                    calls.push(`#${req.targetFloor}`);
                    if (req.targetFloor === 999) {
                        return { ok: false, code: 'FLOOR_NOT_FOUND', error: '未找到 #999 楼层' };
                    }
                    return { ok: true, dto: { navigation: { messageId: `m${req.targetFloor}` } } };
                }
                const delta = req?.delta;
                calls.push(delta);
                if (mode === 'coalesce' && calls.length === 1) {
                    await firstGate;
                    return { ok: true, dto: { navigation: { messageId: 'm2' } } };
                }
                if (mode === 'coalesce') return { ok: true, dto: { navigation: { messageId: 'm4' } } };
                if (mode === 'sync-then-err' && calls.length === 3) {
                    await firstGate;
                    return { ok: true, dto: { navigation: { messageId: 'm5' } } };
                }
                if (mode === 'sync-then-err') return { ok: false, code: 'TOPIC_MISSING', error: 'gone' };
                if (mode === 'empty') return { ok: false, code: 'EMPTY_TOPIC', error: 'empty' };
                if (mode === 'reject') {
                    await firstGate;
                    throw new Error('ipc channel disconnected');
                }
                return { ok: true, dto: { navigation: { messageId: 'm3' } } };
            },
        },
        async (dto) => { trace.push(`render:${dto.navigation.messageId}`); },
        () => { trace.push('disable'); },
        (res) => { trace.push(`error:${res.code || res.error}`); },
        () => { rememberCalls += 1; },
    );

    api.requestFloorStep(1);
    api.requestFloorStep(1);
    api.requestFloorStep(1);
    assert.equal(rememberCalls, 1, 'rapid steps should only snapshot origin scroll once');
    releaseFirst();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(calls, [1, 2]);
    assert.deepEqual(trace, ['render:m4']);

    trace.length = 0;
    mode = 'sync-then-err';
    firstGate = new Promise((r) => { releaseFirst = r; });
    api.requestFloorStep(1);
    api.requestFloorStep(1);
    releaseFirst();
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(trace, ['render:m5', 'disable', 'error:TOPIC_MISSING']);
    assert.equal(api.getPending(), 0);

    trace.length = 0;
    mode = 'empty';
    api.requestFloorStep(1);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(trace, ['disable', 'error:EMPTY_TOPIC']);

    trace.length = 0;
    mode = 'reject';
    firstGate = new Promise((r) => { releaseFirst = r; });
    api.requestFloorStep(1);
    api.requestFloorStep(1);
    releaseFirst();
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(api.getPending(), 0);
    assert.equal(api.isInFlight(), false);
    assert.match(trace.at(-1) || '', /ipc channel disconnected/);

    trace.length = 0;
    calls.length = 0;
    api.requestFloorJump(12);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(calls, ['#12']);
    assert.deepEqual(trace, ['render:m12']);

    trace.length = 0;
    calls.length = 0;
    api.requestFloorJump(999);
    await new Promise((r) => setTimeout(r, 15));
    assert.deepEqual(calls, ['#999']);
    assert.deepEqual(trace, ['error:FLOOR_NOT_FOUND']);
    assert.equal(trace.includes('disable'), false);
});

test('updateHeaderAndNav avatar onerror fallback and side-chat menu fallback routing', async () => {
    const { JSDOM } = require('jsdom');
    const jsSrc = fsSync.readFileSync(path.join(ROOT, 'modules/text-viewer.js'), 'utf8');

    const helperStart = jsSrc.indexOf('const SAFE_DATA_IMAGE_MIME_RE =');
    const helperEnd = jsSrc.indexOf('function createMarkedForMode(', helperStart);
    const hdrStart = jsSrc.indexOf('function updateHeaderAndNav(');
    const hdrEnd = jsSrc.indexOf('function disableNavigationButtons(', hdrStart);

    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <span id="viewer-title-text"></span>
        <div id="viewerMessageHeader" hidden>
            <img id="viewerSpeakerAvatar" src="">
            <span id="viewerSpeakerName"></span>
            <span id="viewerFloorBadge" hidden></span>
            <span id="viewerFloorJump"></span>
            <span id="viewerHeaderNotice" hidden></span>
            <button id="viewerPrevFloorBtn"></button>
            <button id="viewerNextFloorBtn"></button>
        </div>
        <div id="viewerNavError" hidden></div>
    </body></html>`);
    const doc = dom.window.document;
    const updateHeaderAndNav = new Function(
        'document', 'headerEl', 'speakerAvatarEl', 'speakerNameEl', 'floorBadgeEl', 'floorJumpEl', 'headerNoticeEl', 'prevFloorBtn', 'nextFloorBtn', 'navErrorEl', 'isEmbedded',
        `${jsSrc.slice(helperStart, helperEnd)}\n${jsSrc.slice(hdrStart, hdrEnd)}\nreturn updateHeaderAndNav;`
    )(
        doc,
        doc.getElementById('viewerMessageHeader'),
        doc.getElementById('viewerSpeakerAvatar'),
        doc.getElementById('viewerSpeakerName'),
        doc.getElementById('viewerFloorBadge'),
        doc.getElementById('viewerFloorJump'),
        doc.getElementById('viewerHeaderNotice'),
        doc.getElementById('viewerPrevFloorBtn'),
        doc.getElementById('viewerNextFloorBtn'),
        doc.getElementById('viewerNavError'),
        false,
    );

    const avatarEl = doc.getElementById('viewerSpeakerAvatar');
    const prevBtnEl = doc.getElementById('viewerPrevFloorBtn');
    const nextBtnEl = doc.getElementById('viewerNextFloorBtn');
    const floorJumpEl = doc.getElementById('viewerFloorJump');
    updateHeaderAndNav({ mode: 'chat', role: 'user', speaker: { name: 'Spike', avatarUrl: 'file:///missing/u.png' }, navigation: { canNavigate: true, hasPrev: false, hasNext: true, floorNumber: 1, position: 1, total: 2 } });
    assert.equal(floorJumpEl.hidden, true, 'updateHeaderAndNav must close open jump input to prevent badge+input overlap');
    assert.equal(prevBtnEl.hidden, false);
    assert.equal(nextBtnEl.hidden, false);
    assert.equal(prevBtnEl.disabled, true);
    assert.equal(nextBtnEl.disabled, false);
    avatarEl.onerror();
    assert.equal(avatarEl.getAttribute('src'), '../assets/default_user_avatar.png');
    assert.equal(avatarEl.onerror, null);

    updateHeaderAndNav({ mode: 'chat', role: 'assistant', speaker: { name: 'Nova', avatarUrl: 'file:///missing/a.png' }, navigation: { canNavigate: false, hasPrev: false, hasNext: false, floorNumber: 1, position: 1, total: 1 } });
    assert.equal(prevBtnEl.hidden, true);
    assert.equal(nextBtnEl.hidden, true);
    avatarEl.onerror();
    assert.equal(avatarEl.getAttribute('src'), '../assets/default_avatar.png');
    assert.equal(avatarEl.onerror, null);

    updateHeaderAndNav(null);
    assert.equal(prevBtnEl.hidden, true);
    assert.equal(nextBtnEl.hidden, true);
    dom.window.close();

    for (const { code, expectFallback, expectToast } of [
        { code: 'FORBIDDEN', expectFallback: true, expectToast: false },
        { code: 'PAYLOAD_TOO_LARGE', expectFallback: true, expectToast: false },
        { code: 'INVALID_FALLBACK', expectFallback: true, expectToast: false },
        { code: 'EACCES', expectFallback: false, expectToast: true },
    ]) {
        const sDom = new JSDOM('<!DOCTYPE html><html><body><div id="root"><div class="message-item assistant" data-message-id="sm1"><div class="md-content">hello side</div></div></div></body></html>');
        const sDoc = sDom.window.document;
        const root = sDoc.getElementById('root');
        const openTextCalls = [];
        const toasts = [];
        const actions = createSideChatMessageActions({
            store: { isDisposed: false },
            chatCapabilities: {
                uiHelper: { showToastNotification: (msg, type) => toasts.push({ msg, type }) },
                electronAPI: {
                    openMessageInReader: async () => ({ ok: false, code, error: `err:${code}` }),
                    openTextInNewWindow: (...args) => { openTextCalls.push(args); },
                },
            },
            descriptor: { child: { itemId: 'nova', topicId: 'sidechat_1_abc' } },
            doc: sDoc,
            root,
            textarea: null,
            getHistory: () => [{ id: 'sm1', role: 'assistant', content: 'hello side' }],
            saveHistory: async () => ({ success: true }),
            removeMessage: async () => {},
            isBusy: () => false,
            updateEmptyState: () => {},
            pinToBottomIfSticky: () => {},
        });

        root.querySelector('.message-item').dispatchEvent(new sDom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
        sDoc.querySelector('[data-side-chat-action="read-mode"]').click();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(openTextCalls.length, expectFallback ? 1 : 0, `fallback count for ${code}`);
        assert.equal(toasts.length, expectToast ? 1 : 0, `toast count for ${code}`);
        actions.dispose();
        sDom.window.close();
    }
});

test('HTML/JS source invariants enforce layout, security, dead-code removal, and 3-entry contracts', () => {
    const html = fsSync.readFileSync(path.join(ROOT, 'modules/text-viewer.html'), 'utf8');
    const js = fsSync.readFileSync(path.join(ROOT, 'modules/text-viewer.js'), 'utf8');
    const animJs = fsSync.readFileSync(path.join(ROOT, 'modules/renderer/documentAnimationIslands.js'), 'utf8');
    const menuJs = fsSync.readFileSync(path.join(ROOT, 'modules/renderer/messageContextMenu.js'), 'utf8');
    const midJs = fsSync.readFileSync(path.join(ROOT, 'modules/renderer/middleClickHandler.js'), 'utf8');
    const sideJs = fsSync.readFileSync(path.join(ROOT, 'modules/renderer/side-chat/message-actions.js'), 'utf8');

    assert.match(html, /\.viewer-message-header\[hidden\],\s*\.viewer-attachments\[hidden\]/);
    assert.match(html, /\.viewer-side-nav-btn\[hidden\]\s*\{\s*display:\s*none;/);
    assert.match(html, /\.viewer-side-nav-btn\s*\{[\s\S]*?position:\s*fixed;[\s\S]*?top:\s*50%;[\s\S]*?border-radius:\s*50%;/);
    assert.match(html, /:where\(body:not\(\.light-theme\)\)\s*\{\s*color-scheme:\s*dark;/);
    assert.match(html, /:where\(body\.light-theme\)\s*\{\s*color-scheme:\s*light;/);
    assert.match(html, /html\.embedded-mode[\s\S]*?\.viewer-side-nav-btn[\s\S]*?\.viewer-message-header/);
    assert.match(html, /\.viewer-speaker-primary\s*\{[\s\S]*?flex-wrap:\s*nowrap;/);

    assert.equal((js.match(/\blet renderSeq\s*=/g) || []).length, 1);
    assert.match(js, /window\.DOMPurify\(window\)/);
    assert.match(js, /FORBID_ATTR:[^\n]*'srcset'/);
    assert.doesNotMatch(js, /restoreOverflowRaf/);
    assert.match(js, /else if \(dto\.role === 'user' \|\| dto\.role === 'system'\)\s*\{\s*\n\s*viewMode = 'chat-user';/);
    assert.match(js, /parent\.closest\([^)]*\.user-clicked-button-bubble/);
    assert.match(js, /stopMediaPlayback\(contentDiv\)/);
    assert.match(js, /pyodideExecChain/);
    assert.match(js, /collapseAllToolCards\(contentDiv\)/);
    assert.match(js, /floorScrollPositions/);
    assert.match(js, /rememberCurrentFloorScroll\(\)/);

    assert.match(animJs, /frame\.contentWindow\?\.stop\?\.\(\)/);
    assert.match(animJs, /frame\.srcdoc\s*=\s*''/);
    assert.match(menuJs, /readerResult\?\.code !== 'FORBIDDEN'/);
    assert.match(midJs, /contextSnapshot\s*=\s*\{/);
    assert.match(sideJs, /'FORBIDDEN',\s*'PAYLOAD_TOO_LARGE',\s*'INVALID_FALLBACK'/);
});

test('windowTitle uses "阅读: " prefix for WM floating compatibility and per-floor scroll memory round-trips cleanly', async () => {
    const baseDir = await makeTempDir();
    try {
        const agentDir = path.join(baseDir, 'Agents');
        const scope = { isGroup: false, itemId: 'nova_agent', topicId: 'topic_title' };
        await writeJson(path.join(agentDir, 'nova_agent', 'config.json'), { name: 'Nova' });
        const history = [
            { id: 'm1', role: 'user', content: 'hi' },
            { id: 'm2', role: 'assistant', content: 'hello' },
        ];
        const index = await getFloorIndex(history);
        const deps = {
            AGENT_DIR: agentDir,
            agentConfigManager: { readAgentConfig: async () => ({ name: 'Nova' }) },
            settingsManager: { readSettings: async () => ({ userName: 'Spike' }) },
        };
        const dto2 = await buildFloorDTO({ entry: history[1], item: index.items[1], total: 2, scope, theme: 'dark', deps });
        assert.equal(dto2.windowTitle, '阅读: Nova · #2');
        const dto1 = await buildFloorDTO({ entry: history[0], item: index.items[0], total: 2, scope, theme: 'dark', deps });
        assert.equal(dto1.windowTitle, '阅读: Spike · #1');
        const fallbackDto = await buildFallbackFloorDTO({
            fallback: { role: 'assistant', text: 'draft', speakerName: 'Nova' },
            scope,
            theme: 'dark',
            messageId: 'm_draft',
            deps,
        });
        assert.equal(fallbackDto.windowTitle, '阅读: Nova');
    } finally {
        await fs.rm(baseDir, { recursive: true, force: true });
    }

    const { JSDOM } = require('jsdom');
    const jsSrc = fsSync.readFileSync(path.join(ROOT, 'modules/text-viewer.js'), 'utf8');
    const scrollStart = jsSrc.indexOf('const MAX_FLOOR_SCROLL_CACHE =');
    const scrollEnd = jsSrc.indexOf('function closeCustomContextMenu(', scrollStart);
    let currentY = 0;
    const harness = new Function(
        'window', 'document',
        `let currentDto = null; let activeRenderCompleted = true;
        ${jsSrc.slice(scrollStart, scrollEnd).replace("const userPurifier = typeof window.DOMPurify === 'function' ? window.DOMPurify(window) : null;", '')}
        return {
            setState(dto, done) { currentDto = dto; activeRenderCompleted = done; },
            rememberCurrentFloorScroll,
            getFloorScrollKey,
            floorScrollPositions,
        };`
    )({ get scrollY() { return currentY; } }, { documentElement: { get scrollTop() { return currentY; } } });

    const dto1 = { mode: 'chat', navigation: { messageId: 'm1', position: 1 } };
    const dto2 = { mode: 'chat', navigation: { messageId: 'm2', position: 2 } };
    harness.setState(dto1, true);
    currentY = 480;
    harness.rememberCurrentFloorScroll();
    assert.equal(harness.floorScrollPositions.get('id:m1'), 480);

    // Mid-render fast flip must NOT corrupt cache for target floor
    harness.setState(dto2, false);
    currentY = 480;
    harness.rememberCurrentFloorScroll();
    assert.equal(harness.floorScrollPositions.has('id:m2'), false);

    // Once dto2 completes render and user scrolls, remember dto2 independently
    harness.setState(dto2, true);
    currentY = 120;
    harness.rememberCurrentFloorScroll();
    assert.equal(harness.floorScrollPositions.get('id:m2'), 120);
    assert.equal(harness.floorScrollPositions.get('id:m1'), 480);

    // Tool cards collapse helper only collapses tool-use & tool-result (matches main chat: summary stays expanded/non-collapsible)
    const toolStart = jsSrc.indexOf('const TOOL_CARD_SELECTOR =');
    const toolEnd = jsSrc.indexOf('function getToolCards(', toolStart);
    const collapseAllToolCards = new Function(`${jsSrc.slice(toolStart, toolEnd)}\nreturn collapseAllToolCards;`)();
    const tDom = new JSDOM('<!DOCTYPE html><html><body><div id="c"><div class="vcp-tool-use-bubble expanded"></div><div class="vcp-tool-result-bubble expanded"></div><div class="vcp-tool-call-summary-bubble expanded"></div></div></body></html>');
    const c = tDom.window.document.getElementById('c');
    collapseAllToolCards(c);
    assert.equal(c.querySelector('.vcp-tool-use-bubble').classList.contains('expanded'), false);
    assert.equal(c.querySelector('.vcp-tool-result-bubble').classList.contains('expanded'), false);
    assert.equal(c.querySelector('.vcp-tool-call-summary-bubble').classList.contains('expanded'), true);
    tDom.window.close();

    // Floor index byFloorNumber skips id-less countable entries accurately without inventing sequential numbers
    const jumpHistory = [
        { id: 'm1', role: 'user', content: 'first' },
        { role: 'assistant', content: 'id-less countable consumes #2 but has no badge' },
        { id: 'm3', role: 'assistant', content: 'third is #3' },
    ];
    const jumpIdx = await getFloorIndex(jumpHistory);
    assert.equal(jumpIdx.byFloorNumber.get(1), 0);
    assert.equal(jumpIdx.byFloorNumber.has(2), false);
    assert.equal(jumpIdx.byFloorNumber.get(3), 2);
});

test('text-viewer:get-tool-records enforces reader window guard, single-ID contract with real toolRecordReader, and clean wiring', async () => {
    const { createToolRecordReader } = require('../modules/toolRecordReader.js');
    const tmp = await makeTempDir();
    try {
        const appDataRoot = path.join(tmp, 'AppData');
        const userDataDir = path.join(appDataRoot, 'UserData');
        const agentDir = path.join(appDataRoot, 'Agents');
        const settingsFile = path.join(tmp, 'settings.json');
        const forumConfigFile = path.join(tmp, 'forum.config.json');
        await fs.mkdir(agentDir, { recursive: true });
        await writeJson(settingsFile, { vcpServerUrl: 'http://127.0.0.1:6005' });
        await writeJson(forumConfigFile, { username: 'admin', password: 'secret' });
        await writeJson(path.join(userDataDir, 'nova', 'topics', 't_summary', 'history.json'), [
            { id: 'm1', role: 'user', content: 'run tool' },
            { id: 'm2', role: 'assistant', content: 'done' },
        ]);

        const fetchUrls = [];
        const realReader = createToolRecordReader({
            settingsFile,
            forumConfigFile,
            fetchFn: async (url) => {
                fetchUrls.push(url);
                const id = decodeURIComponent(url.split('/tool-call-records/')[1].split('?')[0]);
                return {
                    status: 200,
                    ok: true,
                    json: async () => ({
                        record: { id, toolName: 'LinuxShellExecutor', status: 'success', returnContent: `output:${id}` },
                    }),
                };
            },
        });
        let readerEnabled = true;
        const queue = new HistoryMutationQueue({ userDataDir });
        const mainWinRef = { current: null };
        const isQuittingRef = { current: false };
        const env = createMockFileDialogEnv({
            userDataDir, agentDir, appDataRoot,
            userAvatarFile: path.join(userDataDir, 'user_avatar.png'),
            settingsManager: { readSettings: async () => ({ userName: 'Spike' }) },
            agentConfigManager: { getAgentPaths: (id) => ({ configPath: path.join(agentDir, id, 'config.json') }), readAgentConfig: async () => ({ name: 'Nova' }) },
            queue, mainWinRef, isQuittingRef,
            getToolRecordReader: () => (readerEnabled ? realReader : null),
        });

        const mainWin = new env.FakeBrowserWindow({});
        mainWin.webContents.mainFrame.url = pathToFileURL(path.join(ROOT, 'main.html')).href;
        mainWinRef.current = mainWin;

        const openMsg = env.handlers.get('text-viewer:open-message');
        const getToolRecords = env.handlers.get('text-viewer:get-tool-records');

        // 1. Open bound chat reader window
        const openRes = await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 't_summary', messageId: 'm2',
        });
        assert.equal(openRes.ok, true);
        const viewerWin = env.openChildWindows.at(-1);
        const viewerUrl = pathToFileURL(path.join(ROOT, 'modules/text-viewer.html')).href;
        viewerWin.webContents.mainFrame.url = viewerUrl;

        // 2. Real toolRecordReader single-ID read with dedup + summary view
        const okResp = await getToolRecords(env.makeEvent(viewerUrl, viewerWin.webContents), {
            ids: [' tcr-1 ', 'tcr-1', ''],
            view: 'summary',
        });
        assert.equal(okResp.success, true);
        assert.equal(okResp.data.records['tcr-1'].returnContent, 'output:tcr-1');
        assert.equal(fetchUrls.length, 1);
        assert.ok(fetchUrls[0].endsWith('/admin_api/tool-call-records/tcr-1?view=summary'));

        // 3. Invalid inputs fail cleanly with INVALID_ARGS (never hit backend / INTERNAL_ERROR)
        const nonArrayResp = await getToolRecords(env.makeEvent(viewerUrl, viewerWin.webContents), { ids: 'tcr-1' });
        assert.equal(nonArrayResp.success, false);
        assert.equal(nonArrayResp.code, 'INVALID_ARGS');

        const multiResp = await getToolRecords(env.makeEvent(viewerUrl, viewerWin.webContents), { ids: ['tcr-1', 'tcr-2'] });
        assert.equal(multiResp.success, false);
        assert.equal(multiResp.code, 'INVALID_ARGS');

        const overlongResp = await getToolRecords(env.makeEvent(viewerUrl, viewerWin.webContents), { ids: ['tcr-' + 'a'.repeat(125)] });
        assert.equal(overlongResp.success, false);
        assert.equal(overlongResp.code, 'INVALID_ARGS');

        const badFormatResp = await getToolRecords(env.makeEvent(viewerUrl, viewerWin.webContents), { ids: ['../etc/passwd'] });
        assert.equal(badFormatResp.success, false);
        assert.equal(badFormatResp.code, 'INVALID_ARGS');

        // 4. Empty ids short-circuits without hitting reader
        const emptyResp = await getToolRecords(env.makeEvent(viewerUrl, viewerWin.webContents), { ids: [' ', ''] });
        assert.equal(emptyResp.success, true);
        assert.deepEqual(emptyResp.data.records, {});
        assert.equal(fetchUrls.length, 1);

        // 5. Unconfigured reader returns graceful unconfigured authStatus
        readerEnabled = false;
        const uncfgResp = await getToolRecords(env.makeEvent(viewerUrl, viewerWin.webContents), { ids: ['tcr-1'] });
        assert.equal(uncfgResp.success, true);
        assert.equal(uncfgResp.data.authStatus, 'unconfigured');
        readerEnabled = true;

        // 6. Main window or sub-frame (e.g. embedded iframe) cannot call reader tool-records bridge
        const mainForbid = await getToolRecords(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), { ids: ['tcr-1'] });
        assert.equal(mainForbid.success, false);
        assert.equal(mainForbid.code, 'FORBIDDEN');

        const subFrameForbid = await getToolRecords({
            sender: viewerWin.webContents,
            senderFrame: { url: viewerUrl, detached: false },
        }, { ids: ['tcr-1'] });
        assert.equal(subFrameForbid.success, false);
        assert.equal(subFrameForbid.code, 'FORBIDDEN');

        // 7. Fallback-only (unsaved draft) window returns unavailable authStatus cleanly
        const fbOpen = await openMsg(env.makeEvent(mainWin.webContents.mainFrame.url, mainWin.webContents), {
            itemId: 'nova', itemType: 'agent', topicId: 'missing_topic', messageId: 'draft1',
            fallback: { text: 'draft', role: 'assistant' },
        });
        assert.equal(fbOpen.ok, true);
        const fbWin = env.openChildWindows.at(-1);
        fbWin.webContents.mainFrame.url = viewerUrl;
        const fbResp = await getToolRecords(env.makeEvent(viewerUrl, fbWin.webContents), { ids: ['tcr-1'] });
        assert.equal(fbResp.success, true);
        assert.equal(fbResp.code, 'NO_SESSION_SCOPE');
        assert.equal(fbResp.data.authStatus, 'unavailable');

        viewerWin.close();
        fbWin.close();
    } finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }

    // Verify HTML/JS wiring for microcard + big-screen viewer + icons + Esc/Arrow guards
    const html = await fs.readFile(path.join(ROOT, 'modules/text-viewer.html'), 'utf8');
    const js = await fs.readFile(path.join(ROOT, 'modules/text-viewer.js'), 'utf8');
    assert.match(html, /lucide\.min\.js/);
    assert.match(html, /ui-system\/lucide-adapter\.js/);
    assert.match(js, /createMessageSummaryViewer/);
    assert.match(js, /getTextViewerToolRecords/);
    assert.match(js, /\.vcp-tool-call-summary-chip/);
    assert.match(js, /summaryViewer\?\.closeAll\?\.\(\)/);
    assert.match(js, /summaryViewer\?\.dispose\?\.\(\)/);
    assert.match(js, /document\.querySelector\('\.tcr-viewer-scope'\)/);
    assert.match(js, /event\.target\?\.closest\?\.\('\.tcr-viewer-scope'\)/);
    assert.match(js, /summaryViewer\?\.closeMicrocard\?\.\(\)/);
    assert.equal((js.match(/summaryViewer\?\.hasOpenMicrocardIn\?\.\(contentDiv\)/g) || []).length >= 2, true);
});
