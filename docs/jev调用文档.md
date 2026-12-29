# Jev / System One 决策协议与 VCPChat 客户端接入手册

**Jev**（TypeSafe AI System One 模型）是面向软件流水线的快速、结构化校准决策模型：输入一段上下文状态（`state`）与一组类型化问题（`questions`），通过并行采样直接从 logits 评估候选分布与校准概率（RLCD），不自回归生成自由文本。

VCPChat 内置了支持 TypeSafe Jev、OpenRouter Decisions 与 Gemini Decision 网关的统一决策客户端（`modules/services/jevClient.js`），用于 JEV 智能群聊发言裁决、Loom 辅助判断等结构化决策链路。

---

## 1. 基础信息与提供商端点

| 项目 | 官方 TypeSafe | OpenRouter | Gemini Decision 网关 |
|---|---|---|---|
| **Endpoint** | `POST https://api.typesafe.ai/v1/systemone` | `POST https://openrouter.ai/api/alpha/decisions` | 自定义完整网关 URL（如 `https://gateway.example/v1/decisions`，不自动追加路径） |
| **Model** | `"jev-latest"` 或 `"jev-1.13.0"` | `"~typesafe/jev-latest"` | 模型名匹配 `/^gemini-decision(?:-|$)/i`（如 `"gemini-decision-2"`） |
| **Auth** | `Authorization: Bearer <TYPESAFE_API_KEY>` | `Authorization: Bearer <OPENROUTER_API_KEY>` | `Authorization: Bearer <API_KEY>` |
| **Content-Type** | `application/json` | `application/json` | `application/json` |

- **常规预算与时延**：常规单题预算 32k tokens、整次请求预算 64k tokens；典型响应延迟 70–500 ms，按输入 tokens 计费，输出免计量。

---

## 2. 请求结构与三类决策原语

标准 Jev 请求体包含 `model`、`state`（字符串、JSON 对象或数组）与 `questions`（非空键值映射，单次请求内所有问题共享 `state` 并行独立评估）：

```json
{
  "model": "jev-latest",
  "state": { "ticket": "Help! My payouts have been failing for 3 days." },
  "questions": {
    "is_urgent": {
      "type": "noul",
      "instructions": "Does this convey urgency?",
      "criteria": {
        "true": "Explicitly time-sensitive",
        "false": "No urgency expressed"
      }
    },
    "department": {
      "type": "choice",
      "instructions": "Which team should handle this?",
      "criteria": {
        "billing": "Payments, invoicing, refunds",
        "technical": "Bugs, outages, integrations",
        "sales": "Pricing, upgrades, new accounts"
      }
    },
    "frustration": {
      "type": "score",
      "instructions": "How frustrated is the customer?",
      "criteria": ["Calm", "Frustrated", "Very angry"]
    }
  }
}
```

| 原语 `type` | 用途 | `criteria` 约束 | 返回核心字段 |
|---|---|---|---|
| `noul` | 陈述真值概率判断 | 可选（`{ "true": "...", "false": "..." }`） | `noul`（`0`–`1` 校准概率） |
| `choice` | 多选一离散路由 | 必填对象，`2`–`255` 个键值选项（日常建议 `<= 100`） | `choice`、`probabilities`（各键概率和为 1）、`confidence` |
| `score` | 有序等级连续打分 | 必填数组，至少 `2` 个有序等级 | `score`（加权连续分值）、`legend`、`probabilities`、`confidence` |

> Gemini Decision 模型（`isDecisionModel(model) === true`）使用 `{ model, input, questions }` 请求结构：纯文本场景下 `input` 为序列化后的 `state` 字符串，带屏幕截图时为 `[{ type: "text", text }, { type: "image", mime_type: "image/jpeg", data }]`。

---

## 3. 响应结构

```json
{
  "model": "jev-1.13.0",
  "answers": {
    "is_urgent": {
      "type": "noul",
      "noul": 0.95
    },
    "department": {
      "type": "choice",
      "choice": "billing",
      "probabilities": {
        "billing": 0.87,
        "technical": 0.13,
        "sales": 0
      },
      "confidence": 0.8
    },
    "frustration": {
      "type": "score",
      "score": 1.04,
      "legend": { "0": "Calm", "1": "Frustrated", "2": "Very angry" },
      "probabilities": { "0": 0, "1": 0.96, "2": 0.04 },
      "confidence": 0.94
    }
  },
  "usage": {
    "input_tokens": 426,
    "output_tokens": 73
  }
}
```

---

## 4. 纯 JavaScript 原生 HTTP 调用示例

```js
async function callJev(state, questions, {
  provider = 'typesafe',
  apiKey = provider === 'typesafe' ? process.env.TYPESAFE_API_KEY : process.env.OPENROUTER_API_KEY,
  model = provider === 'typesafe' ? 'jev-latest' : '~typesafe/jev-latest',
  headers = {}
} = {}) {
  const url = provider === 'typesafe'
    ? 'https://api.typesafe.ai/v1/systemone'
    : 'https://openrouter.ai/api/alpha/decisions';

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      ...headers
    },
    body: JSON.stringify({ model, state, questions })
  });

  if (!response.ok) {
    throw new Error(`Jev HTTP ${response.status}: ${await response.text()}`);
  }
  return response.json();
}
```

---

## 5. 常见错误码

| 状态码 / 客户端错误码 | 含义 | 处理行为 |
|---|---|---|
| `401` | API Key 缺失或无效 | 检查 `Authorization` 头与 `jevApiKey` 配置 |
| `422` | 请求体 Schema 校验失败 | 检查 `questions` 字段、`choice` 选项数（2–255）与 `score` 等级数（≥2） |
| `429` / `500` / `502` / `503` / `504` / `529` | 速率限制、网关瞬断或服务过载 | `JevClient` 标记为 `retryable: true`，优先遵守 `Retry-After`，否则按指数退避重试 |
| `JEV_DISABLED` | 全局 Jev 服务开关未启用 | 在「全局设置 → Jev 服务」开启 `jevEnabled` |
| `JEV_CONTEXT_TOO_LARGE` | 本地估算超过 `240,000` tokens 硬上限 | 触网前本地直接拒绝，不静默截断候选 |
| `JEV_LONG_CONTEXT_UNSUPPORTED` | 非 TypeSafe 提供商请求超出 32k/64k 常规预算 | 切换至 TypeSafe 官方提供商或缩减单次输入规模 |

---

## 6. VCP 条件长上下文策略

VCP 生态对 Jev 长上下文采用统一的三级本地门控契约（VCPToolBox 后端 JS/Rust 重排器使用本地 `cl100k_base` 分词估算；VCPChat 客户端 `modules/services/jevClient.js` 使用与上下文压缩同口径的轻量字符权重估算：序列化 JSON 中码点 `> 127` 计 `1`、ASCII 计 `0.3` 并向上取整，回归用例见 `tests/jev-long-context.test.js`）：

1. **常规窗口（单题 `<= 32,000` 且整次 `<= 64,000` tokens）**：不附加实验长上下文请求头，保持标准请求最小开销。注意共享 `state` 同时计入每道单题预算 `count({ state, questions: { [key]: question } })` 与整次总预算 `count({ state, questions })`。
2. **TypeSafe 实验长上下文自动抬升（单题 `> 32,000` 或整次 `> 64,000`，且均 `<= 240,000` tokens）**：
   - 当 `provider === "typesafe"` 时，自动附加请求头 `TypeSafe-Danger-Zone-Long-Context: true`（即使外部 `options.headers` 传入 `'false'` 也会被长上下文门控覆盖为 `'true'`）。
   - 不对候选做自动分批，不改变 `choice` 概率归一化排序规则。
   - 当 `provider !== "typesafe"`（如 `openrouter`）时，触网前立即抛出 `JevClientError`（`code: "JEV_LONG_CONTEXT_UNSUPPORTED"`），不假设第三方网关转发或支持 TypeSafe 实验头。
3. **240,000 tokens 本地硬熔断**：
   - 单题或整次估算 `> 240,000` tokens（Gemini Decision 携带截图时为图像数据 `> 4 MiB` 或文本部分 `> 230,000` tokens）时，在本地直接拒绝并抛出 `JEV_CONTEXT_TOO_LARGE`，绝不发往网络或静默丢弃候选。
4. **策略边界**：本地估算仅作客户端安全门控，不等同于服务端分词器或实验长上下文可用性承诺；各业务侧原有的历史窗口条数与单条消息字符截断规则照常生效。

---

## 7. VCPChat 客户端接入架构

### 7.1 传输客户端（`modules/services/jevClient.js`）

- **配置解析优先级**：单次 `decide(state, questions, overrides)` 覆盖项 > `new JevClient(options)` 实例配置 > 环境变量（`JEV_PROVIDER`、`JEV_API_URL`、`JEV_API_KEY`、`JEV_MODEL`、`JEV_TIMEOUT_MS`、`JEV_MAX_RETRIES`、`JEV_RETRY_BASE_DELAY_MS`、`JEV_PROXY_URL`、`JEV_HTTP_REFERER`、`JEV_APP_TITLE`）> 提供商默认值。
- **多 Key 轮询池**：`parseApiKeys` 支持以英文逗号 `,`、中文逗号 `，` 或竖线 `|` 分隔多个密钥。每次 `decide()` 在首个异步点之前按 Key 池独立游标轮询选定一个 Key；同一次调用及其后续退避重试全程固定使用该 Key。
- **HTTPS 代理与图像资产**：配置 `proxyUrl`（仅允许 `http://` 或 `https://`）时复用缓存的 `HttpsProxyAgent` 并显式置 Axios `proxy: false` 防止二次环境代理。传入 `options.screenImage` 时，TypeSafe 路径经 `sharp` 旋转修正并缩放至 `1568×1568` 以内（`<= 3 MiB` 静态 PNG/JPEG），写入顶层 `assets` 并附加 `TypeSafe-Danger-Zone-Images: true`。

### 7.2 全局服务与设置面板（`modules/services/globalJevService.js`、`modules/settings/schema/jev-service.js`）

主进程通过 `GlobalJevService` 读取 `AppData/settings.json` 中由 `jev-service` 设置分区维护的配置：

| 设置字段 | 范围 / 默认值 | 说明 |
|---|---|---|
| `jevEnabled` | `boolean`（默认关闭） | 全局总开关；关闭时主进程所有 `globalJevService.decide()` 调用直接报 `JEV_DISABLED` |
| `jevProvider` | `'typesafe'` \| `'openrouter'`（默认 `'typesafe'`） | 服务提供商 |
| `jevApiUrl` | URL 字符串 | 留空时按提供商取默认端点；Gemini Decision 模型必填完整网关 URL |
| `jevApiKey` | 字符串 | 本机保存，支持 `,` / `，` / `|` 分隔多 Key 轮询 |
| `jevModel` | 字符串 | 留空按提供商取 `jev-latest` 或 `~typesafe/jev-latest`；填 `gemini-decision*` 自动切换请求格式 |
| `jevTimeoutMs` | `1000`–`300000`（默认 `30000`） | 单次 HTTP 请求超时（毫秒） |
| `jevMaxRetries` | `0`–`10`（默认 `2`） | 限流、过载与网络异常的最大重试次数 |
| `jevRetryBaseDelayMs` | `1`–`30000`（默认 `500`） | 指数退避初始延迟（毫秒） |
| `jevProxyUrl` | URL 字符串（可选） | 独立 HTTPS 代理地址 |
| `jevHttpReferer` / `jevAppTitle` | 字符串（默认标题 `VCPChat`） | 仅在 `openrouter` 提供商下注入 `HTTP-Referer` 与 `X-OpenRouter-Title` |

### 7.3 JEV 群聊发言裁决（`modules/services/chatCoreGroup.js`、`Groupmodules/modes/jevDecisionMode.js`）

1. **核心发起裁决请求**：在 `jev` 模式群聊中，Rust 聊天核心（`rust_chat_data_service/src/core/group/schedule.rs`）先安排正文直接点名的成员按出现顺序发言；当发言计划耗尽且本轮自主裁决次数未达 `modeSettings.jev.maxAutonomousRounds`（默认 `12`，范围 `1`–`100`）时，核心在 `/v1/chat/host` 事件流上发出 `prepare`（`kind: "plan"`）。
2. **主进程组装与并行评估**：`modules/services/chatCoreGroup.js` 直接读取话题最新 `history.json` 与活跃成员配置，交 `Groupmodules/modes/jevDecisionMode.js` 构造 `state`（群设定、最近 `historyWindow` 条纯文本投影消息、各成员距上次发言间隔与本轮发言计数）并一次并行提问：
   - `speaker_routing`（`choice`）：各活跃成员（附各自 `memberStyles` 触发风格）+ `end_conversation` 选项；
   - `continue_discussion`（`noul`）：评估继续自主推进对话是否自然且有实质增量。
3. **阈值判定与回传**：
   - 非 `forceContinue` 时，若 `continueProbability < continueThreshold`（默认 `0.45`），或 `endProbability >= stopThreshold`（默认 `0.55`）且不低于最高成员概率，即判定收场；
   - 否则按概率降序筛选 `>= speakerThreshold`（默认 `0.16`）的前 `maxSpeakersPerRound`（默认 `3`）位成员（无人过线时按 `fallbackPolicy: 'stop' | 'top_speaker'` 处理），经 `POST /v1/chat/prepared` 答复 `plan: { speakers, stop }`。
   - 等待裁决期间若有新消息或手动邀请入场，核心将 `round.deciding` 置 `false` 作废当前裁决，`chatCoreGroup.js` 随即中止在途 `AbortController`。
