import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import { createRequire } from 'node:module';
import { createHostedToolCallCard, renderHostedAssistantSegments } from '../modules/renderer/hostedToolCallRendering.js';
import { createContentProcessor } from '../modules/renderer/contentProcessor.js';

const npmMarked = createRequire(import.meta.url)('marked');
const { marked } = npmMarked;
const vendorMarkedSource = readFileSync(new URL('../vendor/marked.min.js', import.meta.url), 'utf8');
const katexSource = readFileSync(new URL('../vendor/katex.min.js', import.meta.url), 'utf8');
const autoSource = readFileSync(new URL('../vendor/auto-render.min.js', import.meta.url), 'utf8');
const args = JSON.stringify({ tool_name: '<em>Lookup</em>', query: '<img src="test">\nnext line\\n', limit: 2 });
const call = id => ({
    id, type: 'function', function: { name: 'vcptools', arguments: args },
});

test('saved hosted calls render between their text segments with original parallel IDs', t => {
    const dom = new JSDOM();
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const root = document.createElement('div');
    const history = JSON.parse(JSON.stringify([
        { content: '## A' }, { tool_calls: [call('a'), call('b')] },
        { content: '## 回执一\n\n### B' }, { tool_calls: [call('c')] },
        { content: '## 回执二\n\n### C' },
    ]));
    root.innerHTML = renderHostedAssistantSegments(history, source => marked.parse(source), document);
    assert.deepEqual([...root.children].map(node => node.dataset.vcpToolCallId || node.textContent),
        ['A', 'a', 'b', '回执一', 'B', 'c', '回执二', 'C']);
    const card = root.querySelector('[data-vcp-block-type="tool-use"]');
    const payload = card.querySelector('template').content;
    assert.equal(payload.querySelector('pre').textContent, 'tool_name: <em>Lookup</em>\nquery: <img src="test">\n  next line\\n\nlimit: 2');
    assert.equal(history[1].tool_calls[0].function.arguments, args);
    assert.equal(card.querySelector('.vcp-tool-name-highlight').textContent, '<em>Lookup</em>');
    assert.equal(card.querySelector('em, img'), null);
    assert.equal(payload.querySelector('img'), null);
});

test('FC-only and an unclosed source segment cannot swallow a hosted call', t => {
    const dom = new JSDOM();
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const root = document.createElement('div');
    const fc = { tool_calls: [call('a')] };
    root.innerHTML = renderHostedAssistantSegments([fc], () => assert.fail('FC is not Markdown'), document);
    assert.equal(root.firstElementChild.dataset.vcpToolCallId, 'a');
    for (const content of ['<pre>open', '<!-- open', '<textarea>open', '<plaintext>open']) {
        root.innerHTML = renderHostedAssistantSegments([{ content }, fc, { content: '<h2>after</h2>' }],
            source => source, document);
        assert.equal(root.querySelector('.vcp-hosted-tool-call').parentElement, root);
        assert.equal(root.querySelector('h2').parentElement, root);
    }
});

const diary = (id, fields, name = 'vcptools') => ({
    id, type: 'function', function: { name, arguments: JSON.stringify({ tool_name: 'DailyNote', ...fields }) },
});

test('native DailyNote uses the shared card in live and reopened mixed batches', t => {
    const dom = new JSDOM();
    t.after(() => dom.window.close());
    const { window } = dom;
    const { document } = window;
    window.marked = marked;
    const calls = [
        diary('note', { command: 'create', valet: 'Kerr', Date: '2026-11-26', fileName: '<b>今晚</b>', folder: 'Kerr的知识', Content: '**第一段**\n同段下一行\n\n第二段\\n保留\n\n<script>throw 0</script>', Tag: 'FC, 日记' }),
        call('lookup'),
        diary('edit', { command: 'update', maid: 'Nova', target: '旧 **内容**\r\n旧下一行', replace: '新内容\n新下一行' }),
    ];
    const original = JSON.stringify(calls);
    const live = createHostedToolCallCard(document, calls);
    const reopened = document.createElement('div');
    reopened.innerHTML = renderHostedAssistantSegments([{ tool_calls: JSON.parse(original) }], source => marked.parse(source), document);
    assert.deepEqual([...live.children].map(card => card.outerHTML), [...reopened.children].map(card => card.outerHTML));
    assert.deepEqual([...live.children].map(card => card.dataset.vcpToolCallId), ['note', 'lookup', 'edit']);
    const [note, lookup, edit] = live.children;
    assert.ok(note.matches('.maid-diary-bubble.valet-diary-bubble'));
    assert.equal(note.querySelector('.diary-title').textContent, '<b>今晚</b>');
    assert.equal(note.querySelector('.diary-date').textContent, '2026-11-26');
    assert.equal(note.querySelector('.diary-folder-name').textContent, 'Kerr的知识');
    assert.equal(note.querySelector('.diary-content strong').textContent, '第一段');
    assert.equal(note.querySelector('.diary-content > p').innerHTML, '<strong>第一段</strong><br>同段下一行');
    assert.equal(note.querySelectorAll('.diary-content br').length, 1);
    assert.ok(note.querySelector('.diary-content').textContent.includes('第二段\\n保留'));
    assert.match(note.querySelector('.diary-content').textContent, /Tag:FC, 日记/);
    assert.equal(note.querySelector('script'), null);
    assert.ok(lookup.matches('.vcp-tool-use-bubble'));
    assert.ok(edit.matches('[data-vcp-block-type="maid-diary-update"]'));
    assert.equal(edit.querySelector('.diary-update-before strong').textContent, '内容');
    assert.equal(edit.querySelector('.diary-update-before p').innerHTML, '旧 <strong>内容</strong><br>旧下一行');
    assert.equal(edit.querySelector('.diary-update-after p').innerHTML, '新内容<br>新下一行');
    assert.equal(JSON.stringify(calls), original);
});

test('native DailyNote protects multiline LaTeX cases and inline formulas through KaTeX rendering', async t => {
    const dom = new JSDOM('<!doctype html><body><div id="root"></div></body>', { runScripts: 'outside-only' });
    t.after(() => dom.window.close());
    const { window } = dom;
    const { document } = window;
    window.marked = marked;
    window.eval(katexSource);
    window.eval(autoSource);
    const processor = createContentProcessor();
    t.after(() => processor.dispose());

    const casesFormula = String.raw`$$P_{\mathrm{start}}(S_i) = \begin{cases} 1.0, & \text{存在过期耗尽桶 } (\text{reset\_time} \le t) \land (t - t^{\mathrm{sync}}_i \ge 15\,\mathrm{min}) \\ 0.08 + 0.77\,S_i^{1.2}, & (t - t^{\mathrm{sync}}_i \ge 20\,\mathrm{min}) \land (t \ge t^{\mathrm{roll\_lock}}_i) \\ 0, & \text{否则} \end{cases}$$`;
    const body = [
        casesFormula,
        '',
        '区间 $[0.78, 1.25]$、分布 Kumaraswamy$(a, b)$、紧凑比较 $a<b$ 后文本完整。<script>throw 0</script>',
    ].join('\n');

    const root = document.getElementById('root');
    root.append(createHostedToolCallCard(document, [
        diary('latex-note', { command: 'create', maid: 'Nova', Date: '2026-12-11', folder: '项目维护', Content: body, Tag: 'LaTeX, FC' }),
    ]));
    await processor.processRenderedContentAsync(root, { enableAiMessageButtons: false });

    const note = root.querySelector('.maid-diary-bubble');
    assert.ok(note);
    assert.equal(note.querySelector('.katex-error'), null);
    assert.equal(note.querySelectorAll('.katex-display').length, 1);
    const inlineFormulas = [...note.querySelectorAll('.katex annotation')]
        .filter(node => !node.closest('.katex-display')).map(node => node.textContent);
    assert.deepEqual(inlineFormulas, ['[0.78, 1.25]', '(a, b)', 'a<b']);
    assert.match(note.textContent, /后文本完整/);
    assert.equal(note.querySelector('script'), null);
});

test('native DailyNote keeps single tildes literal and preserves breaks without mutating global marked', t => {
    const vendorRealm = vm.createContext({});
    vm.runInContext(vendorMarkedSource, vendorRealm);
    const sample = '把 6,000~8,000 行大文件按职责拆成 300~600 行，~~真删除~~保留\n第二行，见 [链接](https://example.com/a~b?q=~x~)。';
    for (const [name, markedNamespace] of [['npm', npmMarked], ['vendor', vendorRealm.marked]]) {
        const dom = new JSDOM();
        t.after(() => dom.window.close());
        const { window } = dom;
        window.marked = markedNamespace;
        const batch = createHostedToolCallCard(window.document, [
            diary(`${name}-create`, { command: 'create', maid: 'Nova', Date: '2026-12-22', folder: 'Nova的知识', Content: sample, Tag: '波浪号' }),
            diary(`${name}-update`, { command: 'update', maid: 'Nova', target: sample, replace: '6,000~8,000 改完' }),
        ]);
        const note = batch.querySelector('.maid-diary-bubble .diary-content');
        assert.ok(note, `${name} create card`);
        assert.equal(note.querySelector('del')?.textContent, '真删除', `${name} double tilde`);
        assert.ok(note.querySelector('br'), `${name} breaks preserved`);
        assert.ok(note.textContent.includes('6,000~8,000 行大文件按职责拆成 300~600 行'), `${name} literal ranges`);
        assert.equal(note.querySelector('a')?.getAttribute('href'), 'https://example.com/a~b?q=~x~', `${name} link with tildes`);
        const before = batch.querySelector('.diary-update-before');
        assert.equal(before.querySelector('del')?.textContent, '真删除', `${name} update double tilde`);
        assert.ok(before.querySelector('br'), `${name} update breaks preserved`);
        assert.ok(before.textContent.includes('6,000~8,000 行大文件按职责拆成 300~600 行'), `${name} update literal ranges`);
        assert.match(markedNamespace.parse('~a~ ~b~'), /<del>/, `${name} global marked stays unmutated`);
    }
});

test('native DailyNote falls back cleanly when marked lacks Marked constructor or throws', t => {
    const dom = new JSDOM();
    t.after(() => dom.window.close());
    const { window } = dom;
    window.marked = { parse: text => `<p>mock:${text}</p>` };
    const fallbackCard = createHostedToolCallCard(window.document, [
        diary('no-ctor', { command: 'create', maid: 'Nova', Content: '6,000~8,000' }),
    ]);
    assert.ok(fallbackCard.querySelector('.diary-content').textContent.includes('mock:6,000~8,000'));

    window.marked = { Marked: function Broken() { throw new Error('boom'); } };
    const errorCard = createHostedToolCallCard(window.document, [
        diary('broken-ctor', { command: 'create', maid: 'Nova', Content: '6,000~8,000\n第二行' }),
    ]);
    assert.ok(errorCard.querySelector('.diary-content').innerHTML.includes('6,000~8,000<br>第二行'));
});

test('unsupported DailyNote operations and malformed or external calls stay generic', t => {
    const dom = new JSDOM();
    t.after(() => dom.window.close());
    const batch = createHostedToolCallCard(dom.window.document, [
        diary('unknown', { command: 'remove', Content: 'example' }),
        diary('external', { command: 'create', Content: 'example' }, 'another_function'),
        diary('incomplete', { command: 'create' }),
        { id: 'invalid', function: { name: 'vcptools', arguments: '{' } },
    ]);
    assert.equal(batch.querySelectorAll('.vcp-tool-use-bubble').length, 4);
});


test('textarea tail edit preserves FC order and sealed replay across mixed line endings', async t => {
    const { reconcileEditedAssistantSegments: edit, expandHostedHistoryMessage: replay } = await import('../modules/chat/hostedToolHistory.js');
    const dom = new JSDOM();
    t.after(() => dom.window.close());
    const { document } = dom.window;
    const area = document.createElement('textarea');
    const root = document.createElement('div');
    const ids = ['a', 'b', 'c'];
    const flat = parts => parts.map(p => p.content ?? '').join('');
    const parts = ids.flatMap((id, i) => [
        { tool_calls: [call(id)] },
        { receipt: true, content: `\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:${id}]>>>\n${id}${['\r\n', '\r', '\n'][i]}ok\n<<<[VCP_TOOL_BATCH_END:${id}]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n` },
    ]);
    parts.push({ content: 'NewAPI' });
    assert.equal(edit(parts, flat(parts)), parts);
    area.value = flat(parts);
    let saved = parts;
    for (const tail of ['NewAPI', '', '<']) {
        const content = area.value.replace(/NewAPI$/, tail);
        saved = edit(saved, content);
        assert.equal(flat(saved), content);
        const model = JSON.parse(JSON.stringify({ role: 'assistant', content, assistantSegments: saved }));
        const turns = replay(model);
        assert.deepEqual(turns.map(m => m.role), ['user', 'user', 'user', ...(tail ? ['assistant'] : [])]);
        ids.forEach((id, i) => assert.ok(turns[i].content.includes(`BATCH_START:${id}]`)));
        root.innerHTML = renderHostedAssistantSegments(model.assistantSegments, s => s.includes('BATCH_START:') ? `<p>${s.match(/BATCH_START:(\w+)/)[1]}-result</p>` : marked.parse(s), document);
        assert.deepEqual([...root.children].map(n => n.dataset.vcpToolCallId || n.textContent),
            ['a', 'a-result', 'b', 'b-result', 'c', 'c-result', ...(tail ? [tail] : [])]);
    }
    assert.equal(flat(edit([{ content: 'x\r' }, { content: '\ny' }], 'x\ny')), 'x\ny');
});

test('FC preview renders split escapes as inert text; history retains the unfinished raw suffix', async () => {
    const { createDraftView } = await import('../modules/renderer/fcDraft.js');
    const { window } = new JSDOM('');
    const view = createDraftView(window.document);
    const raw = '{"code":"<img src=x>\\nhi\\u00';
    for (const c of raw) view.append({ parts: [{ index: 0, arguments: c }] });
    assert.equal(view.root.querySelector('img'), null);
    assert.match(view.root.textContent, /x>\nhi/);
    const segment = { tool_call_draft: [{ index: 0, arguments: raw }] };
    window.document.body.innerHTML = renderHostedAssistantSegments([segment], String, window.document);
    assert.equal(window.document.querySelector('img'), null);
    assert.equal(window.document.querySelector('details pre').textContent, raw);
    window.close();
});