# 流式数据面运行时

由 `node rust_chat_stream_core/build-runtime.js`（`npm run build` 已包含）为当前系统生成：

```text
bin/<platform>-<arch>/chat_stream_core(.exe)
```

仓库只跟踪 `win32-x64/chat_stream_core.exe`；修改 `rust_chat_stream_core/` 后须重新构建并一同提交。
没有对应二进制的平台自动使用 JS，功能不变。设计见 `docs/VChat-Stream-Core-P5-Rust.md`。
