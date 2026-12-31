//! 评审找出的缺陷，各留一条回归测试。

use super::*;
use crate::core::topic::{Edit, Import};

fn solo(id: &str) -> TopicKey {
    TopicKey {
        owner_type: OwnerType::Agent,
        owner_id: "rx".into(),
        topic_id: id.into(),
    }
}

/// 同一条回复先后问两次材料：每次各有凭据，迟到或重复的答复只对得上早先那一次，不会按下标填进后一次的需求里。
#[tokio::test(flavor = "multi_thread")]
async fn each_ask_for_materials_has_its_own_token() {
    let rig = rig().await;
    rig.settings(json!({ "enableContextCompaction": true }));
    rig.agent(
        "a1",
        json!({ "name": "砚", "systemPrompt": PROMPT, "contextTokenLimit": 100000 }),
    );
    rig.write(
        "t",
        r#"[{"id":"m0","role":"assistant","content":"早","timestamp":5}]"#,
    );
    let feed = rig.feed();
    let picture = json!({ "id": "u1", "role": "user", "content": "看图", "attachments": [{ "type": "image/png", "src": "file:///a.png", "name": "a.png" }] });
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "message": picture })))
        .await
        .unwrap();
    let first = rig.asked("t").await;
    assert_eq!(first["needs"][0]["kind"], "workspace");
    let expanded = json!({ "materials": [{ "expanded": EXPANDED }] });
    rig.materials(&first, expanded.clone()).await.unwrap();
    // 答复返回时，第二次问已经在主进程事件流上：同一条回复，另一个凭据。
    let second = rig.asked("t").await;
    assert_eq!(
        (&second["id"], &second["needs"][0]["kind"]),
        (&first["id"], &json!("attachmentFrames"))
    );
    assert!(first["ask"].is_string() && second["ask"].is_string() && first["ask"] != second["ask"]);
    // 第一次的答复又来一遍，或带着别的凭据：都不算数。
    rig.materials(&first, expanded).await.unwrap();
    let mut stray = second.clone();
    stray["ask"] = json!("ask_none");
    rig.materials(&stray, json!({ "error": "不是给这一次的" }))
        .await
        .unwrap();
    assert_eq!(rig.asked("t").await["ask"], second["ask"]);
    assert_eq!(rig.backend.requests.lock().len(), 0);
    rig.materials(&second, json!({ "materials": [{ "frames": null }] }))
        .await
        .unwrap();
    rig.wait("请求到达后端", || {
        rig.backend.requests.lock().len() == 1
    })
    .await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(first["id"].as_str().unwrap(), Phase::Completed)
        .await;
}

/// 用户写的规则带嵌套量词：组装不占着所有者，停止照常处理；这条规则超时后对那段文本不生效，请求照样发出。
#[tokio::test(flavor = "multi_thread")]
async fn a_slow_strip_rule_does_not_block_stop() {
    let rig = rig().await;
    let rule = json!({ "findPattern": "/(a+)+$/", "replaceWith": "", "applyToContext": true, "applyToRoles": ["user"], "enabled": true });
    rig.agent(
        "rx",
        json!({ "name": "规", "systemPrompt": "x", "stripRegexes": [rule] }),
    );
    let topic = solo("t");
    let hostile = format!("{}!", "a".repeat(40));
    let history = json!([
        { "id": "m0", "role": "user", "content": hostile, "timestamp": 1 },
        { "id": "m1", "role": "assistant", "content": "好", "timestamp": 2 },
    ]);
    rig.put("UserData/rx/topics/t/history.json", &history);
    let submit = |id: &str| {
        serde_json::from_value::<Submit>(json!({ "topic": topic, "message": message(id, "user") }))
            .unwrap()
    };
    let submitted =
        tokio::time::timeout(Duration::from_secs(2), rig.core.topics.submit(submit("u1"))).await;
    let stopped =
        tokio::time::timeout(Duration::from_secs(2), rig.core.topics.stop(&topic, None)).await;
    assert!(
        submitted.is_ok_and(|done| done.is_ok()),
        "提交没有在 2 秒内答复"
    );
    assert!(
        stopped.is_ok_and(|done| done.is_ok()),
        "规则求值期间，停止没有在 2 秒内处理"
    );
    assert_eq!(rig.backend.requests.lock().len(), 0);
    // 再来一次、不停止：规则被跳过，原文照发。
    let feed = rig.feed();
    rig.core.topics.submit(submit("u2")).await.unwrap();
    rig.wait("请求到达后端", || {
        rig.backend.requests.lock().len() == 1
    })
    .await;
    let request = rig.backend.requests.lock()[0].clone();
    assert!(request["messages"]
        .as_array()
        .unwrap()
        .iter()
        .any(|message| message["content"] == hostile.as_str()));
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.wait("收尾", || rig.records() == 0).await;
}

/// 版本不符的改动什么都不做：排队里的消息也不就地更新。
#[tokio::test(flavor = "multi_thread")]
async fn a_refused_edit_changes_nothing() {
    let rig = rig().await;
    rig.write("t", "[]");
    let _feed = rig.feed();
    rig.send("t", "u1").await;
    let _one = rig.dispatch("t").await;
    let picture = |hash: &str| json!({ "id": "u2", "role": "user", "content": "看图", "attachments": [{ "hash": hash }] });
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "message": picture("old") })))
        .await
        .unwrap();
    let queued = || {
        let waiting = futures::executor::block_on(rig.core.topics.waiting(None)).unwrap();
        serde_json::from_str::<Value>(waiting[0].get()).unwrap()["message"]["attachments"][0]
            ["hash"]
            .clone()
    };
    let before = rig.ids("t");
    let refused = rig
        .edit(
            "t",
            json!({ "expect": "00", "upsert": [picture("new"), message("x1", "assistant")] }),
        )
        .await;
    assert!(matches!(refused, Err(ref err) if err.is_conflict()));
    // 只改排队里的消息、不碰历史的改动，同样先核对版本。
    let refused = rig
        .edit("t", json!({ "expect": "00", "upsert": [picture("new")] }))
        .await;
    assert!(matches!(refused, Err(ref err) if err.is_conflict()));
    assert_eq!((queued(), rig.ids("t")), (json!("old"), before));
    // 版本对得上的照做。
    let revision = rig.revision("t");
    rig.edit(
        "t",
        json!({ "expect": revision, "upsert": [picture("new")] }),
    )
    .await
    .unwrap();
    assert_eq!(queued(), json!("new"));
}

/// 同一位成员的两项重做一起在等：两条消息都换掉，后到的不顶掉先到的。
#[tokio::test(flavor = "multi_thread")]
async fn two_redos_of_one_member_both_happen() {
    let rig = rig().await;
    rig.group("invite_only", json!({}));
    rig.gwrite("t", r#"[{"id":"u0","role":"user","content":"问"},{"id":"old1","role":"assistant","agentId":"a2","content":"旧一"},{"id":"old2","role":"assistant","agentId":"a2","content":"旧二"}]"#);
    // a1 正在说，两项重做都被接受、在等。
    rig.gsubmit("t", json!({ "speakers": ["a1"] }))
        .await
        .unwrap();
    let feed = rig.feed();
    let busy = rig.asked("t").await;
    rig.gsubmit("t", json!({ "remove": "old1", "speakers": ["a2"] }))
        .await
        .unwrap();
    rig.gsubmit("t", json!({ "remove": "old2", "speakers": ["a2"] }))
        .await
        .unwrap();
    let mut last = rig.speak(&busy).await;
    send_all(&feed, &["一"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&last, Phase::Completed).await;
    let mut replaced = vec![];
    for _ in 0..2 {
        let feed = rig.feed();
        let prepare = rig.next("t", &last).await;
        assert_eq!(
            (&prepare["speaker"], &prepare["invited"]),
            (&json!("a2"), &json!(true))
        );
        replaced.push(prepare["replaces"][0].as_str().unwrap().to_owned());
        last = rig.speak(&prepare).await;
        send_all(&feed, &["新"]).await;
        feed.send(Ok(DONE.to_vec())).await.unwrap();
        rig.until(&last, Phase::Completed).await;
    }
    rig.wait("这一轮结束", || {
        rig.round("t").is_null() && rig.records() == 0
    })
    .await;
    // 先点的先做。
    assert_eq!(replaced, ["old1", "old2"]);
    let ids = rig.gids("t");
    assert!(
        !ids.contains(&"old1".to_owned()) && !ids.contains(&"old2".to_owned()),
        "两项重做都要换掉各自的消息，历史是 {ids:?}"
    );
    assert_eq!(rig.authors("t"), ["a1", "a2", "a2"]);
}

/// 话题被占住（归档、搬移）期间，接收旧排队与改历史同提交一样先等着：不写历史，也不引出回复。
#[tokio::test(flavor = "multi_thread")]
async fn a_held_topic_parks_imports_and_edits_too() {
    let rig = rig().await;
    rig.write("t", "[]");
    let lease = rig.core.topics.hold(&topic("t")).await.unwrap();
    let import: Import = serde_json::from_value(
        json!({ "topic": topic("t"), "queue": [{ "message": message("u1", "user") }] }),
    )
    .unwrap();
    let edit: Edit = serde_json::from_value(
        json!({ "topic": topic("t"), "upsert": [message("x1", "assistant")] }),
    )
    .unwrap();
    let (first, second) = (rig.core.clone(), rig.core.clone());
    let imported = tokio::spawn(async move { first.topics.import(import).await });
    let edited = tokio::spawn(async move { second.topics.edit(edit).await });
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!imported.is_finished() && !edited.is_finished());
    assert_eq!((rig.ids("t"), rig.asks("t")), (vec![], None));
    rig.core.topics.release(&topic("t"), lease).await.unwrap();
    imported.await.unwrap().unwrap();
    edited.await.unwrap().unwrap();
    let ask = rig.asked("t").await;
    assert_eq!(ask["answers"], "u1");
    let mut ids = rig.ids("t");
    ids.sort();
    assert_eq!(ids, ["u1", "x1"]);
    rig.core.topics.stop(&topic("t"), None).await.unwrap();
}

/// 请求体交给主进程之后短时间内重连的还能再拿到；刚订阅的窗口总能得知排队是空的，
/// 不管视图里还留没留着这个话题（空闲话题的排队过后会清除）。
#[tokio::test(flavor = "multi_thread")]
async fn a_new_subscriber_learns_what_it_needs_from_a_trimmed_view() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    let sent = |frame: &Value| {
        frame["turns"]
            .as_array()
            .into_iter()
            .flatten()
            .any(|turn| turn["id"] == id.as_str() && turn.get("sent").is_some())
    };
    // 还没有主进程来取：留着。取走之后短时间内重连的还能再拿到。
    assert!(sent(&rig.frame(&mut Cursor::new(Scope::Host))));
    assert!(sent(&rig.frame(&mut Cursor::new(Scope::Host))));
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    rig.wait("所有者空闲退出", || rig.records() == 0).await;
    // 刚订阅的窗口总能得知排队是空的，不管视图里还留没留着这个话题。
    assert_eq!(
        rig.queue("t"),
        json!({ "topic": topic("t"), "queue": [], "returned": [], "paused": null })
    );
    assert_eq!(
        rig.queue("never"),
        json!({ "topic": topic("never"), "queue": [], "returned": [], "paused": null })
    );
}

/// 已在历史里的消息带着“从它自己起移除”再提交：照做会删掉它和后面的全部内容，却什么都不发。拒绝，什么都不动。
#[tokio::test(flavor = "multi_thread")]
async fn a_message_is_not_replaced_from_itself() {
    let rig = rig().await;
    rig.write("t", r#"[{"id":"u1","role":"user","content":{"text":"你好"},"timestamp":1},{"id":"a1","role":"assistant","content":"答","timestamp":2},{"id":"u2","role":"user","content":"后面的","timestamp":3}]"#);
    let before = std::fs::read(rig.path("t")).unwrap();
    let invalid = |result: ServiceResult<crate::core::topic::Submitted>| {
        matches!(result, Err(ServiceError::InvalidRequest(_)))
    };
    let own = |id: &str| {
        rig.submit_as(
            "t",
            json!({ "message": message(id, "user"), "removeFrom": id, "trigger": "reply" }),
        )
    };
    assert!(
        invalid(rig.core.topics.submit(own("u1")).await),
        "已在历史里的那条"
    );
    assert!(
        invalid(rig.core.topics.submit(own("u9")).await),
        "还没入场的也一样：没有可以从自己起移除的东西"
    );
    // 带回执的同样被拒，回执不记：改对了再交不会被当成重复。
    let mut receipted = own("u1");
    receipted.receipt =
        Some(serde_json::from_value(json!({ "key": "k1", "fingerprint": "f1" })).unwrap());
    assert!(invalid(rig.core.topics.submit(receipted).await));
    assert_eq!(
        std::fs::read(rig.path("t")).unwrap(),
        before,
        "历史一个字节都没动"
    );
    assert_eq!(rig.records(), 0);
    assert!(rig.asked_within("t", 10).await.is_none(), "没有引出回复");
    assert_eq!(rig.queue("t")["queue"], json!([]));
    // 忙时也当场拒绝，不排进队里等到入场才发现。
    let feed = rig.feed();
    rig.send("t", "u3").await;
    let id = rig.dispatch("t").await;
    assert!(invalid(rig.core.topics.submit(own("u1")).await));
    assert_eq!(rig.queue("t")["queue"], json!([]));
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", "a1", "u2", "u3", &id]);
}

/// 迟到的群聊停止带着它要停的那一轮：那一轮已经结束、换了一轮时什么都不做，不会停掉后来的一轮。
#[tokio::test(flavor = "multi_thread")]
async fn a_late_group_stop_does_not_reach_the_next_round() {
    let rig = rig().await;
    rig.group("sequential", sequential());
    rig.gwrite("t", "[]");
    let stop = |scope: StopScope, reply: Option<&str>, round: Option<&str>| {
        let (reply, round) = (reply.map(str::to_owned), round.map(str::to_owned));
        let topics = rig.core.topics.clone();
        async move {
            topics
                .stop_reply(&gtopic("t"), scope, None, reply, round)
                .await
        }
    };
    rig.say("t", "u1", "开始").await;
    let first = rig.asked("t").await;
    let old = first["round"].as_str().unwrap().to_owned();
    assert!(
        !stop(StopScope::All, None, Some(&old)).await.unwrap(),
        "当前这一轮：照停"
    );
    rig.wait("第一轮收场", || rig.round("t").is_null()).await;
    // 第二轮：一位正在说，后面还有人，排队里还有一条消息。
    rig.say("t", "u2", "再来").await;
    let feed = rig.feed();
    let ask = rig.next("t", first["id"].as_str().unwrap()).await;
    let (new, speaking) = (
        ask["round"].as_str().unwrap().to_owned(),
        rig.speak(&ask).await,
    );
    assert_ne!(new, old);
    send_all(&feed, &["说到一半"]).await;
    rig.until(&speaking, Phase::Streaming).await;
    rig.say("t", "u3", "等等").await;
    let before = rig.gqueue("t");
    for scope in [StopScope::All, StopScope::Round] {
        assert!(
            stop(scope, None, Some(&old)).await.unwrap(),
            "{scope:?}：那一轮早已结束"
        );
    }
    // 两样都给时都得对得上：回复是当前的、轮次不是，同样不动。
    assert!(stop(StopScope::Reply, Some(&speaking), Some(&old))
        .await
        .unwrap());
    assert_eq!(
        (rig.gqueue("t"), rig.core.topics.views().phase(&speaking)),
        (before, Some(Phase::Streaming)),
        "后来的一轮、它的计划与排队都没动"
    );
    assert_eq!(rig.backend.interrupts.lock().len(), 0);
    // 指的正是这一轮：照停。
    assert!(!stop(StopScope::All, Some(&speaking), Some(&new))
        .await
        .unwrap());
    rig.until(&speaking, Phase::Cancelled).await;
    rig.wait("第二轮收场", || rig.round("t").is_null()).await;
    assert_eq!(rig.gqueue("t")["returned"][0]["messageId"], "u3");
    // 没有进行中的一轮时，带着旧轮次来的停止不动排队里退回的消息。
    assert!(stop(StopScope::All, None, Some(&new)).await.unwrap());
    assert_eq!(rig.gqueue("t")["returned"][0]["messageId"], "u3");
    // 单聊话题没有轮次。
    rig.write("solo", "[]");
    assert!(matches!(
        rig.core
            .topics
            .stop_reply(&topic("solo"), StopScope::All, None, None, Some(old))
            .await,
        Err(ServiceError::InvalidRequest(_))
    ));
}

/// 就绪握手里写明核心会做的事：主进程照这份清单判断程序够不够新，不靠试探路由。
#[test]
fn the_ready_handshake_lists_what_the_core_can_do() {
    let handshake = serde_json::to_value(crate::protocol::ReadyHandshake {
        message_type: "ready",
        protocol_version: crate::config::PROTOCOL_VERSION,
        schema_version: 3,
        port: 1,
        instance_id: uuid::Uuid::nil(),
        auth_token: "a".into(),
        view_token: "v".into(),
        topic_archive_v1: true,
        capabilities: crate::core::CAPABILITIES,
    })
    .unwrap();
    assert_eq!(
        handshake["capabilities"],
        json!([
            "view",
            "view.origin",
            "view.all",
            "withdraw.returned",
            "group.pin",
            "attachments",
            "attachments.text",
            "stop.reply",
            "stop.round",
            "materials.ask",
            "submit.receipt",
            "submit.unlessSent",
            "history.expect",
            "hub.feed.v1",
            "surface.v1"
        ])
    );
}
