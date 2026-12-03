import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

import { registerComposerCommands } from '../modules/renderer/composerCommands.js';
import { createCodeViewerSideProvider } from '../modules/ui-system/side-pane/codeViewerSideProvider.js';
import { CODE_CHUNK_LINES } from '../modules/ui-system/side-pane/code-viewer/editor.js';
import '../modules/ui-system/lifecycle-scope.js';

function createCommandRegistry() {
    const map = new Map();
    return {
        get: (id) => map.get(id) || null,
        register: (entry) => { map.set(entry.id, entry); return () => map.delete(entry.id); },
        execute: (id, ...args) => map.get(id)?.handler?.(...args),
    };
}

const require = createRequire(import.meta.url);
const codeFmt = require('../modules/shared/code-context-format.js');
const sourceHandlers = require('../modules/ipc/sourceHandlers.js');
const fileManager = require('../modules/fileManager.js');

function tempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-pf-handoff-'));
}

// ============================================================================
// 1. 共享格式化器：动态围栏升阶、多语言注释、脏缓冲标注、诊断问诊与大选区检测
// ============================================================================

test('code-context-format escalates backtick fences to prevent markdown breakout and annotates dirty/diff states', () => {
    const nestedSnippet = 'const doc = ````md\n```js\nconsole.log(1);\n```\n````;';
    const formatted = codeFmt.formatCodeSnippetBlock({
        workspaceAlias: 'vcpchat',
        relPath: 'modules/shared/brace-path-mentions.js',
        startLine: 42,
        endLine: 46,
        language: 'javascript',
        snippetText: nestedSnippet,
        bufferState: 'dirty',
    });

    assert.ok(formatted.startsWith('`````javascript\n'), 'fence must escalate above 4 backticks to 5');
    assert.ok(formatted.endsWith('\n`````'));
    assert.match(formatted, /\/\/ \[vcpchat\] modules\/shared\/brace-path-mentions\.js#L42-L46 \(编辑器未保存草稿\)/);

    const pyDiag = codeFmt.formatDiagnosticPrompt({
        workspaceAlias: 'tools',
        relPath: 'scripts/check.py',
        diagnostic: { line: 12, column: 5, severity: 'error', message: 'SyntaxError: invalid syntax' },
        snippetText: 'def broken(:\n    pass',
        startLine: 11,
        endLine: 12,
    });
    assert.match(pyDiag, /请协助排查 \[tools\] scripts\/check\.py#L12（行 12，列 5）的错误：SyntaxError: invalid syntax/);
    assert.match(pyDiag, /# \[tools\] scripts\/check\.py#L11-L12/);

    const huge = Array.from({ length: 450 }, (_, i) => `line ${i + 1}`).join('\n');
    const scale = codeFmt.inspectSelectionScale(huge);
    assert.equal(scale.isLarge, true);
    assert.equal(scale.lines, 450);
});

// ============================================================================
// 2. sourceHandlers 跨进程安全中继：越界防护、>1MB 防遮挡前置预检与带回执握手
// ============================================================================

test('sourceHandlers rejects traversal/.git, preflights >1MB files locally, and relays valid handoffs with ack', async (t) => {
    const wsRoot = tempDir();
    t.after(() => fs.rmSync(wsRoot, { recursive: true, force: true }));

    fs.mkdirSync(path.join(wsRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wsRoot, '.git'), { recursive: true });
    fs.writeFileSync(path.join(wsRoot, 'src', 'app.js'), 'export const ok = 1;\n', 'utf8');
    fs.writeFileSync(path.join(wsRoot, '.git', 'config'), '[core]\n', 'utf8');
    fs.writeFileSync(path.join(wsRoot, 'huge.log'), Buffer.alloc(fileManager.WORKSPACE_LIVE_MAX_BYTES + 256, 0x41));

    const handlers = new Map();
    const sentToMain = [];
    const fakeIpc = {
        handle(ch, fn) { handlers.set(ch, fn); },
        removeHandler(ch) { handlers.delete(ch); },
    };
    const forgePageUrl = pathToFileURL(path.resolve('ProjectForgemodules', 'projectforge.html')).toString();
    const fakeMainFrame = { url: forgePageUrl, parent: null };
    const fakeMainWin = {
        focused: false,
        isDestroyed: () => false,
        isMinimized: () => false,
        focus() { this.focused = true; },
        webContents: {
            isDestroyed: () => false,
            getType: () => 'window',
            getURL: () => forgePageUrl,
            mainFrame: fakeMainFrame,
            send(channel, envelope) {
                sentToMain.push({ channel, envelope });
                // 模拟主窗口渲染器异步回传 ack
                setImmediate(() => {
                    const ackHandler = handlers.get('source:chat-handoff-ack');
                    ackHandler?.({ sender: fakeMainWin.webContents, senderFrame: fakeMainFrame }, envelope.requestId, {
                        ok: true,
                        target: envelope.target,
                        targetTitle: '程宸Cod',
                        attachedCount: envelope.items.length,
                        skippedDuplicates: 0,
                        totalPending: envelope.items.length,
                    });
                });
            },
        },
    };

    const fakeEvent = { sender: fakeMainWin.webContents, senderFrame: fakeMainFrame };
    const wsService = {
        list: () => [{ id: 'ws_1', alias: 'demo', path: wsRoot, enabled: true }],
    };

    sourceHandlers.initialize({
        workspaceService: wsService,
        getMainWindow: () => fakeMainWin,
        ipcMain: fakeIpc,
    });

    const sendHandler = handlers.get('source:send-to-chat');
    assert.ok(sendHandler, 'source:send-to-chat handler registered');

    // (a) 拒绝路径穿越与 .git 目录
    const traversal = await sendHandler(fakeEvent, {
        kind: 'file-live-ref',
        workspaceId: 'ws_1',
        items: [{ relPath: '../escape.txt' }],
    });
    assert.equal(traversal.success, false);
    assert.match(traversal.error, /不在工作区内/);

    const dotGit = await sendHandler(fakeEvent, {
        kind: 'file-live-ref',
        workspaceId: 'ws_1',
        items: [{ relPath: '.git/config' }],
    });
    assert.equal(dotGit.success, false);
    assert.match(dotGit.error, /\.git/);

    // (b) >1MB 文件在主进程前置拦截返回 needs_oversize_confirm，绝不往被遮挡的 mainWindow 推送
    const preflight = await sendHandler(fakeEvent, {
        kind: 'file-live-ref',
        workspaceId: 'ws_1',
        items: [{ relPath: 'src/app.js' }, { relPath: 'huge.log' }],
    });
    assert.equal(preflight.success, true);
    assert.equal(preflight.data.status, 'needs_oversize_confirm');
    assert.deepEqual(preflight.data.readyRelPaths, ['src/app.js']);
    assert.equal(preflight.data.oversizeCandidates.length, 1);
    assert.equal(preflight.data.oversizeCandidates[0].relPath, 'huge.log');
    assert.equal(sentToMain.length, 0, 'must not push to obscured mainWindow before oversize confirmation');

    // (c) 正常文件（或已确认 allowOversize）成功转发并拿到主窗口回执，focusComposer=true 时唤醒主窗
    const relayed = await sendHandler(fakeEvent, {
        kind: 'file-live-ref',
        target: 'main',
        focusComposer: true,
        workspaceId: 'ws_1',
        items: [{ relPath: 'src/app.js' }, { relPath: 'huge.log', allowOversize: true }],
    });
    assert.equal(relayed.success, true);
    assert.equal(relayed.data.ok, true);
    assert.equal(relayed.data.attachedCount, 2);
    assert.equal(fakeMainWin.focused, true);
    assert.equal(sentToMain.length, 1);
    assert.equal(sentToMain[0].channel, 'source:chat-handoff');
});

// ============================================================================
// 3. composer.accept-code-context：主聊幂等去重 + Side-Chat 双目标路由 + 未选话题守卫
// ============================================================================

test('composer.accept-code-context deduplicates file refs, routes to side-chat, and guards empty selection', async () => {
    const dom = new JSDOM('<!doctype html><body><textarea id="msg"></textarea></body>');
    const win = dom.window;
    const messageInput = win.document.getElementById('msg');
    const commands = createCommandRegistry();
    const attached = [];
    let selectedItem = null;
    let topicId = null;

    const sideText = [];
    const sideAttachments = [];
    let sideChatActive = false;

    const reg = registerComposerCommands({
        win,
        commands,
        messageInput,
        selectedItemRef: { get: () => selectedItem },
        topicIdRef: { get: () => topicId },
        attachedFilesRef: {
            get: () => attached,
            append: (item) => attached.push(item),
        },
        updateAttachmentPreview: () => {},
        chatAPI: {
            resolveSourceLinks: async (_a, _t, paths) => ({
                success: true,
                attachments: paths.map(p => ({
                    name: path.basename(p),
                    type: 'text/plain',
                    size: 16,
                    internalPath: `file://${p}`,
                    sourcePath: p,
                    isLiveReference: true,
                    liveSource: 'workspace',
                })),
                oversizeCandidates: [],
                errors: [],
            }),
        },
        getSidePaneController: () => ({
            getSnapshot: () => ({
                activeTabId: sideChatActive ? 'side:1' : null,
                tabs: sideChatActive ? [{ id: 'side:1', kind: 'chat' }] : [],
            }),
            getTabHandle: (id) => (id === 'side:1' ? {
                getAttachmentFiles: () => sideAttachments,
                getChildTarget: () => ({ itemId: 'agent-1', topicId: 'side-t1', title: '支线排查' }),
                insertText: (txt) => { sideText.push(txt); return { inserted: true }; },
                attachStoredFiles: (list) => {
                    for (const att of list) sideAttachments.push({ localPath: att.internalPath, _fileManagerData: att });
                    return { attached: list.length, skipped: 0, total: sideAttachments.length };
                },
                focus: () => {},
            } : null),
            setVisible: () => {},
            activateTab: () => {},
        }),
    });

    // 1. 未选会话时优雅回报 NO_ACTIVE_CONVERSATION
    const noConv = await commands.execute('composer.accept-code-context', {
        kind: 'file-live-ref',
        target: 'main',
        items: [{ absPath: 'D:\\repo\\a.js', relPath: 'a.js' }],
    });
    assert.equal(noConv.ok, false);
    assert.equal(noConv.code, 'NO_ACTIVE_CONVERSATION');

    // 2. 选中助手后，连续投递同一文件两次 → 第二次幂等跳过
    selectedItem = { id: 'agent-1', type: 'agent', name: '程宸Cod' };
    topicId = 'topic-1';
    const first = await commands.execute('composer.accept-code-context', {
        kind: 'file-live-ref',
        target: 'main',
        items: [{ absPath: 'D:\\repo\\a.js', relPath: 'a.js' }],
    });
    assert.equal(first.ok, true);
    assert.equal(first.attachedCount, 1);
    assert.equal(attached.length, 1);

    const dup = await commands.execute('composer.accept-code-context', {
        kind: 'file-live-ref',
        target: 'main',
        items: [{ absPath: 'd:/repo/a.js', relPath: 'a.js' }],
    });
    assert.equal(dup.ok, true);
    assert.equal(dup.attachedCount, 0);
    assert.equal(dup.skippedDuplicates, 1);
    assert.equal(attached.length, 1);

    // 3. 目标为 side-chat 但未打开辅助对话 → 返回 NO_ACTIVE_SIDE_CHAT
    const noSide = await commands.execute('composer.accept-code-context', {
        kind: 'code-selection',
        target: 'side-chat',
        items: [{ relPath: 'a.js', startLine: 1, endLine: 2, snippetText: 'const x = 1;' }],
    });
    assert.equal(noSide.ok, false);
    assert.equal(noSide.code, 'NO_ACTIVE_SIDE_CHAT');

    // 4. 打开辅助对话后，代码选区与实时文件引用均精准落入 Side-Chat
    sideChatActive = true;
    const toSideSnippet = await commands.execute('composer.accept-code-context', {
        kind: 'code-selection',
        target: 'side-chat',
        workspaceAlias: 'vcpchat',
        items: [{ relPath: 'src/a.js', startLine: 10, endLine: 12, language: 'javascript', snippetText: 'return 42;' }],
    });
    assert.equal(toSideSnippet.ok, true);
    assert.equal(toSideSnippet.target, 'side-chat');
    assert.match(sideText[0], /\/\/ \[vcpchat\] src\/a\.js#L10-L12/);

    const toSideFile = await commands.execute('composer.accept-code-context', {
        kind: 'file-live-ref',
        target: 'side-chat',
        items: [{ absPath: 'D:\\repo\\b.js', relPath: 'b.js' }],
    });
    assert.equal(toSideFile.ok, true);
    assert.equal(sideAttachments.length, 1);

    // 5. 内嵌标签页模式下 focusComposer=true 自动切回 'home' 主聊天标签
    const switchedViews = [];
    win.topTabManager = {
        getSnapshot: () => ({ activeViewId: 'embedded:open-project-forge-window' }),
        setView: (viewId) => switchedViews.push(viewId),
    };
    const focusBack = await commands.execute('composer.accept-code-context', {
        kind: 'code-selection',
        target: 'main',
        focusComposer: true,
        items: [{ relPath: 'src/a.js', startLine: 1, endLine: 2, snippetText: 'const ok = true;' }],
    });
    assert.equal(focusBack.ok, true);
    assert.deepEqual(switchedViews, ['home']);

    reg.dispose();
    dom.window.close();
});

// ============================================================================
// 4. 侧栏 Code Viewer 分块 DOM 精确选区行号提取（跨 200 行块零行号污染）+ 整文件引用
// ============================================================================

test('codeViewerSideProvider extracts exact line range across 200-line chunks and attaches file ref when unselected', async () => {
    const dom = new JSDOM('<!doctype html><body><div id="host"></div></body>');
    const win = dom.window;
    const doc = win.document;

    const totalLines = CODE_CHUNK_LINES + 15;
    const fullCode = Array.from({ length: totalLines }, (_, i) => `const line_${i + 1} = ${i + 1};`).join('\n');
    const executed = [];

    win.VCPContributions = {
        commands: {
            get: (id) => (id === 'composer.accept-code-context' ? { id } : null),
            execute: async (id, payload) => {
                executed.push({ id, payload });
                return { ok: true, target: payload.target, attachedCount: 1, skippedDuplicates: 0, inserted: payload.kind !== 'file-live-ref' };
            },
        },
    };

    const provider = createCodeViewerSideProvider({
        document: doc,
        api: { getTextContent: async () => ({ text: fullCode }) },
        uiHelper: { showToastNotification: () => {} },
    });

    const host = doc.getElementById('host');
    const handle = await provider.mountTab(
        { id: 'cv-1', kind: 'code-viewer', title: 'big.js', payload: { filePath: 'D:\\repo\\big.js', language: 'javascript' } },
        host,
    );

    const chunks = host.querySelectorAll('.side-code-pre .side-code-chunk[data-start-line]');
    assert.equal(chunks.length, 2, 'must split into two chunks at CODE_CHUNK_LINES');
    assert.equal(chunks[0].dataset.startLine, '1');
    assert.equal(chunks[1].dataset.startLine, String(CODE_CHUNK_LINES + 1));

    // (a) 未划选时点 insertBtn → 发送 file-live-ref 零复制胶囊，而非把 215 行全文塞进输入框
    const insertBtn = host.querySelector('[data-action="insert-chat"]');
    insertBtn.click();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(executed.length, 1);
    assert.equal(executed[0].payload.kind, 'file-live-ref');
    assert.equal(executed[0].payload.items[0].absPath, 'D:\\repo\\big.js');

    // (b) 跨越 chunk 1 第 200 行到 chunk 2 第 203 行划选文字 → 精确提取 L200-L203，零行号数字混入
    const firstChunkText = chunks[0].firstChild;
    const secondChunkText = chunks[1].firstChild;
    const startOffset = firstChunkText.nodeValue.indexOf(`const line_${CODE_CHUNK_LINES}`);
    const endOffset = secondChunkText.nodeValue.indexOf(`const line_${CODE_CHUNK_LINES + 3}`) + 10;
    const range = doc.createRange();
    range.setStart(firstChunkText, startOffset);
    range.setEnd(secondChunkText, endOffset);
    const sel = win.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);

    insertBtn.click();
    await new Promise(r => setTimeout(r, 15));
    assert.equal(executed.length, 2);
    assert.equal(executed[1].payload.kind, 'code-selection');
    assert.equal(executed[1].payload.items[0].startLine, CODE_CHUNK_LINES);
    assert.equal(executed[1].payload.items[0].endLine, CODE_CHUNK_LINES + 3);
    assert.equal(
        executed[1].payload.items[0].snippetText,
        [
            `const line_${CODE_CHUNK_LINES} = ${CODE_CHUNK_LINES};`,
            `const line_${CODE_CHUNK_LINES + 1} = ${CODE_CHUNK_LINES + 1};`,
            `const line_${CODE_CHUNK_LINES + 2} = ${CODE_CHUNK_LINES + 2};`,
            `const line_${CODE_CHUNK_LINES + 3} = ${CODE_CHUNK_LINES + 3};`,
        ].join('\n'),
    );

    handle.dispose();
    dom.window.close();
});