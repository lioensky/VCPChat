import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

import { buildDefaultMessageContent, describeLiveReference } from '../modules/chat/chatContextPipeline.js';
import { mountSideChatSurface } from '../modules/renderer/sideChatSurfaceOwner.js';
import { coreStub } from './helpers/side-chat-core-stub.mjs';

const require = createRequire(import.meta.url);
const fileManager = require('../modules/fileManager.js');
const braceMentions = require('../modules/shared/brace-path-mentions.js');
const oversizeModal = require('../modules/shared/oversize-file-modal.js');
const sourceLinkHelper = require('../modules/shared/source-link-helper.js');

function makeTempDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'vcp-src-orth-'));
}

// ============================================================================
// 单元 U1：底层外部实时引用、跨平台 ~ 路径、8KB 二进制嗅探与源文件失踪兜底
// ============================================================================

test('U1: external live reference is zero-copy, updates live on edit, and falls back with notice when deleted', async (t) => {
    const root = makeTempDir();
    const attachRoot = path.join(root, 'userdata');
    fs.mkdirSync(attachRoot, { recursive: true });
    fileManager.initializeFileManager(attachRoot, attachRoot);
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const extFile = path.join(root, 'outside', 'script.py');
    fs.mkdirSync(path.dirname(extFile), { recursive: true });
    fs.writeFileSync(extFile, 'print("v1")\n', 'utf8');

    const att = await fileManager.createLiveFileReference(extFile, 'script.py', 'text/plain', { external: true });
    assert.equal(att.isLiveReference, true);
    assert.equal(att.liveSource, 'external');
    assert.equal(att.hash, null);
    assert.equal(att.extractedText, 'print("v1")\n');
    assert.equal(describeLiveReference(att), '外部源文件实时引用，可直接修改');

    // 验证中心化 attachments 目录未写入任何复制文件
    const copiedFiles = fs.readdirSync(path.join(attachRoot, 'attachments'));
    assert.deepEqual(copiedFiles, [], 'zero-copy external reference must not write into attachments/');

    // 修改源文件后，单聊上下文管线现场重读最新内容
    fs.writeFileSync(extFile, 'print("v2_updated")\n', 'utf8');
    const liveParts = await buildDefaultMessageContent({
        message: { role: 'user', content: '看看代码', attachments: [{ src: att.internalPath, name: att.name, type: att.type, _fileManagerData: att }] },
        electronAPI: {
            readLiveReference: (data) => fileManager.readLiveReferenceSnapshot(data),
        },
    });
    assert.match(liveParts[0].text, /外部源文件实时引用，可直接修改/);
    assert.match(liveParts[0].text, /print\("v2_updated"\)/);

    // 物理删除源文件后，自动附加失踪说明并回退到附加时刻的 v1 历史快照
    fs.unlinkSync(extFile);
    const missingParts = await buildDefaultMessageContent({
        message: { role: 'user', content: '再看看', attachments: [{ src: att.internalPath, name: att.name, type: att.type, _fileManagerData: att }] },
        electronAPI: {
            readLiveReference: (data) => fileManager.readLiveReferenceSnapshot(data),
        },
    });
    assert.match(missingParts[0].text, /源文件当前未在原路径找到，以下为附加时的历史快照/);
    assert.match(missingParts[0].text, /print\("v1"\)/);
});

test('U1: 8KB binary sniffing intercepts NUL-containing binaries as path-only without garbled GB18030 text', async (t) => {
    const root = makeTempDir();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));

    const binFile = path.join(root, 'native_addon.dll');
    const fakePe = Buffer.from([0x4D, 0x5A, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0xFF, 0xFE, 0x00, 0x01]);
    fs.writeFileSync(binFile, fakePe);

    const binRef = await fileManager.createLiveFileReference(binFile, 'native_addon.dll', 'application/octet-stream', {
        external: true,
        allowBinaryPathOnly: true,
    });
    assert.equal(binRef.isLiveReference, true);
    assert.equal(binRef.binarySkipped, true);
    assert.equal(binRef.extractedText, null);

    const parts = await buildDefaultMessageContent({
        message: { role: 'user', content: '分析导出表', attachments: [{ src: binRef.internalPath, name: binRef.name, type: binRef.type, _fileManagerData: binRef }] },
        electronAPI: {
            readLiveReference: (data) => fileManager.readLiveReferenceSnapshot(data),
        },
    });
    assert.match(parts[0].text, /二进制文件数据已拦截未内联，可按需通过工具读取该路径/);

    // 跨平台 ~ 主目录展开验证
    const tildeResolved = fileManager.cleanFileSource('~/sub/notes.md');
    assert.equal(tildeResolved, path.resolve(os.homedir(), 'sub/notes.md'));
});

// ============================================================================
// 单元 U3：@{...} 跨平台路径、引号手抖容错、代码块避让、颜文字与 Pwsh 免疫
// ============================================================================

test('U3: brace-path-mentions handles Windows backslashes, Linux/macOS paths, smart quotes, kaomoji, and code blocks', () => {
    // 1. Windows \n \t 反斜杠绝不被当作转义符吞掉 + 多分隔符 + Linux/macOS ~ 与根路径
    const mixed = braceMentions.parseBracePathMentions(
        '请对比 @{"C:\\new_dir\\tab_file.py" | "/usr/local/etc/nginx.conf"; "~/zshrc_backup.zsh"} 的差异'
    );
    assert.equal(mixed.errors.length, 0);
    assert.deepEqual(mixed.paths, [
        'C:\\new_dir\\tab_file.py',
        '/usr/local/etc/nginx.conf',
        '~/zshrc_backup.zsh',
    ]);
    assert.equal(mixed.cleanedText, '请对比 的差异');

    // 2. 中文弯引号与英文字母引号混搭容错 + 无引号单路径
    const smartQuotes = braceMentions.parseBracePathMentions('@{"D:\\My Project\\main.rs”}\n@{/var/log/app.log}');
    assert.equal(smartQuotes.errors.length, 0);
    assert.deepEqual(smartQuotes.paths, ['D:\\My Project\\main.rs', '/var/log/app.log']);
    assert.equal(smartQuotes.cleanedText, '');

    // 3. 颜文字与 PowerShell 哈希表完全免疫
    const immuneText = '呜呜 @{>_<} 开心 (@{v}@) 还有脚本 `$cfg = @{ Name = "vcp"; Path = "D:\\a" }` 以及裸 @{ Key = "Val" }';
    const immune = braceMentions.parseBracePathMentions(immuneText);
    assert.equal(immune.hasMentions, false);
    assert.equal(immune.errors.length, 0);
    assert.equal(immune.cleanedText, immuneText);

    // 4. Markdown 围栏代码块内的语法示例完全跳过
    const fenced = '用法示例：\n```txt\n@{"D:\\should_not_parse.py"}\n```\n真实发送：@{"D:\\real_send.py"}';
    const fencedRes = braceMentions.parseBracePathMentions(fenced);
    assert.deepEqual(fencedRes.paths, ['D:\\real_send.py']);
    assert.match(fencedRes.cleanedText, /should_not_parse\.py/);

    // 5. 手抖漏写闭合引号精准报错拦截（用于保留输入框草稿）
    const brokenQuote = braceMentions.parseBracePathMentions('帮我看 @{"D:\\broken\\path.py}');
    assert.equal(brokenQuote.errors.length, 1);
    assert.equal(brokenQuote.errors[0].kind, 'unclosed_quote');

    // 6. 光标位于未闭合 @{... 内时，通知 @联想框静默避让
    const typing = '先写一句 @{"D:\\work\\in_progress';
    assert.equal(braceMentions.isCursorInsideBraceMention(typing, typing.length), true);
    const closed = '先写一句 @{"D:\\work\\done.py"} 再 @note';
    assert.equal(braceMentions.isCursorInsideBraceMention(closed, closed.length), false);
});

// ============================================================================
// 单元 U4：>1MB 勾选确认弹窗（逐项勾选、全选、取消全选、ESC 取消保留草稿）
// ============================================================================

test('U4: oversize-file-modal supports select-all, clear-all, individual toggle, and Escape cancel', async () => {
    const dom = new JSDOM('<!doctype html><body><textarea id="draft"></textarea></body>');
    const doc = dom.window.document;
    const candidates = [
        { path: 'D:\\logs\\a.log', name: 'a.log', size: 2 * 1024 * 1024 },
        { path: 'D:\\logs\\b.log', name: 'b.log', size: 3 * 1024 * 1024 },
    ];

    const promise1 = oversizeModal.confirmOversizeSourceFiles(candidates, { document: doc });
    const modal = doc.querySelector('.vcp-oversize-modal-dialog');
    assert.ok(modal, 'modal mounted');

    // 点击“取消全选”，再单独勾选第 2 个文件 b.log，然后确认
    modal.querySelector('[data-action="clear-all"]').click();
    const boxes = [...modal.querySelectorAll('.vcp-oversize-checkbox')];
    assert.deepEqual(boxes.map(b => b.checked), [false, false]);

    boxes[1].checked = true;
    boxes[1].dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    modal.querySelector('[data-action="confirm"]').click();

    const res1 = await promise1;
    assert.equal(res1.confirmed, true);
    assert.deepEqual(res1.selectedPaths, ['D:\\logs\\b.log']);
    assert.equal(doc.querySelector('.vcp-oversize-modal-overlay'), null, 'modal cleaned up');

    // 测试按 Escape 取消：返回 confirmed: false，供发送流中止并保留草稿
    const promise2 = oversizeModal.confirmOversizeSourceFiles(candidates, { document: doc });
    doc.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    const res2 = await promise2;
    assert.equal(res2.confirmed, false);
    assert.deepEqual(res2.selectedPaths, []);
    dom.window.close();
});

// ============================================================================
// 单元 U2 & 四端合龙：副屏右键回形针源文件模式 + @{...} 发送展开与报错保留草稿
// ============================================================================

test('U2 & U3 integration: side-chat right-click passes source linkMode and @{...} aborts cleanly on missing path', async () => {
    const dom = new JSDOM('<div id="mount"></div>');
    const prevWindow = globalThis.window;
    globalThis.window = dom.window;
    globalThis.VCPBracePathMentions = braceMentions;
    globalThis.VCPOversizeFileModal = oversizeModal;
    globalThis.VCPSourceLinkHelper = sourceLinkHelper;

    const selectCalls = [];
    const resolveCalls = [];
    const toasts = [];
    let sentPayload = null;
    const core = coreStub({ onCommand: (name, body) => { if (name === 'submit') sentPayload = body.message; return null; } });

    const container = dom.window.document.getElementById('mount');
    const descriptor = {
        id: 'side-src',
        title: 'Side Source Test',
        parent: { itemId: 'agent-1', topicId: 'parent-t', name: 'Agent' },
        child: { itemId: 'agent-1', topicId: 'child-t' },
        contextMode: 'references-only',
        model: 'gpt-test',
    };

    const handle = await mountSideChatSurface(container, {
        descriptor,
        chatCapabilities: {
            repository: {
                getHistory: async () => [],
                saveHistory: async () => ({ success: true }),
            },
            createRenderer: ({ conversation }) => ({
                renderer: { renderHistory: async () => {}, dispose: async () => {} },
                conversation: {
                    selectedItemRef: { get: () => conversation.selectedItem },
                    topicIdRef: { get: () => conversation.topicId },
                    historyRef: { get: () => [], set: () => {} },
                    replaceHistory: () => {},
                    dispose: () => {},
                },
                dispose: async () => {},
            }),
            // 发送是交给聊天核心的一次 submit，正文与附件在它带的消息里
            createCoreClient: core.capabilities.createCoreClient,
            uiHelper: {
                showToastNotification: (m, ty) => toasts.push([m, ty]),
                updateAttachmentPreview: () => {},
            },
            electronAPI: {
                ...core.api,
                selectFilesToSend: async (...args) => {
                    selectCalls.push(args);
                    return {
                        success: true,
                        attachments: [{ name: 'ext.rs', type: 'text/plain', size: 12, internalPath: 'file:///D:/ext.rs', isLiveReference: true, liveSource: 'external' }],
                    };
                },
                resolveSourceLinks: async (_a, _t, paths, opts) => {
                    resolveCalls.push({ paths, opts });
                    if (paths.includes('/nonexistent/missing.py')) {
                        return { success: false, attachments: [], oversizeCandidates: [], errors: [{ path: '/nonexistent/missing.py', error: '路径未找到: /nonexistent/missing.py' }] };
                    }
                    return {
                        success: true,
                        attachments: paths.map(p => ({
                            name: path.basename(p),
                            type: 'text/plain',
                            size: 42,
                            internalPath: `file://${p}`,
                            sourcePath: p,
                            isLiveReference: true,
                            liveSource: 'external',
                        })),
                        oversizeCandidates: [],
                        errors: [],
                    };
                },
            },
        },
    });

    for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 5));
    const attachBtn = container.querySelector('.side-chat-attach-btn');
    const textarea = container.querySelector('.side-chat-textarea');
    const form = container.querySelector('.side-chat-composer');

    assert.match(attachBtn.title, /右键以源文件链路引用/);

    // 1. 右键点击回形针按钮 ➔ 触发 { linkMode: 'source' }
    const rightClick = new dom.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    attachBtn.dispatchEvent(rightClick);
    assert.equal(rightClick.defaultPrevented, true);
    await new Promise(r => setTimeout(r, 15));
    assert.deepEqual(selectCalls, [['agent-1', 'child-t', { linkMode: 'source' }]]);

    // 2. 提交含错误路径的 @{"/nonexistent/missing.py"} ➔ Toast 报错且草稿完整保留不丢失
    textarea.value = '帮我检查 @{"/nonexistent/missing.py"}';
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 15));
    assert.equal(sentPayload, null, 'missing path must abort send');
    assert.equal(textarea.value, '帮我检查 @{"/nonexistent/missing.py"}', 'draft preserved untouched');
    assert.ok(toasts.some(([m]) => m.includes('路径未找到')));

    // 3. 修正路径为 @{"/tmp/ok.py"} 再次提交 ➔ 剥除语法块并与刚才右键选中的 ext.rs 一起发出
    textarea.value = '帮我检查 @{"/tmp/ok.py"}';
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 25));
    assert.ok(sentPayload, 'valid path sent');
    assert.equal(sentPayload.content, '帮我检查');
    assert.equal(sentPayload.attachments.length, 2);
    assert.equal(sentPayload.attachments[0].name, 'ext.rs');
    assert.equal(sentPayload.attachments[1].name, 'ok.py');
    assert.equal(sentPayload.attachments[1].isLiveReference, true);
    assert.equal(textarea.value, '', 'draft cleared after successful send');

    await handle.dispose();
    dom.window.close();
    globalThis.window = prevWindow;
});
// ============================================================================
// 补充验证：.gitignore 深层文件实时引用、>1MB 部分勾选过滤与 inputEnhancer 避让
// ============================================================================

test('U1 & U4: gitignored files at arbitrary depth in workspace resolve as live references and respect >1MB oversize gate', async (t) => {
    const { WorkspaceIndex } = require('../modules/services/workspaceIndex.js');
    const wsRoot = makeTempDir();
    t.after(() => fs.rmSync(wsRoot, { recursive: true, force: true }));

    fs.writeFileSync(path.join(wsRoot, '.gitignore'), 'ignored_dir/\n*.secret.log\n', 'utf8');
    const deepIgnoredFile = path.join(wsRoot, 'ignored_dir', 'deep', 'nested', 'trace.secret.log');
    fs.mkdirSync(path.dirname(deepIgnoredFile), { recursive: true });
    fs.writeFileSync(deepIgnoredFile, 'gitignored content v1', 'utf8');

    const index = new WorkspaceIndex({ watch: false });
    t.after(() => index.dispose());
    index.configure([{ id: 'ws_ign', alias: 'myrepo', path: wsRoot, enabled: true }]);

    // @搜索索引会忽略它，但文件管理器/路径解析 resolveFile 依然精准命中工作区归属
    const searchHits = await index.search('trace.secret.log', { alias: 'myrepo' });
    assert.equal(searchHits.length, 0, 'search respects .gitignore');

    const owner = index.resolveFile(deepIgnoredFile);
    assert.ok(owner, 'resolveFile resolves gitignored file inside workspace');
    assert.equal(owner.relPath, 'ignored_dir/deep/nested/trace.secret.log');

    const liveRef = await fileManager.createLiveFileReference(owner.absolutePath, 'trace.secret.log', 'text/plain', {
        workspace: { workspaceId: owner.workspaceId, alias: owner.alias, relPath: owner.relPath },
    });
    assert.equal(liveRef.isLiveReference, true);
    assert.equal(liveRef.liveSource, 'workspace');

    // >1MB 文件默认抛出 LIVE_REFERENCE_OVERSIZE，用户勾选确认后传 allowOversize: true 即可零复制放行
    const bigIgnoredFile = path.join(wsRoot, 'ignored_dir', 'big_dump.log');
    fs.writeFileSync(bigIgnoredFile, Buffer.alloc(fileManager.WORKSPACE_LIVE_MAX_BYTES + 128, 0x41));
    await assert.rejects(
        () => fileManager.createLiveFileReference(bigIgnoredFile, 'big_dump.log', 'text/plain', {
            workspace: { workspaceId: owner.workspaceId, alias: owner.alias, relPath: 'ignored_dir/big_dump.log' },
        }),
        (err) => err?.code === 'LIVE_REFERENCE_OVERSIZE'
    );

    const approvedBigRef = await fileManager.createLiveFileReference(bigIgnoredFile, 'big_dump.log', 'text/plain', {
        workspace: { workspaceId: owner.workspaceId, alias: owner.alias, relPath: 'ignored_dir/big_dump.log' },
        allowOversize: true,
    });
    assert.equal(approvedBigRef.isLiveReference, true);
    assert.equal(approvedBigRef.hash, null);
    assert.equal(approvedBigRef.size, fileManager.WORKSPACE_LIVE_MAX_BYTES + 128);
});

test('U3 & U4: pickFilesWithSourceSupport filters unchecked >1MB files while keeping normal files', async () => {
    const dom = new JSDOM('<!doctype html><body></body>');
    const prevDoc = globalThis.document;
    globalThis.VCPOversizeFileModal = oversizeModal;

    const resolvedBatches = [];
    const chatAPI = {
        selectFilesToSend: async () => ({
            success: true,
            attachments: [
                { name: 'small.py', type: 'text/plain', size: 120, internalPath: 'file:///D:/small.py', isLiveReference: true },
            ],
            oversizeCandidates: [
                { path: 'D:\\keep_big.py', name: 'keep_big.py', size: 1500000, linkMode: 'source' },
                { path: 'D:\\skip_big.py', name: 'skip_big.py', size: 2500000, linkMode: 'source' },
            ],
        }),
        resolveSourceLinks: async (_a, _t, paths, opts) => {
            resolvedBatches.push({ paths, opts });
            return {
                success: true,
                attachments: paths.map(p => ({
                    name: path.basename(p),
                    type: 'text/plain',
                    size: 1500000,
                    internalPath: `file://${p}`,
                    isLiveReference: true,
                })),
                errors: [],
            };
        },
    };

    const pickPromise = sourceLinkHelper.pickFilesWithSourceSupport({
        chatAPI,
        agentId: 'agent-1',
        topicId: 'topic-1',
        linkMode: 'source',
        doc: dom.window.document,
    });

    // 在弹窗中取消勾选第 2 个大文件 D:\skip_big.py，保留第 1 个 D:\keep_big.py
    await new Promise(r => setTimeout(r, 10));
    const checkboxes = [...dom.window.document.querySelectorAll('.vcp-oversize-checkbox')];
    assert.equal(checkboxes.length, 2);
    checkboxes[1].checked = false;
    checkboxes[1].dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    dom.window.document.querySelector('[data-action="confirm"]').click();

    const finalRes = await pickPromise;
    assert.equal(finalRes.attachments.length, 2);
    assert.deepEqual(finalRes.attachments.map(a => a.name), ['small.py', 'keep_big.py']);
    assert.equal(resolvedBatches.length, 1);
    assert.deepEqual(resolvedBatches[0].paths, ['D:\\keep_big.py']);
    assert.equal(resolvedBatches[0].opts.allowOversize, true);

    dom.window.close();
    globalThis.document = prevDoc;
});

test('U3: inputEnhancer suppresses @suggestion popup while typing inside @{...} and resumes afterwards', async () => {
    const enhancerSource = fs.readFileSync(new URL('../modules/inputEnhancer.js', import.meta.url), 'utf8');
    const dom = new JSDOM('<!doctype html><body><div id="composer"><textarea id="msg"></textarea></div></body>', {
        runScripts: 'dangerously',
        url: 'http://localhost/',
    });
    const { window } = dom;
    window.VCPBracePathMentions = braceMentions;
    window.eval(enhancerSource);

    let searchCount = 0;
    const msg = window.document.getElementById('msg');
    window.inputEnhancer.initializeInputEnhancer({
        messageInput: msg,
        dropTargetElement: window.document.getElementById('composer'),
        electronAPI: {
            searchNotes: async () => { searchCount++; return [{ name: 'NoteA.md', path: 'D:\\Notes\\NoteA.md' }]; },
            listWorkspaces: async () => ({ success: true, workspaces: [], activeWorkspaceId: null }),
            searchWorkspaceFiles: async () => ({ success: true, results: [] }),
            onAddFileToInput: () => () => {},
        },
        attachedFiles: { append: () => {} },
        updateAttachmentPreview: () => {},
        getCurrentAgentId: () => 'a1',
        getCurrentTopicId: () => 't1',
    });

    // 1. 光标在未闭合的 @{"D:\foo\@bar 内部时，不触发笔记搜索弹窗
    msg.value = '@{"D:\\foo\\@bar';
    msg.selectionStart = msg.selectionEnd = msg.value.length;
    msg.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 15));
    assert.equal(searchCount, 0, 'must not trigger @mention search inside unclosed @{...}');

    // 2. 闭合 } 后再输入普通 @Note，正常弹出联想框
    msg.value = '@{"D:\\foo\\bar.py"} @Note';
    msg.selectionStart = msg.selectionEnd = msg.value.length;
    msg.dispatchEvent(new window.Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 20));
    assert.equal(searchCount, 1);
    const popup = window.document.getElementById('note-suggestion-popup');
    assert.equal(popup?.style.display, 'block');

    await window.inputEnhancer.dispose();
    dom.window.close();
});