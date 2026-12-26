import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

import {
    TOOL_RESULT_START_MARKER as START,
    TOOL_RESULT_END_MARKER as END,
    isToolResultHidden,
    stripHiddenToolResults,
    inspectToolResultsVisibility,
    setAllToolResultsHidden,
    applyTextReplacementsToAssistantSegments,
    inspectMessageContextVisibility,
} from '../modules/renderer/toolResultRegions.js';
import { expandHostedHistoryMessage } from '../modules/chat/hostedToolHistory.js';
import { removeToolCard } from '../modules/renderer/toolCardHistoryEdit.js';
import { createSideChatMessageActions } from '../modules/renderer/side-chat/message-actions.js';

const require = createRequire(import.meta.url);

const makeToolResult = (toolName, body, hidden = false) =>
    `${START}${hidden ? ' [HIDDEN]' : ''}\n- 工具名称: ${toolName}\n- 执行状态: ✅ SUCCESS\n- 返回内容: ${body}\n${END}`;

const makeFcCall = (id, toolName) => ({
    id,
    type: 'function',
    function: {
        name: 'vcptools',
        arguments: JSON.stringify({ tool_name: toolName }),
    },
});

const makeReceipt = (batchId, ...results) =>
    `<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:${batchId}]>>>\n${results.join('\n\n')}\n<<<[VCP_TOOL_BATCH_END:${batchId}]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;

test('上下文批量显隐状态机矩阵与极端协议边界: 纯文本/检查点过滤、部分隐藏判全隐、全隐判全开、未闭合流尾巴隔离', () => {
    // 1. 纯文本与上下文压缩检查点均不生成菜单项
    assert.equal(inspectMessageContextVisibility({ id: 'm0', role: 'user', content: '普通对话' }).action, null);
    assert.equal(inspectMessageContextVisibility({
        id: 'cp1',
        role: 'system',
        __vcpContextCheckpoint: true,
        content: makeToolResult('ReadCode', 'inside checkpoint'),
        attachments: [{ name: 'a.txt', type: 'text/plain' }],
    }).action, null);

    // 2. 仅工具结果：全显 -> 全隐藏结果；半隐 -> 全隐藏结果；全隐 -> 全开启结果
    const r1Vis = makeToolResult('ReadCode', 'alpha', false);
    const r2Vis = makeToolResult('Search', 'beta', false);
    const r1Hid = makeToolResult('ReadCode', 'alpha', true);
    const r2Hid = makeToolResult('Search', 'beta', true);

    const allToolsVisible = inspectMessageContextVisibility({ id: 'm1', role: 'assistant', content: `${r1Vis}\n\n${r2Vis}` });
    assert.equal(allToolsVisible.action?.label, '全隐藏结果');
    assert.equal(allToolsVisible.action?.targetHidden, true);
    assert.equal(allToolsVisible.action?.icon, 'fa-eye-slash');

    const partialToolsHidden = inspectMessageContextVisibility({ id: 'm1', role: 'assistant', content: `${r1Hid}\n\n${r2Vis}` });
    assert.equal(partialToolsHidden.action?.label, '全隐藏结果');
    assert.equal(partialToolsHidden.action?.targetHidden, true);

    const allToolsHidden = inspectMessageContextVisibility({ id: 'm1', role: 'assistant', content: `${r1Hid}\n\n${r2Hid}` });
    assert.equal(allToolsHidden.action?.label, '全开启结果');
    assert.equal(allToolsHidden.action?.targetHidden, false);
    assert.equal(allToolsHidden.action?.icon, 'fa-eye');

    // 3. 仅附件：全显 / 半隐 -> 全隐藏附件；全隐 -> 全开启附件
    const attVis = { name: 'a.png', type: 'image/png', src: 'file:///a.png' };
    const attHid = { name: 'b.png', type: 'image/png', src: 'file:///b.png', hiddenInContext: true };

    assert.equal(
        inspectMessageContextVisibility({ id: 'u1', role: 'user', content: '', attachments: [attVis, attHid] }).action?.label,
        '全隐藏附件'
    );
    assert.equal(
        inspectMessageContextVisibility({ id: 'u1', role: 'user', content: '', attachments: [attHid, { ...attHid }] }).action?.label,
        '全开启附件'
    );

    // 4. 混合楼层（同时包含工具结果与附件）：任一未隐藏 -> 一键全隐藏；全隐藏 -> 一键全开启
    assert.equal(
        inspectMessageContextVisibility({ id: 'mix1', role: 'assistant', content: r1Hid, attachments: [attVis] }).action?.label,
        '一键全隐藏'
    );
    assert.equal(
        inspectMessageContextVisibility({ id: 'mix1', role: 'assistant', content: r1Vis, attachments: [attHid] }).action?.label,
        '一键全隐藏'
    );
    assert.equal(
        inspectMessageContextVisibility({ id: 'mix1', role: 'assistant', content: r1Hid, attachments: [attHid] }).action?.label,
        '一键全开启'
    );

    // 5. 特殊字符(零宽/CRLF/嵌套标记字面量)与未闭合尾巴隔离
    const nestedBody = `const s = '${START}';\r\n\u200B🔥\r\nconst e = '${END}';`;
    const closedNested = makeToolResult('GetCode', nestedBody, false);
    const unclosedTail = `${START}\n- 工具名称: StreamingTool\n- 返回内容: half output`;
    const streamText = `前文\r\n${closedNested}\r\n${unclosedTail}`;

    const stats = inspectToolResultsVisibility(streamText);
    assert.equal(stats.total, 1, '未闭合流尾巴不计入可隐藏闭合块');
    const hiddenBatch = setAllToolResultsHidden(streamText, true);
    assert.equal(hiddenBatch.changedCount, 1);
    assert.ok(hiddenBatch.text.endsWith(unclosedTail), '未闭合流尾巴必须原样保留');
    assert.equal(isToolResultHidden(hiddenBatch.blocks[0].raw), true);

    const restoredBatch = setAllToolResultsHidden(hiddenBatch.text, false);
    assert.equal(restoredBatch.text, streamText, '全隐藏再全开启应无损往返还原');
});

test('多轮 FC assistantSegments 精确同步: 批量显隐不坍缩分段回合，且兼容 expandHostedHistoryMessage 与 removeToolCard', () => {
    const res1 = makeToolResult('ReadCode', 'turn-1-payload');
    const res2 = makeToolResult('Search', 'turn-2-payload-A');
    const res3 = makeToolResult('Outline', 'turn-2-payload-B');

    const segments = [
        { content: '第一轮思考\u200B\r\n' },
        { tool_calls: [makeFcCall('call_1', 'ReadCode')] },
        { content: makeReceipt('b1', res1), receipt: true },
        { content: '第二轮推进🔥\n' },
        { tool_calls: [makeFcCall('call_2', 'Search'), makeFcCall('call_3', 'Outline')] },
        { content: makeReceipt('b2', res2, res3), receipt: true },
        { content: '最终答复' },
    ];
    const sourceText = segments.map(s => s.content ?? '').join('');

    // 批量全隐藏跨越 b1 与 b2 两个不相邻的 receipt segment
    const batchHide = setAllToolResultsHidden(sourceText, true);
    assert.equal(batchHide.changedCount, 3);
    const hiddenSegments = applyTextReplacementsToAssistantSegments(segments, sourceText, batchHide.blocks);

    // 核心不变量 1：拼接严格等于更新后的完整 content
    assert.equal(hiddenSegments.map(s => s.content ?? '').join(''), batchHide.text);
    // 核心不变量 2：分段数量、tool_calls 引用、中间正文与 receipt 标记零坍缩
    assert.equal(hiddenSegments.length, segments.length);
    assert.equal(hiddenSegments[1], segments[1]);
    assert.equal(hiddenSegments[3].content, '第二轮推进🔥\n');
    assert.equal(hiddenSegments[4], segments[4]);
    assert.equal(hiddenSegments[2].receipt, true);
    assert.equal(hiddenSegments[5].receipt, true);

    // 核心不变量 3：expandHostedHistoryMessage 依旧展开为多轮 assistant + user 回执，且剥离后不含隐藏载荷
    const hiddenMsg = { id: 'fc_1', role: 'assistant', content: batchHide.text, assistantSegments: hiddenSegments };
    const projected = expandHostedHistoryMessage(hiddenMsg);
    assert.equal(projected.length, 5);
    assert.equal(projected[1].role, 'user');
    assert.equal(projected[3].role, 'user');
    for (const turn of projected) {
        const stripped = stripHiddenToolResults(turn.content);
        assert.ok(!stripped.includes('turn-1-payload'));
        assert.ok(!stripped.includes('turn-2-payload-A'));
        assert.ok(!stripped.includes('turn-2-payload-B'));
    }

    // 核心不变量 4：切换显隐后 removeToolCard（右键“仅删结果”和“仅删工具”）依然精确生效
    const simpleHash = str => {
        let h = 2166136261;
        for (let i = 0; i < str.length; i++) {
            h ^= str.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return (h >>> 0).toString(36);
    };
    const targetBlockRaw = batchHide.blocks[1].raw;
    const afterDeleteResult = removeToolCard(hiddenMsg, { kind: 'result', key: simpleHash(targetBlockRaw) }, simpleHash);
    assert.ok(afterDeleteResult, '隐藏后的 FC 工具结果卡仍可被右键“仅删结果”精确定位删除');
    assert.equal(
        afterDeleteResult.assistantSegments.map(s => s.content ?? '').join(''),
        afterDeleteResult.content
    );
});

test('JSDOM 全栈集成: 主聊/群聊右键菜单、多轮重复FC卡单点与全隐联动、附件闭包旧值回归、副屏菜单及落盘失败回滚', async () => {
    const { marked } = require('marked');
    const dom = new JSDOM(
        '<!doctype html><html><head></head><body><div class="chat-messages-container"><div id="chat"></div></div></body></html>',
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
        const [
            uiHelperMod,
            { createStreamProjection },
            { createStreamTransientHistory },
            { createMessageRenderer },
        ] = await Promise.all([
            import('../modules/ui-helpers.js'),
            import('../modules/renderer/streamManager.js'),
            import('../modules/chat/streamTransientHistory.js'),
            import('../modules/messageRenderer.js'),
        ]);
        const uiHelper = uiHelperMod.uiHelperFunctions || globalThis.window.uiHelperFunctions;

        // 构造两条完全相同输出文本的跨轮次 FC 结果卡 + 第三张结果卡，刁难同哈希跨段定位
        const dupResA = makeToolResult('CheckStatus', 'IDENTICAL_OK');
        const dupResB = makeToolResult('CheckStatus', 'IDENTICAL_OK');
        const resC = makeToolResult('ReadCode', 'code_body_c');
        const fcSegments = [
            { content: 'Turn 1\n' },
            { tool_calls: [makeFcCall('c1', 'CheckStatus')] },
            { content: makeReceipt('batch_1', dupResA), receipt: true },
            { content: 'Turn 2\n' },
            { tool_calls: [makeFcCall('c2', 'CheckStatus'), makeFcCall('c3', 'ReadCode')] },
            { content: makeReceipt('batch_2', dupResB, resC), receipt: true },
            { content: '总结完毕' },
        ];
        const fcMsg = {
            id: 'fc_assistant_1',
            role: 'assistant',
            content: fcSegments.map(s => s.content ?? '').join(''),
            assistantSegments: fcSegments,
            timestamp: Date.now(),
        };

        const userAttMsg = {
            id: 'user_att_1',
            role: 'user',
            content: '请审阅这两个文件',
            timestamp: Date.now() + 1,
            attachments: [
                { name: 'one.txt', type: 'text/plain', size: 10, src: 'file:///D:/one.txt', _fileManagerData: { internalPath: 'file:///D:/one.txt' } },
                { name: 'two.txt', type: 'text/plain', size: 20, src: 'file:///D:/two.txt', _fileManagerData: { internalPath: 'file:///D:/two.txt' } },
            ],
        };

        const mixedSideMsg = {
            id: 'mixed_side_1',
            role: 'assistant',
            content: `生成结果如下：\n\n${makeToolResult('Exporter', 'exported ok')}`,
            timestamp: Date.now() + 2,
            attachments: [
                { name: 'out.md', type: 'text/markdown', size: 18, src: 'file:///D:/out.md', _fileManagerData: { internalPath: 'file:///D:/out.md' } },
            ],
        };

        let currentHistory = [fcMsg, userAttMsg, mixedSideMsg];
        let failNextMutation = false;
        let beforeMutationFails = null;
        let currentTopicId = 'topic_1';
        const mutationCategories = [];
        const toasts = [];
        const singleAttachmentToggleCalls = [];

        const historyRef = { get: () => currentHistory, set: v => { currentHistory = v; } };
        const selectedRef = { get: () => ({ id: 'agent_1', type: 'agent', name: 'Assistant', config: {} }), set() {} };
        const topicRef = { get: () => currentTopicId, set() {} };
        const settingsRef = { get: () => ({ enableSmoothStreaming: false, enableAiMessageButtons: false }), set() {} };
        const repository = { async getHistory() { return currentHistory; }, async saveHistory() { return { success: true }; } };
        const transientStreamHistory = createStreamTransientHistory({ repository, currentHistory: { get: historyRef.get, replace: historyRef.set } });
        const streamProjection = createStreamProjection();
        const chatDiv = dom.window.document.getElementById('chat');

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
            enableContextMenu: true,
            enableMiddleClick: false,
            exposeGlobalCommands: false,
        });

        renderer.initializeMessageRenderer({
            chatRepository: repository,
            historyMutationAuthority: {
                replace: async () => ({ history: currentHistory }),
                mutate: async (desc, fn) => {
                    if (failNextMutation) {
                        failNextMutation = false;
                        beforeMutationFails?.();
                        throw new Error('模拟磁盘写入拒绝');
                    }
                    mutationCategories.push(desc?.category);
                    const committed = fn(currentHistory);
                    currentHistory = committed;
                    return { history: committed };
                },
            },
            currentChatHistoryRef: historyRef,
            currentSelectedItemRef: selectedRef,
            currentTopicIdRef: topicRef,
            transientStreamHistory,
            globalSettingsRef: settingsRef,
            chatMessagesDiv: chatDiv,
            electronAPI: {
                openImageViewer() {},
                showImageContextMenu() {},
                sendOpenExternalLink() {},
            },
            markedInstance: marked,
            uiHelper: {
                scrollToBottom() {},
                showToastNotification: (text, type) => toasts.push({ text, type }),
                resolveAttachmentFileVisual: uiHelper.resolveAttachmentFileVisual,
            },
            messageCommands: {
                toggleAttachmentVisibilityInMessage: async (mid, idx, nextHidden) => {
                    singleAttachmentToggleCalls.push({ mid, idx, nextHidden });
                    currentHistory = currentHistory.map(m => {
                        if (m.id !== mid) return m;
                        const nextAtts = m.attachments.map((a, i) => {
                            if (i !== idx) return a;
                            const copy = { ...a };
                            if (nextHidden) copy.hiddenInContext = true;
                            else delete copy.hiddenInContext;
                            return copy;
                        });
                        return { ...m, attachments: nextAtts };
                    });
                    return { success: true, hiddenInContext: nextHidden };
                },
                removeAttachmentFromMessage: async () => {},
            },
            summarizeTopicFromMessages: async () => '',
            handleCreateBranch: async () => false,
        });

        for (const msg of currentHistory) {
            await renderer.renderMessage(msg, true);
        }
        await new Promise(r => setTimeout(r, 80));

        const getMenuOption = (label) =>
            [...dom.window.document.querySelectorAll('#chatContextMenu .context-menu-item')]
                .find(el => el.textContent.trim() === label);
        const rightClickBubble = (bubbleEl) => {
            const target = bubbleEl.querySelector('.md-content') || bubbleEl;
            target.dispatchEvent(new dom.window.MouseEvent('contextmenu', {
                bubbles: true,
                cancelable: true,
                clientX: 40,
                clientY: 40,
            }));
        };

        // ── Case A: 多轮 FC 工具结果卡片右键「全隐藏结果」→ 单点第二轮同哈希卡开启 → 右键变回「全隐藏结果」──
        const fcBubble = chatDiv.querySelector('.message-item[data-message-id="fc_assistant_1"]');
        const fcResultBubbles = [...fcBubble.querySelectorAll('.vcp-tool-result-bubble')];
        assert.equal(fcResultBubbles.length, 3);

        rightClickBubble(fcBubble);
        const hideResultsOpt = getMenuOption('全隐藏结果');
        assert.ok(hideResultsOpt, '存在未隐藏工具结果时应显示“全隐藏结果”');
        hideResultsOpt.click();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(mutationCategories.at(-1), 'message-context-batch-hide');
        assert.ok(fcResultBubbles.every(b => b.classList.contains('vcp-tool-result-bubble--hidden')));
        const savedFc1 = currentHistory.find(m => m.id === 'fc_assistant_1');
        assert.equal(savedFc1.assistantSegments.map(s => s.content ?? '').join(''), savedFc1.content);

        // 全隐藏后再次右键，必须翻转为「全开启结果」
        rightClickBubble(fcBubble);
        assert.ok(getMenuOption('全开启结果'), '全部隐藏后右键应显示“全开启结果”');
        assert.equal(getMenuOption('全隐藏结果'), undefined);

        // 点击第二轮（全局索引 1，局部段索引 0，且原文与全局索引 0 同哈希）的小眼睛恢复单张卡片
        const secondBubbleBtn = fcResultBubbles[1].querySelector('.vcp-tool-result-toggle-btn');
        secondBubbleBtn.click();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(fcResultBubbles[0].classList.contains('vcp-tool-result-bubble--hidden'), true, '第一轮同哈希卡必须保持隐藏');
        assert.equal(fcResultBubbles[1].classList.contains('vcp-tool-result-bubble--hidden'), false, '第二轮被点击的同哈希卡应精准恢复显示');
        const savedFc2 = currentHistory.find(m => m.id === 'fc_assistant_1');
        assert.equal(savedFc2.assistantSegments.map(s => s.content ?? '').join(''), savedFc2.content, '单卡切换后 FC 分段拼接不变量依然成立');

        // 此时 2 隐 1 显（至少有一个未被隐藏），右键应再次显示「全隐藏结果」
        rightClickBubble(fcBubble);
        assert.ok(getMenuOption('全隐藏结果'));

        // ── Case B: 用户多附件右键「全隐藏附件」→ 紧接单点小眼睛回归验证（无闭包旧值失灵）──
        const userBubble = chatDiv.querySelector('.message-item[data-message-id="user_att_1"]');
        const wrappers = [...userBubble.querySelectorAll('.message-attachment-wrapper')];
        assert.equal(wrappers.length, 2);

        const mutCountBeforeAttBatch = mutationCategories.length;
        rightClickBubble(userBubble);
        const hideAttsOpt = getMenuOption('全隐藏附件');
        assert.ok(hideAttsOpt, '用户多附件楼层应显示“全隐藏附件”');
        hideAttsOpt.click();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(mutationCategories.length, mutCountBeforeAttBatch + 1, '多附件批量隐藏必须合并为单次原子写盘');
        assert.ok(wrappers.every(w => w.classList.contains('is-hidden')));

        rightClickBubble(userBubble);
        assert.ok(getMenuOption('全开启附件'), '附件全隐藏后应翻转为“全开启附件”');

        // 关键回归：外部批量隐藏后，立刻左键单点第 1 个附件的小眼睛，首次点击必须立即发送 nextHidden=false 恢复它！
        const firstEyeBtn = wrappers[0].querySelector('.message-attachment-eye-btn');
        firstEyeBtn.click();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(singleAttachmentToggleCalls.length, 1);
        assert.equal(singleAttachmentToggleCalls[0].nextHidden, false, '单卡小眼睛不得被陈旧闭包 isHidden 误导');
        assert.equal(wrappers[0].classList.contains('is-hidden'), false);
        assert.equal(wrappers[1].classList.contains('is-hidden'), true);

        // 此时 1 显 1 隐，右键应重现「全隐藏附件」
        rightClickBubble(userBubble);
        assert.ok(getMenuOption('全隐藏附件'));

        // ── Case C: 副屏 Side-Chat 右键菜单对混合楼层显示「一键全隐藏 / 一键全开启」──
        const mixedBubble = chatDiv.querySelector('.message-item[data-message-id="mixed_side_1"]');
        const sideActions = createSideChatMessageActions({
            store: { isDisposed: false },
            chatCapabilities: { uiHelper: { showToastNotification: (t, ty) => toasts.push({ text: t, type: ty }) } },
            descriptor: {},
            doc: dom.window.document,
            root: mixedBubble,
            textarea: null,
            getHistory: () => currentHistory,
            mutateHistory: async () => ({ success: true }),
            removeMessage: async () => {},
            isBusy: () => false,
            editMessage: () => {},
            inspectContextVisibility: msg => renderer.inspectMessageContextVisibility(msg),
            setContextItemsVisibility: (item, hidden) => renderer.setMessageContextItemsVisibility(item, hidden),
            regenerate: () => {},
            updateEmptyState: () => {},
            pinToBottomIfSticky: () => {},
        });

        rightClickBubble(mixedBubble);
        const sideHideOpt = getMenuOption('一键全隐藏');
        assert.ok(sideHideOpt, '同时含工具结果与附件的副屏消息应显示“一键全隐藏”');
        sideHideOpt.click();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(mixedBubble.querySelector('.vcp-tool-result-bubble').classList.contains('vcp-tool-result-bubble--hidden'), true);
        assert.equal(mixedBubble.querySelector('.message-attachment-wrapper').classList.contains('is-hidden'), true);

        rightClickBubble(mixedBubble);
        const sideShowOpt = getMenuOption('一键全开启');
        assert.ok(sideShowOpt, '混合楼层全部隐藏后应显示“一键全开启”');
        sideShowOpt.click();
        await new Promise(r => setTimeout(r, 30));

        assert.equal(mixedBubble.querySelector('.vcp-tool-result-bubble').classList.contains('vcp-tool-result-bubble--hidden'), false);
        assert.equal(mixedBubble.querySelector('.message-attachment-wrapper').classList.contains('is-hidden'), false);

        // ── Case D: 磁盘持久化拒绝时内存历史与模型完整回滚 ──
        failNextMutation = true;
        const snapshotBeforeFail = JSON.stringify(currentHistory.find(m => m.id === 'mixed_side_1'));
        const failRes = await renderer.setMessageContextItemsVisibility(mixedBubble, true);
        assert.equal(failRes.success, false);
        assert.equal(JSON.stringify(currentHistory.find(m => m.id === 'mixed_side_1')), snapshotBeforeFail);

        // ── Case E: 等待写盘时切到沿用同一消息编号的分支，旧话题的失败不能改写分支里的消息 ──
        const mixedBefore = currentHistory.find(m => m.id === 'mixed_side_1');
        const branchMessage = { ...mixedBefore, content: '分支里改过的内容', attachments: [] };
        const toastCount = toasts.length;
        failNextMutation = true;
        beforeMutationFails = () => {
            currentTopicId = 'topic_branch';
            currentHistory = [branchMessage];
        };
        const staleRes = await renderer.setMessageContextItemsVisibility(mixedBubble, true);
        assert.equal(staleRes.success, false);
        assert.deepEqual(currentHistory, [branchMessage]);
        assert.equal(toasts.length, toastCount, '旧话题的结果不在新话题里提示');

        sideActions.dispose();
        await renderer.disposeRootResources(chatDiv);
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
