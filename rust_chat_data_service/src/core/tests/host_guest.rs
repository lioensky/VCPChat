//! 单聊主场与受邀访客会话：准入校验、顺序会诊出队与自动回落、共享历史、主场压缩权保护与原地重做。

use super::*;

fn agent_topic(owner: &str, topic_id: &str) -> TopicKey {
    TopicKey {
        owner_type: OwnerType::Agent,
        owner_id: owner.into(),
        topic_id: topic_id.into(),
    }
}

impl Rig {
    fn hg_path(&self, topic: &TopicKey) -> PathBuf {
        self.dir
            .path()
            .join("UserData")
            .join(&topic.owner_id)
            .join("topics")
            .join(&topic.topic_id)
            .join("history.json")
    }

    fn write_hg(&self, topic: &TopicKey, content: &str) {
        let path = self.hg_path(topic);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    fn history_hg(&self, topic: &TopicKey) -> Vec<Value> {
        serde_json::from_slice(&std::fs::read(self.hg_path(topic)).unwrap()).unwrap()
    }

    async fn paused_hg(&self, topic: &TopicKey) -> String {
        let reason = || {
            self.frame(&mut Cursor::new(Scope::Topics(vec![topic.clone()])))["queues"][0]["paused"]
                .as_str()
                .map(str::to_owned)
        };
        self.wait("暂停并说明原因", || reason().is_some()).await;
        reason().unwrap()
    }

    fn setup_host_guest(&self, allowed_guests: Value) -> TopicKey {
        self.core
            .topics
            .wire()
            .push(parse_json(r#"{"userDataRoot":"/d","agentsRoot":"/a"}"#).unwrap())
            .unwrap();
        self.agent(
            "lin",
            json!({
                "name": "林",
                "model": "lin-model",
                "streamOutput": true,
                "systemPrompt": "你是{{AgentName}}。",
                "topics": [{ "id": "t1", "name": "会诊", "createdAt": 1798510000000i64, "allowedGuests": allowed_guests }],
            }),
        );
        self.agent(
            "yan",
            json!({
                "name": "砚",
                "model": "yan-model",
                "streamOutput": true,
                "avatarCalculatedColor": "rgb(10,20,30)",
                "systemPrompt": "你是{{AgentName}}。",
            }),
        );
        self.agent(
            "cen",
            json!({
                "name": "岑",
                "model": "cen-model",
                "streamOutput": true,
                "avatarCalculatedColor": "rgb(40,50,60)",
                "systemPrompt": "你是{{AgentName}}。",
            }),
        );
        let avatar = self.dir.path().join("Agents/yan/avatar.png");
        std::fs::create_dir_all(avatar.parent().unwrap()).unwrap();
        std::fs::write(avatar, b"png").unwrap();
        let topic = agent_topic("lin", "t1");
        self.write_hg(&topic, "[]");
        topic
    }

    async fn submit_hg(&self, topic: &TopicKey, fields: Value) -> ServiceResult<Submitted> {
        let mut value = json!({ "topic": topic });
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        self.core
            .topics
            .submit(serde_json::from_value(value).unwrap())
            .await
    }

    async fn wait_req(&self, count: usize) -> Value {
        self.wait("请求到达后端", || {
            self.backend.requests.lock().len() >= count
        })
        .await;
        self.backend.requests.lock()[count - 1].clone()
    }

    fn req_id(req: &Value) -> String {
        req["requestId"].as_str().unwrap().to_owned()
    }

    fn sys_text(req: &Value) -> &str {
        assert_eq!(req["messages"][0]["role"], "system");
        req["messages"][0]["content"].as_str().unwrap()
    }
}

fn msg_text(message: &Value) -> &str {
    message["content"]
        .as_str()
        .or_else(|| message["content"][0]["text"].as_str())
        .unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn single_chat_rejects_unauthorized_or_invalid_guest_submissions() {
    let rig = rig().await;
    let topic = rig.setup_host_guest(json!(["yan", "missing_guest"]));
    let err = |res: ServiceResult<Submitted>| match res {
        Err(ServiceError::InvalidRequest(reason)) => reason,
        other => panic!("expected InvalidRequest, got {other:?}"),
    };

    // 群聊专属字段仍被拒绝。
    let _ = err(rig
        .submit_hg(
            &topic,
            json!({ "trigger": "reply", "remove": "m1", "speakers": ["yan"] }),
        )
        .await);
    let _ = err(rig
        .submit_hg(&topic, json!({ "trigger": "reply", "opening": "random" }))
        .await);
    // 空列表与非 reply trigger 被拒绝。
    let _ = err(rig
        .submit_hg(&topic, json!({ "trigger": "reply", "speakers": [] }))
        .await);
    let _ = err(rig
        .submit_hg(
            &topic,
            json!({ "trigger": "none", "speakers": ["yan"], "message": message("u0", "user") }),
        )
        .await);
    // 未列入 allowedGuests、路径穿越、配置不存在、部分非法，均当场拒绝且零落盘。
    assert_eq!(
        err(rig
            .submit_hg(&topic, json!({ "trigger": "reply", "speakers": ["cen"] }))
            .await),
        "指定的访客未获准进入当前话题"
    );
    assert_eq!(
        err(rig
            .submit_hg(
                &topic,
                json!({ "trigger": "reply", "speakers": ["../yan"] })
            )
            .await),
        "指定的访客未获准进入当前话题"
    );
    assert_eq!(
        err(rig
            .submit_hg(
                &topic,
                json!({ "trigger": "reply", "speakers": ["missing_guest"] })
            )
            .await),
        "指定的访客未获准进入当前话题"
    );
    assert_eq!(
        err(rig
            .submit_hg(
                &topic,
                json!({ "trigger": "reply", "speakers": ["lin", "cen"] })
            )
            .await),
        "指定的访客未获准进入当前话题"
    );
    // removeFrom 只允许单元素 speakers。
    rig.write_hg(
        &topic,
        r#"[{"id":"g0","role":"assistant","agentId":"yan","isGuestMessage":true,"content":"旧"}]"#,
    );
    let _ = err(rig
        .submit_hg(
            &topic,
            json!({ "trigger": "reply", "removeFrom": "g0", "speakers": ["yan", "lin"] }),
        )
        .await);
    assert_eq!(rig.history_hg(&topic).len(), 1);
    assert_eq!(rig.backend.requests.lock().len(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn pure_guest_invite_uses_default_prompt_host_path_and_guest_record_shape() {
    let rig = rig().await;
    let topic = rig.setup_host_guest(json!(["yan"]));
    rig.core
        .topics
        .wire()
        .push(
            parse_json(
                r#"{"userDataRoot":"/d","agentsRoot":"/a","systemAppend":{"lin":[{"text":"【桌宠表情】","unless":null}]}}"#,
            )
            .unwrap(),
        )
        .unwrap();
    let mut host = Cursor::new(Scope::Host);
    rig.frame(&mut host);

    let feed = rig.feed();
    rig.submit_hg(&topic, json!({ "trigger": "reply", "speakers": ["yan"] }))
        .await
        .unwrap();
    let req = rig.wait_req(1).await;
    let id = Rig::req_id(&req);

    assert_eq!(req["model"], "yan-model");
    let sys = Rig::sys_text(&req);
    assert!(
        sys.contains("当前聊天记录文件路径: /d/lin/topics/t1/history.json"),
        "sys={sys}"
    );
    assert!(
        sys.contains(
            "当前会话主场归属: 林（你正作为受邀访客参与本话题会诊，请保持自身身份独立回应）"
        ),
        "sys={sys}"
    );
    assert!(sys.contains("你是砚。"), "sys={sys}");
    assert!(
        !sys.contains("【桌宠表情】"),
        "访客不应继承话题主桌宠追加段落: {sys}"
    );

    let last = req["messages"].as_array().unwrap().last().unwrap();
    assert_eq!(last["role"], "user");
    assert!(msg_text(last).contains("话题主「林」") && msg_text(last).contains("轮到「砚」发言"));
    assert_eq!(
        req["vcpchatExtensions"]["requestContext"],
        json!({
            "requestId": id,
            "agentId": "yan",
            "hostAgentId": "lin",
            "agentName": "砚",
            "topicId": "t1",
            "ownerType": "agent",
            "isGroupMessage": false,
            "isGuestMessage": true,
        })
    );

    let sent_frame = rig.frame(&mut host);
    let turn = sent_frame["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap();
    assert_eq!(turn["speaker"], "yan");
    assert_eq!(turn["sent"]["author"]["agentId"], "yan");
    assert_eq!(turn["sent"]["author"]["model"], "yan-model");
    assert_eq!(turn["sent"]["author"]["modelSource"], "agent");
    assert_eq!(turn["sent"]["author"]["avatarColor"], "rgb(10,20,30)");
    assert!(turn["sent"]["author"]["avatarUrl"]
        .as_str()
        .unwrap()
        .starts_with("file:///a/yan/avatar.png?v="));

    send_all(&feed, &["砚的见解"]).await;
    feed.send(Ok(format!(
        "data: {}\n\n",
        json!({"choices":[],"usage":{"prompt_tokens":12,"completion_tokens":4}})
    )
    .into_bytes()))
        .await
        .unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;

    let saved = rig.history_hg(&topic);
    assert_eq!(saved.len(), 1);
    let m = &saved[0];
    assert_eq!(m["role"], "assistant");
    assert_eq!(m["id"], id);
    assert_eq!(m["name"], "砚");
    assert_eq!(m["agentId"], "yan");
    assert_eq!(m["hostAgentId"], "lin");
    assert_eq!(m["topicId"], "t1");
    assert_eq!(m["isGuestMessage"], true);
    assert_eq!(m["isGroupMessage"], false);
    assert_eq!(m["model"], "yan-model");
    assert_eq!(m["modelSource"], "agent");
    assert_eq!(m["avatarColor"], "rgb(10,20,30)");
    assert!(m["avatarUrl"]
        .as_str()
        .unwrap()
        .starts_with("file:///a/yan/avatar.png?v="));
    assert_eq!(m["isThinking"], false);
    assert_eq!(m["content"], "[砚的发言]:\n砚的见解");
    assert_eq!(m["finishReason"], "completed");
    assert_eq!(
        m["contextUsage"],
        json!({ "inputTokens": 12, "outputTokens": 4 })
    );
    assert!(m["timestamp"].is_i64());
}

#[tokio::test(flavor = "multi_thread")]
async fn sequential_consultation_preserves_roles_and_falls_back_to_host() {
    let rig = rig().await;
    let topic = rig.setup_host_guest(json!(["yan", "cen"]));
    let seeded = json!([
        { "id": "u0", "role": "user", "content": "问题零", "timestamp": 1 },
        {
            "id": "h0",
            "role": "assistant",
            "agentId": "lin",
            "name": "林",
            "content": "我先看看",
            "tool_calls": [{ "id": "tc1", "type": "function", "function": { "name": "f", "arguments": "{}" } }],
            "tool_call_id": "tci",
            "timestamp": 2,
        },
        {
            "id": "h1",
            "role": "assistant",
            "agentId": "lin",
            "name": "林",
            "content": "[话题主·林的发言]: 已带前缀",
            "timestamp": 3,
        },
    ]);
    rig.write_hg(&topic, &seeded.to_string());

    let f1 = rig.feed();
    let f2 = rig.feed();
    let f3 = rig.feed();
    let f4 = rig.feed();
    let f5 = rig.feed();

    // 去重保序：["yan", "cen", "yan", "lin"] -> 砚 -> 岑 -> 林。
    rig.submit_hg(
        &topic,
        json!({ "trigger": "reply", "message": { "id": "u1", "role": "user", "content": { "text": "@砚 @岑 @砚 @林" } }, "speakers": ["yan", "cen", "yan", "lin"] }),
    )
    .await
    .unwrap();

    // 保留话题主原始消息与工具信息。
    let r1 = rig.wait_req(1).await;
    assert_eq!(r1["vcpchatExtensions"]["requestContext"]["agentId"], "yan");
    let m1 = r1["messages"].as_array().unwrap();
    let h0_in_r1 = &m1[2];
    assert_eq!(h0_in_r1["role"], "assistant");
    assert_eq!(h0_in_r1["tool_calls"][0]["id"], "tc1");
    assert_eq!(h0_in_r1["tool_call_id"], "tci");
    assert_eq!(h0_in_r1["name"], "林");
    assert_eq!(msg_text(h0_in_r1), "我先看看");
    assert_eq!(msg_text(&m1[3]), "[话题主·林的发言]: 已带前缀");
    assert_eq!(msg_text(&m1[4]), "@砚 @岑 @砚 @林");
    assert!(msg_text(m1.last().unwrap()).contains("轮到「砚」发言"));
    send_all(&f1, &["砚的意见"]).await;
    f1.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r1), Phase::Completed).await;

    // 所有发言者读取同一份历史，不翻转角色。
    let r2 = rig.wait_req(2).await;
    assert_eq!(r2["vcpchatExtensions"]["requestContext"]["agentId"], "cen");
    let m2 = r2["messages"].as_array().unwrap();
    assert_eq!(m2[5]["role"], "assistant");
    assert_eq!(msg_text(&m2[5]), "[砚的发言]:\n砚的意见");
    send_all(&f2, &["岑的意见"]).await;
    f2.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r2), Phase::Completed).await;

    // 所有发言者读取同一份历史，不翻转角色。
    let r3 = rig.wait_req(3).await;
    let ctx3 = &r3["vcpchatExtensions"]["requestContext"];
    assert_eq!(ctx3["agentId"], "lin");
    assert!(ctx3.get("isGuestMessage").is_none());
    assert!(ctx3.get("hostAgentId").is_none());
    let m3 = r3["messages"].as_array().unwrap();
    assert_eq!(m3[2]["role"], "assistant");
    assert!(m3[2].get("tool_calls").is_some());
    assert_eq!(m3[5]["role"], "assistant");
    assert_eq!(msg_text(&m3[5]), "[砚的发言]:\n砚的意见");
    assert_eq!(m3[6]["role"], "assistant");
    assert_eq!(msg_text(&m3[6]), "[岑的发言]:\n岑的意见");
    send_all(&f3, &["林的总结"]).await;
    f3.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r3), Phase::Completed).await;

    // 4. 下一条普通消息自动回落话题主林。
    rig.submit_hg(
        &topic,
        json!({ "message": { "id": "u2", "role": "user", "content": { "text": "继续" } } }),
    )
    .await
    .unwrap();
    let r4 = rig.wait_req(4).await;
    assert_eq!(r4["vcpchatExtensions"]["requestContext"]["agentId"], "lin");
    assert!(r4["vcpchatExtensions"]["requestContext"]
        .get("isGuestMessage")
        .is_none());
    send_all(&f4, &["林继续"]).await;
    f4.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r4), Phase::Completed).await;

    // 所有发言者读取同一份历史，不翻转角色。
    rig.submit_hg(&topic, json!({ "trigger": "reply", "speakers": ["yan"] }))
        .await
        .unwrap();
    let r5 = rig.wait_req(5).await;
    let m5 = r5["messages"].as_array().unwrap();
    assert_eq!(m5[5]["role"], "assistant");
    assert_eq!(msg_text(&m5[5]), "[砚的发言]:\n砚的意见");
    assert_eq!(m5[6]["role"], "assistant");
    assert_eq!(msg_text(&m5[6]), "[岑的发言]:\n岑的意见");
    assert_eq!(m5[7]["role"], "assistant");
    assert_eq!(msg_text(&m5[7]), "林的总结");
    send_all(&f5, &["砚补充"]).await;
    f5.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r5), Phase::Completed).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn guest_skips_host_compaction_and_inherits_latest_checkpoint() {
    let rig = rig().await;
    let topic = rig.setup_host_guest(json!(["yan"]));
    rig.settings(json!({ "enableContextCompaction": true }));
    rig.agent(
        "yan",
        json!({
            "name": "砚",
            "model": "yan-model",
            "streamOutput": true,
            "contextTokenLimit": 10,
            "systemPrompt": "你是{{AgentName}}。",
        }),
    );
    let history = json!([
        { "id": "old", "role": "user", "content": "检查点前的旧消息", "timestamp": 1 },
        {
            "id": "cp1",
            "role": "user",
            "content": "摘要：前情提要",
            "contextCompaction": { "kind": "vchat-context-checkpoint", "version": 1, "checkpoint": "前情提要" },
            "timestamp": 2,
        },
        { "id": "u1", "role": "user", "content": LONG, "timestamp": 3 },
        { "id": "h1", "role": "assistant", "agentId": "lin", "name": "林", "content": LONG, "timestamp": 4 },
    ]);
    rig.write_hg(&topic, &history.to_string());
    let mut host = Cursor::new(Scope::Host);
    rig.frame(&mut host);

    let feed = rig.feed();
    rig.submit_hg(&topic, json!({ "trigger": "reply", "speakers": ["yan"] }))
        .await
        .unwrap();
    let req = rig.wait_req(1).await;
    let id = Rig::req_id(&req);

    let frame = rig.frame(&mut host);
    assert!(
        frame.get("prepare").is_none(),
        "访客轮次严禁触发主场压缩: {frame}"
    );
    let body_text = req["messages"].to_string();
    assert!(
        !body_text.contains("检查点前的旧消息"),
        "应从最新检查点截取"
    );
    assert!(body_text.contains("摘要：前情提要"), "应继承最新检查点");

    send_all(&feed, &["收到"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn stop_all_drops_internal_guest_continuations_without_returning_them() {
    let rig = rig().await;
    let topic = rig.setup_host_guest(json!(["yan", "cen"]));
    let f1 = rig.feed();
    rig.submit_hg(
        &topic,
        json!({ "trigger": "reply", "message": { "id": "u1", "role": "user", "content": { "text": "一起看" } }, "speakers": ["yan", "cen"] }),
    )
    .await
    .unwrap();
    let req = rig.wait_req(1).await;
    let id = Rig::req_id(&req);
    send_all(&f1, &["砚说到一半"]).await;
    rig.until(&id, Phase::Streaming).await;

    rig.core.topics.stop(&topic, None).await.unwrap();
    let q = rig.frame(&mut Cursor::new(Scope::Topics(vec![topic.clone()])))["queues"][0].clone();
    assert_eq!(q["queue"], json!([]));
    assert_eq!(q["returned"], json!([]));
    assert_eq!(rig.backend.requests.lock().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn regenerate_guest_reply_with_remove_from_and_single_speaker() {
    let rig = rig().await;
    let topic = rig.setup_host_guest(json!(["yan"]));
    rig.write_hg(
        &topic,
        &json!([
            { "id": "u1", "role": "user", "content": "请评审", "timestamp": 1 },
            { "id": "g1", "role": "assistant", "agentId": "yan", "hostAgentId": "lin", "name": "砚", "isGuestMessage": true, "isGroupMessage": false, "content": "初版", "timestamp": 2 },
        ])
        .to_string(),
    );
    let feed = rig.feed();
    rig.submit_hg(
        &topic,
        json!({ "trigger": "reply", "removeFrom": "g1", "speakers": ["yan"], "immediate": true }),
    )
    .await
    .unwrap();
    let req = rig.wait_req(1).await;
    let id = Rig::req_id(&req);
    assert!(
        !req["messages"].to_string().contains("初版"),
        "重做时旧访客回复应排除在上下文外"
    );
    send_all(&feed, &["重做版"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;

    let saved = rig.history_hg(&topic);
    assert_eq!(saved.len(), 2);
    assert_eq!(saved[1]["id"], id);
    assert_eq!(saved[1]["agentId"], "yan");
    assert_eq!(saved[1]["hostAgentId"], "lin");
    assert_eq!(saved[1]["isGuestMessage"], true);
    assert_eq!(saved[1]["content"], "[砚的发言]:\n重做版");
}

#[tokio::test(flavor = "multi_thread")]
async fn failed_guest_preflight_requeues_instead_of_dropping_the_turn() {
    let rig = rig().await;
    let topic = rig.setup_host_guest(json!(["yan"]));
    rig.settings(json!({ "vcpServerUrl": "" }));
    rig.submit_hg(&topic, json!({ "trigger": "reply", "speakers": ["yan"] }))
        .await
        .unwrap();
    let reason = rig.paused_hg(&topic).await;
    assert!(!reason.is_empty());
    let q = rig.frame(&mut Cursor::new(Scope::Topics(vec![topic.clone()])))["queues"][0].clone();
    assert_eq!(
        q["queue"].as_array().unwrap().len(),
        1,
        "单聊访客发送前失败应回到队首而非丢弃"
    );
    assert_eq!(q["queue"][0]["speakers"], json!(["yan"]));
}

#[tokio::test(flavor = "multi_thread")]
async fn fresh_host_turn_keeps_system_and_views_clean() {
    let rig = rig().await;
    let topic = rig.setup_host_guest(json!(["yan"]));
    let mut host = Cursor::new(Scope::Host);
    let mut window = Cursor::new(Scope::Topics(vec![topic.clone()]));
    rig.frame(&mut host);
    rig.frame(&mut window);

    let feed = rig.feed();
    rig.submit_hg(&topic, json!({ "message": { "id": "u_cap", "role": "user", "content": { "text": "邀请砚进来" } } })).await.unwrap();
    let req = rig.wait_req(1).await;
    let id = Rig::req_id(&req);

    let host_frame = rig.frame(&mut host);
    let host_turn = host_frame["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap();
    assert!(host_turn.get("inviteCap").is_none());
    assert_eq!(host_turn["questionId"], json!("u_cap"));
    assert!(host_turn.get("speaker").is_none());

    let win_frame = rig.frame(&mut window);
    assert!(!win_frame.to_string().contains("inviteCap"));

    let sys = Rig::sys_text(&req);
    assert!(!sys.contains("[Host-Guest Turn Token]"));

    send_all(&feed, &["好的"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;

    let reconnect_host = rig.frame(&mut Cursor::new(Scope::Host));
    let settled_turn = reconnect_host["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap();
    assert!(
        settled_turn.get("inviteCap").is_none(),
        "结束后不得再暴露 inviteCap: {settled_turn}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn invite_cap_is_not_minted_for_guest_heartbeat_assistant_replay_or_group_turns() {
    let rig = rig().await;
    let topic = rig.setup_host_guest(json!(["yan"]));
    let assert_no_cap = |req: &Value, host_frame: &Value, label: &str| {
        let id = Rig::req_id(req);
        let sys = Rig::sys_text(req);
        assert!(
            !sys.contains("[Host-Guest Turn Token]"),
            "{label} 不得注入 token: {sys}"
        );
        let turns = host_frame["turns"].as_array().cloned().unwrap_or_default();
        if let Some(turn) = turns.iter().find(|t| t["id"] == id) {
            assert!(
                turn.get("inviteCap").is_none(),
                "{label} 不得签发 inviteCap: {turn}"
            );
        }
    };

    // 1. 访客轮次（即使由新鲜用户消息触发并带 speakers）
    let mut host = Cursor::new(Scope::Host);
    rig.frame(&mut host);
    let f1 = rig.feed();
    rig.submit_hg(&topic, json!({ "trigger": "reply", "message": { "id": "u_g", "role": "user", "content": { "text": "@砚" } }, "speakers": ["yan"] })).await.unwrap();
    let r1 = rig.wait_req(1).await;
    let h1 = rig.frame(&mut host);
    assert_no_cap(&r1, &h1, "访客轮次");
    f1.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r1), Phase::Completed).await;

    // 2. 无 message（Flowlock 心跳）
    let f2 = rig.feed();
    rig.submit_hg(
        &topic,
        json!({ "trigger": "reply", "prompt": "[系统提示:] 请继续", "immediate": true }),
    )
    .await
    .unwrap();
    let r2 = rig.wait_req(2).await;
    let h2 = rig.frame(&mut host);
    assert_no_cap(&r2, &h2, "Flowlock心跳");
    f2.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r2), Phase::Completed).await;

    // 3. role: assistant（asyncResultDelivery / TopicSponsor:ReplyToTopic）
    let f3 = rig.feed();
    rig.submit_hg(&topic, json!({ "trigger": "reply", "message": { "id": "a_ext", "role": "assistant", "name": "后台任务", "content": "完成" }, "unlessSent": true })).await.unwrap();
    let r3 = rig.wait_req(3).await;
    let h3 = rig.frame(&mut host);
    assert_no_cap(&r3, &h3, "外部assistant投递");
    f3.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r3), Phase::Completed).await;

    // 4. fresh == false（历史已存在 u_old，带 message u_old 与 removeFrom a_old 不发请求且不签发；
    //    以及无 message 的 removeFrom 重做同样不签发 inviteCap）
    let topic2 = agent_topic("lin", "t2");
    let topic3 = agent_topic("lin", "t3");
    rig.agent("lin", json!({ "name": "林", "model": "lin-model", "streamOutput": true, "systemPrompt": "你是{{AgentName}}。", "topics": [
        { "id": "t1", "name": "会诊", "createdAt": 1798510000000i64, "allowedGuests": ["yan"] },
        { "id": "t2", "name": "重复", "createdAt": 1798510000000i64 },
        { "id": "t3", "name": "重做", "createdAt": 1798510000000i64 },
    ] }));
    let seed = json!([
        { "id": "u_old", "role": "user", "content": "旧问题", "timestamp": 1 },
        { "id": "a_old", "role": "assistant", "content": "旧答复", "timestamp": 2 },
    ])
    .to_string();
    rig.write_hg(&topic2, &seed);
    rig.write_hg(&topic3, &seed);
    rig.submit_hg(&topic2, json!({ "trigger": "reply", "removeFrom": "a_old", "message": { "id": "u_old", "role": "user", "content": "旧问题" } })).await.unwrap();
    rig.wait("重复用户消息替换完成且不发请求", || {
        rig.history_hg(&topic2).len() == 1
    })
    .await;
    assert_eq!(rig.backend.requests.lock().len(), 3);

    let mut host2 = Cursor::new(Scope::Host);
    rig.frame(&mut host2);
    let f4 = rig.feed();
    rig.submit_hg(
        &topic3,
        json!({ "trigger": "reply", "removeFrom": "a_old" }),
    )
    .await
    .unwrap();
    let r4 = rig.wait_req(4).await;
    let h4 = rig.frame(&mut host2);
    assert_no_cap(&r4, &h4, "removeFrom重做旧用户轮次");
    f4.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r4), Phase::Completed).await;

    // 5. 群聊
    let g_dir = rig.dir.path().join("AgentGroups/g1");
    std::fs::create_dir_all(&g_dir).unwrap();
    std::fs::write(g_dir.join("config.json"), json!({ "id": "g1", "name": "群", "members": ["lin", "yan"], "topics": [{ "id": "gt1", "name": "讨论" }] }).to_string()).unwrap();
    let g_hist = rig.dir.path().join("UserData/g1/topics/gt1/history.json");
    std::fs::create_dir_all(g_hist.parent().unwrap()).unwrap();
    std::fs::write(g_hist, "[]").unwrap();
    let g_topic = TopicKey {
        owner_type: OwnerType::Group,
        owner_id: "g1".into(),
        topic_id: "gt1".into(),
    };
    let f5 = rig.feed();
    rig.submit_hg(&g_topic, json!({ "message": { "id": "gu1", "role": "user", "content": { "text": "大家好" } }, "speakers": ["lin"] })).await.unwrap();
    let r5 = rig.wait_req(5).await;
    let h5 = rig.frame(&mut host2);
    assert_no_cap(&r5, &h5, "群聊轮次");
    f5.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&Rig::req_id(&r5), Phase::Completed).await;
}
