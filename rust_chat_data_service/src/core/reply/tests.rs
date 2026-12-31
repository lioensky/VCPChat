use super::{Event, Outcome, Reply};

fn run(chunks: &[&str]) -> (Reply, Vec<Event>) {
    let (mut reply, mut out) = (Reply::default(), vec![]);
    for chunk in chunks {
        reply
            .read(format!("data: {chunk}\n\n").as_bytes(), &mut out)
            .unwrap();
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
    let draft =
        r#"{"choices":[],"vcp_fc_preview":{"parts":[{"index":0,"name":"f","arguments":"{"}]}}"#;
    let (reply, out) = run(&[&text("前"), draft, call, &text("后")]);
    assert!(matches!(&out[1], Event::Draft(Some(_))));
    assert!(matches!(&out[2], Event::Calls(_)));
    let saved = content(&reply, Outcome::Completed);
    assert_eq!(saved["content"], "前后");
    assert_eq!(saved["assistantSegments"][1]["tool_calls"][0]["id"], "c1");
    assert_eq!(saved["assistantSegments"].as_array().unwrap().len(), 3);
}

#[test]
fn an_unfinished_draft_is_kept_as_interrupted() {
    let draft =
        r#"{"choices":[],"vcp_fc_preview":{"parts":[{"index":0,"name":"f","arguments":"{"}]}}"#;
    let (reply, _) = run(&[draft]);
    let saved = content(&reply, Outcome::Cancelled);
    assert_eq!(saved["assistantSegments"][0]["status"], "interrupted");
}

#[test]
fn failures_keep_what_arrived() {
    let (reply, _) = run(&[&text("已有")]);
    let saved = content(&reply, Outcome::Failed("连接断开"));
    assert!(saved["content"]
        .as_str()
        .unwrap()
        .starts_with("已有\n\n> [!WARNING]"));
    let (empty, _) = run(&[]);
    assert_eq!(
        content(&empty, Outcome::Failed("连接断开"))["content"],
        "[系统错误] 连接断开"
    );
    assert_eq!(
        content(&empty, Outcome::Cancelled)["content"],
        "用户已中止消息"
    );
}

#[test]
fn errors_inside_the_stream_end_it() {
    let mut reply = Reply::default();
    let error = reply.read(
        b"data: {\"error\":{\"message\":\"no\",\"status\":429}}\n",
        &mut vec![],
    );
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
    assert_eq!((usage.input, usage.output), (Some(10.0), Some(3.0)));
}

fn usage(fields: &str) -> String {
    format!(r#"{{"choices":[],"usage":{{{fields}}}}}"#)
}

#[test]
fn a_smaller_total_means_another_round_has_begun() {
    let (reply, _) = run(&[
        &usage(r#""prompt_tokens":10,"completion_tokens":3,"total_tokens":20"#),
        &usage(r#""prompt_tokens":10,"completion_tokens":4,"total_tokens":14"#),
        &usage(r#""prompt_tokens":10,"completion_tokens":9,"total_tokens":30"#),
    ]);
    let first = reply.usage().unwrap();
    assert_eq!((first.output, first.total), (Some(3.0), 20.0));
    let mut facts = String::new();
    reply.write_facts(&mut facts);
    assert!(
        facts.contains(r#""lastUsage":{"inputTokens":10,"outputTokens":9,"totalTokens":30}"#),
        "{facts}"
    );
}

#[test]
fn a_last_frame_without_input_keeps_the_first_input() {
    let (reply, _) = run(&[
        &usage(
            r#""prompt_tokens":10,"completion_tokens":1,"prompt_tokens_details":{"cached_tokens":4}"#,
        ),
        &usage(r#""prompt_tokens":0,"completion_tokens":5,"total_tokens":5"#),
    ]);
    let first = reply.usage().unwrap();
    assert_eq!(
        (first.input, first.output, first.total, first.cached),
        (Some(10.0), Some(5.0), 15.0, Some(4.0))
    );
}

#[test]
fn a_response_that_is_not_a_stream_is_read_whole() {
    let body = r#"{"model":"m","choices":[{"message":{"content":"整段","reasoning_content":"想"},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1}}"#;
    let (mut reply, mut out) = (Reply::default(), vec![]);
    reply.expect_whole();
    let (head, tail) = body.as_bytes().split_at(40);
    reply.read(head, &mut out).unwrap();
    reply.read(tail, &mut out).unwrap();
    assert!(out.is_empty() && !reply.done());
    reply.end(&mut out).unwrap();
    assert!(matches!((&out[0], &out[1]), (Event::Reasoning(_), Event::Text(_))) && reply.done());
    assert_eq!(content(&reply, Outcome::Completed)["content"], "整段");
    assert_eq!(reply.usage().unwrap().input, Some(2.0));

    let mut refused = Reply::default();
    refused.expect_whole();
    refused
        .read(br#"{"error":{"message":"no","status":429}}"#, &mut out)
        .unwrap();
    assert_eq!(refused.end(&mut out), Err("HTTP 429：no".into()));
    let mut broken = Reply::default();
    broken.expect_whole();
    assert!(broken.end(&mut out).is_err());
}

fn meter(out: &[Event]) -> Vec<String> {
    let note = |event: &Event| match event {
        Event::Usage { input, output, at } => Some(format!("usage {input}+{output}@{at}")),
        Event::InputAudit(audit) => Some(format!("audit {}", audit.as_deref().unwrap_or("-"))),
        Event::Checkpoint(notice) => Some(format!("checkpoint {notice}")),
        _ => None,
    };
    out.iter().filter_map(note).collect()
}

fn facts(reply: &Reply) -> serde_json::Value {
    let mut out = String::new();
    reply.write_facts(&mut out);
    serde_json::from_str(&format!("{{{}}}", out.trim_start_matches(','))).unwrap()
}

#[test]
fn the_meter_follows_the_latest_request_and_its_input_audit() {
    let audit = r#"{"items":[{"kind":"system","count":1,"chars":40,"tokensEstimate":12,"secret":"x"},{"kind":"tool","source":"消息 3","round":1,"name":"Search-1","chars":9,"tokensEstimate":4},{"kind":"tool","source":"随便写","name":"坏 名字"},{"kind":"nope"}],"truncated":true}"#;
    let first = format!(
        r#"{{"choices":[{{"index":0,"delta":{{"content":"好"}},"finish_reason":"tool_calls"}}],"usage":{{"prompt_tokens":100,"completion_tokens":7}},"vcp_input_audit":{audit}}}"#
    );
    let tail = r#"{"choices":[],"usage":{"prompt_tokens":0,"completion_tokens":9}}"#;
    let guess =
        r#"{"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":1,"estimated":true}}"#;
    let second = r#"{"choices":[],"usage":{"input_tokens":260,"output_tokens":3}}"#;
    let (reply, out) = run(&[&text("前文"), &first, tail, guess, &text("第二轮"), second]);
    let kept = r#"{"items":[{"kind":"system","count":1,"chars":40,"tokensEstimate":12},{"kind":"tool","round":1,"chars":9,"tokensEstimate":4,"source":"消息 3","name":"Search-1"},{"kind":"tool"}],"truncated":true}"#;
    assert_eq!(
        meter(&out),
        [format!("audit {kept}"), "usage 100+7@3".into(), "usage 100+9@3".into(), "audit -".into(), "usage 260+3@6".into()],
        "同一片里的正文算在报告之前；只带输出的尾帧并入同一次请求；估算的不算；换了一次请求就不再沿用上一次的明细"
    );
    assert_eq!(
        facts(&reply)["pressure"],
        serde_json::json!({ "usage": { "inputTokens": 260, "outputTokens": 3 } })
    );
}

#[test]
fn a_checkpoint_notice_voids_the_usage_before_it_and_is_told_once() {
    let notice = r#"{"choices":[{"index":0,"delta":{},"finish_reason":null}],"vcp_checkpoint":{"tokensBefore":9000,"tokensAfter":3000,"triggerTokens":8000,"waitTokens":0,"tokenParts":{"system":1000,"archive":500,"retained":1200,"tail":300},"extra":1}}"#;
    let usage = r#"{"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":7},"vcp_input_audit":{"items":[{"kind":"message","count":2}]}}"#;
    let broken = r#"{"choices":[],"vcp_checkpoint":{"tokensBefore":9000}}"#;
    let (reply, out) = run(&[usage, notice, notice, broken]);
    let kept = r#"{"tokensBefore":9000,"tokensAfter":3000,"triggerTokens":8000,"tokenParts":{"system":1000,"archive":500,"retained":1200,"tail":300}}"#;
    assert_eq!(meter(&out)[2..], [format!("checkpoint {kept}")]);
    assert_eq!(
        facts(&reply)["pressure"],
        serde_json::json!({ "checkpoint": serde_json::from_str::<serde_json::Value>(kept).unwrap() })
    );
    // 存档之后同样的输入量也是另一次请求：明细不沿用。
    let (reply, out) = run(&[
        usage,
        notice,
        r#"{"choices":[],"usage":{"prompt_tokens":100}}"#,
    ]);
    assert_eq!(meter(&out)[3..], ["usage 100+0@0"]);
    assert!(
        facts(&reply)["pressure"].get("inputAudit").is_none()
            && facts(&reply)["pressure"]["checkpoint"]["tokensAfter"] == 3000
    );
}

/// 连接关闭时怎样才算说完：`[DONE]`，或最后一帧带着结束原因。
#[test]
fn a_stream_is_finished_only_by_a_terminal_frame() {
    let line = |chunk: &str| format!("data: {chunk}\n\n");
    let stop = r#"{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}"#;
    let tools = r#"{"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}"#;
    let usage = r#"{"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}"#;
    let ended = |stream: String| {
        let (mut reply, mut out) = (Reply::default(), vec![]);
        reply.read(stream.as_bytes(), &mut out).unwrap();
        (
            reply.end(&mut out),
            content(&reply, Outcome::Completed)["content"].clone(),
        )
    };
    let cut = Err("连接在回复结束前关闭".to_owned());
    // 什么标记都没有；停在半行上；中间一轮的结束原因之后又有内容。
    assert_eq!(ended(line(&text("一半"))), (cut.clone(), "一半".into()));
    assert_eq!(
        ended(format!(
            "{}data: {{\"choices\":[{{\"index\":0,\"delta\":{{\"content\":\"丢",
            line(&text("一半"))
        )),
        (cut.clone(), "一半".into())
    );
    assert_eq!(
        ended(format!(
            "{}{}{}",
            line(&text("查")),
            line(tools),
            line(&text("结果"))
        )),
        (cut.clone(), "查结果".into())
    );
    // 结束原因之后又是半行：也不算。
    assert_eq!(
        ended(format!("{}{}data: {{\"choi", line(&text("好")), line(stop))).0,
        cut
    );
    // 算说完的：`[DONE]`（哪怕没有换行）；最后一帧带结束原因，其后只有用量、注释或空行。
    assert_eq!(
        ended(format!("{}data: [DONE]", line(&text("好")))).0,
        Ok(())
    );
    assert_eq!(
        ended(format!("{}{}", line(&text("好")), line(stop))).0,
        Ok(())
    );
    assert_eq!(
        ended(format!(
            "{}{}{}: vcp-keepalive\n\n",
            line(&text("好")),
            line(stop),
            line(usage)
        ))
        .0,
        Ok(())
    );
    // 声明不流式、后端却按流返回的，同样要有结束标记。
    let whole = |stream: String| {
        let (mut reply, mut out) = (Reply::default(), vec![]);
        reply.expect_whole();
        reply.read(stream.as_bytes(), &mut out).unwrap();
        reply.end(&mut out)
    };
    assert_eq!(whole(line(&text("一半"))), cut);
    assert_eq!(
        whole(format!("{}data: [DONE]\n\n", line(&text("好")))),
        Ok(())
    );
}

/// 行数没有上限，但一条回复收到的字节总数有。
#[test]
fn a_stream_cannot_grow_without_bound() {
    let (mut reply, mut out) = (Reply::default(), vec![]);
    // 每行都远不到单行上限，也都不产生内容。
    let filler = format!(": {}\n\n", "保活".repeat(1024 * 128)).into_bytes();
    let mut failed = None;
    for _ in 0..64 {
        if let Err(error) = reply.read(&filler, &mut out) {
            failed = Some(error);
            break;
        }
    }
    assert_eq!(failed.as_deref(), Some("响应超过 64 MiB"));
}

#[test]
fn multi_round_emits_ordered_round_usage_while_first_round_stays_pinned() {
    let (reply, out) = run(&[
        r#"{"choices":[{"index":0,"delta":{"content":"先查"}}],"usage":{"prompt_tokens":100,"completion_tokens":5,"total_tokens":105,"prompt_tokens_details":{"cached_tokens":40}}}"#,
        r#"{"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":12,"total_tokens":112,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens_details":{"reasoning_tokens":7}}}"#,
        r#"{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"FileOperator","arguments":"{}"}}]},"vcp_tool_calls_complete":true}]}"#,
        r#"{"choices":[{"index":0,"delta":{"content":"\n<<<[VCP_TOOL_BATCH_START:1]>>>\nok\n<<<[VCP_TOOL_BATCH_END:1]>>>\n"}}]}"#,
        r#"{"choices":[{"index":0,"delta":{"content":"答复"}}],"usage":{"prompt_tokens":260,"completion_tokens":18,"total_tokens":278,"prompt_tokens_details":{"cached_tokens":120}}}"#,
        r#"{"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}"#,
    ]);
    let rounds: Vec<_> = out
        .iter()
        .filter_map(|event| match event {
            Event::RoundUsage { round, usage } => Some((
                *round,
                usage.input,
                usage.output,
                usage.cached,
                usage.reasoning,
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        rounds,
        vec![
            (0, Some(100.0), Some(5.0), Some(40.0), None),
            (0, Some(100.0), Some(12.0), Some(40.0), Some(7.0)),
            (1, Some(260.0), Some(18.0), Some(120.0), None),
        ]
    );
    // FirstRound 语义保持不变：usage() 仍只保留首轮，facts 中 lastUsage 为末轮
    assert_eq!(reply.usage().unwrap().input, Some(100.0));
    assert_eq!(reply.usage().unwrap().output, Some(12.0));
    let f = facts(&reply);
    assert_eq!(f["usage"]["inputTokens"], 100.0);
    assert_eq!(f["lastUsage"]["inputTokens"], 260.0);
}

#[test]
fn round_usage_preserves_positive_details_and_scans_split_non_fenced_batches() {
    let (_, out) = run(&[
        // 字面行内反引号与围栏代码块内的批次标记不得切轮，且后续 0 值详情不得覆盖前帧正数
        r#"{"choices":[{"index":0,"delta":{"content":"示例 `<<<[VCP_TOOL_BATCH_START:fake]>>>` 与\n```\n<<<[VCP_TOOL_BATCH_START:fake2]>>>\n```\n"}}],"usage":{"prompt_tokens":1000,"completion_tokens":10,"total_tokens":1010,"prompt_tokens_details":{"cached_tokens":600},"completion_tokens_details":{"reasoning_tokens":8}}}"#,
        r#"{"choices":[],"usage":{"prompt_tokens":0,"completion_tokens":25,"total_tokens":25,"prompt_tokens_details":{"cached_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}"#,
        // 真实行首批次标记被跨两个分片切分时仍应准确切轮（即便下一轮输入与上轮巧合相等）
        r#"{"choices":[{"index":0,"delta":{"content":"<<<[VCP_TOOL_"}}]}"#,
        r#"{"choices":[{"index":0,"delta":{"content":"BATCH_START:real]>>>\nok\n<<<[VCP_TOOL_BATCH_END:real]>>>\n答复"}}],"usage":{"prompt_tokens":1000,"completion_tokens":30,"total_tokens":1030}}"#,
    ]);
    let rounds: Vec<_> = out
        .iter()
        .filter_map(|event| match event {
            Event::RoundUsage { round, usage } => Some((
                *round,
                usage.input,
                usage.output,
                usage.cached,
                usage.reasoning,
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        rounds,
        vec![
            (0, Some(1000.0), Some(10.0), Some(600.0), Some(8.0)),
            (0, Some(1000.0), Some(25.0), Some(600.0), Some(8.0)),
            (1, Some(1000.0), Some(30.0), None, None),
        ]
    );
}

#[test]
fn round_usage_ignores_unclosed_fence_inside_hosted_batch_and_inline_triple_backticks() {
    let (_, out) = run(&[
        // 行首单行 ```code``` 不得锁死代码围栏；已换行的畸形批次头也不得屏蔽后续真实批次
        r#"{"choices":[{"index":0,"delta":{"content":"```inline```\n<<<[VCP_TOOL_BATCH_START:broken\n查一下\n"}}],"usage":{"prompt_tokens":1000,"completion_tokens":20,"total_tokens":1020}}"#,
        // 工具回执正文中包含被截断的未闭合 ```js 围栏，闭合回执后不得影响后续真实批次切轮
        r#"{"choices":[{"index":0,"delta":{"content":"<<<[VCP_TOOL_BATCH_START:b1]>>>\n```js\nconst x = 1;\n...(已截断)\n<<<[VCP_TOOL_BATCH_END:b1]>>>\n再查一下\n"}}],"usage":{"prompt_tokens":1000,"completion_tokens":30,"total_tokens":1030}}"#,
        r#"{"choices":[{"index":0,"delta":{"content":"<<<[VCP_TOOL_BATCH_START:b2]>>>\nok\n<<<[VCP_TOOL_BATCH_END:b2]>>>\n完成"}}],"usage":{"prompt_tokens":1000,"completion_tokens":40,"total_tokens":1040}}"#,
    ]);
    let rounds: Vec<_> = out
        .iter()
        .filter_map(|event| match event {
            Event::RoundUsage { round, usage } => Some((*round, usage.input, usage.output)),
            _ => None,
        })
        .collect();
    assert_eq!(
        rounds,
        vec![
            (0, Some(1000.0), Some(20.0)),
            (1, Some(1000.0), Some(30.0)),
            (2, Some(1000.0), Some(40.0))
        ]
    );
}

#[test]
fn tool_limit_without_flag_preserves_last_frame_before_failure() {
    let frame = serde_json::json!({
        "vcp_context_budget":{"stage":"tool_loop"}, "usage":{"prompt_tokens":98},
        "vcp_input_audit":{"items":[{"kind":"system"}]},
        "choices":[{"delta":{"content":"工具超限"},"finish_reason":"stop"}]
    });
    let (mut reply, mut events) = run(&[&text("前文")]);
    let error = reply
        .read(
            format!("data: {frame}\n\ndata: [DONE]\n\n").as_bytes(),
            &mut events,
        )
        .unwrap_err();
    assert_eq!(error, "工具超限");
    assert!(events.iter().any(|e| matches!(e, Event::RoundUsage { .. })));
    assert!(events
        .iter()
        .any(|e| matches!(e, Event::InputAudit(Some(_)))));
    assert!(content(&reply, Outcome::Failed(&error))["content"]
        .as_str()
        .unwrap()
        .starts_with("前文工具超限"));
    let (mut tail, mut out) = run(&[]);
    tail.read(b"data: {\"vcp_incomplete\":true}", &mut out)
        .unwrap();
    assert_eq!(tail.end(&mut out).unwrap_err(), "本轮回复不完整");
    assert!(tail.reported_error());
}

#[test]
fn real_round_usage_is_a_floor_not_an_increment() {
    let (mut reply, mut out) = run(&[]);
    reply.set_budget(60.0, 85.0);
    for (usage, expected) in [
        (r#"{"prompt_tokens":70}"#, false),
        (r#"{"prompt_tokens":100,"estimated":true}"#, false),
        (r#"{"prompt_tokens":85}"#, true),
    ] {
        reply
            .read(
                format!("data: {{\"usage\":{usage}}}\n\n").as_bytes(),
                &mut out,
            )
            .unwrap();
        assert_eq!(reply.over_budget(), expected);
    }
}

#[test]
fn server_warning_is_not_repeated_and_whole_response_can_fail() {
    let warning = "\n\n> [!WARNING]\n> 超出工具预算\n";
    let frame = serde_json::json!({"vcp_incomplete":true, "vcp_context_budget":{"stage":"tool_loop"},
        "choices":[{"message":{"content":warning}, "finish_reason":"stop"}]});
    let mut reply = Reply::default();
    reply.expect_whole();
    let mut out = vec![];
    reply.read(frame.to_string().as_bytes(), &mut out).unwrap();
    let error = reply.end(&mut out).unwrap_err();
    assert_eq!(error, "超出工具预算");
    assert_eq!(content(&reply, Outcome::Failed(&error))["content"], warning);
}
