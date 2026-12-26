//! 与 VCP 服务器的连接：发送请求、把响应字节交给话题、发送控制通知。

use std::{fmt, time::Duration};

use reqwest::header::{HeaderMap, HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde::Deserialize;
use serde_json::value::RawValue;
use tokio::sync::mpsc;
use tokio_util::{
    sync::{CancellationToken, DropGuard},
    task::TaskTracker,
};

use super::reply::{describe_error, js};
use crate::error::{ServiceError, ServiceResult};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const CONTROL_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_ERROR_BODY: usize = 64 * 1024;
/// 话题来不及处理时最多积压的网络分片；再多就停止读取。
const BACKLOG: usize = 16;

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Transport {
    pub url: String,
    pub interrupt_url: String,
    pub api_key: String,
}

impl fmt::Debug for Transport {
    fn fmt(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("Transport")
    }
}

impl Transport {
    pub fn validate(&self) -> ServiceResult<()> {
        let valid = |url: &str| reqwest::Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https"));
        if valid(&self.url) && valid(&self.interrupt_url) {
            Ok(())
        } else {
            Err(ServiceError::InvalidRequest("无效的服务器地址".into()))
        }
    }

    fn headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::from_iter([(CONTENT_TYPE, HeaderValue::from_static("application/json"))]);
        if let Ok(mut key) = HeaderValue::from_str(&format!("Bearer {}", self.api_key)) {
            key.set_sensitive(true);
            headers.insert(AUTHORIZATION, key);
        }
        headers
    }
}

pub enum Incoming {
    Open { handoff: bool },
    Bytes(Vec<u8>),
    End,
    Failed(String),
}

pub struct Upstream(reqwest::Client);

impl Upstream {
    pub fn new() -> anyhow::Result<Self> {
        // 与 Electron 主进程的 fetch 一致：不读取系统代理。
        Ok(Self(reqwest::Client::builder().no_proxy().connect_timeout(CONNECT_TIMEOUT).build()?))
    }

    pub fn open(&self, tasks: &TaskTracker, transport: &Transport, body: Box<RawValue>) -> (mpsc::Receiver<Incoming>, DropGuard) {
        let (send, receive) = mpsc::channel(BACKLOG);
        let cancel = CancellationToken::new();
        let request = self.0.post(&transport.url).headers(transport.headers()).body(String::from(Box::<str>::from(body)));
        let stop = cancel.clone();
        tasks.spawn(async move {
            tokio::select! {
                () = stop.cancelled() => {}
                () = read(request, send) => {}
            }
        });
        (receive, cancel.drop_guard())
    }

    /// 中止的通知。不等待结果：断开连接同样会让后端中止。中止是终局，与其他通知谁先到都一样。
    pub fn notify(&self, tasks: &TaskTracker, transport: &Transport, body: serde_json::Value) {
        tasks.spawn(control(self.0.clone(), transport.clone(), body));
    }

    /// 一条请求的让出预约与撤销：逐个发送，前一个有了答复才发下一个。发送端丢弃后，已排上的仍会送完。
    pub fn in_order(&self, tasks: &TaskTracker, transport: &Transport) -> mpsc::UnboundedSender<serde_json::Value> {
        let (send, mut receive) = mpsc::unbounded_channel();
        let (client, transport) = (self.0.clone(), transport.clone());
        tasks.spawn(async move {
            while let Some(body) = receive.recv().await {
                control(client.clone(), transport.clone(), body).await;
            }
        });
        send
    }
}

async fn control(client: reqwest::Client, transport: Transport, body: serde_json::Value) {
    let request = client.post(&transport.interrupt_url).headers(transport.headers()).timeout(CONTROL_TIMEOUT).body(body.to_string());
    if let Err(error) = request.send().await {
        tracing::warn!(error = %error.without_url(), "control notice failed");
    }
}

async fn read(request: reqwest::RequestBuilder, send: mpsc::Sender<Incoming>) {
    let result = async {
        let mut response = request.send().await.map_err(describe)?;
        if !response.status().is_success() {
            let status = response.status().as_u16();
            let mut text = vec![];
            while let (true, Ok(Some(bytes))) = (text.len() < MAX_ERROR_BODY, response.chunk().await) {
                text.extend_from_slice(&bytes);
            }
            let payload = js::parse(&js::u(&String::from_utf8_lossy(&text))).ok();
            return Err(describe_error(payload.as_ref(), Some(status)));
        }
        let handoff = response.headers().get("x-vcp-tool-loop-handoff").is_some_and(|value| value == "1");
        let _ = send.send(Incoming::Open { handoff }).await;
        while let Some(bytes) = response.chunk().await.map_err(describe)? {
            if send.send(Incoming::Bytes(bytes.to_vec())).await.is_err() {
                break;
            }
        }
        Ok(())
    };
    let last = match result.await {
        Ok(()) => Incoming::End,
        Err(error) => Incoming::Failed(error),
    };
    let _ = send.send(last).await;
}

fn describe(error: reqwest::Error) -> String {
    let error = error.without_url();
    let mut cause: &dyn std::error::Error = &error;
    while let Some(source) = cause.source() {
        cause = source;
    }
    if error.is_connect() || error.is_timeout() {
        format!("无法连接到 VCP 服务器（{cause}）")
    } else {
        format!("连接中断（{cause}）")
    }
}
