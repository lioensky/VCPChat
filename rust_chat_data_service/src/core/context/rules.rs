//! 高级回复规则：两份规则仓库的合并（只有读取路径）、会话级开关、三种应用方式、原生 FC 开关。
//! 对应 `tavernRulesEngine.js` 的 `combineRuleStores`、`conversationOverrides.js` 与 `chat/hostedNativeFc.js`。

use super::jsx::{blank, is, is_true, number_of, str_of};
use crate::core::reply::js::{eq, trim, u, JsStr, Value};

pub const FC_RULE_ID: &str = "builtin_hosted_native_fc";
pub const FC_DEFAULT_DESCRIPTION: &str = "Call one server-managed VCP tool per call. Supply tool_name, optional command and its parameters as top-level arguments, or JEV as a string for semantic routing. Parallel independent calls are supported. Do not duplicate the same call as a VCP text block.";
const HEADER: &str = "[本信息由VCPChat客户端注入]";
const FOOTER: &str = "[临时注入结束]";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    SystemSuffix,
    UserSuffix,
    ContextInject,
}

#[derive(Clone, Copy, PartialEq, Eq, Default, Debug)]
pub enum Position {
    Prepend,
    #[default]
    Append,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Scope {
    Global,
    Agent,
    Group,
}

#[derive(Clone, Debug)]
pub struct SurfaceInjectionRule {
    pub kind: Kind,
    pub position: Position,
    pub wrap: bool,
    pub scope: Option<Scope>,
    pub assistant: bool,
    pub depth: f64,
    pub content: JsStr,
}

#[derive(Clone)]
pub struct Rule {
    /// 文件里没写 id 的规则在 JS 里得到一个随机 id，任何开关都对不上它。
    id: Option<JsStr>,
    name: JsStr,
    kind: Kind,
    position: Position,
    enabled: bool,
    content: JsStr,
    scope: Scope,
    wrap: bool,
    builtin_key: Option<JsStr>,
    order: Option<f64>,
    assistant: bool,
    depth: f64,
    official: bool,
    /// 原生 FC 的运行时开关带着工具说明；它不往提示词里加内容。
    fc_description: Option<JsStr>,
}

pub fn kind_of(value: Option<&Value>) -> Option<Kind> {
    [
        ("system_suffix", Kind::SystemSuffix),
        ("user_suffix", Kind::UserSuffix),
        ("context_inject", Kind::ContextInject),
    ]
    .into_iter()
    .find_map(|(name, kind)| is(value, name).then_some(kind))
}

pub fn position_of(value: Option<&Value>) -> Option<Position> {
    [("prepend", Position::Prepend), ("append", Position::Append)]
        .into_iter()
        .find_map(|(name, position)| is(value, name).then_some(position))
}

pub fn scope_of(value: Option<&Value>) -> Option<Scope> {
    [
        ("global", Scope::Global),
        ("agent", Scope::Agent),
        ("group", Scope::Group),
    ]
    .into_iter()
    .find_map(|(name, scope)| is(value, name).then_some(scope))
}

fn is_object(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Obj(_)))
}

/// `isFiniteNonNegativeNumber`
fn order_of(value: Option<&Value>) -> Option<f64> {
    if matches!(value, None | Some(Value::Null | Value::Bool(_)))
        || str_of(value).is_some_and(<[u16]>::is_empty)
    {
        return None;
    }
    Some(number_of(value)).filter(|n| n.is_finite() && *n >= 0.0)
}

/// `Math.max(0, Math.floor(Number(value) || 0))`
pub fn depth_of(value: Option<&Value>) -> f64 {
    let n = number_of(value);
    if n.is_nan() {
        0.0
    } else {
        n.floor().max(0.0)
    }
}

fn not_false(value: Option<&Value>) -> bool {
    !matches!(value, Some(Value::Bool(false)))
}

/// `normalizeSingleRule`
fn normalize(rule: &Value) -> Rule {
    let kind = kind_of(rule.get("type")).unwrap_or(Kind::SystemSuffix);
    let nonempty = |key: &str| {
        str_of(rule.get(key))
            .filter(|s| !s.is_empty())
            .map(<[u16]>::to_vec)
    };
    let suffix = matches!(kind, Kind::SystemSuffix | Kind::UserSuffix);
    Rule {
        id: nonempty("id"),
        name: str_of(rule.get("name")).map_or_else(|| u("未命名规则"), <[u16]>::to_vec),
        kind,
        position: if suffix {
            position_of(rule.get("position")).unwrap_or(Position::Append)
        } else {
            Position::Append
        },
        enabled: not_false(rule.get("enabled")),
        content: str_of(rule.get("content")).unwrap_or_default().to_vec(),
        scope: scope_of(rule.get("scope")).unwrap_or(Scope::Global),
        wrap: not_false(rule.get("wrap")),
        builtin_key: nonempty("builtinKey"),
        order: order_of(rule.get("order")),
        assistant: kind == Kind::ContextInject && is(rule.get("role"), "assistant"),
        depth: if kind == Kind::ContextInject {
            depth_of(rule.get("depth"))
        } else {
            0.0
        },
        official: false,
        fc_description: None,
    }
}

/// `normalizeRuleStore(store).rules`
fn normalized(store: Option<&Value>) -> Vec<Rule> {
    let rules = store
        .and_then(|s| s.get("rules"))
        .and_then(Value::as_arr)
        .unwrap_or_default();
    rules
        .iter()
        .filter(|rule| matches!(rule, Value::Obj(_) | Value::Arr(_)))
        .map(normalize)
        .collect()
}

#[derive(Clone, Default)]
struct Patch {
    name: Option<JsStr>,
    kind: Option<Kind>,
    position: Option<Position>,
    scope: Option<Scope>,
    wrap: Option<bool>,
    content: Option<JsStr>,
    assistant: Option<bool>,
    depth: Option<f64>,
}

impl Patch {
    fn is_empty(&self) -> bool {
        self.name.is_none()
            && self.kind.is_none()
            && self.position.is_none()
            && self.scope.is_none()
            && self.wrap.is_none()
            && self.content.is_none()
            && self.assistant.is_none()
            && self.depth.is_none()
    }
}

#[derive(Clone, Default)]
struct Override {
    enabled: Option<bool>,
    order: Option<f64>,
    hidden: bool,
    patch: Option<Patch>,
}

/// `normalizeOfficialOverrides`：只留白名单字段，什么都不剩的条目丢掉。
fn overrides_of(raw: Option<&Value>) -> Vec<(JsStr, Override)> {
    let Some(Value::Obj(entries)) = raw else {
        return Vec::new();
    };
    let mut out: Vec<(JsStr, Override)> = Vec::new();
    for (raw_key, entry) in entries {
        let key = trim(raw_key).to_vec();
        if key.is_empty() || !is_object(Some(entry)) {
            continue;
        }
        let raw_patch = entry.get("patch").filter(|patch| is_object(Some(patch)));
        let patch = raw_patch.map(|patch| Patch {
            name: str_of(patch.get("name")).map(<[u16]>::to_vec),
            kind: kind_of(patch.get("type")),
            position: position_of(patch.get("position")),
            scope: scope_of(patch.get("scope")),
            wrap: patch.get("wrap").and_then(|v| {
                if let Value::Bool(b) = v {
                    Some(*b)
                } else {
                    None
                }
            }),
            content: str_of(patch.get("content")).map(<[u16]>::to_vec),
            assistant: match patch.get("role") {
                role if is(role, "assistant") => Some(true),
                role if is(role, "user") => Some(false),
                _ => None,
            },
            depth: order_of(patch.get("depth")).map(f64::floor),
        });
        let clean = Override {
            enabled: entry.get("enabled").and_then(|v| {
                if let Value::Bool(b) = v {
                    Some(*b)
                } else {
                    None
                }
            }),
            order: order_of(entry.get("order")),
            hidden: is_true(entry.get("hidden")),
            patch: patch.filter(|patch| !patch.is_empty()),
        };
        let has_hash = str_of(entry.get("baseHash")).is_some_and(|hash| !blank(hash));
        if clean.enabled.is_none()
            && clean.order.is_none()
            && !clean.hidden
            && clean.patch.is_none()
            && !has_hash
        {
            continue;
        }
        match out.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = clean,
            None => out.push((key, clean)),
        }
    }
    out
}

/// `getOfficialRuleKey`
fn official_key(rule: &Rule) -> Option<JsStr> {
    rule.builtin_key
        .as_deref()
        .map(trim)
        .filter(|key| !key.is_empty())
        .map(<[u16]>::to_vec)
        .or_else(|| rule.id.clone())
}

fn lookup<'a>(overrides: &'a [(JsStr, Override)], key: Option<&JsStr>) -> Option<&'a Override> {
    overrides
        .iter()
        .find(|(k, _)| Some(k) == key)
        .map(|(_, value)| value)
}

/// `computeOfficialPatch`：v2 遗留在个人配置里的官方规则副本，与基座不同的字段。
fn difference(edited: &Rule, base: &Rule) -> Patch {
    let inject = edited.kind == Kind::ContextInject;
    let fresh = inject && base.kind != Kind::ContextInject;
    let suffix = matches!(edited.kind, Kind::SystemSuffix | Kind::UserSuffix);
    let fresh_suffix = suffix && !matches!(base.kind, Kind::SystemSuffix | Kind::UserSuffix);
    Patch {
        name: (edited.name != base.name).then(|| edited.name.clone()),
        kind: (edited.kind != base.kind).then_some(edited.kind),
        position: (suffix && (fresh_suffix || edited.position != base.position))
            .then_some(edited.position),
        scope: (edited.scope != base.scope).then_some(edited.scope),
        wrap: (edited.wrap != base.wrap).then_some(edited.wrap),
        content: (edited.content != base.content).then(|| edited.content.clone()),
        assistant: (inject && (fresh || edited.assistant != base.assistant))
            .then_some(edited.assistant),
        depth: (inject && (fresh || edited.depth != base.depth)).then_some(edited.depth),
    }
}

pub struct Store {
    pub rules: Vec<Rule>,
}

/// 只读的官方基座与个人配置合成运行时的规则表（`combineRuleStores`，再加 `tavernHandlers.combineStores` 的收尾）。
pub fn combine(official: Option<&Value>, user: Option<&Value>) -> Store {
    combine_for(official, user, false)
}

/// 群聊用的规则表：原生 FC 的开关按群聊的作用域可见，只对单聊的规则不生效。
pub fn combine_group(official: Option<&Value>, user: Option<&Value>) -> Store {
    combine_for(official, user, true)
}

fn combine_for(official: Option<&Value>, user: Option<&Value>, group: bool) -> Store {
    let official_rules = normalized(official);
    let user_rules = normalized(user);
    let raw_overrides = user.and_then(|store| store.get("officialOverrides"));
    let mut overrides = overrides_of(raw_overrides);

    let find_official = |key: &JsStr| {
        // 后登记的覆盖先登记的；同一条规则先按稳定键、再按 id 登记。
        official_rules
            .iter()
            .rev()
            .find(|rule| rule.id.as_ref() == Some(key) || official_key(rule).as_ref() == Some(key))
    };
    let mut own_rules = Vec::new();
    for rule in user_rules {
        let key = rule
            .builtin_key
            .as_deref()
            .map(trim)
            .filter(|key| !key.is_empty())
            .map(<[u16]>::to_vec);
        let Some(matched) = key.as_ref().and_then(find_official) else {
            own_rules.push(rule);
            continue;
        };
        let stable = official_key(matched);
        if lookup(&overrides, stable.as_ref()).is_none()
            && lookup(&overrides, matched.id.as_ref()).is_none()
        {
            let patch = difference(&rule, matched);
            let patch = Some(patch).filter(|patch| !patch.is_empty());
            let absorbed = Override {
                enabled: Some(rule.enabled),
                order: rule.order,
                hidden: false,
                patch,
            };
            if let Some(stable) = stable {
                overrides.push((stable, absorbed));
            }
        }
    }

    let has_order = |rule: &Value| order_of(rule.get("order")).is_some();
    let has_layout = !overrides.is_empty()
        || (is_object(raw_overrides)
            && user
                .and_then(|s| s.get("rules"))
                .and_then(Value::as_arr)
                .unwrap_or_default()
                .iter()
                .any(has_order));
    let known = own_rules
        .iter()
        .filter_map(|rule| rule.order)
        .chain(overrides.iter().filter_map(|(_, o)| o.order));
    let mut tail = known
        .fold(-1.0, f64::max)
        .max((official_rules.len() + own_rules.len()) as f64);

    // (规则, 顺序, 是否自动排在末尾, 来源组, 组内下标)
    let mut entries: Vec<(Rule, f64, u8, u8, usize)> = Vec::new();
    for (index, rule) in official_rules.iter().enumerate() {
        let applied = lookup(&overrides, official_key(rule).as_ref())
            .or_else(|| lookup(&overrides, rule.id.as_ref()));
        if applied.is_some_and(|o| o.hidden) {
            continue;
        }
        let (order, explicit) = match applied.and_then(|o| o.order) {
            Some(order) => (order, true),
            None if has_layout => {
                tail += 1.0;
                (tail, false)
            }
            None => (rule.order.unwrap_or(index as f64), rule.order.is_some()),
        };
        let mut merged = rule.clone();
        let (mut role, mut depth, mut position) = (None, None, None);
        if let Some(patch) = applied.and_then(|o| o.patch.as_ref()) {
            merged.name = patch.name.clone().unwrap_or(merged.name);
            merged.kind = patch.kind.unwrap_or(merged.kind);
            merged.scope = patch.scope.unwrap_or(merged.scope);
            merged.wrap = patch.wrap.unwrap_or(merged.wrap);
            merged.content = patch.content.clone().unwrap_or(merged.content);
            (role, depth, position) = (patch.assistant, patch.depth, patch.position);
        }
        let suffix = matches!(merged.kind, Kind::SystemSuffix | Kind::UserSuffix);
        merged.position = if suffix {
            position.unwrap_or(rule.position)
        } else {
            Position::Append
        };
        let inject = merged.kind == Kind::ContextInject;
        merged.assistant = inject && role.unwrap_or(rule.assistant);
        merged.depth = if inject {
            depth.unwrap_or(rule.depth)
        } else {
            0.0
        };
        merged.enabled = applied.and_then(|o| o.enabled).unwrap_or(rule.enabled);
        merged.official = true;
        entries.push((merged, order, u8::from(!explicit), 0, index));
    }
    let offset = official_rules.len();
    for (index, rule) in own_rules.into_iter().enumerate() {
        let order = rule.order.unwrap_or((offset + index) as f64);
        entries.push((rule, order, 0, 1, index));
    }
    entries.sort_by(|a, b| {
        a.1.total_cmp(&b.1)
            .then(a.2.cmp(&b.2))
            .then(a.3.cmp(&b.3))
            .then(a.4.cmp(&b.4))
    });

    let is_switch = |rule: &Rule| rule.id.as_deref().is_some_and(|id| eq(id, FC_RULE_ID));
    let mut rules: Vec<Rule> = entries
        .into_iter()
        .map(|entry| entry.0)
        .filter(|rule| !is_switch(rule))
        .collect();

    // 原生 FC 的开关只对它的作用域可见；单聊看得到“全部”和“助手”两种，群聊看得到“全部”和“群聊”。
    let fc_scope =
        scope_of(user.and_then(|s| s.get("hostedNativeFcScope"))).unwrap_or(Scope::Agent);
    if fc_scope != if group { Scope::Agent } else { Scope::Group } {
        let description = describe_fc(user.and_then(|s| s.get("hostedNativeFcDescription")));
        rules.push(Rule {
            id: Some(u(FC_RULE_ID)),
            name: Vec::new(),
            kind: Kind::SystemSuffix,
            position: Position::Append,
            enabled: is_true(user.and_then(|s| s.get("hostedNativeFcEnabled"))),
            content: Vec::new(),
            scope: fc_scope,
            wrap: true,
            builtin_key: None,
            order: None,
            assistant: false,
            depth: 0.0,
            official: true,
            fc_description: Some(description),
        });
    }
    if group {
        // 合并之后作用域只用来判断规则生不生效（`active` 排除 Group）：群聊里把两种作用域对调即可。
        for rule in &mut rules {
            rule.scope = match rule.scope {
                Scope::Agent => Scope::Group,
                Scope::Group => Scope::Agent,
                Scope::Global => Scope::Global,
            };
        }
    }
    Store { rules }
}

/// 有没有开着的按深度注入规则，不论它对这个会话生不生效（群聊据此决定是否把系统消息排到最前）。
pub fn injects(rules: &[Rule]) -> bool {
    rules
        .iter()
        .any(|rule| rule.kind == Kind::ContextInject && rule.enabled)
}

/// `normalizeDescription(value) || DEFAULT_DESCRIPTION`。
/// 说明在读仓库、生成开关、写进请求体时各规范化一次；截断后露出的尾部空白到下一次才被去掉，所以照做三次。
pub fn describe_fc(value: Option<&Value>) -> JsStr {
    let mut text = str_of(value).unwrap_or_default();
    for _ in 0..3 {
        text = trim(text);
        text = &text[..text.len().min(4000)];
    }
    if text.is_empty() {
        u(FC_DEFAULT_DESCRIPTION)
    } else {
        text.to_vec()
    }
}

/// 会话级开关盖在全局开关上（`resolveOverrides`）。
pub fn resolve(mut store: Store, conversation: Option<&Value>) -> Vec<Rule> {
    let switches = conversation
        .filter(|v| is_object(Some(v)))
        .and_then(|v| v.get("rules"))
        .filter(|v| is_object(Some(v)));
    for rule in &mut store.rules {
        let Some(id) = &rule.id else { continue };
        let key = [
            &u(if rule.official { "official:" } else { "user:" })[..],
            id,
        ]
        .concat();
        let switched = switches.and_then(|rules| match rules {
            Value::Obj(entries) => entries.iter().find(|(k, _)| *k == key).map(|(_, v)| v),
            _ => None,
        });
        if let Some(Value::Bool(enabled)) = switched {
            rule.enabled = *enabled;
        }
    }
    store.rules
}

/// 从 `SurfaceSpec.injectionRules` 构造规则列表；省略 `scope` 时对当前模式生效，指定了 `scope` 时按单聊/群聊过滤。
pub fn from_surface(items: &[SurfaceInjectionRule], group: bool) -> Vec<Rule> {
    items
        .iter()
        .filter(|item| match (group, item.scope) {
            (true, Some(Scope::Agent)) => false,
            (false, Some(Scope::Group)) => false,
            _ => true,
        })
        .map(|item| {
            let suffix = matches!(item.kind, Kind::SystemSuffix | Kind::UserSuffix);
            let inject = item.kind == Kind::ContextInject;
            Rule {
                id: None,
                name: Vec::new(),
                kind: item.kind,
                position: if suffix {
                    item.position
                } else {
                    Position::Append
                },
                enabled: true,
                content: item.content.clone(),
                scope: Scope::Global,
                wrap: item.wrap,
                builtin_key: None,
                order: None,
                assistant: inject && item.assistant,
                depth: if inject { item.depth } else { 0.0 },
                official: false,
                fc_description: None,
            }
        })
        .collect()
}

/// 视角透传模式下继承桌面托管原生 FC 开关：只读桌面 `VCPChatTarven.json` 的 FC 开关、作用域、工具说明及会话级覆写，
/// 不加载任何桌面 Tavern 正文规则。
pub fn hosted_fc_from_desktop(
    user: Option<&Value>,
    conversation: Option<&Value>,
    group: bool,
) -> Option<JsStr> {
    let fc_scope =
        scope_of(user.and_then(|s| s.get("hostedNativeFcScope"))).unwrap_or(Scope::Agent);
    if fc_scope == if group { Scope::Agent } else { Scope::Group } {
        return None;
    }
    let mut enabled = is_true(user.and_then(|s| s.get("hostedNativeFcEnabled")));
    let switches = conversation
        .filter(|v| is_object(Some(v)))
        .and_then(|v| v.get("rules"))
        .filter(|v| is_object(Some(v)));
    let key = [&u("official:")[..], &u(FC_RULE_ID)].concat();
    if let Some(Value::Bool(overridden)) = switches.and_then(|rules| match rules {
        Value::Obj(entries) => entries.iter().find(|(k, _)| *k == key).map(|(_, v)| v),
        _ => None,
    }) {
        enabled = *overridden;
    }
    enabled.then(|| describe_fc(user.and_then(|s| s.get("hostedNativeFcDescription"))))
}

/// 开着的原生 FC 开关给出工具说明。
pub fn hosted_fc(rules: &[Rule]) -> Option<JsStr> {
    rules
        .iter()
        .find(|rule| rule.enabled && rule.fc_description.is_some())
        .and_then(|rule| rule.fc_description.clone())
}

fn active(rules: &[Rule], kind: Kind) -> impl Iterator<Item = &Rule> {
    rules.iter().filter(move |rule| {
        rule.kind == kind && rule.enabled && rule.scope != Scope::Group && !blank(&rule.content)
    })
}

fn render(rule: &Rule) -> JsStr {
    if rule.wrap {
        [&u(HEADER)[..], &[10], &rule.content, &[10], &u(FOOTER)].concat()
    } else {
        rule.content.clone()
    }
}

fn join(parts: Vec<JsStr>) -> JsStr {
    parts.join(&[10u16, 10][..])
}

/// `applySystemSuffix`（支持 `position: prepend | append`，缺省 `append`）
pub fn system_suffix(prompt: &[u16], rules: &[Rule]) -> JsStr {
    let matched: Vec<&Rule> = active(rules, Kind::SystemSuffix).collect();
    if matched.is_empty() {
        return prompt.to_vec();
    }
    let body = trim(prompt);
    let mut parts: Vec<JsStr> = matched
        .iter()
        .filter(|rule| rule.position == Position::Prepend)
        .map(|rule| render(rule))
        .collect();
    if !body.is_empty() {
        parts.push(body.to_vec());
    }
    parts.extend(
        matched
            .iter()
            .filter(|rule| rule.position == Position::Append)
            .map(|rule| render(rule)),
    );
    join(parts)
}

/// `applyUserSuffix`（支持 `position: prepend | append`，缺省 `append`）
pub fn user_suffix(text: &[u16], rules: &[Rule]) -> JsStr {
    let matched: Vec<&Rule> = active(rules, Kind::UserSuffix).collect();
    if matched.is_empty() {
        return text.to_vec();
    }
    let mut parts: Vec<JsStr> = matched
        .iter()
        .filter(|rule| rule.position == Position::Prepend)
        .map(|rule| render(rule))
        .collect();
    if !blank(text) {
        parts.push(text.to_vec());
    }
    parts.extend(
        matched
            .iter()
            .filter(|rule| rule.position == Position::Append)
            .map(|rule| render(rule)),
    );
    join(parts)
}

/// `applyContextInject`：返回 (插入位置, 角色是否为助手, 文本)，按应当执行的顺序；位置以当时的列表长度计算。
pub fn context_injections(rules: &[Rule]) -> Vec<(f64, bool, JsStr)> {
    let mut matched: Vec<&Rule> = active(rules, Kind::ContextInject).collect();
    matched.sort_by(|a, b| b.depth.total_cmp(&a.depth));
    matched
        .into_iter()
        .map(|rule| (rule.depth, rule.assistant, render(rule)))
        .collect()
}
