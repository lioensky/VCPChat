# 应用级宿主与正文订阅 | P2 第 2、3 条，首个入口：主窗普通单聊

2026-12-24 · 默认关闭。实现：`modules/services/chatStreamHost.js`，`streamSubscriptions.js`（订阅）、`modules/renderer/hostedStreamFeed.js`（窗口侧）；接线：`modules/ipc/chatHandlers.js`、`preloads/api/chat.js`、`renderer.js`。只复用 Electron Main，不新建进程，不改 CDS；独立宿主与 CDS 的联合设计仍留待后续。

## 开关与归属

`settings.json` 顶层 `"mainChatStreamHost": true`，启动时读一次，改后需重启。暂无界面入口。

每个请求在 `sendToVCP` 开始时定归属，之后不变：受管主窗单聊且带 `admissionToken` 的归宿主；其余（群聊、侧聊、语音、非流式、无租约）走原路径，仍是窗口提交、窗口消失即取消。`cancelOnNavigation` 未改。

## 谁是唯一写者

| 事情 | 归宿主的运行 | 原路径 |
| --- | --- | --- |
| 终稿写历史 | 宿主 → `historyMutationQueue.mutate`，按消息 ID 合并 | 窗口 → `topic-admission:persist-assistant` |
| 准入释放 / 中继 / 待核实 | 宿主，每个运行一次 | 窗口 |
| 摘要、Flowlock、通知、压缩 | 认领了终稿的那个窗口 | 窗口 |
| 取消 | 仅限窗口显式停止 | 停止或窗口消失 |

窗口的提交代码不变：它照旧调用保存、释放、中继、待核实，preload 先问宿主。归宿主的返回宿主已执行的那一次的回执，窗口带来的正文不会被采用；不归宿主的返回 null，走原通道。令牌不符的迟到终稿被拒绝（`STALE_REQUEST`）。

## 状态

```
running ─终态─→ committing ─成功─→ saved ─收尾─→ settled ─→ 只留回执
   │                 └─失败或超时─→ 待核实：正文、排队、租约都保留 ─存上─→ settled
   └─内容送达前停止─→ deferred（窗口要求保存才写，否则只释放）
```

- 首个终态生效，后来的忽略。
- 保存成功后：窗口在场，等它做完提交后动作再收尾，限时 60 秒，需压缩时 10 分钟；到时宿主自己收尾。窗口不在场，立即收尾。
- 窗口不在场，但有排队消息或任务停在工具返回处：下一轮请求要由窗口组装，所以持有准入，窗口回来再继续。
- 工具返回处的主动打断只在窗口在场时进行；没有窗口就让工具循环自己做完，窗口回来后从下一个安全点起重新判断。
- 保存限时 15 秒。超时不等于没写：重试只等原来那次写入，不发第二次。
- 保存失败调用准入新增的 `retain`：本轮条目标为 `uncertain`，排队和租约原样保留。宿主每 60 秒自动重试，最多 2 次；之后等用户点“重试保存”或窗口重开。存上后凭原租约释放或中继。生成本身失败（错误终稿已存上）仍走 `reportUncertain`，沿用“清空该话题排队”的原语义；原路径的保存失败也未改。
- 释放本身出错：每 60 秒重试，共 3 次。

## 状态与正文分开送

一次运行只有 lane 里的 `StreamSession` 解释事实。宿主把它登记到订阅层，保存成功 `commit`，保存失败发 `persist_failed` 并保留运行，撤回则 `close`。

| 通道 | 内容 | 何时发 |
| --- | --- | --- |
| `vcp-stream-event`（带 `hosted: true`） | `start`、用量与上下文存档、工具返回决定、终态（含全文和 `bodyLength`） | 总是，不含增量正文 |
| `chat-stream:subscribe` → 快照；`chat-stream:packet` → 增量；`chat-stream:ack`；`chat-stream:unsubscribe` | 正文、工具调用、FC 草稿 | 只在窗口订阅期间，一次一个在途包 |

归宿主的运行不再发 `stream-batch`。订阅只发给当前主窗口的 webContents；销毁、崩溃、主框架导航时全部退订。

窗口侧由 `hostedStreamFeed` 把订阅还原成原来的 `data` 事件，下游桥、消费端、`streamManager` 都不用换。每个监听者声明自己何时要正文，全都不要就退订；再要时取快照，只补缺的部分。终态先于最后一个正文包到达时，从终稿补齐尾部。

## 谁订了什么

| 消费者 | 来源 | 要正文的条件 |
| --- | --- | --- |
| 主聊天气泡（`mainChatEventBridge`） | feed | 该话题正在显示 |
| 桌面推送（`streamManager` 内） | feed | 正文出现 `<<<[DESKTOP_PUSH]>>>`。Main 识别后通知窗口，此后一直订阅，话题在后台也不停 |
| 立绘情绪（`agentEmotionFeed`） | feed | 正在看这个助手，且差分立绘已启用（目前关闭） |
| 侧栏说话状态、上下文压力读数 | feed | 不需要；只用 `start`、用量、终态。后台话题的估算在切回后追平 |
| 工具返回接续、压缩 | feed | 不需要；用 Main 的决定 |
| AgentSoul、观澜侧栏卡片 | 直接听 `vcp-stream-event` | 不需要；只听 `end` |
| 未读、摘要、Flowlock、完成通知 | 提交后 | 不需要；用终稿 |
| 桌宠、调用轨迹、助手心情 | 主进程内 | 不经窗口，不受影响 |
| 朗读 | 右键菜单对已有消息触发；语音窗口另有入口 | 不归宿主 |

## 窗口重开后怎样接回

主框架导航、渲染进程崩溃、窗口销毁只解除观察。新文档订阅 `onTopicAdmissionAdvance` 时，preload 调一次 `chat-stream-host:attach`，宿主补发 `start`、已有用量和（如已结束）终态，正文由窗口订阅时的快照补全。关窗后重建的主窗口同样受管并能接回（`main.js` 传入 `getMainWindow`）。工具返回决定不补发。

无窗口期间已保存的回复同样补发一次，让新窗口补做摘要等动作；窗口取得保存回执即算认领，之后不再补发。所以提交后动作最多一次：窗口若在认领后、做完前消失，摘要和 Flowlock 不补做，准入仍由宿主收尾。

## 发送前停止

占位气泡出现后、请求发出前按停止，`topicAdmissionSingleChat` 不再发请求。这条是独立缺陷，开关关闭时也生效。

## 已知边界

- 退出应用时仍在进行的回复不保存，与原路径相同；未保存的正文只在内存里。
- 重启应用时，准入服务仍会清掉被中断话题的排队（原有规则），待核实的也一样。
- 磁盘一直写不进去时，该话题会一直占用，直到存上或重启。
- 切回话题时补上的正文若不足 1024 字，会按平滑播放的速度追上，不是瞬间出现（`streamManager` 的突发阈值，本次未改）。
- 接回的气泡在界面上显示接回时间，磁盘上是真实时间，重新载入话题后一致。

## 验证

`node --test tests/chat-stream-host.test.mjs`；`node scripts/probe-chat-stream-host-electron.cjs`（隔离 Electron，本地假 SSE：工具循环中刷新、后台零正文与切回、停止、保存失败、关窗、重建窗口。页面用真实 feed、桥和消费端，气泡绘制用内存代替，不是完整客户端）。
