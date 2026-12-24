// 逐字节对照 JS 与 Rust。用法：node replay/compare.mjs [条数=2000] [种子=1]
// 先构建：cargo build --release；二进制位置跟随 CARGO_TARGET_DIR。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { createOracle, manualClock, operationId } from './oracle.mjs';
import { executable, frame } from './frames.mjs';
import { probeInput, random, streamCase } from './cases.mjs';

const require = createRequire(import.meta.url);
const count = Number(process.argv[2] || 2000), seed = Number(process.argv[3] || 1);

async function runRust(args, input) {
    const child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    const output = [];
    child.stdout.on('data', data => output.push(data));
    const closed = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
    child.stdin.end(input);
    assert.equal(await closed, 0, 'Rust 进程异常退出');
    return Buffer.concat(output).toString().split('\n').slice(0, -1);
}

function firstDifference(a = '', b = '') {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    return `位置 ${i}\n  JS   ${a.slice(Math.max(0, i - 80), i + 160)}\n  Rust ${b.slice(Math.max(0, i - 80), i + 160)}`;
}

async function compareProbes() {
    const r = random(seed ^ 0x5eed);
    const { findToolReturnBoundary } = require('../../modules/renderer/toolReturnBoundary.js');
    const { splitLeadingReceipt } = require('../../modules/chat/hostedToolHistory.js');
    const { measureContextTokens, estimateHistoryPrefixTokens } = require('../../modules/chat/contextCompactionService.js');
    const inputs = Array.from({ length: count * 20 }, () => JSON.parse(JSON.stringify(probeInput(r))));
    let boundaries = 0, receipts = 0;
    const expected = inputs.map(({ text, history, systemPrompt }) => {
        if (text === undefined) {
            const { total, fixed } = measureContextTokens(history, systemPrompt || '');
            return JSON.stringify([total, fixed, estimateHistoryPrefixTokens(history, history.length)]);
        }
        const boundary = findToolReturnBoundary(text), receipt = splitLeadingReceipt(text)?.raw.length ?? null;
        boundaries += boundary > 0; receipts += receipt !== null;
        return JSON.stringify([boundary, receipt]);
    });
    const actual = await runRust(['probe'], inputs.map(input => JSON.stringify(input) + '\n').join(''));
    assert.equal(actual.length, expected.length);
    const bad = expected.findIndex((line, i) => line !== actual[i]);
    if (bad >= 0) throw new Error(`规则不一致 #${bad}\n输入 ${JSON.stringify(inputs[bad])}\nJS ${expected[bad]}\nRust ${actual[bad]}`);
    console.log(`规则：${inputs.length} 例一致（其中有回执边界 ${boundaries}，有完整前置回执 ${receipts}）`);
}

async function compareStreams() {
    const r = random(seed);
    const cases = Array.from({ length: count }, (_, id) => streamCase(r, id, operationId));
    const expected = cases.map(() => []);
    const stats = {};
    for (const [id, { start, ops }] of cases.entries()) {
        const clock = manualClock();
        const oracle = createOracle(clock, (stream, event, data) => expected[stream].push(`{"stream":${stream},"event":"${event}","data":${data}}`));
        await oracle.start(id, start);
        for (const { at, kind, value } of ops) {
            await oracle.advance(at);
            if (kind !== 'tick') await oracle.op(id, kind, value);
        }
        oracle.close();
    }
    // 各流命令随机交错送入，证明流之间互不影响。
    const frames = [], cursors = cases.map(() => 0), open = cases.map((_, id) => id);
    while (open.length) {
        const at = r.int(Math.min(open.length, 50)), id = open[at], { start, ops } = cases[id];
        if (cursors[id] === 0) frames.push(frame(id, 0, 'start', start));
        const op = ops[cursors[id]++];
        if (op) frames.push(frame(id, op.at, op.kind, op.value));
        else open.splice(at, 1);
    }
    const actual = cases.map(() => []);
    for (const line of await runRust([], Buffer.concat(frames))) actual[Number(/^\{"stream":(\d+)/.exec(line)[1])].push(line);
    let bytes = 0;
    for (const [id, lines] of expected.entries()) {
        for (let i = 0; i < Math.max(lines.length, actual[id].length); i++) {
            if (lines[i] !== actual[id][i]) throw new Error(`流 ${id} 第 ${i} 个事件不同（JS ${lines.length} 个，Rust ${actual[id].length} 个），${firstDifference(lines[i], actual[id][i])}`);
            bytes += Buffer.byteLength(lines[i]);
            const { event, data } = JSON.parse(lines[i]);
            const add = key => { stats[key] = (stats[key] || 0) + 1; };
            add(event);
            if (data?.decision) add('decision');
            for (const s of data?.terminalMessage?.assistantSegments ?? []) for (const key of ['tool_calls', 'receipt', 'tool_call_draft']) if (s[key]) add(key);
            if (data?.terminalMessage) add(`terminal:${data.terminalMessage.finishReason}`);
            if (data?.terminalMessage?.contextUsage) add('contextUsage');
        }
    }
    console.log(`流：${count} 条、${frames.length} 帧、${bytes} 字节输出逐字节一致`, stats);
}

await compareProbes();
await compareStreams();
