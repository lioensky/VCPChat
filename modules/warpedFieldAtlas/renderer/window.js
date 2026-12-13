// 双曲场图自己的窗口（window.html）。数据经 preload 的 warpedFieldAtlasGet 走主进程转到后端插件；
// 检索回放的两个请求（日记本名单、一次回放）同样经 preload 走主进程。
import { mountAtlasWindow } from './window-controller.mjs';

const api = window.utilityAPI || window.electronAPI;
/** 回放的请求：失败时把主进程给的那句话带在 replayMessage 上，由界面写到表单下面。 */
async function replayCall(name, ...args) {
    const result = await api?.[name]?.(...args);
    if (!result?.success) {
        throw Object.assign(new Error('检索回放接口不可用。'), { code: result?.code, replayMessage: result?.message });
    }
    return result.data;
}
const source = {
    async get(route) {
        if (!api?.warpedFieldAtlasGet) throw new Error('这个窗口没有取到双曲场图的接口。');
        const result = await api.warpedFieldAtlasGet(route);
        if (!result?.success) throw new Error(result?.message || '读取双曲场失败。');
        return result.data;
    },
    diaries: () => replayCall('warpedFieldAtlasReplayDiaries'),
    replay: (text, folder) => replayCall('warpedFieldAtlasReplay', text, folder),
};
const controls = document.getElementById('window-controls').content.firstElementChild.cloneNode(true);
controls.querySelector('[data-action="minimize"]').addEventListener('click', () => api?.minimizeWindow?.());
controls.querySelector('[data-action="maximize"]').addEventListener('click', () => api?.maximizeWindow?.());
controls.querySelector('[data-action="close"]').addEventListener('click', () => {
    if (api?.closeWindow) api.closeWindow();
    else window.close();
});
const mounted = mountAtlasWindow(document.getElementById('app'), source, { windowControls: controls });
window.__warpedFieldAtlas = mounted.atlas;
window.__warpedFieldAtlasWindow = mounted;
// Subscribe first: a slow initial read must not undo a newer broadcast.
let themeRevision = 0;
function applyTheme(mode) {
    if (mode !== 'dark' && mode !== 'light') return;
    document.body.classList.toggle('light-theme', mode === 'light');
    mounted.refreshTheme();
}
const offTheme = api?.onThemeUpdated?.(mode => { themeRevision++; applyTheme(mode); });
api?.getCurrentTheme?.().then(mode => { if (!themeRevision) applyTheme(mode); }).catch(() => {});
window.addEventListener('pagehide', () => {
    if (typeof offTheme === 'function') offTheme();
    mounted.dispose();
}, { once: true });
