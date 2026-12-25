//! 回复事务：保存用户消息 → 请求 → 收流 → 保存回复。每一步只由这里推进。

use std::{collections::HashMap, sync::Arc, time::Duration};

use parking_lot::Mutex;
use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::time::{Instant, MissedTickBehavior};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

use super::{
    history::{message_id, position, History, Messages},
    journal::{Entry, Journal},
    reply::{describe_error, js, Outcome, Reply},
    view::{Phase, SharedViews},
};
use crate::{
    domain::TopicKey,
    error::{ServiceError, ServiceResult},
    storage::now_ms,
};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const INTERRUPT_TIMEOUT: Duration = Duration::from_secs(5);
const CHECKPOINT: Duration = Duration::from_secs(1);
const MAX_ERROR_BODY: usize = 64 * 1024;
const CLOSED: &str = "程序已退出";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Submit {
    pub topic: TopicKey,
    /// 请求前对历史的改动。
    #[serde(default)]
    pub edit: Edit,
    pub reply: ReplyMeta,
    pub transport: Transport,
    /// 完整的请求体。组装暂由调用方完成。
    pub body: Box<RawValue>,
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Edit {
    /// 从这条消息起（含）全部移除，用于重新回复。
    pub remove_from: Option<String>,
    #[serde(default)]
    pub append: Vec<Box<RawValue>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReplyMeta {
    /// 回复的消息标识，也是请求标识。
    pub id: String,
    pub name: Option<String>,
    /// 回复之前的历史估算 token 数，随用量一起保存。
    pub prefix_estimate: Option<u64>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Transport {
    pub url: String,
    pub interrupt_url: String,
    pub api_key: String,
}

struct Running {
    stop: CancellationToken,
    transport: Transport,
}

/// 写进历史的回复，除正文外的部分。
#[derive(Clone)]
struct Shell {
    id: String,
    topic: TopicKey,
    name: Option<String>,
    prefix_estimate: Option<u64>,
    timestamp: i64,
    /// 用户消息之后的位置；期间其他程序追加的消息不受影响。
    after: Option<String>,
}

#[derive(Clone)]
pub struct Turns {
    pub views: SharedViews,
    history: History,
    journal: Journal,
    client: reqwest::Client,
    running: Arc<Mutex<HashMap<String, Running>>>,
    unsaved: Arc<Mutex<HashMap<String, (Shell, Box<RawValue>, Phase)>>>,
    tasks: TaskTracker,
    closing: CancellationToken,
}

impl Turns {
    pub fn new(views: SharedViews, history: History, journal: Journal, closing: CancellationToken) -> anyhow::Result<Self> {
        Ok(Self {
            views,
            history,
            journal,
            // 与 Electron 主进程的 fetch 一致：不读取系统代理。
            client: reqwest::Client::builder().no_proxy().connect_timeout(CONNECT_TIMEOUT).build()?,
            running: Arc::default(),
            unsaved: Arc::default(),
            tasks: TaskTracker::new(),
            closing,
        })
    }

    /// 补存上次异常退出时没有写完的回复。
    pub async fn recover(&self) {
        let journal = self.journal.clone();
        let entries = tokio::task::spawn_blocking(move || journal.entries()).await.unwrap_or_default();
        for entry in entries {
            let Entry { id, topic, after, message } = entry;
            let target = id.clone();
            let saved = self
                .history
                .mutate(&topic, move |messages| {
                    // 历史里已有这条回复，说明只差删除日志。
                    if position(messages, &target).is_none() {
                        place(messages, &target, after.as_deref(), message.clone());
                    }
                    Ok(())
                })
                .await;
            match saved {
                Ok(()) => self.journal.remove(&id),
                Err(error) => tracing::error!(%error, "interrupted reply not recovered; journal kept"),
            }
        }
    }

    /// 保存用户消息后返回；其余步骤在后台继续，与任何窗口无关。
    pub async fn submit(&self, submit: Submit) -> ServiceResult<()> {
        if self.closing.is_cancelled() {
            return Err(ServiceError::Busy);
        }
        validate(&submit)?;
        if let Some(id) = self.views.unsaved(&submit.topic) {
            self.save_again(&id).await?;
        }
        let Submit { topic, edit, reply, transport, body } = submit;
        self.views.open(&reply.id, &topic)?;
        let turns = self.clone();
        // 单独成任务：调用方断开时事务仍然完整。
        self.tasks
            .spawn(async move {
                let stop = CancellationToken::new();
                turns.running.lock().insert(reply.id.clone(), Running { stop: stop.clone(), transport: transport.clone() });
                let id = reply.id.clone();
                let shell = turns.begin(topic, edit, reply).await;
                match shell {
                    Ok(shell) => {
                        let work = turns.clone();
                        turns.tasks.spawn(async move { work.run(shell, transport, body, stop).await });
                        Ok(())
                    }
                    Err(error) => {
                        turns.running.lock().remove(&id);
                        turns.views.close(&id);
                        Err(error)
                    }
                }
            })
            .await
            .map_err(ServiceError::internal)?
    }

    async fn begin(&self, topic: TopicKey, edit: Edit, reply: ReplyMeta) -> ServiceResult<Shell> {
        let appended = edit.append.clone();
        let target = reply.id.clone();
        let after = self
            .history
            .mutate(&topic, move |messages| {
                if let Some(from) = &edit.remove_from {
                    let at = position(messages, from).ok_or_else(|| ServiceError::NotFound(format!("message {from}")))?;
                    messages.truncate(at);
                }
                if position(messages, &target).is_some() {
                    return Err(ServiceError::Conflict("回复标识已存在".into()));
                }
                for message in &edit.append {
                    let id = message_id(message).unwrap_or_default();
                    match position(messages, &id) {
                        Some(at) => messages[at] = message.clone(),
                        None => messages.push(message.clone()),
                    }
                }
                Ok(messages.last().and_then(|message| message_id(message)))
            })
            .await?;
        for message in appended {
            self.views.push_message(&reply.id, message);
        }
        Ok(Shell {
            id: reply.id,
            topic,
            name: reply.name,
            prefix_estimate: reply.prefix_estimate,
            timestamp: now_ms(),
            after,
        })
    }

    async fn run(&self, shell: Shell, transport: Transport, body: Box<RawValue>, stop: CancellationToken) {
        let mut reply = Reply::default();
        let result = tokio::select! {
            biased;
            () = stop.cancelled() => Err(None),
            () = self.closing.cancelled() => Err(Some(CLOSED.to_string())),
            result = self.stream(&shell, &transport, body, &mut reply) => result.map_err(Some),
        };
        self.running.lock().remove(&shell.id);
        let mut events = vec![];
        reply.settle(&mut events);
        self.views.apply(&shell.id, events);
        let (phase, outcome) = match &result {
            Ok(()) => (Phase::Completed, Outcome::Completed),
            Err(None) => (Phase::Cancelled, Outcome::Cancelled),
            Err(Some(error)) => (Phase::Failed, Outcome::Failed(error)),
        };
        let message = shell.message(&reply, outcome, phase);
        drop(reply);
        self.views.set_phase(&shell.id, Phase::Saving, None);
        self.checkpoint(&shell, message.clone()).await;
        let error = result.err().flatten();
        let _ = self.save(shell, message, phase, error).await;
    }

    async fn save(&self, shell: Shell, message: Box<RawValue>, phase: Phase, error: Option<String>) -> ServiceResult<()> {
        let (id, after, value) = (shell.id.clone(), shell.after.clone(), message.clone());
        let saved = self
            .history
            .mutate(&shell.topic, move |messages| {
                place(messages, &id, after.as_deref(), value.clone());
                Ok(())
            })
            .await;
        match saved {
            Ok(()) => {
                self.journal.remove(&shell.id);
                self.unsaved.lock().remove(&shell.id);
                self.views.push_message(&shell.id, message);
                self.views.set_phase(&shell.id, phase, error);
                Ok(())
            }
            Err(failure) => {
                tracing::error!(error = %failure, "reply not saved");
                let id = shell.id.clone();
                self.unsaved.lock().insert(id.clone(), (shell, message, phase));
                self.views.set_phase(&id, Phase::Unsaved, Some(failure.to_string()));
                Err(failure)
            }
        }
    }

    /// 再次尝试写入上次没有存成的回复。
    pub async fn save_again(&self, id: &str) -> ServiceResult<()> {
        let pending = self.unsaved.lock().get(id).cloned();
        let (shell, message, phase) = pending.ok_or_else(|| ServiceError::NotFound(id.to_owned()))?;
        self.save(shell, message, phase, None).await
    }

    pub fn stop(&self, id: &str) -> ServiceResult<()> {
        let transport = {
            let running = self.running.lock();
            let Some(turn) = running.get(id) else {
                // 已经结束的回复再按停止不算错误。
                return match self.views.phase(id) {
                    Some(_) => Ok(()),
                    None => Err(ServiceError::NotFound(id.to_owned())),
                };
            };
            turn.stop.cancel();
            turn.transport.clone()
        };
        let (client, id) = (self.client.clone(), id.to_owned());
        // 断开连接已会让后端中止；这里再明确通知一次，不影响本地收尾。
        self.tasks.spawn(async move {
            let request = client
                .post(&transport.interrupt_url)
                .headers(headers(&transport))
                .timeout(INTERRUPT_TIMEOUT)
                .body(serde_json::json!({ "requestId": id }).to_string());
            if let Err(error) = request.send().await {
                tracing::warn!(error = %error.without_url(), "interrupt notice failed");
            }
        });
        Ok(())
    }

    async fn stream(&self, shell: &Shell, transport: &Transport, body: Box<RawValue>, reply: &mut Reply) -> Result<(), String> {
        let send = self.client.post(&transport.url).headers(headers(transport)).body(String::from(Box::<str>::from(body)));
        let mut response = send.send().await.map_err(network)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let mut text = vec![];
            while let (true, Ok(Some(bytes))) = (text.len() < MAX_ERROR_BODY, response.chunk().await) {
                text.extend_from_slice(&bytes);
            }
            let payload = js::parse(&js::u(&String::from_utf8_lossy(&text))).ok();
            return Err(describe_error(payload.as_ref(), Some(status)));
        }
        let mut checkpoint = tokio::time::interval_at(Instant::now() + CHECKPOINT, CHECKPOINT);
        checkpoint.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let mut dirty = false;
        loop {
            let bytes = tokio::select! {
                bytes = response.chunk() => bytes.map_err(network)?,
                _ = checkpoint.tick(), if dirty => {
                    dirty = false;
                    self.checkpoint(shell, shell.message(reply, Outcome::Failed(CLOSED), Phase::Failed)).await;
                    continue;
                }
            };
            let mut events = vec![];
            let result = match &bytes {
                Some(bytes) => reply.read(bytes, &mut events),
                None => reply.end(&mut events),
            };
            dirty |= !events.is_empty();
            self.views.apply(&shell.id, events);
            result?;
            if bytes.is_none() || reply.done() {
                return Ok(());
            }
        }
    }

    async fn checkpoint(&self, shell: &Shell, message: Box<RawValue>) {
        let entry = Entry { id: shell.id.clone(), topic: shell.topic.clone(), after: shell.after.clone(), message };
        let journal = self.journal.clone();
        if let Ok(Err(error)) = tokio::task::spawn_blocking(move || journal.write(&entry)).await {
            tracing::warn!(%error, "reply journal not written");
        }
    }

    /// 等待所有事务收尾。调用前应已触发 `closing`。
    pub async fn finish(&self) {
        self.tasks.close();
        self.tasks.wait().await;
    }
}

impl Shell {
    /// 字段与顺序同 `chatStreamLane.js` 生成的终稿。
    fn message(&self, reply: &Reply, outcome: Outcome, phase: Phase) -> Box<RawValue> {
        let quote = |text: &str| serde_json::to_string(text).unwrap_or_default();
        let mut out = format!(
            "{{\"id\":{},\"role\":\"assistant\",\"agentId\":{},\"topicId\":{}",
            quote(&self.id),
            quote(&self.topic.owner_id),
            quote(&self.topic.topic_id),
        );
        if let Some(name) = &self.name {
            out.push_str(&format!(",\"name\":{}", quote(name)));
        }
        out.push_str(&format!(",\"timestamp\":{},\"isThinking\":false,", self.timestamp));
        reply.write_content(&mut out, outcome);
        let reason = match phase {
            Phase::Completed => "completed",
            Phase::Cancelled => "cancelled",
            _ => "failed",
        };
        out.push_str(&format!(",\"finishReason\":\"{reason}\""));
        if let (Phase::Completed, Some(usage)) = (phase, reply.usage()) {
            out.push_str(&format!(",\"contextUsage\":{{\"inputTokens\":{}", usage.input));
            if let Some(output) = usage.output {
                out.push_str(&format!(",\"outputTokens\":{output}"));
            }
            if let Some(prefix) = self.prefix_estimate {
                out.push_str(&format!(",\"prefixEstimate\":{prefix}"));
            }
            out.push('}');
        }
        out.push('}');
        RawValue::from_string(out).expect("reply message is valid JSON")
    }
}

/// 同一标识就地替换；否则放在事务开始时的最后一条之后。
fn place(messages: &mut Messages, id: &str, after: Option<&str>, message: Box<RawValue>) {
    if let Some(at) = position(messages, id) {
        messages[at] = message;
        return;
    }
    let at = after.and_then(|after| position(messages, after)).map_or(messages.len(), |at| at + 1);
    messages.insert(at, message);
}

fn headers(transport: &Transport) -> HeaderMap {
    let mut headers = HeaderMap::from_iter([(CONTENT_TYPE, HeaderValue::from_static("application/json"))]);
    if let Ok(mut key) = HeaderValue::from_str(&format!("Bearer {}", transport.api_key)) {
        key.set_sensitive(true);
        headers.insert(AUTHORIZATION, key);
    }
    headers
}

fn network(error: reqwest::Error) -> String {
    let error = error.without_url();
    let mut cause: &dyn std::error::Error = &error;
    while let Some(source) = cause.source() {
        cause = source;
    }
    if error.is_connect() || error.is_timeout() {
        format!("无法连接到 VCP 服务器（{cause}）")
    } else {
        format!("连接中断（{cause}）")
    }
}

fn validate(submit: &Submit) -> ServiceResult<()> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Body {
        stream: bool,
        request_id: String,
    }
    let invalid = |message: &str| Err(ServiceError::InvalidRequest(message.into()));
    if submit.reply.id.is_empty() || submit.reply.id.len() > 256 {
        return invalid("无效的回复标识");
    }
    if submit.edit.append.iter().any(|message| message_id(message).is_none_or(|id| id.is_empty())) {
        return invalid("追加的消息缺少标识");
    }
    for url in [&submit.transport.url, &submit.transport.interrupt_url] {
        if !reqwest::Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https")) {
            return invalid("无效的服务器地址");
        }
    }
    match serde_json::from_str::<Body>(submit.body.get()) {
        Ok(body) if body.stream && body.request_id == submit.reply.id => Ok(()),
        _ => invalid("请求体须为流式，且 requestId 与回复标识一致"),
    }
}
