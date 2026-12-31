//! 请求由核心自己组装并发出：读文件、核对预算、组装（`context::wire`）；群聊按成员组装（`context::group`）。
//! 只有两件事还要别人帮忙，都在主进程事件流上问：缺材料（`materials` 帧）与先压缩上下文
//! （`prepare` 帧，`kind: "compact"`）。等待的时限、超时与重连后的补问沿用 `prepare` 的规则。
//!
//! 组装的每一步（读文件、套用户写的正则、拼请求体）都在另一个线程上做，所有者照常收命令：
//! 停止、丢弃、改历史都不必等它，也可以直接不要它的结果。那是个普通线程，不在 tokio 的阻塞池里，
//! 所以进程退出也不等它；它自己的耗时由正则的时限（`context::regex_rules`）和 [`BUILD_WAIT`] 管着。

use std::time::Duration;

use tokio::{sync::oneshot, time::Instant};
use uuid::Uuid;

use super::{
    check_body, Answer, Budget, Owner, Prepared, PreparedRequest, COMPRESS_WAIT, PREPARE_WAIT,
};
use crate::{
    core::{
        context::{
            wire::{needs_json, parse_json, Pending, Plan, Ready, Step},
            Options, Request, SurfaceCompaction,
        },
        reply::js::Value,
    },
    domain::TopicKey,
    error::ServiceError,
};

/// 组装的一步最多做这么久；到时这条请求按超时处理，那个线程的结果不要了。
const BUILD_WAIT: Duration = Duration::from_secs(60);

/// 主进程对 `materials` 帧的答复，`materials` 与帧里的 `needs` 按下标一一对应。
pub struct MaterialsAnswer {
    pub topic: TopicKey,
    pub id: String,
    /// 帧里的 `ask`，原样带回：只有正在等的那一次问才收。
    pub ask: String,
    pub materials: Option<Vec<Value>>,
    pub error: Option<String>,
}

/// 正在另一个线程上做的一步。
pub(super) struct Build {
    pub(super) result: oneshot::Receiver<(Pending, Step)>,
    /// 引出这一步的答复（材料、压缩完成）：这一步有了结果才回，调用方收到时请求已经发出，或核心已在等下一件事。
    waiter: Option<Answer<()>>,
    /// 这一步开始后历史被改过：结果不用，重来一步。
    pub(super) stale: bool,
}

impl Owner {
    /// 一条回复刚开出来：从头组装。
    pub(super) fn begin_assembly(&mut self, automatic: bool) {
        let reply = self.record.reply.as_ref().expect("a reply was just opened");
        let origin = crate::core::view::Origin {
            entry: reply.entry.id.clone(),
            question: reply.entry.answers.clone().zip(self.asked_at),
            replaces: reply.replaced.clone(),
        };
        self.shared.views.open(
            &reply.id,
            &self.record.topic,
            reply.speaker.as_deref(),
            origin,
        );
        let request = Request {
            owner_id: self.record.topic.owner_id.clone(),
            topic_id: self.record.topic.topic_id.clone(),
            id: reply.id.clone(),
            answers: reply.entry.answers.clone(),
            automatic,
            continuation: reply.entry.continuation,
            prompt: reply.entry.prompt.clone(),
            // 这些消息还在历史里，请求发出时才移除：组装时当它们不存在。
            replaces: reply.replaced.clone(),
            options: reply
                .entry
                .options
                .as_ref()
                .and_then(|options| parse_json(options.get()).ok())
                .map(|options| Options::parse(&options))
                .unwrap_or_default(),
        };
        let instruction = reply
            .invite
            .as_ref()
            .and_then(|invite| invite.instruction.clone());
        self.assembly = Some(Pending::new(Plan {
            request,
            compress: reply.entry.compress,
            speaker: reply.speaker.clone(),
            guest: !self.group() && reply.speaker.is_some(),
            instruction,
        }));
        self.assemble(None);
    }

    /// 开始下一步，在另一个线程上；结果经 [`Owner::built`] 回来。
    fn assemble(&mut self, waiter: Option<Answer<()>>) {
        let Some(pending) = self
            .assembly
            .take()
            .filter(|pending| pending.id == self.reply_id())
        else {
            answer(waiter);
            return;
        };
        self.shared.views.close_prepare(&pending.id);
        let (done, result) = oneshot::channel();
        let shared = self.shared.clone();
        // 线程起不来或中途出了意外：`done` 被丢下，按组装失败处理，只是这条请求发不出去。
        let _ = std::thread::Builder::new()
            .name("chat-core-assemble".into())
            .spawn(move || {
                let step = shared.wire.step(&pending);
                let _ = done.send((pending, step));
            });
        self.prepare_until = Some(Instant::now() + BUILD_WAIT);
        self.building = Some(Build {
            result,
            waiter,
            stale: false,
        });
    }

    /// 这条回复不再组装：进度作废。还在另一个线程上做的那一步随它做完，结果没人要。
    pub(super) fn end_assembly(&mut self) {
        self.assembly = None;
        answer(self.building.take().and_then(|build| build.waiter));
    }

    /// 一步做完了：发出、等材料、等压缩，或失败。
    pub(super) async fn built(&mut self, built: Option<(Pending, Step)>) {
        let Some(Build { waiter, stale, .. }) = self.building.take() else {
            return;
        };
        self.prepare_until = None;
        let Some((mut pending, step)) = built else {
            self.requeue("请求组装失败".into());
            let _ = self.persist().await;
            self.project();
            return answer(waiter);
        };
        let id = pending.id.clone();
        if stale {
            self.assembly = Some(pending);
            return self.assemble(waiter);
        }
        let topic = serde_json::to_string(&self.record.topic).unwrap_or_default();
        let quoted = serde_json::to_string(&id).unwrap_or_default();
        match step {
            Step::Send(ready) => self.dispatch(&id, ready).await,
            Step::Materials(needs) => {
                let ask = format!("ask_{}", Uuid::new_v4().simple());
                let json = format!(
                    "{{\"topic\":{topic},\"id\":{quoted},\"ask\":\"{ask}\",\"needs\":{}}}",
                    needs_json(&needs)
                );
                self.shared.views.ask_materials(&id, json);
                (pending.asked, pending.ask) = (needs, ask);
                self.prepare_until = Some(Instant::now() + PREPARE_WAIT);
                self.assembly = Some(pending);
            }
            Step::Compact { through } => {
                let json = serde_json::json!({
                    "topic": self.record.topic,
                    "id": id,
                    "kind": "compact",
                    "through": through,
                    "replaces": pending.plan.request.replaces,
                });
                self.shared.views.ask_prepare(&id, json.to_string());
                pending.compacting = true;
                self.prepare_until = Some(Instant::now() + COMPRESS_WAIT);
                self.assembly = Some(pending);
            }
            Step::Fail(reason) => {
                self.requeue(reason);
                let _ = self.persist().await;
            }
        }
        // 先更新视图再答复。
        self.project();
        answer(waiter);
    }

    /// 组装好的请求照 `prepared` 的规矩核对后发出。
    async fn dispatch(&mut self, id: &str, ready: Ready) {
        let Ready {
            body,
            transport,
            name,
            prefix_estimate,
            budget,
            author,
        } = ready;
        let stream = match transport.validate().and_then(|()| check_body(&body, id)) {
            Ok(stream) => stream,
            Err(error) => {
                self.requeue(error.to_string());
                let _ = self.persist().await;
                return;
            }
        };
        let quote =
            |text: &Option<String>| serde_json::to_string(text).unwrap_or_else(|_| "null".into());
        // 群聊带上作者：主进程的调用记录与挂钩功能要知道这一条是哪位成员说的。
        let author_json = author
            .as_ref()
            .and_then(|author| serde_json::to_string(author).ok());
        let sent = match author_json {
            Some(author) => format!(
                "{{\"name\":{},\"author\":{author},\"body\":{}}}",
                quote(&name),
                body.get()
            ),
            None => format!("{{\"name\":{},\"body\":{}}}", quote(&name), body.get()),
        };
        let request = PreparedRequest {
            transport,
            body,
            name,
            prefix_estimate,
            budget: budget.map(|(base, limit)| Budget { base, limit }),
            author,
        };
        // 发不出去时 `send` 已让排队暂停并说明原因。
        if self.send(id, request, stream).await.is_ok() && self.live.is_some() {
            self.shared.views.set_sent(id, sent);
        }
    }

    /// 主进程对 `materials` 帧的答复。只收正在等的那一次问（`ask` 对得上）的：同一条回复可能先后问几次，
    /// 迟到或重复的答复是给早先那一次的，照样收下、不理会，主进程不必分辨。
    pub(super) async fn materials(&mut self, given: MaterialsAnswer, reply: Answer<()>) {
        let id = self.reply_id();
        let waiting =
            self.live.is_none() && self.unsaved.is_none() && !id.is_empty() && id == given.id;
        let ours = |pending: &&mut Pending| {
            waiting && pending.id == id && !pending.asked.is_empty() && pending.ask == given.ask
        };
        let Some(pending) = self.assembly.as_mut().filter(ours) else {
            return answer(Some(reply));
        };
        let texts = super::attachment_text::answered_texts(
            &pending.asked,
            given.materials.as_deref().filter(|_| given.error.is_none()),
        );
        let filled = match (given.materials, given.error) {
            (Some(materials), None) => pending.answer(&materials),
            (_, error) => Err(error.unwrap_or_else(|| "主进程没有给出材料".into())),
        };
        match filled {
            Ok(()) => {
                // 先写回历史再组装：这一步读到的就是带正文的消息。
                self.keep_attachment_texts(texts).await;
                self.assemble(Some(reply))
            }
            Err(error) => {
                self.requeue(error);
                let _ = self.persist().await;
                self.project();
                answer(Some(reply));
            }
        }
    }

    /// 窗口对 `kind: "compact"` 的答复：压缩做完了，或做不了。JEV 群对 `kind: "plan"` 的答复也从这里进来。
    pub(super) async fn compacted(&mut self, prepared: Prepared, reply: Answer<()>) {
        if self
            .record
            .round
            .as_ref()
            .is_some_and(|round| round.deciding.as_deref() == Some(prepared.id.as_str()))
        {
            let result = self.planned(prepared).await;
            self.project();
            let _ = reply.send(result);
            return;
        }
        let stale = || ServiceError::Conflict("这条回复不再需要请求".into());
        let current = self.live.is_none()
            && self.unsaved.is_none()
            && self.reply_id() == prepared.id
            && !prepared.id.is_empty();
        let Some(pending) = self
            .assembly
            .as_mut()
            .filter(|pending| current && pending.id == prepared.id && pending.compacting)
        else {
            let _ = reply.send(Err(stale()));
            return;
        };
        match (prepared.compacted, prepared.error) {
            (Some(true), None) => {
                pending.compacted();
                self.assemble(Some(reply));
            }
            (_, error) => {
                let skip_if_no_window = pending
                    .plan
                    .request
                    .options
                    .surface
                    .as_ref()
                    .is_some_and(|surface| surface.compaction == SurfaceCompaction::SkipIfNoWindow);
                if skip_if_no_window && is_compaction_unavailable(error.as_deref()) {
                    tracing::info!(
                        reply_id = %prepared.id,
                        error = ?error,
                        "skipping context compaction for surface turn: desktop window/compaction unavailable"
                    );
                    pending.skip_compaction();
                    self.assemble(Some(reply));
                    return;
                }
                self.requeue(error.unwrap_or_else(|| "上下文压缩没有完成".into()));
                let result = self.persist().await;
                self.project();
                let _ = reply.send(result);
            }
        }
    }

    /// 等别人答复、或组装的一步超时的原因，给用户看。
    pub(super) fn timeout_reason(&self) -> String {
        match self
            .assembly
            .as_ref()
            .filter(|pending| pending.id == self.reply_id())
        {
            Some(pending) if pending.compacting => "上下文压缩超时".into(),
            Some(_) => "请求组装超时：主进程没有给出所需的材料".into(),
            None => "请求组装超时".into(),
        }
    }
}

/// 答复引出这一步的那次调用：收下了。
fn answer(waiter: Option<Answer<()>>) {
    if let Some(waiter) = waiter {
        let _ = waiter.send(Ok(()));
    }
}

fn is_compaction_unavailable(error: Option<&str>) -> bool {
    let Some(error) = error else { return false };
    let lower = error.to_ascii_lowercase();
    error.contains("没有可用的窗口")
        || error.contains("当前窗口无法压缩")
        || error.contains("无可用窗口")
        || lower.contains("no window")
        || lower.contains("no_window")
        || lower.contains("window unavailable")
        || lower.contains("compaction unavailable")
        || lower.contains("compaction_unavailable")
}
