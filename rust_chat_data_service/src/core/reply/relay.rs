//! 工具返回处与上下文预算：决定能否在这里中止并接续。规则沿用旧 JS 流通道。

use super::{
    fc::{write_calls, Call},
    js::{is_ws, trim, u, JsStr},
    regions::{
        batch_open_at_end, find, tool_return_boundary, BATCH_END, MARKER_CLOSE, REQUEST_END,
        RESULT_END, USER_END,
    },
};

#[derive(Debug, PartialEq)]
pub struct Boundary {
    /// 此处之后模型是否已经接着写了。
    pub continued: bool,
}

#[derive(Default)]
pub struct Scanner {
    budget: Option<(f64, f64)>,
    text_weight: u64,
    call_weight: u64,
    calls: u64,
    candidate: bool,
    masked: bool,
    last: usize,
}

impl Scanner {
    pub fn set_budget(&mut self, base: f64, limit: f64) {
        self.budget = Some((base, limit));
    }

    pub fn text(&mut self, all: &JsStr, added: usize) {
        let from = all.len() - added;
        let text = &all[from..];
        self.text_weight += weight(text);
        let overlap = BATCH_END.len().max(RESULT_END.len()) - 1;
        let window = &all[from.saturating_sub(overlap)..];
        self.candidate |= find(window, &BATCH_END, 0).is_some()
            || find(window, &RESULT_END, 0).is_some()
            || (self.masked && text.iter().any(|&c| is_tick(c)));
    }

    pub fn calls(&mut self, calls: &[Call]) {
        self.call_weight += calls.iter().map(call_weight).sum::<u64>();
        self.calls += calls.len() as u64;
    }

    pub fn over_budget<'a>(
        &self,
        pending: impl Iterator<Item = &'a Call>,
        observed_input: f64,
    ) -> bool {
        let Some((base, limit)) = self.budget else {
            return false;
        };
        let (mut calls, mut weight) = (self.calls, self.call_weight);
        for call in pending {
            calls += 1;
            weight += call_weight(call);
        }
        // JSON.stringify(calls)：两个方括号加逗号
        let calls = if calls > 0 {
            tokens(weight + calls + 1)
        } else {
            0.0
        };
        // 实报输入已含历轮工具结果，不能再与本地增量相加。
        (base + tokens(self.text_weight) + calls).max(observed_input) >= limit
    }

    /// 结束标记出现后扫描全文；标记只到了一半或被代码围栏挡住时，留待后续内容复查。
    pub fn scan(&mut self, text: &JsStr, awaiting: bool, receipt_end: usize) -> Option<Boundary> {
        if !self.candidate {
            return None;
        }
        let found = if awaiting {
            0
        } else {
            tool_return_boundary(text)
        };
        // 不早于最近一个结构化回执。
        let boundary = if found >= receipt_end { found } else { 0 };
        let behind = boundary <= self.last;
        self.masked = behind && !batch_open_at_end(text);
        let last_end = text
            .windows(BATCH_END.len())
            .rposition(|w| w == &BATCH_END[..]);
        let half = last_end.is_some_and(|at| find(text, &MARKER_CLOSE, at).is_none());
        let tail = &text[text.len().saturating_sub(BATCH_END.len() + 2)..];
        self.candidate = behind
            && (half
                || (self.masked
                    && (awaiting || tail.iter().any(|&c| c == 60 || c == 91 || is_tick(c)))));
        if behind {
            return None;
        }
        self.last = boundary;
        // 之后只剩角色结束符（或它的一部分）不算接着写。
        Some(Boundary {
            continued: !USER_END.starts_with(trim(&text[boundary..])),
        })
    }
}

pub fn ends_with_request(text: &[u16]) -> bool {
    let end = text.iter().rposition(|&c| !is_ws(c)).map_or(0, |at| at + 1);
    text[..end]
        .strip_suffix(&[62, 62, 62])
        .is_some_and(|text| text.ends_with(&REQUEST_END))
}

/// 汉字按 2 个字符，其余按 1 个 UTF-16 单元；公式同 `contextCompactionService.estimateTextTokens`。
fn weight(text: &[u16]) -> u64 {
    text.len() as u64 + text.iter().filter(|c| matches!(c, 0x4e00..=0x9fff)).count() as u64
}

fn tokens(weight: u64) -> f64 {
    weight.div_ceil(3) as f64
}

fn call_weight(call: &Call) -> u64 {
    let mut json = String::new();
    write_calls(&mut json, std::iter::once(call));
    weight(&u(&json)) - 2
}

fn is_tick(c: u16) -> bool {
    c == u16::from(b'`') || c == u16::from(b'~')
}
