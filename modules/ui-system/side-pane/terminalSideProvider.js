/**
 * modules/ui-system/side-pane/terminalSideProvider.js
 * VCPChat Universal Sub-screen - Terminal Provider
 *
 * A side pane view of VCPChat's own terminal (the PowerShellExecutor PTY session shared by the tray
 * "终端" window and the AI tool). Output is mirrored here through xterm; input and resizing go to the
 * same session. Workspaces are offered as "jump to directory" shortcuts.
 */

'use strict';

import { getHttpLinksForTerminalBufferLine } from './terminalLinks.js';
import { buildTerminalTheme } from './terminalTheme.js';
import { TERMINAL_COLOR_PRESETS, readTerminalAppearance, watchTerminalAppearance } from './terminalAppearance.js';
import { mountPromptLine, readPrompt } from './terminalPromptLine.js';
import { normalizePowerShellReadlineRedraw } from './terminalDataTransform.js';
import { createSidePaneRootScope } from './side-pane-occurrence.js';
import { mountTerminalPixelScroll } from './terminalPixelScroll.js';
import { USER_TERMINAL_ID, terminalIdFromTab, terminalTab } from './terminalTabIds.js';
import { createTerminalPanel } from './terminalPanel.js';

const REPLAY_SETTLE_MS = 1500; // 回放迟迟不来时也要改回视图自己的尺寸
const GO_OPTION_VALUE = '';
const XTERM_SCRIPT = 'vendor/xterm/xterm.js';
const XTERM_FIT_SCRIPT = 'vendor/xterm/xterm-addon-fit.js';
const XTERM_STYLE = 'vendor/xterm/xterm.css';
// 容器尺寸变化后多久重新排版：平时 30ms；拖侧栏分隔条期间等停下 300ms
const FIT_DEBOUNCE_MS = 30;
const FIT_WHILE_RESIZING_MS = 300;
// 连接建立前最多替用户攒这么多输入（敲键盘够用，大段粘贴不攒）
const PENDING_INPUT_LIMIT = 4096;
// 主进程一次最多收这么多字符（terminalHandlers MAX_WRITE_CHARS），再大的粘贴整段被拒；提示停留多久
const WRITE_LIMIT_CHARS = 1024 * 1024;
const WRITE_REJECTED_NOTICE_MS = 4000;
// 侧栏收起（width:0 + 内边距残余）或展开过渡首帧会算出 2 列极窄尺寸，低于安全下限的测量结果不下发给 PTY
const MIN_FIT_COLS = 20;
const MIN_FIT_ROWS = 2;

function loadScript(doc, src) {
    return new Promise((resolve, reject) => {
        const script = doc.createElement('script');
        script.src = new URL(src, doc.baseURI).href;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`无法加载 ${src}`));
        doc.head.appendChild(script);
    });
}

/**
 * Loads xterm + fit addon into the page once and returns their constructors.
 */
export async function loadXterm(doc) {
    const win = doc.defaultView;
    if (!win.Terminal) await loadScript(doc, XTERM_SCRIPT);
    if (!win.FitAddon) await loadScript(doc, XTERM_FIT_SCRIPT);
    if (!doc.querySelector('link[data-vcp-xterm-style]')) {
        const link = doc.createElement('link');
        link.rel = 'stylesheet';
        link.href = new URL(XTERM_STYLE, doc.baseURI).href;
        link.setAttribute('data-vcp-xterm-style', '');
        doc.head.appendChild(link);
    }
    return { Terminal: win.Terminal, FitAddon: win.FitAddon?.FitAddon };
}

// 休眠时终端画面（xterm 的宿主节点）先收进这里，会话和回滚记录不动；重新挂载时移回去
function stashFor(doc) {
    let stash = doc.querySelector('[data-side-terminal-stash]');
    if (!stash && doc.body) {
        stash = doc.createElement('div');
        stash.hidden = true;
        stash.setAttribute('data-side-terminal-stash', '');
        stash.setAttribute('aria-hidden', 'true');
        doc.body.appendChild(stash);
    }
    return stash;
}

/** 把终端画面从暂存处移到 parent；暂存处空了就一起拿掉 */
function placeScreen(screen, parent) {
    const previous = screen.parentElement;
    if (parent) parent.append(screen);
    else screen.remove();
    if (previous !== parent && previous?.hasAttribute?.('data-side-terminal-stash') && !previous.firstChild) previous.remove();
}

export function createTerminalSideProvider({
    document: doc = document,
    api = (typeof window !== 'undefined' ? window.electronAPI : null),
    sidePaneController = null,
    terminalPool = null,
    xtermLoader = loadXterm,
    onOpenUrl = null, // 点击终端里的 http(s) 链接：交给自带浏览器标签打开
    uiHelper = null
} = {}) {
    // 用应用自己的确认框（和其他标签一致）；原生 confirm 会弹系统模态框卡住整个窗口，只在没有应用确认框时退回
    const confirmAction = async (message, title, confirmText) => (typeof uiHelper?.showConfirmDialog === 'function'
        ? uiHelper.showConfirmDialog(message, title, confirmText, '取消', true)
        : doc.defaultView.confirm(message));
    const kind = 'terminal';
    // 现有画面和只读快照按同一规则取行。快照解析器不绑定输入或 PTY。
    function screenText(term, maxLines) {
        const buffer = term.buffer.active;
        const count = Number.isInteger(maxLines) && maxLines > 0 ? Math.min(maxLines, 2000) : buffer.length;
        const lines = [];
        for (let i = Math.max(0, buffer.length - count); i < buffer.length; i++) {
            lines.push(buffer.getLine(i)?.translateToString(true) || '');
        }
        return lines.join('\n').trim();
    }

    async function querySnapshot(terminalId, maxLines) {
        const res = await api.terminalCreate({ terminalId, snapshotOnly: true });
        if (!res?.success) throw new Error(res?.error || '终端读屏失败。');
        const { replay, cols, rows, windowsPty } = res.data;
        if (!replay) return '';
        const { Terminal } = await xtermLoader(doc);
        const term = new Terminal({ cols, rows, scrollback: 5000, windowsPty: windowsPty || undefined });
        try {
            await new Promise(resolve => term.write(normalizePowerShellReadlineRedraw(replay, !!windowsPty), resolve));
            return screenText(term, maxLines);
        } finally {
            term.dispose();
        }
    }

    // 标签打开期间的终端会话：xterm、对应终端的连接、输出订阅都在这里，视图休眠不动它们，关标签才释放
    const sessions = new WeakMap(); // occurrence -> session

    /**
     * @param {AbortSignal | null} signal 标签关掉时 abort；没有时（旧的两参数挂载）由视图的 dispose 一起释放
     */
    function createSession(xterm, signal, terminalId = USER_TERMINAL_ID, onInput, onRemoved, onDirectory) {
        const screen = doc.createElement('div');
        screen.className = 'side-terminal-screen';

        const session = {
            // 终端池里的哪个终端：user 是用户自己的，t1、t2… 是 Agent 开的
            terminalId,
            agent: terminalId !== USER_TERMINAL_ID,
            screen,
            term: null,
            fitAddon: null,
            sessionId: null,
            exited: false,
            disposed: false,
            generation: 0, // guards against a late create result after dispose / re-attach
            connectionOperation: null,
            workspaceId: GO_OPTION_VALUE,
            directoryOperation: false,
            status: { text: '连接中', state: 'pending', title: '' },
            view: null, // 当前挂着的视图：{ render() }
            dispose: null
        };

        // 外观（字体跟随代码字体、终端字号、配色、提示行）先用默认值建，读到设置后再改
        let appearance = readTerminalAppearance(null);
        session.appearance = appearance;
        const initialTheme = buildTerminalTheme(doc, screen, appearance.scheme);
        const term = new xterm.Terminal({
            // 光标不闪：xterm 的闪烁动画让侧栏里一个空闲终端每秒重算样式约 55 次（约 2.5% 单核），用 xterm 默认的不闪烁光标。
            cursorBlink: false,
            fontFamily: appearance.fontFamily,
            fontSize: appearance.fontSize,
            scrollback: 5000,
            allowProposedApi: false,
            theme: initialTheme,
            // OSC 8 超链接：不走 xterm 默认的 confirm + window.open（会在主窗口外开一个默认 session 的窗口），
            // 和普通链接一样只开 http(s)，交给侧栏浏览器
            linkHandler: {
                allowNonHttpProtocols: false,
                activate(event, text) {
                    event?.preventDefault?.();
                    if (!onOpenUrl || !/^https?:\/\//i.test(String(text || ''))) return;
                    onOpenUrl(text);
                }
            }
        });
        session.term = term;
        // 切换器独立于提示行开关。订阅跟随会话，休眠重挂时不重复注册。
        const directoryReader = onDirectory && term.onWriteParsed?.(() => {
            if (session.disposed || !term.buffer?.active) return;
            const cwd = readPrompt(term);
            if (cwd) onDirectory(cwd);
        });
        // 有选区时 Ctrl/Cmd+C 复制选区，不给当前 PTY 发 ^C（会打断正在跑的命令）；
        // 副屏自己的快捷键（Ctrl/Cmd+Alt+B、Ctrl+PageUp/PageDown）不写进 shell
        term.attachCustomKeyEventHandler?.((event) => {
            if (event.type !== 'keydown') return true;
            const mod = event.ctrlKey || event.metaKey;
            if (!mod) return true;
            const key = String(event.key || '').toLowerCase();
            if (key === 'c' && !event.altKey && !event.shiftKey && term.hasSelection?.()) {
                const text = term.getSelection();
                const clipboard = doc.defaultView?.navigator?.clipboard;
                clipboard?.writeText?.(text)?.catch?.(error => console.warn('[SideTerminal] Copy failed:', error));
                return false;
            }
            if (event.altKey && key === 'b') return false;
            if (event.ctrlKey && (event.key === 'PageUp' || event.key === 'PageDown')) return false;
            return true;
        });
        // 外框底色由 CSS 给出，xterm 从外框读取同一颜色，明暗主题切换时跟着换调色板。
        // 只有画面挂在侧栏里时 CSS 才算得出来（新建的节点和暂存区都读到回退色），所以挂上之后再算；
        // 收着的时候只记一笔，下次挂上时重算。颜色没变就不赋值：每次赋值 xterm 都整屏重绘
        // （拖动分隔条时 body 的 class 也会变）
        let appliedTheme = JSON.stringify(initialTheme);
        let themeStale = false;
        const applyTheme = () => {
            if (!term?.options) return;
            if (!screen.isConnected || screen.closest?.('[data-side-terminal-stash]')) { themeStale = true; return; }
            themeStale = false;
            // 固定配色时外框（内边距那一圈）也涂成同一底色；跟随主题时交回 CSS，再从 CSS 读
            const preset = TERMINAL_COLOR_PRESETS[appearance.scheme]?.colors;
            screen.style.backgroundColor = preset?.background || '';
            screen.style.color = preset?.foreground || '';
            const theme = buildTerminalTheme(doc, screen, appearance.scheme);
            const serialized = JSON.stringify(theme);
            if (serialized === appliedTheme) return;
            appliedTheme = serialized;
            term.options.theme = theme;
        };
        session.applyTheme = applyTheme;
        const ThemeObserver = doc.defaultView?.MutationObserver;
        const themeObserver = ThemeObserver && doc.body ? new ThemeObserver(applyTheme) : null;
        themeObserver?.observe(doc.body, { attributes: true, attributeFilter: ['class', 'data-vcp-theme'] });
        // 设置里改了外观：当场换。字体、字号变了格子大小跟着变，提示行开关会占掉一行高度，都要再排一次
        const stopWatchingAppearance = watchTerminalAppearance(doc.defaultView, api, (next) => {
            if (session.disposed || !term?.options) return;
            const previous = appearance;
            appearance = next;
            session.appearance = next;
            if (next.scheme !== previous.scheme) applyTheme();
            let relayout = next.promptLine !== previous.promptLine;
            if (term.options.fontFamily !== next.fontFamily || term.options.fontSize !== next.fontSize) {
                term.options.fontFamily = next.fontFamily;
                term.options.fontSize = next.fontSize;
                relayout = true;
            }
            session.view?.refreshPromptLine?.();
            if (relayout) session.fit?.();
        });
        if (xterm.FitAddon) {
            session.fitAddon = new xterm.FitAddon();
            term.loadAddon(session.fitAddon);
        }

        // 滚动条滑块与轨道拖拽放行：
        // xterm 的 SelectionService 在 .xterm 根节点监听了 mousedown，并对所有 button===0 调用 e.preventDefault()
        // 以便驱动自己的划词选区循环；但这会扼杀 Blink/Chromium 引擎的原生滚动条拖拽会话。
        // 在外层 screen 的捕获阶段拦截：若鼠标左键落在 .xterm-viewport 的滚动条槽区域内，直接 stopPropagation，
        // 阻止事件冒泡到 .xterm，完整放行原生滚动条拖拽与轨道跳页。
        const onScreenMouseDownCapture = (event) => {
            if (event.button !== 0) return;
            const viewport = screen.querySelector('.xterm-viewport');
            if (!viewport) return;
            const rect = viewport.getBoundingClientRect();
            if (event.clientX >= rect.left + viewport.clientWidth && event.clientX <= rect.right) {
                event.stopPropagation();
            }
        };
        screen.addEventListener('mousedown', onScreenMouseDownCapture, true);
        const setStatus = (text, state = 'pending', title = '') => {
            session.status = { text, state, title };
            session.view?.render();
        };
        session.setStatus = setStatus;

        const isScreenVisible = () => session.view?.isDisplayed?.() !== false
            && !screen.closest?.('#vcpSidePane:not(.active)');

        session.fit = () => {
            if (session.awaitingReplay) return false; // 回放画完之前不改尺寸，见 session.attach
            if (session.disposed || !session.fitAddon || !screen.offsetWidth || !screen.offsetHeight || !isScreenVisible()) return false;
            // 不持有尺寸的视图跟着 PTY 的真实尺寸画，不按自己的容器排
            if (session.ptySize && !hasFocus()) {
                followPtySize();
                return false;
            }
            try {
                if (typeof session.fitAddon.proposeDimensions === 'function') {
                    const dims = session.fitAddon.proposeDimensions();
                    if (!dims || !Number.isInteger(dims.cols) || !Number.isInteger(dims.rows)
                        || dims.cols < MIN_FIT_COLS || dims.rows < MIN_FIT_ROWS) {
                        return false;
                    }
                }
                session.fitAddon.fit();
                return Number.isInteger(term.cols) && Number.isInteger(term.rows)
                    && term.cols >= MIN_FIT_COLS && term.rows >= MIN_FIT_ROWS;
            } catch (_error) {
                // hidden or zero-size container
                return false;
            }
        };

        // 连接前的按键也要报告超限和投递失败。
        let pendingInput = '';
        // 超过上限的粘贴主进程会整段拒收，以前悄无声息；在状态栏说一声，过几秒恢复原来的状态
        const noticeRejectedWrite = () => {
            const previous = session.status;
            const notice = { text: '粘贴的内容超过 1MB，没有发送到终端', state: 'error', title: previous?.title || '' };
            session.status = notice;
            session.view?.render();
            setTimeout(() => {
                if (session.disposed || session.status !== notice) return;
                session.status = previous;
                session.view?.render();
            }, WRITE_REJECTED_NOTICE_MS);
        };
        // 只在 Agent 调用 xterm.paste 的同步期间收集编码后的输入。
        // 交回原请求，由执行器写进原进程；用户键入和手动粘贴仍走 terminalWrite。
        let pasteChunks = null;
        session.encodePaste = text => {
            pasteChunks = [];
            try {
                term.paste(text);
                return pasteChunks.join('');
            } finally {
                pasteChunks = null;
            }
        };
        // xterm 5.3 在键入和粘贴的 onData 前同步发 onUserInput，
        // 自动应答没有这个事件。旧版本若不提供该信号，保守地按人工输入处理。
        let userInput = false;
        const inputSignal = term._core?.coreService?.onUserInput?.(() => { userInput = true; });
        const sendInput = (data, protocol) => {
            Promise.resolve(api.terminalWrite?.(session.sessionId, data, protocol)).then(result => {
                if (result?.success === false) throw new Error(result.error || '终端输入失败');
            }).catch(error => {
                if (!session.exited && !session.disposed) setStatus(error.message, 'error');
            });
        };
        term.onData((data) => {
            const protocol = Boolean(inputSignal) && !userInput;
            // 回放里的光标等查询属于过去，不能把应答送给现在的进程。
            if (session.replaying && !userInput && !pasteChunks) return;
            userInput = false;
            if (pasteChunks) {
                pasteChunks.push(data);
                return;
            }
            if (session.exited || session.disposed) return;
            if (!protocol && data) onInput?.();
            if (data.length > WRITE_LIMIT_CHARS) noticeRejectedWrite();
            else if (session.sessionId) sendInput(data, protocol);
            else if (!protocol && session.connectionOperation) {
                if (pendingInput.length + data.length <= PENDING_INPUT_LIMIT) pendingInput += data;
                else setStatus('连接前暂存空间已满，本次输入未发送', 'error');
            }
        });
        session.flushPendingInput = () => {
            const data = pendingInput;
            pendingInput = '';
            if (data && session.sessionId) sendInput(data, false);
        };
        session.dropPendingInput = () => { pendingInput = ''; };
        // The PTY has a single size shared by every view of it (this tab and the terminal window), so a view
        // only pushes its size while it has focus, and claims it again whenever it gets focus.
        // session.ptySize is the PTY's real size, from create and from resize notices; a view that does not
        // hold the size draws at that size instead of its own fit.
        function hasFocus() { return screen.contains(doc.activeElement); }
        function followPtySize() {
            const size = session.ptySize;
            if (size && (term.cols !== size.cols || term.rows !== size.rows)) term.resize?.(size.cols, size.rows);
        }
        session.claimSize = () => {
            if (!session.sessionId || session.disposed || session.awaitingReplay) return;
            if (!session.view || !isScreenVisible()) return;
            if (!Number.isInteger(term.cols) || !Number.isInteger(term.rows)
                || term.cols < MIN_FIT_COLS || term.rows < MIN_FIT_ROWS) return;
            const size = session.ptySize;
            if (size && size.cols === term.cols && size.rows === term.rows) return;
            session.ptySize = { cols: term.cols, rows: term.rows };
            api.terminalResize?.(session.sessionId, term.cols, term.rows);
        };
        term.onResize(() => {
            if (hasFocus()) session.claimSize();
        });
        screen.addEventListener('focusin', () => {
            session.fit();
            session.claimSize();
        });

        const unsubscribeData = api.onTerminalData?.((payload) => {
            // 待发按键留在视图层，不能出现在读屏、回放或命令输出里。
            if (payload?.id === session.sessionId && typeof payload.inputQueue === 'string') {
                session.inputQueue = payload.inputQueue;
                session.view?.render();
                return;
            }
            if (payload?.id === session.sessionId && typeof payload.data === 'string') {
                const data = normalizePowerShellReadlineRedraw(payload.data, session.powershell);
                if (payload.replay) {
                    session.replaying = true;
                    term.write(data, () => {
                        session.replaying = false;
                        session.finishReplay?.();
                    });
                } else {
                    term.write(data, session.awaitingReplay ? session.finishReplay : undefined);
                }
            }
        });
        // 主进程起了新 PTY，重置这个终端的各个视图。
        const unsubscribeClear = api.onTerminalClear?.((payload) => {
            if (payload?.id !== session.sessionId) return;
            // 用 CAN 取消旧输出未结束的控制序列，再复位屏幕。只写给 xterm。
            term.write('\x18', () => {
                if (session.disposed) return;
                term.reset();
                onDirectory?.('');
                session.view?.promptLine?.reset();
            });
            session.workspaceId = GO_OPTION_VALUE;
            session.exited = false;
            setStatus('已连接终端', 'connected');
        });
        // 别的视图（终端窗口、另一个侧栏标签）改了 PTY 尺寸：没焦点就跟过去
        const unsubscribeResized = api.onTerminalResized?.((payload) => {
            if (payload?.id !== session.sessionId || !Number.isInteger(payload.cols) || !Number.isInteger(payload.rows)) return;
            session.ptySize = { cols: payload.cols, rows: payload.rows };
            if (!hasFocus()) followPtySize();
        });
        const unsubscribeExit = api.onTerminalExit?.((payload) => {
            if (payload?.id !== session.sessionId) return;
            session.exited = true;
            // 回收只移除对应会话，其他终端和外层标签继续使用。
            if (payload.removed) {
                session.removed = true;
                if (onRemoved) return onRemoved();
                term.write(`\r\n\x1b[2m[终端 ${session.terminalId} 已${payload.reason === 'idle' ? '空闲回收' : '关闭'}，可以关掉这个标签]\x1b[0m\r\n`);
                setStatus('终端已关闭', 'exited');
                return;
            }
            term.write(`\r\n\x1b[2m[进程已退出，代码 ${payload.exitCode ?? '?'}，点击右上角重启按钮重新启动]\x1b[0m\r\n`);
            setStatus('终端已退出', 'exited');
        });

        // One admitted create/restart at a time; transport rejection remains retryable.
        function runConnection(action) {
            if (session.disposed) return Promise.resolve();
            if (session.connectionOperation) return session.connectionOperation;
            session.connectionOperation = Promise.resolve().then(() => {
                if (!session.disposed) return action();
            }).catch(error => {
                session.dropPendingInput();
                if (session.disposed) return;
                const message = error?.message || String(error);
                setStatus(message, 'error');
                term.write(`\x1b[31m${message}\x1b[0m\r\n`);
            }).finally(() => { session.connectionOperation = null; });
            return session.connectionOperation;
        }

        // 挂到这个标签对应的终端，必要时启动会话。
        session.attach = () => runConnection(async () => {
            const myGeneration = ++session.generation;
            const fitted = session.fit();
            setStatus('连接中');
            // 在屏上打开且实测出有效展开尺寸时才带上自身尺寸，防止折叠态或过渡首帧内边距残余污染主进程默认尺寸
            const target = session.agent ? { terminalId: session.terminalId } : {};
            const res = await api.terminalCreate(fitted ? { cols: term.cols, rows: term.rows, ...target } : target);
            if (session.disposed || myGeneration !== session.generation) {
                if (res?.success) api.terminalKill?.(res.data.id);
                return;
            }
            if (!res?.success) {
                session.dropPendingInput();
                setStatus(res?.error || '终端启动失败', 'error');
                term.write(`\x1b[31m${res?.error || '终端启动失败'}\x1b[0m\r\n`);
                return;
            }
            session.sessionId = res.data.id;
            session.flushPendingInput();
            session.exited = false;
            if (res.data.windowsPty && typeof res.data.windowsPty === 'object') term.options.windowsPty = res.data.windowsPty;
            // Windows 使用 pwsh / powershell，其余平台使用 Shell 执行器。
            session.powershell = Boolean(res.data.windowsPty);
            session.inputQueue = res.data.inputQueue || '';
            setStatus('已连接终端', 'connected', session.agent
                ? `已连接 Agent 终端 ${session.terminalId}${res.data.pid ? ` · PID ${res.data.pid}` : ''}`
                : `已连接终端${res.data.pid ? ` · PID ${res.data.pid}` : ''}`);
            if (Number.isInteger(res.data.cols) && Number.isInteger(res.data.rows)) session.ptySize = { cols: res.data.cols, rows: res.data.rows };
            // 已有的输出是按 PTY 当时的尺寸排的（ConPTY 用绝对光标位置重绘整屏），
            // 按这个视图的尺寸画会留下大段空行、命令行错位。先按 PTY 的尺寸画完回放，再改成自己的尺寸，xterm 自己重排
            // 后台临时挂载时，即使尺寸相同，也得等首包回放到达并解析完括号粘贴模式。
            if (res.data.replayed) {
                let complete;
                session.awaitingReplay = new Promise(resolve => { complete = resolve; });
                if (session.ptySize) term.resize?.(session.ptySize.cols, session.ptySize.rows);
                const fallback = setTimeout(() => session.finishReplay(false), REPLAY_SETTLE_MS);
                session.finishReplay = (parsed = true) => {
                    clearTimeout(fallback);
                    if (!session.awaitingReplay) return;
                    session.awaitingReplay = null;
                    complete(parsed);
                    if (session.disposed || !session.view || session.view.isDisplayed?.() === false) return;
                    session.fit();
                    if (hasFocus()) session.claimSize();
                };
                return;
            }
            // 只有拿着焦点的视图改 PTY 尺寸；后台挂上的视图跟着 PTY 画（用户点进来时 focusin 再接管）
            if (hasFocus()) session.claimSize();
            else followPtySize();
        });

        session.restart = () => {
            if (session.disposed) return Promise.resolve();
            if (session.connectionOperation) return session.connectionOperation;
            // 确认框开着时再点重启：等同一个确认，不叠第二个框
            if (session.restartConfirm) return session.restartConfirm;
            // shell 已经退出时没有可中止的命令，直接重启，不再问
            if (session.removed) return Promise.resolve();
            if (session.sessionId && !session.exited) {
                const question = session.agent
                    ? `重新启动 Agent 终端 ${session.terminalId}？它正在运行的命令会中止，目录和环境变量回到初始状态。`
                    : '重新启动当前终端？正在运行的命令会中止，目录和环境变量会重置。';
                session.restartConfirm = confirmAction(question, '重启终端', '重启')
                    .then(confirmed => {
                        session.restartConfirm = null;
                        // 确认框开着时标签关了，或者别处已经开始重连
                        if (!confirmed || session.disposed || session.removed) return undefined;
                        return session.connectionOperation || restartNow();
                    }, error => { session.restartConfirm = null; console.error('[TerminalSideProvider] Restart confirm failed:', error); });
                return session.restartConfirm;
            }
            return restartNow();
        };
        const restartNow = () => {
            if (!session.sessionId) return session.attach();
            return runConnection(async () => {
                setStatus('重启中');
                const res = await api.terminalRestart(session.sessionId);
                if (session.disposed) return;
                if (!res?.success) {
                    setStatus(res?.error || '终端重启失败', 'error');
                    return;
                }
                session.exited = false;
                setStatus('已连接终端', 'connected');
                session.claimSize();
            });
        };

        session.dispose = () => {
            if (session.disposed) return;
            session.disposed = true;
            session.finishReplay?.(false);
            session.generation += 1;
            session.view = null;
            themeObserver?.disconnect();
            stopWatchingAppearance();
            unsubscribeData?.();
            unsubscribeClear?.();
            unsubscribeResized?.();
            unsubscribeExit?.();
            inputSignal?.dispose();
            directoryReader?.dispose();
            session.stopPixelScroll?.();
            // Only closes this view; the terminal session belongs to VCPChat's terminal.
            if (session.sessionId) api.terminalKill?.(session.sessionId);
            session.sessionId = null;
            try {
                term.dispose();
            } catch (_error) {
                // already disposed
            }
            placeScreen(screen, null);
        };
        signal?.addEventListener('abort', session.dispose, { once: true });

        return session;
    }

    const single = {
        kind,

        /**
         * Opens (or focuses) a terminal tab.
         * 不提供终端池的宿主仍使用单会话视图。
         */
        async openTerminalTab(options = {}) {
            if (!sidePaneController) return null;
            const { terminalId, ...rest } = options || {};
            return sidePaneController.openTab({ ...rest, ...terminalTab(), terminalId });
        },

        async mountTab(tab, viewElement, {
            scope: viewScope = null, occurrence = null, onInput, onRemoved, isDisplayed, onDirectory
        } = {}) {
            if (!viewElement) return null;
            viewElement.innerHTML = '';
            viewElement.classList.add('side-terminal-view');

            const container = doc.createElement('div');
            container.className = 'side-terminal-container';

            const toolbar = doc.createElement('div');
            toolbar.className = 'side-terminal-toolbar';

            const wsSelect = doc.createElement('select');
            wsSelect.className = 'side-terminal-ws-select';
            wsSelect.setAttribute('aria-label', '跳转到工作区目录');
            const goOption = doc.createElement('option');
            goOption.value = GO_OPTION_VALUE;
            goOption.textContent = '跳转到工作区';
            wsSelect.appendChild(goOption);

            const statusEl = doc.createElement('span');
            statusEl.className = 'side-terminal-status';
            statusEl.setAttribute('role', 'status');

            const restartBtn = doc.createElement('button');
            restartBtn.type = 'button';
            restartBtn.className = 'side-terminal-btn';
            restartBtn.dataset.action = 'restart';
            restartBtn.setAttribute('aria-label', '重新启动当前终端');
            restartBtn.innerHTML = '<span class="vcp-ui-icon" aria-hidden="true">refresh</span>';

            const clearBtn = doc.createElement('button');
            clearBtn.type = 'button';
            clearBtn.className = 'side-terminal-btn';
            clearBtn.dataset.action = 'clear';
            clearBtn.setAttribute('aria-label', '清屏');
            clearBtn.innerHTML = '<span class="vcp-ui-icon" aria-hidden="true">delete_sweep</span>';

            // 和浏览器 / Git 顶栏同一套胶囊：工作区下拉一个胶囊，清屏 + 重启合成一个胶囊
            const wsPill = doc.createElement('span');
            wsPill.className = 'side-terminal-select-pill';
            const chevron = doc.createElement('span');
            chevron.className = 'vcp-ui-icon side-terminal-select-chevron';
            chevron.setAttribute('aria-hidden', 'true');
            chevron.textContent = 'expand_more';
            // 已连接时用状态点，出错或过渡中在旁边显示文字。
            const statusDot = doc.createElement('span');
            statusDot.className = 'side-terminal-status-dot';
            statusDot.setAttribute('aria-hidden', 'true');
            wsPill.append(statusDot, wsSelect, chevron);

            const actions = doc.createElement('div');
            actions.className = 'side-terminal-actions';
            const divider = doc.createElement('span');
            divider.className = 'side-terminal-actions-divider';
            divider.setAttribute('aria-hidden', 'true');
            actions.append(clearBtn, divider, restartBtn);

            toolbar.append(wsPill, statusEl, actions);
            const inputQueue = doc.createElement('div');
            inputQueue.className = 'side-terminal-queue';
            container.append(toolbar, inputQueue);
            viewElement.appendChild(container);

            // state: connected | pending | exited | error
            const renderStatus = ({ text, state = 'pending', title = '' }) => {
                statusEl.textContent = state === 'connected' ? '' : text;
                statusEl.dataset.state = state;
                statusEl.classList.toggle('is-error', state === 'error');
                statusDot.dataset.state = state;
                wsSelect.setAttribute('aria-description', title || text);
            };

            if (typeof api?.terminalCreate !== 'function') {
                wsSelect.disabled = restartBtn.disabled = clearBtn.disabled = true;
                renderStatus({ text: '当前窗口不支持终端', state: 'error' });
                return { focus() {}, dispose() { viewElement.innerHTML = ''; } };
            }

            // Workspaces (shared with the Git tab / V工程) as "jump to directory" shortcuts
            let workspaces = [];
            try {
                const res = await api.gitListWorkspaces?.();
                workspaces = res?.data?.workspaces || [];
                for (const ws of workspaces) {
                    const opt = doc.createElement('option');
                    opt.value = ws.id;
                    opt.textContent = ws.alias || ws.path;
                    opt.setAttribute('aria-label', ws.alias ? `${ws.alias} · ${ws.path}` : ws.path);
                    wsSelect.appendChild(opt);
                }
            } catch (_error) {
                // no shortcuts
            }
            wsSelect.disabled = wsSelect.options.length <= 1;

            // 休眠后重新挂载：接回同一个会话，画面和回滚记录都还在
            let session = occurrence ? sessions.get(occurrence) : null;
            if (session?.disposed) session = null;
            const resumed = Boolean(session);
            if (!session) {
                let xterm;
                try {
                    xterm = await xtermLoader(doc);
                } catch (err) {
                    // 交给侧栏的出错页：带重试按钮，重试会重新加载 xterm，不用关掉标签再开
                    throw new Error(`终端组件加载失败：${err?.message || err}`, { cause: err });
                }
                if (occurrence?.signal?.aborted) return null;
                session = createSession(xterm, occurrence?.signal || null, terminalIdFromTab(tab), onInput, onRemoved, onDirectory);
                if (occurrence) sessions.set(occurrence, session);
            }
            const { term, screen } = session;
            placeScreen(screen, container);
            session.applyTheme();

            let viewReleased = false;
            // 这一次挂载的按钮监听、尺寸观察和防抖定时器都挂在视图 scope 下，休眠或关标签时一起拆；
            // 会话本身跟着 occurrence 走，不放进来
            const own = createSidePaneRootScope(viewScope, 'terminal');
            let cancelFit = null;
            const view = { isDisplayed, render: () => {
                renderStatus(session.status);
                inputQueue.textContent = session.inputQueue || '';
                wsSelect.value = session.workspaceId;
                // 单会话宿主没有切换器，回收后保留末屏并禁用操作。
                const offline = !session.sessionId || session.exited || session.status.state === 'pending';
                wsSelect.disabled = offline || session.directoryOperation || wsSelect.options.length <= 1;
                restartBtn.disabled = Boolean(session.removed);
                clearBtn.disabled = Boolean(session.removed);
            } };
            // 提示行属于这一次挂载：挂在画面上方，不进终端缓冲区；开关、配色和字体变了都在这里重画
            view.refreshPromptLine = () => {
                if (session.appearance?.promptLine) {
                    view.promptLine ??= mountPromptLine({ api, term, screen, workspaces, session });
                    view.promptLine.refresh();
                } else if (view.promptLine) {
                    view.promptLine.dispose();
                    view.promptLine = null;
                }
            };
            session.view = view;
            view.render();
            view.refreshPromptLine();

            if (!resumed) {
                term.open(screen);
                session.stopPixelScroll = mountTerminalPixelScroll(term);
                if (onOpenUrl && typeof term.registerLinkProvider === 'function') {
                    term.registerLinkProvider({
                        provideLinks(bufferLineNumber, callback) {
                            const links = getHttpLinksForTerminalBufferLine(term.buffer.active, bufferLineNumber, term.cols);
                            callback(links?.map(link => ({
                                ...link,
                                activate(event, text) {
                                    event?.preventDefault?.();
                                    onOpenUrl(text);
                                }
                            })));
                        }
                    });
                }
            }

            own.listen(wsSelect, 'change', async () => {
                const workspaceId = wsSelect.value;
                if (session.directoryOperation || !workspaceId || !session.sessionId) {
                    view.render();
                    return;
                }
                if (session.exited) {
                    session.setStatus('终端已退出，请先重新启动', 'error');
                    return;
                }
                const generation = session.generation;
                session.directoryOperation = true;
                wsSelect.disabled = true;
                try {
                    const res = await api.terminalChangeDirectory(session.sessionId, workspaceId);
                    if (session.disposed || session.exited || generation !== session.generation) return;
                    if (!res?.success) throw new Error(res?.error || '切换目录失败');
                    // 这里只表示最近一次已提交的跳转，不冒充 shell 的实时 cwd。
                    session.workspaceId = workspaceId;
                    session.setStatus('已连接终端', 'connected', `最近跳转目录：${res.data?.cwd || workspaceId}`);
                    if (own.active) term.focus();
                } catch (error) {
                    if (!session.disposed && !session.exited && generation === session.generation) {
                        session.setStatus(error?.message || String(error), 'error');
                    }
                } finally {
                    session.directoryOperation = false;
                    session.view?.render();
                }
            });
            own.listen(restartBtn, 'click', () => {
                // 先把焦点交给终端再重启：要确认时确认框接过焦点、关掉后还回终端。
                // 反过来的话终端会从确认框手里抢回焦点，按 Esc 关框时 Esc 也进了 shell，吃掉下一个字符
                term.focus();
                session.restart();
            });
            own.listen(clearBtn, 'click', () => {
                term.clear();
                // Windows 的 ConPTY 自己也记着整屏内容，改尺寸时会整屏重绘；只清 xterm 的话，
                // 下面 focus 拿回尺寸（侧栏宽度变过）引起的重绘会把旧内容原样画回来。先让 shell 也清掉，再 focus
                if (session.sessionId && !session.exited) void api.terminalClearScreen?.(session.sessionId);
                term.focus();
            });

            if (typeof doc.defaultView.ResizeObserver === 'function') {
                own.observe(new doc.defaultView.ResizeObserver(() => {
                    // 释放是异步逐条进行的，这期间画面挪进暂存区引起的尺寸变化不再排 fit
                    if (!own.active) return;
                    cancelFit?.();
                    // 拖侧栏分隔条时停顿超过 30ms 就会重排一次，持有尺寸时还会改当前 PTY 的尺寸（ConPTY 每次都重排历史行）；
                    // 拖动中等停下 300ms 再排
                    const resizing = doc.body?.classList.contains('vcp-sidebar-resizing');
                    cancelFit = own.timeout(session.fit, resizing ? FIT_WHILE_RESIZING_MS : FIT_DEBOUNCE_MS, 'fit-debounce');
                }), screen, undefined, 'screen-resize');
            }

            session.fit();
            if (!resumed) await session.attach();

            const releaseView = () => {
                if (viewReleased) return;
                viewReleased = true;
                void own.dispose('terminal-view-released');
                view.promptLine?.dispose();
                view.promptLine = null;
                if (session.view === view) session.view = null;
                if (!session.disposed && occurrence && !occurrence.signal?.aborted) {
                    stashFor(doc)?.appendChild(screen);
                } else {
                    session.dispose();
                }
                viewElement.innerHTML = '';
            };

            return {
                fit() {
                    session.fit();
                },
                focus() {
                    session.fit();
                    term?.focus();
                    session.claimSize();
                },
                async handleTerminalRequest(request) {
                    if (session.disposed || !session.sessionId) throw new Error('终端视图已关闭。');
                    if (request.action === 'open') return { id: session.sessionId };
                    if (session.awaitingReplay && !await session.awaitingReplay) {
                        throw new Error('终端回放未完成，请重试。');
                    }
                    // xterm.write 异步解析；空写回调是屏幕读取和粘贴前的解析屏障。
                    await new Promise(resolve => term.write('', resolve));
                    if (session.disposed) throw new Error('终端视图已关闭。');
                    if (request.action === 'query') return screenText(term, request.maxLines);
                    if (request.action === 'paste') {
                        if (typeof request.text !== 'string' || request.text.length > 100000) throw new Error('粘贴参数无效。');
                        if (session.exited) throw new Error('终端已退出。');
                        return session.encodePaste(request.text);
                    }
                    throw new Error('未知终端视图操作。');
                },
                getSessionId() {
                    return session.sessionId;
                },
                // 视图释放（休眠或关标签）：画面收进暂存区；标签关掉时 occurrence 的 signal 再把会话释放
                dispose: releaseView
            };
        }
    };
    return terminalPool ? createTerminalPanel({
        doc, controller: sidePaneController, pool: terminalPool, mountSession: single.mountTab, querySnapshot, uiHelper,
    }) : single;
}
