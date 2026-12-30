//! Early-Cutoff cross-request semantic cache for `code_unit` (`q.unit` & `q.unitCallers`).
//!
//! Architecture:
//! - Separates fast parallel workspace path discovery (`known_meta`) from per-language-family
//!   on-demand lexical summary loading (`FileLexSummary`, ~1–3 KiB/file instead of raw source),
//!   avoiding reading unrelated Rust/Python files when querying JS/TS (and vice versa).
//! - **Zero-Preparse Observed-Interface Early-Cutoff**: Cold indexing performs **0** Tree-sitter
//!   parses. Module `interface_hash` fingerprints are recorded lazily at zero extra parse cost
//!   inside `ResolveCtx` only for modules whose exports/re-exports were actually observed by
//!   cross-file resolution or barrel closure. When a file's function body is edited without
//!   altering its observed `interface_hash` (or when an unobserved file is edited),
//!   `interface_epoch` does NOT advance: all other files' `deep_calls`, `unit_snapshots`, and
//!   `ResolveCtx` cross-file resolutions remain valid with zero re-parses and zero disk reads.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use ignore::{WalkBuilder, WalkState};
use rayon::prelude::*;
use serde_json::{json, Value};
use tree_sitter::Parser;

use crate::code_unit::callers::{
    collect_js_reexport_files, is_dir_entry_file, is_test_path, module_tokens_for_file,
    same_code_unit_family, sha256_hex, CallersRequest, DEFAULT_MAX_CALLS, DEFAULT_MAX_FILES,
    HARD_MAX_CALLS, HARD_MAX_FILES, MAX_CANDIDATE_SCANS, MAX_CLOSURE_ROUNDS, MAX_FILE_BYTES,
    PREFILTER_THRESHOLD,
};
use crate::code_unit::resolve::{compute_interface_hash, normalize_rel, posix_dirname, ResolveCtx};
use crate::code_unit::{extract_unit, is_supported_lang, ExtractOptions};
use crate::lang::{Family, Lang};
use crate::path_util::normalize_root_key;
use crate::scan::{
    ignored_set, is_ignored_dir, normalized_ignore_key, to_posix, Cache as ScanCache,
    MAX_ALL_INVENTORY_FILES,
};

const MAX_CACHED_ROOTS: usize = 8;
const MAX_UNIT_SNAPSHOTS_PER_ROOT: usize = 512;

#[inline]
fn family_slot(family: Family) -> Option<usize> {
    match family {
        Family::Js => Some(0),
        Family::Python => Some(1),
        Family::Rust => Some(2),
        _ => None,
    }
}

#[inline]
fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in bytes {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[inline]
fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

fn extract_word_hashes(src: &str) -> Box<[u64]> {
    let mut hashes: Vec<u64> = Vec::with_capacity(256);
    let mut start: Option<usize> = None;
    for (idx, ch) in src.char_indices() {
        if is_word_char(ch) {
            if start.is_none() {
                start = Some(idx);
            }
        } else if let Some(s) = start.take() {
            hashes.push(fnv1a_64(&src.as_bytes()[s..idx]));
        }
    }
    if let Some(s) = start {
        hashes.push(fnv1a_64(&src.as_bytes()[s..]));
    }
    hashes.sort_unstable();
    hashes.dedup();
    hashes.into_boxed_slice()
}

/// Compact lexical prefilter summary (~1–3 KiB) replacing raw file text in memory.
/// Zero false negatives for identifier & module-stem matching across JS/TS/TSX, Python, and Rust.
#[derive(Clone)]
pub(crate) struct FileLexSummary {
    word_hashes: Box<[u64]>,
    pub(crate) may_reexport: bool,
    pub(crate) has_rel_import: bool,
    pub(crate) has_any_import: bool,
    pub(crate) has_crate_path: bool,
}

impl FileLexSummary {
    pub(crate) fn from_source(rel: &str, family: Family, src: &str) -> Self {
        let word_hashes = extract_word_hashes(src);
        let has_word = |w: &[u8]| word_hashes.binary_search(&fnv1a_64(w)).is_ok();
        let may_reexport = match family {
            Family::Js => has_word(b"export") || has_word(b"exports"),
            Family::Python => is_dir_entry_file(rel, family) || has_word(b"import"),
            Family::Rust => has_word(b"pub") && has_word(b"use"),
            _ => false,
        };
        let has_rel_import = match family {
            Family::Js => {
                src.contains("./")
                    || src.contains("../")
                    || src.contains("'.'")
                    || src.contains("\".\"")
            }
            Family::Python => src.contains("from ."),
            Family::Rust => {
                src.contains("crate::") || src.contains("super::") || src.contains("self::")
            }
            _ => false,
        };
        let has_any_import = match family {
            Family::Js => has_word(b"import") || has_word(b"require"),
            Family::Python => has_word(b"import"),
            Family::Rust => has_word(b"use") || src.contains("::"),
            _ => false,
        };
        let has_crate_path = src.contains("crate::");
        Self {
            word_hashes,
            may_reexport,
            has_rel_import,
            has_any_import,
            has_crate_path,
        }
    }

    pub(crate) fn mentions_token(&self, tok: &str) -> bool {
        if tok.is_empty() {
            return false;
        }
        if tok == "crate::" {
            return self.has_crate_path;
        }
        let mut start: Option<usize> = None;
        for (idx, ch) in tok.char_indices() {
            if is_word_char(ch) {
                if start.is_none() {
                    start = Some(idx);
                }
            } else if let Some(s) = start.take() {
                let h = fnv1a_64(&tok.as_bytes()[s..idx]);
                if self.word_hashes.binary_search(&h).is_err() {
                    return false;
                }
            }
        }
        if let Some(s) = start {
            let h = fnv1a_64(&tok.as_bytes()[s..]);
            if self.word_hashes.binary_search(&h).is_err() {
                return false;
            }
        }
        true
    }

    pub(crate) fn may_reference_target(&self, sym_short: &str, is_target_file: bool) -> bool {
        if is_target_file {
            return self.mentions_token(sym_short);
        }
        self.mentions_token(sym_short) || self.has_any_import
    }
}

fn dir_matches_relative_import_lex(
    rel: &str,
    lex: &FileLexSummary,
    interesting_dirs: &HashSet<String>,
) -> bool {
    if !lex.has_rel_import || interesting_dirs.is_empty() {
        return false;
    }
    let dir = posix_dirname(rel);
    interesting_dirs.iter().any(|d| {
        if d.is_empty() {
            true
        } else {
            dir == d || dir.starts_with(&format!("{d}/"))
        }
    })
}

/// Single-handle file open + metadata + UTF-8 read (avoids double `CreateFileW` on Windows).
fn read_file_with_meta(abs: &Path) -> Option<(Option<SystemTime>, u64, String)> {
    let mut f = fs::File::open(abs).ok()?;
    let meta = f.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
        return None;
    }
    let cap = meta.len() as usize;
    let mut bytes = Vec::with_capacity(cap);
    f.read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_FILE_BYTES || bytes.contains(&0) {
        return None;
    }
    let src = String::from_utf8(bytes).ok()?;
    Some((meta.modified().ok(), meta.len(), src))
}

#[derive(Clone, Copy)]
struct DiscoveredMeta {
    lang: Lang,
    mtime: Option<SystemTime>,
    size: u64,
}

struct CachedCodeFile {
    lang: Lang,
    mtime: Option<SystemTime>,
    size: u64,
    sha256: String,
    interface_hash: Option<[u8; 32]>,
    lex: FileLexSummary,
    /// `(file_set_epoch, direct_local_reexported_files)`
    reexport_files: Option<(u64, Vec<String>)>,
    /// `(interface_epoch, default_exported_local_symbol)`
    default_export_local: Option<(u64, Option<String>)>,
    /// Cached `qualified` definition verification results for this file's current bytes.
    verified_qualified: HashMap<String, Result<(), String>>,
    /// `(interface_epoch, calls_having_resolved_target)`
    deep_calls: Option<(u64, Arc<Vec<Value>>)>,
}

#[derive(Clone, PartialEq, Eq, Hash)]
struct UnitSnapKey {
    rel: String,
    symbol: String,
    include_nested: bool,
    read_sites: bool,
}

struct CachedUnitSnapshot {
    file_sha256: String,
    interface_epoch: u64,
    value: Value,
}

struct LoadedFile {
    rel: String,
    lang: Lang,
    mtime: Option<SystemTime>,
    size: u64,
    sha256: String,
    src_seed: Option<String>,
    new_iface: Option<[u8; 32]>,
    prev_iface: Option<[u8; 32]>,
    lex: FileLexSummary,
}

struct RootUnitCache {
    root_path: PathBuf,
    ignore_key: Vec<String>,
    raw_ignore_dirs: Vec<String>,
    file_set_epoch: u64,
    interface_epoch: u64,
    full_inventory_synced: bool,
    synced_prefixes: HashSet<String>,
    loaded_families: [bool; 3],
    loaded_rust_prefixes: HashSet<String>,
    dirty_rels: HashSet<String>,
    known_meta: BTreeMap<String, DiscoveredMeta>,
    files: BTreeMap<String, CachedCodeFile>,
    unit_snapshots: HashMap<UnitSnapKey, CachedUnitSnapshot>,
    unit_snap_order: VecDeque<UnitSnapKey>,
    resolver: ResolveCtx,
}

impl RootUnitCache {
    fn new(root: &Path, ignore_key: Vec<String>, raw_ignore_dirs: Vec<String>) -> Self {
        Self {
            root_path: root.to_path_buf(),
            ignore_key,
            raw_ignore_dirs,
            file_set_epoch: 1,
            interface_epoch: 1,
            full_inventory_synced: false,
            synced_prefixes: HashSet::new(),
            loaded_families: [false; 3],
            loaded_rust_prefixes: HashSet::new(),
            dirty_rels: HashSet::new(),
            known_meta: BTreeMap::new(),
            files: BTreeMap::new(),
            unit_snapshots: HashMap::new(),
            unit_snap_order: VecDeque::new(),
            resolver: ResolveCtx::from_root(root.to_path_buf()),
        }
    }

    fn reset_sync_flags(&mut self) {
        self.full_inventory_synced = false;
        self.synced_prefixes.clear();
        self.loaded_families = [false; 3];
        self.loaded_rust_prefixes.clear();
    }

    fn is_family_scope_loaded(&self, lang: Lang) -> bool {
        let Some(slot) = family_slot(lang.family()) else {
            return false;
        };
        if self.loaded_families[slot] {
            return true;
        }
        false
    }

    fn evict_unit_snapshots_for_file(&mut self, rel: &str) {
        if self.unit_snapshots.is_empty() {
            return;
        }
        let mut removed = false;
        self.unit_snapshots.retain(|k, _| {
            let drop_it = k.rel == rel;
            if drop_it {
                removed = true;
            }
            !drop_it
        });
        if removed {
            self.unit_snap_order
                .retain(|k| self.unit_snapshots.contains_key(k));
        }
    }

    fn put_unit_snapshot(
        &mut self,
        key: UnitSnapKey,
        file_sha256: String,
        interface_epoch: u64,
        value: Value,
    ) {
        if !self.unit_snapshots.contains_key(&key) {
            while self.unit_snapshots.len() >= MAX_UNIT_SNAPSHOTS_PER_ROOT {
                if let Some(oldest) = self.unit_snap_order.pop_front() {
                    self.unit_snapshots.remove(&oldest);
                } else {
                    self.unit_snapshots.clear();
                    break;
                }
            }
            self.unit_snap_order.push_back(key.clone());
        }
        self.unit_snapshots.insert(
            key,
            CachedUnitSnapshot {
                file_sha256,
                interface_epoch,
                value,
            },
        );
    }
}

#[derive(Default)]
pub struct CodeUnitCache {
    roots: HashMap<String, RootUnitCache>,
    root_order: VecDeque<String>,
    early_cutoffs: u64,
    interface_invalidations: u64,
    unit_cache_hits: u64,
}

impl CodeUnitCache {
    pub fn clear(&mut self) {
        self.roots.clear();
        self.root_order.clear();
    }

    pub fn len(&self) -> usize {
        self.roots.values().map(|r| r.files.len()).sum()
    }

    #[allow(dead_code)]
    pub fn early_cutoffs(&self) -> u64 {
        self.early_cutoffs
    }

    #[allow(dead_code)]
    pub fn interface_invalidations(&self) -> u64 {
        self.interface_invalidations
    }

    #[allow(dead_code)]
    pub fn unit_cache_hits(&self) -> u64 {
        self.unit_cache_hits
    }

    pub fn stats_json(&self) -> Value {
        let snapshots: usize = self.roots.values().map(|r| r.unit_snapshots.len()).sum();
        let known_files: usize = self.roots.values().map(|r| r.known_meta.len()).sum();
        json!({
            "roots": self.roots.len(),
            "files": self.len(),
            "knownFiles": known_files,
            "unitSnapshots": snapshots,
            "earlyCutoffs": self.early_cutoffs,
            "interfaceInvalidations": self.interface_invalidations,
            "unitCacheHits": self.unit_cache_hits,
        })
    }

    pub fn invalidate_paths(&mut self, paths: &[PathBuf]) {
        if paths.is_empty() || self.roots.is_empty() {
            return;
        }
        for p in paths {
            let p_norm = normalize_root_key(p);
            let is_gitignore = p.file_name().and_then(|n| n.to_str()) == Some(".gitignore");
            let is_dir = p.is_dir();
            for (root_key, rc) in &mut self.roots {
                let fast_rel = p
                    .strip_prefix(&rc.root_path)
                    .ok()
                    .map(|sub| sub.to_string_lossy().replace('\\', "/"))
                    .filter(|s| !s.is_empty());
                let prefix = format!("{root_key}/");
                let matched_rel = if let Some(rel) = fast_rel {
                    Some(rel)
                } else if p_norm.starts_with(&prefix) {
                    let canon = p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
                    let clean = canon.to_string_lossy().replace('\\', "/");
                    let keep_case = clean
                        .strip_prefix("//?/")
                        .unwrap_or(&clean)
                        .trim_end_matches('/');
                    if keep_case.len() > prefix.len() {
                        Some(keep_case[prefix.len()..].to_string())
                    } else {
                        None
                    }
                } else {
                    None
                };

                if p_norm == *root_key {
                    rc.reset_sync_flags();
                } else if let Some(rel_raw) = matched_rel {
                    if is_gitignore || is_dir {
                        rc.reset_sync_flags();
                    } else if let Some(norm_rel) = normalize_rel(&rel_raw) {
                        rc.dirty_rels.insert(norm_rel);
                    }
                }
            }
        }
    }

    fn ensure_root(
        &mut self,
        root: &Path,
        ignore_dirs: Option<&[String]>,
    ) -> (String, Vec<String>) {
        let root_key = normalize_root_key(root);
        if let Some(rc) = self.roots.get_mut(&root_key) {
            rc.root_path = root.to_path_buf();
            if let Some(explicit_dirs) = ignore_dirs {
                let ignore_key = normalized_ignore_key(explicit_dirs);
                if rc.ignore_key != ignore_key {
                    *rc = RootUnitCache::new(root, ignore_key, explicit_dirs.to_vec());
                }
            }
            return (root_key, rc.raw_ignore_dirs.clone());
        }
        let raw_vec = ignore_dirs.map(|s| s.to_vec()).unwrap_or_default();
        let ignore_key = normalized_ignore_key(&raw_vec);
        while self.roots.len() >= MAX_CACHED_ROOTS {
            if let Some(oldest) = self.root_order.pop_front() {
                self.roots.remove(&oldest);
            } else {
                self.roots.clear();
                break;
            }
        }
        self.root_order.push_back(root_key.clone());
        self.roots.insert(
            root_key.clone(),
            RootUnitCache::new(root, ignore_key, raw_vec.clone()),
        );
        (root_key, raw_vec)
    }

    /// Processes explicit/watcher dirty files for `root_key` with Observed-Interface Early-Cutoff.
    fn apply_dirty_rels(&mut self, parser: &mut Parser, root_key: &str) {
        let dirty: Vec<String> = {
            let Some(rc) = self.roots.get_mut(root_key) else {
                return;
            };
            if rc.dirty_rels.is_empty() {
                return;
            }
            std::mem::take(&mut rc.dirty_rels).into_iter().collect()
        };

        let mut early_cutoffs_delta = 0u64;
        let mut file_set_changed = false;
        let mut interface_changed = false;

        if let Some(rc) = self.roots.get_mut(root_key) {
            let had_prior_state = rc.full_inventory_synced
                || !rc.known_meta.is_empty()
                || !rc.files.is_empty()
                || !rc.unit_snapshots.is_empty();

            for rel in dirty {
                rc.resolver.invalidate_file(&rel);
                rc.evict_unit_snapshots_for_file(&rel);

                let Some(lang) = Lang::from_path(Path::new(&rel)).filter(|l| is_supported_lang(*l))
                else {
                    let removed_known = rc.known_meta.remove(&rel).is_some();
                    let removed_file = rc.files.remove(&rel).is_some();
                    rc.resolver.take_observed_interface(&rel);
                    if removed_known || removed_file {
                        file_set_changed = true;
                    }
                    continue;
                };

                let abs = rc.root_path.join(&rel);
                let Some((mtime, size, src)) = read_file_with_meta(&abs) else {
                    let removed_known = rc.known_meta.remove(&rel).is_some();
                    let removed_file = rc.files.remove(&rel).is_some();
                    rc.resolver.take_observed_interface(&rel);
                    if removed_known || removed_file {
                        file_set_changed = true;
                    }
                    continue;
                };

                let was_known = rc
                    .known_meta
                    .insert(rel.clone(), DiscoveredMeta { lang, mtime, size })
                    .is_some()
                    || rc.files.contains_key(&rel);
                if !was_known && had_prior_state {
                    file_set_changed = true;
                }

                // Seed the freshly read text into ResolveCtx to avoid double disk read on rescan.
                rc.resolver.seed_file_text(&rel, src.clone());

                let prev_observed = rc
                    .files
                    .get(&rel)
                    .and_then(|f| f.interface_hash)
                    .or_else(|| rc.resolver.take_observed_interface(&rel));

                if let Some(old) = rc.files.get_mut(&rel) {
                    let new_sha = sha256_hex(src.as_bytes());
                    if old.sha256 == new_sha {
                        old.mtime = mtime;
                        old.size = size;
                        if let Some(ph) = prev_observed {
                            old.interface_hash = Some(ph);
                            rc.resolver.record_observed_interface(&rel, ph);
                        }
                        continue;
                    }
                    let new_lex = FileLexSummary::from_source(&rel, lang.family(), &src);
                    let (next_iface, iface_same) = match prev_observed {
                        Some(prev_h) => {
                            let new_h = compute_interface_hash(parser, lang, &src);
                            rc.resolver.record_observed_interface(&rel, new_h);
                            (Some(new_h), prev_h == new_h)
                        }
                        None => (None, true),
                    };
                    old.lang = lang;
                    old.mtime = mtime;
                    old.size = size;
                    old.sha256 = new_sha;
                    old.interface_hash = next_iface;
                    old.lex = new_lex;
                    old.reexport_files = None;
                    old.default_export_local = None;
                    old.verified_qualified.clear();
                    old.deep_calls = None;
                    if iface_same {
                        early_cutoffs_delta += 1;
                    } else {
                        interface_changed = true;
                    }
                } else {
                    // File was not yet loaded in `rc.files`: still verify Early-Cutoff if `q.unit`
                    // had previously observed its exports through `ResolveCtx`.
                    let mut next_iface = None;
                    if let Some(prev_h) = prev_observed {
                        let new_h = compute_interface_hash(parser, lang, &src);
                        rc.resolver.record_observed_interface(&rel, new_h);
                        next_iface = Some(new_h);
                        if prev_h == new_h {
                            early_cutoffs_delta += 1;
                        } else {
                            interface_changed = true;
                        }
                    } else if was_known {
                        early_cutoffs_delta += 1;
                    }

                    let should_insert = rc.is_family_scope_loaded(lang)
                        || (lang.family() == Family::Rust
                            && rc
                                .loaded_rust_prefixes
                                .iter()
                                .any(|p| rel.starts_with(p.as_str())));
                    if should_insert {
                        let new_sha = sha256_hex(src.as_bytes());
                        let new_lex = FileLexSummary::from_source(&rel, lang.family(), &src);
                        rc.files.insert(
                            rel,
                            CachedCodeFile {
                                lang,
                                mtime,
                                size,
                                sha256: new_sha,
                                interface_hash: next_iface,
                                lex: new_lex,
                                reexport_files: None,
                                default_export_local: None,
                                verified_qualified: HashMap::new(),
                                deep_calls: None,
                            },
                        );
                    }
                }
            }

            if file_set_changed {
                rc.file_set_epoch += 1;
                rc.interface_epoch += 1;
                rc.resolver.clear_resolutions(true);
                self.interface_invalidations += 1;
            } else if interface_changed {
                rc.interface_epoch += 1;
                rc.resolver.clear_resolutions(false);
                self.interface_invalidations += 1;
            }
        }
        self.early_cutoffs += early_cutoffs_delta;
    }

    /// Cached `codeUnit` (`q.unit`) extraction reusing `ResolveCtx` exports and Early-Cutoff epochs.
    #[allow(clippy::too_many_arguments)]
    pub fn extract_unit_cached(
        &mut self,
        parser: &mut Parser,
        scan_cache: Option<&mut ScanCache>,
        root_opt: Option<&Path>,
        path_param: Option<&str>,
        lang: Lang,
        text: &str,
        symbol: Option<&str>,
        include_nested: bool,
        read_sites: bool,
    ) -> Result<Value, String> {
        let Some(root) = root_opt else {
            return extract_unit(
                parser,
                text,
                ExtractOptions {
                    lang,
                    path: path_param,
                    symbol,
                    resolve_ctx: None,
                    include_nested,
                    read_sites,
                },
            );
        };

        // Pass `None` so an existing root cache keeps its custom `ignoreDirs` without thrashing.
        let (root_key, effective_ignore) = self.ensure_root(root, None);

        if let Some(sc) = scan_cache {
            let (_all_inv, watched_dirty, watch_intact) =
                sc.poll_unit_inventory(root, &effective_ignore);
            if let Some(rc) = self.roots.get_mut(&root_key) {
                for dp in watched_dirty {
                    let rel = to_posix(root, &dp);
                    if let Some(norm) = normalize_rel(&rel) {
                        rc.dirty_rels.insert(norm);
                    }
                }
                if !watch_intact {
                    if !rc.files.is_empty() || !rc.unit_snapshots.is_empty() {
                        rc.interface_epoch += 1;
                        rc.resolver.clear_resolutions(true);
                        rc.reset_sync_flags();
                    }
                    sc.arm_unit_watch(root, &effective_ignore);
                }
            }
        } else if let Some(rc) = self.roots.get_mut(&root_key) {
            if !rc.unit_snapshots.is_empty() {
                rc.interface_epoch += 1;
                rc.resolver.clear_resolutions(true);
            }
        }

        self.apply_dirty_rels(parser, &root_key);

        let norm_rel = path_param.and_then(normalize_rel);
        let text_sha = sha256_hex(text.as_bytes());
        let sym_key = symbol.unwrap_or("").trim().to_string();

        if let Some(ref rel) = norm_rel {
            let snap_key = UnitSnapKey {
                rel: rel.clone(),
                symbol: sym_key.clone(),
                include_nested,
                read_sites,
            };
            if let Some(rc) = self.roots.get(&root_key) {
                if let Some(snap) = rc.unit_snapshots.get(&snap_key) {
                    if snap.file_sha256 == text_sha && snap.interface_epoch == rc.interface_epoch {
                        self.unit_cache_hits += 1;
                        return Ok(snap.value.clone());
                    }
                }
            }
        }

        let rc = self.roots.get_mut(&root_key).expect("root ensured");
        let needs_overlay = match norm_rel.as_deref() {
            Some(rel) => rc.files.get(rel).map_or(true, |f| f.sha256 != text_sha),
            None => false,
        };
        if needs_overlay {
            if let Some(ref rel) = norm_rel {
                rc.resolver.set_overlay(rel, text.to_string());
            }
        }

        let result = extract_unit(
            parser,
            text,
            ExtractOptions {
                lang,
                path: path_param,
                symbol,
                resolve_ctx: Some(&rc.resolver),
                include_nested,
                read_sites,
            },
        );

        if needs_overlay {
            rc.resolver.clear_overlays();
        }

        if let (Ok(ref val), Some(rel)) = (&result, norm_rel) {
            let ep = rc.interface_epoch;
            rc.put_unit_snapshot(
                UnitSnapKey {
                    rel,
                    symbol: sym_key,
                    include_nested,
                    read_sites,
                },
                text_sha,
                ep,
                val.clone(),
            );
        }

        result
    }

    /// Incremental Early-Cutoff `codeUnitCallers` implementation.
    pub(crate) fn find_callers_cached(
        &mut self,
        parser: &mut Parser,
        mut scan_cache: Option<&mut ScanCache>,
        req: &CallersRequest<'_>,
    ) -> Result<Value, String> {
        let target_rel = normalize_rel(req.target_file)
            .ok_or_else(|| format!("invalid target path: {}", req.target_file))?;
        let raw_symbol = req.symbol.trim();
        if raw_symbol.is_empty() {
            return Err("codeUnitCallers requires non-empty symbol".into());
        }
        let target_lang = crate::code_unit::detect_lang(None, Some(&target_rel))?;
        let family = target_lang.family();
        let max_files = req
            .max_files
            .unwrap_or(DEFAULT_MAX_FILES)
            .clamp(1, HARD_MAX_FILES);
        let max_calls = req
            .max_calls
            .unwrap_or(DEFAULT_MAX_CALLS)
            .clamp(1, HARD_MAX_CALLS);

        let (root_key, _) = self.ensure_root(req.root, Some(req.ignore_dirs));

        // 1. Poll OS watcher / RootInventory if scan_cache is available
        let mut all_inv_opt: Option<Vec<(String, u64)>> = None;
        let mut watch_intact = false;
        if let Some(sc) = scan_cache.as_deref_mut() {
            let (all_inv, watched_dirty, intact) =
                sc.poll_unit_inventory(req.root, req.ignore_dirs);
            all_inv_opt = all_inv;
            watch_intact = intact;
            if let Some(rc) = self.roots.get_mut(&root_key) {
                for dp in watched_dirty {
                    let rel = to_posix(req.root, &dp);
                    if let Some(norm) = normalize_rel(&rel) {
                        rc.dirty_rels.insert(norm);
                    }
                }
                if !watch_intact {
                    rc.reset_sync_flags();
                }
            }
        } else if let Some(rc) = self.roots.get_mut(&root_key) {
            rc.reset_sync_flags();
        }

        // 2. Apply incremental dirty files with Observed-Interface Early-Cutoff
        self.apply_dirty_rels(parser, &root_key);

        // 3. Determine scope (full repo vs nested Rust crate)
        let rust_crate_root = {
            let rc = self.roots.get(&root_key).expect("root ensured");
            if family == Family::Rust {
                let cr = rc.resolver.find_rust_crate_root(&target_rel);
                if cr.is_empty() {
                    None
                } else {
                    Some(cr)
                }
            } else {
                None
            }
        };
        let rust_crate_prefix = rust_crate_root.as_ref().map(|cr| format!("{cr}/"));

        // 4. Reconcile workspace path metadata & lazily load ONLY `target_lang` family summaries
        let (walk_truncated, mut skipped_files) = self.sync_scope_files(
            &root_key,
            req.root,
            req.ignore_dirs,
            target_lang,
            &target_rel,
            rust_crate_root.as_deref(),
            rust_crate_prefix.as_deref(),
            all_inv_opt,
            watch_intact,
            scan_cache,
        );

        // Ensure target_rel itself is loaded & valid
        self.ensure_single_file_loaded(&root_key, &target_rel, target_lang)?;

        // 5. Verify qualified symbol or default export on target_rel (cached while target_rel is clean)
        let qualified = raw_symbol.contains("::") || raw_symbol.contains('.');
        let canonical = if family == Family::Rust {
            raw_symbol.replace('.', "::")
        } else {
            raw_symbol.to_owned()
        };
        let symbol = canonical.as_str();
        let mut accepted_symbols = HashSet::from([symbol.to_owned()]);

        if qualified {
            let cached_verdict = self
                .roots
                .get(&root_key)
                .and_then(|rc| rc.files.get(&target_rel))
                .and_then(|f| f.verified_qualified.get(symbol))
                .cloned();
            let verdict = match cached_verdict {
                Some(v) => v,
                None => {
                    let rc = self.roots.get_mut(&root_key).expect("root ensured");
                    let target_src = rc
                        .resolver
                        .read_file(&target_rel)
                        .ok_or_else(|| format!("target file not found or unreadable: {target_rel}"))?;
                    let res = match extract_unit(
                        parser,
                        &target_src,
                        ExtractOptions {
                            lang: target_lang,
                            path: Some(&target_rel),
                            symbol: Some(symbol),
                            resolve_ctx: None,
                            include_nested: false,
                            read_sites: false,
                        },
                    ) {
                        Ok(unit) => {
                            if unit["def"]["qualified"].as_str() == Some(symbol) {
                                Ok(())
                            } else {
                                Err(format!("qualified target not verified: {symbol}"))
                            }
                        }
                        Err(e) => Err(e),
                    };
                    if let Some(f) = rc.files.get_mut(&target_rel) {
                        f.verified_qualified.insert(symbol.to_string(), res.clone());
                    }
                    res
                }
            };
            verdict?;
        } else if family == Family::Js {
            let is_default_match = {
                let rc = self.roots.get_mut(&root_key).expect("root ensured");
                let cur_epoch = rc.interface_epoch;
                let cached_def = rc
                    .files
                    .get(&target_rel)
                    .and_then(|f| f.default_export_local.clone())
                    .filter(|(ep, _)| *ep == cur_epoch)
                    .map(|(_, loc)| loc);
                let def_local = match cached_def {
                    Some(loc) => loc,
                    None => {
                        let loc = rc.resolver.read_file(&target_rel).and_then(|target_src| {
                            if rc.resolver.observed_interface(&target_rel).is_none() {
                                let h = compute_interface_hash(parser, target_lang, &target_src);
                                rc.resolver.record_observed_interface(&target_rel, h);
                                if let Some(f) = rc.files.get_mut(&target_rel) {
                                    f.interface_hash = Some(h);
                                }
                            }
                            let unit = extract_unit(
                                parser,
                                &target_src,
                                ExtractOptions {
                                    lang: target_lang,
                                    path: Some(&target_rel),
                                    symbol: None,
                                    resolve_ctx: Some(&rc.resolver),
                                    include_nested: false,
                                    read_sites: false,
                                },
                            )
                            .ok()?;
                            unit.get("exports")
                                .and_then(Value::as_array)?
                                .iter()
                                .find(|e| e.get("name").and_then(Value::as_str) == Some("default"))
                                .and_then(|e| e.get("local").and_then(Value::as_str))
                                .map(str::to_string)
                        });
                        if let Some(f) = rc.files.get_mut(&target_rel) {
                            f.default_export_local = Some((cur_epoch, loc.clone()));
                        }
                        loc
                    }
                };
                def_local.as_deref() == Some(symbol)
            };
            if is_default_match {
                accepted_symbols.insert("default".to_string());
            }
        }

        let sym_short = symbol
            .rsplit_once("::")
            .or_else(|| symbol.rsplit_once('.'))
            .map(|(_, s)| s)
            .unwrap_or(symbol);

        // 6. Gather candidate list in deterministic sorted order from `rc.files`
        let mut candidates: Vec<(String, Lang)> = Vec::new();
        let mut candidate_overflow = walk_truncated;
        {
            let rc = self.roots.get(&root_key).expect("root ensured");
            for (rel, entry) in &rc.files {
                if !same_code_unit_family(target_lang, entry.lang) {
                    continue;
                }
                if let Some(ref prefix) = rust_crate_prefix {
                    if !rel.starts_with(prefix) && *rel != target_rel {
                        continue;
                    }
                }
                if !req.include_tests && *rel != target_rel && is_test_path(rel) {
                    continue;
                }
                if candidates.len() >= MAX_CANDIDATE_SCANS {
                    candidate_overflow = true;
                    break;
                }
                candidates.push((rel.clone(), entry.lang));
            }
        }

        // 7. Zero-false-negative fixed-point stem/barrel closure in memory (no 35 MiB disk reads!)
        let active_candidates: Vec<(String, Lang)> = if candidates.len() > PREFILTER_THRESHOLD {
            let mut interesting_tokens: HashSet<String> = HashSet::new();
            let mut interesting_dirs: HashSet<String> = HashSet::new();
            interesting_tokens.insert(sym_short.to_string());
            for tok in module_tokens_for_file(&target_rel, family) {
                interesting_tokens.insert(tok);
            }
            if is_dir_entry_file(&target_rel, family) {
                interesting_dirs.insert(posix_dirname(&target_rel).to_string());
            }

            let mut barrel_files: HashSet<String> = HashSet::new();
            barrel_files.insert(target_rel.clone());

            for _ in 0..MAX_CLOSURE_ROUNDS {
                let mut grew = false;
                for (rel, lang) in &candidates {
                    if barrel_files.contains(rel) {
                        continue;
                    }
                    let lex_hit = {
                        let rc = self.roots.get(&root_key).expect("root ensured");
                        let Some(entry) = rc.files.get(rel) else {
                            continue;
                        };
                        if !entry.lex.may_reexport {
                            false
                        } else {
                            interesting_tokens
                                .iter()
                                .any(|t| entry.lex.mentions_token(t))
                                || dir_matches_relative_import_lex(
                                    rel,
                                    &entry.lex,
                                    &interesting_dirs,
                                )
                        }
                    };
                    if !lex_hit {
                        continue;
                    }

                    if matches!(family, Family::Js | Family::Python) {
                        let reexports_barrel = {
                            let rc = self.roots.get_mut(&root_key).expect("root ensured");
                            let fse = rc.file_set_epoch;
                            let cached_targets = rc
                                .files
                                .get(rel)
                                .and_then(|f| f.reexport_files.as_ref())
                                .filter(|(ep, _)| *ep == fse)
                                .map(|(_, v)| v.clone());
                            let targets = match cached_targets {
                                Some(v) => v,
                                None => {
                                    let computed = match rc.resolver.read_file(rel) {
                                        Some(src) => {
                                            if family == Family::Js {
                                                if rc.resolver.observed_interface(rel).is_none() {
                                                    let h = compute_interface_hash(
                                                        parser, *lang, &src,
                                                    );
                                                    rc.resolver.record_observed_interface(rel, h);
                                                    if let Some(f) = rc.files.get_mut(rel) {
                                                        f.interface_hash = Some(h);
                                                    }
                                                }
                                                collect_js_reexport_files(
                                                    parser,
                                                    &rc.resolver,
                                                    rel,
                                                    *lang,
                                                    &src,
                                                )
                                            } else {
                                                // `collect_python_reexport_files` records observed interface natively
                                                rc.resolver.collect_python_reexport_files(
                                                    parser, rel, &src,
                                                )
                                            }
                                        }
                                        None => Vec::new(),
                                    };
                                    if let Some(f) = rc.files.get_mut(rel) {
                                        f.reexport_files = Some((fse, computed.clone()));
                                    }
                                    computed
                                }
                            };
                            targets.iter().any(|f| barrel_files.contains(f))
                        };
                        if !reexports_barrel {
                            continue;
                        }
                    }

                    // CRITICAL FIX: inserting a new barrel file itself grows the monotone set
                    // even when its stem/dir token was already in `interesting_tokens`!
                    if barrel_files.insert(rel.clone()) {
                        grew = true;
                    }
                    for tok in module_tokens_for_file(rel, family) {
                        if interesting_tokens.insert(tok) {
                            grew = true;
                        }
                    }
                    if is_dir_entry_file(rel, family)
                        && interesting_dirs.insert(posix_dirname(rel).to_string())
                    {
                        grew = true;
                    }
                    if family == Family::Rust
                        && matches!(rel.rsplit('/').next(), Some("lib.rs" | "main.rs"))
                    {
                        if interesting_tokens.insert("crate::".to_string()) {
                            grew = true;
                        }
                        if interesting_tokens.insert("super".to_string()) {
                            grew = true;
                        }
                    }
                }
                if !grew {
                    break;
                }
            }

            let rc = self.roots.get(&root_key).expect("root ensured");
            candidates
                .into_iter()
                .filter(|(rel, _)| {
                    if *rel == target_rel {
                        return true;
                    }
                    let Some(entry) = rc.files.get(rel) else {
                        return false;
                    };
                    if !entry.lex.may_reference_target(sym_short, false) {
                        return false;
                    }
                    interesting_tokens
                        .iter()
                        .any(|t| entry.lex.mentions_token(t))
                        || dir_matches_relative_import_lex(rel, &entry.lex, &interesting_dirs)
                })
                .collect()
        } else {
            candidates
        };

        // 8. Extract or reuse Early-Cutoff `deep_calls` on plausible callers
        let mut matched_files: Vec<Value> = Vec::new();
        let mut scanned = 0usize;
        let mut total_calls = 0usize;
        let mut truncated = candidate_overflow;

        for (rel, lang) in active_candidates {
            if matched_files.len() >= max_files || total_calls >= max_calls {
                truncated = true;
                break;
            }
            let passes_ref = {
                let rc = self.roots.get(&root_key).expect("root ensured");
                let Some(entry) = rc.files.get(&rel) else {
                    skipped_files += 1;
                    continue;
                };
                entry.lex.may_reference_target(sym_short, rel == target_rel)
            };
            if !passes_ref {
                continue;
            }

            scanned += 1;

            let mut cache_hit = false;
            let (file_sha, calls_arc) = {
                let rc = self.roots.get_mut(&root_key).expect("root ensured");
                let cur_epoch = rc.interface_epoch;
                let cached = rc.files.get(&rel).and_then(|f| {
                    f.deep_calls
                        .as_ref()
                        .filter(|(ep, _)| *ep == cur_epoch)
                        .map(|(_, c)| (f.sha256.clone(), Arc::clone(c)))
                });
                if let Some(hit) = cached {
                    cache_hit = true;
                    hit
                } else {
                    let Some(src) = rc.resolver.read_file(&rel) else {
                        skipped_files += 1;
                        continue;
                    };
                    let sha = rc
                        .files
                        .get(&rel)
                        .map(|f| f.sha256.clone())
                        .unwrap_or_else(|| sha256_hex(src.as_bytes()));
                    let extracted_calls: Vec<Value> = match extract_unit(
                        parser,
                        &src,
                        ExtractOptions {
                            lang,
                            path: Some(&rel),
                            symbol: None,
                            resolve_ctx: Some(&rc.resolver),
                            include_nested: true,
                            read_sites: false,
                        },
                    ) {
                        Ok(table) => table
                            .get("calls")
                            .and_then(Value::as_array)
                            .map(|arr| {
                                arr.iter()
                                    .filter(|c| c.get("target").and_then(Value::as_object).is_some())
                                    .cloned()
                                    .collect()
                            })
                            .unwrap_or_default(),
                        Err(_) => {
                            skipped_files += 1;
                            continue;
                        }
                    };
                    let arc = Arc::new(extracted_calls);
                    if let Some(f) = rc.files.get_mut(&rel) {
                        f.deep_calls = Some((cur_epoch, Arc::clone(&arc)));
                    }
                    (sha, arc)
                }
            };
            if cache_hit {
                self.unit_cache_hits += 1;
            }

            let mut hits: Vec<Value> = Vec::new();
            for c in calls_arc.iter() {
                let Some(t) = c.get("target").and_then(Value::as_object) else {
                    continue;
                };
                let file_ok = t.get("file").and_then(Value::as_str) == Some(target_rel.as_str());
                let sym_ok = t
                    .get("symbol")
                    .and_then(Value::as_str)
                    .is_some_and(|e| accepted_symbols.contains(e));
                if file_ok && sym_ok {
                    if total_calls >= max_calls {
                        truncated = true;
                        break;
                    }
                    let mut hit = c.clone();
                    let is_default_export = t["symbol"] != symbol;
                    let is_qualified = !is_default_export
                        && (symbol.contains('.') || symbol.contains("::"));
                    hit["matchKind"] = json!(if is_default_export {
                        "default_export"
                    } else if is_qualified {
                        "qualified"
                    } else {
                        "exact"
                    });
                    if is_qualified {
                        if let Some(ev) = hit.get_mut("evidence").and_then(Value::as_array_mut) {
                            if !ev.iter().any(|v| v.as_str() == Some("qualified-target")) {
                                ev.push(json!("qualified-target"));
                            }
                        }
                    } else if is_default_export {
                        if let Some(ev) = hit.get_mut("evidence").and_then(Value::as_array_mut) {
                            if !ev.iter().any(|v| v.as_str() == Some("default-export")) {
                                ev.push(json!("default-export"));
                            }
                        }
                    }
                    hits.push(hit);
                    total_calls += 1;
                }
            }
            if !hits.is_empty() {
                matched_files.push(json!({
                    "path": rel,
                    "lang": lang.name(),
                    "sha256": file_sha,
                    "calls": hits,
                }));
            }
        }

        Ok(json!({
            "target": {
                "file": target_rel,
                "symbol": symbol,
                "lang": target_lang.name(),
            },
            "targetVersion": self.roots.get(&root_key)
                .and_then(|rc| rc.files.get(&target_rel)).map(|file| &file.sha256),
            "skippedFiles": skipped_files,
            "scannedFiles": scanned,
            "matchedFiles": matched_files.len(),
            "totalCalls": total_calls,
            "truncated": truncated,
            "files": matched_files,
        }))
    }

    fn ensure_single_file_loaded(
        &mut self,
        root_key: &str,
        rel: &str,
        lang: Lang,
    ) -> Result<(), String> {
        let rc = self.roots.get_mut(root_key).expect("root ensured");
        if rc.files.contains_key(rel) {
            return Ok(());
        }
        let abs = rc.root_path.join(rel);
        let (mtime, size, src) = read_file_with_meta(&abs)
            .ok_or_else(|| format!("target file not found or unreadable: {rel}"))?;
        let sha256 = sha256_hex(src.as_bytes());
        let lex = FileLexSummary::from_source(rel, lang.family(), &src);
        rc.resolver.seed_file_text(rel, src);
        rc.known_meta
            .insert(rel.to_string(), DiscoveredMeta { lang, mtime, size });
        rc.files.insert(
            rel.to_string(),
            CachedCodeFile {
                lang,
                mtime,
                size,
                sha256,
                interface_hash: None,
                lex,
                reexport_files: None,
                default_export_local: None,
                verified_qualified: HashMap::new(),
                deep_calls: None,
            },
        );
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    fn sync_scope_files(
        &mut self,
        root_key: &str,
        root: &Path,
        ignore_dirs: &[String],
        target_lang: Lang,
        target_rel: &str,
        rust_crate_root: Option<&str>,
        rust_crate_prefix: Option<&str>,
        all_inv_opt: Option<Vec<(String, u64)>>,
        watch_intact: bool,
        scan_cache: Option<&mut ScanCache>,
    ) -> (bool, usize) {
        let target_family = target_lang.family();
        let fam_slot = family_slot(target_family);

        // Fast path: OS watcher has been continuously active and both inventory & family are loaded!
        let inv_ready = {
            let rc = self.roots.get(root_key).expect("root ensured");
            let scope_inv_ready = if rc.full_inventory_synced {
                true
            } else if let Some(prefix) = rust_crate_prefix {
                rc.synced_prefixes.contains(prefix)
            } else {
                false
            };
            let scope_fam_ready = match fam_slot {
                Some(slot) if rc.loaded_families[slot] => true,
                _ => {
                    target_family == Family::Rust
                        && rust_crate_prefix.is_some_and(|p| rc.loaded_rust_prefixes.contains(p))
                }
            };
            if watch_intact && scope_inv_ready && scope_fam_ready {
                return (false, 0);
            }
            watch_intact && scope_inv_ready
        };

        let mut skipped_files = 0usize;
        let mut walk_truncated = false;
        let mut file_set_changed = false;
        let mut interface_changed = false;
        let mut early_cutoffs_delta = 0u64;

        // Step 1: Discover / reconcile workspace path metadata (`known_meta`) without reading file contents
        if !inv_ready {
            let mut is_full_repo_scope = rust_crate_root.is_none();
            let mut discovered: Vec<(String, Lang, Option<SystemTime>, u64)> = Vec::new();

            if let Some(all_files) = all_inv_opt {
                is_full_repo_scope = true;
                for (rel, sz) in all_files {
                    if sz > MAX_FILE_BYTES {
                        continue;
                    }
                    let Some(lang) =
                        Lang::from_path(Path::new(&rel)).filter(|l| is_supported_lang(*l))
                    else {
                        continue;
                    };
                    discovered.push((rel, lang, None, sz));
                }
            } else {
                let walk_root = rust_crate_root
                    .map(|cr| root.join(cr))
                    .filter(|p| p.is_dir())
                    .unwrap_or_else(|| {
                        is_full_repo_scope = true;
                        root.to_path_buf()
                    });
                let ignored = ignored_set(ignore_dirs);
                let threads = std::thread::available_parallelism()
                    .map(|n| n.get().clamp(1, 8))
                    .unwrap_or(4);
                let mut walker = WalkBuilder::new(&walk_root);
                walker
                    .threads(threads)
                    .hidden(false)
                    .git_ignore(true)
                    .git_global(false)
                    .git_exclude(true)
                    .require_git(false)
                    .follow_links(false);
                let walk_root_owned = walk_root.clone();
                let ignored_for_filter = ignored.clone();
                walker.filter_entry(move |entry| {
                    if entry.path() == walk_root_owned {
                        return true;
                    }
                    if entry.file_type().is_some_and(|ft| ft.is_dir()) {
                        if let Some(name) = entry.file_name().to_str() {
                            if is_ignored_dir(name, &ignored_for_filter)
                                || entry.path().join("pyvenv.cfg").is_file()
                            {
                                return false;
                            }
                        }
                    }
                    true
                });

                let collect_all_inv = is_full_repo_scope && scan_cache.is_some();
                let shared: Mutex<(
                    Vec<(String, Lang, Option<SystemTime>, u64)>,
                    Vec<(String, PathBuf, u64)>,
                    bool,
                    bool,
                )> = Mutex::new((Vec::new(), Vec::new(), false, false));

                walker.build_parallel().run(|| {
                    let shared_ref = &shared;
                    Box::new(move |entry| {
                        let Ok(dent) = entry else {
                            let mut guard = shared_ref.lock().unwrap_or_else(|e| e.into_inner());
                            guard.2 = true;
                            guard.3 = true;
                            return WalkState::Continue;
                        };
                        if !dent.file_type().is_some_and(|ft| ft.is_file()) {
                            return WalkState::Continue;
                        }
                        let path = dent.path();
                        let Ok(meta) = dent.metadata() else {
                            let mut guard = shared_ref.lock().unwrap_or_else(|e| e.into_inner());
                            guard.2 = true;
                            guard.3 = true;
                            return WalkState::Continue;
                        };
                        let rel = to_posix(root, path);
                        if rel.is_empty() {
                            return WalkState::Continue;
                        }
                        let lang_opt =
                            Lang::from_path(path).filter(|l| is_supported_lang(*l));
                        if !collect_all_inv && (meta.len() > MAX_FILE_BYTES || lang_opt.is_none()) {
                            return WalkState::Continue;
                        }
                        let mtime_opt = meta.modified().ok();
                        let sz = meta.len();
                        let mut guard = shared_ref.lock().unwrap_or_else(|e| e.into_inner());
                        if collect_all_inv {
                            if guard.1.len() < MAX_ALL_INVENTORY_FILES {
                                guard.1.push((rel.clone(), path.to_path_buf(), sz));
                            } else {
                                guard.3 = true;
                            }
                        }
                        if sz <= MAX_FILE_BYTES {
                            if let Some(lang) = lang_opt {
                                if guard.0.len() < MAX_CANDIDATE_SCANS * 3 {
                                    guard.0.push((rel, lang, mtime_opt, sz));
                                } else {
                                    guard.2 = true;
                                    if !collect_all_inv {
                                        return WalkState::Quit;
                                    }
                                }
                            }
                        }
                        WalkState::Continue
                    })
                });

                let (mut disc, mut all_for_store, disc_trunc, all_store_truncated) = shared
                    .into_inner()
                    .unwrap_or_else(|e| e.into_inner());
                walk_truncated = disc_trunc;
                disc.sort_unstable_by(|a, b| a.0.cmp(&b.0));
                discovered = disc;

                if let Some(sc) = scan_cache {
                    if is_full_repo_scope {
                        all_for_store.sort_unstable_by(|a, b| a.0.cmp(&b.0));
                        sc.store_all_inventory(root, ignore_dirs, all_for_store, all_store_truncated);
                    } else {
                        sc.arm_unit_watch(root, ignore_dirs);
                    }
                }
            }

            let rc = self.roots.get_mut(root_key).expect("root ensured");
            let had_prior_scope = if is_full_repo_scope {
                rc.full_inventory_synced
            } else if let Some(prefix) = rust_crate_prefix {
                rc.synced_prefixes.contains(prefix)
            } else {
                !rc.known_meta.is_empty()
            };

            let mut seen_rels: HashSet<String> = HashSet::with_capacity(discovered.len());
            for (rel, lang, mtime_opt, sz) in discovered {
                seen_rels.insert(rel.clone());
                let next_mtime = match mtime_opt {
                    Some(mt) => Some(mt),
                    None => rc.known_meta.get(&rel).and_then(|d| d.mtime),
                };
                if rc
                    .known_meta
                    .insert(
                        rel,
                        DiscoveredMeta {
                            lang,
                            mtime: next_mtime,
                            size: sz,
                        },
                    )
                    .is_none()
                    && had_prior_scope
                {
                    file_set_changed = true;
                }
            }

            let stale: Vec<String> = rc
                .known_meta
                .keys()
                .filter(|rel| {
                    let in_scope = if is_full_repo_scope {
                        true
                    } else if let Some(prefix) = rust_crate_prefix {
                        rel.starts_with(prefix)
                    } else {
                        true
                    };
                    in_scope && !seen_rels.contains(*rel)
                })
                .cloned()
                .collect();
            for rel in stale {
                rc.known_meta.remove(&rel);
                rc.files.remove(&rel);
                rc.resolver.invalidate_file(&rel);
                rc.resolver.take_observed_interface(&rel);
                rc.evict_unit_snapshots_for_file(&rel);
                file_set_changed = true;
            }

            if walk_truncated {
                rc.full_inventory_synced = false;
                rc.synced_prefixes.clear();
            } else if is_full_repo_scope {
                rc.full_inventory_synced = true;
            } else if let Some(prefix) = rust_crate_prefix {
                rc.synced_prefixes.insert(prefix.to_string());
            }
        }

        // Step 2: Load or refresh ONLY files belonging to `target_family` (and `rust_crate_prefix` if any)
        let mut to_load: Vec<(
            String,
            Lang,
            Option<SystemTime>,
            u64,
            Option<[u8; 32]>,
        )> = Vec::new();
        {
            let rc = self.roots.get_mut(root_key).expect("root ensured");
            for (rel, dm) in &rc.known_meta {
                if !same_code_unit_family(target_lang, dm.lang) {
                    continue;
                }
                if let Some(prefix) = rust_crate_prefix {
                    if !rel.starts_with(prefix) && rel != target_rel {
                        continue;
                    }
                }
                match rc.files.get(rel) {
                    Some(old) => {
                        let unchanged = match dm.mtime {
                            Some(mt) => old.size == dm.size && old.mtime == Some(mt),
                            None => watch_intact && old.size == dm.size,
                        };
                        if !unchanged {
                            let prev_obs = old
                                .interface_hash
                                .or_else(|| rc.resolver.take_observed_interface(rel));
                            to_load.push((rel.clone(), dm.lang, dm.mtime, dm.size, prev_obs));
                        }
                    }
                    None => {
                        let prev_obs = rc.resolver.take_observed_interface(rel);
                        to_load.push((rel.clone(), dm.lang, dm.mtime, dm.size, prev_obs));
                    }
                }
            }
        }

        if !to_load.is_empty() {
            let expected = to_load.len();
            let seed_text = to_load.len() <= 16;
            let loaded: Vec<LoadedFile> = to_load
                .into_par_iter()
                .map_init(Parser::new, |tp, (rel, lang, known_mtime, known_sz, prev_iface)| {
                    let abs = root.join(&rel);
                    let (mtime, size, src) = if known_mtime.is_some() {
                        // Reuse WalkBuilder metadata directly — zero redundant NTFS stat!
                        let bytes = fs::read(&abs).ok()?;
                        if bytes.len() as u64 > MAX_FILE_BYTES || bytes.contains(&0) {
                            return None;
                        }
                        let actual_sz = bytes.len() as u64;
                        let s = String::from_utf8(bytes).ok()?;
                        (known_mtime, actual_sz.max(known_sz).min(actual_sz), s)
                    } else {
                        read_file_with_meta(&abs)?
                    };
                    let sha256 = sha256_hex(src.as_bytes());
                    let lex = FileLexSummary::from_source(&rel, lang.family(), &src);
                    // Only run Tree-sitter interface hashing if an earlier cross-file cache actually
                    // observed this module's exports! Cold startup runs 0 Tree-sitter parses here.
                    let new_iface = prev_iface.map(|_| compute_interface_hash(tp, lang, &src));
                    let src_seed = seed_text.then_some(src);
                    Some(LoadedFile {
                        rel,
                        lang,
                        mtime,
                        size,
                        sha256,
                        src_seed,
                        new_iface,
                        prev_iface,
                        lex,
                    })
                })
                .flatten()
                .collect();
            skipped_files = expected - loaded.len();

            let rc = self.roots.get_mut(root_key).expect("root ensured");
            for item in loaded {
                if let Some(dm) = rc.known_meta.get_mut(&item.rel) {
                    if item.mtime.is_some() {
                        dm.mtime = item.mtime;
                    }
                    dm.size = item.size;
                }
                let mut evict_snaps = false;
                if let Some(old) = rc.files.get_mut(&item.rel) {
                    rc.resolver.invalidate_file(&item.rel);
                    if let Some(txt) = item.src_seed {
                        rc.resolver.seed_file_text(&item.rel, txt);
                    }
                    if old.sha256 == item.sha256 {
                        old.mtime = item.mtime;
                        old.size = item.size;
                        if let Some(nh) = item.new_iface {
                            old.interface_hash = Some(nh);
                            rc.resolver.record_observed_interface(&item.rel, nh);
                        }
                        continue;
                    }
                    evict_snaps = true;
                    let iface_same = match (item.prev_iface, item.new_iface) {
                        (Some(prev_h), Some(new_h)) => {
                            rc.resolver.record_observed_interface(&item.rel, new_h);
                            prev_h == new_h
                        }
                        _ => true,
                    };
                    old.lang = item.lang;
                    old.mtime = item.mtime;
                    old.size = item.size;
                    old.sha256 = item.sha256;
                    old.interface_hash = item.new_iface;
                    old.lex = item.lex;
                    old.reexport_files = None;
                    old.default_export_local = None;
                    old.verified_qualified.clear();
                    old.deep_calls = None;
                    if iface_same {
                        early_cutoffs_delta += 1;
                    } else {
                        interface_changed = true;
                    }
                } else {
                    if let Some(txt) = item.src_seed {
                        rc.resolver.seed_file_text(&item.rel, txt);
                    }
                    if let (Some(prev_h), Some(new_h)) = (item.prev_iface, item.new_iface) {
                        rc.resolver.record_observed_interface(&item.rel, new_h);
                        if prev_h != new_h {
                            interface_changed = true;
                        } else {
                            early_cutoffs_delta += 1;
                        }
                    }
                    rc.files.insert(
                        item.rel.clone(),
                        CachedCodeFile {
                            lang: item.lang,
                            mtime: item.mtime,
                            size: item.size,
                            sha256: item.sha256,
                            interface_hash: item.new_iface,
                            lex: item.lex,
                            reexport_files: None,
                            default_export_local: None,
                            verified_qualified: HashMap::new(),
                            deep_calls: None,
                        },
                    );
                }
                if evict_snaps {
                    rc.evict_unit_snapshots_for_file(&item.rel);
                }
            }
        }

        {
            let rc = self.roots.get_mut(root_key).expect("root ensured");
            if rust_crate_root.is_none() {
                if let Some(slot) = fam_slot {
                    rc.loaded_families[slot] = skipped_files == 0 && !walk_truncated;
                }
            } else if let Some(prefix) = rust_crate_prefix {
                if skipped_files == 0 && !walk_truncated {
                    rc.loaded_rust_prefixes.insert(prefix.to_string());
                } else {
                    rc.loaded_rust_prefixes.remove(prefix);
                }
            }

            if file_set_changed {
                rc.file_set_epoch += 1;
                rc.interface_epoch += 1;
                rc.resolver.clear_resolutions(true);
                self.interface_invalidations += 1;
            } else if interface_changed {
                rc.interface_epoch += 1;
                rc.resolver.clear_resolutions(false);
                self.interface_invalidations += 1;
            }
        }
        self.early_cutoffs += early_cutoffs_delta;
        (walk_truncated, skipped_files)
    }
}
