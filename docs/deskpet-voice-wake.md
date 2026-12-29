# 桌宠语音唤醒架构与使用说明

本文说明 VCPChat 桌宠后台语音唤醒（Keyword Spotting, KWS）的配置流程、多进程运行拓扑、拼音与中文唤醒词编译规则、回应音频签名缓存机制及运行边界。

关联文档：[主聊天 7 态语音输入与本地 SenseVoice 架构](./MAIN_CHAT_VOICE_COMPOSER_ARCHITECTURE.md) · [本地 (`sovits5cpp`) 与网络 TTS 架构及推理协议](./local-sovits-tts-server-compatibility.md)

---

## 1. 配置与使用流程

1. 在**全局设置 → 语音设置 → 本地语音资源包**中下载安装 SenseVoice 本地识别资源包（提供离线语音转写模型及共用的 `silero_vad.onnx` 端点检测模型）。
2. 打开**全局设置 → 桌宠**，选择目标助手并定位至**语音唤醒**配置区。
3. 点击下载唤醒模型，或选择本地已解压的 `sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01-mobile` 模型目录完成校验导入。
4. 填写唤醒词（例如 `小克小克`、`诺娃诺娃` 或带明确数字声调的拼音 `nuo4 wa2 nuo4 wa2`），多个唤醒别名之间以竖线 `|` 或换行分隔。
5. 填写唤醒回应文案，点击**生成语音**并通过**试听语音**核验效果。
6. 开启该助手的语音唤醒开关并点击**保存唤醒设置**，保持对应桌宠处于桌面可见状态。
7. 呼叫唤醒词，待桌宠播放完回应提示后开口说话；停止说话并持续静音约 `1.2 秒` 后自动执行本地 SenseVoice 转写，按助手的 `autoSend` 配置直接发送消息或填入桌宠输入条等待确认。

回应音频生成与缓存语义：
- 生成回应语音复用该助手配置的 `ttsVoicePrimary`、`ttsSpeed`、`ttsDirectorPrompts` 以及全局当前激活的本地/网络 TTS 服务（通过 `sovitsHandlers.generateAudio` 离线合成，不打断当前窗口朗读）。
- 日常唤醒触发时直接播放本地持久化的回应音频，零外部网络请求；若尚未生成回应音频或配置变更导致签名过期，唤醒后通过桌宠气泡文字提示直接进入录音阶段。
- 当回应文案、主音色、语速、导演提示词或全局 TTS 模式/服务地址发生变化后，音频签名自动标记为 `stale`，重新点击**生成语音**即可刷新。

---

## 2. 架构拓扑与协调器状态机

桌宠语音唤醒由主进程协调器 [modules/deskpet/wake/coordinator.js](../modules/deskpet/wake/coordinator.js) 统一编排，与 SenseVoice 共用 `sherpa-onnx-node` 原生运行时，但将实时关键词检测隔离在独立子进程中，避免离线大模型同步 CPU 转写阻塞实时音频流。

| 模块路径 | 核心符号 | 架构职责 |
| :--- | :--- | :--- |
| [modules/deskpet/wake/coordinator.js](../modules/deskpet/wake/coordinator.js) | `createWakeCoordinator` | 唤醒总控状态机：筛选开启且可见的桌宠、管理隐藏采集窗口与 KWS 子进程生命周期、协调半双工回应播放、VAD 录音截断、SenseVoice 转写投递及锁屏/休眠/免打扰/手动录音联动。 |
| [modules/deskpet/wake/kwsWorker.js](../modules/deskpet/wake/kwsWorker.js) · [workerClient.js](../modules/deskpet/wake/workerClient.js) | `KwsWorkerClient` | `ELECTRON_RUN_AS_NODE=1` 独立 KWS 推理子进程：在 `listen` 模式下运行 `sherpa.KeywordSpotter`（Zipformer Transducer，`keywordsScore: 1.5`、`keywordsThreshold: 0.35`），在 `record` 模式下运行 `sherpa.Vad`（Silero VAD）。 |
| [DeskPetmodules/wake-capture.js](../DeskPetmodules/wake-capture.js) | 隐藏采集页脚本 | 运行于独立隔离分区 `deskpet-wake-capture`（仅授予纯音频媒体权限、开启 `sandbox` 与 `contextIsolation`、禁用后台节流）：以 `16000 Hz` 单声道 `ScriptProcessorNode`（`1024` 样本块）聚合音频帧并播放唤醒回应，队列积压超过 `16000` 样本（1 秒）时主动报错停机防失控积压。 |
| [modules/deskpet/wake/keywords.js](../modules/deskpet/wake/keywords.js) | `compileKeywords` | 中文与拼音唤醒词编译器：校验音节合法性、展开无声调候选并执行跨助手声学读音冲突检测，编译生成 `keywords.txt` 与 `@wake_N → agentId` 路由表。 |
| [modules/deskpet/wake/modelManager.js](../modules/deskpet/wake/modelManager.js) · [assets.json](../modules/deskpet/wake/assets.json) | `WakeModelManager` | KWS 模型下载、白名单 `tar` 流式提取、四文件字节长度与 SHA-256 校验及带 `.previous` 回滚备份的原子提交。 |
| [modules/deskpet/wake/store.js](../modules/deskpet/wake/store.js) | `WakeStore` | 助手唤醒设置 `settings.json` 原子持久化、回应音频 SHA-256 身份签名计算与音频文件生命周期管理。 |

```mermaid
stateDiagram-v2
    [*] --> off
    off --> unprepared : "存在可见启用桌宠但缺少 KWS 或 SenseVoice 模型"
    off --> loading : "编译 keywords.txt · 启动 KWS 子进程与隐藏采集窗"
    loading --> listening : "deskpet-wake:capture-ready (20s 初始化超时守卫)"
    loading --> failed : "模型校验失败 / 麦克风不可用 / 超时"

    listening --> responding : "KWS 命中唤醒词 · 并行预热 SenseVoice (warmup)"
    responding --> recording : "回应音频播放完毕 + 250ms 回声尾部\n(或无可用回应音频时立即进入)"
    responding --> failed : "回应播放超过 15s 超时"

    recording --> transcribing : "已检测到人声且 Silero VAD 静音满 1.2s\n(或单次录音达到 60s 上限)"
    recording --> cooldown : "8s 内未检测到有效说话"

    transcribing --> cooldown : "SenseVoice 转写完成并投递 deskpet:wake-text"
    cooldown --> listening : "1s 冷却期结束且 KWS 流重置完成"

    listening --> off : "全部参与桌宠隐藏 · 免打扰 · 锁屏休眠 · 桌宠手动录音"
    recording --> off : "目标桌宠隐藏 · 状态切换立即递增 generation 作废会话"
    transcribing --> off : "目标桌宠隐藏或关闭 · 拦截迟到转写投递"
```

多助手复用与半双工运行契约：
- **单采集窗多助手共享路由**：所有开启唤醒且当前可见的桌宠共享同一个隐藏采集窗口与同一个 `KeywordSpotter` 实例，命中标签 `@wake_N` 后精确路由至对应 `agentId`；当没有任何开启且可见的目标桌宠时，立即销毁隐藏采集窗口与 KWS 子进程释放麦克风（系统麦克风指示灯熄灭）。
- **自唤醒抑制与半双工时序**：`listening` 阶段若检测到应用内正在执行 TTS 朗读（`ctx.voice.anySpeaking()`）或任意非采集窗口正在出声（`webContents.isCurrentlyAudible()`），自动跳过该帧关键词检测，杜绝朗读或试听音频自唤醒；`responding` 播放回应期间不接收语音输入，播放结束后留出 `250 ms` 扬声器回声消散尾部再开启 `recording`。
- **端点检测与安全投递**：`recording` 阶段以 `8 秒` 为未开口超时自动恢复监听，检测到说话后最长录制 `60 秒`，由 Silero VAD（`minSilenceDuration: 1.2s`、`minSpeechDuration: 0.25s`）判定语句结束；转写结果通过 `deskpet:wake-text` 发送至目标桌宠窗口，自动发送走独立纯文本请求（不携带原有输入条草稿、附件或新话题开关），若目标助手正忙或发送失败则将识别文本保留在桌宠输入条中供用户确认。

---

## 3. 模型资产、唤醒词编译与本地数据布局

运行时数据均存放于应用数据目录 `<AppData>/` 下（不属于 Git 跟踪资产）：

- **KWS 模型目录**：`<AppData>/VoiceModels/kws/wenetspeech-mobile-2024-01-01/`，固定校验 `assets.json` 定义的 4 个文件（`encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx`、`decoder-epoch-12-avg-2-chunk-16-left-64.onnx`、`joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx`、`tokens.txt`）的常规文件属性、精确字节数与 SHA-256。在线下载使用稳定 GitHub Release 归档（上限 `24 MiB`，180 秒超时），通过系统 `tar -xOf` 仅流式提取白名单成员，不展开归档内任意路径或符号链接；缺少支持 `bzip2` 的系统 `tar` 时可通过目录选择对话框执行本地导入。
- **唤醒配置与回应音频目录**：`<AppData>/deskpet/wake/`，包含 `settings.json`、运行时生成的 `keywords.txt` 以及按 `SHA-256(agentId)` 哈希命名的子目录（内存放 `<signature>.audio` 与 `audio.json`）。`WakeStore.identity(agentId)` 基于 `{ text, voice, speed, directorPrompts }` 与 `{ voiceMode, baseUrl }` 计算 SHA-256 签名，生成期间若配置变更或助手被删除则自动中止落盘。

唤醒词编译不变量（`modules/deskpet/wake/keywords.js`）：
- 每个启用助手可配置 `1–8` 个唤醒别名，每个别名长度需为 `2–12` 个中文音节（推荐 4 音节叠词或短语）。
- 支持纯中文词组（通过 `pinyin-pro` 转为带调音节）或纯中文拼音（支持声调符号、数字声调 `1–5`、`v`/`u:` 表示 `ü` 及连写最长音节优先切分，对称重复短语优先对半切分）；拼音表示中文普通话声学读音。
- 无声调拼音按“不同无调音节”展开合法声调组合，重复出现的同一音节在单条候选中保持相同声调；单别名展开上限为 `64` 个候选，所有启用助手的候选总数上限为 `256` 条。
- 不同助手之间若编译出完全相同的声学音素序列，`compileKeywords` 立即抛出冲突提示，保证多桌宠同时在线时唤醒路由唯一确定。

---

## 4. 运行边界与验证入口

### 4.1 现行运行边界与互斥约束

- **交互双工与语种范围**：当前为半双工唤醒交互（回应播放期间不支持语音打断抢话），唤醒词声学模型面向中文及中文拼音音节，不包含声纹身份核验或英语单词唤醒；唤醒后的正式指令转写由多语言 SenseVoice 模型处理。
- **录音互斥范围**：桌宠自身的胶囊手动录音（[DeskPetmodules/dictation.js](../DeskPetmodules/dictation.js)）通过 `deskpet-wake:manual-capture` 与后台唤醒严格互斥（手动录音开启时立即释放唤醒采集窗，结束后自动恢复）；锁屏、系统休眠、全局免打扰、桌宠隐藏及应用退出时均立即停止后台监听。主聊天窗口及独立语音聊天窗口的手动录音与桌宠后台唤醒各自独立管理媒体流。
- **采集节点实现**：隐藏采集窗口 `DeskPetmodules/wake-capture.js` 当前采用 16kHz `ScriptProcessorNode` 执行分块音频聚合，再通过 IPC 交由独立 KWS 子进程推理。

### 4.2 自动化测试与冒烟脚本

- **单元与状态机测试集**：[tests/deskpet-wake.test.mjs](../tests/deskpet-wake.test.mjs)，覆盖中文/拼音编译、跨助手同音冲突拦截、模型导入 SHA-256 校验、回应音频持久化与配置签名失效、生成失败保护、16kHz WAV 编码、协调器完整状态流转及桌宠隐藏后迟到转写取消。
- **Electron 虚拟麦克风冒烟脚本**：[scripts/deskpet/test-wake-electron.cjs](../scripts/deskpet/test-wake-electron.cjs)，通过 Chromium `--use-fake-device-for-media-stream` 虚拟音频设备验证隐藏采集窗口权限隔离、音频帧持续投递与 `dispose()` 后零窗口残留（不访问物理麦克风，不请求外部网络）。若当前终端环境变量继承了 `ELECTRON_RUN_AS_NODE=1`，执行该 Electron 冒烟脚本前需先清除该环境变量。