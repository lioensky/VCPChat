# VCPChat 本地 (`sovits5cpp`) 与网络 TTS（含 MiMo v2.5）架构及推理协议说明书

本文定义 VCPChat 现行文本转语音（TTS）子系统的模块权责、配置与音色寻址规范、本地 `sovits5cpp`（`gsv.cpp` / GPT-SoVITS V5）两步式推理协议、网络 Xiaomi `mimo-v2.5-tts` 流式协议、双轨缓存机制以及多窗口播放隔离契约。

关联文档：[主聊天 7 态语音输入与本地 SenseVoice 架构](./MAIN_CHAT_VOICE_COMPOSER_ARCHITECTURE.md) · [桌宠语音唤醒](./deskpet-voice-wake.md)

---

## 1. 架构总览与模块权责矩阵

VCPChat 的 TTS 管线采用“主进程统一编排合成 + 渲染表面独立时钟排程”的双层拓扑，在同一套队列与缓存设施上承载本地离线 `gsv.cpp` 推理与云端 `mimo-v2.5-tts` SSE 流式合成。

```mermaid
flowchart LR
    subgraph Renderer["渲染表面 (MainChat · VoiceChat · DeskPet)"]
        StreamOwner["streamSpeechOwner.js\n流式分句提取"]
        TtsOwner["ttsSurfaceOwner.js\n单表面 AudioContext 时钟排程"]
        InlinePlayer["audioPlayer.js\n气泡内嵌 audio 独立播放器"]
    end

    subgraph MainProcess["Electron 主进程"]
        Handlers["sovitsHandlers.js\n跨窗口单声源仲裁 · IPC 入口"]
        Engine["SovitsTTS.js\n双语切分 · 队列调度 · 双轨缓存"]
        PresetStore["gsvPresets.js (GsvPresetStore)\nAppData/sovits5cpp/ 预设与参考音频校验"]
        CacheDir["AppData/tts_cache/\nSHA-256 与 MD5 WAV 缓存"]
        CloneDir["AppData/mimotts/\n克隆参考音频扫描与 LRU 缓存"]
    end

    subgraph Backends["推理后端与管理侧车"]
        Manager["sovits5cppmanager/server.js\n127.0.0.1:9885 预设管理与本机试听"]
        GsvCpp["gsv.cpp HTTP 服务\n默认 127.0.0.1:9880 (/reference + /tts)"]
        MimoApi["MiMo v2.5 Chat Completions\nSSE PCM16 流 (preset · voicedesign · voiceclone)"]
    end

    StreamOwner -->|"sovits-speak"| Handlers
    Handlers --> Engine
    Engine --> PresetStore
    Engine --> CacheDir
    Engine --> CloneDir
    PresetStore <--> Manager
    PresetStore -->|"1. POST /reference\n2. POST /tts"| GsvCpp
    Manager -->|"试听合成"| GsvCpp
    Engine -->|"POST /chat/completions (SSE)"| MimoApi
    Engine -->|"play-tts-audio"| TtsOwner
    Handlers -->|"stop-tts-audio"| TtsOwner
```

| 模块路径 | 核心符号 | 架构权责与边界不变量 |
| :--- | :--- | :--- |
| [modules/SovitsTTS.js](../modules/SovitsTTS.js) | `SovitsTTS` | 主进程合成总控：解析 `voiceMode` 运行配置、执行主副双语正则切分与首句低延迟分块、调度本地 `gsvPresets.synthesize` 或网络 `requestMimoSpeech`、维护 `sessionId` 会话代际与 `cacheEpoch` 缓存纪元。 |
| [modules/voice/gsvPresets.js](../modules/voice/gsvPresets.js) | `GsvPresetStore`, `synthesize`, `validateWav` | 本地 `sovits5cpp` 预设与参考音频单真源：管理 `AppData/sovits5cpp/presets.json` 与 `refs/<sha256>.wav`，执行 3–10 秒未压缩 PCM WAV 校验、两步式 HTTP 合成及 ASCII 参考路径守卫。 |
| [sovits5cppmanager/server.js](../sovits5cppmanager/server.js) | `createManager` | 独立本机管理侧车（默认 `http://127.0.0.1:9885`）：提供 Web 管理页导入参考 WAV、维护预设元数据及调用本机 `gsv.cpp` 试听。 |
| [modules/ipc/sovitsHandlers.js](../modules/ipc/sovitsHandlers.js) | `startSpeech`, `appendSpeech`, `generateAudio` | IPC 路由与全局单声源仲裁：追踪 `lastSpeaker` 跨窗口互斥发声，维护 `streamSpeeches` 流式续接表，并向桌宠唤醒暴露无会话副作用的 `generateAudio` 与 `generationIdentity` 接口。 |
| [modules/renderer/ttsSurfaceOwner.js](../modules/renderer/ttsSurfaceOwner.js) | `createTtsSurfaceOwner` | 渲染表面播放属主：持有当前窗口专属 `AudioContext`，将流式分块与整段音频统一排入同一硬件音频时钟（`nextStreamingStartTime`），保障切换会话与卸载窗口时静默销毁。 |
| [modules/renderer/streamSpeechOwner.js](../modules/renderer/streamSpeechOwner.js) | `createStreamSpeechOwner` | 实时回复流朗读订阅器：仅绑定在线流式生成消息（`streamOperationId`），将稳定成句块按 `speechStreamFirst` / `speechStreamId` 协议送入 `sovits-speak`，历史回放不进入该通道。 |
| [modules/renderer/audioPlayer.js](../modules/renderer/audioPlayer.js) | `enhanceAudioPlayers` | 消息气泡内嵌 `<audio controls>` 增强控件：仅在同一 `playbackRoot` 内互斥暂停其余 `.vcp-audio-native` 媒体节点，与 `TtsSurfaceOwner` 的 Web Audio 朗读通道完全隔离。 |
| [modules/settings/schema/voice-settings.js](../modules/settings/schema/voice-settings.js) | `voiceSettingsSection` | 全局“语音设置”分区 Schema：声明 `voiceMode`、`voiceLocalSettings`、`voiceNetworkSettings` 等持久化字段。 |
| [modules/settings/schema/tts-cache-panel.js](../modules/settings/schema/tts-cache-panel.js) | `buildTtsCachePanel` | 全局设置合成缓存清理面板：触发 `sovits-clear-audio-cache` 清理 `AppData/tts_cache`，保留参考音频、克隆样本与预设。 |

---

## 2. 全局配置与音色标识体系

### 2.1 运行时配置解析 (`SovitsTTS.getRuntimeConfig`)

全局设置中的 `voiceMode` 决定当前激活的合成管线，缺省回退至 `'local'`：

| 配置路径 | 类型与默认值 | 运行时解析语义 |
| :--- | :--- | :--- |
| `voiceMode` | `'local'`（默认） \| `'network'` | `'local'` 走本地 `gsv.cpp` 管线；`'network'` 走云端 MiMo v2.5 管线。 |
| `voiceLocalSettings.sovitsUrl` | `string`，默认 `http://127.0.0.1:9880` | 留空时回退至 `DEFAULT_SOVITS_API_BASE_URL`（`http://127.0.0.1:9880`）。由 `endpoint()` 校验协议为 `http:` 或 `https:`，要求不含用户名、密码、查询参数或锚点，并剥离末尾斜杠。 |
| `voiceLocalSettings.sovitsKey` | `string`，默认 `""` | 非空时为本地 `/reference` 与 `/tts` 两个请求附加 `Authorization: Bearer <apiKey>` 请求头；为空时不发送 `Authorization` 头。 |
| `voiceLocalSettings.cacheEnabled` | `boolean`，默认 `true` | 控制本地模式是否读写 `AppData/tts_cache`。设为 `false` 时跳过本地合成缓存读写并保留磁盘既有缓存文件；网络模式始终启用缓存。 |
| `voiceNetworkSettings.providerUrl` | `string`，默认 `https://www.dmxapi.cn/v1/chat/completions` | 支持填写至 `/v1`（如 `https://www.dmxapi.cn/v1` 或 `https://api.xiaomimimo.com/v1`）或完整端点，`normalizeMimoEndpoint()` 自动为未以 `/chat/completions` 结尾的地址补齐后缀。 |
| `voiceNetworkSettings.providerKey` | `string`，默认 `""` | 网络模式必填鉴权密钥，以 `Authorization: Bearer <apiKey>` 发送。 |

### 2.2 音色逻辑 ID 命名空间 (`sovits-get-models`)

渲染端刷新音色列表时调用 IPC `sovits-get-models`（对应 `SovitsTTS.getModels(forceRefresh)`），返回值按当前 `voiceMode` 映射为统一的 `{ id, voice, displayName, type }` 数组：

| 模式 | 音色类型 (`type`) | 逻辑 `voice` ID 格式 | 数据来源与离线特性 |
| :--- | :--- | :--- | :--- |
| 本地 (`local`) | `gsv-preset` | `gsv:<preset.id>` | 直接读取本地 `AppData/sovits5cpp/presets.json`，引擎离线时同样可完整枚举。 |
| 网络 (`network`) | `preset` | `mimo_default`、`冰糖`、`茉莉`、`苏打`、`白桦`、`Mia`、`Chloe`、`Milo`、`Dean` | 代码内置 `MIMO_PRESET_VOICES` 常量表（共 9 款中英男女声预置音色）。 |
| 网络 (`network`) | `voicedesign` | `mimo:natural-control` | 自然语言导演控制模式虚拟条目，由 Agent 配置中的 `directorPrompts` 定义音色特征。 |
| 网络 (`network`) | `voiceclone` | `mimo:clone:<encodeURIComponent(filename)>` | 实时扫描 `AppData/mimotts/` 目录下受支持扩展名的本地参考音频，仅暴露 URL 编码文件名，杜绝任意路径穿越。`forceRefresh = true` 时将合并快照写入 `AppData/sovits_network_models.json`。 |

---

## 3. 本地 `sovits5cpp` (`gsv.cpp`) 预设存储与两步式推理协议

### 3.1 `GsvPresetStore` 本地存储契约 (`AppData/sovits5cpp/`)

本地音色由客户端侧车管理并持久化在项目 `AppData/sovits5cpp/` 目录下，客户端无需请求推理引擎列举模型：

- **`presets.json`**：顶层结构固定为 `{ "version": 1, "presets": [...] }`。所有变更经内存 Promise 链 `this.writes` 串行排队，先以排他标志 `flag: 'wx'` 写入同目录随机临时文件 `.tmp`，再通过 `fs.rename` 原子替换目标文件。
- **`refs/<sha256>.wav`**：导入参考音频时按文件内容计算 64 位小写十六进制 SHA-256 摘要命名落盘。删除预设仅更新 `presets.json`，保留 `refs/` 下的音频文件以保证多预设共享同一参考素材时的引用安全。

单个预设对象的归一化校验规则（`normalizePreset` & `validateWav`）：

| 字段 | 类型与默认值 | 校验不变量 |
| :--- | :--- | :--- |
| `id` | `string`（必填） | 匹配 `/^[a-zA-Z0-9_-]{1,80}$/`，全表唯一；Agent 配置持久化保存 `gsv:<id>`，修改显示名称不影响既有绑定。 |
| `name` | `string`（必填） | 长度 `1–120` 字符，全表唯一，用作设置下拉框展示名（`displayName`）。 |
| `audio` | `string`（必填） | 匹配 `/^[a-f0-9]{64}\.wav$/`，对应 `refs/` 下的托管音频文件。文件体积上限 `20 MB`，格式为标准 RIFF/WAVE 未压缩线性 PCM（`fmt` chunk `format === 1`，位深 `8 / 16 / 24 / 32 bit`），有效时长处于 `3–10 秒` 闭区间，且每次读取均重新校验文件字节 SHA-256 与文件名一致。 |
| `promptText` | `string`（必填） | 长度 `1–10000` 字符，与参考音频实际语音严格一致的台词文本。 |
| `emotion` | `string`，默认 `'默认'` | 描述预设情绪的本地管理元数据，不作为引擎推理参数发送。 |
| `promptLang` | `string`，默认 `'all_zh'` | 参考音频语言代码，取值集合：`auto`、`auto_yue`、`zh`、`all_zh`、`en`、`ja`、`all_ja`、`ko`、`all_ko`、`yue`、`all_yue`。 |
| `textLang` | `string`，默认 `'auto'` | 待合成目标文本语言代码，取值集合同 `promptLang`。 |
| `speed` | `number`，默认 `1` | 预设基准语速倍率，范围 `0.1–3`。 |
| `engineVoice` | `string`，默认 `'default'` | 底层 `gsv.cpp` 引擎 `voice` 字段标识，长度 `1–120` 字符。 |
| `sampleSteps` | `number`，默认 `4` | 采样步数，枚举值 `4`、`8`、`16`、`32`（Turbo 模型通常为 `4`，Dev 模型通常为 `32`）。 |

### 3.2 `sovits5cppmanager` 管理侧车接口 (`sovits5cppmanager/server.js`)

运行 `node sovits5cppmanager/server.js` 在 `127.0.0.1:9885`（可通过环境变量 `GSV_MANAGER_PORT` 覆盖）启动预设管理器，详见 [sovits5cppmanager/README.md](../sovits5cppmanager/README.md)。管理服务实施三重本机安全边界：

1. **环回绑定与同源校验**：仅绑定 `127.0.0.1`，请求头 `Host` 须精确匹配 `127.0.0.1:<port>`，存在 `Origin` 头时须精确匹配 `http://127.0.0.1:<port>`。
2. **自定义写保护头**：所有非 `GET` 请求必须携带 `X-GSV-Manager: 1`，单次请求体上限 `21 MB`。
3. **本机试听主机白名单**：`POST /api/preview` 启用单并发忙锁（并发请求返回 `409`），目标 `baseUrl` 的 `hostname` 仅允许 `127.0.0.1`、`localhost` 或 `[::1]`，试听文本长度限制为 `1–2000` 字符。

| HTTP 方法与路径 | 请求载荷 | 响应契约 |
| :--- | :--- | :--- |
| `GET /api/presets` | 无 | `{ version: 1, presets: [...], languages: [...] }` |
| `POST /api/audio` | 原始 PCM WAV 二进制字节流 | `{ audio: "<sha256>.wav", duration, channels, rate, bits }` |
| `POST /api/presets` | 预设 JSON 对象 | 更新后的 `{ version: 1, presets: [...] }` |
| `DELETE /api/presets?id=<id>` | 查询参数 `id` | 移除指定预设后的 `{ version: 1, presets: [...] }` |
| `POST /api/preview` | `{ id, text, baseUrl? }` | `200 audio/wav` 合成音频二进制流 |

### 3.3 本地 `gsv.cpp` 两步式推理线级协议 (`gsvPresets.synthesize`)

本地合成每次通过 `fetch` 执行两步 HTTP 交互，所有请求固定设置 `redirect: 'error'` 与 `120000 ms` 超时（与队列取消 `AbortSignal` 联动）：

```mermaid
sequenceDiagram
    participant TTS as "SovitsTTS.js"
    participant Store as "GsvPresetStore"
    participant Cache as "AppData/tts_cache"
    participant GSV as "gsv.cpp (:9880)"

    TTS->>Store: "resolve(voice) + audio(preset) 校验 WAV 与 SHA-256"
    TTS->>Cache: "查找 SHA-256(['gsv-v1', baseUrl, preset, text, speed]).wav"
    alt "cacheEnabled && 缓存命中"
        Cache-->>TTS: "返回已缓存 RIFF WAV Buffer"
    else "缓存未命中或已禁用缓存"
        TTS->>GSV: "POST /reference?name=<sha256>.wav (audio/wav 二进制)"
        GSV-->>TTS: "200 JSON { path: '<ASCII 参考音频路径>' }"
        Note over TTS: "校验 path 为纯可打印 ASCII (^[\x20-\x7e]+$)\n计算 speed_factor = speed * preset.speed (0.1..3)"
        TTS->>GSV: "POST /tts (application/json 合成参数)"
        GSV-->>TTS: "200 audio/* (RIFF WAVE 二进制)"
        TTS->>Cache: "cacheEnabled 时按 cacheEpoch 写入 .wav"
    end
```

#### 第一步：上传参考音频 (`POST ${base}/reference`)

- **请求 URL**：`${base}/reference?name=${preset.audio}`
- **请求头**：`Content-Type: audio/wav`；配置了 `sovitsKey` 时附加 `Authorization: Bearer ${apiKey}`。
- **请求体**：`AppData/sovits5cpp/refs/<sha256>.wav` 完整原始字节。
- **响应契约**：HTTP 2xx JSON `{ "path": "C:/gsv/temp/..." }`。
- **ASCII 路径不变量**：客户端校验返回 `path` 满足 `/^[\x20-\x7e]+$/`。`gsv.cpp` C++ 引擎自身目录及其 `TEMP`/`TMP` 临时目录均需位于纯 ASCII 英文路径下；若返回含非 ASCII 字符的路径，客户端立即拒绝并给出明确诊断提示。

#### 第二步：文本转语音合成 (`POST ${base}/tts`)

- **请求 URL**：`${base}/tts`
- **请求头**：`Content-Type: application/json`；配置了 `sovitsKey` 时附加 `Authorization: Bearer ${apiKey}`。
- **语速合成规则**：`speed_factor = Number(speed) * preset.speed`，乘积必须处于 `[0.1, 3]` 区间；由于语速已在引擎侧完成时间尺度合成，发往渲染端的播放倍率 `playbackRate` 固定为 `1`。
- **请求 JSON 载荷**：

```json
{
  "text": "待合成文本片段",
  "text_lang": "auto",
  "ref_audio_path": "C:/gsv_cpp/tmp/ref_abc123.wav",
  "prompt_text": "参考音频实际说出的准确台词",
  "prompt_lang": "all_zh",
  "voice": "default",
  "speed_factor": 1.0,
  "text_split_method": "cut1",
  "sample_steps": 4,
  "top_k": 5,
  "top_p": 1,
  "temperature": 1,
  "repetition_penalty": 1.35,
  "seed": -1,
  "dbcache": "off",
  "skip_first_step": 0
}
```

- **响应校验**：响应头 `Content-Type` 必须包含 `audio/`，响应二进制长度 `>= 44` 字节，且首部魔数精确为 `RIFF`（偏移 0..4）与 `WAVE`（偏移 8..12）。非 2xx 状态码截取前 2000 字符错误正文抛出 `GSV HTTP <status>: <body>`。

---

## 4. 网络 TTS（Xiaomi `mimo-v2.5-tts` 流式协议）

当 `voiceMode === 'network'` 时，`SovitsTTS.requestMimoSpeech` 通过 OpenAI Chat Completions 兼容的 SSE 流式接口请求音频增量块。

### 4.1 三种音色子模式路由

| 子模式 | 触发条件 (`voice`) | 请求 `model` 字段 | 请求 `audio` 字段 | `directorPrompts` 语义 |
| :--- | :--- | :--- | :--- | :--- |
| **预置音色 (`preset`)** | 常规音色名（空值回退 `'mimo_default'`） | `mimo-v2.5-tts` | `{ "format": "pcm16", "voice": "<voice>" }` | 可选；非空时合并为 `user` 消息指导演绎语气与风格。 |
| **自然语言设计 (`voicedesign`)** | `voice === 'mimo:natural-control'` | `mimo-v2.5-tts-voicedesign` | `{ "format": "pcm16" }` | **必填**（至少一条非空提示词）；作为生成目标音色的核心声学描述。 |
| **零样本克隆 (`voiceclone`)** | 前缀为 `mimo:clone:` | `mimo-v2.5-tts-voiceclone` | `{ "format": "pcm16", "voice": "data:<mime>;base64,..." }` | 可选；配合 `AppData/mimotts/<filename>` 参考音频微调克隆发音风格。 |

克隆参考音频支持 `.wav`（`audio/wav`）、`.mp3` / `.mpeg`（`audio/mpeg`）、`.m4a`（`audio/mp4`）、`.aac`（`audio/aac`）、`.flac`（`audio/flac`）、`.ogg` / `.oga`（`audio/ogg`）、`.webm`（`audio/webm`）共 9 种扩展名。`_loadCloneAudioDataUri` 以 `${stats.size}:${stats.mtimeMs}` 为签名维护容量上限为 `2`（`MIMO_CLONE_MEMORY_LIMIT`）的进程内 LRU Data URI 缓存，文件变更时自动重读。

### 4.2 SSE 请求载荷与 PCM16 → WAV 实时封装

请求发送至 `normalizeMimoEndpoint(baseUrl)`，携带请求头 `Authorization: Bearer <apiKey>`、`Content-Type: application/json`、`Accept: text/event-stream`：

```json
{
  "model": "mimo-v2.5-tts",
  "messages": [
    { "role": "user", "content": "语气温柔从容，吐字清晰自然" },
    { "role": "assistant", "content": "待朗读的目标回复正文" }
  ],
  "audio": {
    "format": "pcm16",
    "voice": "冰糖"
  },
  "stream": true
}
```

（当未配置 `directorPrompts` 且非 `voicedesign` 模式时，`messages` 数组仅包含单条 `assistant` 消息。）

流式解码与客户端变速契约：

1. **逐块解析与即时推送**：按行切分 SSE 数据流，读取 `data:` 行 JSON 中的 `choices[0].delta.audio.data`（Base64 编码的 `24000 Hz` 单声道 16-bit 小端序 PCM 裸数据），忽略心跳与 `[DONE]` 终止符。
2. **44 字节 RIFF WAV 封装 (`pcm16ToWav`)**：每收到一个 PCM 分片，立即为其前置 44 字节标准 RIFF/WAVE PCM16 头部（`sampleRate = 24000`、`channels = 1`、`bitsPerSample = 16`、`byteRate = 48000`），通过 `play-tts-audio`（`streaming: true`、`chunkIndex` 递增、`audioFormat: 'wav'`）实时送往发起窗口解码排程。
3. **整段归档与客户端倍速**：SSE 流正常结束时若未产出任何 PCM 分片则抛错；否则将全部分片 `Buffer.concat` 后统一封装为单个完整 WAV Buffer 写入 `AppData/tts_cache/<md5>.wav`。网络模式语速不在请求体中透传，而是将 Agent `speed` 钳位至 `[0.5, 2.0]` 后作为 `playbackRate` 交由渲染端 Web Audio 变速播放。

---

## 5. 文本分段、双轨缓存与多窗口播放隔离

### 5.1 双语正则分片与首句低延迟切块

`SovitsTTS.speak(options, sender)` 在入队前依次执行两级文本切分：

1. **主副双语切分 (`_segmentTextForBilingualTTS`)**：若配置了副语言正则 `ttsRegexSecondary` 与副音色 `voiceSecondary`，按正则匹配将文本拆解为交替的 `primary` 与 `secondary`（优先取捕获组 `match[1]`，无捕获组取 `match[0]`）片段；若同时配置了主语言正则 `ttsRegex`，则对 `primary` 片段做二次过滤提取；正则非法时自动回退为整段主音色朗读。
2. **首句快速出声切块 (`splitText`)**：按首个换行符分离第一自然段与后续段落。第一自然段提取首个以中英文句末标点（`[。！？.!?]`）结尾的句子作为首个合成任务；若首句以感叹号（`!` 或 `！`）结尾且同段仍有下文，则自动与下一句合并以避免过短的感叹词碎片；第一段剩余文本与后续非空自然段各作为一个任务依次推入 `speechQueue`。

### 5.2 双轨缓存键与 `cacheEpoch` 并发隔离

所有合成产物统一落盘至 `AppData/tts_cache/`，本地与网络模式采用各自独立的摘要身份：

| 模式 | 缓存文件名格式 | 摘要输入构成 | 失效与防旧机制 |
| :--- | :--- | :--- | :--- |
| **本地 GSV** | `<sha256>.wav`（64 位 hex） | `JSON.stringify(['gsv-v1', baseUrl, preset, text, Number(speed) \|\| 1])` | 摘要覆盖完整 `preset` 对象（含 `audio` SHA-256、`promptText`、`promptLang`、`textLang`、`speed`、`engineVoice`、`sampleSteps`），且命中缓存前先调用 `gsvStore.audio(preset)` 校验磁盘参考音频未被篡改。 |
| **网络 MiMo** | `<md5>.wav`（32 位 hex） | `[voiceMode, baseUrl, text, voice, speed, directorPrompts.join('\n')].join('\0')` | 任意文本、音色、语速、服务地址或导演提示词组合变化均自动生成新缓存键；命中缓存时以 `streaming: false` 一次性下发完整 WAV，仍携带钳位后的 `playbackRate`。 |

用户在“全局设置 → 语音设置 → 合成音频缓存”（`tts-cache-panel.js`）点击“清空语音缓存”时，`SovitsTTS.clearAudioCache()` 首先自增 `this.cacheEpoch`，再向串行队列 `this.cacheIo` 提交清理任务：

- 仅删除 `AppData/tts_cache/` 顶层满足 `/^(?:[a-f0-9]{32}|[a-f0-9]{64})\.(?:wav|mp3)$/i` 的普通文件（不递归子目录、不跟随符号链接）。
- 清理发起前已在途的合成请求完成后，在 `writeAudioCache(file, audio, epoch)` 中因 `epoch !== this.cacheEpoch` 自动放弃落盘，杜绝旧纪元在途响应重新污染刚清空的缓存目录。

### 5.3 跨窗口单声源仲裁与 `TtsSurfaceOwner` 时钟排程

1. **主进程单声源仲裁 (`modules/ipc/sovitsHandlers.js`)**：
   - 任意窗口发起新朗读（`startSpeech`）时，先调用 `sovitsTTSInstance.stop()` 清空队列、递增 `sessionId` 并 `abort()` 在途请求，随后立即向先前的 `lastSpeaker` 窗口与当前发起窗口同步发送 `stop-tts-audio`，杜绝等待新会话首个 SSE 音频块期间残留旧语音叠音。
   - 流式边生成边朗读通过 `options.speechStreamId` 与 `speechStreamFirst` 关联：首块调用 `startSpeech(..., { notifySender: false })` 建立 `{ key, session }` 映射，后续块调用 `appendSpeech` 校验 `instance.sessionId === session && lastSpeaker === sender` 后无缝入队；若中途被其他窗口抢占出声，后续流式分句自动丢弃。
   - 桌宠唤醒回应音频预生成调用 `sovitsHandlers.generateAudio()`，直接复用底层 `textToSpeech` 与缓存，不触碰 `speechQueue`、`sessionId` 或 `lastSpeaker`。
2. **渲染表面无缝时钟排程 (`modules/renderer/ttsSurfaceOwner.js`)**：
   - 主窗口（`renderer.js`）与独立语音聊天窗口（`Voicechatmodules/voicechat.js`）各自挂载独立的 `TtsSurfaceOwner` 实例。
   - 收到 `play-tts-audio` 时，过滤 `incomingSession < sessionId || incomingSession <= stoppedSessionId` 的迟到旧包；会话号跃升时先执行 `stopPlayback()` 重置状态并递增内部 `generation`。
   - 无论 `streaming: true` 的 MiMo SSE WAV 分片还是 `streaming: false` 的缓存/本地整段 WAV，均串行通过 `streamDecodeTail` 解码为 `AudioBuffer`，并按 `startAt = Math.max(audioContext.currentTime + 0.025, nextStreamingStartTime)` 在同一硬件音频时间轴上连续预约 `source.start(startAt)`，推进 `nextStreamingStartTime = startAt + buffer.duration / normalizedRate`，彻底消除分片间 JS 调度空隙与整段块 `start(0)` 抢跑叠音。
   - 同一消息多段合成失败时，主进程按 `${loopSessionId}:${msgId}` 去重，仅向渲染端推送首条错误提示。