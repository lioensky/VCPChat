//! 群聊的纯逻辑与配置读取。约定见 `docs/VChat-Core-Group.md` 2.7。
// 状态机接入之前没有调用方；接入时删掉这一行。
#![allow(dead_code)]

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
