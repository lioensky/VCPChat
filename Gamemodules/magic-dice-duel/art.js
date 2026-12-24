import * as T from '../../vendor/three.module.js';

export const themes = ['wooden','blueGreenMetal','rock','diceOfRolling'];
const root = new URL('../../Dicemodules/assets/dice-box/themes/', import.meta.url);
export function geometry(model) {
    const d = model.meshes.find(m => m.name === 'd6');
    const g = new T.BufferGeometry();
    const attr = (a, n) => new T.Float32BufferAttribute(a,n);
    const indices = d.indices.slice();
    for(let i=0;i<indices.length;i+=3) [indices[i],indices[i+1]]=[indices[i+1],indices[i]];
    g.setIndex(indices);
    g.setAttribute('position',attr(d.positions,3));
    g.setAttribute('uv',attr(d.uvs,2));
    g.setAttribute('normal',attr(d.normals,3));
    // Babylon clockwise faces. Rotate 180° around Z to align printed faces with the trajectory basis.
    const k = .5 / Math.max(...d.positions.map(Math.abs));
    g.scale(-k,-k,k);
    return g;
}
export async function loadArt() {
    const loader = new T.TextureLoader();
    const model = await fetch(new URL('wooden/smoothDice.json',root)).then(r=>r.json());
    const materials = await Promise.all(themes.map(async (theme,i)=>{
        const load = file => loader.loadAsync(new URL(`${theme}/${file}`,root).href);
        const [map,normalMap] = await Promise.all([load(i===2?'diffuse-light.png':'diffuse.jpg'),load('normal.png')]);
        map.colorSpace = T.SRGBColorSpace;
        map.anisotropy = 4;
        return new T.MeshStandardMaterial({map,normalMap,normalScale:new T.Vector2(.38,.38),color:i===2?0xb68af4:0xffffff,roughness:i===1?.33:.62,metalness:i===1?.26:.04});
    }));
    return {geometry:geometry(model),materials};
}

// Only visible trophies have GPU objects. Historical batches stay in the game state.
export function createRack(host) {
    const canvas = document.createElement('canvas');
    const renderer = new T.WebGLRenderer({canvas,alpha:true,antialias:true});
    const scene = new T.Scene(), camera = new T.OrthographicCamera(-1,1,1,-1,.1,100);
    camera.position.z = 30;
    const key = new T.DirectionalLight(0xffe6ce,2.1);
    key.position.set(-4,7,8);
    scene.add(key,new T.HemisphereLight(0xffffff,0x99bacc,1.9));
    const slots = [];
    const strip = document.createElement('div');
    strip.className = 'rack';
    const spacer = document.createElement('div');
    strip.append(canvas,spacer);
    let batches = [],apply;
    function paint(){
        const w=strip.clientWidth;
        if(!w || !batches.length)return;
        renderer.setPixelRatio(Math.min(2,devicePixelRatio));
        renderer.setSize(w,54,false);
        camera.left=0;camera.right=w;camera.top=54;camera.bottom=0;camera.updateProjectionMatrix();
        let used=0,x=23-strip.scrollLeft;
        for(const b of batches){
            for(const d of b.dice){
                if(x>=-25 && x<=w+25){
                    if(!slots[used]){const m=new T.Mesh();slots.push(m);scene.add(m)}
                    const m=slots[used++];apply(m,d);m.visible=true;
                    m.scale.setScalar(33);m.position.set(x,27,0);
                    m.rotateOnWorldAxis(new T.Vector3(0,0,1),-.07);
                    m.rotateOnWorldAxis(new T.Vector3(1,0,0),Math.PI/2-.27);
                }
                x+=42;
            }
            x+=15;
        }
        for(let i=used;i<slots.length;i++)slots[i].visible=false;
        renderer.render(scene,camera);
    }
    strip.addEventListener('scroll',paint,{passive:true});
    new ResizeObserver(paint).observe(strip);
    return (pool,style)=>{
        batches=pool;apply=style;
        if(!pool.length)return;
        const count=pool.reduce((n,b)=>n+b.dice.length,0);
        strip.dataset.count=count;
        strip.title=pool.map(b=>b.dice.map(d=>d.face).join(' ')+' → +'+b.damage).join('\n');
        spacer.style.width=(count*42+pool.length*15)+'px';
        host.append(strip);strip.scrollLeft=strip.scrollWidth;paint();
    };
}
