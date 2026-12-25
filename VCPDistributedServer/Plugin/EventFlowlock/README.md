# EventFlowlock

- **委托其他 Agent 施工**：用 AgentAssistant 异步派工，再用 `Track` 绑定委托号、话题、统筹人和施工人。两种角色齐全时自动建单。回执到达后进入审查，通过后默认结案；需要用户验收时传 `requireFinalAcceptance: true`。群聊的交付确认另由 `requireDeliveryConfirm` 控制。
- **让本机程序后台执行**：需要宿主提供 `postResult`。只有 `Status` 中的 `jobs.direct` 为 `true` 且已在本机授权程序和投递目标时，才能调用 `StartJob` 直投结果和附件。当前上游未提供该接口，异步委托不依赖它。

## 远程委托的回执

跨端使用 AgentAssistant 前，在运行 VCPToolBox 的服务器上部署配套服务。桌面插件不会替你安装它。

1. 把本目录 `relay/` 下的四个文件复制到 VCPToolBox 的 `Plugin/FlowlockRelay/`，在目标目录将 `manifest.json` 改名为 `plugin-manifest.json`。
2. 确认服务端可加载 `better-sqlite3`、`modules/asyncResultStore` 和 `modules/safeFilePath`，并启用了 VCPToolBridge。重载服务，检查 FlowlockRelay 和桌面 EventFlowlock 已注册。
3. 复用已有分布式连接配置。只在需要时设置 `EVENT_FLOWLOCK_DEFAULT_SENDER` 为已注册的发送者。使用智能审查前在 VChat 中配置 JEV。

显式登记的远程委托按设备和绑定代次接收回执。中继离线时会退避重试，不要据此重复派工。仅从历史占位符发现的单据不会抢占远程绑定。

## 本机后台任务（可选）

支持直投的宿主可在账本同目录创建 `jobs.profiles.json`。为每个 profile 指定可信程序的绝对路径、固定参数、发送者和允许投递的话题。程序以当前用户权限运行，从标准输入读取 JSON，标准输出作为结果摘要。示例中的路径和 ID 需替换：

```json
{
  "version": 1,
  "profiles": {
    "stats": {
      "program": "/usr/bin/python3",
      "args": ["/absolute/path/stats.py"],
      "senderId": "agent_id",
      "allowedTargets": [
        {"itemType": "agent", "itemId": "agent_id", "topicId": "topic_id"}
      ]
    }
  }
}
```

调用 `StartJob` 时传入 `profile`、`topicId` 和 `input` 对象。收到 `jobId` 后即可结束本轮，结果自动返回原话题。若要停止任务，用 `CancelJob` 指定 `jobId`，以 `cancelled` 状态为准。

## 升级和回退

先排空在途任务，退出旧实例并备份 `AppData/EventFlowlock/`（自定义账本路径时备份相应目录）。首次启动从旧 JSON 导入业务数据，旧的裸话题游标不复用。新账本为 `ledger.json.v4.sqlite`，使用 WAL 和 FULL 同步。普通聊天变更按话题合并，空闲时不定时全量重写账本。

旧 JSON 不跟随新库更新。回退前排空新任务、停机并保留完整新库；旧版只能从升级前的快照继续，不能用旧快照重发已完成的任务。

本版本基于原仓库提交 `54ae43e6` 的 EventFlowlock 3.1.4（harirayugudaabbas-ui，CC BY-NC-SA 4.0）改写，替换账本、发现与路由机制，增加定向回执及本机程序直投。
