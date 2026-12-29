//! 持久化索引（独立 SQLite WAL 库）与按 root 分片的内存 Trigram 倒排索引。
//!
//! - 表结构：`idx_files (root, rel_path, mtime_ns, size, lang, symbols_json, facts_json, trigrams)`
//! - `--storage-service` 模式下默认派生路径为 `<db_dir>/<db_stem>.index.db`，也可显式指定路径。
//! - 内存 `TrigramIndex` 按 root 分片维护 `HashMap<[u8; 3], Vec<u32>>`，提供 `trigram_candidates(root, needle)` 快速预筛。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};

use crate::geo;
use crate::lang::Lang;
use crate::symbols::{Outline, Symbol};

/// 单文件 Trigram 上限；超过则标记为 always_match，避免压缩/巨型文件占用过多内存且不产生假阴性。
const MAX_TRIGRAMS_PER_FILE: usize = 131_072;

/// 持久化索引 Schema 版本号（存入 SQLite `PRAGMA user_version`）。
/// 每当 `FileFacts`（如 V5 的 `contracts` / `boundaryEdges`）或 `Outline` 新增字段时递增，
/// 打开旧库时自动清空 `idx_files` 重水合，避免新二进制命中缺字段的旧缓存。
pub const FACTS_SCHEMA_VERSION: i64 = 3;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredSymbol {
    name: String,
    kind: String,
    qualified: String,
    start: usize,
    end: usize,
    full_start: usize,
    depth: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    parent: Option<usize>,
    signature: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct StoredOutline {
    lang: String,
    has_error: bool,
    line_count: usize,
    symbols: Vec<StoredSymbol>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersistedFactsSlot {
    pub bridge_key: String,
    pub facts: serde_json::Value,
}

/// 从 SQLite 水合回内存的单文件记录。
pub struct HydratedFile {
    pub rel_path: String,
    pub mtime_ns: u128,
    pub size: u64,
    pub outline: Option<Outline>,
    pub facts_slots: Vec<PersistedFactsSlot>,
}

/// 批量写入/更新持久化库的条目。
pub struct PersistUpsert {
    pub rel_path: String,
    pub mtime_ns: u128,
    pub size: u64,
    pub lang: String,
    pub outline: Option<Outline>,
    pub facts_slots: Option<Vec<PersistedFactsSlot>>,
    /// `Some(Some(trigrams))`：写入提取到的 trigrams；
    /// `Some(None)`：超限文件，标记为 always_match（空 blob）；
    /// `None`：本次未更新 trigrams（同 mtime+size 时保留库中已有值）。
    pub trigrams: Option<Option<Vec<[u8; 3]>>>,
}

fn intern_lang(name: &str) -> Option<&'static str> {
    if let Some(l) = Lang::from_name(name) {
        return Some(l.name());
    }
    if let Some(p) = geo::profile_from_name(name) {
        return Some(p.name);
    }
    match name {
        "html" => Some("html"),
        "binary" => Some("binary"),
        _ => None,
    }
}

fn intern_kind(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "function" => "function",
        "class" => "class",
        "interface" => "interface",
        "enum" => "enum",
        "type" => "type",
        "namespace" => "namespace",
        "method" => "method",
        "object" => "object",
        "variable" => "variable",
        "impl" => "impl",
        "struct" => "struct",
        "trait" => "trait",
        "const" => "const",
        "static" => "static",
        "mod" => "mod",
        "macro" => "macro",
        "property" => "property",
        "field" => "field",
        "event" => "event",
        "delegate" => "delegate",
        "constructor" => "constructor",
        "record" => "record",
        "annotation" => "annotation",
        "module" => "module",
        "section" => "section",
        "heading" => "heading",
        "target" => "target",
        "rule" => "rule",
        "block" => "block",
        "key" => "key",
        "table" => "table",
        "theorem" => "theorem",
        "lemma" => "lemma",
        "abbrev" => "abbrev",
        "opaque" => "opaque",
        "axiom" => "axiom",
        "inductive" => "inductive",
        "instance" => "instance",
        "example" => "example",
        _ => return None,
    })
}

fn encode_outline(outline: &Outline) -> Result<String, String> {
    serde_json::to_string(outline).map_err(|e| format!("序列化 outline 失败: {e}"))
}

fn decode_outline(json_str: &str) -> Option<Outline> {
    if json_str.is_empty() {
        return None;
    }
    let stored: StoredOutline = serde_json::from_str(json_str).ok()?;
    let lang = intern_lang(&stored.lang)?;
    let mut symbols = Vec::with_capacity(stored.symbols.len());
    for s in stored.symbols {
        let kind = intern_kind(&s.kind)?;
        symbols.push(Symbol {
            name: s.name,
            kind,
            qualified: s.qualified,
            start: s.start,
            end: s.end,
            full_start: s.full_start,
            depth: s.depth,
            parent: s.parent,
            signature: s.signature,
        });
    }
    Some(Outline {
        lang,
        has_error: stored.has_error,
        line_count: stored.line_count,
        symbols,
    })
}

use crate::path_util::normalize_root_key;

/// 从 `--storage-service --db <path>` 自动派生独立索引库路径 `<db_dir>/<db_stem>.index.db`。
pub fn derive_index_db_path(storage_db: &Path) -> PathBuf {
    let parent = storage_db.parent().unwrap_or_else(|| Path::new("."));
    let stem = storage_db
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("projectforge");
    parent.join(format!("{stem}.index.db"))
}

/// 提取文本的小写 UTF-8 3-gram 去重有序集合。
/// 超过 `MAX_TRIGRAMS_PER_FILE` 返回 `None`（调用方应标记为 always_match）。
pub fn extract_trigrams(text: &str) -> Option<Vec<[u8; 3]>> {
    let lower = text.to_lowercase();
    let bytes = lower.as_bytes();
    if bytes.len() < 3 {
        return Some(Vec::new());
    }
    let mut set: Vec<[u8; 3]> = Vec::with_capacity(bytes.len().min(4096));
    for w in bytes.windows(3) {
        set.push([w[0], w[1], w[2]]);
    }
    set.sort_unstable();
    set.dedup();
    if set.len() > MAX_TRIGRAMS_PER_FILE {
        return None;
    }
    Some(set)
}

/// 将有序 3-gram 集合编码为紧凑 BLOB（每项 3 字节）。
pub fn encode_trigrams(trigrams: &[[u8; 3]]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(trigrams.len() * 3);
    for tri in trigrams {
        buf.extend_from_slice(tri);
    }
    buf
}

/// 将紧凑 BLOB 解码为 3-gram 集合。
pub fn decode_trigrams(blob: &[u8]) -> Vec<[u8; 3]> {
    if blob.len() < 3 {
        return Vec::new();
    }
    blob.chunks_exact(3).map(|c| [c[0], c[1], c[2]]).collect()
}

#[derive(Default)]
struct RootTrigrams {
    /// doc_id -> rel_path（已删除槽位为 None）
    docs: Vec<Option<String>>,
    /// doc_id -> 已插入的 3-gram 列表（便于增量更新/删除时精确摘除）
    doc_trigrams: Vec<Vec<[u8; 3]>>,
    path_to_id: HashMap<String, u32>,
    postings: HashMap<[u8; 3], Vec<u32>>,
    /// 未建 trigram（如超限文件）但需始终参与候选的文档，杜绝假阴性
    always_match: HashSet<u32>,
}

impl RootTrigrams {
    fn upsert(&mut self, rel_path: &str, trigrams: Option<&[[u8; 3]]>) {
        let doc_id = if let Some(&existing) = self.path_to_id.get(rel_path) {
            self.detach_postings(existing);
            self.always_match.remove(&existing);
            existing
        } else {
            let id = self.docs.len() as u32;
            self.docs.push(Some(rel_path.to_string()));
            self.doc_trigrams.push(Vec::new());
            self.path_to_id.insert(rel_path.to_string(), id);
            id
        };

        match trigrams {
            Some(list) => {
                let idx = doc_id as usize;
                self.doc_trigrams[idx] = list.to_vec();
                for &tri in list {
                    let posting = self.postings.entry(tri).or_default();
                    match posting.binary_search(&doc_id) {
                        Ok(_) => {}
                        Err(pos) => posting.insert(pos, doc_id),
                    }
                }
            }
            None => {
                self.always_match.insert(doc_id);
            }
        }
    }

    fn remove(&mut self, rel_path: &str) {
        let Some(doc_id) = self.path_to_id.remove(rel_path) else {
            return;
        };
        self.detach_postings(doc_id);
        self.always_match.remove(&doc_id);
        if let Some(slot) = self.docs.get_mut(doc_id as usize) {
            *slot = None;
        }
    }

    fn detach_postings(&mut self, doc_id: u32) {
        let old = std::mem::take(&mut self.doc_trigrams[doc_id as usize]);
        for tri in old {
            if let Some(posting) = self.postings.get_mut(&tri) {
                if let Ok(pos) = posting.binary_search(&doc_id) {
                    posting.remove(pos);
                }
                if posting.is_empty() {
                    self.postings.remove(&tri);
                }
            }
        }
    }

    fn candidates(&self, needle: &str) -> Option<Vec<String>> {
        let lower = needle.to_lowercase();
        let bytes = lower.as_bytes();
        if bytes.len() < 3 {
            return None;
        }
        let mut query_tris: Vec<[u8; 3]> = bytes.windows(3).map(|w| [w[0], w[1], w[2]]).collect();
        query_tris.sort_unstable();
        query_tris.dedup();

        let mut lists: Vec<&[u32]> = Vec::with_capacity(query_tris.len());
        let mut empty_intersection = false;
        for tri in &query_tris {
            match self.postings.get(tri) {
                Some(p) if !p.is_empty() => lists.push(p.as_slice()),
                _ => {
                    empty_intersection = true;
                    break;
                }
            }
        }

        let mut matched: Vec<u32> = if empty_intersection || lists.is_empty() {
            Vec::new()
        } else {
            lists.sort_unstable_by_key(|l| l.len());
            let mut acc: Vec<u32> = lists[0].to_vec();
            for list in &lists[1..] {
                acc = intersect_sorted(&acc, list);
                if acc.is_empty() {
                    break;
                }
            }
            acc
        };

        if !self.always_match.is_empty() {
            matched.extend(self.always_match.iter().copied());
            matched.sort_unstable();
            matched.dedup();
        }

        let mut out: Vec<String> = matched
            .into_iter()
            .filter_map(|id| self.docs.get(id as usize).and_then(|o| o.clone()))
            .collect();
        out.sort();
        Some(out)
    }
}

fn intersect_sorted(a: &[u32], b: &[u32]) -> Vec<u32> {
    let mut out = Vec::with_capacity(a.len().min(b.len()));
    let (mut i, mut j) = (0usize, 0usize);
    while i < a.len() && j < b.len() {
        match a[i].cmp(&b[j]) {
            std::cmp::Ordering::Equal => {
                out.push(a[i]);
                i += 1;
                j += 1;
            }
            std::cmp::Ordering::Less => i += 1,
            std::cmp::Ordering::Greater => j += 1,
        }
    }
    out
}

/// 按 root 分片的内存 Trigram 倒排索引。
#[derive(Default)]
pub struct TrigramIndex {
    roots: HashMap<String, RootTrigrams>,
}

impl TrigramIndex {
    pub fn upsert(&mut self, root_key: &str, rel_path: &str, trigrams: Option<&[[u8; 3]]>) {
        self.roots
            .entry(root_key.to_string())
            .or_default()
            .upsert(rel_path, trigrams);
    }

    pub fn remove(&mut self, root_key: &str, rel_path: &str) {
        if let Some(shard) = self.roots.get_mut(root_key) {
            shard.remove(rel_path);
        }
    }

    pub fn clear(&mut self) {
        self.roots.clear();
    }

    /// 返回包含 `needle` 全部 3-gram 的相对路径候选列表。
    /// root 未建索引或 `needle` 不足 3 字节时返回 `None`。
    pub fn trigram_candidates(&self, root_key: &str, needle: &str) -> Option<Vec<String>> {
        self.roots.get(root_key)?.candidates(needle)
    }

    /// 检查某相对路径是否已在该 root 的内存 Trigram 索引中建档（用于零假阴性过滤）。
    pub fn contains_path(&self, root_key: &str, rel_path: &str) -> bool {
        self.roots
            .get(root_key)
            .is_some_and(|shard| shard.path_to_id.contains_key(rel_path))
    }
}

/// 持久化索引管理器：封装独立 SQLite WAL 库与内存 TrigramIndex。
pub struct PersistIndex {
    conn: Connection,
    trigrams: TrigramIndex,
    hydrated_roots: HashSet<String>,
    persisted_rows: usize,
}

impl PersistIndex {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        if let Some(parent) = db_path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent).map_err(|e| format!("创建索引库目录失败: {e}"))?;
            }
        }
        let conn = Connection::open(db_path).map_err(|e| format!("打开索引库失败: {e}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = MEMORY;
             PRAGMA busy_timeout = 5000;
             CREATE TABLE IF NOT EXISTS idx_files (
                 root TEXT NOT NULL,
                 rel_path TEXT NOT NULL,
                 mtime_ns INTEGER NOT NULL,
                 size INTEGER NOT NULL,
                 lang TEXT NOT NULL,
                 symbols_json TEXT NOT NULL,
                 facts_json TEXT NOT NULL,
                 trigrams BLOB NOT NULL,
                 PRIMARY KEY(root, rel_path)
             );",
        )
        .map_err(|e| format!("初始化索引表失败: {e}"))?;

        let current_version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap_or(0);
        if current_version != FACTS_SCHEMA_VERSION {
            conn.execute_batch(&format!(
                "DELETE FROM idx_files; PRAGMA user_version = {FACTS_SCHEMA_VERSION};"
            ))
            .map_err(|e| format!("升级索引 Schema 版本失败: {e}"))?;
        }

        let persisted_rows: i64 = conn
            .query_row("SELECT COUNT(*) FROM idx_files", [], |r| r.get(0))
            .unwrap_or(0);

        Ok(Self {
            conn,
            trigrams: TrigramIndex::default(),
            hydrated_roots: HashSet::new(),
            persisted_rows: persisted_rows.max(0) as usize,
        })
    }

    pub fn persisted_count(&self) -> usize {
        self.persisted_rows
    }

    pub fn is_root_hydrated(&self, root: &Path) -> bool {
        self.hydrated_roots.contains(&normalize_root_key(root))
    }

    /// 从 SQLite 批量水合指定 root 的全部文件索引并回填内存 TrigramIndex。
    pub fn hydrate_root(&mut self, root: &Path) -> Result<Vec<HydratedFile>, String> {
        let root_key = normalize_root_key(root);
        let mut stmt = self
            .conn
            .prepare(
                "SELECT rel_path, mtime_ns, size, symbols_json, facts_json, trigrams
                 FROM idx_files WHERE root = ?1",
            )
            .map_err(|e| format!("准备水合查询失败: {e}"))?;
        let rows = stmt
            .query_map(params![&root_key], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, String>(4)?,
                    row.get::<_, Vec<u8>>(5)?,
                ))
            })
            .map_err(|e| format!("执行水合查询失败: {e}"))?;

        let mut out = Vec::new();
        for item in rows {
            let Ok((rel_path, mtime_i64, size_i64, symbols_json, facts_json, tri_blob)) = item else {
                continue;
            };
            let mtime_ns = if mtime_i64 >= 0 { mtime_i64 as u128 } else { 0 };
            let size = if size_i64 >= 0 { size_i64 as u64 } else { 0 };
            let outline = decode_outline(&symbols_json);
            let facts_slots: Vec<PersistedFactsSlot> = if facts_json.is_empty() {
                Vec::new()
            } else {
                serde_json::from_str(&facts_json).unwrap_or_default()
            };
            if !tri_blob.is_empty() {
                let tris = decode_trigrams(&tri_blob);
                self.trigrams.upsert(&root_key, &rel_path, Some(&tris));
            } else if size > 0 {
                self.trigrams.upsert(&root_key, &rel_path, None);
            }
            out.push(HydratedFile {
                rel_path,
                mtime_ns,
                size,
                outline,
                facts_slots,
            });
        }
        self.hydrated_roots.insert(root_key);
        Ok(out)
    }

    /// 批量事务落盘新增/变更文件，并同步刷新内存 TrigramIndex。
    pub fn upsert_batch(&mut self, root: &Path, items: &[PersistUpsert]) -> Result<(), String> {
        if items.is_empty() {
            return Ok(());
        }
        let root_key = normalize_root_key(root);
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("开启索引写入事务失败: {e}"))?;
        {
            let mut stmt = tx
                .prepare_cached(
                    "INSERT INTO idx_files (root, rel_path, mtime_ns, size, lang, symbols_json, facts_json, trigrams)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(root, rel_path) DO UPDATE SET
                         lang = CASE WHEN excluded.lang != '' THEN excluded.lang ELSE idx_files.lang END,
                         symbols_json = CASE
                             WHEN excluded.symbols_json != '' THEN excluded.symbols_json
                             WHEN idx_files.mtime_ns = excluded.mtime_ns AND idx_files.size = excluded.size THEN idx_files.symbols_json
                             ELSE ''
                         END,
                         facts_json = CASE
                             WHEN excluded.facts_json != '' THEN excluded.facts_json
                             WHEN idx_files.mtime_ns = excluded.mtime_ns AND idx_files.size = excluded.size THEN idx_files.facts_json
                             ELSE ''
                         END,
                         trigrams = CASE
                             WHEN length(excluded.trigrams) > 0 THEN excluded.trigrams
                             WHEN idx_files.mtime_ns = excluded.mtime_ns AND idx_files.size = excluded.size THEN idx_files.trigrams
                             ELSE x''
                         END,
                         mtime_ns = excluded.mtime_ns,
                         size = excluded.size",
                )
                .map_err(|e| format!("准备索引写入语句失败: {e}"))?;

            for item in items {
                let mtime_i64 = item.mtime_ns.min(i64::MAX as u128) as i64;
                let size_i64 = item.size.min(i64::MAX as u64) as i64;
                let symbols_json = match &item.outline {
                    Some(o) => encode_outline(o)?,
                    None => String::new(),
                };
                let facts_json = match &item.facts_slots {
                    Some(slots) => serde_json::to_string(slots)
                        .map_err(|e| format!("序列化 facts 失败: {e}"))?,
                    None => String::new(),
                };
                let tri_blob = match &item.trigrams {
                    Some(Some(tris)) => encode_trigrams(tris),
                    _ => Vec::new(),
                };
                stmt.execute(params![
                    &root_key,
                    &item.rel_path,
                    mtime_i64,
                    size_i64,
                    &item.lang,
                    &symbols_json,
                    &facts_json,
                    &tri_blob,
                ])
                .map_err(|e| format!("写入索引记录失败: {e}"))?;
            }
        }
        tx.commit().map_err(|e| format!("提交索引事务失败: {e}"))?;

        for item in items {
            if let Some(tri_opt) = &item.trigrams {
                self.trigrams
                    .upsert(&root_key, &item.rel_path, tri_opt.as_deref());
            }
        }
        self.refresh_row_count();
        Ok(())
    }

    /// 从 SQLite 与内存 TrigramIndex 中删除已移除的文件。
    pub fn remove_paths(&mut self, root: &Path, rel_paths: &[String]) -> Result<(), String> {
        if rel_paths.is_empty() {
            return Ok(());
        }
        let root_key = normalize_root_key(root);
        let tx = self
            .conn
            .transaction()
            .map_err(|e| format!("开启索引删除事务失败: {e}"))?;
        {
            let mut stmt = tx
                .prepare_cached("DELETE FROM idx_files WHERE root = ?1 AND rel_path = ?2")
                .map_err(|e| format!("准备索引删除语句失败: {e}"))?;
            for rel in rel_paths {
                stmt.execute(params![&root_key, rel])
                    .map_err(|e| format!("删除索引记录失败: {e}"))?;
            }
        }
        tx.commit().map_err(|e| format!("提交索引删除事务失败: {e}"))?;
        for rel in rel_paths {
            self.trigrams.remove(&root_key, rel);
        }
        self.refresh_row_count();
        Ok(())
    }

    /// 清空全部持久化记录与内存 Trigram 索引。
    pub fn clear_all(&mut self) -> Result<(), String> {
        self.conn
            .execute("DELETE FROM idx_files", [])
            .map_err(|e| format!("清空索引表失败: {e}"))?;
        self.trigrams.clear();
        self.hydrated_roots.clear();
        self.persisted_rows = 0;
        Ok(())
    }

    /// 供上层或后续 L2 `q.search` / `references` 复用的 Trigram 快速预筛接口。
    pub fn trigram_candidates(&self, root: &Path, needle: &str) -> Option<Vec<String>> {
        let root_key = normalize_root_key(root);
        self.trigrams.trigram_candidates(&root_key, needle)
    }

    /// 判断文件是否已在内存 Trigram 索引中建档。
    pub fn has_indexed_path(&self, root: &Path, rel_path: &str) -> bool {
        let root_key = normalize_root_key(root);
        self.trigrams.contains_path(&root_key, rel_path)
    }

    /// 仅从内存 Trigram 索引摘除单个路径（写后即时失效，零 SQLite I/O）。
    pub fn invalidate_trigram_mem(&mut self, root_key: &str, rel_path: &str) {
        self.trigrams.remove(root_key, rel_path);
    }

    fn refresh_row_count(&mut self) {
        if let Ok(n) = self
            .conn
            .query_row("SELECT COUNT(*) FROM idx_files", [], |r| r.get::<_, i64>(0))
        {
            self.persisted_rows = n.max(0) as usize;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_outline(name: &str) -> Outline {
        Outline {
            lang: "javascript",
            has_error: false,
            line_count: 10,
            symbols: vec![Symbol {
                name: name.to_string(),
                kind: "function",
                qualified: name.to_string(),
                start: 1,
                end: 5,
                full_start: 1,
                depth: 0,
                parent: None,
                signature: format!("function {name}()"),
            }],
        }
    }

    #[test]
    fn derive_db_path_uses_stem_index_db() {
        let p = Path::new("/tmp/data/projectforge.db");
        assert_eq!(
            derive_index_db_path(p),
            PathBuf::from("/tmp/data/projectforge.index.db")
        );
    }

    #[test]
    fn persist_roundtrip_and_trigram_candidates() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("pf.index.db");
        let root = dir.path().join("repo");
        fs::create_dir_all(&root).unwrap();

        {
            let mut idx = PersistIndex::open(&db).unwrap();
            let tris_a = extract_trigrams("function AlphaHandler() { return 1; }").unwrap();
            let tris_b = extract_trigrams("function BetaWorker() { return 2; }").unwrap();
            idx.upsert_batch(
                &root,
                &[
                    PersistUpsert {
                        rel_path: "src/alpha.js".into(),
                        mtime_ns: 100,
                        size: 37,
                        lang: "javascript".into(),
                        outline: Some(sample_outline("AlphaHandler")),
                        facts_slots: Some(vec![PersistedFactsSlot {
                            bridge_key: "[]".into(),
                            facts: serde_json::json!({"kind": "javascript", "exports": ["AlphaHandler"]}),
                        }]),
                        trigrams: Some(Some(tris_a)),
                    },
                    PersistUpsert {
                        rel_path: "src/beta.js".into(),
                        mtime_ns: 200,
                        size: 35,
                        lang: "javascript".into(),
                        outline: Some(sample_outline("BetaWorker")),
                        facts_slots: None,
                        trigrams: Some(Some(tris_b)),
                    },
                ],
            )
            .unwrap();
            assert_eq!(idx.persisted_count(), 2);
            assert_eq!(
                idx.trigram_candidates(&root, "AlphaHandler"),
                Some(vec!["src/alpha.js".to_string()])
            );
            assert_eq!(
                idx.trigram_candidates(&root, "function"),
                Some(vec!["src/alpha.js".to_string(), "src/beta.js".to_string()])
            );
            assert_eq!(idx.trigram_candidates(&root, "nonexistent"), Some(Vec::new()));
            assert_eq!(idx.trigram_candidates(&root, "ab"), None);
        }

        // 重新打开数据库并水合，验证零解析恢复 symbols + facts + trigrams
        let mut idx2 = PersistIndex::open(&db).unwrap();
        let hydrated = idx2.hydrate_root(&root).unwrap();
        assert_eq!(hydrated.len(), 2);
        let alpha = hydrated.iter().find(|f| f.rel_path == "src/alpha.js").unwrap();
        assert_eq!(alpha.mtime_ns, 100);
        assert_eq!(alpha.outline.as_ref().unwrap().symbols[0].name, "AlphaHandler");
        assert_eq!(alpha.facts_slots.len(), 1);
        assert_eq!(
            idx2.trigram_candidates(&root, "betaworker"),
            Some(vec!["src/beta.js".to_string()])
        );

        // 同 mtime+size 仅更新 symbols 时，保留已有 facts_json
        idx2.upsert_batch(
            &root,
            &[PersistUpsert {
                rel_path: "src/alpha.js".into(),
                mtime_ns: 100,
                size: 37,
                lang: "javascript".into(),
                outline: Some(sample_outline("AlphaHandler")),
                facts_slots: None,
                trigrams: None,
            }],
        )
        .unwrap();
        let hydrated2 = idx2.hydrate_root(&root).unwrap();
        let alpha2 = hydrated2.iter().find(|f| f.rel_path == "src/alpha.js").unwrap();
        assert_eq!(alpha2.facts_slots.len(), 1, "同 mtime+size 应保留已有 facts_json");

        idx2.remove_paths(&root, &["src/beta.js".to_string()]).unwrap();
        assert_eq!(idx2.persisted_count(), 1);
        assert_eq!(
            idx2.trigram_candidates(&root, "betaworker"),
            Some(Vec::new())
        );
    }

    #[test]
    fn schema_version_mismatch_invalidates_stale_idx_files() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("stale.index.db");
        let root = dir.path().join("repo");

        // 模拟旧版 v0 索引库（无 user_version 且存有缺新字段的旧 facts_json）
        {
            let conn = Connection::open(&db).unwrap();
            conn.execute_batch(
                "CREATE TABLE idx_files (
                     root TEXT NOT NULL,
                     rel_path TEXT NOT NULL,
                     mtime_ns INTEGER NOT NULL,
                     size INTEGER NOT NULL,
                     lang TEXT NOT NULL,
                     symbols_json TEXT NOT NULL,
                     facts_json TEXT NOT NULL,
                     trigrams BLOB NOT NULL,
                     PRIMARY KEY(root, rel_path)
                 );
                 INSERT INTO idx_files VALUES ('r', 'a.js', 1, 10, 'javascript', '', '[]', x'');
                 PRAGMA user_version = 0;",
            )
            .unwrap();
        }

        let mut idx = PersistIndex::open(&db).unwrap();
        assert_eq!(idx.persisted_count(), 0, "旧版本索引表应在打开时自动清空以触发重水合");
        let ver: i64 = idx
            .conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(ver, FACTS_SCHEMA_VERSION);

        // 写入新版本数据后再次打开应保留
        idx.upsert_batch(
            &root,
            &[PersistUpsert {
                rel_path: "fresh.js".into(),
                mtime_ns: 200,
                size: 20,
                lang: "javascript".into(),
                outline: Some(sample_outline("FreshFn")),
                facts_slots: None,
                trigrams: Some(Some(extract_trigrams("function FreshFn() {}").unwrap())),
            }],
        )
        .unwrap();
        drop(idx);

        let idx_reopen = PersistIndex::open(&db).unwrap();
        assert_eq!(idx_reopen.persisted_count(), 1, "同版本重开应保留已水合索引");
    }
}
