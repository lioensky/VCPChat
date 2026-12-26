'use strict';

// 群聊窗口一侧交给聊天核心的意图：发言、邀请、JEV 开场与继续、只停后续；以及邀请栏照 round 标出成员。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8').replace(/\r\n/g, '\n');
const source = read('Groupmodules/grouprenderer.js');
const slice = (from, to) => {
    const start = source.indexOf(from);
    const end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `找不到片段：${from}`);
    return source.slice(start, end);
};
const body = [
    slice('const groupTopic = ', 'async function loadGroupChatHistory('),
    slice('// JEV 开场', '// Public API for GroupRenderer'),
].join('\n');
const topic = { ownerType: 'group', ownerId: 'g1', topicId: 't1' };

function fixture({ answer = { success: true, id: 'e1', queued: false }, unconfirmed = undefined } = {}) {
    let selected = { type: 'group', id: 'g1' };
    let topicId = 't1';
    let files = [{ file: { type: 'text/plain', size: 12 }, originalName: 'a.txt', isLiveReference: true,
        localPath: 'file:///a.txt', _fileManagerData: { internalPath: 'C:\\a.txt', extractedText: 'FILE TEXT' } }];
    const input = { value: ' hello ' };
    const commands = [];
    const notices = [];
    let clears = 0;
    let release = null;
    const buttons = ['a1', 'a2', 'a3'].map(id => ({ dataset: { agentId: id } }));
    const api = vm.runInNewContext(`(function () { let shownRound = null;\n${body}\n return {
        handleSendGroupMessage, interruptGroupChatQueue, describeMember, showRound,
        handleStartJevGroupChat, handleContinueJevGroupChat, handleInviteAgentButtonClick }; })()`, {
        console: { log() {}, warn() {}, error() {} }, Date, Math, Promise,
        mainRendererElements: { messageInput: input },
        currentSelectedItemRef: { get: () => selected },
        currentTopicIdRef: { get: () => topicId },
        globalSettings: { get: () => ({ vcpServerUrl: 'http://fixture.invalid', userName: 'Ryan' }) },
        mainRendererFunctions: {
            getAttachedFiles: () => files,
            unconfirmedSubmits: unconfirmed,
            clearAttachedFiles: () => { clears++; files = []; },
            updateAttachmentPreview: () => {},
        },
        inviteAgentButtonsContainerRef: { get: () => ({ querySelectorAll: () => buttons }) },
        uiHelper: { autoResizeTextarea() {}, openModal() {}, showToastNotification: (...args) => notices.push(args) },
        electronAPI: {
            chatCoreCommand(name, payload) {
                commands.push([name, structuredClone(payload)]);
                if (answer === 'held') return new Promise(resolve => { release = resolve; });
                if (answer instanceof Error) return Promise.reject(answer);
                return Promise.resolve(typeof answer === 'function' ? answer(payload) : answer);
            },
            getAgentConfig: async id => (id === 'gone' ? { error: 'missing' }
                : { name: `名字-${id}`, avatarUrl: `file:///${id}.png`, avatarCalculatedColor: 'rgb(1,2,3)', systemPrompt: '不应带出' }),
        },
    });
    return {
        api, input, commands, notices, buttons,
        get clears() { return clears; },
        release: result => release(result),
        switchTopic: () => { topicId = 't2'; },
        changeFiles: () => { files = [...files]; },
        select: next => { selected = next; },
    };
}

test('发言：一条 submit，正文是用户原文，附件只带元数据；核心接受后才清空输入框', async () => {
    const f = fixture({ answer: 'held' });
    const pending = f.api.handleSendGroupMessage();
    await Promise.resolve();
    assert.equal(f.input.value, ' hello ');
    assert.equal(f.clears, 0);
    const [name, payload] = f.commands[0];
    assert.equal(name, 'submit');
    assert.deepEqual(payload.topic, topic);
    assert.equal(payload.trigger, 'reply');
    const { message } = payload;
    assert.equal(message.role, 'user');
    assert.equal(message.name, 'Ryan');
    assert.equal(message.content, 'hello');
    assert.equal(message.isGroupMessage, true);
    assert.equal(message.groupId, 'g1');
    assert.equal(message.topicId, 't1');
    assert.equal(message._metadata, undefined, '附件文字由主进程按历史重拼，不再随消息带一份拼好的');
    assert.deepEqual(message.attachments.map(item => [item.name, item.src, item.isLiveReference, item._fileManagerData.extractedText]),
        [['a.txt', 'file:///a.txt', true, 'FILE TEXT']]);
    assert.deepEqual(Object.keys(payload).sort(), ['message', 'topic', 'trigger']);
    f.release({ success: true, id: 'e1', queued: true });
    assert.equal((await pending).success, true);
    assert.equal(f.input.value, '');
    assert.equal(f.clears, 1);
});

test('核心没有接受（游戏群、群配置读不到）：正文与附件留在输入框，并说明原因', async () => {
    const f = fixture({ answer: { success: false, error: '游戏会话不经聊天核心发言', code: 'CONFLICT' } });
    const result = await f.api.handleSendGroupMessage();
    assert.equal(result.success, false);
    assert.equal(f.input.value, ' hello ');
    assert.equal(f.clears, 0);
    assert.match(f.notices[0][0], /游戏会话不经聊天核心发言/);
});

test('提交没等到答复：草稿留着，原样重发带着同一份回执和同一个消息标识', async () => {
    const { createUnconfirmedSubmits } = await import('../modules/renderer/unconfirmedSubmits.js');
    const data = new Map();
    const unconfirmed = createUnconfirmedSubmits({
        storage: { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) },
    });
    const receipt = { key: 'host:1', fingerprint: 'f1' };
    let first = true;
    const f = fixture({
        unconfirmed,
        answer: () => (first
            ? (first = false, { success: false, code: 'SUBMIT_UNCONFIRMED', unconfirmed: true, receipt, error: '聊天核心没有答复' })
            : { success: true, id: 'e1', replayed: true, queued: false }),
    });
    await f.api.handleSendGroupMessage();
    assert.equal(f.input.value, ' hello ', '草稿留在输入框');
    assert.equal(f.commands[0][1].receipt, undefined);
    const result = await f.api.handleSendGroupMessage();
    assert.equal(result.replayed, true);
    assert.deepEqual(f.commands[1][1].receipt, receipt);
    assert.equal(f.commands[1][1].message.id, f.commands[0][1].message.id);
    assert.equal(f.input.value, '', '核心确认收下后清空');
});

test('答复来迟：已切走话题、改过草稿或换过附件的，不清空', async () => {
    for (const mutate of [f => f.switchTopic(), f => { f.input.value = 'new text'; }, f => f.changeFiles()]) {
        const f = fixture({ answer: 'held' });
        const pending = f.api.handleSendGroupMessage();
        await Promise.resolve();
        mutate(f);
        f.release({ success: true });
        await pending;
        assert.equal(f.clears, 0);
        assert.notEqual(f.input.value, '');
    }
});

test('邀请：speakers 一位，用当前话题；被拒时说明原因', async () => {
    const f = fixture();
    await f.api.handleInviteAgentButtonClick('g1', 'stale-topic', 'a2', '乙');
    assert.deepEqual(f.commands, [['submit', { topic, trigger: 'reply', speakers: ['a2'] }]]);
    assert.equal(f.notices.length, 0);

    const refused = fixture({ answer: { success: false, error: '不是活跃成员' } });
    await refused.api.handleInviteAgentButtonClick('g1', 't1', 'a9', '壬');
    assert.match(refused.notices[0][0], /邀请 壬 发言失败.*不是活跃成员/);
});

test('JEV 开场与继续：opening random / continue', async () => {
    const f = fixture();
    await f.api.handleStartJevGroupChat('g1');
    await f.api.handleContinueJevGroupChat('g1');
    assert.deepEqual(f.commands, [
        ['submit', { topic, trigger: 'reply', opening: 'random' }],
        ['submit', { topic, trigger: 'reply', opening: 'continue' }],
    ]);
    const refused = fixture({ answer: new Error('聊天核心未启动') });
    await refused.api.handleContinueJevGroupChat('g1');
    assert.match(refused.notices[0][0], /继续 JEV 群聊失败：聊天核心未启动/);
});

test('只停后续：stop scope round', async () => {
    const f = fixture();
    const result = await f.api.interruptGroupChatQueue('g1', 't1');
    assert.equal(result.success, true);
    assert.deepEqual(f.commands, [['stop', { topic, scope: 'round' }]]);
    assert.equal(f.notices[0][1], 'success');
    // 不给群与话题时用当前选中的；窗口知道是哪一轮时带上它，迟到的停止不会停掉后来的一轮
    f.api.showRound({ itemId: 'g1', topicId: 't1' }, { id: 'round_7', mode: 'sequential', speaking: 'a1', plan: ['a2'], deciding: false, closing: false });
    await f.api.interruptGroupChatQueue();
    assert.deepEqual(f.commands[1], ['stop', { topic, scope: 'round', round: 'round_7' }]);
    // 别的话题的一轮不算
    await f.api.interruptGroupChatQueue('g1', 't2');
    assert.deepEqual(f.commands[2], ['stop', { topic: { ...topic, topicId: 't2' }, scope: 'round' }]);
});

test('回复气泡上的成员：只取名字与头像；配置读不到时交回 null', async () => {
    const f = fixture();
    assert.deepEqual({ ...await f.api.describeMember('a1') },
        { name: '名字-a1', avatarUrl: 'file:///a1.png', avatarColor: 'rgb(1,2,3)' });
    assert.equal(await f.api.describeMember('gone'), null);
});

test('邀请栏照 round 标出正在发言与等着发言的成员；一轮结束或换了话题就清掉', () => {
    const f = fixture();
    const scope = { itemType: 'group', itemId: 'g1', topicId: 't1' };
    const states = () => f.buttons.map(button => button.dataset.round || '');
    f.api.showRound(scope, { id: 'r', mode: 'sequential', speaking: 'a1', plan: ['a3'], deciding: false, closing: false });
    assert.deepEqual(states(), ['speaking', '', 'planned']);
    f.api.showRound(scope, { id: 'r', mode: 'sequential', speaking: 'a3', plan: [], deciding: false, closing: false });
    assert.deepEqual(states(), ['', '', 'speaking']);
    f.api.showRound(scope, null);
    assert.deepEqual(states(), ['', '', '']);
    // 别的话题的一轮不标在当前邀请栏上
    f.api.showRound({ itemType: 'group', itemId: 'g1', topicId: 'other' }, { speaking: 'a1', plan: ['a2'] });
    assert.deepEqual(states(), ['', '', '']);
});

test('菜单与中键的重做、两种停止都发给聊天核心', () => {
    const menu = read('modules/renderer/messageContextMenu.js');
    const middle = read('modules/renderer/middleClickHandler.js');
    // 重做只有一条路：菜单里的 handleGroupRedo，中键经回调走同一个函数，自己不再提交
    assert.equal(menu.match(/remove: message\.id, speakers: \[message\.agentId\]/g).length, 1);
    assert.match(menu, /chatCoreCommand\('submit', \{\s*topic: \{ ownerType: 'group', ownerId: selected\.id, topicId \},\s*trigger: 'reply', remove: message\.id, speakers: \[message\.agentId\],/);
    assert.match(middle, /callbacks\.handleGroupRedo\(message\)/);
    assert.doesNotMatch(middle, /chatCoreCommand\('submit'/);
    assert.match(read('modules/messageRenderer.js'), /handleGroupRedo: contextMenu\.handleGroupRedo/);
    for (const text of [menu, middle]) {
        assert.doesNotMatch(text, /redoGroupChatMessage|interruptGroupRequest|interruptGroupChatQueue/);
    }
    assert.match(menu, /scope: 'round'/);
    assert.doesNotMatch(source, /topicAdmissionSubmit|inviteAgentToSpeak\(|startJevGroupChat\(|continueJevGroupChat\(/);
});
