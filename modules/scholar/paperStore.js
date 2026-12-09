'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const Database = require('better-sqlite3');

const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const HASH = /^[a-f0-9]{64}$/;
const KINDS = new Set(['pdf', 'tex', 'html', 'tei']);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const readJSON = file => JSON.parse(fs.readFileSync(file, 'utf8'));

const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\s*\.|$)/i;
const invalidChar = ch => ch.charCodeAt(0) < 32 || '<>:"/\\|?*'.includes(ch);
const portable = name => name && !/[ .]$/.test(name) && !reserved.test(name) && ![...name].some(invalidChar) && Buffer.byteLength(name) <= 255;
function fileStem(value, max = 100) {
    let name = [...String(value)].map(ch => invalidChar(ch) ? ' ' : ch).join('').trim().replace(/[ .]+$/g, '');
    if (reserved.test(name)) name = `_${name}`;
    let result = '', size = 0;
    for (const ch of name) {
        size += Buffer.byteLength(ch);
        if (size > max) break;
        result += ch;
    }
    return result.trimEnd().replace(/[ .]+$/g, '') || '未命名文献';
}

function resolveInside(root, relative) {
    if (typeof relative !== 'string') throw new Error('制品路径无效');
    const parts = relative.split('/');
    if (!parts.every(portable)) throw new Error('制品路径无效');
    let target = root;
    for (const part of parts) {
        target = path.join(target, part);
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (stat?.isSymbolicLink()) throw new Error('馆藏不跟随符号链接');
    }
    return target;
}

function atomicJSON(file, data) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
        fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', flush: true });
        fs.renameSync(temp, file);
    } finally { fs.rmSync(temp, { force: true }); }
}

async function put(file, bytes) {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const temp = path.join(path.dirname(file), `.${randomUUID()}.tmp`);
    try {
        await fsp.writeFile(temp, bytes, { flag: 'wx' });
        await fsp.rename(temp, file);
    } finally { await fsp.rm(temp, { force: true }); }
}

function createPaperStore(root) {
    fs.mkdirSync(root, { recursive: true });
    root = fs.realpathSync(root);
    const papers = resolveInside(root, 'papers');
    const folderFile = resolveInside(root, 'categories.json');
    fs.mkdirSync(papers, { recursive: true });
    const byId = new Map();
    const warnings = [];
    function paperPath(id, relative) {
        if (typeof id !== 'string' || !ID.test(id)) throw new Error('馆藏 ID 无效');
        return resolveInside(papers, `${id}/${relative}`);
    }
    for (const entry of fs.readdirSync(papers, { withFileTypes: true })) {
        if (!entry.isDirectory() || !ID.test(entry.name)) continue;
        try {
            const item = readJSON(paperPath(entry.name, 'paper.json'));
            if (item.schemaVersion !== 1 || item.id !== entry.name || !Array.isArray(item.records) || !item.records.length
                || item.records.some(row => !row || typeof row.title !== 'string' || typeof row.abstract !== 'string'
                    || !Array.isArray(row.authors) || !Array.isArray(row.tags))
                || !Array.isArray(item.artifacts) || item.artifacts.some(a => !a || !KINDS.has(a.kind) || !HASH.test(a.hash)
                    || typeof a.revision !== 'string' || typeof a.path !== 'string' || !a.path.startsWith('sources/'))
                || !(item.category === null || typeof item.category === 'string')
                || (item.localTags != null && (!Array.isArray(item.localTags) || item.localTags.length > 32
                    || item.localTags.some(tag => typeof tag !== 'string' || !tag.trim() || tag.length > 64)))) throw new Error('无效清单');
            byId.set(item.id, item);
        } catch (error) { if (error.code !== 'ENOENT') warnings.push(`无法载入馆藏 ${entry.name}：${error.message}`); }
    }
    let categories;
    try { categories = readJSON(folderFile); }
    catch (error) { if (error.code !== 'ENOENT') throw error; categories = []; }
    if (!Array.isArray(categories) || categories.some(row => !row || !Number.isSafeInteger(row.id) || row.id < 1 || typeof row.name !== 'string')) throw new Error('馆藏分类索引无效');
    for (const { category } of byId.values()) if (category !== null && !categories.some(row => row.name === category)) addCategory(category);

    function addCategory(name) {
        const existing = categories.find(row => row.name === name);
        if (existing) return existing.id;
        const id = categories.reduce((max, row) => Math.max(max, row.id), 0) + 1;
        const next = [...categories, { id, name }];
        atomicJSON(folderFile, next);
        categories = next;
        return id;
    }
    function folders() { return categories.map(row => ({ ...row })).sort((a, b) => a.name.localeCompare(b.name)); }
    function get(id) { return byId.get(id); }
    function commit(item) {
        atomicJSON(paperPath(item.id, 'paper.json'), item);
        byId.set(item.id, item);
        return item;
    }
    function save(id, records) {
        return commit({ ...get(id), schemaVersion: 1, id, records,
            category: get(id)?.category ?? null, artifacts: get(id)?.artifacts ?? [], created: get(id)?.created ?? Date.now() });
    }
    const archive = async ({ id, revision, kind, hash, title, originalName, bytes, projection, markdown, initialRecords }) => {
        const edition = `${fileStem(revision, 38)}-${digest(revision).slice(0, 8)}`;
        const versionDir = `${edition}/${kind}-${hash.slice(0, 20)}`;
        const ext = kind === 'tex' && bytes[0] === 0x1f && bytes[1] === 0x8b ? '.tar.gz'
            : kind === 'tex' && bytes.subarray(0, 4).toString('hex') === '504b0304' ? '.zip' : `.${kind}`;
        const name = portable(originalName) ? originalName : `${fileStem(title)}${ext}`;
        const relative = `sources/${versionDir}/${name}`;
        const target = paperPath(id, relative);
        if (fs.existsSync(target)) {
            if (digest(await fsp.readFile(target)) !== hash) throw new Error('归档路径已有不同内容，未覆盖');
        } else await put(target, bytes);
        const artifact = { revision, kind, hash, path: relative, originalName: originalName ?? null, size: bytes.length };
        if (projection) {
            const folder = `readings/${versionDir}`;
            artifact.reading = { markdown: `${folder}/${fileStem(title, 90)}.md`, blocks: `${folder}/blocks.json` };
            await put(paperPath(id, artifact.reading.blocks), JSON.stringify(projection));
            await put(paperPath(id, artifact.reading.markdown), markdown);
        }
        const current = get(id) ?? (initialRecords && { schemaVersion: 1, id, records: initialRecords, category: null, artifacts: [], created: Date.now() });
        if (!current) throw new Error('馆藏条目不存在');
        commit({ ...current, artifacts: [artifact, ...current.artifacts.filter(a => a.hash !== hash || a.kind !== kind || a.revision !== revision)] });
        return artifact;
    };

    const verified = new Map();
    function matchesHash(file, stat, artifact) {
        if (!stat.isFile() || stat.size !== artifact.size || stat.size > 80 * 1024 * 1024) return false;
        const stamp = `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${artifact.hash}`;
        if (verified.get(file) === stamp) return true;
        if (digest(fs.readFileSync(file)) !== artifact.hash) return false;
        if (verified.size >= 512) verified.delete(verified.keys().next().value);
        verified.set(file, stamp);
        return true;
    }
    function asset(id, artifact) {
        const target = paperPath(id, artifact.path);
        const existing = fs.statSync(target, { throwIfNoEntry: false });
        if (existing) {
            if (!matchesHash(target, existing, artifact)) throw new Error('归档文件已变更，未作为原版本读取');
            return target;
        }
        const folder = path.posix.dirname(artifact.path);
        let entries;
        try { entries = fs.readdirSync(paperPath(id, folder), { withFileTypes: true }); }
        catch (error) {
            if (error.code !== 'ENOENT') throw error;
            throw new Error('归档文件缺失，请恢复原件');
        }
        const suffix = path.extname(target).toLowerCase();
        const matches = [];
        for (const entry of entries || []) {
            if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== suffix) continue;
            const candidate = paperPath(id, `${folder}/${entry.name}`);
            if (matchesHash(candidate, fs.statSync(candidate), artifact)) matches.push(entry.name);
            if (matches.length > 1) throw new Error('发现多个同内容制品，无法确认改名');
        }
        if (!matches.length) throw new Error('归档文件缺失，请恢复原件');
        const relative = `${folder}/${matches[0]}`;
        const current = get(id);
        commit({ ...current, artifacts: current.artifacts.map(a => a === artifact ? { ...a, path: relative } : a) });
        return paperPath(id, relative);
    }

    function withReview(id, write, run) {
        const file = paperPath(id, 'review/review.sqlite');
        if (!write && !fs.existsSync(file)) return run(null);
        if (write) fs.mkdirSync(path.dirname(file), { recursive: true });
        const db = new Database(file, { readonly: !write });
        try {
            if (write) db.exec(`CREATE TABLE IF NOT EXISTS discussion (seq INTEGER PRIMARY KEY, hash TEXT NOT NULL, kind TEXT NOT NULL,
                type TEXT NOT NULL, target INTEGER, author TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL);
                CREATE INDEX IF NOT EXISTS discussion_version ON discussion(hash, kind, seq);`);
            return run(db);
        } finally { db.close(); }
    }
    return { get, forget:id=>byId.delete(id), all: () => [...byId.values()], warnings, commit, save, archive, asset, paperPath, withReview, folders, addCategory };
}
module.exports = { createPaperStore, digest, put };
