import test from 'node:test';
import assert from 'node:assert/strict';
import { attachLongPress } from '../modules/renderer/longPressAction.js';

function fakeElement() {
    const listeners = new Map();
    const classes = new Set();
    return {
        classList: { add: c => classes.add(c), remove: c => classes.delete(c), has: c => classes.has(c) },
        addEventListener: (type, handler) => listeners.set(type, handler),
        removeEventListener: type => listeners.delete(type),
        fire(type, event = {}) {
            const e = { button: 0, clientX: 0, clientY: 0, pointerId: 1, defaultPrevented: false,
                preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() {}, ...event };
            listeners.get(type)?.(e);
            return e;
        },
        listeners,
    };
}

function harness({ canStart = () => true } = {}) {
    const element = fakeElement();
    let clock = 0;
    const timers = new Map();
    let nextId = 1;
    const fired = [];
    const press = attachLongPress(element, {
        canStart,
        onLongPress: () => fired.push(clock),
        delay: 500,
        setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: clock + ms }); return id; },
        clearTimer: id => timers.delete(id),
        now: () => clock,
    });
    const advance = ms => {
        clock += ms;
        for (const [id, t] of [...timers]) if (t.at <= clock) { timers.delete(id); t.fn(); }
    };
    return { element, press, fired, advance };
}

test('holding the primary button for the delay fires once and swallows the following click', () => {
    const { element, press, fired, advance } = harness();
    element.fire('pointerdown');
    advance(499);
    assert.deepEqual(fired, []);
    advance(1);
    assert.deepEqual(fired, [500]);
    element.fire('pointerup');
    assert.equal(press.consumeClick(), true, 'the click after a long press is not a send');
    assert.equal(press.consumeClick(), false, 'only that one click');
});

test('a short press is an ordinary click', () => {
    const { element, press, fired, advance } = harness();
    element.fire('pointerdown');
    advance(200);
    element.fire('pointerup');
    advance(1000);
    assert.deepEqual(fired, []);
    assert.equal(press.consumeClick(), false);
});

test('moving away, leaving or a non-primary button cancels', () => {
    const { element, fired, advance } = harness();
    element.fire('pointerdown');
    element.fire('pointermove', { clientX: 30 });
    advance(600);
    element.fire('pointerdown');
    element.fire('pointerleave');
    advance(600);
    element.fire('pointerdown', { button: 2 });
    advance(600);
    assert.deepEqual(fired, []);
});

test('a small wobble while holding still counts', () => {
    const { element, fired, advance } = harness();
    element.fire('pointerdown');
    element.fire('pointermove', { clientX: 4, clientY: 3 });
    advance(500);
    assert.equal(fired.length, 1);
});

test('canStart false (button is Stop) never starts a long press', () => {
    const { element, fired, advance } = harness({ canStart: () => false });
    element.fire('pointerdown');
    advance(600);
    assert.deepEqual(fired, []);
});

test('the touch long-press context menu is swallowed, an ordinary right click is not', () => {
    const { element, advance } = harness();
    assert.equal(element.fire('contextmenu').defaultPrevented, false, 'right click still opens the menu');
    element.fire('pointerdown');
    advance(500);
    assert.equal(element.fire('contextmenu').defaultPrevented, true);
    advance(2000);
    assert.equal(element.fire('contextmenu').defaultPrevented, false);
});

test('dispose removes every listener', () => {
    const { element, press } = harness();
    press.dispose();
    assert.equal(element.listeners.size, 0);
});
