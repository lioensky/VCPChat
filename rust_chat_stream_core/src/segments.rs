//! 会话快照：平面正文与 `assistantSegments`（`streamSession.js`、`appendAssistantSegmentText`）。

use crate::fc::{write_calls, Call};
use crate::js::{write_str, JsStr};
use crate::regions::leading_receipt;

pub enum Segment {
    Content { text: JsStr, receipt: bool },
    Calls(Vec<Call>),
}

#[derive(Default)]
pub struct Session {
    pub text: JsStr,
    /// 出现第一次原生调用之后才有分段。
    pub segments: Option<Vec<Segment>>,
}

impl Session {
    pub fn push_calls(&mut self, calls: Vec<Call>) {
        let text = &self.text;
        self.segments
            .get_or_insert_with(|| {
                if text.is_empty() { vec![] } else { vec![Segment::Content { text: text.clone(), receipt: false }] }
            })
            .push(Segment::Calls(calls));
    }

    pub fn push_text(&mut self, text: &[u16]) {
        self.text.extend_from_slice(text);
        let Some(segments) = &mut self.segments else { return };
        if !matches!(segments.last(), Some(Segment::Content { receipt: false, .. })) {
            segments.push(Segment::Content { text: Vec::new(), receipt: false });
        }
        let after_calls = segments.len() >= 2 && matches!(segments[segments.len() - 2], Segment::Calls(_));
        let Some(Segment::Content { text: tail, receipt }) = segments.last_mut() else { return };
        tail.extend_from_slice(text);
        // 回执只会在某个标记的 `>>>` 到齐时变为闭合，其余分片不必重扫整段。
        let fresh = &tail[tail.len().saturating_sub(text.len() + 2)..];
        if !after_calls || !fresh.windows(3).any(|w| w == [62, 62, 62]) {
            return;
        }
        if let Some(end) = leading_receipt(tail) {
            let rest = tail.split_off(end);
            *receipt = true;
            if !rest.is_empty() {
                segments.push(Segment::Content { text: rest, receipt: false });
            }
        }
    }
}

pub fn write_segment(out: &mut String, segment: &Segment) {
    match segment {
        Segment::Content { text, receipt } => {
            out.push_str("{\"content\":");
            write_str(out, text);
            out.push_str(if *receipt { ",\"receipt\":true}" } else { "}" });
        }
        Segment::Calls(calls) => {
            out.push_str("{\"tool_calls\":");
            write_calls(out, calls.iter());
            out.push('}');
        }
    }
}
