use super::{Event, Outcome, Reply};

fn run(chunks: &[&str]) -> (Reply, Vec<Event>) {
    let (mut reply, mut out) = (Reply::default(), vec![]);
    for chunk in chunks {
        reply.read(format!("data: {chunk}\n\n").as_bytes(), &mut out).unwrap();
    }
    (reply, out)
}

fn text(value: &str) -> String {
    format!(r#"{{"choices":[{{"index":0,"delta":{{"content":"{value}"}}}}]}}"#)
}

fn content(reply: &Reply, outcome: Outcome) -> serde_json::Value {
    let mut out = String::from("{");
    reply.write_content(&mut out, outcome);
    out.push('}');
    serde_json::from_str(&out).unwrap()
}

#[test]
fn text_split_inside_a_character_is_whole() {
    let line = format!("data: {}\n\ndata: [DONE]\n\n", text("你好😀"));
    for cut in 0..line.len() {
        let (mut reply, mut out) = (Reply::default(), vec![]);
        reply.read(&line.as_bytes()[..cut], &mut out).unwrap();
        reply.read(&line.as_bytes()[cut..], &mut out).unwrap();
        assert!(reply.done());
        assert_eq!(content(&reply, Outcome::Completed)["content"], "你好😀");
    }
}

#[test]
fn native_calls_become_segments_and_replace_their_draft() {
    let call = r#"{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#;
    let draft = r#"{"choices":[],"vcp_fc_preview":{"parts":[{"index":0,"name":"f","arguments":"{"}]}}"#;
    let (reply, out) = run(&[&text("前"), draft, call, &text("后")]);
    assert!(matches!(&out[1], Event::Draft(Some(_))));
    assert_eq!(out[2], Event::Draft(None));
    assert!(matches!(&out[3], Event::Calls(_)));
    let saved = content(&reply, Outcome::Completed);
    assert_eq!(saved["content"], "前后");
    assert_eq!(saved["assistantSegments"][1]["tool_calls"][0]["id"], "c1");
    assert_eq!(saved["assistantSegments"].as_array().unwrap().len(), 3);
}

#[test]
fn an_unfinished_draft_is_kept_as_interrupted() {
    let draft = r#"{"choices":[],"vcp_fc_preview":{"parts":[{"index":0,"name":"f","arguments":"{"}]}}"#;
    let (reply, _) = run(&[draft]);
    let saved = content(&reply, Outcome::Cancelled);
    assert_eq!(saved["assistantSegments"][0]["status"], "interrupted");
}

#[test]
fn failures_keep_what_arrived() {
    let (reply, _) = run(&[&text("已有")]);
    let saved = content(&reply, Outcome::Failed("连接断开"));
    assert!(saved["content"].as_str().unwrap().starts_with("已有\n\n> [!WARNING]"));
    let (empty, _) = run(&[]);
    assert_eq!(content(&empty, Outcome::Failed("连接断开"))["content"], "[系统错误] 连接断开");
    assert_eq!(content(&empty, Outcome::Cancelled)["content"], "用户已中止消息");
}

#[test]
fn errors_inside_the_stream_end_it() {
    let mut reply = Reply::default();
    let error = reply.read(b"data: {\"error\":{\"message\":\"no\",\"status\":429}}\n", &mut vec![]);
    assert_eq!(error, Err("HTTP 429：no".into()));
    let budget = r#"data: {"vcp_context_budget":{"stage":"outbound"},"choices":[{"delta":{"content":"[ERROR] 太长"}}]}"#;
    let error = Reply::default().read(format!("{budget}\n").as_bytes(), &mut vec![]);
    assert_eq!(error, Err("太长".into()));
}

#[test]
fn usage_counts_only_the_first_round() {
    let (reply, _) = run(&[
        &text("a"),
        r#"{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":3}}"#,
        &text("b"),
        r#"{"choices":[],"usage":{"prompt_tokens":50,"completion_tokens":9}}"#,
    ]);
    let usage = reply.usage().unwrap();
    assert_eq!((usage.input, usage.output), (10.0, Some(3.0)));
}
