'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { spawn, spawnSync } = require('node:child_process');
const { isPathInside, toPosixRelative } = require('../../shared/fileKit/paths');

const DAEMON_SCRIPT = path.join(__dirname, 'leanDaemon.py');
const PLUGIN_CONFIG_ENV = path.join(__dirname, 'config.env');
const STARTUP_TIMEOUT_MS = 10_000;
const IDLE_SHUTDOWN_MS = 15 * 60 * 1000;
const UNAVAILABLE_COOLDOWN_MS = 60_000;
const DEFAULT_WRITE_CHECK_TIMEOUT_MS = 12_000;
const MAX_CHANGED_LEAN_FILES = 16;

let daemonState = null; // { child, rl, pending, nextId, ready, idleTimer, pythonExe }
let unavailableUntil = 0;
let unavailableReason = null;
let pluginEnvCache = { mtimeMs: -1, values: {} };

function existsFileSync(p) {
    try { return fs.statSync(p).isFile(); } catch { return false; }
}

function existsDirSync(p) {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

/**
 * 解析插件本地 config.env（带 mtime 缓存，支持热改，无外部依赖）。
 */
function parseEnvText(raw) {
    const out = {};
    for (const line of String(raw || '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let val = trimmed.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (key) out[key] = val;
    }
    return out;
}

function readPluginConfigEnv(configPath = PLUGIN_CONFIG_ENV) {
    try {
        const st = fs.statSync(configPath);
        if (configPath === PLUGIN_CONFIG_ENV && st.mtimeMs === pluginEnvCache.mtimeMs) {
            return pluginEnvCache.values;
        }
        const values = parseEnvText(fs.readFileSync(configPath, 'utf8'));
        if (configPath === PLUGIN_CONFIG_ENV) {
            pluginEnvCache = { mtimeMs: st.mtimeMs, values };
        }
        return values;
    } catch {
        return {};
    }
}

function getSetting(key, pluginEnv = readPluginConfigEnv()) {
    const fromProcess = process.env[key];
    if (typeof fromProcess === 'string' && fromProcess.trim() !== '') return fromProcess.trim();
    const fromFile = pluginEnv[key];
    if (typeof fromFile === 'string' && fromFile.trim() !== '') return fromFile.trim();
    return '';
}

function isAutoCheckEnabled(projectConfig = {}, pluginEnv = readPluginConfigEnv()) {
    if (projectConfig && typeof projectConfig.leanAutoCheck === 'boolean') {
        return projectConfig.leanAutoCheck;
    }
    const raw = getSetting('PROJECTFORGE_LEAN_AUTO_CHECK', pluginEnv).toLowerCase();
    if (!raw) return true;
    return !['0', 'false', 'off', 'no'].includes(raw);
}

function resolveWriteTimeoutMs(projectConfig = {}, pluginEnv = readPluginConfigEnv()) {
    const candidate = projectConfig?.leanTimeoutMs ?? getSetting('PROJECTFORGE_LEAN_TIMEOUT_MS', pluginEnv);
    const n = Number(candidate);
    if (Number.isFinite(n) && n >= 2000 && n <= 60000) return Math.round(n);
    return DEFAULT_WRITE_CHECK_TIMEOUT_MS;
}

/**
 * 在 PATH 中扫描可执行文件（纯 fs 检测，零子进程开销），用于发现 lean-lsp-mcp 伴生 Python 环境。
 */
function findExecutableOnPath(names, pathStr = process.env.PATH || process.env.Path || '') {
    const dirs = String(pathStr || '').split(path.delimiter).map(s => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
    for (const dir of dirs) {
        for (const name of names) {
            const full = path.join(dir, name);
            if (existsFileSync(full)) return full;
        }
    }
    return null;
}

function killProcessTree(pid) {
    if (!pid || !Number.isInteger(pid)) return;
    if (process.platform === 'win32') {
        try {
            spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], {
                stdio: 'ignore', windowsHide: true, timeout: 4000,
            });
        } catch { /* best effort */ }
    } else {
        try { process.kill(-pid, 'SIGKILL'); } catch {
            try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        }
    }
}

async function readEvalConfig(root) {
    if (!root) return {};
    const cfgPath = path.join(root, '.projectforge-eval.json');
    try {
        const raw = await fsp.readFile(cfgPath, 'utf8');
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

/**
 * 沿目标 .lean 文件向上查找最近的 Lake 工程根（含 lakefile.toml 或 lakefile.lean），且不越出 projectRoot。
 */
function findLakeRoot(projectRoot, absFile) {
    if (!projectRoot || !absFile) return null;
    const rootResolved = path.resolve(projectRoot);
    let cur = path.dirname(path.resolve(absFile));
    while (isPathInside(cur, rootResolved)) {
        if (existsFileSync(path.join(cur, 'lakefile.toml')) || existsFileSync(path.join(cur, 'lakefile.lean'))) {
            return cur;
        }
        if (cur === rootResolved) break;
        const parent = path.dirname(cur);
        if (parent === cur) break;
        cur = parent;
    }
    return null;
}

function resolveLeanEnv(config = {}, pluginEnv = readPluginConfigEnv()) {
    const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' };
    const elanCandidates = [
        config.elanHome,
        getSetting('PROJECTFORGE_LEAN_ELAN_HOME', pluginEnv),
        getSetting('ELAN_HOME', pluginEnv),
        path.join(os.homedir(), '.elan'),
    ].filter(Boolean);
    for (const candidate of elanCandidates) {
        const binDir = path.join(candidate, 'bin');
        if (existsDirSync(binDir)) {
            env.ELAN_HOME = candidate;
            const curPath = env.PATH || env.Path || '';
            if (!curPath.toLowerCase().includes(binDir.toLowerCase())) {
                env.PATH = `${binDir}${path.delimiter}${curPath}`;
            }
            break;
        }
    }
    return env;
}

function resolveLeanPython(projectRoot, config = {}, pluginEnv = readPluginConfigEnv()) {
    const isWin = process.platform === 'win32';
    const pyName = isWin ? 'python.exe' : 'python';
    const pySubdir = isWin ? 'Scripts' : 'bin';
    const candidates = [];
    const addResolved = value => {
        if (typeof value !== 'string' || !value.trim()) return;
        const p = value.trim();
        candidates.push(projectRoot && /[\\/]/.test(p) ? path.resolve(projectRoot, p) : p);
    };

    // 1. 项目级 .projectforge-eval.json -> 2. 环境变量 / config.env
    addResolved(config.leanPython);
    addResolved(getSetting('PROJECTFORGE_LEAN_PYTHON', pluginEnv));
    addResolved(getSetting('LEAN_MCP_PYTHON', pluginEnv));

    // 3. 项目内虚拟环境 (.venv / venv)
    if (projectRoot) {
        candidates.push(path.join(projectRoot, '.venv', pySubdir, pyName));
        candidates.push(path.join(projectRoot, 'venv', pySubdir, pyName));
    }

    // 4. PATH 中已安装的 lean-lsp-mcp 伴生 Python（同 venv 必含 leanclient）
    const mcpBin = findExecutableOnPath(isWin ? ['lean-lsp-mcp.exe', 'lean-lsp-mcp.cmd'] : ['lean-lsp-mcp']);
    if (mcpBin) {
        candidates.push(path.join(path.dirname(mcpBin), pyName));
    }

    // 5. 标准跨平台 uv / pipx 工具目录中的 lean-lsp-mcp 环境
    const home = os.homedir();
    if (isWin) {
        const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
        candidates.push(path.join(appData, 'uv', 'tools', 'lean-lsp-mcp', 'Scripts', 'python.exe'));
        candidates.push(path.join(home, '.local', 'pipx', 'venvs', 'lean-lsp-mcp', 'Scripts', 'python.exe'));
    } else {
        candidates.push(path.join(home, '.local', 'share', 'uv', 'tools', 'lean-lsp-mcp', 'bin', 'python'));
        candidates.push(path.join(home, '.local', 'pipx', 'venvs', 'lean-lsp-mcp', 'bin', 'python'));
    }

    // 6. 活跃 Conda 环境
    if (process.env.CONDA_PREFIX) {
        candidates.push(isWin
            ? path.join(process.env.CONDA_PREFIX, 'python.exe')
            : path.join(process.env.CONDA_PREFIX, 'bin', 'python'));
    }

    for (const cand of candidates) {
        if (cand && existsFileSync(cand)) return cand;
    }
    return isWin ? 'python.exe' : 'python3';
}

function resetIdleTimer() {
    if (!daemonState) return;
    if (daemonState.idleTimer) clearTimeout(daemonState.idleTimer);
    daemonState.idleTimer = setTimeout(() => {
        cleanup().catch(() => {});
    }, IDLE_SHUTDOWN_MS);
    if (typeof daemonState.idleTimer.unref === 'function') {
        daemonState.idleTimer.unref();
    }
}

function rejectAllPending(state, reason) {
    if (!state) return;
    for (const [, entry] of state.pending) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error(reason));
    }
    state.pending.clear();
}

async function ensureDaemon(projectRoot, config = {}) {
    if (Date.now() < unavailableUntil) {
        return { available: false, reason: unavailableReason || 'lean daemon temporarily unavailable' };
    }
    if (daemonState && !daemonState.child.killed && daemonState.child.exitCode === null) {
        await daemonState.ready;
        resetIdleTimer();
        return { available: true, state: daemonState };
    }

    const pythonExe = resolveLeanPython(projectRoot, config);
    const env = resolveLeanEnv(config);

    const child = spawn(pythonExe, ['-u', DAEMON_SCRIPT], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        windowsHide: true,
        detached: process.platform !== 'win32',
    });

    const rl = readline.createInterface({ input: child.stdout });
    const pending = new Map();
    let readyResolve;
    let readyReject;
    const ready = new Promise((resolve, reject) => {
        readyResolve = resolve;
        readyReject = reject;
    });
    const startupTimer = setTimeout(() => {
        readyReject(new Error('leanDaemon startup timeout'));
    }, STARTUP_TIMEOUT_MS);

    const state = { child, rl, pending, nextId: 1, ready, idleTimer: null, pythonExe };
    daemonState = state;

    let handshakeDone = false;
    rl.on('line', line => {
        if (!line.trim()) return;
        let msg;
        try { msg = JSON.parse(line); } catch { return; }
        if (!handshakeDone) {
            handshakeDone = true;
            clearTimeout(startupTimer);
            if (msg.type === 'ready') {
                readyResolve(msg);
            } else {
                const reason = msg.reason || 'leanDaemon reported unavailable';
                unavailableReason = reason;
                unavailableUntil = Date.now() + UNAVAILABLE_COOLDOWN_MS;
                readyReject(new Error(reason));
            }
            return;
        }
        const entry = pending.get(msg.id);
        if (entry) {
            pending.delete(msg.id);
            if (entry.timer) clearTimeout(entry.timer);
            entry.resolve(msg);
        }
    });

    child.on('error', err => {
        clearTimeout(startupTimer);
        if (!handshakeDone) {
            handshakeDone = true;
            unavailableReason = err.message;
            unavailableUntil = Date.now() + UNAVAILABLE_COOLDOWN_MS;
            readyReject(err);
        }
        rejectAllPending(state, `leanDaemon error: ${err.message}`);
        if (daemonState === state) daemonState = null;
    });

    child.on('exit', code => {
        clearTimeout(startupTimer);
        if (!handshakeDone) {
            handshakeDone = true;
            const msg = `leanDaemon exited during startup (code ${code})`;
            unavailableReason = msg;
            unavailableUntil = Date.now() + UNAVAILABLE_COOLDOWN_MS;
            readyReject(new Error(msg));
        }
        rejectAllPending(state, `leanDaemon exited (code ${code})`);
        if (state.idleTimer) clearTimeout(state.idleTimer);
        if (daemonState === state) daemonState = null;
    });

    try {
        await ready;
        resetIdleTimer();
        return { available: true, state };
    } catch (err) {
        if (daemonState === state) daemonState = null;
        killProcessTree(child.pid);
        return { available: false, reason: err.message };
    }
}

async function sendRequest(state, payload, timeoutMs) {
    const id = state.nextId++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            state.pending.delete(id);
            reject(new Error(`leanDaemon request timeout (${timeoutMs} ms)`));
        }, timeoutMs);
        state.pending.set(id, { resolve, reject, timer });
        try {
            state.child.stdin.write(JSON.stringify({ id, ...payload }) + '\n');
        } catch (err) {
            clearTimeout(timer);
            state.pending.delete(id);
            reject(err);
        }
    });
}

function parseLeanImportsQuick(text) {
    const imports = [];
    const lines = String(text || '').split(/\r?\n/).slice(0, 120);
    for (const raw of lines) {
        const m = /^\s*(?:(?:public|private|meta)\s+)*import\s+(?:all\s+)?([A-Za-z_][A-Za-z0-9_'.]*)/.exec(raw);
        if (m) imports.push(m[1]);
    }
    return imports;
}

function relPathToModuleName(relPosix) {
    return String(relPosix || '').replace(/\.lean$/i, '').split('/').filter(Boolean).join('.');
}

/**
 * 多文件批量落盘时，计算同批改动中被其他已改文件导入的上游模块（用于车道 B 增量 lake build 刷新 .olean）。
 */
async function detectUpstreamInBatch(lakeRoot, relFiles) {
    if (relFiles.length <= 1) return { upstreamModules: [], upstreamFiles: [] };
    const modToRel = new Map();
    for (const rel of relFiles) {
        modToRel.set(relPathToModuleName(rel), rel);
    }
    const upstreamSet = new Set();
    for (const rel of relFiles) {
        try {
            const text = await fsp.readFile(path.join(lakeRoot, rel), 'utf8');
            for (const imp of parseLeanImportsQuick(text)) {
                if (modToRel.has(imp) && modToRel.get(imp) !== rel) {
                    upstreamSet.add(imp);
                }
            }
        } catch { /* ignore */ }
    }
    const upstreamModules = [...upstreamSet];
    const upstreamFiles = upstreamModules.map(m => modToRel.get(m)).filter(Boolean);
    return { upstreamModules, upstreamFiles };
}

/**
 * 落盘后非阻断热态 Lean 4 核验入口（供 nativeService#appendWriteImpact 调用）。
 */
async function checkAfterWrite({
    projectRoot,
    changedAbs = [],
    timeoutMs = DEFAULT_WRITE_CHECK_TIMEOUT_MS,
    maxGoals = 6,
} = {}) {
    const leanAbs = changedAbs.filter(p => /\.lean$/i.test(p)).slice(0, MAX_CHANGED_LEAN_FILES);
    if (!leanAbs.length) return null;

    // 按 Lake 工程根分组
    const byLakeRoot = new Map();
    for (const abs of leanAbs) {
        const lr = findLakeRoot(projectRoot, abs);
        if (!lr) continue;
        const rel = toPosixRelative(lr, abs);
        if (!byLakeRoot.has(lr)) byLakeRoot.set(lr, []);
        byLakeRoot.get(lr).push(rel);
    }
    if (!byLakeRoot.size) return null;

    const config = await readEvalConfig(projectRoot);
    const pluginEnv = readPluginConfigEnv();
    if (!isAutoCheckEnabled(config, pluginEnv)) return null;
    const effectiveTimeoutMs = timeoutMs || resolveWriteTimeoutMs(config, pluginEnv);
    const handle = await ensureDaemon(projectRoot, config);
    if (!handle.available) {
        return { available: false, reason: handle.reason };
    }

    const combinedFiles = [];
    let totalElapsedMs = 0;
    let mode = 'warm_lsp';
    let externalBuildBusy = false;
    let timedOut = false;
    let upstreamBuildFailed = false;
    let buildOutputTail = '';

    for (const [lakeRoot, relFiles] of byLakeRoot) {
        const { upstreamModules, upstreamFiles } = await detectUpstreamInBatch(lakeRoot, relFiles);
        const res = await sendRequest(
            handle.state,
            {
                op: 'check_after_write',
                lakeRoot,
                changedFiles: relFiles,
                upstreamModules,
                upstreamFiles,
                maxGoals,
                timeoutMs: effectiveTimeoutMs,
            },
            effectiveTimeoutMs + 4000,
        );
        if (!res?.ok) continue;
        totalElapsedMs += Number(res.elapsedMs || 0);
        if (res.mode === 'dag_incremental_plus_lsp') mode = res.mode;
        externalBuildBusy ||= Boolean(res.externalBuildBusy);
        timedOut ||= Boolean(res.timedOut);
        upstreamBuildFailed ||= Boolean(res.upstreamBuildFailed);
        if (res.buildOutputTail && !buildOutputTail) buildOutputTail = res.buildOutputTail;
        for (const f of res.files || []) {
            const abs = path.join(lakeRoot, f.path);
            combinedFiles.push({
                ...f,
                path: isPathInside(abs, projectRoot) ? toPosixRelative(projectRoot, abs) : f.path,
            });
        }
    }

    resetIdleTimer();
    return {
        available: true,
        mode,
        elapsedMs: totalElapsedMs,
        externalBuildBusy,
        timedOut,
        upstreamBuildFailed,
        ...(buildOutputTail ? { buildOutputTail } : {}),
        files: combinedFiles,
    };
}

/**
 * 供 evalLean.js 调用的零写盘 EvalSymbol 三模态执行器。
 */
async function evalLeanSymbol({
    projectRoot,
    absFile,
    symbol,
    startLine,
    endLine,
    sourceHash,
    mode = 'axioms',
    tactics = [],
    line = undefined,
    setup = undefined,
    timeoutMs = 25_000,
} = {}) {
    const lakeRoot = findLakeRoot(projectRoot, absFile);
    if (!lakeRoot) {
        return {
            status: 'environment_error',
            error: { message: 'No lakefile.toml or lakefile.lean found between target .lean file and project root' },
        };
    }
    const config = await readEvalConfig(projectRoot);
    const handle = await ensureDaemon(projectRoot, config);
    if (!handle.available) {
        return {
            status: 'environment_error',
            error: { message: `Lean daemon unavailable: ${handle.reason}` },
        };
    }
    const relPath = toPosixRelative(lakeRoot, absFile);
    try {
        const res = await sendRequest(
            handle.state,
            {
                op: 'eval_symbol',
                lakeRoot,
                relPath,
                symbol,
                startLine,
                endLine,
                sourceHash,
                mode,
                tactics,
                ...(line !== undefined ? { line } : {}),
                ...(setup !== undefined ? { setup } : {}),
                timeoutMs,
            },
            timeoutMs + 5000,
        );
        resetIdleTimer();
        if (!res || res.ok === false) {
            return {
                status: res?.status || 'environment_error',
                error: { message: res?.error || 'Lean evaluation failed' },
            };
        }
        return res;
    } catch (err) {
        return { status: 'timeout', error: { message: err.message } };
    }
}

async function cleanup() {
    const state = daemonState;
    daemonState = null;
    if (!state) return;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    rejectAllPending(state, 'leanBridge shutdown');
    const pid = state.child?.pid;
    try {
        if (state.child && state.child.exitCode === null && !state.child.killed) {
            state.child.stdin.write(JSON.stringify({ id: state.nextId++, op: 'shutdown' }) + '\n');
            state.child.stdin.end();
            await new Promise(resolve => {
                const t = setTimeout(resolve, 1500);
                state.child.once('exit', () => { clearTimeout(t); resolve(); });
            });
        }
    } catch { /* ignore */ }
    if (state.child && state.child.exitCode === null) {
        killProcessTree(pid);
    }
}

process.once('exit', () => {
    if (daemonState?.child?.pid) {
        killProcessTree(daemonState.child.pid);
    }
});

module.exports = {
    findLakeRoot,
    checkAfterWrite,
    evalLeanSymbol,
    cleanup,
    isAutoCheckEnabled,
    _internal: {
        parseEnvText,
        readPluginConfigEnv,
        isAutoCheckEnabled,
        resolveWriteTimeoutMs,
        findExecutableOnPath,
        parseLeanImportsQuick,
        relPathToModuleName,
        detectUpstreamInBatch,
        resolveLeanPython,
        resolveLeanEnv,
    },
};