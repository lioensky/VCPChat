// modules/utils/settingsManager.js
const fs = require('fs-extra');
const nodeFs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { normalizePromptSettings } = require('../services/workspacePromptPlaceholders');
const { replaceFile } = require('./atomicReplace');
const { normalizeVcpServerUrl } = require('./vcpServerRoutes');

function generateMobileHubToken() {
    return crypto.randomBytes(32).toString('base64url');
}

class SettingsValidator {
    static validate(settings, defaultSettings) {
        const validated = { ...settings };
        let hasIssues = false;

        // 检查必要字段
        for (const [key, defaultValue] of Object.entries(defaultSettings)) {
            if (!(key in validated)) {
                validated[key] = defaultValue;
                hasIssues = true;
                console.log(`Added missing field: ${key}`);
            }

            // 类型检查 - 允许新添加的字段从 undefined 变为 null
            if (typeof validated[key] !== typeof defaultValue && defaultValue !== null) {
                validated[key] = defaultValue;
                hasIssues = true;
                console.log(`Fixed type for field: ${key}`);
            } else if (key.startsWith('lastOpen') && validated[key] === undefined) {
                // 确保新添加的 lastOpen... 字段在 settings.json 中不存在时，被正确初始化为 null
                validated[key] = null;
            }
        }

        validated.vcpServerUrl = normalizeVcpServerUrl(validated.vcpServerUrl);

        // 数值范围检查
        if (validated.sidebarWidth < 100 || validated.sidebarWidth > 800) {
            validated.sidebarWidth = 260;
            hasIssues = true;
        }

        const allowedChatPresentationModes = new Set(['bubble', 'panel', 'immersive', 'messenger']);
        if (!allowedChatPresentationModes.has(validated.chatPresentationMode)) {
            validated.chatPresentationMode = 'bubble';
            hasIssues = true;
            console.log('Fixed invalid chatPresentationMode');
        }

        if (validated.chatHeaderStyle !== 'classic' && validated.chatHeaderStyle !== 'capsule') {
            validated.chatHeaderStyle = 'classic';
            hasIssues = true;
        }

        if (!['auto', 'zh', 'en', 'yue', 'ja', 'ko'].includes(validated.localSttLanguage)) {
            validated.localSttLanguage = 'auto';
        }

        const allowedVoiceInputModes = new Set(['windows_voice_typing', 'right_alt_hold', 'local_sensevoice']);
        if (!allowedVoiceInputModes.has(validated.voiceInputMode)) {
            validated.voiceInputMode = 'windows_voice_typing';
            hasIssues = true;
            console.log('Fixed invalid voiceInputMode');
        }

        if (typeof validated.voiceInputShortcut !== 'string' || !validated.voiceInputShortcut.trim()) {
            validated.voiceInputShortcut = 'F7';
            hasIssues = true;
            console.log('Fixed invalid voiceInputShortcut');
        } else {
            validated.voiceInputShortcut = validated.voiceInputShortcut.trim().toUpperCase();
        }

        const initialIdle = Number(validated.mainChatVoiceInitialIdleTimeout);
        validated.mainChatVoiceInitialIdleTimeout = Number.isFinite(initialIdle)
            ? Math.min(12, Math.max(1, initialIdle))
            : 5.5;

        const quietTimeout = Number(validated.mainChatVoiceQuietTimeout);
        validated.mainChatVoiceQuietTimeout = Number.isFinite(quietTimeout)
            ? Math.min(15, Math.max(0.5, quietTimeout))
            : 2.5;

        if (typeof validated.mainChatVoiceClearPhrase !== 'string') {
            validated.mainChatVoiceClearPhrase = '';
            hasIssues = true;
        } else {
            validated.mainChatVoiceClearPhrase = validated.mainChatVoiceClearPhrase.trim();
        }

        if (typeof validated.mainChatVoiceSendPhrase !== 'string') {
            validated.mainChatVoiceSendPhrase = '';
            hasIssues = true;
        } else {
            validated.mainChatVoiceSendPhrase = validated.mainChatVoiceSendPhrase.trim();
        }

        if (
            validated.lastAttachmentDirectory !== null
            && typeof validated.lastAttachmentDirectory !== 'string'
        ) {
            validated.lastAttachmentDirectory = null;
            hasIssues = true;
            console.log('Fixed invalid lastAttachmentDirectory');
        }

        if ('speechRecognizerBrowserPath' in validated) {
            delete validated.speechRecognizerBrowserPath;
            hasIssues = true;
        }
        if ('speechRecognizerPagePath' in validated) {
            delete validated.speechRecognizerPagePath;
            hasIssues = true;
        }

        const allowedGpuPreferences = new Set(['auto', 'high-performance', 'low-power']);
        if (!allowedGpuPreferences.has(validated.gpuPreference)) {
            validated.gpuPreference = 'auto';
            hasIssues = true;
        }

        for (const modelKey of ['musicLyricsTranslateModel', 'desktopWidgetModel']) {
            if (typeof validated[modelKey] !== 'string') {
                validated[modelKey] = '';
                hasIssues = true;
            } else {
                const trimmedModel = validated[modelKey].trim();
                if (trimmedModel !== validated[modelKey]) {
                    validated[modelKey] = trimmedModel;
                    hasIssues = true;
                }
            }
        }

        const allowedStreamAnimationPresets = new Set(['slide-left', 'fade', 'rise', 'scale', 'none', 'custom']);
        if (!allowedStreamAnimationPresets.has(validated.streamAnimationPreset)) {
            validated.streamAnimationPreset = 'slide-left';
            hasIssues = true;
            console.log('Fixed invalid streamAnimationPreset');
        }

        const streamAnimationDurationMs = Number(validated.streamAnimationDurationMs);
        const normalizedStreamAnimationDurationMs = Number.isFinite(streamAnimationDurationMs)
            ? Math.min(2000, Math.max(100, Math.round(streamAnimationDurationMs / 50) * 50))
            : 500;
        if (normalizedStreamAnimationDurationMs !== validated.streamAnimationDurationMs) {
            validated.streamAnimationDurationMs = normalizedStreamAnimationDurationMs;
            hasIssues = true;
        }

        if (typeof validated.streamAnimationCustomCss !== 'string') {
            validated.streamAnimationCustomCss = '';
            hasIssues = true;
        } else if (validated.streamAnimationCustomCss.length > 4000) {
            validated.streamAnimationCustomCss = validated.streamAnimationCustomCss.slice(0, 4000);
            hasIssues = true;
        }

        const appearanceDefaults = defaultSettings.appearanceProfile;
        const appearanceOptions = {
            density: new Set(['compact', 'comfortable', 'relaxed']),
            toolPresentation: new Set(['legacy', 'compact', 'grouped', 'inline', 'summary', 'process']),
            toolExpansion: new Set(['attention', 'none', 'all']),

            radius: new Set(['square', 'small', 'medium', 'round', 'custom']),
            typography: new Set(['system', 'humanist', 'serif']),
            fontScale: new Set(['small', 'normal', 'large']),
            contentWidth: new Set(['full', 'centered']),
            wallpaperScope: new Set(['theme', 'panel', 'global']),
            surface: new Set(['solid', 'translucent', 'custom']),
            surfaceEffect: new Set(['vibrancy', 'mica', 'acrylic', 'liquid']),
            shellRadius: new Set(['tuned', 'follow', 'square', 'small', 'medium', 'round', 'custom']),
            composerRadius: new Set(['tuned', 'follow', 'square', 'small', 'medium', 'round', 'custom']),
            sidebarRadius: new Set(['tuned', 'follow', 'square', 'small', 'medium', 'round', 'custom']),
            cardRadius: new Set(['tuned', 'follow', 'square', 'small', 'medium', 'round', 'custom'])
        };
        const appearanceRanges = {
            sidebarRowHeight: { min: 38, max: 64 },
            sidebarAvatarSize: { min: 20, max: 52 },
            customRadius: { min: 0, max: 32 },
            surfaceOpacity: { min: 20, max: 100 },
            surfaceBlur: { min: 0, max: 40 },
            surfaceSaturation: { min: 50, max: 180 },
            surfaceBrightness: { min: 80, max: 120 },
            surfaceBorder: { min: 0, max: 100 },
            surfaceShadow: { min: 0, max: 100 },
            surfaceSheen: { min: 0, max: 100 }
        };
        if (!validated.appearanceProfile || typeof validated.appearanceProfile !== 'object' || Array.isArray(validated.appearanceProfile)) {
            validated.appearanceProfile = { ...appearanceDefaults };
            hasIssues = true;
        } else {
            const normalizedAppearance = {};
            for (const [key, allowed] of Object.entries(appearanceOptions)) {
                const value = validated.appearanceProfile[key];
                normalizedAppearance[key] = allowed.has(value) ? value : appearanceDefaults[key];
                if (normalizedAppearance[key] !== value) hasIssues = true;
            }
            for (const [key, range] of Object.entries(appearanceRanges)) {
                const parsed = Number(validated.appearanceProfile[key]);
                const fallback = appearanceDefaults[key];
                normalizedAppearance[key] = Number.isFinite(parsed)
                    ? Math.min(range.max, Math.max(range.min, Math.round(parsed)))
                    : fallback;
                if (normalizedAppearance[key] !== validated.appearanceProfile[key]) hasIssues = true;
            }
            const safeAvatarSize = Math.min(
                normalizedAppearance.sidebarAvatarSize,
                normalizedAppearance.sidebarRowHeight - 4
            );
            if (safeAvatarSize !== normalizedAppearance.sidebarAvatarSize) hasIssues = true;
            normalizedAppearance.sidebarAvatarSize = safeAvatarSize;
            validated.appearanceProfile = normalizedAppearance;
        }

        // 数组检查
        if (!Array.isArray(validated.networkNotesPaths)) {
            validated.networkNotesPaths = [];
            hasIssues = true;
        }

        // 工作区列表：只保留带有效 path 的条目，其余字段由 WorkspaceIndex 规范化。
        if (!Array.isArray(validated.workspaces)) {
            validated.workspaces = [];
            hasIssues = true;
        } else {
            const cleaned = validated.workspaces.filter(item => (
                item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()
            ));
            if (cleaned.length !== validated.workspaces.length) {
                validated.workspaces = cleaned;
                hasIssues = true;
            }
        }

        // {{VCPChatWorkSpace}} 占位符行为设置：非法字段回落默认值并钳制范围。
        const normalizedPromptSettings = normalizePromptSettings(validated.workspacePromptSettings);
        if (JSON.stringify(normalizedPromptSettings) !== JSON.stringify(validated.workspacePromptSettings)) {
            validated.workspacePromptSettings = normalizedPromptSettings;
            hasIssues = true;
        }

        if (!Array.isArray(validated.combinedItemOrder)) {
            validated.combinedItemOrder = [];
            hasIssues = true;
        }

        if (!Array.isArray(validated.agentOrder)) {
            validated.agentOrder = [];
            hasIssues = true;
        }

        if (!Array.isArray(validated.filterRules)) {
            validated.filterRules = [];
            hasIssues = true;
        }

        if (!Array.isArray(validated.toolAutoApprovalRules)) {
            validated.toolAutoApprovalRules = [];
            hasIssues = true;
        }

        const parsedMobileHubPort = Number(validated.mobileHubPort);
        if (!Number.isInteger(parsedMobileHubPort) || parsedMobileHubPort < 1 || parsedMobileHubPort > 65535) {
            validated.mobileHubPort = 5976;
            hasIssues = true;
        } else {
            validated.mobileHubPort = parsedMobileHubPort;
        }

        if (typeof validated.mobileHubBindHost !== 'string' || !validated.mobileHubBindHost.trim()) {
            validated.mobileHubBindHost = '0.0.0.0';
            hasIssues = true;
        } else {
            validated.mobileHubBindHost = validated.mobileHubBindHost.trim();
        }

        if (typeof validated.mobileHubToken !== 'string') {
            validated.mobileHubToken = '';
            hasIssues = true;
        } else {
            validated.mobileHubToken = validated.mobileHubToken.trim();
        }

        if (validated.mobileHubEnabled === true && !validated.mobileHubToken) {
            validated.mobileHubToken = generateMobileHubToken();
            hasIssues = true;
        }

        const parsedStopRetract = Number(validated.stopRetractSeconds);
        if (!Number.isFinite(parsedStopRetract)) {
            validated.stopRetractSeconds = 3;
            hasIssues = true;
        } else {
            const clampedStopRetract = Math.min(30, Math.max(0, parsedStopRetract));
            if (clampedStopRetract !== validated.stopRetractSeconds) {
                validated.stopRetractSeconds = clampedStopRetract;
                hasIssues = true;
            }
        }

        return { validated, hasIssues };
    }
}

const SESSION_KEYS = Object.freeze(['lastOpenItemId', 'lastOpenItemType', 'lastOpenTopicId', 'lastAttachmentDirectory']);

class SettingsManager extends EventEmitter {
    constructor(settingsPath) {
        super();
        this.settingsPath = settingsPath;
        this.sessionPath = path.join(path.dirname(settingsPath), 'session.json');
        this.queue = [];
        this.processing = false;
        this.cache = null;
        this.cacheTimestamp = 0;
        this.lockFile = settingsPath + '.lock';
        this.backupPath = settingsPath + '.backup';
        this.externalWatcher = null;
        this.externalWatchTimer = null;
        this.internalRevisions = new Set();

        // 默认设置模板
        this.defaultSettings = {
            sidebarWidth: 260,
            notificationsSidebarWidth: 300,
            userName: '用户',
            vcpServerUrl: '',
            vcpApiKey: '',
            vcpToolKey: '',
            vcpToolUrl: '',
            fileKey: '',
            vcpLogUrl: '',
            vcpLogKey: '',
            // Keep the settings-page default aligned with both topic-summary
            // request paths and the model picker placeholder.
            gpuPreference: 'auto',
            topicSummaryModel: 'gemini-2.5-flash-preview-05-20',
            mermaidRepairModel: '',
            enableInputOptimization: true,
            inputOptimizationModel: '',
            musicLyricsTranslateModel: '',
            desktopWidgetModel: '',
            enableContextCompaction: false,
            contextCompactionModel: '',
            contextCompactionFallbackModel: '',
            contextCompactionPrompt: '',
            contextCompactionSendPrompt: '',
            contextCompactionMainPrompt: '',
            networkNotesPaths: [],
            workspaces: [],
            activeWorkspaceId: null,
            workspacePromptSettings: { enabled: true, maxChars: 20000, maxDepth: 6 },
            filterEnabled: false,
            filterRules: [],
            toolAutoApprovalEnabled: false,
            toolAutoApprovalRules: [],
            enableSmoothStreaming: false,
            streamAnimationPreset: 'slide-left',
            streamAnimationDurationMs: 500,
            streamAnimationCustomCss: '',
            topicSwitchInstant: false,
            topicResumeReading: false,
            uiMode: 'next',
            showTopbarWeather: true,
            showComposerContextPressure: true,
            showHomeVisualBrand: true,
            showHomeVisualTagline: true,
            homeVisualTagline: '语义级打穿 AI、UI/UX、APP 与人类想象力的边界',
            appearanceProfile: {
                toolPresentation: 'legacy',
                toolExpansion: 'attention',

                density: 'comfortable',
                radius: 'small',
                typography: 'system',
                fontScale: 'normal',
                contentWidth: 'full',
                wallpaperScope: 'theme',
                sidebarRowHeight: 46,
                sidebarAvatarSize: 32,
                customRadius: 10,
                surface: 'translucent',
                surfaceEffect: 'vibrancy',
                surfaceOpacity: 68,
                surfaceBlur: 24,
                surfaceSaturation: 145,
                surfaceBrightness: 103,
                surfaceBorder: 32,
                surfaceShadow: 18,
                surfaceSheen: 18,
                shellRadius: 'tuned',
                composerRadius: 'tuned',
                sidebarRadius: 'tuned',
                cardRadius: 'tuned'
            },
            enableWideChatLayout: false,
            chatHeaderStyle: 'classic',
            chatPresentationMode: 'bubble',
            chatBubbleMaxWidthDefault: 82,
            chatBubbleMaxWidthNotifications: 90,
            chatBubbleMaxWidthNarrow: 85,
            chatBubbleMaxWidthWideDefault: 92,
            chatBubbleMaxWidthWideNotifications: 96,
            chatBubbleMaxWidthWideNarrow: 92,
            chatFontPreset: 'system',
            chatFontCustom: '',
            chatCodeFontPreset: 'consolas',
            chatCodeFontCustom: '',
            chatDiaryFontPreset: 'serif',
            chatDiaryFontCustom: '',
            chatToolFontPreset: 'system',
            chatToolFontCustom: '',
            terminalFontSize: 13,
            terminalColorScheme: 'follow',
            terminalPromptLine: false,
            enableUserChatBubbleUi: true,
            showUserMetaInChatBubbleUi: true,
            enableTurnNavigator: true,
            minChunkBufferSize: 1,
            smoothStreamIntervalMs: 25,
            assistantAgent: '',
            voiceMode: 'local',
            voiceInputMode: 'windows_voice_typing',
            localSttLanguage: 'auto',
            voiceInputShortcut: 'F7',
            mainChatVoiceInitialIdleTimeout: 5.5,
            mainChatVoiceQuietTimeout: 2.5,
            mainChatVoiceClearPhrase: '',
            mainChatVoiceSendPhrase: '',
            voiceLocalSettings: {
                sovitsUrl: '',
                sovitsKey: ''
            },
            voiceNetworkSettings: {
                providerUrl: '',
                providerKey: ''
            },
            enableDistributedServer: true,
            ChatDataServiceNotifyEnabled: true,
            ChatDataServiceTantivyEnabled: true,
            mobileHubEnabled: false,
            mobileHubPort: 5976,
            mobileHubBindHost: '0.0.0.0',
            mobileHubToken: '',
            agentMusicControl: false,
            musicInfoInjectionEnabled: true,
            enableDistributedServerLogs: false,
            enableVcpToolInjection: false,
            enableThoughtChainInjection: false,
            enableDesktopTaskNotification: false,
            stopRetractSeconds: 3,
            ragOverlaySettings: {
                enabled: true,
                passThrough: true,
                opacity: 0.9,
                bounds: null,
                useCustomBounds: false,
                notificationCategoryEnabled: false
            },
            lastOpenItemId: null,
            lastOpenItemType: null,
            lastOpenTopicId: null,
            lastAttachmentDirectory: null,
            combinedItemOrder: [],
            agentOrder: []
        };
    }

    async acquireLock(timeout = 5000) {
        const startTime = Date.now();
        const token = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        for (;;) {
            try {
                await fs.writeFile(this.lockFile, token, { flag: 'wx', encoding: 'utf8' });
                return token;
            } catch (error) {
                if (error?.code !== 'EEXIST') throw error;
                try {
                    const current = await fs.readFile(this.lockFile, 'utf8');
                    const [pidStr] = (current || '').split('-');
                    const pidNum = parseInt(pidStr, 10);
                    if (Number.isInteger(pidNum) && pidNum > 0) {
                        let isDead = false;
                        try {
                            process.kill(pidNum, 0);
                        } catch (err) {
                            if (err.code === 'ESRCH') isDead = true;
                        }
                        if (isDead) {
                            await fs.remove(this.lockFile).catch(() => {});
                            continue;
                        }
                    }
                } catch {}
                if (Date.now() - startTime > timeout) {
                    const busy = new Error('Settings lock acquisition timed out');
                    busy.code = 'SETTINGS_LOCK_BUSY';
                    throw busy;
                }
                await new Promise(resolve => setTimeout(resolve, 50));
            }
        }
    }

    async releaseLock(token) {
        if (!token) return;
        const current = await fs.readFile(this.lockFile, 'utf8').catch(() => null);
        if (current === token) await fs.remove(this.lockFile).catch(() => {});
    }

    parseSettings(text) {
        const settings = JSON.parse(text);
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
            throw new TypeError('Settings root must be an object.');
        }
        if (typeof settings.vcpServerUrl === 'string') {
            settings.vcpServerUrl = normalizeVcpServerUrl(settings.vcpServerUrl) || settings.vcpServerUrl;
        }
        if (settings.topicSummaryModel === undefined || settings.topicSummaryModel === null) {
            settings.topicSummaryModel = this.defaultSettings.topicSummaryModel;
        }
        if (typeof settings.mermaidRepairModel !== 'string') {
            settings.mermaidRepairModel = this.defaultSettings.mermaidRepairModel;
        }
        if (typeof settings.inputOptimizationModel !== 'string') {
            settings.inputOptimizationModel = this.defaultSettings.inputOptimizationModel;
        }
        if (typeof settings.musicLyricsTranslateModel !== 'string') {
            settings.musicLyricsTranslateModel = this.defaultSettings.musicLyricsTranslateModel;
        }
        if (typeof settings.desktopWidgetModel !== 'string') {
            settings.desktopWidgetModel = this.defaultSettings.desktopWidgetModel;
        }
        if (!['auto', 'high-performance', 'low-power'].includes(settings.gpuPreference)) {
            settings.gpuPreference = this.defaultSettings.gpuPreference;
        }
        delete settings.__vcpSettingsRevision;
        return settings;
    }

    async readSessionState() {
        try {
            return JSON.parse(await fs.readFile(this.sessionPath, 'utf8'));
        } catch {
            return null;
        }
    }

    async writeSessionState(sessionData) {
        if (!sessionData || typeof sessionData !== 'object') return;
        try {
            await replaceFile(this.sessionPath, `${JSON.stringify(sessionData, null, 2)}\n`);
        } catch (err) {
            console.warn('[SettingsManager] Failed to persist session.json:', err.message);
        }
    }

    // Called under the settings lock. Do not read/rotate durable settings or publish a workspace event.
    async persistSessionOperations(ops) {
        if (!Array.isArray(ops) || !ops.length || ops.some(op =>
            op?.op !== 'set' || !Array.isArray(op.path) || op.path.length !== 1 ||
            !SESSION_KEYS.includes(op.path[0]) || !(typeof op.value === 'string' || op.value === null))) {
            throw new TypeError('Invalid session-only operation');
        }
        let state;
        try {
            state = JSON.parse(await fs.readFile(this.sessionPath, 'utf8'));
            if (!state || typeof state !== 'object' || Array.isArray(state)) throw new TypeError('Invalid session state');
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            state = {};
        }
        for (const op of ops) state[op.path[0]] = op.value;
        await replaceFile(this.sessionPath, `${JSON.stringify(state, null, 2)}\n`);
        this.clearCache();
    }

    // Any parseable backup is a real earlier config; always better than defaults.
    async readBackup() {
        try { return this.parseSettings(await fs.readFile(this.backupPath, 'utf8')); }
        catch { return null; }
    }

    async readSettings({ fresh = false } = {}) {
        try {
            // 使用缓存机制减少文件读取
            const stats = await fs.stat(this.settingsPath).catch(() => null);
            if (!fresh && stats && this.cache && stats.mtimeMs <= this.cacheTimestamp) {
                return { ...this.cache };
            }
            const settings = this.parseSettings(await fs.readFile(this.settingsPath, 'utf8'));
            const session = await this.readSessionState();
            if (session && typeof session === 'object') {
                for (const key of SESSION_KEYS) {
                    if (key in session) settings[key] = session[key];
                }
            }
            this.cache = settings;
            this.cacheTimestamp = stats ? stats.mtimeMs : Date.now();
            return { ...settings };
        } catch (error) {
            const recovered = await this.readBackup();
            if (recovered) {
                console.warn(`Settings unreadable (${error.code || error.message}); recovered from backup.`);
                const session = await this.readSessionState();
                if (session && typeof session === 'object') {
                    for (const key of SESSION_KEYS) {
                        if (key in session) recovered[key] = session[key];
                    }
                }
                return { ...recovered };
            }
            // Read-only callers may display defaults; updates are guarded by readForUpdate().
            if (error.code === 'ENOENT') {
                const settings = { ...this.defaultSettings };
                const session = await this.readSessionState();
                for (const key of SESSION_KEYS) if (session && Object.hasOwn(session, key)) settings[key] = session[key];
                return settings;
            }
            console.error('Error reading settings and no valid backup:', error);
            throw new Error(`Settings file corrupted and no valid backup found: ${error.message}`);
        }
    }

    // Called under the settings lock. Never hands defaults to an updater unless this is a true first run.
    async readForUpdate() {
        let mainError;
        let base = null;
        try { base = this.parseSettings(await fs.readFile(this.settingsPath, 'utf8')); }
        catch (error) { mainError = error; }
        if (!base) {
            const recovered = await this.readBackup();
            if (recovered) {
                console.warn(`[SettingsManager] Durable update using backup; main read failed (${mainError?.code || mainError?.name || 'unknown'}).`);
                base = recovered;
            } else {
                const missing = mainError?.code === 'ENOENT';
                if (missing && !await fs.pathExists(this.backupPath)) {
                    base = { ...this.defaultSettings };
                } else {
                    const refused = new Error(missing
                        ? '主配置缺失且备份不可用，拒绝基于默认设置写入。'
                        : `主配置损坏且无有效备份，拒绝覆盖：${mainError?.message}`);
                    refused.code = missing ? 'SETTINGS_MISSING' : 'SETTINGS_CORRUPT';
                    throw refused;
                }
            }
        }
        const session = await this.readSessionState();
        if (session && typeof session === 'object') {
            for (const key of SESSION_KEYS) {
                if (key in session) base[key] = session[key];
            }
        }
        return base;
    }

    async writeSettings(settings) {
        const { validated } = SettingsValidator.validate(settings, this.defaultSettings);

        // 分离会话瞬态状态（写入独立 session.json，避免高频写入污染 settings.json 及 CAS 版本）
        const currentSession = (await this.readSessionState()) || {};
        const sessionPayload = { ...currentSession };
        let sessionChanged = false;
        for (const key of SESSION_KEYS) {
            if (key in validated && validated[key] !== undefined) {
                if (sessionPayload[key] !== validated[key]) {
                    sessionPayload[key] = validated[key];
                    sessionChanged = true;
                }
            }
        }
        if (sessionChanged || !await fs.pathExists(this.sessionPath)) {
            await this.writeSessionState(sessionPayload);
        }

        // 仅将持久偏好设置写入 settings.json
        const durableSettings = { ...validated };
        for (const key of SESSION_KEYS) {
            delete durableSettings[key];
        }
        delete durableSettings.__vcpSettingsRevision;

        // Back up the exact previous bytes, but only if they still parse:
        // a corrupt main file must never replace a valid backup.
        const previous = await fs.readFile(this.settingsPath, 'utf8').catch(() => null);
        if (previous !== null) {
            let valid = false;
            try { this.parseSettings(previous); valid = true; } catch {}
            if (valid) await replaceFile(this.backupPath, previous);
        }
        // Single rename over the target: old bytes or complete new bytes, never a missing file.
        await replaceFile(this.settingsPath, `${JSON.stringify(durableSettings, null, 2)}\n`);

        this.cache = { ...validated };
        this.cacheTimestamp = Date.now();
        const internalRevision = this.getRevision(validated);
        this.internalRevisions.add(internalRevision);
        if (this.internalRevisions.size > 32) this.internalRevisions.delete(this.internalRevisions.values().next().value);

        this.emit('settings-updated', validated, internalRevision);
        return true;
    }

    async updateSettings(updater, options = {}) {
        return new Promise((resolve, reject) => {
            this.queue.push({ updater, resolve, reject, options });
            this.processQueue();
        });
    }

    /**
     * 当 mobileHubEnabled === true 且 mobileHubToken 为空时，经由 SettingsValidator
     * 权威生成并持久化唯一令牌，避免其他模块重复生成。
     */
    async ensureMobileHubToken() {
        const result = await this.updateSettings(current => current);
        return typeof result?.settings?.mobileHubToken === 'string'
            ? result.settings.mobileHubToken.trim()
            : '';
    }

    async processQueue() {
        if (this.processing || this.queue.length === 0) {
            return;
        }

        this.processing = true;
        const { updater, resolve, reject, options = {} } = this.queue.shift();
        let lockToken;
        let currentSettings;

        try {
            lockToken = await this.acquireLock();
            if (options.sessionOnly === true) {
                await this.persistSessionOperations(updater?.__vcpSettingsOps);
                resolve({ success: true, status: 'success', sessionOnly: true });
                return;
            }

            // CAS must compare against the bytes currently protected by this
            // lock, never a renderer/process cache that may be stale.
            currentSettings = await this.readForUpdate();
            const currentRevision = this.getRevision(currentSettings);
            if (options.expectedRevision !== undefined && options.expectedRevision !== currentRevision) {
                const conflict = new Error(`Settings changed since it was read (expected ${options.expectedRevision}, current ${currentRevision})`);
                conflict.code = 'SETTINGS_CONFLICT';
                conflict.expectedRevision = options.expectedRevision;
                conflict.currentRevision = currentRevision;
                conflict.operationId = options.operationId;
                throw conflict;
            }
            let newSettings;
            if (typeof updater === 'function') {
                newSettings = await updater(currentSettings);
            } else if (updater && Array.isArray(updater.__vcpSettingsOps)) {
                newSettings = this.applyPathOperations(currentSettings, updater.__vcpSettingsOps);
            } else {
                newSettings = { ...this.defaultSettings, ...currentSettings, ...this.mergePatch(currentSettings, updater) };
            }

            await this.writeSettings(newSettings);

            // writeSettings validates, fills defaults, and may clamp submitted
            // appearance values before replacing settings.json.  Return that
            // exact persisted snapshot and its revision. Returning newSettings
            // here gave the renderer a revision for bytes that never reached
            // disk, so the next Next UI appearance edit always failed CAS and
            // was incorrectly reported as an external-file conflict.
            const persistedSettings = { ...(this.cache || newSettings) };
            resolve({
                success: true,
                status: 'success',
                operationId: options.operationId,
                currentRevision: this.getRevision(persistedSettings),
                settings: persistedSettings,
            });
        } catch (error) {
            if (error?.code === 'SETTINGS_CONFLICT') {
                resolve({ success: false, status: 'conflict', code: error.code, operationId: error.operationId, expectedRevision: error.expectedRevision, currentRevision: error.currentRevision, settings: currentSettings, error: error.message });
            } else reject(error);
        } finally {
            await this.releaseLock(lockToken);
            this.processing = false;

            // 继续处理队列
            if (this.queue.length > 0) {
                setImmediate(() => this.processQueue());
            }
        }
    }

    getRevision(settings) {
        const durable = { ...(settings || {}) };
        for (const key of SESSION_KEYS) {
            delete durable[key];
        }
        delete durable.__vcpSettingsRevision;
        const stable = value => {
            if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
            if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
            return JSON.stringify(value);
        };
        return crypto.createHash('sha256').update(stable(durable)).digest('hex');
    }

    mergePatch(current, patch) {
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
        const merge = (base, next) => {
            if (!next || typeof next !== 'object' || Array.isArray(next)) return next;
            const output = { ...(base && typeof base === 'object' && !Array.isArray(base) ? base : {}) };
            for (const [key, value] of Object.entries(next)) output[key] = value && typeof value === 'object' && !Array.isArray(value)
                ? merge(output[key], value)
                : value;
            return output;
        };
        return merge(current, patch);
    }

    applyPathOperations(current, operations) {
        const next = JSON.parse(JSON.stringify(current || {}));
        for (const operation of operations || []) {
            if (!operation || !Array.isArray(operation.path) || operation.path.some(part => typeof part !== 'string')) {
                throw new TypeError('Invalid settings path operation');
            }
            let target = next;
            const path = operation.path;
            for (const part of path.slice(0, -1)) {
                if (!target[part] || typeof target[part] !== 'object' || Array.isArray(target[part])) target[part] = {};
                target = target[part];
            }
            const leaf = path[path.length - 1];
            if (operation.op === 'unset') {
                if (path.length) delete target[leaf];
            } else if (operation.op === 'set') {
                if (!path.length) throw new TypeError('Root settings path cannot be set');
                target[leaf] = operation.value;
            } else throw new TypeError(`Unknown settings path operation: ${operation.op}`);
        }
        return { ...this.defaultSettings, ...next };
    }

    // 定期清理过期的锁文件
    startCleanupTimer() {
        setInterval(async () => {
            if (await fs.pathExists(this.lockFile)) {
                try {
                    const lockContent = await fs.readFile(this.lockFile, 'utf8');
                    const [pidStr] = (lockContent || '').split('-');
                    const pidNum = parseInt(pidStr, 10);
                    if (Number.isInteger(pidNum) && pidNum > 0) {
                        let isDead = false;
                        try {
                            process.kill(pidNum, 0);
                        } catch (err) {
                            if (err.code === 'ESRCH') isDead = true;
                        }
                        if (isDead) {
                            await fs.remove(this.lockFile).catch(() => {});
                        }
                    }
                } catch (error) {
                    console.error('Error checking lock file:', error);
                }
            }
        }, 5000);
    }

    _resolveWatchDir(dirPath) {
        try {
            if (typeof nodeFs.realpathSync?.native === 'function') {
                return nodeFs.realpathSync.native(dirPath);
            }
            if (typeof nodeFs.realpathSync === 'function') {
                return nodeFs.realpathSync(dirPath);
            }
        } catch {
            // Fall back to the original path if canonical resolution fails.
        }
        return dirPath;
    }

    startExternalWatcher() {
        if (this.externalWatcher || !nodeFs.watch) return;
        try {
            const watchDir = this._resolveWatchDir(path.dirname(this.settingsPath));
            const targetBase = process.platform === 'win32'
                ? path.basename(this.settingsPath).toLowerCase()
                : path.basename(this.settingsPath);
            const watcher = nodeFs.watch(watchDir, (_event, filename) => {
                if (filename) {
                    const normalized = process.platform === 'win32'
                        ? String(filename).toLowerCase()
                        : String(filename);
                    if (normalized !== targetBase) return;
                }
                clearTimeout(this.externalWatchTimer);
                this.externalWatchTimer = setTimeout(async () => {
                    try {
                        const settings = await this.readSettings({ fresh: true });
                        const revision = this.getRevision(settings);
                        // fs.watch reports the atomic rename performed by our
                        // own write. Suppress that echo; otherwise a newer
                        // local draft in flight can be misclassified as an
                        // external conflict.
                        if (this.internalRevisions.has(revision)) {
                            this.internalRevisions.delete(revision);
                            return;
                        }
                        this.emit('settings-external-updated', { settings, revision });
                    } catch (error) {
                        this.emit('settings-external-error', error);
                    }
                }, 80);
            });
            watcher.on?.('error', (error) => {
                this.emit('settings-external-error', error);
            });
            this.externalWatcher = watcher;
        } catch (error) {
            console.warn('Unable to watch settings file:', error?.message || error);
        }
    }

    stopExternalWatcher() {
        clearTimeout(this.externalWatchTimer);
        this.externalWatchTimer = null;
        if (this.externalWatcher) {
            try {
                this.externalWatcher.removeAllListeners?.('change');
                this.externalWatcher.removeAllListeners?.('error');
                this.externalWatcher.on?.('error', () => {});
                this.externalWatcher.close?.();
            } catch {
                // Ignore watcher close failures during teardown.
            }
            this.externalWatcher = null;
        }
    }

    // 自动备份机制
    startAutoBackup(userDataDir) {
        setInterval(async () => {
            try {
                if (await fs.pathExists(this.settingsPath)) {
                    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
                    const backupDir = path.join(userDataDir, 'backups');
                    await fs.ensureDir(backupDir);

                    const backupPath = path.join(backupDir, `settings-${timestamp}.json`);
                    await fs.copy(this.settingsPath, backupPath);

                    // 只保留最近7天的备份
                    const files = await fs.readdir(backupDir);
                    const backupFiles = files.filter(f => f.startsWith('settings-'));
                    if (backupFiles.length > 7) {
                        backupFiles.sort((a, b) => b.localeCompare(a)); // 降序，最新在前
                        for (let i = 7; i < backupFiles.length; i++) {
                            await fs.remove(path.join(backupDir, backupFiles[i]));
                        }
                    }
                }
            } catch (error) {
                console.error('Auto backup failed:', error);
            }
        }, 24 * 60 * 60 * 1000); // 每天备份一次
    }

    // 清理缓存
    clearCache() {
        this.cache = null;
        this.cacheTimestamp = 0;
    }

    // 强制刷新缓存
    async refreshCache() {
        this.clearCache();
        return await this.readSettings();
    }
}
module.exports = SettingsManager;
