'use strict';
let dispatch;
const fields = new Map(Object.entries({
    search: ['query', 'page'], save: ['token'], list: ['query', 'folder', 'offset', 'limit'], get: ['id'],
    createfolder: ['name'], move: ['id', 'folder'], download: ['id', 'mode'],
    read: ['id', 'hash', 'kind', 'page', 'pages', 'offset', 'limit'],
    searchtext: ['id', 'hash', 'kind', 'page', 'pages', 'offset', 'limit', 'query'],
    listdiscussion: ['id', 'hash', 'kind', 'after'],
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
        field('DOI', record.doi), field('来源', row.sources?.join(' / ') || record.source), field('标签', record.tags?.join('、')),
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
    case 'createfolder': return lines('## 已处理分类创建', folders(data));
    case 'move': return lines('## 已移动馆藏', paper(data), field('目标分类', data.folder ?? '未分类'));
    case 'download': return lines('## 已下载入库', paper(data.item), artifact(data.artifact), data.warnings);
    case 'publish': return lines('## 已发布学术条目', field('序号', data.seq), field('类别', data.type), field('位置', data.target), field('署名', data.author));
    case 'listdiscussion': return lines('## 学术讨论', field('nextAfter', data.nextAfter), data.items.length ? data.items.map(row =>
        lines(`### #${row.seq} · ${row.type}`, field('署名', row.author), field('位置', row.target), sourceText(row.text))) : '暂无内容。');
    case 'get': case 'save': return lines(command === 'get' ? '## 馆藏详情' : '## 已收藏书目', paper(data),
        data.artifacts.length ? data.artifacts.map(row => `\n${artifact(row)}`) : '仅书目，尚无本地制品。');
    case 'read': case 'searchtext': return lines(command === 'read' ? '## 论文正文' : '## 正文检索',
        data.title, field('馆藏 ID', data.id), artifact(data), field('提示', data.warning),
        data.pageRange && field('请求页段', data.pageRange.join('–')),
        data.emptyTextPages?.length && field('无文本层结果的页', data.emptyTextPages.join('、')),
        `本次范围内 ${data.total} 条`, field('nextOffset', data.nextOffset),
        data.items.length === 0 ? '当前范围没有可返回的片段。' : data.items.map(row =>
            `\n### ${row.page ? `第 ${row.page} 页` : `块 ${row.block}${row.section ? ` · ${row.section}` : ''}`} · 偏移 ${row.offset}\n${sourceText(row.text)}`));
    }
}
async function processToolCall(args) {
    if (!dispatch) throw new Error('V 学术馆藏服务不可用');
    const command = typeof args?.command === 'string' ? args.command.trim().toLowerCase() : '';
    if (!fields.has(command)) throw new Error('未知学术命令');
    const params = Object.fromEntries(fields.get(command).flatMap(key => {
        if (!Object.hasOwn(args, key)) return [];
        const value = args[key];
        if ((typeof value !== 'string' && typeof value !== 'number') || String(value).length > (key === 'text' ? 6000 : 512)) throw new Error(`无效参数：${key}`);
        return [[key, value]];
    }));
    if (command === 'publish') {
        const names = [...new Set([args.maid, args.valet, args.valt].filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()))];
        if (names.length !== 1) throw new Error('请用 maid 或 valet 提供唯一署名（兼容 valt）');
        params.author = names[0];
    }
    const data = await dispatch(command, params);
    return { content: [{ type: 'text', text: render(command, data) }], details: data };
}
module.exports = { initialize, processToolCall };
