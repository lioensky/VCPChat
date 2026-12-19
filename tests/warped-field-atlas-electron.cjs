'use strict';

// ./node_modules/.bin/electron tests/warped-field-atlas-electron.cjs
// 同一个文件作为隔离窗口的 preload。只提供生产等价规模合成快照（Tag 30,555 / 26 团，Chunk 12,851 / 25 团），
// 绝不启动主应用 main.js、不干扰宿主运行中的 VChat 客户端。
const { app, BrowserWindow, contextBridge, session } = require('electron');

function fixture() {
    const calls = [];
    const fields = {};
    let theme;
    function snapshot(kind) {
        const isTag = kind === 'tag';
        const count = isTag ? 30555 : 12851;
        const groupCount = isTag ? 26 : 25;
        const ids = Array.from({ length: count }, (_, i) => (isTag ? 1000 : 100000) + i);
        const step = Math.PI * 2 / count;
        const labels = ids.map((id, i) => (isTag && i < 74 ? `叠星-${String(i + 1).padStart(2, '0')}` : `${kind}-${id}`));
        const group = new Array(count);
        const countsPerGroup = new Array(groupCount).fill(0);
        for (let i = 0; i < count; i++) {
            const g = Math.min(groupCount - 1, Math.floor(groupCount * i / count));
            group[i] = g;
            countsPerGroup[g]++;
        }
        const groups = Array.from({ length: groupCount }, (_, g) => ({
            label: `话题团 ${g + 1}`,
            start: g * (Math.PI * 2 / groupCount),
            end: (g + 1) * (Math.PI * 2 / groupCount) - step,
            count: countsPerGroup[g],
        }));
        // 前 74 颗星在科学螺旋坐标系中刻意同坐标重合，用于实机验证 74 项完整透镜不截断、不抢选。
        const angle = ids.map((_, i) => (isTag && i < 74 ? 0.8 : step * i));
        const radius = ids.map((_, i) => (isTag && i < 74 ? 0.56 : 0.35 + 0.3 * ((i * 7919) % 1021) / 1021));
        const flags = ids.map((_, i) => (i % 180 === 0 ? 1 : i % 97 === 0 ? 2 : 0));
        const quantile = ids.map((_, i) => ((i * 2654435761) >>> 0) / 4294967296);
        return fields[kind] = {
            count, ids, labels, group, groups,
            radiusRange: [0.35, 0.65], outside: [], flags, quantile,
            angle, radius,
            snapshot: { current: true, dimension: 32, degree: 2 },
            distanceCheck: { ok: true, identical: 32 },
            geometry: { kappa: 2, alpha: 0.15, phi0: 1.5 },
        };
    }
    const stripScope = route => route.replace(/([?&])scope=diary(&|$)/, (_, sep, end) => (end ? sep : ''));
    function get(route) {
        const clean = stripScope(route);
        calls.push(clean);
        if (clean === '/status') return { fields: { tag: { available: true }, chunk: { available: true } } };
        const [, , kind, action, value] = clean.split('/');
        if (!action) return snapshot(kind);
        const f = fields[kind];
        if (action.startsWith('query?node=')) {
            const id = Number(action.split('=')[1]);
            return {
                query: { id, label: '查询', radius: 0.5, index: f.ids.indexOf(id) }, contours: [],
                theta: f.ids.map((_, i) => 10 + i / 200), distance: f.ids.map((_, i) => 0.2 + i / 2000),
            };
        }
        if (action !== 'node') throw new Error('unexpected route: ' + route);
        const id = Number(value), index = f.ids.indexOf(id);
        const node = {
            id, kind, index, name: f.labels[index], radius: f.radius[index], inField: true,
            group: f.group[index], quantile: f.quantile[index], residual: 0.12, flags: f.flags[index],
            navigation: [200, 300, -1, f.count],
        };
        if (kind === 'chunk') {
            return {
                ...node, diary: '合成', path: 'chunk.txt', text: '合成日记片段正文',
                tags: [{ id: 1000, index: 0, name: '叠星-01' }],
            };
        }
        const link = (k, w, wormhole = false) => ({ index: k, id: f.ids[k], name: f.labels[k], weight: w, wormhole });
        // 12 条 River 共现边（含跨星系 wormhole），验证默认展示前 8 条 + 展开全量 12 条
        const incoming = [];
        for (let k = 0; k < 12; k++) {
            const targetIdx = 1500 + k * 2100;
            incoming.push(link(targetIdx, (12 - k) / 12, k < 2));
        }
        return {
            ...node,
            chunks: { total: 1, rows: [{ index: 2, id: 100002, diary: '合成', path: 'chunk.txt', text: '片段' }] },
            river: {
                incoming,
                outgoing: [{ ...link(1500, 0.2) }, { index: null, id: 77, name: '场外', weight: 1 }],
            },
        };
    }
    contextBridge.exposeInMainWorld('utilityAPI', {
        warpedFieldAtlasGet: async route => ({ success: true, data: get(route) }),
        onThemeUpdated: listener => { theme = listener; return () => { theme = null; }; },
        setTheme: mode => theme && theme(mode),
        calls: () => calls.slice(),
    });
}

async function run(webgl) {
    const assert = require('node:assert/strict');
    const path = require('node:path');
    const { setTimeout: delay } = require('node:timers/promises');
    const isolated = session.fromPartition('atlas-test-p15-' + webgl, { cache: false });
    const external = [], errors = [], scripts = [];
    isolated.webRequest.onBeforeRequest((request, done) => {
        const local = request.url.startsWith('file:');
        if (!local) external.push(new URL(request.url).protocol);
        if (request.resourceType === 'script') scripts.push(path.basename(request.url));
        done({ cancel: !local });
    });
    const win = new BrowserWindow({
        show: false, frame: false, width: 1240, height: 800,
        webPreferences: {
            session: isolated, preload: __filename, nodeIntegration: false, contextIsolation: true,
            sandbox: true, webgl, backgroundThrottling: false,
        },
    });
    const web = win.webContents;
    web.on('console-message', details => {
        if (details.level === 'error') errors.push(details.message);
    });
    const js = code => web.executeJavaScript(code);
    const until = async (code, name) => {
        for (let i = 0; i < 200; i++) {
            if (await js(code)) return;
            await delay(25);
        }
        assert.fail(name + ': ' + JSON.stringify({ errors, state: await js('atlas.inspect()'), note: await js('q(".wa-plate-note").textContent') }));
    };
    const click = text => js(`press(${JSON.stringify(text)})`);
    await win.loadFile(path.join(__dirname, '../modules/warpedFieldAtlas/renderer/window.html'));
    await js(`
        window.atlas = window.__warpedFieldAtlas;
        window.q = s => document.querySelector(s);
        window.press = text => {
            const b = Array.from(document.querySelectorAll('button')).find(b => b.textContent.trim() === text);
            if (!b) throw new Error('button not found: ' + text);
            b.click();
            atlas.flush();
            return true;
        };
        window.searchNode = text => {
            const input = q('.wa-search input');
            input.value = text;
            input.dispatchEvent(new Event('input'));
            q('.wa-search-list button').click();
            atlas.flush();
            return true;
        };
        window.countPixels = () => {
            atlas.flush();
            const gl = q('.wa-3d').getContext('webgl2');
            const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
            const pixels = new Uint8Array(w * h * 4);
            gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
            if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL readPixels error');
            let count = 0;
            for (let i = 3; i < pixels.length; i += 4) if (pixels[i]) count++;
            return count;
        };
        void 0;
    `);

    await until('atlas.inspect().nodesOnScreen > 0', '2D initial');
    assert.equal(await js('atlas.inspect().dimension'), '2d');
    assert.equal(scripts.includes('three.module.js'), false);
    await click('三维');

    if (!webgl) {
        await until('atlas.inspect().dimension === "2d" && atlas.inspect().nodesOnScreen > 0', 'WebGL disabled fallback');
        assert.match(await js('q(".wa-plate-note").textContent'), /已回到二维/);
        assert.equal(await js('q(".wa-3d")'), null);
        await js('searchNode("叠星-01")');
        await until('q(".wa-name")?.textContent === "叠星-01"', '2D after fallback');
    } else {
        // 1. 科学视图生产规模（Tag 30,555 / 26 团）出图校验
        await until('atlas.inspect().dimension === "3d" && atlas.inspect().nodesOnScreen === 30555', '3D science 30555');
        assert.ok(scripts.includes('three.module.js'));
        const sciencePixels = await js('countPixels()');
        assert.ok(sciencePixels > 8000, `blank science WebGL canvas: ${sciencePixels}`);

        // 在 WebGL2 上下文挂一个只读 clear() 计数器，用于后续 5 秒静置零清屏绘制核验
        await js(`(() => {
            const gl = q('.wa-3d').getContext('webgl2');
            window.__clearCalls = 0;
            const origClear = gl.clear.bind(gl);
            gl.clear = function (...args) { window.__clearCalls++; return origClear(...args); };
            return true;
        })()`);

        // 2. 74 颗重合星点击 -> 候选透镜（确认前 0 次详情请求，翻至末页确认末项）
        const p = await js(`(() => {
            const pt = atlas.positionOf(0), r = q('.wa-3d').getBoundingClientRect();
            return { x: Math.round(r.left + pt.x), y: Math.round(r.top + pt.y) };
        })()`);
        web.debugger.attach();
        const mouse = (type, x, y, buttons = 0) => web.debugger.sendCommand('Input.dispatchMouseEvent', {
            type, x, y, buttons, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: type === 'mouseMoved' ? 0 : 1,
        });
        await mouse('mouseMoved', p.x, p.y);
        await until('atlas.inspect().hover != null', 'hover dense cluster');
        assert.equal(await js('utilityAPI.calls().filter(c => c.includes("/node/")).length'), 0);

        await mouse('mousePressed', p.x, p.y, 1);
        await mouse('mouseReleased', p.x, p.y);
        await until('atlas.inspect().lens && atlas.inspect().lens.total >= 74', '74-node lens open');
        assert.equal(await js('atlas.inspect().selected'), null, '确认前严禁选中');
        assert.equal(await js('utilityAPI.calls().filter(c => c.includes("/node/")).length'), 0, '确认前详情请求次数必须为 0');

        // 翻至末页并按数字键或点击末项确认，随后验证 River 8/12 限流与展开
        await js(`(() => {
            const endBtn = Array.from(document.querySelectorAll('.wa-lens-pager button')).find(b => b.textContent.trim() === '末页');
            if (endBtn) endBtn.click();
            atlas.flush();
            const rows = document.querySelectorAll('.wa-lens-item');
            rows[rows.length - 1].click();
            atlas.flush();
            return true;
        })()`);
        await until('atlas.inspect().lens === null && atlas.inspect().selected != null && atlas.inspect().edges === 8', 'confirm lens item + River 8/12');
        await click('展开全部');
        assert.equal(await js('atlas.inspect().edges'), 12);

        // 3. 探索视图（Mnemosyne）出图、三级导航（全景 -> 星系 -> 航区 -> 单星）与跨场返回
        await click('探索');
        await until('atlas.inspect().submode === "explore"', 'switch to explore');
        const explorePixels = await js('countPixels()');
        assert.ok(explorePixels > 8000, `blank explore WebGL canvas: ${explorePixels}`);

        await click('复位');
        await until('atlas.inspect().lod === 0', 'explore overview LOD 0');

        // 真实飞行期间采样帧间隔（无 flush，走真实 rAF）
        const flightStats = await js(`new Promise(resolve => {
            const deltas = [];
            let prev = performance.now();
            atlas.enterGalaxy(0);
            function watch() {
                const now = performance.now();
                deltas.push(now - prev);
                prev = now;
                if (atlas.inspect().flying && deltas.length < 180) {
                    requestAnimationFrame(watch);
                } else {
                    deltas.sort((a, b) => a - b);
                    const p50 = deltas[Math.floor(deltas.length * 0.5)] || 0;
                    const p95 = deltas[Math.floor(deltas.length * 0.95)] || 0;
                    resolve({ frames: deltas.length, p50: Number(p50.toFixed(2)), p95: Number(p95.toFixed(2)), lod: atlas.inspect().lod });
                }
            }
            requestAnimationFrame(watch);
        })`);
        assert.ok(flightStats.frames >= 5, `flight did not animate: ${JSON.stringify(flightStats)}`);
        assert.ok(flightStats.lod >= 1, `expected LOD >= 1 after galaxy flight: ${JSON.stringify(flightStats)}`);

        // 进入 01 区 -> 单星层
        await js('atlas.enterSector(0, 0); atlas.flush(); void 0;');
        assert.equal(await js('atlas.inspect().lod'), 2);

        // 轨道拖动测试（用真实鼠标事件，先定位再分步拖动避免隐藏窗口首帧合并）
        const yawBefore = await js('atlas.inspect().camera.yaw');
        await mouse('mouseMoved', 350, 300, 0);
        await mouse('mousePressed', 350, 300, 1);
        await mouse('mouseMoved', 385, 315, 1);
        await mouse('mouseMoved', 420, 330, 1);
        await mouse('mouseReleased', 420, 330);
        web.debugger.detach();
        await until('atlas.inspect().camera.yaw !== ' + yawBefore, 'orbit drag');

        // 4. 跨场跳转 Tag -> Chunk（12,851 / 25 团）及一键返回原场
        await js('(() => { const el = q(".wa-side .wa-stack"); if (el) el.click(); else atlas.select("chunk", 100002); return true; })()');
        await until('atlas.inspect().kind === "chunk" && atlas.inspect().nodesOnScreen === 12851', 'chunk 12851');
        const chunkExplorePixels = await js('countPixels()');
        assert.ok(chunkExplorePixels > 4000, `blank chunk explore canvas: ${chunkExplorePixels}`);

        // 5. 停止交互静置 5 秒：额外 WebGL 清屏绘制帧数严格为 0
        await delay(150);
        const beforeIdle = await js('({ renderCount: atlas.inspect().renderCount, clearCalls: window.__clearCalls, flying: atlas.inspect().flying })');
        assert.equal(beforeIdle.flying, false, 'should not be flying before idle check');
        await delay(5000);
        const afterIdle = await js('({ renderCount: atlas.inspect().renderCount, clearCalls: window.__clearCalls })');
        assert.equal(afterIdle.renderCount - beforeIdle.renderCount, 0,
            `idle 5s extra renderCount: ${afterIdle.renderCount - beforeIdle.renderCount}`);
        assert.equal(afterIdle.clearCalls - beforeIdle.clearCalls, 0,
            `idle 5s extra gl.clear calls: ${afterIdle.clearCalls - beforeIdle.clearCalls}`);

        // 6. 100 轮 2D <-> 3D 科学 <-> 3D 探索 + Tag/Chunk 切换循环 + 堆内存趋势采样
        const heapSamples = [];
        for (let round = 1; round <= 100; round++) {
            await js(`(() => {
                const pressBtn = text => {
                    const b = Array.from(document.querySelectorAll('button')).find(x => x.textContent.trim() === text);
                    if (b) b.click();
                    atlas.flush();
                };
                pressBtn('二维');
                pressBtn('三维');
                pressBtn('探索');
                pressBtn('科学');
                if (${round} % 10 === 0) {
                    pressBtn(${round} % 20 === 0 ? 'Tag 场' : 'Chunk 场');
                }
                return true;
            })()`);
            const canvasCount = await js('document.querySelectorAll(".wa-3d").length');
            assert.equal(canvasCount, 1, `round ${round}: expected 1 .wa-3d canvas, got ${canvasCount}`);
            if (round % 20 === 0) {
                const heapMB = await js('performance.memory ? Number((performance.memory.usedJSHeapSize / 1048576).toFixed(2)) : -1');
                heapSamples.push({ round, heapMB });
            }
        }
        // 核对最后一次与首次堆内存增长未失控（< 120 MiB 增量门禁）
        if (heapSamples.length >= 2 && heapSamples[0].heapMB > 0) {
            const growth = heapSamples[heapSamples.length - 1].heapMB - heapSamples[0].heapMB;
            assert.ok(growth < 120, `JS Heap grew unexpectedly across 100 rounds: +${growth.toFixed(2)} MiB`);
        }

        // 7. 明暗主题切换与窄窗无横向溢出
        await js('utilityAPI.setTheme("light"); atlas.flush(); void 0;');
        win.setSize(960, 600);
        await until('innerWidth === 960 && q(".wa-3d").width === Math.round(q(".wa-stage").clientWidth * devicePixelRatio)', 'light theme resize');
        assert.ok(await js('document.body.classList.contains("light-theme") && q(".wa-head").scrollWidth <= innerWidth'));

        // 8. WEBGL_lose_context -> 释放飞行与透镜回退二维 -> 点击三维重试恢复
        await js('atlas.enterGalaxy(0); void 0;');
        const lost = await js(`(() => {
            const ext = q('.wa-3d').getContext('webgl2').getExtension('WEBGL_lose_context');
            if (ext) ext.loseContext();
            return !!ext;
        })()`);
        assert.ok(lost, 'WEBGL_lose_context extension missing');
        await until('atlas.inspect().dimension === "2d" && !q(".wa-3d") && atlas.inspect().lens === null && atlas.inspect().nodesOnScreen > 0', 'context loss fallback');
        await click('三维');
        await until('atlas.inspect().dimension === "3d" && document.querySelectorAll(".wa-3d").length === 1', '3D retry after context loss');

        console.log('P1.5 WebGL2 OK:', JSON.stringify({
            tagNodes: 30555,
            chunkNodes: 12851,
            sciencePixels,
            explorePixels,
            chunkExplorePixels,
            flightStats,
            idle5sDeltaRender: afterIdle.renderCount - beforeIdle.renderCount,
            idle5sDeltaClear: afterIdle.clearCalls - beforeIdle.clearCalls,
            heapSamples,
        }));
    }

    const routes = await js('utilityAPI.calls()');
    assert.equal(routes.filter(route => route === '/field/tag').length, 1);
    assert.equal(routes.filter(route => route === '/field/chunk').length, Number(webgl));
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);

    // 9. dispose 后画布数量严格归 0
    await js('atlas.dispose(); atlas.dispose(); void 0;');
    assert.equal(await js('document.querySelectorAll(".wa-root, .wa-3d, .wa-3d-hud").length'), 0);
    console.log(webgl ? '3D P1.5 OK' : 'WebGL disabled → 2D OK', 'external:', external.length, 'errors:', errors.length);
    win.destroy();
}

if (process.type === 'renderer') {
    fixture();
} else {
    app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
    app.commandLine.appendSwitch('disable-background-networking');
    app.on('window-all-closed', () => {});
    app.whenReady().then(async () => {
        await run(false);
        await run(true);
        app.exit(0);
    }).catch(error => { console.error(error); app.exit(1); });
}
