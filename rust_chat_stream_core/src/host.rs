//! 多流宿主：每条流一个任务和一个有界邮箱，共用运行时的少量线程。
//!
//! 背压逐级回传：输出满 → 流任务停 → 邮箱满 → [`pump`] 不再读取来源。
//! 每处理一小片就让出线程，长回执不会独占。

use crate::js::Value;
use crate::machine::{Event, Machine, Op};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::mpsc::{Receiver, Sender};
use tokio::time::Instant;

/// 每轮最多处理的字节数，也是公平配额。
pub const SLICE_BYTES: usize = 16 * 1024;
const READ_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy)]
pub enum Clock {
    /// 时间取自每条命令，回放结果可复现。
    Replay,
    Live(Instant),
}

/// `at` 只在回放时使用；`op` 为 None 表示只推进时间。
pub struct Command {
    pub at: f64,
    pub op: Option<Op>,
}

#[derive(Debug, PartialEq)]
pub enum Output {
    Event(Event),
    /// 这条流无法继续，也不会再有终稿；其他流不受影响。
    Failed(String),
}

/// 运行到终稿或邮箱关闭。邮箱提前关闭等于解除观察：不产出终稿，与 JS 的 `observation-ended` 相同。
pub async fn run(stream: u32, start: Value, clock: Clock, mailbox: Receiver<Command>, out: Sender<(u32, Output)>) {
    let machine = match Machine::new(&start) {
        Ok(machine) => machine,
        Err(reason) => {
            let _ = out.send((stream, Output::Failed(reason.into()))).await;
            return;
        }
    };
    drop(start);
    // 单独成任务，状态机出错时只影响这一条流，并且一定有回报。
    if tokio::spawn(drive(stream, machine, clock, mailbox, out.clone())).await.is_err() {
        let _ = out.send((stream, Output::Failed("流状态机异常退出".into()))).await;
    }
}

async fn drive(stream: u32, mut machine: Machine, clock: Clock, mut mailbox: Receiver<Command>, out: Sender<(u32, Output)>) {
    while !machine.done() {
        let (now, op) = match clock {
            Clock::Replay => {
                let Some(command) = mailbox.recv().await else { return };
                while machine.deadline().is_some_and(|at| at <= command.at) {
                    machine.fire();
                }
                (command.at, command.op)
            }
            Clock::Live(epoch) => {
                let elapsed = || epoch.elapsed().as_secs_f64() * 1000.0;
                let command = match machine.deadline() {
                    None => mailbox.recv().await,
                    Some(at) => {
                        let wake = epoch + Duration::from_secs_f64(at / 1000.0);
                        tokio::select! {
                            biased;
                            () = tokio::time::sleep_until(wake) => {
                                machine.fire();
                                if !send(stream, &mut machine, &out).await { return }
                                continue;
                            }
                            command = mailbox.recv() => command,
                        }
                    }
                };
                let Some(command) = command else { return };
                (elapsed(), command.op)
            }
        };
        match op {
            Some(Op::Bytes(bytes)) => {
                for slice in bytes.chunks(SLICE_BYTES) {
                    machine.read(now, slice);
                    if !send(stream, &mut machine, &out).await {
                        return;
                    }
                    tokio::task::yield_now().await;
                }
            }
            Some(op) => machine.step(now, op),
            None => {}
        }
        if !send(stream, &mut machine, &out).await {
            return;
        }
    }
}

async fn send(stream: u32, machine: &mut Machine, out: &Sender<(u32, Output)>) -> bool {
    for event in machine.take_events() {
        if out.send((stream, Output::Event(event))).await.is_err() {
            return false;
        }
    }
    true
}

/// 把响应体送进邮箱。先占到空位才读取，邮箱满时来源（如 socket）自然停住。
pub async fn pump(mut source: impl AsyncRead + Unpin, mailbox: Sender<Command>) {
    let mut buffer = vec![0; READ_BYTES];
    while let Ok(permit) = mailbox.reserve().await {
        let op = match source.read(&mut buffer).await {
            Ok(0) => Op::Eof,
            Ok(n) => Op::Bytes(buffer[..n].to_vec()),
            Err(error) => Op::ReadError(error.to_string()),
        };
        let last = !matches!(op, Op::Bytes(_));
        permit.send(Command { at: 0.0, op: Some(op) });
        if last {
            return;
        }
    }
}
