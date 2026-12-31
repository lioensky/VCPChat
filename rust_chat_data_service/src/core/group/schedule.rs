//! 选人：顺序、自然随机、点名、邀请插队、JEV 随机开场。不读盘、不依赖 tokio。

use super::{Chance, Invite, Line, Member, Mode, Roster, Speaker};

/// 自然随机模式回看的历史条数。
const CONTEXT_WINDOW: usize = 8;

/// 本轮谁发言、按什么次序。
/// `tail`：触发消息之前最近 8 条；`last_assistant`：触发消息之前最后一条 `assistant` 消息的 `agentId`；
/// `trigger`：触发消息正文。触发消息是某位成员发来的时候，调用方先把他从 `roster.members` 去掉，免得自己回应自己。
/// JEV 群只返回被点名者（排在裁决之前），其余交给裁决。
pub fn plan(
    roster: &Roster,
    tail: &[Line],
    last_assistant: Option<&str>,
    trigger: &str,
    chance: &mut dyn Chance,
) -> Vec<String> {
    match roster.mode {
        Mode::Sequential => sequential(roster),
        Mode::Naturerandom => {
            let tail = &tail[tail.len().saturating_sub(CONTEXT_WINDOW)..];
            nature(
                roster,
                tail,
                last_assistant,
                &trigger.to_lowercase(),
                chance,
            )
        }
        Mode::InviteOnly => Vec::new(),
        Mode::Jev => mentioned(&roster.members, trigger),
    }
}

/// 只提升活跃成员，已有的重做仍各换各的消息。
pub fn pin(plan: &mut Vec<Speaker>, members: &[Member], options: &serde_json::value::RawValue) {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(options.get()) else {
        return;
    };
    let field = |key: &str| {
        value
            .get(key)
            .and_then(|s| s.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
    };
    let Some(id) = field("pinnedSpeakerId").filter(|id| members.iter().any(|m| m.id == *id)) else {
        return;
    };
    let instruction = field("turnInstruction")
        .or_else(|| field("invitePrompt"))
        .map(str::to_owned);
    plan.retain(|s| s.agent_id != id || s.invite.as_ref().is_some_and(|i| i.replaces.is_some()));
    let invite = Some(Invite {
        instruction,
        ..Invite::default()
    });
    plan.insert(
        0,
        Speaker {
            agent_id: id.to_owned(),
            invited: true,
            invite,
        },
    );
}

/// JEV 的点名只看普通正文。围栏允许缩进三格、加长结束标记和未闭合的末段。
fn mention_text(text: &str) -> String {
    use regex::Regex;
    use std::sync::LazyLock;
    static BLOCKS: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?s)<<<\[TOOL_REQUEST\]>>>.*?<<<\[END_TOOL_REQUEST\]>>>|【工具返回批次开始.*?【工具返回批次结束[^】\n]*】|<!--.*?-->|/\*.*?\*/"
    ).unwrap()
    });
    let mut body = String::new();
    let mut fence = None;
    for line in text.replace("\r\n", "\n").replace('\r', "\n").split('\n') {
        let trimmed = line.trim_start_matches(' ');
        let indent = line.len() - trimmed.len();
        let ch = trimmed.as_bytes().first().copied();
        let width = trimmed.bytes().take_while(|&b| Some(b) == ch).count();
        let marker = indent <= 3 && matches!(ch, Some(b'`' | b'~')) && width >= 3;
        if let Some((open, size)) = fence {
            if marker
                && ch == open
                && width >= size
                && trimmed[width..].trim_matches([' ', '\t']).is_empty()
            {
                fence = None;
            }
        } else if marker && (ch != Some(b'`') || !trimmed[width..].contains('`')) {
            fence = Some((ch, width));
        } else {
            body.push_str(line);
        }
        body.push('\n');
    }
    let mut plain = String::new();
    for mut line in BLOCKS.replace_all(&body, " ").lines() {
        while let Some(start) = line.find('`') {
            plain.push_str(&line[..start]);
            line = &line[start..];
            let ticks = line.len() - line.trim_start_matches('`').len();
            let (delimiter, rest) = line.split_at(ticks);
            if let Some((_, tail)) = rest.split_once(delimiter) {
                plain.push(' ');
                line = tail;
            } else {
                plain.push_str(delimiter);
                line = rest;
            }
        }
        plain.push_str(line);
        plain.push('\n');
    }
    plain.to_lowercase()
}

pub fn mentioned(members: &[Member], text: &str) -> Vec<String> {
    let text = mention_text(text);
    let word =
        |c: char| c.is_ascii_alphanumeric() || c == '_' || ('\u{4e00}'..='\u{9fa5}').contains(&c);
    let mut ids = vec![];
    let names: Vec<_> = members
        .iter()
        .map(|m| [m.name.trim().to_lowercase(), m.id.trim().to_lowercase()])
        .collect();
    for (at, _) in text.match_indices('@') {
        if text[..at].chars().next_back().is_some_and(word) {
            continue;
        }
        let tail = &text[at + 1..];
        for (member, aliases) in members.iter().zip(&names) {
            if aliases.iter().any(|name| {
                !name.is_empty()
                    && tail
                        .strip_prefix(name)
                        .is_some_and(|rest| !rest.chars().next().is_some_and(word))
            }) && !ids.contains(&member.id)
            {
                ids.push(member.id.clone());
            }
        }
    }
    ids
}

/// 邀请的成员排在没受邀的人之前、已受邀的人之后（先点的先说），原有的同一位去掉。
/// 他还没做的重做留着：每项重做换的是不同的消息，去掉就是悄悄丢了一项。同一条消息的重做只留这一次。
pub fn invite(plan: &mut Vec<Speaker>, agent_id: &str, invite: Invite) {
    let another_redo = |waiting: &Speaker| {
        waiting
            .invite
            .as_ref()
            .is_some_and(|kept| kept.replaces.is_some() && kept.replaces != invite.replaces)
    };
    plan.retain(|waiting| waiting.agent_id != agent_id || another_redo(waiting));
    let at = plan.iter().take_while(|waiting| waiting.invited).count();
    plan.insert(
        at,
        Speaker {
            agent_id: agent_id.to_owned(),
            invited: true,
            invite: Some(invite),
        },
    );
}

/// JEV 随机开场：任选一位。没有活跃成员时不抽签。
pub fn opening(roster: &Roster, chance: &mut dyn Chance) -> Option<String> {
    if roster.members.is_empty() {
        return None;
    }
    Some(
        roster.members[pick(roster.members.len(), chance)]
            .id
            .clone(),
    )
}

fn pick(len: usize, chance: &mut dyn Chance) -> usize {
    ((chance.next() * len as f64) as usize).min(len - 1)
}

/// 配置过次序的按次序，其余按成员表次序接在后面。
fn sequential(roster: &Roster) -> Vec<String> {
    let mut members: Vec<&Member> = roster.members.iter().collect();
    members.sort_by_key(|member| {
        roster
            .order
            .iter()
            .position(|id| *id == member.id)
            .unwrap_or(usize::MAX)
    });
    members
        .into_iter()
        .map(|member| member.id.clone())
        .collect()
}

struct Candidate<'a> {
    member: &'a Member,
    tags: Vec<String>,
    chosen: bool,
}

/// `trigger` 已小写化。抽签次序：只在自己消息里出现 Tag 的成员 → 其余未触发成员 → 保底。
fn nature(
    roster: &Roster,
    tail: &[Line],
    last_assistant: Option<&str>,
    trigger: &str,
    chance: &mut dyn Chance,
) -> Vec<String> {
    let context = tail
        .iter()
        .map(|line| unprefixed(line.text))
        .collect::<Vec<_>>()
        .join(" \n ")
        .to_lowercase();
    let mut candidates: Vec<Candidate> = roster
        .members
        .iter()
        .map(|member| Candidate {
            member,
            tags: tags(roster.tags.get(&member.id)),
            chosen: false,
        })
        .collect();
    let mut speakers: Vec<usize> = Vec::new();
    fn choose(candidates: &mut [Candidate], speakers: &mut Vec<usize>, index: usize) {
        if !candidates[index].chosen {
            candidates[index].chosen = true;
            speakers.push(index);
        }
    }

    // ① @成员名
    for index in 0..candidates.len() {
        let name = candidates[index].member.name.to_lowercase();
        // 空名字会让任何一个 `@` 都算点名。
        if !name.is_empty() && trigger.contains(&format!("@{name}")) {
            choose(&mut candidates, &mut speakers, index);
        }
    }
    // ② Tag
    for index in 0..candidates.len() {
        let candidate = &candidates[index];
        if candidate.chosen || candidate.tags.is_empty() {
            continue;
        }
        let hit = |text: &str| candidate.tags.iter().any(|tag| text.contains(tag.as_str()));
        let triggered = if !roster.natural {
            hit(&context) || hit(trigger)
        } else {
            let own = |line: &&Line| line.agent_id == Some(candidate.member.id.as_str());
            if candidate
                .tags
                .iter()
                .any(|tag| trigger.contains(&format!("@{tag}")))
                || hit(trigger)
                || tail
                    .iter()
                    .filter(|line| !own(line))
                    .any(|line| hit(&unprefixed(line.text).to_lowercase()))
            {
                true
            } else if tail
                .iter()
                .filter(own)
                .any(|line| hit(&line.text.to_lowercase()))
            {
                // Tag 只在自己说过的话里：刚说完话多半是用户在接着聊，否则多半是自己带出来的。
                let odds = if last_assistant == Some(candidate.member.id.as_str()) {
                    (0.5 + tail.iter().filter(own).count() as f64 * 0.1).min(0.75)
                } else {
                    0.2
                };
                chance.next() < odds
            } else {
                false
            }
        };
        if triggered {
            choose(&mut candidates, &mut speakers, index);
        }
    }
    // ③ @所有人
    if trigger.contains("@所有人") {
        for index in 0..candidates.len() {
            choose(&mut candidates, &mut speakers, index);
        }
    }
    // ④ 其余成员按概率
    for index in 0..candidates.len() {
        let candidate = &candidates[index];
        if candidate.chosen {
            continue;
        }
        let boosted = !roster.natural
            && candidate
                .tags
                .iter()
                .any(|tag| context.contains(tag.as_str()));
        if chance.next() < if boosted { 0.85 } else { 0.15 } {
            choose(&mut candidates, &mut speakers, index);
        }
    }
    // ⑤ 保底一位
    if speakers.is_empty() && !candidates.is_empty() {
        let relevant: Vec<usize> = (0..candidates.len())
            .filter(|&index| {
                candidates[index]
                    .tags
                    .iter()
                    .any(|tag| context.contains(tag.as_str()))
            })
            .collect();
        let index = if relevant.is_empty() {
            pick(candidates.len(), chance)
        } else {
            relevant[pick(relevant.len(), chance)]
        };
        speakers.push(index);
    }
    // 本条含 Tag 的在前，上下文含 Tag 的其次；稳定排序。
    speakers.sort_by_key(|&index| {
        let tags = &candidates[index].tags;
        std::cmp::Reverse(if tags.iter().any(|tag| trigger.contains(tag.as_str())) {
            2
        } else {
            u8::from(tags.iter().any(|tag| context.contains(tag.as_str())))
        })
    });
    speakers
        .into_iter()
        .map(|index| candidates[index].member.id.clone())
        .collect()
}

fn tags(configured: Option<&String>) -> Vec<String> {
    configured
        .map(|tags| {
            tags.split([',', '，'])
                .map(|tag| tag.trim_matches(is_space).to_lowercase())
                .filter(|tag| !tag.is_empty())
                .collect()
        })
        .unwrap_or_default()
}

/// 与 JS 的 `\s`、`trim` 一致（含 BOM）。
fn is_space(c: char) -> bool {
    c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}')
}

/// 去掉开头的 `[某某的发言]: `，发言者名字不参与 Tag 匹配。
fn unprefixed(text: &str) -> &str {
    const MARK: &str = "的发言]:";
    let Some(rest) = text.strip_prefix('[') else {
        return text;
    };
    let line = rest
        .split(['\n', '\r', '\u{2028}', '\u{2029}'])
        .next()
        .unwrap_or_default();
    match line.find(MARK) {
        Some(at) => rest[at + MARK.len()..].trim_start_matches(is_space),
        None => text,
    }
}

#[cfg(test)]
mod tests {
    use std::{collections::VecDeque, fs};

    use serde_json::Value;

    use super::{super::config, *};

    /// 用现有 JS 模式录下的用例：配置经 `config::roster` 读入，随机数按次序回放。
    #[test]
    fn replays_recorded_cases() {
        let cases: Vec<Value> = serde_json::from_str(include_str!(
            "../../../tests/fixtures/scheduling-cases.json"
        ))
        .unwrap();
        assert_eq!(cases.len(), 60);
        let temp = tempfile::tempdir().unwrap();
        let (app_data, agents) = (temp.path(), temp.path().join("Agents"));
        let group = app_data.join("AgentGroups").join("g");
        fs::create_dir_all(&group).unwrap();
        let mut failed = Vec::new();
        for (number, case) in cases.iter().enumerate() {
            for member in case["members"].as_array().unwrap() {
                let dir = agents.join(member["id"].as_str().unwrap());
                fs::create_dir_all(&dir).unwrap();
                fs::write(dir.join("config.json"), member.to_string()).unwrap();
            }
            fs::write(group.join("config.json"), case["groupConfig"].to_string()).unwrap();
            let roster = config::roster(app_data, &agents, "g").unwrap();

            let history = case["history"].as_array().unwrap();
            let (trigger, earlier) = history.split_last().unwrap();
            assert_eq!(trigger["id"], case["trigger"], "case {number}");
            let lines: Vec<Line> = earlier
                .iter()
                .map(|message| Line {
                    role: message["role"].as_str().unwrap(),
                    agent_id: message["agentId"].as_str(),
                    text: message["content"].as_str().unwrap(),
                })
                .collect();
            let last_assistant = lines
                .iter()
                .rev()
                .find(|line| line.role == "assistant")
                .and_then(|line| line.agent_id);
            let mut draws: VecDeque<f64> = case["draws"]
                .as_array()
                .unwrap()
                .iter()
                .map(|draw| draw.as_f64().unwrap())
                .collect();
            let speakers = plan(
                &roster,
                &lines,
                last_assistant,
                trigger["content"].as_str().unwrap(),
                &mut || draws.pop_front().expect("抽签次数多于 JS"),
            );
            let expected: Vec<&str> = case["expected"]
                .as_array()
                .unwrap()
                .iter()
                .map(|id| id.as_str().unwrap())
                .collect();
            if speakers != expected || !draws.is_empty() {
                failed.push(format!(
                    "case {number}: {speakers:?} != {expected:?}, 剩余抽签 {}",
                    draws.len()
                ));
            }
        }
        assert!(failed.is_empty(), "{failed:#?}");
    }

    fn roster(mode: Mode, names: &[&str]) -> Roster {
        Roster {
            mode,
            members: names
                .iter()
                .enumerate()
                .map(|(i, name)| Member {
                    id: format!("a{}", i + 1),
                    name: (*name).into(),
                })
                .collect(),
            order: Vec::new(),
            tags: Default::default(),
            natural: true,
            max_autonomous: 12,
        }
    }

    fn line<'a>(agent_id: &'a str, text: &'a str) -> Line<'a> {
        Line {
            role: "assistant",
            agent_id: Some(agent_id),
            text,
        }
    }

    /// 录下的用例没走到“只在自己消息里出现”的高概率分支和 8 条窗口的边界。
    #[test]
    fn own_messages_raise_the_odds_only_for_the_last_speaker() {
        let mut group = roster(Mode::Naturerandom, &["甲", "乙"]);
        group.tags.insert("a1".into(), "茶".into());
        let tail = [line("a1", "[甲的发言]: 茶"), line("a1", "[甲的发言]: 茶")];
        // 刚说完话：0.5 + 2 × 0.1 = 0.7。
        let mut draws = VecDeque::from([0.69, 0.5]);
        assert_eq!(
            plan(&group, &tail, Some("a1"), "嗯", &mut || draws
                .pop_front()
                .unwrap()),
            ["a1"]
        );
        assert!(draws.is_empty());
        // 不是最后发言者：0.2，没抽中后还要参加一次基础概率。
        let mut draws = VecDeque::from([0.69, 0.14, 0.5]);
        assert_eq!(
            plan(&group, &tail, Some("a2"), "嗯", &mut || draws
                .pop_front()
                .unwrap()),
            ["a1"]
        );
        assert!(draws.is_empty());
    }

    #[test]
    fn only_the_last_eight_lines_count() {
        let mut group = roster(Mode::Naturerandom, &["甲", "乙"]);
        group.natural = false;
        group.tags.insert("a2".into(), "茶".into());
        let mut tail = vec![line("a1", "嗯"); 9];
        tail[0] = line("a1", "茶");
        let mut draws = VecDeque::from([0.9, 0.9, 0.0]);
        assert_eq!(
            plan(&group, &tail, None, "嗯", &mut || draws
                .pop_front()
                .unwrap()),
            ["a1"]
        );
    }

    #[test]
    fn jev_mentions_skip_literals_and_match_complete_names_or_ids_in_order() {
        let group = roster(Mode::Jev, &["Nova", "Alice", "小博"]);
        let text = r#"这里有一段代码示例：
```js
@Nova
```
~~~md
@Alice
~~~
行内 `@Nova` 和 ``@Alice``
<!-- @Alice --> /* @Nova */
<<<[TOOL_REQUEST]>>> @Alice <<<[END_TOOL_REQUEST]>>>
【工具返回批次开始】 @Nova 【工具返回批次结束】
user@alice.com @AliceChen @小博文
请 @小博 先复核，然后 @NOVA 总结，@a2 @Alice
```txt
@Nova"#;
        assert_eq!(mentioned(&group.members, text), ["a3", "a1", "a2"]);
        assert!(mentioned(&group.members, "请看日志：\n```txt\nERROR from @Nova").is_empty());
    }

    #[test]
    fn jev_and_invite_only_do_not_draw() {
        let none = &mut || -> f64 { panic!("不应抽签") };
        let jev = roster(Mode::Jev, &["小克", "Nova"]);
        assert_eq!(
            plan(&jev, &[], None, "@NOVA @小克 在吗", none),
            ["a2", "a1"]
        );
        assert_eq!(plan(&jev, &[], None, "在吗", none), Vec::<String>::new());
        assert_eq!(
            plan(&roster(Mode::InviteOnly, &["甲"]), &[], None, "@甲", none),
            Vec::<String>::new()
        );
        assert_eq!(opening(&roster(Mode::Jev, &[]), none), None);
    }

    #[test]
    fn mention_ignores_blank_names_and_opening_picks_by_draw() {
        let group = roster(Mode::Jev, &["  ", " Nova "]);
        assert_eq!(mentioned(&group.members, "@nova @"), ["a2"]);
        assert_eq!(opening(&group, &mut || 0.0), Some("a1".into()));
        assert_eq!(opening(&group, &mut || 0.999), Some("a2".into()));
    }

    #[test]
    fn invite_moves_to_the_front_once() {
        // 先点的先说：后一位受邀的排在前一位受邀的后面，仍在没受邀的人之前。
        let mut order = vec![Speaker {
            agent_id: "a1".into(),
            invited: false,
            invite: None,
        }];
        invite(&mut order, "a2", Invite::default());
        invite(&mut order, "a3", Invite::default());
        assert_eq!(
            order
                .iter()
                .map(|waiting| waiting.agent_id.as_str())
                .collect::<Vec<_>>(),
            ["a2", "a3", "a1"]
        );
        let waiting = |id: &str| Speaker {
            agent_id: id.into(),
            invited: false,
            invite: None,
        };
        let invited = |id: &str, invite: &Invite| Speaker {
            agent_id: id.into(),
            invited: true,
            invite: Some(invite.clone()),
        };
        let mut plan = vec![waiting("a1"), waiting("a2")];
        let plain = Invite::default();
        invite(&mut plan, "a2", plain.clone());
        invite(&mut plan, "a2", plain.clone());
        assert_eq!(plan, [invited("a2", &plain), waiting("a1")]);
    }

    #[test]
    fn redos_of_different_messages_each_keep_their_place() {
        let redo = |id: &str| Invite {
            replaces: Some(id.into()),
            ..Invite::default()
        };
        let slot = |invite: Invite| Speaker {
            agent_id: "a2".into(),
            invited: true,
            invite: Some(invite),
        };
        let mut plan = vec![];
        invite(&mut plan, "a2", redo("m1"));
        invite(&mut plan, "a2", redo("m2"));
        // 同一条消息再重做一次不多占一位；随后的普通邀请也不挤掉重做。
        invite(&mut plan, "a2", redo("m2"));
        invite(&mut plan, "a2", Invite::default());
        assert_eq!(
            plan,
            [slot(redo("m1")), slot(redo("m2")), slot(Invite::default())]
        );
    }
}
