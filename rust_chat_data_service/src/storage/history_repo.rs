//! Topic history ingestion, incremental diffing, Hub visibility/ordinal computation,
//! and Tantivy index revision tracking.

use std::collections::{HashMap, HashSet};

use anyhow::Result;
use rusqlite::{params, OptionalExtension, Transaction, TransactionBehavior};

use super::{
    schema::{Database, IngestCommit, SearchUpdate},
    watermark::{next_global_revision, now_ms, TxSeqAllocator},
};
use crate::domain::{PreparedIngestMessage, TopicKey, TopicSource};

impl Database {
    pub fn mark_history_source_missing(&self, source: &TopicSource) -> Result<bool> {
        let connection = self.connection.lock();
        let updated = connection.execute(
            "UPDATE topics SET
                source_mtime_ns=0,
                source_size=0,
                source_hash=NULL
             WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3
               AND deleted_at IS NULL AND source_hash IS NOT NULL",
            params![
                source.key.owner_type.as_str(),
                source.key.owner_id,
                source.key.topic_id,
            ],
        )?;
        Ok(updated > 0)
    }

    pub fn touch_unchanged_topic_source(
        &self,
        key: &TopicKey,
        mtime_ns: i64,
        file_size: i64,
        source_hash: &[u8; 32],
    ) -> Result<Option<IngestCommit>> {
        let read_state = {
            let connection = self.acquire_read_conn_sync()?;
            connection
                .query_row(
                    "SELECT topic_row_id, source_mtime_ns, source_size, source_hash,
                            content_revision, indexed_revision, msg_change_seq,
                            history_reset_seq, hub_message_count, message_count
                     FROM topics
                     WHERE owner_type=?1 AND owner_id=?2 AND topic_id=?3
                       AND deleted_at IS NULL",
                    params![key.owner_type.as_str(), key.owner_id, key.topic_id],
                    |row| {
                        let stored_hash: Option<Vec<u8>> = row.get(3)?;
                        Ok((
                            row.get::<_, i64>(0)?,
                            row.get::<_, i64>(1)?,
                            row.get::<_, i64>(2)?,
                            stored_hash,
                            row.get::<_, i64>(4)?,
                            row.get::<_, i64>(5)?,
                            row.get::<_, i64>(6)?.max(0) as u64,
                            row.get::<_, i64>(7)?.max(0) as u64,
                            row.get::<_, i64>(8)?.max(0) as usize,
                            row.get::<_, i64>(9)?.max(0) as usize,
                        ))
                    },
                )
                .optional()?
        };
        let Some((
            topic_row_id,
            prev_mtime,
            prev_size,
            Some(prev_hash),
            revision,
            indexed_revision,
            msg_change_seq,
            history_reset_seq,
            hub_message_count,
            message_count,
        )) = read_state
        else {
            return Ok(None);
        };
        if prev_hash.as_slice() != source_hash {
            return Ok(None);
        }

        if prev_mtime != mtime_ns || prev_size != file_size {
            let connection = self.connection.lock();
            connection.execute(
                "UPDATE topics SET source_mtime_ns=?2, source_size=?3
                 WHERE topic_row_id=?1 AND source_hash=?4",
                params![topic_row_id, mtime_ns, file_size, source_hash.as_slice()],
            )?;
        }

        Ok(Some(IngestCommit {
            topic_row_id,
            revision,
            changed: false,
            search_update: SearchUpdate::for_revision_gap(revision, indexed_revision),
            message_count,
            hub_message_count,
            msg_change_seq,
            history_reset_seq,
        }))
    }

    #[cfg(test)]
    pub fn ingest_topic(
        &self,
        source: &TopicSource,
        messages: &[PreparedIngestMessage<'_>],
        mtime_ns: i64,
        file_size: i64,
        source_hash: &[u8; 32],
    ) -> Result<IngestCommit> {
        self.ingest_topic_with_publish(source, messages, mtime_ns, file_size, source_hash, true)
            .map(|(commit, _)| commit)
    }

    pub(crate) fn ingest_topic_with_publish(
        &self,
        source: &TopicSource,
        messages: &[PreparedIngestMessage<'_>],
        mtime_ns: i64,
        file_size: i64,
        source_hash: &[u8; 32],
        publish: bool,
    ) -> Result<(IngestCommit, Option<u64>)> {
        let now = now_ms();
        let mut connection = self.connection.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        struct LiveTopicRow {
            topic_row_id: i64,
            prev_mtime: i64,
            prev_size: i64,
            previous_hash: Option<Vec<u8>>,
            previous_content_revision: i64,
            previous_indexed_revision: i64,
            previous_msg_change_seq: u64,
            previous_history_reset_seq: u64,
            previous_hub_message_count: usize,
        }
        let topic_row: Option<LiveTopicRow> = transaction
            .query_row(
                "SELECT t.topic_row_id, t.source_mtime_ns, t.source_size, t.source_hash,
                        t.content_revision, t.indexed_revision, t.msg_change_seq,
                        t.history_reset_seq, t.hub_message_count
                 FROM topics t
                 JOIN owners o ON o.owner_type=t.owner_type AND o.owner_id=t.owner_id
                 WHERE t.owner_type=?1 AND t.owner_id=?2 AND t.topic_id=?3
                   AND t.deleted_at IS NULL AND o.deleted_at IS NULL",
                params![
                    source.key.owner_type.as_str(),
                    source.key.owner_id,
                    source.key.topic_id,
                ],
                |row| {
                    Ok(LiveTopicRow {
                        topic_row_id: row.get(0)?,
                        prev_mtime: row.get(1)?,
                        prev_size: row.get(2)?,
                        previous_hash: row.get(3)?,
                        previous_content_revision: row.get(4)?,
                        previous_indexed_revision: row.get(5)?,
                        previous_msg_change_seq: row.get::<_, i64>(6)?.max(0) as u64,
                        previous_history_reset_seq: row.get::<_, i64>(7)?.max(0) as u64,
                        previous_hub_message_count: row.get::<_, i64>(8)?.max(0) as usize,
                    })
                },
            )
            .optional()?;
        let Some(LiveTopicRow {
            topic_row_id,
            prev_mtime,
            prev_size,
            previous_hash,
            previous_content_revision,
            previous_indexed_revision,
            previous_msg_change_seq,
            previous_history_reset_seq,
            previous_hub_message_count,
        }) = topic_row
        else {
            anyhow::bail!("history source owner or topic is deleted");
        };

        if previous_hash.as_deref() == Some(source_hash.as_slice()) {
            if prev_mtime != mtime_ns || prev_size != file_size {
                transaction.execute(
                    "UPDATE topics SET source_mtime_ns=?2, source_size=?3
                     WHERE topic_row_id=?1",
                    params![topic_row_id, mtime_ns, file_size],
                )?;
                transaction.commit()?;
            }
            return Ok((
                IngestCommit {
                    topic_row_id,
                    revision: previous_content_revision,
                    changed: false,
                    search_update: SearchUpdate::for_revision_gap(
                        previous_content_revision,
                        previous_indexed_revision,
                    ),
                    message_count: messages.len(),
                    hub_message_count: previous_hub_message_count,
                    msg_change_seq: previous_msg_change_seq,
                    history_reset_seq: previous_history_reset_seq,
                },
                None,
            ));
        }

        let existing = load_active_message_states(&transaction, topic_row_id)?;
        let incoming_ids: HashSet<&str> = messages.iter().map(|m| m.msg_id()).collect();

        // Assign dense Hub-visible ordinals `[0..hub_message_count-1]` without altering raw desktop `ordinal`.
        let mut next_hub_ordinal: i64 = 0;
        let incoming_hub_ordinals: Vec<Option<i64>> = messages
            .iter()
            .map(|msg| {
                if msg.hub_visible() {
                    let ord = next_hub_ordinal;
                    next_hub_ordinal += 1;
                    Some(ord)
                } else {
                    None
                }
            })
            .collect();
        let new_hub_message_count = next_hub_ordinal;

        let had_old_visible = existing.values().any(|prev| prev.hub_visible);
        let mut max_surviving_hub_ordinal: Option<i64> = None;
        let mut min_new_visible_hub_ordinal: Option<i64> = None;
        let mut hub_ordinal_shifted = false;

        for (message, &new_hub_ord) in messages.iter().zip(&incoming_hub_ordinals) {
            if !message.hub_visible() {
                continue;
            }
            let Some(new_ord) = new_hub_ord else {
                continue;
            };
            match existing.get(message.msg_id()) {
                Some(prev) if prev.hub_visible => {
                    if prev.hub_ordinal != Some(new_ord) {
                        hub_ordinal_shifted = true;
                    }
                    if let Some(prev_ord) = prev.hub_ordinal {
                        max_surviving_hub_ordinal = Some(
                            max_surviving_hub_ordinal.map_or(prev_ord, |cur| cur.max(prev_ord)),
                        );
                    }
                }
                _ => {
                    min_new_visible_hub_ordinal =
                        Some(min_new_visible_hub_ordinal.map_or(new_ord, |cur| cur.min(new_ord)));
                }
            }
        }

        let non_tail_insertion = if let Some(min_new_ord) = min_new_visible_hub_ordinal {
            match (had_old_visible, max_surviving_hub_ordinal) {
                (false, _) => false,
                (true, None) => true,
                (true, Some(max_surviving)) => min_new_ord <= max_surviving,
            }
        } else {
            false
        };
        let hub_history_reset = hub_ordinal_shifted || non_tail_insertion;

        let mut seq = TxSeqAllocator::new();
        let mut upserted_row_ids = Vec::new();
        let mut deleted_row_ids = Vec::new();
        let mut search_changed = false;

        // Static soft-delete tombstones for removed messages.
        {
            let mut delete_visible_message = transaction.prepare_cached(
                "UPDATE messages SET deleted_at=?2, updated_at=?2, hub_ordinal=NULL, change_seq=?3
                 WHERE row_id=?1",
            )?;
            let mut delete_hidden_message = transaction.prepare_cached(
                "UPDATE messages SET deleted_at=?2, updated_at=?2, hub_ordinal=NULL
                 WHERE row_id=?1",
            )?;
            for (msg_id, previous) in &existing {
                if !incoming_ids.contains(msg_id.as_str()) {
                    if previous.hub_visible {
                        let tx_seq = seq.next(&transaction)?;
                        delete_visible_message.execute(params![
                            previous.row_id,
                            now,
                            tx_seq as i64
                        ])?;
                        deleted_row_ids.push(previous.row_id);
                        search_changed = true;
                    } else {
                        delete_hidden_message.execute(params![previous.row_id, now])?;
                    }
                }
            }
        }

        let mut last_message_at: i64 = 0;
        {
            let mut shift_raw_ordinal_only =
                transaction.prepare_cached("UPDATE messages SET ordinal=?2 WHERE row_id=?1")?;
            let mut shift_hub_ordinal = transaction
                .prepare_cached("UPDATE messages SET ordinal=?2, hub_ordinal=?3 WHERE row_id=?1")?;
            let mut update_private_raw_hash = transaction.prepare_cached(
                "UPDATE messages SET raw_hash=?2, ordinal=?3, hub_ordinal=?4 WHERE row_id=?1",
            )?;
            let mut upsert_message = transaction.prepare_cached(
                "INSERT INTO messages(
                    topic_row_id, msg_id, ordinal, hub_visible, hub_ordinal,
                    role, speaker_name, speaker_agent_id, content,
                    timestamp, updated_at, finish_reason,
                    raw_hash, content_hash, extra_json, change_seq, deleted_at
                 ) VALUES(
                    ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, NULL
                 )
                 ON CONFLICT(topic_row_id, msg_id) DO UPDATE SET
                    ordinal=excluded.ordinal,
                    hub_visible=excluded.hub_visible,
                    hub_ordinal=excluded.hub_ordinal,
                    role=excluded.role,
                    speaker_name=excluded.speaker_name,
                    speaker_agent_id=excluded.speaker_agent_id,
                    content=excluded.content,
                    timestamp=excluded.timestamp,
                    updated_at=excluded.updated_at,
                    finish_reason=excluded.finish_reason,
                    raw_hash=excluded.raw_hash,
                    content_hash=excluded.content_hash,
                    extra_json=excluded.extra_json,
                    change_seq=excluded.change_seq,
                    deleted_at=NULL
                 RETURNING row_id",
            )?;

            for (message, &new_hub_ord) in messages.iter().zip(&incoming_hub_ordinals) {
                let fallback_projected;
                let (ordinal, raw_hash, projected_opt) = match message {
                    PreparedIngestMessage::Reused {
                        msg_id,
                        ordinal,
                        raw_hash,
                        raw_json,
                        ..
                    } => {
                        if let Some(prev) = existing
                            .get(msg_id.as_str())
                            .filter(|prev| prev.raw_hash == *raw_hash)
                        {
                            if prev.hub_visible {
                                last_message_at =
                                    last_message_at.max(prev.updated_at.max(prev.timestamp));
                            }
                            let raw_ord_changed = prev.ordinal != *ordinal;
                            let hub_ord_changed = prev.hub_ordinal != new_hub_ord;
                            if raw_ord_changed || hub_ord_changed {
                                if hub_ord_changed {
                                    if new_hub_ord.is_some() {
                                        let _ = seq.next(&transaction)?;
                                    }
                                    shift_hub_ordinal.execute(params![
                                        prev.row_id,
                                        ordinal,
                                        new_hub_ord
                                    ])?;
                                } else {
                                    shift_raw_ordinal_only
                                        .execute(params![prev.row_id, ordinal])?;
                                }
                            }
                            continue;
                        }
                        // Fallback when a concurrent revive cleared the row before tx lock.
                        fallback_projected = vcp_hub_contract::project_raw_message_for_storage(
                            raw_json,
                            source.key.owner_type.as_str(),
                            &source.key.owner_id,
                        )
                        .map_err(anyhow::Error::msg)?;
                        (*ordinal, *raw_hash, &fallback_projected)
                    }
                    PreparedIngestMessage::Projected {
                        ordinal,
                        raw_hash,
                        projected,
                    } => (*ordinal, *raw_hash, projected),
                };

                let previous = existing.get(projected_opt.msg_id.as_str());
                let was_visible = previous.is_some_and(|prev| prev.hub_visible);
                let now_visible = projected_opt.hub_visible;
                let visibility_changed = was_visible != now_visible;

                // If only an unknown desktop-private JSON field changed while all synced/indexed
                // fields remain identical, update `raw_hash` silently without churning Hub/Tantivy.
                let only_private_field_changed = previous.is_some_and(|prev| {
                    prev.hub_visible == now_visible
                        && prev.role == projected_opt.role
                        && prev.speaker_name == projected_opt.speaker_name
                        && prev.speaker_agent_id == projected_opt.speaker_agent_id
                        && prev.timestamp == projected_opt.timestamp
                        && prev.finish_reason == projected_opt.finish_reason
                        && prev.content_hash == projected_opt.content_hash
                        && prev.extra_json == projected_opt.extra_json
                        && projected_opt
                            .updated_at
                            .is_none_or(|u| u == prev.updated_at)
                        && (now_visible || prev.raw_hash == raw_hash)
                });
                if only_private_field_changed {
                    let prev = previous.expect("checked above");
                    if prev.hub_visible {
                        last_message_at = last_message_at.max(prev.updated_at.max(prev.timestamp));
                    }
                    let hub_ord_changed = prev.hub_ordinal != new_hub_ord;
                    if hub_ord_changed && new_hub_ord.is_some() {
                        let _ = seq.next(&transaction)?;
                    }
                    update_private_raw_hash.execute(params![
                        prev.row_id,
                        raw_hash.as_slice(),
                        ordinal,
                        new_hub_ord,
                    ])?;
                    continue;
                }

                let effective_updated_at = resolve_message_updated_at(
                    projected_opt.updated_at,
                    projected_opt.timestamp,
                    previous.map(|prev| (&prev.raw_hash, prev.updated_at)),
                    &raw_hash,
                    now,
                );
                if now_visible {
                    last_message_at =
                        last_message_at.max(effective_updated_at.max(projected_opt.timestamp));
                }

                let hub_relevant = visibility_changed || now_visible;
                let row_change_seq = if hub_relevant {
                    seq.next(&transaction)? as i64
                } else {
                    previous.map_or(0, |prev| prev.change_seq)
                };

                let row_id: i64 = upsert_message.query_row(
                    params![
                        topic_row_id,
                        projected_opt.msg_id,
                        ordinal,
                        i64::from(now_visible),
                        new_hub_ord,
                        projected_opt.role,
                        projected_opt.speaker_name,
                        projected_opt.speaker_agent_id,
                        projected_opt.raw_content,
                        projected_opt.timestamp,
                        effective_updated_at,
                        projected_opt.finish_reason,
                        raw_hash.as_slice(),
                        projected_opt.content_hash.as_ref().map(|h| h.as_slice()),
                        projected_opt.extra_json,
                        row_change_seq,
                    ],
                    |row| row.get(0),
                )?;

                if now_visible {
                    let search_fields_changed = previous.is_none_or(|prev| {
                        !prev.hub_visible
                            || prev.content_hash != projected_opt.content_hash
                            || prev.speaker_name != projected_opt.speaker_name
                    });
                    if search_fields_changed {
                        upserted_row_ids.push(row_id);
                        search_changed = true;
                    }
                } else if was_visible {
                    deleted_row_ids.push(row_id);
                    search_changed = true;
                }
            }
        }

        if hub_history_reset {
            let _ = seq.next(&transaction)?;
        }

        let revision = if search_changed {
            next_global_revision(&transaction)?
        } else {
            previous_content_revision
        };

        let new_message_count = incoming_ids.len() as i64;
        let hub_tx_seq = seq.allocated().map(|value| value as i64);
        let reset_tx_seq = if hub_history_reset { hub_tx_seq } else { None };
        let changed = transaction.execute(
            "UPDATE topics SET
                source_mtime_ns=?2,
                source_size=?3,
                source_hash=?4,
                content_revision=?5,
                message_count=?6,
                hub_message_count=?7,
                last_message_at=?8,
                change_seq=CASE WHEN ?9 IS NOT NULL THEN ?9 ELSE change_seq END,
                msg_change_seq=CASE WHEN ?9 IS NOT NULL THEN ?9 ELSE msg_change_seq END,
                history_reset_seq=CASE WHEN ?10 IS NOT NULL THEN ?10 ELSE history_reset_seq END
             WHERE topic_row_id=?1 AND deleted_at IS NULL",
            params![
                topic_row_id,
                mtime_ns,
                file_size,
                source_hash.as_slice(),
                revision,
                new_message_count,
                new_hub_message_count,
                last_message_at,
                hub_tx_seq,
                reset_tx_seq,
            ],
        )?;
        anyhow::ensure!(changed == 1, "history source topic is missing or deleted");

        let final_msg_change_seq = seq.allocated().unwrap_or(previous_msg_change_seq);
        let final_history_reset_seq = if hub_history_reset {
            seq.allocated().unwrap_or(previous_history_reset_seq)
        } else {
            previous_history_reset_seq
        };

        let allocated_seq = seq.allocated();
        transaction.commit()?;
        drop(connection);
        if publish {
            self.publish_seq(allocated_seq);
        }

        let search_update = if previous_content_revision > previous_indexed_revision {
            SearchUpdate::RewriteTopic
        } else if !search_changed || (upserted_row_ids.is_empty() && deleted_row_ids.is_empty()) {
            SearchUpdate::None
        } else {
            SearchUpdate::Delta {
                upserted_row_ids,
                deleted_row_ids,
            }
        };

        Ok((
            IngestCommit {
                topic_row_id,
                revision,
                changed: true,
                search_update,
                message_count: incoming_ids.len(),
                hub_message_count: new_hub_message_count as usize,
                msg_change_seq: final_msg_change_seq,
                history_reset_seq: final_history_reset_seq,
            },
            allocated_seq,
        ))
    }

    pub fn mark_topics_indexed(&self, topics: &[(i64, i64)]) -> Result<()> {
        if topics.is_empty() {
            return Ok(());
        }
        let mut connection = self.connection.lock();
        let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        {
            let mut stmt = transaction.prepare_cached(
                "UPDATE topics SET indexed_revision=?2
                 WHERE topic_row_id=?1 AND content_revision<=?2",
            )?;
            for &(topic_row_id, revision) in topics {
                stmt.execute(params![topic_row_id, revision])?;
            }
        }
        transaction.commit()?;
        Ok(())
    }
}

struct ActiveMessageState {
    row_id: i64,
    ordinal: i64,
    hub_visible: bool,
    hub_ordinal: Option<i64>,
    role: String,
    speaker_name: Option<String>,
    speaker_agent_id: Option<String>,
    timestamp: i64,
    updated_at: i64,
    finish_reason: Option<String>,
    raw_hash: [u8; 32],
    content_hash: Option<[u8; 32]>,
    extra_json: Option<String>,
    change_seq: i64,
}

fn load_active_message_states(
    transaction: &Transaction<'_>,
    topic_row_id: i64,
) -> Result<HashMap<String, ActiveMessageState>> {
    let mut statement = transaction.prepare(
        "SELECT msg_id, row_id, ordinal, hub_visible, hub_ordinal,
                role, speaker_name, speaker_agent_id, timestamp, updated_at,
                finish_reason, raw_hash, content_hash, extra_json, change_seq
         FROM messages
         WHERE topic_row_id=?1 AND deleted_at IS NULL",
    )?;
    let rows = statement.query_map([topic_row_id], |row| {
        let msg_id: String = row.get(0)?;
        let raw_hash_vec: Vec<u8> = row.get(11)?;
        let raw_hash = <[u8; 32]>::try_from(raw_hash_vec.as_slice()).unwrap_or([0u8; 32]);
        let content_hash_vec: Option<Vec<u8>> = row.get(12)?;
        let content_hash = content_hash_vec
            .as_deref()
            .and_then(|b| <[u8; 32]>::try_from(b).ok());
        Ok((
            msg_id,
            ActiveMessageState {
                row_id: row.get(1)?,
                ordinal: row.get(2)?,
                hub_visible: row.get::<_, i64>(3)? != 0,
                hub_ordinal: row.get(4)?,
                role: row.get(5)?,
                speaker_name: row.get(6)?,
                speaker_agent_id: row.get(7)?,
                timestamp: row.get(8)?,
                updated_at: row.get(9)?,
                finish_reason: row.get(10)?,
                raw_hash,
                content_hash,
                extra_json: row.get(13)?,
                change_seq: row.get(14)?,
            },
        ))
    })?;
    rows.collect::<rusqlite::Result<_>>().map_err(Into::into)
}

fn resolve_message_updated_at(
    physical_updated_at: Option<i64>,
    timestamp: i64,
    previous: Option<(&[u8; 32], i64)>,
    raw_hash: &[u8; 32],
    detected_at: i64,
) -> i64 {
    if let Some(physical) = physical_updated_at {
        return physical;
    }
    match previous {
        None => {
            if timestamp > 0 {
                timestamp
            } else {
                detected_at
            }
        }
        Some((prev_hash, prev_updated_at)) if prev_hash == raw_hash => prev_updated_at,
        Some(_) => detected_at,
    }
}
