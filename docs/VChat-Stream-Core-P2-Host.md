# 应用级宿主 | P2 第 2 条，首个入口：主窗普通单聊

2026-12-24 · 默认关闭。实现：`modules/services/chatStreamHost.js`，接线：`modules/ipc/chatHandlers.js`、`preloads/api/chat.js`。只复用 Electron Main，不新建进程，不改 CDS；独立宿主与 CDS 的联合设计仍留待后续。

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

窗口代码不变：它照旧调用保存、释放、中继、待核实，preload 先问宿主。归宿主的返回宿主已执行的那一次的回执，窗口带来的正文不会被采用；不归宿主的返回 null，走原通道。令牌不符的迟到终稿被拒绝（`STALE_REQUEST`）。

## 状态

```
running ─终态─→ committing ─成功─→ saved ─收尾─→ settled ─→ 只留回执
   │                 └─失败或超时─→ 待核实一次，正文保留，可重试
   └─内容送达前停止─→ deferred（窗口要求保存才写，否则只释放）
```

- 首个终态生效，后来的忽略。
- 保存成功后：窗口在场，等它做完提交后动作再收尾，限时 60 秒，需压缩时 10 分钟；到时宿主自己收尾。窗口不在场，立即收尾。
- 窗口不在场，但有排队消息或任务停在工具返回处：下一轮请求要由窗口组装，所以持有准入，窗口回来再继续。
- 工具返回处的主动打断只在窗口在场时进行；没有窗口就让工具循环自己做完。
- 保存限时 15 秒。超时不等于没写：重试只等原来那次写入，不发第二次。
- 保存失败不走释放，调用 `reportUncertain`。注意现有准入服务的“待核实”等同失败清理：清空该话题的排队和租约。宿主沿用此语义，没有另造。
- 释放本身出错：每 60 秒重试，共 3 次。

## 窗口重开后怎样接回

主框架导航、渲染进程崩溃、窗口销毁只解除观察。新文档订阅 `onTopicAdmissionAdvance` 时，preload 调一次 `chat-stream-host:attach`，宿主沿 `vcp-stream-event` 依次发 `start`、一个含全部已收内容的批次、（如已结束）终态，之后照常续传。日志在投递前记录，发送与接回都在同一线程同步完成，所以不缺片、不重复。纯正文分片在日志里合并，大小与回复相当。

无窗口期间已保存的回复同样重放一次，让新窗口补做摘要等动作；窗口取得保存回执即算认领，之后不再重放。所以提交后动作最多一次：窗口若在认领后、做完前消失，摘要和 Flowlock 不补做，准入仍由宿主收尾。

## 订阅层接入点

`createChatStreamHost({ publish })`：每个批次和终态调用 `publish(packet, { messageId, operationId, scope })`，抛错不影响提交。生产环境经 `chatHandlers.initialize` 的 `context.publishStreamFact` 注入，目前没有注入。订阅层接通后可取代上面的重放。

## 已知边界

- 退出应用时仍在进行的回复不保存，与原路径相同；未保存的正文只在内存里。
- 宿主只认启动时那个主窗口。macOS 关窗后由 dock 重建的新窗口不受管，也接不回旧运行；需要 `main.js` 传入 `getMainWindow`。
- 接回的气泡在界面上显示接回时间，磁盘上是真实时间，重新载入话题后一致。

## 验证

`node --test tests/chat-stream-host.test.mjs`；`node scripts/probe-chat-stream-host-electron.cjs`（隔离 Electron，本地假 SSE，真实刷新与关窗；页面是简化消费端，不是完整客户端）。
