//! Vue 单文件组件（SFC）预处理：把 .vue 源码规整成"位置对齐的 JS/TS 源码"。
//!
//! 为什么需要它：tree-sitter 没有 Vue grammar，而 `.vue` 里只有 `<script>` / `<script setup>`
//! 块是 JS/TS。直接拿整个 SFC 喂 JS grammar 只会得到一棵几乎全是 ERROR 的树。
//!
//! 设计取舍（2026-10-02 治本方案，取代"截取正文 + 行偏移补偿"的草案）：
//!
//! 1. **原位填充（fill-in-place），不做偏移补偿。**
//!    把 `<script>` 块之外的字节全部替换为空格、换行原样留在原位，块正文按**原始字节位置**
//!    复制回输出。于是解析出的 `Row`/`Column` 天然等于原文件的行列，**不需要任何 offset 补偿**。
//!    这直接消灭了一类隐患：偏移补偿要求每一个上报位置的地方都记得加偏移，漏一处就产生
//!    静默行号漂移（Outline 指错行 → 编辑改错地方，且语法全绿）。这里从机制上不可能漏。
//!
//! 2. **多块共存各自归位。** Vue 3 允许 `<script>` 与 `<script setup>` 同时存在；
//!    两个块各自填回自己的位置，整体被当作一段程序解析。两段内容可能语义冲突（例如重复
//!    import），但 tree-sitter 是容错解析器，会产出 ERROR 节点而不中断；符号提取只认特定
//!    节点类型、遇 ERROR 跳过，因此不会丢符号、更不会错位。
//!
//! 3. **跳过 `<template>` 区间。** 模板里可能出现 `<script>` 字样（文本/属性值），
//!    若一并匹配会索引到错误内容并给出错误行号。故先整段跳过 template 再找脚本块。
//!
//! 4. **语言推断**：显式 `lang="js"/"jsx"` → JavaScript；`lang="ts"/"mts"/"cts"` → TypeScript；
//!    `lang="tsx"` → Tsx；其余（含**无 lang 属性**）→ TypeScript。
//!    无声明时选 TS 的理由：TS grammar 是 JS 的语法超集，纯 JS 代码在它下面同样解析成功；
//!    反方向（JS grammar 撞上类型注解）会产出 ERROR 节点而丢符号。Vue SFC 内写 JSX 必须
//!    显式 `lang="jsx"/"tsx"`，所以"无声明即无 JSX"这一前提是成立的。

use std::borrow::Cow;

use crate::lang::Lang;

/// 统一的"解析前准备"入口：非 Vue 原样透传（零拷贝），Vue 走 SFC 剥壳。
///
/// 返回的文本已能满足 `parse()` 的输入要求，且其行列与原文件严格一致；
/// 返回的语言是**实际用于解析**的语言（Vue 会被替换为推断出的 JS/TS）。
pub fn prepare(lang: Lang, source: &str) -> (Cow<'_, str>, Lang) {
    if lang == Lang::Vue {
        let (text, inferred) = flatten_vue(source);
        (Cow::Owned(text), inferred)
    } else {
        (Cow::Borrowed(source), lang)
    }
}

/// [`script`] 标签 `lang` 属性值 → 解析语言。
fn lang_of_attr_value(value: &str) -> Option<Lang> {
    match value.trim().to_ascii_lowercase().as_str() {
        "js" | "jsx" => Some(Lang::JavaScript),
        "ts" | "mts" | "cts" => Some(Lang::TypeScript),
        "tsx" => Some(Lang::Tsx),
        _ => None,
    }
}

/// 从 `<script` 之后的属性区文本里取 `lang="…"`；无声明或值不认识时返回 `None`。
fn attr_lang(attrs: &str) -> Option<Lang> {
    let lower = attrs.to_ascii_lowercase();
    let bytes = attrs.as_bytes();
    let mut from = 0usize;
    while let Some(rel) = lower[from..].find("lang") {
        let idx = from + rel;
        // 属性名必须是独立词："lang" 前是空白/行首，后是空白或 '='
        // （否则会命中 "slang" / "langs" 之类）
        let prev_ok = idx == 0 || bytes[idx - 1].is_ascii_whitespace();
        let after = idx + 4;
        let next_ok = bytes
            .get(after)
            .is_some_and(|&b| b.is_ascii_whitespace() || b == b'=');
        if prev_ok && next_ok {
            let rest = attrs[after..].trim_start();
            let rest = rest.strip_prefix('=')?.trim_start();
            let quote = *rest.as_bytes().first()?;
            if quote != b'"' && quote != b'\'' {
                return None;
            }
            let body = &rest[1..];
            let end = body.as_bytes().iter().position(|&b| b == quote)?;
            return lang_of_attr_value(&body[..end]);
        }
        from = after;
    }
    None
}

/// ASCII 大小写不敏感地在 `hay[from..]` 中查找 `needle`，返回绝对下标。
fn find_ci(hay: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() || from > hay.len() - needle.len() {
        return None;
    }
    (from..=hay.len() - needle.len()).find(|&i| hay[i..i + needle.len()].eq_ignore_ascii_case(needle))
}

/// 从 `tag_start`（`'<'` 的下标）起找到标签头的结束 `'>'`，跳过引号内的 `'>'`。
/// 返回 `('>' 的下标, 是否自闭合)`。
fn tag_head_end(bytes: &[u8], tag_start: usize) -> Option<(usize, bool)> {
    let mut i = tag_start;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => {
                if b == b'"' || b == b'\'' {
                    quote = Some(b);
                } else if b == b'>' {
                    let self_closing = i > tag_start && bytes[i - 1] == b'/';
                    return Some((i, self_closing));
                }
            }
        }
        i += 1;
    }
    None
}

/// 把 .vue 源码转成位置对齐的 JS/TS 源码，并返回用于解析的语言。
///
/// 输出与输入的**字节长度相同、换行位置相同**，故行号列号一一对应。
pub fn flatten_vue(raw: &str) -> (String, Lang) {
    let bytes = raw.as_bytes();
    // 骨架：等长空白，换行留在原位——行列对齐的全部秘密就在这两行。
    let mut out = vec![b' '; bytes.len()];
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\n' || b == b'\r' {
            out[i] = b;
        }
    }

    let mut chosen: Option<Lang> = None;
    let mut cursor = 0usize;

    loop {
        let script_at = find_ci(bytes, cursor, b"<script");
        let template_at = find_ci(bytes, cursor, b"<template");

        // 模板区间优先跳过：模板里的 "<script" 字样不是真的脚本块。
        if let Some(t) = template_at {
            if script_at.is_none_or(|s| t < s) {
                match find_ci(bytes, t, b"</template") {
                    Some(e) => {
                        cursor = e + b"</template".len();
                        continue;
                    }
                    // 模板未闭合：其后内容不再可信，停止扫描。
                    None => break,
                }
            }
        }

        let Some(open) = script_at else { break };

        // `<scripting>` 这类前缀不算：标签名后必须是空白、'>'、'/' 或文件尾。
        let after_name = open + b"<script".len();
        let boundary_ok = bytes
            .get(after_name)
            .is_none_or(|&b| b.is_ascii_whitespace() || b == b'>' || b == b'/');
        if !boundary_ok {
            cursor = after_name;
            continue;
        }

        let Some((head_end, self_closing)) = tag_head_end(bytes, open) else { break };
        let attrs = &raw[after_name..head_end];
        if chosen.is_none() {
            chosen = attr_lang(attrs);
        }

        // `<script src="…" />`：无正文，跳过。
        if self_closing {
            cursor = head_end + 1;
            continue;
        }

        let body_start = head_end + 1;
        let Some(close) = find_ci(bytes, body_start, b"</script") else { break };
        // 正文按原始字节位置复制回原位——这是行列不改动的关键。
        out[body_start..close].copy_from_slice(&bytes[body_start..close]);

        let Some((close_end, _)) = tag_head_end(bytes, close) else { break };
        cursor = close_end + 1;
    }

    // 只复制了完整标签内的字节、其余填空白，UTF-8 有效性必然保持；lossy 仅作兜底。
    (String::from_utf8_lossy(&out).into_owned(), chosen.unwrap_or(Lang::TypeScript))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 行数与逐行内容必须与原文件严格一致（这正是"零偏移"的可测形式）。
    fn assert_aligned(src: &str, out: &str) {
        let a: Vec<&str> = src.split('\n').collect();
        let b: Vec<&str> = out.split('\n').collect();
        assert_eq!(a.len(), b.len(), "行数必须一致");
        assert_eq!(src.len(), out.len(), "字节长度必须一致");
    }

    #[test]
    fn keeps_script_body_at_original_position() {
        let src = "<template>\n  <div>hi</div>\n</template>\n\n<script setup lang=\"ts\">\nimport { ref } from 'vue'\nconst n = ref(1)\n</script>\n";
        let (out, lang) = flatten_vue(src);
        assert_eq!(lang, Lang::TypeScript);
        assert_aligned(src, &out);
        let lines: Vec<&str> = out.split('\n').collect();
        assert_eq!(lines[5], "import { ref } from 'vue'");
        assert_eq!(lines[6], "const n = ref(1)");
        // 模板与标签行不得残留原文
        assert!(lines[1].trim().is_empty(), "模板内容应被清空：{:?}", lines[1]);
        assert!(lines[3].trim().is_empty());
        assert!(lines[4].trim().is_empty(), "标签行应被清空：{:?}", lines[4]);
        assert!(lines[7].trim().is_empty(), "闭合标签行应被清空：{:?}", lines[7]);
    }

    #[test]
    fn infers_language_from_attr() {
        let js = "<script lang=\"js\">\nconst a = 1\n</script>\n";
        assert_eq!(flatten_vue(js).1, Lang::JavaScript);
        let tsx = "<script setup lang=\"tsx\">\nconst a = 1\n</script>\n";
        assert_eq!(flatten_vue(tsx).1, Lang::Tsx);
        // 无声明 → TS 超集兜底
        let none = "<script setup>\nconst a = 1\n</script>\n";
        assert_eq!(flatten_vue(none).1, Lang::TypeScript);
    }

    #[test]
    fn handles_both_blocks_and_skips_template_text() {
        let src = "<script>\nexport default { name: 'X' }\n</script>\n\n<template>\n  <p>&lt;script&gt; 陷阱</p>\n</template>\n\n<script setup lang=\"ts\">\nconst b = 2\n</script>\n";
        let (out, lang) = flatten_vue(src);
        assert_eq!(lang, Lang::TypeScript);
        assert_aligned(src, &out);
        let lines: Vec<&str> = out.split('\n').collect();
        assert_eq!(lines[1], "export default { name: 'X' }");
        assert_eq!(lines[9], "const b = 2");
        // 模板正文（含 "<script" 字样）必须被清空
        assert!(lines[6].trim().is_empty(), "模板正文应被清空：{:?}", lines[6]);
    }

    #[test]
    fn no_script_block_yields_blank_source() {
        let src = "<template>\n  <div/>\n</template>\n";
        let (out, lang) = flatten_vue(src);
        assert_eq!(lang, Lang::TypeScript);
        assert_aligned(src, &out);
        assert!(out.trim().is_empty(), "无脚本块时应输出纯空白");
    }

    #[test]
    fn ignores_src_only_and_prefixed_tags() {
        let src = "<script src=\"./x.js\" />\n<scripting>不是标签</scripting>\n";
        let (out, _lang) = flatten_vue(src);
        assert_aligned(src, &out);
        assert!(out.trim().is_empty(), "自闭合与伪标签都不应产出正文：{out:?}");
    }

    #[test]
    fn prepare_passes_through_non_vue() {
        let (text, lang) = prepare(Lang::TypeScript, "const a = 1\n");
        assert_eq!(lang, Lang::TypeScript);
        assert!(matches!(text, Cow::Borrowed(_)), "非 Vue 必须零拷贝透传");
        assert_eq!(text.as_ref(), "const a = 1\n");
    }

    #[test]
    fn attr_lang_requires_standalone_name() {
        assert_eq!(attr_lang(" setup lang=\"ts\""), Some(Lang::TypeScript));
        assert_eq!(attr_lang(" setup"), None);
        // "slang" 不是 lang 属性
        assert_eq!(attr_lang(" slang=\"ts\""), None);
    }
}
