/**
 * This module handles the logic for saving global settings.
 */
import { collectSettings } from './settings/value-semantics.js';
import { schemaSurfaceSections } from './settings/schema-surface.js';

export function handleSaveGlobalSettings(e, deps) {
    e.preventDefault();
    const settingsForm = e.currentTarget || document.getElementById('globalSettingsForm');
    if (settingsForm && settingsForm.dataset.vcpAutosaveSubmission !== 'true') {
        settingsForm.dispatchEvent(new CustomEvent('vcp-settings-manual-save-start'));
    }
    if (settingsForm?.dataset.globalSettingsSaving === 'true') {
        // The legacy autosave state machine unlocks only on a
        // `vcp-settings-save-result` event. Returning silently here wedged that
        // machine on 保存中… forever and made the close-time flush drop the
        // edit. Publish an explicit outcome instead of dropping it.
        //
        // This is *not* a terminal failure: the in-flight save still owns the
        // outcome and will publish its own result. `inflight: true` marks the
        // event as a merge notice so consumers keep waiting rather than
        // flipping the status bar to 失败 and immediately re-submitting.
        settingsForm?.dispatchEvent(new CustomEvent('vcp-settings-save-result', {
            detail: {
                success: false,
                status: 'inflight',
                error: '已有保存任务进行中，请稍后重试',
                owner: 'global-settings-concurrent-guard',
                inflight: true,
            }
        }));
        return;
    }
    if (settingsForm) settingsForm.dataset.globalSettingsSaving = 'true';

    // A real submit supersedes any pending legacy debounce. Without this
    // boundary, the explicit save can close the modal and the old timer then
    // starts a second save against a torn-down surface.

    return saveGlobalSettings(deps, settingsForm).catch(error => {
        // Exceptions (notably the bounded IPC timeout) are terminal outcomes
        // for the autosave consumer too. Publish the same failure contract as
        // an explicit `{ success: false }` result before releasing the lock.
        settingsForm?.dispatchEvent(new CustomEvent('vcp-settings-save-result', {
            detail: { success: false, status: error?.code === 'SETTINGS_CONFLICT' ? 'conflict' : 'failed', code: error?.code, operationId: settingsForm?.dataset.vcpSettingsOperationId, error: error?.message || String(error) }
        }));
        throw error;
    }).finally(() => {
        if (settingsForm) delete settingsForm.dataset.globalSettingsSaving;
    });
}

function awaitWithTimeout(value, timeoutMs) {
    const duration = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15000;
    let timer;
    return Promise.race([
        Promise.resolve(value),
        new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error(`保存设置超时（${duration}ms）`)), duration);
        }),
    ]).finally(() => clearTimeout(timer));
}

function buildSettingsPatch(before, after) {
    if (before && after && typeof before === 'object' && typeof after === 'object'
        && !Array.isArray(before) && !Array.isArray(after)) {
        const patch = {};
        for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
            if (!(key in after)) continue;
            const child = buildSettingsPatch(before[key], after[key]);
            if (child !== undefined) patch[key] = child;
        }
        return Object.keys(patch).length ? patch : undefined;
    }
    return Object.is(before, after) ? undefined : after;
}

function patchToOps(patch, prefix = []) {
    return Object.entries(patch || {}).flatMap(([key, value]) => {
        const path = [...prefix, key];
        return value && typeof value === 'object' && !Array.isArray(value)
            ? patchToOps(value, path)
            : [{ op: 'set', path, value }];
    });
}

function jsonEqual(left, right) {
    try { return JSON.stringify(left) === JSON.stringify(right); } catch { return Object.is(left, right); }
}

function changedPaths(before, after, prefix = []) {
    if (jsonEqual(before, after)) return [];
    const beforeObject = before && typeof before === 'object' && !Array.isArray(before);
    const afterObject = after && typeof after === 'object' && !Array.isArray(after);
    if (!beforeObject || !afterObject) return [prefix];
    const paths = [];
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        paths.push(...changedPaths(before[key], after[key], [...prefix, key]));
    }
    return paths.length ? paths : [prefix];
}

function pathsOverlap(left, right) {
    return left.every((part, index) => right[index] === part) || right.every((part, index) => left[index] === part);
}

function deepMerge(base, patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
    const output = base && typeof base === 'object' && !Array.isArray(base) ? { ...base } : {};
    for (const [key, value] of Object.entries(patch)) {
        output[key] = value && typeof value === 'object' && !Array.isArray(value)
            ? deepMerge(output[key], value)
            : value;
    }
    return output;
}

function isConflictResult(result) {
    const error = result?.error || '';
    return result?.status === 'conflict'
        || result?.code === 'SETTINGS_CONFLICT'
        || String(error).includes('Settings changed since it was read');
}

async function saveGlobalSettings(deps, settingsForm) {
    const chatAPI = window.chatAPI || window.electronAPI;
    const autosaveSubmission = settingsForm?.dataset.vcpAutosaveSubmission === 'true';
    const reportSaveResult = (success, error = '', status = success ? 'success' : 'failed', extra = {}) => {
        settingsForm?.dispatchEvent(new CustomEvent('vcp-settings-save-result', {
            detail: { success, status, operationId: settingsForm?.dataset.vcpSettingsOperationId, error: error || undefined, ...extra }
        }));
    };

    const {
        refs,
        messageRenderer,
        getCroppedFile,
        setCroppedFile,
        uiHelperFunctions,
        settingsManager,
        normalizeChatPresentationMode,
        applyChatPresentationMode,
        applyChatBubbleLayoutSettings,
        getAppearance = () => window.VCPAppearance
    } = deps;
    if (typeof normalizeChatPresentationMode !== 'function' || typeof applyChatPresentationMode !== 'function'
        || typeof applyChatBubbleLayoutSettings !== 'function') {
        throw new TypeError('Global settings save requires presentation and layout capabilities.');
    }
    const currentSettings = refs.globalSettings.get();

    // M5-a 值链路合一：settings.json 全量载荷由 schema 字段描述符的 save
    // 声明推导（value-semantics.collectSettings），与旧手写收集器逐键等价
    // （tests/settings-value-golden.test.mjs 金测为门禁）。锁/超时/结果事件
    // 契约不变；划词 patch、论坛凭据、头像仍是独立通道。
    const newSettings = collectSettings(schemaSurfaceSections(), {
        doc: document,
        currentSettings,
        settingsManager,
        getAppearance,
        normalizeChatPresentationMode,
    });

    const parseMultilineKeywords = (id) => {
        const value = document.getElementById(id)?.value || '';
        return value
            .split(/\r?\n|,|，|;|；/)
            .map(item => item.trim())
            .filter(Boolean);
    };

    // 处理规则模式选择
    const ruleMode = document.getElementById('rustRuleMode')?.value || 'none';
    const whitelist = ruleMode === 'whitelist' ? parseMultilineKeywords('rustWhitelistKeywords') : [];
    const blacklist = ruleMode === 'blacklist' ? parseMultilineKeywords('rustBlacklistKeywords') : [];
    const screenshotApps = parseMultilineKeywords('rustScreenshotApps');

    // 处理自定义阈值
    const enableCustomThresholds = document.getElementById('rustEnableCustomThresholds')?.checked || false;
    let runtimeThresholds = {
        minEventIntervalMs: 80,
        minDistance: 0,
        screenshotSuspendMs: 3000,
        clipboardConflictSuspendMs: 1000,
        clipboardCheckIntervalMs: 500
    };

    if (enableCustomThresholds) {
        runtimeThresholds = {
            minEventIntervalMs: Math.max(0, parseInt(document.getElementById('rustMinEventIntervalMs')?.value || 80, 10)),
            minDistance: Math.max(0, parseInt(document.getElementById('rustMinDistance')?.value || 0, 10)),
            screenshotSuspendMs: Math.max(0, parseInt(document.getElementById('rustScreenshotSuspendMs')?.value || 3000, 10)),
            clipboardConflictSuspendMs: Math.max(0, parseInt(document.getElementById('rustClipboardConflictSuspendMs')?.value || 1000, 10)),
            clipboardCheckIntervalMs: Math.max(50, parseInt(document.getElementById('rustClipboardCheckIntervalMs')?.value || 500, 10))
        };
    }

    const rustConfigPatch = {
        useRustAssistant: true,
        debugMode: document.getElementById('rustDebugMode')?.checked || false,
        whitelist: whitelist,
        blacklist: blacklist,
        screenshotApps: screenshotApps,
        runtimeThresholds: runtimeThresholds,
    };
 
     const userAvatarCropped = getCroppedFile('user');
    if (userAvatarCropped) {
        try {
            const arrayBuffer = await userAvatarCropped.arrayBuffer();
            const avatarSaveResult = await chatAPI.saveUserAvatar({
                name: userAvatarCropped.name,
                type: userAvatarCropped.type,
                buffer: arrayBuffer
            });
            if (avatarSaveResult.success) {
                newSettings.userAvatarUrl = avatarSaveResult.avatarUrl;
                const userAvatarPreview = document.getElementById('userAvatarPreview');
                userAvatarPreview.src = avatarSaveResult.avatarUrl;
                userAvatarPreview.style.display = 'block';
                
                // 移除 no-avatar 类，因为现在有头像了
                const userAvatarWrapper = userAvatarPreview?.closest('.agent-avatar-wrapper');
                if (userAvatarWrapper) {
                    userAvatarWrapper.classList.remove('no-avatar');
                }
                
                messageRenderer?.setUserAvatar(avatarSaveResult.avatarUrl);
                if (avatarSaveResult.needsColorExtraction && chatAPI?.saveAvatarColor) {
                    if (window.getDominantAvatarColor) {
                        window.getDominantAvatarColor(avatarSaveResult.avatarUrl).then(avgColor => {
                            if (avgColor) {
                                chatAPI.saveAvatarColor({ type: 'user', id: 'user_global', color: avgColor })
                                    .then((saveColorResult) => {
                                        if (saveColorResult && saveColorResult.success) {
                                            const current = refs.globalSettings.get();
                                            refs.globalSettings.set?.({ ...current, userAvatarCalculatedColor: avgColor });
                                            messageRenderer?.setUserAvatarColor(avgColor);
                                        } else {
                                            console.warn("Failed to save user avatar color:", saveColorResult?.error);
                                        }
                                    }).catch(err => console.error("Error saving user avatar color:", err));
                            }
                        });
                    }
                }
                setCroppedFile('user', null);
                document.getElementById('userAvatarInput').value = '';
            } else {
                const error = avatarSaveResult.error || '未知错误';
                reportSaveResult(false, `保存用户头像失败: ${error}`);
                uiHelperFunctions.showToastNotification(`保存用户头像失败: ${error}`, 'error');
                return;
            }
        } catch (readError) {
            const error = readError?.message || String(readError);
            reportSaveResult(false, `读取用户头像文件失败: ${error}`);
            uiHelperFunctions.showToastNotification(`读取用户头像文件失败: ${error}`, 'error');
            return;
        }
    }

    // 保存论坛配置 (forum.config.json)
    const adminUsername = document.getElementById('adminUsername')?.value?.trim() || '';
    const adminPassword = document.getElementById('adminPassword')?.value || '';
    const forumFieldOwnerMounted = settingsForm?.dataset.vcpTypedForumFieldOwnerMounted === 'true';
    if ((adminUsername || adminPassword) && !forumFieldOwnerMounted) {
        try {
            const forumConfig = {
                username: adminUsername,
                password: adminPassword,
                replyUsername: newSettings.userName || '用户',
                rememberCredentials: true
            };
            const forumService = window.VCPUISettingsBridge?.getForumConfigService?.();
            const forumResult = forumService?.save?.execute
                ? await forumService.save.execute(forumConfig)
                : await chatAPI.saveForumConfig(forumConfig);
            if (!forumResult?.success) {
                const error = forumResult?.error || '未知错误';
                reportSaveResult(false, `论坛配置保存失败: ${error}`);
                uiHelperFunctions.showToastNotification(`论坛配置保存失败: ${error}`, 'error');
                return;
            }
        } catch (forumErr) {
            const error = forumErr?.message || String(forumErr);
            reportSaveResult(false, `论坛配置保存失败: ${error}`);
            uiHelperFunctions.showToastNotification(`论坛配置保存失败: ${error}`, 'error');
            return;
        }
    }

    // A renderer must regain control when the main-process save never
    // settles. The underlying IPC call may still finish later, but its late
    // result cannot continue this operation because the bounded await has
    // already rejected and the form lock is released by the outer finally.
    const typedSettingsService = window.VCPUISettingsBridge?.getTypedService?.();
    let activeBaseSettings = currentSettings;
    let effectiveNewSettings = newSettings;
    const settingsPatch = buildSettingsPatch(activeBaseSettings, newSettings) || {};
    const executeSave = async (patch) => {
        const operationId = settingsForm?.dataset.vcpSettingsOperationId || `global-${Date.now().toString(36)}`;
        const savePayload = typedSettingsService?.save?.execute
            ? patch
            : { ...patch, __vcpSettingsOps: patchToOps(patch), __vcpSettingsOperationId: operationId, expectedRevision: settingsForm?.dataset.vcpSettingsRevision || undefined, operationId };
        const saveOperation = typedSettingsService?.save?.execute
            ? typedSettingsService.save.execute(savePayload)
            : chatAPI.saveSettings(savePayload);
        try {
            return await awaitWithTimeout(saveOperation, deps.saveTimeoutMs);
        } catch (error) {
            // A bounded UI timeout is a terminal owner transition. Invalidate the
            // typed command generation so a late IPC result cannot republish the
            // timed-out patch into SettingsRoot.
            typedSettingsService?.cancelPendingSaves?.();
            throw error;
        }
    };
    let result = await executeSave(settingsPatch);
    if (!result?.success && isConflictResult(result)) {
        const latestSettings = result?.settings && typeof result.settings === 'object'
            ? {
                ...(activeBaseSettings?.userAvatarUrl !== undefined && !('userAvatarUrl' in result.settings)
                    ? { userAvatarUrl: activeBaseSettings.userAvatarUrl }
                    : {}),
                ...result.settings,
            }
            : null;
        const latestRevision = result?.currentRevision;
        if (latestSettings) {
            refs.globalSettings.set?.(latestSettings);
        }
        if (settingsForm && latestRevision !== undefined) {
            settingsForm.dataset.vcpSettingsRevision = String(latestRevision);
        }
        if (latestSettings || latestRevision !== undefined) {
            window.dispatchEvent(new CustomEvent('global-settings-updated', {
                detail: {
                    ...(latestSettings ? { settings: latestSettings } : {}),
                    ...(latestRevision !== undefined ? { revision: latestRevision } : {}),
                    source: 'settings-conflict-resync',
                },
            }));
        }
        if (latestSettings && latestRevision !== undefined) {
            const externalChanges = changedPaths(activeBaseSettings, latestSettings);
            const localPaths = patchToOps(settingsPatch).map(operation => operation.path);
            const overlaps = localPaths.some(localPath => externalChanges.some(externalPath => pathsOverlap(localPath, externalPath)));
            if (!overlaps) {
                activeBaseSettings = latestSettings;
                // 只重放用户相对原基准真正改动的 settingsPatch，避免用未同步表单的全量快照覆盖磁盘非重叠变更
                effectiveNewSettings = deepMerge(latestSettings, settingsPatch);
                result = await executeSave(settingsPatch);
            }
        }
    }
    if (result?.success) {
        if (chatAPI?.saveRustAssistantConfig) {
            const rustService = window.VCPUISettingsBridge?.getRustAssistantService?.();
            const rustSaveResult = rustService?.save?.execute
                ? await rustService.save.execute(rustConfigPatch)
                : await chatAPI.saveRustAssistantConfig(rustConfigPatch);
            if (!rustSaveResult?.success) {
                const error = rustSaveResult?.error || '未知错误';
                reportSaveResult(false, `Rust助手配置保存失败: ${error}`);
                uiHelperFunctions.showToastNotification(`Rust助手配置保存失败: ${error}`, 'error');
                // Global settings are already durable, but the Rust capability
                // is a separate command boundary. Keep SettingsRoot open so
                // autosave can expose retry instead of closing on a partial
                // success.
                return;
            } else if (rustSaveResult.reconcile?.modeChanged) {
                const modeLabel = rustSaveResult.reconcile.mode === 'rust' ? 'Rust' : 'Disabled';
                const restartText = rustSaveResult.reconcile.restarted ? '并已热重启监听器' : '将在下次启用监听器时生效';
                uiHelperFunctions.showToastNotification(`划词监听已切换到 ${modeLabel} 实现，${restartText}`, 'success');
            }
        }

        try {
            effectiveNewSettings.appearanceProfile = getAppearance()?.commit(
                effectiveNewSettings.appearanceProfile,
                { uiMode: 'next', source: 'settings-save' }
            ) || effectiveNewSettings.appearanceProfile;
            const persistedSettings = result?.settings && typeof result.settings === 'object'
                ? result.settings
                : null;
            const committedSettings = persistedSettings
                ? {
                    ...activeBaseSettings,
                    ...effectiveNewSettings,
                    ...persistedSettings,
                    ...(activeBaseSettings?.userAvatarUrl !== undefined && !('userAvatarUrl' in persistedSettings)
                        ? { userAvatarUrl: activeBaseSettings.userAvatarUrl }
                        : {}),
                    ...(effectiveNewSettings.appearanceProfile !== undefined
                        ? { appearanceProfile: effectiveNewSettings.appearanceProfile }
                        : {}),
                }
                : { ...activeBaseSettings, ...effectiveNewSettings };
            if (persistedSettings && settingsForm) {
                for (const id of ['mobileHubBindHost', 'mobileHubPort', 'mobileHubToken']) {
                    const nextValue = persistedSettings[id];
                    if (nextValue === undefined || nextValue === null) continue;
                    const control = settingsForm.querySelector?.(`#${id}`) || document.getElementById(id);
                    if (!control) continue;
                    const nextText = String(nextValue);
                    const isFocused = document.activeElement === control;
                    if (!isFocused && control.value !== nextText) {
                        control.value = nextText;
                        control.dispatchEvent(new CustomEvent('vcp-uiux-sync'));
                    }
                }
            }
            refs.globalSettings.set?.(committedSettings);
            window.dispatchEvent(new CustomEvent('global-settings-updated', {
                detail: {
                    settings: committedSettings,
                    source: 'settings-save',
                    ...(result?.currentRevision !== undefined ? { revision: result.currentRevision } : {}),
                }
            }));
            if (typeof applyChatBubbleLayoutSettings === 'function') {
                applyChatBubbleLayoutSettings(committedSettings);
            }
            if (typeof applyChatPresentationMode === 'function') {
                // Typed settings controls may save a partial patch (for
                // example, the content-width choice only sends
                // enableWideChatLayout). Re-applying an undefined
                // presentation mode here would normalize to bubble and can
                // race the just-committed layout projection. Always use the
                // merged authoritative snapshot for this second pass.
                await applyChatPresentationMode(committedSettings.chatPresentationMode, {
                    persist: false,
                    preserveScroll: true,
                    source: 'global-settings'
                });
            }
        } catch (presentationError) {
            // Settings have already been written. Keep the dialog state
            // truthful and surface this as a post-save presentation warning,
            // rather than incorrectly reporting an unsaved form.
            console.error('[GlobalSettings] Saved, but applying presentation settings failed:', presentationError);
            uiHelperFunctions.showToastNotification(`设置已保存，但界面应用失败：${presentationError?.message || presentationError}`, 'warning');
        }
        reportSaveResult(true, '', 'success', { currentRevision: result?.currentRevision });
        delete settingsForm.dataset.vcpSettingsConflict;
        settingsForm?.removeAttribute?.('data-vcp-settings-conflict');
        if (!autosaveSubmission && settingsForm?.dataset.vcpAutosaveMounted !== 'true') {
            uiHelperFunctions.showToastNotification('全局设置已保存！部分设置（如通知URL/Key）可能需要重新连接生效。');
        }
        // Keep-open contract: avatar saves and autosave-initiated submissions
        // stay in the dialog — an autosave that slams the modal shut (and
        // tears the unified surface down mid-edit) is what white-screened the
        // settings page on every numeric commit.
        const keepOpenAfterSave = autosaveSubmission
            || settingsForm?.dataset.vcpKeepOpenAfterAvatarSave === 'true'
            || settingsForm?.dataset.vcpKeepOpenAfterSave === 'true';
        if (keepOpenAfterSave) {
            delete settingsForm.dataset.vcpKeepOpenAfterAvatarSave;
            delete settingsForm.dataset.vcpKeepOpenAfterSave;
        } else {
            uiHelperFunctions.closeModal('globalSettingsModal');
        }
        if (refs.globalSettings.get().vcpLogUrl && refs.globalSettings.get().vcpLogKey) {
             chatAPI.connectVCPLog(refs.globalSettings.get().vcpLogUrl, refs.globalSettings.get().vcpLogKey);
        } else {
             chatAPI.disconnectVCPLog();
             if (window.notificationRenderer) window.notificationRenderer.updateVCPLogStatus({ status: 'error', message: 'VCPLog未配置' }, document.getElementById('vcpLogConnectionStatus'));
        }
   } else {
       const error = result?.error || '保存接口未返回成功结果';
       const isConflict = isConflictResult(result);
       reportSaveResult(false, error, isConflict ? 'conflict' : 'failed', { code: result?.code, currentRevision: result?.currentRevision });
       if (isConflict) {
           uiHelperFunctions.showToastNotification('设置发生版本冲突，已重新同步最新配置，请重试保存', 'warning');
       } else {
           uiHelperFunctions.showToastNotification(`保存全局设置失败: ${error}`, 'error');
       }
    }
}
