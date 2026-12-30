'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const dotenv = require('dotenv');

function createPluginEnvReader(manager) {
    let cachedPath = '', cachedMtime = -1, cachedSize = -1, cachedEnv = null;
    return () => {
        const plugin = manager?.getPlugin?.('ProjectForge');
        if (!plugin) return {};
        if (plugin.basePath) {
            const primaryEnv = path.join(plugin.basePath, 'config.env');
            const fallbackEnv = path.join(plugin.basePath, 'config.env.example');
            const envFile = fs.existsSync(primaryEnv) ? primaryEnv : fallbackEnv;
            try {
                const stat = fs.statSync(envFile);
                if (envFile !== cachedPath || stat.mtimeMs !== cachedMtime || stat.size !== cachedSize || !cachedEnv) {
                    cachedEnv = dotenv.parse(fs.readFileSync(envFile, 'utf8'));
                    cachedPath = envFile;
                    cachedMtime = stat.mtimeMs;
                    cachedSize = stat.size;
                }
                return cachedEnv;
            } catch {
                cachedEnv = null;
            }
        }
        return plugin.pluginSpecificEnvConfig || {};
    };
}

module.exports = function mount(app, manager, workspaces, key) {
    const readPluginEnv = createPluginEnvReader(manager);
    const resolveValue = flag => {
        const raw = readPluginEnv()[flag];
        return (raw !== undefined && String(raw).trim() !== '') ? String(raw).trim() : process.env[flag];
    };
    app.post('/projectforge/mcp', async (req, res) => {
        const activeKey = typeof key === 'string' ? key.trim() : String(resolveValue('PROJECTFORGE_MCP_TOKEN') ?? '').trim();
        if (!activeKey || activeKey.length < 32) return res.sendStatus(404);
        if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || req.headers.authorization !== `Bearer ${activeKey}`) return res.sendStatus(403);
        try {
            const { name, args } = req.body || {};
            const { tools, validateArguments } = require('./Plugin/ProjectForge/mcpbridge/tools.cjs');
            const { searchTool, createSearcher } = require('./Plugin/ProjectForge/mcpbridge/search.cjs');
            const tool = [...tools, searchTool].find(t => t.name === name);
            if (!tool || ['Bash','EvalSymbol','PurgeProjects'].includes(tool.command) && String(resolveValue(`PROJECTFORGE_MCP_${tool.command.toUpperCase()}`) ?? '').toLowerCase() !== 'true') throw new Error('Unknown or disabled MCP command');
            const { maid, valet, agent, ...params } = args || {};
            const names = [maid,valet,agent].filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());
            if (new Set(names).size !== 1) throw new Error('需要唯一署名 maid / valet / agent');
            validateArguments(tool, params);
            if (tool === searchTool) {
                const search = createSearcher({ workspaces: workspaces.list(), activeWorkspaceId: workspaces.getActiveWorkspaceId() });
                const onClose = () => { if (!res.writableEnded) void search.close(); };
                res.on('close', onClose);
                try {
                    const out = await search.search(params);
                    if (!res.headersSent) return res.json(out);
                    return;
                } finally {
                    res.off('close', onClose);
                    await search.close();
                }
            }
            const controller = new AbortController();
            const onResClose = () => {
                if (!res.writableEnded && !controller.signal.aborted) {
                    controller.abort(new Error('MCP HTTP client disconnected'));
                }
            };
            res.on('close', onResClose);
            try {
                const result = await manager.processToolCall('ProjectForge', { ...params, maid: names[0], command: tool.command }, { mcp: true, requestId: randomUUID(), signal: controller.signal });
                if (!res.headersSent) res.json(result);
            } finally {
                res.off('close', onResClose);
            }
        } catch (err) {
            if (!res.headersSent) {
                const message = String(err?.message ?? err);
                const uncertain = /OUTCOME_UNKNOWN|CONNECTION_LOST|service closed|timed out|原生请求已发出/i.test(message);
                res.status(400).json({
                    error: message,
                    deterministic: Boolean(err?.capsuleId) || !uncertain,
                    ...(err?.capsuleId ? { capsuleId: err.capsuleId, draftRevision: err.draftRevision || 1 } : {}),
                });
            }
        }
    });
};