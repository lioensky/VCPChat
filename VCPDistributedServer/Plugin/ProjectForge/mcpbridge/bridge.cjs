'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { tools, validateArguments } = require('./tools.cjs');
const { communication: { timeout: pluginTimeoutMs } } = require('../plugin-manifest.json');
const { searchTool } = require('./search.cjs');
const { DEFAULT_VCP_URL, topicTools, normalizeVcpUrl, createTopicClient } = require('./topic.cjs');

const INITIAL_FETCH = global.fetch;
const MAX_EXEC_TIMEOUT_MS = 1_800_000;

function postLoopbackMcp({ port, token, body, timeoutMs }) {
    if (typeof global.fetch === 'function' && global.fetch !== INITIAL_FETCH) {
        return global.fetch(`http://127.0.0.1:${port}/projectforge/mcp`, {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(timeoutMs),
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body,
        });
    }
    return new Promise((resolve, reject) => {
        const payload = Buffer.from(body, 'utf8');
        let settled = false;
        const finish = (fn, val) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            fn(val);
        };
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path: '/projectforge/mcp',
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Content-Length': payload.length,
                Authorization: `Bearer ${token}`,
            },
        }, res => {
            const chunks = [];
            res.on('data', chunk => chunks.push(chunk));
            res.on('end', () => {
                const textStr = Buffer.concat(chunks).toString('utf8');
                const status = res.statusCode || 500;
                finish(resolve, {
                    ok: status >= 200 && status < 300,
                    status,
                    text: async () => textStr,
                    json: async () => JSON.parse(textStr),
                });
            });
            res.on('error', err => finish(reject, err));
        });
        const timer = setTimeout(() => {
            const timeoutErr = Object.assign(new Error(`ProjectForge MCP request timed out after ${timeoutMs}ms`), {
                name: 'TimeoutError',
                code: 'TIMEOUT_ERR',
            });
            req.destroy(timeoutErr);
            finish(reject, timeoutErr);
        }, timeoutMs);
        timer.unref?.();
        req.on('error', err => finish(reject, err));
        req.end(payload);
    });
}

const INSTRUCTIONS = 'VChat must be online. Every pf_* call requires maid, valet or agent. Reuse central workspaces and projectId. Use relative paths, supply reason, never retry uncertain writes blindly. Read projectforge_development.';
const PROMPT_URI = 'projectforge://instructions';
const FAILURE_STATUSES = ['error', 'failed', 'conflict', 'rejected', 'unknown', 'planningRejected', 'syntaxRejected'];
const deterministicError = message => Object.assign(new Error(message), { deterministic: true });

function loadConfig(filename) {
    if (!path.isAbsolute(filename)) throw new Error('Absolute config path required');
    const raw = JSON.parse(fs.readFileSync(filename,'utf8').replace(/^\uFEFF/,''));
    const flags = ['enableEval','enableBash','enablePurge','enableTopic'];
    for (const k of Object.keys(raw)) {
        if (flags.includes(k) ? typeof raw[k] !== 'boolean' : !['port','vcpUrl','vcpToolKey','token'].includes(k)) throw new Error(`Unknown or invalid config field: ${k}`);
    }
    if (raw.token !== undefined && typeof raw.token !== 'string') throw new Error('Unknown or invalid config field: token');
    const cfgToken = typeof raw.token === 'string' ? raw.token.trim() : '';
    const token = cfgToken || process.env.PROJECTFORGE_MCP_TOKEN;
    if (!Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535 || !token || token.length < 32) throw new Error('Configure port and PROJECTFORGE_MCP_TOKEN (32+ chars)');
    return { ...raw, token, topicReadMode: 'http', vcpUrl: normalizeVcpUrl(raw.vcpUrl || DEFAULT_VCP_URL), vcpToolKey: raw.vcpToolKey || process.env.VCP_TOOL_KEY };
}

// OpenAI-style data URLs become native MCP blocks. Never fetch remote media URLs.
function convertResult(result) {
    if (!result || !Array.isArray(result.content)) throw new Error('Invalid ProjectForge content response');
    const content = result.content.map(part => {
        if (part.type === 'text') return { type: 'text', text: String(part.text ?? '') };
        if (part.type === 'image_url') {
            const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
            const match = /^data:([^;,]+);base64,([A-Za-z0-9+/=\r\n]*)$/.exec(url || '');
            if (!match) return { type: 'text', text: '[Media omitted: unsupported non-data URL; no network request was made.]' };
            const [, mimeType, data] = match;
            if (mimeType.startsWith('image/')) return { type: 'image', mimeType, data: data.replace(/\s/g, '') };
            if (mimeType.startsWith('audio/')) return { type: 'audio', mimeType, data: data.replace(/\s/g, '') };
            return { type: 'text', text: `[Media omitted: MCP/Zed inline ${mimeType} rendering is not supported. Use an external viewer.]` };
        }
        throw new Error(`Unsupported ProjectForge content type: ${part.type}`);
    });
    // Keep structured query results and execution evidence, not whole source/edit snapshots.
    const details = result.details || {};
    const { command, status } = details;
    const queryCommitFailed = command === 'Query'
        && details.intent === 'commit'
        && (Boolean(details.commitError) || FAILURE_STATUSES.includes(details.commit?.status));
    const failed = command === 'EvalSymbol'
        ? !['returned', 'passed', 'ambiguous'].includes(status)
        : command === 'Bash'
            ? details.ok !== true
            : command === 'Query'
                ? (FAILURE_STATUSES.includes(status) || queryCommitFailed)
                : FAILURE_STATUSES.includes(status);
    return {
        content,
        ...(['EvalSymbol', 'Query', 'Bash'].includes(command) ? { structuredContent: details } : {}),
        ...(result.isError === true || failed ? { isError: true } : {}),
    };
}

function createBridge(config) {
    const topics = config.enableTopic ? createTopicClient(config) : null;
    const flags = { EvalSymbol: 'enableEval', Bash: 'enableBash', PurgeProjects: 'enablePurge' };
    const properties = { ...searchTool.inputSchema.properties };
    for (const k of ['maid','agent','valet']) properties[k] = { type: 'string' };
    const catalog = [...tools, { ...searchTool, inputSchema: { ...searchTool.inputSchema, properties } }, ...(topics ? topicTools : [])].filter(t => !flags[t.command] || config[flags[t.command]] === true);
    const pending = new Set();
    let closed = false;
    async function invoke(name,args) {
        const tool = catalog.find(t => t.name === name);
        if (!tool) throw deterministicError('Unknown or disabled tool');
        try { validateArguments(tool,args); } catch (err) { throw deterministicError(err.message); }
        if (tool.plugin) return topics.call(tool,args);
        const names = [args.maid,args.valet,args.agent].filter(v => v?.trim()).map(v => v.trim());
        if (new Set(names).size !== 1) throw deterministicError('Provide one signature: maid / valet / agent');
        const isLongExec = name === 'pf_bash' || name === 'pf_eval_symbol';
        const effectiveExecMs = Number.isSafeInteger(args.timeoutMs) && args.timeoutMs > 0
            ? Math.min(args.timeoutMs, MAX_EXEC_TIMEOUT_MS)
            : MAX_EXEC_TIMEOUT_MS;
        const requestTimeoutMs = isLongExec
            ? Math.min(pluginTimeoutMs + 5000, effectiveExecMs + 15000)
            : 125000;
        const response = await postLoopbackMcp({ port: config.port, token: config.token, body: JSON.stringify({ name, args }), timeoutMs: requestTimeoutMs });
        if (!response.ok) {
            const rawText = await response.text();
            let parsed = null;
            try { parsed = JSON.parse(rawText); } catch { parsed = null; }
            if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string') {
                const err = new Error(parsed.error.slice(0, 16384));
                if (parsed.deterministic === true) err.deterministic = true;
                throw err;
            }
            throw new Error(`VChat ${response.status}: ${rawText.slice(0,500)}`);
        }
        const result = await response.json();
        return name === searchTool.name ? result : convertResult(result);
    }
    return {
        listTools: () => catalog.map(({name,description,inputSchema,annotations}) => ({name,description,inputSchema,annotations})),
        prompt: () => fs.readFileSync(path.join(__dirname, fs.existsSync(path.join(__dirname,'myMCPPrompt.md')) ? 'myMCPPrompt.md' : 'MCPPrompt.md'),'utf8'),
        async call(name,args = {}) {
            if (closed || pending.size >= 32) return {isError:true,content:[{type:'text',text:'Bridge closed or busy'}]};
            const task = invoke(name,args);
            pending.add(task);
            try { return await task; } catch (e) {
                const suffix = e?.deterministic === true ? '' : '. Check VChat and history before retrying writes.';
                return {isError:true, content:[{type:'text',text:`${e.message}${suffix}`}]};
            } finally { pending.delete(task); }
        },
        async close() { closed = true; await Promise.allSettled([...pending]); await topics?.close(); },
    };
}

module.exports = { loadConfig, convertResult, createBridge, INSTRUCTIONS, PROMPT_URI };