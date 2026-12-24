//! 影子回放工具。标准输入为二进制帧，标准输出为 JSON 行：`{"stream":1,"event":"packet","data":{...}}`。
//!
//! 帧（小端）：`u32 长度 | u32 流 | u8 操作 | f64 毫秒时刻 | 载荷`，长度从“流”算起。
//! 操作：1 开始(JSON) 2 字节 3 结束 4 读取失败(文本) 5 请求失败(文本) 6 HTTP 错误(u16 状态+正文)
//!       7 排队(u8) 8 接力被拒 9 停止 10 仅推进时间
//!
//! 参数：`--live` 用真实时钟（默认用帧内时刻），`--threads N`，`--mailbox N`；
//! `probe` 逐行读入 `{"text"}` 或 `{"history","systemPrompt"}`，直接比对边界与估算规则。
//!
//! 所有流共用一根标准输入，某条流的邮箱满了会连带暂停其他流的输入；应用内每条流应各用一个 `host::pump`。

use chat_stream_core::budget::{measure, prefix_tokens};
use chat_stream_core::host::{run, Clock, Command, Output};
use chat_stream_core::js::{self, u, Value};
use chat_stream_core::machine::{Event, Op};
use chat_stream_core::regions::{leading_receipt, tool_return_boundary};
use std::collections::HashMap;
use std::io::{self, BufRead, Write};
use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc::{channel, Receiver, Sender};
use tokio::time::Instant;

const MAX_FRAME: usize = 64 * 1024 * 1024;

fn main() -> io::Result<()> {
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
        .enable_time()
        .build()?;
    runtime.block_on(replay(args.iter().any(|arg| arg == "--live"), number("--mailbox", 32)))
}

fn invalid(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

async fn replay(live: bool, capacity: usize) -> io::Result<()> {
    let clock = if live { Clock::Live(Instant::now()) } else { Clock::Replay };
    let (out, outputs) = channel(256);
    let writer = tokio::spawn(write_outputs(outputs));
    let result = read_frames(clock, capacity, &out).await;
    drop(out);
    writer.await.map_err(io::Error::other)??;
    result
}

async fn read_frames(clock: Clock, capacity: usize, out: &Sender<(u32, Output)>) -> io::Result<()> {
    let mut input = BufReader::with_capacity(256 * 1024, tokio::io::stdin());
    let mut streams: HashMap<u32, Sender<Command>> = HashMap::new();
    loop {
        let length = match input.read_u32_le().await {
            Ok(n) => n as usize,
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(()),
            Err(error) => return Err(error),
        };
        if !(13..=MAX_FRAME).contains(&length) {
            return Err(invalid("帧长度无效"));
        }
        let stream = input.read_u32_le().await?;
        let kind = input.read_u8().await?;
        let at = input.read_f64_le().await?;
        let mut body = vec![0; length - 13];
        input.read_exact(&mut body).await?;
        let text = |body: Vec<u8>| String::from_utf8(body).map_err(|_| invalid("载荷不是 UTF-8"));
        let op = match kind {
            1 => {
                let start = js::parse(&u(&text(body)?)).ok_or_else(|| invalid("开始帧不是 JSON"))?;
                if streams.get(&stream).is_some_and(|mailbox| !mailbox.is_closed()) {
                    return Err(invalid("流编号重复"));
                }
                let (mailbox, commands) = channel(capacity);
                streams.insert(stream, mailbox);
                tokio::spawn(run(stream, start, clock, commands, out.clone()));
                continue;
            }
            2 => Some(Op::Bytes(body)),
            3 => Some(Op::Eof),
            4 => Some(Op::ReadError(text(body)?)),
            5 => Some(Op::RequestError(text(body)?)),
            6 if body.len() >= 2 => {
                Some(Op::HttpError { status: u16::from_le_bytes([body[0], body[1]]), body: body.split_off(2) })
            }
            7 if body.len() == 1 => Some(Op::Queue(body[0] != 0)),
            8 => Some(Op::Settle),
            9 => Some(Op::Cancel),
            10 => None,
            _ => return Err(invalid("未知操作或载荷不完整")),
        };
        let mailbox = streams.get(&stream).ok_or_else(|| invalid("流尚未开始"))?;
        // 流已结束时邮箱关闭，迟到的输入按 JS 一样忽略。
        let _ = mailbox.send(Command { at, op }).await;
    }
}

async fn write_outputs(mut outputs: Receiver<(u32, Output)>) -> io::Result<()> {
    let mut stdout = tokio::io::stdout();
    let mut batch = Vec::new();
    while outputs.recv_many(&mut batch, 64).await > 0 {
        let mut text = String::new();
        for (stream, output) in batch.drain(..) {
            let (event, data) = match output {
                Output::Event(Event::Packet(json)) => ("packet", json),
                Output::Event(Event::Snapshot(json)) => ("snapshot", json),
                Output::Event(Event::Compression(needed)) => ("compression", needed.to_string()),
                Output::Event(Event::Relay) => ("relay", "null".into()),
                Output::Event(Event::Dropped) => ("dropped", "null".into()),
                Output::Failed(reason) => ("failed", js::stringify(&Value::Str(u(&reason)))),
            };
            text.push_str(&format!("{{\"stream\":{stream},\"event\":\"{event}\",\"data\":"));
            text.push_str(&data);
            text.push_str("}\n");
        }
        stdout.write_all(text.as_bytes()).await?;
        stdout.flush().await?;
    }
    Ok(())
}

fn probe() -> io::Result<()> {
    let mut out = io::BufWriter::new(io::stdout().lock());
    for line in io::stdin().lock().lines() {
        let input = js::parse(&u(&line?)).ok_or_else(|| invalid("不是 JSON"))?;
        if let Some(text) = input.get("text").and_then(Value::as_str) {
            let receipt = leading_receipt(text).map_or("null".into(), |end| end.to_string());
            writeln!(out, "[{},{receipt}]", tool_return_boundary(text))?;
        } else {
            let history = input.get("history").and_then(Value::as_arr).ok_or_else(|| invalid("缺少 history"))?;
            let size = measure(history, input.get("systemPrompt"));
            let numbers = [size.total, size.fixed, prefix_tokens(history)].map(Value::Num).to_vec();
            writeln!(out, "{}", js::stringify(&Value::Arr(numbers)))?;
        }
    }
    out.flush()
}
