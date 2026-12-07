'use strict';
const JSZip = require('jszip');
const path = require('node:path').posix;
const { digest } = require('./paperStore');
const { structured } = require('./sources');
const API = 'https://mineru.net';
const MiB = 1024 * 1024;
const MAX = 160 * MiB;
const allowedHosts = new Set(['mineru.oss-cn-shanghai.aliyuncs.com', 'oss-mineru.openxlab.org.cn', 'cdn-mineru.openxlab.org.cn']);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function storageUrl(value) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !allowedHosts.has(url.hostname)) throw new Error('MinerU 存储地址不受信任');
    return url;
}
async function request(fetcher, url, options = {}, timeout = 60000) {
    let result;
    try { result = await fetcher(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(timeout) }); }
    catch { throw new Error('MinerU 网络请求失败或超时'); }
    if (!result.ok) { await result.body?.cancel(); throw new Error(`MinerU HTTP ${result.status}`); }
    return result;
}
async function bounded(response, max) {
    const result = [];
    let size = 0;
    for await (const bytes of response.body) {
        size += bytes.length;
        if (size > max) throw new Error('MinerU 响应超过大小限制');
        result.push(bytes);
    }
    return Buffer.concat(result, size);
}
function createMineru({ token, fetcher = fetch, pause = sleep }) {
    const api = async (route, body) => {
        const secret = token();
        if (!secret) throw new Error('未配置 MinerU 精准解析 Token');
        const headers = { Authorization: `Bearer ${secret}` };
        if (body) headers['Content-Type'] = 'application/json';
        const response = await request(fetcher, API + route, { method: body ? 'POST' : 'GET', headers, ...(body ? { body: JSON.stringify(body) } : {}) });
        const result = JSON.parse(await bounded(response, MiB));
        if (result.code !== 0 || !result.data) throw new Error(`MinerU API 错误 (${String(result.code).slice(0, 24)})`);
        return result.data;
    };
    return {
        async submit(bytes, dataId) {
            const { batch_id, file_urls } = await api('/api/v4/file-urls/batch', { model_version: 'vlm', enable_formula: true, enable_table: true, files: [{ name: 'paper.pdf', data_id: dataId }] });
            if (!/^[\w.-]{1,128}$/.test(batch_id || '') || !Array.isArray(file_urls) || file_urls.length !== 1) throw new Error('MinerU 上传凭据格式异常');
            const response = await request(fetcher, storageUrl(file_urls[0]), { method: 'PUT', body: bytes }, 120000);
            await response.body?.cancel();
            return batch_id;
        },
        async collect(batchId) {
            if (typeof batchId !== 'string' || !/^[\w.-]{1,128}$/.test(batchId)) throw new Error('MinerU 批次 ID 无效');
            for (let attempt = 0; attempt < 120; attempt++) {
                const data = await api(`/api/v4/extract-results/batch/${encodeURIComponent(batchId)}`);
                const result = Array.isArray(data.extract_result) && data.extract_result.length === 1 && data.extract_result[0];
                if (!result) throw new Error('MinerU 批次结果格式异常');
                if (result.state === 'failed') throw Object.assign(new Error('MinerU 解析失败，可重新提交'), { code: 'MINERU_FAILED' });
                if (result.state === 'done') {
                    const address = storageUrl(result.full_zip_url);
                    const bytes = await bounded(await request(fetcher, address, {}, 120000), MAX);
                    return unpackMineru(bytes, { base: address, fetcher });
                }
                if (!['waiting-file', 'pending', 'running', 'converting'].includes(result.state)) throw new Error('未知 MinerU 解析状态');
                await pause(Math.min(10000, 2000 + attempt * 250));
            }
            throw new Error('MinerU 仍未完成，可从已有批次继续查询');
        }
    };
}
function safeName(name) {
    return typeof name === 'string' && name.length <= 512 && name.split('/').every(part => part && part !== '.' && part !== '..' && ![...part].some(c => c.charCodeAt(0) < 32 || '\\:'.includes(c)));
}
function inflate(entry, max) {
    return new Promise((resolve, reject) => {
        const stream = entry.nodeStream('nodebuffer');
        const parts = [];
        let size = 0;
        stream.on('error', reject).on('data', chunk => {
            size += chunk.length;
            if (size > max) stream.destroy(new Error('MinerU ZIP 解压超过大小限制'));
            else parts.push(chunk);
        }).on('end', () => resolve(Buffer.concat(parts, size)));
    });
}
function imageExt(bytes) {
    if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'png';
    if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'jpg';
    if (/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString('ascii'))) return 'gif';
    if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'webp';
    throw new Error('MinerU 图像格式不受支持');
}
async function unpackMineru(bytes, { base, fetcher = fetch } = {}) {
    if (bytes.length > MAX) throw new Error('MinerU ZIP 超过大小限制');
    const zip = await JSZip.loadAsync(bytes);
    const entries = Object.values(zip.files).filter(entry => !entry.dir);
    if (entries.length > 5000 || entries.some(entry => !safeName(entry.name) || (entry.unsafeOriginalName && entry.unsafeOriginalName !== entry.name))) throw new Error('MinerU ZIP 文件清单异常');
    const one = (pattern, required = true) => {
        const found = entries.filter(entry => pattern.test(path.basename(entry.name)));
        if (found.length > 1 || (required && found.length !== 1)) throw new Error(`MinerU ZIP 缺少唯一 ${pattern}`);
        return found[0];
    };
    const mdEntry = one(/^full\.md$/);
    const contentEntry = one(/(?:^|_)content_list\.json$/);
    const layoutEntry = one(/^(?:layout|.*_middle)\.json$/);
    const modelEntry = one(/(?:^|_)model\.json$/, false);
    let remaining = MAX;
    const read = async (entry, limit) => {
        const data = await inflate(entry, Math.min(limit, remaining));
        remaining -= data.length;
        return data;
    };
    const rawMd = await read(mdEntry, 16 * MiB);
    const rawContent = await read(contentEntry, 32 * MiB);
    const rawLayout = await read(layoutEntry, 64 * MiB);
    const rawModel = modelEntry && await read(modelEntry, 64 * MiB);
    const rows = JSON.parse(rawContent);
    const layout = JSON.parse(rawLayout);
    if (!Array.isArray(rows) || rows.length > 50000 || !Array.isArray(layout?.pdf_info)) throw new Error('MinerU 内容或版面 JSON 结构未知');
    const files = new Map([['raw/result.zip', bytes], ['raw/full.md', rawMd], ['raw/content_list.json', rawContent], ['raw/layout.json', rawLayout]]);
    if (rawModel) files.set('raw/model.json', rawModel);
    const resolved = new Map();
    const images = async source => {
        if (!source) return null;
        if (typeof source !== 'string' || source.length > 2048) throw new Error('MinerU 图片引用无效');
        if (resolved.has(source)) return resolved.get(source);
        if (resolved.size >= 1000) throw new Error('MinerU 图片数超过限制');
        const explicit = /^[a-z][a-z\d+.-]*:/i.test(source);
        const local = explicit ? null : decodeURIComponent(source.replace(/^\.\//, ''));
        if (local !== null && !safeName(local)) throw new Error('MinerU 图片路径无效');
        const entry = local === null ? null : zip.file(path.join(path.dirname(mdEntry.name), local)) || zip.file(local);
        let data;
        if (entry) data = await read(entry, 16 * MiB);
        else if (explicit || base) {
            if (remaining <= 0) throw new Error('MinerU 资源超过大小限制');
            data = await bounded(await request(fetcher, storageUrl(new URL(source, base))), Math.min(16 * MiB, remaining));
            remaining -= data.length;
        } else throw new Error('MinerU ZIP 缺少图片');
        const filename = `assets/${digest(data)}.${imageExt(data)}`;
        files.set(filename, data);
        resolved.set(source, filename);
        return filename;
    };
    const blocks = [];
    const str = value => typeof value === 'string' ? value : Array.isArray(value) ? value.filter(item => typeof item === 'string').join('\n') : '';
    for (const [index, row] of rows.entries()) {
        if (!row || typeof row.type !== 'string') throw new Error('MinerU 内容块格式异常');
        const caption = str(row.img_caption || row.table_caption);
        const footnote = str(row.img_footnote || row.table_footnote);
        const table = str(row.table_body);
        let grid;
        if (row.type === 'table' && table) {
            try { grid = structured(Buffer.from(`<article><p>Table</p>${table}</article>`), 'html').find(b => b.type === 'table'); }
            catch { /* Preserve the raw table and its image when structure is unavailable. */ }
        }
        const text = [str(row.text || row.equation), caption, grid?.text, footnote].filter(Boolean).join('\n');
        const image = row.img_path ? await images(row.img_path) : null;
        const page = Number.isInteger(row.page_idx) && row.page_idx >= 0 && row.page_idx < layout.pdf_info.length ? row.page_idx + 1 : null;
        const bbox = Array.isArray(row.bbox) && row.bbox.length === 4 && row.bbox.every(Number.isFinite) ? row.bbox : null;
        const type = row.type === 'text' ? (row.text_level ? 'heading' : 'paragraph') : row.type === 'image' ? 'figure' : row.type;
        blocks.push({ id: `b${index + 1}`, type, text, page, image, ...(grid ? { rows: grid.rows, caption } : {}), ...(type === 'equation' && row.text_format === 'latex' ? { tex: text.replace(/^\$\$\s*|\s*\$\$$/g, '') } : {}), source: { contentIndex: index, bbox, coordinateSpace: bbox ? 'mineru-native-unverified' : null } });
    }
    if (!blocks.length) throw new Error('MinerU 未返回正文块');
    const md = rawMd.toString('utf8');
    const refs = [...md.matchAll(/(!\[[^\]\n]*\]\(\s*)(<[^>\n]+>|[^\s)]+)|(<img\b[^>]*?\bsrc\s*=\s*["'])([^"']+)/gi)];
    const patches = [];
    for (const ref of refs) {
        const start = ref.index + (ref[1] || ref[3]).length;
        const value = ref[2] || ref[4];
        let url = value.startsWith('<') ? value.slice(1, -1) : value;
        if (!url) continue;
        patches.push({ start, end: start + value.length, value: await images(url) });
    }
    let markdown = '', offset = 0;
    for (const patch of patches) { markdown += md.slice(offset, patch.start) + patch.value; offset = patch.end; }
    markdown += md.slice(offset);
    return { files, blocks, markdown, provenance: { parser: 'mineru', api: 'v4', model: 'vlm', sourceMap: 'content_list-index; bbox retained verbatim, not normalized' } };
}
module.exports = { createMineru, unpackMineru };
