# VChat Core：单聊请求体组装

单聊话题（主聊天、辅助对话、语音、划词、独立聊天）的请求体由核心自己组装并发出（`rust_chat_data_service/src/core/context/`）。窗口只在核心要求压缩上下文时参与（`modules/chat/coreReplyRequest.js`）。群聊成员的请求体同样由核心组装（`core/context/group.rs`），发送流程、运行态与材料的交法与本文相同，规则、夹具与已知差异见 `docs/VChat-Core-Group.md` §4。

## 1. 验收夹具

```
tests/core-request/
  make-fixtures.mjs   生成合成夹具的输入部分（内容都是编的）
  workspace-index.mjs 夹具与测试用的工作区索引替身
  fixtures/<名字>/
    fixture.json            说明、覆盖项、时区、核心给出的请求、运行态（runtime）
    app-data/               settings.json、Agents/<id>/config.json、regex_rules.json、
                            UserData/<id>/topics/<话题>/history.json、VCPChatTarven*.json、songlist.json
    expected.body.json      请求体的全部字节（单行，无换行）
    expected.meta.json      随请求体使用的其余字段：地址、密钥、name、prefixEstimate、budget
    recorded.materials.json 主进程一侧给出的材料（见 §4），Rust 测试直接当作主进程的答复
  record-base.mjs     在一份旧 JS 链路的检出上按某个入口的写法录下期望（见下）
  make-date-corpus.mjs、date-parse.json   日期字符串与 V8 `new Date()` 结果的对照表
```

- `core/context/tests.rs` 的 `request_bodies_match_the_recorded_fixtures_byte_for_byte` 逐字节比对，是请求体的唯一依据（`npm run test:cds`）。
- `tests/core-request-fixtures.test.mjs` 只检查夹具本身：覆盖项齐全、`expected.body.json` 是单行的规范 JSON。
- `expected.*` 与 `recorded.*` 是用旧 JS 链路录下的，该链路已从仓库删除。要重录或新增夹具：检出请求体移入核心之前的提交（`17d54fc1`，带 `node_modules`），运行 `node tests/core-request/record-base.mjs <旧检出> <夹具目录> --write`（`--check` 只比对）。`fixture.json` 的 `surface` 指明按旧链路的哪个入口录：缺省是主窗口发送，另有 `voice`、`assistant`、`continue`（续写与心流锁心跳）；各入口自己拼参数的几行抄录在录制器里。旧链路表达不了的夹具（`automatic-invite`、`continuation`，以及带 `prefixEstimate`/`budget` 的估算）对照核心的输出人工核定。
- 请求体是 `JSON.stringify` 的结果，核心以 `RawValue` 原样转发。

夹具里下列内容是固定替身，不来自真实实现：

| 替身 | 原因 |
|---|---|
| 图片/音频/视频的 base64 帧（`runtime.attachmentFrames`） | 实际实现用 sharp 缩到 800px 并重编码为 JPEG，结果随 libvips 版本变化 |
| 实时引用的读取（`runtime.liveReferences`） | 读的是用户磁盘上的文件，含搬家重定位与编码探测 |
| 工作区目录树（`runtime.workspaces[].tree`） | 是主进程内存里的索引；占位符的解析与排版仍是真实代码 |
| Canvas 内容（`runtime.canvas`） | Canvas 窗口的状态 |
| 桌宠窗口状态（`runtime.deskPet`）、当前曲目（`runtime.music`）、ProjectForge 首页（`runtime.projectHome`） | 运行态；挂钩本身（`petStream.js`）、音乐注入、首页写入都是真实代码 |
| `agentDataPath`（`runtime.userDataRoot`） | 真实值是本机路径，夹具用固定的虚拟路径 |
| `modelUsageTracker` | 真实模块会写仓库里的统计文件 |

## 2. 组装顺序

`context::build(inputs, runtime, materials)` 是纯函数；缺材料时返回 `Failure::Missing`，取到后重走。顺序决定输出字节，修改时须保持。

| # | 步骤 | 模块 |
|---|---|---|
| 1 | 读 `settings.json`、Agent 配置（`regex_rules.json` 存在时取代 `stripRegexes`）、历史、规则仓库、歌单；应用 `submit.options` | `inputs` |
| 2 | 去掉 `isThinking` 与将被换掉的消息；辅助对话的父话题快照排在最前 | `mod` |
| 3 | 只留最新可用快照之后的历史，按 `contextMessageWindowSize` 截取（不从孤立的工具结果开始） | `select` |
| 4 | 分段保存的原生调用展开为多轮；末尾追加临时提示（续写、自动回复邀请或 `prompt`） | `select`、`turns` |
| 5 | 解析会话配置：规则（含会话级开关、原生 FC 开关）与工作区 | `rules` |
| 6 | 逐条生成正文：剥掉隐藏的工具结果块，附件写成文字说明，图片与音视频用帧 | `content` |
| 7 | 用户正则规则（按回合深度与角色筛选，当前用户消息不处理） | `regex_rules` |
| 8 | 用户后缀规则；当前用户消息里的 `{{VCPChatCanvas}}` 换成 Canvas 内容 | `rules`、`mod` |
| 9 | 系统提示词：话题前缀、`{{AgentName}}` 替换后的提示词、`systemPromptAppend`（三段各去两端空白，空行相连）；系统后缀规则；展开工作区占位符；按深度注入规则 | `system`、`mod`、`rules` |
| 10 | 规范化消息；追加运行态段落（桌宠等） | `body` |
| 11 | 定接口地址（`enableVcpToolInjection` 决定路径） | `body` |
| 12 | 音乐：播放列表放在系统提示词前，当前曲目与点歌台放在后 | `system`、`body` |
| 13 | 剥思维链（设置打开时除外）、再剥一遍隐藏块、较早的助手消息 HTML 转 Markdown（开启净化时）；快照消息跳过这三项 | `content`、`body` |
| 14 | 模型参数（去掉未设置的可选项）、`vcpchatExtensions`（时间绑定与请求上下文）、ProjectForge 首页、原生 FC、序列化 | `body` |

`estimate` 另给出 `prefixEstimate`（回复之前历史的估算）与 `budget`（工具返回处接力用），估的是历史文件与 Agent 原始提示词。

旧 JS 组装模块（`chatContextPipeline.js` 等）仍保留，供学术任务、输入框上下文压力、输入优化与压缩使用。两侧改动组装规则时须对照。

## 3. 与 JS 语义一致的要求

- **JSON 输出**：键序即构造顺序；从历史原样带出的值保持原始键序。数字按 JS 写法输出。字符串可能含半个代理对，`core/reply/js.rs` 按 UTF-16 保存。
- **字符串**：下标、长度、切片按 UTF-16；`trim()` 与 `\s` 的空白集合按 JS。
- **用户正则**：ECMAScript 语法（后行断言、反向引用、`$1`、`$&`、标志），用 `regress` 求值。
- **数值转换**：`parseFloat`、`parseInt`、`Number()` 对字符串配置值的行为照搬（`context/jsx.rs`）。
- **时间**：话题创建时间按本机时区格式化（见 §4.1 的偏移表）；`timestampIso` 是 UTC。创建时间是字符串时照 V8 的 `new Date(字符串)` 解析（`jsx::parse_iso`：先 ISO 8601，再旧式写法，如 `2026/09/21 22:15:00`、`2026-09-21 22:15:00`、RFC 2822、`toString()` 的输出），`date-parse.json` 的一千多条逐条相同；纯数字的毫秒串在 JS 里同样无效，不写这一行。
- **路径**：`agentDataPath` 是主进程 `path.join` 的结果，分隔符随平台。

## 4. 主进程给出的运行态与材料

核心只读文件。其余内容分两种交法：

1. **推送**（小、变化少）：`POST /v1/chat/runtime`，主进程在变化时整份重发。
2. **按需取材**（大、易变或只有 JS 能算）：事件流上的 `materials` 请求。普通请求不产生往返。

仍由 JS 完成的部分及原因：HTML 转 Markdown 净化（jsdom 与带自定义规则的 turndown，没有逐字节一致的 Rust 实现）；图片重编码（JPEG 字节取决于 libvips）；工作区索引、实时引用读取、Canvas（状态在主进程）。规则仓库的写入（拆分、迁移、备份）只有设置界面使用。

### 4.1 两条接口的约定

主进程一侧是 `modules/services/chatCoreRuntime.js` 与 `chatCoreMaterials.js`，由 `chatCoreHost.js` 接上，全程不经窗口；核心一侧是 `core/mod.rs` 的两条路由与 `core/context/wire.rs`。

#### `POST /v1/chat/runtime`

主进程令牌。请求体是**整份**运行态，核心收到后整份替换内存里的那份；答复 `{}`。主进程在任何一项变化时重发，事件流每次给出 `reset` 后再发一次（核心重启后手里是空的）。`submit` 与 `resume` 交给核心之前，主进程先把该话题的首页读到最新并等这次推送有了结果，所以核心组装时拿到的首页不早于提交那一刻。

```json
{
  "userDataRoot": "H:\\VCPChat\\AppData\\UserData",
  "agentsRoot": "H:\\VCPChat\\AppData\\Agents",
  "music": { "song": { "title": "雨", "artist": "林", "album": "" } },
  "systemAppend": {
    "agent_lin": [
      { "text": "【表情标记】…", "unless": { "source": "<!--\\s*emo\\s*[:：]", "flags": "i" } },
      { "text": "【桌宠动作】…", "unless": { "source": "【桌宠动作】|<!--\\s*emo\\s*[:：][^>]*\\/(?:nod|shake|tilt|cheer|bow)\\b", "flags": "i" } },
      { "text": "【模型能力】…", "unless": { "source": "【模型能力】", "flags": "" } }
    ]
  },
  "projectHome": {
    "topic_a": { "projectId": "p1", "name": "书", "content": "…", "todos": [{ "seq": 1, "title": "…", "status": "open" }] }
  },
  "utcOffsets": [[0, 480], [515527200000, 540], [527014800000, 480]]
}
```

| 字段 | 含义 | 对应 `Runtime` |
|---|---|---|
| `userDataRoot` | 主进程的 `USER_DATA_DIR`（`path.join` 的结果，分隔符随平台） | `user_data_root` |
| `agentsRoot` | 主进程的 `AGENT_DIR`。只有群聊用：成员头像的 `file://` 地址按它写。没推过时用核心自己的 `Agents` 目录 | 群聊的 `Scene.agents_root` |
| `music.song` | 当前曲目的 `title`、`artist`、`album`，原值照发；没有曲目时为 `null`。某一项缺失时按 JS 模板串的写法输出（`undefined`） | `song` |
| `systemAppend[agentId]` | 这个 Agent 要追加的段落，按顺序。没有桌宠的 Agent 不出现 | 算出 `system_append` |
| `projectHome[topicId]` | 话题首页，原样放进 `vcpchatExtensions.projectHome`。没有首页的话题不出现；只含主进程经手过 `submit`/`resume` 的话题 | `project_home` |
| `utcOffsets` | 本机时区的偏移表，`[起始毫秒, 比 UTC 快的分钟数]`，按时间升序，第一项从 0 起，覆盖到两年后 | `utc_offset_minutes` |

**`systemAppend` 的判断**。功能模块经主进程挂钩 `chat:system-append` 给出段落，经 `chat:runtime-changed` 通知变化。桌宠的三个判断里有两个是带 `\s*`、字符类与 `i` 标志的正则，写不成字面子串，所以 `unless` 是一条 ECMAScript 正则 `{ source, flags }`，核心用已有的 `regress`（UTF-16）求值；没有条件的段落 `unless` 为 `null`。规则：

1. 取 `prompt`：此刻消息的第一条是 `system` 且正文是字符串时取它的正文，否则取空串。时机与旧挂钩相同：窗口一侧组装完（规则、工作区占位符都已展开）、音乐段落加入之前，即 `body::finish` 开头。
2. 按顺序保留 `unless` 为 `null` 或对 `prompt` **不匹配**的段落，取它们的 `text`，用 `\n` 连起来。
3. 结果为空就什么都不做；否则它就是 `Runtime.system_append`（接在系统提示词后，中间隔 `\n\n`；没有系统消息则新建一条）。

**时区为什么用表**。话题创建时间要按本机时区写进提示词，旧链路用的是 V8（ICU 的时区库）。核心若自己问操作系统，Windows 的时区接口对历史规则的记录与 ICU 不同，结果可能差一小时；若带时区库则多一份依赖，版本也未必与 ICU 一致。偏移表由主进程的 `Date` 算出，与旧输出按构造相同，核心只需查表：某一时刻的偏移是起始不晚于它的最后一项，早于第一项的用第一项，晚于表尾的用最后一项。固定偏移的时区只有一项，有夏令时的每年两项（1970 年至今约一百多项）。分钟数是数字，个别时区在 1972 年前带小数。主进程只在启动和 `reset` 时重算这张表。

#### `materials`：事件流上的请求与 `POST /v1/chat/materials`

核心 `build` 返回 `Failure::Missing(needs)` 时，在主进程事件流（`/v1/chat/host`）的帧里给出，写法同 `prepare`：

```json
{ "materials": [ { "topic": { "ownerId": "agent_lin", "topicId": "topic_a" }, "id": "reply_1", "ask": "ask_5f0c…", "needs": [
  { "kind": "attachmentFrames", "source": "file:///H:/VCPChat/AppData/UserData/attachments/aaaa.png" },
  { "kind": "liveReference", "key": "D:\\Books\\书单.md", "attachment": { "name": "书单.md", "isLiveReference": true, "sourcePath": "D:\\Books\\书单.md" } },
  { "kind": "workspace", "text": "…{{VCPChatWorkSpace}}…" },
  { "kind": "canvas" },
  { "kind": "sanitize", "text": "<div>…</div>", "keepThoughtChains": false }
] } ] }
```

`id` 是回复标识，`ask` 是这一次问的凭据。同一条回复补材料后还缺别的，会用同一个 `id` 再问（例如先要工作区，再要附件帧），每问一次换一个 `ask`；后一次问可能在前一次答复的 HTTP 响应写回之前就已经在事件流上。所以去重与对应都按 `ask`，不按 `id`：

- 重连后仍在等的那一次问要再给一次（同 `prepare`），`ask` 不变；主进程对正在算的、已经交付的 `ask` 不重复算。交付失败的不算交付过，再给时重新取材。
- 答复原样带回 `ask`。核心只收它正在等的那一次问的答复；`ask` 对不上的（迟到、重复、给早先那一次的）答 `{}` 并忽略，不会按下标填进别的 `needs`。不带 `ask` 的答复以 `INVALID_REQUEST` 拒绝。
- 收下的答复引出组装的下一步（在核心的另一个线程上做），那一步有了结果 HTTP 响应才写回：这时请求已经发出，或下一次问已经在事件流上。

答复：

```json
{ "topic": { "ownerId": "agent_lin", "topicId": "topic_a" }, "id": "reply_1", "ask": "ask_5f0c…", "materials": [
  { "frames": ["<base64>", "<base64>"] },
  { "snapshot": { "status": "live", "text": "…", "resolvedPath": "D:\\Books\\书单.md" } },
  { "expanded": "…目录树…" },
  { "canvas": { "content": "…", "path": "…", "errors": "" } },
  { "markdown": "…" }
] }
```

或 `{ "topic", "id", "ask", "error": "原因" }`。核心答复 `{}`；`id` 或 `ask` 已不在等待时同样答 `{}` 并忽略。`materials` 与 `needs` **按下标一一对应**，不回传键（净化与工作区的原文可能很长），核心用自己手里的 `needs` 填进 `Materials`：

| `kind` | 请求里的键 | 答复 | 填进 `Materials` | 主进程用的代码 |
|---|---|---|---|---|
| `attachmentFrames` | `source` | `frames`：base64 数组；读不到为 `null`（该附件跳过，同旧链路） | `attachment_frames.push((source, frames))` | `services/attachmentFrames.js`（原 `get-file-as-base64` 的处理，sharp） |
| `attachmentText` | `source`、`type`、`name` | `text`、`imageFrames`、`pdfMeta`；都没取到时另有 `error` | `attachment_texts.push((source, 答复))`，随后写回历史 | `fileManager.getTextContent`（附加文件时 `storeFile` 用的同一份） |
| `liveReference` | `key`、`attachment` | `snapshot`：`{ status, text, resolvedPath }`，出错时 `status: "missing"` 并带 `error` | `live_references.push((key, snapshot))` | `fileManager.readLiveReferenceSnapshot` |
| `workspace` | `text` | `expanded`；展开出错时等于原文 | `workspace.push((text, expanded))` | `conversationContext.resolve({ type, id: ownerId })`（群话题的 `type` 是 `group`，其余是 `agent`）后 `workspaceHandlers.expandPlaceholders` |
| `canvas` | — | `canvas`：`{ content, path, errors }` 或 `{ error }` | `canvas = Some(…)` | `canvasHandlers.handleGetLatestCanvasContent` |
| `sanitize` | `text`、`keepThoughtChains` | `markdown` | `sanitized.push((text, keepThoughtChains, markdown))` | `contextSanitizer.sanitizeContent` |

单项取不到按上表给出“旧链路窗口一侧会得到的结果”，不让整次请求失败。整次 `error` 只有两种：会话配置读不出来（`workspace` 需要它，旧链路同样组装失败），或 `needs` 里有主进程不认识的 `kind`。超时与失败的处理沿用 `prepare`：60 秒内没有答复，或答复是 `error`，排队暂停并说明原因。

## 5. 发送流程

话题所有者反复调用 `context::wire::Wire::step`，每一步都从文件重读，期间历史与配置的改动都生效。每一步在独立线程上执行，所有者照常处理停止、丢弃、改历史与占住；回复中途被停掉或丢弃时，该步结果直接作废；期间历史被 `history` 命令改过的，重走一步。一步最多 60 秒，超时以“请求组装超时”暂停。

1. `inputs::load` 读文件，`submit.options` 在此生效（`model`、`stream` 改配置，`sideChat` 读父话题快照）。
2. `validate`：配置或历史读不出、没有服务器地址、密钥不是字符串等，直接失败。
3. `fit`：仅在开启 `enableContextCompaction` 且 Agent 配置了 `contextTokenLimit` 时核对预算。估算组装出的文字（不含附件帧），与按上游用量锚定的整题估算取大者，低于上限的 85% 即通过。超出且检查点以外还有旧消息时：这一轮单独放得下就请求压缩，放不下报“本轮内容超过上限”。没有可压缩内容或压缩后仍超限时失败。排队项带 `compress` 时直接请求压缩。
4. `build`；缺材料返回 `Failure::Missing`。
5. `estimate` 给出 `prefixEstimate` 与 `budget`，发出。

| 结果 | 所有者的处理 |
|---|---|
| 发出 | 校验地址与请求体，记下“已发出”，连接后端；在主进程事件流上给一次 `sent`（群聊带 `author`）。重新回复要换掉的旧消息等后端开始答复（响应头到达）才移除 |
| 缺材料 | 发 `materials` 帧，等 60 秒；答复过的材料仍缺即失败 |
| 要压缩 | 发 `prepare` 帧 `{ topic, id, kind: "compact", through, replaces }`，等 25 分钟；收到 `compacted` 后丢弃已取的材料重走。一条回复只请求一次 |
| 失败 | 提问留在历史里，排队暂停并显示原因；重新回复要换掉的消息原样保留（发出后连不上、后端报错、没有答复就断开的也是） |

缺少窗口或主进程时：

| 事项 | 依赖 | 缺少时 |
|---|---|---|
| 压缩上下文 | 主窗口 | 主进程在而没有主窗口：当场以“没有可用的窗口”暂停；主进程也不在：25 分钟后超时暂停 |
| 材料 | 主进程（Canvas 内容需要 Canvas 窗口） | 60 秒后超时暂停 |
| 曲目、追加段落、话题首页 | 主进程推送 | 请求照发，不带这几项 |
| `chat:request-start` 挂钩、模型使用次数、调用轨迹、心情 | 主进程（订阅 `sent`） | 回复照常完成并保存，这几项不发生 |

运行态从未推送过时：数据目录用核心自己的 `UserData` 路径，时间按 UTC。

接线场景的测试在 `core/tests/wire.rs`。

## 6. 与旧 JS 链路的差异

旧链路里各入口各拼各的请求（主窗口发送走完整管线；语音、划词、续写、心流锁心跳、重新回复各有自己的写法），核心只有一条组装路径。下面是并到这一条之后与旧入口不同的地方。

- `systemPromptAppend` 在预算核对时同样生效（旧链路只在正式组装时使用）。
- **Agent 的正则规则对所有入口生效**。旧链路只有主窗口发送应用 `stripRegexes`，重新回复、续写、心跳、语音、划词都不应用：同一段历史在发送与随后的续写、重新回复里写法不同，规则要去掉的内容又回到上下文。规则属于 Agent，不属于某个窗口。
- **当前用户消息里的 `{{VCPChatCanvas}}` 在所有入口都替换**（旧链路只有主窗口发送替换，其余入口把占位符原样发给模型）。
- **模型参数统一按 `buildModelConfig`**：未设置的可选项不带。旧的续写与心跳在没有设置温度时带 `temperature: 0.7`，不带 `top_p`、`top_k`，`streamOutput` 只要不是 `false` 就流式；旧的重新回复把值为 0 的 `top_p`、`top_k` 当作没设。同一个 Agent 的参数不应随入口变化。
- **重新回复与发送用同一套正文组装**。旧的重新回复自带一份附件说明的写法（空消息的说明是“(用户发送了附件，但无文本或图片内容)”，图片不写“附加图片”，附件全部隐藏时没有专门的说明，路径取值顺序不同），并在发送前把每件文档附件的文字重新提取一遍，为的是换掉旧版本固定按 UTF-8 解码留下的乱码；现在与当初发送时的请求逐字节相同，文档文字用历史里存的那份，只有那份含 U+FFFD（乱码的痕迹）或根本没有时才取（见下一条），发送与重新回复一视同仁。
- **文档附件没有正文时向主进程取一次**（`attachmentText`）。文本、PDF、docx 附件（判断同 `getTextContent`）在历史里没有 `extractedText` 与 `imageFrames`，或 `extractedText` 含 U+FFFD，且不带 `textExtractedAt` 时，组装前先取；答复用于这次请求，并经历史的写入口写回那条消息的附件（`extractedText`、`imageFrames`、`pdfMeta`，另记 `textExtractedAt`），之后不再问。没取到的记 `extractionError`，请求里写作 `[附加文件: 路径 (正文提取失败：原因)]`；原来有一份乱码而重取不成的，留着原来那份。经核心上传的文档（`POST /v1/chat/attachments`）靠这一条得到正文。群聊成员的请求（`context/group.rs`）走同一条：同样的判断、同样的写回、同样的失败文字。
- 话题创建时间的解析与 V8 还有三处边界不同：没写时区的本机时间落在夏令时切换的那一小时内时，换算是“先按该时刻的偏移估一次再取偏移”，与 ICU 的取法可能差一小时；时区偏移的小时数大到溢出的写法，判无效的界限取 `2^31-1` 秒，可能与 Electron 的构建不同；`createdAt` 是数组或对象时不解析（JS 会先转成字符串）。
- 辅助对话的父话题快照文件存在但读不出，或条目不是消息时，请求失败（旧链路当作空快照发出）。没有快照文件时照常发出。
- 用户正则每条规则对每段文本限时 1 秒：超时则该规则对这段文本不生效并记警告；超时的求值在后台跑完之前，同一规则直接跳过。

沿用的旧行为：父话题快照与子话题历史连成一串后取最新检查点之后的部分，因此子话题压缩过后快照不再进入请求。

## 7. 单聊主场访客会话（`allowedGuests` / `speakers`）

单聊话题（`ownerType: "agent"`）支持在不改变话题归属与唯一历史文件（`UserData/<hostAgentId>/topics/<topicId>/history.json`）的前提下，按白名单邀请其他助手临时入场发言：

- **话题级准入**：`Agents/<hostAgentId>/config.json` 中对应 `topics[]` 条目的可选字段 `allowedGuests: string[]`。`submit` 在 `!group` 且带 `speakers` 时须满足 `trigger == "reply"` 且列表非空；每位 `id` 须为合法路径段、`Agents/<id>/config.json` 可读，且等于 `ownerId` 或位于 `allowedGuests` 内，否则当场拒绝 `INVALID_REQUEST`（`"指定的访客未获准进入当前话题"`）。允许 `removeFrom` 搭配单元素 `speakers: [guestId]` 重做单条访客回复；`remove` 与 `opening` 仍仅限群聊。
- **顺序出队与自动回落**：`speakers` 去重保序执行；队首出队时，剩余项以无 `message` 的内部续接项插回队首（`stop(all)` 会直接丢弃且不退回草稿框）。`first == ownerId` 视同话题主发言；否则作为访客轮次执行。全部说完后不触发自动裁决，下一条不带 `speakers` 的消息自动回落话题主。支持无 `message` 的纯邀请，未传 `prompt` 时缺省临时提示为 `"[系统提示:] 你作为受邀访客进入当前话题，请结合上下文直接发表你的见解。"`。
- **组装隔离与主场压缩权**：访客轮次经 `context::inputs::load_for_guest` + `Wire::guest_step` 读取访客自身 `config.json`（及 `regex_rules.json`）与主场 `history.json`（经 `select::effective` 继承最新检查点），跳过 `fit` 触发压缩且 `prefixEstimate` / `budget` 置空，不追加话题主 `systemAppend`；系统前缀保留主场历史路径并追加 `当前会话主场归属: <HostName>（你正作为受邀访客参与本话题会诊，请保持自身身份独立回应）`。`requestContext` 保持 `ownerType: "agent", isGroupMessage: false`，并带 `agentId: guestId, hostAgentId: ownerId, isGuestMessage: true`。
- **双向视角翻转**：当话题主轮次且有效历史不含 `isGuestMessage: true` 时完全短路原逻辑（既有单聊夹具逐字节不变）。进入访客轮次、或话题主轮次历史含 `isGuestMessage: true` 时，非当前发言主体的 `assistant` 消息在请求副本中翻转为 `role: "user"`（清除 `tool_calls`、`tool_call_id`、`name`），首段冠 `[话题主·<Name>的发言]: ` 或 `[访客·<Name>的发言]: `（已有同前缀不重复加）；当前发言主体自身的历史回复保持 `role: "assistant"`。
- **终稿落盘**：单聊访客回复写入 `role: "assistant", id, name, agentId: guestId, hostAgentId: ownerId, topicId, isGuestMessage: true, isGroupMessage: false, model, modelSource, avatarUrl, avatarColor, timestamp, isThinking: false, content, finishReason, contextUsage`（不含 `prefixEstimate`）。
- **回合级访客邀请令牌（`inviteCap` / `TopicSponsor:InviteGuest`）**：仅当 `!group && reply.speaker.is_none() && asked_at.is_some() && !automatic && !continuation` 时，`topic/assembly.rs` 为该回复签发一次高熵令牌（`hg_` + 双 UUIDv4 hex）；`view.rs` 仅在 `Scope::Host` 且未结算时输出 `"inviteCap"`（严禁发往窗口视图，结算即清除）；`context/wire.rs` 仅在 `Wire::step` 出站路径向 `messages[0]` 追加一次性使用说明（不改动 `context::build` / `assemble` 默认路径，既有夹具逐字节不变）。主进程 `chatCoreHost` 仅暴露内部只读 `getActiveTurn` 与恒定时间 SHA-256 `findActiveTurnByInviteCap`；`TopicSponsor:InviteGuest` 校验并按 `replyId` 暂存一次（零落盘、零提前入队），仅在 `onFinished` 且 `phase === 'completed'` 时先合并 `allowedGuests` 再以无 `message` 的 `submit(speakers)` 投递（`return_to_host` 时末尾追加话题主）。
