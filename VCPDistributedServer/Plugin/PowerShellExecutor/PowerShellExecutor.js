// node-pty 是原生模块：只读命令记录、不开终端时不加载它，真正创建会话时才 require
let ptyModule = null;
function loadPty() {
    return ptyModule || (ptyModule = require('node-pty'));
}
const os = require('os');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { app, BrowserWindow, ipcMain, clipboard } = require('electron');
const tmp = require('tmp');
const chokidar = require('chokidar');
const { CommandOutputParser, CommandTerminalProjection } = require('./command-output-parser');
const { sanitizeTerminalOutput } = require('./terminalOutputSanitizer');
const { buildCaptureWrapper, parseCaptureReceipt } = require('./commandCapture');
// 终端池与后台任务记录（各自独立的纯逻辑模块，不碰 Electron）
const { createTerminalPool, USER_TERMINAL_ID } = require('./terminalPool');
// 自动命令在行编辑器内投递，普通按键保留给用户。
const { createShellEditor } = require('./shellEditor');
const { createBackgroundTaskStore } = require('./backgroundTaskStore');
// 命令运行记录放在无副作用的独立模块里：主进程只读记录时不必加载整个执行器
const {
    COMMAND_RUN_RAW_LIMIT,
    beginCommandRun,
    appendCommandRunOutput,
    finishCommandRun,
    listCommandRuns,
    getCommandRun,
    subscribeCommandRuns,
} = require('./commandRunStore');
const { resolveConfirmationScript } = require('./nativeHelperPath.js');

// --- GUI Window Management ---
let guiWindow = null;
let guiReady = false;
let guiReadyPromise = Promise.resolve();
let resolveGuiReady = null;

function createGuiReadyBarrier() {
    guiReady = false;
    guiReadyPromise = new Promise((resolve) => {
        resolveGuiReady = resolve;
    });
}

async function waitForGuiReady(timeoutMs = 15000) {
    if (!guiWindow || guiWindow.isDestroyed()) {
        throw new Error('PowerShell GUI window is not available.');
    }

    if (guiReady) {
        return;
    }

    const targetWebContents = guiWindow.webContents;
    let timeoutId = null;

    try {
        await Promise.race([
            guiReadyPromise,
            new Promise((_, reject) => {
                timeoutId = setTimeout(() => {
                    reject(new Error(`PowerShell GUI initialization timed out after ${timeoutMs}ms.`));
                }, timeoutMs);
            })
        ]);
    } finally {
        if (timeoutId) {
            clearTimeout(timeoutId);
        }
    }

    if (!guiWindow || guiWindow.isDestroyed() || guiWindow.webContents !== targetWebContents || !guiReady) {
        throw new Error('PowerShell GUI window changed or closed during initialization.');
    }
}

function ensureGuiWindow() {
    if (guiWindow && !guiWindow.isDestroyed()) {
        guiWindow.focus();
        return guiWindow;
    }

    createGuiReadyBarrier();
    guiWindow = new BrowserWindow({
        width: 800,
        height: 600,
        title: 'VCP PowerShell Executor',
        frame: false, // 禁用窗口边框
        ...(process.platform === 'darwin' ? {} : { titleBarStyle: 'hidden' }),
        webPreferences: {
            preload: path.join(__dirname, 'gui', 'preload.js'),
            nodeIntegration: false, // 禁用 Node.js 集成以增强安全性
            contextIsolation: true, // 启用上下文隔离
            spellcheck: false,
            // 将 node_modules 的路径作为参数传递给窗口，以便在 HTML 中使用
            additionalArguments: [`--node-modules-path=${path.join(__dirname, '..', '..', '..', '..', 'node_modules')}`]
        },
        autoHideMenuBar: true,
    });

    guiWindow.loadFile(path.join(__dirname, 'gui', 'PowerShellViewer.html'));

    guiWindow.on('closed', () => {
        guiReady = false;
        if (resolveGuiReady) {
            resolveGuiReady();
            resolveGuiReady = null;
        }
        guiWindow = null;
        // 视图生命周期不改变输入状态。
        const previous = windowTerminalId;
        windowTerminalId = USER_TERMINAL_ID;
        terminalPool?.notifyActivity(terminalPool.get(previous));
    });

    return guiWindow;
}

// --- 主题管理与文件监视 ---
const settingsPath = path.join(__dirname, '..', '..', '..', 'AppData', 'settings.json');
let settingsWatcher = null;
let lastSentTheme = null; // 用于存储上一次发送的主题名称

/**
 * 读取、比较并发送主题更新。
 * 只有当主题名称实际发生变化时，才会向GUI发送事件。
 * @param {Electron.WebContents} targetWebContents - 目标窗口的 webContents。
 * @param {boolean} [forceSend=false] - 是否强制发送，即使用于初始化。
 */
function sendThemeUpdate(targetWebContents, forceSend = false) {
    if (!targetWebContents || targetWebContents.isDestroyed()) {
        return;
    }
    try {
        let currentTheme = 'dark'; // 默认主题
        if (fs.existsSync(settingsPath)) {
            const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'));
            currentTheme = settings.currentThemeMode || 'dark';
        }

        // 只有当主题变化或强制发送时，才进行通信
        if (currentTheme !== lastSentTheme || forceSend) {
            targetWebContents.send('theme-init', { themeName: currentTheme });
            lastSentTheme = currentTheme; // 更新已发送的主题记录
            console.log(`[PowerShellExecutor] Theme updated to: ${currentTheme}`);
        }
    } catch (error) {
        console.error('[PowerShellExecutor] Error reading or sending theme settings:', error);
    }
}

// 初始化文件监视器
function setupThemeWatcher() {
    if (settingsWatcher) {
        settingsWatcher.close();
    }
    settingsWatcher = chokidar.watch(settingsPath, {
        persistent: true,
        ignoreInitial: true
    });

    settingsWatcher.on('change', () => {
        if (guiWindow && !guiWindow.isDestroyed()) {
            sendThemeUpdate(guiWindow.webContents);
        }
    });
}

// 在插件加载时启动监视
setupThemeWatcher();


// 监听来自GUI的“就绪”信号。
// 只有当前窗口在 xterm 挂载、IPC 监听注册和首次 fit 完成后发出的信号才能解除屏障；
// 旧窗口的迟到消息不能误解锁新窗口。
ipcMain.on('powershell-gui-ready', (event) => {
    if (!guiWindow || guiWindow.isDestroyed() || event.sender !== guiWindow.webContents) {
        return;
    }

    guiReady = true;
    if (resolveGuiReady) {
        resolveGuiReady();
        resolveGuiReady = null;
    }

    sendThemeUpdate(event.sender, true);
    // 独立窗口显示终端池里的一个终端（默认是用户终端），回放的是它的输出
    // 首次打开也要显示目标编号，和已打开时切换终端走同一条路径。
    refreshWindowView();
    terminalPool?.notifyActivity(terminalPool.get(windowTerminalId));
});

// 重绘和 IPC 之间可能切换多次。旧画面的输入既不转投，也不静默丢弃。
function writeWindowInput(data, id, version, protocol = false) {
    if (id !== windowTerminalId || version !== windowViewVersion) return false;
    try {
        return writeTerminalInput(windowTerminal(), data, { protocol });
    } catch {
        return false;
    }
}

ipcMain.on('powershell-command', (event, command, id, version) => {
    if (!isPowerShellGuiSender(event)) return;
    const sent = typeof command === 'string' && !!command && writeWindowInput(`${command}\r`, id, version);
    event.sender.send('powershell-command-result', id, sent);
});

// 监听来自GUI的复制请求
ipcMain.on('copy-to-clipboard', (event, text) => {
    if (text) {
        clipboard.writeText(text);
    }
});

// 监听来自GUI的粘贴请求
ipcMain.handle('read-from-clipboard', () => {
    return clipboard.readText();
});

// 监听来自GUI的尺寸调整请求
// 每个终端一个尺寸（各自的 PTY），新开的终端按最近一次界面给的尺寸排版
function applyPtyResize(cols, rows, terminal = windowTerminal()) {
    const normalizedCols = Number(cols);
    const normalizedRows = Number(rows);

    // 拦截侧栏收起或过渡态由内边距残余算出的极窄尺寸（如 2x37），避免污染全局 defaultSize 及撕裂 ConPTY 滚屏
    if (!Number.isInteger(normalizedCols) || !Number.isInteger(normalizedRows) || normalizedCols < 20 || normalizedRows < 2) return;
    defaultSize = { cols: normalizedCols, rows: normalizedRows };
    if (!terminal) return;
    const previous = terminal.size;
    if (normalizedCols === previous.cols && normalizedRows === previous.rows) return;
    terminal.size = { cols: normalizedCols, rows: normalizedRows };
    // 镜像视图（侧栏终端）里不持有尺寸的那些要跟着新尺寸画
    notifyMirrors(terminal, 'onResize', terminal.size.cols, terminal.size.rows);

    // 握手期间若收到窄于 40x10 的尺寸，留待就绪放行后再下发给原生 PTY，防止折行截断 34 字符就绪边界
    if (terminal.pty && (!terminal.startupPending || (normalizedCols >= 40 && normalizedRows >= 10))) {
        try {
            terminal.pty.resize(terminal.size.cols, terminal.size.rows);
        } catch (e) {
            console.error('[PowerShellExecutor] Failed to resize pty:', e);
        }
    }
}

ipcMain.on('powershell-resize', (event, { cols, rows } = {}) => {
    const normalizedCols = Number(cols);
    const normalizedRows = Number(rows);
    if (Number.isInteger(normalizedCols) && Number.isInteger(normalizedRows) && normalizedCols >= 20 && normalizedRows >= 2) {
        guiSize = { cols: normalizedCols, rows: normalizedRows };
    }
    applyPtyResize(cols, rows, windowTerminal());
});

// 监听来自GUI的真实终端输入透传。
// 安全声明：此通道等价于用户直接操作本机终端，不经过 intelligentSecurityCheck；
// forbiddenCommands/authRequiredCommands 仅约束 AI 工具调用路径 processToolCall。
ipcMain.on('powershell-input', (event, data, id, version, protocol) => {
    if (!isPowerShellGuiSender(event)) return;
    if (!writeWindowInput(data, id, version, protocol) && !isTerminalReport(data, protocol)) {
        event.sender.send('powershell-input-rejected', id, data === '\x03');
    }
});

// --- 查询终端可见文本与 xterm 粘贴响应 ---
const visibleTextResolvers = new Map();
const terminalPasteResolvers = new Map();

ipcMain.on('visible-text-response', (event, payload, legacyText) => {
    if (!isPowerShellGuiSender(event)) {
        return;
    }

    // 兼容旧渲染端直接返回字符串的格式。
    if (typeof payload === 'string') {
        const firstEntry = visibleTextResolvers.entries().next().value;
        if (firstEntry) {
            const [requestId, resolve] = firstEntry;
            visibleTextResolvers.delete(requestId);
            resolve(payload);
        }
        return;
    }

    const requestId = payload && payload.requestId;
    const resolver = requestId ? visibleTextResolvers.get(requestId) : null;
    if (resolver) {
        visibleTextResolvers.delete(requestId);
        resolver(typeof payload.text === 'string' ? payload.text : (legacyText || ''));
    }
});

ipcMain.on('terminal-paste-complete', (event, payload) => {
    if (!isPowerShellGuiSender(event)) {
        return;
    }

    const requestId = payload && payload.requestId;
    const resolver = requestId ? terminalPasteResolvers.get(requestId) : null;
    if (resolver) {
        terminalPasteResolvers.delete(requestId);
        resolver(payload);
    }
});

// --- PowerShell GUI 专属窗口控制 ---
// 不复用应用级 minimize-window/maximize-window/close-window：ipcMain 是全局事件总线，
// 使用通用通道会让日志中心等其它窗口的操作也落到此 guiWindow 上；而 PowerShell
// 自身的消息还会与应用级处理器重复执行（最大化切换两次后等同于没有变化）。
function isPowerShellGuiSender(event) {
    return Boolean(
        event
        && guiWindow
        && !guiWindow.isDestroyed()
        && guiWindow.webContents
        && !guiWindow.webContents.isDestroyed()
        && event.sender === guiWindow.webContents
    );
}

ipcMain.on('powershell-window:minimize', (event) => {
    if (isPowerShellGuiSender(event)) {
        guiWindow.minimize();
    }
});

ipcMain.on('powershell-window:toggle-maximize', (event) => {
    if (!isPowerShellGuiSender(event)) {
        return;
    }

    if (guiWindow.isMaximized()) {
        guiWindow.unmaximize();
    } else {
        guiWindow.maximize();
    }
});

ipcMain.on('powershell-window:close', (event) => {
    if (isPowerShellGuiSender(event)) {
        guiWindow.close();
    }
});

// --- ANSI / terminal control projection for AI text summaries ---
// 清洗逻辑在 terminalOutputSanitizer.js（纯函数，命令运行记录也用它）

// --- 模块级状态 ---
// 新增：用于跟踪所有子进程，确保它们在插件卸载或程序退出时被正确清理
const childProcesses = new Set();
// 原来这里是全局唯一的 ptyProcess、isExecutingCommand、interactiveMode 和一个全局 FIFO 队列
// （上限 10，任何一条超时或出错就整队清空）。现在每个终端一条记录（terminalPool.js），PTY、输出回放、镜像视图、
// 尺寸、交互标志和执行租约都挂在记录上；排队只排在自己要用的那个终端身后，出事只影响那个终端。
let terminalPool = null;
const poolSubscriptions = new Set();
// 独立窗口（VCP PowerShell Executor）同一时间显示一个终端：默认用户终端，Agent 带 terminalTarget:window 时切到它的终端
let windowTerminalId = USER_TERMINAL_ID;
let windowViewVersion = 0;
let guiSize = null;
let defaultSize = { cols: 80, rows: 24 }; // 界面最近一次 fit 出来的尺寸，新终端的 PTY 初始尺寸
let backgroundStore = null;
const backgroundJobs = new Map(); // taskId → 还在跑的后台 job
// 后台任务取消：先 Ctrl+C，这么久还没收到回执就重建那个终端（相当于 KILL）
const CANCEL_GRACE_MS = 5000;

// --- 配置加载 ---
const defaultConfig = {
    returnMode: 'delta', // 默认为增量模式
    forbiddenCommands: [],
    authRequiredCommands: [],
    // 终端池与后台任务，可在 config.env 改（见那里的说明）
    poolMax: 5,
    queueLimit: 5,
    queueWaitMs: 60000,
    idleReclaimMs: 15 * 60 * 1000,
    syncWaitMs: 60000,
    backgroundLimit: 50,
    backgroundRetentionMs: 24 * 60 * 60 * 1000
};

try {
    const configPath = path.join(__dirname, 'config.env');
    if (fs.existsSync(configPath)) {
        const configContent = fs.readFileSync(configPath, 'utf-8');

        const returnModeMatch = configContent.match(/^POWERSHELL_RETURN_MODE\s*=\s*(delta|full)/m);
        if (returnModeMatch) {
            defaultConfig.returnMode = returnModeMatch[1];
        }

        const forbiddenMatch = configContent.match(/^FORBIDDEN_COMMANDS\s*=\s*(.*)/m);
        if (forbiddenMatch && forbiddenMatch[1]) {
            defaultConfig.forbiddenCommands = forbiddenMatch[1].split(',').map(c => c.trim().toLowerCase()).filter(c => c);
        }

        const authRequiredMatch = configContent.match(/^AUTH_REQUIRED_COMMANDS\s*=\s*(.*)/m);
        if (authRequiredMatch && authRequiredMatch[1]) {
            defaultConfig.authRequiredCommands = authRequiredMatch[1].split(',').map(c => c.trim().toLowerCase()).filter(c => c);
        }

        // 终端池与后台任务
        defaultConfig.poolMax = readPositiveInt(configContent, 'TERMINAL_POOL_MAX', defaultConfig.poolMax, 20);
        defaultConfig.queueLimit = readPositiveInt(configContent, 'TERMINAL_QUEUE_LIMIT', defaultConfig.queueLimit, 50);
        defaultConfig.queueWaitMs = readPositiveInt(configContent, 'TERMINAL_QUEUE_WAIT_SECONDS', 60, 3600) * 1000;
        defaultConfig.idleReclaimMs = readPositiveInt(configContent, 'TERMINAL_IDLE_MINUTES', 15, 24 * 60) * 60000;
        defaultConfig.syncWaitMs = readPositiveInt(configContent, 'SYNC_WAIT_SECONDS', 60, 3600) * 1000;
        defaultConfig.backgroundLimit = readPositiveInt(configContent, 'BACKGROUND_TASK_LIMIT', defaultConfig.backgroundLimit, 1000);
        defaultConfig.backgroundRetentionMs = readPositiveInt(configContent, 'BACKGROUND_TASK_RETENTION_HOURS', 24, 24 * 30) * 3600000;
    }
} catch (error) {
    console.error('[PowerShellExecutor] Error reading config.env:', error);
}


const { intelligentSecurityCheckAsync, shutdownAstDaemon } = require('./commandSecurityCheck');
const { redactSecrets, redactToolResult, refreshBeforeEgress } = require('./secretRedactor');

/**
 * 启动一个独立的 Python GUI 脚本来请求提权并执行命令。
 * 这是一个"即发即忘"的操作，它会打开一个全新的、独立的提权终端窗口。
 * @param {string} command - 需要以提升的权限执行的命令。
 * @returns {Promise<string>} - 一个解析为提示信息的消息。
 */
function executeAdminCommand(command) {
    return new Promise((resolve, reject) => {
        // 1. 创建一个临时的输出文件
        tmp.file({ postfix: '.txt' }, (err, tmpFilePath, fd, cleanupCallback) => {
            if (err) {
                return reject(new Error(`无法创建临时文件: ${err.message}`));
            }

            let pythonConfirmScript;
            try { pythonConfirmScript = resolveConfirmationScript(__dirname); }
            catch (error) { cleanupCallback(); reject(error); return; }
            const commandAsBase64 = Buffer.from(command).toString('base64');

            // 2. 准备传递给Python脚本的参数
            const scriptPathForPS = pythonConfirmScript.replace(/'/g, "''");
            const commandForPS = commandAsBase64.replace(/'/g, "''");
            const tmpPathForPS = tmpFilePath.replace(/'/g, "''");
            const argumentList = `"${scriptPathForPS}", "${commandForPS}", "${tmpPathForPS}"`;

            // 3. 构造PowerShell命令以提升的权限运行Python脚本（捕获UAC异常并注入纯ASCII标记）
            const psCommand = `$ErrorActionPreference = 'Stop'; try { Start-Process -FilePath "pythonw.exe" -ArgumentList ${argumentList} -Verb RunAs -Wait } catch { [Console]::Error.WriteLine('UAC_CANCELLED_OR_FAILED: ' + $_.Exception.Message) }`;
            const child = spawn('powershell.exe', [
                '-NoProfile',
                '-ExecutionPolicy', 'Bypass',
                '-Command', psCommand
            ], {
                windowsHide: true
            });
            childProcesses.add(child); // 跟踪进程

            let stderrOutput = '';
            let isSettled = false;

            // 310 秒外部安全定时器守护，防止后台卡死挂起 (Todo #3)
            const safetyTimeout = setTimeout(() => {
                if (isSettled) return;
                isSettled = true;
                try {
                    child.kill();
                } catch { }
                childProcesses.delete(child);
                cleanupCallback();
                resolve({
                    isCancelled: true,
                    content: [{
                        type: 'text',
                        text: '⚠️ [操作超时]：等待提权确认超时（超过无操作安全时限），系统已自动拒绝执行。'
                    }]
                });
            }, 310000);

            child.stderr.on('data', (data) => {
                stderrOutput += data.toString('utf-8');
            });

            child.on('error', (err) => {
                if (isSettled) return;
                isSettled = true;
                clearTimeout(safetyTimeout);
                childProcesses.delete(child); // 停止跟踪
                cleanupCallback(); // 清理临时文件
                reject(new Error(`无法启动PowerShell包装脚本: ${err.message}`));
            });

            child.on('close', (code) => {
                if (isSettled) return;
                isSettled = true;
                clearTimeout(safetyTimeout);
                childProcesses.delete(child); // 停止跟踪
                // PowerShell脚本执行完毕，安全读取临时文件内容
                fs.readFile(tmpFilePath, 'utf-8', (readErr, data) => {
                    cleanupCallback(); // 确保清理临时文件

                    // 检测 UAC 取消或拒绝错误（显式捕获标记、0x800704C7 或中文取消提示）
                    const isUacCancelled = stderrOutput && (
                        stderrOutput.includes('UAC_CANCELLED_OR_FAILED') ||
                        stderrOutput.includes('0x800704C7') ||
                        stderrOutput.includes('74C7') ||
                        stderrOutput.includes('操作已被用户取消') ||
                        stderrOutput.includes('The operation was canceled by the user')
                    );

                    if (isUacCancelled) {
                        return resolve({
                            isCancelled: true,
                            content: [{
                                type: 'text',
                                text: '⚠️ [操作未执行/未授权]：用户在 Windows UAC 提权界面取消了授权，或未获得所需权限。敏感命令未执行。'
                            }]
                        });
                    }
                    if (readErr) {
                        if (stderrOutput.trim()) {
                            return reject(new Error(`提权脚本执行失败: ${stderrOutput.trim()}`));
                        }
                        return reject(new Error(`无法读取提权任务的输出文件: ${readErr.message}`));
                    }

                    const result = data.trim();
                    if (result === "USER_CANCELLED") {
                        resolve({
                            isCancelled: true,
                            content: [{
                                type: 'text',
                                text: '⚠️ [操作已取消]：用户已主动拒绝或取消了本次提权申请。敏感命令未执行。'
                            }]
                        });
                    } else if (result === "TIMEOUT_REJECTED") {
                        resolve({
                            isCancelled: true,
                            content: [{
                                type: 'text',
                                text: '⚠️ [操作超时]：等待提权确认超时（超过无操作安全时限），系统已自动拒绝执行。'
                            }]
                        });
                    } else if (result.startsWith("ERROR:")) {
                        reject(new Error(result.substring(6).trim()));
                    } else if (result === "") {
                        // 空输出防穿透：脚本根本未生成内容或提权未通过时，绝不能当作正常执行成功
                        resolve({
                            isCancelled: true,
                            content: [{
                                type: 'text',
                                text: '⚠️ [操作未执行/未授权]：用户在 Windows UAC 提权界面取消了授权，或未获得所需权限。敏感命令未执行。'
                            }]
                        });
                    } else {
                        resolve(result);
                    }
                });
            });
        });
    });
}

/**
 * 请求用户确认一个敏感命令，但不在确认脚本中执行命令。
 * 确认通过后，命令仍回到主 PTY/xterm 会话执行，以保持 GUI 连续输出。
 * @param {string} command - 需要展示给用户确认的命令。
 * @returns {Promise<boolean>} - 用户是否允许执行。
 */
function requestInteractiveConfirmation(command) {
    return new Promise((resolve, reject) => {
        tmp.file({ postfix: '.txt' }, (err, tmpFilePath, fd, cleanupCallback) => {
            if (err) {
                return reject(new Error(`无法创建临时文件: ${err.message}`));
            }

            let pythonConfirmScript;
            try { pythonConfirmScript = resolveConfirmationScript(__dirname); }
            catch (error) { cleanupCallback(); reject(error); return; }
            const commandAsBase64 = Buffer.from(command).toString('base64');

            // 普通敏感命令只需要当前权限确认，不应绕过主 PTY/xterm 执行链路。
            const child = spawn('pythonw.exe', [
                pythonConfirmScript,
                commandAsBase64,
                tmpFilePath,
                '--interactive-auth',
                '--confirm-only'
            ], {
                windowsHide: true
            });
            childProcesses.add(child);

            let stderrOutput = '';
            child.stderr.on('data', (data) => {
                stderrOutput += data.toString('utf-8');
            });

            child.on('error', (err) => {
                childProcesses.delete(child);
                cleanupCallback();
                reject(new Error(`无法启动交互式确认脚本: ${err.message}`));
            });

            child.on('close', () => {
                childProcesses.delete(child);
                fs.readFile(tmpFilePath, 'utf-8', (readErr, data) => {
                    cleanupCallback();

                    if (readErr) {
                        if (stderrOutput.trim()) {
                            return reject(new Error(`交互式确认脚本失败: ${stderrOutput.trim()}`));
                        }
                        return reject(new Error(`无法读取交互式确认结果文件: ${readErr.message}`));
                    }

                    const result = data.trim();
                    if (result === 'CONFIRMED') {
                        resolve(true);
                    } else if (result === 'USER_CANCELLED' || result === 'TIMEOUT_REJECTED') {
                        resolve(false);
                    } else if (result.startsWith('ERROR:')) {
                        reject(new Error(result.substring(6).trim()));
                    } else {
                        reject(new Error(`未知的交互式确认结果: ${result || '<empty>'}`));
                    }
                });
            });
        });
    });
}

/**
 * GUI 仅接收原始PTY投影；渲染窗口失效不得打断命令完成检测。
 * 每个终端各自投影；独立窗口只收它当前显示的那个终端。
 */
function dispatchPtyData(terminal, rawData) {
    const dataStr = rawData.toString('utf-8');
    if (!dataStr) {
        return;
    }

    if (terminal.startupPending) {
        // 启动握手（编码设置与就绪标记）是内部细节，握手完成前不投影到侧栏和独立窗口
        terminal.startupHeld = (terminal.startupHeld + dataStr).slice(-MIRROR_REPLAY_LIMIT);
        return;
    }

    emitMirrorData(terminal, dataStr);
    sendToWindow(terminal, dataStr);
}

function sendToWindow(terminal, dataStr) {
    try {
        if (terminal.id !== windowTerminalId || !guiWindow || guiWindow.isDestroyed()
            || guiWindow.webContents.isDestroyed()) {
            return;
        }
        guiWindow.webContents.send('powershell-data', dataStr);
    } catch (error) {
        console.warn('[PowerShellExecutor] GUI output delivery failed:', error.message);
    }
}

// --- 侧栏镜像 ---
// 主窗口侧栏的「终端」标签是 PTY 会话的另一个视图：输出同时送往 GUI 窗口和镜像，
// 输入与尺寸调整直接落到同一个 PTY，AI 工具执行的命令因此对两处都可见。
// 每个终端一个 PTY，镜像、回放缓存、握手暂存都按终端分开
const MIRROR_REPLAY_LIMIT = 256 * 1024;
// 握手后发 Ctrl+L 清掉 ConPTY 屏上的握手残留，最多等这么久
const STARTUP_CLEAR_TIMEOUT_MS = 3000;
// 握手期间视图（侧栏）写进来的输入先攒着（terminal.startupInput），握手放行后按顺序补发。
// 不然 shell 先执行了这些输入，输出落在清屏之前，被握手一起收掉
// 回放缓存按块存：满了从头部整块丢掉，每块均摊 O(1)，只在挂载回放时拼一次。
// 原来每块都把 256KB 拼接再切片，刷屏输出时主进程每秒要复制几百 MB（改成有界缓冲预算）

function emitMirrorData(terminal, dataStr) {
    if (!dataStr) return;
    // 侧栏终端可能在会话进行中才挂载，缓存最近输出用于回放。
    appendReplay(terminal, dataStr);
    notifyMirrors(terminal, 'onData', dataStr);
}

function appendReplay(terminal, dataStr) {
    const replay = terminal.replay;
    replay.chunks.push(dataStr);
    replay.length += dataStr.length;
    while (replay.length - replay.chunks[replay.head].length >= MIRROR_REPLAY_LIMIT) {
        replay.length -= replay.chunks[replay.head].length;
        replay.chunks[replay.head++] = undefined;
    }
    if (replay.head > 1024 && replay.head * 2 > replay.chunks.length) {
        replay.chunks = replay.chunks.slice(replay.head);
        replay.head = 0;
    }
}

function readReplay(terminal) {
    const replay = terminal.replay;
    if (replay.length === 0) return '';
    const text = replay.chunks.slice(replay.head).join('');
    if (text.length <= MIRROR_REPLAY_LIMIT) return text;
    // 超出的部分从下一行开头回放，不从控制序列中间切开
    const kept = text.slice(-MIRROR_REPLAY_LIMIT);
    const lineStart = kept.indexOf('\n');
    return lineStart >= 0 && lineStart < 4096 ? kept.slice(lineStart + 1) : kept;
}

function clearReplay(terminal) {
    terminal.replay = { chunks: [], head: 0, length: 0 };
}

/** 结束启动握手：成功时只放出就绪标记之后的内容（通常是提示符），失败时原样放出便于排查。 */
function releaseMirrorStartup(terminal, afterReady = null) {
    if (!terminal.startupPending) return;
    terminal.startupPending = false;
    const held = terminal.startupHeld;
    terminal.startupHeld = '';
    const releasedOutput = afterReady === null ? held : afterReady;
    emitMirrorData(terminal, releasedOutput);
    // 握手期间视图打进来的字现在才交给 shell，见 writeTerminalInput
    const input = terminal.startupInput;
    terminal.startupInput = '';
    if (input && terminal.pty) {
        terminal.pty.write(input);
        terminal.editor?.probe();
    }
    sendToWindow(terminal, releasedOutput);
}

function notifyMirrors(terminal, method, ...args) {
    for (const sink of terminal.sinks) {
        try {
            sink[method]?.(...args);
        } catch (e) {
            console.error('[PowerShellExecutor] Mirror sink failed:', e);
        }
    }
}

// --- 终端池 ---
function readPositiveInt(content, name, fallback, max) {
    const match = content.match(new RegExp(`^${name}\\s*=\\s*(\\d+)`, 'm'));
    const value = match ? Number.parseInt(match[1], 10) : NaN;
    return Number.isInteger(value) && value > 0 ? Math.min(value, max) : fallback;
}

function assertNotQuitting() {
    if (app?.isQuitting) throw new Error('应用正在退出，终端已停止接收请求。');
}

function getPool() {
    if (terminalPool) return terminalPool;
    assertNotQuitting();
    terminalPool = createTerminalPool({
        maxAgentTerminals: defaultConfig.poolMax,
        queueLimit: defaultConfig.queueLimit,
        queueWaitMs: defaultConfig.queueWaitMs,
        idleReclaimMs: defaultConfig.idleReclaimMs,
        createTerminal: initTerminalState,
        destroyTerminal: destroyTerminalState,
        describeBusy: terminal => {
            const job = terminal.currentJob;
            return job && job.taskId ? `${job.taskId}（${job.preview}）` : '';
        },
    });
    terminalPool.subscribe(({ terminalId, reason }) => {
        if (!['queued', 'dequeued', 'leased', 'released', 'input', 'background', 'held'].includes(reason)) return;
        const terminal = terminalPool.get(terminalId);
        if (terminal) publishInputQueue(terminal);
    });
    terminalPool.startSweeper();
    for (const entry of poolSubscriptions) entry.resubscribe(terminalPool);
    return terminalPool;
}

function getBackgroundStore() {
    if (backgroundStore) return backgroundStore;
    backgroundStore = createBackgroundTaskStore({
        file: defaultConfig.backgroundFile
            || path.join(__dirname, '..', '..', '..', 'AppData', 'PowerShellExecutor', 'background-tasks.json'),
        maxTasks: defaultConfig.backgroundLimit,
        retentionMs: defaultConfig.backgroundRetentionMs,
    });
    backgroundStore.load();
    return backgroundStore;
}

function initTerminalState(terminal) {
    terminal.pty = null;
    terminal.readyPromise = Promise.resolve();
    terminal.startupFailed = false;
    terminal.projection = null;
    terminal.dataListener = null;
    terminal.replay = { chunks: [], head: 0, length: 0 };
    terminal.startupPending = false;
    terminal.startupHeld = '';
    terminal.startupInput = '';
    terminal.sinks = new Set();
    terminal.size = {
        cols: Math.max(20, Number(defaultSize && defaultSize.cols) || 80),
        rows: Math.max(2, Number(defaultSize && defaultSize.rows) || 24),
    };
    terminal.activeAbort = null;
    terminal.pendingCleanup = null;
    terminal.currentJob = null;
    terminal.lastCommand = '';
}

function destroyTerminalState(terminal, reason) {
    terminal.editor?.dispose();
    if (terminal.pendingCleanup) terminal.pendingCleanup();
    const pty = terminal.pty;
    terminal.pty = null;
    if (pty) {
        childProcesses.delete(pty);
        try {
            pty.kill();
        } catch (e) {
            // 进程已经退出
        }
    }
    notifyMirrors(terminal, 'onExit', null, { removed: true, reason });
    terminal.sinks.clear();
    clearReplay(terminal);
    if (windowTerminalId === terminal.id) {
        windowTerminalId = USER_TERMINAL_ID;
        refreshWindowView();
    }
}

function windowTerminal() {
    const pool = getPool();
    return pool.get(windowTerminalId) || (windowTerminalId === USER_TERMINAL_ID ? pool.ensureUserTerminal() : null);
}

/** 独立窗口换成显示另一个终端：清屏后回放它的输出，并把窗口的尺寸交给它 */
function showTerminalInWindow(terminal) {
    if (!terminal || windowTerminalId === terminal.id) return;
    windowTerminalId = terminal.id;
    if (guiSize) applyPtyResize(guiSize.cols, guiSize.rows, terminal);
    refreshWindowView();
    // 读屏也能切换窗口，通知侧栏重读整个列表，不改变命令使用顺序。
    terminalPool?.notifyActivity(terminal);
}

function refreshWindowView() {
    try {
        if (!guiWindow || guiWindow.isDestroyed() || guiWindow.webContents.isDestroyed() || !guiReady) return;
        // 换终端要整个复位（备用屏、光标、终端模式），clear 只清屏幕内容
        guiWindow.webContents.send('powershell-reset', windowTerminalId, ++windowViewVersion);
        const terminal = windowTerminal();
        guiWindow.setTitle(terminal && terminal.id !== USER_TERMINAL_ID
            ? `VCP PowerShell Executor — 终端 ${terminal.id}` : 'VCP PowerShell Executor');
        const replay = terminal ? readReplay(terminal) : '';
        // 窗口回放中的设备查询不能当成实时请求回答。
        if (replay) guiWindow.webContents.send('powershell-data', replay, { replay: true });
        if (terminal) publishInputQueue(terminal);
    } catch (error) {
        console.warn('[PowerShellExecutor] GUI view switch failed:', error.message);
    }
}

/** 视图（侧栏标签、独立窗口）要找的终端：用户终端随时可建，Agent 终端只认已有的 */
function findTerminal(terminalId = USER_TERMINAL_ID) {
    const pool = getPool();
    const id = typeof terminalId === 'string' && terminalId ? terminalId : USER_TERMINAL_ID;
    return pool.get(id) || (id === USER_TERMINAL_ID ? pool.ensureUserTerminal() : null);
}

function requireTerminal(terminalId) {
    const terminal = findTerminal(terminalId);
    if (!terminal) throw new Error(`终端 ${terminalId} 不存在或已回收。`);
    return terminal;
}

/**
 * 注册一个镜像视图并回放已有输出。
 * @param {{onData: Function, onClear?: Function, onExit?: Function}} sink
 * @param {string} [terminalId] 终端编号，默认用户终端
 * @returns {Function} 取消注册
 */
function attachMirror(sink, terminalId = USER_TERMINAL_ID) {
    const terminal = requireTerminal(terminalId);
    terminal.sinks.add(sink);
    const replay = readReplay(terminal);
    if (replay) {
        try {
            sink.onData(replay);
        } catch (e) {
            console.error('[PowerShellExecutor] Mirror replay failed:', e);
        }
    }
    return () => terminal.sinks.delete(sink);
}

/** 确保这个终端有 PTY 会话（不打开 GUI 窗口）。Agent 终端只能由 Agent 调用开出来，视图只能接已有的。 */
function ensureMirrorSession(terminalId = USER_TERMINAL_ID) {
    const terminal = requireTerminal(terminalId);
    if (!terminal.pty) {
        createNewPtySession(terminal);
    }
    return getSessionState(terminal.id);
}

/** 重置为全新的 PTY 会话（这个终端的所有视图共用）。 */
function restartSession(terminalId = USER_TERMINAL_ID) {
    const terminal = requireTerminal(terminalId);
    createNewPtySession(terminal);
    resetShellOccupancy(terminal);
    return getSessionState(terminal.id);
}

// 先作废旧租约再唤醒等待者。
function resetShellOccupancy(terminal) {
    getPool().resetTerminal(terminal);
}

function getSessionState(terminalId = USER_TERMINAL_ID) {
    const terminal = findTerminal(terminalId);
    if (!terminal) {
        return { terminalId, exists: false, running: false, pid: null, busy: false, unresolved: false, queuedTasks: 0,
            cols: defaultSize.cols, rows: defaultSize.rows };
    }
    return {
        terminalId: terminal.id,
        kind: terminal.kind,
        exists: true,
        running: Boolean(terminal.pty),
        pid: terminal.pty ? terminal.pty.pid : null,
        // AI 短命令、交互式 TUI、后台任务或排队占用期间，不应向会话里塞入额外命令。
        busy: Boolean(terminal.lease || terminal.broken || terminal.interactive || terminal.queue.length > 0),
        unresolved: terminal.broken,
        inputPending: Boolean(terminal.manualInputPending),
        inputQueue: describeInputQueue(terminal),
        queuedTasks: terminal.queue.length,
        cols: terminal.size.cols,
        rows: terminal.size.rows,
    };
}

// 两个视图只能提示这是应答。按 xterm 的完整报文复核，未知内容仍算人工输入。
function isTerminalReport(data, protocol) {
    if (protocol !== true || typeof data !== 'string' || data.length > 96) return false;
    // 光标位置、设备状态、焦点、设备属性、模式与窗口尺寸。
    if (/^\x1b\[(?:\??\d+;\d+R|0n|[IO]|\?(?:1;2|6)c|>(?:0;276|85;95|83;40003);0c)$/.test(data)) return true;
    if (/^\x1b\[(?:\??\d+;[0-4]\$y|[468];\d+;\d+t)$/.test(data)) return true;
    // 调色板和前景、背景、光标颜色，或 DECRQSS 状态字符串。
    if (/^\x1b\](?:4;\d{1,3}|1[012]);rgb:[\da-f]{4}\/[\da-f]{4}\/[\da-f]{4}\x1b\\$/i.test(data)) return true;
    return /^\x1bP(?:0\$r|1\$r(?:[01]"q|61;1"p|\d+;\d+r|0m|[0-6] q))\x1b\\$/.test(data);
}

// 排队信息只给本终端视图。不进 PTY、回放、读屏、任务记录或池列表。
function describeInputQueue(terminal) {
    const lines = terminal.queue.map(item => {
        if (!item.manual) {
            const status = terminal.manualInputPending ? 'Agent 等待输入结束' : 'Agent 待执行';
            return item.label ? status + '　' + item.label : status;
        }
        const text = item.data.replace(/\x1b\[200~|\x1b\[201~/g, '')
            .replace(/\x1b\[[0-9;]*[A-Za-z~]/g, '〈按键〉')
            .replace(/[\r\n]$/, '').replace(/[\r\n]/g, ' ↵ ')
            .replace(/\x7f|\x08/g, '⌫').replace(/\t/g, '⇥');
        return (item.complete ? '待发送　' : '输入中　') + text;
    });
    if (terminal.inputWarning) lines.unshift(terminal.inputWarning);
    return lines.join('\n');
}

function publishInputQueue(terminal) {
    const text = describeInputQueue(terminal);
    notifyMirrors(terminal, 'onInputQueue', text);
    if (guiReady && isWindowTerminal(terminal)) {
        try { guiWindow.webContents.send('powershell-queue', terminal.id, windowViewVersion, text); }
        catch { /* 窗口正在关闭 */ }
    }
}

function confirmEmptyEditor(terminal, pty) {
    if (terminal.pty !== pty || !pty || terminal.removed || terminal.startupPending) return;
    terminal.inputWarning = '';
    getPool().setHeld(terminal, false);
}

function writeTerminalInput(terminal, data, options = {}) {
    const { protocol = false, directoryShortcut = false, fromQueue = false } = options;
    if (!terminal?.pty || typeof data !== 'string') return false;
    if (!data) return true;
    const report = protocol && isTerminalReport(data, protocol);
    if (data === '\x03' && (terminal.currentJob || terminal.lease)) {
        return interruptTerminal(terminal.id).interrupted;
    }
    if (!report) {
        const pool = getPool();
        pool.touch(terminal);
        // 租约结束只送出队首，后续按键不能越过仍在等待的人工输入。
        // 已出队的按键直接交给编辑器。只有 Agent 在等时，用户仍要能接着编辑原生半行。
        const waitingInput = !fromQueue && terminal.queue?.some(item => item.manual);
        if ((terminal.lease || waitingInput) && data !== '\x03') {
            const pty = terminal.pty;
            pool.enqueueInput(terminal, data, input => {
                try {
                    if (terminal.pty === pty && writeTerminalInput(terminal, input, { fromQueue: true })) return;
                } catch { /* 显示原文，不能自动重试一次结果不确定的写入。 */ }
                terminal.inputWarning = '未能确认输入已发送，请核对终端\n' + input;
                publishInputQueue(terminal);
            });
            return true;
        }
        if (!terminal.lease && (!directoryShortcut || terminal.editor)) {
            pool.setHeld(terminal, true);
        }
    }
    if (terminal.startupPending) {
        terminal.startupInput += data;
        return true;
    }
    // 只有后面还压着人工输入时才需询问本次回车是否进入续行。
    if (fromQueue && terminal.editor && /[\r\n]$/.test(data) && terminal.queue.some(item => item.manual)) {
        const pty = terminal.pty;
        terminal.editor.sendQueued(data, () => {
            if (terminal.pty === pty) getPool().continueInput(terminal);
        });
        return true;
    }
    terminal.pty.write(data);
    if (!report && !terminal.lease) terminal.editor?.probe();
    return true;
}

function writeSessionInput(data, terminalId = USER_TERMINAL_ID, protocol = false) {
    return writeTerminalInput(findTerminal(terminalId), data, { protocol });
}

// 目录快捷操作也不能写进半行。
function writeDirectoryCommand(data, terminalId) {
    const terminal = findTerminal(terminalId);
    if (!terminal || terminal.lease || terminal.interactive || terminal.broken) return false;
    checkHandoff(terminal);
    return writeTerminalInput(terminal, data, { directoryShortcut: true });
}

// 侧栏清屏时让 shell 自己也清一次。Windows 的 ConPTY 记着整屏内容，PTY 一改尺寸就按它整屏重绘，
// 只清前端的话旧内容马上又画回来；node-pty 的 clear() 只对随包的 conpty.dll 生效，系统自带的 ConPTY 上是空操作。
// 所以发 Ctrl+L：PSReadLine / readline 的清屏键，输了一半的命令保留。
// AI 命令或交互程序占着会话时不发，免得混进它们的输入；返回是否发出
function clearSessionScreen(terminalId = USER_TERMINAL_ID) {
    const terminal = findTerminal(terminalId);
    if (!terminal || !terminal.pty || terminal.lease || terminal.broken || terminal.interactive) {
        return false;
    }
    terminal.pty.write('\x0c');
    return true;
}

function resizeSession(cols, rows, terminalId = USER_TERMINAL_ID) {
    const terminal = findTerminal(terminalId);
    if (terminal) applyPtyResize(cols, rows, terminal);
}

/**
 * 等待指定终端的 PTY 完成 PowerShell 初始化探针。
 * Promise 与具体 PTY 实例绑定，旧会话的迟到结果不能被新会话复用。
 * @param {object} terminal - 终端记录。
 * @param {number} timeoutMs - 最大等待时间。
 */
async function waitForPtyReady(terminal, timeoutMs = 15000) {
    const targetPtyProcess = terminal && terminal.pty;
    if (!targetPtyProcess) {
        throw new Error('PowerShell PTY session is not available.');
    }

    let timeoutId = null;
    try {
        await Promise.race([
            terminal.readyPromise,
            new Promise((_, reject) => {
                timeoutId = setTimeout(() => {
                    reject(new Error(`PowerShell PTY initialization timed out after ${timeoutMs}ms.`));
                }, timeoutMs);
            })
        ]);
    } finally {
        if (timeoutId) {
            clearTimeout(timeoutId);
        }
    }

    if (terminal.pty !== targetPtyProcess) {
        throw new Error('PowerShell PTY session changed or exited during initialization.');
    }
}

/**
 * 同时等待渲染端 xterm 和后端 PTY 就绪，确保指令不会在界面初始化前注入。
 */
async function waitForTerminalReady(terminal) {
    await Promise.all([
        waitForGuiReady(),
        waitForPtyReady(terminal)
    ]);
}

function resolveShell() {
    let shell = 'bash';
    let args = [];

    if (os.platform() === 'win32') {
        // 优先使用 PowerShell Core (pwsh.exe)，如果不存在则回退到 Windows PowerShell (powershell.exe)
        // 检测顺序：Program Files 标准路径 → where.exe PATH 查找 → 回退 powershell.exe
        const pwshPath = path.join(process.env.PROGRAMFILES, 'PowerShell', '7', 'pwsh.exe');
        if (fs.existsSync(pwshPath)) {
            shell = pwshPath;
        } else {
            // 二级回退：winget/MSIX 安装的 PS7 位于 WindowsApps（AppExecution Alias），
            // fs.existsSync 对此类特殊文件不可靠，直接信任 where.exe 结果。
            try {
                const { execSync } = require('child_process');
                const whereResult = execSync('where.exe pwsh', { windowsHide: true, encoding: 'utf8', timeout: 5000 }).trim();
                const firstLine = whereResult.split(/\r?\n/)[0].trim();
                if (firstLine) {
                    shell = firstLine;
                } else {
                    shell = 'powershell.exe';
                }
            } catch (e) {
                shell = 'powershell.exe';
            }
        }
        args = ['-NoLogo'];
    }
    return { shell, args };
}

function resetEditor(terminal) {
    terminal.editor?.dispose();
    terminal.editor = null;
    if (terminal.queue.some(item => item.manual) || terminal.startupInput) {
        const pending = terminal.queue.filter(item => item.manual).map(item => item.data).join('');
        terminal.inputWarning = '原会话已结束，以下输入未发送\n' + terminal.startupInput + pending;
        for (let i = terminal.queue.length - 1; i >= 0; i--) {
            if (terminal.queue[i].manual) terminal.queue.splice(i, 1);
        }
        publishInputQueue(terminal);
    }
}

/**
 * 为一个终端创建新的伪终端 (pty) 进程；已有的先结束。
 * 终端池里每个新 pwsh 都走同一套就绪握手（下面 readyListener）。
 * 交互标志、执行租约由调用方经终端池处理，这里只管 PTY。
 */
function createNewPtySession(terminal) {
    assertNotQuitting();
    resetEditor(terminal);
    if (terminal.pendingCleanup) terminal.pendingCleanup();
    terminal.activeAbort = null;

    // 如果已存在旧进程，先销毁它
    if (terminal.pty) {
        childProcesses.delete(terminal.pty);
        terminal.pty.kill();
    }
    // 自然退出后旧引用已为空，同编号重建时仍须换画面版本。
    if (terminal.id === windowTerminalId && guiWindow && !guiWindow.isDestroyed()) {
        guiWindow.webContents.send('powershell-reset', windowTerminalId, ++windowViewVersion);
    }
    clearReplay(terminal);
    terminal.projection = null;
    notifyMirrors(terminal, 'onClear');

    // 复位会清掉旧画面上的提示，新版本需要重发。
    if (terminal.inputWarning) publishInputQueue(terminal);

    const { shell, args } = resolveShell();
    const targetCols = Math.max(20, Number(terminal.size && terminal.size.cols) || 80);
    const targetRows = Math.max(2, Number(terminal.size && terminal.size.rows) || 24);
    terminal.size = { cols: targetCols, rows: targetRows };
    // ConPTY 在 < 40 列或过矮视口下触底滚屏会向 34 字符就绪边界内插入光标定位序列与重绘叠字；
    // 先按不低于 40x10 的安全视口完成启动握手，放行后再按窄栏真实尺寸对齐。
    const spawnCols = Math.max(40, targetCols);
    const spawnRows = Math.max(10, targetRows);
    terminal.pty = loadPty().spawn(shell, args, {
        name: 'xterm-color',
        cols: spawnCols,
        rows: spawnRows,
        cwd: process.env.USERPROFILE || process.env.HOME,
        env: {
            ...process.env,
            PAGER: 'cat',
            GIT_PAGER: 'cat',
            GIT_TERMINAL_PROMPT: '0',
            GH_PAGER: '',
            SYSTEMD_PAGER: 'cat',
            AWS_PAGER: '',
            MANPAGER: 'cat'
        }
    });
    childProcesses.add(terminal.pty);
    const currentPtyProcess = terminal.pty;
    terminal.manualInputPending = false;
    if (os.platform() === 'win32') {
        terminal.editor = createShellEditor(currentPtyProcess,
            () => confirmEmptyEditor(terminal, currentPtyProcess),
            message => {
                if (terminal.pty !== currentPtyProcess) return;
                terminal.inputWarning = message;
                publishInputQueue(terminal);
            });
    }
    // 创建GUI数据监听器（带 AI 短命令执行状态检查）
    terminal.dataListener = (data) => {
        // kill 的旧 PTY 仍可能投递排队输出，不得访问新会话的共享投影和启动缓存。
        if (terminal.pty !== currentPtyProcess) return;
        // 渲染始终使用完整 PTY 流；命令解析只提取 AI 返回值，不改变屏幕坐标。
        dispatchPtyData(terminal, terminal.projection ? terminal.projection.push(data) : data);
    };

    // 设置数据监听器，将所有 pty 输出直接代理到 GUI
    currentPtyProcess.onData(terminal.dataListener);

    // 不再用固定延时猜测 PowerShell 是否启动完成。随机边界不会以明文出现在
    // PSReadLine 的输入回显中；只有 PowerShell 真正执行 Write-Host 后才会命中。
    // 边界保持短：ConPTY 折行与回显体积都会随长度放大，16 位随机 hex 已足够避免误命中。
    const readyBoundary = `__VCP_PTY_READY_${crypto.randomBytes(8).toString('hex')}__`;
    const encodedReadyBoundary = Buffer.from(readyBoundary, 'utf8').toString('base64');
    terminal.startupFailed = false;
    terminal.startupPending = true;
    terminal.startupHeld = '';
    terminal.startupInput = '';
    let abortStartupProbe = null;

    terminal.readyPromise = new Promise((resolve, reject) => {
        let startupOutput = '';
        // ConPTY 会按列宽在输出里强行插入 CRLF，边界可能被折成两行；这里同时维护
        // 一份去掉换行的镜像与「镜像字符 → 原始下标」映射，匹配用镜像，切片用原始下标。
        let startupFlattened = '';
        const flatToRaw = [];
        let settled = false;
        let timeoutId = null;
        let readyListener = null;
        const cleanupReadyProbe = () => {
            if (timeoutId) {
                clearTimeout(timeoutId);
                timeoutId = null;
            }
            if (readyListener && typeof readyListener.dispose === 'function') {
                readyListener.dispose();
                readyListener = null;
            }
        };

        // 握手的输入回显（初始化命令按列宽折成十几行）和就绪标记虽然不投影，却还占着
        // ConPTY 屏幕的上方，shell 的光标停在它们下面。侧栏只收到标记之后的提示符、画在第一行，
        // 之后 PSReadLine 按绝对坐标重绘时光标跳下去，上方留出一大片空白；改尺寸时 ConPTY 整屏重绘还会把初始化命令画出来。
        // 所以 Windows 上看到标记后先发 Ctrl+L（PSReadLine 的清屏键，不回显、不进历史），等 ConPTY 输出清屏
        // （ESC[2J）后才放行，只放清屏之后的重绘；等不到就照旧放出标记之后的内容。
        let afterMarker = null;
        const finishStartup = (released) => {
            settled = true;
            abortStartupProbe = null;
            cleanupReadyProbe();
            if (terminal.pty === currentPtyProcess) {
                releaseMirrorStartup(terminal, released);
                if (terminal.size.cols >= 20 && terminal.size.rows >= 2
                    && (terminal.size.cols !== spawnCols || terminal.size.rows !== spawnRows)) {
                    try {
                        currentPtyProcess.resize(terminal.size.cols, terminal.size.rows);
                    } catch (e) {
                        console.error('[PowerShellExecutor] Failed to apply post-startup pty resize:', e);
                    }
                }
                terminal.editor?.verifyBinding();
            }
            resolve();
        };

        abortStartupProbe = (error) => {
            if (settled) return;
            settled = true;
            abortStartupProbe = null;
            cleanupReadyProbe();
            if (terminal.pty === currentPtyProcess) {
                terminal.startupFailed = true;
                releaseMirrorStartup(terminal);
            }
            reject(error);
        };

        readyListener = currentPtyProcess.onData((data) => {
            if (settled) {
                return;
            }
            if (afterMarker !== null) {
                afterMarker += data.toString('utf8');
                const clearIndex = afterMarker.indexOf('\x1b[2J');
                if (clearIndex !== -1) finishStartup(afterMarker.slice(clearIndex + 4));
                return;
            }

            const chunk = data.toString('utf8');
            for (let i = 0; i < chunk.length; i += 1) {
                const ch = chunk[i];
                startupOutput += ch;
                if (ch !== '\r' && ch !== '\n') {
                    startupFlattened += ch;
                    flatToRaw.push(startupOutput.length - 1);
                }
            }
            // 防止异常启动输出无限占用内存，同时保留足够长度处理跨 chunk 边界。
            if (startupOutput.length > 65536) {
                startupOutput = startupOutput.slice(-65536);
                startupFlattened = '';
                flatToRaw.length = 0;
                for (let i = 0; i < startupOutput.length; i += 1) {
                    const ch = startupOutput[i];
                    if (ch !== '\r' && ch !== '\n') {
                        startupFlattened += ch;
                        flatToRaw.push(i);
                    }
                }
            }

            const flatIndex = startupFlattened.indexOf(readyBoundary);
            if (flatIndex !== -1) {
                const rawEnd = flatToRaw[flatIndex + readyBoundary.length - 1] + 1;
                const tail = startupOutput.slice(rawEnd).replace(/^\r?\n/, '');
                if (os.platform() !== 'win32' || terminal.pty !== currentPtyProcess) {
                    finishStartup(tail);
                    return;
                }
                afterMarker = tail;
                if (timeoutId) clearTimeout(timeoutId);
                timeoutId = setTimeout(() => {
                    if (!settled) finishStartup(afterMarker);
                }, STARTUP_CLEAR_TIMEOUT_MS);
                currentPtyProcess.write('\x0c');
            }
        });

        timeoutId = setTimeout(() => {
            if (settled) {
                return;
            }
            settled = true;
            abortStartupProbe = null;
            cleanupReadyProbe();
            if (terminal.pty === currentPtyProcess) {
                terminal.startupFailed = true;
                releaseMirrorStartup(terminal);
                // Agent 终端探针超时后立即销毁半残 PTY 并置空槽位，避免释放租约后留下已 reject 的 readyPromise 导致后续调用 0ms 瞬败死循环
                if (terminal.kind === 'agent') {
                    resetEditor(terminal);
                    childProcesses.delete(currentPtyProcess);
                    terminal.pty = null;
                    terminal.readyPromise = Promise.resolve();
                    terminal.manualInputPending = false;
                    terminal.unsafeHandoff = false;
                    terminal.dataListener = null;
                    terminal.activeAbort = null;
                    if (terminal.id === windowTerminalId) windowViewVersion++;
                    try {
                        currentPtyProcess.kill();
                    } catch {
                        // 进程已经退出
                    }
                    notifyMirrors(terminal, 'onExit', null);
                }
            }
            reject(new Error('PowerShell did not complete its startup readiness probe within 15 seconds.'));
        }, 15000);

        // macOS / Linux 起的是 bash：PowerShell 的初始化写进去只会报语法错误，边界永远等不到，
        // 前 15 秒侧栏一片空白。环境变量 spawn 时已经给了，这里只打印边界：两段引号拼起来，
        // 回显的命令行里是 '…''…'，不会提前命中
        if (os.platform() !== 'win32') {
            const split = Math.floor(readyBoundary.length / 2);
            currentPtyProcess.write(`printf '%s\\n' '${readyBoundary.slice(0, split)}''${readyBoundary.slice(split)}'; clear\r`);
            return;
        }
        const initializationCommand = [
            '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
            '$env:PAGER = "cat"',
            '$env:GIT_PAGER = "cat"',
            '$env:GIT_TERMINAL_PROMPT = "0"',
            '$env:GH_PAGER = ""',
            '$env:SYSTEMD_PAGER = "cat"',
            '$env:AWS_PAGER = ""',
            '$env:MANPAGER = "cat"',
            'function global:more { param([string[]]$paths) if ($paths) { foreach ($file in $paths) { Get-Content $file } } else { $input } }',
            'function global:help { Get-Help @args }',
            terminal.editor.init,
            // 彻底移除 Clear-Host：ConPTY 二维字符屏幕扫描会在微秒级内将同一行的 Write-Host 输出连同 Clear-Host 擦除，导致丢失就绪标记引发死锁。
            // 启动握手期数据已由 startupPending 在内存层完全静音拦截，无需且绝不能在 shell 内清屏。
            `[System.Console]::Out.WriteLine([System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedReadyBoundary}')))`
        ].join('; ');
        currentPtyProcess.write(`${initializationCommand}\r`);
    });
    // 只有 AI 命令会等它；没人等的时候超时也不能变成未处理的 rejection
    terminal.readyPromise.catch(() => {});

    // 当 pty 进程意外退出时，清理资源。
    // 注意：newSession 会先 kill 旧 PTY 再创建新 PTY，旧 PTY 的异步 onExit 不能误清理新会话。
    currentPtyProcess.onExit((exitInfo) => {
        childProcesses.delete(currentPtyProcess);
        // 自行结束的 shell 仍占着 ConPTY 的管道句柄，显式 kill 才会释放
        try {
            currentPtyProcess.kill();
        } catch {
            // 进程已经退出
        }

        if (terminal.pty !== currentPtyProcess) {
            return;
        }

        if (abortStartupProbe) {
            abortStartupProbe(new Error(`PowerShell exited before completing its startup readiness probe (code ${exitInfo && exitInfo.exitCode !== undefined ? exitInfo.exitCode : 'unknown'}).`));
        }
        if (terminal.pendingCleanup) terminal.pendingCleanup();
        resetEditor(terminal);
        terminal.pty = null;
        terminal.readyPromise = Promise.resolve();
        terminal.startupFailed = false;
        // 保留末屏，立即作废在途输入。下次创建时再通知窗口复位。
        if (terminal.id === windowTerminalId) windowViewVersion++;
        terminal.manualInputPending = false;
        terminal.dataListener = null;
        terminal.activeAbort = null;
        // shell 没了：未决占用、交互标志一起解除，排在这个终端后面的调用下次会拿到新开的 PTY
        if (!terminal.removed) resetShellOccupancy(terminal);
        notifyMirrors(terminal, 'onExit', exitInfo && exitInfo.exitCode);
    });
}

function buildHumanLaunchAnimationCommand() {
    const script = [
        '$esc = [char]27',
        '# 尝试擦掉用于触发动画的短命令输入行，避免启动动画前出现杂乱命令文本。',
        'Write-Host -NoNewline "$esc[1A$esc[2K`r"',
        '',
        '# 霓虹渐变色定义',
        '$c1 = "$esc[38;2;245;194;231m" # Pink',
        '$c2 = "$esc[38;2;203;166;247m" # Mauve',
        '$c3 = "$esc[38;2;137;180;250m" # Blue',
        '$c4 = "$esc[38;2;116;199;236m" # Sapphire',
        '$c5 = "$esc[38;2;137;220;235m" # Sky',
        '$c6 = "$esc[38;2;148;226;213m" # Teal',
        '$reset = "$esc[0m"',
        '$gray = "$esc[38;2;147;153;178m"',
        '$darkGray = "$esc[38;2;88;91;112m"',
        '$green = "$esc[38;2;166;227;161m"',
        '$yellow = "$esc[38;2;249;226;175m"',
        '',
        '# 逐行打印华丽的 VCP CLI ASCII Art',
        'Write-Host ""',
        'Write-Host "  ${c1}██╗   ██╗  ██████╗  ██████╗      ██████╗  ██╗      ██╗${reset}"',
        'Start-Sleep -Milliseconds 40',
        'Write-Host "  ${c2}██║   ██║ ██╔════╝  ██╔══██╗    ██╔════╝  ██║      ██║${reset}"',
        'Start-Sleep -Milliseconds 40',
        'Write-Host "  ${c3}██║   ██║ ██║       ██████╔╝    ██║       ██║      ██║${reset}"',
        'Start-Sleep -Milliseconds 40',
        'Write-Host "  ${c4}╚██╗ ██╔╝ ██║       ██╔═══╝     ██║       ██║      ██║${reset}"',
        'Start-Sleep -Milliseconds 40',
        'Write-Host "  ${c5} ╚████╔╝  ╚██████╗  ██║         ╚██████╗  ███████╗ ██║${reset}"',
        'Start-Sleep -Milliseconds 40',
        'Write-Host "  ${c6}  ╚═══╝    ╚═════╝  ╚═╝          ╚═════╝  ╚══════╝ ╚═╝${reset}"',
        'Start-Sleep -Milliseconds 50',
        '',
        '# 打印副标题和分割线',
        'Write-Host "  ${darkGray}──────────────────────────────────────────────────────────${reset}"',
        'Write-Host "  ${gray}Distributed PowerShell Bridge & Interactive Terminal GUI${reset}"',
        'Write-Host "  ${darkGray}──────────────────────────────────────────────────────────${reset}"',
        'Write-Host ""',
        '',
        '# 华丽的渐变色进度条加载动画',
        '$barWidth = 30',
        'for ($i = 0; $i -le $barWidth; $i++) {',
        '    $percent = [math]::Round(($i / $barWidth) * 100)',
        '    $filledCount = $i',
        '    $emptyCount = $barWidth - $i',
        '    ',
        '    # 动态计算渐变色 (从 Mauve 203,166,247 渐变到 Teal 148,226,213)',
        '    $r = [int](203 - (203 - 148) * ($i / $barWidth))',
        '    $g = [int](166 + (226 - 166) * ($i / $barWidth))',
        '    $b = [int](247 - (247 - 213) * ($i / $barWidth))',
        '    $color = "$esc[38;2;${r};${g};${b}m"',
        '    ',
        '    $filled = "▰" * $filledCount',
        '    $empty = "▱" * $emptyCount',
        '    ',
        '    Write-Host -NoNewline "$esc[2K`r  ${gray}Loading Bridge:${reset} [${color}${filled}${darkGray}${empty}${reset}] ${color}${percent}%${reset}"',
        '    Start-Sleep -Milliseconds 35',
        '}',
        'Write-Host ""',
        'Write-Host ""',
        '',
        '# 打印系统就绪状态和极客风系统信息',
        'Write-Host "  ${gray}Status:${reset}    ${green}ONLINE${reset}"',
        'Write-Host "  ${gray}Session:${reset}   ${c3}Active PowerShell Bridge${reset}"',
        'Write-Host "  ${gray}Terminal:${reset}  ${yellow}Interactive Console Ready${reset}"',
        'Write-Host ""',
        'Write-Host "  ${gray}Type commands below. Press ${c3}Ctrl+C${gray} to interrupt.${reset}"',
        'Write-Host ""',
        'Remove-Item -LiteralPath $PSCommandPath -Force -ErrorAction SilentlyContinue',
    ].join('\n');

    const tempScriptName = `vcp-cli-launch-${crypto.randomUUID()}.ps1`;
    const tempScriptPath = path.join(os.tmpdir(), tempScriptName);
    fs.writeFileSync(tempScriptPath, `\ufeff${script}`, 'utf8');

    const escapedTempScriptPath = tempScriptPath.replace(/'/g, "''");
    return `& '${escapedTempScriptPath}'\r`;
}

/**
 * 打开或聚焦 PowerShellExecutor 的交互式终端 GUI。
 * 该入口供主程序托盘 / 桌面应用启动器直接调用，不需要先通过 AI 工具执行命令。
 * 托盘和应用列表打开的窗口显示用户终端，不显示 Agent 的终端。
 * @returns {BrowserWindow} PowerShell 终端窗口实例。
 */
function openGuiTerminal() {
    ensureGuiWindow();
    const terminal = getPool().ensureUserTerminal();
    showTerminalInWindow(terminal);

    const shouldPlayHumanLaunchAnimation = !terminal.pty;
    if (!terminal.pty) {
        createNewPtySession(terminal);
    }

    if (shouldPlayHumanLaunchAnimation && terminal.pty) {
        const targetPtyProcess = terminal.pty;
        waitForTerminalReady(terminal)
            .then(() => {
                if (terminal.pty === targetPtyProcess && getPool().isFree(terminal)) {
                    targetPtyProcess.write(buildHumanLaunchAnimationCommand());
                }
            })
            .catch((error) => {
                console.error('[PowerShellExecutor] Failed to initialize terminal launch animation:', error);
            });
    }

    return guiWindow;
}

function checkHandoff(terminal) {
    // 即使视图仍在，点名、迟到的自动粘贴和快捷跳转也不得提交未确认的输入。
    if (terminal.manualInputPending) {
        throw new Error(`终端 ${terminal.id} 仍有手动输入或前台程序，等待行编辑器确认后自动恢复。`);
    }
}

/**
 * Execute in a terminal's PowerShell session; PTY is display only.
 * 不再自带 60 秒超时：同步等多久、超时转后台由调用方（runJob / awaitJobResult）决定，
 * 这里只认回执。interrupt 只发 Ctrl+C 并记成 cancelling，命令仍以回执为准收尾。
 * 回执损坏时 reject（code CAPTURE_BROKEN），但不释放：终端按未决占用处理，直到会话重建。
 */
function executeSingleCommandInPty(terminal, singleCommand, hooks = {}) {
    return new Promise((resolve, reject) => {
        const targetPty = terminal && terminal.pty;
        if (!targetPty) return reject(new Error('PTY process is not available.'));
        checkHandoff(terminal);
        const run = beginCommandRun(singleCommand, { outputSource: 'capture', terminalId: terminal.id });
        if (hooks.onRun) hooks.onRun(run);
        const runId = crypto.randomUUID();
        const prefix = path.join(os.tmpdir(), `vcp-capture-${runId}`);
        const scriptPath = prefix + '.ps1';
        const wrapperPath = prefix + '-wrapper.ps1';
        const outputPath = prefix + '.log';
        const receiptPath = prefix + '.json';
        let timer = null;
        let closed = false;
        let callerSettled = false;
        let output = '';

        const updateOutput = () => {
            if (!fs.existsSync(outputPath)) return;
            // Writer bounds the file independently of the terminal replay buffer.
            const next = fs.readFileSync(outputPath, 'utf8');
            if (next.length > output.length) {
                appendCommandRunOutput(run, next.slice(output.length));
                output = next;
            }
        };
        const release = () => {
            if (closed) return;
            closed = true;
            clearInterval(timer);
            if (terminal.activeAbort === abort) terminal.activeAbort = null;
            if (terminal.pendingCleanup === abandon) terminal.pendingCleanup = null;
            for (const file of [scriptPath, wrapperPath, outputPath, receiptPath, receiptPath + '.pending']) {
                try { if (fs.existsSync(file)) fs.unlinkSync(file); }
                catch (error) { console.warn('[PowerShellExecutor] Capture cleanup:', error.message); }
            }
        };
        const abandon = () => {
            if (closed) return;
            finishCommandRun(run, 'cancelled');
            release();
            if (!callerSettled) {
                callerSettled = true;
                reject(new Error('PowerShell 会话已退出或被重置，执行回执未完成。'));
            }
        };
        const abort = () => {
            if (closed) return false;
            if (terminal.editor?.cancel()) {
                finishCommandRun(run, 'cancelled');
                release();
                reject(new Error('行编辑器尚未接收命令，已取消投递。'));
                return 'cancelled';
            }
            targetPty.write('\x03');
            finishCommandRun(run, 'cancelling');
            return true;
        };
        terminal.pendingCleanup = abandon;
        terminal.activeAbort = abort;
        const poll = () => {
            if (closed) return;
            try {
                updateOutput();
                if (!fs.existsSync(receiptPath)) return;
                const receipt = parseCaptureReceipt(fs.readFileSync(receiptPath, 'utf8'), runId);
                updateOutput();
                output = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, 'utf8') : '';
                run.raw = output;
                const state = run.status === 'cancelling' ? 'cancelled' : 'completed';
                finishCommandRun(run, state, receipt);
                release();
                if (!callerSettled) {
                    callerSettled = true;
                    const integrity = receipt.truncated ? 'truncated' : 'complete';
                    resolve(`[execution=${state}; output=${integrity}; errors=${receipt.errorCount}; terminatingError=${receipt.terminatingError}; nativeExit=${receipt.nativeExitCode ?? 'n/a'}; durationMs=${receipt.durationMs}]\n`
                        + (receipt.truncated ? '[输出超过容量限制，仅保留开头内容]\n' : '')
                        + output);
                }
            } catch (error) {
                // Never release an execution lease based on a broken/missing receipt.
                if (!callerSettled) {
                    callerSettled = true;
                    const broken = new Error(`底层采集失败，终端 ${terminal.id} 仍按未决占用处理：${error.message}。请中断或用 newSession:true 重建这个终端。`);
                    broken.code = 'CAPTURE_BROKEN';
                    reject(broken);
                }
            }
        };
        try {
            fs.writeFileSync(scriptPath, '\ufeff' + singleCommand, 'utf8');
            fs.writeFileSync(wrapperPath, '\ufeff' + buildCaptureWrapper({
                scriptPath, outputPath, receiptPath, runId
            }), 'utf8');
            timer = setInterval(poll, 100);
            if (!terminal.editor) throw new Error('PowerShell 行编辑器未就绪，未发送命令。');
            terminal.editor.submit(`& '${wrapperPath.replace(/'/g, "''")}'`).catch(error => {
                if (closed) return;
                if (error.code !== 'CAPTURE_BROKEN') {
                    finishCommandRun(run, 'spawn_error');
                    release();
                }
                callerSettled = true;
                reject(error);
            });
        } catch (error) {
            finishCommandRun(run, 'spawn_error');
            release();
            callerSettled = true;
            reject(error);
        }
    });
}


const INTERACTIVE_SEQUENCE_LIMITS = Object.freeze({
    maxSteps: 100,
    maxWaitMs: 60000,
    maxTotalWaitMs: 300000,
    maxTextLength: 100000,
    maxQueryLines: 2000,
    responseTimeoutMs: 5000
});

const TERMINAL_KEY_SEQUENCES = Object.freeze({
    enter: '\r',
    return: '\r',
    up: '\x1b[A',
    arrowup: '\x1b[A',
    down: '\x1b[B',
    arrowdown: '\x1b[B',
    right: '\x1b[C',
    arrowright: '\x1b[C',
    left: '\x1b[D',
    arrowleft: '\x1b[D',
    esc: '\x1b',
    escape: '\x1b',
    tab: '\t',
    backtab: '\x1b[Z',
    'shift+tab': '\x1b[Z',
    backspace: '\x7f',
    delete: '\x1b[3~',
    home: '\x1b[H',
    end: '\x1b[F',
    pageup: '\x1b[5~',
    pagedown: '\x1b[6~',
    space: ' ',
    'ctrl+c': '\x03',
    'ctrl+d': '\x04',
    'ctrl+z': '\x1a',
    'ctrl+l': '\x0c',
    'ctrl+a': '\x01',
    'ctrl+e': '\x05',
    'ctrl+u': '\x15',
    'ctrl+k': '\x0b',
    'ctrl+w': '\x17'
});

function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function parseWaitDuration(value) {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return Math.round(value);
    }

    const match = String(value).trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(ms|s)?$/);
    if (!match) {
        throw new Error(`无效 wait 时长 "${value}"；请使用 50ms、1s 或毫秒数字。`);
    }

    const milliseconds = Number(match[1]) * (match[2] === 's' ? 1000 : 1);
    return Math.round(milliseconds);
}

function parseTerminalKey(value) {
    const raw = String(value).trim().toLowerCase();
    const match = raw.match(/^(.+?)(?:\s*\*\s*(\d+))?$/);
    const keyName = match ? match[1].trim() : raw;
    const repeat = match && match[2] ? Number.parseInt(match[2], 10) : 1;
    const sequence = TERMINAL_KEY_SEQUENCES[keyName];

    if (!sequence) {
        throw new Error(`不支持的终端按键 "${value}"。`);
    }
    if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) {
        throw new Error(`按键重复次数必须在 1 到 10 之间："${value}"。`);
    }

    return { keyName, repeat, data: sequence.repeat(repeat) };
}

function parseInteractiveSequence(args) {
    const steps = [];

    for (const [key, value] of Object.entries(args)) {
        const match = key.match(/^(command|wait|key|paste|queryVisible)(\d+)$/i);
        if (!match) {
            continue;
        }

        const typeLookup = {
            command: 'command',
            wait: 'wait',
            key: 'key',
            paste: 'paste',
            queryvisible: 'queryVisible'
        };
        steps.push({
            key,
            type: typeLookup[match[1].toLowerCase()],
            index: Number.parseInt(match[2], 10),
            value
        });
    }

    if (steps.length === 0) {
        throw new Error('RunInteractiveSequence 至少需要一个带全局序号的步骤，例如 command1、wait2、key3、paste4、queryVisible5。');
    }
    if (steps.length > INTERACTIVE_SEQUENCE_LIMITS.maxSteps) {
        throw new Error(`交互序列最多允许 ${INTERACTIVE_SEQUENCE_LIMITS.maxSteps} 个步骤。`);
    }

    steps.sort((a, b) => a.index - b.index);
    const usedIndexes = new Set();
    let totalWaitMs = 0;

    for (const step of steps) {
        if (!Number.isInteger(step.index) || step.index < 1) {
            throw new Error(`步骤编号必须是从 1 开始的正整数：${step.key}。`);
        }
        if (usedIndexes.has(step.index)) {
            throw new Error(`步骤编号 ${step.index} 重复；不同类型步骤必须共用唯一的全局序号。`);
        }
        usedIndexes.add(step.index);

        if (step.type === 'wait') {
            step.durationMs = parseWaitDuration(step.value);
            if (step.durationMs < 0 || step.durationMs > INTERACTIVE_SEQUENCE_LIMITS.maxWaitMs) {
                throw new Error(`单个 wait 步骤必须在 0 到 ${INTERACTIVE_SEQUENCE_LIMITS.maxWaitMs}ms 之间。`);
            }
            totalWaitMs += step.durationMs;
        } else if (step.type === 'key') {
            step.keySpec = parseTerminalKey(step.value);
        } else if (step.type === 'queryVisible') {
            const parsedLines = Number.parseInt(step.value, 10);
            step.maxLines = Number.isInteger(parsedLines) && parsedLines > 0
                ? Math.min(parsedLines, INTERACTIVE_SEQUENCE_LIMITS.maxQueryLines)
                : null;
        } else {
            if (typeof step.value !== 'string' || !step.value.length) {
                throw new Error(`${step.key} 必须是非空字符串。`);
            }
            if (step.value.length > INTERACTIVE_SEQUENCE_LIMITS.maxTextLength) {
                throw new Error(`${step.key} 超过 ${INTERACTIVE_SEQUENCE_LIMITS.maxTextLength} 字符限制。`);
            }
        }
    }

    if (totalWaitMs > INTERACTIVE_SEQUENCE_LIMITS.maxTotalWaitMs) {
        throw new Error(`序列累计等待不能超过 ${INTERACTIVE_SEQUENCE_LIMITS.maxTotalWaitMs}ms。`);
    }
    if (steps.every(step => step.type === 'wait')) {
        throw new Error('交互序列不能只包含 wait；请至少加入 command、key、paste 或 queryVisible 步骤。');
    }

    return steps;
}

function requestVisibleText(maxLines = null) {
    return new Promise((resolve, reject) => {
        if (!guiWindow || guiWindow.isDestroyed() || !guiReady) {
            reject(new Error('PowerShell GUI 尚未就绪，无法查询可见文本。'));
            return;
        }

        const requestId = crypto.randomUUID();
        const timeout = setTimeout(() => {
            visibleTextResolvers.delete(requestId);
            reject(new Error('查询终端文本超时'));
        }, INTERACTIVE_SEQUENCE_LIMITS.responseTimeoutMs);

        visibleTextResolvers.set(requestId, (text) => {
            clearTimeout(timeout);
            resolve(text);
        });
        guiWindow.webContents.send('query-visible-text', { requestId, maxLines });
    });
}

function requestTerminalPaste(text, terminalId) {
    return new Promise((resolve, reject) => {
        if (!guiWindow || guiWindow.isDestroyed() || !guiReady) {
            reject(new Error('PowerShell GUI 尚未就绪，无法执行 xterm 粘贴。'));
            return;
        }

        const requestId = crypto.randomUUID();
        const timeout = setTimeout(() => {
            terminalPasteResolvers.delete(requestId);
            reject(new Error('xterm 粘贴请求超时'));
        }, INTERACTIVE_SEQUENCE_LIMITS.responseTimeoutMs);

        const version = windowViewVersion;
        const sender = guiWindow.webContents;
        terminalPasteResolvers.set(requestId, payload => {
            clearTimeout(timeout);
            if (guiWindow?.webContents !== sender || payload.id !== terminalId || payload.version !== version
                || windowTerminalId !== terminalId || windowViewVersion !== version) {
                reject(new Error('粘贴失败，目标窗口已切换。'));
                return;
            }
            resolve(payload.data);
        });
        sender.send('terminal-paste-request', { requestId, text });
    });
}

function terminalTarget(args) {
    const target = args.terminalTarget ?? 'sidebar';
    if (!['sidebar', 'window'].includes(target)) throw new Error('terminalTarget 必须为 sidebar 或 window。');
    return target;
}

function requestSidebar(action, params = {}) {
    return require('../../../modules/ipc/terminalHandlers').requestTerminalView(action, params);
}

// 切换器只需要短用途。回退不展示路径、任意参数或整条脚本。
let terminalUseOrder = 0;
function terminalPurpose(script) {
    const [tool, verb] = String(script || '').trim().split(/\s+/, 2);
    if (/^(npm|pnpm|yarn|cargo|dotnet)$/i.test(tool) && /^(test|build|start|run|install|check)$/i.test(verb)) {
        return tool + ' ' + verb;
    }
    return /^(?!t\d+$)[a-z][a-z0-9_.-]{0,19}$/i.test(tool) ? tool : '执行命令';
}

// 只避让独立窗口当前显示的终端，不能靠上次调用的参数判断。
function isWindowTerminal(terminal) {
    return terminal.id === windowTerminalId && !!guiWindow && !guiWindow.isDestroyed();
}

function recordTerminalUse(terminal, args, executionContext, script) {
    const caller = executionContext?.vcpContext?.callerContext;
    const valid = id => typeof id === 'string' && /^[\w-]+$/.test(id);
    const groupId = valid(caller?.groupId) ? caller.groupId : null;
    const known = valid(caller?.topicId) && (groupId || valid(caller?.agentId));
    const same = known && terminal.activity?.topicId === caller.topicId && terminal.activity.groupId === groupId
        && (groupId || terminal.activity.agentId === caller.agentId);
    // 同一话题续用时保留最近的明确用途，池位转给别的话题时从头命名。
    const label = typeof args.terminalLabel === 'string' && !/[\r\n]/.test(args.terminalLabel)
        ? args.terminalLabel.trim() : '';
    if (!same) terminal.explicitLabel = null;
    if (/^(?!t\d+$)[\p{L}\p{N}][\p{L}\p{N} ._+-]{0,11}$/iu.test(label)) terminal.explicitLabel = label;
    const activity = {
        agentId: known && valid(caller.agentId) ? caller.agentId : null,
        groupId,
        topicId: known ? caller.topicId : null,
        label: terminal.kind === 'user' ? '终端'
            : terminal.explicitLabel || (!script && same ? terminal.activity.label : terminalPurpose(script)),
        useOrder: ++terminalUseOrder,
    };
    terminal.activity = activity;
    getPool().notifyActivity(terminal);
    return { ...activity, inWindow: isWindowTerminal(terminal) };
}

async function prepareTerminalView(target, required = false, terminal = null, activity = null) {
    if (target === 'window') {
        ensureGuiWindow();
        showTerminalInWindow(terminal);
        await waitForGuiReady();
    } else {
        const opening = requestSidebar('open', { terminalId: terminal ? terminal.id : USER_TERMINAL_ID, activity });
        if (required) await opening;
        else opening.catch(error => console.warn('[PowerShellExecutor] Sidebar unavailable:', error.message));
    }
}

async function queryTarget(target, terminal, maxLines) {
    if (target === 'window') {
        showTerminalInWindow(terminal);
        return requestVisibleText(maxLines);
    }
    return requestSidebar('query', { terminalId: terminal.id, maxLines });
}

// EndInteractive 后即使复用同一 PTY，也不能续写旧交互的按键或粘贴。
function interactivePty(terminal, session) {
    checkHandoff(terminal);
    if (!session.pty || terminal.pty !== session.pty || terminal.removed || terminal.lease
        || !terminal.interactive || terminal.interaction !== session.interaction) {
        throw new Error(`终端 ${terminal.id} 的交互已结束或被替换，输入未发送。`);
    }
    return session.pty;
}

async function pasteTarget(target, terminal, text, session, submit = false) {
    interactivePty(terminal, session);
    let data;
    if (target === 'window') {
        showTerminalInWindow(terminal);
        data = await requestTerminalPaste(text, terminal.id);
    } else {
        data = await requestSidebar('paste', { terminalId: terminal.id, text });
    }
    // xterm Clipboard.prepareTextForTerminal 仅归一化换行，再按模式选用 bracketed paste。
    const plain = text.replace(/\r?\n/g, '\r');
    if (data !== plain && data !== `\x1b[200~${plain}\x1b[201~`) {
        throw new Error('粘贴失败，终端回传内容与请求不符。');
    }
    // 同次写入，不能在粘贴和提交之间切到另一项任务。
    interactivePty(terminal, session).write(submit ? data + '\r' : data);
}

// --- 终端编号 ---
function requestedTerminalId(args) {
    const value = args && args.terminalId;
    if (value === undefined || value === null || value === '') return null;
    const id = String(value).trim();
    if (!/^(user|t\d+)$/.test(id)) {
        throw new Error(`terminalId "${id}" 无效：编号由系统生成（如 t3），用户终端是 user。`);
    }
    return id;
}

const TERMINAL_STATE_LABELS = {
    idle: '空闲', busy: '执行中', background: '后台任务', interactive: '交互程序', broken: '回执异常', held: '等待输入结束',
};

function describeTerminals() {
    const pool = getPool();
    const items = pool.list().map(terminal => {
        const info = pool.snapshot(terminal);
        const label = TERMINAL_STATE_LABELS[info.state];
        return `${terminal.id}（${label}${terminal.lastCommand ? `，最近：${terminal.lastCommand}` : ''}）`;
    });
    return items.length ? `现有终端：${items.join('；')}。` : '现在没有终端。';
}

/**
 * 交互类后续操作（按键、粘贴、屏幕查询、中断、结束交互）要找的终端：带了编号就用它；
 * 没带时，只有一个交互中的 Agent 终端就是它，只有一个 Agent 终端也是它，否则要求带编号，不去猜。
 */
function resolveFollowUpTerminal(args, purpose) {
    const pool = getPool();
    const id = requestedTerminalId(args);
    if (id) {
        const terminal = findTerminal(id);
        if (!terminal) throw new Error(`终端 ${id} 不存在（可能已空闲回收）。${describeTerminals()}`);
        return terminal;
    }
    const agents = pool.list().filter(terminal => terminal.kind === 'agent');
    const interactive = agents.filter(terminal => terminal.interactive);
    if (interactive.length === 1) return interactive[0];
    if (agents.length === 1) return agents[0];
    if (agents.length === 0) {
        throw new Error(`${purpose}找不到 Agent 终端：还没有 Agent 开过终端。要操作用户自己的终端请传 terminalId: user。`);
    }
    throw new Error(`${purpose}需要 terminalId：现在有 ${agents.length} 个 Agent 终端。${describeTerminals()}`);
}

/**
 * InterruptPowerShell 没带编号时：调用方一般正卡在一次同步的 ExecutePowerShell 里，还不知道终端编号。
 * 只有一个 Agent 终端有同步等待中的命令，就中断它；否则照交互类的规则找，不去猜。
 */
function resolveInterruptTarget(args) {
    if (!requestedTerminalId(args)) {
        const blocked = getPool().list().filter(terminal => terminal.kind === 'agent'
            && terminal.currentJob && terminal.currentJob.waiter);
        if (blocked.length === 1) return blocked[0];
    }
    return resolveFollowUpTerminal(args, 'InterruptPowerShell ');
}

/** StartInteractive / RunInteractiveSequence 没带编号时：从池里拿一个空闲终端，标成交互中（不再分给别的调用） */
async function claimInteractiveTerminal(args) {
    const id = requestedTerminalId(args);
    if (id) {
        const terminal = findTerminal(id);
        if (!terminal) throw new Error(`终端 ${id} 不存在（可能已空闲回收）。${describeTerminals()}`);
        return { terminal, previousMode: terminal.interactive, interaction: terminal.interaction };
    }
    const pool = getPool();
    const lease = await pool.acquire({ owner: 'interactive' });
    if (lease.released) throw new Error(`终端 ${lease.terminal.id} 在分配期间已退出或被替换。`);
    pool.setInteractive(lease.terminal, true);
    // 在归还租约前记住本次占用，避免异步操作期间交互对象被替换。
    const interaction = lease.terminal.interaction;
    lease.release();
    return { terminal: lease.terminal, previousMode: false, interaction };
}

async function ensureInteractiveTerminal(terminal, newSession = false, target = 'sidebar', claim = null) {
    const pool = getPool();
    if (terminal.removed || (claim && terminal.interaction !== claim.interaction)) {
        throw new Error(`终端 ${terminal.id} 的交互已结束或被替换，输入未发送。`);
    }
    const previousMode = claim ? claim.previousMode : terminal.interactive;
    // 交互标志可能比前台程序活得久，方向键也会换掉手写的行。
    checkHandoff(terminal);
    if ((terminal.lease && !terminal.broken) || terminal.queue.length > 0 || (terminal.broken && !newSession)) {
        throw new Error(`终端 ${terminal.id} 被同步、后台或未决命令占用，不能投递交互输入。`);
    }
    if (newSession === true && terminal.broken) pool.resetTerminal(terminal);
    pool.setInteractive(terminal, true);
    if (newSession) terminal.interaction = {};
    const interaction = terminal.interaction;
    try {
        const activity = claim && recordTerminalUse(terminal, claim.args, claim.context, claim.script);
        await prepareTerminalView(target, true, terminal, activity);
        if (terminal.interaction !== interaction || !terminal.interactive || terminal.removed || terminal.lease) {
            throw new Error(`终端 ${terminal.id} 的交互已结束或被替换。`);
        }
        if (newSession) checkHandoff(terminal);
        if (newSession === true || !terminal.pty || terminal.startupFailed) {
            createNewPtySession(terminal);
        }
        const session = { pty: terminal.pty, interaction };
        await waitForPtyReady(terminal);
        interactivePty(terminal, session);
        return session;
    } catch (error) {
        if (terminal.interaction === interaction && !terminal.removed) pool.setInteractive(terminal, previousMode);
        throw error;
    }
}

async function sendSingleInteractiveKey(args) {
    if (typeof args.key !== 'string' || !args.key.trim()) {
        throw new Error('SendInteractiveKey 需要 key 参数，例如 enter、up、esc 或 ctrl+c*2。');
    }

    const keySpec = parseTerminalKey(args.key);
    const terminal = resolveFollowUpTerminal(args, 'SendInteractiveKey ');
    const session = await ensureInteractiveTerminal(terminal, args.newSession === true, terminalTarget(args));
    interactivePty(terminal, session).write(keySpec.data);

    return {
        content: [{
            type: 'text',
            text: `Interactive key sent to terminal ${terminal.id}: ${keySpec.keyName}${keySpec.repeat > 1 ? ` x${keySpec.repeat}` : ''}.`
        }]
    };
}

async function pasteSingleInteractiveText(args) {
    if (typeof args.text !== 'string' || !args.text.length) {
        throw new Error('PasteInteractiveText 需要非空 text 参数。');
    }
    if (args.text.length > INTERACTIVE_SEQUENCE_LIMITS.maxTextLength) {
        throw new Error(`text 超过 ${INTERACTIVE_SEQUENCE_LIMITS.maxTextLength} 字符限制。`);
    }

    const target = terminalTarget(args);
    const terminal = resolveFollowUpTerminal(args, 'PasteInteractiveText ');
    const session = await ensureInteractiveTerminal(terminal, args.newSession === true, target);
    await pasteTarget(target, terminal, args.text, session, args.submit === true);

    return {
        content: [{
            type: 'text',
            text: `Interactive text pasted to terminal ${terminal.id} (${args.text.length} characters)${args.submit === true ? ' and Enter was sent' : ''}.`
        }]
    };
}

async function runInteractiveSequence(args, executionContext = {}) {
    const steps = parseInteractiveSequence(args);

    for (const step of steps.filter(item => item.type === 'command')) {
        const securityResult = await intelligentSecurityCheckAsync(
            step.value,
            defaultConfig.forbiddenCommands,
            defaultConfig.authRequiredCommands
        );
        if (securityResult.isForbidden) {
            throw new Error(`步骤 ${step.index} 执行被阻止：${securityResult.reason}`);
        }
        if (securityResult.needsAuth) {
            throw new Error(`步骤 ${step.index} 需要授权，RunInteractiveSequence 不支持在 TUI 序列中弹出授权确认：${securityResult.reason}`);
        }
    }

    const target = terminalTarget(args);
    const claim = await claimInteractiveTerminal(args);
    const { terminal } = claim;
    Object.assign(claim, { args, context: executionContext, script: steps.find(step => step.type === 'command')?.value });
    let session;
    try {
        session = await ensureInteractiveTerminal(terminal, args.newSession === true, target, claim);
        return await runSequenceSteps(steps, terminal, target, session);
    } catch (error) {
        // 不带编号时终端是这次才分到的，调用方还不知道编号：报错里给出来，好让它 EndInteractive 或接着用
        throw new Error(`[终端 ${terminal.id}] ${error.message}`
            + (terminal.interactive && terminal.interaction === session?.interaction
                ? `（终端 ${terminal.id} 仍标为交互中；不用了就 EndInteractive，terminalId: ${terminal.id}）` : ''));
    }
}

async function launchInEditor(terminal, session, command) {
    interactivePty(terminal, session);
    if (!terminal.editor) throw new Error('行编辑器尚未就绪，未启动交互程序。');
    await terminal.editor.submit(command);
    if (terminal.pty !== session.pty || terminal.interaction !== session.interaction) {
        throw new Error('交互已结束或被替换，请核对终端。');
    }
}

async function runSequenceSteps(steps, terminal, target, session) {
    const queryResults = [];

    for (const step of steps) {
        const targetPtyProcess = interactivePty(terminal, session);

        switch (step.type) {
            case 'command':
                await launchInEditor(terminal, session, step.value);
                break;
            case 'wait':
                await delay(step.durationMs);
                break;
            case 'key':
                targetPtyProcess.write(step.keySpec.data);
                break;
            case 'paste':
                await pasteTarget(target, terminal, step.value, session);
                break;
            case 'queryVisible': {
                const text = await queryTarget(target, terminal, step.maxLines);
                queryResults.push({ index: step.index, maxLines: step.maxLines, text });
                break;
            }
            default:
                throw new Error(`未知交互步骤类型：${step.type}`);
        }
    }

    const header = `终端 ${terminal.id}（后续按键、粘贴、查询传 terminalId: ${terminal.id}）`;
    if (queryResults.length === 0) {
        return {
            content: [{
                type: 'text',
                text: `${header}\nInteractive sequence completed (${steps.length} steps). No queryVisible step was requested.`
            }]
        };
    }

    const output = queryResults.map(result => {
        const lineLabel = result.maxLines ? `, max ${result.maxLines} lines` : '';
        return `---[queryVisible step ${result.index}${lineLabel}]---\n${result.text}`;
    }).join('\n\n');

    return { content: [{ type: 'text', text: `${header}\n\`\`\`\n${output}\n\`\`\`` }] };
}

// --- 一次 ExecutePowerShell 调用 = 一个 job ---
// job 拿着终端的执行租约，逐条跑 powershell、powershell1…；跑完（或会话重建）才还租约。
// 调用方同步等它；超过同步等待时长、调用方要求 isLongRunning，或被 InterruptPowerShell 解除等待时，job 转为后台任务继续跑。
let jobSequence = 0;

function commandPreview(commandEntries) {
    const text = redactSecrets(commandEntries.map(entry => entry.value).join('; ')).replace(/\s+/g, ' ').trim();
    return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

function formatJobOutput(job) {
    const outputs = job.outputs;
    let finalOutput = '';
    if (job.finalReturnMode === 'full') {
        finalOutput = outputs.length > 0 ? outputs[outputs.length - 1].output : '';
    } else if (outputs.length === 1) {
        finalOutput = outputs[0].output;
    } else {
        finalOutput = outputs.map(res => `---[Output for: ${res.command}]---\n${res.output}`).join('\n\n');
    }
    return finalOutput.replace(/\r\n/g, '\n').replace(/\r/g, '');
}

/** 正在跑的 job 到目前为止的输出：已完成的命令加上当前命令的采集文件 */
function liveJobOutput(job) {
    const parts = job.outputs.map(res => `---[Output for: ${res.command}]---\n${res.output}`);
    if (job.currentRun && !job.outputs.some(res => res.runId === job.currentRun.id)) {
        const live = getCommandRun(job.currentRun.id, { maxChars: 64 * 1024 });
        if (live && typeof live.output === 'string') {
            parts.push(`---[Running: ${live.command}]---\n${live.output}`);
        }
    }
    return parts.join('\n\n').replace(/\r\n/g, '\n').replace(/\r/g, '');
}

function startJob(lease, commandEntries, finalReturnMode, args) {
    const terminal = lease.terminal;
    const job = {
        id: `job-${++jobSequence}`,
        terminal,
        lease,
        commandEntries,
        finalReturnMode,
        args,
        preview: commandPreview(commandEntries),
        outputs: [],
        currentRun: null,
        taskId: null,
        waiter: null,
        settled: false,
        cancelRequested: false,
        stopRequested: false, // 中断或取消后，这次调用剩下的命令不再执行
        startedAt: Date.now(),
    };
    terminal.currentJob = job;
    terminal.lastCommand = job.preview;
    job.done = (async () => {
        try {
            await waitForPtyReady(terminal);
            // 就绪后再次检查交互模式
            if (terminal.interactive) {
                throw new Error(`终端 ${terminal.id} 在等待就绪期间被交互式程序占用。`);
            }
            for (const entry of commandEntries) {
                if (job.stopRequested) {
                    const skipped = commandEntries.length - job.outputs.length;
                    throw new Error(`已中断，剩下的 ${skipped} 条命令没有执行。`);
                }
                const command = entry.value;
                const currentReturnModeKey = `returnMode${entry.index || ''}`;
                const currentReturnMode = args[currentReturnModeKey] || finalReturnMode;
                const output = await executeSingleCommandInPty(terminal, command, {
                    onRun: run => { job.currentRun = run; }
                });
                job.outputs.push({ command, output, returnMode: currentReturnMode, runId: job.currentRun && job.currentRun.id });
            }
            return formatJobOutput(job);
        } catch (error) {
            if (error && error.code === 'CAPTURE_BROKEN') {
                job.broken = true;
                getPool().setBroken(terminal, true);
            }
            throw error;
        } finally {
            if (terminal.currentJob === job) terminal.currentJob = null;
            // 回执损坏的终端继续按占用处理，等 newSession 或会话退出时由终端池解除
            if (!job.broken) lease.release();
        }
    })();
    job.done.then(text => settleJob(job, null, text), error => settleJob(job, error, null));
    return job;
}

function settleJob(job, error, text) {
    job.settled = true;
    job.error = error;
    job.text = text;
    if (job.killTimer) clearTimeout(job.killTimer);
    if (job.taskId) recordTaskResult(job);
}

function recordTaskResult(job) {
    const store = getBackgroundStore();
    let status = 'completed';
    if (job.cancelRequested || job.stopRequested) status = 'cancelled';
    else if (job.error) status = 'failed';
    const body = job.error
        ? `${liveJobOutput(job)}${job.outputs.length ? '\n\n' : ''}[错误] ${job.error.message}`
        : job.text;
    store.update(job.taskId, {
        status,
        receipts: job.outputs.map(res => (res.output.match(/^\[execution=[^\]]*\]/) || [''])[0]).filter(Boolean),
        note: job.broken ? `回执异常，终端 ${job.terminal.id} 仍按占用处理；用 newSession:true 重建它。` : '',
    });
    store.setOutput(job.taskId, redactSecrets(body || ''));
    backgroundJobs.delete(job.taskId);
}

/** job 转为后台任务：登记 taskId，终端继续被它占着，排在这个终端后面的调用退回 */
function backgroundize(job, mode) {
    if (job.taskId) return job.taskId;
    const store = getBackgroundStore();
    const task = store.create({ terminalId: job.terminal.id, command: job.preview, mode, startedAt: job.startedAt });
    job.taskId = task.taskId;
    backgroundJobs.set(task.taskId, job);
    if (job.currentRun && job.currentRun.status === 'running') finishCommandRun(job.currentRun, 'running_detached');
    if (job.settled) {
        recordTaskResult(job);
    } else if (mode !== 'interrupted') {
        // 中断时命令马上收尾，排在这个终端后面的调用照常等；超时或 isLongRunning 才把它们退回
        getPool().markBackground(job.lease, `终端 ${job.terminal.id} 的命令已转为后台任务 ${task.taskId}，`
            + '排在它后面的调用已退回（别的终端不受影响）。不带 terminalId 重新调用会用另一个终端。');
    }
    return task.taskId;
}

function terminalHeader(terminal) {
    return `终端 ${terminal.id}（续用这个终端、保留目录和环境变量时传 terminalId: ${terminal.id}）`;
}

function detachedResult(job, mode) {
    const terminal = job.terminal;
    const reason = {
        'long-running': '按 isLongRunning 立即返回，命令在终端里继续运行。',
        timeout: `同步等待超过 ${Math.round(defaultConfig.syncWaitMs / 1000)} 秒，命令仍在终端里运行，没有被终止。`,
    }[mode] || '';
    const sofar = liveJobOutput(job);
    return {
        [Symbol.for('vcp.audit.outcome')]: mode === 'timeout' ? 'backgrounded_on_sync_timeout' : 'backgrounded_explicit',
        content: [{
            type: 'text',
            text: `命令已转为后台任务 ${job.taskId}（终端 ${terminal.id}）。${reason}\n`
                + `查看进度和结果：QueryBackgroundTask，taskId: ${job.taskId}；取消：CancelBackgroundTask。`
                + `任务结束前终端 ${terminal.id} 被它占着，其他命令不带 terminalId 调用会分到别的终端。`
                + (sofar.trim() ? `\n已有输出：\n\`\`\`powershell\n${sofar.slice(-4000)}\n\`\`\`` : '')
        }]
    };
}

function awaitJobResult(job) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            if (!job.waiter) return;
            job.waiter = null;
            backgroundize(job, 'timeout');
            resolve(detachedResult(job, 'timeout'));
        }, defaultConfig.syncWaitMs);
        job.waiter = {
            reject(error) {
                clearTimeout(timer);
                job.waiter = null;
                reject(error);
            }
        };
        job.done.then(text => {
            if (!job.waiter) return;
            clearTimeout(timer);
            job.waiter = null;
            resolve({ content: [{ type: 'text', text: `${terminalHeader(job.terminal)}\n\`\`\`powershell\n${text}\n\`\`\`` }] });
        }, error => {
            if (!job.waiter) return;
            clearTimeout(timer);
            job.waiter = null;
            reject(new Error(redactSecrets(`[终端 ${job.terminal.id}] ${error.message}`)));
        });
    });
}

/** 中断一个终端：只对它发 Ctrl+C，这次调用剩下的命令不再执行；排队的调用和别的终端不受影响。同步等待中的调用被解除，命令转后台等回执收尾 */
function interruptTerminal(terminalId = USER_TERMINAL_ID) {
    const terminal = findTerminal(terminalId);
    if (!terminal || !terminal.pty) return { interrupted: false, terminalId };
    const job = terminal.currentJob;
    if (job) job.stopRequested = true;
    else if (terminal.lease) terminal.lease.stopRequested = true;
    if (terminal.activeAbort) {
        if (terminal.activeAbort() === 'cancelled') {
            getPool().touch(terminal);
            return { interrupted: true, cancelled: true, terminalId: terminal.id };
        }
    } else if (!job && !terminal.lease) writeTerminalInput(terminal, '\x03');
    else terminal.pty.write('\x03');
    if (job && job.waiter) {
        const taskId = backgroundize(job, 'interrupted');
        job.waiter.reject(new Error(`命令已收到 interrupt 请求；已向终端 ${terminal.id} 发送 Ctrl+C，等待底层回执确认收尾`
            + `（后台任务 ${taskId}，可用 QueryBackgroundTask 查看）。`));
    }
    getPool().touch(terminal);
    return { interrupted: true, terminalId: terminal.id, taskId: job ? job.taskId : null };
}

function formatDuration(ms) {
    const seconds = Math.max(0, Math.round(ms / 1000));
    return seconds < 120 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
}

function describeTask(task) {
    const end = task.endedAt || Date.now();
    const label = { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消', lost: '已丢失' }[task.status]
        || task.status;
    return `${task.taskId} · ${label} · 终端 ${task.terminalId} · ${formatDuration(end - task.startedAt)} · ${task.command}`;
}

function queryBackgroundTask(args) {
    const store = getBackgroundStore();
    const task = store.get(String(args.taskId || '').trim());
    if (!task) throw new Error(`后台任务 ${args.taskId || ''} 不存在（可能超过保留期已清理）。用 ListBackgroundTasks 查看现有任务。`);
    const requested = Number.parseInt(args.tailChars, 10);
    const tailChars = Number.isInteger(requested) && requested > 0 ? Math.min(requested, 64 * 1024) : 4000;
    const job = backgroundJobs.get(task.taskId);
    const output = job && !job.settled ? redactSecrets(liveJobOutput(job)) : task.output;
    const tail = output.length > tailChars ? `[只显示最后 ${tailChars} 字符]\n${output.slice(-tailChars)}` : output;
    return {
        content: [{
            type: 'text',
            text: `${describeTask(task)}${task.note ? `\n${task.note}` : ''}\n\`\`\`powershell\n${tail}\n\`\`\``
        }]
    };
}

function listBackgroundTasks() {
    const tasks = getBackgroundStore().list();
    const text = tasks.length ? tasks.map(describeTask).join('\n') : '没有后台任务。';
    return { content: [{ type: 'text', text }] };
}

function cancelBackgroundTask(args) {
    const store = getBackgroundStore();
    const task = store.get(String(args.taskId || '').trim());
    if (!task) throw new Error(`后台任务 ${args.taskId || ''} 不存在。`);
    if (store.isFinal(task)) {
        return { content: [{ type: 'text', text: `后台任务已经结束：${describeTask(task)}` }] };
    }
    const job = backgroundJobs.get(task.taskId);
    if (!job) {
        store.update(task.taskId, { status: 'lost', note: '找不到运行中的命令（终端已关闭）。' });
        return { content: [{ type: 'text', text: `后台任务 ${task.taskId} 的终端已经不在，记为已丢失。` }] };
    }
    job.cancelRequested = true;
    job.stopRequested = true;
    const terminal = job.terminal;
    if (terminal.activeAbort) {
        if (terminal.activeAbort() === 'cancelled') {
            return { content: [{ type: 'text', text: '后台任务尚未启动，已取消投递。' }] };
        }
    } else if (terminal.pty) terminal.pty.write('\x03');
    // 先 Ctrl+C；宽限期内没有回执就重建这个终端（相当于 KILL），别的终端不受影响
    job.killTimer = setTimeout(() => {
        if (job.settled || terminal.removed) return;
        createNewPtySession(terminal);
        resetShellOccupancy(terminal);
    }, CANCEL_GRACE_MS);
    job.killTimer.unref?.();
    return {
        content: [{
            type: 'text',
            text: `已向终端 ${terminal.id} 发送 Ctrl+C 取消后台任务 ${task.taskId}；${CANCEL_GRACE_MS / 1000} 秒内没有结束就重建这个终端`
                + '（它的目录和环境变量会丢失）。稍后用 QueryBackgroundTask 确认结果。'
        }]
    };
}

function listTerminals() {
    const pool = getPool();
    const labels = TERMINAL_STATE_LABELS;
    const lines = pool.list().map(terminal => {
        const info = pool.snapshot(terminal);
        const job = terminal.currentJob;
        const parts = [
            `${terminal.id}${terminal.kind === 'user' ? '（用户终端，不自动分配）' : ''}`,
            labels[info.state],
            terminal.pty ? `PID ${terminal.pty.pid}` : '未启动',
            `空闲 ${formatDuration(Date.now() - terminal.lastActivityAt)}`,
        ];
        if (info.queued) parts.push(`排队 ${info.queued}`);
        if (terminal.manualInputPending) parts.push('等待行编辑器确认空行');
        if (job && job.taskId) parts.push(`后台任务 ${job.taskId}`);
        if (terminal.lastCommand) parts.push(`最近：${terminal.lastCommand}`);
        return parts.join(' · ');
    });
    const config = pool.config;
    const summary = `Agent 终端上限 ${config.maxAgentTerminals}；空闲 ${formatDuration(config.idleReclaimMs)} 回收。`;
    return { content: [{ type: 'text', text: `${lines.length ? lines.join('\n') : '现在没有终端。'}\n${summary}` }] };
}

async function processToolCall(args, executionContext = {}) {
    assertNotQuitting();
    try {
        const rawResult = await processToolCallInternal(args, executionContext);
        refreshBeforeEgress();
        const clean = redactToolResult(rawResult);
        const outcome = Symbol.for('vcp.audit.outcome');
        if (rawResult?.[outcome]) clean[outcome] = rawResult[outcome];
        return clean;
    } catch (error) {
        if (error && typeof error.message === 'string') {
            refreshBeforeEgress();
            const scrubbed = redactSecrets(error.message);
            if (scrubbed !== error.message) {
                error.message = scrubbed;
            }
        }
        throw error;
    }
}

// --- 工作目录：workingDirectory 指定这次调用在哪个目录跑（之后终端留在那里） ---
function existingDirectory(dir) {
    try {
        return typeof dir === 'string' && path.isAbsolute(dir) && fs.statSync(dir).isDirectory();
    } catch (_error) {
        return false;
    }
}

function parseWorkingDirectory(args) {
    const value = args && args.workingDirectory;
    if (value === undefined || value === null || value === '') return null;
    const dir = String(value).trim();
    if (/[\r\n]/.test(dir) || !existingDirectory(dir)) {
        throw new Error(`workingDirectory 必须是已存在目录的绝对路径：${dir}`);
    }
    return dir;
}

/** PowerShell 把 ‘ ’ ‚ ‛ 也当单引号，一并转义 */
function setLocationCommand(dir) {
    return `Set-Location -LiteralPath '${dir.replace(/['\u2018-\u201B]/g, '$&$&')}'`;
}

async function processToolCallInternal(args, executionContext = {}) {
    const target = terminalTarget(args);
    const declaredCommands = new Set([
        'ExecutePowerShell',
        'StartInteractive',
        'SendInteractiveKey',
        'PasteInteractiveText',
        'RunInteractiveSequence',
        'QueryVisible',
        'InterruptPowerShell',
        'EndInteractive',
        // 终端池与后台任务
        'ListTerminals',
        'QueryBackgroundTask',
        'ListBackgroundTasks',
        'CancelBackgroundTask'
    ]);
    const declaredCommand = typeof args.command === 'string' && declaredCommands.has(args.command.trim())
        ? args.command.trim()
        : null;

    // 新清单格式使用 command 选择能力、powershell 传递脚本文本。
    // 同时保留旧 action + command 调用格式，避免已有提示词和调用方立即失效。
    const actionByDeclaredCommand = {
        ExecutePowerShell: 'execute',
        StartInteractive: 'startInteractive',
        SendInteractiveKey: 'interactiveKey',
        PasteInteractiveText: 'interactivePaste',
        RunInteractiveSequence: 'interactiveSequence',
        QueryVisible: 'queryVisible',
        InterruptPowerShell: 'interrupt',
        EndInteractive: 'endInteractive',
        ListTerminals: 'listTerminals',
        QueryBackgroundTask: 'queryBackgroundTask',
        ListBackgroundTasks: 'listBackgroundTasks',
        CancelBackgroundTask: 'cancelBackgroundTask'
    };
    const action = declaredCommand
        ? actionByDeclaredCommand[declaredCommand]
        : (typeof args.action === 'string' ? args.action.trim() : 'execute');

    if (action === 'listTerminals') return listTerminals();
    if (action === 'queryBackgroundTask') return queryBackgroundTask(args);
    if (action === 'listBackgroundTasks') return listBackgroundTasks();
    if (action === 'cancelBackgroundTask') return cancelBackgroundTask(args);

    if (action === 'interactiveKey') {
        return sendSingleInteractiveKey(args);
    }

    if (action === 'interactivePaste') {
        return pasteSingleInteractiveText(args);
    }

    if (action === 'interactiveSequence') {
        return runInteractiveSequence(args, executionContext);
    }

    if (action.startsWith('queryVisible')) {
        const terminal = resolveFollowUpTerminal(args, 'QueryVisible ');
        await prepareTerminalView(target, true, terminal);

        const legacyMatch = action.match(/^queryVisible(\d+)?$/);
        const requestedMaxLines = declaredCommand === 'QueryVisible' ? args.maxLines : (legacyMatch && legacyMatch[1]);
        const parsedMaxLines = requestedMaxLines === undefined || requestedMaxLines === null || requestedMaxLines === ''
            ? null
            : Number.parseInt(requestedMaxLines, 10);
        const maxLines = Number.isInteger(parsedMaxLines) && parsedMaxLines > 0
            ? Math.min(parsedMaxLines, INTERACTIVE_SEQUENCE_LIMITS.maxQueryLines)
            : null;
        const text = await queryTarget(target, terminal, maxLines);
        return { content: [{ type: 'text', text: `终端 ${terminal.id}\n\`\`\`\n${text}\n\`\`\`` }] };
    }

    if (action === 'endInteractive') {
        const terminal = resolveFollowUpTerminal(args, 'EndInteractive ');
        if (terminal.interactive) terminal.editor?.cancel();
        getPool().setInteractive(terminal, false);
        return { content: [{ type: 'text', text: `Interactive mode flag cleared for terminal ${terminal.id}. The existing PTY session was not terminated.` }] };
    }

    if (action === 'interrupt') {
        let terminal;
        try {
            terminal = resolveInterruptTarget(args);
        } catch (error) {
            if (getPool().list().some(item => item.kind === 'agent')) throw error;
            return { content: [{ type: 'text', text: 'No active PowerShell session to interrupt.' }] };
        }
        if (!terminal.pty) {
            return { content: [{ type: 'text', text: `终端 ${terminal.id} 没有运行中的 PowerShell 会话，无需中断。` }] };
        }
        // 只中断这一个终端；原来这里会级联清空全局排队队列
        const result = interruptTerminal(terminal.id);
        if (result.cancelled) {
            return { content: [{ type: 'text', text: '命令尚未启动，已取消投递。' }] };
        }
        const statusMessage = `🛑 **[中断请求已投递]** 已向终端 ${terminal.id} 发送 Ctrl+C；这是中断请求，不代表前台进程已退出。`
            + (result.taskId ? `\n正在等待的命令已转为后台任务 ${result.taskId}，可用 QueryBackgroundTask 确认收尾。` : '')
            + '\nℹ️ 其他终端和排队中的调用不受影响。';
        return { content: [{ type: 'text', text: statusMessage }] };
    }

    // --- 1. 解析和排序 PowerShell 脚本 ---
    // 新格式：powershell, powershell1, powershell2...
    // 旧格式：command, command1, command2...
    const scriptParameterPrefix = declaredCommand ? 'powershell' : 'command';
    const commandEntries = Object.entries(args)
        .filter(([key]) => key.startsWith(scriptParameterPrefix))
        .map(([key, value]) => {
            const match = key.match(new RegExp(`^${scriptParameterPrefix}(\\d*)$`));
            const index = match ? (match[1] === '' ? 0 : parseInt(match[1], 10)) : -1;
            return { key, value, index };
        })
        .filter(item => item.index !== -1 && typeof item.value === 'string' && item.value.trim())
        .sort((a, b) => a.index - b.index);

    // 新格式中的 args.command 是能力选择器，绝不能作为待执行脚本。
    if (declaredCommand) {
        commandEntries.forEach(entry => {
            entry.value = entry.value.trim();
        });
    }

    if (commandEntries.length === 0) {
        throw new Error(declaredCommand
            ? '未提供任何有效的 powershell 参数 (例如 powershell, powershell1, powershell2)。'
            : '未提供任何有效的 command 参数 (例如 command, command1, command2)。');
    }

    if (action !== 'execute' && action !== 'startInteractive') {
        throw new Error(`不支持的 action: ${action}`);
    }

    // --- 2. 智能安全预检查 ---
    let needsInteractiveAuth = false;
    for (const entry of commandEntries) {
        const securityResult = await intelligentSecurityCheckAsync(
            entry.value,
            defaultConfig.forbiddenCommands,
            defaultConfig.authRequiredCommands
        );

        if (securityResult.isForbidden) {
            throw new Error(`执行被阻止：${securityResult.reason}`);
        }

        if (securityResult.needsAuth) {
            needsInteractiveAuth = true;
            console.log('[PowerShellExecutor] 命令需要交互式授权');
        }
    }

    // --- 3. 初始化会话和参数 ---
    const lastCommandIndex = commandEntries[commandEntries.length - 1].index;
    const getArg = (key, defaultVal) => {
        const indexedKey = `${key}${lastCommandIndex || ''}`;
        return args[indexedKey] !== undefined ? args[indexedKey] : (args[key] !== undefined ? args[key] : defaultVal);
    };

    const requireAdmin = getArg('requireAdmin', false);
    const newSession = getArg('newSession', false) === true || getArg('newSession', false) === 'true';
    const finalReturnMode = getArg('returnMode', defaultConfig.returnMode);
    const terminalId = requestedTerminalId(args);
    const isLongRunning = args.isLongRunning === true || args.isLongRunning === 'true';

    // --- 4. 根据模式选择执行路径 ---

    // 路径 B: 普通敏感命令确认模式
    // 这里只做确认；确认通过后继续走路径 C，在终端的 PTY/xterm 会话中执行并连续显示输出。
    if (needsInteractiveAuth) {
        const combinedCommand = commandEntries.map(e => e.value).join('; ');
        const confirmed = await requestInteractiveConfirmation(combinedCommand);
        if (!confirmed) {
            return { content: [{ type: 'text', text: '用户取消了操作。' }] };
        }
    }

    // 路径 A: 提权模式

    if (requireAdmin) {
        if (commandEntries.length > 1) {
            throw new Error("提权模式 (requireAdmin: true) 不支持执行多个命令链。");
        }
        // 提权任务使用独立进程，不终止池内会话。
        const command = commandEntries[0].value;
        const fullCommand = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $env:PAGER = 'cat'; $env:GIT_PAGER = 'cat'; $env:GIT_TERMINAL_PROMPT = '0'; function global:more { param([string[]]$paths) if ($paths) { foreach ($file in $paths) { Get-Content $file } } else { $input } }; function global:help { Get-Help @args }; ${command}`;
        const output = await executeAdminCommand(fullCommand);
        if (output && typeof output === 'object' && Array.isArray(output.content)) {
            return output;
        }
        const cleanOutput = (typeof output === 'string' ? output : String(output || '')).replace(/\r\n/g, '\n').replace(/\r/g, '');
        return { content: [{ type: 'text', text: `\`\`\`powershell\n${cleanOutput}\n\`\`\`` }] };
    }

    // 路径 C: 标准非提权会话执行（在终端池里的一个终端上执行）
    const pool = getPool();

    if (action === 'startInteractive') {
        if (commandEntries.length > 1) {
            throw new Error('startInteractive 只支持单条 command。');
        }
        const workingDirectory = parseWorkingDirectory(args);
        const claim = await claimInteractiveTerminal(args);
        const { terminal } = claim;
        Object.assign(claim, { args, context: executionContext, script: commandEntries[0].value });
        if (terminalId && terminal.interactive && terminal.interaction === claim.interaction && !newSession) {
            throw new Error(`终端 ${terminal.id} 正被交互式程序占用，请先退出并调用 EndInteractive，或使用 newSession:true 重置它。`);
        }
        const session = await ensureInteractiveTerminal(terminal, newSession, target, claim);

        const command = commandEntries[0].value;
        terminal.lastCommand = commandPreview(commandEntries);
        // 启动程序本身也是 shell 命令。之后才是前台程序的原始按键。
        const launch = workingDirectory ? `${setLocationCommand(workingDirectory)}; ${command}` : command;
        try {
            await launchInEditor(terminal, session, launch);
        } catch (error) {
            if (terminal.interaction === session.interaction) pool.setInteractive(terminal, false);
            throw error;
        }
        return { content: [{ type: 'text', text: `${terminalHeader(terminal)}\nInteractive session started: ${command}` }] };
    }

    if (terminalId) {
        const existing = pool.get(terminalId);
        if (existing && existing.interactive && !newSession) {
            throw new Error(`终端 ${terminalId} 正被交互式程序 (snow/codex/claude) 占用，请先退出并调用 EndInteractive，`
                + '或使用 newSession:true 重置它；不带 terminalId 调用会用另一个终端。');
        }
        // 被后台任务或损坏回执占着的终端，newSession 直接重建（中止那条命令），不排队
        if (existing && newSession && (existing.broken || (existing.lease && existing.lease.background))) {
            checkHandoff(existing);
            createNewPtySession(existing);
            resetShellOccupancy(existing);
        }
    }

    const workingDirectory = parseWorkingDirectory(args);
    const lease = await pool.acquire({
        terminalId, owner: 'execute', label: terminalPurpose(commandEntries[0].value),
    });
    const terminal = lease.terminal;
    try {
        if (lease.released) throw new Error('准备期间终端已被替换，命令未发送。');
        if (terminal.interactive) {
            if (!newSession) throw new Error(`终端 ${terminal.id} 正被交互式程序占用。`);
            pool.setInteractive(terminal, false);
        }
        if (!terminal.pty || terminal.startupFailed || newSession) {
            createNewPtySession(terminal);
        }
        checkHandoff(terminal);
        const activity = recordTerminalUse(terminal, args, executionContext, commandEntries[0].value);
        await prepareTerminalView(target, false, terminal, activity);
        if (lease.released) throw new Error('打开视图时终端已被替换，命令未发送。');
        if (lease.stopRequested) throw new Error('准备期间已中断，命令未发送。');
    } catch (error) {
        lease.release();
        throw error;
    }

    const job = startJob(lease, workingDirectory
        ? commandEntries.map((entry, i) => (i === 0 ? { ...entry, value: `${setLocationCommand(workingDirectory)}; ${entry.value}` } : entry))
        : commandEntries, finalReturnMode, args);
    if (isLongRunning) {
        backgroundize(job, 'long-running');
        return detachedResult(job, 'long-running');
    }
    return awaitJobResult(job);
}

/**
 * 清理插件资源，在主程序退出或插件重载时调用。
 */
function cleanup() {
    shutdownAstDaemon();
    console.log('[PowerShellExecutor] 正在清理资源...');

    // 1. 关闭并销毁 GUI 窗口
    if (guiWindow && !guiWindow.isDestroyed()) {
        try {
            // 移除 'closed' 监听器，以避免在程序化关闭时触发额外的 ptyProcess.kill()
            guiWindow.removeAllListeners('closed');
            guiWindow.close();
            console.log('[PowerShellExecutor] GUI 窗口已关闭。');
        } catch (e) {
            console.error('[PowerShellExecutor] 关闭 GUI 窗口时出错:', e);
        }
        guiWindow = null;
    }
    guiReady = false;
    if (resolveGuiReady) {
        resolveGuiReady();
        resolveGuiReady = null;
    }
    guiReadyPromise = Promise.resolve();
    visibleTextResolvers.clear();
    terminalPasteResolvers.clear();

    // 2. 终止所有终端（终端池逐个结束 PTY、放弃未完成的采集），后台任务记录落盘
    if (terminalPool) {
        terminalPool.dispose();
        terminalPool = null;
    }
    if (backgroundStore) {
        for (const job of backgroundJobs.values()) {
            if (job.killTimer) clearTimeout(job.killTimer);
        }
        backgroundJobs.clear();
        backgroundStore.flush();
    }
    windowTerminalId = USER_TERMINAL_ID;

    // 3. 终止所有跟踪的子进程
    if (childProcesses.size > 0) {
        console.log(`[PowerShellExecutor] 正在终止 ${childProcesses.size} 个子进程...`);
        for (const processToKill of childProcesses) {
            try {
                // ptyProcess 和 child_process 对象都有一个 .kill() 方法
                processToKill.kill();
                console.log(`[PowerShellExecutor] 进程 (PID: ${processToKill.pid}) 已终止。`);
            } catch (e) {
                console.error(`[PowerShellExecutor] 终止进程 (PID: ${processToKill.pid}) 时出错:`, e);
            }
        }
        childProcesses.clear();
    }

    // 4. 停止文件监视器
    if (settingsWatcher) {
        try {
            settingsWatcher.close();
            settingsWatcher = null;
            console.log('[PowerShellExecutor] Settings file watcher stopped.');
        } catch (e) {
            console.error('[PowerShellExecutor] Error stopping settings watcher:', e);
        }
    }
}

/** 终端新建、回收时通知（侧栏新标签页列表用），收到的是 { reason, terminalId }；订阅跨终端池重建保留 */
function subscribeTerminalPool(listener) {
    let off = getPool().subscribe(listener);
    const entry = { resubscribe: pool => { off = pool.subscribe(listener); } };
    poolSubscriptions.add(entry);
    return () => {
        poolSubscriptions.delete(entry);
        try { off(); } catch (_error) { /* 池已关闭 */ }
    };
}

/** 最近一次使用的定位只保存在本进程，绝不按上次启动的编号恢复。 */
function listTerminalStates() {
    const pool = getPool();
    return pool.list().map(terminal => ({
        ...pool.snapshot(terminal), ...terminal.activity, inWindow: isWindowTerminal(terminal),
        running: Boolean(terminal.pty),
    }));
}

// 导出主入口、GUI/清理函数，以及无 Electron 副作用的序列解析器供单元测试使用。
module.exports = {
    processToolCall,
    openGuiTerminal,
    attachMirror,
    // 后台读屏只取末屏回放，不启动或切换进程。
    getTerminalReplay: terminalId => readReplay(requireTerminal(terminalId)),
    listCommandRuns,
    getCommandRun,
    subscribeCommandRuns,
    // 仅供测试：跳过 GUI 窗口，直接在用户终端里跑一条短命令
    _runCommandForTest: async (command) => {
        const terminal = getPool().ensureUserTerminal();
        await waitForPtyReady(terminal);
        return executeSingleCommandInPty(terminal, command);
    },
    // 仅供测试：在终端池建立之前改池和后台任务的配置（同步等待时长、记录文件位置等）
    _configureForTest: (patch) => {
        if (terminalPool) throw new Error('terminal pool already started');
        Object.assign(defaultConfig, patch);
    },
    ensureMirrorSession,
    restartSession,
    getSessionState,
    writeSessionInput,
    writeDirectoryCommand,
    clearSessionScreen,
    resizeSession,
    interruptTerminal,
    listTerminalStates,
    subscribeTerminalPool,
    cleanup,
    parseInteractiveSequence,
    parseWaitDuration,
    parseTerminalKey
};
