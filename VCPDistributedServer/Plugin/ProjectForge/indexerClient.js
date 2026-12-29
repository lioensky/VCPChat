'use strict';
// AST 符号索引 sidecar 客户端（rust_projectforge_indexer）。
//
// - 由插件独占持有：首次需要符号时懒启动，cleanup 时关闭；插件禁用时永不启动。
// - stdio JSON-lines：READY 握手校验协议版本，之后按 id 匹配请求 / 响应。
// - outline 以调用方给出的文本解析，并按 sha256(text)+lang 缓存：区间与内容严格对应。
// - 任何故障都不抛给施工流程：不可用时返回 null，调用方退回正则启发式。
//   二进制缺失 / 协议不匹配属于确定性失败，直接熔断；进程崩溃按指数退避重启，超过上限熔断。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { spawn } = require('child_process');

// 3：新增 binary 节区拓扑、香农熵与 BinaryFacts 事实
const PROTOCOL_VERSION = 3;
const STARTUP_TIMEOUT_MS = 10_000;
const OUTLINE_TIMEOUT_MS = 15_000;
const SEARCH_TIMEOUT_MS = 90_000;
const MAX_RESTARTS = 5;
const STABLE_RESET_MS = 60_000;
const OUTLINE_CACHE_MAX = 300;
const MAX_TEXT_BYTES = 8 * 1024 * 1024;

const BINARY_EXTENSIONS = new Set([
    '.exe', '.dll', '.so', '.dylib', '.node', '.wasm', '.bin',
    '.o', '.obj', '.a', '.lib', '.pdb',
]);

const SUPPORTED_EXT = new Map([
    ['.js', 'javascript'], ['.mjs', 'javascript'], ['.cjs', 'javascript'], ['.jsx', 'javascript'],
    ['.ts', 'typescript'], ['.mts', 'typescript'], ['.cts', 'typescript'], ['.tsx', 'tsx'],
    ['.py', 'python'], ['.pyi', 'python'], ['.rs', 'rust'],
    ['.c', 'c'],
    ['.h', 'cpp'], ['.cpp', 'cpp'], ['.cxx', 'cpp'], ['.cc', 'cpp'], ['.cppm', 'cpp'], ['.ixx', 'cpp'],
    ['.hpp', 'cpp'], ['.hxx', 'cpp'], ['.hh', 'cpp'],
    ['.go', 'go'],
    ['.java', 'java'],
    ['.cs', 'csharp'],
    ['.lua', 'lua'],
    // 二期①：无 grammar 语言回退几何 Outline（值即扩展名，交索引器 profile_from_name 解析）
    ['.sh', 'sh'], ['.bash', 'sh'], ['.zsh', 'sh'], ['.fish', 'sh'], ['.ksh', 'sh'],
    ['.ps1', 'ps1'], ['.psm1', 'ps1'], ['.psd1', 'ps1'],
    ['.wgsl', 'wgsl'], ['.zig', 'zig'],
    // Vue SFC：索引器侧先剥出 <script> 块、按 lang 属性推断 JS/TS 再解析，
    // 位置采用原位填充，行列与 .vue 原文件严格一致（见 rust_projectforge_indexer/src/sfc.rs）。
    ['.vue', 'vue'], ['.svelte', 'svelte'],
    // Lean 4：索引器侧由纯 Rust 模块 rust_projectforge_indexer/src/lean.rs 提供嵌套注释、
    // 作用域栈、声明区间与契约提取（零外部 C grammar 依赖）。
    ['.lean', 'lean'],
]);

function isBinaryPath(filePath) {
    const ext = path.extname(String(filePath || '')).toLowerCase();
    return BINARY_EXTENSIONS.has(ext);
}

function langOf(filePath) {
    if (isBinaryPath(filePath)) return 'binary';
    return SUPPORTED_EXT.get(path.extname(String(filePath || '')).toLowerCase()) || null;
}
function resolveNativePath(filePath) {
    return path.resolve(filePath).replace(/([\\/])app\.asar(?=[\\/]|$)/, '$1app.asar.unpacked');
}

function resolveDefaultBinaryPath(platform = process.platform, arch = process.arch) {
    const name = platform === 'win32' ? 'projectforge_indexer.exe' : 'projectforge_indexer';
    return resolveNativePath(path.join(__dirname, 'bin', `${platform}-${arch}`, name));
}

function binaryStampOf(filePath) {
    if (!filePath) return null;
    try {
        const st = fs.statSync(filePath);
        return st.isFile() ? `${st.size}:${st.mtimeMs}` : null;
    } catch (_e) {
        return null;
    }
}

function normalizeCapabilities(capabilities) {
    if (!capabilities) return [];
    const list = capabilities instanceof Set ? [...capabilities] : (Array.isArray(capabilities) ? capabilities : []);
    return [...new Set(list.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()))];
}

function isUnsupportedMethodError(error) {
    const code = String(error?.code || '').toUpperCase();
    const message = String(error?.message || '').toLowerCase();
    return code === 'UNKNOWN_METHOD'
        || code === 'METHOD_NOT_FOUND'
        || code === 'UNSUPPORTED_METHOD'
        || message.includes('unknown method')
        || message.includes('method not found')
        || message.includes('unsupported method');
}

class IndexerError extends Error {
    constructor(message, code, retryable = true) {
        super(message);
        this.name = 'IndexerError';
        this.code = code;
        this.retryable = retryable;
    }
}

class IndexerClient {
    constructor({ binaryPath, logger = console, disabled = false, binaryCheckIntervalMs = 1000, delegate = null, capabilities = null, spawnProcess = spawn } = {}) {
        if (delegate !== null && delegate !== undefined && typeof delegate !== 'function') {
            throw new TypeError('IndexerClient delegate must be a function');
        }
        this.binaryPath = binaryPath || resolveDefaultBinaryPath();
        this.logger = logger;
        this.disabled = disabled;
        this.binaryCheckIntervalMs = Math.max(0, Number(binaryCheckIntervalMs) || 0);
        this.delegate = delegate || null;
        this.spawnProcess = typeof spawnProcess === 'function' ? spawnProcess : spawn;
        this.binaryStamp = null;
        this.lastBinaryCheckAt = 0;
        this.child = null;
        this.startPromise = null;
        this.pending = new Map();
        this.nextId = 1;
        this.languages = [];
        this.capabilities = normalizeCapabilities(capabilities);
        this._capabilitiesKnown = capabilities !== null && capabilities !== undefined;
        this._nativeL2Unsupported = false;
        this.restarts = 0;
        this.nextStartAt = 0;
        this.circuitReason = null;
        this.stableTimer = null;
        this.cache = new Map();
        this.stopped = false;
    }

    /** 是否仍可能提供服务（未熔断、未禁用）。 */
    get usable() {
        return !this.disabled && !this.stopped && (Boolean(this.delegate) || !this.circuitReason);
    }

    setDelegate(delegateFn, options = {}) {
        if (delegateFn !== null && delegateFn !== undefined && typeof delegateFn !== 'function') {
            throw new TypeError('IndexerClient delegate must be a function');
        }
        this.delegate = delegateFn || null;
        this._nativeL2Unsupported = false;
        if (this.delegate) {
            const hasExplicitCaps = options && typeof options === 'object' && options.capabilities !== undefined && options.capabilities !== null;
            this.capabilities = hasExplicitCaps ? normalizeCapabilities(options.capabilities) : [];
            this._capabilitiesKnown = Boolean(hasExplicitCaps);
            this.stopped = false;
            return this._stopStandaloneChild();
        }
        this.capabilities = [];
        this._capabilitiesKnown = false;
        return Promise.resolve();
    }

    clearDelegate() {
        this.delegate = null;
        this.capabilities = [];
        this._capabilitiesKnown = false;
        this._nativeL2Unsupported = false;
    }

    hasCapability(cap) {
        if (typeof cap !== 'string' || !cap.trim()) return false;
        return this.capabilities.includes(cap.trim());
    }

    status() {
        return {
            running: Boolean(this.delegate || this.child),
            delegated: Boolean(this.delegate),
            usable: this.usable,
            circuit: this.circuitReason,
            restarts: this.restarts,
            languages: this.languages,
            capabilities: [...this.capabilities],
            binaryPath: this.binaryPath,
        };
    }

    supports(filePath) {
        return Boolean(langOf(filePath));
    }

    _open(reason) {
        if (this.circuitReason) return;
        this.circuitReason = reason;
        this.logger.warn?.(`[ProjectForge] AST 索引不可用，已退回正则定位：${reason}`);
    }

    async _ensure() {
        if (!this.usable) return false;
        if (this.child) return true;
        if (this.startPromise) return this.startPromise;
        if (Date.now() < this.nextStartAt) return false; // 退避期内直接降级
        if (!fs.existsSync(this.binaryPath)) {
            this._open(`未找到索引器二进制 ${this.binaryPath}（可执行 npm run build:pf-indexer 构建）`);
            return false;
        }
        this.startPromise = this._spawn()
            .then(() => true)
            .catch(error => {
                if (error.retryable === false) this._open(error.message);
                else this._scheduleBackoff(error.message);
                return false;
            })
            .finally(() => { this.startPromise = null; });
        return this.startPromise;
    }

    _scheduleBackoff(message) {
        this.restarts += 1;
        if (this.restarts > MAX_RESTARTS) {
            this._open(`连续失败 ${MAX_RESTARTS} 次（${message}）`);
            return;
        }
        const delay = Math.min(30_000, 1000 * 2 ** (this.restarts - 1));
        this.nextStartAt = Date.now() + delay;
        this.logger.warn?.(`[ProjectForge] AST 索引器异常（${message}），${delay}ms 内降级，之后自动重启。`);
    }

    _spawn() {
        return new Promise((resolve, reject) => {
            let settled = false;
            const child = this.spawnProcess(this.binaryPath, [], {
                cwd: path.dirname(this.binaryPath),
                windowsHide: true,
                stdio: ['pipe', 'pipe', 'pipe'],
            });
            const finish = (error) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                if (error) {
                    try { child.kill(); } catch (_e) { /* 已退出 */ }
                    reject(error);
                } else {
                    resolve();
                }
            };
            const timer = setTimeout(() => finish(new IndexerError('启动超时', 'STARTUP_TIMEOUT')), STARTUP_TIMEOUT_MS);

            const rl = readline.createInterface({ input: child.stdout });
            rl.on('line', line => {
                if (!line.trim()) return;
                let msg;
                try { msg = JSON.parse(line); } catch (_e) {
                    if (!settled) finish(new IndexerError('握手不是有效 JSON', 'INVALID_HANDSHAKE'));
                    return;
                }
                if (!settled) {
                    if (msg.type !== 'ready') return finish(new IndexerError('握手类型错误', 'INVALID_HANDSHAKE'));
                    if (msg.protocolVersion !== PROTOCOL_VERSION) {
                        return finish(new IndexerError(
                            `协议版本不匹配：期望 ${PROTOCOL_VERSION}，实际 ${msg.protocolVersion}。请重新构建索引器。`,
                            'PROTOCOL_MISMATCH', false));
                    }
                    if (this.delegate || this.stopped) {
                        return finish(new IndexerError('启动期间已切换委托或停止', 'DELEGATED', true));
                    }
                    this.child = child;
                    this.binaryStamp = binaryStampOf(this.binaryPath);
                    this.lastBinaryCheckAt = Date.now();
                    this.languages = Array.isArray(msg.languages) ? msg.languages : [];
                    this.capabilities = normalizeCapabilities(msg.capabilities);
                    this._capabilitiesKnown = true;
                    this._nativeL2Unsupported = false;
                    clearTimeout(this.stableTimer);
                    this.stableTimer = setTimeout(() => { if (this.child === child) this.restarts = 0; }, STABLE_RESET_MS);
                    this.stableTimer.unref?.();
                    return finish(null);
                }
                const waiter = this.pending.get(msg.id);
                if (!waiter) return;
                this.pending.delete(msg.id);
                clearTimeout(waiter.timer);
                if (msg.ok) waiter.resolve(msg.result);
                else waiter.reject(new IndexerError(msg.error?.message || '索引器错误', msg.error?.code || 'INDEXER_ERROR'));
            });
            child.stderr.on('data', data => {
                const text = data.toString().trim();
                if (text) this.logger.warn?.(`[ProjectForge indexer] ${text}`);
            });
            child.stdin.on('error', () => { /* 进程退出时写入失败，由 exit 处理 */ });
            child.once('error', error => finish(new IndexerError(`无法启动：${error.message}`, 'SPAWN_FAILED')));
            child.once('exit', (code, signal) => {
                rl.close();
                finish(new IndexerError(`就绪前退出（code=${code}, signal=${signal}）`, 'EARLY_EXIT'));
                if (this.child !== child) return;
                this.child = null;
                clearTimeout(this.stableTimer);
                const error = new IndexerError('索引器进程已退出', 'EXITED');
                for (const waiter of this.pending.values()) { clearTimeout(waiter.timer); waiter.reject(error); }
                this.pending.clear();
                if (!this.stopped) this._scheduleBackoff(`进程退出 code=${code}`);
            });
        });
    }

    async _reloadIfBinaryChanged() {
        if (!this.child || this.startPromise || this.pending.size > 0 || !this.binaryStamp) return;
        const now = Date.now();
        if (now - this.lastBinaryCheckAt < this.binaryCheckIntervalMs) return;
        this.lastBinaryCheckAt = now;
        const current = binaryStampOf(this.binaryPath);
        if (!current || current === this.binaryStamp) return;
        const old = this.child;
        this.child = null;
        this.capabilities = [];
        this._capabilitiesKnown = false;
        this._nativeL2Unsupported = false;
        clearTimeout(this.stableTimer);
        this.cache.clear();
        if (old.exitCode === null && old.signalCode === null) {
            const exited = new Promise(resolve => old.once('exit', resolve));
            try { old.stdin.write(`${JSON.stringify({ id: 0, method: 'shutdown' })}\n`); old.stdin.end(); } catch (_e) { /* ignore */ }
            const timer = setTimeout(() => { try { old.kill(); } catch (_e) { /* ignore */ } }, 1500);
            await exited;
            clearTimeout(timer);
        }
    }

    async _stopStandaloneChild() {
        clearTimeout(this.stableTimer);
        this.stableTimer = null;
        const child = this.child;
        this.child = null;
        if (this.pending.size > 0) {
            const error = new IndexerError('索引器独立子进程已停用', 'STOPPED');
            for (const waiter of this.pending.values()) {
                clearTimeout(waiter.timer);
                waiter.reject(error);
            }
            this.pending.clear();
        }
        if (!child) return;
        // 子进程已退出时 'exit' 不会再触发，直接返回避免 await exited 永久挂起。
        if (child.exitCode !== null || child.signalCode !== null) {
            try { child.stdin.end(); } catch (_e) { /* ignore */ }
            return;
        }
        const exited = new Promise(resolve => child.once('exit', resolve));
        try { child.stdin.write(`${JSON.stringify({ id: 0, method: 'shutdown' })}\n`); child.stdin.end(); } catch (_e) { /* ignore */ }
        const timer = setTimeout(() => { try { child.kill(); } catch (_e) { /* ignore */ } }, 2000);
        timer.unref?.();
        await exited;
        clearTimeout(timer);
    }

    async _request(method, params, timeoutMs, options = {}) {
        const delegate = this.delegate;
        if (delegate) {
            if (!this.usable) return null;
            try {
                const result = await delegate(`index.${method}`, params, timeoutMs);
                return result === undefined ? null : result;
            } catch (error) {
                if (options?.throwOnError) throw error;
                this.logger.warn?.(`[ProjectForge] AST index.${method} 失败：${error?.message || error}`);
                return null;
            }
        }
        await this._reloadIfBinaryChanged();
        if (!(await this._ensure())) return null;
        const child = this.child;
        const id = this.nextId++;
        try {
            return await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    this.pending.delete(id);
                    reject(new IndexerError(`${method} 超时`, 'TIMEOUT'));
                    // 卡死的进程直接结束，下一次调用重启
                    try { child.kill(); } catch (_e) { /* ignore */ }
                }, timeoutMs);
                this.pending.set(id, { resolve, reject, timer });
                child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
            });
        } catch (error) {
            if (options?.throwOnError) throw error;
            this.logger.warn?.(`[ProjectForge] AST ${method} 失败：${error.message}`);
            return null;
        }
    }

    /**
     * 解析文本的符号大纲。文本应为调用方即将使用的内容（LF 归一化与否均可，索引器内部统一）。
     * @returns {Promise<null | { lang, hasError, lineCount, symbols: Array }>} null = 不支持或不可用
     */
    async outline(text, filePath) {
        const lang = langOf(filePath);
        if (!lang || !this.usable) return null;
        const isBin = lang === 'binary';
        const body = String(text ?? '');
        if (!isBin && Buffer.byteLength(body, 'utf8') > MAX_TEXT_BYTES) return null;

        const cacheKeyInput = isBin ? String(filePath) : body;
        const key = `${lang}:${crypto.createHash('sha256').update(cacheKeyInput).digest('hex')}`;
        const hit = this.cache.get(key);
        if (hit) {
            this.cache.delete(key);
            this.cache.set(key, hit); // LRU
            return hit;
        }

        const params = isBin ? { path: path.resolve(String(filePath)) } : { text: body, lang };
        const result = await this._request('outline', params, OUTLINE_TIMEOUT_MS);
        if (!result) return null;
        this.cache.set(key, result);
        while (this.cache.size > OUTLINE_CACHE_MAX) this.cache.delete(this.cache.keys().next().value);
        return result;
    }

    /**
     * 在目录下按名称查找定义。query: { name, kind?, glob?, exact?, limit? }
     * @returns {Promise<null | { hits, total, scanned, parsed, truncated }>}
     */
    async findSymbols(root, query = {}) {
        if (!this.usable) return null;
        return this._request('findSymbols', { root, ...query }, SEARCH_TIMEOUT_MS);
    }

    /**
     * 扫描目录的链路事实（JS 族源码 + HTML）。query: { glob?, ignoreDirs?, bridgeGlobals? }
     * @returns {Promise<null | { files, scanned, parsed, truncated }>}
     */
    async facts(root, query = {}) {
        if (!this.usable) return null;
        return this._request('facts', { root, ...query }, SEARCH_TIMEOUT_MS);
    }

    async _requestL2(method, params, timeoutMs, options = {}) {
        if (!this.usable) return null;
        const delegate = this.delegate;
        if (delegate) {
            if (this._capabilitiesKnown && !this.hasCapability('nativeL2')) return null;
            if (this._nativeL2Unsupported) return null;
            try {
                const result = await delegate(`index.${method}`, params, timeoutMs);
                if (result === undefined || result === null) return null;
                if (!this._capabilitiesKnown) {
                    this._capabilitiesKnown = true;
                    if (!this.capabilities.includes('nativeL2')) this.capabilities.push('nativeL2');
                }
                return result;
            } catch (error) {
                if (!this._capabilitiesKnown && isUnsupportedMethodError(error)) {
                    this._nativeL2Unsupported = true;
                    this._capabilitiesKnown = true;
                }
                if (options?.throwOnError) throw error;
                this.logger.warn?.(`[ProjectForge] AST index.${method} 失败：${error?.message || error}`);
                return null;
            }
        }
        await this._reloadIfBinaryChanged();
        if (!(await this._ensure())) return null;
        if (!this.hasCapability('nativeL2')) return null;
        return this._request(method, params, timeoutMs, options);
    }

    /**
     * 列出目录下的文件清单（原生 L2）。opts: { glob?, ignoreDirs?, maxFiles? }
     * @returns {Promise<null | { files: Array<{ path, size }>, totalFiles, truncated }>}
     */
    async listFiles(root, opts = {}) {
        const result = await this._requestL2('listFiles', { root, ...(opts || {}) }, SEARCH_TIMEOUT_MS);
        return result && typeof result === 'object' && Array.isArray(result.files) ? result : null;
    }

    /**
     * 全文搜索（原生 L2）。opts: { query, glob?, ignoreDirs?, isRegex?, caseSensitive?, contextLines?, maxResults?, maxFiles?, maxFileBytes? }
     * @returns {Promise<null | { hits?: Array, fallbackRegex: boolean, candidateFiles?: Array, totalFiles?: number, scannedFiles?: number, truncated?: boolean }>}
     */
    async searchText(root, opts = {}) {
        const result = await this._requestL2('searchText', { root, ...(opts || {}) }, SEARCH_TIMEOUT_MS);
        if (!result || typeof result !== 'object') return null;
        if (result.fallbackRegex === true || Array.isArray(result.hits)) return result;
        return null;
    }

    /**
     * 符号引用查询（原生 L2）。opts: { name, path?, glob?, ignoreDirs?, includeTests?, limit?, maxPerFile?, budgetMs? }
     * @returns {Promise<null | object>}
     */
    async references(root, opts = {}) {
        const result = await this._requestL2('references', { root, ...(opts || {}) }, SEARCH_TIMEOUT_MS);
        return result && typeof result === 'object' && Array.isArray(result.declarations) && Array.isArray(result.usages)
            ? result
            : null;
    }

    /**
     * 写后导出波及与受影响测试分析（原生 L2）。opts: { changedPaths, beforeExports?, ignoreDirs? }
     * @returns {Promise<null | { brokenExports: Array, affectedTests: Array }>}
     */
    async writeImpact(root, opts = {}) {
        const result = await this._requestL2('writeImpact', { root, ...(opts || {}) }, OUTLINE_TIMEOUT_MS);
        return result && typeof result === 'object' && Array.isArray(result.brokenExports) && Array.isArray(result.affectedTests)
            ? result
            : null;
    }

    /**
     * 投影指定文件直接导入的外部符号契约（V5 路线 1）。opts: { path, limit?, ignoreDirs? }
     * @returns {Promise<null | { contracts: Array<{ targetPath, name, line, signature }> }>}
     */
    async projectContracts(root, opts = {}) {
        const result = await this._requestL2('contracts', { root, ...(opts || {}) }, OUTLINE_TIMEOUT_MS);
        return result && typeof result === 'object' && Array.isArray(result.contracts) ? result : null;
    }

    /**
     * 对指定 JS/TS 文件源码执行高确定性跨文件契约对账（V5 路线 1）。opts: { path, text, ignoreDirs? }
     * @returns {Promise<null | { mismatches: Array }>}
     */
    async checkContracts(root, opts = {}) {
        const result = await this._requestL2('contractCheck', { root, ...(opts || {}) }, OUTLINE_TIMEOUT_MS);
        return result && typeof result === 'object' && Array.isArray(result.mismatches) ? result : null;
    }

    async codeUnit(text, opts) {
        const payload = typeof opts === 'string'
            ? { text, symbol: opts }
            : { text, ...(opts && typeof opts === 'object' ? opts : {}) };
        return this._requestL2('codeUnit', payload, OUTLINE_TIMEOUT_MS, { throwOnError: true });
    }
    async codeUnitCallers(root, opts = {}) {
        return this._requestL2('codeUnitCallers', { root, ...(opts && typeof opts === 'object' ? opts : {}) }, SEARCH_TIMEOUT_MS, { throwOnError: true });
    }
    /**
     * 消费端字段逆向切片（AST V2）。opts: { entry|path, line?, col?, offset?, prop?, budget?, files?, ignoreDirs? }
     * @returns {Promise<null | { model, presence, field, consumer, source, stop, trace, versions, stats }>}
     */
    async fieldSlice(root, opts = {}) {
        const result = await this._requestL2('fieldSlice', { root, ...(opts || {}) }, OUTLINE_TIMEOUT_MS);
        return result && typeof result === 'object' && typeof result.presence === 'string' ? result : null;
    }

    /**
     * 联邦多仓跨界协议波及分析（V5 路线 2）。mounts: Array<{ alias, root }>, opts: { changedPaths, ignoreDirs?, maxHits? }
     * @returns {Promise<null | { crossRepoImpacts: Array, mountedRoots: number, totalEndpoints: number }>}
     */
    async federatedImpact(mounts, opts = {}) {
        const result = await this._requestL2('federatedImpact', { mounts, ...(opts || {}) }, SEARCH_TIMEOUT_MS);
        return result && typeof result === 'object' && Array.isArray(result.crossRepoImpacts) ? result : null;
    }

    async ping() {
        if (!this.usable) return null;
        return this._request('ping', {}, OUTLINE_TIMEOUT_MS);
    }

    async clearCache(params = {}) {
        this.cache.clear();
        if (!this.usable) return null;
        const payload = typeof params === 'string' ? { root: params } : (params && typeof params === 'object' ? params : {});
        return this._request('clearCache', payload, OUTLINE_TIMEOUT_MS);
    }

    async stats(params = {}) {
        if (!this.usable) return null;
        const payload = typeof params === 'string' ? { root: params } : (params && typeof params === 'object' ? params : {});
        return this._request('stats', payload, OUTLINE_TIMEOUT_MS);
    }

    async stop() {
        this.stopped = true;
        this.delegate = null;
        this.capabilities = [];
        this._capabilitiesKnown = false;
        this._nativeL2Unsupported = false;
        this.cache.clear();
        await this._stopStandaloneChild();
    }
}

module.exports = {
    IndexerClient, IndexerError, langOf, resolveDefaultBinaryPath, resolveNativePath, binaryStampOf,
    PROTOCOL_VERSION, OUTLINE_TIMEOUT_MS, SEARCH_TIMEOUT_MS,
};