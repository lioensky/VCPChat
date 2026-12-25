'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * Rust 流式数据面进程的客户端，设计见 docs/VChat-Stream-Core-P5-Rust.md。
 * 只管进程、帧和额度，不解释内容。进程出任何问题都通知每条流各自接续，并记一条警告（不含正文）。
 */
const PROTOCOL = 2;
const OP = Object.freeze({ START: 1, BYTES: 2, END: 3, PROBE: 4, CLOSE: 5 });
// 每条流最多有这么多字节、这么多帧还没被读走；到了就暂停读取网络。帧数须小于 Rust 侧的邮箱容量（256）。
const WINDOW_BYTES = 256 * 1024;
const WINDOW_FRAMES = 128;
const MAX_CHUNK = 64 * 1024;
// 所有回复合计最多有这么多字节还没被确认交出，主进程和 Rust 各留一份。只有积压超过一个窗口的回复会因此暂停，
// 其中始终有一条可以继续，所以不会互相等死；它若这么久没有收到数据，就轮到下一条。
const TOTAL_BYTES = 16 * 1024 * 1024;
const TURN_MS = 2000;
const RESTART_DELAYS_MS = [1000, 5000, 30_000, 60_000];
const MAX_FAILURES = 5; // 连续失败这么多次后，本次运行不再重试
const STABLE_MS = 60_000;
const START_TIMEOUT_MS = 10_000;

function resolveBinary(platform = process.platform, arch = process.arch, from = __dirname) {
    const name = platform === 'win32' ? 'chat_stream_core.exe' : 'chat_stream_core';
    // 可执行文件不能从 asar 里启动，随包时位于 app.asar.unpacked。
    const root = from.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`);
    return path.join(root, 'bin', `${platform}-${arch}`, name);
}

function createStreamCoreClient({
    binaryPath = resolveBinary(), args = [], logger = console, watchMs = 1000, strikes = 4,
    restartDelays = RESTART_DELAYS_MS, startTimeoutMs = START_TIMEOUT_MS, totalBytes = TOTAL_BYTES,
} = {}) {
    const streams = new Map(); // 流编号 → 流
    let child = null, ready = false, disabled = null, stopping = false;
    let nextId = 0, opened = 0, failures = 0, notBefore = 0, readyAt = 0;
    let queue = [], scheduled = false;
    let watch = null, lastTick = 0, startTimer = null, silent = 0;
    let unsent = 0, turn = null; // 合计在途字节；超出上限时轮到继续读取的那一条
    const parked = new Set(); // 因合计上限而暂停的流

    const warn = message => logger.warn(`[StreamCore] ${message}`);
    /** 本次运行不再使用：重启也不会好。 */
    function disable(reason) {
        if (disabled) return;
        disabled = reason;
        warn(`${reason}，回复改由 JS 处理`);
    }

    function ensure() {
        if (child || disabled || stopping || Date.now() < notBefore) return;
        if (!fs.existsSync(binaryPath)) {
            disable(`没有适用于 ${process.platform}-${process.arch} 的流式数据面程序`);
            return;
        }
        let proc;
        try { proc = spawn(binaryPath, args, { cwd: path.dirname(binaryPath), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
        catch (error) { failed(null, `启动失败（${error.code || error.name}）`); return; }
        child = proc;
        proc.on('error', error => failed(proc, `进程出错（${error.code || error.name}）`));
        proc.on('exit', (code, signal) => failed(proc, `进程退出（${signal || code}）`));
        proc.stdin.on('error', error => failed(proc, `写入失败（${error.code || error.name}）`));
        proc.stderr.on('data', data => logger.info?.(`[StreamCore] ${String(data).trim().slice(0, 500)}`));
        for (const handle of [proc, ...proc.stdio]) handle.unref?.(); // 不拖住应用退出；应用退出后输入关闭，它自己也会退出
        const parse = createFrameReader((id, packet) => receive(proc, id, packet));
        proc.stdout.on('data', data => {
            if (child !== proc) return;
            try { parse(data); }
            catch (error) { failed(proc, `输出无法解析（${error.name}）`); }
        });
        startTimer = setTimeout(() => failed(proc, '启动超时'), startTimeoutMs);
        startTimer.unref?.();
    }

    function failed(proc, reason) {
        if (child !== proc) return;
        clearTimeout(startTimer);
        clearInterval(watch);
        child = watch = null;
        if (ready && Date.now() - readyAt >= STABLE_MS) failures = 0;
        ready = false;
        queue = [];
        proc?.kill();
        if (stopping) return;
        notBefore = Date.now() + restartDelays[Math.min(failures++, restartDelays.length - 1)];
        const affected = [...streams.values()];
        streams.clear();
        parked.clear();
        unsent = 0;
        turn = null;
        warn(`${reason}，${affected.length} 条回复改由 JS 接续`);
        if (failures >= MAX_FAILURES) disable('流式数据面连续失败');
        for (const stream of affected) stream.fail(reason);
    }

    function receive(proc, id, packet) {
        if (child !== proc) return;
        silent = 0;
        if (id === 0) {
            if (ready) return; // 对询问的回应
            clearTimeout(startTimer);
            if (packet.protocol !== PROTOCOL) {
                disable(`流式数据面版本不符（需要 ${PROTOCOL}，得到 ${packet.protocol}）`);
                child = null;
                proc.kill();
                return;
            }
            ready = true;
            readyAt = Date.now();
            return;
        }
        streams.get(id)?.receive(packet);
    }

    // 同一轮事件里各条流的帧合成一次写入。
    function post(id, op, body = null) {
        const head = Buffer.allocUnsafe(9);
        head.writeUInt32LE(5 + (body?.length ?? 0), 0);
        head.writeUInt32LE(id, 4);
        head[8] = op;
        queue.push(head);
        if (body?.length) queue.push(body);
        if (scheduled) return;
        scheduled = true;
        setImmediate(() => {
            scheduled = false;
            if (!child || !queue.length) return;
            const data = Buffer.concat(queue);
            queue = [];
            child.stdin.write(data);
        });
    }

    /** 总量超出上限时，积压多的回复轮流读取。 */
    function mayRead(stream) {
        if (unsent < totalBytes || stream.unsent < WINDOW_BYTES) return true;
        if (turn !== stream && (!turn || turn.unsent < WINDOW_BYTES || performance.now() - turn.fedAt > TURN_MS)) {
            turn = stream;
            stream.fedAt = performance.now();
        }
        return turn === stream;
    }
    function wake() {
        for (const stream of parked) if (mayRead(stream)) { parked.delete(stream); stream.room(); }
    }

    /**
     * 一条流迟迟没有进展就只放弃这一条；连对进程本身的询问也没有回应，才当作整个进程卡死。
     * 主进程自己卡住时计时不准，那一次不算。
     */
    function tick() {
        const now = performance.now(), late = now - lastTick > 2 * watchMs;
        lastTick = now;
        if (!streams.size) { clearInterval(watch); watch = null; return; }
        silent = late ? 0 : silent + 1;
        if (silent > strikes) { failed(child, '进程没有响应'); return; }
        post(0, OP.PROBE);
        for (const stream of [...streams.values()]) {
            if (!stream.waiting || stream.progressed || late) stream.strikes = 0;
            // 进程也没有回应时，留给上面判断。
            else if (++stream.strikes >= strikes && silent <= 1) { stream.abandon('没有进展'); continue; }
            stream.progressed = false;
            if (stream.waiting) post(stream.id, OP.PROBE);
        }
        wake();
    }

    /** onPacket 收到一个包；onRoom 可以继续读取；onFail 之后这条流不再有任何回调。没有就绪时返回 null。 */
    function open(start, { onPacket, onFail, onRoom = () => {} }) {
        if (!ready) return null;
        nextId = nextId % 0xffffffff + 1;
        const id = nextId;
        let pushed = 0, read = 0, sent = 0, ended = false;
        const frames = []; // 未读走的各帧的结束偏移
        const settle = target => { unsent -= target - sent; sent = target; };
        const drop = () => {
            if (!streams.delete(id)) return false;
            settle(pushed);
            parked.delete(stream);
            if (turn === stream) turn = null;
            wake();
            return true;
        };
        const stream = {
            id, strikes: 0, progressed: true, fedAt: 0, room: onRoom,
            get unsent() { return pushed - sent; },
            get waiting() { return ended || read < pushed; },
            /** 返回 false 时调用方应暂停读取，等下一个包或 onRoom 再问。 */
            mayRead() {
                if (pushed - read >= WINDOW_BYTES || frames.length >= WINDOW_FRAMES) return false;
                if (mayRead(stream)) return true;
                parked.add(stream);
                return false;
            },
            bytes(data) {
                if (!streams.has(id)) return;
                stream.fedAt = performance.now();
                unsent += data.length;
                for (let at = 0; at < data.length; at += MAX_CHUNK) {
                    const part = data.subarray(at, at + MAX_CHUNK);
                    pushed += part.length;
                    frames.push(pushed);
                    post(id, OP.BYTES, part);
                }
            },
            end() { ended = true; post(id, OP.END); },
            close() { if (drop() && child) post(id, OP.CLOSE); },
            fail: onFail,
            /** 只放弃这一条，其他回复不受影响。 */
            abandon(reason) {
                stream.close();
                warn(`一条回复无法继续（${reason}），改由 JS 接续`);
                onFail(reason);
            },
            receive(packet) {
                stream.progressed = true;
                if (packet.fail) { stream.abandon(packet.fail); return; }
                if (packet.read > read) read = packet.read;
                while (frames[0] <= read) frames.shift();
                if (packet.sent > sent) { settle(packet.sent); wake(); }
                if (packet.end || packet.error !== undefined) drop();
                onPacket(packet);
            },
        };
        streams.set(id, stream);
        opened++;
        post(id, OP.START, Buffer.from(JSON.stringify(start)));
        if (!watch) {
            lastTick = performance.now();
            silent = 0;
            watch = setInterval(tick, watchMs);
            watch.unref?.();
        }
        return stream;
    }

    return Object.freeze({
        ensure, open,
        get ready() { return ready; },
        get disabled() { return disabled; },
        get pid() { return child?.pid ?? null; },
        get active() { return streams.size; },
        /** 所有回复合计还没被确认交出的字节数。 */
        get unsent() { return unsent; },
        /** 启动以来交给它处理的回复数。 */
        get opened() { return opened; },
        /** 关闭输入，进程自行退出；最多等 1 秒。 */
        async stop() {
            stopping = true;
            const proc = child;
            if (!proc) return;
            const exited = new Promise(resolve => proc.once('exit', resolve));
            proc.stdin.end();
            let timer;
            await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, 1000); })]);
            clearTimeout(timer);
            proc.kill();
        },
        forceStop() { stopping = true; child?.kill(); },
    });
}

/** `u32 长度 | u32 流 | JSON`。大包跨很多次读取时只拼一次。 */
function createFrameReader(onFrame) {
    let parts = [], size = 0, need = 8;
    return data => {
        parts.push(data);
        size += data.length;
        if (size < need) return;
        let buffer = parts.length === 1 ? parts[0] : Buffer.concat(parts);
        let at = 0;
        for (;;) {
            const left = buffer.length - at;
            need = left < 4 ? 8 : 4 + buffer.readUInt32LE(at);
            if (left < 8 || left < need) break;
            const id = buffer.readUInt32LE(at + 4);
            const packet = JSON.parse(buffer.toString('utf8', at + 8, at + need));
            at += need;
            onFrame(id, packet);
        }
        buffer = buffer.subarray(at);
        parts = buffer.length ? [buffer] : [];
        size = buffer.length;
    };
}

module.exports = { createStreamCoreClient, createFrameReader, resolveBinary, PROTOCOL, WINDOW_BYTES, WINDOW_FRAMES, TOTAL_BYTES };
