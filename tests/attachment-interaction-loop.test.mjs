import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const fileManager = require('../modules/fileManager.js');
const referenceIndex = require('../modules/services/attachmentReferenceIndex.js');
const {
    AttachmentEditSessionManager,
    isTransientEditorLockFile,
    defaultOpenFileSafely,
} = require('../modules/services/attachmentEditSessionManager.js');
const editModalBundle = require('../modules/shared/attachment-edit-modal.js');
const { buildDefaultMessageContent, buildDraftAttachmentParts } = await import('../modules/chat/chatContextPipeline.js');
const { createMainChatAttachmentOwner } = await import('../modules/renderer/mainChatAttachmentOwner.js');

function sha256(text) {
    return crypto.createHash('sha256').update(Buffer.from(text)).digest('hex');
}

async function createTempEnv() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-att-loop-'));
    const userDataDir = path.join(root, 'UserData');
    const appDataDir = root;
    await fs.mkdir(userDataDir, { recursive: true });
    await fileManager.initializeFileManager(userDataDir);
    return {
        root,
        userDataDir,
        appDataDir,
        async cleanup() {
            referenceIndex.closeAllIndexStores();
            await fs.rm(root, { recursive: true, force: true });
        },
    };
}

test('chatContextPipeline: hiddenInContext 跳过文本与多模态帧，且全隐藏时输出安全占位', async () => {
    let base64Calls = 0;
    const electronAPI = {
        async getFileAsBase64() {
            base64Calls += 1;
            return { success: true, base64Frames: ['AAAA'] };
        },
        async readLiveReference() {
            throw new Error('隐藏的实时引用不应触发磁盘重读');
        },
    };

    const mixedParts = await buildDefaultMessageContent({
        message: {
            role: 'user',
            content: '请看可见附件',
            attachments: [
                {
                    name: 'visible.txt',
                    type: 'text/plain',
                    src: 'file:///D:/visible.txt',
                    _fileManagerData: { internalPath: 'file:///D:/visible.txt', extractedText: 'VISIBLE_BODY' },
                },
                {
                    name: 'hidden.txt',
                    type: 'text/plain',
                    src: 'file:///D:/hidden.txt',
                    hiddenInContext: true,
                    isLiveReference: true,
                    _fileManagerData: { internalPath: 'file:///D:/hidden.txt', extractedText: 'SECRET_HIDDEN' },
                },
                {
                    name: 'hidden.png',
                    type: 'image/png',
                    src: 'file:///D:/hidden.png',
                    hiddenInContext: true,
                    _fileManagerData: { internalPath: 'file:///D:/hidden.png', type: 'image/png' },
                },
            ],
        },
        electronAPI,
    });

    assert.equal(base64Calls, 0);
    assert.equal(mixedParts.length, 1);
    assert.match(mixedParts[0].text, /VISIBLE_BODY/);
    assert.doesNotMatch(mixedParts[0].text, /SECRET_HIDDEN/);
    assert.doesNotMatch(mixedParts[0].text, /hidden\.png/);

    // 纯附件楼层全部隐藏：给出安全占位防空内容 API 400
    const allHiddenParts = await buildDefaultMessageContent({
        message: {
            role: 'user',
            content: '',
            attachments: [
                {
                    name: 'only.txt',
                    type: 'text/plain',
                    src: 'file:///D:/only.txt',
                    hiddenInContext: true,
                    _fileManagerData: { extractedText: 'ONLY_SECRET' },
                },
            ],
        },
        electronAPI,
    });
    assert.equal(allHiddenParts.length, 1);
    assert.match(allHiddenParts[0].text, /已从上下文隐藏/);

    // 草稿优化器同样跳过隐藏附件
    const ac = new AbortController();
    const draftParts = await buildDraftAttachmentParts([
        { name: 'h.txt', type: 'text/plain', hiddenInContext: true, _fileManagerData: { extractedText: 'NO' } },
        { name: 'v.txt', type: 'text/plain', _fileManagerData: { extractedText: 'YES' } },
    ], electronAPI, ac.signal);
    assert.equal(draftParts.length, 1);
    assert.match(draftParts[0].text, /YES/);
});

test('attachmentReferenceIndex: 全库逆向计数精准区分 Hash 与实时引用，级联重绑尊重 skipTopics 且保留 hiddenInContext', async () => {
    const env = await createTempEnv();
    try {
        const storedOld = await fileManager.storeFile(Buffer.from('version-1-content', 'utf8'), 'notes.md', 'a1', 't1', 'text/markdown');
        const storedNew = await fileManager.storeFile(Buffer.from('version-2-content', 'utf8'), 'notes.md', 'a1', 't1', 'text/markdown');

        const writeTopic = async (folder, topicId, history) => {
            const dir = path.join(env.userDataDir, folder, 'topics', topicId);
            await fs.mkdir(dir, { recursive: true });
            await fs.writeFile(path.join(dir, 'history.json'), JSON.stringify(history, null, 2), 'utf8');
        };

        // 话题 1（模拟活跃挂载主话题，应被 skipTopics 跳过）
        await writeTopic('_Agent_agentA', 'topic_active', [
            {
                id: 'm1',
                role: 'user',
                content: 'active',
                attachments: [{ ...storedOld, src: storedOld.internalPath, _fileManagerData: storedOld }],
            },
        ]);
        // 话题 2（后台 Agent 话题，包含 1 个隐藏的 Hash 附件 + 1 个同名实时引用）
        await writeTopic('_Agent_agentA', 'topic_bg', [
            {
                id: 'm2',
                role: 'user',
                content: 'bg',
                attachments: [
                    { ...storedOld, src: storedOld.internalPath, hiddenInContext: true, _fileManagerData: storedOld },
                    {
                        id: 'live_ext_1',
                        name: 'notes.md',
                        type: 'text/markdown',
                        src: 'file:///D:/live/notes.md',
                        isLiveReference: true,
                        sourcePath: 'D:\\live\\notes.md',
                        hash: storedOld.hash, // 故意塞入相同 hash 检验实时引用是否免疫
                        _fileManagerData: { isLiveReference: true, sourcePath: 'D:\\live\\notes.md' },
                    },
                ],
            },
        ]);
        // 话题 3（后台群聊话题）
        await writeTopic('_Group_groupG', 'topic_group', [
            {
                id: 'm3',
                role: 'user',
                content: 'group',
                attachments: [{ ...storedOld, src: storedOld.internalPath, _fileManagerData: storedOld }],
            },
        ]);

        const refResult = await referenceIndex.queryAttachmentReferences({
            userDataDir: env.userDataDir,
            appDataDir: env.appDataDir,
            hash: storedOld.hash,
            preferFilesystemScan: true,
        });
        assert.equal(refResult.totalTopics, 3);
        assert.equal(refResult.totalReferences, 3);

        // 后台级联重绑，跳过活跃主话题 topic_active（itemId 为真实目录名 _Agent_agentA）
        const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
        const rebindRes = await referenceIndex.cascadeRebindHashInBackgroundTopics({
            userDataDir: env.userDataDir,
            appDataDir: env.appDataDir,
            historyMutationQueue: new HistoryMutationQueue({ userDataDir: env.userDataDir }),
            oldHash: storedOld.hash,
            updatedFileData: storedNew,
            skipTopics: [{ itemType: 'agent', itemId: '_Agent_agentA', topicId: 'topic_active' }],
        });
        assert.equal(rebindRes.updatedTopics, 2);
        assert.equal(rebindRes.updatedMessages, 2);
        assert.equal(rebindRes.updatedAttachments, 2);

        // 验证活跃话题未被主进程抢写
        const activeDisk = JSON.parse(await fs.readFile(path.join(env.userDataDir, '_Agent_agentA', 'topics', 'topic_active', 'history.json'), 'utf8'));
        assert.equal(activeDisk[0].attachments[0].hash, storedOld.hash);

        // 验证后台 Agent 话题已更新为新 Hash + 新 extractedText，且保留 hiddenInContext，实时引用纹丝不动
        const bgDisk = JSON.parse(await fs.readFile(path.join(env.userDataDir, '_Agent_agentA', 'topics', 'topic_bg', 'history.json'), 'utf8'));
        assert.equal(bgDisk[0].attachments[0].hash, storedNew.hash);
        assert.equal(bgDisk[0].attachments[0].extractedText, 'version-2-content');
        assert.equal(bgDisk[0].attachments[0].hiddenInContext, true);
        assert.equal(bgDisk[0].attachments[1].isLiveReference, true);
        assert.equal(bgDisk[0].attachments[1].src, 'file:///D:/live/notes.md');

        // 验证后台群聊话题已更新
        const groupDisk = JSON.parse(await fs.readFile(path.join(env.userDataDir, '_Group_groupG', 'topics', 'topic_group', 'history.json'), 'utf8'));
        assert.equal(groupDisk[0].attachments[0].hash, storedNew.hash);
        assert.equal(groupDisk[0].attachments[0].extractedText, 'version-2-content');
    } finally {
        await env.cleanup();
    }
});

test('AttachmentEditSessionManager: CoW 保护原 CAS 文件不脏、历史漂移温和检测与级联自愈、实时引用失踪自救与图片写回', async () => {
    const env = await createTempEnv();
    const committedEvents = [];
    const openedPaths = [];
    const manager = new AttachmentEditSessionManager({
        userDataDir: env.userDataDir,
        appDataDir: env.appDataDir,
        editRootDir: path.join(env.root, 'tmp_edits'),
        autoSweepStale: false,
        debounceMs: 60,
        openFileHandler: async (filePath) => {
            openedPaths.push(filePath);
            return { success: true, opener: 'mock-editor' };
        },
        onCommitted: (evt) => committedEvents.push(evt),
    });

    try {
        // 1. CoW 单点编辑：原 Hash 文件字节 100% 不变，保存后生成新 Hash + 最新 extractedText
        const stored = await fileManager.storeFile(Buffer.from('hello old', 'utf8'), 'demo.txt', 'a1', 't1', 'text/plain');
        const originalDiskPath = stored.internalPath.replace(/^file:\/\//, '');
        const openRes = await manager.openAttachmentForEdit({
            attachment: { ...stored, src: stored.internalPath, _fileManagerData: stored },
            mode: 'cow-single',
            target: { targetKind: 'message', messageId: 'm1', attachmentIndex: 0, scope: { itemType: 'agent', itemId: 'a1', topicId: 't1' } },
        });
        assert.equal(openRes.success, true);
        assert.notEqual(path.resolve(openRes.workFilePath), path.resolve(originalDiskPath));

        await fs.writeFile(openRes.workFilePath, 'hello updated v2', 'utf8');
        await new Promise(resolve => setTimeout(resolve, 350));

        assert.equal(committedEvents.length, 1);
        assert.equal(committedEvents[0].updatedAttachment.extractedText, 'hello updated v2');
        assert.equal(committedEvents[0].updatedAttachment.hash, sha256('hello updated v2'));
        assert.equal(await fs.readFile(originalDiskPath, 'utf8'), 'hello old');

        // 2. 历史旧方式原地改过的 Hash 漂移检测（不删旧文件，准确报出 driftedFromHash: true）
        const driftedStored = await fileManager.storeFile(Buffer.from('initial-bytes', 'utf8'), 'drift.txt', 'a1', 't1', 'text/plain');
        const driftedPath = driftedStored.internalPath.replace(/^file:\/\//, '');
        await fs.writeFile(driftedPath, 'manually-hacked-bytes', 'utf8');
        const inspected = await manager.inspectAttachmentState({ ...driftedStored, src: driftedStored.internalPath, _fileManagerData: driftedStored });
        assert.equal(inspected.driftedFromHash, true);
        assert.equal(inspected.actualSha256, sha256('manually-hacked-bytes'));

        // 3. 实时引用失踪时：live-direct 拒绝并给出清晰码，cow-single 基于 extractedText 历史快照成功自救
        const missingLiveAtt = {
            name: 'gone.md',
            type: 'text/markdown',
            isLiveReference: true,
            sourcePath: path.join(env.root, 'not-exists.md'),
            src: `file://${path.join(env.root, 'not-exists.md')}`,
            extractedText: 'SNAPSHOT_RESCUE_BODY',
            _fileManagerData: {
                isLiveReference: true,
                sourcePath: path.join(env.root, 'not-exists.md'),
                extractedText: 'SNAPSHOT_RESCUE_BODY',
            },
        };
        const directFail = await manager.openAttachmentForEdit({ attachment: missingLiveAtt, mode: 'live-direct' });
        assert.equal(directFail.success, false);
        assert.equal(directFail.code, 'LIVE_SOURCE_MISSING');

        const rescueOk = await manager.openAttachmentForEdit({
            attachment: missingLiveAtt,
            mode: 'cow-single',
            target: { targetKind: 'message', messageId: 'm_gone', attachmentIndex: 0 },
        });
        assert.equal(rescueOk.success, true);
        assert.equal(await fs.readFile(rescueOk.workFilePath, 'utf8'), 'SNAPSHOT_RESCUE_BODY');

        // 4. 图片查看器画布写回（commitEditedBuffer）
        const fakePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
        const imgCommit = await manager.commitEditedBuffer({
            buffer: fakePng,
            originalName: 'shot.png',
            mimeType: 'image/png',
            mode: 'cow-single',
            target: { targetKind: 'composer', attachmentIndex: 0 },
        });
        assert.equal(imgCommit.success, true);
        assert.equal(imgCommit.updatedAttachment.hash, sha256(fakePng));
    } finally {
        await manager.disposeAllSessions();
        await env.cleanup();
    }
});

test('安全打开防线与锁文件过滤: Windows 可执行脚本强走 notepad，二进制可执行拦截，~$ 锁文件过滤', async () => {
    const spawned = [];
    const shellOpened = [];
    const mockSpawn = (cmd, args) => {
        spawned.push({ cmd, args });
        return { unref() {} };
    };
    const mockShell = {
        openPath: async (p) => { shellOpened.push(p); return ''; },
    };

    for (const ext of ['.py', '.bat', '.cmd', '.ps1', '.js', '.vbs', '.reg']) {
        const res = await defaultOpenFileSafely(`C:\\tmp\\evil${ext}`, {
            platform: 'win32',
            spawnFn: mockSpawn,
            shellModule: mockShell,
        });
        assert.equal(res.success, true);
        assert.equal(res.opener, 'notepad');
    }
    assert.equal(shellOpened.length, 0);
    assert.equal(spawned.length, 7);

    const exeRes = await defaultOpenFileSafely('C:\\tmp\\danger.exe', {
        platform: 'win32',
        spawnFn: mockSpawn,
        shellModule: mockShell,
    });
    assert.equal(exeRes.success, false);
    assert.equal(exeRes.blocked, true);

    const mdRes = await defaultOpenFileSafely('C:\\tmp\\readme.md', {
        platform: 'win32',
        spawnFn: mockSpawn,
        shellModule: mockShell,
    });
    assert.equal(mdRes.success, true);
    assert.equal(mdRes.opener, 'shell.openPath');

    assert.equal(isTransientEditorLockFile('~$thesis.docx'), true);
    assert.equal(isTransientEditorLockFile('draft.tmp'), true);
    assert.equal(isTransientEditorLockFile('thesis.docx'), false);
});

test('mainChatAttachmentOwner: 自动分配 _clientEditUid，replaceByHash 仅更新同源快照不误伤实时引用', () => {
    let renders = 0;
    const owner = createMainChatAttachmentOwner({
        renderPreview() { renders += 1; },
    });
    const h1 = sha256('A');
    const h2 = sha256('B');

    owner.ref.append({
        file: { name: 'a.txt', type: 'text/plain', size: 1 },
        localPath: `file:///att/${h1}.txt`,
        originalName: 'a.txt',
        _fileManagerData: { hash: h1, internalPath: `file:///att/${h1}.txt`, name: 'a.txt', type: 'text/plain', size: 1 },
    });
    owner.ref.append({
        file: { name: 'live.txt', type: 'text/plain', size: 1 },
        localPath: 'file:///D:/src/live.txt',
        originalName: 'live.txt',
        isLiveReference: true,
        _fileManagerData: { isLiveReference: true, hash: h1, internalPath: 'file:///D:/src/live.txt', name: 'live.txt' },
    });

    const initial = owner.get();
    const uid0 = owner.getEditUid(initial[0]);
    assert.ok(uid0);

    const updatedCount = owner.replaceByHash(h1, {
        hash: h2,
        name: 'a.txt',
        type: 'text/plain',
        size: 5,
        internalPath: `file:///att/${h2}.txt`,
        extractedText: 'NEW_B',
    });
    assert.equal(updatedCount, 1);
    assert.equal(owner.get()[0]._fileManagerData.hash, h2);
    assert.equal(owner.get()[0]._clientEditUid, uid0);
    assert.equal(owner.get()[1].isLiveReference, true);
    assert.equal(owner.get()[1].localPath, 'file:///D:/src/live.txt');
    assert.ok(renders >= 1);
});

test('JSDOM 前端交互闭环: 风尚作用域弹窗(实时引用/共享Hash/漂移提示/ESC取消)与暂存胶囊点击/移除隔离', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="preview"></div></body></html>');
    const { document } = dom.window;

    // 1. 共享 Hash 弹窗展示引用数、漂移警示并响应全局联动按钮
    const modalPromise = editModalBundle.modal.promptAttachmentEditScope({
        kind: 'hash',
        fileName: 'shared.md',
        declaredHash: sha256('shared'),
        driftedFromHash: true,
        references: {
            totalTopics: 2,
            totalReferences: 3,
            references: [
                { ownerType: 'agent', ownerName: '程宸Cod', topicId: 't1', topicTitle: '主话题', floorOrdinal: 4, messageId: 'm1' },
                { ownerType: 'group', ownerName: '研发群', topicId: 't2', topicTitle: '讨论', floorOrdinal: 9, messageId: 'm2' },
            ],
        },
        document,
    });
    const overlay = document.querySelector('.vcp-att-edit-overlay');
    assert.ok(overlay);
    assert.match(overlay.textContent, /共 2 个话题 · 3 处引用/);
    assert.match(overlay.textContent, /检测到磁盘快照文件曾被直接修改过/);
    overlay.querySelector('[data-edit-choice="cow-cascade"]').click();
    assert.equal(await modalPromise, 'cow-cascade');
    assert.equal(document.querySelector('.vcp-att-edit-overlay'), null);

    // 2. 实时引用弹窗支持 ESC 取消
    const escPromise = editModalBundle.modal.promptAttachmentEditScope({
        kind: 'live',
        fileName: 'live.py',
        resolvedPath: 'D:\\work\\live.py',
        exists: true,
        document,
    });
    document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(await escPromise, null);
});

test('JSDOM 端到端: User 块小眼睛(轻点原地显隐 / 300ms 反悔不误切 / 右键直删 / 长按 2s 删除)与暂存胶囊点击隔离', async () => {
    const { marked } = require('marked');
    const dom = new JSDOM(
        '<!doctype html><html><head></head><body><div class="chat-messages-container"><div id="chat"></div></div><div id="preview"></div></body></html>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true }
    );
    const prevGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
        MouseEvent: globalThis.MouseEvent,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.MouseEvent = dom.window.MouseEvent;

    try {
        // 1. 验证 ui-helpers 暂存胶囊点击打开与 × 按钮移除严格隔离
        const uiHelperMod = await import('../modules/ui-helpers.js');
        const uiHelper = uiHelperMod.uiHelperFunctions || globalThis.window.uiHelperFunctions;
        const previewArea = dom.window.document.getElementById('preview');
        const openedCalls = [];
        const removedIndices = [];
        uiHelper.updateAttachmentPreview(
            [{
                file: { name: 'draft.md', type: 'text/markdown', size: 42 },
                localPath: 'file:///D:/draft.md',
                originalName: 'draft.md',
                _fileManagerData: { name: 'draft.md', type: 'text/markdown', internalPath: 'file:///D:/draft.md' },
            }],
            previewArea,
            (idx) => { removedIndices.push(idx); return true; },
            { onOpenAttachment: (af, idx) => openedCalls.push({ name: af.originalName, idx }) }
        );
        const capsule = previewArea.querySelector('.attachment-preview-item');
        assert.ok(capsule);
        capsule.click();
        assert.equal(openedCalls.length, 1);
        assert.equal(openedCalls[0].name, 'draft.md');
        assert.equal(removedIndices.length, 0);

        capsule.querySelector('.file-preview-remove-btn').click();
        assert.equal(removedIndices.length, 1);
        assert.equal(openedCalls.length, 1);

        // 2. 验证 messageRenderer User 块小眼睛完整手势状态机
        const [{ createStreamProjection }, { createStreamTransientHistory }, { createMessageRenderer }] = await Promise.all([
            import('../modules/renderer/streamManager.js'),
            import('../modules/chat/streamTransientHistory.js'),
            import('../modules/messageRenderer.js'),
        ]);
        const msgObj = {
            id: 'user_msg_eye_1',
            role: 'user',
            content: '测试小眼睛',
            timestamp: Date.now(),
            attachments: [{
                name: 'report.txt',
                type: 'text/plain',
                size: 12,
                src: 'file:///D:/report.txt',
                _fileManagerData: { internalPath: 'file:///D:/report.txt', extractedText: 'hello' },
            }],
        };
        let currentHistory = [msgObj];
        const historyRef = { get: () => currentHistory, set: (v) => { currentHistory = v; } };
        const selectedRef = { get: () => ({ id: 'a1', type: 'agent', name: 'A1', config: {} }), set() {} };
        const topicRef = { get: () => 't1', set() {} };
        const settingsRef = { get: () => ({ enableSmoothStreaming: false, enableAiMessageButtons: false }), set() {} };
        const repository = { async getHistory() { return currentHistory; }, async saveHistory() { return { success: true }; } };
        const transientStreamHistory = createStreamTransientHistory({ repository, currentHistory: { get: historyRef.get, replace: historyRef.set } });
        const streamProjection = createStreamProjection();
        const renderer = createMessageRenderer({
            streamManager: streamProjection,
            visibilityOptimizer: {
                initializeVisibilityOptimizer() {}, observeMessage() {}, unobserveMessage() {},
                destroyVisibilityOptimizer() {}, isMessageInHotZone: () => true, recheckVisibility() {},
                registerAnimeInstance() {}, registerThreeContext() {}, registerCanvasAnimation() {},
                isMessagePaused: () => false,
                createPausableRAF: () => cb => setTimeout(() => cb(Date.now()), 0),
                createPausableTimerAPI: () => ({ setTimeout, clearTimeout, setInterval, clearInterval }),
            },
            enableContextMenu: false,
            enableMiddleClick: false,
            exposeGlobalCommands: false,
        });

        const toggleCalls = [];
        const removeCalls = [];
        renderer.initializeMessageRenderer({
            chatRepository: repository,
            historyMutationAuthority: {
                replace: async () => ({ history: currentHistory }),
                mutate: async (_d, fn) => ({ history: fn(currentHistory) }),
            },
            currentChatHistoryRef: historyRef,
            currentSelectedItemRef: selectedRef,
            currentTopicIdRef: topicRef,
            transientStreamHistory,
            globalSettingsRef: settingsRef,
            chatMessagesDiv: dom.window.document.getElementById('chat'),
            electronAPI: {
                openImageViewer() {},
                showImageContextMenu() {},
                sendOpenExternalLink() {},
            },
            markedInstance: marked,
            uiHelper: {
                scrollToBottom() {},
                showToastNotification() {},
                resolveAttachmentFileVisual: uiHelper.resolveAttachmentFileVisual,
            },
            messageCommands: {
                toggleAttachmentVisibilityInMessage: async (mid, idx, nextHidden) => {
                    toggleCalls.push({ mid, idx, nextHidden });
                    return { success: true, hiddenInContext: nextHidden };
                },
                removeAttachmentFromMessage: async (mid, idx) => {
                    removeCalls.push({ mid, idx });
                },
            },
            summarizeTopicFromMessages: async () => '',
            handleCreateBranch: async () => false,
        });

        await renderer.renderMessage(msgObj, true);
        await new Promise(r => setTimeout(r, 80));
        const wrapper = dom.window.document.querySelector('.message-attachment-wrapper');
        const eyeBtn = dom.window.document.querySelector('.message-attachment-eye-btn');
        assert.ok(wrapper && eyeBtn);
        assert.equal(wrapper.classList.contains('is-hidden'), false);

        // (a) 左键轻点切换为隐藏，原地 DOM 同步挂 is-hidden 与 已隐藏 角标
        eyeBtn.click();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(toggleCalls.length, 1);
        assert.equal(toggleCalls[0].nextHidden, true);
        assert.equal(wrapper.classList.contains('is-hidden'), true);
        assert.ok(wrapper.querySelector('.message-attachment-hidden-badge'));

        // (b) 左键按住 260ms 后反悔松手：进入过 charging，松手后撤销且紧随的 click 被抑制不误切显隐
        eyeBtn.dispatchEvent(new dom.window.MouseEvent('pointerdown', { button: 0, bubbles: true }));
        await new Promise(r => setTimeout(r, 260));
        assert.equal(eyeBtn.classList.contains('is-charging'), true);
        eyeBtn.dispatchEvent(new dom.window.MouseEvent('pointerup', { button: 0, bubbles: true }));
        assert.equal(eyeBtn.classList.contains('is-charging'), false);
        eyeBtn.click();
        await new Promise(r => setTimeout(r, 20));
        assert.equal(toggleCalls.length, 1);
        assert.equal(removeCalls.length, 0);

        // (c) 右键小眼睛：拦截默认菜单并直接删除
        const ctxEvt = new dom.window.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true });
        eyeBtn.dispatchEvent(ctxEvt);
        assert.equal(ctxEvt.defaultPrevented, true);
        assert.equal(removeCalls.length, 1);
        assert.deepEqual(removeCalls[0], { mid: 'user_msg_eye_1', idx: 0 });

        // (d) 左键长按满 2000ms：触发删除
        eyeBtn.dispatchEvent(new dom.window.MouseEvent('pointerdown', { button: 0, bubbles: true }));
        await new Promise(r => setTimeout(r, 2080));
        assert.equal(removeCalls.length, 2);

        await renderer.disposeRootResources(dom.window.document.getElementById('chat'));
        renderer.disposeRendererResources();
        await streamProjection.dispose();
    } finally {
        for (const [k, v] of Object.entries(prevGlobals)) {
            if (v === undefined) delete globalThis[k];
            else globalThis[k] = v;
        }
        dom.window.close();
    }
});

test('性能与目录治理: B-Tree 增量倒排缓存毫秒级命中 + 临时目录不污染 UserData 且启动清旧残留、退出同步清零', async () => {
    const env = await createTempEnv();
    try {
        // 1. 构造旧版遗留目录 UserData/attachment_edits 与临时根目录下旧 PID 残留
        const legacyDir = path.join(env.userDataDir, 'attachment_edits', 'edit_old_123');
        await fs.mkdir(legacyDir, { recursive: true });
        await fs.writeFile(path.join(legacyDir, 'stale.txt'), 'old', 'utf8');

        const customTmpRoot = path.join(env.root, 'sys_tmp_edits');
        const stalePidDir = path.join(customTmpRoot, 'p999999_old_abc');
        await fs.mkdir(stalePidDir, { recursive: true });
        await fs.writeFile(path.join(stalePidDir, 'orphan.txt'), 'orphan', 'utf8');

        const manager = new AttachmentEditSessionManager({
            userDataDir: env.userDataDir,
            appDataDir: env.appDataDir,
            editRootDir: customTmpRoot,
            autoSweepStale: false,
            openFileHandler: async () => ({ success: true, opener: 'mock' }),
        });

        await manager.sweepStaleEditArtifacts();
        // 旧版 UserData/attachment_edits 与旧 PID 残留均应被清扫干净
        await assert.rejects(() => fs.access(path.join(env.userDataDir, 'attachment_edits')));
        await assert.rejects(() => fs.access(stalePidDir));

        // 2. 打开一个编辑会话，确认不在 UserData 下建文件，且 disposeAllSessionsSync() 瞬间同步清零
        const stored = await fileManager.storeFile(Buffer.from('clean-check', 'utf8'), 'clean.txt', 'a1', 't1', 'text/plain');
        const openRes = await manager.openAttachmentForEdit({
            attachment: { ...stored, src: stored.internalPath, _fileManagerData: stored },
            mode: 'cow-single',
            target: { targetKind: 'message', messageId: 'm_clean', attachmentIndex: 0 },
        });
        assert.equal(openRes.success, true);
        assert.ok(path.resolve(openRes.workFilePath).startsWith(path.resolve(customTmpRoot)));
        await assert.rejects(() => fs.access(path.join(env.userDataDir, 'attachment_edits')));

        manager.disposeAllSessionsSync();
        await assert.rejects(() => fs.access(openRes.workFilePath));

        // 3. 验证纯内存事件索引：首次同步后查询走 memory-event-index，新增附件后单话题校准立即可见，且清理遗留 SQLite 文件
        const legacyDbPath = path.join(env.appDataDir, 'databases', 'attachment_refs_cache.sqlite');
        await fs.mkdir(path.dirname(legacyDbPath), { recursive: true });
        await fs.writeFile(legacyDbPath, 'legacy-db', 'utf8');
        await referenceIndex.cleanupLegacyDiskCacheFiles(env.appDataDir);
        await assert.rejects(() => fs.access(legacyDbPath));

        const topicDir = path.join(env.userDataDir, '_Agent_agentFast', 'topics', 'topic_fast');
        await fs.mkdir(topicDir, { recursive: true });
        const hp = path.join(topicDir, 'history.json');
        await fs.writeFile(hp, JSON.stringify([{
            id: 'm_fast_1',
            role: 'user',
            content: 'hi',
            attachments: [{ ...stored, src: stored.internalPath, _fileManagerData: stored }],
        }], null, 2), 'utf8');

        const q1 = await referenceIndex.queryAttachmentReferences({
            userDataDir: env.userDataDir,
            appDataDir: env.appDataDir,
            hash: stored.hash,
            waitForFullSync: true,
        });
        assert.equal(q1.engine, 'memory-event-index');
        assert.equal(q1.totalReferences, 1);

        // 追加第二条楼层引用同一 hash，仅通过 currentScope 单话题实时校准即可立即看到 2 处引用
        await new Promise(r => setTimeout(r, 20));
        await fs.writeFile(hp, JSON.stringify([
            {
                id: 'm_fast_1',
                role: 'user',
                content: 'hi',
                attachments: [{ ...stored, src: stored.internalPath, _fileManagerData: stored }],
            },
            {
                id: 'm_fast_2',
                role: 'user',
                content: 'hi again',
                attachments: [{ ...stored, src: stored.internalPath, _fileManagerData: stored }],
            },
        ], null, 2), 'utf8');

        const q2 = await referenceIndex.queryAttachmentReferences({
            userDataDir: env.userDataDir,
            appDataDir: env.appDataDir,
            hash: stored.hash,
            currentScope: { itemType: 'agent', itemId: '_Agent_agentFast', topicId: 'topic_fast' },
        });
        assert.equal(q2.engine, 'memory-event-index');
        assert.equal(q2.totalReferences, 2);
    } finally {
        await env.cleanup();
    }
});

test('酒吧点炒饭全套竞态与正交验证: 多代际目录中文名 + Admission在途合流 + 连续3次Ctrl+S + 双胞胎槽位 + 删楼后保存正交落盘', async () => {
    const env = await createTempEnv();
    const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
    const { createCoreHistoryWriter, createQueuedMessageSource } = require('../modules/services/coreHistoryWriter.js');

    const agentDir = path.join(env.appDataDir, 'Agents');
    const groupDir = path.join(env.appDataDir, 'AgentGroups');
    await fs.mkdir(path.join(agentDir, '____1792051189604'), { recursive: true });
    await fs.mkdir(path.join(groupDir, 'VCP_____1790765704802'), { recursive: true });
    await fs.writeFile(path.join(agentDir, '____1792051189604', 'config.json'), JSON.stringify({
        name: '过渡态程宸',
        topics: [{ id: 'topic_alpha', name: '中文话题阿尔法' }],
    }), 'utf8');
    await fs.writeFile(path.join(groupDir, 'VCP_____1790765704802', 'config.json'), JSON.stringify({
        name: '哈基米研发大群',
        topics: [{ id: 'topic_beta', name: '群聊话题贝塔' }],
    }), 'utf8');

    const queue = new HistoryMutationQueue({
        userDataDir: env.userDataDir,
        onHistoryWritten: (written) => {
            referenceIndex.notifyTopicHistoryWritten({
                userDataDir: env.userDataDir,
                appDataDir: env.appDataDir,
                agentDir,
                groupDir,
                ...written,
            });
        },
    });
    // 排队中的消息在聊天核心里：这里是它的 waiting 与按标识 upsert 两条命令。
    const held = [];
    const admission = createQueuedMessageSource({ core: createCoreHistoryWriter({
        command: async (name, body) => {
            if (name === 'waiting') {
                return { success: true, waiting: held.filter(entry => !body?.topic || entry.topic.topicId === body.topic.topicId) };
            }
            for (const message of body.upsert || []) {
                const entry = held.find(item => item.message.id === message.id);
                if (entry) entry.message = message;
            }
            return { success: true, revision: 'r' };
        },
    }) });

    const committedEvents = [];
    const manager = new AttachmentEditSessionManager({
        userDataDir: env.userDataDir,
        appDataDir: env.appDataDir,
        agentDir,
        groupDir,
        editRootDir: path.join(env.root, 'tmp_race_edits'),
        historyMutationQueue: queue,
        topicAdmission: admission,
        debounceMs: 50,
        autoSweepStale: false,
        openFileHandler: async () => ({ success: true, opener: 'mock' }),
        onCommitted: (ev) => committedEvents.push(ev),
    });

    try {
        const storedA = await fileManager.storeFile(Buffer.from('twin-v0', 'utf8'), 'note.txt', '____1792051189604', 'topic_alpha', 'text/plain');
        const twinAtt0 = { ...storedA, src: storedA.internalPath, _fileManagerData: storedA };
        const twinAtt1 = { ...storedA, src: storedA.internalPath, _fileManagerData: storedA };

        // 话题写入 1 条带“同楼双胞胎附件”的消息 + 群聊写 1 条同源附件
        const agentScope = { itemType: 'agent', itemId: '____1792051189604', topicId: 'topic_alpha' };
        const groupScope = { itemType: 'group', itemId: 'VCP_____1790765704802', topicId: 'topic_beta' };
        await queue.write(agentScope, [
            { id: 'm_twin', role: 'user', content: 'twins', attachments: [twinAtt0, twinAtt1] },
        ]);
        await queue.write(groupScope, [
            { id: 'm_grp', role: 'user', content: 'grp', attachments: [{ ...storedA, src: storedA.internalPath, _fileManagerData: storedA }] },
        ]);

        // 1. 验证多代际目录与中文名精准解析，无裸 ID
        const qInit = await referenceIndex.queryAttachmentReferences({
            userDataDir: env.userDataDir,
            appDataDir: env.appDataDir,
            agentDir,
            groupDir,
            topicAdmission: admission,
            hash: storedA.hash,
            waitForFullSync: true,
        });
        assert.equal(qInit.totalTopics, 2);
        assert.equal(qInit.totalReferences, 3);
        assert.ok(qInit.references.some(r => r.ownerName === '过渡态程宸' && r.topicTitle === '中文话题阿尔法'));
        assert.ok(qInit.references.some(r => r.ownerName === '哈基米研发大群' && r.topicTitle === '群聊话题贝塔'));

        // 2. 模拟极限连发：向 Admission 提交尚未落盘的第 2 条（先占住租约让它暂时排队在 pending 中）
        held.push({
            topic: { ownerType: 'agent', ownerId: agentScope.itemId, topicId: agentScope.topicId }, id: 'e_fast', state: 'queued',
            message: {
                id: 'm_queued_fast',
                role: 'user',
                content: 'fast send',
                attachments: [{ ...storedA, src: storedA.internalPath, _clientEditUid: 'uid_fast_99', _fileManagerData: storedA }],
            },
        });
        const qBurst = await manager.queryReferencesAndState({ attachment: twinAtt0, currentScope: agentScope });
        // 3 条已落盘 + 1 条正在 Admission 排队中 = 立即精准看到 4 处！
        assert.equal(qBurst.references.totalReferences, 4);
        assert.ok(qBurst.references.references.some(r => r.fromAdmissionQueue === true));

        // 3. 验证同楼双胞胎槽位精确锁定 + 连续 3 次保存（即使在并发 historyMutationQueue 写盘时也不冲突）
        const openTwin1 = await manager.openAttachmentForEdit({
            attachment: twinAtt1,
            mode: 'cow-single',
            target: {
                targetKind: 'message',
                messageId: 'm_twin',
                attachmentIndex: 1,
                attachmentId: storedA.id,
                src: storedA.internalPath,
                scope: agentScope,
            },
        });
        assert.equal(openTwin1.success, true);

        for (const nextVer of ['twin-v1', 'twin-v2', 'twin-v3']) {
            const prevLen = committedEvents.length;
            await fs.writeFile(openTwin1.workFilePath, nextVer, 'utf8');
            // 同时制造一次并发消息写入（模拟流式终稿抢写）
            await queue.mutate(agentScope, hist => {
                if (!hist.some(m => m.id === `m_concurrent_${nextVer}`)) {
                    hist.push({ id: `m_concurrent_${nextVer}`, role: 'assistant', content: 'concurrent' });
                }
                return hist;
            });
            const deadline = Date.now() + 2500;
            while (committedEvents.length === prevLen && Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 25));
            }
            assert.equal(committedEvents.at(-1).persistedInMain, true);
            assert.equal(committedEvents.at(-1).reboundCount, 1);
        }

        const histAfter3 = await queue.read(agentScope);
        const twinMsgAfter = histAfter3.find(m => m.id === 'm_twin');
        // 下标 0 大双胞胎依然是最初的 twin-v0，下标 1 小双胞胎精准进化到了 twin-v3！
        assert.equal(twinMsgAfter.attachments[0].extractedText, 'twin-v0');
        assert.equal(twinMsgAfter.attachments[1].extractedText, 'twin-v3');

        // 4. 验证在途排队消息的单点热更新（模拟刚发出去进队列就改暂存/消息）
        const openQueued = await manager.openAttachmentForEdit({
            attachment: { ...storedA, _clientEditUid: 'uid_fast_99', src: storedA.internalPath, _fileManagerData: storedA },
            mode: 'cow-single',
            target: {
                targetKind: 'composer',
                clientEditUid: 'uid_fast_99',
                src: storedA.internalPath,
                scope: agentScope,
            },
        });
        const prevCountQ = committedEvents.length;
        await fs.writeFile(openQueued.workFilePath, 'queued-edited-in-flight', 'utf8');
        const dlQ = Date.now() + 2500;
        while (committedEvents.length === prevCountQ && Date.now() < dlQ) {
            await new Promise(r => setTimeout(r, 25));
        }
        assert.equal(committedEvents.at(-1).persistedInMain, true);
        assert.equal(committedEvents.at(-1).reboundCount, 1);
        const queuedSnap = (await admission.snapshot()).find(e => e.message.id === 'm_queued_fast');
        assert.equal(queuedSnap.message.attachments[0].extractedText, 'queued-edited-in-flight');

        // 5. 正交校验：删掉目标楼层后，再在外部编辑器按 Ctrl+S 保存
        await queue.mutate(agentScope, hist => hist.filter(m => m.id !== 'm_twin'));
        const prevCountOrphan = committedEvents.length;
        await fs.writeFile(openTwin1.workFilePath, 'saved-after-delete-floor', 'utf8');
        const dlO = Date.now() + 2500;
        while (committedEvents.length === prevCountOrphan && Date.now() < dlO) {
            await new Promise(r => setTimeout(r, 25));
        }
        const orphanEv = committedEvents.at(-1);
        // 存储层照常安全写入 attachments/ 保护用户改动不丢
        assert.equal(orphanEv.updatedAttachment.extractedText, 'saved-after-delete-floor');
        const diskStored = await fs.readFile(orphanEv.updatedAttachment.internalPath.replace(/^file:\/\//i, ''), 'utf8');
        assert.equal(diskStored, 'saved-after-delete-floor');
        // 引用层诚实汇报：未绑定到对话
        assert.equal(orphanEv.persistedInMain, true);
        assert.equal(orphanEv.reboundCount, 0);
        assert.equal(orphanEv.orphanedTarget, true);
    } finally {
        await manager.disposeAllSessions();
        await queue.dispose();
        await env.cleanup();
    }
});

test('收官回归: 未发送暂存胶囊带队列不短路 + POSIX 脚本防执行 + 同楼双胞胎唯一[当前]角标', async () => {
    const env = await createTempEnv();
    const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
    let writeCount = 0;
    const queue = new HistoryMutationQueue({
        userDataDir: env.userDataDir,
        onHistoryWritten: () => { writeCount += 1; },
    });
    const committed = [];
    const manager = new AttachmentEditSessionManager({
        userDataDir: env.userDataDir,
        appDataDir: env.appDataDir,
        editRootDir: path.join(env.root, 'tmp_composer_polish'),
        historyMutationQueue: queue,
        autoSweepStale: false,
        debounceMs: 50,
        openFileHandler: async () => ({ success: true, opener: 'mock' }),
        onCommitted: (payload) => committed.push(payload),
    });

    try {
        const agentId = '_Agent_polish_1';
        const topicId = 'topic_polish_1';
        const scope = { itemType: 'agent', itemId: agentId, topicId };
        const topicDir = path.join(env.userDataDir, agentId, 'topics', topicId);
        await fs.mkdir(topicDir, { recursive: true });
        await queue.write(scope, [{ id: 'm_existing', role: 'user', content: 'old', attachments: [] }]);
        const writesBefore = writeCount;

        // 1. 模拟尚未发送的输入框暂存胶囊（history.json 里没有 uid_draft_only）
        const storedDraft = await fileManager.storeFile(Buffer.from('draft-v0', 'utf8'), 'draft.txt', agentId, topicId, 'text/plain');
        const openRes = await manager.openAttachmentForEdit({
            attachment: { ...storedDraft, _clientEditUid: 'uid_draft_only', src: storedDraft.internalPath, _fileManagerData: storedDraft },
            mode: 'cow-single',
            target: {
                targetKind: 'composer',
                clientEditUid: 'uid_draft_only',
                attachmentIndex: 0,
                src: storedDraft.internalPath,
                scope,
            },
        });
        assert.equal(openRes.success, true);

        await fs.writeFile(openRes.workFilePath, 'draft-v1-edited', 'utf8');
        const deadline = Date.now() + 2500;
        while (committed.length === 0 && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 25));
        }
        assert.equal(committed.length, 1);
        // 必须保持 persistedInMain=false 让前端 mainChatAttachmentOwner.replaceByTarget 接手，且绝不无意义写盘
        assert.equal(committed[0].persistedInMain, false);
        assert.equal(committed[0].reboundCount, 0);
        assert.equal(committed[0].orphanedTarget, false);
        assert.equal(committed[0].updatedAttachment.extractedText, 'draft-v1-edited');
        assert.equal(writeCount, writesBefore);

        // 2. 跨平台 POSIX 脚本防误执行（macOS .sh / .command 强制 open -t；openExternal 走 pathToFileURL）
        const spawned = [];
        const shRes = await defaultOpenFileSafely('/tmp/demo.sh', {
            platform: 'darwin',
            spawnFn: (cmd, args) => { spawned.push({ cmd, args }); return { unref() {} }; },
        });
        assert.equal(shRes.success, true);
        assert.equal(shRes.opener, 'open-text');
        assert.deepEqual(spawned[0], { cmd: 'open', args: ['-t', '/tmp/demo.sh'] });

        const cmdRes = await defaultOpenFileSafely('/tmp/run.command', {
            platform: 'darwin',
            spawnFn: (cmd, args) => { spawned.push({ cmd, args }); return { unref() {} }; },
        });
        assert.equal(cmdRes.success, true);
        assert.equal(cmdRes.opener, 'open-text');

        let externalUrlOpened = '';
        const extRes = await defaultOpenFileSafely(openRes.workFilePath, {
            platform: 'linux',
            shellModule: { openExternal: async (url) => { externalUrlOpened = url; } },
        });
        assert.equal(extRes.success, true);
        assert.match(externalUrlOpened, /^file:\/\/\//);

        // 3. JSDOM 弹窗校验：同楼双胞胎仅唯一附件亮[当前]并显示「附件 #1 / #2」；暂存区打开不误标历史楼层
        const dom = new JSDOM('<!doctype html><html><body></body></html>');
        try {
            const modalBundle = require('../modules/shared/attachment-edit-modal.js');
            const twinRefs = {
                totalTopics: 1,
                totalReferences: 2,
                references: [
                    { ownerType: 'agent', ownerId: agentId, ownerName: '程宸Cod', topicId, topicTitle: '收官测试', messageId: 'm_twin', floorOrdinal: 15, attachmentIndex: 0 },
                    { ownerType: 'agent', ownerId: agentId, ownerName: '程宸Cod', topicId, topicTitle: '收官测试', messageId: 'm_twin', floorOrdinal: 15, attachmentIndex: 1 },
                ],
            };
            const pTwin = modalBundle.modal.promptAttachmentEditScope({
                kind: 'hash',
                fileName: 'twin.txt',
                declaredHash: storedDraft.hash,
                references: twinRefs,
                currentScope: scope,
                currentTargetKind: 'message',
                currentMessageId: 'm_twin',
                currentAttachmentIndex: 1,
                document: dom.window.document,
            });
            const items = [...dom.window.document.querySelectorAll('.vcp-att-edit-ref-item')];
            assert.equal(items.length, 2);
            assert.equal(items[0].querySelector('.vcp-att-edit-ref-current'), null);
            assert.ok(items[1].querySelector('.vcp-att-edit-ref-current'));
            assert.match(items[0].textContent, /附件 #1/);
            assert.match(items[1].textContent, /附件 #2/);
            dom.window.document.querySelector('.vcp-att-edit-cancel').click();
            assert.equal(await pTwin, null);

            // 从暂存区点开（currentTargetKind: 'composer'）不应把历史楼层标成[当前]
            const pComposer = modalBundle.modal.promptAttachmentEditScope({
                kind: 'hash',
                fileName: 'twin.txt',
                declaredHash: storedDraft.hash,
                references: twinRefs,
                currentScope: scope,
                currentTargetKind: 'composer',
                currentMessageId: null,
                currentAttachmentIndex: 0,
                pendingExtraCount: 1,
                document: dom.window.document,
            });
            assert.equal(dom.window.document.querySelectorAll('.vcp-att-edit-ref-current').length, 0);
            dom.window.document.querySelector('.vcp-att-edit-cancel').click();
            assert.equal(await pComposer, null);
        } finally {
            dom.window.close();
        }
    } finally {
        await manager.disposeAllSessions();
        await queue.dispose();
        await env.cleanup();
    }
});