# VChat Core：主聊天之外的使用方

命令与视图约定见 `docs/VChat-Core.md`。本文说明主窗口单聊与群聊以外的部分如何使用核心。

## 1. 辅助对话（侧聊，`sidechat_…`）

- 子话题与普通话题同构（`UserData/<agent>/topics/sidechat_…/history.json`），另有侧聊自己的元数据文件，不写入 `config.topics`。
- 发送、停止、重新回复都是 `submit` 与 `stop`。提交带 `options: { model, sideChat: { parentTopicId, contextMode } }`，由核心组装请求时使用；父话题快照由核心按子话题目录读取。
- 回复进行中可继续发送，消息排队。重新回复经 `removeFrom`，旧回复在请求发出时才移除。
- 侧栏可见时自带一个 `chatCoreClient`（`modules/renderer/side-chat/core-session.js`），不可见时断开连接。
- 删除子话题、删除分支或父话题前先 `discard`。历史的其他改动经 `coreHistoryWriter`。

## 2. 语音聊天与划词助手

两个窗口共用 `modules/renderer/auxChatSession.js`。

- 第一次发送时用 `createNewTopicForAgent` 建真实话题（“语音通话 时间”“划词助手 时间”），之后发送、停止、重新回复都是 `chatCoreCommand`。发送带 `immediate`，话题忙时核心直接拒绝，窗口不排队。
- 回复由本窗口的 `chatCoreClient` 订阅视图画出，语音窗口在流上边收边读。
- 历史全部由核心写入。关窗时 `stop` 并按内容起名；直接关系统窗口也会 `stop`。划词窗口复用时先停旧话题，下一次发送另建话题。
- 请求由核心组装。窗口特有的两项随 `submit.options` 带去：`systemPromptAppend`（接在 Agent 提示词后的一段，桌宠等追加段落照常再加）与 `stream: true`。
- 请求没能发出时，窗口在消息列表下显示原因与“继续”“撤回”。
- 准入：`chatCoreHost` 按窗口对象认（`getAuxWindows`），且须为顶层框架。可用 `submit`、`stop`、`withdraw`、`resume`、`confirm-returned` 和取视图地址；不能 `history`、`waiting`，也收不到 `prepare`。
- 桌宠按语音窗口报来的话题（`voice-chat:session-topic`）识别语音会话。

## 3. 独立聊天与桌宠

- 独立聊天应用（`modules/ui-system/interactive-chat-app.js`）同样经 `chatCoreCommand` 与 `chatCoreClient`。
- 桌宠的停止按钮发 `stop`（`DeskPetmodules/mainWindow/bridge.js`）；闲时搭话经 `topicSubmission` 提交。

## 4. 监听回复的功能

核心回复的请求与响应流不经过主进程的请求代码，附带功能照主进程事件流接入：

| 监听方 | 事件来源 |
|---|---|
| 桌宠等主进程模块 | `chatCoreEffects` 派发 `chat:request-start`、`chat:stream-payload`（仅单聊） |
| 模型使用次数、调用轨迹、心情 | `chatCoreEffects`（群聊只记调用轨迹） |
| 通知、自动命名、心流、话题列表、上下文压力 | 主窗口 `chatCoreFinishEffects`（`chat-core:finished` 与 `chatCoreClient.onTurn`） |
| 立绘情绪（`agentEmotionFeed.js`）等窗口内订阅者 | 窗口事件 `vcp:core-reply-stream`（当前话题有正文增量） |

旧接口 `onVCPStreamEvent` 已删除。`VCPDistributedServer/Plugin` 下的 `AgentSoulSideCard` 与 `GuanLanTerminal` 仍按“接口存在才订阅”的写法引用它，现在收不到事件。

## 5. 一次性请求

不是聊天的请求（没有话题、排队与保存）不经核心：

- 学术任务走 `modules/services/vcpComplete.js` 的 `complete`（非流式，可中止），请求消息由旧 JS 组装链（`chatContextPipeline`）与 `modules/chat/chatRequestBody.js` 生成。不触发 `chat:*` 挂钩，不记调用轨迹、心情与模型使用次数。
- 话题命名、翻译、摘要、输入优化等各自直接请求。
