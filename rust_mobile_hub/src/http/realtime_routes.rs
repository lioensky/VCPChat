use std::{convert::Infallible, time::Duration};

use axum::{
    extract::{State, WebSocketUpgrade},
    http::{header::CACHE_CONTROL, HeaderName, HeaderValue},
    response::{
        sse::{Event as SseEvent, KeepAlive, Sse},
        IntoResponse,
    },
};

use super::AppState;

pub(super) async fn ws_hub_handler(
    State(state): State<AppState>,
    ws: WebSocketUpgrade,
) -> impl IntoResponse {
    state.ws_hub.upgrade(ws)
}

pub(super) async fn hub_live_stream(State(state): State<AppState>) -> impl IntoResponse {
    let sub = state.live_hub.subscribe();
    let stream = futures::stream::unfold(sub, |mut sub| async move {
        let frame = sub.next_frame().await?;
        let event = SseEvent::default()
            .event(frame.event)
            .data(frame.data.as_ref());
        Some((Ok::<SseEvent, Infallible>(event), sub))
    });
    let sse = Sse::new(stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(15))
            .text("keepalive"),
    );
    let mut response = sse.into_response();
    let headers = response.headers_mut();
    headers.insert(
        CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-transform"),
    );
    headers.insert(
        HeaderName::from_static("x-accel-buffering"),
        HeaderValue::from_static("no"),
    );
    response
}
