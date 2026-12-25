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
    turn::Submit,
    view::{Cursor, Phase},
    view_routes, ChatCore,
};
use crate::{
    config::{Cli, ServiceConfig},
    domain::{OwnerType, TopicKey},
    ingest::Reconciler,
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

const DONE: &[u8] = b"data: [DONE]\n\n";

impl Rig {
    fn feed(&self) -> mpsc::Sender<Result<Vec<u8>, std::io::Error>> {
        let (send, receive) = mpsc::channel(1024);
        self.backend.feeds.lock().push(receive);
        send
    }

    fn submit(&self, topic_id: &str, id: &str, edit: Value) -> Submit {
        serde_json::from_value(json!({
            "topic": topic(topic_id),
            "edit": edit,
            "reply": { "id": id, "name": "砚", "prefixEstimate": 7 },
            "transport": { "url": format!("{}/chat", self.base), "interruptUrl": format!("{}/interrupt", self.base), "apiKey": "secret" },
            "body": { "messages": [], "stream": true, "requestId": id },
        }))
        .unwrap()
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

    fn journals(&self) -> usize {
        std::fs::read_dir(self.dir.path().join("databases/chat_core_turns")).map_or(0, |files| files.count())
    }

    async fn until(&self, id: &str, wanted: Phase) {
        let mut changed = self.core.turns.views.subscribe();
        let wait = async {
            while self.core.turns.views.phase(id) != Some(wanted) {
                changed.changed().await.unwrap();
            }
        };
        if tokio::time::timeout(Duration::from_secs(15), wait).await.is_err() {
            panic!("{id} stayed {:?}, wanted {wanted:?}", self.core.turns.views.phase(id));
        }
    }

    fn frame(&self, cursor: &mut Cursor) -> Value {
        self.core.turns.views.frame(cursor).map_or(Value::Null, |frame| serde_json::from_str(&frame).unwrap())
    }
}

fn user(id: &str) -> Value {
    json!({ "append": [{ "id": id, "role": "user", "content": "你好" }] })
}

#[tokio::test(flavor = "multi_thread")]
async fn a_reply_finishes_and_is_saved_with_no_window_watching() {
    let rig = rig().await;
    // 旧消息的数字写法、键顺序与空白都不能变。
    let old = r#"{ "z": 1.0, "id": "m0",   "a": 1e2 }"#;
    rig.write("t", &format!("[{old}]"));
    let feed = rig.feed();
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    assert_eq!(rig.history("t").len(), 2, "用户消息先落盘");
    feed.send(Ok(text("你"))).await.unwrap();
    feed.send(Ok(text("好"))).await.unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until("r1", Phase::Completed).await;
    let history = rig.history("t");
    assert_eq!(history[2]["content"], "你好");
    assert_eq!(history[2]["finishReason"], "completed");
    assert_eq!(history[2]["name"], "砚");
    assert!(std::fs::read_to_string(rig.path("t")).unwrap().contains(old));
    assert_eq!(rig.backend.requests.lock()[0]["requestId"], "r1");
    assert_eq!(rig.journals(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn late_and_slow_windows_see_everything_exactly_once() {
    let rig = rig().await;
    let feed = rig.feed();
    let mut early = Cursor::new(vec![topic("t")]);
    let mut other = Cursor::new(vec![topic("elsewhere")]);
    assert_eq!(rig.frame(&mut early)["reset"], true);
    rig.frame(&mut other);
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    let mut seen = String::new();
    let mut frames = 0;
    let mut collect = |frame: Value| {
        frames += usize::from(!frame.is_null());
        for turn in frame["turns"].as_array().into_iter().flatten() {
            for item in turn["append"].as_array().into_iter().flatten() {
                seen.push_str(item["text"].as_str().unwrap());
            }
        }
    };
    let mut expected = String::new();
    for n in 0..300 {
        expected.push_str(&format!("{n}😀"));
        feed.send(Ok(text(&format!("{n}😀")))).await.unwrap();
        if n % 100 == 0 {
            tokio::time::sleep(Duration::from_millis(5)).await;
            collect(rig.frame(&mut early));
        }
    }
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until("r1", Phase::Completed).await;
    collect(rig.frame(&mut early));
    assert_eq!(seen, expected);
    assert!(frames <= 5, "慢的窗口应当合并，实际 {frames} 帧");
    assert!(rig.frame(&mut early).is_null());
    let late = rig.frame(&mut Cursor::new(vec![topic("t")]));
    assert_eq!(late["turns"][0]["append"][0]["text"], expected);
    assert_eq!(late["turns"][0]["messages"].as_array().unwrap().len(), 2);
    assert!(rig.frame(&mut other).is_null(), "没有看这个话题的窗口不收正文");
}

#[tokio::test(flavor = "multi_thread")]
async fn stopping_keeps_the_part_that_arrived_and_tells_the_backend() {
    let rig = rig().await;
    let feed = rig.feed();
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    feed.send(Ok(text("一半"))).await.unwrap();
    rig.until("r1", Phase::Streaming).await;
    rig.core.turns.stop("r1").unwrap();
    rig.until("r1", Phase::Cancelled).await;
    let history = rig.history("t");
    assert_eq!((&history[1]["content"], &history[1]["finishReason"]), (&json!("一半"), &json!("cancelled")));
    rig.closing.cancel();
    rig.core.finish().await;
    assert_eq!(rig.backend.interrupts.lock()[0]["requestId"], "r1");
    rig.core.turns.stop("r1").unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn broken_and_refused_requests_are_saved_as_failures() {
    let rig = rig().await;
    let feed = rig.feed();
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    feed.send(Ok(text("开头"))).await.unwrap();
    rig.until("r1", Phase::Streaming).await;
    feed.send(Err(std::io::Error::other("reset"))).await.unwrap();
    rig.until("r1", Phase::Failed).await;
    assert!(rig.history("t")[1]["content"].as_str().unwrap().starts_with("开头\n\n> [!WARNING]"));
    rig.core.turns.submit(rig.submit("t", "r2", user("u2"))).await.unwrap();
    rig.until("r2", Phase::Failed).await;
    assert_eq!(rig.history("t")[3]["content"], "[系统错误] HTTP 502：上游不可用");
}

#[tokio::test(flavor = "multi_thread")]
async fn one_topic_has_one_reply_and_topics_do_not_block_each_other() {
    let rig = rig().await;
    let (second, first) = (rig.feed(), rig.feed());
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    rig.until("r1", Phase::Waiting).await;
    let refused = rig.core.turns.submit(rig.submit("t", "r2", user("u2"))).await;
    assert!(refused.is_err());
    assert_eq!(rig.history("t").len(), 1, "被拒绝的提交不改历史");
    while rig.backend.requests.lock().is_empty() {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    rig.core.turns.submit(rig.submit("t2", "r3", user("u3"))).await.unwrap();
    second.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until("r3", Phase::Completed).await;
    first.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until("r1", Phase::Completed).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn messages_written_by_others_meanwhile_survive() {
    let rig = rig().await;
    let feed = rig.feed();
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    let mut history = rig.history("t");
    history.push(json!({ "id": "plugin", "role": "system", "content": "x" }));
    rig.write("t", &serde_json::to_string(&history).unwrap());
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until("r1", Phase::Completed).await;
    let ids: Vec<_> = rig.history("t").iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect();
    assert_eq!(ids, ["u1", "r1", "plugin"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_reply_replaces_the_old_one_and_what_follows() {
    let rig = rig().await;
    rig.write("t", r#"[{"id":"u1"},{"id":"old"},{"id":"later"}]"#);
    let feed = rig.feed();
    rig.core.turns.submit(rig.submit("t", "new", json!({ "removeFrom": "old" }))).await.unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until("new", Phase::Completed).await;
    let ids: Vec<_> = rig.history("t").iter().map(|m| m["id"].as_str().unwrap().to_owned()).collect();
    assert_eq!(ids, ["u1", "new"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn an_unsaved_reply_is_kept_and_saved_before_the_next_one() {
    let rig = rig().await;
    let feed = rig.feed();
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    let good = std::fs::read_to_string(rig.path("t")).unwrap();
    rig.write("t", "损坏");
    feed.send(Ok(text("重要"))).await.unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    rig.until("r1", Phase::Unsaved).await;
    assert_eq!(std::fs::read_to_string(rig.path("t")).unwrap(), "损坏", "不覆盖读不懂的文件");
    assert_eq!(rig.journals(), 1);
    rig.write("t", &good);
    rig.core.turns.submit(rig.submit("t", "r2", user("u2"))).await.unwrap();
    assert_eq!(rig.history("t")[1]["content"], "重要");
    rig.until("r2", Phase::Failed).await;
    assert_eq!(rig.journals(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_crash_loses_at_most_the_last_second() {
    let rig = rig().await;
    let feed = rig.feed();
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    feed.send(Ok(text("写到一半"))).await.unwrap();
    for _ in 0..500 {
        if rig.journals() > 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // 第二个核心打开同一目录，相当于前一个突然消失后重新启动。
    let restarted = open_core(rig.dir.path(), &CancellationToken::new());
    restarted.recover().await;
    let history = rig.history("t");
    assert!(history[1]["content"].as_str().unwrap().starts_with("写到一半"));
    assert_eq!(history[1]["finishReason"], "failed");
    assert_eq!(rig.journals(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn closing_the_service_saves_replies_in_progress() {
    let rig = rig().await;
    let feed = rig.feed();
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    feed.send(Ok(text("未完"))).await.unwrap();
    rig.until("r1", Phase::Streaming).await;
    rig.closing.cancel();
    rig.core.finish().await;
    assert!(rig.history("t")[1]["content"].as_str().unwrap().starts_with("未完"));
    assert!(rig.core.turns.submit(rig.submit("t2", "r2", user("u2"))).await.is_err());
}

#[tokio::test(flavor = "multi_thread")]
async fn windows_may_only_watch() {
    let rig = rig().await;
    let feed = rig.feed();
    let router = command_routes().merge(view_routes(rig.core.clone())).with_state(rig.core.clone());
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
    assert!(foreign.headers().get("access-control-allow-origin").is_none());
    let preflight = client.request(reqwest::Method::OPTIONS, &url).header("origin", "null").send().await.unwrap();
    assert_eq!(preflight.headers()["access-control-allow-origin"], "null");

    let mut stream = request("view", "null").send().await.unwrap().bytes_stream();
    rig.core.turns.submit(rig.submit("t", "r1", user("u1"))).await.unwrap();
    feed.send(Ok(text("到窗口"))).await.unwrap();
    feed.send(Ok(DONE.to_vec())).await.unwrap();
    let mut received = String::new();
    let read = async {
        while !received.contains("\"phase\":\"completed\"") {
            received.push_str(&String::from_utf8_lossy(&stream.next().await.unwrap().unwrap()));
        }
    };
    tokio::time::timeout(Duration::from_secs(15), read).await.unwrap();
    assert!(received.contains("到窗口"));
    rig.closing.cancel();
    let ended = async { while stream.next().await.is_some() {} };
    tokio::time::timeout(Duration::from_secs(5), ended).await.expect("服务关闭时视图随之结束");
}
