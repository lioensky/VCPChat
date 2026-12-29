'use strict';
const path = require('node:path');
const {Rules} = require('./rules');
const page = require('./page');
const tabs = new Map(), sessions = new WeakSet();
const kinds = {subFrame:'subdocument',xhr:'xmlhttprequest',webSocket:'websocket',cspReport:'csp_report'};
let rules, failure, warm;
const warn = e => console.warn('[Loom Shield]', e.message);
function start(rootOverride) {
    if (warm || failure || !process.versions.electron) return;
    try {
        const {app} = require('electron');
        const root = rootOverride || process.env.VCPCHAT_APP_DATA_DIR?.trim() || (app.isPackaged ? app.getPath('userData') : path.join(__dirname,'../../../AppData'));
        const downloads = require('electron').session.fromPartition('loom-shield-lists', {cache:false});
        const fetchList = (url, options) => downloads.fetch(url, {...options, credentials:'omit', cache:'no-store'});
        rules = new Rules(path.join(root,'LoomShield'),require('../../../rust_loom_shield/shield.node'),fetchList);
        const update = () => rules.update().then(refresh).catch(warn);
        warm = rules.start().then(()=>{ refresh(); void update(); setInterval(update,3600000).unref(); }).catch(e=>{failure=e.message;warn(e);});
    } catch(e) { failure=e.message; warn(e); }
}
function install(session) {
    start();
    if (sessions.has(session)) return;
    session.webRequest?.onBeforeRequest?.(intercept);
    sessions.add(session);
}
// Only wait for the local cold start, never for remote subscriptions.
function intercept(d,done) {
    if (!warm || rules?.ready || failure || d?.resourceType!=='mainFrame') return done({cancel:block(d)});
    let sent=false;
    const release=()=>{ if (!sent) {sent=true;clearTimeout(timer);done({cancel:false});} };
    const timer=setTimeout(release,350);
    warm.then(release,release);
}
function hostOf(url) {
    if (!/^https?:\/\//i.test(url)) return '';
    return URL.parse(url)?.hostname || '';
}
function active(tab) {
    return !!(rules?.ready && tab.host && tab.pause!==tab.host && !rules.config.exceptions.includes(tab.host));
}
function block(d) {
    try {
        const tab = tabs.get(d.webContentsId);
        if (!tab || d.resourceType==='mainFrame' || !active(tab) || !/^(https?|wss?):\/\//i.test(d.url)) return false;
        const source = /^https?:\/\//i.test(d.frame?.url) && d.resourceType!=='subFrame' ? d.frame.url : tab.url;
        if (!rules.native.blocked(d.url, source, kinds[d.resourceType] || d.resourceType || 'other',d.method || 'GET')) return false;
        tab.count++;
        notify(tab);
        if (tab.log.length===100) tab.log.shift();
        tab.log.push(`${d.resourceType} · ${new URL(d.url).hostname}`);
        return true;
    } catch { return false; }
}
function isolated(wc, fn) { return wc.executeJavaScriptInIsolatedWorld(1731,[{code:`(${fn.toString()})()`}]); }
function notify(t) {
    if (t.timer) return;
    t.timer = setTimeout(()=>{
        t.timer=null;
        if (!t.wc.isDestroyed() && !t.owner.isDestroyed()) t.owner.send('loom:shield-state',{...status(t),id:t.wc.id});
    },150);
}
async function apply(tab) {
    notify(tab);
    const {wc,url} = tab, seq = ++tab.seq;
    if (wc.isDestroyed()) return;
    const old = tab.key;
    let key;
    if (active(tab)) {
        const [classes, ids] = await isolated(wc,page.tokens);
        if (seq!==tab.seq || wc.isDestroyed()) return;
        const css = page.css(rules.native.selectors(url,classes,ids));
        // Electron 44 removeInsertedCSS 按 author origin 删除，user origin 会残留。
        if (css) key = await wc.insertCSS(css,{cssOrigin:'author'});
    }
    if (wc.isDestroyed()) return;
    if (seq!==tab.seq) { if (key) await wc.removeInsertedCSS(key); return; }
    tab.key = key;
    if (old) await wc.removeInsertedCSS(old);
}
function refresh() { for (const t of tabs.values()) if (t.loaded) void apply(t).catch(warn); }
function attach(wc,owner) {
    if (!wc?.id || tabs.has(wc.id)) return;
    const id = wc.id;
    const t = {wc,owner,seq:0,count:0,log:[],url:'',host:''};
    tabs.set(id,t);
    const reset = url => Object.assign(t,{url,host:hostOf(url),seq:t.seq+1,count:0,log:[],loaded:false,key:undefined});
    reset(wc.getURL?.() || '');
    wc.on('did-start-navigation',(event,url,same,main)=>{
        if ((event?.isMainFrame ?? main) && !(event?.isSameDocument ?? same)) reset(event?.url ?? url);
    });
    wc.on('did-navigate',(_,url)=>{ t.url=url; t.host=hostOf(url); });
    wc.on('dom-ready',()=>{t.loaded=true; void apply(t).catch(warn);});
    wc.on('did-finish-load',()=>{if(t.loaded) void apply(t).catch(warn);});
    wc.once('destroyed',()=>{ clearTimeout(t.timer); t.seq++; tabs.delete(id); t.panel?.destroy(); });
}
function status(t) {
    return {host:t.host, count:t.count, enabled:active(t), error:failure || rules?.error,
        partial:!rules?.ready || rules.info().some(x=>x.enabled && !x.time), paused:!!t.host && t.pause===t.host};
}
function control(owner,id,action) {
    const t = tabs.get(id);
    if (!t || t.owner!==owner || t.wc.isDestroyed()) throw Error('无权访问此页');
    if (action==='open') openPanel(t);
    return status(t);
}
function openPanel(t) {
    const {BrowserWindow,ipcMain,dialog} = require('electron');
    if (t.panel) { t.panel.show(); t.panel.focus(); return; }
    const parent = BrowserWindow.fromWebContents(t.owner);
    if (!parent || parent.isDestroyed()) throw Error('宿主窗口已关闭');
    const panel = t.panel = new BrowserWindow({
        parent, modal:true, frame:false, skipTaskbar:true, minimizable:false, maximizable:false,
        width:460, height:640, minWidth:360, minHeight:420, show:false,
        webPreferences:{preload:path.join(__dirname,'../../../preloads/shield.js'),sandbox:true,contextIsolation:true,nodeIntegration:false}
    });
    const channel = `loom-shield:${panel.webContents.id}`;
    panel.webContents.on('will-navigate',e=>e.preventDefault());
    panel.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    ipcMain.handle(channel,async (e,op,data={})=>{
        if (e.sender!==panel.webContents || e.senderFrame!==panel.webContents.mainFrame || t.wc.isDestroyed()) throw Error('无权访问');
        const host = t.host;
        if (op!=='get' && (!rules?.ready || failure)) throw Error('引擎尚未就绪');
        if (['toggle','pause','pick','reload'].includes(op) && (!host || data.host!==host)) throw Error('页面已切换，请重新打开');
        if (op==='toggle') {
            await rules.save(c=>({exceptions:c.exceptions.includes(host)?c.exceptions.filter(x=>x!==host):[...c.exceptions,host]}));
            t.pause=''; refresh();
        } else if (op==='pause') {
            t.pause=t.pause===host?'':host; await apply(t);
        } else if (op==='reload') {
            t.wc.reload();
        } else if (op==='save') {
            await rules.save(c=>{if (data.version!==JSON.stringify([c.custom,c.disabled])) throw Error('配置已变化，请重新打开'); return {custom:data.custom,disabled:data.disabled};});
            refresh(); void rules.update().then(refresh).catch(warn);
        } else if (op==='update') {
            await rules.update(true); refresh();
        } else if (op==='pick') {
            const url=t.url;
            panel.hide(); t.wc.focus();
            try {
                const selector = await isolated(t.wc,page.pick);
                if (selector && page.safe(selector) && t.url===url) {
                    const line = `${host}##${selector}`;
                    const answer = await dialog.showMessageBox(BrowserWindow.fromWebContents(t.owner),{message:'添加元素隐藏规则？',detail:line,buttons:['取消','确认添加'],defaultId:0,cancelId:0});
                    if (answer.response===1 && t.url===url) { await rules.save(c=>({custom:`${c.custom}\n${line}`.trim()})); refresh(); }
                }
            } finally { if (!panel.isDestroyed()) panel.show(); }
        }
        return {...status(t),log:t.log,lists:rules?.info() || [],custom:rules?.config.custom || '',version:JSON.stringify([rules?.config.custom,rules?.config.disabled]),except:rules?.config.exceptions.includes(t.host)};
    });
    panel.once('closed',()=>{ipcMain.removeHandler(channel);t.panel=null;});
    panel.loadFile(path.join(__dirname,'../../../Loommodules/shield.html'),{query:{channel}})
        .then(()=>{if(!panel.isDestroyed()) panel.show();})
        .catch(e=>{ if (!panel.isDestroyed()) panel.destroy(); warn(e); });
}
function rebind(wc,owner){const t=tabs.get(wc.id);if(t){t.owner=owner;t.panel?.destroy()}}
module.exports={start,install,block,intercept,attach,rebind,control,whenReady:()=>warm};
