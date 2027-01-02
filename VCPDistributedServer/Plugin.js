// Plugin.js for VCP Distributed Server
const fs = require('fs').promises;
const path = require('path');
const { spawn } = require('child_process');
const schedule = require('node-schedule');
const dotenv = require('dotenv');
const bootProfile = require('../modules/diagnostics/bootProfile');

const PLUGIN_DIR = path.join(__dirname, 'Plugin');
const manifestFileName = 'plugin-manifest.json';

class PluginManager {
    /**
     * 跨平台进程树终止方法。
     * Windows 上 shell:true 会创建 cmd.exe 包装进程，直接 kill 只杀 cmd 不杀子进程，
     * 导致孤儿进程。此方法使用 taskkill /T /F 递归杀死整个进程树。
     * Linux/macOS 上的插件进程以 detached 模式启动为独立进程组，此处使用负 PID
     * 向整个进程组发送信号；若进程组已不存在或未成功建立，则回退终止单个进程。
     */
    _killProcessTree(pid, pluginName) {
        if (!pid) return;
        try {
            if (process.platform === 'win32') {
                const killer = spawn('taskkill', ['/T', '/F', '/PID', pid.toString()], {
                    windowsHide: true,
                    stdio: 'ignore'
                });
                killer.on('error', (err) => {
                    console.warn(`[DistPluginManager] Failed to start taskkill for plugin "${pluginName}" (PID: ${pid}): ${err.message}`);
                });
                if (this.debugMode) console.log(`[DistPluginManager] Sent taskkill /T /F /PID ${pid} for plugin "${pluginName}"`);
            } else {
                try {
                    process.kill(-pid, 'SIGKILL');
                } catch (e) {
                    try { process.kill(pid, 'SIGKILL'); } catch (e2) { /* 进程可能已退出 */ }
                }
                if (this.debugMode) console.log(`[DistPluginManager] Sent SIGKILL to process group -${pid} for plugin "${pluginName}"`);
            }
        } catch (err) {
            console.warn(`[DistPluginManager] Failed to kill process tree for plugin "${pluginName}" (PID: ${pid}): ${err.message}`);
        }
    }

    constructor() {
        this.plugins = new Map();
        this.serviceModules = new Map(); // 新增：用于存储服务类插件
        this.staticPlaceholderValues = new Map(); // 新增：用于存储静态插件占位符值
        this.scheduledJobs = new Map(); // 新增：用于存储定时任务
        this.runningStaticPlugins = new Set(); // 静态插件单实例运行保护：同名插件运行中则跳过新触发
        this.lastStaticPluginRunAt = new Map(); // 静态插件最近一次启动时间，用于最小间隔保护
        this.staticPluginSkipLogAt = new Map(); // 限制跳过日志频率，避免唤醒风暴刷屏
        this.projectBasePath = null;
        this.serverPort = null; // 新增：用于构造回调 URL
        this.debugMode = (process.env.DebugMode || "False").toLowerCase() === "true";
        this.staticPluginMinIntervalMs = parseInt(process.env.STATIC_PLUGIN_MIN_INTERVAL_MS || '10000', 10);
        this.staticPluginMaxScheduleDelayMs = parseInt(process.env.STATIC_PLUGIN_MAX_SCHEDULE_DELAY_MS || '60000', 10);
    }

    setServerPort(port) {
        this.serverPort = port;
    }

    setProjectBasePath(basePath) {
        this.projectBasePath = basePath;
        if (this.debugMode) console.log(`[DistPluginManager] Project base path set to: ${this.projectBasePath}`);
    }

    _getPluginConfig(pluginManifest) {
        const config = {};
        const globalEnv = process.env;
        const pluginSpecificEnv = pluginManifest.pluginSpecificEnvConfig || {};

        if (pluginManifest.configSchema) {
            for (const key in pluginManifest.configSchema) {
                const expectedType = pluginManifest.configSchema[key];
                let rawValue;

                if (pluginSpecificEnv.hasOwnProperty(key)) {
                    rawValue = pluginSpecificEnv[key];
                } else if (globalEnv.hasOwnProperty(key)) {
                    rawValue = globalEnv[key];
                } else {
                    continue;
                }

                let value = rawValue;
                if (expectedType === 'integer') {
                    value = parseInt(value, 10);
                    if (isNaN(value)) value = undefined;
                } else if (expectedType === 'boolean') {
                    value = String(value).toLowerCase() === 'true';
                }
                config[key] = value;
            }
        }
        
        // 添加调试模式配置
        if (pluginSpecificEnv.hasOwnProperty('DebugMode')) {
            config.DebugMode = String(pluginSpecificEnv.DebugMode).toLowerCase() === 'true';
        } else if (globalEnv.hasOwnProperty('DebugMode')) {
            config.DebugMode = String(globalEnv.DebugMode).toLowerCase() === 'true';
        } else if (!config.hasOwnProperty('DebugMode')) {
            config.DebugMode = false;
        }
        return config;
    }

    async loadPlugins({ shouldStop = () => false } = {}) {
        console.log('[DistPluginManager] Starting plugin discovery...');
        this.plugins.clear();

        try {
            const pluginFolders = (await fs.readdir(PLUGIN_DIR, { withFileTypes: true }))
                .filter(folder => folder.isDirectory());
            // 仅并发读取清单/配置，不在发现阶段解析重型 CommonJS 服务模块。
            // 分批提交保持目录顺序和重复名称的原有优先级，同时限制文件 I/O 并发。
            for (let offset = 0; offset < pluginFolders.length; offset += 4) {
                await new Promise(resolve => setImmediate(resolve));
                if (shouldStop()) return;
                const batch = await Promise.all(pluginFolders.slice(offset, offset + 4).map(async folder => {
                    const pluginPath = path.join(PLUGIN_DIR, folder.name);
                    const manifestPath = path.join(pluginPath, manifestFileName);
                    try {
                        const manifestContent = await fs.readFile(manifestPath, 'utf-8');
                        const manifest = JSON.parse(manifestContent);
                        if (manifest.pluginType === 'renderer' && manifest.name && manifest.frontend?.script) {
                            if (this.debugMode) console.log(`[DistPluginManager] Renderer plugin '${manifest.name}' is managed by VChat. Skipping backend registration.`);
                            return null;
                        }
                        if (!manifest.name || !manifest.pluginType || !manifest.entryPoint) {
                            if (this.debugMode) console.warn(`[DistPluginManager] Invalid manifest in ${folder.name}. Skipping.`);
                            return null;
                        }
                        manifest.basePath = pluginPath;
                        
                        // Load plugin-specific config.env (bootstrap from *.example on first run when writable)
                        manifest.pluginSpecificEnvConfig = {};
                        try {
                            let pluginEnvContent = null;
                            try {
                                pluginEnvContent = await fs.readFile(path.join(pluginPath, 'config.env'), 'utf-8');
                            } catch (envError) {
                                if (typeof fs.copyFile === 'function') {
                                    for (const [targetName, exampleName] of [['config.env', 'config.env.example'], ['.env', '.env.example']]) {
                                        const targetFile = path.join(pluginPath, targetName);
                                        const exampleFile = path.join(pluginPath, exampleName);
                                        try {
                                            await fs.copyFile(exampleFile, targetFile, 1);
                                        } catch (copyError) {
                                            if (!copyError || copyError.code === 'ENOENT') continue;
                                        }
                                        if (targetName === 'config.env') {
                                            try {
                                                pluginEnvContent = await fs.readFile(targetFile, 'utf-8');
                                            } catch {
                                                pluginEnvContent = await fs.readFile(exampleFile, 'utf-8').catch(() => null);
                                            }
                                        }
                                        break;
                                    }
                                }
                            }
                            if (pluginEnvContent !== null) {
                                manifest.pluginSpecificEnvConfig = dotenv.parse(pluginEnvContent);
                            }
                        } catch (envError) {
                            // Ignore if config.env doesn't exist
                        }

                        return manifest;
                    } catch (error) {
                        if (this.debugMode) console.error(`[DistPluginManager] Error loading plugin from ${folder.name}:`, error);
                        return null;
                    }
                }));
                if (shouldStop()) return;
                for (const manifest of batch) {
                    if (!manifest) continue;
                    if (this.plugins.has(manifest.name)) {
                        if (this.debugMode) console.warn(`[DistPluginManager] Duplicate plugin name '${manifest.name}'. Skipping.`);
                        continue;
                    }
                    this.plugins.set(manifest.name, manifest);
                    console.log(`[DistPluginManager] Loaded manifest: ${manifest.displayName} (${manifest.name}, Type: ${manifest.pluginType})`);
                }
            }
            console.log(`[DistPluginManager] Plugin discovery finished. Loaded ${this.plugins.size} plugins.`);
            
            // 初始化静态插件
            if (!shouldStop()) await this.initializeStaticPlugins();
        } catch (error) {
            console.error(`[DistPluginManager] Plugin directory ${PLUGIN_DIR} not found or could not be read.`);
        }
    }
    
    getAllPluginManifests() {
        return Array.from(this.plugins.values());
    }

    getPlugin(name) {
        return this.plugins.get(name);
    }

    getServiceModule(name) {
        return this.serviceModules.get(name)?.module;
    }

    async processToolCall(toolName, toolArgs, executionContext = {}) {
        const plugin = this.plugins.get(toolName);
        if (!plugin) {
            throw new Error(`[DistPluginManager] Plugin "${toolName}" not found for tool call.`);
        }

        // --- 混合服务插件直接调用逻辑 ---
        if (plugin.pluginType === 'hybridservice' && plugin.communication?.protocol === 'direct') {
            if (this.debugMode) console.log(`[DistPluginManager] Processing direct tool call for hybrid service: ${toolName}`);
            const serviceModule = this.getServiceModule(toolName);
            if (serviceModule && typeof serviceModule.processToolCall === 'function') {
                // 工具参数与服务端注入的可信上下文分离，避免模型伪造内部字段。
                return serviceModule.processToolCall(toolArgs, executionContext);
            } else {
                throw new Error(`[DistPluginManager] Hybrid service plugin "${toolName}" does not have a processToolCall function.`);
            }
        }

        // --- 现有同步插件调用逻辑 (后备) ---
        let executionParam = null;
        executionParam = toolArgs ? JSON.stringify(toolArgs) : null;

        if (this.debugMode) console.log(`[DistPluginManager] Calling executePlugin for: ${toolName} with prepared param:`, executionParam);
        
        return this.executePlugin(toolName, executionParam, executionContext);
    }

    async executePlugin(pluginName, inputData, executionContext = {}) {
        const externalSignal = executionContext?.signal;
        if (externalSignal?.aborted) {
            throw externalSignal.reason instanceof Error
                ? externalSignal.reason
                : Object.assign(new Error(`Plugin "${pluginName}" execution aborted before start.`), { name: 'AbortError', code: 'ABORT_ERR' });
        }
        const plugin = this.plugins.get(pluginName);
        if (!plugin) {
            throw new Error(`[DistPluginManager] Plugin "${pluginName}" not found.`);
        }
        if (!plugin.entryPoint || !plugin.entryPoint.command) {
            throw new Error(`[DistPluginManager] Entry point command undefined for plugin "${pluginName}".`);
        }

        const pluginConfig = this._getPluginConfig(plugin);
        const envForProcess = { ...process.env, ...pluginConfig };
        if (this.projectBasePath) {
            envForProcess.PROJECT_BASE_PATH = this.projectBasePath;
        }

        // --- 异步插件特殊环境变量注入 ---
        const isAsyncPlugin = plugin.pluginType === 'asynchronous';
        if (isAsyncPlugin) {
            if (this.serverPort) {
                envForProcess.CALLBACK_BASE_URL = `http://127.0.0.1:${this.serverPort}/plugin/callback`;
            }
            envForProcess.PLUGIN_NAME_FOR_CALLBACK = pluginName;
        }

        envForProcess.PYTHONIOENCODING = 'utf-8';

        return new Promise((resolve, reject) => {
            const [command, ...args] = plugin.entryPoint.command.split(' ');
            const pluginProcess = spawn(command, args, {
                cwd: plugin.basePath,
                shell: true,
                env: envForProcess,
                windowsHide: true,
                // POSIX 上建立独立进程组，使超时时可通过负 PID 终止整个插件进程树。
                detached: process.platform !== 'win32'
            });

            const outputChunks = [];
            let errorOutput = '';
            let initialResponseSent = false;
            const timeoutDuration = plugin.entryPoint?.timeout || plugin.communication?.timeout || (isAsyncPlugin ? 1800000 : 60000);

            const extractFirstStatusJsonString = (text) => {
                if (!text || typeof text !== 'string') return null;
                const len = text.length;
                let searchFrom = 0;
                while (searchFrom < len) {
                    const startIdx = text.indexOf('{', searchFrom);
                    if (startIdx === -1) return null;
                    let depth = 0;
                    let inString = false;
                    let escape = false;
                    let endIdx = -1;
                    for (let i = startIdx; i < len; i++) {
                        const ch = text.charCodeAt(i);
                        if (inString) {
                            if (escape) escape = false;
                            else if (ch === 92) escape = true;
                            else if (ch === 34) inString = false;
                            continue;
                        }
                        if (ch === 34) inString = true;
                        else if (ch === 123) depth++;
                        else if (ch === 125) {
                            depth--;
                            if (depth === 0) {
                                endIdx = i;
                                break;
                            }
                        }
                    }
                    if (endIdx === -1) {
                        const nextBrace = text.indexOf('{', startIdx + 1);
                        if (nextBrace === -1) return null;
                        searchFrom = startIdx + 1;
                        continue;
                    }
                    const candidate = text.slice(startIdx, endIdx + 1);
                    try {
                        const parsed = JSON.parse(candidate);
                        if (parsed && typeof parsed === 'object' && (parsed.status === 'success' || parsed.status === 'error')) {
                            return candidate;
                        }
                    } catch {
                        // continue scanning
                    }
                    searchFrom = startIdx + 1;
                }
                return null;
            };

            let onExternalAbort = null;
            const cleanupExternalAbort = () => {
                if (externalSignal && onExternalAbort && typeof externalSignal.removeEventListener === 'function') {
                    try { externalSignal.removeEventListener('abort', onExternalAbort); } catch { /* ignore */ }
                    onExternalAbort = null;
                }
            };

            const timeoutId = setTimeout(() => {
                cleanupExternalAbort();
                if (!initialResponseSent) {
                    this._killProcessTree(pluginProcess.pid, pluginName);
                    reject(new Error(`Plugin "${pluginName}" execution timed out.`));
                }
            }, timeoutDuration);

            if (externalSignal && typeof externalSignal.addEventListener === 'function') {
                onExternalAbort = () => {
                    cleanupExternalAbort();
                    if (initialResponseSent) return;
                    clearTimeout(timeoutId);
                    this._killProcessTree(pluginProcess.pid, pluginName);
                    const abortErr = externalSignal.reason instanceof Error
                        ? externalSignal.reason
                        : Object.assign(new Error(`Plugin "${pluginName}" execution aborted.`), { name: 'AbortError', code: 'ABORT_ERR' });
                    reject(abortErr);
                };
                externalSignal.addEventListener('abort', onExternalAbort, { once: true });
            }

            pluginProcess.stdout.setEncoding('utf8');
            pluginProcess.stdout.on('data', (data) => {
                if (isAsyncPlugin && initialResponseSent) return;

                outputChunks.push(data);

                // 异步插件早期返回逻辑：仅在分块含 '}' 时用线性括号平衡扫描器提取首包
                if (isAsyncPlugin && data.includes('}')) {
                    const matchedJsonStr = extractFirstStatusJsonString(outputChunks.join(''));
                    if (matchedJsonStr) {
                        initialResponseSent = true;
                        outputChunks.length = 0;
                        resolve(matchedJsonStr);
                    }
                }
            });

            pluginProcess.stderr.setEncoding('utf8');
            pluginProcess.stderr.on('data', (data) => {
                errorOutput += data;
            });

            pluginProcess.on('error', (err) => {
                clearTimeout(timeoutId);
                cleanupExternalAbort();
                reject(new Error(`Failed to start plugin "${pluginName}": ${err.message}`));
            });

            pluginProcess.on('exit', (code, signal) => {
                clearTimeout(timeoutId);
                cleanupExternalAbort();
                if (isAsyncPlugin && initialResponseSent) {
                    if (this.debugMode) console.log(`[DistPluginManager] Async plugin ${pluginName} exited after initial response.`);
                    return;
                }

                const finalStdout = outputChunks.join('').trim();
                outputChunks.length = 0;

                if (code !== 0 && signal !== 'SIGKILL' && signal !== 'SIGTERM') {
                    const errMsg = `Plugin ${pluginName} exited with code ${code}. Stderr: ${errorOutput.trim()}`;
                    console.error(`[DistPluginManager] ${errMsg}`);
                    if (!initialResponseSent) reject(new Error(errMsg));
                } else {
                    if (errorOutput.trim() && this.debugMode) {
                        console.warn(`[DistPluginManager] Plugin ${pluginName} produced stderr: ${errorOutput.trim()}`);
                    }
                    if (!initialResponseSent) resolve(finalStdout);
                }
            });

            if (inputData !== undefined && inputData !== null) {
                pluginProcess.stdin.write(inputData.toString());
            }
            pluginProcess.stdin.end();
        });
    }
    // 初始化 service / hybridservice direct 模块并注入共享运行时依赖。
    async initializeServices(app, adminApiRouter, projectBasePath, services = {}, { shouldStop = () => false, registerApplication } = {}) {
        if (!app) {
            console.error('[DistPluginManager] Cannot initialize services without Express app instance.');
            return;
        }
        this.clearApplications();
        const generation = this.applicationDisposers;
        console.log('[DistPluginManager] Initializing service plugins...');
        let profileOrder = 0;
        for (const [name, manifest] of this.plugins) {
            if (!['service', 'hybridservice'].includes(manifest.pluginType)
                || !manifest.entryPoint.script || manifest.communication?.protocol !== 'direct') continue;
            // require 本身仍是同步的；逐个让步避免所有模块连续占用主线程。
            // 注入的 Electron/Express 对象不能直接迁入 Worker，故不盲目并行服务初始化。
            await new Promise(resolve => setImmediate(resolve));
            if (shouldStop()) return;
            try {
                const profileLabel = `${++profileOrder}:${name}`;
                const serviceData = { manifest, module: bootProfile.measureSync(
                    `${profileLabel}:require`,
                    () => require(path.join(manifest.basePath, manifest.entryPoint.script))
                ) };
                this.serviceModules.set(name, serviceData);
                const pluginConfig = this._getPluginConfig(manifest);
                await new Promise(resolve => setImmediate(resolve));
                if (shouldStop()) return;
                if (serviceData.module && typeof serviceData.module.initialize === 'function') {
                    await bootProfile.measureAsync(`${profileLabel}:initialize`, () => serviceData.module.initialize({
                        app,
                        adminApiRouter,
                        projectBasePath,
                        config: pluginConfig,
                        services,
                        logger: console
                    }));
                }

                await new Promise(resolve => setImmediate(resolve));
                if (shouldStop()) return;
                if (serviceData.module && typeof serviceData.module.registerRoutes === 'function') {
                    if (this.debugMode) console.log(`[DistPluginManager] Registering routes for service plugin: ${name}.`);
                    // 服务插件允许在路由开放前执行异步准备（例如 VCPMobileSync
                    // 等待 VCP-CDS reconcile）。必须等待其完成，否则 HTTP 服务可能
                    // 已开始监听，但插件路由尚未挂载，客户端会在启动窗口收到 404。
                    await bootProfile.measureAsync(`${profileLabel}:registerRoutes`,
                        () => serviceData.module.registerRoutes(app, pluginConfig, projectBasePath, services));
                }
                if (!shouldStop() && generation === this.applicationDisposers && manifest.application) {
                    const mod = serviceData.module;
                    const open = typeof mod?.openApplication === 'function' ? () => mod.openApplication() : null;
                    const attach = typeof mod?.attachApplication === 'function' ? wc => mod.attachApplication(wc) : null;
                    const revoke = registerApplication?.(manifest.application, open, manifest.basePath, attach);
                    if (revoke) generation.push(revoke);
                }
            } catch (e) {
                console.error(`[DistPluginManager] Error initializing service plugin ${name}:`, e);
            }
        }
        console.log('[DistPluginManager] Service plugins initialized.');
        bootProfile.report('service-plugins-settled');
    }

    _logStaticPluginSkip(pluginName, reason) {
        const now = Date.now();
        const lastLogAt = this.staticPluginSkipLogAt.get(pluginName) || 0;
        if (this.debugMode || now - lastLogAt > 60000) {
            console.warn(`[DistPluginManager] Skipping static plugin "${pluginName}": ${reason}`);
            this.staticPluginSkipLogAt.set(pluginName, now);
        }
    }

    // 新增：执行静态插件命令
    async _executeStaticPluginCommand(plugin) {
        if (!plugin || plugin.pluginType !== 'static' || !plugin.entryPoint || !plugin.entryPoint.command) {
            console.error(`[DistPluginManager] Invalid static plugin or command for execution: ${plugin ? plugin.name : 'Unknown'}`);
            return Promise.reject(new Error(`Invalid static plugin or command for ${plugin ? plugin.name : 'Unknown'}`));
        }

        return new Promise((resolve, reject) => {
            const pluginConfig = this._getPluginConfig(plugin);
            const envForProcess = { ...process.env };
            for (const key in pluginConfig) {
                if (pluginConfig.hasOwnProperty(key) && pluginConfig[key] !== undefined) {
                    envForProcess[key] = String(pluginConfig[key]);
                }
            }
            if (this.projectBasePath) {
                envForProcess.PROJECT_BASE_PATH = this.projectBasePath;
            }

            const [command, ...args] = plugin.entryPoint.command.split(' ');
            const pluginProcess = spawn(command, args, {
                cwd: plugin.basePath,
                shell: true,
                env: envForProcess,
                windowsHide: true,
                // POSIX 上建立独立进程组，使超时时可通过负 PID 终止整个插件进程树。
                detached: process.platform !== 'win32'
            });
            let output = '';
            let errorOutput = '';
            let processExited = false;
            let settled = false;
            const timeoutDuration = plugin.communication?.timeout || 30000;

            const finish = (fn, value) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeoutId);
                fn(value);
            };

            const timeoutId = setTimeout(() => {
                if (!processExited) {
                    processExited = true;
                    console.warn(`[DistPluginManager] Static plugin "${plugin.name}" timed out after ${timeoutDuration}ms, terminating process tree.`);
                    this._killProcessTree(pluginProcess.pid, plugin.name);
                    // 超时不作为错误 - static 插件超时后返回已收集的输出，上层会保留旧值或设置不可用
                    finish(resolve, output.trim());
                }
            }, timeoutDuration);

            pluginProcess.stdout.on('data', (data) => { output += data.toString(); });
            pluginProcess.stderr.on('data', (data) => { errorOutput += data.toString(); });

            pluginProcess.on('error', (err) => {
                processExited = true;
                console.error(`[DistPluginManager] Failed to start static plugin ${plugin.name}: ${err.message}`);
                finish(reject, err);
            });
            
            pluginProcess.on('exit', (code, signal) => {
                processExited = true;
                if (settled) return;
                if (signal === 'SIGKILL' || signal === 'SIGTERM') {
                    finish(resolve, output.trim());
                    return;
                }
                if (code === 1 && !output.trim() && !errorOutput.trim()) {
                    // Windows taskkill 导致的退出码 1，且无有效输出，视为超时终止
                    finish(resolve, output.trim());
                    return;
                }
                if (code !== 0) {
                    const errMsg = `Static plugin ${plugin.name} exited with code ${code}. Stderr: ${errorOutput.trim()}`;
                    console.error(`[DistPluginManager] ${errMsg}`);
                    finish(reject, new Error(errMsg));
                } else {
                    if (errorOutput.trim() && this.debugMode) {
                        console.warn(`[DistPluginManager] Static plugin ${plugin.name} produced stderr output: ${errorOutput.trim()}`);
                    }
                    finish(resolve, output.trim());
                }
            });
        });
    }

    // 新增：更新静态插件值
    async _updateStaticPluginValue(plugin, options = {}) {
        const pluginName = plugin?.name || 'Unknown';
        if (this.runningStaticPlugins.has(pluginName)) {
            this._logStaticPluginSkip(pluginName, 'previous run is still active');
            return;
        }

        if (options.fireDate instanceof Date) {
            const scheduleDelayMs = Date.now() - options.fireDate.getTime();
            if (scheduleDelayMs > this.staticPluginMaxScheduleDelayMs) {
                this._logStaticPluginSkip(pluginName, `scheduled run is stale (${scheduleDelayMs}ms late)`);
                return;
            }
        }

        const now = Date.now();
        const lastRunAt = this.lastStaticPluginRunAt.get(pluginName) || 0;
        if (this.staticPluginMinIntervalMs > 0 && now - lastRunAt < this.staticPluginMinIntervalMs) {
            this._logStaticPluginSkip(pluginName, `minimum interval guard (${now - lastRunAt}ms < ${this.staticPluginMinIntervalMs}ms)`);
            return;
        }

        this.runningStaticPlugins.add(pluginName);
        this.lastStaticPluginRunAt.set(pluginName, now);

        let newValue = null;
        let executionError = null;
        try {
            if (this.debugMode) console.log(`[DistPluginManager] Updating static plugin: ${plugin.name}`);
            newValue = await this._executeStaticPluginCommand(plugin);
        } catch (error) {
            console.error(`[DistPluginManager] Error executing static plugin ${plugin.name} script:`, error.message);
            executionError = error;
        } finally {
            this.runningStaticPlugins.delete(pluginName);
        }

        if (plugin.capabilities && plugin.capabilities.systemPromptPlaceholders) {
            plugin.capabilities.systemPromptPlaceholders.forEach(ph => {
                const placeholderKey = ph.placeholder;
                const currentValue = this.staticPlaceholderValues.get(placeholderKey);

                if (newValue !== null && newValue.trim() !== "") {
                    // 尝试解析JSON输出
                    let parsedOutput = null;
                    try {
                        parsedOutput = JSON.parse(newValue.trim());
                    } catch (parseError) {
                        if (this.debugMode) console.warn(`[DistPluginManager] Static plugin ${plugin.name} output is not valid JSON, using as string.`);
                    }
                    
                    let valueForPlaceholder;
                    if (parsedOutput && typeof parsedOutput === 'object' && parsedOutput[placeholderKey]) {
                        // 如果插件输出包含占位符键，使用对应的值
                        valueForPlaceholder = parsedOutput[placeholderKey];
                        if (typeof valueForPlaceholder === 'string') {
                            this.staticPlaceholderValues.set(placeholderKey, valueForPlaceholder);
                        } else {
                            this.staticPlaceholderValues.set(placeholderKey, JSON.stringify(valueForPlaceholder));
                        }
                    } else {
                        // 否则使用整个输出
                        this.staticPlaceholderValues.set(placeholderKey, newValue.trim());
                    }
                    
                    if (this.debugMode) {
                        const displayValue = this.staticPlaceholderValues.get(placeholderKey);
                        console.log(`[DistPluginManager] Placeholder ${placeholderKey} for ${plugin.name} updated with value: "${(displayValue || "").substring(0,70)}..."`);
                    }
                } else if (executionError) {
                    const errorMessage = `[Error updating ${plugin.name}: ${executionError.message.substring(0,100)}...]`;
                    if (!currentValue || (currentValue && currentValue.startsWith("[Error"))) {
                        this.staticPlaceholderValues.set(placeholderKey, errorMessage);
                        if (this.debugMode) console.warn(`[DistPluginManager] Placeholder ${placeholderKey} for ${plugin.name} set to error state: ${errorMessage}`);
                    } else {
                        if (this.debugMode) console.warn(`[DistPluginManager] Placeholder ${placeholderKey} for ${plugin.name} failed to update. Keeping stale value: "${(currentValue || "").substring(0,70)}..."`);
                    }
                } else {
                    if (this.debugMode) console.warn(`[DistPluginManager] Static plugin ${plugin.name} produced no new output for ${placeholderKey}. Keeping stale value (if any).`);
                    if (!this.staticPlaceholderValues.has(placeholderKey)) {
                        this.staticPlaceholderValues.set(placeholderKey, `[${plugin.name} data currently unavailable]`);
                        if (this.debugMode) console.log(`[DistPluginManager] Placeholder ${placeholderKey} for ${plugin.name} set to 'unavailable'.`);
                    }
                }
            });
        }
    }

    // 新增：初始化静态插件
    async initializeStaticPlugins() {
        console.log('[DistPluginManager] Initializing static plugins...');
        for (const plugin of this.plugins.values()) {
            if (plugin.pluginType === 'static') {
                // 立即设置占位符为加载状态
                if (plugin.capabilities && plugin.capabilities.systemPromptPlaceholders) {
                    plugin.capabilities.systemPromptPlaceholders.forEach(ph => {
                        this.staticPlaceholderValues.set(ph.placeholder, `[${plugin.displayName} 正在加载中...]`);
                    });
                }

                // 在后台触发第一次更新
                this._updateStaticPluginValue(plugin).catch(err => {
                    console.error(`[DistPluginManager] Initial background update for ${plugin.name} failed: ${err.message}`);
                });

                // 设置定时更新任务
                if (plugin.refreshIntervalCron) {
                    if (this.scheduledJobs.has(plugin.name)) {
                        this.scheduledJobs.get(plugin.name).cancel();
                    }
                    try {
                        const job = schedule.scheduleJob(plugin.refreshIntervalCron, (fireDate) => {
                            if (this.debugMode) console.log(`[DistPluginManager] Scheduled update for static plugin: ${plugin.name}`);
                            this._updateStaticPluginValue(plugin, { fireDate }).catch(err => {
                                console.error(`[DistPluginManager] Scheduled background update for ${plugin.name} failed: ${err.message}`);
                            });
                        });
                        this.scheduledJobs.set(plugin.name, job);
                        if (this.debugMode) console.log(`[DistPluginManager] Scheduled ${plugin.name} with cron: ${plugin.refreshIntervalCron}`);
                    } catch (e) {
                        console.error(`[DistPluginManager] Invalid cron string for ${plugin.name}: ${plugin.refreshIntervalCron}. Error: ${e.message}`);
                    }
                }
            }
        }
        console.log('[DistPluginManager] Static plugins initialization process has been started (updates will run in the background).');
    }

    // 新增：获取占位符值
    getPlaceholderValue(placeholder) {
        return this.staticPlaceholderValues.get(placeholder) || `[Placeholder ${placeholder} not found]`;
    }

    // 新增：获取所有静态占位符值
    getAllPlaceholderValues() {
        const valuesMap = new Map();
        for (const [key, value] of this.staticPlaceholderValues.entries()) {
            // Ensure that the returned map contains only string values,
            // consistent with the main server's expectations.
            valuesMap.set(key, String(value));
        }
        return valuesMap;
    }

    // 关闭所有插件：停止定时任务，并释放 direct service / hybridservice 资源。
    clearApplications() {
        const previous = this.applicationDisposers;
        this.applicationDisposers = [];
        for (const revoke of previous || []) revoke();
    }

    async shutdownAllPlugins() {
        this.clearApplications();
        console.log('[DistPluginManager] Shutting down all plugins...');
        for (const job of this.scheduledJobs.values()) {
            job.cancel();
        }
        this.scheduledJobs.clear();

        for (const [name, serviceData] of this.serviceModules) {
            const cleanup = serviceData?.module?.cleanup;
            if (typeof cleanup !== 'function') {
                continue;
            }
            try {
                await cleanup();
                if (this.debugMode) {
                    console.log(`[DistPluginManager] Cleaned up service plugin: ${name}`);
                }
            } catch (error) {
                console.error(
                    `[DistPluginManager] Error cleaning up service plugin ${name}:`,
                    error
                );
            }
        }

        console.log('[DistPluginManager] Plugin shutdown completed.');
    }
}

const pluginManager = new PluginManager();
module.exports = pluginManager;