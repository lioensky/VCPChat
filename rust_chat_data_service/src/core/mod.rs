//! VCP Chat Core：聊天事务的唯一所有者。约定见 `docs/VChat-Core.md`。

mod attachments;
mod context;
mod group;
mod history;
mod reply;
mod store;
mod topic;
mod upstream;
mod view;

#[cfg(test)]
mod tests;

use std::{convert::Infallible, path::PathBuf, sync::Arc, time::Duration};

use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{
        header::{
            ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS,
            ACCESS_CONTROL_ALLOW_ORIGIN, AUTHORIZATION, ORIGIN, VARY,
        },
        HeaderValue, Method, StatusCode,
    },
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        IntoResponse, Response,
    },
    routing::post,
    Json, Router,
};
use futures::StreamExt;
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::{sync::Mutex, time::Instant};
use tokio_util::sync::CancellationToken;

use crate::{
    domain::TopicKey,
    error::{ServiceError, ServiceResult},
    ingest::Reconciler,
    search::SearchRuntime,
    storage::Database,
};
pub(crate) use history::{message_id as raw_message_id, HistorySnapshot};
pub(crate) use topic::{Edit, EditMirrorOutcome};
use topic::{Import, Prepared, StopScope, Submit, Topics};
use view::{Cursor, LiveTopicFilter, Scope};

/// 就绪握手里给出的能力清单，主进程照它判断这个程序够不够新（`chatDataService/lifecycle.js` 的 `REQUIRED_CAPABILITIES`）。
/// 只增不改：一项能力的含义变了就换个名字。
pub const CAPABILITIES: &[&str] = &[
    // 窗口直连的视图（`/v1/chat/view`，握手里的 `viewToken`）。
    "view",
    "view.origin",
    "view.all",
    "withdraw.returned",
    "group.pin",
    // 附件库的上传与下载（`/v1/chat/attachments`）。
    "attachments",
    // 文档附件的正文在组装时向主进程取（`materials` 的 `attachmentText`），单聊与群聊都是。
    "attachments.text",
    // `stop` 认 `reply`、`round`，迟到的停止以 `stale: true` 作罢。
    "stop.reply",
    "stop.round",
    // `materials` 帧带 `ask`，答复原样带回。
    "materials.ask",
    // `submit` 的回执。
    "submit.receipt",
    // `submit` 的 `unlessSent`：排队期间有请求发出，入场不再请求回复。
    "submit.unlessSent",
    // `history` 的 `expect`。
    "history.expect",
    // 只读中枢增量同步与流式出口（`/v1/hub/*`）。
    "hub.feed.v1",
    // 手机等异构视角透传（`submit.options.surface`）。
    "surface.v1",
];

/// 带消息的请求体含图片等附件的内联数据。
const MAX_SUBMIT_BYTES: usize = 256 * 1024 * 1024;
/// 运行态：追加的提示词、话题首页、时区表。
const MAX_RUNTIME_BYTES: usize = 16 * 1024 * 1024;
/// 只有话题、标识这类短字段的命令。
const MAX_COMMAND_BYTES: usize = 1024 * 1024;
const MAX_WATCHED_TOPICS: usize = 64;

#[derive(Clone)]
pub struct ChatCore {
    topics: Topics,
    database: Database,
    groups_dir: PathBuf,
    /// 附件库：远端客户端上传的字节与桌面端存的在同一处。
    attachments: Arc<attachments::Attachments>,
    /// 只能观看，不能提交；交给窗口使用。
    view_token: Arc<str>,
    closing: CancellationToken,
}

impl ChatCore {
    pub fn new(
        reconciler: Reconciler,
        search: Option<SearchRuntime>,
        reconcile_lock: Arc<Mutex<()>>,
        view_token: String,
        closing: CancellationToken,
    ) -> anyhow::Result<Self> {
        let config = reconciler.config().clone();
        let database = reconciler.database().clone();
        let groups_dir = config.groups_dir.clone();
        let wire = context::wire::Wire::new(config.app_data.clone(), config.user_data_dir.clone());
        let store = store::Store::new(config.app_data.join("databases").join("chat_core"));
        let groups = topic::Groups::new(config.app_data.clone(), config.agents_dir.clone());
        let history = history::History::new(reconciler, search, reconcile_lock);
        Ok(Self {
            attachments: attachments::Attachments::new(&config.user_data_dir),
            topics: Topics::new(history, store, groups, wire, closing.clone())?,
            database,
            groups_dir,
            view_token: Arc::from(view_token),
            closing,
        })
    }

    /// 接管上次留下的话题，在后台补存中断的回复。
    pub fn recover(&self) {
        self.topics.recover();
    }

    pub async fn finish(&self) {
        self.topics.finish().await;
    }

    pub(crate) async fn edit_history_and_mirror(
        &self,
        edit: Edit,
    ) -> ServiceResult<EditMirrorOutcome> {
        self.topics.edit_and_mirror(edit).await
    }

    pub(crate) async fn inspect_history_snapshot(
        &self,
        topic: &TopicKey,
    ) -> ServiceResult<HistorySnapshot> {
        self.topics.inspect_history_snapshot(topic).await
    }

    pub(crate) async fn waiting_messages(
        &self,
        topic: Option<&TopicKey>,
    ) -> ServiceResult<Vec<Box<serde_json::value::RawValue>>> {
        self.topics.waiting(topic).await
    }

    pub(crate) async fn resolve_attachments(
        &self,
        raw: String,
        strict_hub: bool,
    ) -> ServiceResult<Option<String>> {
        let root = self.topics.wire().user_data_root();
        let attachments = self.attachments.clone();
        tokio::task::spawn_blocking(move || attachments.resolve_and_check(&raw, &root, strict_hub))
            .await
            .map_err(ServiceError::internal)?
    }
}

/// 改动聊天的命令。鉴权由调用方加上（服务令牌，只在 Electron 主进程）。
pub fn command_routes() -> Router<ChatCore> {
    // 各按自己真实的大小设上限：带消息的（提交、接收、改历史、群聊组装好的请求体、材料里的图片帧）才放到最大。
    let large = Router::new()
        .route("/v1/chat/submit", post(submit))
        .route("/v1/chat/import", post(import))
        .route("/v1/chat/prepared", post(prepared))
        .route("/v1/chat/materials", post(materials))
        .route("/v1/chat/history", post(edit))
        .layer(DefaultBodyLimit::max(MAX_SUBMIT_BYTES));
    let runtime = Router::new()
        .route("/v1/chat/runtime", post(runtime))
        .layer(DefaultBodyLimit::max(MAX_RUNTIME_BYTES));
    let small = Router::new()
        .route("/v1/chat/stop", post(stop))
        .route("/v1/chat/discard", post(discard))
        .route("/v1/chat/hold", post(hold))
        .route("/v1/chat/release", post(release))
        .route("/v1/chat/withdraw", post(withdraw))
        .route("/v1/chat/resume", post(resume))
        .route("/v1/chat/confirm-returned", post(confirm_returned))
        .route("/v1/chat/waiting", post(waiting))
        .route("/v1/chat/host", post(host))
        .layer(DefaultBodyLimit::max(MAX_COMMAND_BYTES));
    large
        .merge(runtime)
        .merge(small)
        .merge(attachments::routes())
}

/// 窗口直连的只读视图。
pub fn view_routes(core: ChatCore) -> Router<ChatCore> {
    Router::new()
        .route(
            "/v1/chat/view",
            post(view).options(|| async { StatusCode::NO_CONTENT }),
        )
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(middleware::from_fn_with_state(core, admit_window))
}

#[derive(Serialize)]
struct Accepted {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    message_id: Option<String>,
    /// 这次提交早先已经接受过，这里给出的是当时的答复。
    #[serde(skip_serializing_if = "Option::is_none")]
    replayed: Option<bool>,
    /// 提交时话题正忙，消息在排队。
    #[serde(skip_serializing_if = "Option::is_none")]
    queued: Option<bool>,
    /// 占住空闲话题的凭据。
    #[serde(skip_serializing_if = "Option::is_none")]
    lease: Option<String>,
    /// 历史文件改动后的版本。
    #[serde(skip_serializing_if = "Option::is_none")]
    revision: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    waiting: Option<Vec<Box<serde_json::value::RawValue>>>,
    /// 这次停止指明的回复已不是当前这一条，什么都没做。
    #[serde(skip_serializing_if = "Option::is_none")]
    stale: Option<bool>,
    #[serde(rename = "hubEpoch", skip_serializing_if = "Option::is_none")]
    hub_epoch: Option<String>,
    #[serde(rename = "historyResetSeq", skip_serializing_if = "Option::is_none")]
    history_reset_seq: Option<u64>,
    #[serde(rename = "remoteMsgCount", skip_serializing_if = "Option::is_none")]
    remote_msg_count: Option<i64>,
    #[serde(rename = "topicSeq", skip_serializing_if = "Option::is_none")]
    topic_seq: Option<u64>,
    #[serde(rename = "questionOrdinal", skip_serializing_if = "Option::is_none")]
    question_ordinal: Option<i64>,
}

const OK: Json<Accepted> = Json(Accepted {
    ok: true,
    id: None,
    message_id: None,
    replayed: None,
    queued: None,
    lease: None,
    revision: None,
    waiting: None,
    stale: None,
    hub_epoch: None,
    history_reset_seq: None,
    remote_msg_count: None,
    topic_seq: None,
    question_ordinal: None,
});

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    topic: TopicKey,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Stop {
    topic: TopicKey,
    /// 这条回复由用户消息触发、且该消息入场至今不超过这么久（毫秒，按核心的时钟）时，连同提问撤回到输入框。
    #[serde(default)]
    retract_within_ms: Option<u64>,
    /// 群聊：`round` 只停后续，`reply` 只停当前这一位；缺省 `all`。
    #[serde(default)]
    scope: StopScope,
    /// 要停的是哪一条回复（视图里的 `turns[].id`）。给了而它已不是当前这一条时什么都不做，答复带 `stale: true`：
    /// 迟到的停止不会停掉后来的回复、清掉后来的排队。不给则停当前的。
    #[serde(default)]
    reply: Option<String>,
    /// 群聊：要停的是哪一轮（视图里 `queues[].round.id`）。规则同 `reply`：那一轮已经结束或换了一轮时什么都不做，
    /// 答复带 `stale: true`。两样都给时都得对得上。
    #[serde(default)]
    round: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MaybeTarget {
    topic: Option<TopicKey>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entries {
    topic: TopicKey,
    ids: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OneEntry {
    topic: TopicKey,
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Lease {
    topic: TopicKey,
    lease: String,
}

type Answer = ServiceResult<Json<Accepted>>;

async fn submit(State(core): State<ChatCore>, Json(mut request): Json<Submit>) -> Answer {
    // 引用附件库的附件须已上传：不然要到组装时才发现读不到，那时只会悄悄少一张图。
    // 只拦新消息：已在历史里的（重发、重新回复）文件没了照旧发出，正文里仍有那一行说明。
    if let Some(message) = request.message.as_ref() {
        let strict_hub = request.options.as_deref().is_some_and(|opts| {
            serde_json::from_str::<serde_json::Value>(opts.get())
                .ok()
                .and_then(|value| {
                    value
                        .get("surface")
                        .filter(|surface| !surface.is_null())
                        .cloned()
                })
                .is_some()
        });
        let resolved = core
            .resolve_attachments(message.get().to_owned(), strict_hub)
            .await;
        match resolved {
            Ok(Some(updated)) => {
                request.message = Some(
                    serde_json::value::RawValue::from_string(updated)
                        .map_err(ServiceError::internal)?,
                );
            }
            Ok(None) => {}
            Err(absent) => {
                let id = history::message_id(message).unwrap_or_default();
                if !core
                    .topics
                    .in_history(&request.topic, id)
                    .await
                    .unwrap_or(false)
                {
                    return Err(absent);
                }
            }
        }
    }
    let (done, watermark) = core.topics.submit_with_watermark(request).await?;
    let (hub_epoch, history_reset_seq, remote_msg_count, topic_seq, question_ordinal) =
        match watermark {
            Some(wm) => (
                Some(wm.hub_epoch),
                Some(wm.history_reset_seq),
                Some(wm.remote_msg_count),
                Some(wm.topic_seq),
                Some(wm.question_ordinal),
            ),
            None => (None, None, None, None, None),
        };
    Ok(Json(Accepted {
        id: done.id,
        message_id: done.message_id,
        replayed: Some(done.replayed),
        queued: Some(done.queued),
        hub_epoch,
        history_reset_seq,
        remote_msg_count,
        topic_seq,
        question_ordinal,
        ..OK.0
    }))
}

async fn stop(State(core): State<ChatCore>, Json(target): Json<Stop>) -> Answer {
    let stale = core
        .topics
        .stop_reply(
            &target.topic,
            target.scope,
            target.retract_within_ms.map(Duration::from_millis),
            target.reply,
            target.round,
        )
        .await?;
    Ok(Json(Accepted {
        stale: stale.then_some(true),
        ..OK.0
    }))
}

async fn discard(State(core): State<ChatCore>, Json(target): Json<Target>) -> Answer {
    core.topics.discard(&target.topic).await?;
    Ok(OK)
}

async fn hold(State(core): State<ChatCore>, Json(target): Json<Target>) -> Answer {
    let lease = core.topics.hold(&target.topic).await?;
    Ok(Json(Accepted {
        lease: Some(lease),
        ..OK.0
    }))
}

async fn release(State(core): State<ChatCore>, Json(target): Json<Lease>) -> Answer {
    core.topics.release(&target.topic, target.lease).await?;
    Ok(OK)
}

async fn import(State(core): State<ChatCore>, Json(request): Json<Import>) -> Answer {
    core.topics.import(request).await?;
    Ok(OK)
}

async fn edit(State(core): State<ChatCore>, Json(request): Json<Edit>) -> Answer {
    let revision = core.topics.edit(request).await?;
    Ok(Json(Accepted {
        revision: Some(revision),
        ..OK.0
    }))
}

async fn waiting(State(core): State<ChatCore>, Json(scope): Json<MaybeTarget>) -> Answer {
    let waiting = core.topics.waiting(scope.topic.as_ref()).await?;
    Ok(Json(Accepted {
        waiting: Some(waiting),
        ..OK.0
    }))
}

async fn withdraw(State(core): State<ChatCore>, Json(target): Json<OneEntry>) -> Answer {
    core.topics.withdraw(&target.topic, target.id).await?;
    Ok(OK)
}

async fn resume(State(core): State<ChatCore>, Json(target): Json<Target>) -> Answer {
    core.topics.resume(&target.topic).await?;
    Ok(OK)
}

async fn confirm_returned(State(core): State<ChatCore>, Json(target): Json<Entries>) -> Answer {
    core.topics
        .confirm_returned(&target.topic, target.ids)
        .await?;
    Ok(OK)
}

async fn prepared(State(core): State<ChatCore>, Json(request): Json<Prepared>) -> Answer {
    core.topics.prepared(request).await?;
    Ok(OK)
}

/// 主进程整份推来的运行态：只放在内存里，下次推送整份替换。
async fn runtime(State(core): State<ChatCore>, body: String) -> Answer {
    let state = context::wire::parse_json(&body).map_err(ServiceError::InvalidRequest)?;
    core.topics
        .wire()
        .push(state)
        .map_err(ServiceError::InvalidRequest)?;
    Ok(OK)
}

/// 主进程对 `materials` 帧的答复。正文按 JS 的语义解析：材料里的文本可能含半个代理对。
async fn materials(State(core): State<ChatCore>, body: String) -> Answer {
    let invalid = |reason: &str| ServiceError::InvalidRequest(reason.into());
    let answer = context::wire::parse_json(&body).map_err(ServiceError::InvalidRequest)?;
    let text = |value: Option<&reply::js::Value>| {
        value
            .and_then(|value| value.as_str())
            .map(String::from_utf16_lossy)
    };
    let mut topic = String::new();
    context::write_json(
        &mut topic,
        answer.get("topic").ok_or_else(|| invalid("缺少 topic"))?,
    );
    let answer = topic::MaterialsAnswer {
        topic: serde_json::from_str(&topic).map_err(|_| invalid("无效的 topic"))?,
        id: text(answer.get("id")).ok_or_else(|| invalid("缺少 id"))?,
        ask: text(answer.get("ask")).ok_or_else(|| invalid("缺少 ask"))?,
        materials: answer
            .get("materials")
            .and_then(|list| list.as_arr())
            .map(<[_]>::to_vec),
        error: text(answer.get("error")),
    };
    core.topics.materials(answer).await?;
    Ok(OK)
}

type Frames = Sse<
    axum::response::sse::KeepAliveStream<
        futures::stream::BoxStream<'static, Result<Event, Infallible>>,
    >,
>;

/// 主进程的事件流：所有话题，另加待组装的请求。
async fn host(State(core): State<ChatCore>) -> Frames {
    frames(core, Scope::Host, Duration::ZERO)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Watch {
    /// 只读全活跃话题订阅（排除 sidechat、不含主进程私密字段），供 Mobile Hub 等网关单连接常驻消费。
    #[serde(default)]
    all: bool,
    #[serde(default)]
    topics: Vec<TopicKey>,
    /// 两帧之间的最短间隔，由窗口按可见性决定。
    #[serde(default)]
    interval_ms: u64,
}

async fn view(State(core): State<ChatCore>, Json(watch): Json<Watch>) -> ServiceResult<Frames> {
    let scope = if watch.all {
        if !watch.topics.is_empty() {
            return Err(ServiceError::InvalidRequest(
                "all 与 topics 不能同时指定".into(),
            ));
        }
        let db = core.database.clone();
        let groups_dir = core.groups_dir.clone();
        let _ =
            tokio::task::spawn_blocking(move || db.warm_group_allow_cache_from_disk(&groups_dir))
                .await;
        Scope::LiveAll(Some(LiveTopicFilter::new(core.database.clone())))
    } else {
        if watch.topics.len() > MAX_WATCHED_TOPICS {
            return Err(ServiceError::InvalidRequest("订阅的话题过多".into()));
        }
        Scope::Topics(watch.topics)
    };
    Ok(frames(
        core,
        scope,
        Duration::from_millis(watch.interval_ms.min(1000)),
    ))
}

fn frames(core: ChatCore, scope: Scope, interval: Duration) -> Frames {
    let changed = core.topics.views().subscribe();
    let start = (core, Cursor::new(scope), changed, None::<Instant>);
    // 只在连接可写时才被轮询：对方读得慢，内容就留在核心里合并。
    let frames = futures::stream::unfold(
        start,
        move |(core, mut cursor, mut changed, last)| async move {
            loop {
                if let Some(last) = last {
                    tokio::select! {
                        () = core.closing.cancelled() => {}
                        () = tokio::time::sleep_until(last + interval) => {}
                    }
                }
                changed.mark_unchanged();
                if let Some(frame) = core.topics.views().frame(&mut cursor) {
                    let event = Ok(Event::default().data(frame));
                    return Some((event, (core, cursor, changed, Some(Instant::now()))));
                }
                tokio::select! {
                    () = core.closing.cancelled() => return None,
                    changed = changed.changed() => changed.ok()?,
                }
            }
        },
    );
    Sse::new(frames.boxed()).keep_alive(KeepAlive::default())
}

async fn admit_window(State(core): State<ChatCore>, request: Request, next: Next) -> Response {
    // 本地页面的来源是 "null" 或 file://；其他网页即使知道端口也读不到响应。
    let origin = request
        .headers()
        .get(ORIGIN)
        .filter(|origin| origin.as_bytes() == b"null" || origin.as_bytes().starts_with(b"file://"))
        .cloned();
    let expected = format!("Bearer {}", core.view_token);
    let supplied = request
        .headers()
        .get(AUTHORIZATION)
        .map(HeaderValue::as_bytes)
        .unwrap_or_default();
    let admitted =
        request.method() == Method::OPTIONS || bool::from(supplied.ct_eq(expected.as_bytes()));
    let mut response = if admitted {
        next.run(request).await
    } else {
        ServiceError::Unauthorized.into_response()
    };
    let headers = response.headers_mut();
    headers.insert(VARY, HeaderValue::from_static("origin"));
    if let Some(origin) = origin {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(
            ACCESS_CONTROL_ALLOW_METHODS,
            HeaderValue::from_static("POST"),
        );
        headers.insert(
            ACCESS_CONTROL_ALLOW_HEADERS,
            HeaderValue::from_static("authorization, content-type"),
        );
        headers.insert(
            "access-control-allow-private-network",
            HeaderValue::from_static("true"),
        );
    }
    response
}
