import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createLiveCalls } from '../modules/renderer/liveFcCards.js';
import { createHostedToolCallCard } from '../modules/renderer/hostedToolCallRendering.js';
import { createToolPresentation } from '../modules/renderer/toolPresentation.js';
const call = (id,args) => ({id,function:{name:'vcptools',arguments:args}});
for (const style of ['compact','grouped','inline','process','legacy']) test(`stream → commit ${style}`, t => {
 const dom = new JSDOM('<html data-ui-mode="next"><body><article class="message-item streaming"><div class="md-content"></div></article></body></html>');
 const doc = dom.window.document, root = doc.querySelector('article'), body = root.firstElementChild;
 const p = createToolPresentation({root,getProfile:()=>({toolPresentation:style,toolExpansion:'attention'})});
 t.after(()=>{p.dispose();dom.window.close();});
 const v = createLiveCalls(doc);body.append(v.root);
 const raw = JSON.stringify({tool_name:'ProjectForge',command:'CreateFile',nested:{tool_name:'DailyNote'},content:'<img src=x>\n"yes"'});
 function send(part){if(v.append([{parts:[part]}])) p.apply(body);}
 send({index:7,id:'ok',name:'vcptools',arguments:raw.slice(0,24)});
 const box = v.root.querySelector('[data-fc-phase]');
 for (const c of raw.slice(24)) send({index:7,arguments:c});
 assert.ok(box.classList.contains('expanded'));
 assert.match(box.textContent,/ProjectForge/);
 assert.match(box.textContent,/x>\n"yes"/);
 assert.equal(box.querySelector('img'),null);
 if(style!=='legacy') box.querySelector('.vcp-tool-row-toggle').click();
 send({index:1,id:'bad',arguments:'{'});
 if(style==='grouped') box.closest('.vcp-tool-process').querySelector('.vcp-tool-process-toggle').click();
 const calls=[call('ok',raw)], batch=createHostedToolCallCard(doc,calls);
 v.commit(batch,calls); body.append(...batch.children);p.apply(body);
 assert.equal(body.querySelector('[data-vcp-tool-call-id]'),box);
 assert.equal(body.querySelector('[data-fc-phase]'),null);
 if(style==='grouped') assert.equal(box.closest('.vcp-tool-process-body').hidden,true);
 if(style!=='legacy') assert.equal(box.classList.contains('expanded'),false);
});
test('diary drafts skip hidden metadata rows without DOM lookups on later frames', t => {
    const dom = new JSDOM('');
    t.after(() => dom.window.close());
    const view = createLiveCalls(dom.window.document);
    const append = args => view.append([{ parts: [{ index: 0, arguments: args }] }]);
    append('{"tool_name":"DailyNote","maid":"Nova","Date":"2025-01-01","Content":"');
    const box = view.root.firstElementChild;
    let lookups = 0;
    for (const key of ['querySelector', 'querySelectorAll']) {
        const query = box[key];
        box[key] = function (...args) { lookups++; return query.apply(this, args); };
    }
    for (const piece of 'body text that keeps streaming') append(piece);
    assert.equal(lookups, 0);
    assert.equal(view.root.querySelector('.diary-content').textContent, 'body text that keeps streaming');
});

test('an unchanged diary heading survives later fields until the card type changes', t => {
    const dom = new JSDOM('');
    t.after(() => dom.window.close());
    const view = createLiveCalls(dom.window.document);
    const append = args => view.append([{ parts: [{ index: 0, arguments: args }] }]);
    append('{"tool_name":"DailyNote","maid":"Nova","Content":"# Done","Tag":"ne');
    const heading = view.root.querySelector('.diary-content strong');
    assert.equal(heading.textContent, 'Done');
    append('w tag');
    assert.equal(view.root.querySelector('.diary-content strong') === heading, true);
    append('","tool_name":"Demo","a":1}');
    const rows = [...view.root.querySelectorAll('pre')].map(node => node.textContent);
    assert.deepEqual(rows, [
        'tool_name: DailyNote', 'maid: Nova', 'Content: # Done', 'Tag: new tag', 'tool_name: Demo', 'a: 1',
    ]);
});

test('late diary identity, incremental safe Markdown and escaped data', t=>{
 const dom=new JSDOM('');t.after(()=>dom.window.close());const doc=dom.window.document;
 const v=createLiveCalls(doc); const raw=JSON.stringify({Content:'**你好**\n<img src=x>',tool_name:'DailyNote',valet:'Kerr'});
 for(const c of raw) v.append([{parts:[{index:0,arguments:c}]}]);
 const box=v.root.firstChild;
 assert.equal(box.querySelector('.diary-content strong').textContent,'你好');assert.equal(box.querySelector('img'),null);
 const calls=[call('ok',raw)], batch=createHostedToolCallCard(doc,calls);v.commit(batch,calls);assert.equal(batch.firstChild,box);
});

test('long update has two separate inert sides',t=>{
 const dom=new JSDOM('');t.after(()=>dom.window.close());const v=createLiveCalls(dom.window.document);
 const target='甲'.repeat(9000), replace='乙'.repeat(5000);
 const raw=JSON.stringify({target,replace,tool_name:'DailyNote',command:'update'});
 for(let i=0;i<raw.length;i+=200) v.append([{parts:[{index:0,arguments:raw.slice(i,i+200)}]}]);
 assert.deepEqual([...v.root.querySelectorAll('.diary-update-content')].map(n=>n.textContent),[target,replace]);
});
test('grouped: late DailyNote never inherits a generic request group', t => {
 const dom = new JSDOM('<html data-ui-mode="next"><body><article class="message-item streaming"><div></div></article></body></html>');
 const doc=dom.window.document, root=doc.querySelector('article'), body=root.firstElementChild;
 const p=createToolPresentation({root,getProfile:()=>({toolPresentation:'grouped',toolExpansion:'attention'})});
 t.after(()=>{p.dispose();dom.window.close();});
 const v=createLiveCalls(doc);body.append(v.root);
 const raw=JSON.stringify({tool_name:'DailyNote',Content:'hello'});
 v.append([{parts:[{index:0,id:'note',name:'vcptools',arguments:'{'}]}]);p.apply(body);
 const box=body.querySelector('[data-fc-phase]');
 v.append([{parts:[{index:0,arguments:raw.slice(1)}]}]);p.apply(body);
 const calls=[call('note',raw)], batch=createHostedToolCallCard(doc,calls);
 v.commit(batch,calls);body.append(...batch.children);
 body.insertAdjacentHTML('beforeend','<div data-vcp-block-type="tool-call-summary"><div class="vcp-tool-call-summary-header">摘要</div></div>');
 p.apply(body);
 assert.equal(body.querySelector('.maid-diary-bubble'),box);
 assert.equal(!!box.closest('.vcp-tool-process'),false);
});

import { frameBudget, createPreviewQueue } from '../modules/renderer/streamBudget.js';
test('FC fair bounded frames, snapshot once, hidden catch-up', () => {
 const q=createPreviewQueue();
 q.push({replace:true,parts:[{index:3,name:'Demo',arguments:'😀abc'},{index:4,arguments:'xyz'}]});
 assert.equal(frameBudget(150,1,false,false),10);
 assert.equal(frameBudget(150,1,true,false),80);
 assert.equal(q.take(1)[0].parts[0].arguments,'😀');
 assert.equal(q.take(1)[0].parts[0].index,4);
 const tail=q.take(frameBudget(q.chars,1,false,true));
 assert.deepEqual(tail.map(p=>p.parts[0].arguments),['abc','yz']);
 assert.ok(tail.every(p=>!p.replace));assert.equal(q.chars,0);
});
test('diary frame animates only the new suffix and settles as text',t=>{
 const dom=new JSDOM('');t.after(()=>dom.window.close());const doc=dom.window.document;
 const view=createLiveCalls(doc);doc.body.append(view.root);
 const send=args=>view.append([{parts:[{index:0,arguments:args}]}],true);
 send('{"tool_name":"DailyNote","Content":"**标题**');send('正文');
 const run=doc.querySelector('.vcp-stream-element-fade-in');assert.equal(run.textContent,'正文');
 run.dispatchEvent(new dom.window.Event('animationend'));
 assert.equal(doc.querySelector('.diary-content').textContent,'标题正文');assert.equal(run.isConnected,false);
});

test('replace cancels only stale fields, not another slot or an unplayed name', () => {
 const q=createPreviewQueue();
 q.push({parts:[{index:0,name:'Tool',id:'c',arguments:'old'},{index:1,arguments:'other'}]});
 q.push({replace:true,parts:[{index:0,arguments:'new'}]});
 assert.equal(q.chars,9);
 assert.deepEqual(q.take(Infinity).map(p=>p.parts[0]),[{index:0,id:'c',name:'Tool'},{index:0,arguments:'new'},{index:1,arguments:'other'}]);
 q.push({parts:[{index:0,name:'X',arguments:'abcdef'}]});
 q.take(2);
 q.push({replace:true,parts:[{index:0,name:'Y'}]});
 assert.equal(q.chars,5);
 assert.deepEqual(q.take(Infinity).map(p=>p.parts[0]),[{index:0,arguments:'cdef'},{index:0,name:'Y'}]);
 assert.equal(q.chars,0);
});