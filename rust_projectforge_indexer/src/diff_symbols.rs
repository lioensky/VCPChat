//! Disk-independent historical snapshot AST symbol diffing & baseline export extraction.
//!
//! Operates strictly on content-addressed compressed `blobs` inside primary or external read-only
//! ProjectForge SQLite ledgers — zero dependency on whether the working directory still exists on
//! disk or has switched Git branches.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension};
use serde::Serialize;
use serde_json::{json, Value};
use tree_sitter::Parser;

use crate::lang::Lang;
use crate::storage::{Result, Store};
use crate::symbols::{normalize_source, outline, Symbol};

const MAX_DIFF_SYMBOL_ITEMS: usize = 64;
const MAX_SNAPSHOT_EXPORT_FILES: usize = 50;
const MAX_DECOMPRESSED_BYTES: usize = 16 * 1024 * 1024;
const MAX_SYMBOLS_PER_NODE: usize = 12;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangedSymbol {
    pub name: String,
    pub qualified: String,
    pub kind: &'static str,
    /// "added" | "modified" | "removed"
    pub change: &'static str,
    pub start: usize,
    pub end: usize,
}

fn slice_symbol_body(lines: &[&str], sym: &Symbol) -> String {
    if lines.is_empty() || sym.start == 0 || sym.end < sym.start {
        return sym.signature.clone();
    }
    let lo = sym.start.saturating_sub(1).min(lines.len());
    let hi = sym.end.min(lines.len());
    if lo >= hi {
        return sym.signature.clone();
    }
    lines[lo..hi].join("\n")
}

fn has_ancestor_in(symbols: &[Symbol], mut idx: usize, target: usize) -> bool {
    let mut guard = 0usize;
    while let Some(parent_idx) = symbols.get(idx).and_then(|s| s.parent) {
        if parent_idx == target {
            return true;
        }
        if parent_idx >= symbols.len() || guard > 64 {
            break;
        }
        idx = parent_idx;
        guard += 1;
    }
    false
}

pub fn diff_ast_symbols_text(
    lang: Lang,
    before_raw: &str,
    after_raw: &str,
    parser: &mut Parser,
) -> Value {
    let before_norm = normalize_source(before_raw);
    let after_norm = normalize_source(after_raw);
    if before_norm == after_norm {
        return json!({
            "supported": true,
            "lang": lang.name(),
            "totalChanged": 0,
            "symbols": [],
        });
    }

    let before_syms = if before_norm.is_empty() {
        Vec::new()
    } else {
        match outline(lang, &before_norm, parser) {
            Ok(o) => o.symbols,
            Err(_) => Vec::new(),
        }
    };
    let after_syms = if after_norm.is_empty() {
        Vec::new()
    } else {
        match outline(lang, &after_norm, parser) {
            Ok(o) => o.symbols,
            Err(_) => Vec::new(),
        }
    };

    let before_lines: Vec<&str> = if before_norm.is_empty() {
        Vec::new()
    } else {
        before_norm.split('\n').collect()
    };
    let after_lines: Vec<&str> = if after_norm.is_empty() {
        Vec::new()
    } else {
        after_norm.split('\n').collect()
    };

    // Group `before` symbols by (qualified, kind) -> list of (index, body_slice, matched_flag)
    let mut before_buckets: HashMap<(String, &'static str), Vec<(usize, String, bool)>> = HashMap::new();
    for (b_idx, b_sym) in before_syms.iter().enumerate() {
        let body = slice_symbol_body(&before_lines, b_sym);
        before_buckets
            .entry((b_sym.qualified.clone(), b_sym.kind))
            .or_default()
            .push((b_idx, body, false));
    }

    let mut after_keys: HashSet<(String, &'static str)> = HashSet::with_capacity(after_syms.len());
    // Pass 1: exact unchanged body consumption (handles overloaded Rust impls / C++ signatures cleanly)
    let mut after_exact_unchanged = vec![false; after_syms.len()];
    for (a_idx, a_sym) in after_syms.iter().enumerate() {
        let key = (a_sym.qualified.clone(), a_sym.kind);
        after_keys.insert(key.clone());
        if let Some(bucket) = before_buckets.get_mut(&key) {
            let a_body = slice_symbol_body(&after_lines, a_sym);
            if let Some(slot) = bucket.iter_mut().find(|(_, b_body, used)| !*used && *b_body == a_body) {
                slot.2 = true;
                after_exact_unchanged[a_idx] = true;
            }
        }
    }

    // Pass 2: classify changed/added `after` symbols
    let mut raw_after_changes: Vec<(usize, ChangedSymbol)> = Vec::new();
    for (a_idx, a_sym) in after_syms.iter().enumerate() {
        if after_exact_unchanged[a_idx] {
            continue;
        }
        let key = (a_sym.qualified.clone(), a_sym.kind);
        let change = if let Some(bucket) = before_buckets.get_mut(&key) {
            if let Some(slot) = bucket.iter_mut().find(|(_, _, used)| !*used) {
                slot.2 = true;
                "modified"
            } else {
                "added"
            }
        } else {
            "added"
        };
        raw_after_changes.push((
            a_idx,
            ChangedSymbol {
                name: a_sym.name.clone(),
                qualified: a_sym.qualified.clone(),
                kind: a_sym.kind,
                change,
                start: a_sym.start,
                end: a_sym.end,
            },
        ));
    }

    // Pass 3: classify `removed` symbols from `before` that were not matched
    let mut removed_changes: Vec<(usize, ChangedSymbol)> = Vec::new();
    for bucket in before_buckets.values() {
        for (b_idx, _, used) in bucket {
            if *used {
                continue;
            }
            let b_sym = &before_syms[*b_idx];
            if after_keys.contains(&(b_sym.qualified.clone(), b_sym.kind)) {
                continue;
            }
            removed_changes.push((
                *b_idx,
                ChangedSymbol {
                    name: b_sym.name.clone(),
                    qualified: b_sym.qualified.clone(),
                    kind: b_sym.kind,
                    change: "removed",
                    start: b_sym.start,
                    end: b_sym.end,
                },
            ));
        }
    }
    removed_changes.sort_by_key(|(idx, _)| *idx);

    // Filter pure outer containers (`class Foo` / `impl Foo`) when specific child methods changed,
    // keeping capsules surgically focused on the actual modified/added/removed member functions.
    let changed_after_indices: Vec<usize> = raw_after_changes.iter().map(|(idx, _)| *idx).collect();
    let changed_removed_indices: Vec<usize> = removed_changes.iter().map(|(idx, _)| *idx).collect();

    let mut focused: Vec<ChangedSymbol> = Vec::new();
    let mut containers: Vec<ChangedSymbol> = Vec::new();

    for (a_idx, item) in raw_after_changes {
        let has_changed_descendant = changed_after_indices
            .iter()
            .any(|&other| other != a_idx && has_ancestor_in(&after_syms, other, a_idx));
        let prefix_dot = format!("{}.", item.qualified);
        let prefix_colon = format!("{}::", item.qualified);
        let has_removed_child = removed_changes.iter().any(|(_, rem)| {
            rem.qualified.starts_with(&prefix_dot) || rem.qualified.starts_with(&prefix_colon)
        });
        if item.change == "modified" && (has_changed_descendant || has_removed_child) {
            containers.push(item);
        } else {
            focused.push(item);
        }
    }

    for (b_idx, item) in removed_changes {
        let has_removed_ancestor = changed_removed_indices
            .iter()
            .any(|&other| other != b_idx && has_ancestor_in(&before_syms, b_idx, other));
        if !has_removed_ancestor {
            focused.push(item);
        }
    }

    if focused.is_empty() && !containers.is_empty() {
        focused = containers;
    }

    let total_changed = focused.len();
    focused.truncate(MAX_SYMBOLS_PER_NODE);
    json!({
        "supported": true,
        "lang": lang.name(),
        "totalChanged": total_changed,
        "symbols": focused,
    })
}

fn cache_table_exists(conn: &Connection) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='blob_diff_symbols')",
        [],
        |r| r.get::<_, bool>(0),
    )
    .unwrap_or(false)
}

/// Computes AST changed symbols for a batch of `(filePath, beforeHash, afterHash)` items using
/// `blob_conn` for reading file snapshots (primary or external query-only connection) and
/// `primary_read_conn` for reading cached `blob_diff_symbols`.
/// Returns `(response_json, new_cache_entries_to_persist)`.
pub fn query_node_diff_symbols(
    blob_conn: &Connection,
    primary_read_conn: &Connection,
    params: &Value,
) -> Result<(Value, Vec<(String, String)>)> {
    let items = params
        .get("items")
        .and_then(Value::as_array)
        .ok_or("items array required")?;
    let has_cache = cache_table_exists(primary_read_conn);
    let mut parser = Parser::new();
    let mut decompressed_bytes = 0usize;
    let mut by_key = serde_json::Map::new();
    let mut memo: HashMap<String, Value> = HashMap::new();
    let mut new_cache_rows: Vec<(String, String)> = Vec::new();

    for item in items.iter().take(MAX_DIFF_SYMBOL_ITEMS) {
        let Some(req_key) = item.get("key").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
            continue;
        };
        let file_path = item.get("filePath").and_then(Value::as_str).unwrap_or("");
        let Some(lang) = Lang::from_path(Path::new(file_path)) else {
            by_key.insert(req_key.to_string(), json!({ "supported": false, "symbols": [] }));
            continue;
        };
        let before_hash = item
            .get("beforeHash")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let after_hash = item
            .get("afterHash")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());

        let cache_key = format!(
            "v1:{}:{}:{}",
            lang.name(),
            before_hash.unwrap_or("none"),
            after_hash.unwrap_or("none")
        );

        if let Some(hit) = memo.get(&cache_key) {
            by_key.insert(req_key.to_string(), hit.clone());
            continue;
        }

        if has_cache {
            let cached_raw: Option<String> = primary_read_conn
                .query_row(
                    "SELECT symbols_json FROM blob_diff_symbols WHERE cache_key=?1",
                    [&cache_key],
                    |r| r.get(0),
                )
                .optional()?;
            if let Some(json_str) = cached_raw {
                if let Ok(parsed) = serde_json::from_str::<Value>(&json_str) {
                    memo.insert(cache_key, parsed.clone());
                    by_key.insert(req_key.to_string(), parsed);
                    continue;
                }
            }
        }

        if decompressed_bytes >= MAX_DECOMPRESSED_BYTES {
            by_key.insert(
                req_key.to_string(),
                json!({ "supported": true, "budgetSkipped": true, "symbols": [] }),
            );
            continue;
        }

        let before_opt = match before_hash {
            Some(h) => Store::text_blob(blob_conn, h)?,
            None => Some(String::new()),
        };
        let after_opt = match after_hash {
            Some(h) => Store::text_blob(blob_conn, h)?,
            None => Some(String::new()),
        };

        let (Some(before_text), Some(after_text)) = (before_opt, after_opt) else {
            let val = json!({ "supported": false, "binary": true, "symbols": [] });
            memo.insert(cache_key, val.clone());
            by_key.insert(req_key.to_string(), val);
            continue;
        };

        decompressed_bytes = decompressed_bytes
            .saturating_add(before_text.len())
            .saturating_add(after_text.len());

        let computed = diff_ast_symbols_text(lang, &before_text, &after_text, &mut parser);
        if let Ok(serialized) = serde_json::to_string(&computed) {
            if serialized.len() <= 32_768 {
                new_cache_rows.push((cache_key.clone(), serialized));
            }
        }
        memo.insert(cache_key, computed.clone());
        by_key.insert(req_key.to_string(), computed);
    }

    Ok((json!({ "byKey": Value::Object(by_key) }), new_cache_rows))
}

/// Extracts baseline module exports (`beforeExports`) for each changed file in a project from its
/// earliest recorded `before_hash` snapshot in `conn` (primary or external query-only connection).
pub fn query_project_snapshot_exports(conn: &Connection, params: &Value) -> Result<Value> {
    let project_id = params
        .get("projectId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or("projectId required")?;
    let raw_files = params
        .get("filePaths")
        .and_then(Value::as_array)
        .ok_or("filePaths array required")?;

    let mut parser = Parser::new();
    let mut decompressed_bytes = 0usize;
    let mut out = serde_json::Map::new();

    for item in raw_files.iter().take(MAX_SNAPSHOT_EXPORT_FILES) {
        let Some(fp) = item.as_str().map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let first_node: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT op, before_hash FROM nodes WHERE project_id=?1 AND file_path=?2 ORDER BY id ASC LIMIT 1",
                params![project_id, fp],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        let Some((op, before_hash)) = first_node else {
            continue;
        };
        if op == "create" || before_hash.as_deref().unwrap_or("").is_empty() {
            out.insert(fp.to_string(), json!([]));
            continue;
        }
        let Some(lang) = Lang::from_path(Path::new(fp)) else {
            continue;
        };
        if decompressed_bytes >= MAX_DECOMPRESSED_BYTES {
            break;
        }
        let hash = before_hash.unwrap();
        if let Some(text) = Store::text_blob(conn, &hash)? {
            decompressed_bytes = decompressed_bytes.saturating_add(text.len());
            if let Ok(facts) = crate::facts::extract_facts(lang, &text, &mut parser, &[], Some(Path::new(fp))) {
                out.insert(fp.to_string(), json!(facts.exports));
            }
        }
    }

    Ok(json!({ "beforeExports": Value::Object(out) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ast_symbol_diff_ignores_line_number_shifts_and_focuses_on_changed_member() {
        let before = "class Engine {\n  alpha() {\n    return 1;\n  }\n  beta() {\n    return 2;\n  }\n}\n";
        let after = "// header comment shifting every line down\n// second header line\nclass Engine {\n  alpha() {\n    return 1;\n  }\n  beta() {\n    return 42;\n  }\n  gamma() {\n    return 3;\n  }\n}\n";
        let mut parser = Parser::new();
        let res = diff_ast_symbols_text(Lang::JavaScript, before, after, &mut parser);
        let syms = res["symbols"].as_array().unwrap();
        let names: Vec<(&str, &str)> = syms
            .iter()
            .map(|s| (s["qualified"].as_str().unwrap(), s["change"].as_str().unwrap()))
            .collect();
        assert_eq!(
            names,
            vec![("Engine.beta", "modified"), ("Engine.gamma", "added")],
            "unchanged shifted Engine.alpha and outer container Engine must not clutter capsules"
        );
    }
}
