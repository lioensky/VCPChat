//! 系统提示词：话题前缀、`{{AgentName}}`、音乐段落。
//! 对应 `chatContextPipeline.js` 的 `buildConversationSystemPrefix`、`chatHandlers.js` 的音乐注入与 `musicPlaylistPrompt.js`。

use super::jsx::{
    fields, is, parse_iso, replace_literal_all, same, string_of, text_of, time_clip, truthy,
};
use super::Runtime;
use crate::core::reply::js::{is_ws, trim, u, JsStr, Value};

/// `agentConfig.name || context.agentId`
pub fn agent_name(config: &Value, agent_id: &str) -> Value {
    config
        .get("name")
        .filter(|name| name.truthy())
        .cloned()
        .unwrap_or_else(|| Value::Str(u(agent_id)))
}

/// `path.join(userDataRoot, agentId)`：根目录由主进程给出，已经是本机的写法。
fn agent_data_path(root: &[u16], agent_id: &str) -> JsStr {
    if root.is_empty() {
        return u(agent_id);
    }
    let sep = if root.contains(&92) { 92 } else { 47 };
    let mut out = root[..root
        .iter()
        .rposition(|&c| c != 92 && c != 47)
        .map_or(0, |i| i + 1)]
        .to_vec();
    out.push(sep);
    out.extend(u(agent_id));
    out
}

/// `joinAgentTopicHistoryPath`
fn history_path(agent_data: &[u16], topic_id: &str) -> JsStr {
    let base = &agent_data[..agent_data
        .iter()
        .rposition(|&c| c != 92 && c != 47)
        .map_or(0, |i| i + 1)];
    let sep: &[u16] = if base.contains(&92) && !base.contains(&47) {
        &[92]
    } else {
        &[47]
    };
    [
        base,
        sep,
        &u("topics"),
        sep,
        &u(topic_id),
        sep,
        &u("history.json"),
    ]
    .concat()
}

/// 话题创建时间按本机时区写成 `YYYY-MM-DD HH:mm`。
fn created_at(value: &Value, runtime: &Runtime) -> Option<String> {
    let offset = |time: f64| (runtime.utc_offset_minutes)(time);
    let time = match value {
        Value::Num(n) => time_clip(*n)?,
        Value::Bool(true) => 1.0,
        Value::Str(text) => parse_iso(text, &offset)?,
        _ => return None,
    };
    let f = fields(time + f64::from(offset(time)) * 60_000.0);
    Some(format!(
        "{}-{:02}-{:02} {:02}:{:02}",
        f.year, f.month, f.day, f.hour, f.minute
    ))
}

/// `buildConversationSystemPrefix`
fn prefix(
    config: &Value,
    agent_id: &str,
    topic_id: &str,
    runtime: &Runtime,
    guest_host: Option<(&Value, &[u16])>,
) -> JsStr {
    if guest_host.is_none() && !truthy(config.get("systemPrompt")) {
        return Vec::new();
    }
    let mut lines: Vec<JsStr> = Vec::new();
    if !topic_id.is_empty() {
        let path = history_path(
            &agent_data_path(&runtime.user_data_root, agent_id),
            topic_id,
        );
        lines.push([&u("当前聊天记录文件路径: ")[..], &path].concat());
    }
    let topic_config = guest_host.map_or(config, |(host_config, _)| host_config);
    let topic = topic_config
        .get("topics")
        .and_then(Value::as_arr)
        .and_then(|topics| topics.iter().find(|topic| is(topic.get("id"), topic_id)));
    if let Some(created) = topic
        .and_then(|topic| topic.get("createdAt"))
        .filter(|v| v.truthy())
        .and_then(|v| created_at(v, runtime))
    {
        lines.push(u(&format!("当前话题创建于: {created}")));
    }
    if let Some((_, host_name)) = guest_host {
        let anchor = [
            &u("当前会话主场归属: ")[..],
            host_name,
            &u("（你正作为受邀访客参与本话题会诊，请保持自身身份独立回应）"),
        ]
        .concat();
        lines.push(anchor);
    }
    lines.join(&10)
}

/// 规则与工作区占位符之前的系统提示词：话题前缀 + 替换过名字的提示词。
pub fn base_prompt(config: &Value, agent_id: &str, topic_id: &str, runtime: &Runtime) -> JsStr {
    base_prompt_for(config, agent_id, agent_id, topic_id, runtime, None)
}

/// 单聊主场与受邀访客共用的系统提示词构造；访客轮次使用自身人设与名字，前缀保留主场路径与归属锚点。
pub fn base_prompt_for(
    config: &Value,
    speaker_id: &str,
    host_id: &str,
    topic_id: &str,
    runtime: &Runtime,
    guest_host: Option<(&Value, &[u16])>,
) -> JsStr {
    let name = string_of(Some(&agent_name(config, speaker_id)));
    let body = replace_literal_all(
        &text_of(config.get("systemPrompt")),
        &u("{{AgentName}}"),
        &name,
    );
    let meta = prefix(config, host_id, topic_id, runtime, guest_host);
    // 将静态 body 置于第 0 字节，每话题变化的元数据后置，保护跨话题上游 KV 前缀缓存。
    let parts: Vec<JsStr> = [trim(&body), trim(&meta)]
        .into_iter()
        .filter(|part| !part.is_empty())
        .map(<[u16]>::to_vec)
        .collect();
    parts.join(&[10u16, 10][..])
}

/// 纯基础系统提示词（不含桌面路径前缀与创建时间；供 `SurfaceSpec` 回退使用）。
pub fn pure_prompt(config: &Value, agent_id: &str) -> JsStr {
    let name = string_of(Some(&agent_name(config, agent_id)));
    let body = replace_literal_all(
        &text_of(config.get("systemPrompt")),
        &u("{{AgentName}}"),
        &name,
    );
    trim(&body).to_vec()
}

// ---- 音乐 ----

const AUDIO_EXTENSIONS: [&str; 15] = [
    "mp3", "flac", "wav", "m4a", "ogg", "aac", "wma", "ape", "dsf", "dff", "alac", "aif", "aiff",
    "opus", "wv",
];

fn strip_audio_extension(title: &[u16]) -> &[u16] {
    let floor = title.len().saturating_sub(5);
    let Some(dot) = (floor..title.len()).rev().find(|&i| title[i] == 46) else {
        return title;
    };
    let extension: Option<String> = title[dot + 1..]
        .iter()
        .map(|&c| {
            u8::try_from(c)
                .ok()
                .map(|c| char::from(c.to_ascii_lowercase()))
        })
        .collect();
    match extension {
        Some(extension) if AUDIO_EXTENSIONS.contains(&extension.as_str()) => &title[..dot],
        _ => title,
    }
}

/// 两端有空白、连续空格或其他空白字符时，把每段空白压成一个空格。
fn normalize_title(title: &[u16]) -> JsStr {
    let (Some(&first), Some(&last)) = (title.first(), title.last()) else {
        return Vec::new();
    };
    let mut needs = first <= 32 || last <= 32;
    let mut previous_space = false;
    for &c in title {
        if needs {
            break;
        }
        if c == 32 {
            needs = previous_space;
            previous_space = true;
        } else if c <= 32 || c == 0xa0 || c == 0x3000 {
            needs = true;
        } else {
            previous_space = false;
        }
    }
    if !needs {
        return title.to_vec();
    }
    let mut out = Vec::with_capacity(title.len());
    for &c in title {
        if !is_ws(c) {
            out.push(c);
        } else if out.last() != Some(&32) {
            out.push(32);
        }
    }
    trim(&out).to_vec()
}

/// `formatPlaylistPrompt(tracks, 1500)`
pub fn playlist(tracks: Option<&Value>) -> JsStr {
    const LIMIT: usize = 1500;
    let mut seen = std::collections::HashSet::new();
    let mut shown: Vec<JsStr> = Vec::new();
    for track in tracks.and_then(Value::as_arr).unwrap_or_default() {
        let Some(raw) = track.get("title").filter(|title| title.truthy()) else {
            continue;
        };
        let title = normalize_title(strip_audio_extension(&string_of(Some(raw))));
        if title.is_empty() || !seen.insert(title.clone()) {
            continue;
        }
        if shown.len() < LIMIT {
            shown.push(title);
        }
    }
    if shown.is_empty() {
        return Vec::new();
    }
    let more = if seen.len() > shown.len() {
        format!(
            "\n（曲库共 {} 首，这里只列出前 {} 首；不在列表里的歌也可以直接按歌名点）",
            seen.len(),
            shown.len()
        )
    } else {
        String::new()
    };
    [
        &u("[播放列表——\n")[..],
        &shown.join(&10),
        &u(&more),
        &u("\n]"),
    ]
    .concat()
}

/// 播放列表放在系统提示词前，当前曲目与点歌台放在后；没有系统消息时新建一条。
/// 返回 None 表示不改动。
pub fn with_music(
    original: Option<&Value>,
    settings: &Value,
    song: Option<&Value>,
    songlist: Option<&Value>,
) -> Option<JsStr> {
    let (mut top, mut bottom): (Vec<JsStr>, Vec<JsStr>) = (Vec::new(), Vec::new());
    let song = song.filter(|song| song.truthy());
    if !same(
        settings.get("musicInfoInjectionEnabled"),
        Some(&Value::Bool(false)),
    ) {
        if let Some(song) = song {
            let album = song
                .get("album")
                .filter(|album| album.truthy())
                .map_or_else(|| u("未知专辑"), |album| string_of(Some(album)));
            bottom.push(
                [
                    &u("[当前播放音乐：")[..],
                    &string_of(song.get("title")),
                    &u(" - "),
                    &string_of(song.get("artist")),
                    &u(" ("),
                    &album,
                    &u(")]"),
                ]
                .concat(),
            );
        }
    }
    if truthy(settings.get("agentMusicControl")) {
        let list = playlist(songlist);
        if !list.is_empty() {
            top.push(list);
        }
        bottom.push(u("点歌台{{VCPMusicController}}"));
    }
    if top.is_empty() && bottom.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    if !top.is_empty() {
        parts.push(top.join(&10));
    }
    if let Some(original) = original.filter(|content| content.truthy()) {
        parts.push(string_of(Some(original)));
    }
    if !bottom.is_empty() {
        parts.push(bottom.join(&10));
    }
    Some(trim(&parts.join(&[10u16, 10][..])).to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::reply::js::parse;

    #[test]
    fn playlist_titles() {
        let tracks = parse(&u(r#"[{"title":"潮汐.flac"},{"title":"  雾中   灯塔.mp3 "},{"title":"潮汐"},{"title":"无题 v1.5"},{"artist":"x"},{"title":7}]"#)).unwrap();
        assert_eq!(
            String::from_utf16(&playlist(Some(&tracks))).unwrap(),
            "[播放列表——\n潮汐\n雾中 灯塔.mp3\n无题 v1.5\n7\n]"
        );
    }

    #[test]
    fn history_path_follows_the_separator_of_the_root() {
        let path = history_path(&agent_data_path(&u("H:\\Data\\UserData"), "a"), "t");
        assert_eq!(
            String::from_utf16(&path).unwrap(),
            "H:\\Data\\UserData\\a\\topics\\t\\history.json"
        );
        let path = history_path(&agent_data_path(&u("/data/UserData/"), "a"), "t");
        assert_eq!(
            String::from_utf16(&path).unwrap(),
            "/data/UserData/a/topics/t/history.json"
        );
    }
}
