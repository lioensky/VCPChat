'use strict';
const { randomUUID } = require('node:crypto');
module.exports = function mount(app, manager, workspaces, key = process.env.PROJECTFORGE_MCP_TOKEN) {
    if (!key || key.length < 32) return;
    app.post('/projectforge/mcp', async (req, res) => {
        if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || req.headers.authorization !== `Bearer ${key}`) return res.sendStatus(403);
        try {
            const { name, args } = req.body;
            const { tools, validateArguments } = require('./Plugin/ProjectForge/mcpbridge/tools.cjs');
            const { searchTool, createSearcher } = require('./Plugin/ProjectForge/mcpbridge/search.cjs');
            const tool = [...tools, searchTool].find(t => t.name === name);
            if (!tool || ['Bash','EvalSymbol','PurgeProjects'].includes(tool.command) && process.env[`PROJECTFORGE_MCP_${tool.command.toUpperCase()}`] !== 'true') throw new Error('Unknown or disabled MCP command');
            const { maid, valet, agent, ...params } = args;
            const names = [maid,valet,agent].filter(v => typeof v === 'string' && v.trim()).map(v => v.trim());
            if (new Set(names).size !== 1) throw new Error('需要唯一署名 maid / valet / agent');
            validateArguments(tool, params);
            if (tool === searchTool) {
                const search = createSearcher({ workspaces: workspaces.list(), activeWorkspaceId: workspaces.getActiveWorkspaceId() });
                try { return res.json(await search.search(params)); } finally { await search.close(); }
            }
            const result = await manager.processToolCall('ProjectForge', { ...params, maid: names[0], command: tool.command }, { mcp: true, requestId: randomUUID() });
            res.json(result);
        } catch (err) { if (!res.headersSent) res.status(400).json({ error: err.message }); }
    });
};