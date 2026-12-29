//! 原生 L2 References 引擎（100% 等价移植 `references.js`）。
//!
//! 核心能力：
//! - Trigram 倒排预筛候选文件（未入库/刚失效文件自动放行，杜绝假阴性）
//! - 复用 `Cache` 已有 `Outline`（未缓存再即时解析并回填）
//! - 完整词法掩码 `mask_non_code`、对象分发表键判定 `is_dispatch_key`、`enclosing_chain`
//! - `tsconfig.json` / `jsconfig.json` 路径别名解析与 `looks_like_importer`
//! - 三层置信度（`import-bound` / `code-lexical` / `dispatch-key`）排序与 `maxPerFile` 折叠

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Instant;

use serde::Serialize;
use serde_json::Value;
use tree_sitter::Parser;

use crate::native_search::matches_glob_list;
use crate::scan::{to_posix, Cache};
use crate::symbols::Symbol;

const DEFAULT_SKIP_DIRS: &[&str] = &[
    "node_modules", ".git", ".forge", ".lake", "bin", "dist", "build", "out", "coverage", ".next", ".nuxt",
    "target",
];
const MAX_FILE_BYTES: u64 = 1024 * 1024;
const CONTAINER_KINDS: &[&str] = &[
    "function", "method", "class", "object", "interface", "namespace", "struct", "trait", "impl",
    "module", "enum", "union",
];

#[derive(Debug, Clone)]
pub struct ReferencesRequest {
    pub root: PathBuf,
    pub name: String,
    pub path: Option<String>,
    pub glob: Vec<String>,
    pub ignore_dirs: Vec<String>,
    pub include_tests: bool,
    pub limit: usize,
    pub max_per_file: usize,
    pub budget_ms: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefDeclaration {
    pub path: String,
    pub file: String,
    pub line: usize,
    pub qualified: String,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefImport {
    pub path: String,
    pub file: String,
    pub line: usize,
    pub snippet: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefUsage {
    pub path: String,
    pub file: String,
    pub line: usize,
    pub snippet: String,
    pub dispatch: bool,
    pub test: bool,
    pub chain: Option<String>,
    pub confidence: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefFolded {
    pub path: String,
    pub file: String,
    pub count: usize,
    pub n: usize,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct RefCounts {
    #[serde(rename = "import-bound")]
    pub import_bound: usize,
    #[serde(rename = "code-lexical")]
    pub code_lexical: usize,
    #[serde(rename = "dispatch-key")]
    pub dispatch_key: usize,
    #[serde(rename = "non-code")]
    pub non_code: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferencesResult {
    pub name: String,
    pub root: String,
    pub declarations: Vec<RefDeclaration>,
    pub imports: Vec<RefImport>,
    pub usages: Vec<RefUsage>,
    pub folded: Vec<RefFolded>,
    pub counts: RefCounts,
    pub files_scanned: usize,
    pub files_skipped_by_budget: usize,
    pub total_files: usize,
    pub elapsed_ms: u64,
    pub budget_ms: u64,
    pub degraded: bool,
    pub truncated: bool,
    pub limit: usize,
    pub max_per_file: usize,
}

fn strip_win_verbatim(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        PathBuf::from(format!(r"\\{rest}"))
    } else if let Some(rest) = s.strip_prefix(r"\\?\") {
        PathBuf::from(rest)
    } else {
        p.to_path_buf()
    }
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn is_path_inside(child: &Path, root: &Path) -> bool {
    let c = strip_win_verbatim(&normalize_lexical(child));
    let r = strip_win_verbatim(&normalize_lexical(root));
    if cfg!(windows) {
        let cs = c.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        let rs = r.to_string_lossy().replace('\\', "/").to_ascii_lowercase();
        let rs_trim = rs.trim_end_matches('/');
        cs == rs_trim || cs.starts_with(&format!("{rs_trim}/"))
    } else {
        c == r || c.starts_with(&r)
    }
}

fn is_word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_' || c == '$'
}

fn is_source_file(rel: &str) -> bool {
    let Some((_, ext)) = rel.rsplit_once('.') else {
        return false;
    };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        "js" | "jsx" | "mjs" | "mjsx" | "cjs" | "cjsx" | "ts" | "tsx" | "py" | "rs" | "go" | "java" | "cs" | "lua" | "lean"
    )
}

fn is_test_path(rel: &str) -> bool {
    let lower = rel.to_ascii_lowercase();
    for seg in lower.split('/') {
        if matches!(
            seg,
            "test" | "tests" | "spec" | "specs" | "__tests__" | "fixtures" | "e2e" | "bench" | "benchmarks"
        ) {
            return true;
        }
    }
    if let Some(base) = lower.rsplit('/').next() {
        if let Some((stem, ext)) = base.rsplit_once('.') {
            if !ext.is_empty() && (stem.ends_with(".test") || stem.ends_with(".spec")) {
                return true;
            }
        }
    }
    false
}

fn archive_rank(rel: &str) -> u8 {
    for seg in rel.split('/') {
        if matches!(seg, "vendor" | "study" | "_asar-research") {
            return 1;
        }
    }
    0
}

fn walk_dir(
    dir: &Path,
    skip: &HashSet<String>,
    out: &mut Vec<PathBuf>,
    start: Instant,
    budget_ms: u64,
    degraded: &mut bool,
) {
    if budget_ms == 0 || start.elapsed().as_millis() as u64 >= budget_ms {
        *degraded = true;
        return;
    }
    let Ok(rd) = fs::read_dir(dir) else {
        return;
    };
    let mut entries: Vec<(String, PathBuf, fs::FileType)> = Vec::new();
    for entry in rd.flatten() {
        if let Ok(ft) = entry.file_type() {
            entries.push((
                entry.file_name().to_string_lossy().to_string(),
                entry.path(),
                ft,
            ));
        }
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    for (name, p, ft) in entries {
        if start.elapsed().as_millis() as u64 >= budget_ms {
            *degraded = true;
            break;
        }
        if ft.is_dir() {
            if !skip.contains(&name.to_ascii_lowercase()) {
                walk_dir(&p, skip, out, start, budget_ms, degraded);
            }
        } else if ft.is_file() {
            out.push(p);
        }
    }
}

/// 查找文本中所有满足词边界（前后非 `[\p{L}\p{N}_$]`）的 `name` 字节偏移。
pub(crate) fn offsets(text: &str, name: &str) -> Vec<usize> {
    let mut result = Vec::new();
    if name.is_empty() {
        return result;
    }
    let mut pos = 0usize;
    while let Some(rel) = text[pos..].find(name) {
        let idx = pos + rel;
        let prev_ok = text[..idx]
            .chars()
            .next_back()
            .is_none_or(|c| !is_word_char(c));
        let after_idx = idx + name.len();
        let next_ok = text[after_idx..]
            .chars()
            .next()
            .is_none_or(|c| !is_word_char(c));
        if prev_ok && next_ok {
            result.push(idx);
        }
        pos = after_idx;
    }
    result
}

#[derive(Clone, Copy)]
enum MaskState {
    Code { depth: Option<usize>, prev: Option<char> },
    Line,
    Block,
    Regex { in_class: bool },
    Quote(char),
}

/// 与 `references.js#maskNonCode` 逐状态等价：1 = 代码，0 = 注释/字符串/正则字面量（保留模板插值内部为代码）。
pub(crate) fn mask_non_code(text: &str) -> Vec<u8> {
    let mut code = vec![0u8; text.len()];
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut states = vec![MaskState::Code { depth: None, prev: None }];
    let mut i = 0usize;
    while i < chars.len() {
        let (byte_pos, c) = chars[i];
        let next = chars.get(i + 1).map(|&(_, ch)| ch);
        let state = *states.last().unwrap();
        match state {
            MaskState::Code { mut depth, mut prev } => {
                if c == '}' && depth == Some(0) {
                    states.pop();
                    i += 1;
                    continue;
                }
                if let Some(d) = depth.as_mut() {
                    if c == '{' {
                        *d += 1;
                    } else if c == '}' {
                        *d = d.saturating_sub(1);
                    }
                }
                if c == '/' && matches!(next, Some('/') | Some('*')) {
                    *states.last_mut().unwrap() = MaskState::Code { depth, prev };
                    states.push(if next == Some('/') { MaskState::Line } else { MaskState::Block });
                    i += 2;
                    continue;
                }
                if c == '/' && (prev.is_none() || matches!(prev, Some('=' | '(' | ',' | ':' | ';' | '[' | '!' | '&' | '|' | '?' | '{' | '}'))) {
                    *states.last_mut().unwrap() = MaskState::Code { depth, prev: Some('x') };
                    states.push(MaskState::Regex { in_class: false });
                    i += 1;
                    continue;
                }
                if matches!(c, '"' | '\'' | '`') {
                    *states.last_mut().unwrap() = MaskState::Code { depth, prev: Some('x') };
                    states.push(MaskState::Quote(c));
                    i += 1;
                    continue;
                }
                if !c.is_whitespace() {
                    prev = Some(c);
                }
                *states.last_mut().unwrap() = MaskState::Code { depth, prev };
                code[byte_pos] = 1;
            }
            MaskState::Line => {
                if c == '\n' {
                    states.pop();
                    code[byte_pos] = 1;
                }
            }
            MaskState::Block => {
                if c == '*' && next == Some('/') {
                    states.pop();
                    i += 2;
                    continue;
                }
            }
            MaskState::Regex { mut in_class } => {
                if c == '\\' {
                    i += 2;
                    continue;
                }
                if c == '[' {
                    in_class = true;
                } else if c == ']' {
                    in_class = false;
                }
                if (c == '/' && !in_class) || c == '\n' {
                    states.pop();
                } else {
                    *states.last_mut().unwrap() = MaskState::Regex { in_class };
                }
            }
            MaskState::Quote(q) => {
                if c == '\\' {
                    i += 2;
                    continue;
                }
                if q == '`' && c == '$' && next == Some('{') {
                    states.push(MaskState::Code { depth: Some(0), prev: None });
                    i += 2;
                    continue;
                }
                if c == q || (c == '\n' && q != '`') {
                    states.pop();
                }
            }
        }
        i += 1;
    }
    code
}

pub(crate) fn is_dispatch_key(line: &str, col_byte: usize, name: &str) -> bool {
    let after = &line[col_byte + name.len()..];
    let after_trim = after.trim_start();
    if !after_trim.starts_with(':') || after_trim.starts_with("::") {
        return false;
    }
    let before = &line[..col_byte];
    let before_trim = before.trim_end();
    before_trim.is_empty() || before_trim.ends_with(',') || before_trim.ends_with('{')
}

fn is_import_snippet(snippet: &str) -> bool {
    if let Some(rest) = snippet.strip_prefix("import") {
        if rest.chars().next().is_some_and(char::is_whitespace) {
            return true;
        }
    }
    let mut pos = 0usize;
    while let Some(rel) = snippet[pos..].find("require") {
        let idx = pos + rel;
        let prev_ok = snippet[..idx]
            .chars()
            .next_back()
            .is_none_or(|c| !is_word_char(c));
        let after = &snippet[idx + "require".len()..];
        if prev_ok && after.trim_start().starts_with('(') {
            return true;
        }
        pos = idx + "require".len();
    }
    false
}

fn enclosing_chain(symbols: &[Symbol], line_no: usize) -> Option<String> {
    if symbols.is_empty() {
        return None;
    }
    let mut chain: Vec<&Symbol> = symbols
        .iter()
        .filter(|s| CONTAINER_KINDS.contains(&s.kind) && line_no >= s.start && line_no <= s.end)
        .collect();
    if chain.is_empty() {
        return None;
    }
    chain.sort_by(|a, b| a.depth.cmp(&b.depth).then_with(|| a.start.cmp(&b.start)));
    let start_idx = chain.len().saturating_sub(3);
    Some(
        chain[start_idx..]
            .iter()
            .map(|s| s.name.as_str())
            .collect::<Vec<_>>()
            .join(" > "),
    )
}

#[derive(Clone)]
struct AliasConfig {
    base: PathBuf,
    base_url: bool,
    paths: Vec<(String, Vec<String>)>,
}

/// 剥除 JSONC 注释（`//`、`/* */`）与尾随逗号，安全保留字符串字面量。
fn strip_jsonc(raw: &str) -> String {
    let s = raw.strip_prefix('\u{feff}').unwrap_or(raw);
    let bytes = s.as_bytes();
    let mut no_comments = String::with_capacity(s.len());
    let mut i = 0usize;
    let mut in_str = false;
    while i < bytes.len() {
        if in_str {
            let ch = s[i..].chars().next().unwrap();
            no_comments.push(ch);
            if ch == '\\' && i + 1 < bytes.len() {
                let next = s[i + 1..].chars().next().unwrap();
                no_comments.push(next);
                i += 1 + next.len_utf8();
                continue;
            }
            if ch == '"' {
                in_str = false;
            }
            i += ch.len_utf8();
            continue;
        }
        if bytes[i] == b'"' {
            in_str = true;
            no_comments.push('"');
            i += 1;
            continue;
        }
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'/' {
            no_comments.push(' ');
            i += 2;
            while i < bytes.len() && bytes[i] != b'\n' && bytes[i] != b'\r' {
                i += 1;
            }
            continue;
        }
        if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            no_comments.push(' ');
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            continue;
        }
        let ch = s[i..].chars().next().unwrap();
        no_comments.push(ch);
        i += ch.len_utf8();
    }

    // 移除 `}` 或 `]` 前的尾随逗号
    let nc_bytes = no_comments.as_bytes();
    let mut out = String::with_capacity(no_comments.len());
    let mut j = 0usize;
    in_str = false;
    while j < nc_bytes.len() {
        if in_str {
            let ch = no_comments[j..].chars().next().unwrap();
            out.push(ch);
            if ch == '\\' && j + 1 < nc_bytes.len() {
                let next = no_comments[j + 1..].chars().next().unwrap();
                out.push(next);
                j += 1 + next.len_utf8();
                continue;
            }
            if ch == '"' {
                in_str = false;
            }
            j += ch.len_utf8();
            continue;
        }
        if nc_bytes[j] == b'"' {
            in_str = true;
            out.push('"');
            j += 1;
            continue;
        }
        if nc_bytes[j] == b',' {
            let mut k = j + 1;
            while k < nc_bytes.len() && nc_bytes[k].is_ascii_whitespace() {
                k += 1;
            }
            if k < nc_bytes.len() && (nc_bytes[k] == b'}' || nc_bytes[k] == b']') {
                j += 1;
                continue;
            }
        }
        let ch = no_comments[j..].chars().next().unwrap();
        out.push(ch);
        j += ch.len_utf8();
    }
    out
}

fn alias_config_near(
    dir: &Path,
    root: &Path,
    cache: &mut HashMap<PathBuf, Option<AliasConfig>>,
) -> Option<AliasConfig> {
    if let Some(cached) = cache.get(dir) {
        return cached.clone();
    }
    let mut result: Option<AliasConfig> = None;
    for name in ["tsconfig.json", "jsconfig.json"] {
        let cand = dir.join(name);
        let Ok(real) = fs::canonicalize(&cand) else {
            continue;
        };
        let real = strip_win_verbatim(&real);
        if !is_path_inside(&real, root) {
            continue;
        }
        let Ok(raw) = fs::read_to_string(&real) else {
            continue;
        };
        let cleaned = strip_jsonc(&raw);
        if let Ok(val) = serde_json::from_str::<Value>(&cleaned) {
            if let Some(opts) = val.get("compilerOptions").and_then(Value::as_object) {
                let base_url_str = opts.get("baseUrl").and_then(Value::as_str);
                let base = normalize_lexical(&dir.join(base_url_str.unwrap_or(".")));
                let mut paths = Vec::new();
                if let Some(pmap) = opts.get("paths").and_then(Value::as_object) {
                    for (k, v) in pmap {
                        if let Some(arr) = v.as_array() {
                            let targets: Vec<String> = arr
                                .iter()
                                .filter_map(Value::as_str)
                                .map(String::from)
                                .collect();
                            paths.push((k.clone(), targets));
                        }
                    }
                }
                result = Some(AliasConfig {
                    base,
                    base_url: base_url_str.is_some(),
                    paths,
                });
            }
        }
        break;
    }
    if result.is_none() && dir != root {
        if let Some(parent) = dir.parent() {
            if is_path_inside(parent, root) {
                result = alias_config_near(parent, root, cache);
            }
        }
    }
    cache.insert(dir.to_path_buf(), result.clone());
    result
}

fn alias_candidates(spec: &str, config: Option<&AliasConfig>) -> Vec<PathBuf> {
    let Some(cfg) = config else {
        return Vec::new();
    };
    let mut best_rank: Option<usize> = None;
    let mut best_targets: Option<&[String]> = None;
    let mut best_capture = String::new();
    for (key, targets) in &cfg.paths {
        if let Some(star) = key.find('*') {
            let pre = &key[..star];
            let post = &key[star + 1..];
            if spec.len() >= pre.len() + post.len() && spec.starts_with(pre) && spec.ends_with(post) {
                let rank = pre.len();
                if best_rank.is_none_or(|r| rank > r) {
                    best_rank = Some(rank);
                    best_targets = Some(targets.as_slice());
                    best_capture = spec[pre.len()..spec.len() - post.len()].to_string();
                }
            }
        } else if key == spec {
            best_rank = Some(usize::MAX);
            best_targets = Some(targets.as_slice());
            best_capture.clear();
        }
    }
    let mut out = Vec::new();
    if let Some(targets) = best_targets {
        for t in targets {
            let replaced = if let Some(star) = t.find('*') {
                format!("{}{}{}", &t[..star], best_capture, &t[star + 1..])
            } else {
                t.clone()
            };
            out.push(normalize_lexical(&cfg.base.join(replaced)));
        }
    }
    if cfg.base_url {
        out.push(normalize_lexical(&cfg.base.join(spec)));
    }
    out
}

/// 提取前 120 行中 `from '...'` / `import '...'` / `require('...')` 的模块说明符。
fn extract_import_specs(text: &str) -> Vec<String> {
    let mut specs = Vec::new();
    let bytes = text.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let prev_ok = i == 0 || !is_word_char(text[..i].chars().next_back().unwrap_or(' '));
        let matched_kw = if prev_ok && text[i..].starts_with("from") {
            Some(("from", 4usize))
        } else if prev_ok && text[i..].starts_with("import") {
            Some(("import", 6usize))
        } else if prev_ok && text[i..].starts_with("require") {
            Some(("require", 7usize))
        } else {
            None
        };
        if let Some((kw, len)) = matched_kw {
            let mut j = i + len;
            if kw == "require" {
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j >= bytes.len() || bytes[j] != b'(' {
                    i += len;
                    continue;
                }
                j += 1;
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
            } else {
                // `from` / `import` 后需跟空白或直接引号（排除标识符前缀如 `fromData`）
                if j < bytes.len() && is_word_char(text[j..].chars().next().unwrap_or(' ')) {
                    i += len;
                    continue;
                }
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
            }
            if j < bytes.len() && (bytes[j] == b'\'' || bytes[j] == b'"') {
                let quote = bytes[j];
                j += 1;
                let start = j;
                while j < bytes.len() && bytes[j] != quote && bytes[j] != b'\r' && bytes[j] != b'\n' {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == quote && j > start {
                    specs.push(text[start..j].to_string());
                    i = j + 1;
                    continue;
                }
            }
            i += len;
            continue;
        }
        let ch = text[i..].chars().next().unwrap();
        i += ch.len_utf8();
    }
    specs
}

fn path_key(p: &Path) -> String {
    let s = strip_win_verbatim(&normalize_lexical(p))
        .to_string_lossy()
        .replace('\\', "/");
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s
    }
}

fn looks_like_importer(
    header_text: &str,
    alias_cfg: Option<&AliasConfig>,
    decl_abs: &[PathBuf],
    from_abs: &Path,
) -> bool {
    if decl_abs.is_empty() {
        return false;
    }
    if from_abs
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("lean"))
    {
        for spec in crate::lean::extract_import_specs(header_text) {
            let rel = format!("{}.lean", spec.replace('.', "/"));
            let rel_cmp = if cfg!(windows) { rel.to_ascii_lowercase() } else { rel };
            let suffix = format!("/{rel_cmp}");
            for d in decl_abs {
                let d_k = path_key(d);
                if d_k == rel_cmp || d_k.ends_with(&suffix) {
                    return true;
                }
            }
        }
        return false;
    }
    let from_dir = from_abs.parent().unwrap_or(from_abs);
    for spec in extract_import_specs(header_text) {
        let candidates = if spec.starts_with('.') {
            vec![normalize_lexical(&from_dir.join(&spec))]
        } else {
            alias_candidates(&spec, alias_cfg)
        };
        for base in candidates {
            let base_k = path_key(&base);
            for d in decl_abs {
                let d_k = path_key(d);
                if d_k == base_k {
                    return true;
                }
                if let Some(ext) = d.extension().and_then(|e| e.to_str()) {
                    let without_ext_len = d_k.len().saturating_sub(ext.len() + 1);
                    if &d_k[..without_ext_len] == base_k {
                        return true;
                    }
                    if d.file_stem().and_then(|s| s.to_str()) == Some("index") {
                        if let Some(parent) = d.parent() {
                            if path_key(parent) == base_k {
                                return true;
                            }
                        }
                    }
                }
            }
        }
    }
    false
}

fn confidence_rank(c: &str) -> u8 {
    match c {
        "import-bound" => 0,
        "code-lexical" => 1,
        "dispatch-key" => 2,
        _ => 3,
    }
}

/// 原生 References 查找（与 `references.js#findReferences` 返回结构严格一致）。
pub fn find_references_native(
    cache: &mut Cache,
    parser: &mut Parser,
    req: &ReferencesRequest,
) -> Result<ReferencesResult, String> {
    let name = req.name.trim();
    if name.is_empty() {
        return Err("References 需要 name".to_string());
    }
    let start = Instant::now();
    let limit = req.limit.max(1);
    let max_per_file = req.max_per_file.max(1);
    let budget_ms = req.budget_ms;
    let mut degraded = false;

    let root = strip_win_verbatim(
        &fs::canonicalize(&req.root).map_err(|e| format!("目录不存在：{} ({e})", req.root.display()))?,
    );
    let requested = normalize_lexical(&root.join(req.path.as_deref().unwrap_or(".")));
    if !is_path_inside(&requested, &root) {
        return Err("Access denied: path is outside project root".to_string());
    }
    let target = match fs::canonicalize(&requested) {
        Ok(p) => {
            let p = strip_win_verbatim(&p);
            if !is_path_inside(&p, &root) {
                return Err("Access denied: path is outside project root".to_string());
            }
            Some(p)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(format!("无法访问目标路径：{e}")),
    };

    let skip: HashSet<String> = if req.ignore_dirs.is_empty() {
        DEFAULT_SKIP_DIRS.iter().map(|s| s.to_ascii_lowercase()).collect()
    } else {
        req.ignore_dirs
            .iter()
            .map(|s| s.trim().to_ascii_lowercase())
            .filter(|s| !s.is_empty())
            .collect()
    };

    let mut raw_files: Vec<PathBuf> = Vec::new();
    if let Some(ref t) = target {
        if t.is_dir() {
            walk_dir(t, &skip, &mut raw_files, start, budget_ms, &mut degraded);
        } else if t.is_file() {
            raw_files.push(t.clone());
        }
    }

    let mut files: Vec<(PathBuf, String)> = raw_files
        .into_iter()
        .map(|abs| {
            let rel = to_posix(&root, &abs);
            (abs, rel)
        })
        .filter(|(_, rel)| {
            is_source_file(rel)
                && (req.include_tests || !is_test_path(rel))
                && matches_glob_list(&req.glob, rel)
        })
        .collect();
    files.sort_by(|a, b| {
        archive_rank(&a.1)
            .cmp(&archive_rank(&b.1))
            .then_with(|| is_test_path(&a.1).cmp(&is_test_path(&b.1)))
            .then_with(|| a.1.cmp(&b.1))
    });

    // 尝试利用持久化 Trigram 倒排预筛（未入库/刚失效文件保留扫描，零假阴性）
    cache.ensure_hydrated_root(&root);
    let trigram_set: Option<HashSet<String>> = if name.len() >= 3 {
        cache
            .trigram_candidates(&root, name)
            .map(|v| v.into_iter().collect())
    } else {
        None
    };

    let mut declarations: Vec<RefDeclaration> = Vec::new();
    let mut imports: Vec<RefImport> = Vec::new();
    let mut usages: Vec<RefUsage> = Vec::new();
    let mut importer_text: HashMap<String, String> = HashMap::new();
    let mut counts = RefCounts::default();
    let mut files_scanned = 0usize;
    let mut cursor = 0usize;
    let total_files = files.len();

    for (abs, file) in &files {
        if start.elapsed().as_millis() as u64 >= budget_ms {
            degraded = true;
            break;
        }
        cursor += 1;

        // 若该文件已在 Trigram 索引建档且未命中候选集，O(1) 跳过读盘
        if let Some(ref set) = trigram_set {
            if !set.contains(file) && cache.has_trigram_indexed(&root, file) {
                files_scanned += 1;
                continue;
            }
        }

        let Ok(real) = fs::canonicalize(abs) else {
            continue;
        };
        let real = strip_win_verbatim(&real);
        if !is_path_inside(&real, &root) {
            continue;
        }
        let Ok(meta) = fs::metadata(&real) else {
            continue;
        };
        if !meta.is_file() || meta.len() > MAX_FILE_BYTES {
            continue;
        }
        let Ok(text) = fs::read_to_string(&real) else {
            continue;
        };
        files_scanned += 1;
        if !text.contains(name) {
            continue;
        }
        let hits = offsets(&text, name);
        if hits.is_empty() {
            continue;
        }
        let mask = if real
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("lean"))
        {
            crate::lean::mask_non_code(&text)
        } else {
            mask_non_code(&text)
        };
        let has_code_hit = hits.iter().any(|&h| mask.get(h).copied() == Some(1));
        let mut symbols: Vec<Symbol> = Vec::new();
        if has_code_hit {
            if start.elapsed().as_millis() as u64 >= budget_ms {
                degraded = true;
            } else if let Some(outline) = cache.get_or_parse_outline(&real, &text, parser) {
                symbols = outline.symbols;
            } else {
                degraded = true;
            }
        }

        let lines: Vec<&str> = text.split('\n').collect();
        let mut li = 0usize;
        let mut start_offset = 0usize;
        for hit in hits {
            while li < lines.len() && hit > start_offset + lines[li].len() {
                start_offset += lines[li].len() + 1;
                li += 1;
            }
            if li >= lines.len() {
                break;
            }
            if mask.get(hit).copied() != Some(1) {
                counts.non_code += 1;
                continue;
            }
            let line_no = li + 1;
            let line_str = lines[li];
            let snippet: String = line_str.trim().chars().take(120).collect();
            if is_import_snippet(&snippet) {
                imports.push(RefImport {
                    path: file.clone(),
                    file: file.clone(),
                    line: line_no,
                    snippet,
                });
                continue;
            }
            let dispatch = is_dispatch_key(line_str, hit - start_offset, name);
            let sym = if !dispatch {
                symbols.iter().find(|s| s.name == name && s.start == line_no)
            } else {
                None
            };
            if let Some(s) = sym {
                let qualified = if s.qualified.is_empty() {
                    name.to_string()
                } else {
                    s.qualified.clone()
                };
                if !declarations
                    .iter()
                    .any(|d| d.file == *file && d.line == line_no && d.qualified == qualified)
                {
                    declarations.push(RefDeclaration {
                        path: file.clone(),
                        file: file.clone(),
                        line: line_no,
                        qualified,
                        kind: s.kind.to_string(),
                    });
                }
            } else {
                usages.push(RefUsage {
                    path: file.clone(),
                    file: file.clone(),
                    line: line_no,
                    snippet,
                    dispatch,
                    test: is_test_path(file),
                    chain: enclosing_chain(&symbols, line_no),
                    confidence: "code-lexical",
                });
                importer_text
                    .entry(file.clone())
                    .or_insert_with(|| lines.iter().take(120).copied().collect::<Vec<_>>().join("\n"));
            }
        }
    }

    let decl_files: HashSet<String> = declarations.iter().map(|d| d.file.clone()).collect();
    let decl_abs: Vec<PathBuf> = decl_files.iter().map(|f| root.join(f)).collect();
    let mut bound_cache: HashMap<String, bool> = HashMap::new();
    let mut alias_cache: HashMap<PathBuf, Option<AliasConfig>> = HashMap::new();

    for u in &mut usages {
        let is_bound = if let Some(&b) = bound_cache.get(&u.file) {
            b
        } else {
            let b = if decl_files.contains(&u.file) {
                true
            } else if !decl_abs.is_empty() {
                let abs = root.join(&u.file);
                let dir = abs.parent().unwrap_or(&root);
                let alias_cfg = alias_config_near(dir, &root, &mut alias_cache);
                let header = importer_text.get(&u.file).map(String::as_str).unwrap_or("");
                looks_like_importer(header, alias_cfg.as_ref(), &decl_abs, &abs)
            } else {
                false
            };
            bound_cache.insert(u.file.clone(), b);
            b
        };
        u.confidence = if u.dispatch {
            "dispatch-key"
        } else if is_bound {
            "import-bound"
        } else {
            "code-lexical"
        };
        match u.confidence {
            "import-bound" => counts.import_bound += 1,
            "dispatch-key" => counts.dispatch_key += 1,
            _ => counts.code_lexical += 1,
        }
    }

    usages.sort_by(|a, b| {
        confidence_rank(a.confidence)
            .cmp(&confidence_rank(b.confidence))
            .then_with(|| archive_rank(&a.file).cmp(&archive_rank(&b.file)))
            .then_with(|| a.test.cmp(&b.test))
            .then_with(|| a.file.cmp(&b.file))
            .then_with(|| a.line.cmp(&b.line))
    });

    let mut per_file: HashMap<String, usize> = HashMap::new();
    let mut fold_order: Vec<String> = Vec::new();
    let mut fold_counts: HashMap<String, usize> = HashMap::new();
    let mut kept: Vec<RefUsage> = Vec::new();
    for u in usages {
        let n = per_file.get(&u.file).copied().unwrap_or(0);
        if n < max_per_file {
            per_file.insert(u.file.clone(), n + 1);
            kept.push(u);
        } else {
            if !fold_counts.contains_key(&u.file) {
                fold_order.push(u.file.clone());
            }
            *fold_counts.entry(u.file).or_insert(0) += 1;
        }
    }
    let truncated = kept.len() > limit;
    kept.truncate(limit);
    let folded: Vec<RefFolded> = fold_order
        .into_iter()
        .map(|f| {
            let n = fold_counts[&f];
            RefFolded {
                path: f.clone(),
                file: f,
                count: n,
                n,
            }
        })
        .collect();

    Ok(ReferencesResult {
        name: name.to_string(),
        root: root.to_string_lossy().to_string(),
        declarations,
        imports,
        usages: kept,
        folded,
        counts,
        files_scanned,
        files_skipped_by_budget: total_files.saturating_sub(cursor),
        total_files,
        elapsed_ms: start.elapsed().as_millis() as u64,
        budget_ms,
        degraded,
        truncated,
        limit,
        max_per_file,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mask_non_code_ignores_comments_strings_and_keeps_template_interpolation() {
        let src = "// foo\nconst s = 'foo';\nconst t = `pre ${foo} post`;\n/* foo */\nconst r = /foo/;\nfoo();\n";
        let mask = mask_non_code(src);
        let hits = offsets(src, "foo");
        let code_hits: Vec<usize> = hits.into_iter().filter(|&h| mask[h] == 1).collect();
        assert_eq!(code_hits.len(), 2, "仅模板插值内与末行调用应视为代码命中");
    }

    #[test]
    fn find_references_classifies_three_tiers_and_aliases() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src/lib")).unwrap();
        fs::write(
            root.join("tsconfig.json"),
            r#"{ // comment
                "compilerOptions": { "baseUrl": ".", "paths": { "@lib/*": ["src/lib/*"], }, }
            }"#, 
        )
        .unwrap();
        fs::write(
            root.join("src/lib/helper.js"),
            "export function computeScore(x) { return x + 1; }\n",
        )
        .unwrap();
        fs::write(
            root.join("src/caller.js"),
            "import { computeScore } from '@lib/helper';\nfunction run() { return computeScore(42); }\nconst map = { computeScore: 1 };\n// computeScore in comment\n",
        )
        .unwrap();
        fs::write(
            root.join("src/unrelated.js"),
            "function other() { return computeScore(0); }\n",
        )
        .unwrap();

        let mut cache = Cache::default();
        let mut parser = Parser::new();
        let res = find_references_native(
            &mut cache,
            &mut parser,
            &ReferencesRequest {
                root: root.to_path_buf(),
                name: "computeScore".into(),
                path: None,
                glob: vec![],
                ignore_dirs: vec![],
                include_tests: true,
                limit: 50,
                max_per_file: 5,
                budget_ms: 4000,
            },
        )
        .unwrap();

        assert_eq!(res.declarations.len(), 1);
        assert_eq!(res.declarations[0].file, "src/lib/helper.js");
        assert_eq!(res.imports.len(), 1);
        assert_eq!(res.counts.import_bound, 1);
        assert_eq!(res.counts.code_lexical, 1);
        assert_eq!(res.counts.dispatch_key, 1);
        assert_eq!(res.counts.non_code, 1);
        assert_eq!(res.usages[0].confidence, "import-bound");
        assert_eq!(res.usages[0].chain.as_deref(), Some("run"));
        assert_eq!(res.usages[1].confidence, "code-lexical");
        assert_eq!(res.usages[2].confidence, "dispatch-key");
    }
}
