//! 请求体的后半段（移植自旧 JS 发送链路的主进程一侧）：规范化、运行态追加、剥离与净化、模型参数、
//! 时间绑定与请求上下文、原生 FC、序列化，以及接口地址。

use sha2::{Digest, Sha256};

use super::content::{strip_hidden_main, strip_thought_chains};
use super::jsx::{
    blank, has, is, is_true, iso_string, number_of, obj, parse_float, parse_int, same, set, str_of,
    text, write_value,
};
use super::{
    regex_rules, system, AppendRule, Failure, Inputs, Materials, Need, Needs, Runtime, SurfaceSpec,
};
use crate::core::reply::js::{trim, u, JsStr, Value};
use crate::core::upstream::Transport;

/// 窗口交给主进程的一条消息。`None` 的字段在 JS 里是 undefined，序列化时不出现。
pub struct Message {
    pub role: Option<Value>,
    /// 字符串、分段数组，或带工具调用的空正文（null）。
    pub content: Value,
    pub name: Option<Value>,
    pub tool_calls: Option<Value>,
    pub tool_call_id: Option<Value>,
    pub checkpoint: bool,
    pub meta: Option<Meta>,
}

/// 时间绑定要用的历史信息，不进 `messages[]`。
pub struct Meta {
    pub id: Value,
    pub role: Option<Value>,
    pub timestamp: f64,
    pub plugin_intent: bool,
    pub speaker: Option<JsStr>,
}

impl Message {
    pub fn plain(role: &str, content: JsStr) -> Self {
        Message {
            role: Some(text(role)),
            content: Value::Str(content),
            name: None,
            tool_calls: None,
            tool_call_id: None,
            checkpoint: false,
            meta: None,
        }
    }

    fn is_role(&self, role: &str) -> bool {
        is(self.role.as_ref(), role)
    }
}

/// 只有一个文本段的数组压成字符串。
pub fn flatten(parts: Vec<Value>) -> Value {
    match parts.as_slice() {
        [part] if is(part.get("type"), "text") && str_of(part.get("text")).is_some() => {
            part.get("text").cloned().unwrap()
        }
        _ => Value::Arr(parts),
    }
}

// ---- 接口地址（`utils/vcpServerRoutes.js`） ----

/// `normalizeVcpServerUrl`：设置里写的是服务器的源，旧值可能带路径或没写协议。
fn origin(value: Option<&Value>) -> Option<String> {
    let raw = String::from_utf16(trim(str_of(value)?)).ok()?;
    let scheme_end = raw.find(':').filter(|&end| {
        let mut chars = raw[..end].chars();
        chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    });
    let js_space = |c: char| {
        c.encode_utf16(&mut [0; 2])
            .iter()
            .all(|&unit| super::jsx::ws(unit))
    };
    if raw.is_empty()
        || raw.starts_with(['/', '?', '#'])
        || raw.chars().any(|c| c == '\\' || js_space(c))
    {
        return None;
    }
    let absolute = scheme_end.is_some_and(|end| raw[end..].starts_with("://"));
    if let Some(end) = scheme_end.filter(|_| !absolute) {
        // `host:端口` 不是协议；其余带冒号的写法（mailto:、javascript: 等）不接受。
        let rest = &raw[end + 1..];
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 || !matches!(rest.as_bytes().get(digits), None | Some(b'/' | b'?' | b'#')) {
            return None;
        }
    }
    let url = reqwest::Url::parse(&if absolute {
        raw
    } else {
        format!("http://{raw}")
    })
    .ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    Some(url.origin().ascii_serialization())
}

pub fn transport(settings: &Value) -> Result<Transport, Failure> {
    let origin = origin(settings.get("vcpServerUrl"))
        .ok_or_else(|| Failure::Invalid("VCP 服务器地址必须是有效的 HTTP(S) URL".into()))?;
    let chat = if is_true(settings.get("enableVcpToolInjection")) {
        "/v1/chatvcp/completions"
    } else {
        "/v1/chat/completions"
    };
    let api_key = str_of(settings.get("vcpApiKey"))
        .ok_or_else(|| Failure::Invalid("VCP API Key 未配置".into()))?;
    Ok(Transport {
        url: format!("{origin}{chat}"),
        interrupt_url: format!("{origin}/v1/interrupt"),
        api_key: String::from_utf16_lossy(api_key),
    })
}

// ---- 正文上的几道处理 ----

/// 对字符串正文和分段里的文本段做同一种变换。
pub(super) fn map_text(content: &mut Value, transform: &mut dyn FnMut(&[u16]) -> JsStr) {
    match content {
        Value::Str(body) => *body = transform(body),
        Value::Arr(parts) => {
            for part in parts.iter_mut().filter(|part| is(part.get("type"), "text")) {
                if let Some(next) = str_of(part.get("text")).map(&mut *transform) {
                    set(part, "text", Value::Str(next));
                }
            }
        }
        _ => {}
    }
}

/// `/<[^>]+>/`
fn contains_html(body: &[u16]) -> bool {
    let Some(last) = body.iter().rposition(|&c| c == 62) else {
        return false;
    };
    (0..last.saturating_sub(1)).any(|at| body[at] == 60 && body[at + 1] != 62)
}

/// HTML → Markdown 留在主进程（jsdom + turndown）；这里只判断要不要转，结果按原文取材。
pub(super) fn sanitize(
    body: &[u16],
    keep: bool,
    materials: &Materials,
    needs: &mut Needs,
) -> JsStr {
    let raw_blocks = has(body, "<<<[VCP_TOOL_BATCH_START:")
        || (has(body, "<<<[TOOL_REQUEST]>>>") && has(body, "<<<[END_TOOL_REQUEST]>>>"))
        || (has(body, "<<<DailyNoteStart>>>") && has(body, "<<<DailyNoteEnd>>>"));
    if blank(body) || raw_blocks || !contains_html(body) {
        return body.to_vec();
    }
    match materials
        .sanitized
        .iter()
        .find(|(source, kept, _)| source == body && *kept == keep)
    {
        Some((_, _, markdown)) => markdown.clone(),
        None => {
            needs.push(Need::Sanitize {
                text: body.to_vec(),
                keep_thought_chains: keep,
            });
            body.to_vec()
        }
    }
}

/// 较早的助手消息净化；最近 `depth` 条助手消息保持原样。系统消息排到最前。
fn sanitize_messages(
    messages: &mut Vec<Message>,
    depth: Option<&Value>,
    keep: bool,
    materials: &Materials,
    needs: &mut Needs,
) {
    let (system, mut rest): (Vec<Message>, Vec<Message>) = std::mem::take(messages)
        .into_iter()
        .partition(|m| m.is_role("system"));
    let assistants: Vec<usize> = (0..rest.len())
        .filter(|&i| rest[i].is_role("assistant"))
        .collect();
    let total = assistants.len() as f64;
    let count = if same(depth, Some(&Value::Num(0.0))) {
        total
    } else {
        total - number_of(depth).min(total)
    };
    // `for (i = 0; i < count; i++)`：NaN 时一条也不处理。
    let count = if count.is_nan() {
        0
    } else {
        count.ceil().clamp(0.0, total) as usize
    };
    for &index in &assistants[..count] {
        map_text(&mut rest[index].content, &mut |body| {
            sanitize(body, keep, materials, needs)
        });
    }
    *messages = system.into_iter().chain(rest).collect();
}

// ---- 请求体 ----

/// `buildModelConfig` 之后经过 `omitUnsetOptionalModelParams`：键的顺序即写出的顺序。
fn model_config(config: &Value, surface: Option<&SurfaceSpec>) -> Vec<(&'static str, Value)> {
    let mp = surface.and_then(|surface| surface.model_params.as_ref());
    let set_value = |key: &str| {
        config.get(key).filter(|value| {
            !matches!(value, Value::Null) && !str_of(Some(value)).is_some_and(<[u16]>::is_empty)
        })
    };
    let number = |value: f64| Some(Value::Num(value)).filter(|_| value.is_finite());
    let stream = match mp.and_then(|mp| mp.stream) {
        Some(stream) => stream,
        None => match config.get("streamOutput") {
            None => true,
            value => is_true(value) || is(value, "true"),
        },
    };
    let model = mp
        .and_then(|mp| mp.model.clone())
        .map(Value::Str)
        .or_else(|| config.get("model").filter(|model| model.truthy()).cloned())
        .unwrap_or_else(|| text("gemini-pro"));
    let temperature = match mp {
        Some(mp) if mp.temperature.is_some() => mp.temperature.and_then(number),
        Some(mp) if mp.temperature_explicit => None,
        _ => set_value("temperature").and_then(|v| number(parse_float(Some(v)))),
    };
    let max_tokens = mp
        .and_then(|mp| mp.max_tokens)
        .and_then(number)
        .or_else(|| {
            config
                .get("maxOutputTokens")
                .filter(|v| v.truthy())
                .and_then(|v| number(parse_int(Some(v))))
        });
    let context_token_limit = mp
        .and_then(|mp| mp.context_token_limit)
        .and_then(number)
        .or_else(|| set_value("contextTokenLimit").and_then(|v| number(parse_int(Some(v)))));
    let optional = [
        ("temperature", temperature),
        ("max_tokens", max_tokens),
        ("contextTokenLimit", context_token_limit),
        (
            "top_p",
            set_value("top_p").and_then(|v| number(parse_float(Some(v)))),
        ),
        (
            "top_k",
            set_value("top_k").and_then(|v| number(parse_int(Some(v)))),
        ),
    ];
    let mut out = vec![("model", model)];
    out.extend(
        optional
            .into_iter()
            .filter_map(|(key, value)| Some((key, value?))),
    );
    out.push(("stream", Value::Bool(stream)));
    out
}

/// `extractTextForHash`
fn hash(content: &Value) -> String {
    let body: JsStr = match content {
        Value::Str(body) => body.clone(),
        Value::Arr(parts) => {
            let texts: Vec<&[u16]> = parts
                .iter()
                .filter(|part| is(part.get("type"), "text"))
                .filter_map(|part| str_of(part.get("text")))
                .collect();
            texts.join(&10)
        }
        _ => Vec::new(),
    };
    // Node 按 UTF-8 取字节，落单的代理项成为 U+FFFD。
    format!(
        "sha256:{}",
        hex::encode(Sha256::digest(String::from_utf16_lossy(&body).as_bytes()))
    )
}

pub(super) fn bindings(messages: &[Message]) -> Result<Vec<Value>, Failure> {
    let mut out = Vec::new();
    for (index, message) in messages.iter().enumerate() {
        let Some(meta) = &message.meta else { continue };
        let role = message
            .role
            .as_ref()
            .filter(|role| role.truthy())
            .or(meta.role.as_ref());
        let iso = iso_string(meta.timestamp)
            .ok_or_else(|| Failure::Invalid("Invalid time value".into()))?;
        let mut binding = vec![("messageId", meta.id.clone())];
        binding.extend(role.map(|role| ("role", role.clone())));
        binding.extend([
            ("timestamp", Value::Num(meta.timestamp)),
            ("timestampIso", text(&iso)),
            ("source", text("client_history")),
            ("sentMessageHash", text(&hash(&message.content))),
            ("sentMessageIndex", Value::Num(index as f64)),
        ]);
        // 派工或心流留下的助手消息：把意图标记带给后端。
        if meta.plugin_intent && is(role, "assistant") {
            binding.push(("isPluginIntent", Value::Bool(true)));
            binding.extend(
                meta.speaker
                    .clone()
                    .map(|speaker| ("speakerName", Value::Str(speaker))),
            );
        }
        out.push(obj(binding));
    }
    Ok(out)
}

pub(super) fn message_value(message: Message) -> Value {
    let mut out = Vec::new();
    out.extend(message.role.map(|role| ("role", role)));
    out.push(("content", message.content));
    out.extend(message.name.map(|name| ("name", name)));
    out.extend(message.tool_calls.map(|calls| ("tool_calls", calls)));
    out.extend(message.tool_call_id.map(|id| ("tool_call_id", id)));
    obj(out)
}

/// 运行态里的追加段落，按此刻的系统提示词决定加哪几段（取代 `chat:request-messages` 挂钩里的函数）：
/// 条件为空或对提示词不匹配的保留，用换行连起来。
fn system_append(rules: &[AppendRule], messages: &[Message]) -> Option<JsStr> {
    let prompt = match messages
        .first()
        .filter(|first| first.is_role("system"))
        .map(|first| &first.content)
    {
        Some(Value::Str(prompt)) => &prompt[..],
        _ => &[],
    };
    let kept: Vec<&[u16]> = rules
        .iter()
        .filter(|rule| {
            !rule.unless.as_ref().is_some_and(|(source, flags)| {
                regex_rules::test(prompt, source, flags) == Some(true)
            })
        })
        .map(|rule| &rule.text[..])
        .collect();
    (!kept.is_empty()).then(|| kept.join(&10))
}

/// 窗口组装好的消息 → 请求体的全部字节。
pub fn finish(
    mut messages: Vec<Message>,
    hosted_fc: Option<JsStr>,
    inputs: &Inputs,
    runtime: &Runtime,
    materials: &Materials,
    needs: &mut Needs,
) -> Result<String, Failure> {
    let (request, settings) = (&inputs.request, &inputs.settings);
    let surface = request.options.surface.as_ref();

    if surface.is_none() {
        // 运行态追加的系统提示（桌宠等），接在系统提示词后面；没有系统消息就新建一条。
        let append = runtime
            .system_append
            .clone()
            .or_else(|| system_append(&runtime.append_rules, &messages));
        if let Some(append) = append.as_ref().filter(|append| !append.is_empty()) {
            match messages
                .first_mut()
                .filter(|first| first.is_role("system"))
                .map(|first| &mut first.content)
            {
                Some(Value::Str(prompt)) => {
                    prompt.extend([10, 10]);
                    prompt.extend_from_slice(append);
                }
                _ => messages.insert(0, Message::plain("system", append.clone())),
            }
        }

        let at = messages
            .iter()
            .position(|message| message.is_role("system"));
        let original = at.map(|at| &messages[at].content);
        if let Some(prompt) = system::with_music(
            original,
            settings,
            runtime.song.as_ref(),
            inputs.songlist.as_ref(),
        ) {
            match at {
                Some(at) => messages[at].content = Value::Str(prompt),
                None => messages.insert(0, Message::plain("system", prompt)),
            }
        }
    }

    let keep = surface
        .and_then(|surface| surface.thought_chain_injection)
        .unwrap_or_else(|| is_true(settings.get("enableThoughtChainInjection")));
    for message in messages.iter_mut().filter(|message| !message.checkpoint) {
        if !keep {
            map_text(&mut message.content, &mut |body| strip_thought_chains(body));
        }
        map_text(&mut message.content, &mut |body| strip_hidden_main(body));
    }
    let run_sanitizer = surface
        .and_then(|surface| surface.context_sanitizer)
        .unwrap_or_else(|| is_true(settings.get("enableContextSanitizer")));
    if run_sanitizer {
        let depth = settings
            .get("contextSanitizerDepth")
            .cloned()
            .unwrap_or(Value::Num(2.0));
        sanitize_messages(&mut messages, Some(&depth), keep, materials, needs);
    }

    let (active_id, host_id) = match &inputs.guest {
        Some(guest) => (guest.agent_id.as_str(), Some(request.owner_id.as_str())),
        None => (request.owner_id.as_str(), None),
    };
    let name = system::agent_name(inputs.speaker_config(), active_id);
    let trimmed = |value: &[u16]| {
        Some(trim(value))
            .filter(|v| !v.is_empty())
            .map(|v| Value::Str(v.to_vec()))
    };
    let (agent_id, topic_id) = (trimmed(&u(active_id)), trimmed(&u(&request.topic_id)));
    let mut context = vec![("requestId", text(&request.id))];
    context.extend(agent_id.map(|id| ("agentId", id)));
    if let Some(host_id) = host_id.and_then(|id| trimmed(&u(id))) {
        context.push(("hostAgentId", host_id));
    }
    context.extend(
        str_of(Some(&name))
            .and_then(trimmed)
            .map(|name| ("agentName", name)),
    );
    context.extend(topic_id.clone().map(|id| ("topicId", id)));
    context.extend([
        ("ownerType", text("agent")),
        ("isGroupMessage", Value::Bool(false)),
    ]);
    if host_id.is_some() {
        context.push(("isGuestMessage", Value::Bool(true)));
    }

    let bindings = bindings(&messages)?;
    let mut extensions = vec![
        ("schemaVersion", Value::Num(1.0)),
        ("messageMetadataMode", text("hash_only")),
    ];
    if !bindings.is_empty() {
        extensions.push(("messageTimestampBindings", Value::Arr(bindings)));
    }
    extensions.push(("requestContext", obj(context)));
    // ProjectForge 的话题首页，随请求带给后端。
    if surface.is_none() {
        if let Some(home) = runtime
            .project_home
            .as_ref()
            .filter(|home| home.truthy() && topic_id.is_some())
        {
            extensions.push(("projectHome", home.clone()));
        }
    }

    let mut body = vec![(
        "messages",
        Value::Arr(messages.into_iter().map(message_value).collect()),
    )];
    body.extend(model_config(inputs.speaker_config(), surface));
    body.push(("requestId", text(&request.id)));
    if let Some(description) = hosted_fc {
        extensions.push(("hostedNativeFc", text("vcptools-v1")));
        body.push(("vcpchatExtensions", obj(extensions)));
        let function = obj(vec![
            ("name", text("vcptools")),
            ("description", Value::Str(description)),
            ("strict", Value::Bool(false)),
            (
                "parameters",
                obj(vec![
                    ("type", text("object")),
                    ("additionalProperties", Value::Bool(true)),
                ]),
            ),
        ]);
        body.push((
            "tools",
            Value::Arr(vec![obj(vec![
                ("type", text("function")),
                ("function", function),
            ])]),
        ));
        body.push(("tool_choice", text("auto")));
    } else {
        body.push(("vcpchatExtensions", obj(extensions)));
    }

    let mut out = String::new();
    write_value(&mut out, &obj(body));
    Ok(out)
}
