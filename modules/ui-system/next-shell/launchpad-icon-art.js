/* Launchpad-only artwork. Tray and tab SVGs remain independent. */
(function(root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (root) root.VCPNextShell = Object.freeze({ ...root.VCPNextShell, ...api });
})(typeof globalThis !== 'undefined' ? globalThis : this, function() {
'use strict';
function gradient(c,x,y,x2,y2,colors){const g=c.createLinearGradient(x,y,x2,y2);colors.forEach((v,i)=>g.addColorStop(i/(colors.length-1),v));return g}
function box(c,x,y,w,h,r,fill){c.beginPath();c.roundRect(x,y,w,h,r);c.fillStyle=fill;c.fill()}
function line(c,points,color,width=2){c.beginPath();points.forEach((p,i)=>i?c.lineTo(...p):c.moveTo(...p));c.strokeStyle=color;c.lineWidth=width;c.lineCap='round';c.lineJoin='round';c.stroke()}
function circle(c,x,y,r,fill){c.beginPath();c.arc(x,y,r,0,Math.PI*2);c.fillStyle=fill;c.fill()}
function text(c,value,x,y,size,color){c.fillStyle=color;c.font=`700 ${size}px "Segoe UI",sans-serif`;c.textAlign='center';c.fillText(value,x,y)}
function paint(s,t){
const {c,canvas,data}=s,[type,,,accent]=data;
const size=s.size || 256;
if(!size)return;
if(canvas.width!==size){canvas.width=size;canvas.height=size}
c.setTransform(size/128,0,0,size/128,0,0);c.clearRect(0,0,128,128);
const e=s.energy,b=Math.sin(t*2)*e;
c.save();
c.translate(64,112);c.scale(1,.19);const shadow=c.createRadialGradient(0,0,1,0,0,43);shadow.addColorStop(0,accent+'35');shadow.addColorStop(1,accent+'00');circle(c,0,0,43,shadow);c.restore();
c.save();c.translate(64+s.x*3*e,64+s.y*2*e-b*2);c.scale(1+s.kick*.065,1+s.kick*.065);c.translate(-64,-64);
c.shadowColor='#00000028';c.shadowBlur=7;c.shadowOffsetY=4;
if(type==='notes'){
c.save();c.translate(64,64);c.rotate(-.12-b*.025);box(c,-32,-37,61,78,9,'#7455bf');c.restore();
box(c,35,23,61,79,8,gradient(c,35,23,96,102,['#fff8ee','#d8ccff']));c.shadowBlur=0;
box(c,43,35,23,6,3,'#9e83d6');
for(let i=0;i<4;i++)box(c,43,51+i*10,Math.max(5,36-i*4+Math.sin(t*2-i)*e*4),3,2,'#ad9dc7');
c.save();c.translate(87+Math.sin(t*2)*e*5,69+b*3);c.rotate(.55);box(c,-5,-28,10,48,3,gradient(c,-5,0,5,0,['#ff8199','#ffbc9b']));line(c,[[-4,20],[0,29],[4,20]],'#fff1d5',3);c.restore();
}else if(type==='music'){
box(c,24,26,80,78,23,gradient(c,24,26,104,104,['#ff9daf','#bc397d']));
c.shadowBlur=0;circle(c,63,62,30,'#312138');
for(let r=16;r<29;r+=4){c.beginPath();c.arc(63,62,r,0,7);c.strokeStyle='#ffffff15';c.lineWidth=1;c.stroke()}
c.save();c.translate(63,62);c.rotate(t*e*.6);line(c,[[0,-26],[10,-16]],'#ffffff44',3);circle(c,0,0,10,'#ffb99e');circle(c,0,0,3,'#502640');c.restore();
for(let i=0;i<5;i++)box(c,76+i*5,99-(9+(Math.sin(t*4+i)*.5+.5)*15*e),3,9+(Math.sin(t*4+i)*.5+.5)*15*e,2,'#fff1dd');
}else if(type==='translator'){
c.save();c.translate(47,51-b*2);c.rotate(-.15);box(c,-27,-26,53,53,12,gradient(c,0,-26,0,27,['#b1fff0','#44bfb3']));text(c,'文',0,9,29,'#176c69');c.restore();
c.save();c.translate(81,78+b*2);c.rotate(.13);box(c,-26,-25,52,52,12,gradient(c,0,-25,0,27,['#eaffff','#b6cbff']));text(c,'A',0,10,32,'#556fa4');c.restore();
line(c,[[79,26],[95,32],[99,43]],'#bcf9ed',3);line(c,[[94,40],[99,44],[103,38]],'#bcf9ed',3);
}else if(type==='canvas'){
box(c,19,27,90,73,12,gradient(c,19,27,109,100,['#bddfff','#688ac6']));c.shadowBlur=0;
box(c,24,32,80,62,8,'#253650');
for(let i=0;i<3;i++)circle(c,32+i*7,39,1.8,['#ffad9d','#ffdd9b','#9fe4dc'][i]);
box(c,28,46,15,43,3,'#ffffff10');
for(let i=0;i<4;i++){box(c,31,51+i*8,8,2,1,'#7896bb');box(c,49+(i%2)*6,52+i*9,25-i*3,3,1,i%2?'#bba4ff':'#9ce8dc')}
const x=77+s.x*e*4,y=60+b*2;
line(c,[[x,y],[x+2,y+14],[x+6,y+10],[x+12,y+9],[x,y]],'#ffbb9b',2);
box(c,49,76-b,2,12,1,'#b4a1ff');box(c,49,74-b,13,3,1,'#b4a1ff');
line(c,[[42,105],[80,105],[76,101]],'#a6e8e4',2);
line(c,[[86,20],[48,20],[52,24]],'#b4baff',2);
circle(c,44+(Math.sin(t*2)*.5+.5)*35,105,2.5,'#eafffb');
}else if(type==='chart'){
// A mint analytics card: breathing columns and a travelling trend highlight.
box(c,20,25,88,79,14,gradient(c,20,25,108,104,['#c4f7ec','#539eaa']));
c.shadowBlur=0;box(c,25,30,78,68,10,'#203f50');
for(let i=0;i<3;i++)line(c,[[33,49+i*18],[96,49+i*18]],'#b5eee51c',1);
const points=[];
for(let i=0;i<4;i++){
const x=35+i*17,h=[21,35,29,49][i]+Math.sin(t*3-i*.8)*e*5;
box(c,x,91-h,10,h,3,gradient(c,x,91-h,x,91,[i%2?'#9acbff':'#8aedd4',i%2?'#527cb8':'#3d9e99']));
points.push([x+5,83-h]);
}
line(c,points,'#ffe2a5',2.5);
points.forEach(p=>{circle(c,...p,3,'#fff0c9');circle(c,...p,1.3,'#c79259')});
const phase=(Math.sin(t*1.8)*.5+.5)*(points.length-1),index=Math.min(points.length-2,Math.floor(phase)),mix=phase-index;
const px=points[index][0]+(points[index+1][0]-points[index][0])*mix,py=points[index][1]+(points[index+1][1]-points[index][1])*mix;
c.globalAlpha=e;circle(c,px,py,5,'#fff2c940');circle(c,px,py,2.5,'#fff9e9');c.globalAlpha=1;
line(c,[[32,39],[32,92],[97,92]],'#b3e4e880',1.5);
box(c,37,104,54,3,1.5,'#9bd9ce');
}else if(type==='memo'){
circle(c,64,65,31,gradient(c,40,35,87,95,['#f7caff','#9451cd','#55379b']));c.shadowBlur=0;
for(let i=0;i<3;i++){c.save();c.translate(64,65);c.rotate(i*1.04+t*.12*e);c.beginPath();c.ellipse(0,0,44,19,0,0,7);c.strokeStyle=['#e9b8ff','#c199ff','#ffc5e4'][i];c.lineWidth=2;c.stroke();circle(c,44*Math.cos(t*.7+i*2),19*Math.sin(t*.7+i*2),4,'#fff0ff');c.restore()}
circle(c,54,55,7,'#ffffff45');
}else if(type==='forum'){
box(c,21,30-b,67,49,15,gradient(c,21,30,88,79,['#ffe1a1','#ef9564']));line(c,[[35,74],[32,86],[47,78]],'#efaa75',6);
box(c,56,61+b,51,36,12,gradient(c,56,61,107,97,['#ffb3a5','#d96c88']));line(c,[[93,92],[98,103],[84,96]],'#dd788a',5);c.shadowBlur=0;
for(let i=0;i<3;i++)circle(c,39+i*15,54+Math.sin(t*4-i)*e*2,3.5,'#986540');
for(let i=0;i<2;i++)box(c,67,72+i*9,27-i*8,3,2,'#ffe7e5');
}else if(type==='dice'){
c.save();c.translate(64,63);c.rotate(-.18+Math.sin(t*3)*e*.1);
box(c,-32,-28,67,71,15,'#ca6656');box(c,-35,-35,67,67,14,gradient(c,-35,-35,32,32,['#fff4dc','#ffc9a4']));c.shadowBlur=0;
[[-18,-18],[15,-18],[-2,-2],[-18,15],[15,15]].forEach(p=>{circle(c,p[0],p[1]+1,5,'#d5866a');circle(c,p[0],p[1]-1,4,'#9b534d')});c.restore();
text(c,'✦',103,32+b*2,17,'#ffd4a0');
}else if(type==='rag'){
c.save();c.translate(64,64);c.rotate(-.1);
box(c,-41,-40,82,82,15,gradient(c,-41,-40,41,42,['#b9f4cf','#488e82']));
c.shadowBlur=0;c.beginPath();c.roundRect(-36,-35,72,72,11);c.clip();
box(c,-36,-35,72,72,0,'#245750');
for(let j=-3;j<=3;j++){
c.beginPath();
for(let y=-40;y<=42;y+=2){const x=Math.sin(y*.075)*14+j*10;y===-40?c.moveTo(x,y):c.lineTo(x,y)}
c.strokeStyle='#a8e8b640';c.lineWidth=1;c.stroke();
}
const river=()=>{c.beginPath();for(let y=-40;y<=42;y+=2){const x=Math.sin(y*.075)*14;y===-40?c.moveTo(x,y):c.lineTo(x,y)}};
river();c.strokeStyle='#70dfcd';c.lineWidth=12;c.stroke();
river();c.strokeStyle='#c7ffea';c.lineWidth=2;c.setLineDash([3,9]);c.lineDashOffset=-t*12;c.stroke();c.setLineDash([]);
line(c,[[-35,-9],[-24,-5],[-10,7]],'#70dfcd',5);
for(let i=0;i<3;i++){const y=-24+i*24;circle(c,Math.sin(y*.075)*14,y,4,'#ecffe3');circle(c,Math.sin(y*.075)*14,y,1.8,'#448d7d')}
c.restore();
line(c,[[93,29],[93,44],[89,40]],'#ddffdd',2);
line(c,[[29,105],[48,105]],'#baffdf',2);
}else if(type==='themes'){
c.save();c.translate(64,64);c.rotate(t*.18*e);
const colors=['#ff9fae','#ffc582','#f7ed99','#9be5bd','#8bc9f5','#b7a0f0'];
colors.forEach((color,i)=>{c.save();c.rotate(i*Math.PI/3);c.globalAlpha=.88;box(c,-15,-44,30,52,15,gradient(c,0,-44,0,8,[color,color+'99']));c.restore()});
c.shadowBlur=0;circle(c,0,0,13,'#fff1ea');circle(c,0,0,6,'#dbc3d1');c.restore();
}else if(type==='loom'){
c.shadowBlur=0;const points=[];
for(let i=0;i<5;i++){const a=i*Math.PI*2/5+t*.22*e;points.push([64+Math.cos(a)*37,64+Math.sin(a)*34])}
points.forEach((p,i)=>{line(c,[[64,64],p],'#8faeff80',2);line(c,[p,points[(i+1)%5]],'#8faeff35',1)});
points.forEach((p,i)=>circle(c,...p,i%2?7:9,gradient(c,p[0]-8,p[1]-8,p[0]+8,p[1]+8,['#cff6ff','#5789da'])));
c.shadowColor='#839dff66';c.shadowBlur=13;box(c,47,47,34,34,11,gradient(c,47,47,81,81,['#d6d9ff','#7970d7']));c.shadowBlur=0;line(c,[[57,64],[62,69],[72,58]],'#fff',3);
}else if(type==='terminal'){
box(c,21,29,87,73,13,gradient(c,21,29,108,102,['#768475','#283a35']));box(c,24,31,81,65,10,'#172723');c.shadowBlur=0;
for(let i=0;i<3;i++)circle(c,34+i*9,40,2,['#ec977d','#ead99a','#a9e895'][i]);
line(c,[[36,56],[44,63],[36,70]],'#bbf5a0',3);box(c,51,68,13,3,1,'#bbf5a0');
for(let i=0;i<3;i++)box(c,36,80+i*4,25+((i*13)%22),1,1,'#94ba9440');
c.globalAlpha=.5+.5*Math.cos(t*4);box(c,71,57,7,15,1,'#c1ffa4');c.globalAlpha=1;
}else if(type==='desktop'){
box(c,57,85,15,20,3,'#7888c4');box(c,42,102,46,5,3,gradient(c,42,102,88,107,['#bac8f6','#7282b1']));
box(c,18,25,92,66,11,gradient(c,18,25,110,91,['#c9d4ff','#6575ac']));
c.save();c.beginPath();c.roundRect(23,30,82,52,7);c.clip();box(c,23,30,82,52,0,gradient(c,23,30,105,82,['#232757','#6179ba']));
for(let i=0;i<3;i++){c.beginPath();c.moveTo(20,68+i*10);c.bezierCurveTo(47,22+i*13+Math.sin(t+i)*e*8,62,95-i*5,111,35+i*19);c.lineTo(111,89);c.lineTo(20,89);c.fillStyle=['#ac8eff','#73c5e0','#a3e6da'][i];c.fill()}
c.restore();c.shadowBlur=0;box(c,33-b,40,29,22,4,'#ffffffb0');box(c,38-b,45,16,3,1,'#7d82b0');box(c,72+b,51,23,24,4,'#263264bb');box(c,77+b,57,13,3,1,'#c4c2ff');circle(c,64,86,1.5,'#e3eaff');
}else if(type==='noteMini'){
c.save();c.translate(64,65);c.rotate(-.12+b*.025);
box(c,-34,-37,68,75,9,gradient(c,-34,-37,34,38,['#fff3af','#efb959']));
c.shadowBlur=0;box(c,-21,-17,35,4,2,'#c38a43');box(c,-21,-5,42,3,2,'#d2a45b');box(c,-21,6,27,3,2,'#d2a45b');
c.beginPath();c.moveTo(12,38);c.lineTo(34,16);c.lineTo(12,16);c.closePath();c.fillStyle='#fff9d2';c.fill();c.restore();
circle(c,64,25+b,5,'#e99685');
}else if(type==='scriptorium'){
box(c,26,27,73,76,10,'#6671a5');box(c,30,24,69,73,9,gradient(c,30,24,99,97,['#ffedd5','#e2c6a2']));
c.shadowBlur=0;line(c,[[42,38],[42,86]],'#b8a087',2);
for(let i=0;i<4;i++)box(c,50,43+i*11,29-i*4,2,1,'#ae937b');
c.save();c.translate(85,57+b);c.rotate(.35);
c.beginPath();c.moveTo(-9,30);c.bezierCurveTo(-15,3,3,-24,13,-30);c.bezierCurveTo(25,-6,10,17,-9,30);c.fillStyle=gradient(c,0,-30,0,30,['#b3e8db','#478a92']);c.fill();
line(c,[[-9,32],[9,-19]],'#e0fff3',1.5);c.restore();
}else if(type==='log'){
box(c,28,23,68,80,10,gradient(c,28,23,96,103,['#dae6ed','#819dad']));c.shadowBlur=0;
box(c,35,33,54,57,5,'#223d4c');
for(let i=0;i<5;i++){circle(c,42,43+i*9,2,i===2?'#ffc99b':'#90d9ca');box(c,49,41+i*9,20+(i%3)*5,2,1,'#b7d5df')}
box(c,35,94,25,3,1,'#e3eff5');box(c,70+b*3,94,17,3,1,'#9fefd5');
}else if(type==='database'){
for(let i=2;i>=0;i--){
const y=36+i*23;
box(c,29,y,70,25,4,gradient(c,29,y,99,y,['#6996c9','#acdce9','#537dad']));
c.beginPath();c.ellipse(64,y,35,11,0,0,7);c.fillStyle=i===0?'#d4f2f5':'#a5d4e2';c.fill();
circle(c,87,y+16,2.5,'#c0ffe0');box(c,39,y+14,16+Math.sin(t*2+i)*e*3,2,1,'#e0faff80');
}
}else if(type==='task'){
box(c,32,24,66,80,10,gradient(c,32,24,98,104,['#d5f4e3','#73b69f']));
box(c,46,19,36,13,5,'#4b887e');c.shadowBlur=0;
for(let i=0;i<3;i++){box(c,42,43+i*18,10,10,3,'#f1fff0');line(c,[[44,48+i*18],[47,51+i*18],[51,45+i*18]],'#46897a',2);box(c,59,46+i*18,25-i*4,3,1,'#4f897b')}
circle(c,96,94,13,'#f0d899');line(c,[[90,94],[95,99],[103,88]],'#947642',2.5);
}else if(type==='toolbox'){
line(c,[[48,37],[48,26],[80,26],[80,37]],'#e7c29a',6);
box(c,24,39,81,62,11,gradient(c,24,39,105,101,['#edbd84','#b66e4e']));c.shadowBlur=0;
box(c,24,40,81,22,9,'#f8d6a3');line(c,[[29,65],[100,65]],'#995c43',2);
box(c,57,56,15,19,4,'#ffedce');
c.save();c.translate(87,73);c.rotate(.3+b*.05);line(c,[[0,17],[0,-10]],'#d7e8e8',7);line(c,[[-6,-18],[-6,-10],[6,-10],[6,-18]],'#d7e8e8',4);c.restore();
}else if(type==='forge'){
// Ember forge card: a branch graph flowing into the trunk, pulsing head node and rising sparks.
box(c,20,26,88,76,14,gradient(c,20,26,108,102,['#ffc99c','#c4583f']));
c.shadowBlur=0;box(c,25,31,78,66,10,'#2f2128');
line(c,[[44,43],[44,86]],'#ffd2a3',3);
const branch=()=>{c.beginPath();c.moveTo(82,51);c.bezierCurveTo(82,68,64,74,44,76)};
branch();c.strokeStyle='#ffab77';c.lineWidth=3;c.lineCap='round';c.stroke();
branch();c.strokeStyle='#fff1d8';c.lineWidth=1.4;c.setLineDash([3,7]);c.lineDashOffset=-t*14;c.stroke();c.setLineDash([]);
circle(c,44,43,6,'#ffe2bb');circle(c,44,43,2.4,'#8f4a3a');
circle(c,44,86,6,'#ffe2bb');circle(c,44,86,2.4,'#8f4a3a');
const pulse=Math.sin(t*4)*e*1.6;
circle(c,82,51,9+pulse,'#ff9b6a40');circle(c,82,51,6,'#ffc58f');circle(c,82,51,2.4,'#fff5e4');
box(c,60,80,32,6,3,'#eaa57c');box(c,68,86,16,5,1,'#b86b53');box(c,63,91,26,4,2,'#eaa57c');
c.globalAlpha=1;
for(let i=0;i<4;i++){const p=(t*.8+i*.25)%1;c.globalAlpha=e*(1-p);circle(c,82+Math.sin(i*2.3+t*2)*6,43-p*22,1.7,'#ffe6a8')}
c.globalAlpha=1;
}else if(type==='scholar'){
// An enamel-bound journal with an amber loupe inspecting the chart.
c.save();c.translate(58,62);c.rotate(-.13);
box(c,-39,-37,76,83,11,gradient(c,-39,-37,37,46,['#8ed6df','#397991','#24526d']));
c.shadowBlur=0;
box(c,-31,-31,63,71,8,gradient(c,-31,-31,32,40,['#fff8df','#e4ecdb','#a9c5c2']));
box(c,-31,-35,63,70,8,gradient(c,-31,-35,32,35,['#fffbe9','#f3efdc']));
line(c,[[-27,-32],[-27,31]],'#9bc2c3',2);
box(c,-18,-23,37,5,2.5,'#427b89');
box(c,-18,-13,27,3,1.5,'#91a8a1');
box(c,-18,-6,36,3,1.5,'#a9bbb0');
line(c,[[-17,5],[-17,24],[18,24]],'#94b2ac',1.8);
line(c,[[-13,20],[-5,14],[3,17],[14,7]],'#42968e',2.5);
circle(c,14,7,2.1,'#42968e');
c.restore();
const lx=82+Math.sin(t*2.4)*e*5+s.x*e*2,ly=76+b*3;
c.save();c.translate(lx,ly);c.rotate(-b*.09);
line(c,[[12,13],[25,27]],'#995a40',12);
line(c,[[12,12],[25,25]],'#e1a56a',8);
line(c,[[15,14],[24,23]],'#ffe0ac',2);
circle(c,0,1,20,'#a1674c');
circle(c,0,0,20,gradient(c,-15,-17,18,17,['#fff3bf','#f1bd75','#b16e4a']));
circle(c,0,0,14.8,gradient(c,-10,-13,13,12,['#edfff7','#abd9cf','#6eaab6']));
line(c,[[-10,5],[-4,0],[2,2],[8,-6]],'#397d81',2.4);
circle(c,8,-6,1.8,'#f7fff0');
c.beginPath();c.arc(0,0,11,-2.86,-1.58);c.strokeStyle='#ffffffa8';c.lineWidth=2;c.stroke();
c.restore();
}else if(type==='topic-library'){
// Two enamel conversation cards with colored category tabs.
c.save();c.translate(59,58);c.rotate(-.14-b*.025);
box(c,-37,-34,74,58,11,gradient(c,-37,-34,37,24,['#d4e4ff','#7a92d4','#515b9f']));
c.shadowBlur=0;box(c,-28,-22,35,5,2.5,'#586caf');c.restore();
box(c,36,45,66,49,10,gradient(c,36,45,102,94,['#f4f3ff','#c4cafa','#95a4dd']));
c.shadowBlur=0;c.beginPath();c.moveTo(46,89);c.lineTo(46,104);c.lineTo(65,91);c.closePath();c.fillStyle='#a8b4e8';c.fill();
box(c,47,58,39,5,2.5,'#6476b3');box(c,47,70,29,4,2,'#8796cb');
box(c,84,49,15,10,4,'#ffba9f');box(c,89,63,13,9,4,'#a3e0cd');
}else if(type==='warped-field-atlas'){
// Enamel survey dial. Orthogonal circular arcs form a Poincaré disk grid.
c.save();c.translate(64,63);c.rotate(-.12);
circle(c,0,3,43,'#705540');
circle(c,0,0,43,gradient(c,-32,-38,32,38,['#fff0c3','#c29165','#796554']));
c.shadowBlur=0;c.shadowOffsetY=0;
const r=37;
circle(c,0,0,r,gradient(c,-24,-32,24,32,['#377c81','#193f54','#152838']));
c.clip();
const d=r*1.36, radius=Math.sqrt(d*d-r*r), span=Math.asin(r/d);
for(let i=0;i<6;i++){
    c.save();c.rotate(i*Math.PI/3);
    c.beginPath();c.arc(d,0,radius,Math.PI-span,Math.PI+span);
    c.strokeStyle=i===0?'#ffd197':'#86d8d3';c.lineWidth=i===0?2.8:1.8;c.stroke();
    c.restore();
}
const angle=Math.PI+span*.78*Math.sin(t*1.8)*e;
const px=d+radius*Math.cos(angle),py=radius*Math.sin(angle);
circle(c,px,py,7,'#ffcc8040');circle(c,px,py,4.2,'#ffc379');circle(c,px-1,py-1,1.6,'#fff2d3');
c.restore();
}else if(type==='news'){
box(c,17,36,93,70,10,'#8297ae');
box(c,28,21,82,82,8,gradient(c,28,21,106,103,['#fffdf5','#ecf2f7','#c0cbdb']));
c.shadowBlur=0;c.shadowOffsetY=0;
box(c,37,32,64,10,2,'#385475');
box(c,37,49,29,24,3,'#df785c');
for(const y of [49,59,69]) box(c,72,y,29,4,2,'#8196ac');
for(const y of [80,89]) box(c,37,y,64,4,2,'#8196ac');
}else if(type==='browser'){
// Enamel browser viewport with a floating aurora-mint globe and compass needle.
c.save();c.translate(58,56);c.rotate(-.07-b*.02);
box(c,-40,-31,82,66,13,'#3e6c8e');
box(c,-41,-34,82,65,13,gradient(c,-41,-34,41,31,['#eefcff','#9ad7ee','#578ebb']));
c.shadowBlur=0;c.shadowOffsetY=0;
for(let i=0;i<3;i++)circle(c,-30+i*7,-24,2.1,['#ff9b8e','#ffd984','#82e8c8'][i]);
box(c,-9,-27,42,6,3,'#ffffffcc');box(c,-6,-25.5,18+Math.sin(t*2.4)*e*4,3,1.5,'#5db5b0');
box(c,-35,-16,70,41,8,gradient(c,-35,-16,35,25,['#1a334d','#264c69']));
box(c,-29,-9,28,13,4,'#7de2c538');
for(let i=0;i<3;i++)box(c,-29,9+i*5,36-i*7,2.6,1.3,'#b6deee55');
c.restore();
const gx=82+s.x*e*2.4,gy=77+b*2.5;
c.save();c.translate(gx,gy);
circle(c,0,2,25,'#234c6366');
circle(c,0,0,25,gradient(c,-19,-21,20,21,['#fff6d6','#8ce8d3','#3b8d99']));
circle(c,0,0,21.5,gradient(c,-15,-17,16,18,['#bffaee','#3fa9a3','#1d4d6b']));
c.save();c.beginPath();c.arc(0,0,21.5,0,Math.PI*2);c.clip();
line(c,[[-23,0],[23,0]],'#e6fff966',1.5);
line(c,[[0,-23],[0,23]],'#e6fff955',1.4);
for(const k of [-1,1]){
    const rx=Math.max(2,Math.abs(11*Math.cos(t*1.4*e+(k>0?0:1.1))));
    c.beginPath();c.ellipse(0,0,rx,21.5,0,0,Math.PI*2);
    c.strokeStyle='#eafff970';c.lineWidth=1.5;c.stroke();
}
c.beginPath();c.arc(0,-27,22,.45,Math.PI-.45);c.strokeStyle='#e6fff955';c.lineWidth=1.3;c.stroke();
c.beginPath();c.arc(0,27,22,Math.PI+.45,Math.PI*2-.45);c.strokeStyle='#e6fff955';c.lineWidth=1.3;c.stroke();
c.restore();
c.save();c.rotate(-.68+Math.sin(t*2.6)*e*.2+s.x*e*.14);
c.beginPath();c.moveTo(0,-15);c.lineTo(4.2,0);c.lineTo(-4.2,0);c.closePath();c.fillStyle='#ff9a85';c.fill();
c.beginPath();c.moveTo(0,15);c.lineTo(4.2,0);c.lineTo(-4.2,0);c.closePath();c.fillStyle='#effcff';c.fill();
circle(c,0,0,3.2,'#fff3c9');circle(c,0,0,1.4,'#3c7682');
c.restore();
c.beginPath();c.arc(0,0,17.5,-2.7,-1.55);c.strokeStyle='#ffffffaa';c.lineWidth=2;c.stroke();
c.restore();
}else if(type==='mijia'){
// Ceramic smart home: beveled teal roof and a warm window.
box(c,30,53,68,49,10,'#578b89');
box(c,28,50,68,48,10,gradient(c,28,50,96,98,['#fff9e6','#d4e4d8','#94b7b0']));
box(c,81,28,12,24,4,gradient(c,81,28,93,52,['#a5e3db','#4d8d89']));
c.shadowBlur=0;c.shadowOffsetY=0;
const face=(points,fill)=>{
    c.beginPath();c.moveTo(...points[0]);
    for(const point of points.slice(1))c.lineTo(...point);
    c.closePath();c.fillStyle=fill;c.fill();
};
// Bring the gable up to the ridge; a solid roof must not show wallpaper through it.
face([[28,57],[56,29],[88,57]],gradient(c,48,30,58,58,['#ccdcd0','#f3f3df']));
face([[21,55],[55,23],[70,21],[105,52],[105,56],[87,60],[55,32],[23,59]],'#598d83');
face([[21,55],[55,23],[56,28],[24,57]],'#96d5bc');
face([[55,23],[70,21],[105,52],[87,56]],gradient(c,64,22,85,56,['#b7e8cc','#80c7ae','#67af9d']));
box(c,69,69,17,29,5,gradient(c,69,69,86,98,['#689e99','#386b69']));
circle(c,81,84,1.6,'#e5d7ab');
const glow=(Math.sin(t*3)*.5+.5)*e;
if(glow>0){
    c.globalAlpha=glow*.42;
    box(c,34,62,31,33,11,'#ffbd55');
    c.globalAlpha=1;
}
box(c,38,66,23,25,5,'#a77c58');
box(c,40,68,19,21,3,gradient(c,40,68,59,89,['#fff5bb','#eeaa56']));
line(c,[[49.5,69],[49.5,88]],'#b9824b',1.5);
line(c,[[41,78],[58,78]],'#b9824b',1.5);
}else if(type==='game'){
// Mint arcade controller: floating shell, responsive stick and softly pulsing buttons.
c.save();c.translate(64,66);c.rotate(-.08+b*.025);
box(c,-40,-21,80,43,18,gradient(c,-40,-21,40,22,['#c6fae8','#61a99c']));
box(c,-39,5,24,29,10,'#72b7a5');box(c,15,5,24,29,10,'#72b7a5');
c.shadowBlur=0;
box(c,-36,-17,72,34,15,gradient(c,-36,-17,36,17,['#e4fff0','#92d4bd']));
const sx=-22+s.x*e*2,sy=-1+s.y*e*2;
box(c,sx-4,sy-11,8,22,2,'#294d55');box(c,sx-11,sy-4,22,8,2,'#294d55');
circle(c,18,-6,5,'#ec8fa9');circle(c,28,3,5,'#e9c97d');
circle(c,18,-6,2+Math.sin(t*4)*e*.5,'#ffe3eb');
circle(c,28,3,2+Math.cos(t*4)*e*.5,'#fff3c5');
box(c,-5,4,10,3,1.5,'#518b81');circle(c,0,-6,2.5,'#55b8ac');
c.restore();
line(c,[[58,40],[58,30],[70,30]],'#96daca',3);
circle(c,76,28,3,'#edbbdd');
}else if(type==='plugin'||type==='widgets'){
const colors=type==='plugin'?['#b5a0f3','#89d9db','#eeb4d2','#f0d099']:['#99c8fa','#cab2f1','#9fe0c3','#ffd2ab'];
for(let i=0;i<4;i++){const x=29+(i%2)*38,y=28+Math.floor(i/2)*39+(i===3?b*2:0);box(c,x,y,33,33,9,gradient(c,x,y,x+33,y+33,[colors[i],'#817caf']));c.shadowBlur=0;if(type==='plugin'){circle(c,x+16,y,5,colors[i]);circle(c,x+33,y+16,5,colors[i])}else{box(c,x+8,y+9,17,3,1,'#ffffffa0');box(c,x+8,y+16,11,3,1,'#ffffff70')}}
}
c.restore();
}

return { paintLaunchpadIcon: paint };
});
