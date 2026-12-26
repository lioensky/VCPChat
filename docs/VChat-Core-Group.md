# VChat Core：群聊移入核心（设计）

基于 `38241853`。约定见 `docs/VChat-Core.md`；本文只写群聊多出来的部分。行号均指该提交。
缩写：`gc` = `Groupmodules/groupchat.js`，`gh` = `modules/ipc/groupChatHandlers.js`，`adm` = `modules/services/topicMessageAdmission.js`。

## 0. 结论

- 群聊话题与单聊话题用同一个所有者任务（`topic.rs` 的 `Owner`）。一轮群聊 = 一份**发言计划** + 依次进行的若干条回复；任一时刻仍只有一条回复在收流，`Record.reply` 不变，新增 `Record.round`。
- 选人（顺序、自然随机、点名、邀请插队、计划的推进与停止）是纯逻辑，先移入 Rust 并用现有 JS 的输出对照。JEV 裁决（要调外部服务）和每位成员的请求体留在 JS 一波，都走 `prepare`。
- 视图不用改结构：`view.rs` 的 `Board.turns` 本来就按回复标识存多条（`view.rs:84`），一轮里的几条回复就是同一话题下先后出现的几个 turn。只需给 turn 加 `speaker`，给 `queues` 加 `round`。
- 移完后删除 JS 约 3,650 行（其中约 240 行请求组装搬进新文件）、测试约 1,850 行（第 4 节）。

## 1. 现状

### 1.1 调用链

```
窗口 grouprenderer.handleSendGroupMessage (grouprenderer.js:1410)
  └ electronAPI.topicAdmissionSubmit({scope:group, message, triggerPolicy:'reply'})   (:1534)
      └ adm.submit (:366) → drain (:787)：话题空闲时写入历史 (Host :115-135)，占用话题，advance (:877)
          └ topicAdmissionGroup.advanceGroup (topicAdmissionGroup.js:7-52) → gc.handleGroupChatMessage (gc:1015)
              ├ jev：JevGroupSessionOrchestrator (gc:1125-1148)
              └ 其他：CHAT_MODES[mode].determineSpeakers (gc:1159-1166) → for 每位成员串行 (gc:1182-1897)
                    acquireWhenIdle → 组请求 → fetch → 收流 → appendGroupHistoryMessage → release
```

| 入口 | 位置 |
|---|---|
| 发言 | `grouprenderer.js:1534` → `adm.submit`。`gh:262` 的 `send-group-chat-message` 界面已不调用 |
| 邀请发言 | `grouprenderer.js:1681` → `gh:288` → `gc:1938` `handleInviteAgentToSpeak`；JEV 群走 `enqueueJevGroupAgent`（`gh:293`） |
| 重新回复 | `messageContextMenu.js:614`、`middleClickHandler.js:766` → `gh:365` → `gc:2937` |
| 停止当前 + 整轮 | `mainChatSendOwner.js:287`、`messageContextMenu.js:149` → `main.js:2594` → `gc:3016` |
| 只停后续 | `mainChatSendOwner.js:253`、`messageContextMenu.js:107` → `gh:355` → `gc:3107` |
| JEV 开场 / 继续 | `grouprenderer.js:1646/1658` → `gh:311/324` → `gc:3038/3052` |
| 别处来信（TopicSponsor） | `topicSponsorDelivery.js:122` → `adm.submit`，`role:'assistant'` |
| 游戏 | `gameHandlers.js:130-142` 直接调 `handleInviteAgentToSpeak`，带私有 `invitePrompt`，不写历史（`gc:2165-2166`） |

### 1.2 发言模式与选人

模式表 `gc:56-61`；配置归一 `gc:619-680`（旧字段 `sequentialSpeakerOrder`、`memberTags`、`tagMatchMode` 与 `modeSettings` 双写）。
“活跃成员” = 群成员里配置能读到的（`gc:1096-1108`）；一个都没有则发 `no_ai_response`（`gc:1116-1123`）。

| 模式 | 规则 | 位置 |
|---|---|---|
| `sequential` | 全体成员，按 `modeSettings.sequential.speakerOrder` 排，未列出的按成员表次序接在后面 | `modes/sequentialMode.js:20-37` |
| `naturerandom` | 依次：①正文含 `@成员名` ②Tag 命中（strict：近 8 条或本条含 Tag 即中；natural：`@Tag`、别人消息或本条含 Tag 即中，只在自己消息里出现则按 0.2 或 `min(0.5+0.1n, 0.75)` 抽）③`@所有人` ④其余成员 0.15（strict 且上下文含 Tag 时 0.85）⑤一个都没有时保底一位（有相关 Tag 的优先）。最后按“本条含 Tag 2 / 上下文含 Tag 1 / 其他 0”稳定排序 | `modes/natureRandomMode.js:20-265` |
| `invite_only` | 不自动发言 | `modes/inviteOnlyMode.js:20-23` |
| `jev` | 队列 + 手动队列（邀请插到最前）；队列空时请 JEV 服务裁决下一批或收场；裁决期间历史变了就作废重来；连续自主裁决有上限 | `jevGroupSessionOrchestrator.js:389-587`，裁决 `modes/jevDecisionMode.js:260-300` |
| `game` | 不自动发言，由对局运行时逐次邀请 | `gc:60`、`gc:1040` |

所有模式的随机数都是 `Math.random`。选人只在一轮开始时做一次（`gc:1162`），成员配置与群配置也只读一次（`gc:1031`、`gc:1096`）。

### 1.3 每位成员的请求

发言路径 `gc:1231-1512`，邀请路径 `gc:2007-2305` 是同一段的另一份拷贝（差异见第 3 节）。

1. 系统提示：成员 `systemPrompt`（没有则“你是X。”）+ `\n\n[群聊设定]:\n` + `groupPrompt`（先替换 `{{VCPChatGroupSessionWatcher}}`）→ Tavern `system_suffix` → 展开工作区占位符。`gc:1232-1248`
2. 历史投影：按 `enableContextMessageWindow` 取最近 N 条（`groupContextWindow.js:32-39`）；每条正文 + 附件文字（`gc:1288-1334`），前面加 `[发言者的发言]: `（已有则不加，`gc:1337-1338`），图片与音视频转 `image_url`（`gc:1343-1378`）；带 `assistantSegments` 的回复展开成工具轮（`groupHostedHistory.js:34-50`）。**角色不按发言者改写**：其他成员的消息仍是 `assistant`。
3. 邀请指令：末尾追加一条 `user`，内容是 `invitePrompt`（默认“[系统邀请指令:] 现在轮到你 {{VCPChatAgentName}} 发言了。”），`name` 是用户名。`gc:1386-1394`
4. Tavern `context_inject`（`gc:1397-1407`）→ 去元思考链（`gc:1410-1433`）→ 上下文净化（`gc:1437-1454`）。
5. 模型：群统一模型优先（`gc:591-606`）；`temperature`、`stream` 取成员配置（`gc:1507-1512`）。
6. 请求体 `gc:307-322`：`messages`、模型参数、`messageId` = `requestId` = 回复标识、`vcpchatExtensions`（时间戳绑定 + `requestContext{groupId,topicId,agentId,agentName,ownerType:'group'}`，`gc:249-297`）、托管原生 FC。
7. 地址：`resolveGroupChatUrl(vcpUrl, enableVcpToolInjection)`（`groupChatUrl.js`）。

回复标识：`msg_group_<用户消息id>_<agentId>_<时间>`（`gc:1191`）；邀请 `msg_group_invited_<群>_<话题>_<agentId>_<时间>`（`gc:2001`）。

### 1.4 请求、收流、保存

- POST 在主进程：`gc:1586`、`gc:2375`。响应头与分片间各一个 500 秒看门狗（`gc:1570-1573`、`gc:1679-1687`）；工具审批挂着时只续期（`streamWatchdog.js:25-36`）。
- 流经 `createStreamSender`（`gh:162-166`）以 `vcp-stream-event` 发给主窗口：`agent_thinking`（`gc:1523`）→ 等 200 ms → `start`（`gc:1660`）→ `data`（每个 SSE 分片原样转发，`gc:1727`）→ `end`（`gc:1712`、`gc:1752`）。非流式是 `full_response`（`gc:1850`）。
- 保存：每位成员结束时整条追加到历史末尾（`appendGroupHistoryMessage`，`gc:394-411`；调用点 `gc:1710`、`gc:1750`、`gc:1845`）。字段见 `gc:133-169`：`role,name,agentId,model,modelSource,assistantSegments?,content,timestamp,id,isGroupMessage,groupId,topicId,avatarUrl,avatarColor`，另加 `admissionToken,admissionTerminal`（`gc:1220-1222`）。窗口不保存群聊回复。
- 出错：写一条正文为错误文字的 `assistant` 消息，然后**继续下一位**（`gc:1466-1479`、`gc:1630-1654`、`gc:1859-1879`）。

### 1.5 一轮进行中的插话与排队

- 话题被占用时，新消息留在 `adm` 的队列里不写历史（`adm:801`）；当前成员保存并释放后才入场（`adm:751-770`）。
- 入场后 `handleGroupChatMessage` 发现上一轮还在：把这一批的占用交给下一位成员，**不再选人**，直接返回（`gc:1150-1155`，`joinOrdinaryRun` `gc:974-1004`）。上一轮已是最后一位时才另起一轮并选人。
- JEV：记一条人类消息或外部消息，把占用交给会话，下一次裁决自然看到（`gc:1125-1141`）。
- 没有用户参与时连续自动轮数上限 8（`adm:837-846`），与单聊相同。
- 排队行来自 `topic-admission:changed`（`topicMessageAdmissionHost.js:144-149`）。

### 1.6 停止

| 操作 | 效果 | 位置 |
|---|---|---|
| 停止按钮（有回复在流）、“中止回复” | 中止当前请求（保留已收到的部分，`interrupted:true`），通知后端中断，取消后面所有成员，没入场的用户消息退回输入框 | `gc:3016-3030`、`gc:2997-3014`、`adm:446-490`、保存 `gc:1782-1803` |
| “中止群聊”、停止按钮（无回复在流） | 当前回复继续到结束；后面的成员与 JEV 裁决取消；排队同上退回 | `gc:3107-3152`、`jevGroupSessionOrchestrator.js:589-620` |

没有“只停这一位、后面的照常”。

### 1.7 重做与邀请

- 重做（`gc:2937-2990`）：等话题空闲 → 从历史里**只删这一条**（须是该成员的 `assistant` 消息，`gc:2952-2958`）→ 发 `remove_message` → 走邀请路径，新回复落在**历史末尾**（界面有确认文案，`messageContextMenu.js:584-591`）。游戏群不允许（`gc:2940-2942`）。
- 邀请（`gc:1938-1960`）：等话题空闲后以邀请路径发言一次；进行中的轮次里，它排在当前成员之后。JEV 群改为插入手动队列，会话没在跑就启动（`jevGroupSessionOrchestrator.js:172-196`）。

### 1.8 命名、未读

- 自动命名：每轮结束（`gc:1925`）、每次邀请结束（`gc:2674`）、JEV 每位成员结束与会话结束（`gc:477-478`）调用 `maybeSummarizeGroupTopic`（`gc:361-381`）：有效消息 ≥ 4 且标题仍是默认名才总结（`topicTitleManager.js:230-299`），成功后发 `vcp-group-topic-updated`（`gh:77-81`）。停止后不做（`gc:1921`）。手动重新生成 `gc:2836-2879`。
- 未读：群聊流程里没有写未读的代码。未读由话题配置里的标记与历史推出（`modules/shared/topicUnread.js:88-96`，计数 `chatHandlers.js:2256`），不受本次改动影响。

### 1.9 发给窗口的事件

| 通道 / 类型 | 发出 | 窗口消费 |
|---|---|---|
| `vcp-stream-event`：`agent_thinking` `start` `data` `end` `error` | `gc` 多处（上文） | `mainChatEventBridge.js:19-31` → `mainChatStreamConsumer.js:12-31`；侧栏说话标记 `itemListManager.js:1031-1052` |
| `full_response` `remove_message` `no_ai_response` | `gc:1850`、`gc:1559/2975`、`gc:1120/1912` | `nonStreamingEventConsumer.js:44-76` |
| `group_queue_state` `group_queue_updated` `group_queue_stopped` `jev_arbitration_started` `jev_arbitration_result` | `jevGroupSessionOrchestrator.js:112-126` 及 `:140-609` | `nonStreamingEventConsumer.js:77-109`（发送按钮状态） |
| `vcp-group-topic-updated` | `gh:79` | `renderer.js:1330` |
| `topic-admission:committed` / `:changed` / `:returned` | `topicMessageAdmissionHost.js:132`、`:147-148` | 历史与排队行、退回输入框 |

## 2. 映射到核心

### 2.1 模型

- 话题标识 `{ownerType:"group", ownerId:<群>, topicId}`。`TopicKey` 已有 `owner_type`，历史路径与单聊相同（`history.rs:127-130`），`store::topic_key` 不用改。
- 一轮 = `Record.round`。所有者在“没有进行中的回复”时按此次序推进：**①排队里有意图就先入场**（与现在的 `advance` 相同，可能产生新的一轮）→ ②计划里还有人，取队首开一条回复 → ③JEV 且计划已空，请主进程裁决 → ④结束这一轮。
- 一条回复的生命周期（`prepare` → 收流 → `settle` → `save`）完全沿用，只是多了“谁在说”。
- 群聊第一波不做工具返回处让出与上下文预算：`has_waiting()`（`topic.rs:789`）对群话题恒为假，`budget` 不给。消息等当前成员说完再入场，与现状一致（`mainChatStreamConsumer.js:107` 本来就跳过群聊）。

### 2.2 `store.rs` 新增

```rust
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode { Sequential, Naturerandom, InviteOnly, Jev }

/// 一轮群聊：谁还要发言。只在群话题里出现。
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Round {
    pub id: String,                      // round_<uuid>
    pub mode: Mode,
    pub answers: Option<String>,         // 触发本轮的消息；邀请、开场、继续没有
    pub plan: Vec<Speaker>,              // 尚未发言的成员，队首是下一位
    pub spoken: BTreeMap<String, u32>,   // 本轮各成员已发言次数（JEV 裁决用）
    pub autonomous: u32,                 // JEV 已连续自主裁决的次数
    pub force_continue: bool,            // JEV“继续”：下一次裁决不得收场
    pub closing: bool,                   // 只停后续：当前回复结束后收场
    pub deciding: Option<String>,        // 正在等的裁决标识 plan_<uuid>
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Speaker { pub agent_id: String, pub invited: bool, pub invite: Option<Invite> }
// 受邀的这一次带的东西（重做要换掉的消息、只给这一位的提示）跟着计划里的位置走：
// 同一位成员可以有几项重做在等，各换各的消息。
pub struct Invite { pub replaces: Option<String>, pub prompt: Option<String> }

pub struct Record   { /* 现有 */ #[serde(default)] pub round: Option<Round> }
pub struct ReplyRecord { /* 现有 */ #[serde(default)] pub speaker: Option<String> }
pub struct Entry {
    /* 现有 */
    #[serde(default)] pub speakers: Option<Vec<String>>, // 指定发言者：邀请、重做
    #[serde(default)] pub remove: Option<String>,        // 入场前只删这一条：重做
    #[serde(default)] pub opening: Option<Opening>,      // JEV：Random | Continue
}
```

`Record::is_empty` 加上 `round.is_none()`。旧记录文件没有这些字段，`serde(default)` 兼容。

### 2.3 命令

`Submit`（`topic.rs:57`）加 `speakers`、`remove`、`opening`，都只对群话题有效。

```jsonc
// 发言
{"topic":{"ownerType":"group","ownerId":"g1","topicId":"t1"},
 "message":{"id":"msg_1","role":"user","name":"用户","content":"@Nova 看看","attachments":[],
            "isGroupMessage":true,"groupId":"g1","topicId":"t1","_metadata":{"groupRequestText":"…"}},
 "trigger":"reply"}
// 邀请：进行中则插到计划最前，否则开一轮只有他
{"topic":G,"trigger":"reply","speakers":["a2"]}
// 重做：话题轮到这项意图时删掉 msg_9（须是 a2 的 assistant 消息，否则这项作废），再请 a2 发言
{"topic":G,"trigger":"reply","remove":"msg_9","speakers":["a2"]}
// JEV 开场（随机一位）/ 继续（强制再裁决一次）
{"topic":G,"trigger":"reply","opening":"random"}
{"topic":G,"trigger":"reply","opening":"continue"}
```

`/v1/chat/stop` 的 `Target`（`mod.rs:113`）加 `scope`，缺省 `all`：

```jsonc
{"topic":G}                    // all：中止当前回复，清空计划，排队里的用户消息退回（= 现在的 gc:3016）
{"topic":G,"scope":"round"}    // 当前回复说完，清空计划并退回排队（= 现在的 gc:3107）
{"topic":G,"scope":"reply"}    // 只中止当前这一位，计划继续（新能力，界面可暂不接）
```

单聊话题只接受 `all`。`withdraw`、`resume`、`confirm-returned` 不变。

### 2.4 `prepare`

每位成员一次 `prepare`，另加一种裁决请求。两者都走现有的 `ask_prepare` / `/v1/chat/prepared`，超时与重连规则不变。

```jsonc
// 核心 → 主进程（host 帧的 prepare 数组里）
{"kind":"reply","topic":G,"id":"reply_ab12","speaker":"a2","round":"round_x","answers":"msg_1",
 "invited":false,"automatic":false,"continuation":false,"compress":false,"prompt":null}
{"kind":"plan","topic":G,"id":"plan_cd34","round":"round_x","answers":"msg_1","autonomous":2,
 "forceContinue":false,"spoken":{"a1":1,"a2":1},"invited":[]}

// 主进程 → 核心
{"topic":G,"id":"reply_ab12","request":{
   "transport":{"url":"…","interruptUrl":"…","apiKey":"…"},"body":{…,"stream":true,"requestId":"reply_ab12"},
   "name":"Nova",
   "author":{"agentId":"a2","avatarUrl":"file:///…","avatarColor":"rgb(…)","model":"…","modelSource":"agent"}}}
{"topic":G,"id":"plan_cd34","plan":{"speakers":["a3","a1"],"stop":null}}   // 或 {"speakers":[],"stop":"conversation_ended"}
```

- `kind` 缺省视为 `reply`，单聊不用改。`Prepared` 加 `plan: Option<Plan>`，`PreparedRequest` 加 `author: Option<Author>`。
- `compose`（`topic.rs:978`）：现在写死 `agentId = topic.owner_id`。群话题改为写 `author.agentId`，并追加 `model`、`modelSource`、`avatarUrl`、`avatarColor`、`isGroupMessage:true`、`groupId`。字段次序照 `gc:149-168`，便于对照旧文件。
- 群聊的请求体在主进程组装（现状如此），`chatCoreHost.accept`（`chatCoreHost.js:29-32`）看到 `topic.ownerType === 'group'` 就不转给窗口，直接调主进程里的组装函数并答复。没有窗口也能跑完一轮。
- 裁决作废：等裁决期间有消息入场，核心清掉 `deciding`，迟到的答复按现有规则拒绝（`topic.rs:705-708` 的 stale），随后重新请求。等价于现在的 `stale_arbitration_discarded`（`jevGroupSessionOrchestrator.js:533-540`）。
- `plan` 答复失败或超时：暂停并说明原因，用户继续时重来（复用 `requeue` 的做法，计划原样保留）。

**留在 JS 一波、之后再进 Rust：** 请求体组装（1.3 的 1–7）、JEV 裁决请求与解析（`jevDecisionMode.js`）。

### 2.5 视图帧

```jsonc
// turn 首帧多一个 speaker（成员标识；名字与头像由窗口从成员表取，终稿里也有）
{"id":"reply_ab12","topic":G,"speaker":"a2","phase":"waiting"}
// queues 多一个 round；null 表示没有进行中的轮次
{"topic":G,"queue":[],"returned":[],"paused":null,
 "round":{"id":"round_x","mode":"sequential","speaking":"a2","plan":["a3"],"deciding":false,"closing":false}}
// activity 每项多 speaker
{"id":"reply_ab12","topic":G,"speaker":"a2","phase":"streaming"}
```

- `view.rs` 改动：`Turn` 加 `speaker: Option<String>`，`Views::open` 多一个参数，`Turn::frame` 首帧与 `Board::activity` 输出它。`round` 由 `topic.rs` 的 `project()` 写进队列那份 JSON，`view.rs` 不必认识。
- 旧事件的去向：`agent_thinking/start/data/end/error/full_response` → turn；`remove_message` → `changes.remove`（见下）；`no_ai_response`、`group_queue_*`、`jev_arbitration_*` → `queues.round`（`deciding:true` = 裁决中，`round:null` = 收场）。JEV 收场原因只用于控制台日志（`nonStreamingEventConsumer.js:80-97`），不再下发。
- 重做要从历史中间删一条，现有 `changes` 只有 `upsert` 和 `removeFrom`。加 `{topic, remove:"msg_9"}`：`Views::removed(topic, id)`，窗口按标识删一条。

### 2.6 `topic.rs` 的改动点

| 位置 | 改动 |
|---|---|
| `advance`（`:579-641`） | 入场循环不变。群话题在 `reply == true` 处不直接建 `ReplyRecord`，改为 `open_round(entry, after, tail)`；循环结束后若没有回复且 `round` 存在，调用 `next_speaker()`（规则见 2.1） |
| `admit`（`:644-674`） | 支持 `entry.remove`（删一条并 `views.removed`；目标不符则返回“作废”）。群话题顺带返回选人要用的历史尾部（最近 9 条的 `role/agentId/content` 与触发消息正文），免得再读一次 |
| `open_round`（新） | 有 `speakers`：进行中则插到 `plan` 最前（`invited:true`），否则新开一轮。否则读群配置与成员名，按模式调 `schedule::plan`；**新一轮取代旧计划里还没发言的人**。计划为空且不是 JEV：不建轮次（即现在的 `no_ai_response`）。JEV：计划为空，直接进入裁决 |
| `next_speaker`（新） | `closing` 或计划空 → JEV 且未达 `maxAutonomousRounds` 则 `ask_plan`，否则 `round = None`。否则取队首建 `ReplyRecord{speaker}`，`ask_prepare` |
| `prepared`（`:704-753`） | 认 `plan` 答复：写入 `round.plan`、`autonomous += 1`、清 `force_continue`；`stop` 则收场 |
| `stop`（`:544-567`） | 按 `scope`：`all` 现有逻辑 + `round = None`；`round` 只退回排队并置 `closing`（没有回复在流时直接 `round = None`）；`reply` 只 `settle(Cancelled)` |
| `settle`（`:865-899`） | 群话题里回复失败不暂停排队，计划照常继续（现状 `gc:1479`、`gc:1653`）。`spoken[speaker] += 1` 只在 `Completed` 时 |
| `requeue`（`:695-702`） | 群话题：成员放回 `plan` 队首，暂停；不往 `queue` 里塞接续项 |
| `has_waiting`（`:789`） | 群话题返回假 |
| `recovered`（`:299-322`） | `round` 随记录恢复；已发出的那条按现有规则补存为失败，计划保留并暂停，用户继续后接着请下一位 |
| `project`（`:408-448`） | 输出 `round` |
| `compose`（`:978`） | 见 2.4 |

`MAX_AUTO_ROUNDS` 的计数不变：由非用户消息触发的一轮记一次。

### 2.7 先移入 Rust 的纯逻辑

新目录 `rust_chat_data_service/src/core/group/`，不依赖 tokio，不读盘：

```rust
// group/mod.rs
pub struct Member { pub id: String, pub name: String }
pub struct Roster {                      // 由 config.rs 读出
    pub mode: Mode,
    pub members: Vec<Member>,            // 活跃成员，按群成员表次序
    pub order: Vec<String>,              // modeSettings.sequential.speakerOrder
    pub tags: HashMap<String, String>,   // modeSettings.naturerandom.memberTags
    pub natural: bool,                   // tagMatchMode == "natural"
    pub max_autonomous: u32,             // modeSettings.jev.maxAutonomousRounds
}
pub struct Line<'a> { pub role: &'a str, pub agent_id: Option<&'a str>, pub text: &'a str }
pub trait Chance { fn next(&mut self) -> f64; }   // [0,1)，测试里按次序回放

// group/schedule.rs
/// `tail`：触发消息之前最近 8 条；`trigger`：触发消息正文（小写化在内部做）。
pub fn plan(roster: &Roster, tail: &[Line], last_assistant: Option<&str>, trigger: &str, chance: &mut dyn Chance) -> Vec<String>;
pub fn mentioned(members: &[Member], text: &str) -> Vec<String>;       // gc:424-432
pub fn invite(plan: &mut Vec<Speaker>, agent_id: &str);                // 去重后插到最前
pub fn opening(roster: &Roster, chance: &mut dyn Chance) -> Option<String>; // jev 随机开场

// group/config.rs（读盘，单独一块）
pub fn roster(app_data: &Path, agents_dir: &Path, group_id: &str) -> io::Result<Roster>;
```

- `config.rs` 读 `AppData/AgentGroups/<群>/config.json` 与 `AppData/Agents/<id>/config.json`（只取 `name`），归一规则照 `gc:619-680`；`Config` 里已有 `app_data` 与 `agents_dir`。
- 抽签次序必须与 JS 一致才能对照：natural 模式“只在自己消息里出现”的成员按成员表次序各抽一次 → 其余未触发成员按成员表次序各抽一次 → 保底时抽一次并取 `floor(r * len)`。排序用稳定排序。
- **对照用例**：`D:/Temp/claude/chat-core/group/scheduling-cases.json`（60 例，由 `gen-scheduling-cases.cjs` 用现有两个 JS 模式跑出：成员、配置、历史、触发消息、按次序记录的随机数、期望的发言者）。Rust 测试读它逐例比对；移植的人把它拷到 `rust_chat_data_service/tests/fixtures/`。

### 2.8 分工

同一波里的各块不碰同一个文件。

**第一波（并行）**

| 块 | 内容 | 文件 |
|---|---|---|
| R1 选人 | `schedule.rs` 与用例测试；`group/mod.rs` 里的类型按 2.7 原样建 | 新：`core/group/mod.rs`、`core/group/schedule.rs`、`tests/fixtures/scheduling-cases.json`；`core/mod.rs` 加一行 `mod group;` |
| R2 群配置 | `config.rs` 与测试 | 新：`core/group/config.rs`（`mod.rs` 里的 `pub mod config;` 由 R1 先写好） |
| J1 请求组装 | 把 `gc:1231-1512` 与邀请路径合成一个函数 `buildGroupSpeakerRequest({groupId, topicId, agentId, replyId, answers, invitePrompt?}) → {transport, body, name, author}`；先拷贝不删。测试：拦住 `fetch` 录下旧路径的请求体，与新函数逐字段比（第 3 节列出的差异除外） | 新：`Groupmodules/groupRequest.js`、`tests/group-request.test.js` |
| J5 游戏 | `gameHandlers.js:130-142` 改用 J1 + 自己的一次请求，不再经过邀请路径 | `modules/ipc/gameHandlers.js` |

**第二波（并行，依赖第一波的接口）**

| 块 | 内容 | 文件 |
|---|---|---|
| R3 状态机 | 2.2–2.6 全部；测试照 `core/tests.rs` 的写法加：顺序三人一轮、插话换计划、邀请插队、三种停止、重做、失败不停轮、重启后保留计划、裁决作废 | `core/store.rs`、`core/topic.rs`、`core/view.rs`、`core/mod.rs`、`core/tests.rs` |
| J2 主进程 | `prepare` 分流（群话题不经窗口）；`kind:"plan"` 调 `jevDecisionMode`；订阅主进程帧做自动命名（`round` 由有到无时调 `maybeSummarizeGroupTopic`） | `modules/services/chatCoreHost.js`、新 `modules/services/chatCoreGroup.js` |

**第三波**

| 块 | 内容 | 文件 |
|---|---|---|
| J3 窗口 | `chatCoreClient.js` 去掉只认 `agent` 的三处（`:9-10`、`:178`），turn 的 `speaker` 进 `context`（`groupId/agentId/agentName/avatar*/isGroupMessage`），认 `changes.remove`；发言、邀请、JEV 按钮、重做、两种停止改发 `chatCoreCommand`；发送按钮与邀请栏读 `queues.round` | `modules/renderer/chatCoreClient.js`、`Groupmodules/grouprenderer.js`、`modules/renderer/mainChatSendOwner.js`、`messageContextMenu.js`、`middleClickHandler.js` |

**第四波**：J4 删除（第 4 节），J6 别处来信改交核心（`topicSponsorDelivery.js:122` 群话题分支，属于“其他历史写入口”那一块）。

## 3. 不应照抄的行为

| # | 行为 | 证据 | 建议 |
|---|---|---|---|
| 1 | 用户发言触发的请求不带 `max_tokens`，邀请触发的带 | `gc:1592-1596` 对 `gc:2381-2386`；`gc:1510` 算了没用 | 统一带上 |
| 2 | 同一条用户消息在不同请求里正文不同：触发它的那一轮用窗口发送时拼好的 `groupRequestText`，之后（下一轮、邀请、重做）改由附件重新拼，实时引用的写法不一样；Tavern 用户后缀只在第一种里有 | `gc:1257-1262` 对 `gc:1288-1334`；`grouprenderer.js:1488-1503` 对 `gc:1310-1317`；后缀 `gc:1088-1092`，邀请路径没有 | 只留一种：一律由历史重拼，后缀对“最后一条用户消息”生效 |
| 3 | Canvas 占位符：发言路径只替换触发消息，邀请路径替换“最后一条用户消息” | `gc:1257-1286` 对 `gc:2044-2047` | 用后者 |
| 4 | 发言者名字的兜底两处不同，邀请路径读一个历史里不存在的字段 | `gc:1254` 对 `gc:2039`（`msg.agentName`） | 用前者 |
| 5 | 出错时存进历史的文字与当场显示的不同，三种写法混用；这条“消息”之后会以 `[某某的发言]: [System Message] …` 进入其他成员的上下文 | 存 `gc:1644`、显示 `gc:1650`；`gc:1473` `[系统消息]`、`gc:1862` `[System Message]`；投影无过滤 `gc:1253` | 用核心的失败终稿；组请求时跳过失败且无正文的回复 |
| 6 | 邀请路径的几种错误事件不带 `messageId`，窗口直接丢弃，用户看不到任何提示；发言路径则把用户消息的标识当回复标识用 | `gc:1969`、`gc:1978`、`gc:1987` 对 `mainChatEventBridge.js:21-25`；`gc:1026`、`gc:1035` | 意图被拒在 `submit` 的返回值里说明 |
| 7 | 请求还没发出就被停止，也存一条空正文的回复，之后以 `[某某的发言]: ` 进入上下文；同一处若是整轮被停则先发 `end` 再发 `remove_message` | `gc:1531-1564`、`gc:1604-1623` | 没发出的请求不留消息（核心现有规则） |
| 8 | 发 `agent_thinking` 后固定睡 200 ms，等窗口建好气泡 | `gc:1530`、`gc:2320` | 删 |
| 9 | 非流式分支只取 `choices[0].message.content`：工具调用丢失，字段缺失时抛异常 | `gc:1840-1842` | 核心只收流式，`stream` 恒为真（单聊已如此，`coreReplyRequest.js:38`） |
| 10 | 插话是否重新选人取决于时机：上一轮还有人没说 → 不选人，`@点名` 无效；刚好是最后一位 → 另起一轮并选人 | `gc:1150-1155`、`gc:974-1004` | 2.6：每条触发回复的消息都选一次人，新计划取代旧计划未发言的部分 |
| 11 | 别处来信（`role:'assistant'`，带 `agentId`）触发的一轮里，发信的成员自己也会被选中回应自己；单聊对同样情形有防护 | 选人无排除：`sequentialMode.js:28-36`、`natureRandomMode.js:68-76`；单聊防护 `topicSponsorDelivery.js:103-105` | `plan` 排除触发消息的作者 |
| 12 | 自然随机读的是顶层旧字段，靠归一时的双写才与设置页一致 | `natureRandomMode.js:41`、`:87` 对 `gc:675-678` | 只读 `modeSettings.naturerandom` |
| 13 | JEV 群里“重新回复”绕过会话：不计入发言次数，说完也不接着裁决；“邀请”却经过会话 | `gc:2978` 对 `gh:293-299` | 重做与邀请同一条路 |
| 14 | 历史消息里带排队日志用的 `admissionToken`、`admissionTerminal` | `gc:1220-1222`、`gc:2168-2171` | 不再写；旧消息原样保留 |
| 15 | 被停止的回复写 `interrupted:true, finishReason:'interrupted'`，窗口没有任何地方读它 | `gc:166-167`；渲染侧检索无结果 | 用核心的 `cancelled` |
| 16 | `send-group-chat-message` 是死代码，只有一个测试在调 | `gh:262-286`；`grouprenderer.js:1534`；`tests/group-queue-no-loss.test.mjs:96` | 删 |

另有一处有意保留但与单聊不同：重做只删一条、新回复落在末尾（1.7）。

## 4. 移完后可删的 JS

**已执行（J4）。** 与下表不同的几处：`Groupmodules/streamWatchdog.js` 没有整个删，留下等待工具审批的四个函数（`gameHandlers.js` 的 `sendGameRequest` 仍用 `isWaitingForToolApproval`）；`topicMessageAdmission.js`、`topicGenerationLease.js` 一并删除，`topicMessageAdmissionHost.js` 只剩 `persist-assistant` 与一份空排队；`tests/group-request.test.js` 原先与旧路径逐字段对照，旧路径删除后改为与对照通过时冻结的结果比较（`tests/fixtures/group-request-golden.json`）。

| 文件 | 删除 | 行数 |
|---|---|---|
| `Groupmodules/groupchat.js`（3,197） | `:93-203` 队列上下文、流上下文、终稿拼装、远端中断；`:394-422`；`:434-482`；`:970-1926` 发言；`:1929-2676` 邀请；`:2933-3163` 重做、停止、JEV 包装、活跃判断。配置、话题、头像、标题、`getGroupSessionWatcher` 与 `:205-322` 的请求体工具留下 | ≈ 2,120（其中约 240 行请求组装并入新的 `groupRequest.js`） |
| `Groupmodules/jevGroupSessionOrchestrator.js` | 整个文件 | 626 |
| `Groupmodules/modes/sequentialMode.js`、`natureRandomMode.js`、`inviteOnlyMode.js`、`baseChatMode.js` | 整个文件 | 39 + 267 + 26 + 53 = 385 |
| `Groupmodules/streamWatchdog.js` | 整个文件（核心已有静默与工具等待两档时限）；连同 `main.js:2495`、`:2552` 的转发 | 75 + 2 |
| `Groupmodules/groupHostedHistory.js` | `createGroupStreamHistory`（`:4-31`） | 28 |
| `modules/services/topicAdmissionGroup.js` | 整个文件 | 54 |
| `modules/ipc/groupChatHandlers.js` | `:22-27`、`:162-174`、`:262-382`（发言、邀请、JEV 四个、停后续、重做） | ≈ 140 |
| `main.js` | `:2594-2603` `interrupt-group-request`；`:1870` 的 `hasActiveGroupWork` | ≈ 11 |
| `preloads/api/groupChat.js` | 发言、邀请、重做、两个停止、JEV 四个 | ≈ 9 |
| `modules/services/topicMessageAdmissionHost.js` | 群聊分支 `:17`、`:138-142` | 6 |
| `modules/renderer/nonStreamingEventConsumer.js` | 整个文件（各类型的生产者都在上面要删的群聊代码里） | 116 |
| `modules/renderer/mainChatSendOwner.js` | 群聊停止分支 `:242-268`、`:280-300` | ≈ 45 |
| `Groupmodules/grouprenderer.js` | `:1373-1408` 停后续的包装；`handleSendGroupMessage` 的入场调用改为一条命令 | ≈ 40 |
| 合计 |  | **≈ 3,650**（新增 `groupRequest.js` ≈ 300、`chatCoreGroup.js` ≈ 120） |

`adm` 里只为群聊接力而设的 `transferToWaiting`、`handoffOwner`、`findWaitingHandoff`（`adm:265-354`、`:588-617`）与 `topicGenerationLease.js` 在群聊移走后没有调用者，随单聊的入场服务一起删，不计入上表。

随之删除或改写的测试（共 1,846 行）：`group-queue-no-loss`（379）、`group-chat-queue-interrupt`（95）、`group-fetch-timeout`（57）、`group-stream-watchdog`（83）、`group-jev-session-orchestrator`（666）、`topic-admission-group*`（84 + 83 + 106）、`group-abort-avatar-and-jev-stop`（293，头像部分另留）。`group-sequential-mode`（77）由 Rust 用例取代。`group-jev-integration-contract`（551）、`group-game-invitation`（757）要改。

## 5. 待决定

1. 第 3 节第 10 条：插话后“新计划取代旧计划”（本文采用）还是照旧“剩下的人接着说、不再选人”。前者顺序模式下当前成员可能连说两次。
2. 一位成员失败后继续下一位（照旧，本文采用），还是像单聊一样暂停。后端整体不可用时照旧会连出几条失败。
3. `scope:"reply"`（只停这一位）是否在界面上给入口。
4. 回复的 `timestamp`：旧代码用结束时刻（`gc:1708`），核心用开始时刻（`topic.rs:990`）。本文随核心。
