//! 单聊话题的请求由核心自己组装并发出：不需要任何窗口；缺材料、要压缩时才在主进程事件流上问。

use super::*;

fn of(owner: &str, id: &str) -> TopicKey {
    TopicKey {
        owner_type: OwnerType::Agent,
        owner_id: owner.into(),
        topic_id: id.into(),
    }
}

impl Rig {
    fn history_path(&self, topic: &TopicKey) -> PathBuf {
        self.dir
            .path()
            .join("UserData")
            .join(&topic.owner_id)
            .join("topics")
            .join(&topic.topic_id)
            .join("history.json")
    }

    fn write_to(&self, topic: &TopicKey, content: &str) {
        let path = self.history_path(topic);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content).unwrap();
    }

    fn history_of(&self, topic: &TopicKey) -> Vec<Value> {
        serde_json::from_slice(&std::fs::read(self.history_path(topic)).unwrap()).unwrap()
    }

    async fn tell(&self, topic: &TopicKey, fields: Value) {
        let mut value = json!({ "topic": topic });
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        self.core
            .topics
            .submit(serde_json::from_value(value).unwrap())
            .await
            .unwrap();
    }

    /// 等第 `count` 个请求到达后端，返回它。
    async fn request(&self, count: usize) -> Value {
        self.wait("请求到达后端", || {
            self.backend.requests.lock().len() >= count
        })
        .await;
        self.backend.requests.lock()[count - 1].clone()
    }

    async fn paused(&self, topic: &TopicKey) -> String {
        let reason = || {
            self.frame(&mut Cursor::new(Scope::Topics(vec![topic.clone()])))["queues"][0]["paused"]
                .as_str()
                .map(str::to_owned)
        };
        self.wait("暂停并说明原因", || reason().is_some()).await;
        reason().unwrap()
    }

    fn host_asks(&self) -> (Vec<Value>, Vec<Value>) {
        let frame = self.frame(&mut Cursor::new(Scope::Host));
        let list = |name: &str| frame[name].as_array().cloned().unwrap_or_default();
        (list("prepare"), list("materials"))
    }
}

fn system_of(request: &Value) -> &str {
    assert_eq!(request["messages"][0]["role"], "system");
    request["messages"][0]["content"].as_str().unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_plain_request_is_built_and_sent_with_nobody_connected() {
    let rig = rig().await;
    let topic = of("solo", "t");
    rig.write_to(
        &topic,
        r#"[{"id":"m0","role":"assistant","content":"早","timestamp":5}]"#,
    );
    let feed = rig.feed();
    // 没有主进程事件流、没有窗口，也没有人答复任何东西。
    rig.tell(&topic, json!({ "message": message("u1", "user") }))
        .await;
    let request = rig.request(1).await;
    let id = request["requestId"].as_str().unwrap().to_owned();
    assert_eq!(
        system_of(&request),
        "你是独。\n\n当前聊天记录文件路径: /d/solo/topics/t/history.json"
    );
    let sent: Vec<_> = request["messages"].as_array().unwrap()[1..]
        .iter()
        .map(|m| (m["role"].clone(), m["content"].clone()))
        .collect();
    assert_eq!(
        sent,
        [
            (json!("assistant"), json!("早")),
            (json!("user"), json!("你好"))
        ]
    );
    assert_eq!(
        (&request["model"], &request["stream"]),
        (&json!("gemini-pro"), &json!(true))
    );
    assert_eq!(
        request["vcpchatExtensions"]["requestContext"],
        json!({
            "requestId": id, "agentId": "solo", "agentName": "独", "topicId": "t", "ownerType": "agent", "isGroupMessage": false,
        })
    );
    assert_eq!(
        rig.host_asks(),
        (vec![], vec![]),
        "普通请求不向主进程要任何东西"
    );
    send_all(&feed, &["好"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let saved = rig.history_of(&topic);
    assert_eq!(
        (&saved[2]["id"], &saved[2]["content"], &saved[2]["name"]),
        (&json!(id), &json!("好"), &json!("独"))
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn missing_materials_are_asked_for_on_the_host_stream_and_the_request_follows() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    let (mut host, mut window) = (
        Cursor::new(Scope::Host),
        Cursor::new(Scope::Topics(vec![topic("t")])),
    );
    rig.frame(&mut host);
    rig.send("t", "u1").await;
    let ask = rig.asked("t").await;
    let id = ask["id"].as_str().unwrap();
    let prompt = format!("{PROMPT}\n\n当前聊天记录文件路径: /d/a1/topics/t/history.json");
    let expected = json!([{ "topic": topic("t"), "id": id, "ask": ask["ask"], "needs": [{ "kind": "workspace", "text": prompt }] }]);
    assert!(ask["ask"]
        .as_str()
        .is_some_and(|token| token.starts_with("ask_")));
    assert_eq!(rig.frame(&mut host)["materials"], expected);
    // 同一条连接不重复给；重连后还在等的再给一次。
    assert!(rig.frame(&mut host).get("materials").is_none());
    assert_eq!(
        rig.frame(&mut Cursor::new(Scope::Host))["materials"],
        expected
    );
    assert!(
        rig.frame(&mut window).get("materials").is_none(),
        "窗口看不到"
    );
    assert_eq!(rig.backend.requests.lock().len(), 0);

    rig.materials(
        &ask,
        json!({ "materials": [{ "expanded": "你是砚。\n工作区：\n- 书" }] }),
    )
    .await
    .unwrap();
    let request = rig.request(1).await;
    assert_eq!(
        (system_of(&request), &request["requestId"]),
        ("你是砚。\n工作区：\n- 书", &json!(id))
    );
    assert_eq!(rig.host_asks(), (vec![], vec![]));
    // 请求发出的那一刻，主进程得知署名与请求体；窗口不带这一项。
    let frame = rig.frame(&mut host);
    let turn = frame["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|turn| turn["id"] == id)
        .unwrap();
    assert_eq!(
        (&turn["sent"]["name"], &turn["sent"]["body"]),
        (&json!("砚"), &request)
    );
    assert!(!rig.frame(&mut window).to_string().contains("\"sent\""));
    // 迟到或重复的答复照样收下，不起作用。
    rig.materials(&ask, json!({ "materials": [{ "expanded": "别的" }] }))
        .await
        .unwrap();
    rig.materials(&ask, json!({ "error": "迟到" }))
        .await
        .unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(id, Phase::Completed).await;
    assert_eq!(rig.backend.requests.lock().len(), 1);
    // 回复结束后请求体不再保留：重连的主进程只得到结局。
    let again = rig.frame(&mut Cursor::new(Scope::Host));
    let turn = again["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|turn| turn["id"] == id)
        .unwrap();
    assert!(turn.get("sent").is_none() && turn["settled"]["message"]["id"] == id);
}

#[tokio::test(flavor = "multi_thread")]
async fn materials_that_fail_or_cannot_be_used_pause_the_topic_with_the_reason() {
    let rig = rig().await;
    rig.write("t", "[]");
    rig.send("t", "u1").await;
    let ask = rig.asked("t").await;
    rig.materials(&ask, json!({ "error": "无法解析会话配置" }))
        .await
        .unwrap();
    assert_eq!(rig.paused(&topic("t")).await, "无法解析会话配置");
    assert_eq!(rig.host_asks(), (vec![], vec![]));
    // 答复对不上所要的文本（这里是别的字段）：原文照发，不反复去要。
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let feed = rig.feed();
    let ask = rig.asked("t").await;
    rig.materials(&ask, json!({ "materials": [{ "markdown": "张冠李戴" }] }))
        .await
        .unwrap();
    let request = rig.request(1).await;
    assert!(system_of(&request).starts_with(PROMPT), "展开失败时保留原文");
    drop(feed);
    assert_eq!((rig.ids("t").len(), rig.host_asks()), (1, (vec![], vec![])));
}

const CHECKPOINT: &str = r#"{"id":"cp","role":"user","content":"摘要：此前谈过书。","timestamp":3,"contextCompaction":{"kind":"vchat-context-checkpoint","version":1,"checkpoint":"摘要：此前谈过书。"}}"#;

/// 开了压缩、上限 100 的 `solo`，历史里有一段远超上限的旧对话。
fn crowded(rig: &Rig, topic: &TopicKey) -> String {
    rig.settings(json!({ "enableContextCompaction": true }));
    rig.agent(
        "solo",
        json!({ "name": "独", "systemPrompt": "你是独。", "contextTokenLimit": 100 }),
    );
    let old = "long ".repeat(120);
    rig.write_to(
        topic,
        &json!([
            { "id": "u0", "role": "user", "content": old, "timestamp": 1 },
            { "id": "a0", "role": "assistant", "content": "好的", "timestamp": 2 },
        ])
        .to_string(),
    );
    old
}

#[tokio::test(flavor = "multi_thread")]
async fn a_context_near_its_limit_is_compacted_by_the_window_before_the_request_is_built() {
    let rig = rig().await;
    let topic = of("solo", "t");
    let old = crowded(&rig, &topic);
    let feed = rig.feed();
    rig.tell(&topic, json!({ "message": message("u1", "user") }))
        .await;
    let mut asks = (vec![], vec![]);
    rig.wait("要求压缩", || {
        asks = rig.host_asks();
        !asks.0.is_empty()
    })
    .await;
    let ask = asks.0[0].clone();
    // 提问已入场：压缩到它之前为止，它留在快照之后原样发出。
    let id = ask["id"].as_str().unwrap().to_owned();
    assert_eq!(
        ask,
        json!({ "topic": topic, "id": id, "kind": "compact", "through": "a0", "replaces": [] })
    );
    assert_eq!((asks.1.len(), rig.backend.requests.lock().len()), (0, 0));
    assert_eq!(
        rig.frame(&mut Cursor::new(Scope::Host))["prepare"][0],
        ask,
        "重连后再给一次"
    );

    // 窗口做完压缩：历史经核心的写入口换成快照加提问，然后答复。
    let asked = serde_json::to_string(&rig.history_of(&topic)[2]).unwrap();
    let replace: Value = serde_json::from_str(&format!("[{CHECKPOINT},{asked}]")).unwrap();
    let edit = json!({ "topic": topic, "replace": replace });
    rig.core
        .topics
        .edit(serde_json::from_value(edit).unwrap())
        .await
        .unwrap();
    let done = json!({ "topic": topic, "id": id, "compacted": true });
    rig.core
        .topics
        .prepared(serde_json::from_value(done).unwrap())
        .await
        .unwrap();

    let request = rig.request(1).await;
    let sent: Vec<_> = request["messages"].as_array().unwrap()[1..]
        .iter()
        .map(|m| m["content"].clone())
        .collect();
    assert_eq!(
        (sent, &request["requestId"]),
        (vec![json!("摘要：此前谈过书。"), json!("你好")], &json!(id))
    );
    assert!(!rig.backend.bodies.lock()[0].contains(old.trim()));
    assert_eq!(rig.host_asks(), (vec![], vec![]));
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let ids: Vec<_> = rig
        .history_of(&topic)
        .iter()
        .map(|m| m["id"].clone())
        .collect();
    assert_eq!(
        ids,
        [json!("cp"), json!("u1"), json!(id)],
        "回复接在压缩后的历史之后"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_compaction_that_fails_or_does_not_help_pauses_the_topic() {
    let rig = rig().await;
    let topic = of("solo", "t");
    crowded(&rig, &topic);
    let ask = |rig: &Rig| rig.host_asks().0.first().cloned();
    let answer = |fields: Value| {
        let mut value = ask(&rig).unwrap();
        for key in ["kind", "through", "replaces"] {
            value.as_object_mut().unwrap().remove(key);
        }
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        let topics = rig.core.topics.clone();
        async move {
            topics
                .prepared(serde_json::from_value(value).unwrap())
                .await
        }
    };
    rig.tell(&topic, json!({ "message": message("u1", "user") }))
        .await;
    rig.wait("要求压缩", || ask(&rig).is_some()).await;
    // 单聊话题不接受别人组装的请求体。
    let mut legacy = ask(&rig).unwrap();
    for key in ["kind", "through", "replaces"] {
        legacy.as_object_mut().unwrap().remove(key);
    }
    legacy["request"] = json!({ "transport": { "url": "http://x", "interruptUrl": "http://x", "apiKey": "k" }, "body": {} });
    assert!(serde_json::from_value::<crate::core::topic::Prepared>(legacy).is_err());
    answer(json!({ "error": "自动压缩失败：模型不可用" }))
        .await
        .unwrap();
    assert_eq!(rig.paused(&topic).await, "自动压缩失败：模型不可用");
    // 说“压缩好了”而历史没变：仍放不下，不发出去，也不再压第二次。
    rig.core.topics.resume(&topic).await.unwrap();
    rig.wait("要求压缩", || ask(&rig).is_some()).await;
    answer(json!({ "compacted": true })).await.unwrap();
    let reason = rig.paused(&topic).await;
    assert!(
        reason.starts_with("压缩后的请求估算 ")
            && reason.ends_with(" token，超过上限 100；请缩短内容、移除附件或调整上限。"),
        "{reason}"
    );
    assert_eq!(
        (rig.backend.requests.lock().len(), rig.host_asks()),
        (0, (vec![], vec![]))
    );
    assert_eq!(
        rig.history_of(&topic).len(),
        3,
        "提问留在历史里，旧消息一条没动"
    );
    // 这一轮自己就放不下：压缩无济于事，直接说明。
    rig.agent(
        "solo",
        json!({ "name": "独", "systemPrompt": "你是独。", "contextTokenLimit": 3 }),
    );
    rig.core.topics.resume(&topic).await.unwrap();
    let reason = rig.paused(&topic).await;
    assert!(
        reason.starts_with("本轮内容（含展开附件）与提示词估算 "),
        "{reason}"
    );
    // 没开压缩时不核对，照发。
    rig.settings(json!({}));
    let feed = rig.feed();
    rig.core.topics.resume(&topic).await.unwrap();
    rig.request(1).await;
    drop(feed);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_pushed_runtime_decides_what_is_appended_to_the_system_prompt() {
    let rig = rig().await;
    let topic = of("solo", "t");
    rig.write_to(&topic, "[]");
    let base = serve(command_routes().with_state(rig.core.clone())).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let post = |path: &str, body: Value| {
        client
            .post(format!("{base}/v1/chat/{path}"))
            .header("content-type", "application/json")
            .body(body.to_string())
            .send()
    };
    assert_eq!(post("runtime", json!([])).await.unwrap().status(), 400);
    let runtime = json!({
        "userDataRoot": "H:\\数据\\UserData",
        "music": { "song": null },
        "systemAppend": {
            "solo": [
                { "text": "【甲】", "unless": { "source": "你是\\s*独", "flags": "i" } },
                { "text": "【乙】", "unless": { "source": "<!--\\s*emo\\s*[:：]", "flags": "i" } },
                { "text": "【丙】", "unless": null },
                { "text": "【丁】", "unless": { "source": "^你是", "flags": "" } },
            ],
            "a1": [{ "text": "别的 Agent", "unless": null }],
        },
        "projectHome": { "t": { "projectId": "p1", "content": "首页" }, "other": { "projectId": "p2" } },
        "utcOffsets": [[0, 480]],
    });
    assert_eq!(post("runtime", runtime).await.unwrap().status(), 200);
    // 不在等的材料答复照样收下。
    let stray = json!({ "topic": topic, "id": "reply_none", "ask": "ask_none", "materials": [] });
    assert_eq!(post("materials", stray).await.unwrap().status(), 200);
    assert_eq!(
        post("materials", json!({ "id": "x" }))
            .await
            .unwrap()
            .status(),
        400
    );
    // 答复须带回 `ask`。
    assert_eq!(
        post(
            "materials",
            json!({ "topic": topic, "id": "reply_none", "materials": [] })
        )
        .await
        .unwrap()
        .status(),
        400
    );
    // 只带短字段的命令不收大请求体。
    let padded = json!({ "topic": topic, "pad": "x".repeat(2 * 1024 * 1024) });
    assert_eq!(post("stop", padded).await.unwrap().status(), 413);

    let feed = rig.feed();
    rig.tell(&topic, json!({ "message": message("u1", "user") }))
        .await;
    let request = rig.request(1).await;
    // 条件对此刻的系统提示词求值：匹配的不加，其余按顺序用换行连起来。
    assert_eq!(system_of(&request), "你是独。\n\n当前聊天记录文件路径: H:\\数据\\UserData\\solo\\topics\\t\\history.json\n\n【乙】\n【丙】");
    assert_eq!(
        request["vcpchatExtensions"]["projectHome"],
        json!({ "projectId": "p1", "content": "首页" })
    );
    drop(feed);
}

fn copy_dir(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap().map(Result::unwrap) {
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// 整条路走一遍（提交、读文件、推送的运行态、发出），后端收到的字节与 JS 当时录下的请求体相同。
#[tokio::test(flavor = "multi_thread")]
async fn the_bytes_that_reach_the_backend_are_the_recorded_request_body() {
    let rig = rig().await;
    let fixture = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/core-request/fixtures/project-home-with-fc");
    copy_dir(&fixture.join("app-data"), rig.dir.path());
    let read = |name: &str| std::fs::read_to_string(fixture.join(name)).unwrap();
    let described: Value = serde_json::from_str(&read("fixture.json")).unwrap();
    // 只换后端地址，其余设置照夹具。
    let mut settings: Value = serde_json::from_str(
        &std::fs::read_to_string(rig.dir.path().join("settings.json")).unwrap(),
    )
    .unwrap();
    settings["vcpServerUrl"] = json!(rig.base);
    rig.put("settings.json", &settings);
    // 首页原样进请求体，键的顺序要留着：按 JS 的语义解析，不经 serde_json。
    let mut runtime = String::new();
    crate::core::context::write_json(
        &mut runtime,
        parse_json(&read("fixture.json"))
            .unwrap()
            .get("runtime")
            .unwrap(),
    );
    let runtime = runtime.replacen('{', "{\"utcOffsets\":[[0,480]],", 1);
    rig.core
        .topics
        .wire()
        .push(parse_json(&runtime).unwrap())
        .unwrap();

    let topic: TopicKey = serde_json::from_value(described["request"]["topic"].clone()).unwrap();
    let before = std::fs::read(rig.history_path(&topic)).unwrap();
    let feed = rig.feed();
    // 夹具录的是“只请求回复”：不带消息，也没有要回应的用户消息。
    rig.tell(&topic, json!({ "trigger": "reply" })).await;
    let id = rig.request(1).await["requestId"]
        .as_str()
        .unwrap()
        .to_owned();
    let body =
        rig.backend.bodies.lock()[0].replace(&id, described["request"]["id"].as_str().unwrap());
    assert_eq!(body, read("expected.body.json"));
    assert_eq!(std::fs::read(rig.history_path(&topic)).unwrap(), before);
    // 随用量保存的估算也与当时相同。
    let meta: Value = serde_json::from_str(&read("expected.meta.json")).unwrap();
    let usage = json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }], "usage": { "prompt_tokens": 50, "completion_tokens": 1 } });
    send_all(&feed, &["好"]).await;
    feed.send(Ok(format!("data: {usage}\n\n").into_bytes()))
        .await
        .unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let saved = rig.history_of(&topic).pop().unwrap();
    assert_eq!(
        (&saved["name"], &saved["contextUsage"]["prefixEstimate"]),
        (&meta["name"], &meta["prefixEstimate"])
    );
}

/// 提交方随 submit 带来的参数：换模型、在提示词后接一段文字（运行态的追加段落照常再加）、一律流式。类型不对的不认。
#[tokio::test(flavor = "multi_thread")]
async fn options_given_with_the_submit_reach_the_request() {
    let rig = rig().await;
    let topic = of("solo", "t");
    rig.write_to(&topic, "[]");
    rig.agent("solo", json!({ "name": "独", "systemPrompt": "你是独。", "model": "own-model", "streamOutput": false, "temperature": 0.3 }));
    let runtime = json!({ "userDataRoot": "/d", "systemAppend": { "solo": [{ "text": "【情绪说明】", "unless": null }] } });
    rig.core
        .topics
        .wire()
        .push(parse_json(&runtime.to_string()).unwrap())
        .unwrap();

    let feed = rig.feed();
    let options = json!({ "model": "side-model", "systemPromptAppend": "当前处于语音模式中", "stream": true, "sideChat": { "contextMode": "references-only" } });
    rig.tell(
        &topic,
        json!({ "message": message("u1", "user"), "options": options }),
    )
    .await;
    let request = rig.request(1).await;
    assert_eq!(
        (
            &request["model"],
            &request["stream"],
            &request["temperature"]
        ),
        (&json!("side-model"), &json!(true), &json!(0.3))
    );
    assert_eq!(system_of(&request), "你是独。\n\n当前聊天记录文件路径: /d/solo/topics/t/history.json\n\n当前处于语音模式中\n\n【情绪说明】");
    assert_eq!(request["messages"].as_array().unwrap().len(), 2);
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(request["requestId"].as_str().unwrap(), Phase::Completed)
        .await;

    // 类型不对的当作没给：模型、是否流式都照 Agent 的，提示词后不接文字。
    let feed = rig.feed();
    let options = json!({ "model": "", "systemPromptAppend": 3, "stream": "yes" });
    rig.tell(
        &topic,
        json!({ "message": message("u2", "user"), "options": options }),
    )
    .await;
    let request = rig.request(2).await;
    assert_eq!(
        (&request["model"], &request["stream"]),
        (&json!("own-model"), &json!(false))
    );
    assert!(system_of(&request).starts_with("你是独。"));
    assert!(system_of(&request).ends_with("【情绪说明】"));
    drop(feed);
}

/// 辅助对话的子话题是普通的单聊话题；父话题的快照固化在它的目录里，排在它自己的历史之前进请求。
#[tokio::test(flavor = "multi_thread")]
async fn a_side_chat_sends_the_parent_snapshot_before_its_own_history() {
    let rig = rig().await;
    let topic = of("solo", "sidechat_1");
    rig.write_to(
        &topic,
        r#"[{"id":"s1","role":"assistant","content":"子话题里说过的","timestamp":9}]"#,
    );
    let file = |name: &str| format!("UserData/solo/topics/sidechat_1/{name}");
    let marker = json!({ "schemaVersion": 1, "ephemeral": true, "agentId": "solo", "topicId": "sidechat_1", "parentTopicId": "parent" });
    let metadata = json!({ "schemaVersion": 1, "parent": { "itemId": "solo", "topicId": "parent" }, "child": { "itemId": "solo", "topicId": "sidechat_1" } });
    let snapshot = json!({ "messages": [
        { "id": "p1", "role": "user", "content": "父话题的提问", "timestamp": 1 },
        { "id": "p2", "role": "assistant", "content": "父话题的回答", "timestamp": 2 },
    ] });
    let side = |mode: &str| json!({ "model": "side-model", "sideChat": { "parentTopicId": "parent", "contextMode": mode } });
    let contents = |request: &Value| {
        request["messages"].as_array().unwrap()[1..]
            .iter()
            .map(|m| m["content"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let ask = |id: &str, mode: &str| {
        rig.tell(
            &topic,
            json!({ "message": message(id, "user"), "options": side(mode) }),
        )
    };

    // 认不出是哪个父话题的子话题：说明原因并暂停，不把没有上下文的请求发出去。
    ask("u1", "parent-snapshot").await;
    assert_eq!(rig.paused(&topic).await, "无法读取辅助对话的父话题快照");
    rig.put(&file("sidechat-child.json"), &marker);
    rig.put(&file("sidechat-metadata.json"), &json!({ "schemaVersion": 1, "parent": { "topicId": "other" }, "child": { "topicId": "sidechat_1" } }));
    rig.core.topics.resume(&topic).await.unwrap();
    assert_eq!(rig.paused(&topic).await, "无法读取辅助对话的父话题快照");
    // 快照文件在却读不出，同样。
    rig.put(&file("sidechat-metadata.json"), &metadata);
    std::fs::write(
        rig.dir.path().join(file("parent-snapshot.json")),
        "{ 半个文件",
    )
    .unwrap();
    rig.core.topics.resume(&topic).await.unwrap();
    assert_eq!(rig.paused(&topic).await, "无法读取辅助对话的父话题快照");
    assert_eq!(rig.backend.requests.lock().len(), 0);

    rig.put(&file("parent-snapshot.json"), &snapshot);
    let before = std::fs::read(rig.history_path(&topic)).unwrap();
    let feed = rig.feed();
    rig.core.topics.resume(&topic).await.unwrap();
    let request = rig.request(1).await;
    assert_eq!(
        contents(&request),
        ["父话题的提问", "父话题的回答", "子话题里说过的", "你好"]
    );
    assert_eq!(
        (
            &request["model"],
            &request["vcpchatExtensions"]["requestContext"]["topicId"]
        ),
        (&json!("side-model"), &json!("sidechat_1"))
    );
    assert_eq!(
        std::fs::read(rig.history_path(&topic)).unwrap(),
        before,
        "快照不进子话题的历史"
    );
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(request["requestId"].as_str().unwrap(), Phase::Completed)
        .await;
    assert_eq!(rig.history_of(&topic).len(), 3);

    // 只带引用的模式不读快照；没有快照文件的子话题没有可带的。
    let feed = rig.feed();
    ask("u2", "references-only").await;
    assert_eq!(contents(&rig.request(2).await)[0], "子话题里说过的");
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.wait("第二条回复结束", || {
        rig.history_of(&topic).len() == 5
    })
    .await;
    std::fs::remove_file(rig.dir.path().join(file("parent-snapshot.json"))).unwrap();
    let feed = rig.feed();
    ask("u3", "parent-snapshot").await;
    assert_eq!(contents(&rig.request(3).await)[0], "子话题里说过的");
    drop(feed);
}

/// 父话题快照算在预算里，但压缩动不了它：子话题自己有旧消息才请窗口压缩。
#[tokio::test(flavor = "multi_thread")]
async fn a_parent_snapshot_counts_toward_the_budget_but_is_not_something_to_compact() {
    let rig = rig().await;
    rig.settings(json!({ "enableContextCompaction": true }));
    rig.agent(
        "solo",
        json!({ "name": "独", "systemPrompt": "你是独。", "contextTokenLimit": 100 }),
    );
    let child = |id: &str, history: &str| {
        let topic = of("solo", id);
        let file = |name: &str| format!("UserData/solo/topics/{id}/{name}");
        rig.put(
            &file("sidechat-child.json"),
            &json!({ "schemaVersion": 1, "ephemeral": true }),
        );
        rig.put(&file("sidechat-metadata.json"), &json!({ "schemaVersion": 1, "parent": { "topicId": "parent" }, "child": { "topicId": id } }));
        rig.put(&file("parent-snapshot.json"), &json!({ "messages": [{ "id": "p1", "role": "user", "content": "long ".repeat(120), "timestamp": 1 }] }));
        rig.write_to(&topic, history);
        topic
    };
    let options =
        json!({ "sideChat": { "parentTopicId": "parent", "contextMode": "parent-snapshot" } });
    // 子话题自己有旧消息，连快照一起超了：请窗口压缩，压到提问之前。
    let old = child(
        "sidechat_1",
        r#"[{"id":"s1","role":"assistant","content":"好","timestamp":2}]"#,
    );
    rig.tell(
        &old,
        json!({ "message": message("u1", "user"), "options": options }),
    )
    .await;
    rig.wait("要求压缩", || !rig.host_asks().0.is_empty()).await;
    let ask = rig.host_asks().0[0].clone();
    assert_eq!(
        (&ask["topic"], &ask["kind"], &ask["through"]),
        (&json!(old), &json!("compact"), &json!("s1"))
    );
    assert_eq!(rig.backend.requests.lock().len(), 0);
    // 子话题里只有这一句提问：没有可压缩的，照发（同窗口当时的做法）。
    let fresh = child("sidechat_2", "[]");
    let feed = rig.feed();
    rig.tell(
        &fresh,
        json!({ "message": message("u2", "user"), "options": options }),
    )
    .await;
    assert_eq!(
        rig.request(1).await["messages"].as_array().unwrap().len(),
        3
    );
    assert_eq!(rig.host_asks().0.len(), 1);
    drop(feed);
}
