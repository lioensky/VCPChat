// 性能对照用：与 Rust 程序 `--live` 收同样的帧、输出同样的 JSON 行，内部走真实 JS 路径。
// 只支持 bench.mjs 用到的操作。
import { createOracle, liveClock } from './oracle.mjs';

let lines = '';
const oracle = createOracle(liveClock(), (stream, event, data) => {
    if (!lines) setImmediate(() => { process.stdout.write(lines); lines = ''; });
    lines += `{"stream":${stream},"event":"${event}","data":${data}}\n`;
});
let buffer = Buffer.alloc(0);
for await (const data of process.stdin) {
    buffer = buffer.length ? Buffer.concat([buffer, data]) : data;
    let from = 0;
    while (buffer.length - from >= 4 && buffer.length - from - 4 >= buffer.readUInt32LE(from)) {
        const end = from + 4 + buffer.readUInt32LE(from), stream = buffer.readUInt32LE(from + 4), kind = buffer[from + 8];
        const body = buffer.subarray(from + 17, end);
        if (kind === 1) await oracle.start(stream, JSON.parse(body));
        else void oracle.op(stream, kind === 2 ? 'bytes' : 'eof', body);
        from = end;
    }
    buffer = buffer.subarray(from);
}
