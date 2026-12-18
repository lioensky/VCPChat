// 双曲场图窗口里的两种用法：平常的浏览（mountAtlas），和“检索回放”。这里管两者之间的切换：
// 进入回放时读日记本名单，提交查询后向后端要一份回放记录，拿到就交给播放器；退出时把播放器收掉，回到浏览。
// source.diaries() / source.replay(text, folder) 由 window.js 提供，经 preload 走主进程，界面拿不到后端密钥。
import { mountAtlas } from './atlas-app.js';
import { readReplayRecord } from './replay-record.mjs';
import { mountReplay } from './replay-player.mjs';

export function mountAtlasWindow(root, source, options = {}) {
    const doc = root.ownerDocument;
    const controller = new doc.defaultView.AbortController();
    const $ = id => root.querySelector(`#${id}`);
    const browse = $('atlas-browse');
    const replay = $('atlas-replay');
    const output = $('replay-player');
    const form = $('replay-form');
    const setup = $('replay-setup');

    const replayMode = $('replay-mode');
    const folder = $('replay-folder');
    const text = $('replay-text');
    const submit = $('replay-submit');
    const refresh = $('replay-refresh');
    const status = $('replay-status');

    const template = doc.getElementById('atlas-replay-template');
    const listen = (node, type, handler) => node.addEventListener(type, handler, { signal: controller.signal });
    const mountBrowse = options.mountBrowse ?? mountAtlas;
    const mountPlayer = options.mountPlayer ?? mountReplay;
    let mode = null;
    let generation = 0;
    let diaryRequest = false;
    let replayRequest = false;
    let atlas = null;
    let player = null;

    function controls() {
        if (controller.signal.aborted) return;
        folder.disabled = diaryRequest || replayRequest || !folder.options.length;
        text.disabled = replayRequest;
        submit.disabled = folder.disabled || !text.value.trim();
        refresh.disabled = diaryRequest || replayRequest;
        form.setAttribute('aria-busy', String(diaryRequest || replayRequest));
    }

    function clearPlayer() {
        player?.dispose();
        player = null;
        output.replaceChildren();
        setup.hidden = false;
        atlas?.setBrowseVisible(true);
    }

    async function refreshDiaries() {
        if (mode !== 'replay' || diaryRequest || replayRequest) return;
        const token = generation;
        const previous = folder.value;
        diaryRequest = true;
        folder.replaceChildren();
        status.textContent = '正在读取日记本';
        controls();
        try {
            const { diaries } = await source.diaries();
            if (generation !== token) return;
            for (const name of new Set(diaries)) {
                const option = doc.createElement('option');
                option.value = name;
                option.textContent = name;
                folder.append(option);
            }
            if (diaries.includes(previous)) folder.value = previous;
            status.textContent = diaries.length ? '' : '没有可检索的日记本，请刷新后重试。';
        } catch (error) {
            // replayMessage 是主进程写好的那几句（后端没有这个接口、连不上等），有就用它。
            if (generation === token) status.textContent = error?.replayMessage || '无法读取日记本，请刷新后重试。';
        } finally {
            diaryRequest = false;
            if (mode === 'replay' && generation !== token) void refreshDiaries();
            controls();
        }
    }

    async function query(event) {
        event.preventDefault();
        const phrase = text.value.trim();
        if (mode !== 'replay' || diaryRequest || replayRequest || !phrase || !folder.value) return;
        const token = generation;
        replayRequest = true;
        status.textContent = '正在检索，完成后自动播放';
        controls();
        try {
            const record = await source.replay(phrase, folder.value);
            if (generation !== token) return;
            const model = readReplayRecord(record);
            const entry = !player ? (atlas.getBrowseState?.() ?? null) : null;
            player?.dispose();
            player = null;
            output.replaceChildren(template.content.cloneNode(true));
            player = mountPlayer(output, model, phrase, { autoplay: true, entry });
            atlas.setBrowseVisible(false);
            setup.hidden = true;
            const edit = $('edit-query');
            edit.addEventListener('click', () => {
                if (replayRequest) return;
                setSetupVisible(setup.hidden);
            });
            $('play').focus({ preventScroll: true });
            status.textContent = '';
        } catch (error) {
            if (generation === token) {
                if (!player) clearPlayer();
                status.textContent = error?.replayMessage || '未能生成回放，请检查查询文字和日记本后重试。';
            }
        } finally {
            replayRequest = false;
            if (mode === 'replay' && generation !== token && !player) void refreshDiaries();
            controls();
        }
    }

    function setSetupVisible(visible) {
        setup.hidden = !visible;
        const edit = $('edit-query');
        edit?.setAttribute('aria-expanded', String(visible));
        if (edit) edit.textContent = visible ? '收起查询' : '更改查询';
        if (visible) text.focus({ preventScroll: true });
        else edit?.focus({ preventScroll: true });
    }

    function setMode(next) {
        if (mode === next || controller.signal.aborted) return;
        generation++;
        mode = next;
        const isReplay = mode === 'replay';
        replay.hidden = !isReplay;
        replayMode.setAttribute('aria-expanded', String(isReplay));
        if (isReplay) {
            status.textContent = replayRequest || diaryRequest ? '正在等待上一项请求结束' : '';
            void refreshDiaries();
            controls();
        } else {
            clearPlayer();
        }
    }

    const windowState = {
        get atlas() { return atlas; },
        get player() { return player; },
        /** 主题换了：浏览的场图和正在播放的回放都重读颜色。 */
        refreshTheme() {
            atlas?.refreshTheme?.();
            player?.refreshTheme?.();
        },
        dispose() {
            generation++;
            mode = null;
            controller.abort();
            clearPlayer();
            atlas?.dispose();
            atlas = null;
        },
    };
    atlas = mountBrowse(browse, source, {
        ownWindow: true, windowControls: options.windowControls, replayEntry: replayMode, replayPanel: replay,
        onBrowseField: () => setMode('browse'),
        onReplayReset: () => player?.resetCamera(),
    });
    listen(replayMode, 'click', () => setMode(mode === 'replay' ? 'browse' : 'replay'));
    listen($('replay-close-setup'), 'click', () => {
        if (player) {
            if (replayRequest) generation++;
            status.textContent = '';
            setSetupVisible(false);
        } else {
            setMode('browse');
            replayMode.focus({ preventScroll: true });
        }
    });
    listen(form, 'submit', query);
    listen(text, 'input', controls);
    listen(refresh, 'click', refreshDiaries);

    setMode('browse');
    return windowState;
}