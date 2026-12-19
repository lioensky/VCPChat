'use strict';
// 多账本联邦注册与路由中枢（无状态 ledgerId 寻址，外部账本 100% 物理只读）：
// - 自动发现 AppData/ProjectForge/*.db（排除 *.index.db）、mcpbridge/config.*.json 与主库 federation_overlays 收藏账本；
// - 委托主权 Rust 服务内嵌的 ExternalLedgerPool 做短租无锁只读查询与共享锁在线写者探测；
// - 按需为被订阅的外部账本挂载“目录事件去抖 + 2s 极轻水位脉冲”双擎监听，退订即停并释放句柄；
// - 提供全景联邦跨库聚合（ledgerId='all'）与跨库联合工程编组画布（Composite Project Group）拓扑归并。

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const PRIMARY_LEDGER_ID = 'vchat';
const ALL_LEDGERS_ID = 'all';
const LEDGER_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const WAL_PULSE_INTERVAL_MS = 2000;
const FS_DEBOUNCE_MS = 180;
const EMPTY_FILE_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const MAX_PROVENANCE_HOPS = 32;

const STACK_LAYERS = Object.freeze([
    { id: 'ui', order: 1, label: '🎨 UI 视图与渲染层', shortLabel: 'UI 渲染层' },
    { id: 'bridge', order: 2, label: '🛡 Preload 沙箱桥与 IPC 契约层', shortLabel: 'Preload / IPC 层' },
    { id: 'mcp', order: 3, label: '🔌 MCP 协议与跨端适配器层', shortLabel: 'MCP 桥接层' },
    { id: 'service', order: 4, label: '⚙️ 主进程与核心业务服务层', shortLabel: '业务服务层' },
    { id: 'kernel', order: 5, label: '🦀 原生存储与 AST 引擎内核层', shortLabel: '原生存储内核层' },
    { id: 'test_doc', order: 6, label: '🧪 验证测试与架构文档层', shortLabel: '测试与文档层' },
]);

function classifyStackLayer(filePath) {
    const p = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    const lower = p.toLowerCase();
    const byId = id => STACK_LAYERS.find(item => item.id === id) || STACK_LAYERS[3];

    if (/(?:^|\/)(?:tests?|__tests__|specs?|docs?|\.github)\//i.test(lower)
        || /\.(?:test|spec)\.[a-z0-9]+$/i.test(lower)
        || /\.(?:md|markdown)$/i.test(lower)) {
        return byId('test_doc');
    }
    if (/\.(?:rs|c|cc|cpp|cxx|h|hpp|cppm|ixx|go)$/i.test(lower)
        || /(?:^|\/)(?:rust_[^/]*|native|cargo\.toml|cmakelists\.txt)(?:\/|$)/i.test(lower)) {
        return byId('kernel');
    }
    if (/(?:^|\/)(?:preloads?|ipc|contracts?)(?:\/|$)/i.test(lower)
        || /(?:^|\/)preload\.[a-z0-9]+$/i.test(lower)
        || /handlers?\.[cm]?[jt]s$/i.test(lower) && /(?:^|\/)modules\/ipc\//i.test(lower)) {
        return byId('bridge');
    }
    if (/(?:^|\/)mcpbridge(?:\/|$)/i.test(lower) || /(?:^|\/)mcp[-_][^/]+/i.test(lower)) {
        return byId('mcp');
    }
    if (/\.(?:html?|css|scss|less|vue|jsx|tsx|svg)$/i.test(lower)
        || /(?:^|\/)(?:projectforgemodules|canvasmodules|ui-system|renderer|views?|components?|pages?|frontend)(?:\/|\.|$)/i.test(lower)) {
        return byId('ui');
    }
    return byId('service');
}

function isNonEmptySha256(hash) {
    if (typeof hash !== 'string') return false;
    const clean = hash.trim().toLowerCase();
    return /^[a-f0-9]{64}$/.test(clean) && clean !== EMPTY_FILE_SHA256;
}

function repoBaseRootOf(physicalRoot, subpath = '') {
    if (!physicalRoot) return '';
    const depth = String(subpath || '').replace(/\\/g, '/').split('/').filter(Boolean).length;
    let base = physicalRoot;
    for (let d = 0; d < depth && base; d++) {
        base = path.dirname(base);
    }
    return base;
}

function evaluateCandidateAffinity(probe, cand) {
    if (!cand || cand.op === 'external') return null;
    if (!isNonEmptySha256(cand.after_hash)) return null;
    const candProjKey = `${cand.ledgerId}::${cand.project_id}`;
    if (probe.excludeProjects && probe.excludeProjects.has(candProjKey)) return null;
    if (cand.ledgerId === probe.ledgerId
        && cand.project_id === probe.projectId
        && Number(cand.id) === Number(probe.nodeId)) {
        return null;
    }

    const candSubpath = String(cand.subpath || '').trim();
    const candCanonicalPath = posixJoin(candSubpath, cand.file_path) || String(cand.file_path || '').replace(/\\/g, '/');
    const candPhysicalRoot = String(cand.root || '').trim();
    const candPhysicalFileAbs = candPhysicalRoot
        ? path.resolve(candPhysicalRoot, ...String(cand.file_path || '').split(/[/\\]+/).filter(Boolean))
        : '';

    if (probe.physicalFileAbs && candPhysicalFileAbs
        && normalizePathKey(candPhysicalFileAbs) === normalizePathKey(probe.physicalFileAbs)) {
        return { affinity: 'same-file', score: 2 };
    }

    if (probe.canonicalPath && candCanonicalPath
        && candCanonicalPath.toLowerCase() === probe.canonicalPath.toLowerCase()) {
        const candRepoBase = repoBaseRootOf(candPhysicalRoot, candSubpath);
        const sameAlias = Boolean(
            probe.workspaceAlias && cand.workspace_alias
            && String(probe.workspaceAlias).toLowerCase() === String(cand.workspace_alias).toLowerCase(),
        );
        const sameRepoDir = Boolean(
            probe.repoBaseRoot && candRepoBase
            && path.basename(probe.repoBaseRoot).toLowerCase() === path.basename(candRepoBase).toLowerCase(),
        );
        if (sameAlias || sameRepoDir) {
            return { affinity: 'worktree-cousin', score: 1 };
        }
    }
    return null;
}

function extractProvenanceProbesFromLane(orderedNodes, { excludeProjects = null } = {}) {
    const probes = [];
    if (!Array.isArray(orderedNodes) || !orderedNodes.length) return probes;
    for (let idx = 0; idx < orderedNodes.length; idx++) {
        const node = orderedNodes[idx];
        const base = {
            probeKey: node.nodeRef,
            nodeId: Number(node.id),
            nodeRef: node.nodeRef,
            ledgerId: node.ledgerId,
            projectId: node.projectId,
            createdAt: node.created_at || null,
            canonicalPath: node.canonicalPath || node.file_path || '',
            physicalFileAbs: node.physicalFileAbs || '',
            repoBaseRoot: node.repoBaseRoot || '',
            workspaceAlias: node.workspaceAlias || '',
            excludeProjects,
        };
        if (node.op === 'external') {
            if (isNonEmptySha256(node.after_hash)) {
                probes.push({
                    ...base,
                    kind: 'external_node',
                    startHash: node.before_hash ? String(node.before_hash).toLowerCase() : null,
                    targetHash: String(node.after_hash).toLowerCase(),
                });
            } else {
                probes.push({
                    ...base,
                    kind: 'external_node',
                    startHash: node.before_hash ? String(node.before_hash).toLowerCase() : null,
                    targetHash: null,
                    unqueryableEmptyHash: true,
                });
            }
            continue;
        }
        if (idx > 0 && node.hashGap) {
            const prev = orderedNodes[idx - 1];
            if (isNonEmptySha256(node.before_hash)) {
                probes.push({
                    ...base,
                    kind: 'hash_gap',
                    startHash: prev?.after_hash ? String(prev.after_hash).toLowerCase() : null,
                    targetHash: String(node.before_hash).toLowerCase(),
                });
            } else {
                probes.push({
                    ...base,
                    kind: 'hash_gap',
                    startHash: prev?.after_hash ? String(prev.after_hash).toLowerCase() : null,
                    targetHash: null,
                    unqueryableEmptyHash: true,
                });
            }
            continue;
        }
        if (idx === 0 && node.op !== 'create' && isNonEmptySha256(node.before_hash)) {
            probes.push({
                ...base,
                kind: 'initial_base',
                startHash: null,
                targetHash: String(node.before_hash).toLowerCase(),
            });
        }
    }
    return probes;
}

function normalizePathKey(filePath) {
    const resolved = path.resolve(String(filePath || ''));
    let real = resolved;
    try { real = fs.realpathSync(resolved); } catch { /* keep resolved */ }
    const posix = real.replace(/\\/g, '/');
    return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

function posixJoin(...parts) {
    const segs = [];
    for (const part of parts) {
        for (const raw of String(part || '').replace(/\\/g, '/').split('/')) {
            const s = raw.trim();
            if (!s || s === '.') continue;
            if (s === '..') { if (segs.length && segs[segs.length - 1] !== '..') segs.pop(); }
            else segs.push(s);
        }
    }
    return segs.join('/');
}

function titleCaseClient(slug) {
    const clean = String(slug || '').trim();
    if (!clean) return 'MCP';
    const known = {
        antigravity: 'Antigravity MCP',
        zed: 'Zed MCP',
        novacode: 'NovaCode MCP',
        snow: 'Snow MCP',
        claude: 'Claude MCP',
        cursor: 'Cursor MCP',
    };
    const lower = clean.toLowerCase();
    if (known[lower]) return known[lower];
    return `${clean.charAt(0).toUpperCase()}${clean.slice(1)} MCP`;
}

function shortBadgeOf(ledgerId, label) {
    if (ledgerId === PRIMARY_LEDGER_ID) return 'VChat';
    const lower = String(ledgerId || '').toLowerCase();
    if (lower === 'mcp-antigravity') return 'AGY';
    if (lower === 'mcp-zed') return 'Zed';
    if (lower === 'mcp-novacode') return 'Nova';
    if (lower === 'mcp-snow') return 'Snow';
    const stripped = String(ledgerId || '').replace(/^mcp[-_]/i, '').replace(/^ext[-_]/i, '');
    return (stripped || label || 'EXT').slice(0, 8);
}

function deriveExternalLedgerId(dbPath, preferredId = null) {
    if (preferredId && LEDGER_ID_PATTERN.test(preferredId)
        && preferredId !== PRIMARY_LEDGER_ID && preferredId !== ALL_LEDGERS_ID) {
        return preferredId;
    }
    const stem = path.basename(dbPath, path.extname(dbPath)).replace(/[^A-Za-z0-9._-]/g, '-');
    if (stem && stem !== 'projectforge' && LEDGER_ID_PATTERN.test(stem)
        && stem !== PRIMARY_LEDGER_ID && stem !== ALL_LEDGERS_ID) {
        return stem.toLowerCase();
    }
    const digest = crypto.createHash('sha256').update(normalizePathKey(dbPath)).digest('hex').slice(0, 8);
    return `ext-${digest}`;
}

/**
 * 同一文件泳道内的拓扑因果排序：
 * 先按时间粗排，再对存在 before_hash <-> after_hash 直接衔接的相邻/同刻节点做有向拓扑调整，
 * 并标注每张卡片与上一张卡片之间是 causalLink（哈希严丝合缝）还是 hashGap（中间发生过未纳管外部改写）。
 */
function orderSwimlaneNodes(nodes) {
    if (!Array.isArray(nodes) || nodes.length <= 1) {
        return (nodes || []).map(n => ({ ...n, causalPrevRef: null, hashGap: false }));
    }
    // 跨账本联合编组合流时：若某成员工程在落刀前自动记下的 op='external' 观测快照（after_hash=H），
    // 已由同泳道另一成员工程的真实署名节点（op!='external', after_hash=H）实证产出，则折叠该冗余观测行，
    // 让真实产出节点与后续消费节点直接闭合因果链。
    const authoredByAfter = new Map();
    for (const n of nodes) {
        if (n.op !== 'external' && n.after_hash) {
            const key = String(n.after_hash).toLowerCase();
            if (!authoredByAfter.has(key)) authoredByAfter.set(key, []);
            authoredByAfter.get(key).push(n);
        }
    }
    const filtered = nodes.filter(n => {
        if (n.op !== 'external' || !n.after_hash) return true;
        const hits = authoredByAfter.get(String(n.after_hash).toLowerCase());
        if (!hits || !hits.length) return true;
        const extFileKey = normalizePathKey(n.physicalFileAbs || n.physicalRoot || '');
        const extTs = Date.parse(n.created_at || '') || 0;
        const absorbed = hits.some(cand => {
            if (cand.ledgerId === n.ledgerId && cand.projectId === n.projectId) return false;
            const candFileKey = normalizePathKey(cand.physicalFileAbs || cand.physicalRoot || '');
            if (!extFileKey || extFileKey !== candFileKey) return false;
            const candTs = Date.parse(cand.created_at || '') || 0;
            return !extTs || !candTs || candTs <= extTs + 10_000;
        });
        return !absorbed;
    });
    if (filtered.length <= 1) {
        return filtered.map(n => ({ ...n, causalPrevRef: null, hashGap: false }));
    }
    const byTime = [...filtered].sort((a, b) => {
        const ta = Date.parse(a.created_at || '') || 0;
        const tb = Date.parse(b.created_at || '') || 0;
        if (ta !== tb) return ta - tb;
        if (a.ledgerId === b.ledgerId && a.projectId === b.projectId) {
            return (Number(a.id) || 0) - (Number(b.id) || 0);
        }
        return String(a.nodeRef || '').localeCompare(String(b.nodeRef || ''));
    });

    // 若同毫秒/微偏时钟下后一个节点的 after_hash 恰好等于前一个节点的 before_hash，交换纠正因果序
    for (let pass = 0; pass < 3; pass++) {
        let swapped = false;
        for (let i = 0; i < byTime.length - 1; i++) {
            const left = byTime[i];
            const right = byTime[i + 1];
            const dt = Math.abs((Date.parse(right.created_at || '') || 0) - (Date.parse(left.created_at || '') || 0));
            if (dt <= 5000
                && right.after_hash
                && left.before_hash
                && right.after_hash === left.before_hash
                && left.after_hash !== right.before_hash) {
                byTime[i] = right;
                byTime[i + 1] = left;
                swapped = true;
            }
        }
        if (!swapped) break;
    }

    return byTime.map((node, idx) => {
        if (idx === 0) return { ...node, causalPrevRef: null, hashGap: false };
        const prev = byTime[idx - 1];
        // 不同物理路径的文件（跨 Worktree 合流）不做哈希断档警告；同仓库不同 subpath 的工程 physicalFileAbs 完全一致
        const samePhysicalFile = normalizePathKey(prev.physicalFileAbs || prev.physicalRoot || '')
            === normalizePathKey(node.physicalFileAbs || node.physicalRoot || '');
        if (!samePhysicalFile) {
            return { ...node, causalPrevRef: null, hashGap: false, crossWorktreeStep: true };
        }
        const prevAfter = prev.after_hash || null;
        const currBefore = node.before_hash || null;
        const causal = prevAfter === currBefore;
        return {
            ...node,
            causalPrevRef: causal ? prev.nodeRef : null,
            hashGap: !causal,
        };
    });
}

class LedgerRegistry {
    /**
     * @param {object} options
     * @param {() => object} options.getForge 返回 ProjectForgeService.gui 门面
     * @param {string} [options.pluginDir] ProjectForge 插件目录（用于扫描 mcpbridge/config.*.json）
     * @param {object} [options.logger]
     */
    constructor({ getForge, pluginDir = __dirname, logger = console } = {}) {
        if (typeof getForge !== 'function') throw new Error('LedgerRegistry requires getForge()');
        this.getForge = getForge;
        this.pluginDir = pluginDir;
        this.logger = logger;
        this.events = new EventEmitter();
        this.events.setMaxListeners(50);
        this._watchers = new Map(); // ledgerId -> { fsWatcher, timer, debounceTimer, dbPath, lastWatermark, checking }
        this._cachedCatalog = new Map(); // ledgerId -> descriptor
    }

    _primaryDbPath() {
        return path.resolve(this.getForge().getDatabasePath());
    }

    /** 扫描候选账本清单（不打开外部 SQLite，仅收集路径与配置元信息）。 */
    async _collectCandidates() {
        const forge = this.getForge();
        const primaryDb = this._primaryDbPath();
        const primaryKey = normalizePathKey(primaryDb);
        const byPathKey = new Map();

        byPathKey.set(primaryKey, {
            id: PRIMARY_LEDGER_ID,
            label: 'VChat 主施工库',
            shortBadge: 'VChat',
            dbPath: primaryDb,
            source: 'primary',
            defaultMaid: null,
            removable: false,
        });

        const addCandidate = ({ id, label, dbPath, source, defaultMaid = null, removable = false }) => {
            if (!dbPath || typeof dbPath !== 'string' || !path.isAbsolute(dbPath)) return;
            if (/\.index\.db$/i.test(dbPath)) return;
            const key = normalizePathKey(dbPath);
            if (key === primaryKey) return;
            const existing = byPathKey.get(key);
            const resolvedId = deriveExternalLedgerId(dbPath, id || existing?.id);
            const resolvedLabel = label || existing?.label || resolvedId;
            byPathKey.set(key, {
                id: resolvedId,
                label: resolvedLabel,
                shortBadge: shortBadgeOf(resolvedId, resolvedLabel),
                dbPath: path.resolve(dbPath),
                source: existing?.source === 'mcp-config' ? existing.source : source,
                defaultMaid: defaultMaid || existing?.defaultMaid || null,
                removable: Boolean(removable && !existing),
            });
        };

        // 1. 扫描 mcpbridge/config.*.json（绝不读取或暴露 vcpToolKey）
        const bridgeDir = path.join(this.pluginDir, 'mcpbridge');
        try {
            const files = await fsp.readdir(bridgeDir);
            for (const name of files.sort()) {
                const match = /^config\.([A-Za-z0-9_-]+)\.json$/i.exec(name);
                if (!match || match[1].toLowerCase() === 'example') continue;
                const slug = match[1].toLowerCase();
                try {
                    const raw = JSON.parse((await fsp.readFile(path.join(bridgeDir, name), 'utf8')).replace(/^\uFEFF/, ''));
                    const cfgDb = typeof raw?.dbPath === 'string' && path.isAbsolute(raw.dbPath)
                        ? raw.dbPath
                        : path.join(path.dirname(primaryDb), 'mcp-projectforge.db');
                    addCandidate({
                        id: `mcp-${slug}`,
                        label: titleCaseClient(slug),
                        dbPath: cfgDb,
                        source: 'mcp-config',
                        defaultMaid: typeof raw?.maid === 'string' ? raw.maid.trim().slice(0, 64) : null,
                        removable: false,
                    });
                } catch { /* 忽略格式损坏的本地配置文件 */ }
            }
        } catch { /* mcpbridge 目录可选 */ }

        // 2. 扫描 AppData/ProjectForge 目录下的同级 *.db / *.sqlite（排除 *.index.db）
        const appDataDir = path.dirname(primaryDb);
        try {
            const entries = await fsp.readdir(appDataDir, { withFileTypes: true });
            for (const entry of entries) {
                if (!entry.isFile()) continue;
                if (!/\.(?:db|sqlite|sqlite3)$/i.test(entry.name)) continue;
                if (/\.index\.(?:db|sqlite|sqlite3)$/i.test(entry.name)) continue;
                const fullPath = path.join(appDataDir, entry.name);
                const mcpMatch = /^mcp[-_]([A-Za-z0-9_-]+)\./i.exec(entry.name);
                const id = mcpMatch ? `mcp-${mcpMatch[1].toLowerCase()}` : null;
                const label = mcpMatch ? titleCaseClient(mcpMatch[1]) : path.basename(entry.name, path.extname(entry.name));
                addCandidate({
                    id,
                    label,
                    dbPath: fullPath,
                    source: 'appdata-scan',
                    removable: false,
                });
            }
        } catch { /* 目录尚未创建 */ }

        // 3. 读取主库 federation_overlays 中的用户挂载账本书签
        try {
            const bookmarks = await forge.listOverlays('bookmarked_ledger');
            for (const item of Array.isArray(bookmarks) ? bookmarks : []) {
                const payload = item?.payload;
                if (!payload || typeof payload.dbPath !== 'string') continue;
                addCandidate({
                    id: item.item_key,
                    label: typeof payload.label === 'string' && payload.label.trim() ? payload.label.trim() : path.basename(payload.dbPath),
                    dbPath: payload.dbPath,
                    source: 'bookmark',
                    removable: true,
                });
            }
        } catch { /* 初次冷启动兼容 */ }

        // 确保 id 唯一（若有重名则追加路径哈希后缀）
        const usedIds = new Set();
        const result = [];
        for (const candidate of byPathKey.values()) {
            let uniqueId = candidate.id;
            if (usedIds.has(uniqueId)) {
                const suffix = crypto.createHash('sha256').update(normalizePathKey(candidate.dbPath)).digest('hex').slice(0, 4);
                uniqueId = `${uniqueId}-${suffix}`;
            }
            usedIds.add(uniqueId);
            result.push({ ...candidate, id: uniqueId });
        }
        return result;
    }

    async listLedgers({ probe = true } = {}) {
        const forge = this.getForge();
        const candidates = await this._collectCandidates();
        const inspected = await Promise.all(candidates.map(async (item) => {
            if (item.id === PRIMARY_LEDGER_ID) {
                let watermark = null;
                if (probe) {
                    try { watermark = await forge.watermark({}); } catch { watermark = null; }
                }
                return {
                    ...item,
                    exists: true,
                    valid: true,
                    tier: 'primary',
                    writable: true,
                    liveWriter: true,
                    watermark,
                };
            }
            const exists = fs.existsSync(item.dbPath);
            if (!exists) {
                return {
                    ...item,
                    exists: false,
                    valid: false,
                    tier: 'missing',
                    writable: false,
                    liveWriter: false,
                    watermark: null,
                };
            }
            if (!probe) {
                return {
                    ...item,
                    exists: true,
                    valid: true,
                    tier: 'dormant_observer',
                    writable: false,
                    liveWriter: false,
                    watermark: null,
                };
            }
            try {
                const info = await forge.externalInspect(item.dbPath);
                return {
                    ...item,
                    exists: true,
                    valid: true,
                    tier: info.liveWriter ? 'live_observer' : 'dormant_observer',
                    writable: false,
                    liveWriter: Boolean(info.liveWriter),
                    schemaVersion: info.schemaVersion || null,
                    serviceSchemaVersion: info.serviceSchemaVersion || null,
                    watermark: info.watermark || null,
                };
            } catch (error) {
                return {
                    ...item,
                    exists: true,
                    valid: false,
                    tier: 'invalid',
                    writable: false,
                    liveWriter: false,
                    error: error?.message || String(error),
                    watermark: null,
                };
            }
        }));

        this._cachedCatalog.clear();
        for (const entry of inspected) this._cachedCatalog.set(entry.id, entry);
        // 仅保留主库、真实存在的有效/报错库，或用户主动收藏的书签（未启动过的空配置项若磁盘尚无 .db 则不刷屏）
        return inspected.filter(entry => entry.id === PRIMARY_LEDGER_ID || entry.exists || entry.source === 'bookmark');
    }

    async resolveLedger(ledgerId = PRIMARY_LEDGER_ID) {
        const id = String(ledgerId || PRIMARY_LEDGER_ID).trim() || PRIMARY_LEDGER_ID;
        if (id === PRIMARY_LEDGER_ID) {
            return {
                id: PRIMARY_LEDGER_ID,
                label: 'VChat 主施工库',
                shortBadge: 'VChat',
                dbPath: null, // null 代表直走主权 store
                primaryDbPath: this._primaryDbPath(),
                tier: 'primary',
                writable: true,
            };
        }
        let entry = this._cachedCatalog.get(id);
        if (!entry || !entry.exists) {
            await this.listLedgers({ probe: true });
            entry = this._cachedCatalog.get(id);
        }
        if (!entry) throw new Error(`未找到账本“${id}”。请刷新账本列表。`);
        if (!entry.exists) throw new Error(`外部账本文件不存在：${entry.dbPath}`);
        if (entry.valid === false) throw new Error(`外部账本不可读：${entry.error || entry.dbPath}`);
        return entry;
    }

    async mountLedger({ dbPath, label = '' } = {}) {
        const rawPath = String(dbPath || '').trim();
        if (!rawPath || !path.isAbsolute(rawPath)) throw new Error('请提供外部账本数据库的绝对路径。');
        const resolved = path.resolve(rawPath);
        if (normalizePathKey(resolved) === normalizePathKey(this._primaryDbPath())) {
            throw new Error('该文件已是当前 VChat 主施工库，无需重复挂载。');
        }
        const forge = this.getForge();
        const info = await forge.externalInspect(resolved);
        const ledgerId = deriveExternalLedgerId(resolved);
        const displayLabel = String(label || '').trim() || path.basename(resolved, path.extname(resolved));
        await forge.setOverlay('bookmarked_ledger', ledgerId, {
            dbPath: resolved,
            label: displayLabel,
        });
        const ledgers = await this.listLedgers({ probe: true });
        return {
            mounted: ledgers.find(item => item.id === ledgerId) || {
                id: ledgerId,
                label: displayLabel,
                shortBadge: shortBadgeOf(ledgerId, displayLabel),
                dbPath: resolved,
                valid: true,
                liveWriter: Boolean(info.liveWriter),
                tier: info.liveWriter ? 'live_observer' : 'dormant_observer',
                writable: false,
                watermark: info.watermark || null,
            },
            ledgers,
        };
    }

    async unmountLedger(ledgerId) {
        const id = String(ledgerId || '').trim();
        if (!id || id === PRIMARY_LEDGER_ID || id === ALL_LEDGERS_ID) {
            throw new Error('主施工库与全景视图不可卸载。');
        }
        const entry = this._cachedCatalog.get(id);
        this.unwatchLedger(id);
        const forge = this.getForge();
        if (entry?.dbPath) {
            await forge.externalEvict(entry.dbPath).catch(() => {});
        }
        await forge.deleteOverlay('bookmarked_ledger', id);
        this._cachedCatalog.delete(id);
        return { unmounted: id, ledgers: await this.listLedgers({ probe: true }) };
    }

    async listProjects({ ledgerId = PRIMARY_LEDGER_ID, includeDeleted = false, query = '' } = {}) {
        const id = String(ledgerId || PRIMARY_LEDGER_ID).trim() || PRIMARY_LEDGER_ID;
        const forge = this.getForge();
        if (id === ALL_LEDGERS_ID) {
            const ledgers = (await this.listLedgers({ probe: true })).filter(item => item.valid);
            const settled = await Promise.allSettled(ledgers.map(async (ledger) => {
                const dbPath = ledger.id === PRIMARY_LEDGER_ID ? null : ledger.dbPath;
                const items = await forge.listProjects({ includeDeleted, query, dbPath });
                return items.map(proj => ({
                    ...proj,
                    ledgerId: ledger.id,
                    ledgerLabel: ledger.label,
                    ledgerBadge: ledger.shortBadge,
                    ledgerTier: ledger.tier,
                    ledgerWritable: ledger.writable,
                }));
            }));
            const merged = [];
            for (const item of settled) {
                if (item.status === 'fulfilled') merged.push(...item.value);
            }
            merged.sort((a, b) => {
                const ta = Date.parse(a.stats?.lastAt || a.updated_at || a.created_at || '') || 0;
                const tb = Date.parse(b.stats?.lastAt || b.updated_at || b.created_at || '') || 0;
                return tb - ta;
            });
            return merged;
        }
        const ledger = await this.resolveLedger(id);
        const items = await forge.listProjects({
            includeDeleted,
            query,
            dbPath: ledger.id === PRIMARY_LEDGER_ID ? null : ledger.dbPath,
        });
        return items.map(proj => ({
            ...proj,
            ledgerId: ledger.id,
            ledgerLabel: ledger.label,
            ledgerBadge: ledger.shortBadge,
            ledgerTier: ledger.tier,
            ledgerWritable: ledger.writable,
        }));
    }

    async getProject(projectId, { ledgerId = PRIMARY_LEDGER_ID, timelineLimit = 100 } = {}) {
        const ledger = await this.resolveLedger(ledgerId);
        const dbPath = ledger.id === PRIMARY_LEDGER_ID ? null : ledger.dbPath;
        const detail = await this.getForge().getProject(projectId, {
            timelineLimit,
            dbPath,
            ledgerId: ledger.id,
        });
        return {
            ...detail,
            ledger: {
                id: ledger.id,
                label: ledger.label,
                shortBadge: ledger.shortBadge,
                tier: ledger.tier,
                writable: ledger.writable,
                liveWriter: Boolean(ledger.liveWriter),
            },
            project: {
                ...detail.project,
                ledgerId: ledger.id,
                ledgerLabel: ledger.label,
                ledgerBadge: ledger.shortBadge,
                ledgerTier: ledger.tier,
                ledgerWritable: ledger.writable,
            },
        };
    }

    async getTimeline(projectId, { ledgerId = PRIMARY_LEDGER_ID, ...rest } = {}) {
        const ledger = await this.resolveLedger(ledgerId);
        return this.getForge().getTimeline(projectId, {
            ...rest,
            dbPath: ledger.id === PRIMARY_LEDGER_ID ? null : ledger.dbPath,
        });
    }

    async exportReport(projectId, { ledgerId = PRIMARY_LEDGER_ID } = {}) {
        const ledger = await this.resolveLedger(ledgerId);
        if (ledger.id === PRIMARY_LEDGER_ID) {
            return this.getForge().exportReport(projectId);
        }
        return this.getForge().exportReport(projectId, { dbPath: ledger.dbPath });
    }

    async searchHistory(filters = {}) {
        const ledgerId = String(filters.ledgerId || PRIMARY_LEDGER_ID).trim() || PRIMARY_LEDGER_ID;
        if (ledgerId === ALL_LEDGERS_ID) {
            const ledgers = (await this.listLedgers({ probe: true })).filter(item => item.valid);
            const limit = Math.min(Math.max(Number(filters.limit) || 200, 1), 500);
            const perLedgerLimit = Math.min(limit, 200);
            const settled = await Promise.allSettled(ledgers.map(async (ledger) => {
                const rows = await this.getForge().searchHistory({
                    ...filters,
                    projectId: filters.projectId || null,
                    limit: perLedgerLimit,
                    dbPath: ledger.id === PRIMARY_LEDGER_ID ? null : ledger.dbPath,
                });
                return rows.map(r => ({
                    ...r,
                    ledgerId: ledger.id,
                    ledgerLabel: ledger.label,
                    ledgerBadge: ledger.shortBadge,
                    nodeRef: `${ledger.id}/${r.project_id}/n${r.id}`,
                }));
            }));
            const merged = [];
            for (const item of settled) {
                if (item.status === 'fulfilled') merged.push(...item.value);
            }
            merged.sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0));
            return merged.slice(0, limit);
        }
        const ledger = await this.resolveLedger(ledgerId);
        const rows = await this.getForge().searchHistory({
            ...filters,
            dbPath: ledger.id === PRIMARY_LEDGER_ID ? null : ledger.dbPath,
        });
        return rows.map(r => ({
            ...r,
            ledgerId: ledger.id,
            ledgerLabel: ledger.label,
            ledgerBadge: ledger.shortBadge,
            nodeRef: `${ledger.id}/${r.project_id}/n${r.id}`,
        }));
    }

    async getBatchNodes(projectId, batchId, { ledgerId = PRIMARY_LEDGER_ID } = {}) {
        const ledger = await this.resolveLedger(ledgerId);
        return this.getForge().getBatchNodes(projectId, batchId, {
            dbPath: ledger.id === PRIMARY_LEDGER_ID ? null : ledger.dbPath,
        });
    }

    async getBatchNodesBulk(projectId, batchIds = [], { ledgerId = PRIMARY_LEDGER_ID } = {}) {
        const ledger = await this.resolveLedger(ledgerId);
        return this.getForge().getBatchNodesBulk(projectId, batchIds, {
            dbPath: ledger.id === PRIMARY_LEDGER_ID ? null : ledger.dbPath,
        });
    }

    async getNodeDetail(projectId, nodeId, { ledgerId = PRIMARY_LEDGER_ID } = {}) {
        const ledger = await this.resolveLedger(ledgerId);
        const detail = await this.getForge().getNodeDetail(projectId, nodeId, {
            dbPath: ledger.id === PRIMARY_LEDGER_ID ? null : ledger.dbPath,
            ledgerId: ledger.id,
        });
        return {
            ...detail,
            ledgerId: ledger.id,
            ledgerLabel: ledger.label,
            ledgerBadge: ledger.shortBadge,
            ledgerWritable: ledger.writable,
        };
    }

    async revertFile(payload = {}) {
        const p = payload && typeof payload === 'object' ? payload : {};
        const ledgerId = String(p.ledgerId || PRIMARY_LEDGER_ID).trim() || PRIMARY_LEDGER_ID;
        const base = {
            projectId: String(p.projectId || ''),
            nodeId: Number(p.nodeId),
            mode: p.mode === 'after' ? 'after' : 'before',
            signature: typeof p.signature === 'string' ? p.signature : '',
            reason: typeof p.reason === 'string' ? p.reason : '',
            dryRun: p.dryRun === true,
            force: p.force === true,
            ...(Object.prototype.hasOwnProperty.call(p, 'expectedHash') ? { expectedHash: p.expectedHash } : {}),
        };
        if (ledgerId === PRIMARY_LEDGER_ID) {
            return this.getForge().revertFileChange(base);
        }
        const ledger = await this.resolveLedger(ledgerId);
        return this.getForge().revertExternalFileChange({
            ...base,
            sourceLedger: ledger.id,
            sourceDbPath: ledger.dbPath,
        });
    }

    /** 跨已挂载联邦账本检索给定 projectId（供 FOCUS_KEY 深链跳转与主聊天窗状态胶囊只读兜底）。 */
    async resolveProjectAcrossLedgers(projectId, { preferredLedgerId = null, includeDeleted = true } = {}) {
        const targetId = String(projectId || '').trim();
        if (!targetId) return null;
        const ledgers = (await this.listLedgers({ probe: true })).filter(item => item.valid);
        const ordered = [];
        if (preferredLedgerId) {
            const hit = ledgers.find(l => l.id === preferredLedgerId);
            if (hit) ordered.push(hit);
        }
        for (const l of ledgers) {
            if (!ordered.includes(l)) ordered.push(l);
        }
        for (const ledger of ordered) {
            try {
                const detail = await this.getProject(targetId, { ledgerId: ledger.id, timelineLimit: 20 });
                if (detail?.project && (includeDeleted || !detail.project.deleted_at)) {
                    return { ledgerId: ledger.id, ledger, detail };
                }
            } catch { /* 该账本无此 projectId */ }
        }
        return null;
    }

    /** 验证目录确实归属于某个已挂载账本内的真实工程根目录（用于 adopt-workspace 安全前置授权）。 */
    async isKnownProjectDirectory(targetDir) {
        if (typeof targetDir !== 'string' || !targetDir.trim() || !path.isAbsolute(targetDir)) return false;
        const wantedKey = normalizePathKey(targetDir);
        const allProjects = await this.listProjects({ ledgerId: ALL_LEDGERS_ID, includeDeleted: true });
        return allProjects.some(proj => {
            const root = proj?.rootInfo?.root || proj?.root;
            return root && normalizePathKey(root) === wantedKey;
        });
    }

    /**
     * 跨库联合工程编组聚合视图（Composite Project Group）：
     * 一次性用 getBatchNodesBulk 拉齐 2..12 个成员工程的脉络节点，按 canonical_rel_path 对齐文件泳道，
     * 并执行哈希拓扑因果排序与跨工作树标注。
     */
    async getCompositeGroupView({ members = [], name = '联合工程编组', timelineLimit = 100 } = {}) {
        if (!Array.isArray(members) || !members.length) {
            throw new Error('联合工程编组至少需要选择 1 个工程。');
        }
        const uniqueMembers = [];
        const seen = new Set();
        for (const m of members) {
            const lid = String(m?.ledgerId || PRIMARY_LEDGER_ID).trim() || PRIMARY_LEDGER_ID;
            const pid = String(m?.projectId || '').trim();
            if (!pid || lid === ALL_LEDGERS_ID) continue;
            const key = `${lid}::${pid}`;
            if (seen.has(key)) continue;
            seen.add(key);
            uniqueMembers.push({ ledgerId: lid, projectId: pid });
            if (uniqueMembers.length >= 12) break;
        }
        if (!uniqueMembers.length) throw new Error('没有有效的编组成员工程。');

        const settled = await Promise.allSettled(uniqueMembers.map(async ({ ledgerId, projectId }) => {
            const detail = await this.getProject(projectId, { ledgerId, timelineLimit });
            const batchIds = (detail.timeline || []).map(b => Number(b.id)).filter(n => Number.isSafeInteger(n) && n > 0);
            const bulk = batchIds.length
                ? await this.getBatchNodesBulk(projectId, batchIds, { ledgerId })
                : { byBatch: {}, totalNodes: 0 };
            return { ledgerId, projectId, detail, byBatch: bulk.byBatch || {} };
        }));

        const memberProjects = [];
        const mergedTimeline = [];
        const mergedTodos = [];
        const contributorMap = new Map();
        const fileStatsMap = new Map();
        const swimlanesMap = new Map();
        const distinctRoots = new Set();
        let totalAdded = 0;
        let totalRemoved = 0;
        let totalNodes = 0;
        let earliestAt = null;
        let latestAt = null;

        for (const item of settled) {
            if (item.status !== 'fulfilled') continue;
            const { ledgerId, projectId, detail, byBatch } = item.value;
            const proj = detail.project;
            const physicalRoot = proj.rootInfo?.root || proj.root || '';
            const subpath = String(proj.subpath || '').trim();
            const subpathDepth = subpath.replace(/\\/g, '/').split('/').filter(Boolean).length;
            let repoBaseRoot = physicalRoot;
            for (let d = 0; d < subpathDepth && repoBaseRoot; d++) {
                repoBaseRoot = path.dirname(repoBaseRoot);
            }
            const wsAlias = proj.rootInfo?.workspaceAlias || proj.workspace_alias || path.basename(repoBaseRoot || physicalRoot);
            if (repoBaseRoot) distinctRoots.add(normalizePathKey(repoBaseRoot));
            memberProjects.push(proj);

            const todoById = new Map((detail.todos || []).map(t => [t.id, t]));
            for (const todo of detail.todos || []) {
                mergedTodos.push({
                    ...todo,
                    ledgerId,
                    ledgerBadge: proj.ledgerBadge,
                    projectId,
                    projectName: proj.name,
                });
            }

            for (const c of detail.contributors || []) {
                const cKey = c.maid || '__external__';
                const prev = contributorMap.get(cKey) || { maid: c.maid || null, batches: 0, added: 0, removed: 0, last_at: null, ledgers: new Set() };
                prev.batches += Number(c.batches) || 0;
                prev.added += Number(c.added) || 0;
                prev.removed += Number(c.removed) || 0;
                prev.ledgers.add(proj.ledgerBadge || ledgerId);
                if (!prev.last_at || String(c.last_at || '') > String(prev.last_at)) prev.last_at = c.last_at;
                contributorMap.set(cKey, prev);
            }

            const revertBySourceNode = new Map();
            for (const rev of detail.crossLedgerReverts || []) {
                if (ledgerId !== PRIMARY_LEDGER_ID && Number(rev.source_node_id) > 0) {
                    revertBySourceNode.set(Number(rev.source_node_id), rev);
                }
            }

            const batchesChrono = [...(detail.timeline || [])].reverse();
            for (const b of batchesChrono) {
                const batchRef = `${ledgerId}/${projectId}/b${b.id}`;
                const rawNodes = byBatch[String(b.id)] || [];
                const decoratedNodes = rawNodes.map(n => {
                    const canonicalPath = posixJoin(subpath, n.file_path);
                    const nodeRef = `${ledgerId}/${projectId}/n${n.id}`;
                    const todo = n.todo_id ? todoById.get(n.todo_id) : null;
                    const physicalFileAbs = physicalRoot
                        ? path.resolve(physicalRoot, ...String(n.file_path || '').split(/[/\\]+/).filter(Boolean))
                        : '';
                    return {
                        ...n,
                        nodeRef,
                        batchRef,
                        canonicalPath: canonicalPath || n.file_path,
                        physicalFileAbs,
                        ledgerId,
                        ledgerLabel: proj.ledgerLabel,
                        ledgerBadge: proj.ledgerBadge,
                        projectId,
                        projectName: proj.name,
                        physicalRoot,
                        repoBaseRoot,
                        workspaceAlias: wsAlias,
                        _batchReason: b.reason || '',
                        _batchMaid: b.maid || null,
                        _todoSeq: todo?.seq || null,
                        _todoTitle: todo?.title || null,
                        _crossRevert: revertBySourceNode.get(Number(n.id)) || null,
                    };
                });

                for (const dn of decoratedNodes) {
                    totalNodes += 1;
                    totalAdded += Number(dn.added) || 0;
                    totalRemoved += Number(dn.removed) || 0;
                    if (dn.created_at && (!earliestAt || dn.created_at < earliestAt)) earliestAt = dn.created_at;
                    if (dn.created_at && (!latestAt || dn.created_at > latestAt)) latestAt = dn.created_at;

                    const laneKey = dn.canonicalPath || '(未知文件)';
                    if (!swimlanesMap.has(laneKey)) swimlanesMap.set(laneKey, []);
                    swimlanesMap.get(laneKey).push(dn);

                    const fsEntry = fileStatsMap.get(laneKey) || {
                        file_path: laneKey,
                        edits: 0,
                        added: 0,
                        removed: 0,
                        last_node: dn.id,
                        last_node_ref: dn.nodeRef,
                        last_at: dn.created_at,
                        ledgers: new Set(),
                        projects: new Set(),
                    };
                    fsEntry.edits += 1;
                    fsEntry.added += Number(dn.added) || 0;
                    fsEntry.removed += Number(dn.removed) || 0;
                    fsEntry.ledgers.add(proj.ledgerBadge || ledgerId);
                    fsEntry.projects.add(`${proj.ledgerBadge}:${projectId}`);
                    if (!fsEntry.last_at || String(dn.created_at || '') >= String(fsEntry.last_at)) {
                        fsEntry.last_at = dn.created_at;
                        fsEntry.last_node = dn.id;
                        fsEntry.last_node_ref = dn.nodeRef;
                    }
                    fileStatsMap.set(laneKey, fsEntry);
                }

                mergedTimeline.push({
                    ...b,
                    batchRef,
                    ledgerId,
                    ledgerLabel: proj.ledgerLabel,
                    ledgerBadge: proj.ledgerBadge,
                    projectId,
                    projectName: proj.name,
                    files: decoratedNodes.length
                        ? [...new Set(decoratedNodes.map(n => n.canonicalPath))]
                        : (b.files || []).map(f => posixJoin(subpath, f) || f),
                    nodes: decoratedNodes,
                });
            }
        }

        mergedTimeline.sort((a, b) => (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0));

        const multiWorktree = distinctRoots.size > 1;
        const excludeGroupMembers = new Set(uniqueMembers.map(m => `${m.ledgerId}::${m.projectId}`));
        const lanes = [];
        const compositeProbes = [];
        for (const [file, laneNodes] of swimlanesMap.entries()) {
            const ordered = orderSwimlaneNodes(laneNodes);
            compositeProbes.push(...extractProvenanceProbesFromLane(ordered, { excludeProjects: excludeGroupMembers }));
            const ledgersTouched = [...new Set(ordered.map(n => n.ledgerBadge || n.ledgerId))];
            lanes.push({
                file,
                crossFrontend: ledgersTouched.length > 1,
                ledgers: ledgersTouched,
                nodes: ordered,
            });
        }
        if (compositeProbes.length) {
            const stitchedMap = await this._resolveProvenanceProbes(compositeProbes);
            for (const lane of lanes) {
                lane.nodes = lane.nodes.map(n => {
                    const prov = stitchedMap.get(n.nodeRef);
                    return prov ? { ...n, provenance: prov } : n;
                });
            }
        }

        const files = [...fileStatsMap.values()]
            .map(f => ({
                ...f,
                ledgers: [...f.ledgers],
                projects: [...f.projects],
                crossFrontend: f.ledgers.size > 1,
            }))
            .sort((a, b) => (Date.parse(b.last_at || '') || 0) - (Date.parse(a.last_at || '') || 0));

        const contributors = [...contributorMap.values()]
            .map(c => ({ ...c, ledgers: [...c.ledgers] }))
            .sort((a, b) => b.batches - a.batches);

        const doneTodos = mergedTodos.filter(t => t.status === 'done').length;

        return {
            isCompositeGroup: true,
            multiWorktree,
            groupName: String(name || '联合工程编组'),
            members: memberProjects,
            project: {
                id: `group:${uniqueMembers.map(m => `${m.ledgerId}_${m.projectId}`).join('+')}`,
                name: String(name || '联合工程编组'),
                status: memberProjects.some(p => p.status === 'active') ? 'active' : 'accepted',
                created_at: earliestAt,
                updated_at: latestAt,
                progress: {
                    done: doneTodos,
                    total: mergedTodos.length,
                    text: mergedTodos.length ? `${doneTodos}/${mergedTodos.length}` : '无',
                },
                stats: {
                    nodeCount: totalNodes,
                    fileCount: files.length,
                    added: totalAdded,
                    removed: totalRemoved,
                    lastAt: latestAt,
                },
                rootInfo: {
                    writable: false,
                    blockedReason: '联合编组全景视图：点开任意具体节点后按该节点所属工程的工作区权限执行回退',
                    workspaceAlias: [...new Set(memberProjects.map(p => p.rootInfo?.workspaceAlias || p.workspace_alias).filter(Boolean))].join(' + ') || '-',
                    root: multiWorktree ? `跨 ${distinctRoots.size} 个工作树合流` : (memberProjects[0]?.rootInfo?.root || memberProjects[0]?.root || '-'),
                },
            },
            todos: mergedTodos,
            contributors,
            files,
            timeline: mergedTimeline,
            timelineHasMore: false,
            lanes,
        };
    }

    // ---------- 阶段三：跨账本 SHA-256 32 跳因果溯源缝合器 ----------

    async _resolveProvenanceProbes(probes = []) {
        const out = new Map();
        if (!Array.isArray(probes) || !probes.length) return out;
        const cappedProbes = probes.slice(0, 96);
        const states = [];
        for (const probe of cappedProbes) {
            if (probe.unqueryableEmptyHash || !isNonEmptySha256(probe.targetHash)) {
                if (probe.kind !== 'initial_base') {
                    out.set(probe.probeKey, {
                        kind: probe.kind,
                        status: 'unattributed',
                        startHash: probe.startHash,
                        targetHash: probe.targetHash,
                        earliestReachedHash: probe.targetHash,
                        unattributedPrefixGap: false,
                        truncatedAtMaxHops: false,
                        hopCount: 0,
                        ledgers: [],
                        maids: [],
                        affinity: null,
                        hops: [],
                    });
                }
                continue;
            }
            states.push({
                probe,
                cursorHash: probe.targetHash,
                visited: new Set([probe.targetHash]),
                hops: [],
                done: false,
                status: 'unattributed',
                truncatedAtMaxHops: false,
            });
        }
        if (!states.length) return out;

        const forge = this.getForge();
        const ledgers = (await this.listLedgers({ probe: true })).filter(item => item.valid);
        if (!ledgers.length) return out;

        const queriedHashes = new Set();
        const byAfterHash = new Map();

        const fetchHashWave = async (rawHashes) => {
            const batch = [];
            for (const h of rawHashes) {
                if (!isNonEmptySha256(h) || queriedHashes.has(h)) continue;
                queriedHashes.add(h);
                batch.push(h);
                if (batch.length >= 128) break;
            }
            if (!batch.length) return;
            const limit = Math.min(500, Math.max(120, batch.length * 4));
            const settled = await Promise.allSettled(ledgers.map(async (ledger) => {
                const rows = await forge.findNodesByAfterHash(batch, {
                    limit,
                    dbPath: ledger.dbPath,
                });
                return { ledger, rows: Array.isArray(rows) ? rows : [] };
            }));
            for (const item of settled) {
                if (item.status !== 'fulfilled') continue;
                const { ledger, rows } = item.value;
                for (const row of rows) {
                    const key = typeof row.after_hash === 'string' ? row.after_hash.trim().toLowerCase() : '';
                    if (!isNonEmptySha256(key)) continue;
                    if (!byAfterHash.has(key)) byAfterHash.set(key, []);
                    byAfterHash.get(key).push({
                        ...row,
                        ledgerId: ledger.id,
                        ledgerLabel: ledger.label,
                        ledgerBadge: ledger.shortBadge || shortBadgeOf(ledger.id, ledger.label),
                    });
                }
            }
        };

        for (let depth = 0; depth < MAX_PROVENANCE_HOPS; depth++) {
            const active = states.filter(s => !s.done);
            if (!active.length) break;
            const wave = [...new Set(active.map(s => s.cursorHash).filter(h => isNonEmptySha256(h) && !queriedHashes.has(h)))];
            if (wave.length) await fetchHashWave(wave);

            for (const s of active) {
                const rawCandidates = byAfterHash.get(s.cursorHash) || [];
                const probeTs = Date.parse(s.probe.createdAt || '') || 0;
                const scored = [];
                for (const cand of rawCandidates) {
                    const evalRes = evaluateCandidateAffinity(s.probe, cand);
                    if (!evalRes) continue;
                    const candBefore = cand.before_hash ? String(cand.before_hash).trim().toLowerCase() : null;
                    const closesBridge = Boolean(s.probe.startHash && candBefore === s.probe.startHash);
                    const crossLedger = cand.ledgerId !== s.probe.ledgerId;
                    const candTs = Date.parse(cand.created_at || '') || 0;
                    const notFuture = !probeTs || !candTs || candTs <= probeTs + 10_000;
                    scored.push({
                        cand,
                        affinity: evalRes.affinity,
                        score: evalRes.score,
                        closesBridge,
                        crossLedger,
                        notFuture,
                        candTs,
                    });
                }
                if (!scored.length) {
                    s.done = true;
                    s.status = s.hops.length > 0 ? 'partial' : 'unattributed';
                    continue;
                }
                scored.sort((a, b) => {
                    if (a.score !== b.score) return b.score - a.score;
                    if (a.closesBridge !== b.closesBridge) return a.closesBridge ? -1 : 1;
                    if (a.notFuture !== b.notFuture) return a.notFuture ? -1 : 1;
                    if (a.crossLedger !== b.crossLedger) return a.crossLedger ? -1 : 1;
                    return b.candTs - a.candTs;
                });
                const winner = scored[0];
                const cand = winner.cand;
                const hopBefore = cand.before_hash ? String(cand.before_hash).trim().toLowerCase() : null;
                const hopAfter = String(cand.after_hash).trim().toLowerCase();
                const hop = {
                    ledgerId: cand.ledgerId,
                    ledgerLabel: cand.ledgerLabel,
                    ledgerBadge: cand.ledgerBadge,
                    projectId: cand.project_id,
                    projectName: cand.project_name || cand.project_id,
                    batchId: cand.batch_id != null ? Number(cand.batch_id) : null,
                    nodeId: Number(cand.id),
                    nodeRef: `${cand.ledgerId}/${cand.project_id}/n${cand.id}`,
                    maid: cand.maid || null,
                    op: cand.op,
                    filePath: cand.file_path,
                    beforeHash: hopBefore,
                    afterHash: hopAfter,
                    reason: String(cand.effective_reason || cand.reason || cand.batch_reason || cand.summary || '').trim(),
                    added: Number(cand.added) || 0,
                    removed: Number(cand.removed) || 0,
                    createdAt: cand.created_at || null,
                    affinity: winner.affinity,
                };
                s.hops.unshift(hop);

                if (s.probe.startHash !== null && hopBefore === s.probe.startHash) {
                    s.status = 'complete';
                    s.done = true;
                    continue;
                }
                if (s.probe.kind === 'initial_base' && (!hopBefore || hop.op === 'create')) {
                    s.status = 'complete';
                    s.done = true;
                    continue;
                }
                if (hopBefore && isNonEmptySha256(hopBefore) && !s.visited.has(hopBefore)) {
                    s.visited.add(hopBefore);
                    s.cursorHash = hopBefore;
                } else {
                    s.status = s.probe.kind === 'initial_base' ? 'complete' : 'partial';
                    s.done = true;
                }
            }
        }

        for (const s of states) {
            if (!s.done) {
                s.done = true;
                s.truncatedAtMaxHops = true;
                s.status = s.probe.kind === 'initial_base' ? 'complete' : 'partial';
            }
            if (s.probe.kind === 'initial_base' && s.status === 'unattributed') {
                continue;
            }
            out.set(s.probe.probeKey, {
                kind: s.probe.kind,
                status: s.status,
                startHash: s.probe.startHash,
                targetHash: s.probe.targetHash,
                earliestReachedHash: s.hops.length ? s.hops[0].beforeHash : s.probe.targetHash,
                unattributedPrefixGap: s.status === 'partial' && s.hops.length > 0 && s.probe.kind !== 'initial_base',
                truncatedAtMaxHops: Boolean(s.truncatedAtMaxHops),
                hopCount: s.hops.length,
                ledgers: [...new Set(s.hops.map(h => h.ledgerBadge || h.ledgerId))],
                maids: [...new Set(s.hops.map(h => h.maid).filter(Boolean))],
                affinity: s.hops.some(h => h.affinity === 'worktree-cousin')
                    ? 'worktree-cousin'
                    : (s.hops[0]?.affinity || null),
                hops: s.hops,
            });
        }
        return out;
    }

    /**
     * 对单个工程（主权库或外部账本）内的 external 漂移节点与同文件快照断档（hashGap）执行最多 32 跳跨账本因果缝合。
     * @param {object} payload
     * @param {string} [payload.ledgerId='vchat']
     * @param {string} payload.projectId
     * @param {Array<object>} [payload.nodes] 前端已拉取的扁平节点快照（省略时由后端自行批量加载）
     */
    async stitchProjectProvenance({ ledgerId = PRIMARY_LEDGER_ID, projectId, nodes = null } = {}) {
        const lid = String(ledgerId || PRIMARY_LEDGER_ID).trim() || PRIMARY_LEDGER_ID;
        const pid = String(projectId || '').trim();
        if (!pid) throw new Error('stitchProjectProvenance 需要 projectId。');
        const detail = await this.getProject(pid, { ledgerId: lid, timelineLimit: 100 });
        const proj = detail.project;
        const physicalRoot = proj.rootInfo?.root || proj.root || '';
        const subpath = String(proj.subpath || '').trim();
        const repoBaseRoot = repoBaseRootOf(physicalRoot, subpath);
        const wsAlias = proj.rootInfo?.workspaceAlias || proj.workspace_alias || path.basename(repoBaseRoot || physicalRoot);

        let rawList = Array.isArray(nodes) ? nodes : null;
        if (!rawList) {
            const batchesChrono = [...(detail.timeline || [])].reverse();
            const batchIds = batchesChrono.map(b => Number(b.id)).filter(n => Number.isSafeInteger(n) && n > 0);
            const bulk = batchIds.length
                ? await this.getBatchNodesBulk(pid, batchIds, { ledgerId: lid })
                : { byBatch: {} };
            rawList = [];
            for (const b of batchesChrono) {
                for (const n of (bulk.byBatch?.[String(b.id)] || [])) {
                    rawList.push(n);
                }
            }
        }

        const byFile = new Map();
        for (const n of rawList) {
            const filePath = String(n.file_path || '');
            const canonicalPath = posixJoin(subpath, filePath) || filePath;
            const physicalFileAbs = physicalRoot
                ? path.resolve(physicalRoot, ...filePath.split(/[/\\]+/).filter(Boolean))
                : '';
            const nodeRef = n.nodeRef || `${lid}/${pid}/n${n.id}`;
            const decorated = {
                ...n,
                ledgerId: lid,
                projectId: pid,
                nodeRef,
                canonicalPath,
                physicalRoot,
                physicalFileAbs,
                repoBaseRoot,
                workspaceAlias: wsAlias,
            };
            if (!byFile.has(filePath)) byFile.set(filePath, []);
            byFile.get(filePath).push(decorated);
        }

        const excludeSelf = new Set([`${lid}::${pid}`]);
        const allProbes = [];
        const hashGapRefs = [];
        for (const fileNodes of byFile.values()) {
            const ordered = orderSwimlaneNodes(fileNodes);
            for (const item of ordered) {
                if (item.hashGap) hashGapRefs.push(item.nodeRef);
            }
            allProbes.push(...extractProvenanceProbesFromLane(ordered, { excludeProjects: excludeSelf }));
        }

        const stitchedMap = await this._resolveProvenanceProbes(allProbes);
        return {
            ledgerId: lid,
            projectId: pid,
            hashGapNodeRefs: hashGapRefs,
            byNodeRef: Object.fromEntries(stitchedMap.entries()),
        };
    }

    // ---------- 阶段四：跨账本双快照 AST 符号差分与新鲜度门禁实况断链影响 ----------

    async getNodeDiffSymbols({ ledgerId = PRIMARY_LEDGER_ID, items = [] } = {}) {
        if (!Array.isArray(items) || !items.length) return { byKey: {} };
        const grouped = new Map();
        for (const item of items.slice(0, 64)) {
            if (!item || typeof item.key !== 'string' || !item.key) continue;
            const lid = String(item.ledgerId || ledgerId || PRIMARY_LEDGER_ID).trim() || PRIMARY_LEDGER_ID;
            if (!grouped.has(lid)) grouped.set(lid, []);
            grouped.get(lid).push({
                key: item.key,
                filePath: String(item.filePath || ''),
                beforeHash: item.beforeHash || null,
                afterHash: item.afterHash || null,
            });
        }
        const forge = this.getForge();
        const merged = {};
        const settled = await Promise.allSettled([...grouped.entries()].map(async ([lid, groupItems]) => {
            if (lid === PRIMARY_LEDGER_ID) {
                return forge.getNodeDiffSymbols(groupItems, { dbPath: null });
            }
            const ledger = await this.resolveLedger(lid);
            return forge.getNodeDiffSymbols(groupItems, { dbPath: ledger.dbPath });
        }));
        for (const res of settled) {
            if (res.status !== 'fulfilled') continue;
            const byKey = res.value?.byKey;
            if (byKey && typeof byKey === 'object') {
                Object.assign(merged, byKey);
            }
        }
        return { byKey: merged };
    }

    async scanWriteImpact(projectId, { ledgerId = PRIMARY_LEDGER_ID } = {}) {
        const lid = String(ledgerId || PRIMARY_LEDGER_ID).trim() || PRIMARY_LEDGER_ID;
        if (lid === ALL_LEDGERS_ID) {
            throw new Error('实况断链扫描需要选定具体工程账本。');
        }
        const forge = this.getForge();
        if (lid === PRIMARY_LEDGER_ID) {
            return forge.scanWriteImpact(projectId, { dbPath: null });
        }
        const ledger = await this.resolveLedger(lid);
        return forge.scanWriteImpact(projectId, { dbPath: ledger.dbPath });
    }

    // ---------- 外部账本双擎水位脉冲监听（目录事件去抖 + 2s data_version/maxBatchId 极轻轮询） ----------

    watchLedger(ledgerId) {
        const id = String(ledgerId || '').trim();
        if (!id || id === PRIMARY_LEDGER_ID) return;
        if (id === ALL_LEDGERS_ID) {
            this.listLedgers({ probe: false }).then(list => {
                for (const item of list) {
                    if (item.id !== PRIMARY_LEDGER_ID && item.exists) this.watchLedger(item.id);
                }
            }).catch(() => {});
            return;
        }
        if (this._watchers.has(id)) return;
        const record = {
            fsWatcher: null,
            timer: null,
            debounceTimer: null,
            dbPath: null,
            lastWatermark: null,
            checking: false,
            disposed: false,
        };
        this._watchers.set(id, record);

        const checkPulse = async () => {
            if (record.disposed || record.checking || !record.dbPath) return;
            record.checking = true;
            try {
                const sinceBatchId = record.lastWatermark ? Number(record.lastWatermark.maxBatchId) || 0 : null;
                const wm = await this.getForge().watermark({ dbPath: record.dbPath, sinceBatchId });
                if (record.disposed || !wm) return;
                const prev = record.lastWatermark;
                record.lastWatermark = wm;
                if (!prev) return;
                const advanced = wm.maxBatchId !== prev.maxBatchId
                    || wm.maxNodeId !== prev.maxNodeId
                    || wm.maxUpdatedAt !== prev.maxUpdatedAt
                    || wm.totalProjectCount !== prev.totalProjectCount;
                if (advanced) {
                    this.events.emit('changed', {
                        timestamp: Date.now(),
                        action: 'external:wal-advance',
                        ledgerId: id,
                        projectIds: Array.isArray(wm.changedProjectIds) && wm.changedProjectIds.length ? wm.changedProjectIds : null,
                        watermark: wm,
                    });
                }
            } catch { /* 外部进程正在重启或瞬时繁忙，下一拍自动重探 */ }
            finally { record.checking = false; }
        };

        const scheduleDebouncedCheck = () => {
            if (record.disposed) return;
            clearTimeout(record.debounceTimer);
            record.debounceTimer = setTimeout(() => { void checkPulse(); }, FS_DEBOUNCE_MS);
        };

        this.resolveLedger(id).then(ledger => {
            if (record.disposed || !ledger?.dbPath) return;
            record.dbPath = ledger.dbPath;
            const dir = path.dirname(ledger.dbPath);
            const base = path.basename(ledger.dbPath).toLowerCase();
            try {
                record.fsWatcher = fs.watch(dir, (_eventType, filename) => {
                    if (!filename) { scheduleDebouncedCheck(); return; }
                    const lower = String(filename).toLowerCase();
                    if (lower === base || lower === `${base}-wal` || lower.startsWith(base)) {
                        scheduleDebouncedCheck();
                    }
                });
                record.fsWatcher.on?.('error', () => {});
            } catch { /* 目录监听不可用时由 2s 水位脉冲兜底 */ }
            record.timer = setInterval(() => { void checkPulse(); }, WAL_PULSE_INTERVAL_MS);
            record.timer.unref?.();
            void checkPulse();
        }).catch(() => {
            this.unwatchLedger(id);
        });
    }

    unwatchLedger(ledgerId) {
        const id = String(ledgerId || '').trim();
        if (id === ALL_LEDGERS_ID) {
            for (const key of [...this._watchers.keys()]) this.unwatchLedger(key);
            return;
        }
        const record = this._watchers.get(id);
        if (!record) return;
        this._watchers.delete(id);
        record.disposed = true;
        clearTimeout(record.debounceTimer);
        if (record.timer) clearInterval(record.timer);
        try { record.fsWatcher?.close?.(); } catch { /* ignore */ }
        if (record.dbPath) {
            this.getForge().externalEvict?.(record.dbPath)?.catch?.(() => {});
        }
    }

    dispose() {
        for (const key of [...this._watchers.keys()]) this.unwatchLedger(key);
        this._cachedCatalog.clear();
    }
}

module.exports = {
    PRIMARY_LEDGER_ID,
    ALL_LEDGERS_ID,
    EMPTY_FILE_SHA256,
    MAX_PROVENANCE_HOPS,
    STACK_LAYERS,
    classifyStackLayer,
    LedgerRegistry,
    orderSwimlaneNodes,
    posixJoin,
    normalizePathKey,
};
