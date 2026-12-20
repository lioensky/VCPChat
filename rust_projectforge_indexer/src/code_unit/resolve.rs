//! Safe, bounded cross-file module and re-export resolution for `code_unit`.
//! Supports JS/TS/TSX (including NodeNext `.js -> .ts` fallback & CJS), Python, and Rust.
use serde::Serialize;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use tree_sitter::{Node, Parser};

use crate::lang::{Lang, JS_EXTS_TS_FIRST};
pub(crate) use crate::path_util::{
    normalize_rel_strict as normalize_rel, posix_dirname, posix_join_strict as join_rel,
};

const MAX_CACHE_FILES: usize = 256;
const MAX_EXISTS_CACHE: usize = 4096;
const MAX_RESOLVED_CACHE: usize = 2048;
const MAX_FILE_BYTES: usize = 512 * 1024;
const MAX_REEXPORT_HOPS: usize = 6;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetRef {
    pub file: String,
    pub symbol: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub via: Vec<String>,
    /// Whether the terminal target file was statically verified to define/export `symbol`.
    #[serde(skip)]
    pub verified: bool,
    /// Whether resolution traversed at least one wildcard re-export (`export *` / `pub use *`).
    #[serde(skip)]
    pub wildcard: bool,
    /// Whether an explicit re-export or export clause renamed the symbol along the chain.
    #[serde(skip)]
    pub renamed: bool,
}

impl TargetRef {
    pub fn new(file: String, symbol: String, via: Vec<String>, verified: bool) -> Self {
        Self {
            file,
            symbol,
            via,
            verified,
            wildcard: false,
            renamed: false,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CallResolutionKind {
    SameFileBinding,
    ImportDirect,
    ImportAlias,
    ImportDefault,
    NamespaceMember,
    InlineRequire,
    ScopedPath,
    UseScopedPath,
}

impl CallResolutionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SameFileBinding => "same-file-binding",
            Self::ImportDirect => "import-direct",
            Self::ImportAlias => "import-alias",
            Self::ImportDefault => "import-default",
            Self::NamespaceMember => "namespace-member",
            Self::InlineRequire => "inline-require",
            Self::ScopedPath => "scoped-path",
            Self::UseScopedPath => "use-scoped-path",
        }
    }
}

/// Construct factual, non-fabricated `(resolution, evidence)` metadata for a statically resolved call.
pub fn build_call_match(
    kind: CallResolutionKind,
    target: &TargetRef,
    syntax_tag: Option<&'static str>,
    local_aliased: bool,
) -> (&'static str, Vec<&'static str>) {
    let mut ev: Vec<&'static str> = Vec::with_capacity(7);
    if let Some(tag) = syntax_tag {
        ev.push(tag);
    }
    match kind {
        CallResolutionKind::SameFileBinding | CallResolutionKind::ImportDirect => {
            ev.push("lexical-binding");
        }
        CallResolutionKind::ImportAlias => {
            ev.push("lexical-binding");
            ev.push("alias");
        }
        CallResolutionKind::ImportDefault => {
            ev.push("lexical-binding");
            ev.push("default-export");
        }
        CallResolutionKind::NamespaceMember => {
            ev.push("lexical-binding");
            ev.push("member-access");
            if local_aliased {
                ev.push("alias");
            }
        }
        CallResolutionKind::InlineRequire => {
            ev.push("member-access");
        }
        CallResolutionKind::ScopedPath => {
            ev.push("scoped-path");
        }
        CallResolutionKind::UseScopedPath => {
            ev.push("lexical-binding");
            ev.push("scoped-path");
            if local_aliased {
                ev.push("alias");
            }
        }
    }
    if !target.via.is_empty() {
        ev.push("reexport-chain");
    }
    if target.wildcard {
        ev.push("wildcard-reexport");
    }
    if target.renamed {
        ev.push("reexport-alias");
    }
    if target.verified {
        ev.push("def-verified");
    } else {
        ev.push("def-unverified");
    }
    (kind.as_str(), ev)
}

#[derive(Default)]
struct JsFileExports {
    /// `alias -> (spec, orig)` for explicit ESM/CJS re-exports (`orig == "*"` for `export * as ns`)
    reexports: HashMap<String, (String, String)>,
    /// `exported_name -> local_symbol_name` for local definitions / exports
    locals: HashMap<String, String>,
    /// `export * from spec`
    wildcards: Vec<String>,
    /// `module.exports = require(spec)`
    cjs_passthrough: Option<String>,
}

#[derive(Default)]
struct PyFileExports {
    defined: HashSet<String>,
    from_imports: Vec<(String, Vec<(String, String)>)>,
}

#[derive(Default)]
struct RustFileExports {
    defined: HashSet<String>,
    pub_reexports: Vec<(String, String)>,
    pub_wildcards: Vec<String>,
}

pub struct ResolveCtx {
    root: Option<PathBuf>,
    canon_root: Option<PathBuf>,
    virtual_files: HashMap<String, String>,
    cache: RefCell<HashMap<String, Option<String>>>,
    exists_cache: RefCell<HashMap<String, bool>>,
    resolved_cache: RefCell<HashMap<(u8, String, String, String), Option<TargetRef>>>,
    js_exports_cache: RefCell<HashMap<String, Option<Rc<JsFileExports>>>>,
    py_exports_cache: RefCell<HashMap<String, Option<Rc<PyFileExports>>>>,
    rust_exports_cache: RefCell<HashMap<String, Option<Rc<RustFileExports>>>>,
    observed_interfaces: RefCell<HashMap<String, [u8; 32]>>,
    parser: RefCell<Parser>,
}

impl ResolveCtx {
    pub fn from_root(root: PathBuf) -> Self {
        let canon_root = fs::canonicalize(&root).ok();
        Self {
            root: Some(root),
            canon_root,
            virtual_files: HashMap::new(),
            cache: RefCell::new(HashMap::new()),
            exists_cache: RefCell::new(HashMap::new()),
            resolved_cache: RefCell::new(HashMap::new()),
            js_exports_cache: RefCell::new(HashMap::new()),
            py_exports_cache: RefCell::new(HashMap::new()),
            rust_exports_cache: RefCell::new(HashMap::new()),
            observed_interfaces: RefCell::new(HashMap::new()),
            parser: RefCell::new(Parser::new()),
        }
    }

    #[cfg(test)]
    pub fn from_virtual<I, K, V>(files: I) -> Self
    where
        I: IntoIterator<Item = (K, V)>,
        K: Into<String>,
        V: Into<String>,
    {
        let mut virtual_files = HashMap::new();
        for (k, v) in files {
            if let Some(norm) = normalize_rel(&k.into()) {
                virtual_files.insert(norm, v.into());
            }
        }
        Self {
            root: None,
            canon_root: None,
            virtual_files,
            cache: RefCell::new(HashMap::new()),
            exists_cache: RefCell::new(HashMap::new()),
            resolved_cache: RefCell::new(HashMap::new()),
            js_exports_cache: RefCell::new(HashMap::new()),
            py_exports_cache: RefCell::new(HashMap::new()),
            rust_exports_cache: RefCell::new(HashMap::new()),
            observed_interfaces: RefCell::new(HashMap::new()),
            parser: RefCell::new(Parser::new()),
        }
    }

    #[allow(dead_code)]
    pub fn with_overlay(mut self, rel: &str, text: String) -> Self {
        if let Some(norm) = normalize_rel(rel) {
            self.virtual_files.insert(norm, text);
        }
        self
    }

    pub fn set_overlay(&mut self, rel: &str, text: String) {
        if let Some(norm) = normalize_rel(rel) {
            self.invalidate_file(&norm);
            self.virtual_files.insert(norm, text);
        }
    }

    pub fn clear_overlays(&mut self) {
        if !self.virtual_files.is_empty() {
            let keys: Vec<String> = self.virtual_files.keys().cloned().collect();
            self.virtual_files.clear();
            for k in keys {
                self.invalidate_file(&k);
            }
        }
    }

    /// Evicts single-file text and export AST caches without dropping cross-file `resolved_cache`
    /// (used by Early-Cutoff when `interface_hash` is unchanged).
    pub fn invalidate_file(&self, rel: &str) {
        if let Some(norm) = normalize_rel(rel) {
            self.cache.borrow_mut().remove(&norm);
            self.js_exports_cache.borrow_mut().remove(&norm);
            self.py_exports_cache.borrow_mut().remove(&norm);
            self.rust_exports_cache.borrow_mut().remove(&norm);
        }
    }

    /// Clears cross-file target resolution cache (and `exists_cache` when the file set changed).
    pub fn clear_resolutions(&self, clear_exists: bool) {
        self.resolved_cache.borrow_mut().clear();
        if clear_exists {
            self.exists_cache.borrow_mut().clear();
        }
    }

    /// Seeds freshly read disk file text into the bounded text/existence cache to avoid immediate double reads.
    pub fn seed_file_text(&self, rel: &str, text: String) {
        let Some(norm) = normalize_rel(rel) else {
            return;
        };
        if self.virtual_files.contains_key(&norm) {
            return;
        }
        {
            let mut ec = self.exists_cache.borrow_mut();
            if ec.len() >= MAX_EXISTS_CACHE {
                ec.clear();
            }
            ec.insert(norm.clone(), true);
        }
        let mut c = self.cache.borrow_mut();
        if c.len() >= MAX_CACHE_FILES {
            c.clear();
        }
        c.insert(norm, Some(text));
    }

    pub fn observed_interface(&self, rel: &str) -> Option<[u8; 32]> {
        let norm = normalize_rel(rel)?;
        self.observed_interfaces.borrow().get(&norm).copied()
    }

    pub fn take_observed_interface(&self, rel: &str) -> Option<[u8; 32]> {
        let norm = normalize_rel(rel)?;
        self.observed_interfaces.borrow_mut().remove(&norm)
    }

    pub fn record_observed_interface(&self, rel: &str, hash: [u8; 32]) {
        if let Some(norm) = normalize_rel(rel) {
            if !self.virtual_files.contains_key(&norm) {
                self.observed_interfaces.borrow_mut().insert(norm, hash);
            }
        }
    }

    pub fn file_exists(&self, rel: &str) -> bool {
        let Some(norm) = normalize_rel(rel) else {
            return false;
        };
        if self.virtual_files.contains_key(&norm) {
            return true;
        }
        if let Some(slot) = self.cache.borrow().get(&norm) {
            return slot.is_some();
        }
        if let Some(&hit) = self.exists_cache.borrow().get(&norm) {
            return hit;
        }
        let exists = self.safe_disk_path(&norm).is_some();
        let mut ec = self.exists_cache.borrow_mut();
        if ec.len() >= MAX_EXISTS_CACHE {
            ec.clear();
        }
        ec.insert(norm, exists);
        exists
    }

    pub fn read_file(&self, rel: &str) -> Option<String> {
        let norm = normalize_rel(rel)?;
        if let Some(text) = self.virtual_files.get(&norm) {
            return Some(text.clone());
        }
        if let Some(slot) = self.cache.borrow().get(&norm) {
            return slot.clone();
        }
        if self.cache.borrow().len() >= MAX_CACHE_FILES {
            self.cache.borrow_mut().clear();
        }
        let loaded = self.safe_disk_path(&norm).and_then(|abs| {
            let meta = fs::metadata(&abs).ok()?;
            if !meta.is_file() || meta.len() > MAX_FILE_BYTES as u64 {
                return None;
            }
            let bytes = fs::read(&abs).ok()?;
            if bytes.len() > MAX_FILE_BYTES || bytes.contains(&0) {
                return None;
            }
            String::from_utf8(bytes).ok()
        });
        self.cache.borrow_mut().insert(norm, loaded.clone());
        loaded
    }

    fn safe_disk_path(&self, norm: &str) -> Option<PathBuf> {
        let root = self.root.as_ref()?;
        let canon_root = self.canon_root.as_ref()?;
        let candidate = root.join(norm);
        // Fast stat check avoids expensive Windows GetFinalPathNameByHandleW syscalls on probe misses.
        if !candidate.is_file() {
            return None;
        }
        let canon = fs::canonicalize(&candidate).ok()?;
        if !canon.starts_with(canon_root) {
            return None;
        }
        let meta = fs::metadata(&canon).ok()?;
        meta.is_file().then_some(canon)
    }

    // ==================== JS / TS / TSX ====================

    pub fn resolve_js_ts(&self, from_file: &str, spec: &str, exported: &str) -> Option<TargetRef> {
        let key = (
            0u8,
            posix_dirname(from_file).to_string(),
            spec.trim().to_string(),
            exported.to_string(),
        );
        if let Some(cached) = self.resolved_cache.borrow().get(&key) {
            return cached.clone();
        }
        let result = (|| {
            let target_file = self.resolve_js_ts_file(from_file, spec)?;
            if exported == "*" {
                return Some(TargetRef::new(target_file, "*".into(), vec![], false));
            }
            let mut visited = HashSet::new();
            let mut via = Vec::new();
            let mut parser = self.parser.borrow_mut();
            self.chase_js_ts_export(&mut parser, &target_file, exported, 0, &mut visited, &mut via)
        })();
        let mut rc = self.resolved_cache.borrow_mut();
        if rc.len() >= MAX_RESOLVED_CACHE {
            rc.clear();
        }
        rc.insert(key, result.clone());
        result
    }

    pub fn resolve_js_ts_file(&self, from_file: &str, spec: &str) -> Option<String> {
        let spec = spec.trim();
        if spec.is_empty() {
            return None;
        }
        let norm = if spec.starts_with("./") || spec.starts_with("../") {
            let dir = posix_dirname(from_file);
            join_rel(dir, spec)?
        } else if let Some(stripped) = spec.strip_prefix('/') {
            normalize_rel(stripped)?
        } else {
            // Bare package specifier: do not guess against repo files.
            return None;
        };

        if self.file_exists(&norm) {
            return Some(norm);
        }
        // TS ESM NodeNext convention: `import './foo.js'` -> physical `./foo.ts` / `./foo.tsx`
        for (from_ext, alts) in [
            (".js", &[".ts", ".tsx", ".mts", ".cts"][..]),
            (".jsx", &[".tsx", ".ts"][..]),
            (".mjs", &[".mts", ".ts"][..]),
            (".cjs", &[".cts", ".ts"][..]),
        ] {
            if let Some(stem) = norm.strip_suffix(from_ext) {
                for alt in alts {
                    let cand = format!("{stem}{alt}");
                    if self.file_exists(&cand) {
                        return Some(cand);
                    }
                }
            }
        }
        for ext in JS_EXTS_TS_FIRST {
            let c1 = format!("{norm}{ext}");
            if self.file_exists(&c1) {
                return Some(c1);
            }
        }
        for ext in JS_EXTS_TS_FIRST {
            let c2 = format!("{norm}/index{ext}");
            if self.file_exists(&c2) {
                return Some(c2);
            }
        }
        None
    }

    fn get_js_file_exports(&self, parser: &mut Parser, file: &str) -> Option<Rc<JsFileExports>> {
        if let Some(cached) = self.js_exports_cache.borrow().get(file) {
            return cached.clone();
        }
        let built = (|| {
            let src = self.read_file(file)?;
            let lang = Lang::from_path(Path::new(file)).unwrap_or(Lang::JavaScript);
            parser.set_language(&lang.ts_language()).ok()?;
            let tree = parser.parse(&src, None)?;
            let root = tree.root_node();
            let parsed = parse_js_file_exports(root, &src);
            if !self.virtual_files.contains_key(file) {
                let h = if root.has_error() {
                    sha256_raw(src.as_bytes())
                } else {
                    hash_js_exports(&parsed)
                };
                self.observed_interfaces.borrow_mut().insert(file.to_string(), h);
            }
            Some(Rc::new(parsed))
        })();
        let mut ec = self.js_exports_cache.borrow_mut();
        if ec.len() >= MAX_CACHE_FILES {
            ec.clear();
        }
        ec.insert(file.to_string(), built.clone());
        built
    }

    fn chase_js_ts_export(
        &self,
        parser: &mut Parser,
        file: &str,
        exported: &str,
        depth: usize,
        visited: &mut HashSet<(String, String)>,
        via: &mut Vec<String>,
    ) -> Option<TargetRef> {
        if depth >= MAX_REEXPORT_HOPS || !visited.insert((file.to_string(), exported.to_string())) {
            return Some(TargetRef::new(
                file.to_string(),
                exported.to_string(),
                via.clone(),
                false,
            ));
        }
        let Some(info) = self.get_js_file_exports(parser, file) else {
            return Some(TargetRef::new(
                file.to_string(),
                exported.to_string(),
                via.clone(),
                false,
            ));
        };

        if let Some((spec, orig)) = info.reexports.get(exported) {
            if let Some(next_file) = self.resolve_js_ts_file(file, spec) {
                via.push(file.to_string());
                if orig == "*" {
                    return Some(TargetRef::new(next_file, "*".into(), via.clone(), false));
                }
                let mut res =
                    self.chase_js_ts_export(parser, &next_file, orig, depth + 1, visited, via)?;
                if orig != exported {
                    res.renamed = true;
                }
                return Some(res);
            }
        }

        if let Some(local_sym) = info.locals.get(exported) {
            let mut res = TargetRef::new(file.to_string(), local_sym.clone(), via.clone(), true);
            if local_sym != exported && exported != "default" {
                res.renamed = true;
            }
            return Some(res);
        }

        if let Some(spec) = &info.cjs_passthrough {
            if let Some(next_file) = self.resolve_js_ts_file(file, spec) {
                via.push(file.to_string());
                return self.chase_js_ts_export(parser, &next_file, exported, depth + 1, visited, via);
            }
        }

        // `export * from './sub'`: resolve only if a unique child explicitly defines/re-exports it.
        if !info.wildcards.is_empty() {
            let mut hits: Vec<TargetRef> = Vec::new();
            for spec in &info.wildcards {
                let Some(next_file) = self.resolve_js_ts_file(file, spec) else {
                    continue;
                };
                if !self.js_ts_file_exports_symbol(parser, &next_file, exported, depth + 1) {
                    continue;
                }
                let mut branch_visited = visited.clone();
                let mut branch_via = via.clone();
                branch_via.push(file.to_string());
                if let Some(mut resolved) = self.chase_js_ts_export(
                    parser,
                    &next_file,
                    exported,
                    depth + 1,
                    &mut branch_visited,
                    &mut branch_via,
                ) {
                    resolved.wildcard = true;
                    if !hits.iter().any(|h| h.file == resolved.file && h.symbol == resolved.symbol) {
                        hits.push(resolved);
                    }
                }
            }
            if hits.len() == 1 {
                return hits.into_iter().next();
            }
        }

        Some(TargetRef::new(
            file.to_string(),
            exported.to_string(),
            via.clone(),
            false,
        ))
    }

    fn js_ts_file_exports_symbol(
        &self,
        parser: &mut Parser,
        file: &str,
        exported: &str,
        depth: usize,
    ) -> bool {
        if depth >= MAX_REEXPORT_HOPS {
            return false;
        }
        let Some(info) = self.get_js_file_exports(parser, file) else {
            return false;
        };
        if info.locals.contains_key(exported) || info.reexports.contains_key(exported) {
            return true;
        }
        if let Some(spec) = &info.cjs_passthrough {
            if let Some(next_file) = self.resolve_js_ts_file(file, spec) {
                if self.js_ts_file_exports_symbol(parser, &next_file, exported, depth + 1) {
                    return true;
                }
            }
        }
        for spec in &info.wildcards {
            if let Some(next_file) = self.resolve_js_ts_file(file, spec) {
                if self.js_ts_file_exports_symbol(parser, &next_file, exported, depth + 1) {
                    return true;
                }
            }
        }
        false
    }

    // ==================== Python ====================

    pub fn resolve_python(&self, from_file: &str, module_spec: &str, name: &str) -> Option<TargetRef> {
        let module_spec = module_spec.trim();
        let key = (
            1u8,
            posix_dirname(from_file).to_string(),
            module_spec.to_string(),
            name.to_string(),
        );
        if let Some(cached) = self.resolved_cache.borrow().get(&key) {
            return cached.clone();
        }
        let mut visited = HashSet::new();
        let mut via = Vec::new();
        let result = {
            let mut parser = self.parser.borrow_mut();
            self.resolve_python_inner(&mut parser, from_file, module_spec, name, 0, &mut visited, &mut via)
        };
        let mut rc = self.resolved_cache.borrow_mut();
        if rc.len() >= MAX_RESOLVED_CACHE {
            rc.clear();
        }
        rc.insert(key, result.clone());
        result
    }

    fn resolve_python_inner(
        &self,
        parser: &mut Parser,
        from_file: &str,
        module_spec: &str,
        name: &str,
        depth: usize,
        visited: &mut HashSet<(String, String)>,
        via: &mut Vec<String>,
    ) -> Option<TargetRef> {
        if depth >= MAX_REEXPORT_HOPS {
            return None;
        }
        let bases = self.python_base_dirs(from_file, module_spec)?;
        let remainder = module_spec.trim_start_matches('.');
        let mod_parts: Vec<&str> = remainder.split('.').filter(|s| !s.is_empty()).collect();

        for base in bases {
            if mod_parts.is_empty() {
                // `from . import helper` -> try sibling module first, then `__init__.py` symbol
                if name != "*" {
                    if let Some(sub) = self.find_py_module(&base, &[name]) {
                        return Some(TargetRef::new(sub, "*".into(), via.clone(), false));
                    }
                }
                let init = join_rel(&base, "__init__.py")?;
                if self.file_exists(&init) {
                    if name == "*" {
                        return Some(TargetRef::new(init, "*".into(), via.clone(), false));
                    }
                    return self.chase_python_export(parser, &init, name, depth, visited, via);
                }
                continue;
            }

            if let Some(mod_file) = self.find_py_module(&base, &mod_parts) {
                if name == "*" {
                    return Some(TargetRef::new(mod_file, "*".into(), via.clone(), false));
                }
                // For package `__init__.py`, check if `name` is defined/re-exported inside or is a submodule.
                if mod_file.ends_with("/__init__.py") || mod_file == "__init__.py" {
                    let chased = self.chase_python_export(parser, &mod_file, name, depth, visited, via);
                    if let Some(ref hit) = chased {
                        if !hit.via.is_empty() || self.py_file_defines_symbol(parser, &mod_file, name) {
                            return chased;
                        }
                    }
                    let mut sub_parts = mod_parts.clone();
                    sub_parts.push(name);
                    if let Some(sub_mod) = self.find_py_module(&base, &sub_parts) {
                        return Some(TargetRef::new(sub_mod, "*".into(), via.clone(), false));
                    }
                    return chased;
                }
                return self.chase_python_export(parser, &mod_file, name, depth, visited, via);
            }
        }
        None
    }

    fn python_base_dirs(&self, from_file: &str, module_spec: &str) -> Option<Vec<String>> {
        if module_spec.starts_with('.') {
            let dots = module_spec.bytes().take_while(|&b| b == b'.').count();
            let mut dir = posix_dirname(from_file).to_string();
            for _ in 1..dots {
                if dir.is_empty() {
                    return None;
                }
                dir = posix_dirname(&dir).to_string();
            }
            Some(vec![dir])
        } else {
            let mut out = vec![String::new()];
            // Common `src/` layout fallback if not found at repo root
            out.push("src".to_string());
            let from_dir = posix_dirname(from_file);
            if !from_dir.is_empty() && from_dir != "src" {
                // Only add package root if top-level relative dir is a sibling directory
                if let Some(first) = from_dir.split('/').next() {
                    if first == "src" || first == "lib" {
                        // already covered or uncommon
                    }
                }
            }
            Some(out)
        }
    }

    fn find_py_module(&self, base: &str, parts: &[&str]) -> Option<String> {
        let joined = parts.join("/");
        let stem = join_rel(base, &joined)?;
        let c1 = format!("{stem}.py");
        if self.file_exists(&c1) {
            return Some(c1);
        }
        let c2 = format!("{stem}/__init__.py");
        if self.file_exists(&c2) {
            return Some(c2);
        }
        let c3 = format!("{stem}.pyi");
        if self.file_exists(&c3) {
            return Some(c3);
        }
        None
    }

    fn get_py_file_exports(&self, parser: &mut Parser, file: &str) -> Option<Rc<PyFileExports>> {
        if let Some(cached) = self.py_exports_cache.borrow().get(file) {
            return cached.clone();
        }
        let built = (|| {
            let src = self.read_file(file)?;
            parser.set_language(&Lang::Python.ts_language()).ok()?;
            let tree = parser.parse(&src, None)?;
            let root = tree.root_node();
            let parsed = parse_py_file_exports(root, &src);
            if !self.virtual_files.contains_key(file) {
                let h = if root.has_error() {
                    sha256_raw(src.as_bytes())
                } else {
                    hash_py_exports(&parsed)
                };
                self.observed_interfaces.borrow_mut().insert(file.to_string(), h);
            }
            Some(Rc::new(parsed))
        })();
        let mut ec = self.py_exports_cache.borrow_mut();
        if ec.len() >= MAX_CACHE_FILES {
            ec.clear();
        }
        ec.insert(file.to_string(), built.clone());
        built
    }

    fn py_file_defines_symbol(&self, parser: &mut Parser, file: &str, name: &str) -> bool {
        self.get_py_file_exports(parser, file)
            .is_some_and(|info| info.defined.contains(name))
    }

    /// Collects all local repository Python files directly imported/re-exported by `from_file`.
    pub fn collect_python_reexport_files(
        &self,
        parser: &mut Parser,
        from_file: &str,
        src: &str,
    ) -> Vec<String> {
        if parser.set_language(&Lang::Python.ts_language()).is_err() {
            return Vec::new();
        }
        let Some(tree) = parser.parse(src, None) else {
            return Vec::new();
        };
        let root = tree.root_node();
        let info = parse_py_file_exports(root, src);
        if let Some(norm) = normalize_rel(from_file) {
            if !self.virtual_files.contains_key(&norm) {
                let h = if root.has_error() {
                    sha256_raw(src.as_bytes())
                } else {
                    hash_py_exports(&info)
                };
                self.observed_interfaces.borrow_mut().insert(norm, h);
            }
        }
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        let mut push = |f: String| {
            if f != from_file && seen.insert(f.clone()) {
                out.push(f);
            }
        };
        for (mod_spec, pairs) in &info.from_imports {
            let Some(bases) = self.python_base_dirs(from_file, mod_spec) else {
                continue;
            };
            let trimmed = mod_spec.trim_start_matches('.');
            let mod_parts: Vec<&str> = trimmed.split('.').filter(|s| !s.is_empty()).collect();
            for base in bases {
                if mod_parts.is_empty() {
                    for (orig, _) in pairs {
                        if orig != "*" {
                            if let Some(sub) = self.find_py_module(&base, &[orig.as_str()]) {
                                push(sub);
                            }
                        }
                    }
                    if let Some(init) = join_rel(&base, "__init__.py") {
                        if self.file_exists(&init) {
                            push(init);
                        }
                    }
                } else if let Some(mod_file) = self.find_py_module(&base, &mod_parts) {
                    let is_init = mod_file.ends_with("/__init__.py") || mod_file == "__init__.py";
                    push(mod_file);
                    if is_init {
                        for (orig, _) in pairs {
                            if orig != "*" {
                                let mut sub_parts = mod_parts.clone();
                                sub_parts.push(orig.as_str());
                                if let Some(sub_mod) = self.find_py_module(&base, &sub_parts) {
                                    push(sub_mod);
                                }
                            }
                        }
                    }
                }
            }
        }
        let mut cur = root.walk();
        for child in root.named_children(&mut cur) {
            if child.kind() != "import_statement" {
                continue;
            }
            let mut c2 = child.walk();
            for sub in child.named_children(&mut c2) {
                let target_n = if sub.kind() == "aliased_import" {
                    sub.child_by_field_name("name")
                } else if sub.kind() == "dotted_name" {
                    Some(sub)
                } else {
                    None
                };
                let Some(dn) = target_n else { continue };
                let spec = src[dn.byte_range()].trim();
                let parts: Vec<&str> = spec.split('.').filter(|s| !s.is_empty()).collect();
                if parts.is_empty() {
                    continue;
                }
                if let Some(bases) = self.python_base_dirs(from_file, spec) {
                    for base in bases {
                        if let Some(mf) = self.find_py_module(&base, &parts) {
                            push(mf);
                        }
                    }
                }
            }
        }
        out
    }

    fn chase_python_export(
        &self,
        parser: &mut Parser,
        file: &str,
        name: &str,
        depth: usize,
        visited: &mut HashSet<(String, String)>,
        via: &mut Vec<String>,
    ) -> Option<TargetRef> {
        if depth >= MAX_REEXPORT_HOPS || !visited.insert((file.to_string(), name.to_string())) {
            return Some(TargetRef::new(
                file.to_string(),
                name.to_string(),
                via.clone(),
                false,
            ));
        }
        let Some(info) = self.get_py_file_exports(parser, file) else {
            return Some(TargetRef::new(
                file.to_string(),
                name.to_string(),
                via.clone(),
                false,
            ));
        };
        if info.defined.contains(name) {
            return Some(TargetRef::new(
                file.to_string(),
                name.to_string(),
                via.clone(),
                true,
            ));
        }
        for (mod_spec, pairs) in &info.from_imports {
            for (orig, alias) in pairs {
                if alias == name {
                    via.push(file.to_string());
                    if let Some(mut hit) = self.resolve_python_inner(
                        parser, file, mod_spec, orig, depth + 1, visited, via,
                    ) {
                        if orig != alias {
                            hit.renamed = true;
                        }
                        return Some(hit);
                    }
                    via.pop();
                }
            }
        }
        Some(TargetRef::new(
            file.to_string(),
            name.to_string(),
            via.clone(),
            false,
        ))
    }

    // ==================== Rust ====================

    pub fn resolve_rust(&self, from_file: &str, raw_path: &str) -> Option<TargetRef> {
        let trimmed = raw_path.trim();
        let key = (
            2u8,
            from_file.to_string(),
            trimmed.to_string(),
            String::new(),
        );
        if let Some(cached) = self.resolved_cache.borrow().get(&key) {
            return cached.clone();
        }
        let segs: Vec<&str> = trimmed
            .trim_start_matches("::")
            .split("::")
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect();
        if segs.is_empty() {
            return None;
        }
        let mut visited = HashSet::new();
        let mut via = Vec::new();
        let result = {
            let mut parser = self.parser.borrow_mut();
            self.resolve_rust_inner(&mut parser, from_file, &segs, 0, &mut visited, &mut via)
        };
        let mut rc = self.resolved_cache.borrow_mut();
        if rc.len() >= MAX_RESOLVED_CACHE {
            rc.clear();
        }
        rc.insert(key, result.clone());
        result
    }

    fn resolve_rust_inner(
        &self,
        parser: &mut Parser,
        from_file: &str,
        segs: &[&str],
        depth: usize,
        visited: &mut HashSet<(String, String)>,
        via: &mut Vec<String>,
    ) -> Option<TargetRef> {
        if depth >= MAX_REEXPORT_HOPS || segs.is_empty() {
            return None;
        }
        let crate_root = self.find_rust_crate_root(from_file);
        let (start_dirs, rest): (Vec<String>, &[&str]) = match segs[0] {
            "crate" => (vec![crate_root.clone()], &segs[1..]),
            "self" => {
                if segs.len() == 2 {
                    // `self::foo` could be a local item in current file or a submodule `foo.rs`
                    if let Some(sub) = self.find_rust_mod_file(&rust_submodule_dir(from_file), &[segs[1]]) {
                        return Some(TargetRef::new(sub, "*".into(), via.clone(), false));
                    }
                    return self.chase_rust_export(
                        parser, from_file, segs[1], depth, visited, via,
                    );
                }
                (vec![rust_submodule_dir(from_file)], &segs[1..])
            }
            "super" => {
                let mut supers = 0;
                while supers < segs.len() && segs[supers] == "super" {
                    supers += 1;
                }
                let Some(parent_file) = self.rust_super_file(from_file, &crate_root, supers) else {
                    return None;
                };
                let tail = &segs[supers..];
                if tail.is_empty() {
                    return Some(TargetRef::new(parent_file, "*".into(), via.clone(), false));
                }
                if tail.len() == 1 {
                    if let Some(sub) = self.find_rust_mod_file(&rust_submodule_dir(&parent_file), &[tail[0]]) {
                        return Some(TargetRef::new(sub, "*".into(), via.clone(), false));
                    }
                    return self.chase_rust_export(parser, &parent_file, tail[0], depth, visited, via);
                }
                (vec![rust_submodule_dir(&parent_file)], tail)
            }
            _ => {
                // Unqualified path like `planner::run` or `std::fs::read`.
                // Try current submodule dir, parent dir (for siblings in `src/`), and crate_root.
                let mut dirs = vec![rust_submodule_dir(from_file)];
                let from_dir = posix_dirname(from_file).to_string();
                if !dirs.contains(&from_dir) {
                    dirs.push(from_dir);
                }
                if !dirs.contains(&crate_root) {
                    dirs.push(crate_root.clone());
                }
                (dirs, segs)
            }
        };

        if rest.is_empty() {
            return None;
        }

        // First try matching longest module prefix `rest[..k]` -> file, with `rest[k..]` as symbol (e.g. `run` or `Engine::run`)
        for base in &start_dirs {
            for k in (1..=rest.len()).rev() {
                if let Some(mod_file) = self.find_rust_mod_file(base, &rest[..k]) {
                    if k == rest.len() {
                        return Some(TargetRef::new(mod_file, "*".into(), via.clone(), false));
                    }
                    let sym = rest[k..].join("::");
                    return self.chase_rust_export(parser, &mod_file, &sym, depth, visited, via);
                }
            }
        }

        // Single-item under crate root (e.g., `crate::top_fn` defined in `lib.rs` / `main.rs`)
        if segs[0] == "crate" {
            for entry in ["lib.rs", "main.rs"] {
                if let Some(entry_file) = join_rel(&crate_root, entry) {
                    if self.file_exists(&entry_file) {
                        let sym = rest.join("::");
                        return self.chase_rust_export(parser, &entry_file, &sym, depth, visited, via);
                    }
                }
            }
        }
        None
    }

    pub(crate) fn find_rust_crate_root(&self, from_file: &str) -> String {
        let mut dir = posix_dirname(from_file).to_string();
        loop {
            for entry in ["lib.rs", "main.rs"] {
                if let Some(cand) = join_rel(&dir, entry) {
                    if self.file_exists(&cand) {
                        return dir;
                    }
                }
            }
            if dir.is_empty() {
                break;
            }
            dir = posix_dirname(&dir).to_string();
        }
        // Fallback: if path has a `src/` segment, treat that as crate root.
        if let Some(idx) = from_file.find("/src/") {
            return from_file[..idx + 4].to_string();
        }
        if from_file.starts_with("src/") {
            return "src".to_string();
        }
        String::new()
    }

    fn rust_super_file(&self, from_file: &str, crate_root: &str, levels: usize) -> Option<String> {
        let mut cur = from_file.to_string();
        for _ in 0..levels {
            let file_name = cur.rsplit('/').next().unwrap_or(&cur);
            if matches!(file_name, "lib.rs" | "main.rs") {
                return None;
            }
            let dir = posix_dirname(&cur).to_string();
            let parent_mod_dir = if file_name == "mod.rs" {
                if dir.is_empty() {
                    return None;
                }
                posix_dirname(&dir).to_string()
            } else {
                dir.clone()
            };
            // Check `<dir>.rs` or `<dir>/mod.rs` if `cur` was `a/b.rs` (parent is module `a`).
            if file_name != "mod.rs" && !dir.is_empty() && dir != crate_root {
                let c_mod = join_rel(&dir, "mod.rs")?;
                if self.file_exists(&c_mod) {
                    cur = c_mod;
                    continue;
                }
                let c_rs = format!("{dir}.rs");
                if self.file_exists(&c_rs) {
                    cur = c_rs;
                    continue;
                }
            }
            // Otherwise look for `mod.rs` / `lib.rs` / `main.rs` in `parent_mod_dir`
            let mut found = None;
            for entry in ["mod.rs", "lib.rs", "main.rs"] {
                if let Some(cand) = join_rel(&parent_mod_dir, entry) {
                    if cand != cur && self.file_exists(&cand) {
                        found = Some(cand);
                        break;
                    }
                }
            }
            if found.is_none() && !parent_mod_dir.is_empty() && parent_mod_dir != crate_root {
                let c_rs = format!("{parent_mod_dir}.rs");
                if c_rs != cur && self.file_exists(&c_rs) {
                    found = Some(c_rs);
                }
            }
            cur = found?;
        }
        Some(cur)
    }

    fn find_rust_mod_file(&self, base: &str, segs: &[&str]) -> Option<String> {
        let joined = segs.join("/");
        let stem = join_rel(base, &joined)?;
        let c1 = format!("{stem}.rs");
        if self.file_exists(&c1) {
            return Some(c1);
        }
        let c2 = format!("{stem}/mod.rs");
        if self.file_exists(&c2) {
            return Some(c2);
        }
        None
    }

    fn get_rust_file_exports(&self, parser: &mut Parser, file: &str) -> Option<Rc<RustFileExports>> {
        if let Some(cached) = self.rust_exports_cache.borrow().get(file) {
            return cached.clone();
        }
        let built = (|| {
            let src = self.read_file(file)?;
            parser.set_language(&Lang::Rust.ts_language()).ok()?;
            let tree = parser.parse(&src, None)?;
            let root = tree.root_node();
            let parsed = parse_rust_file_exports(root, &src);
            if !self.virtual_files.contains_key(file) {
                let h = if root.has_error() {
                    sha256_raw(src.as_bytes())
                } else {
                    hash_rust_exports(&parsed)
                };
                self.observed_interfaces.borrow_mut().insert(file.to_string(), h);
            }
            Some(Rc::new(parsed))
        })();
        let mut ec = self.rust_exports_cache.borrow_mut();
        if ec.len() >= MAX_CACHE_FILES {
            ec.clear();
        }
        ec.insert(file.to_string(), built.clone());
        built
    }

    fn chase_rust_export(
        &self,
        parser: &mut Parser,
        file: &str,
        symbol: &str,
        depth: usize,
        visited: &mut HashSet<(String, String)>,
        via: &mut Vec<String>,
    ) -> Option<TargetRef> {
        if depth >= MAX_REEXPORT_HOPS || !visited.insert((file.to_string(), symbol.to_string())) {
            return Some(TargetRef::new(
                file.to_string(),
                symbol.to_string(),
                via.clone(),
                false,
            ));
        }
        let Some(info) = self.get_rust_file_exports(parser, file) else {
            return Some(TargetRef::new(
                file.to_string(),
                symbol.to_string(),
                via.clone(),
                false,
            ));
        };
        let top_sym = symbol.split("::").next().unwrap_or(symbol);
        if info.defined.contains(top_sym) {
            return Some(TargetRef::new(
                file.to_string(),
                symbol.to_string(),
                via.clone(),
                true,
            ));
        }
        for (alias, full_path) in &info.pub_reexports {
            if alias == top_sym {
                let full = if symbol.contains("::") {
                    let rest = &symbol[top_sym.len()..];
                    format!("{full_path}{rest}")
                } else {
                    full_path.clone()
                };
                let next_segs: Vec<&str> = full.split("::").filter(|s| !s.is_empty()).collect();
                via.push(file.to_string());
                if let Some(mut hit) = self.resolve_rust_inner(
                    parser, file, &next_segs, depth + 1, visited, via,
                ) {
                    if full_path.rsplit("::").next() != Some(alias.as_str()) {
                        hit.renamed = true;
                    }
                    return Some(hit);
                }
                via.pop();
            }
        }
        if !info.pub_wildcards.is_empty() {
            let mut hits: Vec<TargetRef> = Vec::new();
            for prefix in &info.pub_wildcards {
                let full = format!("{prefix}::{symbol}");
                let next_segs: Vec<&str> = full.split("::").filter(|s| !s.is_empty()).collect();
                let mut branch_visited = visited.clone();
                let mut branch_via = via.clone();
                branch_via.push(file.to_string());
                if let Some(mut hit) = self.resolve_rust_inner(
                    parser, file, &next_segs, depth + 1, &mut branch_visited, &mut branch_via,
                ) {
                    if self.rust_target_exists(parser, &hit)
                        && !hits.iter().any(|h| h.file == hit.file && h.symbol == hit.symbol)
                    {
                        hit.wildcard = true;
                        hits.push(hit);
                    }
                }
            }
            if hits.len() == 1 {
                return hits.into_iter().next();
            }
        }

        Some(TargetRef::new(
            file.to_string(),
            symbol.to_string(),
            via.clone(),
            false,
        ))
    }

    fn rust_target_exists(&self, parser: &mut Parser, hit: &TargetRef) -> bool {
        let top_sym = hit.symbol.split("::").next().unwrap_or(&hit.symbol);
        self.get_rust_file_exports(parser, &hit.file)
            .is_some_and(|info| info.defined.contains(top_sym))
    }
}

// ==================== Path & AST helpers ====================

fn rust_submodule_dir(from_file: &str) -> String {
    let file_name = from_file.rsplit('/').next().unwrap_or(from_file);
    let dir = posix_dirname(from_file);
    if matches!(file_name, "lib.rs" | "main.rs" | "mod.rs") {
        dir.to_string()
    } else {
        let stem = file_name.strip_suffix(".rs").unwrap_or(file_name);
        if dir.is_empty() {
            stem.to_string()
        } else {
            format!("{dir}/{stem}")
        }
    }
}

pub(crate) use crate::ast_util::strip_quotes as unquote;

fn has_token(n: Node<'_>, kind: &str) -> bool {
    let mut cur = n.walk();
    let hit = n.children(&mut cur).any(|c| c.kind() == kind);
    hit
}

fn has_child_kind(n: Node<'_>, kind: &str) -> bool {
    let mut cur = n.walk();
    let hit = n.named_children(&mut cur).any(|c| c.kind() == kind);
    hit
}

fn find_child_kind<'a>(n: Node<'a>, kind: &str) -> Option<Node<'a>> {
    let mut cur = n.walk();
    let hit = n.named_children(&mut cur).find(|c| c.kind() == kind);
    hit
}

fn collect_js_decl_names(decl: Node<'_>, src: &str, out: &mut Vec<String>) {
    match decl.kind() {
        "function_declaration"
        | "generator_function_declaration"
        | "class_declaration"
        | "abstract_class_declaration" => {
            if let Some(n) = decl.child_by_field_name("name") {
                out.push(src[n.byte_range()].to_string());
            }
        }
        "lexical_declaration" | "variable_declaration" => {
            let mut cur = decl.walk();
            for ch in decl.named_children(&mut cur) {
                if ch.kind() == "variable_declarator" {
                    if let Some(pat) = ch.child_by_field_name("name") {
                        collect_js_pat_names(pat, src, out);
                    }
                }
            }
        }
        _ => {}
    }
}

fn collect_js_pat_names(pat: Node<'_>, src: &str, out: &mut Vec<String>) {
    match pat.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => {
            out.push(src[pat.byte_range()].to_string());
        }
        "pair_pattern" => {
            if let Some(v) = pat.child_by_field_name("value") {
                collect_js_pat_names(v, src, out);
            }
        }
        "assignment_pattern" | "object_assignment_pattern" => {
            if let Some(l) = pat.child_by_field_name("left") {
                collect_js_pat_names(l, src, out);
            }
        }
        _ => {
            let mut cur = pat.walk();
            for c in pat.named_children(&mut cur) {
                collect_js_pat_names(c, src, out);
            }
        }
    }
}

fn parse_js_file_exports(root: Node<'_>, src: &str) -> JsFileExports {
    let mut out = JsFileExports::default();
    let imports = collect_js_ts_top_imports(root, src);
    let mut cur = root.walk();
    for child in root.named_children(&mut cur) {
        if child.kind() == "export_statement" {
            let source_spec = child
                .child_by_field_name("source")
                .and_then(|s| unquote(&src[s.byte_range()]));
            let is_default = has_token(child, "default");

            if let Some(spec) = source_spec {
                let mut ns_alias: Option<&str> = None;
                let mut is_star = false;
                let mut c2 = child.walk();
                for sub in child.children(&mut c2) {
                    if sub.kind() == "namespace_export" {
                        let mut c3 = sub.walk();
                        for id in sub.named_children(&mut c3) {
                            if matches!(id.kind(), "identifier" | "string") {
                                ns_alias = Some(&src[id.byte_range()]);
                            }
                        }
                    } else if sub.kind() == "*" {
                        is_star = true;
                    }
                }
                if let Some(ns) = ns_alias {
                    out.reexports
                        .insert(ns.to_string(), (spec.to_string(), "*".into()));
                    continue;
                }
                if is_star {
                    out.wildcards.push(spec.to_string());
                    continue;
                }
                if let Some(clause) = find_child_kind(child, "export_clause") {
                    let mut c3 = clause.walk();
                    for sp in clause.named_children(&mut c3) {
                        if sp.kind() != "export_specifier" {
                            continue;
                        }
                        let Some(orig) = sp.child_by_field_name("name") else {
                            continue;
                        };
                        let alias = sp.child_by_field_name("alias").unwrap_or(orig);
                        out.reexports.insert(
                            src[alias.byte_range()].to_string(),
                            (spec.to_string(), src[orig.byte_range()].to_string()),
                        );
                    }
                }
                continue;
            }

            if is_default {
                let sym = child
                    .child_by_field_name("declaration")
                    .and_then(|d| d.child_by_field_name("name"))
                    .map(|n| src[n.byte_range()].to_string())
                    .unwrap_or_else(|| "default".to_string());
                if let Some(val) = child.child_by_field_name("value") {
                    if val.kind() == "identifier" {
                        let local = &src[val.byte_range()];
                        if let Some((spec, orig)) = imports.get(local) {
                            out.reexports
                                .insert("default".into(), (spec.clone(), orig.clone()));
                            continue;
                        }
                    }
                }
                out.locals.insert("default".into(), sym);
                continue;
            }

            if let Some(decl) = child.child_by_field_name("declaration") {
                let mut names = Vec::new();
                collect_js_decl_names(decl, src, &mut names);
                for name in names {
                    out.locals.insert(name.clone(), name);
                }
            }
            if let Some(clause) = find_child_kind(child, "export_clause") {
                let mut c3 = clause.walk();
                for sp in clause.named_children(&mut c3) {
                    if sp.kind() != "export_specifier" {
                        continue;
                    }
                    let Some(orig) = sp.child_by_field_name("name") else {
                        continue;
                    };
                    let alias = sp.child_by_field_name("alias").unwrap_or(orig);
                    let alias_s = src[alias.byte_range()].to_string();
                    let local_s = &src[orig.byte_range()];
                    if let Some((spec, imp_orig)) = imports.get(local_s) {
                        out.reexports
                            .insert(alias_s, (spec.clone(), imp_orig.clone()));
                    } else {
                        out.locals.insert(alias_s, local_s.to_string());
                    }
                }
            }
        } else if child.kind() == "expression_statement" {
            let mut c1 = child.walk();
            let Some(expr) = child.named_children(&mut c1).next() else {
                continue;
            };
            if expr.kind() != "assignment_expression" {
                continue;
            }
            let (Some(left), Some(right)) = (
                expr.child_by_field_name("left"),
                expr.child_by_field_name("right"),
            ) else {
                continue;
            };
            let left_text: String = src[left.byte_range()].split_whitespace().collect();
            let record_binding = |out: &mut JsFileExports, exp_name: String, rhs: Node<'_>| {
                if let Some(req_spec) = extract_require_spec(rhs, src) {
                    out.reexports
                        .insert(exp_name.clone(), (req_spec.to_string(), exp_name));
                } else if rhs.kind() == "identifier" {
                    let local = &src[rhs.byte_range()];
                    if let Some((spec, orig)) = imports.get(local) {
                        out.reexports
                            .insert(exp_name, (spec.clone(), orig.clone()));
                    } else {
                        out.locals.insert(exp_name, local.to_string());
                    }
                } else {
                    out.locals.insert(exp_name.clone(), exp_name);
                }
            };
            if left_text == "module.exports" {
                if let Some(req_spec) = extract_require_spec(right, src) {
                    out.cjs_passthrough = Some(req_spec.to_string());
                } else if right.kind() == "object" {
                    let mut c2 = right.walk();
                    for prop in right.named_children(&mut c2) {
                        match prop.kind() {
                            "shorthand_property_identifier" => {
                                let name = src[prop.byte_range()].to_string();
                                if let Some((spec, orig)) = imports.get(&name) {
                                    out.reexports
                                        .insert(name, (spec.clone(), orig.clone()));
                                } else {
                                    out.locals.insert(name.clone(), name);
                                }
                            }
                            "pair" => {
                                if let (Some(k), Some(v)) = (
                                    prop.child_by_field_name("key"),
                                    prop.child_by_field_name("value"),
                                ) {
                                    let key = unquote(&src[k.byte_range()])
                                        .unwrap_or(&src[k.byte_range()])
                                        .to_string();
                                    record_binding(&mut out, key, v);
                                }
                            }
                            _ => {}
                        }
                    }
                } else {
                    record_binding(&mut out, "default".into(), right);
                }
            } else if let Some(prop_name) = left_text
                .strip_prefix("module.exports.")
                .or_else(|| left_text.strip_prefix("exports."))
            {
                if !prop_name.is_empty() && !prop_name.contains('.') {
                    record_binding(&mut out, prop_name.to_string(), right);
                }
            }
        }
    }
    out
}

#[allow(dead_code)]
fn js_decl_defines_name(decl: Node<'_>, src: &str, name: &str) -> bool {
    match decl.kind() {
        "function_declaration"
        | "generator_function_declaration"
        | "class_declaration"
        | "abstract_class_declaration" => decl
            .child_by_field_name("name")
            .is_some_and(|n| &src[n.byte_range()] == name),
        "lexical_declaration" | "variable_declaration" => {
            let mut cur = decl.walk();
            for d in decl.named_children(&mut cur) {
                if d.kind() == "variable_declarator" {
                    if let Some(pat) = d.child_by_field_name("name") {
                        if js_pat_contains_name(pat, src, name) {
                            return true;
                        }
                    }
                }
            }
            false
        }
        _ => false,
    }
}

#[allow(dead_code)]
fn js_pat_contains_name(pat: Node<'_>, src: &str, target: &str) -> bool {
    match pat.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => &src[pat.byte_range()] == target,
        "pair_pattern" => pat
            .child_by_field_name("value")
            .is_some_and(|v| js_pat_contains_name(v, src, target)),
        "assignment_pattern" | "object_assignment_pattern" => pat
            .child_by_field_name("left")
            .is_some_and(|v| js_pat_contains_name(v, src, target)),
        _ => {
            let mut cur = pat.walk();
            let hit = pat
                .named_children(&mut cur)
                .any(|c| js_pat_contains_name(c, src, target));
            hit
        }
    }
}

pub(crate) fn collect_js_ts_top_imports<'a>(root: Node<'a>, src: &'a str) -> HashMap<String, (String, String)> {
    let mut map = HashMap::new();
    let mut cur = root.walk();
    for child in root.named_children(&mut cur) {
        if child.kind() == "import_statement" {
            let Some(spec) = child
                .child_by_field_name("source")
                .and_then(|s| unquote(&src[s.byte_range()]))
            else {
                continue;
            };
            let Some(clause) = find_child_kind(child, "import_clause") else {
                continue;
            };
            let mut c2 = clause.walk();
            for item in clause.named_children(&mut c2) {
                match item.kind() {
                    "identifier" => {
                        map.insert(src[item.byte_range()].to_string(), (spec.to_string(), "default".to_string()));
                    }
                    "namespace_import" => {
                        if let Some(id) = find_child_kind(item, "identifier") {
                            map.insert(src[id.byte_range()].to_string(), (spec.to_string(), "*".to_string()));
                        }
                    }
                    "named_imports" => {
                        let mut c3 = item.walk();
                        for sp in item.named_children(&mut c3) {
                            if sp.kind() == "import_specifier" {
                                if let Some(orig) = sp.child_by_field_name("name") {
                                    let alias = sp.child_by_field_name("alias").unwrap_or(orig);
                                    map.insert(
                                        src[alias.byte_range()].to_string(),
                                        (spec.to_string(), src[orig.byte_range()].to_string()),
                                    );
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
        } else if matches!(child.kind(), "lexical_declaration" | "variable_declaration") {
            let mut c2 = child.walk();
            for decl in child.named_children(&mut c2) {
                if decl.kind() != "variable_declarator" {
                    continue;
                }
                let (Some(pat), Some(val)) = (
                    decl.child_by_field_name("name"),
                    decl.child_by_field_name("value"),
                ) else {
                    continue;
                };
                if let Some(spec) = extract_require_spec(val, src) {
                    collect_cjs_pat_imports(pat, src, spec, &mut map);
                }
            }
        }
    }
    map
}

pub(crate) fn extract_require_spec<'a>(val: Node<'a>, src: &'a str) -> Option<&'a str> {
    if val.kind() != "call_expression" {
        return None;
    }
    let f = val.child_by_field_name("function")?;
    if &src[f.byte_range()] != "require" {
        return None;
    }
    let args = val.child_by_field_name("arguments")?;
    let mut cur = args.walk();
    let first = args.named_children(&mut cur).find(|n| !n.is_extra())?;
    unquote(&src[first.byte_range()])
}

pub(crate) fn collect_cjs_pat_imports(
    pat: Node<'_>,
    src: &str,
    spec: &str,
    out: &mut HashMap<String, (String, String)>,
) {
    match pat.kind() {
        "identifier" => {
            out.insert(src[pat.byte_range()].to_string(), (spec.to_string(), "*".to_string()));
        }
        "object_pattern" => {
            let mut cur = pat.walk();
            for item in pat.named_children(&mut cur) {
                match item.kind() {
                    "shorthand_property_identifier_pattern" => {
                        let name = &src[item.byte_range()];
                        out.insert(name.to_string(), (spec.to_string(), name.to_string()));
                    }
                    "pair_pattern" => {
                        let (Some(k), Some(v)) = (
                            item.child_by_field_name("key"),
                            item.child_by_field_name("value"),
                        ) else {
                            continue;
                        };
                        let orig = unquote(&src[k.byte_range()]).unwrap_or(&src[k.byte_range()]);
                        let target = if v.kind() == "assignment_pattern" {
                            v.child_by_field_name("left").unwrap_or(v)
                        } else {
                            v
                        };
                        if target.kind() == "identifier" {
                            out.insert(
                                src[target.byte_range()].to_string(),
                                (spec.to_string(), orig.to_string()),
                            );
                        }
                    }
                    "object_assignment_pattern" => {
                        if let Some(left) = item.child_by_field_name("left") {
                            if left.kind() == "shorthand_property_identifier_pattern" {
                                let name = &src[left.byte_range()];
                                out.insert(name.to_string(), (spec.to_string(), name.to_string()));
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

#[allow(dead_code)]
fn parse_cjs_export_stmt<'a>(
    stmt: Node<'a>,
    src: &'a str,
    exported: &str,
) -> Option<(&'static str, Node<'a>)> {
    let expr = stmt.named_child(0)?;
    if expr.kind() != "assignment_expression" {
        return None;
    }
    let left = expr.child_by_field_name("left")?;
    let right = expr.child_by_field_name("right")?;
    let lhs_text: String = src[left.byte_range()].split_whitespace().collect();
    if lhs_text == "module.exports" {
        if right.kind() == "object" {
            let mut cur = right.walk();
            for prop in right.named_children(&mut cur) {
                if prop.kind() == "shorthand_property_identifier"
                    && &src[prop.byte_range()] == exported
                {
                    return Some(("prop", prop));
                }
                if prop.kind() == "pair" {
                    if let (Some(k), Some(v)) = (
                        prop.child_by_field_name("key"),
                        prop.child_by_field_name("value"),
                    ) {
                        let ktxt = unquote(&src[k.byte_range()]).unwrap_or(&src[k.byte_range()]);
                        if ktxt == exported {
                            return Some(("prop", v));
                        }
                    }
                }
            }
            return None;
        }
        return Some(("*", right));
    }
    if lhs_text == format!("exports.{exported}") || lhs_text == format!("module.exports.{exported}") {
        return Some(("prop", right));
    }
    None
}

pub(crate) fn parse_python_from_import(node: Node<'_>, src: &str) -> Option<(String, Vec<(String, String)>)> {
    let mut mod_spec = String::new();
    let mut pairs = Vec::new();
    let mut saw_import = false;
    let mut cur = node.walk();
    for child in node.children(&mut cur) {
        let k = child.kind();
        if k == "import" {
            saw_import = true;
            continue;
        }
        if !saw_import {
            if matches!(k, "relative_import" | "dotted_name") {
                mod_spec = src[child.byte_range()].trim().to_string();
            }
        } else {
            match k {
                "dotted_name" | "identifier" => {
                    let name = src[child.byte_range()].trim().to_string();
                    pairs.push((name.clone(), name));
                }
                "aliased_import" => {
                    if let Some(orig) = child.child_by_field_name("name") {
                        let orig_s = src[orig.byte_range()].trim().to_string();
                        let alias_s = child
                            .child_by_field_name("alias")
                            .map(|a| src[a.byte_range()].trim().to_string())
                            .unwrap_or_else(|| orig_s.clone());
                        pairs.push((orig_s, alias_s));
                    }
                }
                "wildcard_import" => {
                    pairs.push(("*".into(), "*".into()));
                }
                _ => {}
            }
        }
    }
    if mod_spec.is_empty() {
        return None;
    }
    Some((mod_spec, pairs))
}

#[allow(dead_code)]
fn rust_file_defines_item(root: Node<'_>, src: &str, name: &str) -> bool {
    let mut cur = root.walk();
    for child in root.named_children(&mut cur) {
        match child.kind() {
            "function_item"
            | "struct_item"
            | "enum_item"
            | "trait_item"
            | "const_item"
            | "static_item"
            | "type_item"
            | "mod_item"
            | "macro_definition" => {
                if child
                    .child_by_field_name("name")
                    .is_some_and(|n| &src[n.byte_range()] == name)
                {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

fn parse_py_file_exports(root: Node<'_>, src: &str) -> PyFileExports {
    let mut out = PyFileExports::default();
    let mut cur = root.walk();
    for child in root.named_children(&mut cur) {
        let n = if child.kind() == "decorated_definition" {
            child.child_by_field_name("definition").unwrap_or(child)
        } else {
            child
        };
        match n.kind() {
            "function_definition" | "class_definition" => {
                if let Some(id) = n.child_by_field_name("name") {
                    out.defined.insert(src[id.byte_range()].to_string());
                }
            }
            "expression_statement" => {
                if let Some(expr) = n.named_child(0) {
                    if expr.kind() == "assignment" {
                        if let Some(left) = expr.child_by_field_name("left") {
                            if left.kind() == "identifier" {
                                out.defined.insert(src[left.byte_range()].to_string());
                            }
                        }
                    }
                }
            }
            "import_from_statement" => {
                if let Some(parsed) = parse_python_from_import(n, src) {
                    out.from_imports.push(parsed);
                }
            }
            _ => {}
        }
    }
    out
}

fn parse_rust_file_exports(root: Node<'_>, src: &str) -> RustFileExports {
    let mut out = RustFileExports::default();
    let mut cur = root.walk();
    for child in root.named_children(&mut cur) {
        match child.kind() {
            "function_item"
            | "struct_item"
            | "enum_item"
            | "trait_item"
            | "const_item"
            | "static_item"
            | "type_item"
            | "mod_item"
            | "macro_definition" => {
                if let Some(n) = child.child_by_field_name("name") {
                    out.defined.insert(src[n.byte_range()].to_string());
                }
            }
            "use_declaration" => {
                if has_child_kind(child, "visibility_modifier") {
                    if let Some(arg) = child.child_by_field_name("argument") {
                        let mut entries = Vec::new();
                        flatten_rust_use_bindings(src, "", arg, &mut entries);
                        for (alias, full_path) in entries {
                            if alias == "*" {
                                out.pub_wildcards.push(full_path);
                            } else {
                                out.pub_reexports.push((alias, full_path));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
    out
}

fn sha256_raw(bytes: &[u8]) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    Sha256::digest(bytes).into()
}

fn hash_js_exports(ex: &JsFileExports) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"js:v1\0");
    let mut locals: Vec<_> = ex.locals.iter().collect();
    locals.sort_by(|a, b| a.0.cmp(b.0).then_with(|| a.1.cmp(b.1)));
    for (k, v) in locals {
        h.update(k.as_bytes());
        h.update(b"=");
        h.update(v.as_bytes());
        h.update(b"\0");
    }
    h.update(b"--re--\0");
    let mut re: Vec<_> = ex.reexports.iter().collect();
    re.sort_by(|a, b| a.0.cmp(b.0));
    for (k, (spec, orig)) in re {
        h.update(k.as_bytes());
        h.update(b"->");
        h.update(spec.as_bytes());
        h.update(b"#");
        h.update(orig.as_bytes());
        h.update(b"\0");
    }
    h.update(b"--wc--\0");
    for w in &ex.wildcards {
        h.update(w.as_bytes());
        h.update(b"\0");
    }
    if let Some(ref cjs) = ex.cjs_passthrough {
        h.update(b"--cjs--");
        h.update(cjs.as_bytes());
    }
    h.finalize().into()
}

fn hash_py_exports(ex: &PyFileExports) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"py:v1\0");
    let mut defs: Vec<_> = ex.defined.iter().collect();
    defs.sort();
    for d in defs {
        h.update(d.as_bytes());
        h.update(b"\0");
    }
    h.update(b"--from--\0");
    for (spec, pairs) in &ex.from_imports {
        h.update(spec.as_bytes());
        h.update(b":");
        for (orig, alias) in pairs {
            h.update(orig.as_bytes());
            h.update(b"->");
            h.update(alias.as_bytes());
            h.update(b",");
        }
        h.update(b"\0");
    }
    h.finalize().into()
}

fn hash_rust_exports(ex: &RustFileExports) -> [u8; 32] {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(b"rs:v1\0");
    let mut defs: Vec<_> = ex.defined.iter().collect();
    defs.sort();
    for d in defs {
        h.update(d.as_bytes());
        h.update(b"\0");
    }
    h.update(b"--pubuse--\0");
    for (alias, full) in &ex.pub_reexports {
        h.update(alias.as_bytes());
        h.update(b"->");
        h.update(full.as_bytes());
        h.update(b"\0");
    }
    h.update(b"--wc--\0");
    for w in &ex.pub_wildcards {
        h.update(w.as_bytes());
        h.update(b"\0");
    }
    h.finalize().into()
}

/// Computes an Early-Cutoff module interface fingerprint covering only top-level exported
/// symbols and re-export / `pub use` edges. Edits confined to function bodies preserve this hash.
pub fn compute_interface_hash(parser: &mut Parser, lang: Lang, src: &str) -> [u8; 32] {
    if parser.set_language(&lang.ts_language()).is_err() {
        return sha256_raw(src.as_bytes());
    }
    let Some(tree) = parser.parse(src, None) else {
        return sha256_raw(src.as_bytes());
    };
    let root = tree.root_node();
    if root.has_error() {
        return sha256_raw(src.as_bytes());
    }
    match lang {
        Lang::JavaScript | Lang::TypeScript | Lang::Tsx => {
            hash_js_exports(&parse_js_file_exports(root, src))
        }
        Lang::Python => hash_py_exports(&parse_py_file_exports(root, src)),
        Lang::Rust => hash_rust_exports(&parse_rust_file_exports(root, src)),
        _ => sha256_raw(src.as_bytes()),
    }
}

/// Flattens a Rust `use` argument tree into `(local_binding_name, full_path_str)`.
/// For wildcard `foo::*`, emits `("*", "foo")`.
pub(crate) fn flatten_rust_use_bindings(
    src: &str,
    prefix: &str,
    node: Node<'_>,
    out: &mut Vec<(String, String)>,
) {
    let join_path = |base: &str, part: &str| -> String {
        if base.is_empty() {
            part.to_string()
        } else if part.is_empty() {
            base.to_string()
        } else {
            format!("{base}::{part}")
        }
    };
    match node.kind() {
        "scoped_use_list" => {
            let next_prefix = node
                .child_by_field_name("path")
                .map(|p| join_path(prefix, src[p.byte_range()].trim()))
                .unwrap_or_else(|| prefix.to_string());
            if let Some(list) = node.child_by_field_name("list") {
                let mut cur = list.walk();
                for ch in list.named_children(&mut cur) {
                    flatten_rust_use_bindings(src, &next_prefix, ch, out);
                }
            }
        }
        "use_list" => {
            let mut cur = node.walk();
            for ch in node.named_children(&mut cur) {
                flatten_rust_use_bindings(src, prefix, ch, out);
            }
        }
        "use_as_clause" => {
            if let (Some(path_n), Some(alias_n)) = (
                node.child_by_field_name("path"),
                node.child_by_field_name("alias"),
            ) {
                let raw = src[path_n.byte_range()].trim();
                let full = if raw == "self" {
                    prefix.to_string()
                } else {
                    join_path(prefix, raw)
                };
                let alias = src[alias_n.byte_range()].trim().to_string();
                if !alias.is_empty() && !full.is_empty() {
                    out.push((alias, full));
                }
            }
        }
        "use_wildcard" => {
            let mut base = prefix.to_string();
            let mut cur = node.walk();
            for ch in node.named_children(&mut cur) {
                base = join_path(&base, src[ch.byte_range()].trim());
            }
            if !base.is_empty() {
                out.push(("*".into(), base));
            }
        }
        "scoped_identifier" => {
            let full = join_path(prefix, src[node.byte_range()].trim());
            if let Some(leaf) = full.rsplit("::").next() {
                if !leaf.is_empty() && leaf != "self" {
                    out.push((leaf.to_string(), full));
                }
            }
        }
        "identifier" | "crate" | "super" | "self" => {
            let item = src[node.byte_range()].trim();
            if item == "self" {
                if let Some(leaf) = prefix.rsplit("::").next() {
                    if !leaf.is_empty() {
                        out.push((leaf.to_string(), prefix.to_string()));
                    }
                }
            } else if !item.is_empty() {
                let full = join_path(prefix, item);
                out.push((item.to_string(), full));
            }
        }
        _ => {
            let txt = src[node.byte_range()].trim();
            if txt == "*" {
                if !prefix.is_empty() {
                    out.push(("*".into(), prefix.to_string()));
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn js_ts_reexport_and_nodenext_fallback() {
        let ctx = ResolveCtx::from_virtual([
            ("src/core.ts", "export function run(x: number) { return x; }\n"),
            ("src/barrel.ts", "export { run as exec } from './core.js';\n"),
            ("src/index.ts", "export * from './barrel.js';\n"),
        ]);
        let hit = ctx.resolve_js_ts("src/app.ts", "./index.js", "exec").unwrap();
        assert_eq!(hit.file, "src/core.ts");
        assert_eq!(hit.symbol, "run");
        assert_eq!(hit.via, vec!["src/index.ts", "src/barrel.ts"]);
        // Bare specifier must not match repo files
        assert!(ctx.resolve_js_ts("src/app.ts", "core", "run").is_none());
        // Path traversal must fail closed
        assert!(ctx.resolve_js_ts("src/app.ts", "../../etc/passwd", "x").is_none());
    }

    #[test]
    fn python_relative_and_init_reexport() {
        let ctx = ResolveCtx::from_virtual([
            ("pkg/__init__.py", "from .impl import compute as run\n"),
            ("pkg/impl.py", "def compute(x):\n    return x\n"),
            ("pkg/sub/caller.py", "from .. import run\n"),
        ]);
        let hit = ctx.resolve_python("pkg/sub/caller.py", "..", "run").unwrap();
        assert_eq!(hit.file, "pkg/impl.py");
        assert_eq!(hit.symbol, "compute");
        assert_eq!(hit.via, vec!["pkg/__init__.py"]);
    }

    #[test]
    fn rust_crate_super_and_pub_use_reexport() {
        let ctx = ResolveCtx::from_virtual([
            ("src/lib.rs", "pub mod planner;\npub use crate::planner::run as exec;\n"),
            ("src/planner/mod.rs", "mod core;\npub use self::core::do_plan as run;\n"),
            ("src/planner/core.rs", "pub fn do_plan(x: i32) -> i32 { x }\n"),
            ("src/planner/caller.rs", "use super::run;\n"),
        ]);
        let hit = ctx.resolve_rust("src/app.rs", "crate::exec").unwrap();
        assert_eq!(hit.file, "src/planner/core.rs");
        assert_eq!(hit.symbol, "do_plan");
        assert_eq!(hit.via, vec!["src/lib.rs", "src/planner/mod.rs"]);

        let super_hit = ctx.resolve_rust("src/planner/caller.rs", "super::run").unwrap();
        assert_eq!(super_hit.file, "src/planner/core.rs");
        assert_eq!(super_hit.symbol, "do_plan");
    }
}
