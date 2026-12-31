//! SSE watermark event stream (`GET /v1/hub/events`) with monotonic anti-regression
//! and automatic `Lagged` self-healing.

use std::{convert::Infallible, time::Duration};

use axum::{
    extract::State,
    response::sse::{Event, KeepAlive, Sse},
};
use futures::StreamExt;
use rusqlite::TransactionBehavior;
use tokio::sync::broadcast::{self, error::RecvError};
use tokio_util::sync::CancellationToken;

use super::dto::HubSeqAdvanceEvent;
use crate::{
    protocol::AppState,
    storage::{read_hub_meta, Database},
};

const LAGGED_RESYNC_RETRY: Duration = Duration::from_millis(500);

struct EventsStreamState {
    rx: broadcast::Receiver<u64>,
    database: Database,
    hub_epoch: String,
    cancellation: CancellationToken,
    last_emitted_seq: u64,
    needs_resync: bool,
}

async fn query_latest_seq(database: &Database) -> Option<u64> {
    let mut conn = database.acquire_read_conn().await.ok()?;
    tokio::task::spawn_blocking(move || {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Deferred)?;
        let (_, seq) = read_hub_meta(&tx)?;
        tx.commit()?;
        Ok::<_, anyhow::Error>(seq)
    })
    .await
    .ok()
    .and_then(std::result::Result::ok)
}

fn build_seq_event(hub_epoch: &str, latest_seq: u64) -> Event {
    let payload = serde_json::to_string(&HubSeqAdvanceEvent {
        hub_epoch: hub_epoch.to_string(),
        latest_seq,
    })
    .unwrap_or_else(|_| format!(r#"{{"hubEpoch":"","latestSeq":{latest_seq}}}"#));
    Event::default().event("seq_advance").data(payload)
}

pub(crate) async fn hub_events(
    State(state): State<AppState>,
) -> Sse<
    axum::response::sse::KeepAliveStream<
        futures::stream::BoxStream<'static, std::result::Result<Event, Infallible>>,
    >,
> {
    let database = state.reconciler.database().clone();
    let initial = EventsStreamState {
        rx: database.subscribe_seq(),
        hub_epoch: database.hub_epoch().to_string(),
        database,
        cancellation: state.cancellation.clone(),
        last_emitted_seq: 0,
        needs_resync: false,
    };

    let stream = futures::stream::unfold(initial, |mut st| async move {
        loop {
            if st.needs_resync {
                if let Some(latest_seq) = query_latest_seq(&st.database).await {
                    st.needs_resync = false;
                    if latest_seq > st.last_emitted_seq {
                        st.last_emitted_seq = latest_seq;
                        let event = build_seq_event(&st.hub_epoch, latest_seq);
                        return Some((Ok(event), st));
                    }
                }
            }

            let recv = if st.needs_resync {
                tokio::select! {
                    () = st.cancellation.cancelled() => return None,
                    () = tokio::time::sleep(LAGGED_RESYNC_RETRY) => continue,
                    result = st.rx.recv() => result,
                }
            } else {
                tokio::select! {
                    () = st.cancellation.cancelled() => return None,
                    result = st.rx.recv() => result,
                }
            };

            match recv {
                Ok(seq) => {
                    // Monotonic anti-regression: never emit stale ring-buffer values after a Lagged jump.
                    if seq <= st.last_emitted_seq {
                        continue;
                    }
                    st.last_emitted_seq = seq;
                    let event = build_seq_event(&st.hub_epoch, seq);
                    return Some((Ok(event), st));
                }
                Err(RecvError::Lagged(_)) => {
                    if let Some(latest_seq) = query_latest_seq(&st.database).await {
                        st.needs_resync = false;
                        if latest_seq > st.last_emitted_seq {
                            st.last_emitted_seq = latest_seq;
                            let event = build_seq_event(&st.hub_epoch, latest_seq);
                            return Some((Ok(event), st));
                        }
                    } else {
                        // Transient read failure: retry automatically after LAGGED_RESYNC_RETRY even if idle.
                        st.needs_resync = true;
                    }
                }
                Err(RecvError::Closed) => return None,
            }
        }
    });

    Sse::new(stream.boxed()).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
}
