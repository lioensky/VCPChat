import test from 'node:test';
import assert from 'node:assert/strict';
import { mountTerminalPixelScroll } from '../modules/ui-system/side-pane/terminalPixelScroll.js';

function fixture(scale = 1, rows = 40, cssHeight = 720) {
    const viewport = Object.assign(new EventTarget(), { scrollTop: 0, scrollHeight: 54000 + cssHeight, clientHeight: cssHeight });
    const style = { height: `${cssHeight}px` };
    const screen = { style, ownerDocument: { defaultView: { devicePixelRatio: scale } } };
    const active = { type: 'normal', baseY: 3000, viewportY: 0 };
    const events = new Set();
    function subscribe(fn) {
        events.add(fn);
        return { dispose: () => events.delete(fn) };
    }
    const dispose = mountTerminalPixelScroll({ rows, buffer: { active, onBufferChange: subscribe }, onResize: subscribe,
        element: { querySelector: selector => selector === '.xterm-screen' ? screen : viewport } });
    function move(top, row) {
        viewport.scrollTop = top;
        active.viewportY = row;
        viewport.dispatchEvent(new Event('scroll'));
        assert.equal(viewport.scrollTop, top);
        return style.translate;
    }
    return { move, active, style, dispose, events };
}

test('the screen advances a pixel across an xterm row change without snapping back', () => {
    const { move, style } = fixture();
    assert.equal(move(188, 10), '0 -8px');
    assert.equal(style.clipPath, 'inset(17px 0 1px)');
    assert.equal(move(189, 11), '0 9px');
    assert.equal(move(190, 11), '0 8px');
    assert.equal(move(188, 10), '0 -8px');
    assert.equal(move(0, 0), '');
    assert.equal(move(54000, 3000), '');
    assert.equal(style.clipPath, '');
});

test('125% scaling reconstructs 22 device pixels from a rounded 37-row canvas', () => {
    const { move } = fixture(1.25, 37, 651);
    assert.equal(move(44003, 2500), '0 -3px');
});

test('alternate buffer, stale geometry, tiny windows and cleanup leave no offset', () => {
    const { active, move, dispose, events, style } = fixture();
    move(188, 10);
    for (const reset of events) reset();
    assert.equal(style.translate, '');
    assert.equal(move(188, 90), '');
    active.type = 'alternate';
    assert.equal(move(188, 10), '');
    active.type = 'normal';
    move(188, 10);
    dispose();
    assert.equal(events.size, 0);
    assert.equal(move(188, 10), '');
    assert.equal(fixture(1, 1, 18).move(188, 10), '');
});

function wheelFixture(hz) {
    const element = new EventTarget();
    const viewport = Object.assign(new EventTarget(), { scrollTop: 1800, scrollHeight: 6120, clientHeight: 720 });
    const frames = new Map();
    let id = 0, time = 0;
    const view = {
        performance: { now: () => time },
        requestAnimationFrame(fn) { frames.set(++id, fn); return id; },
        cancelAnimationFrame(key) { frames.delete(key); }
    };
    const screen = Object.assign(new EventTarget(), { style: { height: '720px' }, ownerDocument: { defaultView: view } });
    let resize;
    element.querySelector = s => s === '.xterm-screen' ? screen : viewport;
    const active = { type: 'normal', baseY: 300, viewportY: 100 };
    const modes = { mouseTrackingMode: 'none' };
    let drawn = active.viewportY;
    const subscribe = () => ({ dispose() {} });
    const dispose = mountTerminalPixelScroll({ element, rows: 40, modes, options: { scrollSensitivity: 1 },
        buffer: { active, onBufferChange: subscribe }, onResize(fn) { resize = fn; return subscribe(); },
        scrollToLine(row) { active.viewportY = row; },
        onRender(fn) {
            this.scrollToLine = row => {
                active.viewportY = row;
                view.requestAnimationFrame(() => { drawn = active.viewportY; fn(); });
            };
            return subscribe();
        }
    });
    // notch：鼠标滚轮一格（wheelDeltaY 是 120 的倍数）；默认是触控板的像素输入。
    const wheel = (deltaY, deltaMode = 0, notch = false) => element.dispatchEvent(Object.assign(new Event('wheel', { cancelable: true }),
        { deltaY, deltaMode, wheelDeltaY: notch ? -Math.sign(deltaY) * 120 : -deltaY * 1.2 + 0.3 }));
    function tick() {
        time += hz ? 1000 / hz : 16;
        for (const [key, fn] of [...frames]) { frames.delete(key); fn(time); }
        viewport.scrollTop = active.viewportY * 18;
        viewport.dispatchEvent(new Event('scroll'));
    }
    const position = () => active.viewportY * 18 - (parseFloat(screen.style.translate.split(' ')[1]) || 0);
    const painted = () => position() + (drawn - active.viewportY) * 18;
    return { active, screen, modes, wheel, tick, position, painted, frames, resize, dispose };
}

for (const hz of [60, 120]) {
    test(`touchpad pixels at ${hz} Hz move every frame, never overshoot and settle exactly`, () => {
        const { wheel, tick, painted, frames, dispose } = wheelFixture(hz);
        let target = painted(), last = painted();
        for (const delta of [120, 120, 64, 32, 16, 8, 4, 2, 1, 0.5]) {
            wheel(-delta);
            target -= delta;
            tick(); tick();
            assert.ok(painted() < last && painted() >= target, `moved ${last} -> ${painted()}, target ${target}`);
            last = painted();
        }
        for (let i = 0; i < hz * 0.3; i++) tick();
        assert.ok(Math.abs(painted() - target) < 1e-6);
        assert.equal(frames.size, 0);
        dispose();
    });

    test(`a wheel notch at ${hz} Hz glides the full distance within 200 ms`, () => {
        const { wheel, tick, painted, frames, dispose } = wheelFixture(hz);
        wheel(-100, 0, true);
        tick(); tick();
        const early = 1800 - painted();
        assert.ok(early > 10 && early < 100, `partial first step, got ${early}`);
        for (let i = 0; i < hz * 0.2; i++) tick();
        tick();
        assert.equal(painted(), 1700);
        assert.equal(frames.size, 0);
        dispose();
    });
}

test('consecutive notches add up; a reversal drops pending travel', () => {
    const { wheel, tick, painted, dispose } = wheelFixture(120);
    for (let i = 0; i < 5; i++) { wheel(-100, 0, true); tick(); }
    for (let i = 0; i < 40; i++) tick();
    assert.equal(painted(), 1300);
    wheel(-100, 0, true); tick(); tick();
    const turn = painted();
    wheel(4);
    for (let i = 0; i < 10; i++) tick();
    // 已经算好、下一帧才画出来的那一步保留，之后只走反向的 4 像素。
    assert.ok(painted() > turn - 30 && painted() < turn + 4.000001, `turn ${turn} end ${painted()}`);
    const settled = painted();
    for (let i = 0; i < 10; i++) tick();
    assert.equal(painted(), settled);
    dispose();
});

test('wheel target survives output and eviction, then follows only on explicit return', () => {
    const { active, screen, modes, wheel, tick, position, frames, dispose } = wheelFixture();
    wheel(-35); wheel(-35);
    tick();
    for (let i = 0; i < 20; i++) { active.viewportY--; tick(); }
    assert.equal(position(), 1800 - 70 - 20 * 18);
    wheel(10, 2);
    for (let i = 0; i < 40; i++) { if (i < 5) active.baseY++; tick(); }
    assert.equal(active.viewportY, active.baseY);
    assert.equal(screen.style.translate, '');
    const bottom = active.baseY * 18;
    wheel(-6);
    assert.equal(active.viewportY, active.baseY - 1, 'detach before the next write');
    active.baseY++;
    for (let i = 0; i < 12; i++) tick();
    assert.equal(position(), bottom - 6);
    wheel(24);
    for (let i = 0; i < 20; i++) tick();
    assert.equal(active.viewportY, active.baseY);
    assert.equal(screen.style.translate, '');
    modes.mouseTrackingMode = 'drag';
    assert.equal(wheel(-70), true);
    assert.equal(frames.size, 0);
    dispose();
});

for (const sign of [-1, 1]) {
    test(`slow fractional motion across rows stays continuous (${sign})`, () => {
        const { wheel, tick, painted, screen, dispose } = wheelFixture(120);
        for (let i = 0; i < 48; i++) {
            wheel(sign * 0.4);
            tick();
            assert.ok(Math.abs(painted() - (1800 + sign * i * 0.4)) < 1e-6);
        }
        tick();
        assert.ok(Math.abs(painted() - (1800 + sign * 19.2)) < 1e-6);
        assert.equal(screen.style.willChange, 'transform');
        dispose();
        assert.notEqual(screen.style.willChange, 'transform');
    });

}

for (const direction of [-1, 1]) {
    test(`inertia at the edge is consumed only until the last paint (${direction})`, () => {
        const f = wheelFixture(120);
        const edge = direction > 0 ? f.active.baseY * 18 : 0;
        f.wheel(direction * 6000);
        for (let i = 0; i < 60; i++) {
            f.tick();
            if (f.active.viewportY * 18 === edge && f.frames.size === 1) break;
        }
        assert.equal(f.active.viewportY * 18, edge);
        assert.notEqual(f.painted(), edge);
        assert.equal(f.wheel(direction * 0.5), false);
        f.tick();
        assert.equal(f.painted(), edge);
        assert.equal(f.wheel(direction * 0.5), true);
        f.dispose();
    });

    test(`press freezes the displayed row and cancels queued travel (${direction})`, () => {
        for (const delay of [0, 1, 2, 5, 8]) {
            const f = wheelFixture(120);
            f.wheel(direction * 100, 0, true);
            for (let i = 0; i < delay; i++) f.tick();
            const before = f.painted();
            assert.equal(f.screen.dispatchEvent(new Event('pointerdown', { cancelable: true })), true);
            for (let i = 0; i < 30; i++) {
                f.tick();
                assert.equal(f.painted(), before);
            }
            f.wheel(-direction * 2);
            for (let i = 0; i < 30; i++) f.tick();
            assert.equal(f.painted(), before - direction * 2);
            f.dispose();
        }
    });
}

test('same-height resize keeps fractional reading position but changed cell height resets', () => {
    const f = wheelFixture(120);
    f.wheel(6.4);
    for (let i = 0; i < 30; i++) f.tick();
    f.resize(); f.tick();
    assert.equal(f.painted(), 1806.4);
    f.screen.style.height = '800px';
    f.resize();
    assert.equal(f.screen.style.translate, '');
    f.dispose();
});
