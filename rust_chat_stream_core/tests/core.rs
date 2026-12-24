//! 语义细节由 `replay/compare.mjs` 与 JS 对照；这里只测 JS 没有对应物的部分：
//! 背压、公平、隔离、失败，以及几条容易回退的协议细节。

use chat_stream_core::host::{pump, run, Clock, Command, Output};
use chat_stream_core::js::{parse, u, Value};
use chat_stream_core::machine::{Event, Machine, Op, MAX_LINE_BYTES};
use std::pin::Pin;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, ReadBuf};
use tokio::sync::mpsc::{channel, Receiver};
use tokio::time::{timeout, Instant};

fn start(id: &str) -> Value {
    parse(&u(&format!(
        r#"{{"messageId":"{id}","operationId":"op","since":1,"enabled":false,"history":[],"config":{{}},
        "context":{{"agentId":"a","topicId":"{id}"}}}}"#
    )))
    .unwrap()
}

fn terminal(events: &[Event]) -> &str {
    match events.last() {
        Some(Event::Packet(json)) if !json.contains("stream-batch") => json,
        other => panic!("没有终稿：{other:?}"),
    }
}

fn packets(events: Vec<Event>) -> usize {
    events.iter().filter(|event| matches!(event, Event::Packet(_))).count()
}

#[test]
fn surrogate_halves_split_across_chunks_join_in_the_terminal() {
    let mut machine = Machine::new(&start("m")).unwrap();
    machine.step(0.0, Op::Bytes(b"data: {\"content\":\"\\ud83d\"}\n\ndata: {\"content\":\"\\ude00\"}\n\n".to_vec()));
    machine.step(0.0, Op::Eof);
    let events = machine.take_events();
    assert!(matches!(&events[0], Event::Packet(json) if json.contains(r#""content":"\ud83d""#)));
    assert!(terminal(&events).contains(r#""content":"😀""#));
}

#[test]
fn sparse_chunks_go_out_directly_and_dense_chunks_wait_for_the_batch_timer() {
    let mut machine = Machine::new(&start("m")).unwrap();
    let chunk = || Op::Bytes(b"data: \"x\"\n".to_vec());
    machine.step(0.0, chunk());
    assert_eq!(packets(machine.take_events()), 1);
    machine.step(23.0, chunk());
    machine.step(24.0, chunk());
    assert_eq!((packets(machine.take_events()), machine.deadline()), (0, Some(35.0)));
    machine.fire();
    assert_eq!(packets(machine.take_events()), 1);
    machine.step(48.0, chunk());
    assert_eq!((packets(machine.take_events()), machine.deadline()), (1, None));
}

#[test]
fn an_endless_line_fails_with_the_received_text_instead_of_growing() {
    let mut machine = Machine::new(&start("m")).unwrap();
    machine.step(0.0, Op::Bytes(b"data: \"kept\"\ndata: \"".to_vec()));
    let block = vec![b'x'; 1024 * 1024];
    for _ in 0..=MAX_LINE_BYTES / block.len() {
        machine.read(0.0, &block);
    }
    assert!(machine.done());
    let events = machine.take_events();
    let end = terminal(&events);
    assert!(end.starts_with(r#"{"type":"error","error":"VCP流单行超过 64 MiB"#) && end.contains("kept\\n\\n> [!WARNING]"));
}

/// 永不结束的来源，记录被读走的字节数。
struct Flood(Arc<AtomicUsize>);

impl AsyncRead for Flood {
    fn poll_read(self: Pin<&mut Self>, _: &mut Context<'_>, buffer: &mut ReadBuf<'_>) -> Poll<std::io::Result<()>> {
        let line = b"data: {\"choices\":[{\"delta\":{\"content\":\"flood\"}}]}\n\n";
        while buffer.remaining() >= line.len() {
            buffer.put_slice(line);
            self.0.fetch_add(line.len(), Ordering::Relaxed);
        }
        Poll::Ready(Ok(()))
    }
}

fn flood(stream: u32, mailbox: usize, outbox: usize) -> (Arc<AtomicUsize>, Receiver<(u32, Output)>) {
    let read = Arc::new(AtomicUsize::new(0));
    let (commands, inbox) = channel(mailbox);
    let (out, outputs) = channel(outbox);
    tokio::spawn(run(stream, start(&format!("m{stream}")), Clock::Live(Instant::now()), inbox, out));
    tokio::spawn(pump(Flood(read.clone()), commands));
    (read, outputs)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_stalled_consumer_pauses_reading_and_resumes_later() {
    let (read, mut outputs) = flood(1, 4, 2);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let paused = read.load(Ordering::Relaxed);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(read.load(Ordering::Relaxed), paused, "输出停住后仍在读取");
    // 邮箱 4 份、处理中 1 份、已占位 1 份，每份至多 64 KiB
    assert!(paused <= 6 * 64 * 1024, "积压 {paused} 字节");
    for _ in 0..500 {
        outputs.recv().await.unwrap();
    }
    assert!(read.load(Ordering::Relaxed) > paused);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn flooding_streams_do_not_starve_a_quiet_one() {
    // 忙碌流多于线程数，输出立即被取走，因此它们始终可运行。
    for stream in 0..6 {
        let (_, mut outputs) = flood(stream, 4, 64);
        tokio::spawn(async move { while outputs.recv().await.is_some() {} });
    }
    let (commands, inbox) = channel(4);
    let (out, mut outputs) = channel(4);
    tokio::spawn(run(99, start("quiet"), Clock::Live(Instant::now()), inbox, out));
    let mut slowest = Duration::ZERO;
    for _ in 0..20 {
        tokio::time::sleep(Duration::from_millis(30)).await;
        let sent = Instant::now();
        let op = Some(Op::Bytes(b"data: \"tick\"\n".to_vec()));
        commands.send(Command { at: 0.0, op }).await.unwrap();
        timeout(Duration::from_secs(2), outputs.recv()).await.expect("安静的流被饿死").unwrap();
        slowest = slowest.max(sent.elapsed());
    }
    assert!(slowest < Duration::from_millis(500), "最慢 {slowest:?}");
}

#[tokio::test]
async fn an_invalid_start_is_reported_and_closing_the_mailbox_ends_without_a_terminal() {
    let (_commands, inbox) = channel(1);
    let (out, mut outputs) = channel(4);
    run(7, parse(&u("{}")).unwrap(), Clock::Replay, inbox, out.clone()).await;
    assert_eq!(outputs.recv().await, Some((7, Output::Failed("缺少 messageId".into()))));

    let (commands, inbox) = channel(1);
    commands.send(Command { at: 0.0, op: Some(Op::Bytes(b"data: \"x\"\n".to_vec())) }).await.unwrap();
    drop(commands);
    run(8, start("m"), Clock::Replay, inbox, out).await;
    assert!(matches!(outputs.recv().await, Some((8, Output::Event(Event::Packet(json)))) if json.contains("stream-batch")));
    assert_eq!(outputs.recv().await, None);
}
