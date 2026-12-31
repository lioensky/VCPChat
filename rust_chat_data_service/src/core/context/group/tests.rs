//! 验收：`tests/core-request/group-fixtures/` 下每份夹具，用它的 `app-data/` 与 `fixture.json` 组装请求体，
//! 与 `Groupmodules/groupRequest.js` 录下的 `expected.body.json` 逐字节比对；发不出去的夹具比对报错的原文。
//! 夹具由 `tests/core-request/record-group-fixtures.cjs` 录制。

use std::path::{Path, PathBuf};

use super::*;
use crate::core::context::jsx::is_true;
use crate::core::reply::js::parse;

fn fixtures() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/core-request/group-fixtures")
}

fn json(path: &Path) -> Value {
    let source =
        std::fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    parse(&u(&source)).unwrap_or_else(|error| panic!("{}: {error:?}", path.display()))
}

fn string(value: Option<&Value>) -> Option<String> {
    str_of(value).map(String::from_utf16_lossy)
}

/// 对象里按键取值；键是任意文本（路径、地址）。
fn entry<'a>(object: Option<&'a Value>, key: &[u16]) -> Option<&'a Value> {
    match object? {
        Value::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
        _ => None,
    }
}

/// 主进程对一项取材的答复，取自夹具的 `runtime` 与录制时记下的材料。
fn answer(
    need: Need,
    runtime: &Value,
    recorded: &Value,
    materials: &mut Materials,
) -> Result<(), String> {
    match need {
        Need::AttachmentFrames { .. } => return Err("群聊不该要重编码的附件帧".into()),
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

/// 按夹具组装：成功时是请求，发不出去时是原因。
fn assemble(dir: &Path) -> Result<Result<Built, String>, String> {
    let fixture = json(&dir.join("fixture.json"));
    let recorded_path = dir.join("recorded.materials.json");
    let recorded = if recorded_path.exists() {
        json(&recorded_path)
    } else {
        Value::Null
    };
    let (asked, runtime) = (
        fixture.get("request").unwrap(),
        fixture.get("runtime").unwrap(),
    );
    let topic = asked.get("topic").unwrap();
    let turn = Turn {
        group_id: string(topic.get("ownerId")).unwrap(),
        topic_id: string(topic.get("topicId")).unwrap(),
        speaker: string(asked.get("speaker")).unwrap(),
        id: string(asked.get("id")).unwrap(),
        answers: string(asked.get("answers")),
        prompt: string(asked.get("prompt")),
        instruction: None,
        surface: None,
    };
    let speaker = u(&turn.speaker);
    let mut loaded = match load(&dir.join("app-data"), turn) {
        Ok(loaded) => loaded,
        Err(Failure::Invalid(reason)) => return Ok(Err(reason)),
        Err(Failure::Missing(_)) => return Err("读文件不该缺材料".into()),
    };
    // 文件的修改时间随检出而变：会话监视与头像编号用夹具里钉住的值。
    let number = |value: Option<&Value>| value.and_then(Value::as_num);
    let stat = runtime.get("historyStat");
    loaded.stat = Stat {
        mtime_ms: number(stat.and_then(|stat| stat.get("mtimeMs"))).unwrap(),
        size: number(stat.and_then(|stat| stat.get("size"))).unwrap(),
    };
    let pinned = entry(runtime.get("avatars"), &speaker);
    if let (Some((file, modified)), Some(pinned)) = (&mut loaded.avatar, pinned) {
        assert_eq!(Some(file.clone()), string(pinned.get("file")), "头像文件名");
        *modified = number(pinned.get("mtimeMs"));
    }
    let media = |source: &[u16]| string(entry(runtime.get("media"), source));
    let scene = Scene {
        user_data_root: str_of(runtime.get("userDataRoot")).unwrap().to_vec(),
        agents_root: str_of(runtime.get("agentsRoot")).unwrap().to_vec(),
        now: number(runtime.get("now")).unwrap(),
        media: &media,
    };
    let mut materials = Materials::default();
    loop {
        match build(&loaded, &scene, &materials) {
            Ok(built) => return Ok(Ok(built)),
            Err(Failure::Invalid(reason)) => return Ok(Err(reason)),
            Err(Failure::Missing(needs)) => {
                for need in needs {
                    answer(need, runtime, &recorded, &mut materials)?;
                }
            }
        }
    }
}

fn run(dir: &Path) -> Result<(), String> {
    let built = assemble(dir)?;
    let refused = dir.join("expected.error.json");
    if refused.exists() {
        let expected = string(json(&refused).get("message")).unwrap();
        return match built {
            Err(reason) if reason == expected => Ok(()),
            Err(reason) => Err(format!(
                "报错不同\n      期望: {expected}\n      实际: {reason}"
            )),
            Ok(_) => Err(format!("本该发不出去：{expected}")),
        };
    }
    let built = built.map_err(|reason| format!("组装失败：{reason}"))?;
    let expected = std::fs::read(dir.join("expected.body.json")).unwrap();
    if built.body != expected {
        return Err(first_difference(&expected, &built.body));
    }
    let meta = json(&dir.join("expected.meta.json"));
    let (transport, author) = (meta.get("transport"), meta.get("author"));
    let field = |of: Option<&Value>, key: &str| {
        of.and_then(|of| of.get(key))
            .and_then(|value| string(Some(value)))
    };
    let pairs = [
        (
            "url",
            field(transport, "url"),
            Some(built.transport.url.clone()),
        ),
        (
            "interruptUrl",
            field(transport, "interruptUrl"),
            Some(built.transport.interrupt_url.clone()),
        ),
        (
            "apiKey",
            field(transport, "apiKey"),
            Some(built.transport.api_key.clone()),
        ),
        ("name", string(meta.get("name")), built.name.clone()),
        (
            "agentId",
            field(author, "agentId"),
            Some(built.author.agent_id.clone()),
        ),
        (
            "avatarUrl",
            field(author, "avatarUrl"),
            built.author.avatar_url.clone(),
        ),
        (
            "avatarColor",
            field(author, "avatarColor"),
            built.author.avatar_color.clone(),
        ),
        ("model", field(author, "model"), built.author.model.clone()),
        (
            "modelSource",
            field(author, "modelSource"),
            built.author.model_source.clone(),
        ),
    ];
    for (name, expected, actual) in pairs {
        if expected != actual {
            return Err(format!("{name} 与 expected.meta.json 不同\n      期望: {expected:?}\n      实际: {actual:?}"));
        }
    }
    Ok(())
}

#[test]
fn every_group_fixture_is_reproduced_byte_for_byte() {
    let mut names: Vec<String> = std::fs::read_dir(fixtures())
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| entry.path().join("fixture.json").exists())
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    assert!(names.len() >= 39, "夹具少了：{}", names.len());
    let failures: Vec<String> = names
        .iter()
        .filter_map(|name| {
            run(&fixtures().join(name))
                .err()
                .map(|error| format!("  {name}: {error}"))
        })
        .collect();
    assert!(
        failures.is_empty(),
        "{} / {} 份夹具不一致：\n{}",
        failures.len(),
        names.len(),
        failures.join("\n")
    );
}

fn cases() -> Value {
    json(&Path::new(env!("CARGO_MANIFEST_DIR")).join("src/core/context/group/cases.json"))
}

/// 下面几项的期望值都是在 Node 24 里实际算出来的（`cases.json`）。
#[test]
fn file_urls_are_written_as_node_writes_them() {
    for case in cases().get("fileUrls").and_then(Value::as_arr).unwrap() {
        let path = str_of(case.get("path")).unwrap();
        assert_eq!(
            file_url(path),
            string(case.get("url")),
            "{}",
            String::from_utf16_lossy(path)
        );
    }
    assert_eq!(file_url(&u("Agents\\a\\avatar.png")), None);
}

#[test]
fn media_paths_are_cleaned_as_the_file_manager_cleans_them() {
    for case in cases().get("mediaPaths").and_then(Value::as_arr).unwrap() {
        let source = str_of(case.get("source")).unwrap();
        for (key, windows) in [("windows", true), ("posix", false)] {
            let cleaned = media_path(source, windows).map(|path| String::from_utf16_lossy(&path));
            assert_eq!(
                cleaned,
                string(case.get(key)),
                "{} ({key})",
                String::from_utf16_lossy(source)
            );
        }
    }
}

#[test]
fn times_are_shown_in_shanghai_time() {
    for case in cases().get("times").and_then(Value::as_arr).unwrap() {
        let ms = case.get("ms").and_then(Value::as_num).unwrap();
        assert_eq!(Some(shanghai_time(ms)), string(case.get("display")), "{ms}");
    }
}

#[test]
fn token_limits_are_parsed_as_parse_int_without_a_radix() {
    for case in cases().get("ints").and_then(Value::as_arr).unwrap() {
        let parsed = parse_int_auto(case.get("text"));
        match case.get("value").and_then(Value::as_num) {
            Some(expected) => assert_eq!(parsed, expected, "{:?}", string(case.get("text"))),
            None => assert!(parsed.is_nan(), "{:?}", string(case.get("text"))),
        }
    }
}
