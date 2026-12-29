//! 语言识别：扩展名 / 语言名 → tree-sitter grammar。

use std::path::Path;

use tree_sitter::{Language, Parser};

use crate::geo::{self, GeoProfile};
use crate::symbols::{self, Outline};

/// Canonical JS/TS family code extensions (JS-first probe order).
pub const JS_EXTS: &[&str] = &[".js", ".mjs", ".cjs", ".jsx", ".ts", ".mts", ".cts", ".tsx"];

/// Canonical JS/TS family code extensions (TS-first probe order to prefer source over build output).
pub const JS_EXTS_TS_FIRST: &[&str] = &[".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Lang {
    JavaScript,
    TypeScript,
    Tsx,
    Python,
    Rust,
    C,
    Cpp,
    Go,
    Java,
    CSharp,
    Lua,
    /// Vue 单文件组件：本身不是 tree-sitter 语言，须先经 [`crate::sfc`] 剥出
    /// `<script>` 块，再按推断出的 JS/TS 解析（设计说明见 sfc.rs）。
    Vue,
    /// Lean 4 源码：动态可扩展宏语法不适合 C 版 tree-sitter grammar，
    /// 由 [`crate::lean`] 提供纯 Rust 零依赖词法、符号区间、契约与保守门禁。
    Lean,
}

/// 源文件语言：优先 Tree-sitter grammar，缺失时回退几何档案（二期①）。
#[derive(Debug, Clone, Copy)]
pub enum SrcLang {
    Ts(Lang),
    Geo(GeoProfile),
}

impl SrcLang {
    /// 分类：优先 grammar 语言，否则几何档案；两者皆无返回 None。
    pub fn from_path(path: &Path) -> Option<SrcLang> {
        Lang::from_path(path)
            .map(SrcLang::Ts)
            .or_else(|| geo::profile_from_path(path).map(SrcLang::Geo))
    }

    #[allow(dead_code)]
    pub fn name(self) -> &'static str {
        match self {
            SrcLang::Ts(l) => l.name(),
            SrcLang::Geo(p) => p.name,
        }
    }

    /// 提取 Outline（Tree-sitter 解析或几何适配）。
    pub fn outline(self, raw: &str, parser: &mut Parser) -> Result<Outline, String> {
        match self {
            SrcLang::Ts(l) => symbols::outline(l, raw, parser),
            SrcLang::Geo(p) => Ok(geo::geo_outline(raw, &p)),
        }
    }

    /// 可中断提取。几何路径本身极快且无需 grammar，直接同步完成、不参与中止。
    pub fn outline_cancellable(
        self,
        raw: &str,
        parser: &mut Parser,
        should_stop: &(dyn Fn() -> bool + Sync),
    ) -> Result<Option<Outline>, String> {
        match self {
            SrcLang::Ts(l) => symbols::outline_cancellable(l, raw, parser, should_stop),
            SrcLang::Geo(p) => Ok(Some(geo::geo_outline(raw, &p))),
        }
    }
}

/// 同一族共用一套符号提取规则（JS / TS / TSX 语法树节点基本一致）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    Js,
    Python,
    Rust,
    C,
    Cpp,
    Go,
    Java,
    CSharp,
    Lua,
    Lean,
}

impl Lang {
    pub const ALL: [Lang; 13] = [
        Lang::JavaScript,
        Lang::TypeScript,
        Lang::Tsx,
        Lang::Python,
        Lang::Rust,
        Lang::C,
        Lang::Cpp,
        Lang::Go,
        Lang::Java,
        Lang::CSharp,
        Lang::Lua,
        Lang::Vue,
        Lang::Lean,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Lang::JavaScript => "javascript",
            Lang::TypeScript => "typescript",
            Lang::Tsx => "tsx",
            Lang::Python => "python",
            Lang::Rust => "rust",
            Lang::C => "c",
            Lang::Cpp => "cpp",
            Lang::Go => "go",
            Lang::Java => "java",
            Lang::CSharp => "c_sharp",
            Lang::Lua => "lua",
            Lang::Vue => "vue",
            Lang::Lean => "lean",
        }
    }

    pub fn family(self) -> Family {
        match self {
            Lang::JavaScript | Lang::TypeScript | Lang::Tsx | Lang::Vue => Family::Js,
            Lang::Python => Family::Python,
            Lang::Rust => Family::Rust,
            Lang::C => Family::C,
            Lang::Cpp => Family::Cpp,
            Lang::Go => Family::Go,
            Lang::Java => Family::Java,
            Lang::CSharp => Family::CSharp,
            Lang::Lua => Family::Lua,
            Lang::Lean => Family::Lean,
        }
    }

    /// 接受语言名或扩展名（不带点），大小写不敏感。
    pub fn from_name(name: &str) -> Option<Lang> {
        match name.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
            "javascript" | "js" | "jsx" | "mjs" | "cjs" => Some(Lang::JavaScript),
            "typescript" | "ts" | "mts" | "cts" => Some(Lang::TypeScript),
            "tsx" => Some(Lang::Tsx),
            "python" | "py" | "pyi" => Some(Lang::Python),
            "rust" | "rs" => Some(Lang::Rust),
            "c" => Some(Lang::C),
            "cpp" | "cxx" | "cc" | "h" | "hpp" | "hxx" | "hh" | "c++" | "h++" | "cppm" | "ixx" | "mxx" | "cxxm" => Some(Lang::Cpp),
            "go" => Some(Lang::Go),
            "java" => Some(Lang::Java),
            "csharp" | "cs" | "c#" | "c_sharp" => Some(Lang::CSharp),
            "lua" => Some(Lang::Lua),
            // Vue SFC：扩展名 .vue 与语言名 vue 都认（outline 分支可能收到 lang 或 path）。
            "vue" => Some(Lang::Vue),
            "lean" | "lean4" => Some(Lang::Lean),
            _ => None,
        }
    }

    pub fn from_path(path: &Path) -> Option<Lang> {
        let ext = path.extension()?.to_str()?;
        Lang::from_name(ext)
    }

    /// 判断是否为编译型二进制扩展名
    pub fn is_binary_extension(ext: &str) -> bool {
        matches!(
            ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str(),
            "exe" | "dll" | "so" | "node" | "dylib" | "wasm" | "bin" | "o" | "obj" | "a" | "lib" | "pdb"
        )
    }

    /// 从文件路径判断是否为二进制文件
    pub fn is_binary_path(path: &Path) -> bool {
        path.extension()
            .and_then(|ext| ext.to_str())
            .map(Self::is_binary_extension)
            .unwrap_or(false)
    }
    pub fn ts_language(self) -> Language {
        match self {
            Lang::JavaScript => tree_sitter_javascript::LANGUAGE.into(),
            Lang::TypeScript => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            Lang::Tsx => tree_sitter_typescript::LANGUAGE_TSX.into(),
            Lang::Python => tree_sitter_python::LANGUAGE.into(),
            Lang::Rust => tree_sitter_rust::LANGUAGE.into(),
            Lang::C => tree_sitter_c::LANGUAGE.into(),
            Lang::Cpp => tree_sitter_cpp::LANGUAGE.into(),
            Lang::Go => tree_sitter_go::LANGUAGE.into(),
            Lang::Java => tree_sitter_java::LANGUAGE.into(),
            Lang::CSharp => tree_sitter_c_sharp::LANGUAGE.into(),
            Lang::Lua => tree_sitter_lua::LANGUAGE.into(),
            // 兜底：Vue 的真实解析语言由 sfc::prepare 推断并覆盖；走到这里说明
            // 调用方未经 prepare 直接解析 .vue，用 TS 超集尽量兜住（见 sfc.rs 第 4 条）。
            Lang::Vue => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            // 兜底：Lean 4 全链路已在 symbols / facts / validation 入口分派至 crate::lean。
            Lang::Lean => tree_sitter_lua::LANGUAGE.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_names_and_extensions() {
        assert_eq!(Lang::from_path(Path::new("src/a.mjs")), Some(Lang::JavaScript));
        assert_eq!(Lang::from_path(Path::new("App.TSX")), Some(Lang::Tsx));
        assert_eq!(Lang::from_path(Path::new("lib.rs")), Some(Lang::Rust));
        assert_eq!(Lang::from_path(Path::new("README.md")), None);
        assert_eq!(Lang::from_name("TypeScript"), Some(Lang::TypeScript));
        assert_eq!(Lang::from_name(".py"), Some(Lang::Python));
        assert_eq!(Lang::from_path(Path::new("src/App.vue")), Some(Lang::Vue));
        assert_eq!(Lang::from_name("vue"), Some(Lang::Vue));
        // 归族是 .vue 能进入 facts/findSymbols 扫描的前提，单独锁死。
        assert_eq!(Lang::Vue.family(), Family::Js);
        assert_eq!(Lang::from_path(Path::new("MyPkg/Basic.lean")), Some(Lang::Lean));
        assert_eq!(Lang::from_name("lean4"), Some(Lang::Lean));
        assert_eq!(Lang::Lean.family(), Family::Lean);
    }
}