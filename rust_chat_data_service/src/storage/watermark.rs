//! Global watermark sequence allocator, `service_meta` helpers, and wall-clock time utility.

use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, Transaction};

pub(crate) struct TxSeqAllocator {
    allocated: Option<u64>,
}

impl TxSeqAllocator {
    pub(crate) fn new() -> Self {
        Self { allocated: None }
    }

    pub(crate) fn next(&mut self, transaction: &Transaction<'_>) -> Result<u64> {
        if let Some(seq) = self.allocated {
            return Ok(seq);
        }
        let current = current_hub_seq(transaction)?;
        let next = current + 1;
        transaction.execute(
            "INSERT INTO service_meta(key, value) VALUES('hub_seq', ?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [next.to_string()],
        )?;
        self.allocated = Some(next);
        Ok(next)
    }

    pub(crate) fn allocated(&self) -> Option<u64> {
        self.allocated
    }
}

pub(crate) fn current_hub_seq(transaction: &Transaction<'_>) -> Result<u64> {
    let value: Option<String> = transaction
        .query_row(
            "SELECT value FROM service_meta WHERE key='hub_seq'",
            [],
            |row| row.get(0),
        )
        .optional()?;
    Ok(value.and_then(|v| v.parse::<u64>().ok()).unwrap_or(0))
}

/// Reads the authoritative global Hub watermark pair `(hub_epoch, latest_seq)`.
pub(crate) fn read_hub_meta(tx: &Transaction<'_>) -> Result<(String, u64)> {
    let hub_epoch: String = tx
        .query_row(
            "SELECT value FROM service_meta WHERE key='hub_epoch'",
            [],
            |row| row.get(0),
        )
        .optional()?
        .unwrap_or_default();
    let latest_seq = current_hub_seq(tx)?;
    Ok((hub_epoch, latest_seq))
}

pub(crate) fn current_global_revision(transaction: &Transaction<'_>) -> Result<i64> {
    transaction
        .query_row(
            "SELECT CAST(value AS INTEGER) FROM service_meta
             WHERE key='global_content_revision'",
            [],
            |row| row.get(0),
        )
        .map_err(Into::into)
}

pub(crate) fn next_global_revision(transaction: &Transaction<'_>) -> Result<i64> {
    let current = current_global_revision(transaction)?;
    let next = current + 1;
    transaction.execute(
        "UPDATE service_meta SET value=?1 WHERE key='global_content_revision'",
        [next.to_string()],
    )?;
    Ok(next)
}

pub(crate) fn meta_optional_i64(connection: &Connection, key: &str) -> Result<Option<i64>> {
    let value: Option<String> = connection
        .query_row(
            "SELECT value FROM service_meta WHERE key=?1",
            [key],
            |row| row.get(0),
        )
        .optional()?;
    Ok(value.and_then(|value| value.parse().ok()))
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(i64::MAX)
}
