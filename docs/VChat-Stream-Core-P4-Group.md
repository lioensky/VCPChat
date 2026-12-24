# 群聊接入运行事实 | P4 群聊部分

2026-12-24 · 默认关闭。实现：`Groupmodules/groupStreamHost.js`（主进程）、`modules/renderer/groupStreamSource.js`（窗口侧）；接线：`Groupmodules/groupchat.js`、`modules/ipc/groupChatHandlers.js`、`preloads/api/groupChat.js`、`renderer.js`。

## 现状（开关关闭时不变）

- 群聊的请求、排队、写历史、话题总结本来就在主进程。刷新或关窗（应用仍存活）不中断，终稿照样写一次。
- 断的是显示：刷新后的新文档只收到后面的分片，气泡缺前半段，直到终稿到达；刷新期间开始或结束的发言没有气泡；JEV 裁决期间刷新，停止按钮消失。
- 每个分片都发给窗口，不管该话题是否在屏幕上。

## 做法

`groupchat.js` 仍是唯一写者，也仍由它决定顺序、插队、停止和重试。它在每个发言人的四个时刻通知宿主：开始、解出一段内容、终稿已落盘、结束。宿主只记录事实和投递，不写历史，不碰准入。

| 项 | 规则 |
| --- | --- |
| 归属 | 会话是 `group:群/话题`；发言人只在消息的 `agentId` 里 |
| 代际 | 每次发言一个新的 `streamOperationId`。同一消息号再次开始时旧代际作废；每个代际只收自己那次调用的事件，终态之后的一律丢弃 |
| 解释 | `createGroupStreamHistory` 解一次，写历史和运行事实用同一份结果 |
| 终态 | 窗口显示的就是刚写进历史的那条消息。没写成时发明确的失败终态，不再让气泡一直转 |
| 正文 | 只在窗口订阅时发，每次一个在途包（复用 `streamSubscriptions`）。正文出现桌面推送标记后一直订阅 |
| 状态 | `agent_thinking`、`start`、用量、终态照常发，不含增量正文；队列与 JEV 事件原样转发 |
| 接回 | 新文档调一次 `group-stream:attach`：按发言顺序补发窗口不在期间结束的发言（最多 64 条，更早的只在历史里）、仍在进行的发言和 JEV 运行状态，正文取快照 |

停止仍走 `interrupt-group-request` 和 `interrupt-group-chat-queue`，不经宿主。

## 开关

`settings.json` 顶层，启动时读一次，改后需重启：

```json
{ "groupChatStreamHost": { "message": true, "invite": true, "redo": true } }
```

`message` 是用户发言后的顺序、随机两种模式；`invite` 是点名邀请和 JEV 会话中的每次发言（JEV 本来就走邀请路径）；`redo` 是重新回复。没写或不是 `true` 的入口走原路径。游戏对局的邀请不接入。一次发言开始时定归属，之后不变。

## 已知边界

- 关窗后**重建**主窗口：`main.js` 目前只把启动时的窗口交给 `groupChatHandlers`，需要像 `chatHandlers` 那样传入 `getMainWindow` 才能接回和发言。刷新不受影响。
- 保存失败不自动重试，与原来相同：准入保留占用并报告待核实。
- 退出应用时仍在进行的发言不保存，与原来相同。
