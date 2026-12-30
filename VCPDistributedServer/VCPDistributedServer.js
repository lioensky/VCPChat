// VCPDistributedServer.js
const WebSocket = require('ws');
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs').promises;
const fsSync = require('fs');
const dotenv = require('dotenv');
const os = require('os');
const mime = require('mime-types');
const chokidar = require('chokidar');
 // const { ipcMain } = require('electron'); // This was incorrect. ipcMain should be injected.
const pluginManager = require('./Plugin.js');
const { ensureEnvFileSync } = require('./shared/envBootstrap.js');
const GENERATED_LISTS_CONFIG_PATH = path.join(__dirname, '..', 'AppData', 'generated_lists', 'config.env');
const MUSIC_PLAYLIST_FILE_PATH = path.join(__dirname, '..', 'AppData', 'songlist.json');

// DEBUG_MODE is now passed in config
// const DEBUG_MODE = (process.env.DebugMode || "False").toLowerCase() === "true";

function loadGeneratedListsConfig() {
    try {
        if (!fsSync.existsSync(GENERATED_LISTS_CONFIG_PATH)) {
            return {};
        }
        return dotenv.parse(fsSync.readFileSync(GENERATED_LISTS_CONFIG_PATH));
    } catch (error) {
        console.error('[DistributedServer] Failed to read generated_lists/config.env:', error.message);
        return {};
    }
}

function getRequestRemoteAddress(req) {
    return req.socket?.remoteAddress || req.ip || '';
}

function isLoopbackAddress(address) {
    if (!address) return false;

    const normalized = String(address).trim().toLowerCase();
    return normalized === '127.0.0.1'
        || normalized === '::1'
        || normalized === '::ffff:127.0.0.1';
}

class DistributedServer {
    constructor(config = {}) {
        this.mainServerUrl = config.mainServerUrl;
        this.vcpKey = config.vcpKey;
        this.serverName = config.serverName || 'Unnamed-Distributed-Server';
        this.port = config.port || 0; // 0 表示随机选择一个可用端口
        this.debugMode = config.debugMode || false;
        this.rendererProcess = config.rendererProcess; // To communicate with the renderer
        this.handleMusicControl = config.handleMusicControl; // Inject the music control handler
        this.handleDiceControl = config.handleDiceControl; // Inject the dice control handler
        this.handleCanvasControl = config.handleCanvasControl; // Inject the canvas control handler
        this.handleFlowlockControl = config.handleFlowlockControl; // Inject the flowlock control handler
        this.handleDesktopRemoteControl = config.handleDesktopRemoteControl; // Inject the desktop remote control handler
        this.chatDataService = config.chatDataService || null; // Shared VCP-CDS facade owned by Electron.
        this.appDataRoot = config.appDataRoot || null;
        this.loomManager = config.loomManager || null; // Shared VCP Loom manager owned by Electron.
        this.scriptoriumAgentControl = config.scriptoriumAgentControl || null;
        this.scholarAgent = config.scholarAgent || null;
        this.pluginAgentOperationService = config.pluginAgentOperationService || null;
        this.updateTurnBookmarks = config.updateTurnBookmarks;
        this.chartService = config.chartService || null;
        this.gameService = config.gameService || null;
        this.workspaceService = config.workspaceService || null; // 工作区只读门面（白名单来源）
        this.onToolResult = typeof config.onToolResult === 'function' ? config.onToolResult : null; // 工具调用成功后的旁路通知，不影响返回结果
        this.ws = null;
        this.app = express(); // 创建 Express 应用
        this.server = http.createServer(this.app); // 创建 HTTP 服务器
        this.baseReconnectInterval = Number.isFinite(config.reconnectInterval) && config.reconnectInterval > 0
            ? config.reconnectInterval
            : 5000;
        this.reconnectInterval = this.baseReconnectInterval;
        const defaultJsonParser = express.json({ limit: '2mb' });
        const defaultUrlencodedParser = express.urlencoded({ extended: false, limit: '2mb' });
        const isMobileSyncPath = req => req.path === '/api/mobile-sync'
            || req.path.startsWith('/api/mobile-sync/');
        // MobileSync owns strict per-route parsers and NDJSON/raw streaming
        // budgets. Bypassing the generic parser here prevents it from
        // buffering or rejecting the sync body before the plugin can apply
        // those limits; every other Chat route keeps the existing 2 MiB cap.
        this.app.use((req, res, next) => isMobileSyncPath(req)
            ? next()
            : defaultJsonParser(req, res, next));
        this.app.use((req, res, next) => isMobileSyncPath(req)
            ? next()
            : defaultUrlencodedParser(req, res, next));
        this.maxReconnectInterval = 60000;
        this.reconnectJitterRatio = Number.isFinite(config.reconnectJitterRatio) && config.reconnectJitterRatio >= 0
            ? config.reconnectJitterRatio
            : 0.3;
        this.reconnectGraceMs = Number.isFinite(config.reconnectGraceMs) && config.reconnectGraceMs >= 0
            ? config.reconnectGraceMs
            : 30000;
        this.maxBufferedResults = 64;
        this.nodeInstanceId = (typeof config.nodeInstanceId === 'string' && config.nodeInstanceId.trim())
            ? config.nodeInstanceId.trim()
            : crypto.randomUUID();
        this.inFlightRequests = new Map(); // requestId -> { controller, toolName, startedAt, cancelled }
        this.pendingOutboundResults = new Map(); // requestId -> { payload, createdAt }
        this.reconnectGraceTimer = null;
        this.heartbeatIntervalMs = 30000;
        this.maxMissedHeartbeats = 2;
        this.reconnectTimeoutId = null; // To keep track of the reconnect timeout
        this.stopped = false; // Flag to prevent reconnection when stopped manually
        this.stopPromise = null;
        this.initializePromise = null;
        this.initialConnection = true; // Flag to handle one-time actions on first connect
        this.staticPlaceholderUpdateInterval = null; // 新增：静态占位符更新定时器
        this.musicPlaylistWatcher = null;
        this.musicPlaylistUpdateTimeout = null;
        this.lastMusicPlaylistSignature = null;
    }

    async bindHttpServer(preferredPort) {
        const tryListen = (port) => new Promise((resolve, reject) => {
            const onError = (error) => {
                this.server.off('listening', onListening);
                reject(error);
            };
            const onListening = () => {
                this.server.off('error', onError);
                resolve(this.server.address());
            };

            this.server.once('error', onError);
            this.server.once('listening', onListening);
            this.server.listen(port, '0.0.0.0');
        });

        try {
            return await tryListen(preferredPort);
        } catch (error) {
            if (error && error.code === 'EADDRINUSE' && preferredPort !== 0) {
                console.warn(`[${this.serverName}] Port ${preferredPort} is already in use. Falling back to a random available port.`);
                return tryListen(0);
            }
            throw error;
        }
    }

    initialize() {
        if (!this.initializePromise) {
            this.initializePromise = this.initializeInBackground();
        }
        return this.initializePromise;
    }

    async initializeInBackground() {
        if (this.stopped) return;
        console.log(`[${this.serverName}] Initializing...`);

        // Load server-specific config (bootstrap from config.env.example on first run)
        const { activePath: serverConfigPath } = ensureEnvFileSync(__dirname, {
            pairs: [['config.env', 'config.env.example']],
        });
        try {
            if (serverConfigPath && fsSync.existsSync(serverConfigPath)) {
                const serverEnv = dotenv.parse(fsSync.readFileSync(serverConfigPath));
                if (serverEnv.ServerName && serverEnv.ServerName.trim()) {
                    this.serverName = serverEnv.ServerName.trim();
                }
                if (serverEnv.DIST_SERVER_PORT) {
                    const newPort = parseInt(serverEnv.DIST_SERVER_PORT, 10);
                    if (!isNaN(newPort)) {
                        this.port = newPort;
                        console.log(`[${this.serverName}] Port loaded from config.env: ${this.port}`);
                    }
                }
            }
        } catch (e) {
            console.error(`[${this.serverName}] Error reading server config.env:`, e);
        }

        // The base path should be relative to this file's location.
        const basePath = path.dirname(require.resolve('./VCPDistributedServer.js'));
        pluginManager.setProjectBasePath(basePath);
        const startupOptions = { shouldStop: () => this.stopped };
        await pluginManager.loadPlugins(startupOptions);
        if (this.stopped) return;

        // 初始化服务类插件，并将主进程持有的共享服务依赖注入 direct 模块。
        await pluginManager.initializeServices(this.app, null, basePath, {
            chatDataService: this.chatDataService,
            appDataRoot: this.appDataRoot,
            loomManager: this.loomManager,
            scriptoriumAgentControl: this.scriptoriumAgentControl,
            scholarAgent: this.scholarAgent,
            pluginAgentOperationService: this.pluginAgentOperationService,
            updateTurnBookmarks: this.updateTurnBookmarks,
            chartService: this.chartService,
            gameService: this.gameService,
            workspaceService: this.workspaceService,
        }, startupOptions);
        if (this.stopped) return;
        this.registerDiagnosticRoutes();

        await this.bindHttpServer(this.port);
        if (this.stopped) return;
            this.port = this.server.address().port; // 获取实际监听的端口
            console.log(`[${this.serverName}] HTTP server listening on 0.0.0.0:${this.port}`);

            // 注入端口到插件管理器，用于构造回调 URL
            pluginManager.setServerPort(this.port);
            require('./forgeGateway')(this.app, pluginManager, this.workspaceService);

            // 注册异步插件回调接口
            this.app.post('/plugin/callback', (req, res) => {
                const callbackData = req.body;
                if (this.debugMode) console.log(`[${this.serverName}] Received plugin callback:`, callbackData);
                
                // 通过 WebSocket 隧道转发回调数据到主服务器
                const payload = {
                    type: 'plugin_callback_forward',
                    data: {
                        serverName: this.serverName,
                        callbackData: callbackData
                    }
                };
                this.sendMessage(payload);
                res.status(200).json({ status: 'success', message: 'Callback forwarded to main server.' });
            });

            // 由分布式服务器自身监听本地音乐列表，无需 IPC。
            this.setupMusicPlaylistWatcher();

            // 在 HTTP 服务器启动后，再连接到主服务器
            this.connect();
    }

    registerDiagnosticRoutes() {
        const generatedConfig = loadGeneratedListsConfig();
        const fileKey = generatedConfig.file_key;

        if (!fileKey) {
            console.error(`[${this.serverName}] DesktopRemote test route disabled: missing file_key in AppData/generated_lists/config.env.`);
            return;
        }

        this.app.post(/\/pw=([^\/]+)\/desktop-remote-test/, async (req, res) => {
            const requestKey = req.params[0];
            const remoteAddress = getRequestRemoteAddress(req);

            if (!isLoopbackAddress(remoteAddress)) {
                return res.status(403).json({
                    success: false,
                    error: `Loopback only. Remote address: ${remoteAddress || 'unknown'}`,
                    stage: 'auth',
                });
            }

            if (requestKey !== fileKey) {
                return res.status(401).json({
                    success: false,
                    error: 'Unauthorized',
                    stage: 'auth',
                });
            }

            let commandPayload;
            try {
                const normalized = await pluginManager.processToolCall('DesktopRemote', req.body || {});
                commandPayload = typeof normalized === 'string' ? JSON.parse(normalized) : normalized;
            } catch (error) {
                return res.status(400).json({
                    success: false,
                    error: error.message || 'Failed to normalize DesktopRemote request.',
                    stage: 'normalize',
                });
            }

            try {
                if (typeof this.handleDesktopRemoteControl !== 'function') {
                    throw new Error('Desktop remote control handler is not configured.');
                }

                const result = await this.handleDesktopRemoteControl(commandPayload);
                if (!result || result.status !== 'success') {
                    const message = result?.message || result?.error || 'DesktopRemote handler failed.';
                    const stage = /timed out/i.test(message) ? 'renderer-timeout' : 'main-handler';
                    return res.status(stage === 'renderer-timeout' ? 504 : 500).json({
                        success: false,
                        error: message,
                        stage,
                        commandPayload,
                    });
                }

                return res.json({
                    success: true,
                    commandPayload,
                    result,
                });
            } catch (error) {
                const message = error.message || 'DesktopRemote handler failed.';
                const stage = /timed out/i.test(message) ? 'renderer-timeout' : 'main-handler';
                return res.status(stage === 'renderer-timeout' ? 504 : 500).json({
                    success: false,
                    error: message,
                    stage,
                    commandPayload,
                });
            }
        });

        console.log(`[${this.serverName}] DesktopRemote test route enabled: /pw=<file_key>/desktop-remote-test`);
    }

    connect() {
        if (this.stopped) {
            console.log(`[${this.serverName}] Server is stopped, not connecting.`);
            return;
        }
        if (!this.mainServerUrl || !this.vcpKey) {
            console.error(`[${this.serverName}] Error: mainServerUrl or vcpKey is not configured. Cannot connect.`);
            return;
        }

        const connectionUrl = `${this.mainServerUrl.replace(/^http/, 'ws')}/vcp-distributed-server/VCP_Key=${this.vcpKey}`;
        console.log(`[${this.serverName}] Attempting to connect to main server at ${connectionUrl}`);

        // this.ws 现在是一个纯粹的客户端实例（对齐主服务端 256MB maxPayload 上限）
        const configuredMaxPayloadMB = Number(process.env.WEBSOCKET_MAX_PAYLOAD_MB);
        const maxPayloadBytes = (Number.isFinite(configuredMaxPayloadMB) && configuredMaxPayloadMB > 0
            ? configuredMaxPayloadMB
            : 256) * 1024 * 1024;
        const socket = new WebSocket(connectionUrl, { maxPayload: maxPayloadBytes });
        this.ws = socket;
        this.watchConnection(socket);

        socket.on('open', async () => {
            if (this.ws !== socket) return;
            console.log(`[${this.serverName}] Successfully connected to main server.`);
            this.reconnectInterval = this.baseReconnectInterval;
            this.clearReconnectGraceTimer();
            this.registerTools();
            this.flushPendingOutboundResults();
            await this.reportIPAddress();
            await this.pushMusicPlaylistUpdate('websocket_open');
            
            // 新增：设置静态占位符定期推送
            this.setupStaticPlaceholderUpdates();
        });

        socket.on('message', (message) => {
            if (this.ws !== socket) return;
            this.handleMainServerMessage(message);
        });
        
        socket.on('close', () => {
            if (this.ws && this.ws !== socket) return;
            console.log(`[${this.serverName}] Disconnected from main server.`);
            // 新增：清理静态占位符更新定时器
            this.clearStaticPlaceholderUpdates();
            this.armReconnectGraceTimer();
            this.scheduleReconnect();
        });

        socket.on('error', (error) => {
            console.error(`[${this.serverName}] WebSocket client error:`, error.message);
            // 'close' 事件会自动被触发，所以这里不需要额外的处理
        });
    }

    /**
     * 网络抖动时对端的关闭通知可能丢失，本地仍显示已连接，工具却已被主服务器注销。
     * 定期 ping，连续多次没有任何回应就断开，走原有的重连和重新登记。
     */
    watchConnection(socket) {
        let timer = null;
        let transport = null;
        let missed = 0;
        let bytesRead = 0;
        let buffered = 0;
        const beat = () => {
            if (socket.readyState !== WebSocket.OPEN) {
                clearInterval(timer);
                return;
            }
            // 收到过数据，或积压的数据正在减少（慢链路上传大结果），都说明连接还活着
            const alive = (transport?.bytesRead ?? 0) !== bytesRead || socket.bufferedAmount < buffered;
            bytesRead = transport?.bytesRead ?? 0;
            buffered = socket.bufferedAmount;
            missed = alive ? 0 : missed + 1;
            if (missed > this.maxMissedHeartbeats) {
                console.warn(`[${this.serverName}] Main server stopped responding. Dropping the connection to reconnect.`);
                socket.terminate();
                return;
            }
            socket.ping();
        };
        socket.on('upgrade', response => { transport = response.socket; });
        socket.on('open', () => {
            timer = setInterval(beat, this.heartbeatIntervalMs);
            timer.unref?.();
        });
    }

    clearReconnectGraceTimer() {
        if (this.reconnectGraceTimer) {
            clearTimeout(this.reconnectGraceTimer);
            this.reconnectGraceTimer = null;
        }
    }

    armReconnectGraceTimer() {
        if (this.stopped) return;
        if (this.inFlightRequests.size === 0 && this.pendingOutboundResults.size === 0) return;
        if (this.reconnectGraceMs <= 0) {
            this.pendingOutboundResults.clear();
            this.abortAllInFlightRequests('Distributed WebSocket disconnected');
            return;
        }
        if (this.reconnectGraceTimer) return;
        this.reconnectGraceTimer = setTimeout(() => {
            this.reconnectGraceTimer = null;
            if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
            this.pendingOutboundResults.clear();
            this.abortAllInFlightRequests('Distributed WebSocket reconnect grace expired');
        }, this.reconnectGraceMs);
        this.reconnectGraceTimer.unref?.();
    }

    abortAllInFlightRequests(reason = 'Distributed tool call aborted') {
        for (const [requestId, entry] of this.inFlightRequests.entries()) {
            entry.cancelled = true;
            if (!entry.controller.signal.aborted) {
                const abortErr = new Error(`${reason} (${requestId})`);
                abortErr.name = 'AbortError';
                abortErr.code = 'ABORT_ERR';
                try { entry.controller.abort(abortErr); } catch { entry.controller.abort(); }
            }
        }
    }

    flushPendingOutboundResults() {
        if (!this.pendingOutboundResults.size || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        const now = Date.now();
        const maxAge = Math.max(this.reconnectGraceMs, 1000);
        const entries = [...this.pendingOutboundResults.entries()];
        this.pendingOutboundResults.clear();
        for (const [, item] of entries) {
            if (now - item.createdAt > maxAge * 2) continue;
            this.sendMessage(item.payload);
        }
    }

    deliverOrBufferToolResult(requestId, responsePayload, entry) {
        if (this.stopped || entry?.cancelled) return;
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.sendMessage(responsePayload);
            return;
        }
        if (this.reconnectGraceMs > 0) {
            if (this.pendingOutboundResults.size >= this.maxBufferedResults && !this.pendingOutboundResults.has(requestId)) {
                const oldestKey = this.pendingOutboundResults.keys().next().value;
                if (oldestKey !== undefined) this.pendingOutboundResults.delete(oldestKey);
            }
            this.pendingOutboundResults.set(requestId, { payload: responsePayload, createdAt: Date.now() });
            this.armReconnectGraceTimer();
        }
    }

    scheduleReconnect() {
        if (this.stopped) {
            console.log(`[${this.serverName}] Stop called, cancelling reconnection.`);
            return;
        }
        const ratio = this.reconnectJitterRatio;
        const jitterFactor = ratio > 0 ? (1 - ratio + Math.random() * 2 * ratio) : 1;
        const delayMs = Math.max(10, Math.round(this.reconnectInterval * jitterFactor));
        console.log(`[${this.serverName}] Attempting to reconnect in ${(delayMs / 1000).toFixed(1)}s...`);
        // 新增：清理静态占位符更新定时器
        this.clearStaticPlaceholderUpdates();
        // Clear any existing timeout to avoid multiple reconnect loops
        if (this.reconnectTimeoutId) {
            clearTimeout(this.reconnectTimeoutId);
        }
        this.reconnectTimeoutId = setTimeout(() => this.connect(), delayMs);
        // Exponential backoff
        this.reconnectInterval = Math.min(this.reconnectInterval * 2, this.maxReconnectInterval);
    }

    registerTools() {
        const manifests = pluginManager.getAllPluginManifests();

        // On the very first successful connection, send a notification about loaded plugins.
        if (this.initialConnection && manifests.length > 0) {
            const pluginCount = manifests.length;
            // Directly send a structured message to the renderer process for notification
            if (this.rendererProcess && !this.rendererProcess.isDestroyed()) {
                // Add a delay to give the renderer process time to set up its listeners
                setTimeout(() => {
                    if (this.rendererProcess && !this.rendererProcess.isDestroyed()) {
                        this.rendererProcess.send('vcp-log-message', {
                            type: 'vcp_log',
                            data: {
                                source: 'DistPluginManager',
                                content: `分布式服务器已启动，已推送 ${pluginCount} 个本地插件。`
                            }
                        });
                    }
                }, 1000); // 2-second delay
            }
            this.initialConnection = false; // Ensure this only runs once
        }

        const hasPendingRebind = this.inFlightRequests.size > 0 || this.pendingOutboundResults.size > 0;
        if (manifests.length > 0 || hasPendingRebind) {
            const payload = {
                type: 'register_tools',
                data: {
                    serverName: this.serverName,
                    nodeInstanceId: this.nodeInstanceId,
                    capabilities: { cancelTool: true },
                    inFlightRequestIds: [...this.inFlightRequests.keys()],
                    tools: manifests
                }
            };
            this.sendMessage(payload);
            console.log(`[${this.serverName}] Sent registration for ${manifests.length} tools to the main server.`);
        } else {
            if (this.debugMode) console.log(`[${this.serverName}] No local tools found to register.`);
        }
    }

    async reportIPAddress() {
        const { default: fetch } = await import('node-fetch');
        const networkInterfaces = os.networkInterfaces();
        const ipv4Addresses = [];
        let publicIp = null;

        for (const interfaceName in networkInterfaces) {
            const interfaces = networkInterfaces[interfaceName];
            for (const iface of interfaces) {
                if (iface.family === 'IPv4' && !iface.internal) {
                    ipv4Addresses.push(iface.address);
                }
            }
        }

        try {
            const response = await fetch('https://api.ipify.org?format=json');
            if (response.ok) {
                const data = await response.json();
                publicIp = data.ip;
            } else {
                console.error(`[${this.serverName}] Failed to fetch public IP, status: ${response.status}`);
            }
        } catch (e) {
            console.error(`[${this.serverName}] Could not fetch public IP:`, e.message);
        }
        
        const payload = {
            type: 'report_ip',
            data: {
                serverName: this.serverName,
                localIPs: ipv4Addresses,
                publicIP: publicIp
            }
        };
        this.sendMessage(payload);
        console.log(`[${this.serverName}] Reported IP addresses to main server: Local: ${ipv4Addresses.join(', ')}, Public: ${publicIp || 'N/A'}`);
    }

    // 新增：设置静态占位符定期更新
    setupStaticPlaceholderUpdates() {
        // 每30秒推送一次静态占位符值
        this.staticPlaceholderUpdateInterval = setInterval(() => {
            this.pushStaticPlaceholderValues();
        }, 30000); // 30秒
        
        // 立即推送一次
        setTimeout(() => {
            this.pushStaticPlaceholderValues();
        }, 2000); // 2秒后第一次推送
        
        if (this.debugMode) console.log(`[${this.serverName}] Static placeholder updates scheduled every 30 seconds.`);
    }

    // 新增：清理静态占位符更新定时器
    clearStaticPlaceholderUpdates() {
        if (this.staticPlaceholderUpdateInterval) {
            clearInterval(this.staticPlaceholderUpdateInterval);
            this.staticPlaceholderUpdateInterval = null;
            if (this.debugMode) console.log(`[${this.serverName}] Static placeholder update interval cleared.`);
        }
    }

    // 新增：推送静态占位符值到主服务器
    async pushStaticPlaceholderValues() {
        const placeholderValues = pluginManager.getAllPlaceholderValues();
        if (placeholderValues.size === 0) {
            return;
        }

        // 检查是否在settings.json中禁用了静态插件日志
        const logStaticPlugins = await this.shouldLogStaticPlugins();

        const payload = {
            type: 'update_static_placeholders',
            data: {
                serverName: this.serverName,
                placeholders: Object.fromEntries(placeholderValues)
            }
        };
        
        this.sendMessage(payload);
        if (this.debugMode && logStaticPlugins) {
            console.log(`[${this.serverName}] Pushed ${placeholderValues.size} static placeholder values to main server.`);
            for (const [key, value] of placeholderValues) {
                console.log(`  - ${key}: ${value.substring(0, 100)}${value.length > 100 ? '...' : ''}`);
            }
        }
    }

    setupMusicPlaylistWatcher() {
        if (this.musicPlaylistWatcher) {
            return;
        }

        this.musicPlaylistWatcher = chokidar.watch(MUSIC_PLAYLIST_FILE_PATH, {
            persistent: true,
            ignoreInitial: false,
            awaitWriteFinish: {
                stabilityThreshold: 500,
                pollInterval: 100
            }
        });

        const schedulePush = (reason) => {
            if (this.musicPlaylistUpdateTimeout) {
                clearTimeout(this.musicPlaylistUpdateTimeout);
            }
            this.musicPlaylistUpdateTimeout = setTimeout(() => {
                this.musicPlaylistUpdateTimeout = null;
                this.pushMusicPlaylistUpdate(reason).catch(error => {
                    console.error(`[${this.serverName}] Failed to push music playlist update:`, error.message);
                });
            }, 500);
        };

        this.musicPlaylistWatcher
            .on('add', () => schedulePush('file_added'))
            .on('change', () => schedulePush('file_changed'))
            .on('unlink', () => schedulePush('file_removed'))
            .on('error', error => {
                console.error(`[${this.serverName}] Music playlist watcher error:`, error.message);
            });

        console.log(`[${this.serverName}] Watching local music playlist: ${MUSIC_PLAYLIST_FILE_PATH}`);
    }

    async readMusicPlaylistSnapshot() {
        if (!fsSync.existsSync(MUSIC_PLAYLIST_FILE_PATH)) {
            return {
                exists: false,
                tracks: [],
                count: 0,
                updatedAt: new Date().toISOString()
            };
        }

        const rawContent = await fs.readFile(MUSIC_PLAYLIST_FILE_PATH, 'utf8');
        const parsed = JSON.parse(rawContent);
        if (!Array.isArray(parsed)) {
            throw new Error('songlist.json root value must be an array.');
        }

        const tracks = parsed
            .filter(track => track && typeof track === 'object')
            .map(track => ({
                path: typeof track.path === 'string' ? track.path : '',
                title: typeof track.title === 'string' ? track.title : '',
                artist: typeof track.artist === 'string' ? track.artist : '',
                album: typeof track.album === 'string' ? track.album : '',
                albumArt: typeof track.albumArt === 'string' ? track.albumArt : null,
                bitrate: typeof track.bitrate === 'number' ? track.bitrate : null,
                isRemote: track.isRemote === true,
                serverId: typeof track.serverId === 'string' ? track.serverId : undefined
            }));

        return {
            exists: true,
            tracks,
            count: tracks.length,
            updatedAt: new Date().toISOString()
        };
    }

    async pushMusicPlaylistUpdate(reason = 'manual') {
        let snapshot;
        try {
            snapshot = await this.readMusicPlaylistSnapshot();
        } catch (error) {
            console.error(`[${this.serverName}] Failed to read local music playlist:`, error.message);
            snapshot = {
                exists: fsSync.existsSync(MUSIC_PLAYLIST_FILE_PATH),
                tracks: [],
                count: 0,
                updatedAt: new Date().toISOString(),
                error: error.message
            };
        }

        const signature = JSON.stringify({
            exists: snapshot.exists,
            count: snapshot.count,
            tracks: snapshot.tracks,
            error: snapshot.error || null
        });

        if (signature === this.lastMusicPlaylistSignature && reason !== 'websocket_open') {
            if (this.debugMode) console.log(`[${this.serverName}] Music playlist unchanged, skip update.`);
            return;
        }
        this.lastMusicPlaylistSignature = signature;

        const payload = {
            type: 'music_playlist_update',
            data: {
                serverName: this.serverName,
                reason,
                playlistPath: MUSIC_PLAYLIST_FILE_PATH,
                ...snapshot
            }
        };

        this.sendMessage(payload);
        console.log(`[${this.serverName}] Reported local music playlist to main server. Count: ${snapshot.count}, Reason: ${reason}`);
    }

    async closeMusicPlaylistWatcher() {
        if (this.musicPlaylistUpdateTimeout) {
            clearTimeout(this.musicPlaylistUpdateTimeout);
            this.musicPlaylistUpdateTimeout = null;
        }

        if (this.musicPlaylistWatcher) {
            const watcher = this.musicPlaylistWatcher;
            this.musicPlaylistWatcher = null;
            await watcher.close();
            if (this.debugMode) console.log(`[${this.serverName}] Music playlist watcher closed.`);
        }
    }

    // 新增：检查是否应该记录静态插件日志
    async shouldLogStaticPlugins() {
        try {
            const settingsPath = path.join(__dirname, '..', 'AppData', 'settings.json');
            if (!fsSync.existsSync(settingsPath)) {
                return true; // 默认启用日志
            }
            const settings = JSON.parse(fsSync.readFileSync(settingsPath, 'utf8'));
            return settings.enableDistributedServerLogs !== false; // 默认启用，除非明确设置为false
        } catch (error) {
            if (this.debugMode) console.warn(`[${this.serverName}] Error reading settings for log control:`, error.message);
            return true; // 错误时默认启用日志
        }
    }

    async handleMainServerMessage(message) {
        try {
            const parsedMessage = JSON.parse(message);
            if (this.debugMode) console.log(`[${this.serverName}] Received message from main server:`, parsedMessage.type);

            if (parsedMessage.type === 'execute_tool') {
                await this.handleToolExecutionRequest(parsedMessage.data);
            } else if (parsedMessage.type === 'cancel_tool') {
                this.handleToolCancelRequest(parsedMessage.data);
            }
        } catch (e) {
            console.error(`[${this.serverName}] Error parsing message from main server:`, e);
        }
    }

    handleToolCancelRequest(data) {
        const requestId = data?.requestId;
        if (typeof requestId !== 'string' || !requestId) return;
        this.pendingOutboundResults.delete(requestId);
        const entry = this.inFlightRequests.get(requestId);
        if (!entry) return;
        entry.cancelled = true;
        if (!entry.controller.signal.aborted) {
            const abortErr = new Error(`Tool request ${requestId} cancelled by main server`);
            abortErr.name = 'AbortError';
            abortErr.code = 'ABORT_ERR';
            try { entry.controller.abort(abortErr); } catch { entry.controller.abort(); }
        }
        if (this.debugMode) console.log(`[${this.serverName}] Cancelled in-flight tool '${entry.toolName}' (requestId=${requestId}).`);
    }

    async handleToolExecutionRequest(data) {
        const { requestId, toolName, toolArgs, _vcpContext } = data;
        if (!requestId || !toolName) {
            console.error(`[${this.serverName}] Invalid tool execution request received.`);
            return;
        }

        if (this.debugMode) console.log(`[${this.serverName}] Executing tool '${toolName}' for request ID: ${requestId}`);

        const controller = new AbortController();
        const inFlightEntry = { controller, toolName, startedAt: Date.now(), cancelled: false };
        this.inFlightRequests.set(requestId, inFlightEntry);

        let responsePayload;
        try {
            // --- 新增：处理内部文件请求 ---
            if (toolName === 'internal_request_file') {
                if (controller.signal.aborted) throw controller.signal.reason || new Error('Request cancelled');
                // 关键改进：对接 FileFetcherServer 的新协议
                const { fileUrl } = toolArgs;
                if (!fileUrl || !fileUrl.startsWith('file://')) {
                    throw new Error(`Invalid or missing fileUrl parameter for internal_request_file.`);
                }

                try {
                    // 在分布式服务器自己的环境中，安全地将 URL 转换为本地路径
                    const { fileURLToPath } = require('url');
                    const filePath = fileURLToPath(fileUrl);

                    const fileBuffer = await fs.readFile(filePath);
                    const mimeType = mime.lookup(filePath) || 'application/octet-stream';
                    
                    responsePayload = {
                        type: 'tool_result',
                        data: {
                            requestId,
                            status: 'success',
                            result: {
                                status: 'success',
                                fileData: fileBuffer.toString('base64'),
                                mimeType: mimeType
                            }
                        }
                    };
                } catch (e) {
                    if (e.code === 'ENOENT') {
                        throw new Error(`File not found on distributed server: ${fileUrl}`);
                    } else if (e.code === 'ERR_INVALID_FILE_URL_PATH') {
                        throw new Error(`Invalid file URL path on distributed server: ${fileUrl}`);
                    } else {
                        throw new Error(`Error reading file on distributed server (${fileUrl}): ${e.message}`);
                    }
                }
                this.deliverOrBufferToolResult(requestId, responsePayload, inFlightEntry);
                if (this.debugMode) console.log(`[${this.serverName}] Sent file content for request ID: ${requestId}`);
                return; // 处理完毕，直接返回
            }
            // --- 结束：处理内部文件请求 ---

            // _vcpContext 来自受信任的 execute_tool 传输层，与模型生成的 toolArgs 隔离。
            const result = await pluginManager.processToolCall(toolName, toolArgs, {
                requestId,
                signal: controller.signal,
                vcpContext: _vcpContext && typeof _vcpContext === 'object'
                    ? { ..._vcpContext, requestId }
                    : { requestId }
            });
            if (this.onToolResult) {
                try {
                    this.onToolResult(toolName, toolArgs, result);
                } catch (hookError) {
                    console.warn(`[${this.serverName}] onToolResult hook failed:`, hookError?.message || hookError);
                }
            }
            let finalResult;

            // --- Special Handling for MusicController ---
            if (toolName === 'MusicController') {
                const commandPayload = (typeof result === 'string') ? JSON.parse(result) : result;
                if (commandPayload.status === 'error') {
                    throw new Error(commandPayload.error);
                }
                
                if (typeof this.handleMusicControl !== 'function') {
                    throw new Error('Music control handler is not configured for the Distributed Server.');
                }

                // Directly call the injected handler function from main.js
                const resultFromMain = await this.handleMusicControl(commandPayload);

                if (resultFromMain.status === 'error') {
                    throw new Error(resultFromMain.message);
                }
                
                if (commandPayload.command === 'getCurrentLyrics') {
                    // 与 FileOperator 一致，保留标准 result.content 文本块。
                    finalResult = resultFromMain.result;
                } else {
                    // For AI, we want a simple, natural language response.
                    let naturalResponse = `指令 '${commandPayload.command}' 已成功执行。`;
                    if (commandPayload.command === 'play' && commandPayload.target) {
                        naturalResponse = `已为您播放歌曲: ${commandPayload.target}`;
                    } else if (commandPayload.command === 'play') {
                        naturalResponse = `已恢复播放。`;
                    } else if (commandPayload.command === 'pause') {
                        naturalResponse = `已暂停播放。`;
                    } else if (commandPayload.command === 'next') {
                        naturalResponse = `已切换到下一首。`;
                    } else if (commandPayload.command === 'prev') {
                        naturalResponse = `已切换到上一首。`;
                    }
                    finalResult = { message: naturalResponse };
                }

            } else if (toolName === 'SuperDice') {
                if (typeof this.handleDiceControl !== 'function') {
                    throw new Error('Dice control handler is not configured for the Distributed Server.');
                }
                // The toolArgs are already parsed, e.g., { notation: '2d20' }
                const resultFromMain = await this.handleDiceControl(toolArgs);

                if (resultFromMain.status === 'error') {
                    throw new Error(resultFromMain.message);
                }
                
                // The result from the dice roll is already structured, so we can pass it directly.
                finalResult = resultFromMain.data;

            } else if (toolName === 'Flowlock') {
                // --- Special Handling for Flowlock ---
                if (typeof this.handleFlowlockControl !== 'function') {
                    throw new Error('Flowlock control handler is not configured for the Distributed Server.');
                }
                
                // The toolArgs contain the command and parameters
                const resultFromMain = await this.handleFlowlockControl(toolArgs);
                
                if (resultFromMain.status === 'error') {
                    throw new Error(resultFromMain.message);
                }
                
                finalResult = { message: resultFromMain.message };
                
            } else if (toolName === 'DesktopRemote') {
                // --- Special Handling for DesktopRemote ---
                const commandPayload = (typeof result === 'string') ? JSON.parse(result) : result;
                if (commandPayload.status === 'error') {
                    throw new Error(commandPayload.error);
                }
                
                if (typeof this.handleDesktopRemoteControl !== 'function') {
                    throw new Error('Desktop remote control handler is not configured for the Distributed Server.');
                }

                // Directly call the injected handler function from main.js
                const resultFromMain = await this.handleDesktopRemoteControl(commandPayload);

                if (resultFromMain.status === 'error') {
                    throw new Error(resultFromMain.message);
                }
                
                // The handler returns { status, result: { content: [...] } } format
                // Pass through the result directly to preserve the content array structure
                finalResult = resultFromMain.result || { message: resultFromMain.message };

            } else {
                // --- Default Handling for all other plugins ---
                const plugin = pluginManager.getPlugin(toolName);
                const isDirectPlugin = plugin?.pluginType === 'hybridservice'
                    && plugin?.communication?.protocol === 'direct';
                if (isDirectPlugin || (typeof result === 'object' && result !== null)) {
                    // direct 插件的字符串也必须原样返回；回忆正文可能包含 JSON 花括号，
                    // 不能误走旧 stdio 插件的 JSON 提取逻辑。
                    finalResult = result;
                } else {
                    // Result is a string from stdio, needs parsing
                    try {
                        // --- Robust JSON Parsing ---
                        // The plugin might output debug info (like from dotenv) to stdout before the JSON.
                        // We need to find the actual JSON string.
                        const jsonStartIndex = result.indexOf('{');
                        const jsonEndIndex = result.lastIndexOf('}');
                        
                        if (jsonStartIndex === -1 || jsonEndIndex === -1) {
                            // If no JSON object is found, treat it as a raw string.
                            throw new SyntaxError("No JSON object found in plugin output.");
                        }

                        const jsonString = result.substring(jsonStartIndex, jsonEndIndex + 1);
                        const parsedPluginResult = JSON.parse(jsonString);
                        // --- End of Robust JSON Parsing ---

                        if (parsedPluginResult.status === 'success') {
                            finalResult = parsedPluginResult.result;
                            // --- VCP Protocol Enhancement ---
                            // If the plugin response has special action fields (e.g., for canvas),
                            // merge them into the final result object so they can be handled downstream.
                            if (parsedPluginResult._specialAction) {
                                if (typeof finalResult !== 'object' || finalResult === null) {
                                    finalResult = {}; // Ensure finalResult is an object
                                }
                                finalResult._specialAction = parsedPluginResult._specialAction;
                                finalResult.payload = parsedPluginResult.payload;
                            }
                        } else {
                            throw new Error(parsedPluginResult.error || 'Plugin reported an error without a message.');
                        }
                    } catch (e) {
                        if (e instanceof SyntaxError) {
                            finalResult = result; // Legacy plugin returning a raw string
                        } else {
                            throw e; // Other error
                        }
                    }
                }

                // --- Special Handling for Canvas actions (applied to the finalResult) ---
                if (finalResult && finalResult._specialAction === 'create_canvas') {
                    if (typeof this.handleCanvasControl === 'function') {
                        console.log(`[${this.serverName}] Detected create_canvas action. Calling main process handler.`);
                        void this.handleCanvasControl(finalResult.payload.filePath);
                    } else {
                        console.error(`[${this.serverName}] Canvas control handler is not configured for the Distributed Server.`);
                    }
                } else if (finalResult && finalResult._specialAction === 'edit_canvas') {
                    if (typeof this.handleCanvasControl !== 'function') {
                        throw new Error('Canvas control handler is not configured for the Distributed Server.');
                    }
                    console.log(`[${this.serverName}] Detected edit_canvas action. Waiting for user review.`);
                    const canvasResult = await this.handleCanvasControl({
                        action: 'edit',
                        ...finalResult.payload,
                    });
                    if (canvasResult.status === 'error') {
                        const error = new Error(canvasResult.message || 'Canvas edit review failed.');
                        error.code = canvasResult.code;
                        throw error;
                    }
                    finalResult = {
                        content: [{
                            type: 'text',
                            text: canvasResult.result?.approved
                                ? '用户已允许并应用 Canvas 编辑提案。'
                                : `Canvas 编辑提案未应用：${canvasResult.result?.message || '用户拒绝了该提案。'}`,
                        }],
                        details: canvasResult.result,
                    };
                }
                // --- End of special handling ---
            }

            responsePayload = {
                type: 'tool_result',
                data: {
                    requestId,
                    status: 'success',
                    outcomeCode: finalResult?.[Symbol.for('vcp.audit.outcome')],
                    result: finalResult
                }
            };
        } catch (error) {
            console.error(`[${this.serverName}] Error executing tool '${toolName}':`, error.message);
            responsePayload = {
                type: 'tool_result',
                data: {
                    requestId,
                    status: 'error',
                    outcomeCode: error?.[Symbol.for('vcp.audit.outcome')],
                    error: error.message || 'An unknown error occurred.'
                }
            };
        } finally {
            this.inFlightRequests.delete(requestId);
        }

        this.deliverOrBufferToolResult(requestId, responsePayload, inFlightEntry);
        if (this.debugMode && !inFlightEntry.cancelled) console.log(`[${this.serverName}] Sent result for request ID: ${requestId}`);
    }

    sendMessage(payload) {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(payload));
        } else {
            console.error(`[${this.serverName}] Cannot send message, WebSocket is not open.`);
        }
    }

    async stop() {
        if (this.stopPromise) {
            return this.stopPromise;
        }

        console.log(`[${this.serverName}] Stopping server...`);
        // 立即取消后续启动阶段；等待正在执行的初始化后再释放插件资源。
        this.stopped = true;
        this.stopPromise = Promise.resolve().then(async () => {
        if (this.initializePromise) {
            await this.initializePromise.catch(error => {
                console.warn(`[${this.serverName}] Initialization ended during shutdown:`, error.message);
            });
        }
        
        // 新增：清理静态占位符更新定时器与在途工具宽限状态
        this.clearReconnectGraceTimer();
        this.pendingOutboundResults.clear();
        this.abortAllInFlightRequests('Distributed server stopping');
        this.clearStaticPlaceholderUpdates();
        await this.closeMusicPlaylistWatcher();
        
        if (this.reconnectTimeoutId) {
            clearTimeout(this.reconnectTimeoutId);
            this.reconnectTimeoutId = null;
        }
        
        // 等待服务资源释放，避免 Electron 退出时留下尚未完成的清理。
        await pluginManager.shutdownAllPlugins().catch(err => {
            console.error(`[${this.serverName}] Error during plugin shutdown:`, err);
        });
        
        if (this.ws) {
            // Remove listeners to prevent reconnection logic from firing on manual close
            this.ws.removeAllListeners('close');
            this.ws.removeAllListeners('error');
            if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
                this.ws.close(1000, 'Client initiated disconnect'); // 1000 is a normal closure
            }
            this.ws = null;
        }
        if (this.server && this.server.listening) {
            await new Promise((resolve) => {
                this.server.close(() => resolve());
            });
        }
        console.log(`[${this.serverName}] Server stopped.`);
        });
        return this.stopPromise;
    }
}

module.exports = DistributedServer;
