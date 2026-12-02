const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { HistoryMutationQueue } = require('../modules/services/historyMutationQueue');
const { readOutline } = require('../modules/services/topicOutline');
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