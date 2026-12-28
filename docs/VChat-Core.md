# VChat Core 约定

聊天事务由 Rust 持有（`rust_chat_data_service/src/core/`），与 CDS 同一进程。Electron 只提交用户意图、显示视图；JS 专注渲染。

相关文档：单聊请求组装见 `VChat-Core-Context.md`，群聊见 `VChat-Core-Group.md`，主聊天之外的使用方见 `VChat-Core-Others.md`。

## 所有权

- **话题是唯一的单位。** 每个话题至多一个所有者任务，串行推进排队、请求、收流、保存与接续；空闲即退出。话题的身份是历史文件的位置。
- 话题的持久状态只有一份记录（排队、待退回的消息、进行中的回复），视图由它派生。
- 事务与窗口是否存在无关。
- `history.json` 仍是真源，SQLite 与搜索索引仍是镜像。核心写入前比对来源，来源变化就在最新内容上重做；未改动的消息保持原始字节；不为已删除的话题重建目录。

## 规则

- 消息依次入场。工具执行期间收到的消息，在下一个工具返回处接手；模型已经接着写时，等到下一处或回复结束。
- 上下文达到预算时，在工具返回处中止，请主进程先压缩，再接着做原来的任务。
- 停止：保留已收到的部分；没入场的用户消息退回输入框，别处来的消息照常入场但不再触发回复。
- 停止并撤回（`retractWithinMs`）：回复由用户消息直接触发、尚未结束，且那条消息入场至今不超过给定的毫秒数时，回复不保存，那条提问从历史里删除并退回输入框，排在其他退回消息之前。时间按核心的时钟、从消息入场算起，只在当次运行里有效：重启之后一律按普通停止处理。重新回复、续写与来信没有可退回的提问，按普通停止处理；回复已经结束的，什么都不动。
- 请求还没发出就被停止的接续与重新回复，什么都没收到：历史保持原样，不添一条“已中止”。被工具返回处中止的任务已做的部分早已存好，接手它的消息按上面两条处理。
- “已发出”（记录里的 `sent`）的意思是：请求已经交给网络，从此核心不会自己再发一次（否则工具可能重复执行）。它不证明后端收到了。
- 重新回复（`removeFrom`）：要换掉的那条消息连同它后面的内容，在后端开始答复（响应头到达）时才从历史里移除。此前组装失败、超时、连不上、后端报错、被停止或程序退出，历史一个字节都不动：这项重新回复不删旧消息，回到排队并暂停、说明原因，等用户继续或撤回。等待期间，`prepare` 与该回复的视图都带 `replaces`（将被换掉的消息标识），组装方当它们不存在，窗口可以先按换掉后的样子显示。不请求回复的 `removeFrom` 在入场时生效。
- `removeFrom` 不能指向这次提交的消息自己（“从我自己起移除，再把我放回去”）：以 `INVALID_REQUEST` 拒绝，什么都不动。
- `removeFrom` 指向的消息不在历史里：空闲时当场以 `CONFLICT` 拒绝；排队的在轮到它时暂停并说明原因，由用户撤回。不会把消息或回复接在不相干的位置上。它自己的消息已在历史里的（重发），以及上次运行留下的排队，不算在内。
- 失败：排队暂停，等用户继续。没有用户参与时，连续自动回复最多 8 轮；到上限时若有被接手的任务，暂停并等用户继续。
- 同一条消息重复提交只算一次，已经回复过的不再回复：按消息标识认，排队中、正在回复、已在历史里都算（调用方等不到答复后重发不会多出一条）。答复里 `replayed: true`；已在历史里的没有排队项，不带 `id`。
- 回复的时间不早于它的提问，也不早于请求发出时历史里最晚的一条。
- 上游静默 500 秒视为超时；等待工具执行时放宽到 12 小时。保活只说明后端还在：从上一次收到内容算起，总共不超过 12 小时。
- 一条回复怎样算说完：流里收到 `data: [DONE]`，或没有它而最后一帧带着 `finish_reason`（多轮工具调用里中间几轮的不算）。两样都没有、或停在半行上就断开的，是连接中途断了：已收到的正文照存，记为中断的回复（失败，原因“连接在回复结束前关闭”），不当作说完。一条回复收到的字节总数至多 64 MiB（单行至多 8 MiB），超出即按失败收尾，已收到的照存。
- 写入失败：回复留在记录里并持续重试，保存成功前不推进排队。
- 异常退出：重启后补存已收到的部分，排队保留并暂停。已发出的请求不自动重发，避免工具重复执行；尚未发出的由用户继续时重来。
- 话题的所有者意外终止时，立刻从落盘的记录接管，处理方式同异常退出；接管后再次终止的，等下一条命令到来时再接管。话题不会因此一直拒绝命令。
- 请求体写明 `stream: false` 时，上游返回一份完整的 JSON：收齐后一次解析，正文、思考、调用、用量与保存规则同流式；窗口在结束时一次收到全部内容。

## 其他写入口

用户改写或删除消息、附件编辑、分支、压缩、插件，都经 `history` 命令交给话题的所有者，与排队和回复在同一处串行。

- `upsert` 按标识替换一条消息；历史里没有的，插在 `after` 之后：不给 `after` 时放在末尾，`after: null` 是最前面，给的标识不在历史里时放在末尾。连着的几条依次排在一起。`insert: [{ after, messages }]` 是另外几段，各有各的位置，规则相同；一条命令因此能表达多处插入，不必整体替换。`remove` 按标识删除，不存在的标识不算错。`replace` 整体替换。顺序是先替换、再删除、后增改。
- 替换历史里已有的消息时沿用它原来的 `timestamp`：消息进历史的时间由核心定，改写方手里的可能是入场之前的那份。要改时间只能整体替换。
- 内容没变的消息沿用原来的字节（比较方式同 JS 对 `JSON.stringify` 结果的比较：数字按值，键按顺序）；整份都没变时不重写文件，也不产生 `changes`。
- 版本：历史文件内容的 SHA-256（十六进制）。每次 `history` 命令返回改动后的版本；空命令只返回当前版本。带 `expect` 时，只有文件仍是该版本才修改，否则以 `CONFLICT` 拒绝：先核对版本，被拒的命令什么都不改，命中排队中、待退回消息的 `upsert` 也不生效。读—算—写的写入口（压缩、分支）应带上。
- 回复进行中：按标识的增改与删除随时可做，回复保存时仍放回原位；但不能删除进行中的回复所回应的那条消息，也不能增改或删除回复本身，否则以 `CONFLICT` 拒绝（先停止）。整体替换只在请求尚未发出时允许（空闲、暂停、等待主进程组装或压缩），请求发出后到回复存好之前拒绝。
- 还没进历史的消息（排队中、待退回）：`upsert` 命中它们时就地更新，不进历史；之后入场或退回的是更新后的那份。`waiting` 命令给出这些消息的全文，供附件编辑查找引用。改排队消息里的附件就是这两步：`waiting` 找到带那个附件（按消息标识或旧哈希）的消息，改好后 `upsert` 回去；其间消息若已入场，同一条 `upsert` 改的是历史里的那份。
- 话题不存在或已删除时以 `NOT_FOUND` 拒绝，不重建目录。新建话题（写入第一份空历史）不属于聊天事务，仍由主进程完成。

## 就绪握手与能力清单

服务进程就绪时在标准输出给一行握手，其中 `capabilities` 列出这份程序会做的事。主进程（`modules/services/chatDataService/lifecycle.js` 的 `REQUIRED_CAPABILITIES`）照清单核对自己要用的几项，不再逐条试探路由；缺任何一项就不连接，状态为 `blocked`（`CORE_INCOMPATIBLE`），输入框上方写明“聊天核心程序与本应用的版本不一致”，重新构建或更新核心程序后重试。

| 名称 | 含义 |
|---|---|
| `view` | 视图与主进程事件流 |
| `withdraw.returned` | 撤回未入场的用户消息时，移出队列和退回全文及附件同时落盘。已入场的消息仍留在历史里 |
| `group.pin` | JEV 群聊支持指定下一位发言者和一次性指令 |
| `view.origin` | 回复首帧给出排队项标识，可撤回的提问另带标识与入场时长 |
| `attachments` | 附件库的上传与下载 |
| `attachments.text` | 文档附件的正文在组装时向主进程取（`materials` 的 `attachmentText`），单聊与群聊都是 |
| `stop.reply`、`stop.round` | `stop` 认 `reply`、`round`，对不上的答复 `stale: true` |
| `materials.ask` | 组装缺材料时在主进程事件流上发 `materials` |
| `submit.receipt` | `submit` 的回执与 `replayed` |
| `submit.unlessSent` | `submit` 的 `unlessSent` |
| `history.expect` | `history` 的 `expect` 基线 |

新增一项对外的行为时在清单里加一个名字（`rust_chat_data_service/src/core/mod.rs` 的 `CAPABILITIES`）；主进程用到了才加进 `REQUIRED_CAPABILITIES`。

## 命令（Electron 主进程，服务令牌）

| 接口 | 内容 |
|---|---|
| `POST /v1/chat/submit` | `topic`，以及 `message`、`removeFrom`、`trigger`、`prompt`、`immediate`、`options`、`receipt`、`unlessSent`（群聊另有 `speakers`、`remove`、`opening`）；意图落盘后返回 `{ id?, message_id?, replayed, queued }` |
| `POST /v1/chat/stop` | 停止当前回复并清空排队；带 `retractWithinMs` 且提问入场不超过这么久时，连同提问撤回。`reply`（回复标识）、`round`（群聊的轮次标识）指明要停的是哪一个，见下。群聊另有 `scope`（见“群聊”） |
| `POST /v1/chat/discard` | `topic`。删除话题之前调用：停下回复且不保存，排队、待退回的消息与记录一并丢弃。可以重复调用，没有事务的话题也不算错；只在主进程使用 |
| `POST /v1/chat/hold` | `topic`。占住一个空闲的话题（归档、搬移之前），返回 `lease`；话题有回复、排队、待退回的消息或已被占住时以 `CONFLICT` 拒绝 |
| `POST /v1/chat/release` | `topic`、`lease`。放开；凭据不符或已过期的不算错 |
| `POST /v1/chat/import` | `topic`，以及 `queue: [{ message, trigger?, prompt? }]`、`returned: [{ message }]`、`paused`（原因）。接收旧版本留在主进程日志里的排队 |
| `POST /v1/chat/history` | `topic`，以及 `expect`、`replace`、`upsert`、`after`、`insert`、`remove`；返回 `revision` |
| `POST /v1/chat/waiting` | `topic` 可省略（全部话题）；返回 `waiting: [{ topic, id, state, message }]`，`state` 为 `queued` 或 `returned` |
| `POST /v1/chat/withdraw` | `topic`、`id`。撤回一条排队。未入场的用户消息走与停止相同的退回和签收流程，写入失败时仍留在队列中 |
| `POST /v1/chat/resume` | `topic`。继续暂停的排队 |
| `POST /v1/chat/confirm-returned` | `topic`、`ids`。退回的消息已放回输入框 |
| `POST /v1/chat/host` | 主进程的事件流：全部话题的视图，另加 `prepare`、`materials`，以及回复发出时的 `sent` |
| `POST /v1/chat/preparing` | `topic`、`id`：这次组装要先压缩上下文，时限放宽（目前主进程没有调用方） |
| `POST /v1/chat/prepared` | 答复 `prepare`：群话题给请求体与地址或裁决；单聊话题只答 `compacted: true`；或失败原因 |
| `POST /v1/chat/runtime` | 主进程整份推送的运行态（数据目录、当前曲目、系统提示词的追加段落、话题首页、UTC 偏移表），只放在内存里 |
| `POST /v1/chat/materials` | 答复 `materials`：与 `needs` 按下标对应的材料，或失败原因 |

- 停止指明对象：调用方看到的那条回复，在停止到达时可能已经结束，下一条已经开始。`stop` 带 `reply` 时，只有当前回复正是这一条才停；带 `round` 时（只用于群话题，单聊带它以 `INVALID_REQUEST` 拒绝），只有进行中的正是这一轮才停；两样都带则都要对得上。对不上的什么都不做，答复带 `stale: true`。都不带时照旧停下话题此刻的回复（没有回复在显示、只清排队时这样用）。窗口里的入口一律带上：指着某条回复的（“中止回复”、桌宠、辅助对话、语音、划词、独立聊天）带 `reply`，群聊的停止按钮与“中止群聊”带 `round`；辅助窗口重置或关闭时，没有回复在进行就不发停止（暂停的排队留在话题里）。
- 发送、重新回复、续写、心跳都是 `submit`：`removeFrom` 从这条消息起移除；没有 `message` 时只请求回复；`immediate` 在话题忙时拒绝而不排队。`unlessSent: true`（只对非用户消息、`trigger: "reply"` 有效）：排队期间这个话题有请求发出时，这条消息入场时不再请求回复，因为那次请求已看到它报告的事；请求由它自己引起、或在它排队之前已发出的，不算；群话题只算 `speakers` 里成员的请求，别的成员说过不替他回应。
- 回执（`submit` 的 `receipt: { key, fingerprint }`，各 1 到 256 个字符）：同一个 `key` 再来时，不看消息、不再排队，原样给出第一次的答复 `{ id, message_id, queued }` 并带 `replayed: true`，哪怕那项意图早已处理完、程序重启过；`fingerprint` 不同则以 `CONFLICT` 拒绝。回执记在话题的记录文件里，每个话题只留最近 32 条、最多 30 天，随话题的 `discard` 一起清除；超出的旧回执被忘掉后，重发仍按消息标识去重。只剩回执的话题没有所有者。
- 占住（`hold`）期间到达的 `submit`、`import`、`history` 不拒绝也不丢：在核心里等着，`release` 之后按到达的先后照常处理；话题若在这期间被删除或搬走，它们以 `NOT_FOUND` 结束，原文留在调用方。这三种命令会写历史或引出回复，不能与归档、搬移同时进行。持有方 30 秒内没有放开的，核心自动放开。其他命令不受影响。
- `import`：按消息标识，已在排队、待退回、正在回复或历史里的不再接收，所以可以重复提交；用户消息一律请求回复，其余按 `trigger`。给了 `paused` 且确有新接收的排队时，排队先暂停并显示这个原因，等用户继续。话题不存在时以 `NOT_FOUND` 拒绝。
- `options` 是提交方给组装的参数（JSON 对象，至多 64 KiB），随排队项保存（重启后仍在）；接续沿用原任务的，合在一轮回应的来信以最后一封的为准、没有则沿用前一封的。它会写进记录文件，不放地址与密钥。单聊话题里核心认四项，类型不对的当作没给，别的键不认：`model`（非空字符串，换掉 Agent 配置里的模型）、`systemPromptAppend`（字符串，追加在系统提示词后；给了就不再加运行态里的追加段落）、`stream: true`（不论 Agent 设置都流式）、`sideChat: { parentTopicId, contextMode }`（`contextMode` 为 `parent-snapshot` 时，子话题目录里固化的父话题快照排在它自己的历史之前进请求）。群话题不认这几项。
- **单聊与群聊话题的请求都由核心自己组装并发出**（`core/context/`，单聊的约定见 `docs/VChat-Core-Context.md`，群成员的见 `docs/VChat-Core-Group.md` §4）：读设置、Agent 与群的配置、历史，核对上下文预算（群聊不做），组装，发给后端。普通请求不需要任何窗口，也不需要主进程连着。只有两件事要问别人，都在主进程事件流上，时限、超时与重连后的补问规则相同（60 秒；压缩 25 分钟；重连后还在等的再给一次；等不到或答复为失败，排队暂停并说明原因）：
  - `materials: [{ topic, id, ask, needs }]`：这次请求要用而只有主进程拿得到的材料（附件帧、实时引用、工作区占位符、Canvas、HTML 净化）。主进程答 `POST /v1/chat/materials`，带回 `ask`：同一条回复可能先后问几次，每次的 `ask` 不同，核心只收正在等的那一次的答复。
  - `prepare: [{ topic, id, kind: "compact", through, replaces }]`：上下文放不下（估算达到上限的 85%），或接续的任务此前因预算中止（`compress`），请主窗口先把历史压缩到 `through` 为止（`null` 为全部）。窗口经核心的写入口改完历史后答 `prepared { topic, id, compacted: true }`，核心重读文件再组装；压缩后仍放不下、这一轮自己就放不下、或没有可用的窗口，排队暂停并说明原因。一条回复只请求压缩一次。群话题不压缩。`prepared` 不接受请求体。
- 请求发出的那一刻（交给网络之时，不等后端答复），主进程事件流上该回复的 `turns` 项带一次 `sent: { name, body }`（署名与完整请求体；窗口的视图没有这一项）；群聊另带 `author: { agentId, avatarUrl, avatarColor, model, modelSource }`。请求体可能内嵌整份附件，而等工具可以等上半天，所以核心不一直留着它：交给主进程之后再留 30 秒，这期间重连的还能再拿到一次；之后重连、或回复已经结束的，不再给。`chat:request-start` 挂钩、模型使用次数、调用轨迹、心情都从它开始（`modules/services/chatCoreEffects.js`）；群聊的回复只进调用轨迹。
- 群话题的 `prepare` 只剩 JEV 裁决（`kind: "plan"`，见 `docs/VChat-Core-Group.md` §4）；60 秒内没有答复或答复无效，排队暂停并说明原因。
- 回复完成且上游报告了用量时，存入历史的消息带 `contextUsage: { inputTokens, outputTokens?, prefixEstimate? }`；停止或失败的回复不带。`prefixEstimate` 与 `budget: { base, limit }` 由核心自己算（`context/estimate.rs`），后者只用来决定何时在工具返回处中止并压缩，不进消息；群聊两项都没有。
- 后端支持在工具返回处让出时（响应头 `x-vcp-tool-loop-handoff: 1`），预约与撤销逐个发送，前一个有了答复才发下一个：后端按 `revision` 与 `handoffId` 判断新旧，撤销若抢在它对应的预约之前到会被拒绝，预约随后生效，后端就在下一个工具返回处空等。中止不排在它们后面，立刻发出。
- 桌宠、心情、通知、自动命名、调用记录等附带功能订阅主进程事件流，不再挂在请求代码上。

## 附件（服务令牌）

不在消息里内嵌图片数据的客户端，先把原始字节交给核心，消息里只带返回的附件对象（`core/attachments.rs`）。文件进 `UserData/attachments/`，与桌面端 `fileManager.storeFile` 是同一处、同一种写法：文件名是“内容的 SHA-256 + 原扩展名”，同样的内容只存一份；两边对同一份用例核对（`rust_chat_data_service/tests/fixtures/attachment-parity.json`）。模型收到的仍是 base64：组装请求时照旧向主进程取 `attachmentFrames`。

```
POST /v1/chat/attachments?name=%E7%8C%AB.png        正文是原始字节，不是 JSON 或表单
Content-Type: image/png
→ 200 {"ok":true,"existing":false,"textExtraction":"notApplicable","attachment":{
    "type":"image/png","src":"file://D:\\…\\UserData\\attachments\\5f1c….png","name":"猫.png","size":48213,
    "_fileManagerData":{"id":"attachment_5f1c…","name":"猫.png","internalFileName":"5f1c….png",
      "internalPath":"file://D:\\…\\5f1c….png","type":"image/png","size":48213,"hash":"5f1c…",
      "createdAt":1798261247000,"extractedText":null,"imageFrames":null,"pdfMeta":null}}}

GET /v1/chat/attachments/5f1c…            （或 5f1c….png，即 internalFileName）
Range: bytes=0-1023
→ 206  Content-Type: image/png  Content-Length: 1024  Content-Range: bytes 0-1023/48213  ETag: "5f1c…"

GET /v1/chat/attachments/5f1c…?thumb=200
→ 200  Content-Type: image/jpeg  ETag: "5f1c…-t256"
```

- 上传：文件名在查询参数 `name` 或请求头 `x-attachment-name`（百分号编码的 UTF-8），类型在 `Content-Type` 或查询参数 `type`；没给类型时按扩展名补（同 `storeFile` 的那张表，`.webp` 等不在表里的要自己给）。边收边写边算哈希，至多 64 MiB（`MAX_UPLOAD_BYTES`），超出以 413 `PAYLOAD_TOO_LARGE` 拒绝。文件名不收路径分隔符、控制字符与 `: * ? " < > |`，扩展名只能是字母、数字、`_`、`-`（400）。声明为图片的，文件头须对得上（415 `TYPE_MISMATCH`）。同样的内容再传一次得到同一个对象，`existing: true`。
- `attachment` 原样放进消息的 `attachments`，与窗口发出的消息同形；路径里的数据目录用主进程推来的写法（`userDataRoot`），与桌面端写进历史的逐字相同。`submit` 的新消息里，带哈希且路径指向附件库的附件须已在库里，否则以 `INVALID_REQUEST` 拒绝并写明是哪一个；实时引用、没有哈希或路径在别处的附件不核对。已在历史里的消息不拦（重复提交照旧答复；重新回复不带消息，文件没了就不带图发出，正文里仍有 `[附加图片: 路径]`）。
- 正文不在上传时取：桌面端附加文本、PDF、docx 时会取出 `extractedText`（PDF 另有页面图像），上传的答复里是 `textExtraction: "notExtracted"`。第一次用到它的请求组装时，核心向主进程取一次（`materials` 的 `attachmentText`）并写回历史，取不到的在请求里写明“正文提取失败”，见 `VChat-Core-Context.md` §6。图片、音频、视频不受影响（`notApplicable`）。
- 下载：整份或单段 `Range`（多段按整份给），`ETag` 是哈希，支持 `If-None-Match`；类型按文件头，认不出的按扩展名。`thumb` 是缩略图的边长，向上取到 64、128、256、512、1024 中的一档，给出不超过这个边长的 JPEG（不放大，按拍摄方向摆正，透明处垫白），存在 `attachments/.thumbs/` 里（至多 256 MiB，超出时从最早做的删起）；只做 PNG、JPEG、GIF、WebP、BMP，别的以 415 `NOT_AN_IMAGE` 拒绝，文件头里的尺寸超过 5000 万像素的以 422 `IMAGE_TOO_LARGE` 拒绝，不去解码。
- 这两条接口与其他命令一样只认服务令牌、只在本机回环地址上；远端客户端怎样接入是另一项尚未确定的设计。

## 主进程里的投递

- 插件回信与派工、桌宠闲聊统一走 `modules/services/topicSubmission.js`，单聊与群聊话题都交给 `submit`（群话题的 `ownerType` 为 `group`，不带 `prompt`）。窗口里的发送、重新回复、续写、心跳、停止，以及群聊的邀请、JEV 开场与继续、重做，都是 `chatCoreCommand`。
- 群话题的 `prepare`（`kind:"plan"`，JEV 裁决）由主进程的 `modules/services/chatCoreGroup.js` 答复，不转给窗口；它同时照事件流做一轮结束后的自动命名。成员的请求体由核心组装，调用轨迹由 `chatCoreEffects.js` 照 `sent` 记录。
- 后台结果：`modules/services/asyncResultDelivery.js` 只有一条路径 `sync()`——向 VCPToolBox 取带发起对话、未确认的异步结果（`GET /v1/async-results/undelivered`），逐条作为署名“后台任务”的来信交给那个话题，核心收下后确认（`POST /v1/async-results/ack`）。核心就绪、VCPLog 连上、收到带 `conversation` 的推送时各同步一次，推送本身只当提醒。消息标识与回执按“插件 + 任务”生成，重交不多一条、不多一轮。发布不超过 10 分钟的请求回复（`unlessSent`，群话题用 `speakers` 请发起的成员接着说），更早的只放进话题（`trigger: "none"`）。结果正文由服务器换入历史里的 `{{VCP_ASYNC_RESULT::…}}` 占位符。
- 派工的幂等凭据是话题配置里的 `taskDispatch` 与固定的首条消息标识；核心按标识去重，重发不重复写入、不重复回复。
- 主进程交出去的 `submit` 一律带回执（调用方没给的由 `chatCoreHost` 生成）：没等到答复（超时、连接断开）时带着同一份回执再问，核心已经收下的原样答复（`replayed`），只有明确被拒或根本没发出去才算失败；始终问不到的以 `SUBMIT_UNCONFIRMED` 如实说明，答复里带着这次用的 `receipt`。窗口把草稿放回输入框时记下这份回执与消息标识（`modules/renderer/unconfirmedSubmits.js`，存在 `localStorage`，窗口重新加载后仍在）；用户原样重发时带上同一份，已经收下的不会多出一条。草稿改过、被清掉或过了一天的，按新消息发。会在占住的话题上等着的 `submit`、`import`、`history` 等 45 秒，比核心替持有方占的 30 秒久。
- 心流锁的派工请求一步一记：`pending` →（认领）`claimed` →（第一轮心跳已交给核心）`consumed`。第一轮心跳带回执 `flowlock:<requestId>`；停在 `claimed` 的请求下次启动时接着做，不漏也不多发一轮。
- 退回的消息放回输入框后，草稿写到磁盘（`composer-drafts:save`）才 `confirm-returned`；没存成不签收，核心下次给出排队时再试，输入框里不放第二遍。语音与划词窗口没有草稿文件（每次打开是新话题，存了也没处取）：放回输入框的字等用户发出或清掉之后才签收；没处理就关窗的不签收，核心继续留着，主窗口打开那个话题时放回它的输入框、存草稿、再签收。
- 整份保存历史（`save-chat-history`、`save-group-chat-history`）必须带调用方读到的基线 `expectedHistory`，不带的以 `HISTORY_BASELINE_REQUIRED` 拒绝；回复的终稿由核心保存，窗口不整份回写。
- 核心不在运行时（`chat-core:state` 为 `restarting`、`blocked`、`stopped`）：主窗口输入框上方、语音与划词窗口的提示行、独立聊天的状态行都写明现状，发送先拦下，草稿不动；画面上还在回复中的气泡停在原处（动画定格），恢复后视图重连，照第一帧接着画或按历史重画。
- 派工另带回执（`receipt`），首条留言由核心认出重发。归档、搬移前向核心 `hold`，做完 `release`。旧版 `TopicMessageQueue/pending.json` 里的单聊与群聊排队在启动时经 `import` 交给核心（`modules/services/legacyQueueImport.js`），交成的才从日志去掉。
- 排队中、待退回消息的附件读取与改写经 `coreHistoryWriter.js` 的 `createQueuedMessageSource`（`waiting` 加 `upsert`）。
- 聊天回复的停止是 `stop`；`interrupt-vcp-request` 只用于中止不经核心的直接请求（上下文压缩）。

## 视图（窗口直连，只读令牌）

`POST /v1/chat/view`，`{ topics, intervalMs }`，返回 SSE。每个窗口一条连接；同一来源的 HTTP/1.1 连接上限为 6。

```
{ reset?, changes?, reread?, queues?, turns?, activity? }
```

- 回复首帧的 `entryId` 对应提交回执的 `id`。本次运行中新入场、可随停止退回的提问另有 `questionId` 和 `questionAgeMs`（核心发帧时距入场的毫秒数）。主窗口先显示点击效果，按标识与视图核对，撤回仍由核心按收到停止命令时的时长决定。预览不写历史，退回仍以核心给出的全文和附件为准。
- 每个订阅者一个游标，每帧是“上次之后的全部新内容”。读得慢自然合并，不丢失、不重复；无人观看的话题不产生正文帧。
- 第一帧 `reset: true`，含进行中回复的完整内容。窗口先订阅、再读历史；刷新、重连、切换话题走同一条路。
- `changes`：历史的改动，`{ topic, upsert, after }`、`{ topic, remove: [标识] }` 或 `{ topic, reread: true }`（整体替换，或有消息插到了最前面，应重读历史）。`upsert` 按标识替换，没有则放在 `after` 之后，`after` 为空时放在末尾。
- `reread`：这些话题的改动已过保留期（30 秒），应重读历史。
- `queues`：`{ topic, queue, returned, paused }`，每次给出全部。排队项含标识、消息标识、正文开头（`preview`）、`continuation`，群聊另有 `speakers` 与 `redo`；退回项含完整消息。马上入场的消息不算排队。空闲的话题核心不一直记着（所有者退出 30 秒后清除，`discard` 的当场清除）：刚订阅的窗口对它订阅的每个话题都会得到一项，没有记着的就是空的那一份；落后的订阅者没看到它空了的，也补一份空的。
- `turns`：`{ id, topic?, replaces?, append?, draft?, phase?, error?, gone? }`。`replaces` 随 `topic` 一起、只在旧消息还没换掉时给出：后端开始答复时会换掉的消息标识，此刻它们还在历史里；换掉时另有 `remove` 改动，后端没有答复过就结束的则什么都没换。`append` 的每项是 `{ part, text | reasoning | calls }`；`draft` 每次给出完整草稿，`null` 表示清除；`gone` 表示应重读历史。
- `turns` 项里的上下文读数（输入框的上下文压力计用；不是正文，不进历史，也不整片转发后端的分片）。三样各只留最新的一份，订阅者没看过才给，落后或中途订阅的只拿到当前的：
  - `usage: { inputTokens, outputTokens, at }`：这条回复最近一次请求的用量，后端一报告就给（多轮工具调用时每轮一次，不等回复结束）。只带输出的尾帧并入同一次请求；标为估算的不算。`at` 是报告时这条回复已有正文的长度（UTF-16 单元），窗口只把它之后的正文算作增量。
  - `inputAudit: { items: [{ kind, round?, count?, chars?, tokensEstimate?, width?, height?, source?, name? }], truncated? }`：这次请求的输入来源明细（后端 `vcp_input_audit`，只留这些字段，至多 200 项），随它所属的 `usage` 一起给；换了一次请求而新的没有明细时不再给，窗口按输入量变了自行作废旧的。
  - `checkpoint: { tokensBefore, tokensAfter, triggerTokens?, waitTokens?, tokenParts?: { system, archive, retained, tail } }`：后端的上下文存档已生效（`vcp_checkpoint`）。它之前报告的 `usage` 与 `inputAudit` 随之作废；同一帧里另有 `usage` 时，那是存档之后的请求，窗口先处理 `checkpoint`。只有读数的帧不把 `phase` 改成 `streaming`。
  - 主进程事件流的 `settled` 另带 `pressure: { usage?: { inputTokens, outputTokens }, inputAudit?, checkpoint? }`：回复结束时的这三样，经 `chat-core:finished` 的 `pressure` 交给窗口，没在看这个话题的窗口靠它补上读数。
  - 窗口一侧：`chatCoreClient.onTurn` 给出 `{ type: 'checkpoint', checkpoint }` 与 `{ type: 'usage', usage, inputAudit }`，`chatCoreFinishEffects.js` 照后端分片的形状交给 `composerContextPressure.js` 的 `acceptPressureEvent`，取舍与“上下文存档已生效”的提示仍由它决定。
- `phase`：`waiting`、`streaming`、`completed`、`cancelled`、`failed`、`retracted`、`unsaved`。`retracted` 表示回复随提问一起撤回，不在历史里。
- 主进程的事件流里，回复结束并存好的那一帧另带 `settled: { message, usage?, lastUsage?, finishReason?, model? }`：`message` 是存入历史的消息；`usage` 是第一轮的用量（`inputTokens`、`outputTokens`、`totalTokens`、`cachedInputTokens`、`reasoningTokens`，没有的省略），`lastUsage` 是之后的轮次最后报告的用量；`finishReason` 与 `model` 是上游给出的原值。窗口的视图不带这一项。重连后 30 秒内结束的回复会再次给出，主进程按标识去重。
- 回复结束之后的事在主进程做（`modules/services/chatReplyFinish.js`，订阅 `chatCoreHost.onFinished`）：系统通知、话题自动命名、心流锁的下一轮。窗口不在或正在刷新都照做，每条回复只做一次，账记在 `AppData/ChatCoreEffects/ledger.json`，一步一记：通知不能重做，先记后做（记完没弹出就退出的不补）；自动命名与心流锁可以重做，先做后记，没记上的重启后补做一次。重连、程序重启后再给出的同一条不重做；见过开头、没等到结局就退出的回复，下次启动时到历史里按标识找回结局补做，结局处理到一半的按账上记的结局接着做。账写不成时记日志并重试，不吞掉。`chat-core:finished` 只给窗口刷新显示用，错过不补，窗口载入时各处从现状读起。
- `activity`：全部进行中的回复，供侧栏使用。
- 视图只说“是什么”，不含 HTML 与样式。`intervalMs` 由窗口的渲染调度决定。

## 渲染侧职责

块级解析、动画岛、公式与代码、DOM 差分、帧预算、可见性与滚动，全部由 JS 决定；核心不为它们保留状态。

## 群聊

群聊话题（`ownerType: "group"`）与单聊话题用同一个所有者。模块划分与主进程一侧见 `docs/VChat-Core-Group.md`。

- **一轮 = 一份发言计划 + 依次进行的若干条回复。** 任一时刻只有一条回复在收流。计划记在话题的记录里（`round`），重启后仍在。
- 没有回复在进行时，按此次序推进：排队里的意图先入场 → 计划里还有人，请队首发言 → JEV 群且计划已空，请主进程裁决 → 这一轮结束。
- 每条要回复的消息入场时都选一次人（顺序、自然随机、JEV 的点名），**新计划取代旧计划里还没发言的人**；受邀而尚未发言的成员留在新计划最前。选不出人（如仅邀请模式）就不开这一轮。发信的成员不回应自己。选人只读 `AppData/AgentGroups/<群>/config.json` 与各成员的 `name`。
- 一位成员的回复失败（上游报错、超时）不停下这一轮，后面的人照常说。请求组装失败或超时则暂停，这位成员回到计划最前，用户继续时重来。
- 群聊不在工具返回处让出，也不做上下文预算：消息等当前成员说完再入场。停止不撤回提问。请求没发出就被停止的发言不留消息。
- 存入历史的回复写发言成员：`role, name, agentId, model?, modelSource?, content…, timestamp, id, isGroupMessage, groupId, topicId, avatarUrl, avatarColor, isThinking, finishReason`；`model` 到 `avatarColor` 来自 `prepared` 的 `author`。
- 异常退出：已发出的那条补存为失败；计划保留并暂停，用户继续后接着请下一位。等着的裁决作废，继续时重新请求。只停后续的一轮、以及没人要说也不用裁决的一轮，重启后不再保留。
- 游戏群不经核心发言：`submit` 以 `CONFLICT` 拒绝。群配置读不到时以 `NOT_FOUND` 拒绝。

命令上多出的部分（都只对群话题有效，用在单聊话题上以 `INVALID_REQUEST` 拒绝）：

| 命令 | 内容 |
|---|---|
| `submit` 的 `speakers: [成员]` | 邀请：一轮进行中则插到计划最前（已在计划里的同一位不再说第二遍；他还没做的重做各留各的），否则开一轮只有他们。须是活跃成员。带 `prompt` 时只给这一位 |
| `submit` 的 `remove: 消息标识` | 重做，须与恰好一位 `speakers` 同用、不带消息：那条消息须是这位成员的回复（空闲时当场核对，不符以 `CONFLICT` 拒绝；排队的在轮到它时不符则作废）。那一条在后端开始答复这位成员的请求时才移除（同重新回复：`prepare` 与视图带 `replaces`），新回复落在末尾。同一位成员的几项重做一起在等时各做各的（每项换掉自己那一条，后到的先做）；同一条消息的重做只做一次 |
| `submit` 的 `opening` | 只用于 JEV 群，不带消息与发言者。`"random"`：随机一位开场，开新的一轮；`"continue"`：下一次裁决不得收场，自主裁决的次数重新算 |
| `stop` 的 `scope` | 缺省 `all`：中止当前回复，清空计划，排队里的用户消息退回。`round`：当前回复说完，计划清空、排队退回（视图里 `closing: true`）。`reply`：只中止当前这一位，计划继续。单聊只接受 `all`。三种都可带 `reply`、`round` 指明对象，对不上的不动（`stale: true`） |

群话题不接受 `removeFrom`。有 `round` 的话题算忙（`immediate` 被拒，答复里 `queued: true`）。

`prepare` 在群话题里有两种，都由主进程答复，时限与重连规则同前：

```jsonc
// 请一位成员发言。除单聊已有的字段外多出 kind、speaker、round、invited
{"kind":"reply","topic":G,"id":"reply_…","speaker":"a2","round":"round_…","invited":false,
 "answers":"msg_1","automatic":false,"continuation":false,"compress":false,"prompt":null,"options":null,"replaces":[]}
// 答复：request 里多一个 author；agentId 须是 speaker
{"topic":G,"id":"reply_…","request":{"transport":{…},"body":{…},"name":"Nova",
   "author":{"agentId":"a2","avatarUrl":null,"avatarColor":"rgb(…)","model":"…","modelSource":"agent"}}}

// JEV 裁决。autonomous 是这一轮已经做过的裁决次数；invited 是上次裁决之后受邀发过言的成员
{"kind":"plan","topic":G,"id":"plan_…","round":"round_…","answers":"msg_1","autonomous":0,
 "forceContinue":false,"spoken":{"a1":1},"invited":[]}
// 答复：下一批发言者，或收场（给了 stop，或 speakers 为空）
{"topic":G,"id":"plan_…","plan":{"speakers":["a3","a1"],"stop":null}}
```

- 单聊话题的 `prepare` 只有 `kind:"compact"`（见上）。
- 等裁决期间有意图入场（消息、邀请），这次裁决作废，迟到的答复以 `CONFLICT` 拒绝，随后重新请求。裁决失败或超时：暂停并说明原因，计划原样保留。
- 自主裁决达到 `modeSettings.jev.maxAutonomousRounds`（开轮时读取）后不再请求，这一轮结束；用户消息开新的一轮，次数从零算。

视图上多出的部分：

- `turns` 首帧与 `activity` 每项带 `speaker`（成员标识）。
- 群话题的 `queues` 每项带 `round`：`{ id, mode, speaking, plan, deciding, closing }`，`null` 表示没有进行中的一轮。`speaking` 是正在发言的成员，`plan` 是还没发言的成员。请求发给主进程之前，`round` 已是那次请求对应的样子。单聊话题没有这一项。
- 重做移除的那一条以现有的 `changes: { topic, remove: [标识] }` 给出。

## 不在核心内的部分

- 单聊的上下文压缩（压缩请求、摘要与历史改写）由主窗口完成。
- 群成员的请求体与 JEV 裁决由主进程完成。
- 游戏模式的群不经核心发言，由 `modules/ipc/gameHandlers.js` 自己发请求；公开事件经 `HistoryMutationQueue` 化成 `history` 命令。
- 话题历史的其他改动（编辑、删除、分支、压缩提交、附件、工具卡片、插件）在主进程的 `HistoryMutationQueue` 汇合，由 `modules/services/coreHistoryWriter.js` 化成 `history` 命令：读文件时记下版本，写时带 `expect`；能按标识表达的用 `upsert` / `remove`，否则整体替换。
- 新建话题（含辅助对话子话题）的第一份空历史仍由 JS 写文件，此后归核心。
- 话题命名、翻译、摘要、学术任务等一次性请求不是聊天事务，不经核心。
- 退出前的确认：有回复在流（`chatCoreHost.hasActiveWork`），或有进行中的一轮群聊（`chatCoreGroup.hasActiveRound`，停着等用户处理的不算）。
