// Coordinates: normalized to the rotated, cropped viewport, top-left origin.
const clamp = value => Math.max(0, Math.min(1, value));
const unit = [1, 0, 0, 1, 0, 0];
const multiply = (a, b) => [a[0]*b[0]+a[2]*b[1], a[1]*b[0]+a[3]*b[1], a[0]*b[2]+a[2]*b[3], a[1]*b[2]+a[3]*b[3], a[0]*b[4]+a[2]*b[5]+a[4], a[1]*b[4]+a[3]*b[5]+a[5]];
const area = box => (box[2]-box[0])*(box[3]-box[1]);
const union = (a, b) => [Math.min(a[0],b[0]), Math.min(a[1],b[1]), Math.max(a[2],b[2]), Math.max(a[3],b[3])];
const overlapX = (a,b) => Math.max(0, Math.min(a[2],b[2])-Math.max(a[0],b[0]));
const overlap = (a,b) => overlapX(a,b)*Math.max(0, Math.min(a[3],b[3])-Math.max(a[1],b[1]));
function mapped(view, m, x0, y0, x1, y1) {
    const xs = [], ys = [];
    for (const x of [x0,x1]) for (const y of [y0,y1]) {
        xs.push((m[0]*x+m[2]*y+m[4])/view.width); ys.push((m[1]*x+m[3]*y+m[5])/view.height);
    }
    return [Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)].map(clamp);
}
function textLines(view, textContent) {
    const items = [];
    for (const item of textContent.items.slice(0, 16000)) {
        if (!item.str?.trim() || !item.transform) continue;
        const m = multiply(view.transform, item.transform);
        const horizontal = Math.hypot(m[0],m[1]) || 1;
        const vertical = Math.hypot(m[2],m[3]) || 1;
        const ascent = textContent.styles?.[item.fontName]?.ascent ?? .8;
        const height = item.height || vertical;
        const box = mapped(view,m,0,(ascent-1)*height/vertical,item.width/horizontal,ascent*height/vertical);
        if (area(box) > 0) items.push({ text:item.str, box, baseline:m[5]/view.height });
    }
    items.sort((a,b)=>a.baseline-b.baseline || a.box[0]-b.box[0]);
    const bands = [];
    for (const item of items) {
        const band = bands.at(-1);
        if (band && Math.abs(item.baseline-band[0].baseline) <= .004) band.push(item);
        else bands.push([item]);
    }
    const lines = [];
    for (const band of bands) {
        let line;
        for (const item of band.sort((a,b)=>a.box[0]-b.box[0])) {
            const gap = line ? item.box[0]-line.box[2] : Infinity;
            if (gap > .035) { line = { type:'text', ...item }; lines.push(line); }
            else { line.text += gap > .002 && !/\s$/.test(line.text) ? ` ${item.text}` : item.text; line.box = union(line.box,item.box); }
        }
    }
    return lines;
}
function graphics(view, ops, ids) {
    const bitmap = [], vector = [], stack = [];
    const imageOps = new Set([ids.paintImageXObject, ids.paintInlineImageXObject, ids.paintJpegXObject].filter(Number.isInteger));
    let m = unit;
    for (let i=0; i<Math.min(ops.fnArray.length, 85000); i++) {
        const fn=ops.fnArray[i], args=ops.argsArray[i];
        if (fn===ids.save || fn===ids.paintFormXObjectBegin) {
            stack.push(m); if (fn===ids.paintFormXObjectBegin && args?.[0]?.length===6) m=multiply(m,args[0]);
        } else if (fn===ids.restore || fn===ids.paintFormXObjectEnd) m=stack.pop() || unit;
        else if (fn===ids.transform && args?.length===6) m=multiply(m,args);
        else if (imageOps.has(fn)) {
            const box=mapped(view,multiply(view.transform,m),0,0,1,1);
            if (area(box)>.004 && area(box)<.9 && bitmap.length<128) bitmap.push(box);
        } else if (fn===ids.constructPath && args?.[2]?.length===4 && vector.length<1800) {
            const box=mapped(view,multiply(view.transform,m),...args[2]);
            if (box.every(Number.isFinite) && box[2]-box[0]>.006 && area(box)<.5) vector.push(box);
        }
    }
    return { bitmap, vector };
}
function inOrder(blocks) {
    const left = blocks.filter(x=>x.box[2] <= .515 && x.box[2]-x.box[0] > .13);
    const right = blocks.filter(x=>x.box[0] >= .485 && x.box[2]-x.box[0] > .13);
    const byY = (a,b)=>a.box[1]-b.box[1] || a.box[0]-b.box[0];
    if (left.length<3 || right.length<3 || !left.some(a=>right.some(b=>Math.abs(a.box[1]-b.box[1])<.04))) return blocks.sort(byY);
    const wide = blocks.filter(x=>x.box[0]<.485 && x.box[2]>.515).sort(byY);
    const remaining = blocks.filter(x=>!(x.box[0]<.485 && x.box[2]>.515));
    let sorted = [], bottom = -1;
    for (const cut of [...wide, null]) {
        const top = cut?.box[1] ?? 2;
        const part = remaining.filter(x=>x.box[1]>=bottom && x.box[1]<top);
        sorted = sorted.concat(part.filter(x=>x.box[0]<.485).sort(byY),part.filter(x=>x.box[0]>=.485).sort(byY));
        if (cut) sorted.push(cut);
        bottom = top;
    }
    return sorted;
}
const caption = /^(?:(fig(?:ure)?\.?|table)\s*\d+[a-z]?\b|([图圖表])\s*[\d一二三四五六七八九十]+)/iu;
export function layoutPdfPage({ viewport, textContent, operatorList, ops, pageNumber }) {
    const lines = textLines(viewport,textContent);
    const text = lines.map(line=>line.text).join(' ').replace(/[^\p{L}\p{N}]/gu,'');
    if (text.length < 25) return { pageNumber, blocks: [{ type:'page-image', box:[0,0,1,1] }, ...inOrder(lines)] };
    const { bitmap,vector } = graphics(viewport, operatorList, ops);
    const regions = [];
    for (const line of lines) {
        const label = line.text.match(caption);
        if (!label) continue;
        const table = /^(table|表)$/i.test(label[1] || label[2]);
        const side = line.box[0]>.48 ? [ .48,0,1,1 ] : line.box[2]<.52 ? [ 0,0,.52,1 ] : [0,0,1,1];
        const edge = table ? line.box[3] : line.box[1];
        const nearby = box => overlapX(box,side) >= (box[2]-box[0])*.78 && (table ? box[1]>=edge-.01 && box[1]-edge<.23 : box[3]<=edge+.01 && edge-box[3]<.22);
        const images = bitmap.filter(nearby);
        const paths = vector.filter(nearby);
        if (!images.length && paths.length < 2) continue;
        let box = [...images,...paths].reduce(union);
        if (area(box)<.006 || area(box)>.45) continue;
        // Include overprinted labels/cells near the graphics; keep their independent text runs too.
        box = [box[0]-.012,box[1]-.009,box[2]+.012,box[3]+.009].map(clamp);
        if (!regions.some(block=>overlap(block.box,box) > area(box)*.7)) regions.push({type:table?'table':'figure',box,caption:line.text,evidence:images.length?'image-caption':'vector-caption'});
    }
    for (const box of bitmap) if (regions.length<24 && !regions.some(block=>overlap(block.box,box) > area(box)*.7)) regions.push({type:'figure',box,evidence:'image'});
    return { pageNumber, blocks: inOrder([...lines,...regions.slice(0,24)]) };
}

export function cropPdfRegion(canvas, box) {
    const [l,t,r,b]=box;
    const x=Math.floor(l*canvas.width), y=Math.floor(t*canvas.height);
    const width=Math.min(canvas.width,Math.ceil(r*canvas.width))-x, height=Math.min(canvas.height,Math.ceil(b*canvas.height))-y;
    if (width<1 || height<1) return null;
    const output=canvas.ownerDocument.createElement('canvas');
    output.width=width; output.height=height;
    output.getContext('2d').drawImage(canvas,x,y,width,height,0,0,width,height);
    return output;
}
