// 终端池里每个终端一个侧栏标签。用户终端（user）沿用原来的单例标签 id，
// Agent 终端（t1、t2…）各一个。标签条（tab-types/terminal.js、sidePaneWiring.js）和终端视图都从这里算 id，
// 这个文件不加载 xterm。

export const USER_TERMINAL_ID = 'user';
const USER_TAB_ID = 'terminal:main';
const AGENT_ID = /^t\d+$/;

export function normalizeTerminalId(value) {
    return typeof value === 'string' && AGENT_ID.test(value) ? value : USER_TERMINAL_ID;
}

export function terminalTabId(terminalId) {
    const id = normalizeTerminalId(terminalId);
    return id === USER_TERMINAL_ID ? USER_TAB_ID : `terminal:${id}`;
}

export function terminalIdFromTab(tab) {
    const tabId = String(tab?.id || '');
    return tabId.startsWith('terminal:') ? normalizeTerminalId(tabId.slice('terminal:'.length)) : USER_TERMINAL_ID;
}

export function terminalTabTitle(terminalId) {
    const id = normalizeTerminalId(terminalId);
    return id === USER_TERMINAL_ID ? '终端' : `终端 ${id}`;
}

/** openTab / restoreTabs 用的标签描述 */
export function terminalTab(terminalId) {
    return {
        id: terminalTabId(terminalId),
        kind: 'terminal',
        title: terminalTabTitle(terminalId),
        icon: 'terminal',
        closable: true,
        scopeMode: 'global'
    };
}
