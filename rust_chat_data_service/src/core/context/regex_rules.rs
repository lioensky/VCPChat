//! 用户手写的正则规则，语义照 JS 的 `new RegExp` 加 `String.prototype.replace`。
//! 规则是 ECMAScript 语法（后行断言、反向引用），`regex` 库做不到，所以用 `regress`。
//! 一律按 UTF-16 码元处理，孤立代理项原样通过。
//!
//! `regress` 与 V8 仍有的已知差别：带 `i` 不带 `u` 时，少数特殊字母（`ſ`、`ı`、开尔文号、
//! `ẞ` 等）会多匹配到对应的普通字母；带 `u` 时空匹配不会落在代理对中间。
//!
//! `regress` 是回溯引擎，没有步数或时间上限：`/(a+)+$/` 这类规则在不长的文本上就能跑到天荒地老。
//! 所以每次求值都交给一个辅助线程，调用方最多等 [`BUDGET`]；超时的这条规则对这段文本不生效
//! （同模式不合法时一样跳过），并记一条警告。线程没法从外面停下：那次求值留在后台跑完为止，
//! 其间占一个核；它跑完之前同一条规则对别的文本也直接跳过，所以后台至多每条规则一个这样的线程。
//! 它们是普通线程，不在 tokio 的阻塞池里，进程退出不等它们。

use std::{
    cell::RefCell,
    sync::mpsc::{channel, RecvTimeoutError, Sender},
    time::Duration,
};

use parking_lot::Mutex;
use regress::{Flags, Match, Regex};

/// 一次求值（一条规则对一段文本）的时限。正常的规则在几十万字上也只要毫秒。
const BUDGET: Duration = Duration::from_secs(1);

type Job = Box<dyn FnOnce() + Send>;

thread_local! {
    /// 这个线程用的辅助线程；超时后丢下它另起一个。
    static WORKER: RefCell<Option<Sender<Job>>> = const { RefCell::new(None) };
}

/// 超时后还在后台跑的求值：模式与标志。
static RUNAWAY: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

/// 在辅助线程上求值，最多等 `BUDGET`。`None`：超时，或这条规则上一次超时的求值还没跑完。
fn bounded<T: Send + 'static>(rule: &Rule, job: impl FnOnce() -> T + Send + 'static) -> Option<T> {
    let key = (rule.find.clone(), rule.flags.clone());
    if RUNAWAY.lock().contains(&key) {
        return None;
    }
    let (done, result) = channel();
    let finished = key.clone();
    let task: Job = Box::new(move || {
        let value = job();
        // 与调用方的超时处理互斥：要么它拿到结果，要么它登记的超时在这里注销。
        let mut runaway = RUNAWAY.lock();
        let _ = done.send(value);
        runaway.retain(|known| *known != finished);
    });
    let queued = WORKER.with(|worker| {
        let mut worker = worker.borrow_mut();
        let task = match worker.as_ref() {
            Some(jobs) => match jobs.send(task) {
                Ok(()) => return true,
                // 辅助线程没了（上一项任务里出了意外）：换一个。
                Err(lost) => lost.0,
            },
            None => task,
        };
        let (jobs, waiting) = channel::<Job>();
        let spawned = std::thread::Builder::new()
            .name("chat-core-regex".into())
            .spawn(move || waiting.into_iter().for_each(|job| job()));
        *worker = spawned.is_ok().then_some(jobs);
        worker.as_ref().is_some_and(|jobs| jobs.send(task).is_ok())
    });
    if !queued {
        return None;
    }
    match result.recv_timeout(BUDGET) {
        Ok(value) => Some(value),
        Err(RecvTimeoutError::Disconnected) => None,
        Err(RecvTimeoutError::Timeout) => {
            let mut runaway = RUNAWAY.lock();
            if let Ok(value) = result.try_recv() {
                return Some(value);
            }
            runaway.push(key);
            drop(runaway);
            // 辅助线程跑完手上这一项就退出。
            WORKER.with(|worker| *worker.borrow_mut() = None);
            tracing::warn!(pattern = %rule.find, flags = %rule.flags, "regex rule exceeded its time budget, skipped for this text");
            None
        }
    }
}

pub struct Rule {
    pub find: String,
    pub flags: String,
    pub replace: String,
}

impl Rule {
    /// 把存盘的 `findPattern`（`/pattern/flags`）拆开，同 `ui-helpers.js` 的 `parseRegexParts`：
    /// 按最后一个斜杠切，不是这个写法就整条不用（裸字符串不会被当成 `/x/g`）。
    /// `replace` 传 `replaceWith`，没有时传空串。
    #[cfg(test)]
    pub fn from_find_pattern(find_pattern: &str, replace: &str) -> Option<Rule> {
        let (find, flags) = find_pattern.strip_prefix('/')?.rsplit_once('/')?;
        Some(Rule {
            find: find.to_owned(),
            flags: flags.to_owned(),
            replace: replace.to_owned(),
        })
    }
}

struct Compiled {
    regex: Regex,
    global: bool,
    sticky: bool,
    /// `u` 或 `v`：按码点匹配。
    unicode: bool,
}

fn compile(rule: &Rule) -> Option<Compiled> {
    let mut seen = String::new();
    for flag in rule.flags.chars() {
        // JS 对不认识的和重复的标志抛错；regress 自己会默默忽略，所以在这里挡。
        if !"dgimsuvy".contains(flag) || seen.contains(flag) {
            return None;
        }
        seen.push(flag);
    }
    let has = |flag| seen.contains(flag);
    if has('u') && has('v') {
        return None;
    }
    let unicode = has('u') || has('v');
    let flags = Flags {
        icase: has('i'),
        multiline: has('m'),
        dot_all: has('s'),
        no_opt: false,
        unicode,
        unicode_sets: has('v'),
    };
    let pattern = adjust_pattern(&rule.find, unicode, has('v'))?;
    // 不带 u 时 JS 把模式串也看成码元序列（`😀+` 只重复后半个代理项）。
    let regex = if unicode {
        Regex::from_unicode(pattern.chars().map(u32::from), flags)
    } else {
        Regex::from_unicode(pattern.encode_utf16().map(u32::from), flags)
    }
    .ok()?;
    Some(Compiled {
        regex,
        global: has('g'),
        sticky: has('y'),
        unicode,
    })
}

/// 补上 `regress` 和 JS 不一致的三处写法；`None` 是 JS 会拒绝而它接受的。
fn adjust_pattern(pattern: &str, unicode: bool, sets: bool) -> Option<String> {
    let mut out = String::with_capacity(pattern.len());
    let mut class_depth = 0usize;
    let mut chars = pattern.chars();
    while let Some(ch) = chars.next() {
        match ch {
            '\\' => {
                let rest = chars.as_str();
                match chars.next() {
                    // 不带 u 时 `\u{3}` 是三个字母 u，不是码点 U+0003。
                    Some('u') if !unicode && rest.starts_with("u{") => out.push('u'),
                    // `v` 模式字符类里的 `\b` 是退格，它当成了别的。
                    Some('b') if sets && class_depth > 0 => out.push_str("\\x08"),
                    Some(next) => {
                        // `\b*`、`\B{2}` 在 JS 里是语法错误。
                        if class_depth == 0
                            && matches!(next, 'b' | 'B')
                            && starts_with_quantifier(chars.as_str())
                        {
                            return None;
                        }
                        out.push('\\');
                        out.push(next);
                    }
                    None => out.push('\\'),
                }
                continue;
            }
            // 只有 `v` 模式的字符类能嵌套。
            '[' if class_depth == 0 || sets => class_depth += 1,
            ']' => class_depth = class_depth.saturating_sub(1),
            _ => {}
        }
        out.push(ch);
    }
    Some(out)
}

fn starts_with_quantifier(rest: &str) -> bool {
    if rest.starts_with(['*', '+', '?']) {
        return true;
    }
    // `{` 只有拼成 `{n}`、`{n,}`、`{n,m}` 才是量词，否则是字面花括号。
    let Some((body, _)) = rest.strip_prefix('{').and_then(|r| r.split_once('}')) else {
        return false;
    };
    let (min, max) = body.split_once(',').unwrap_or((body, ""));
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    !min.is_empty() && digits(min) && digits(max)
}

impl Compiled {
    fn exec(&self, text: &[u16], last_index: usize) -> Option<Match> {
        if last_index > text.len() {
            return None;
        }
        let found = if self.unicode {
            self.regex.find_from_utf16(text, last_index).next()
        } else {
            self.regex.find_from_ucs2(text, last_index).next()
        }?;
        // regress 没有粘性匹配：它先试起点，起点有匹配就一定先返回起点的那个。
        (!self.sticky || found.start() == last_index).then_some(found)
    }

    /// 空匹配之后前进一步：`u` 按码点，否则按码元。
    fn advance(&self, text: &[u16], index: usize) -> usize {
        let pair = self.unicode
            && matches!(text.get(index), Some(0xD800..=0xDBFF))
            && matches!(text.get(index + 1), Some(0xDC00..=0xDFFF));
        index + if pair { 2 } else { 1 }
    }
}

/// `new RegExp(source, flags).test(text)`，从头找一次；`None` 表示模式或标志不合法。
/// 求值超时的也是 `None`。
pub fn test(text: &[u16], source: &str, flags: &str) -> Option<bool> {
    let rule = Rule {
        find: source.to_owned(),
        flags: flags.to_owned(),
        replace: String::new(),
    };
    let (compiled, text) = (compile(&rule)?, text.to_vec());
    bounded(&rule, move || compiled.exec(&text, 0).is_some())
}

/// `None` 表示模式或标志不合法，调用方保留原文（JS 端捕获异常后也是跳过这条规则）；求值超时的同样跳过。
pub fn apply(text: &[u16], rule: &Rule) -> Option<Vec<u16>> {
    let compiled = compile(rule)?;
    let replacement: Vec<u16> = rule.replace.encode_utf16().collect();
    let text = text.to_vec();
    bounded(rule, move || replace(&text, &compiled, &replacement))
}

fn replace(text: &[u16], compiled: &Compiled, replacement: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    let mut copied = 0;
    let mut last_index = 0;
    while let Some(found) = compiled.exec(text, last_index) {
        if found.start() >= copied {
            out.extend_from_slice(&text[copied..found.start()]);
            substitute(&mut out, text, &found, replacement);
            copied = found.end();
        }
        if !compiled.global {
            break;
        }
        last_index = if found.range.is_empty() {
            compiled.advance(text, found.end())
        } else {
            found.end()
        };
    }
    out.extend_from_slice(&text[copied..]);
    out
}

/// ECMAScript 的 GetSubstitution。
fn substitute(out: &mut Vec<u16>, text: &[u16], found: &Match, template: &[u16]) {
    let groups = found.captures.len();
    let has_names = found.named_groups().next().is_some();
    let digit = |index: usize| {
        let unit = *template.get(index)?;
        (0x30..=0x39)
            .contains(&unit)
            .then(|| usize::from(unit - 0x30))
    };
    let is = |index: usize, ch: u8| template.get(index) == Some(&u16::from(ch));

    let mut i = 0;
    while i < template.len() {
        if !is(i, b'$') {
            out.push(template[i]);
            i += 1;
            continue;
        }
        if is(i + 1, b'$') {
            out.push(u16::from(b'$'));
            i += 2;
        } else if is(i + 1, b'&') {
            out.extend_from_slice(&text[found.range()]);
            i += 2;
        } else if is(i + 1, b'`') {
            out.extend_from_slice(&text[..found.start()]);
            i += 2;
        } else if is(i + 1, b'\'') {
            out.extend_from_slice(&text[found.end()..]);
            i += 2;
        } else if let Some(first) = digit(i + 1) {
            // 两位数超出组数时退回一位，剩下那位按字面输出。
            let (mut number, mut length) = match digit(i + 2) {
                Some(second) => (first * 10 + second, 3),
                None => (first, 2),
            };
            if length == 3 && number > groups {
                (number, length) = (first, 2);
            }
            if (1..=groups).contains(&number) {
                if let Some(range) = found.group(number) {
                    out.extend_from_slice(&text[range]);
                }
            } else {
                out.extend_from_slice(&template[i..i + length]);
            }
            i += length;
        } else if is(i + 1, b'<') && has_names {
            let rest = &template[i + 2..];
            match rest.iter().position(|&unit| unit == u16::from(b'>')) {
                Some(end) => {
                    let name = String::from_utf16_lossy(&rest[..end]);
                    // 重名组（分属不同分支）取参与匹配的那个。
                    let group = found.named_groups().find(|(n, _)| *n == name);
                    if let Some(range) = group.and_then(|(_, range)| range) {
                        out.extend_from_slice(&text[range]);
                    }
                    i += end + 3;
                }
                None => {
                    out.extend_from_slice(&template[i..i + 2]);
                    i += 2;
                }
            }
        } else {
            out.push(u16::from(b'$'));
            i += 1;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 期望值由 Node 跑真实的 `RegExp` / `replace` 生成。
    const CASES: &str = include_str!("regex_rules.cases.json");

    #[derive(serde::Deserialize)]
    struct Case {
        name: String,
        input: Vec<u16>,
        find_pattern: String,
        replace: String,
        /// `null`：JS 端不应用这条规则。
        output: Option<Vec<u16>>,
    }

    #[test]
    fn matches_javascript() {
        let cases: Vec<Case> = serde_json::from_str(CASES).unwrap();
        assert!(cases.len() >= 60);
        let mut failures = Vec::new();
        for case in &cases {
            let actual = Rule::from_find_pattern(&case.find_pattern, &case.replace)
                .and_then(|rule| apply(&case.input, &rule));
            if actual != case.output {
                let show = |v: &Option<Vec<u16>>| v.as_deref().map(String::from_utf16_lossy);
                failures.push(format!(
                    "{}: {:?} -> {:?}, 应为 {:?}",
                    case.name,
                    case.find_pattern,
                    show(&actual),
                    show(&case.output)
                ));
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n"));
    }

    #[test]
    fn a_runaway_rule_is_skipped_within_the_budget() {
        let rule = Rule::from_find_pattern("/(b+)+$/", "").unwrap();
        let hostile: Vec<u16> = format!("{}!", "b".repeat(40)).encode_utf16().collect();
        let began = std::time::Instant::now();
        assert_eq!(apply(&hostile, &rule), None);
        // 那次求值还在后台跑：这条规则对别的文本也先跳过，不再占一个线程。
        assert_eq!(apply(&[98], &rule), None);
        assert!(began.elapsed() < BUDGET * 3, "took {:?}", began.elapsed());
        // 别的规则照常。
        let other = Rule::from_find_pattern("/b/g", "c").unwrap();
        assert_eq!(apply(&[98, 98], &other), Some(vec![99, 99]));
    }
}
