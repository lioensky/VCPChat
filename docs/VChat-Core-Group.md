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

`stop` 的 `scope`（单聊只接受 `all`）：

| `scope` | 效果 | 界面入口 |
|---|---|---|
| `all`（缺省） | 中止当前回复，清空计划，未入场的用户消息退回输入框 | 停止按钮、“中止回复” |
| `round` | 当前回复说完即收场，未入场的用户消息退回 | “中止群聊” |
| `reply` | 只中止当前这一位，计划继续 | 无 |

群聊不做“发出后很快停止即撤回提问”。

## 3. 轮次规则

- 每条触发回复的消息选一次人；新计划取代旧计划里尚未发言的成员，已受邀的保留在最前。发信的成员不会被选中回应自己。
- 邀请与重做插到计划最前（排在更早受邀的成员之后）；没有进行中的轮次时单开一轮。重做在请求发出时才移除旧回复，新回复落在历史末尾。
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
| `jev` | 正文点名者先发言，其余由裁决决定；自主裁决次数上限 `maxAutonomousRounds`（缺省 12，限 1 至 100），用户要求继续时重新计数 |
| `game` | 核心拒绝；发言只由对局运行时发起（`modules/ipc/gameHandlers.js`，复用 `groupRequest.js`，自己发请求） |

自然随机的抽签次序与旧 JS 实现一致，对照用例在 `rust_chat_data_service/tests/fixtures/scheduling-cases.json`。

## 4. 主进程一侧

`modules/services/chatCoreGroup.js` 订阅主进程事件流，全程不经窗口；没有窗口也能跑完一轮。

- `prepare`（`kind: "reply"`）：`{ topic, id, speaker, round, answers, invited, automatic, continuation, compress, prompt, options, replaces }`。由 `Groupmodules/groupRequest.js` 的 `buildGroupSpeakerRequest` 组装，以 `prepared` 答复 `request: { transport, body, name, author }`。
- `prepare`（`kind: "plan"`，JEV 裁决）：`{ topic, id, round, answers, autonomous, forceContinue, spoken, invited }`。调 `Groupmodules/modes/jevDecisionMode.js`，答复 `plan: { speakers, stop }`。等裁决期间有消息入场，这次裁决作废。
- 答复失败时带 `error`，话题暂停并写明原因。
- 自动命名：一轮结束时调用（被停止的除外），JEV 群另在每位成员说完后调用。

请求组装要点：

- 系统提示依次为成员设定、群设定（含 `{{VCPChatGroupSessionWatcher}}`）、游戏规则、Tavern 系统后缀，最后展开工作区占位符。
- 历史按群的上下文窗口设置截取，正文一律由历史重拼，前缀 `[发言者的发言]: `；失败且没有正文的回复不进入上下文。用户后缀与 Canvas 占位符作用于最后一条用户消息。
- 末尾追加邀请指令（提交带的 `prompt` 优先于群配置的 `invitePrompt`）。
- 模型以群统一模型优先；`stream` 随成员配置，设置了 `maxOutputTokens` 时一律带 `max_tokens`。

## 5. 视图

- turn 首帧带 `speaker`（成员标识）；`activity` 的群聊项同样带 `speaker`。
- `queues` 项带 `round`：`{ id, mode, speaking, plan, deciding, closing }`；`null` 表示没有进行中的轮次。
- 重做移除旧回复经 `changes` 的 `remove`。

## 6. 回复消息

核心写入的群聊回复带 `agentId`、`name`、`model`、`modelSource`、`timestamp`（回复开始时刻）、`isGroupMessage: true`、`groupId`、`topicId`、`avatarUrl`、`avatarColor`、`finishReason`（`completed`、`cancelled`、`failed`）。请求没发出就被停止时不留消息。
