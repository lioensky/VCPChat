// 侧栏标签是全局单例。旧编号只用于找到对应的会话，不再充当标签编号。
export const USER_TERMINAL_ID = 'user';

export function normalizeTerminalId(value) {
    return typeof value === 'string' && /^t[1-9]\d*$/.test(value) ? value : USER_TERMINAL_ID;
}

export function terminalIdFromTab(tab) {
    return normalizeTerminalId(tab?.terminalId || String(tab?.id || '').replace(/^terminal:/, ''));
}

export function terminalTab() {
    return { id: 'terminal:main', kind: 'terminal', title: '终端', icon: 'terminal',
        closable: true, scopeMode: 'global' };
}
