use vcp_hub_contract::dto::HubTopicKey;

use super::wire::CdsViewAppend;

const ROLE_START_MARKER: &str = "<<<[ROLE_DIVIDE_USER]>>>";
const ROLE_END_MARKER: &str = "<<<[END_ROLE_DIVIDE_USER]>>>";
const TOOL_BATCH_START_PREFIX: &str = "<<<[VCP_TOOL_BATCH_START:";
const TOOL_BATCH_END_PREFIX: &str = "<<<[VCP_TOOL_BATCH_END:";
const MAX_RECEIPT_BUF_BYTES: usize = 1024 * 1024;

pub fn is_settled_phase(phase: &str) -> bool {
    matches!(phase, "completed" | "cancelled" | "failed" | "retracted")
}

pub fn is_terminal_or_unsaved_phase(phase: &str) -> bool {
    is_settled_phase(phase) || phase == "unsaved"
}

struct ToolBatchRange {
    end: usize,
    closed: bool,
}

/// Port of `toolBatchRegions.js::collectToolBatchRanges` (first range anchored at byte 0).
fn first_anchored_tool_batch(slice: &str) -> Option<ToolBatchRange> {
    let after_prefix = slice.strip_prefix(TOOL_BATCH_START_PREFIX)?;
    let delim_idx = after_prefix.find([']', '\r', '\n'])?;
    if delim_idx == 0 {
        return None;
    }
    let tail = &after_prefix[delim_idx..];
    if !tail.starts_with("]>>>") {
        return None;
    }
    let batch_id = &after_prefix[..delim_idx];
    let content_start = TOOL_BATCH_START_PREFIX.len() + delim_idx + 4;
    let end_token = format!("{TOOL_BATCH_END_PREFIX}{batch_id}]>>>");
    match slice[content_start..].find(&end_token) {
        Some(rel) => Some(ToolBatchRange {
            end: content_start + rel + end_token.len(),
            closed: true,
        }),
        None => Some(ToolBatchRange {
            end: slice.len(),
            closed: false,
        }),
    }
}

/// Port of `hostedToolHistory.js::ROLE_END` (`/^\s*<<<\[END_ROLE_DIVIDE_USER\]>>>[ \t]*(?:\r?\n|$)/u`).
fn match_role_end(after_batch: &str) -> Option<usize> {
    let trimmed = after_batch.trim_start();
    let rest = trimmed.strip_prefix(ROLE_END_MARKER)?;
    let after_hspace = rest.trim_start_matches([' ', '\t']);
    let trailing_nl = if after_hspace.starts_with("\r\n") {
        2
    } else if after_hspace.starts_with('\n') {
        1
    } else if after_hspace.is_empty() {
        0
    } else {
        return None;
    };
    let leading_ws = after_batch.len() - trimmed.len();
    let hspace_len = rest.len() - after_hspace.len();
    Some(leading_ws + ROLE_END_MARKER.len() + hspace_len + trailing_nl)
}

/// Port of `hostedToolHistory.js::splitLeadingReceipt`: returns `true` iff `text` begins with
/// a completely closed tool receipt (bare or wrapped in `ROLE_DIVIDE_USER`).
pub(crate) fn has_closed_leading_receipt(text: &str) -> bool {
    let trimmed = text.trim_start();
    let (wrapped, after_opening) = if let Some(after_role) = trimmed.strip_prefix(ROLE_START_MARKER)
    {
        (true, after_role.trim_start())
    } else {
        (false, trimmed)
    };
    if !after_opening.starts_with(TOOL_BATCH_START_PREFIX) {
        return false;
    }
    let Some(batch) = first_anchored_tool_batch(after_opening) else {
        return false;
    };
    if !batch.closed {
        return false;
    }
    if wrapped {
        match_role_end(&after_opening[batch.end..]).is_some()
    } else {
        true
    }
}

/// Port of `#595` `hostedToolHistory.js:24-40` (`mayBecomeReceipt`): returns `true` while
/// post-`calls` text may still seal into a hosted tool receipt so streaming holds it back
/// until closed instead of flashing raw receipt text before card collapse.
pub(crate) fn may_become_receipt(text: &str) -> bool {
    let mut head = text.trim_start();
    if ROLE_START_MARKER.starts_with(head) {
        return true;
    }
    let wrapped = if let Some(after_role) = head.strip_prefix(ROLE_START_MARKER) {
        head = after_role.trim_start();
        true
    } else {
        false
    };
    if TOOL_BATCH_START_PREFIX.starts_with(head) {
        return true;
    }
    if !head.starts_with(TOOL_BATCH_START_PREFIX) {
        return false;
    }
    let Some(batch) = first_anchored_tool_batch(head) else {
        return !head.contains("]>>>") && !head.contains('\r') && !head.contains('\n');
    };
    if !batch.closed {
        return true;
    }
    if !wrapped {
        return false;
    }
    let after = head[batch.end..].trim_start();
    if ROLE_END_MARKER.starts_with(after) {
        return true;
    }
    if let Some(rest) = after.strip_prefix(ROLE_END_MARKER) {
        return rest.trim_start_matches([' ', '\t']) == "\r";
    }
    false
}

#[derive(Debug, Clone)]
pub(crate) struct ProjectedTurnState {
    pub topic: HubTopicKey,
    pub reply_id: String,
    pub entry_id: Option<String>,
    pub question_id: Option<String>,
    pub speaker: Option<String>,
    pub phase: String,
    pub seq: u64,
    in_think: bool,
    awaiting_receipt: bool,
    receipt_buf: String,
    pub committed_content: String,
    pub unsaved_emitted: bool,
}

impl ProjectedTurnState {
    pub(crate) fn new(
        topic: HubTopicKey,
        reply_id: String,
        entry_id: Option<String>,
        question_id: Option<String>,
        speaker: Option<String>,
        phase: String,
    ) -> Self {
        Self {
            topic,
            reply_id,
            entry_id,
            question_id,
            speaker,
            phase,
            seq: 0,
            in_think: false,
            awaiting_receipt: false,
            receipt_buf: String::new(),
            committed_content: String::new(),
            unsaved_emitted: false,
        }
    }

    pub(crate) fn push_reasoning(&mut self, text: &str, out: &mut String) {
        if text.is_empty() {
            return;
        }
        if self.awaiting_receipt {
            if !self.receipt_buf.is_empty() {
                out.push_str(&self.receipt_buf);
                self.receipt_buf.clear();
            }
            self.awaiting_receipt = false;
        }
        if !self.in_think {
            out.push_str("<think>\n");
            self.in_think = true;
        }
        out.push_str(text);
    }

    pub(crate) fn push_calls(&mut self, out: &mut String) {
        if self.in_think {
            out.push_str("\n</think>\n");
            self.in_think = false;
        }
        if self.awaiting_receipt && !self.receipt_buf.is_empty() {
            out.push_str(&self.receipt_buf);
            self.receipt_buf.clear();
        }
        self.awaiting_receipt = true;
    }

    pub(crate) fn push_text(&mut self, text: &str, out: &mut String) {
        if text.is_empty() {
            return;
        }
        if self.in_think {
            out.push_str("\n</think>\n");
            self.in_think = false;
        }
        if !self.awaiting_receipt {
            out.push_str(text);
            return;
        }
        self.receipt_buf.push_str(text);
        if has_closed_leading_receipt(&self.receipt_buf)
            || !may_become_receipt(&self.receipt_buf)
            || self.receipt_buf.len() > MAX_RECEIPT_BUF_BYTES
        {
            out.push_str(&self.receipt_buf);
            self.receipt_buf.clear();
            self.awaiting_receipt = false;
        }
    }

    pub(crate) fn flush_for_settlement(&mut self, out: &mut String) {
        if self.in_think {
            out.push_str("\n</think>\n");
            self.in_think = false;
        }
        if self.awaiting_receipt {
            if !self.receipt_buf.is_empty() {
                out.push_str(&self.receipt_buf);
                self.receipt_buf.clear();
            }
            self.awaiting_receipt = false;
        }
    }

    pub(crate) fn apply_append(&mut self, items: &[CdsViewAppend], flush_end: bool) -> String {
        let mut delta = String::new();
        for item in items {
            if let Some(ref reasoning) = item.reasoning {
                self.push_reasoning(reasoning, &mut delta);
            }
            if item.calls.is_some() {
                self.push_calls(&mut delta);
            }
            if let Some(ref text) = item.text {
                self.push_text(text, &mut delta);
            }
        }
        if flush_end {
            self.flush_for_settlement(&mut delta);
        }
        if !delta.is_empty() {
            self.seq += 1;
            self.committed_content.push_str(&delta);
        }
        delta
    }

    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn with_initial_snapshot(
        topic: HubTopicKey,
        reply_id: String,
        entry_id: Option<String>,
        question_id: Option<String>,
        speaker: Option<String>,
        phase: String,
        seq: u64,
        committed_content: String,
    ) -> Self {
        let mut state = Self::new(topic, reply_id, entry_id, question_id, speaker, phase);
        state.seq = seq;
        state.committed_content = committed_content;
        state
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vcp_hub_contract::dto::HubOwnerType;

    #[test]
    fn projected_turn_guards_may_become_receipt_and_wraps_reasoning() {
        let topic = HubTopicKey {
            owner_type: HubOwnerType::Agent,
            owner_id: "a1".to_string(),
            topic_id: "t1".to_string(),
        };
        let mut turn = ProjectedTurnState::new(
            topic.clone(),
            "reply_1".to_string(),
            None,
            None,
            None,
            "streaming".to_string(),
        );

        let mut out = String::new();
        turn.push_reasoning("step 1", &mut out);
        turn.push_reasoning(" + step 2", &mut out);
        assert_eq!(out, "<think>\nstep 1 + step 2");
        out.clear();

        turn.push_calls(&mut out);
        assert_eq!(out, "\n</think>\n");
        out.clear();

        let chunks = [
            "  <<<[ROLE_DIVIDE_",
            "USER]>>>\n<<<[VCP_TOOL_",
            "BATCH_START:170000]",
            ">>>\n{\"ok\":true}\n",
            "<<<[VCP_TOOL_BATCH_END:170000]>>>\n",
            "<<<[END_ROLE_DIVIDE",
        ];
        for chunk in chunks {
            turn.push_text(chunk, &mut out);
            assert!(
                out.is_empty(),
                "must hold unclosed receipt chunk: {chunk:?}"
            );
        }
        turn.push_text("_USER]>>>\nDone!", &mut out);
        assert_eq!(
            out,
            "  <<<[ROLE_DIVIDE_USER]>>>\n<<<[VCP_TOOL_BATCH_START:170000]>>>\n{\"ok\":true}\n<<<[VCP_TOOL_BATCH_END:170000]>>>\n<<<[END_ROLE_DIVIDE_USER]>>>\nDone!"
        );
        out.clear();

        turn.push_calls(&mut out);
        turn.push_text("<<<[VCP_TOOL_BATCH_START:b2]>>>partial", &mut out);
        assert!(out.is_empty());
        turn.push_text("<<<[VCP_TOOL_BATCH_END:b2]>>>", &mut out);
        assert_eq!(
            out,
            "<<<[VCP_TOOL_BATCH_START:b2]>>>partial<<<[VCP_TOOL_BATCH_END:b2]>>>"
        );
        out.clear();

        turn.push_calls(&mut out);
        turn.push_text("Normal prose right away", &mut out);
        assert_eq!(out, "Normal prose right away");
        out.clear();

        turn.push_calls(&mut out);
        turn.push_text("<<<[VCP_TOOL_BATCH_START:big]>>>", &mut out);
        assert!(out.is_empty());
        let overflow = "x".repeat(MAX_RECEIPT_BUF_BYTES);
        turn.push_text(&overflow, &mut out);
        assert_eq!(
            out.len(),
            "<<<[VCP_TOOL_BATCH_START:big]>>>".len() + MAX_RECEIPT_BUF_BYTES
        );
        out.clear();

        let mut unsaved = ProjectedTurnState::new(
            topic,
            "reply_unsaved".to_string(),
            None,
            None,
            None,
            "unsaved".to_string(),
        );
        let delta = unsaved.apply_append(
            &[CdsViewAppend {
                text: None,
                reasoning: Some("unfinished thought".to_string()),
                calls: None,
            }],
            true,
        );
        assert_eq!(delta, "<think>\nunfinished thought\n</think>\n");
    }
}
