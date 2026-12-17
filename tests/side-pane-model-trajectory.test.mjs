import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createModelTrajectorySideProvider, trajectoryKeyFor, EXPANSION_KINDS } from '../modules/ui-system/side-pane/modelTrajectorySideProvider.js';
import { createSidePaneRootScope } from '../modules/ui-system/side-pane/side-pane-occurrence.js';
import { waitFor } from './helpers/wait-for.mjs';
import { defineModelTrajectoryTabType } from '../modules/ui-system/side-pane/tab-types/model-trajectory.js';

// 只冲掉 IPC stub 的 promise；setImmediate 不被 mock.timers 接管
const settle = async () => { for (let i = 0; i < 5; i += 1) await new Promise(resolve => setImmediate(resolve)); };
// 重读（80ms）和搜索（120ms）的防抖都走 lifecycle scope 的全局 setTimeout：挂载前接管，用 tick 推进
const RELOAD_MS = 80;
const SEARCH_MS = 120;
const fakeTimers = (t) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    t.after(() => mock.timers.reset());
};
const msg = (role, text) => ({ role, parts: [{ kind: 'text', text }] });
const TOOL_REQ = '<<<[TOOL_REQUEST]>>>\ntool_name:「始」FileOperator「末」,\ncommand:「始」ReadFile「末」\n<<<[END_TOOL_REQUEST]>>>';

function records() {
    return [
        {
            id: 'call_a', requestId: 'm1', startedAt: 1700000000000, endedAt: 1700000001500, durationMs: 1500, status: 'completed',
            source: { kind: 'main', agentName: '小助手' }, model: { modelId: 'deepseek-v4' },
            request: { messages: [msg('system', 'You are helpful.\nSecond line'), msg('user', '帮我读一下文件')] },
            response: { text: `好的\n${TOOL_REQ}`, reasoningText: '先想一想', finishReason: 'stop', usage: { inputTokens: 1200, outputTokens: 80, totalTokens: 1280 } }
        },
        {
            id: 'call_b', requestId: 'm1', startedAt: 1700000002000, endedAt: 1700000003000, durationMs: 1000, status: 'error',
            source: { kind: 'main', agentName: '小助手' }, model: { modelId: 'deepseek-v4' },
            request: { messages: [msg('system', 'You are helpful.\nSecond line'), msg('user', '帮我读一下文件'), msg('assistant', `好的\n${TOOL_REQ}`), msg('user', '[[VCP调用结果信息汇总:- 工具名称: FileOperator\n- 执行状态: SUCCESS\n- 返回内容: hello worldVCP调用结果结束]]')] },
            response: null, error: { name: 'Error', message: 'upstream 500' }
        }
    ];
}

// 提供者带一个跟随会话的轮询定时器；不关掉 JSDOM 窗口，测试跑完进程也退不出去。
const openWindows = [];
after(() => { openWindows.forEach(win => win.close()); });

function makeEnv({ conversation = { item: { id: 'agent1', name: '小助手' }, topicId: 't1' }, recs = records(), result, showConfirmDialog } = {}) {
    const dom = new JSDOM('<div id="view"></div>', { pretendToBeVisual: true });
    openWindows.push(dom.window);
    const doc = dom.window.document;
    const state = { lists: [], opened: [], toasts: [], watch: 0, unwatch: 0, copied: [], cleared: [], recs, conversation, conversationListeners: [], conversationUnsubscribed: false };
    let changed = null;
    let unsubscribed = false;
    Object.defineProperty(dom.window.navigator, 'clipboard', { value: { writeText: async text => { state.copied.push(text); } } });
    dom.window.confirm = () => true;
    const api = {
        modelTrajectoryList: async (key, opts) => { state.lists.push([key, opts]); return result || { success: true, data: { records: state.recs, truncated: false, total: state.recs.length } }; },
        modelTrajectoryClear: async key => { state.cleared.push(key); state.recs = []; return { success: true }; },
        modelTrajectoryOpenDirectory: async () => ({ success: true }),
        modelTrajectoryWatch: async () => { state.watch += 1; return { success: true }; },
        modelTrajectoryUnwatch: async () => { state.unwatch += 1; return { success: true }; },
        onModelTrajectoryChanged: cb => { changed = cb; return () => { unsubscribed = true; }; }
    };
    const sidePaneController = { openTab: async tab => { state.opened.push(tab); return { focus() {} }; }, setVisible() {} };
    const provider = createModelTrajectorySideProvider({
        document: doc, api, sidePaneController, uiHelper: { showToastNotification: m => state.toasts.push(m), ...(showConfirmDialog ? { showConfirmDialog } : {}) },
        getConversation: () => state.conversation,
        onConversationChange: callback => { state.conversationListeners.push(callback); return () => { state.conversationUnsubscribed = true; }; }
    });
    return { dom, doc, api, provider, state, view: doc.getElementById('view'), fire: c => changed?.(c), wasUnsubscribed: () => unsubscribed };
}

const typeInto = (input, value) => {
    input.value = value;
    input.dispatchEvent(new input.ownerDocument.defaultView.Event('input'));
};

test('trajectoryKeyFor matches the recorder key', () => {
    assert.equal(trajectoryKeyFor({ item: { id: 'a' }, topicId: 't' }), 'a__t');
    assert.equal(trajectoryKeyFor({ item: { id: 'a' }, topicId: null }), null);
    assert.equal(trajectoryKeyFor(null), null);
});

test('openModelTrajectoryTab opens the singleton tab', async () => {
    const { provider, state } = makeEnv();
    await provider.openModelTrajectoryTab();
    assert.equal(state.opened[0].id, 'model-trajectory:main');
    assert.equal(state.opened[0].kind, 'model-trajectory');
});

test('mountTab renders summary, call cards, deltas, and error block', async () => {
    const { provider, state, view } = makeEnv();
    const handle = await provider.mountTab({ id: 'model-trajectory:main' }, view);
    assert.equal(state.watch, 1);
    assert.equal(state.lists[0][0], 'agent1__t1');
    const summary = view.querySelector('.side-traj-summary');
    assert.equal(summary.dataset.callCount, '2');
    assert.match(summary.textContent, /1,?280/);
    assert.match(summary.textContent, /deepseek-v4/);
    const cards = view.querySelectorAll('.side-traj-call');
    assert.equal(cards.length, 2);
    const meta = cards[0].querySelector('.side-traj-call-meta').textContent;
    assert.match(cards[0].textContent, /01/);
    assert.match(meta, /1,?200/);
    assert.match(meta, /\b80\b/);
    assert.match(meta, /1\.50?\D/);
    assert.equal(cards[0].querySelectorAll('.side-traj-section-input .side-traj-row').length, 2);
    const secondInputs = cards[1].querySelectorAll('.side-traj-section-input .side-traj-row');
    assert.equal(secondInputs.length, 1);
    assert.equal(secondInputs[0].dataset.trajectoryRole, 'tool-result');
    const outRoles = [...cards[0].querySelectorAll('.side-traj-section-output .side-traj-row')].map(row => row.dataset.trajectoryRole);
    assert.deepEqual(outRoles, ['reasoning', 'assistant', 'tool-call']);
    assert.match(cards[1].querySelector('.side-traj-error').textContent, /upstream 500/);
    await handle.dispose();
});

test('rows toggle, expand-all and per-kind menu switches follow the command versions', async () => {
    const { provider, view, doc } = makeEnv();
    await provider.mountTab({ id: 'model-trajectory:main' }, view);
    const expanded = role => view.querySelector(`.side-traj-row[data-trajectory-role="${role}"] .side-traj-row-head`).getAttribute('aria-expanded');
    assert.equal(expanded('user'), 'false');
    view.querySelector('.side-traj-row[data-trajectory-role="user"] .side-traj-row-head').click();
    assert.equal(expanded('user'), 'true');
    view.querySelector('[data-action="expansion-menu"]').click();
    assert.equal(view.querySelectorAll('[role="menuitemcheckbox"]').length, EXPANSION_KINDS.length);
    view.querySelector('[data-trajectory-expansion-kind="system"]').click();
    assert.equal(expanded('system'), 'true');
    view.querySelector('[data-action="toggle-all"]').click();
    assert.equal(expanded('system'), 'true');
    assert.equal(expanded('user'), 'true');
    view.querySelector('[data-action="toggle-all"]').click();
    assert.equal(expanded('system'), 'false');
    assert.equal(expanded('user'), 'false');
    doc.body.click();
    assert.equal(view.querySelector('.side-traj-menu').hidden, true);
});

test('search counts matches, handles no-match, and Escape closes', async (t) => {
    fakeTimers(t);
    const { provider, view } = makeEnv();
    await provider.mountTab({ id: 'model-trajectory:main' }, view);
    view.querySelector('[data-action="search"]').click();
    const input = view.querySelector('.side-traj-search-input');
    const count = view.querySelector('.side-traj-search-count');
    typeInto(input, 'hello');
    mock.timers.tick(SEARCH_MS - 1);
    assert.equal(count.textContent, '0/0', 'debounced');
    mock.timers.tick(1);
    assert.equal(count.textContent, '1/1');
    typeInto(input, 'zzz-nothing');
    mock.timers.tick(SEARCH_MS);
    assert.equal(count.textContent, '0/0');
    typeInto(input, 'FileOperator');
    mock.timers.tick(SEARCH_MS);
    assert.match(count.textContent, /^1\/\d+$/);
    assert.notEqual(count.textContent, '1/1');
    view.querySelector('[data-action="search-next"]').click();
    assert.match(count.textContent, /^2\//);
    input.dispatchEvent(new input.ownerDocument.defaultView.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(view.querySelector('.side-traj-search').hidden, true);
});

test('a collapsed row containing the active match is revealed', async (t) => {
    fakeTimers(t);
    const { provider, view } = makeEnv();
    await provider.mountTab({ id: 'model-trajectory:main' }, view);
    const head = view.querySelector('.side-traj-row[data-trajectory-role="tool-result"] .side-traj-row-head');
    assert.equal(head.getAttribute('aria-expanded'), 'false');
    view.querySelector('[data-action="search"]').click();
    typeInto(view.querySelector('.side-traj-search-input'), 'hello world');
    mock.timers.tick(SEARCH_MS);
    assert.equal(head.getAttribute('aria-expanded'), 'true');
});

test('copy button copies the message content', async () => {
    const { provider, view, state } = makeEnv();
    await provider.mountTab({ id: 'model-trajectory:main' }, view);
    view.querySelector('.side-traj-row[data-trajectory-role="user"] .side-traj-row-copy').click();
    await waitFor(() => state.copied.length === 1, { message: 'nothing copied' });
    assert.deepEqual(state.copied, ['帮我读一下文件']);
});

test('change events reload only for the current session', async (t) => {
    fakeTimers(t);
    const { provider, view, state, fire } = makeEnv();
    await provider.mountTab({ id: 'model-trajectory:main' }, view);
    const before = state.lists.length;
    fire({ sessionKey: 'other__x', id: 'z', status: 'completed' });
    mock.timers.tick(RELOAD_MS * 2);
    await settle();
    assert.equal(state.lists.length, before);
    state.recs = [...state.recs, { ...records()[0], id: 'call_c', startedAt: 1700000009000 }];
    fire({ sessionKey: 'agent1__t1', id: 'call_c', status: 'completed' });
    fire({ sessionKey: 'agent1__t1', id: 'call_c', status: 'completed' });
    mock.timers.tick(RELOAD_MS);
    await settle();
    assert.equal(state.lists.length, before + 1, 'a burst of changes is read once');
    assert.equal(view.querySelectorAll('.side-traj-call').length, 3);
});

test('empty and no-conversation states, list errors, clear', async (t) => {
    let env = makeEnv({ conversation: { item: null, topicId: null } });
    await env.provider.mountTab({ id: 'x' }, env.view);
    assert.equal(env.view.querySelector('.side-traj-state').hidden, false);
    assert.equal(env.view.querySelector('.side-traj-state').dataset.state, 'no-conversation');
    assert.equal(env.state.lists.length, 0);

    env = makeEnv({ recs: [] });
    await env.provider.mountTab({ id: 'x' }, env.view);
    assert.equal(env.view.querySelector('.side-traj-state').dataset.state, 'empty');
    assert.equal(env.view.querySelector('[data-action="search"]').hidden, true);

    env = makeEnv({ result: { success: false, error: 'boom' } });
    await env.provider.mountTab({ id: 'x' }, env.view);
    assert.equal(env.view.querySelector('.side-traj-state').dataset.state, 'error');
    assert.match(env.view.querySelector('.side-traj-state').textContent, /boom/);

    // 主进程还是旧的（没注册这组接口）：invoke 抛错，页面要留着并提示重启，而不是让 mountTab 抛出
    env = makeEnv();
    const missingHandler = new Error("Error invoking remote method 'model-trajectory:list': Error: No handler registered for 'model-trajectory:list'");
    const failing = createModelTrajectorySideProvider({
        document: env.doc, api: { modelTrajectoryList: async () => { throw missingHandler; } }, sidePaneController: {},
        getConversation: () => env.state.conversation
    });
    const handle = await failing.mountTab({ id: 'x' }, env.view);
    // 没有切换通知时它会轮询兜底：断言失败也要拆掉，否则定时器让进程退不出去
    t.after(() => handle.dispose());
    assert.equal(env.view.querySelector('.side-traj-state').hidden, false);
    assert.equal(env.view.querySelector('.side-traj-state').dataset.state, 'service-missing');
    await handle.dispose();

    env = makeEnv();
    await env.provider.mountTab({ id: 'x' }, env.view);
    assert.equal(env.view.querySelector('.side-traj-state').dataset.state, undefined, 'no state panel over a populated timeline');
    env.view.querySelector('[data-action="clear"]').click();
    await waitFor(() => env.state.cleared.length === 1, { message: 'clear did not run' });
    assert.deepEqual(env.state.cleared, ['agent1__t1']);
});

test('switching conversation reloads through the selection subscription, and dispose unsubscribes', async () => {
    const { provider, view, state } = makeEnv();
    const handle = await provider.mountTab({ id: 'x' }, view);
    assert.equal(state.conversationListeners.length, 1);
    state.conversation = { item: { id: 'agent2', name: '另一个' }, topicId: 't9' };
    state.conversationListeners[0]();
    await waitFor(() => state.lists.at(-1)[0] === 'agent2__t9', { message: 'did not reload the new conversation' });
    await handle.dispose();
    assert.ok(state.conversationUnsubscribed);
});

test('truncated notice and dispose cleanup', async () => {
    const { provider, view, wasUnsubscribed } = makeEnv({ result: { success: true, data: { records: records(), truncated: true, total: 500 } } });
    const handle = await provider.mountTab({ id: 'x' }, view);
    assert.equal(view.querySelector('.side-traj-truncated').hidden, false);
    await handle.dispose();
    assert.ok(wasUnsubscribed());
    assert.equal(view.innerHTML, '');
});

function manyRecords(count) {
    return Array.from({ length: count }, (_, i) => ({
        id: `call_${i}`, requestId: `m${i}`, startedAt: 1700000000000 + i * 1000, endedAt: 1700000000500 + i * 1000, durationMs: 500, status: 'completed',
        source: { kind: 'main' }, model: { modelId: 'm' },
        request: { messages: [msg('system', 'sys'), msg('user', `问题 ${i}`)] },
        response: { text: `回答 ${i}${i === 1 ? ' 独有词' : ''}`, finishReason: 'stop', usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } }
    }));
}

/** 记下被观察的卡片，测试里手动触发「进入可视区」。 */
function installObserver(win) {
    const observers = [];
    win.IntersectionObserver = class {
        constructor(callback) { this.callback = callback; this.targets = new Set(); observers.push(this); }
        observe(el) { this.targets.add(el); }
        unobserve(el) { this.targets.delete(el); }
        disconnect() { this.targets.clear(); }
        reveal(el) { this.callback([{ target: el, isIntersecting: true }]); }
    };
    return observers;
}

test('cards are built lazily: the newest ones at once, the rest when scrolled near, searched or focused', async (t) => {
    fakeTimers(t);
    const env = makeEnv({ recs: manyRecords(8) });
    const observers = installObserver(env.dom.window);
    const handle = await env.provider.mountTab({ id: 'x' }, env.view);
    const cards = [...env.view.querySelectorAll('.side-traj-call')];
    assert.equal(cards.length, 8);
    // 未构建的卡片没有消息行；按卡片序号（最旧在前）记
    const pending = () => cards.flatMap((card, index) => (card.querySelector('.side-traj-row') ? [] : [index]));
    assert.deepEqual(pending(), [0, 1, 2, 3, 4]);
    assert.equal(cards[0].querySelector('.side-traj-row'), null, 'an unbuilt card has no message rows');
    assert.equal(observers[0].targets.size, 5);

    observers[0].reveal(cards[3]);
    assert.ok(cards[3].querySelector('.side-traj-row'));
    assert.equal(observers[0].targets.has(cards[3]), false);

    // 搜索命中的卡片（call_1）会先构建出来
    env.view.querySelector('[data-action="search"]').click();
    typeInto(env.view.querySelector('.side-traj-search-input'), '独有词');
    mock.timers.tick(SEARCH_MS);
    assert.equal(env.view.querySelector('.side-traj-search-count').textContent, '1/1');
    assert.equal(pending().includes(1), false);

    // 消息右键「查看调用轨迹」：定位到 m0，卡片构建并闪烁
    await env.provider.openModelTrajectoryTab({ requestId: 'm0' });
    assert.equal(pending().includes(0), false);
    assert.ok(cards[0].classList.contains('flash'));
    await handle.dispose();
});

// 同一字段有大量命中时，一次绘制中只遍历每个文本区域一次。
test('trajectory highlights reuse a field scan for repeated matches', async t => {
    fakeTimers(t);
    const recs = manyRecords(1);
    recs[0].response.text = '回答 '.repeat(100);
    const { dom, provider, view, doc } = makeEnv({ recs });
    const win = dom.window;
    const highlights = new Map();
    win.CSS = { highlights };
    win.Highlight = class extends Array {};
    const frames = new Map();
    let id = 0;
    win.requestAnimationFrame = cb => { frames.set(++id, cb); return id; };
    win.cancelAnimationFrame = key => frames.delete(key);
    const handle = await provider.mountTab({ id: 'many' }, view);
    t.after(() => handle.dispose());
    view.querySelector('[data-action="search"]').click();
    typeInto(view.querySelector('.side-traj-search-input'), '回答');
    mock.timers.tick(SEARCH_MS);
    let created = 0;
    const create = doc.createRange.bind(doc);
    doc.createRange = () => { created++; return create(); };
    for (let i = 0; i < 3; i++) {
        for (const [key, cb] of [...frames]) if (frames.delete(key)) cb();
    }
    const ranges = [...highlights.values()].find(group => group.length === 100);
    assert.ok(ranges);
    assert.equal(new Set(ranges).size, 100);
    assert.ok(created <= 300, `created ${created} ranges for 100 matches`);
});

// JSDOM 没有布局，按卡片序号提供命中文本坐标；搜索、构建和定位走真实提供者。
async function trajectoryNavigation(t, query = '回答') {
    fakeTimers(t);
    const env = makeEnv({ recs: manyRecords(8) });
    const win = env.dom.window;
    const observers = installObserver(win);
    const frames = new Map();
    let id = 0;
    win.requestAnimationFrame = cb => { frames.set(++id, cb); return id; };
    win.cancelAnimationFrame = key => frames.delete(key);
    const frame = () => {
        for (const [key, cb] of [...frames]) if (frames.delete(key)) cb();
    };
    const handle = await env.provider.mountTab({ id: 'x' }, env.view);
    t.after(() => handle.dispose());
    const cards = [...env.view.querySelectorAll('.side-traj-call')];
    const scroller = env.view.querySelector('.side-traj-scroll');
    Object.defineProperties(scroller, { scrollHeight: { value: 5000 }, clientHeight: { value: 400 } });
    scroller.getBoundingClientRect = () => new win.DOMRect(0, 0, 300, 400);
    win.Range.prototype.getBoundingClientRect = function () {
        const card = this.startContainer.parentElement.closest('.side-traj-call');
        return new win.DOMRect(0, 600 + cards.indexOf(card) * 500 - scroller.scrollTop, 40, 20);
    };
    const scroll = top => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new win.Event('scroll'));
    };
    scroll(0);
    env.view.querySelector('[data-action="search"]').click();
    typeInto(env.view.querySelector('.side-traj-search-input'), query);
    mock.timers.tick(SEARCH_MS);
    return { env, cards, observer: observers[0], frame, scroller, scroll };
}

test('trajectory navigation: only the latest match centers, lazy builds do not pull the reader back', async t => {
    const { env, cards, observer, frame, scroller, scroll } = await trajectoryNavigation(t);
    const next = env.view.querySelector('[data-action="search-next"]');
    cards[2].scrollIntoView = () => { scroller.scrollTop = 1100; };
    frame(); next.click(); frame(); next.click();
    scroller.dispatchEvent(new env.dom.window.Event('scroll'));
    frame(); frame();
    assert.equal(env.view.querySelector('.side-traj-search-count').textContent, '3/8');
    assert.equal(scroller.scrollTop, 1410);
    scroll(2400);
    observer.reveal(cards[4]);
    frame(); frame();
    assert.ok(cards[4].querySelector('.side-traj-row'));
    assert.equal(scroller.scrollTop, 2400);
});

test('trajectory navigation: next during debounce uses the new query and stays selected', async t => {
    const { env, frame, scroller } = await trajectoryNavigation(t, '独有词');
    assert.equal(env.view.querySelector('.side-traj-search-count').textContent, '1/1');
    typeInto(env.view.querySelector('.side-traj-search-input'), '回答');
    env.view.querySelector('[data-action="search-next"]').click();
    await settle();
    mock.timers.tick(SEARCH_MS);
    frame(); frame();
    assert.equal(env.view.querySelector('.side-traj-search-count').textContent, '2/8');
    assert.equal(scroller.scrollTop, 910);
});

test('trajectory navigation: scrolling between layout frames supersedes search', async t => {
    const { frame, scroller, scroll } = await trajectoryNavigation(t);
    frame(); scroll(1800); frame();
    assert.equal(scroller.scrollTop, 1800);
});

test('trajectory navigation: viewing another call supersedes a pending search jump', async t => {
    const { env, frame, cards, scroller } = await trajectoryNavigation(t);
    cards[3].scrollIntoView = () => { scroller.scrollTop = 1500; };
    frame();
    await env.provider.openModelTrajectoryTab({ requestId: 'm3' });
    assert.equal(scroller.scrollTop, 1500);
    frame(); frame();
    assert.equal(scroller.scrollTop, 1500);
});

test('focusing a reply without a recorded call says so once; cached tokens and omitted context are shown', async (t) => {
    fakeTimers(t);
    const recs = manyRecords(2);
    recs[1].response.usage = { inputTokens: 900, outputTokens: 50, totalTokens: 950, cachedInputTokens: 640, reasoningTokens: 30 };
    recs[1].request.omittedMessages = 7;
    const env = makeEnv({ recs });
    const handle = await env.provider.mountTab({ id: 'x' }, env.view);
    const card = env.view.querySelectorAll('.side-traj-call')[1];
    assert.match(card.querySelector('.side-traj-call-meta').textContent, /\b640\b/);
    // 思考 token 数挂在输出 token 那一段的 title 上
    assert.match([...card.querySelectorAll('.side-traj-call-meta span')].find(el => /\b50\b/.test(el.textContent)).title, /\b30\b/);
    assert.match(card.querySelector('.side-traj-call-note').textContent, /\b7\b/);

    const toasts = env.state.toasts.length;
    await env.provider.openModelTrajectoryTab({ requestId: 'no-such-message' });
    assert.equal(env.state.toasts.length, toasts + 1);
    env.fire({ sessionKey: 'agent1__t1', id: 'call_1', status: 'completed' });
    const reads = env.state.lists.length;
    mock.timers.tick(RELOAD_MS);
    await settle();
    assert.equal(env.state.lists.length, reads + 1);
    assert.equal(env.state.toasts.length, toasts + 1, 'a later reload does not repeat the notice');
    await handle.dispose();
});

test('a hidden tab defers change events and conversation switches until it is shown again', async (t) => {
    fakeTimers(t);
    const { provider, view, state, fire } = makeEnv();
    let visible = true;
    const handle = await provider.mountTab({ id: 'x' }, view, { occurrence: { isVisible: () => visible } });
    const mounted = state.lists.length;

    // 已经排上的重读在藏起来时取消，留到重新显示
    fire({ sessionKey: 'agent1__t1', id: 'call_a', status: 'completed' });
    visible = false;
    handle.suspend();
    state.recs = [...state.recs, { ...records()[0], id: 'call_c', startedAt: 1700000009000 }];
    fire({ sessionKey: 'agent1__t1', id: 'call_c', status: 'completed' });
    fire({ sessionKey: 'agent1__t1', id: 'call_c', status: 'completed' });
    // 取消定时器的 clearTimeout 在 scope 的微任务里执行：先冲掉再推进时间
    await settle();
    mock.timers.tick(RELOAD_MS * 2);
    await settle();
    assert.equal(state.lists.length, mounted);

    visible = true;
    handle.resume();
    await settle();
    mock.timers.tick(RELOAD_MS * 2);
    await settle();
    assert.equal(state.lists.length, mounted + 1);
    assert.equal(view.querySelectorAll('.side-traj-call').length, 3);

    // 藏着时切换话题：显示时读新话题
    visible = false;
    handle.suspend();
    state.conversation = { item: { id: 'agent2', name: '另一个' }, topicId: 't9' };
    state.conversationListeners[0]();
    mock.timers.tick(RELOAD_MS * 2);
    await settle();
    assert.equal(state.lists.length, mounted + 1);
    visible = true;
    handle.resume();
    await settle();
    assert.equal(state.lists.at(-1)[0], 'agent2__t9');

    // 期间没有变化就不重读
    const settled = state.lists.length;
    visible = false;
    handle.suspend();
    visible = true;
    handle.resume();
    mock.timers.tick(RELOAD_MS * 2);
    await settle();
    assert.equal(state.lists.length, settled);
    await handle.dispose();
});

test('releasing only the view scope tears down every listener, timer and subscription of the trajectory tab', async () => {
    const env = makeEnv();
    const view = createSidePaneRootScope(null, 'test-view');
    await env.provider.mountTab({ id: 'x' }, env.view, { scope: view });
    const { diagnostics } = globalThis.VCPLifecycle;
    const owned = diagnostics.snapshot().find(scope => scope.parentId === view.id);
    assert.ok(owned, 'the tab scope hangs off the view scope');

    // 控制器让标签休眠时只释放 view scope，不一定先调 handle.dispose
    await view.dispose('dormant');
    assert.equal(env.wasUnsubscribed(), true);
    assert.equal(env.state.unwatch, 1);
    assert.equal(env.state.conversationUnsubscribed, true);
    assert.equal(diagnostics.snapshot().some(scope => scope.id === owned.id), false);
});

test('closing the trajectory tab while the push registration is pending leaves no subscription behind', async () => {
    const env = makeEnv();
    let finishWatch;
    let subscribed = 0;
    env.api.modelTrajectoryWatch = () => new Promise(resolve => { finishWatch = resolve; });
    env.api.onModelTrajectoryChanged = () => { subscribed += 1; return () => {}; };
    const view = createSidePaneRootScope(null, 'test-view');
    const mounting = env.provider.mountTab({ id: 'x' }, env.view, { scope: view });
    await waitFor(() => finishWatch, { message: 'watch was not requested' });
    await view.dispose('mount-canceled');
    finishWatch({ success: true });
    assert.equal(await mounting, null);
    assert.equal(env.state.unwatch, 1, 'the main-process watch count is returned');
    assert.equal(subscribed, 0);
    assert.equal(env.state.conversationListeners.length, 0);
    assert.equal(env.state.lists.length, 0);
    assert.equal(env.view.innerHTML, '');
});

test('opening from a side chat reads the child topic and finds its reply; a main chat switch goes back to following', async () => {
    const env = makeEnv({ recs: manyRecords(2) });
    const handle = await env.provider.mountTab({ id: 'x' }, env.view);
    assert.equal(env.state.lists.at(-1)[0], 'agent1__t1');

    const child = { item: { id: 'agent1', name: '辅助对话 1' }, topicId: 'sidechat_1' };
    const lastKey = () => env.state.lists.at(-1)[0];
    const toasts = env.state.toasts.length;
    await env.provider.openModelTrajectoryTab({ requestId: 'm1', conversation: child });
    await waitFor(() => lastKey() === 'agent1__sidechat_1', { message: 'child topic not read' });
    await waitFor(() => env.view.querySelectorAll('.side-traj-call')[1]?.classList.contains('flash'), { message: 'reply not focused' });
    assert.equal(env.state.toasts.length, toasts, 'no "not found" notice for a reply that exists');

    env.state.conversation = { item: { id: 'agent2', name: '另一个' }, topicId: 't9' };
    env.state.conversationListeners[0]();
    await waitFor(() => lastKey() === 'agent2__t9', { message: 'main chat switch not followed' });

    await env.provider.openModelTrajectoryTab({ requestId: 'm0', conversation: child });
    await waitFor(() => lastKey() === 'agent1__sidechat_1');
    await env.provider.openModelTrajectoryTab();
    await waitFor(() => lastKey() === 'agent2__t9', { message: 'opening from the main chat follows the main chat again' });
    await handle.dispose();
});

test('rebuilding cards on every change does not pile up listener records on the view scope', async (t) => {
    fakeTimers(t);
    const env = makeEnv({ recs: manyRecords(3) });
    const view = createSidePaneRootScope(null, 'test-view');
    const handle = await env.provider.mountTab({ id: 'x' }, env.view, { scope: view });
    const { diagnostics } = globalThis.VCPLifecycle;
    const owned = () => diagnostics.snapshot().find(scope => scope.parentId === view.id).resources.length;
    const before = owned();
    for (let i = 0; i < 10; i++) {
        env.state.recs = env.state.recs.map(record => ({ ...record, endedAt: record.endedAt + 1 }));
        env.fire({ sessionKey: 'agent1__t1' });
        mock.timers.tick(RELOAD_MS);
        await settle();
    }
    assert.ok(env.state.lists.length > 10, 'the cards were rebuilt on each change');
    assert.equal(owned(), before);
    // 行内的复制按钮仍然能用
    env.view.querySelector('.side-traj-row-copy:not([disabled])').click();
    await settle();
    assert.equal(env.state.copied.length, 1);
    await handle.dispose();
    await view.dispose('test');
});

test('a reader parked at the top of the trajectory stays there while new calls arrive', async (t) => {
    fakeTimers(t);
    const env = makeEnv({ recs: manyRecords(4) });
    const handle = await env.provider.mountTab({ id: 'x' }, env.view);
    const scroller = env.view.querySelector('.side-traj-scroll');
    // jsdom 没有布局：给出一个比视口高的内容
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 5000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 400 });
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new env.dom.window.Event('scroll'));
    env.state.recs = [...env.state.recs, ...manyRecords(6).slice(4)];
    env.fire({ sessionKey: 'agent1__t1' });
    mock.timers.tick(RELOAD_MS);
    await settle();
    assert.equal(env.view.querySelectorAll('.side-traj-call').length, 6);
    assert.equal(scroller.scrollTop, 0);
    await handle.dispose();
});

test('the expansion menu works from the keyboard and keeps focus on the switch being toggled', async () => {
    const { provider, view, doc, dom } = makeEnv();
    await provider.mountTab({ id: 'model-trajectory:main' }, view);
    const menuBtn = view.querySelector('[data-action="expansion-menu"]');
    const menu = view.querySelector('.side-traj-menu');
    const key = (target, name) => target.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true }));
    assert.equal(menuBtn.getAttribute('aria-haspopup'), 'menu');
    menuBtn.focus();
    menuBtn.click();
    assert.equal(menuBtn.getAttribute('aria-expanded'), 'true');
    const items = () => [...menu.querySelectorAll('[role="menuitemcheckbox"]')];
    assert.equal(doc.activeElement, items()[0], 'opening moves focus into the menu');
    key(doc.activeElement, 'ArrowDown');
    assert.equal(doc.activeElement, items()[1]);
    const kind = doc.activeElement.dataset.trajectoryExpansionKind;
    doc.activeElement.click();
    assert.equal(doc.activeElement?.dataset.trajectoryExpansionKind, kind, 'toggling a switch keeps focus on it');
    assert.equal(doc.activeElement.getAttribute('aria-checked'), 'true');
    key(doc.activeElement, 'Escape');
    assert.equal(menu.hidden, true);
    assert.equal(menuBtn.getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, menuBtn, 'Escape returns focus to the menu button');
});

test('clearing asks through the app dialog, not window.confirm, and clears the conversation it was asked for', async () => {
    let answer;
    const asked = [];
    const env = makeEnv({ showConfirmDialog: (...args) => { asked.push(args); return new Promise(resolve => { answer = resolve; }); } });
    env.dom.window.confirm = () => { throw new Error('native confirm must not be used'); };
    await env.provider.mountTab({ id: 'x' }, env.view);
    env.view.querySelector('[data-action="clear"]').click();
    await waitFor(() => asked.length === 1, { message: 'the app confirm dialog is shown' });
    assert.equal(asked[0][4], true, 'it is marked as a destructive action');
    // The user switches conversation while the dialog is open, then confirms
    env.state.conversation = { item: { id: 'agent2', name: '另一个' }, topicId: 't9' };
    env.state.conversationListeners.forEach(listener => listener());
    await waitFor(() => env.state.lists.at(-1)[0] === 'agent2__t9');
    answer(true);
    await waitFor(() => env.state.cleared.length > 0, { message: 'nothing cleared' });
    assert.deepEqual(env.state.cleared, ['agent1__t1'], 'only the conversation shown when Clear was clicked is cleared');
});

test('while the tab is still subscribing it says it is loading, not that no conversation is selected', async () => {
    const { provider, view, api } = makeEnv();
    const watch = Promise.withResolvers();
    api.modelTrajectoryWatch = () => watch.promise;
    const mounting = provider.mountTab({ id: 'model-trajectory:main' }, view);
    await Promise.resolve();
    assert.equal(view.querySelector('.side-traj-state').textContent, '正在加载调用轨迹…');
    watch.resolve({ success: true });
    const handle = await mounting;
    assert.notEqual(view.querySelector('.side-traj-state').textContent, '请先在主聊天里选择一个智能体和话题。');
    handle.dispose();
});

test('a trajectory tab woken from dormancy keeps the rows the reader expanded and where they were reading, for the same conversation only', async () => {
    const env = makeEnv();
    const head = (view, role) => view.querySelector(`.side-traj-row[data-trajectory-role="${role}"] .side-traj-row-head`);
    const first = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);
    head(env.view, 'user').click();
    env.view.querySelector('[data-action="expansion-menu"]').click();
    env.view.querySelector('[data-trajectory-expansion-kind="system"]').click();
    const saved = { ...first.captureState(), stickToBottom: false, scrollTop: 120 };
    await first.dispose();

    const view = env.doc.createElement('div');
    env.doc.body.appendChild(view);
    const woken = await env.provider.mountTab({ id: 'model-trajectory:main' }, view, { restoredState: saved });
    assert.equal(head(view, 'user').getAttribute('aria-expanded'), 'true');
    assert.equal(head(view, 'system').getAttribute('aria-expanded'), 'true');
    assert.equal(view.querySelector('.side-traj-scroll').scrollTop, 120);
    await woken.dispose();

    // 换了会话就不接旧的展开状态
    env.state.conversation = { item: { id: 'agent1', name: '小助手' }, topicId: 't2' };
    const other = env.doc.createElement('div');
    env.doc.body.appendChild(other);
    const switched = await env.provider.mountTab({ id: 'model-trajectory:main' }, other, { restoredState: saved });
    assert.equal(head(other, 'user').getAttribute('aria-expanded'), 'false');
    await switched.dispose();
});

test('trajectory measure frames: reads come before writes, and pending frames are cancelled when the tab closes', async () => {
    const env = makeEnv();
    const win = env.dom.window;
    const frames = new Map();
    let nextFrame = 1;
    win.requestAnimationFrame = callback => { const id = nextFrame++; frames.set(id, callback); return id; };
    win.cancelAnimationFrame = id => { frames.delete(id); };
    const log = [];
    const scrollHeight = Object.getOwnPropertyDescriptor(win.Element.prototype, 'scrollHeight');
    Object.defineProperty(win.Element.prototype, 'scrollHeight', {
        configurable: true,
        get() { if (this.classList.contains('side-traj-content')) log.push('read'); return 0; }
    });
    const toggle = win.DOMTokenList.prototype.toggle;
    win.DOMTokenList.prototype.toggle = function (token, force) {
        if (token === 'overflowing' && force !== undefined) log.push('write');
        return toggle.call(this, token, force);
    };
    try {
        const handle = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);
        assert.equal(env.view.querySelectorAll('.side-traj-row.open').length, 0, 'rows start collapsed by default');
        env.view.querySelector('[data-action="toggle-all"]').click();
        const openRows = env.view.querySelectorAll('.side-traj-row.open').length;
        assert.ok(openRows > 2, 'toggle-all opens several rows');
        const pending = [...frames.values()];
        frames.clear();
        pending.forEach(callback => callback(0));
        assert.equal(log.filter(entry => entry === 'read').length, openRows);
        assert.equal(log.filter(entry => entry === 'write').length, openRows);
        assert.equal(log.indexOf('write'), openRows, 'no row writes its styles before every row has been read');

        // 关掉标签时还没跑的测量帧要一起撤掉
        env.view.querySelector('.side-traj-row.open .side-traj-row-head').click();
        env.view.querySelector('.side-traj-row:not(.open) .side-traj-row-head').click();
        assert.ok(frames.size > 0);
        await handle.dispose();
        assert.equal(frames.size, 0);
    } finally {
        win.DOMTokenList.prototype.toggle = toggle;
        if (scrollHeight) Object.defineProperty(win.Element.prototype, 'scrollHeight', scrollHeight);
        else delete win.Element.prototype.scrollHeight;
    }
});

test('opening the trajectory measures every open row in one frame: all heights are read before any row is restyled', async () => {
    const env = makeEnv();
    const win = env.dom.window;
    const frames = [];
    win.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
    win.cancelAnimationFrame = () => {};
    // 记录读高度和改 class 的先后：读写交替意味着每行都强制一次布局
    const log = [];
    Object.defineProperty(win.HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get() { if (this.classList.contains('side-traj-content')) log.push('read'); return 400; }
    });
    Object.defineProperty(win.HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return 100; } });
    const toggle = win.DOMTokenList.prototype.toggle;
    win.DOMTokenList.prototype.toggle = function (token, force) {
        if (token === 'overflowing') log.push('write');
        return toggle.call(this, token, force);
    };
    const handle = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);
    assert.equal(env.view.querySelectorAll('.side-traj-row.open').length, 0);
    env.view.querySelector('[data-action="toggle-all"]').click();
    const openRows = env.view.querySelectorAll('.side-traj-row.open').length;
    assert.ok(openRows > 2, 'toggle-all opens several rows');
    log.length = 0;
    while (frames.length) frames.shift()(0);
    assert.deepEqual(log, [...Array(openRows).fill('read'), ...Array(openRows).fill('write')]);
    for (const row of env.view.querySelectorAll('.side-traj-row.open')) {
        assert.ok(row.querySelector('.side-traj-expanded-shell').classList.contains('overflowing'));
        assert.equal(row.querySelector('.side-traj-more').hidden, false);
    }
    await handle.dispose();
});

test('picking a topic whose history renders slowly moves the trajectory tab at once, not when rendering finishes', async () => {
    // 模拟主聊天：点选当下发 intent，历史渲染完（大话题要好几秒）才发 selection change
    const intent = new Set();
    const committed = new Set();
    const chatManager = {
        onSelectionIntent: cb => { intent.add(cb); return () => intent.delete(cb); },
        onSelectionChange: cb => { committed.add(cb); return () => committed.delete(cb); }
    };
    const env = makeEnv();
    let item = { id: 'agent1', name: '小助手' };
    let topicId = 't1';
    const tabType = defineModelTrajectoryTabType({
        document: env.doc, window: env.dom.window, chatAPI: env.api, uiHelper: {},
        sidePaneController: { openTab: async () => ({ focus() {} }), setVisible() {} },
        selectedItemRef: { get: () => item }, topicIdRef: { get: () => topicId }, chatManager
    });
    const handle = await tabType.provider.mountTab({ id: 'model-trajectory:main' }, env.view);
    assert.equal(env.state.lists.at(-1)[0], 'agent1__t1');

    topicId = 't-big';
    intent.forEach(cb => cb({ item, topicId }));
    // 渲染还没完成，selection change 还没来
    await waitFor(() => env.state.lists.at(-1)[0] === 'agent1__t-big', { message: 'the trajectory waited for the history render' });
    const reads = env.state.lists.length;

    committed.forEach(cb => cb({ item, topicId }));
    await settle();
    assert.equal(env.state.lists.length, reads, 'the finished render does not read the same conversation again');

    await handle.dispose();
    assert.equal(intent.size + committed.size, 0, 'both notices are released with the tab');
});

test('streaming running updates refresh tool call args, usage, and keep expanded full rows without spinner flicker', async (t) => {
    fakeTimers(t);
    const runningRec = () => ({
        id: 'call_live', requestId: 'm_live', startedAt: 1700000005000, status: 'running',
        source: { kind: 'main', agentName: '小助手' }, model: { modelId: 'deepseek-v4' },
        request: { messages: [msg('user', '执行工具')] },
        response: null
    });
    const env = makeEnv({ recs: [runningRec()] });
    Object.defineProperty(env.dom.window.HTMLElement.prototype, 'scrollHeight', { configurable: true, get() { return 400; } });
    Object.defineProperty(env.dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get() { return 100; } });

    const handle = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);
    assert.match(env.view.textContent, /进行中/);
    assert.equal(env.view.querySelector('.side-traj-call').classList.contains('open'), true, '进行中的最新轮次自动展开');
    assert.equal(env.view.querySelectorAll('[data-trajectory-role="tool-call"]').length, 0);

    // 第 1 次流式增量：出现推理、正文与第 1 个工具参数
    env.state.recs = [{
        ...runningRec(),
        response: {
            text: '正在调用工具',
            reasoningText: '思考一段长内容',
            toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"a":' }],
            usage: { inputTokens: 1000, outputTokens: 20, totalTokens: 1020 }
        }
    }];
    env.fire({ sessionKey: 'agent1__t1', id: 'call_live', status: 'running' });
    mock.timers.tick(RELOAD_MS);
    await settle();
    assert.equal(env.view.querySelector('.side-traj-call').classList.contains('open'), true);
    assert.equal(env.view.querySelector('[data-action="refresh"]').classList.contains('loading'), false);
    assert.match(env.view.querySelector('.side-traj-summary').textContent, /1,?020/);
    assert.match(env.view.textContent, /vcptools/);

    // 展开工具调用行并点「展开」看全量
    const toolRow = [...env.view.querySelectorAll('.side-traj-row')].find(r => r.dataset.trajectoryRole === 'tool-call');
    toolRow.querySelector('.side-traj-row-head').click();
    toolRow.querySelector('.side-traj-more').click();
    assert.ok(toolRow.querySelector('.side-traj-expanded-shell').classList.contains('show-all'));

    // 第 2 次流式增量：因用户手动展开了 tool-call:0 并点了「展开」，Round 1 保持展开护住阅读状态且保留 show-all；同时 Round 2 也自动展开
    env.state.recs = [{
        ...runningRec(),
        response: {
            text: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\nok0\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n',
            reasoningText: '思考一段长内容',
            toolCalls: [
                { kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"a":12345}' },
                { kind: 'tool-call', toolCallId: 'c2', toolName: 'vcptools', input: '{"step":2}' }
            ],
            toolCallBatchIndices: [0, 1],
            batchUsages: [{ inputTokens: 900, outputTokens: 20, totalTokens: 920 }],
            usage: { inputTokens: 1000, outputTokens: 45, totalTokens: 1045, rounds: 2, lastRound: { inputTokens: 1000, outputTokens: 45, totalTokens: 1045 } }
        }
    }];
    env.fire({ sessionKey: 'agent1__t1', id: 'call_live', status: 'running' });
    mock.timers.tick(RELOAD_MS);
    await settle();

    assert.match(env.view.querySelector('.side-traj-summary').textContent, /1,?045/);
    const liveSubRounds = [...env.view.querySelectorAll('.side-traj-subround')];
    assert.equal(liveSubRounds.length, 2);
    assert.equal(liveSubRounds[0].classList.contains('open'), true, '内部行被用户手动展开时 Round 1 不应被抢收');
    assert.equal(liveSubRounds[1].classList.contains('open'), true, '正在进行的 Round 2 自动展开');
    const rebuiltToolRow = [...liveSubRounds[0].querySelectorAll('.side-traj-row')].find(r => r.dataset.trajectoryRole === 'tool-call');
    assert.match(rebuiltToolRow.textContent, /12345/);
    assert.ok(rebuiltToolRow.querySelector('.side-traj-expanded-shell').classList.contains('show-all'));
    // 用户看完了手动把 tool-call:0 点合，解除保护
    rebuiltToolRow.querySelector('.side-traj-row-head').click();

    // 第 3 次增量：解除保护后整轮结束，大轮与小轮自动折叠收口，同时展示末轮上下文数、累计总数与每小轮 IN/缓存/OUT
    env.state.recs = [{
        ...runningRec(),
        status: 'completed',
        endedAt: 1700000010000,
        response: {
            text: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\nok0\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n完成',
            toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"a":12345}' }],
            toolCallBatchIndices: [0],
            batchUsages: [{ inputTokens: 350000, outputTokens: 450, totalTokens: 350450, cachedInputTokens: 300000 }],
            finishReason: 'stop',
            usage: {
                inputTokens: 3175929,
                outputTokens: 7764,
                totalTokens: 3183693,
                cachedInputTokens: 2761404,
                rounds: 8,
                lastRound: { inputTokens: 431151, outputTokens: 927, totalTokens: 432078, cachedInputTokens: 380000 }
            }
        }
    }];
    env.fire({ sessionKey: 'agent1__t1', id: 'call_live', status: 'completed' });
    mock.timers.tick(RELOAD_MS);
    await settle();
    const cardBarText = env.view.querySelector('.side-traj-call-bar').textContent;
    assert.match(cardBarText, /8 轮/);
    assert.match(cardBarText, /IN 431,151 \(累计 3,175,929\)/);
    assert.match(cardBarText, /缓存 380,000 \(累计 2,761,404\)/);
    assert.match(cardBarText, /OUT 927 \(累计 7,764\)/);
    const subRounds = [...env.view.querySelectorAll('.side-traj-subround')];
    assert.equal(subRounds.length, 2);
    assert.equal(subRounds[0].classList.contains('open'), false);
    assert.equal(subRounds[1].classList.contains('open'), false);
    assert.equal(subRounds[0].querySelector('.side-traj-subround-title').textContent, 'Round 1');
    assert.match(subRounds[0].querySelector('.side-traj-subround-meta').textContent, /IN 350,000.*缓存 300,000.*OUT 450/);
    assert.equal(subRounds[1].querySelector('.side-traj-subround-title').textContent, 'Round 2');
    assert.match(subRounds[1].querySelector('.side-traj-subround-meta').textContent, /IN 431,151.*缓存 380,000.*OUT 927/);

    // 手动展开外层卡片与 Round 1 小轮框
    const callCard = env.view.querySelector('.side-traj-call');
    assert.equal(callCard.classList.contains('open'), false, '结束后未手动固定展开的卡片自动折叠');
    callCard.querySelector('.side-traj-call-bar').click();
    assert.equal(callCard.classList.contains('open'), true);
    subRounds[0].querySelector('.side-traj-subround-bar').click();
    assert.equal(subRounds[0].classList.contains('open'), true);
    assert.equal(subRounds[1].classList.contains('open'), false);

    // 若多轮累计有缓存而末轮缓存为 0，应显式标出 0 而不把累计值当成末轮值
    env.state.recs = [{
        ...runningRec(),
        status: 'completed',
        endedAt: 1700000011000,
        response: {
            text: '完成2',
            toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"a":12345}' }],
            finishReason: 'stop',
            usage: {
                inputTokens: 2000,
                outputTokens: 60,
                totalTokens: 2060,
                cachedInputTokens: 500,
                rounds: 2,
                lastRound: { inputTokens: 1000, outputTokens: 30, totalTokens: 1030 }
            }
        }
    }];
    env.fire({ sessionKey: 'agent1__t1', id: 'call_live', status: 'completed' });
    mock.timers.tick(RELOAD_MS);
    await settle();
    assert.match(env.view.querySelector('.side-traj-call-bar').textContent, /缓存 0 \(累计 500\)/);
    // 刚才手动展开的 call_live 记忆在重载后仍保持展开
    assert.equal(env.view.querySelector('.side-traj-call').classList.contains('open'), true);

    await handle.dispose();
});

test('outer cards and inner sub-rounds remember manual fold state across remount via localStorage and clear on clearAll', async (t) => {
    const dom = new JSDOM('<div id="view"></div>', { url: 'https://vcpchat.local/', pretendToBeVisual: true });
    openWindows.push(dom.window);
    dom.window.confirm = () => true;
    const doc = dom.window.document;
    const hostedRecs = [
        {
            id: 'call_mem_1', requestId: 'm1', startedAt: 1700000000000, endedAt: 1700000005000, durationMs: 5000, status: 'completed',
            source: { kind: 'main', agentName: '小助手' }, model: { modelId: 'm' },
            request: { messages: [msg('user', '第一轮问题')] },
            response: {
                text: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\nok0\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n答复1',
                toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{"k":1}' }],
                toolCallBatchIndices: [0],
                batchUsages: [{ inputTokens: 1000, outputTokens: 20, totalTokens: 1020, cachedInputTokens: 600 }],
                finishReason: 'stop',
                usage: {
                    inputTokens: 2200, outputTokens: 50, totalTokens: 2250, cachedInputTokens: 1500, rounds: 2,
                    lastRound: { inputTokens: 1200, outputTokens: 30, totalTokens: 1230, cachedInputTokens: 900 }
                }
            }
        },
        {
            id: 'call_mem_2', requestId: 'm2', startedAt: 1700000010000, endedAt: 1700000012000, durationMs: 2000, status: 'completed',
            source: { kind: 'main', agentName: '小助手' }, model: { modelId: 'm' },
            request: { messages: [msg('user', '第一轮问题'), msg('assistant', '答复1'), msg('user', '第二轮问题')] },
            response: { text: '答复2', finishReason: 'stop', usage: { inputTokens: 1300, outputTokens: 20, totalTokens: 1320 } }
        }
    ];
    let recs = hostedRecs;
    const api = {
        modelTrajectoryList: async () => ({ success: true, data: { records: recs, truncated: false, total: recs.length } }),
        modelTrajectoryClear: async () => { recs = []; return { success: true }; },
        modelTrajectoryWatch: async () => ({ success: true }),
        modelTrajectoryUnwatch: async () => ({ success: true }),
        onModelTrajectoryChanged: () => () => {}
    };
    const makeProvider = () => createModelTrajectorySideProvider({
        document: doc, api, sidePaneController: {}, getConversation: () => ({ item: { id: 'agent1', name: '小助手' }, topicId: 't_mem' })
    });

    const first = await makeProvider().mountTab({ id: 'x' }, doc.getElementById('view'));
    t.after(() => first?.dispose());
    const cards1 = [...doc.querySelectorAll('.side-traj-call')];
    assert.equal(cards1[0].classList.contains('open'), false);
    assert.equal(cards1[1].classList.contains('open'), false);
    // 手动展开第 1 张大轮卡与它的 Round 1 小轮框
    cards1[0].querySelector('.side-traj-call-bar').click();
    cards1[0].querySelector('[data-trajectory-subround="1"] .side-traj-subround-bar').click();
    assert.equal(cards1[0].classList.contains('open'), true);
    assert.equal(cards1[0].querySelector('[data-trajectory-subround="1"]').classList.contains('open'), true);
    assert.equal(cards1[0].querySelector('[data-trajectory-subround="2"]').classList.contains('open'), false);
    await first.dispose();

    // 模拟重启 / 重新挂载同一话题：之前手动展开的卡片与小轮自动恢复展开，未展开的保持折叠
    const second = await makeProvider().mountTab({ id: 'x' }, doc.getElementById('view'));
    t.after(() => second?.dispose());
    const cards2 = [...doc.querySelectorAll('.side-traj-call')];
    assert.equal(cards2[0].classList.contains('open'), true);
    assert.equal(cards2[1].classList.contains('open'), false);
    assert.equal(cards2[0].querySelector('[data-trajectory-subround="1"]').classList.contains('open'), true);
    assert.equal(cards2[0].querySelector('[data-trajectory-subround="2"]').classList.contains('open'), false);

    // 清空话题后，持久化折叠记忆同步清零
    doc.querySelector('[data-action="clear"]').click();
    await waitFor(() => recs.length === 0, { message: 'clear did not finish' });
    assert.equal(dom.window.localStorage.getItem('vcp.modelTrajectory.foldMemory.v1'), null);
    await second.dispose();
});

test('a reader following the bottom stays pinned through async height growth and external clear wipes fold memory', async (t) => {
    fakeTimers(t);
    const dom = new JSDOM('<div id="view"></div>', { url: 'https://vcpchat.local/', pretendToBeVisual: true });
    openWindows.push(dom.window);
    const doc = dom.window.document;
    let contentHeight = 1200;
    Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => contentHeight });
    Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 });
    let recs = manyRecords(4);
    let changed = null;
    const provider = createModelTrajectorySideProvider({
        document: doc,
        api: {
            modelTrajectoryList: async () => ({ success: true, data: { records: recs, truncated: false, total: recs.length } }),
            modelTrajectoryClear: async () => { recs = []; return { success: true }; },
            modelTrajectoryWatch: async () => ({ success: true }),
            modelTrajectoryUnwatch: async () => ({ success: true }),
            onModelTrajectoryChanged: cb => { changed = cb; return () => {}; }
        },
        sidePaneController: {},
        getConversation: () => ({ item: { id: 'agent1', name: '小助手' }, topicId: 't1' })
    });
    const view = doc.getElementById('view');
    const handle = await provider.mountTab({ id: 'model-trajectory:main' }, view);
    const scroller = view.querySelector('.side-traj-scroll');
    assert.equal(scroller.scrollTop, 1200);

    // 模拟异步排版/rAF测高在无用户滚轮动作下撑高 scrollHeight > 阈值（不再误洗掉贴底状态）
    contentHeight = 1600;
    recs = [...recs, ...manyRecords(5).slice(4)];
    changed?.({ sessionKey: 'agent1__t1' });
    mock.timers.tick(RELOAD_MS);
    await settle();
    assert.equal(scroller.scrollTop, 1600);

    // 外部（如主聊天）清空话题触发 cleared 事件时，同步清理折叠记忆
    view.querySelector('.side-traj-call-bar').click();
    assert.ok(dom.window.localStorage.getItem('vcp.modelTrajectory.foldMemory.v1'));
    recs = [];
    changed?.({ sessionKey: 'agent1__t1', id: null, status: 'cleared' });
    mock.timers.tick(RELOAD_MS);
    await settle();
    assert.equal(dom.window.localStorage.getItem('vcp.modelTrajectory.foldMemory.v1'), null);

    await handle.dispose();
});

test('per-round reasoning slices render inside their Round boxes and follow the reasoning toggle', async (t) => {
    fakeTimers(t);
    const rec = {
        id: 'call_rbreaks_ui',
        requestId: 'req_rb',
        sessionKey: 'agent1__t1',
        startedAt: Date.now(),
        endedAt: Date.now() + 500,
        status: 'completed',
        source: { kind: 'main' },
        model: { modelId: 'gpt-5', params: {} },
        request: { messages: [{ role: 'user', parts: [{ kind: 'text', text: '分析一下' }] }] },
        response: {
            reasoningText: '先查配置再做总结',
            reasoningBatchBreaks: [4],
            text: [
                '<<<[ROLE_DIVIDE_USER]>>>',
                '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                '配置内容',
                '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                '<<<[END_ROLE_DIVIDE_USER]>>>',
                '结论如下'
            ].join('\n'),
            toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' }],
            toolCallBatchIndices: [0]
        }
    };
    const env = makeEnv({ recs: [rec] });
    const handle = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);

    // 展开大卡片后，外层不应再有孤立思考行，而是各进各的 Round 框
    env.view.querySelector('.side-traj-call-bar').click();
    const callBody = env.view.querySelector('.side-traj-call-body');
    const directRows = [...callBody.children].filter(el => el.classList.contains('side-traj-row'));
    assert.equal(directRows.some(el => el.dataset.trajectoryRole === 'reasoning'), false);

    const subRounds = [...env.view.querySelectorAll('.side-traj-subround')];
    assert.equal(subRounds.length, 2);
    assert.match(subRounds[0].querySelector('.side-traj-row[data-trajectory-role="reasoning"]')?.textContent || '', /先查配置/);
    assert.match(subRounds[1].querySelector('.side-traj-row[data-trajectory-role="reasoning"]')?.textContent || '', /再做总结/);

    // 展开两个 Round 并切换右上角自定义「思考过程」开关，两轮内的思考行同步展开/收起
    subRounds.forEach(sr => sr.querySelector('.side-traj-subround-bar').click());
    const rHeads = () => [...env.view.querySelectorAll('.side-traj-subround .side-traj-row[data-trajectory-role="reasoning"] .side-traj-row-head')];
    assert.equal(rHeads().every(el => el.getAttribute('aria-expanded') === 'false'), true);
    env.view.querySelector('[data-action="expansion-menu"]').click();
    env.view.querySelector('[data-trajectory-expansion-kind="reasoning"]').click();
    assert.equal(rHeads().every(el => el.getAttribute('aria-expanded') === 'true'), true);

    await handle.dispose();
});

test('streaming reload inside the 2-frame search jump window preserves scrollToActive via OR-merge', async (t) => {
    fakeTimers(t);
    const recs = manyRecords(3);
    recs[0].response.text = '目标命中片段 alpha';
    const env = makeEnv({ recs });
    const win = env.dom.window;
    const frames = new Map();
    let nextFrame = 1;
    win.requestAnimationFrame = cb => { const id = nextFrame++; frames.set(id, cb); return id; };
    win.cancelAnimationFrame = id => { frames.delete(id); };
    const origRangeRect = win.Range.prototype.getBoundingClientRect;
    win.Range.prototype.getBoundingClientRect = () => ({ top: -180, bottom: -160, height: 20 });

    const handle = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);
    try {
        const scroller = env.view.querySelector('.side-traj-scroll');
        scroller.getBoundingClientRect = () => ({ top: 0, bottom: 300, height: 300 });
        scroller.scrollTop = 900;

        env.view.querySelector('[data-action="search"]').click();
        typeInto(env.view.querySelector('.side-traj-search-input'), 'alpha');
        mock.timers.tick(180);
        while (frames.size) {
            const batch = [...frames.entries()];
            frames.clear();
            for (const [, cb] of batch) cb(0);
        }
        scroller.scrollTop = 900;
        env.view.querySelector('[data-action="search-next"]').click();

        // 在两帧高亮等待窗口内落入一次流式刷新（recomputeSearch(false) -> scheduleHighlights(false)）
        env.state.recs[2].response.text = '流式新文字';
        env.fire({ sessionKey: 'agent1__t1' });
        mock.timers.tick(RELOAD_MS);
        await settle();

        while (frames.size) {
            const batch = [...frames.entries()];
            frames.clear();
            for (const [, cb] of batch) cb(0);
        }
        assert.ok(scroller.scrollTop < 900, 'scrollToActive should still scroll to active match after streaming reload');
    } finally {
        win.Range.prototype.getBoundingClientRect = origRangeRect;
        await handle.dispose();
    }
});

test('manually opened inner rows shield ancestor Round and outer card from auto-folding until closed or superseded', async (t) => {
    fakeTimers(t);
    const dom = new JSDOM('<div id="view"></div>', { url: 'https://vcpchat.local/', pretendToBeVisual: true });
    openWindows.push(dom.window);
    const doc = dom.window.document;
    let recs = [
        {
            id: 'call_hist', requestId: 'r_hist', startedAt: 1700000000000, endedAt: 1700000001000, status: 'completed',
            source: { kind: 'main' }, model: { modelId: 'm' },
            request: { messages: [{ role: 'user', parts: [{ kind: 'text', text: '历史' }] }] },
            response: {
                text: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\n历史结果\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n完成',
                toolCalls: [{ kind: 'tool-call', toolCallId: 'ch1', toolName: 'vcptools', input: '{}' }],
                toolCallBatchIndices: [0],
                finishReason: 'stop'
            }
        },
        {
            id: 'call_pin_live', requestId: 'r_pin', startedAt: 1700000005000, status: 'running',
            source: { kind: 'main' }, model: { modelId: 'm' },
            request: { messages: [{ role: 'user', parts: [{ kind: 'text', text: '实时' }] }] },
            response: {
                text: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\n第一轮结果内容\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n',
                toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' }],
                toolCallBatchIndices: [0]
            }
        }
    ];
    let changed = null;
    const api = {
        modelTrajectoryList: async () => ({ success: true, data: { records: recs, truncated: false, total: recs.length } }),
        modelTrajectoryClear: async () => { recs = []; return { success: true }; },
        modelTrajectoryWatch: async () => ({ success: true }),
        modelTrajectoryUnwatch: async () => ({ success: true }),
        onModelTrajectoryChanged: cb => { changed = cb; return () => {}; }
    };
    const makeProvider = () => createModelTrajectorySideProvider({
        document: doc, api, sidePaneController: {}, getConversation: () => ({ item: { id: 'agent1', name: '小助手' }, topicId: 't_pin' })
    });

    const first = await makeProvider().mountTab({ id: 'model-trajectory:main' }, doc.getElementById('view'));
    const liveCard = () => doc.querySelectorAll('.side-traj-call')[1];
    const histCard = () => doc.querySelectorAll('.side-traj-call')[0];

    // 用户在 Round 1 进行中手动点开里面的工具结果行
    liveCard().querySelector('[data-trajectory-subround="1"] [data-trajectory-role="tool-result"] .side-traj-row-head').click();

    // 进入 Round 2 且整轮完成：Round 1 和外层卡片因内部行在看而保持展开；未动的 Round 2 自动折叠；历史卡片也不被全局开关误锁
    recs = [
        recs[0],
        {
            ...recs[1],
            status: 'completed',
            endedAt: 1700000010000,
            response: {
                text: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\n第一轮结果内容\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b1]>>>\n第二轮结果内容\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n最终答复',
                toolCalls: [
                    { kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' },
                    { kind: 'tool-call', toolCallId: 'c2', toolName: 'vcptools', input: '{}' }
                ],
                toolCallBatchIndices: [0, 1],
                finishReason: 'stop'
            }
        }
    ];
    changed?.({ sessionKey: 'agent1__t_pin', id: 'call_pin_live', status: 'completed' });
    mock.timers.tick(RELOAD_MS);
    await settle();

    assert.equal(histCard().classList.contains('open'), false);
    assert.equal(liveCard().classList.contains('open'), true);
    assert.equal(liveCard().querySelector('[data-trajectory-subround="1"]').classList.contains('open'), true);
    assert.equal(liveCard().querySelector('[data-trajectory-subround="2"]').classList.contains('open'), false);

    // 切去其它话题 / 重启再挂回同一话题：手动点开的行与护住的 Round 1 / 外层卡片依然保持展开
    await first.dispose();
    const remounted = await makeProvider().mountTab({ id: 'model-trajectory:main' }, doc.getElementById('view'));
    assert.equal(liveCard().classList.contains('open'), true);
    assert.equal(liveCard().querySelector('[data-trajectory-subround="1"]').classList.contains('open'), true);
    assert.equal(liveCard().querySelector('[data-trajectory-subround="1"] [data-trajectory-role="tool-result"] .side-traj-row-head').getAttribute('aria-expanded'), 'true');

    // 打开右上角全局「自定义展开 -> 工具结果」不能锁死未手动点开的历史卡片
    doc.querySelector('[data-action="expansion-menu"]').click();
    doc.querySelector('[data-trajectory-expansion-kind="tool-result"]').click();
    assert.equal(histCard().classList.contains('open'), false);
    // 即使在展开菜单开着时点过「展开」全文且卡片随后重建/未展开，关闭全局「工具结果」后也必须清掉同类 expandedFullRows，防再开菜单时幽灵锁卡
    const liveResultMore = liveCard().querySelector('[data-trajectory-subround="1"] [data-trajectory-role="tool-result"] .side-traj-more');
    liveResultMore?.click();
    // 关掉全局「工具结果」后，会顺带清掉该类型的行记忆与 expandedFullRows，此时 liveCard 释放回自动折叠
    doc.querySelector('[data-trajectory-expansion-kind="tool-result"]').click();
    assert.equal(liveCard().classList.contains('open'), false);
    // 再次打开全局「工具结果」，已清除的 expandedFullRows 不得再锁死该卡（仅全局开关自身不锁卡）
    doc.querySelector('[data-trajectory-expansion-kind="tool-result"]').click();
    assert.equal(liveCard().classList.contains('open'), false);
    doc.querySelector('[data-trajectory-expansion-kind="tool-result"]').click();

    // 若用户显式点合了父级 Round 或外层卡片，显式关闭永远优先生效
    liveCard().querySelector('.side-traj-call-bar').click();
    liveCard().querySelector('[data-trajectory-subround="1"] .side-traj-subround-bar').click();
    liveCard().querySelector('[data-trajectory-subround="1"] [data-trajectory-role="tool-result"] .side-traj-row-head').click();
    assert.equal(liveCard().querySelector('[data-trajectory-subround="1"]').classList.contains('open'), true);
    liveCard().querySelector('[data-trajectory-subround="1"] .side-traj-subround-bar').click();
    assert.equal(liveCard().querySelector('[data-trajectory-subround="1"]').classList.contains('open'), false);
    liveCard().querySelector('.side-traj-call-bar').click();
    assert.equal(liveCard().classList.contains('open'), false);

    await remounted.dispose();
});

test('returning from hidden window or delayed async scroll keeps bottom-pinned reader at latest trajectory', async (t) => {
    fakeTimers(t);
    const dom = new JSDOM('<div id="view"></div>', { url: 'https://vcpchat.local/', pretendToBeVisual: true });
    openWindows.push(dom.window);
    const doc = dom.window.document;
    let hidden = false;
    Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hidden });
    let contentHeight = 1200;
    Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => contentHeight });
    Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 });
    let recs = manyRecords(3);
    let changed = null;
    let resizeCb = null;
    dom.window.ResizeObserver = class {
        constructor(cb) { resizeCb = cb; }
        observe() {}
        disconnect() {}
    };
    const provider = createModelTrajectorySideProvider({
        document: doc,
        api: {
            modelTrajectoryList: async () => ({ success: true, data: { records: recs, truncated: false, total: recs.length } }),
            modelTrajectoryClear: async () => { recs = []; return { success: true }; },
            modelTrajectoryWatch: async () => ({ success: true }),
            modelTrajectoryUnwatch: async () => ({ success: true }),
            onModelTrajectoryChanged: cb => { changed = cb; return () => {}; }
        },
        sidePaneController: {},
        getConversation: () => ({ item: { id: 'agent1', name: '小助手' }, topicId: 't_vis' })
    });

    const handle = await provider.mountTab({ id: 'model-trajectory:main' }, doc.getElementById('view'));
    const scroller = doc.querySelector('.side-traj-scroll');
    assert.equal(scroller.scrollTop, 1200);

    // 1. 窗口切走隐藏（doc.hidden = true）期间模型继续输出，切回可见时必须自动贴回最新底部
    hidden = true;
    contentHeight = 2400;
    recs = manyRecords(5);
    changed?.({ sessionKey: 'agent1__t_vis' });
    mock.timers.tick(RELOAD_MS);
    await settle();
    assert.equal(scroller.scrollTop, 1200);

    hidden = false;
    doc.dispatchEvent(new dom.window.Event('visibilitychange'));
    assert.equal(scroller.scrollTop, 2400);

    // 2. 浏览器在同一帧滞后触发被动 scroll 且此时内容刚好长高，不得误杀 stickToBottom
    contentHeight = 2900;
    scroller.dispatchEvent(new dom.window.Event('scroll'));
    resizeCb?.();
    assert.equal(scroller.scrollTop, 2900);

    // 3. 用户真正往上翻离开底部后，ResizeObserver 不得把读者强拉回底部
    scroller.scrollTop = 400;
    scroller.dispatchEvent(new dom.window.Event('scroll'));
    contentHeight = 3300;
    resizeCb?.();
    assert.equal(scroller.scrollTop, 400);

    await handle.dispose();
});

test('switching to another topic and back preserves bottom pinning without being poisoned by old timeline scrollHeight', async (t) => {
    fakeTimers(t);
    const dom = new JSDOM('<div id="view"></div>', { url: 'https://vcpchat.local/', pretendToBeVisual: true });
    openWindows.push(dom.window);
    const doc = dom.window.document;
    let topicId = 't_a';
    let onConvChange = null;
    const store = {
        agent1__t_a: manyRecords(4),
        agent1__t_b: manyRecords(2)
    };
    const heights = { agent1__t_a: 2000, agent1__t_b: 900 };
    const timelineHeights = { current: 2000 };
    Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', {
        configurable: true,
        get() { return this.classList?.contains('side-traj-scroll') ? timelineHeights.current : 0; }
    });
    Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 });

    const provider = createModelTrajectorySideProvider({
        document: doc,
        api: {
            modelTrajectoryList: async (key) => {
                const recs = store[key] || [];
                timelineHeights.current = heights[key] || 0;
                return { success: true, data: { records: recs, truncated: false, total: recs.length } };
            },
            modelTrajectoryClear: async () => ({ success: true }),
            modelTrajectoryWatch: async () => ({ success: true }),
            modelTrajectoryUnwatch: async () => ({ success: true }),
            onModelTrajectoryChanged: () => () => {}
        },
        sidePaneController: {},
        getConversation: () => ({ item: { id: 'agent1', name: '小助手' }, topicId }),
        onConversationChange: cb => { onConvChange = cb; return () => {}; }
    });

    const handle = await provider.mountTab({ id: 'model-trajectory:main' }, doc.getElementById('view'));
    const scroller = doc.querySelector('.side-traj-scroll');
    assert.equal(scroller.scrollTop, 2000);

    // 切去话题 B（高度更矮），再回到在后台新添了记录的话题 A：必须重新贴到 A 的最新底部（2800）
    topicId = 't_b';
    onConvChange?.();
    await settle();
    assert.equal(scroller.scrollTop, 900);

    store.agent1__t_a = manyRecords(6);
    heights.agent1__t_a = 2800;
    topicId = 't_a';
    onConvChange?.();
    await settle();
    assert.equal(scroller.scrollTop, 2800);

    // 若用户先主动在话题 A 往上翻到 350，切去 B 再回 A 时停在 350（即使加载清空旧时间线期间触发被动 scroll 也不丢位置）
    scroller.scrollTop = 350;
    scroller.dispatchEvent(new dom.window.Event('scroll'));
    topicId = 't_b';
    onConvChange?.();
    await settle();
    topicId = 't_a';
    onConvChange?.();
    // 模拟切换回 A 处于 loading 清空旧时间线时浏览器派发的异步 scroll 事件
    timelineHeights.current = 400;
    scroller.scrollTop = 0;
    scroller.dispatchEvent(new dom.window.Event('scroll'));
    await settle();
    assert.equal(scroller.scrollTop, 350);

    await handle.dispose();
});

test('hidden-load scroll restoration and inactive-tab visibility isolation work cleanly', async (t) => {
    fakeTimers(t);
    const dom = new JSDOM('<div id="view"></div>', { url: 'https://vcpchat.local/', pretendToBeVisual: true });
    openWindows.push(dom.window);
    const doc = dom.window.document;
    let hidden = false;
    let tabVisible = true;
    let topicId = 't_a';
    let onConvChange = null;
    let listCalls = 0;
    let changed = null;
    Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hidden });
    Object.defineProperty(dom.window.HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(dom.window.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 400 });

    let releasePending = null;
    const provider = createModelTrajectorySideProvider({
        document: doc,
        api: {
            modelTrajectoryList: async (key) => {
                listCalls += 1;
                if (releasePending && key === 'agent1__t_a') {
                    await new Promise(resolve => { releasePending = resolve; });
                }
                return { success: true, data: { records: manyRecords(4), truncated: false, total: 4 } };
            },
            modelTrajectoryClear: async () => ({ success: true }),
            modelTrajectoryWatch: async () => ({ success: true }),
            modelTrajectoryUnwatch: async () => ({ success: true }),
            onModelTrajectoryChanged: cb => { changed = cb; return () => {}; }
        },
        sidePaneController: {},
        getConversation: () => ({ item: { id: 'agent1', name: '小助手' }, topicId }),
        onConversationChange: cb => { onConvChange = cb; return () => {}; }
    });

    const handle = await provider.mountTab({ id: 'model-trajectory:main' }, doc.getElementById('view'), {
        occurrence: { isVisible: () => tabVisible }
    });
    const scroller = doc.querySelector('.side-traj-scroll');
    scroller.scrollTop = 350;
    scroller.dispatchEvent(new dom.window.Event('scroll'));

    topicId = 't_b';
    onConvChange?.();
    await settle();

    // 切回 A 时恰好把窗口切后台，等 A 数据返回后切回可见，仍应还原到 350
    let done = false;
    releasePending = () => { done = true; };
    const resolverRef = () => releasePending;
    topicId = 't_a';
    onConvChange?.();
    hidden = true;
    scroller.scrollTop = 0;
    if (!done) resolverRef()?.();
    releasePending = null;
    await settle();
    assert.equal(scroller.scrollTop, 0);
    hidden = false;
    doc.dispatchEvent(new dom.window.Event('visibilitychange'));
    assert.equal(scroller.scrollTop, 350);

    // 当切在别的侧栏标签页（tabVisible = false）收到更新，仅窗口切回可见时不能提前在后台重载
    tabVisible = false;
    const callsBefore = listCalls;
    changed?.({ sessionKey: 'agent1__t_a' });
    hidden = true;
    hidden = false;
    doc.dispatchEvent(new dom.window.Event('visibilitychange'));
    await settle();
    assert.equal(listCalls, callsBefore);

    // 真正切回轨迹标签页（resume）时才补刷
    tabVisible = true;
    handle.resume();
    await settle();
    assert.equal(listCalls, callsBefore + 1);

    // 切去其他侧栏标签页时 display:none 会把 scrollTop 归零：suspend/captureState/resume 必须保留原阅读位置 350
    scroller.scrollTop = 350;
    scroller.dispatchEvent(new dom.window.Event('scroll'));
    tabVisible = false;
    handle.suspend();
    scroller.scrollTop = 0; // 模拟 Chromium display: none 清零 scrollTop
    assert.equal(handle.captureState().scrollTop, 350);
    tabVisible = true;
    handle.resume();
    assert.equal(scroller.scrollTop, 350);

    await handle.dispose();
});

test('renders per-round duration and per-row distinct timestamps instead of repeating call.startedAt everywhere', async (t) => {
    fakeTimers(t);
    const t0 = new Date('2026-12-16T09:00:00.000+08:00').getTime();
    const rec = {
        id: 'call_times_ui',
        requestId: 'req_times_ui',
        sessionKey: 'agent1__t1',
        startedAt: t0,
        endedAt: t0 + 18500,
        durationMs: 18500,
        status: 'completed',
        source: { kind: 'main' },
        model: { modelId: 'gpt-5', params: {} },
        request: { messages: [{ role: 'user', parts: [{ kind: 'text', text: '查时间' }] }] },
        response: {
            reasoningText: '第一轮先思考第二轮再整合',
            reasoningBatchBreaks: [6],
            text: [
                '<<<[ROLE_DIVIDE_USER]>>>',
                '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                '工具返回',
                '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                '<<<[END_ROLE_DIVIDE_USER]>>>',
                '答复内容'
            ].join('\n'),
            toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' }],
            toolCallBatchIndices: [0],
            batchUsages: [{ inputTokens: 1000, outputTokens: 20, totalTokens: 1020 }],
            trailingRoundUsage: { inputTokens: 1200, outputTokens: 30, totalTokens: 1230 },
            usage: { inputTokens: 2200, outputTokens: 50, totalTokens: 2250, rounds: 2, lastRound: { inputTokens: 1200, outputTokens: 30, totalTokens: 1230 } },
            timings: {
                roundStarts: [t0, t0 + 12300],
                batchReceived: [t0 + 12300],
                reasoningStarts: [t0 + 2000, t0 + 14000],
                proseStarts: [null, t0 + 16000],
                toolCallStarts: [t0 + 5000]
            }
        }
    };
    const env = makeEnv({ recs: [rec] });
    const handle = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);

    env.view.querySelector('.side-traj-call-bar').click();
    const subRoundMetas = [...env.view.querySelectorAll('.side-traj-subround-meta')].map(el => el.textContent);
    assert.match(subRoundMetas[0], /12\.3s/);
    assert.match(subRoundMetas[0], /09:00:12/);
    assert.match(subRoundMetas[1], /6\.20s/);
    assert.match(subRoundMetas[1], /09:00:18/);

    const rowMetas = [...env.view.querySelectorAll('.side-traj-subround .side-traj-row-meta')].map(el => el.textContent);
    assert.deepEqual(rowMetas, ['09:00:02', '09:00:05', '09:00:12', '09:00:14', '09:00:16']);

    await handle.dispose();
});

test('streaming updates during pending search jump do not snap visible scroller back to bottom', async (t) => {
    fakeTimers(t);
    const recs = manyRecords(3);
    recs[0].response.text = '顶部命中词 beta';
    const env = makeEnv({ recs });
    const win = env.dom.window;
    const frames = new Map();
    let nextFrame = 1;
    win.requestAnimationFrame = cb => { const id = nextFrame++; frames.set(id, cb); return id; };
    win.cancelAnimationFrame = id => { frames.delete(id); };
    const origRangeRect = win.Range.prototype.getBoundingClientRect;
    win.Range.prototype.getBoundingClientRect = () => ({ top: -400, bottom: -380, height: 20 });

    const handle = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);
    try {
        const scroller = env.view.querySelector('.side-traj-scroll');
        Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 300 });
        Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 1800 });
        scroller.getBoundingClientRect = () => ({ top: 0, bottom: 300, height: 300 });
        scroller.scrollTop = 1500;

        // 从贴底态触发搜索：pendingScrollToActive = true，但 stickToBottom 尚未在 applyHighlights 中置 false
        env.view.querySelector('[data-action="search"]').click();
        typeInto(env.view.querySelector('.side-traj-search-input'), 'beta');
        mock.timers.tick(SEARCH_MS);

        // 搜索跳转窗口期尚未到 rAF 执行，模拟连续两次流式刷新，renderTimeline 不应强行把滚动条拉回 1800
        env.state.recs[2].response.text = '流式新片段1';
        env.fire({ sessionKey: 'agent1__t1' });
        mock.timers.tick(RELOAD_MS);
        await settle();
        assert.notEqual(scroller.scrollTop, 1800);

        while (frames.size) {
            const batch = [...frames.entries()];
            frames.clear();
            for (const [, cb] of batch) cb(0);
        }
        assert.ok(scroller.scrollTop < 1500, 'active search match should still scroll into view');
    } finally {
        win.Range.prototype.getBoundingClientRect = origRangeRect;
        await handle.dispose();
    }
});

test('explicitly collapsed sub-round and call card stay collapsed across remount even with pinned inner rows', async () => {
    const dom = new JSDOM('<div id="view"></div>', { url: 'https://vcpchat.local/', pretendToBeVisual: true });
    openWindows.push(dom.window);
    const doc = dom.window.document;
    const recs = [
        {
            id: 'call_persist_fold', requestId: 'r_pf', startedAt: 1700000000000, endedAt: 1700000005000, status: 'completed',
            source: { kind: 'main' }, model: { modelId: 'm' },
            request: { messages: [msg('user', '问题')] },
            response: {
                text: '<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b0]>>>\n结果内容\n<<<[VCP_TOOL_BATCH_END:b0]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n答复',
                toolCalls: [{ kind: 'tool-call', toolCallId: 'c1', toolName: 'vcptools', input: '{}' }],
                toolCallBatchIndices: [0],
                finishReason: 'stop'
            }
        }
    ];
    const api = {
        modelTrajectoryList: async () => ({ success: true, data: { records: recs, truncated: false, total: recs.length } }),
        modelTrajectoryClear: async () => ({ success: true }),
        modelTrajectoryWatch: async () => ({ success: true }),
        modelTrajectoryUnwatch: async () => ({ success: true }),
        onModelTrajectoryChanged: () => () => {}
    };
    const makeProvider = () => createModelTrajectorySideProvider({
        document: doc, api, sidePaneController: {}, getConversation: () => ({ item: { id: 'agent1', name: '小助手' }, topicId: 't_fold_closed' })
    });

    const first = await makeProvider().mountTab({ id: 'model-trajectory:main' }, doc.getElementById('view'));
    const card = () => doc.querySelector('.side-traj-call');
    const subRound = () => doc.querySelector('[data-trajectory-subround="1"]');
    // 依次展开卡片 -> 小轮 -> 内层 tool-result 行，再手动折叠小轮和外层卡片
    card().querySelector('.side-traj-call-bar').click();
    subRound().querySelector('.side-traj-subround-bar').click();
    subRound().querySelector('[data-trajectory-role="tool-result"] .side-traj-row-head').click();
    subRound().querySelector('.side-traj-subround-bar').click();
    card().querySelector('.side-traj-call-bar').click();
    assert.equal(subRound().classList.contains('open'), false);
    assert.equal(card().classList.contains('open'), false);
    await first.dispose();

    // 重新挂载后，显式收起状态仍压制内层已展开行，不得复活展开
    const second = await makeProvider().mountTab({ id: 'model-trajectory:main' }, doc.getElementById('view'));
    assert.equal(card().classList.contains('open'), false);
    assert.equal(subRound().classList.contains('open'), false);
    await second.dispose();
});

test('search centering scroll suppresses async stickToBottom flip and closeSearch cancels pending highlight frame', async (t) => {
    fakeTimers(t);
    const recs = manyRecords(3);
    recs[2].response.text = '底部附近命中词 gamma';
    const env = makeEnv({ recs });
    const win = env.dom.window;
    const frames = new Map();
    const cancelled = [];
    let nextFrame = 1;
    win.requestAnimationFrame = cb => { const id = nextFrame++; frames.set(id, cb); return id; };
    win.cancelAnimationFrame = id => { cancelled.push(id); frames.delete(id); };
    const origRangeRect = win.Range.prototype.getBoundingClientRect;
    win.Range.prototype.getBoundingClientRect = () => ({ top: 310, bottom: 330, height: 20 });

    const handle = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);
    try {
        const scroller = env.view.querySelector('.side-traj-scroll');
        let height = 1200;
        Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 300 });
        Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => height });
        scroller.getBoundingClientRect = () => ({ top: 0, bottom: 300, height: 300 });
        scroller.scrollTop = 700;

        env.view.querySelector('[data-action="search"]').click();
        typeInto(env.view.querySelector('.side-traj-search-input'), 'gamma');
        mock.timers.tick(SEARCH_MS);
        // 确认关闭搜索会取消仍在排队中的 highlightFrame（不再保留旧帧），再重新搜索可干净重建并居中
        const cancelledBefore = cancelled.length;
        env.view.querySelector('[data-action="search-close"]').click();
        assert.ok(cancelled.length > cancelledBefore);

        env.view.querySelector('[data-action="search"]').click();
        typeInto(env.view.querySelector('.side-traj-search-input'), 'gamma');
        mock.timers.tick(SEARCH_MS);
        const beforeTop = scroller.scrollTop;
        for (let step = 0; step < 3 && frames.size && scroller.scrollTop === beforeTop; step += 1) {
            const batch = [...frames.entries()];
            frames.clear();
            for (const [, cb] of batch) cb(0);
        }
        const centeredTop = scroller.scrollTop;
        assert.ok(centeredTop > 700 && (height - 300 - centeredTop) <= 40, 'centered position should land inside near-bottom zone');
        // 居中后虽然距底部已落入 isNearBottom() 阈值内，在 reset rAF 到来前异步派发的 scroll 事件不得误翻 stickToBottom
        scroller.dispatchEvent(new win.Event('scroll'));
        while (frames.size) {
            const batch = [...frames.entries()];
            frames.clear();
            for (const [, cb] of batch) cb(0);
        }

        height = 1900;
        env.state.recs[2].response.text = '底部附近命中词 gamma 后续流式追加';
        env.fire({ sessionKey: 'agent1__t1' });
        mock.timers.tick(RELOAD_MS);
        await settle();
        assert.notEqual(scroller.scrollTop, 1900, 'programmatic search centering must not re-enable stickToBottom');
    } finally {
        win.Range.prototype.getBoundingClientRect = origRangeRect;
        await handle.dispose();
    }
});

test('openModelTrajectoryTab focuses target request once on initial mount without duplicate scrollIntoView', async () => {
    const dom = new JSDOM('<div id="view"></div>', { url: 'https://vcpchat.local/', pretendToBeVisual: true });
    openWindows.push(dom.window);
    const doc = dom.window.document;
    const recs = manyRecords(2);
    let scrollIntoViewCalls = 0;
    dom.window.Element.prototype.scrollIntoView = () => { scrollIntoViewCalls += 1; };
    const api = {
        modelTrajectoryList: async () => ({ success: true, data: { records: recs, truncated: false, total: recs.length } }),
        modelTrajectoryClear: async () => ({ success: true }),
        modelTrajectoryWatch: async () => ({ success: true }),
        modelTrajectoryUnwatch: async () => ({ success: true }),
        onModelTrajectoryChanged: () => () => {}
    };
    let handle = null;
    const provider = createModelTrajectorySideProvider({
        document: doc,
        api,
        sidePaneController: {
            openTab: async tab => {
                handle = await provider.mountTab(tab, doc.getElementById('view'));
                return { focus: () => {} };
            },
            setVisible: () => {}
        },
        getConversation: () => ({ item: { id: 'agent1', name: '小助手' }, topicId: 't_once' })
    });
    await provider.openModelTrajectoryTab({ requestId: recs[0].requestId });
    assert.equal(scrollIntoViewCalls, 1);
    await handle?.dispose();
});

test('sliding-window record shift reuses cached card DOM while updating index, and closeSearch cancels pending debounce', async (t) => {
    fakeTimers(t);
    const env = makeEnv({ recs: manyRecords(3) });
    const handle = await env.provider.mountTab({ id: 'model-trajectory:main' }, env.view);
    try {
        const cards = () => [...env.view.querySelectorAll('.side-traj-call')];
        const thirdCardEl = cards()[2];
        assert.equal(thirdCardEl.querySelector('.side-traj-call-index').textContent, '03');

        // 模拟 >200 条滑窗淘汰掉第 0 条：非首张的后续卡片（原第 3 张）应复用 DOM 节点且序号原地更新为 02
        env.state.recs.shift();
        env.fire({ sessionKey: 'agent1__t1' });
        mock.timers.tick(RELOAD_MS);
        await settle();
        assert.equal(cards().length, 2);
        assert.equal(cards()[1], thirdCardEl);
        assert.equal(cards()[1].querySelector('.side-traj-call-index').textContent, '02');

        // 输入搜索词后在防抖窗口内关闭并立即重开：旧的防抖定时器不得错算或重置新搜索
        env.view.querySelector('[data-action="search"]').click();
        typeInto(env.view.querySelector('.side-traj-search-input'), '不存在的词');
        env.view.querySelector('[data-action="search-close"]').click();
        env.view.querySelector('[data-action="search"]').click();
        mock.timers.tick(SEARCH_MS * 2);
        assert.equal(env.view.querySelector('.side-traj-search-count').textContent, '0/0');
        assert.equal(env.view.querySelector('.side-traj-search-input').value, '');
    } finally {
        await handle.dispose();
    }
});

test('hosted multi-tool round renders split tool-result rows with badges, tcrId metadata, error highlight and search hit', async (t) => {
    fakeTimers(t);
    const recs = [{
        id: 'rec-multi-tools',
        sessionKey: 'agent1__t1',
        startedAt: Date.parse('2026-12-15T23:52:00Z'),
        durationMs: 320,
        request: { model: 'gemini-3-pro', messages: [{ role: 'user', parts: [{ kind: 'text', text: '查两个文件' }] }] },
        response: {
            text: [
                '<<<[ROLE_DIVIDE_USER]>>>',
                '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                '[本轮工具调用摘要:]',
                'FileOperator 调用成功 (记录ID: tcr-alpha-11)；LinuxShellExecutor 调用失败 (记录ID: tcr-beta-22)。',
                '[本轮工具调用摘要结束]',
                '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                '<<<[END_ROLE_DIVIDE_USER]>>>',
                '完成'
            ].join('\n'),
            toolCalls: [
                { kind: 'tool-call', toolCallId: 'call_one', toolName: 'vcptools', input: '{"tool_name":"FileOperator"}' },
                { kind: 'tool-call', toolCallId: 'call_two', toolName: 'vcptools', input: '{"tool_name":"LinuxShellExecutor"}' }
            ],
            toolCallBatchIndices: [0, 0],
            batchUsages: [{ inputTokens: 80, outputTokens: 20, totalTokens: 100 }],
            finalRoundUsage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
            finishReason: 'stop'
        },
        status: 'done'
    }];

    const { dom, view, provider } = makeEnv({ recs });
    const handle = await provider.mountTab({ id: 'model-trajectory:main' }, view);

    const subroundSummaries = [...view.querySelectorAll('.side-traj-subround-summary')].map(el => el.textContent);
    assert.equal(subroundSummaries[0], '2 工具调用 · 2 工具结果');

    const resultRows = [...view.querySelectorAll('.side-traj-row.role-tool-result')];
    assert.equal(resultRows.length, 2);
    assert.equal(resultRows[0].dataset.tcrId, 'tcr-alpha-11');
    assert.equal(resultRows[1].dataset.tcrId, 'tcr-beta-22');
    assert.equal(resultRows[0].querySelector('.side-traj-badge')?.textContent, 'FileOperator');
    assert.equal(resultRows[0].querySelector('.side-traj-badge-id')?.textContent, 'one');
    assert.equal(resultRows[0].querySelector('.side-traj-direction')?.classList.contains('error'), false);
    assert.equal(resultRows[1].querySelector('.side-traj-direction')?.classList.contains('error'), true);
    assert.match(resultRows[1].querySelector('.side-traj-direction')?.textContent || '', /^!\s*输出/);

    // 搜索 tcr-beta-22 应自动展开对应 Round 与结果行并高亮
    view.querySelector('[data-action="search"]').click();
    const input = view.querySelector('.side-traj-search-input');
    typeInto(input, 'tcr-beta-22');
    mock.timers.tick(SEARCH_MS);
    await settle();
    assert.equal(view.querySelector('.side-traj-search-count').textContent, '1/1');
    assert.equal(resultRows[1].querySelector('.side-traj-row-head')?.getAttribute('aria-expanded'), 'true');
    assert.equal(resultRows[1].closest('.side-traj-subround')?.classList.contains('open'), true);

    await handle.dispose();
    dom.window.close();
});

test('clicking tool-result big-screen view button opens modal without toggling row and disposes cleanly', async () => {
    const recs = [{
        id: 'rec-viewer-hook',
        sessionKey: 'agent1__t1',
        startedAt: Date.parse('2026-12-16T00:15:00Z'),
        durationMs: 180,
        request: { model: 'gemini-3-pro', messages: [{ role: 'user', content: '看详情' }] },
        response: {
            text: [
                '<<<[ROLE_DIVIDE_USER]>>>',
                '<<<[VCP_TOOL_BATCH_START:b0]>>>',
                '[本轮工具调用摘要:]',
                'FileOperator 调用成功 (记录ID: tcr-view-99)。',
                '[本轮工具调用摘要结束]',
                '<<<[VCP_TOOL_BATCH_END:b0]>>>',
                '<<<[END_ROLE_DIVIDE_USER]>>>',
                '好了'
            ].join('\n'),
            toolCalls: [
                { kind: 'tool-call', toolCallId: 'call_v99', toolName: 'vcptools', input: '{"tool_name":"FileOperator","filePath":"demo.txt"}' }
            ],
            toolCallBatchIndices: [0]
        },
        status: 'done'
    }];

    const fetched = [];
    const { dom, api, view, provider } = makeEnv({ recs });
    api.modelTrajectoryGetToolRecords = async (sk, ids) => {
        fetched.push({ sk, ids });
        return {
            success: true,
            data: {
                records: {
                    'tcr-view-99': {
                        id: 'tcr-view-99',
                        toolName: 'FileOperator',
                        success: true,
                        callContent: { filePath: 'demo.txt' },
                        returnContent: '远端完整内容 xyz'
                    }
                },
                missingIds: [],
                authStatus: 'ok'
            }
        };
    };
    const handle = await provider.mountTab({ id: 'model-trajectory:main' }, view);
    const resultRow = view.querySelector('.side-traj-row.role-tool-result');
    const viewBtn = resultRow.querySelector('.side-traj-row-view');
    assert.ok(viewBtn);

    viewBtn.click();
    await settle();
    await new Promise(r => setTimeout(r, 15));

    assert.equal(resultRow.classList.contains('open'), false);
    assert.deepEqual(fetched, [{ sk: 'agent1__t1', ids: ['tcr-view-99'] }]);
    const modalText = dom.window.document.querySelector('.tcr-viewer-scope')?.textContent || '';
    assert.match(modalText, /远端完整内容 xyz/);

    await handle.dispose();
    assert.equal(dom.window.document.querySelector('.tcr-viewer-scope'), null);
    dom.window.close();
});
