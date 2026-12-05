'use strict';
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID, createHash } = require('node:crypto');
const Database = require('better-sqlite3');
const { sources, structured, versionNumber, baseArxiv } = require('./sources');

const identity = row => [ `${row.source}:${row.id}`, row.doi && `doi:${row.doi}`,
    row.arxiv && `arxiv:${baseArxiv(row.arxiv)}` ].filter(Boolean);
const recordKey = row => `${row.source}:${row.id}:${row.arxiv || ''}`;
const mergeRecords = (...groups) => [...new Map(groups.flat().map(row => [recordKey(row), row])).values()];
function groupResults(rows) {
    const groups = [];
    for (const row of rows) {
        const keys = new Set(identity(row));
        const matches = groups.filter(group => group.some(item => identity(item).some(key => keys.has(key))));
        for (const match of matches) groups.splice(groups.indexOf(match), 1);
        groups.push(mergeRecords(...matches, [row]));
    }
    return groups;
}
function preferred(rows) {
    return [...rows].sort((a, b) => Number(b.source === 'arxiv') - Number(a.source === 'arxiv') || versionNumber(b.arxiv) - versionNumber(a.arxiv))[0];
}

const READING_SUFFIX = '.reading-v4.json';
function createLibrary({ root, key, provider = sources({ key }) }) {
    const files = path.join(root, 'objects');
    fs.mkdirSync(files, { recursive: true });
    const db = new Database(path.join(root, 'library.sqlite'));
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.exec(`CREATE TABLE IF NOT EXISTS folder (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS paper (id TEXT PRIMARY KEY, rows TEXT NOT NULL, folder INTEGER REFERENCES folder(id));
        CREATE TABLE IF NOT EXISTS alias (key TEXT PRIMARY KEY, paper TEXT NOT NULL REFERENCES paper(id));
        CREATE TABLE IF NOT EXISTS artifact (paper TEXT NOT NULL REFERENCES paper(id), revision TEXT NOT NULL,
            kind TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(paper, revision, kind, hash));
        CREATE TABLE IF NOT EXISTS discussion (seq INTEGER PRIMARY KEY, paper TEXT NOT NULL REFERENCES paper(id),
            hash TEXT NOT NULL, kind TEXT NOT NULL, type TEXT NOT NULL, target INTEGER, author TEXT NOT NULL, text TEXT NOT NULL, created INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS discussion_version ON discussion(paper, hash, kind, seq);`);
    const found = new Map();
    const pending = new Map();
    const aliases = db.prepare('SELECT paper FROM alias WHERE key = ?');
    const artifacts = db.prepare('SELECT revision, kind, hash FROM artifact WHERE paper = ? ORDER BY rowid DESC');
    const getPaper = db.prepare('SELECT * FROM paper WHERE id = ?');
    const folders = db.prepare('SELECT * FROM folder ORDER BY name');
    const view = item => ({ id: item.id, folder: item.folder, record: preferred(JSON.parse(item.rows)), artifacts: artifacts.all(item.id) });
    function paper(id) { const value = getPaper.get(String(id)); if (!value) throw new Error('馆藏条目不存在'); return value; }
    function owner(rows) {
        return [...new Set(rows.flatMap(identity).map(key => aliases.get(key)?.paper).filter(Boolean))];
    }
    async function search({ query, page = 1 } = {}) {
        query = typeof query === 'string' ? query.trim().slice(0, 300) : '';
        if (!query || !Number.isInteger(page) || page < 1 || page > 100) throw new Error('请输入有效检索词与页码');
        const results = await Promise.allSettled([provider.searchArxiv(query, page), provider.searchOpenAlex(query, page)]);
        const warnings = results.flatMap((result, i) => result.status === 'rejected' ? [`${i ? 'OpenAlex' : 'arXiv'}：${result.reason?.message || '检索失败'}`] : []);
        const groups = groupResults(results.flatMap(result => result.status === 'fulfilled' ? result.value : []));
        const items = groups.map(rows => {
            const token = randomUUID();
            found.set(token, rows);
            const [id] = owner(rows);
            return { token, record: preferred(rows), sources: [...new Set(rows.map(row => row.source))], saved: Boolean(id) };
        });
        while (found.size > 300) found.delete(found.keys().next().value);
        return { items, warnings, hasMore: results.some(result => result.status === 'fulfilled' && result.value.length >= 20) };
    }
    const save = db.transaction(token => {
        const rows = found.get(token);
        if (!rows) throw new Error('检索结果已失效，请重新搜索');
        const ids = owner(rows);
        if (ids.length > 1) throw new Error('来源关联到多条已有馆藏，未自动覆盖');
        const id = ids[0] || randomUUID();
        const old = getPaper.get(id);
        const combined = mergeRecords(old ? JSON.parse(old.rows) : [], rows);
        db.prepare('INSERT INTO paper (id, rows) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET rows=excluded.rows').run(id, JSON.stringify(combined));
        for (const key of combined.flatMap(identity)) db.prepare('INSERT OR IGNORE INTO alias VALUES (?, ?)').run(key, id);
        return view(paper(id));
    });
    function list({ query = '', folder = 'all' } = {}) {
        query = String(query).trim().slice(0, 300).toLowerCase();
        const items = db.prepare('SELECT * FROM paper WHERE (? = \'all\' OR folder IS ?) ORDER BY rowid DESC').all(String(folder), folder === 'none' ? null : Number(folder) || null);
        return { folders: folders.all(), items: items.map(view).filter(({ record: row }) => !query || [row.title, row.abstract, row.doi, ...row.authors, ...row.tags].some(value => String(value).toLowerCase().includes(query))) };
    }
    function createFolder(name) {
        name = typeof name === 'string' ? name.trim() : '';
        if (!name || name.length > 80) throw new Error('文件夹名称应为 1–80 个字符');
        db.prepare('INSERT OR IGNORE INTO folder(name) VALUES (?)').run(name);
        return folders.all();
    }
    function move({ id, folder }) {
        paper(id);
        if (folder !== null && (!Number.isSafeInteger(folder) || !db.prepare('SELECT id FROM folder WHERE id=?').get(folder))) throw new Error('分类不存在');
        db.prepare('UPDATE paper SET folder=? WHERE id=?').run(folder, id);
        return view(paper(id));
    }
    function asset(id, hash, kind) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || !['html','tei','pdf','tex'].includes(kind)) throw new Error('无效制品');
        const value = db.prepare('SELECT * FROM artifact WHERE paper=? AND hash=? AND kind=?').get(paper(id).id, hash, kind);
        if (!value) throw new Error('文件不属于此馆藏');
        return path.join(files, hash + (kind === 'pdf' ? '.pdf' : `.${kind}`));
    }
    async function put(hash, ext, bytes) {
        const target = path.join(files, hash + ext);
        const temp = target + `.${randomUUID()}.tmp`;
        try { await fsp.writeFile(temp, bytes, { flag: 'wx' }); await fsp.rename(temp, target); }
        finally { await fsp.rm(temp, { force: true }).catch(() => {}); }
    }
    const saveImportedPdf = db.transaction((hash, title) => {
        const record = { source: 'local', id: hash, title, abstract: '', authors: [], tags: [], date: '', doi: '', arxiv: '' };
        const id = owner([record])[0] || randomUUID();
        db.prepare('INSERT OR IGNORE INTO paper (id, rows) VALUES (?, ?)').run(id, JSON.stringify([record]));
        db.prepare('INSERT OR IGNORE INTO alias VALUES (?, ?)').run(`local:${hash}`, id);
        const revision = '本地导入';
        db.prepare('INSERT OR IGNORE INTO artifact VALUES (?,?,?,?)').run(id, revision, 'pdf', hash);
        return { item: view(paper(id)), artifact: { revision, kind: 'pdf', hash } };
    });
    async function importPdf(file) {
        if (path.extname(file).toLowerCase() !== '.pdf') throw new Error('当前仅支持导入 PDF');
        const handle = await fsp.open(file, 'r');
        let bytes;
        try {
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size < 8 || stat.size > 80 * 1024 * 1024) throw new Error('PDF 为空或超过 80 MiB');
            bytes = Buffer.allocUnsafe(stat.size);
            let offset = 0;
            while (offset < bytes.length) {
                const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
                if (!bytesRead) throw new Error('导入期间文件发生变化');
                offset += bytesRead;
            }
            if ((await handle.stat()).size !== stat.size) throw new Error('导入期间文件发生变化');
        } finally { await handle.close(); }
        if (!/^%PDF-\d\.\d/.test(bytes.subarray(0, 8).toString('ascii'))) throw new Error('不是有效的 PDF 文件头');
        const hash = createHash('sha256').update(bytes).digest('hex');
        await put(hash, '.pdf', bytes);
        return saveImportedPdf(hash, path.parse(file).name.trim().slice(0, 300) || '未命名文献');
    }
    async function download({ id, mode = 'read' }) {
        if (!['read','pdf','tex'].includes(mode)) throw new Error('无效下载模式');
        const item = paper(id);
        const token = `${item.id}:${mode}`;
        if (pending.has(token)) return pending.get(token);
        if (pending.size >= 2) throw new Error('同时最多下载两份文件');
        const task = (async () => {
            const records = JSON.parse(item.rows);
            const direct = preferred(records);
            let arxiv = direct.source === 'arxiv' && versionNumber(direct.arxiv) ? direct : null;
            const oa = records.find(row => row.source === 'openalex');
            const errors = [];
            if (!arxiv && oa?.arxiv && provider.searchArxiv) {
                try {
                    const resolved = (await provider.searchArxiv(oa.arxiv, 1)).find(row => row.source === 'arxiv'
                        && versionNumber(row.arxiv) && baseArxiv(row.arxiv) === baseArxiv(oa.arxiv));
                    if (resolved) {
                        db.transaction(() => {
                            if (owner([resolved]).some(ownerId => ownerId !== id)) throw new Error('预印本标识已关联另一条馆藏');
                            const current = JSON.parse(paper(id).rows);
                            db.prepare('UPDATE paper SET rows=? WHERE id=?').run(JSON.stringify(mergeRecords(current, [resolved])), id);
                            for (const key of identity(resolved)) db.prepare('INSERT OR IGNORE INTO alias VALUES (?, ?)').run(key, id);
                        })();
                        arxiv = resolved;
                    }
                } catch (error) { errors.push(`arXiv 版本查询：${error.message}`); }
            }
            const candidates = mode === 'tex' ? [[arxiv,'tex']] : mode === 'pdf' ? [[arxiv,'pdf'],[oa?.pdf && oa,'pdf']]
                : [[arxiv,'html'],[oa?.xml && oa,'tei'],[arxiv,'pdf'],[oa?.pdf && oa,'pdf']];
            const known = artifacts.all(item.id);
            for (const [row, kind] of candidates) {
                if (!row) continue;
                const revision = row.source === 'arxiv' ? `arXiv ${row.arxiv}` : `OpenAlex ${row.id}（版本未标明）`;
                const existing = known.find(a => a.revision === revision && a.kind === kind && fs.existsSync(asset(id, a.hash, a.kind))
                    && (!['html','tei'].includes(kind) || fs.existsSync(path.join(files, a.hash + '.json'))));
                if (existing) return { item: view(paper(id)), artifact: existing, warnings: errors };
                try {
                    const bytes = await provider.download(row, kind);
                    if (kind === 'pdf' && !bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new Error('不是有效的 PDF 响应');
                    if (kind === 'tex' && /^\s*(?:<!doctype html|<html)/i.test(bytes.subarray(0, 512).toString())) throw new Error('源码端点未返回源码');
                    const projection = ['html','tei'].includes(kind) ? structured(bytes, kind) : null;
                    const hash = createHash('sha256').update(bytes).digest('hex');
                    await put(hash, `.${kind}`, bytes);
                    if (projection) {
                        await put(hash, '.json', JSON.stringify(projection));
                        await put(hash, READING_SUFFIX, JSON.stringify(projection));
                        await put(hash, '.md', projection.map(block => (block.type === 'heading' ? '## ' : '') + block.text).join('\n\n'));
                    }
                    db.prepare('INSERT OR IGNORE INTO artifact VALUES (?,?,?,?)').run(id, revision, kind, hash);
                    return { item: view(paper(id)), artifact: { revision, kind, hash }, warnings: errors };
                } catch (error) { errors.push(`${revision} ${kind}: ${error.message}`); }
            }
            throw new Error(errors.join('；') || '此条目暂无支持的全文入口');
        })();
        pending.set(token, task);
        try { return await task; } finally { pending.delete(token); }
    }
    async function read({ id, hash, kind }) {
        const original = asset(id, hash, kind);
        if (!['html','tei'].includes(kind)) throw new Error('此制品不是结构化正文');
        try { return JSON.parse(await fsp.readFile(path.join(files, hash + READING_SUFFIX), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        const blocks = structured(await fsp.readFile(original), kind);
        await put(hash, READING_SUFFIX, JSON.stringify(blocks));
        return blocks;
    }
    function discussionScope({ id, hash, kind }) {
        if (!['html', 'tei', 'pdf'].includes(kind)) throw new Error('请选择可读制品的 hash 与 kind');
        asset(id, hash, kind);
        return [String(id), hash, kind];
    }
    function listDiscussion(request) {
        const scope = discussionScope(request);
        const after = Number(request.after ?? 0);
        if (!Number.isSafeInteger(after) || after < 0) throw new Error('无效的 after 游标');
        const rows = db.prepare('SELECT seq, type, target, author, text, created FROM discussion WHERE paper=? AND hash=? AND kind=? AND seq>? ORDER BY seq LIMIT 51').all(...scope, after);
        const items = rows.slice(0, 50);
        return { items, nextAfter: rows.length > 50 ? items.at(-1).seq : null };
    }
    async function publishDiscussion(request) {
        const scope = discussionScope(request);
        const { type, kind } = request;
        const author = typeof request.author === 'string' ? request.author.trim() : '';
        const text = typeof request.text === 'string' ? request.text.trim() : '';
        if (!['annotation', 'review', 'comment'].includes(type) || !author || author.length > 80 || [...author].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127) || !text || text.length > 6000) throw new Error('无效类型、署名或正文（最多 6000 字符）');
        let target = null;
        if (type === 'annotation') {
            target = Number(request.target);
            if (!/^\d+$/.test(String(request.target)) || !Number.isSafeInteger(target) || target < 1 || target > 100_000) throw new Error('批注需指定正整数页码或块号');
            if (kind !== 'pdf' && !(await read(request))[target - 1]) throw new Error('正文块不存在');
        } else if (request.target != null) throw new Error('只有批注接受 target');
        const created = Date.now();
        const { lastInsertRowid: seq } = db.prepare('INSERT INTO discussion (paper,hash,kind,type,target,author,text,created) VALUES (?,?,?,?,?,?,?,?)').run(...scope, type, target, author, text, created);
        return { seq, type, target, author, text, created };
    }
    return { search, save, list, move, createFolder, download, importPdf, read, asset, listDiscussion, publishDiscussion, get: id => view(paper(id)), close: () => db.close() };
}
module.exports = { createLibrary, groupResults };
