'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const exec = require('node:util').promisify(execFile);

function integer(name, value, fallback, min, max, { allowAboveMax = false } = {}) {
    const allowed = `允许范围 [${min}, ${max}]；${fallback === undefined ? '无默认值' : `默认 ${fallback}`}`;
    if (value == null || value === '') {
        if (fallback !== undefined) return fallback;
        throw new Error(`缺少参数 ${name}；${allowed}`);
    }
    const n = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN;
    if (!Number.isSafeInteger(n) || !/^-?\d+$/.test(String(value))) {
        throw new Error(`参数 ${name} 必须为整数；${allowed}`);
    }
    if (n < min || (n > max && !allowAboveMax)) {
        throw new Error(`参数 ${name}=${n} 超出${allowed}`);
    }
    return n;
}

async function pdfText(file, first, count) {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > 80 * 1024 * 1024) throw new Error('PDF 超出读取限制');
    let binary = 'pdftotext';
    let options = {};
    if (process.platform === 'win32' || process.platform === 'darwin') {
        const poppler = require('pdf-poppler');
        binary = path.join(poppler.path, 'pdftotext');
        options = poppler.exec_options;
    }
    try {
        const { stdout } = await exec(binary, ['-enc', 'UTF-8', '-f', String(first), '-l', String(first + count - 1), file, '-'], {
            ...options, encoding: 'utf8', shell: false, windowsHide: true, timeout: 15_000, maxBuffer: 1024 * 1024
        });
        return stdout.replace(/\f$/, '').split('\f').map((text, i) => ({ page: first + i, text: text.trim() }));
    } catch (error) {
        if (error.code === 'ENOENT') throw new Error('PDF 文本提取器不可用；Linux 需安装 poppler-utils');
        throw new Error('无法读取指定 PDF 页：请检查页码、密码保护或文件状态，也可能已超出提取预算');
    }
}

function chunks(rows) {
    const result = [];
    let section = '';
    for (const [index, row] of rows.entries()) {
        if (row.type === 'heading') section = row.text.slice(0, 200);
        const text = row.text || '';
        if (!text) continue;
        for (let start = 0; start < text.length; start += 1800) {
            result.push({ ...(row.page ? { page: row.page } : { block: index + 1, section }), ...(row.id ? { blockId: row.id } : {}),
                offset: start, type: row.type || 'text', text: text.slice(start, start + 1800) });
        }
    }
    return result;
}

function createScholarAgent(getLibrary, extractPdf = pdfText, submitTaskResult) {
    let pdfBusy = false;
    const short = row => ({ ...row, record: { ...row.record, abstract: row.record.abstract.slice(0, 1000) } });
    return async (command, a) => {
        if (command === 'submittaskresult') {
            if (!submitTaskResult) throw new Error('学术任务服务不可用');
            return submitTaskResult(a);
        }
        const lib = await getLibrary();
        switch (command) {
        case 'search': {
            const result = await lib.search({ query: a.query, page: integer('page', a.page, 1, 1, 100) });
            return { ...result, items: result.items.map(short) };
        }
        case 'save': return short(lib.save(a.token));
        case 'list': {
            const offset = integer('offset', a.offset, 0, 0, 1_000_000);
            const limit = integer('limit', a.limit, 15, 1, 30);
            const result = lib.list({ query: a.query, folder: a.folder || 'all', localTag: a.localTag });
            return { folders: result.folders, total: result.items.length, items: result.items.slice(offset, offset + limit).map(short) };
        }
        case 'get': return lib.get(a.id);
        case 'updatelocaltags': return lib.updateLocalTags(a);
        case 'listdiscussion': return lib.listDiscussion(a);
        case 'publish': return lib.publishDiscussion(a);
        case 'proposecorrection': return lib.proposeCorrection(a);
        case 'createfolder': return lib.createFolder(a.name);
        case 'move': return short(lib.move({ id: a.id, folder: a.folder === 'none' ? null : integer('folder', a.folder, undefined, 1, Number.MAX_SAFE_INTEGER) }));
        case 'download': {
            const result = await lib.download({ id: a.id, mode: a.mode || 'read' });
            return { ...result, item: short(result.item) };
        }
        case 'read': case 'searchtext': break;
        default: throw new Error('未知学术命令');
        }
        const offset = integer('offset', a.offset, 0, 0, 1_000_000);
        const maxLimit = 8;
        const requestedLimit = integer('limit', a.limit, 4, 1, maxLimit, { allowAboveMax: true });
        const limit = Math.min(requestedLimit, maxLimit);
        const paper = lib.get(a.id);
        const requestedReading = a.readingId ? paper.readings?.find(r => r.id === a.readingId) : null;
        if (a.readingId && !requestedReading) throw new Error('阅读稿不属于此馆藏');
        const hash = a.hash || requestedReading?.hash;
        const kind = a.kind || requestedReading?.kind;
        const artifact = paper.artifacts.find(x => hash && x.hash === hash && (!kind || kind === x.kind))
            || (!hash && ['html', 'pdf', 'tei'].filter(kind => !a.kind || a.kind === kind).map(kind => paper.artifacts.find(x => x.kind === kind)).find(Boolean));
        if (!artifact || (artifact.kind === 'tex' && !requestedReading)) throw new Error('没有匹配的本地可读制品；TeX 需要指定 Pandoc 阅读稿');
        const query = command === 'searchtext' && typeof a.query === 'string' ? a.query.trim().slice(0, 300).toLowerCase() : '';
        if (command === 'searchtext' && !query) throw new Error('请输入正文检索词');
        const meta = { id: paper.id, title: paper.record.title, ...artifact,
            warning: artifact.kind === 'tei' ? 'PDF 提取稿，公式、代码和表格须核对原版' : artifact.kind === 'pdf' ? 'PDF 文本层，不含 OCR；公式及阅读顺序可能失真' : 'HTML 文本投影，图表需查看原件' };
        let rows;
        const reading = requestedReading?.hash === artifact.hash && requestedReading?.kind === artifact.kind ? requestedReading : null;
        if (a.readingId && !reading) throw new Error('阅读稿与原件不匹配；请通过 Get 查询阅读稿 ID');
        const usePageRange = reading
            ? [a.page, a.pages].some(value => value != null && value !== '')
            : artifact.kind === 'pdf';
        const first = usePageRange ? integer('page', a.page, 1, 1, 100_000) : null;
        const count = usePageRange ? integer('pages', a.pages, 4, 1, 8) : null;
        if (usePageRange) meta.pageRange = [first, first + count - 1];
        if (reading) {
            rows = await lib.readEdition({ id: paper.id, readingId: reading.id });
            meta.readingId = reading.id;
            meta.warning = '版本化解析稿，公式和图表请核对原件';
            if (usePageRange) rows = rows.filter(row => row.page >= first && row.page < first + count);
        } else if (artifact.kind === 'pdf') {
            if (pdfBusy) throw new Error('另一份 PDF 正在提取，请稍后再试');
            pdfBusy = true;
            try { rows = await extractPdf(lib.asset(paper.id, artifact.hash, 'pdf'), first, count); }
            finally { pdfBusy = false; }
            meta.emptyTextPages = rows.filter(row => !row.text).map(row => row.page);
        } else rows = await lib.read({ id: paper.id, hash: artifact.hash, kind: artifact.kind });
        let entries;
        if (query) {
            let section = '';
            entries = rows.flatMap((row, i) => {
                if (row.type === 'heading') section = row.text.slice(0, 200);
                const index = row.text.toLowerCase().indexOf(query);
                return index < 0 ? [] : [{ ...(row.page ? { page: row.page } : { block: i + 1, section }), ...(row.id ? { blockId: row.id } : {}),
                    offset: index, text: row.text.slice(Math.max(0, index - 220), index + query.length + 320) }];
            });
        } else entries = chunks(rows);
        return { ...meta, total: entries.length, offset, limit,
            ...(requestedLimit > limit ? { requestedLimit } : {}),
            nextOffset: offset + limit < entries.length ? offset + limit : null,
            items: entries.slice(offset, offset + limit) };
    };
}

module.exports = { createScholarAgent };
