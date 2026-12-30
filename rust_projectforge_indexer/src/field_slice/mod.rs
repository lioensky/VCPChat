//! Demand-driven backward field presence & value-provenance slicer (`js-sliced-v2`).
//!
//! Core guarantees:
//! - Four-valued own-property semantics (`present + source`, `present + stop`, `absent`, `unknown + stop`).
//! - Demand-driven dominating guard back-projection (`if`, `?:`, `&&`/`||`, preceding early-exit `return`/`throw`)
//!   with 100% sound candidate-branch refutation (0 false positives; dead code flagged `unreachable_branch`).
//! - Multi-language JS family frontend (`.js/.mjs/.cjs/.ts/.tsx/.jsx/.vue/.svelte`) via in-place SFC stripping.
//! - Zero-unsafe fixed-slot `DocArena` + bounded `(path, mtime, size) / sha256` `SliceDocCache` so hot queries
//!   across 200KB+ modules reuse parsed `Tree`s in sub-millisecond time without global CFG/SSA precomputation.

use std::cell::OnceCell;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tree_sitter::{Node, Parser, Tree};

use crate::facts::DEFAULT_BRIDGE_GLOBALS;
use crate::lang::{Family, Lang};
use crate::scan::Cache;
use crate::sfc;
use crate::symbols::{has_lone_cr, parse};

pub(crate) mod binding;
pub mod bridge;
pub(crate) mod guard;
pub(crate) mod solve;
#[cfg(test)]
mod tests;

/// Maximum distinct modules parsed/loaded within a single field-slice query.
pub const MAX_SLICED_MODULES: usize = 64;
/// Default and hard ceiling for backward slice step budget.
pub const DEFAULT_SLICE_BUDGET: usize = 128;
pub const MAX_SLICE_BUDGET: usize = 256;
/// Bounded LRU capacity for parsed syntax trees across requests.
const DOC_CACHE_CAPACITY: usize = 64;
/// Skip reading giant bundled files when probing unindexed global candidates.
const MAX_GLOBAL_PROBE_BYTES: u64 = 512 * 1024;

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SliceRequest {
    #[serde(default)]
    pub root: Option<PathBuf>,
    /// In-memory file overrides (relative POSIX path -> raw source text).
    #[serde(default)]
    pub files: BTreeMap<String, String>,
    /// Entry file relative path (e.g. `modules/chatManager.js`).
    pub entry: String,
    /// Original UTF-8 byte offset, including BOM and CRLF.
    #[serde(default)]
    pub offset: Option<usize>,
    /// 1-based line number in entry file (alternative to `offset`).
    #[serde(default)]
    pub line: Option<usize>,
    /// Optional 1-based UTF-8 character column on `line`.
    #[serde(default)]
    pub col: Option<usize>,
    /// Optional target property / destructuring key name on `line` (e.g. `"trigger"`).
    #[serde(default)]
    pub prop: Option<String>,
    /// Backward step budget (clamped to `1..=MAX_SLICE_BUDGET`).
    #[serde(default)]
    pub budget: Option<usize>,
    #[serde(default)]
    pub ignore_dirs: Vec<String>,
}

pub struct ParsedDoc {
    pub rel_path: String,
    /// Original byte layout (SFC masking is length preserving).
    pub src: String,
    pub sha256: String,
    pub tree: Option<Tree>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct DiskStamp {
    abs_path: PathBuf,
    size: u64,
    mtime_ns: u128,
    raw_hash: [u8; 32],
}

#[derive(Default)]
pub struct SliceDocCache {
    by_disk: HashMap<DiskStamp, Arc<ParsedDoc>>,
    order: VecDeque<DiskStamp>,
}

impl SliceDocCache {
    #[allow(dead_code)]
    pub fn clear(&mut self) {
        self.by_disk.clear();
        self.order.clear();
    }

    pub fn len(&self) -> usize {
        self.by_disk.len()
    }

    pub fn invalidate_paths(&mut self, paths: &[PathBuf]) {
        if paths.is_empty() || self.by_disk.is_empty() {
            return;
        }
        let mut removed = false;
        self.by_disk.retain(|stamp, _| {
            let drop_it = paths.iter().any(|p| p == &stamp.abs_path);
            if drop_it {
                removed = true;
            }
            !drop_it
        });
        if removed {
            self.order.retain(|stamp| self.by_disk.contains_key(stamp));
        }
    }

    fn get_or_load_disk(&mut self, root: &Path, rel_norm: &str) -> Option<(Arc<ParsedDoc>, bool)> {
        let abs = root.join(rel_norm);
        let meta = fs::metadata(&abs).ok()?;
        if !meta.is_file() {
            return None;
        }
        let raw = fs::read_to_string(&abs).ok()?;
        let raw_hash: [u8; 32] = Sha256::digest(raw.as_bytes()).into();
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map_or(0, |d| d.as_nanos());
        let stamp = DiskStamp {
            abs_path: abs.clone(),
            size: meta.len(),
            mtime_ns,
            raw_hash,
        };
        if let Some(hit) = self.by_disk.get(&stamp) {
            return Some((Arc::clone(hit), true));
        }
        self.by_disk.retain(|k, _| k.abs_path != abs);
        self.order.retain(|k| self.by_disk.contains_key(k));
        let doc = Arc::new(build_parsed_doc(rel_norm, &raw));
        if self.by_disk.len() >= DOC_CACHE_CAPACITY {
            if let Some(oldest) = self.order.pop_front() {
                self.by_disk.remove(&oldest);
            }
        }
        self.order.push_back(stamp.clone());
        self.by_disk.insert(stamp, Arc::clone(&doc));
        Some((doc, false))
    }
}

pub(crate) fn normalize_rel_key(raw: &str) -> String {
    crate::path_util::normalize_rel_preserving_parents(raw)
}

fn infer_js_lang(rel_path: &str) -> Lang {
    match Lang::from_path(Path::new(rel_path)) {
        Some(l) if l.family() == Family::Js => l,
        _ => {
            let lower = rel_path.to_ascii_lowercase();
            if lower.ends_with(".tsx") {
                Lang::Tsx
            } else if lower.ends_with(".ts") || lower.ends_with(".mts") || lower.ends_with(".cts") {
                Lang::TypeScript
            } else if lower.ends_with(".vue") || lower.ends_with(".svelte") {
                Lang::Vue
            } else {
                Lang::JavaScript
            }
        }
    }
}

pub(crate) fn build_parsed_doc(rel_path: &str, raw_src: &str) -> ParsedDoc {
    let sha256 = format!("{:x}", Sha256::digest(raw_src.as_bytes()));
    let lang = infer_js_lang(rel_path);
    let (prepared, lang_eff) = sfc::prepare(lang, raw_src);
    let parse_src = prepared.into_owned();
    let mut parser = Parser::new();
    let tree = if has_lone_cr(raw_src) { None } else {
        parse(lang_eff, &parse_src, &mut parser).ok()
    };
    ParsedDoc {
        rel_path: rel_path.to_string(),
        src: parse_src,
        sha256,
        tree,
    }
}

/// Fixed-capacity arena of `OnceCell` slots so incremental module loads never reallocate or invalidate `'a`.
pub(crate) struct DocArena {
    slots: Vec<OnceCell<Arc<ParsedDoc>>>,
}

impl DocArena {
    pub(crate) fn new() -> Self {
        let mut slots = Vec::with_capacity(MAX_SLICED_MODULES);
        for _ in 0..MAX_SLICED_MODULES {
            slots.push(OnceCell::new());
        }
        Self { slots }
    }
}

pub(crate) struct SliceEnv<'env> {
    pub root: Option<&'env Path>,
    pub overrides: BTreeMap<String, String>,
    pub doc_cache: Option<&'env mut SliceDocCache>,
    pub scan_cache: Option<&'env mut Cache>,
    pub ignore_dirs: &'env [String],
    pub disk_hits: usize,
    pub cache_hits: usize,
}

impl<'env> SliceEnv<'env> {
    fn has_virtual_or_disk_file(&self, rel_norm: &str) -> bool {
        if self.overrides.contains_key(rel_norm) {
            return true;
        }
        if let Some(root) = self.root {
            if rel_norm.contains("..") {
                return false;
            }
            return root.join(rel_norm).is_file();
        }
        false
    }

    fn load_doc(&mut self, rel_norm: &str) -> Option<Arc<ParsedDoc>> {
        if let Some(raw) = self.overrides.get(rel_norm) {
            return Some(Arc::new(build_parsed_doc(rel_norm, raw)));
        }
        let root = self.root?;
        if rel_norm.contains("..") {
            return None;
        }
        if let Some(dc) = self.doc_cache.as_deref_mut() {
            let (doc, was_cached) = dc.get_or_load_disk(root, rel_norm)?;
            if was_cached {
                self.cache_hits += 1;
            } else {
                self.disk_hits += 1;
            }
            Some(doc)
        } else {
            let abs = root.join(rel_norm);
            let raw = fs::read_to_string(&abs).ok()?;
            self.disk_hits += 1;
            Some(Arc::new(build_parsed_doc(rel_norm, &raw)))
        }
    }

    /// Discovers candidate files that may define or mount global symbol `name` across `<script>` / IIFE boundaries.
    pub(crate) fn find_global_candidates(&mut self, name: &str, exclude_file: &str) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut seen: HashSet<String> = HashSet::new();

        for (k, src) in &self.overrides {
            if k != exclude_file && src.contains(name) && seen.insert(k.clone()) {
                out.push(k.clone());
            }
        }

        let (Some(root), Some(sc)) = (self.root, self.scan_cache.as_deref_mut()) else {
            return out;
        };
        let bridge: Vec<String> = DEFAULT_BRIDGE_GLOBALS.iter().map(|s| (*s).to_string()).collect();
        let Ok(facts_res) = sc.facts(root, &[], self.ignore_dirs, &bridge) else {
            return out;
        };

        // Pass 1: Explicit `globalsDefined` or `exposes` from facts index.
        for entry in &facts_res.files {
            let rel = normalize_rel_key(&entry.path);
            if rel == exclude_file || self.overrides.contains_key(&rel) {
                continue;
            }
            let matched_global = entry
                .facts
                .get("globalsDefined")
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.iter().any(|g| g.get("name").and_then(Value::as_str) == Some(name))
                });
            let matched_expose = entry
                .facts
                .get("exposes")
                .and_then(Value::as_array)
                .is_some_and(|arr| {
                    arr.iter().any(|e| e.get("name").and_then(Value::as_str) == Some(name))
                });
            if (matched_global || matched_expose) && seen.insert(rel.clone()) {
                out.push(rel);
            }
        }

        // Pass 2: Lightweight substring probe for UMD/IIFE mounts like `global.<name> = ...`
        // across known JS/TS files when Pass 1 found nothing.
        if out.is_empty() {
            let dot_needle = format!(".{name}");
            for entry in &facts_res.files {
                if out.len() >= 8 {
                    break;
                }
                let rel = normalize_rel_key(&entry.path);
                if rel == exclude_file || seen.contains(&rel) || self.overrides.contains_key(&rel) {
                    continue;
                }
                let lower = rel.to_ascii_lowercase();
                if lower.ends_with(".html") || lower.ends_with(".htm") {
                    continue;
                }
                let abs = root.join(&rel);
                let Ok(meta) = fs::metadata(&abs) else { continue };
                if !meta.is_file() || meta.len() > MAX_GLOBAL_PROBE_BYTES {
                    continue;
                }
                let Ok(raw) = fs::read_to_string(&abs) else { continue };
                if raw.contains(&dot_needle) && seen.insert(rel.clone()) {
                    out.push(rel);
                }
            }
        }

        out
    }
}

#[derive(Clone, Copy)]
pub(crate) struct Site<'a> {
    pub file: &'a str,
    pub src: &'a str,
    pub node: Node<'a>,
    pub frame: usize,
}

#[derive(Clone, Copy, Serialize, Debug, PartialEq, Eq)]
pub struct Loc<'a> {
    pub file: &'a str,
    pub start: usize,
    pub end: usize,
    pub line: usize,
}

#[derive(Clone, Copy, Serialize, Debug)]
pub struct Gap<'a> {
    pub at: Loc<'a>,
    pub reason: &'static str,
    pub need: &'static str,
}

pub(crate) type ResultAt<'a, T> = Result<T, Gap<'a>>;
pub(crate) type Expr<'a> = ResultAt<'a, Site<'a>>;

impl<'a> Site<'a> {
    pub(crate) fn with(self, node: Node<'a>) -> Self {
        Self { node, ..self }
    }

    pub(crate) fn loc(self) -> Loc<'a> {
        Loc {
            file: self.file,
            start: self.node.start_byte(),
            end: self.node.end_byte(),
            line: self.node.start_position().row + 1,
        }
    }

    pub(crate) fn gap(self, reason: &'static str, need: &'static str) -> Gap<'a> {
        Gap {
            at: self.loc(),
            reason,
            need,
        }
    }

    pub(crate) fn text(self) -> &'a str {
        &self.src[self.node.byte_range()]
    }

    pub(crate) fn kind(self) -> &'static str {
        self.node.kind()
    }

    pub(crate) fn field(self, name: &str) -> Option<Self> {
        self.node.child_by_field_name(name).map(|n| self.with(n))
    }

    pub(crate) fn get(self, name: &str) -> Expr<'a> {
        self.field(name)
            .ok_or_else(|| self.gap("syntax", "required AST field"))
    }

    pub(crate) fn children(self) -> Vec<Self> {
        let mut c = self.node.walk();
        self.node
            .named_children(&mut c)
            .filter(|n| !n.is_extra() && n.kind() != "comment")
            .map(|n| self.with(n))
            .collect()
    }

    pub(crate) fn single(self) -> Expr<'a> {
        match self.children().as_slice() {
            [one] => Ok(*one),
            _ => Err(self.gap("syntax", "one expression")),
        }
    }

    #[allow(dead_code)]
    pub(crate) fn quoted(self) -> Option<&'a str> {
        let raw = self.text();
        ((self.kind() == "string" || self.kind() == "string_fragment")
            && raw.len() >= 2
            && !raw.contains('\\')
            && ((raw.starts_with('"') && raw.ends_with('"'))
                || (raw.starts_with('\'') && raw.ends_with('\''))))
        .then(|| &raw[1..raw.len() - 1])
    }
}

pub(crate) struct Frame<'a> {
    pub function: Site<'a>,
    pub args: Vec<Site<'a>>,
}

pub(crate) type Key<'a> = (&'a str, usize, usize);

pub(crate) struct Query<'a, 'env> {
    pub arena: &'a DocArena,
    pub env: &'a mut SliceEnv<'env>,
    pub loaded_slots: HashMap<String, usize>,
    pub next_slot: usize,
    pub versions: BTreeMap<&'a str, String>,
    pub trace: Vec<(&'static str, Loc<'a>)>,
    pub frames: Vec<Frame<'a>>,
    crossing: Option<bridge::Crossing<'a>>,
    bridge_used: bool,
    pub memo: HashMap<Key<'a>, Site<'a>>,
    pub active: HashSet<Key<'a>>,
    pub hits: usize,
    pub guard_pruned: usize,
    pub guard_depth: u8,
    pub limit: usize,
}

impl<'a, 'env> Query<'a, 'env> {
    pub(crate) fn file_exists(&self, rel_norm: &str) -> bool {
        self.loaded_slots.contains_key(rel_norm) || self.env.has_virtual_or_disk_file(rel_norm)
    }

    pub(crate) fn load(&mut self, raw_path: &str, at: Loc<'a>) -> Expr<'a> {
        let norm = normalize_rel_key(raw_path);
        let slot_idx = if let Some(&idx) = self.loaded_slots.get(&norm) {
            idx
        } else {
            if self.next_slot >= self.arena.slots.len() {
                return Err(Gap {
                    at,
                    reason: "module_budget",
                    need: "fewer distinct transitive modules",
                });
            }
            let doc = self.env.load_doc(&norm).ok_or(Gap {
                at,
                reason: "module",
                need: "matching source file in snapshot or workspace",
            })?;
            let idx = self.next_slot;
            self.next_slot += 1;
            let _ = self.arena.slots[idx].set(doc);
            self.loaded_slots.insert(norm, idx);
            idx
        };

        let doc: &'a ParsedDoc = self.arena.slots[slot_idx]
            .get()
            .expect("slot initialized immediately above")
            .as_ref();
        let file_ref: &'a str = doc.rel_path.as_str();
        self.versions
            .entry(file_ref)
            .or_insert_with(|| doc.sha256.clone());

        let tree = doc.tree.as_ref().ok_or(Gap {
            at,
            reason: "parse",
            need: "JS/TS parse tree",
        })?;
        let root = Site {
            file: file_ref,
            src: doc.src.as_str(),
            node: tree.root_node(),
            frame: 0,
        };
        if root.node.has_error() {
            return Err(root.gap("parse", "error-free JS/TS syntax"));
        }
        Ok(root)
    }

    pub(crate) fn step(&mut self, op: &'static str, s: Site<'a>) -> ResultAt<'a, ()> {
        if self.trace.len() >= self.limit {
            return Err(s.gap("budget", "more slice steps"));
        }
        self.trace.push((op, s.loc()));
        Ok(())
    }
}

/// Resolves `(offset | line + col? + prop?)` into a concrete byte offset and matched consumer summary.
fn resolve_entry_offset<'a>(root: Site<'a>, req: &SliceRequest, choices: &mut Vec<Value>) -> ResultAt<'a, usize> {
    if let Some(off) = req.offset {
        if off >= root.src.len() || !root.src.is_char_boundary(off) {
            return Err(root.gap("offset", "byte offset within entry file"));
        }
        return Ok(off);
    }

    let Some(target_line) = req.line else {
        return Err(root.gap("entry", "offset or 1-based line selector"));
    };
    if target_line == 0 {
        return Err(root.gap("entry", "1-based line number (>= 1)"));
    }

    // Compute byte span `[line_start..line_end]` for 1-based `target_line`.
    let mut cur_line = 1usize;
    let mut line_start = 0usize;
    let mut found_range: Option<(usize, usize)> = None;
    for (idx, b) in root.src.bytes().enumerate() {
        if cur_line == target_line && found_range.is_none() {
            line_start = idx;
            found_range = Some((line_start, root.src.len()));
        }
        if b == b'\n' {
            if cur_line == target_line {
                found_range = Some((line_start, idx));
                break;
            }
            cur_line += 1;
        }
    }
    if cur_line == target_line && found_range.is_none() {
        found_range = Some((root.src.len(), root.src.len()));
    }
    let Some((l_start, l_end)) = found_range else {
        return Err(root.gap("line_range", "line number within entry file"));
    };

    let col_byte = if let Some(c1) = req.col {
        if c1 == 0 {
            return Err(root.gap("column_range", "1-based Unicode column"));
        }
        let line_str = root.src[l_start..l_end].trim_end_matches('\r');
        let bom = if l_start == 0 && line_str.starts_with('\u{feff}') { 3 } else { 0 };
        let visible = &line_str[bom..];
        let (at, _) = visible.char_indices().nth(c1 - 1)
            .ok_or_else(|| root.gap("column_range", "1-based Unicode column inside line"))?;
        Some(l_start + bom + at)
    } else { None };

    if req.prop.is_none() {
        if let Some(cb) = col_byte {
            return Ok(cb);
        }
    }

    // Collect all property consumption sites intersecting `[l_start..=l_end]`.
    let mut candidates = Vec::new();
    collect_line_consumer_sites(root, l_start, l_end, &mut candidates);

    let prop_filter = req.prop.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(want) = prop_filter {
        candidates.retain(|(_, _, name, _)| name == want);
    }

    let line_loc = Loc {
        file: root.file,
        start: l_start,
        end: l_end,
        line: target_line,
    };

    choose_read(candidates, line_loc, col_byte, choices)
}

type ReadHit<'a> = (usize, usize, String, Loc<'a>);
fn choose_read<'a>(mut hits: Vec<ReadHit<'a>>, at: Loc<'a>, col: Option<usize>, choices: &mut Vec<Value>) -> ResultAt<'a, usize> {
    if hits.is_empty() { return Err(Gap { at, reason:"entry", need:"matching property read in selected source" }); }
    if let Some(cb) = col {
        if let Some(hit) = hits.iter().find(|h| h.0 <= cb && cb < h.1) { return Ok(hit.0); }
    } else if hits.len() == 1 { return Ok(hits[0].0); }
    hits.sort_unstable_by_key(|h| h.0);
    for (offset, _, field, loc) in hits.into_iter().take(17) {
        choices.push(json!({"file":loc.file,"line":loc.line,"start":loc.start,"end":loc.end,"field":field,"offset":offset}));
    }
    Err(Gap { at, reason:if col.is_some() {"column_mismatch"} else {"ambiguous_entry"}, need:"pick an exact property from candidates" })
}

fn collect_line_consumer_sites<'a>(
    cur: Site<'a>,
    l_start: usize,
    l_end: usize,
    out: &mut Vec<ReadHit<'a>>,
) {
    let mut pending=vec![cur];
    while let Some(site)=pending.pop() {
        if site.node.end_byte() <= l_start || site.node.start_byte() > l_end { continue; }
        collect_read(site,l_start,l_end,out);
        pending.extend(site.children());
    }
}

fn collect_read<'a>(cur: Site<'a>, l_start: usize, l_end: usize, out: &mut Vec<ReadHit<'a>>) {
    match cur.kind() {
        "member_expression" => {
            if !solve::is_write_target(cur) {
                if let Some(prop) = cur.field("property") {
                    if prop.node.start_byte() >= l_start && prop.node.start_byte() <= l_end {
                        if let Ok(name) = binding::static_prop_name(prop) {
                            out.push((
                                prop.node.start_byte(),
                                prop.node.end_byte(),
                                name.to_string(), cur.loc(),
                            ));
                        }
                    }
                }
            }
        }
        "subscript_expression" => {
            if !solve::is_write_target(cur) {
                if let Some(idx) = cur.field("index") {
                    if idx.node.start_byte() >= l_start && idx.node.start_byte() <= l_end {
                        if let Ok(name) = binding::static_index_literal(idx) {
                            out.push((
                                idx.node.start_byte(),
                                idx.node.end_byte(),
                                name.to_string(), cur.loc(),
                            ));
                        }
                    }
                }
            }
        }
        "shorthand_property_identifier_pattern" => {
            if cur.node.start_byte() >= l_start && cur.node.start_byte() <= l_end {
                out.push((
                    cur.node.start_byte(),
                    cur.node.end_byte(),
                    cur.text().to_string(), cur.loc(),
                ));
            }
        }
        "pair_pattern" => {
            if let Some(key) = cur.field("key") {
                if key.node.start_byte() >= l_start && key.node.start_byte() <= l_end {
                    if let Ok(name) = binding::static_prop_name(key) {
                        out.push((
                            key.node.start_byte(),
                            key.node.end_byte(),
                            name.to_string(), cur.loc(),
                        ));
                    }
                }
            }
        }
        _ => {}
    }

}

/// Primary workspace/service entry reusing `SliceDocCache` and `scan::Cache`.
pub fn analyze_request(
    req: SliceRequest,
    doc_cache: Option<&mut SliceDocCache>,
    scan_cache: Option<&mut Cache>,
) -> Value {
    analyze_with_bridge(req, doc_cache, scan_cache, None, None)
}

#[derive(Deserialize)]
pub struct Selection {
    pick: Option<usize>,
    start: usize,
    end: usize,
    version: String,
    #[serde(default)]
    project: Option<String>,
    caller: Option<bridge::Caller>,
}

impl Selection {
    fn site<'a>(&self, root: Site<'a>, sha: Option<&String>) -> Expr<'a> {
        let gap = root.gap("selection_snapshot", "exact AST span and raw SHA");
        if sha != Some(&self.version) || self.start >= self.end || self.end > root.src.len() { return Err(gap); }
        let node = root.node.named_descendant_for_byte_range(self.start, self.end).ok_or(gap)?;
        if node.byte_range() != (self.start..self.end) { return Err(gap); }
        Ok(root.with(node))
    }
}

pub fn analyze_with_bridge(
    req: SliceRequest,
    doc_cache: Option<&mut SliceDocCache>,
    scan_cache: Option<&mut Cache>,
    bridge: Option<bridge::Bridge>,
    selection: Option<Selection>,
) -> Value {
    let overrides: BTreeMap<String, String> = req
        .files
        .iter()
        .map(|(k, v)| (normalize_rel_key(k), v.clone()))
        .collect();
    let entry_norm = normalize_rel_key(&req.entry);
    let limit = req
        .budget
        .unwrap_or(DEFAULT_SLICE_BUDGET)
        .clamp(1, MAX_SLICE_BUDGET);

    let arena = DocArena::new();
    let mut env = SliceEnv {
        root: req.root.as_deref(),
        overrides,
        doc_cache,
        scan_cache,
        ignore_dirs: &req.ignore_dirs,
        disk_hits: 0,
        cache_hits: 0,
    };
    let mut q = Query {
        arena: &arena,
        env: &mut env,
        loaded_slots: HashMap::new(),
        next_slot: 0,
        versions: BTreeMap::new(),
        trace: Vec::new(),
        frames: Vec::new(),
        crossing: None,
        bridge_used: false,
        memo: HashMap::new(),
        active: HashSet::new(),
        hits: 0,
        guard_pruned: 0,
        guard_depth: 0,
        limit,
    };

    let start_loc = Loc {
        file: &entry_norm,
        start: req.offset.unwrap_or(0),
        end: req.offset.unwrap_or(0),
        line: req.line.unwrap_or(0),
    };

    let mut choices = Vec::new();
    let outcome = q.load(&entry_norm, start_loc).and_then(|root| {
        let off = if let Some(sel) = &selection {
            let site = sel.site(root, q.versions.get(root.file))?;
            if let Some(caller) = &sel.caller {
                if bridge.is_some() || sel.project.is_some() || !req.files.is_empty() {
                    return Err(site.gap("caller_context", "one disk caller only"));
                }
                let framed = q.resume(caller,root,site)?;
                return q.consume_with_meta(framed,sel.start);
            }
            if let Some(field) = sel.project.as_deref() {
                return q.project_selected(site, field);
            }
            let mut hits = Vec::new();
            collect_line_consumer_sites(site, sel.start, sel.end - 1, &mut hits);
            if let Some(prop) = &req.prop { hits.retain(|(_, _, name, _)| name == prop); }
            if let Some(pick) = sel.pick {
                hits.retain(|h| h.0 == pick && h.3 == site.loc());
            }
            choose_read(hits, site.loc(), None, &mut choices)?
        } else { resolve_entry_offset(root, &req, &mut choices)? };
        let root = match &bridge {
            Some(spec) => q.attach(spec, root, off)?,
            None => root,
        };
        let read = q.consume_with_meta(root, off)?;
        if req.prop.as_deref().is_some_and(|name| name != read.0) { return Err(root.gap("field_mismatch", "selected property at offset")); }
        Ok(read)
    });

    let (presence, field_name, consumer_loc, source, stop) = match outcome {
        Ok((field, c_loc, Ok(Some(Ok(v))))) => ("present", Some(field), Some(c_loc), Some(v.loc()), None),
        Ok((field, c_loc, Ok(Some(Err(g))))) => ("present", Some(field), Some(c_loc), None, Some(g)),
        Ok((field, c_loc, Ok(None))) => ("absent", Some(field), Some(c_loc), None, None),
        Ok((field, c_loc, Err(g))) => ("unknown", Some(field), Some(c_loc), None, Some(g)),
        Err(g) => ("unknown", None, None, None, Some(g)),
    };

    // A gap is navigation evidence, not a resolved value. Reuse the already loaded tree.
    let mut stop_json = json!(stop);
    if !choices.is_empty() {
        stop_json["truncated"] = json!(choices.len() > 16);
        choices.truncate(16);
        stop_json["candidates"] = Value::Array(choices);
    }
    if let Some(gap) = stop.filter(|g| g.reason == "parameter") {
        let at = gap.at;
        let symbol = q.load(at.file, at).ok().and_then(|root| {
            let p = root.node.named_descendant_for_byte_range(at.start, at.end)?;
            let owner = crate::code_unit::ancestors(p).find(|n| binding::is_fn_kind(n.kind()))?;
            let (_, qualified) = crate::code_unit::js_ts::fn_names(owner, root.src)?;
            Some(qualified)
        });
        if let Some(symbol) = symbol {
            stop_json["target"] = json!({"file": at.file, "symbol": symbol});
        }
    }
    let steps = q.trace.len();
    let parsed = q.versions.len();
    let memo_hits = q.hits;
    let frames = q.frames.len();
    let guard_pruned = q.guard_pruned;
    let cache_hits = q.env.cache_hits;
    let disk_reads = q.env.disk_hits;
    let versions = q.versions;
    let trace = q.trace;

    json!({
        "model": "js-sliced-v2",
        "bridgeUsed": q.bridge_used,
        "mappingChecked": q.bridge_used && bridge.is_some(),
        "selectionUsed": selection.is_some(),
        "coordinates": "raw-utf8",
        "evidence": "static-guarded",
        "presence": presence,
        "field": field_name,
        "consumer": consumer_loc,
        "source": source,
        "stop": stop_json,
        "trace": trace,
        "versions": versions,
        "stats": {
            "steps": steps,
            "parsed": parsed,
            "memo_hits": memo_hits,
            "frames": frames,
            "guard_pruned": guard_pruned,
            "tree_cache_hits": cache_hits,
            "disk_reads": disk_reads,
        }
    })
}

/// Pure snapshot entry (no filesystem access) for deterministic unit/metamorphic testing.
#[cfg(test)]
pub fn analyze_snapshot(
    files: BTreeMap<String, String>,
    entry: &str,
    offset: Option<usize>,
    line: Option<usize>,
    prop: Option<&str>,
    budget: Option<usize>,
) -> Value {
    analyze_request(
        SliceRequest {
            root: None,
            files,
            entry: entry.to_string(),
            offset,
            line,
            col: None,
            prop: prop.map(str::to_string),
            budget,
            ignore_dirs: Vec::new(),
        },
        None,
        None,
    )
}
