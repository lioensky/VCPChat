//! Agent 的正则规则用在哪些消息上：回合深度与规则筛选。替换本身在 `regex_rules`。
//! 对应 `chatManager.js` 的 `buildTurnDepthMap`、`getActiveRegexRules`、`applyRegexRule`。

use super::jsx::{is, number_of, same, str_of, string_of, truthy};
use super::regex_rules::{apply, Rule};
use crate::core::reply::js::{JsStr, Value};

/// 每条消息的回合深度（0 是最新一回合）；一问一答算同一回合。只有带 id 的消息有深度。
pub fn depths(history: &[Value]) -> Vec<(Value, usize)> {
    let mut turns: Vec<[Option<&Value>; 2]> = Vec::new();
    let mut i = history.len();
    while i > 0 {
        i -= 1;
        if is(history[i].get("role"), "assistant") {
            let user = (i > 0 && is(history[i - 1].get("role"), "user")).then(|| &history[i - 1]);
            i -= usize::from(user.is_some());
            turns.push([Some(&history[i + usize::from(user.is_some())]), user]);
        } else if is(history[i].get("role"), "user") {
            turns.push([None, Some(&history[i])]);
        }
    }
    let mut out: Vec<(Value, usize)> = Vec::new();
    // 回合从旧到新写入；同一个 id 出现多次时后写的生效。
    for (depth, turn) in turns.iter().enumerate().rev() {
        for id in turn
            .iter()
            .flatten()
            .filter_map(|message| message.get("id"))
            .filter(|id| id.truthy())
        {
            match out
                .iter_mut()
                .find(|(known, _)| same(Some(known), Some(id)))
            {
                Some(slot) => slot.1 = depth,
                None => out.push((id.clone(), depth)),
            }
        }
    }
    out
}

pub fn depth_of(depths: &[(Value, usize)], id: Option<&Value>) -> Option<usize> {
    depths
        .iter()
        .find(|(known, _)| same(Some(known), id))
        .map(|(_, depth)| *depth)
}

/// `/pattern/flags` 拆成两段；不是这种写法的规则无效。
fn parts(find: &[u16]) -> Option<(JsStr, JsStr)> {
    let last = find.iter().rposition(|&c| c == 47)?;
    (find.len() >= 2 && find[0] == 47 && last != 0)
        .then(|| (find[1..last].to_vec(), find[last + 1..].to_vec()))
}

fn in_depth(rule: &Value, depth: usize) -> bool {
    let unset = |value: Option<&Value>| value.is_none() || same(value, Some(&Value::Num(-1.0)));
    let (min, max) = (rule.get("minDepth"), rule.get("maxDepth"));
    (unset(min) || depth as f64 >= number_of(min)) && (unset(max) || depth as f64 <= number_of(max))
}

/// 作用于上下文、对这个角色和深度生效的规则，依次替换。
pub fn apply_rules(text: JsStr, rules: &[Value], role: Option<&Value>, depth: usize) -> JsStr {
    let active = rules.iter().filter(|rule| {
        let roles = match rule.get("applyToRoles") {
            Some(Value::Arr(roles)) => roles.iter().any(|item| same(Some(item), role)),
            Some(Value::Str(roles)) if !roles.is_empty() => {
                super::jsx::find(roles, &string_of(role), 0).is_some()
            }
            _ => false,
        };
        rule.truthy()
            && !same(rule.get("enabled"), Some(&Value::Bool(false)))
            && truthy(rule.get("findPattern"))
            && truthy(rule.get("applyToContext"))
            && roles
            && in_depth(rule, depth)
    });
    active.fold(text, |text, rule| {
        let replace = rule
            .get("replaceWith")
            .filter(|value| value.truthy())
            .map(|value| string_of(Some(value)))
            .unwrap_or_default();
        let replaced = str_of(rule.get("findPattern"))
            .and_then(parts)
            .and_then(|(find, flags)| {
                let rule = Rule {
                    find: String::from_utf16_lossy(&find),
                    flags: String::from_utf16_lossy(&flags),
                    replace: String::from_utf16_lossy(&replace),
                };
                apply(&text, &rule)
            });
        replaced.unwrap_or(text)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::reply::js::{parse, u};

    #[test]
    fn a_question_and_its_answer_share_a_depth() {
        let history = parse(&u(r#"[{"role":"user","id":"u0"},{"role":"assistant","id":"a1"},{"role":"tool","id":"t"},{"role":"assistant","id":"a2"},{"role":"user","id":"u3"}]"#)).unwrap();
        let depths = depths(history.as_arr().unwrap());
        let depth = |id: &str| depth_of(&depths, Some(&Value::Str(u(id))));
        assert_eq!(
            [
                depth("u0"),
                depth("a1"),
                depth("a2"),
                depth("u3"),
                depth("t")
            ],
            [Some(2), Some(2), Some(1), Some(0), None]
        );
    }
}
