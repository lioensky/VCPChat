'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

function bootShell(htmlSnippet, localStorageInit = {}) {
    const dom = new JSDOM(htmlSnippet, { url: 'https://localhost/', runScripts: 'outside-only' });
    const { window } = dom;
    const store = new Map(Object.entries(localStorageInit));
    Object.defineProperty(window, 'localStorage', {
        value: {
            getItem: (k) => (store.has(k) ? store.get(k) : null),
            setItem: (k, v) => store.set(k, String(v)),
        },
    });
    const docListeners = new Set();
    window.ScriptoriumFileViews = {
        on(eventName, fn) {
            if (eventName === 'document') docListeners.add(fn);
            return () => docListeners.delete(fn);
        },
        emitDocument(doc) {
            docListeners.forEach((fn) => fn(doc));
        },
    };
    window.eval(fs.readFileSync(
        path.join(__dirname, '..', 'ScriptoriumModules', 'scriptorium-shell.js'),
        'utf8'
    ));
    let ready = false;
    const shell = window.ScriptoriumShell.createShell({
        core: { FORMAT: 'vcp-vdocx', PROJECT_KINDS: { SLIDE_DECK: 'slide-deck' } }, metricsPort: { text: () => '' },
        documentPort: {
            status: () => ({
                ready,
                currentName: ready ? 'note.vdocx' : '',
                currentPath: ready ? '/tmp/note.vdocx' : '',
            }),
            subscribe: () => () => {},
        },
        renderPort: {
            setZoom: (v) => Number(v) || 100,
            renderRead: () => {},
            disposeSurface: () => {},
        },
        persistencePort: {
            getCurrentTheme: async () => 'dark',
            onThemeUpdated: () => () => {},
        },
        settingsPort: {
            getAll: () => ({}),
            subscribe: () => () => {},
        },
    });
    return {
        window,
        document: window.document,
        store,
        shell,
        setDocReady: (val) => { ready = val; },
    };
}

test('左栏切换条默认留在文件夹视图，文档内手动切换大纲或文件夹后切文件均保留选择，回首页重置为文件夹', async () => {
    const html = `<!doctype html><html><body class="home-state">
        <button id="outline-toggle-btn"></button>
        <button id="lineage-toggle-btn"></button>
        <aside id="outline-panel" class="outline-panel" data-sidebar-tab="library">
            <button id="sidebar-tab-outline"></button>
            <button id="sidebar-tab-library"></button>
        </aside>
        <div id="welcome-state"></div>
    </body></html>`;

    const { window, document, store, shell, setDocReady } = bootShell(html, {
        'scriptorium:outline-collapsed': '1',
    });
    shell.cacheElements();
    await shell.initialize();

    const panel = document.getElementById('outline-panel');
    // 启动恢复折叠状态并默认在首页选中 library
    assert.equal(document.body.classList.contains('outline-collapsed'), true);
    assert.equal(document.body.classList.contains('lineage-collapsed'), false);
    assert.equal(panel.dataset.sidebarTab, 'library');

    // 点击折叠开关更新记忆
    document.getElementById('lineage-toggle-btn').click();
    assert.equal(document.body.classList.contains('lineage-collapsed'), true);
    assert.equal(store.get('scriptorium:lineage-collapsed'), '1');

    // 从首页打开文件视图（如 PDF/TXT）：保持在文件夹视图，不强跳大纲
    document.body.classList.add('scriptorium-file-view-open');
    window.ScriptoriumFileViews.emitDocument({ kind: 'pdf', filePath: '/tmp/a.pdf' });
    assert.equal(panel.dataset.sidebarTab, 'library');

    // 在文档视图内用户手动点「大纲」后切另一份文件：保留在大纲视图
    document.getElementById('sidebar-tab-outline').click();
    assert.equal(panel.dataset.sidebarTab, 'outline');
    window.ScriptoriumFileViews.emitDocument({ kind: 'pdf', filePath: '/tmp/b.pdf' });
    assert.equal(panel.dataset.sidebarTab, 'outline');

    // 再点回「文件夹」后切文件：保留在文件夹视图
    document.getElementById('sidebar-tab-library').click();
    assert.equal(panel.dataset.sidebarTab, 'library');
    window.ScriptoriumFileViews.emitDocument({ kind: 'pdf', filePath: '/tmp/c.pdf' });
    assert.equal(panel.dataset.sidebarTab, 'library');

    // 关闭文件视图退回纯首页：重置回文件夹
    document.body.classList.remove('scriptorium-file-view-open');
    window.ScriptoriumFileViews.emitDocument(null);
    assert.equal(panel.dataset.sidebarTab, 'library');

    // 从首页进入常规文档：默认留在文件夹视图
    setDocReady(true);
    document.body.classList.remove('home-state');
    shell.surfacePort.refreshControls();
    assert.equal(panel.dataset.sidebarTab, 'library');

    // 手动切到大纲后若拖入文件夹，切回文件夹；回首页则重置为文件夹
    document.getElementById('sidebar-tab-outline').click();
    assert.equal(panel.dataset.sidebarTab, 'outline');
    window.dispatchEvent(new window.CustomEvent('scriptorium:library-updated', { detail: { fromDrop: true } }));
    assert.equal(panel.dataset.sidebarTab, 'library');

    document.getElementById('sidebar-tab-outline').click();
    assert.equal(panel.dataset.sidebarTab, 'outline');
    setDocReady(false);
    document.body.classList.add('home-state');
    shell.surfacePort.refreshControls();
    assert.equal(panel.dataset.sidebarTab, 'library');

    shell.dispose();
});
