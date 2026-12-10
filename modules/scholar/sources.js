const { load } = require('cheerio');

const limit = 80 * 1024 * 1024;
const normalizeDoi = value => String(value || '').replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').trim().toLowerCase();
const arxivPattern = /^(?:\d{4}\.\d{4,5}|[a-z][a-z.-]*\/\d{7})(v[1-9]\d*)?$/i;
const arxivId = value => {
    const id = String(value || '').trim().replace(/^arxiv:\s*/i, '')
        .replace(/^https?:\/\/(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\/([^?#]+)(?:[?#].*)?$/i, '$1')
        .replace(/\.pdf$/i, '');
    return arxivPattern.test(id) ? id.toLowerCase() : '';
};
const baseArxiv = id => id.replace(/v\d+$/, '');
const validArxivCategory = value => typeof value === 'string' && value.length <= 40 && /^[a-z]+(?:-[a-z]+)*(?:\.(?:[A-Z]{2}|[a-z]+(?:-[a-z]+)*))?$/.test(value);
const openalexId = value => /^W\d+$/.test(String(value)) ? value : '';
const versionNumber = id => Number(id?.match(/v(\d+)$/)?.[1] || 0);
const vendor = { arxiv: ['arxiv.org', 'export.arxiv.org'], openalex: ['api.openalex.org', 'content.openalex.org'] };

async function request(fetcher, address, source, maxSize, headers = {}) {
    const signal = AbortSignal.timeout(25_000);
    let url = new URL(address);
    for (let redirects = 0; redirects < 4; redirects++) {
        if (url.protocol !== 'https:' || url.username || url.password || url.port || !(vendor[source].includes(url.hostname) || (source === 'openalex' && redirects && /^[a-f0-9]+\.r2\.cloudflarestorage\.com$/.test(url.hostname)))) throw new Error('不支持此下载来源');
        const res = await fetcher(url, { signal, redirect: 'manual', headers });
        if ([301, 302, 303, 307, 308].includes(res.status)) {
            const target = res.headers.get('location');
            await res.body?.cancel();
            if (!target) throw new Error('空重定向');
            const next = new URL(target, url);
            if (next.origin !== url.origin) { headers = {}; next.searchParams.delete('api_key'); }
            url = next;
            continue;
        }
        if (!res.ok) { await res.body?.cancel(); throw new Error(`HTTP ${res.status}`); }
        if (Number(res.headers.get('content-length')) > maxSize) { await res.body?.cancel(); throw new Error('文件超过下载上限'); }
        const buffers = []; let size = 0;
        for await (const chunk of res.body) {
            size += chunk.byteLength;
            if (size > maxSize) throw new Error('文件超过下载上限');
            buffers.push(Buffer.from(chunk));
        }
        return Buffer.concat(buffers, size);
    }
    throw new Error('重定向次数超限');
}

function normalizeOpenAlex(work) {
    const id = openalexId(String(work.id || '').split('/').pop());
    if (!id) return null;
    const doi = normalizeDoi(work.doi);
    // 只有 arXiv DOI 或直接标识这个预印本的主来源才用于合并，不能把 related location 当同一版本。
    const preprint = doi.startsWith('10.48550/arxiv.') ? arxivId(doi.slice('10.48550/arxiv.'.length)) : '';
    const words = [];
    for (const [word, positions] of Object.entries(work.abstract_inverted_index || {})) {
        for (const i of positions) if (Number.isInteger(i) && i >= 0 && i < 16000) words[i] = word;
    }
    return { source: 'openalex', id, arxiv: preprint, doi, title: work.display_name || work.title || id,
        date: work.publication_date || '', abstract: words.filter(Boolean).join(' '),
        authors: (work.authorships || []).map(x => x.author?.display_name).filter(Boolean),
        tags: [...(work.keywords || []), ...(work.topics || [])].slice(0, 10).map(x => x.display_name).filter(Boolean),
        pdf: Boolean(work.content_urls?.pdf || work.has_content?.pdf), xml: Boolean(work.content_urls?.grobid_xml || work.has_content?.grobid_xml) };
}

function parseAtom(xml) {
    const $ = load(xml, { xmlMode: true });
    return $('entry').toArray().map(entry => {
        const node = $(entry);
        const id = arxivId(node.children('id').text());
        if (!id) return null;
        const clean = name => node.children(name).text().replace(/\s+/g, ' ').trim();
        return { source: 'arxiv', id: baseArxiv(id), arxiv: id, doi: `10.48550/arxiv.${baseArxiv(id)}`,
            title: clean('title'), date: clean('published').slice(0, 10), abstract: clean('summary'),
            authors: node.children('author').children('name').toArray().map(a => $(a).text()),
            tags: node.children('category').toArray().map(a => $(a).attr('term')).filter(Boolean) };
    }).filter(Boolean);
}

const tableSpan = value => /^[1-9]\d{0,2}$/.test(value || '') ? Math.min(100, Number(value)) : 1;
function structured(buffer, kind) {
    const xml = kind === 'tei';
    const $ = load(buffer.toString('utf8'), xml ? { xmlMode: true } : {});
    const root = xml ? $('TEI > text > body').first() : $('article').first();
    if (!root.length) throw new Error('未找到结构化正文');
    const blocks = [];
    const preserve = new Set(xml ? ['head', 'p', 'formula', 'figDesc', 'caption', 'item', 'row']
        : ['h1','h2','h3','h4','h5','p','figcaption','caption','li','tr','pre','math','table']);
    const ignore = new Set(['script','style','template','nav','iframe','object','svg','annotation-xml','noscript','button','img']);
    const normalize = value => value.replace(/\s+/g, ' ').trim();
    const mathTex = node => $(node).find('annotation').filter((_, a) => /tex/i.test($(a).attr('encoding') || '')).first().text() || $(node).attr('alttext') || '';
    function text(node) {
        if (node.type === 'text') return node.data;
        if (ignore.has(node.name)) return '';
        if (node.name === 'math') return mathTex(node) || $(node).text();
        if (node.name === 'br') return ' ';
        return (node.children || []).map(text).join(['tr','row'].includes(node.name) ? ' | ' : '');
    }
    const display = node => $(node).hasClass('ltx_equation') || $(node).hasClass('ltx_equationgroup') ||
        (node.name === 'math' && $(node).attr('display') === 'block') || (xml && node.name === 'formula' && node.parent?.name !== 'p');
    function formula(node) {
        const math = node.name === 'math' ? [node] : $(node).find('math').toArray();
        const number = normalize($(node).find('.ltx_tag_equation, .ltx_tag_equationgroup, label').text());
        if (!math.length) {
            const label = xml ? normalize($(node).children('label').last().text()) : '';
            const previous = xml ? $(node).prev() : null;
            if (xml && normalize(text(node)) === ')' && previous.is('formula') && /\(\s*\d+(?:\.\d+)*$/.test(previous.text().trim()) && blocks.at(-1)?.number) return;
            const tail = xml && /^\d+(?:\.\d+)*$/.test(label) && $(node).children().last().is('label');
            const value = normalize(tail ? (node.children || []).filter(child => child.name !== 'label').map(text).join('') : text(node));
            if (value) blocks.push({ type: 'equation', text: tail ? value.replace(/\(\s*$/, '').trimEnd() : value, ...(tail ? { number: `(${label})` } : {}) });
            return;
        }
        for (const [index, expression] of math.entries()) {
            const tex = mathTex(expression);
            blocks.push({ type: 'equation', text: tex || normalize(text(expression)), tex, number: index === math.length - 1 ? number : '' });
        }
    }
    function inline(node, parts) {
        if (ignore.has(node.name)) return;
        const tail = parts.at(-1);
        const append = value => {
            if (typeof tail === 'string') parts[parts.length - 1] += value;
            else parts.push(value);
        };
        if (node.type === 'text') append(node.data.replace(/\s+/g, ' '));
        else if (node.name === 'br') append(' ');
        else if (node.name === 'math') {
            const tex = mathTex(node);
            if (tex) parts.push({ tex });
            else append(text(node));
        } else for (const child of node.children || []) inline(child, parts);
    }
    function table(node) {
        const rows = $(node).find(xml ? 'row' : 'tr').filter((_, row) => $(row).closest('table')[0] === node).toArray().map(row => {
            const group = xml ? 'tbody' : row.parent?.name;
            const cells = $(row).children(xml ? 'cell' : 'th, td').toArray().map(cell => {
                const parts = [];
                inline(cell, parts);
                return { text: normalize(text(cell)), ...(parts.some(part => typeof part !== 'string') ? { parts } : {}),
                    header: group === 'thead' || cell.name === 'th' || $(row).attr('role') === 'label' || $(cell).attr('role') === 'label',
                    colSpan: tableSpan($(cell).attr(xml ? 'cols' : 'colspan')), rowSpan: tableSpan($(cell).attr(xml ? 'rows' : 'rowspan')) };
            });
            return { group: group === 'thead' || group === 'tfoot' ? group : 'tbody', cells };
        }).filter(row => row.cells.length);
        const caption = normalize(text($(node).children('caption').first()[0] || {}));
        if (rows.length) blocks.push({ type: 'table', caption, rows,
            text: [caption, ...rows.map(row => row.cells.map(cell => cell.text).join(' | '))].filter(Boolean).join('\n') });
        else if (caption) blocks.push({ type: 'caption', text: caption });
    }
    function visit(node) {
        if (ignore.has(node.name)) return;
        if (display(node)) { formula(node); return; }
        if (node.name === 'table') { table(node); return; }
        if (!preserve.has(node.name)) {
            for (const child of node.children || []) visit(child);
            return;
        }
        const heading = /^h[1-5]$|^head$/.test(node.name);
        let value = '', parts = [];
        const flush = () => {
            const content = normalize(value);
            const type = heading ? 'heading' : ['figcaption', 'figDesc', 'caption'].includes(node.name) ? 'caption' : 'paragraph';
            if (content) blocks.push({ type, text: content, ...(heading ? { level: Number(node.name[1]) || 2 } : {}),
                ...(parts.some(part => typeof part !== 'string') ? { parts } : {}) });
            value = ''; parts = [];
        };
        function collect(child) {
            if (ignore.has(child.name)) return;
            if (display(child)) { flush(); formula(child); return; }
            if (child !== node && preserve.has(child.name) && !['math','formula'].includes(child.name)) { flush(); visit(child); return; }
            if (child.type === 'text' || ['math','br','tr','row'].includes(child.name)) {
                value += text(child);
                inline(child, parts);
            } else {
                if (xml && child.name === 's' && child.prev?.name === 's') { value += ' '; parts.push(' '); }
                for (const nested of child.children || []) collect(nested);
            }
        }
        collect(node);
        flush();
    }
    visit(root[0]);
    if (blocks.length < 2) throw new Error('结构化正文内容不足');
    return blocks;
}

function sources({ fetcher = fetch, key = () => '' } = {}) {
    let nextArxiv = 0;
    async function throttleArxiv() {
        const now = Date.now();
        const wait = Math.max(0, nextArxiv - now);
        if (wait > 6500) throw new Error('arXiv 搜索繁忙，请稍后重试');
        nextArxiv = now + wait + 3100;
                if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    }
    async function searchArxiv(query, page) {
        const exact = arxivId(query);
        if (exact) {
            if (page > 1) return [];
            await throttleArxiv();
            const html = await request(fetcher, `https://arxiv.org/abs/${exact}`, 'arxiv', 4 << 20);
            const $ = load(html.toString('utf8'));
            const field = name => $(`meta[name="citation_${name}"]`).first().attr('content')?.trim() || '';
            const id = baseArxiv(arxivId(field('arxiv_id')));
            // Submission history links to other versions; the displayed version is not linked.
            const active = $('.submission-history strong').toArray().filter(node => !$(node).find('a').length)
                .map(node => $(node).text().trim().match(/^\[(v[1-9]\d*)\]$/)?.[1]).filter(Boolean);
            const title = field('title');
            const revision = id + active[0];
            if (id !== baseArxiv(exact) || !title || active.length !== 1 || (versionNumber(exact) && exact !== revision)) {
                throw new Error('arXiv 摘要页未能确认所查论文的版本');
            }
            const subjects = $('.subjects').first();
            const tags = [...subjects.text().matchAll(/\(([a-z][a-z.-]*)\)/gi)].map(match => match[1]).filter(validArxivCategory);
            return [{source:'arxiv', id, arxiv:revision, doi:`10.48550/arxiv.${id}`, title,
                date:field('date').replaceAll('/', '-'), abstract:field('abstract'), tags,
                authors:$('meta[name="citation_author"]').toArray().map(node => $(node).attr('content')?.trim()).filter(Boolean)}];
        }
        const terms = query.replace(/["\\]/g, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 16);
        if (!terms.length) return [];
        await throttleArxiv();
        const params = new URLSearchParams({ search_query: terms.map(term => `all:"${term}"`).join(' AND '), start: String((page - 1) * 20), max_results: '20' });
        return parseAtom((await request(fetcher, `https://export.arxiv.org/api/query?${params}`, 'arxiv', 4 << 20)).toString());
    }
    async function searchOpenAlex(query, page) {
        const exact = arxivId(query);
        // OpenAlex indexes the preprint DOI, not individual arXiv revisions.
        if (exact && (page > 1 || versionNumber(exact))) return [];
        const doi = exact && `10.48550/arxiv.${exact}`;
        const params = new URLSearchParams(doi ? { filter: `doi:${doi}`, 'per-page': '1' }
            : { search: query, 'per-page': '20', page: String(page) });
        if (key()) params.set('api_key', key());
        const data = JSON.parse(await request(fetcher, `https://api.openalex.org/works?${params}`, 'openalex', 8 << 20));
        if (!Array.isArray(data.results)) throw new Error('OpenAlex 响应格式错误');
        return data.results.map(normalizeOpenAlex).filter(row => row && (!doi || row.doi === doi));
    }
    async function download(record, kind) {
        if (kind === 'tex' && !versionNumber(record.arxiv)) throw new Error('没有明确的 arXiv 源码版本');
        if (record.source === 'arxiv' && versionNumber(record.arxiv)) {
            const route = { html: 'html', pdf: 'pdf', tex: 'src' }[kind];
            if (!route || !arxivId(record.arxiv)) throw new Error('不支持的 arXiv 制品');
            return request(fetcher, `https://arxiv.org/${route}/${record.arxiv}`, 'arxiv', kind === 'html' ? 12 << 20 : limit);
        }
        if (record.source !== 'openalex' || !openalexId(record.id) || !['tei','pdf'].includes(kind)) throw new Error('未提供此正文');
        const token = key();
        if (!token) throw new Error('OpenAlex 全文下载需要 API key，请在学术设置填写');
        const url = new URL(`https://content.openalex.org/works/${record.id}.${kind === 'tei' ? 'grobid-xml' : 'pdf'}`);
        url.searchParams.set('api_key', token);
        return request(fetcher, url, 'openalex', kind === 'tei' ? 12 << 20 : limit);
    }
        async function recent(source, {term = '', category = '', topic = '', from, to, page = 1}) {
        const day = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toJSON()?.slice(0, 10) === s;
        if (!day(from) || !day(to) || from > to || !Number.isSafeInteger(page) || page < 1 || page > 500) throw new Error('无效的雷达扫描范围或页码');
        if (typeof term !== 'string' || term.length > 200) throw new Error('无效的检索词');
        term = term.trim();
        if (source === 'arxiv') {
                        if (category && !validArxivCategory(category)) throw new Error('无效的 arXiv 分类');
            const words = term.match(/[\p{L}\p{N}-]+/gu) || [];
            if (!category && !words.length) throw new Error('arXiv 订阅需要分类或关键词');
            const terms = [...(category ? [`cat:${category}`] : []), ...words.map(w => `all:"${w}"`), `submittedDate:[${from.replaceAll('-', '')}0000 TO ${to.replaceAll('-', '')}2359]`];
            const params = new URLSearchParams({search_query: terms.join(' AND '), sortBy: 'submittedDate', sortOrder: 'descending', start: String((page-1)*20), max_results:'20'});
            await throttleArxiv();
            return parseAtom((await request(fetcher, `https://export.arxiv.org/api/query?${params}`, source, 4<<20)).toString());
        }
        if (source !== 'openalex' || (topic && !/^T\d+$/.test(topic)) || (!term && !topic)) throw new Error('OpenAlex 订阅需要主题 ID 或关键词');
        const filter = [`from_publication_date:${from}`, `to_publication_date:${to}`, ...(topic ? [`topics.id:${topic}`] : [])];
        const params = new URLSearchParams({filter: filter.join(','), sort:'publication_date:desc', 'per-page':'20', page:String(page)});
        if (term) params.set('search', term);
        if (key()) params.set('api_key', key());
        const data = JSON.parse(await request(fetcher, `https://api.openalex.org/works?${params}`, source, 8<<20));
        if (!Array.isArray(data.results)) throw new Error('OpenAlex 响应格式错误');
        return data.results.map(normalizeOpenAlex).filter(Boolean);
    }
    return { searchArxiv, searchOpenAlex, recent, download };
}

module.exports = { sources, structured, versionNumber, baseArxiv, normalizeOpenAlex, parseAtom, validArxivCategory };
