//! 会话快照：平面正文与 `assistantSegments`（拼接规则同 `appendAssistantSegmentText`）。
//! 分段只记在正文里的范围，不另存一份文字。

use super::fc::{write_calls, Call};
use super::js::{write_str, JsStr};
use super::regions::{find, leading_receipt, BATCH_END};

pub enum Segment {
    Content {
        start: usize,
        end: usize,
        receipt: bool,
    },
    Calls(Vec<Call>),
}

#[derive(Default)]
pub struct Session {
    pub text: JsStr,
    /// 出现第一次原生调用之后才有分段。
    pub segments: Option<Vec<Segment>>,
    /// 最近一批调用之后的正文里已出现过批次结束符；没有就不可能是完整回执，不必扫描。
    ended: bool,
    /// 最近一批调用的回执是否还没等到，以及它之后的正文从哪里开始。
    awaiting: Option<usize>,
    /// 最近一个结构化回执（不含角色包裹）的结束位置。
    pub receipt_end: usize,
}

impl Session {
    pub fn awaiting_receipt(&self) -> bool {
        self.awaiting.is_some()
    }

    pub fn push_calls(&mut self, calls: Vec<Call>) {
        let end = self.text.len();
        self.segments
            .get_or_insert_with(|| {
                if end == 0 {
                    vec![]
                } else {
                    vec![Segment::Content {
                        start: 0,
                        end,
                        receipt: false,
                    }]
                }
            })
            .push(Segment::Calls(calls));
        self.ended = false;
        self.awaiting = Some(end);
    }

    pub fn push_text(&mut self, text: &[u16]) {
        let from = self.text.len();
        self.text.extend_from_slice(text);
        let total = self.text.len();
        let Some(segments) = &mut self.segments else {
            return;
        };
        match segments.last_mut() {
            Some(Segment::Content {
                end,
                receipt: false,
                ..
            }) => *end = total,
            _ => segments.push(Segment::Content {
                start: from,
                end: total,
                receipt: false,
            }),
        }
        let Some(start) = self.awaiting else { return };
        self.ended |= find(
            &self.text[from.saturating_sub(BATCH_END.len() - 1).max(start)..],
            &BATCH_END,
            0,
        )
        .is_some();
        // 回执只会在某个标记的 `>>>` 到齐时变为闭合，其余分片不必重扫整段。
        let fresh = &self.text[total.saturating_sub(text.len() + 2)..];
        if !self.ended || !fresh.windows(3).any(|w| w == [62, 62, 62]) {
            return;
        }
        if let Some((batch_end, raw_end)) = leading_receipt(&self.text[start..]) {
            let end = start + raw_end;
            self.receipt_end = start + batch_end;
            self.awaiting = None;
            segments.pop();
            segments.push(Segment::Content {
                start,
                end,
                receipt: true,
            });
            if end < total {
                segments.push(Segment::Content {
                    start: end,
                    end: total,
                    receipt: false,
                });
            }
        }
    }

    pub fn write_segment(&self, out: &mut String, segment: &Segment) {
        match segment {
            Segment::Content {
                start,
                end,
                receipt,
            } => {
                out.push_str("{\"content\":");
                write_str(out, super::whole(&self.text[*start..*end]));
                out.push_str(if *receipt { ",\"receipt\":true}" } else { "}" });
            }
            Segment::Calls(calls) => {
                out.push_str("{\"tool_calls\":");
                write_calls(out, calls.iter());
                out.push('}');
            }
        }
    }
}
