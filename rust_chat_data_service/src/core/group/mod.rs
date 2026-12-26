//! 群聊的纯逻辑与配置读取。约定见 `docs/VChat-Core-Group.md` 2.7。

pub mod config;
pub mod schedule;

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Sequential,
    Naturerandom,
    InviteOnly,
    Jev,
}

/// 计划里尚未发言的一位成员。
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Speaker {
    pub agent_id: String,
    pub invited: bool,
    /// 受邀的这一次带的东西。跟着计划里的位置走：同一位成员可以有几项重做在等，各换各的消息。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invite: Option<Invite>,
}

/// 邀请或重做带来的、只属于这一次发言的东西。
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Invite {
    /// 重做：要换掉的那条消息。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaces: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// JEV 点名附加指令，随该次发言消费。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub instruction: Option<String>,
}

#[derive(Clone, Debug)]
pub struct Member {
    pub id: String,
    pub name: String,
}

/// 一轮开始时读一次的群配置，由 `config.rs` 读出。
#[derive(Clone, Debug)]
pub struct Roster {
    pub mode: Mode,
    /// 活跃成员，按群成员表次序。
    pub members: Vec<Member>,
    /// `modeSettings.sequential.speakerOrder`
    pub order: Vec<String>,
    /// `modeSettings.naturerandom.memberTags`
    pub tags: HashMap<String, String>,
    /// `tagMatchMode == "natural"`
    pub natural: bool,
    /// `modeSettings.jev.maxAutonomousRounds`
    pub max_autonomous: u32,
}

/// 历史里的一条消息，只取选人用得到的部分。
#[derive(Clone, Copy, Debug)]
pub struct Line<'a> {
    // 选人目前只看作者与正文。
    #[allow(dead_code)]
    pub role: &'a str,
    pub agent_id: Option<&'a str>,
    pub text: &'a str,
}

/// 随机数来源，取值 [0,1)。抽取次序与旧实现一致，测试按次序回放。
pub trait Chance {
    fn next(&mut self) -> f64;
}

impl<F: FnMut() -> f64> Chance for F {
    fn next(&mut self) -> f64 {
        self()
    }
}
