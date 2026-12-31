'use strict';
// Host lifecycle and protocol only. Rust owns every database connection and edit.
const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { WorkspaceResolver } = require('./workspace');
const { IndexerClient, resolveDefaultBinaryPath, resolveNativePath } = require('./indexerClient');
const { RustProjectStore } = require('./rustStore');
const { createNativeService } = require('./nativeService');
const sessionBinding = require('./sessionBinding');
const ES = require('./evalSymbol');
const A = require('./args');

const DEFAULT_DB_PATH = path.resolve(__dirname, '../../../AppData/ProjectForge/projectforge.db');
function defaultDatabasePath() {
    if (!process.versions.electron) return DEFAULT_DB_PATH;
    const { app } = require('electron');
    return app.isPackaged
        ? path.join(app.getPath('userData'), 'ProjectForge', 'projectforge.db')
        : DEFAULT_DB_PATH;
}
const events = new EventEmitter();
events.setMaxListeners(50);
let runtime = null;
let queue = Promise.resolve();

// Admit host calls in order; a failed request does not discard later requests.
function enqueue(work) {
    const result = queue.then(work);
    queue = result.then(() => undefined, () => undefined);
    return result;
}

async function closeService(state) {
    state.facade = null;
    state.rootsKey = null;
    if (state.inFlightReads && state.inFlightReads.size) {
        await Promise.allSettled([...state.inFlightReads]);
    }
    state.indexer?.clearDelegate?.();
    if (state.store) {
        await state.store.close({closeClient:true});
        state.store = null;
        state.client = null;
        state.facade = null;
    }
    if (state.configPath) {
        await fs.rm(state.configPath, { force: true });
        state.configPath = null;
    }
}

async function dispose(state) {
    if (!state) return;
    // closeService 可能在原生存储子进程已退出时抛 CONNECTION_LOST。
    // 无论成败都必须把 AST 索引子进程收回，否则 Node 事件循环无法收尾，
    // 整份测试文件会被文件级超时 SIGKILL。
    let closeError = null;
    try {
        await closeService(state);
    } catch (error) {
        closeError = error;
    }
    try {
        await state.indexer.stop();
    } catch (stopError) {
        if (!closeError) closeError = stopError;
    }
    if (closeError) throw closeError;
}

function initialize(options = {}) {
    const previous = runtime;
    const config = options.config || {};
    const logger = options.logger || console;
    const binaryPath = options.serviceBinaryPath || config.PROJECTFORGE_SERVICE_BINARY
        || process.env.PF_SERVICE_BINARY || resolveDefaultBinaryPath();
    const state = {
        initialized: true,
        allowWorkspace: A.bool(config.PROJECTFORGE_MCP_ALLOW_CREATE_WORKSPACE ?? process.env.PROJECTFORGE_MCP_ALLOW_CREATE_WORKSPACE, false),
        bashEnabled: A.bool(config.BASH_ENABLED, false),
        bashExecutable: config.BASH_EXECUTABLE,
        lanes: new Map(),
        queries: new Set(),
        controllers: new Set(),
        inFlightReads: new Set(),
        queryConcurrency: Number(config.QUERY_MAX_CONCURRENCY ?? 4),
        logger,
        dbPath: path.resolve(config.PROJECTFORGE_DB_PATH || options.dbPath || defaultDatabasePath()),
        // CreateProject 回执里提醒要跨轮继续的工作写首页（projectHomeStore.createHint），默认关。
        homeHint: A.bool(config.PROJECTFORGE_HOME_HINT, false),
        binaryPath,
        nodeExecutable: options.nodeExecutable || config.PROJECTFORGE_NODE_EXECUTABLE || process.execPath,
        resolver: new WorkspaceResolver({
            workspaceService: options.services?.workspaceService || options.workspaceService || null,
            extraAllowed: String(config.ALLOWED_DIRECTORIES || '').split(','),
        }),
        hasCustomIndexerBinary: Boolean(
            options.indexerBinaryPath
            && path.resolve(options.indexerBinaryPath) !== path.resolve(binaryPath)
            && !options.serviceClientFactory
        ),
        indexer: new IndexerClient({
            logger,
            binaryPath: options.indexerBinaryPath || binaryPath,
            disabled: !A.bool(config.AST_INDEX_ENABLED, true),
            spawnProcess: options.indexerSpawnProcess,
        }),
        serviceClientFactory: typeof options.serviceClientFactory === 'function' ? options.serviceClientFactory : null,
        maxEditSize: Number(config.MAX_EDIT_FILE_SIZE) || 5 * 1024 * 1024,
        readMaxFiles: Number(config.READ_MAX_FILES) || 20,
        readMaxBytes: Number(config.READ_MAX_TOTAL_BYTES) || 30 * 1024 * 1024,
        store: null,
        client: null,
        facade: null,
        configPath: null,
        rootsKey: null,
        sessionBindings: sessionBinding.createSessionBindingStore(),
    };
    // No database is opened here. Startup happens on the first awaited call,
    // after all requests and shutdown of the previous instance have settled.
    if (!Number.isSafeInteger(state.queryConcurrency) || state.queryConcurrency < 1) throw new Error('QUERY_MAX_CONCURRENCY must be a positive integer');
    stopActive(previous);
    state.previousClosed = enqueue(() => dispose(previous));
    runtime = state;
    return state;
}

function ensureRuntime(options = {}) {
    return runtime || initialize(options);
}

async function ready(state) {
    await state.previousClosed;
    const roots = [...new Set(state.resolver.allowedRoots().map(root => path.resolve(root)))].sort();
    const rootsKey = JSON.stringify(roots);
    if (state.facade && !state.store?.client?.closed && state.rootsKey === rootsKey) return state.facade;
    // Root changes are applied between host calls, never during an admitted edit.
    // Stop the sole owner before starting its replacement against the same DB.
    await closeService(state);
    const candidate = { ...state, inFlightReads: new Set() };
    try {
        await startCandidate(candidate, roots, rootsKey);
        if (state !== runtime) throw new Error('ProjectForge service closed');
        for (const key of ['store','client','configPath','rootsKey','facade']) state[key] = candidate[key];
        return state.facade;
    } catch (error) {
        try { await closeService(candidate); }
        catch (cleanupError) {
            state.store = candidate.store;
            state.configPath = candidate.configPath;
            throw new AggregateError([error, cleanupError], error.message + '; 启动清理失败: ' + cleanupError.message);
        }
        throw error;
    }
}

async function startCandidate(state, roots, rootsKey) {
    if (roots.length) {
        await fs.mkdir(path.dirname(state.dbPath), { recursive: true });
        state.configPath = path.join(path.dirname(state.dbPath), `.service-${crypto.randomUUID()}.json`);
        await fs.writeFile(state.configPath, JSON.stringify({
            version: 1,
            allowedRoots: roots,
            nodeExecutable: state.nodeExecutable,
            validationWorker: resolveNativePath(path.join(__dirname, 'validationWorker.cjs')),
            validationCwd: resolveNativePath(path.resolve(__dirname, '../../..')),
            validationTimeoutMs: 20000,
        }), { flag: 'wx' });
    }
    const customClient = state.serviceClientFactory
        ? state.serviceClientFactory({ dbPath: state.dbPath, configPath: state.configPath, binaryPath: state.binaryPath })
        : undefined;
    state.store = new RustProjectStore({
        dbPath: state.dbPath,
        configPath: state.configPath,
        binaryPath: state.binaryPath,
        ...(customClient ? { client: customClient } : {}),
    });
    state.client = state.store.client;
    await state.store.start();
    const info = await state.store.info();
    if (info.serviceSchemaVersion !== 5) throw new Error('ProjectForge requires the schema 5 native service binary; rebuild before enabling it.');
    if (!state.indexer.disabled && !state.hasCustomIndexerBinary && Array.isArray(state.client?.capabilities) && state.client.capabilities.includes('unifiedIndex')) {
        await state.indexer.setDelegate((method, params, timeoutMs) => {
            const client = state.store?.client || state.client;
            if (!client) return Promise.reject(new Error('ProjectForge service client unavailable'));
            return client.request(method, params, { timeoutMs });
        }, { capabilities: state.client.capabilities });
    } else {
        state.indexer.clearDelegate();
    }
    state.facade = createNativeService({ ...state, sessionBindings: state.sessionBindings });
    state.facade.runtime.events.on('changed', payload => events.emit('changed', payload));
    state.rootsKey = rootsKey;
    return state.facade;
}

function projectLane(state, id, work) {
    const next = (state.lanes.get(id) || Promise.resolve()).then(work);
    const tail = next.then(() => {}, () => {});
    state.lanes.set(id, tail);
    tail.then(() => { if (state.lanes.get(id) === tail) state.lanes.delete(id); });
    return next;
}

function stopActive(state) {
    if (state) for (const controller of state.controllers) controller.abort();
}

function isAbortSignalLike(signal) {
    return Boolean(
        signal
        && typeof signal === 'object'
        && typeof signal.addEventListener === 'function'
        && typeof signal.removeEventListener === 'function'
    );
}

function makeAbortError(reason) {
    if (reason instanceof Error) return reason;
    const err = new Error(typeof reason === 'string' && reason.trim() ? reason.trim() : 'ProjectForge tool call cancelled');
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    return err;
}

function linkAbortSignal(externalSignal) {
    const controller = new AbortController();
    if (!isAbortSignalLike(externalSignal)) {
        return { controller, unlink: () => {} };
    }
    const forward = () => {
        if (!controller.signal.aborted) controller.abort(externalSignal.reason);
    };
    if (externalSignal.aborted) {
        forward();
        return { controller, unlink: () => {} };
    }
    externalSignal.addEventListener('abort', forward, { once: true });
    return {
        controller,
        unlink: () => {
            try { externalSignal.removeEventListener('abort', forward); } catch {}
        },
    };
}

function waitForQuerySlot(state, externalSignal) {
    if (state.queries.size < state.queryConcurrency) return Promise.resolve();
    if (isAbortSignalLike(externalSignal)) {
        if (externalSignal.aborted) return Promise.reject(makeAbortError(externalSignal.reason));
        return new Promise((resolve, reject) => {
            const onAbort = () => reject(makeAbortError(externalSignal.reason));
            externalSignal.addEventListener('abort', onAbort, { once: true });
            Promise.race(state.queries).then(
                () => {
                    externalSignal.removeEventListener('abort', onAbort);
                    resolve();
                },
                (err) => {
                    externalSignal.removeEventListener('abort', onAbort);
                    reject(err);
                }
            );
        });
    }
    return Promise.race(state.queries);
}

const detachedReads = new Set(['query', 'readcode', 'outline', 'findsymbol', 'trace', 'references']);
const cancellableLaneCommands = new Set(['bash', 'evalsymbol']);
function processToolCall(args = {}, executionContext = {}) {
    return dispatchToolCall(args, executionContext).catch(error => {
        throw require('./workAwareness').annotate(error, {phase:'host',outcome:'unknown'});
    });
}
function dispatchToolCall(args = {}, executionContext = {}) {
    const state = ensureRuntime();
    const fields = A.lowerKeys(args);
    let command = A.str(fields, 'command', 'action').toLowerCase();
    const externalSignal = isAbortSignalLike(executionContext?.signal) ? executionContext.signal : null;
    if (externalSignal?.aborted) {
        return Promise.reject(makeAbortError(externalSignal.reason));
    }
    const names = ['maid', 'valet', 'agent'].map(k => fields[k]).filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());
    if (new Set(names).size > 1) return Promise.reject(new Error('ProjectForge 需要唯一署名 maid / valet / agent'));
    const identity = sessionBinding.resolveActorIdentity(args, executionContext);
    const signedCall = executionContext.mcp || executionContext.vcpContext || command === 'createworkspace';
    if (!names.length && signedCall && (executionContext.mcp || command === 'createworkspace' || identity.actorSource !== 'vcpContext')) {
        return Promise.reject(new Error('ProjectForge 需要唯一署名 maid / valet / agent'));
    }
    if (names.length) args = { ...args, maid: names[0] };
    if (command === 'createworkspace') return enqueue(async () => {
        if (!state.allowWorkspace && (executionContext.mcp || !executionContext.vcpContext?.topicId)) throw new Error('外部工作区登记未授权');
        const { workspace, created } = await require('../../../modules/ipc/workspaceHandlers').createWorkspace({ path: fields.path, alias: fields.alias, createDir: A.bool(fields.createdir, false) });
        const details = { command: 'CreateWorkspace', workspace, created, maid: names[0] };
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
    });
    const rawId = A.str(fields, 'projectId', 'project', 'id');
    const capsuleId = A.str(fields, 'capsuleId', 'capsule');
    const admit = async () => {
        if (externalSignal?.aborted) throw makeAbortError(externalSignal.reason);
        if (runtime !== state) throw new Error('ProjectForge service closed');
        const facade = await ready(state).catch(error => {
            throw require('./workAwareness').annotate(error, {phase:'admission',outcome:'not_started'});
        });
        if (externalSignal?.aborted) throw makeAbortError(externalSignal.reason);
        if (runtime !== state) throw new Error('ProjectForge service closed');
        return facade;
    };

    const dispatchResolved = (effectiveArgs, effectiveCommand, effectiveId, autoNotes = []) => {
        const collectedNotes = [...autoNotes];
        const execArgs = effectiveArgs;
        const execCtx = { ...executionContext, _pfAutoNotes: collectedNotes };
        const wrapNotice = res => (collectedNotes.length ? sessionBinding.prependNotice(res, collectedNotes) : res);
        if (!detachedReads.has(effectiveCommand) && !cancellableLaneCommands.has(effectiveCommand)) {
            const run = () => enqueue(async () => wrapNotice(await (await admit()).processToolCall(execArgs, execCtx, externalSignal || undefined)));
            return effectiveId ? projectLane(state, effectiveId, run) : run();
        }
        const run = async () => {
            if (effectiveCommand === 'query') {
                while (state.queries.size >= state.queryConcurrency) {
                    await waitForQuerySlot(state, externalSignal);
                }
            }
            const result = enqueue(async () => {
                const facade = await admit();
                const { controller, unlink } = linkAbortSignal(externalSignal);
                state.controllers.add(controller);
                let task;
                try {
                    task = Promise.resolve().then(() => facade.processToolCall(execArgs, execCtx, controller.signal));
                } catch (syncErr) {
                    state.controllers.delete(controller);
                    unlink();
                    throw syncErr;
                }
                const done = task.then(() => {}, () => {});
                state.inFlightReads.add(done);
                done.then(() => {
                    state.controllers.delete(controller);
                    state.inFlightReads.delete(done);
                    unlink();
                });
                return { task };
            }).then(({ task }) => task);
            if (effectiveCommand === 'query') {
                const done = result.then(() => {}, () => {});
                state.queries.add(done);
                done.then(() => state.queries.delete(done));
            }
            return wrapNotice(await result);
        };
        const isMutatingQuery = effectiveCommand === 'query' && A.isQueryCommitRequested(effectiveArgs);
        const useProjectLane = cancellableLaneCommands.has(effectiveCommand) || isMutatingQuery;
        return useProjectLane && effectiveId ? projectLane(state, effectiveId, run) : run();
    };

    // 已同时拥有 command 和 projectId（或无需预先兜底的命令）时零额外开销直通
    const needsCommandInfer = !command;
    const needsProjectInfer = !rawId && (!command || !sessionBinding.NO_PROJECT_COMMANDS.has(command));
    if (!needsCommandInfer && !needsProjectInfer) {
        return dispatchResolved(args, command, rawId, []);
    }

    // 准入层前置解析：务必在进入 projectLane 之前拿到真实 projectId，避免并发直写脱锁竞态！
    // Serialize inference with startup/disposal. Never await a nested queue entry.
    return enqueue(async () => {
        const facade = await admit();
        const autoNotes = [];
        let effectiveArgs = args;
        let effectiveCommand = command;
        let effectiveId = rawId;
        const capsuleEntry = capsuleId ? facade.runtime?.capsuleStore?.get?.(capsuleId) || null : null;

        if (!effectiveCommand) {
            const inferred = sessionBinding.inferSafeCommand(fields, { capsuleEntry });
            if (inferred) {
                effectiveCommand = inferred.command.toLowerCase();
                effectiveArgs = { ...effectiveArgs, command: inferred.command };
                autoNotes.push(`ℹ️ 已自动推断 command=\`${inferred.command}\`（来源：${inferred.source}）`);
            }
        }

        if (!effectiveId && effectiveCommand && !sessionBinding.NO_PROJECT_COMMANDS.has(effectiveCommand)) {
            const identity = sessionBinding.resolveActorIdentity(effectiveArgs, executionContext);
            const fallback = await state.sessionBindings.resolveMissingProjectId({
                command: effectiveCommand,
                lowerArgs: A.lowerKeys(effectiveArgs),
                identity,
                capsuleEntry,
                store: facade.runtime?.store || null,
                resolver: facade.runtime?.resolver || null,
            }).catch(error => { throw require('./workAwareness').annotate(error, {phase:'project_inference',outcome:'not_started'}); });
            if (fallback.resolved && fallback.projectId) {
                effectiveId = fallback.projectId;
                effectiveArgs = { ...effectiveArgs, projectId: fallback.projectId };
                if (fallback.note) autoNotes.push(fallback.note);
            } else if (!fallback.resolved && !(capsuleId && !capsuleEntry)) {
                // 漏 projectId 且无法确定性兜底（排除已显式传 capsuleId 但胶囊过期/已消费的情形，交下游报精确胶囊状态）：直接转交 facade 强制保留草稿并列候选
                const draftResult = await facade.handleMissingProjectId?.({
                    command: effectiveCommand,
                    rawArgs: effectiveArgs,
                    executionContext,
                    fallback,
                });
                if (draftResult) return draftResult;
            }
        }

        return () => dispatchResolved(effectiveArgs, effectiveCommand, effectiveId, autoNotes);
    }).then(next => typeof next === 'function' ? next() : next);
}

// 工作计划和同工程的其他写操作排在同一队列。
const MUTATING_GUI = new Set(['revertFileChange', 'acceptProject', 'deleteProject', 'updateHome']);

function currentRootsKey(state) {
    const roots = [...new Set(state.resolver.allowedRoots().map(root => path.resolve(root)))].sort();
    return JSON.stringify(roots);
}

const gui = Object.fromEntries([
    'getHome', 'updateHome',
    'listProjects', 'exportReport', 'getProject', 'getTimeline', 'searchHistory',
    'getBatchNodes', 'getBatchNodesBulk', 'getNodeDetail', 'revertFileChange',
    'acceptProject', 'deleteProject', 'getNodeDiffSymbols', 'scanWriteImpact',
].map(name => [name, (...args) => {
    const state = ensureRuntime();
    if (!MUTATING_GUI.has(name) && state.facade && !state.store?.client?.closed && state.rootsKey === currentRootsKey(state)) {
        if (!state.inFlightReads) state.inFlightReads = new Set();
        const facade = state.facade;
        const task = Promise.resolve().then(() => facade.gui[name](...args));
        const settled = task.then(() => undefined, () => undefined);
        state.inFlightReads.add(settled);
        settled.then(() => state.inFlightReads.delete(settled));
        return task;
    }
    const run = () => enqueue(async () => {
        if (runtime !== state) throw new Error('ProjectForge service closed');
        return (await ready(state)).gui[name](...args);
    });
    return MUTATING_GUI.has(name) ? projectLane(state, name === 'revertFileChange' ? args[0]?.projectId : args[0], run) : run();
}]));

function cleanup() {
    const state = runtime;
    runtime = null;
    stopActive(state);
    return enqueue(async () => {
        try { require('./queryRunner').disposeWarmWorker?.(); } catch { /* optional */ }
        try { require('./linkGraph').defaultGraphCache?.clear?.(); } catch { /* optional */ }
        try { require('./writeImpact').clearWriteImpactCooldowns?.(); } catch { /* optional */ }
        state?.sessionBindings?.clear?.();
        await dispose(state);
        await ES.cleanup();
    });
}

function astIgnoreDirs() {
    const { DEFAULT_IGNORED_DIRS } = require('../../../modules/services/workspaceIndex');
    return [...DEFAULT_IGNORED_DIRS];
}

/**
 * 对话请求用：话题主工作的首页。只在 Forge 已经启动时读，不为普通对话启动 Forge；出错返回 null，不影响请求。
 */
async function topicHome(topicId) {
    const state = runtime;
    if (!state || typeof topicId !== 'string' || !topicId || topicId === 'default') return null;
    try {
        // 原生服务已在运行时连同未完成待办一起读；否则只读首页文件，不为此启动服务。
        if (state.facade) {
            const task = state.facade.gui.topicHome(topicId);
            state.inFlightReads.add(task);
            try { return await task; } finally { state.inFlightReads.delete(task); }
        }
        const homes = require('./projectHomeStore');
        const main = homes.readMain(state.dbPath, topicId);
        const content = main ? homes.readHome(state.dbPath, main.projectId) : '';
        return content.trim() ? { projectId: main.projectId, name: '', content, todos: [] } : null;
    } catch {
        return null;
    }
}

module.exports = {
    initialize, ensureRuntime, processToolCall, cleanup, gui, events, topicHome,
    _test: { resetForTests: cleanup, getRuntime: () => runtime, astIgnoreDirs },
};
