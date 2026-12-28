'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const readline = require('readline');
const EventEmitter = require('events');

const { ChatDataServiceClient, ChatDataServiceError } = require('./client');

const PROTOCOL_VERSION = 3;
const SCHEMA_VERSION = 3;
// 本应用要用到的聊天核心能力；核心在就绪握手的 capabilities 里列出它会的（rust_chat_data_service/src/core/mod.rs）。
// 少一项就不算就绪：协议号相同的旧程序会收下命令却不照做（比如不认 stop 的 round，迟到的停止就停错一轮）。
const REQUIRED_CAPABILITIES = Object.freeze([
    'view', 'view.origin', 'withdraw.returned', 'group.pin', 'attachments', 'attachments.text', 'stop.reply', 'stop.round', 'materials.ask', 'submit.receipt', 'submit.unlessSent', 'history.expect',
]);

// 重启间隔：1 秒起每次翻倍，封顶 30 秒；稳定运行一分钟后从头算。
const RESTART_BASE_MS = 1000;
const RESTART_CAP_MS = 30_000;
const STABLE_MS = 60_000;

// 窗口上那一行说明。聊天离不开这个服务，停着的时候必须有人看得见原因。
function describeState(status, code) {
    if (status === 'ready') return '';
    if (status === 'starting') return '聊天核心正在启动';
    if (status === 'restarting') return '聊天核心未运行，正在重新启动';
    if (status === 'stopped') return '聊天核心已停止';
    if (code === 'CORE_INCOMPATIBLE') {
        return '聊天核心程序缺少本应用需要的功能（版本过旧），无法启动。请重新构建或更新聊天核心程序，然后重试。';
    }
    if (code === 'PROTOCOL_MISMATCH' || code === 'SCHEMA_MISMATCH' || code === 'CDS_ARCHIVE_UNSUPPORTED') {
        return '聊天核心程序与本应用的版本不一致，无法启动。请重新构建或更新聊天核心程序，然后重试。';
    }
    if (code === 'BINARY_NOT_FOUND') return '未找到聊天核心程序，无法启动。请重新构建或重新安装，然后重试。';
    if (code === 'UNSUPPORTED_PLATFORM' || code === 'UNSUPPORTED_ARCHITECTURE') return '聊天核心不支持当前系统，无法启动。';
    if (code === 'RECOVERY_TIMEOUT') return '聊天数据库恢复超时，聊天核心未能启动。请检查磁盘后重试。';
    return `聊天核心无法启动（${code || 'UNKNOWN'}）。请排除故障后重试。`;
}

/**
 * 聊天核心（VCP-CDS）进程的看护。这个服务是必需的：
 * - 可重试的故障（崩溃、启动超时）一直重启下去，间隔按指数退避、封顶，不会悄悄放弃；
 * - 重启必然复现的故障（程序版本不符、找不到程序、数据库恢复超时）停下并写明原因，等用户 retry()；
 * - 现状随 'state' 事件给出：{ status, code, message, attempt, retryAt }，
 *   status 为 starting | ready | restarting | blocked | stopped。
 */
class ChatDataServiceLifecycle extends EventEmitter {
    constructor(options = {}) {
        super();
        this.appDataPath = options.appDataPath;
        this.binaryPath = options.binaryPath || resolveDefaultBinaryPath();
        this.requireTopicArchive = options.requireTopicArchive === true;
        this.notifyEnabled = options.notifyEnabled !== false;
        this.tantivyEnabled = options.tantivyEnabled !== false;
        this.startupTimeoutMs = options.startupTimeoutMs || 30_000;
        this.recoveryTimeoutMs = options.recoveryTimeoutMs || 180_000;
        this.restartBaseMs = options.restartBaseMs || RESTART_BASE_MS;
        this.restartCapMs = options.restartCapMs || RESTART_CAP_MS;
        this.stableMs = options.stableMs || STABLE_MS;
        this.spawn = options.spawn || spawn;
        this.logger = options.logger || console;

        this.process = null;
        this.client = null;
        this.handshake = null;
        this.startPromise = null;
        this.stopPromise = null;
        this.restartTimer = null;
        this.stabilityTimer = null;
        this.restartAttempts = 0;
        this.stopping = false;
        this.stopped = false;
        // 重启必然复现的失败原因（错误码）；非 null 时不再自动重启，等 retry()。
        this.blocked = null;
        // 最近一次启动失败的原因；用于区分瞬态故障（重启有意义）与确定性失败（retryable=false）。
        this.lastStartError = null;
        this.state = { status: 'starting', code: null, message: describeState('starting'), attempt: 0, retryAt: null };
    }

    get isReady() {
        return Boolean(this.client && this.process && !this.process.killed);
    }

    _setState(status, { code = null, retryAt = null } = {}) {
        const next = { status, code, message: describeState(status, code), attempt: this.restartAttempts, retryAt };
        const before = this.state;
        this.state = next;
        if (before.status === next.status && before.code === next.code && before.retryAt === next.retryAt) return;
        this.emit('state', next);
    }

    /**
     * 取得可用的客户端。已就绪直接返回；正在启动的等同一次启动；
     * 在等下一次重启、或已停在不可重试的故障上时立即以上次的原因失败，不会绕过退避另起进程。
     */
    async start() {
        if (this.stopped) return null;
        if (this.client) return this.client;
        if (this.startPromise) return this.startPromise;
        if (this.blocked || this.restartTimer) {
            throw this.lastStartError || new ChatDataServiceError('VCP-CDS is not running.', { code: 'NOT_RUNNING' });
        }
        return this._attempt();
    }

    /** 用户排除故障后重试：解除停止状态，退避从头算，马上启动一次。 */
    retry() {
        if (this.stopped || this.client || this.startPromise) return this.start();
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        this.blocked = null;
        this.restartAttempts = 0;
        return this._attempt();
    }

    async _attempt() {
        this.stopping = false;
        this._setState(this.restartAttempts ? 'restarting' : 'starting');
        this.startPromise = this._launch();
        try {
            this.client = await this.startPromise;
            this.lastStartError = null;
            this._scheduleStabilityReset();
            this._setState('ready');
            this.emit('ready', this.handshake);
            return this.client;
        } catch (error) {
            this.lastStartError = error;
            this._failed(error);
            throw error;
        } finally {
            this.startPromise = null;
        }
    }

    async _launch() {
        if (!this.appDataPath) {
            throw new ChatDataServiceError('Missing AppData path for VCP-CDS.', {
                code: 'INVALID_CONFIGURATION', retryable: false
            });
        }
        if (!fs.existsSync(this.binaryPath)) {
            throw new ChatDataServiceError(
                `VCP-CDS binary was not found at ${this.binaryPath}.`,
                { code: 'BINARY_NOT_FOUND', retryable: false }
            );
        }
        return this._spawnAndWaitForReady();
    }

    /** 一次启动失败或运行中退出之后：不可重试的停下并说明，其余的排下一次重启。 */
    _failed(error) {
        if (this.stopping || this.stopped) return;
        if (error?.retryable === false) {
            const code = error.code || 'UNKNOWN';
            this.blocked = code;
            this.logger.error?.(`[VCP-CDS] 启动失败且重启无法恢复（${code}）：${describeState('blocked', code)}`);
            this._setState('blocked', { code });
            return;
        }
        this._scheduleRestart(error?.code || null);
    }

    async _spawnAndWaitForReady() {
        return new Promise((resolve, reject) => {
            let settled = false;
            let handshakeReceived = false;
            let healthPending = false;
            let recoveryStarted = false;
            let stage = 'spawn';
            const startedAt = Date.now();
            const args = [
                '--app-data', this.appDataPath,
                '--port', '0',
                '--notify-enabled', String(this.notifyEnabled),
                '--tantivy-enabled', String(this.tantivyEnabled)
            ];
            if (this.requireTopicArchive) args.push('--require-topic-archive-v1');
            const child = this.spawn(this.binaryPath, args, {
                cwd: path.dirname(this.binaryPath),
                windowsHide: true,
                env: { ...process.env, VCP_CDS_STARTUP_PROGRESS: '1' },
                stdio: ['ignore', 'pipe', 'pipe']
            });
            this.process = child;
            let timeout;
            const fail = (error, kill = true) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                // Persist before kill: exit may run before start()'s catch.
                this.lastStartError = error;
                if (kill) child.kill();
                reject(error);
            };
            const armTimeout = (duration, recovering) => {
                clearTimeout(timeout);
                timeout = setTimeout(() => {
                    fail(new ChatDataServiceError(
                        `VCP-CDS ${recovering ? 'recovery' : 'startup'} timed out at ${stage} after ${Date.now() - startedAt}ms.`,
                        {
                            code: recovering ? 'RECOVERY_TIMEOUT' : 'STARTUP_TIMEOUT',
                            retryable: !recovering
                        }
                    ));
                }, duration);
            };
            armTimeout(this.startupTimeoutMs, false);
            const stages = new Set([
                'database_open', 'integrity_check', 'integrity_complete',
                'database_ready', 'watcher_start', 'watcher_ready'
            ]);
            const stdout = readline.createInterface({ input: child.stdout });
            stdout.on('line', async line => {
                if (settled || healthPending || !line.trim()) return;
                try {
                    const frame = JSON.parse(line);
                    if (frame?.type === 'startup_progress') {
                        if (frame.protocolVersion !== PROTOCOL_VERSION || !stages.has(frame.stage)) {
                            throw new ChatDataServiceError('Invalid VCP-CDS startup progress.', {
                                code: 'INVALID_HANDSHAKE', retryable: false
                            });
                        }
                        // Only the first database_open grants a recovery budget.
                        // Repeated progress cannot extend this absolute deadline.
                        if (!recoveryStarted && frame.stage !== 'database_open') {
                            throw new ChatDataServiceError('VCP-CDS startup progress is out of order.', {
                                code: 'INVALID_HANDSHAKE', retryable: false
                            });
                        }
                        if (!recoveryStarted) {
                            recoveryStarted = true;
                            armTimeout(this.recoveryTimeoutMs, true);
                        }
                        stage = frame.stage;
                        const progress = { stage, elapsedMs: Date.now() - startedAt };
                        this.logger.info?.(`[VCP-CDS] startup stage=${stage} elapsedMs=${progress.elapsedMs}`);
                        this.emit('startup-progress', progress);
                        return;
                    }
                    validateHandshake(frame);
                    if (this.requireTopicArchive && frame.topicArchiveV1 !== true) {
                        throw new ChatDataServiceError('VCP-CDS does not support topic archive reconciliation.', {
                            code: 'CDS_ARCHIVE_UNSUPPORTED', retryable: false
                        });
                    }
                    healthPending = true;
                    stage = 'health';
                    const client = new ChatDataServiceClient({
                        port: frame.port,
                        authToken: frame.authToken,
                        protocolVersion: PROTOCOL_VERSION
                    });
                    await client.health();
                    if (settled || this.stopping || this.process !== child) return;
                    handshakeReceived = true;
                    this.handshake = frame;
                    settled = true;
                    clearTimeout(timeout);
                    resolve(client);
                } catch (error) {
                    fail(error instanceof ChatDataServiceError ? error : new ChatDataServiceError(
                        'VCP-CDS emitted an invalid handshake.',
                        { code: 'INVALID_HANDSHAKE', retryable: true, cause: error }
                    ));
                }
            });
            child.stderr.on('data', data => {
                const line = data.toString().trim();
                if (line) this.logger.info?.(`[VCP-CDS] ${line}`);
            });
            child.once('error', error => {
                fail(new ChatDataServiceError('Failed to launch VCP-CDS.', {
                    code: 'SPAWN_FAILED', retryable: true, cause: error
                }), false);
            });
            child.once('exit', (code, signal) => {
                clearTimeout(timeout);
                stdout.close();
                const wasReady = handshakeReceived;
                if (this.process === child) {
                    if (this.stabilityTimer) {
                        clearTimeout(this.stabilityTimer);
                        this.stabilityTimer = null;
                    }
                    this.process = null;
                    this.client = null;
                    this.handshake = null;
                }
                if (!settled) {
                    fail(new ChatDataServiceError(
                        `VCP-CDS exited before ready at ${stage} (code=${code}, signal=${signal}).`,
                        { code: 'EARLY_EXIT', retryable: true }
                    ), false);
                }
                this.emit('exit', { code, signal, wasReady, stopping: this.stopping });
                // 就绪之前退出的由这次启动的失败分支处理；这里只管运行中途退出的。
                if (wasReady && !this.stopping) {
                    const error = new ChatDataServiceError(
                        `VCP-CDS exited while running (code=${code}, signal=${signal}).`,
                        { code: 'EXITED', retryable: true }
                    );
                    // 等重启期间来问的调用方（start()）拿到的就是这个原因。
                    this.lastStartError = error;
                    this._failed(error);
                }
            });
        });
    }

    _scheduleStabilityReset() {
        if (this.stabilityTimer) clearTimeout(this.stabilityTimer);
        this.stabilityTimer = setTimeout(() => {
            this.stabilityTimer = null;
            if (this.isReady) this.restartAttempts = 0;
        }, this.stableMs);
        this.stabilityTimer.unref?.();
    }

    _scheduleRestart(code = null) {
        if (this.restartTimer || this.blocked || this.stopping || this.stopped) return;
        this.restartAttempts += 1;
        const delayMs = Math.min(this.restartCapMs, this.restartBaseMs * (2 ** Math.min(this.restartAttempts - 1, 20)));
        this._setState('restarting', { code, retryAt: Date.now() + delayMs });
        this.emit('restart-scheduled', { attempt: this.restartAttempts, delayMs });
        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;
            // 失败后的去向（再排一次或停下）由 _attempt 自己定。
            this._attempt().catch(error => this.logger.error?.('[VCP-CDS] Restart failed:', error?.message || error));
        }, delayMs);
    }

    async stop() {
        this.stopping = true;
        this.stopped = true;
        this._setState('stopped');
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        if (this.stabilityTimer) {
            clearTimeout(this.stabilityTimer);
            this.stabilityTimer = null;
        }
        if (this.stopPromise) return this.stopPromise;

        this.stopPromise = (async () => {
            const child = this.process;
            if (!child) return;

            if (this.client) {
                try {
                    await this.client.shutdown();
                } catch (error) {
                    this.logger.warn?.('[VCP-CDS] Graceful shutdown request failed:', error.message);
                }
            }

            await Promise.race([
                new Promise(resolve => child.once('exit', resolve)),
                new Promise(resolve => setTimeout(resolve, 3500))
            ]);

            if (this.process === child && !child.killed) {
                child.kill();
            }
            this.process = null;
            this.client = null;
            this.handshake = null;
        })();

        try {
            await this.stopPromise;
        } finally {
            this.stopPromise = null;
        }
    }
}

function validateHandshake(handshake) {
    if (!handshake || handshake.type !== 'ready') {
        throw new ChatDataServiceError('Unexpected VCP-CDS handshake type.', {
            code: 'INVALID_HANDSHAKE'
        });
    }
    if (handshake.protocolVersion !== PROTOCOL_VERSION) {
        throw new ChatDataServiceError(
            `VCP-CDS protocol mismatch: expected ${PROTOCOL_VERSION}, received ${handshake.protocolVersion}.`,
            { code: 'PROTOCOL_MISMATCH', retryable: false }
        );
    }
    if (handshake.schemaVersion !== SCHEMA_VERSION) {
        throw new ChatDataServiceError(
            `VCP-CDS schema mismatch: expected ${SCHEMA_VERSION}, received ${handshake.schemaVersion}.`,
            { code: 'SCHEMA_MISMATCH', retryable: false }
        );
    }
    if (!Number.isInteger(handshake.port) || !handshake.authToken || !handshake.instanceId) {
        throw new ChatDataServiceError('VCP-CDS handshake is incomplete.', {
            code: 'INVALID_HANDSHAKE'
        });
    }
    // 协议号相同的旧程序没有聊天核心：握手里没有窗口订阅视图用的只读令牌。当作就绪的话，窗口永远订阅不上，却没有任何说明。
    if (typeof handshake.viewToken !== 'string' || !handshake.viewToken) {
        throw new ChatDataServiceError('VCP-CDS runtime has no chat core (handshake lacks viewToken).', {
            code: 'CORE_INCOMPATIBLE', retryable: false
        });
    }
    const offered = Array.isArray(handshake.capabilities) ? handshake.capabilities : [];
    const missing = REQUIRED_CAPABILITIES.filter(name => !offered.includes(name));
    if (missing.length) {
        throw new ChatDataServiceError(`VCP-CDS runtime lacks required capabilities: ${missing.join(', ')}.`, {
            code: 'CORE_INCOMPATIBLE', retryable: false
        });
    }
}

function resolveRuntimeTarget(platform = process.platform, architecture = process.arch) {
    const supportedPlatforms = new Set(['win32', 'darwin', 'linux']);
    const supportedArchitectures = new Set(['x64', 'arm64']);
    if (!supportedPlatforms.has(platform)) {
        throw new ChatDataServiceError(
            `VCP-CDS does not provide a runtime for platform '${platform}'.`,
            { code: 'UNSUPPORTED_PLATFORM', retryable: false }
        );
    }
    if (!supportedArchitectures.has(architecture)) {
        throw new ChatDataServiceError(
            `VCP-CDS does not provide a runtime for architecture '${architecture}'.`,
            { code: 'UNSUPPORTED_ARCHITECTURE', retryable: false }
        );
    }

    return {
        directoryName: `${platform}-${architecture}`,
        binaryName: platform === 'win32'
            ? 'vcp_chat_data_service.exe'
            : 'vcp_chat_data_service'
    };
}

function resolveDefaultBinaryPath(platform = process.platform, architecture = process.arch) {
    const target = resolveRuntimeTarget(platform, architecture);
    const relativeParts = [
        'modules',
        'services',
        'chatDataService',
        'bin',
        target.directoryName,
        target.binaryName
    ];

    const asarMarker = `${path.sep}app.asar${path.sep}`;
    const markerIndex = __dirname.indexOf(asarMarker);
    if (markerIndex !== -1) {
        const resourcesPath = __dirname.slice(0, markerIndex);
        return path.join(resourcesPath, 'app.asar.unpacked', ...relativeParts);
    }

    return path.join(__dirname, 'bin', target.directoryName, target.binaryName);
}

module.exports = {
    ChatDataServiceLifecycle,
    PROTOCOL_VERSION,
    SCHEMA_VERSION,
    REQUIRED_CAPABILITIES,
    validateHandshake,
    describeState,
    resolveRuntimeTarget,
    resolveDefaultBinaryPath
};
