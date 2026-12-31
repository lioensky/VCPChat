use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    io::Write,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use axum::{http::HeaderMap, Json};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::config::{HubError, HubResult};

pub(super) const OP_ID_HEADER: &str = "x-hub-op-id";
const OP_ID_MAX_ENTRIES: usize = 2_048;
const OP_ID_TTL: Duration = Duration::from_secs(10 * 60);

struct HashWriter(Sha256);

impl Write for HashWriter {
    #[inline]
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.update(buf);
        Ok(buf.len())
    }

    #[inline]
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn hash_serializable<T: Serialize + ?Sized>(value: &T) -> [u8; 32] {
    let mut writer = HashWriter(Sha256::new());
    let _ = serde_json::to_writer(&mut writer, value);
    writer.0.finalize().into()
}

pub(super) fn extract_op_id(headers: &HeaderMap) -> HubResult<Option<String>> {
    let Some(raw) = headers.get(OP_ID_HEADER) else {
        return Ok(None);
    };
    let s = raw
        .to_str()
        .map_err(|_| HubError::BadRequest(format!("header '{OP_ID_HEADER}' must be valid ASCII")))?
        .trim();
    if s.is_empty() || s.len() > 128 || s.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err(HubError::BadRequest(format!(
            "header '{OP_ID_HEADER}' must be a non-empty ASCII identifier up to 128 chars"
        )));
    }
    Ok(Some(s.to_string()))
}

struct OpIdEntry {
    payload_hash: [u8; 32],
    value: Value,
    inserted_at: Instant,
    seq: u64,
}

struct InFlightOp {
    payload_hash: [u8; 32],
    done_rx: watch::Receiver<bool>,
}

/// Strictly bounded LRU + TTL map maintaining `entries.len() == lru.len() <= max_entries`
/// without stale-entry queue bloat.
struct OpIdCacheInner {
    entries: HashMap<String, OpIdEntry>,
    lru: BTreeMap<u64, String>,
    in_flight: HashMap<String, InFlightOp>,
    next_seq: u64,
}

impl OpIdCacheInner {
    fn next_seq(&mut self) -> u64 {
        self.next_seq = self.next_seq.wrapping_add(1);
        self.next_seq
    }

    fn remove_key(&mut self, key: &str) {
        if let Some(old) = self.entries.remove(key) {
            self.lru.remove(&old.seq);
        }
    }

    fn prune_expired_oldest(&mut self, now: Instant, ttl: Duration) {
        while let Some((&seq, key)) = self.lru.first_key_value() {
            let expired = self
                .entries
                .get(key)
                .is_none_or(|entry| now.duration_since(entry.inserted_at) >= ttl);
            if expired {
                let stale_key = self.lru.remove(&seq).expect("checked first key exists");
                self.entries.remove(&stale_key);
            } else {
                break;
            }
        }
    }
}

#[derive(Clone)]
pub struct OpIdCache {
    inner: Arc<Mutex<OpIdCacheInner>>,
    max_entries: usize,
    ttl: Duration,
}

impl Default for OpIdCache {
    fn default() -> Self {
        Self::new(OP_ID_MAX_ENTRIES, OP_ID_TTL)
    }
}

struct InFlightGuard {
    key: String,
    done_tx: watch::Sender<bool>,
    inner: Arc<Mutex<OpIdCacheInner>>,
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .in_flight
            .remove(&self.key);
        let _ = self.done_tx.send(true);
    }
}

impl OpIdCache {
    pub fn new(max_entries: usize, ttl: Duration) -> Self {
        Self {
            inner: Arc::new(Mutex::new(OpIdCacheInner {
                entries: HashMap::new(),
                lru: BTreeMap::new(),
                in_flight: HashMap::new(),
                next_seq: 0,
            })),
            max_entries: max_entries.max(1),
            ttl,
        }
    }

    pub fn get(&self, key: &str, payload_hash: &[u8; 32]) -> HubResult<Option<Value>> {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        let expired = inner
            .entries
            .get(key)
            .is_some_and(|e| now.duration_since(e.inserted_at) >= self.ttl);
        if expired {
            inner.remove_key(key);
            return Ok(None);
        }
        let Some(existing) = inner.entries.get(key) else {
            return Ok(None);
        };
        if existing.payload_hash != *payload_hash {
            return Err(HubError::Conflict(
                "X-Hub-Op-Id reused with a different request payload".to_string(),
            ));
        }

        let new_seq = inner.next_seq();
        let (old_seq, value) = {
            let entry = inner.entries.get_mut(key).expect("checked entry exists");
            let prev = entry.seq;
            entry.seq = new_seq;
            (prev, entry.value.clone())
        };
        inner.lru.remove(&old_seq);
        inner.lru.insert(new_seq, key.to_string());
        Ok(Some(value))
    }

    pub fn insert(&self, key: String, payload_hash: [u8; 32], value: Value) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        inner.prune_expired_oldest(now, self.ttl);
        inner.remove_key(&key);

        let seq = inner.next_seq();
        inner.entries.insert(
            key.clone(),
            OpIdEntry {
                payload_hash,
                value,
                inserted_at: now,
                seq,
            },
        );
        inner.lru.insert(seq, key);

        while inner.entries.len() > self.max_entries {
            let Some((_, oldest_key)) = inner.lru.pop_first() else {
                break;
            };
            inner.entries.remove(&oldest_key);
        }
    }

    pub async fn run_idempotent<F, Fut>(
        &self,
        op_id: Option<&str>,
        route_key: &str,
        payload_hash: &[u8; 32],
        f: F,
    ) -> HubResult<Value>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = HubResult<Value>>,
    {
        let Some(op_id) = op_id else {
            return f().await;
        };
        let cache_key = format!("{route_key}|{op_id}");

        let _guard = loop {
            if let Some(cached) = self.get(&cache_key, payload_hash)? {
                return Ok(cached);
            }
            enum Slot {
                Wait(watch::Receiver<bool>),
                Own(InFlightGuard),
            }
            let slot = {
                let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(in_flight) = inner.in_flight.get(&cache_key) {
                    if in_flight.payload_hash != *payload_hash {
                        return Err(HubError::Conflict(
                            "X-Hub-Op-Id reused with a different request payload".to_string(),
                        ));
                    }
                    Slot::Wait(in_flight.done_rx.clone())
                } else {
                    let (done_tx, done_rx) = watch::channel(false);
                    inner.in_flight.insert(
                        cache_key.clone(),
                        InFlightOp {
                            payload_hash: *payload_hash,
                            done_rx,
                        },
                    );
                    Slot::Own(InFlightGuard {
                        key: cache_key.clone(),
                        done_tx,
                        inner: self.inner.clone(),
                    })
                }
            };
            match slot {
                // Level-triggered watch::Receiver eliminates lost-wakeup deadlocks (GW-G2).
                Slot::Wait(mut done_rx) => {
                    let _ = done_rx.wait_for(|&done| done).await;
                }
                Slot::Own(guard) => break guard,
            }
        };

        let result = f().await?;
        self.insert(cache_key, *payload_hash, result.clone());
        Ok(result)
    }
}

/// Unified idempotent JSON write executor replacing per-handler `extract_op_id + hash + run_idempotent`
/// boilerplate. Hashes `payload` before moving it into `f` to avoid extra cloning.
pub async fn idempotent_write<P, F, Fut>(
    cache: &OpIdCache,
    headers: &HeaderMap,
    route_key: &str,
    payload: P,
    f: F,
) -> HubResult<Json<Value>>
where
    P: Serialize,
    F: FnOnce(P) -> Fut,
    Fut: Future<Output = HubResult<Value>>,
{
    let payload_hash = hash_serializable(&payload);
    idempotent_write_hashed(cache, headers, route_key, &payload_hash, move || f(payload)).await
}

/// Unified idempotent write executor when the caller already computed a streaming SHA-256 hash.
pub async fn idempotent_write_hashed<F, Fut>(
    cache: &OpIdCache,
    headers: &HeaderMap,
    route_key: &str,
    payload_hash: &[u8; 32],
    f: F,
) -> HubResult<Json<Value>>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = HubResult<Value>>,
{
    let op_id = extract_op_id(headers)?;
    let result = cache
        .run_idempotent(op_id.as_deref(), route_key, payload_hash, f)
        .await?;
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::StatusCode, response::IntoResponse};
    use serde_json::json;
    use std::sync::atomic::{AtomicU64, Ordering};

    #[tokio::test]
    async fn op_id_cache_enforces_bounded_lru_ttl_payload_conflict_and_replay() {
        let cache = OpIdCache::new(2, Duration::from_millis(80));
        let calls = Arc::new(AtomicU64::new(0));
        let h1 = hash_serializable(&json!({ "body": 1 }));
        let h1_diff = hash_serializable(&json!({ "body": 999 }));
        let h2 = hash_serializable(&json!({ "body": 2 }));
        let h3 = hash_serializable(&json!({ "body": 3 }));

        let c = calls.clone();
        let r1 = cache
            .run_idempotent(Some("op-1"), "PATCH:/t1", &h1, || async move {
                c.fetch_add(1, Ordering::Relaxed);
                Ok(json!({ "ok": true, "v": 1 }))
            })
            .await
            .unwrap();
        let c = calls.clone();
        let r1_replay = cache
            .run_idempotent(Some("op-1"), "PATCH:/t1", &h1, || async move {
                c.fetch_add(1, Ordering::Relaxed);
                Ok(json!({ "ok": true, "v": 999 }))
            })
            .await
            .unwrap();
        assert_eq!(r1, r1_replay);
        assert_eq!(calls.load(Ordering::Relaxed), 1);

        let conflict = cache
            .run_idempotent(Some("op-1"), "PATCH:/t1", &h1_diff, || async move {
                Ok(json!({ "ok": true }))
            })
            .await
            .unwrap_err();
        assert_eq!(conflict.into_response().status(), StatusCode::CONFLICT);

        cache.insert("PATCH:/t1|op-2".to_string(), h2, json!({ "v": 2 }));
        assert!(cache.get("PATCH:/t1|op-1", &h1).unwrap().is_some());
        cache.insert("PATCH:/t1|op-3".to_string(), h3, json!({ "v": 3 }));
        assert!(cache.get("PATCH:/t1|op-2", &h2).unwrap().is_none());
        assert!(cache.get("PATCH:/t1|op-1", &h1).unwrap().is_some());
        assert!(cache.get("PATCH:/t1|op-3", &h3).unwrap().is_some());

        // Strict bound invariant: entries.len() == lru.len() <= max_entries.
        {
            let inner = cache.inner.lock().unwrap();
            assert_eq!(inner.entries.len(), 2);
            assert_eq!(inner.lru.len(), 2);
        }

        tokio::time::sleep(Duration::from_millis(95)).await;
        assert!(cache.get("PATCH:/t1|op-1", &h1).unwrap().is_none());
    }
}
