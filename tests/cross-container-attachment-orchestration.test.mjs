import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const require = createRequire(import.meta.url);
const { marked } = require('marked');
const fileManager = require('../modules/fileManager.js');
const referenceIndex = require('../modules/services/attachmentReferenceIndex.js');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue.js');
const { AttachmentEditSessionManager } = require('../modules/services/attachmentEditSessionManager.js');
const bracePathMentions = require('../modules/shared/brace-path-mentions.js');
globalThis.VCPBracePathMentions = bracePathMentions;
const sourceLinkHelper = require('../modules/shared/source-link-helper.js');

const {
    toMessageAttachment,
    toComposerAttachment,
    cloneAttachmentForCopy,
    resolveLiveReferenceMeta,
    areAttachmentListsEquivalent,
} = await import('../modules/renderer/attachmentModelAdapter.js');
const {
    carriesExternalFiles,
    ingestPastedClipboard,
    ingestSystemClipboardAsAttachment,
} = await import('../modules/renderer/attachmentIngestPipeline.js');
const {
    computeFlexSlotInsertion,
    createAttachmentTransferCoordinator,
    getSharedAttachmentTransferCoordinator,
} = await import('../modules/renderer/attachmentTransferCoordinator.js');
const { mountAttachmentSortable, getAttachmentIdentityKey } = await import('../modules/renderer/attachmentSortable.js');
const { createMainChatAttachmentOwner } = await import('../modules/renderer/mainChatAttachmentOwner.js');
const { createMainChatDraftOwner } = await import('../modules/renderer/mainChatDraftOwner.js');
const { createSideChatAttachments } = await import('../modules/renderer/side-chat/attachments.js');
const { createSideChatMessageEditor } = await import('../modules/renderer/side-chat/message-edit.js');
const { createSideChatMessageActions } = await import('../modules/renderer/side-chat/message-actions.js');
const { buildDefaultMessageContent } = await import('../modules/chat/chatContextPipeline.js');

function createRef(initialValue) {
    let value = initialValue;
    return {
        get: () => value,
        set: (next) => { value = next; },
    };
}

async function createTempEnv() {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vcp-cross-att-'));
    const userDataDir = path.join(root, 'UserData');
    const agentsDir = path.join(root, 'Agents');
    await fs.mkdir(userDataDir, { recursive: true });
    await fs.mkdir(agentsDir, { recursive: true });
    await fileManager.initializeFileManager(userDataDir, agentsDir);
    return {
        root,
        userDataDir,
        agentsDir,
        async cleanup() {
            referenceIndex.closeAllIndexStores();
            await fs.rm(root, { recursive: true, force: true });
        },
    };
}

async function loadSortableForWindow(win) {
    const sortableCode = await fs.readFile(
        new URL('../vendor/Sortable.min.js', import.meta.url),
        'utf8'
    );
    win.eval(sortableCode);
    return win.Sortable;
}

async function loadUiHelpersInWindow(win) {
    const uiHelpersCode = await fs.readFile(
        new URL('../modules/ui-helpers.js', import.meta.url),
        'utf8'
    );
    win.eval(uiHelpersCode);
    return win.uiHelperFunctions;
}

function assignRect(el, { left, top, width, height }) {
    const rect = {
        x: left,
        y: top,
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        toJSON() { return this; },
    };
    el.getBoundingClientRect = () => rect;
    return rect;
}

test('1. 附件身份对称转换、左上角 Cutout-Ring 三态实时引用徽章渲染与空 User 块出站上下文三态校准', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="preview"></div></body></html>', {
        url: 'https://vcpchat.local/',
        pretendToBeVisual: true,
        runScripts: 'outside-only',
    });
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    try {
        const uiHelper = await loadUiHelpersInWindow(dom.window);

        // 1A. CAS 独立快照 + 特殊透明字符文件名
        const specialName = '零宽\u200B_引号\'"_管道|测试 🚀.rs';
        const casMsg = toMessageAttachment({
            id: 'attachment_abc123',
            name: specialName,
            type: 'text/rust',
            size: 512,
            hash: 'abc123deadbeef',
            internalPath: 'file:///D:/UserData/attachments/abc123deadbeef.rs',
            extractedText: 'fn main() {}',
            hiddenInContext: true,
            _clientEditUid: 'uid_cas_1',
        }, { preserveUid: true, preserveHidden: true });

        assert.equal(casMsg.isLiveReference, false);
        assert.equal(casMsg.hash, 'abc123deadbeef');
        assert.equal(casMsg.hiddenInContext, true);
        assert.equal(casMsg._clientEditUid, 'uid_cas_1');
        assert.equal(resolveLiveReferenceMeta(casMsg).badgeKind, null);

        // Message -> Composer -> Message 无损往返
        const casComposer = toComposerAttachment(casMsg, { preserveUid: true });
        assert.equal(casComposer._clientEditUid, 'uid_cas_1');
        assert.equal(casComposer.originalName, specialName);
        const casBackToMsg = toMessageAttachment(casComposer, { preserveUid: true });
        assert.equal(casBackToMsg.hash, 'abc123deadbeef');
        assert.equal(casBackToMsg.extractedText, 'fn main() {}');

        // 1B. 三类 LiveReference (workspace / note / external + binarySkipped / oversizePathOnly)
        const wsRaw = {
            id: 'live_ws_1',
            name: 'engine.ts',
            type: 'text/typescript',
            size: 2048,
            isLiveReference: true,
            liveSource: 'workspace',
            sourcePath: 'D:/workspace/project/engine.ts',
            internalPath: 'file:///D:/workspace/project/engine.ts',
            workspaceRef: { workspaceId: 'ws_vcpchat', alias: 'vcpchat', relPath: 'engine.ts' },
            _clientEditUid: 'uid_ws_1',
        };
        const noteRaw = {
            id: 'live_note_1',
            name: '日记草稿.md',
            type: 'text/markdown',
            isLiveReference: true,
            liveSource: 'note',
            sourcePath: 'D:/DailyNote/assistant/2026-12-25.md',
            internalPath: 'file:///D:/DailyNote/assistant/2026-12-25.md',
            _clientEditUid: 'uid_note_1',
        };
        const extOversizeRaw = {
            id: 'live_ext_1',
            name: 'huge_dump.sql',
            type: 'application/sql',
            size: 9 * 1024 * 1024,
            isLiveReference: true,
            liveSource: 'external',
            sourcePath: 'E:/Backups/huge_dump.sql',
            internalPath: 'file:///E:/Backups/huge_dump.sql',
            oversizePathOnly: true,
            binarySkipped: true,
            _clientEditUid: 'uid_ext_1',
        };

        for (const [raw, expectedKind] of [
            [wsRaw, 'workspace'],
            [noteRaw, 'note'],
            [extOversizeRaw, 'external'],
        ]) {
            const msgShape = toMessageAttachment(raw, { preserveUid: true });
            const compShape = toComposerAttachment(msgShape, { preserveUid: true });
            const roundTrip = toMessageAttachment(compShape, { preserveUid: true });
            const meta = resolveLiveReferenceMeta(roundTrip);

            assert.equal(roundTrip.isLiveReference, true);
            assert.equal(roundTrip.hash, null);
            assert.equal(meta.badgeKind, expectedKind);
            assert.equal(roundTrip.sourcePath, raw.sourcePath);
            if (expectedKind === 'workspace') {
                assert.deepEqual(roundTrip.workspaceRef, raw.workspaceRef);
            }
            if (expectedKind === 'external') {
                assert.equal(roundTrip.oversizePathOnly, true);
                assert.equal(roundTrip.binarySkipped, true);
            }

            // Copy 模式必须重铸全新 _clientEditUid，杜绝双胞胎串扰
            const copied = cloneAttachmentForCopy(roundTrip, { targetShape: 'message' });
            assert.notEqual(getAttachmentIdentityKey(copied), getAttachmentIdentityKey(roundTrip));
            assert.equal(copied.isLiveReference, true);
            assert.equal(resolveLiveReferenceMeta(copied).badgeKind, expectedKind);
        }

        // 1C. 暂存区胶囊左上角 Cutout-Ring 微徽章 DOM 核验（CAS 快照无徽章，三类实时引用精确挂载对应修饰类）
        const previewArea = dom.window.document.getElementById('preview');
        const previewEntries = [casMsg, wsRaw, noteRaw, extOversizeRaw].map(a => toComposerAttachment(a, { preserveUid: true }));
        uiHelper.updateAttachmentPreview(previewEntries, previewArea, () => {}, {
            allowSingleItemDrag: true,
        });
        const pills = [...previewArea.querySelectorAll('.attachment-preview-item')];
        assert.equal(pills.length, 4);
        assert.equal(pills[0].querySelector('.vcp-att-live-badge'), null, 'CAS 独立快照不应出现实时引用角标');
        assert.ok(pills[1].querySelector('.vcp-att-live-badge--workspace'), '工作区实时引用应渲染靛青徽章');
        assert.ok(pills[2].querySelector('.vcp-att-live-badge--note'), '笔记实时引用应渲染琥珀徽章');
        assert.ok(pills[3].querySelector('.vcp-att-live-badge--external'), '外部源文件实时引用应渲染翠绿徽章');

        // 1D. 空 User 块出站请求文本三态精准分流
        const emptyNoAtt = await buildDefaultMessageContent({
            message: { role: 'user', content: '', attachments: [] },
            electronAPI: null,
            includeAttachmentFrames: false,
        });
        assert.deepEqual(emptyNoAtt, [{ type: 'text', text: '(空消息)' }]);

        const emptyAllHidden = await buildDefaultMessageContent({
            message: {
                role: 'user',
                content: '   ',
                attachments: [{ name: 'secret.md', type: 'text/markdown', extractedText: 'HIDDEN_BODY', hiddenInContext: true }],
            },
            electronAPI: null,
            includeAttachmentFrames: false,
        });
        assert.deepEqual(emptyAllHidden, [{ type: 'text', text: '(用户消息中的附件已从上下文隐藏)' }]);

        const nonHiddenInline = await buildDefaultMessageContent({
            message: {
                role: 'user',
                content: '',
                attachments: [{ name: 'photo.png', type: 'image/png', src: 'file:///photo.png' }],
            },
            electronAPI: null,
            includeAttachmentFrames: false,
        });
        assert.match(nonHiddenInline[0].text, /\[附加图片: file:\/\/\/photo\.png\]/);
    } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        dom.window.close();
    }
});

test('2. 剪贴板粘贴三语境契约矩阵 (composer / message-edit / explicit-attachment) 与系统剪贴板直转附件', async () => {
    const pastedCalls = [];
    const droppedCalls = [];
    const mockChatAPI = {
        async handleFilePaste(agentId, topicId, payload) {
            pastedCalls.push({ agentId, topicId, payload });
            return {
                success: true,
                attachment: {
                    id: `att_${pastedCalls.length}`,
                    name: `pasted_${pastedCalls.length}.${payload.extension || 'png'}`,
                    type: `image/${payload.extension || 'png'}`,
                    internalPath: `file:///pasted_${pastedCalls.length}.${payload.extension || 'png'}`,
                    hash: `hash_${pastedCalls.length}`,
                    extractedText: null,
                },
            };
        },
        async handleTextPasteAsFile(agentId, topicId, text) {
            pastedCalls.push({ agentId, topicId, text });
            return {
                success: true,
                attachment: {
                    id: `txt_${pastedCalls.length}`,
                    name: `pasted_${pastedCalls.length}.txt`,
                    type: 'text/plain',
                    internalPath: `file:///pasted_${pastedCalls.length}.txt`,
                    hash: `txt_hash_${pastedCalls.length}`,
                    extractedText: text,
                },
            };
        },
        async handleFileDrop(agentId, topicId, filesPayload) {
            droppedCalls.push({ agentId, topicId, filesPayload });
            return filesPayload.map((f, idx) => ({
                success: true,
                attachment: {
                    id: `drop_${idx}`,
                    name: f.name,
                    type: f.type,
                    internalPath: `file:///${f.name}`,
                    hash: `drop_hash_${idx}`,
                },
            }));
        },
        getPathForFile: () => '',
        async readImageFromClipboard() {
            return { data: 'iVBORw0KGgoAAAANSUhEUg==', extension: 'png' };
        },
        async readTextFromClipboard() {
            return '来自系统剪贴板的纯文本片段';
        },
    };

    const makeTextClipboard = (text) => ({
        items: [{ kind: 'string', type: 'text/plain' }],
        getData: (type) => (type === 'text/plain' ? text : ''),
    });
    const makeImageClipboard = () => ({
        items: [{
            kind: 'file',
            type: 'image/png',
            getAsFile: () => ({
                name: 'clip.png',
                type: 'image/png',
                size: 4,
                arrayBuffer: async () => new Uint8Array([137, 80, 78, 71]).buffer,
            }),
        }],
        getData: () => '',
    });

    // 语境 A (composer): <=2000 字直通输入，>2000 字自动转 .txt 附件
    const shortComp = await ingestPastedClipboard({
        clipboardData: makeTextClipboard('短文本不转附件'),
        contextMode: 'composer',
        chatAPI: mockChatAPI,
        agentId: 'a1',
        topicId: 't1',
    });
    assert.equal(shortComp.intercepted, false);

    const longText = '龙'.repeat(2400);
    const longComp = await ingestPastedClipboard({
        clipboardData: makeTextClipboard(longText),
        contextMode: 'composer',
        chatAPI: mockChatAPI,
        agentId: 'a1',
        topicId: 't1',
    });
    assert.equal(longComp.intercepted, true);
    assert.equal(longComp.attachments.length, 1);
    assert.equal(longComp.attachments[0].extractedText, longText);

    // 语境 B (message-edit): 4500 字长文本严禁劫持为附件！但粘贴图片/文件正常拦截为附件
    const longEdit = await ingestPastedClipboard({
        clipboardData: makeTextClipboard('编'.repeat(4500)),
        contextMode: 'message-edit',
        chatAPI: mockChatAPI,
        agentId: 'a1',
        topicId: 't1',
    });
    assert.equal(longEdit.intercepted, false, '消息编辑框内粘贴 >2000 字长文本必须作为正文直通，严禁转附件');

    const imgEdit = await ingestPastedClipboard({
        clipboardData: makeImageClipboard(),
        contextMode: 'message-edit',
        chatAPI: mockChatAPI,
        agentId: 'a1',
        topicId: 't1',
    });
    assert.equal(imgEdit.intercepted, true);
    assert.equal(imgEdit.attachments[0].name, 'clip.png');

    // 语境 C (explicit-attachment): 聚焦附件卡按 Ctrl+V 时，即便 10 个字的短文本也直接存为 .txt 附件
    const explicitShort = await ingestPastedClipboard({
        clipboardData: makeTextClipboard('短句显式转附件'),
        contextMode: 'explicit-attachment',
        chatAPI: mockChatAPI,
        agentId: 'a1',
        topicId: 't1',
    });
    assert.equal(explicitShort.intercepted, true);
    assert.equal(explicitShort.attachments[0].extractedText, '短句显式转附件');

    // 右键菜单无焦点读取系统剪贴板：优先位图，位图为空时回退纯文本，全空返回 empty: true
    const sysImg = await ingestSystemClipboardAsAttachment({
        chatAPI: mockChatAPI,
        agentId: 'a1',
        topicId: 't1',
    });
    assert.equal(sysImg.empty, false);
    assert.equal(sysImg.attachments[0].type, 'image/png');

    const sysTxt = await ingestSystemClipboardAsAttachment({
        chatAPI: {
            ...mockChatAPI,
            readImageFromClipboard: async () => null,
        },
        agentId: 'a1',
        topicId: 't1',
    });
    assert.equal(sysTxt.empty, false);
    assert.equal(sysTxt.attachments[0].extractedText, '来自系统剪贴板的纯文本片段');

    const sysEmpty = await ingestSystemClipboardAsAttachment({
        chatAPI: {
            ...mockChatAPI,
            readImageFromClipboard: async () => null,
            readTextFromClipboard: async () => '   ',
        },
        agentId: 'a1',
        topicId: 't1',
    });
    assert.equal(sysEmpty.empty, true);
});

test('3. 真实 SortableJS 跨容器自由拖拽全矩阵: 单卡起拖 → 0附件空泡(Move)、Ctrl复制重铸UID(+复制角标)、跨主窗/副屏暂存区互投、Esc中途无损取消与离屏冷壳唤醒', async () => {
    const env = await createTempEnv();
    const dom = new JSDOM(
        `<!doctype html><html><body>
            <div class="chat-messages-container"><div id="mainChat"></div></div>
            <div id="mainInputCard"><div id="mainPreview"></div><button id="mainAttach"></button></div>
            <div class="side-chat-composer" id="sideComposer">
                <div id="sidePreview"></div>
                <textarea id="sideInput"></textarea>
                <button id="sideAttach"></button>
                <button id="sideEmo"></button>
            </div>
        </body></html>`,
        { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const savedGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
        getComputedStyle: globalThis.getComputedStyle,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.getComputedStyle = dom.window.getComputedStyle;

    let renderer = null;
    let streamProjection = null;
    let mainAttachmentOwner = null;
    let mainDraftOwner = null;
    let sideAttachments = null;
    let unregisterMainComposerZone = null;
    try {
        await loadSortableForWindow(dom.window);
        const uiHelper = await loadUiHelpersInWindow(dom.window);
        const [
            { createStreamProjection },
            { createStreamTransientHistory },
            { createMessageRenderer },
            { chatManager },
        ] = await Promise.all([
            import('../modules/renderer/streamManager.js'),
            import('../modules/chat/streamTransientHistory.js'),
            import('../modules/messageRenderer.js'),
            import('../modules/chatManager.js'),
        ]);

        const agentId = 'agent_cross';
        const topicId = 'topic_cross';
        await fs.mkdir(path.join(env.agentsDir, agentId), { recursive: true });
        await fs.writeFile(
            path.join(env.agentsDir, agentId, 'config.json'),
            JSON.stringify({ name: 'CrossAgent', topics: [{ id: topicId, name: '主话题' }] }),
            'utf8'
        );

        const mutationQueue = new HistoryMutationQueue({
            userDataDir: env.userDataDir,
        });

        const initialHistory = [
            {
                id: 'u_single',
                role: 'user',
                content: '单卡源楼层',
                timestamp: 1000,
                attachments: [
                    {
                        id: 'live_ws_card',
                        name: 'kernel.rs',
                        type: 'text/rust',
                        src: 'file:///D:/ws/kernel.rs',
                        internalPath: 'file:///D:/ws/kernel.rs',
                        isLiveReference: true,
                        liveSource: 'workspace',
                        sourcePath: 'D:/ws/kernel.rs',
                        workspaceRef: { workspaceId: 'ws1', alias: 'core', relPath: 'kernel.rs' },
                        hiddenInContext: true,
                        _clientEditUid: 'uid_origin_kernel',
                        _fileManagerData: {
                            name: 'kernel.rs',
                            type: 'text/rust',
                            internalPath: 'file:///D:/ws/kernel.rs',
                            sourcePath: 'D:/ws/kernel.rs',
                            isLiveReference: true,
                            liveSource: 'workspace',
                            workspaceRef: { workspaceId: 'ws1', alias: 'core', relPath: 'kernel.rs' },
                        },
                    },
                ],
            },
            {
                id: 'u_empty',
                role: 'user',
                content: '',
                timestamp: 2000,
                attachments: [],
            },
        ];
        await mutationQueue.replace({ itemId: agentId, itemType: 'agent', topicId }, initialHistory);

        const historyRef = createRef(structuredClone(initialHistory));
        const selectedRef = createRef({
            id: agentId,
            type: 'agent',
            name: 'CrossAgent',
            config: { agentDataPath: path.join(env.agentsDir, agentId) },
        });
        const topicRef = createRef(topicId);
        const settingsRef = createRef({
            enableSmoothStreaming: false,
            enableAiMessageButtons: false,
            enableUserChatBubbleUi: true,
        });

        const repository = {
            getHistory: (id, _ty, tId) => mutationQueue.read({ itemId: id, itemType: 'agent', topicId: tId }),
            saveHistory: (id, _ty, tId, hist) => mutationQueue.replace({ itemId: id, itemType: 'agent', topicId: tId }, hist),
        };
        const historyMutationAuthority = {
            mutate: (desc, transform, opts) => mutationQueue.mutate(desc, transform, opts),
            replace: (desc, hist, opts) => mutationQueue.replace(desc, hist, opts),
        };

        const chatRoot = dom.window.document.getElementById('mainChat');
        const mainInputCard = dom.window.document.getElementById('mainInputCard');
        const mainPreview = dom.window.document.getElementById('mainPreview');
        const mainAttachBtn = dom.window.document.getElementById('mainAttach');
        const messageInput = dom.window.document.createElement('textarea');
        const sendMessageBtn = dom.window.document.createElement('button');
        mainInputCard.append(messageInput, sendMessageBtn);

        const coordinator = getSharedAttachmentTransferCoordinator();

        mainDraftOwner = createMainChatDraftOwner();
        mainAttachmentOwner = createMainChatAttachmentOwner({
            getScope: () => ({ itemId: agentId, itemType: 'agent', topicId }),
            addToInactiveDraft: () => {},
            renderPreview: (files, removeAt, opts, pending) => {
                if (opts?.skipDomRebuild) return;
                uiHelper.updateAttachmentPreview(files, mainPreview, removeAt, {
                    getFiles: mainAttachmentOwner.get,
                    pendingFiles: pending,
                    allowSingleItemDrag: true,
                    mountSortable: (area) => mountAttachmentSortable({
                        container: area,
                        itemSelector: '.attachment-preview-item:not([aria-busy])',
                        ignoreSelector: '.file-preview-remove-btn',
                        electronAPI: {},
                        transferCoordinator: coordinator,
                        transferEndpoint: {
                            endpointKey: 'main-composer',
                            surface: 'main',
                            kind: 'composer',
                            getScope: () => ({ itemId: agentId, itemType: 'agent', topicId }),
                            getAttachment: (i, uid) => mainAttachmentOwner.getAt(i, uid),
                            canRemoveSource: () => !mainAttachBtn.disabled,
                            removeSource: async ({ sourceIndex, sourceUid }) =>
                                mainAttachmentOwner.removeByUidOrIndex(sourceIndex, sourceUid),
                        },
                        onReorder: ({ fromIndex, toIndex, orderedUids }) =>
                            mainAttachmentOwner.reorder(fromIndex, toIndex, { orderedUids, skipDomRebuild: true }),
                    }),
                });
            },
        });

        unregisterMainComposerZone = coordinator.registerDropZone({
            resolveHit(hitEl) {
                if (!mainInputCard.contains(hitEl) && !mainPreview.contains(hitEl)) return null;
                return {
                    endpointKey: 'main-composer',
                    surface: 'main',
                    kind: 'composer',
                    scope: { itemType: 'agent', itemId: agentId, topicId },
                    highlightElement: mainInputCard,
                    itemsContainer: mainPreview,
                    itemSelector: '.attachment-preview-item:not([aria-busy])',
                    locked: false,
                    async acceptTransfer({ mode, attachment, sourceIndex, sourceUid, sourceEndpoint, insertIndex }) {
                        const entry = mode === 'copy'
                            ? cloneAttachmentForCopy(attachment, { targetShape: 'composer' })
                            : toComposerAttachment(attachment, { preserveUid: true });
                        if (!mainAttachmentOwner.insertAt(insertIndex, [entry])) return false;
                        if (mode === 'move' && sourceEndpoint?.removeSource) {
                            await sourceEndpoint.removeSource({ sourceIndex, sourceUid });
                        }
                        return true;
                    },
                };
            },
        });

        sideAttachments = createSideChatAttachments({
            chatCapabilities: { electronAPI: {}, uiHelper },
            descriptor: { child: { itemId: agentId, topicId: 'sidechat_1_cross' } },
            attachBtn: dom.window.document.getElementById('sideAttach'),
            emoticonBtn: dom.window.document.getElementById('sideEmo'),
            previewArea: dom.window.document.getElementById('sidePreview'),
            textarea: dom.window.document.getElementById('sideInput'),
            dropTarget: dom.window.document.getElementById('sideComposer'),
            getWindow: () => dom.window,
            transferCoordinator: coordinator,
        });

        streamProjection = createStreamProjection();
        renderer = createMessageRenderer({
            streamManager: streamProjection,
            enableRenderWorker: false,
            enableOffscreenEviction: false,
            visibilityOptimizer: {
                initializeVisibilityOptimizer() {},
                observeMessage() {},
                unobserveMessage() {},
                recheckVisibility() {},
                destroyVisibilityOptimizer() {},
            },
        });

        const transientStreamHistory = createStreamTransientHistory({
            repository,
            currentHistory: { get: historyRef.get, replace: historyRef.set },
        });

        chatManager.init({
            refs: {
                currentSelectedItemRef: selectedRef,
                currentTopicIdRef: topicRef,
                currentChatHistoryRef: historyRef,
                attachedFilesRef: mainAttachmentOwner.ref,
                globalSettingsRef: settingsRef,
            },
            modules: {
                messageRenderer: renderer,
                streamManager: streamProjection,
            },
            attachmentOwner: mainAttachmentOwner,
            draftOwner: mainDraftOwner,
            elements: {
                chatMessagesDiv: chatRoot,
                messageInput,
                sendMessageBtn,
                attachFileBtn: mainAttachBtn,
                attachmentPreviewArea: mainPreview,
            },
            electronAPI: {
                async getEmoticonLibrary() { return []; },
            },
            uiHelper,
            chatRepository: repository,
            historyMutationAuthority,
            mainRendererFunctions: {
                updateAttachmentPreview: () => {},
            },
        });

        renderer.initializeMessageRenderer({
            chatRepository: repository,
            historyMutationAuthority,
            currentChatHistoryRef: historyRef,
            currentSelectedItemRef: selectedRef,
            currentTopicIdRef: topicRef,
            transientStreamHistory,
            globalSettingsRef: settingsRef,
            chatMessagesDiv: chatRoot,
            electronAPI: {
                async getEmoticonLibrary() { return []; },
            },
            markedInstance: marked,
            uiHelper,
            summarizeTopicFromMessages: async () => '',
            handleCreateBranch: async () => {},
            messageCommands: {
                processFilesData: (...a) => chatManager.processFilesData(...a),
                addAttachmentsToMessage: (...a) => chatManager.addAttachmentsToMessage(...a),
                insertAttachmentsToMessage: (...a) => chatManager.insertAttachmentsToMessage(...a),
                transferAttachmentBetweenMessages: (...a) => chatManager.transferAttachmentBetweenMessages(...a),
                isMessageAttachmentLocked: (...a) => chatManager.isMessageAttachmentLocked(...a),
                removeAttachmentFromMessage: (...a) => chatManager.removeAttachmentFromMessage(...a),
                toggleAttachmentVisibilityInMessage: (...a) => chatManager.toggleAttachmentVisibilityInMessage(...a),
                replaceAttachmentInMessage: (...a) => chatManager.replaceAttachmentInMessage(...a),
                reorderAttachmentsInMessage: (...a) => chatManager.reorderAttachmentsInMessage(...a),
            },
        });

        for (const msg of historyRef.get()) {
            await renderer.renderMessage(msg, true);
        }
        await new Promise(r => setTimeout(r, 60));

        // 验证已发消息文件卡片渲染左上角工作区实时引用微徽章
        const singleCardEl = chatRoot.querySelector('[data-message-id="u_single"] .message-attachment-wrapper');
        assert.ok(singleCardEl, 'u_single 应渲染单张附件卡');
        assert.equal(singleCardEl.dataset.liveRef, 'workspace');
        assert.ok(singleCardEl.querySelector('.vcp-att-live-badge--workspace'), '已发消息卡片左上角应渲染工作区 Cutout-Ring 徽章');

        // 布置几何坐标并打通 JSDOM elementFromPoint
        const refreshLayout = () => {
            const u1 = chatRoot.querySelector('[data-message-id="u_single"]');
            const u2 = chatRoot.querySelector('[data-message-id="u_empty"]');
            if (u1) {
                assignRect(u1, { left: 0, top: 0, width: 300, height: 80 });
                const md1 = u1.querySelector('.md-content');
                if (md1) assignRect(md1, { left: 0, top: 0, width: 300, height: 80 });
                const att1 = u1.querySelector('.message-attachments');
                if (att1) {
                    assignRect(att1, { left: 10, top: 10, width: 140, height: 48 });
                    [...att1.querySelectorAll('.message-attachment-wrapper')].forEach((el, idx) => {
                        assignRect(el, { left: 10 + idx * 130, top: 10, width: 120, height: 44 });
                    });
                }
            }
            if (u2) {
                assignRect(u2, { left: 0, top: 120, width: 300, height: 60 });
                const md2 = u2.querySelector('.md-content');
                if (md2) assignRect(md2, { left: 0, top: 120, width: 300, height: 60 });
                const att2 = u2.querySelector('.message-attachments');
                if (att2) {
                    assignRect(att2, { left: 10, top: 126, width: 260, height: 48 });
                    [...att2.querySelectorAll('.message-attachment-wrapper')].forEach((el, idx) => {
                        assignRect(el, { left: 10 + idx * 130, top: 126, width: 120, height: 44 });
                    });
                }
            }
            assignRect(mainInputCard, { left: 0, top: 240, width: 320, height: 80 });
            assignRect(mainPreview, { left: 10, top: 245, width: 300, height: 46 });
            [...mainPreview.querySelectorAll('.attachment-preview-item')].forEach((el, idx) => {
                assignRect(el, { left: 10 + idx * 110, top: 245, width: 100, height: 38 });
            });
            const sideComp = dom.window.document.getElementById('sideComposer');
            const sidePrev = dom.window.document.getElementById('sidePreview');
            assignRect(sideComp, { left: 400, top: 240, width: 320, height: 80 });
            assignRect(sidePrev, { left: 410, top: 245, width: 300, height: 46 });
            [...sidePrev.querySelectorAll('.attachment-preview-item')].forEach((el, idx) => {
                assignRect(el, { left: 410 + idx * 110, top: 245, width: 100, height: 38 });
            });
        };
        refreshLayout();
        dom.window.document.elementFromPoint = (x, y) => {
            refreshLayout();
            if (x >= 400 && y >= 240) return dom.window.document.getElementById('sideComposer');
            if (x < 350 && y >= 240) return mainInputCard;
            if (y >= 115 && y <= 190) {
                const u2 = chatRoot.querySelector('[data-message-id="u_empty"]');
                return u2?.querySelector('.md-content') || u2;
            }
            if (y >= 0 && y <= 90) {
                const u1 = chatRoot.querySelector('[data-message-id="u_single"]');
                return u1?.querySelector('.message-attachment-wrapper') || u1?.querySelector('.md-content') || u1;
            }
            return dom.window.document.body;
        };

        const simulateCrossDrag = async (cardEl, startPos, targetPos, { ctrlKey = false, pressEscape = false } = {}) => {
            refreshLayout();
            cardEl.dispatchEvent(new dom.window.MouseEvent('pointerdown', {
                bubbles: true, cancelable: true, button: 0, clientX: startPos.x, clientY: startPos.y, ctrlKey,
            }));
            await new Promise(r => setTimeout(r, 20));
            dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointermove', {
                bubbles: true, cancelable: true, button: 0, clientX: startPos.x + 12, clientY: startPos.y + 12, ctrlKey,
            }));
            await new Promise(r => setTimeout(r, 15));
            dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointermove', {
                bubbles: true, cancelable: true, button: 0, clientX: targetPos.x, clientY: targetPos.y, ctrlKey,
            }));
            await new Promise(r => setTimeout(r, 15));

            if (pressEscape) {
                dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
                    key: 'Escape', bubbles: true, cancelable: true,
                }));
                await new Promise(r => setTimeout(r, 25));
                return;
            }

            const copyBadgeVisible = Boolean(dom.window.document.querySelector('.vcp-att-copy-mode-badge'));
            dom.window.document.dispatchEvent(new dom.window.MouseEvent('pointerup', {
                bubbles: true, cancelable: true, button: 0, clientX: targetPos.x, clientY: targetPos.y, ctrlKey,
            }));
            await new Promise(r => setTimeout(r, 70));
            return { copyBadgeVisible };
        };

        // 3A. Esc 中途取消：从 u_single 拖到 u_empty 上方按 Escape -> 零落盘变更、高亮清除
        await simulateCrossDrag(
            chatRoot.querySelector('[data-message-id="u_single"] .message-attachment-wrapper'),
            { x: 40, y: 25 },
            { x: 50, y: 140 },
            { pressEscape: true }
        );
        assert.equal(historyRef.get()[0].attachments.length, 1, 'Esc 取消后源楼层附件不得丢失');
        assert.equal(historyRef.get()[1].attachments.length, 0, 'Esc 取消后目标楼层不得写入');
        assert.equal(dom.window.document.querySelector('.is-attachment-drop-target'), null);

        // 3B. 单卡楼层 u_single -> 0 附件空泡 u_empty (Move)：单事务双楼层原子搬家，保留 _clientEditUid / hiddenInContext / workspaceRef
        await simulateCrossDrag(
            chatRoot.querySelector('[data-message-id="u_single"] .message-attachment-wrapper'),
            { x: 40, y: 25 },
            { x: 50, y: 140 },
            { ctrlKey: false }
        );
        const diskAfterMove = await repository.getHistory(agentId, 'agent', topicId);
        assert.equal(diskAfterMove[0].attachments.length, 0, 'Move 后源单卡楼层应退化为空附件数组');
        assert.equal(diskAfterMove[1].attachments.length, 1, '0 附件空泡应成功接收单卡投递');
        assert.equal(diskAfterMove[1].attachments[0]._clientEditUid, 'uid_origin_kernel', 'Move 必须保留原 _clientEditUid');
        assert.equal(diskAfterMove[1].attachments[0].hiddenInContext, true, 'Move 必须保留上下文显隐状态');
        assert.deepEqual(diskAfterMove[1].attachments[0].workspaceRef, { workspaceId: 'ws1', alias: 'core', relPath: 'kernel.rs' });

        // 3C. 按住 Ctrl 从 u_empty 拖回 u_single (Copy)：显示 + 复制 角标，u_empty 原卡不动，u_single 获得重铸 UID 独立副本
        const copyRes = await simulateCrossDrag(
            chatRoot.querySelector('[data-message-id="u_empty"] .message-attachment-wrapper'),
            { x: 40, y: 140 },
            { x: 50, y: 30 },
            { ctrlKey: true }
        );
        assert.equal(copyRes.copyBadgeVisible, true, '按住 Ctrl 跨容器拖拽时幽灵卡应显示 + 复制 徽章');
        const diskAfterCopy = await repository.getHistory(agentId, 'agent', topicId);
        assert.equal(diskAfterCopy[1].attachments.length, 1, 'Copy 模式不得移除源楼层附件');
        assert.equal(diskAfterCopy[0].attachments.length, 1, 'Copy 模式应在目标楼层插入副本');
        assert.notEqual(
            diskAfterCopy[0].attachments[0]._clientEditUid,
            diskAfterCopy[1].attachments[0]._clientEditUid,
            'Copy 副本必须铸造全新 _clientEditUid'
        );

        // 3D. 从已发楼层 u_single 拖入主窗输入框暂存区 -> 再拖入副屏 Side-Chat 暂存区 -> 再拖回 u_empty 指定槽位 0
        const movedUid = diskAfterCopy[0].attachments[0]._clientEditUid;
        await simulateCrossDrag(
            chatRoot.querySelector('[data-message-id="u_single"] .message-attachment-wrapper'),
            { x: 40, y: 25 },
            { x: 60, y: 265 },
            { ctrlKey: false }
        );
        assert.equal(historyRef.get()[0].attachments.length, 0, '拖入主窗暂存区后原楼层已移除');
        assert.equal(mainAttachmentOwner.get().length, 1, '主窗暂存区应接收该胶囊');
        assert.equal(mainAttachmentOwner.get()[0]._clientEditUid, movedUid, '移回暂存区保持同一 _clientEditUid');

        await simulateCrossDrag(
            mainPreview.querySelector('.attachment-preview-item'),
            { x: 40, y: 260 },
            { x: 460, y: 265 },
            { ctrlKey: false }
        );
        assert.equal(mainAttachmentOwner.get().length, 0, '跨屏移出后主窗暂存区清空');
        assert.equal(sideAttachments.getFiles().length, 1, '副屏暂存区成功接收跨屏胶囊');

        await simulateCrossDrag(
            dom.window.document.querySelector('#sidePreview .attachment-preview-item'),
            { x: 430, y: 260 },
            { x: 12, y: 140 },
            { ctrlKey: false }
        );
        assert.equal(sideAttachments.getFiles().length, 0, '从副屏暂存区拖入主窗楼层后副屏暂存区已移除');
        assert.equal(historyRef.get()[1].attachments.length, 2, '目标楼层现拥有 2 张卡片');

        // 3E. 离屏冷壳唤醒契约核验 (offscreenHoldKey + acquireOffscreenHold)
        const isolatedCoord = createAttachmentTransferCoordinator({ doc: dom.window.document });
        let coldHeldCount = 0;
        let coldReleasedCount = 0;
        const coldZoneEl = dom.window.document.createElement('div');
        dom.window.document.body.appendChild(coldZoneEl);
        assignRect(coldZoneEl, { left: 700, top: 0, width: 200, height: 80 });
        isolatedCoord.registerDropZone({
            resolveHit(hitEl) {
                if (hitEl !== coldZoneEl) return null;
                return {
                    endpointKey: 'cold-msg-200',
                    surface: 'main',
                    kind: 'message',
                    highlightElement: coldZoneEl,
                    offscreenHoldKey: 'cold-msg-200',
                    acquireOffscreenHold: () => {
                        coldHeldCount += 1;
                        return () => { coldReleasedCount += 1; };
                    },
                    acceptTransfer: async () => true,
                };
            },
        });
        const prevFromPoint = dom.window.document.elementFromPoint;
        dom.window.document.elementFromPoint = () => coldZoneEl;
        const fakeSourceContainer = dom.window.document.createElement('div');
        assignRect(fakeSourceContainer, { left: 0, top: 0, width: 50, height: 50 });
        isolatedCoord.beginDrag({
            sourceEndpoint: { endpointKey: 'src-1', canRemoveSource: () => true },
            sourceContainer: fakeSourceContainer,
            attachment: { name: 'wake.md', type: 'text/markdown', src: 'file:///wake.md' },
            initialEvent: { clientX: 10, clientY: 10 },
        });
        dom.window.document.dispatchEvent(new dom.window.MouseEvent('mousemove', {
            bubbles: true, clientX: 750, clientY: 30,
        }));
        assert.equal(coldHeldCount, 1, '悬停离屏冷壳时应立即触发 hold() 唤醒');
        isolatedCoord.cancelDrag();
        assert.equal(coldReleasedCount, 1, '结束或取消拖拽时必须对称释放冷壳 hold 锁');
        dom.window.document.elementFromPoint = prevFromPoint;
        isolatedCoord.dispose();
    } finally {
        unregisterMainComposerZone?.();
        sideAttachments?.dispose?.();
        mainDraftOwner?.dispose?.();
        mainAttachmentOwner?.dispose?.();
        await streamProjection?.dispose?.();
        const cr = dom.window.document?.getElementById?.('mainChat');
        if (cr) await renderer?.disposeRootResources?.(cr);
        renderer?.disposeRendererResources?.();
        Object.assign(globalThis, savedGlobals);
        dom.window.close();
        await env.cleanup();
    }
});

test('4. 已发 User 消息阅读态 & 编辑态全闭环: 直拖乐观占位、聚焦卡 Ctrl+V 定点插槽、编辑态同步0-await保存、纯附件保存、@浮层补全与 @{路径} 展开/坏引号阻断保草稿', async () => {
    const dom = new JSDOM(
        `<!doctype html><html><body>
            <div class="chat-messages-container"><div id="chat"></div></div>
        </body></html>`,
        { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const savedGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
        getComputedStyle: globalThis.getComputedStyle,
        VCPSourceLinkHelper: globalThis.VCPSourceLinkHelper,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.getComputedStyle = dom.window.getComputedStyle;
    globalThis.VCPSourceLinkHelper = sourceLinkHelper;

    let renderer = null;
    let streamProjection = null;
    let dropGateResolve = null;
    try {
        await loadSortableForWindow(dom.window);
        const uiHelper = await loadUiHelpersInWindow(dom.window);
        const toasts = [];
        uiHelper.showToastNotification = (message, type) => toasts.push({ message, type });

        const [
            { createStreamProjection },
            { createStreamTransientHistory },
            { createMessageRenderer },
        ] = await Promise.all([
            import('../modules/renderer/streamManager.js'),
            import('../modules/chat/streamTransientHistory.js'),
            import('../modules/messageRenderer.js'),
        ]);

        let history = [
            {
                id: 'u_edit_1',
                role: 'user',
                content: '初始消息正文',
                timestamp: 1000,
                attachments: [
                    {
                        id: 'att_init_1',
                        name: 'alpha.md',
                        type: 'text/markdown',
                        src: 'file:///alpha.md',
                        internalPath: 'file:///alpha.md',
                        hash: 'hash_alpha',
                        extractedText: 'ALPHA',
                        _clientEditUid: 'uid_alpha',
                    },
                ],
            },
        ];

        const historyRef = createRef(history);
        const selectedRef = createRef({ id: 'agent_edit', type: 'agent', name: 'EditorAgent' });
        const topicRef = createRef('topic_edit');
        const settingsRef = createRef({ enableUserChatBubbleUi: true });

        const dropGatePromise = new Promise(resolve => { dropGateResolve = resolve; });

        const mockAPI = {
            getPathForFile: (f) => f._realPath || '',
            handleFileDrop: async (_agentId, _topicId, filesPayload) => {
                await dropGatePromise;
                return filesPayload.map((f, i) => ({
                    success: true,
                    attachment: {
                        id: `path_att_${i}`,
                        name: f.name || path.basename(f.path || 'file.ts'),
                        type: f.type || 'text/typescript',
                        internalPath: `file:///${String(f.path || f.name).replace(/\\/g, '/')}`,
                        sourcePath: f.path || '',
                        isLiveReference: Boolean(f.path),
                        liveSource: f.linkMode === 'source' ? 'external' : 'workspace',
                        workspaceRef: f.linkMode === 'source' ? null : { workspaceId: 'ws_1', alias: 'vcpchat', relPath: f.name },
                    },
                }));
            },
            handleTextPasteAsFile: async (_agentId, _topicId, text) => ({
                success: true,
                attachment: {
                    id: 'paste_att_1',
                    name: 'clip_snippet.txt',
                    type: 'text/plain',
                    internalPath: 'file:///clip_snippet.txt',
                    hash: 'hash_clip',
                    extractedText: text,
                },
            }),
            listWorkspaces: async () => ({
                activeWorkspaceId: 'ws_1',
                workspaces: [{ id: 'ws_1', alias: 'vcpchat', path: 'D:/ws', enabled: true }],
            }),
            searchWorkspaceFiles: async (query) => ({
                results: [
                    {
                        name: `matched_${query || 'all'}.js`,
                        relPath: `modules/matched_${query || 'all'}.js`,
                        alias: 'vcpchat',
                        path: `D:/ws/matched_${query || 'all'}.js`,
                    },
                ],
            }),
            resolveSourceLinks: async (_agentId, _topicId, rawPaths) => {
                if (rawPaths.some(p => p.includes('missing'))) {
                    return {
                        attachments: [],
                        oversizeCandidates: [],
                        errors: [{ path: rawPaths[0], error: '文件不存在' }],
                    };
                }
                return {
                    attachments: rawPaths.map((p, idx) => ({
                        id: `brace_${idx}`,
                        name: path.basename(p),
                        type: 'text/plain',
                        internalPath: `file:///${p.replace(/\\/g, '/')}`,
                        sourcePath: p,
                        isLiveReference: true,
                        liveSource: 'external',
                    })),
                    oversizeCandidates: [],
                    errors: [],
                };
            },
            selectFilesToSend: async () => ({
                attachments: [{
                    id: 'picked_1',
                    name: 'picked_doc.md',
                    type: 'text/markdown',
                    internalPath: 'file:///picked_doc.md',
                    hash: 'hash_picked',
                }],
            }),
            readImageFromClipboard: async () => null,
            readTextFromClipboard: async () => '右键剪贴板文本附件',
        };

        const repository = {
            getHistory: async () => structuredClone(history),
            saveHistory: async (_id, _ty, _tId, next) => {
                history = structuredClone(next);
                return { success: true };
            },
        };
        const historyMutationAuthority = {
            async mutate(_desc, transform) {
                const next = transform(structuredClone(history));
                history = structuredClone(next);
                return { history: structuredClone(history) };
            },
            async replace(_desc, next) {
                history = structuredClone(next);
                return { history: structuredClone(history) };
            },
            track() {},
        };

        const chatRoot = dom.window.document.getElementById('chat');
        const transientStreamHistory = createStreamTransientHistory({
            repository,
            currentHistory: { get: historyRef.get, replace: historyRef.set },
        });
        streamProjection = createStreamProjection();
        renderer = createMessageRenderer({
            streamManager: streamProjection,
            enableRenderWorker: false,
            enableOffscreenEviction: false,
            visibilityOptimizer: {
                initializeVisibilityOptimizer() {},
                observeMessage() {},
                unobserveMessage() {},
                recheckVisibility() {},
                destroyVisibilityOptimizer() {},
            },
        });

        const insertAttachmentsToMessage = async (messageId, incoming, { insertIndex = null, preserveUid = false } = {}) => {
            const converted = incoming.map(item => toMessageAttachment(item, { preserveUid }));
            await historyMutationAuthority.mutate({}, latest => latest.map(m => {
                if (m.id !== messageId) return m;
                const nextAtts = [...(m.attachments || [])];
                const idx = Number.isInteger(insertIndex) ? Math.max(0, Math.min(nextAtts.length, insertIndex)) : nextAtts.length;
                nextAtts.splice(idx, 0, ...converted);
                return { ...m, attachments: nextAtts };
            }));
            historyRef.set(structuredClone(history));
            const updated = historyRef.get().find(m => m.id === messageId);
            await renderer.updateMessageUI(messageId, updated);
            return { success: true, message: updated };
        };

        renderer.initializeMessageRenderer({
            chatRepository: repository,
            historyMutationAuthority,
            currentChatHistoryRef: historyRef,
            currentSelectedItemRef: selectedRef,
            currentTopicIdRef: topicRef,
            transientStreamHistory,
            globalSettingsRef: settingsRef,
            chatMessagesDiv: chatRoot,
            electronAPI: {
                ...mockAPI,
                async getEmoticonLibrary() { return []; },
            },
            markedInstance: marked,
            uiHelper,
            summarizeTopicFromMessages: async () => '',
            handleCreateBranch: async () => {},
            messageCommands: {
                insertAttachmentsToMessage,
                removeAttachmentFromMessage: async () => ({ success: true }),
                isMessageAttachmentLocked: () => ({ locked: false, reason: '' }),
            },
        });

        await renderer.renderMessage(historyRef.get()[0], true);
        await new Promise(r => setTimeout(r, 60));

        // 4A. 阅读态外部文件直拖：在 attachFilesByPaths 返回前必须立即渲染乐观 .message-attachment-pending-card 占位，完成后消除占位并落盘
        const msgEl = chatRoot.querySelector('[data-message-id="u_edit_1"]');
        const dropEvent = new dom.window.Event('drop', { bubbles: true, cancelable: true });
        dropEvent.dataTransfer = {
            types: ['Files'],
            files: [{ name: 'live_drop.ts', type: 'text/typescript', size: 128, _realPath: 'D:/workspace/project/live_drop.ts' }],
        };
        msgEl.querySelector('.md-content').dispatchEvent(dropEvent);
        await new Promise(r => setTimeout(r, 10));
        assert.ok(
            msgEl.querySelector('.message-attachment-pending-card'),
            '阅读态拖入文件解析期间必须立刻渲染乐观加载占位卡'
        );
        dropGateResolve();
        await new Promise(r => setTimeout(r, 40));
        assert.equal(chatRoot.querySelector('.message-attachment-pending-card'), null, '落盘后占位卡必须自动清理');
        assert.deepEqual(
            historyRef.get()[0].attachments.map(a => a.name),
            ['alpha.md', 'live_drop.ts']
        );
        assert.equal(historyRef.get()[0].attachments[1].isLiveReference, true);

        // 4B. 聚焦第 0 张附件卡片按 Ctrl+V：新粘贴附件应精确插入到第 1 号槽位（紧随聚焦卡之后）
        const firstCard = chatRoot.querySelector('[data-message-id="u_edit_1"] .message-attachment-wrapper');
        const pasteEvt = new dom.window.Event('paste', { bubbles: true, cancelable: true });
        pasteEvt.clipboardData = {
            items: [{ kind: 'string', type: 'text/plain' }],
            getData: (t) => (t === 'text/plain' ? '插在alpha后面的笔记' : ''),
        };
        firstCard.dispatchEvent(pasteEvt);
        await new Promise(r => setTimeout(r, 40));
        assert.deepEqual(
            historyRef.get()[0].attachments.map(a => a.name),
            ['alpha.md', 'clip_snippet.txt', 'live_drop.ts'],
            '聚焦卡片 Ctrl+V 必须精确插在当前聚焦卡之后'
        );

        // 4C. 右键菜单核验：双列紧凑文案「添加附件」（4字）与「剪贴板粘贴」（5字）不撑宽网格
        const liveBubble = chatRoot.querySelector('[data-message-id="u_edit_1"]');
        liveBubble.dispatchEvent(new dom.window.MouseEvent('contextmenu', {
            bubbles: true, cancelable: true, clientX: 20, clientY: 20,
        }));
        const menuEl = dom.window.document.getElementById('chatContextMenu');
        const addAttMenuEl = menuEl?.querySelector('[data-context-action="add-message-attachments"]');
        const pasteAttMenuEl = menuEl?.querySelector('[data-context-action="paste-clipboard-attachment"]');
        assert.ok(addAttMenuEl, '右键菜单应暴露添加附件项');
        assert.ok(pasteAttMenuEl, '右键菜单应暴露剪贴板粘贴项');
        assert.equal(addAttMenuEl.textContent.trim(), '添加附件');
        assert.equal(pasteAttMenuEl.textContent.trim(), '剪贴板粘贴');

        // 4C-bis. 真实 messageRenderer DropZone 近邻磁吸：指针落在 chatRoot 行间隙（距 user .md-content 下沿 14px）仍点亮 .md-content 虚框
        const realMd = liveBubble.querySelector('.md-content');
        liveBubble.getBoundingClientRect = () => ({ left: 20, top: 60, right: 560, bottom: 112, width: 540, height: 52 });
        realMd.getBoundingClientRect = () => ({ left: 240, top: 60, right: 560, bottom: 112, width: 320, height: 52 });
        const origElementFromPoint = dom.window.document.elementFromPoint;
        dom.window.document.elementFromPoint = () => chatRoot;
        const sharedCoord = getSharedAttachmentTransferCoordinator();
        const dummyOrigin = dom.window.document.createElement('div');
        dummyOrigin.getBoundingClientRect = () => ({ left: 20, top: 400, right: 520, bottom: 450, width: 500, height: 50 });
        dom.window.document.body.appendChild(dummyOrigin);
        sharedCoord.beginDrag({
            sourceEndpoint: {
                endpointKey: 'main-composer-probe',
                surface: 'main',
                kind: 'composer',
                getScope: () => ({ itemType: 'agent', itemId: 'agent_edit', topicId: 'topic_edit' }),
                canRemoveSource: () => true,
            },
            sourceContainer: dummyOrigin,
            dragItemEl: dummyOrigin,
            sourceIndex: 0,
            sourceUid: 'probe_uid',
            attachment: { name: 'probe.md', type: 'text/markdown', _clientEditUid: 'probe_uid' },
            initialEvent: { clientX: 100, clientY: 420 },
        });
        dom.window.document.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 300, clientY: 126 }));
        assert.equal(realMd.classList.contains('is-attachment-drop-target'), true, '真实 messageRenderer 在近邻 14px 磁吸区内必须向 .md-content 挂载虚框类');
        sharedCoord.cancelDrag();
        dummyOrigin.remove();
        dom.window.document.elementFromPoint = origElementFromPoint;

        // 点击「编辑消息」进入编辑态
        const editMenuBtn = [...menuEl.querySelectorAll('.context-menu-item')].find(el => el.textContent.includes('编辑消息'));
        editMenuBtn.click();

        const editingBubble = chatRoot.querySelector('[data-message-id="u_edit_1"]');
        assert.equal(editingBubble.classList.contains('message-item-editing'), true);
        const editBar = editingBubble.querySelector('.message-edit-attachments-bar');
        assert.ok(editBar, '编辑态应挂载可见底部附件编排栏 .message-edit-attachments-bar');
        assert.equal(editBar.querySelectorAll('.attachment-preview-item').length, 3);
        assert.ok(editBar.querySelector('.vcp-att-live-badge'), '编辑态附件栏必须保留 uiHelper 渲染的实时引用左上角微章');
        // 4D. 编辑态 @ 搜索浮层补全：输入 @ker 弹出候选，按 Escape 仅关闭浮层而不退出消息编辑态；再次输入 @ker 按 Enter 选中并剥离 @ker
        const editTextarea = editingBubble.querySelector('.message-edit-textarea');
        editTextarea.value = '请审阅 @ker';
        editTextarea.selectionStart = editTextarea.value.length;
        editTextarea.selectionEnd = editTextarea.value.length;
        editTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 130)); // debounce 90ms
        let popup = dom.window.document.querySelector('.vcp-mention-suggestion-popup');
        assert.ok(popup && popup.style.display !== 'none', '输入 @ker 应弹出工作区/笔记引用浮层');

        editTextarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        assert.equal(editingBubble.classList.contains('message-item-editing'), true, '浮层打开时按 Escape 只关浮层不得误退编辑态');

        editTextarea.value = '请审阅 @ker';
        editTextarea.selectionStart = editTextarea.value.length;
        editTextarea.selectionEnd = editTextarea.value.length;
        editTextarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
        await new Promise(r => setTimeout(r, 130));
        editTextarea.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        await new Promise(r => setTimeout(r, 30));
        assert.equal(editTextarea.value, '请审阅 ', '@补全选中后应干净剥离 @query 文本');
        assert.equal(editBar.querySelectorAll('.attachment-preview-item').length, 4, '@补全选中项应推入编辑态草稿附件栏');

        // 4E. 未闭合坏引号 @{"unclosed 阻断保存且100%保留编辑框草稿；修复为 @{"D:/ext/a.txt" | "D:/ext/b.txt"} 后展开落盘
        editTextarea.value = '测试坏语法 @{"D:/ext/unclosed.txt';
        const saveBtn = editingBubble.querySelector('.message-edit-controls button');
        await saveBtn.onclick();
        assert.equal(editingBubble.classList.contains('message-item-editing'), true, '未闭合 @{"" 必须阻断提交并留在编辑态');
        assert.equal(editTextarea.value, '测试坏语法 @{"D:/ext/unclosed.txt', '阻断后编辑框文字不得丢失');

        editTextarea.value = '展开双路径 @{"D:/ext/one.txt" | "D:/ext/two.txt"}';
        await saveBtn.onclick();
        await new Promise(r => setTimeout(r, 40));
        assert.equal(editingBubble.classList.contains('message-item-editing'), false);
        assert.equal(historyRef.get()[0].content, '展开双路径');
        assert.deepEqual(
            historyRef.get()[0].attachments.map(a => a.name),
            ['alpha.md', 'clip_snippet.txt', 'live_drop.ts', 'matched_ker.js', 'one.txt', 'two.txt']
        );

        // 4F. 纯附件变更（文字零改动 + 无 @{ 语法）：点击保存必须 0-await 同帧乐观收起编辑框并持久化新附件列表
        editingBubble.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
        const menuEl2 = dom.window.document.getElementById('chatContextMenu');
        [...menuEl2.querySelectorAll('.context-menu-item')].find(el => el.textContent.includes('编辑消息')).click();
        const bar2 = editingBubble.querySelector('.message-edit-attachments-bar');
        // 删除第一张 alpha.md，不改任何文字
        bar2.querySelector('.attachment-preview-item .file-preview-remove-btn').click();
        const saveBtn2 = editingBubble.querySelector('.message-edit-controls button');
        const savePromise = saveBtn2.onclick();
        // 同步同帧断言：无需 await，编辑框已乐观收起！
        assert.equal(
            editingBubble.querySelector('.message-edit-textarea'),
            null,
            '无 @{ 语法时点击保存必须在同一同步帧乐观关闭编辑框'
        );
        await savePromise;
        assert.equal(historyRef.get()[0].attachments[0].name, 'clip_snippet.txt', '纯附件删除在文字未改动时也必须成功持久化');
    } finally {
        dropGateResolve?.();
        await streamProjection?.dispose?.();
        const cr = dom.window.document?.getElementById?.('chat');
        if (cr) await renderer?.disposeRootResources?.(cr);
        renderer?.disposeRendererResources?.();
        Object.assign(globalThis, savedGlobals);
        dom.window.close();
    }
});

test('5. 四大深水并发竞态与外部编辑器跨楼层/跨暂存区搬家 Ctrl+S 追踪防线', async () => {
    const env = await createTempEnv();
    const dom = new JSDOM(
        '<!doctype html><html><body><div class="chat-messages-container"><div id="chat"></div></div><div id="preview"></div></body></html>',
        { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const savedGlobals = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        NodeFilter: globalThis.NodeFilter,
        HTMLElement: globalThis.HTMLElement,
        MutationObserver: globalThis.MutationObserver,
        getComputedStyle: globalThis.getComputedStyle,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.NodeFilter = dom.window.NodeFilter;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.MutationObserver = dom.window.MutationObserver;
    globalThis.getComputedStyle = dom.window.getComputedStyle;

    let editSessionManager = null;
    try {
        const uiHelper = await loadUiHelpersInWindow(dom.window);
        const { chatManager } = await import('../modules/chatManager.js');

        const agentId = 'agent_race';
        const topicId = 'topic_race';
        await fs.mkdir(path.join(env.agentsDir, agentId), { recursive: true });
        await fs.writeFile(
            path.join(env.agentsDir, agentId, 'config.json'),
            JSON.stringify({ name: 'RaceAgent', topics: [{ id: topicId, name: '竞态话题' }] }),
            'utf8'
        );

        const storedDoc = await fileManager.storeFile(
            Buffer.from('ORIGINAL_V1_BODY', 'utf8'),
            'movable.md',
            agentId,
            topicId,
            'text/markdown'
        );

        const mutationQueue = new HistoryMutationQueue({
            userDataDir: env.userDataDir,
        });

        const initialHistory = [
            {
                id: 'floor_1',
                role: 'user',
                content: '第一楼',
                timestamp: 1000,
                attachments: [
                    {
                        id: storedDoc.id,
                        name: 'movable.md',
                        type: 'text/markdown',
                        src: storedDoc.internalPath,
                        internalPath: storedDoc.internalPath,
                        hash: storedDoc.hash,
                        extractedText: storedDoc.extractedText,
                        _clientEditUid: 'uid_movable_track',
                        _fileManagerData: { ...storedDoc, _clientEditUid: 'uid_movable_track' },
                    },
                ],
            },
            {
                id: 'floor_2',
                role: 'user',
                content: '第二楼',
                timestamp: 2000,
                attachments: [],
            },
        ];
        await mutationQueue.replace({ itemId: agentId, itemType: 'agent', topicId }, initialHistory);

        const historyRef = createRef(structuredClone(initialHistory));
        const selectedRef = createRef({ id: agentId, type: 'agent', name: 'RaceAgent' });
        const topicRef = createRef(topicId);
        const settingsRef = createRef({});

        // 5A. 模拟 HISTORY_CONFLICT 并发写盘冲突：首次 mutate 抛 HISTORY_CONFLICT 并同时追加一条并发 AI 回复，核验自动纯函数重试零丢数据
        let injectConflictOnce = true;
        const historyMutationAuthority = {
            async mutate(desc, transform, opts) {
                if (injectConflictOnce) {
                    injectConflictOnce = false;
                    await mutationQueue.mutate(desc, latest => [
                        ...latest,
                        { id: 'concurrent_ai_reply', role: 'assistant', content: '流式并发落盘回复', timestamp: 3000 },
                    ]);
                    const err = new Error('Simulated CAS conflict');
                    err.code = 'HISTORY_CONFLICT';
                    throw err;
                }
                return mutationQueue.mutate(desc, transform, opts);
            },
            replace: (desc, hist, opts) => mutationQueue.replace(desc, hist, opts),
        };
        const repository = {
            getHistory: (id, _ty, tId) => mutationQueue.read({ itemId: id, itemType: 'agent', topicId: tId }),
            saveHistory: (id, _ty, tId, hist) => mutationQueue.replace({ itemId: id, itemType: 'agent', topicId: tId }, hist),
        };

        const previewEl = dom.window.document.getElementById('preview');
        const mainOwner = createMainChatAttachmentOwner({
            getScope: () => ({ itemId: agentId, itemType: 'agent', topicId }),
            addToInactiveDraft: () => {},
            renderPreview: (files, removeAt) => uiHelper.updateAttachmentPreview(files, previewEl, removeAt),
        });

        chatManager.init({
            refs: {
                currentSelectedItemRef: selectedRef,
                currentTopicIdRef: topicRef,
                currentChatHistoryRef: historyRef,
                attachedFilesRef: mainOwner.ref,
                globalSettingsRef: settingsRef,
            },
            modules: {
                messageRenderer: {
                    updateMessageUI: async () => {},
                    renderMessage: async () => null,
                },
                streamManager: {
                    isMessageActive: () => false,
                },
            },
            attachmentOwner: mainOwner,
            elements: {
                chatMessagesDiv: dom.window.document.getElementById('chat'),
                messageInput: dom.window.document.createElement('textarea'),
                sendMessageBtn: dom.window.document.createElement('button'),
                attachFileBtn: dom.window.document.createElement('button'),
                attachmentPreviewArea: previewEl,
            },
            electronAPI: {},
            uiHelper,
            chatRepository: repository,
            historyMutationAuthority,
            mainRendererFunctions: {
                updateAttachmentPreview: () => {},
            },
        });

        // 执行跨楼层 Move (floor_1 -> floor_2)：将遭遇首次 HISTORY_CONFLICT，随后自动重试成功且保留 concurrent_ai_reply！
        const moveRes = await chatManager.transferAttachmentBetweenMessages({
            sourceMessageId: 'floor_1',
            targetMessageId: 'floor_2',
            sourceIndex: 0,
            sourceUid: 'uid_movable_track',
            attachment: historyRef.get()[0].attachments[0],
            insertIndex: 0,
            mode: 'move',
        });
        assert.equal(moveRes.success, true, '遭遇 HISTORY_CONFLICT 时应自动重试并成功提交跨楼层转移');
        const diskAfterConflictRetry = await repository.getHistory(agentId, 'agent', topicId);
        assert.ok(
            diskAfterConflictRetry.some(m => m.id === 'concurrent_ai_reply'),
            'CAS 冲突重试绝不能冲掉并发落盘的 AI 回复'
        );
        assert.equal(diskAfterConflictRetry.find(m => m.id === 'floor_1').attachments.length, 0);
        assert.equal(diskAfterConflictRetry.find(m => m.id === 'floor_2').attachments[0]._clientEditUid, 'uid_movable_track');

        // 5B. 外部编辑器跨楼层搬家追踪：以原目标 floor_1 打开编辑会话（模拟搬家前已打开外部编辑器），按 Ctrl+S 后自动跨楼寻回 floor_2 更新！
        const committedEvents = [];
        let workingCopyPath = null;
        editSessionManager = new AttachmentEditSessionManager({
            userDataDir: env.userDataDir,
            appDataDir: env.root,
            agentDir: env.agentsDir,
            editRootDir: path.join(env.root, 'edits'),
            historyMutationQueue: mutationQueue,
            autoSweepStale: false,
            openFileHandler: async (filePath) => {
                workingCopyPath = filePath;
                return { success: true, opener: 'mock-editor' };
            },
            onCommitted: (payload) => committedEvents.push(payload),
        });

        const openRes = await editSessionManager.openAttachmentForEdit({
            attachment: {
                id: storedDoc.id,
                name: 'movable.md',
                type: 'text/markdown',
                src: storedDoc.internalPath,
                internalPath: storedDoc.internalPath,
                hash: storedDoc.hash,
                isLiveReference: false,
            },
            mode: 'cow-single',
            target: {
                targetKind: 'message',
                messageId: 'floor_1', // 故意指向搬家前的原楼层 floor_1！
                attachmentIndex: 0,
                clientEditUid: 'uid_movable_track',
                scope: { itemType: 'agent', itemId: agentId, topicId },
            },
        });
        assert.equal(openRes.success, true);
        assert.ok(workingCopyPath);

        // 修改临时编辑副本并触发 _processSessionChange
        await fs.writeFile(workingCopyPath, 'UPDATED_AFTER_CROSS_FLOOR_MOVE_V2', 'utf8');
        await editSessionManager._processSessionChange(editSessionManager.sessions.get(openRes.sessionId));

        assert.equal(committedEvents.length, 1);
        assert.equal(committedEvents[0].orphanedTarget, false, '同话题跨楼层搬家后按 clientEditUid 应精准寻回而非判孤儿');
        assert.equal(committedEvents[0].reboundCount, 1);

        const diskAfterExternalSave = await repository.getHistory(agentId, 'agent', topicId);
        const floor2Att = diskAfterExternalSave.find(m => m.id === 'floor_2').attachments[0];
        assert.equal(floor2Att.extractedText, 'UPDATED_AFTER_CROSS_FLOOR_MOVE_V2');
        assert.notEqual(floor2Att.hash, storedDoc.hash, 'CoW 落盘应切换至新 SHA-256 哈希');

        // 5C. 外部编辑器卡片被移回输入框暂存区后的 orphanedTarget 热更新兜底
        mainOwner.insertAt(0, [toComposerAttachment(floor2Att, { preserveUid: true })]);
        const replacedInComposer = mainOwner.replaceByTarget(
            { clientEditUid: 'uid_movable_track' },
            {
                ...floor2Att,
                hash: 'hash_v3_in_composer',
                extractedText: 'V3_HOT_REBOUND_IN_COMPOSER',
            }
        );
        assert.equal(replacedInComposer, true, '卡片从消息楼层拖回暂存区后，外部编辑器保存应通过 clientEditUid 原地热更新暂存胶囊');
        assert.equal(mainOwner.get()[0].hash, 'hash_v3_in_composer');

        mainOwner.dispose();
        await chatManager.dispose();
    } finally {
        await editSessionManager?.disposeAllSessions?.();
        await editSessionManager?.dispose?.();
        editSessionManager?.disposeSync?.();
        Object.assign(globalThis, savedGlobals);
        dom.window.close();
        await env.cleanup();
    }
});

test('6. 副屏 Side-Chat 编辑态纯附件提交、副屏右键菜单增补/流式写保护锁与多行 Flex 插槽几何定位', async () => {
    const dom = new JSDOM(
        `<!doctype html><html><body>
            <div id="sideRoot">
                <div class="message-item user" data-message-id="sm_1">
                    <div class="md-content">副屏提问</div>
                </div>
            </div>
        </body></html>`,
        { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' }
    );
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    try {
        // 6A. carriesExternalFiles 与 areAttachmentListsEquivalent 确定性边界
        assert.equal(carriesExternalFiles({ types: ['text/plain'] }), false);
        assert.equal(carriesExternalFiles({ types: ['Files'] }), true);
        const listA = [toMessageAttachment({ name: 'a.txt', type: 'text/plain', hash: 'h1', _clientEditUid: 'u1' }, { preserveUid: true })];
        const listB = [toMessageAttachment({ name: 'a.txt', type: 'text/plain', hash: 'h1', _clientEditUid: 'u1' }, { preserveUid: true })];
        assert.equal(areAttachmentListsEquivalent(listA, listB), true);

        // 6B. computeFlexSlotInsertion 多行 Flex-Wrap 插槽几何定位（第1行2项，第2行1项）
        const item0 = dom.window.document.createElement('div');
        const item1 = dom.window.document.createElement('div');
        const item2 = dom.window.document.createElement('div');
        assignRect(item0, { left: 10, top: 10, width: 100, height: 36 });
        assignRect(item1, { left: 120, top: 10, width: 100, height: 36 });
        assignRect(item2, { left: 10, top: 56, width: 100, height: 36 });

        assert.equal(computeFlexSlotInsertion([item0, item1, item2], 30, 20).index, 0);
        assert.equal(computeFlexSlotInsertion([item0, item1, item2], 140, 20).index, 1);
        assert.equal(computeFlexSlotInsertion([item0, item1, item2], 240, 20).index, 2);
        assert.equal(computeFlexSlotInsertion([item0, item1, item2], 150, 70).index, 3);

        // 6C. 副屏 Side-Chat 编辑态纯附件移除保存 + updateMessageUI 热刷新
        let sideHistory = [
            {
                id: 'sm_1',
                role: 'user',
                content: '副屏提问',
                attachments: [
                    { name: 'keep.md', type: 'text/markdown', src: 'file:///keep.md', _clientEditUid: 's_u1' },
                    { name: 'drop.md', type: 'text/markdown', src: 'file:///drop.md', _clientEditUid: 's_u2' },
                ],
            },
        ];
        let uiUpdatedId = null;
        const sideEditor = createSideChatMessageEditor({
            doc: dom.window.document,
            chatCapabilities: { electronAPI: {}, uiHelper: {} },
            descriptor: { child: { itemId: 'agent_s', topicId: 'side_t' } },
            getHistory: () => sideHistory,
            setHistory: (next) => { sideHistory = next; },
            mutateHistory: async transform => { sideHistory = transform(sideHistory); return { success: true }; },
            rerender: () => {},
            updateMessageUI: async (id) => { uiUpdatedId = id; },
            isBusy: () => false,
        });

        const msgItem = dom.window.document.querySelector('[data-message-id="sm_1"]');
        sideEditor.start(msgItem, sideHistory[0]);
        const pills = msgItem.querySelectorAll('.message-edit-attachments-bar .attachment-preview-item');
        assert.equal(pills.length, 2);
        pills[1].querySelector('.file-preview-remove-btn').click();
        msgItem.querySelector('[data-side-chat-edit="save"]').click();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(sideHistory[0].attachments.length, 1);
        assert.equal(sideHistory[0].attachments[0].name, 'keep.md');
        assert.equal(uiUpdatedId, 'sm_1');

        // 6D. 副屏右键菜单：空闲时暴露添加附件与剪贴板粘贴为附件；流式生成繁忙期 (isBusy=true) 自动隐藏历史写入口
        let busyFlag = false;
        const addedModes = [];
        let pastedTriggered = 0;
        const sideActions = createSideChatMessageActions({
            store: { isDisposed: false },
            chatCapabilities: {},
            descriptor: { child: { itemId: 'agent_s', topicId: 'side_t' } },
            doc: dom.window.document,
            root: dom.window.document.getElementById('sideRoot'),
            getHistory: () => sideHistory,
            isBusy: () => busyFlag,
            addAttachmentsToMessage: async (_id, linkMode) => { addedModes.push(linkMode); },
            pasteClipboardToMessage: async () => { pastedTriggered += 1; },
            updateEmptyState: () => {},
            pinToBottomIfSticky: () => {},
        });

        msgItem.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 15, clientY: 15 }));
        const sideMenu = dom.window.document.getElementById('chatContextMenu');
        const sideAddItem = sideMenu?.querySelector('[data-side-chat-action="add-attachment"]');
        const sidePasteItem = sideMenu?.querySelector('[data-side-chat-action="paste-attachment"]');
        assert.ok(sideAddItem, '空闲态副屏右键菜单应暴露添加附件项');
        assert.ok(sidePasteItem, '空闲态副屏右键菜单应暴露剪贴板粘贴项');
        assert.equal(sideAddItem.querySelector('.context-menu-item-label')?.textContent?.trim() || sideAddItem.textContent.trim(), '添加附件');
        assert.equal(sidePasteItem.querySelector('.context-menu-item-label')?.textContent?.trim() || sidePasteItem.textContent.trim(), '剪贴板粘贴');
        sideAddItem.dispatchEvent(
            new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, altKey: true })
        );
        assert.deepEqual(addedModes, ['source'], '副屏右键菜单按住 Alt 点击添加附件必须传递 source 实时链路模式');

        msgItem.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 15, clientY: 15 }));
        dom.window.document.getElementById('chatContextMenu')
            .querySelector('[data-side-chat-action="paste-attachment"]').click();
        assert.equal(pastedTriggered, 1);

        busyFlag = true;
        msgItem.dispatchEvent(new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 15, clientY: 15 }));
        const busyMenu = dom.window.document.getElementById('chatContextMenu');
        assert.equal(busyMenu?.querySelector('[data-side-chat-action="add-attachment"]'), null, '副屏流式忙碌期必须隐藏历史附件写入菜单防覆盖');

        sideActions.dispose();
        sideEditor.dispose();
    } finally {
        globalThis.window = prevWin;
        globalThis.document = prevDoc;
        dom.window.close();
    }
});

test('7. 虚框选择器契约、毛玻璃完整浮卡脱离作用域保真、近邻磁吸热区与跨容器边缘自动滚屏', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const [chatCss, sideBubblesCss, messengerCss, rendererCss] = await Promise.all([
        fs.readFile(path.join(repoRoot, 'styles/chat.css'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'styles/side-chat-bubbles.css'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'styles/chat-messenger.css'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'styles/messageRenderer.css'), 'utf8'),
    ]);

    // 7A. CSS 选择器与层叠契约防回归
    assert.match(chatCss, /\.message-item\.user\s+\.md-content\.is-attachment-drop-target/, 'chat.css 必须命中挂载于 .md-content 自身的虚框类');
    assert.match(sideBubblesCss, /html\s+body\s+\.message-item\.user\s+\.md-content\.is-attachment-drop-target/, '无层高优先级样式表必须覆盖所有主题提供虚框提示');
    assert.match(chatCss, /^\.message-attachment-file,/m, '.message-attachment-file 必须解除 .md-content 祖先绑定以保障 body 级拖拽浮卡样式完整');
    assert.match(chatCss, /\.vcp-att-sortable-fallback\s+\.message-attachment-file[\s\S]*?backdrop-filter:\s*blur\(/, '拖拽浮卡必须具备毛玻璃模糊衬底');
    assert.match(sideBubblesCss, /a:not\(\.message-attachment-file\)/, '副屏气泡链接下划线必须排除附件卡片');
    assert.match(messengerCss, /a:not\(\.message-attachment-file\)/, '对话模式气泡链接下划线必须排除附件卡片');
    assert.match(rendererCss, /\.md-content\s+a:not\(\.message-attachment-file\)/, '通用 Markdown 链接规则必须排除附件卡片');

    // 7B. 近邻磁吸热区（光标落于 user 气泡外围行间隙也能点亮 .md-content 虚框，但落于 assistant 气泡绝不误吸）与边缘自动滚屏
    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <div id="scrollViewport" class="chat-messages-container">
            <div id="u_mag_1" class="message-item user" data-message-id="u_mag_1">
                <div class="md-content"><p>目标用户块</p></div>
            </div>
            <div id="a_mag_1" class="message-item assistant" data-message-id="a_mag_1">
                <div class="md-content"><p>助手回复块</p></div>
            </div>
        </div>
        <div id="composerOrigin" class="attachment-preview-area">
            <div id="dragPill" class="attachment-preview-item"></div>
        </div>
    </body></html>`, { pretendToBeVisual: true });

    const doc = dom.window.document;
    const viewport = doc.getElementById('scrollViewport');
    const userItem = doc.getElementById('u_mag_1');
    const userBubble = userItem.querySelector('.md-content');
    const assistantItem = doc.getElementById('a_mag_1');
    const originArea = doc.getElementById('composerOrigin');
    const dragPill = doc.getElementById('dragPill');

    viewport.getBoundingClientRect = () => ({ left: 0, top: 0, right: 600, bottom: 300, width: 600, height: 300 });
    Object.defineProperty(viewport, 'clientHeight', { value: 300, configurable: true });
    Object.defineProperty(viewport, 'scrollHeight', { value: 900, configurable: true });
    viewport.scrollTop = 120;

    // 右对齐用户气泡（宽 240，位于右侧 320..560，高 48，位于 Y=80..128）
    userItem.getBoundingClientRect = () => ({ left: 20, top: 80, right: 580, bottom: 128, width: 560, height: 48 });
    userBubble.getBoundingClientRect = () => ({ left: 320, top: 80, right: 560, bottom: 128, width: 240, height: 48 });
    assistantItem.getBoundingClientRect = () => ({ left: 20, top: 160, right: 520, bottom: 230, width: 500, height: 70 });
    originArea.getBoundingClientRect = () => ({ left: 20, top: 340, right: 580, bottom: 390, width: 560, height: 50 });

    let mockedHitEl = viewport;
    doc.elementFromPoint = () => mockedHitEl;

    const coordinator = createAttachmentTransferCoordinator({ getDocument: () => doc });
    // 注册模拟同构近邻解析逻辑的 DropZone（覆盖 messageRenderer 近邻磁吸与边缘滚屏联动）
    const unregister = coordinator.registerDropZone({
        resolveHit(hitEl, { clientX, clientY }) {
            if (!viewport.contains(hitEl)) return null;
            if (hitEl.closest?.('.message-item.assistant')) return null;
            let matched = hitEl.closest?.('.message-item.user');
            if (!matched) {
                const rect = userBubble.getBoundingClientRect();
                const rowRect = userItem.getBoundingClientRect();
                const dx = clientX < rect.left ? (rect.left - clientX) : (clientX > rect.right ? (clientX - rect.right) : 0);
                const dy = clientY < rect.top ? (rect.top - clientY) : (clientY > rect.bottom ? (clientY - rect.bottom) : 0);
                const inRowBand = clientX >= rowRect.left - 8 && clientX <= rowRect.right + 8 && dy <= 16;
                if (dy <= 22 && (dx <= 44 || inRowBand)) {
                    matched = userItem;
                }
            }
            if (!matched) return null;
            return {
                endpointKey: 'main:msg:u_mag_1',
                surface: 'main',
                kind: 'message',
                messageId: 'u_mag_1',
                scope: { itemType: 'agent', itemId: 'ag', topicId: 'tp' },
                highlightElement: userBubble,
                itemsContainer: null,
                itemSelector: '.message-attachment-wrapper',
                locked: false,
                acceptTransfer: async () => true,
            };
        },
    });

    const srcEp = {
        endpointKey: 'main-composer',
        surface: 'main',
        kind: 'composer',
        getScope: () => ({ itemType: 'agent', itemId: 'ag', topicId: 'tp' }),
        canRemoveSource: () => true,
        removeSource: async () => true,
    };

    coordinator.beginDrag({
        sourceEndpoint: srcEp,
        sourceContainer: originArea,
        dragItemEl: dragPill,
        sourceIndex: 0,
        sourceUid: 'pill_1',
        attachment: { name: 'note.md', type: 'text/markdown', _clientEditUid: 'pill_1' },
        initialEvent: { clientX: 100, clientY: 360 },
    });

    // 光标移动到气泡左外侧空白行带 (X=220, Y=100) 且下浮 14px 处 (X=340, Y=142)，elementFromPoint 命中外层 viewport
    mockedHitEl = viewport;
    doc.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 340, clientY: 142, ctrlKey: false }));
    assert.equal(
        userBubble.classList.contains('is-attachment-drop-target'),
        true,
        '拽入 user 气泡近邻 14px 磁吸区内应立即在 .md-content 上点亮虚框提示'
    );
    assert.equal(userBubble.classList.contains('is-attachment-copy-drop'), false);

    // 按住 Ctrl 应即时切换为复制态虚框类
    doc.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 200, clientY: 102, ctrlKey: true }));
    assert.equal(userBubble.classList.contains('is-attachment-drop-target'), true, '同一行水平带内也应磁吸锁定该右对齐 user 气泡');
    assert.equal(userBubble.classList.contains('is-attachment-copy-drop'), true);

    // 悬停到 assistant 气泡上时必须立刻熄灭近邻 user 虚框，绝不串扰
    mockedHitEl = assistantItem;
    doc.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 340, clientY: 165 }));
    assert.equal(userBubble.classList.contains('is-attachment-drop-target'), false, '落于 assistant 气泡上时绝不能误吸邻近 user 块');

    // 7C. 跨容器拖拽靠近消息流顶边 12px 处自动向上滚屏，取消拖拽后立即停表
    mockedHitEl = viewport;
    const beforeScrollTop = viewport.scrollTop;
    doc.dispatchEvent(new dom.window.MouseEvent('mousemove', { bubbles: true, clientX: 300, clientY: 12 }));
    await new Promise(r => setTimeout(r, 55));
    assert.ok(
        viewport.scrollTop < beforeScrollTop,
        `从底部输入框拖入消息流顶部边缘时应自动上滚 (expected < ${beforeScrollTop}, got ${viewport.scrollTop})`
    );

    coordinator.cancelDrag();
    const stoppedTop = viewport.scrollTop;
    await new Promise(r => setTimeout(r, 45));
    assert.equal(viewport.scrollTop, stoppedTop, '取消或结束拖拽后自动滚屏定时器必须立即停止');

    unregister();
    dom.window.close();
});

test('8. 主输入框 DropZone 变量作用域、Sortable _nulling 异常隔离防锁死、右键取消续拖活性与长文件名外框宽度收敛', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const [rendererJs, chatCss, shellCss] = await Promise.all([
        fs.readFile(path.join(repoRoot, 'modules/renderer/mainAttachmentInteractions.js'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'styles/chat.css'), 'utf8'),
        fs.readFile(path.join(repoRoot, 'styles/ui-system/shell.css'), 'utf8'),
    ]);

    // 8A. 附件交互模块 主输入框 DropZone 必须在读取 selected?.id 前显式获取 currentSelectedItemRef.get()
    const dzStart = rendererJs.indexOf('const unregisterMainComposerDropZone');
    const dzSlice = rendererJs.slice(dzStart, dzStart + 1400);
    assert.ok(dzStart > 0, '附件交互模块应注册 main-composer DropZone');
    const selectedDeclPos = dzSlice.indexOf('const selected = currentSelectedItemRef.get()');
    const selectedUsePos = dzSlice.indexOf('!selected?.id');
    assert.ok(selectedDeclPos > 0 && selectedDeclPos < selectedUsePos, 'main-composer DropZone 必须在引用 selected 前完成定义');

    // 长文件名卡片幽灵宽度根治：子元素 .message-attachment-file 采用确定性 max-width: 260px，父级 wrapper 承担 min(260px, 100%)
    assert.match(chatCss, /\.message-attachment-file,[\s\S]*?max-width:\s*260px;/, '附件文件卡必须采用无循环百分比的确定性 max-width: 260px');
    assert.match(
        chatCss,
        /\.message-attachment-wrapper:has\(>\s*\.message-attachment-file\)\s*\{\s*max-width:\s*min\(260px,\s*100%\);/,
        '附件外层 wrapper 必须在 Flex 项本层约束 min(260px, 100%) 使小眼睛与虚影框贴合卡片右缘'
    );
    assert.match(
        shellCss,
        /\.next-ui-tooltip-bubble\s*\{[\s\S]*?max-width:\s*min\(460px,\s*calc\(100vw\s*-\s*16px\)\);[\s\S]*?overflow-wrap:\s*anywhere;/,
        '全局悬浮 Tooltip 卡片必须支持随路径伸展至 460px 并在超长无空格路径时框内自动断行'
    );

    // 8B. 真实 SortableJS 1.15.6 故障注入 & 取消续拖活性验证：即便首个 DropZone 抛错或中途按 Esc / 右键取消，_nulling 绝不跳过，同一卡片可连续多次起拖
    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <div id="msgAtts" class="message-attachments">
            <div id="card0" class="message-attachment-wrapper" data-client-edit-uid="u_card_0">
                <a class="message-attachment-file"><span class="message-attachment-file-name">group_very_long_name_test.txt</span></a>
            </div>
        </div>
        <div id="brokenZone"></div>
        <div id="chatInputCard" class="chat-input-card">
            <div id="attachmentPreviewArea" class="attachment-preview-area" style="display:none"></div>
        </div>
    </body></html>`, { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' });

    const saved = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        HTMLElement: globalThis.HTMLElement,
        getComputedStyle: globalThis.getComputedStyle,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.getComputedStyle = dom.window.getComputedStyle;

    try {
        await loadSortableForWindow(dom.window);
        const doc = dom.window.document;
        const msgAtts = doc.getElementById('msgAtts');
        const card0 = doc.getElementById('card0');
        const brokenZone = doc.getElementById('brokenZone');
        const chatInputCard = doc.getElementById('chatInputCard');
        const previewArea = doc.getElementById('attachmentPreviewArea');

        msgAtts.getBoundingClientRect = () => ({ left: 20, top: 20, right: 280, bottom: 64, width: 260, height: 44 });
        card0.getBoundingClientRect = () => ({ left: 20, top: 20, right: 280, bottom: 64, width: 260, height: 44 });
        brokenZone.getBoundingClientRect = () => ({ left: 20, top: 120, right: 280, bottom: 170, width: 260, height: 50 });
        chatInputCard.getBoundingClientRect = () => ({ left: 20, top: 220, right: 520, bottom: 300, width: 500, height: 80 });

        let hitNode = card0;
        doc.elementFromPoint = () => hitNode;

        const coord = createAttachmentTransferCoordinator({ getDocument: () => doc });
        let acceptedCount = 0;

        // 注册一个故意抛异常的坏 DropZone + 一个正常的 main-composer DropZone
        const unregBroken = coord.registerDropZone({
            resolveHit(hitEl) {
                if (hitEl === brokenZone) {
                    throw new ReferenceError('simulated broken dropzone');
                }
                return null;
            },
        });
        const unregComposer = coord.registerDropZone({
            resolveHit(hitEl) {
                if (!chatInputCard.contains(hitEl)) return null;
                return {
                    endpointKey: 'main-composer',
                    surface: 'main',
                    kind: 'composer',
                    scope: { itemType: 'agent', itemId: 'ag1', topicId: 'tp1' },
                    highlightElement: chatInputCard,
                    itemsContainer: previewArea,
                    itemSelector: '.attachment-preview-item:not([aria-busy])',
                    locked: false,
                    acceptTransfer: async () => {
                        acceptedCount += 1;
                        return true;
                    },
                };
            },
        });

        const handle = mountAttachmentSortable({
            container: msgAtts,
            itemSelector: '.message-attachment-wrapper',
            SortableClass: dom.window.Sortable,
            fallbackTolerance: 3,
            animationMs: 0,
            transferCoordinator: coord,
            transferEndpoint: {
                endpointKey: 'main:msg:u1',
                surface: 'main',
                kind: 'message',
                messageId: 'u1',
                getScope: () => ({ itemType: 'agent', itemId: 'ag1', topicId: 'tp1' }),
                getAttachment: () => ({ name: 'group_very_long_name_test.txt', type: 'text/plain', _clientEditUid: 'u_card_0' }),
                canRemoveSource: () => true,
                removeSource: async () => true,
            },
        });

        const firePtr = (target, type, x, y, button = 0) => {
            target.dispatchEvent(new dom.window.MouseEvent(type, {
                bubbles: true,
                cancelable: true,
                clientX: x,
                clientY: y,
                button,
                buttons: type === 'pointerup' ? 0 : (button === 2 ? 2 : 1),
            }));
        };

        // 第 1 次拖拽：拖到抛异常的 brokenZone 并松手 → 不得锁死 Sortable 内部状态 Z
        hitNode = card0;
        firePtr(card0, 'pointerdown', 40, 35, 0);
        firePtr(doc, 'pointermove', 55, 50, 0);
        await new Promise(r => setTimeout(r, 15)); // SortableJS _dragStartId 0ms timer
        assert.equal(handle.isDragging(), true, '第 1 次起拖应进入 dragging 态');
        hitNode = brokenZone;
        firePtr(doc, 'pointermove', 80, 140, 0);
        firePtr(doc, 'pointerup', 80, 140, 0);
        assert.equal(handle.isDragging(), false);

        // 第 2 次拖拽：紧接着再次起拖同一张卡片，中途按 Escape 取消 → 不得锁死 Sortable 内部状态 Z
        hitNode = card0;
        firePtr(card0, 'pointerdown', 40, 35, 0);
        firePtr(doc, 'pointermove', 60, 55, 0);
        await new Promise(r => setTimeout(r, 15));
        assert.equal(handle.isDragging(), true, '前一次异常松手后同一卡片必须依旧可以正常再次起拖');
        doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        assert.equal(handle.isDragging(), false, '拖拽途中按 Escape 应立即取消拖拽');
        firePtr(doc, 'pointerup', 60, 55, 0);

        // 第 3 次拖拽：Escape 取消后再起拖同一张卡片，中途按右键取消 → 立即取消且吞掉紧随的 contextmenu
        hitNode = card0;
        firePtr(card0, 'pointerdown', 40, 35, 0);
        firePtr(doc, 'pointermove', 60, 55, 0);
        await new Promise(r => setTimeout(r, 15));
        assert.equal(handle.isDragging(), true, 'Escape 取消后同一卡片必须依旧可以正常再次起拖');
        firePtr(doc, 'pointerdown', 60, 55, 2); // 右键取消
        assert.equal(handle.isDragging(), false, '拖拽途中点击右键应立即取消拖拽');
        const ctxEvt = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 55 });
        card0.dispatchEvent(ctxEvt);
        assert.equal(ctxEvt.defaultPrevented, true, '右键取消拖拽后的伴生 contextmenu 应被静默吞没');
        firePtr(doc, 'pointerup', 60, 55, 0);

        // 第 4 次拖拽：再次起拖同一张卡片移入 chatInputCard → 虚框点亮并成功投递
        hitNode = card0;
        firePtr(card0, 'pointerdown', 40, 35, 0);
        firePtr(doc, 'pointermove', 60, 55, 0);
        await new Promise(r => setTimeout(r, 15));
        assert.equal(handle.isDragging(), true, '右键取消后同一卡片必须依旧可以第 4 次正常起拖');
        hitNode = chatInputCard;
        firePtr(doc, 'pointermove', 120, 250, 0);
        assert.equal(chatInputCard.classList.contains('is-attachment-drop-target'), true, '移入主输入框应立即点亮虚框');
        firePtr(doc, 'pointerup', 120, 250, 0);
        await new Promise(r => setTimeout(r, 20));
        assert.equal(acceptedCount, 1, '第 4 次拖拽释放应成功投递至主输入框');

        handle.destroy();
        unregBroken();
        unregComposer();
    } finally {
        globalThis.window = saved.window;
        globalThis.document = saved.document;
        globalThis.Node = saved.Node;
        globalThis.HTMLElement = saved.HTMLElement;
        globalThis.getComputedStyle = saved.getComputedStyle;
        dom.window.close();
    }
});

test('9. 超长多附件气泡沉于悬浮输入框底下的 Z 轴遮挡优先命中与编辑态「添加附件」同级行尾内联流排布', async () => {
    const { createMessageEditAttachmentSession } = await import('../modules/renderer/messageEditAttachmentBar.js');
    const dom = new JSDOM(`<!DOCTYPE html><html><body>
        <div id="giantAtts" class="message-attachments">
            <div id="gCard0" class="message-attachment-wrapper" data-client-edit-uid="g_uid_0">
                <a class="message-attachment-file"><span class="message-attachment-file-name">myFileToolBox.txt</span></a>
            </div>
        </div>
        <div id="floatingComposer" class="chat-input-card">
            <textarea id="floatingInput"></textarea>
            <div id="floatingPreview" class="attachment-preview-area" style="display:none"></div>
        </div>
        <div id="editMsgItem" class="message-item user message-item-editing">
            <textarea id="editTa" class="message-edit-textarea">正文</textarea>
        </div>
    </body></html>`, { url: 'https://vcpchat.local/', pretendToBeVisual: true, runScripts: 'outside-only' });

    const saved = {
        window: globalThis.window,
        document: globalThis.document,
        Node: globalThis.Node,
        HTMLElement: globalThis.HTMLElement,
        getComputedStyle: globalThis.getComputedStyle,
    };
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;
    globalThis.Node = dom.window.Node;
    globalThis.HTMLElement = dom.window.HTMLElement;
    globalThis.getComputedStyle = dom.window.getComputedStyle;

    try {
        await loadSortableForWindow(dom.window);
        const uiHelper = await loadUiHelpersInWindow(dom.window);
        const doc = dom.window.document;

        // 9A. Z 轴遮挡优先：giantAtts 二维矩形 (Y=40..560) 沉到 floatingComposer (Y=420..520) 背后
        const giantAtts = doc.getElementById('giantAtts');
        const gCard0 = doc.getElementById('gCard0');
        const floatingComposer = doc.getElementById('floatingComposer');
        const floatingInput = doc.getElementById('floatingInput');
        const floatingPreview = doc.getElementById('floatingPreview');

        giantAtts.getBoundingClientRect = () => ({ left: 20, top: 40, right: 620, bottom: 560, width: 600, height: 520 });
        gCard0.getBoundingClientRect = () => ({ left: 30, top: 430, right: 230, bottom: 472, width: 200, height: 42 });
        floatingComposer.getBoundingClientRect = () => ({ left: 16, top: 420, right: 640, bottom: 520, width: 624, height: 100 });

        let topmostNode = gCard0;
        doc.elementFromPoint = () => topmostNode;

        const coord = createAttachmentTransferCoordinator({ getDocument: () => doc });
        let composerAccepted = 0;
        const unreg = coord.registerDropZone({
            resolveHit(hitEl) {
                if (!floatingComposer.contains(hitEl)) return null;
                return {
                    endpointKey: 'main-composer',
                    surface: 'main',
                    kind: 'composer',
                    scope: { itemType: 'agent', itemId: 'ag', topicId: 'tp' },
                    highlightElement: floatingComposer,
                    itemsContainer: floatingPreview,
                    itemSelector: '.attachment-preview-item:not([aria-busy])',
                    locked: false,
                    acceptTransfer: async () => { composerAccepted += 1; return true; },
                };
            },
        });

        coord.beginDrag({
            sourceEndpoint: {
                endpointKey: 'main:msg:u_giant',
                surface: 'main',
                kind: 'message',
                messageId: 'u_giant',
                getScope: () => ({ itemType: 'agent', itemId: 'ag', topicId: 'tp' }),
                canRemoveSource: () => true,
                removeSource: async () => true,
            },
            sourceContainer: giantAtts,
            dragItemEl: gCard0,
            sourceIndex: 0,
            sourceUid: 'g_uid_0',
            attachment: { name: 'myFileToolBox.txt', type: 'text/plain', _clientEditUid: 'g_uid_0' },
            initialEvent: { clientX: 120, clientY: 380 },
        });

        // 指针在未被遮挡的气泡上半部 (Y=200, topmostNode=giantAtts) → 属于源容器内部，不点亮输入框
        topmostNode = giantAtts;
        doc.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 120, clientY: 200 }));
        assert.equal(floatingComposer.classList.contains('is-attachment-drop-target'), false);

        // 指针刚跨入悬浮输入框上沿 (Y=428，仍处在 giantAtts 二维矩形 Y=40..560 内部，但 Z 轴最顶层是 floatingInput！)
        topmostNode = floatingInput;
        doc.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, clientX: 120, clientY: 428 }));
        assert.equal(
            floatingComposer.classList.contains('is-attachment-drop-target'),
            true,
            '即便源气泡附件区延伸到悬浮输入框底下，只要指针进入输入框视觉上沿即刻按 Z 轴最顶层点亮虚框'
        );
        const dropRes = coord.completeDrag({ clientX: 120, clientY: 428 });
        assert.equal(dropRes.handled, true);
        await dropRes.promise;
        assert.equal(composerAccepted, 1);
        unreg();

        // 9B. 编辑态附件栏：「添加附件」按钮与附件胶囊同级内联于 .message-edit-attachments-list 末尾，且拖拽调序后始终钉在队尾
        const editSession = createMessageEditAttachmentSession({
            doc,
            messageItem: doc.getElementById('editMsgItem'),
            textarea: doc.getElementById('editTa'),
            initialAttachments: [
                { name: 'first.md', type: 'text/markdown', src: 'file:///first.md', _clientEditUid: 'ed_0' },
                { name: 'second.md', type: 'text/markdown', src: 'file:///second.md', _clientEditUid: 'ed_1' },
            ],
            chatAPI: {},
            uiHelper,
            getScope: () => ({ itemId: 'ag', itemType: 'agent', topicId: 'tp' }),
        });
        doc.getElementById('editMsgItem').appendChild(editSession.element);
        const listEl = editSession.element.querySelector('.message-edit-attachments-list');
        const addBtn = editSession.element.querySelector('.message-edit-attach-btn');
        assert.equal(addBtn.parentElement, listEl, '「添加附件」按钮应与附件胶囊处于同一 Flex 层级以紧随最后一张卡片同行排布');
        assert.equal(listEl.lastElementChild, addBtn, '「添加附件」按钮初始必须位于队尾');

        const pills = [...listEl.querySelectorAll('.attachment-preview-item')];
        assignRect(listEl, { left: 0, top: 0, width: 420, height: 48 });
        assignRect(pills[0], { left: 0, top: 4, width: 100, height: 36 });
        assignRect(pills[1], { left: 110, top: 4, width: 100, height: 36 });
        assignRect(addBtn, { left: 220, top: 4, width: 96, height: 36 });

        // 将第 0 张胶囊拖越过 addBtn 到最右侧空白区松手 → 顺序变为 [second.md, first.md]，且 addBtn 依然钉在最末尾！
        topmostNode = listEl;
        pills[0].dispatchEvent(new dom.window.MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: 20 }));
        doc.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, cancelable: true, button: 0, clientX: 35, clientY: 20 }));
        await new Promise(r => setTimeout(r, 15));
        doc.dispatchEvent(new dom.window.MouseEvent('pointermove', { bubbles: true, cancelable: true, button: 0, clientX: 380, clientY: 20 }));
        await new Promise(r => setTimeout(r, 65));
        assert.equal(listEl.lastElementChild, addBtn, '拖拽过程中「添加附件」按钮不得被挤到胶囊前方');
        doc.dispatchEvent(new dom.window.MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0, clientX: 380, clientY: 20 }));
        await new Promise(r => setTimeout(r, 20));

        assert.equal(listEl.lastElementChild, addBtn, '拖拽落定后「添加附件」按钮必须依然位于同级队尾');
        assert.deepEqual(
            editSession.getDraftEntries().map(e => e.originalName),
            ['second.md', 'first.md']
        );

        editSession.dispose();
    } finally {
        globalThis.window = saved.window;
        globalThis.document = saved.document;
        globalThis.Node = saved.Node;
        globalThis.HTMLElement = saved.HTMLElement;
        globalThis.getComputedStyle = saved.getComputedStyle;
        dom.window.close();
    }
});
