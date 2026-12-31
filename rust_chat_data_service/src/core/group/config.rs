//! 读群配置与成员名。归一规则照 `Groupmodules/groupchat.js` 的 `normalizeGroupModeSettings`，旧字段一并认。

use std::{collections::HashMap, fs, io, path::Path};

use serde_json::Value;

use super::{Member, Mode, Roster};
use crate::core::history::valid_segment;

const DEFAULT_MAX_AUTONOMOUS: f64 = 12.0;

/// `app_data/AgentGroups/<群>/config.json` 加各成员的 `agents_dir/<id>/config.json`。
/// 配置读不到的成员不算活跃成员。游戏群返回 `Unsupported`：发言只由对局运行时发起。
pub fn roster(app_data: &Path, agents_dir: &Path, group_id: &str) -> io::Result<Roster> {
    // 标识要拼进路径：不是单独一段目录名的，不去读。
    if !valid_segment(group_id) {
        return Err(io::Error::new(io::ErrorKind::NotFound, "无效的群标识"));
    }
    let config = read_json(
        &app_data
            .join("AgentGroups")
            .join(group_id)
            .join("config.json"),
    )?;
    let mode = match config["mode"].as_str() {
        Some("sequential") => Mode::Sequential,
        Some("naturerandom") => Mode::Naturerandom,
        Some("jev") => Mode::Jev,
        Some("game") => {
            return Err(io::Error::new(
                io::ErrorKind::Unsupported,
                "游戏会话请通过游戏界面提交操作与发言。",
            ));
        }
        // 未知模式与没写模式一样，不自动发言。
        _ => Mode::InviteOnly,
    };

    let ids = unique_strings(&config["members"]);
    let members = ids
        .iter()
        // 成员标识来自群配置文件，同样先核对再读：`../x` 这样的会读到 Agent 目录之外。
        .filter(|id| valid_segment(id))
        .filter_map(|id| {
            let member = read_json(&agents_dir.join(id).join("config.json")).ok()?;
            let name = member["name"].as_str().unwrap_or_default().to_owned();
            member.is_object().then(|| Member {
                id: id.clone(),
                name,
            })
        })
        .collect();

    let settings = &config["modeSettings"];
    let mut preferred = unique_strings(&settings["sequential"]["speakerOrder"]);
    if preferred.is_empty() {
        preferred = unique_strings(&config["sequentialSpeakerOrder"]);
    }
    let order = preferred
        .iter()
        .filter(|id| ids.contains(id))
        .chain(ids.iter().filter(|id| !preferred.contains(id)))
        .cloned()
        .collect();

    let natural = &settings["naturerandom"];
    // 同一成员以 modeSettings 里的为准，即使它写的是空值。
    let mut merged = HashMap::new();
    for source in [&config["memberTags"], &natural["memberTags"]] {
        merged.extend(source.as_object().into_iter().flatten());
    }
    let tags = merged
        .into_iter()
        .filter_map(|(id, tags)| Some((id.clone(), tags.as_str()?.to_owned())))
        .collect();

    Ok(Roster {
        mode,
        members,
        order,
        tags,
        natural: natural["tagMatchMode"] == "natural" || config["tagMatchMode"] == "natural",
        max_autonomous: max_autonomous(settings["jev"].get("maxAutonomousRounds")),
    })
}

fn read_json(path: &Path) -> io::Result<Value> {
    let text = fs::read_to_string(path)?;
    // 手工编辑过的文件可能带 BOM。
    Ok(serde_json::from_str(text.trim_start_matches('\u{feff}'))?)
}

fn unique_strings(value: &Value) -> Vec<String> {
    let mut unique: Vec<String> = Vec::new();
    for item in value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if !item.trim().is_empty() && !unique.iter().any(|seen| seen == item) {
            unique.push(item.to_owned());
        }
    }
    unique
}

/// 设置页可能存成字符串；取值限制在 1..=100。
fn max_autonomous(value: Option<&Value>) -> u32 {
    let parsed = match value {
        Some(Value::Number(number)) => number.as_f64(),
        Some(Value::String(text)) if text.trim().is_empty() => Some(0.0),
        Some(Value::String(text)) => text.trim().parse().ok(),
        Some(Value::Bool(flag)) => Some(f64::from(u8::from(*flag))),
        Some(Value::Null) => Some(0.0),
        _ => None,
    };
    parsed
        .filter(|n: &f64| n.is_finite())
        .unwrap_or(DEFAULT_MAX_AUTONOMOUS)
        .clamp(1.0, 100.0)
        .round() as u32
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use tempfile::TempDir;

    use super::*;

    fn write(path: &Path, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn setup(group: Value) -> TempDir {
        let temp = tempfile::tempdir().unwrap();
        write(
            &temp.path().join("AgentGroups/g/config.json"),
            &group.to_string(),
        );
        temp
    }

    fn agent(temp: &TempDir, id: &str, text: &str) {
        write(
            &temp.path().join("Agents").join(id).join("config.json"),
            text,
        );
    }

    fn load(temp: &TempDir) -> io::Result<Roster> {
        roster(temp.path(), &temp.path().join("Agents"), "g")
    }

    fn names(roster: &Roster) -> Vec<(&str, &str)> {
        roster
            .members
            .iter()
            .map(|m| (m.id.as_str(), m.name.as_str()))
            .collect()
    }

    #[test]
    fn keeps_readable_members_in_group_order() {
        let temp = setup(
            json!({"mode": "sequential", "members": ["b", "gone", "a", "b", "", 7, "broken"]}),
        );
        agent(&temp, "a", r#"{"name":"阿一","systemPrompt":"x"}"#);
        agent(&temp, "b", "\u{feff}{\"name\":\"阿二\"}");
        agent(&temp, "broken", "{");
        let roster = load(&temp).unwrap();
        assert_eq!(roster.mode, Mode::Sequential);
        assert_eq!(names(&roster), [("b", "阿二"), ("a", "阿一")]);
        assert_eq!(roster.order, ["b", "gone", "a", "broken"]);
        assert!(roster.tags.is_empty() && !roster.natural);
        assert_eq!(roster.max_autonomous, 12);
    }

    #[test]
    fn member_ids_that_are_not_a_single_path_segment_are_not_read() {
        let temp =
            setup(json!({"mode": "sequential", "members": ["a", "../Outside", "sub/b", "con"]}));
        agent(&temp, "a", r#"{"name":"阿一"}"#);
        write(
            &temp.path().join("Outside/config.json"),
            r#"{"name":"外人"}"#,
        );
        write(
            &temp.path().join("Agents/sub/b/config.json"),
            r#"{"name":"深处"}"#,
        );
        assert_eq!(names(&load(&temp).unwrap()), [("a", "阿一")]);
        write(
            &temp.path().join("AgentGroups/config.json"),
            r#"{"mode":"sequential","members":["a"]}"#,
        );
        assert_eq!(
            roster(temp.path(), &temp.path().join("Agents"), "..")
                .unwrap_err()
                .kind(),
            io::ErrorKind::NotFound
        );
    }

    #[test]
    fn mode_settings_override_legacy_fields() {
        let temp = setup(json!({
            "mode": "naturerandom",
            "members": ["a", "b", "c"],
            "sequentialSpeakerOrder": ["c"],
            "memberTags": {"a": "旧", "b": "留", "c": "清"},
            "tagMatchMode": "natural",
            "modeSettings": {
                "sequential": {"speakerOrder": ["b", "x"]},
                "naturerandom": {"tagMatchMode": "strict", "memberTags": {"a": "新", "c": null}},
                "jev": {"maxAutonomousRounds": "7"}
            }
        }));
        let roster = load(&temp).unwrap();
        assert_eq!(roster.order, ["b", "a", "c"]);
        assert_eq!(
            roster.tags,
            HashMap::from([
                ("a".to_owned(), "新".to_owned()),
                ("b".to_owned(), "留".to_owned())
            ])
        );
        // 与旧归一规则一致：任一处写了 natural 就算。
        assert!(roster.natural);
        assert_eq!(roster.max_autonomous, 7);
    }

    #[test]
    fn legacy_only_config() {
        let temp = setup(
            json!({"mode": "jev", "members": ["a", "b"], "sequentialSpeakerOrder": ["b"], "memberTags": {"a": "猫"}}),
        );
        let roster = load(&temp).unwrap();
        assert_eq!(roster.mode, Mode::Jev);
        assert_eq!(roster.order, ["b", "a"]);
        assert_eq!(roster.tags["a"], "猫");
        assert!(roster.members.is_empty());
    }

    #[test]
    fn autonomous_limit_is_clamped() {
        for (value, expected) in [
            (json!(0), 1),
            (json!(250), 100),
            (json!(2.5), 3),
            (json!("abc"), 12),
            (json!(null), 1),
        ] {
            assert_eq!(max_autonomous(Some(&value)), expected, "{value}");
        }
        assert_eq!(max_autonomous(None), 12);
    }

    #[test]
    fn unknown_game_and_missing_groups() {
        assert_eq!(
            load(&setup(json!({"mode": "whatever"}))).unwrap().mode,
            Mode::InviteOnly
        );
        assert_eq!(
            load(&setup(json!({"mode": "invite_only"}))).unwrap().mode,
            Mode::InviteOnly
        );
        assert_eq!(
            load(&setup(json!({"mode": "game"}))).unwrap_err().kind(),
            io::ErrorKind::Unsupported
        );
        assert_eq!(
            load(&tempfile::tempdir().unwrap()).unwrap_err().kind(),
            io::ErrorKind::NotFound
        );
    }
}
