//! 语义由 `replay/compare.mjs` 与 JS 对照；这里只测 JS 没有对应物的部分：背压、公平、隔离和明确失败。

use chat_stream_core::host::{run, Clock, Op, MAILBOX};
use chat_stream_core::js::{parse, u, Value};
use chat_stream_core::machine::{Abandon, Machine, MAX_LINE_BYTES};
use std::time::Duration;
use tokio::sync::mpsc::channel;
use tokio::time::{timeout, Instant};

const WAIT: Duration = Duration::from_secs(20);

fn start() -> Value {
    parse(&u(r#"{"limit":null,"base":0}"#)).unwrap()
}

fn chunk(text: &str) -> Vec<u8> {
    format!("data: {{\"choices\":[{{\"index\":0,\"delta\":{{\"content\":\"{text}\"}}}}]}}\n\n").into_bytes()
}

#[test]
fn surrogate_halves_from_two_chunks_join() {
    let mut machine = Machine::new(&start());
    for part in ["x", "\\ud83d", "\\ude00"] {
        machine.read(0.0, &chunk(part)).unwrap();
    }
    machine.end(0.0).unwrap();
    let packets = machine.take_packets();
    assert!(packets.iter().any(|p| p.contains("\"items\":[\"😀\"]")), "{packets:?}");
    assert!(packets.last().unwrap().contains("\"text\":\"x😀\""));
}

#[test]
fn a_line_without_end_is_abandoned_instead_of_growing() {
    let mut machine = Machine::new(&start());
    let filler = vec![b'x'; 1024 * 1024];
    let result = (0..=MAX_LINE_BYTES / filler.len()).try_for_each(|_| machine.read(0.0, &filler));
    assert_eq!(result, Err(Abandon("单行超过 8 MiB")));
}

#[test]
fn unfinished_calls_report_restorable_state_with_bounded_total() {
    let mut machine = Machine::new(&start());
    let part = format!(
        "data: {{\"choices\":[{{\"index\":0,\"delta\":{{\"tool_calls\":[{{\"index\":0,\"id\":\"c\",\"function\":{{\"name\":\"f\",\"arguments\":\"{}\"}}}}]}}}}]}}\n\n",
        "a".repeat(8192)
    );
    let (mut states, mut read) = (0, 0);
    for step in 0..512 {
        machine.read(f64::from(step) * 100.0, part.as_bytes()).unwrap();
        read += part.len();
        states += machine.take_packets().iter().filter(|p| p.contains("\"state\":")).map(String::len).sum::<usize>();
    }
    assert!(states > 0);
    assert!(states < 3 * read, "状态总量 {states} 随收到的 {read} 线性增长");
}

#[test]
fn each_step_scans_at_most_once_and_ends_the_same() {
    let receipt = chunk("\\n[[VCP调用结果信息汇总:\\nok\\nVCP调用结果结束]]\\n");
    let bytes = receipt.repeat(20);
    let (mut whole, mut stepped) = (Machine::new(&start()), Machine::new(&start()));
    whole.read(0.0, &bytes).unwrap();
    stepped.push_bytes(&bytes);
    let mut steps = 1;
    while stepped.step(0.0).unwrap() {
        steps += 1;
    }
    assert!(steps >= 20, "只分了 {steps} 步");
    whole.end(0.0).unwrap();
    stepped.end(0.0).unwrap();
    assert_eq!(whole.take_packets(), stepped.take_packets());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_blocked_reader_stops_every_stage_and_loses_nothing() {
    let (out, mut packets) = channel(1);
    let (mailbox, commands) = channel(4);
    tokio::spawn(run(1, start(), Clock::Live(Instant::now()), commands, out));
    let mut accepted = 0;
    // 没人读输出：邮箱很快装满，之后一直送不进去。
    while timeout(Duration::from_millis(300), mailbox.send(Op::Bytes(chunk("y").repeat(40)))).await.is_ok() {
        accepted += 1;
        assert!(accepted < 32, "没有背压");
    }
    let reader = tokio::spawn(async move {
        let mut last = String::new();
        while let Some((_, packet)) = packets.recv().await {
            last = packet;
        }
        last
    });
    timeout(WAIT, mailbox.send(Op::End)).await.unwrap().unwrap();
    let last = timeout(WAIT, reader).await.unwrap().unwrap();
    assert!(last.contains(&format!("\"text\":\"{}\"", "y".repeat(accepted * 40))));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn short_replies_are_not_starved_by_long_receipts() {
    let (out, mut packets) = channel(64);
    let began = Instant::now();
    let receipt = format!("[[VCP调用结果信息汇总:{}VCP调用结果结束]]", "长".repeat(60_000));
    let mut keep = Vec::new();
    for stream in 0..6 {
        let (mailbox, commands) = channel(MAILBOX);
        tokio::spawn(run(stream, start(), Clock::Live(began), commands, out.clone()));
        for _ in 0..12 {
            mailbox.send(Op::Bytes(chunk(&receipt))).await.unwrap();
        }
        keep.push(mailbox);
    }
    let (short, commands) = channel(MAILBOX);
    tokio::spawn(run(99, start(), Clock::Live(began), commands, out));
    short.send(Op::Bytes(chunk("短"))).await.unwrap();
    short.send(Op::End).await.unwrap();
    let mut before = 0;
    timeout(WAIT, async {
        while let Some((stream, packet)) = packets.recv().await {
            if stream == 99 && packet.contains("\"end\":") {
                return;
            }
            before += 1;
        }
        panic!("短回复没有终稿");
    })
    .await
    .unwrap();
    assert!(before < 72, "短回复排在全部长回执之后");
}

#[tokio::test]
async fn one_failing_stream_reports_and_leaves_others_alone() {
    let (out, mut packets) = channel(64);
    let (bad, bad_commands) = channel(MAILBOX);
    let (good, good_commands) = channel(MAILBOX);
    let clock = Clock::Live(Instant::now());
    tokio::spawn(run(1, start(), clock, bad_commands, out.clone()));
    tokio::spawn(run(2, start(), clock, good_commands, out));
    let deep = format!("data: {}\n", "[".repeat(100_000));
    bad.send(Op::Bytes(deep.into_bytes())).await.unwrap();
    good.send(Op::Bytes(chunk("好"))).await.unwrap();
    good.send(Op::End).await.unwrap();
    let (mut failed, mut ended) = (false, false);
    while let Some((stream, packet)) = timeout(WAIT, packets.recv()).await.unwrap() {
        failed |= stream == 1 && packet.contains("\"fail\":");
        ended |= stream == 2 && packet.contains("\"end\":");
    }
    assert!(failed && ended);
}
