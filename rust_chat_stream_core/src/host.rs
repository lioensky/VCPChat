//! N 条流共用少量线程：每条流一个任务和一个有界邮箱。
//!
//! 背压逐级回传：标准输出写不动 → 流任务停 → 不再报告读到哪里 → 主进程额度用完，暂停读取网络。
//! 每处理一小片、每扫描一次正文就让出线程，长回执不会独占；要扫描整段长正文的片交给独立的重计算池。

use crate::js::Value;
use crate::machine::{Abandon, Machine};
use std::time::Duration;
use tokio::sync::mpsc::{Receiver, Sender};
use tokio::time::Instant;

/// 每轮最多处理的字节数，也是公平配额。
pub const SLICE_BYTES: usize = 16 * 1024;
/// 每条流的邮箱容量。主进程的额度更小，正常情况下不会满；满了说明对方不守约定，这条流明确失败。
pub const MAILBOX: usize = 256;
/// 没有内容要送时，读过这么多才单独报告一次。
const REPORT_BYTES: u64 = 64 * 1024;
const REPORT_FRAMES: usize = 32;
/// 一片里要扫描很多次时，隔这么久报告一次还在工作。
const ALIVE_EVERY: Duration = Duration::from_millis(500);

#[derive(Clone, Copy)]
pub enum Clock {
    /// 时间只由 [`Op::Tick`] 推进，回放结果可复现。
    Replay,
    Live(Instant),
}

pub enum Op {
    Bytes(Vec<u8>),
    End,
    /// 立即报告读到哪里；主进程据此判断这条流是否还在工作。
    Probe,
    Tick(f64),
}

/// 流编号与一个 JSON 对象。
pub type Packet = (u32, String);

pub fn failure(reason: &str) -> String {
    let mut out = String::from("{\"fail\":");
    crate::js::write_str(&mut out, &crate::js::u(reason));
    out.push('}');
    out
}

/// 运行到终稿或邮箱关闭。邮箱提前关闭等于主进程已自行收尾，不产出终稿。
pub async fn run(stream: u32, start: Value, clock: Clock, mailbox: Receiver<Op>, out: Sender<Packet>) {
    // 单独成任务，状态机出错时只影响这一条流，并且一定有回报。
    let reason = match tokio::spawn(drive(stream, Machine::new(&start), clock, mailbox, out.clone())).await {
        Ok(Ok(())) => return,
        Ok(Err(Abandon(reason))) => reason,
        Err(_) => "流状态机异常退出",
    };
    let _ = out.send((stream, failure(reason))).await;
}

async fn drive(stream: u32, mut machine: Machine, clock: Clock, mut mailbox: Receiver<Op>, out: Sender<Packet>) -> Result<(), Abandon> {
    let mut now = 0.0;
    let mut frames = 0;
    while !machine.done() {
        let op = match (clock, machine.deadline()) {
            (Clock::Live(epoch), Some(at)) => {
                let wake = epoch + Duration::from_secs_f64(at / 1000.0);
                tokio::select! {
                    biased;
                    () = tokio::time::sleep_until(wake) => None,
                    op = mailbox.recv() => Some(op),
                }
            }
            _ => Some(mailbox.recv().await),
        };
        if let Clock::Live(epoch) = clock {
            now = epoch.elapsed().as_secs_f64() * 1000.0;
        }
        match op {
            None => machine.fire(),
            Some(None) => return Ok(()),
            Some(Some(Op::Bytes(bytes))) => {
                frames += 1;
                for slice in bytes.chunks(SLICE_BYTES) {
                    let heavy = machine.is_heavy(slice);
                    machine.push_bytes(slice);
                    let mut reported = Instant::now();
                    loop {
                        let more = if heavy {
                            let work = tokio::task::spawn_blocking(move || machine.step(now).map(|more| (machine, more)));
                            let (back, more) = work.await.map_err(|_| Abandon("流状态机异常退出"))??;
                            machine = back;
                            more
                        } else {
                            machine.step(now)?
                        };
                        // 主进程已放弃这条流，不再占用计算池。回放在输入结束后仍要算完。
                        if matches!(clock, Clock::Live(_)) && mailbox.is_closed() {
                            return Ok(());
                        }
                        if more && matches!(clock, Clock::Live(_)) && reported.elapsed() >= ALIVE_EVERY {
                            machine.acknowledge();
                            reported = Instant::now();
                        }
                        if !send(stream, &mut machine, &out, &mut frames).await {
                            return Ok(());
                        }
                        tokio::task::yield_now().await;
                        if !more {
                            break;
                        }
                    }
                }
                if machine.unacknowledged() >= REPORT_BYTES || frames >= REPORT_FRAMES {
                    machine.acknowledge();
                }
            }
            Some(Some(Op::End)) => {
                let work = tokio::task::spawn_blocking(move || machine.end(now).map(|()| machine));
                machine = work.await.map_err(|_| Abandon("流状态机异常退出"))??;
            }
            Some(Some(Op::Probe)) => machine.acknowledge(),
            Some(Some(Op::Tick(at))) => {
                while machine.deadline().is_some_and(|due| due <= at) {
                    machine.fire();
                }
                now = at;
            }
        }
        if !send(stream, &mut machine, &out, &mut frames).await {
            return Ok(());
        }
    }
    Ok(())
}

async fn send(stream: u32, machine: &mut Machine, out: &Sender<Packet>, frames: &mut usize) -> bool {
    for packet in machine.take_packets() {
        *frames = 0;
        if out.send((stream, packet)).await.is_err() {
            return false;
        }
    }
    true
}
