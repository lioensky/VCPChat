//! 从数据目录读出一次请求要用的文件。读法与今天各处的 JS 一致：读不到的可选文件当作没有。

use std::path::Path;

use super::jsx::{is, is_true, remove, set, str_of, truthy};
use super::{group, system, Failure, Guest, Inputs, Request, SideChat};
use crate::core::history::valid_segment;
use crate::core::reply::js::{parse, trim, Value};

/// `fs.readJson`：UTF-8，容忍开头的 BOM；文件不存在或不是合法 JSON 时为 None。
pub(super) fn read_json(path: &Path) -> Option<Value> {
    let bytes = std::fs::read(path).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let units: Vec<u16> = text
        .strip_prefix('\u{feff}')
        .unwrap_or(&text)
        .encode_utf16()
        .collect();
    parse(&units).ok()
}

pub fn load(app_data: &Path, request: Request) -> Result<Inputs, Failure> {
    let agent_dir = app_data.join("Agents").join(&request.owner_id);
    let Some(mut config) =
        read_json(&agent_dir.join("config.json")).filter(|config| matches!(config, Value::Obj(_)))
    else {
        return Err(Failure::Invalid(format!(
            "Agent config for {} not found.",
            request.owner_id
        )));
    };
    // 单独的规则文件存在且读得出时取代配置里的规则。
    if let Some(rules) = read_json(&agent_dir.join("regex_rules.json")) {
        set(&mut config, "stripRegexes", rules);
    }
    let topic_dir = app_data
        .join("UserData")
        .join(&request.owner_id)
        .join("topics")
        .join(&request.topic_id);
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
    if let Some(mp) = request
        .options
        .surface
        .as_ref()
        .and_then(|surface| surface.model_params.as_ref())
    {
        if let Some(model) = &mp.model {
            set(&mut config, "model", Value::Str(model.clone()));
        }
        if let Some(temperature) = mp.temperature {
            set(&mut config, "temperature", Value::Num(temperature));
        } else if mp.temperature_explicit {
            remove(&mut config, "temperature");
        }
        if let Some(max_tokens) = mp.max_tokens {
            set(&mut config, "maxOutputTokens", Value::Num(max_tokens));
        }
        if let Some(limit) = mp.context_token_limit {
            set(&mut config, "contextTokenLimit", Value::Num(limit));
        }
        if let Some(stream) = mp.stream {
            set(&mut config, "streamOutput", Value::Bool(stream));
        }
    }
    let extra = match &request.options.side_chat {
        Some(side) => parent_snapshot(&topic_dir, &request, side).map_err(Failure::Invalid)?,
        None => Vec::new(),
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
    })
}

/// 只覆盖发言身份，历史、楼层、压缩状态始终来自 load()。
pub fn use_guest(app_data: &Path, inputs: &mut Inputs, guest_id: &str) -> Result<(), Failure> {
    if !valid_segment(guest_id) {
        return Err(Failure::Invalid("访客标识无效".into()));
    }
    let guest_dir = app_data.join("Agents").join(guest_id);
    let Some(mut config) = read_json(&guest_dir.join("config.json"))
        .filter(|config| matches!(config, Value::Obj(_)) && !truthy(config.get("error")))
    else {
        return Err(Failure::Invalid(format!("未找到访客 {guest_id} 的配置。")));
    };
    let request = &mut inputs.request;
    let host_config = &inputs.config;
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
        .map_or_else(
            || request.owner_id.encode_utf16().collect(),
            <[u16]>::to_vec,
        );
    let avatar = group::AVATAR_EXTENSIONS
        .iter()
        .map(|ext| format!("avatar{ext}"))
        .find_map(|name| {
            let path = guest_dir.join(&name);
            path.exists().then(|| (name, group::mtime_ms(&path)))
        });
    let username = str_of(inputs.settings.get("userName"))
        .map(String::from_utf16_lossy)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| "用户".into());
    let guest_name = system::agent_name(&config, guest_id);
    let speaker = str_of(Some(&guest_name))
        .map(String::from_utf16_lossy)
        .unwrap_or_else(|| guest_id.to_owned());
    let mut invite = format!("[系统提示:] 以上是用户「{username}」与话题主「{}」及其他参与者的对话。你受邀参与本轮讨论，请以自己的身份回应。接下来轮到「{speaker}」发言。", String::from_utf16_lossy(&host_name));
    if let Some(task) = request
        .prompt
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        invite.push('\n');
        invite.push_str(task);
    }
    request.prompt = Some(invite);
    inputs.guest = Some(Guest {
        agent_id: guest_id.to_owned(),
        host_name,
        config,
        avatar,
    });
    Ok(())
}

/// 辅助对话的父话题快照：建子话题时固化在它的目录里（`sideChatHandlers.js` 的 `side-chat:list-metadata`）。
/// 认不出这是哪个父话题的子话题，或快照文件在却读不出时失败：不悄悄丢掉上下文。没有快照文件是“没有可带的”。
fn parent_snapshot(
    topic_dir: &Path,
    request: &Request,
    side: &SideChat,
) -> Result<Vec<Value>, String> {
    let missing = || "无法读取辅助对话的父话题快照".to_owned();
    let same = |value: Option<&Value>, expected: &str| is(value, expected);
    // 没写的字段不核对，写了就得对得上。
    let agrees = |value: Option<&Value>, expected: &str| {
        !value.is_some_and(Value::truthy) || same(value, expected)
    };
    let version = |value: &Value| value.get("schemaVersion").and_then(Value::as_num) == Some(1.0);
    let parent = side.parent_topic_id.as_deref();

    let real = std::fs::symlink_metadata(topic_dir).is_ok_and(|stat| stat.is_dir());
    let marker = read_json(&topic_dir.join("sidechat-child.json"))
        .filter(|_| real)
        .ok_or_else(missing)?;
    let marked = version(&marker)
        && is_true(marker.get("ephemeral"))
        && agrees(marker.get("agentId"), &request.owner_id)
        && agrees(marker.get("topicId"), &request.topic_id)
        && parent.is_none_or(|parent| agrees(marker.get("parentTopicId"), parent));
    let metadata = read_json(&topic_dir.join("sidechat-metadata.json"))
        .filter(|_| marked)
        .ok_or_else(missing)?;
    let child = same(
        metadata.get("child").and_then(|child| child.get("topicId")),
        &request.topic_id,
    );
    let of_parent = parent.is_none_or(|parent| {
        same(
            metadata.get("parent").and_then(|of| of.get("topicId")),
            parent,
        )
    });
    if !(version(&metadata) && child && of_parent) {
        return Err(missing());
    }
    let path = topic_dir.join("parent-snapshot.json");
    let messages = |source: Option<&Value>| {
        source
            .and_then(Value::as_arr)
            .map(<[Value]>::to_vec)
            .unwrap_or_default()
    };
    if !path.exists() {
        return Ok(messages(metadata.get("parentSnapshot")));
    }
    let snapshot = read_json(&path)
        .filter(|snapshot| matches!(snapshot, Value::Obj(_)))
        .ok_or_else(missing)?;
    // 条目须是消息对象：别的进不了请求。
    let list = messages(snapshot.get("messages"));
    if list
        .iter()
        .any(|message| str_of(message.get("role")).is_none())
    {
        return Err(missing());
    }
    Ok(list)
}
