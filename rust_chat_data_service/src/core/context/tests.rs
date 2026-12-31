//! 验收：`tests/core-request/fixtures/` 下每份夹具，用它的 `app-data/` 与 `fixture.json` 组装请求体，
//! 与 JS 录下的 `expected.body.json` 逐字节比对。比对不放宽；过不了的夹具必须列在 `WAITING` 里并写明原因。

use std::path::{Path, PathBuf};

use super::jsx::{is, is_true, obj, str_of, text};
use super::{build, inputs, Failure, Materials, Need, Options, Request, Runtime};
use crate::core::reply::js::{eq, parse, u, JsStr, Value};

/// 等 `regex_rules.rs`（ECMAScript 正则）合入后才能通过的夹具：规则里有后行断言、`$1`、`$&`、i 标志。
/// 占位实现只做字面量替换，其余规则当作无效。
const WAITING: &[&str] = &[];

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/core-request/fixtures")
}

fn json(path: &Path) -> Value {
    let source =
        std::fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    parse(&u(&source)).unwrap_or_else(|error| panic!("{}: {error:?}", path.display()))
}

fn string(value: Option<&Value>) -> Option<String> {
    str_of(value).map(String::from_utf16_lossy)
}

/// 对象里按键取值；键是任意文本（路径、文件名）。
fn entry<'a>(object: Option<&'a Value>, key: &[u16]) -> Option<&'a Value> {
    match object? {
        Value::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
        _ => None,
    }
}

/// 主进程对一项取材的答复，取自夹具的 `runtime` 与重放时录下的材料。
fn answer(
    need: Need,
    runtime: &Value,
    recorded: &Value,
    materials: &mut Materials,
) -> Result<(), String> {
    match need {
        Need::AttachmentFrames { source } => {
            // 夹具按内部文件名给帧；真实链路里这是 sharp 重编码的结果。
            let slash = source
                .iter()
                .rposition(|&c| c == 47 || c == 92)
                .map_or(0, |i| i + 1);
            let read = entry(runtime.get("attachmentFrames"), &source[slash..]);
            let frames = read
                .filter(|read| is_true(read.get("success")))
                .and_then(|read| read.get("base64Frames"))
                .and_then(Value::as_arr);
            materials
                .attachment_frames
                .push((source, frames.map(<[Value]>::to_vec)));
        }
        Need::AttachmentText { .. } => return Err("夹具里的文档附件都带着正文，不该再取".into()),
        Need::LiveReference { key, .. } => {
            let missing = obj(vec![
                ("status", text("missing")),
                ("text", Value::Null),
                ("resolvedPath", Value::Null),
            ]);
            let snapshot = entry(runtime.get("liveReferences"), &key)
                .cloned()
                .unwrap_or(missing);
            materials.live_references.push((key, snapshot));
        }
        Need::Workspace { text } => {
            let recorded = recorded
                .get("workspace")
                .and_then(Value::as_arr)
                .unwrap_or_default();
            let found = recorded
                .iter()
                .find(|item| str_of(item.get("text")) == Some(&text[..]));
            let expanded = found
                .and_then(|item| str_of(item.get("expanded")))
                .ok_or("录下的材料里没有这段工作区占位符文本")?;
            materials.workspace.push((text, expanded.to_vec()));
        }
        Need::Canvas => {
            let closed = obj(vec![("error", text("Canvas window is not open."))]);
            materials.canvas = Some(runtime.get("canvas").cloned().unwrap_or(closed));
        }
        Need::Sanitize {
            text,
            keep_thought_chains,
        } => {
            let recorded = recorded
                .get("sanitized")
                .and_then(Value::as_arr)
                .unwrap_or_default();
            let found = recorded.iter().find(|item| {
                str_of(item.get("text")) == Some(&text[..])
                    && is_true(item.get("keepThoughtChains")) == keep_thought_chains
            });
            let markdown = found
                .and_then(|item| str_of(item.get("markdown")))
                .ok_or("录下的材料里没有这段文本的净化结果")?;
            materials
                .sanitized
                .push((text, keep_thought_chains, markdown.to_vec()));
        }
    }
    Ok(())
}

fn first_difference(expected: &[u8], actual: &[u8]) -> String {
    let at = expected
        .iter()
        .zip(actual)
        .position(|(a, b)| a != b)
        .unwrap_or(expected.len().min(actual.len()));
    let around = |bytes: &[u8]| {
        String::from_utf8_lossy(
            &bytes[at.saturating_sub(60).min(bytes.len())..(at + 90).min(bytes.len())],
        )
        .into_owned()
    };
    format!(
        "请求体在第 {at} 个字节处不同\n      期望: {}\n      实际: {}",
        around(expected),
        around(actual)
    )
}

fn run(dir: &Path) -> Result<(), String> {
    let fixture = json(&dir.join("fixture.json"));
    let recorded = json(&dir.join("recorded.materials.json"));
    let (asked, runtime) = (
        fixture.get("request").unwrap(),
        fixture.get("runtime").unwrap_or(&Value::Null),
    );
    let topic = asked.get("topic").unwrap();
    let request = Request {
        owner_id: string(topic.get("ownerId")).unwrap(),
        topic_id: string(topic.get("topicId")).unwrap(),
        id: string(asked.get("id")).unwrap(),
        answers: string(asked.get("answers")),
        automatic: is_true(asked.get("automatic")),
        continuation: is_true(asked.get("continuation")),
        prompt: string(asked.get("prompt")),
        replaces: Vec::new(),
        // 提交方随 `submit.options` 带来的参数（语音窗口的追加文字、流式）。
        options: asked.get("options").map(Options::parse).unwrap_or_default(),
    };
    // 话题创建时间按本机时区写进系统提示词；夹具钉住了时区。
    let utc_offset_minutes: std::sync::Arc<dyn Fn(f64) -> i32 + Send + Sync> =
        match string(fixture.get("tz")).as_deref() {
            Some("Asia/Shanghai") | None => std::sync::Arc::new(|_| 480),
            Some("UTC") => std::sync::Arc::new(|_| 0),
            Some(other) => return Err(format!("测试不认识时区 {other}")),
        };
    let topic_id: JsStr = u(&request.topic_id);
    let pushed = Runtime {
        user_data_root: str_of(runtime.get("userDataRoot"))
            .unwrap_or_default()
            .to_vec(),
        song: runtime
            .get("music")
            .and_then(|music| music.get("currentSongInfo"))
            .cloned(),
        // 挂钩追加的那段文字由真实的 petStream 算出，重放时录了下来。
        system_append: str_of(recorded.get("systemAppend")).map(<[u16]>::to_vec),
        append_rules: Vec::new(),
        project_home: entry(runtime.get("projectHome"), &topic_id).cloned(),
        utc_offset_minutes,
    };
    let inputs =
        inputs::load(&dir.join("app-data"), request).map_err(|failure| format!("{failure:?}"))?;

    // 先用文件组装；缺材料就按主进程会给的答复补上再来。普通请求一轮就成。
    let mut materials = Materials::default();
    let built = loop {
        match build(&inputs, &pushed, &materials) {
            Ok(built) => break built,
            Err(Failure::Invalid(reason)) => return Err(format!("组装失败：{reason}")),
            Err(Failure::Missing(needs)) => {
                for need in needs {
                    answer(need, runtime, &recorded, &mut materials)?;
                }
            }
        }
    };

    let expected = std::fs::read(dir.join("expected.body.json")).unwrap();
    if built.body != expected {
        return Err(first_difference(&expected, &built.body));
    }
    let meta = json(&dir.join("expected.meta.json"));
    let transport = meta.get("transport");
    let same = |value: Option<&Value>, actual: &str| {
        value
            .and_then(Value::as_str)
            .is_some_and(|expected| eq(expected, actual))
    };
    if !same(transport.and_then(|t| t.get("url")), &built.transport.url)
        || !same(
            transport.and_then(|t| t.get("interruptUrl")),
            &built.transport.interrupt_url,
        )
        || !same(
            transport.and_then(|t| t.get("apiKey")),
            &built.transport.api_key,
        )
        || !same(meta.get("name"), built.name.as_deref().unwrap_or_default())
    {
        return Err("地址、密钥或署名与 expected.meta.json 不同".into());
    }
    Ok(())
}

#[test]
fn request_bodies_match_the_recorded_fixtures_byte_for_byte() {
    let mut names: Vec<String> = std::fs::read_dir(fixtures())
        .expect("找不到夹具目录")
        .filter_map(Result::ok)
        .filter(|entry| entry.path().join("fixture.json").is_file())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert!(names.len() >= 32, "夹具不全：只找到 {} 份", names.len());

    let (mut passed, mut failed) = (Vec::new(), Vec::new());
    for name in &names {
        match run(&fixtures().join(name)) {
            Ok(()) => passed.push(name.as_str()),
            Err(reason) => failed.push((name.as_str(), reason)),
        }
    }
    println!(
        "通过 {} / {}：{}",
        passed.len(),
        names.len(),
        passed.join(" ")
    );
    for (name, reason) in &failed {
        let note = if WAITING.contains(name) {
            "（等 regex_rules）"
        } else {
            ""
        };
        println!("未通过 {name}{note}\n    {reason}");
    }
    for name in passed.iter().filter(|name| WAITING.contains(name)) {
        println!("{name} 已经通过，可以从 WAITING 里去掉");
    }
    let unexpected: Vec<&str> = failed
        .iter()
        .map(|(name, _)| *name)
        .filter(|name| !WAITING.contains(name))
        .collect();
    assert!(
        unexpected.is_empty(),
        "这些夹具的请求体与 JS 不一致：{unexpected:?}"
    );
}

#[test]
fn a_request_without_special_content_needs_no_materials() {
    let dir = fixtures().join("plain-text");
    let fixture = json(&dir.join("fixture.json"));
    let topic = fixture
        .get("request")
        .and_then(|request| request.get("topic"))
        .unwrap();
    let request = Request {
        owner_id: string(topic.get("ownerId")).unwrap(),
        topic_id: string(topic.get("topicId")).unwrap(),
        id: "reply_x".into(),
        answers: None,
        automatic: false,
        continuation: false,
        prompt: None,
        replaces: Vec::new(),
        options: Default::default(),
    };
    let inputs = inputs::load(&dir.join("app-data"), request).unwrap();
    let runtime = Runtime {
        user_data_root: u("/data"),
        song: None,
        system_append: None,
        append_rules: Vec::new(),
        project_home: None,
        utc_offset_minutes: std::sync::Arc::new(|_| 0),
    };
    let built = build(&inputs, &runtime, &Materials::default()).unwrap();
    let body = parse(&u(std::str::from_utf8(&built.body).unwrap())).unwrap();
    assert!(is(body.get("requestId"), "reply_x"));
}

#[test]
fn surface_spec_replaces_desktop_perspective_for_single_and_group() {
    let options_val = parse(&u(r#"{
        "surface": {
            "client": "mobile",
            "systemPrompt": "Mobile base prompt {{VCPChatWorkSpace}}",
            "memberSystemPrompts": { "m1": "Mobile M1 persona" },
            "injectionRules": [
                { "type": "system_suffix", "position": "prepend", "wrap": false, "content": "PRE_SYS" },
                { "type": "system_suffix", "position": "append", "wrap": false, "content": "APP_SYS" },
                { "type": "user_suffix", "position": "prepend", "wrap": false, "content": "PRE_USR" },
                { "type": "context_inject", "role": "user", "depth": 0, "wrap": false, "content": "VOICE_GUIDE" }
            ],
            "modelParams": {
                "model": "mobile-model",
                "temperatureExplicit": true,
                "temperature": null,
                "maxTokens": 4096,
                "contextTokenLimit": 32000,
                "stream": false
            },
            "compaction": "disabled",
            "hostedNativeFc": "inherit",
            "thoughtChainInjection": false,
            "contextSanitizer": false
        }
    }"#)).unwrap();
    let options = Options::parse(&options_val);
    let surface = options.surface.as_ref().expect("surface parsed");
    assert_eq!(surface.client, "mobile");

    let inputs = super::Inputs {
        request: Request {
            owner_id: "agent1".into(),
            topic_id: "topic1".into(),
            id: "reply_s1".into(),
            answers: Some("u1".into()),
            automatic: false,
            continuation: false,
            prompt: None,
            replaces: Vec::new(),
            options: options.clone(),
        },
        settings: parse(&u(r#"{
            "vcpServerUrl": "http://127.0.0.1:6005",
            "vcpApiKey": "k",
            "enableContextSanitizer": true,
            "agentMusicControl": true
        }"#))
        .unwrap(),
        config: parse(&u(r#"{
            "name": "DesktopAgent",
            "systemPrompt": "Desktop prompt",
            "model": "desktop-model",
            "temperature": 0.9,
            "streamOutput": true
        }"#))
        .unwrap(),
        history: parse(&u(
            r#"[{"id":"u1","role":"user","content":"Hello {{VCPChatCanvas}}","timestamp":1000}]"#,
        ))
        .unwrap(),
        extra: Vec::new(),
        rules_user: Some(
            parse(&u(r#"{
            "hostedNativeFcEnabled": true,
            "rules": [{"id":"d1","type":"system_suffix","enabled":true,"content":"DESKTOP_RULE"}]
        }"#))
            .unwrap(),
        ),
        rules_official: None,
        songlist: Some(parse(&u(r#"[{"title":"Song A"}]"#)).unwrap()),
        guest: None,
    };
    let runtime = Runtime {
        user_data_root: u("E:\\DesktopData"),
        song: Some(parse(&u(r#"{"title":"Now","artist":"A"}"#)).unwrap()),
        system_append: Some(u("DESKTOP_PET")),
        append_rules: Vec::new(),
        project_home: Some(parse(&u(r#"{"name":"Proj"}"#)).unwrap()),
        utc_offset_minutes: std::sync::Arc::new(|_| 480),
    };

    // No Need::Workspace / Need::Canvas / Need::Sanitize should be requested!
    let built = build(&inputs, &runtime, &Materials::default()).expect("surface single build");
    let body: serde_json::Value = serde_json::from_slice(&built.body).unwrap();
    assert_eq!(body["model"], "mobile-model");
    assert!(
        body.get("temperature").is_none(),
        "temperatureExplicit=true + null omits temperature"
    );
    assert_eq!(body["max_tokens"], 4096);
    assert_eq!(body["stream"], false);
    assert_eq!(body["vcpchatExtensions"]["hostedNativeFc"], "vcptools-v1");
    assert!(body["vcpchatExtensions"].get("projectHome").is_none());
    assert!(body["vcpchatExtensions"]["messageTimestampBindings"].is_array());
    let sys = body["messages"][0]["content"].as_str().unwrap();
    assert_eq!(
        sys,
        "PRE_SYS\n\nMobile base prompt {{VCPChatWorkSpace}}\n\nAPP_SYS"
    );
    assert!(
        !sys.contains("DESKTOP_RULE")
            && !sys.contains("DESKTOP_PET")
            && !sys.contains("DesktopData")
    );
    assert_eq!(
        body["messages"][1]["content"],
        "PRE_USR\n\nHello {{VCPChatCanvas}}"
    );
    assert_eq!(body["messages"][2]["content"], "VOICE_GUIDE");

    // Group-chat SurfaceSpec: overrides member prompt, applies surface rules, skips Workspace/Canvas.
    let loaded = super::group::Loaded {
        turn: super::group::Turn {
            group_id: "g1".into(),
            topic_id: "tg1".into(),
            speaker: "m1".into(),
            id: "reply_g1".into(),
            answers: Some("u1".into()),
            prompt: None,
            instruction: None,
            surface: options.surface,
        },
        settings: inputs.settings.clone(),
        group: parse(&u(r#"{"name":"G","mode":"sequential","members":["m1"],"groupPrompt":"Group rule"}"#)).unwrap(),
        member: parse(&u(r#"{"name":"MemberOne","systemPrompt":"Desktop M1 {{VCPChatWorkSpace}}","model":"m-model","temperature":0.7,"streamOutput":true}"#)).unwrap(),
        names: vec![(u("m1"), Some(text("MemberOne")))],
        history: inputs.history.clone(),
        rules_user: inputs.rules_user.clone(),
        rules_official: None,
        stat: super::group::Stat { mtime_ms: 1000.0, size: 10.0 },
        avatar: None,
    };
    let no_media = |_: &[u16]| None;
    let scene = super::group::Scene {
        user_data_root: u("E:\\U"),
        agents_root: u("E:\\A"),
        now: 1000.0,
        media: &no_media,
    };
    let gbuilt =
        super::group::build(&loaded, &scene, &Materials::default()).expect("surface group build");
    let gbody: serde_json::Value = serde_json::from_slice(&gbuilt.body).unwrap();
    let gsys = gbody["messages"][0]["content"].as_str().unwrap();
    assert_eq!(
        gsys,
        "PRE_SYS\n\nMobile M1 persona\n\n[群聊设定]:\nGroup rule\n\nAPP_SYS"
    );
    assert!(!gsys.contains("DESKTOP_RULE"));
}
