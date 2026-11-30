// Musicmodules/music-theme/music-prism-skin.js
// 特殊播放器布局与皮肤「晶簇水镜」（Prism Mirror）状态注册。
// - 直接作为右上角视图布局菜单（.archive-layout-select）中的一个选项出现，不再在标题栏多摆独立按钮。
// - 持久化键：localStorage.musicWindowSkin = 'default' | 'prism'（默认 'default'，既有界面零改动）。
// - 切换时同步 body.music-skin-prism 并派发 window CustomEvent('music-skin-change', { detail: { skin, isPrism } })。
(function (global) {
    'use strict';

    const STORAGE_KEY = 'musicWindowSkin';
    const SKINS = Object.freeze([
        { value: 'default', label: '默认' },
        { value: 'prism', label: '晶簇水镜' }
    ]);
    const VALID = new Set(SKINS.map((item) => item.value));

    const normalize = (value) => (VALID.has(value) ? value : 'default');

    const readStored = () => {
        try {
            return normalize(global.localStorage?.getItem(STORAGE_KEY));
        } catch (_) {
            return 'default';
        }
    };

    const writeStored = (skin) => {
        try {
            global.localStorage?.setItem(STORAGE_KEY, skin);
        } catch (_) {
            /* ignore storage quota / privacy mode */
        }
    };

    let currentSkin = readStored();

    // 首屏提速：本皮肤的冰晶 / 红宝石 / 剑冠纹理原本要等所有脚本跑完、晶簇舞台初始化时才开始取，
    // 首屏会先露一拍纯矢量的剑冠再换成原画。这里在脚本解析早期就发起同地址的图片请求，舞台稍后
    // 再取时直接命中内存缓存。只在已选中本皮肤时做，其他皮肤零开销。
    let warmed = null; // 持有引用，免得请求还没被舞台复用就被回收
    if (currentSkin === 'prism' && typeof global.Image === 'function') {
        try {
            const base = new URL('../music-archive/prism-assets/', document.currentScript.src).href;
            warmed = ['hero', 'ice', 'ruby'].map((k) => { const im = new global.Image(); im.decoding = 'async'; im.src = `${base}${k}-tex.webp`; return im; });
        } catch (_) { /* 取不到就照旧由舞台自己加载 */ }
    }
    const listeners = new Set();

    const applyBodyClass = () => {
        if (typeof document === 'undefined' || !document.body) return;
        const isPrism = currentSkin === 'prism';
        document.body.classList.toggle('music-skin-prism', isPrism);
        if (!isPrism) document.body.classList.remove('music-prism-home-on');
    };

    const emit = () => {
        const detail = { skin: currentSkin, isPrism: currentSkin === 'prism' };
        for (const fn of listeners) {
            try { fn(detail); } catch (_) { /* keep notifying others */ }
        }
        try {
            global.dispatchEvent?.(new CustomEvent('music-skin-change', { detail }));
        } catch (_) {
            /* fallback for minimal test shims */
        }
    };

    const setSkin = (next, { persist = true, silent = false } = {}) => {
        const normalized = normalize(next);
        const changed = normalized !== currentSkin;
        currentSkin = normalized;
        if (persist) writeStored(currentSkin);
        applyBodyClass();
        if (changed && !silent) emit();
        return currentSkin;
    };

    const toggle = () => setSkin(currentSkin === 'prism' ? 'default' : 'prism');

    const subscribe = (fn) => {
        if (typeof fn !== 'function') return () => {};
        listeners.add(fn);
        return () => listeners.delete(fn);
    };

    const init = () => {
        currentSkin = readStored();
        applyBodyClass();
        return api;
    };

    if (typeof document !== 'undefined' && document.body) {
        applyBodyClass();
    }

    const commands = () => ([{
        id: 'skin',
        group: '外观',
        icon: 'sparkle',
        title: currentSkin === 'prism' ? '切出「晶簇水镜」布局' : '切换到「晶簇水镜」布局',
        desc: currentSkin === 'prism' ? '回到原本的默认视图与皮肤' : '宣纸/夜镜水镜全局工作台（右上角视图菜单亦可随时切换）',
        words: 'skin prism mirror layout 皮肤 布局 晶簇 水镜 pifu buju jingcu shuijing',
        run: () => toggle()
    }]);

    const api = Object.freeze({
        STORAGE_KEY,
        SKINS,
        get current() { return currentSkin; },
        get isPrism() { return currentSkin === 'prism'; },
        setSkin,
        toggle,
        commands,
        subscribe,
        init
    });

    global.MusicPrismSkin = api;
})(window);
