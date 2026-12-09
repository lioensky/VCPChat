'use strict';
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { createPaperStore, digest, put } = require('./paperStore');
const { sources, structured, versionNumber, baseArxiv } = require('./sources');
const { tagKey } = require('./tagKey');

const identity = row => [ `${row.source}:${row.id}`, row.doi && `doi:${row.doi}`,
    row.arxiv && `arxiv:${baseArxiv(row.arxiv)}` ].filter(Boolean);
const sourceTags = rows => [...new Set(rows.flatMap(row => row.tags || []).filter(Boolean))];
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

function createLibrary({ root, key, provider = sources({ key }), mineru, translate, readSettings, post, onLocalTagsChanged }) {
    const store = createPaperStore(root);
    const outbox = require('./withdraw').withdrawals({root,store,readSettings,post});
    void outbox.retry();
    const found = new Map();
    const pending = new Map();
    const imports = new Map();
    const index = require('./semanticIndex').createIndex({store, paper, preferred, readSettings, post});
    const view = item => ({ id: item.id, indexNotePath:item.indexNotePath || null, indexPending:Boolean(item.indexPending), folder: store.folders().find(row => row.name === item.category)?.id ?? null,
        record: preferred(item.records), indexDraft: item.indexDraft || null, localTags: [...(item.localTags || [])],
        indexTags: sourceTags(item.records),
        artifacts: item.artifacts.map(({ revision, kind, hash }) => ({ revision, kind, hash })),
        readings: (item.readings || []).map(({ id, hash, kind, parser }) => ({ id, hash, kind, parser })) });
    function paper(id) { const value = store.get(String(id)); if (!value) throw new Error('馆藏条目不存在'); return value; }
    function owner(rows) {
        const keys = new Set(rows.flatMap(identity));
        return store.all().filter(item => item.records.some(row => identity(row).some(key => keys.has(key)))).map(item => item.id);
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
            return { token, record: preferred(rows), indexTags: sourceTags(rows), sources: [...new Set(rows.map(row => row.source))], saved: Boolean(id) };
        });
        while (found.size > 300) found.delete(found.keys().next().value);
        return { items, warnings, hasMore: results.some(result => result.status === 'fulfilled' && result.value.length >= 20) };
    }
    function save(token) {
        const rows = found.get(token);
        if (!rows) throw new Error('检索结果已失效，请重新搜索');
        return saveRecords(rows);
    }
    function saveRecords(rows) {
        const ids = owner(rows);
        if (ids.length > 1) throw new Error('来源关联到多条已有馆藏，未自动覆盖');
        const id = ids[0] || randomUUID();
        return view(store.save(id, mergeRecords(store.get(id)?.records || [], rows)));
    }
    function updateLocalTags({ id, ids, add = [], remove = [] } = {}) {
        const targets = ids ?? [id];
        if ((ids !== undefined && id !== undefined) || !Array.isArray(targets) || !targets.length || targets.length > 30 || targets.some(value => typeof value !== 'string')) throw Error('请指定 1–30 个馆藏 ID');
        function parse(values) {
            if (!Array.isArray(values) || values.length > 32) throw Error('每次最多增减各 32 个标签');
            const tags = new Map();
            for (const value of values) {
                if (typeof value !== 'string' || value.length > 64 || /[,，;；、\p{Cc}]/u.test(value)) throw Error('本地标签限 1–64 字符，不含分隔符或控制字符');
                const label = value.normalize('NFKC').trim().replace(/\s+/gu, ' ');
                if (!label || label.length > 64 || /[,，;；、]/u.test(label)) throw Error('无效本地标签');
                if (!tags.has(tagKey(label))) tags.set(tagKey(label), label);
            }
            return tags;
        }
        const additions = parse(add), removals = parse(remove);
        if (!additions.size && !removals.size) throw Error('请指定要添加或移除的标签');
        if ([...additions.keys()].some(key => removals.has(key))) throw Error('不能同时添加和移除同一个标签');
        const plan = [...new Set(targets)].map(target => {
            const item = paper(target), before = item.localTags || [];
            const tags = new Map(before.map(label => [tagKey(label), label]));
            for (const key of removals.keys()) tags.delete(key);
            for (const [key, label] of additions) if (!tags.has(key)) tags.set(key, label);
            if (tags.size > 32) throw Error('每篇论文最多保存 32 个本地标签');
            const localTags = [...tags.values()];
            return { item, localTags, changed: localTags.length !== before.length || localTags.some((label, i) => label !== before[i]) };
        });
        const items = [], failures = [], changes = [];
        for (const { item, localTags, changed } of plan) {
            try { if (changed) store.commit({ ...item, localTags }); }
            catch (error) { failures.push({ id: item.id, error: error.code || '无法写入馆藏清单' }); continue; }
            const result = { id: item.id, localTags: [...localTags] };
            items.push(result);
            if (changed) changes.push(result);
        }
        if (changes.length) onLocalTagsChanged?.(changes);
        return { items, failures };
    }
    function list({ query = '', folder = 'all', localTag = '' } = {}) {
        query = String(query).trim().slice(0, 300).toLowerCase();
        const all = store.all().sort((a, b) => b.created - a.created);
        const facets = new Map();
        for (const item of all) for (const label of item.localTags || []) {
            const key = tagKey(label), facet = facets.get(key);
            if (facet) facet.count++;
            else facets.set(key, { key, label, count: 1 });
        }
        const key = typeof localTag === 'string' ? tagKey(localTag) : '';
        const items = all.map(view)
            .filter(item => folder === 'all' || item.folder === (folder === 'none' ? null : Number(folder)))
            .filter(item => !key || item.localTags.some(label => tagKey(label) === key))
            .filter(({ record: row, indexTags, localTags }) => !query || [row.title, row.abstract, row.doi, ...row.authors, ...indexTags, ...localTags].some(value => String(value).toLowerCase().includes(query)));
        const count=outbox.pending();
        return { folders:store.folders(), items, tagFacets:[...facets.values()].sort((a,b)=>a.label.localeCompare(b.label)), warnings:[...store.warnings,...(count?[`${count} 篇已出库，清理或索引归档待完成／核对`]:[])] };
    }
    function createFolder(name) {
        name = typeof name === 'string' ? name.trim() : '';
        if (!name || name.length > 80) throw new Error('文件夹名称应为 1–80 个字符');
        store.addCategory(name);
        return store.folders();
    }
    function move({ id, folder }) {
        const item = paper(id);
        const category = store.folders().find(row => row.id === folder)?.name;
        if (folder !== null && !category) throw new Error('分类不存在');
        return view(store.commit({ ...item, category: category ?? null }));
    }
    function artifactFor(id, hash, kind) {
        if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || !['html','tei','pdf','tex'].includes(kind)) throw new Error('无效制品');
        const value = paper(id).artifacts.find(a => a.hash === hash && a.kind === kind);
        if (!value) throw new Error('文件不属于此馆藏');
        return value;
    }
    function asset(id, hash, kind) { return store.asset(String(id), artifactFor(id, hash, kind)); }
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
        const hash = digest(bytes);
        if (imports.has(hash)) return imports.get(hash);
        const task = (async () => {
            const record = { source: 'local', id: hash, title: path.parse(file).name.trim().slice(0, 300) || '未命名文献', abstract: '', authors: [], tags: [], date: '', doi: '', arxiv: '' };
            const id = owner([record])[0] || randomUUID();
            const existing = store.get(id)?.artifacts.find(a => a.hash === hash && a.kind === 'pdf');
            if (existing) {
                store.asset(id, existing);
                return { item: view(paper(id)), artifact: { revision: existing.revision, kind: 'pdf', hash } };
            }
            const revision = '本地导入';
            await store.archive({ id, revision, kind: 'pdf', hash, originalName: path.basename(file), title: record.title, bytes, initialRecords: [record] });
            return { item: view(paper(id)), artifact: { revision, kind: 'pdf', hash } };
        })();
        imports.set(hash, task);
        try { return await task; } finally { imports.delete(hash); }
    }
    async function download({ id, mode = 'read' }) {
        if (!['read','pdf','tex'].includes(mode)) throw new Error('无效下载模式');
        const item = paper(id);
        const token = `${item.id}:${mode}`;
        if (pending.has(token)) return pending.get(token);
        if (pending.size >= 2) throw new Error('同时最多下载两份文件');
        const task = (async () => {
            const records = item.records;
            const direct = preferred(records);
            let arxiv = direct.source === 'arxiv' && versionNumber(direct.arxiv) ? direct : null;
            const oa = records.find(row => row.source === 'openalex');
            const errors = [];
            if (!arxiv && oa?.arxiv && provider.searchArxiv) {
                try {
                    const resolved = (await provider.searchArxiv(oa.arxiv, 1)).find(row => row.source === 'arxiv'
                        && versionNumber(row.arxiv) && baseArxiv(row.arxiv) === baseArxiv(oa.arxiv));
                    if (resolved) {
                        if (owner([resolved]).some(ownerId => ownerId !== id)) throw new Error('预印本标识已关联另一条馆藏');
                        store.save(id, mergeRecords(paper(id).records, [resolved]));
                        arxiv = resolved;
                    }
                } catch (error) { errors.push(`arXiv 版本查询：${error.message}`); }
            }
            const candidates = mode === 'tex' ? [[arxiv,'tex']] : mode === 'pdf' ? [[arxiv,'pdf'],[oa?.pdf && oa,'pdf']]
                : [[arxiv,'html'],[oa?.xml && oa,'tei'],[arxiv,'pdf'],[oa?.pdf && oa,'pdf']];
            for (const [row, kind] of candidates) {
                if (!row) continue;
                const revision = row.source === 'arxiv' ? `arXiv ${row.arxiv}` : `OpenAlex ${row.id}（版本未标明）`;
                const existing = paper(id).artifacts.find(a => a.revision === revision && a.kind === kind);
                if (existing) {
                    try { store.asset(id, existing); return { item: view(paper(id)), artifact: { revision, kind, hash: existing.hash }, warnings: errors }; }
                    catch (error) { throw new Error(`${revision} ${kind}：${error.message}`); }
                }
                try {
                    const bytes = await provider.download(row, kind);
                    if (kind === 'pdf' && !bytes.subarray(0, 1024).includes(Buffer.from('%PDF-'))) throw new Error('不是有效的 PDF 响应');
                    if (kind === 'tex' && /^\s*(?:<!doctype html|<html)/i.test(bytes.subarray(0, 512).toString())) throw new Error('源码端点未返回源码');
                    const projection = ['html','tei'].includes(kind) ? structured(bytes, kind) : null;
                    const hash = digest(bytes);
                    const markdown = projection?.map(block => (block.type === 'heading' ? '#'.repeat(block.level || 2) + ' ' : '') + block.text).join('\n\n');
                    await store.archive({ id, revision, kind, hash, title: row.title, bytes, projection, markdown });
                    return { item: view(paper(id)), artifact: { revision, kind, hash }, warnings: errors };
                } catch (error) { errors.push(`${revision} ${kind}: ${error.message}`); }
            }
            throw new Error(errors.join('；') || '此条目暂无支持的全文入口');
        })();
        pending.set(token, task);
        try { return await task; } finally { pending.delete(token); }
    }
    async function read({ id, hash, kind }) {
        const artifact = artifactFor(id, hash, kind);
        if (!artifact.reading || !['html','tei'].includes(kind)) throw new Error('此制品不是结构化正文');
        const original = store.asset(id, artifact);
        const target = store.paperPath(id, artifact.reading.blocks);
        try { return JSON.parse(await fsp.readFile(target, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
        const blocks = structured(await fsp.readFile(original), kind);
        await put(target, JSON.stringify(blocks));
        return blocks;
    }
    const parseJobs = new Map();
    async function parsePdf({ id, hash }) {
        if (!mineru) throw new Error('MinerU 未配置');
        const source = asset(id, hash, 'pdf');
        const jobKey = `${id}:${hash}`;
        if (parseJobs.has(jobKey)) return parseJobs.get(jobKey);
        if (parseJobs.size >= 2) throw new Error('同时最多解析两篇论文');
        const task = (async () => {
            const previous = paper(id).readings?.find(r => r.hash === hash && r.kind === 'pdf' && r.parser === 'mineru');
            if (previous) return view(paper(id));
            const jobPath = store.paperPath(id, `jobs/mineru-${hash}.json`);
            let batchId;
            try { ({ batchId } = JSON.parse(await fsp.readFile(jobPath, 'utf8'))); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (!batchId) {
                const bytes = await fsp.readFile(source);
                if (digest(bytes) !== hash) throw new Error('上传前 PDF 已发生变更');
                batchId = await mineru.submit(bytes, hash);
                await put(jobPath, JSON.stringify({ batchId }));
            }
            let result;
            try { result = await mineru.collect(batchId); }
            catch (error) {
                if (error.code === 'MINERU_FAILED') await fsp.rm(jobPath, { force: true });
                throw error;
            }
            await publishReading(id, hash, 'pdf', 'mineru', result);
            await fsp.rm(jobPath, { force: true }).catch(() => {});
            return view(paper(id));
        })();
        parseJobs.set(jobKey, task);
        try { return await task; } finally { parseJobs.delete(jobKey); }
    }
    async function publishReading(id, hash, kind, parser, result, onCommit) {
        const readingId = randomUUID();
        const prefix = `readings/${readingId}`;
        const record = { id: readingId, hash, kind, parser, ...(result.parentId ? { parentId: result.parentId } : {}), markdown: `${prefix}/reading.md`, blocks: `${prefix}/blocks.json` };
        for (const [name, bytes] of result.files) await put(store.paperPath(id, `${prefix}/${name}`), bytes);
        await put(store.paperPath(id, record.blocks), JSON.stringify(result.blocks));
        await put(store.paperPath(id, record.markdown), result.markdown);
        await put(store.paperPath(id, `${prefix}/provenance.json`), JSON.stringify({ ...result.provenance, sourceHash: hash, created: new Date().toISOString() }));
        const current = paper(id);
        store.commit({ ...current, ...(onCommit?.(current, record) || {}), readings: [record, ...(current.readings || [])] });
        return record;
    }
    let texBusy = false;
    async function parseTex({ id, hash }) {
        const source = asset(id, hash, 'tex');
        if (paper(id).readings?.some(r => r.hash === hash && r.kind === 'tex' && r.parser === 'pandoc')) return view(paper(id));
        if (texBusy) throw new Error('另一篇 TeX 正在转换');
        texBusy = true;
        try {
            const bytes = await fsp.readFile(source);
            if (digest(bytes) !== hash) throw new Error('转换前 TeX 已发生变更');
            const result = await require('./pandoc').buildTexReading(bytes);
            await publishReading(id, hash, 'tex', 'pandoc', result);
            return view(paper(id));
        } finally { texBusy = false; }
    }
    async function translateTex({ id, hash, language = 'zh-CN' }) {
        if (!translate || !['zh-CN', 'en', 'ja'].includes(language)) throw new Error('TeX 翻译不可用或目标语言无效');
        const source = asset(id, hash, 'tex');
        if (texBusy) throw new Error('另一份 TeX 正在处理');
        texBusy = true;
        try {
            const bytes = await fsp.readFile(source);
            if (digest(bytes) !== hash) throw new Error('翻译前 TeX 已发生变更');
            const { translateTexSource, buildTexReading } = require('./pandoc');
            const translated = await translateTexSource(bytes, translate, language);
            const tex = Buffer.from(translated.tex);
            const result = await buildTexReading(tex);
            result.files.set(`translated-${language}.tex`, tex);
            Object.assign(result.provenance, { language, models: translated.models, qualities: translated.qualities, translatedParagraphs: translated.translated, sourceTranslation: 'eligible prose paragraphs with protected inline TeX' });
            await publishReading(id, hash, 'tex', 'pandoc-translation', result);
            return view(paper(id));
        } finally { texBusy = false; }
    }
    function selectReading(id, readingId) {
        const reading = paper(id).readings?.find(r => r.id === readingId);
        if (!reading || !/^[a-f0-9-]{36}$/.test(readingId) || reading.blocks !== `readings/${readingId}/blocks.json`) throw new Error('阅读稿不属于此馆藏');
        return reading;
    }
    async function readEdition({ id, readingId }) {
        const reading = selectReading(id, readingId);
        return JSON.parse(await fsp.readFile(store.paperPath(id, reading.blocks), 'utf8'));
    }
    async function readingImage({ id, readingId, image }) {
        selectReading(id, readingId);
        const match = typeof image === 'string' && /^assets\/[0-9a-f]{64}\.(png|jpg|gif|webp)$/.exec(image);
        if (!match) throw new Error('图像 ID 无效');
        const file = await fsp.open(store.paperPath(id, `readings/${readingId}/${image}`), 'r');
        try {
            const stat = await file.stat();
            if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('图像不可读');
            return { bytes: new Uint8Array(await file.readFile()), mime: `image/${match[1] === 'jpg' ? 'jpeg' : match[1]}` };
        } finally { await file.close(); }
    }
    const translating = new Set();
    async function translationScope(req) {
        if (req.readingId) return { key:req.readingId, blocks:await readEdition(req) };
        if (!['tei','html'].includes(req.kind)) throw Error('无效的结构化正文');
        return {key:`${req.kind}-${req.hash}`, blocks:(await read(req)).map((b,i)=>({...b,id:`b${i+1}`}))};
    }
    function translationDir(req,key) {
        const language=req.language ?? 'zh-CN';
        if (!['zh-CN','en','ja'].includes(language)) throw Error('无效目标语言');
        return `review/translations/${key}/${language}`;
    }
    async function translationView(req) {
        const {key,blocks}=await translationScope(req), dir=translationDir(req,key), cached={};
        let names;
        try { names=new Set(await fsp.readdir(store.paperPath(req.id,dir))); } catch(e) { if(e.code!=='ENOENT') throw e; }
        if(names?.size) for(const b of blocks) {
            if (!/^b[1-9]\d{0,5}$/.test(b.id) || !b.text) continue;
            const name=`${b.id}-${digest(b.text)}.json`;
            if(names.has(name)) cached[b.id]=JSON.parse(await fsp.readFile(store.paperPath(req.id,`${dir}/${name}`),'utf8'));
        }
        return {blocks,cached};
    }
    async function translateBlock(req, allowNetwork = true) {
        const {id,blockId,language='zh-CN',refresh=false}=req;
        if (!/^b[1-9]\d{0,5}$/.test(blockId)) throw Error('无效块');
        const {key,blocks}=await translationScope(req);
        const block=blocks.find(b=>b.id===blockId);
        if (!block || !['paragraph','heading','figure','caption'].includes(block.type) || !block.text?.trim() || block.text.length>12000) throw Error('此块不支持文本翻译');
        const hash=digest(block.text), file=store.paperPath(id,`${translationDir(req,key)}/${blockId}-${hash}.json`);
        let cached;
        try { cached = JSON.parse(await fsp.readFile(file, 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
                if (req.revision !== undefined) {
            if (!cached || typeof req.revision !== 'string' || !req.revision.trim() || req.revision.length>24000 || (cached.revision ?? cached.text)!==req.before || translating.has(file)) throw Error('译文已变化、正在翻译或校订内容无效');
            translating.add(file);
            try { const entry={...cached,revision:req.revision.trim()}; await put(file,JSON.stringify(entry)); return entry; } finally { translating.delete(file); }
        }
        if (!allowNetwork || (cached && !refresh)) return cached ?? null;
        if (!translate) throw new Error('V 翻译不可用');
        if (translating.has(file) || translating.size >= 3) throw new Error('翻译任务繁忙，请稍后再试');
        translating.add(file);
        try {
            const prefix = `KEEP_${randomUUID().replaceAll('-', '')}_`;
            const protectedParts = [];
            const text = block.text.replace(/\$\$[\s\S]+?\$\$|\$[^\n$]+\$|\\\([^\n]*?\\\)|`[^`\n]+`|https?:\/\/[^\s<>]+|\[\d+(?:[ ,–-]+\d+)*\]/g, value => {
                protectedParts.push(value);
                return `${prefix}${protectedParts.length - 1}_END`;
            });
            const result = await translate({ text, language });
            let restored = result.text;
            let previous = -1;
            for (const [index, value] of protectedParts.entries()) {
                const slot = `${prefix}${index}_END`;
                const position = result.text.indexOf(slot);
                if (position <= previous || result.text.lastIndexOf(slot) !== position) throw new Error('译文破坏了公式、引用或代码占位符，未覆盖旧译文');
                previous = position;
                restored = restored.replace(slot, () => value);
            }
            if (restored.includes(prefix)) throw new Error('译文包含无效占位符');
                        const entry = { ...result, text: restored, ...(cached?.revision ? {revision:cached.revision} : {}), hash, language, created: Date.now() };
            await put(file, JSON.stringify(entry));
            return entry;
        } finally { translating.delete(file); }
    }
    function listCorrections({ id, readingId }) {
        const reading = selectReading(id, readingId);
        return (paper(id).corrections || []).filter(row => row.hash === reading.hash && row.kind === reading.kind).slice(0, 200);
    }
    async function proposeCorrection({ id, readingId, blockId, after, author, reason }) {
        const base = selectReading(id, readingId);
        if (!['mineru', 'pandoc', 'corrected'].includes(base.parser)) throw new Error('请选择源语言阅读稿');
        if (![author, reason, after].every(value => typeof value === 'string' && value.trim()) || author.length > 80 || reason.length > 1000 || after.length > 4000) throw new Error('校对要求署名、原因和不超过 4000 字的建议');
        const row = (await readEdition({ id, readingId })).find(b => b.id === blockId);
        if (!row || row.type !== 'paragraph' || row.parts || !row.text || row.text.length > 4000 || row.text === after || /[\r\n<>$`]/.test(after) || /[\r\n<>$`\\]/.test(row.text)) throw new Error('首版只接受普通单段正文校对');
        const { hash, kind } = base;
        const current = paper(id);
        if ((current.corrections || []).length >= 200) throw new Error('此论文已达到 200 条校对上限');
        const proposal = { id: randomUUID(), readingId, hash, kind, blockId, before: row.text, after, author, reason, status: 'open', created: Date.now() };
        store.commit({ ...current, corrections: [proposal, ...(current.corrections || [])] });
        return proposal;
    }
    const reviewing = new Set();
    async function decideCorrection({ id, proposalId, action }) {
        if (!['accept', 'reject'].includes(action)) throw new Error('无效校对决定');
        if (reviewing.has(id)) throw new Error('该论文有审阅正在保存');
        const proposal = (paper(id).corrections || []).find(row => row.id === proposalId);
        if (!proposal || proposal.status !== 'open') throw new Error('没有待审的校对提案');
        const updates = (current, status, resultId = null) => ({ corrections: current.corrections.map(row => row.id === proposalId ? { ...row, status, resultId, decided: Date.now() } : row) });
        if (action === 'reject') {
            const current = paper(id);
            store.commit({ ...current, ...updates(current, 'rejected') });
            return view(paper(id));
        }
        reviewing.add(id);
        try {
            const base = selectReading(id, proposal.readingId);
            const assertHead = current => {
                if (current.readings.find(r => r.hash === base.hash && r.kind === base.kind && r.parser !== 'pandoc-translation')?.id !== base.id) throw new Error('阅读稿已有新版本，须在新稿重新提交校对');
            };
            assertHead(paper(id));
            const blocks = await readEdition({ id, readingId: base.id });
            const block = blocks.find(b => b.id === proposal.blockId);
            if (!block || block.text !== proposal.before) throw new Error('校对原文与提交时不一致');
            const markdown = await fsp.readFile(store.paperPath(id, `readings/${base.id}/reading.md`), 'utf8');
            const segments = markdown.split(/((?:\r?\n[\t ]*){2,})/);
            const matches = segments.flatMap((part, index) => index % 2 === 0 && part.trim() === proposal.before ? [index] : []);
            if (matches.length !== 1) throw new Error('无法在 Markdown 唯一定位独立正文段，拒绝盲改');
            const revised = proposal.after.replace(/[\\`*_{}[\]()#+.!|$-]/g, '\\$&');
            segments[matches[0]] = segments[matches[0]].replace(proposal.before, () => revised);
            const files = new Map();
            const images = new Set([...blocks.map(row => row.image).filter(Boolean), ...[...markdown.matchAll(/assets\/[0-9a-f]{64}\.(?:png|jpg|gif|webp)/g)].map(match => match[0])]);
            for (const image of images) {
                files.set(image, (await readingImage({ id, readingId: base.id, image })).bytes);
            }
            await publishReading(id, base.hash, base.kind, 'corrected', { parentId: base.id, files,
                blocks: blocks.map(row => row === block ? { ...row, text: proposal.after } : row),
                markdown: segments.join(''), provenance: { parser: 'correction', proposalId, parentId: base.id } },
            (current, record) => { assertHead(current); return updates(current, 'accepted', record.id); });
            return view(paper(id));
        } finally { reviewing.delete(id); }
    }
    function discussionScope({ id, hash, kind }) {
        if (!['html', 'tei', 'pdf'].includes(kind)) throw new Error('请选择可读制品的 hash 与 kind');
        artifactFor(id, hash, kind);
        return [String(id), hash, kind];
    }
    function listDiscussion(request) {
        const [id, hash, kind] = discussionScope(request);
        const after = Number(request.after ?? 0);
        if (!Number.isSafeInteger(after) || after < 0) throw new Error('无效的 after 游标');
        const rows = store.withReview(id, false, db => db?.prepare('SELECT seq, type, target, author, text, created FROM discussion WHERE hash=? AND kind=? AND seq>? ORDER BY seq LIMIT 51').all(hash, kind, after) || []);
        const items = rows.slice(0, 50);
        return { items, nextAfter: rows.length > 50 ? items.at(-1).seq : null };
    }
    async function publishDiscussion(request) {
        const [id, hash] = discussionScope(request);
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
        const { lastInsertRowid: seq } = store.withReview(id, true, db => db.prepare('INSERT INTO discussion (hash,kind,type,target,author,text,created) VALUES (?,?,?,?,?,?,?)').run(hash, kind, type, target, author, text, created));
        return { seq, type, target, author, text, created };
    }
    const paperFolder = id => path.dirname(store.paperPath(paper(id).id, 'paper.json'));
    const service={ ...index, search, save, saveRecords, recent: (source, range) => provider.recent(source, range), list, updateLocalTags, move, createFolder, download, importPdf, read, asset, paperFolder, listDiscussion, publishDiscussion, parsePdf, parseTex, translateTex, readEdition, readingImage, translateBlock, listCorrections, proposeCorrection, decideCorrection, get: id => view(paper(id)), close: () => {} };
    service.translationView = translationView;
    const active=new Map();
    for(const key of ['download','importPdf','read','publishDiscussion','parsePdf','parseTex','translateTex','readEdition','readingImage','translateBlock','proposeCorrection','decideCorrection','buildIndex']) {
        const fn=service[key]; service[key]=async (...args)=>{const id=key==='importPdf'?'*':args[0]?.id ?? args[0];active.set(id,(active.get(id)||0)+1);try{return await fn(...args);}finally{const n=active.get(id)-1;if(n)active.set(id,n);else active.delete(id);}};
    }
    service.withdraw=async ids=>{ const removed=[], failures=[];
        for(const id of new Set(ids)){try{const item=paper(id);if(active.has(id)||active.has('*')) throw Error('论文任务正在运行，稍后重试');outbox.stageOne(item);removed.push(id);}catch(e){failures.push({id,error:e.message});}}
        await outbox.retry(); return {removed,failures,pending:outbox.pending()};
    };
    return service;
}
module.exports = { createLibrary, groupResults };
