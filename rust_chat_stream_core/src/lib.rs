//! VChat Stream Core（施工图 P5 第一步：影子回放）。
//!
//! 只做计算：不联网、不读写文件、不接入应用，也不预设共宿或 sidecar。
//! 语义以现有 JS 为准：`chatHandlers.js` 的 SSE 循环、`chatStreamLane.js`、`modules/chat/*`。
//! 对照方法见 `replay/compare.mjs`，性能见 `replay/bench.mjs`。

pub mod budget;
pub mod fc;
pub mod host;
pub mod js;
pub mod machine;
pub mod regions;
pub mod request_error;
pub mod segments;
pub mod sse;
