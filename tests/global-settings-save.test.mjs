import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

test('global settings saves the server URL once with canonical presentation', async () => {
    const root = process.cwd();
    const mainHtml = fs.readFileSync(path.join(root, 'main.html'), 'utf8');
    const source = new JSDOM(mainHtml, { url: 'https://vcpchat.local/' });
    const dom = new JSDOM('<!doctype html><html data-ui-mode="next"><body></body></html>', {
        url: 'https://vcpchat.local/',
    });
    const template = source.window.document.getElementById('globalSettingsModalTemplate');
    dom.window.document.body.appendChild(dom.window.document.importNode(template.content, true));

    const previousGlobals = {};
    for (const name of ['window', 'document', 'CustomEvent']) {
        previousGlobals[name] = globalThis[name];
    }
    Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        CustomEvent: dom.window.CustomEvent,
    });

    let resolveSave;
    let saveCalls = 0;
    let savedPayload;
    let normalizeMode;
    const savePromise = new Promise(resolve => { resolveSave = resolve; });
    dom.window.chatAPI = {
        saveSettings(payload) {
            saveCalls += 1;
            savedPayload = payload;
            return savePromise;
        },
        async saveRustAssistantConfig() { return { success: true }; },
        connectVCPLog() {},
        disconnectVCPLog() {},
    };
    dom.window.VCPAppearance = {
        normalize(profile, mode) {
            normalizeMode = mode;
            return profile;
        },
        commit: profile => profile,
    };
    dom.window.normalizeChatPresentationMode = () => 'bubble';

    let currentSettings = {};
    const deps = {
        refs: { globalSettings: { get: () => currentSettings, set: value => { currentSettings = value; } } },
        getCroppedFile: () => null,
        setCroppedFile() {},
        uiHelperFunctions: { showToastNotification() {}, closeModal() {} },
        settingsManager: { completeVcpUrl: url => url },
        normalizeChatPresentationMode: () => 'bubble',
        applyChatPresentationMode: async () => ({ success: true, mode: 'bubble' }),
        applyChatBubbleLayoutSettings() {},
    };
    const form = dom.window.document.getElementById('globalSettingsForm');
    // M4：静态设置标记退役，保存链测试先按运行时同一路径把分区渲染出来。
    const { applySchemaSurface } = await import(
        `${pathToFileURL(path.join(root, 'modules/settings/schema-surface.js')).href}?save-regression=${Date.now()}`
    );
    applySchemaSurface(form, dom.window.document);
    dom.window.document.getElementById('vcpServerUrl').value = 'http://localhost:6005';

    try {
        const moduleUrl = `${pathToFileURL(path.join(root, 'modules/global-settings-manager.js')).href}?save-regression=${Date.now()}`;
        const { handleSaveGlobalSettings } = await import(moduleUrl);
        const event = { preventDefault() {}, currentTarget: form };
        const firstSave = handleSaveGlobalSettings(event, deps);
        await handleSaveGlobalSettings(event, deps);

        assert.equal(saveCalls, 1, 'an in-flight form cannot submit twice');
        assert.equal(normalizeMode, 'next', 'appearance normalization uses the canonical mode');
        assert.equal(savedPayload.vcpServerUrl, 'http://localhost:6005');
        assert.equal(form.dataset.globalSettingsSaving, 'true');

        resolveSave({ success: true });
        await firstSave;
        assert.equal(form.dataset.globalSettingsSaving, undefined, 'the submit lock is released after completion');

        dom.window.chatAPI.saveSettings = () => new Promise(() => {});
        deps.saveTimeoutMs = 5;
        await assert.rejects(
            handleSaveGlobalSettings(event, deps),
            /保存设置超时/,
            'a permanently pending save must become a recoverable terminal state'
        );
        assert.equal(form.dataset.globalSettingsSaving, undefined, 'timeout must release the submit lock');
    } finally {
        for (const [name, value] of Object.entries(previousGlobals)) {
            if (value === undefined) delete globalThis[name];
            else globalThis[name] = value;
        }
        dom.window.close();
        source.window.close();
    }
});

test('global settings auto-rebases non-overlapping SETTINGS_CONFLICT and syncs revision on overlapping conflict', async () => {
    const root = process.cwd();
    const mainHtml = fs.readFileSync(path.join(root, 'main.html'), 'utf8');
    const source = new JSDOM(mainHtml, { url: 'https://vcpchat.local/' });
    const dom = new JSDOM('<!doctype html><html data-ui-mode="next"><body></body></html>', {
        url: 'https://vcpchat.local/',
    });
    const template = source.window.document.getElementById('globalSettingsModalTemplate');
    dom.window.document.body.appendChild(dom.window.document.importNode(template.content, true));

    const previousGlobals = {};
    for (const name of ['window', 'document', 'CustomEvent']) {
        previousGlobals[name] = globalThis[name];
    }
    Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        CustomEvent: dom.window.CustomEvent,
    });

    const toasts = [];
    const saveCalls = [];
    const resyncEvents = [];
    dom.window.addEventListener('global-settings-updated', event => {
        resyncEvents.push(event.detail);
    });
    dom.window.VCPAppearance = {
        normalize: profile => profile,
        commit: profile => profile,
    };
    dom.window.normalizeChatPresentationMode = () => 'bubble';

    let currentSettings = { vcpServerUrl: 'http://old:6005', currentThemeMode: 'dark' };
    const deps = {
        refs: { globalSettings: { get: () => currentSettings, set: value => { currentSettings = value; } } },
        getCroppedFile: () => null,
        setCroppedFile() {},
        uiHelperFunctions: {
            showToastNotification(msg, type) { toasts.push({ msg, type }); },
            closeModal() {},
        },
        settingsManager: { completeVcpUrl: url => url },
        normalizeChatPresentationMode: () => 'bubble',
        applyChatPresentationMode: async () => ({ success: true, mode: 'bubble' }),
        applyChatBubbleLayoutSettings() {},
    };
    const form = dom.window.document.getElementById('globalSettingsForm');
    form.dataset.vcpSettingsRevision = 'rev-1';
    const { applySchemaSurface, schemaSurfaceSections } = await import(
        `${pathToFileURL(path.join(root, 'modules/settings/schema-surface.js')).href}?save-conflict=${Date.now()}`
    );
    const { collectSettings } = await import(
        `${pathToFileURL(path.join(root, 'modules/settings/value-semantics.js')).href}?save-conflict=${Date.now()}`
    );
    applySchemaSurface(form, dom.window.document);
    dom.window.document.getElementById('vcpServerUrl').value = 'http://old:6005';
    currentSettings = {
        ...collectSettings(schemaSurfaceSections(), {
            doc: dom.window.document,
            currentSettings: {},
            settingsManager: deps.settingsManager,
            getAppearance: () => dom.window.VCPAppearance,
            normalizeChatPresentationMode: deps.normalizeChatPresentationMode,
        }),
        vcpServerUrl: 'http://old:6005',
        currentThemeMode: 'dark',
    };

    try {
        const moduleUrl = `${pathToFileURL(path.join(root, 'modules/global-settings-manager.js')).href}?save-conflict=${Date.now()}`;
        const { handleSaveGlobalSettings } = await import(moduleUrl);
        const event = { preventDefault() {}, currentTarget: form };

        // 1) 非重叠冲突：磁盘仅改了 currentThemeMode 与 appearanceProfile.density，用户改了 vcpServerUrl -> 应自动重放成功且保留磁盘新外观，不触发版本冲突弹窗
        dom.window.document.getElementById('vcpServerUrl').value = 'http://new:6005';
        const diskUpdatedSettings = {
            ...currentSettings,
            currentThemeMode: 'light',
            appearanceProfile: { ...(currentSettings.appearanceProfile || {}), density: 'compact' },
        };
        dom.window.chatAPI = {
            async saveSettings(payload) {
                saveCalls.push(payload);
                if (payload.expectedRevision === 'rev-1') {
                    return {
                        success: false,
                        status: 'conflict',
                        code: 'SETTINGS_CONFLICT',
                        currentRevision: 'rev-2',
                        settings: diskUpdatedSettings,
                        error: 'Settings changed since it was read',
                    };
                }
                return { success: true, status: 'success', currentRevision: 'rev-3' };
            },
            async saveRustAssistantConfig() { return { success: true }; },
            connectVCPLog() {},
            disconnectVCPLog() {},
        };

        await handleSaveGlobalSettings(event, deps);
        assert.equal(saveCalls.length, 2);
        assert.equal(saveCalls[1].expectedRevision, 'rev-2');
        assert.equal(saveCalls[1].vcpServerUrl, 'http://new:6005');
        assert.equal(saveCalls[1].appearanceProfile, undefined, '非重叠重放不得拿未同步表单里的旧 appearanceProfile 覆盖磁盘新值');
        assert.equal(currentSettings.appearanceProfile?.density, 'compact');
        assert.equal(toasts.some(t => t.msg.includes('版本冲突')), false);
        assert.ok(resyncEvents.some(detail => detail.source === 'settings-conflict-resync' && detail.revision === 'rev-2'));

        // 2) 重叠冲突：磁盘也改了 vcpServerUrl -> 应弹窗并把当前最新配置与 revision 真正同步，重试即可成功
        saveCalls.length = 0;
        toasts.length = 0;
        form.dataset.vcpSettingsRevision = 'rev-3';
        currentSettings = { vcpServerUrl: 'http://new:6005', currentThemeMode: 'light' };
        dom.window.document.getElementById('vcpServerUrl').value = 'http://local-edit:6005';
        dom.window.chatAPI.saveSettings = async payload => {
            saveCalls.push(payload);
            if (payload.expectedRevision === 'rev-3') {
                return {
                    success: false,
                    status: 'conflict',
                    code: 'SETTINGS_CONFLICT',
                    currentRevision: 'rev-4',
                    settings: { vcpServerUrl: 'http://external-edit:6005', currentThemeMode: 'light' },
                    error: 'Settings changed since it was read',
                };
            }
            return { success: true, status: 'success', currentRevision: 'rev-5' };
        };

        await handleSaveGlobalSettings(event, deps);
        assert.equal(saveCalls.length, 1);
        assert.equal(toasts.some(t => t.msg.includes('设置发生版本冲突，已重新同步最新配置，请重试保存')), true);
        assert.equal(form.dataset.vcpSettingsRevision, 'rev-4');
        assert.equal(currentSettings.vcpServerUrl, 'http://external-edit:6005');

        await handleSaveGlobalSettings(event, deps);
        assert.equal(saveCalls.length, 2);
        assert.equal(saveCalls[1].expectedRevision, 'rev-4');
        assert.equal(saveCalls[1].vcpServerUrl, 'http://local-edit:6005');
    } finally {
        for (const [name, value] of Object.entries(previousGlobals)) {
            if (value === undefined) delete globalThis[name];
            else globalThis[name] = value;
        }
        dom.window.close();
        source.window.close();
    }
});

test('global settings syncs server-generated mobileHubToken back into committed state and form control', async () => {
    const root = process.cwd();
    const mainHtml = fs.readFileSync(path.join(root, 'main.html'), 'utf8');
    const source = new JSDOM(mainHtml, { url: 'https://vcpchat.local/' });
    const dom = new JSDOM('<!doctype html><html data-ui-mode="next"><body></body></html>', {
        url: 'https://vcpchat.local/',
    });
    const template = source.window.document.getElementById('globalSettingsModalTemplate');
    dom.window.document.body.appendChild(dom.window.document.importNode(template.content, true));

    const previousGlobals = {};
    for (const name of ['window', 'document', 'CustomEvent']) {
        previousGlobals[name] = globalThis[name];
    }
    Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        CustomEvent: dom.window.CustomEvent,
    });

    const generatedToken = 'autoGeneratedMobileHubToken_1234567890abcdef';
    dom.window.chatAPI = {
        async saveSettings(payload) {
            return {
                success: true,
                status: 'success',
                currentRevision: 'rev-hub-1',
                settings: {
                    ...payload,
                    mobileHubEnabled: true,
                    mobileHubBindHost: '0.0.0.0',
                    mobileHubPort: 5976,
                    mobileHubToken: generatedToken,
                },
            };
        },
        async saveRustAssistantConfig() { return { success: true }; },
        connectVCPLog() {},
        disconnectVCPLog() {},
    };
    dom.window.VCPAppearance = {
        normalize: profile => profile,
        commit: profile => profile,
    };
    dom.window.normalizeChatPresentationMode = () => 'bubble';

    let currentSettings = { mobileHubEnabled: false, mobileHubToken: '' };
    const deps = {
        refs: { globalSettings: { get: () => currentSettings, set: value => { currentSettings = value; } } },
        getCroppedFile: () => null,
        setCroppedFile() {},
        uiHelperFunctions: { showToastNotification() {}, closeModal() {} },
        settingsManager: { completeVcpUrl: url => url },
        normalizeChatPresentationMode: () => 'bubble',
        applyChatPresentationMode: async () => ({ success: true, mode: 'bubble' }),
        applyChatBubbleLayoutSettings() {},
    };
    const form = dom.window.document.getElementById('globalSettingsForm');
    form.dataset.vcpAutosaveSubmission = 'true';
    const { applySchemaSurface } = await import(
        `${pathToFileURL(path.join(root, 'modules/settings/schema-surface.js')).href}?hub-token-sync=${Date.now()}`
    );
    applySchemaSurface(form, dom.window.document);
    dom.window.document.getElementById('mobileHubEnabled').checked = true;
    assert.equal(dom.window.document.getElementById('mobileHubToken'), null);

    try {
        const moduleUrl = `${pathToFileURL(path.join(root, 'modules/global-settings-manager.js')).href}?hub-token-sync=${Date.now()}`;
        const { handleSaveGlobalSettings } = await import(moduleUrl);
        await handleSaveGlobalSettings({ preventDefault() {}, currentTarget: form }, deps);

        assert.equal(currentSettings.mobileHubToken, generatedToken);
    } finally {
        for (const [name, value] of Object.entries(previousGlobals)) {
            if (value === undefined) delete globalThis[name];
            else globalThis[name] = value;
        }
        dom.window.close();
        source.window.close();
    }
});
