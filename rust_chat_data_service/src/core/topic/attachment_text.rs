//! 文档附件的正文取到之后写回历史：下一次请求直接用历史里的那份，不再向主进程要。

use serde_json::value::RawValue;

use super::{Messages, Owner};
use crate::core::{
    context::{content, wire::parse_json, write_json, Need},
    reply::js::{JsStr, Value},
};

/// 这一次问到的正文：`asked` 与答复按下标对应。
pub(super) fn answered_texts(asked: &[Need], answers: Option<&[Value]>) -> Vec<(JsStr, Value)> {
    let answers = answers
        .filter(|answers| answers.len() == asked.len())
        .unwrap_or_default();
    let text = |(need, answer): (&Need, &Value)| match need {
        Need::AttachmentText { source, .. } => Some((source.clone(), answer.clone())),
        _ => None,
    };
    asked.iter().zip(answers).filter_map(text).collect()
}

impl Owner {
    /// 写不成不算失败：这一次请求用手里的答复照常组装，下一次再问。
    pub(super) async fn keep_attachment_texts(&mut self, texts: Vec<(JsStr, Value)>) {
        if texts.is_empty() {
            return;
        }
        let at = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |since| since.as_millis() as f64);
        let topic = self.record.topic.clone();
        let change = move |messages: &mut Messages| {
            let mut put = vec![];
            for (ordinal, slot) in messages
                .iter_mut()
                .enumerate()
                .filter(|(_, slot)| slot.get().contains("\"attachments\""))
            {
                let Ok(mut message) = parse_json(slot.get()) else {
                    continue;
                };
                if !content::keep_texts(&mut message, &texts, at) {
                    continue;
                }
                let mut json = String::new();
                write_json(&mut json, &message);
                let Ok(raw) = RawValue::from_string(json) else {
                    continue;
                };
                *slot = raw.clone();
                put.push((raw, ordinal));
            }
            Ok(put)
        };
        match self.shared.history.mutate(&topic, change).await {
            Ok(put) => put.iter().for_each(|(message, ordinal)| {
                self.shared
                    .views
                    .upserted(&topic, message, None, Some(*ordinal))
            }),
            Err(error) => tracing::warn!(%error, "附件正文没有写回历史"),
        }
    }
}
