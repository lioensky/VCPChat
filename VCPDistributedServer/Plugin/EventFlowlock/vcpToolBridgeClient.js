'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function parseEnv(text) {
  const out = {};
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][\w]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
  }
  return out;
}
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } }
function readEnv(file) { try { return parseEnv(fs.readFileSync(file, 'utf8')); } catch { return {}; } }
function resolveBridgeConfig(override = {}) {
  const settingsPath = path.resolve(__dirname, '..', '..', '..', 'AppData', 'settings.json');
  const configPath = path.resolve(__dirname, '..', '..', '..', '..', 'VCPToolBox', 'config.env');
  const settings = readJson(settingsPath);
  const envFile = readEnv(configPath);
  const envUrl = process.env.VCP_TOOL_BRIDGE_URL || process.env.VCP_MAIN_SERVER_URL || process.env.VCP_LOG_URL;
  const envKey = process.env.VCP_TOOL_BRIDGE_KEY || process.env.VCP_KEY || process.env.VCP_Key || process.env.VCP_LOG_KEY;
  const rawUrl = override.wsUrl || override.mainServerUrl || envUrl || settings.vcpLogUrl || settings.vcpServerUrl || `http://127.0.0.1:${envFile.PORT || 6005}`;
  const vcpKey = override.vcpKey || envKey || settings.vcpLogKey || envFile.VCP_Key;
  if (!vcpKey) throw new Error('VCPToolBridge configuration missing key');
  let wsUrl;
  try {
    const parsed = new URL(rawUrl);
    if (override.wsUrl && /^wss?:\/\//i.test(override.wsUrl)) wsUrl = override.wsUrl;
    else {
      const protocol = parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 'wss:' : parsed.protocol === 'http:' || parsed.protocol === 'ws:' ? 'ws:' : '';
      if (!protocol) throw new Error('unsupported protocol');
      wsUrl = `${protocol}//${parsed.host}/vcp-distributed-server/VCP_Key=${encodeURIComponent(vcpKey)}`;
    }
  } catch { throw new Error('VCPToolBridge URL configuration invalid'); }
  return { wsUrl, timeoutMs: Number(override.timeoutMs) > 0 ? Number(override.timeoutMs) : 15000 };
}
function getWebSocket() {
  try { return require('ws'); } catch { /* fallback to runtime WebSocket */ }
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  throw new Error('WebSocket implementation unavailable (install ws or use runtime WebSocket)');
}
function callBackendTool(toolName, toolArgs, options = {}) {
  let config;
  try { config = resolveBridgeConfig(options); } catch (e) { return Promise.reject(e); }
  let WebSocket;
  try { WebSocket = getWebSocket(); } catch (e) { return Promise.reject(e); }
  return new Promise((resolve, reject) => {
    const requestId = options.requestId || `eventflowlock-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    let ws;
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ws) { try { ws.close(1000); } catch { /* ignore close error */ } }
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => finish(new Error('VCPToolBridge request timed out')), config.timeoutMs);
    try { ws = new WebSocket(config.wsUrl); }
    catch { finish(new Error('VCPToolBridge connection failed')); return; }
    const on = (event, fn) => typeof ws.addEventListener === 'function' ? ws.addEventListener(event, fn) : ws.on(event, fn);
    on('open', () => {
      try { ws.send(JSON.stringify({ type: 'execute_vcp_tool', data: { requestId, toolName, toolArgs } })); }
      catch { finish(new Error('VCPToolBridge request send failed')); }
    });
    on('message', raw => {
      try {
        const msg = JSON.parse(typeof raw === 'string' ? raw : (raw.data ?? raw).toString());
        if (msg.type !== 'vcp_tool_result' || msg.data?.requestId !== requestId) return;
        if (msg.data.status === 'success') finish(null, msg.data.result);
        else if (msg.data.status === 'error') finish(new Error(String(msg.data.error || 'VCPToolBridge tool execution failed')));
      } catch { /* ignore unrelated or malformed frames */ }
    });
    on('error', () => finish(new Error('VCPToolBridge connection failed')));
    on('close', () => { if (!settled) finish(new Error('VCPToolBridge connection closed before result')); });
  });
}
module.exports = { resolveBridgeConfig, callBackendTool };
