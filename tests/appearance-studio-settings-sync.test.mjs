import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';

const SettingsManager = (await import('../modules/utils/appSettingsManager.js')).default;
const { applySchemaSurface } = await import('../modules/settings/schema-surface.js');
const { claimSaveCoordinator } = await import('../modules/ui-system/settings/save-coordinator.js');
const { mountSettingsAutosave } = await import('../modules/ui-system/settings/autosave.js');
const { createSettingsUiService } = await import('../modules/uiux/generated/adapters/settings.js');
const { createMainChatSettingsOwner } = await import('../modules/renderer/mainChatSettingsOwner.js');

test('appearance-studio 打开、切换预设/选项并保存时，不误触 globalSettingsForm 自动保存或 CAS 版本冲突', async () => {
    const root = process.cwd();
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'vcp-appearance-studio-sync-'));
    const settingsFile = path.join(dir, 'settings.json');
    const manager = new SettingsManager(settingsFile);
    const initialDisk = await manager.readSettings();
    await manager.writeSettings(initialDisk);
    let initialRevision = manager.getRevision(await manager.readSettings({ fresh: true }));

    const mainHtml = fs.readFileSync(path.join(root, 'main.html'), 'utf8');
    const sourceDom = new JSDOM(mainHtml, { url: 'https://vcpchat.local/' });
    const dom = new JSDOM('<!doctype html><html data-ui-mode="next"><body><div id="appearanceHost"></div></body></html>', {
        url: 'https://vcpchat.local/',
        runScripts: 'outside-only',
    });
    const template = sourceDom.window.document.getElementById('globalSettingsModalTemplate');
    dom.window.document.body.appendChild(dom.window.document.importNode(template.content, true));

    const previousGlobals = {};
    for (const name of ['window', 'document', 'CustomEvent', 'Event', 'HTMLElement', 'Element', 'Node']) {
        previousGlobals[name] = globalThis[name];
    }
    Object.assign(globalThis, {
        window: dom.window,
        document: dom.window.document,
        CustomEvent: dom.window.CustomEvent,
        Event: dom.window.Event,
        HTMLElement: dom.window.HTMLElement,
        Element: dom.window.Element,
        Node: dom.window.Node,
    });

    const toasts = [];
    const presentationCalls = [];
    let formSubmitCount = 0;
    let externalUpdateListener = null;
    let savingTracked = false;

    manager.on('settings-updated', (settings, revision) => {
        if (!savingTracked) {
            externalUpdateListener?.({ settings, revision });
        }
    });

    const settingsOwner = createMainChatSettingsOwner({ initial: initialDisk });
    const form = dom.window.document.getElementById('globalSettingsForm');
    applySchemaSurface(form, dom.window.document);

    dom.window.VCPUIUX = { createSettingsUiService };
    dom.window.VCPAppearance = {
        normalize: profile => ({ ...profile }),
        apply: () => {},
        commit: profile => ({ ...profile }),
        getRevision: () => 1,
    };
    dom.window.uiManager = { applyTheme: () => {} };
    dom.window.uiHelperFunctions = {
        showToastNotification(msg, type) { toasts.push({ msg, type }); },
        closeModal() {},
    };
    dom.window.chatAPI = {
        async loadSettings() {
            const current = await manager.readSettings({ fresh: true });
            return { ...current, __vcpSettingsRevision: manager.getRevision(current) };
        },
        async saveSettings(payload) {
            const {
                expectedRevision,
                operationId,
                __vcpSettingsOps,
                __vcpSettingsOperationId,
                ...rest
            } = payload || {};
            delete rest.__vcpSettingsPatch;
            const updater = Array.isArray(__vcpSettingsOps) ? { __vcpSettingsOps } : rest;
            const isTracked = expectedRevision !== undefined;
            if (isTracked) savingTracked = true;
            try {
                return await manager.updateSettings(updater, {
                    expectedRevision,
                    operationId: operationId || __vcpSettingsOperationId,
                });
            } finally {
                if (isTracked) savingTracked = false;
            }
        },
        onSettingsExternalUpdated(listener) {
            externalUpdateListener = listener;
            return () => { externalUpdateListener = null; };
        },
        async getThemes() { return []; },
        setThemeMode(mode) {
            void manager.updateSettings(settings => ({ ...settings, currentThemeMode: mode, themeLastUpdated: Date.now() }));
        },
        setTheme(mode) {
            void manager.updateSettings(settings => ({ ...settings, currentThemeMode: mode, themeLastUpdated: Date.now() }));
        },
        async saveRustAssistantConfig() { return { success: true }; },
        connectVCPLog() {},
        disconnectVCPLog() {},
    };

    const { handleSaveGlobalSettings } = await import(
        `${pathToFileURL(path.join(root, 'modules/global-settings-manager.js')).href}?studio=${Date.now()}`
    );
    const deps = {
        refs: { globalSettings: settingsOwner.ref },
        getCroppedFile: () => null,
        setCroppedFile() {},
        uiHelperFunctions: dom.window.uiHelperFunctions,
        settingsManager: { completeVcpUrl: url => url },
        normalizeChatPresentationMode: mode => mode || 'bubble',
        applyChatPresentationMode: async mode => ({ success: true, mode }),
        applyChatBubbleLayoutSettings() {},
    };
    form.addEventListener('submit', e => {
        formSubmitCount += 1;
        void handleSaveGlobalSettings(e, deps);
    });

    const coordinator = claimSaveCoordinator(form);
    mountSettingsAutosave(dom.window.document.getElementById('globalSettingsModal'), form);
    const owners = await import(
        `${pathToFileURL(path.join(root, 'modules/ui-system/typed-field-owners.js')).href}?studio=${Date.now()}`
    );
    const typedService = owners.ensureTypedSettingsService();
    // 让异步 loadSettings 完成初始 revision 灌注
    for (let i = 0; i < 50 && coordinator.getSnapshot().durableRevision !== initialRevision; i += 1) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(coordinator.getSnapshot().durableRevision, initialRevision);

    // 挂载 appearance-studio.js
    dom.window.eval(fs.readFileSync(path.join(root, 'modules/ui-system/appearance-studio.js'), 'utf8'));
    dom.window.dispatchEvent(new dom.window.CustomEvent('vcp-appearance-studio-configure', {
        detail: {
            settings: settingsOwner,
            appearance: dom.window.VCPAppearance,
            uiManager: dom.window.uiManager,
            uiHelper: dom.window.uiHelperFunctions,
            presentation: {
                normalize: mode => mode || 'bubble',
                apply: async (mode, opts) => {
                    presentationCalls.push({ mode, opts });
                    return { success: true, mode };
                },
            },
        },
    }));

    const host = dom.window.document.getElementById('appearanceHost');
    const studioHandle = dom.window.VCPAppearanceStudio.mount(host);
    assert.ok(studioHandle);

    // 监听表单是否收到不该存在的冒泡 change
    let formChangeEvents = 0;
    form.addEventListener('change', () => { formChangeEvents += 1; });

    try {
        // 1. 在工作台点击“极简”预设并点击“应用”
        const minimalBtn = host.querySelector('[data-appearance-preset="minimal"]');
        assert.ok(minimalBtn);
        minimalBtn.click();
        await new Promise(resolve => setTimeout(resolve, 20));
        const saveBtn = host.querySelector('[data-studio-save]');
        assert.ok(saveBtn && !saveBtn.disabled);
        saveBtn.click();
        await new Promise(resolve => setTimeout(resolve, 60));

        // 等超过 autosave 400ms 防抖窗口，确认没有任何意外的表单提交或版本冲突弹窗
        await new Promise(resolve => setTimeout(resolve, 480));

        assert.equal(formChangeEvents, 0, 'syncSettingsControls 不得派发冒泡 change 到全局设置表单');
        assert.equal(formSubmitCount, 0, '外观工作台保存不得误触 legacy-autosave 整表提交');
        assert.equal(form.dataset.vcpSettingsDirty, undefined, '全局设置表单不得被误标脏');
        assert.equal(form.dataset.vcpSettingsConflict, undefined, '不得误报外部修改冲突');
        assert.equal(toasts.some(t => t.msg.includes('版本冲突')), false, '不得弹出版本冲突提示');
        assert.equal(toasts.some(t => t.msg.includes('外观与布局已应用')), true);

        const afterStudioRevision = manager.getRevision(await manager.readSettings({ fresh: true }));
        assert.notEqual(afterStudioRevision, initialRevision);
        assert.equal(coordinator.getSnapshot().durableRevision, afterStudioRevision,
            '外观工作台保存后 typed/coordinator 的 revision 必须已同步到最新磁盘版本');

        // 2. 切换主题显示模式并保存（会触发异步 setTheme 写 themeLastUpdated），等待内部广播同步 revision
        const lightThemeBtn = host.querySelector('[data-appearance-key="themeMode"][data-appearance-value="light"]');
        assert.ok(lightThemeBtn);
        lightThemeBtn.click();
        await new Promise(resolve => setTimeout(resolve, 20));
        saveBtn.click();
        await new Promise(resolve => setTimeout(resolve, 100));

        const afterThemeRevision = manager.getRevision(await manager.readSettings({ fresh: true }));
        assert.notEqual(afterThemeRevision, afterStudioRevision);
        assert.equal(coordinator.getSnapshot().durableRevision, afterThemeRevision,
            '异步 setTheme 写盘后必须通过 settings-updated 自动同步到最新 revision');

        // 3. 紧接着在全局设置表单修改任意字段并保存，必须一次性成功
        dom.window.document.getElementById('vcpServerUrl').value = 'http://127.0.0.1:6005';
        const submitResult = await handleSaveGlobalSettings({ preventDefault() {}, currentTarget: form }, deps);
        void submitResult;
        assert.equal(toasts.some(t => t.msg.includes('版本冲突')), false);
        const finalDisk = await manager.readSettings({ fresh: true });
        assert.equal(finalDisk.vcpServerUrl, 'http://127.0.0.1:6005');
        assert.equal(finalDisk.chatPresentationMode, 'messenger');
        assert.equal(finalDisk.currentThemeMode, 'light');
    } finally {
        await studioHandle.dispose();
        await typedService?.dispose?.();
        await coordinator.dispose();
        dom.window.close();
        sourceDom.window.close();
        for (const [name, value] of Object.entries(previousGlobals)) {
            if (value === undefined) delete globalThis[name];
            else globalThis[name] = value;
        }
        await fs.promises.rm(dir, { recursive: true, force: true });
    }
});
