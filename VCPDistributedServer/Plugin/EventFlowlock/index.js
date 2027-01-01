'use strict';

const { ProjectEventLedger: EventLedger, evaluateOrphanHandoff } = require('./orphanHandoffDetector');
const { AgentAssistantAdapter } = require('./adapters/agentAssistantAdapter');
const { TopicSponsorAdapter } = require('./adapters/topicSponsorAdapter');
const { ProjectForgeAdapter } = require('./adapters/projectForgeAdapter');
const { WakeupDispatcher } = require('./dispatcher');
const { FileSignalAdapter } = require('./adapters/fileSignalAdapter');
const { TaskScheduler, TASK_STATUSES } = require('./taskScheduler');
const { Routing } = require('./routing');
const { RsiBlackbox } = require('./rsiBlackbox');
const { DeadlineClock } = require('./clock');
const { stat, stamp } = require('./watch');
const path = require('node:path');
const { WebhookAdapter } = require('./adapters/webhookAdapter');
const { callBackendTool } = require('./vcpToolBridgeClient');

let ledger = null;
const adapters = new Set();
const eventHandlers = new Set();
const adapterUnsubscribes = new Map();
let dispatcher = null;
let routing, clock, settings, forge, topicAdapter, signals;
let starting, stopping, started = false;
let previousOptions, pendingOnBoot, resumeHandler;
let humanListener = null;
let aaAdapter = null;
let remote, jobs;
let notifyUserFn = null;
let lastBootRecovery = null;
let defaultSenderName = 'Nova';

const SOURCE_ALIASES = new Map([
  ['agentassistant', 'AgentAssistant'],
  ['topicsponsor', 'TopicSponsor'],
  ['projectforge', 'ProjectForge'],
  ['filesignal', 'FileSignal'],
  ['webhook', 'Webhook'],
]);

function parseJsonObjectParam(value) {
  const isPlainObject = item => item !== null && typeof item === 'object' && !Array.isArray(item);
  if (isPlainObject(value)) return value;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch { return undefined; }
}

function parseJsonArrayParam(value, { allowCsv = false } = {}) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed) ? parsed : undefined;
    } catch { return undefined; }
  }
  if (!allowCsv) return undefined;
  const values = trimmed.split(',').map(item => item.trim()).filter(Boolean);
  return values.length ? values : undefined;
}

function normalizeSource(rawSource, args = {}, id = '') {
  const raw = String(rawSource || '').trim();
  if (raw) return SOURCE_ALIASES.get(raw.toLowerCase()) || raw;
  if (id.startsWith('aa-delegation-')) return 'AgentAssistant';
  if (args.projectId || args.project_id) return 'ProjectForge';
  if (args.childTopicId || args.child_topic_id) return 'TopicSponsor';
  return 'AgentAssistant';
}

// Minimal AgentAssistant Track: use the existing topic snapshot, never query
// pending jobs or another conversation to reconstruct the original request.
function requestGoal(snap, id) {
  const last = snap?.users.at(-1);
  if (typeof last?.content !== 'string') return;
  const issued = /^aa-delegation-(\d{13})-/.exec(id);
  if (issued && last.timestamp != null) {
    const at = Number(last.timestamp) || Date.parse(last.timestamp);
    if (at > Number(issued[1])) return;
  }
  return last.content.trim() || undefined;
}

async function resolveWakeSender(context = {}, topicId = '', options = {}) {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const appData = options.appDataDir || path.resolve(__dirname, '../../../AppData');
  const eventId = context?.event?.delegationId || context?.event?.id;
  const entry = context?.entry || (eventId && ledger?.item(eventId));
  const isGroupTopic = /^(?:_Group_|group_topic_)/i.test(topicId);
  const clean = value => {
    const text = String(value || '').trim();
    return text && text !== 'EventFlowlock' ? text : '';
  };
  const eventAgent = clean(context?.event?.agentName);
  const entryAgent = clean(entry?.agentName);
  const coordinator = clean(context?.event?.coordinatorAgent || entry?.coordinatorAgent);
  const defaultSender = clean(defaultSenderName);

  // Topic IDs are not group IDs. Resolve the real owner from durable group config.
  const groupsDir = path.join(appData, 'AgentGroups');
  let groups;
  try { groups = await fs.readdir(groupsDir, { withFileTypes: true }); }
  catch (error) {
    // Fail closed: without the owner registry an arbitrary topic could be a group.
    throw new Error(`EventFlowlock cannot validate topic owner: ${error.code || error.message}`);
  }
  const matches = [];
  for (const dir of groups) {
    if (!dir.isDirectory()) continue;
    let group;
    try { group = JSON.parse(await fs.readFile(path.join(groupsDir, dir.name, 'config.json'), 'utf8')); }
    catch { continue; }
    if (group.id === topicId || group.topics?.some(topic => topic.id === topicId)) matches.push(group);
  }
  if (matches.length > 1) throw new Error('EventFlowlock ambiguous group topic owner');
  const group = matches[0];
  if (options.userDataDir && path.basename(topicId) === topicId && !/[\\/]/.test(topicId)) {
    const owners = await fs.readdir(options.userDataDir, { withFileTypes: true }).catch(e => {
      if (e.code === 'ENOENT') return [];
      throw e;
    });
    const hits = [];
    for (const owner of owners) {
      if (owner.isDirectory() && (await stat(path.join(options.userDataDir, owner.name, 'topics', topicId, 'history.json')))?.isFile()) {
        hits.push(owner.name);
        if (hits.length > 1) throw new Error('EventFlowlock ambiguous topic owner');
      }
    }
    if (hits.length && entry?.ownerId && entry.ownerId !== hits[0]) throw new Error('EventFlowlock topic owner mismatch');
    if (!group && hits[0]?.startsWith('_Group_')) throw new Error('EventFlowlock group owner not found');
  }
  if (!group) {
    if (isGroupTopic) throw new Error('EventFlowlock group owner not found');
    return { sender_name: clean(context?.event?.senderName || entry?.senderName) || coordinator || defaultSender || 'Nova' };
  }
  const members = [];
  for (const id of Array.isArray(group.members) ? group.members : []) {
    if (typeof id !== 'string' || path.basename(id) !== id || /[\\/]/.test(id)) continue;
    try {
      const config = JSON.parse(await fs.readFile(path.join(appData, 'Agents', id, 'config.json'), 'utf8'));
      members.push({ id, name: String(config.name || '').trim() });
    } catch { /* Missing member config is not permission to guess a sender. */ }
  }
  const findExact = name => {
    if (!name) return null;
    const exact = members.filter(member => member.id === name || member.name === name);
    return exact.length === 1 ? exact[0] : null;
  };
  const candidates = [...new Set([eventAgent, entryAgent].filter(Boolean))];
  const authorized = candidates.map(findExact).filter(Boolean);
  const unique = [...new Map(authorized.map(member => [member.id, member])).values()];
  if (unique.length !== 1) {
    throw new Error(`EventFlowlock blocked group wake: missing or ambiguous verified agentName for ${topicId}`);
  }
  return { sender_id: unique[0].id, sender_name: unique[0].name };
}
function publish(event) {
  for (const handler of eventHandlers) {
    try { Promise.resolve(handler(event)).catch(() => {}); } catch { /* isolate subscribers */ }
  }
}
function onEvent(handler) {
  if (typeof handler !== 'function') throw new TypeError('handler must be a function');
  eventHandlers.add(handler);
  return () => eventHandlers.delete(handler);
}

async function init(options = {}) {
  await stop();
  previousOptions = options;
  const root = options.appDataDir || options.services?.appDataRoot || options.appDataRoot;
  const aa = options.agentAssistantOptions || {};
  const userDataDir = aa.userDataDir || options.userDataDir || process.env.EVENT_FLOWLOCK_USERDATA_DIR ||
    path.join(root || path.resolve(__dirname, '../../../AppData'), 'UserData');
  settings = options = { ...options, appDataDir: root, userDataDir };
  const filePath = options.ledgerPath || process.env.EVENT_FLOWLOCK_LEDGER_PATH ||
    (root && path.join(root, 'EventFlowlock', 'ledger.json'));
  ledger = options.ledger || new EventLedger({ filePath, timeoutMs: aa.timeoutMs });
  lastBootRecovery = null;
  try { await ledger.load({ snapshot: false }); } catch (error) { ledger = null; throw error; }
  pendingOnBoot = ledger.live ? ledger.getPending('AgentAssistant') : [];
  routing = new Routing(ledger, options);
  clock = new DeadlineClock(ledger, { onRefresh: scheduleInputs });
  remote = options.remote ? new (require('./remote').Remote)(ledger, clock, options.bridgeConfig,
    (event, binding) => dispatcher.handleEvent(event, publish, binding)) : null;
  await remote?.init();
  routing.remote = remote;
  const ops = options.pluginAgentOperationService || options.services?.pluginAgentOperationService;
  const enqueue = async ({ task, agent, requestId }) => {
    const prompt = [
      `请继续执行任务目标：${task.context?.taskGoal || task.context?.goal || '按交接摘要完成当前工作。'}`,
      `工作目录：${task.workDir || '(未指定)'}`,
      `验证命令：${task.context?.testCommand || '(未指定)'}`,
      ...(task.context?.humanIntervention ? [`人类最新指令：${task.context.humanIntervention.text || ''}`] : []),
      ...(task.context?.history?.length ? [`上一跳交卷与现场信息：${JSON.stringify(task.context.history.at(-1))}`] : []),
      '请直接完成工作并以自然语言汇报结果；不要输出格式化状态牌。'
    ].join('\n');
    const payload = { agent_name: agent, prompt, task_delegation: true, maid: defaultSenderName || 'EventFlowlock', ...(task.context?.injectTools ? { inject_tools: task.context.injectTools } : {}) };
    const dispatchAgent = options.dispatchAgent || (value => callBackendTool('AgentAssistant', value, { ...options.bridgeConfig, requestId }));
    const res = await dispatchAgent(payload, { requestId });
    if (!res || res.status === 'error' || res.isError) throw new Error(res?.message || res?.error || 'AgentAssistant dispatch failed');
    const body = typeof res === 'string' ? res : typeof res.content?.[0]?.text === 'string' ? res.content[0].text : JSON.stringify(res);
    const newDelegationId = String(res.delegationId || res.id || body.match(/aa-delegation-[a-z0-9-]+/i)?.[0] || '').trim();
    if (!/^aa-delegation-[a-z0-9-]+$/i.test(newDelegationId)) throw new Error('AgentAssistant dispatch returned no valid delegationId');
    return { newDelegationId, toAgent: agent };
  };

  defaultSenderName = String(options.defaultSender || process.env.EVENT_FLOWLOCK_DEFAULT_SENDER || 'Nova').trim() || 'Nova';
  const hostWake = options.wakeTopic || (ops?.wakeTopic && ops.wakeTopic.bind(ops));
  const wakeTopic = async (topicId, message, context = {}) => {
    let sender;
    try { sender = await resolveWakeSender(context, topicId, options); }
    catch (error) { (options.logger || console).warn(`[EventFlowlock] ${error.message}`); throw error; }
    if (hostWake) return hostWake(topicId, message, { ...context, ...sender });
    if (!ops?.processToolCall) throw new Error('EventFlowlock requires a host wakeTopic service');
    const result = await ops.processToolCall('TopicSponsor', {
      command: 'ReplyToTopic', topic_id: topicId, ...sender, message
    }, { requestId: context.requestId, topicSponsorReplyPolicy: { enabled: true, prompt: message, ...(sender.sender_id ? { wakeTargetAgentId: sender.sender_id } : {}) } });
    if (result == null) throw new Error('No host receipt');
    return result;
  };
  async function backend(name, args, requestId) {
    const result = await callBackendTool(name, args, { ...options.bridgeConfig, requestId });
    if (result == null) throw new Error('Missing backend receipt');
    return result;
  }
  notifyUserFn = options.notifyUser || (notice => backend('AgentMessage',
    { title: notice.title, message: notice.message, Maid: 'EventFlowlock' }, notice.requestId));
  const takeoverTopic = options.takeoverTopic !== undefined
    ? options.takeoverTopic
    : (ops?.processToolCall ? async ({ id, topicId, event, entry, message, requestId }) => {
      const sender = await resolveWakeSender({ event, entry }, topicId, options);
      const target = await resolveWakeSender(
        { event: { ...event, senderName: null }, entry: { ...entry, senderName: null } },
        topicId,
        options
      );
      const targetAgent = target.sender_id || target.sender_name;
      const topicName = `EventFlowlock旁路接管-${String(id).slice(-12)}`;
      try {
        const dispatched = await ops.processToolCall('TopicSponsor', {
          command: 'ReplyToTopic',
          mode: 'new_topic',
          source_topic_id: topicId,
          target_agent: targetAgent,
          sender_name: sender.sender_name,
          ...(sender.sender_id ? { sender_id: sender.sender_id } : {}),
          topic_name: topicName,
          message,
        }, { requestId });
        if (dispatched && dispatched.status !== 'error' && !dispatched.isError) return dispatched;
        if (!dispatched) throw new Error('Missing takeover receipt');
      } catch (error) {
        if (!error.notSent) throw error;
      }
      if (sender.sender_id || /^(?:_Group_|group_topic_)/i.test(topicId)) throw new Error('Host group bypass ReplyToTopic failed; refusing identity-unsafe CreateTopic fallback');
      const created = await ops.processToolCall('TopicSponsor', {
        command: 'CreateTopic',
        maid: targetAgent,
        topic_name: topicName,
        initial_message: message,
      });
      if (!created || created.status === 'error' || created.isError) throw new Error('Host bypass CreateTopic failed');
      return created;
    } : null);

  const postForumTicket = options.postForumTicket !== undefined ? options.postForumTicket :
    ticket => backend('VCPForum', { command: 'CreatePost', board: ticket.board || '故障与巡航工单', title: ticket.title,
      content: ticket.content, maid: defaultSenderName }, ticket.requestId);
  const blackbox = options.blackbox || new RsiBlackbox({ directory: options.blackboxDirectory });
  dispatcher = new WakeupDispatcher({ ...options, ledger, clock, routing, blackbox, dispatchAgent: enqueue, wakeTopic, takeoverTopic,
    onRebind: id => { remote?.kick(id); return aaAdapter?.check?.(id); }, isTopicBusy: options.isTopicBusy || ops?.isTopicBusy?.bind(ops),
    notifyUser: notifyUserFn, postForumTicket });
  routing.run = id => dispatcher.run(id);
  jobs = dispatcher.jobs = new (require('./jobs').Jobs)(ledger, clock, ops, options.profilesPath);
  const { HumanInterventionListener } = require('./adapters/humanInterventionListener');
  humanListener = new HumanInterventionListener({ ledger, routing, userDataDir, ...options.humanListenerOptions });
  aaAdapter = options.agentAssistantAdapter || new AgentAssistantAdapter({ ...aa, ledger, clock, remote, userDataDir,
    autoDiscover: aa.autoDiscover ?? (!aa.asyncResultsDir || !!aa.userDataDir || !!root),
    onShadow: event => dispatcher.observe(event),
    verifySpeaker: async (topicId, agentName) => {
      try { return !!(await resolveWakeSender({ event: { agentName } }, topicId, options)).sender_id; }
      catch { return false; }
    },
    onHistory: (info, record, file) => ledger.one("SELECT 1 FROM tasks WHERE topic_key=? AND status NOT IN ('CLOSED','FUSED')", info.scope)
      && humanListener.poll(info.topic, true, { scope: info.scope, record, file }) });
  registerAdapter(aaAdapter);
  topicAdapter = options.topicSponsorAdapter || new TopicSponsorAdapter({ ledger, clock, topicSponsor: options.topicSponsor,
    ...options.topicSponsor, ...options.topicSponsorOptions });
  registerAdapter(topicAdapter);
  const input = options.projectForge;
  forge = options.projectForgeAdapter || new ProjectForgeAdapter({ ledger, clock, notifyUser: notifyUserFn, runEffect: id => dispatcher.run(id),
    ...(input?.events ? { projectForge: input } : input), ...options.projectForgeOptions });
  registerAdapter(forge);
  const file = options.fileSignalAdapter || options.fileSignalOptions || options.fileSignal;
  signals = file && (file.onEvent ? file : new FileSignalAdapter({ ledger, clock, ...file }));
  if (signals) registerAdapter(signals);
  const webhookInput = options.webhookAdapter || options.webhookOptions || options.webhook;
  if (webhookInput) registerAdapter(webhookInput.onEvent ? webhookInput : new WebhookAdapter({ ledger, ...(webhookInput === true ? {} : webhookInput) }));
}

function scheduleInputs() {
  if (!clock.active || !started) return;
  const db = ledger;
  function schedule(name, needed, delay, fn) {
    if (!needed) return clock.cancel(name);
    if (clock.tickets.has(name)) return;
    clock.at(name, Date.now() + delay, async() => {
      try { if (started) await fn(); }
      finally { scheduleInputs(); }
    });
  }
  const pending = source => db.one("SELECT 1 FROM entries WHERE source=? AND is_head=1 AND status='pending' LIMIT 1", source);
  schedule('aa', db.enabled && aaAdapter._scanPending && (remote ? remote.localPending() : pending('AgentAssistant')), aaAdapter.pollIntervalMs, () => aaAdapter._scanPending());
  schedule('human', db.live && db.one("SELECT 1 FROM tasks WHERE status NOT IN ('CLOSED','FUSED') LIMIT 1"),
    humanListener.pollIntervalMs, () => humanListener.poll(null, false));
  schedule('topic', db.live && topicAdapter.fetchTopicReplies && pending('TopicSponsor'), topicAdapter.pollIntervalMs, () => topicAdapter._poll());
  schedule('forge', db.live && forge.fetchProject && (pending('ProjectForge') ||
    db.one("SELECT 1 FROM projects WHERE coalesce(json_extract(data_json,'$.waitState'),'')<>'WAIT_HUMAN' AND coalesce(json_extract(data_json,'$.circuitOpen'),0)=0 AND coalesce(json_extract(data_json,'$.idle'),0)=0 LIMIT 1")),
  forge.pollIntervalMs, () => forge._poll());
}
async function tick(now) {
  if (!started) return;
  if (ledger.one('SELECT 1 FROM entries WHERE timeout_at_ms<=?', now)) await aaAdapter._scanPending?.(true);
  if (ledger.one('SELECT 1 FROM projects WHERE grace_due_ms<=?', now)) await forge._pollOrphans?.(true);
  await jobs.expire(now);
  await dispatcher.tick(now);
  if (ledger.nextDue() != null && ledger.nextDue() <= now) throw new Error('Overdue operation deferred');
}
async function recover() {
  if (!started || !ledger.enabled) return;
  remote?.recover();
  await aaAdapter.recover?.();
  await signals?._poll?.();
  await jobs.recover();
  if (ledger.live) {
    await humanListener.poll();
    if (forge.fetchProject) await forge._poll();
    if (topicAdapter.fetchTopicReplies && ledger.getPending('TopicSponsor').length) await topicAdapter._poll();
  }
  clock.refresh();
}
// Only broadcasts for actual recovery types (bak_restored / corrupt_rebuilt / boot_interrupted);
// fresh ENOENT ledger initialization is explicitly excluded to keep clean installs silent.
async function broadcastRecoveryIfNeeded() {
  const rec = ledger?.lastRecovery;
  if (!rec || rec.broadcasted || !ledger.live) return;
  const { pending: pendingCount, interrupted: interruptedCount } = ledger.status();
  lastBootRecovery = {
    type: rec.type,
    recoveredAt: rec.recoveredAt,
    pendingCount,
    interruptedCount,
    broadcasted: false,
  };
  rec.broadcasted = true;
  if (typeof notifyUserFn === 'function') {
    try {
      await notifyUserFn({
        title: '[EventFlowlock 自愈提示]',
        message: `账本已完成自愈（${rec.type}），当前待处理 ${pendingCount} 条，开机中断标记 ${interruptedCount} 条。`,
        recovery: lastBootRecovery,
      });
      lastBootRecovery.broadcasted = true;
    } catch {
      // 广播失败不阻断插件启动
    }
  }
}

async function boot() {
  if (!ledger) await init(previousOptions);
  const first = await ledger.enter();
  const interrupted = first && ledger.live ? pendingOnBoot : [];
  // Boot reconciliation takes priority over overdue work.
  clock.start(tick, { suspended: true });
  for (const adapter of adapters) {
    subscribeAdapter(adapter);
    await adapter.start?.({ interrupted });
  }
  if (interrupted.some(item => ledger.item(item.id)?.lastError === 'boot_interrupted')) {
    const type = ledger.lastRecovery?.type;
    ledger.lastRecovery = { type: type ? type + '+interrupted' : 'boot_interrupted', recoveredAt: new Date().toISOString() };
  }
  await jobs.recover(first);
  started = true;
  remote?.recover();
  clock.ticking = false;
  clock.refresh();
  if (ledger.live) {
    await humanListener.poll();
    if (forge.fetchProject) await forge._poll();
  }
  resumeHandler = () => clock.watch(recover()).catch(clock.onError);
  settings.services?.powerMonitor?.on?.('resume', resumeHandler);
  await broadcastRecoveryIfNeeded();
}
async function start() {
  if (stopping) await stopping;
  if (starting) return starting;
  if (started) return;
  starting = boot();
  try { await starting; }
  catch (e) { starting = null; await stop(); throw e; }
  finally { starting = null; }
}
async function stop() {
  if (stopping) return stopping;
  if (!ledger) return;
  stopping = (async() => {
    if (starting) await starting.catch(() => {});
    started = false;
    if (resumeHandler) settings.services?.powerMonitor?.off?.('resume', resumeHandler);
    clock?.stop();
    if (dispatcher) dispatcher.stopped = true;
    for (const unsubscribe of adapterUnsubscribes.values()) unsubscribe?.();
    adapterUnsubscribes.clear();
    try {
      await Promise.all([...adapters].map(adapter => adapter.stop?.()));
      await jobs?.stop();
      await humanListener?.stop();
      await clock?.drain();
      await dispatcher?.stop();
    } finally {
      adapters.clear();
      try { await ledger.close(); } finally { ledger = null; }
    }
  })();
  try { await stopping; } finally { stopping = null; }
}
function subscribeAdapter(adapter) {
  if (adapterUnsubscribes.has(adapter) || typeof adapter.onEvent !== 'function') return;
  let subscribed = true;
  const unsubscribe = adapter.onEvent(event => {
    if (!subscribed || stopping) return;
    const source = event.source || event.plugin;
    return clock.watch(dispatcher.handleEvent(source ? { ...event, source: normalizeSource(source) } : event, publish));
  });
  adapterUnsubscribes.set(adapter, () => { subscribed = false; if (typeof unsubscribe === 'function') unsubscribe(); });
}
function registerAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('adapter must be an object');
  if ((adapter instanceof FileSignalAdapter || adapter instanceof AgentAssistantAdapter) && adapter.ownClock && clock) {
    adapter.clock = clock;
    adapter.ownClock = false;
  }
  adapters.add(adapter);
  subscribeAdapter(adapter);
  return () => {
    adapterUnsubscribes.get(adapter)?.();
    adapterUnsubscribes.delete(adapter);
    return adapters.delete(adapter);
  };
}

async function handleCommand(command, args = {}, context = {}) {
  if (stopping) throw new Error('EventFlowlock stopping');
  if (!ledger) await init();
  return clock.watch(commandBody(command, args, context));
}
async function commandBody(command, args, context) {
  switch (String(command || '').toLowerCase()) {
    case 'startjob':
    case 'canceljob':
      if (!started || !ledger.live) throw new Error('EventFlowlock is not live');
      return command.toLowerCase() === 'startjob' ? jobs.start(args, context) : jobs.cancel(args.jobId);
    case 'status':
      if (args.jobId) return jobs.inspect(args.jobId, args.reconcile);
      return { ...ledger.status(), jobs: await jobs.capabilities(), routingMode: routing.mode, busyDeferred: dispatcher.getStats().busyDeferred,
      adapters: adapters.size, lastRecovery: lastBootRecovery ? structuredClone(lastBootRecovery) : null };
    case 'listpending': return ledger.getPending();
    case 'setprojectwaitstate': {
      const projectId = String(args.projectId || '').trim();
      const waitState = args.waitState;
      if (!projectId) throw new TypeError('SetProjectWaitState requires projectId');
      for (const field of ['topicId', 'agentName']) {
        if (args[field] !== undefined && (typeof args[field] !== 'string' || !args[field].trim() || args[field].length > 200)) {
          throw new TypeError(`SetProjectWaitState ${field} must be a non-empty string of at most 200 characters`);
        }
      }
      if (!['WAIT_HUMAN', 'WAIT_AGENT'].includes(waitState)) throw new TypeError('Invalid waitState');
      const project = await ledger.write(() => {
        const previous = ledger.project(projectId) || {};
        let meta = { ...previous, waitState, idle: waitState === 'WAIT_HUMAN' };
        if (args.topicId !== undefined) meta.topicId = String(args.topicId).trim();
        if (args.agentName !== undefined) meta.agentName = String(args.agentName).trim();
        if (waitState === 'WAIT_HUMAN') meta = evaluateOrphanHandoff({ status: 'active', pendingCount: 0 }, meta, Date.now()).nextMeta;
        ledger.saveProject(projectId, meta);
        return structuredClone(meta);
      });
      return { projectId, project };
    }
    case 'track': {
      const id = String(args.id || args.delegationId || args.delegation_id || args.task_id || args.projectId || args.project_id || '').trim();
      const topicId = String(args.topicId || args.topic_id || '').trim();
      if (!id) throw new TypeError('Track requires id (or delegationId / projectId)');
      if (!topicId) throw new TypeError('Track requires topicId (or topic_id)');
      const source = normalizeSource(args.source, args, id);
      if (source === 'SelfJob' || jobs.get(id)) throw new Error('Use StartJob for self jobs');
      const rawCoordinator = String(args.coordinatorAgent || args.coordinator_agent || args.agentName || args.agent_name || args.maid || '').trim();
      const coordinatorAgent = (rawCoordinator && rawCoordinator !== 'EventFlowlock') ? rawCoordinator : null;
      const rawWorker = String(args.workerAgent || args.worker_agent || '').trim();
      const workerAgent = (rawWorker && rawWorker !== 'EventFlowlock') ? rawWorker : null;
      const rawSender = String(args.senderName || args.sender_name || '').trim();
      const senderName = (rawSender && rawSender !== 'EventFlowlock') ? rawSender : null;
      const agentName = coordinatorAgent;
      const isGroup = /^(?:_Group_|group_topic_)/i.test(topicId);
      const requireDeliveryConfirm = args.requireDeliveryConfirm !== undefined
        ? (args.requireDeliveryConfirm === true || args.requireDeliveryConfirm === 'true')
        : isGroup;
      const entryInput = {
        id,
        source,
        topicId,
        agentName,
        coordinatorAgent,
        workerAgent,
        senderName,
        requireDeliveryConfirm,
        status: 'pending',
      };
      const projectId = String(args.projectId || args.project_id || (source === 'ProjectForge' ? id : '')).trim();
      if (projectId) entryInput.projectId = projectId;
      const childTopicId = String(args.childTopicId || args.child_topic_id || '').trim();
      if (childTopicId) entryInput.childTopicId = childTopicId;
      if (args.maxRetries !== undefined && Number.isFinite(Number(args.maxRetries)) && Number(args.maxRetries) > 0) entryInput.maxRetries = Math.floor(Number(args.maxRetries));
      if (args.timeoutMs !== undefined && Number.isFinite(Number(args.timeoutMs)) && Number(args.timeoutMs) > 0) entryInput.timeoutMs = Math.floor(Number(args.timeoutMs));
      let taskId = String(args.taskId || (args.task_id !== id ? args.task_id : '') || '').trim();
      const hasSchedulingMetadata = ['workDir', 'work_dir', 'targetFiles', 'target_files', 'priority', 'seatLimit', 'seat_limit', 'pipeline', 'taskGoal', 'goal', 'objective', 'availableSeats', 'seats', 'injectTools', 'inject_tools', 'testCommand', 'maxRounds'].some(key => Object.hasOwn(args, key));
      const previous = ledger.entry(id);
      const reuse = previous?.status === 'cancelled' || (!previous && ledger.hasTombstone(id));
      if (reuse && source === 'AgentAssistant' && aaAdapter._resultPath) {
        const baseline = await stat(aaAdapter._resultPath(id));
        if (baseline) entryInput.resultBaseline = stamp(baseline);
      }
      const acceptance = args.requireFinalAcceptance ?? args.require_final_acceptance;
      if (acceptance !== undefined && ![true, false, 'true', 'false'].includes(acceptance))
        throw new TypeError('requireFinalAcceptance must be true or false');
      const manual = acceptance === true || acceptance === 'true';
      const autoTask = source === 'AgentAssistant' && [coordinatorAgent, workerAgent].every(
        name => name && !/^(?:(?:Mac)?EventFlowlock|unknown|none|null|undefined)$/i.test(name));
      const scheduling = !!taskId || hasSchedulingMetadata || manual || autoTask;
      const snap = scheduling && !previous?.bound ? await humanListener.prepare(topicId, reuse ? null : previous) : null;
      const entry = await ledger.write(() => {
        const old = ledger.entry(id);
        const fresh = old?.status === 'cancelled' || (!old && ledger.hasTombstone(id));
        if (old && !fresh && (old.bound || old.status !== 'pending' || old.task_id || !scheduling)) {
          if (old.topic_id === topicId && source === old.source) remote?.enroll(old);
          return ledger.item(id);
        }
        if (scheduling) {
          if (old && !fresh && (old.topic_id !== topicId || old.source !== source))
            throw new Error('Track does not match the pending delegation topic or source');
          const taskScheduler = new TaskScheduler(settings.taskSchedulerOptions);
          taskScheduler.sequence = ledger.get('sequence', 0);
          const requested = taskId && ledger.task(taskId);
          if (requested || ledger.get('voided', []).includes(taskId)) {
            if (requested && !['CLOSED', 'FUSED'].includes(requested.status))
              throw new Error('Task already bound to a different delegation: ' + taskId);
            if (args.strictTaskId === true || args.strictTaskId === 'true') throw new Error('Cannot reuse voided or terminal TaskID: ' + taskId);
            taskId = undefined;
          }
          const taskContext = { senderName, coordinatorAgent, workerAgent, history: parseJsonArrayParam(args.history ?? args.opinions) || [] };
          const taskGoal = args.taskGoal ?? args.goal ?? args.objective ??
            (autoTask ? args.prompt ?? (!isGroup ? requestGoal(snap, id) : undefined) : undefined);
          if (taskGoal !== undefined) taskContext.taskGoal = taskGoal;
          const availableSeats = parseJsonArrayParam(args.availableSeats ?? args.seats, { allowCsv: true });
          if (availableSeats !== undefined) taskContext.availableSeats = availableSeats;
          const injectToolsInput = args.injectTools ?? args.inject_tools;
          const injectTools = Array.isArray(injectToolsInput)
            ? injectToolsInput.map(value => String(value).trim()).filter(Boolean).join(',')
            : typeof injectToolsInput === 'string' ? injectToolsInput.trim() : '';
          if (injectTools) taskContext.injectTools = injectTools;
          const testCommand = args.testCommand;
          if (testCommand !== undefined) taskContext.testCommand = testCommand;
          const taskTopicId = args.topicId ?? args.topic_id ?? topicId;
          if (taskTopicId) taskContext.topicId = taskTopicId;
          const targetFiles = parseJsonArrayParam(args.targetFiles ?? args.target_files, { allowCsv: true }) || [];
          const pipeline = parseJsonObjectParam(args.pipeline);
          const task = taskScheduler.create({ taskId, delegationId: id, agent: workerAgent || coordinatorAgent || 'unknown', context: taskContext, workDir: args.workDir || args.work_dir || '', targetFiles, priority: args.priority, seatLimit: args.seatLimit || args.seat_limit, pipeline, maxRounds: args.maxRounds ?? 5 });
          // Persist per task, not per delegation: rework keeps the same acceptance policy.
          task.requireFinalAcceptance = manual;
          humanListener.bind(task, snap);
          if (snap && !settings.humanListenerOptions?.topicHistoryResolver) {
            [entryInput.ownerType, entryInput.ownerId] = JSON.parse(snap.scope);
          }
          ledger.putTask(task);
          ledger.set('sequence', taskScheduler.sequence);
          entryInput.taskId = task.taskId;
        }
        if (projectId) {
          const meta = ledger.project(projectId) || {};
          ledger.saveProject(projectId, { ...meta, idle: false, topicId, agentName: agentName || meta.agentName || null });
        }
        const saved = ledger.put(entryInput, { fresh, bind: scheduling });
        remote?.enroll(ledger.entry(id));
        ledger.run('DELETE FROM evidence WHERE delegation_id=?', id);
        return saved;
      });
      if (entry.source === 'AgentAssistant' && ledger.live && entry.status === 'pending') {
        remote?.kick(id);
        await aaAdapter.check?.(id);
      }
      const tracked = ledger.item(id);
      if (autoTask && tracked.taskId && tracked.status === 'pending')
        return { tracked: true, entry: tracked, next: '任务已绑定。结束本轮，回执会自动唤醒原话题；不要查询待办或状态。' };
      return { tracked: true, entry: tracked };
    }
    case 'untrack':
    case 'markdelivered': {
      const id = String(args.id || args.delegationId || args.delegation_id || args.task_id || args.projectId || args.project_id || '').trim();
      const deliver = String(command).toLowerCase() === 'markdelivered';
      const resultKey = deliver ? 'delivered' : 'untracked';
      if (!id) throw new TypeError((deliver ? 'MarkDelivered' : 'Untrack') + ' requires id (or delegationId / projectId)');
      return ledger.write(() => {
        const row = ledger.entry(id);
        if (!row) return { [resultKey]: false, id, reason: 'not_found' };
        if (row.source === 'SelfJob') throw new Error('Use CancelJob for self jobs');
        const item = ledger.item(id);
        if (deliver && item.status === 'delivered') return { delivered: true, entry: item };
        if (deliver && ![true, 'true'].includes(args.force) && !['worker_completed', 'review_pending', 'completed'].includes(item.status))
          throw new Error('Cannot mark entry ' + id + ' delivered from status ' + item.status);
        // Delivery is not acceptance. Preserve the legacy forced removal of a still-pending entry.
        const remove = !deliver || item.status === 'pending';
        if (row.bound && remove) {
          const task = ledger.task(row.task_id);
          ledger.putTask({ ...task, status: 'CLOSED', voided: true, voidedAt: Date.now(), paused: false });
          routing.resumeQueue();
        }
        if (remove || !row.task_id) ledger.cancelEffects(row);
        const entry = ledger.put(deliver ? { id, status: 'delivered', deliveredAt: new Date().toISOString(),
          deliveredBy: String(args.deliveredBy || args.delivered_by || args.maid || '').trim() || item.coordinatorAgent || item.agentName || null,
          ...(args.note !== undefined ? { deliveryNote: String(args.note) } : {}) } :
          { id, status: 'cancelled', lastError: args.reason ? String(args.reason) : 'untracked by caller' });
        return { [resultKey]: true, entry };
      });
    }
    case 'routerreceipt': {
      const taskId = String(args.taskId || args.task_id || '');
      const task = ledger.task(taskId);
      if (!task) throw new Error(`Unknown TaskID: ${taskId}`);
      const delegationId = Object.hasOwn(args, 'delegationId') ? args.delegationId : args.delegation_id;
      const stepSeq = Object.hasOwn(args, 'stepSeq') ? args.stepSeq : args.step_seq;
      const receiptId = Object.hasOwn(args, 'receiptId') ? args.receiptId : args.receipt_id;
      if (typeof delegationId !== 'string' || delegationId.trim().length === 0) return { accepted: false, reason: 'missing_delegation_id', taskId, stepSeq: task.stepSeq };
      if (delegationId !== task.delegationId) return { accepted: false, reason: 'delegation_mismatch', taskId, stepSeq: task.stepSeq };
      if (typeof stepSeq !== 'number' || !Number.isSafeInteger(stepSeq)) return { accepted: false, reason: 'invalid_step_seq', taskId, stepSeq: task.stepSeq };
      if (stepSeq <= task.stepSeq) return { accepted: false, reason: 'duplicate_receipt', taskId, stepSeq: task.stepSeq };
      if (stepSeq !== task.stepSeq + 1) return { accepted: false, reason: 'out_of_order_receipt', taskId, stepSeq: task.stepSeq };
      if (typeof receiptId !== 'string' || receiptId.trim().length === 0) return { accepted: false, reason: 'missing_receipt_id', taskId, stepSeq: task.stepSeq };
      const routed = await routing.submit('receipt', taskId, args.text || args.receipt || '', { fromAgent: args.fromAgent || args.from_agent, delegationId, stepSeq, receiptId, timeout: args.timeout === true, error: args.error ? String(args.error) : null });
      if (routed?.status === TASK_STATUSES.FUSED) return routed;
      if (routed?.reason) return routed;
      return { ...routed, toAgent: routed?.toAgent || task.agent };
    }
    case 'setroutingmode': return { routingMode: routing.setRoutingMode(String(args.routingMode || args.routing_mode || '')) };
    case 'handleuserreply':
    case 'handlehumanintervention': return routing.user(args.text || args.reply || '', { topicId: args.topicId || args.topic_id || null });
    case 'accepttask': return routing.submit('accept', String(args.taskId || args.task_id || ''), '',
      { finalOutcome: args.finalOutcome || args.final_outcome || 'accepted' });
    case 'setshadowmode':
    case 'toggleglobal': {
      const field = String(command).toLowerCase() === 'toggleglobal' ? 'enabled' : 'shadowMode';
      const { value, changed } = await ledger.write(() => {
        const on = [true, 'true'].includes(args.enabled) ? true : [false, 'false'].includes(args.enabled) ? false : !ledger[field];
        const changed = ledger[field] !== on;
        if (changed) ledger.set(field, on);
        return { value: on, changed };
      });
      if (changed && started && ledger.enabled) await recover();
      return { [field]: value };
    }
    case 'shadowreport': return { shadowMode: ledger.shadowMode, adapterEvents: aaAdapter.getShadowLog?.() || [],
      dispatcherEvents: dispatcher.getShadowLog() };
    case 'archiveterminals': return ledger.archiveTerminalEntries({ maxTerminalEntries: args.maxTerminalEntries ?? 100 });
    default: throw new Error('Unknown EventFlowlock command: ' + command);
  }
}
function loadProjectForgeSibling(logger) {
  try {
    return require('../ProjectForge/ProjectForgeService.js');
  } catch (err) {
    logger?.warn?.(`[EventFlowlock] 加载同级 ProjectForgeService 失败: ${err.message}`);
    return null;
  }
}

async function initialize({ services = {}, config = {}, logger = console } = {}) {
  const projectForge = services.projectForge || loadProjectForgeSibling(logger);
  const ledgerPath = config.EVENT_FLOWLOCK_LEDGER_PATH || config.ledgerPath || process.env.EVENT_FLOWLOCK_LEDGER_PATH;
  const defaultSender = config.EVENT_FLOWLOCK_DEFAULT_SENDER || config.defaultSender || process.env.EVENT_FLOWLOCK_DEFAULT_SENDER || 'Nova';
  await init({
    services, logger, remote: true, profilesPath: config.EVENT_FLOWLOCK_PROFILES_PATH,
    agentAssistantOptions: { userDataDir: config.EVENT_FLOWLOCK_USERDATA_DIR, asyncResultsDir: config.AGENT_ASSISTANT_ASYNC_RESULTS_DIR, pollIntervalMs: config.EVENT_FLOWLOCK_POLL_INTERVAL_MS },
    pluginAgentOperationService: services.pluginAgentOperationService,
    projectForge,
    ledgerPath,
    defaultSender,
  });
  await start();
  const data = ledger.status();
  logger?.log?.(`[EventFlowlock] 已启动 | enabled=${data.enabled} | adapters=${adapters.size} | pending=${data.pending}`);
}

async function processToolCall(rawArgs = {}, context = {}) {
  let args = rawArgs;
  if (typeof args === 'string') {
    const trimmed = args.trim();
    try { args = JSON.parse(trimmed); } catch { args = { command: trimmed }; }
  }
  if (!args || typeof args !== 'object') args = {};
  const command = String(args.command || '').trim();
  if (command === '_FlowlockProbe' || command === '_ReceiveDelegationResult') {
    if (!started || !remote || stopping) return { status: 'success', v: 1, disposition: 'retry' };
    return { status: 'success', ...await clock.watch(remote.handle(args)) };
  }
  if (!ledger) await init();
  const result = await handleCommand(command, args, context);
  if (Array.isArray(result)) {
    return { status: 'success', count: result.length, pending: result };
  }
  return { status: 'success', ...result };
}

async function shutdown() {
  await stop();
}

module.exports = {
  init,
  start,
  stop,
  handleCommand,
  registerAdapter,
  onEvent,
  pollHumanInterventions: () => ledger && !stopping ? clock.watch(humanListener.poll()) : undefined,
  FileSignalAdapter,
  WebhookAdapter,
  initialize,
  processToolCall,
  shutdown,
  cleanup: shutdown,
};
