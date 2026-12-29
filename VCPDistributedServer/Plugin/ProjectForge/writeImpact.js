'use strict';

const writeTestHintTimes = new Map();
const WRITE_TEST_HINT_COOLDOWN_MS = 30_000;

function clearWriteImpactCooldowns() {
    writeTestHintTimes.clear();
}

function formatWriteImpactHint(impact, opts) {
    const broken = impact?.brokenExports || [];
    const tests = impact?.affectedTests || [];
    const mismatches = impact?.contractMismatches || [];
    const contractTrunc = impact?.contractCheckTruncated || null;
    const crossRepo = impact?.crossRepoImpacts || [];
    const leanFeedback = impact?.leanFeedback || null;
    const code = value => '`' + String(value).replace(/[\r\n`]/g, ' ').slice(0, 140) + '`';
    const lines = [];
    if (mismatches.length) {
        const items = mismatches.slice(0, 3).map(m => m.message || `${code(`${m.targetPath}#${m.symbol}`)} (${m.kind})`);
        lines.push(`⚠️ **契约错位**：${items.join('；')}${mismatches.length > items.length ? ` 等 ${mismatches.length} 项` : ''}`);
    }
    if (contractTrunc && Number(contractTrunc.total) > Number(contractTrunc.checked)) {
        const { checked, total, attempted = checked } = contractTrunc;
        lines.push(`ℹ️ **契约对账范围**：写后完成 ${checked}/${total} 个 JS/TS 文件，超限未抽检 ${total - attempted} 个，检查未完成 ${attempted - checked} 个`);
    }
    if (broken.length) {
        const items = broken.slice(0, 3).map(({ path, symbol, callers = [] }) => {
            const locations = callers.slice(0, 3).map(caller => `${code(`${caller.path}:${caller.line}`)}${caller.exact ? '' : '（可能）'}`);
            return `${code(`${path}#${symbol}`)}${locations.length ? ` → ${locations.join('、')}` : ''}`;
        });
        lines.push(`⚠️ **导出变更波及**：${items.join('；')}${broken.length > items.length ? ` 等 ${broken.length} 项` : ''}`);
    }
    if (crossRepo.length) {
        const fmtAlias = a => (a ? `@${String(a).replace(/^@/, '')}` : '');
        const fmtPeer = p => {
            const alias = fmtAlias(p.alias);
            const loc = p.line ? `${p.path}:${p.line}` : `${p.path}`;
            return alias ? `${alias}/${loc}` : loc;
        };
        const items = crossRepo.slice(0, 3).map(hit => {
            const peerList = Array.isArray(hit.peers) && hit.peers.length
                ? hit.peers.slice(0, 3).map(p => code(fmtPeer(p))).join('、')
                    + (hit.peers.length > 3 ? ` 等 ${hit.peers.length} 处` : '')
                : code(fmtPeer({ alias: hit.targetAlias, path: hit.targetPath || '', line: hit.targetLine }));
            return `${code(`${hit.protocol}:${hit.endpoint}`)} → ${peerList}`;
        });
        lines.push(`🌐 **跨仓协议波及**：${items.join('；')}${crossRepo.length > items.length ? ` 等 ${crossRepo.length} 项` : ''}`);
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
    if (leanFeedback && leanFeedback.available && Array.isArray(leanFeedback.files) && leanFeedback.files.length) {
        const modeLabel = leanFeedback.mode === 'dag_incremental_plus_lsp' ? 'DAG incremental + warm LSP' : 'warm LSP';
        const flags = [
            leanFeedback.externalBuildBusy ? '外部 lake 构建占锁礼让' : null,
            leanFeedback.timedOut ? '达预算上限（部分结果）' : null,
        ].filter(Boolean);
        const flagText = flags.length ? ` · ${flags.join('，')}` : '';
        lines.push(`🔬 **Lean 4 热态核验**（${modeLabel} · ${leanFeedback.elapsedMs ?? 0} ms${flagText}）：`);
        for (const f of leanFeedback.files.slice(0, 6)) {
            const icon = f.verdict === 'PROVED' ? '✅' : (f.verdict === 'BLOCKED_BY_UPSTREAM' ? '⛔' : (f.verdict === 'PARTIAL' ? '⏳' : '⚠️'));
            const stats = f.verdict === 'PROVED'
                ? 'PROVED (0 errors · 0 sorry)'
                : (f.verdict === 'BLOCKED_BY_UPSTREAM'
                    ? '上游同批模块编译未过，暂免级联噪声'
                    : `${f.verdict} (${f.errors || 0} errors · ${f.sorries || 0} sorry${f.linters ? ` · ${f.linters} linters muted` : ''})`);
            lines.push(`  - ${icon} ${code(f.path)}：${stats}`);
            for (const sug of (f.suggestions || []).slice(0, 2)) {
                lines.push(`    • 💡 L${sug.line} Try this: ${code(sug.suggestion)}`);
            }
            for (const item of (f.items || []).slice(0, 4)) {
                const headMsg = String(item.message || '').replace(/\r?\n+/g, ' ').slice(0, 220);
                lines.push(`    • L${item.line}:${item.column} [${item.category || item.severity}] ${headMsg}`);
                if (item.hint) lines.push(`      ↳ 提示：${item.hint}`);
                for (const g of (item.goals || []).slice(0, 2)) {
                    const indented = String(g).split(/\r?\n/).slice(0, 12).map(l => `      | ${l}`).join('\n');
                    lines.push(indented);
                }
            }
        }
    }
    return lines.join('\n');
}

module.exports = { formatWriteImpactHint, clearWriteImpactCooldowns };
