//! Shared, zero-dependency Tree-sitter expression unwrapping & quote stripping helpers.
//!
//! Keeps policy choices explicit via [`UnwrapFlags`] so callers sharing the same AST grammar
//! do not diverge silently on comments, `await`, or TypeScript type wrappers.

use tree_sitter::Node;

/// Bitset selecting which transparent wrapper expression kinds to peel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct UnwrapFlags(u8);

impl UnwrapFlags {
    pub(crate) const PARENS: Self = Self(1 << 0);
    pub(crate) const NON_NULL: Self = Self(1 << 1);
    pub(crate) const AS_SATISFIES: Self = Self(1 << 2);
    pub(crate) const INSTANTIATION: Self = Self(1 << 3);
    pub(crate) const TYPE_ASSERT: Self = Self(1 << 4);
    pub(crate) const AWAIT: Self = Self(1 << 5);

    pub(crate) const fn union(self, rhs: Self) -> Self {
        Self(self.0 | rhs.0)
    }

    pub(crate) const fn contains(self, flag: Self) -> bool {
        (self.0 & flag.0) != 0
    }

    /// Parenthesized expressions only (e.g. `contract_check`).
    pub(crate) const PARENS_ONLY: Self = Self::PARENS;
    /// Parentheses + non-null + `as` / `satisfies` (e.g. `symbols`).
    pub(crate) const TS_VALUE: Self = Self::PARENS.union(Self::NON_NULL).union(Self::AS_SATISFIES);
    /// Compile-time transparent wrappers that preserve runtime identity (e.g. `field_slice`).
    pub(crate) const TRANSPARENT: Self = Self::TS_VALUE
        .union(Self::INSTANTIATION)
        .union(Self::TYPE_ASSERT);
    /// Value wrappers including `await` (e.g. `code_unit/js_ts`).
    pub(crate) const VALUE_WITH_AWAIT: Self =
        Self::TS_VALUE.union(Self::TYPE_ASSERT).union(Self::AWAIT);
}

/// Child-selection strategy returned by [`unwrap_step`].
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UnwrapPick {
    /// Require exactly one non-extra, non-comment named child.
    SingleNamed,
    /// First non-extra, non-comment named child.
    FirstNamed,
    /// Last non-extra, non-comment named child (e.g. `<T>expr`).
    LastNamed,
    /// Named field `value` when present, otherwise first non-extra, non-comment named child.
    ValueFieldOrFirst,
}

/// Shared wrapper-peeling decision table usable by both `tree_sitter::Node` and `field_slice::Site`.
pub(crate) fn unwrap_step(kind: &str, flags: UnwrapFlags) -> Option<UnwrapPick> {
    match kind {
        "parenthesized_expression" if flags.contains(UnwrapFlags::PARENS) => {
            Some(UnwrapPick::SingleNamed)
        }
        "non_null_expression" if flags.contains(UnwrapFlags::NON_NULL) => {
            Some(UnwrapPick::SingleNamed)
        }
        "as_expression" | "satisfies_expression" if flags.contains(UnwrapFlags::AS_SATISFIES) => {
            Some(UnwrapPick::ValueFieldOrFirst)
        }
        "instantiation_expression" if flags.contains(UnwrapFlags::INSTANTIATION) => {
            Some(UnwrapPick::FirstNamed)
        }
        "type_assertion" if flags.contains(UnwrapFlags::TYPE_ASSERT) => {
            Some(UnwrapPick::LastNamed)
        }
        "await_expression" if flags.contains(UnwrapFlags::AWAIT) => Some(UnwrapPick::FirstNamed),
        _ => None,
    }
}

#[inline]
fn is_meaningful_child(node: Node<'_>) -> bool {
    !node.is_extra() && node.kind() != "comment"
}

/// Iteratively peels wrappers allowed by `flags`, skipping comments and extra nodes.
pub(crate) fn unwrap_node<'t>(mut node: Node<'t>, flags: UnwrapFlags) -> Node<'t> {
    loop {
        let Some(pick) = unwrap_step(node.kind(), flags) else {
            break;
        };
        let next = match pick {
            UnwrapPick::SingleNamed => {
                let mut cursor = node.walk();
                let mut iter = node.named_children(&mut cursor).filter(|c| is_meaningful_child(*c));
                match (iter.next(), iter.next()) {
                    (Some(only), None) => Some(only),
                    _ => None,
                }
            }
            UnwrapPick::FirstNamed => {
                let mut cursor = node.walk();
                let found = node.named_children(&mut cursor).find(|c| is_meaningful_child(*c));
                found
            }
            UnwrapPick::LastNamed => {
                let mut cursor = node.walk();
                let found = node
                    .named_children(&mut cursor)
                    .filter(|c| is_meaningful_child(*c))
                    .last();
                found
            }
            UnwrapPick::ValueFieldOrFirst => node.child_by_field_name("value").or_else(|| {
                let mut cursor = node.walk();
                let found = node.named_children(&mut cursor).find(|c| is_meaningful_child(*c));
                found
            }),
        };
        match next {
            Some(inner) => node = inner,
            None => break,
        }
    }
    node
}

fn strip_quotes_with(raw: &str, allow_backtick: bool, allow_template_expr: bool) -> Option<&str> {
    let s = raw.trim();
    if s.len() < 2 {
        return None;
    }
    let matched = (s.starts_with('\'') && s.ends_with('\''))
        || (s.starts_with('"') && s.ends_with('"'))
        || (allow_backtick
            && s.starts_with('`')
            && s.ends_with('`')
            && (allow_template_expr || !s.contains("${")));
    if matched {
        Some(&s[1..s.len() - 1])
    } else {
        None
    }
}

/// Zero-copy unquote for static JS/TS/Rust/Python string literals; rejects interpolated templates (`${`).
pub(crate) fn strip_quotes(raw: &str) -> Option<&str> {
    strip_quotes_with(raw, true, false)
}

/// Zero-copy unquote accepting single, double, or backtick quotes regardless of `${`.
pub(crate) fn strip_quotes_any(raw: &str) -> Option<&str> {
    strip_quotes_with(raw, true, true)
}

/// Zero-copy unquote accepting single or double quotes only.
pub(crate) fn strip_quotes_basic(raw: &str) -> Option<&str> {
    strip_quotes_with(raw, false, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tree_sitter::Parser;

    fn parse_first_expr(lang: tree_sitter::Language, src: &str) -> tree_sitter::Tree {
        let mut parser = Parser::new();
        parser.set_language(&lang).unwrap();
        parser.parse(src, None).unwrap()
    }

    #[test]
    fn unwrap_skips_comments_and_respects_await_flag() {
        let tree = parse_first_expr(
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            "const x = await (/* c */ foo as Bar)!;",
        );
        let root = tree.root_node();
        let decl = root.named_child(0).unwrap().named_child(0).unwrap();
        let init = decl.child_by_field_name("value").unwrap();

        assert_eq!(unwrap_node(init, UnwrapFlags::TS_VALUE).kind(), "await_expression");
        assert_eq!(unwrap_node(init, UnwrapFlags::VALUE_WITH_AWAIT).kind(), "identifier");

        let inner = init.named_child(0).unwrap(); // (/* c */ foo as Bar)!
        let peeled = unwrap_node(inner, UnwrapFlags::TS_VALUE);
        assert_eq!(peeled.kind(), "identifier");
        assert_eq!(unwrap_node(inner, UnwrapFlags::PARENS_ONLY).kind(), "non_null_expression");
    }

    #[test]
    fn unwrap_handles_type_assertion_and_instantiation() {
        let tree = parse_first_expr(
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
            "const x = (<Baz>(/* c */ fn<number>));",
        );
        let root = tree.root_node();
        let init = root
            .named_child(0)
            .unwrap()
            .named_child(0)
            .unwrap()
            .child_by_field_name("value")
            .unwrap();
        assert_eq!(unwrap_node(init, UnwrapFlags::PARENS_ONLY).kind(), "type_assertion");
        assert_eq!(unwrap_node(init, UnwrapFlags::TS_VALUE).kind(), "type_assertion");
        assert_eq!(unwrap_node(init, UnwrapFlags::TRANSPARENT).kind(), "identifier");
    }

    #[test]
    fn strip_quotes_policies_match_contracts() {
        assert_eq!(strip_quotes(" './a.js' "), Some("./a.js"));
        assert_eq!(strip_quotes("`./plain`"), Some("./plain"));
        assert_eq!(strip_quotes("`./${dyn}`"), None);
        assert_eq!(strip_quotes_any("`./${dyn}`"), Some("./${dyn}"));
        assert_eq!(strip_quotes_basic("`./plain`"), None);
        assert_eq!(strip_quotes_basic("\"ok\""), Some("ok"));
        assert_eq!(strip_quotes("\""), None);
        assert_eq!(strip_quotes("'\"'"), Some("\""));
    }
}
