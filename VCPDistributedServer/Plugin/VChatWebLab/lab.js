const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const root = path.resolve(__dirname, '../../..');
let server,disposeChat,closing;
function shell() {
  const $ = require('cheerio').load(fs.readFileSync(path.join(root,'main.html'),'utf8'));
  const deps = $('link[rel=stylesheet],script[src]').filter((_,el)=> /^(style\.css|vendor\/(?:fontawesome-v6\/fontawesome-v6\.css|katex\.min\.css|(?:marked\.min|katex\.min|auto-render\.min|highlight\.min|morphdom\.min|anime\.min|pele\.global)\.js)|modules\/renderer\/hljsMarkdownLanguage\.js|styles\/ui-system\/chat-composer-inset\.css)$/.test(el.attribs.src || el.attribs.href)).toArray().map(el=>$.html(el)).join('\n');
  const main = $('main.main-content');
  if(!['#messageInput','#sendMessageBtn','#chatMessages'].every(s=>main.find(s).length===1)) throw Error('main.html layout drift');
  main.children().not('.chat-header,.chat-messages-container,.chat-input-area').remove();
  const left=$('aside.sidebar').first(), right=$('#notificationsSidebar');
  if(!left.find('#agentList').length||!left.find('#topicList').length||!right.find('#notificationsList').length) throw Error('sidebar layout drift');
  left.children().not('.sidebar-tabs,#tabContentAgents,#tabContentTopics').remove();
  left.find('[data-tab=settings]').remove();
  for(const [tab,id] of [['Agents','agentList'],['Topics','topicList']]){
    const list=left.find('#'+id).empty().remove();
    left.find('#tabContent'+tab).empty().append($('<div class="sidebar-list-scroll">').append(list));
  }
  left.find('.sidebar-tabs').after('<input id="search" type="search" placeholder="搜索助手或话题" aria-label="搜索">');
  right.attr('style','width:min(80vw,280px)!important;min-width:min(80vw,280px)!important;max-width:min(80vw,280px)!important;box-sizing:border-box').children().not('#notificationsList').remove();right.find('#notificationsList').empty();
  right.prepend('<strong>通知 · 本地模拟</strong><div id="notificationToolbar"><button data-filter="all">全部</button><button data-filter="info">通知</button><button data-filter="error">错误</button></div>');
  main.find('.chat-header').html('<button id="nav">☰</button><strong id="title"></strong><span role="status">加载中</span><button id="bell">通知</button>');
  main.find('.chat-messages-container').children().not('#chatMessages').remove();
  main.find('.chat-input-actions').children().not('#sendMessageBtn').remove();
  main.find('#sendMessageBtn').text('↑');
  return `<!doctype html><html lang="zh-CN" data-ui-mode="next"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>VChat Web Lab</title><link rel="icon" href="data:,">${deps}
  ${$('link[href*="notification-center-"],link[href="styles/compact-sidebar.css"],script[src="modules/notificationRenderer.js"],script[src="modules/notificationCenter.js"]').toArray().map(el=>$.html(el)).join('\n')}
  <style>
  body .container{display:flex;position:relative;overflow:hidden;flex-direction:row}
  .container>aside.lab{animation:none!important;transition:none!important;transform:none!important;display:flex;position:static;flex:0 0 246px;flex-direction:column;min-width:0;width:246px;height:100%;max-height:none;visibility:visible;opacity:1;transform:none;pointer-events:auto;padding:12px;gap:10px;overflow:auto;background:var(--sidebar-bg,#f5f3ee)}
  .lab .sidebar-tab-content.active,.lab .sidebar-tabs{display:flex}.lab .sidebar-tab-content:not(.active){display:none}.lab .sidebar-list-scroll{width:100%;overflow:auto}
  .lab button,#nav,#bell,#search{cursor:pointer;color:inherit;background:transparent;border:1px solid #8883;border-radius:10px;padding:8px;font:inherit}
  .lab li>button[data-key]{width:100%;text-align:left;margin-bottom:5px}.lab button[aria-current=true],.lab button.active,.lab button:hover{background:#588b8926}
  #notificationToolbar{display:flex;gap:4px}#notificationsList{overflow:auto;display:block}#title{overflow:hidden;white-space:nowrap;text-overflow:ellipsis}.chat-header [role=status]{font-size:12px;white-space:nowrap}
  @media(min-width:901px){body.hide-left .sidebar.lab,body.hide-right #notificationsSidebar.lab{display:none}}
  @media(max-width:900px){.container>aside.lab{display:none;position:absolute;inset:0 auto 0 0;z-index:1000;width:min(80vw,300px);box-shadow:0 0 40px #0003;background:#faf8f3}body[data-drawer=left] .sidebar.lab,body[data-drawer=right] #notificationsSidebar.lab{display:flex}#notificationsSidebar.lab{left:auto;right:0} .container>aside.lab{width:min(80vw,300px)!important;min-width:min(80vw,300px)!important;max-width:min(80vw,300px)!important;box-sizing:border-box}.chat-header{font-size:12px}#title{flex:1}}
  body .container{margin:0;height:100dvh;width:100%}#nextUiMainPanel,main.main-content{display:flex;flex-direction:column;min-width:0;min-height:0;flex:1}.chat-header{justify-content:space-between;padding:12px;gap:8px}.chat-messages-container{overflow:auto;flex:1;min-height:0}#sendMessageBtn{font-size:22px}.chat-input-area{position:static}</style></head>
  <body class="light-theme" data-vcp-theme="light"><div class="container">${$.html(left.addClass('lab'))}<section id="nextUiMainPanel" class="next-ui-main-panel">${$.html(main)}</section>${$.html(right.addClass('lab'))}</div><script type="module" src="/client.mjs"></script></body></html>`;
}
async function initialize({config={},logger=console,services={}}={}) {
  if(closing)await closing;
  if(config.WEB_LAB_ENABLED!==true || server) return;
  const raw=String(config.WEB_LAB_PORT ?? '7982').trim();
  if(!/^(0|[1-9]\d{0,4})$/.test(raw)||Number(raw)>65535) throw Error('[WebLab] WEB_LAB_PORT must be 1-65535 or 0 (random)');
  const full=config.WEB_LAB_FULL===true;
  if(full&&!services.chatDataService)throw Error('WebLab requires injected CDS');
  const live=!full&&config.WEB_LAB_CDS===true?require('./cds').bridge(services.chatDataService,config):null;
  const express=require('express'),app=express();
  let html=shell();
  if(full)html=html.replace('/client.mjs','/web.mjs').replace('通知 · 本地模拟','通知 · 本机聊天').replace('</head>','<script src="vendor/purify.min.js"></script><link rel="stylesheet" href="/web.css"></head>');
  else if(live)html=html.replace('<body class=', '<body data-cds="yes" class=').replace('通知 · 本地模拟','通知 · 联调状态');
  app.disable('x-powered-by');
  app.use((req,res,next)=>{
    if(req.headers.host!==server?.address()?.address+':'+server?.address()?.port) return res.sendStatus(403);
    res.set({'Cache-Control':'no-store','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; frame-src 'none'; frame-ancestors 'none'; form-action 'none'; object-src 'none'; base-uri 'none'",'Cross-Origin-Resource-Policy':'same-origin'});
    next();
  });
  app.get('/',(_,res)=>res.type('html').send(html));
  app.get('/client.mjs',(_,res)=>res.sendFile(path.join(__dirname,'client.mjs')));
  const assets = new Set(['/style.css','/node_modules/css-tree/dist/csstree.esm.js','/assets/default_avatar.png','/assets/default_user_avatar.png','/assets/icon.png','/assets/font/vcp-ui/material-symbols-outlined.woff2']);
  for(const [,url] of html.matchAll(/(?:src|href)="((?:vendor|modules)\/[^"?]+)"/g)) assets.add('/'+url);
  function collect(url) {
    if(assets.has(url)||!/^\/modules\/[\w/.-]+\.m?js$/.test(url)) return;
    const file=path.join(root,url);
    if(!fs.existsSync(file)) return;
    assets.add(url);
    for(const [,spec] of fs.readFileSync(file,'utf8').matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|new URL\(\s*)['"](\.[^'"]+\.m?js)['"]/g)) collect(path.posix.resolve(path.posix.dirname(url),spec));
  }
  if(full){
    for(const file of ['web.mjs','web.css'])app.get('/'+file,(_,res)=>res.sendFile(path.join(__dirname,file)));
    collect('/modules/renderer/documentContentSurface.js');collect('/modules/renderer/domBuilder.js');collect('/modules/renderer/streamStableBoundary.js');
  }else collect('/modules/renderer/internalChatRenderer.js');
  app.get(/.*/, (req,res)=>{
    if(!assets.has(req.path)&&req.path!=='/assets/wallpaper/vcp_editorial_ink_light.jpg'&&!/^\/assets\/font\/vcp-ui\/noto-sans-sc(?:-\d+-wght-normal\.woff2|\.css)$/.test(req.path)&&!/^\/(?:styles|vendor)\/[\w/-]+(?:\.[\w-]+)*\.(?:css|woff2?|ttf|otf)$/.test(req.path)) return res.sendStatus(404);
    res.sendFile(req.path.slice(1),{root});
  });
  if(full)disposeChat=require('./chat').mount(app,express,services.chatDataService);
  else if(live) app.post('/probe',express.json({limit:'2kb'}),async(req,res)=>{
    if(req.headers.origin!=='http://'+req.headers.host||req.headers['sec-fetch-site']!=='same-origin')return res.sendStatus(403);
    try {
      if(req.body?.action==='read')return res.json(await live.read());
      if(req.body?.action!=='send')return res.sendStatus(400);
      const ack=await live.send(req.body.text);
      return ack?res.json(ack):res.sendStatus(409);
    } catch(e){logger.warn('[WebLab] CDS',e.code||e.status||'not ready');return res.sendStatus(503);}
  });
  else app.post('/mock',express.json({limit:'8kb'}),async(req,res)=>{
    if(req.headers.origin!=='http://'+req.headers.host) return res.sendStatus(403);
    const text=req.body?.text;
    if(typeof text!=='string'||!text.trim()) return res.sendStatus(400);
    res.type('application/x-ndjson');
    for(const chunk of [`已收到 **${[...text].length}** 个字符。`, '\n\n本地模拟 · `MessageRenderer`', '\n\n$$x^2$$\n\n```mermaid\ngraph LR\n A[Web] --> B[Plugin]\n```']) {
      if(res.destroyed) return;
      res.write(JSON.stringify({chunk})+'\n'); await delay(350);
    }
    res.end('{"done":true}\n');
  });
  try {
    server=app.listen(Number(raw),'127.0.0.1');
    await once(server,'listening');
  } catch(error) {
    await shutdown();
    throw error;
  }
  const url=`http://127.0.0.1:${server.address().port}`;
  logger.log('[WebLab]',url); return url;
}
function shutdown(){
  if(closing)return closing;
  const s=server,dispose=disposeChat;
  server=disposeChat=null;
  if(!s){dispose?.();return Promise.resolve();}
  const start=Date.now();
  closing=new Promise(resolve=>{
    // Only the private loopback listener. Never close the shared CDS client.
    const grace=setTimeout(()=>s.closeAllConnections(),150);
    s.close(()=>{clearTimeout(grace);resolve();});
    dispose?.();
  }).finally(()=>{
    closing=null;
    console.log('[WebLab] cleanup ms:',Date.now()-start);
  });
  return closing;
}
module.exports={initialize,shutdown,cleanup:shutdown};
if(require.main===module) initialize({config:{WEB_LAB_ENABLED:true,WEB_LAB_PORT:process.env.WEB_LAB_PORT}}).catch(e=>{console.error(e);process.exitCode=1;});
