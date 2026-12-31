//! SQLite storage subsystem decomposed into a strict DAG:
//! - `visibility`: Hub whitelist & sidechat predicates (backed by `vcp_hub_contract`)
//! - `watermark`: sequence allocator, `service_meta` helpers, wall-clock utility
//! - `schema`: schema v6 DDL, lifecycle/rebuild, WAL `ReadPool`
//! - `catalog_repo`: owner/topic/avatar projection, archive transitions, soft-delete cascades
//! - `history_repo`: topic message diffing, Hub visibility/ordinal assignment, index revision tracking
//! - `query_repo`: read-only queries exclusively routed through `ReadPool`

mod catalog_repo;
mod history_repo;
mod query_repo;
mod schema;
mod visibility;
mod watermark;

pub use query_repo::TopicWatermarkState;
pub use schema::{AvatarSourceState, Database, IngestCommit, SearchUpdate};
pub(crate) use visibility::{extract_owner_hub_metadata, is_sidechat_topic, OwnerHubMetadata};
pub use visibility::{is_hub_allowed_group_mode, is_hub_allowed_owner, HUB_ALLOWED_OWNER_SQL};
pub use watermark::now_ms;
pub(crate) use watermark::read_hub_meta;

#[cfg(test)]
mod tests {
    use std::{collections::HashSet, path::Path};

    use rusqlite::Connection;

    use super::*;
    use crate::{
        config::SCHEMA_VERSION,
        domain::{
            AvatarKey, AvatarOwnerType, OwnerKey, OwnerRecord, OwnerType, PreparedIngestMessage,
            TopicDefinition, TopicKey, TopicSource,
        },
        ingest::sha256_bytes,
    };

    fn make_msg(id: &str, ord: i64, text: &str, ts: i64) -> PreparedIngestMessage<'static> {
        make_msg_with_meta(
            ord,
            serde_json::json!({
                "id": id,
                "role": "user",
                "content": text,
                "timestamp": ts
            }),
        )
    }

    fn make_msg_with_meta(ord: i64, meta: serde_json::Value) -> PreparedIngestMessage<'static> {
        let raw_json = meta.to_string();
        let raw_hash = sha256_bytes(raw_json.as_bytes());
        let projected =
            vcp_hub_contract::project_raw_message_for_storage(&raw_json, "agent", "agent-w")
                .expect("project test message");
        PreparedIngestMessage::Projected {
            ordinal: ord,
            raw_hash,
            projected,
        }
    }

    fn test_database() -> (tempfile::TempDir, Database) {
        let directory = tempfile::tempdir().expect("create temp database directory");
        let database =
            Database::open(&directory.path().join("chat.sqlite3")).expect("open test database");
        (directory, database)
    }

    #[test]
    fn schema_mismatch_rebuilds_clean_v6_mirror_with_new_epoch() {
        let directory = tempfile::tempdir().expect("create legacy mirror temp dir");
        let db_path = directory.path().join("chat_data.sqlite3");
        {
            let connection = Connection::open(&db_path).expect("open legacy db");
            connection
                .execute_batch(
                    "CREATE TABLE service_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                     INSERT INTO service_meta VALUES
                        ('schema_version', '5'),
                        ('hub_epoch', 'legacy-epoch-v5'),
                        ('hub_seq', '999'),
                        ('clean_shutdown', '1');",
                )
                .expect("seed legacy v5 mirror");
        }

        let database = Database::open(&db_path).expect("rebuild legacy mirror to v6");
        let startup = database.startup_state();
        assert!(startup.schema_migrated);
        assert!(startup.requires_startup_reconcile());
        assert_ne!(database.hub_epoch(), "legacy-epoch-v5");
        assert_eq!(database.current_hub_seq(), 0);

        let conn = database.try_acquire_read_conn().expect("acquire read conn");
        let page_size: i64 = conn
            .query_row("PRAGMA page_size", [], |row| row.get(0))
            .expect("read page_size");
        assert_eq!(page_size, 8192);

        let schema_version: String = conn
            .query_row(
                "SELECT value FROM service_meta WHERE key='schema_version'",
                [],
                |row| row.get(0),
            )
            .expect("read schema_version");
        assert_eq!(schema_version, SCHEMA_VERSION.to_string());

        let tables: HashSet<String> = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table'")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(0))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(!tables.contains("history_sources"));
        assert!(tables.contains("topics"));
        assert!(tables.contains("messages"));

        let msg_cols: HashSet<String> = conn
            .prepare("PRAGMA table_info(messages)")
            .unwrap()
            .query_map([], |row| row.get::<_, String>(1))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap();
        assert!(msg_cols.contains("topic_row_id"));
        assert!(msg_cols.contains("content"));
        assert!(msg_cols.contains("raw_hash"));
        assert!(msg_cols.contains("content_hash"));
        assert!(msg_cols.contains("extra_json"));
        assert!(!msg_cols.contains("metadata_json"));
        assert!(!msg_cols.contains("content_text"));
        assert!(!msg_cols.contains("hub_projected_json"));
    }

    #[test]
    fn watermark_invariants_cover_visibility_private_fields_replace_and_archive_restore() {
        let (dir, database) = test_database();
        let user_data_dir = dir.path().join("UserData");
        let owner = OwnerRecord {
            key: OwnerKey {
                owner_type: OwnerType::Agent,
                owner_id: "agent-w".to_string(),
            },
            display_name: "Agent W".to_string(),
            config_path: dir.path().join("Agents/agent-w/config.json"),
            topics: vec![TopicDefinition {
                topic_id: "topic-w".to_string(),
                display_name: Some("Topic W".to_string()),
                created_at: Some(10),
                metadata: serde_json::json!({"id": "topic-w", "name": "Topic W"}),
            }],
        };
        let meta = OwnerHubMetadata {
            owner_mode: String::new(),
            metadata_json: "{}".to_string(),
            sidechat_topic_ids: HashSet::new(),
            archived_topics: Vec::new(),
        };
        database
            .upsert_owner_projected(&owner, &meta, &user_data_dir)
            .expect("seed owner");

        let source = TopicSource {
            key: TopicKey {
                owner_type: OwnerType::Agent,
                owner_id: "agent-w".to_string(),
                topic_id: "topic-w".to_string(),
            },
            source_path: user_data_dir.join("agent-w/topics/topic-w/history.json"),
        };

        let h1 = sha256_bytes(b"h1");
        let h1_priv = sha256_bytes(b"h1-priv");
        let h2 = sha256_bytes(b"h2");
        let h3 = sha256_bytes(b"h3");
        let h4 = sha256_bytes(b"h4");

        // 1. Mixed visible + hidden checkpoint -> dense hub_ordinal [0, 1] and hub_message_count = 2, raw count = 3.
        let hidden_cp = make_msg_with_meta(
            1,
            serde_json::json!({
                "id": "cp1",
                "role": "user",
                "content": "summary",
                "timestamp": 15,
                "contextCompaction": { "kind": "vchat-context-checkpoint" }
            }),
        );
        let commit1 = database
            .ingest_topic(
                &source,
                &[
                    make_msg("m0", 0, "zero", 10),
                    hidden_cp.clone(),
                    make_msg("m1", 2, "one", 20),
                ],
                1,
                100,
                &h1,
            )
            .expect("initial ingest");
        assert_eq!(commit1.message_count, 3);
        assert_eq!(commit1.hub_message_count, 2);
        assert_eq!(commit1.history_reset_seq, 0);

        // 1b. Changing ONLY a desktop-private unknown JSON field updates raw_hash without
        // advancing msg_change_seq or content_revision (zero mobile/Tantivy churn).
        let m0_private_field = make_msg_with_meta(
            0,
            serde_json::json!({
                "id": "m0",
                "role": "user",
                "content": "zero",
                "timestamp": 10,
                "desktopOnlyCanvasMeta": {"version": 99}
            }),
        );
        let commit_priv = database
            .ingest_topic(
                &source,
                &[
                    m0_private_field,
                    hidden_cp.clone(),
                    make_msg("m1", 2, "one", 20),
                ],
                2,
                105,
                &h1_priv,
            )
            .expect("desktop private field edit");
        assert_eq!(commit_priv.msg_change_seq, commit1.msg_change_seq);
        assert_eq!(commit_priv.revision, commit1.revision);

        // 2. Visibility 1 -> 0 at tail (m1 marked removed): bumps change_seq, hub_message_count -> 1, no history_reset.
        let removed_m1 = make_msg_with_meta(
            2,
            serde_json::json!({
                "id": "m1",
                "role": "user",
                "content": "one",
                "timestamp": 20,
                "status": "removed"
            }),
        );
        let commit2 = database
            .ingest_topic(
                &source,
                &[make_msg("m0", 0, "zero", 10), hidden_cp.clone(), removed_m1],
                3,
                110,
                &h2,
            )
            .expect("hide tail m1");
        assert_eq!(commit2.hub_message_count, 1);
        assert_eq!(commit2.history_reset_seq, 0);
        assert!(commit2.msg_change_seq > commit1.msg_change_seq);

        // 3. In-place non-tail replacement [m0(0), m2(1)] -> [m3(0), m2(1)] MUST bump history_reset_seq (P1-5a).
        let commit3 = database
            .ingest_topic(
                &source,
                &[make_msg("m0", 0, "zero", 10), make_msg("m2", 1, "two", 30)],
                4,
                120,
                &h3,
            )
            .expect("append m2");
        assert_eq!(commit3.history_reset_seq, 0);
        let commit4 = database
            .ingest_topic(
                &source,
                &[make_msg("m3", 0, "three", 12), make_msg("m2", 1, "two", 30)],
                5,
                125,
                &h4,
            )
            .expect("in-place replace m0 with m3");
        assert_eq!(commit4.history_reset_seq, commit4.msg_change_seq);
        assert!(commit4.history_reset_seq > commit3.msg_change_seq);

        // 4. Archive -> Unarchive advances both msg_change_seq and history_reset_seq (P1-4a).
        let archived_owner = OwnerRecord {
            topics: Vec::new(),
            ..owner.clone()
        };
        let archived_meta = OwnerHubMetadata {
            archived_topics: owner.topics.clone(),
            ..meta.clone()
        };
        database
            .upsert_owner_projected(&archived_owner, &archived_meta, &user_data_dir)
            .expect("archive topic");
        database
            .upsert_owner_projected(&owner, &meta, &user_data_dir)
            .expect("unarchive topic");

        let wm = database
            .topic_watermark_state(&source.key)
            .expect("read watermark")
            .expect("topic exists");
        assert!(wm.msg_change_seq > commit4.msg_change_seq);
        assert_eq!(wm.history_reset_seq, wm.msg_change_seq);

        // 5. Revive deleted owner + avatar + message with identical source_hash.
        let avatar_key = AvatarKey {
            owner_type: AvatarOwnerType::Agent,
            owner_id: "agent-w".to_string(),
        };
        database
            .upsert_avatar(
                &avatar_key,
                Path::new("a.png"),
                &"a".repeat(64),
                1.0,
                16,
                100,
            )
            .expect("seed avatar");
        database
            .reconcile_missing_owners(&HashSet::new())
            .expect("delete owner");
        database
            .upsert_owner_projected(&owner, &meta, &user_data_dir)
            .expect("revive owner");
        let revived = database
            .ingest_topic(&source, &[make_msg("m3", 0, "three", 12)], 5, 125, &h4)
            .expect("re-ingest after revive");
        assert!(revived.changed);
        assert_eq!(revived.hub_message_count, 1);
    }
}
