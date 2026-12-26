# VChat Core：请求体组装移入核心

**现状（第 8 步已完成）**：单聊话题（主聊天、辅助对话、语音、划词）的请求体由核心自己组装并发出，`coreReplyRequest.js` 只剩“按核心的要求压缩上下文”，`sendToVCP` 的 `forCore` 分支已删除。接线后的行为见 §7；§2 记录的是移植前的 JS 链路，留作对照。

本文说明这条链路原来怎么走、移到 Rust 时怎么拆、按什么顺序做、用什么验收，以及哪些部分不该搬。

范围：单聊话题。群聊的请求体仍由主进程组装（`prepare` 的 `kind:"reply"`），本文不涉及。

## 1. 验收：夹具与重放器

```
tests/core-request/
  pipeline.mjs        无窗口重放：真实的窗口侧 + 真实的 sendToVCP，只替换 IPC 与运行态
  record.mjs          <夹具目录> [--write | --check | --logs]
  make-fixtures.mjs   生成全部合成夹具的输入（内容都是编的）
  fixtures/<名字>/
    fixture.json            说明、覆盖项、时区、核心给出的 prepare 请求、运行态（runtime）
    app-data/               settings.json、Agents/<id>/config.json、regex_rules.json、
                            UserData/<id>/topics/<话题>/history.json、VCPChatTarven*.json、songlist.json
    expected.body.json      请求体的全部字节（单行，无换行）——Rust 的输出必须与它逐字节相同
    expected.meta.json      随请求体交给核心的其余字段：地址、密钥、name、prefixEstimate、budget
    recorded.materials.json 重放时由 Electron 一侧给出的材料（见 §4），Rust 测试可直接当作主进程的答复
tests/core-request-fixtures.test.mjs   每份夹具一个进程，逐字节比对
```

- 重放：`node tests/core-request/record.mjs tests/core-request/fixtures/plain-text --check`。
- 录自己的数据：照任一夹具的布局放文件，写 `fixture.json`，跑 `--write`。
- 一个进程只能跑一份夹具（时区、规则缓存、挂钩、IPC 注册都是进程级的）。
- 请求体就是 `JSON.stringify(requestBody)`：核心用 `RawValue` 原样转发（`core/topic.rs:83`、`core/upstream.rs:75`），所以这段字节就是上游今天收到的内容。

共 32 份夹具。重放器里**不是真实代码**的部分（Rust 测试需要用 `fixture.json` 的 `runtime` 或 `recorded.materials.json` 代替）：

| 替身 | 原因 |
|---|---|
| 图片/音频/视频的 base64 帧（`runtime.attachmentFrames`） | 真实链路用 sharp 缩到 800px 并重编码为 JPEG，结果随 libvips 版本变化 |
| 实时引用的读取（`runtime.liveReferences`） | 读的是用户磁盘上的文件，含搬家重定位与编码探测 |
| 工作区目录树（`runtime.workspaces[].tree`） | 是主进程内存里的索引；占位符的解析与排版仍是真实代码 |
| Canvas 内容（`runtime.canvas`） | Canvas 窗口的状态 |
| 桌宠窗口状态（`runtime.deskPet`）、当前曲目（`runtime.music`）、ProjectForge 首页（`runtime.projectHome`） | 运行态；挂钩本身（`petStream.js`）、音乐注入、首页写入都是真实代码 |
| `agentDataPath`（`runtime.userDataRoot`） | 真实值是本机路径，夹具用固定的虚拟路径 |
| `modelUsageTracker` | 真实模块会写仓库里的统计文件 |

没有覆盖：立绘表情提示（代码里由 `PORTRAIT_EXPRESSIONS_ENABLED = false` 关掉，走不到）；`prepare.compress`（`coreReplyRequest.js` 今天不看这个字段）。

## 2. 今天的链路

### 输入

| 来源 | 内容 |
|---|---|
| 核心的 `prepare` | `topic{ownerId, topicId}`、`id`、`answers`、`automatic`、`continuation`、`prompt`（`core/topic.rs:680`） |
| `settings.json` | `vcpServerUrl`、`vcpApiKey`、`enableVcpToolInjection`、`musicInfoInjectionEnabled`、`agentMusicControl`、`enableThoughtChainInjection`、`enableContextSanitizer`、`contextSanitizerDepth`、`enableContextCompaction`、`activeWorkspaceId`、`workspacePromptSettings`、`workspaces` |
| `Agents/<id>/config.json` | `name`、`systemPrompt`、`model`、`temperature`、`maxOutputTokens`、`contextTokenLimit`、`top_p`、`top_k`、`streamOutput`、`contextMessageWindowSize`、`stripRegexes`、`topics[].createdAt`、`conversationOverrides{workspaceId, rules}`、`emotionTagPrompt`（现已走不到） |
| `Agents/<id>/regex_rules.json` | 存在时取代 `config.stripRegexes`（`agentHandlers.js:167`） |
| `UserData/<id>/topics/<话题>/history.json` | 每条消息的 `role`、`content`、`id`、`timestamp`、`name`、`attachments[]`、`isThinking`、`contextCompaction`、`assistantSegments`、`tool_calls`、`tool_call_id`、`_metadata{isPluginIntent, speaker_name}` |
| `VCPChatTarven.json`、`VCPChatTarven.official.json` | 规则、官方规则的覆盖、`hostedNativeFcEnabled/Scope/Description` |
| `songlist.json` | 点歌开启时的播放列表 |
| 附件文件 `UserData/attachments/<hash>.<ext>` | 图片、音频、视频内联 |
| 运行态 | 音乐播放器当前曲目；`chat:request-messages` 挂钩（现只有桌宠）；ProjectForge 是否已加载及话题首页；工作区索引；Canvas 窗口；实时引用指向的文件；本机数据目录路径；本机时区 |

### 窗口一侧（按顺序）

| # | 做什么 | 位置 |
|---|---|---|
| 1 | 收到 `prepare`，读 Agent 配置与历史 | `renderer.js:1955`、`coreReplyRequest.js:10-17` |
| 2 | 去掉 `isThinking`；续写与自动回复时不认“当前用户消息” | `coreReplyRequest.js:20-21` |
| 3 | 决定临时提示：续写用固定句；自动回复用 `prompt` 或默认邀请语；否则用 `prompt` | `coreReplyRequest.js:33-35` |
| 4 | 只留最新可用快照之后的历史，丢掉损坏的快照 | `contextCompactionState.js:32-41` |
| 5 | 按 `contextMessageWindowSize` 截取，不从孤立的工具结果开始 | `chatContextPipeline.js:439-446` |
| 6 | 把分段保存的原生调用展开成“助手正文 / 用户回执”多轮 | `hostedToolHistory.js:69-92` |
| 7 | 末尾追加临时提示（一条没有 id 的用户消息） | `chatContextPipeline.js:461-464` |
| 8 | 解析会话配置：规则（含会话级开关、原生 FC 开关）、工作区 | `conversationContext.js:18-32`、`conversationOverrides.js:27-48`、`tavernRulesEngine.js:385` |
| 9 | 逐条生成正文：隐藏的工具结果块剥掉；附件写成文字说明；图片等读成帧 | `chatContextPipeline.js:291-329`、`163-209`、`211-261`、`toolResultRegions.js:283` |
| 10 | 正则规则：按回合深度、角色筛选，当前用户消息不处理 | `chatManager.js:2511-2519`、`760-892`、`ui-helpers.js:181-256` |
| 11 | 用户后缀规则：加在当前用户消息和临时提示上 | `chatContextPipeline.js:502-504`、`tavernRulesEngine.js:105` |
| 12 | 当前用户消息里的 `{{VCPChatCanvas}}` 换成 Canvas 内容 | `chatManager.js:2520-2533` |
| 13 | 组成消息：带工具调用且正文为空时 `content: null`；附上时间戳元数据 | `chatContextPipeline.js:515-523`、`39-65` |
| 14 | 系统提示词：话题前缀 + `{{AgentName}}` 替换后的提示词 +（表情提示，已关） | `chatContextPipeline.js:526-537`、`561-576` |
| 15 | 系统后缀规则，然后展开工作区占位符 | `chatContextPipeline.js:539-546`、`workspacePromptPlaceholders.js:104` |
| 16 | 按深度注入规则 | `chatContextPipeline.js:548`、`tavernRulesEngine.js:129` |
| 17 | 原生 FC 是否开启及其说明 | `chatContextPipeline.js:549-551` |
| 18 | 模型参数；核心一律流式 | `chatContextPipeline.js:331-365`、`coreReplyRequest.js:38` |

快照消息（4 里留下的那条）跳过 9–12，正文原样。

### 主进程一侧（`sendToVCP`，`modules/ipc/chatHandlers.js`）

| # | 做什么 | 位置 |
|---|---|---|
| 19 | 规范化：单个文本段的数组压成字符串；只留 `role/content/name/tool_calls/tool_call_id` | `1635-1682` |
| 20 | 挂钩 `chat:request-messages`（桌宠往系统提示词后追加说明） | `1690-1693`、`deskpet/petStream.js:17-40` |
| 21 | 读 `settings.json`，定接口地址 | `1695-1707`、`utils/vcpServerRoutes.js` |
| 22 | 音乐：播放列表放在系统提示词前，当前曲目与点歌台放在后 | `1709-1754`、`musicPlaylistPrompt.js` |
| 23 | 剥思维链（除非设置里打开） | `1757-1781`、`contextSanitizer.js:204` |
| 24 | 再剥一遍隐藏的工具结果块（与第 9 步是两份实现） | `1783-1803`、`contextSanitizer.js:220` |
| 25 | 上下文净化：较早的助手消息 HTML → Markdown | `1806-1844`、`contextSanitizer.js:331-478` |
| 26 | 去掉未设置的可选模型参数 | `1847`、`367-390` |
| 27 | `vcpchatExtensions`：时间绑定（含正文的 sha256）与请求上下文；再去掉内部元数据 | `1854-1857`、`267-365` |
| 28 | 组成请求体：`messages`、模型参数、`stream`、`requestId` | `1860-1868` |
| 29 | ProjectForge 已加载时附上话题首页 | `1869-1872`、`332-340` |
| 30 | 原生 FC：`tools`、`tool_choice`、扩展标记 | `1873-1875`、`chat/hostedNativeFc.js:21-34` |
| 31 | 记模型使用次数；交给核心，同时算 `prefixEstimate` 与 `budget` | `1887-1894`、`1909-1931`、`chat/contextCompactionService.js:93-173` |

快照消息跳过 23–25。

## 3. 逐字节相同的难点

移植时最容易出错的不是逻辑，而是这些语义：

- **JSON 输出**。键的顺序就是上面代码里的构造顺序；`tool_calls` 等从历史里原样带出的值要保持原始键序（用 `RawValue`）。数字按 JS 的写法输出（`0.7`、`1e21`）。字符串可能含半个代理对。`core/reply/js.rs` 已有按 UTF-16 保存的 JSON 值，输出沿用它。
- **字符串**。下标、长度、`slice` 都按 UTF-16；`trim()` 与 `\s` 的空白集合和 Rust 不同（`js.rs` 的 `is_ws` 已对齐）。
- **用户写的正则**（第 10 步）是 ECMAScript 语法：后行断言、反向引用、`$1` `$&` 替换串、`g/i/m/s/u/y` 标志。Rust 的 `regex` 做不到，建议用 `regress`（ECMAScript 引擎），替换串自己按规范展开。夹具 `regex-rules` 含后行断言、`$&`、无 `g`、非法写法。
- **内置正则**（思维链、隐藏块、回执边界）可以手工移植，但 JS 的 `^`/`$`（m 标志）把 `\r`、`\u2028` 也当行结束，`\s` 的集合也不同。`core/reply/regions.rs` 已经移植了回执边界那一组，第 6 步可以直接用。
- **数值转换**：`parseFloat`、`parseInt`、`Number()` 对字符串配置值的行为（`"0.7abc"` → 0.7，`""` → 不带该参数，`NaN` 被第 26 步删掉）。
- **时间**：话题创建时间按本机时区格式化；`createdAt` 可能是数字也可能是字符串。`timestampIso` 是 UTC。
- **路径**：`agentDataPath` 是主进程 `path.join` 的结果，分隔符随平台。

## 4. Rust 的模块划分

建议放在 `src/core/context/`，入口是一个函数：`build(inputs, runtime, materials) -> body`。

**只依赖文件的纯函数**（可以全部移过去）：

| 模块 | 内容 | 对应步骤 |
|---|---|---|
| `inputs` | 读 settings、Agent 配置、正则规则、规则仓库、歌单；JS 的数值与真值转换 | — |
| `select` | 快照截断、条数窗口、原生调用展开、临时提示 | 2–7 |
| `rules` | 规则仓库合并（只移读取路径 `combineRuleStores`，写入路径留在 JS）、会话覆盖、三种应用方式、原生 FC 开关 | 8、11、15、16、17 |
| `content` | 附件的文字说明、隐藏块剥离（两份实现都要）、思维链剥离 | 9、23、24 |
| `regex_rules` | 回合深度、规则筛选、ECMAScript 正则替换 | 10 |
| `system` | 话题前缀、`{{AgentName}}`、音乐段落（歌单格式化） | 14、22 |
| `body` | 规范化、模型参数、时间绑定与哈希、请求上下文、原生 FC、序列化、地址 | 13、18、19、21、26–30 |
| `estimate` | `prefixEstimate` 与 `budget` 的 token 估算 | 31 |

**需要 Electron 给出的运行态**，分两种交法：

1. **推送**（小、变化少，核心随时要用）。新增一条命令 `POST /v1/chat/runtime`，主进程在变化时整份重发，核心只放在内存里；主进程事件流重连（`reset`）后再发一次。内容：
   - `userDataRoot`：写进系统提示词的数据目录路径；
   - `music.song`：当前曲目，没有播放时为 `null`；
   - `systemAppend[agentId]`：挂钩要追加的系统提示。挂钩今天是“读系统提示词、决定加哪几段”的函数，要改成数据：每段 `{ text, unless }`，`unless` 是“系统提示词匹配它就不加”的正则（桌宠的三段见 `petStream.js` 的 `systemAppendParts`）。功能模块经新挂钩 `chat:system-append` 给出数据、`chat:runtime-changed` 通知变化；`chat:request-messages` 在其余入口也进核心后取消；
   - `projectHome[topicId]`：话题首页。主进程在话题提交时读一次，ProjectForge 的 `changed` 事件到来时重读；
   - `utcOffsets`：本机时区的偏移表。

   格式与求值规则见 §4.1。

2. **按需取材**（大、易变、或只有 JS 能算）。核心先用文件算出这次请求需要什么，只有需要时才向主进程要；普通请求不产生任何往返。事件流上发 `materials` 请求，`POST /v1/chat/materials` 答复，超时与失败的处理沿用今天 `prepare` 的规则。内容：
   - 附件帧：`[内部文件名]` → base64 帧（sharp）；
   - 实时引用：`[附件]` → `{status, text}`；
   - 工作区占位符：整段文本 → 展开后的文本（索引、会话指定的工作区、设置都在主进程）；
   - Canvas：`{content, path, errors}` 或没有；
   - 净化：`[文本]` → Markdown（jsdom + turndown）。

`recorded.materials.json` 记的就是第 2 种里“文本进、文本出”的两项和挂钩追加的那段，其余几项在 `fixture.json` 的 `runtime` 里。

### 4.1 两条接口的约定

主进程一侧已经做好（`modules/services/chatCoreRuntime.js`、`chatCoreMaterials.js`，由 `chatCoreHost.js` 接上，全程不经窗口）；核心一侧待实现。核心没有这两条路由时返回 404，主进程只记一次日志，不重试。

#### `POST /v1/chat/runtime`

主进程令牌。请求体是**整份**运行态，核心收到后整份替换内存里的那份；答复 `{}`。主进程在任何一项变化时重发，事件流每次给出 `reset` 后再发一次（核心重启后手里是空的）。`submit` 与 `resume` 交给核心之前，主进程先把该话题的首页读到最新并等这次推送有了结果，所以核心组装时拿到的首页不早于提交那一刻。

```json
{
  "userDataRoot": "H:\\VCPChat\\AppData\\UserData",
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
| `music.song` | 当前曲目的 `title`、`artist`、`album`，原值照发；没有曲目时为 `null`。某一项缺失时按 JS 模板串的写法输出（`undefined`） | `song` |
| `systemAppend[agentId]` | 这个 Agent 要追加的段落，按顺序。没有桌宠的 Agent 不出现 | 算出 `system_append` |
| `projectHome[topicId]` | 话题首页，原样放进 `vcpchatExtensions.projectHome`。没有首页的话题不出现；只含主进程经手过 `submit`/`resume` 的话题 | `project_home` |
| `utcOffsets` | 本机时区的偏移表，`[起始毫秒, 比 UTC 快的分钟数]`，按时间升序，第一项从 0 起，覆盖到两年后 | `utc_offset_minutes` |

**`systemAppend` 的判断**（取代 `chat:request-messages` 挂钩里的函数）。桌宠的三个判断里有两个是带 `\s*`、字符类与 `i` 标志的正则，写不成字面子串，所以 `unless` 是一条 ECMAScript 正则 `{ source, flags }`，核心用已有的 `regress`（UTF-16）求值；没有条件的段落 `unless` 为 `null`。规则：

1. 取 `prompt`：此刻消息的第一条是 `system` 且正文是字符串时取它的正文，否则取空串。时机与今天的挂钩相同：窗口一侧组装完（规则、工作区占位符都已展开）、音乐段落加入之前，即 `body::finish` 开头。
2. 按顺序保留 `unless` 为 `null` 或对 `prompt` **不匹配**的段落，取它们的 `text`，用 `\n` 连起来。
3. 结果为空就什么都不做；否则它就是 `Runtime.system_append`（接在系统提示词后，中间隔 `\n\n`；没有系统消息则新建一条）。

三份桌宠夹具按这套规则算出的文字与 `recorded.materials.json` 的 `systemAppend` 相同（`tests/chat-core-context-host.test.mjs`）。

**时区为什么用表**。话题创建时间要按本机时区写进提示词，今天用的是 V8（ICU 的时区库）。核心若自己问操作系统，Windows 的时区接口对历史规则的记录与 ICU 不同，结果可能差一小时；若带时区库则多一份依赖，版本也未必与 ICU 一致。偏移表由主进程的 `Date` 算出，与今天的输出按构造相同，核心只需查表：某一时刻的偏移是起始不晚于它的最后一项，早于第一项的用第一项，晚于表尾的用最后一项。固定偏移的时区只有一项，有夏令时的每年两项（1970 年至今约一百多项）。分钟数是数字，个别时区在 1972 年前带小数。主进程只在启动和 `reset` 时重算这张表。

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
| `attachmentFrames` | `source` | `frames`：base64 数组；读不到为 `null`（该附件跳过，同今天） | `attachment_frames.push((source, frames))` | `services/attachmentFrames.js`（原 `get-file-as-base64` 的处理，sharp） |
| `liveReference` | `key`、`attachment` | `snapshot`：`{ status, text, resolvedPath }`，出错时 `status: "missing"` 并带 `error` | `live_references.push((key, snapshot))` | `fileManager.readLiveReferenceSnapshot` |
| `workspace` | `text` | `expanded`；展开出错时等于原文 | `workspace.push((text, expanded))` | `conversationContext.resolve({ type: "agent", id: ownerId })` 后 `workspaceHandlers.expandPlaceholders` |
| `canvas` | — | `canvas`：`{ content, path, errors }` 或 `{ error }` | `canvas = Some(…)` | `canvasHandlers.handleGetLatestCanvasContent` |
| `sanitize` | `text`、`keepThoughtChains` | `markdown` | `sanitized.push((text, keepThoughtChains, markdown))` | `contextSanitizer.sanitizeContent` |

单项取不到按上表给出“今天窗口会得到的结果”，不让整次请求失败。整次 `error` 只有两种：会话配置读不出来（`workspace` 需要它，今天窗口一侧同样组装失败），或 `needs` 里有主进程不认识的 `kind`。超时与失败的处理沿用 `prepare`：60 秒内没有答复，或答复是 `error`，排队暂停并说明原因。

与今天 JS 链路的比对（`tests/chat-core-context-host.test.mjs`，核心是假的）：

| 材料 | 比对方式 |
|---|---|
| 净化 | 真实的 jsdom + turndown，6 段文本与三份夹具录下的 Markdown 相同 |
| 工作区 | 真实的会话配置解析与占位符排版，与 `workspace-placeholder` 录下的结果相同；目录树来自夹具（真实索引要扫描磁盘） |
| Canvas | 只能无窗口地验证“窗口没开”这一种（`canvas-closed`）；有内容时读的是 Canvas 窗口的状态 |
| 附件帧 | 真实的 sharp 处理临时图片，与窗口今天调用的同一个函数结果相同；夹具里的帧是替身（JPEG 字节随 libvips 版本变），不能比 |
| 实时引用 | 真实读取临时文件；夹具里的路径是虚拟的，只比了答复的形状 |

**现在应当留在 JS 的部分**：

- **HTML → Markdown 净化**。jsdom 加带自定义规则的 turndown，没有能逐字节对上的 Rust 实现；自己重写等于改行为。默认关闭，留作取材。
- **图片重编码**。JPEG 字节取决于 libvips。更好的去处是附加文件时由 JS 生成一次、按内容哈希存成文件，核心读文件——那是单独的一步，不在这次移植里。
- **工作区索引、实时引用读取、Canvas**。状态就在主进程，核心没有理由再建一份。
- **规则仓库的写入**（拆分、迁移、备份）。只有设置界面用。

## 5. 顺序

每一步都有夹具可验；前一步通过后再做下一步。核心在全部通过之前不接线，`prepare` 保持原样。

| 步 | 内容 | 通过的夹具 |
|---|---|---|
| 1 | `inputs`、`body`、`system` 的话题前缀；JS 语义的 JSON 输出 | `plain-text`、`no-timestamps` |
| 2 | `select` | `context-window`、`automatic-invite`、`automatic-invite-custom` |
| 3 | `content` 的思维链与隐藏块 | `thought-chain-off`、`thought-chain-on`、`sanitizer-off` |
| 4 | `regex_rules` | `regex-rules`、`checkpoint`、`continuation` |
| 5 | `rules` | `tavern-preset`、`temporary-prompt`、`native-fc`、`native-fc-default`、`native-fc-off-here` |
| 6 | 推送的运行态 | `music`、`music-info-only`、`music-info-off`、`desk-pet`、`desk-pet-partial`、`desk-pet-no-system`、`project-home`、`project-home-with-fc` |
| 7 | 按需取材 | `image-attachment`、`document-attachment`、`workspace-placeholder`、`canvas-placeholder`、`canvas-closed`、`sanitizer-on`、`sanitizer-default-depth`、`checkpoint-sanitized` |
| 8 | `estimate`；核心自己发请求，删除 `prepare` | 全部，含 `expected.meta.json` |

第 8 步之后，今天挂在 `sendToVCP` 上、而 `forCore` 分支已经绕开或仍在顺带执行的事，改为订阅主进程事件流：`chat:request-start`、模型使用次数、调用轨迹、心情。

## 6. 做完后可以删的 JS

只有主窗口单聊走核心，其余入口还在用同一批模块，所以能整文件删除的很少：

| 文件 | 删除 | 行数 |
|---|---|---|
| `modules/chat/coreReplyRequest.js` | 整个文件 | 41 |
| `renderer.js` | `answerCorePrepare` 及其订阅（1955–1968 中的相关行） | 约 13 |
| `modules/services/chatCoreHost.js` | `waiting`、`prepared`、`isWaiting`、`chat-core:prepare-failed`、`chat-core:waiting` | 88 行中约 20 |
| `preloads/api/chat.js` | `chatCoreWaiting`、`chatCorePrepareFailed`、`onChatCorePrepare` | 3 |
| `modules/ipc/chatHandlers.js` | `forCore` 的判断与分支（1570–1571、1625、1877、1909–1931） | 约 28 |
| `modules/hostHooks.js`、`modules/deskpet/` | `chat:request-messages` 挂钩，改为推送 `systemAppend` | 约 12 |
| Rust | `Prepared`、`PreparedRequest`、`prepare` 帧、`/v1/chat/prepared` | — |

暂时删不掉、等其余入口也进核心后才能删的：

| 文件 | 行数 | 还在用它的入口 |
|---|---|---|
| `modules/chat/chatContextPipeline.js` | 601 | 重新回复、续写、Flowlock、语音、助手、侧聊、压缩、输入框的上下文压力 |
| `modules/chat/singleChatRequestOrchestrator.js` | 41 | 同上 |
| `modules/chatManager.js` 的 `createRequestTextOptions` | 25 | 压缩、旧的发送路径；正则规则的函数界面渲染也在用 |
| `modules/ipc/chatHandlers.js` 的 `sendToVCP` 第 19–30 步 | 约 240 | 群聊以外的全部旧路径 |
| `modules/chat/hostedToolHistory.js` | 133 | 流式显示、群聊 |
| `modules/contextSanitizer.js` | 499 | 净化留在 JS；思维链与隐藏块两个函数群聊也在用 |
| `modules/tavernRulesEngine.js` | 813 | 设置界面、群聊 |
| `modules/musicPlaylistPrompt.js` | 83 | 旧的单聊路径（重新回复、续写等） |

也就是说，这次移植直接删掉的 JS 约 120 行；真正的大头（约 1300 行）要等重新回复、续写、Flowlock、压缩这几条入口都改为向核心 `submit` 之后才落地。

（上面两张表是移植前的估计。实际删除的见 §7 末尾。）

## 7. 接线后（第 8 步）

一条单聊回复从开出来到发出，话题所有者反复走 `context::wire::Wire::step`，每一步都从文件重读，所以其间历史、配置的改动都算数。每一步在另一个线程上做（普通线程，不在 tokio 的阻塞池里，进程退出不等它），所有者照常收命令：停止、丢弃、改历史、占住都不必等它。这条回复中途被停掉或丢弃时，那一步的结果直接不要；其间历史被 `history` 命令改过的，结果也不用，重走一步。一步最多做 60 秒，到时以“请求组装超时”暂停。

用户写的正则规则（`stripRegexes`）由 `regress` 求值，它是回溯引擎，没有步数上限，`/(a+)+$/` 这类规则在不长的文本上就能跑上很久。所以每次求值（一条规则对一段文本）限时 1 秒：超时的这条规则对这段文本不生效（同模式不合法时一样跳过，记一条警告），请求照常组装。线程没法从外面停下：超时的那次求值留在后台跑完为止，其间占一个核；它跑完之前同一条规则对别的文本也直接跳过，所以后台至多每条规则一个这样的线程。

1. `inputs::load` 读设置、Agent 配置、历史与规则；`submit.options` 在这里生效（`model`、`stream` 改配置，`sideChat` 读父话题快照）。
2. `validate`：配置或历史读不出、没有服务器地址、密钥不是字符串等，直接失败。
3. `fit`（原 `fitContext` 与 `preflightContextSend`）：只在设置开了 `enableContextCompaction` 且 Agent 有 `contextTokenLimit` 时核对。估的是组装出的文字（不含附件帧），与按上游用量锚定的整题估算取大的；不到上限的 85% 就过。超了且话题自己还有检查点以外的旧消息：这一轮单独放得下就请求压缩，放不下报“本轮内容…超过上限”。没有可压缩的、或已压缩过而仍超上限：报“当前请求…/压缩后的请求…超过上限”。排队项带 `compress` 时不估，直接请求压缩。
4. `build`；缺材料返回 `Failure::Missing`。
5. `estimate` 给出 `prefixEstimate` 与 `budget`，发出。

| 结果 | 所有者做什么 |
|---|---|
| 发出 | 校验地址与请求体（同原来对 `prepared` 的校验：`requestId` 等于回复标识等），连接后端；在主进程事件流上给一次 `sent` |
| 缺材料 | 发 `materials` 帧，等 60 秒；答复后重走。答复过的材料仍缺（答复用不上）就失败，不反复要 |
| 要压缩 | 发 `prepare` 帧 `{ topic, id, kind:"compact", through, replaces }`，等 25 分钟；`prepared { compacted: true }` 后清掉已取的材料重走，这条回复不再请求第二次压缩 |
| 失败 | 提问留在历史里，排队暂停并显示原因；重新回复要换掉的消息原样留着 |

`submit.options` 的四项与原 `coreReplyRequest.js` 的做法一致，有两处有意不同：`systemPromptAppend` 在预算核对时也生效（原来只在正式组装时用，核对时用的是运行态的追加段落）；父话题快照文件在而读不出、或条目不是消息时失败（原来当作空快照发出）。没有快照文件的子话题按“没有可带的”发出，与原来相同。快照与子话题历史连成一串后照常取“最新检查点之后”的部分，所以子话题压缩过之后快照不再进请求——这是沿用的原有行为。

运行态没有推送过时（主进程从未连上）：数据目录用核心自己的 `UserData` 路径，没有曲目、追加段落与首页，时间按 UTC。

**仍然需要窗口或主进程的事**：

| 事 | 需要谁 | 没有时 |
|---|---|---|
| 压缩上下文 | 主窗口（压缩请求、摘要与历史改写都在 `chatManager`） | 主进程在但没有主窗口：当场答复失败，排队暂停，原因“上下文需要先压缩，但没有可用的窗口”。主进程也不在：等满 25 分钟后以“上下文压缩超时”暂停 |
| 材料（附件帧、实时引用、工作区、Canvas、净化） | 主进程，不需要窗口（Canvas 的内容要 Canvas 窗口开着） | 60 秒后以“请求组装超时：主进程没有给出所需的材料”暂停 |
| 运行态里的曲目、桌宠说明、话题首页 | 主进程推送 | 请求照发，不带这几项 |
| 请求开始的挂钩、模型使用次数、调用轨迹、心情 | 主进程（订阅 `sent`） | 回复照常完成并保存，这几项不发生 |

**验收**：32 份夹具由 `core/context/tests.rs` 逐字节重放，是请求体的唯一依据；原来的 JS 重放（`tests/core-request-fixtures.test.mjs` 里的重放用例与 `tests/core-request/pipeline.mjs`）与录制器 `record.mjs` 已删除——录制器靠的正是被删掉的那条 JS 链路，留不住。夹具今后只能手工改，或用 `make-fixtures.mjs` 改输入后对照 Rust 的输出核定。接线的场景在 `core/tests/wire.rs`（无人连接时发出、材料、压缩、运行态的 `unless`、`options`、辅助对话快照，以及一份夹具走完整条路后与后端收到的字节相同）。

**实际删除的 JS**：`coreReplyRequest.js` 的组装部分（只留 `compactForCore` 与答复器）、`chatHandlers.js` 里 `sendToVCP` 的 `forCore` 分支、`chatCoreHost.js` 的 `isWaiting` 与 `chat-core:preparing`、`tests/chat-core-reply-request.test.mjs`、`tests/core-request/pipeline.mjs`、`tests/core-request/record.mjs`。`chatCoreEffects` 的 `track`/`abandon` 留着，只给群聊用（它的请求仍在主进程组装）。`chatContextPipeline.js` 等组装模块还有“独立聊天”、压缩与输入框的上下文压力在用，没有动。
