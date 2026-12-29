//! 从数据目录读出一次请求要用的文件。读法与今天各处的 JS 一致：读不到的可选文件当作没有。

use std::path::Path;

use super::jsx::{blank, is, is_true, set, str_of, truthy};
use super::{group, system, Failure, Guest, Inputs, Request, SideChat};
use crate::core::history::valid_segment;
use crate::core::reply::js::{parse, trim, Value};

/// `fs.readJson`：UTF-8，容忍开头的 BOM；文件不存在或不是合法 JSON 时为 None。
pub(super) fn read_json(path: &Path) -> Option<Value> {
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let units: Vec<u16> = text.strip_prefix('\u{feff}').unwrap_or(&text).encode_utf16().collect();
    parse(&units).ok()
}

pub fn load(app_data: &Path, request: Request) -> Result<Inputs, Failure> {
    let agent_dir = app_data.join("Agents").join(&request.owner_id);
    let Some(mut config) = read_json(&agent_dir.join("config.json")).filter(|config| matches!(config, Value::Obj(_))) else {
        return Err(Failure::Invalid(format!("Agent config for {} not found.", request.owner_id)));
    };
    // 单独的规则文件存在且读得出时取代配置里的规则。
    if let Some(rules) = read_json(&agent_dir.join("regex_rules.json")) {
        set(&mut config, "stripRegexes", rules);
    }
    let topic_dir = app_data.join("UserData").join(&request.owner_id).join("topics").join(&request.topic_id);
    let Some(history) = read_json(&topic_dir.join("history.json")) else {
        return Err(Failure::Invalid("无法读取目标话题".into()));
    };
    // 提交方指定的模型与流式：只换这两项，其余照 Agent 配置。
    if let Some(model) = &request.options.model {
        set(&mut config, "model", Value::Str(model.clone()));
    }
    if request.options.stream {
        set(&mut config, "streamOutput", Value::Bool(true));
    }
    let extra = match &request.options.side_chat {
        Some(side) => parent_snapshot(&topic_dir, &request, side).map_err(Failure::Invalid)?,
        None => Vec::new(),
    };
    let speaker_names = if history.as_arr().is_some_and(|list| list.iter().any(|message| is_true(message.get("isGuestMessage")))) {
        load_speaker_names(&app_data.join("Agents"), &history, &request.owner_id)
    } else {
        Vec::new()
    };
    Ok(Inputs {
        request,
        settings: read_json(&app_data.join("settings.json")).unwrap_or(Value::Obj(Vec::new())),
        config,
        history,
        extra,
        rules_user: read_json(&app_data.join("VCPChatTarven.json")),
        rules_official: read_json(&app_data.join("VCPChatTarven.official.json")),
        songlist: read_json(&app_data.join("songlist.json")),
        guest: None,
        speaker_names,
    })
}

/// 单聊主场里的受邀访客发言：读访客自身配置与规则，共享话题主历史（继承最新检查点）。
pub fn load_for_guest(app_data: &Path, guest_id: &str, request: Request) -> Result<Inputs, Failure> {
    if !valid_segment(guest_id) || !valid_segment(&request.owner_id) || !valid_segment(&request.topic_id) {
        return Err(Failure::Invalid("无效的会话归属或访客标识".into()));
    }
    let agents_dir = app_data.join("Agents");
    let guest_dir = agents_dir.join(guest_id);
    let Some(mut config) = read_json(&guest_dir.join("config.json")).filter(|config| matches!(config, Value::Obj(_)) && !truthy(config.get("error"))) else {
        return Err(Failure::Invalid(format!("未找到访客 {guest_id} 的配置。")));
    };
    if let Some(rules) = read_json(&guest_dir.join("regex_rules.json")) {
        set(&mut config, "stripRegexes", rules);
    }
    let Some(host_config) = read_json(&agents_dir.join(&request.owner_id).join("config.json"))
        .filter(|config| matches!(config, Value::Obj(_)) && !truthy(config.get("error")))
    else {
        return Err(Failure::Invalid(format!("Agent config for {} not found.", request.owner_id)));
    };
    let topic_dir = app_data.join("UserData").join(&request.owner_id).join("topics").join(&request.topic_id);
    let Some(history) = read_json(&topic_dir.join("history.json")) else {
        return Err(Failure::Invalid("无法读取目标话题".into()));
    };
    if let Some(model) = &request.options.model {
        set(&mut config, "model", Value::Str(model.clone()));
    }
    if request.options.stream {
        set(&mut config, "streamOutput", Value::Bool(true));
    }
    let host_name = system::agent_name(&host_config, &request.owner_id);
    let host_name = str_of(Some(&host_name))
        .map(trim)
        .filter(|name| !name.is_empty())
        .map_or_else(|| request.owner_id.encode_utf16().collect(), <[u16]>::to_vec);
    let speaker_names = load_speaker_names(&agents_dir, &history, &request.owner_id);
    let avatar = group::AVATAR_EXTENSIONS.iter().map(|ext| format!("avatar{ext}")).find_map(|name| {
        let path = guest_dir.join(&name);
        path.exists().then(|| (name, group::mtime_ms(&path)))
    });
    Ok(Inputs {
        request,
        settings: read_json(&app_data.join("settings.json")).unwrap_or(Value::Obj(Vec::new())),
        config,
        history,
        extra: Vec::new(),
        rules_user: read_json(&app_data.join("VCPChatTarven.json")),
        rules_official: read_json(&app_data.join("VCPChatTarven.official.json")),
        songlist: read_json(&app_data.join("songlist.json")),
        guest: Some(Guest { agent_id: guest_id.to_owned(), host_name, host_config, avatar }),
        speaker_names,
    })
}

/// 历史里的其他助手消息若缺少 `name`，按 `Agents/<id>/config.json` 补查一次显示名。
fn load_speaker_names(agents_dir: &Path, history: &Value, owner_id: &str) -> Vec<(String, Vec<u16>)> {
    let mut out: Vec<(String, Vec<u16>)> = Vec::new();
    for message in history.as_arr().unwrap_or_default() {
        if !is(message.get("role"), "assistant") {
            continue;
        }
        let has_name = str_of(message.get("name")).is_some_and(|name| !blank(name));
        if has_name {
            continue;
        }
        let Some(agent_id) = str_of(message.get("agentId")).map(String::from_utf16_lossy) else { continue };
        if agent_id == owner_id || !valid_segment(&agent_id) || out.iter().any(|(known, _)| known == &agent_id) {
            continue;
        }
        if let Some(name) = read_json(&agents_dir.join(&agent_id).join("config.json"))
            .and_then(|config| str_of(config.get("name")).map(trim).filter(|name| !name.is_empty()).map(<[u16]>::to_vec))
        {
            out.push((agent_id, name));
        }
    }
    out
}

/// 辅助对话的父话题快照：建子话题时固化在它的目录里（`sideChatHandlers.js` 的 `side-chat:list-metadata`）。
/// 认不出这是哪个父话题的子话题，或快照文件在却读不出时失败：不悄悄丢掉上下文。没有快照文件是“没有可带的”。
fn parent_snapshot(topic_dir: &Path, request: &Request, side: &SideChat) -> Result<Vec<Value>, String> {
    let missing = || "无法读取辅助对话的父话题快照".to_owned();
    let same = |value: Option<&Value>, expected: &str| is(value, expected);
    // 没写的字段不核对，写了就得对得上。
    let agrees = |value: Option<&Value>, expected: &str| !value.is_some_and(Value::truthy) || same(value, expected);
    let version = |value: &Value| value.get("schemaVersion").and_then(Value::as_num) == Some(1.0);
    let parent = side.parent_topic_id.as_deref();

    let real = std::fs::symlink_metadata(topic_dir).is_ok_and(|stat| stat.is_dir());
    let marker = read_json(&topic_dir.join("sidechat-child.json")).filter(|_| real).ok_or_else(missing)?;
    let marked = version(&marker)
        && is_true(marker.get("ephemeral"))
        && agrees(marker.get("agentId"), &request.owner_id)
        && agrees(marker.get("topicId"), &request.topic_id)
        && parent.is_none_or(|parent| agrees(marker.get("parentTopicId"), parent));
    let metadata = read_json(&topic_dir.join("sidechat-metadata.json")).filter(|_| marked).ok_or_else(missing)?;
    let child = same(metadata.get("child").and_then(|child| child.get("topicId")), &request.topic_id);
    let of_parent = parent.is_none_or(|parent| same(metadata.get("parent").and_then(|of| of.get("topicId")), parent));
    if !(version(&metadata) && child && of_parent) {
        return Err(missing());
    }
    let path = topic_dir.join("parent-snapshot.json");
    let messages = |source: Option<&Value>| source.and_then(Value::as_arr).map(<[Value]>::to_vec).unwrap_or_default();
    if !path.exists() {
        return Ok(messages(metadata.get("parentSnapshot")));
    }
    let snapshot = read_json(&path).filter(|snapshot| matches!(snapshot, Value::Obj(_))).ok_or_else(missing)?;
    // 条目须是消息对象：别的进不了请求。
    let list = messages(snapshot.get("messages"));
    if list.iter().any(|message| str_of(message.get("role")).is_none()) {
        return Err(missing());
    }
    Ok(list)
}
