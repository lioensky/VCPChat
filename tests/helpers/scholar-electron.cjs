'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { PDFDocument, rgb } = require('../../vendor/pdf-lib/pdf-lib.min.js');
const { initializeScholar } = require('../../modules/ipc/scholarHandlers');
let root;
async function wait(win, expression) {
    for (let n=0;n<200;n++) {
        if (await win.webContents.executeJavaScript(expression)) return;
        await new Promise(resolve=>setTimeout(resolve,50));
    }
    throw Error(`Timed out: ${expression}; ${await win.webContents.executeJavaScript('document.body.innerText')}`);
}
async function verify() {
    root=await fs.mkdtemp(path.join(os.tmpdir(),'scholar-electron-'));
    const pdf=await PDFDocument.create();
    const page=pdf.addPage([600,800]);
    for (const [column,x] of [['L',35],['R',330]]) for (let i=0;i<4;i++) page.drawText(`${column} readable native text, line ${i+1}`,{x,y:740-i*20,size:11});
    page.drawRectangle({x:44,y:390,width:180,height:137,borderColor:rgb(0,0,0),borderWidth:1});
    page.drawLine({start:{x:46,y:400},end:{x:210,y:510},color:rgb(.7,.2,.1),thickness:3});
    page.drawText('Figure 1. A vector graph',{x:44,y:370,size:10});
    const bytes=await pdf.save();
    let network=true;
    global.fetch=async input=>{
        if(!network) throw Error('offline');
        const url=new URL(input);
        if(url.hostname==='api.openalex.org') return Response.json({results:[{id:'https://openalex.org/W2949650786',doi:'https://doi.org/10.48550/arXiv.1512.03385',title:'Fixture (OA)'}]});
        if(url.hostname==='export.arxiv.org') return new Response('<feed><entry><id>https://arxiv.org/abs/1512.03385v1</id><title>Scholar fixture</title><published>2015-12-10</published><summary>Fixture abstract</summary></entry></feed>');
        if(url.pathname.startsWith('/html/')) return new Response(`<article><h2>Method</h2><h3>Exact counts</h3><p>Text before.</p><table class="ltx_equation"><tr><td><math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">${'x+'.repeat(100)}1</annotation></semantics></math></td><td class="ltx_tag_equation">(2)</td></tr></table><p>Text after.</p></article>`);
        if(url.pathname.startsWith('/pdf/')) return new Response(bytes);
        return new Response('',{status:404});
    };
    const children=[];
    const parent=new BrowserWindow({show:false,webPreferences:{preload:path.join(__dirname,'scholar-launch-preload.cjs'),sandbox:true,contextIsolation:true}});
    const scholarAgent = initializeScholar({appDataRoot:root,getMainWindow:()=>parent,openChildWindows:children});
    const plugin = require('../../VCPDistributedServer/Plugin/ScholarController/ScholarControllerService');
    plugin.initialize({services:{scholarAgent}});
        const call = async (command, args) => {
        const { content, details } = await plugin.processToolCall({ ...args, command });
        assert.ok(Array.isArray(content));
        assert.equal(content[0].type, 'text');
        assert.match(content[0].text, /^## /);
        assert.ok(details && typeof details === 'object');
        if (command === 'Search') assert.ok(content[0].text.includes(details.items[0].token));
        if (command === 'SearchText') assert.ok(content[0].text.includes(details.items[0].text));
        if (command === 'Read' && details.nextOffset != null) assert.ok(content[0].text.includes(`nextOffset：${details.nextOffset}`));
        return details;
    };
    const online = await call('Search', {query:'test'});
    assert.equal(online.items.length, 1);
    const saved = await call('Save', {token:online.items[0].token});
    await call('Download', {id:saved.id});
    const pdfArtifact = (await call('Download', {id:saved.id, mode:'pdf'})).artifact;
    const category = await call('CreateFolder', {name:'Agent 分类'});
    await call('Move', {id:saved.id, folder:String(category[0].id)});
    assert.equal((await call('List', {folder:String(category[0].id)})).items[0].id,saved.id);
    const pdfHit = await call('SearchText', {id:saved.id, hash:pdfArtifact.hash, page:'1', pages:'1', query:'vector graph'});
    assert.equal(pdfHit.items[0].page, 1);
    assert.equal(children.length, 0);
    await parent.loadURL('about:blank');
    const open=async()=>{
        await parent.webContents.executeJavaScript('window.openScholar()');
        for (let i=0;!children.length && i<100;i++) await new Promise(resolve=>setTimeout(resolve,30));
        assert.equal(children.length,1);
        const [win]=children;
        win.webContents.on('console-message',(_event,details)=>console.log('RENDERER',details?.message || details));
        await wait(win,"document.querySelector('#notice')?.textContent.includes('arXiv')");
        return win;
    };
    let win=await open();
    await win.webContents.executeJavaScript("document.querySelector('#query').value='test';document.querySelector('#search').requestSubmit()");
    await wait(win,"document.querySelector('#results')?.textContent.includes('Scholar fixture')");
    assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('#results li').length"),1);
    await win.webContents.executeJavaScript("document.querySelector('#results button').click();[...document.querySelectorAll('#detail button')].find(b=>b.textContent==='入库并下载').click()");
    await wait(win,"!!document.querySelector('.equation .katex')");
    assert.deepEqual(await win.webContents.executeJavaScript(`(() => {
        const math = document.querySelector('.equation-content');
        document.querySelector('#catalog-toggle').click();
        const hidden = document.querySelector('#catalog').hidden;
        document.querySelector('#catalog-toggle').click();
        return [math.scrollWidth > math.clientWidth, hidden, document.querySelector('.paper-body h3').textContent, document.querySelector('.equation-number').textContent];
    })()`), [true, true, 'Exact counts', '(2)']);
    await win.webContents.executeJavaScript("[...document.querySelectorAll('#detail button')].find(b=>b.textContent==='下载 PDF').click()");
    await wait(win,"!!document.querySelector('#detail canvas')");
    await win.webContents.executeJavaScript("[...document.querySelectorAll('#detail button')].find(b=>b.textContent==='文字 + 图表').click()");
    await wait(win,"!!document.querySelector('#detail figure canvas') && document.querySelector('#detail').textContent.includes('R readable')");
    const result=await win.webContents.executeJavaScript("({captions:[...document.querySelectorAll('figcaption')].map(e=>e.textContent),text:[...document.querySelectorAll('.pdf-text')].map(e=>e.textContent)})");
    assert.ok(result.captions.some(text=>text.startsWith('Figure 1')));
    assert.ok(result.text.findIndex(text=>text.startsWith('R'))>result.text.findLastIndex(text=>text.startsWith('L')));
    network=false;
    const hit = await call('SearchText', {id:saved.id, query:'Text after'});
    assert.equal(hit.items[0].section, 'Exact counts');
    assert.ok((await call('Read', {id:saved.id, limit:'1'})).nextOffset);
    win.destroy();
    win=await open();
    await win.webContents.executeJavaScript("document.querySelector('#library').click()");
    await wait(win,"document.querySelector('#results')?.textContent.includes('可离线读')");
    await win.webContents.executeJavaScript("document.querySelector('#results button').click()");
    await wait(win,"!!document.querySelector('.equation .katex')");
    await win.webContents.executeJavaScript("document.querySelector('#new-folder').click();document.querySelector('#folder-name').value='图表验证';document.querySelector('#folder-form').requestSubmit()");
    await wait(win,"[...document.querySelector('#folders').options].some(o=>o.textContent==='图表验证')");
    await win.webContents.executeJavaScript("document.querySelector('#results button').click()");
    await wait(win,"[...document.querySelector('#detail select').options].some(o=>o.textContent==='图表验证')");
    await win.webContents.executeJavaScript("{const s=document.querySelector('#detail select');s.value=[...s.options].find(o=>o.textContent==='图表验证').value;s.dispatchEvent(new Event('change'));}");
    await wait(win,"!document.querySelector('#detail select').disabled");
    await win.webContents.executeJavaScript("{const s=document.querySelector('#folders');s.value=[...s.options].find(o=>o.textContent==='图表验证').value;s.dispatchEvent(new Event('change'));}");
    await wait(win,"document.querySelector('#results')?.textContent.includes('Scholar fixture')");
    console.log('SCHOLAR_ELECTRON_OK', JSON.stringify(result));
    win.destroy(); parent.destroy();
}
app.on('window-all-closed',()=>{});
app.whenReady().then(verify).then(()=>0,error=>{console.error(error);return 1;}).then(async code=>{
    for(const win of BrowserWindow.getAllWindows())win.destroy();
    if(root)await fs.rm(root,{recursive:true,force:true}).catch(()=>{});
    app.exit(code);
});
