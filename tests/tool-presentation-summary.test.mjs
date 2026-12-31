import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import {JSDOM} from 'jsdom';
const source = fs.readFileSync('modules/renderer/toolPresentation.js','utf8');
const {createToolPresentation,resolveToolPresentationProfile} = await import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));

const call=(tool,command,field,value)=>`<div class="vcp-tool-use-bubble" data-vcp-block-type="tool-use"><div class="vcp-tool-summary"><span class="vcp-tool-label">VCP-ToolUse:</span><span class="vcp-tool-name-highlight">${tool}</span></div><div class="vcp-tool-details"></div><template class="vcp-tool-details-template"><pre>tool_name:「始」${tool}「末」\ncommand:「始」${command}「末」\n${field}:「始」${value}「末」</pre></template></div>`;
const result=(tool,status='SUCCESS',hash='h',body='完成')=>`<div class="vcp-tool-result-bubble collapsible" data-vcp-block-type="tool-result" data-vcp-tool-result-hash="${hash}"><div class="vcp-tool-result-header"><span class="vcp-tool-result-label">VCP-ToolResult</span><span class="vcp-tool-result-name">${tool}</span><span class="vcp-tool-result-status">${status}</span><span class="vcp-result-toggle-icon"></span><button class="vcp-tool-result-delete-btn">删除</button></div><div class="vcp-tool-result-collapsible-content"><div class="vcp-tool-result-details">${body}</div></div></div>`;
const shell=cmd=>call('PowerShellExecutor','ExecutePowerShell','powershell',cmd);
const shellRes=(status,hash)=>result('PowerShellExecutor',status,hash);
const read=path=>call('ProjectForge','GetCode','path',path);
const readRes=hash=>result('ProjectForge','SUCCESS',hash);
const search=query=>call('ProjectForge','SearchProjects','query',query);

function fixture(html,p={toolPresentation:'summary',toolExpansion:'attention'}){
 const dom=new JSDOM(`<html data-ui-mode="next"><body><div id="root"><article class="message-item"><div class="md-content">${html}</div></article></div></body></html>`,{url:'https://vcp.local/'});
 const root=dom.window.document.getElementById('root'),content=root.querySelector('.md-content');
 const presenter=createToolPresentation({root,getProfile:()=>p});
 return {dom,content,p,presenter,apply:()=>presenter.apply(content),close:()=>{presenter.dispose();dom.window.close();}};
}
const title=group=>group.querySelector('.vcp-tool-process-title').textContent;

test('adjacent calls of any kind fold into one summary line that opens into one row per call',()=>{
 const html=shell('npm test')+shellRes('SUCCESS','1')+shell('npm run lint')+shellRes('ERROR','2')+read('a.js')+readRes('3')+search('render')+'<p>说明</p>'+read('b.js');
 const f=fixture(html);f.apply();
 const groups=[...f.content.querySelectorAll('.vcp-tool-process')];assert.equal(groups.length,1);
 const group=groups[0];assert.equal(group.dataset.variant,'summary');
 assert.equal(title(group),'运行 2 个命令，读取 1 个文件，共 4 次调用 · 1 次失败');
 assert.equal(group.querySelector('.vcp-tool-process-stats').textContent,'');
 const body=group.querySelector('.vcp-tool-process-body');assert.equal(body.hidden,true);
 // 请求和紧跟的同名结果并成一行；四次调用四行。
 assert.equal(body.querySelectorAll('.vcp-tool-presented:not([data-vcp-tool-merged])').length,4);
 group.querySelector('.vcp-tool-process-toggle').click();assert.equal(body.hidden,false);
 // 正文打断归组，后面单独一次调用不加摘要。
 assert.equal(f.content.lastElementChild.closest('.vcp-tool-process'),null);
 assert.equal(f.content.lastElementChild.dataset.vcpToolKind,'read');
 f.close();
});
test('two kinds are both listed; reading the same file twice counts once; unknown tools are named',()=>{
 const f=fixture(read('a.js')+readRes('1')+read('a.js')+readRes('2')+search('x')+'<p>说明</p>'+call('FileOperator','ListDirectory','path','.')+call('FileOperator','ListDirectory','path','src'));f.apply();
 const [first,second]=f.content.querySelectorAll('.vcp-tool-process');
 assert.equal(title(first),'读取 1 个文件，搜索 1 次');
 assert.equal(title(second),'调用 2 次 FileOperator');f.close();
});
test('while streaming the line says what the last call is doing',()=>{
 const f=fixture(read('a.js')+readRes('1')+search('render'));f.content.closest('.message-item').classList.add('streaming');f.apply();
 assert.equal(title(f.content.querySelector('.vcp-tool-process')),'正在搜索（第 2 次）');f.close();
});
test('the summary keeps the user disclosure choice across re-renders',()=>{
 const html=shell('a')+shellRes('SUCCESS','1')+shell('b')+shellRes('SUCCESS','2');
 const f=fixture(html);f.apply();f.content.querySelector('.vcp-tool-process-toggle').click();
 f.presenter.capture(f.content);f.content.innerHTML=html;f.apply();
 assert.equal(title(f.content.querySelector('.vcp-tool-process')),'运行 2 个命令');
 assert.equal(f.content.querySelector('.vcp-tool-process-body').hidden,false);f.close();
});
test('off by default: the legacy profile leaves the markup untouched, and switching back restores it exactly',()=>{
 const html=shell('a')+shellRes('SUCCESS','1')+read('a.js')+readRes('2');
 const off=fixture(html,{toolPresentation:'legacy',toolExpansion:'attention'});const before=off.content.innerHTML;off.apply();
 assert.equal(off.content.innerHTML,before);assert.equal(off.content.querySelector('.vcp-tool-process'),null);
 off.p.toolPresentation='summary';off.apply();assert.ok(off.content.querySelector('.vcp-tool-process[data-variant="summary"]'));
 off.p.toolPresentation='legacy';off.apply();assert.equal(off.content.innerHTML,before);off.close();
 const unset=fixture(html,{});const raw=unset.content.innerHTML;unset.apply();assert.equal(unset.content.innerHTML,raw);unset.close();
});
test('an Agent or Group may choose the summary for its own conversation',()=>{
 assert.equal(resolveToolPresentationProfile({toolPresentation:'legacy'},{toolPresentation:'summary'}).toolPresentation,'summary');
});
