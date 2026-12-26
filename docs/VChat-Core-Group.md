# VChat Core：群聊

命令与视图约定见 `docs/VChat-Core.md`；本文只写群聊多出来的部分。

## 1. 模型

- 话题标识为 `{ ownerType: "group", ownerId: <群>, topicId }`，与单聊使用同一个所有者（`core/topic.rs`）。
- 一轮群聊 = 一份发言计划加依次进行的若干条回复，记在话题记录的 `round` 里；任一时刻只有一条回复在收流。
- 没有回复在进行时，所有者依次处理：排队中的意图先入场；计划里还有人，请下一位；JEV 群计划为空时请主进程裁决；否则结束这一轮。
- 计划随记录落盘。重启时已发出的回复按已收到的内容补存为失败，其余计划保留并暂停。

## 2. 命令

`submit` 的群聊字段：

| 场景 | 字段 |
|---|---|
| 发言 | `message`、`trigger: "reply"` |
| 邀请发言 | `trigger: "reply"`、`speakers: ["a2"]` |
| 重做 | `trigger: "reply"`、`remove: <消息标识>`、`speakers: ["a2"]`（该消息须是这位成员的回复） |
| JEV 开场（随机一位）与继续 | `trigger: "reply"`、`opening: "random"` 或 `"continue"` |

不合要求的意图当场拒绝：非活跃成员、重做带消息或指定多位、非 JEV 群带 `opening`、群话题带 `removeFrom`、游戏群。

`stop` 的 `scope`（单聊只接受 `all`）。三种都可带 `round`（轮次标识）与 `reply`（回复标识）指明对象：停止到达时那一轮已经结束、或当前发言的已不是那一条，就什么都不做，答复 `stale: true`，不会误停下一轮。窗口的入口都带：

| `scope` | 效果 | 界面入口 |
|---|---|---|
| `all`（缺省） | 中止当前回复，清空计划，未入场的用户消息退回输入框 | 停止按钮（带 `round`）、“中止回复”（带 `reply`）、暂停行的“×”（带 `round`） |
| `round` | 当前回复说完即收场，未入场的用户消息退回 | “中止群聊”（带 `round`） |
| `reply` | 只中止当前这一位，计划继续 | 无 |

群聊不做“发出后很快停止即撤回提问”。

JEV 忽略围栏代码、行内代码、工具块和注释中的点名。群聊投递可在 `submit.options.pinnedSpeakerId` 指定下一位发言的有效成员。核心将其排到最前，`turnInstruction`（未填时取 `invitePrompt`）仅用于这次发言。无效成员不改变计划。

## 3. 轮次规则

- 每条触发回复的消息选一次人；新计划取代旧计划里尚未发言的成员，已受邀的保留在最前。发信的成员不会被选中回应自己。
- 邀请与重做插到计划最前（排在更早受邀的成员之后）；没有进行中的轮次时单开一轮。重做在后端开始答复时才移除旧回复，新回复落在历史末尾；此前失败或被停止的，旧回复原样留着。
- 一位成员失败后照常请下一位，不暂停排队。请求没有发出（组装失败或超时）时，该成员回到计划最前并暂停，用户继续时重来。
- 群聊不做工具返回处让出与上下文预算：排队的消息等当前成员说完再入场。
- 由非用户消息触发的连续轮次上限与单聊相同（8 轮）。

### 3.1 选人（`core/group/schedule.rs`）

“活跃成员”是群成员里配置能读到的。群配置与成员名在每次开轮时读取。

| 模式 | 规则 |
|---|---|
| `sequential` | 全体成员按 `modeSettings.sequential.speakerOrder` 排序，未列出的按成员表次序接在后面 |
| `naturerandom` | `@成员名`、Tag 命中、`@所有人`、按概率抽取、保底一位（回看最近 8 条） |
| `invite_only` | 不自动发言 |
| `jev` | 正文点名者按出现顺序发言，其余由裁决决定；自主裁决次数上限 `maxAutonomousRounds`（缺省 12，限 1 至 100），用户要求继续时重新计数 |
| `game` | 核心拒绝；发言只由对局运行时发起（`modules/ipc/gameHandlers.js`，用 `Groupmodules/groupRequest.js` 组装，自己发请求） |

自然随机的抽签次序与旧 JS 实现一致，对照用例在 `rust_chat_data_service/tests/fixtures/scheduling-cases.json`。

## 4. 成员的请求体

成员一次发言的请求体由核心自己组装并发出（`core/context/group.rs`），走与单聊相同的发送流程（`docs/VChat-Core-Context.md` §5）：话题所有者调 `Wire::step`，每一步从文件重读；缺材料时在主进程事件流上发 `materials` 帧；发出时给一次 `sent`。群聊不核对上下文预算、不请求压缩、不算 `prefixEstimate` 与 `budget`。

核心自己读的文件：`settings.json`、`AgentGroups/<群>/config.json`、`Agents/<成员>/config.json`（发言成员与群成员表里的每一位）、`Agents/<成员>/avatar.*`（只看是否存在与修改时间）、`UserData/<群>/topics/<话题>/history.json`、`VCPChatTarven*.json`、历史里媒体附件指向的原文件。

仍要主进程给的：

| 内容 | 交法 |
|---|---|
| 工作区占位符的展开（按群取会话）、Canvas 内容、实时引用的读取、HTML 净化 | `materials`，与单聊同一套（`chatCoreMaterials.js`）；群聊不要重编码的附件帧 |
| 文档附件的正文（`attachmentText`） | 与单聊同一条规则（`VChat-Core-Context.md` §6）：历史里没有正文的文本、PDF、docx 附件，组装前向主进程取一次，用于这次请求并写回那条消息的附件，之后不再问；没取到的记 `extractionError`，请求里写作 `[附加文件: 路径 (正文提取失败：原因)]`。已有正文的消息，请求体与此前逐字节相同 |
| `userDataRoot`（会话监视里的历史文件路径）、`agentsRoot`（头像地址） | 运行态推送（`chatCoreRuntime.js`）；没推过时用核心自己的目录 |
| JEV 裁决 | `prepare`，见 §4.2 |

### 4.1 组装规则

1. 检查，按此次序，任一项不过就不发、话题暂停并显示原因：群配置读不到；成员配置读不到；话题不在群配置的 `topics` 里或历史文件不在；没有服务器地址；模型为空（群统一模型优先）。服务器地址不是合法的 HTTP(S) 地址在组装完成后才报。
2. 系统提示：成员的 `systemPrompt`（没有则“你是<名字>。”）；群配置有 `groupPrompt` 时接上 `\n\n[群聊设定]:\n` 与它，其中的 `{{VCPChatGroupSessionWatcher}}` 换成历史文件此刻状态的 JSON；规则的系统后缀；最后展开工作区占位符。结果全是空白时不带系统消息。
3. 历史：开了上下文窗口时只取最近 N 条（1–10000，缺省 100）；核心写下的“失败且没有正文”的回复跳过。每条消息的正文由历史重拼：原文加各附件的文字说明（实时引用重读、扫描版 PDF、提取的文本、图片/音频/视频、其他），前缀 `[发言者的发言]: `（已有则不重复）。发言者依次取消息的 `name`、用户名（触发消息带的名字优先于设置里的）、成员名、`AI`。最后一条用户消息另加规则的用户后缀并替换 `{{VCPChatCanvas}}`。媒体附件接在文字后：扫描版 PDF 的内嵌页图，或图片、音频、视频原文件的 base64（不重编码，多帧只取一份）。
4. 分段保存的原生调用展开成“成员正文 / 回执”多条，附件跟第一段正文；展开后的各条共用原消息的时间绑定。
5. 末尾追加邀请指令（提交带的 `prompt` 优先于群配置的 `invitePrompt`，都没有用缺省的），`{{VCPChatAgentName}}` 换成成员名。
6. 只要有开着的按深度注入规则：系统消息排到最前，对群聊生效的规则按楼层深度插入（展开成多条的算一层，邀请指令算一层）。规则的作用域：`global` 与 `group` 生效，`agent` 不生效；原生 FC 开关的作用域是 `global` 或 `group` 时可见。成员的正则规则不套用。
7. 没开思维链注入时去掉全部消息里的元思考链。开了上下文净化时，较早的成员发言经 HTML 净化（最近 `contextSanitizerDepth` 条不动，缺省 2），净化过的消息不再带时间绑定。
8. 请求体的键依次为 `messages`、`model`、`temperature`、`stream`、`max_tokens`（配置了 `maxOutputTokens` 才有）、`messageId`、`requestId`、`vcpchatExtensions`（`requestContext` 带 `groupId`、`ownerType: "group"`、`isGroupMessage: true`；有时间绑定时带 `messageTimestampBindings`），原生 FC 开着时再加 `tools`、`tool_choice`。
9. 作者信息随回复保存：`agentId`、`avatarUrl`（`file://` 地址加 `?v=<头像修改时间>`，没有头像为空）、`avatarColor`、`model`、`modelSource`（`group_unified` 或 `agent`）。

沿用的旧行为：重做时要换掉的那条回复在请求发出前仍在历史里，所以也在这次请求的上下文里；提交的 `options`、`compress`、`continuation` 对群聊不起作用。

### 4.2 主进程一侧

`modules/services/chatCoreGroup.js` 订阅主进程事件流，全程不经窗口；没有窗口也能跑完一轮。

- `prepare`（`kind: "plan"`，JEV 裁决）：`{ topic, id, round, answers, autonomous, forceContinue, spoken, invited }`。调 `Groupmodules/modes/jevDecisionMode.js`，以 `prepared` 答复 `plan: { speakers, stop }`；失败时带 `error`，话题暂停并写明原因。等裁决期间有消息入场，这次裁决作废。
- 自动命名：一轮结束时调用（被停止的除外），JEV 群另在每位成员说完后调用。
- 调用轨迹：`chatCoreEffects.js` 在 `sent`（群聊带 `author`）到达时开始记录，参数只记 `temperature`、`max_tokens`、`stream`。挂钩功能（桌宠等）、模型使用次数、心情不算群聊的回复。

### 4.3 验收夹具

```
tests/core-request/
  record-group-fixtures.cjs   生成合成输入，并用 Groupmodules/groupRequest.js 录下请求体
  group-fixtures/<名字>/
    fixture.json            说明、覆盖项、核心给出的请求、运行态（目录、此刻的时间、历史文件的状态、各项材料的替身）
    app-data/               settings.json、AgentGroups/、Agents/、UserData/、VCPChatTarven*.json
    expected.body.json      请求体的全部字节
    expected.meta.json      地址、密钥、name、author
    expected.error.json     发不出去的夹具：报错的原文
    recorded.materials.json 录制时主进程一侧给出的材料（工作区展开、HTML 净化）
```

- `core/context/group/tests.rs` 的 `every_group_fixture_is_reproduced_byte_for_byte` 逐字节比对 39 份夹具（33 份请求体、6 份报错）。
- `core/context/group/cases.json` 是在 Node 里实际算出来的对照表：`pathToFileURL`、`getFileAsBase64` 的路径清理、`toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai' })`、不带进制的 `parseInt`。
- `Groupmodules/groupRequest.js` 还在（游戏对局用它），所以录制器可以重跑：`node tests/core-request/record-group-fixtures.cjs`。改组装规则时两边一起改、重录。
- 夹具里的替身：媒体文件的字节（`runtime.media`）、实时引用的读取、Canvas、工作区目录树、历史文件与头像的修改时间、此刻的时间。

### 4.4 与 `groupRequest.js` 的差异

夹具覆盖的情形逐字节相同。已知不同的只有下面这些，都在夹具之外：

| 情形 | `groupRequest.js` | 核心 |
|---|---|---|
| 会话监视里的显示时间 | ICU 的 `Asia/Shanghai` | 固定按东八区；只有 1986–1991 年夏令时期间的时刻差一小时 |
| 媒体附件的地址是相对路径（`file://a/b.png`） | 按主进程的工作目录读 | 不读，这件附件只留文字说明 |
| 头像所在目录是主机名含非 ASCII 字符的网络路径 | 主机名转成 Punycode | 不给头像地址 |
| Canvas 读取时抛错 | `[Error processing canvas content]` | 与读不到相同：`[Canvas content could not be loaded]` |
| `settings.json` 不是合法 JSON | 以解析错误失败 | 当作空设置，以“VCP URL 未配置”失败 |
| `vcpApiKey` 是非空的非字符串 | 原样拼进请求头 | 以“VCP API Key 未配置”失败 |
| 历史不是合法 JSON、不是数组、含非对象条目；附件不是列表；正文不是文本且没有附件；`invitePrompt` 不是文本 | 以 JS 的类型错误失败 | 同样发不出去，报错的文字不同 |
| 附件的 `type` 是非字符串 | 以类型错误失败 | 按它的文字形式处理，请求照发 |
| `avatarCalculatedColor` 不是字符串 | 原样写进消息 | 不带头像颜色 |
| 调用轨迹里的 `temperature`、`max_tokens` 解析不出数字时 | `NaN` | `null`（取自发出的请求体） |
| 请求没发出就结束的回复（组装失败、随即停止） | 调用轨迹里留一条中止或失败的记录 | 没有记录：轨迹从 `sent` 才开始 |
| 核心没连着主进程时 | 群聊不能发言 | 不需要材料的请求照发；调用轨迹不记，JEV 群等不到裁决 |

## 5. 视图

- turn 首帧带 `speaker`（成员标识）；`activity` 的群聊项同样带 `speaker`。
- `queues` 项带 `round`：`{ id, mode, speaking, plan, deciding, closing }`；`null` 表示没有进行中的轮次。
- 重做移除旧回复经 `changes` 的 `remove`。

## 6. 回复消息

核心写入的群聊回复带 `agentId`、`name`、`model`、`modelSource`、`timestamp`（回复开始时刻）、`isGroupMessage: true`、`groupId`、`topicId`、`avatarUrl`、`avatarColor`、`finishReason`（`completed`、`cancelled`、`failed`）。请求没发出就被停止时不留消息。
