import {test} from 'node:test';
import assert from 'node:assert/strict';
import {JSDOM} from 'jsdom';
import fs from 'node:fs/promises';
import {reviewIndex,pdfKeywords} from '../modules/scholar/indexReview.mjs';
test('PDF keyword label, not a prose occurrence',()=>{assert.deepEqual(pdfKeywords('Abstract\nIndex Terms— RRF, retrieval.\nIntroduction'),['RRF','retrieval']);assert.deepEqual(pdfKeywords('We use keywords: in this study'),[]);});
test('10 per page, undo restores draft, submit only ready across pages; errors retained', async()=>{
 const dom=new JSDOM(await fs.readFile(new URL('../modules/scholar/index.html',import.meta.url),'utf8')); const w=dom.window;
 const old=globalThis.document, ctrl=globalThis.AbortController;globalThis.document=w.document;globalThis.AbortController=w.AbortController;
 try {const dlg=w.document.querySelector('#index-review'), q=s=>dlg.querySelector(s);dlg.showModal=()=>{};dlg.close=()=>dlg.dispatchEvent(new w.Event('close'));
 const calls=[];const items=Array.from({length:12},(_,i)=>({id:String(i),artifacts:[],localTags:i===0?['我加的']:[],record:{title:`title ${i}`,abstract:'a',tags:i===11?[]:['kw']}}));
 const finished=reviewIndex(dlg,items,{async buildIndex(d){calls.push(d);if(d.id==='10')throw Error('busy');},async list(){return {items:[]};}},false);
 const click=s=>q(s).click();assert.equal(dlg.querySelectorAll('article').length,10);const field=q('[data-field=title]');field.value='edited';field.dispatchEvent(new w.Event('input'));click('.review-remove');click('[data-undo]');assert.equal(q('[data-field=title]').value,'edited');click('[data-next]');assert.equal(dlg.querySelectorAll('article').length,2);click('[data-prev]');assert.equal(q('[data-field=title]').value,'edited');assert.equal(calls.length,0);assert.equal(q('.review-local-tags').textContent,'本地标签 · 我加的');assert.equal(q('[data-include-local-tags]').checked,true);click('[data-include-local-tags]');click('[data-submit]');await new Promise(r=>setTimeout(r,0));assert.equal(calls.length,11);assert.equal(calls[0].title,'edited');assert.equal(calls[0].includeLocalTags,false);assert.deepEqual(calls[0].tags,['kw']);assert.equal(dlg.querySelectorAll('article').length,2);click('[data-close]');await finished;
 }finally{globalThis.document=old;globalThis.AbortController=ctrl;dom.window.close();}
});