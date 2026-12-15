import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createOffscreenDomWindow } from '../modules/renderer/offscreenDomWindow.js';

function fixture(count = 1, overrides = {}) {
    const dom = new JSDOM('<main></main>', { pretendToBeVisual: true });
    const root = dom.window.document.querySelector('main');
    const frames = new Map();
    let sequence = 0;
    dom.window.requestAnimationFrame = callback => { frames.set(++sequence, callback); return sequence; };
    dom.window.cancelAnimationFrame = id => frames.delete(id);
    root.getBoundingClientRect = () => ({ top: 0, bottom: 600 });
    const items = Array.from({ length: count }, () => {
        const item = dom.window.document.createElement('article');
        item.className = 'message-item';
        item.innerHTML = '<div class="md-content"><b>original</b></div>';
        item.top = -6000;
        item.getBoundingClientRect = () => ({ top: item.top, bottom: item.top + 500, height: 500 });
        item.firstChild.getBoundingClientRect = () => ({ height: 400 });
        root.append(item);
        return item;
    });
    const owner = createOffscreenDomWindow({
        canEvict: () => true, evict() {},
        restore: async (item, valid) => { if (valid()) item.firstChild.innerHTML = '<b>restored</b>'; },
        ...overrides,
    });
    owner.initialize(root);
    items.forEach(owner.observe);
    return { dom, root, items, owner, frames, close() { owner.destroy(); dom.window.close(); } };
}
test('bounded cold work removes real children and preserves shell/body dimensions', async () => {
    const f = fixture(8);
    try {
        await f.owner.check();
        assert.equal(f.owner.getStats().cold, 3);
        assert.equal(f.items[0].firstChild.childNodes.length, 0);
        assert.equal(f.items[0].style.height, '500px');
        assert.equal(f.items[0].firstChild.style.height, '400px');
        assert.equal(f.items[3].textContent, 'original');
    } finally { f.close(); }
});
test('warm margin restores on the same shell; middle zone does not thrash', async () => {
    const f = fixture();
    try {
        await f.owner.check();
        const item = f.items[0];
        item.top = -2500;
        await f.owner.check();
        assert.equal(f.owner.getStats().cold, 1);
        item.top = 100;
        await f.owner.check();
        await Promise.resolve();
        assert.equal(item.textContent, 'restored');
        assert.equal(item.style.height, '');
        assert.equal(f.owner.getStats().cold, 0);
    } finally { f.close(); }
});
for (const dispatched of [false, true]) {
    test(`restore anchors at shell release, scroll dispatched: ${dispatched}`, async () => {
        let finish;
        const f = fixture(2, { restore: () => new Promise(resolve => { finish = resolve; }) });
        try {
            const [cold, visible] = f.items;
            visible.top = 80;
            await f.owner.check();
            cold.top = -600;
            visible.getBoundingClientRect = () => {
                const top = 80 - f.root.scrollTop + (cold.style.height ? 0 : 20);
                return { top, bottom: top + 500, height: 500 };
            };
            await f.owner.check();
            f.root.scrollTop = 4;
            if (dispatched) f.root.dispatchEvent(new f.dom.window.Event('scroll'));
            finish();
            await Promise.resolve();
            assert.equal(f.owner.getStats().restored, 1);
            assert.equal(visible.getBoundingClientRect().top, 76);
        } finally { f.close(); }
    });
}
test('unobserve revokes pending restoration before it can write stale DOM', async () => {
    let release;
    const barrier = new Promise(resolve => { release = resolve; });
    const f = fixture(1, { restore: async (item, valid) => {
        await barrier;
        if (valid()) item.firstChild.textContent = 'stale';
    } });
    try {
        await f.owner.check();
        f.items[0].top = 0;
        await f.owner.check();
        f.owner.unobserve(f.items[0]);
        f.items[0].firstChild.textContent = 'edited';
        release();
        await Promise.resolve(); await Promise.resolve();
        assert.equal(f.items[0].textContent, 'edited');
        assert.equal(f.items[0].style.height, '');
    } finally { f.close(); }
});
test('failed restore retains placeholder and can retry', async () => {
    let attempts = 0;
    const f = fixture(1, { restore: async item => {
        if (++attempts === 1) throw new Error('controlled');
        item.firstChild.textContent = 'retried';
    } });
    try {
        await f.owner.check();
        f.items[0].top = 0;
        await f.owner.check();
        await Promise.resolve();
        assert.equal(f.owner.getStats().cold, 1);
        await f.owner.restoreAll();
        assert.equal(f.items[0].textContent, 'retried');
        assert.equal(f.owner.getStats().cold, 0);
    } finally { f.close(); }
});
test('protected candidates are not measured/evicted and owners cannot capture other roots', async () => {
    const f = fixture(1, { canEvict: () => false });
    try {
        await f.owner.check();
        assert.equal(f.items[0].textContent, 'original');
        const other = f.dom.window.document.createElement('article');
        f.dom.window.document.body.append(other);
        f.owner.observe(other);
        assert.equal(f.owner.getStats().tracked, 1);
    } finally { f.close(); }
});
test('stream/edit class changes release cold dimensions and destroy cancels frames', async () => {
    const f = fixture();
    try {
        await f.owner.check();
        f.items[0].classList.add('streaming');
        await Promise.resolve();
        assert.equal(f.items[0].style.height, '');
        assert.equal(f.owner.getStats().tracked, 0);
        f.owner.destroy();
        assert.equal(f.frames.size, 0);
    } finally { f.close(); }
});
test('layout invalidation restores rather than using stale tombstone height', async () => {
    const f = fixture();
    try {
        await f.owner.check();
        f.owner.invalidateLayout();
        await Promise.resolve(); await Promise.resolve();
        assert.equal(f.items[0].textContent, 'restored');
        assert.equal(f.items[0].style.height, '');
    } finally { f.close(); }
});

test('setEvictionDeferred pauses far eviction while keeping near wake active, and supports custom evictBatchSize + onEvicted', async () => {
    const evictedSizes = [];
    const f = fixture(10, {
        evictBatchSize: 6,
        onEvicted: (_item, dims) => evictedSizes.push(dims.shellHeight),
    });
    try {
        // Evict one item first, then bring it near while eviction is deferred.
        f.owner.setEvictionDeferred(true);
        await f.owner.check();
        assert.equal(f.owner.getStats().cold, 0, 'deferred mode must hold off far evictions');

        f.owner.setEvictionDeferred(false);
        await f.owner.check();
        assert.equal(f.owner.getStats().cold, 6, 'custom evictBatchSize must evict 6 items in one pass');
        assert.equal(evictedSizes.length, 6);

        // With eviction deferred again, moving a cold item near still wakes it cleanly.
        f.owner.setEvictionDeferred(true);
        f.items[0].top = 100;
        await f.owner.check();
        await Promise.resolve();
        assert.equal(f.owner.getStats().cold, 5);
        assert.equal(f.items[0].textContent, 'restored');
    } finally { f.close(); }
});

test('known-dimension items evict without forcing contentVisibility layout measurements', async () => {
    const f = fixture(5);
    try {
        Object.defineProperty(f.root, 'clientWidth', { value: 900, configurable: true });
        let forcedMeasReads = 0;
        for (const item of f.items) {
            item.dataset.vcpKnownShellHeight = '1234';
            item.dataset.vcpKnownContentHeight = '1100';
            item.dataset.vcpKnownWidth = '900';
            const content = item.firstChild;
            content.getBoundingClientRect = () => {
                forcedMeasReads++;
                return { height: 400 };
            };
        }
        await f.owner.check();
        assert.equal(f.owner.getStats().cold, 5);
        assert.equal(forcedMeasReads, 0, 'evicting known-dimension items must not force content layout reads');
        assert.equal(f.items[0].style.height, '1234px');
        assert.equal(f.items[0].style.contentVisibility, '');
    } finally { f.close(); }
});

test('observeCold registers pre-measured cold shell and wakes cleanly when scrolled near', async () => {
    const f = fixture(1);
    try {
        Object.defineProperty(f.root, 'clientWidth', { value: 900, configurable: true });
        const item = f.items[0];
        f.owner.unobserve(item);
        const content = item.firstChild;
        content.replaceChildren();
        const mounted = f.owner.observeCold(item, {
            shellHeight: 888,
            contentHeight: 800,
            content,
            rootWidth: 900,
        });
        assert.equal(mounted, true);
        assert.equal(f.owner.getStats().cold, 1);
        assert.equal(item.dataset.vcpDomEvicted, 'true');
        assert.equal(item.style.height, '888px');
        assert.equal(content.style.height, '800px');

        item.top = 120;
        await f.owner.check();
        await Promise.resolve();
        assert.equal(f.owner.getStats().cold, 0);
        assert.equal(item.dataset.vcpDomEvicted, undefined);
        assert.equal(item.style.height, '');
        assert.equal(item.textContent, 'restored');
    } finally { f.close(); }
});

test('wakeHeightBudget limits heavy cold shells to one per pass while batching small shells normally', async () => {
    const f = fixture(4, { batchSize: 3, wakeHeightBudget: 2400 });
    try {
        for (const item of f.items) item.top = -8000;
        f.items[0].getBoundingClientRect = () => ({ top: f.items[0].top, bottom: f.items[0].top + 3000, height: 3000 });
        f.items[1].getBoundingClientRect = () => ({ top: f.items[1].top, bottom: f.items[1].top + 3000, height: 3000 });
        f.items[2].getBoundingClientRect = () => ({ top: f.items[2].top, bottom: f.items[2].top + 400, height: 400 });
        f.items[3].getBoundingClientRect = () => ({ top: f.items[3].top, bottom: f.items[3].top + 400, height: 400 });

        // Evict all 4 items first
        await f.owner.check();
        await f.owner.check();
        assert.equal(f.owner.getStats().cold, 4);

        // Move both massive shells (>2400px) near viewport
        f.items[0].top = 100;
        f.items[1].top = 120;
        await f.owner.check();
        await Promise.resolve();
        assert.equal(f.owner.getStats().restored, 1, 'only 1 massive cold shell should wake per frame');
        assert.equal(f.owner.getStats().cold, 3);

        await f.owner.check();
        await Promise.resolve();
        assert.equal(f.owner.getStats().restored, 2, 'second massive cold shell wakes on next pass');

        // Remaining two lightweight items (400px each) fit together within wakeHeightBudget
        f.items[2].top = 140;
        f.items[3].top = 160;
        await f.owner.check();
        await Promise.resolve();
        assert.equal(f.owner.getStats().restored, 4, 'both lightweight items wake in one pass');
    } finally { f.close(); }
});

test('canEvict runs across the entire measure batch before any contentVisibility write', async () => {
    let mutatedBeforeCheck = false;
    const f = fixture(4, {
        evictBatchSize: 4,
        canEvict: (item, ctx) => {
            if (f.items.some(node => node.style.contentVisibility === 'visible')) {
                mutatedBeforeCheck = true;
            }
            assert.ok(ctx && 'selection' in ctx && 'activeElement' in ctx);
            return Boolean(item);
        },
    });
    try {
        await f.owner.check();
        assert.equal(mutatedBeforeCheck, false, 'no item may mutate contentVisibility before all canEvict checks finish');
        assert.equal(f.owner.getStats().cold, 4);
    } finally { f.close(); }
});

for (const known of [false, true]) {
    test(`protected prefix permits tail eviction and rAF settles (known=${known})`, () => {
        const f = fixture(known ? 65 : 13, { evictBatchSize: 12, canEvict: item => item === f.items.at(-1) });
        try {
            Object.defineProperty(f.root, 'clientWidth', { value: 900 });
            if (known) for (const item of f.items) Object.assign(item.dataset, {
                vcpKnownWidth: '900', vcpKnownContentHeight: '400', vcpKnownShellHeight: '500',
            });
            for (let n = 0; n < 4 && f.frames.size; n++) {
                const [id, tick] = f.frames.entries().next().value;
                f.frames.delete(id);
                tick();
            }
            assert.equal(f.items.at(-1).dataset.vcpDomEvicted, 'true');
            assert.equal(f.frames.size, 0);
        } finally { f.close(); }
    });
}

test('visible shells wake before distant previews and far measurement waits for a later pass', async () => {
    const f = fixture(3, { batchSize: 1, evictBatchSize: 2 });
    try {
        await f.owner.check();
        const [preview, visible, far] = f.items;
        preview.top = -1200;
        visible.top = 30;
        await f.owner.check();
        assert.equal(visible.firstChild.textContent, 'restored');
        assert.equal(preview.firstChild.textContent, '');
        assert.equal(far.firstChild.textContent, 'original');
        await f.owner.check();
        assert.equal(preview.firstChild.textContent, 'restored');
        assert.equal(far.firstChild.textContent, 'original');
        await f.owner.check();
        assert.equal(far.firstChild.textContent, '');
    } finally { f.close(); }
});

test('2x zoom compensates a half-CSS-pixel shift on restore', async () => {
    const f = fixture(2);
    try {
        f.dom.window.devicePixelRatio = 2;
        const [cold, visible] = f.items;
        visible.top = 80;
        await f.owner.check();
        cold.top = -600;
        visible.getBoundingClientRect = () => ({ top: 80 + (cold.style.height ? 0 : 0.5), bottom: 580 });
        await f.owner.check();
        await Promise.resolve();
        assert.equal(f.root.scrollTop, 0.5);
    } finally { f.close(); }
});

test('scroll delays distant measurements without blocking near restores', async () => {
    const f = fixture(2, { evictBatchSize: 1 });
    try {
        const win = f.dom.window;
        const timers = new Set();
        win.setTimeout = fn => { timers.add(fn); return fn; };
        win.clearTimeout = fn => timers.delete(fn);
        await f.owner.check();
        f.items[0].top = 0;
        const scroll = () => f.root.dispatchEvent(new win.Event('scroll'));
        scroll(); scroll();
        await f.owner.check();
        assert.equal(f.owner.getStats().restored, 1);
        assert.equal(f.owner.getStats().cold, 0);
        assert.equal(timers.size, 1);
        for (const [id, run] of [...f.frames]) {
            f.frames.delete(id);
            run();
        }
        const [resume] = timers;
        timers.delete(resume);
        resume();
        assert.equal(f.frames.size, 1);
        await f.owner.check();
        assert.equal(f.owner.getStats().cold, 1);
        scroll();
        f.owner.destroy();
        assert.equal(timers.size, 0);
    } finally { f.close(); }
});
test('fast scrolling restores cold shells ahead of the viewport by scroll speed', async () => {
    for (const fast of [false, true]) {
        const f = fixture(1);
        try {
            const win = f.dom.window;
            let now = 1000;
            win.performance.now = () => now;
            win.setTimeout = () => 0;
            win.clearTimeout = () => {};
            const [item] = f.items;
            await f.owner.check();
            assert.equal(f.owner.getStats().cold, 1);
            // Outside the 1500px warm margin, above the viewport.
            item.top = -3000;
            f.root.scrollTop = 20000;
            f.root.dispatchEvent(new win.Event('scroll'));
            now += 16;
            f.root.scrollTop = fast ? 19000 : 19990;
            f.root.dispatchEvent(new win.Event('scroll'));
            await f.owner.check();
            await Promise.resolve();
            assert.equal(item.textContent, fast ? 'restored' : '', `fast=${fast}`);
        } finally { f.close(); }
    }
});
