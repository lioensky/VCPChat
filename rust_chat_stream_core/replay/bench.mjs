// N 路并发的 CPU、内存和分片延迟（Windows）。用法：node replay/bench.mjs [秒数=8] [重复=3]
// 两边是同样的独立进程、同样的输入帧和输出行；开销包含管道，不含 Electron IPC 和真实网络。
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { operationId } from './oracle.mjs';
import { executable, frame } from './frames.mjs';

const seconds = Number(process.argv[2] || 8), repeat = Number(process.argv[3] || 3);
const engines = { js: [process.execPath, ['--no-warnings', fileURLToPath(new URL('js-worker.mjs', import.meta.url))]], rust: [executable, ['--live']] };
const now = () => performance.now();
const median = list => list.sort((a, b) => a - b)[list.length >> 1];

// 进程 CPU 时间按 15.6 ms 节拍记账，而负载本身也由同一节拍唤醒，会严重失真；改用周期计数，按标称主频折算。
const PROBE = `$ErrorActionPreference='Stop'
Add-Type -Namespace W -Name K -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool QueryProcessCycleTime(IntPtr h, out ulong c);'
$mhz=(Get-ItemProperty 'HKLM:\\HARDWARE\\DESCRIPTION\\System\\CentralProcessor\\0').'~MHz'
while($id=[Console]::In.ReadLine()){$p=Get-Process -Id $id;[uint64]$c=0;[void][W.K]::QueryProcessCycleTime($p.Handle,[ref]$c)
[Console]::Out.WriteLine(('{0} {1} {2}' -f ($c/$mhz/1000),$p.PrivateMemorySize64,$p.PeakWorkingSet64))}`;
const prober = spawn('powershell.exe', ['-NoProfile', '-Command', PROBE], { stdio: ['pipe', 'pipe', 'inherit'] });
async function usage(pid) {
    const reply = new Promise(resolve => prober.stdout.once('data', resolve));
    prober.stdin.write(`${pid}\n`);
    const [cpu, memory, peak] = String(await reply).trim().split(' ').map(Number);
    if (!(cpu > 0)) throw new Error('无法读取进程周期计数');
    return { cpu, memory: memory / 2 ** 20, peak: peak / 2 ** 20 };
}

/** 每 10 ms 一片；中段有一次原生调用和约 64 KB 回执（4 KB 一片）。 */
function script() {
    const text = '这是一段用于测量的合成回复，mixed with some English words. ';
    const total = seconds * 100, chunks = [];
    const chunk = delta => ({ id: 'chatcmpl-bench', object: 'chat.completion.chunk', created: 0, model: 'bench', choices: [{ index: 0, delta, finish_reason: null }] });
    for (let i = 0; i < total; i++) chunks.push(chunk({ content: text.slice(i % 20, i % 20 + 8) }));
    const receipt = `\n<<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:b]>>>\n${text.repeat(1300)}\n<<<[VCP_TOOL_BATCH_END:b]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\n`;
    const middle = [chunk({ tool_calls: [{ index: 0, id: 'c', type: 'function', function: { name: 'vcptools', arguments: '{"tool_name":"Demo"}' } }], vcp_tool_calls_complete: true })];
    for (let i = 0; i < receipt.length; i += 4096) middle.push(chunk({ content: receipt.slice(i, i + 4096) }));
    chunks.splice(total >> 1, middle.length, ...middle);
    return chunks;
}

async function measure(engine, streams, paced) {
    const [file, args] = engines[engine];
    const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    const latency = [];
    let tail = '', ends = 0, wake = () => {};
    child.stdout.setEncoding('utf8').on('data', data => {
        const at = now(), lines = (tail + data).split('\n');
        tail = lines.pop();
        for (const line of lines) {
            if (line.includes('"type":"end"')) { ends++; wake(); }
            else for (const match of line.matchAll(/"created":([\d.]+)/g)) latency.push(at - Number(match[1]));
        }
    });
    const ended = async count => { while (ends < count) await new Promise(resolve => { wake = resolve; }); };
    const write = buffer => child.stdin.write(buffer) || new Promise(resolve => child.stdin.once('drain', resolve));
    const start = id => frame(id, 0, 'start', {
        messageId: `m${id}`, operationId: operationId(`m${id}`), since: 0, enabled: true, history: [{ id: 'u', role: 'user', content: '你好' }],
        config: { contextTokenLimit: 1e9 }, context: { agentId: `a${id}`, topicId: `t${id}`, admissionToken: 'x' },
    });
    const chunks = script();
    const encode = (id, chunk) => frame(id, 0, 'bytes', Buffer.from(`data: ${JSON.stringify({ ...chunk, created: Number(now().toFixed(3)) })}\n\n`));
    // 预热一条，扣除启动和首次编译
    await write(Buffer.concat([start(9999), ...chunks.map(chunk => encode(9999, chunk)), frame(9999, 0, 'eof')]));
    await ended(1);
    latency.length = 0;
    for (let id = 0; id < streams; id++) await write(start(id));
    await new Promise(resolve => setTimeout(resolve, 500));
    const before = await usage(child.pid), began = now();
    for (let i = 0; i < chunks.length; i++) {
        while (paced && now() - began < i * 10) await new Promise(resolve => setTimeout(resolve, 1));
        await write(Buffer.concat(Array.from({ length: streams }, (_, id) => encode(id, chunks[i]))));
    }
    await write(Buffer.concat(Array.from({ length: streams }, (_, id) => frame(id, 0, 'eof'))));
    await ended(1 + streams);
    const wall = now() - began, after = await usage(child.pid);
    child.stdin.end();
    latency.sort((a, b) => a - b);
    return { cpuMs: after.cpu - before.cpu, wallMs: wall, privateMB: after.memory, peakMB: after.peak, p50: latency[latency.length >> 1], p95: latency[Math.floor(latency.length * 0.95)] };
}

for (const paced of [true, false]) for (const streams of [1, 10, 50]) for (const engine of Object.keys(engines)) {
    const runs = [];
    for (let i = 0; i < repeat; i++) runs.push(await measure(engine, streams, paced));
    const row = Object.fromEntries(Object.keys(runs[0]).map(key => [key, Number(median(runs.map(run => run[key])).toFixed(1))]));
    console.log(JSON.stringify({ mode: paced ? 'paced' : 'burst', streams, engine, ...row }));
}
prober.stdin.end();
