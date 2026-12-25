//! 流式数据面进程。只经标准输入输出与主进程通信；主进程消失时输入关闭，随即退出。
//!
//! 输入帧（小端）：`u32 长度 | u32 流 | u8 操作 | 载荷`，长度从“流”算起。
//! 操作：1 开始(JSON) 2 字节 3 响应体结束 4 询问进度 5 关闭 6 推进时间(f64，仅 `--replay`)
//! 流 0 的“询问进度”问的是进程本身，由工作线程立即回应，不受重计算影响。
//! 输出帧：`u32 长度 | u32 流 | JSON`。流 0 的第一帧是握手，之后是对询问的回应。
//!
//! 参数：`--replay` 时间由帧给出；`--threads N`、`--heavy N`；
//! `probe` 逐行读入 JSON 字符串，输出工具返回边界与前置回执，供对照。

use chat_stream_core::host::{failure, run, Clock, Op, Packet, MAILBOX};
use chat_stream_core::js::{self, u, Value};
use chat_stream_core::regions::{leading_receipt, tool_return_boundary};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use tokio::sync::mpsc::error::TrySendError;
use tokio::sync::mpsc::{channel, Receiver, Sender};
use tokio::time::Instant;

const PROTOCOL: u32 = 2;
/// 构建时的源码指纹，由 build-runtime.js 写入；测试据此发现改了源码却没有重新构建。
const SOURCE: &str = match option_env!("CHAT_STREAM_CORE_SOURCE") {
    Some(source) => source,
    None => "",
};
const MAX_FRAME: usize = 16 * 1024 * 1024;
/// 一次写出的上限；写不动时最多再积压 `OUTPUT_QUEUE` 个包。
const WRITE_BYTES: usize = 256 * 1024;
const OUTPUT_QUEUE: usize = 64;

fn main() -> io::Result<()> {
    // 默认的崩溃信息可能带出正文片段，只留位置。
    std::panic::set_hook(Box::new(|info| {
        if let Some(at) = info.location() {
            eprintln!("panic at {}:{}", at.file(), at.line());
        }
    }));
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "probe") {
        return probe();
    }
    let number = |name: &str, default: usize| {
        let at = args.iter().position(|arg| arg == name);
        at.and_then(|i| args.get(i + 1)?.parse().ok()).filter(|n| *n > 0).unwrap_or(default)
    };
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(number("--threads", 2))
        .max_blocking_threads(number("--heavy", 2))
        .enable_time()
        .build()?;
    let clock = if args.iter().any(|arg| arg == "--replay") { Clock::Replay } else { Clock::Live(Instant::now()) };
    let (out, packets) = channel(OUTPUT_QUEUE);
    let writer = std::thread::spawn(move || write_packets(packets));
    let result = read_frames(&runtime, clock, &out);
    if matches!(clock, Clock::Live(_)) {
        // 主进程已不在，剩下的结果没有人要。
        std::process::exit(i32::from(result.is_err()));
    }
    drop(out);
    writer.join().map_err(|_| io::Error::other("输出线程异常退出"))??;
    result
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

/// 所有流共用一根标准输入，因此这里从不等待某一条流。
fn read_frames(runtime: &tokio::runtime::Runtime, clock: Clock, out: &Sender<Packet>) -> io::Result<()> {
    let mut input = BufReader::with_capacity(256 * 1024, io::stdin());
    let mut streams: HashMap<u32, Sender<Op>> = HashMap::new();
    loop {
        let mut head = [0; 9];
        match input.read_exact(&mut head) {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            other => other?,
        }
        let word = |at: usize| u32::from_le_bytes([head[at], head[at + 1], head[at + 2], head[at + 3]]);
        let (length, stream) = (word(0) as usize, word(4));
        if !(5..=MAX_FRAME).contains(&length) {
            return Err(invalid("帧长度无效"));
        }
        let mut body = vec![0; length - 5];
        input.read_exact(&mut body)?;
        let op = match head[8] {
            1 => {
                let text = String::from_utf8(body).map_err(|_| invalid("开始帧不是 UTF-8"))?;
                let start = js::parse(&u(&text)).map_err(|_| invalid("开始帧不是 JSON"))?;
                streams.retain(|_, mailbox| !mailbox.is_closed());
                let (mailbox, commands) = channel(MAILBOX);
                if streams.insert(stream, mailbox).is_some() {
                    return Err(invalid("流编号重复"));
                }
                runtime.spawn(run(stream, start, clock, commands, out.clone()));
                continue;
            }
            2 => Op::Bytes(body),
            3 => Op::End,
            4 if stream == 0 => {
                let out = out.clone();
                runtime.spawn(async move { out.send((0, "{\"alive\":true}".into())).await });
                continue;
            }
            4 => Op::Probe,
            5 => {
                streams.remove(&stream);
                continue;
            }
            6 if body.len() == 8 => Op::Tick(f64::from_le_bytes(body.try_into().unwrap())),
            _ => return Err(invalid("未知操作或载荷不完整")),
        };
        // 流已结束或已关闭：迟到的输入忽略。
        let Some(mailbox) = streams.get(&stream) else { continue };
        if let Clock::Replay = clock {
            let _ = mailbox.blocking_send(op);
        } else if let Err(TrySendError::Full(_)) = mailbox.try_send(op) {
            streams.remove(&stream);
            let out = out.clone();
            runtime.spawn(async move { out.send((stream, failure("邮箱已满"))).await });
        }
    }
}

fn write_packets(mut packets: Receiver<Packet>) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    let mut buffer = Vec::new();
    let hello = format!("{{\"protocol\":{PROTOCOL},\"version\":\"{}\",\"source\":\"{SOURCE}\"}}", env!("CARGO_PKG_VERSION"));
    let mut next: Option<Packet> = Some((0, hello));
    while let Some((stream, packet)) = next {
        let length = u32::try_from(packet.len() + 4).map_err(|_| invalid("输出帧过长"))?;
        buffer.extend_from_slice(&length.to_le_bytes());
        buffer.extend_from_slice(&stream.to_le_bytes());
        buffer.extend_from_slice(packet.as_bytes());
        next = if buffer.len() < WRITE_BYTES { packets.try_recv().ok() } else { None };
        if next.is_none() {
            stdout.write_all(&buffer)?;
            stdout.flush()?;
            buffer.clear();
            buffer.shrink_to(WRITE_BYTES);
            next = packets.blocking_recv();
        }
    }
    Ok(())
}

fn probe() -> io::Result<()> {
    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let Ok(Value::Str(text)) = js::parse(&u(&line?)) else { return Err(invalid("不是 JSON 字符串")) };
        let receipt = leading_receipt(&text).map_or("null".into(), |(_, end)| end.to_string());
        writeln!(out, "[{},{receipt}]", tool_return_boundary(&text))?;
    }
    out.flush()
}
