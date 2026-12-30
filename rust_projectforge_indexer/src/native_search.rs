//! 原生 L2 文件清单（listFiles）与文本搜索（searchText）。
//!
//! - 复用 `ignore::WalkBuilder` 并行遍历与 `Cache::trigram_candidates` 倒排预筛，打破 JS 侧 5,000 文件硬顶；
//! - 纯字面量与简单 `a|b` 竖线分支在 Rust 侧 `rayon` 并行逐行扫描；
//! - 含正则元字符的 `isRegex=true` 查询返回 `fallbackRegex: true` 与 Trigram 收窄后的候选集，交由 JS 原生 RegExp 保证 100% 语义等价。

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

use ignore::{WalkBuilder, WalkState};
use rayon::prelude::*;
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::scan::{ignored_set, is_ignored_dir, to_posix, Cache};

pub const DEFAULT_MAX_FILES: usize = 50_000;
pub const DEFAULT_MAX_RESULTS: usize = 100;
pub const DEFAULT_MAX_FILE_BYTES: u64 = 1_048_576;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListedFile {
    pub path: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListFilesResult {
    pub files: Vec<ListedFile>,
    pub total_files: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone)]
pub struct SearchTextRequest {
    pub root: PathBuf,
    pub query: String,
    pub glob: Vec<String>,
    pub ignore_dirs: Vec<String>,
    pub is_regex: bool,
    pub case_sensitive: bool,
    pub context_lines: usize,
    pub max_results: usize,
    pub max_files: usize,
    pub max_file_bytes: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub path: String,
    pub line: usize,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub before: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum SearchTextResult {
    Native {
        hits: Vec<SearchHit>,
        #[serde(rename = "totalFiles")]
        total_files: usize,
        #[serde(rename = "scannedFiles")]
        scanned_files: usize,
        #[serde(rename = "candidateFiles")]
        candidate_files: usize,
        truncated: bool,
        #[serde(rename = "filesTruncated")]
        files_truncated: bool,
        #[serde(rename = "fallbackRegex")]
        fallback_regex: bool,
        #[serde(rename = "skippedLargeFiles")]
        skipped_large_files: usize,
        #[serde(rename = "skippedLargeSamples")]
        skipped_large_samples: Vec<ListedFile>,
        #[serde(rename = "skippedBinaryFiles")]
        skipped_binary_files: usize,
    },
    FallbackRegex {
        #[serde(rename = "fallbackRegex")]
        fallback_regex: bool,
        #[serde(rename = "candidateFiles")]
        candidate_files: Vec<String>,
        #[serde(rename = "totalFiles")]
        total_files: usize,
        truncated: bool,
    },
}

/// 拆分并规范化 glob 列表（支持逗号分隔与数组混合）。
pub(crate) fn normalize_globs(raw: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for item in raw {
        // 注意：花括号 `{a,b}` 内部逗号不拆分
        let mut depth = 0usize;
        let mut start = 0usize;
        for (idx, ch) in item.char_indices() {
            match ch {
                '{' => depth += 1,
                '}' => depth = depth.saturating_sub(1),
                ',' if depth == 0 => {
                    let part = item[start..idx].trim();
                    if !part.is_empty() {
                        out.push(part.to_string());
                    }
                    start = idx + 1;
                }
                _ => {}
            }
        }
        let tail = item[start..].trim();
        if !tail.is_empty() {
            out.push(tail.to_string());
        }
    }
    out
}

/// 展开单层或多层 `{a,b}` 花括号模式（带数量上限防组合爆炸）。
fn expand_braces(pattern: &str, max_out: usize) -> Vec<String> {
    let mut queue = vec![pattern.to_string()];
    let mut out = Vec::new();
    while let Some(cur) = queue.pop() {
        if out.len() >= max_out {
            break;
        }
        let mut open = None;
        let mut close = None;
        let mut depth = 0usize;
        let mut splits = Vec::new();
        for (i, ch) in cur.char_indices() {
            match ch {
                '{' => {
                    if depth == 0 {
                        open = Some(i);
                    }
                    depth += 1;
                }
                ',' if depth == 1 => {
                    splits.push(i);
                }
                '}' => {
                    if depth > 0 {
                        depth -= 1;
                        if depth == 0 && open.is_some() {
                            close = Some(i);
                            break;
                        }
                    }
                }
                _ => {}
            }
        }
        if let (Some(o), Some(c)) = (open, close) {
            let prefix = &cur[..o];
            let suffix = &cur[c + 1..];
            let mut prev = o + 1;
            let mut parts = Vec::new();
            for s in splits {
                parts.push(&cur[prev..s]);
                prev = s + 1;
            }
            parts.push(&cur[prev..c]);
            for p in parts.into_iter().rev() {
                if queue.len() + out.len() < max_out {
                    queue.push(format!("{prefix}{p}{suffix}"));
                }
            }
        } else {
            out.push(cur);
        }
    }
    if out.is_empty() {
        out.push(pattern.to_string());
    }
    out
}

/// 无回溯动态规划通配符匹配，支持 `*`（不跨 `/`）、`**`（跨 `/`）与 `?`。
fn glob_match_single(pattern: &str, text: &str) -> bool {
    let pat: Vec<char> = pattern.chars().collect();
    let txt: Vec<char> = text.chars().collect();
    let m = pat.len();
    let n = txt.len();
    let mut dp = vec![vec![false; n + 1]; m + 1];
    dp[0][0] = true;

    let mut i = 0usize;
    while i < m {
        let is_double_star = pat[i] == '*' && i + 1 < m && pat[i + 1] == '*';
        if is_double_star {
            // `**/` 可匹配零个或多个目录段
            let with_slash = i + 2 < m && pat[i + 2] == '/';
            let next_i = if with_slash { i + 3 } else { i + 2 };
            for j in 0..=n {
                if dp[i][j] {
                    dp[next_i][j] = true;
                    if !with_slash {
                        for k in j..=n {
                            dp[next_i][k] = true;
                        }
                    } else {
                        // 消耗任意长度直至下一个 `/` 之后
                        for k in j..n {
                            if txt[k] == '/' {
                                dp[next_i][k + 1] = true;
                            }
                        }
                    }
                }
            }
            // 若 `**/` 处于末尾且前序已匹配
            i = next_i;
            continue;
        }
        let pc = pat[i];
        if pc == '*' {
            for j in 0..=n {
                if dp[i][j] {
                    dp[i + 1][j] = true;
                    for k in j..n {
                        if txt[k] == '/' {
                            break;
                        }
                        dp[i + 1][k + 1] = true;
                    }
                }
            }
        } else if pc == '?' {
            for j in 0..n {
                if dp[i][j] && txt[j] != '/' {
                    dp[i + 1][j + 1] = true;
                }
            }
        } else {
            for j in 0..n {
                if dp[i][j] && txt[j] == pc {
                    dp[i + 1][j + 1] = true;
                }
            }
        }
        i += 1;
    }
    dp[m][n]
}

fn match_one_glob_entry(raw_pat: &str, rel: &str) -> bool {
    let anchored = raw_pat.starts_with('/');
    let pat = raw_pat.trim_start_matches('/');
    let target = if !anchored && !pat.contains('/') {
        rel.rsplit('/').next().unwrap_or(rel)
    } else {
        rel
    };
    if !pat.contains('{') {
        if !pat.contains(['*', '?']) {
            return target == pat;
        }
        return glob_match_single(pat, target);
    }
    for expanded in expand_braces(pat, 64) {
        if glob_match_single(&expanded, target) {
            return true;
        }
    }
    false
}

/// 与 JS `matchesGlob` 语义一致的 glob 过滤器（支持 `!` 否定与多模式并集）。
pub(crate) fn matches_glob_list(globs: &[String], rel: &str) -> bool {
    matches_normalized(&normalize_globs(globs), rel)
}

// Only a single positive, root-relative pattern can narrow the inventory here.
// A bare name matches any basename, and negatives can only remove paths.
fn inventory_prefix(entries: &[String]) -> (&str, bool) {
    let mut positive = entries.iter().filter(|g| !g.starts_with('!'));
    let Some(raw) = positive.next() else { return ("", false) };
    if positive.next().is_some() || !raw.contains('/') {
        return ("", false);
    }
    let pat = raw.trim_start_matches('/');
    match pat.find(['*', '?', '{']) {
        Some(i) => (&pat[..i], false),
        None => (pat, true),
    }
}

fn matches_normalized(entries: &[String], rel: &str) -> bool {
    if entries.is_empty() {
        return true;
    }
    let mut has_positive = false;
    let mut positive_hit = false;
    for entry in entries {
        if let Some(neg) = entry.strip_prefix('!') {
            if !neg.is_empty() && match_one_glob_entry(neg, rel) {
                return false;
            }
        } else {
            has_positive = true;
            if !positive_hit && match_one_glob_entry(entry, rel) {
                positive_hit = true;
            }
        }
    }
    !has_positive || positive_hit
}

fn compute_file_sha256(path: &Path) -> Option<(String,u64)> {
    if !fs::symlink_metadata(path).ok()?.is_file() { return None; }
    let mut file = fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() { return None; }
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    let mut left = meta.len();
    while left > 0 {
        let len = left.min(buf.len() as u64) as usize;
        file.read_exact(&mut buf[..len]).ok()?;
        hasher.update(&buf[..len]);
        left -= len as u64;
    }
    let after = fs::symlink_metadata(path).ok()?;
    if !after.is_file() || meta.len() != after.len() || meta.modified().ok() != after.modified().ok() {
        return None;
    }
    Some((format!("{:x}",hasher.finalize()),meta.len()))
}

fn attach_hashes(root: &Path, files: &mut [ListedFile]) {
    let Ok(base) = root.canonicalize() else { return };
    files.par_iter_mut().for_each(|entry| {
        // A cached inventory may predate a directory becoming a junction.
        let relative = Path::new(&entry.path);
        if !relative.components().all(|c| matches!(c, std::path::Component::Normal(_))) { return; }
        let abs = base.join(relative);
        if !abs.starts_with(&base) || !abs.canonicalize().is_ok_and(|p| p == abs) { return; }
        if let Some((hash,size)) = compute_file_sha256(&abs) {
            entry.sha256 = Some(hash);
            entry.size = size;
        }
    });
}

/// 原生并行文件清单，打破 JS 侧 5,000 文件上限，返回按 POSIX 相对路径字典序排列的结果。
pub fn list_files_native(
    cache: &mut Cache,
    root: &Path,
    globs: &[String],
    ignore_dirs: &[String],
    max_files: usize,
) -> Result<ListFilesResult, String> {
    list_files_native_with_hash(cache, root, globs, ignore_dirs, max_files, false)
}

/// 原生并行文件清单，支持可选并行流式计算每文件的 SHA-256（`include_hash=true`）。
pub fn list_files_native_with_hash(
    cache: &mut Cache,
    root: &Path,
    globs: &[String],
    ignore_dirs: &[String],
    max_files: usize,
    include_hash: bool,
) -> Result<ListFilesResult, String> {
    if !root.is_dir() {
        return Err(format!("目录不存在：{}", root.display()));
    }
    let limit = max_files.max(1);
    let norm_globs = normalize_globs(globs);

    if let Some(cached_all) = cache.try_get_all_inventory(root, ignore_dirs) {
        let mut files = Vec::new();
        let mut is_truncated = false;
        use std::ops::Bound::{Included, Unbounded};
        let (prefix, exact) = inventory_prefix(&norm_globs);
        let end = if exact { Included(prefix) } else { Unbounded };
        for (rel, (_, size)) in cached_all.range::<str, _>((Included(prefix), end)) {
            if !rel.starts_with(prefix) {
                break;
            }
            if !matches_normalized(&norm_globs, rel) {
                continue;
            }
            if files.len() >= limit {
                is_truncated = true;
                break;
            }
            files.push(ListedFile { path: rel.clone(), size: *size, sha256: None });
        }
        if include_hash {
            attach_hashes(root, &mut files);
        }
        let total_files = files.len();
        return Ok(ListFilesResult {
            files,
            total_files,
            truncated: is_truncated,
        });
    }

    let ignored = ignored_set(ignore_dirs);
    let can_populate_inventory = norm_globs.is_empty();
    let walk_cap = if can_populate_inventory {
        limit.max(crate::scan::MAX_ALL_INVENTORY_FILES)
    } else {
        limit
    };

    let mut builder = WalkBuilder::new(root);
    let threads = std::thread::available_parallelism()
        .map(|n| n.get().clamp(1, 8))
        .unwrap_or(4);
    builder
        .threads(threads)
        .hidden(false)
        .git_ignore(true)
        .git_global(false)
        .git_exclude(true)
        .require_git(false)
        .follow_links(false)
        .filter_entry(move |e| {
            if !(e.file_type().is_some_and(|t| t.is_dir()) && e.depth() > 0) {
                return true;
            }
            !(is_ignored_dir(&e.file_name().to_string_lossy(), &ignored)
                || e.path().join("pyvenv.cfg").is_file())
        });

    let shared: Mutex<Vec<(String, PathBuf, u64)>> = Mutex::new(Vec::new());
    let matched = AtomicUsize::new(0);
    let walk_truncated = AtomicBool::new(false);
    let shared_ref = &shared;
    let matched_ref = &matched;
    let truncated_ref = &walk_truncated;
    let globs_ref = &norm_globs;

    struct ThreadAcc<'a> {
        shared: &'a Mutex<Vec<(String, PathBuf, u64)>>,
        out: Vec<(String, PathBuf, u64)>,
    }
    impl Drop for ThreadAcc<'_> {
        fn drop(&mut self) {
            if !self.out.is_empty() {
                let mut guard = self.shared.lock().unwrap_or_else(|e| e.into_inner());
                guard.append(&mut self.out);
            }
        }
    }

    builder.build_parallel().run(|| {
        let mut acc = ThreadAcc { shared: shared_ref, out: Vec::new() };
        Box::new(move |entry| {
            let Ok(entry) = entry else {
                truncated_ref.store(true, Ordering::Relaxed);
                return WalkState::Continue;
            };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                return WalkState::Continue;
            }
            let rel = to_posix(root, entry.path());
            if !matches_normalized(globs_ref, &rel) {
                return WalkState::Continue;
            }
            if matched_ref.fetch_add(1, Ordering::Relaxed) >= walk_cap {
                truncated_ref.store(true, Ordering::Relaxed);
                return WalkState::Quit;
            }
            let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
            acc.out.push((rel, entry.into_path(), size));
            WalkState::Continue
        })
    });

    let mut entries = shared.into_inner().unwrap_or_else(|e| e.into_inner());
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let mut inv_truncated = walk_truncated.load(Ordering::Relaxed);
    if entries.len() > walk_cap {
        entries.truncate(walk_cap);
        inv_truncated = true;
    }

    let mut is_truncated = inv_truncated;
    let mut files: Vec<ListedFile> = Vec::with_capacity(entries.len().min(limit));
    for (rel, _, size) in &entries {
        if files.len() >= limit {
            is_truncated = true;
            break;
        }
        files.push(ListedFile {
            path: rel.clone(),
            size: *size,
            sha256: None,
        });
    }

    if can_populate_inventory {
        cache.store_all_inventory(root, ignore_dirs, entries, inv_truncated);
    }

    if include_hash {
        attach_hashes(root, &mut files);
    }

    let total_files = files.len();
    Ok(ListFilesResult {
        files,
        total_files,
        truncated: is_truncated,
    })
}

fn is_regex_meta(ch: char) -> bool {
    matches!(ch, '\\' | '^' | '$' | '.' | '*' | '+' | '?' | '(' | ')' | '[' | ']' | '{' | '}')
}

/// 判断 `isRegex=true` 的查询是否包含复杂正则元字符（除纯字面量及简单非空 `a|b` 分支外）。
fn needs_regex_fallback(query: &str) -> bool {
    if query.is_empty() {
        return false;
    }
    if query.chars().any(is_regex_meta) {
        return true;
    }
    // 检查 `a|b` 中是否存在空分支（如 `|foo`、`foo|`、`a||b`），有则交由原生 RegExp
    if query.contains('|') && query.split('|').any(|seg| seg.is_empty()) {
        return true;
    }
    false
}

/// 从单个正则分支提取最长的必现纯字面量锚（保守跳过量词 `?`/`*`/`{0,`、字符类、括号组与转义）。
fn extract_single_branch_anchor(branch: &str) -> Option<String> {
    let chars: Vec<char> = branch.chars().collect();
    let mut best = String::new();
    let mut cur = String::new();
    let mut i = 0usize;
    let mut bracket_depth = 0usize;
    let mut paren_depth = 0usize;

    while i < chars.len() {
        let c = chars[i];
        if c == '\\' {
            // 转义序列：结束当前纯字面量段并跳过转义目标
            if cur.len() > best.len() {
                best = cur.clone();
            }
            cur.clear();
            i += 2;
            continue;
        }
        if bracket_depth > 0 {
            if c == ']' {
                bracket_depth -= 1;
            }
            i += 1;
            continue;
        }
        if c == '[' {
            if cur.len() > best.len() {
                best = cur.clone();
            }
            cur.clear();
            bracket_depth += 1;
            i += 1;
            continue;
        }
        if c == '(' {
            if cur.len() > best.len() {
                best = cur.clone();
            }
            cur.clear();
            paren_depth += 1;
            i += 1;
            continue;
        }
        if c == ')' {
            paren_depth = paren_depth.saturating_sub(1);
            i += 1;
            continue;
        }
        if paren_depth > 0 {
            i += 1;
            continue;
        }
        if matches!(c, '^' | '$' | '.' | '*' | '+' | '?' | '{' | '}') {
            // 若量词可匹配 0 次（? / * / {0,...}），撤回前一个刚推入的字符
            if matches!(c, '?' | '*') || (c == '{' && chars.get(i + 1) == Some(&'0')) {
                cur.pop();
            }
            if cur.len() > best.len() {
                best = cur.clone();
            }
            cur.clear();
            if c == '{' {
                while i < chars.len() && chars[i] != '}' {
                    i += 1;
                }
            }
            i += 1;
            continue;
        }
        cur.push(c);
        i += 1;
    }
    if cur.len() > best.len() {
        best = cur;
    }
    (best.len() >= 3).then_some(best)
}

/// 按顶层 `|` 拆分正则分支，若所有分支均有 ≥3 字节的必现字面量锚则返回锚列表。
fn extract_regex_anchors(pattern: &str) -> Option<Vec<String>> {
    let mut branches = Vec::new();
    let mut start = 0usize;
    let mut paren = 0usize;
    let mut bracket = 0usize;
    let mut escaped = false;
    for (idx, ch) in pattern.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' => escaped = true,
            '[' if bracket == 0 => bracket = 1,
            ']' if bracket > 0 => bracket = 0,
            '(' if bracket == 0 => paren += 1,
            ')' if bracket == 0 => paren = paren.saturating_sub(1),
            '|' if bracket == 0 && paren == 0 => {
                branches.push(&pattern[start..idx]);
                start = idx + 1;
            }
            _ => {}
        }
    }
    branches.push(&pattern[start..]);

    let mut anchors = Vec::with_capacity(branches.len());
    for b in branches {
        anchors.push(extract_single_branch_anchor(b)?);
    }
    Some(anchors)
}

/// 利用 Cache 的 Trigram 倒排索引收窄候选集；对未入库或刚失效的文件无条件放行，杜绝假阴性。
fn apply_trigram_filter(
    cache: &Cache,
    root: &Path,
    files: Vec<ListedFile>,
    needles: &[&str],
) -> Vec<ListedFile> {
    if needles.is_empty() || needles.iter().any(|n| n.len() < 3) {
        return files;
    }
    let mut union: Option<HashSet<String>> = None;
    for needle in needles {
        let Some(cands) = cache.trigram_candidates(root, needle) else {
            return files;
        };
        let set = union.get_or_insert_with(HashSet::new);
        set.extend(cands);
    }
    let Some(cand_set) = union else {
        return files;
    };
    files
        .into_iter()
        .filter(|f| cand_set.contains(&f.path) || !cache.has_trigram_indexed(root, &f.path))
        .collect()
}

fn is_binary_bytes(bytes: &[u8]) -> bool {
    let probe = &bytes[..bytes.len().min(8192)];
    probe.contains(&0)
}

/// 原生并行文本检索。
pub fn search_text_native(cache: &mut Cache, req: &SearchTextRequest) -> Result<SearchTextResult, String> {
    if req.query.is_empty() {
        return Err("searchText 需要非空 query".to_string());
    }
    if !req.root.is_dir() {
        return Err(format!("目录不存在：{}", req.root.display()));
    }
    cache.ensure_hydrated_root(&req.root);
    let listed = list_files_native(cache, &req.root, &req.glob, &req.ignore_dirs, req.max_files)?;
    let total_files = listed.total_files;

    // 含复杂正则元字符时回退 JS 原生 RegExp，并在可安全提取字面量锚时通过 Trigram 收窄候选集
    if req.is_regex && needs_regex_fallback(&req.query) {
        let candidates = if let Some(anchors) = extract_regex_anchors(&req.query) {
            let refs: Vec<&str> = anchors.iter().map(String::as_str).collect();
            apply_trigram_filter(cache, &req.root, listed.files, &refs)
        } else {
            listed.files
        };
        let candidate_files = candidates.into_iter().map(|f| f.path).collect();
        return Ok(SearchTextResult::FallbackRegex {
            fallback_regex: true,
            candidate_files,
            total_files,
            truncated: listed.truncated,
        });
    }

    let raw_needles: Vec<&str> = if req.is_regex && req.query.contains('|') {
        req.query.split('|').collect()
    } else {
        vec![req.query.as_str()]
    };
    let candidates = apply_trigram_filter(cache, &req.root, listed.files, &raw_needles);
    let candidate_files = candidates.len();
    let tagged_candidates: Vec<(ListedFile, bool)> = candidates
        .into_iter()
        .map(|f| {
            let need_tri = !cache.has_trigram_indexed(&req.root, &f.path);
            (f, need_tri)
        })
        .collect();

    let match_needles: Vec<String> = if req.case_sensitive {
        raw_needles.iter().map(|s| (*s).to_string()).collect()
    } else {
        raw_needles.iter().map(|s| s.to_lowercase()).collect()
    };
    let case_sensitive = req.case_sensitive;
    let context_lines = req.context_lines;
    let max_file_bytes = req.max_file_bytes;
    let root_ref = &req.root;
    let scanned_counter = AtomicUsize::new(0);
    let skipped_large_counter = AtomicUsize::new(0);
    let skipped_binary_counter = AtomicUsize::new(0);
    let skipped_large_samples: Mutex<Vec<ListedFile>> = Mutex::new(Vec::new());

    // Both inventory paths are sorted; trigram filtering preserves their order.
    // Keep at most K hits across all workers, independent of completion order.
    let limit = req.max_results.max(1);
    let top = Mutex::new(BTreeMap::<(usize, usize), SearchHit>::new());
    let overflow = AtomicBool::new(false);
    let new_trigrams: Vec<_> = tagged_candidates
        .par_iter()
        .enumerate()
        .filter_map(|(file_idx, (file, need_tri))| {
            if file.size > max_file_bytes {
                skipped_large_counter.fetch_add(1, Ordering::Relaxed);
                if let Ok(mut guard) = skipped_large_samples.lock() {
                    if guard.len() < 16 {
                        guard.push(ListedFile { path: file.path.clone(), size: file.size, sha256: None });
                    }
                }
                return None;
            }
            let mut abs = root_ref.clone();
            for seg in file.path.split('/') {
                if !seg.is_empty() {
                    abs.push(seg);
                }
            }
            let bytes = fs::read(&abs).ok()?;
            if bytes.len() as u64 > max_file_bytes {
                skipped_large_counter.fetch_add(1, Ordering::Relaxed);
                if let Ok(mut guard) = skipped_large_samples.lock() {
                    if guard.len() < 16 {
                        guard.push(ListedFile { path: file.path.clone(), size: bytes.len() as u64, sha256: None });
                    }
                }
                return None;
            }
            if is_binary_bytes(&bytes) {
                skipped_binary_counter.fetch_add(1, Ordering::Relaxed);
                return None;
            }
            scanned_counter.fetch_add(1, Ordering::Relaxed);
            let text = String::from_utf8_lossy(&bytes);
            let tri_entry = if *need_tri {
                Some((file.path.clone(), crate::persist_index::extract_trigrams(&text)))
            } else {
                None
            };
            let lines: Vec<&str> = text
                .split('\n')
                .map(|l| l.strip_suffix('\r').unwrap_or(l))
                .collect();


            for (idx, line_str) in lines.iter().enumerate() {
                let matched = if case_sensitive {
                    match_needles.iter().any(|n| line_str.contains(n.as_str()))
                } else {
                    let lower = line_str.to_lowercase();
                    match_needles.iter().any(|n| lower.contains(n.as_str()))
                };
                if matched {
                    let key = (file_idx, idx);
                    let mut hits = top.lock().unwrap_or_else(|e| e.into_inner());
                    if hits.len() == limit {
                        overflow.store(true, Ordering::Relaxed);
                        // The cutoff can only move earlier. Later lines cannot qualify either.
                        if hits.last_key_value().is_some_and(|(last, _)| *last < key) {
                            break;
                        }
                        hits.pop_last();
                    }
                    let (before, after) = if context_lines > 0 {
                        let b_start = idx.saturating_sub(context_lines);
                        let a_end = (idx + 1).saturating_add(context_lines).min(lines.len());
                        (
                            Some(lines[b_start..idx].iter().map(|s| (*s).to_string()).collect()),
                            Some(lines[idx + 1..a_end].iter().map(|s| (*s).to_string()).collect()),
                        )
                    } else {
                        (None, None)
                    };
                    hits.insert(key, SearchHit {
                        path: file.path.clone(),
                        line: idx + 1,
                        text: (*line_str).to_string(),
                        before,
                        after,
                    });
                }
            }
            tri_entry
        })
        .collect();
    if !new_trigrams.is_empty() {
        cache.record_mem_trigrams(&req.root, &new_trigrams);
    }
    let all_hits = top.into_inner().unwrap_or_else(|e| e.into_inner()).into_values().collect();
    let is_truncated = listed.truncated || overflow.load(Ordering::Relaxed);

    let mut large_samples = skipped_large_samples.into_inner().unwrap_or_default();
    large_samples.sort_by(|a, b| a.path.cmp(&b.path));
    large_samples.truncate(3);

    Ok(SearchTextResult::Native {
        hits: all_hits,
        total_files,
        scanned_files: scanned_counter.load(Ordering::Relaxed),
        candidate_files,
        truncated: is_truncated,
        files_truncated: listed.truncated,
        fallback_regex: false,
        skipped_large_files: skipped_large_counter.load(Ordering::Relaxed),
        skipped_large_samples: large_samples,
        skipped_binary_files: skipped_binary_counter.load(Ordering::Relaxed),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scan::Query;

    #[test]
    fn inventory_ranges_preserve_full_filter_order_and_limits() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut cache = Cache::default();
        for p in ["a.js", "a.js.more", "src/a.js", "src/sub/鲸.ts", "src/b.js", "源/鲸.js"] {
            let path = root.join(p);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, p).unwrap();
        }
        let all = list_files_native(&mut cache, root, &[], &[], 50).unwrap();
        assert_eq!(all.files.len(), 6);
        for glob in ["a.js", "/a.js", "src/**/?.{js,ts},!src/b.js", "!src/*", "源/鲸*",
                     "src/*.js,源/*", "{src,源}/**/*", "src/x", "src/sub/鲸.ts", "*.js"] {
            let patterns = [glob.to_owned()];
            let expected: Vec<_> = all.files.iter().filter(|f| matches_glob_list(&patterns, &f.path))
                .map(|f| (&f.path, f.size)).collect();
            for limit in [1, 2, 6] {
                let got = list_files_native(&mut cache, root, &patterns, &[], limit).unwrap();
                assert_eq!(got.truncated, expected.len() > limit, "{glob}");
                assert_eq!(got.files.iter().map(|f| (&f.path, f.size)).collect::<Vec<_>>(),
                           expected[..expected.len().min(limit)], "{glob}");
            }
        }
    }

    #[test]
    fn glob_matching_supports_braces_negation_and_doublestar() {
        assert!(matches_glob_list(&["src/**/*.{js,ts}".into()], "src/a.js"));
        assert!(matches_glob_list(&["src/**/*.{js,ts}".into()], "src/deep/b.ts"));
        assert!(!matches_glob_list(&["src/**/*.{js,ts}".into()], "src/deep/b.py"));
        assert!(!matches_glob_list(
            &["src/**/*.js".into(), "!src/ignore/**".into()],
            "src/ignore/a.js"
        ));
        assert!(matches_glob_list(&["*.rs".into()], "src/main.rs"));
        assert!(!matches_glob_list(&["/*.rs".into()], "src/main.rs"));
    }

    #[test]
    fn bounded_hits_keep_order_context_and_scan_evidence() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        for name in ["鲸.txt", "Z.txt", "b.txt", "a.txt"] {
            fs::write(root.join(name), "start\r\nAA\r\nax\r\nend\r\n").unwrap();
        }
        fs::write(root.join("z.bin"), [0, 1]).unwrap();
        fs::write(root.join("zz.txt"), [b'a'; 65]).unwrap();
        let mut cache = Cache::default();
        for max_results in [8, 1, 5, 7, 9, 0] {
            let req = SearchTextRequest {
                root: root.to_owned(), query: "aa|ax".into(), glob: vec![], ignore_dirs: vec![],
                is_regex: true, case_sensitive: false, context_lines: 1, max_results,
                max_files: 50, max_file_bytes: 64,
            };
            let SearchTextResult::Native { hits, truncated, scanned_files, skipped_binary_files,
                skipped_large_files, candidate_files, .. } = search_text_native(&mut cache, &req).unwrap()
                else { panic!("expected native result") };
            assert_eq!((scanned_files, skipped_binary_files, skipped_large_files, candidate_files), (4, 1, 1, 6));
            assert_eq!(truncated, max_results < 8);
            assert_eq!(hits.len(), max_results.clamp(1, 8));
            for (i, hit) in hits.iter().enumerate() {
                assert_eq!(hit.path, ["Z.txt", "a.txt", "b.txt", "鲸.txt"][i / 2]);
                assert_eq!(hit.line, 2 + i % 2);
                assert_eq!(hit.text, ["AA", "ax"][i % 2]);
                assert_eq!(hit.before.as_ref().unwrap()[0], ["start", "AA"][i % 2]);
                assert_eq!(hit.after.as_ref().unwrap()[0], ["ax", "end"][i % 2]);
            }
        }
    }

    #[test]
    fn list_files_and_search_text_literal_alternation_and_regex_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/alpha.js"), "const alphaToken = 1;\nconst shared = 2;\n").unwrap();
        fs::write(root.join("src/beta.js"), "function betaToken() { return shared; }\n").unwrap();
        fs::write(root.join("README.md"), "doc mentions alphaToken\n").unwrap();

        let mut cache = Cache::with_persist_path(&root.join("idx.db")).unwrap();
        // 先触发一次 findSymbols 使 JS 文件进入持久化 Trigram 索引（README.md 未入库）
        let _ = cache.search(
            root,
            &Query {
                name: "betaToken".into(),
                kind: None,
                glob: vec![],
                exact: false,
                limit: 10,
                ignore_dirs: vec![],
            },
        );

        let listed = list_files_native(&mut cache, root, &[], &["idx.db".into()], 50_000).unwrap();
        assert!(listed.files.iter().any(|f| f.path == "src/alpha.js"));
        assert!(listed.files.iter().any(|f| f.path == "README.md"));
        assert!(!listed.truncated);

        // 1) 纯字面量：含 Trigram 预筛 + 未入库 README.md 零假阴性
        let res = search_text_native(
            &mut cache,
            &SearchTextRequest {
                root: root.to_path_buf(),
                query: "alphaToken".into(),
                glob: vec![],
                ignore_dirs: vec![],
                is_regex: false,
                case_sensitive: true,
                context_lines: 1,
                max_results: 50,
                max_files: 50_000,
                max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            },
        )
        .unwrap();
        match res {
            SearchTextResult::Native { hits, fallback_regex, candidate_files, .. } => {
                assert!(!fallback_regex);
                assert_eq!(hits.len(), 2);
                assert_eq!(hits[0].path, "README.md");
                assert_eq!(hits[1].path, "src/alpha.js");
                assert!(hits[1].after.as_ref().unwrap().iter().any(|l| l.contains("shared")));
                // src/beta.js 已被 Trigram 剪枝，候选数应少于全部文件
                assert!(candidate_files < listed.total_files);
            }
            _ => panic!("expected native search result"),
        }

        // 2) 简单 a|b 竖线分支走原生并行匹配
        let alt = search_text_native(
            &mut cache,
            &SearchTextRequest {
                root: root.to_path_buf(),
                query: "alphaToken|betaToken".into(),
                glob: vec!["src/*.js".into()],
                ignore_dirs: vec![],
                is_regex: true,
                case_sensitive: false,
                context_lines: 0,
                max_results: 50,
                max_files: 50_000,
                max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            },
        )
        .unwrap();
        match alt {
            SearchTextResult::Native { hits, fallback_regex, .. } => {
                assert!(!fallback_regex);
                assert_eq!(hits.len(), 2);
            }
            _ => panic!("expected native alternation result"),
        }

        // 3) 复杂正则回退 JS，同时通过字面量锚点用 Trigram 收窄候选
        let rx = search_text_native(
            &mut cache,
            &SearchTextRequest {
                root: root.to_path_buf(),
                query: r"alphaToken\s*=\s*\d+".into(),
                glob: vec!["src/*.js".into()],
                ignore_dirs: vec![],
                is_regex: true,
                case_sensitive: false,
                context_lines: 0,
                max_results: 50,
                max_files: 50_000,
                max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            },
        )
        .unwrap();
        match rx {
            SearchTextResult::FallbackRegex { fallback_regex, candidate_files, .. } => {
                assert!(fallback_regex);
                assert_eq!(candidate_files, vec!["src/alpha.js".to_string()]);
            }
            _ => panic!("expected regex fallback"),
        }
    }

    #[test]
    fn shared_all_inventory_and_mem_trigrams_prune_warm_reads_and_respect_invalidation() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("docs")).unwrap();
        let md = root.join("docs/Notes.MD");
        fs::write(&md, "initialMemoToken in markdown\n").unwrap();
        fs::write(root.join("docs/other.txt"), "unrelated plain text\n").unwrap();
        fs::write(root.join("app.js"), "const appOnlyToken = 42;\n").unwrap();

        let mut cache = Cache::default();
        // 首轮全文搜索：建立全文件清单并为非代码文件回填内存 Trigram
        let r1 = search_text_native(
            &mut cache,
            &SearchTextRequest {
                root: root.to_path_buf(),
                query: "initialMemoToken".into(),
                glob: vec![],
                ignore_dirs: vec![],
                is_regex: false,
                case_sensitive: true,
                context_lines: 0,
                max_results: 20,
                max_files: 50_000,
                max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            },
        )
        .unwrap();
        match r1 {
            SearchTextResult::Native { hits, scanned_files, .. } => {
                assert_eq!(hits.len(), 1);
                assert_eq!(scanned_files, 3);
            }
            _ => panic!("expected native result"),
        }

        // 次轮热搜：3 个文本文件均已建内存 Trigram，应精准剪枝至 1 个候选文件
        let r2 = search_text_native(
            &mut cache,
            &SearchTextRequest {
                root: root.to_path_buf(),
                query: "appOnlyToken".into(),
                glob: vec![],
                ignore_dirs: vec![],
                is_regex: false,
                case_sensitive: true,
                context_lines: 0,
                max_results: 20,
                max_files: 50_000,
                max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            },
        )
        .unwrap();
        match r2 {
            SearchTextResult::Native { hits, candidate_files, scanned_files, .. } => {
                assert_eq!(hits.len(), 1);
                assert_eq!(candidate_files, 1, "内存 Trigram 应剪枝未命中的 Markdown/TXT 文件");
                assert_eq!(scanned_files, 1);
            }
            _ => panic!("expected native result"),
        }

        // 修改带大写扩展名的 Notes.MD 并主动失效：验证大小写保留摘除与零假阴性重召回
        fs::write(&md, "updatedFreshToken after edit\n").unwrap();
        cache.invalidate_paths(std::slice::from_ref(&md));
        let r3 = search_text_native(
            &mut cache,
            &SearchTextRequest {
                root: root.to_path_buf(),
                query: "updatedFreshToken".into(),
                glob: vec!["docs/*.MD".into()],
                ignore_dirs: vec![],
                is_regex: false,
                case_sensitive: true,
                context_lines: 0,
                max_results: 20,
                max_files: 50_000,
                max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            },
        )
        .unwrap();
        match r3 {
            SearchTextResult::Native { hits, .. } => {
                assert_eq!(hits.len(), 1);
                assert_eq!(hits[0].path, "docs/Notes.MD");
            }
            _ => panic!("expected native result"),
        }
    }

    #[test]
    fn list_files_with_hash_computes_exact_sha256_on_cold_and_cached_inventory() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src")).unwrap();
        let target = root.join("src/sample.js");
        fs::write(&target, "const whale = 'orca';\n").unwrap();

        let mut cache = Cache::default();
        // 默认不计算 sha256，JSON 序列化保持无 sha256 键
        let plain = list_files_native(&mut cache, root, &[], &[], 100).unwrap();
        assert_eq!(plain.files.len(), 1);
        assert!(plain.files[0].sha256.is_none());
        let plain_json = serde_json::to_value(&plain.files[0]).unwrap();
        assert!(plain_json.get("sha256").is_none());

        // 命中全量缓存时也能实时计算准确 sha256
        let expected1 = format!("{:x}", Sha256::digest(fs::read(&target).unwrap()));
        assert_eq!(expected1.len(), 64);
        let hashed_cached =
            list_files_native_with_hash(&mut cache, root, &[], &[], 100, true).unwrap();
        assert_eq!(hashed_cached.files[0].sha256.as_deref(), Some(expected1.as_str()));

        // 内容修改后再次调用应反映最新磁盘哈希（不陈旧）
        fs::write(&target, "const whale = 'mingyue';\n").unwrap();
        let expected2 = format!("{:x}", Sha256::digest(fs::read(&target).unwrap()));
        assert_ne!(expected1, expected2);
        let hashed_fresh =
            list_files_native_with_hash(&mut cache, root, &["src/*.js".into()], &[], 100, true)
                .unwrap();
        assert_eq!(hashed_fresh.files[0].sha256.as_deref(), Some(expected2.as_str()));
        assert_eq!(hashed_fresh.files[0].size, fs::metadata(&target).unwrap().len());
        let mut outside = [ListedFile { path:"../src/sample.js".into(), size:0, sha256:None }];
        attach_hashes(&root.join("src"),&mut outside);
        assert!(outside[0].sha256.is_none());
    }
}
