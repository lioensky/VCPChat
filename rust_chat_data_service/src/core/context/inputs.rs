//! 从数据目录读出一次请求要用的文件。读法与今天各处的 JS 一致：读不到的可选文件当作没有。

use std::path::Path;

use super::jsx::set;
use super::{Failure, Inputs, Request};
use crate::core::reply::js::{parse, Value};

/// `fs.readJson`：UTF-8，容忍开头的 BOM；文件不存在或不是合法 JSON 时为 None。
fn read_json(path: &Path) -> Option<Value> {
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
    let history = app_data.join("UserData").join(&request.owner_id).join("topics").join(&request.topic_id).join("history.json");
    let Some(history) = read_json(&history) else {
        return Err(Failure::Invalid("无法读取目标话题".into()));
    };
    Ok(Inputs {
        request,
        settings: read_json(&app_data.join("settings.json")).unwrap_or(Value::Obj(Vec::new())),
        config,
        history,
        rules_user: read_json(&app_data.join("VCPChatTarven.json")),
        rules_official: read_json(&app_data.join("VCPChatTarven.official.json")),
        songlist: read_json(&app_data.join("songlist.json")),
    })
}
