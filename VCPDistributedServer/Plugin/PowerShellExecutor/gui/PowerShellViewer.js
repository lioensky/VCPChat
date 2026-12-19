// PowerShellViewer.js

// --- 终端初始化 ---
const terminalContainer = document.getElementById('terminal-container');
const commandInput = document.getElementById('command-input');
const sendButton = document.getElementById('send-button');
const contextMenu = document.getElementById('terminal-context-menu');

// 创建 FitAddon 实例
const fitAddon = new FitAddon.FitAddon();

// 创建一个函数来获取CSS变量值
function getCssVariable(variable) {
    return getComputedStyle(document.body).getPropertyValue(variable).trim();
}

const term = new Terminal({
    cursorBlink: true,
    fontSize: 14,
    // Nerd Font first: oh-my-posh and similar prompt themes emit glyphs from
    // Nerd Font blocks (e.g. U+E0B0 powerline separators). Fall back through
    // Cascadia Code / Consolas / monospace when no NF font is installed.
    fontFamily: '"Maple Mono Normal NF CN", "Cascadia Code", Consolas, "Courier New", monospace',
    theme: {},
    allowTransparency: true,
    windowsMode: true,
    // 禁用内置的复制行为，我们将通过Electron API手动处理
    copyOnSelect: false 
});

// 将 FitAddon 加载到终端实例中
term.loadAddon(fitAddon);

// 将终端挂载到 HTML 容器中
term.open(terminalContainer);

// --- 功能函数 ---

let fitTimer = null;
// 独立窗口会换终端，手动输入始终带上正在显示的编号。
let displayedTerminalId = 'user';
// 切换期间停用执行，按终端保留草稿，只在主进程确认投递后清空。
let displayedVersion = null;
let pendingResets = 0;
let sending = false;
const drafts = new Map();
const inputStatus = document.getElementById('input-status');
let statusTimer;

function updateControls() {
    const disabled = pendingResets > 0 || displayedVersion === null || sending;
    commandInput.disabled = disabled;
    sendButton.disabled = disabled;
}

function reportRejected(id, interrupt) {
    inputStatus.textContent = `终端 ${id} 的${interrupt ? '中断请求' : '输入'}未发送，请检查当前终端。`;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { inputStatus.textContent = ''; }, 8000);
}

function sendInput(data, protocol = false) {
    if (pendingResets || displayedVersion === null) {
        if (!protocol) reportRejected(displayedTerminalId, data === '\x03');
        return;
    }
    window.electronAPI.send('powershell-input', data, displayedTerminalId, displayedVersion, protocol);
}
updateControls();

function fitTerminal() {
    try {
        fitAddon.fit();
        // 在调整前端后，立即将新的尺寸发送到后端
        if (window.electronAPI) {
            window.electronAPI.send('powershell-resize', { cols: term.cols, rows: term.rows });
        }
    } catch (e) {
        console.error("Failed to fit terminal:", e);
    }
}

function scheduleFitTerminal(delay = 100) {
    if (fitTimer) {
        clearTimeout(fitTimer);
    }

    fitTimer = setTimeout(() => {
        fitTimer = null;
        fitTerminal();
    }, delay);
}

function sendCommand() {
    if (sendButton.disabled) return;
    const command = commandInput.value;
    if (command.trim() && window.electronAPI) {
        // 真实 PTY 会自行回显输入；前端本地 echo 会导致重复字符和 TUI 状态错位。
        sending = true;
        updateControls();
        window.electronAPI.send('powershell-command', command, displayedTerminalId, displayedVersion);
    }
}

function copySelection() {
    const selection = term.getSelection();
    if (selection && window.electronAPI) {
        window.electronAPI.send('copy-to-clipboard', selection);
        return true;
    }
    return false;
}

async function pasteFromClipboard() {
    if (!window.electronAPI || typeof window.electronAPI.invoke !== 'function') {
        return;
    }

    try {
        const target = displayedTerminalId;
        const version = displayedVersion;
        const text = await window.electronAPI.invoke('read-from-clipboard');
        if (text && (target !== displayedTerminalId || version !== displayedVersion || pendingResets)) {
            reportRejected(target, false);
        } else if (text) {
            // 统一经过 xterm 的 paste 状态机，以支持 TUI 开启的 bracketed-paste 模式。
            term.paste(text);
            term.focus();
        }
    } catch (error) {
        console.error('Failed to paste from clipboard:', error);
    }
}

function clearTerminal() {
    term.clear();
    term.focus();
}

function selectAllTerminal() {
    term.selectAll();
    term.focus();
}

function interruptCommand() {
    if (window.electronAPI) {
        sendInput('\x03');
        term.focus();
    }
}

function extractVisibleText(maxLines) {
    const buffer = term.buffer.active;
    const lines = [];
    const totalLines = buffer.length;
    const startLine = maxLines ? Math.max(0, totalLines - maxLines) : 0;
    
    for (let i = startLine; i < totalLines; i++) {
        const line = buffer.getLine(i);
        if (line) {
            lines.push(line.translateToString(true));
        }
    }
    return lines.join('\n').trim();
}

function hideContextMenu() {
    if (contextMenu) {
        contextMenu.hidden = true;
    }
}

function updateContextMenuState() {
    if (!contextMenu) {
        return;
    }

    const copyButton = contextMenu.querySelector('[data-action="copy"]');
    if (copyButton) {
        copyButton.disabled = !term.hasSelection();
    }
}

function showContextMenu(event) {
    if (!contextMenu) {
        return;
    }

    event.preventDefault();
    updateContextMenuState();

    contextMenu.hidden = false;
    const menuRect = contextMenu.getBoundingClientRect();
    const left = Math.min(event.clientX, window.innerWidth - menuRect.width - 8);
    const top = Math.min(event.clientY, window.innerHeight - menuRect.height - 8);

    contextMenu.style.left = `${Math.max(8, left)}px`;
    contextMenu.style.top = `${Math.max(8, top)}px`;
}

function handleContextMenuAction(action) {
    switch (action) {
        case 'copy':
            copySelection();
            break;
        case 'paste':
            pasteFromClipboard();
            break;
        case 'selectAll':
            selectAllTerminal();
            break;
        case 'clear':
            clearTerminal();
            break;
        case 'interrupt':
            interruptCommand();
            break;
        case 'refit':
            fitTerminal();
            term.focus();
            break;
        default:
            break;
    }

    hideContextMenu();
}

// --- IPC 与事件监听 ---

if (window.electronAPI) {
    // 和换屏在同一解析队列里更新，排队内容不进入终端缓冲。
    const inputQueue = document.getElementById('input-queue');
    window.electronAPI.on('powershell-queue', (id, version, text) => {
        term.write('', () => {
            if (displayedTerminalId === id && displayedVersion === version) inputQueue.textContent = text;
        });
    });
    window.electronAPI.on('powershell-input-rejected', reportRejected);
    window.electronAPI.on('powershell-command-result', (id, sent) => {
        sending = false;
        if (sent) {
            drafts.delete(id);
            if (displayedTerminalId === id) commandInput.value = '';
        } else {
            reportRejected(id, false);
        }
        updateControls();
        if (sent && !pendingResets && displayedTerminalId === id) term.focus();
    });
    // --- 查询可见文本 ---
    window.electronAPI.on('query-visible-text', (payload = {}) => {
        const { requestId = null, maxLines = null } = payload;
        // xterm 异步解析 write()；等已收到的输出画完再读，换终端后不会读到上一个终端的屏幕
        term.write('', () => {
            const text = extractVisibleText(maxLines);
            window.electronAPI.send('visible-text-response', { requestId, text });
        });
    });

    // --- AI 串行交互请求的 xterm 原生粘贴 ---
    // xterm.paste 同步触发 onData，收集编码结果交回原请求，不进入用户输入队列。
    let pasteChunks = null;
    window.electronAPI.on('terminal-paste-request', (payload = {}) => {
        const { requestId, text } = payload;
        if (!requestId || typeof text !== 'string') {
            return;
        }

        term.write('', () => {
            pasteChunks = [];
            try {
                term.paste(text);
            } finally {
                const data = pasteChunks.join('');
                pasteChunks = null;
                window.electronAPI.send('terminal-paste-complete', {
                    requestId, data, id: displayedTerminalId, version: displayedVersion,
                });
            }
        });
    });

    // --- 数据、清屏与主题 ---
    // 前端现在是一个纯粹的渲染器,所有状态和内容都由后端主导。
    // 在 xterm 的解析队列里标记回放边界。连续切换时前后的实时输出仍正常应答。
    let replaying = false;
    window.electronAPI.on('powershell-data', (data, options) => {
        if (!data) return;
        if (!options?.replay) return term.write(data);
        term.write('', () => { replaying = true; });
        term.write(data, () => { replaying = false; });
    });

    // 窗口换到终端池里的另一个终端：整个复位后再回放它的输出
    window.electronAPI.on('powershell-reset', (id, version) => {
        pendingResets++;
        updateControls();
        // 无边框窗口显示的是自绘标题，单改系统标题看不到编号。
        // 等旧输出解析完，用 CAN 取消未结束的控制序列，再复位屏幕。
        term.write('\x18', () => {
            hideContextMenu();
            if (commandInput.value) drafts.set(displayedTerminalId, commandInput.value);
            else drafts.delete(displayedTerminalId);
            displayedTerminalId = id;
            displayedVersion = version;
            inputQueue.textContent = '';
            commandInput.value = drafts.get(id) || '';
            document.getElementById('window-title-text').textContent = id === 'user'
                ? 'VCP PowerShell Terminal' : `终端 ${id} · VCP PowerShell`;
            term.reset();
            pendingResets--;
            updateControls();
        });
    });
    window.electronAPI.on('theme-init', ({ themeName }) => {
        // 恢复主程序使用的标准主题切换逻辑：
        // 当 themeName 为 'light' 时，添加 'light-theme' 类；否则，移除该类以应用默认的深色主题。
        document.body.classList.toggle('light-theme', themeName === 'light');

        // 延迟执行以确保CSS变量已应用
        setTimeout(() => {
            term.options.theme = {
                background: 'transparent',
                foreground: getCssVariable('--primary-text'),
                cursor: getCssVariable('--highlight-text'),
                selectionBackground: getCssVariable('--accent-bg'),
                black: getCssVariable('--tertiary-bg'),
                red: getCssVariable('--danger-color'),
                green: getCssVariable('--success-color'),
                yellow: getCssVariable('--quoted-text'),
                blue: getCssVariable('--button-bg'),
                magenta: getCssVariable('--highlight-text'),
                cyan: getCssVariable('--secondary-text'),
                white: getCssVariable('--primary-text'),
                brightBlack: getCssVariable('--secondary-text'),
                brightRed: getCssVariable('--danger-hover-bg'),
                brightGreen: getCssVariable('--success-color'),
                brightYellow: getCssVariable('--quoted-text'),
                brightBlue: getCssVariable('--button-hover-bg'),
                brightMagenta: getCssVariable('--highlight-text'),
                brightCyan: getCssVariable('--secondary-text'),
                brightWhite: getCssVariable('--primary-text')
            };
            term.refresh(0, term.rows - 1);
        }, 100);
    });

    // --- 真实终端输入透传 ---
    // xterm 5.3 的 onUserInput 先于同次 onData，查询光标等协议应答没有该信号。
    let userInput = false;
    const inputSignal = term._core?.coreService?.onUserInput?.(() => { userInput = true; });
    term.onData((data) => {
        const protocol = Boolean(inputSignal) && !userInput;
        if (replaying && !userInput && !pasteChunks) return;
        userInput = false;
        if (pasteChunks) pasteChunks.push(data);
        else sendInput(data, protocol);
    });

    terminalContainer.addEventListener('mousedown', () => {
        term.focus();
    });

    // --- 右键菜单与快捷键 ---
    terminalContainer.addEventListener('contextmenu', showContextMenu);

    document.addEventListener('click', (event) => {
        if (contextMenu && !contextMenu.hidden && !contextMenu.contains(event.target)) {
            hideContextMenu();
        }
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            hideContextMenu();
        }
    });

    if (contextMenu) {
        contextMenu.addEventListener('click', (event) => {
            const menuItem = event.target.closest('.context-menu-item');
            if (!menuItem || menuItem.disabled) {
                return;
            }

            handleContextMenuAction(menuItem.dataset.action);
        });
    }

    term.attachCustomKeyEventHandler((arg) => {
        if (arg.type !== 'keydown') {
            return true;
        }

        if (arg.ctrlKey && arg.shiftKey && arg.code === 'KeyC') {
            copySelection();
            return false;
        }

        // Ctrl+V / Ctrl+Shift+V 不在这里手动读取剪贴板。
        // xterm 会通过隐藏 textarea 的原生 paste 事件接收内容，并由 term.onData
        // 转发给 PTY；若这里再调用 pasteFromClipboard，会把同一内容发送两遍。

        if (arg.ctrlKey && arg.code === 'KeyC') {
            if (term.hasSelection()) {
                copySelection();
                return false;
            }

            return true; // 无选区时保留终端原生 Ctrl+C 中断行为
        }

        if (arg.ctrlKey && arg.code === 'KeyL') {
            clearTerminal();
            return false;
        }

        return true;
    });

} else {
    console.error('Fatal Error: electronAPI not found.');
    term.writeln('Error: Could not connect to the backend.');
}

// --- 窗口与输入监听 ---
window.addEventListener('DOMContentLoaded', () => {
    fitTerminal();
    term.focus();
    if (window.electronAPI) {
        window.electronAPI.send('powershell-gui-ready');
    }

    // --- 自定义标题栏事件监听 ---
    const minimizeBtn = document.getElementById('minimize-btn');
    const maximizeBtn = document.getElementById('maximize-btn');
    const closeBtn = document.getElementById('close-btn');

    minimizeBtn.addEventListener('click', () => {
        if (window.electronAPI) window.electronAPI.minimizeWindow();
    });

    maximizeBtn.addEventListener('click', () => {
        if (window.electronAPI) window.electronAPI.maximizeWindow();
    });

    closeBtn.addEventListener('click', () => {
        if (window.electronAPI) window.electronAPI.closeWindow();
    });
});
window.addEventListener('resize', () => scheduleFitTerminal(100));
// PTY 尺寸由所有视图（本窗口与主窗口侧栏终端）共用；重新获得焦点时重新认领尺寸。
window.addEventListener('focus', () => scheduleFitTerminal(0));
if (sendButton && commandInput) {
    sendButton.addEventListener('click', sendCommand);
    commandInput.addEventListener('keydown', (event) => {
        // 当用户按下 Enter 键但没有同时按下 Shift 键时，发送命令
        if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault(); // 阻止默认的 Enter 行为（例如，在 textarea 中换行）
            sendCommand();
        }
        // Shift+Enter 的默认行为就是在 textarea 中换行，所以我们不需要为它编写特殊逻辑
    });
}
