'use strict';

const { ProjectEventLedger: EventLedger, evaluateOrphanHandoff } = require('./orphanHandoffDetector');
const { AgentAssistantAdapter } = require('./adapters/agentAssistantAdapter');
const { TopicSponsorAdapter } = require('./adapters/topicSponsorAdapter');
const { ProjectForgeAdapter } = require('./adapters/projectForgeAdapter');
const { WakeupDispatcher } = require('./dispatcher');
const { FileSignalAdapter } = require('./adapters/fileSignalAdapter');
const { TaskScheduler, TASK_STATUSES } = require('./taskScheduler');
const { SmartRouter } = require('./smartRouter');
const { WebhookAdapter } = require('./adapters/webhookAdapter');
const { callBackendTool } = require('./vcpToolBridgeClient');

let ledger = null;
const adapters = new Set();
const eventHandlers = new Set();
const adapterUnsubscribes = new Map();
let dispatcher = null;
let taskScheduler = null;
let smartRouter = null;
let humanListener = null;
let aaAdapter = null;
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

async function resolveWakeSender(context = {}, topicId = '', options = {}) {
  const fs = require('node:fs/promises');
  const path = require('node:path');
  const appData = options.appDataDir || path.resolve(__dirname, '../../../AppData');
  const eventId = context?.event?.delegationId || context?.event?.id;
  const entry = context?.entry || (eventId && ledger?.snapshot().entries.find(item => item.id === eventId));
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
async function publish(event) {
  for (const handler of eventHandlers) {
    try { Promise.resolve(handler(event)).catch(() => {}); } catch { /* isolate subscribers */ }
  }
  if (ledger?.snapshot().enabled !== true) return;
  const delegationId = String(event.delegationId || event.id || '');
  const entry = ledger.snapshot().entries.find(item => item.id === delegationId);
  const taskId = taskScheduler?.delegations.get(delegationId) || entry?.taskId;
  const task = taskScheduler?.tasks.get(taskId);
  const source = String(event.source || event.plugin || entry?.source || '').toLowerCase();
  const fromAssistant = source === 'agentassistant' || delegationId.startsWith('aa-delegation-') || Boolean(task && event.delegationId && !event.source && !event.plugin);
  if (fromAssistant && smartRouter?.routingMode === 'jev' && task &&
      ![TASK_STATUSES.CLOSED, TASK_STATUSES.FUSED].includes(task.status) &&
      ['completed', 'worker_completed', 'failed', 'timeout'].includes(event.status)) {
    const claimed = await ledger._mutate(() => {
      const current = ledger.data.entries.find(item => item.id === delegationId);
      if (current?.routerHandled) return false;
      if (current) Object.assign(current, { routerHandled: true, routerHandledAt: Date.now() });
      return true;
    });
    if (!claimed) return { accepted: false, reason: 'router_already_handled' };
    const payload = event.payload ?? entry?.payload ?? '';
    const receiptText = typeof payload === 'string' ? payload : JSON.stringify(payload);
    try {
      return await smartRouter.handleReceipt(task.taskId, receiptText, {
        delegationId, stepSeq: (Number(task.stepSeq) || 0) + 1,
        receiptId: event.eventId || `evt-${delegationId}-${Date.now()}`,
        fromAgent: event.workerAgent || event.agentName || task.agent,
        timeout: event.status === 'timeout', error: event.status === 'failed' ? (event.payload || 'worker_failed') : null
      });
    } finally { await taskScheduler.persist(); }
  }
  // Old routed receipts must never fall back to direct coordinator wake after rebind.
  if (smartRouter?.routingMode === 'jev' && entry?.routerHandled) return;
  return dispatcher?.handleEvent(event);
}
function onEvent(handler) {
  if (typeof handler !== 'function') throw new TypeError('handler must be a function');
  eventHandlers.add(handler);
  return () => eventHandlers.delete(handler);
}

async function init(options = {}) {
  await stop();
  adapters.clear();
  lastBootRecovery = null;
  ledger = options.ledger || new EventLedger({ filePath: options.ledgerPath || process.env.EVENT_FLOWLOCK_LEDGER_PATH });
  await ledger.load();
  taskScheduler = new TaskScheduler({ ...(options.taskSchedulerOptions || {}), persistence: ledger });
  await taskScheduler.restore();
  const ops = options.pluginAgentOperationService || options.services?.pluginAgentOperationService;
  const enqueue = async ({ task, agent }) => {
    if (!options.dispatchAgent && smartRouter?.routingMode === 'rules') return { toAgent: agent };
    const prompt = [
      `请继续执行任务目标：${task.context?.taskGoal || task.context?.goal || '按交接摘要完成当前工作。'}`,
      `工作目录：${task.workDir || '(未指定)'}`,
      `验证命令：${task.context?.testCommand || '(未指定)'}`,
      ...(task.context?.humanIntervention ? [`人类最新指令：${task.context.humanIntervention.text || ''}`] : []),
      ...(task.context?.history?.length ? [`上一跳交卷与现场信息：${JSON.stringify(task.context.history.at(-1))}`] : []),
      '请直接完成工作并以自然语言汇报结果；不要输出格式化状态牌。'
    ].join('\n');
    const payload = { agent_name: agent, prompt, task_delegation: true, maid: defaultSenderName || 'EventFlowlock', ...(task.context?.injectTools ? { inject_tools: task.context.injectTools } : {}) };
    const dispatchAgent = options.dispatchAgent || (value => callBackendTool('AgentAssistant', value, options.bridgeConfig));
    const res = await dispatchAgent(payload);
    if (!res || res.status === 'error' || res.isError) throw new Error(res?.message || res?.error || 'AgentAssistant dispatch failed');
    const body = typeof res === 'string' ? res : typeof res.content?.[0]?.text === 'string' ? res.content[0].text : JSON.stringify(res);
    const newDelegationId = String(res.delegationId || res.id || body.match(/aa-delegation-[a-z0-9-]+/i)?.[0] || '').trim();
    if (!/^aa-delegation-[a-z0-9-]+$/i.test(newDelegationId)) throw new Error('AgentAssistant dispatch returned no valid delegationId');
    await taskScheduler.rebindDelegation(task.taskId, newDelegationId, { agent });
    await ledger.upsert({ id: newDelegationId, status: 'pending', source: 'AgentAssistant', taskId: task.taskId, topicId: task.topicId || task.context?.topicId || null, workerAgent: agent, coordinatorAgent: task.coordinatorAgent || task.context?.coordinatorAgent || null });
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
    }, { topicSponsorReplyPolicy: { enabled: true, prompt: message, ...(sender.sender_id ? { wakeTargetAgentId: sender.sender_id } : {}) } });
    if (result?.status === 'error' || result?.isError) throw new Error('Host wakeTopic failed');
    return result;
  };
  notifyUserFn = options.notifyUser || (async notice => {
    if (!ops?.processToolCall) return undefined;
    const result = await ops.processToolCall('AgentMessage', { title: notice.title, message: notice.message, Maid: 'EventFlowlock' });
    if (result === false || result?.isError || result?.status === 'error') throw new Error('Host notification failed');
  });
  const notifyAndWake = async ({ title, message, task, coordinatorAgent }) => {
    if (typeof notifyUserFn === 'function') {
      try { await notifyUserFn({ title, message }); } catch { /* isolate notification failure from topic wake */ }
    }
    const topicId = task?.topicId || task?.context?.topicId;
    if (topicId) {
      try {
        const agent = coordinatorAgent || task?.context?.coordinatorAgent || null;
        await wakeTopic(topicId, `${title}\n${message}`, {
          event: {
            id: task?.delegationId,
            delegationId: task?.delegationId,
            agentName: agent,
            coordinatorAgent: agent,
            senderName: task?.context?.senderName || null
          }
        });
      } catch { /* isolate wake failure so notification & fusion never abort */ }
    }
  };
  smartRouter = new SmartRouter({
    scheduler: taskScheduler,
    enqueue,
    wakeCoordinator: notice => notifyAndWake({ title: '[EventFlowlock 熔断接管]', message: `任务 ${notice.taskId} 需人工接管：${notice.reason}`, task: notice.task, coordinatorAgent: notice.coordinatorAgent }),
    notifyAcceptance: notice => notifyAndWake({ title: '[EventFlowlock 待最终验收]', message: `任务 ${notice.taskId} 已通过审查，等待最终验收。`, task: notice.task }),
    blackbox: options.blackbox || (options.blackboxDirectory ? new (require('./rsiBlackbox').RsiBlackbox)({ directory: options.blackboxDirectory }) : undefined),
    jev: options.jev, realitySensor: options.realitySensor, routingMode: options.routingMode
  });
  const HumanInterventionListener = require('./adapters/humanInterventionListener').HumanInterventionListener;
  humanListener = new HumanInterventionListener({ ledger, taskScheduler, smartRouter, ...(options.humanListenerOptions || {}) });
  humanListener.start();
  const takeoverTopic = options.takeoverTopic !== undefined
    ? options.takeoverTopic
    : (ops?.processToolCall ? async ({ id, topicId, event, entry, message }) => {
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
        }, { requestId: `ef-takeover-${id}` });
        if (dispatched && dispatched.status !== 'error' && !dispatched.isError) return dispatched;
      } catch (error) {
        if (/^(?:_Group_|group_topic_)/i.test(topicId)) throw error;
        // Non-group topic fallback only; group identity was already validated above.
      }
      if (/^(?:_Group_|group_topic_)/i.test(topicId)) throw new Error('Host group bypass ReplyToTopic failed; refusing identity-unsafe CreateTopic fallback');
      const created = await ops.processToolCall('TopicSponsor', {
        command: 'CreateTopic',
        maid: targetAgent,
        topic_name: topicName,
        initial_message: message,
      });
      if (!created || created.status === 'error' || created.isError) throw new Error('Host bypass CreateTopic failed');
      return created;
    } : null);

  const postForumTicket = options.postForumTicket !== undefined
    ? options.postForumTicket
    : (ops?.processToolCall ? async ticket => {
      const result = await ops.processToolCall('VCPForum', {
        command: 'CreatePost',
        board: ticket.board || '故障与巡航工单',
        title: ticket.title,
        content: ticket.content,
        maid: defaultSenderName || 'Nova',
      });
      if (result === false || result?.isError || result?.status === 'error') throw new Error('Host forum ticket failed');
      return result;
    } : undefined);

  dispatcher = new WakeupDispatcher({
    ledger,
    wakeTopic,
    takeoverTopic,
    isTopicBusy: options.isTopicBusy || (ops?.isTopicBusy && ops.isTopicBusy.bind(ops)),
    notifyUser: notifyUserFn,
    postForumTicket,
    leaseTtlMs: options.leaseTtlMs,
    backoffBaseMs: options.backoffBaseMs,
    backoffMaxMs: options.backoffMaxMs,
    maxDeferMs: options.maxDeferMs,
    maxDeferredQueue: options.maxDeferredQueue,
  });
  dispatcher.resume();
  aaAdapter = options.agentAssistantAdapter || new AgentAssistantAdapter({ ledger, ...options.agentAssistantOptions });
  registerAdapter(aaAdapter);
  const topicOptions = options.topicSponsorOptions || options.topicSponsor || {};
  registerAdapter(options.topicSponsorAdapter || new TopicSponsorAdapter({ ledger, ...(options.topicSponsor || {}), ...topicOptions }));
  const forgeInput = options.projectForge;
  const forgeOptions = { notifyUser: notifyUserFn, ...options.projectForgeOptions };
  const projectForgeAdapter = forgeInput?.events
    ? new ProjectForgeAdapter({ ledger, projectForge: forgeInput, ...forgeOptions })
    : new ProjectForgeAdapter({ ledger, ...(forgeInput || {}), ...forgeOptions });
  registerAdapter(options.projectForgeAdapter || projectForgeAdapter);
  const fileInput = options.fileSignalAdapter || options.fileSignalOptions || options.fileSignal;
  if (fileInput) registerAdapter(fileInput.onEvent ? fileInput : new FileSignalAdapter({ ledger, ...(fileInput === true ? {} : fileInput) }));
  const webhookInput = options.webhookAdapter || options.webhookOptions || options.webhook;
  if (webhookInput) registerAdapter(webhookInput.onEvent ? webhookInput : new WebhookAdapter({ ledger, ...(webhookInput === true ? {} : webhookInput) }));
}
// Only broadcasts for actual recovery types (bak_restored / corrupt_rebuilt / boot_interrupted);
// fresh ENOENT ledger initialization is explicitly excluded to keep clean installs silent.
async function broadcastRecoveryIfNeeded() {
  const rec = ledger?.lastRecovery;
  if (!rec || rec.broadcasted) return;
  const snap = ledger.snapshot();
  const pendingCount = snap.entries.filter(item => item.status === 'pending').length;
  const interruptedCount = snap.entries.filter(item => item.status === 'interrupted').length;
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
async function start() {
  if (!ledger) await init();
  dispatcher?.resume();
  for (const adapter of adapters) {
    subscribeAdapter(adapter);
    await adapter.start?.();
  }
  await broadcastRecoveryIfNeeded();
}
async function stop() {
  await humanListener?.stop?.();
  dispatcher?.stop();
  for (const unsubscribe of adapterUnsubscribes.values()) unsubscribe?.();
  adapterUnsubscribes.clear();
  await Promise.all([...adapters].map(adapter => adapter.stop?.()));
}
function subscribeAdapter(adapter) {
  if (adapterUnsubscribes.has(adapter) || typeof adapter.onEvent !== 'function') return;
  let subscribed = true;
  const unsubscribe = adapter.onEvent(event => subscribed ? Promise.resolve(publish(event)).catch(() => {}) : undefined);
  adapterUnsubscribes.set(adapter, () => { subscribed = false; if (typeof unsubscribe === 'function') unsubscribe(); });
}
function registerAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') throw new TypeError('adapter must be an object');
  adapters.add(adapter);
  subscribeAdapter(adapter);
  return () => {
    adapterUnsubscribes.get(adapter)?.();
    adapterUnsubscribes.delete(adapter);
    return adapters.delete(adapter);
  };
}
async function handleCommand(command, args = {}) {
  if (!ledger) await init();
  switch (String(command || '').toLowerCase()) {
    case 'status': {
      const data = ledger.snapshot();
      const stats = dispatcher?.getStats?.() || { busyDeferred: 0 };
      return {
        enabled: data.enabled,
        shadowMode: data.shadowMode === true,
        routingMode: smartRouter?.routingMode || 'jev',
        total: data.entries.length,
        pending: data.entries.filter(item => item.status === 'pending').length,
        reviewPending: data.entries.filter(item => item.status === 'review_pending' || item.status === 'worker_completed').length,
        delivered: data.entries.filter(item => item.status === 'delivered').length,
        interrupted: data.entries.filter(item => item.status === 'interrupted').length,
        deferredExpired: data.entries.filter(item => item.status === 'deferred_expired').length,
        tombstones: Object.keys(data.tombstones || {}).length,
        busyDeferred: stats.busyDeferred,
        adapters: adapters.size,
        taskStats: taskScheduler?.stats?.() || { queued: 0, running: 0, pendingFinalAcceptance: 0, fused: 0, closed: 0, total: 0 },
        lastRecovery: lastBootRecovery ? structuredClone(lastBootRecovery) : null,
      };
    }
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
      const project = await ledger._mutate(() => {
        ledger.data.projects ||= Object.create(null);
        const previous = Object.hasOwn(ledger.data.projects, projectId) ? ledger.data.projects[projectId] : {};
        let meta = { ...previous, waitState };
        if (args.topicId !== undefined) meta.topicId = String(args.topicId).trim();
        if (args.agentName !== undefined) meta.agentName = String(args.agentName).trim();
        if (waitState === 'WAIT_HUMAN') meta = evaluateOrphanHandoff({ status: 'active', pendingCount: 0 }, meta, Date.now()).nextMeta;
        ledger.data.projects[projectId] = meta;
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
      const entry = await ledger.upsert(entryInput);
      let taskId = String(args.taskId || args.task_id || '').trim();
      const hasSchedulingMetadata = ['workDir', 'work_dir', 'targetFiles', 'target_files', 'priority', 'seatLimit', 'seat_limit', 'pipeline', 'taskGoal', 'goal', 'objective', 'availableSeats', 'seats', 'injectTools', 'inject_tools', 'testCommand', 'maxRounds'].some(key => Object.hasOwn(args, key));
      if (!taskId && hasSchedulingMetadata) taskId = undefined;
      if (taskId || hasSchedulingMetadata) {
        let requestedTask = taskScheduler.tasks.get(taskId);
        const terminalTask = requestedTask && (requestedTask.voided === true || [TASK_STATUSES.CLOSED, TASK_STATUSES.FUSED].includes(requestedTask.status) || taskScheduler.voidedTaskIds.has(taskId));
        if (terminalTask && (args.strictTaskId === true || args.strictTaskId === 'true')) throw new Error(`Cannot reuse voided or terminal TaskID: ${taskId}`);
        if (terminalTask) taskId = undefined;
        let task = taskId ? taskScheduler.tasks.get(taskId) : null;
        const taskContext = { senderName, coordinatorAgent, workerAgent, history: parseJsonArrayParam(args.history ?? args.opinions) || [] };
        const taskGoal = args.taskGoal ?? args.goal ?? args.objective;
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
        const isNewTask = !task;
        if (!task) task = taskScheduler.create({ taskId, delegationId: id, agent: workerAgent || coordinatorAgent || 'unknown', context: taskContext, workDir: args.workDir || args.work_dir || '', targetFiles, priority: args.priority, seatLimit: args.seatLimit || args.seat_limit, pipeline, maxRounds: args.maxRounds ?? 5 });
        await taskScheduler.persist();
        if (isNewTask) await humanListener?.fastForwardTopic?.(taskTopicId);
        entry.taskId = task.taskId;
        await ledger.upsert({ ...entry, taskId: task.taskId });
      }
      if (projectId) await ledger._mutate(() => {
        ledger.data.projects ||= Object.create(null);
        const previous = Object.hasOwn(ledger.data.projects, projectId) ? ledger.data.projects[projectId] : {};
        ledger.data.projects[projectId] = { ...previous, topicId, agentName: agentName || previous.agentName || null };
      });
      return { tracked: true, entry };
    }
    case 'untrack': {
      const id = String(args.id || args.delegationId || args.delegation_id || args.task_id || args.projectId || args.project_id || '').trim();
      if (!id) throw new TypeError('Untrack requires id (or delegationId / projectId)');
      const reason = args.reason ? String(args.reason) : 'untracked by caller';
      const entry = await ledger.markStatus(id, 'cancelled', { lastError: reason });
      const taskId = taskScheduler.delegations.get(id) || (taskScheduler.tasks.has(id) ? id : null);
      if (taskId) { taskScheduler.cancel(taskId); await taskScheduler.persist(); }
      if (!entry) return { untracked: false, id, reason: 'not_found' };
      return { untracked: true, entry };
    }
    case 'markdelivered': {
      const id = String(args.id || args.delegationId || args.delegation_id || args.task_id || args.projectId || args.project_id || '').trim();
      if (!id) throw new TypeError('MarkDelivered requires id (or delegationId / projectId)');
      const deliveredBy = String(args.deliveredBy || args.delivered_by || args.maid || '').trim() || null;
      const note = args.note !== undefined ? String(args.note) : null;
      const force = args.force === true || args.force === 'true';
      const entry = await ledger.markDelivered(id, { deliveredBy, note, force });
      const taskId = taskScheduler.delegations.get(id) || (taskScheduler.tasks.has(id) ? id : null);
      if (taskId) { taskScheduler.cancel(taskId, TASK_STATUSES.CLOSED); await taskScheduler.persist(); }
      if (!entry) return { delivered: false, id, reason: 'not_found' };
      return { delivered: true, entry };
    }
    case 'routerreceipt': {
      const taskId = String(args.taskId || args.task_id || '');
      const task = taskScheduler.tasks.get(taskId);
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
      const routed = await smartRouter.handleReceipt(taskId, args.text || args.receipt || '', { fromAgent: args.fromAgent || args.from_agent, delegationId, stepSeq, receiptId, timeout: args.timeout === true, error: args.error ? new Error(String(args.error)) : null });
      if (routed?.status === TASK_STATUSES.FUSED) return routed;
      if (routed?.reason) return routed;
      return { ...routed, toAgent: routed?.toAgent || task.agent };

    }
    case 'setroutingmode': return { routingMode: smartRouter.setRoutingMode(String(args.routingMode || args.routing_mode || '')) };
    case 'handleuserreply': return smartRouter.handleUserReply(args.text || args.reply || '', { topicId: args.topicId || args.topic_id || null });
    case 'handlehumanintervention': return smartRouter.handleHumanIntervention(args.text || args.reply || '', { topicId: args.topicId || args.topic_id || null });
    case 'accepttask': return smartRouter.acceptTask(String(args.taskId || args.task_id || ''), { finalOutcome: args.finalOutcome || args.final_outcome || 'accepted' });
    case 'setshadowmode': {
      const data = ledger.snapshot();
      let shadowMode = !data.shadowMode;
      if (typeof args.enabled === 'boolean') shadowMode = args.enabled;
      else if (args.enabled === 'true') shadowMode = true;
      else if (args.enabled === 'false') shadowMode = false;
      await ledger.setShadowMode(shadowMode);
      return { shadowMode };
    }
    case 'shadowreport': {
      const data = ledger.snapshot();
      return {
        shadowMode: data.shadowMode === true,
        adapterEvents: aaAdapter?.getShadowLog?.() || [],
        dispatcherEvents: dispatcher?.getShadowLog?.() || [],
      };
    }
    case 'archiveterminals': {
      const maxTerminalEntries = args.maxTerminalEntries !== undefined ? Number(args.maxTerminalEntries) : 100;
      return ledger.archiveTerminalEntries({ maxTerminalEntries });
    }
    case 'toggleglobal': {
      const data = ledger.snapshot();
      let enabled = !data.enabled;
      if (typeof args.enabled === 'boolean') enabled = args.enabled;
      else if (args.enabled === 'true') enabled = true;
      else if (args.enabled === 'false') enabled = false;
      await ledger.setEnabled(enabled);
      if (enabled) dispatcher?.resume();
      return { enabled };
    }
    default: throw new Error(`Unknown EventFlowlock command: ${command}`);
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
    services,
    pluginAgentOperationService: services.pluginAgentOperationService,
    projectForge,
    ledgerPath,
    defaultSender,
  });
  await start();
  const data = ledger.snapshot();
  logger?.log?.(`[EventFlowlock] 已启动 | enabled=${data.enabled} | adapters=${adapters.size} | pending=${data.entries.filter(i => i.status === 'pending').length}`);
}

async function processToolCall(rawArgs = {}) {
  let args = rawArgs;
  if (typeof args === 'string') {
    const trimmed = args.trim();
    try { args = JSON.parse(trimmed); } catch { args = { command: trimmed }; }
  }
  if (!args || typeof args !== 'object') args = {};
  if (!ledger) await init();
  const command = String(args.command || '').trim();
  const result = await handleCommand(command, args);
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
  pollHumanInterventions: () => humanListener?.poll(),
  FileSignalAdapter,
  WebhookAdapter,
  initialize,
  processToolCall,
  shutdown,
  cleanup: shutdown,
};
