# V 学术 · 自动化任务与 IPC 契约

本文定义 V 学术自动化任务编队（**订阅雷达** 与 **多篇横向对比矩阵**）在渲染层、主进程任务状态机与分布式插件之间的唯一对外契约。整体工作台背景与插件完整命令表见 [`./v-scholar-v1.md`](./v-scholar-v1.md) 与 [`./v-scholar-agent.md`](./v-scholar-agent.md)。

---

## 调用链路与安全隔离边界

```text
Renderer (modules/scholar/scholar.mjs)
  → Preload (preloads/scholar.js)
  → IPC (scholar:request · modules/ipc/scholarHandlers.js)
  → Task API & Engine (modules/scholar/taskApi.js + tasks.js)
  → Single-Turn Dispatch (modules/scholar/taskDispatch.js → vcpComplete)
  ← Result Submission (ScholarController · command=SubmitTaskResult)
```

- **来源门禁与凭据隐藏**：`scholar:request` 严格校验事件发送方为当前学术窗口 `mainFrame`。主进程 `tasks.js` 的 `publicJob` 在向渲染层返回任何任务状态前，剥离单任务交卷凭据 `ticket`（即 `taskId`）与内部派单材料 `scope`，渲染层仅持有公开任务 `id`（`jobId`）。
- **人工确认派发原则**：启动客户端、后台定时器或执行雷达来源扫描（`scanRadar`）均不会自动向模型派发推理请求；雷达 AI 初筛（`startRadarReview`）必须在用户在界面选定候选批次后，通过主进程原生 `dialog.showMessageBox` 二次确认方可建单派发。

---

## 对外 IPC 操作契约（`window.scholar.*`）

所有参数与返回值均为结构化对象：

| IPC 方法 | 请求参数 | 返回结构与状态契约 |
| --- | --- | --- |
| `taskSettings()` | 无 | `{ agents: [{ id, name }], radarAgentId, compareAgentId }`；`null` 表示对应自动任务已禁用 |
| `setTaskSettings(req)` | `{ radarAgentId, compareAgentId }` | 持久化至 `<AppData>/Scholar/tasks-v1.json` 并返回最新 `{ agents, radarAgentId, compareAgentId }` |
| `startComparison(req)` | `{ paperIds, dimensions, mode: 'abstract' \| 'full' }` | 校验论文集合与维度后创建矩阵任务，返回 `{ id }`（`mode: 'full'` 在内部映射为 `fulltext` 证据模式） |
| `getTask(req)` | `{ id }` | `{ id, status, error?, interruptStatus?, result? }`；`status` 取值为 `queued` \| `running` \| `completed` \| `failed` \| `timeout`。矩阵完成时 `result.cells` 元素结构为 `{ paperId, dimension, conclusion, evidence }` |
| `radarState()` | 无 | `{ subscriptions, candidates, sources, review?, latestScan?, scanning }`；`candidates` 含 `{ id, record, matches: [{ name }], review?, savedId, dismissed }` |
| `scanRadar()` / `stopRadar()` | 无 | `scanRadar` 顺序扫描所有已启用订阅规则并返回最新 `radarState()`；`sources` 按「规则 + 来源（arXiv / OpenAlex）」独立记录最后成功时间或错误信息，不将网络失败静默归零 |
| `saveSubscription(req)` | `{ id?, name, term, category, topic, instructions, enabled, sources }` | 新建或更新雷达订阅规则（内部映射 `keywords` 与 `criteria`），成功后由前端重读 `radarState()` |
| `removeSubscription(req)` | `{ id }` | 删除指定订阅规则 |
| `startRadarReview(req)` / `stopRadarReview(req)` | `{ ids, criteria, agentId? }` / `{ id? }` | 经主进程弹窗确认后启动本批候选摘要初筛，或中止运行中的初筛任务 |
| `saveRadarCandidate(req)` / `dismissRadarCandidate(req)` | `{ id }` | 将雷达候选正式转入本地馆藏（写入 `savedId`），或标记为已忽略（`dismissed: true`） |

---

## 单轮派工与 `SubmitTaskResult` 交卷生命周期

1. **独立单轮请求组装（`modules/scholar/taskDispatch.js`）**：派工器复用 `singleChatRequestOrchestrator` 展开目标 Agent 配置、酒馆规则与工作区占位符，构造以任务 `messageId` 为独立上下文的单条非流式请求（`stream: false`），经 `vcpComplete` 发送给后端。论文标题与摘要统一置于 Markdown 引用块中并声明为不可信数据；`fulltext` 矩阵单据额外下发锁定的 `id + hash + kind`，引导 Agent 调用 `ScholarController` 的 `Read` / `SearchText` 核对页码或块号依据。
2. **唯一交卷通道（`SubmitTaskResult({ taskId, result })`）**：聊天回复正文不作为任务结果；Agent 必须直接调用 `ScholarController` 的 `SubmitTaskResult`，传入派单凭据中的 36 位 UUID `taskId` 与结构化 `result`（对象或 ≤ 150 KB 的等价 JSON 字符串）：
   - **雷达初筛**：`{ "selected": [{ "id": "<候选原始ID>", "reason": "<一句推荐理由>" }] }`，仅列入推荐项，无入选时传 `{"selected": []}`；未完成有效交卷不写入本轮筛选结论。
   - **对比矩阵**：`{ "cells": [{ "id": "<固定论文ID>", "dimension": "<维度>", "conclusion": "<结论>", "evidence": "<依据或未报告>" }] }`，须完整覆盖单据内所有 `论文 × 维度` 组合。
3. **幂等验收与五分钟超时中断**：主进程完整校验候选/矩阵条目归属并落盘 `tasks-v1.json` 后，向插件返回 `accepted · <jobId>`；同一 `taskId` 重复提交完全相同的标准化结果保持幂等通过。任务启动满 5 分钟（`300_000 ms`）仍未交卷时，状态机**先将任务封卷为 `timeout`**（此后迟到的交卷一律拒绝），再以派单 `messageId` 作为 `requestId` 向 VCP 服务器投递标准 `/v1/interrupt` 中断请求并记录 `interruptStatus`。
4. **测试隔离准则**：自动化验证严格区分离线跨层测试（使用临时目录与桩函数，零用户馆藏访问、零运行区改动、零真实模型额度消耗）与真实服务器联调验收。
Kerr 单人维护 renderer → preload → scholar:request → tasks → ScholarController。以下参数为对象；禁止向 renderer 公开插件交卷凭据或整个 job.scope。

- taskSettings(), setTaskSettings({radarAgentId,compareAgentId}) → {agents:[{id,name}],radarAgentId,compareAgentId}；null 禁用。
- startComparison({paperIds,dimensions,mode:'abstract'|'full'}) → {id}。getTask({id}) → {id,status,error?,interruptStatus?,result?}；状态 queued/running/completed/failed/timeout。矩阵 result.cells 为 paperId,dimension,conclusion,evidence。
- radarState(), scanRadar() → {subscriptions,candidates,sources,scanning}。手动扫描启用规则；sources 按规则和来源返回扫描状态，不将失败当零结果。
- saveSubscription({id?,name,term,category,topic,instructions,enabled,sources}), removeSubscription({id}), saveRadarCandidate({id}), dismissRadarCandidate({id})；成功重读 radarState。候选含 id,record,matches:[{name}],review?,savedId?,dismissed。
- 插件 SubmitTaskResult({taskId,result})：taskId 为单任务交卷凭据，与界面 id 分开。雷达必须由用户手动选篇并确认发送；扫描、启动、定时器不得派发。雷达 selected 仅列入选项 id/reason，可为空；未成功交卷不产生本轮结论；矩阵 cells 用 id 标识固定论文。完整校验、持久化后 accepted；相同交卷幂等。五分钟到期先封卷，再以该 messageId 作 requestId 投递标准 /v1/interrupt。
- 验收区分离线跨层测试与实际模型/服务器；测试不得访问用户馆藏、修改运行区或索取真实模型额度。