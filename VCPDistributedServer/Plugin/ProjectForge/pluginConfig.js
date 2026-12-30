'use strict';

const fs = require('node:fs');
const path = require('node:path');
const PLUGIN_CONFIG_ENV = path.join(__dirname, 'config.env');
let cache;

function parseEnvText(raw) {
    const out = {};
    for (const line of String(raw || '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const eq = trimmed.indexOf('=');
        if (eq <= 0) continue;
        const key = trimmed.slice(0, eq).trim();
        let val = trimmed.slice(eq + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (key) out[key] = val;
    }
    return out;
}

function readPluginConfigEnv(configPath = PLUGIN_CONFIG_ENV) {
    const local = configPath === PLUGIN_CONFIG_ENV;
    try {
        const { mtimeMs, size } = fs.statSync(configPath);
        if (local && cache?.mtimeMs === mtimeMs && cache.size === size) return cache.values;
        const values = parseEnvText(fs.readFileSync(configPath, 'utf8'));
        if (local) cache = { mtimeMs, size, values };
        return values;
    } catch {
        if (local) cache = undefined;
        return {};
    }
}

function getSetting(key, pluginEnv) {
    const fromProcess = process.env[key]?.trim();
    if (fromProcess) return fromProcess;
    const value = (pluginEnv ?? readPluginConfigEnv())[key];
    return typeof value === 'string' ? value.trim() : '';
}

module.exports = { parseEnvText, readPluginConfigEnv, getSetting };
