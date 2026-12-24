// src/main.rs 的输入帧编码。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KINDS = { start: 1, bytes: 2, eof: 3, readError: 4, requestError: 5, httpError: 6, queue: 7, settle: 8, cancel: 9, tick: 10 };

export function frame(stream, at, kind, value) {
    let body = Buffer.alloc(0);
    if (kind === 'start') body = Buffer.from(JSON.stringify(value));
    else if (kind === 'bytes') body = value;
    else if (kind === 'readError' || kind === 'requestError') body = Buffer.from(value);
    else if (kind === 'queue') body = Buffer.from([value ? 1 : 0]);
    else if (kind === 'httpError') {
        body = Buffer.concat([Buffer.alloc(2), Buffer.from(value.body)]);
        body.writeUInt16LE(value.status);
    }
    const head = Buffer.alloc(17);
    head.writeUInt32LE(13 + body.length, 0);
    head.writeUInt32LE(stream, 4);
    head.writeUInt8(KINDS[kind], 8);
    head.writeDoubleLE(at, 9);
    return Buffer.concat([head, body]);
}

export const executable = path.join(
    process.env.CARGO_TARGET_DIR || fileURLToPath(new URL('../target', import.meta.url)),
    'release', process.platform === 'win32' ? 'chat_stream_core.exe' : 'chat_stream_core');
