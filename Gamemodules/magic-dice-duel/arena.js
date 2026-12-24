const field=document.querySelector('#field');
const env={sun:['#f3a842','✧',15],storm:['#aa85ee','ϟ',-90],eclipse:['#e16943','◉',-18],pair:['#a6b8ff','☽',40],tide:['#40b9d8','≋',115],mirror_mist:['#c4dfef','◇',-55],aurora:['#36e3af','∿',120],gale:['#82dd9d','↝',280],frost:['#a9e5ff','❄',-45],bloodmoon:['#e02b52','☾',15],gravity:['#cb9463','⇊',0],chaos:['#d34cf7','✴',-140]};
const layer=document.createElement('div');layer.className='climate';layer.setAttribute('aria-hidden','true');field.prepend(layer);
let last;
export function climate(sky){if(sky===last)return;last=sky;layer.replaceChildren();layer.hidden=!env[sky];if(layer.hidden)return;
 const [color,icon,drift]=env[sky];layer.style.setProperty('--hue',color+'66');layer.style.setProperty('--drift',drift+'px');
 for(let i=0;i<24;i++){const star=document.createElement('i');star.textContent=icon;Object.assign(star.style,{left:(37*i%100)+'%',top:'-5%',fontSize:(11+i%6*4)+'px',animationDuration:(sky==='gravity'?2:5+i%5)+'s',animationDelay:-i*0.73+'s'});layer.append(star)}
}
const icons={wild:['✳','万象','#ceabff',180],nova:['✹','新星','#ffda72',45],prism:['◈','棱镜','#84e6fc',90],lone:['〽','孤狼','#bef4ff',-35],phoenix:['♨','不死鸟 · 免爆','#ff925d',-70],kronos:['◷','时计','#ffdd99',360],sovereign:['♛','君王','#f4c258',-15],odyssey:['✧━✧━✧','漫游','#7ee9cf',0],reaper:['☾','收割者','#ff687d',-130],aegis:['⬡','圣盾','#96ddff',60]};
export function spell(e,speed){
 const key=e.type==='投掷'&&e.dice.some(d=>d.kind==='prism'&&d.copied)?'prism':e.fx?.[0];if(!icons[key]||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
 const [icon,title,color,turn]=icons[key],node=document.createElement('div'),label=document.createElement('small');node.className='glyph';node.style.color=color;node.textContent=icon;label.textContent=title;node.append(label);field.append(node);
 const a=node.animate([{opacity:0,transform:`rotate(${turn}deg) scale(.25)`},{opacity:1,transform:'scale(1)',offset:.44},{opacity:0,transform:'translateY(-12%) scale(1.2)'}],{duration:850/speed,easing:'ease-out'});a.onfinish=a.oncancel=()=>node.remove();
}