'use strict';

const writeTestHintTimes = new Map();
const WRITE_TEST_HINT_COOLDOWN_MS = 30_000;

function clearWriteImpactCooldowns() {
    writeTestHintTimes.clear();
}

function formatWriteImpactHint(impact, opts) {
    const broken = impact?.brokenExports || [];
    const tests = impact?.affectedTests || [];
    const code = value => '`' + String(value).replace(/[\r\n`]/g, ' ').slice(0, 140) + '`';
    const lines = [];
    if (broken.length) {
        const items = broken.slice(0, 3).map(({ path, symbol, callers = [] }) => {
            const locations = callers.slice(0, 3).map(caller => `${code(`${caller.path}:${caller.line}`)}${caller.exact ? '' : '（可能）'}`);
            return `${code(`${path}#${symbol}`)}${locations.length ? ` → ${locations.join('、')}` : ''}`;
        });
        lines.push(`⚠️ **导出变更波及**：${items.join('；')}${broken.length > items.length ? ` 等 ${broken.length} 项` : ''}`);
    }
    let showTests = tests.length > 0;
    if (showTests && opts?.sessionKey != null) {
        const sorted = paths => [...new Set(paths)].sort();
        const key = JSON.stringify([opts.sessionKey, sorted(opts.changedPaths || []), sorted(tests)]);
        const now = Date.now();
        for (const [seen, at] of writeTestHintTimes) {
            if (now - at >= WRITE_TEST_HINT_COOLDOWN_MS) writeTestHintTimes.delete(seen);
        }
        showTests = !writeTestHintTimes.has(key);
        if (showTests) {
            if (writeTestHintTimes.size >= 1024) writeTestHintTimes.delete(writeTestHintTimes.keys().next().value);
            writeTestHintTimes.set(key, now);
        }
    }
    if (showTests) lines.push(`🧪 **波及测试**：${tests.slice(0, 3).map(code).join('、')}`);
    return lines.join('\n');
}

module.exports = { formatWriteImpactHint, clearWriteImpactCooldowns };
