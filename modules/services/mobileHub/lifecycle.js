'use strict';

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const readline = require('readline');
const EventEmitter = require('events');

const PROTOCOL_VERSION = 1;
const RESTART_BASE_MS = 1000;
const RESTART_CAP_MS = 30_000;
const STABLE_MS = 60_000;

class MobileHubError extends Error {
    constructor(message, { code = 'UNKNOWN', retryable = true, cause = null } = {}) {
        super(message);
        this.name = 'MobileHubError';
        this.code = code;
        this.retryable = retryable;
        if (cause) this.cause = cause;
    }
}

function resolveRuntimeTarget(platform = process.platform, architecture = process.arch) {
    const supportedPlatforms = new Set(['win32', 'darwin', 'linux']);
    const supportedArchitectures = new Set(['x64', 'arm64']);
    if (!supportedPlatforms.has(platform)) {
        throw new MobileHubError(
            `VCP Mobile Hub does not provide a runtime for platform '${platform}'.`,
            { code: 'UNSUPPORTED_PLATFORM', retryable: false }
        );
    }
    if (!supportedArchitectures.has(architecture)) {
        throw new MobileHubError(
            `VCP Mobile Hub does not provide a runtime for architecture '${architecture}'.`,
            { code: 'UNSUPPORTED_ARCHITECTURE', retryable: false }
        );
    }
    return {
        directoryName: `${platform}-${architecture}`,
        binaryName: platform === 'win32' ? 'vcp_mobile_hub.exe' : 'vcp_mobile_hub',
    };
}

function resolveDefaultBinaryPath(platform = process.platform, architecture = process.arch) {
    const target = resolveRuntimeTarget(platform, architecture);
    const relativeParts = [
        'modules',
        'services',
        'mobileHub',
        'bin',
        target.directoryName,
        target.binaryName,
    ];

    const asarMarker = `${path.sep}app.asar${path.sep}`;
    const markerIndex = __dirname.indexOf(asarMarker);
    if (markerIndex !== -1) {
        const resourcesPath = __dirname.slice(0, markerIndex);
        return path.join(resourcesPath, 'app.asar.unpacked', ...relativeParts);
    }

    return path.join(__dirname, 'bin', target.directoryName, target.binaryName);
}

function validateHandshake(frame) {
    if (!frame || frame.type !== 'ready') {
        throw new MobileHubError('Unexpected VCP Mobile Hub handshake type.', {
            code: 'INVALID_HANDSHAKE',
        });
    }
    if (frame.protocolVersion !== PROTOCOL_VERSION) {
        throw new MobileHubError(
            `VCP Mobile Hub protocol mismatch: expected ${PROTOCOL_VERSION}, received ${frame.protocolVersion}.`,
            { code: 'PROTOCOL_MISMATCH', retryable: false }
        );
    }
    if (!Number.isInteger(frame.port) || frame.port <= 0) {
        throw new MobileHubError('VCP Mobile Hub handshake is missing a valid port.', {
            code: 'INVALID_HANDSHAKE',
        });
    }
}

class MobileHubLifecycle extends EventEmitter {
    constructor(options = {}) {
        super();
        this.host = options.host || '0.0.0.0';
        this.port = Number.isInteger(options.port) ? options.port : 5976;
        this.token = typeof options.token === 'string' ? options.token : '';
        this.profileDir = typeof options.profileDir === 'string' && options.profileDir.trim()
            ? options.profileDir.trim()
            : null;
        this.binaryPath = options.binaryPath || resolveDefaultBinaryPath();
        this.startupTimeoutMs = options.startupTimeoutMs || 15_000;
        this.restartBaseMs = options.restartBaseMs || RESTART_BASE_MS;
        this.restartCapMs = options.restartCapMs || RESTART_CAP_MS;
        this.stableMs = options.stableMs || STABLE_MS;
        this.spawn = options.spawn || spawn;
        this.logger = options.logger || console;
        this.onHostCall = typeof options.onHostCall === 'function' ? options.onHostCall : null;

        this.process = null;
        this.handshake = null;
        this.startPromise = null;
        this.stopPromise = null;
        this.restartTimer = null;
        this.stabilityTimer = null;
        this.restartAttempts = 0;
        this.stopping = false;
        this.stopped = true;
        this.blocked = null;
        this.lastStartError = null;
        this.lastCdsState = null;
        this.state = { status: 'stopped', code: null, attempt: 0, retryAt: null };
    }

    get isReady() {
        return Boolean(this.handshake && this.process && !this.process.killed);
    }

    _setState(status, { code = null, retryAt = null } = {}) {
        const next = { status, code, attempt: this.restartAttempts, retryAt };
        const before = this.state;
        this.state = next;
        if (before.status === next.status && before.code === next.code && before.retryAt === next.retryAt) {
            return;
        }
        this.emit('state', next);
    }

    pushCdsState(payload) {
        const frame = payload && payload.ready === true
            ? {
                type: 'cds_state',
                ready: true,
                host: payload.host || '127.0.0.1',
                port: payload.port,
                authToken: payload.authToken,
                viewToken: payload.viewToken,
                instanceId: payload.instanceId,
            }
            : { type: 'cds_state', ready: false };
        this.lastCdsState = frame;
        this._writeFrame(frame);
    }

    _handleStdoutLine(child, line) {
        let frame;
        try {
            frame = JSON.parse(line);
        } catch (error) {
            this.logger.warn?.('[MobileHub] Ignoring non-JSON stdout line:', error?.message || error);
            return;
        }
        if (frame && frame.type === 'host_call') {
            void this._dispatchHostCall(child, frame);
        }
    }

    async _dispatchHostCall(child, frame) {
        const callId = frame?.id;
        const respond = payload => {
            if (this.process !== child || this.stopping) return;
            this._writeFrame({ type: 'host_result', id: callId, ...payload });
        };

        if (typeof this.onHostCall !== 'function') {
            respond({
                ok: false,
                status: 503,
                code: 'host_handler_unavailable',
                message: 'Desktop host action handler is not attached.',
            });
            return;
        }

        try {
            const data = await this.onHostCall(frame);
            respond({ ok: true, data: data === undefined ? { ok: true } : data });
        } catch (error) {
            const status = Number.isInteger(error?.status) ? error.status : 500;
            const code = typeof error?.code === 'string' && error.code ? error.code : 'host_action_failed';
            const message = error?.message ? String(error.message) : 'Desktop host action failed.';
            respond({ ok: false, status, code, message });
        }
    }

    _writeFrame(frame) {
        const child = this.process;
        if (!child || child.killed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) {
            return false;
        }
        try {
            child.stdin.write(`${JSON.stringify(frame)}\n`);
            return true;
        } catch (error) {
            this.logger.warn?.('[MobileHub] Failed to write control frame to stdin:', error?.message || error);
            return false;
        }
    }

    async start() {
        if (this.stopPromise) await this.stopPromise;
        this.stopped = false;
        this.stopping = false;
        if (this.isReady) return this.handshake;
        if (this.startPromise) return this.startPromise;
        if (this.restartTimer) {
            clearTimeout(this.restartTimer);
            this.restartTimer = null;
        }
        this.restartAttempts = 0;
        this.blocked = null;
        return this._attempt();
    }

    async _attempt() {
        this.stopping = false;
        this._setState(this.restartAttempts ? 'restarting' : 'starting');
        this.startPromise = this._launch();
        try {
            const handshake = await this.startPromise;
            this.lastStartError = null;
            this._scheduleStabilityReset();
            this._setState('ready');
            // Replay current CDS state immediately so we never miss an earlier CDS ready event.
            if (this.lastCdsState) {
                this._writeFrame(this.lastCdsState);
            }
            this.emit('ready', handshake);
            return handshake;
        } catch (error) {
            this.lastStartError = error;
            this._failed(error);
            throw error;
        } finally {
            this.startPromise = null;
        }
    }

    async _launch() {
        if (!this.token || !this.token.trim()) {
            throw new MobileHubError('Missing non-empty mobileHubToken.', {
                code: 'INVALID_CONFIGURATION',
                retryable: false,
            });
        }
        if (!fs.existsSync(this.binaryPath)) {
            throw new MobileHubError(`VCP Mobile Hub binary not found at ${this.binaryPath}.`, {
                code: 'BINARY_NOT_FOUND',
                retryable: false,
            });
        }
        return this._spawnAndWaitForReady();
    }

    _failed(error) {
        if (this.stopping || this.stopped) return;
        if (error?.retryable === false) {
            const code = error.code || 'UNKNOWN';
            this.blocked = code;
            this.logger.error?.(`[MobileHub] Startup blocked (${code}): ${error.message}`);
            this._setState('blocked', { code });
            return;
        }
        this._scheduleRestart(error?.code || null);
    }

    _spawnAndWaitForReady() {
        return new Promise((resolve, reject) => {
            let settled = false;
            let handshakeReceived = false;
            const args = [
                '--host', String(this.host),
                '--port', String(this.port),
            ];
            if (this.profileDir) {
                args.push('--profile-dir', this.profileDir);
            }
            const child = this.spawn(this.binaryPath, args, {
                cwd: path.dirname(this.binaryPath),
                windowsHide: true,
                env: {
                    ...process.env,
                    VCP_MOBILE_HUB_TOKEN: this.token,
                },
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            this.process = child;
            child.stdin?.on('error', () => {
                // Ignore EPIPE when child exits while a frame is written.
            });

            const fail = (error, kill = true) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                this.lastStartError = error;
                if (kill) {
                    try { child.kill(); } catch {}
                }
                reject(error);
            };

            const timeout = setTimeout(() => {
                fail(new MobileHubError(
                    `VCP Mobile Hub startup timed out after ${this.startupTimeoutMs}ms.`,
                    { code: 'STARTUP_TIMEOUT', retryable: true }
                ));
            }, this.startupTimeoutMs);

            const stdout = readline.createInterface({ input: child.stdout });
            stdout.on('line', line => {
                if (!line.trim()) return;
                if (!settled) {
                    try {
                        const frame = JSON.parse(line);
                        validateHandshake(frame);
                        if (this.stopping || this.process !== child) return;
                        handshakeReceived = true;
                        this.handshake = frame;
                        settled = true;
                        clearTimeout(timeout);
                        resolve(frame);
                    } catch (error) {
                        fail(error instanceof MobileHubError ? error : new MobileHubError(
                            'VCP Mobile Hub emitted an invalid handshake.',
                            { code: 'INVALID_HANDSHAKE', retryable: true, cause: error }
                        ));
                    }
                    return;
                }
                if (this.stopping || this.process !== child) return;
                this._handleStdoutLine(child, line);
            });

            child.stderr.on('data', data => {
                const text = data.toString().trim();
                if (text) this.logger.info?.(`[MobileHub] ${text}`);
            });

            child.once('error', error => {
                fail(new MobileHubError('Failed to launch VCP Mobile Hub.', {
                    code: 'SPAWN_FAILED',
                    retryable: true,
                    cause: error,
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
                    this.handshake = null;
                }
                if (!settled) {
                    fail(new MobileHubError(
                        `VCP Mobile Hub exited before ready (code=${code}, signal=${signal}).`,
                        { code: 'EARLY_EXIT', retryable: true }
                    ), false);
                }
                this.emit('exit', { code, signal, wasReady, stopping: this.stopping });
                if (wasReady && !this.stopping && !this.stopped) {
                    const error = new MobileHubError(
                        `VCP Mobile Hub exited while running (code=${code}, signal=${signal}).`,
                        { code: 'EXITED', retryable: true }
                    );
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
            this._attempt().catch(error => {
                this.logger.error?.('[MobileHub] Restart failed:', error?.message || error);
            });
        }, delayMs);
    }

    async reconfigure({ host, port, token }) {
        const nextHost = host || '0.0.0.0';
        const nextPort = Number.isInteger(port) ? port : 5976;
        const nextToken = typeof token === 'string' ? token : '';
        const changed = nextHost !== this.host || nextPort !== this.port || nextToken !== this.token;
        this.host = nextHost;
        this.port = nextPort;
        this.token = nextToken;
        if (changed && (this.process || this.startPromise || this.restartTimer)) {
            await this.stop();
            return this.start();
        }
        if (!this.isReady && !this.startPromise) {
            return this.start();
        }
        if (this.startPromise) {
            return this.startPromise;
        }
        return this.handshake;
    }

    async stop() {
        this.stopping = true;
        this.stopped = true;
        this.restartAttempts = 0;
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
            if (!child) {
                this._setState('stopped');
                return;
            }

            const exitPromise = new Promise(resolve => child.once('exit', resolve));
            // Request graceful shutdown and close stdin (triggers Windows orphan EOF guard).
            this._writeFrame({ type: 'shutdown' });
            try { child.stdin?.end(); } catch {}

            await Promise.race([
                exitPromise,
                new Promise(resolve => setTimeout(resolve, 2500)),
            ]);

            if (this.process === child && !child.killed) {
                try { child.kill(); } catch {}
            }
            this.process = null;
            this.handshake = null;
            this._setState('stopped');
        })();

        try {
            await this.stopPromise;
        } finally {
            this.stopPromise = null;
        }
    }
}

module.exports = {
    MobileHubLifecycle,
    MobileHubError,
    PROTOCOL_VERSION,
    validateHandshake,
    resolveRuntimeTarget,
    resolveDefaultBinaryPath,
};
