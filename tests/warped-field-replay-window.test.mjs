// 双曲场图窗口里“检索回放”的进出：读日记本、提交查询、挂上播放器、更改查询、退出。
// 页面用 window.html 本身（jsdom），浏览的场图和播放器用替身，数据用合成记录。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { mountAtlasWindow } from '../modules/warpedFieldAtlas/renderer/window-controller.mjs';
import { makeRecord, QUERY_TEXT } from './warped-field-replay-fixture.mjs';

const rendererDir = new URL('../modules/warpedFieldAtlas/renderer/', import.meta.url);
const html = readFileSync(new URL('window.html', rendererDir), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));

test('窗口能从空名单和失败里恢复，等待时不重复提交，退出后不接收迟到的回放', async () => {
    const { window } = new JSDOM(html);
    const $ = id => window.document.getElementById(id);
    let diaryCalls = 0;
    let replayCalls = 0;
    let mountCalls = 0;
    let playerDisposals = 0, resets = 0;
    let browseMounts = 0;
    let browseDisposals = 0;
    let browseVisible = true;
    let browseOptions = null;
    let themeRefreshes = 0;
    let finish;
    const controls = window.document.createElement('div');
    const state = mountAtlasWindow($('app'), {
        async diaries() { return { diaries: diaryCalls++ ? [QUERY_TEXT] : [] }; },
        replay() {
            replayCalls++;
            if (replayCalls === 2) return Promise.resolve({ schema: 1 });
            if (replayCalls === 3) return Promise.reject(Object.assign(new Error('x'), { replayMessage: '检索回放超时，请稍后重试。' }));
            return new Promise(resolve => { finish = resolve; });
        },
    }, {
        windowControls: controls,
        mountBrowse: (_container, _source, options) => {
            browseMounts++;
            browseOptions = options;
            return {
                getBrowseState() { return { kind: 'chunk', view: 'panorama', camera: { x: 420, y: 310, scale: 80 } }; },
                setBrowseVisible(value) { browseVisible = value; },
                refreshTheme() { themeRefreshes++; },
                dispose() { browseDisposals++; },
            };
        },
        mountPlayer: (_root, model, phrase, options) => {
            assert.equal(options.autoplay, true);
            assert.equal(phrase, QUERY_TEXT);
            assert.equal(model.stages.at(-1).key, 'hits');
            if (mountCalls === 0) {
                assert.deepEqual(options.entry, { kind: 'chunk', view: 'panorama', camera: { x: 420, y: 310, scale: 80 } });
            }
            mountCalls++;
            return { resetCamera() { resets++; }, refreshTheme() { themeRefreshes++; }, dispose() { playerDisposals++; } };
        },
    });
    const submit = () => $('replay-form').dispatchEvent(new window.Event('submit', { cancelable: true }));
    const original = state.atlas;
    assert.ok(original);
    // 入口和面板交给场图去接进页头和主体；窗口按钮照旧传下去。
    assert.equal(browseOptions.replayEntry, $('replay-mode'));
    assert.equal(browseOptions.replayPanel, $('atlas-replay'));
    assert.equal(browseOptions.windowControls, controls);
    assert.equal(browseOptions.ownWindow, true);
    assert.equal(diaryCalls, 0, '不进回放就不读日记本');
    assert.equal($('atlas-replay').hidden, true);
    assert.equal($('replay-mode').getAttribute('aria-expanded'), 'false');

    $('replay-mode').click();
    await settle();
    assert.equal($('replay-mode').getAttribute('aria-expanded'), 'true');
    assert.match($('replay-status').textContent, /没有可检索/);
    assert.equal($('replay-submit').disabled, true);
    assert.equal(browseVisible, true, '还没有回放时浏览的图留着');
    $('replay-refresh').click();
    await settle();
    assert.equal($('replay-folder').options[0].textContent, QUERY_TEXT);
    assert.equal($('replay-folder').querySelector('b'), null, '日记本名按文字写入，不当作标签');
    assert.equal($('replay-submit').disabled, true, '没有查询文字不能提交');
    $('replay-text').value = QUERY_TEXT;
    $('replay-text').dispatchEvent(new window.Event('input'));
    assert.equal($('replay-submit').disabled, false);

    // 等待时再提交不重复发；等待中退出再进来，迟到的记录不挂播放器。
    submit();
    submit();
    assert.equal(replayCalls, 1);
    assert.equal($('replay-text').disabled, true);
    $('replay-mode').click();
    $('replay-mode').click();
    finish(makeRecord());
    await settle();
    assert.equal(mountCalls, 0);
    // 记录读不了、主进程报错：留在表单，写出原因。
    submit();
    await settle();
    assert.match($('replay-status').textContent, /未能生成/);
    submit();
    await settle();
    assert.equal($('replay-status').textContent, '检索回放超时，请稍后重试。');
    assert.equal(state.atlas, original);
    assert.equal(browseVisible, true);
    assert.equal(state.player, null);

    // 成功：挂上播放器，表单收起，浏览的图让位。
    submit();
    finish(makeRecord());
    await settle();
    assert.equal($('replay-status').textContent, '');
    assert.equal(mountCalls, 1);
    assert.ok(state.player);
    browseOptions.onReplayReset();
    assert.equal(resets, 1);
    assert.equal(browseVisible, false);
    assert.equal($('replay-setup').hidden, true);
    state.refreshTheme();
    assert.equal(themeRefreshes, 2, '换主题时浏览的图和播放器都重读颜色');

    // 更改查询：表单展开；等待中点取消，迟到的记录不替换正在看的回放。
    $('edit-query').click();
    assert.equal($('replay-setup').hidden, false);
    assert.equal($('edit-query').getAttribute('aria-expanded'), 'true');
    submit();
    assert.equal(playerDisposals, 0);
    $('replay-close-setup').click();
    assert.equal($('replay-setup').hidden, true);
    finish(makeRecord());
    await settle();
    assert.equal(mountCalls, 1);
    assert.equal(playerDisposals, 0);
    // 第二次回放：旧播放器收掉，换上新的。
    $('edit-query').click();
    submit();
    finish(makeRecord());
    await settle();
    assert.equal(mountCalls, 2);
    assert.equal(playerDisposals, 1);
    assert.equal(browseVisible, false);

    // 点页头的 Tag 场 / Chunk 场 / 全景 / 查询（onBrowseField）或再点入口：退出回放，回到原来那份浏览。
    browseOptions.onBrowseField();
    assert.equal(playerDisposals, 2);
    assert.equal(browseVisible, true);
    assert.equal($('atlas-replay').hidden, true);
    assert.equal($('replay-player').childElementCount, 0);
    assert.equal(state.atlas, original);
    assert.equal(browseMounts, 1);
    assert.equal(browseDisposals, 0);
    state.dispose();
    assert.equal(browseDisposals, 1);
    $('replay-mode').click();
    assert.equal($('atlas-replay').hidden, true, '收掉以后入口不再响应');
    window.close();
});

test('window.html：内容安全策略不放宽，回放的界面齐全，只有纯图标按钮带 title', () => {
    const { window } = new JSDOM(html);
    const doc = window.document;
    assert.equal(doc.querySelector('meta[http-equiv="Content-Security-Policy"]').content,
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none';");
    assert.deepEqual([...doc.querySelectorAll('script')].map(node => [node.getAttribute('src'), node.textContent]), [['./window.js', '']]);
    assert.equal(doc.getElementById('replay-text').maxLength, 500);
    const template = doc.getElementById('atlas-replay-template').content;
    for (const id of ['edit-query', 'play', 'replay', 'prev', 'next', 'pace', 'pick', 'position', 'stage-list',
        'tag-layer', 'chunk-layer', 'tag-dock-badge', 'query-banner', 'replay-progress', 'stage-title', 'cue', 'end-note', 'legend',
        'selection', 'replay-measures', 'rank-story', 'source-toggle', 'chunks']) {
        assert.ok(template.querySelector(`#${id}`), id);
    }
    assert.ok(template.querySelector('.plot .plot-caption .plot-caption-main #stage-title'));
    assert.equal(template.querySelector('#replay-progress').getAttribute('role'), 'progressbar');
    for (const node of [...doc.querySelectorAll('[title]'), ...template.querySelectorAll('[title]')]) {
        assert.ok(node.closest('.wa-window-controls') && !node.textContent.trim(), `带 title 的只能是纯图标按钮：${node.outerHTML}`);
    }
    window.close();
});

test('回放的样式跟主题走：颜色只取场图的 --wa-* 变量，不写死颜色、不带字体、不用圆角和省略号', () => {
    const css = readFileSync(new URL('replay.css', rendererDir), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i, '不写十六进制颜色');
    assert.doesNotMatch(css, /\brgba?\(|\bhsla?\(/i, '不写 rgb / hsl 颜色');
    assert.doesNotMatch(css, /font-family\s*:(?!\s*(?:inherit|var\())/i, '不指定字体');
    assert.doesNotMatch(css, /text-overflow\s*:\s*ellipsis/i);
    assert.doesNotMatch(css, /border-radius\s*:(?!\s*0\b)/i);
    // 播放器自己写在元素上的变量（读数动画的进度、位置）可以用；别的只能是场图的 --wa-*。
    const own = new Set(['--rank-arrive', '--rank-settle', '--rank-travel', '--distance-opacity', '--distance-position',
        '--obs-reveal', '--term-reveal', '--term-width']);
    for (const name of new Set(css.match(/var\(--[\w-]+/g).map(item => item.slice(4)))) {
        assert.ok(name.startsWith('--wa-') || own.has(name), `用了场图以外的变量 ${name}`);
    }
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
    assert.match(css, /\.plot-caption\s*\{[^}]*background:\s*transparent/);
});

test('回放的文件齐全，都不自带字体', () => {
    const files = readdirSync(rendererDir).filter(name => /^(replay|window)/.test(name));
    assert.deepEqual(files.sort(), ['replay-measures.mjs', 'replay-player.mjs', 'replay-record.mjs', 'replay-show.mjs',
        'replay-stages.mjs', 'replay.css', 'window-controller.mjs', 'window.html', 'window.js']);
    for (const name of files) {
        assert.doesNotMatch(readFileSync(new URL(name, rendererDir), 'utf8'), /@font-face|font-family\s*:\s*(?!var\(|inherit)\S/i, name);
    }
});
