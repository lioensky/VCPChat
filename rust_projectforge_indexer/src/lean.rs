//! Lean 4 原生轻量解析器（零外部 C grammar 依赖）。
//!
//! 设计原则：
//! - Lean 4 允许用户通过 `notation / infix / macro / elab` 动态扩展语法，
//!   社区 Tree-sitter grammar 对数学记号与 Lean 4.36 `module / public section` 误报率高；
//! - 本模块仿照 `Lang::Vue -> sfc.rs` 范式，为 `Lang::Lean` 提供单趟 UTF-8 安全的：
//!   1. `outline`: 精确处理嵌套 `/- ... -/` 块注释、撇号标识符 `x'`、多段 `namespace A.B` 栈、
//!      修饰符链与 `/-- doc -/` 注释吸附，提取符号完整区间与签名；
//!   2. `extract_facts_with_outline`: 提取 `[public] import Mod.Path`、导出名与契约签名；
//!   3. `mask_non_code` / `extract_import_specs`: 供 `native_refs` 零噪声分层引用检索；
//!   4. `lex_diagnostics`: 落盘前微秒级保守门禁，仅拦截未闭合注释/字符串/括号/具名 `end` 失配。

use crate::symbols::{normalize_source, Outline, Symbol};

const MAX_SIGNATURE_CHARS: usize = 200;

/// 纯底层词法门禁诊断（零反向依赖 `validation` 模块）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeanLexIssue {
    pub line: usize,
    pub column: usize,
    pub rule_id: &'static str,
    pub message: String,
}

/// 单趟提取的 Lean 4 导入与公开契约摘要（零反向依赖 `facts` 模块）。
#[derive(Debug, Clone, Default)]
pub struct LeanOutlineExtras {
    pub imports: Vec<(String, usize)>,
    pub exports: Vec<String>,
    pub contracts: Vec<(String, usize, String)>,
}

/// 判断字符是否可作为 Lean 4 标识符的后续字符（含常见 Unicode 字母/上下标与撇号 `'`）。
#[inline]
fn is_lean_ident_continue(c: char) -> bool {
    c.is_alphanumeric()
        || matches!(c, '_' | '\'' | '?' | '!')
        || matches!(c as u32, 0x2070..=0x209F | 0x0370..=0x03FF | 0x2100..=0x214F)
}

#[inline]
fn is_lean_ident_start(c: char) -> bool {
    c.is_alphabetic() || c == '_' || matches!(c as u32, 0x0370..=0x03FF)
}

/// 检查从 `chars[idx]`（必为 `'`）开始是否为单行合法 Lean 4 字符字面量，
/// 若是返回闭合 `'` 之后的字符索引。
fn match_char_literal(chars: &[(usize, char)], idx: usize) -> Option<usize> {
    let next = chars.get(idx + 1).map(|&(_, c)| c)?;
    if next == '\n' || next == '\r' || next == '\'' {
        return None;
    }
    if next == '\\' {
        let esc = chars.get(idx + 2).map(|&(_, c)| c)?;
        match esc {
            'n' | 'r' | 't' | '\\' | '\'' | '"' | '0' => {
                if chars.get(idx + 3).map(|&(_, c)| c) == Some('\'') {
                    return Some(idx + 4);
                }
            }
            'x' => {
                // \xHH
                if chars.get(idx + 5).map(|&(_, c)| c) == Some('\'')
                    && chars[idx + 3..idx + 5].iter().all(|&(_, c)| c.is_ascii_hexdigit())
                {
                    return Some(idx + 6);
                }
            }
            'u' => {
                // \uHHHH
                if chars.get(idx + 7).map(|&(_, c)| c) == Some('\'')
                    && chars[idx + 3..idx + 7].iter().all(|&(_, c)| c.is_ascii_hexdigit())
                {
                    return Some(idx + 8);
                }
            }
            _ => {}
        }
        return None;
    }
    if chars.get(idx + 2).map(|&(_, c)| c) == Some('\'') {
        return Some(idx + 3);
    }
    None
}

/// 与 `native_refs::mask_non_code` 同口径：1 = 代码字符起始字节，0 = 注释 / 字符串 / 字符字面量。
pub fn mask_non_code(text: &str) -> Vec<u8> {
    let mut code = vec![0u8; text.len()];
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut i = 0usize;
    let mut block_depth = 0usize;
    let mut in_string = false;
    let mut in_line_comment = false;
    let mut prev_code_char: Option<char> = None;

    while i < chars.len() {
        let (byte_pos, c) = chars[i];
        let next = chars.get(i + 1).map(|&(_, ch)| ch);

        if in_line_comment {
            if c == '\n' {
                in_line_comment = false;
                code[byte_pos] = 1;
                prev_code_char = Some('\n');
            }
            i += 1;
            continue;
        }

        if block_depth > 0 {
            if c == '/' && next == Some('-') {
                block_depth += 1;
                i += 2;
                continue;
            }
            if c == '-' && next == Some('/') {
                block_depth -= 1;
                i += 2;
                continue;
            }
            i += 1;
            continue;
        }

        if in_string {
            if c == '\\' && i + 1 < chars.len() {
                i += 2;
                continue;
            }
            if c == '"' {
                in_string = false;
            }
            i += 1;
            continue;
        }

        // 块注释开始 `/-`（必须在 `--` 之前判断，确保 `/--` 与 `/-!` 走块注释分支）
        if c == '/' && next == Some('-') {
            block_depth = 1;
            prev_code_char = Some(' ');
            i += 2;
            continue;
        }

        // 行注释 `--`（位于行首或空白之后，且非自定义箭头 `-->`）
        if c == '-'
            && next == Some('-')
            && chars.get(i + 2).map(|&(_, ch)| ch) != Some('>')
            && prev_code_char.is_none_or(|p| p.is_whitespace())
        {
            in_line_comment = true;
            i += 2;
            continue;
        }

        // 双引号字符串
        if c == '"' {
            in_string = true;
            prev_code_char = Some('"');
            i += 1;
            continue;
        }

        // 字符字面量：仅当前一字符非标识符字符时才尝试匹配，保护 `x'` / `f₁''`
        if c == '\'' && !prev_code_char.is_some_and(is_lean_ident_continue) {
            if let Some(after) = match_char_literal(&chars, i) {
                prev_code_char = Some('\'');
                i = after;
                continue;
            }
        }

        code[byte_pos] = 1;
        prev_code_char = Some(c);
        i += 1;
    }

    code
}

/// 剥离单行中的行注释与内联块注释，保留代码净文本（基于已扫描的 `code_mask` 切片）。
fn line_code_slice(line: &str, line_mask: &[u8]) -> String {
    let mut out = String::with_capacity(line.len());
    for (idx, ch) in line.char_indices() {
        if line_mask.get(idx).copied().unwrap_or(0) == 1 {
            out.push(ch);
        } else {
            out.push(' ');
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ScopeKind {
    Namespace,
    Section,
    Mutual,
}

#[derive(Debug, Clone)]
struct ScopeFrame {
    kind: ScopeKind,
    name: Option<String>,
    symbol_idx: Option<usize>,
}

/// 解析行首属性与修饰符后，拆出声明关键字、名称与其余文本。
struct ParsedDecl<'a> {
    kind: &'static str,
    name: String,
    is_private: bool,
    is_anonymous: bool,
    rest: &'a str,
}

fn is_modifier_word(w: &str) -> bool {
    matches!(
        w,
        "public"
            | "private"
            | "protected"
            | "noncomputable"
            | "partial"
            | "unsafe"
            | "nonrec"
            | "scoped"
            | "local"
            | "meta"
    )
}

fn decl_keyword_kind(w: &str) -> Option<&'static str> {
    match w {
        "theorem" => Some("theorem"),
        "lemma" => Some("lemma"),
        "def" => Some("function"),
        "abbrev" => Some("abbrev"),
        "opaque" => Some("opaque"),
        "axiom" => Some("axiom"),
        "structure" => Some("struct"),
        "class" => Some("class"),
        "inductive" => Some("inductive"),
        "instance" => Some("instance"),
        "example" => Some("example"),
        _ => None,
    }
}

/// 跳过行首的一个或多个 `@[...]` 属性块（按方括号深度配平）。
fn skip_leading_attrs(mut s: &str) -> &str {
    loop {
        let trimmed = s.trim_start();
        if !trimmed.starts_with("@[") {
            return trimmed;
        }
        let bytes = trimmed.as_bytes();
        let mut depth = 0usize;
        let mut i = 1usize;
        let mut closed = None;
        while i < bytes.len() {
            match bytes[i] {
                b'[' => depth += 1,
                b']' => {
                    depth = depth.saturating_sub(1);
                    if depth == 0 {
                        closed = Some(i + 1);
                        break;
                    }
                }
                _ => {}
            }
            i += 1;
        }
        match closed {
            Some(end) => s = &trimmed[end..],
            None => return "",
        }
    }
}

fn take_word(s: &str) -> (&str, &str) {
    let s = s.trim_start();
    let end = s
        .char_indices()
        .find(|&(_, c)| c.is_whitespace() || matches!(c, '(' | ')' | '[' | ']' | '{' | '}' | ':' | ',' | ';'))
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    (&s[..end], &s[end..])
}

/// 解析 Lean 4 标识符（支持 `Foo.bar` 或法国引号 `«weird name»`）。
fn take_lean_name(s: &str) -> (Option<String>, &str) {
    let s = s.trim_start();
    if s.is_empty() {
        return (None, s);
    }
    if let Some(rest) = s.strip_prefix('«') {
        if let Some(end) = rest.find('»') {
            let name = format!("«{}»", &rest[..end]);
            return (Some(name), &rest[end + '»'.len_utf8()..]);
        }
    }
    let first = s.chars().next().unwrap();
    if !is_lean_ident_start(first) {
        return (None, s);
    }
    let end = s
        .char_indices()
        .find(|&(_, c)| !is_lean_ident_continue(c) && c != '.')
        .map(|(i, _)| i)
        .unwrap_or(s.len());
    let raw = s[..end].trim_end_matches('.');
    if raw.is_empty() {
        (None, s)
    } else {
        (Some(raw.to_string()), &s[raw.len()..])
    }
}

fn parse_decl_line<'a>(code_line: &'a str, line_no: usize) -> Option<ParsedDecl<'a>> {
    let mut cur = skip_leading_attrs(code_line);
    let mut is_private = false;
    loop {
        let (w, rest) = take_word(cur);
        if w.is_empty() {
            return None;
        }
        if is_modifier_word(w) {
            if w == "private" {
                is_private = true;
            }
            cur = skip_leading_attrs(rest);
            continue;
        }
        let kind = decl_keyword_kind(w)?;
        if w == "example" {
            return Some(ParsedDecl {
                kind,
                name: format!("example_L{line_no}"),
                is_private: true,
                is_anonymous: true,
                rest,
            });
        }
        let after_kw = rest.trim_start();
        // `class inductive Foo` 复合关键字
        let (kind, after_kw) = if w == "class" {
            let (next_w, next_rest) = take_word(after_kw);
            if next_w == "inductive" {
                ("class", next_rest.trim_start())
            } else {
                (kind, after_kw)
            }
        } else {
            (kind, after_kw)
        };

        // 跳过可选优先级 `(priority := ...)`（仅 instance 常见）
        let after_prio = if w == "instance" && after_kw.starts_with("(priority") {
            if let Some(close) = after_kw.find(')') {
                after_kw[close + 1..].trim_start()
            } else {
                after_kw
            }
        } else {
            after_kw
        };

        let (name_opt, tail) = take_lean_name(after_prio);
        match name_opt {
            Some(name) => {
                // `instance [DecidableEq α] : ...` 的 name 会是 None（因为 `[` 起头）；
                // 若写 `instance : Foo` 也是 None（`:` 起头）。
                return Some(ParsedDecl {
                    kind,
                    name,
                    is_private,
                    is_anonymous: false,
                    rest: tail,
                });
            }
            None if w == "instance" => {
                return Some(ParsedDecl {
                    kind,
                    name: format!("inst_L{line_no}"),
                    is_private,
                    is_anonymous: true,
                    rest: after_prio,
                });
            }
            None => return None,
        }
    }
}

/// 判断一行代码（已去注释）是否为命令级语句起点（用于闭合前一个声明的区间）。
fn is_command_head(code_line: &str) -> bool {
    let trimmed = skip_leading_attrs(code_line);
    if trimmed.is_empty() {
        return false;
    }
    if trimmed.starts_with('#') {
        let rest = &trimmed[1..];
        if rest.chars().next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_') {
            return true;
        }
    }
    let mut cur = trimmed;
    loop {
        let (w, rest) = take_word(cur);
        if w.is_empty() {
            return false;
        }
        if is_modifier_word(w) {
            cur = skip_leading_attrs(rest);
            continue;
        }
        return matches!(
            w,
            "import"
                | "module"
                | "namespace"
                | "section"
                | "mutual"
                | "end"
                | "open"
                | "export"
                | "variable"
                | "universe"
                | "universes"
                | "attribute"
                | "set_option"
                | "notation"
                | "infix"
                | "infixl"
                | "infixr"
                | "prefix"
                | "postfix"
                | "syntax"
                | "macro"
                | "macro_rules"
                | "elab"
                | "elab_rules"
                | "declare_syntax_cat"
                | "initialize"
                | "builtin_initialize"
                | "deriving"
                | "theorem"
                | "lemma"
                | "def"
                | "abbrev"
                | "opaque"
                | "axiom"
                | "structure"
                | "class"
                | "inductive"
                | "instance"
                | "example"
        );
    }
}

/// 抽取声明的紧凑签名（截断在顶层 `:=`、`where` 或 `| ... =>` 之前，最多 `MAX_SIGNATURE_CHARS` 字符）。
fn extract_lean_signature(lines: &[&str], code_lines: &[String], start_idx: usize, end_idx: usize) -> String {
    let mut acc = String::new();
    let mut paren = 0i32;
    let mut bracket = 0i32;
    let mut brace = 0i32;
    let mut pending_let_assigns = 0usize;

    let max_idx = end_idx.min(start_idx.saturating_add(16)).min(lines.len().saturating_sub(1));
    'outer: for row in start_idx..=max_idx {
        let raw_code = code_lines[row].trim();
        if raw_code.is_empty() {
            continue;
        }
        // 非首行的匹配分支 `| pat =>` 标志着函数体开始（保护绝对值 `|x| ≤ 1`）
        if row > start_idx && paren == 0 && bracket == 0 && brace == 0 {
            if raw_code.starts_with('|') && raw_code.contains("=>") {
                break;
            }
        }
        if !acc.is_empty() {
            acc.push(' ');
        }
        let chars: Vec<(usize, char)> = raw_code.char_indices().collect();
        let mut i = 0usize;
        while i < chars.len() {
            let (bp, c) = chars[i];
            let next = chars.get(i + 1).map(|&(_, ch)| ch);
            match c {
                '(' => paren += 1,
                ')' => paren = (paren - 1).max(0),
                '[' => bracket += 1,
                ']' => bracket = (bracket - 1).max(0),
                '{' => brace += 1,
                '}' => brace = (brace - 1).max(0),
                _ => {}
            }
            if paren == 0 && bracket == 0 && brace == 0 {
                // `let` / `letI` / `haveI` 消耗一次 `:=`
                if is_lean_ident_start(c)
                    && (i == 0 || !is_lean_ident_continue(chars[i - 1].1))
                {
                    let (w, _) = take_word(&raw_code[bp..]);
                    if matches!(w, "let" | "letI" | "haveI") {
                        pending_let_assigns += 1;
                    } else if w == "where" && row >= start_idx && !acc.trim().is_empty() {
                        break 'outer;
                    }
                }
                if c == ':' && next == Some('=') {
                    if pending_let_assigns > 0 {
                        pending_let_assigns -= 1;
                    } else {
                        break 'outer;
                    }
                }
            }
            acc.push(c);
            if acc.chars().count() >= MAX_SIGNATURE_CHARS {
                break 'outer;
            }
            i += 1;
        }
    }

    // 折叠连续空白
    let collapsed: String = acc.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > MAX_SIGNATURE_CHARS {
        let mut s: String = collapsed.chars().take(MAX_SIGNATURE_CHARS.saturating_sub(1)).collect();
        s.push('…');
        s
    } else {
        collapsed
    }
}

/// 扫描行首缩进（空格数，Tab 折算 4 空格）。
fn line_indent(line: &str) -> usize {
    let mut n = 0usize;
    for b in line.bytes() {
        match b {
            b' ' => n += 1,
            b'\t' => n += 4,
            _ => break,
        }
    }
    n
}

fn count_lines_exact(source: &str) -> usize {
    if source.is_empty() {
        return 0;
    }
    let n = source.matches('\n').count();
    if source.ends_with('\n') { n } else { n + 1 }
}

/// 单趟同时产出 Lean 4 `Outline` 与导入/导出契约摘要。
pub fn outline_with_extras(raw: &str) -> (Outline, LeanOutlineExtras) {
    let source = normalize_source(raw);
    let line_count = count_lines_exact(&source);
    let mask = mask_non_code(&source);

    // 切分每行及对应掩码起止字节
    let mut lines: Vec<&str> = Vec::new();
    let mut line_starts: Vec<usize> = Vec::new();
    let mut pos = 0usize;
    for seg in source.split('\n') {
        lines.push(seg);
        line_starts.push(pos);
        pos += seg.len() + 1;
    }
    // 若以 `\n` 结尾，split 会多出一个尾空串，去掉以对齐 line_count
    if source.ends_with('\n') && !lines.is_empty() {
        lines.pop();
        line_starts.pop();
    }

    let code_lines: Vec<String> = lines
        .iter()
        .enumerate()
        .map(|(idx, line)| {
            let s = line_starts[idx];
            let e = s + line.len();
            line_code_slice(line, &mask[s..e])
        })
        .collect();

    // 预计算每一行的块注释/纯注释/纯属性特征，方便回溯 `full_start`
    let mut is_pure_comment_or_attr: Vec<bool> = vec![false; lines.len()];
    for (idx, line) in lines.iter().enumerate() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let code_trim = code_lines[idx].trim();
        if code_trim.is_empty() {
            // 整行都在注释里（`-- ...` 或 `/- ... -/`）
            is_pure_comment_or_attr[idx] = true;
        } else if code_trim.starts_with("@[") && skip_leading_attrs(code_trim).is_empty() {
            // 独立属性行 `@[simp, grind]`
            is_pure_comment_or_attr[idx] = true;
        }
    }

    // 计算某行向上吸附紧邻注释/属性后的 `full_start`（0-based 行下标）
    let compute_full_start_idx = |decl_idx: usize, floor_idx: usize| -> usize {
        let mut cur = decl_idx;
        while cur > floor_idx {
            let prev = cur - 1;
            if is_pure_comment_or_attr[prev] {
                // 不向上跨越 `/-! ... -/` 模块顶层文档块
                if lines[prev].trim_start().starts_with("/-!") {
                    break;
                }
                cur = prev;
            } else {
                break;
            }
        }
        cur
    };

    // 找 `before_idx` 之前最近一行非空代码/正文行（用于收敛上一个符号的 `end`）
    let prev_non_empty_idx = |before_idx: usize, min_idx: usize| -> usize {
        let mut cur = before_idx;
        while cur > min_idx {
            cur -= 1;
            if !lines[cur].trim().is_empty() {
                return cur;
            }
        }
        min_idx
    };

    let mut symbols: Vec<Symbol> = Vec::new();
    let mut symbol_is_private: Vec<bool> = Vec::new();
    let mut symbol_is_anon: Vec<bool> = Vec::new();
    let mut scopes: Vec<ScopeFrame> = Vec::new();
    let mut active_decl: Option<usize> = None;
    let mut extras = LeanOutlineExtras::default();

    let close_active_decl = |active_decl: &mut Option<usize>,
                             symbols: &mut Vec<Symbol>,
                             next_attach_idx: usize| {
        if let Some(sym_idx) = active_decl.take() {
            let start_idx = symbols[sym_idx].start.saturating_sub(1);
            let end_idx = prev_non_empty_idx(next_attach_idx, start_idx);
            symbols[sym_idx].end = end_idx + 1;
        }
    };

    let mut last_boundary_idx = 0usize;

    for idx in 0..lines.len() {
        let line_no = idx + 1;
        let code_line = &code_lines[idx];
        let trimmed = code_line.trim();
        if trimmed.is_empty() {
            continue;
        }

        let indent = line_indent(lines[idx]);
        let in_mutual = scopes.iter().any(|s| s.kind == ScopeKind::Mutual);
        // Lean 4 顶层及 namespace/section 内声明通常在 col 0（mutual 或偶见缩进放宽至 <= 4，但仅对强声明头生效）
        let at_command_col = indent == 0 || (in_mutual && indent <= 4);

        // 1. 提取 `[public|private|meta] import [all] Mod.Path`
        if at_command_col {
            let mut cur = skip_leading_attrs(trimmed);
            let mut saw_import = false;
            loop {
                let (w, rest) = take_word(cur);
                if matches!(w, "public" | "private" | "meta") {
                    cur = rest.trim_start();
                    continue;
                }
                if w == "import" {
                    saw_import = true;
                    cur = rest.trim_start();
                }
                break;
            }
            if saw_import {
                let (w1, rest1) = take_word(cur);
                let mod_src = if w1 == "all" { rest1.trim_start() } else { cur };
                if let (Some(mod_name), _) = take_lean_name(mod_src) {
                    extras.imports.push((mod_name, line_no));
                }
                last_boundary_idx = idx + 1;
                continue;
            }
        }

        if !at_command_col {
            continue;
        }

        // 2. 作用域开闭：`namespace` / `section` / `mutual` / `end`
        let head_clean = skip_leading_attrs(trimmed);
        let mut head_cur = head_clean;
        loop {
            let (w, rest) = take_word(head_cur);
            if matches!(w, "public" | "noncomputable" | "scoped" | "local") {
                head_cur = rest.trim_start();
            } else {
                break;
            }
        }
        let (kw, kw_rest) = take_word(head_cur);

        if kw == "namespace" {
            let attach_idx = compute_full_start_idx(idx, last_boundary_idx);
            close_active_decl(&mut active_decl, &mut symbols, attach_idx);
            if let (Some(full_ns), _) = take_lean_name(kw_rest) {
                for seg in full_ns.split('.').filter(|s| !s.is_empty()) {
                    let parent_idx = scopes.iter().rev().find_map(|s| s.symbol_idx);
                    let ns_prefix: Vec<&str> = scopes
                        .iter()
                        .filter(|s| s.kind == ScopeKind::Namespace)
                        .filter_map(|s| s.name.as_deref())
                        .collect();
                    let qualified = if ns_prefix.is_empty() {
                        seg.to_string()
                    } else {
                        format!("{}.{seg}", ns_prefix.join("."))
                    };
                    let depth = scopes.iter().filter(|s| s.symbol_idx.is_some()).count();
                    let sym_idx = symbols.len();
                    symbols.push(Symbol {
                        name: seg.to_string(),
                        kind: "namespace",
                        qualified,
                        start: line_no,
                        end: line_no,
                        full_start: attach_idx + 1,
                        depth,
                        parent: parent_idx,
                        signature: format!("namespace {seg}"),
                    });
                    symbol_is_private.push(true);
                    symbol_is_anon.push(false);
                    scopes.push(ScopeFrame {
                        kind: ScopeKind::Namespace,
                        name: Some(seg.to_string()),
                        symbol_idx: Some(sym_idx),
                    });
                }
            }
            last_boundary_idx = idx + 1;
            continue;
        }

        if kw == "section" {
            let attach_idx = compute_full_start_idx(idx, last_boundary_idx);
            close_active_decl(&mut active_decl, &mut symbols, attach_idx);
            let (sec_name, _) = take_lean_name(kw_rest);
            scopes.push(ScopeFrame {
                kind: ScopeKind::Section,
                name: sec_name,
                symbol_idx: None,
            });
            last_boundary_idx = idx + 1;
            continue;
        }

        if kw == "mutual" {
            let attach_idx = compute_full_start_idx(idx, last_boundary_idx);
            close_active_decl(&mut active_decl, &mut symbols, attach_idx);
            scopes.push(ScopeFrame {
                kind: ScopeKind::Mutual,
                name: None,
                symbol_idx: None,
            });
            last_boundary_idx = idx + 1;
            continue;
        }

        if kw == "end" {
            let attach_idx = compute_full_start_idx(idx, last_boundary_idx);
            close_active_decl(&mut active_decl, &mut symbols, attach_idx);
            let (end_name_opt, _) = take_lean_name(kw_rest);
            match end_name_opt {
                None => {
                    if let Some(frame) = scopes.pop() {
                        if let Some(sym_idx) = frame.symbol_idx {
                            symbols[sym_idx].end = line_no;
                        }
                    }
                }
                Some(end_name) => {
                    let segs: Vec<&str> = end_name.split('.').filter(|s| !s.is_empty()).collect();
                    for seg in segs.into_iter().rev() {
                        if let Some(pos) = scopes
                            .iter()
                            .rposition(|f| f.name.as_deref() == Some(seg))
                        {
                            while scopes.len() > pos {
                                if let Some(frame) = scopes.pop() {
                                    if let Some(sym_idx) = frame.symbol_idx {
                                        symbols[sym_idx].end = line_no;
                                    }
                                }
                            }
                        }
                    }
                }
            }
            last_boundary_idx = idx + 1;
            continue;
        }

        // 3. 声明解析：`theorem / lemma / def / abbrev / structure / class / inductive / instance / axiom / opaque / example`
        if let Some(parsed) = parse_decl_line(trimmed, line_no) {
            let attach_idx = compute_full_start_idx(idx, last_boundary_idx);
            close_active_decl(&mut active_decl, &mut symbols, attach_idx);

            let parent_idx = scopes.iter().rev().find_map(|s| s.symbol_idx);
            let ns_prefix: Vec<&str> = scopes
                .iter()
                .filter(|s| s.kind == ScopeKind::Namespace)
                .filter_map(|s| s.name.as_deref())
                .collect();
            let qualified = if ns_prefix.is_empty() {
                parsed.name.clone()
            } else {
                format!("{}.{}", ns_prefix.join("."), parsed.name)
            };
            let depth = scopes.iter().filter(|s| s.symbol_idx.is_some()).count();
            let sym_idx = symbols.len();
            symbols.push(Symbol {
                name: parsed.name,
                kind: parsed.kind,
                qualified,
                start: line_no,
                end: line_no,
                full_start: attach_idx + 1,
                depth,
                parent: parent_idx,
                signature: String::new(),
            });
            symbol_is_private.push(parsed.is_private);
            symbol_is_anon.push(parsed.is_anonymous);
            active_decl = Some(sym_idx);
            last_boundary_idx = idx + 1;
            let _ = parsed.rest;
            continue;
        }

        // 4. 其他顶层命令（`open / variable / set_option / attribute / #check / notation` 等）
        if is_command_head(trimmed) {
            let attach_idx = compute_full_start_idx(idx, last_boundary_idx);
            close_active_decl(&mut active_decl, &mut symbols, attach_idx);
            last_boundary_idx = idx + 1;
        }
    }

    // 文件末尾闭合未决声明与命名空间
    let eof_last_non_empty = if lines.is_empty() {
        0
    } else {
        prev_non_empty_idx(lines.len(), 0)
    };
    if let Some(sym_idx) = active_decl.take() {
        let start_idx = symbols[sym_idx].start.saturating_sub(1);
        symbols[sym_idx].end = eof_last_non_empty.max(start_idx) + 1;
    }
    while let Some(frame) = scopes.pop() {
        if let Some(sym_idx) = frame.symbol_idx {
            let start_idx = symbols[sym_idx].start.saturating_sub(1);
            symbols[sym_idx].end = eof_last_non_empty.max(start_idx) + 1;
        }
    }

    // 填充每个非 namespace 声明的紧凑签名，并写入 FileFacts.exports / contracts
    for (i, sym) in symbols.iter_mut().enumerate() {
        if sym.kind == "namespace" {
            continue;
        }
        let s_idx = sym.start.saturating_sub(1);
        let e_idx = sym.end.saturating_sub(1);
        sym.signature = extract_lean_signature(&lines, &code_lines, s_idx, e_idx);

        if !symbol_is_private[i] && !symbol_is_anon[i] {
            if !extras.exports.contains(&sym.name) {
                extras.exports.push(sym.name.clone());
            }
            if sym.qualified != sym.name && !extras.exports.contains(&sym.qualified) {
                extras.exports.push(sym.qualified.clone());
            }
            if extras.contracts.len() < 128 && !sym.signature.is_empty() {
                extras.contracts.push((sym.qualified.clone(), sym.start, sym.signature.clone()));
            }
        }
    }

    let has_error = !lex_issues(&source).is_empty();

    let outline = Outline {
        lang: "lean",
        has_error,
        line_count,
        symbols,
    };

    (outline, extras)
}

pub fn outline(raw: &str) -> Outline {
    outline_with_extras(raw).0
}

/// 提取 Lean 4 源码前部所有 `[public|private|meta] import [all] Mod.Path` 的模块名（供 `native_refs` 使用）。
pub fn extract_import_specs(text: &str) -> Vec<String> {
    let source = normalize_source(text);
    let mask = mask_non_code(&source);
    let mut specs = Vec::new();
    let mut pos = 0usize;
    for line in source.split('\n').take(160) {
        let end = pos + line.len();
        let code = line_code_slice(line, &mask[pos..end]);
        pos = end + 1;
        let mut cur = skip_leading_attrs(code.trim());
        loop {
            let (w, rest) = take_word(cur);
            if matches!(w, "public" | "private" | "meta") {
                cur = rest.trim_start();
            } else {
                break;
            }
        }
        let (w, rest) = take_word(cur);
        if w == "import" {
            let (w1, rest1) = take_word(rest);
            let mod_src = if w1 == "all" { rest1.trim_start() } else { rest.trim_start() };
            if let (Some(mod_name), _) = take_lean_name(mod_src) {
                if !specs.contains(&mod_name) {
                    specs.push(mod_name);
                }
            }
        }
    }
    specs
}

/// 落盘前微秒级保守词法门禁（宁放勿冤）：
/// 仅拦截 4 类确定性词法/结构破损：
/// 1. EOF 未闭合嵌套块注释 `/- ... -/`；
/// 2. EOF 未闭合双引号字符串 `"..."`；
/// 3. 非注释/字符串区的 ASCII `()`、`[]`、`{}` 括号栈失配；
/// 4. 显式具名 `end Bar` 无法匹配当前任何已打开的命名 `namespace/section`。
pub fn lex_issues(src: &str) -> Vec<LeanLexIssue> {
    let mut diags = Vec::new();
    let chars: Vec<(usize, char)> = src.char_indices().collect();
    let mut i = 0usize;
    let mut line = 1usize;
    let mut col = 1usize;
    let mut block_stack: Vec<(usize, usize)> = Vec::new();
    let mut string_open: Option<(usize, usize)> = None;
    let mut in_line_comment = false;
    let mut prev_code_char: Option<char> = None;
    let mut delim_stack: Vec<(char, usize, usize)> = Vec::new();

    let push_diag = |diags: &mut Vec<LeanLexIssue>, line: usize, col: usize, rule: &'static str, msg: String| {
        if diags.len() < 64 {
            diags.push(LeanLexIssue {
                line: line.max(1),
                column: col.max(1),
                rule_id: rule,
                message: msg,
            });
        }
    };

    while i < chars.len() {
        let (_, c) = chars[i];
        let next = chars.get(i + 1).map(|&(_, ch)| ch);

        if in_line_comment {
            if c == '\n' {
                in_line_comment = false;
                line += 1;
                col = 1;
                prev_code_char = Some('\n');
            } else {
                col += 1;
            }
            i += 1;
            continue;
        }

        if !block_stack.is_empty() {
            if c == '/' && next == Some('-') {
                block_stack.push((line, col));
                i += 2;
                col += 2;
                continue;
            }
            if c == '-' && next == Some('/') {
                block_stack.pop();
                i += 2;
                col += 2;
                continue;
            }
            if c == '\n' {
                line += 1;
                col = 1;
            } else {
                col += 1;
            }
            i += 1;
            continue;
        }

        if string_open.is_some() {
            if c == '\\' && i + 1 < chars.len() {
                if next == Some('\n') {
                    line += 1;
                    col = 1;
                } else {
                    col += 2;
                }
                i += 2;
                continue;
            }
            if c == '"' {
                string_open = None;
                col += 1;
                i += 1;
                continue;
            }
            if c == '\n' {
                line += 1;
                col = 1;
            } else {
                col += 1;
            }
            i += 1;
            continue;
        }

        // 块注释开始 `/-`
        if c == '/' && next == Some('-') {
            block_stack.push((line, col));
            prev_code_char = Some(' ');
            i += 2;
            col += 2;
            continue;
        }

        // 行注释 `--`
        if c == '-'
            && next == Some('-')
            && chars.get(i + 2).map(|&(_, ch)| ch) != Some('>')
            && prev_code_char.is_none_or(|p| p.is_whitespace())
        {
            in_line_comment = true;
            i += 2;
            col += 2;
            continue;
        }

        // 双引号字符串
        if c == '"' {
            string_open = Some((line, col));
            prev_code_char = Some('"');
            i += 1;
            col += 1;
            continue;
        }

        // 字符字面量
        if c == '\'' && !prev_code_char.is_some_and(is_lean_ident_continue) {
            if let Some(after) = match_char_literal(&chars, i) {
                let consumed = after - i;
                prev_code_char = Some('\'');
                i = after;
                col += consumed;
                continue;
            }
        }

        // 括号栈校验
        match c {
            '(' | '[' | '{' => delim_stack.push((c, line, col)),
            ')' | ']' | '}' => {
                let expected_open = match c {
                    ')' => '(',
                    ']' => '[',
                    '}' => '{',
                    _ => unreachable!(),
                };
                match delim_stack.last().copied() {
                    Some((open, _, _)) if open == expected_open => {
                        delim_stack.pop();
                    }
                    Some((open, ol, oc)) => {
                        push_diag(
                            &mut diags,
                            line,
                            col,
                            "lean-delimiter-mismatch",
                            format!("Mismatched closing `{c}`; expected match for `{open}` opened at L{ol}:{oc}"),
                        );
                    }
                    None => {
                        push_diag(
                            &mut diags,
                            line,
                            col,
                            "lean-delimiter-unmatched",
                            format!("Unexpected closing `{c}` without matching opening delimiter"),
                        );
                    }
                }
            }
            _ => {}
        }

        if c == '\n' {
            line += 1;
            col = 1;
        } else {
            col += 1;
        }
        prev_code_char = Some(c);
        i += 1;
    }

    if let Some((ol, oc)) = block_stack.last().copied() {
        push_diag(
            &mut diags,
            ol,
            oc,
            "lean-unclosed-comment",
            format!("Unclosed Lean block comment `/-` opened at L{ol}:{oc}"),
        );
    }
    if let Some((ol, oc)) = string_open {
        push_diag(
            &mut diags,
            ol,
            oc,
            "lean-unclosed-string",
            format!("Unclosed string literal opened at L{ol}:{oc}"),
        );
    }
    if let Some((open, ol, oc)) = delim_stack.last().copied() {
        push_diag(
            &mut diags,
            ol,
            oc,
            "lean-unclosed-delimiter",
            format!("Unclosed `{open}` opened at L{ol}:{oc}"),
        );
    }

    // 4. 具名 `end Foo` 匹配校验（仅在词法完好时运行，避免注释未闭合引发级联误报）
    if diags.is_empty() {
        check_named_end_balance(src, &mut diags);
    }

    diags
}

fn check_named_end_balance(src: &str, diags: &mut Vec<LeanLexIssue>) {
    let mask = mask_non_code(src);
    let mut scopes: Vec<Option<String>> = Vec::new();
    let mut pos = 0usize;
    for (idx, line) in src.split('\n').enumerate() {
        let end = pos + line.len();
        let code = line_code_slice(line, &mask[pos..end]);
        pos = end + 1;
        if line_indent(line) != 0 {
            continue;
        }
        let mut cur = skip_leading_attrs(code.trim());
        loop {
            let (w, rest) = take_word(cur);
            if matches!(w, "public" | "noncomputable" | "scoped" | "local") {
                cur = rest.trim_start();
            } else {
                break;
            }
        }
        let (kw, rest) = take_word(cur);
        match kw {
            "namespace" => {
                if let (Some(full_ns), _) = take_lean_name(rest) {
                    for seg in full_ns.split('.').filter(|s| !s.is_empty()) {
                        scopes.push(Some(seg.to_string()));
                    }
                }
            }
            "section" => {
                let (sec_name, _) = take_lean_name(rest);
                scopes.push(sec_name);
            }
            "mutual" => scopes.push(None),
            "end" => {
                let (end_name_opt, _) = take_lean_name(rest);
                match end_name_opt {
                    None => {
                        scopes.pop();
                    }
                    Some(end_name) => {
                        let segs: Vec<&str> = end_name.split('.').filter(|s| !s.is_empty()).collect();
                        for seg in segs.into_iter().rev() {
                            if let Some(p) = scopes.iter().rposition(|s| s.as_deref() == Some(seg)) {
                                scopes.truncate(p);
                            } else {
                                diags.push(LeanLexIssue {
                                    line: idx + 1,
                                    column: 1,
                                    rule_id: "lean-end-mismatch",
                                    message: format!("`end {end_name}` does not match any open namespace or section"),
                                });
                                return;
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nested_block_comments_and_prime_identifiers() {
        let src = r#"
/- outer comment
   /- inner nested comment
      theorem fake_inside_comment : True := trivial
   -/
   still in outer comment
-/
namespace Alpha.Beta

/-- Documenting `real_thm'` with prime identifier. -/
@[simp]
theorem real_thm' (x' : Nat) : x' = x' := by
  -- inline comment with unmatched ( [ {
  rfl

end Alpha.Beta
"#;
        let (out, extras) = outline_with_extras(src);
        assert!(!out.has_error, "valid nested comments & prime idents must have zero errors");
        let names: Vec<&str> = out.symbols.iter().map(|s| s.qualified.as_str()).collect();
        assert_eq!(names, vec!["Alpha", "Alpha.Beta", "Alpha.Beta.real_thm'"]);
        let thm = &out.symbols[2];
        assert_eq!(thm.kind, "theorem");
        assert_eq!(thm.full_start, 10, "should absorb /-- doc -/ and @[simp]");
        assert_eq!(thm.start, 12);
        assert_eq!(thm.end, 14);
        assert!(thm.signature.contains("theorem real_thm' (x' : Nat) : x' = x'"));
        assert!(!thm.signature.contains("rfl"));
        assert!(extras.exports.contains(&"Alpha.Beta.real_thm'".to_string()));
        assert_eq!(extras.contracts.len(), 1);
    }

    #[test]
    fn handles_lean436_module_public_section_and_imports() {
        let src = r#"module

public import Mathlib.Data.Real.Basic
public import MyPkg.Core.Entropy

@[expose] public section

namespace DemoNs

private lemma helper (a : Nat) : a = a := rfl

noncomputable def weight (n : Nat) : Nat :=
  let k := n + 1
  k

theorem main_bound (x : Int) (h : |x| ≤ 1) :
    |x| ≤ 2 := by
  omega

end DemoNs
"#;
        let (out, extras) = outline_with_extras(src);
        assert!(!out.has_error);
        let imports: Vec<&str> = extras.imports.iter().map(|(s, _)| s.as_str()).collect();
        assert_eq!(imports, vec!["Mathlib.Data.Real.Basic", "MyPkg.Core.Entropy"]);
        let names: Vec<&str> = out.symbols.iter().map(|s| s.qualified.as_str()).collect();
        assert_eq!(names, vec!["DemoNs", "DemoNs.helper", "DemoNs.weight", "DemoNs.main_bound"]);
        // private lemma should not be in exports/contracts
        assert!(!extras.exports.contains(&"DemoNs.helper".to_string()));
        assert!(extras.exports.contains(&"DemoNs.weight".to_string()));
        assert!(extras.exports.contains(&"DemoNs.main_bound".to_string()));
        // absolute value |x| must NOT truncate signature early
        let main_sym = &out.symbols[3];
        assert!(main_sym.signature.contains("|x| ≤ 2"), "got sig: {}", main_sym.signature);
    }

    #[test]
    fn conservative_lex_gate_catches_real_corruption_only() {
        assert!(lex_issues("theorem ok (n : Nat) : n = n := by sorry\n").is_empty());
        assert!(lex_issues("infix:70 \" ⋈ \" => Nat.add\ndef f (x : Nat) := x ⋈ x\n").is_empty());

        let unclosed_comment = lex_issues("/- outer /- inner -/\ntheorem a : True := trivial\n");
        assert_eq!(unclosed_comment.len(), 1);
        assert_eq!(unclosed_comment[0].rule_id, "lean-unclosed-comment");

        let unclosed_str = lex_issues("def s := \"hello\n");
        assert_eq!(unclosed_str.len(), 1);
        assert_eq!(unclosed_str[0].rule_id, "lean-unclosed-string");

        let bad_delim = lex_issues("theorem bad (n : Nat : n = n := rfl\n");
        assert_eq!(bad_delim.len(), 1);
        assert_eq!(bad_delim[0].rule_id, "lean-unclosed-delimiter");

        let bad_end = lex_issues("namespace Foo\ntheorem x : True := trivial\nend Bar\n");
        assert_eq!(bad_end.len(), 1);
        assert_eq!(bad_end[0].rule_id, "lean-end-mismatch");
    }

    #[test]
    fn mask_non_code_ignores_comments_and_strings() {
        let src = "def target := 1 -- target in comment\n/- target /- target -/ -/\ndef s := \"target\"\n";
        let mask = mask_non_code(src);
        let hits: Vec<usize> = src
            .match_indices("target")
            .filter(|&(idx, _)| mask[idx] == 1)
            .map(|(idx, _)| idx)
            .collect();
        assert_eq!(hits.len(), 1, "only code occurrence of `target` should remain unmasked");
    }

    #[test]
    fn namespace_segment_by_segment_end_is_valid() {
        let src = "namespace A.B\ntheorem t1 : True := trivial\nend B\ntheorem t2 : True := trivial\nend A\n";
        assert!(lex_issues(src).is_empty());
        let out = outline(src);
        let q: Vec<&str> = out.symbols.iter().map(|s| s.qualified.as_str()).collect();
        assert_eq!(q, vec!["A", "A.B", "A.B.t1", "A.t2"]);
    }
}