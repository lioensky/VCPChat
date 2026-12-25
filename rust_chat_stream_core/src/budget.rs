//! 正在生成的回复的 token 估算，公式同 `contextCompactionService.estimateTextTokens`。
//! 历史部分由主进程量好后给出基数：把整份历史序列化过来比直接量更贵。

/// 汉字按 2 个字符，其余按 1 个 UTF-16 单元。
pub fn weight(text: &[u16]) -> u64 {
    text.len() as u64 + text.iter().filter(|c| matches!(c, 0x4e00..=0x9fff)).count() as u64
}

pub fn weight_str(text: &str) -> u64 {
    text.chars().map(|c| c.len_utf16() as u64 + u64::from(matches!(c, '\u{4e00}'..='\u{9fff}'))).sum()
}

pub fn tokens(weight: u64) -> f64 {
    weight.div_ceil(3) as f64
}
