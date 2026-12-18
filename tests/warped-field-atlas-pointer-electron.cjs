'use strict';
// node_modules/electron/dist/electron tests/warped-field-atlas-pointer-electron.cjs
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-pointer-')));

async function exercise() {
    window.__warpedFieldAtlas?.dispose();
    const { mountAtlas } = await import('./atlas-app.js');
    const host = document.createElement('div');
    host.style.height = '100vh';
    document.body.replaceChildren(host);
    const failures = [];
    window.addEventListener('error', event => failures.push(event.message));
    const check = (ok, name) => { if (!ok) failures.push(name); };
    const ids = Array.from({ length: 40 }, (_, i) => i + 1);
    const atlas = mountAtlas(host, { async get(route) {
        if (route === '/status') return { fields: { chunk: { available: true } } };
        if (route.includes('/node/')) {
            const id = Number(route.split('?')[0].split('/').pop());
            // 详情没有 navigation 时，仍应显示正文和候选项。
            return { kind: 'chunk', id, index: id - 1, inField: true, radius: 0.45, group: 0,
                diary: '测试', path: '合成.txt', text: `片段 ${id}`, tags: [] };
        }
        return { ids, count: ids.length, labels: ids.map(id => `片段 ${id}`), flags: ids.map(() => 0),
            angle: ids.map(() => Math.PI / 2), radius: ids.map(() => 0.45), radiusRange: [0.35, 0.65],
            group: ids.map(() => 0), groups: [{ start: 0.02, end: 3, label: '春', count: ids.length }], outside: [],
            snapshot: { degree: 8, dimension: 16, current: true }, distanceCheck: { ok: true, identical: 1 } };
    } });
    const settle = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await settle();
    const view = atlas.inspect;
    const base = host.querySelector('.wa-stage canvas:not(.wa-hover-layer):not(.wa-mini)');
    const mini = host.querySelector('.wa-mini');
    // 合成指针不在 Chromium 的活动指针表里；只替代捕获，事件直接派到目标画布。
    for (const target of [base, mini]) {
        const held = new Set();
        target.setPointerCapture = id => held.add(id);
        target.hasPointerCapture = id => held.has(id);
        target.releasePointerCapture = id => held.delete(id);
    }
    function send(target, type, x, y, buttons = 0, pointerId = 1, shiftKey = false) {
        const rect = target.getBoundingClientRect();
        const EventType = type === 'wheel' ? WheelEvent : PointerEvent;
        target.dispatchEvent(new EventType(type, { clientX: rect.left + x, clientY: rect.top + y,
            buttons, pointerId, shiftKey, deltaY: -600, cancelable: true }));
    }
    const click = (x, y) => {
        send(base, 'pointerdown', x, y, 1);
        send(base, 'pointerup', x, y);
    };
    await document.fonts.ready;
    await settle();
    function rim(offset) {
        const cam = view().camera;
        const radius = 0.68 * cam.scale + offset;
        return [cam.x + Math.sin(0.8) * radius, cam.y - Math.cos(0.8) * radius];
    }
    send(base, 'pointermove', ...rim(18));
    await settle();
    check(view().hoverGroup === 0, '外弧进入');
    send(base, 'pointermove', ...rim(28));
    await settle();
    check(view().hoverGroup === 0, '外弧悬停保持');
    click(...rim(28));
    check(view().focus === null, '点击不能沿用悬停容差');
    click(...rim(18));
    check(view().focus === 0, '外弧点击');
    await new Promise(resolve => setTimeout(resolve, 300));
    await settle();
    const { x, y } = view().sample;
    send(base, 'pointermove', x, y);
    await settle();
    check(view().hover === 0, '同距悬停');
    click(x, y);
    await settle();
    const rows = host.querySelectorAll('.wa-list button[aria-pressed]');
    check(view().nearby === 40 && rows.length === 12 && view().selected?.index === 0, '总数与候选上限');
    rows[1]?.click();
    await settle();
    check(view().selected?.index === 1 && view().hover === null, '改选清掉旧预览');
    send(base, 'wheel', x, y);
    await settle();
    check(view().mini, '放大显示缩略图');
    send(base, 'pointerdown', 40, 40, 1, 1, true);
    send(base, 'pointermove', 160, 120, 1);
    const scale = view().camera.scale;
    for (const target of [base, mini]) send(target, 'wheel', 60, 60);
    check(view().camera.scale === scale, '框选期间锁定滚轮');
    send(base, 'pointercancel', 0, 0, 0, 2);
    check(!host.querySelector('.wa-zoom-box').hidden, '其他指针不能取消框选');
    send(base, 'pointercancel', 0, 0);
    for (const stop of ['blur', 'lostpointercapture', 'pointercancel', 'pointermove']) {
        send(mini, 'pointerdown', 86, 86, 1);
        const before = view().camera.x;
        send(mini, 'pointermove', 110, 86, 1, 2);
        check(view().camera.x === before, `其他指针不能移动缩略图: ${stop}`);
        if (stop === 'blur') window.dispatchEvent(new Event(stop));
        else send(mini, stop, 86, 86);
        send(mini, 'pointermove', 130, 86, 1);
        check(view().camera.x === before && !mini.hasPointerCapture(1), `缩略图收场: ${stop}`);
        send(mini, 'pointerup', 130, 86);
    }
    await settle();
    return failures;
}

app.whenReady().then(async () => {
    const win = new BrowserWindow({ width: 1280, height: 840, show: false, webPreferences: { backgroundThrottling: false } });
    await win.loadFile(path.join(__dirname, '../modules/warpedFieldAtlas/renderer/window.html'));
    const failures = await win.webContents.executeJavaScript(`(${exercise.toString()})()`);
    if (process.env.ATLAS_POINTER_SCREENSHOT) fs.writeFileSync(process.env.ATLAS_POINTER_SCREENSHOT, (await win.capturePage()).toPNG());
    if (failures.length) throw new Error(failures.join('\n'));
    console.log('atlas pointer OK');
    app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
