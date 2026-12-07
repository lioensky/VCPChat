import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { createMineru } from '../modules/scholar/mineru.js';
import { createLibrary } from '../modules/scholar/library.js';
import { createScholarAgent } from '../modules/scholar/agent.js';

test('v4 protocol, ZIP provenance, image localization, shared reading and durable translations', async t => {
    const zip = new JSZip();
    const img = Buffer.from('89504e470d0a1a0a', 'hex');
    const src = 'https://cdn-mineru.openxlab.org.cn/results/remote.jpg';
    const rows = [{ type: 'text', text: 'A $x$ paragraph', page_idx: 0, bbox: [0, 1, 10, 20] },
        { type: 'image', img_path: 'images/local.png', img_caption: ['Figure 1'], page_idx: 0 },
        { type: 'text', text: 'A misspelled paragraph', page_idx: 0 }];
    const md = `A $x$ paragraph\n\n![Local](images/local.png)\n\n![Remote](${src})\n\nA misspelled paragraph\n`;
    zip.file('full.md', md);
    zip.file('images/local.png', img);
    zip.file('paper_content_list.json', JSON.stringify(rows));
    zip.file('layout.json', JSON.stringify({ pdf_info: [{}] }));
    const payload = await zip.generateAsync({ type: 'nodebuffer' });
    const calls = [];
    const fetcher = async (raw, options) => {
        const url = String(raw);
        calls.push(url);
        if (url.endsWith('/file-urls/batch')) {
            assert.equal(options.headers.Authorization, 'Bearer fixture-only');
            assert.equal(JSON.parse(options.body).model_version, 'vlm');
            return Response.json({ code: 0, data: { batch_id: 'test-batch', file_urls: ['https://mineru.oss-cn-shanghai.aliyuncs.com/upload'] } });
        }
        assert.notEqual(options.headers?.Authorization, 'Bearer fixture-only');
        if (url.endsWith('/upload')) { assert.equal(options.method, 'PUT'); return new Response(null, { status: 200 }); }
        if (url.endsWith('/test-batch')) return Response.json({ code: 0, data: { extract_result: [{ state: 'done', full_zip_url: 'https://cdn-mineru.openxlab.org.cn/results/paper.zip' }] } });
        if (url.endsWith('/paper.zip')) return new Response(payload);
        if (url === src) return new Response(img);
        assert.fail(`unexpected URL ${url}`);
    };
    // The polling endpoint also authenticates; signed object endpoints must not.
    const mineru = createMineru({ token: () => 'fixture-only', fetcher: (url, options) => {
        if (String(url).endsWith('/test-batch')) {
            assert.equal(options.headers.Authorization, 'Bearer fixture-only');
            return fetcher(url, { ...options, headers: {} });
        }
        return fetcher(url, options);
    } });
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'vscholar-v4-'));
    t.after(() => fs.rm(temp, { recursive: true, force: true }));
    const root = path.join(temp, 'scholar');
    const pdf = path.join(temp, 'paper.pdf');
    await fs.writeFile(pdf, '%PDF-1.7\nfixture');
    let broken = false;
    const lib = createLibrary({ root, provider: {}, mineru, translate: async ({ text }) => ({ text: broken ? 'no placeholders' : text.replace('paragraph', '自然段'), model: 'fixture' }) });
    const { item: { id }, artifact: { hash } } = await lib.importPdf(pdf);
    const parsed = await lib.parsePdf({ id, hash });
    assert.equal(calls.length, 5);
    const readingId = parsed.readings[0].id;
    const dir = path.join(root, 'papers', id, 'readings', readingId);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'raw', 'content_list.json'))), rows);
    const reading = await fs.readFile(path.join(dir, 'reading.md'), 'utf8');
    assert.doesNotMatch(reading, /https:/);
    assert.equal([...reading.matchAll(/assets\//g)].length, 2);
    const scope = { id, readingId, blockId: 'b1' };
    assert.equal((await lib.translateBlock(scope)).text, 'A $x$ 自然段');
    broken = true;
    await assert.rejects(lib.translateBlock({ ...scope, refresh: true }), /占位符/);
    const offline = createLibrary({ root, provider: {} });
    assert.equal((await offline.translateBlock(scope, false)).text, 'A $x$ 自然段');
    const agent = createScholarAgent(async () => offline, () => assert.fail('not pdftotext'));
    const hits = await agent('searchtext', { id, hash, kind: 'pdf', readingId, query: 'Figure' });
    assert.equal(hits.items[0].blockId, 'b2');
    assert.equal(hits.items[0].page, 1);
    const change = { id, readingId, blockId: 'b3', author: 'Kerr', reason: 'Check original page', after: 'A corrected paragraph' };
    const proposed = await agent('proposecorrection', change);
    const stale = await agent('proposecorrection', { ...change, after: 'A competing paragraph' });
    const updated = await offline.decideCorrection({ id, proposalId: proposed.id, action: 'accept' });
    assert.equal(updated.readings[0].parser, 'corrected');
    assert.equal((await offline.readEdition({ id, readingId: updated.readings[0].id }))[2].text, change.after);
    assert.equal((await offline.readEdition({ id, readingId }))[2].text, 'A misspelled paragraph');
    await assert.rejects(offline.decideCorrection({ id, proposalId: stale.id, action: 'accept' }), /已有新版本/);
    await offline.decideCorrection({ id, proposalId: stale.id, action: 'reject' });
    assert.deepEqual(offline.listCorrections({ id, readingId }).map(row => row.status), ['rejected','accepted']);
});
