//! 话题所有者与组装之间的一层：读文件、核对上下文预算、组装，告诉所有者下一步做什么。
//!
//! 一次回复可能走几步：缺材料时向主进程要（`materials` 帧），上下文放不下时请窗口先压缩
//! （`prepare` 帧，`kind: "compact"`），都齐了才发出。每一步都从文件重读，所以其间历史、配置的改动都算数。
//! 预算核对的规则同 `contextCompactionService.js` 的 `preflightContextSend`。

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use parking_lot::Mutex;
use serde_json::value::RawValue;

use super::estimate::{assembled_tokens, estimate, measure_history, message_tokens};
use super::jsx::{is, is_true, number_of, number_text, obj, str_of, text, write_value};
use super::{
    assemble, build, group, inputs, select, temporary_prompt, validate, AppendRule, Assembly,
    Failure, Inputs, Materials, Need, Needs, Request, Runtime, SurfaceCompaction,
};
use crate::core::reply::js::{parse, u, write_str, JsStr, Value};
use crate::core::topic::Author;
use crate::core::upstream::Transport;

/// 所有者交来的一次回复。
#[derive(Clone)]
pub struct Plan {
    pub request: Request,
    /// 接续之前先压缩上下文（在工具返回处因预算中止的任务）。
    pub compress: bool,
    /// 群聊成员或单聊受邀访客的标识。
    pub speaker: Option<String>,
    /// `speaker` 为单聊主场受邀访客时为 true；群聊成员为 false。
    pub guest: bool,
    pub instruction: Option<String>,
}

/// 可以发出的请求。
pub struct Ready {
    pub body: Box<RawValue>,
    pub transport: Transport,
    pub name: Option<String>,
    /// 群聊不估算。
    pub prefix_estimate: Option<u64>,
    /// `(base, limit)`
    pub budget: Option<(f64, f64)>,
    /// 群聊：这条回复是谁说的。
    pub author: Option<Author>,
}

pub enum Step {
    Send(Ready),
    /// 向主进程要这些材料，拿到后再来。
    Materials(Needs),
    /// 请窗口把历史压缩到这条消息为止（None 为全部），做完再来。
    Compact {
        through: Option<String>,
    },
    /// 发不出去，原因给用户看。
    Fail(String),
}

/// 一条回复在发出前的进度，只在内存里：重启后没发出的请求从头再来。
pub struct Pending {
    /// 所属的回复；所有者换了回复后旧的进度作废。
    pub id: String,
    pub plan: Plan,
    pub materials: Materials,
    /// 正在等主进程答复的材料。
    pub asked: Needs,
    /// 这一次问的凭据，每问一次换一个；答复须带回它，迟到或重复的答复对不上，不会被按下标填进别的需求。
    pub ask: String,
    /// 已经要到过的材料：答复之后还缺同样的，说明答复用不上，不再反复要。
    answered: Needs,
    /// 正在等窗口压缩。
    pub compacting: bool,
    /// 这条回复已经压缩过一次。
    pub compacted: bool,
    /// `SurfaceCompaction::SkipIfNoWindow` 降级：主窗不可用，本轮跳过压缩直接发请求。
    pub skip_compaction: bool,
}

impl Pending {
    pub fn new(plan: Plan) -> Self {
        let id = plan.request.id.clone();
        Self {
            id,
            plan,
            materials: Materials::default(),
            asked: Needs::new(),
            ask: String::new(),
            answered: Needs::new(),
            compacting: false,
            compacted: false,
            skip_compaction: false,
        }
    }

    /// 压缩做完：历史变了，先前取的材料未必还对得上。
    pub fn compacted(&mut self) {
        (self.compacting, self.compacted) = (false, true);
        (self.materials, self.answered) = (Materials::default(), Needs::new());
    }

    /// 主窗不可用时降级跳过压缩，保留已取材料继续组装。
    pub fn skip_compaction(&mut self) {
        self.compacting = false;
        self.skip_compaction = true;
    }

    /// 主进程的答复，与 `asked` 按下标一一对应。
    pub fn answer(&mut self, answers: &[Value]) -> Result<(), String> {
        let asked = std::mem::take(&mut self.asked);
        if asked.len() != answers.len() {
            return Err("主进程给出的材料与请求不对应".into());
        }
        for (need, answer) in asked.into_iter().zip(answers) {
            fill(&mut self.materials, need.clone(), answer);
            self.answered.push(need);
        }
        Ok(())
    }
}

fn fill(materials: &mut Materials, need: Need, answer: &Value) {
    let text_or = |key: &str, fallback: &JsStr| {
        str_of(answer.get(key)).map_or_else(|| fallback.clone(), <[u16]>::to_vec)
    };
    match need {
        // 读不到的附件为 null：跳过它，同今天窗口一侧。
        Need::AttachmentFrames { source } => {
            let frames = answer
                .get("frames")
                .and_then(Value::as_arr)
                .map(<[Value]>::to_vec);
            materials.attachment_frames.push((source, frames));
        }
        Need::AttachmentText { source, .. } => {
            materials.attachment_texts.push((source, answer.clone()))
        }
        Need::LiveReference { key, .. } => {
            let missing = obj(vec![
                ("status", text("missing")),
                ("text", Value::Null),
                ("resolvedPath", Value::Null),
            ]);
            materials
                .live_references
                .push((key, answer.get("snapshot").cloned().unwrap_or(missing)));
        }
        Need::Workspace { text } => {
            let expanded = text_or("expanded", &text);
            materials.workspace.push((text, expanded));
        }
        Need::Canvas => {
            let closed = obj(vec![("error", text("Canvas window is not open."))]);
            materials.canvas = Some(answer.get("canvas").cloned().unwrap_or(closed));
        }
        Need::Sanitize {
            text,
            keep_thought_chains,
        } => {
            let markdown = text_or("markdown", &text);
            materials
                .sanitized
                .push((text, keep_thought_chains, markdown));
        }
    }
}

/// `materials` 帧里的 `needs`（约定见 `docs/VChat-Core-Context.md` §4.1）。
pub fn needs_json(needs: &[Need]) -> String {
    let mut out = String::from("[");
    for (index, need) in needs.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        let field = |out: &mut String, key: &str, value: &[u16]| {
            out.push_str(&format!(",\"{key}\":"));
            write_str(out, value);
        };
        match need {
            Need::AttachmentFrames { source } => {
                out.push_str("{\"kind\":\"attachmentFrames\"");
                field(&mut out, "source", source);
            }
            Need::AttachmentText { source, kind, name } => {
                out.push_str("{\"kind\":\"attachmentText\"");
                field(&mut out, "source", source);
                field(&mut out, "type", kind);
                field(&mut out, "name", name);
            }
            Need::LiveReference { key, attachment } => {
                out.push_str("{\"kind\":\"liveReference\"");
                field(&mut out, "key", key);
                out.push_str(",\"attachment\":");
                write_value(&mut out, attachment);
            }
            Need::Workspace { text } => {
                out.push_str("{\"kind\":\"workspace\"");
                field(&mut out, "text", text);
            }
            Need::Canvas => out.push_str("{\"kind\":\"canvas\""),
            Need::Sanitize {
                text,
                keep_thought_chains,
            } => {
                out.push_str("{\"kind\":\"sanitize\"");
                field(&mut out, "text", text);
                out.push_str(&format!(",\"keepThoughtChains\":{keep_thought_chains}"));
            }
        }
        out.push('}');
    }
    out + "]"
}

// ---- 主进程推送的运行态 ----

/// `POST /v1/chat/runtime` 的整份内容，只放在内存里；主进程每次整份重发。
#[derive(Default)]
struct Pushed {
    state: Option<Value>,
    /// `[起始毫秒, 比 UTC 快的分钟数]`，按时间升序。
    offsets: Arc<Vec<(f64, f64)>>,
}

/// 组装要用而不在话题记录里的东西：数据目录与运行态。
pub struct Wire {
    app_data: PathBuf,
    user_data: PathBuf,
    pushed: Mutex<Pushed>,
}

impl Wire {
    pub fn new(app_data: PathBuf, user_data: PathBuf) -> Self {
        Self {
            app_data,
            user_data,
            pushed: Mutex::default(),
        }
    }

    /// 数据目录的写法：主进程推来的那一种（它写进历史的路径都以此开头），还没推过时用核心自己的。
    pub fn user_data_root(&self) -> String {
        let pushed = self.pushed.lock();
        str_of(
            pushed
                .state
                .as_ref()
                .and_then(|state| state.get("userDataRoot")),
        )
        .map_or_else(|| plain_path(&self.user_data), String::from_utf16_lossy)
    }

    /// 整份替换。不是对象的不收。
    pub fn push(&self, state: Value) -> Result<(), String> {
        if !matches!(state, Value::Obj(_)) {
            return Err("运行态须为 JSON 对象".into());
        }
        let pair = |item: &Value| {
            Some((
                item.as_arr()?.first()?.as_num()?,
                item.as_arr()?.get(1)?.as_num()?,
            ))
        };
        let offsets = state
            .get("utcOffsets")
            .and_then(Value::as_arr)
            .unwrap_or_default()
            .iter()
            .filter_map(pair)
            .collect();
        *self.pushed.lock() = Pushed {
            state: Some(state),
            offsets: Arc::new(offsets),
        };
        Ok(())
    }

    fn runtime(&self, request: &Request, guest: bool) -> Runtime {
        let pushed = self.pushed.lock();
        let state = pushed.state.as_ref();
        let keyed = |field: &str, key: &str| match state.and_then(|state| state.get(field)) {
            Some(Value::Obj(entries)) => entries
                .iter()
                .find(|(k, _)| crate::core::reply::js::eq(k, key))
                .map(|(_, v)| v.clone()),
            _ => None,
        };
        let rule = |item: &Value| {
            let unless = item
                .get("unless")
                .filter(|unless| unless.truthy())
                .and_then(|unless| {
                    let part = |key: &str| str_of(unless.get(key)).map(String::from_utf16_lossy);
                    Some((part("source")?, part("flags").unwrap_or_default()))
                });
            Some(AppendRule {
                text: str_of(item.get("text"))?.to_vec(),
                unless,
            })
        };
        let append = (!guest)
            .then(|| keyed("systemAppend", &request.owner_id))
            .flatten();
        let offsets = pushed.offsets.clone();
        Runtime {
            // 主进程还没推过（没有任何窗口与主进程连着）时用核心自己的数据目录：两边是同一个位置。
            user_data_root: str_of(state.and_then(|state| state.get("userDataRoot")))
                .map_or_else(|| u(&plain_path(&self.user_data)), <[u16]>::to_vec),
            song: state
                .and_then(|state| state.get("music"))
                .and_then(|music| music.get("song"))
                .filter(|song| song.truthy())
                .cloned(),
            // 追加段落按下面的规则在组装时定；提交方给的追加文字是提示词的一段，不在这里。
            system_append: None,
            append_rules: append
                .as_ref()
                .and_then(Value::as_arr)
                .unwrap_or_default()
                .iter()
                .filter_map(rule)
                .collect(),
            project_home: keyed("projectHome", &request.topic_id),
            utc_offset_minutes: Arc::new(move |time| offset_at(&offsets, time)),
        }
    }

    /// 走一步。读文件与组装都是同步的，调用方放在阻塞线程上。
    pub fn step(&self, pending: &Pending) -> Step {
        let plan = &pending.plan;
        if let Some(speaker) = plan.speaker.as_ref().filter(|_| !plan.guest) {
            return self.group_step(pending, speaker);
        }
        let mut inputs = match inputs::load(&self.app_data, plan.request.clone()) {
            Ok(inputs) => inputs,
            Err(failure) => return fail(failure),
        };
        if let Err(failure) = validate(&inputs) {
            return fail(failure);
        }
        if let Some(speaker) = &plan.speaker {
            if let Err(error) = inputs::use_guest(&self.app_data, &mut inputs, speaker) {
                return fail(error);
            }
        }
        let runtime = self.runtime(&plan.request, plan.guest);
        let skip_compaction = pending.skip_compaction
            || plan
                .request
                .options
                .surface
                .as_ref()
                .is_some_and(|surface| surface.compaction == SurfaceCompaction::Disabled);
        let preflight_tokens = if skip_compaction {
            None
        } else {
            match fit(&inputs, &runtime, pending) {
                Ok(Fit::Fits(tokens)) => tokens,
                Ok(Fit::Missing(needs)) => return self.ask(pending, needs),
                Ok(Fit::Compact { through }) => return Step::Compact { through },
                Err(reason) => return Step::Fail(reason),
            }
        };
        match build(&inputs, &runtime, &pending.materials) {
            Ok(built) => {
                let estimate = (!plan.guest).then(|| estimate(&inputs));
                let body = String::from_utf8(built.body)
                    .ok()
                    .and_then(|body| RawValue::from_string(body).ok());
                let Some(body) = body else {
                    return Step::Fail("请求体序列化失败".into());
                };
                let budget = if skip_compaction {
                    None
                } else {
                    estimate
                        .as_ref()
                        .and_then(|e| e.budget.as_ref())
                        .map(|budget| {
                            relay_budget(
                                preflight_tokens.unwrap_or(budget.base),
                                budget.limit,
                                pending.compacted,
                            )
                        })
                };
                Step::Send(Ready {
                    body,
                    transport: built.transport,
                    name: built.name,
                    prefix_estimate: estimate.as_ref().map(|e| e.prefix_estimate),
                    budget,
                    author: inputs
                        .guest
                        .as_ref()
                        .map(|guest| self.guest_author(&inputs, &guest.agent_id)),
                })
            }
            Err(Failure::Missing(needs)) => self.ask(pending, needs),
            Err(failure) => fail(failure),
        }
    }

    fn guest_author(&self, inputs: &Inputs, speaker: &str) -> Author {
        let agents_root = {
            let pushed = self.pushed.lock();
            str_of(
                pushed
                    .state
                    .as_ref()
                    .and_then(|state| state.get("agentsRoot")),
            )
            .map_or_else(
                || u(&plain_path(&self.app_data.join("Agents"))),
                <[u16]>::to_vec,
            )
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |since| since.as_millis() as f64);
        let avatar_url = inputs
            .guest
            .as_ref()
            .and_then(|guest| guest.avatar.as_ref())
            .and_then(|(file, modified)| {
                let path = group::join(&agents_root, &[speaker, file]);
                Some(format!(
                    "{}?v={}",
                    group::file_url(&path)?,
                    modified.unwrap_or(now).round()
                ))
            });
        let model = str_of(inputs.speaker_config().get("model"))
            .map(crate::core::reply::js::trim)
            .filter(|model| !model.is_empty())
            .map(String::from_utf16_lossy)
            .unwrap_or_else(|| "gemini-pro".to_owned());
        Author {
            agent_id: speaker.to_owned(),
            avatar_url,
            avatar_color: str_of(inputs.speaker_config().get("avatarCalculatedColor"))
                .map(String::from_utf16_lossy),
            model: Some(model),
            model_source: Some("agent".to_owned()),
        }
    }

    /// 群成员的一步：读群配置、成员配置、历史与设置，组装这位成员的请求。
    fn group_step(&self, pending: &Pending, speaker: &str) -> Step {
        let request = &pending.plan.request;
        let turn = group::Turn {
            group_id: request.owner_id.clone(),
            topic_id: request.topic_id.clone(),
            speaker: speaker.to_owned(),
            id: request.id.clone(),
            answers: request.answers.clone(),
            prompt: request.prompt.clone(),
            instruction: pending.plan.instruction.clone(),
            surface: request.options.surface.clone(),
        };
        let loaded = match group::load(&self.app_data, turn) {
            Ok(loaded) => loaded,
            Err(failure) => return fail(failure),
        };
        // 主进程还没推过时用核心自己的目录：两边是同一个位置。
        let pushed_root = |key: &str, own: &Path| {
            let pushed = self.pushed.lock();
            str_of(pushed.state.as_ref().and_then(|state| state.get(key)))
                .map_or_else(|| u(&plain_path(own)), <[u16]>::to_vec)
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0.0, |since| since.as_millis() as f64);
        let scene = group::Scene {
            user_data_root: pushed_root("userDataRoot", &self.user_data),
            agents_root: pushed_root("agentsRoot", &self.app_data.join("Agents")),
            now,
            media: &group::read_media,
        };
        match group::build(&loaded, &scene, &pending.materials) {
            Ok(built) => {
                let body = String::from_utf8(built.body)
                    .ok()
                    .and_then(|body| RawValue::from_string(body).ok());
                let Some(body) = body else {
                    return Step::Fail("请求体序列化失败".into());
                };
                Step::Send(Ready {
                    body,
                    transport: built.transport,
                    name: built.name,
                    prefix_estimate: None,
                    budget: None,
                    author: Some(built.author),
                })
            }
            Err(Failure::Missing(needs)) => self.ask(pending, needs),
            Err(failure) => fail(failure),
        }
    }

    fn ask(&self, pending: &Pending, needs: Needs) -> Step {
        // 答复过的材料还缺：答复对不上，再要也一样。
        if needs.iter().all(|need| pending.answered.contains(need)) {
            return Step::Fail("主进程给出的材料无法用于组装请求".into());
        }
        Step::Materials(needs)
    }
}

fn fail(failure: Failure) -> Step {
    match failure {
        Failure::Invalid(reason) => Step::Fail(reason),
        Failure::Missing(_) => Step::Fail("请求组装失败".into()),
    }
}

/// Windows 上规范化后的路径带 `\\?\` 前缀，主进程的写法没有。
fn plain_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_owned()
}

/// 某一时刻的偏移：起始不晚于它的最后一项；早于第一项的用第一项，表为空时按 UTC。
fn offset_at(table: &[(f64, f64)], time: f64) -> i32 {
    let at = table.partition_point(|(from, _)| *from <= time);
    table
        .get(at.saturating_sub(1))
        .map_or(0, |(_, minutes)| *minutes as i32)
}

// ---- 上下文预算 ----

const COMPACT_RATIO: f64 = 0.85;

fn relay_budget(base: f64, limit: f64, compacted: bool) -> (f64, f64) {
    // 没有可压缩的历史，或刚压缩过：不能在入场时就再次预约同一条软线。
    let soft = limit * COMPACT_RATIO;
    (
        base,
        if !compacted && base < soft {
            soft
        } else {
            limit
        },
    )
}

enum Fit {
    Fits(Option<f64>),
    Missing(Needs),
    Compact { through: Option<String> },
}

/// `fitContext`：核心要求压缩，或估算接近上限时先压缩；压缩后仍放不下就失败。
fn fit(inputs: &Inputs, runtime: &Runtime, pending: &Pending) -> Result<Fit, String> {
    if !is_true(inputs.settings.get("enableContextCompaction")) {
        return Ok(Fit::Fits(None));
    }
    let readable = super::own(inputs);
    let (stored, earlier) = split(&readable);
    if !pending.compacted && earlier.is_empty() {
        return Ok(Fit::Fits(None));
    }
    // 要回应的用户消息已在历史里：它留在快照之后原样发出，不并入摘要。
    let through = stored
        .then(|| {
            earlier
                .last()
                .and_then(|last| str_of(last.get("id")))
                .map(String::from_utf16_lossy)
        })
        .flatten();
    if !pending.compacted && pending.plan.compress {
        return Ok(Fit::Compact { through });
    }
    Ok(
        match preflight(
            inputs,
            runtime,
            &pending.materials,
            &readable,
            pending.compacted,
        )? {
            Preflight::Fits(tokens) => Fit::Fits(tokens),
            Preflight::Missing(needs) => Fit::Missing(needs),
            Preflight::Compact => Fit::Compact { through },
        },
    )
}

/// 最后一条是已入场的用户消息（不是快照）时，它是“这一轮的提问”，其余是“此前的历史”。
fn split(readable: &[Value]) -> (bool, &[Value]) {
    let stored = readable
        .last()
        .is_some_and(|last| is(last.get("role"), "user") && !select::is_checkpoint(last));
    (
        stored,
        if stored {
            &readable[..readable.len() - 1]
        } else {
            readable
        },
    )
}

enum Preflight {
    Fits(Option<f64>),
    Missing(Needs),
    Compact,
}

/// `preflightContextSend`：估的是组装出来的文字（不含附件帧）；服务端另加的部分只能从上游报回的用量得知，
/// 所以两个数取大的。
fn preflight(
    inputs: &Inputs,
    runtime: &Runtime,
    materials: &Materials,
    readable: &[Value],
    after: bool,
) -> Result<Preflight, String> {
    let config = &inputs.config;
    let limit = number_of(config.get("contextTokenLimit"));
    if !(limit.is_finite() && limit > 0.0) {
        return Ok(Preflight::Fits(None));
    }
    let (stored, earlier) = split(readable);
    let pending = if stored {
        readable[readable.len() - 1].clone()
    } else {
        // 没有入场的提问：这一轮发的是临时提示。
        let prompt = temporary_prompt(&inputs.request).unwrap_or_default();
        obj(vec![
            ("id", text(&format!("{}_prompt", inputs.request.id))),
            ("role", text("user")),
            ("content", Value::Str(prompt)),
        ])
    };
    let current = str_of(pending.get("id")).map(String::from_utf16_lossy);
    let mut needs = Needs::new();
    let tokens_of = |history: Vec<Value>, needs: &mut Needs| {
        let assembly = Assembly {
            readable: history,
            current: current.as_deref(),
            temporary: None,
            frames: false,
        };
        let (messages, _) = assemble(inputs, &assembly, runtime, materials, needs);
        messages.iter().map(assembled_tokens).sum::<u64>() as f64
    };
    // 父话题快照（辅助对话）也进请求，算在估算里；它不属于这个话题，压缩动不了它。
    let extra = inputs.extra.len();
    let all: Vec<Value> = inputs
        .extra
        .iter()
        .chain(earlier)
        .cloned()
        .chain([pending.clone()])
        .collect();
    let estimated = tokens_of(all.clone(), &mut needs);
    // 设了条数窗口时只发一部分历史，按整个话题锚定的用量不适用。
    let measured = (!select::windowed(config))
        .then(|| measure_history(&all, config))
        .filter(|measured| measured.anchored);
    let tokens = estimated.max(measured.as_ref().map_or(0.0, |measured| measured.total));
    if needs.is_empty() && tokens < limit * COMPACT_RATIO {
        return Ok(Preflight::Fits(Some(tokens)));
    }
    let retained = select::window(select::effective(&all), config);
    let own = all[extra..all.len() - 1].as_ptr_range();
    let can_compact = !after
        && retained.iter().any(|message| {
            own.contains(&std::ptr::from_ref(*message)) && !select::is_checkpoint(message)
        });
    let minimum = can_compact.then(|| {
        // 这一轮自己都放不下时，不必白花一次压缩请求。
        let alone = tokens_of(vec![pending.clone()], &mut needs);
        alone.max(measured.as_ref().map_or(0.0, |measured| {
            measured.fixed + message_tokens(&pending) as f64
        }))
    });
    if !needs.is_empty() {
        return Ok(Preflight::Missing(super::unique(needs)));
    }
    let (limit_text, hint) = (number_text(limit), "请缩短内容、移除附件或调整上限。");
    if let Some(minimum) = minimum {
        if minimum <= limit {
            return Ok(Preflight::Compact);
        }
        return Err(format!(
            "本轮内容（含展开附件）与提示词估算 {} token，超过上限 {limit_text}；{hint}",
            number_text(minimum)
        ));
    }
    if tokens > limit {
        let subject = if after {
            "压缩后的请求"
        } else {
            "当前请求（含展开附件）"
        };
        return Err(format!(
            "{subject}估算 {} token，超过上限 {limit_text}；{hint}",
            number_text(tokens)
        ));
    }
    Ok(Preflight::Fits(Some(tokens)))
}

/// `POST /v1/chat/materials` 与 `/v1/chat/runtime` 的请求体按 JS 的语义解析（字符串可能含半个代理对）。
pub fn parse_json(body: &str) -> Result<Value, String> {
    parse(&u(body)).map_err(|_| "请求体不是合法的 JSON".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_offset_is_the_last_entry_that_started() {
        let table = [(0.0, 480.0), (1000.0, 540.0), (2000.0, 480.0)];
        assert_eq!(
            [
                offset_at(&table, -5.0),
                offset_at(&table, 0.0),
                offset_at(&table, 999.0)
            ],
            [480, 480, 480]
        );
        assert_eq!(
            [
                offset_at(&table, 1000.0),
                offset_at(&table, 1999.0),
                offset_at(&table, 9e15)
            ],
            [540, 540, 480]
        );
        assert_eq!(offset_at(&[], 5.0), 0);
    }

    #[test]
    fn needs_are_written_as_the_host_expects() {
        let needs = vec![
            Need::AttachmentFrames {
                source: u("file:///a.png"),
            },
            Need::LiveReference {
                key: u("D:\\书.md"),
                attachment: obj(vec![("name", text("书.md"))]),
            },
            Need::Workspace {
                text: u("{{VCPChatWorkSpace}}"),
            },
            Need::Canvas,
            Need::Sanitize {
                text: u("<b>x</b>"),
                keep_thought_chains: false,
            },
        ];
        let json: serde_json::Value = serde_json::from_str(&needs_json(&needs)).unwrap();
        assert_eq!(
            json,
            serde_json::json!([
                { "kind": "attachmentFrames", "source": "file:///a.png" },
                { "kind": "liveReference", "key": "D:\\书.md", "attachment": { "name": "书.md" } },
                { "kind": "workspace", "text": "{{VCPChatWorkSpace}}" },
                { "kind": "canvas" },
                { "kind": "sanitize", "text": "<b>x</b>", "keepThoughtChains": false },
            ])
        );
    }

    #[test]
    fn answers_fill_materials_by_position() {
        let plan = Plan {
            request: Request {
                owner_id: "a".into(),
                topic_id: "t".into(),
                id: "r".into(),
                answers: None,
                automatic: false,
                continuation: false,
                prompt: None,
                replaces: vec![],
                options: Default::default(),
            },
            compress: false,
            speaker: None,
            guest: false,
            instruction: None,
        };
        let mut pending = Pending::new(plan);
        pending.asked = vec![
            Need::AttachmentFrames { source: u("s") },
            Need::Workspace { text: u("w") },
            Need::Canvas,
        ];
        let answers =
            parse_json(r#"[{"frames":null},{"expanded":"树"},{"canvas":{"content":"c"}}]"#)
                .unwrap();
        pending.answer(answers.as_arr().unwrap()).unwrap();
        assert_eq!(pending.materials.attachment_frames, vec![(u("s"), None)]);
        assert_eq!(pending.materials.workspace, vec![(u("w"), u("树"))]);
        assert!(pending.materials.canvas.is_some() && pending.asked.is_empty());
        pending.asked = vec![Need::Canvas];
        assert!(pending.answer(&[]).is_err());
    }
}

#[test]
fn relay_soft_threshold_only_on_fresh_crossing() {
    assert_eq!(
        relay_budget(236753.0, 300000.0, false),
        (236753.0, 255000.0)
    );
    for (base, after) in [(254999.0, true), (255000.0, false), (275000.0, true)] {
        assert_eq!(relay_budget(base, 300000.0, after), (base, 300000.0));
    }
}
