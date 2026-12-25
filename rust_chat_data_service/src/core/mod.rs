//! VCP Chat Core：聊天事务的唯一所有者。约定见 `docs/VChat-Core.md`。

mod history;
mod journal;
mod reply;
mod turn;
mod view;

#[cfg(test)]
mod tests;

use std::{convert::Infallible, sync::Arc, time::Duration};

use axum::{
    extract::{DefaultBodyLimit, Request, State},
    http::{
        header::{ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN, AUTHORIZATION, ORIGIN, VARY},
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
use futures::Stream;
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::{sync::Mutex, time::Instant};
use tokio_util::sync::CancellationToken;

use crate::{
    domain::TopicKey,
    error::{ServiceError, ServiceResult},
    ingest::Reconciler,
    search::SearchRuntime,
};
use turn::{Submit, Turns};
use view::Cursor;

/// 请求体含图片等附件的内联数据。
const MAX_SUBMIT_BYTES: usize = 256 * 1024 * 1024;
const RECOVER_WAIT: Duration = Duration::from_secs(2);
const MAX_WATCHED_TOPICS: usize = 64;

#[derive(Clone)]
pub struct ChatCore {
    turns: Turns,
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
        let journal = journal::Journal::new(reconciler.config().app_data.join("databases").join("chat_core_turns"));
        let history = history::History::new(reconciler, search, reconcile_lock);
        Ok(Self {
            turns: Turns::new(Arc::default(), history, journal, closing.clone())?,
            view_token: Arc::from(view_token),
            closing,
        })
    }

    /// 补存上次中断的回复。通常立即完成；文件被占用时不拖住启动，在后台继续。
    pub async fn recover(&self) {
        let turns = self.turns.clone();
        let work = tokio::spawn(async move { turns.recover().await });
        let _ = tokio::time::timeout(RECOVER_WAIT, work).await;
    }

    pub async fn finish(&self) {
        self.turns.finish().await;
    }
}

/// 改动聊天的命令。鉴权由调用方加上（服务令牌，只在 Electron 主进程）。
pub fn command_routes() -> Router<ChatCore> {
    Router::new()
        .route("/v1/chat/submit", post(submit))
        .route("/v1/chat/stop", post(stop))
        .route("/v1/chat/save", post(save))
        .layer(DefaultBodyLimit::max(MAX_SUBMIT_BYTES))
}

/// 窗口直连的只读视图。
pub fn view_routes(core: ChatCore) -> Router<ChatCore> {
    Router::new()
        .route("/v1/chat/view", post(view).options(|| async { StatusCode::NO_CONTENT }))
        .layer(DefaultBodyLimit::max(64 * 1024))
        .layer(middleware::from_fn_with_state(core, admit_window))
}

#[derive(Serialize)]
struct Accepted {
    ok: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Target {
    id: String,
}

async fn submit(State(core): State<ChatCore>, Json(request): Json<Submit>) -> ServiceResult<Json<Accepted>> {
    core.turns.submit(request).await?;
    Ok(Json(Accepted { ok: true }))
}

async fn stop(State(core): State<ChatCore>, Json(target): Json<Target>) -> ServiceResult<Json<Accepted>> {
    core.turns.stop(&target.id)?;
    Ok(Json(Accepted { ok: true }))
}

async fn save(State(core): State<ChatCore>, Json(target): Json<Target>) -> ServiceResult<Json<Accepted>> {
    core.turns.save_again(&target.id).await?;
    Ok(Json(Accepted { ok: true }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Watch {
    topics: Vec<TopicKey>,
    /// 两帧之间的最短间隔，由窗口按可见性决定。
    #[serde(default)]
    interval_ms: u64,
}

async fn view(
    State(core): State<ChatCore>,
    Json(watch): Json<Watch>,
) -> ServiceResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    if watch.topics.len() > MAX_WATCHED_TOPICS {
        return Err(ServiceError::InvalidRequest("订阅的话题过多".into()));
    }
    let interval = Duration::from_millis(watch.interval_ms.min(1000));
    let changed = core.turns.views.subscribe();
    let start = (core, Cursor::new(watch.topics), changed, None::<Instant>);
    // 只在连接可写时才被轮询：窗口读得慢，内容就留在核心里合并。
    let frames = futures::stream::unfold(start, move |(core, mut cursor, mut changed, last)| async move {
        loop {
            changed.mark_unchanged();
            if let Some(frame) = core.turns.views.frame(&mut cursor) {
                let event = Ok(Event::default().data(frame));
                return Some((event, (core, cursor, changed, Some(Instant::now()))));
            }
            let next = async {
                changed.changed().await.ok()?;
                if let Some(last) = last {
                    tokio::time::sleep_until(last + interval).await;
                }
                Some(())
            };
            tokio::select! {
                () = core.closing.cancelled() => return None,
                next = next => next?,
            }
        }
    });
    Ok(Sse::new(frames).keep_alive(KeepAlive::default()))
}

async fn admit_window(State(core): State<ChatCore>, request: Request, next: Next) -> Response {
    // 本地页面的来源是 "null" 或 file://；其他网页即使知道端口也读不到响应。
    let origin = request
        .headers()
        .get(ORIGIN)
        .filter(|origin| origin.as_bytes() == b"null" || origin.as_bytes().starts_with(b"file://"))
        .cloned();
    let expected = format!("Bearer {}", core.view_token);
    let supplied = request.headers().get(AUTHORIZATION).map(HeaderValue::as_bytes).unwrap_or_default();
    let admitted = request.method() == Method::OPTIONS || bool::from(supplied.ct_eq(expected.as_bytes()));
    let mut response = if admitted { next.run(request).await } else { ServiceError::Unauthorized.into_response() };
    let headers = response.headers_mut();
    headers.insert(VARY, HeaderValue::from_static("origin"));
    if let Some(origin) = origin {
        headers.insert(ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        headers.insert(ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("POST"));
        headers.insert(ACCESS_CONTROL_ALLOW_HEADERS, HeaderValue::from_static("authorization, content-type"));
        headers.insert("access-control-allow-private-network", HeaderValue::from_static("true"));
    }
    response
}
