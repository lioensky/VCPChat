// 请求体夹具里的工作区：主进程取材的测试（tests/chat-core-context-host.test.mjs）用它代替对真实目录的扫描。
// 工作区索引是运行态（对真实目录的扫描结果）。这里只给出已扫好的目录树，占位符的解析与排版仍走真实代码。
export function createWorkspaceIndex(workspaces = []) {
    const states = workspaces.map(item => ({ config: { id: item.id, alias: item.alias, path: item.path }, item }));
    const enabled = () => states.filter(state => state.item.enabled !== false);
    return {
        list: () => workspaces.map(({ id, alias, path: dir, enabled: on, status }) =>
            ({ id, alias, path: dir, enabled: on !== false, status: status || 'ready' })),
        getEnabled: enabled,
        findByName: name => enabled().find(state => state.config.alias === name) || null,
        renderTree: async id => {
            const state = enabled().find(entry => entry.config.id === id);
            return state ? { alias: state.item.alias, path: state.item.path, status: 'ready', ...state.item.tree } : null;
        },
    };
}
