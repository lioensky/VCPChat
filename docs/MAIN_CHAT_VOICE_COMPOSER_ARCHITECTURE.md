# 主聊天 7 态语音输入、双引擎 STT 与原声录音架构说明书

本文定义 VCPChat 主聊天界面语音输入控制器（`ChatVoiceComposer`）的 7 态有限状态机、Windows 原生系统听写与离线 Sherpa-ONNX SenseVoice 双引擎 STT 架构、人声哨兵（`PassiveVoiceSentinel`）、原声 WAV 录音 DSP 管线以及光标级草稿冲突自愈机制。

关联文档：[本地 (`sovits5cpp`) 与网络 TTS 架构及推理协议](./local-sovits-tts-server-compatibility.md) · [桌宠语音唤醒](./deskpet-voice-wake.md)

---

## 1. 系统全景与模块权责矩阵

VCPChat 的语音输入体系由三条互补交互轨道构成：主聊天输入框渐进式语音活动栏（左键听写转文字 / 右键原声 WAV 附件）、独立语音聊天子窗口全局物理热键通道，以及后台桌宠语音唤醒通道。其中主聊天左键听写根据全局 `voiceInputMode` 配置在“Windows 原生系统听写”与“离线 SenseVoice 本地转写”两套引擎间动态路由。

```mermaid
flowchart LR
    subgraph MainRenderer["主聊天渲染进程 (#messageInput 单例)"]
        View["voiceComposerView.js\n渐进式活动栏 · 麦克风菜单"]
        Wave["voiceWaveform.js\n80 线 SVG · 50ms 节流波形"]
        Composer["chatVoiceComposer.js\n7 态状态机 · 草稿冲突自愈"]
        Sentinel["passiveVoiceSentinel.js\n16kHz 基音自相关人声哨兵"]
        Recorder["audioRecorder.js + wavAudioEncoder.js\n20s 热驻留 · 16kHz 重采样 · 80Hz 高通 DSP"]
        Matcher["speechDirectiveMatcher.js\n清空与发送快捷短语解析"]
    end

    subgraph MainProcess["Electron 主进程"]
        Coordinator["mainChatVoiceCoordinator.js\n原生听写会话 · 静音防抖结算"]
        VoiceIPC["voiceHandlers.js\n全局热键管理 · 跨窗口避让与抢占"]
        CaptureWin["Voicechatmodules/voice-input-capture.js\n320x42 置顶 TSF 焦点跳板窗"]
        LocalIPC["localSttHandlers.js + localSttService.js\n模型管理 · 5min 空闲回收进程池"]
    end

    subgraph NativeWorkers["独立推理与钩子侧车"]
        RustEngine["rust_voice_input_engine\nWH_KEYBOARD_LL 钩子 · Win+H / 右 Alt / LocalHold"]
        SttWorker["localStt/sttWorker.js\nELECTRON_RUN_AS_NODE · Silero VAD + SenseVoice INT8"]
    end

    View <--> Composer
    View --> Wave
    Composer --> Sentinel
    Composer --> Recorder
    Composer --> Matcher
    Sentinel -.->|"amplitude()"| Wave
    Recorder -.->|"amplitude()"| Wave

    Composer -->|"main-chat-voice:*"| Coordinator
    Coordinator <--> VoiceIPC
    Coordinator <--> CaptureWin
    VoiceIPC <-->|"JSON over stdio"| RustEngine

    Composer -->|"local-stt:status / transcribe"| LocalIPC
    LocalIPC <-->|"Node IPC (16kHz WAV)"| SttWorker
    Composer -->|"handle-file-drop (原声 WAV)"| MainProcess
```

| 层级 | 模块路径 | 核心职责与所有权边界 |
| :--- | :--- | :--- |
| **渲染编排层** | [modules/voice/chatVoiceComposer.js](../modules/voice/chatVoiceComposer.js) | `ChatVoiceComposer` 7 态状态机控制器：统筹原生 STT、离线 SenseVoice 录音转写、原声 WAV 附件录制、光标选区快照与草稿冲突自愈、跨助手/跨话题防串写及失焦/隐藏/ESC 防御性回收。 |
| **渲染视图层** | [modules/voice/voiceComposerView.js](../modules/voice/voiceComposerView.js) | `VoiceComposerView` 渐进式活动栏：管理 28px 紧凑麦克风幽灵按钮、展开式活动栏（取消 `✕`、波形/状态槽、停止 `■`、插入、重试）、长按麦克风设备选择菜单与无焦点抢占保护（`keepDraftFocus`）。 |
| **渲染波形层** | [modules/voice/voiceWaveform.js](../modules/voice/voiceWaveform.js) | `VoiceWaveform` 实时振幅可视化：预创建 80 根圆角 SVG `<line>`，以 `requestAnimationFrame` + `50 ms` 节流命令式推进柱状历史位移，零 DOM 重建开销。 |
| **前端音频层** | [modules/voice/passiveVoiceSentinel.js](../modules/voice/passiveVoiceSentinel.js) | `PassiveVoiceSentinel` 轻量级连续待命 VAD：在原生 STT 轮次间隙基于 115Hz 高通、前后半帧冲激比、峰值因数与归一化自相关基音周期检测有效人声，自动唤醒下一轮听写。 |
| **前端录音层** | [modules/voice/audioRecorder.js](../modules/voice/audioRecorder.js) · [modules/voice/wavAudioEncoder.js](../modules/voice/wavAudioEncoder.js) | `AudioRecorder` 与 `encodeWav`：维护 `20 s` 麦克风音轨热驻留池（`WARM_KEEP_MS`），按用途分流为“16kHz 单声道直通重采样 WAV（供 SenseVoice）”与“原采样率 80Hz 高通 + 静音裁剪 + 软噪声门 + 余弦淡入淡出 WAV（供附件归档）”。 |
| **指令解析层** | [modules/voice/speechDirectiveMatcher.js](../modules/voice/speechDirectiveMatcher.js) | `matchSpeechDirective`：解析中英文逗号分隔的清空与发送语音短语，执行清空优先判定、发送短语及邻近标点剥离。 |
| **原生听写层** | [modules/ipc/mainChatVoiceCoordinator.js](../modules/ipc/mainChatVoiceCoordinator.js) · [modules/ipc/voiceHandlers.js](../modules/ipc/voiceHandlers.js) · [modules/voice/voice-input-engine-adapter.js](../modules/voice/voice-input-engine-adapter.js) | 主进程原生听写协调器与 Rust 侧车适配器：编排 [Voicechatmodules/voice-input-capture.js](../Voicechatmodules/voice-input-capture.js) 跳板窗与 [rust_voice_input_engine/src/main.rs](../rust_voice_input_engine/src/main.rs)，执行子窗口避让、物理热键抢占与焦点归还。 |
| **离线识别层** | [modules/ipc/localSttHandlers.js](../modules/ipc/localSttHandlers.js) · [modules/voice/localStt/localSttService.js](../modules/voice/localStt/localSttService.js) · [modules/voice/localStt/sttWorker.js](../modules/voice/localStt/sttWorker.js) · [modules/voice/localStt/modelManager.js](../modules/voice/localStt/modelManager.js) | 本地 SenseVoice 离线识别服务：管理 `<AppData>/VoiceModels/sensevoice/` 资源包下载校验（面板 [modules/settings/schema/local-stt-panel.js](../modules/settings/schema/local-stt-panel.js)），按需拉起独立 Node 子进程执行 Silero VAD 分段与 SenseVoice 多语言离线解码。 |

---

## 2. 主聊天 7 态语音状态机 (`COMPOSER_STATE`)

主聊天窗口无论是单助手会话还是双助手话题，底层均复用全局单例输入框 `#messageInput`。`ChatVoiceComposer` 通过冻结枚举 `COMPOSER_STATE` 严格收敛全部异步生命周期。

### 2.1 状态流转拓扑

```mermaid
stateDiagram-v2
    [*] --> IDLE

    IDLE --> REQUESTING : "左键听写 (原生 STT / SenseVoice)\n或右键原声录音"

    REQUESTING --> STT_RECORDING : "原生 STT 握手就绪 (startVoiceSession)"
    REQUESTING --> AUDIO_RECORDING : "AudioRecorder.start() 就绪\n(purpose: transcribe | attach)"
    REQUESTING --> FEEDBACK : "麦克风权限拒绝或设备异常"
    REQUESTING --> IDLE : "原生 STT 启动受阻 (气泡提示)\n或取消 / ESC"

    STT_RECORDING --> STT_READY : "静音自动结算且已识别到文本\n(80ms 后激活 PassiveVoiceSentinel)"
    STT_READY --> STT_RECORDING : "PassiveVoiceSentinel 连续 3 帧命中人声\n(80ms 声卡交接缓冲)"
    STT_RECORDING --> TRANSCRIBING : "点击右侧 ■ 停止按钮\n(main-chat-voice:stop)"
    STT_READY --> TRANSCRIBING : "点击右侧 ■ 停止按钮"
    STT_RECORDING --> FEEDBACK : "草稿被手动修改产生 pendingText"
    STT_RECORDING --> IDLE : "主动退出 / 热键抢占 / 1.2s 空语音观察窗"
    STT_READY --> IDLE : "点击取消 ✕ / ESC / 页面隐藏"

    AUDIO_RECORDING --> TRANSCRIBING : "点击停止 ■ / 再次左键或右键\n或达到 180s 时长上限"
    AUDIO_RECORDING --> IDLE : "点击取消 ✕ / ESC / 窗口失焦 blur"

    TRANSCRIBING --> IDLE : "SenseVoice 文本无冲突写入\n或 WAV 附件挂载完成 / 用户手动停止原生 STT"
    TRANSCRIBING --> STT_READY : "原生 STT 非手动停止结算完成"
    TRANSCRIBING --> FEEDBACK : "草稿冲突暂存 pendingText\n或无有效语音 / 模型未安装 / 识别失败"

    FEEDBACK --> IDLE : "点击插入 (insertPendingDraftText)\n或无 pendingText 满 4s 自动收起 / 取消 ✕"
    FEEDBACK --> REQUESTING : "点击重试 (retryVoiceSession)"
```

### 2.2 七态属性投影与视图契约

| 状态枚举 (`COMPOSER_STATE`) | 字符串值 | `isSttActive` | `isSessionRunning` | `isRecordingAudio` | `VoiceComposerView` `phase` 与控件显隐 | 实时波形音源与核心驻留职责 |
| :--- | :--- | :---: | :---: | :---: | :--- | :--- |
| **`IDLE`** | `"idle"` | `false` | `false` | `false` | `idle`：显示 28px 麦克风按钮，收起活动栏。 | 无活跃音源。鼠标 `mousedown` 提前约 100ms 触发 `prewarmMic()` 同步配置并在录音管线下预热音轨；长按唤起麦克风选择菜单。 |
| **`REQUESTING`** | `"requesting"` | `true` | `false` | `false` | `requesting`：展开活动栏，隐藏停止/插入/重试按钮，显示取消 `✕` 与旋转加载文案（`请允许使用麦克风…`）。 | 权限申请或主进程 IPC 握手过渡态；按目标模式着色（原生 STT 默认色，`audio-record` 着录音色）。 |
| **`STT_READY`** | `"stt_ready"` | `true` | `false` | `false` | `recording`：展开活动栏，显示取消 `✕`、80 线动态波形与停止 `■`。 | 绑定 `PassiveVoiceSentinel.amplitude()`。首轮原生听写静音结算后延迟 `80 ms` 启动哨兵常驻拾音，实现免点击多轮连续听写。 |
| **`STT_RECORDING`** | `"stt_recording"` | `true` | `true` | `false` | `recording`：展开活动栏，显示取消 `✕`、动态波形与停止 `■`。 | `PassiveVoiceSentinel` 置入 `suspended = true`（仅计算 RMS 驱动波形，暂停唤醒触发），由主进程跳板窗与 Rust 侧车执行系统级听写。 |
| **`AUDIO_RECORDING`** | `"audio_recording"` | `false` | `false` | `true` | `recording`（附加 `.mode-audio-record`）：展开活动栏，显示取消 `✕`、录音态动态波形与停止 `■`。 | 绑定 `AudioRecorder.amplitude()`。启动 `180 s`（`maxAudioDurationSeconds`）硬上限计时器，按 `audioRecordPurpose` 标记 `'transcribe'` 或 `'attach'`。 |
| **`TRANSCRIBING`** | `"transcribing"` | `true` | `false` | `false` | `transcribing`：停止波形，显示取消 `✕` 与旋转加载提示（`识别中…` / `正在处理音频…` / `正在本地识别…`）。 | 承载三类异步收尾：① 原生听写手动停止等待文字落定（8s 超时保护）；② `AudioRecorder.stop()` 音频解码与重采样/DSP；③ `local-stt:transcribe` 子进程离线推理。 |
| **`FEEDBACK`** | `"feedback"` | `true` | `false` | `false` | `feedback`：停止波形并展示诊断或冲突提示；有 `pendingText` 时右侧显示**插入**按钮（左侧为丢弃），无 `pendingText` 时右侧显示**重试**按钮。 | 错误与冲突自愈态：无 `pendingText` 时启动 `4000 ms` 定时器自动退回 `IDLE`；存在草稿冲突 `pendingText` 时常驻等待用户确认插入或丢弃。 |

### 2.3 状态跃迁与资源回收保证 (Teardown Invariants)

1. **双代际令牌防竞态（`sessionEpoch` 与 `localSttRun`）**：
   - 原生听写每次启动或退出均自增 `sessionEpoch`；`main-chat-voice:start` 异步返回时若 `invokingEpoch !== this.sessionEpoch` 或已离开 `isSttActive`，立即调用 `stopSttMode()` 向主进程补发 `main-chat-voice:cancel`。
   - 本地录音与 SenseVoice 转写通过 `localSttRun` 标识运行轮次；用户在音频解码重采样或子进程推理期间点击取消 `✕` 或按 `ESC` 时，`cancelCurrentVoiceSession()` 自增 `localSttRun`，在途的 `stopAudioRecording()` 与 `transcribeLocally()` 返回后检测到代际失配即刻静默丢弃结果。
2. **会话归属隔离（`currentSessionKey` 与 `checkSessionSwitch`）**：
   - 每次录音发起时捕获 `origin = "${agentId}::${topicId}"`。若离线转写期间用户切换了当前助手或话题，转写完成时因 `origin !== this.currentSessionKey()` 直接回到 `IDLE`，避免识别文本串入新会话草稿。
   - 新一轮语音动作启动前通过 `checkSessionSwitch()` 比对 `lastAgentId` / `lastTopicId`，若发生切换则先行清理上一会话残留状态。
3. **防御性焦点与可见性守卫（`setupDefensiveLifecycles`）**：
   - **`Escape` 快捷键**：任意非 `IDLE` 状态按下 `Escape` 均拦截默认事件并执行 `cancelCurrentVoiceSession()`，随后将焦点无滚动归还 `#messageInput`。
   - **`window.blur` 失焦防偷录**：处于 `AUDIO_RECORDING`（含 `local_sensevoice` 录音与原声 WAV 录音）时，主窗口一旦失焦立即取消并销毁录音机；处于原生 `STT_RECORDING` 时，因主进程主动唤起 `voiceCaptureWindow` 接管输入法焦点属于预期流程，保留听写会话不被误杀。
   - **`document.visibilitychange` 最小化保护**：窗口隐藏（`document.hidden === true`）时，除 `IDLE` 及正在后台完成收尾计算的 `TRANSCRIBING` 外，其余活跃采集态一律立即取消。
4. **原生输入法迟到上屏观察窗**：
   - 部分第三方输入法在绕过跳板窗直接向主输入框上屏或延迟提交时，文本会在 `main-chat-voice:session-ended` 到达后才写入 DOM。若会话结束时 `receivedSpeechInSession` 与草稿变化均为假，状态机先退回 `IDLE` 并记录草稿基线，延迟 `1200 ms` 复核：仅当 `sessionEpoch` 未变、仍处于 `IDLE` 且输入框文本仍等于基线时，才转入 `FEEDBACK` 提示“未识别到语音”。

---

## 3. 双引擎 STT 架构

全局设置 `voiceInputMode`（定义于 [modules/settings/schema/voice-settings.js](../modules/settings/schema/voice-settings.js)）提供三种语音输入模式，分别驱动两套独立的语音识别引擎：

| `voiceInputMode` 配置值 | 界面名称 | 平台与主聊天左键行为 | 独立语音聊天小窗（`Voicechatmodules/voicechat.js`）物理热键行为 |
| :--- | :--- | :--- | :--- |
| `windows_voice_typing`（默认） | Windows 语音键入（Win+H） | Windows 下启动原生听写协调器并注入 `Win+H`；非 Windows 平台左键自动回退为录制原声 WAV 附件。 | 单键轻按启停（Tap-to-Toggle），唤起 `voiceCaptureWindow` 并注入 `Win+H`。 |
| `right_alt_hold` | 输入法语音（模拟长按右 Alt） | Windows 下启动原生听写协调器，由 Rust 侧车持续模拟按住右 Alt 驱动第三方输入法语音；非 Windows 回退为 WAV 录音。 | 单键轻按启停，听写期间由 Rust 侧车模拟按住右 Alt（含 15s 看门狗保护）。 |
| `local_sensevoice` | 本地 SenseVoice 转写（录音后离线识别） | 全平台（Windows / macOS / Linux 64 位）统一由 `AudioRecorder` 录制音频，停止后重采样为 16kHz WAV 交由本地 SenseVoice 子进程离线转写。 | 引擎切入 `local_hold` 模式：按住物理快捷键（默认 `F7`）开始录音，松开即刻停止并调用本地 SenseVoice 转写（Push-to-Talk）。 |

### 3.1 引擎一：Windows 原生系统听写 (`rust_voice_input_engine` + `voiceCaptureWindow`)

1. **Rust 键盘钩子与输入注入侧车 ([rust_voice_input_engine/src/main.rs](../rust_voice_input_engine/src/main.rs))**：
   - 主进程通过 [modules/voice/voice-input-engine-adapter.js](../modules/voice/voice-input-engine-adapter.js) 按需拉起 `vcp_voice_input_engine.exe`，采用行分隔 JSON（JSON-over-stdio）双向通信，支持命令：`ping`、`configure_hotkey`、`focus_ready`、`stop_session`、`restore_focus`、`cancel`、`release_all`、`shutdown`。
   - 侧车通过 Windows `WH_KEYBOARD_LL` 低级键盘钩子监听全局单键热键（默认 `F7`），运行于三种 `InputMode`：`WindowsVoiceTyping`、`RightAltHold`（内置 `RIGHT_ALT_WATCHDOG_MS = 15000 ms` 自动释放看门狗，防止异常悬挂修饰键）与 `LocalHold`（纯物理按下/松开事件透传 `hotkey_down` / `hotkey_up`，零按键注入、零焦点转移）。
   - `Command::FocusReady` 支持 `programmatic: bool` 参数：独立小窗由物理热键触发时 `programmatic: false`，主聊天界面由鼠标点击或人声哨兵程序化触发时传 `programmatic: true`。
2. **TSF 无痕输入跳板窗 ([Voicechatmodules/voice-input-capture.js](../Voicechatmodules/voice-input-capture.js))**：
   - 尺寸 `320×42 px`，无边框透明置顶（`screen-saver` 层级）。收到 `voice-input-capture:prepare` 后清空内部 `<input>`，连续经历两帧 `requestAnimationFrame` + `120 ms` 原生输入宽限期，确认 `hasWritableSelection()`（窗口获焦、光标选区可写）后才上报 `focusReady`（未就绪时每 `60 ms` 重试，上限 10 次），确保 Windows Text Services Framework (TSF) 已完成可编辑上下文绑定。
   - 监听 `compositionstart` / `compositionupdate` / `compositionend` / `input` 实时向主进程同步文本与 `composing` 状态；在 `compositionend`（停止态下）与 `onStop`（非合成态下）附带 `settled: true`。
3. **主聊天听写协调器 ([modules/ipc/mainChatVoiceCoordinator.js](../modules/ipc/mainChatVoiceCoordinator.js))**：
   - **双阶段超时控制**：启动后挂载未发声空闲定时器 `idleTimeoutMs`（对应设置 `mainChatVoiceInitialIdleTimeout`，默认 `5.5 s`，范围 `1–12 s`）；一旦捕获非空文本即清除空闲定时器，转为每次更新重置静音自动完成定时器 `max(500ms, quietTimeoutMs) + 1000ms`（`mainChatVoiceQuietTimeout` 默认 `2.5 s`，范围 `0.5–15 s`，额外 `1000 ms` 留给第三方输入法完成尾词转换）。
   - **极速沉淀与 `right_alt_hold` 防死锁**：进入 `stopSession()` 后，若收到跳板窗 `settled: true` 则仅等待 `10 ms` 即结算文本，常规情况等待 `300 ms`（`MAIN_CHAT_SETTLE_FAST_MS`），最大结算硬上限 `6000 ms`（`MAIN_CHAT_MAX_SETTLE_MS`）。在 `right_alt_hold` 模式下忽略输入法下划线 `composing` 阻塞标志，防止输入法未发 `compositionend` 导致死等。
   - **跨窗口自律避让与热键抢占 ([modules/ipc/voiceHandlers.js](../modules/ipc/voiceHandlers.js))**：
     - 独立语音聊天小窗正在执行快捷键听写或 `localHoldTarget` 按住说话时，主聊天 `startSession()` 检测到 `isSubwindowHotkeyActive() === true`，立即返回 `{ success: false, reason: 'subwindow_active' }`，前端弹出 3.8 秒 Popover 气泡引导用户，不争抢底层引擎。
     - 主聊天听写运行期间若用户按下全局物理快捷键（如 `F7`），`voiceHandlers.js` 立即调用 `mainChatVoiceCoordinator.cancelSession({ reason: 'hotkey_preempted' })`，向主聊天推送 `{ canceled: true, forceDeactivate: true }`，主聊天即刻熄灭状态并彻底销毁 `PassiveVoiceSentinel`。
     - 独立语音小窗关闭时，`voiceHandlers.js` 严格校验 `voiceCaptureSession.target === voiceChatWindow` 属主身份，仅回收归属该小窗的捕获会话，不影响主聊天正在进行的会话；主窗口 `webContents` 销毁时亦自动触发 `cancelSession()` 释放按键与跳板窗。

### 3.2 引擎二：离线 Sherpa-ONNX SenseVoice 本地识别 (`modules/voice/localStt/*`)

1. **资源包下载、镜像测速与校验 ([modules/voice/localStt/modelManager.js](../modules/voice/localStt/modelManager.js) · [assets.json](../modules/voice/localStt/assets.json))**：
   - 支持平台白名单：`darwin-arm64`、`darwin-x64`、`linux-arm64`、`linux-x64`、`win32-x64`（与 `sherpa-onnx-node` 原生绑定对齐）。
   - 存储根目录：`<AppData>/VoiceModels/sensevoice/models/`，包含三项固定资产：
     - `sensevoice-onnx/model.int8.onnx`（SenseVoice INT8 量化模型，`239,233,841` 字节，SHA-256 `c71f0ce0...`）
     - `sensevoice-onnx/tokens.txt`（多语言词表，`315,894` 字节，SHA-256 `f449eb28...`）
     - `silero/silero_vad.onnx`（Silero 语音端点检测模型，`1,807,522` 字节，SHA-256 `a35ebf52...`，同时供桌宠语音唤醒共享复用）
   - 下载韧性：安装前对 `https://huggingface.co` 与 `https://hf-mirror.com` 发起并发 `3000 ms` `HEAD` 延迟探测自动优选最快源；单文件以 `.part` 临时文件支持 HTTP `Range`（`206 Partial Content`）断点续传，配备 `20000 ms` 无数据停滞看门狗、单源最多 3 次自动重试、备用源自动切换及流式全量 SHA-256 校验，通过后原子重命名为正式文件。日常启动时 `isInstalled()` 仅执行文件存在性与精确字节大小核对，避免每次冷启动重复读取 240 MB 计算哈希。
2. **前端音轨热驻留与 16kHz 直通重采样 ([modules/voice/audioRecorder.js](../modules/voice/audioRecorder.js))**：
   - Windows 平台冷启动打开音频采集设备通常耗时数百毫秒。`AudioRecorder` 在鼠标按下阶段（`prewarm()`）提前开启 `MediaStream`，并在每次录音结束后调用 `parkStream()` 将活跃音轨保留 `20000 ms`（`WARM_KEEP_MS`），连续多句输入可直接零延迟复用音轨，超时未用则自动 `stop()` 音轨熄灭系统麦克风指示灯。当首选麦克风（`localStorage['vcpVoiceInputDeviceId']`）被拔出抛出 `OverconstrainedError` / `NotFoundError` 时，自动无缝回退系统默认麦克风。
   - 停止录音时若 `speech === true`（即 `local_sensevoice` 转写用途），通过浏览器原生 `OfflineAudioContext(1, frames, 16000)` 将解码音频重采样为 **16kHz 单声道 16-bit PCM WAV**（按 `maxSeconds = 180` 截断超长尾部），跳过高通滤波、静音切除与软噪声门，保留原始声学分布供后端 Silero VAD 精准切分。
3. **独立子进程池与分段解码管线 ([modules/voice/localStt/localSttService.js](../modules/voice/localStt/localSttService.js) · [sttWorker.js](../modules/voice/localStt/sttWorker.js))**：
   - `LocalSttService` 使用 `child_process.fork` 配合 `ELECTRON_RUN_AS_NODE=1` 与 `serialization: 'advanced'` 按需拉起 `sttWorker.js`，将同步 CPU 密集型 ONNX 推理完全隔离在 Electron 主进程事件循环之外。
   - 资源护栏：单次输入 WAV 上限 `MAX_AUDIO_BYTES = 8 MiB`，单次请求超时 `120 s`（超时即强杀重建 Worker），每次转写或预热（`warmup()`）完成后重置 `5 分钟` 空闲计时器（`IDLE_TIMEOUT_MS = 300000 ms`，`unref()` 不阻塞进程退出），空闲到期自动销毁子进程释放约 400 MB 推理内存；卸载资源包时在 Windows 下执行最多 8 次（间隔 250ms）带重试目录清理。
   - `sttWorker.js` 推理流水线：
     1. 解析 RIFF/WAVE `fmt ` 与 `data` 块（支持 16-bit PCM 与 32-bit IEEE Float，多声道自动均值混音为单声道 Float32），若采样率非 `16000 Hz` 则执行线性插值重采样。
     2. 按全局设置 `localSttLanguage`（支持 `'auto'` 自动检测、`'zh'` 中文、`'en'` 英语、`'yue'` 粤语、`'ja'` 日语、`'ko'` 韩语共 6 个选项，开启 `useInverseTextNormalization: 1` 逆文本规范化，2 线程 CPU 推理）动态更新 `OfflineRecognizer.setConfig`。
     3. 以 `512` 样本滑窗送入 `sherpa.Vad`（Silero VAD：`threshold = 0.5`、`minSilenceDuration = 0.5s`、`minSpeechDuration = 0.25s`、`maxSpeechDuration = 30s`）并在末尾 `flush()`；通过 `vad.front(false)` 显式拷贝原生缓冲区以兼容 Electron V8 Memory Cage，逐段送入 SenseVoice 解码后以空格拼接返回 `{ text, audioSeconds, inferenceSeconds }`。

---

## 4. 人声哨兵、原声 WAV 录音 DSP 与草稿冲突自愈

### 4.1 人声哨兵 (`PassiveVoiceSentinel`) 抗误触声学判据

在原生听写模式下，首轮语音静音结算进入 `STT_READY` 后，`ChatVoiceComposer` 按需实例化 `PassiveVoiceSentinel`（`16000 Hz` 单声道采集，关闭 `autoGainControl` 以保持真实底噪比例，前置 `115 Hz`、`Q = 0.7071` 二阶高通 BiquadFilter，帧长 `256` 样本）。每一帧须同时满足以下四项条件才计入有效人声帧，连续命中 **3 帧**触发 `onTrigger('VOICE')`：

1. **冲激脉冲拦截（过滤键鼠敲击）**：计算前半帧与后半帧能量比 `impulseRatio = (eFront + 1e-5) / (eBack + 1e-5)`，若 `> 3.5` 或 `< 0.28` 判定为瞬态机械敲击脉冲并剔除。
2. **稳态纯音拦截（过滤风扇嗡鸣）**：计算峰值因数 `crestFactor = peak / rms`，要求 `crestFactor >= 1.55`。
3. **能量门限**：帧均方根振幅 `rms >= 0.007`（同时维护 `[0.002, 0.06]` 范围内的自适应平滑 `noiseFloor`）。
4. **基音周期自相关**：在滞后区间 `lag ∈ [45, 140]`（对应 `16 kHz` 下人声基频范围约 `114 Hz – 355 Hz`）计算归一化自相关峰值 `periodicity >= 0.38`。

每次从挂起态 `resume()` 恢复监听时，自动留出 `250 ms` 静默屏蔽期，滤除声卡切换瞬态杂音。

### 4.2 原声 WAV 附件 DSP 降噪管线与零后门挂载

右键点击麦克风（或非 Windows 平台在非 `local_sensevoice` 模式下左键点击）进入 `purpose: 'attach'` 原声录音。停止录音时 `AudioRecorder.stop({ speech: false })` 保持设备原生采样率（典型 `48 kHz`），依次执行四步纯前端信号处理：

1. **80Hz 二阶 Butterworth 高通滤波 (`applyHighpassFilter`)**：滤除机箱风扇、空调与桌面共振次低频轰鸣。
2. **分位数自适应首尾静音切除 (`trimSilenceAndFade`)**：以 `20 ms` 为帧计算全段 RMS 分布，取 15% 分位作本底噪声 `noiseFloor`、90% 分位作语音峰值 `speechPeak`；以 `noiseFloor + 0.2 * (speechPeak - noiseFloor)` 为阈值双向搜索首尾连续两帧超限边界，向外保留前 `100 ms`（`preRoll`）与后 `150 ms`（`postRoll`）自然呼吸余量。
3. **语句间隙软噪声门 (`applySoftNoiseGate`)**：在保留区间内对低于 `noiseFloor + 0.12 * (speechPeak - noiseFloor)` 的停顿帧，按 `5 ms` 启动时间常数（Attack）与 `60 ms` 释放时间常数（Release）平滑压低底噪（最低增益保留 `0.10`，避免死寂断层感）。
4. **半余弦淡入淡出与 RIFF 封装 (`encodeWav`)**：对首部 `20 ms` 与尾部 `30 ms` 施加 `0.5 * (1 - cos(π * i / N))` 半余弦包络消除截断爆音，最终编码为 44 字节标准头部 16-bit 单声道 PCM WAV（命名格式 `audio_record_YYYYMMDD_HHMMSS.wav`），直接复用聊天标准拖放通道 `handle-file-drop` 注入当前会话附件预览栏。

### 4.3 光标级原子写入、草稿冲突自愈与语音快捷指令

1. **光标选区快照与冲突自愈 (`captureInsertion` / `insertText` / `insertPendingDraftText`)**：
   - 录音或听写会话开始时，`captureInsertion()` 记录输入框选区 `[start, end]`、完整草稿快照 `draftText` 与递增版本号 `draftRev`。
   - 识别结果到达时，`insertText()` 首先校验 `this.messageInput.value === span.draftText`：
     - **草稿未变动**：在原 `[start, end]` 处执行替换插入；仅当插入点前一个字符与待插入首字符均为 ASCII 字母或数字（`/[a-zA-Z0-9]/`）时由 `needsSpeechJoinSpace` 自动前置半角空格，中文与标点紧凑衔接；优先调用 `document.execCommand("insertText")` 保持浏览器原生撤销（`Ctrl+Z`）历史栈，随后更新 `activeSpan` 支持多句连续追加。
     - **草稿已被用户手动修改**：拒绝覆盖用户新打字内容，将识别文本累加存入 `this.pendingText`，状态机转入常驻 `FEEDBACK`（`草稿已被修改。可在当前光标处插入。`），用户点击活动栏右侧**插入**按钮时在当前最新光标处安全写入。
2. **语音快捷控制指令 (`SpeechDirectiveMatcher`)**：
   - 清空短语（`mainChatVoiceClearPhrase`）拥有最高优先级：识别文本命中任一清空短语时，立即清空 `#messageInput` 并刷新 `activeSpan`，无论 AI 是否正在流式回复均可随时生效。
   - 发送短语（`mainChatVoiceSendPhrase`）支持流式互斥保护：当发送按钮处于 AI 生成期间的中断模式（`dataset.mode === "interrupt"` 或含 `.interrupt-mode` 类）时，自动暂停发送短语匹配，识别文本连同“发送”二字作为普通草稿原样保留，绝不误触停止生成按钮；空闲态命中发送短语时，自动剥离短语及其两侧紧邻的中英文标点空白，写入剩余正文并在输入框非空时触发发送。

---

## 5. 跨模块共享与自动化验证矩阵

### 5.1 与桌宠及独立语音窗的组件共享边界

- **SenseVoice 运行时共享**：`modules/ipc/localSttHandlers.js` 导出的 `warmup()`、`transcribe()` 与 `getPaths()` 同时服务于主聊天 `local_sensevoice` 模式、独立语音聊天小窗 `local_hold` 按住说话、桌宠胶囊手动听写（[DeskPetmodules/dictation.js](../DeskPetmodules/dictation.js)）以及桌宠后台语音唤醒（[modules/deskpet/wake/coordinator.js](../modules/deskpet/wake/coordinator.js)，详见 [桌宠语音唤醒](./deskpet-voice-wake.md)）。
- **Preload 契约收口**：主聊天与独立语音小窗的所有语音 IPC 通道统一在 [preloads/api/voice.js](../preloads/api/voice.js) 与 `local-stt:*` 预加载桥中声明，原声 WAV 录音严格复用 `handleFileDrop` 附件入库管道。

### 5.2 自动化验证测试集

| 测试套件路径 | 覆盖的架构不变量 |
| :--- | :--- |
| [tests/main-chat-voice-composer.test.js](../tests/main-chat-voice-composer.test.js) | 控制短语解析与清空优先、AI 流式输出期发送短语屏蔽、44 字节 RIFF WAV 编码、80Hz 高通滤波与软噪声门/静音裁剪、`PassiveVoiceSentinel` 3 帧基音唤醒与敲击脉冲拦截、跨窗口 `subwindow_active` 避让、热键抢占注销、小窗关闭属主销毁与 Preload IPC 边界校验。 |
| [tests/voice-composer-interaction.test.js](../tests/voice-composer-interaction.test.js) | `VoiceWaveform` 80 根 SVG 竖线预渲染与振幅推进、`captureInsertion` 光标选区原子写入、录音期手改草稿冲突自愈（`FEEDBACK` → `insertPendingDraftText`）、7 态活动栏控件投影、`blur` / `visibilitychange` / `Escape` 防御性回收。 |
| [tests/voice-input-engine.test.js](../tests/voice-input-engine.test.js) | `VoiceInputEngineAdapter` 侧车二进制解析、JSON-over-stdio 请求/超时/错误传播与优雅停机生命周期。 |
