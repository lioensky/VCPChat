// src/main.rs 的输入帧编码，以及可执行文件的位置。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KINDS = { start: 1, bytes: 2, eof: 3, probe: 4, close: 5, tick: 6 };

export function frame(stream, kind, value) {
    let body = Buffer.alloc(0);
    if (kind === 'start') body = Buffer.from(JSON.stringify(value));
    else if (kind === 'bytes') body = value;
    else if (kind === 'tick') { body = Buffer.alloc(8); body.writeDoubleLE(value); }
    const head = Buffer.alloc(9);
    head.writeUInt32LE(5 + body.length, 0);
    head.writeUInt32LE(stream, 4);
    head.writeUInt8(KINDS[kind], 8);
    return Buffer.concat([head, body]);
}

export const executable = process.env.STREAM_CORE_EXE || path.join(
    process.env.CARGO_TARGET_DIR || fileURLToPath(new URL('../target', import.meta.url)),
    'release', process.platform === 'win32' ? 'chat_stream_core.exe' : 'chat_stream_core');
