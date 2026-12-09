'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, dialog, nativeTheme } = require('electron');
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
    pdf.addPage([600,800]).drawText('Second page unique text',{x:44,y:700,size:11});
    const bytes=await pdf.save();
    const sample = process.env.VCP_SCHOLAR_TABLE_SAMPLE;
    const paperTable = sample
        ? (await fs.readFile(sample, 'utf8')).match(/<figure id="S6\.T3"[\s\S]*?<\/figure>/)[0]
        : '<figure><figcaption>Table 3: Variations</figcaption><table><thead><tr><th rowspan="2"><math alttext="d_{model}"><mi>d</mi></math></th><th colspan="2">Score</th></tr><tr><th>BLEU</th><th>PPL</th></tr></thead><tbody><tr><td>Base</td><td>25.8</td><td>4.92</td></tr></tbody></table></figure>';
    let network=true, rulesOn=true;
    const observed=[];let sourceCalls=0;
    global.fetch=async (input,init)=>{
        if(!network) throw Error('offline');
        const url=new URL(input);if(['api.openalex.org','export.arxiv.org'].includes(url.hostname))sourceCalls++;
        if(url.hostname==='scholar-fixture.invalid') {
            const body=JSON.parse(init.body), ext=body.vcpchatExtensions;
            const [binding]=ext.messageTimestampBindings, msg=body.messages[binding.sentMessageIndex];
            const user=typeof msg.content==='string'?msg.content:msg.content.filter(p=>p.type==='text').map(p=>p.text).join('\n');
            assert.equal(binding.sentMessageHash,'sha256:'+require('node:crypto').createHash('sha256').update(user).digest('hex'));
            assert.equal(binding.messageId,body.requestId+'_input');assert.equal(ext.requestContext.agentId,'test');assert.equal(ext.requestContext.topicId,body.requestId);
            assert.equal(JSON.stringify(body.messages).includes('TAVERN_FIXTURE'),rulesOn);assert.equal(body.tools?.[0]?.function?.name==='vcptools',rulesOn);
            observed.push(rulesOn);
            assert.match(user,/^## 论文材料$/m);
            const material={type:user.includes('## 比较维度\n')?'matrix':'radar',papers:[...user.matchAll(/^论文 ID：([^\n]+)$/gm)].map(m=>({id:m[1]})),dimensions:(user.split('## 比较维度\n')[1]?.split('\n\n## 论文材料')[0]||'').split('\n').map(d=>d.slice(2))};
            const taskId=user.match(/交卷 taskId：(\S+)/)[1];
            const result=material.type==='matrix'?{cells:material.papers.flatMap(p=>material.dimensions.map(dimension=>({id:p.id,dimension,conclusion:'fixture conclusion',evidence:'fixture evidence'})))}:{selected:material.papers.map(p=>({id:p.id,reason:'fixture reason'}))};
            const receipt=await plugin.processToolCall({command:'SubmitTaskResult',taskId,result});assert.equal(receipt.details.accepted,true);
            return Response.json({choices:[]});
        }
        if(url.hostname==='api.openalex.org') return Response.json({results:[{id:'https://openalex.org/W2949650786',doi:'https://doi.org/10.48550/arXiv.1512.03385',title:'Fixture (OA)',keywords:[{display_name:'External keyword'}]}]});
        if(url.hostname==='export.arxiv.org') return new Response('<feed><entry><id>https://arxiv.org/abs/1512.03385v1</id><title>Scholar fixture</title><published>2015-12-10</published><summary>Fixture abstract</summary></entry></feed>');
        if(url.pathname.startsWith('/html/')) return new Response(`<article><h2>Method</h2><h3>Exact counts</h3><p>Text before.</p><table class="ltx_equation"><tr><td><math display="block"><semantics><mi>x</mi><annotation encoding="application/x-tex">${'x+'.repeat(100)}1</annotation></semantics></math></td><td class="ltx_tag_equation">(2)</td></tr></table><p>Text after.</p>${paperTable}</article>`);
        if(url.pathname.startsWith('/pdf/')) return new Response(bytes);
        return new Response('',{status:404});
    };
    const children=[];
    const parent=new BrowserWindow({show:false,webPreferences:{preload:path.join(__dirname,'scholar-launch-preload.cjs'),sandbox:true,contextIsolation:true}});
    require('../../modules/ipc/chatHandlers').initialize(parent,{APP_DATA_ROOT_IN_PROJECT:root,USER_DATA_DIR:root,AGENT_DIR:root});
    require('../../modules/services/conversationContext').initialize({load:async owner=>{assert.equal(owner.id,'test');return {};},workspace:()=>({workspaces:[]}),rules:async()=>({hostedNativeFcEnabled:rulesOn,rules:[{id:'fixture',scope:'agent',enabled:rulesOn,type:'system_suffix',content:'TAVERN_FIXTURE'}]})});
    const scholarAgent = initializeScholar({appDataRoot:root,getMainWindow:()=>parent,openChildWindows:children,listAgents:async()=>[{id:'test',name:'Test Agent'}],readAgent:async()=>({model:'fixture'}),readSettings:async()=>({vcpServerUrl:'https://scholar-fixture.invalid'})});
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
        win.webContents.on('console-message', event => console.log('RENDERER', event.message));
        await wait(win,"document.querySelector('#notice')?.textContent.includes('arXiv')");
        return win;
    };
    let win=await open();
    await win.webContents.executeJavaScript("document.querySelector('#settings').click()");
    await wait(win,"document.querySelector('#preferences').open && !document.querySelector('#translation-quality').disabled");
    await win.webContents.executeJavaScript("document.querySelector('#translation-quality').value='quality';document.querySelector('#translation-preferences').requestSubmit()");
    await wait(win,"document.querySelector('#translation-quality-status').textContent.includes('已保存')");
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(root, 'Scholar', 'translation.json'), 'utf8')), {quality:'quality'});
    const { safeStorage } = require('electron');
    if (safeStorage.isEncryptionAvailable() && safeStorage.getSelectedStorageBackend?.() !== 'basic_text') {
        const fixtureToken = 'scholar-test-token-no-network';
        await win.webContents.executeJavaScript(`document.querySelector('#mineru-key').value=${JSON.stringify(fixtureToken)};document.querySelector('#mineru-credentials').requestSubmit()`);
        await wait(win,"document.querySelector('#mineru-key-status').textContent==='已配置'");
        assert.equal(await win.webContents.executeJavaScript("document.querySelector('#mineru-key').value"), '');
        const credentialPath = path.join(root, 'Scholar', 'mineru.json');
        const credential = await fs.readFile(credentialPath, 'utf8');
        assert.ok(!credential.includes(fixtureToken));
        assert.equal(safeStorage.decryptString(Buffer.from(JSON.parse(credential).encryptedKey, 'base64')), fixtureToken);
        await win.webContents.executeJavaScript("document.querySelector('#clear-mineru-key').click()");
        await wait(win,"document.querySelector('#mineru-key-status').textContent!=='已配置'");
        await assert.rejects(fs.access(credentialPath), {code:'ENOENT'});
    }
    await win.webContents.executeJavaScript("document.querySelector('#preferences').close()");
    await win.webContents.executeJavaScript("document.querySelector('#query').value='test';document.querySelector('#search').requestSubmit()");
    await wait(win,"document.querySelector('#results')?.textContent.includes('Scholar fixture')");
    assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('#results li').length"),1);
    await win.webContents.executeJavaScript("document.querySelector('#results button').click();[...document.querySelectorAll('#detail button')].find(b=>b.textContent==='入库并下载可读正文').click()");
    await wait(win,"!!document.querySelector('.equation .katex')");
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('.paper-tags-row .tag-chip')?.textContent"),'External keyword');
    await win.webContents.executeJavaScript("document.querySelector('.tag-add').click();const form=document.querySelector('.local-tag-form');form.querySelector('input').value='UI 标记，复核';form.requestSubmit();");
    await wait(win,"document.querySelector('.local-tag-chips').textContent.includes('复核')");
    assert.deepEqual((await call('Get',{id:saved.id})).localTags,['UI 标记','复核']);
    await call('UpdateLocalTags',{id:saved.id,add:['Agent 标记'],remove:['复核','External keyword']});
    await wait(win,"document.querySelector('.local-tag-chips').textContent.includes('Agent 标记') && !document.querySelector('.local-tag-chips').textContent.includes('复核')");
    await win.webContents.executeJavaScript("document.querySelector('.tag-remove[title$=\"UI 标记\"]').click()");
    await wait(win,"!document.querySelector('.local-tag-chips').textContent.includes('UI 标记')");
    assert.deepEqual((await call('Get',{id:saved.id})).localTags,['Agent 标记']);
    console.log('SCHOLAR_LOCAL_TAGS_UI_OK');
    const html = (await call('Get', {id:saved.id})).artifacts.find(row=>row.kind==='html');
    const scope = {id:saved.id, hash:html.hash, kind:html.kind};
    await assert.rejects(call('Publish', {...scope, type:'comment', text:'no signature'}), /署名/);
    await assert.rejects(call('Publish', {...scope, type:'annotation', text:'bad block', maid:'Nova', target:40000}), /块不存在/);
    await call('Publish', {...scope, type:'annotation', target:3, maid:'Nova', text:'真实块级批注'});
    await call('Publish', {...scope, type:'review', valet:'Kerr', text:'真实制品审阅'});
    await call('Publish', {...scope, type:'comment', valt:'Kerr', text:'真实评论正文'});
    assert.equal((await call('ListDiscussion', scope)).items.length,3);
    assert.equal((await call('ListDiscussion', {id:saved.id, hash:pdfArtifact.hash,kind:'pdf'})).items.length,0);
    await wait(win,"document.querySelector('#studio-body').textContent.includes('真实块级批注') && document.querySelector('.ai-dossier').textContent.includes('真实制品审阅') && document.querySelector('.paper-comments-section').textContent.includes('真实评论正文')");
    await win.webContents.executeJavaScript("document.querySelector('#studio-body .studio-card-quote').click()");
    await wait(win,"!!document.querySelector('.inline-thread-drawer:not([hidden])')");
    win.setContentSize(690, 620);
    await wait(win,'Math.abs(window.innerWidth - 690) <= 12');
    nativeTheme.themeSource = 'light';
    await wait(win,"document.body.classList.contains('light-theme') && getComputedStyle(document.body).colorScheme === 'light'");
    const lightPaper = await win.webContents.executeJavaScript("getComputedStyle(document.querySelector('.reading')).backgroundColor");
    nativeTheme.themeSource = 'dark';
    await wait(win,"!document.body.classList.contains('light-theme') && getComputedStyle(document.body).colorScheme === 'dark'");
    assert.notEqual(await win.webContents.executeJavaScript("getComputedStyle(document.querySelector('.reading')).backgroundColor"), lightPaper);
    win.webContents.send('theme-stylesheet-updated', 123);
    await wait(win,"document.querySelector('#scholar-theme').sheet?.href.endsWith('/styles/themes.css?v=123')");
    if (process.platform === 'win32') {
        const chrome = await win.webContents.executeJavaScript(`(() => {
            const overlay = navigator.windowControlsOverlay;
            const settings = document.querySelector('#settings');
            return { visible: overlay?.visible, right: settings.getBoundingClientRect().right, bound: overlay?.getTitlebarAreaRect().right,
                button: getComputedStyle(settings).getPropertyValue('app-region'), bar: getComputedStyle(settings.closest('.topbar')).getPropertyValue('app-region') };
        })()`);
        assert.ok(chrome.visible && chrome.right <= chrome.bound && chrome.button === 'no-drag' && chrome.bar === 'drag', JSON.stringify(chrome));
    }
    assert.equal(await win.webContents.executeJavaScript(`(() => {
        const box = document.querySelector('.ai-dossier');
        const title = box.querySelector('h2').getBoundingClientRect();
        const text = box.querySelector('.scholar-discussion-entry').getBoundingClientRect();
        const actions = box.querySelector('.scholar-discussion-actions').getBoundingClientRect();
        return Math.abs(title.left - text.left) < 1 && actions.right < box.getBoundingClientRect().right;
    })()`), true);
    const tableStats = await win.webContents.executeJavaScript(`(() => {
        const table = document.querySelector('.paper-table');
        const reading = document.querySelector('.reading');
        const scroller = table.parentElement;
        return { view: [reading.clientWidth, reading.scrollWidth], table: [scroller.clientWidth, scroller.scrollWidth],
            overflow: [...reading.querySelectorAll('*')].filter(n=>n.getBoundingClientRect().right > reading.getBoundingClientRect().right + 1).filter(n=>!n.parentElement.closest('.katex')).slice(0,12).map(n=>[n.tagName,n.className,Math.round(n.getBoundingClientRect().right)]),
            rows: table.rows.length, math: !!table.querySelector('[rowspan="2"] .katex'),
            numeric: !!table.querySelector('td[data-number]'), bleu: table.textContent.includes('BLEU') };
    })()`);
    assert.ok(Math.abs(tableStats.view[0] - tableStats.view[1]) <= 1 && tableStats.math && tableStats.numeric && tableStats.bleu, JSON.stringify(tableStats));
    if (sample) assert.ok(tableStats.rows === 22 && tableStats.table[1] > tableStats.table[0], JSON.stringify(tableStats));
    assert.deepEqual(await win.webContents.executeJavaScript(`(() => {
        const math = document.querySelector('.equation-content');
        document.querySelector('#catalog-toggle').click();
        const hidden = document.querySelector('#catalog').hidden;
        document.querySelector('#catalog-toggle').click();
        return [math.scrollWidth > math.clientWidth, hidden, document.querySelector('.paper-body h3').textContent, document.querySelector('.equation-number').textContent];
    })()`), [true, true, 'Exact counts', '(2)']);
    await win.webContents.executeJavaScript(`document.dispatchEvent(new KeyboardEvent('keydown',{key:'f',ctrlKey:true,bubbles:true})); {
        const input = document.querySelector('#paper-find-input');
        if (document.activeElement !== input) throw Error('find input not focused');
        input.value = 'text'; input.dispatchEvent(new Event('input'));
    }`);
    await wait(win,"document.querySelector('#paper-find-count').textContent === '1 / 2' && CSS.highlights.get('scholar-current').size === 1");
    await win.webContents.executeJavaScript("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))");
    await wait(win,"document.querySelector('#paper-find-count').textContent === '2 / 2'");
    await win.webContents.executeJavaScript(`{
        const input = document.querySelector('#paper-find-input');
        input.value = ${JSON.stringify(sample ? 'params' : 'BLEU')}; input.dispatchEvent(new Event('input'));
    }`);
    await wait(win,`document.querySelector('#paper-find-count').textContent === '1 / 1' &&
        [...CSS.highlights.get('scholar-current')][0].startContainer.parentElement.closest('.paper-table') &&
        ${sample ? "document.querySelector('.paper-table-scroll').scrollLeft > 0" : 'true'}`);
    await win.webContents.executeJavaScript("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#paper-find').hidden && !CSS.highlights.has('scholar-match')"),true);
    await win.webContents.executeJavaScript("[...document.querySelectorAll('#detail button')].find(b=>b.textContent==='下载 PDF').click()");
    await wait(win,"document.querySelectorAll('.pdf-view-page canvas').length===2 && !!document.querySelector('.pdf-toolbar button[disabled][class]')");
    await win.webContents.executeJavaScript("document.querySelector('#settings').click();const count=document.querySelector('#pdf-pages-per-view');if(count.value!=='3')throw Error('Unexpected default PDF page count');count.value='1';count.dispatchEvent(new Event('change'));document.querySelector('#preferences').close();");
    await wait(win,"document.querySelectorAll('.pdf-view-page').length===1 && !!document.querySelector('[data-pdf-page=\"1\"] canvas')");
    await win.webContents.executeJavaScript("[...document.querySelectorAll('.pdf-toolbar button')].find(b=>b.textContent==='下一页 →').click()");
    await wait(win,"!!document.querySelector('[data-pdf-page=\"2\"] canvas')");
    await win.webContents.executeJavaScript("[...document.querySelectorAll('.pdf-toolbar button')].find(b=>b.textContent==='← 上一页').click()");
    await wait(win,"!!document.querySelector('[data-pdf-page=\"1\"] canvas')");
    await win.webContents.executeJavaScript("[...document.querySelectorAll('#detail button')].find(b=>b.textContent==='文字 + 图表提取').click()");
    await wait(win,"!!document.querySelector('#detail figure canvas') && document.querySelector('#detail').textContent.includes('R readable')");
    const result=await win.webContents.executeJavaScript("({captions:[...document.querySelectorAll('figcaption')].map(e=>e.textContent),text:[...document.querySelectorAll('.pdf-text')].map(e=>e.textContent)})");
    assert.ok(result.captions.some(text=>text.startsWith('Figure 1')));
    assert.ok(result.text.findIndex(text=>text.startsWith('R'))>result.text.findLastIndex(text=>text.startsWith('L')));
    await win.webContents.executeJavaScript(`document.querySelector('#find-toggle').click(); {
        const input = document.querySelector('#paper-find-input');
        input.value = 'Second page unique'; input.dispatchEvent(new Event('input'));
    }`);
    await wait(win,"document.querySelector('#paper-find-count').textContent === '1 / 1 · 第 2 页' && document.querySelector('#detail').textContent.includes('Second page unique text')");
    await win.webContents.executeJavaScript(`document.querySelector('#library').click()`);
    const sampleTags = Array.from({length:24}, (_, i) => `标记样本 ${String(i).padStart(2, '0')}`);
    await call('UpdateLocalTags', {id:saved.id, add:sampleTags});
    await wait(win,"document.querySelectorAll('.library-tag-chip').length===25 && !document.querySelector('#library-tags-toggle').hidden");
    assert.equal(await win.webContents.executeJavaScript("new Set([...document.querySelectorAll('.library-tag-chip:not(.is-folded)')].map(b=>b.offsetTop)).size"),3);
    await win.webContents.executeJavaScript("document.querySelector('#library-tags-toggle').click()");
    await wait(win,"!document.querySelector('.library-tag-chip.is-folded') && document.querySelector('#library-tags-toggle').getAttribute('aria-expanded')==='true'");
    await win.webContents.executeJavaScript(`for(const key of ['agent 标记','标记样本 23']) document.querySelector('.library-tag-chip[data-key="'+key+'"]').click()`);
    await wait(win,"document.querySelectorAll('.library-tag-chip[aria-pressed=true]').length===2 && document.querySelectorAll('#results li').length===1");
    await win.webContents.executeJavaScript("document.querySelector('#library-tags-toggle').click()");
    await wait(win,"!!document.querySelector('.library-tag-chip.is-folded') && document.querySelector('#library-tags-summary').textContent.includes('已选 2 项')");
    await call('UpdateLocalTags',{id:saved.id,remove:['Agent 标记']});
    await wait(win,"document.querySelectorAll('.library-tag-chip[aria-pressed=true]').length===2 && !document.querySelector('#results li')");
    await win.webContents.executeJavaScript("document.querySelector('#library-tags-clear').click()");
    await wait(win,"!document.querySelector('.library-tag-chip[aria-pressed=true]') && document.querySelectorAll('#results li').length===1");
    console.log('SCHOLAR_LOCAL_TAGS_FILTER_OK');
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#paper-find').hidden && document.querySelector('#find-toggle').disabled"),true);
    network=false;
    const hit = await call('SearchText', {id:saved.id, query:'Text after'});
    assert.equal(hit.items[0].section, 'Exact counts');
    assert.ok((await call('Read', {id:saved.id, limit:'1'})).nextOffset);
    win.destroy();
    win=await open();
    await win.webContents.executeJavaScript("document.querySelector('#library').click()");
    await wait(win,"document.querySelector('#results')?.textContent.includes('可精读')");
    await win.webContents.executeJavaScript("document.querySelector('#results button').click()");
    await wait(win,"!!document.querySelector('.equation .katex')");
    await win.webContents.executeJavaScript("document.querySelector('#new-folder').click();document.querySelector('#folder-name').value='图表验证';document.querySelector('#folder-form').requestSubmit()");
    await wait(win,"[...document.querySelector('#folders').options].some(o=>o.textContent==='图表验证')");
    await win.webContents.executeJavaScript("document.querySelector('#results button').click()");
    const folderValue = await win.webContents.executeJavaScript("[...document.querySelector('#folders').options].find(o=>o.textContent==='图表验证').value");
    await wait(win,`[...document.querySelector('#detail select').options].some(o=>o.value===${JSON.stringify(folderValue)})`);
    await win.webContents.executeJavaScript(`{const s=document.querySelector('#detail select');s.value=${JSON.stringify(folderValue)};s.dispatchEvent(new Event('change'));}`);
    await wait(win,"!document.querySelector('#detail select').disabled");
    await win.webContents.executeJavaScript("{const s=document.querySelector('#folders');s.value=[...s.options].find(o=>o.textContent==='图表验证').value;s.dispatchEvent(new Event('change'));}");
    await wait(win,"document.querySelector('#results')?.textContent.includes('Scholar fixture')");
    const file = path.join(root, 'Local fixture.pdf');
    await fs.writeFile(file, bytes);
    win.setContentSize(1180, 760);
    await wait(win, `(() => {
        const folder = document.querySelector('.folder-row').getBoundingClientRect();
        const tag = document.querySelector('#library-tags').getBoundingClientRect();
        const add = document.querySelector('#import-pdf').getBoundingClientRect();
        return folder.width > 0 && tag.top >= folder.bottom && add.top >= tag.bottom && Math.abs(tag.left - folder.left) < 1
            && Math.abs(tag.width - folder.width) < 1 && Math.abs(add.left - folder.left) < 1 && add.right <= folder.right + 1;
    })()`);
    const picker = dialog.showOpenDialog;
    try {
        dialog.showOpenDialog = async (owner, options) => {
            assert.equal(owner, win);
            assert.ok(options.properties.includes('multiSelections'));
            return {canceled:false,filePaths:[file]};
        };
        await win.webContents.executeJavaScript("document.querySelector('#import-pdf').click()");
        await wait(win,"document.querySelector('#detail h1')?.textContent==='Local fixture' && !!document.querySelector('#detail canvas') && document.querySelector('#results').textContent.includes('Local fixture')");
    } finally { dialog.showOpenDialog = picker; }
    await fs.unlink(file);
    const imported = (await call('List', {query:'Local fixture'})).items[0];
    const localScope = {id:imported.id,hash:imported.artifacts[0].hash,kind:'pdf'};
    await call('Publish', {...localScope,type:'annotation',target:2,maid:'Nova',text:'本地 PDF 页批注'});
    await wait(win,"!!document.querySelector('.ai-dossier .scholar-discussion-actions button:last-of-type')");
    await win.webContents.executeJavaScript("[...document.querySelectorAll('.ai-dossier button')].find(button=>button.textContent==='刷新').click()");
    await wait(win,"document.querySelector('#studio-body').textContent.includes('本地 PDF 页批注')");
    await win.webContents.executeJavaScript("document.querySelector('#studio-body .studio-card-quote').click()");
    await wait(win,"document.querySelector('.pdf-page-jump input').value==='2' && !!document.querySelector('[data-pdf-page=\"2\"] canvas')");
    assert.equal(await win.webContents.executeJavaScript("localStorage.getItem('scholar.pdfPagesPerView')"), '1');
    console.log('SCHOLAR_PDF_PAGE_COUNT_OK');
    network=true;
    const js=code=>win.webContents.executeJavaScript(code);
    assert.equal((await js("window.scholar.setTaskSettings({compareAgentId:'test',radarAgentId:'test'})")).compareAgentId,'test');
    assert.equal((await js('window.scholar.taskSettings()')).radarAgentId,'test');
    const {id:jid}=await js(`window.scholar.startComparison(${JSON.stringify({paperIds:[saved.id,imported.id],dimensions:['basis'],mode:'full'})})`);
    await wait(win,`window.scholar.getTask({id:'${jid}'}).then(j=>j.status==='completed')`);
    assert.deepEqual((await js(`window.scholar.getTask({id:'${jid}'})`)).result.cells.map(c=>c.paperId),[saved.id,imported.id]);
    const rule=await js("window.scholar.saveSubscription({name:'fixture',term:'fixture',sources:['openalex'],instructions:'read'})");
    await js("document.querySelector('#nav-radar').click()");await wait(win,"document.querySelector('.radar-pane select')?.value==='test'");
    await js("[...document.querySelectorAll('.radar-pane button')].find(b=>b.textContent==='扫描启用的订阅').click()");
    await wait(win,"!!document.querySelector('.radar-pane article input[type=checkbox]')");assert.deepEqual(observed,[true]);const preReviewCalls=sourceCalls;
    const originalConfirm=dialog.showMessageBox; let approve=false;
    dialog.showMessageBox=async (_win, opts)=>{assert.equal(opts.defaultId,0);assert.equal(opts.title,'确认发送 AI 初筛');return {response:approve?1:0};};
    const choice=(await js('window.scholar.radarState()')).candidates[0].id;
    assert.equal(await js(`window.scholar.startRadarReview(${JSON.stringify({ids:[choice],agentId:'test',criteria:'cancel test'})})`),null);assert.deepEqual(observed,[true]);approve=true;
    await js("{const pane=document.querySelectorAll('.radar-pane')[1];pane.querySelector('article input').click();const t=pane.querySelector('textarea');t.value='fixture rubric';t.dispatchEvent(new Event('input'));[...pane.querySelectorAll('button')].find(b=>b.textContent.includes('初筛所选 1 篇')).click()}");
    await wait(win,"document.querySelector('#radar-stage').innerText.includes('fixture reason')");assert.equal(sourceCalls,preReviewCalls);
    dialog.showMessageBox=originalConfirm;
    const c=(await js('window.scholar.radarState()')).candidates[0];await js(`window.scholar.saveRadarCandidate({id:'${c.id}'})`);
    assert.ok((await js('window.scholar.radarState()')).candidates[0].savedId);
    await js(`window.scholar.dismissRadarCandidate({id:'${c.id}'})`);assert.ok((await js('window.scholar.radarState()')).candidates[0].dismissed);
    await js(`window.scholar.removeSubscription({id:'${rule.id}'})`);assert.equal((await js('window.scholar.radarState()')).subscriptions.length,0);
    rulesOn=false;
    await js("document.querySelector('#nav-matrix').click()"); await wait(win,"document.querySelector('#matrix-stage select[multiple]')?.options.length >= 2");
    await js("{const s=document.querySelector('#matrix-stage');for(const o of [...s.querySelector('select').options].slice(0,2))o.selected=true;s.querySelector('textarea').value='basis';s.querySelector('button').click()}");
    await wait(win,"document.querySelector('#matrix-stage table')?.innerText.includes('fixture evidence')");
    assert.deepEqual(observed,[true,true,false]);
    console.log('SCHOLAR_CENTRAL_CHAT_OK SCHOLAR_TASK_IPC_OK');
    console.log('SCHOLAR_ELECTRON_OK', JSON.stringify({ ...result, tableStats }));
    win.destroy(); parent.destroy();
}
app.on('window-all-closed',()=>{});
app.whenReady().then(verify).then(()=>0,error=>{console.error(error);return 1;}).then(async code=>{
    for(const win of BrowserWindow.getAllWindows())win.destroy();
    if(root)await fs.rm(root,{recursive:true,force:true}).catch(()=>{});
    app.exit(code);
});
