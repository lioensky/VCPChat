'use strict';
(() => {
    // Unlike SurfaceTaskOwner's promise API, legacy widgets cancel numeric handles.
    function createClock(env) {
        const perf = env.performance || Date, st = env.setTimeout.bind(env), ct = env.clearTimeout.bind(env);
        const raf = env.requestAnimationFrame ? env.requestAnimationFrame.bind(env) : (fn => st(() => fn(perf.now()), 16));
        const caf = env.cancelAnimationFrame ? env.cancelAnimationFrame.bind(env) : ct;
        const tasks = new Map(), now = () => perf.now();
        let seq = 0, paused = false, dead = false, stoppedAt = 0, offset = 0, limited = false;
        function disarm(t) {
            ++t.version;
            if (t.handle == null) return;
            if (t.frame && !t.waiting) caf(t.handle); else ct(t.handle);
            t.handle = null;
        }
        function arm(t) {
            if (paused || dead) return;
            const version = ++t.version;
            const fire = stamp => {
                if (dead || paused || version !== t.version || !tasks.has(t.id)) return;
                t.handle = null;
                if (t.repeat) { t.due = now() + t.delay; arm(t); }
                else tasks.delete(t.id);
                t.fn.apply(env, t.frame ? [stamp - offset] : t.args);
            };
            t.waiting = t.frame && limited;
            if (t.waiting) {
                t.handle = st(() => { if (version === t.version && !dead && !paused) { t.waiting = false; t.handle = raf(fire); } }, 60);
            } else t.handle = t.frame ? raf(fire) : st(fire, Math.max(0, t.due - now()));
        }
        function add(frame, repeat, fn, delay, args) {
            if (dead) return 0;
            delay = Math.max(0, Number(delay) || 0);
            const t = {id:++seq, version:0, frame, repeat, fn, delay, args, due:now()+delay};
            tasks.set(t.id,t); arm(t); return t.id;
        }
        function clear(id) { const t = tasks.get(id); if (t) { disarm(t); tasks.delete(id); } }
        return {
            get size() { return tasks.size; }, get dead() { return dead; },
            setTimeout:(fn,d,...args)=>add(false,false,fn,d,args),
            setInterval:(fn,d,...args)=>add(false,true,fn,d,args),
            requestAnimationFrame:fn=>add(true,false,fn,0,[]), clear,
            limit(value) { limited = value; },
            pause(value) {
                if (dead || paused === value) return;
                paused = value;
                if (paused) stoppedAt = now(); else offset += now() - stoppedAt;
                for (const t of tasks.values()) paused ? disarm(t) : arm(t);
            },
            dispose() { dead = true; tasks.forEach(disarm); tasks.clear(); }
        };
    }
    function visibleRatio(box, rects) {
        const valid = ([l,t,r,b]) => r > l && b > t;
        if (!valid(box)) return 1;
        let open = [box];
        for (const [x,y,u,v] of rects) {
            const next = [];
            for (const p of open) {
                const [l,t,r,b] = p, a=Math.max(l,x), c=Math.min(r,u), d=Math.max(t,y), e=Math.min(b,v);
                if (a>=c || d>=e) next.push(p);
                else next.push(...[[l,t,r,d],[l,e,r,b],[l,d,a,e],[c,d,r,e]].filter(valid));
                if (next.length > 64) return 1;
            }
            if (!next.length) return 0;
            open = next;
        }
        const area = ([l,t,r,b]) => (r-l)*(b-t);
        return open.reduce((sum,p)=>sum+area(p),0)/area(box);
    }
    const api = {createClock, visibleRatio, covered:(box,rects)=>visibleRatio(box,rects)===0};
    if (typeof module !== 'undefined') module.exports = api;
    else window.VCPDesktop.residency = api;
})();