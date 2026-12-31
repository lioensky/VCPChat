//! 整条事务：真实 HTTP、真实文件，后端由进程内的假服务代替。

use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc,
    },
    time::Duration,
};

use axum::{
    body::Body, extract::State, http::StatusCode, response::IntoResponse, routing::post, Router,
};
use futures::StreamExt;
use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::{net::TcpListener, sync::mpsc};
use tokio_util::sync::CancellationToken;

use super::{
    command_routes,
    context::wire::parse_json,
    store::{Entry, Record, Store, Trigger},
    topic::{MaterialsAnswer, StopScope, Submit, Submitted},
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

mod attachments;
mod crash;
mod host_guest;
mod review;
mod wire;

type Feed = mpsc::Receiver<Result<Vec<u8>, std::io::Error>>;

#[derive(Clone, Default)]
struct Backend {
    feeds: Arc<Mutex<Vec<Feed>>>,
    requests: Arc<Mutex<Vec<Value>>>,
    /// 收到的请求体原文。
    bodies: Arc<Mutex<Vec<String>>>,
    interrupts: Arc<Mutex<Vec<Value>>>,
    /// 响应带上“支持在工具返回处让出”的标记。
    handoff: Arc<AtomicBool>,
    /// 让出的预约迟这么久才处理完（毫秒）。
    slow_prepare: Arc<AtomicU64>,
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
    let core = ChatCore::new(
        Reconciler::new(config, database),
        None,
        Arc::default(),
        "view".into(),
        closing.clone(),
    )
    .unwrap();
    // 主进程推来的运行态：数据目录写进系统提示词，用固定的短路径，估算才不随临时目录变。
    core.topics
        .wire()
        .push(parse_json(r#"{"userDataRoot":"/d"}"#).unwrap())
        .unwrap();
    core
}

/// 默认 Agent 的提示词带工作区占位符：每次请求都要先向主进程取一次材料，
/// 测试借这一步停在“请求还没发出”的时刻。不需要任何材料的 Agent 是 `solo`。
const PROMPT: &str = "你是砚。{{VCPChatWorkSpace}}";
const EXPANDED: &str = "你是砚。";
/// 上下文上限：`TIGHT` 时一段长回复就会用完预算。
const TIGHT: u64 = 40;
/// 足以用完 `TIGHT` 预算的一段回复。
const LONG: &str =
    "很长的内容很长的内容很长的内容很长的内容很长的内容很长的内容很长的内容很长的内容很长的内容";

async fn rig() -> Rig {
    let backend = Backend::default();
    let router = Router::new()
        .route(
            "/v1/chat/completions",
            post(|State(b): State<Backend>, body: String| async move {
                b.requests.lock().push(serde_json::from_str(&body).unwrap());
                b.bodies.lock().push(body);
                let feed = b.feeds.lock().pop();
                match feed {
                    Some(feed) => {
                        let stream = futures::stream::unfold(feed, |mut feed| async {
                            feed.recv().await.map(|bytes| (bytes, feed))
                        });
                        let handoff = if b.handoff.load(Ordering::Relaxed) {
                            "1"
                        } else {
                            "0"
                        };
                        (
                            [("x-vcp-tool-loop-handoff", handoff)],
                            Body::from_stream(stream),
                        )
                            .into_response()
                    }
                    None => (
                        StatusCode::BAD_GATEWAY,
                        r#"{"error":{"message":"上游不可用"}}"#,
                    )
                        .into_response(),
                }
            }),
        )
        .route(
            "/v1/interrupt",
            post(|State(b): State<Backend>, body: String| async move {
                let notice: Value = serde_json::from_str(&body).unwrap();
                let slow = b.slow_prepare.load(Ordering::Relaxed);
                if slow > 0 && notice["action"] == "prepare_handoff" {
                    tokio::time::sleep(Duration::from_millis(slow)).await;
                }
                b.interrupts.lock().push(notice);
            }),
        )
        .with_state(backend.clone());
    let (dir, closing) = (tempfile::tempdir().unwrap(), CancellationToken::new());
    let core = open_core(dir.path(), &closing);
    let rig = Rig {
        core,
        backend,
        base: serve(router).await,
        dir,
        closing,
    };
    rig.settings(json!({}));
    rig.agent("a1", json!({ "name": "砚", "systemPrompt": PROMPT }));
    rig.agent("solo", json!({ "name": "独", "systemPrompt": "你是独。" }));
    rig
}

fn topic(id: &str) -> TopicKey {
    TopicKey {
        owner_type: OwnerType::Agent,
        owner_id: "a1".into(),
        topic_id: id.into(),
    }
}

fn text(value: &str) -> Vec<u8> {
    format!(
        "data: {}\n\n",
        json!({"choices":[{"index":0,"delta":{"content":value}}]})
    )
    .into_bytes()
}

fn message(id: &str, role: &str) -> Value {
    // 用户消息用窗口的写法：正文在 text 字段里。
    if role == "user" {
        return json!({ "id": id, "role": role, "content": { "text": "你好" } });
    }
    json!({ "id": id, "role": role, "content": "你好" })
}

/// 窗口认定“刚发出不久”的时长。
const QUICK: Option<Duration> = Some(Duration::from_secs(60));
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
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        serde_json::from_value(value).unwrap()
    }

    async fn send(&self, topic_id: &str, id: &str) -> String {
        self.core
            .topics
            .submit(self.submit_as(topic_id, json!({ "message": message(id, "user") })))
            .await
            .unwrap()
            .id
            .unwrap()
    }

    fn put(&self, file: &str, value: &Value) {
        let path = self.dir.path().join(file);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, value.to_string()).unwrap();
    }

    /// 写 settings.json：后端地址与密钥固定，其余由调用方给。
    fn settings(&self, fields: Value) {
        let mut value = json!({ "vcpServerUrl": self.base, "vcpApiKey": "secret" });
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        self.put("settings.json", &value);
    }

    fn agent(&self, id: &str, config: Value) {
        self.put(&format!("Agents/{id}/config.json"), &config);
    }

    /// 核心在主进程事件流上问的事：`materials`，或 `prepare`（先压缩上下文）。
    fn asks(&self, topic_id: &str) -> Option<Value> {
        let frame = self.frame(&mut Cursor::new(Scope::Host));
        let of = |name: &str| {
            frame[name]
                .as_array()
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .find(|ask| ask["topic"]["topicId"] == topic_id)
        };
        let mut ask = of("prepare").or_else(|| of("materials"))?;
        if ask["topic"]["ownerType"] == "group" {
            return self.gask(ask);
        }
        // 这条回复的来由记在话题记录里。
        let record = Store::new(self.dir.path().join("databases/chat_core"))
            .load(&topic(topic_id))
            .ok()
            .flatten()?;
        let reply = serde_json::to_value(record.reply?).unwrap();
        if reply["id"] != ask["id"] {
            return None;
        }
        for key in ["answers", "continuation", "compress", "prompt", "options"] {
            ask[key] = reply["entry"][key].clone();
        }
        ask["replaces"] = reply.get("replaced").cloned().unwrap_or_else(|| json!([]));
        Some(ask)
    }

    /// 等核心停在“请求还没发出”的时刻，返回它问的事，附上这条回复的来由。
    async fn asked(&self, topic_id: &str) -> Value {
        let mut found = None;
        self.wait("核心来问", || {
            found = self.asks(topic_id);
            found.is_some()
        })
        .await;
        found.unwrap()
    }

    async fn answer(&self, prepare: &Value, budget: Value) {
        self.answer_as(prepare, budget, true).await;
    }

    /// 主进程答复材料。
    async fn materials(&self, ask: &Value, fields: Value) -> ServiceResult<()> {
        let answer = MaterialsAnswer {
            topic: serde_json::from_value(ask["topic"].clone()).unwrap(),
            id: ask["id"].as_str().unwrap().to_owned(),
            ask: ask["ask"].as_str().unwrap_or_default().to_owned(),
            materials: fields.get("materials").map(|list| {
                parse_json(&list.to_string())
                    .unwrap()
                    .as_arr()
                    .unwrap()
                    .to_vec()
            }),
            error: fields["error"].as_str().map(str::to_owned),
        };
        self.core.topics.materials(answer).await
    }

    /// 让这次请求发出去：压缩的答“已压缩”，材料给展开后的提示词。`budget` 的 `limit` 是 100 时预算收紧，
    /// 其余数值照用；流式与否写进 Agent 配置。
    async fn answer_as(&self, prepare: &Value, budget: Value, stream: bool) {
        let limit = budget["limit"]
            .as_u64()
            .map(|limit| if limit == 100 { TIGHT } else { limit });
        self.settings(json!({ "enableContextCompaction": limit.is_some() }));
        self.agent("a1", json!({ "name": "砚", "systemPrompt": PROMPT, "streamOutput": stream, "contextTokenLimit": limit }));
        let mut ask = prepare.clone();
        if ask["kind"] == "compact" {
            let done = json!({ "topic": ask["topic"], "id": ask["id"], "compacted": true });
            self.core
                .topics
                .prepared(serde_json::from_value(done).unwrap())
                .await
                .unwrap();
            ask = self.asked(ask["topic"]["topicId"].as_str().unwrap()).await;
        }
        self.materials(&ask, json!({ "materials": [{ "expanded": EXPANDED }] }))
            .await
            .unwrap();
        // 材料到了就发出：答复返回时请求已经交给后端的连接。
        assert_eq!(self.asks(ask["topic"]["topicId"].as_str().unwrap()), None);
    }

    /// 让请求发出，返回回复标识。
    async fn dispatch(&self, topic_id: &str) -> String {
        self.dispatch_with(topic_id, Value::Null).await
    }

    async fn dispatch_with(&self, topic_id: &str, budget: Value) -> String {
        let prepare = self.asked(topic_id).await;
        self.answer(&prepare, budget).await;
        prepare["id"].as_str().unwrap().to_owned()
    }

    async fn asked_within(&self, topic_id: &str, tries: usize) -> Option<Value> {
        for _ in 0..tries {
            if let Some(found) = self.asks(topic_id) {
                return Some(found);
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        None
    }

    fn path(&self, topic_id: &str) -> PathBuf {
        self.dir
            .path()
            .join("UserData/a1/topics")
            .join(topic_id)
            .join("history.json")
    }

    fn write(&self, topic_id: &str, content: &str) {
        std::fs::create_dir_all(self.path(topic_id).parent().unwrap()).unwrap();
        std::fs::write(self.path(topic_id), content).unwrap();
    }

    async fn edit(&self, topic_id: &str, fields: Value) -> ServiceResult<String> {
        let mut value = json!({ "topic": topic(topic_id) });
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        self.core
            .topics
            .edit(serde_json::from_value(value).unwrap())
            .await
    }

    fn revision(&self, topic_id: &str) -> String {
        sha256_hex(&std::fs::read(self.path(topic_id)).unwrap())
    }

    fn history(&self, topic_id: &str) -> Vec<Value> {
        serde_json::from_slice(&std::fs::read(self.path(topic_id)).unwrap()).unwrap()
    }

    fn ids(&self, topic_id: &str) -> Vec<String> {
        self.history(topic_id)
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_owned())
            .collect()
    }

    fn records(&self) -> usize {
        Store::new(self.dir.path().join("databases/chat_core"))
            .load_all()
            .0
            .len()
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
        self.wait(&format!("{id} {wanted:?}"), || {
            self.core.topics.views().phase(id) == Some(wanted)
        })
        .await;
    }

    fn frame(&self, cursor: &mut Cursor) -> Value {
        self.core
            .topics
            .views()
            .frame(cursor)
            .map_or(Value::Null, |frame| serde_json::from_str(&frame).unwrap())
    }

    /// 相当于进程突然消失后重新启动：旧核心不再动，新核心打开同一目录。
    fn restart(&mut self) {
        self.core.topics.kill();
        self.closing = CancellationToken::new();
        std::mem::forget(std::mem::replace(
            &mut self.core,
            open_core(self.dir.path(), &self.closing),
        ));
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
    assert_eq!(
        (
            &history[2]["content"],
            &history[2]["finishReason"],
            &history[2]["name"]
        ),
        (&json!("你好"), &json!("completed"), &json!("砚"))
    );
    assert!(std::fs::read_to_string(rig.path("t"))
        .unwrap()
        .contains(old));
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
        turns
            .flat_map(|turn| turn["append"].as_array().into_iter().flatten())
            .map(|item| item["text"].as_str().unwrap())
            .collect()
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
    assert_eq!(
        (seen.as_str(), late_seen.as_str()),
        (expected.as_str(), expected.as_str())
    );
    assert!(frames <= 3);
    assert_eq!(
        last["changes"].as_array().unwrap().last().unwrap()["upsert"]["content"],
        expected
    );
    assert!(rig.frame(&mut early).is_null());
    assert!(
        rig.frame(&mut other).get("turns").is_none(),
        "没有看这个话题的窗口不收正文"
    );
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
    rig.core
        .topics
        .submit(rig.submit_as(
            "t",
            json!({ "message": message("letter", "assistant"), "trigger": "reply" }),
        ))
        .await
        .unwrap();
    rig.core.topics.stop(&topic("t"), None).await.unwrap();
    rig.until(&id, Phase::Cancelled).await;
    rig.wait("来信入场", || rig.ids("t") == ["u1", &id, "letter"])
        .await;
    assert_eq!(
        (
            &rig.history("t")[1]["content"],
            &rig.history("t")[1]["finishReason"]
        ),
        (&json!("一半"), &json!("cancelled"))
    );
    assert_eq!(
        (
            &rig.queue("t")["returned"][0]["message"]["id"],
            &rig.queue("t")["returned"][0]["messageId"]
        ),
        (&json!("u2"), &json!("u2"))
    );
    rig.core
        .topics
        .confirm_returned(&topic("t"), vec![waiting])
        .await
        .unwrap();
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
    assert_eq!(
        rig.queue("t")["queue"].as_array().unwrap().len(),
        1,
        "重复提交只算一次"
    );
    assert_eq!(rig.ids("t"), ["u1"], "排队的消息还没入场");
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let two = rig.dispatch("t").await;
    assert_eq!(rig.ids("t"), ["u1", &one, "u2"]);
    assert!(
        rig.core.topics.withdraw(&topic("t"), again).await.is_err(),
        "已入场的不能撤回"
    );
    rig.send("t", "u3").await;
    send_all(&second, &["开头"]).await;
    rig.until(&two, Phase::Streaming).await;
    second
        .send(Err(std::io::Error::other("reset")))
        .await
        .unwrap();
    rig.until(&two, Phase::Failed).await;
    assert!(rig.history("t")[3]["content"]
        .as_str()
        .unwrap()
        .starts_with("开头\n\n> [!WARNING]"));
    rig.wait("暂停", || rig.queue("t")["paused"].is_string())
        .await;
    assert_eq!(rig.ids("t").len(), 4, "失败后不自动推进");
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let three = rig.dispatch("t").await;
    rig.until(&three, Phase::Failed).await;
    assert_eq!(
        rig.history("t")[5]["content"],
        "[系统错误] HTTP 502：上游不可用"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn mixed_queue_takes_over_once_in_fifo_order() {
    let rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "start").await;
    let one = rig.dispatch("t").await;
    for id in ["u1", "u2", "a2", "u3", "a3", "u4", "u5", "a4"] {
        let role = if id.starts_with('u') {
            "user"
        } else {
            "assistant"
        };
        let body = format!("part-{id}");
        let content = if role == "user" {
            json!({"text":body})
        } else {
            json!(body)
        };
        rig.core
            .topics
            .submit(rig.submit_as(
                "t",
                json!({"message":{"id":id,"role":role,"content":content}, "trigger":"reply"}),
            ))
            .await
            .unwrap();
    }
    assert_eq!(rig.queue("t")["queue"].as_array().unwrap().len(), 6);
    send_all(&first, &["查一下", RECEIPT]).await;
    rig.wait("让出", || !rig.backend.interrupts.lock().is_empty())
        .await;
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let next = rig.asked("t").await;
    assert_eq!(next["answers"], "u4");
    assert_eq!(
        rig.ids("t"),
        ["start", &one, "u1", "a2", "u3", "a3", "u4", "a4"]
    );
    assert_eq!(rig.history("t")[2]["content"]["text"], "part-u1\npart-u2");
    rig.answer(&next, Value::Null).await;
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(next["id"].as_str().unwrap(), Phase::Completed)
        .await;
    rig.wait("完成", || rig.records() == 0).await;
    assert_eq!(rig.backend.requests.lock().len(), 2);
    let sent = rig.backend.requests.lock()[1]["messages"].to_string();
    let mut rest = sent.as_str();
    for id in ["u1", "u2", "a2", "u3", "a3", "u4", "u5", "a4"] {
        let tag = format!("part-{id}");
        assert_eq!(sent.matches(&tag).count(), 1, "{sent}");
        rest = rest.split_once(&tag).unwrap().1;
    }
    let replay = rig
        .core
        .topics
        .submit(rig.submit_as("t", json!({"message":message("u5", "user")})))
        .await
        .unwrap();
    assert!(replay.replayed);
    assert_eq!(replay.message_id.as_deref(), Some("u4"));
}

#[tokio::test(flavor = "multi_thread")]
async fn merged_user_returns_every_attachment_and_replays_receipts() {
    let rig = rig().await;
    rig.write("t", "[]");
    let _feed = rig.feed();
    rig.send("t", "start").await;
    rig.dispatch("t").await;
    let part = |id: &str, text: &str| {
        rig.submit_as("t", json!({"message":{"role":"user","id":id,"content":text,"attachments":[{"name":id,"_fileManagerData":{"key":id}}]},"receipt":{"key":id,"fingerprint":id}}))
    };
    let head = rig.core.topics.submit(part("u1", "前")).await.unwrap();
    let mid = rig.core.topics.submit(part("u2", "")).await.unwrap();
    let tail = rig.core.topics.submit(part("u3", "后")).await.unwrap();
    assert_eq!(head.id, tail.id);
    assert_eq!(head.message_id, mid.message_id);
    assert!(
        rig.core
            .topics
            .submit(part("u2", ""))
            .await
            .unwrap()
            .replayed
    );
    assert_eq!(rig.send("t", "u3").await, head.id.clone().unwrap());
    rig.core
        .topics
        .withdraw(&topic("t"), head.id.unwrap())
        .await
        .unwrap();
    let queue = rig.queue("t");
    assert_eq!(queue["queue"], json!([]));
    let back = &queue["returned"][0]["message"];
    assert_eq!(back["content"], "前\n后");
    assert_eq!(back["attachments"].as_array().unwrap().len(), 3);
    assert_eq!(back["attachments"][1]["_fileManagerData"]["key"], "u2");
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
    rig.wait("让出通知", || !rig.backend.interrupts.lock().is_empty())
        .await;
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let two = rig.dispatch("t").await;
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&two, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", &one, "u2", &two]);
}

/// 后台结果的来信（`modules/services/asyncResultDelivery.js`）依赖的时机：等工具时到的，在工具返回处由它接手，
/// 原来的任务带着它接着做，总共仍是两次请求，不另叫醒一轮。
#[tokio::test(flavor = "multi_thread")]
async fn a_letter_during_a_tool_wait_takes_over_without_another_wake() {
    let rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "u1").await;
    let one = rig.dispatch("t").await;
    send_all(&first, &["后台画图"]).await;
    rig.until(&one, Phase::Streaming).await;
    rig.core.topics.submit(rig.submit_as("t", json!({ "message": message("result", "assistant"), "trigger": "reply", "unlessSent": true }))).await.unwrap();
    send_all(&first, &[RECEIPT]).await;
    rig.wait("让出通知", || !rig.backend.interrupts.lock().is_empty())
        .await;
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let two = rig.dispatch("t").await;
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&two, Phase::Completed).await;
    rig.wait("记录清空", || rig.records() == 0).await;
    assert_eq!(rig.ids("t"), ["u1", &one, "result", &two]);
    assert_eq!(rig.backend.requests.lock().len(), 2);
}

/// 模型已在写最后一段时到的来信（含恰在回复结束前后到的）：等回复存好再入场，只请求一次回复。
#[tokio::test(flavor = "multi_thread")]
async fn a_letter_during_the_last_round_wakes_once_after_it() {
    for late in [false, true] {
        let rig = rig().await;
        rig.write("t", "[]");
        let (first, second) = (rig.feed(), rig.feed());
        rig.send("t", "u1").await;
        let one = rig.dispatch("t").await;
        send_all(&first, &["最后一段"]).await;
        rig.until(&one, Phase::Streaming).await;
        let letter = || {
            rig.submit_as("t", json!({ "message": message("result", "assistant"), "trigger": "reply", "unlessSent": true }))
        };
        if !late {
            rig.core.topics.submit(letter()).await.unwrap();
        }
        first.send(Ok(DONE.to_vec())).await.unwrap();
        if late {
            rig.core.topics.submit(letter()).await.unwrap();
        }
        rig.until(&one, Phase::Completed).await;
        let two = rig.dispatch("t").await;
        second.send(Ok(DONE.to_vec())).await.unwrap();
        rig.until(&two, Phase::Completed).await;
        rig.wait("记录清空", || rig.records() == 0).await;
        // 同一封信再交一次（断线补发）：已在历史里，不再回复。
        rig.core.topics.submit(letter()).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            rig.backend.interrupts.lock().is_empty(),
            "late={late}: 没有工具返回处，不中止"
        );
        assert_eq!(rig.ids("t"), ["u1", &one, "result", &two], "late={late}");
        assert_eq!(rig.backend.requests.lock().len(), 2, "late={late}");
    }
}

/// `unlessSent`：来信排队期间这个话题已有请求发出（那次请求开头已看到它报告的结果），入场时不再请求回复。
#[tokio::test(flavor = "multi_thread")]
async fn a_letter_seen_by_a_later_request_enters_without_another_reply() {
    let rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "u1").await;
    let one = rig.dispatch("t").await;
    send_all(&first, &["最后一段"]).await;
    rig.until(&one, Phase::Streaming).await;
    rig.send("t", "u2").await;
    rig.core.topics.submit(rig.submit_as("t", json!({ "message": message("result", "assistant"), "trigger": "reply", "unlessSent": true }))).await.unwrap();
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    // 用户与结果先后入场，共享一次请求。
    let two = rig.dispatch("t").await;
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&two, Phase::Completed).await;
    rig.wait("来信入场", || rig.ids("t").len() == 5).await;
    rig.wait("记录清空", || rig.records() == 0).await;
    assert!(rig.asked_within("t", 20).await.is_none(), "不再多一轮");
    assert_eq!(rig.ids("t"), ["u1", &one, "u2", "result", &two]);
    assert_eq!(rig.backend.requests.lock().len(), 2);
}

/// 空闲话题：没有别的请求，来信照常请求一次回复。
#[tokio::test(flavor = "multi_thread")]
async fn a_letter_to_an_idle_topic_still_wakes_once() {
    let rig = rig().await;
    rig.write("t", r#"[{"id":"u0","role":"user","content":"画只猫"}]"#);
    let feed = rig.feed();
    rig.core.topics.submit(rig.submit_as("t", json!({ "message": message("result", "assistant"), "trigger": "reply", "unlessSent": true }))).await.unwrap();
    let one = rig.dispatch("t").await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    rig.wait("记录清空", || rig.records() == 0).await;
    assert!(rig.asked_within("t", 20).await.is_none());
    assert_eq!(rig.ids("t"), ["u0", "result", &one]);
    assert_eq!(rig.backend.requests.lock().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_full_context_is_compressed_and_the_task_goes_on() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let prepare = rig.asked("t").await;
    assert_eq!(prepare["answers"], "u1");
    rig.answer(&prepare, json!({ "base": 90, "limit": 100 }))
        .await;
    send_all(&feed, &[LONG, RECEIPT]).await;
    drop(feed);
    let next = rig.asked("t").await;
    assert_eq!(
        (&next["continuation"], &next["compress"]),
        (&json!(true), &json!(true))
    );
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
    let mut submit = rig.submit_as(
        "t",
        json!({ "message": message("u2", "user"), "immediate": true }),
    );
    submit.topic = same;
    assert!(rig.core.topics.submit(submit).await.is_err());
    assert_eq!(rig.ids("t"), ["u1"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn letters_are_answered_together_and_not_forever() {
    let rig = rig().await;
    rig.write("t", "[]");
    let letter = |id: &str| {
        rig.submit_as(
            "t",
            json!({ "message": message(id, "assistant"), "trigger": "reply" }),
        )
    };
    rig.core.topics.submit(letter("a0")).await.unwrap();
    for round in 0..8 {
        let feed = rig.feed();
        let id = rig.dispatch("t").await;
        // 回复期间来的两封信合在下一轮里。
        for part in ["a", "b"] {
            rig.core
                .topics
                .submit(letter(&format!("{part}{}", round + 1)))
                .await
                .unwrap();
        }
        feed.send(Ok(DONE.to_vec())).await.unwrap();
        rig.until(&id, Phase::Completed).await;
    }
    rig.wait("最后两封入场", || {
        rig.ids("t").ends_with(&["a8".into(), "b8".into()])
    })
    .await;
    rig.wait("记录清空", || rig.records() == 0).await;
    assert_eq!(
        rig.backend.requests.lock().len(),
        8,
        "没有用户参与时最多连续 8 轮"
    );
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
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "removeFrom": "old", "trigger": "reply" })))
        .await
        .unwrap();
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
    assert_eq!(
        std::fs::read_to_string(rig.path("t")).unwrap(),
        "损坏",
        "不覆盖读不懂的文件"
    );
    rig.send("t", "u2").await;
    rig.write("t", &good);
    rig.until(&id, Phase::Completed).await;
    rig.wait("下一条入场", || rig.ids("t") == ["u1", &id, "u2"])
        .await;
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
    rig.wait("恢复记录", || {
        Store::new(dir.clone())
            .load_all()
            .0
            .iter()
            .any(|r| r.reply.as_ref().is_some_and(|r| r.message.is_some()))
    })
    .await;
    rig.restart();
    rig.wait("补存", || rig.ids("t") == ["u1", &id]).await;
    assert!(rig.history("t")[1]["content"]
        .as_str()
        .unwrap()
        .starts_with("写到一半"));
    rig.wait("排队暂停", || rig.queue("t")["paused"].is_string())
        .await;
    assert_eq!(
        (
            &rig.queue("t")["queue"][0]["messageId"],
            &rig.queue("t")["queue"][0]["preview"]
        ),
        (&json!("u2"), &json!("你好"))
    );
    assert!(
        rig.queue("t")["queue"][0].get("message").is_none(),
        "排队只给开头"
    );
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
    rig.wait("暂停", || rig.queue("t")["paused"].is_string())
        .await;
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let second = rig.asked("t").await;
    assert_eq!(
        (&second["answers"], second["id"] == first["id"]),
        (&json!("u1"), false)
    );
    rig.materials(&second, json!({ "error": "找不到模型" }))
        .await
        .unwrap();
    rig.wait("说明原因", || rig.queue("t")["paused"] == "找不到模型")
        .await;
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
    assert!(rig
        .core
        .topics
        .submit(rig.submit_as("t", json!({ "message": message("u2", "user") })))
        .await
        .is_err());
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
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(file)
        .unwrap();
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let replace = rig.submit_as("t", json!({ "removeFrom": one, "trigger": "reply" }));
    assert!(
        rig.core.topics.submit(replace).await.is_err(),
        "记不下就不接受"
    );
    drop(held);
    rig.wait("记录重试成功", || rig.records() == 0).await;
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "removeFrom": one, "trigger": "reply" })))
        .await
        .unwrap();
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
    assert!(rig.history("t")[1]["content"]
        .as_str()
        .unwrap()
        .starts_with("未完"));
    assert!(rig
        .core
        .topics
        .submit(rig.submit_as("t", json!({ "message": message("u2", "user") })))
        .await
        .is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn windows_may_only_watch() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    let router = command_routes()
        .merge(view_routes(rig.core.clone()))
        .with_state(rig.core.clone());
    let base = serve(router).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    let url = format!("{base}/v1/chat/view");
    let watch = json!({ "topics": [topic("t")], "intervalMs": 10 }).to_string();
    let request = |token: &str, origin: &str| {
        client
            .post(&url)
            .header("origin", origin)
            .header("content-type", "application/json")
            .bearer_auth(token)
            .body(watch.clone())
    };
    assert_eq!(request("wrong", "null").send().await.unwrap().status(), 401);
    let foreign = request("view", "https://example.com").send().await.unwrap();
    assert!(foreign
        .headers()
        .get("access-control-allow-origin")
        .is_none());
    let preflight = client
        .request(reqwest::Method::OPTIONS, &url)
        .header("origin", "null")
        .send()
        .await
        .unwrap();
    assert_eq!(preflight.headers()["access-control-allow-origin"], "null");

    let mut stream = request("view", "null").send().await.unwrap().bytes_stream();
    rig.send("t", "u1").await;
    rig.dispatch("t").await;
    send_all(&feed, &["到窗口"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    let mut received = String::new();
    let read = async {
        while !received.contains("\"phase\":\"completed\"") {
            received.push_str(&String::from_utf8_lossy(
                &stream.next().await.unwrap().unwrap(),
            ));
        }
    };
    tokio::time::timeout(Duration::from_secs(15), read)
        .await
        .unwrap();
    assert!(received.contains("到窗口") && !received.contains("prepare"));
    rig.closing.cancel();
    let ended = async { while stream.next().await.is_some() {} };
    tokio::time::timeout(Duration::from_secs(5), ended)
        .await
        .expect("服务关闭时视图随之结束");
}

#[tokio::test(flavor = "multi_thread")]
async fn letters_arriving_one_after_another_are_still_limited() {
    let rig = rig().await;
    rig.write("t", "[]");
    for round in 0..12 {
        let feed = rig.feed();
        let letter = rig.submit_as(
            "t",
            json!({ "message": message(&format!("a{round}"), "assistant"), "trigger": "reply" }),
        );
        rig.core.topics.submit(letter).await.unwrap();
        let Some(prepare) = rig.asked_within("t", 100).await else {
            break;
        };
        rig.answer(&prepare, Value::Null).await;
        feed.send(Ok(DONE.to_vec())).await.unwrap();
        rig.until(prepare["id"].as_str().unwrap(), Phase::Completed)
            .await;
        // 话题回到空闲（所有者退出）后，下一封信才到。
        rig.wait("记录清空", || rig.records() == 0).await;
        tokio::time::sleep(Duration::from_millis(30)).await;
    }
    let requests = rig.backend.requests.lock().len();
    assert!(
        requests <= 8,
        "没有用户参与时最多连续 8 轮，实际 {requests} 轮"
    );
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
    rig.wait("检查点", || {
        Store::new(dir.clone())
            .load_all()
            .0
            .iter()
            .any(|r| r.reply.as_ref().is_some_and(|r| r.message.is_some()))
    })
    .await;
    // 记录文件被其他程序占用：之后的记录写入都失败。
    let file = Store::new(dir.clone()).path(&topic("t"));
    let held = std::fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(file)
        .unwrap();
    send_all(&feed, &["，后一半"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(rig.history("t")[1]["content"], "写到一半，后一半");
    // 记录还没来得及重写，进程就被杀掉。
    rig.restart();
    tokio::time::sleep(Duration::from_millis(1200)).await;
    let after = rig.history("t")[1].clone();
    drop(held);
    assert_eq!(
        after["content"], "写到一半，后一半",
        "已保存的完整回复被旧检查点覆盖"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_nobody_prepares_or_prepares_wrongly_pauses_the_topic() {
    let rig = rig().await;
    rig.write("t", "[]");
    rig.send("t", "u1").await;
    let first = rig.asked("t").await;
    rig.wait("超时暂停", || {
        rig.queue("t")["paused"] == "请求组装超时：主进程没有给出所需的材料"
    })
    .await;
    assert!(rig.asked_within("t", 5).await.is_none());
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let second = rig.asked("t").await;
    assert_ne!(first["id"], second["id"]);
    // 答复的条数与所要的对不上。
    rig.materials(&second, json!({ "materials": [] }))
        .await
        .unwrap();
    rig.wait("说明原因", || {
        rig.queue("t")["paused"] == "主进程给出的材料与请求不对应"
    })
    .await;
    // 设置里的服务器地址无效：材料到了也发不出去。
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let third = rig.asked("t").await;
    rig.settings(json!({ "vcpServerUrl": "ftp://x" }));
    rig.materials(&third, json!({ "materials": [{ "expanded": EXPANDED }] }))
        .await
        .unwrap();
    rig.wait("说明原因", || {
        rig.queue("t")["paused"]
            .as_str()
            .is_some_and(|reason| reason.contains("服务器地址"))
    })
    .await;
    assert_eq!(
        (rig.ids("t"), rig.backend.requests.lock().len()),
        (vec!["u1".to_owned()], 0)
    );
}

fn changes(frame: &Value) -> Vec<Value> {
    frame["changes"].as_array().cloned().unwrap_or_default()
}

#[tokio::test(flavor = "multi_thread")]
async fn other_writers_change_history_through_the_topic() {
    let rig = rig().await;
    let old = r#"{ "a": 1e2, "id": "m0",   "z": 1.0 }"#;
    rig.write(
        "t",
        &format!(r#"[{old},{{"id":"m1","role":"user","content":"旧"}},{{"id":"m2"}}]"#),
    );
    let mut window = Cursor::new(Scope::Topics(vec![topic("t")]));
    rig.frame(&mut window);
    // 按标识改一条、删一条；不存在的标识不算错。
    let edited = json!({ "id": "m1", "role": "user", "content": "新" });
    let revision = rig
        .edit("t", json!({ "upsert": [edited], "remove": ["m2", "nope"] }))
        .await
        .unwrap();
    assert_eq!(
        (rig.ids("t"), &rig.history("t")[1]["content"]),
        (vec!["m0".to_owned(), "m1".to_owned()], &json!("新"))
    );
    assert!(
        std::fs::read_to_string(rig.path("t"))
            .unwrap()
            .contains(old),
        "没改的消息保持原始字节"
    );
    assert_eq!(revision, rig.revision("t"));
    assert_eq!(
        changes(&rig.frame(&mut window)),
        [
            json!({ "topic": topic("t"), "remove": ["m2"] }),
            json!({ "topic": topic("t"), "upsert": edited, "after": null, "ordinal": 1 })
        ]
    );
    // 没有的消息插在指定位置。
    rig.edit("t", json!({ "upsert": [{ "id": "n1" }], "after": "m0" }))
        .await
        .unwrap();
    assert_eq!(rig.ids("t"), ["m0", "n1", "m1"]);
    let inserted = changes(&rig.frame(&mut window));
    assert_eq!(
        (&inserted[0]["after"], &inserted[0]["ordinal"]),
        (&json!("m0"), &json!(1))
    );
    // 整体替换：版本不符就拒绝，什么都不改。
    let all = json!([{ "a": 100, "id": "m0", "z": 1 }, { "id": "x" }]);
    let stale = rig
        .edit("t", json!({ "expect": revision, "replace": all }))
        .await;
    assert!(matches!(stale, Err(ref err) if err.is_conflict()));
    assert_eq!(rig.ids("t"), ["m0", "n1", "m1"]);
    let current = rig.edit("t", json!({})).await.unwrap();
    assert_eq!(current, rig.revision("t"));
    let replaced = rig
        .edit("t", json!({ "expect": current, "replace": all }))
        .await
        .unwrap();
    assert_eq!(
        (rig.ids("t"), &replaced),
        (vec!["m0".to_owned(), "x".to_owned()], &rig.revision("t"))
    );
    assert!(
        std::fs::read_to_string(rig.path("t"))
            .unwrap()
            .contains(old),
        "内容没变的消息沿用原来的字节"
    );
    assert_eq!(
        changes(&rig.frame(&mut window)),
        [json!({ "topic": topic("t"), "reread": true })]
    );
    // 没有改动的替换不重写文件，也不惊动窗口。
    assert_eq!(
        rig.edit("t", json!({ "replace": all })).await.unwrap(),
        replaced
    );
    assert!(rig.frame(&mut window).is_null());
    assert!(matches!(
        rig.edit("gone", json!({ "remove": ["m0"] })).await,
        Err(ServiceError::NotFound(_))
    ));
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
    rig.edit(
        "t",
        json!({ "replace": [{ "id": "summary" }, rig.history("t")[2]] }),
    )
    .await
    .unwrap();
    rig.answer(&prepare, Value::Null).await;
    let id = prepare["id"].as_str().unwrap();
    send_all(&feed, &["答"]).await;
    rig.until(id, Phase::Streaming).await;
    for refused in [
        json!({ "replace": [] }),
        json!({ "remove": ["u1"] }),
        json!({ "remove": [id] }),
        json!({ "upsert": [{ "id": id }] }),
    ] {
        assert!(matches!(rig.edit("t", refused).await, Err(ref err) if err.is_conflict()));
    }
    // 其他消息照常可改可删，与回复互不覆盖。
    rig.edit("t", json!({ "upsert": [{ "id": "u1", "role": "user", "content": "改过的提问" }, { "id": "note" }] })).await.unwrap();
    rig.edit("t", json!({ "remove": ["summary"] }))
        .await
        .unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(id, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", id, "note"]);
    assert_eq!(
        (
            &rig.history("t")[0]["content"],
            &rig.history("t")[1]["content"]
        ),
        (&json!("改过的提问"), &json!("答"))
    );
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
    rig.core.topics.stop(&topic("t"), QUICK).await.unwrap();
    rig.until(&id, Phase::Retracted).await;
    assert_eq!(rig.ids("t"), ["m0"], "回复不保存，提问也从历史里拿掉");
    let returned: Vec<_> = rig.queue("t")["returned"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["message"]["id"].clone())
        .collect();
    assert_eq!(returned, ["u1", "u2"], "提问在前，排队的在后");
    let frame = rig.frame(&mut window);
    assert!(changes(&frame).contains(&json!({ "topic": topic("t"), "remove": ["u1"] })));
    assert_eq!(frame["turns"][0]["phase"], "retracted");
    assert_eq!(frame["turns"][0]["entryId"], asked);
    assert_eq!(frame["turns"][0]["questionId"], "u1");
    assert!(frame["turns"][0]["questionAgeMs"].is_u64());
    rig.wait("停止通知", || {
        rig.backend
            .interrupts
            .lock()
            .iter()
            .any(|notice| notice["requestId"] == id.as_str())
    })
    .await;
    rig.core
        .topics
        .confirm_returned(&topic("t"), vec![asked, waiting])
        .await
        .unwrap();
    rig.wait("记录清空", || rig.records() == 0).await;
    // 重新回复没有可以放回输入框的提问：照常停止，留下已收到的部分。
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "removeFrom": "m0", "trigger": "reply" })))
        .await
        .unwrap();
    let again = rig.dispatch("t").await;
    send_all(&second, &["半句"]).await;
    rig.until(&again, Phase::Streaming).await;
    rig.core.topics.stop(&topic("t"), QUICK).await.unwrap();
    rig.until(&again, Phase::Cancelled).await;
    assert_eq!(
        (rig.ids("t"), &rig.history("t")[0]["content"]),
        (vec![again.clone()], &json!("半句"))
    );
    // 回复已经结束后才到的撤回什么都不动。
    rig.core.topics.stop(&topic("t"), QUICK).await.unwrap();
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
    assert_eq!(
        (
            &saved["content"],
            &saved["finishReason"],
            &saved["contextUsage"]["inputTokens"]
        ),
        (&json!("整段回复"), &json!("completed"), &json!(12))
    );
    assert_eq!(rig.backend.requests.lock()[0]["stream"], false);
}

/// 把窗口这条连接接下来的帧里某条回复的内容攒起来，直到 `done` 满意。
async fn watch(
    rig: &Rig,
    cursor: &mut Cursor,
    id: &str,
    seen: &mut Vec<Value>,
    done: impl Fn(&[Value]) -> bool,
) {
    for _ in 0..400 {
        let frame = rig.frame(cursor);
        seen.extend(
            frame["turns"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|turn| turn["id"] == id)
                .cloned(),
        );
        if done(seen) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("等不到视图里的内容：{seen:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn windows_get_the_usage_of_each_request_its_input_audit_and_the_checkpoint_notice() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    let (mut host, mut window) = (
        Cursor::new(Scope::Host),
        Cursor::new(Scope::Topics(vec![topic("t")])),
    );
    rig.frame(&mut window);
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    let line = |line: Value| format!("data: {line}\n\n").into_bytes();
    let has =
        |key: &'static str| move |seen: &[Value]| seen.iter().any(|turn| turn.get(key).is_some());
    let checkpoint = json!({ "tokensBefore": 9000, "tokensAfter": 3000, "triggerTokens": 8000,
        "tokenParts": { "system": 1000, "archive": 500, "retained": 1200, "tail": 300 } });
    let audit = json!({ "items": [{ "kind": "system", "count": 1, "chars": 40, "tokensEstimate": 12 }, { "kind": "tool", "round": 1, "name": "Search" }] });
    let mut seen = vec![];

    // 正文之前的存档通知：窗口当时就知道，这还不算开始生成。
    feed.send(Ok(line(json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": null }], "vcp_checkpoint": checkpoint })))).await.unwrap();
    watch(&rig, &mut window, &id, &mut seen, has("checkpoint")).await;
    assert_eq!(seen.last().unwrap()["checkpoint"], checkpoint);
    assert_eq!(rig.core.topics.views().phase(&id), Some(Phase::Waiting));

    // 第一次请求的用量在工具执行之前就到了窗口，带着输入来源明细。
    feed.send(Ok(text("查一下"))).await.unwrap();
    feed.send(Ok(line(json!({ "choices": [{ "delta": {}, "finish_reason": "tool_calls" }],
        "usage": { "prompt_tokens": 3100, "completion_tokens": 20 }, "vcp_input_audit": audit, "vcp_private": "不外传" })))).await.unwrap();
    seen.clear();
    watch(&rig, &mut window, &id, &mut seen, has("usage")).await;
    let turn = seen.last().unwrap();
    assert_eq!(
        turn["usage"],
        json!({ "inputTokens": 3100, "outputTokens": 20, "at": 3 })
    );
    assert_eq!(turn["inputAudit"], audit);
    assert!(
        turn.get("checkpoint").is_none() && turn.get("vcp_private").is_none(),
        "看过的不再给，也不是整片转发"
    );

    // 第二次请求：只给新的用量；这次没有明细，上一次的不重复给。
    feed.send(Ok(text("查到了"))).await.unwrap();
    feed.send(Ok(line(json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }], "usage": { "prompt_tokens": 3400, "completion_tokens": 8 } })))).await.unwrap();
    seen.clear();
    watch(&rig, &mut window, &id, &mut seen, has("usage")).await;
    assert_eq!(
        seen.last().unwrap()["usage"],
        json!({ "inputTokens": 3400, "outputTokens": 8, "at": 6 })
    );
    assert!(seen
        .iter()
        .all(|turn| turn.get("inputAudit").is_none() && turn.get("checkpoint").is_none()));

    // 中途才订阅的窗口：一帧里拿到存档通知与最新一次请求的用量，没有已经过时的明细。
    let late = rig.frame(&mut Cursor::new(Scope::Topics(vec![topic("t")])));
    let late = &late["turns"][0];
    assert_eq!(
        (
            &late["checkpoint"],
            &late["usage"]["inputTokens"],
            late.get("inputAudit")
        ),
        (&checkpoint, &json!(3400), None)
    );
    assert_eq!(late["append"][0]["text"], "查一下查到了");

    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let frame = rig.frame(&mut host);
    let settled = frame["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|turn| turn["id"] == id.as_str())
        .unwrap()["settled"]
        .clone();
    assert_eq!(
        settled["pressure"],
        json!({ "usage": { "inputTokens": 3400, "outputTokens": 8 }, "checkpoint": checkpoint })
    );
    let saved = rig.history("t")[1].to_string();
    assert!(
        !saved.contains("tokensBefore")
            && !saved.contains("inputAudit")
            && !saved.contains("pressure"),
        "不进历史：{saved}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_host_learns_how_a_reply_ended_and_windows_see_reasoning() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    let (mut host, mut window) = (
        Cursor::new(Scope::Host),
        Cursor::new(Scope::Topics(vec![topic("t")])),
    );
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
        feed.send(Ok(format!("data: {line}\n\n").into_bytes()))
            .await
            .unwrap();
    }
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let turn = |frame: &Value| {
        frame["turns"]
            .as_array()
            .unwrap()
            .iter()
            .find(|turn| turn["id"] == id.as_str())
            .unwrap()
            .clone()
    };
    let settled = turn(&rig.frame(&mut host))["settled"].clone();
    assert_eq!(
        settled["usage"],
        json!({ "inputTokens": 10, "outputTokens": 3, "totalTokens": 13, "cachedInputTokens": 4 }),
        "只算第一轮"
    );
    assert_eq!(
        settled["lastUsage"],
        json!({ "inputTokens": 30, "outputTokens": 5, "totalTokens": 35 })
    );
    assert_eq!(
        (&settled["finishReason"], &settled["model"]),
        (&json!("stop"), &json!("m-1"))
    );
    assert_eq!(settled["message"], rig.history("t")[1]);
    let seen = turn(&rig.frame(&mut window));
    assert!(seen.get("settled").is_none(), "窗口不需要这些");
    assert_eq!(
        seen["append"],
        json!([{ "part": 0, "reasoning": "先想一想" }, { "part": 1, "text": "答续" }])
    );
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
    rig.wait("检查点", || {
        Store::new(dir.clone())
            .load_all()
            .0
            .iter()
            .any(|r| r.reply.as_ref().is_some_and(|r| r.message.is_some()))
    })
    .await;
    rig.core.topics.crash(&topic("t"));
    rig.wait("补存", || rig.ids("t") == ["u1", &id]).await;
    assert!(rig.history("t")[1]["content"]
        .as_str()
        .unwrap()
        .starts_with("写到一半"));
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
    rig.wait("暂停", || rig.queue("t2")["paused"].is_string())
        .await;
    rig.until(lost["id"].as_str().unwrap(), Phase::Failed).await;
    rig.core.topics.resume(&topic("t2")).await.unwrap();
    assert_eq!(rig.asked("t2").await["answers"], "u3");
    // 接管后又终止的，等下一条命令再接管。
    rig.core.topics.crash(&topic("t2"));
    let mut tries = 0;
    while rig
        .core
        .topics
        .confirm_returned(&topic("t2"), vec![])
        .await
        .is_err()
    {
        tries += 1;
        assert!(tries < 500, "话题一直拒绝命令");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    rig.wait("排队还在", || rig.queue("t2")["paused"].is_string())
        .await;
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
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "message": picture("u2", "old") })))
        .await
        .unwrap();
    let waiting = rig.core.topics.waiting(None).await.unwrap();
    let listed: Value = serde_json::from_str(waiting[0].get()).unwrap();
    assert_eq!(
        (
            waiting.len(),
            &listed["state"],
            &listed["message"],
            &listed["topic"]
        ),
        (
            1,
            &json!("queued"),
            &picture("u2", "old"),
            &json!(topic("t"))
        )
    );
    assert!(rig
        .core
        .topics
        .waiting(Some(&topic("elsewhere")))
        .await
        .unwrap()
        .is_empty());
    // 附件在排队期间被编辑：入场的是改过的那份。
    rig.edit("t", json!({ "upsert": [picture("u2", "new")] }))
        .await
        .unwrap();
    assert_eq!(rig.ids("t"), ["u1"], "还没入场的消息不因此进历史");
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let two = rig.dispatch("t").await;
    assert_eq!(rig.history("t")[2]["attachments"][0]["hash"], "new");
    // 已入场的同一条消息，同一个命令改的是历史。
    rig.edit("t", json!({ "upsert": [picture("u2", "newer")] }))
        .await
        .unwrap();
    assert_eq!(rig.history("t")[2]["attachments"][0]["hash"], "newer");
    // 待退回的也一样。
    rig.core
        .topics
        .submit(rig.submit_as("t", json!({ "message": picture("u3", "old") })))
        .await
        .unwrap();
    rig.core.topics.stop(&topic("t"), None).await.unwrap();
    rig.until(&two, Phase::Cancelled).await;
    rig.edit("t", json!({ "upsert": [picture("u3", "new")] }))
        .await
        .unwrap();
    assert_eq!(
        rig.queue("t")["returned"][0]["message"],
        picture("u3", "new")
    );
    let waiting = rig.core.topics.waiting(Some(&topic("t"))).await.unwrap();
    assert!(waiting[0].get().contains(r#""state":"returned""#));
    drop(second);
}

#[tokio::test(flavor = "multi_thread")]
async fn options_stay_with_the_entry_and_come_back_when_the_request_is_prepared() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    let side = json!({ "model": "m-2", "systemPromptAppend": "口语一点" });
    let submit = |rig: &Rig, id: &str, options: Value| {
        rig.submit_as(
            "t",
            json!({ "message": message(id, "user"), "options": options }),
        )
    };
    for wrong in [
        json!("m-2"),
        json!(["m-2"]),
        json!({ "blob": "x".repeat(70 * 1024) }),
    ] {
        assert!(matches!(
            rig.core.topics.submit(submit(&rig, "u0", wrong)).await,
            Err(ServiceError::InvalidRequest(_))
        ));
    }
    rig.core
        .topics
        .submit(submit(&rig, "u1", side.clone()))
        .await
        .unwrap();
    let first = rig.asked("t").await;
    assert_eq!(
        (&first["answers"], &first["options"]),
        (&json!("u1"), &side)
    );
    // 进程重启：没发出的请求带着原来的参数重来。
    rig.restart();
    rig.wait("暂停", || rig.queue("t")["paused"].is_string())
        .await;
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let second = rig.asked("t").await;
    assert_eq!(
        (&second["answers"], &second["options"]),
        (&json!("u1"), &side)
    );
    let feed = rig.feed();
    rig.answer(&second, Value::Null).await;
    send_all(&feed, &["一半"]).await;
    rig.until(second["id"].as_str().unwrap(), Phase::Streaming)
        .await;
    // 排在后面的各带各的，没给的就是没有；再重启一次，排队里的也都还在。
    rig.core
        .topics
        .submit(submit(&rig, "u2", json!({ "model": "m-3" })))
        .await
        .unwrap();
    rig.send("t", "u3").await;
    rig.restart();
    rig.wait("暂停", || rig.queue("t")["paused"].is_string())
        .await;
    rig.core.topics.resume(&topic("t")).await.unwrap();
    for (id, options) in [("u2", json!({ "model": "m-3" })), ("u3", Value::Null)] {
        let feed = rig.feed();
        let prepare = rig.asked("t").await;
        assert_eq!(
            (&prepare["answers"], &prepare["options"]),
            (&json!(id), &options)
        );
        rig.answer(&prepare, Value::Null).await;
        feed.send(Ok(DONE.to_vec())).await.unwrap();
        rig.until(prepare["id"].as_str().unwrap(), Phase::Completed)
            .await;
    }
    assert!(
        rig.backend
            .requests
            .lock()
            .iter()
            .all(|request| request.get("options").is_none()),
        "核心不把它放进请求"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn discarding_a_topic_stops_its_reply_and_forgets_everything() {
    let mut rig = rig().await;
    rig.write("t", r#"[{"id":"m0"}]"#);
    rig.write("t2", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["一半"]).await;
    rig.until(&id, Phase::Streaming).await;
    rig.send("t", "u2").await;
    // 另一个话题停在组装请求上，还有待退回的消息。
    rig.send("t2", "u3").await;
    let pending = rig.asked("t2").await;
    rig.send("t2", "u4").await;
    rig.core.topics.stop(&topic("t2"), QUICK).await.unwrap();
    rig.send("t2", "u5").await;
    let again = rig.asked("t2").await;
    assert_eq!(rig.queue("t2")["returned"].as_array().unwrap().len(), 2);

    let base = serve(command_routes().with_state(rig.core.clone())).await;
    let client = reqwest::Client::builder().no_proxy().build().unwrap();
    for topic_id in ["t", "t2", "t", "never"] {
        let request = client
            .post(format!("{base}/v1/chat/discard"))
            .header("content-type", "application/json")
            .body(json!({ "topic": topic(topic_id) }).to_string());
        assert_eq!(
            request.send().await.unwrap().status(),
            200,
            "可以重复调用，没有事务的话题也不算错"
        );
    }
    assert_eq!(rig.core.topics.views().phase(&id), Some(Phase::Cancelled));
    assert_eq!(rig.ids("t"), ["m0", "u1"], "回复不保存，排队的不入场");
    for topic_id in ["t", "t2"] {
        assert_eq!(
            rig.queue(topic_id),
            json!({ "topic": topic(topic_id), "queue": [], "returned": [], "paused": null })
        );
    }
    assert!(rig.core.topics.waiting(None).await.unwrap().is_empty());
    assert_eq!(rig.records(), 0);
    assert!(!rig.path("never").parent().unwrap().exists());
    rig.wait("停止通知", || {
        rig.backend
            .interrupts
            .lock()
            .iter()
            .any(|notice| notice["requestId"] == id.as_str())
    })
    .await;
    // 主进程迟到的答复不再发出请求。
    assert!(rig.asked_within("t2", 5).await.is_none());
    for late in [&pending, &again] {
        let answer = json!({ "topic": late["topic"], "id": late["id"], "error": "迟到" });
        assert!(matches!(
            rig.core
                .topics
                .prepared(serde_json::from_value(answer).unwrap())
                .await,
            Err(ServiceError::Conflict(_))
        ));
    }
    drop(feed);
    // 重启后什么都不回来；目录删掉之后也不重建。
    std::fs::remove_dir_all(rig.path("t").parent().unwrap()).unwrap();
    rig.restart();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        (rig.ids("t2"), rig.backend.requests.lock().len()),
        (vec!["u5".to_owned()], 1)
    );
    let idle = json!({ "topic": topic("t2"), "queue": [], "returned": [], "paused": null });
    assert!(rig.queue("t2") == idle && !rig.path("t").parent().unwrap().exists());
    // 没有删除的话题照常可用。
    rig.send("t2", "u6").await;
    assert_eq!(rig.asked("t2").await["answers"], "u6");
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_while_the_context_is_being_compressed_loses_nothing() {
    let rig = rig().await;
    let over = json!({ "base": 90, "limit": 100 });
    let long = LONG;
    // 一、没有别的消息在等：接续的请求还没发出就被停止。
    rig.write("t", "[]");
    let feed = rig.feed();
    let options = json!({ "model": "m-2" });
    rig.core
        .topics
        .submit(rig.submit_as(
            "t",
            json!({ "message": message("u1", "user"), "options": options }),
        ))
        .await
        .unwrap();
    let one = rig.asked("t").await;
    rig.answer(&one, over.clone()).await;
    send_all(&feed, &[long, RECEIPT]).await;
    drop(feed);
    let mut next = Value::Null;
    rig.wait("接续", || {
        next = rig
            .asks("t")
            .filter(|ask| ask["continuation"] == true)
            .unwrap_or_default();
        !next.is_null()
    })
    .await;
    assert_eq!(
        (&next["compress"], &next["options"]),
        (&json!(true), &options),
        "接续沿用原任务的参数"
    );
    let waiting = rig.send("t", "u2").await;
    rig.core.topics.stop(&topic("t"), None).await.unwrap();
    let (one, next_id) = (one["id"].as_str().unwrap(), next["id"].as_str().unwrap());
    assert_eq!(
        rig.core.topics.views().phase(next_id),
        Some(Phase::Cancelled)
    );
    assert_eq!(
        rig.ids("t"),
        ["u1", one],
        "已完成的部分留着，不添一条空的回复"
    );
    let saved = rig.history("t")[1].clone();
    assert!(
        saved["content"].as_str().unwrap().starts_with(long)
            && saved["finishReason"] == "completed"
    );
    let queue = rig.queue("t");
    assert_eq!(
        (
            &queue["queue"],
            &queue["paused"],
            &queue["returned"][0]["messageId"]
        ),
        (&json!([]), &Value::Null, &json!("u2"))
    );
    // 主进程压缩完才来答复：这条回复已经不需要了。
    let late =
        serde_json::from_value(json!({ "topic": next["topic"], "id": next_id, "error": "迟到" }))
            .unwrap();
    assert!(matches!(
        rig.core.topics.prepared(late).await,
        Err(ServiceError::Conflict(_))
    ));
    rig.core
        .topics
        .confirm_returned(&topic("t"), vec![waiting])
        .await
        .unwrap();
    rig.wait("记录清空", || rig.records() == 0).await;
    // 之后照常使用，不再带着接续与压缩的标记。
    rig.send("t", "u3").await;
    let after = rig.asked("t").await;
    assert_eq!(
        (
            &after["answers"],
            &after["continuation"],
            &after["compress"]
        ),
        (&json!("u3"), &json!(false), &json!(false))
    );
    assert_eq!(rig.ids("t"), ["u1", one, "u3"]);
    rig.core.topics.discard(&topic("t")).await.unwrap();

    // 二、有消息在工具返回处接手，同样要先压缩：撤回的是这条消息，被接手的任务已做的部分还在。
    rig.write("k", "[]");
    let feed = rig.feed();
    rig.send("k", "u1").await;
    let one = rig.asked("k").await;
    rig.answer(&one, over).await;
    let one = one["id"].as_str().unwrap();
    let taken = rig.send("k", "u2").await;
    send_all(&feed, &[long, RECEIPT]).await;
    drop(feed);
    let mut next = Value::Null;
    rig.wait("接手", || {
        next = rig
            .asks("k")
            .filter(|ask| ask["answers"] == "u2")
            .unwrap_or_default();
        !next.is_null()
    })
    .await;
    assert_eq!(
        (&next["continuation"], &next["compress"]),
        (&json!(false), &json!(true))
    );
    assert_eq!(rig.ids("k"), ["u1", one, "u2"]);
    rig.core.topics.stop(&topic("k"), QUICK).await.unwrap();
    assert_eq!(
        rig.core.topics.views().phase(next["id"].as_str().unwrap()),
        Some(Phase::Retracted)
    );
    assert_eq!(rig.ids("k"), ["u1", one]);
    assert!(rig.history("k")[1]["content"]
        .as_str()
        .unwrap()
        .starts_with(long));
    let queue = rig.queue("k");
    assert_eq!(
        (
            &queue["queue"],
            &queue["paused"],
            &queue["returned"][0]["message"]["id"]
        ),
        (&json!([]), &Value::Null, &json!("u2"))
    );
    rig.core
        .topics
        .confirm_returned(&topic("k"), vec![taken])
        .await
        .unwrap();
    rig.wait("记录清空", || rig.records() == 0).await;
    assert_eq!(
        rig.backend.requests.lock().len(),
        2,
        "两次停止之后都没有再发请求"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_saved_reply_carries_the_usage_anchor_from_the_prepared_request() {
    let rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "u1").await;
    // 请求发出时历史里只有那条提问，估算是 5；预算没有用完。
    let id = rig
        .dispatch_with("t", json!({ "base": 10, "limit": 100000 }))
        .await;
    let usage = json!({ "choices": [{ "delta": {}, "finish_reason": "stop" }], "usage": { "prompt_tokens": 12, "completion_tokens": 4, "total_tokens": 16 } });
    send_all(&first, &["答"]).await;
    first
        .send(Ok(format!("data: {usage}\n\n").into_bytes()))
        .await
        .unwrap();
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    // 预算只用来决定何时中止并压缩，不进消息。
    assert_eq!(
        rig.history("t")[1]["contextUsage"],
        json!({ "inputTokens": 12, "outputTokens": 4, "prefixEstimate": 5 })
    );
    // 没有完成的回复不留用量：它不能当作上下文估算的依据。
    rig.send("t", "u2").await;
    let stopped = rig
        .dispatch_with("t", json!({ "base": 10, "limit": 100000 }))
        .await;
    send_all(&second, &["半"]).await;
    second
        .send(Ok(format!("data: {usage}\n\n").into_bytes()))
        .await
        .unwrap();
    rig.until(&stopped, Phase::Streaming).await;
    rig.core.topics.stop(&topic("t"), None).await.unwrap();
    rig.until(&stopped, Phase::Cancelled).await;
    assert!(rig.history("t")[3].get("contextUsage").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn handoff_notices_reach_the_backend_in_the_order_they_were_decided() {
    let rig = rig().await;
    rig.write("t", "[]");
    rig.backend.handoff.store(true, Ordering::Relaxed);
    // 预约在后端处理得慢：各发各的话，撤销会先到。
    rig.backend.slow_prepare.store(150, Ordering::Relaxed);
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["开头"]).await;
    rig.until(&id, Phase::Streaming).await;
    for waiting in ["u2", "u3"] {
        let entry = rig.send("t", waiting).await;
        rig.core.topics.withdraw(&topic("t"), entry).await.unwrap();
    }
    rig.wait("四个通知", || rig.backend.interrupts.lock().len() == 4)
        .await;
    let notices = rig.backend.interrupts.lock().clone();
    let column = |key: &str| {
        notices
            .iter()
            .map(|notice| notice[key].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(column("revision"), [1, 2, 3, 4]);
    assert_eq!(
        column("action"),
        [
            "prepare_handoff",
            "cancel_handoff",
            "prepare_handoff",
            "cancel_handoff"
        ]
    );
    let tokens = column("handoffId");
    assert!(
        tokens[0] == tokens[1] && tokens[2] == tokens[3] && tokens[0] != tokens[2],
        "撤销的是它对应的那次预约"
    );
    // 中止不走这条队列，照旧立刻发出。
    rig.core.topics.stop(&topic("t"), None).await.unwrap();
    rig.wait("中止", || {
        rig.backend
            .interrupts
            .lock()
            .iter()
            .any(|notice| notice.get("action").is_none() && notice["requestId"] == id.as_str())
    })
    .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn replacing_from_a_message_that_is_gone_is_refused() {
    let mut rig = rig().await;
    rig.write("t", r#"[{"id":"u1"},{"id":"old"}]"#);
    let gone = |result: ServiceResult<Submitted>| matches!(result, Err(ServiceError::Conflict(reason)) if reason.contains("不在历史里"));
    // 空闲时当场拒绝：不接着回复，也不把消息接在别处。
    assert!(gone(
        rig.core
            .topics
            .submit(rig.submit_as("t", json!({ "removeFrom": "nope", "trigger": "reply" })))
            .await
    ));
    assert!(gone(
        rig.core
            .topics
            .submit(rig.submit_as(
                "t",
                json!({ "removeFrom": "nope", "message": message("u2", "user") })
            ))
            .await
    ));
    assert_eq!(
        (rig.ids("t"), rig.records()),
        (vec!["u1".to_owned(), "old".to_owned()], 0)
    );
    assert!(rig.asked_within("t", 5).await.is_none());
    // 同一次“重新回复”点了两下：第二下排队，轮到它时目标已被第一下换掉。
    let (first, second) = (rig.feed(), rig.feed());
    let regenerate =
        |rig: &Rig| rig.submit_as("t", json!({ "removeFrom": "old", "trigger": "reply" }));
    rig.core.topics.submit(regenerate(&rig)).await.unwrap();
    let one = rig.dispatch("t").await;
    let twice = rig
        .core
        .topics
        .submit(regenerate(&rig))
        .await
        .unwrap()
        .id
        .unwrap();
    rig.send("t", "u2").await;
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    rig.wait("说明原因", || {
        rig.queue("t")["paused"]
            .as_str()
            .is_some_and(|reason| reason.contains("不在历史里"))
    })
    .await;
    assert_eq!(
        (rig.ids("t"), rig.backend.requests.lock().len()),
        (vec!["u1".to_owned(), one.clone()], 1),
        "没有第二次回复"
    );
    assert_eq!(
        rig.queue("t")["queue"].as_array().unwrap().len(),
        2,
        "后面的消息还在"
    );
    rig.core.topics.withdraw(&topic("t"), twice).await.unwrap();
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let two = rig.dispatch("t").await;
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&two, Phase::Completed).await;
    assert_eq!(rig.ids("t"), ["u1", &one, "u2", &two]);
    // 已经入场的消息带着同样的替换再提交一次（重发）：目标早已换掉，不算错，也不再回复。
    rig.write("e", r#"[{"id":"u1"},{"id":"old"}]"#);
    let third = rig.feed();
    let resend = |rig: &Rig| {
        rig.submit_as(
            "e",
            json!({ "removeFrom": "old", "message": message("u1b", "user") }),
        )
    };
    rig.core.topics.submit(resend(&rig)).await.unwrap();
    let three = rig.dispatch("e").await;
    third.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&three, Phase::Completed).await;
    rig.wait("记录清空", || rig.records() == 0).await;
    rig.core.topics.submit(resend(&rig)).await.unwrap();
    assert!(rig.asked_within("e", 20).await.is_none());
    assert_eq!(rig.ids("e"), ["u1", "u1b", &three]);
    // 上次运行留下的意图可能已经移除过，重来时不因此卡住。
    rig.wait("记录清空", || rig.records() == 0).await;
    rig.write("r", r#"[{"id":"u1"}]"#);
    let left = Entry {
        id: "e1".into(),
        message: None,
        remove_from: Some("old".into()),
        trigger: Trigger::Reply,
        prompt: None,
        continuation: false,
        compress: false,
        answers: None,
        takeover: false,
        preview: None,
        options: None,
        speakers: None,
        remove: None,
        opening: None,
        unless_sent: false,
    };
    let store = Store::new(rig.dir.path().join("databases/chat_core"));
    store
        .save(&Record {
            queue: vec![left],
            ..Record::new(topic("r"))
        })
        .unwrap();
    rig.restart();
    rig.wait("暂停", || rig.queue("r")["paused"].is_string())
        .await;
    rig.core.topics.resume(&topic("r")).await.unwrap();
    assert!(rig.asked("r").await["id"].is_string());
}

/// 重新回复：旧回复和它后面的内容留到请求真正发出时才换掉；发不出去就原样留着。
#[tokio::test(flavor = "multi_thread")]
async fn a_regenerate_that_cannot_be_prepared_keeps_the_old_reply() {
    let rig = rig().await;
    rig.write("t", r#"[{"id":"u1","role":"user","content":"q"},{"id":"a1","role":"assistant","content":"old answer"},{"id":"u2","role":"user","content":"q2"},{"id":"a2","role":"assistant","content":"old answer 2"}]"#);
    let before = std::fs::read(rig.path("t")).unwrap();
    let mut window = Cursor::new(Scope::Topics(vec![topic("t")]));
    rig.frame(&mut window);
    let regenerate = || {
        rig.submit_as(
            "t",
            json!({ "removeFrom": "a1", "trigger": "reply", "immediate": true }),
        )
    };
    rig.core.topics.submit(regenerate()).await.unwrap();
    let prepare = rig.asked("t").await;
    // 组装方和窗口都得知将被换掉的是哪些；历史此时一个字节都没动。
    assert_eq!(prepare["replaces"], json!(["a1", "u2", "a2"]));
    let frame = rig.frame(&mut window);
    assert_eq!(
        (&frame["turns"][0]["replaces"], frame.get("changes")),
        (&json!(["a1", "u2", "a2"]), None)
    );
    rig.materials(&prepare, json!({ "error": "自动压缩失败" }))
        .await
        .unwrap();
    rig.wait("暂停", || rig.queue("t")["paused"] == "自动压缩失败")
        .await;
    assert_eq!(rig.backend.requests.lock().len(), 0);
    assert_eq!(std::fs::read(rig.path("t")).unwrap(), before);
    let frame = rig.frame(&mut window);
    assert_eq!(
        (&frame["turns"][0]["phase"], frame.get("changes")),
        (&json!("failed"), None)
    );
    // 组装超时同样不动历史。
    rig.core.topics.resume(&topic("t")).await.unwrap();
    rig.asked("t").await;
    rig.wait("超时暂停", || {
        rig.queue("t")["paused"] == "请求组装超时：主进程没有给出所需的材料"
    })
    .await;
    assert_eq!(std::fs::read(rig.path("t")).unwrap(), before);
    // 组装期间按停止：没有请求发出，旧回复留着，也不添“已中止”。
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let stopped = rig.asked("t").await;
    rig.core.topics.stop(&topic("t"), QUICK).await.unwrap();
    assert_eq!(
        rig.core
            .topics
            .views()
            .phase(stopped["id"].as_str().unwrap()),
        Some(Phase::Cancelled)
    );
    assert_eq!(std::fs::read(rig.path("t")).unwrap(), before);
    rig.wait("记录清空", || rig.records() == 0).await;
    // 请求发出、后端开始答复的那一刻才换掉，窗口随即得知。
    let feed = rig.feed();
    rig.core.topics.submit(regenerate()).await.unwrap();
    let id = rig.dispatch("t").await;
    rig.wait("换掉", || rig.ids("t") == ["u1"]).await;
    let removed = json!({ "topic": topic("t"), "remove": ["a1", "u2", "a2"] });
    rig.wait("窗口得知", || {
        changes(&rig.frame(&mut window)).contains(&removed)
    })
    .await;
    send_all(&feed, &["新回答"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(
        (rig.ids("t"), &rig.history("t")[1]["content"]),
        (vec!["u1".to_owned(), id.clone()], &json!("新回答"))
    );
}

/// 记下“已发出”之后、后端答复之前退出：没有凭据说明请求到了，旧消息原样留着，这项意图回到排队等用户继续。
#[tokio::test(flavor = "multi_thread")]
async fn a_regenerate_interrupted_at_the_moment_of_sending_keeps_the_old_messages() {
    let mut rig = rig().await;
    rig.write("t", r#"[{"id":"u1"},{"id":"a1"},{"id":"later"}]"#);
    let record: Record = serde_json::from_value(json!({
        "topic": topic("t"),
        "reply": { "id": "reply_x", "after": "later", "sent": true, "message": null, "replaced": ["a1", "later"],
            "entry": { "id": "e1", "message": null, "removeFrom": "a1", "trigger": "reply", "prompt": null } },
    }))
    .unwrap();
    Store::new(rig.dir.path().join("databases/chat_core"))
        .save(&record)
        .unwrap();
    rig.restart();
    rig.wait("排队暂停", || rig.queue("t")["paused"].is_string())
        .await;
    assert_eq!(
        (rig.ids("t"), rig.queue("t")["queue"][0]["id"].clone()),
        (
            vec!["u1".to_owned(), "a1".into(), "later".into()],
            json!("e1")
        )
    );
    assert_eq!(rig.backend.requests.lock().len(), 0);
    // 用户不要了：撤回这一项，历史一个字没动。
    rig.core
        .topics
        .withdraw(&topic("t"), "e1".into())
        .await
        .unwrap();
    rig.wait("记录清空", || rig.records() == 0).await;
    assert_eq!(rig.ids("t"), ["u1", "a1", "later"]);
}

/// 历史里有一条时间在未来的消息（时钟偏差、导入、手机同步）：提问排到它之后，回复也不早于提问。
#[tokio::test(flavor = "multi_thread")]
async fn a_reply_is_not_stamped_before_its_question() {
    let rig = rig().await;
    let future = crate::storage::now_ms() + 3_600_000;
    rig.write(
        "t",
        &format!(r#"[{{"id":"m0","role":"assistant","content":"x","timestamp":{future}}}]"#),
    );
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["好"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let history = rig.history("t");
    assert_eq!(rig.ids("t"), ["m0", "u1", &id]);
    let (question, reply) = (
        history[1]["timestamp"].as_i64().unwrap(),
        history[2]["timestamp"].as_i64().unwrap(),
    );
    assert!(
        question > future && reply > question,
        "reply {reply} is stamped before its question {question}"
    );
}

/// 入场写进了历史、记录还没来得及更新就退出：重启后排队暂停，这时按停止，
/// 已经在历史里的提问不再退回输入框。
#[tokio::test(flavor = "multi_thread")]
async fn stopping_after_a_crash_does_not_hand_back_a_message_already_in_history() {
    let mut rig = rig().await;
    rig.write(
        "t",
        r#"[{"id":"u1","role":"user","content":{"text":"你好"},"timestamp":1}]"#,
    );
    let record: Record = serde_json::from_value(json!({
        "topic": topic("t"),
        "queue": [
            { "id": "e1", "message": message("u1", "user"), "removeFrom": null, "trigger": "reply", "prompt": null },
            { "id": "e2", "message": message("u2", "user"), "removeFrom": null, "trigger": "reply", "prompt": null },
        ],
    }))
    .unwrap();
    Store::new(rig.dir.path().join("databases/chat_core"))
        .save(&record)
        .unwrap();
    rig.restart();
    rig.wait("暂停", || !rig.queue("t")["paused"].is_null())
        .await;
    rig.core.topics.stop(&topic("t"), QUICK).await.unwrap();
    let queue = rig.queue("t");
    assert_eq!(rig.ids("t"), ["u1"]);
    let returned: Vec<_> = queue["returned"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["messageId"].clone())
        .collect();
    assert_eq!(
        returned,
        ["u2"],
        "还没入场的照常退回，已在历史里的不退：{queue}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn whether_a_stop_takes_the_question_back_is_judged_by_the_cores_clock() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    rig.send("t", "u1").await;
    let one = rig.dispatch("t").await;
    send_all(&first, &["写了很久"]).await;
    rig.until(&one, Phase::Streaming).await;
    tokio::time::sleep(Duration::from_millis(120)).await;
    // 窗口说“100 毫秒内算刚发出”，而提问入场已不止这么久：按普通停止处理。
    rig.core
        .topics
        .stop(&topic("t"), Some(Duration::from_millis(100)))
        .await
        .unwrap();
    rig.until(&one, Phase::Cancelled).await;
    assert_eq!(
        (rig.ids("t"), &rig.history("t")[1]["content"]),
        (vec!["u1".to_owned(), one.clone()], &json!("写了很久"))
    );
    assert_eq!(rig.queue("t")["returned"], json!([]));
    // 重启之后不再撤回：入场时间只在当次运行里算数。
    rig.send("t", "u2").await;
    let two = rig.dispatch("t").await;
    send_all(&second, &["一半"]).await;
    let dir = rig.dir.path().join("databases/chat_core");
    rig.wait("检查点", || {
        Store::new(dir.clone())
            .load_all()
            .0
            .iter()
            .any(|r| r.reply.as_ref().is_some_and(|r| r.message.is_some()))
    })
    .await;
    rig.restart();
    rig.core.topics.stop(&topic("t"), QUICK).await.unwrap();
    rig.wait("补存", || rig.ids("t") == ["u1", &one, "u2", &two])
        .await;
    assert!(rig.queue("t")["returned"]
        .as_array()
        .is_none_or(Vec::is_empty));
}

/// 主进程等 15 秒没有答复就把草稿放回输入框，用户再发一次：同一个标识只算一次。
#[tokio::test(flavor = "multi_thread")]
async fn a_message_submitted_again_after_a_timeout_is_not_a_second_message() {
    let rig = rig().await;
    rig.write("t", "[]");
    let (first, second) = (rig.feed(), rig.feed());
    let resend = |id: &str| {
        rig.core
            .topics
            .submit(rig.submit_as("t", json!({ "message": message(id, "user") })))
    };
    let accepted = resend("u1").await.unwrap();
    assert_eq!(
        (
            accepted.message_id.as_deref(),
            accepted.replayed,
            accepted.queued
        ),
        (Some("u1"), false, false)
    );
    // 还在组装、正在回复：答复同一个排队项。
    assert_eq!(
        resend("u1").await.unwrap(),
        Submitted {
            replayed: true,
            queued: true,
            ..accepted.clone()
        }
    );
    let one = rig.dispatch("t").await;
    assert_eq!(resend("u1").await.unwrap().id, accepted.id);
    // 排队中。
    let queued = resend("u2").await.unwrap();
    assert_eq!((queued.replayed, queued.queued), (false, true));
    assert_eq!(
        resend("u2").await.unwrap(),
        Submitted {
            replayed: true,
            ..queued.clone()
        }
    );
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&one, Phase::Completed).await;
    let two = rig.dispatch("t").await;
    // 已有回复的、别的回复进行中而它早在历史里的：不排队，不再回复。
    let late = resend("u1").await.unwrap();
    assert_eq!((late.id, late.replayed), (None, true));
    assert_eq!(rig.queue("t")["queue"], json!([]));
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&two, Phase::Completed).await;
    rig.wait("记录清空", || rig.records() == 0).await;
    for id in ["u1", "u2"] {
        assert!(resend(id).await.unwrap().replayed);
    }
    assert!(rig.asked_within("t", 20).await.is_none());
    assert_eq!(
        (
            rig.ids("t"),
            rig.backend.requests.lock().len(),
            rig.records()
        ),
        (vec!["u1".to_owned(), one, "u2".to_owned(), two], 2, 0)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn an_idle_topic_can_be_held_and_submits_wait_for_it() {
    let rig = rig().await;
    for id in ["t", "busy", "moved"] {
        rig.write(id, "[]");
    }
    let later = |topic_id: &'static str, id: &'static str| {
        let (core, submit) = (
            rig.core.clone(),
            rig.submit_as(topic_id, json!({ "message": message(id, "user") })),
        );
        tokio::spawn(async move { core.topics.submit(submit).await })
    };
    // 有回复、排队或待退回消息的话题占不住。
    rig.send("busy", "u0").await;
    rig.asked("busy").await;
    assert!(matches!(
        rig.core.topics.hold(&topic("busy")).await,
        Err(ServiceError::Conflict(_))
    ));
    rig.core.topics.stop(&topic("busy"), QUICK).await.unwrap();
    assert!(
        matches!(
            rig.core.topics.hold(&topic("busy")).await,
            Err(ServiceError::Conflict(_))
        ),
        "还有待退回的消息"
    );
    // 占住期间来的提交等着：不拒绝，也不入场。
    let lease = rig.core.topics.hold(&topic("t")).await.unwrap();
    assert!(
        matches!(
            rig.core.topics.hold(&topic("t")).await,
            Err(ServiceError::Conflict(_))
        ),
        "不能占两次"
    );
    let first = later("t", "u1");
    tokio::time::sleep(Duration::from_millis(100)).await;
    let second = later("t", "u2");
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!first.is_finished() && rig.ids("t").is_empty() && rig.records() == 1);
    rig.core
        .topics
        .release(&topic("t"), "别人的凭据".into())
        .await
        .unwrap();
    assert!(!first.is_finished());
    rig.core
        .topics
        .release(&topic("t"), lease.clone())
        .await
        .unwrap();
    let (first, second) = (
        first.await.unwrap().unwrap(),
        second.await.unwrap().unwrap(),
    );
    assert_eq!(
        (first.queued, second.queued),
        (false, true),
        "按到达的先后处理"
    );
    assert_eq!(rig.asked("t").await["answers"], "u1");
    rig.core.topics.release(&topic("t"), lease).await.unwrap();
    // 持有方没有放开：到时限自动放开，等着的提交照常处理。
    rig.write("slow", "[]");
    rig.core.topics.hold(&topic("slow")).await.unwrap();
    let waited = later("slow", "u3");
    assert!(waited.await.unwrap().is_ok());
    assert_eq!(rig.asked("slow").await["answers"], "u3");
    // 占住期间话题被搬走：等着的提交不被接受，原文留在调用方；不重建目录。
    let lease = rig.core.topics.hold(&topic("moved")).await.unwrap();
    let lost = later("moved", "u4");
    tokio::time::sleep(Duration::from_millis(50)).await;
    std::fs::remove_dir_all(rig.path("moved").parent().unwrap()).unwrap();
    rig.core
        .topics
        .release(&topic("moved"), lease)
        .await
        .unwrap();
    assert!(matches!(
        lost.await.unwrap(),
        Err(ServiceError::NotFound(_))
    ));
    assert!(!rig.path("moved").parent().unwrap().exists());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_receipt_gives_the_first_answer_again() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    async fn dispatch(
        rig: &Rig,
        key: &str,
        fingerprint: &str,
        id: &str,
    ) -> ServiceResult<Submitted> {
        let fields = json!({ "message": message(id, "assistant"), "trigger": "reply", "receipt": { "key": key, "fingerprint": fingerprint } });
        rig.core.topics.submit(rig.submit_as("t", fields)).await
    }
    let first = dispatch(&rig, "k1", "f1", "task").await.unwrap();
    assert_eq!(
        (first.message_id.as_deref(), first.replayed, first.queued),
        (Some("task"), false, false)
    );
    let again = Submitted {
        replayed: true,
        ..first.clone()
    };
    assert_eq!(dispatch(&rig, "k1", "f1", "task").await.unwrap(), again);
    let different = dispatch(&rig, "k1", "f2", "task").await;
    assert!(
        matches!(different, Err(ServiceError::Conflict(_))),
        "同一个键、内容不同"
    );
    for wrong in [
        json!({ "key": "", "fingerprint": "f" }),
        json!({ "key": "k", "fingerprint": "f".repeat(300) }),
    ] {
        let fields = json!({ "message": message("x", "assistant"), "receipt": wrong });
        assert!(matches!(
            rig.core.topics.submit(rig.submit_as("t", fields)).await,
            Err(ServiceError::InvalidRequest(_))
        ));
    }
    // 那项意图处理完、离开排队之后，重启之后，答复都还是当时那一份。
    let id = rig.dispatch("t").await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    rig.wait("话题空闲", || {
        rig.core.topics.views().phase(&id) == Some(Phase::Completed)
            && rig.queue("t")["queue"] == json!([])
    })
    .await;
    assert_eq!(dispatch(&rig, "k1", "f1", "task").await.unwrap(), again);
    rig.restart();
    assert_eq!(dispatch(&rig, "k1", "f1", "task").await.unwrap(), again);
    // 换了消息标识也认键：不会多写一条。
    assert_eq!(
        dispatch(&rig, "k1", "f1", "task-again").await.unwrap(),
        again
    );
    assert!(rig.asked_within("t", 20).await.is_none());
    assert_eq!(
        (rig.ids("t"), rig.backend.requests.lock().len()),
        (vec!["task".to_owned(), id], 1)
    );
    // 每个话题只留最近的 32 条。
    let store = Store::new(rig.dir.path().join("databases/chat_core"));
    for n in 0..40 {
        let fields = json!({ "message": message(&format!("note{n}"), "assistant"), "receipt": { "key": format!("n{n}"), "fingerprint": "f" } });
        rig.core
            .topics
            .submit(rig.submit_as("t", fields))
            .await
            .unwrap();
    }
    rig.wait("入场", || rig.ids("t").len() == 42).await;
    let kept = store.load(&topic("t")).unwrap().unwrap().receipts;
    assert_eq!(
        (kept.len(), kept[0].key.as_str(), kept[31].key.as_str()),
        (32, "n8", "n39")
    );
    // 回执随话题一起丢弃。
    rig.core.topics.discard(&topic("t")).await.unwrap();
    assert_eq!(rig.records(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_queue_left_by_an_older_version_is_taken_in_once() {
    let rig = rig().await;
    rig.write("t", r#"[{"id":"h1","role":"user","content":"早就在了"}]"#);
    let import = || {
        serde_json::from_value(json!({
            "topic": topic("t"),
            "queue": [
                { "message": message("h1", "user"), "trigger": "reply" },
                { "message": message("u1", "user") },
                { "message": message("letter", "assistant"), "trigger": "reply", "prompt": "请回应" },
            ],
            "returned": [{ "message": message("r1", "user") }],
            "paused": "旧版本留下的排队，等待继续",
        }))
        .unwrap()
    };
    for _ in 0..3 {
        rig.core.topics.import(import()).await.unwrap();
    }
    let queue = rig.queue("t");
    let ids = |list: &Value| {
        list.as_array()
            .unwrap()
            .iter()
            .map(|item| item["messageId"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        (
            ids(&queue["queue"]),
            ids(&queue["returned"]),
            &queue["paused"]
        ),
        (
            vec![json!("u1"), json!("letter")],
            vec![json!("r1")],
            &json!("旧版本留下的排队，等待继续")
        )
    );
    assert_eq!(rig.ids("t"), ["h1"], "暂停着，什么都没入场");
    // 继续之后按原顺序同批入场，来信仍带着它的邀请语。
    let second = rig.feed();
    rig.core.topics.resume(&topic("t")).await.unwrap();
    let next = rig.asked("t").await;
    assert_eq!(next["prompt"], "请回应");
    rig.answer(&next, Value::Null).await;
    assert_eq!(next["answers"], "u1");
    rig.wait("请求到达后端", || {
        rig.backend.requests.lock().len() == 1
    })
    .await;
    let sent = rig.backend.requests.lock()[0]["messages"]
        .as_array()
        .unwrap()
        .last()
        .cloned()
        .unwrap();
    assert_eq!(sent, json!({ "role": "user", "content": "请回应" }));
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(next["id"].as_str().unwrap(), Phase::Completed)
        .await;
    // 处理完之后再交一次：都在历史里了，不再接收。
    rig.core.topics.import(import()).await.unwrap();
    assert_eq!(rig.queue("t")["queue"], json!([]));
    assert_eq!(
        rig.ids("t"),
        ["h1", "u1", "letter", next["id"].as_str().unwrap()]
    );
    let gone = serde_json::from_value(
        json!({ "topic": topic("gone"), "queue": [{ "message": message("u", "user") }] }),
    )
    .unwrap();
    assert!(matches!(
        rig.core.topics.import(gone).await,
        Err(ServiceError::NotFound(_))
    ));
}

#[tokio::test(flavor = "multi_thread")]
async fn other_writers_can_insert_anywhere_and_cannot_move_a_message_in_time() {
    let rig = rig().await;
    rig.write("t", r#"[{"id":"m0"},{"id":"m1"}]"#);
    let feed = rig.feed();
    let mut window = Cursor::new(Scope::Topics(vec![topic("t")]));
    rig.frame(&mut window);
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    send_all(&feed, &["答"]).await;
    rig.until(&id, Phase::Streaming).await;
    rig.frame(&mut window);
    // 回复进行中也能做：最前面、中间几处、末尾，一条命令。
    rig.edit("t", json!({ "after": null, "upsert": [{ "id": "head" }] }))
        .await
        .unwrap();
    assert_eq!(
        changes(&rig.frame(&mut window)),
        [json!({ "topic": topic("t"), "reread": true })],
        "放到最前面的请窗口重读"
    );
    let runs = json!([
        { "after": "m0", "messages": [{ "id": "a1" }, { "id": "a2" }] },
        { "after": "m1", "messages": [{ "id": "b1" }] },
        { "messages": [{ "id": "z" }] },
    ]);
    rig.edit("t", json!({ "insert": runs })).await.unwrap();
    assert_eq!(
        rig.ids("t"),
        ["head", "m0", "a1", "a2", "m1", "b1", "u1", "z"]
    );
    let seen = changes(&rig.frame(&mut window));
    assert_eq!(
        seen.iter()
            .map(|change| change["after"].clone())
            .collect::<Vec<_>>(),
        ["m0", "a1", "m1", "u1"]
    );
    // 窗口手里的提问是入场之前的那份：改写它不把入场时间改回去。
    let admitted = rig.history("t")[6]["timestamp"].clone();
    assert!(admitted.as_i64().unwrap() > 5);
    rig.edit("t", json!({ "upsert": [{ "id": "u1", "role": "user", "content": "改过的提问", "timestamp": 5 }] })).await.unwrap();
    let question = rig.history("t")[6].clone();
    assert_eq!(
        (&question["content"], &question["timestamp"]),
        (&json!("改过的提问"), &admitted)
    );
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(
        rig.ids("t"),
        ["head", "m0", "a1", "a2", "m1", "b1", "u1", &id, "z"]
    );
}

// ---- 群聊 ----

fn gtopic(id: &str) -> TopicKey {
    TopicKey {
        owner_type: OwnerType::Group,
        owner_id: "g1".into(),
        topic_id: id.into(),
    }
}

fn said(id: &str, text: &str) -> Value {
    json!({ "id": id, "role": "user", "name": "用户", "content": text, "isGroupMessage": true, "groupId": "g1" })
}

impl Rig {
    /// 群 g1：成员 a1 安、a2 柏、a3 岑。
    fn group(&self, mode: &str, settings: Value) {
        let write = |path: PathBuf, value: Value| {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, value.to_string()).unwrap();
        };
        let config = json!({ "mode": mode, "members": ["a1", "a2", "a3"], "modeSettings": settings, "topics": [{ "id": "t" }] });
        write(self.dir.path().join("AgentGroups/g1/config.json"), config);
        // 提示词带工作区占位符：每次发言都要先取一次材料，测试借这一步停在“请求还没发出”的时刻。
        for (id, name) in [("a1", "安"), ("a2", "柏"), ("a3", "岑")] {
            let member = json!({ "name": name, "model": "m1", "streamOutput": true, "avatarCalculatedColor": "rgb(1,2,3)", "systemPrompt": format!("你是{name}。{{{{VCPChatWorkSpace}}}}") });
            write(
                self.dir.path().join("Agents").join(id).join("config.json"),
                member,
            );
        }
    }

    fn gpath(&self, topic_id: &str) -> PathBuf {
        self.dir
            .path()
            .join("UserData/g1/topics")
            .join(topic_id)
            .join("history.json")
    }

    fn gwrite(&self, topic_id: &str, content: &str) {
        std::fs::create_dir_all(self.gpath(topic_id).parent().unwrap()).unwrap();
        std::fs::write(self.gpath(topic_id), content).unwrap();
    }

    fn ghistory(&self, topic_id: &str) -> Vec<Value> {
        serde_json::from_slice(&std::fs::read(self.gpath(topic_id)).unwrap()).unwrap()
    }

    fn gids(&self, topic_id: &str) -> Vec<String> {
        self.ghistory(topic_id)
            .iter()
            .map(|m| m["id"].as_str().unwrap().to_owned())
            .collect()
    }

    /// 历史里各条回复的作者，按次序。
    fn authors(&self, topic_id: &str) -> Vec<String> {
        let history = self.ghistory(topic_id);
        history
            .iter()
            .filter(|m| m["role"] == "assistant")
            .map(|m| m["agentId"].as_str().unwrap().to_owned())
            .collect()
    }

    fn gqueue(&self, topic_id: &str) -> Value {
        self.frame(&mut Cursor::new(Scope::Topics(vec![gtopic(topic_id)])))["queues"][0].clone()
    }

    fn round(&self, topic_id: &str) -> Value {
        self.gqueue(topic_id)["round"].clone()
    }

    async fn gsubmit(&self, topic_id: &str, fields: Value) -> ServiceResult<Submitted> {
        let mut value = json!({ "topic": gtopic(topic_id), "trigger": "reply" });
        value
            .as_object_mut()
            .unwrap()
            .extend(fields.as_object().unwrap().clone());
        self.core
            .topics
            .submit(serde_json::from_value(value).unwrap())
            .await
    }

    async fn say(&self, topic_id: &str, id: &str, text: &str) {
        self.gsubmit(topic_id, json!({ "message": said(id, text) }))
            .await
            .unwrap();
    }

    /// 群话题里核心问的事。裁决（`prepare`，`kind: "plan"`）自己带着全部信息；成员的请求由核心组装，
    /// 问的是材料，这里附上这次发言的来由（记在话题记录里），标成 `kind: "reply"`。
    fn gask(&self, mut ask: Value) -> Option<Value> {
        if ask["kind"] == "plan" {
            return Some(ask);
        }
        let key: TopicKey = serde_json::from_value(ask["topic"].clone()).unwrap();
        let record = serde_json::to_value(
            Store::new(self.dir.path().join("databases/chat_core"))
                .load(&key)
                .ok()
                .flatten()?,
        )
        .unwrap();
        let reply = &record["reply"];
        if reply["id"] != ask["id"] {
            return None;
        }
        ask["kind"] = "reply".into();
        ask["speaker"] = reply["speaker"].clone();
        ask["answers"] = reply["entry"]["answers"].clone();
        ask["prompt"] = reply["entry"]["prompt"].clone();
        ask["invited"] = (!reply["invite"].is_null()).into();
        ask["round"] = record["round"]["id"].clone();
        ask["replaces"] = reply.get("replaced").cloned().unwrap_or_else(|| json!([]));
        Some(ask)
    }

    /// 核心下一次来问的事（发言或裁决），不是 `not` 那一次。
    async fn next(&self, topic_id: &str, not: &str) -> Value {
        let mut found = Value::Null;
        self.wait("下一次来问", || {
            let frame = self.frame(&mut Cursor::new(Scope::Host));
            let of = |name: &str| frame[name].as_array().cloned().unwrap_or_default();
            let mut all = of("prepare").into_iter().chain(of("materials"));
            found = all
                .find(|ask| ask["topic"]["topicId"] == topic_id && ask["id"] != not)
                .and_then(|ask| self.gask(ask))
                .unwrap_or_default();
            !found.is_null()
        })
        .await;
        found
    }

    /// 让这位成员的请求发出去（给出展开后的提示词），返回回复标识。
    async fn speak(&self, ask: &Value) -> String {
        let prompt = ask["needs"][0]["text"]
            .as_str()
            .unwrap()
            .replace("{{VCPChatWorkSpace}}", "");
        self.materials(ask, json!({ "materials": [{ "expanded": prompt }] }))
            .await
            .unwrap();
        ask["id"].as_str().unwrap().to_owned()
    }

    /// 下一位应是 `speaker`：让他说完一句，返回那次请求。
    async fn turn(&self, topic_id: &str, speaker: &str, line: &str) -> Value {
        let feed = self.feed();
        let prepare = self.asked(topic_id).await;
        assert_eq!(
            (&prepare["kind"], &prepare["speaker"]),
            (&json!("reply"), &json!(speaker))
        );
        let id = self.speak(&prepare).await;
        send_all(&feed, &[line]).await;
        feed.send(Ok(DONE.to_vec())).await.unwrap();
        self.until(&id, Phase::Completed).await;
        prepare
    }

    async fn decide(&self, plan: &Value, answer: Value) -> ServiceResult<()> {
        let prepared = json!({ "topic": plan["topic"], "id": plan["id"], "plan": answer });
        self.core
            .topics
            .prepared(serde_json::from_value(prepared).unwrap())
            .await
    }
}

fn sequential() -> Value {
    json!({ "sequential": { "speakerOrder": ["a3", "a1", "a2"] } })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_group_round_lets_each_member_speak_in_turn() {
    let rig = rig().await;
    rig.group("sequential", sequential());
    rig.gwrite("t", "[]");
    let mut window = Cursor::new(Scope::Topics(vec![gtopic("t")]));
    // 刚订阅的窗口先得知：没有排队，也没有进行中的一轮。
    assert_eq!(
        rig.frame(&mut window)["queues"],
        json!([{ "topic": gtopic("t"), "queue": [], "returned": [], "paused": null, "round": null }])
    );
    rig.say("t", "u1", "大家好").await;
    let first = rig.asked("t").await;
    assert_eq!(
        (&first["speaker"], &first["answers"], &first["invited"]),
        (&json!("a3"), &json!("u1"), &json!(false))
    );
    let frame = rig.frame(&mut window);
    assert_eq!(
        (
            &frame["turns"][0]["speaker"],
            &frame["turns"][0]["phase"],
            &frame["activity"][0]["speaker"]
        ),
        (&json!("a3"), &json!("waiting"), &json!("a3"))
    );
    let round = rig.round("t");
    assert_eq!(
        (
            &round["id"],
            &round["mode"],
            &round["speaking"],
            &round["plan"]
        ),
        (
            &first["round"],
            &json!("sequential"),
            &json!("a3"),
            &json!(["a1", "a2"])
        )
    );
    assert_eq!(
        (&round["deciding"], &round["closing"]),
        (&json!(false), &json!(false))
    );
    rig.turn("t", "a3", "三").await;
    // 请求体是核心按群聊的规则组装的：成员的提示词、带发言者前缀的历史、末尾的邀请指令。
    let sent = rig.backend.requests.lock()[0].clone();
    let texts: Vec<&str> = sent["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| {
            m["content"][0]["text"]
                .as_str()
                .or(m["content"].as_str())
                .unwrap()
        })
        .collect();
    assert_eq!(
        texts,
        [
            "你是岑。",
            "[用户的发言]: 大家好",
            "[系统邀请指令:] 现在轮到你 岑 发言了。"
        ]
    );
    assert_eq!(
        (&sent["model"], &sent["stream"], &sent["requestId"]),
        (&json!("m1"), &json!(true), &first["id"])
    );
    let context = &sent["vcpchatExtensions"]["requestContext"];
    assert_eq!(
        (
            &context["agentId"],
            &context["groupId"],
            &context["ownerType"],
            &context["isGroupMessage"]
        ),
        (&json!("a3"), &json!("g1"), &json!("group"), &json!(true))
    );
    let second = rig.turn("t", "a1", "一").await;
    assert_eq!(
        (&second["round"], &second["answers"]),
        (&first["round"], &json!("u1"))
    );
    rig.turn("t", "a2", "二").await;
    rig.wait("这一轮结束", || {
        rig.round("t").is_null() && rig.records() == 0
    })
    .await;
    assert_eq!(rig.authors("t"), ["a3", "a1", "a2"]);
    let saved = &rig.ghistory("t")[1];
    assert_eq!(
        (
            &saved["id"],
            &saved["content"],
            &saved["name"],
            &saved["finishReason"]
        ),
        (
            &first["id"],
            &json!("三"),
            &json!("岑"),
            &json!("completed")
        )
    );
    assert_eq!(
        (
            &saved["groupId"],
            &saved["topicId"],
            &saved["isGroupMessage"]
        ),
        (&json!("g1"), &json!("t"), &json!(true))
    );
    assert_eq!(
        (
            &saved["model"],
            &saved["modelSource"],
            &saved["avatarUrl"],
            &saved["avatarColor"]
        ),
        (
            &json!("m1"),
            &json!("agent"),
            &Value::Null,
            &json!("rgb(1,2,3)")
        )
    );
    assert_eq!(rig.backend.requests.lock().len(), 3);
    // 游戏群的发言只由对局发起；单聊话题不认群聊的字段。
    rig.group("game", json!({}));
    assert!(matches!(
        rig.gsubmit("t", json!({ "message": said("u2", "嗨") }))
            .await,
        Err(ServiceError::Conflict(_))
    ));
    rig.write("solo", "[]");
    let invite = rig.submit_as("solo", json!({ "trigger": "reply", "speakers": ["a2"] }));
    assert!(matches!(
        rig.core.topics.submit(invite).await,
        Err(ServiceError::InvalidRequest(_))
    ));
    assert!(rig
        .core
        .topics
        .stop_within(&topic("solo"), StopScope::Round, None)
        .await
        .is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_during_a_round_replaces_those_who_have_not_spoken() {
    let rig = rig().await;
    rig.group("naturerandom", json!({}));
    // 概率一律不中：只有点名的人说。
    rig.core.topics.set_chance(|| 0.99);
    rig.gwrite("t", "[]");
    rig.say("t", "u1", "@安 @柏 说说").await;
    let feed = rig.feed();
    let first = rig.asked("t").await;
    assert_eq!(
        (&first["speaker"], rig.round("t")["plan"].clone()),
        (&json!("a1"), json!(["a2"]))
    );
    let id = rig.speak(&first).await;
    send_all(&feed, &["安说"]).await;
    rig.until(&id, Phase::Streaming).await;
    // 当前这位说完，插话才入场。
    rig.say("t", "u2", "@岑 你呢").await;
    assert_eq!(rig.gids("t"), ["u1"]);
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let second = rig.turn("t", "a3", "岑说").await;
    assert_eq!(
        (&second["answers"], second["round"] == first["round"]),
        (&json!("u2"), false)
    );
    rig.wait("这一轮结束", || {
        rig.round("t").is_null() && rig.records() == 0
    })
    .await;
    assert_eq!(
        rig.gids("t"),
        ["u1", &id, "u2", second["id"].as_str().unwrap()]
    );
    assert_eq!(rig.backend.requests.lock().len(), 2, "柏不再回应旧消息");
    // 来信的成员不回应自己。
    let letter =
        json!({ "id": "mail", "role": "assistant", "agentId": "a1", "content": "@安 @岑 来信" });
    rig.gsubmit("t", json!({ "message": letter }))
        .await
        .unwrap();
    rig.turn("t", "a3", "收到").await;
    rig.wait("这一轮结束", || rig.round("t").is_null()).await;
    assert_eq!(rig.backend.requests.lock().len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_invited_member_speaks_next() {
    let rig = rig().await;
    rig.group("sequential", sequential());
    rig.gwrite("t", "[]");
    assert!(matches!(
        rig.gsubmit("t", json!({ "speakers": ["nobody"] })).await,
        Err(ServiceError::InvalidRequest(_))
    ));
    rig.say("t", "u1", "开始").await;
    let feed = rig.feed();
    let first = rig.asked("t").await;
    let id = rig.speak(&first).await;
    send_all(&feed, &["三"]).await;
    rig.until(&id, Phase::Streaming).await;
    let invited = rig
        .gsubmit("t", json!({ "speakers": ["a2"], "prompt": "请你说" }))
        .await
        .unwrap();
    assert!(invited.queued);
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    let second = rig.turn("t", "a2", "二").await;
    assert_eq!(
        (&second["invited"], &second["prompt"], &second["round"]),
        (&json!(true), &json!("请你说"), &first["round"])
    );
    let third = rig.turn("t", "a1", "一").await;
    assert_eq!(
        (&third["invited"], &third["prompt"]),
        (&json!(false), &Value::Null)
    );
    rig.wait("这一轮结束", || {
        rig.round("t").is_null() && rig.records() == 0
    })
    .await;
    assert_eq!(
        rig.authors("t"),
        ["a3", "a2", "a1"],
        "受邀的人不再按原来的次序说第二遍"
    );
    // 没有进行中的一轮：开一轮只有他。
    rig.gsubmit("t", json!({ "speakers": ["a1"] }))
        .await
        .unwrap();
    let alone = rig.turn("t", "a1", "又是我").await;
    assert_eq!(
        (&alone["answers"], &alone["invited"]),
        (&Value::Null, &json!(true))
    );
    rig.wait("这一轮结束", || {
        rig.round("t").is_null() && rig.records() == 0
    })
    .await;
    assert_eq!(rig.backend.requests.lock().len(), 4);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_group_can_stop_one_member_the_rest_or_everything() {
    let rig = rig().await;
    rig.group("sequential", sequential());
    rig.gwrite("t", "[]");
    rig.say("t", "u1", "开始").await;
    // 只停这一位：后面的人照常说。
    let feed = rig.feed();
    let first = rig.speak(&rig.asked("t").await).await;
    send_all(&feed, &["说到一半"]).await;
    rig.until(&first, Phase::Streaming).await;
    rig.core
        .topics
        .stop_within(&gtopic("t"), StopScope::Reply, None)
        .await
        .unwrap();
    rig.until(&first, Phase::Cancelled).await;
    assert_eq!(
        (
            &rig.ghistory("t")[1]["content"],
            &rig.ghistory("t")[1]["finishReason"]
        ),
        (&json!("说到一半"), &json!("cancelled"))
    );
    // 只停后续：当前这位说完，排队的用户消息退回。
    let feed = rig.feed();
    let prepare = rig.next("t", &first).await;
    assert_eq!(prepare["speaker"], "a1");
    let second = rig.speak(&prepare).await;
    send_all(&feed, &["一"]).await;
    rig.until(&second, Phase::Streaming).await;
    rig.say("t", "u2", "等等").await;
    rig.core
        .topics
        .stop_within(&gtopic("t"), StopScope::Round, None)
        .await
        .unwrap();
    let round = rig.round("t");
    assert_eq!(
        (&round["closing"], &round["plan"], &round["speaking"]),
        (&json!(true), &json!([]), &json!("a1"))
    );
    assert_eq!(rig.gqueue("t")["returned"][0]["messageId"], "u2");
    send_all(&feed, &["说完"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&second, Phase::Completed).await;
    rig.wait("收场", || rig.round("t").is_null()).await;
    assert!(rig.asked_within("t", 20).await.is_none(), "岑不再发言");
    assert_eq!(
        (rig.ghistory("t")[2]["content"].clone(), rig.authors("t")),
        (json!("一说完"), vec!["a3".to_owned(), "a1".to_owned()])
    );
    // 全部停止：当前回复中止，计划清空。
    rig.say("t", "u3", "再来").await;
    let feed = rig.feed();
    let third = rig.speak(&rig.asked("t").await).await;
    send_all(&feed, &["又"]).await;
    rig.until(&third, Phase::Streaming).await;
    rig.core.topics.stop(&gtopic("t"), QUICK).await.unwrap();
    rig.until(&third, Phase::Cancelled).await;
    rig.wait("收场", || rig.round("t").is_null()).await;
    assert!(rig.asked_within("t", 20).await.is_none());
    assert_eq!(
        rig.gids("t"),
        ["u1", &first, &second, "u3", &third],
        "群聊的停止不撤回提问"
    );
    // 还没发出就停：不留消息。
    rig.say("t", "u4", "最后").await;
    let unsent = rig.asked("t").await;
    rig.core.topics.stop(&gtopic("t"), None).await.unwrap();
    rig.wait("收场", || rig.round("t").is_null()).await;
    assert_eq!(rig.gids("t").last().unwrap(), "u4");
    // 迟到的材料答复收下、不理会。
    rig.materials(&unsent, json!({ "error": "迟到" }))
        .await
        .unwrap();
    assert_eq!(rig.backend.requests.lock().len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn redoing_a_members_reply_replaces_only_that_message() {
    let rig = rig().await;
    rig.group("invite_only", json!({}));
    rig.gwrite("t", r#"[{"id":"u0","role":"user","content":"问"},{"id":"old","role":"assistant","agentId":"a2","content":"旧"},{"id":"late","role":"assistant","agentId":"a1","content":"后来"}]"#);
    // 不是这位成员的回复：当场拒绝。
    assert!(matches!(
        rig.gsubmit("t", json!({ "remove": "old", "speakers": ["a1"] }))
            .await,
        Err(ServiceError::Conflict(_))
    ));
    assert!(rig.gsubmit("t", json!({ "remove": "old" })).await.is_err());
    let mut window = Cursor::new(Scope::Topics(vec![gtopic("t")]));
    rig.frame(&mut window);
    rig.gsubmit("t", json!({ "remove": "old", "speakers": ["a2"] }))
        .await
        .unwrap();
    let feed = rig.feed();
    let prepare = rig.asked("t").await;
    assert_eq!(
        (
            &prepare["speaker"],
            &prepare["replaces"],
            &prepare["invited"]
        ),
        (&json!("a2"), &json!(["old"]), &json!(true))
    );
    assert_eq!(
        rig.frame(&mut window)["turns"][0]["replaces"],
        json!(["old"])
    );
    // 请求发出、后端开始答复之前历史不动。
    assert_eq!(rig.gids("t"), ["u0", "old", "late"]);
    let id = rig.speak(&prepare).await;
    // 文件先原子替换，随后所有者才发布 remove。读到新文件不代表窗口已收到通知。
    let mut removed = vec![];
    rig.wait("窗口收到移除旧回复的通知", || {
        removed.extend(changes(&rig.frame(&mut window)));
        !removed.is_empty()
    })
    .await;
    assert_eq!(
        removed,
        [json!({ "topic": gtopic("t"), "remove": ["old"] })]
    );
    assert_eq!(rig.gids("t"), ["u0", "late"]);
    send_all(&feed, &["新"]).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    assert_eq!(
        rig.gids("t"),
        ["u0", "late", &id],
        "只换掉那一条，新回复落在末尾"
    );
    rig.wait("这一轮结束", || {
        rig.round("t").is_null() && rig.records() == 0
    })
    .await;
    // 轮到它时那条消息已经不在：这项意图作废，后面的照常。
    rig.gsubmit("t", json!({ "speakers": ["a1"] }))
        .await
        .unwrap();
    let feed = rig.feed();
    let busy = rig.asked("t").await;
    rig.gsubmit("t", json!({ "remove": "late", "speakers": ["a1"] }))
        .await
        .unwrap();
    rig.core
        .topics
        .edit(serde_json::from_value(json!({ "topic": gtopic("t"), "remove": ["late"] })).unwrap())
        .await
        .unwrap();
    let other = rig.speak(&busy).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&other, Phase::Completed).await;
    rig.wait("这一轮结束", || {
        rig.round("t").is_null() && rig.records() == 0
    })
    .await;
    assert_eq!(
        (rig.gids("t"), rig.backend.requests.lock().len()),
        (vec!["u0".to_owned(), id, other], 2)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_member_who_fails_does_not_end_the_round() {
    let rig = rig().await;
    rig.group("sequential", sequential());
    rig.gwrite("t", "[]");
    rig.say("t", "u1", "开始").await;
    // 第一位的请求没有响应可用。
    let failed = rig.speak(&rig.asked("t").await).await;
    rig.until(&failed, Phase::Failed).await;
    rig.turn("t", "a1", "一").await;
    // 组装失败则暂停，这位成员回到计划最前。
    let third = rig.asked("t").await;
    rig.materials(&third, json!({ "error": "找不到模型" }))
        .await
        .unwrap();
    rig.wait("暂停", || rig.gqueue("t")["paused"] == "找不到模型")
        .await;
    assert_eq!(
        (
            rig.gqueue("t")["round"]["plan"].clone(),
            rig.gqueue("t")["round"]["speaking"].clone()
        ),
        (json!(["a2"]), Value::Null)
    );
    rig.core.topics.resume(&gtopic("t")).await.unwrap();
    rig.turn("t", "a2", "二").await;
    rig.wait("这一轮结束", || {
        rig.round("t").is_null() && rig.records() == 0
    })
    .await;
    assert_eq!(rig.authors("t"), ["a3", "a1", "a2"]);
    assert_eq!(
        (
            &rig.ghistory("t")[1]["finishReason"],
            rig.ghistory("t")[1].get("model").is_some()
        ),
        (&json!("failed"), true)
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn the_plan_of_a_round_survives_a_restart() {
    let mut rig = rig().await;
    rig.group("sequential", sequential());
    rig.gwrite("t", "[]");
    rig.say("t", "u1", "开始").await;
    rig.turn("t", "a3", "三").await;
    // 已发出的那条补存为失败，计划保留并暂停。
    let feed = rig.feed();
    let second = rig.asked("t").await;
    assert_eq!(
        (&second["speaker"], &second["answers"]),
        (&json!("a1"), &json!("u1"))
    );
    let id = rig.speak(&second).await;
    send_all(&feed, &["写到一半"]).await;
    let dir = rig.dir.path().join("databases/chat_core");
    rig.wait("恢复记录", || {
        Store::new(dir.clone())
            .load_all()
            .0
            .iter()
            .any(|r| r.reply.as_ref().is_some_and(|r| r.message.is_some()))
    })
    .await;
    rig.restart();
    rig.wait("补存", || rig.gids("t").last() == Some(&id)).await;
    let saved = rig.ghistory("t")[2].clone();
    assert_eq!(
        (&saved["agentId"], &saved["finishReason"], &saved["model"]),
        (&json!("a1"), &json!("failed"), &json!("m1"))
    );
    rig.wait("暂停", || rig.gqueue("t")["paused"].is_string())
        .await;
    assert_eq!(
        (
            rig.gqueue("t")["round"]["plan"].clone(),
            rig.gqueue("t")["round"]["id"].clone()
        ),
        (json!(["a2"]), second["round"].clone())
    );
    assert!(
        rig.asked_within("t", 5).await.is_none(),
        "不自动接着请下一位"
    );
    rig.core.topics.resume(&gtopic("t")).await.unwrap();
    // 还没发出的那位回到计划最前，继续时重来。
    let unsent = rig.asked("t").await;
    assert_eq!(unsent["speaker"], "a2");
    rig.restart();
    rig.wait("暂停", || rig.gqueue("t")["paused"].is_string())
        .await;
    assert_eq!(
        (
            rig.gqueue("t")["round"]["plan"].clone(),
            rig.gqueue("t")["round"]["speaking"].clone()
        ),
        (json!(["a2"]), Value::Null)
    );
    rig.core.topics.resume(&gtopic("t")).await.unwrap();
    let again = rig.turn("t", "a2", "二").await;
    assert_ne!(again["id"], unsent["id"]);
    // 旧核心仍开着同一个目录（测试里的“重启”不杀它），所以这里不看记录文件。
    rig.wait("这一轮结束", || rig.round("t").is_null()).await;
    assert_eq!(rig.authors("t"), ["a3", "a1", "a2"]);
}

/// 群聊里后台结果的来信指定发起的成员（`speakers`）。别的成员的请求在它排队时发出，不算替他看过：
/// 来信入场后照样请他说；只有他自己的请求在它排队时发出，才不再多请一次。
#[tokio::test(flavor = "multi_thread")]
async fn a_group_letter_is_only_settled_by_its_own_speaker() {
    for (initiator, expected) in [("a2", ["a3", "a2", "a1"]), ("a3", ["a3", "a1", "a2"])] {
        let rig = rig().await;
        rig.group("sequential", sequential());
        rig.gwrite("t", "[]");
        rig.say("t", "u1", "大家好").await;
        // a3 的请求还没发出时，来信到了。
        let feed = rig.feed();
        let first = rig.asked("t").await;
        assert_eq!(first["speaker"], "a3");
        let letter = json!({ "id": "result", "role": "assistant", "name": "后台任务", "content": "结果", "isGroupMessage": true, "groupId": "g1" });
        rig.gsubmit("t", json!({ "message": letter, "speakers": [initiator], "prompt": "请接着做", "unlessSent": true })).await.unwrap();
        let id = rig.speak(&first).await;
        send_all(&feed, &["三"]).await;
        feed.send(Ok(DONE.to_vec())).await.unwrap();
        rig.until(&id, Phase::Completed).await;
        for (index, speaker) in expected.iter().enumerate().skip(1) {
            rig.turn("t", speaker, &format!("第{index}位")).await;
        }
        rig.wait("这一轮结束", || {
            rig.round("t").is_null() && rig.records() == 0
        })
        .await;
        assert!(
            rig.asked_within("t", 20).await.is_none(),
            "initiator={initiator}"
        );
        let authors: Vec<_> = rig
            .ghistory("t")
            .into_iter()
            .filter(|m| m["role"] == "assistant" && m["id"] != "result")
            .map(|m| m["agentId"].clone())
            .collect();
        assert_eq!(authors, expected.map(Value::from), "initiator={initiator}");
        assert!(rig.gids("t").contains(&"result".to_owned()));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn jev_pin_precedes_mentions_and_only_instructs_the_named_turn() {
    let rig = rig().await;
    rig.group("jev", json!({}));
    rig.gwrite("t", "[]");
    rig.gsubmit(
        "t",
        json!({
            "message": said("u1", "@安 @柏"),
            "options": { "pinnedSpeakerId": " a2 ", "turnInstruction": " 只说一次 " }
        }),
    )
    .await
    .unwrap();
    rig.turn("t", "a2", "二").await;
    let feed = rig.feed();
    let busy = rig.asked("t").await;
    assert_eq!(busy["speaker"], "a1");
    rig.gsubmit(
        "t",
        json!({
            "message": said("u2", "@柏 @安"),
            "options": { "pinnedSpeakerId": "a3", "invitePrompt": "优先复核" }
        }),
    )
    .await
    .unwrap();
    let id = rig.speak(&busy).await;
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until(&id, Phase::Completed).await;
    rig.turn("t", "a3", "三").await;
    rig.turn("t", "a2", "四").await;
    rig.turn("t", "a1", "五").await;
    let plan = rig.asked("t").await;
    assert_eq!(plan["autonomous"], 0);
    rig.decide(&plan, json!({ "speakers": [] })).await.unwrap();
    let requests = rig.backend.requests.lock();
    let prompt = |i: usize| {
        requests[i]["messages"]
            .as_array()
            .unwrap()
            .last()
            .unwrap()
            .to_string()
    };
    assert!(prompt(0).contains("[本次点名指令:] 只说一次"));
    assert!(prompt(2).contains("[本次点名指令:] 优先复核"));
    for index in [1, 3, 4] {
        assert!(!prompt(index).contains("本次点名指令"));
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn withdrawing_a_queued_question_returns_it_durably() {
    let mut rig = rig().await;
    rig.write("t", "[]");
    let _feed = rig.feed();
    rig.send("t", "u1").await;
    rig.dispatch("t").await;
    let waiting = rig.send("t", "u2").await;
    rig.core
        .topics
        .withdraw(&topic("t"), waiting.clone())
        .await
        .unwrap();
    assert_eq!(rig.queue("t")["queue"], json!([]));
    assert_eq!(
        rig.queue("t")["returned"][0]["message"],
        message("u2", "user")
    );
    assert_eq!(rig.ids("t"), ["u1"]);
    rig.restart();
    rig.wait("重启后仍待签收", || {
        rig.queue("t")["returned"][0]["id"] == waiting
    })
    .await;
    rig.core
        .topics
        .confirm_returned(&topic("t"), vec![waiting])
        .await
        .unwrap();
    rig.wait("签收", || rig.queue("t")["returned"] == json!([]))
        .await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_jev_decision_made_on_an_older_history_is_refused() {
    let rig = rig().await;
    rig.group("jev", json!({ "jev": { "maxAutonomousRounds": 2 } }));
    rig.core.topics.set_chance(|| 0.5);
    rig.gwrite("t", "[]");
    rig.say("t", "u1", "大家好").await;
    let stale = rig.asked("t").await;
    assert_eq!(
        (
            &stale["kind"],
            &stale["answers"],
            &stale["autonomous"],
            &stale["forceContinue"]
        ),
        (&json!("plan"), &json!("u1"), &json!(0), &json!(false))
    );
    assert_eq!(
        (
            rig.round("t")["deciding"].clone(),
            rig.round("t")["mode"].clone()
        ),
        (json!(true), json!("jev"))
    );
    // 裁决期间又来一条：那次裁决作废，重新请求。
    rig.say("t", "u2", "还有一件事").await;
    let plan = rig.next("t", stale["id"].as_str().unwrap()).await;
    assert_eq!(
        (&plan["kind"], &plan["answers"]),
        (&json!("plan"), &json!("u2"))
    );
    assert!(matches!(
        rig.decide(&stale, json!({ "speakers": ["a1"], "stop": null }))
            .await,
        Err(ServiceError::Conflict(_))
    ));
    rig.decide(&plan, json!({ "speakers": ["a2", "a1"], "stop": null }))
        .await
        .unwrap();
    rig.turn("t", "a2", "二").await;
    rig.turn("t", "a1", "一").await;
    let again = rig.asked("t").await;
    assert_eq!(
        (
            &again["kind"],
            &again["autonomous"],
            &again["spoken"],
            &again["invited"]
        ),
        (
            &json!("plan"),
            &json!(1),
            &json!({ "a1": 1, "a2": 1 }),
            &json!([])
        )
    );
    // 裁决失败：暂停，继续时重新请求。
    let failed = json!({ "topic": again["topic"], "id": again["id"], "error": "裁判不在" });
    rig.core
        .topics
        .prepared(serde_json::from_value(failed).unwrap())
        .await
        .unwrap();
    rig.wait("暂停", || rig.gqueue("t")["paused"] == "裁判不在")
        .await;
    rig.core.topics.resume(&gtopic("t")).await.unwrap();
    let retried = rig.asked("t").await;
    assert_ne!(retried["id"], again["id"]);
    rig.decide(&retried, json!({ "speakers": ["a3"], "stop": null }))
        .await
        .unwrap();
    rig.turn("t", "a3", "三").await;
    // 连续自主裁决到了上限：不再请求，收场。
    rig.wait("收场", || rig.round("t").is_null() && rig.records() == 0)
        .await;
    assert!(rig.asked_within("t", 5).await.is_none());
    // 点名的人先说，然后才裁决；裁决说收场就收场。
    rig.say("t", "u3", "@岑 你说").await;
    rig.turn("t", "a3", "好").await;
    let end = rig.asked("t").await;
    assert_eq!(
        (&end["kind"], &end["autonomous"], &end["spoken"]),
        (&json!("plan"), &json!(0), &json!({ "a3": 1 }))
    );
    rig.decide(
        &end,
        json!({ "speakers": [], "stop": "conversation_ended" }),
    )
    .await
    .unwrap();
    rig.wait("收场", || rig.round("t").is_null() && rig.records() == 0)
        .await;
    // 随机开场、邀请、继续。
    rig.gsubmit("t", json!({ "opening": "random" }))
        .await
        .unwrap();
    let opened = rig.turn("t", "a2", "开场").await;
    assert_eq!(opened["answers"], Value::Null);
    let after = rig.asked("t").await;
    rig.gsubmit("t", json!({ "speakers": ["a1"] }))
        .await
        .unwrap();
    assert!(
        rig.decide(&after, json!({ "speakers": ["a3"] }))
            .await
            .is_err(),
        "邀请的人先说，等着的裁决作废"
    );
    rig.turn("t", "a1", "受邀").await;
    let invited = rig.asked("t").await;
    assert_eq!(
        (&invited["kind"], &invited["invited"]),
        (&json!("plan"), &json!(["a1"]))
    );
    rig.decide(&invited, json!({ "stop": "conversation_ended" }))
        .await
        .unwrap();
    rig.wait("收场", || rig.round("t").is_null() && rig.records() == 0)
        .await;
    rig.gsubmit("t", json!({ "opening": "continue" }))
        .await
        .unwrap();
    assert_eq!(rig.asked("t").await["forceContinue"], true);
    rig.core.topics.stop(&gtopic("t"), None).await.unwrap();
    rig.wait("收场", || rig.round("t").is_null() && rig.records() == 0)
        .await;
    rig.group("sequential", sequential());
    assert!(rig
        .gsubmit("t", json!({ "opening": "random" }))
        .await
        .is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn incomplete_even_with_stop_and_done_pauses_the_queue_and_keeps_timing() {
    let rig = rig().await;
    rig.write("t", "[]");
    let feed = rig.feed();
    rig.send("t", "u1").await;
    let id = rig.dispatch("t").await;
    rig.send("t", "u2").await;
    let frame = json!({"vcp_incomplete":true, "vcp_incomplete_reason":"idle_timeout", "upstream_status":504,
        "choices":[{"delta":{"content":"部分正文"},"finish_reason":"stop"}],"usage":{"prompt_tokens":71}});
    let packet = format!(": keepalive\n\ndata: {frame}\n\ndata: [DONE]\n\n");
    feed.send(Ok(packet.as_bytes().to_vec())).await.unwrap();
    rig.until(&id, Phase::Failed).await;
    let saved = &rig.history("t")[1];
    assert_eq!(saved["finishReason"], "failed");
    assert!(saved["content"].as_str().unwrap().starts_with("部分正文"));
    let queue = rig.queue("t");
    let reason = queue["paused"].as_str().unwrap();
    assert!(reason.contains("idle_timeout") && reason.contains("504"));
    assert_eq!(queue["queue"][0]["messageId"], "u2");
    let host = rig.frame(&mut Cursor::new(Scope::Host));
    let facts = &host["turns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["id"] == id)
        .unwrap()["settled"];
    assert_eq!(facts["usage"]["inputTokens"], 71);
    assert_eq!(facts["timing"]["bytes"], packet.len());
    assert!(facts["timing"]["byteChunks"].as_u64().unwrap() > 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn shrunken_anchor_still_reserves_handoff_before_hard_limit() {
    let rig = rig().await;
    let history = json!([{"id":"old","role":"user","content":"a".repeat(2250)},
        {"id":"answer","role":"assistant","content":"ok","contextUsage":{"inputTokens":120,"prefixEstimate":750}}]);
    rig.write("t", &history.to_string());
    rig.backend.handoff.store(true, Ordering::Relaxed);
    let feed = rig.feed();
    rig.send("t", "u1").await;
    rig.dispatch_with("t", json!({"limit":1000})).await;
    // 本地 750 + 120，实报锚点仅 120，未到 1000 硬线。
    send_all(&feed, &[&"x".repeat(360)]).await;
    rig.wait("提前预约", || {
        rig.backend
            .interrupts
            .lock()
            .iter()
            .any(|n| n["action"] == "prepare_handoff")
    })
    .await;
    send_all(&feed, &[RECEIPT]).await;
    drop(feed);
    let next = rig.asked("t").await;
    assert_eq!(next["kind"], "compact");
    assert_eq!(next["continuation"], true);
}
