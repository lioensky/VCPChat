// 群聊的随机时序模拟：真实的 groupchat、JEV 编排、groupChatHandlers、群聊宿主和准入；磁盘、网络、时钟是带种子的闸门。
// 重放：node tests/helpers/group-occupancy-simulation.mjs <种子> <on|off>；种子写成 1-2000 时只汇总。
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { settled, clock, dueTimer as nextTimer, fireTimer, replace, random, quiet, HISTORY_FAULT, JOURNAL_FAULT, setWorld } from './stream-occupancy-simulation.mjs';

const require = createRequire(import.meta.url);
const scope = Object.freeze({ itemType: 'group', itemId: 'g1', topicId: 't1' });
const root = path.resolve('group-simulation');
const SAVE_FAILED = '终稿保存未确认';

// 以天计的等待上限不参与拨钟，否则等于替用户等了一天。
const dueTimer = () => { const timer = nextTimer(); return timer && timer.at - clock.now < 3600000 ? timer : undefined; };
let world = null, ipc = null, ticks = 0;
const realNow = Date.now;
const realFs = require('fs-extra');
const readJson = file => {
    if (file.endsWith('history.json')) return structuredClone(world.history);
    if (file.endsWith('settings.json')) return { vcpServerUrl: 'http://model.invalid/v1/chat/completions', vcpApiKey: 'k', userName: '用户',
        ...(world.enabled ? { groupChatStreamHost: { message: true, invite: true, redo: true } } : {}) };
    if (file.includes('AgentGroups')) return { id: scope.itemId, name: '群', members: world.members, mode: world.mode, topics: [{ id: scope.topicId, name: '已命名的话题' }] };
    return { name: `成员${path.basename(path.dirname(file))}`, model: 'test-model', systemPrompt: '测试', streamOutput: world.stream };
};
replace('fs-extra', new Proxy(realFs, { get(target, key) {
    if (key === 'pathExists') return async file => !file.includes('avatar');
    if (key === 'readJson') return async file => readJson(file);
    if (key === 'readJsonSync') return readJson;
    if (/^(write|output|ensure|remove|copy|move)/.test(String(key))) return async () => {};
    return target[key];
} }));
replace('electron', { get ipcMain() { return ipc; }, app: { getPath: () => root }, BrowserWindow: { getAllWindows: () => [] } });
replace('../../modules/modelTrajectory.js', new Proxy({}, { get: (_target, key) => (key === 'beginTrajectoryCall' ? () => ({ chunk() {}, finish() {} }) : () => '') }));
const conversationContext = require('../../modules/services/conversationContext.js');
const { createTopicMessageAdmissionHost } = require('../../modules/services/topicMessageAdmissionHost.js');

export async function simulateGroup({ seed, enabled, trace = false }) {
    const next = random(seed), chance = p => next() < p, pick = list => list[Math.floor(next() * list.length)];
    const violations = [], log = [];
    const print = globalThis.process.stdout;
    const note = text => { log.push(text); if (trace) print.write(`${String(log.length).padStart(3)} ${text}\n`); };
    const violate = (kind, text) => { if (!violations.some(v => v.kind === kind)) { violations.push({ kind, text }); note(`!! ${kind}：${text}`); } };
    let faults = Math.floor(next() * 3), healthy = false, step = 0, order = 0;
    const slow = most => step + Math.floor(next() ** 2 * most);
    const gates = [];
    clock.now = 0;
    clock.timers.clear();
    ticks = 0;
    Date.now = () => 1700000000000 + clock.now + ticks++;
    world = { enabled, history: [{ id: 'old', role: 'assistant', agentId: 'a', name: '成员a', content: '旧回复' }], members: ['a', 'b', 'c'].slice(0, 2 + Math.floor(next() * 2)),
        mode: pick(['sequential', 'sequential', 'naturerandom', 'invite_only', 'jev']), stream: chance(0.75) };
    const { members, mode } = world;

    /* 磁盘 */
    let lastStop = -1, lastFault = -1, lastPause = -1; // 停止、写入失败之前发起的，允许没有结果
    const diskWrite = (label, message, apply) => new Promise((resolve, reject) => {
        gates.push({ at: slow(10), open() {
            if (!healthy && faults > 0 && chance(0.3)) {
                faults--;
                lastFault = ++order;
                note(`${label} 失败`);
                reject(new Error(message));
            } else { note(`${label} 完成`); apply(); resolve(); }
        } });
    });
    let tail = Promise.resolve();
    const written = new Map();
    const run = operation => { const task = tail.catch(() => {}).then(operation); tail = task; return task; };
    const read = async () => structuredClone(world.history);
    const queue = {
        getHistoryPath: () => path.join(root, 'history.json'), read, readCached: read, run: (_scope, operation) => run(operation),
        mutate: (_scope, operation) => run(async () => {
            const value = structuredClone(await operation(structuredClone(world.history)));
            await diskWrite(`写历史 [${value.map(short).join(' ')}]`, HISTORY_FAULT, () => {
                for (const message of value) {
                    const old = world.history.find(m => m.id === message.id);
                    if (message.role !== 'assistant' || (old && JSON.stringify(old) === JSON.stringify(message))) continue;
                    written.set(message.id, (written.get(message.id) ?? 0) + 1);
                    if (written.get(message.id) > 1) violate('重复写入', message.id);
                }
                world.history = value;
            });
            return { success: true, history: structuredClone(world.history) };
        }),
    };

    /* 模型 */
    const requests = [], seenByJudge = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
        const body = JSON.parse(options.body);
        if (String(url).endsWith('/interrupt')) return Response.json({ success: true });
        const request = { id: body.requestId ?? body.messageId, body: options.body, live: true, order: ++order };
        note(`发出请求 ${short(request)}`);
        if (requests.some(r => r.live)) violate('并发请求', `${request.id} 与 ${requests.find(r => r.live).id}`);
        if (requests.some(r => r.id === request.id)) violate('重复派发', request.id);
        if (stoppedRounds.some(id => request.id.startsWith(`msg_group_${id}_`))) violate('停止后又发言', request.id);
        requests.push(request);
        const { signal } = options;
        const gate = (label, value) => new Promise((resolve, reject) => {
            const entry = { at: slow(30), open() { note(`${label} ${short(request)}`); resolve(value()); } };
            gates.push(entry);
            const abort = () => {
                const index = gates.indexOf(entry);
                if (index >= 0) gates.splice(index, 1);
                request.live = false;
                note(`断开 ${short(request)}`);
                reject(signal.reason ?? new DOMException('stop', 'AbortError'));
            };
            if (signal.aborted) abort(); else signal.addEventListener('abort', abort, { once: true });
        });
        const outcome = next();
        if (!body.stream) {
            return gate('非流式返回', () => {
                request.live = false;
                return outcome < 0.12 ? Response.json({ error: { message: '余额不足' } }, { status: 402 })
                    : Response.json({ choices: [{ message: { content: `答${short(request)}` } }] });
            });
        }
        await gate('响应头', () => {});
        if (outcome < 0.08) { request.live = false; return Response.json({ error: { message: '余额不足' } }, { status: 402 }); }
        let part = 0;
        return new Response(new ReadableStream({ async pull(controller) {
            try {
                await gate(part ? '结束' : '首包', () => {});
                if (part++ === 0) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: '答' } }] })}\n\n`));
                else {
                    request.live = false;
                    if (outcome < 0.16) throw new Error('连接断开');
                    controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
                    controller.close();
                }
            } catch (error) { controller.error(error); }
        } }));
    };
    const decide = async (state, _questions, { signal } = {}) => {
        seenByJudge.push(JSON.stringify(state));
        const answer = { answers: { speaker_routing: { probabilities: Object.fromEntries([...members.map((_id, i) => [`agent_${i}`, next()]), ['end_conversation', next()]]) },
            continue_discussion: { noul: next() } } };
        const failed = chance(0.08);
        return new Promise((resolve, reject) => {
            const entry = { at: slow(15), open() { note('裁决'); if (failed) reject(new Error('裁判不可用')); else resolve(answer); } };
            gates.push(entry);
            signal?.addEventListener('abort', () => { const i = gates.indexOf(entry); if (i >= 0) { gates.splice(i, 1); reject(signal.reason); } }, { once: true });
        });
    };

    /* 主进程 */
    const handlers = new Map();
    ipc = { handle: (name, fn) => handlers.set(name, fn), on: (name, fn) => handlers.set(name, fn), removeHandler: name => handlers.delete(name) };
    setWorld({ store: { snapshotsBeforeAwait: true, load: async () => [], loadState: async () => ({ entries: [], standaloneLeases: [] }),
        save: () => diskWrite('写准入日志', JOURNAL_FAULT, () => {}) } });
    for (const file of ['../../Groupmodules/groupchat.js', '../../modules/ipc/groupChatHandlers.js']) delete require.cache[require.resolve(file)];
    const groupChat = require('../../Groupmodules/groupchat.js');
    const groupHandlers = require('../../modules/ipc/groupChatHandlers.js');
    groupChat.initializePaths({ APP_DATA_ROOT_IN_PROJECT: root, USER_DATA_DIR: path.join(root, 'UserData'), AGENT_DIR: path.join(root, 'Agents'), SETTINGS_FILE: path.join(root, 'settings.json') });
    conversationContext.initialize({ load: owner => groupChat.getAgentGroupConfig(owner.id), workspace: () => ({ workspaces: [], activeWorkspaceId: null }), rules: async () => ({ rules: [] }) });

    let window = null, page = null, count = 0;
    const openWindow = () => {
        note('开窗');
        const webContents = Object.assign(new EventEmitter(), { dead: false, isDestroyed: () => webContents.dead, send() {} });
        webContents.setMaxListeners(0);
        window = { webContents, isDestroyed: () => webContents.dead };
    };
    const load = () => {
        const current = page = { bubbles: new Map() };
        window.webContents.send = (channel, event) => {
            if (channel !== 'vcp-stream-event' || !event.hosted) return;
            const id = event.streamOperationId, old = current.bubbles.get(id);
            if (['end', 'error', 'full_response'].includes(event.type)) {
                if (!old || old === 'done') violate('多余终态', `${event.type} ${event.messageId}`);
                current.bubbles.set(id, 'done');
            } else if (old === 'done') violate('终态后又有事件', `${event.type} ${event.messageId}`);
            else current.bubbles.set(id, 'live');
        };
        void call('group-stream:attach');
        void call('topic-admission:ready', `doc${++count}`);
    };
    const call = (name, ...args) => {
        const result = Promise.resolve(handlers.get(name)({ sender: window.webContents }, ...args));
        result.catch(() => {});
        return result;
    };
    openWindow();
    const admission = await createTopicMessageAdmissionHost({ appDataRoot: root, historyQueue: queue, validate: async () => {},
        getMainWindow: () => window, ipcMain: ipc, logger: quiet, advanceGroup: request => groupHandlers.advanceTopicAdmission(request) });
    const { service } = admission;
    groupHandlers.initialize(window, { AGENT_DIR: path.join(root, 'Agents'), USER_DATA_DIR: path.join(root, 'UserData'), historyMutationQueue: queue,
        topicAdmission: service, jevService: { decide }, getMainWindow: () => window });
    const cleared = new Map();
    const failNow = service.failNow.bind(service);
    service.failNow = (target, token, error) => {
        const reason = String(error?.message ?? error);
        if ([...service.leases.values()].includes(token)) {
            for (const entry of service.entries) if (!entry.committed) cleared.set(entry.message.id, reason);
            if (reason.includes(SAVE_FAILED) || reason.includes(HISTORY_FAULT)) lastFault = ++order;
            note(`清空排队：${reason}`);
        }
        return failNow(target, token, error);
    };
    load();

    /* 用户 */
    const messages = new Map(), invites = [], stoppedRounds = [];
    const ask = () => {
        const id = `u${++count}`, entry = { id, order: ++order, text: `问${count}号`, accepted: false };
        messages.set(id, entry);
        note(`发言 ${entry.text}（${id}）`);
        void call('send-group-chat-message', scope.itemId, scope.topicId, { id, role: 'user', name: '用户', content: { text: entry.text } })
            .then(result => { entry.accepted = result?.success === true; if (entry.accepted) entry.receipt = ++order; });
    };
    const invite = () => {
        const agent = pick(members), entry = { agent, order: ++order, result: null };
        invites.push(entry);
        note(`邀请 ${agent}`);
        void call(mode === 'jev' ? 'enqueue-jev-group-agent' : 'inviteAgentToSpeak', scope.itemId, scope.topicId, agent).then(result => { entry.result = result; note(`邀请回执 ${agent} ${result?.success ? '成功' : result?.error}`); });
    };
    const redo = () => {
        const target = world.history.findLast(m => m.role === 'assistant' && m.agentId);
        if (!target || invites.some(entry => entry.target === target.id)) return;
        const entry = { agent: target.agentId, target: target.id, order: ++order, result: null };
        invites.push(entry);
        note(`重做 ${short(target)}`);
        void call('redo-group-chat-message', scope.itemId, scope.topicId, target.id, target.agentId).then(result => { entry.result = result ?? { success: true }; note(`重做回执 ${entry.result.success === false ? entry.result.error : '成功'}`); });
    };
    const stopped = () => {
        lastStop = ++order;
        // 受理回执还没回来的发言不算在停止范围内（准入服务的原有边界）
        for (const entry of messages.values()) if (entry.accepted) stoppedRounds.push(entry.id);
    };
    const stop = current => {
        note(current ? `停止 ${short(current)}` : '停止队列');
        stopped();
        // 已经发出去的那次不算“停止后又发言”；它的 ID 不会再出现
        void (current ? groupChat.interruptGroupRequest(current.id) : call('interrupt-group-chat-queue', scope.itemId, scope.topicId)).catch(() => {});
    };
    const reload = () => {
        note('刷新');
        const { webContents } = window;
        webContents.emit('did-start-navigation', {}, 'file:///main.html', false, true);
        webContents.emit('did-navigate', {}, 'file:///main.html');
        load();
    };
    const close = () => {
        note('关窗');
        window.webContents.dead = true;
        window.webContents.emit('destroyed');
        window = page = null;
    };
    let leaves = 1 + Math.floor(next() * 3), stops = Math.floor(next() * 3), acts = 0;
    const actions = () => {
        const list = [];
        if (window && acts < 8) {
            const speak = action => () => { acts++; action(); };
            list.push(speak(ask), speak(ask), speak(invite), speak(redo));
        }
        const current = requests.find(r => r.live);
        if (window && stops > 0 && (current || service.leases.size)) list.push(() => { stops--; stop(chance(0.5) ? current : null); });
        if (!window) list.push(() => { openWindow(); load(); });
        else if (leaves > 0) list.push(() => { leaves--; (chance(0.6) ? reload : close)(); });
        if (dueTimer()) list.push(() => { note(`拨钟 ${Math.round((dueTimer().at - clock.now) / 1000)} 秒`); fireTimer(); });
        return list;
    };
    const moves = () => {
        const list = gates.filter(gate => gate.at <= step).map(gate => () => { gates.splice(gates.indexOf(gate), 1); gate.open(); });
        if (dueTimer() && dueTimer().at - clock.now <= 1000) list.push(fireTimer);
        return list.length || !gates.length ? list : [() => { const [gate] = gates.splice(0, 1); gate.open(); }];
    };
    const settle = async () => {
        await settled();
        if (service.entries.some(e => e.state !== 'queued' && e.state !== 'advancing')) lastPause = ++order; // 排队因写入失败暂停，界面有提示
    };
    const busy = () => gates.length || service.leases.size || service.entries.length || groupChat.hasActiveGroupWork();

    try {
        await settle();
        const steps = 40 + Math.floor(next() * 100);
        for (; step < steps; step++) {
            const pending = moves();
            (!pending.length || chance(0.14) ? pick(actions()) : pick(pending))?.();
            await settle();
        }
        healthy = true;
        note('—— 磁盘恢复，窗口在场 ——');
        if (!window) { openWindow(); load(); }
        for (let idle = 0; step < 4000 && idle < 25 && busy(); step++) {
            const pending = moves();
            if (pending.length) pick(pending)();
            else {
                idle++;
                if (service.entries.some(e => e.state === 'uncertain') && !service.leases.size) { stopped(); void service.cancelPending(scope).catch(() => {}); }
                else if (service.entries.length && !service.leases.size) void service.resume(scope).catch(() => {});
                else if (dueTimer()) { note(`拨钟 ${Math.round((dueTimer().at - clock.now) / 1000)} 秒`); fireTimer(); }
            }
            await settle();
        }

        if (service.leases.size) violate('占用不归零', [...service.leases.values()].join());
        else if (service.entries.length) violate('排队不前进', service.entries.map(e => `${e.message.id}:${e.state}`).join());
        else if (groupChat.hasActiveGroupWork()) violate('发言不结束', '仍有运行');
        const present = id => world.history.some(m => m.id === id);
        for (const id of new Set(world.history.map(m => m.id))) if (world.history.filter(m => m.id === id).length > 1) violate('重复写入', id);
        const excused = entry => entry.order < lastStop || entry.order < lastFault;
        for (const entry of messages.values()) {
            if (!entry.accepted) continue;
            const reason = cleared.get(entry.id);
            if (!present(entry.id)) { if (entry.order > lastStop && !reason?.includes(SAVE_FAILED) && !reason?.includes(HISTORY_FAULT)) violate('排队消息丢失', `${entry.id}${reason ? `：${reason}` : ''}`); continue; }
            if (mode === 'invite_only' || excused(entry)) continue;
            if (![...requests.map(r => r.body), ...seenByJudge].some(text => text.includes(entry.text))) violate('发言没有被看到', `${entry.id}${reason ? `：${reason}` : ''}`);
            const spoke = members.filter(agent => requests.some(r => r.id.startsWith(`msg_group_${entry.id}_${agent}_`)));
            if (mode === 'sequential' && spoke.length && spoke.length < members.length) violate('后续发言丢失', `${entry.id} 只有 ${spoke.join()} 发言`);
        }
        // 上游失败、排队已因写入失败暂停，都有明确回执，不算丢。
        const explained = /HTTP 402|连接断开|队列已暂停/;
        for (const entry of invites) {
            if (excused(entry) || entry.order < lastPause || explained.test(entry.result?.error)) continue;
            if (!entry.result) violate('邀请没有回执', entry.agent);
            else if (entry.result.success === false && !(entry.target && /重做|重新回复/.test(entry.result.error))) violate('邀请丢失', entry.result.error);
            else if (!entry.target && !requests.some(r => r.id.includes(`_${entry.agent}_`) && (r.order > entry.order || mode === 'jev'))) violate('邀请丢失', `${entry.agent} 没有发言`);
        }
        for (const [id, state] of page.bubbles) if (state === 'live') violate('气泡悬空', id);
        const answers = new Set(world.history.map(m => m.id));
        for (const r of requests) if (r.order > lastFault && !answers.has(r.id) && !invites.some(entry => entry.target === r.id)) violate('回复没有保存', r.id);
    } finally {
        void admission.dispose().catch(() => {});
        for (const gate of gates.splice(0)) gate.open();
        for (let i = 0; i < 6; i++) { await settled(); for (const gate of gates.splice(0)) gate.open(); }
        globalThis.fetch = realFetch;
        Date.now = realNow;
    }
    return { violations, log, mode };
}
const short = ({ id }) => id.replace(/^msg_group_(invited)?(_g1_t1)?_?/, (_all, invited) => (invited ? '邀' : '')).replace(/_\d{13}$/, m => `·${m.slice(-4)}`);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [seed, mode = 'on'] = process.argv.slice(2);
    for (const name of ['log', 'info', 'warn', 'error']) console[name] = () => {};
    const say = text => process.stdout.write(`${text}\n`);
    const range = /^(\d+)-(\d+)$/.exec(seed);
    if (range) {
        const found = new Map();
        for (let s = Number(range[1]); s <= Number(range[2]); s++) {
            const { violations, mode: kind } = await simulateGroup({ seed: s, enabled: mode === 'on' });
            for (const v of violations) {
                const name = `${v.kind}　${kind}　${v.text.replace(/msg_group_\S+/g, '回复').replace(/[\w-]{36}/g, '占用').replace(/\bu\d+/g, 'u')}`;
                found.set(name, [...(found.get(name) ?? []), s]);
            }
        }
        for (const [name, seeds] of [...found].sort((a, b) => b[1].length - a[1].length)) say(`${seeds.length} 次　${name}　种子 ${seeds.slice(0, 8).join(' ')}`);
        if (!found.size) say('无违例');
    } else {
        const { violations, mode: kind } = await simulateGroup({ seed: Number(seed), enabled: mode === 'on', trace: true });
        say(violations.length ? JSON.stringify(violations, null, 1) : `无违例（${kind}）`);
    }
    process.exit(0);
}
