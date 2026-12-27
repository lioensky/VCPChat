

// 窗口外壳：最小化/最大化/关闭、置顶、托盘、窗口生命周期、平台信息。
// 主进程：modules/ipc/windowHandlers.js、modules/services/windowPinService.js、main.js
const { invoke, send, on, onSignal, custom } = require('../core/define');

module.exports = {
    handlers: ['modules/ipc/windowHandlers.js', 'modules/services/windowPinService.js', 'main.js'],
    roles: ['chat', 'utility', 'desktop'],
    api: {
        minimizeWindow: send('minimize-window'),
        maximizeWindow: send('maximize-window'),
        unmaximizeWindow: send('unmaximize-window'),
        // 内嵌在主窗口 WebContentsView 里的页面（?vcpEmbedded=1）发送 close-window
        // 会关掉宿主主窗口，所以改为请求主进程销毁自己的内嵌会话。
        closeWindow: custom('command', 'close-window', ({ ipcRenderer, isEmbeddedSurface }) => () => {
            ipcRenderer.send(isEmbeddedSurface ? 'embedded-vchat-app:request-close' : 'close-window');
        }),
        hideWindow: send('hide-window'),
        openDevTools: send('open-dev-tools'),
        getPlatform: invoke('get-platform'),

        onWindowMaximized: onSignal('window-maximized').roles('chat', 'utility'),
        onWindowUnmaximized: onSignal('window-unmaximized').roles('chat', 'utility'),
        onWindowOccluded: on('window-occluded').roles('desktop'),
        desktopObserveRegions: send('desktop:observe-regions', 'active').roles('desktop'),

        // 窗口置顶（utility 子窗口标题栏的置顶按钮，见 behaviors/pinButton.js 与 modules/ui-system/vcp-ui.js）
        // 同步能力门禁：仅 Windows 平台且非嵌入式标签页支持置顶，首帧 0 开销同步返回，根除异步探测带来的 CLS 布局跳变
        canPin: custom('query', null, ({ isEmbeddedSurface }) => () => {
            return process.platform === 'win32' && !isEmbeddedSurface;
        }).roles('utility'),
        supportsPin: custom('query', 'supports-pin-window', ({ ipcRenderer, isEmbeddedSurface }) => {
            return async () => {
                if (process.platform !== 'win32' || isEmbeddedSurface) return false;
                return ipcRenderer.invoke('supports-pin-window');
            };
        }).roles('utility'),
        togglePinWindow: invoke('toggle-pin-window').roles('utility'),
        isWindowPinned: invoke('is-window-pinned').roles('utility'),
        onWindowPinnedChanged: on('window-pinned-changed').roles('utility'),
        minimizeToTray: send('minimize-to-tray').roles('chat', 'utility'),
        requestMainWindowClose: invoke('request-main-window-close', 'intent').roles('chat'),
        closeApp: send('close-app').roles('chat'),
        windowReady: send('window-lifecycle:ready', (appId, payload = {}) => [{ appId, ...payload }]).roles('utility'),

        sendToggleNotificationsSidebar: send('toggle-notifications-sidebar').roles('chat', 'utility'),
        onDoToggleNotificationsSidebar: onSignal('do-toggle-notifications-sidebar').roles('chat', 'utility'),
        openAdminPanel: invoke('open-admin-panel').roles('chat', 'utility'),
    },
};