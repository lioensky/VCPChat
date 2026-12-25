//! VChat Stream Core 数据面（施工图 P5）。设计见 `docs/VChat-Stream-Core-P5-Rust.md`。
//!
//! 只做计算：不联网、不读写文件、不碰窗口。语义以现有 JS 为准：
//! `chatHandlers.js` 的 SSE 循环、`chatStreamLane.js`、`modules/chat/*`。
//! 改动后重跑 `replay/compare.mjs`。

pub mod budget;
pub mod fc;
pub mod host;
pub mod js;
pub mod machine;
pub mod regions;
pub mod segments;
pub mod sse;
