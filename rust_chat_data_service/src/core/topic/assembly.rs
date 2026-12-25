//! 单聊话题的请求由核心自己组装并发出：读文件、核对预算、组装（`context::wire`）。
//! 只有两件事还要别人帮忙，都在主进程事件流上问：缺材料（`materials` 帧）与先压缩上下文
//! （`prepare` 帧，`kind: "compact"`）。等待的时限、超时与重连后的补问沿用 `prepare` 的规则。

use tokio::time::Instant;

use super::{check_body, Budget, Owner, Prepared, PreparedRequest, COMPRESS_WAIT, PREPARE_WAIT};
use crate::{
    core::{
        context::{
            wire::{needs_json, parse_json, Pending, Plan, Ready, Step},
            Options, Request,
        },
        reply::js::Value,
    },
    domain::{OwnerType, TopicKey},
    error::{ServiceError, ServiceResult},
};

/// 主进程对 `materials` 帧的答复，`materials` 与帧里的 `needs` 按下标一一对应。
pub struct MaterialsAnswer {
    pub topic: TopicKey,
    pub id: String,
    pub materials: Option<Vec<Value>>,
    pub error: Option<String>,
}

impl Owner {
    /// 群聊的请求仍由主进程组装（`prepare`）。
    pub(super) fn assembles(&self) -> bool {
        self.record.topic.owner_type == OwnerType::Agent
    }

    /// 一条回复刚开出来：从头组装。
    pub(super) async fn begin_assembly(&mut self, automatic: bool) {
        let reply = self.record.reply.as_ref().expect("a reply was just opened");
        self.shared.views.open(&reply.id, &self.record.topic, None);
        self.shared.views.set_replaces(&reply.id, &reply.replaced);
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
            options: reply.entry.options.as_ref().and_then(|options| parse_json(options.get()).ok()).map(|options| Options::parse(&options)).unwrap_or_default(),
        };
        self.assembly = Some(Pending::new(Plan { request, compress: reply.entry.compress }));
        self.assemble().await;
    }

    /// 走到下一处要等的地方：发出、等材料、等压缩，或失败。
    async fn assemble(&mut self) {
        let Some(pending) = self.assembly.take().filter(|pending| pending.id == self.reply_id()) else { return };
        let id = pending.id.clone();
        self.prepare_until = None;
        self.shared.views.close_prepare(&id);
        let shared = self.shared.clone();
        // 读文件与组装是同步的，放在阻塞线程上；出了意外也只是这条请求发不出去。
        let stepped = tokio::task::spawn_blocking(move || {
            let step = shared.wire.step(&pending);
            (pending, step)
        });
        let Ok((mut pending, step)) = stepped.await else {
            self.requeue("请求组装失败".into());
            let _ = self.persist().await;
            return;
        };
        let topic = serde_json::to_string(&self.record.topic).unwrap_or_default();
        let quoted = serde_json::to_string(&id).unwrap_or_default();
        match step {
            Step::Send(ready) => self.dispatch(&id, ready).await,
            Step::Materials(needs) => {
                let json = format!("{{\"topic\":{topic},\"id\":{quoted},\"needs\":{}}}", needs_json(&needs));
                self.shared.views.ask_materials(&id, json);
                pending.asked = needs;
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
    }

    /// 组装好的请求照 `prepared` 的规矩核对后发出。
    async fn dispatch(&mut self, id: &str, ready: Ready) {
        let Ready { body, transport, name, prefix_estimate, budget } = ready;
        let stream = match transport.validate().and_then(|()| check_body(&body, id)) {
            Ok(stream) => stream,
            Err(error) => {
                self.requeue(error.to_string());
                let _ = self.persist().await;
                return;
            }
        };
        let quote = |text: &Option<String>| serde_json::to_string(text).unwrap_or_else(|_| "null".into());
        let sent = format!("{{\"name\":{},\"body\":{}}}", quote(&name), body.get());
        let request = PreparedRequest {
            transport,
            body,
            name,
            prefix_estimate: Some(prefix_estimate),
            budget: budget.map(|(base, limit)| Budget { base, limit }),
            author: None,
        };
        // 发不出去时 `send` 已让排队暂停并说明原因。
        if self.send(id, request, stream).await.is_ok() && self.live.is_some() {
            self.shared.views.set_sent(id, sent);
        }
    }

    pub(super) async fn materials(&mut self, answer: MaterialsAnswer) -> ServiceResult<()> {
        let id = self.reply_id();
        let waiting = self.live.is_none() && self.unsaved.is_none() && !id.is_empty() && id == answer.id;
        // 已经不在等的答复照样收下、不理会：主进程不必分辨。
        let Some(pending) = self.assembly.as_mut().filter(|pending| waiting && pending.id == id && !pending.asked.is_empty()) else {
            return Ok(());
        };
        let filled = match (answer.materials, answer.error) {
            (Some(materials), None) => pending.answer(&materials),
            (_, error) => Err(error.unwrap_or_else(|| "主进程没有给出材料".into())),
        };
        match filled {
            Ok(()) => self.assemble().await,
            Err(error) => {
                self.requeue(error);
                let _ = self.persist().await;
            }
        }
        Ok(())
    }

    /// 窗口对 `kind: "compact"` 的答复：压缩做完了，或做不了。
    pub(super) async fn compacted(&mut self, prepared: Prepared) -> ServiceResult<()> {
        let stale = || ServiceError::Conflict("这条回复不再需要请求".into());
        if self.live.is_some() || self.unsaved.is_some() || self.reply_id() != prepared.id || prepared.id.is_empty() {
            return Err(stale());
        }
        let Some(pending) = self.assembly.as_mut().filter(|pending| pending.id == prepared.id && pending.compacting) else {
            return Err(stale());
        };
        match (prepared.compacted, prepared.error, prepared.request) {
            (Some(true), None, None) => {
                pending.compacted();
                self.assemble().await;
            }
            (_, error, _) => {
                self.requeue(error.unwrap_or_else(|| "上下文压缩没有完成".into()));
                self.persist().await?;
            }
        }
        Ok(())
    }

    /// 等别人答复超时的原因，给用户看。
    pub(super) fn timeout_reason(&self) -> String {
        match self.assembly.as_ref().filter(|pending| pending.id == self.reply_id()) {
            Some(pending) if pending.compacting => "上下文压缩超时".into(),
            Some(_) => "请求组装超时：主进程没有给出所需的材料".into(),
            None => "请求组装超时".into(),
        }
    }
}
