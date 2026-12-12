'use strict';
let dispatch;
const fields = new Map(Object.entries({
    search: ['query', 'page'], save: ['token'], list: ['query', 'folder', 'localTag', 'offset', 'limit'], get: ['id'],
    updatelocaltags: ['id', 'ids', 'add', 'remove'],
    createfolder: ['name'], move: ['id', 'folder'], download: ['id', 'mode'],
    read: ['id', 'hash', 'kind', 'readingId', 'page', 'pages', 'offset', 'limit'],
    searchtext: ['id', 'hash', 'kind', 'readingId', 'page', 'pages', 'offset', 'limit', 'query'],
    listdiscussion: ['id', 'hash', 'kind', 'after'],
    proposecorrection: ['id', 'readingId', 'blockId', 'after', 'reason'],
    publish: ['id', 'hash', 'kind', 'type', 'target', 'text']
}));
function initialize({ services } = {}) { dispatch = services?.scholarAgent; }

const field = (name, value) => value == null || value === '' ? '' : `${name}：${value}`;
const lines = (...values) => values.flat().filter(Boolean).join('\n');
const artifact = row => lines(field('格式', row.kind), field('版本', row.revision), field('hash', row.hash));
const folders = rows => rows.length ? `### 分类\n${rows.map(row => `- ${row.name} · ID: ${row.id}`).join('\n')}` : '暂无分类。';
function paper(row) {
    const { record } = row;
    return lines(`### ${record.title}`, field('token', row.token), field('馆藏 ID', row.id),
        row.saved ? '已入库' : '', field('日期', record.date), field('作者', record.authors?.join('、')),
        field('DOI', record.doi), field('来源', row.sources?.join(' / ') || record.source), field('来源关键词／分类', (row.indexTags ?? record.tags)?.join('、')),
        field('本地标签', row.localTags?.join('、')),
        row.folder != null ? field('分类 ID', row.folder) : '', record.abstract && `\n${record.abstract}`, '');
}
function sourceText(text) {
    const fence = '`'.repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), match => match[0].length + 1)));
    return `${fence}text\n${text}\n${fence}`;
}
function render(command, data) {
    switch (command) {
    case 'search': return lines('## 在线检索', `本页 ${data.items.length} 条结果`, data.hasMore ? '可继续查询下一页。' : '', data.warnings, data.items.map(paper));
    case 'list': return lines('## 本地馆藏', `共 ${data.total} 条，本页 ${data.items.length} 条`, folders(data.folders), data.items.map(paper));
    case 'updatelocaltags': return lines(`## 本地标签 · 成功 ${data.items.length} 篇，失败 ${data.failures.length} 篇`,
        data.items.map(({ id, localTags }) => `- ${id}：${localTags.join('、') || '无标签'}`),
        data.failures.map(({ id, error }) => `- ${id}：${error}`));
    case 'createfolder': return lines('## 已处理分类创建', folders(data));
    case 'move': return lines('## 已移动馆藏', paper(data), field('目标分类', data.folder ?? '未分类'));
    case 'download': return lines('## 已下载入库', paper(data.item), artifact(data.artifact), data.warnings);
    case 'proposecorrection': return lines('## 待审校对提案', field('提案 ID', data.id), field('阅读稿 ID', data.readingId), field('块', data.blockId), field('署名', data.author));
    case 'publish': return lines('## 已发布学术条目', field('序号', data.seq), field('类别', data.type), field('位置', data.target), field('署名', data.author));
    case 'listdiscussion': return lines('## 学术讨论', field('nextAfter', data.nextAfter), data.items.length ? data.items.map(row =>
        lines(`### #${row.seq} · ${row.type}`, field('署名', row.author), field('位置', row.target), sourceText(row.text))) : '暂无内容。');
    case 'get': case 'save': return lines(command === 'get' ? '## 馆藏详情' : '## 已收藏书目', paper(data),
        data.artifacts.length ? data.artifacts.map(row => `\n${artifact(row)}`) : '仅书目，尚无本地制品。',
        data.readings?.map(r => `阅读稿 ${r.id} · ${r.parser} · ${r.kind} · hash ${r.hash}`) || []);
    case 'read': case 'searchtext': return lines(command === 'read' ? '## 论文正文' : '## 正文检索',
        data.title, field('馆藏 ID', data.id), artifact(data), field('阅读稿 ID', data.readingId), field('提示', data.warning),
        data.pageRange && field('请求页段', data.pageRange.join('–')),
        data.emptyTextPages?.length && field('无文本层结果的页', data.emptyTextPages.join('、')),
        data.requestedLimit != null && field('提示', `请求 limit=${data.requestedLimit} 超过单次上限，本次已按 limit=${data.limit} 返回。`),
        `本次范围内 ${data.total} 条`, field('nextOffset', data.nextOffset),
        data.items.length === 0 ? '当前范围没有可返回的片段。' : data.items.map(row =>
            `\n### ${row.page ? `第 ${row.page} 页` : `块 ${row.block}${row.section ? ` · ${row.section}` : ''}`}${row.blockId ? ` · 块 ${row.blockId}` : ''} · 偏移 ${row.offset}\n${sourceText(row.text)}`));
    }
}
async function processToolCall(args) {
    if (!dispatch) throw new Error('V 学术馆藏服务不可用');
    const command = typeof args?.command === 'string' ? args.command.trim().toLowerCase() : '';
    if (command === 'submittaskresult') {
        if (typeof args.taskId !== 'string' || !/^[0-9a-f-]{36}$/.test(args.taskId)) throw new Error('无效 taskId');
        let result = args.result;
        const raw = typeof result === 'string' ? result : JSON.stringify(result);
        if (!raw || raw.length > 150_000) throw new Error('无效或超限的交卷');
        if (typeof result === 'string') {
            try { result = JSON.parse(result); } catch { throw new Error('result 不是合法 JSON'); }
        }
        if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('result 必须是对象');
        const data = await dispatch(command, { taskId: args.taskId, result });
        return { content: [{ type: 'text', text: `accepted · ${data.jobId}` }], details: data };
    }
    if (!fields.has(command)) throw new Error('未知学术命令');
    const params = Object.fromEntries(fields.get(command).flatMap(key => {
        if (!Object.hasOwn(args, key)) return [];
        let value = args[key];
        if (command === 'updatelocaltags' && key !== 'id') {
            if (typeof value === 'string' && value.length <= 8192) {
                try { value = JSON.parse(value); } catch { throw Error(`无效 JSON 数组：${key}`); }
            }
            if (!Array.isArray(value) || value.length > 32 || value.some(v => typeof v !== 'string' || v.length > 64)) throw Error(`无效数组：${key}`);
            return [[key, value]];
        }
        // 交给馆藏门面的整数校验生成可直接用于重试的回执。
        const integerParameter = ['offset', 'limit', 'page', 'pages'].includes(key) || (command === 'move' && key === 'folder');
        if (integerParameter && typeof value !== 'string') return [[key, value]];
        if ((typeof value !== 'string' && typeof value !== 'number') || String(value).length > (key === 'text' ? 6000 : command === 'proposecorrection' && key === 'after' ? 4000 : key === 'reason' ? 1000 : 512)) throw new Error(`无效参数：${key}`);
        return [[key, value]];
    }));
    if (command === 'publish' || command === 'proposecorrection') {
        const names = [...new Set([args.maid, args.valet, args.valt].filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()))];
        if (names.length !== 1) throw new Error('请用 maid 或 valet 提供唯一署名（兼容 valt）');
        params.author = names[0];
    }
    const data = await dispatch(command, params);
    return { content: [{ type: 'text', text: render(command, data) }], details: data };
}
module.exports = { initialize, processToolCall };
