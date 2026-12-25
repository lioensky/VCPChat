//! 整条事务：真实 HTTP、真实文件，后端由进程内的假服务代替。

use std::{path::PathBuf, sync::Arc, time::Duration};

use axum::{body::Body, extract::State, http::StatusCode, response::IntoResponse, routing::post, Router};
use futures::StreamExt;
use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::{net::TcpListener, sync::mpsc};
use tokio_util::sync::CancellationToken;

use super::{
    command_routes,
    store::Store,
    topic::{Prepared, Submit},
    view::{Cursor, Phase, Scope},
    view_routes, ChatCore,
};
use crate::{
    config::{Cli, ServiceConfig},
    domain::{OwnerType, TopicKey},
    error::{ServiceError, ServiceResult},
    ingest::{sha256_hex, Reconciler},
    storage::Database,
};
use clap::Parser;

type Feed = mpsc::Receiver<Result<Vec<u8>, std::io::Error>>;

#[derive(Clone, Default)]
struct Backend {
    feeds: Arc<Mutex<Vec<Feed>>>,
    requests: Arc<Mutex<Vec<Value>>>,
    interrupts: Arc<Mutex<Vec<Value>>>,
}

struct Rig {
    core: ChatCore,
    backend: Backend,
    base: String,
    dir: tempfile::TempDir,
    closing: CancellationToken,
}

async fn serve(router: Router) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, router).await });
    format!("http://{address}")
}

fn open_core(dir: &std::path::Path, closing: &CancellationToken) -> ChatCore {
    let cli = Cli::parse_from(["cds", "--app-data", dir.to_str().unwrap()]);
    let config = Arc::new(ServiceConfig::from_cli(cli).unwrap());
    std::fs::create_dir_all(&config.user_data_dir).unwrap();
    let database = Database::open(&config.database_path).unwrap();
    ChatCore::new(Reconciler::new(config, database), None, Arc::default(), "view".into(), closing.clone()).unwrap()
}

async fn rig() -> Rig {
    let backend = Backend::default();
    let router = Router::new()
        .route(
            "/chat",
            post(|State(b): State<Backend>, body: String| async move {
                b.requests.lock().push(serde_json::from_str(&body).unwrap());
                let feed = b.feeds.lock().pop();
                match feed {
                    Some(feed) => {
                        let stream = futures::stream::unfold(feed, |mut feed| async { feed.recv().await.map(|bytes| (bytes, feed)) });
                        Body::from_stream(stream).into_response()
                    }
                    None => (StatusCode::BAD_GATEWAY, r#"{"error":{"message":"上游不可用"}}"#).into_response(),
                }
            }),
        )
        .route(
            "/interrupt",
            post(|State(b): State<Backend>, body: String| async move {
                b.interrupts.lock().push(serde_json::from_str(&body).unwrap());
            }),
        )
        .with_state(backend.clone());
    let (dir, closing) = (tempfile::tempdir().unwrap(), CancellationToken::new());
    let core = open_core(dir.path(), &closing);
    Rig { core, backend, base: serve(router).await, dir, closing }
}

fn topic(id: &str) -> TopicKey {
    TopicKey { owner_type: OwnerType::Agent, owner_id: "a1".into(), topic_id: id.into() }
}

fn text(value: &str) -> Vec<u8> {
    format!("data: {}\n\n", json!({"choices":[{"index":0,"delta":{"content":value}}]})).into_bytes()
}

fn message(id: &str, role: &str) -> Value {
    // 用户消息用窗口的写法：正文在 text 字段里。
    if role == "user" {
        return json!({ "id": id, "role": role, "content": { "text": "你好" } });
    }
    json!({ "id": id, "role": role, "content": "你好" })
}

const DONE: &[u8] = b"data: [DONE]\n\n";
const RECEIPT: &str = "\n[[VCP调用结果信息汇总:\nok\nVCP调用结果结束]]\n";

type Upstream = mpsc::Sender<Result<Vec<u8>, std::io::Error>>;

impl Rig {
    /// 下一次请求的响应。先排的先用。
    fn feed(&self) -> Upstream {
        let (send, receive) = mpsc::channel(4096);
        self.backend.feeds.lock().insert(0, receive);
        send
    }

    fn submit_as(&self, topic_id: &str, fields: Value) -> Submit {
        let mut value = json!({ "topic": topic(topic_id) });
        value.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    async fn send(&self, topic_id: &str, id: &str) -> String {
        self.core.topics.submit(self.submit_as(topic_id, json!({ "message": message(id, "user") }))).await.unwrap()
    }

    /// 等核心来要请求体，返回那次请求。
    async fn asked(&self, topic_id: &str) -> Value {
        let mut found = Value::Null;
        self.wait("prepare", || {
            let frame = self.frame(&mut Cursor::new(Scope::Host));
            let all = frame["prepare"].as_array().cloned().unwrap_or_default();
            found = all.into_iter().find(|prepare| prepare["topic"]["topicId"] == topic_id).unwrap_or_default();
            !found.is_null()
        })
        .await;
        found
    }

    async fn answer(&self, prepare: &Value, budget: Value) {
        self.answer_as(prepare, budget, true).await;
    }

    async fn edit(&self, topic_id: &str, fields: Value) -> ServiceResult<String> {
        let mut value = json!({ "topic": topic(topic_id) });
        value.as_object_mut().unwrap().extend(fields.as_object().unwrap().clone());
        self.core.topics.edit(serde_json::from_value(value).unwrap()).await
    }

    fn revision(&self, topic_id: &str) -> String {
        sha256_hex(&std::fs::read(self.path(topic_id)).unwrap())
    }

    async fn answer_as(&self, prepare: &Value, budget: Value, stream: bool) {
        let id = prepare["id"].as_str().unwrap();
        let prepared: Prepared = serde_json::from_value(json!({
            "topic": prepare["topic"],
            "id": id,
            "request": {
                "name": "砚", "prefixEstimate": 7, "budget": budget,
                "transport": { "url": format!("{}/chat", self.base), "interruptUrl": format!("{}/interrupt", self.base), "apiKey": "secret" },
                "body": { "messages": [], "stream": stream, "requestId": id },
            },
        }))
        .unwrap();
        self.core.topics.prepared(prepared).await.unwrap();
    }

    /// 答复请求体，返回回复标识。
    async fn dispatch(&self, topic_id: &str) -> String {
        let prepare = self.asked(topic_id).await;
        self.answer(&prepare, Value::Null).await;
        prepare["id"].as_str().unwrap().to_owned()
    }

    async fn asked_within(&self, topic_id: &str, tries: usize) -> Option<Value> {
        for _ in 0..tries {
            let frame = self.frame(&mut Cursor::new(Scope::Host));
            let all = frame["prepare"].as_array().cloned().unwrap_or_default();
            if let Some(found) = all.into_iter().find(|prepare| prepare["topic"]["topicId"] == topic_id) {
                return Some(found);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        None
    }

    fn path(&self, topic_id: &str) -> PathBuf {
        self.dir.path().join("UserData/a1/topics").join(topic_id).join("history.json")
    }

    fn write(&self, topic_id: &str, content: &str) {
        std::fs::create_dir_all(self.path(topic_id).parent().unwrap()).unwrap();
        std::fs::write(self.path(topic_id), content).unwrap();
    }

    fn history(&self, topic_id: &str) -> Vec<Value> {
        serde_json::from_slice(&std::fs::read(self.path(topic_id)).unwrap()).unwrap()
    }

    fn ids(&self, topic_id: &str) -> Vec<String> {
        self.history(topic_id).iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect()
    }

    fn records(&self) -> usize {
        Store::new(self.dir.path().join("databases/chat_core")).load_all().len()
    }

    fn queue(&self, topic_id: &str) -> Value {
        self.frame(&mut Cursor::new(Scope::Topics(vec![topic(topic_id)])))["queues"][0].clone()
    }

    async fn wait(&self, what: &str, mut ready: impl FnMut() -> bool) {
        for _ in 0..1500 {
            if ready() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("等不到 {what}");
    }

    async fn until(&self, id: &str, wanted: Phase) {
        self.wait(&format!("{id} {wanted:?}"), || self.core.topics.views().phase(id) == Some(wanted)).await;
    }

    fn frame(&self, cursor: &mut Cursor) -> Value {
        self.core.topics.views().frame(cursor).map_or(Value::Null, |frame| serde_json::from_str(&frame).unwrap())
    }

    /// 相当于进程突然消失后重新启动：旧核心不再动，新核心打开同一目录。
    fn restart(&mut self) {
        self.closing = CancellationToken::new();
        std::mem::forget(std::mem::replace(&mut self.core, open_core(self.dir.path(), &self.closing)));
        self.core.recover();
    }
}

async fn send_all(feed: &Upstream, parts: &[&str]) {
    for part in parts {
        feed.send(Ok(text(part))).await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_finishes_and_is_saved_with_no_window_watching() {
    let rig = rig().await;
    // 旧消息的数字写法、键顺序与空白都不能变。
    let old = r#"{ "z": 1.0, "id": "m0",   "a": 1e2 }"#;
    rig.write("t", &format!("[{old}]"));
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["你", "好"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let history = rig.history("t");
    assert_eq!(rig.ids("t"), ["m0", "u1", &id]);
    assert_eq!((&history[2]["content"], &history[2]["finishReason"], &history[2]["name"]), (&json!("你好"), &json!("completed"), &json!("砚")));
    assert!(std::fs::read_to_string(rig.path("t")).unwrap().contains(old));
    assert_eq!(rig.backend.requests.lock()[0]["requestId"], id.as_str());
    rig.wait("记录清空", || rig.records() == 0).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn slow_and_late_windows_miss_nothing_and_repeat_nothing() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    let mut early = Cursor::new(Scope::Topics(vec![topic("t")]));
    let mut other = Cursor::new(Scope::Topics(vec![topic("elsewhere")]));
    assert_eq!(rig.frame(&mut early)["reset"], true);
    rig.frame(&mut other);
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    fn collect(frame: &Value) -> String {
        let turns = frame["turns"].as_array().into_iter().flatten();
        turns.flat_map(|turn| turn["append"].as_array().into_iter().flatten()).map(|item| item["text"].as_str().unwrap()).collect()
    }
    let (mut seen, mut expected, mut frames) = (String::new(), String::new(), 0);
    for n in 0..300 {
        expected.push_str(&format!("{n}😀"));
        feed.send(Ok(text(&format!("{n}😀")))).await.unwrap();
        if n % 100 == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
            seen.push_str(&collect(&rig.frame(&mut early)));
            frames += 1;
        }
    }
    let mut late = Cursor::new(Scope::Topics(vec![topic("t")]));
    let mut late_seen = collect(&rig.frame(&mut late));
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let last = rig.frame(&mut early);
    seen.push_str(&collect(&last));
    late_seen.push_str(&collect(&rig.frame(&mut late)));
    assert_eq!((seen.as_str(), late_seen.as_str()), (expected.as_str(), expected.as_str()));
    assert!(frames <= 3);
    assert_eq!(last["changes"].as_array().unwrap().last().unwrap()["upsert"]["content"], expected);
    assert!(rig.frame(&mut early).is_null());
    assert!(rig.frame(&mut other).get("turns").is_none(), "没有看这个话题的窗口不收正文");
    // 结束后才打开的窗口直接读历史。
    let after = rig.frame(&mut Cursor::new(Scope::Topics(vec![topic("t")])));
    assert!(after.get("turns").is_none() && after.get("changes").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_keeps_what_arrived_and_hands_waiting_messages_back() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["一半"]).await;
    rig.until(&id, Phase::Streaming).await;
    let waiting = rig.send("t", "u2").await;
    rig.core.topics.submit(rig.submit_as("t", json!({ "message": message("letter", "assistant"), "trigger": "reply" }))).await.unwrap();
    rig.core.topics.stop(&topic("t"), false).await.unwrap();
    rig.until(&id, Phase::Cancelled).await;
    rig.wait("来信入场", || rig.ids("t") == ["u1", &id, "letter"]).await;
    assert_eq!((&rig.history("t")[1]["content"], &rig.history("t")[1]["finishReason"]), (&json!("一半"), &json!("cancelled")));
    assert_eq!((&rig.queue("t")["returned"][0]["message"]["id"], &rig.queue("t")["returned"][0]["messageId"]), (&json!("u2"), &json!("u2")));
    rig.core.topics.confirm_returned(&topic("t"), vec![waiting]).await.unwrap();
    rig.wait("记录清空", || rig.records() == 0).await;
    rig.closing.cancel();
    rig.core.finish().await;
    assert_eq!(rig.backend.interrupts.lock()[0]["requestId"], id.as_str());
    assert_eq!(rig.backend.requests.lock().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_wait_their_turn_and_a_failure_pauses_them() {
    let rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "u1").await;
    let one = rig.dispatch("t").await;
    rig.send("t", "u2").await;
    let again = rig.send("t", "u2").await;
    rig.send("t", "u3").await;
    assert_eq!(rig.queue("t")["queue"].as_array().unwrap().len(), 2, "重复提交只算一次");
    assert_eq!(rig.ids("t"), ["u1"], "排队的消息还没入场");
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let two = rig.dispatch("t").await;
    assert_eq!(rig.ids("t"), ["u1", &one, "u2"]);
    assert!(rig.core.topics.withdraw(&topic("t"), again).await.is_err(), "已入场的不能撤回");
    send_all(&second, &["开头"]).await;
    rig.until(&two, Phase::Streaming).await;
    second.send(Err(std::io::Error::other("reset"))).await.unwrap();
    rig.until(&two, Phase::Failed).await;
    assert!(rig.history("t")[3]["content"].as_str().unwrap().starts_with("开头\n\n> [!WARNING]"));
    rig.wait("暂停", || rig.queue("t")["paused"].is_string()).await;
    assert_eq!(rig.ids("t").len(), 4, "失败后不自动推进");
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let three = rig.dispatch("t").await;
    rig.until(&three, Phase::Failed).await;
    assert_eq!(rig.history("t")[5]["content"], "[系统错误] HTTP 502：上游不可用");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_waiting_message_takes_over_at_the_tool_boundary() {
    let rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "u1").await;
    let one = rig.dispatch("t").await;
    rig.send("t", "u2").await;
    send_all(&first, &["查一下", RECEIPT]).await;
    rig.wait("让出通知", || !rig.backend.interrupts.lock().is_empty()).await;
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let two = rig.dispatch("t").await;
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&two, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", &one, "u2", &two]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_full_context_is_compressed_and_the_task_goes_on() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let prepare = rig.asked("t").await;
    assert_eq!(prepare["answers"], "u1");
    rig.answer(&prepare, json!({ "base": 90, "limit": 100 })).await;
    send_all(&feed, &["很长的内容很长的内容很长的内容", RECEIPT]).await;
    drop(feed);
    let next = rig.asked("t").await;
    assert_eq!((&next["continuation"], &next["compress"]), (&json!(true), &json!(true)));
    assert_eq!(rig.history("t")[1]["finishReason"], "completed");
}

#[tokio::test(flavor = "multi_thread")]
async fn other_topics_are_not_blocked_and_type_or_case_is_not_another_topic() {
    let rig = rig().await;
    rig.write("t", "[]");
    rig.write("t2", "[]");
    rig.send("t", "u1").await;
    rig.asked("t").await;
    rig.send("t2", "u3").await;
    rig.asked("t2").await;
    let mut same = topic(if cfg!(windows) { "T" } else { "t" });
    same.owner_type = OwnerType::Group;
    let mut submit = rig.submit_as("t", json!({ "message": message("u2", "user"), "immediate": true }));
    submit.topic = same;
    assert!(rig.core.topics.submit(submit).await.is_err());
    assert_eq!(rig.ids("t"), ["u1"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn letters_are_answered_together_and_not_forever() {
    let rig = rig().await;
    rig.write("t", "[]");
    let letter = |id: &str| rig.submit_as("t", json!({ "message": message(id, "assistant"), "trigger": "reply" }));
    rig.core.topics.submit(letter("a0")).await.unwrap();
    for round in 0..8 {
        let feed = rig.feed();
        let id = rig.dispatch("t").await;
        // 回复期间来的两封信合在下一轮里。
        for part in ["a", "b"] {
            rig.core.topics.submit(letter(&format!("{part}{}", round + 1))).await.unwrap();
        }
        feed.send(Ok(DONE.to_vec())).await.unwrap();
        rig.until(&id, Phase::Completed).await;
    }
    rig.wait("最后两封入场", || rig.ids("t").ends_with(&["a8".into(), "b8".into()])).await;
    rig.wait("记录清空", || rig.records() == 0).await;
    assert_eq!(rig.backend.requests.lock().len(), 8, "没有用户参与时最多连续 8 轮");
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_written_by_others_meanwhile_survive() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    let mut history = rig.history("t");
    history.push(message("plugin", "system"));
    rig.write("t", &serde_json::to_string(&history).unwrap());
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", &id, "plugin"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_reply_replaces_the_old_one_and_what_follows() {
    let rig = rig().await;
    rig.write("t", r#"[{"id":"u1"},{"id":"old"},{"id":"later"}]"#);
    let feed = rig.feed();
    rig.core.topics.submit(rig.submit_as("t", json!({ "removeFrom": "old", "trigger": "reply" }))).await.unwrap();
    let id = rig.dispatch("t").await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", &id]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unsaved_reply_is_saved_before_the_next_message_enters() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    let good = std::fs::read_to_string(rig.path("t")).unwrap();
    rig.write("t", "损坏");
    send_all(&feed, &["重要"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Unsaved).await;
    assert_eq!(std::fs::read_to_string(rig.path("t")).unwrap(), "损坏", "不覆盖读不懂的文件");
    rig.send("t", "u2").await;
    rig.write("t", &good);
    rig.until(&id, Phase::Completed).await;
    rig.wait("下一条入场", || rig.ids("t") == ["u1", &id, "u2"]).await;
    assert_eq!(rig.history("t")[1]["content"], "重要");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crash_keeps_the_reply_and_the_queue_but_sends_nothing_again() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["写到一半"]).await;
    rig.send("t", "u2").await;
    let dir = rig.dir.path().join("databases/chat_core");
    rig.wait("恢复记录", || Store::new(dir.clone()).load_all().iter().any(|r| r.reply.as_ref().is_some_and(|r| r.message.is_some()))).await;
    rig.restart();
    rig.wait("补存", || rig.ids("t") == ["u1", &id]).await;
    assert!(rig.history("t")[1]["content"].as_str().unwrap().starts_with("写到一半"));
    rig.wait("排队暂停", || rig.queue("t")["paused"].is_string()).await;
    assert_eq!((&rig.queue("t")["queue"][0]["messageId"], &rig.queue("t")["queue"][0]["preview"]), (&json!("u2"), &json!("你好")));
    assert!(rig.queue("t")["queue"][0].get("message").is_none(), "排队只给开头");
    assert_eq!(rig.backend.requests.lock().len(), 1);
    rig.core.topics.resume(&topic("t")).await.unwrap();
    assert_eq!(rig.asked("t").await["answers"], "u2");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_that_never_left_can_be_made_again() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    rig.send("t", "u1").await;
    let first = rig.asked("t").await;
    rig.restart();
    rig.wait("暂停", || rig.queue("t")["paused"].is_string()).await;
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let second = rig.asked("t").await;
    assert_eq!((&second["answers"], second["id"] == first["id"]), (&json!("u1"), false));
    let refused = json!({ "topic": second["topic"], "id": second["id"], "error": "找不到模型" });
    rig.core.topics.prepared(serde_json::from_value(refused).unwrap()).await.unwrap();
    rig.wait("说明原因", || rig.queue("t")["paused"] == "找不到模型").await;
    rig.core.topics.resume(&topic("t")).await.unwrap();
    assert_eq!(rig.asked("t").await["answers"], "u1");
    assert_eq!(rig.ids("t"), ["u1"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_deleted_topic_does_not_come_back() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["x"]).await;
    rig.until(&id, Phase::Streaming).await;
    let home = rig.path("t").parent().unwrap().to_owned();
    std::fs::remove_dir_all(&home).unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Failed).await;
    rig.wait("记录清空", || rig.records() == 0).await;
    rig.restart();
    assert!(rig.core.topics.submit(rig.submit_as("t", json!({ "message": message("u2", "user") }))).await.is_err());
    assert!(!home.exists());
}

/// 审查中发现：记录删不掉时，已被取代的回复会在重启后回来。
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_record_that_cannot_be_removed_does_not_revive_a_replaced_reply() {
    use std::os::windows::fs::OpenOptionsExt;
    let mut rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "u1").await;
    let one = rig.dispatch("t").await;
    let file = Store::new(rig.dir.path().join("databases/chat_core")).path(&topic("t"));
    let held = std::fs::OpenOptions::new().read(true).share_mode(1).open(file).unwrap();
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let replace = rig.submit_as("t", json!({ "removeFrom": one, "trigger": "reply" }));
    assert!(rig.core.topics.submit(replace).await.is_err(), "记不下就不接受");
    drop(held);
    rig.wait("记录重试成功", || rig.records() == 0).await;
    rig.core.topics.submit(rig.submit_as("t", json!({ "removeFrom": one, "trigger": "reply" }))).await.unwrap();
    let two = rig.dispatch("t").await;
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&two, Phase::Completed).await;
    rig.restart();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(rig.ids("t"), ["u1", &two]);
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_the_service_saves_replies_in_progress() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["未完"]).await;
    rig.until(&id, Phase::Streaming).await;
    rig.closing.cancel();
    rig.core.finish().await;
    assert!(rig.history("t")[1]["content"].as_str().unwrap().starts_with("未完"));
    assert!(rig.core.topics.submit(rig.submit_as("t", json!({ "message": message("u2", "user") }))).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn windows_may_only_watch() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    let router = command_routes().merge(view_routes(rig.core.clone())).with_state(rig.core.clone());
    let base = serve(router).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("{base}/v1/chat/view");
    let watch = json!({ "topics": [topic("t")], "intervalMs": 10 }).to_string();
    let request = |token: &str, origin: &str| {
        client.post(&url).header("origin", origin).header("content-type", "application/json").bearer_auth(token).body(watch.clone())
    };
    assert_eq!(request("wrong", "null").send().await.unwrap().status(), 401);
    let foreign = request("view", "https://example.com").send().await.unwrap();
    assert!(foreign.headers().get("access-control-allow-origin").is_none());
    let preflight = client.request(reqwest::Method::OPTIONS, &url).header("origin", "null").send().await.unwrap();
    assert_eq!(preflight.headers()["access-control-allow-origin"], "null");

    let mut stream = request("view", "null").send().await.unwrap().bytes_stream();
    rig.send("t", "u1").await;
    rig.dispatch("t").await;
    send_all(&feed, &["到窗口"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    let mut received = String::new();
    let read = async {
        while !received.contains("\"phase\":\"completed\"") {
            received.push_str(&String::from_utf8_lossy(&stream.next().await.unwrap().unwrap()));
        }
    };
    tokio::time::timeout(Duration::from_secs(15), read).await.unwrap();
    assert!(received.contains("到窗口") && !received.contains("prepare"));
    rig.closing.cancel();
    let ended = async { while stream.next().await.is_some() {} };
    tokio::time::timeout(Duration::from_secs(5), ended).await.expect("服务关闭时视图随之结束");
}

#[tokio::test(flavor = "multi_thread")]
async fn letters_arriving_one_after_another_are_still_limited() {
    let rig = rig().await;
    rig.write("t", "[]");
    for round in 0..12 {
        let feed = rig.feed();
        let letter = rig.submit_as("t", json!({ "message": message(&format!("a{round}"), "assistant"), "trigger": "reply" }));
        rig.core.topics.submit(letter).await.unwrap();
        let Some(prepare) = rig.asked_within("t", 100).await else { break };
        rig.answer(&prepare, Value::Null).await;
        feed.send(Ok(DONE.to_vec())).await.unwrap();
        rig.until(prepare["id"].as_str().unwrap(), Phase::Completed).await;
        // 话题回到空闲（所有者退出）后，下一封信才到。
        rig.wait("记录清空", || rig.records() == 0).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    let requests = rig.backend.requests.lock().len();
    assert!(requests <= 8, "没有用户参与时最多连续 8 轮，实际 {requests} 轮");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_same_message_submitted_again_during_its_reply_is_not_answered_twice() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    let first = rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["答"]).await;
    assert_eq!(first, rig.send("t", "u1").await);
    rig.until(&id, Phase::Streaming).await;
    // 主进程重试了同一次提交（超时重发、双击）。
    rig.send("t", "u1").await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let again = rig.asked_within("t", 100).await;
    assert!(again.is_none(), "同一条用户消息触发了第二次回复");
}

#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn a_saved_reply_is_not_overwritten_by_an_older_checkpoint_after_a_crash() {
    use std::os::windows::fs::OpenOptionsExt;
    let mut rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["写到一半"]).await;
    let dir = rig.dir.path().join("databases/chat_core");
    rig.wait("检查点", || Store::new(dir.clone()).load_all().iter().any(|r| r.reply.as_ref().is_some_and(|r| r.message.is_some()))).await;
    // 记录文件被其他程序占用：之后的记录写入都失败。
    let file = Store::new(dir.clone()).path(&topic("t"));
    let held = std::fs::OpenOptions::new().read(true).share_mode(1).open(file).unwrap();
    send_all(&feed, &["，后一半"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(rig.history("t")[1]["content"], "写到一半，后一半");
    // 记录还没来得及重写，进程就被杀掉。
    rig.restart();
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let after = rig.history("t")[1].clone();
    drop(held);
    assert_eq!(after["content"], "写到一半，后一半", "已保存的完整回复被旧检查点覆盖");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_nobody_prepares_or_prepares_wrongly_pauses_the_topic() {
    let rig = rig().await;
    rig.write("t", "[]");
    rig.send("t", "u1").await;
    let first = rig.asked("t").await;
    rig.wait("超时暂停", || rig.queue("t")["paused"] == "请求组装超时").await;
    assert!(rig.asked_within("t", 5).await.is_none());
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let second = rig.asked("t").await;
    assert_ne!(first["id"], second["id"]);
    let wrong = json!({ "topic": second["topic"], "id": second["id"], "request": {
        "transport": { "url": "ftp://x", "interruptUrl": "ftp://x", "apiKey": "k" }, "body": {} } });
    rig.core.topics.prepared(serde_json::from_value(wrong).unwrap()).await.unwrap();
    rig.wait("说明原因", || rig.queue("t")["paused"].as_str().is_some_and(|reason| reason.contains("服务器地址"))).await;
    assert_eq!((rig.ids("t"), rig.backend.requests.lock().len()), (vec!["u1".to_owned()], 0));
}

fn changes(frame: &Value) -> Vec<Value> {
    frame["changes"].as_array().cloned().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn other_writers_change_history_through_the_topic() {
    let rig = rig().await;
    let old = r#"{ "a": 1e2, "id": "m0",   "z": 1.0 }"#;
    rig.write("t", &format!(r#"[{old},{{"id":"m1","role":"user","content":"旧"}},{{"id":"m2"}}]"#));
    let mut window = Cursor::new(Scope::Topics(vec![topic("t")]));
    rig.frame(&mut window);
    // 按标识改一条、删一条；不存在的标识不算错。
    let edited = json!({ "id": "m1", "role": "user", "content": "新" });
    let revision = rig.edit("t", json!({ "upsert": [edited], "remove": ["m2", "nope"] })).await.unwrap();
    assert_eq!((rig.ids("t"), &rig.history("t")[1]["content"]), (vec!["m0".to_owned(), "m1".to_owned()], &json!("新")));
    assert!(std::fs::read_to_string(rig.path("t")).unwrap().contains(old), "没改的消息保持原始字节");
    assert_eq!(revision, rig.revision("t"));
    assert_eq!(changes(&rig.frame(&mut window)), [json!({ "topic": topic("t"), "remove": ["m2"] }), json!({ "topic": topic("t"), "upsert": edited, "after": null })]);
    // 没有的消息插在指定位置。
    rig.edit("t", json!({ "upsert": [{ "id": "n1" }], "after": "m0" })).await.unwrap();
    assert_eq!(rig.ids("t"), ["m0", "n1", "m1"]);
    assert_eq!(changes(&rig.frame(&mut window))[0]["after"], "m0");
    // 整体替换：版本不符就拒绝，什么都不改。
    let all = json!([{ "a": 100, "id": "m0", "z": 1 }, { "id": "x" }]);
    let stale = rig.edit("t", json!({ "expect": revision, "replace": all })).await;
    assert!(matches!(stale, Err(ServiceError::Conflict(_))));
    assert_eq!(rig.ids("t"), ["m0", "n1", "m1"]);
    let current = rig.edit("t", json!({})).await.unwrap();
    assert_eq!(current, rig.revision("t"));
    let replaced = rig.edit("t", json!({ "expect": current, "replace": all })).await.unwrap();
    assert_eq!((rig.ids("t"), &replaced), (vec!["m0".to_owned(), "x".to_owned()], &rig.revision("t")));
    assert!(std::fs::read_to_string(rig.path("t")).unwrap().contains(old), "内容没变的消息沿用原来的字节");
    assert_eq!(changes(&rig.frame(&mut window)), [json!({ "topic": topic("t"), "reread": true })]);
    // 没有改动的替换不重写文件，也不惊动窗口。
    assert_eq!(rig.edit("t", json!({ "replace": all })).await.unwrap(), replaced);
    assert!(rig.frame(&mut window).is_null());
    assert!(matches!(rig.edit("gone", json!({ "remove": ["m0"] })).await, Err(ServiceError::NotFound(_))));
    assert!(!rig.path("gone").parent().unwrap().exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn edits_during_a_reply_leave_the_reply_and_its_question_alone() {
    let rig = rig().await;
    rig.write("t", r#"[{"id":"m0"},{"id":"m1"}]"#);
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let prepare = rig.asked("t").await;
    // 请求还没发出（主进程正在压缩上下文）：可以整体替换。
    rig.edit("t", json!({ "replace": [{ "id": "summary" }, rig.history("t")[2]] })).await.unwrap();
    rig.answer(&prepare, Value::Null).await;
    let id = prepare["id"].as_str().unwrap();
    send_all(&feed, &["答"]).await;
    rig.until(id, Phase::Streaming).await;
    for refused in [json!({ "replace": [] }), json!({ "remove": ["u1"] }), json!({ "remove": [id] }), json!({ "upsert": [{ "id": id }] })] {
        assert!(matches!(rig.edit("t", refused).await, Err(ServiceError::Conflict(_))));
    }
    // 其他消息照常可改可删，与回复互不覆盖。
    rig.edit("t", json!({ "upsert": [{ "id": "u1", "role": "user", "content": "改过的提问" }, { "id": "note" }] })).await.unwrap();
    rig.edit("t", json!({ "remove": ["summary"] })).await.unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(id, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", id, "note"]);
    assert_eq!((&rig.history("t")[0]["content"], &rig.history("t")[1]["content"]), (&json!("改过的提问"), &json!("答")));
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_right_after_sending_takes_the_question_back() {
    let rig = rig().await;
    rig.write("t", r#"[{"id":"m0"}]"#);
    let (first, second) = (rig.feed(), rig.feed());
    let mut window = Cursor::new(Scope::Topics(vec![topic("t")]));
    rig.frame(&mut window);
    let asked = rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&first, &["刚开头"]).await;
    rig.until(&id, Phase::Streaming).await;
    let waiting = rig.send("t", "u2").await;
    rig.core.topics.stop(&topic("t"), true).await.unwrap();
    rig.until(&id, Phase::Retracted).await;
    assert_eq!(rig.ids("t"), ["m0"], "回复不保存，提问也从历史里拿掉");
    let returned: Vec<_> = rig.queue("t")["returned"].as_array().unwrap().iter().map(|item| item["message"]["id"].clone()).collect();
    assert_eq!(returned, ["u1", "u2"], "提问在前，排队的在后");
    let frame = rig.frame(&mut window);
    assert!(changes(&frame).contains(&json!({ "topic": topic("t"), "remove": ["u1"] })));
    assert_eq!(frame["turns"][0]["phase"], "retracted");
    rig.wait("停止通知", || rig.backend.interrupts.lock().iter().any(|notice| notice["requestId"] == id.as_str())).await;
    rig.core.topics.confirm_returned(&topic("t"), vec![asked, waiting]).await.unwrap();
    rig.wait("记录清空", || rig.records() == 0).await;
    // 重新回复没有可以放回输入框的提问：照常停止，留下已收到的部分。
    rig.core.topics.submit(rig.submit_as("t", json!({ "removeFrom": "m0", "trigger": "reply" }))).await.unwrap();
    let again = rig.dispatch("t").await;
    send_all(&second, &["半句"]).await;
    rig.until(&again, Phase::Streaming).await;
    rig.core.topics.stop(&topic("t"), true).await.unwrap();
    rig.until(&again, Phase::Cancelled).await;
    assert_eq!((rig.ids("t"), &rig.history("t")[0]["content"]), (vec![again.clone()], &json!("半句")));
    // 回复已经结束后才到的撤回什么都不动。
    rig.core.topics.stop(&topic("t"), true).await.unwrap();
    assert_eq!(rig.ids("t"), [again]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_that_does_not_stream_is_answered_whole() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let prepare = rig.asked("t").await;
    rig.answer_as(&prepare, Value::Null, false).await;
    let id = prepare["id"].as_str().unwrap();
    let body = json!({ "choices": [{ "message": { "role": "assistant", "content": "整段回复" }, "finish_reason": "stop" }],
        "usage": { "prompt_tokens": 12, "completion_tokens": 4 } });
    let bytes = body.to_string().into_bytes();
    for part in bytes.chunks(16) {
        feed.send(Ok(part.to_vec())).await.unwrap();
    }
    drop(feed);
    rig.until(id, Phase::Completed).await;
    let saved = &rig.history("t")[1];
    assert_eq!((&saved["content"], &saved["finishReason"], &saved["contextUsage"]["inputTokens"]), (&json!("整段回复"), &json!("completed"), &json!(12)));
    assert_eq!(rig.backend.requests.lock()[0]["stream"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn the_host_learns_how_a_reply_ended_and_windows_see_reasoning() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    let (mut host, mut window) = (Cursor::new(Scope::Host), Cursor::new(Scope::Topics(vec![topic("t")])));
    rig.frame(&mut window);
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    let lines = [
        json!({ "model": "m-1", "choices": [{ "index": 0, "delta": { "reasoning_content": "先想" } }] }),
        json!({ "choices": [{ "index": 0, "delta": { "reasoning_content": "一想" } }] }),
        json!({ "choices": [{ "index": 0, "delta": { "content": "答" } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }],
            "usage": { "prompt_tokens": 10, "completion_tokens": 3, "total_tokens": 13, "prompt_tokens_details": { "cached_tokens": 4 } } }),
        json!({ "choices": [{ "index": 0, "delta": { "content": "续" } }] }),
        json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }], "usage": { "prompt_tokens": 30, "completion_tokens": 5, "total_tokens": 35 } }),
    ];
    for line in lines {
        feed.send(Ok(format!("data: {line}\n\n").into_bytes())).await.unwrap();
    }
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let turn = |frame: &Value| frame["turns"].as_array().unwrap().iter().find(|turn| turn["id"] == id.as_str()).unwrap().clone();
    let settled = turn(&rig.frame(&mut host))["settled"].clone();
    assert_eq!(settled["usage"], json!({ "inputTokens": 10, "outputTokens": 3, "totalTokens": 13, "cachedInputTokens": 4 }), "只算第一轮");
    assert_eq!(settled["lastUsage"], json!({ "inputTokens": 30, "outputTokens": 5, "totalTokens": 35 }));
    assert_eq!((&settled["finishReason"], &settled["model"]), (&json!("stop"), &json!("m-1")));
    assert_eq!(settled["message"], rig.history("t")[1]);
    let seen = turn(&rig.frame(&mut window));
    assert!(seen.get("settled").is_none(), "窗口不需要这些");
    assert_eq!(seen["append"], json!([{ "part": 0, "reasoning": "先想一想" }, { "part": 1, "text": "答续" }]));
    assert_eq!(rig.history("t")[1]["content"], "答续", "思考不进正文");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_topic_whose_owner_died_takes_commands_again() {
    let rig = rig().await;
    rig.write("t", "[]");
    rig.write("t2", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    // 收流途中终止：已记下的部分补存，之后照常使用。
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&first, &["写到一半"]).await;
    let dir = rig.dir.path().join("databases/chat_core");
    rig.wait("检查点", || Store::new(dir.clone()).load_all().iter().any(|r| r.reply.as_ref().is_some_and(|r| r.message.is_some()))).await;
    rig.core.topics.crash(&topic("t"));
    rig.wait("补存", || rig.ids("t") == ["u1", &id]).await;
    assert!(rig.history("t")[1]["content"].as_str().unwrap().starts_with("写到一半"));
    rig.until(&id, Phase::Failed).await;
    rig.send("t", "u2").await;
    let next = rig.dispatch("t").await;
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&next, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", &id, "u2", &next]);
    // 请求发出前终止：意图留在排队里，等用户继续。
    rig.send("t2", "u3").await;
    let lost = rig.asked("t2").await;
    rig.core.topics.crash(&topic("t2"));
    rig.wait("暂停", || rig.queue("t2")["paused"].is_string()).await;
    rig.until(lost["id"].as_str().unwrap(), Phase::Failed).await;
    rig.core.topics.resume(&topic("t2")).await.unwrap();
    assert_eq!(rig.asked("t2").await["answers"], "u3");
    // 接管后又终止的，等下一条命令再接管。
    rig.core.topics.crash(&topic("t2"));
    let mut tries = 0;
    while rig.core.topics.confirm_returned(&topic("t2"), vec![]).await.is_err() {
        tries += 1;
        assert!(tries < 500, "话题一直拒绝命令");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    rig.wait("排队还在", || rig.queue("t2")["paused"].is_string()).await;
    assert_eq!(rig.ids("t2"), ["u3"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_still_waiting_can_be_read_and_updated() {
    let rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "u1").await;
    let one = rig.dispatch("t").await;
    let picture = |id: &str, hash: &str| json!({ "id": id, "role": "user", "content": "看图", "attachments": [{ "hash": hash, "name": "图.png" }] });
    rig.core.topics.submit(rig.submit_as("t", json!({ "message": picture("u2", "old") }))).await.unwrap();
    let waiting = rig.core.topics.waiting(None).await.unwrap();
    let listed: Value = serde_json::from_str(waiting[0].get()).unwrap();
    assert_eq!((waiting.len(), &listed["state"], &listed["message"], &listed["topic"]), (1, &json!("queued"), &picture("u2", "old"), &json!(topic("t"))));
    assert!(rig.core.topics.waiting(Some(&topic("elsewhere"))).await.unwrap().is_empty());
    // 附件在排队期间被编辑：入场的是改过的那份。
    rig.edit("t", json!({ "upsert": [picture("u2", "new")] })).await.unwrap();
    assert_eq!(rig.ids("t"), ["u1"], "还没入场的消息不因此进历史");
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let two = rig.dispatch("t").await;
    assert_eq!(rig.history("t")[2]["attachments"][0]["hash"], "new");
    // 已入场的同一条消息，同一个命令改的是历史。
    rig.edit("t", json!({ "upsert": [picture("u2", "newer")] })).await.unwrap();
    assert_eq!(rig.history("t")[2]["attachments"][0]["hash"], "newer");
    // 待退回的也一样。
    rig.core.topics.submit(rig.submit_as("t", json!({ "message": picture("u3", "old") }))).await.unwrap();
    rig.core.topics.stop(&topic("t"), false).await.unwrap();
    rig.until(&two, Phase::Cancelled).await;
    rig.edit("t", json!({ "upsert": [picture("u3", "new")] })).await.unwrap();
    assert_eq!(rig.queue("t")["returned"][0]["message"], picture("u3", "new"));
    let waiting = rig.core.topics.waiting(Some(&topic("t"))).await.unwrap();
    assert!(waiting[0].get().contains(r#""state":"returned""#));
    drop(second);
}
