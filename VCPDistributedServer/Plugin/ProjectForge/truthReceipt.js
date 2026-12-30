'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * 解析主流测试运行器（node --test / cargo test / pytest）的真实执行收据，识别假绿（0 tests / unexpected skipped / 多段失败遮蔽）。
 * 非测试命令返回 null（零噪声原则）。
 */
function parseTruthReceipt({ cmd = '', exitCode = null, stdout = '', stderr = '', truncated = false } = {}) {
    const runners = new Set();
    const reasons = new Set();
    if (exitCode == null) reasons.add('MISSING_EXIT_CODE');
    if (truncated) reasons.add('TRUNCATED_TEST_OUTPUT');
    let passed = 0, failed = 0, skipped = 0, ignored = 0, filteredOut = 0, total = 0;
    let explicitFail = false;
    const pytestCmd = /\bpytest\b/i.test(cmd);
    const leanCmd = /\b(?:lake\s+(?:build|env\s+lean|test)|leanchecker|verify_gate\.py)\b/i.test(cmd);
    let leanSorryCount = 0;
    let leanErrorCount = 0;
    // Keep summaries separate: one run's pass count cannot complete another's missing footer.
    for (const stream of [stdout, stderr]) {
        let node = null;
        const closeNode = () => {
            if (!node) return;
            runners.add('node-test');
            const { tests, pass = 0, fail = 0, cancelled = 0, skipped: skip = 0, todo = 0 } = node;
            const counted = pass + fail + cancelled + skip + todo;
            if (node.pass == null || node.fail == null || tests !== counted || node.duplicate) {
                reasons.add('INCOMPLETE_TEST_SUMMARY');
            }
            if (!tests) reasons.add('EMPTY_NODE_RUN');
            passed += pass;
            failed += fail + cancelled;
            skipped += skip + todo;
            total += Math.max(tests || 0, counted);
            node = null;
        };
        const lines = require('node:util').stripVTControlCharacters(String(stream || '')).split(/\r?\n/);
        for (const raw of lines) {
            const line = raw.trim();
            if (/^TAP version \d+$/i.test(line)) {
                closeNode();
                node = {};
                continue;
            }
            const stat = /^(?:ℹ|#)\s*(tests|pass|fail|skipped|cancelled|todo)\s+(\d+)$/i.exec(line);
            if (stat) {
                const key = stat[1].toLowerCase();
                if (key === 'tests' && node?.tests != null) closeNode();
                if (key === 'tests') node ??= {};
                if (node) {
                    if (node[key] != null) node.duplicate = true;
                    node[key] = (node[key] || 0) + Number(stat[2]);
                }
                continue;
            }
            if (/^not ok\s+\d+\b/i.test(line) && !/#\s*(?:SKIP|TODO)\b/i.test(line) && (node || /\bnode\b.*--test/.test(cmd))) {
                runners.add('node-test');
                explicitFail = true;
                continue;
            }
            const cargo = /^test result:\s*(ok|FAILED)\.\s*(\d+) passed;\s*(\d+) failed;\s*(\d+) ignored;\s*\d+ measured;\s*(\d+) filtered out/i.exec(line);
            if (cargo) {
                runners.add('cargo');
                explicitFail ||= cargo[1].toUpperCase() === 'FAILED';
                passed += Number(cargo[2]);
                failed += Number(cargo[3]);
                ignored += Number(cargo[4]);
                filteredOut += Number(cargo[5]);
                total += Number(cargo[2]) + Number(cargo[3]);
                continue;
            }
            if (pytestCmd && /^collected 0 items\b/i.test(line)) {
                runners.add('pytest');
                reasons.add('EMPTY_PYTEST_RUN');
            }
            // pytest -q omits the equals banner. Only accept a timed summary in that case.
            const banner = /^=+\s*([^=]+?)\s*=+$/.exec(line);
            if (!banner && !(pytestCmd && /\bin \d+(?:\.\d+)?s(?:\s+\([\d:]+\))?$/.test(line))) continue;
            const summary = banner ? banner[1] : line;
            if (/^no tests ran\b/i.test(summary)) {
                runners.add('pytest');
                reasons.add('EMPTY_PYTEST_RUN');
            }
            for (const m of summary.matchAll(/(?:^|,\s*)(\d+)\s+(passed|failed|errors?|skipped)\b/gi)) {
                runners.add('pytest');
                const n = Number(m[1]);
                total += n;
                switch (m[2].toLowerCase()) {
                    case 'passed': passed += n; break;
                    case 'skipped': skipped += n; break;
                    default: failed += n;
                }
            }
        }
        if (leanCmd) {
            for (const raw of lines) {
                const l = raw.trim();
                if (/declaration uses ['`]sorry['`]/i.test(l)) {
                    leanSorryCount += 1;
                } else if (/^error:|:\d+:\d+:\s*error:/i.test(l)) {
                    leanErrorCount += 1;
                }
            }
        }
        closeNode();
    }
    if (leanCmd && !runners.size) {
        runners.add('lean');
        if (leanErrorCount > 0 || (exitCode !== null && exitCode !== 0)) {
            explicitFail = true;
            failed += Math.max(1, leanErrorCount);
        } else {
            passed += 1;
        }
        if (leanSorryCount > 0) {
            reasons.add(`CONTAINS_SORRY_${leanSorryCount}`);
        }
    }
    if (!runners.size) return null;
    return finalizeReceipt({ runner: [...runners].join('+'), exitCode, total, passed, failed,
        skipped, ignored, filteredOut, explicitFail, extraReasons: [...reasons] });
}

function finalizeReceipt({
    runner,
    exitCode,
    total = null,
    passed = 0,
    failed = 0,
    skipped = 0,
    ignored = 0,
    filteredOut = 0,
    explicitFail = false,
    extraReasons = [],
}) {
    const executed = total !== null ? Math.max(total, passed + failed + skipped) : (passed + failed + skipped);
    const fakeGreenReasons = [...extraReasons];
    const hasFailure = (exitCode !== null && exitCode !== 0) || failed > 0 || explicitFail;
    const maskedExitZero = exitCode === 0 && (failed > 0 || explicitFail);
    if (maskedExitZero && !fakeGreenReasons.includes('EXIT_0_MASKED_FAILURE')) {
        fakeGreenReasons.push('EXIT_0_MASKED_FAILURE');
    }
    if (exitCode === 0 && !(failed > 0 || explicitFail)) {
        if (executed === 0 || passed === 0) fakeGreenReasons.push('ZERO_TESTS_PASSED');
        if (skipped > 0) fakeGreenReasons.push(`SKIPPED_${skipped}`);
    }
    let verdict = 'PASS';
    if (hasFailure) {
        verdict = 'FAIL';
    } else if (fakeGreenReasons.length > 0) {
        verdict = 'FAKE_GREEN';
    }
    return {
        runner,
        verdict,
        exitCode,
        total: executed,
        passed,
        failed,
        skipped,
        ignored,
        filteredOut,
        ...(maskedExitZero ? { maskedExitZero: true } : {}),
        fakeGreenReasons,
    };
}
function probeLiveBinaryDrift({ root, binaryPath } = {}) {
    if (!root || !binaryPath) return { drifted: false };
    try {
        if (!fs.existsSync(binaryPath)) return { drifted: false };
        const binStat = fs.statSync(binaryPath);
        const srcDir = path.join(root, 'rust_projectforge_indexer', 'src');
        if (!fs.existsSync(srcDir)) return { drifted: false };
        let newestMtimeMs = 0;
        let newestSrcPath = null;
        const walk = (dir) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) walk(full);
                else if (/\.(?:rs|sql)$/i.test(entry.name)) {
                    const st = fs.statSync(full);
                    if (st.mtimeMs > newestMtimeMs) {
                        newestMtimeMs = st.mtimeMs;
                        newestSrcPath = path.relative(root, full).replace(/\\/g, '/');
                    }
                }
            }
        };
        walk(srcDir);
        if (newestMtimeMs > binStat.mtimeMs + 1000) {
            return {
                drifted: true,
                newestSrcPath,
                newestSrcMtimeMs: Math.floor(newestMtimeMs),
                binaryPath,
                binaryMtimeMs: Math.floor(binStat.mtimeMs),
            };
        }
    } catch {
        // 非阻断探针
    }
    return { drifted: false };
}

function formatTruthReceiptHint(receipt, drift = null) {
    const lines = [];
    if (receipt) {
        const counts = `${receipt.passed} passed, ${receipt.failed} failed${receipt.skipped ? `, ${receipt.skipped} skipped` : ''}${receipt.ignored ? `, ${receipt.ignored} ignored` : ''}`;
        if (receipt.verdict === 'FAKE_GREEN') {
            lines.push(`🚨 **真值门闸 [FAKE_GREEN]**（${receipt.runner}）：${counts} · 原因：${receipt.fakeGreenReasons.join(', ')}`);
        } else if (receipt.verdict === 'PASS') {
            lines.push(`🧾 **真值收据 [PASS]**（${receipt.runner}）：${counts}`);
        } else if (receipt.verdict === 'FAIL') {
            const maskNote = receipt.maskedExitZero ? ' · ⚠️ 脚本 exit 0 遮蔽了前序失败' : '';
            lines.push(`🧾 **真值收据 [FAIL]**（${receipt.runner}）：${counts}${maskNote}`);
        }
    }
    if (drift && drift.drifted) {
        lines.push(`⚠️ **活体漂移**：源码 \`${drift.newestSrcPath}\` 晚于当前二进制，重编 release 后生效`);
    }
    return lines.join('\n');
}

// Presentation only: never feed a folded stream back into the verdict or the process result.
function testOutputView(cmd, stdout, receipt) {
    if (receipt?.runner !== 'node-test' || receipt.verdict !== 'PASS' || receipt.passed < 4 ||
        receipt.passed !== receipt.total || !stdout || !/^(?:[\w]+=[\w./:-]+[ \t]+)*node[ \t]+--test(?:[ \t]+[\w./:=@-]+)*$/.test(cmd.trim())) return stdout;
    const lines = stdout.split('\n');
    const visible = [];
    let count = 0, summaries = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (/^(?:ℹ|#) tests \d+\r?$/.test(line)) summaries++;
        if (/^ *✔ [^\r\n]+ \(\d+(?:\.\d+)?ms\)\r?$/.test(line)) {
            count++;
            continue;
        }
        // Only flat, ordinary TAP successes. Keep unknown YAML/diagnostics verbatim.
        if (line.startsWith('# Subtest: ') && !line.includes('\x1b') &&
            lines[i+1]?.replace(/\r$/, '') === `ok ${count+1} - ${line.slice(11).replace(/\r$/, '')}` &&
            /^  ---\r?$/.test(lines[i+2]) && /^  duration_ms: \d+(?:\.\d+)?\r?$/.test(lines[i+3])) {
            const end = i + (/^  type: 'test'\r?$/.test(lines[i+4]) ? 5 : 4);
            if (/^  \.\.\.\r?$/.test(lines[end])) { count++; i = end; continue; }
        }
        visible.push(line);
    }
    if (count !== receipt.passed || summaries !== 1) return stdout;
    const view = `[已折叠 ${count} 条通过明细；full=true 显示原输出]\n` + visible.join('\n');
    return Buffer.byteLength(view) < Buffer.byteLength(stdout) ? view : stdout;
}

module.exports = { parseTruthReceipt, probeLiveBinaryDrift, formatTruthReceiptHint, testOutputView };
