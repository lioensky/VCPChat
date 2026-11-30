// tests/music-prism-skin.test.cjs
// 特殊播放器皮肤「晶簇水镜」（Prism Mirror）核心行为与架构防回归测试：
// 1) 皮肤状态持久化与默认值：默认不启用，不改原皮肤。
// 2) 切换皮肤时正确同步 body.music-skin-prism / music-prism-home-on 并派发 music-skin-change。
// 3) 晶簇 SVG / 绯红菱形主按钮 / 水镜画布生成完整，零外部资源依赖。
// 4) 同空间子视图切换（LIBRARY / PLAYLISTS / VIEWS）与 Esc 逆向退回状态机稳定。
// 5) 浅色宣纸水镜与深色夜镜黑曜令牌齐备，且不破坏原默认皮肤规则。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.resolve(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function createFakeClassList(initial = []) {
    const set = new Set(initial);
    return {
        add: (...names) => names.forEach((n) => n && set.add(n)),
        remove: (...names) => names.forEach((n) => n && set.delete(n)),
        toggle: (name, force) => {
            if (force === undefined) {
                if (set.has(name)) { set.delete(name); return false; }
                set.add(name); return true;
            }
            if (force) { set.add(name); return true; }
            set.delete(name); return false;
        },
        contains: (name) => set.has(name),
        toArray: () => Array.from(set)
    };
}

function createMinimalEnv(storedSkin = null) {
    const storage = new Map();
    if (storedSkin !== null) storage.set('musicWindowSkin', storedSkin);
    const events = [];
    const winListeners = new Map();
    const docListeners = new Map();
    const bodyClassList = createFakeClassList(['music-archive-on', 'light-theme']);

    const makeEl = (tag, id = '') => {
        const attrs = new Map();
        const children = [];
        const listeners = new Map();
        const el = {
            tagName: String(tag).toUpperCase(),
            id,
            className: '',
            classList: createFakeClassList(),
            dataset: {},
            hidden: false,
            title: '',
            textContent: '',
            innerHTML: '',
            style: {
                _props: new Map(),
                setProperty(k, v) { this._props.set(k, v); },
                getPropertyValue(k) { return this._props.get(k) || ''; }
            },
            children,
            parentNode: null,
            firstChild: null,
            appendChild(child) {
                child.parentNode = this;
                this.children.push(child);
                this.firstChild = this.children[0] || null;
                return child;
            },
            insertBefore(child, ref) {
                child.parentNode = this;
                const i = ref ? this.children.indexOf(ref) : -1;
                if (i >= 0) this.children.splice(i, 0, child);
                else this.children.push(child);
                this.firstChild = this.children[0] || null;
                return child;
            },
            remove() {
                if (!this.parentNode) return;
                const i = this.parentNode.children.indexOf(this);
                if (i >= 0) this.parentNode.children.splice(i, 1);
                this.parentNode = null;
            },
            setAttribute(k, v) { attrs.set(k, String(v)); },
            getAttribute(k) { return attrs.get(k) ?? null; },
            addEventListener(type, fn) {
                if (!listeners.has(type)) listeners.set(type, []);
                listeners.get(type).push(fn);
            },
            removeEventListener(type, fn) {
                const arr = listeners.get(type);
                if (!arr) return;
                const i = arr.indexOf(fn);
                if (i >= 0) arr.splice(i, 1);
            },
            click() {
                const arr = listeners.get('click') || [];
                arr.forEach((fn) => fn({ target: this, clientX: 400, clientY: 300, stopPropagation() {}, preventDefault() {} }));
            },
            getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
            querySelector: () => null,
            querySelectorAll: () => [],
            closest: () => null
        };
        return el;
    };

    const titleActions = makeEl('div');
    const themeBtn = makeEl('button', 'music-theme-toggle-btn');
    titleActions.appendChild(themeBtn);
    const idMap = new Map([['music-theme-toggle-btn', themeBtn]]);

    const document = {
        hidden: false,
        body: { classList: bodyClassList },
        createElement: (tag) => makeEl(tag),
        getElementById: (id) => idMap.get(id) || null,
        querySelector: (sel) => (sel === '#custom-title-bar .titlebar-actions' ? titleActions : null),
        addEventListener(type, fn) {
            if (!docListeners.has(type)) docListeners.set(type, []);
            docListeners.get(type).push(fn);
        },
        removeEventListener() {}
    };

    const windowObj = {
        document,
        localStorage: {
            getItem: (k) => (storage.has(k) ? storage.get(k) : null),
            setItem: (k, v) => { storage.set(k, String(v)); }
        },
        CustomEvent: function CustomEvent(type, init) {
            this.type = type;
            this.detail = init?.detail;
        },
        dispatchEvent(ev) {
            events.push(ev);
            const arr = winListeners.get(ev.type) || [];
            arr.forEach((fn) => fn(ev));
            return true;
        },
        addEventListener(type, fn) {
            if (!winListeners.has(type)) winListeners.set(type, []);
            winListeners.get(type).push(fn);
        },
        removeEventListener() {},
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {}
    };
    windowObj.window = windowObj;

    return { windowObj, document, storage, events, titleActions, idMap, bodyClassList };
}

test('MusicPrismSkin defaults to default skin without modifying body class', () => {
    const env = createMinimalEnv(null);
    vm.runInNewContext(readText('Musicmodules/music-theme/music-prism-skin.js'), env.windowObj);

    const skin = env.windowObj.MusicPrismSkin;
    assert.ok(skin, 'MusicPrismSkin exported on window');
    assert.equal(skin.current, 'default');
    assert.equal(skin.isPrism, false);
    assert.equal(env.bodyClassList.contains('music-skin-prism'), false);

    skin.init();
    assert.equal(env.titleActions.children.find((n) => n.id === 'music-skin-toggle-btn'), undefined, 'No extra clutter button in titlebar; layout lives in layout dropdown');
});

test('MusicPrismSkin toggles cleanly, persists to localStorage, and emits music-skin-change', () => {
    const env = createMinimalEnv('default');
    vm.runInNewContext(readText('Musicmodules/music-theme/music-prism-skin.js'), env.windowObj);

    const skin = env.windowObj.MusicPrismSkin;
    skin.init();
    const next = skin.toggle();
    assert.equal(next, 'prism');
    assert.equal(skin.isPrism, true);
    assert.equal(env.storage.get('musicWindowSkin'), 'prism');
    assert.equal(env.bodyClassList.contains('music-skin-prism'), true);
    assert.equal(env.events.length, 1);
    assert.equal(env.events[0].type, 'music-skin-change');
    assert.equal(env.events[0].detail.skin, 'prism');
    assert.equal(env.events[0].detail.isPrism, true);

    // Switching back clears both music-skin-prism and music-prism-home-on
    env.bodyClassList.add('music-prism-home-on');
    skin.setSkin('default');
    assert.equal(env.bodyClassList.contains('music-skin-prism'), false);
    assert.equal(env.bodyClassList.contains('music-prism-home-on'), false);
    assert.equal(env.storage.get('musicWindowSkin'), 'default');

    // Invalid value normalizes safely to default
    assert.equal(skin.setSkin('unknown-skin'), 'default');
});

test('MusicPrismCrystal and MusicPrismWebGL export procedural renderers with zero external image assets', () => {
    const env = createMinimalEnv('prism');
    vm.runInNewContext(readText('Musicmodules/music-archive/prism-mirror-webgl.js'), env.windowObj);
    vm.runInNewContext(readText('Musicmodules/music-archive/prism-mirror-sprites.js'), env.windowObj);
    vm.runInNewContext(readText('Musicmodules/music-archive/prism-mirror-crystal.js'), env.windowObj);
    vm.runInNewContext(readText('Musicmodules/music-archive/prism-mirror-subviews.js'), env.windowObj);

    const sprites = env.windowObj.MusicPrismSprites;
    assert.ok(sprites && sprites.PRISM_COUNT === 29, 'Live2D crystal atlas exports the 29 ice prisms of the radial burst');
    const crystal = env.windowObj.MusicPrismCrystal;
    assert.ok(crystal && crystal.ORBIT_SLOT_COUNT === 7, '3D orbital constellation exports 7 interactive slots');
    const stageCtrl = crystal.createCrystalStageCanvas(null);
    assert.equal(typeof stageCtrl.hitTestOrbit, 'function');

    const webgl = env.windowObj.MusicPrismWebGL;
    assert.ok(webgl && typeof webgl.createWebGLWaterMirror === 'function', 'MusicPrismWebGL exported');
    const water = webgl.createWebGLWaterMirror(null, null);
    assert.equal(typeof water.setActive, 'function');
    assert.equal(typeof water.spawnWash, 'function');
    assert.equal(typeof water.spawnChime, 'function');
    assert.equal(typeof water.spawnBurst, 'function');
    assert.equal(typeof water.destroy, 'function');
    water.destroy();

    assert.equal(typeof crystal.createCrystalStageCanvas, 'function');
    assert.equal(typeof crystal.createRubyButtonRenderer, 'function');
    assert.equal(typeof crystal.createSilkWaveRenderer, 'function');
    assert.equal(typeof env.windowObj.MusicPrismSubviews?.create, 'function');

    const anchorSvg = crystal.buildCrystalAnchorSvg();
    assert.match(anchorSvg, /pm-ring-vernier/);
    assert.match(anchorSvg, /pm-ring-outer/);
    assert.match(anchorSvg, /pm-ring-inner/);
    assert.match(anchorSvg, /pm-harmonic-halo/);
    assert.match(anchorSvg, /pm-ruby-core/);
    assert.match(anchorSvg, /pm-filigree/);
    assert.match(anchorSvg, /pm-circuits/);
    assert.doesNotMatch(anchorSvg, /<image\b|xlink:href=|data:image\/(png|jpeg|webp)/i, 'Must be 100% pure procedural geometry');

    const backdropSvg = crystal.buildCelestialBackdropSvg();
    assert.match(backdropSvg, /pm-celestial-bg/);

    const ctaSvg = crystal.buildDiamondButtonSvg();
    assert.match(ctaSvg, /pm-cta-svg/);
    assert.match(ctaSvg, /polygon/);

    for (const id of ['prism-home', 'array', 'wall', 'table', 'grid', 'classic']) {
        assert.match(crystal.buildViewBlueprintSvg(id), /pm-bp-svg/);
    }
});

test('All Prism Mirror modules stay under the 64KB architecture budget with zero external assets', () => {
    const files = [
        'Musicmodules/music-theme/music-prism-tokens.css',
        'Musicmodules/music-theme/music-prism-skin.css',
        'Musicmodules/music-theme/music-prism-skin.js',
        'Musicmodules/music-archive/prism-mirror-webgl.js',
        'Musicmodules/music-archive/prism-mirror-sprites.js',
        'Musicmodules/music-archive/prism-mirror-crystal.js',
        'Musicmodules/music-archive/prism-mirror-subviews.js',
        'Musicmodules/music-archive/prism-mirror-markup.js',
        'Musicmodules/music-archive/prism-mirror-actions.js',
        'Musicmodules/music-archive/prism-mirror-view.js',
        'Musicmodules/music-archive/prism-mirror.css',
        'Musicmodules/music-archive/prism-mirror-home.css',
        'Musicmodules/music-archive/prism-mirror-detail.css'
    ];
    for (const rel of files) {
        const abs = path.join(ROOT, rel);
        const bytes = fs.statSync(abs).size;
        assert.ok(bytes < 65536, `${rel} must be under 64KB (got ${bytes} bytes)`);
        const src = fs.readFileSync(abs, 'utf8');
        assert.doesNotMatch(src, /data:image\/(png|jpeg|webp)|https?:\/\/.+\.(png|jpg|jpeg|webp)/i, `${rel} must not rely on external images`);
    }
});

test('Prism skin CSS and HTML wiring preserve tokens, light/dark modes, reduced-motion, and archive 3D pause', () => {
    const tokensCss = readText('Musicmodules/music-theme/music-prism-tokens.css');
    const skinCss = readText('Musicmodules/music-theme/music-prism-skin.css');
    const mirrorCss = readText('Musicmodules/music-archive/prism-mirror.css');
    const html = readText('Musicmodules/music.html');
    const archiveJs = readText('Musicmodules/music-archive/archive-view.js');
    const dockJs = readText('Musicmodules/music-dock/music-dock.js');

    // Light & dark token blocks scoped strictly under body.music-skin-prism
    assert.match(tokensCss, /body\.music-skin-prism\s*\{/);
    assert.match(tokensCss, /body\.light-theme\.music-skin-prism\s*\{/);
    assert.match(tokensCss, /--pr-bg:\s*#faf8f3/i);
    assert.match(tokensCss, /--pr-bg:\s*#0a0c12/i);

    // Unified crimson toggle switch override (no lingering orange toggles)
    assert.match(skinCss, /body\.music-skin-prism\s+\.switch input:checked \+ \.slider/);

    // Same-space transition & reduced-motion support
    assert.match(mirrorCss, /#music-prism-mirror\.is-subview\s+\.pm-anchor-shell/);
    assert.match(mirrorCss, /--pm-ring-boost-o:\s*52deg/);
    assert.match(mirrorCss, /--pm-ring-boost-i:\s*-60deg/);
    assert.match(mirrorCss, /body\.music-reduce-motion\s+#music-prism-mirror/);
    assert.match(mirrorCss, /\.pm-topbar/);
    assert.match(mirrorCss, /\.pm-pl-orbit-detail/);
    assert.match(mirrorCss, /\.pm-lyr-scroll/);

    // Layout picker integration
    assert.match(archiveJs, /if \(value === 'prism'\) return;/);
    assert.match(readText('Musicmodules/music-archive/prism-mirror-view.js'), /prismOption\.value = 'prism'/);

    // Non-destructive hiding of 3D archive layers when Prism home is active + renderAllowed pause
    assert.match(skinCss, /body\.music-skin-prism\.music-prism-home-on\s+#music-archive-view/);
    assert.match(archiveJs, /body\.contains\('music-prism-home-on'\)/);

    // Dock fluid glow & skin segmented toggle wired
    assert.match(dockJs, /music-skin-prism/);
    assert.match(dockJs, /data-act="skin"/);

    // Script & stylesheet registration in music.html
    assert.match(html, /music-theme\/music-prism-tokens\.css/);
    assert.match(html, /music-archive\/prism-mirror\.css/);
    assert.match(html, /music-theme\/music-prism-skin\.css/);
    assert.match(html, /music-theme\/music-prism-skin\.js/);
    assert.match(html, /music-archive\/prism-mirror-webgl\.js/);
    assert.match(html, /music-archive\/prism-mirror-sprites\.js/);
    assert.match(html, /music-archive\/prism-mirror-crystal\.js/);
    assert.match(html, /music-archive\/prism-mirror-subviews\.js/);
    assert.match(html, /music-archive\/prism-mirror-markup\.js/);
    assert.match(html, /music-archive\/prism-mirror-actions\.js/);
    assert.match(html, /music-archive\/prism-mirror-view\.js/);
});
