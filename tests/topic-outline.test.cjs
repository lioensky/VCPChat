const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { inspect, readOutline } = require('../modules/services/topicOutline');
for (const itemType of ['agent', 'group']) test(`${itemType}: outline follows committed history`, async t => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outline-')); t.after(() => fs.rm(root,{recursive:true,force:true}));
 const queue = new HistoryMutationQueue({ userDataDir: root }); const scope = { itemType,itemId:'owner',topicId:'topic' };
 const p = queue.getHistoryPath('owner','topic'), cache = path.join(path.dirname(p),'outline.json');
 await queue.replace(scope,[{role:'user',id:'q',content:'问'},{role:'assistant',id:'a',agentName:'Kerr',assistantSegments:[{tool_calls:[{function:{name:'ProjectForge'}}]}]}]);
 const first = JSON.parse(await fs.readFile(cache)); assert.match(first.rows[1].text,/ProjectForge/); assert.equal(first.rows[1].speaker,'Kerr');
 const stamp = (await fs.stat(cache,{bigint:true})).mtimeNs; assert.deepEqual(await readOutline(p),first); assert.equal((await fs.stat(cache,{bigint:true})).mtimeNs,stamp);
 await fs.writeFile(p,JSON.stringify([{role:'assistant',id:'a',content:'改写'}])); assert.deepEqual((await readOutline(p)).rows.map(x=>x.text),['改写']);
 await fs.writeFile(cache,'{'); assert.equal((await readOutline(p)).rows.length,1);
 await fs.rm(cache); assert.equal((await readOutline(p)).rows.length,1);
 await fs.rm(path.dirname(p),{recursive:true}); await assert.rejects(readOutline(p),{code:'ENOENT'}); await assert.rejects(fs.access(cache));
});

test('inventory reports cache state without repairing files or parsing history', async t => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outline-inventory-'));
 t.after(() => fs.rm(root, { recursive: true, force: true }));
 const history = path.join(root, 'history.json');
 const cache = path.join(root, 'outline.json');
 assert.deepEqual(await inspect(history), { status: 'history-missing', doc: null });
 await fs.writeFile(history, 'not JSON');
 assert.deepEqual(await inspect(history), { status: 'missing', doc: null });
 await assert.rejects(fs.access(cache), { code: 'ENOENT' });
 for (const invalid of ['{', '{"version":999,"rows":[]}', '{"version":1,"source":"x","rows":[null]}']) {
  await fs.writeFile(cache, invalid);
  assert.deepEqual(await inspect(history), { status: 'invalid', doc: null });
  assert.equal(await fs.readFile(cache, 'utf8'), invalid);
 }
 await fs.writeFile(history, '[]');
 await readOutline(history);
 assert.equal((await inspect(history)).status, 'empty');
 await fs.writeFile(history, JSON.stringify([{ role: 'assistant', content: 'AI-only standalone preview' }]));
 await readOutline(history);
 assert.equal((await inspect(history)).status, 'ready');
 const previous = await fs.readFile(cache, 'utf8');
 await fs.writeFile(history, 'not JSON again');
 const stale = await inspect(history);
 assert.equal(stale.status, 'stale');
 assert.equal(stale.doc.rows[0].text, 'AI-only standalone preview');
 assert.equal(await fs.readFile(cache, 'utf8'), previous);
});

test('outline strips rich DOM islands, style/script/think/tool blocks, preserves code generics and sticker img tags, and supplements short attachment messages idempotently', async t => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outline-rich-'));
 t.after(() => fs.rm(root, { recursive: true, force: true }));
 const history = path.join(root, 'history.json');
 const toolBlock = `${'<'.repeat(3)}[TOOL_REQUEST]${'>'.repeat(3)}\nmaid:\u300c\u59cb\u300dKerr\u300c\u672b\u300d,\ntool_name:\u300c\u59cb\u300dProjectForge\u300c\u672b\u300d\n${'<'.repeat(3)}[END_TOOL_REQUEST]${'>'.repeat(3)}`;
 const baseMessages = [
  {
   role: 'user',
   id: 'u1',
   content: '来看看吧？',
   attachments: [{ name: 'notes.md', extractedText: '讨论话题库与Vec<u8>泛型架构' }]
  },
  {
   role: 'assistant',
   id: 'a1',
   content: `<!-- comment --><think>internal reasoning</think><div id="vcp-root" class="card" style="background:#000"><style>.card{color:red}</style><svg><path d="M0 0"/></svg><h2>核心架构结论</h2><p>支持 Promise<string> 与<img src="http://example.test/images/小克表情包/害羞捂脸.png" width="60"></p></div>${toolBlock}`
  }
 ];
 await fs.writeFile(history, JSON.stringify(baseMessages));
 const doc = await readOutline(history);
 assert.match(doc.rows[0].text, /来看看吧？/);
 assert.match(doc.rows[0].text, /notes\.md.*Vec<u8>泛型架构/);
 assert.doesNotMatch(doc.rows[1].text, /<div|<style|<svg|comment|color:red|internal reasoning|TOOL_REQUEST/);
 assert.match(doc.rows[1].text, /核心架构结论.*Promise<string>/);
 assert.match(doc.rows[1].text, /<img src="http:\/\/example\.test\/images\/小克表情包\/害羞捂脸\.png"/);
 assert.match(doc.rows[1].text, /工具调用：ProjectForge/);
 await fs.writeFile(history, JSON.stringify([...baseMessages, { role: 'user', id: 'u2', content: '跟进' }]));
 const updated = await readOutline(history);
 assert.equal(updated.rows[0].text, doc.rows[0].text);
});

test('outline strips modern VCP_TOOL_BATCH and ROLE_DIVIDE envelopes and extracts real prose', async t => {
 const root = await fs.mkdtemp(path.join(os.tmpdir(), 'outline-batch-envelope-'));
 t.after(() => fs.rm(root, { recursive: true, force: true }));
 const history = path.join(root, 'history.json');
 const msgWithBatch = [
  '<<<[ROLE_DIVIDE_USER]>>>',
  '<<<[VCP_TOOL_BATCH_START:2026-12-22T19:53:42.723+08:00]>>>',
  '[本轮工具调用摘要:]\nFileOperator 调用成功 (记录ID: tcr-1)。\n[本轮工具调用摘要结束]',
  '<<<[VCP_TOOL_BATCH_END:2026-12-22T19:53:42.723+08:00]>>>',
  '<<<[END_ROLE_DIVIDE_USER]>>>',
  '<div id="vcp-root"><style>.x{color:#fff}</style><p>阶段验收摘要正文 Vec<u8></p></div>'
 ].join('\n');
 await fs.writeFile(history, JSON.stringify([{ role: 'assistant', id: 'm1', name: 'Nova', content: msgWithBatch }]));
 const doc = await readOutline(history);
 assert.doesNotMatch(doc.rows[0].text, /ROLE_DIVIDE|VCP_TOOL_BATCH|<div|<style/);
 assert.match(doc.rows[0].text, /工具调用：FileOperator/);
 assert.match(doc.rows[0].text, /阶段验收摘要正文 Vec<u8>/);
});