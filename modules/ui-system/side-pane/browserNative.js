export function createNativePage({api,doc,id,url,container,report}) {
 const slot=doc.createElement('div'),win=doc.defaultView,key=win.crypto.randomUUID();
 let state={},last='',frame=0,dead=false,attached=false;
 const send=(op,value)=>api.browserView({op,value,id,key});
 const command=(op,value)=>send(op,value).catch(e=>{if(!dead)report(e.message);return false});
 const visible=node=>node.checkVisibility({opacityProperty:true,visibilityProperty:true})&&node.getClientRects().length>0;
 const overlays='dialog,[aria-modal="true"],.modal';
 const blocked=()=>Array.from(doc.querySelectorAll(overlays)).some(node=>node.getAttribute('aria-hidden')!=='true'&&visible(node));
 const layout=()=>{
  frame=0;if(dead||!attached)return;
  const r=slot.getBoundingClientRect();let bounds=null;
  const y=Math.max(0,r.top),right=Math.min(win.innerWidth,r.right),bottom=Math.min(win.innerHeight,r.bottom);
  let x=Math.max(0,r.left);
  // Keep the separator's extended pointer target outside the native surface.
  if(right>x && bottom>y && doc.elementFromPoint(x+.5,(y+bottom)/2)?.id==='resizerRight')x+=4;
  const probes=(lo,hi)=>{const inset=Math.min(10,(hi-lo)/4);return [lo+inset,(lo+hi)/2,hi-inset]};
  if(!doc.hidden&&right-x>2&&bottom-y>2&&slot.checkVisibility({opacityProperty:true,visibilityProperty:true})&&!container.querySelector('.side-browser-menu:not([hidden]),.loom-panel:not([hidden])')&&!blocked()&&probes(x,right).every(a=>probes(y,bottom).every(b=>doc.elementFromPoint(a,b)===slot)))bounds=[x,y,right-x,bottom-y];
  const s=String(bounds);if(s!==last){last=s;void command('bounds',bounds)}
 };
 const schedule=()=>{if(!dead&&!frame)frame=win.requestAnimationFrame(layout)};
 const resize=new win.ResizeObserver(schedule),mut=new win.MutationObserver(schedule),intersection=new win.IntersectionObserver(schedule,{threshold:[0,1]});
 const off=api.onBrowserView(e=>{
  if(dead||e.key!==key)return;state=e;
  if(e.name==='did-attach'){attached=true;schedule()}
  const event=new win.Event(e.name);Object.assign(event,e);slot.dispatchEvent(event);
 });
 const stop=new win.AbortController();
 Object.assign(slot,{loomKey:key,getWebContentsId:()=>state.id,getURL:()=>state.url,canGoBack:()=>!!state.back,canGoForward:()=>!!state.forward,loadURL:v=>command('loadURL',v),command,
  start(){
   resize.observe(slot);intersection.observe(slot);mut.observe(container,{subtree:true,childList:true,attributes:true,attributeFilter:['hidden','class','style']});
   for(let p=container.parentElement;p;p=p.parentElement)mut.observe(p,{attributes:true,attributeFilter:['hidden','class','style']});
   mut.observe(doc.body,{childList:true,attributes:true,attributeFilter:['class','style']});
   for(const node of doc.querySelectorAll(overlays))mut.observe(node,{attributes:true,attributeFilter:['class','hidden','open','aria-hidden','style']});
   for(const event of ['scroll','resize','transitionend','visibilitychange','pointerdown','focusin','toggle'])win.addEventListener(event,schedule,{capture:true,signal:stop.signal});
   send('attach',url).catch(e=>{if(!dead){report(e.message);slot.dispatchEvent(Object.assign(new win.Event('did-fail-load'),{validatedURL:url,errorDescription:e.message,errorCode:-2}))}});
  },
  remove(){if(dead)return;dead=true;stop.abort();off?.();resize.disconnect();intersection.disconnect();mut.disconnect();win.cancelAnimationFrame(frame);void command('dispose');win.Element.prototype.remove.call(slot)}
 });
 for(const op of ['reload','stop','focus','goBack','goForward','openDevTools'])slot[op]=()=>command(op);
 return slot;
}