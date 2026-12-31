//! 请求体的组装：主窗口单聊今天由窗口与主进程两段 JS 拼出的请求体，在这里用纯函数重做，
//! 输出与 JS 逐字节相同（验收夹具在 `tests/core-request/`，说明见 `docs/VChat-Core-Context.md`）。
//!
//! 入口是 [`build`]：输入是文件内容、主进程推送的运行态、按需取来的材料。缺材料时返回
//! [`Failure::Missing`]，调用方向主进程取到后再调一次；普通请求一次就成。
//! 话题所有者经 [`wire`] 调用：单聊话题的请求由核心自己组装并发出。

mod body;
pub mod content;
pub mod estimate;
pub mod group;
pub mod inputs;
mod jsx;
mod regex_rules;
mod rules;
mod select;
mod system;
mod turns;
pub mod wire;

#[cfg(test)]
mod tests;

use std::{collections::HashMap, sync::Arc};

use crate::core::reply::js::{eq, trim, u, JsStr, Value};
use crate::core::upstream::Transport;
use body::{Message, Meta};
use jsx::{
    blank, has, is, is_true, obj, parse_float, parse_int, replace_literal_all, str_of, string_of,
    text, text_of, truthy,
};
pub use rules::{Position, SurfaceInjectionRule};

const DEFAULT_INVITE: &str = "[系统提示:] 话题中有新的伙伴留言，现在请结合上下文回应。需要回信时可自行调用 TopicSponsor；无需回信时正常回复即可。";

const CONTINUE_PROMPT: &str = "[系统提示:] 请结合最新上下文继续刚才的任务。";
const CANVAS_PLACEHOLDER: &str = "{{VCPChatCanvas}}";
const WORKSPACE_HINT: &str = "{{VCPChatWorkSpace";

/// 核心决定发起的一次回复。
#[derive(Clone)]
pub struct Request {
    pub owner_id: String,
    pub topic_id: String,
    pub id: String,
    /// 要回应的用户消息。
    pub answers: Option<String>,
    pub automatic: bool,
    pub continuation: bool,
    pub prompt: Option<String>,
    /// 重新回复要换掉的消息：请求发出时才从历史里移除，组装时当它们不存在。
    pub replaces: Vec<String>,
    pub options: Options,
}

/// 提交方随 `submit.options` 带来的组装参数；别的键不认。
#[derive(Clone, Default)]
pub struct Options {
    /// 换掉 Agent 配置里的模型。
    pub model: Option<JsStr>,
    /// 接在 Agent 提示词后的一段文字（语音窗口）：在后缀规则与工作区展开之前；运行态里的追加段落照常再加。
    pub system_append: Option<JsStr>,
    /// 不论 Agent 设置都流式。
    pub stream: bool,
    /// 辅助对话：父话题的快照排在自己的历史之前。
    pub side_chat: Option<SideChat>,
    /// 异构视角（如手机端）的组装参数；为 None 时 100% 走原桌面路径。
    pub surface: Option<SurfaceSpec>,
}

#[derive(Clone)]
pub struct SideChat {
    pub parent_topic_id: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq, Default, Debug)]
pub enum SurfaceCompaction {
    Desktop,
    #[default]
    SkipIfNoWindow,
    Disabled,
}

#[derive(Clone, Copy, PartialEq, Eq, Default, Debug)]
pub enum SurfaceHostedFc {
    #[default]
    Inherit,
    Disabled,
}

#[derive(Clone, Default, Debug)]
pub struct SurfaceModelParams {
    pub model: Option<JsStr>,
    pub temperature_explicit: bool,
    pub temperature: Option<f64>,
    pub max_tokens: Option<f64>,
    pub context_token_limit: Option<f64>,
    pub stream: Option<bool>,
}

#[derive(Clone, Default, Debug)]
pub struct SurfaceSpec {
    #[allow(dead_code)]
    pub client: String,
    pub system_prompt: Option<JsStr>,
    pub member_system_prompts: HashMap<String, JsStr>,
    pub injection_rules: Vec<SurfaceInjectionRule>,
    pub model_params: Option<SurfaceModelParams>,
    pub compaction: SurfaceCompaction,
    pub hosted_native_fc: SurfaceHostedFc,
    pub thought_chain_injection: Option<bool>,
    pub context_sanitizer: Option<bool>,
}

impl SurfaceSpec {
    fn parse(surface: &Value) -> Self {
        let client = str_of(surface.get("client"))
            .map(String::from_utf16_lossy)
            .unwrap_or_default();
        let system_prompt = str_of(surface.get("systemPrompt")).map(<[u16]>::to_vec);

        let mut member_system_prompts = HashMap::new();
        if let Some(Value::Obj(entries)) = surface.get("memberSystemPrompts") {
            for (k, v) in entries {
                if let Some(prompt) = str_of(Some(v)) {
                    member_system_prompts.insert(String::from_utf16_lossy(k), prompt.to_vec());
                }
            }
        }

        let mut injection_rules = Vec::new();
        if let Some(items) = surface.get("injectionRules").and_then(Value::as_arr) {
            for item in items {
                if !matches!(item, Value::Obj(_)) {
                    continue;
                }
                let Some(kind) = rules::kind_of(item.get("type")) else {
                    continue;
                };
                let position = rules::position_of(item.get("position")).unwrap_or(Position::Append);
                let wrap = is_true(item.get("wrap"));
                let scope = rules::scope_of(item.get("scope"));
                let assistant =
                    kind == rules::Kind::ContextInject && is(item.get("role"), "assistant");
                let depth = if kind == rules::Kind::ContextInject {
                    rules::depth_of(item.get("depth"))
                } else {
                    0.0
                };
                let content = str_of(item.get("content")).unwrap_or_default().to_vec();
                injection_rules.push(SurfaceInjectionRule {
                    kind,
                    position,
                    wrap,
                    scope,
                    assistant,
                    depth,
                    content,
                });
            }
        }

        let model_params = surface
            .get("modelParams")
            .filter(|v| matches!(v, Value::Obj(_)))
            .map(|mp| {
                let nonempty_val = |key: &str| {
                    mp.get(key).filter(|value| {
                        !matches!(value, Value::Null)
                            && !str_of(Some(value)).is_some_and(<[u16]>::is_empty)
                    })
                };
                let model = str_of(mp.get("model"))
                    .map(trim)
                    .filter(|m| !m.is_empty())
                    .map(<[u16]>::to_vec);
                let temperature_explicit = is_true(mp.get("temperatureExplicit"));
                let temperature = nonempty_val("temperature")
                    .map(|v| parse_float(Some(v)))
                    .filter(|n| n.is_finite());
                let max_tokens = nonempty_val("maxTokens")
                    .map(|v| parse_int(Some(v)))
                    .filter(|n| n.is_finite() && *n > 0.0);
                let context_token_limit = nonempty_val("contextTokenLimit")
                    .map(|v| parse_int(Some(v)))
                    .filter(|n| n.is_finite() && *n > 0.0);
                let stream = match mp.get("stream") {
                    Some(Value::Bool(b)) => Some(*b),
                    _ => None,
                };
                SurfaceModelParams {
                    model,
                    temperature_explicit,
                    temperature,
                    max_tokens,
                    context_token_limit,
                    stream,
                }
            });

        let compaction = match surface.get("compaction") {
            v if is(v, "desktop") => SurfaceCompaction::Desktop,
            v if is(v, "disabled") => SurfaceCompaction::Disabled,
            _ => SurfaceCompaction::SkipIfNoWindow,
        };

        let hosted_native_fc = match surface.get("hostedNativeFc") {
            v if is(v, "disabled") => SurfaceHostedFc::Disabled,
            _ => SurfaceHostedFc::Inherit,
        };

        let opt_bool = |key: &str| match surface.get(key) {
            Some(Value::Bool(b)) => Some(*b),
            _ => None,
        };

        Self {
            client,
            system_prompt,
            member_system_prompts,
            injection_rules,
            model_params,
            compaction,
            hosted_native_fc,
            thought_chain_injection: opt_bool("thoughtChainInjection"),
            context_sanitizer: opt_bool("contextSanitizer"),
        }
    }
}

impl Options {
    pub fn parse(options: &Value) -> Self {
        let string = |key: &str| str_of(options.get(key)).map(<[u16]>::to_vec);
        let side = options
            .get("sideChat")
            .filter(|side| is(side.get("contextMode"), "parent-snapshot"));
        let surface = options
            .get("surface")
            .filter(|v| matches!(v, Value::Obj(_)))
            .map(SurfaceSpec::parse);
        Self {
            model: string("model").filter(|model| !model.is_empty()),
            system_append: string("systemPromptAppend"),
            stream: matches!(options.get("stream"), Some(Value::Bool(true))),
            side_chat: side.map(|side| SideChat {
                parent_topic_id: str_of(side.get("parentTopicId"))
                    .filter(|id| !id.is_empty())
                    .map(String::from_utf16_lossy),
            }),
            surface,
        }
    }
}

/// 单聊主场里的受邀访客轮次信息。
pub struct Guest {
    pub agent_id: String,
    pub host_name: JsStr,
    pub config: Value,
    /// 访客头像文件名与修改时间（取不到时间时为 None）。
    pub avatar: Option<(String, Option<f64>)>,
}

/// 只依赖文件的输入，由 [`inputs::load`] 读出。
pub struct Inputs {
    pub request: Request,
    pub settings: Value,
    /// Agent 配置；`stripRegexes` 已按 `regex_rules.json` 取代。
    pub config: Value,
    pub history: Value,
    /// 排在历史之前进请求、不属于这个话题的消息（辅助对话的父话题快照）。
    pub extra: Vec<Value>,
    pub rules_user: Option<Value>,
    pub rules_official: Option<Value>,
    pub songlist: Option<Value>,
    /// 单聊主场里的受邀访客上下文；话题主轮次为 None。
    pub guest: Option<Guest>,
}

impl Inputs {
    fn speaker_config(&self) -> &Value {
        self.guest.as_ref().map_or(&self.config, |g| &g.config)
    }
}

/// 主进程推送的运行态：小、变化少，核心放在内存里。
pub struct Runtime {
    /// 写进系统提示词的数据目录（主进程 `path.join` 的结果）。
    pub user_data_root: JsStr,
    /// 当前曲目，没有播放时为 None。
    pub song: Option<Value>,
    /// 这个 Agent 要追加到系统提示词后的文字（桌宠的情绪与动作说明等），已按当前提示词决定好加哪几段。
    /// 只有夹具测试直接给；运行时给的是下面的 `append_rules`，组装时再定。
    pub system_append: Option<JsStr>,
    /// 主进程推来的追加段落，各带“系统提示词匹配就不加”的条件。
    pub append_rules: Vec<AppendRule>,
    /// 这个话题的 ProjectForge 首页。
    pub project_home: Option<Value>,
    /// 某一时刻（毫秒）本机时间比 UTC 快的分钟数。
    pub utc_offset_minutes: Arc<dyn Fn(f64) -> i32 + Send + Sync>,
}

/// `systemAppend[agentId]` 的一段。
#[derive(Clone)]
pub struct AppendRule {
    pub text: JsStr,
    /// ECMAScript 正则的 `(source, flags)`；没有条件时为 None。
    pub unless: Option<(String, String)>,
}

/// 按需向主进程取的材料：大、易变，或只有 JS 能算。
#[derive(Clone, Default)]
pub struct Materials {
    /// 附件来源 → base64 帧；读不到时为 None。
    pub attachment_frames: Vec<(JsStr, Option<Vec<Value>>)>,
    /// 实时引用 → `{ status, text }`。
    pub live_references: Vec<(JsStr, Value)>,
    /// 文档附件的来源 → `{ text, imageFrames, pdfMeta, error }`（主进程的 `getTextContent`）。
    pub attachment_texts: Vec<(JsStr, Value)>,
    /// 含工作区占位符的整段文本 → 展开后的文本。
    pub workspace: Vec<(JsStr, JsStr)>,
    /// `getLatestCanvasContent` 的答复。
    pub canvas: Option<Value>,
    /// (HTML 原文, 是否保留思维链, Markdown)。
    pub sanitized: Vec<(JsStr, bool, JsStr)>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Need {
    AttachmentFrames {
        source: JsStr,
    },
    /// 文档附件（文本、PDF、docx）在历史里没有正文：请主进程取一次，取到的随后写回历史。
    AttachmentText {
        source: JsStr,
        kind: JsStr,
        name: JsStr,
    },
    /// `attachment` 是合并了 `_fileManagerData` 的附件，原样交给主进程的 `readLiveReference`。
    LiveReference {
        key: JsStr,
        attachment: Value,
    },
    Workspace {
        text: JsStr,
    },
    Canvas,
    Sanitize {
        text: JsStr,
        keep_thought_chains: bool,
    },
}

pub type Needs = Vec<Need>;

#[derive(Debug)]
pub enum Failure {
    /// 这次请求发不出去，原因给用户看。
    Invalid(String),
    /// 还缺这些材料；取到后带着它们再组装一次。
    Missing(Needs),
}

pub struct Built {
    /// 请求体的全部字节。
    pub body: Vec<u8>,
    pub transport: Transport,
    /// 回复的署名。
    pub name: Option<String>,
}

/// `JSON.stringify(value)`
pub fn write_json(out: &mut String, value: &Value) {
    jsx::write_value(out, value);
}

fn invalid<T>(reason: &str) -> Result<T, Failure> {
    Err(Failure::Invalid(reason.into()))
}

/// 组装之前就能判定发不出去的情形（`prepareCoreReply` 开头的几项检查）。
pub fn validate(inputs: &Inputs) -> Result<Transport, Failure> {
    let Inputs {
        request,
        settings,
        config,
        ..
    } = inputs;
    if !matches!(config, Value::Obj(_)) || truthy(config.get("error")) {
        return invalid("无法读取目标话题");
    }
    if inputs
        .history
        .as_arr()
        .is_none_or(|history| history.iter().any(|m| matches!(m, Value::Null)))
    {
        return invalid("无法读取目标话题");
    }
    if !truthy(settings.get("vcpServerUrl")) {
        return invalid("VCP 服务器 URL 未配置");
    }
    let owner = &request.owner_id;
    if owner.is_empty() || owner.contains(['\\', '/', ':']) || owner == "." || owner == ".." {
        return invalid("无效的会话归属");
    }
    body::transport(settings)
}

pub fn build(inputs: &Inputs, runtime: &Runtime, materials: &Materials) -> Result<Built, Failure> {
    let request = &inputs.request;
    let transport = validate(inputs)?;
    let history = inputs.history.as_arr().unwrap_or_default();
    let owner = &request.owner_id;

    let mut needs = Needs::new();
    let (messages, hosted_fc) = window_side(inputs, history, runtime, materials, &mut needs);
    let body = body::finish(messages, hosted_fc, inputs, runtime, materials, &mut needs)?;
    if !needs.is_empty() {
        return Err(Failure::Missing(unique(needs)));
    }
    let active_id = inputs
        .guest
        .as_ref()
        .map_or(owner.as_str(), |guest| guest.agent_id.as_str());
    let name = system::agent_name(inputs.speaker_config(), active_id);
    Ok(Built {
        body: body.into_bytes(),
        transport,
        name: str_of(Some(&name)).map(String::from_utf16_lossy),
    })
}

fn unique(needs: Needs) -> Needs {
    let mut unique = Needs::new();
    for need in needs {
        if !unique.contains(&need) {
            unique.push(need);
        }
    }
    unique
}

/// 进请求的历史：父话题快照（如有）在前，然后是这个话题自己的。
pub fn readable(inputs: &Inputs) -> Vec<Value> {
    inputs.extra.iter().cloned().chain(own(inputs)).collect()
}

/// 这次回复能读到的话题历史：没有思考占位，也没有将被换掉的消息（`readableHistory`）。
pub fn own(inputs: &Inputs) -> Vec<Value> {
    let replaced = |message: &Value| {
        str_of(message.get("id"))
            .is_some_and(|id| inputs.request.replaces.iter().any(|gone| eq(id, gone)))
    };
    let history = inputs.history.as_arr().unwrap_or_default();
    history
        .iter()
        .filter(|message| !truthy(message.get("isThinking")) && !replaced(message))
        .cloned()
        .collect()
}

/// 这次回复的临时提示：续写用固定句；自动回复用 `prompt` 或默认邀请语；否则用 `prompt`。
pub fn temporary_prompt(request: &Request) -> Option<JsStr> {
    let prompt = request
        .prompt
        .as_deref()
        .filter(|prompt| !prompt.is_empty());
    let temporary = if request.continuation {
        Some(CONTINUE_PROMPT)
    } else if request.automatic {
        Some(prompt.unwrap_or(DEFAULT_INVITE))
    } else {
        prompt
    };
    temporary.map(u)
}

/// 请求体的前半段，规则同 `chatContextPipeline.js` 的 `assembleRequestMessages`。
fn window_side(
    inputs: &Inputs,
    history: &[Value],
    runtime: &Runtime,
    materials: &Materials,
    needs: &mut Needs,
) -> (Vec<Message>, Option<JsStr>) {
    let _ = history;
    let request = &inputs.request;
    // 续写与自动回复时不认“当前用户消息”。
    let answers = request
        .answers
        .as_deref()
        .filter(|id| !id.is_empty() && !request.automatic && !request.continuation);
    let temporary = temporary_prompt(request);
    let assembly = Assembly {
        readable: readable(inputs),
        current: answers,
        temporary,
        frames: true,
    };
    assemble(inputs, &assembly, runtime, materials, needs)
}

/// 一次窗口侧组装的取舍：正式请求与发送前的预算核对用同一条管线，只是历史、当前消息与附件帧不同。
pub struct Assembly<'a> {
    pub readable: Vec<Value>,
    /// 当前用户消息的标识（`currentUserMessageId`）。
    pub current: Option<&'a str>,
    pub temporary: Option<JsStr>,
    /// 是否内联附件帧；预算核对只估文字。
    pub frames: bool,
}

/// `chatContextPipeline.js` 的 `assembleRequestMessages`。
pub fn assemble(
    inputs: &Inputs,
    assembly: &Assembly,
    runtime: &Runtime,
    materials: &Materials,
    needs: &mut Needs,
) -> (Vec<Message>, Option<JsStr>) {
    let Inputs {
        request, config, ..
    } = inputs;
    let (readable, answers) = (&assembly.readable, assembly.current);
    let temporary = assembly.temporary.clone().filter(|prompt| !blank(prompt));

    let surface = request.options.surface.as_ref();
    let (rules, hosted_fc) = match surface {
        Some(surface) => {
            let surface_rules = rules::from_surface(&surface.injection_rules, false);
            let fc = match surface.hosted_native_fc {
                SurfaceHostedFc::Inherit => rules::hosted_fc_from_desktop(
                    inputs.rules_user.as_ref(),
                    config.get("conversationOverrides"),
                    false,
                ),
                SurfaceHostedFc::Disabled => None,
            };
            (surface_rules, fc)
        }
        None => {
            let desktop_rules = rules::resolve(
                rules::combine(inputs.rules_official.as_ref(), inputs.rules_user.as_ref()),
                config.get("conversationOverrides"),
            );
            let fc = rules::hosted_fc(&desktop_rules);
            (desktop_rules, fc)
        }
    };
    let strip_rules = config
        .get("stripRegexes")
        .and_then(Value::as_arr)
        .unwrap_or_default();
    let depths = turns::depths(readable);

    let retained = select::window(select::effective(readable), config);
    let mut outbound: Vec<Value> = retained
        .into_iter()
        .flat_map(select::expand_hosted)
        .collect();
    let prompt_at = temporary.map(|prompt| {
        outbound.push(obj(vec![
            ("role", text("user")),
            ("content", Value::Str(prompt)),
        ]));
        outbound.len() - 1
    });

    let mut messages = Vec::with_capacity(outbound.len() + 1);
    for (index, message) in outbound.iter().enumerate() {
        let (id, role) = (message.get("id"), message.get("role"));
        // `message.id === currentUserMessageId`：两边都没有时也算相等。
        let current = match (answers, id) {
            (None, None) => true,
            (Some(answers), Some(Value::Str(id))) => eq(id, answers),
            _ => false,
        };
        let checkpoint = select::is_checkpoint(message);

        let mut parts = if checkpoint {
            // 快照原文不经过任何处理。
            content::parts_of(Some(&Value::Str(text_of(message.get("content")))))
        } else {
            content::default_parts(message, assembly.frames, materials, needs)
        };
        if !checkpoint {
            content::update_first_text(&mut parts, |body| {
                match turns::depth_of(&depths, id).filter(|_| !current) {
                    Some(depth) => turns::apply_rules(body, strip_rules, role, depth),
                    None => body,
                }
            });
            let answered =
                is(role, "user") && (Some(index) == prompt_at || (answers.is_some() && current));
            if answered && !rules.is_empty() {
                content::update_first_text(&mut parts, |body| rules::user_suffix(&body, &rules));
            }
            let mentions_canvas = |part: &Value| {
                is(part.get("type"), "text")
                    && str_of(part.get("text")).is_some_and(|body| has(body, CANVAS_PLACEHOLDER))
            };
            if surface.is_none() && current && parts.iter().any(mentions_canvas) {
                let replacement = canvas_text(materials, needs);
                content::update_first_text(&mut parts, |body| {
                    replace_literal_all(&body, &u(CANVAS_PLACEHOLDER), &replacement)
                });
            }
        }
        let tool_calls = message.get("tool_calls").filter(|calls| calls.truthy());
        let empty = parts.iter().all(|part| {
            is(part.get("type"), "text")
                && matches!(part.get("text"), None | Some(Value::Null))
                    | str_of(part.get("text")).is_some_and(blank)
        });
        let silent_call =
            is(role, "assistant") && tool_calls.is_some_and(Value::length_truthy) && empty;

        messages.push(Message {
            role: role.cloned(),
            content: if silent_call {
                Value::Null
            } else {
                body::flatten(parts)
            },
            name: message.get("name").filter(|name| name.truthy()).cloned(),
            tool_calls: tool_calls.cloned(),
            tool_call_id: message
                .get("tool_call_id")
                .filter(|id| id.truthy())
                .cloned(),
            checkpoint,
            meta: meta_of(message),
        });
    }

    let mut prompt = match surface {
        Some(surface) => match &surface.system_prompt {
            Some(custom) => trim(custom).to_vec(),
            None => system::pure_prompt(inputs.speaker_config(), &request.owner_id),
        },
        None => match &inputs.guest {
            Some(guest) => system::base_prompt_for(
                &guest.config,
                &guest.agent_id,
                &request.owner_id,
                &request.topic_id,
                runtime,
                Some((config, &guest.host_name)),
            ),
            None => system::base_prompt(config, &request.owner_id, &request.topic_id, runtime),
        },
    };
    // 提交方给的追加文字是提示词的最后一段：去掉两端空白接上，后面的后缀规则与工作区展开对它同样生效。
    if let Some(append) = request
        .options
        .system_append
        .as_deref()
        .map(trim)
        .filter(|append| !append.is_empty())
    {
        if !prompt.is_empty() {
            prompt.extend([10, 10]);
        }
        prompt.extend_from_slice(append);
    }
    if !rules.is_empty() {
        prompt = rules::system_suffix(&prompt, &rules);
    }
    if surface.is_none() && has(&prompt, WORKSPACE_HINT) {
        // 先加规则再展开，规则里的占位符同样生效。展开要用主进程的工作区索引。
        match materials
            .workspace
            .iter()
            .find(|(source, _)| *source == prompt)
        {
            Some((_, expanded)) => prompt = expanded.clone(),
            None => needs.push(Need::Workspace {
                text: prompt.clone(),
            }),
        }
    }
    if !blank(&prompt) {
        messages.insert(0, Message::plain("system", prompt));
    }

    if !rules.is_empty() {
        // 按深度注入只数对话消息；系统消息排在最前。
        let (system, mut rest): (Vec<Message>, Vec<Message>) = messages
            .into_iter()
            .partition(|m| is(m.role.as_ref(), "system"));
        for (depth, assistant, body) in rules::context_injections(&rules) {
            let at = (rest.len() as f64 - depth).max(0.0) as usize;
            rest.insert(
                at,
                Message::plain(if assistant { "assistant" } else { "user" }, body),
            );
        }
        messages = system.into_iter().chain(rest).collect();
    }
    (messages, hosted_fc)
}

/// 历史里带 id 和数字时间戳的消息才有时间绑定（`attachTimestampMetadata`）。
fn meta_of(message: &Value) -> Option<Meta> {
    let id = message.get("id").filter(|id| id.truthy())?;
    let timestamp = message
        .get("timestamp")
        .and_then(Value::as_num)
        .filter(|n| n.is_finite())?;
    let metadata = message.get("_metadata");
    let plugin_intent = is(message.get("role"), "assistant")
        && is_true(metadata.and_then(|m| m.get("isPluginIntent")));
    let speaker = str_of(metadata.and_then(|m| m.get("speaker_name"))).filter(|name| !blank(name));
    Some(Meta {
        id: id.clone(),
        role: message.get("role").cloned(),
        timestamp,
        plugin_intent,
        speaker: speaker.filter(|_| plugin_intent).map(<[u16]>::to_vec),
    })
}

/// 当前用户消息里的 Canvas 占位符换成的内容。
fn canvas_text(materials: &Materials, needs: &mut Needs) -> JsStr {
    let Some(canvas) = &materials.canvas else {
        needs.push(Need::Canvas);
        return Vec::new();
    };
    if !canvas.truthy() || truthy(canvas.get("error")) {
        return u("\n[Canvas content could not be loaded]\n");
    }
    let field = |key: &str, fallback: &str| {
        canvas
            .get(key)
            .filter(|v| v.truthy())
            .map_or_else(|| u(fallback), |v| string_of(Some(v)))
    };
    [
        &u("\n[Canvas Content]\n")[..],
        &field("content", ""),
        &u("\n[Canvas Path]\n"),
        &field("path", "No file path"),
        &u("\n[Canvas Errors]\n"),
        &field("errors", "No errors"),
        &u("\n"),
    ]
    .concat()
}
