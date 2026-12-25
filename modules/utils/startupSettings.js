'use strict';
const fs = require('node:fs');

/**
 * 启动时同步读 settings.json，只为了知道各开关写了什么。
 * 与 appSettingsManager 读设置的规则一致：主文件没有或损坏时改读 .backup；两份都读不了才返回空，由调用方按默认值处理。
 */
function readStartupSettings(file) {
    for (const path of [file, `${file}.backup`]) {
        try {
            const saved = JSON.parse(fs.readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
            if (saved && typeof saved === 'object' && !Array.isArray(saved)) return saved;
        } catch { /* 换下一份 */ }
    }
    return {};
}

module.exports = { readStartupSettings };
