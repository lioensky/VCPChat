//! 目录扫描 + 符号搜索：遵守 .gitignore 与默认忽略目录，按 (mtime, size) 缓存每个文件的 Outline，
//! 未变化的文件不重复解析。
//!
//! 忽略规则单一来源：插件通过 `ignoreDirs` 传入 modules/services/workspaceIndex.js 的
//! DEFAULT_IGNORED_DIRS；这里的内置列表只在未传入时兜底。含 pyvenv.cfg 的目录视为 Python 虚拟环境。
//!
//! 新鲜度说明：mtime+size 只用于筛选；Node 端对需要精确区间的文件（编辑 / 读取符号）
//! 始终以当前磁盘内容调用 outline，不依赖本缓存。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use ignore::overrides::OverrideBuilder;
use ignore::WalkBuilder;
use rayon::prelude::*;
use serde::Serialize;
use tree_sitter::Parser;

use crate::facts::{extract_facts_with_outline, html_facts};
use crate::lang::{Lang, SrcLang};
use crate::path_util::normalize_root_key;
use crate::persist_index::{extract_trigrams, PersistIndex, PersistUpsert, PersistedFactsSlot};
use crate::symbols::{Outline, Symbol};
use crate::watcher::RootWatcher;

use crate::binary;
pub const DEFAULT_IGNORED_DIRS: &[&str] = &[
    ".git", ".svn", ".hg", ".forge",
    "node_modules", "bower_components", "jspm_packages", ".pnpm-store", ".yarn",
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nox", ".hypothesis", ".ipynb_checkpoints",
    ".venv", "venv", "env", ".env", "virtualenv", ".conda",
    ".next", ".nuxt", ".svelte-kit", ".angular", ".parcel-cache", ".turbo", ".vercel", ".cache", ".gradle",
    "dist", "build", "out", "target", "coverage", ".nyc_output",
    ".idea", ".vs", ".vscode-test",
    // 以下与 VCPChat/modules/services/workspaceIndex.js 的 DEFAULT_IGNORED_DIRS（真源）同步；
    // 插件正常会显式传入 ignoreDirs，此处仅为未传时的回退。
    "assets", "asset", "appdata",
    "artifacts", "artifact", "vendor",
    "release", "releases", "temp", "tmp",
];

pub const MAX_SCAN_FILES: usize = 20_000;
pub const MAX_ALL_INVENTORY_FILES: usize = 200_000;
pub const MAX_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CACHE_ENTRIES: usize = 50_000;
/// 脏文件超过该数量才启用文本预筛（少量脏文件直接全解析，行为与旧版一致）。
const PREFILTER_MIN_DIRTY: usize = 64;
/// 查询末段短于该字符数时不预筛（`e`、`ui` 几乎命中所有文件，筛选无意义）。
const PREFILTER_MIN_NEEDLE: usize = 3;

/// 被跳过的不支持源码文件统计：扩展名（不带点）→ 文件数。
/// 用 BTreeMap 而非 HashMap，保证序列化输出顺序稳定（回执可 diff、可断言）。
pub type SkippedStats = BTreeMap<String, usize>;

/// 已知的「源码类」扩展名总表（含本索引器已支持者）。
///
/// 用途：判定一个**被跳过**的文件究竟「看起来像代码」还是纯资源——只有前者才值得上报。
/// 若把 .json/.css/.md/图片/字体也计入，普通前端项目会报出上百条噪音，反而淹没真正的
/// 信号（例如「11 个 .vue 未进图」）。已支持者留在表内无害（它们不会被跳过），保留是
/// 为了将来某个 grammar 回退时，跳过会重新变得可见，而不是退回静默。
const SOURCE_EXT_KNOWN: &[&str] = &[
    // 前端 / 模板（js/ts/tsx 与 .vue 已支持，保留见上）
    "js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte", "astro",
    // 编译型 / 系统级
    "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "cs", "go", "java", "kt", "kts",
    "scala", "swift", "m", "mm", "rs", "py", "pyi",
    // 脚本 / 动态
    "rb", "php", "pl", "pm", "lua", "dart", "ex", "exs", "erl", "hs", "ml", "mli",
    "clj", "cljs", "jl", "nim", "zig", "v", "sol", "groovy",
    "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "sql", "r",
];

/// 文件是否为「已知源码类扩展名」；是则返回小写扩展名（不带点）。
/// 与 [`SOURCE_EXT_KNOWN`] 配套，用于把静默跳过变成可见边界。
fn known_source_ext(path: &Path) -> Option<String> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    SOURCE_EXT_KNOWN.contains(&ext.as_str()).then_some(ext)
}

pub(crate) fn is_ignored_dir(name: &str, ignored: &HashSet<String>) -> bool {
    let lower = name.to_ascii_lowercase();
    ignored.contains(&lower) || lower.ends_with(".egg-info")
}

pub(crate) fn ignored_set(extra: &[String]) -> HashSet<String> {
    if extra.is_empty() {
        DEFAULT_IGNORED_DIRS.iter().map(|s| s.to_string()).collect()
    } else {
        extra.iter().map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).collect()
    }
}

struct IndexedSymbol {
    name_lower: String,
    norm_qual_lower: String,
}

struct IndexedOutline {
    outline: Outline,
    indexed: Vec<IndexedSymbol>,
}

impl IndexedOutline {
    fn new(outline: Outline) -> Self {
        let indexed = outline
            .symbols
            .iter()
            .map(|sym| IndexedSymbol {
                name_lower: sym.name.to_lowercase(),
                norm_qual_lower: sym.qualified.to_lowercase().replace("::", "."),
            })
            .collect();
        Self { outline, indexed }
    }
}

#[derive(Clone)]
struct Entry {
    mtime_ns: u128,
    size: u64,
    outline: Arc<IndexedOutline>,
}

const FACTS_SNAPSHOT_VERSION: u32 = 4;
const FACTS_BRIDGE_SLOTS: usize = 8;

#[derive(Serialize, serde::Deserialize)]
struct FactsSnapshot<T> {
    version: u32,
    entries: T,
}

fn facts_snapshot_path(root: &Path) -> Option<PathBuf> {
    use sha2::{Digest, Sha256};
    let canonical = root.canonicalize().ok()?;
    let key = Sha256::digest(canonical.as_os_str().as_encoded_bytes());
    let cache = std::env::var_os("VCP_PF_FACTS_CACHE_DIR").or_else(|| {
        if cfg!(windows) { std::env::var_os("LOCALAPPDATA") }
        else { std::env::var_os("XDG_CACHE_HOME").or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache").into_os_string())) }
            .map(|dir| PathBuf::from(dir).join("vcp-projectforge").join("facts").into_os_string())
    })?;
    Some(PathBuf::from(cache).join(format!("{key:x}.json")))
}

fn load_facts_snapshot(path: &Path) -> Option<HashMap<PathBuf, Vec<FactsEntry>>> {
    let file = fs::File::open(path).ok()?;
    let snapshot: FactsSnapshot<HashMap<PathBuf, Vec<FactsEntry>>> = serde_json::from_reader(std::io::BufReader::new(file)).ok()?;
    (snapshot.version == FACTS_SNAPSHOT_VERSION && snapshot.entries.len() <= MAX_CACHE_ENTRIES &&
        snapshot.entries.values().all(|slots| slots.len() <= FACTS_BRIDGE_SLOTS)).then_some(snapshot.entries)
}

fn save_facts_snapshot(path: &Path, entries: &HashMap<PathBuf, Vec<FactsEntry>>) -> std::io::Result<()> {
    use std::io::Write;
    use std::sync::atomic::{AtomicU64, Ordering};
    static NONCE: AtomicU64 = AtomicU64::new(0);
    let parent = path.parent().expect("snapshot path has parent");
    fs::create_dir_all(parent)?;
    let stamp = std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
    let temp = parent.join(format!(".facts-{}-{stamp}-{}.tmp", std::process::id(), NONCE.fetch_add(1, Ordering::Relaxed)));
    let file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
    let saved = (|| {
        let mut writer = std::io::BufWriter::new(file);
        serde_json::to_writer(&mut writer, &FactsSnapshot { version: FACTS_SNAPSHOT_VERSION, entries })?;
        writer.flush()?;
        drop(writer);
        fs::rename(&temp, path)
    })();
    if saved.is_err() { let _ = fs::remove_file(temp); }
    saved
}

fn serialize_facts<S: serde::Serializer>(facts: &Arc<serde_json::Value>, s: S) -> Result<S::Ok, S::Error> {
    facts.as_ref().serialize(s)
}

fn deserialize_facts<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Arc<serde_json::Value>, D::Error> {
    serde::Deserialize::deserialize(d).map(Arc::new)
}

#[derive(Clone, Serialize, serde::Deserialize)]
struct FactsEntry {
    mtime_ns: u128,
    size: u64,
    /// 桥接全局名集合变化时事实需要重算
    bridge_key: String,
    #[serde(serialize_with = "serialize_facts", deserialize_with = "deserialize_facts")]
    facts: Arc<serde_json::Value>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum InventoryKind {
    Src,
    Facts,
    All,
}

#[derive(Default)]
struct RootInventory {
    root_path: Option<PathBuf>,
    ignore_key: Vec<String>,
    src_ready: bool,
    src_files: BTreeMap<PathBuf, SrcLang>,
    src_truncated: bool,
    src_skipped: SkippedStats,
    facts_ready: bool,
    fact_files: BTreeMap<PathBuf, FactKind>,
    fact_truncated: bool,
    fact_skipped: SkippedStats,
    all_ready: bool,
    all_files: BTreeMap<String, (PathBuf, u64)>,
    all_truncated: bool,
    /// 由写后 `invalidate_paths` 注入的显式脏路径，保障 OS 通知尚未抵达时仍立即可见
    manual_dirty: HashSet<PathBuf>,
    /// 面向 `CodeUnitCache` 的独立脏路径缓冲，防止 `search`/`listFiles` 消费 watcher delta 后遗漏变更
    unit_dirty: HashSet<PathBuf>,
    unit_needs_rescan: bool,
}

impl RootInventory {
    fn clear_views(&mut self) {
        self.src_ready = false;
        self.src_files.clear();
        self.facts_ready = false;
        self.fact_files.clear();
        self.all_ready = false;
        self.all_files.clear();
        self.unit_dirty.clear();
        self.unit_needs_rescan = true;
    }
}

#[derive(Default)]
pub struct Cache {
    files: HashMap<PathBuf, Entry>,
    facts: HashMap<PathBuf, Vec<FactsEntry>>,
    active_facts_root: Option<PathBuf>,
    touched_snapshots: HashSet<PathBuf>,
    /// 被文本预筛推迟解析的文件，由主线程空闲时 step_pending 分批补齐。
    /// 值为 (语言, 文件字节数, 已被中止次数)；字节数用于按预算分批，
    /// 中止次数用于防饿死：被中止过的文件下次以不可中断方式解析。
    pending: HashMap<PathBuf, (SrcLang, u64, u8)>,
    /// 独立 SQLite 持久化索引 + 按 root 分片 Trigram 倒排（可选开启）
    persist: Option<PersistIndex>,
    mem_trigrams: crate::persist_index::TrigramIndex,
    /// OS 文件监听管理器
    watcher: RootWatcher,
    /// 每个 root 的已扫描文件清单（用于 watcher 活跃且无脏变更时零 WalkBuilder 快速命中）
    inventories: HashMap<String, RootInventory>,
}

/// 单个脏文件在一次 search 中的处理结果。
enum DirtyOutcome {
    Parsed(Entry),
    /// 不含查询末段：本次不可能命中，推迟解析；行数仍计入统计。
    Deferred { lang: SrcLang, size: u64, lines: usize },
}

/// facts 扫描的文件类别：源码文件或 HTML 页面。
#[derive(Clone, Copy)]
enum FactKind {
    Source(Lang),
    Html,
    Binary,
}

fn fact_kind(path: &Path) -> Option<FactKind> {
    if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
        if name == "go.mod" {
            return Some(FactKind::Source(Lang::Go));
        }
    }
    if Lang::is_binary_path(path) {
        return Some(FactKind::Binary);
    }
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if ext == "html" || ext == "htm" {
        return Some(FactKind::Html);
    }
    Lang::from_name(&ext).map(FactKind::Source)
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FactsFile {
    pub path: String,
    #[serde(flatten, serialize_with = "serialize_facts")]
    pub facts: Arc<serde_json::Value>,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BinaryFactsFile {
    pub path: String,
    pub format: String,
    pub architecture: String,
    pub exports: Vec<String>,
    pub imports: Vec<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FactsResult {
    pub files: Vec<FactsFile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub binary_files: Vec<BinaryFactsFile>,
    pub scanned: usize,
    pub parsed: usize,
    pub truncated: bool,
    /// 被跳过的「源码类但无解析器」文件（扩展名 → 文件数）。
    /// 空表不序列化：对既有回执保持零影响。
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub skipped: SkippedStats,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub path: String,
    pub lang: &'static str,
    pub score: u32,
    #[serde(flatten)]
    pub symbol: Symbol,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub hits: Vec<Hit>,
    pub total: usize,
    pub scanned: usize,
    pub parsed: usize,
    /// 参与解析的源文件总行数（不含被忽略 / 超限文件）。
    pub lines: usize,
    pub truncated: bool,
    /// 因文本预筛推迟、等待空闲补齐的文件数（不影响本次命中完整性）。
    pub pending: usize,
    /// 被跳过的「源码类但无解析器」文件（扩展名 → 文件数），语义同 FactsResult。
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub skipped: SkippedStats,
}

pub struct Query {
    pub name: String,
    pub kind: Option<String>,
    pub glob: Vec<String>,
    pub exact: bool,
    pub limit: usize,
    /// 忽略目录名（小写比较）；为空时使用内置 DEFAULT_IGNORED_DIRS。
    pub ignore_dirs: Vec<String>,
}

/// 预计算查询条件，供热路径零堆分配打分。
struct PreparedQuery {
    q_lower: String,
    norm_q_lower: String,
    dot_norm_q_lower: String,
    exact: bool,
}

impl PreparedQuery {
    fn new(query: &str, exact: bool) -> Self {
        let q_lower = query.to_lowercase();
        let norm_q_lower = q_lower.replace("::", ".");
        let dot_norm_q_lower = format!(".{norm_q_lower}");
        Self { q_lower, norm_q_lower, dot_norm_q_lower, exact }
    }
}

/// 名称打分（零堆分配）：限定名全等 > 名称全等 > 限定名后缀 > 前缀 > 包含；exact 时只接受前三种。
fn score_indexed(sym: &IndexedSymbol, pq: &PreparedQuery) -> u32 {
    if sym.norm_qual_lower == pq.norm_q_lower {
        return 1000;
    }
    if sym.name_lower == pq.q_lower {
        return 900;
    }
    if sym.norm_qual_lower.ends_with(&pq.dot_norm_q_lower) {
        return 800;
    }
    if pq.exact {
        return 0;
    }
    if sym.name_lower.starts_with(&pq.q_lower) {
        return 500;
    }
    if sym.name_lower.contains(&pq.q_lower) {
        return 300;
    }
    if sym.norm_qual_lower.contains(&pq.norm_q_lower) {
        return 200;
    }
    0
}

/// 诊断开关：设置环境变量 PF_INDEXER_TRACE 时输出补齐批次耗时到 stderr（只读取一次）。
fn trace_enabled() -> bool {
    static T: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *T.get_or_init(|| std::env::var_os("PF_INDEXER_TRACE").is_some())
}

/// 文本预筛用的查询末段：小写、`::` 归一为 `.` 后取最后一个非空段。
/// 与 score() 的所有命中分支都兼容：任何命中的符号，其名字或限定名某段必含该末段。
fn prefilter_needle(query: &str) -> Option<String> {
    let q = query.to_lowercase().replace("::", ".");
    let seg = q.rsplit('.').find(|s| !s.is_empty())?;
    (seg.chars().count() >= PREFILTER_MIN_NEEDLE).then(|| seg.to_string())
}

/// 与 symbols::line_count 同口径（末尾换行不计额外一行）；推迟文件不归一化 CR，仅用于统计。
fn count_lines(text: &str) -> usize {
    if text.is_empty() {
        return 0;
    }
    let n = text.matches('\n').count();
    if text.ends_with('\n') {
        n
    } else {
        n + 1
    }
}

pub(crate) fn to_posix(root: &Path, abs: &Path) -> String {
    abs.strip_prefix(root)
        .unwrap_or(abs)
        .to_string_lossy()
        .replace('\\', "/")
}

fn normal_relative(p: &Path) -> bool {
    !p.as_os_str().is_empty() && p.components().all(|c| matches!(c, std::path::Component::Normal(_)))
}

fn join_rel_posix(root: &Path, rel_posix: &str) -> PathBuf {
    let mut out = root.to_path_buf();
    for seg in rel_posix.split('/') {
        if !seg.is_empty() {
            out.push(seg);
        }
    }
    out
}

pub(crate) fn normalized_ignore_key(ignore_dirs: &[String]) -> Vec<String> {
    let mut v: Vec<String> = ignored_set(ignore_dirs).into_iter().collect();
    v.sort();
    v
}

fn path_has_ignored_dir(root: &Path, abs: &Path, ignored: &HashSet<String>) -> bool {
    let Ok(rel) = abs.strip_prefix(root) else {
        return false;
    };
    if let Some(parent) = rel.parent() {
        for comp in parent.components() {
            if let std::path::Component::Normal(os) = comp {
                if is_ignored_dir(&os.to_string_lossy(), ignored) {
                    return true;
                }
            }
        }
    }
    false
}

pub(crate) fn mtime_ns(meta: &fs::Metadata) -> u128 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0)
}

type ListedFiles<T> = (Vec<(PathBuf, T)>, bool, SkippedStats);

/// 列出 root 下可解析的源文件（遵守忽略规则与 glob）。
/// 第三项为「被跳过的源码类文件」统计，用于把静默跳过上报给调用方。
fn list_files(
    root: &Path,
    globs: &[String],
    ignore_dirs: &[String],
) -> Result<ListedFiles<SrcLang>, String> {
    list_by(root, globs, ignore_dirs, SrcLang::from_path)
}

fn list_by<T: Send>(
    root: &Path,
    globs: &[String],
    ignore_dirs: &[String],
    classify: impl Fn(&Path) -> Option<T> + Sync,
) -> Result<ListedFiles<T>, String> {
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Mutex;
    use ignore::WalkState;

    let ignored = ignored_set(ignore_dirs);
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
    if !globs.is_empty() {
        let mut ob = OverrideBuilder::new(root);
        for g in globs {
            ob.add(g).map_err(|e| format!("glob 无效：{g}（{e}）"))?;
        }
        builder.overrides(ob.build().map_err(|e| e.to_string())?);
    }

    struct Shared<T> {
        out: Vec<(PathBuf, T)>,
        skipped: SkippedStats,
    }
    struct ThreadAcc<'a, T> {
        shared: &'a Mutex<Shared<T>>,
        out: Vec<(PathBuf, T)>,
        skipped: SkippedStats,
    }
    impl<T> Drop for ThreadAcc<'_, T> {
        fn drop(&mut self) {
            if self.out.is_empty() && self.skipped.is_empty() {
                return;
            }
            let mut guard = self.shared.lock().unwrap_or_else(|e| e.into_inner());
            guard.out.append(&mut self.out);
            for (ext, count) in std::mem::take(&mut self.skipped) {
                *guard.skipped.entry(ext).or_insert(0) += count;
            }
        }
    }

    let shared = Mutex::new(Shared { out: Vec::new(), skipped: SkippedStats::new() });
    let matched = AtomicUsize::new(0);
    let truncated = AtomicBool::new(false);
    let matched_ref = &matched;
    let truncated_ref = &truncated;
    let classify_ref = &classify;

    builder.build_parallel().run(|| {
        let mut acc = ThreadAcc { shared: &shared, out: Vec::new(), skipped: SkippedStats::new() };
        Box::new(move |entry| {
            let Ok(entry) = entry else {
                return WalkState::Continue;
            };
            if !entry.file_type().is_some_and(|t| t.is_file()) {
                return WalkState::Continue;
            }
            let Some(lang) = classify_ref(entry.path()) else {
                // 不支持的文件：只给「看起来像代码」的记账，资源文件不计入，避免淹没信号。
                if let Some(ext) = known_source_ext(entry.path()) {
                    *acc.skipped.entry(ext).or_insert(0) += 1;
                }
                return WalkState::Continue;
            };
            if matched_ref.fetch_add(1, Ordering::Relaxed) >= MAX_SCAN_FILES {
                truncated_ref.store(true, Ordering::Relaxed);
                return WalkState::Quit;
            }
            acc.out.push((entry.into_path(), lang));
            WalkState::Continue
        })
    });

    let Shared { mut out, skipped } = shared.into_inner().unwrap_or_else(|e| e.into_inner());
    out.sort_by(|a, b| a.0.cmp(&b.0));
    let mut is_truncated = truncated.load(Ordering::Relaxed);
    if out.len() > MAX_SCAN_FILES {
        out.truncate(MAX_SCAN_FILES);
        is_truncated = true;
    }
    Ok((out, is_truncated, skipped))
}

impl Cache {
    /// 打开指定 SQLite 索引库并构建带持久化能力的缓存。
    pub fn with_persist_path(db_path: &Path) -> Result<Self, String> {
        let persist = PersistIndex::open(db_path)?;
        Ok(Self {
            persist: Some(persist),
            ..Self::default()
        })
    }

    pub fn len(&self) -> usize {
        self.files.len()
    }

    pub fn watched_roots(&self) -> usize {
        self.watcher.watched_roots()
    }

    pub fn dirty_events(&self) -> u64 {
        self.watcher.dirty_events()
    }

    pub fn persisted_count(&self) -> usize {
        self.persist.as_ref().map_or(0, |p| p.persisted_count())
    }

    /// 按 root 与 needle 执行 Trigram 倒排候选预筛（供 L2 `searchText` / `references` 复用）。
    pub fn trigram_candidates(&self, root: &Path, needle: &str) -> Option<Vec<String>> {
        if needle.len() < 3 {
            return None;
        }
        let p_cands = self
            .persist
            .as_ref()
            .and_then(|p| p.trigram_candidates(root, needle));
        let root_key = normalize_root_key(root);
        let m_cands = self.mem_trigrams.trigram_candidates(&root_key, needle);
        match (p_cands, m_cands) {
            (None, None) => None,
            (Some(p), None) => Some(p),
            (None, Some(m)) => Some(m),
            (Some(mut p), Some(m)) => {
                p.extend(m);
                p.sort_unstable();
                p.dedup();
                Some(p)
            }
        }
    }

    /// 检查某相对路径是否已在指定 root 的 Trigram 索引中建档（未建档或刚失效的文件会保留扫描以杜绝假阴性）。
    pub(crate) fn has_trigram_indexed(&self, root: &Path, rel_path: &str) -> bool {
        if self
            .persist
            .as_ref()
            .is_some_and(|p| p.has_indexed_path(root, rel_path))
        {
            return true;
        }
        let root_key = normalize_root_key(root);
        self.mem_trigrams.contains_path(&root_key, rel_path)
    }

    /// 记录非持久化（如 Markdown/JSON/配置或无 DB 模式）文件的内存 Trigram 倒排，受容量保护。
    pub(crate) fn record_mem_trigrams(
        &mut self,
        root: &Path,
        items: &[(String, Option<Vec<[u8; 3]>>)],
    ) {
        if items.is_empty() {
            return;
        }
        let root_key = normalize_root_key(root);
        for (rel, tris) in items {
            self.mem_trigrams.upsert(&root_key, rel, tris.as_deref());
        }
    }

    /// 热态复用 RootInventory 全文件清单（OS 监听活跃且未截断时零目录遍历）。
    pub(crate) fn try_get_all_inventory(
        &mut self,
        root: &Path,
        ignore_dirs: &[String],
    ) -> Option<&BTreeMap<String, (PathBuf, u64)>> {
        let base = root.canonicalize().ok()?;
        let (can_skip, _) = self.sync_watch_delta(&base, ignore_dirs, InventoryKind::All);
        if !can_skip {
            return None;
        }
        let root_key = normalize_root_key(root);
        let inv = self.inventories.get(&root_key)?;
        if inv.all_truncated {
            return None;
        }
        Some(&inv.all_files)
    }

    /// 挂载 OS 监听并缓存全量文件清单（按 POSIX 相对路径有序存储）。
    pub(crate) fn store_all_inventory(
        &mut self,
        root: &Path,
        ignore_dirs: &[String],
        entries: Vec<(String, PathBuf, u64)>,
        truncated: bool,
    ) {
        let Ok(base) = root.canonicalize() else { return };
        let _ = self.watcher.watch(&base);
        let root_key = normalize_root_key(&base);
        let ignore_key = normalized_ignore_key(ignore_dirs);
        let inv = self.inventories.entry(root_key).or_default();
        if inv.ignore_key != ignore_key {
            inv.ignore_key = ignore_key;
            inv.clear_views();
        }
        inv.root_path = Some(base.clone());
        let mut files = BTreeMap::new();
        for (rel, abs, sz) in entries {
            let Ok(sub) = abs.strip_prefix(root) else { inv.clear_views(); return };
            if !normal_relative(sub) { inv.clear_views(); return; }
            files.insert(rel, (base.join(sub), sz));
        }
        inv.all_files = files;
        inv.all_truncated = truncated;
        inv.all_ready = true;
        inv.unit_dirty.clear();
        inv.unit_needs_rescan = false;
    }

    /// 为 `CodeUnitCache` 同步 OS 监听增量（返回可选全文件清单、本轮脏路径列表与监听连续性标志）。
    pub(crate) fn poll_unit_inventory(
        &mut self,
        root: &Path,
        ignore_dirs: &[String],
    ) -> (Option<Vec<(String, u64)>>, Vec<PathBuf>, bool) {
        let Ok(base) = root.canonicalize() else { return (None, Vec::new(), false) };
        let (can_skip, _) = self.sync_watch_delta(&base, ignore_dirs, InventoryKind::All);
        let is_watching = self.watcher.is_watching(&base);
        let root_key = normalize_root_key(root);
        let Some(inv) = self.inventories.get_mut(&root_key) else {
            return (None, Vec::new(), false);
        };
        // CodeUnitCache consumes paths relative to its own (possibly junction) input.
        let mut dirty = Vec::with_capacity(inv.unit_dirty.len());
        for path in inv.unit_dirty.drain() {
            match path.strip_prefix(&base) {
                Ok(sub) if normal_relative(sub) => dirty.push(root.join(sub)),
                _ => inv.unit_needs_rescan = true,
            }
        }
        let needs_rescan = std::mem::replace(&mut inv.unit_needs_rescan, false);
        let watch_intact = is_watching && !needs_rescan;
        let all = if can_skip && !inv.all_truncated {
            Some(
                inv.all_files
                    .iter()
                    .map(|(rel, (_, sz))| (rel.clone(), *sz))
                    .collect(),
            )
        } else {
            None
        };
        (all, dirty, watch_intact)
    }

    /// 当 `codeUnit` 或子 crate 扫描未填充顶层 `all_files` 时，挂载 OS 监听以持续捕获 `unit_dirty`。
    pub(crate) fn arm_unit_watch(&mut self, root: &Path, ignore_dirs: &[String]) {
        let Ok(ref root) = root.canonicalize() else { return };
        let _ = self.watcher.watch(root);
        let root_key = normalize_root_key(root);
        let ignore_key = normalized_ignore_key(ignore_dirs);
        let inv = self.inventories.entry(root_key).or_default();
        if inv.ignore_key != ignore_key {
            inv.ignore_key = ignore_key;
            inv.clear_views();
        }
        inv.root_path = Some(root.to_path_buf());
        inv.unit_dirty.clear();
        inv.unit_needs_rescan = false;
    }

    /// 触发指定 root 的持久化索引水合（若已水合则 O(1) 返回）。
    pub(crate) fn ensure_hydrated_root(&mut self, root: &Path) {
        self.ensure_hydrated(root);
    }

    /// 复用缓存中的 Outline；若未缓存或 mtime/size 变化则即时解析并回填缓存。
    pub(crate) fn get_or_parse_outline(&mut self, abs: &Path, text: &str, parser: &mut Parser) -> Option<Outline> {
        let meta = fs::metadata(abs).ok();
        let (m, s) = meta.as_ref().map(|mt| (mtime_ns(mt), mt.len())).unwrap_or((0, text.len() as u64));
        if meta.is_some() {
            if let Some(entry) = self.files.get(abs) {
                if entry.mtime_ns == m && entry.size == s {
                    return Some(entry.outline.outline.clone());
                }
            }
        }
        let lang = SrcLang::from_path(abs)?;
        let outline = lang.outline(text, parser).ok()?;
        if meta.is_some() {
            if self.files.len() >= MAX_CACHE_ENTRIES {
                self.files.clear();
            }
            self.files.insert(
                abs.to_path_buf(),
                Entry {
                    mtime_ns: m,
                    size: s,
                    outline: Arc::new(IndexedOutline::new(outline.clone())),
                },
            );
        }
        Some(outline)
    }

    /// 写后即时失效：清除内存缓存条目并在对应 root 清单中标记为脏路径，避免等待 OS 监听延迟。
    pub fn invalidate_paths(&mut self, paths: &[PathBuf]) {
        for p in paths {
            self.files.remove(p);
            self.facts.remove(p);
            self.pending.remove(p);
            let canon = p.canonicalize().ok().or_else(|| {
                // Deleted file: recover the same physical prefix via its existing parent.
                Some(p.parent()?.canonicalize().ok()?.join(p.file_name()?))
            });
            if let Some(ref c) = canon {
                self.files.remove(c);
                self.facts.remove(c);
                self.pending.remove(c);
            }
            let raw_target = canon.as_deref().unwrap_or(p.as_path());
            let clean_str = raw_target.to_string_lossy().replace('\\', "/");
            let keep_case = clean_str
                .strip_prefix("//?/")
                .unwrap_or(&clean_str)
                .trim_end_matches('/');
            let p_norm = normalize_root_key(raw_target);
            let mut trigram_evictions: Vec<(String, String)> = Vec::new();
            for (root_key, inv) in &mut self.inventories {
                let fast_rel = inv
                    .root_path
                    .as_deref()
                    .and_then(|rp| p.strip_prefix(rp).ok())
                    .map(|sub| sub.to_string_lossy().replace('\\', "/"))
                    .filter(|s| !s.is_empty());
                let prefix = format!("{root_key}/");
                if let Some(rel) = fast_rel {
                    inv.manual_dirty.insert(p.clone());
                    inv.unit_dirty.insert(p.clone());
                    trigram_evictions.push((root_key.clone(), rel));
                } else if p_norm.starts_with(&prefix) && keep_case.len() > prefix.len() {
                    inv.manual_dirty.insert(raw_target.to_path_buf());
                    inv.unit_dirty.insert(raw_target.to_path_buf());
                    let rel = keep_case[prefix.len()..].to_string();
                    trigram_evictions.push((root_key.clone(), rel));
                } else if p_norm == *root_key {
                    inv.manual_dirty.insert(p.clone());
                    inv.unit_needs_rescan = true;
                }
            }
            for (root_key, rel) in &trigram_evictions {
                self.mem_trigrams.remove(root_key, rel);
            }
            if let Some(ref mut persist) = self.persist {
                for (root_key, rel) in trigram_evictions {
                    persist.invalidate_trigram_mem(&root_key, &rel);
                }
            }
        }
    }

    pub fn clear(&mut self) {
        self.files.clear();
        self.facts.clear();
        self.active_facts_root = None;
        for path in self.touched_snapshots.drain() {
            let _ = fs::remove_file(path);
        }
        self.pending.clear();
        self.mem_trigrams.clear();
        self.inventories.clear();
        self.watcher.clear();
        if let Some(ref mut persist) = self.persist {
            let _ = persist.clear_all();
        }
    }

    pub fn pending_len(&self) -> usize {
        self.pending.len()
    }

    /// 若已启用持久化索引且该 root 尚未水合，则从 SQLite 批量加载 symbols 与 facts 到内存缓存。
    fn ensure_hydrated(&mut self, root: &Path) {
        let Some(ref mut persist) = self.persist else {
            return;
        };
        if persist.is_root_hydrated(root) {
            return;
        }
        let Ok(rows) = persist.hydrate_root(root) else {
            return;
        };
        for row in rows {
            let abs = join_rel_posix(root, &row.rel_path);
            if let Some(outline) = row.outline {
                if self.files.len() < MAX_CACHE_ENTRIES {
                    self.files.entry(abs.clone()).or_insert_with(|| Entry {
                        mtime_ns: row.mtime_ns,
                        size: row.size,
                        outline: Arc::new(IndexedOutline::new(outline)),
                    });
                }
            }
            if !row.facts_slots.is_empty() && self.facts.len() < MAX_CACHE_ENTRIES {
                let slots: Vec<FactsEntry> = row
                    .facts_slots
                    .into_iter()
                    .take(FACTS_BRIDGE_SLOTS)
                    .map(|s| FactsEntry {
                        mtime_ns: row.mtime_ns,
                        size: row.size,
                        bridge_key: s.bridge_key,
                        facts: Arc::new(s.facts),
                    })
                    .collect();
                self.facts.entry(abs).or_insert(slots);
            }
        }
    }

    /// 同步处理指定 root 的监听增量与手动失效路径。
    /// 返回 `Ok((true, dirty_paths))` 表示可复用内存清单（零 WalkBuilder），
    /// 返回 `Ok((false, empty))` 表示需要完整 WalkBuilder 重扫。
    fn sync_watch_delta(
        &mut self,
        root: &Path,
        ignore_dirs: &[String],
        kind: InventoryKind,
    ) -> (bool, HashSet<PathBuf>) {
        let root_key = normalize_root_key(root);
        let ignore_key = normalized_ignore_key(ignore_dirs);
        let is_watching = self.watcher.is_watching(root);

        let (mut view_ready, ignore_matches, manual_dirty) = match self.inventories.get_mut(&root_key) {
            Some(inv) => {
                inv.root_path = Some(root.to_path_buf());
                let ready = match kind {
                    InventoryKind::Src => inv.src_ready,
                    InventoryKind::Facts => inv.facts_ready,
                    InventoryKind::All => inv.all_ready,
                };
                let matches = inv.ignore_key == ignore_key;
                if !matches {
                    inv.clear_views();
                    (false, false, HashSet::new())
                } else if !is_watching {
                    (false, true, HashSet::new())
                } else {
                    let manual = std::mem::take(&mut inv.manual_dirty);
                    (ready, true, manual)
                }
            }
            None => return (false, HashSet::new()),
        };

        if !is_watching || !ignore_matches {
            return (false, HashSet::new());
        }
        let Some(delta) = self.watcher.take_delta(root) else {
            if let Some(inv) = self.inventories.get_mut(&root_key) {
                inv.clear_views();
            }
            return (false, HashSet::new());
        };
        if delta.needs_full_rescan {
            if let Some(inv) = self.inventories.get_mut(&root_key) {
                inv.clear_views();
            }
            return (false, HashSet::new());
        }

        let mut combined_dirty = delta.dirty_paths;
        combined_dirty.extend(manual_dirty);
        if combined_dirty.is_empty() {
            return (view_ready, HashSet::new());
        }

        // 若出现 .gitignore 变更或目录级事件，清空所有已缓存视图并回退为全量重扫
        for p in &combined_dirty {
            if !p.strip_prefix(root).is_ok_and(normal_relative) ||
                p.file_name().and_then(|n| n.to_str()) == Some(".gitignore") || p.is_dir() ||
                (p.exists() && !p.canonicalize().is_ok_and(|real| real == *p)) {
                if let Some(inv) = self.inventories.get_mut(&root_key) {
                    inv.clear_views();
                }
                return (false, HashSet::new());
            }
        }

        let ignored = ignored_set(ignore_dirs);
        let has_root_gitignore = root.join(".gitignore").is_file();
        let mut removed_rels: Vec<String> = Vec::new();
        let mut touched_rels: Vec<String> = Vec::new();
        let mut effective_dirty: HashSet<PathBuf> = HashSet::new();

        if let Some(inv) = self.inventories.get_mut(&root_key) {
            for p in combined_dirty {
                let rel = to_posix(root, &p);
                let abs = p.clone();
                if path_has_ignored_dir(root, &abs, &ignored) {
                    continue;
                }
                inv.unit_dirty.insert(abs.clone());
                self.files.remove(&abs);
                self.facts.remove(&abs);
                self.pending.remove(&abs);
                if abs != p {
                    self.files.remove(&p);
                    self.facts.remove(&p);
                    self.pending.remove(&p);
                }
                if !rel.is_empty() {
                    touched_rels.push(rel.clone());
                }
                if let Ok(meta) = fs::metadata(&abs) {
                    if meta.is_file() {
                        if inv.src_ready {
                            if let Some(lang) = SrcLang::from_path(&abs) {
                                inv.src_files.insert(abs.clone(), lang);
                            } else {
                                inv.src_files.remove(&abs);
                            }
                        }
                        if inv.facts_ready {
                            if let Some(fk) = fact_kind(&abs) {
                                inv.fact_files.insert(abs.clone(), fk);
                            } else {
                                inv.fact_files.remove(&abs);
                            }
                        }
                        if inv.all_ready && !rel.is_empty() {
                            if !inv.all_files.contains_key(&rel) && has_root_gitignore {
                                inv.all_ready = false;
                                inv.all_files.clear();
                                if kind == InventoryKind::All {
                                    view_ready = false;
                                }
                            } else {
                                inv.all_files.insert(rel, (abs.clone(), meta.len()));
                            }
                        }
                        effective_dirty.insert(abs);
                        continue;
                    }
                }
                // 文件删除或目录被移走：同步清理三套视图与前缀子路径
                let mut removed_direct = false;
                if inv.src_ready {
                    removed_direct |= inv.src_files.remove(&abs).is_some();
                }
                if inv.facts_ready {
                    removed_direct |= inv.fact_files.remove(&abs).is_some();
                }
                if inv.all_ready && !rel.is_empty() {
                    removed_direct |= inv.all_files.remove(&rel).is_some();
                }
                if removed_direct && !rel.is_empty() {
                    removed_rels.push(rel.clone());
                }
                let prefix_children: Vec<PathBuf> = inv
                    .src_files
                    .keys()
                    .chain(inv.fact_files.keys())
                    .chain(inv.all_files.values().map(|(ap, _)| ap))
                    .filter(|k| k.starts_with(&abs))
                    .cloned()
                    .collect();
                for child in prefix_children {
                    let c_rel = to_posix(root, &child);
                    inv.src_files.remove(&child);
                    inv.fact_files.remove(&child);
                    inv.all_files.remove(&c_rel);
                    self.files.remove(&child);
                    self.facts.remove(&child);
                    self.pending.remove(&child);
                    if !c_rel.is_empty() {
                        removed_rels.push(c_rel);
                    }
                }
            }
        }

        for r in &touched_rels {
            self.mem_trigrams.remove(&root_key, r);
            if let Some(ref mut persist) = self.persist {
                persist.invalidate_trigram_mem(&root_key, r);
            }
        }
        if !removed_rels.is_empty() {
            removed_rels.sort();
            removed_rels.dedup();
            for r in &removed_rels {
                self.mem_trigrams.remove(&root_key, r);
            }
            if let Some(ref mut persist) = self.persist {
                let _ = persist.remove_paths(root, &removed_rels);
            }
        }

        (view_ready, effective_dirty)
    }

    /// 空闲补齐：按字节预算取出一批待解析文件（至少 1 个），按大小降序并行解析写入缓存，返回本批完成数。
    /// - 降序：大文件先开工，小文件填满其余核，减少批尾单文件拖尾。
    /// - 可中断：`should_stop()` 为 true（有新请求到达）时，未开始的文件直接回队，解析中的文件中止后回队，
    ///   请求等待时间不再取决于最大文件。
    /// - 先移出队列再解析：解析失败的文件丢弃（下次 search 判脏会重来），不会卡住队列。
    /// - 以解析时的 metadata 为准；解析期间若文件再被修改，下次 search 会因 mtime/size 不符重新判脏。
    pub fn step_pending(&mut self, byte_budget: u64, should_stop: &(dyn Fn() -> bool + Sync)) -> usize {
        if self.pending.is_empty() {
            return 0;
        }
        let t0 = std::time::Instant::now();
        let mut chosen: Vec<(PathBuf, u64)> = Vec::new();
        let mut bytes = 0u64;
        for (p, (_, size, _)) in &self.pending {
            if !chosen.is_empty() && bytes + size > byte_budget {
                break;
            }
            bytes += size;
            chosen.push((p.clone(), *size));
        }
        chosen.sort_by(|a, b| b.1.cmp(&a.1));
        let max_size = chosen.first().map(|c| c.1).unwrap_or(0);
        let work: Vec<(PathBuf, SrcLang, u64, u8)> = chosen
            .into_iter()
            .filter_map(|(p, _)| self.pending.remove(&p).map(|(lang, size, att)| (p, lang, size, att)))
            .collect();

        enum Fill {
            Done(PathBuf, Entry),
            /// 回队：最后一项为新的已中止次数（未开始的文件不计数）。
            Requeue(PathBuf, SrcLang, u64, u8),
            Drop,
        }
        let results: Vec<Fill> = work
            .into_par_iter()
            .map_init(Parser::new, |parser, (path, lang, size, att)| {
                if should_stop() {
                    return Fill::Requeue(path, lang, size, att);
                }
                let Ok(meta) = fs::metadata(&path) else { return Fill::Drop };
                if meta.len() > MAX_FILE_BYTES {
                    return Fill::Drop;
                }
                let Ok(raw) = fs::read(&path) else { return Fill::Drop };
                let text = String::from_utf8_lossy(&raw);
                let entry = |o: Outline| Entry { mtime_ns: mtime_ns(&meta), size: meta.len(), outline: Arc::new(IndexedOutline::new(o)) };
                if att > 0 {
                    // 防饿死：已被中止过，本次不可中断，保证补齐必然结束。
                    // 代价：请求最坏等待此文件一次完整解析。
                    return match lang.outline(&text, parser) {
                        Ok(o) => Fill::Done(path, entry(o)),
                        Err(_) => Fill::Drop,
                    };
                }
                match lang.outline_cancellable(&text, parser, should_stop) {
                    Ok(Some(o)) => Fill::Done(path, entry(o)),
                    Ok(None) => Fill::Requeue(path, lang, size, att.saturating_add(1)),
                    Err(_) => Fill::Drop,
                }
            })
            .collect();

        let mut done: Vec<(PathBuf, Entry)> = Vec::new();
        let mut requeued = 0usize;
        for r in results {
            match r {
                Fill::Done(p, e) => done.push((p, e)),
                Fill::Requeue(p, lang, size, att) => {
                    requeued += 1;
                    self.pending.insert(p, (lang, size, att));
                }
                Fill::Drop => {}
            }
        }
        let n = done.len();
        if self.files.len() + n > MAX_CACHE_ENTRIES {
            self.files.clear();
        }
        for (path, entry) in done {
            self.files.insert(path, entry);
        }
        if trace_enabled() {
            eprintln!(
                "[pf-trace] batch files={} bytes={} max={} ms={:.1} requeued={} left={}",
                n + requeued,
                bytes,
                max_size,
                t0.elapsed().as_secs_f64() * 1000.0,
                requeued,
                self.pending.len()
            );
        }
        n
    }

    /// 扫描 root 下 JS 族源码与 HTML 页面的链路事实（mtime+size+桥接名缓存）。只返回非空事实的文件。
    pub fn facts(&mut self, root: &Path, globs: &[String], ignore_dirs: &[String], bridge: &[String]) -> Result<FactsResult, String> {
        if !root.is_dir() {
            return Err(format!("目录不存在：{}", root.display()));
        }
        // Cache keys already resolve junctions. Inventory paths must use that same physical root.
        let base = root.canonicalize().map_err(|e| e.to_string())?;
        let root = base.as_path();
        self.ensure_hydrated(root);
        let use_persist = self.persist.is_some();
        let snapshot_path = if use_persist { None } else { facts_snapshot_path(root) };
        if let Some(path) = &snapshot_path { self.touched_snapshots.insert(path.clone()); }
        if !use_persist {
            let root_buf = root.to_path_buf();
            if self.active_facts_root.as_ref() != Some(&root_buf) {
                self.facts = snapshot_path.as_deref().and_then(load_facts_snapshot).unwrap_or_default();
                self.active_facts_root = Some(root_buf);
            }
        }

        let (can_skip_walk, dirty_set) = if globs.is_empty() {
            self.sync_watch_delta(root, ignore_dirs, InventoryKind::Facts)
        } else {
            (false, HashSet::new())
        };

        let (files, truncated, skipped, trust_clean_cache): (Vec<(PathBuf, FactKind)>, bool, SkippedStats, bool) = if can_skip_walk {
            let root_key = normalize_root_key(root);
            let inv = &self.inventories[&root_key];
            (
                inv.fact_files.iter().map(|(p, &k)| (p.clone(), k)).collect(),
                inv.fact_truncated,
                inv.fact_skipped.clone(),
                true,
            )
        } else {
            if globs.is_empty() {
                let _ = self.watcher.watch(root);
            }
            let (listed, truncated, skipped) = list_by(root, globs, ignore_dirs, fact_kind)?;
            if globs.is_empty() {
                let root_key = normalize_root_key(root);
                let ignore_key = normalized_ignore_key(ignore_dirs);
                let inv = self.inventories.entry(root_key).or_default();
                if inv.ignore_key != ignore_key {
                    inv.ignore_key = ignore_key;
                    inv.src_ready = false;
                    inv.src_files.clear(); inv.all_ready = false; inv.all_files.clear();
                }
                inv.fact_files = listed.iter().map(|(p, k)| (p.clone(), *k)).collect();
                inv.fact_truncated = truncated;
                inv.fact_skipped = skipped.clone();
                inv.facts_ready = true;
            }
            (listed, truncated, skipped, false)
        };

        let scanned = files.len();
        let bridge_key = serde_json::to_string(bridge).expect("string array is serializable");
        let mut fresh = Vec::with_capacity(files.len());
        let mut dirty_source: Vec<(PathBuf, FactKind, u128, u64)> = Vec::new();
        let mut binary_paths: Vec<PathBuf> = Vec::new();

        for (path, kind) in files {
            if matches!(kind, FactKind::Binary) {
                if fs::metadata(&path).is_ok() {
                    binary_paths.push(path);
                }
                continue;
            }
            // watcher 活跃且未报告该文件变更：直接复用缓存，跳过磁盘 stat
            if trust_clean_cache && !dirty_set.contains(&path) {
                if let Some(entries) = self.facts.get_mut(&path) {
                    if let Some(i) = entries.iter().position(|entry| entry.bridge_key == bridge_key) {
                        let entry = entries.remove(i);
                        fresh.push((path, entry.facts.clone()));
                        entries.push(entry);
                        continue;
                    }
                }
            }
            let Ok(meta) = fs::metadata(&path) else { continue };
            if meta.len() > MAX_FILE_BYTES {
                continue;
            }
            let (m, s) = (mtime_ns(&meta), meta.len());
            if let Some(entries) = self.facts.get_mut(&path) {
                entries.retain(|entry| entry.mtime_ns == m && entry.size == s);
                if let Some(i) = entries.iter().position(|entry| entry.bridge_key == bridge_key) {
                    let entry = entries.remove(i);
                    fresh.push((path, entry.facts.clone()));
                    entries.push(entry);
                    continue;
                }
            }
            dirty_source.push((path, kind, m, s));
        }

        let parsed: Vec<(PathBuf, FactsEntry, &'static str, Option<Outline>, Option<Vec<[u8; 3]>>)> = dirty_source
            .into_par_iter()
            .map_init(Parser::new, |parser, (path, kind, m, s)| {
                let bytes = fs::read(&path).ok()?;
                let text = String::from_utf8_lossy(&bytes);
                let (facts, lang_name, outline_opt) = match kind {
                    FactKind::Source(lang) => {
                        let (f, o) = extract_facts_with_outline(lang, &text, parser, bridge, Some(&path)).ok()?;
                        (f, lang.name(), Some(o))
                    }
                    FactKind::Html => (html_facts(&text, parser, bridge), "html", None),
                    FactKind::Binary => return None,
                };
                let trigrams = if use_persist { extract_trigrams(&text) } else { None };
                let facts = serde_json::to_value(facts).expect("AST facts are JSON serializable");
                Some((path, FactsEntry { mtime_ns: m, size: s, bridge_key: bridge_key.clone(), facts: Arc::new(facts) }, lang_name, outline_opt, trigrams))
            })
            .flatten()
            .collect();
        let parsed_count = parsed.len();
        if self.facts.len() + parsed_count > MAX_CACHE_ENTRIES {
            self.facts.clear();
        }
        if self.files.len() + parsed_count > MAX_CACHE_ENTRIES {
            self.files.clear();
        }
        let mut to_persist: Vec<PersistUpsert> = Vec::with_capacity(if use_persist { parsed_count } else { 0 });
        for (path, entry, lang_name, outline_opt, trigrams) in parsed {
            let (m, s) = (entry.mtime_ns, entry.size);
            if let Some(ref o) = outline_opt {
                self.pending.remove(&path);
                self.files.insert(
                    path.clone(),
                    Entry {
                        mtime_ns: m,
                        size: s,
                        outline: Arc::new(IndexedOutline::new(o.clone())),
                    },
                );
            }
            fresh.push((path.clone(), entry.facts.clone()));
            let entries = self.facts.entry(path.clone()).or_default();
            if entries.len() >= FACTS_BRIDGE_SLOTS {
                entries.remove(0);
            }
            entries.push(entry);
            if use_persist {
                let slots: Vec<PersistedFactsSlot> = entries
                    .iter()
                    .map(|e| PersistedFactsSlot {
                        bridge_key: e.bridge_key.clone(),
                        facts: (*e.facts).clone(),
                    })
                    .collect();
                to_persist.push(PersistUpsert {
                    rel_path: to_posix(root, &path),
                    mtime_ns: m,
                    size: s,
                    lang: lang_name.to_string(),
                    outline: outline_opt,
                    facts_slots: Some(slots),
                    trigrams: Some(trigrams),
                });
            }
        }

        if !to_persist.is_empty() {
            if let Some(ref mut persist) = self.persist {
                let _ = persist.upsert_batch(root, &to_persist);
            }
        }

        if parsed_count > 0 && !use_persist {
            if let Some(path) = &snapshot_path { let _ = save_facts_snapshot(path, &self.facts); }
        }

        // 并行提取二进制文件事实 (导出符号与依赖库)
        let binary_files: Vec<BinaryFactsFile> = binary_paths
            .into_par_iter()
            .filter_map(|path| {
                let meta = binary::parse_binary(&path).ok()?;
                Some(BinaryFactsFile {
                    path: to_posix(root, &path),
                    format: meta.format,
                    architecture: meta.architecture,
                    exports: meta.symbols.into_iter().map(|s| s.name).collect(),
                    imports: meta.imports.into_iter().map(|i| i.library).collect(),
                })
            })
            .collect();

        // 保留无出边孤立源文件作为合法图顶点（Vertex），确保反向被依赖能正确解析到目标文件
        let mut out: Vec<FactsFile> = fresh
            .into_iter()
            .map(|(p, facts)| FactsFile { path: to_posix(root, &p), facts })
            .collect();
        out.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(FactsResult { files: out, binary_files, scanned, parsed: parsed_count, truncated, skipped })
    }

    pub fn search(&mut self, root: &Path, q: &Query) -> Result<SearchResult, String> {
        if !root.is_dir() {
            return Err(format!("目录不存在：{}", root.display()));
        }
        let base = root.canonicalize().map_err(|e| e.to_string())?;
        let root = base.as_path();
        self.ensure_hydrated(root);
        let use_persist = self.persist.is_some();

        let (can_skip_walk, dirty_set) = if q.glob.is_empty() {
            self.sync_watch_delta(root, &q.ignore_dirs, InventoryKind::Src)
        } else {
            (false, HashSet::new())
        };

        let (files, truncated, skipped, trust_clean_cache): (Vec<(PathBuf, SrcLang)>, bool, SkippedStats, bool) = if can_skip_walk {
            let root_key = normalize_root_key(root);
            let inv = &self.inventories[&root_key];
            (
                inv.src_files.iter().map(|(p, &l)| (p.clone(), l)).collect(),
                inv.src_truncated,
                inv.src_skipped.clone(),
                true,
            )
        } else {
            if q.glob.is_empty() {
                let _ = self.watcher.watch(root);
            }
            let (listed, truncated, skipped) = list_files(root, &q.glob, &q.ignore_dirs)?;
            if q.glob.is_empty() {
                let root_key = normalize_root_key(root);
                let ignore_key = normalized_ignore_key(&q.ignore_dirs);
                let inv = self.inventories.entry(root_key).or_default();
                if inv.ignore_key != ignore_key {
                    inv.ignore_key = ignore_key;
                    inv.facts_ready = false;
                    inv.fact_files.clear(); inv.all_ready = false; inv.all_files.clear();
                }
                inv.src_files = listed.iter().map(|(p, l)| (p.clone(), *l)).collect();
                inv.src_truncated = truncated;
                inv.src_skipped = skipped.clone();
                inv.src_ready = true;
            }
            (listed, truncated, skipped, false)
        };
        let scanned = files.len();

        // 1) 按 mtime+size 判定哪些需要（重新）解析；watcher 活跃且未标脏的文件跳过 stat 直接命中缓存
        let mut fresh: Vec<(PathBuf, Arc<IndexedOutline>)> = Vec::with_capacity(files.len());
        let mut dirty: Vec<(PathBuf, SrcLang, u128, u64)> = Vec::new();
        for (path, lang) in files {
            if trust_clean_cache && !dirty_set.contains(&path) {
                if let Some(e) = self.files.get(&path) {
                    fresh.push((path, e.outline.clone()));
                    continue;
                }
            }
            let Ok(meta) = fs::metadata(&path) else { continue };
            if meta.len() > MAX_FILE_BYTES {
                continue;
            }
            let (m, s) = (mtime_ns(&meta), meta.len());
            match self.files.get(&path) {
                Some(e) if e.mtime_ns == m && e.size == s => fresh.push((path, e.outline.clone())),
                _ => dirty.push((path, lang, m, s)),
            }
        }

        // 2) 并行处理脏文件（每线程一个 Parser）。
        //    脏文件较多且查询末段足够长时启用文本预筛：符号名必以原文出现在所在文件
        //    （VCP 全库 77k 符号实测无例外），不含末段的文件不可能命中 → 推迟到空闲补齐，召回不变。
        let needle = prefilter_needle(&q.name).filter(|_| dirty.len() > PREFILTER_MIN_DIRTY);
        let needle_ref = needle.as_deref();
        let outcomes: Vec<(PathBuf, DirtyOutcome, Option<Option<Vec<[u8; 3]>>>)> = dirty
            .into_par_iter()
            .map_init(Parser::new, |parser, (path, lang, m, s)| {
                let bytes = fs::read(&path).ok()?;
                let text = String::from_utf8_lossy(&bytes);
                if let Some(nd) = needle_ref {
                    if !text.to_lowercase().contains(nd) {
                        return Some((path, DirtyOutcome::Deferred { lang, size: s, lines: count_lines(&text) }, None));
                    }
                }
                let o = lang.outline(&text, parser).ok()?;
                let tris = if use_persist { Some(extract_trigrams(&text)) } else { None };
                Some((path, DirtyOutcome::Parsed(Entry { mtime_ns: m, size: s, outline: Arc::new(IndexedOutline::new(o)) }), tris))
            })
            .flatten()
            .collect();
        let mut parsed: Vec<(PathBuf, Entry, Option<Option<Vec<[u8; 3]>>>)> = Vec::with_capacity(outcomes.len());
        let mut deferred_lines = 0usize;
        for (path, oc, tris) in outcomes {
            match oc {
                DirtyOutcome::Parsed(entry) => {
                    self.pending.remove(&path);
                    parsed.push((path, entry, tris));
                }
                DirtyOutcome::Deferred { lang, size, lines } => {
                    deferred_lines += lines;
                    if self.pending.len() < MAX_CACHE_ENTRIES {
                        self.pending.insert(path, (lang, size, 0));
                    }
                }
            }
        }
        let parsed_count = parsed.len();
        if self.files.len() + parsed_count > MAX_CACHE_ENTRIES {
            self.files.clear();
        }
        let mut to_persist: Vec<PersistUpsert> = Vec::with_capacity(if use_persist { parsed_count } else { 0 });
        for (path, entry, tris) in parsed {
            if use_persist {
                to_persist.push(PersistUpsert {
                    rel_path: to_posix(root, &path),
                    mtime_ns: entry.mtime_ns,
                    size: entry.size,
                    lang: entry.outline.outline.lang.to_string(),
                    outline: Some(entry.outline.outline.clone()),
                    facts_slots: None,
                    trigrams: tris,
                });
            }
            fresh.push((path.clone(), entry.outline.clone()));
            self.files.insert(path, entry);
        }
        if !to_persist.is_empty() {
            if let Some(ref mut persist) = self.persist {
                let _ = persist.upsert_batch(root, &to_persist);
            }
        }

        let lines = fresh.iter().map(|(_, o)| o.outline.line_count).sum::<usize>() + deferred_lines;

        // 3) 零分配打分
        let kind = q.kind.as_ref().map(|k| k.to_lowercase());
        let pq = PreparedQuery::new(&q.name, q.exact);
        let mut hits = Vec::new();
        for (path, o) in &fresh {
            for (sym, idx) in o.outline.symbols.iter().zip(&o.indexed) {
                if let Some(k) = &kind {
                    if sym.kind != k.as_str() {
                        continue;
                    }
                }
                let sc = score_indexed(idx, &pq);
                if sc > 0 {
                    hits.push(Hit { path: to_posix(root, path), lang: o.outline.lang, score: sc, symbol: sym.clone() });
                }
            }
        }
        hits.sort_by(|a, b| {
            b.score
                .cmp(&a.score)
                .then(a.symbol.depth.cmp(&b.symbol.depth))
                .then(a.path.cmp(&b.path))
                .then(a.symbol.start.cmp(&b.symbol.start))
        });
        let total = hits.len();
        hits.truncate(q.limit.max(1));
        Ok(SearchResult { hits, total, scanned, parsed: parsed_count, lines, truncated, pending: self.pending.len(), skipped })
    }
}
#[cfg(test)]
mod prefilter_tests {
    use super::*;

    fn query(name: &str) -> Query {
        Query { name: name.to_string(), kind: None, glob: Vec::new(), exact: false, limit: 50, ignore_dirs: Vec::new() }
    }

    fn write_files(dir: &Path, n: usize) {
        for i in 0..n {
            let body = if i == 0 {
                "function targetHandler() {\n  return 1;\n}\n".to_string()
            } else {
                format!("function other{i}() {{\n  return {i};\n}}\n")
            };
            fs::write(dir.join(format!("f{i}.js")), body).unwrap();
        }
    }

    #[test]
    fn prefilter_defers_non_candidates_and_idle_fill_completes_cache() {
        let dir = tempfile::tempdir().expect("tempdir");
        let n = PREFILTER_MIN_DIRTY + 6;
        write_files(dir.path(), n);
        let mut cache = Cache::default();

        let r = cache.search(dir.path(), &query("targetHandler")).unwrap();
        assert_eq!(r.total, 1);
        assert_eq!(r.parsed, 1);
        assert_eq!(r.pending, n - 1);
        assert_eq!(r.lines, n * 3);

        // 有请求到达：本批全部回队，不丢文件
        let before = cache.pending_len();
        assert_eq!(cache.step_pending(1 << 20, &|| true), 0);
        assert_eq!(cache.pending_len(), before, "中止的文件必须回队");

        while cache.step_pending(4096, &|| false) > 0 {}
        assert_eq!(cache.pending_len(), 0);

        let r2 = cache.search(dir.path(), &query("other")).unwrap();
        assert_eq!(r2.parsed, 0, "补齐后应全部命中缓存");
        assert_eq!(r2.total, n - 1);
        assert_eq!(r2.pending, 0);
    }

    #[test]
    fn short_query_parses_everything() {
        let dir = tempfile::tempdir().expect("tempdir");
        let n = PREFILTER_MIN_DIRTY + 6;
        write_files(dir.path(), n);
        let mut cache = Cache::default();
        let r = cache.search(dir.path(), &query("ta")).unwrap();
        assert_eq!(r.parsed, n);
        assert_eq!(r.pending, 0);
    }

    #[test]
    fn qualified_query_uses_last_segment() {
        assert_eq!(prefilter_needle("Store::put_blob").as_deref(), Some("put_blob"));
        assert_eq!(prefilter_needle("Store.").as_deref(), Some("store"));
        assert_eq!(prefilter_needle("a.ui"), None);
    }
}


#[cfg(test)]
mod facts_snapshot_tests {
    use super::*;

    #[test]
    fn facts_snapshot_roundtrip_replace_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        let snapshot = dir.path().join("facts.json");
        let source = dir.path().join("file.js");
        let entry = FactsEntry {
            mtime_ns: 1_789_123_456_789_000_001,
            size: 1,
            bridge_key: "[]".into(),
            facts: Arc::new(serde_json::json!({"kind":"javascript", "exports":["f"]})),
        };
        let serialized = serde_json::to_value(FactsFile { path: "file.js".into(), facts: entry.facts.clone() }).unwrap();
        assert_eq!(serialized, serde_json::json!({"path":"file.js", "kind":"javascript", "exports":["f"]}));
        let mut entries = HashMap::from([(source.clone(), vec![entry])]);
        save_facts_snapshot(&snapshot, &entries).unwrap();
        let loaded = load_facts_snapshot(&snapshot).unwrap();
        assert_eq!(loaded[&source][0].mtime_ns, entries[&source][0].mtime_ns);
        assert_eq!(loaded[&source][0].facts, entries[&source][0].facts);
        entries.clear();
        save_facts_snapshot(&snapshot, &entries).unwrap();
        assert!(load_facts_snapshot(&snapshot).unwrap().is_empty());
        fs::write(&snapshot, br#"{"version":0,"entries":{}}"#).unwrap();
        assert!(load_facts_snapshot(&snapshot).is_none());
        let mut cache = Cache::default();
        cache.touched_snapshots.insert(snapshot.clone());
        cache.clear();
        assert!(!snapshot.exists());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    }
}

#[cfg(test)]
mod srclang_tests {
    use super::*;

    fn q(name: &str) -> Query {
        Query { name: name.to_string(), kind: None, glob: Vec::new(), exact: false, limit: 50, ignore_dirs: Vec::new() }
    }

    #[test]
    fn search_recalls_symbols_in_geomtry_languages() {
        let dir = tempfile::tempdir().expect("tempdir");
        std::fs::write(dir.path().join("deploy.ps1"), "function Get-Foo {\n    return 1\n}\n").unwrap();
        std::fs::write(dir.path().join("build.sh"), "build_all() {\n    make\n}\n").unwrap();
        std::fs::write(dir.path().join("shader.wgsl"), "fn vs_main() {\n    return;\n}\n").unwrap();

        let mut cache = Cache::default();

        let r = cache.search(dir.path(), &q("Get-Foo")).unwrap();
        assert_eq!(r.total, 1, "ps1 函数应被召回");
        assert_eq!(r.hits[0].symbol.qualified, "Get-Foo");
        assert_eq!(r.hits[0].symbol.kind, "function");

        let r = cache.search(dir.path(), &q("build_all")).unwrap();
        assert_eq!(r.total, 1, "sh 函数应被召回");

        let r = cache.search(dir.path(), &q("vs_main")).unwrap();
        assert_eq!(r.total, 1, "wgsl 函数应被召回");
    }

    #[test]
    fn ignores_dot_forge_and_keeps_parallel_scan_deterministic() {
        let dir = tempfile::tempdir().expect("tempdir");
        fs::create_dir_all(dir.path().join(".forge/worktree")).unwrap();
        fs::write(dir.path().join(".forge/worktree/hidden.js"), "function hiddenForgeFn() {}\n").unwrap();
        fs::write(dir.path().join("b.js"), "function visibleB() {}\n").unwrap();
        fs::write(dir.path().join("a.js"), "function visibleA() {}\n").unwrap();

        let (files1, trunc1, _) = list_files(dir.path(), &[], &[]).unwrap();
        let (files2, trunc2, _) = list_files(dir.path(), &[], &[]).unwrap();
        assert!(!trunc1 && !trunc2);
        let rels1: Vec<String> = files1.iter().map(|(p, _)| to_posix(dir.path(), p)).collect();
        let rels2: Vec<String> = files2.iter().map(|(p, _)| to_posix(dir.path(), p)).collect();
        assert_eq!(rels1, vec!["a.js", "b.js"]);
        assert_eq!(rels1, rels2);

        let mut cache = Cache::default();
        assert_eq!(cache.search(dir.path(), &q("hiddenForgeFn")).unwrap().total, 0);
        assert_eq!(cache.search(dir.path(), &q("visibleA")).unwrap().total, 1);
    }

    #[test]
    fn persist_hydration_skips_reparse_and_populates_trigrams() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path().join("repo");
        let db = dir.path().join("idx.db");
        fs::create_dir_all(&repo).unwrap();
        fs::write(repo.join("alpha.js"), "function alphaHydrate() { return 42; }\n").unwrap();
        fs::write(repo.join("beta.js"), "function betaHydrate() { return 99; }\n").unwrap();

        {
            let mut cache = Cache::with_persist_path(&db).unwrap();
            let r1 = cache.search(&repo, &q("alphaHydrate")).unwrap();
            assert_eq!(r1.total, 1);
            assert_eq!(r1.parsed, 2);
            assert_eq!(cache.persisted_count(), 2);
            assert_eq!(
                cache.trigram_candidates(&repo, "betaHydrate"),
                Some(vec!["beta.js".to_string()])
            );
        }

        // 冷启动新 Cache：从 SQLite 水合后应零重解析
        let mut cache2 = Cache::with_persist_path(&db).unwrap();
        let r2 = cache2.search(&repo, &q("betaHydrate")).unwrap();
        assert_eq!(r2.total, 1);
        assert_eq!(r2.parsed, 0, "水合后未变更文件应零 Tree-sitter 重解析");
        assert_eq!(
            cache2.trigram_candidates(&repo, "alphaHydrate"),
            Some(vec!["alpha.js".to_string()])
        );
    }

    #[test]
    fn physical_inventory_preserves_relative_paths_across_aliases() {
        let dir = tempfile::tempdir().unwrap();
        let repo = dir.path().join("repo");
        fs::create_dir(&repo).unwrap();
        let alias = dir.path().join("alias");
        #[cfg(windows)]
        assert!(std::process::Command::new("cmd").args(["/d", "/c", "mklink", "/J"])
            .arg(&alias).arg(&repo).output().unwrap().status.success());
        #[cfg(unix)]
        std::os::unix::fs::symlink(&repo, &alias).unwrap();
        let a = alias.join("a.js");
        fs::write(&a, "function firstAlias() {}").unwrap();
        let mut cache = Cache::with_persist_path(&dir.path().join("idx.db")).unwrap();
        cache.store_all_inventory(&alias, &[], vec![("a.js".into(),a.clone(),24)],false);
        for root in [&alias, &repo, &alias, &repo] {
            let facts = cache.facts(root, &[], &[], &[]).unwrap();
            assert_eq!(facts.files[0].path, "a.js");
            assert_eq!(cache.search(root, &q("firstAlias")).unwrap().hits[0].path, "a.js");
        }
        fs::write(&a, "function otherAlias() {}").unwrap();
        cache.invalidate_paths(std::slice::from_ref(&a));
        assert_eq!(cache.search(&repo, &q("otherAlias")).unwrap().hits[0].path, "a.js");
        let (_, dirty, intact) = cache.poll_unit_inventory(&alias, &[]);
        if intact { assert!(dirty.contains(&a)); }
        fs::remove_file(&a).unwrap();
        cache.invalidate_paths(&[a]);
        assert!(cache.facts(&repo, &[], &[], &[]).unwrap().files.is_empty());
        assert!(cache.search(&alias, &q("otherAlias")).unwrap().hits.is_empty());
        if let Some(all) = cache.try_get_all_inventory(&repo, &[]) { assert!(all.is_empty()); }
    }

    #[test]
    fn invalidate_paths_forces_incremental_reparse_only_for_dirty_file() {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path().join("repo");
        let db = dir.path().join("idx.db");
        fs::create_dir_all(&repo).unwrap();
        let a = repo.join("a.js");
        let b = repo.join("b.js");
        fs::write(&a, "function oldAlpha() {}\n").unwrap();
        fs::write(&b, "function stableBeta() {}\n").unwrap();

        let mut cache = Cache::with_persist_path(&db).unwrap();
        assert_eq!(cache.search(&repo, &q("oldAlpha")).unwrap().total, 1);

        // 修改 a.js 并显式通知失效，b.js 不变
        fs::write(&a, "function newAlpha() {}\n").unwrap();
        cache.invalidate_paths(&[a.clone()]);

        let r = cache.search(&repo, &q("newAlpha")).unwrap();
        assert_eq!(r.total, 1);
        assert_eq!(r.parsed, 1, "仅脏文件应触发重解析");
        assert_eq!(cache.search(&repo, &q("oldAlpha")).unwrap().total, 0);
        assert_eq!(cache.search(&repo, &q("stableBeta")).unwrap().total, 1);
    }

    #[cfg(windows)]
    #[test]
    fn os_watcher_dirty_path_incrementally_refreshes_cache() {
        use std::time::{Duration, Instant};

        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path().join("repo");
        let db = dir.path().join("watch.index.db");
        fs::create_dir_all(&repo).unwrap();
        let a = repo.join("a.js");
        let b = repo.join("b.js");
        fs::write(&a, "function beforeWatch() {}\n").unwrap();
        fs::write(&b, "function untouchedFile() {}\n").unwrap();

        let mut cache = Cache::with_persist_path(&db).unwrap();
        let r0 = cache.search(&repo, &q("beforeWatch")).unwrap();
        assert_eq!(r0.total, 1);
        assert_eq!(cache.watched_roots(), 1);

        // 外部直接落盘修改 a.js（不调用 invalidate_paths），由 OS watcher 捕获脏路径
        fs::write(&a, "function afterWatch() {}\n").unwrap();

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut refreshed = false;
        while Instant::now() < deadline {
            let r = cache.search(&repo, &q("afterWatch")).unwrap();
            if r.total == 1 {
                assert_eq!(r.parsed, 1, "OS 监听增量刷新应只重解析脏文件");
                assert_eq!(cache.search(&repo, &q("beforeWatch")).unwrap().total, 0);
                assert_eq!(cache.search(&repo, &q("untouchedFile")).unwrap().total, 1);
                refreshed = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(refreshed, "OS 监听应在 2 秒内驱动 Cache 增量刷新");
    }

    #[test]
    fn facts_populates_outline_and_persists_zero_reparse_on_search() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("dual.index.db");
        let repo = dir.path().join("repo");
        fs::create_dir_all(&repo).unwrap();
        fs::write(
            repo.join("mod_a.js"),
            "// header\r\nexport function dualTrackAlpha() { return 1; }\r\n",
        )
        .unwrap();
        fs::write(
            repo.join("lib.rs"),
            "pub fn dual_track_rust() -> i32 {\r\n    42\r\n}\r\n",
        )
        .unwrap();

        let mut cache = Cache::with_persist_path(&db).unwrap();
        let fr = cache.facts(&repo, &[], &[], &[]).unwrap();
        assert_eq!(fr.parsed, 2);

        // 紧接着查符号：应当 100% 命中刚由 facts 同步写入的 Outline 缓存（parsed == 0）
        let sr1 = cache.search(&repo, &q("dualTrackAlpha")).unwrap();
        assert_eq!(sr1.total, 1);
        assert_eq!(sr1.parsed, 0, "facts 已单次解析回填 Outline，search 不应二次重解析");
        let sr2 = cache.search(&repo, &q("dual_track_rust")).unwrap();
        assert_eq!(sr2.total, 1);
        assert_eq!(sr2.parsed, 0);
        drop(cache);

        // 冷重启水合：PersistUpsert 已同时落盘 symbols_json，新实例同样零重解析
        let mut cold_cache = Cache::with_persist_path(&db).unwrap();
        let sr_cold = cold_cache.search(&repo, &q("dualTrackAlpha")).unwrap();
        assert_eq!(sr_cold.total, 1);
        assert_eq!(sr_cold.parsed, 0, "持久化双轨合流后冷启动水合亦应零重解析");
    }
}