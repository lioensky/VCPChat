//! 群成员一次发言的请求体：系统提示、历史投影、邀请指令、模型参数、作者信息。
//! 移植自 `Groupmodules/groupRequest.js` 的 `buildGroupSpeakerRequest`（那份 JS 现在只剩游戏对局在用），
//! 输出与它逐字节相同；验收夹具在 `tests/core-request/group-fixtures/`，说明见 `docs/VChat-Core-Group.md` §4。
//!
//! [`load`] 读文件，[`build`] 是纯函数：缺材料时返回 [`Failure::Missing`]，取到后再调一次。
//! 群聊的规则与单聊不同，凡是下面写了的都以这里为准：正文一律由历史重拼并加发言者前缀、
//! 附件的文字说明另有一套写法、媒体附件用原文件的字节、不套成员的正则规则、不做上下文预算与压缩。

use std::path::{Path, PathBuf};

use base64::Engine;

use super::body::{self, Message, Meta};
use super::content::{apply_text, live_label, origin, strip_thought_chains, text_source};
use super::inputs::read_json;
use super::jsx::{
    blank, has, is, is_true, iso_string, merge, number_of, obj, parse_float, parse_int,
    replace_literal_all, set, spread, starts, str_of, string_of, text, truthy, write_value,
};
use super::{
    canvas_text, rules, select, Failure, Materials, Need, Needs, SurfaceHostedFc, SurfaceSpec,
    CANVAS_PLACEHOLDER, WORKSPACE_HINT,
};
use crate::core::reply::js::{eq, trim, trim_start, u, JsStr, Value};
use crate::core::topic::Author;
use crate::core::upstream::Transport;

const WATCHER_PLACEHOLDER: &str = "{{VCPChatGroupSessionWatcher}}";
const NAME_PLACEHOLDER: &str = "{{VCPChatAgentName}}";
const DEFAULT_INVITE: &str = "[系统邀请指令:] 现在轮到你 {{VCPChatAgentName}} 发言了。";
/// 核心给失败且没有正文的回复写的终稿（`reply/mod.rs` 的 `write_content`）。
const FAILED_PREFIX: &str = "[系统错误] ";
pub(super) const AVATAR_EXTENSIONS: [&str; 5] = [".png", ".jpg", ".jpeg", ".gif", ".webp"];
/// 上下文窗口的缺省与上下限（`groupContextWindow.js`）。
const WINDOW: (f64, f64, f64) = (100.0, 1.0, 10000.0);

/// 核心决定请这位成员说的一次。
#[derive(Clone)]
pub struct Turn {
    pub group_id: String,
    pub topic_id: String,
    pub speaker: String,
    /// 回复标识，写进请求体的 `messageId` 与 `requestId`。
    pub id: String,
    /// 触发这一轮的消息；邀请、开场、重做没有。
    pub answers: Option<String>,
    /// 这一次的邀请指令，优先于群配置的。
    pub prompt: Option<String>,
    pub instruction: Option<String>,
    /// 异构视角（如手机端）的组装参数；为 None 时 100% 走原桌面路径。
    pub surface: Option<SurfaceSpec>,
}

/// 历史文件此刻的修改时间与大小，会话监视占位符要用。
pub struct Stat {
    /// Node 的 `mtimeMs`：毫秒，带小数。
    pub mtime_ms: f64,
    pub size: f64,
}

/// 只依赖文件的输入。
pub struct Loaded {
    pub turn: Turn,
    pub settings: Value,
    pub group: Value,
    /// 发言成员的配置。
    pub member: Value,
    /// 群成员表里每一位的名字；配置读不到的为 None。
    pub names: Vec<(JsStr, Option<Value>)>,
    pub history: Value,
    pub rules_user: Option<Value>,
    pub rules_official: Option<Value>,
    pub stat: Stat,
    /// 发言成员的头像文件名与修改时间（取不到时间时为 None）。
    pub avatar: Option<(String, Option<f64>)>,
}

/// 文件之外的东西：主进程推送的两个目录、此刻的时间、媒体文件的读取。
pub struct Scene<'a> {
    /// 主进程的 `USER_DATA_DIR`。
    pub user_data_root: JsStr,
    /// 主进程的 `AGENT_DIR`，头像地址按它写。
    pub agents_root: JsStr,
    /// 毫秒。
    pub now: f64,
    /// 媒体附件的来源 → 原文件的 base64；读不到为 None。
    pub media: &'a dyn Fn(&[u16]) -> Option<String>,
}

pub struct Built {
    pub body: Vec<u8>,
    pub transport: Transport,
    pub name: Option<String>,
    pub author: Author,
}

fn invalid<T>(reason: impl Into<String>) -> Result<T, Failure> {
    Err(Failure::Invalid(reason.into()))
}

/// 标识只能是一层目录名。
fn plain_id(id: &str) -> bool {
    !id.is_empty() && !id.contains(['\\', '/', ':']) && id != "." && id != ".."
}

/// `a || b || …`
fn first<'a>(candidates: &[Option<&'a Value>]) -> Option<&'a Value> {
    candidates
        .iter()
        .copied()
        .flatten()
        .find(|value| value.truthy())
}

fn cat(pieces: &[&[u16]]) -> JsStr {
    pieces.concat()
}

pub(super) fn mtime_ms(path: &Path) -> Option<f64> {
    let modified = std::fs::metadata(path).ok()?.modified().ok()?;
    let since = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    Some(since.as_secs() as f64 * 1000.0 + f64::from(since.subsec_nanos()) / 1e6)
}

/// `normalizeUniqueStringArray(config.members)`
fn members(group: &Value) -> Vec<&[u16]> {
    let mut out: Vec<&[u16]> = Vec::new();
    for id in group
        .get("members")
        .and_then(Value::as_arr)
        .unwrap_or_default()
        .iter()
        .filter_map(Value::as_str)
    {
        if !blank(id) && !out.contains(&id) {
            out.push(id);
        }
    }
    out
}

/// 读出一次发言要用的文件。检查的先后与 JS 相同，所以几处都有问题时报的是同一条。
pub fn load(app_data: &Path, turn: Turn) -> Result<Loaded, Failure> {
    let agents = app_data.join("Agents");
    let agent = |id: &str| -> Option<Value> {
        let config = read_json(&agents.join(id).join("config.json")).filter(|_| plain_id(id))?;
        (matches!(config, Value::Obj(_)) && !truthy(config.get("error"))).then_some(config)
    };
    let group = read_json(
        &app_data
            .join("AgentGroups")
            .join(&turn.group_id)
            .join("config.json"),
    )
    .filter(|group| {
        plain_id(&turn.group_id) && matches!(group, Value::Obj(_)) && !truthy(group.get("error"))
    });
    let Some(group) = group else {
        return invalid(format!("未找到群组配置: {}", turn.group_id));
    };
    let Some(member) = agent(&turn.speaker) else {
        return invalid(format!("未找到成员 {} 的配置。", turn.speaker));
    };

    let file: PathBuf = app_data
        .join("UserData")
        .join(&turn.group_id)
        .join("topics")
        .join(&turn.topic_id)
        .join("history.json");
    let listed = group
        .get("topics")
        .and_then(Value::as_arr)
        .unwrap_or_default()
        .iter()
        .any(|topic| is(topic.get("id"), &turn.topic_id));
    if !listed || !plain_id(&turn.topic_id) || !file.exists() {
        return invalid("目标群聊话题或历史已不存在");
    }
    let Some(history) = read_json(&file).filter(|history| matches!(history, Value::Arr(_))) else {
        return invalid("无法读取目标话题");
    };
    let size = std::fs::metadata(&file).map_or(0.0, |meta| meta.len() as f64);
    let stat = Stat {
        mtime_ms: mtime_ms(&file).unwrap_or(0.0),
        size,
    };

    let names = members(&group)
        .into_iter()
        .map(|id| {
            (
                id.to_vec(),
                agent(&String::from_utf16_lossy(id)).and_then(|config| config.get("name").cloned()),
            )
        })
        .collect();
    let avatar = AVATAR_EXTENSIONS
        .iter()
        .map(|ext| format!("avatar{ext}"))
        .find_map(|name| {
            let path = agents.join(&turn.speaker).join(&name);
            path.exists().then(|| (name, mtime_ms(&path)))
        });
    Ok(Loaded {
        turn,
        settings: read_json(&app_data.join("settings.json")).unwrap_or(Value::Obj(Vec::new())),
        group,
        member,
        names,
        history,
        rules_user: read_json(&app_data.join("VCPChatTarven.json")),
        rules_official: read_json(&app_data.join("VCPChatTarven.official.json")),
        stat,
        avatar,
    })
}

// ---- 路径与时间 ----

/// 主进程 `path.join(root, …parts)` 的结果；根目录已经是本机的写法。
pub(super) fn join(root: &[u16], parts: &[&str]) -> JsStr {
    let sep = if root.contains(&92) { 92 } else { 47 };
    let mut out = root[..root
        .iter()
        .rposition(|&c| c != 92 && c != 47)
        .map_or(0, |i| i + 1)]
        .to_vec();
    for part in parts {
        out.push(sep);
        out.extend(u(part));
    }
    out
}

/// Node 的 `url.pathToFileURL(path).toString()`：路径是主进程 `path.join` 出来的绝对路径。
/// 认不出写法（相对路径）时为 None。要转义的字符集按 Node 24 实测（`group.cases.json`）。
pub fn file_url(path: &[u16]) -> Option<String> {
    let text = String::from_utf16_lossy(path);
    let encode = |part: &str, out: &mut String| {
        for byte in part.bytes() {
            let plain = byte.is_ascii_alphanumeric() || b"!$&'()*+,-./:;=@_".contains(&byte);
            if plain {
                out.push(char::from(byte));
            } else {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    };
    let mut out = String::from("file://");
    if let Some(unc) = text.strip_prefix(r"\\") {
        // `\\主机\共享\…`：主机名进地址的主机部分，写成小写。
        let (host, rest) = unc.split_once('\\')?;
        if host.is_empty() || !host.is_ascii() {
            return None;
        }
        out.push_str(&host.to_ascii_lowercase());
        out.push('/');
        encode(&rest.replace('\\', "/"), &mut out);
    } else if text.as_bytes().get(1) == Some(&b':') && text.as_bytes()[0].is_ascii_alphabetic() {
        out.push('/');
        encode(&text.replace('\\', "/"), &mut out);
    } else if text.starts_with('/') {
        // POSIX 路径里的反斜杠是文件名的一部分，照样转义。
        encode(&text, &mut out);
    } else {
        return None;
    }
    Some(out)
}

/// `toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })`：按东八区写成 `HH:mm:ss`。
fn shanghai_time(ms: f64) -> String {
    let f = super::jsx::fields(ms + 8.0 * 3_600_000.0);
    format!("{:02}:{:02}:{:02}", f.hour, f.minute, f.second)
}

/// `JSON.stringify(await readSessionWatcher(…))`：历史文件此刻的状态。
fn session_watcher(loaded: &Loaded, scene: &Scene) -> Result<JsStr, Failure> {
    let turn = &loaded.turn;
    // Node 的 `stats.mtime` 是四舍五入到毫秒的 `mtimeMs`。
    let modified = loaded.stat.mtime_ms.round();
    let iso = |ms: f64| {
        iso_string(ms)
            .map(|iso| text(&iso))
            .ok_or_else(|| Failure::Invalid("Invalid time value".into()))
    };
    let session = obj(vec![
        ("groupId", text(&turn.group_id)),
        ("topicId", text(&turn.topic_id)),
        (
            "filePath",
            Value::Str(join(
                &scene.user_data_root,
                &[&turn.group_id, "topics", &turn.topic_id, "history.json"],
            )),
        ),
        ("lastModified", iso(modified)?),
        ("lastModifiedDisplay", text(&shanghai_time(modified))),
        ("modifiedTimestamp", Value::Num(modified)),
        ("size", Value::Num(loaded.stat.size)),
        (
            "messageCount",
            Value::Num(loaded.history.as_arr().map_or(0, <[Value]>::len) as f64),
        ),
    ]);
    let watcher = obj(vec![
        ("status", text("active")),
        ("currentSession", session),
        ("timestamp", iso(scene.now)?),
        ("displayTime", text(&shanghai_time(scene.now))),
    ]);
    let mut out = String::new();
    write_value(&mut out, &watcher);
    Ok(u(&out))
}

// ---- 媒体文件 ----

/// `decodeURIComponent`；写法不合法（JS 抛 URIError）时为 None。
fn decode_uri_component(source: &[u16]) -> Option<JsStr> {
    let hex = |at: usize| -> Option<u8> {
        let digit = |c: u16| char::from_u32(u32::from(c)).and_then(|c| c.to_digit(16));
        Some((digit(*source.get(at)?)? * 16 + digit(*source.get(at + 1)?)?) as u8)
    };
    let mut out = Vec::with_capacity(source.len());
    let mut at = 0;
    while at < source.len() {
        if source[at] != 37 {
            out.push(source[at]);
            at += 1;
            continue;
        }
        let lead = hex(at + 1)?;
        at += 3;
        let size = match lead {
            0x00..=0x7f => 1,
            0xc0..=0xdf => 2,
            0xe0..=0xef => 3,
            0xf0..=0xf7 => 4,
            _ => return None,
        };
        let mut bytes = vec![lead];
        for _ in 1..size {
            if source.get(at) != Some(&37) {
                return None;
            }
            bytes.push(hex(at + 1)?);
            at += 3;
        }
        // 过长编码、代理项、超出范围的码位都不是合法的 UTF-8。
        out.extend(std::str::from_utf8(&bytes).ok()?.encode_utf16());
    }
    Some(out)
}

/// `fileManager.getFileAsBase64` 认的路径：`file://` 之后的部分解码，Windows 上去掉开头的一个斜杠。
pub fn media_path(source: &[u16], windows: bool) -> Option<JsStr> {
    if !starts(source, "file://") {
        return None;
    }
    let path = decode_uri_component(&source[7..])?;
    Some(if windows && path.first() == Some(&47) {
        path[1..].to_vec()
    } else {
        path
    })
}

/// 媒体附件原文件的 base64（群聊不重编码）。读不到、不是 `file://` 地址时为 None。
/// 相对路径不读：主进程按它自己的工作目录解析，核心的工作目录不同。
pub fn read_media(source: &[u16]) -> Option<String> {
    let path = PathBuf::from(String::from_utf16(&media_path(source, cfg!(windows))?).ok()?);
    if !path.is_absolute() {
        return None;
    }
    Some(base64::engine::general_purpose::STANDARD.encode(std::fs::read(path).ok()?))
}

// ---- 附件 ----

struct Facts<'a> {
    attachment: &'a Value,
    data: Option<&'a Value>,
}

impl<'a> Facts<'a> {
    /// 元数据可能在 `_fileManagerData` 里，也可能在顶层（上下文编辑、拖拽追加后）。
    fn of(attachment: &'a Value) -> Self {
        Self {
            attachment,
            data: attachment
                .get("_fileManagerData")
                .filter(|data| data.truthy()),
        }
    }

    fn data(&self, key: &str) -> Option<&'a Value> {
        self.data.and_then(|data| data.get(key))
    }

    fn own(&self, key: &str) -> Option<&'a Value> {
        self.attachment.get(key)
    }

    /// `data[key] || att[key]`
    fn either(&self, key: &str) -> Option<&'a Value> {
        first(&[self.data(key), self.own(key)])
    }

    fn kind(&self) -> JsStr {
        self.either("type")
            .map(|kind| string_of(Some(kind)))
            .unwrap_or_default()
    }

    fn frames(&self) -> Option<&'a [Value]> {
        self.either("imageFrames")
            .and_then(Value::as_arr)
            .filter(|frames| !frames.is_empty())
    }

    fn live(&self) -> bool {
        is_true(self.data("isLiveReference")) || is_true(self.own("isLiveReference"))
    }
}

/// `formatLiveReferenceContextBlock`
fn live_block(
    facts: &Facts,
    shown: &[u16],
    extracted: Option<&Value>,
    materials: &Materials,
    needs: &mut Needs,
) -> JsStr {
    let mut merged = merge(spread(Some(facts.attachment)), spread(facts.data));
    set(&mut merged, "isLiveReference", Value::Bool(true));
    let name = first(&[facts.own("name"), facts.data("name")])
        .map_or_else(|| u("未知文件"), |name| string_of(Some(name)));
    let head = cat(&[&u("[附加文件: "), shown, &u(" (")]);
    let origin = origin(&merged);
    let (binary, oversize) = (
        is_true(merged.get("binarySkipped")),
        is_true(merged.get("oversizePathOnly")),
    );
    if binary {
        return cat(&[
            &head,
            &origin,
            &u(" · 二进制文件数据已拦截未内联，可按需通过工具读取该路径)]"),
        ]);
    }
    if oversize {
        return cat(&[
            &head,
            &origin,
            &u(" · 超大文件未内联全文，可按需通过工具分片读取该路径)]"),
        ]);
    }
    // 其余情形要看源文件此刻的状态：读文件、搬家重定位、编码探测都在主进程。
    let key = first(&[
        merged.get("sourcePath"),
        merged.get("internalPath"),
        merged.get("src"),
    ])
    .map(|key| string_of(Some(key)))
    .unwrap_or_default();
    let Some((_, snapshot)) = materials
        .live_references
        .iter()
        .find(|(known, _)| *known == key)
    else {
        needs.push(Need::LiveReference {
            key,
            attachment: merged,
        });
        return Vec::new();
    };
    let status = snapshot.get("status").filter(|status| status.truthy());
    let fallback = || {
        if truthy(merged.get("binarySkipped")) {
            "binary_skipped"
        } else if truthy(merged.get("oversizePathOnly")) {
            "oversize_path_only"
        } else {
            "live"
        }
    };
    let status_is =
        |name: &str| status.map_or_else(|| fallback() == name, |status| is(Some(status), name));
    if status_is("binary_skipped") {
        return cat(&[
            &head,
            &origin,
            &u(" · 二进制文件数据已拦截未内联，可按需通过工具读取该路径)]"),
        ]);
    }
    if status_is("oversize_path_only") {
        return cat(&[
            &head,
            &origin,
            &u(" · 超大文件未内联全文，可按需通过工具分片读取该路径)]"),
        ]);
    }
    let close = cat(&[&u("\n[/附加文件结束: "), &name, &u("]")]);
    if status_is("missing") {
        return match str_of(extracted).filter(|text| !text.is_empty()) {
            Some(text) => cat(&[
                &head,
                &origin,
                &u(" · 源文件当前未在原路径找到，以下为附加时的历史快照)]\n"),
                text,
                &close,
            ]),
            None => cat(&[
                &head,
                &origin,
                &u(" · 源文件当前未在原路径找到，无可用文本快照)]"),
            ]),
        };
    }
    let body = match str_of(snapshot.get("text")) {
        Some(live) => live.to_vec(),
        None => extracted
            .map(|text| string_of(Some(text)))
            .unwrap_or_default(),
    };
    cat(&[&head, &live_label(&merged), &u(")]\n"), &body, &close])
}

/// 文档附件在历史里没有正文（上传来的，或旧版本留下的乱码）：与单聊同一种取法，向主进程取一次（`Need::AttachmentText`）。
/// 答复到了的，把正文并进附件再往下拼；所有者随后把同一份写回历史（`topic/attachment_text.rs`），下一次不再问。
fn with_text(attachment: &Value, materials: &Materials, needs: &mut Needs) -> Option<Value> {
    let data = merge(
        spread(Some(attachment)),
        spread(attachment.get("_fileManagerData")),
    );
    let (source, kind) = text_source(attachment, &data)?;
    let Some((_, answer)) = materials
        .attachment_texts
        .iter()
        .find(|(key, _)| *key == source)
    else {
        let name = first(&[attachment.get("name"), data.get("name")])
            .map(|name| string_of(Some(name)))
            .unwrap_or_default();
        needs.push(Need::AttachmentText { source, kind, name });
        return None;
    };
    let mut filled = attachment.clone();
    let inner = match &mut filled {
        Value::Obj(own) => own
            .iter_mut()
            .find(|(key, value)| eq(key, "_fileManagerData") && matches!(value, Value::Obj(_)))
            .map(|(_, inner)| inner),
        _ => None,
    };
    match inner {
        Some(inner) => apply_text(inner, answer, 0.0),
        None => apply_text(&mut filled, answer, 0.0),
    }
    Some(filled)
}

/// `attachmentText`：一件附件在正文里的文字说明。
fn attachment_text(attachment: &Value, materials: &Materials, needs: &mut Needs) -> JsStr {
    let facts = Facts::of(attachment);
    let shown = first(&[
        facts.data("internalPath"),
        facts.own("internalPath"),
        facts.own("localPath"),
        facts.own("src"),
        facts.own("name"),
    ])
    .map_or_else(|| u("未知文件"), |shown| string_of(Some(shown)));
    let extracted = facts.either("extractedText");
    let lead = u("\n\n");
    if facts.live() {
        return cat(&[
            &lead,
            &live_block(&facts, &shown, extracted, materials, needs),
        ]);
    }
    if let Some(frames) = facts.frames() {
        let count = u(&frames.len().to_string());
        let summary = extracted
            .map(|text| string_of(Some(text)))
            .unwrap_or_default();
        return cat(&[
            &lead,
            &u("[附加文件: "),
            &shown,
            &u(" (扫描版/图像型PDF，已内联 "),
            &count,
            &u(" 页多模态图像)]\n"),
            &summary,
        ]);
    }
    if let Some(body) = str_of(extracted).filter(|body| !blank(body)) {
        let name = facts
            .own("name")
            .filter(|name| name.truthy())
            .map_or_else(|| u("未知文件"), |name| string_of(Some(name)));
        return cat(&[
            &lead,
            &u("[附加文件: "),
            &shown,
            &u("]\n"),
            body,
            &u("\n[/附加文件结束: "),
            &name,
            &u("]"),
        ]);
    }
    // 取过正文而没取到：照实写明（同单聊），不留一行只有路径的说明。
    if let Some(reason) = facts.either("extractionError") {
        return cat(&[
            &lead,
            &u("[附加文件: "),
            &shown,
            &u(" (正文提取失败："),
            &string_of(Some(reason)),
            &u(")]"),
        ]);
    }
    let kind = facts.kind();
    for (prefix, label) in [
        ("audio/", "[附加音频: "),
        ("video/", "[附加视频: "),
        ("image/", "[附加图片: "),
    ] {
        if starts(&kind, prefix) {
            return cat(&[&lead, &u(label), &shown, &u("]")]);
        }
    }
    if kind.is_empty() {
        Vec::new()
    } else {
        cat(&[&lead, &u("[附加文件: "), &shown, &u(" (无法预览文本内容)]")])
    }
}

fn image_part(url: JsStr) -> Value {
    obj(vec![
        ("type", text("image_url")),
        ("image_url", obj(vec![("url", Value::Str(url))])),
    ])
}

/// `attachmentMedia`：扫描版 PDF 的内嵌页图，或图片、音频、视频原文件的字节。
fn attachment_media(attachment: &Value, scene: &Scene) -> Vec<Value> {
    let facts = Facts::of(attachment);
    if let Some(frames) = facts.frames() {
        return frames
            .iter()
            .map(|frame| {
                image_part(cat(&[
                    &u("data:image/jpeg;base64,"),
                    &string_of(Some(frame)),
                ]))
            })
            .collect();
    }
    let kind = facts.kind();
    let source = first(&[
        facts.data("internalPath"),
        facts.own("internalPath"),
        facts.own("src"),
        facts.own("localPath"),
    ]);
    let (Some(source), true) = (
        str_of(source),
        ["image/", "audio/", "video/"]
            .iter()
            .any(|prefix| starts(&kind, prefix)),
    ) else {
        return Vec::new();
    };
    match (scene.media)(source) {
        Some(frame) => vec![image_part(cat(&[
            &u("data:"),
            &kind,
            &u(";base64,"),
            &u(&frame),
        ]))],
        None => Vec::new(),
    }
}

// ---- 历史投影 ----

/// `selectGroupContextHistory`：窗口默认关闭；大小无效时取 100，限制在 1–10000。
fn window<'a>(history: &'a [Value], group: &Value) -> &'a [Value] {
    let parsed = parse_int(group.get("contextMessageWindowSize"));
    let size = if parsed.is_finite() {
        parsed.clamp(WINDOW.1, WINDOW.2)
    } else {
        WINDOW.0
    } as usize;
    if !is_true(group.get("enableContextMessageWindow")) || history.len() <= size {
        return history;
    }
    &history[history.len() - size..]
}

/// 核心写下的“失败且没有正文”的回复不是谁的发言。
fn failed_reply(message: &Value) -> bool {
    is(message.get("role"), "assistant")
        && is(message.get("finishReason"), "failed")
        && !truthy(message.get("assistantSegments"))
        && str_of(message.get("content")).is_some_and(|content| starts(content, FAILED_PREFIX))
}

/// 历史里带标识和数字时间戳的消息才有时间绑定（`stampTimestamp`）。
fn meta_of(message: &Value) -> Option<Meta> {
    let id = message.get("id").filter(|id| id.truthy())?;
    let timestamp = message.get("timestamp").and_then(Value::as_num)?;
    Some(Meta {
        id: id.clone(),
        role: message.get("role").cloned(),
        timestamp,
        plugin_intent: false,
        speaker: None,
    })
}

fn message(role: Option<Value>, content: Value, meta: Option<Meta>) -> Message {
    Message {
        role,
        content,
        name: None,
        tool_calls: None,
        tool_call_id: None,
        checkpoint: false,
        meta,
    }
}

fn text_part(body: JsStr) -> Value {
    obj(vec![("type", text("text")), ("text", Value::Str(body))])
}

/// 正文前的发言者前缀；已经带着的不重复加。
fn labelled(speaker: &[u16], body: &[u16]) -> JsStr {
    let label = cat(&[&u("["), speaker, &u("的发言]")]);
    if body.starts_with(&label) {
        body.to_vec()
    } else {
        cat(&[&label, &u(": "), body])
    }
}

/// `projectGroupFloor`：一层楼。分段保存的原生调用展开成“成员正文 / 回执”多条，附件跟着第一段正文。
fn project(source: &Value, parts: Vec<Value>, speaker: &[u16], augmented: &[u16]) -> Vec<Message> {
    let ordinary = |parts: Vec<Value>| {
        vec![message(
            source.get("role").cloned(),
            Value::Arr(parts),
            meta_of(source),
        )]
    };
    let content = str_of(source.get("content"));
    let (true, true, Some(content)) = (
        is(source.get("role"), "assistant"),
        source
            .get("assistantSegments")
            .and_then(Value::as_arr)
            .is_some(),
        content,
    ) else {
        return ordinary(parts);
    };
    let turns = select::expand_hosted(source);
    if let [only] = turns.as_slice() {
        if is(only.get("role"), "assistant") && str_of(only.get("content")) == Some(content) {
            return ordinary(parts);
        }
    }
    let suffix = &augmented[content.len().min(augmented.len())..];
    let mut media = parts.into_iter().skip(1).collect::<Vec<_>>();
    let mut leading = true;
    let mut out = Vec::new();
    for turn in turns {
        if !is(turn.get("role"), "assistant") {
            out.push(message(
                turn.get("role").cloned(),
                turn.get("content").cloned().unwrap_or(Value::Null),
                None,
            ));
            continue;
        }
        let mut prose = str_of(turn.get("content")).unwrap_or_default().to_vec();
        let mut extra = Vec::new();
        if std::mem::take(&mut leading) {
            prose.extend_from_slice(suffix);
            extra = std::mem::take(&mut media);
        }
        let body = if prose.is_empty() && extra.is_empty() {
            Value::Null
        } else {
            Value::Arr(
                std::iter::once(text_part(labelled(speaker, &prose)))
                    .chain(extra)
                    .collect(),
            )
        };
        out.push(message(Some(text("assistant")), body, meta_of(source)));
    }
    out
}

/// 较早的助手发言净化（`sanitizeMessages`）；净化过的那几条重建成只有必要字段的消息，不再带时间绑定。
fn sanitize(
    messages: &mut [Message],
    depth: Option<&Value>,
    keep: bool,
    materials: &Materials,
    needs: &mut Needs,
) {
    let assistants: Vec<usize> = (0..messages.len())
        .filter(|&i| is(messages[i].role.as_ref(), "assistant"))
        .collect();
    let total = assistants.len() as f64;
    let count = total - number_of(depth).min(total);
    // `for (i = 0; i < count; i++)`：NaN 时一条也不处理。
    let count = if count.is_nan() {
        0
    } else {
        count.ceil().clamp(0.0, total) as usize
    };
    for &index in &assistants[..count] {
        body::map_text(&mut messages[index].content, &mut |text| {
            body::sanitize(text, keep, materials, needs)
        });
        messages[index].meta = None;
    }
}

// ---- 组装 ----

/// `parseInt(value)`，不带进制：`0x` 开头的按十六进制。
fn parse_int_auto(value: Option<&Value>) -> f64 {
    let source = string_of(value);
    let body = trim_start(&source);
    let (sign, digits) = match body.first() {
        Some(45) => (-1.0, &body[1..]),
        Some(43) => (1.0, &body[1..]),
        _ => (1.0, body),
    };
    if !(starts(digits, "0x") || starts(digits, "0X")) {
        return parse_int(value);
    }
    let hex: Vec<f64> = digits[2..]
        .iter()
        .map_while(|&c| char::from_u32(u32::from(c)).and_then(|c| c.to_digit(16)))
        .map(f64::from)
        .collect();
    if hex.is_empty() {
        return f64::NAN;
    }
    sign * hex.into_iter().fold(0.0, |n, digit| n * 16.0 + digit)
}

/// 发言成员的显示名：`agentConfig.name || agentId`。
fn member_name(loaded: &Loaded) -> Value {
    loaded
        .member
        .get("name")
        .filter(|name| name.truthy())
        .cloned()
        .unwrap_or_else(|| text(&loaded.turn.speaker))
}

/// 这次请求用的模型：视角覆盖优先，其次群统一模型，再其次成员模型。返回（模型, 是否来自群）。
fn model(loaded: &Loaded) -> (JsStr, bool) {
    if let Some(surface_model) = loaded
        .turn
        .surface
        .as_ref()
        .and_then(|surface| surface.model_params.as_ref())
        .and_then(|mp| mp.model.as_ref())
        .filter(|model| !model.is_empty())
    {
        return (surface_model.clone(), false);
    }
    let unified = is_true(loaded.group.get("useUnifiedModel"));
    let configured = if unified {
        loaded.group.get("unifiedModel")
    } else {
        loaded.member.get("model")
    };
    (
        str_of(configured).map(trim).unwrap_or_default().to_vec(),
        unified,
    )
}

/// 组装之前就能判定发不出去的情形。
pub fn validate(loaded: &Loaded) -> Result<(), Failure> {
    let (turn, settings) = (&loaded.turn, &loaded.settings);
    let name = String::from_utf16_lossy(&string_of(Some(&member_name(loaded))));
    if is(loaded.group.get("mode"), "game") {
        return invalid("游戏决策只能由对局运行时提供私有邀请。");
    }
    if !truthy(settings.get("vcpServerUrl")) {
        return invalid(format!(
            "Agent {name} ({}) 无法响应：VCP URL 未配置。",
            turn.speaker
        ));
    }
    let (model, unified) = model(loaded);
    if model.is_empty() {
        let reason = if unified {
            "已启用群组统一模型，但群组统一模型为空。"
        } else {
            "当前成员未配置模型。"
        };
        return invalid(format!(
            "Agent {name} ({}) 无法响应：{reason}",
            turn.speaker
        ));
    }
    Ok(())
}

/// 接口地址：密钥没填时为空串（单聊要求必须是字符串）。
fn transport(settings: &Value) -> Result<Transport, Failure> {
    let mut settings = settings.clone();
    if !truthy(settings.get("vcpApiKey")) {
        set(&mut settings, "vcpApiKey", Value::Str(Vec::new()));
    }
    body::transport(&settings)
}

fn author(loaded: &Loaded, scene: &Scene, model: &[u16], unified: bool) -> Author {
    let avatar_url = loaded.avatar.as_ref().and_then(|(file, modified)| {
        let path = join(&scene.agents_root, &[&loaded.turn.speaker, file]);
        // 取不到修改时间时 JS 用当下的时间编号。
        Some(format!(
            "{}?v={}",
            file_url(&path)?,
            modified.unwrap_or(scene.now).round()
        ))
    });
    Author {
        agent_id: loaded.turn.speaker.clone(),
        avatar_url,
        avatar_color: str_of(loaded.member.get("avatarCalculatedColor"))
            .map(String::from_utf16_lossy),
        model: Some(String::from_utf16_lossy(model)),
        model_source: Some(if unified { "group_unified" } else { "agent" }.to_owned()),
    }
}

pub fn build(loaded: &Loaded, scene: &Scene, materials: &Materials) -> Result<Built, Failure> {
    validate(loaded)?;
    let Loaded {
        turn,
        settings,
        group,
        member,
        ..
    } = loaded;
    let history = loaded.history.as_arr().unwrap_or_default();
    let mut needs = Needs::new();
    let agent_name = member_name(loaded);
    let agent_text = string_of(Some(&agent_name));
    let (model, unified) = model(loaded);
    let surface = turn.surface.as_ref();
    let (rules, fc) = match surface {
        Some(surface) => {
            let surface_rules = rules::from_surface(&surface.injection_rules, true);
            let fc = match surface.hosted_native_fc {
                SurfaceHostedFc::Inherit => rules::hosted_fc_from_desktop(
                    loaded.rules_user.as_ref(),
                    group.get("conversationOverrides"),
                    true,
                ),
                SurfaceHostedFc::Disabled => None,
            };
            (surface_rules, fc)
        }
        None => {
            let desktop_rules = rules::resolve(
                rules::combine_group(loaded.rules_official.as_ref(), loaded.rules_user.as_ref()),
                group.get("conversationOverrides"),
            );
            let fc = rules::hosted_fc(&desktop_rules);
            (desktop_rules, fc)
        }
    };

    // 1. 系统提示：成员设定 + 群设定 + 规则的系统后缀，最后展开工作区占位符。
    let surface_member_prompt = surface
        .and_then(|surface| surface.member_system_prompts.get(&turn.speaker))
        .filter(|prompt| !blank(prompt));
    let mut prompt = match surface_member_prompt {
        Some(override_prompt) => override_prompt.clone(),
        None => match member.get("systemPrompt").filter(|prompt| prompt.truthy()) {
            Some(prompt) => string_of(Some(prompt)),
            None => cat(&[&u("你是"), &agent_text, &u("。")]),
        },
    };
    if let Some(group_prompt) = group.get("groupPrompt").filter(|prompt| prompt.truthy()) {
        let mut group_prompt = string_of(Some(group_prompt));
        if has(&group_prompt, WATCHER_PLACEHOLDER) {
            group_prompt = replace_literal_all(
                &group_prompt,
                &u(WATCHER_PLACEHOLDER),
                &session_watcher(loaded, scene)?,
            );
        }
        prompt = cat(&[&prompt, &u("\n\n[群聊设定]:\n"), &group_prompt]);
    }
    prompt = rules::system_suffix(&prompt, &rules);
    if surface.is_none() && has(&prompt, WORKSPACE_HINT) {
        match materials
            .workspace
            .iter()
            .find(|(source, _)| *source == prompt)
        {
            Some((_, expanded)) => prompt = expanded.clone(),
            None => needs.push(Need::Workspace {
                text: prompt.clone(),
            }),
        }
    }

    // 2. 历史投影。窗口只限制发给模型的楼层。
    let context: Vec<&Value> = window(history, group)
        .iter()
        .filter(|message| !failed_reply(message))
        .collect();
    if context
        .iter()
        .any(|message| !matches!(message, Value::Obj(_)))
    {
        return invalid("无法读取目标话题");
    }
    // 触发消息带着名字时沿用它（别处来信的名字是发信成员），否则用全局用户名。
    let answered = turn
        .answers
        .as_deref()
        .filter(|id| !id.is_empty())
        .and_then(|id| history.iter().find(|message| is(message.get("id"), id)));
    let default_user = text("用户");
    let user_name = first(&[
        answered.and_then(|message| message.get("name")),
        settings.get("userName"),
    ])
    .unwrap_or(&default_user);
    let named = |id: Option<&Value>| {
        let id = str_of(id)?;
        loaded
            .names
            .iter()
            .find(|(known, _)| known == id)
            .and_then(|(_, name)| name.as_ref())
            .filter(|name| name.truthy())
    };
    let last_user = context
        .iter()
        .rposition(|message| is(message.get("role"), "user"));
    let mut floors: Vec<Vec<Message>> = Vec::with_capacity(context.len() + 2);
    for (index, source) in context.iter().enumerate() {
        let speaker = match source.get("name").filter(|name| name.truthy()) {
            Some(name) => string_of(Some(name)),
            None if is(source.get("role"), "user") => string_of(Some(user_name)),
            None => {
                named(source.get("agentId")).map_or_else(|| u("AI"), |name| string_of(Some(name)))
            }
        };
        let attachments: Vec<&Value> = match source.get("attachments").filter(|list| list.truthy())
        {
            None => Vec::new(),
            Some(Value::Arr(list)) => list
                .iter()
                .filter(|attachment| !is_true(attachment.get("hiddenInContext")))
                .collect(),
            Some(_) => return invalid("群聊消息的附件不是列表"),
        };
        // 刚取到正文的附件用补上正文的那一份；其余原样。
        let filled: Vec<Option<Value>> = attachments
            .iter()
            .map(|attachment| with_text(attachment, materials, &mut needs))
            .collect();
        let attachments: Vec<&Value> = attachments
            .iter()
            .zip(&filled)
            .map(|(stored, filled)| filled.as_ref().unwrap_or(stored))
            .collect();
        // 正文一律由历史重拼，同一条消息在每次请求里都相同。
        let stored = match source.get("content") {
            Some(Value::Str(content)) => Some(content.clone()),
            Some(content) => match content.get("text").filter(|text| text.truthy()) {
                Some(Value::Str(text)) => Some(text.clone()),
                // 不是文本的正文接上附件说明后才成为文本。
                Some(other) => (!attachments.is_empty()).then(|| string_of(Some(other))),
                None => Some(Vec::new()),
            },
            None => Some(Vec::new()),
        };
        let Some(mut body) = stored else {
            return invalid("群聊消息的正文不是文本");
        };
        for attachment in &attachments {
            body.extend(attachment_text(attachment, materials, &mut needs));
        }
        if Some(index) == last_user {
            body = rules::user_suffix(&body, &rules);
            if surface.is_none() && has(&body, CANVAS_PLACEHOLDER) {
                body = replace_literal_all(
                    &body,
                    &u(CANVAS_PLACEHOLDER),
                    &canvas_text(materials, &mut needs),
                );
            }
        }
        let mut parts = vec![text_part(labelled(&speaker, &body))];
        for attachment in &attachments {
            parts.extend(attachment_media(attachment, scene));
        }
        floors.push(project(source, parts, &speaker, &body));
    }

    // 3. 邀请指令：末尾追加一条用户消息。
    let submitted = turn
        .prompt
        .as_deref()
        .filter(|prompt| !blank(&u(prompt)))
        .map(u);
    let invite = match (
        submitted,
        group.get("invitePrompt").filter(|prompt| prompt.truthy()),
    ) {
        (Some(prompt), _) => prompt,
        (None, Some(Value::Str(prompt))) => prompt.clone(),
        (None, Some(_)) => return invalid("群配置的邀请指令不是文本"),
        (None, None) => u(DEFAULT_INVITE),
    };
    let mut invite = replace_literal_all(&invite, &u(NAME_PLACEHOLDER), &agent_text);
    if let Some(instruction) = &turn.instruction {
        invite.extend(u("\n\n[本次点名指令:] "));
        invite.extend(u(instruction));
    }
    let mut asked = message(
        Some(text("user")),
        Value::Arr(vec![text_part(invite)]),
        None,
    );
    asked.name = Some(user_name.clone());
    floors.push(vec![asked]);
    if !blank(&prompt) {
        floors.insert(0, vec![Message::plain("system", prompt)]);
    }

    // 4. 规则按楼层深度插入（系统消息排到最前）→ 去元思考链 → 上下文净化。
    let system = |floor: &Vec<Message>| matches!(floor.as_slice(), [only] if is(only.role.as_ref(), "system"));
    if rules::injects(&rules) {
        // 只要有开着的注入规则就重排，哪怕没有一条对群聊生效；展开成多条的楼层算一层。
        let (first, mut rest): (Vec<_>, Vec<_>) = floors.into_iter().partition(system);
        for (depth, assistant, body) in rules::context_injections(&rules) {
            let at = (rest.len() as f64 - depth).max(0.0) as usize;
            let role = if assistant { "assistant" } else { "user" };
            rest.insert(
                at,
                vec![message(
                    Some(text(role)),
                    Value::Arr(vec![text_part(body)]),
                    None,
                )],
            );
        }
        floors = first.into_iter().chain(rest).collect();
    }
    let mut messages: Vec<Message> = floors.into_iter().flatten().collect();
    let keep = surface
        .and_then(|surface| surface.thought_chain_injection)
        .unwrap_or_else(|| is_true(settings.get("enableThoughtChainInjection")));
    if !keep {
        for message in &mut messages {
            body::map_text(&mut message.content, &mut |text| strip_thought_chains(text));
        }
    }
    let run_sanitizer = surface
        .and_then(|surface| surface.context_sanitizer)
        .unwrap_or_else(|| is_true(settings.get("enableContextSanitizer")));
    if run_sanitizer {
        let depth = settings
            .get("contextSanitizerDepth")
            .cloned()
            .unwrap_or(Value::Num(2.0));
        let (first, mut rest): (Vec<Message>, Vec<Message>) = messages
            .into_iter()
            .partition(|message| is(message.role.as_ref(), "system"));
        sanitize(&mut rest, Some(&depth), keep, materials, &mut needs);
        messages = first.into_iter().chain(rest).collect();
    }
    if !needs.is_empty() {
        return Err(Failure::Missing(super::unique(needs)));
    }

    // 5. 请求体。输出上限设置了就带上；是否流式随成员配置。
    let trimmed = |value: &str| Value::Str(trim(&u(value)).to_vec());
    let mut context = vec![
        ("requestId", trimmed(&turn.id)),
        ("agentId", trimmed(&turn.speaker)),
    ];
    context.extend(
        str_of(Some(&agent_name))
            .map(trim)
            .filter(|name| !name.is_empty())
            .map(|name| ("agentName", Value::Str(name.to_vec()))),
    );
    context.extend([
        ("groupId", text(&turn.group_id)),
        ("topicId", text(&turn.topic_id)),
        ("ownerType", text("group")),
        ("ownerId", text(&turn.group_id)),
        ("isGroupMessage", Value::Bool(true)),
    ]);
    // 时间绑定按最终发出的消息位置与正文哈希记录，须在全部改写之后计算。
    let bindings = body::bindings(&messages)?;
    let mut extensions = vec![
        ("schemaVersion", Value::Num(1.0)),
        ("requestContext", obj(context)),
    ];
    if !bindings.is_empty() {
        extensions.extend([
            ("messageMetadataMode", text("hash_only")),
            ("messageTimestampBindings", Value::Arr(bindings)),
        ]);
    }
    if fc.is_some() {
        extensions.push(("hostedNativeFc", text("vcptools-v1")));
    }
    let mp = surface.and_then(|surface| surface.model_params.as_ref());
    let stream_val = match mp.and_then(|mp| mp.stream) {
        Some(b) => b,
        None => {
            let stream = member.get("streamOutput");
            is_true(stream) || string_of(stream) == u("true")
        }
    };
    let mut request = vec![
        (
            "messages",
            Value::Arr(messages.into_iter().map(body::message_value).collect()),
        ),
        ("model", Value::Str(model.clone())),
    ];
    match mp {
        Some(mp) if mp.temperature.is_some() => {
            if let Some(t) = mp.temperature {
                request.push(("temperature", Value::Num(t)));
            }
        }
        Some(mp) if mp.temperature_explicit => {}
        _ => {
            request.push((
                "temperature",
                Value::Num(parse_float(member.get("temperature"))),
            ));
        }
    }
    request.push(("stream", Value::Bool(stream_val)));
    if let Some(max_tokens) = mp.and_then(|mp| mp.max_tokens) {
        request.push(("max_tokens", Value::Num(max_tokens)));
    } else if let Some(limit) = member.get("maxOutputTokens").filter(|limit| limit.truthy()) {
        request.push(("max_tokens", Value::Num(parse_int_auto(Some(limit)))));
    }
    request.extend([
        ("messageId", text(&turn.id)),
        ("requestId", text(&turn.id)),
        ("vcpchatExtensions", obj(extensions)),
    ]);
    if let Some(description) = fc {
        let function = obj(vec![
            ("name", text("vcptools")),
            ("description", Value::Str(description)),
            ("strict", Value::Bool(false)),
            (
                "parameters",
                obj(vec![
                    ("type", text("object")),
                    ("additionalProperties", Value::Bool(true)),
                ]),
            ),
        ]);
        request.push((
            "tools",
            Value::Arr(vec![obj(vec![
                ("type", text("function")),
                ("function", function),
            ])]),
        ));
        request.push(("tool_choice", text("auto")));
    }
    let mut out = String::new();
    write_value(&mut out, &obj(request));

    Ok(Built {
        body: out.into_bytes(),
        transport: transport(settings)?,
        name: str_of(Some(&agent_name)).map(String::from_utf16_lossy),
        author: author(loaded, scene, &model, unified),
    })
}

#[cfg(test)]
mod tests;
