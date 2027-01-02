// main.js - Electron 主窗口

// Bootstrap-only fatal evidence. The monitor does not consume the exception,
// so Electron keeps its existing crash behavior while managed/packed launches
// receive a machine-readable cause instead of a silent ready timeout.
if (process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID && process.env.VCPCHAT_STATE_DIR) {
    process.on('uncaughtExceptionMonitor', (error, origin) => {
        try {
            const bootstrapFs = require('fs');
            const bootstrapPath = require('path');
            const diagnostics = bootstrapPath.join(process.env.VCPCHAT_STATE_DIR, 'diagnostics');
            bootstrapFs.mkdirSync(diagnostics, { recursive: true });
            const safeOperationId = process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID.replace(/[^a-z0-9_-]/gi, '-');
            bootstrapFs.writeFileSync(bootstrapPath.join(diagnostics, `fatal-${safeOperationId}.json`), `${JSON.stringify({
                schemaVersion: 1,
                operationId: process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID,
                origin,
                name: error?.name || 'Error',
                message: error?.message || String(error),
                stack: error?.stack || null,
                at: new Date().toISOString(),
            }, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
        } catch { /* the original fatal error remains authoritative */ }
    });
}
// --- 核心流式守卫：挂载 stdout 与 stderr 的 EPIPE 错误静默吸收守卫 ---
const standardStreamErrors = {};
['stdout', 'stderr'].forEach((streamName) => {
    if (process[streamName] && typeof process[streamName].on === 'function') {
        process[streamName].on('error', (err) => {
            if (err.code === 'EPIPE') return;
            standardStreamErrors[streamName] = {
                count: (standardStreamErrors[streamName]?.count || 0) + 1,
                code: err.code || 'UNKNOWN', at: Date.now(),
            };
        });
    }
});

// 启动标记：每个启动阶段相对进程启动的毫秒时刻，不管有没有外部启动器都记；lifecycle:get-main-snapshot.launch 带出
const { createLaunchMarks } = require('./modules/launchMarks');
const launchMarks = createLaunchMarks({ processStartedAt: Date.now() - Math.round(process.uptime() * 1000) });

function reportLauncherProgress(stage, progress, message) {
    launchMarks.mark(stage);
    if (process.env.VCP_LAUNCHER_PROTOCOL !== '1') return;
    const payload = JSON.stringify({ stage, progress, message });
    process.stdout.write(`VCP_STARTUP:${payload}\n`);
}

reportLauncherProgress('process-started', 0.08, 'VChat 进程已启动');

// 启动窗口诊断：全局 CommonJS / IPC 探针，默认 60 秒后撤销。
const bootProfile = require('./modules/diagnostics/bootProfile');

const { app, BrowserWindow, webContents, ipcMain, nativeTheme, globalShortcut, shell, dialog, protocol, powerMonitor } = require('electron');
bootProfile.install(ipcMain);
const { registerChartEmbedScheme, installChartEmbedProtocol } = require('./modules/services/chartEmbedProtocol');
registerChartEmbedScheme(protocol);
// 文坊中原位打开的网页（scriptorium-page:// 协议），须在 app ready 之前登记。
const scriptoriumPages = require('./modules/scriptorium/webPages');
protocol.registerSchemesAsPrivileged([scriptoriumPages.PRIVILEGE]);

// 不再对整个应用关闭 Chromium 的后台节流（background-timer-throttling / renderer-backgrounding /
// backgrounding-occluded-windows）和挂起监视器：那组开关让所有窗口、所有 <webview> 和 GPU 进程在后台
// 也全速运转，并且让卡死的渲染进程再也不会被发现。流式回复在隐藏页面里的推进由
// modules/renderer/streamManager.js 自己处理（隐藏时走定时器并整段排空，重新可见时切回 rAF）。
const os = require('os');
const path = require('path');
const fs = require('fs-extra'); // Using fs-extra for convenience
const bootstrapLaunchProtocol = require('./modules/bootstrap/launch-protocol');
const fileManager = require('./modules/fileManager'); // Import the new file manager
const groupChat = require('./Groupmodules/groupchat'); // Import the group chat module
const windowHandlers = require('./modules/ipc/windowHandlers'); // Import window IPC handlers
const settingsHandlers = require('./modules/ipc/settingsHandlers'); // Import settings IPC handlers
const fileDialogHandlers = require('./modules/ipc/fileDialogHandlers'); // Import file dialog handlers
const deepWikiHandlers = require('./modules/ipc/deepWikiHandlers'); // Ask Nova DeepWiki MCP handlers
const { getAgentConfigById, ...agentHandlers } = require('./modules/ipc/agentHandlers'); // Import agent handlers
const regexHandlers = require('./modules/ipc/regexHandlers'); // Import regex handlers
const chatHandlers = require('./modules/ipc/chatHandlers'); // Import chat handlers
const { createDiagnosticsExporter } = require('./modules/diagnosticsSnapshot'); // 一次性诊断导出（进程指标 + 窗口状态 + 生命周期快照）
const groupChatHandlers = require('./modules/ipc/groupChatHandlers'); // Import group chat handlers
const sovitsHandlers = require('./modules/ipc/sovitsHandlers'); // Import SovitsTTS IPC handlers
const promptHandlers = require('./modules/ipc/promptHandlers'); // Import prompt handlers
const notesHandlers = require('./modules/ipc/notesHandlers'); // Import notes handlers
const workspaceHandlers = require('./modules/ipc/workspaceHandlers'); // 工作区索引与实时引用
const projectForgeHandlers = require('./modules/ipc/projectForgeHandlers'); // ProjectForge 施工图 GUI（只读 + 署名回退）
const { createSidePaneSenderGuard, guardIpcMain } = require('./modules/ipc/sidePaneIpcPolicy'); // 侧栏相关 IPC 的调用方窗口策略
const gitHandlers = require('./modules/ipc/gitHandlers'); // ProjectForge Git 源代码管理侧栏
const sourceHandlers = require('./modules/ipc/sourceHandlers'); // ProjectForge 源码浏览 / 轻量编辑侧栏
// 侧栏终端、调用轨迹、旁聊的 IPC 由领域激活器按需加载（见下方 domainActivator.register），这里不预先 require
const browserHandlers = require('./modules/ipc/browserHandlers'); // 侧栏浏览器（<webview> 的安全围栏）
const { createDomainActivator, channelsForDomain } = require('./modules/ipc/domainActivator');
const { describeApis } = require('./preloads/core/registry');
const { configureSharedRecorder } = require('./modules/modelTrajectory');
const { configureAgentMood, getAgentMoodStore } = require('./modules/agentMood');
const domainActivator = createDomainActivator({ ipcMain });
// 主进程推送按窗口订阅：只发给订阅了某个主题的窗口（V工程窗口、主窗口的状态面板和侧栏）
const { createStateSubscriptions } = require('./modules/ipc/stateSubscriptions');
const stateSubscriptions = createStateSubscriptions();
const assistantHandlers = require('./modules/ipc/assistantHandlers'); // Import assistant handlers
const musicHandlers = require('./modules/ipc/musicHandlers'); // Import music handlers
const diceHandlers = require('./modules/ipc/diceHandlers'); // Import dice handlers
const themeHandlers = require('./modules/ipc/themeHandlers'); // Import theme handlers
const emoticonHandlers = require('./modules/ipc/emoticonHandlers'); // Import emoticon handlers
const forumHandlers = require('./modules/ipc/forumHandlers'); // Import forum handlers
const memoHandlers = require('./modules/ipc/memoHandlers'); // Import memo handlers
const ragHandlers = require('./modules/ipc/ragHandlers'); // Import RAG handlers
const translatorHandlers = require('./modules/ipc/translatorHandlers'); // Import translator handlers
const voiceHandlers = require('./modules/ipc/voiceHandlers'); // Import voice chat handlers
const localSttHandlers = require('./modules/ipc/localSttHandlers'); // 本地 SenseVoice 语音识别
const { hostHooks } = require('./modules/hostHooks'); // 可选功能的挂钩点
const { createAppFeatures } = require('./modules/appFeatures'); // 应用功能模块（modules/*/feature.json）
// speechRecognizer is now lazy-loaded
const canvasHandlers = require('./modules/ipc/canvasHandlers'); // Import canvas handlers
const chartHandlers = require('./modules/ipc/chartHandlers'); // Agent 图表工作台与持久化服务
const desktopHandlers = require('./modules/ipc/desktopHandlers'); // Import VCPdesktop handlers
const desktopRemoteHandlers = require('./modules/ipc/desktopRemoteHandlers'); // Import desktop remote control handlers
const tavernHandlers = require('./modules/ipc/tavernHandlers'); // Import VCPChatTarven (advanced reply) handlers
const { ScriptoriumAgentControlService } = require('./modules/services/scriptoriumAgentControlService');
const { GlobalJevService } = require('./modules/services/globalJevService');
const { createComposerDraftStore } = require('./modules/services/composerDraftStore');
// docxHandlers 依赖链较重（mammoth/cheerio/marked/jszip 等），冷启动不加载。
// 仅在首次真正使用文坊时（IPC 打开、V 桌面图标、Agent 调用）按需加载。
const { configureDocxHandlers, docxHandlers } = require('./modules/ipc/lazyDocxHandlers').createLazyDocxHandlers(ipcMain);
const loomManagerModule = require('./modules/loom/VCPLoomManager');
const { PRELOAD_ROLES, resolveProjectPreload } = require('./modules/services/preloadPaths');
const { createEmbeddedAppSessionManager } = require('./modules/services/embeddedAppSessionManager');
const { SenderTaskRegistry } = require('./modules/services/senderTaskRegistry');
const { ChatDataServiceFacade } = require('./modules/services/chatDataService');
const { MobileHubFacade } = require('./modules/services/mobileHub');
const { HistoryMutationQueue } = require('./modules/services/historyMutationQueue');
const { PluginAgentOperationService } = require('./modules/services/pluginAgentOperationService');
let embeddedAppSessions = null;
const embeddedPlugins = new Map();
let embeddedAppTasks = null;
// --- Configuration Paths ---
// Data storage will be within the project's 'AppData' directory
const PROJECT_ROOT = __dirname; // __dirname is the directory of main.js
const isolatedAppDataRoot = process.env.VCPCHAT_APP_DATA_DIR?.trim();
if (isolatedAppDataRoot) app.setPath('userData', path.resolve(isolatedAppDataRoot));
const APP_DATA_ROOT_IN_PROJECT = isolatedAppDataRoot
    ? path.resolve(isolatedAppDataRoot)
    : path.join(PROJECT_ROOT, 'AppData');
// 应用功能模块：停用的不加载；它们声明的自定义协议必须在 app ready 之前登记
let registerLocalApplication;
const appFeatures = createAppFeatures({ projectRoot: PROJECT_ROOT, appDataRoot: APP_DATA_ROOT_IN_PROJECT });
appFeatures.registerSchemes(protocol);
appFeatures.installIpc(ipcMain);
const NATIVE_SPLASH_READY_FILE = app.isPackaged
    ? path.join(APP_DATA_ROOT_IN_PROJECT, '.vcp_ready')
    : path.join(__dirname, '.vcp_ready');

const AGENT_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'Agents');
const USER_DATA_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'UserData'); // For chat histories and attachments
const SETTINGS_FILE = path.join(APP_DATA_ROOT_IN_PROJECT, 'settings.json');
// Which GPU a two-GPU laptop renders with. Chromium picks the integrated one
// by default and the choice is made once, before the app is ready, so it is a
// start-up setting: "gpuPreference" in settings.json ("high-performance",
// "low-power" or absent), or VCPCHAT_GPU_PREFERENCE for one run.
try {
    let gpuPreference = process.env.VCPCHAT_GPU_PREFERENCE?.trim();
    if (!gpuPreference && require('fs').existsSync(SETTINGS_FILE)) {
        gpuPreference = JSON.parse(require('fs').readFileSync(SETTINGS_FILE, 'utf8')).gpuPreference;
    }
    if (gpuPreference === 'high-performance') app.commandLine.appendSwitch('force_high_performance_gpu');
    else if (gpuPreference === 'low-power') app.commandLine.appendSwitch('force_low_power_gpu');
} catch (error) {
    console.warn('[Main] GPU preference not applied:', error.message);
}
// 诊断只观察缓存，不加载执行器；Windows 与非 Windows 的后端都必须计入。
const TERMINAL_HANDLERS_PATH = path.join(__dirname, 'modules', 'ipc', 'terminalHandlers.js');
const TERMINAL_EXECUTOR_PATHS = ['PowerShellExecutor', 'PTYShellExecutor'].map(name =>
    path.join(PROJECT_ROOT, 'VCPDistributedServer', 'Plugin', name, `${name}.js`));
const USER_AVATAR_FILE = path.join(USER_DATA_DIR, 'user_avatar.png'); // Standardized user avatar file
const MUSIC_COVER_CACHE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'MusicCoverCache');
const WALLPAPER_THUMBNAIL_CACHE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'WallpaperThumbnailCache');
const RESAMPLE_CACHE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'ResampleCache');
const CANVAS_CACHE_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'canvas'); // Canvas cache directory

// Define a specific agent ID for notes attachments
const NOTES_AGENT_ID = 'notes_attachments_agent';

let mainWindow;
let tray = null;
function getMainWindow() {
    return mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
}

function sendToMain(channel, payload) {
    const contents = getMainWindow()?.webContents;
    if (contents && !contents.isDestroyed()) contents.send(channel, payload);
}

let openChildWindows = [];
let distributedServer = null; // To hold the distributed server instance
let distributedServerStartPromise = null;
let chatDataService = null; // 聊天核心（VCP-CDS），必需
let mobileHub = null; // VCP Mobile 网关中枢（一等主进程托管）
const { waitForStableTask, runCleanupSteps } = require('./modules/services/mainLifecycle');
let topicArchiveStartup = Promise.resolve();
const waitForTopicArchive = () => waitForStableTask(() => topicArchiveStartup);
let historyMutationQueue = null;
let topicSubmission = null;
let chatCoreHost = null;
let topicConversationResolver = null;
let asyncResultDelivery = null; // 后台结果送回派出它的话题
let pluginAgentOperationService = null;
let chartService = null;
let gameService = null;
let appSettingsManager = null;
let globalJevService = null;
let loomManager = null;
let scriptoriumAgentControl = null;
let scholarAgent = null;
const isRagObserverOnlyMode = process.argv.includes('--rag-observer-only');
const isAutoOpenDesktop = process.argv.includes('--desktop-only');
let appQuitCleanupPromise = null;
let isFinalizingQuit = false;
let quitCleanupFinished = false;
let rendererLoadGeneration = 0;
let receivedShutdownSignal = false;
const composerDraftStore = createComposerDraftStore({ appDataRoot: APP_DATA_ROOT_IN_PROJECT });
const MAIN_RENDERER_CRASH_WINDOW_MS = 60_000;
const MAIN_RENDERER_STABLE_RESET_MS = 30_000;
const MAIN_RENDERER_MAX_RECOVERIES = 3;
let mainRendererCrashTimes = [];
let mainRendererRecoveryTimer = null;
let mainRendererStableTimer = null;
let mainRendererFailurePromptOpen = false;
const managedBootstrapOperationId = process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID?.trim() || null;
const managedBootstrapStateRoot = process.env.VCPCHAT_STATE_DIR?.trim() || null;
const nativeLauncherProgressEnabled = process.env.VCP_LAUNCHER_PROTOCOL === '1';
let managedBootstrapReadyPublished = false;
let nativeLauncherReadyReported = false;

function publishManagedBootstrapReady(checks) {
    if (!managedBootstrapOperationId || !managedBootstrapStateRoot || managedBootstrapReadyPublished) return false;
    try {
        bootstrapLaunchProtocol.writeReadyRecord({
            stateRoot: managedBootstrapStateRoot,
            operationId: managedBootstrapOperationId,
            buildId: process.env.VCPCHAT_BUILD_ID?.trim() || null,
            checks,
        });
        managedBootstrapReadyPublished = true;
        console.log(`[Main] Published managed bootstrap ready for ${managedBootstrapOperationId}.`);
        return true;
    } catch (error) {
        console.warn('[Main] Failed to publish managed bootstrap ready:', error.message);
        return false;
    }
}

async function publishManagedBootstrapReadyAfterRenderer() {
    const generation = rendererLoadGeneration;
    const windowAtStart = getMainWindow();
    const stillCurrent = () => !app.isQuitting && generation === rendererLoadGeneration && windowAtStart === getMainWindow();
    const managedReadyPending =
        Boolean(managedBootstrapOperationId && managedBootstrapStateRoot) &&
        !managedBootstrapReadyPublished;
    const nativeLauncherReadyPending =
        nativeLauncherProgressEnabled && !nativeLauncherReadyReported;
    const distributedServerReadyPending =
        !distributedServerStartPromise && !distributedServer;
    if (
        (!managedReadyPending && !nativeLauncherReadyPending && !distributedServerReadyPending) ||
        !mainWindow ||
        mainWindow.isDestroyed()
    ) return;

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline && stillCurrent()) {
        if (!managedReadyPending && !nativeLauncherReadyPending && (distributedServerStartPromise || distributedServer)) {
            return;
        }
        try {
            const ready = await mainWindow.webContents.executeJavaScript(
                "document.documentElement.dataset.vcpRendererReady === 'true'",
                true
            );
            if (!stillCurrent()) return;
            if (ready) {
                // 只要渲染进程真实就绪，立即脱离窗口可见性与启动器 20s 超时限制异步拉起分布式服务器。
                // 分布式插件的发现、初始化与网络监听放在首屏就绪之后，避免争抢主线程。
                setImmediate(() => {
                    void startDistributedServerAfterRenderer();
                });
                if (!managedReadyPending && !nativeLauncherReadyPending) {
                    return;
                }
                if (mainWindow.isMinimized()) mainWindow.restore();
                if (!mainWindow.isVisible()) mainWindow.show();
                mainWindow.focus();
                mainWindow.moveTop();
                if (!mainWindow.isVisible()) {
                    await new Promise(resolve => setTimeout(resolve, 100));
                    continue;
                }
                if (managedReadyPending) {
                    publishManagedBootstrapReady({
                        mainWindow: 'visible',
                        preload: 'ready',
                        renderer: 'ready',
                    });
                }
                if (nativeLauncherReadyPending) {
                    nativeLauncherReadyReported = true;
                    reportLauncherProgress('renderer-ready', 1, '准备完成');
                }
                return;
            }
        } catch (error) {
            if (mainWindow?.webContents?.isDestroyed()) return;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!stillCurrent()) return;
    if (managedReadyPending || nativeLauncherReadyPending) {
        console.warn('[Main] Renderer did not reach launcher readiness before the publication deadline.');
    }
}

function clearMainRendererRecoveryTimers() {
    if (mainRendererRecoveryTimer) clearTimeout(mainRendererRecoveryTimer);
    if (mainRendererStableTimer) clearTimeout(mainRendererStableTimer);
    mainRendererRecoveryTimer = null;
    mainRendererStableTimer = null;
}

function markMainRendererStable() {
    void publishManagedBootstrapReadyAfterRenderer();
    if (mainRendererStableTimer) clearTimeout(mainRendererStableTimer);
    mainRendererStableTimer = setTimeout(() => {
        mainRendererCrashTimes = [];
        mainRendererStableTimer = null;
    }, MAIN_RENDERER_STABLE_RESET_MS);
}

async function showMainRendererFailurePrompt(details) {
    if (mainRendererFailurePromptOpen || isFinalizingQuit || app.isQuitting) return;
    mainRendererFailurePromptOpen = true;
    try {
        const options = {
            type: 'error',
            title: 'VCPChat 界面连续崩溃',
            message: '主界面在短时间内多次异常退出，已停止自动恢复以避免崩溃循环。',
            detail: details?.reason ? `最后一次退出原因：${details.reason}` : '',
            buttons: ['重试一次', '退出应用'],
            defaultId: 0,
            cancelId: 1,
            noLink: true,
        };
        const result = mainWindow && !mainWindow.isDestroyed()
            ? await dialog.showMessageBox(mainWindow, options)
            : await dialog.showMessageBox(options);
        if (result.response === 0 && mainWindow && !mainWindow.isDestroyed()) {
            mainRendererCrashTimes = [];
            scheduleMainRendererRecovery({ reason: 'manual-retry' });
        } else {
            app.quit();
        }
    } finally {
        mainRendererFailurePromptOpen = false;
    }
}

function scheduleMainRendererRecovery(details = {}) {
    if (isFinalizingQuit || app.isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
    if (mainRendererRecoveryTimer) return;
    const now = Date.now();
    mainRendererCrashTimes = mainRendererCrashTimes.filter(timestamp => now - timestamp < MAIN_RENDERER_CRASH_WINDOW_MS);
    if (mainRendererCrashTimes.length >= MAIN_RENDERER_MAX_RECOVERIES) {
        void showMainRendererFailurePrompt(details);
        return;
    }
    mainRendererCrashTimes.push(now);
    mainRendererRecoveryTimer = setTimeout(() => {
        mainRendererRecoveryTimer = null;
        if (isFinalizingQuit || app.isQuitting || !mainWindow || mainWindow.isDestroyed()) return;
        console.warn(`[Main] Recovering main renderer (${mainRendererCrashTimes.length}/${MAIN_RENDERER_MAX_RECOVERIES}) after ${details.reason || 'unknown failure'}.`);
        mainWindow.loadFile('main.html').catch(error => {
            console.error('[Main] Failed to recover main renderer:', error);
            scheduleMainRendererRecovery({ reason: 'reload-failed' });
        });
    }, 250);
}

function startDistributedServerAfterRenderer() {
    if (distributedServerStartPromise || distributedServer || isFinalizingQuit || app.isQuitting) {
        return distributedServerStartPromise;
    }

    distributedServerStartPromise = (async () => {
        let server = null;
        try {
            const settings = await appSettingsManager?.readSettings();
            if (!settings?.enableDistributedServer) {
                console.log('[Main] Distributed server is disabled in settings.');
                return null;
            }
            await waitForTopicArchive();
            if (isFinalizingQuit || app.isQuitting || !mainWindow || mainWindow.isDestroyed()) {
                return null;
            }

            console.log('[Main] Renderer is ready. Initializing distributed server in the background...');
            const DistributedServer = require('./VCPDistributedServer/VCPDistributedServer.js');
            server = new DistributedServer({
                registerLocalApplication: (...args) => registerLocalApplication?.(...args),
                mainServerUrl: settings.vcpLogUrl,
                vcpKey: settings.vcpLogKey,
                serverName: 'VCPChat-Desktop-Client-Distributed-Server',
                debugMode: true,
                rendererProcess: mainWindow.webContents,
                handleMusicControl: musicHandlers.handleMusicControl,
                handleDiceControl: diceHandlers.handleDiceControl,
                handleCanvasControl: desktopRemoteHandlers.handleCanvasControl,
                handleFlowlockControl: desktopRemoteHandlers.handleFlowlockControl,
                handleDesktopRemoteControl: desktopRemoteHandlers.handleDesktopRemoteControl,
                chatDataService,
                appDataRoot: APP_DATA_ROOT_IN_PROJECT,
                loomManager,
                scriptoriumAgentControl,
                scholarAgent,
                pluginAgentOperationService,
                updateTurnBookmarks: (target, ops) => require('./VCPDistributedServer/Plugin/TopicBookmark/TopicBookmark')
                    .updateBookmarks(target, ops, topicConversationResolver, historyMutationQueue, scope => {
                        sendToMain('turn-marks-changed', scope);
                    }),
                chartService,
                gameService,
                // 工作区只读门面：direct 插件据此动态获取写入白名单
                workspaceService: workspaceHandlers.workspaceService,
                // 工具调用成功后通知挂钩的功能（例如播报闹钟、新话题）
                onToolResult: (...args) => hostHooks.emit('tools:result', ...args)
            });
            distributedServer = server;
            await server.initialize();
            return isFinalizingQuit || app.isQuitting ? null : server;
        } catch (error) {
            // 启动失败也需清理已加载的插件和可能创建的监听器。
            if (server) {
                await server.stop().catch(cleanupError => {
                    console.warn('[Main] Failed to clean up distributed server startup:', cleanupError);
                });
            }
            if (distributedServer === server) distributedServer = null;
            console.error('[Main] Failed to initialize distributed server after renderer readiness:', error);
            return null;
        } finally {
            bootProfile.report('distributed-server-settled');
        }
    })();

    return distributedServerStartPromise;
}

function toggleDevToolsForWindow(focusedWindow) {
    if (!focusedWindow || focusedWindow.isDestroyed()) return;
    if (loomManager?.toggleDevToolsForWindow(focusedWindow)) return;
    const contents = focusedWindow.webContents;
    if (contents && !contents.isDestroyed()) contents.toggleDevTools();
}

// --- Audio Engine Management ---
// Now uses the Rust native audio engine instead of Python
const { startAudioEngine, stopAudioEngine } = require('./modules/services/audioEngineSupervisor')
    .createAudioEngineSupervisor({ app, musicHandlers, projectRoot: PROJECT_ROOT, appDataRoot: APP_DATA_ROOT_IN_PROJECT });

async function performQuitCleanup() {
    if (appQuitCleanupPromise) {
        return appQuitCleanupPromise;
    }

    appQuitCleanupPromise = (async () => {
        const flushDrafts = async () => {
            try {
                if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
                    const flushedDrafts = await Promise.race([
                        mainWindow.webContents.executeJavaScript(
                            'typeof window.__vcpFlushComposerDrafts === "function" ? window.__vcpFlushComposerDrafts() : null',
                            true
                        ),
                        new Promise(resolve => setTimeout(() => resolve(null), 250)),
                    ]);
                    if (flushedDrafts && typeof flushedDrafts === 'object') {
                        composerDraftStore.setSnapshot(flushedDrafts);
                    }
                }
            } catch (error) {
                console.warn('[Main] Failed to flush live composer drafts before quit:', error?.message || error);
            }
            composerDraftStore.persistOnExitSync();
        };
        await Promise.all([
            runCleanupSteps([['drafts', flushDrafts]]),
            runCleanupSteps([['text viewers', () => fileDialogHandlers.flushAndPersistTextViewersBeforeQuit?.()]]),
        ]);
        await runCleanupSteps([
            ['mood', () => getAgentMoodStore()?.flush()],
            ['features', () => appFeatures.disposeAll()],
            ['local STT', () => localSttHandlers.shutdown()],
            ['voice input', async () => { await voiceHandlers.shutdownVoiceInputEngine(); }],
            // 先断开镜像和池订阅，避免终端回收通知触发侧栏自动补建。未加载时不激活。
            ['terminal bridge', () => require.cache[TERMINAL_HANDLERS_PATH]?.exports.disposeAll()],
            ['distributed server', () => distributedServer?.stop()],
            ['mobile hub', () => mobileHub?.stop()],
            ['chat data service', () => chatDataService?.stop()],
            ['Loom', () => loomManager?.shutdown()],
            ['workspaces', () => workspaceHandlers.dispose()],
            ['chat host', () => chatCoreHost?.stop()],
            ['history queue', () => historyMutationQueue?.dispose?.()],
            ['charts', () => chartService ? chartHandlers.shutdown() : undefined],
            ['audio engine', stopAudioEngine],
        ]);
        distributedServer = null;
        mobileHub = null;
        chatDataService = null;
        loomManager = null;
        topicConversationResolver = null;
        asyncResultDelivery = null;
        historyMutationQueue = null;
        pluginAgentOperationService = null;
        chartService = null;
    })();

    return appQuitCleanupPromise;
}


// --- Main Window Creation ---

// 一次性诊断导出。exporter 在生命周期快照通道注册时创建（它复用同一份快照），菜单项和 IPC 都走这里。
let diagnosticsExporter = null;
async function exportDiagnosticsSnapshot() {
    if (!diagnosticsExporter) return { success: false, error: '诊断导出尚未就绪。' };
    try {
        return await diagnosticsExporter.exportToFile();
    } catch (error) {
        console.error('[Main] Diagnostics export failed:', error);
        return { success: false, error: error?.message || String(error) };
    }
}

// 主窗口响应性记录：只记状态与时间，不保存任何聊天内容。
const mainWindowResponsiveness = {
    unresponsive: false,
    unresponsiveCount: 0,
    lastUnresponsiveAt: null,
    lastResponsiveAt: null,
    lastSource: null,
};

// 稳定性日志：无响应 / 恢复（按停滞时长分级）、渲染进程退出、子进程退出，写到 userData/diagnostics/stability.log，
// 最近条目随 lifecycle:get-main-snapshot.stability 与诊断导出带出。目录在第一次写入时才解析，不受 userData 改路径顺序影响。
const { createStabilityLog } = require('./modules/stabilityLog');
const stabilityLog = createStabilityLog({
    resolveDirectory: () => path.join(app.getPath('userData'), 'diagnostics'),
});
stabilityLog.note('session-start', { pid: process.pid, version: app.getVersion(), electron: process.versions.electron });
app.on('child-process-gone', (event, details) => {
    stabilityLog.recordChildProcessGone(details);
    if (details?.reason !== 'clean-exit') console.warn('[Main] child-process-gone', details?.type, details?.serviceName || '', details?.reason, details?.exitCode);
});

function recordMainWindowResponsiveness(responsive, source) {
    const at = Date.now();
    mainWindowResponsiveness.lastSource = source;
    if (responsive) {
        if (mainWindowResponsiveness.unresponsive) {
            const stalledMs = mainWindowResponsiveness.lastUnresponsiveAt ? at - mainWindowResponsiveness.lastUnresponsiveAt : null;
            console.warn('[Main] Main window responsive again after ' + (stalledMs ?? '?') + ' ms (' + source + ').');
            stabilityLog.recordResponsive(source);
        }
        mainWindowResponsiveness.unresponsive = false;
        mainWindowResponsiveness.lastResponsiveAt = at;
        return;
    }
    if (!mainWindowResponsiveness.unresponsive) {
        mainWindowResponsiveness.unresponsiveCount += 1;
        mainWindowResponsiveness.lastUnresponsiveAt = at;
        console.warn('[Main] Main window unresponsive (' + source + '); keeping it alive, see lifecycle:get-main-snapshot.mainWindowResponsiveness.');
        stabilityLog.recordUnresponsive(source);
    }
    mainWindowResponsiveness.unresponsive = true;
}

function createWindow({ deferLoad = false } = {}) {
    mainWindow = new BrowserWindow({
        width: 1370,
        height: 860,
        minWidth: 900,
        minHeight: 600,
        frame: false, // 移除原生窗口框架
        ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
        webPreferences: {
            preload: resolveProjectPreload(__dirname, PRELOAD_ROLES.CHAT),
            sandbox: false, // preloads/* 需要 require 本地模块，沙箱内不可用，见 preloads/README.md
            contextIsolation: true,    // 恢复: 开启上下文隔离
            nodeIntegration: false,  // 恢复: 关闭Node.js集成在渲染进程
            webviewTag: true, // 仅供侧栏浏览器的 <webview>；其创建参数由 browserHandlers.attachToWindow 强制收紧
            // 主窗口沿用 Chromium 默认的后台节流：ipcRenderer 收流式事件不受节流影响，
            // 渲染端的流式帧循环在隐藏时自行改走定时器（见 streamManager.js）。
            spellcheck: true, // Enable spellcheck for input fields
        },
        icon: path.join(__dirname, 'assets', 'icon.png'), // Add an icon
        title: 'VCP AI 聊天客户端',
        show: false, // Don't show until ready
    });
    browserHandlers.attachToWindow(mainWindow);

    if (!deferLoad) {
        loadMainWindow();
    }

    // 拦截主窗口内的直接导航（防止在应用内打开外部网页）
    mainWindow.webContents.on('will-navigate', (event, url) => {
        if (url !== mainWindow.webContents.getURL() && (url.startsWith('http:') || url.startsWith('https:'))) {
            event.preventDefault();
            shell.openExternal(url);
        }
    });

    // 当主窗口关闭时的处理逻辑：
    // 1. macOS 上始终隐藏而非关闭
    // 2. 当桌面窗口存在时，隐藏到托盘而非退出（偷天换日！）
    // 3. 其他情况正常退出
    mainWindow.on('close', (event) => {
        if (app.isQuitting) {
            // 应用正在退出，允许关闭
            return;
        }

        // macOS 始终隐藏
        if (process.platform === 'darwin') {
            event.preventDefault();
            mainWindow.hide();
            return;
        }

        // Windows/Linux：如果桌面窗口存在，隐藏到托盘
        const dw = desktopHandlers.getDesktopWindow();
        if (dw && !dw.isDestroyed()) {
            event.preventDefault();
            mainWindow.hide();
            console.log('[Main] Desktop window active — main window hidden to tray instead of closing.');
        }
        // 否则允许正常关闭（触发 closed 事件）
    });

    // This will be triggered when the app is quitting, after the window is closed.
    mainWindow.on('closed', () => {
        // When the main window is closed, we should only quit on non-macOS
        // when there are no remaining windows (e.g. RAG Observer may still be open).
        clearMainRendererRecoveryTimers();
        mainRendererCrashTimes = [];
        mainWindow = null;
        if (process.platform !== 'darwin' && BrowserWindow.getAllWindows().length === 0) {
            app.quit();
        }
    });

    mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDescription, validatedURL) => {
        console.error('[Main] Main window did-fail-load', errorCode, errorDescription, validatedURL);
    });

    mainWindow.webContents.on('did-start-loading', () => {
        rendererLoadGeneration++;
        embeddedAppSessions?.suspend?.();
    });

    mainWindow.webContents.on('render-process-gone', (event, details) => {
        embeddedAppSessions?.suspend?.();
        if (mainRendererStableTimer) {
            clearTimeout(mainRendererStableTimer);
            mainRendererStableTimer = null;
        }
        console.error('[Main] Main window render-process-gone', details);
        stabilityLog.recordRenderProcessGone('main-window', details);
        if (details?.reason !== 'clean-exit') scheduleMainRendererRecovery(details);
    });

    mainWindow.webContents.on('did-finish-load', markMainRendererStable);

    // 渲染进程被 Chromium 判定无响应时不弹窗、不杀进程，但要记下来：lifecycle:get-main-snapshot 会带出
    // 这份记录，用户反馈"卡住"时可以对照时间点。以前这里连同挂起监视器一起被静默掉了。
    mainWindow.on('unresponsive', () => recordMainWindowResponsiveness(false, 'window'));
    mainWindow.on('responsive', () => recordMainWindowResponsiveness(true, 'window'));
    mainWindow.webContents.on('unresponsive', () => recordMainWindowResponsiveness(false, 'webContents'));
    mainWindow.webContents.on('responsive', () => recordMainWindowResponsiveness(true, 'webContents'));

    // mainWindow.setMenu(null); // 移除应用程序菜单栏 - 注释掉以启用macOS的标准菜单

    // Set theme source to 'system' by default. The renderer will send the saved preference on launch.
    nativeTheme.themeSource = 'system';

    // Listen for window events to notify renderer
    mainWindow.on('maximize', () => {
        if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('window-maximized');
        }
    });
    mainWindow.on('unmaximize', () => {
        if (mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
            mainWindow.webContents.send('window-unmaximized');
        }
    });

    // Listen for theme changes and notify all relevant windows
}

function loadMainWindow() {
    mainWindow.webContents.once('did-finish-load', () => {
        launchMarks.mark('main-window-loaded');
        const readyFile = NATIVE_SPLASH_READY_FILE;
        fs.ensureFileSync(readyFile);

        setTimeout(() => {
            if (fs.existsSync(readyFile)) {
                fs.unlinkSync(readyFile);
            }
        }, 3000);

        mainWindow.show();
    });

    return mainWindow.loadFile('main.html');
}

const { createTray, installApplicationMenu } = require('./modules/services/applicationMenus');
const trayOptions = { getMainWindow, ragHandlers, desktopHandlers, hostHooks, projectRoot: PROJECT_ROOT };

// --- App Lifecycle ---
const gotTheLock = process.argv.includes('--allow-multiple-instances') || app.requestSingleInstanceLock();

if (!gotTheLock) {
    // Tell the managed bootstrapper why this child exits before publishing
    // ready. This is an expected single-instance handoff, not a crash.
    if (process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID && process.env.VCPCHAT_STATE_DIR) {
        try {
            const bootstrapFs = require('fs');
            const bootstrapPath = require('path');
            const markerPath = bootstrapPath.join(process.env.VCPCHAT_STATE_DIR, `already-running-${process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID}.json`);
            bootstrapFs.mkdirSync(process.env.VCPCHAT_STATE_DIR, { recursive: true });
            bootstrapFs.writeFileSync(markerPath, JSON.stringify({
                operationId: process.env.VCPCHAT_BOOTSTRAP_OPERATION_ID,
                at: new Date().toISOString(),
            }), { encoding: 'utf8', flag: 'wx' });
        } catch { /* single-instance exit remains authoritative */ }
    }
    // 排除内部静默调用（内部调用时闪屏早已关闭，无需重复创建，防止破坏冷启动状态）
    const isInternalLaunch = process.argv.includes('--desktop-only') || process.argv.includes('--rag-observer-only');

    if (!isInternalLaunch) {
        const readyFile = NATIVE_SPLASH_READY_FILE;
        try {
            fs.ensureFileSync(readyFile);
            console.log('[Main] Second instance signaled NativeSplash to close.');
        } catch (err) {
            // 异常安全：只读/Docker 环境下静默降级，不影响单例聚焦
            console.warn('[Main] Failed to create .vcp_ready in second instance:', err.message);
        }
    }
    // Another primary instance cannot prove that this operation's project
    // window rendered. Let the managed launcher observe this child exit rather
    // than publishing a false ready record and closing the setup UI.
    app.quit();
} else {
    app.on('second-instance', async (event, commandLine, workingDirectory) => {
        // 当第一实例被第二实例唤醒时，延迟 1.5 秒清理可能由第二实例创建的信号文件。
        // 1.5 秒足够 Rust 闪屏端（200ms轮询）检测并退出，且能 100% 避免冷启动信号残留。
        const readyFile = NATIVE_SPLASH_READY_FILE;
        setTimeout(() => {
            try {
                if (fs.existsSync(readyFile)) {
                    fs.unlinkSync(readyFile);
                    console.log('[Main] Cleaned up .vcp_ready signal created by second instance.');
                }
            } catch (err) {
                console.warn('[Main] Failed to clean up second-instance .vcp_ready:', err.message);
            }
        }, 1500);

        const wantsRagOnly = commandLine.includes('--rag-observer-only');
        const wantsDesktop = commandLine.includes('--desktop-only');

        // 如果第二实例请求的是 RAG 独立模式，则直接打开/聚焦 RAG 窗口
        if (wantsRagOnly) {
            await ragHandlers.openRagObserverWindow();
            return;
        }

        // 如果第二实例带 --desktop-only 参数，打开/聚焦桌面窗口
        if (wantsDesktop) {
            await desktopHandlers.openDesktopWindow();
            // 同时确保主窗口也显示出来
            if (mainWindow && !mainWindow.isDestroyed()) {
                if (!mainWindow.isVisible()) mainWindow.show();
                mainWindow.focus();
            }
            return;
        }

        // 默认聚焦主窗口
        if (mainWindow && !mainWindow.isDestroyed()) {
            if (mainWindow.isMinimized()) mainWindow.restore();
            // macOS deliberately hides the main window when it is closed. A
            // managed launcher handoff must make that existing instance
            // visible again, otherwise Recovery exits while the app remains
            // running invisibly in the background.
            if (!mainWindow.isVisible()) mainWindow.show();
            mainWindow.focus();
            return;
        }

        const ragObserverWindow = ragHandlers.getRagObserverWindow();
        if (ragObserverWindow && !ragObserverWindow.isDestroyed()) {
            if (ragObserverWindow.isMinimized()) ragObserverWindow.restore();
            if (!ragObserverWindow.isVisible()) ragObserverWindow.show();
            ragObserverWindow.focus();
        }
    });

    app.whenReady().then(async () => { // Make the function async
        reportLauncherProgress('electron-ready', 0.16, 'Electron 核心已就绪');
        // 全局处理普通 VChat 窗口的新窗口请求。VCP Loom 的远程 WebContentsView
        // 会由 VCPLoomManager 设置自己的隔离导航策略，因此不在这里提前覆盖。
        app.on('web-contents-created', (event, contents) => {
            setImmediate(() => {
                // WebContentsView 不由 BrowserWindow.fromWebContents() 解析，
                // 因此可与普通 VChat 壳窗口可靠区分。
                if (contents.isDestroyed() || !BrowserWindow.fromWebContents(contents)) return;
                // <webview> guests (side-pane browser) route their popups through modules/ipc/browserHandlers.js
                if (contents.getType() === 'webview') return;
                // 侧栏浏览器放行的 OAuth 子窗由 browserHandlers 锁定弹窗策略，这里不得覆盖成 openExternal / allow
                if (browserHandlers.isSideBrowserPopupContents(contents)) return;
                // Text viewer windows install their own deny-only window open handler synchronously on creation.
                if (contents.__vcpOwnWindowOpenHandler === true) return;
                contents.setWindowOpenHandler(({ url }) => {
                    if (contents.isOffscreen()) return { action: 'deny' };
                    if (url.startsWith('http:') || url.startsWith('https:')) {
                        shell.openExternal(url);
                        return { action: 'deny' };
                    }
                    return { action: 'allow' };
                });
            });
        });

        // Handle the emergency close request from the splash screen
        ipcMain.on('close-app', () => {
            console.log('[Main] Received close-app request from splash screen. Quitting.');
            app.quit();
        });

        // The native splash screen is started by the batch file, so no action is needed here.

        // Pre-warm the audio engine in the background. This doesn't block the main window.
        if (process.env.VCPCHAT_E2E_TEST !== '1') startAudioEngine().catch(err => {
            console.error('[Main] Failed to pre-warm audio engine on startup:', err);
            // We don't need to show a dialog here, as it will be handled when the
            // music window is actually opened.
        });
        // Register a custom protocol to handle loading local app files securely.
        fs.ensureDirSync(APP_DATA_ROOT_IN_PROJECT); // Ensure the main AppData directory in project exists
        fs.ensureDirSync(AGENT_DIR);
        fs.ensureDirSync(USER_DATA_DIR);
        fs.ensureDirSync(MUSIC_COVER_CACHE_DIR);
        fs.ensureDirSync(WALLPAPER_THUMBNAIL_CACHE_DIR); // Ensure the thumbnail cache directory exists
        fs.ensureDirSync(RESAMPLE_CACHE_DIR); // Ensure the resample cache directory exists
        fs.ensureDirSync(CANVAS_CACHE_DIR); // Ensure the canvas cache directory exists
        reportLauncherProgress('storage-ready', 0.27, '配置与数据目录已就绪');
        fileManager.initializeFileManager(USER_DATA_DIR, AGENT_DIR); // Initialize FileManager
        groupChat.initializePaths({ APP_DATA_ROOT_IN_PROJECT, AGENT_DIR, USER_DATA_DIR, SETTINGS_FILE }); // Initialize GroupChat paths

        const AppSettingsManager = require('./modules/utils/appSettingsManager');
        const AgentConfigManager = require('./modules/utils/agentConfigManager');
        appSettingsManager = new AppSettingsManager(SETTINGS_FILE);
        globalJevService = new GlobalJevService({
            settingsManager: appSettingsManager,
            logger: console
        });
        // 主进程内的升级功能可直接复用此单例；实际配置在每次调用时从
        // settings.json 读取，因此全局设置保存后无需重启应用。
        globalThis.vcpJev = globalJevService;
        const agentConfigManager = new AgentConfigManager(AGENT_DIR);
        const lastAgentTopicsSignature = new Map();
        agentConfigManager.on('agent-config-updated', (agentId, config) => {
            try {
                if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
                const topics = Array.isArray(config?.topics) ? config.topics : [];
                const signature = JSON.stringify(topics.map(topic => ({
                    id: topic?.id ?? null,
                    name: topic?.name ?? '',
                    unread: topic?.unread === true,
                    unreadSource: topic?.unreadSource || null,
                    marker: topic?.marker || null,
                    createdAt: topic?.createdAt ?? null,
                })));
                if (lastAgentTopicsSignature.get(agentId) === signature) return;
                lastAgentTopicsSignature.set(agentId, signature);
                mainWindow.webContents.send('agent-topics-changed', {
                    itemId: agentId,
                    itemType: 'agent',
                    topics,
                });
            } catch (error) {
                console.warn('[Main] Failed to forward agent-topics-changed:', error?.message || error);
            }
        });
        const attachmentReferenceIndex = require('./modules/services/attachmentReferenceIndex');
        const GROUP_DIR = path.join(APP_DATA_ROOT_IN_PROJECT, 'AgentGroups');
        const { createCoreHistoryWriter, createQueuedMessageSource } = require('./modules/services/coreHistoryWriter');
        const coreHistoryWriter = createCoreHistoryWriter({
            command: (name, body) => chatCoreHost.command(name, body),
        });
        historyMutationQueue = new HistoryMutationQueue({
            userDataDir: USER_DATA_DIR,
            onActivity: activity => {
                sendToMain('topic-activity-changed', activity);
            },
            onHistoryWritten: written => {
                attachmentReferenceIndex.notifyTopicHistoryWritten({
                    userDataDir: USER_DATA_DIR,
                    appDataDir: APP_DATA_ROOT_IN_PROJECT,
                    agentDir: AGENT_DIR,
                    groupDir: GROUP_DIR,
                    ...written,
                });
            },
            // 单聊话题的历史只由聊天核心写：队列把改动化成它的 history 命令
            core: coreHistoryWriter,
            logger: console
        });
        const { createTopicConversationResolver } = require('./modules/services/topicConversationResolver');
        topicConversationResolver = createTopicConversationResolver({
            agentDir: AGENT_DIR,
            groupDir: path.join(APP_DATA_ROOT_IN_PROJECT, 'AgentGroups'),
            userDataDir: USER_DATA_DIR,
        });
        chatCoreHost = require('./modules/services/chatCoreHost').createChatCoreHost({
            ipcMain, getService: () => chatDataService, getWindow: getMainWindow, hooks: hostHooks,
            // 核心组装请求体要用的运行态，变化时整份推给它
            runtimeSources: {
                userDataRoot: USER_DATA_DIR,
                agentsRoot: AGENT_DIR,
                song: () => musicHandlers.getMusicState().currentSongInfo,
                systemAppend: () => hostHooks.collect('chat:system-append'),
                projectHome: topicId => require('./modules/chat/chatRequestBody').readTopicProjectHome({ topicId }),
                watchProjects: listener => require('./modules/chat/chatRequestBody').watchProjectForge(listener),
            },
            // 语音聊天与划词助手窗口：可以提交意图、订阅视图
            getAuxWindows: () => [
                ...voiceHandlers.getOpenVoiceChatWindows(),
                assistantHandlers.getAssistantWindows().assistantWindow,
            ],
        });
        musicHandlers.onSongChange(() => { void chatCoreHost.runtime.refresh(); });
        hostHooks.on('chat:runtime-changed', () => { void chatCoreHost.runtime.refresh(); });
        // 群话题的 JEV 裁决在主进程答复核心，不经窗口；成员的请求体由核心自己组装。
        const chatCoreGroup = require('./modules/services/chatCoreGroup').createChatCoreGroup({
            core: chatCoreHost, loadAgent: getAgentConfigById, jevService: globalJevService,
        });
        // 回复结束之后的事（通知、自动命名、心流锁）与心流锁的心跳都在主进程，窗口在不在都照做。
        const chatReplyFinish = require('./modules/services/chatReplyFinish').installChatReplyFinish({
            ipcMain, core: chatCoreHost, getWindow: getMainWindow, dataRoot: APP_DATA_ROOT_IN_PROJECT,
            USER_DATA_DIR, AGENT_DIR, projectRoot: PROJECT_ROOT, agentConfigManager, historyMutationQueue,
            settingsManager: appSettingsManager,
        });
        desktopRemoteHandlers.useFlowlock(chatReplyFinish.flowlock, chatReplyFinish.finish.viewing);
        // 删辅助对话的子话题（单独删、随父话题删、随归档清除）之前，先让核心丢掉它的事务。
        require('./modules/ipc/sideChatHandlers').useChatCore(() => chatCoreHost);
        // 聊天核心直接写盘辅助对话（发消息、AI 回复、撤回等）时，实时归并父话题活跃时间。
        historyMutationQueue.watchChatCore(chatCoreHost);
        // 单聊与群聊的投递（窗口、来信、派工、桌宠）一律交给聊天核心。
        const { createTopicSubmission, createTopicIdleGate } = require('./modules/services/topicSubmission');
        topicSubmission = createTopicSubmission({ getChatCore: () => chatCoreHost });
        // 旧版本留在 TopicMessageQueue/pending.json 里的排队（单聊与群聊）交给聊天核心，接收成功的才从日志去掉；
        // 核心按消息标识认，重复交不会多出一份。没交成的留在日志里，下次启动再交。
        void require('./modules/services/legacyQueueImport').importLegacyQueue({
            store: require('./modules/services/topicMessageAdmissionStore')
                .createTopicMessageAdmissionStore(path.join(APP_DATA_ROOT_IN_PROJECT, 'TopicMessageQueue', 'pending.json')),
            command: (name, body) => chatCoreHost.command(name, body),
        }).catch(error => console.warn('[Admission] 旧版排队未能交给聊天核心，暂留在日志中:', error?.message || error));
        // 后台结果送回派出它的话题：收到 VCPLog 推送时，按历史里的占位符找到话题。
        const { createAsyncResultDelivery } = require('./modules/services/asyncResultDelivery');
        asyncResultDelivery = createAsyncResultDelivery({
            submission: topicSubmission, resolver: topicConversationResolver, userDataDir: USER_DATA_DIR,
        });
        const { createTopicSponsorDelivery } = require('./modules/services/topicSponsorDelivery');
        const topicDelivery = createTopicSponsorDelivery({
            activity: () => chatCoreHost.activity(),
            admitGuest: (scope, id) => chatHandlers.updateAgentTopicGuests(agentConfigManager, scope.itemId, scope.topicId, [id], { merge: true }),
            submission: topicSubmission,
            resolver: topicConversationResolver,
            findAgent: (query, options) => pluginAgentOperationService.findAgent(query, options),
            prepareDispatchTopic: request => pluginAgentOperationService.prepareDispatchTopic(request),
        });
        pluginAgentOperationService = new PluginAgentOperationService({
            topicDelivery,
            topicResolver: topicConversationResolver,
            agentDir: AGENT_DIR,
            userDataDir: USER_DATA_DIR,
            agentConfigManager,
            historyMutationQueue,
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            logger: console
        });

        const { getArchiveFence } = require('./modules/services/archiveFence');
        const { createTopicArchiveHost } = require('./modules/services/topicArchiveHost');
        const archiveFence = getArchiveFence(APP_DATA_ROOT_IN_PROJECT);
        require('./modules/toolRecordReader').configureToolRecordReader({
            settingsFile: SETTINGS_FILE,
            forumConfigFile: path.join(USER_DATA_DIR, 'forum.config.json')
        });
        configureSharedRecorder({
            rootDir: path.join(APP_DATA_ROOT_IN_PROJECT, 'ModelTrajectory')
        });
        const archiveGroupDir = path.join(APP_DATA_ROOT_IN_PROJECT, 'AgentGroups');
        const archiveSingleInstance = !process.argv.includes('--allow-multiple-instances');
        // A verified child holds the root's native CDS lock; a disabled setting does not.
        const archiveMayMove = () => archiveSingleInstance && chatDataService?.isAvailable
            && chatDataService.lifecycle.handshake?.topicArchiveV1 === true;
        const archiveHost = createTopicArchiveHost({ agentDir: AGENT_DIR, groupDir: archiveGroupDir,
            historyQueue: historyMutationQueue, agentConfigManager,
            admission: createTopicIdleGate({ getChatCore: () => chatCoreHost }),
            runGroupConfigOperation: require('./Groupmodules/groupchat').runGroupConfigOperation,
            withExclusiveSync: (scope, operation) => {
                if (!archiveMayMove() || isFinalizingQuit || app.isQuitting) throw Object.assign(new Error('归档搬移需要独占桌面实例及兼容的 CDS 协调器'), { code: 'TOPIC_ARCHIVE_COORDINATOR_UNVERIFIED' });
                return archiveFence.withExclusiveArchive(scope, operation);
            },
        });

        // 聊天核心（VCP-CDS）是必需的：发送、收流与历史保存都在它里面，没有关掉它的开关。
        // 启动放在后台，数据库恢复不拖住窗口；停着、重启、起不来的现状经 chatCoreHost 告诉窗口。
        const rankLanIpv4 = (address) => {
            if (address.startsWith('192.168.')) return 0;
            if (address.startsWith('10.')) return 1;
            if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return 2;
            if (address.startsWith('198.18.') || address.startsWith('198.19.')) return 5;
            if (address.startsWith('169.254.')) return 6;
            if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(address)) return 4;
            return 3;
        };
        const buildMobileHubStatusPayload = () => {
            const status = mobileHub
                ? mobileHub.getStatus()
                : {
                    enabled: false,
                    cdsReady: false,
                    host: '0.0.0.0',
                    port: 5976,
                    state: { status: 'stopped', code: null, attempt: 0, retryAt: null },
                };
            const lanAddresses = [];
            const interfaces = os.networkInterfaces();
            for (const entries of Object.values(interfaces || {})) {
                for (const entry of entries || []) {
                    if (!entry || entry.internal) continue;
                    const isIpv4 = entry.family === 'IPv4' || entry.family === 4;
                    if (isIpv4 && entry.address && !lanAddresses.includes(entry.address)) {
                        lanAddresses.push(entry.address);
                    }
                }
            }
            lanAddresses.sort((a, b) => rankLanIpv4(a) - rankLanIpv4(b));
            return { success: true, status, lanAddresses };
        };

        {
            const cdsSettings = await appSettingsManager.readSettings().catch(error => {
                console.error('[Main] 读取设置失败，聊天核心按默认选项启动:', error);
                return {};
            });
            const recoverArchives = async () => {
                if (!archiveMayMove()) return;
                try {
                    const { failures } = await archiveHost.recoverPending();
                    if (failures.length) console.warn('[TopicArchive] Unresolved archive intents:', failures);
                } catch (error) { console.error('[TopicArchive] Could not scan pending operations:', error); }
            };
            chatDataService = new ChatDataServiceFacade({
                appDataPath: APP_DATA_ROOT_IN_PROJECT,
                requireTopicArchive: true,
                notifyEnabled: cdsSettings.ChatDataServiceNotifyEnabled !== false,
                tantivyEnabled: cdsSettings.ChatDataServiceTantivyEnabled !== false,
                logger: console
            });
            chatDataService.lifecycle.on('ready', () => {
                topicArchiveStartup = topicArchiveStartup.then(recoverArchives);
            });
            chatDataService.lifecycle.on('state', state => chatCoreHost?.serviceState(state));
            topicArchiveStartup = chatDataService.start().then(() => undefined);

            mobileHub = new MobileHubFacade({
                settingsManager: appSettingsManager,
                userDataDir: USER_DATA_DIR,
                getChatDataService: () => chatDataService,
                logger: console
            });
            mobileHub.on('status-changed', () => {
                sendToMain('mobile-hub:status-changed', buildMobileHubStatusPayload());
            });
            mobileHub.attachChatDataService(chatDataService);
            void mobileHub.start().catch(error => {
                console.error('[Main] Failed to start Mobile Hub:', error?.message || error);
            });
        }

        appSettingsManager.startCleanupTimer();
        appSettingsManager.startAutoBackup(USER_DATA_DIR); // Start auto backup
        agentConfigManager.startCleanupTimer(); // Start agent config cleanup

        settingsHandlers.initialize({ SETTINGS_FILE, USER_AVATAR_FILE, AGENT_DIR, settingsManager: appSettingsManager, agentConfigManager, mainWindow, getMainWindow }); // Initialize settings handlers
        for (const channel of ['jev:get-status', 'jev:decide', 'mobile-hub:get-status']) {
            ipcMain.removeHandler(channel);
        }
        ipcMain.handle('mobile-hub:get-status', async () => {
            try {
                return buildMobileHubStatusPayload();
            } catch (error) {
                console.error('[MobileHub] Failed to resolve status:', error);
                return {
                    success: false,
                    error: error?.message || String(error),
                    code: error?.code || 'MOBILE_HUB_STATUS_FAILED',
                };
            }
        });
        ipcMain.handle('jev:get-status', async () => {
            try {
                return { success: true, status: await globalJevService.getStatus() };
            } catch (error) {
                console.error('[Jev] Failed to resolve global status:', error);
                return {
                    success: false,
                    error: error?.message || String(error),
                    code: error?.code || 'JEV_STATUS_FAILED'
                };
            }
        });
        ipcMain.handle('jev:decide', async (_event, payload = {}) => {
            try {
                const result = await globalJevService.decide(
                    payload.state,
                    payload.questions
                );
                return { success: true, result };
            } catch (error) {
                console.error('[Jev] Global decision failed:', error);
                return {
                    success: false,
                    error: error?.message || String(error),
                    code: error?.code || 'JEV_REQUEST_FAILED',
                    status: error?.status ?? null,
                    retryable: error?.retryable === true,
                    provider: error?.provider || null
                };
            }
        });
        ragHandlers.initialize({ mainWindow, openChildWindows, settingsManager: appSettingsManager, SETTINGS_FILE });

        // RAG 独立模式：不创建主窗口，仅初始化 RAG 所需 IPC 并直接打开 RAG 窗口
        if (isRagObserverOnlyMode) {
            console.log('[Main] Starting in RAG observer only mode.');
            windowHandlers.initialize(mainWindow, openChildWindows, { settingsManager: appSettingsManager, projectRoot: PROJECT_ROOT });
            themeHandlers.initialize({ mainWindow, openChildWindows, projectRoot: PROJECT_ROOT, APP_DATA_ROOT_IN_PROJECT, settingsManager: appSettingsManager });
            ipcMain.handle('get-platform', () => process.platform);

            // 关键：独立模式也必须创建系统托盘，否则"最小化到托盘"后无法召回窗口。
            tray = createTray(trayOptions);

            await ragHandlers.openRagObserverWindow();
            publishManagedBootstrapReady({ mainWindow: 'ready', preload: 'ready', renderer: 'ready', surface: 'rag-observer' });
            return;
        }

        // 注意：原 desktop-only 模式已移除。--desktop-only 参数现在仅作为
        // "启动后自动打开桌面窗口"的标志，所有 IPC 始终完整初始化。

        // Create the native window first, but load the renderer only after IPC registration.
        createWindow({ deferLoad: true });
        tray = createTray(trayOptions);
        reportLauncherProgress('window-created', 0.38, '主窗口骨架已创建');
        installApplicationMenu({ toggleDevToolsForWindow, exportDiagnosticsSnapshot });

        const catalog = require('./modules/ipc/modelCatalogHandlers').registerModelCatalog({
            ipcMain, settingsManager: appSettingsManager, getMainWindow,
        });
        void catalog.refresh().catch(() => console.warn('[Models] 启动刷新通知失败'));

        // Add IPC handler for path operations
        ipcMain.handle('path:dirname', (event, p) => {
            return path.dirname(p);
        });
        // Add IPC handler for getting the extension name of a path
        ipcMain.handle('path:extname', (event, p) => {
            return path.extname(p);
        });
        ipcMain.handle('path:basename', (event, p) => {
            return path.basename(p);
        });


        // Group Chat IPC Handlers are now in modules/ipc/groupChatHandlers.js
        notesHandlers.initialize({
            openChildWindows,
            APP_DATA_ROOT_IN_PROJECT,
            SETTINGS_FILE
        });
        // 工作区索引在后台预热，不阻塞首屏。
        // 侧栏相关通道统一在注册层检查调用方窗口，策略表见 modules/ipc/sidePaneIpcPolicy.js
        const sidePaneGuard = domain => createSidePaneSenderGuard(domain, () => mainWindow,
            domain === 'browser' ? browserHandlers.isBrowserWindowSender : null);
        workspaceHandlers.initialize({ settingsManager: appSettingsManager, logger: console, ipcMain: guardIpcMain(ipcMain, sidePaneGuard('workspaces')) });
        stateSubscriptions.registerIpc(ipcMain, sidePaneGuard('state'));
        projectForgeHandlers.initialize({ workspaceService: workspaceHandlers.workspaceService, subscriptions: stateSubscriptions, ipcMain: guardIpcMain(ipcMain, sidePaneGuard('projectForge')) });
        // Git 也进领域表，但登记时就激活：模块只有 execFile 调用，没什么可省的，
        // 而状态面板首帧就会读工作区列表；仓库监听仍然等到第一个窗口订阅才开始
        domainActivator.register('git', {
            allowSender: sidePaneGuard('projectForge'),
            channels: gitHandlers.CHANNELS,
            load: () => gitHandlers,
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: domainIpc, workspaceService: workspaceHandlers.workspaceService, getMainWindow, subscriptions: stateSubscriptions }),
            dispose: mod => mod.dispose(),
            eager: true,
        });
        sourceHandlers.initialize({ workspaceService: workspaceHandlers.workspaceService, getMainWindow, ipcMain: guardIpcMain(ipcMain, sidePaneGuard('projectForge')) });
        const preloadApis = describeApis();
        // 侧栏几个领域启动时只登记通道，第一次调用才 require 并 initialize（状态见 lifecycle:get-main-snapshot 的 domains）
        const allowTerminal = sidePaneGuard('terminal');
        domainActivator.register('terminal', {
            allowSender: (event, channel) => !app.isQuitting && allowTerminal(event, channel),
            channels: channelsForDomain(preloadApis, 'terminal'),
            load: () => require('./modules/ipc/terminalHandlers'), // 侧栏终端（镜像自带终端会话）
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: domainIpc, workspaceService: workspaceHandlers.workspaceService, getMainWindow }),
            dispose: mod => mod.disposeAll(),
        });
        // 助手的长期心情（Agents/<id>/mood.json）：聊天请求经 chatHandlers 喂进来，变化广播给所有窗口（侧栏立绘和其他显示助手形象的界面）
        configureAgentMood({
            agentDir: AGENT_DIR,
            broadcast: payload => BrowserWindow.getAllWindows().forEach((win) => {
                if (!win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('agent-mood-changed', payload);
            }),
        });
        domainActivator.register('modelTrajectory', {
            allowSender: sidePaneGuard('modelTrajectory'),
            channels: channelsForDomain(preloadApis, 'modelTrajectory'),
            load: () => require('./modules/ipc/modelTrajectoryHandlers'), // 侧栏调用轨迹（模型请求 / 响应记录）
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: domainIpc, getMainWindow }),
            dispose: mod => mod.disposeAll(),
        });
        // 浏览器访客会话的权限和协议限制要在任何 <webview> 出现之前就位，所以登记时就激活
        domainActivator.register('browser', {
            allowSender: sidePaneGuard('browser'),
            channels: channelsForDomain(preloadApis, 'browser'),
            load: () => browserHandlers,
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: domainIpc, getMainWindow }),
            dispose: mod => mod.dispose(),
            eager: true,
        });

        translatorHandlers.initialize({
            mainWindow,
            openChildWindows,
            projectRoot: PROJECT_ROOT,
            APP_DATA_ROOT_IN_PROJECT,
            SETTINGS_FILE
        });

        // open-rag-observer-window handler is registered once above and reuses openRagObserverWindow()

        windowHandlers.initialize(mainWindow, openChildWindows, {
            getMainWindow,
            settingsManager: appSettingsManager,
            projectRoot: PROJECT_ROOT,
            hasActiveMainChatWork: () => Boolean(
                chatCoreHost?.hasActiveWork?.()
                || chatCoreGroup.hasActiveRound()
                || require('./modules/ipc/gameHandlers').hasActiveGameWork?.()
            ),
        });
        forumHandlers.initialize({ USER_DATA_DIR }); // Initialize forum handlers
        memoHandlers.initialize({ USER_DATA_DIR }); // Initialize memo handlers

        // ⚠️ agentHandlers 必须在 assistantHandlers 之前初始化
        // 因为 assistantHandlers 依赖 getAgentConfigById 函数，该函数需要 AGENT_DIR_CACHE 已被初始化
        const agentActions = agentHandlers.initialize({
            AGENT_DIR,
            USER_DATA_DIR,
            SETTINGS_FILE,
            USER_AVATAR_FILE,
            getSelectionListenerStatus: assistantHandlers.getSelectionListenerStatus,
            stopSelectionListener: assistantHandlers.stopSelectionListener,
            startSelectionListener: assistantHandlers.startSelectionListener,
            settingsManager: appSettingsManager,
            agentConfigManager,
            historyMutationQueue,
            chatCore: chatCoreHost,
        });

        await assistantHandlers.initialize({ SETTINGS_FILE });
        reportLauncherProgress('assistant-ready', 0.56, '小助手已经醒来');
        fileDialogHandlers.initialize(mainWindow, {
            USER_DATA_DIR,
            APP_DATA_ROOT_IN_PROJECT,
            AGENT_DIR,
            GROUP_DIR: path.join(APP_DATA_ROOT_IN_PROJECT, 'AgentGroups'),
            historyMutationQueue,
            // 附件编辑要找的在途消息：单聊与群聊的都在聊天核心里
            topicAdmission: createQueuedMessageSource({ core: coreHistoryWriter }),
            getSelectionListenerStatus: assistantHandlers.getSelectionListenerStatus,
            stopSelectionListener: assistantHandlers.stopSelectionListener,
            startSelectionListener: assistantHandlers.startSelectionListener,
            openChildWindows,
            getMainWindow,
            getHistoryMutationQueue: () => historyMutationQueue,
            isQuitting: () => Boolean(app.isQuitting || isFinalizingQuit),
            USER_AVATAR_FILE,
            settingsManager: appSettingsManager,
            agentConfigManager,
        });
        deepWikiHandlers.initialize({ mainWindow });
        if (!gameService) {
            const { GameService } = require('./modules/services/gameService');
            gameService = new GameService({ appDataRoot: APP_DATA_ROOT_IN_PROJECT });
            await gameService.initialize();
        }
        const groupActions = groupChatHandlers.initialize(mainWindow, {
            AGENT_DIR,
            USER_DATA_DIR,
            getMainWindow,
            getSelectionListenerStatus: assistantHandlers.getSelectionListenerStatus,
            stopSelectionListener: assistantHandlers.stopSelectionListener,
            startSelectionListener: assistantHandlers.startSelectionListener,
            historyMutationQueue,
            chatCore: chatCoreHost,
            gameService
        });
        regexHandlers.initialize({ AGENT_DIR });
        const chatActions = chatHandlers.initialize(mainWindow, {
            AGENT_DIR,
            USER_DATA_DIR,
            APP_DATA_ROOT_IN_PROJECT,
            NOTES_AGENT_ID,
            getSelectionListenerStatus: assistantHandlers.getSelectionListenerStatus,
            stopSelectionListener: assistantHandlers.stopSelectionListener,
            startSelectionListener: assistantHandlers.startSelectionListener,
            agentConfigManager,
            settingsManager: appSettingsManager,
            composerDraftStore,
            historyMutationQueue,
            chatCore: chatCoreHost
        });
        scholarAgent = require('./modules/ipc/scholarHandlers').initializeScholar({
            listAgents: () => agentHandlers.getAgentsInternal({ AGENT_DIR }),
            readAgent: id => agentConfigManager.readAgentConfig(id),
            appDataRoot: APP_DATA_ROOT_IN_PROJECT, getMainWindow, openChildWindows,
            readSettings: () => appSettingsManager.readSettings(),
            getMusicState: musicHandlers.getMusicState
        });
        const topicLibrary = require('./modules/ipc/topicLibraryHandlers').initializeTopicLibrary({
            getMainWindow, agentDir: AGENT_DIR, groupDir: path.join(APP_DATA_ROOT_IN_PROJECT, 'AgentGroups'),
            userAvatarFile: USER_AVATAR_FILE, openChildWindows,
            historyQueue: historyMutationQueue, agentConfigManager, jev: globalJevService,
            archiveHost: { move: async (...args) => {
                await waitForTopicArchive();
                return archiveHost.move(...args);
            } },
            statePath: path.join(APP_DATA_ROOT_IN_PROJECT, 'topic-library', 'outline-batch.json'),
        });
        mobileHub?.setHostActions({
            agentDir: AGENT_DIR,
            groupDir: GROUP_DIR,
            userDataDir: USER_DATA_DIR,
            userAvatarFile: USER_AVATAR_FILE,
            settingsManager: appSettingsManager,
            archiveHost,
            waitForTopicArchive,
            agentConfigManager,
            groupChat,
            getMainWindow,
            notifyTopicLibraryChanged: payload => topicLibrary?.notifyOwnerChanged?.(payload),
            agentActions,
            chatActions,
            groupActions,
        });
        domainActivator.register('sideChat', {
            allowSender: sidePaneGuard('sideChat'),
            channels: channelsForDomain(preloadApis, 'sideChat'),
            load: () => require('./modules/ipc/sideChatHandlers'), // Workspace Side Chat handlers
            init: (mod, { ipcMain: domainIpc }) => mod.initialize({ ipcMain: domainIpc, USER_DATA_DIR, AGENT_DIR, historyMutationQueue, getMainWindow }),
        });

        sovitsHandlers.initialize(mainWindow, appSettingsManager); // Initialize SovitsTTS handlers
        musicHandlers.initialize({ mainWindow, openChildWindows, APP_DATA_ROOT_IN_PROJECT, startAudioEngine, stopAudioEngine, settingsManager: appSettingsManager });
        diceHandlers.initialize({ projectRoot: PROJECT_ROOT });
        themeHandlers.initialize({ mainWindow, openChildWindows, projectRoot: PROJECT_ROOT, APP_DATA_ROOT_IN_PROJECT, settingsManager: appSettingsManager });
        emoticonHandlers.initialize({ mainWindow, SETTINGS_FILE, APP_DATA_ROOT_IN_PROJECT, settingsManager: appSettingsManager });
        emoticonHandlers.setupEmoticonHandlers();
        canvasHandlers.initialize({ mainWindow, openChildWindows, CANVAS_CACHE_DIR });
        await installChartEmbedProtocol({ protocol, net: require('electron').net, projectRoot: PROJECT_ROOT });
        scriptoriumPages.installProtocol();
        chartService = await chartHandlers.initialize({
            projectRoot: PROJECT_ROOT,
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            mainWindow,
            getMainWindow,
            openChildWindows,
            logger: console,
        });
        configureDocxHandlers({
            mainWindow,
            openChildWindows,
            projectRoot: PROJECT_ROOT,
            appDataRoot: APP_DATA_ROOT_IN_PROJECT
        });
        scriptoriumAgentControl = new ScriptoriumAgentControlService().initialize({
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            documentHandlers: docxHandlers,
            logger: console,
        });
        desktopHandlers.initialize({
            mainWindow,
            openChildWindows,
            settingsManager: appSettingsManager,
            APP_DATA_ROOT_IN_PROJECT,
            appFeatures,
        });
        await embeddedAppSessions?.closeAll();
        embeddedAppTasks?.dispose('main-window-reinitialized');
        embeddedAppTasks = new SenderTaskRegistry({ label: 'embedded-app-tasks' });
        embeddedAppSessions = createEmbeddedAppSessionManager({
            embeddedPlugins,
            mainWindow,
            powerMonitor,
            launchStandalone: desktopHandlers.launchVchatApp,
        });
        require('./modules/ipc/embeddedAppHandlers').registerEmbeddedAppHandlers({
            ipcMain, embeddedAppSessions, embeddedAppTasks,
        });
        ipcMain.removeHandler('lifecycle:get-main-snapshot');
        const buildMainLifecycleSnapshot = () => {
            const embedded = embeddedAppSessions.list();
            return {
                embeddedSessions: embedded.sessions,
                activeEmbeddedAction: embedded.activeAction,
                tasks: embeddedAppTasks.snapshot(),
                // 进行中的回复：聊天核心事件流里的现状
                chatTasks: chatCoreHost?.activity() || [],
                domains: domainActivator.snapshot(),
                subscriptions: stateSubscriptions.snapshot(),
                gitWatchers: gitHandlers.watchSnapshot(),
                mainWindowResponsiveness: { ...mainWindowResponsiveness },
                // 稳定性日志摘要（计数 + 最近条目）与启动标记，见 modules/stabilityLog.js / modules/launchMarks.js
                stability: stabilityLog.snapshot(),
                standardStreamErrors: { ...standardStreamErrors },
                launch: launchMarks.snapshot(),
                // 终端执行器是否已在主进程加载：侧栏终端第一次用到才 require；分布式服务器开着时它的插件加载也会拉起它
                terminalExecutor: {
                    loaded: TERMINAL_EXECUTOR_PATHS.some(executorPath => Boolean(require.cache[executorPath])),
                    distributedServer: Boolean(distributedServer),
                },
            };
        };
        ipcMain.handle('lifecycle:get-main-snapshot', event => {
            embeddedAppSessions.assertMainRenderer(event);
            return buildMainLifecycleSnapshot();
        });
        // 渲染器把监听器都挂好后发一次就绪信号：记为 renderer-ready 启动标记，并把整条启动时间线写进稳定性日志。
        // 只认主窗口；渲染进程恢复后的第二次就绪不改时间（标记只记第一次）。
        ipcMain.on('lifecycle:renderer-ready', event => {
            if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) return;
            if (launchMarks.mark('renderer-ready')) stabilityLog.note('launch', launchMarks.summary());
            void fileDialogHandlers.restoreTextViewersOnLaunch?.();
            // 兜底：即使启动耗时超过 20s 轮询死线或窗口处于后台不可见，收到就绪信号仍确保拉起分布式服务器
            setImmediate(() => {
                void startDistributedServerAfterRenderer();
            });
        });
        // 诊断导出复用同一份生命周期快照；侧栏终端处理器是懒加载的，没加载就只记 loaded:false

        diagnosticsExporter = createDiagnosticsExporter({
            app,
            BrowserWindow,
            webContents,
            getLifecycleSnapshot: buildMainLifecycleSnapshot,
            getTerminalSnapshot: () => {
                const loaded = require.cache[TERMINAL_HANDLERS_PATH];
                if (!loaded) return { loaded: false };
                const state = typeof loaded.exports?.snapshot === 'function' ? loaded.exports.snapshot() : {};
                return { loaded: true, ...state };
            },
        });
        ipcMain.handle('diagnostics:export-snapshot', async event => {
            embeddedAppSessions.assertMainRenderer(event);
            return exportDiagnosticsSnapshot();
        });
        loomManager = await loomManagerModule.initialize({
            getMainWindow,
            projectRoot: PROJECT_ROOT,
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            mainWindow,
            openChildWindows
        });
        desktopRemoteHandlers.initialize({ mainWindow });
        reportLauncherProgress('workspace-ready', 0.76, '工作空间与功能模块已连接');
        promptHandlers.initialize({ AGENT_DIR, APP_DATA_ROOT_IN_PROJECT });
        require('./modules/services/conversationContext').initialize({
            load: owner => owner.type === 'agent'
                ? agentConfigManager.readAgentConfig(owner.id)
                : groupChat.getAgentGroupConfig(owner.id),
            update: (owner, mutate) => owner.type === 'agent'
                ? agentConfigManager.updateAgentConfig(owner.id, mutate)
                : groupChat.mutateGroupConfig(owner.id, mutate),
            workspace: () => ({
                workspaces: workspaceHandlers.workspaceService.list(),
                activeWorkspaceId: workspaceHandlers.getActiveWorkspaceId(),
                promptSettings: workspaceHandlers.getPromptSettings(),
            }),
            rules: () => tavernHandlers.readStore(),
        });
        tavernHandlers.initialize({ APP_DATA_ROOT_IN_PROJECT });
        voiceHandlers.initialize({ mainWindow, openChildWindows, settingsManager: appSettingsManager, projectRoot: PROJECT_ROOT });
        localSttHandlers.initialize({ appDataRoot: APP_DATA_ROOT_IN_PROJECT });
        // 应用功能模块拿到的宿主能力（modules/appFeatures.js 的 register(host)）
        appFeatures.registerAll({
            getMainWindow,
            setApplicationRegistrar: fn => { registerLocalApplication = fn; },
            embeddedPlugins, closePluginTab: action => embeddedAppSessions?.close(action),
            hooks: hostHooks,
            tts: sovitsHandlers,
            stt: localSttHandlers,
            mainWindow,
            projectRoot: PROJECT_ROOT,
            appDataRoot: APP_DATA_ROOT_IN_PROJECT,
            agentDir: AGENT_DIR,
            // 读服务器设置；写话题时与其他写入串行、用插件建话题的同一套助手操作
            readSettings: () => appSettingsManager.readSettings(),
            historyQueue: () => historyMutationQueue,
            submitTopicMessage: () => (topicSubmission ? request => topicSubmission.submit(request) : null),
            agentOps: () => pluginAgentOperationService,
        });

        ipcMain.on('minimize-to-tray', () => {
            if (mainWindow) {
                mainWindow.hide();
            }
        });

        // 分布式服务由渲染器正式就绪点触发；不要在首屏关键路径中启动
        // 分布式插件发现、初始化和网络监听。

        app.on('activate', () => {
            // On macOS, re-show the main window when the dock icon is clicked.
            if (mainWindow && !mainWindow.isDestroyed()) {
                if (!mainWindow.isVisible()) {
                    mainWindow.show();
                }
                mainWindow.focus();
            }
            // If the main window has been closed (mainWindow is null), create a new one.
            else if (BrowserWindow.getAllWindows().length === 0) {
                createWindow();
            }
        });

        const noteMiniShortcutRegistered = globalShortcut.register('Super+Alt+Z', () => {
            notesHandlers.createOrFocusNoteMiniWindow();
        });
        if (!noteMiniShortcutRegistered) {
            console.warn('[Main] Failed to register global shortcut: Super+Alt+Z');
        }

        // --- Platform Info IPC Handler ---
        ipcMain.handle('get-platform', () => {
            return process.platform;
        });

        // Scriptorium 不再预热，由 loadDocxHandlers() 在首次使用时按需加载。
        reportLauncherProgress('renderer-loading', 0.9, '正在绘制聊天界面');
        void loadMainWindow().catch((error) => {
            console.error('[Main] Main window load failed:', error);
        });

        // --- 自动打开桌面窗口 ---
        // 当使用 --desktop-only 参数启动时，在所有 IPC 初始化完成后自动打开桌面窗口
        if (isAutoOpenDesktop) {
            console.log('[Main] --desktop-only flag detected. Auto-opening desktop window after full initialization.');
            // 延迟打开，确保主窗口已完全就绪
            setTimeout(async () => {
                await desktopHandlers.openDesktopWindow();
                console.log('[Main] Desktop window auto-opened.');
            }, 1000);
        }
    });

    const viewerPython = require('./modules/ipc/textViewerPython').registerViewerPython({
        ipcMain, projectRoot: PROJECT_ROOT,
    });

    app.on('window-all-closed', () => {
        if (process.platform !== 'darwin') {
            app.quit();
        }
    });

    const handleGracefulShutdownSignal = (signal) => {
        if (receivedShutdownSignal) return;
        receivedShutdownSignal = true;
        console.log(`[Main] Received ${signal}, initiating graceful quit...`);
        app.isQuitting = true;
        if (app.isReady()) {
            app.quit();
        } else {
            try { composerDraftStore.persistOnExitSync(); } catch {}
            process.exit(0);
        }
    };
    process.on('SIGTERM', () => handleGracefulShutdownSignal('SIGTERM'));
    process.on('SIGINT', () => handleGracefulShutdownSignal('SIGINT'));

    app.on('before-quit', async (event) => {
        if (quitCleanupFinished) return;
        event.preventDefault();
        if (isFinalizingQuit) return;
        isFinalizingQuit = true;
        app.isQuitting = true;
        clearMainRendererRecoveryTimers();

        // 优化：立即隐藏所有窗口提供即时反馈，因为主进程清理（如音频引擎、分布式服务器）可能耗时数秒
        BrowserWindow.getAllWindows().forEach(w => {
            if (!w.isDestroyed()) w.hide();
        });

        try {
            await runCleanupSteps([
                ['VCPLog', () => vcpLog.dispose()],
                ['viewer Python', () => viewerPython.dispose()],
            ]);
            await performQuitCleanup();
        } catch (error) {
            console.warn('[Main] Cleanup before quit encountered an issue:', error);
        } finally {
            quitCleanupFinished = true;
            app.quit();
        }
    });

    app.on('will-quit', () => {
        // 0. Clean up the ready signal file for the native splash screen
        const readyFile = NATIVE_SPLASH_READY_FILE;
        if (fs.existsSync(readyFile)) {
            fs.unlinkSync(readyFile);
        }

        // 只释放用过的侧栏领域，没激活过的不会为了退出而加载
        domainActivator.disposeAll({ final: true });
        stateSubscriptions.dispose();

        // 1. 停止所有底层监听器
        console.log('[Main] App is quitting. Stopping all listeners...');
        assistantHandlers.stopSelectionListener();
        assistantHandlers.stopMouseListener();

        // 2. 注销所有全局快捷键
        globalShortcut.unregisterAll();
        if (tray && !tray.isDestroyed()) tray.destroy();
        tray = null;
        console.log('[Main] All global shortcuts unregistered.');

        // 3. Stop the speech recognizer
        const speechRecognizer = require('./modules/speechRecognizer');
        speechRecognizer.shutdown(); // Use the new shutdown function to close the browser

        // 5. Distributed server cleanup is handled in before-quit.

        // 6. Stop the dice server & synchronously clean temporary attachment edit sessions
        diceHandlers.stopDiceServer();
        fileDialogHandlers.disposeAttachmentEditSessionsSync?.();

        // 7. Audio engine cleanup is handled in before-quit.

        // 8. 强制销毁所有窗口
        console.log('[Main] Destroying all open windows...');
        BrowserWindow.getAllWindows().forEach(win => {
            if (win && !win.isDestroyed()) {
                win.destroy();
            }
        });
    });

    require('./modules/ipc/topicMarkdownExport').registerTopicMarkdownExport({
        ipcMain, dialog, shell, getMainWindow,
    });

    const vcpLog = require('./modules/services/vcpLogConnection').createVcpLogConnection({
        notify: sendToMain,
        onIncoming(data) {
            require('./Groupmodules/streamWatchdog').noteToolApprovalMessage(data);
            return asyncResultDelivery?.handlePush(data);
        },
        onOutgoing(data) {
            require('./Groupmodules/streamWatchdog').noteToolApprovalMessage(data);
        },
    });
    ipcMain.on('connect-vcplog', (_event, options) => vcpLog.connect(options));
    ipcMain.on('disconnect-vcplog', () => vcpLog.disconnect());
    ipcMain.on('send-vcplog-message', (_event, data) => vcpLog.send(data));
}
