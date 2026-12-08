'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const SettingsManager = require('../modules/utils/appSettingsManager');

function loadSettingsHandlers() {
    const handlers = new Map();
    const originalLoad = Module._load;
    const modulePath = require.resolve('../modules/ipc/settingsHandlers');
    delete require.cache[modulePath];
    Module._load = function loadWithElectronMock(request, parent, isMain) {
        if (request === 'electron') {
            return {
                ipcMain: {
                    handle: (channel, fn) => handlers.set(channel, fn),
                    removeHandler: channel => handlers.delete(channel),
                    on: () => {},
                },
                nativeTheme: { themeSource: 'system' },
            };
        }
        return originalLoad.call(this, request, parent, isMain);
    };
    try {
        const settingsHandlers = require('../modules/ipc/settingsHandlers');
        return { settingsHandlers, handlers };
    } finally {
        Module._load = originalLoad;
    }
}

test('settingsHandlers safely skips undefined/null mainWindow without throwing webContents TypeError', () => {
    const { settingsHandlers } = loadSettingsHandlers();
    const emitter = new EventEmitter();
    emitter.getRevision = () => 1;

    assert.doesNotThrow(() => {
        settingsHandlers.initialize({
            SETTINGS_FILE: '/tmp/vcp-settings-noop.json',
            USER_AVATAR_FILE: '/tmp/vcp-avatar.png',
            AGENT_DIR: '/tmp/vcp-agents',
            settingsManager: emitter,
            agentConfigManager: {},
            mainWindow: undefined,
        });
        emitter.emit('settings-updated', { collapseFloatingNotifications: true }, 2);
        emitter.emit('settings-external-updated', { changed: true });
    });

    const emitterNull = new EventEmitter();
    emitterNull.getRevision = () => 1;
    assert.doesNotThrow(() => {
        settingsHandlers.initialize({
            SETTINGS_FILE: '/tmp/vcp-settings-noop-null.json',
            USER_AVATAR_FILE: '/tmp/vcp-avatar.png',
            AGENT_DIR: '/tmp/vcp-agents',
            settingsManager: emitterNull,
            agentConfigManager: {},
            getMainWindow: () => null,
        });
        emitterNull.emit('settings-updated', { collapseFloatingNotifications: true }, 3);
        emitterNull.emit('settings-external-updated', { changed: true });
    });
});

test('settingsHandlers resolves dynamically created mainWindow and guards destroyed states', async () => {
    const { settingsHandlers, handlers } = loadSettingsHandlers();
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vcp-settings-guard-'));
    const settingsFile = path.join(dir, 'settings.json');
    const manager = new SettingsManager(settingsFile);
    await manager.writeSettings({ collapseFloatingNotifications: false });

    let currentMainWindow = undefined;
    const sent = [];

    try {
        settingsHandlers.initialize({
            SETTINGS_FILE: settingsFile,
            USER_AVATAR_FILE: path.join(dir, 'user_avatar.png'),
            AGENT_DIR: path.join(dir, 'Agent'),
            settingsManager: manager,
            agentConfigManager: {},
            mainWindow: currentMainWindow,
            getMainWindow: () => currentMainWindow,
        });

        const saveSettings = handlers.get('save-settings');
        assert.equal(typeof saveSettings, 'function');

        // 1. 窗口尚未创建（undefined）时写盘并触发 settings-updated，不应读取 undefined.webContents 报错
        const firstSave = await saveSettings({}, { collapseFloatingNotifications: true });
        assert.equal(firstSave.success, true);
        assert.equal(sent.length, 0);

        // 2. 窗口创建后旁路保存与外部更新应正确同步，带 expectedRevision 的主渲染进程保存保持回声抑制
        let windowDestroyed = false;
        let contentsDestroyed = false;
        const mainWebContents = {
            isDestroyed: () => contentsDestroyed,
            send: (channel, payload) => sent.push({ channel, payload }),
        };
        currentMainWindow = {
            isDestroyed: () => windowDestroyed,
            webContents: mainWebContents,
        };

        const bypassSave = await saveSettings({ sender: mainWebContents }, { collapseNotificationSidebar: true });
        assert.equal(bypassSave.success, true);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].channel, 'settings-external-updated');
        assert.equal(sent[0].payload.settings.collapseNotificationSidebar, true);
        assert.equal(sent[0].payload.revision, manager.getRevision(bypassSave.settings));

        const trackedSave = await saveSettings(
            { sender: mainWebContents },
            { filterEnabled: true, expectedRevision: manager.getRevision(bypassSave.settings) }
        );
        assert.equal(trackedSave.success, true);
        assert.equal(sent.length, 1);

        manager.emit('settings-external-updated', { source: 'disk' });
        assert.equal(sent.length, 2);
        assert.equal(sent[1].channel, 'settings-external-updated');

        // 3. 窗口或 webContents 已销毁 / 缺失时安全跳过
        contentsDestroyed = true;
        const afterContentsDestroyed = await saveSettings({}, { collapseFloatingNotifications: false });
        assert.equal(afterContentsDestroyed.success, true);
        assert.equal(sent.length, 2);

        windowDestroyed = true;
        contentsDestroyed = false;
        const afterWindowDestroyed = await saveSettings({}, { collapseFloatingNotifications: true });
        assert.equal(afterWindowDestroyed.success, true);
        assert.equal(sent.length, 2);

        currentMainWindow = { isDestroyed: () => false, webContents: null };
        manager.emit('settings-external-updated', { source: 'missing-contents' });
        assert.equal(sent.length, 2);
    } finally {
        await manager.stopExternalWatcher?.();
        await fs.promises.rm(dir, { recursive: true, force: true });
    }
});
