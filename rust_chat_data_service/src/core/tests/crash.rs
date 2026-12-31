//! 断电与写入失败：在任何一步退出，用户写的与模型产出的都不丢、不重复；写不进去的一步就此停下，不跳过。

use std::sync::atomic::Ordering::SeqCst;

use super::*;

const LATER: usize = usize::MAX / 2;

impl Rig {
    fn record(&self, topic_id: &str) -> Option<Record> {
        Store::new(self.dir.path().join("databases/chat_core"))
            .load(&topic(topic_id))
            .ok()
            .flatten()
    }

    /// 接下来的记录写入都失败，直到 `mend`。
    fn break_saves(&self) {
        self.core.topics.store().faults.fail.store(LATER, SeqCst);
    }

    fn mend(&self) {
        self.core.topics.store().faults.fail.store(0, SeqCst);
    }

    /// 等所有者走到断电点，然后重启。
    async fn die(&mut self) {
        self.wait("断电", || self.core.topics.killed()).await;
        self.restart();
    }

    /// 还没进历史的消息（排队中、待退回）：状态与正文。
    async fn held(&self, topic_id: &str) -> Vec<(String, Value)> {
        let waiting = self
            .core
            .topics
            .waiting(Some(&topic(topic_id)))
            .await
            .unwrap();
        let item = |raw: &Box<serde_json::value::RawValue>| {
            let value: Value = serde_json::from_str(raw.get()).unwrap();
            (
                value["state"].as_str().unwrap().to_owned(),
                value["message"].clone(),
            )
        };
        waiting.iter().map(item).collect()
    }
}

fn answer_to(ask: &Value) -> MaterialsAnswer {
    MaterialsAnswer {
        topic: serde_json::from_value(ask["topic"].clone()).unwrap(),
        id: ask["id"].as_str().unwrap().to_owned(),
        ask: ask["ask"].as_str().unwrap().to_owned(),
        materials: Some(
            parse_json(&json!([{ "expanded": EXPANDED }]).to_string())
                .unwrap()
                .as_arr()
                .unwrap()
                .to_vec(),
        ),
        error: None,
    }
}

const FOUR: &str = r#"[{"id":"u1","role":"user","content":"q"},{"id":"a1","role":"assistant","content":"old answer"},{"id":"u2","role":"user","content":"q2"},{"id":"a2","role":"assistant","content":"old answer 2"}]"#;

// ---- 一：撤回 ----

/// 撤回记不下来：停止报错，什么都没动，回复照常收完。
#[tokio::test(flavor = "multi_thread")]
async fn a_stop_that_cannot_be_recorded_changes_nothing() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["一半"]).await;
    rig.until(&id, Phase::Streaming).await;
    rig.send("t", "u2").await;
    rig.break_saves();
    let stopped = rig.core.topics.stop(&topic("t"), QUICK).await;
    rig.mend();
    assert!(stopped.is_err(), "记不下就不算停了");
    assert_eq!(
        (rig.ids("t"), rig.queue("t")["returned"].clone()),
        (vec!["u1".to_owned()], json!([]))
    );
    assert_eq!(rig.queue("t")["queue"][0]["messageId"], "u2");
    assert_eq!(rig.backend.interrupts.lock().len(), 0);
    send_all(&feed, &["另一半"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(rig.history("t")[1]["content"], "一半另一半");
    // 不撤回的停止也一样：排队退不回去就不停。
    let (feed, id) = (rig.feed(), rig.dispatch("t").await);
    send_all(&feed, &["又"]).await;
    rig.until(&id, Phase::Streaming).await;
    rig.send("t", "u3").await;
    rig.break_saves();
    let stopped = rig.core.topics.stop(&topic("t"), None).await;
    rig.mend();
    assert!(stopped.is_err());
    assert_eq!(
        (
            rig.queue("t")["queue"][0]["messageId"].clone(),
            rig.queue("t")["returned"].clone()
        ),
        (json!("u3"), json!([]))
    );
    rig.core.topics.stop(&topic("t"), None).await.unwrap();
    rig.until(&id, Phase::Cancelled).await;
    assert_eq!(rig.queue("t")["returned"][0]["messageId"], "u3");
}

/// 撤回做到一半断电：重启后提问只有一份，在待退回里，不在历史里。
#[tokio::test(flavor = "multi_thread")]
async fn a_kill_while_taking_a_question_back_leaves_exactly_one_copy() {
    let mut rig = rig().await;
    rig.write("t", r#"[{"id":"m0","role":"assistant","content":"早"}]"#);
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["一半"]).await;
    rig.until(&id, Phase::Streaming).await;
    rig.core.topics.kill_at("retract:recorded");
    let core = rig.core.clone();
    tokio::spawn(async move { core.topics.stop(&topic("t"), QUICK).await });
    rig.die().await;
    rig.wait("撤回做完", || {
        rig.ids("t") == ["m0"]
            && rig
                .record("t")
                .is_some_and(|record| record.intent.is_none())
    })
    .await;
    let held = rig.held("t").await;
    assert_eq!(
        (held.len(), held[0].0.as_str(), &held[0].1["id"]),
        (1, "returned", &json!("u1"))
    );
    assert_eq!(
        rig.queue("t")["returned"][0]["message"]["content"]["text"],
        "你好"
    );
    // 签收之前一直在记录里；签收记不下就不算签收。
    let entry = rig.queue("t")["returned"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    rig.break_saves();
    assert!(rig
        .core
        .topics
        .confirm_returned(&topic("t"), vec![entry.clone()])
        .await
        .is_err());
    rig.mend();
    assert_eq!(rig.queue("t")["returned"][0]["messageId"], "u1");
    rig.core
        .topics
        .confirm_returned(&topic("t"), vec![entry])
        .await
        .unwrap();
    rig.wait("记录清空", || rig.records() == 0).await;
}

/// 撤回一条排队记不下：那条还在排队里。
#[tokio::test(flavor = "multi_thread")]
async fn a_withdrawal_that_cannot_be_recorded_keeps_the_message_queued() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    let _feed = rig.feed();
    rig.send("t", "u1").await;
    rig.dispatch("t").await;
    let (second, third) = (rig.send("t", "u2").await, rig.send("t", "u3").await);
    rig.break_saves();
    assert!(rig
        .core
        .topics
        .withdraw(&topic("t"), second.clone())
        .await
        .is_err());
    rig.mend();
    let queued = |rig: &Rig| {
        rig.queue("t")["queue"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["messageId"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(second, third);
    assert_eq!(queued(&rig), [json!("u2")]);
    rig.break_saves();
    assert!(rig
        .core
        .topics
        .submit(rig.submit_as("t", json!({"message":message("u4", "user")})))
        .await
        .is_err());
    rig.mend();
    rig.restart();
    rig.wait("排队还在", || rig.queue("t")["paused"].is_string())
        .await;
    assert_eq!(queued(&rig), [json!("u2")]);
    rig.core.topics.withdraw(&topic("t"), third).await.unwrap();
    assert_eq!(
        rig.queue("t")["returned"][0]["message"]["content"]["text"],
        "你好\n你好"
    );
}

// ---- 二：重新回复 ----

/// 记下“已发出”后、请求出门之前断电：旧回复与其后的消息一个字节都没动，重启后等用户继续，不自己重发。
#[tokio::test(flavor = "multi_thread")]
async fn a_regenerate_killed_before_the_request_leaves_keeps_the_old_reply() {
    let mut rig = rig().await;
    rig.write("t", FOUR);
    let before = std::fs::read(rig.path("t")).unwrap();
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "removeFrom": "a1", "trigger": "reply" })))
        .await
        .unwrap();
    let ask = rig.asked("t").await;
    rig.core.topics.kill_at("send:recorded");
    let core = rig.core.clone();
    let answer = answer_to(&ask);
    tokio::spawn(async move { core.topics.materials(answer).await });
    rig.die().await;
    rig.wait("暂停", || rig.queue("t")["paused"].is_string())
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(std::fs::read(rig.path("t")).unwrap(), before);
    assert_eq!(rig.backend.requests.lock().len(), 0);
    // 用户继续：请求到了后端、后端开始答复，旧的才换掉。
    let feed = rig.feed();
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let again = rig.asked("t").await;
    assert_eq!(again["replaces"], json!(["a1", "u2", "a2"]));
    rig.answer(&again, Value::Null).await;
    send_all(&feed, &["新回答"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    let id = again["id"].as_str().unwrap();
    rig.until(id, Phase::Completed).await;
    assert_eq!(
        (rig.ids("t"), &rig.history("t")[1]["content"]),
        (vec!["u1".to_owned(), id.to_owned()], &json!("新回答"))
    );
}

/// 后端没有接下请求（连不上、报错）：旧回复留着，排队暂停并说明原因。
#[tokio::test(flavor = "multi_thread")]
async fn a_regenerate_the_backend_refuses_keeps_the_old_reply() {
    let rig = rig().await;
    rig.write("t", FOUR);
    let before = std::fs::read(rig.path("t")).unwrap();
    let mut window = Cursor::new(Scope::Topics(vec![topic("t")]));
    rig.frame(&mut window);
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "removeFrom": "a1", "trigger": "reply" })))
        .await
        .unwrap();
    // 没有准备响应：后端答 502。
    let id = rig.dispatch("t").await;
    rig.wait("暂停", || {
        rig.queue("t")["paused"]
            .as_str()
            .is_some_and(|reason| reason.contains("502"))
    })
    .await;
    assert_eq!(std::fs::read(rig.path("t")).unwrap(), before);
    assert_eq!(rig.core.topics.views().phase(&id), Some(Phase::Failed));
    assert!(rig.frame(&mut window).get("changes").is_none());
    // 这一次后端答复了：此刻才换掉。
    let feed = rig.feed();
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let id = rig.dispatch("t").await;
    rig.wait("换掉", || rig.ids("t") == ["u1"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", &id]);
}

// ---- 三：同时改排队与历史 ----

fn mixed() -> Value {
    json!({ "upsert": [
        { "id": "u2", "role": "user", "content": { "text": "改过的提问" } },
        { "id": "m0", "role": "assistant", "content": "改过的旧回复" },
    ] })
}

async fn before_a_mixed_edit(rig: &Rig) -> Upstream {
    rig.write(
        "t",
        r#"[{"id":"m0","role":"assistant","content":"旧回复"}]"#,
    );
    let feed = rig.feed();
    rig.send("t", "u1").await;
    rig.dispatch("t").await;
    rig.send("t", "u2").await;
    feed
}

/// 排队那一半记下了、历史那一半还没写就断电：重启后两半都是原样。
#[tokio::test(flavor = "multi_thread")]
async fn a_mixed_edit_killed_halfway_is_rolled_back() {
    let mut rig = rig().await;
    let _feed = before_a_mixed_edit(&rig).await;
    rig.core.topics.kill_at("edit:queued");
    let (core, edit) = (
        rig.core.clone(),
        json!({ "topic": topic("t"), "upsert": mixed()["upsert"] }),
    );
    tokio::spawn(async move {
        core.topics
            .edit(serde_json::from_value(edit).unwrap())
            .await
    });
    rig.die().await;
    rig.wait("接管", || {
        rig.queue("t")["paused"].is_string()
            && rig
                .record("t")
                .is_some_and(|record| record.intent.is_none())
    })
    .await;
    let held = rig.held("t").await;
    assert_eq!(
        (held.len(), &held[0].1["content"]["text"]),
        (1, &json!("你好"))
    );
    assert_eq!(rig.history("t")[0]["content"], "旧回复");
}

/// 历史那一半写完了、还没来得及记下“做完”就断电：重启后两半都是新的。
#[tokio::test(flavor = "multi_thread")]
async fn a_mixed_edit_killed_after_both_halves_stays_done() {
    let mut rig = rig().await;
    let _feed = before_a_mixed_edit(&rig).await;
    rig.core.topics.kill_at("edit:history");
    let (core, edit) = (
        rig.core.clone(),
        json!({ "topic": topic("t"), "upsert": mixed()["upsert"] }),
    );
    tokio::spawn(async move {
        core.topics
            .edit(serde_json::from_value(edit).unwrap())
            .await
    });
    rig.die().await;
    rig.wait("接管", || {
        rig.queue("t")["paused"].is_string()
            && rig
                .record("t")
                .is_some_and(|record| record.intent.is_none())
    })
    .await;
    assert_eq!(rig.held("t").await[0].1["content"]["text"], "改过的提问");
    assert_eq!(rig.history("t")[0]["content"], "改过的旧回复");
}

/// 排队那一半记不下：改动报错，两半都没动。
#[tokio::test(flavor = "multi_thread")]
async fn a_mixed_edit_that_cannot_be_recorded_changes_nothing() {
    let rig = rig().await;
    let _feed = before_a_mixed_edit(&rig).await;
    rig.break_saves();
    assert!(rig.edit("t", mixed()).await.is_err());
    rig.mend();
    assert_eq!(rig.held("t").await[0].1["content"]["text"], "你好");
    assert_eq!(rig.history("t")[0]["content"], "旧回复");
    rig.edit("t", mixed()).await.unwrap();
    assert_eq!(rig.held("t").await[0].1["content"]["text"], "改过的提问");
    assert_eq!(rig.history("t")[0]["content"], "改过的旧回复");
    assert!(rig.record("t").unwrap().intent.is_none());
}

// ---- 四：记录文件 ----

async fn task(rig: &Rig, key: &str, id: &str) -> ServiceResult<Submitted> {
    let fields = json!({ "message": message(id, "assistant"), "receipt": { "key": key, "fingerprint": "f" } });
    rig.core.topics.submit(rig.submit_as("t", fields)).await
}

/// 记录文件一时读不了（被别的程序占着）：命令报错、文件原样；不当成“没有记录”另起一份盖掉它。
#[tokio::test(flavor = "multi_thread")]
async fn a_record_that_cannot_be_read_is_not_taken_for_an_empty_one() {
    let rig = rig().await;
    rig.write("t", "[]");
    task(&rig, "k1", "task").await.unwrap();
    rig.wait("入场", || rig.ids("t") == ["task"]).await;
    // 所有者空闲退出后，记录只剩回执，下一条命令要从文件读回。
    let file = rig.core.topics.store().path(&topic("t"));
    rig.wait("所有者退出", || {
        rig.record("t").is_some_and(|record| record.is_empty())
    })
    .await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    let before = std::fs::read(&file).unwrap();
    rig.core.topics.store().faults.unreadable.store(1, SeqCst);
    assert!(
        matches!(
            task(&rig, "k1", "task-again").await,
            Err(ServiceError::Internal(_))
        ),
        "读不了就报错"
    );
    assert_eq!(std::fs::read(&file).unwrap(), before);
    // 读得了之后，认得出这是同一次提交：不多写一条。
    let again = task(&rig, "k1", "task-again").await.unwrap();
    assert_eq!(
        (again.replayed, again.message_id.as_deref()),
        (true, Some("task"))
    );
    assert_eq!(rig.ids("t"), ["task"]);
}

/// 启动时读不了的记录留在原处，稍后再读；内容坏了的换名留底。
#[tokio::test(flavor = "multi_thread")]
async fn records_unreadable_at_startup_are_kept_and_tried_again() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["写到一半"]).await;
    rig.wait("恢复记录", || {
        rig.record("t")
            .is_some_and(|record| record.reply.is_some_and(|reply| reply.message.is_some()))
    })
    .await;
    let dir = rig.dir.path().join("databases/chat_core");
    std::fs::write(dir.join("broken.json"), "{ 半截").unwrap();
    // 重启；头一次读这份记录时它正被占着。
    rig.core.topics.kill();
    rig.closing = CancellationToken::new();
    std::mem::forget(std::mem::replace(
        &mut rig.core,
        open_core(rig.dir.path(), &rig.closing),
    ));
    rig.core.topics.store().faults.unreadable.store(1, SeqCst);
    rig.core.recover();
    let file = rig.core.topics.store().path(&topic("t"));
    assert!(file.exists(), "读不了的记录留在原处");
    rig.wait("稍后读到并补存", || rig.ids("t") == ["u1", &id])
        .await;
    assert!(rig.history("t")[1]["content"]
        .as_str()
        .unwrap()
        .starts_with("写到一半"));
    rig.wait("坏的换名留底", || !dir.join("broken.json").exists())
        .await;
    assert_eq!(
        std::fs::read_to_string(dir.join("broken.unreadable")).unwrap(),
        "{ 半截"
    );
}

/// 只有文件确实不存在才是“没有记录”。
#[test]
fn only_a_missing_file_means_there_is_no_record() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::new(dir.path().to_owned());
    assert!(store.load(&topic("t")).unwrap().is_none());
    // 读不了（这里拿一个同名目录充当被占住的文件）：报错，留在原处。
    let path = store.path(&topic("t"));
    std::fs::create_dir_all(&path).unwrap();
    assert!(store.load(&topic("t")).is_err());
    let (records, blocked) = store.load_all();
    assert_eq!((records.len(), blocked, path.is_dir()), (0, 1, true));
    std::fs::remove_dir(&path).unwrap();
    // 读到了但不是一份记录：换名留底之后才当作没有，不在原名上被下一次写入盖掉。
    std::fs::write(&path, "{ 半截").unwrap();
    assert!(store.load(&topic("t")).unwrap().is_none());
    assert_eq!(
        std::fs::read_to_string(path.with_extension("unreadable")).unwrap(),
        "{ 半截"
    );
    assert!(!path.exists());
}

/// 排队项与回执一起写：其间断电，重启后同一个回执键不会再排一次。
#[tokio::test(flavor = "multi_thread")]
async fn an_entry_and_its_receipt_are_written_together() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    let _feed = rig.feed();
    rig.send("t", "u1").await;
    rig.dispatch("t").await;
    // 写不进去：不算接受，回执也不留。
    rig.break_saves();
    assert!(task(&rig, "k1", "task").await.is_err());
    rig.mend();
    assert!(rig.record("t").unwrap().receipts.is_empty());
    assert_eq!(rig.queue("t")["queue"], json!([]));
    rig.core.topics.kill_at("submit:queued");
    let core = rig.core.clone();
    let fields = json!({ "message": message("task", "assistant"), "receipt": { "key": "k1", "fingerprint": "f" } });
    let submit = rig.submit_as("t", fields);
    let submitted = tokio::spawn(async move { core.topics.submit(submit).await });
    rig.wait("提交落盘或断电", || {
        rig.core.topics.killed() || submitted.is_finished()
    })
    .await;
    rig.restart();
    rig.wait("排队暂停", || rig.queue("t")["paused"].is_string())
        .await;
    // 调用方没等到答复，换了消息标识重发。
    let again = task(&rig, "k1", "task-again").await.unwrap();
    assert_eq!(
        (again.replayed, again.message_id.as_deref()),
        (true, Some("task"))
    );
    assert_eq!(rig.queue("t")["queue"].as_array().unwrap().len(), 1);
}

// ---- 五：流怎样才算结束 ----

/// 没有结束标记就断开的流不是一条完整的回复：标为中断，已收到的留着。
#[tokio::test(flavor = "multi_thread")]
async fn a_stream_that_just_stops_is_an_interrupted_reply() {
    let rig = rig().await;
    rig.write("t", "[]");
    for (n, tail) in [
        None,
        Some(&b"data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"\xe5\x8d\x8a"[..]),
    ]
    .into_iter()
    .enumerate()
    {
        let feed = rig.feed();
        rig.send("t", &format!("u{n}")).await;
        let id = rig.dispatch("t").await;
        send_all(&feed, &["写了一些"]).await;
        if let Some(tail) = tail {
            feed.send(Ok(tail.to_vec())).await.unwrap();
        }
        drop(feed);
        rig.until(&id, Phase::Failed).await;
        let saved = rig
            .history("t")
            .into_iter()
            .find(|message| message["id"] == id.as_str())
            .unwrap();
        assert_eq!(saved["finishReason"], "failed");
        assert!(
            saved["content"]
                .as_str()
                .unwrap()
                .starts_with("写了一些\n\n> [!WARNING]"),
            "{}",
            saved["content"]
        );
    }
    // 最后一帧带着结束原因的算说完了，哪怕没有 [DONE]。
    let feed = rig.feed();
    rig.send("t", "u9").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["说完了"]).await;
    feed.send(Ok(format!(
        "data: {}\n\n",
        json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] })
    )
    .into_bytes()))
        .await
        .unwrap();
    drop(feed);
    rig.until(&id, Phase::Completed).await;
}

/// 已要求在工具返回处让出之后，后端在流里报的错仍然是错。
#[tokio::test(flavor = "multi_thread")]
async fn an_error_reported_after_asking_for_a_handoff_is_still_an_error() {
    let rig = rig().await;
    rig.write("t", "[]");
    let first = rig.feed();
    rig.send("t", "u1").await;
    let one = rig.dispatch("t").await;
    rig.send("t", "u2").await;
    send_all(&first, &["查一下", RECEIPT]).await;
    rig.wait("让出通知", || !rig.backend.interrupts.lock().is_empty())
        .await;
    first
        .send(Ok(format!(
            "data: {}\n\n",
            json!({ "error": "STREAM_READ_ERROR", "message": "上游断了" })
        )
        .into_bytes()))
        .await
        .unwrap();
    rig.until(&one, Phase::Failed).await;
    assert_eq!(rig.history("t")[1]["finishReason"], "failed");
    assert!(rig.history("t")[1]["content"]
        .as_str()
        .unwrap()
        .starts_with("查一下"));
    rig.wait("排队暂停", || rig.queue("t")["paused"].is_string())
        .await;
    assert_eq!(rig.queue("t")["queue"][0]["messageId"], "u2");
}

// ---- 七：群成员 ----

/// JEV 裁决点的人不是这个群的成员：不请他说。
#[tokio::test(flavor = "multi_thread")]
async fn a_jev_plan_cannot_name_someone_outside_the_group() {
    let rig = rig().await;
    rig.group("jev", json!({ "jev": { "maxAutonomousRounds": 3 } }));
    rig.core.topics.set_chance(|| 0.5);
    rig.gwrite("t", "[]");
    rig.say("t", "u1", "大家好").await;
    let plan = rig.asked("t").await;
    rig.decide(
        &plan,
        json!({ "speakers": ["solo", "../a1", "a2"], "stop": null }),
    )
    .await
    .unwrap();
    rig.turn("t", "a2", "二").await;
    // 轮到之前被移出群的成员也不再说。
    let plan = rig.asked("t").await;
    assert_eq!(
        (&plan["kind"], &plan["spoken"]),
        (&json!("plan"), &json!({ "a2": 1 }))
    );
    rig.decide(&plan, json!({ "speakers": ["a3", "a1"], "stop": null }))
        .await
        .unwrap();
    let pending = rig.asked("t").await;
    assert_eq!(pending["speaker"], "a3");
    let config = json!({ "mode": "jev", "members": ["a2", "a3"], "modeSettings": { "jev": { "maxAutonomousRounds": 3 } }, "topics": [{ "id": "t" }] });
    rig.put("AgentGroups/g1/config.json", &config);
    let feed = rig.feed();
    let id = rig.speak(&pending).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let next = rig.next("t", &id).await;
    assert_eq!(next["kind"], "plan", "a1 已不在群里：直接到下一次裁决");
    assert_eq!(rig.authors("t"), ["a2", "a3"]);
}

// ---- 八：停止指明是哪一条回复 ----

/// 迟到的停止带着它要停的那条回复：那条已经结束时什么都不做，不会停掉下一条。
#[tokio::test(flavor = "multi_thread")]
async fn a_late_stop_does_not_reach_the_next_reply() {
    let rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "u1").await;
    let one = rig.dispatch("t").await;
    rig.send("t", "u2").await;
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let two = rig.dispatch("t").await;
    send_all(&second, &["第二条"]).await;
    rig.until(&two, Phase::Streaming).await;
    rig.send("t", "u3").await;
    let stale = rig
        .core
        .topics
        .stop_reply(&topic("t"), StopScope::All, QUICK, Some(one.clone()), None)
        .await
        .unwrap();
    assert!(stale, "那条回复已经结束");
    assert_eq!(
        (
            rig.core.topics.views().phase(&two),
            rig.queue("t")["queue"][0]["messageId"].clone()
        ),
        (Some(Phase::Streaming), json!("u3"))
    );
    assert_eq!(rig.backend.interrupts.lock().len(), 0);
    let stale = rig
        .core
        .topics
        .stop_reply(&topic("t"), StopScope::All, None, Some(two.clone()), None)
        .await
        .unwrap();
    assert!(!stale);
    rig.until(&two, Phase::Cancelled).await;
    assert_eq!(rig.queue("t")["returned"][0]["messageId"], "u3");
    // 话题空闲时带着旧标识来的停止同样不动排队。
    assert!(rig
        .core
        .topics
        .stop_reply(&topic("t"), StopScope::All, None, Some(two), None)
        .await
        .unwrap());
    assert_eq!(rig.queue("t")["returned"][0]["messageId"], "u3");
}

// ---- 二（续）、五（续）、六 ----

/// 后端已经开始答复、旧消息已换掉，记录还没来得及更新就断电：重启后不再删什么、不自己重发，等用户继续。
#[tokio::test(flavor = "multi_thread")]
async fn a_regenerate_killed_right_after_the_backend_answered_is_not_sent_again() {
    let mut rig = rig().await;
    rig.write("t", FOUR);
    let _feed = rig.feed();
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "removeFrom": "a1", "trigger": "reply" })))
        .await
        .unwrap();
    let ask = rig.asked("t").await;
    rig.core.topics.kill_at("send:arrived");
    let (core, answer) = (rig.core.clone(), answer_to(&ask));
    tokio::spawn(async move { core.topics.materials(answer).await });
    rig.die().await;
    rig.wait("暂停", || rig.queue("t")["paused"].is_string())
        .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        (rig.ids("t"), rig.backend.requests.lock().len()),
        (vec!["u1".to_owned()], 1)
    );
    let feed = rig.feed();
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let id = rig.dispatch("t").await;
    send_all(&feed, &["新回答"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", &id]);
}

/// 请求发出后、后端答复前按停止：没有换掉任何消息，也不添一条“已中止”。
#[tokio::test(flavor = "multi_thread")]
async fn stopping_a_regenerate_before_the_backend_answers_keeps_the_old_reply() {
    let rig = rig().await;
    rig.write("t", FOUR);
    let before = std::fs::read(rig.path("t")).unwrap();
    // 后端收下请求但迟迟不给响应头。
    let (hold, held) = mpsc::channel::<()>(1);
    let held = Arc::new(tokio::sync::Mutex::new(held));
    let slow = Router::new().route(
        "/v1/chat/completions",
        post(move || {
            let held = held.clone();
            async move {
                held.lock().await.recv().await;
                "data: [DONE]\n\n"
            }
        }),
    );
    let base = serve(slow.route("/v1/interrupt", post(|| async {}))).await;
    rig.put(
        "settings.json",
        &json!({ "vcpServerUrl": base, "vcpApiKey": "secret" }),
    );
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "removeFrom": "a1", "trigger": "reply" })))
        .await
        .unwrap();
    let ask = rig.asked("t").await;
    rig.materials(&ask, json!({ "materials": [{ "expanded": EXPANDED }] }))
        .await
        .unwrap();
    let id = ask["id"].as_str().unwrap();
    rig.wait("已发出", || {
        rig.record("t")
            .is_some_and(|record| record.reply.is_some_and(|reply| reply.sent))
    })
    .await;
    assert_eq!(
        std::fs::read(rig.path("t")).unwrap(),
        before,
        "后端还没答复，旧消息还在"
    );
    rig.core.topics.stop(&topic("t"), None).await.unwrap();
    assert_eq!(rig.core.topics.views().phase(id), Some(Phase::Cancelled));
    rig.wait("记录清空", || rig.records() == 0).await;
    assert_eq!(std::fs::read(rig.path("t")).unwrap(), before);
    drop(hold);
}

/// 保活能让等工具的连接一直等下去，但从上一次收到内容算起总共不超过 12 小时。
#[tokio::test(start_paused = true)]
async fn keepalives_do_not_extend_the_tool_wait_forever() {
    use crate::core::topic::quiet_until;
    let hours = |n: u64| Duration::from_secs(n * 3600);
    let start = tokio::time::Instant::now();
    // 不在等工具：静默 500 秒为限。
    assert_eq!(
        quiet_until(start, start, false),
        start + Duration::from_secs(500)
    );
    // 等工具、没有保活：12 小时。
    assert_eq!(quiet_until(start, start, true), start + hours(12));
    // 等工具、保活一直在来：仍是从上一次有内容算起的 12 小时，不随保活后移。
    for heard in [hours(1), hours(11), hours(12) - Duration::from_secs(1)] {
        assert_eq!(quiet_until(start + heard, start, true), start + hours(12));
    }
    // 不在等工具时保活也只能撑到这个总限。
    assert_eq!(
        quiet_until(start + hours(12) - Duration::from_secs(5), start, false),
        start + hours(12)
    );
}

/// 核心自己定时清理视图，不靠订阅者来取帧。
#[tokio::test(start_paused = true)]
async fn views_are_swept_on_a_timer() {
    let (dir, closing) = (tempfile::tempdir().unwrap(), CancellationToken::new());
    let core = open_core(dir.path(), &closing);
    let views = core.topics.views();
    views.open("r1", &topic("t"), None, Default::default());
    views.finish(
        "r1",
        &topic("t"),
        vec![crate::core::view::removal(&["m1".into()])],
        None,
        Phase::Completed,
        None,
    );
    assert_eq!(views.held(), (1, 1));
    tokio::time::sleep(Duration::from_secs(90)).await;
    assert_eq!(views.held(), (0, 0));
}
