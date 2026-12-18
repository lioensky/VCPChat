'use strict';
function tokens() {
    const classes = new Set(), ids = new Set();
    const walk = document.createTreeWalker(document, NodeFilter.SHOW_ELEMENT);
    for (let i=0; i<12000 && walk.nextNode(); i++) {
        const n = walk.currentNode;
        if (n.id && n.id.length<128 && ids.size<3000) ids.add(n.id);
        for (const c of n.classList) {
            if (classes.size>=5000) break;
            if (c.length<128) classes.add(c);
        }
    }
    return [[...classes],[...ids]];
}
function pick() {
    return new Promise(resolve => {
        const box = document.createElement('div');
        box.style.cssText = 'position:fixed!important;pointer-events:none!important;z-index:2147483647!important;outline:2px solid #ff8466!important;background:#ff846632!important;';
        document.documentElement.append(box);
        const controller = new AbortController();
        const finish = value => { clearTimeout(timer); controller.abort(); box.remove(); resolve(value); };
        const timer = setTimeout(()=>finish(''),30000);
        const on = (type,fn) => window.addEventListener(type,fn,{capture:true,signal:controller.signal});
        on('mousemove',e => {
            const {x,y,width,height} = e.target.getBoundingClientRect();
            Object.assign(box.style,{left:x+'px',top:y+'px',width:width+'px',height:height+'px'});
        });
        on('keydown',e=>{ if(e.key==='Escape') finish(''); });
        on('click',e=>{
            if (!e.isTrusted) return;
            e.preventDefault(); e.stopImmediatePropagation();
            const parts = [];
            for(let n=e.target; n && n!==document.body && n!==document.documentElement && parts.length<8; n=n.parentElement){
                const tag = CSS.escape(n.localName);
                const simple = n.id ? '#'+CSS.escape(n.id) : tag+Array.from(n.classList).slice(0,3).map(c=>'.'+CSS.escape(c)).join('');
                parts.unshift(simple);
                const selector = parts.join(' > ');
                if ((parts.length>1 || simple!==tag) && document.querySelectorAll(selector).length===1) return finish(selector);
                parts[0] = simple+':nth-child('+(Array.prototype.indexOf.call(n.parentElement.children,n)+1)+')';
            }
            finish(parts.length && document.querySelectorAll(parts.join(' > ')).length===1 ? parts.join(' > ') : '');
        });
    });
}
function safe(s) {
    return typeof s==='string' && s.length>0 && s.length<=1024 && !/[{};@\r\n\0\\]/.test(s) && !s.includes('/*') && !/url\s*\(/i.test(s);
}
function css(selectors) {
    return selectors.filter(safe).slice(0,5000).map(s=>`${s}{display:none!important}`).join('\n');
}
module.exports = {tokens,pick,safe,css};
