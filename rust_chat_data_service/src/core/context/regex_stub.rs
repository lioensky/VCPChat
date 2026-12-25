//! 占位：ECMAScript 正则替换由 `regex_rules.rs` 提供（另一位在写），接口与这里相同。
//! 合并时删掉本文件，把 `mod.rs` 里的 `mod regex_stub; use regex_stub as regex_rules;` 换成 `mod regex_rules;`。
//!
//! 这里只认不含任何正则语法的字面量模式（标志只能是空或 `g`，替换串不含 `$`），
//! 其余一律当作“模式无效、原文不动”，所以用到真正正则语法的夹具在合并前过不了。

pub struct Rule {
    pub find: String,
    pub flags: String,
    pub replace: String,
}

pub fn apply(text: &[u16], rule: &Rule) -> Option<Vec<u16>> {
    let plain = !rule.find.is_empty() && !rule.find.chars().any(|c| r"\^$.*+?()[]{}|/".contains(c));
    if !plain || !matches!(rule.flags.as_str(), "" | "g") || rule.replace.contains('$') {
        return None;
    }
    let find: Vec<u16> = rule.find.encode_utf16().collect();
    let replace: Vec<u16> = rule.replace.encode_utf16().collect();
    let mut out = Vec::with_capacity(text.len());
    let mut cursor = 0;
    while let Some(at) = super::jsx::find(text, &find, cursor) {
        out.extend_from_slice(&text[cursor..at]);
        out.extend_from_slice(&replace);
        cursor = at + find.len();
        if rule.flags.is_empty() {
            break;
        }
    }
    out.extend_from_slice(&text[cursor..]);
    Some(out)
}
