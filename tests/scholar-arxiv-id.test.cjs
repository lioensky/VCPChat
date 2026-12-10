const { test } = require('node:test');
const assert = require('node:assert/strict');
const { sources } = require('../modules/scholar/sources');

const id = '2605.27295';
const paper = `<meta name="citation_arxiv_id" content="${id}">
    <meta name="citation_title" content="Gemini Embedding 2">
    <meta name="citation_date" content="2026/05/26">
    <meta name="citation_author" content="An Author">
    <div class="submission-history"><strong><a href="/abs/${id}v1">[v1]</a></strong><strong>[v2]</strong></div>`;

for (const [query, target] of [[id, id], [` ArXiv: ${id} `, id], [`arxiv:${id}V2`, `${id}v2`],
    [`https://arxiv.org/pdf/${id}v2.pdf?download=1#page=2`, `${id}v2`]]) {
    test(`精确查找 ${query}`, async () => {
        let called = 0;
        const api = sources({fetcher: async url => {
            called++;
            assert.equal(url.href, `https://arxiv.org/abs/${target}`);
            return new Response(paper);
        }});
        const [row] = await api.searchArxiv(query, 1);
        assert.equal(row.arxiv, `${id}v2`);
        assert.equal(row.date, '2026-05-26');
        assert.deepEqual(await api.searchArxiv(query, 2), []);
        assert.equal(called, 1);
    });
}

test('拒绝版本不符；限流不冒充零结果，也不重试', async () => {
    const wrong = sources({fetcher: async () => new Response(paper)});
    await assert.rejects(wrong.searchArxiv(`${id}v1`, 1), /未能确认/);
    let called = 0;
    const limited = sources({fetcher: async () => { called++; return new Response('', {status:429}); }});
    await assert.rejects(limited.searchArxiv(`arxiv:${id}`, 1), /HTTP 429/);
    assert.equal(called, 1);
});

test('版本无关的 OpenAlex DOI 只用于无版本查询', async () => {
    const doi = `10.48550/arxiv.${id}`;
    let called = 0;
    const api = sources({fetcher: async url => {
        called++;
        assert.equal(url.searchParams.get('filter'), `doi:${doi}`);
        assert.equal(url.searchParams.get('search'), null);
        return Response.json({results:[{id:'W1',doi:`https://doi.org/${doi}`},{id:'W2',doi:'10.1234/journal'}]});
    }});
    assert.deepEqual((await api.searchOpenAlex(`arxiv:${id}`, 1)).map(row => row.id), ['W1']);
    assert.deepEqual(await api.searchOpenAlex(`${id}v2`, 1), []);
    assert.deepEqual(await api.searchOpenAlex(id, 2), []);
    assert.equal(called, 1);
});

test('标题关键词仍走 arXiv Atom 分页', async () => {
    const api = sources({fetcher: async url => {
        assert.equal(url.origin, 'https://export.arxiv.org');
        assert.equal(url.searchParams.get('search_query'), 'all:"Gemini" AND all:"Embedding"');
        assert.equal(url.searchParams.get('start'), '20');
        return new Response('<feed/>');
    }});
    assert.deepEqual(await api.searchArxiv('Gemini Embedding', 2), []);
});
