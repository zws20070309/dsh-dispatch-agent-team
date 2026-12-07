# 工作区深挖：能展示什么、哪里不同步、接口层有什么问题

> 取证日期：2026-12-07。本文每一条结论都能在代码里指到行，或在本机真实会话日志里量到数。
> 凡是「我推的」都标明推测；凡是「我量的」都给出样本量、采集时刻与复现命令。
>
> **关于本文里的数字**：它们是**某个采集时刻的快照**，而 DSH 会话日志是 append-only 的 ——
> 你读到这份文档时，同一批会话又写了新事件，重跑会得到略有差异的数（实测 5 分钟内
> 「步数」从 5,241 漂到 5,258）。所以本文的判据是**数量级与比例**，不是小数点后的精确值；
> 每个数字后面都写了采集时刻和命令，你可以自己复跑对账。
>
> 采集时刻：**2026-12-07T07:45Z 前后**（UTC，对应本地 15:45）。

## 0. 先说结论（三句话）

1. **角标曾经是结构上做不到实时的**（原因：数据源里没有中间状态），**本轮已修**。
   旧路径的数据源是**持久事件**，而 `assistant/message` 只在**整步结算**时落盘。
   本机实测 `step/start → assistant/message`
   **p50 ≈ 6.0s、p90 ≈ 16.7s、p99 ≈ 46s、max = 322s**（5,258 步，12 个会话，2026-12-07T07:48Z）。
   也就是说：旧实现的一张卡片会在「思考中」上停 6 秒到 5 分钟，而模型其实早就开始说话了。
   **修法（已落地）**：画布现在和聊天框吃**同一份**官方 `eventSource`，把 transient 的
   `assistant/live-chunk` 折成活动状态 —— 见 §2.6。
2. **点开卡片后右侧的聊天框，实时性靠的是官方那份 eventSource（这一半是对的），但内容有实质缺口**：
   团队消息行在**这 12 个样本里**是 0 条（全库另有 320 条，见 §3.2）、**7.0% 的行被 2000 码元截断**。
   数字随会话继续写入而漂移，判据看比例不看绝对值（见文首「关于本文里的数字」）。
3. **接口层没有越权口子，但有一处语义缺口**：`team-questions`/`team-detail` 走 60 秒 TTL 的冷日志快照，
   而该快照只在 `statsForSession` 的两条降级分支里被作废 —— 会话没有活体 agent 时，这两个 op 最坏会读到 60 秒前的数据。

---

## 1. 实时性：三套时钟，各自的速度不一样

工作区里同时跑着三套刷新机制，理解它们的差别是理解所有「不实时」的前提。

| 层 | 数据源 | 刷新方式 | 实测间隔 |
|---|---|---|---|
| 画布节点（token/时长/TODO/tps） | 持久事件 + 活体 `session.eventAt` | `team-graph` 轮询 | 1.2s（变化中）/ 5s（稳定） |
| 卡片角标（activity） | **只**持久事件 | 同上 | 1.2s / 5s —— **但数据本身 6s~5min 才更新一次** |
| 抽屉对话（聊天框） | 官方 `eventSource`（含 transient live-chunk） + `team-conversation` 兜底 | 订阅推送 + 轮询 | 每帧（推送）/ 1.2s→10s（兜底） |

代码位置：

- 画布轮询：`lib/client.js:9558`（`FAST_MS = 1200` / `SLOW_MS = 5000`），档位由 `state.changedRecently` 决定。
- 抽屉轮询：`lib/client.js:8498` 起（`DRAWER_FAST_MS = 1200` / `DRAWER_SLOW_MS = 3000` / `DRAWER_LIVE_MS = 10000`）。
- 抽屉推送：订阅 `live.eventSource.subscribe(onFeed)`，每个 token publish 一次，
  用 `requestAnimationFrame` 合并到一帧。

> **关键不对称**：抽屉有一份会推送的实时源，画布**没有**。画布只有轮询，而且轮询读的是持久事件。
> **这条不对称已在 2026-12-07 补上**（画布现在也 retain 全队，见 §2.6）。
> 在此之前它只 retain 一个，是因为 `bridgeRetain`（`lib/client.js:120`）是单会话的。

---

## 2. 卡片右上角角标：为什么不实时（本轮最硬的发现）

### 2.1 数据是怎么来的

`lib/graph.js` 的 `touchActivity` 是唯一的写入口（`:345`），允许的五个值在 `ACTIVITY_KINDS`（`:326`）。
所有写调用点（读代码逐个确认，不是看注释）：

| 事件 | 写入 | 行号 |
|---|---|---|
| `turn/start` | thinking | `lib/graph.js:514` |
| `step/start` | thinking | `lib/graph.js:491` |
| `assistant/message`（最后一块是 reasoning） | thinking | `:398-400` |
| `assistant/message`（最后一块是 text） | replying | `:398-401` |
| `tool/call` | tool（并记工具名） | `:450` |
| `tool/result`（还有未回调用） | tool | `:477` |
| `tool/result`（全部回来） | thinking | `:479` |
| `llm/retry` | retry（并记错误码） | `:500` |
| `compaction/start` | compaction | `:505` |

这九个事件**全部是持久事件**。而 `lib/runtime.js` / `lib/graph.js` 读它们的路径只有两条：
活体 `session.eventAt(seq)`（`lib/graph.js:1440`）与冷日志快照（`lib/graph.js:1323`），两条都是持久日志。

### 2.2 transient 事件根本不在这条链上

官方把流式 token 折成 `assistant/live-chunk` 的 **transient** 行，只存在于 `eventSource` 窗口里
（`lib/client.js:63` 记的就是这件事，`wsFoldLive` 也只认这个类型）。

我扫了 12 个最新会话的**整份持久日志**，事件类型直方图里**没有任何** live/chunk/stream 类事件：

```
5309 tool/call      5231 step/start     5216 assistant/message    4879 tool/ptc-dispatch-start
5308 tool/result    5230 step/end        4876 tool/ptc-dispatch      2240 job/registered
...（共 43 种类型，名字里带 live/chunk 的一类都没有）
```

命令：`node .probe-tmp/durability.cjs`

**结论**：角标读不到任何「正在生成」的中间状态，它只能在持久事件落盘的那一刻才知道发生了什么。

### 2.3 量化：角标多久才更新一次

`assistant/message` 是整步结算时写的一条（这就是为什么 live-chunk 必须存在 —— 官方要让聊天框在结算前也有字）。
于是：**`step/start` 写下 `thinking` 之后，一直要到 `assistant/message` 落盘才会变成 `replying` 或 `tool`**。

实测（12 个最新会话，5,258 步，2026-12-07T07:48Z）：

采集时刻 2026-12-07T07:48Z，样本 = 本机 mtime 最新的 12 个会话（含 session-4a5455f8 的 16.8MB 大日志）：

| 分位 | 间隔 |
|---|---|
| p50 | **≈ 5,984 ms** |
| p90 | **≈ 16,733 ms** |
| p99 | **≈ 46,592 ms** |
| max | **322,160 ms**（session-4a5455f8 turn58 step96） |
| > 5 秒的步数占比 | **62.0%**（3,258 / 5,258） |

命令：`node tools/workspace-audit.cjs --section activity`（会先打印采集时刻与样本清单，可对账）

也就是说 **62% 的步**里，用户会在角标上看到「思考中」超过 5 秒 —— 而实际情况是模型可能已经在
吐正文、或者在并发调工具。角标说的「此刻在做的事」在绝大多数步里是**滞后的**。

### 2.4 `replying` 几乎看不见

`replying` 只在 `assistant/message` 的最后一块是 `text` 时写（`:398-401`），而在时间轴上它马上会被
下一条 `step/start` / `tool/call` / `tool/result` 覆盖。实测（同样 12 个会话）：

| 指标 | 值 |
|---|---|
| 会写 `replying` 的条数 | **114**（对比：`tool/call` 5,314 次、`step/start` 5,236 次） |
| `replying` 存活时长 p50 | 2,484 ms |
| p90 | 10,010 ms |
| < 200ms 的条数 | 12 / 114（10.5%） |

`replying` 的**出现频率**只有 `tool` 的 **2.1%**（114 vs 5,314）。用户几乎永远看不到「正在回复」这个状态，
哪怕模型 90% 的时间都在说话。

命令：`node .probe-tmp/replying-visible.cjs`

### 2.5 还有一层：数据没变时指纹让整帧跳过

`wsApplyGraph`（`lib/client.js:7657`）在指纹相同的时候**直接 return**，只同步底栏与停止键。
`wsFingerprint`（`lib/client.js:7503`）算进了实时状态种类，所以角标变化会进指纹 ——
这一点是对的。但反过来说：**角标不变的那些轮次里，卡片一个字节都不会重画**，
所以即便宿主那边角标变了、只是没进指纹，也不会被察觉。

当前实现是安全的（`n.activity` 在指纹里），但这是**约定**而不是**结构保证** —— 详见 §6 的 P2-3。

### 2.6 【已修】本轮把角标接到了官方 eventSource 上（2026-12-07）

上面 §2.1–§2.5 描述的是**旧实现**。这一轮已经改掉，做法与验证如下。

#### 为什么只能在浏览器半做

实测两处：

- **宿主侧拿不到**：`dsh-session` 的 Session 里 `eventSource` / `transient` / `live-chunk` 各出现 **0 次**；
- **浏览器侧拿得到**：官方 `sessions.retain(id)` 的 binding 上就有 `eventSource`
  （`lib/client.js:138` 早就在用，只是此前只有抽屉用）。

所以实时通道只能开在浏览器半。

#### 改了什么（全部在 `lib/client.js`）

| 件 | 作用 |
|---|---|
| `canvasFeeds`（Map） | 成员名 → 该会话的 eventSource 订阅槽 |
| `wsSyncCanvasFeeds(state)` | 每帧按名单增删订阅（**幂等**：已有的跳过、消失的收掉） |
| `wsReleaseCanvasFeeds()` | `closeWorkspace` 时**全部**释放（retain 是引用计数，漏一个永久占一格） |
| `wsActivityFromEntries(entries)` | 把 transient chunk 折成 `{kind, since, tool}` |
| `wsLiveActivity(name)` | 对外取「此刻在干什么」 |
| `wsLiveFingerprintOf(name)` | 进指纹的那一小段（**不含**时间戳） |
| `state.onLiveChange` | 状态种类变了 → 200ms 节流后就地重画角标 |

#### 折叠判据与官方逐字对齐

官方 `ClientAssistantStream.acceptFrame` 产出的 transient 行形状（asar 实读）：

```
{ type: 'transient', event: { type: 'assistant/live-chunk', seq, time,
                             data: { attemptId, turn, step, chunk: frame.chunk } } }
```

而 `chunk` 的三种 delta 由 `expandAssistantStream` 产出（同文件，逐字核对）：
`text-delta` / `reasoning-delta` / `tool-call-delta`（后者带 `name` 与 `argumentsDelta`）。

折叠规则（**最后到的那个 delta 决定状态**，与官方 BlockAssembler 同口径）：

| chunk.type | 状态 |
|---|---|
| `reasoning-delta` | `thinking` |
| `text-delta` | `replying` |
| `tool-call-delta` | `tool` + 工具名 |
| 其它（block-end / usage / finish） | 不改变状态 |

#### 四条不变式（都有变异钉住）

1. **同一状态连续到达不刷新起点** —— 否则「已持续 N 秒」永远显示 0s（与 `graph.js:345` 的 `touchActivity` 同一条）。
2. **指纹只含种类与工具名，不含时间戳** —— 含了会让「数据变了」恒真，自适应轮询永远停在 1.2s 快档。
3. **实时为空时必须退回画布那份值** —— 历史快照 / 团队已结束没有活体 eventSource，
   不退回的话历史画布会一张角标都看不到（那是倒退）。
4. **关闭工作区必须全部释放** —— retain 是引用计数（`retainScope` → `retainedBy[source] += 1`，
   `count === 0` 才 retire），漏放 N 个就是 N 格永久泄漏。

#### 顺带修掉的一个真 bug

任务板在`wsRender`末尾会重画，但**实时重画那条路径没有调它** —— 会出现
「卡片说在跑、任务板说没动」的矛盾。已在 `onLiveChange` 的重画里补上 `wsTaskBoard(state)`。

#### 验证

- 新增闸门 `tools/live-activity-e2e.cjs`：跑 `wsActivityFromEntries` / `wsLiveFingerprintOf` 的**真实源码**，
  喂官方形状的 entries，验「思考 → 生成 → 调工具」三阶段 + 起点不漂 + 指纹不被时间戳污染。**11/11**。
- **真浏览器端到端**（不是静态断言）：把 `lib/client.js` 原样装进一个 harness 页，headless Chrome 打开，
  在 `canvasFeeds` 里放一个实时槽（模拟官方推来 `text-delta`），等 2.2 秒看角标是否变。
  实测结果：
- selftest 新增一条：钉住通道存在、订阅在渲染**之前**、关闭释放、三种 delta 都认、
  指纹落在**函数体内**（不是全文搜）、tip 中英各一份。
```
角标检查: {"before":"思考中 | 思考中 | 思考中","after":"思考中 | 回复中 | 思考中","changed":true}
页面上的角标文本: 思考中 | 回复中 | 思考中
异常数: 0
```

也就是说：**持久值是「思考中」，实时槽推来 text-delta 后角标变成「回复中」** ——
覆盖层真的在生效，而且走的是产品自己的 `onLiveChange` 重画路径（不是 harness 另画一套）。
截图证据：`.probe-tmp/shots/ws-02-live.png`（builder-a 的角标是绿色「回复中」，
另两张仍是蓝色「思考中」—— 颜色与文字都跟着状态走）。

- 变异 **8/8 全部被杀死**（不建订阅 / 不释放 / 不认 reasoning-delta / 指纹不含实时 /
  指纹塞时间戳 / 同状态刷新起点 / 不退回画布值 / 缺 tip 文案）。
- 过程中 client-smoke-test 抓到一次**我自己的真 bug**：重画块初次错放在模块级
  （那里没有 `state`），factory 一执行就 `ReferenceError`、整页白屏 —— 已移到 `openWorkspace` 内部。

#### 代价（如实）

N 个成员 = N 份 eventSource 订阅，每个 token 都会回调一次。
回调里**只累加计数、不碰 DOM**，重画统一节流到 200ms 且只在**状态种类真的变了**时才发生。
所以稳态成本是「N 次空调用 / token」，不是「N 次 DOM 操作 / token」。
真实 N=12 团队下的 CPU 占用我**没有量过**，这是 §7 的待验项之一。
---

## 3. 聊天框：实时性对了，内容有缺口

### 3.1 实时这条是对的，得说清楚为什么

抽屉打开时 `bridgeRetain(node.id)` 拿到官方**同一个** `eventSource`，
订阅后每个 token 都 publish（`:8206`），用 rAF 合并到一帧重画（`:8212-8221`）。
这条路径是真的实时 —— 和官方聊天框同帧。这部分没有问题，不需要改。

### 3.2 缺口一：团队消息行实测 0 条

`extractConversation` 把团队消息归到 `kind: 'team'`（`lib/graph.js:2416-2418`），
来源是 `data.source.kind === 'team-message'` 的 `user/message`，以及 `team/message/queued` 去重。

但我用真实数据跑了 10 个最新会话的**全量** `extractConversation`（`limit=100000`）：

```
extractConversation 产出行数: 7744
  assistant 行: 3174
  user 行: 86
  team 行: 0        ← 团队消息一条都没抽出来
  tool 行: 4393
  被 LINE_MAX 截断的行: 619
```

命令：`node .probe-tmp/convo-loss.cjs`

**已查清：不是判据坏了，是那批样本里真的没有团队消息。**

同一台机器、同一时刻，**两个口径必须分开读**（这里是本文最容易读错的一处，单独列出来）：

| 口径 | `source.kind === 'team-message'` | `team/message` 类事件 | 结论 |
|---|---|---|---|
| **全库 288 个会话**（`--sessions 288`） | **320** | **619** | 团队消息确实存在，判据能对上真实形状 |
| **mtime 最新 12 个会话**（默认样本） | **0** | **0** | 这批会话里就是没有团队消息 ⇒ 抽 0 条是对的 |

也就是说：§3.2 那个「team 行 0 条」**不是抽取逻辑的缺陷**，是样本恰好没覆盖到有团队消息的会话。
两个数都对，错的是「拿一个口径去解释另一个口径」—— 这正是我一开始差点写错的地方。

`team-message` 的真实形状（原样打出）：

```
source 键 = kind, teamId, messageId, senderId, senderName
正文 = "Team message team-message-999260eb-… from builder-alpha: 【report_result】builder-alpha · completed …"
```

这正好命中 `CONVO_SOURCE_KINDS` 里的 `team-message`（`lib/graph.js:2087`），
且带 `messageId` 可以走 `:2405-2409` 的去重。**判据是对的。**

命令：`node tools/workspace-audit.cjs --section kinds --sessions 288`（全库）
或 `node tools/workspace-audit.cjs --section kinds`（默认 12 个最新会话）

### 3.3 缺口二：大量注入类 user 事件被挡掉（这是对的），但 `agent-message` 被误伤

`CONVO_SOURCE_KINDS`（`lib/graph.js:2087`）只有四个：`user` / `team-message` / `subagent-settled` / `team-task`。
实测被挡掉的 kind 分布（**mtime 最新 12 个会话**，2026-12-07T07:48Z）：

| kind | 条数 | 该不该出现在对话里 |
|---|---|---|
| `ptc-mode` | 195 | 否（框架注入） |
| `time-context` | 162 | 否（时间戳注入） |
| **`agent-message`** | **67** | **该 —— 它就是队员交给 Lead 的汇报正文** |
| `spine-checkpoint` | 38 | 否（检查点） |
| `tool-jobs` | 38 | 否（后台任务提示） |
| `goal` | 33 | 否（目标注入） |
| `runtime-context` | 26 | 否 |
| `skill-catalog` | 18 | 否 |
| `model-selection` | 16 | 否 |
| `agent-instructions` | 14 | 否 |
| `tool-goal` | 14 | 否 |
| `compact-checkpoint` / `skill-invocation` / `repeat-tool-reminder` | 4 / 2 / 1 | 否 |

对照：同一批 12 个会话里，`[进对话]` 的只有 `user` 104 条、`subagent-settled` 56 条。

**`agent-message` 是这里真正的缺口**（全库 **417** 条，这 12 个会话里 **67** 条）。
它被 `CONVO_SOURCE_KINDS` 挡在门外，但看真实正文：

```
source 键 = kind, form, senderSessionId
正文 = "Team message from scout-conv: 【report_result】scout-conv · completed · 任务 task-1
        摘要：完成目标一（4 小节）与目标二，报告写在 …"
```

**这就是队员交给 Lead 的汇报正文** —— 正是用户最想在聊天框里看到的东西，现在**一条都不显示**。
它和 `team-message` 的区别只在 source 形状（这个带 `senderSessionId`、没有 `messageId`），
所以 `:2405-2409` 的去重对它不生效 —— 加进白名单时**必须**同时给一条去重判据，
否则同一条汇报会在 `team/message/queued` 与 `user/message` 各出现一次。

这是 §6 里唯一一条「照现在的代码，用户明确想看的东西 100% 看不到」的问题，我把它提为 **P1-0**。

### 3.4 缺口三：7.0% 的行被截断在 2000 码元

`LINE_MAX = 2000`（`lib/graph.js:1914`），`clipLine` 在 `:2834-2835`。
被截的行带 `truncated: true` + `hasDetail`，前端画一个「展开全文」的披露行（`lib/client.js:7913` 的 `row.hasDetail === true` 分支），
点开走 `team-detail`（取数在 `wsCopyTextFor`）。**这条设计是对的**（每 1.2s 轮询不能带全文）。

但要注意：**619 / 8,857 = 7.0% 的行**在聊天框里是断尾的，用户不点开就看不到后半段。

### 3.5 缺口四：工具结果正文一个字节都不在对话行里

`tool/call` 成行时只带标签 + 目标摘要（`lib/graph.js:2484`：`text: toolRowLabel(name), detail: clipLine(toolRowTarget(name, args))`），
`tool/result` 的正文**不进行**，只标 `hasDetail`。

这是成本上的正确取舍（否则每 1.2s 轮询要把几十次调用的输出全传一遍），
但用户体验上等于：**聊天框里看不到任何工具的产出**，除非逐条点开。
官方聊天框是同一个进程内的 React 组件，拿的是内存里的 block —— 它没有这个限制。

---

## 4. 接口层审计（逐个 op 看，不猜）

### 4.1 op 清单与调用面对齐

`lib/index.js` 暴露 11 个 op（`:444` 起逐条）：
`get` / `list-models` / `set` / `reset` / `team-graph` / `team-conversation` / `team-detail` /
`team-questions` / `team-send` / `team-image` / `team-answer`（+ `team-send-images`，`:651`）。

前端实际调用 12 个，**没有调用不存在的 op**（`team-send-images` 在路由里有，`:651`）。
也没有「路由有但前端从不调」的死 op。**这一层是干净的。**

命令：`node .probe-tmp/unused-data.cjs`

### 4.2 授权：三个读正文的 op 共用同一张白名单

`teamConversation`（`lib/runtime.js:3613`）、`teamDetail`（`:3673`）、`teamImage`（`:3715` 起）都走
`teamAllowedSessions(ctx, found)`，白名单只含**本团队**的 Lead 与成员会话。
三个 op 共用一份而不是各写一份 —— 这个设计是对的（各写一份迟早一处放开一处没放开）。

`teamDetail` 的缺省分支也如实报错（`lib/runtime.js:3684-3686`：会话事件读不到时给 `{ok:false, error}`），
不会静默返回空。

### 4.3 语义缺口：`team-questions` / `team-detail` 的 60 秒陈旧窗口

这两条路径都走 `readOwnEvents`（`lib/runtime.js:3937`）：

- 会话**有**活体 agent → 逐 seq 读 `session.eventAt`（`:3941-3944`），是最新的；
- 会话**没有**活体 agent → `readSessionEvents` → `readColdLog`（`lib/graph.js:1307`），**带 60 秒 TTL**（`:1274`）。

`readColdLog` 命中时直接返回旧快照（`lib/graph.js:1309-1315`）。而作废它只有一个入口
`dropColdLog`（`:1375`），只被 `statsForSession` 的两条**降级分支**调用（重读/重试）。

**后果（如实说边界）**：

- 会话**活着**时读不到旧数据（走活体分支，根本不碰缓存）；
- 会话**刚死/agent 被回收、而日志还在被写**（另一个 DSH 窗口、或残余进程 flush）时，
  `team-detail` / `team-questions` **最坏可以返回 60 秒前的数据**，而且用户看不到任何提示。

这个窗口是**有意的成本取舍**（`lib/graph.js:1240-1273` 记了理由：整份解压一秒钟级），
但它没有被标出来 —— 用户看到的是一份「看起来和官方一致」的对话，实际可能落后一分钟。

> 我没有把它判成 bug，因为「死会话日志不再追加」是主要场景，缓存完全正确。
> 它是一个**需要如实标注的降级**，写进 §6 的 P1-2。

### 4.4 `team-graph` 的载荷：一份回包实测 30KB 量级

`collectGraph` 返回 `{graph, notes, historyRecovered, toolLabels, toolLabelsHash}`（`lib/runtime.js:1890-1894`），
`lib/index.js:574-578` 原样下发。`toolLabels` 已经做了内容指纹按需省略（`:1888-1893`），
实测整张双语表 7,286 字节 vs graph 本体 30,656 字节 —— 省掉约 19%。这一层已经优化过。

### 4.5 宿主算了但前端没读的字段

逐个比对 `nodeOf` 的 24 个字段与前端引用：

| 字段 | 宿主生成 | 前端消费 | 结论 |
|---|---|---|---|
| `firstTime` | `lib/graph.js` nodeOf | **没有** | 现成可用的料，可以画「首次活动时刻」 |
| `generatingMs` | 同上 | **没有**（`wsTpsTip` 只用 `runtimeMs` 与 `toolBusyMs`） | 现成可用的料，可以在悬停里把 tps 的分母写全 |

其余 22 个字段前端都在用。这两条是 §5「还能展示什么」的**零成本**素材（数据已经在回包里了）。

---

## 5. 发散：工作区还能展示什么（按「数据是否已经在手」分档）

### 5.1 零成本档：数据已经在 `team-graph` 回包里，只是没画

| 想法 | 数据来源（已在手） | 展示位置 | 为什么有用 |
|---|---|---|---|
| 每张卡片「生成时长」占比条 | `generatingMs` vs `runtimeMs`（nodeOf） | 卡片底栏，替代现在只写一个 tps 数字 | 用户能一眼看出「这人在跑但没在生成」（卡在工具上） |
| 「首次活动时刻」 | `firstTime` | 卡片悬停 / 抽屉指标格加一格 | 判断「这个队员是不是刚被叫醒」 |
| 全队「生成 vs 工具」总账 | `totals` 里补 `generatingMs` 汇总 | 底栏 | 现在底栏只有平均 tps，看不出整队的时间花在哪 |
| 任务板按人分组 | `graph.tasks` 的 `ownerName` | 任务板分组（现在是按状态） | 「这个队员手上压了几条」目前要逐条看 @名字 |
| 承接关系的**文件清单** | `edges[].files`（handoff 边已带前 3 个） | 悬停连线 | 现在只有线，看不出「传了什么」 |
| 两账缺口直接落到任务卡 | `graph.taskRecon.gaps` | 任务板上给对应卡片打琥珀标记 | 现在只有悬停浮窗里能看到缺口 |
| 写域冲突提示 | `task.writeScopeWarnings` | 任务卡 | 官方已经算好了（`task-view.ts:46-56`），前端没画 |
| 队员的 `wrote` / `read` 文件数 | `stats.wrote` / `stats.read`（nodeOf 没带，但 fold 里在） | 卡片底栏 | **需要服务端加两个计数字段**，属于「半零成本」 |
| 角标的「基准时刻」 | `activitySince`（已在 node 上，前端只在悬停里用） | 角标旁写 `· 6s 前` | 让用户自己判断这条状态有多旧（P0-1 的**零成本缓解**） |
| 任务板上「谁认领了但还没动」 | `tasks[].status === 'in_progress'` 且该 owner 的 `activity` 为空 | 任务卡加灰点 | 一眼看出「派了但人还没开始」 |
| 报告未投递标记 | `recon.evidence[].last.delivered === false` | 任务卡的报告行 | 这个字段前端已经读了（`wsReconUndelivered`），任务板没复用 |

### 5.2 低成本档：宿主已经在算，只差一个字段或一条 op

| 想法 | 缺什么 | 代价 |
|---|---|---|
| 角标显示「本步已生成 N 字」 | 需要把 transient live-chunk 的字数折进 `team-graph` | 要新开一条「读 transient」的路径（画布现在没有 eventSource 订阅，见 §1） |
| 每张卡片一条 sparkline（最近 N 步的输出 token） | `foldEvents` 里加一个环形缓冲 | 服务端十几行 + 回包多几百字节 |
| 任务板的「谁在等谁」依赖图 | 已有 `blockedBy`，只差前端画 | 纯前端（可以复用 `wsRelatedTaskIds`） |
| 抽屉里显示「这一步的输入 token 明细」 | `usageLast.buckets` 已在 stats 里，没进 nodeOf | 服务端加只读字段 |
| 全队时间线（谁在什么时候活跃） | `firstTime` / `lastTime` 已有 | 纯前端画柱状 |

### 5.2b 聊天框（点卡片后右侧抽屉）还能加什么

用户特别点名这一块。逐条说清「数据在哪、要不要改接口」：

| 想法 | 数据在哪 | 要不要改接口 |
|---|---|---|
| 在聊天框里直接看到队员汇报全文 | `agent-message`（全库 417 条），**现在被白名单挡掉** | **要**：加进 `CONVO_SOURCE_KINDS` + 一条去重键（见 P1-0） |
| 工具结果正文内联（不点开） | `team-detail` 已有全文 | 不用：只改前端渲染（但每轮轮询载荷会变大，要衡量） |
| 这一步的 token 明细（in/out/cache） | `usageLast.buckets`（stats 里有，nodeOf 没带） | 要：服务端补字段 |
| 「本步耗时 / 工具占用」小条 | `toolIntervals`（stats 里有） | 要：服务端补字段 |
| 提问卡的历史已回答记录 | `extractQuestions` 只取未决的 20 条 | 要：加一个「已答」查询 |
| 队员之间的消息（谁 → 谁） | `team/message` 的 `senderName` / `targetId` | 不用：`extractConversation` 已有 `kind:'team'` 分支，只是样本里没数据 |
| 抽屉里按「只看向上汇报」过滤 | 无 | 要：前端过滤（`kind==='team'`) |

### 5.3 需要新能力档（说清代价，不假装便宜）

| 想法 | 为什么贵 |
|---|---|
| **角标真·实时** | 要让画布也订阅每个会话的 `eventSource`。现在只有抽屉 retain 一个会话（`lib/client.js:8193`），画布一条都不 retain。**技术上可行**：官方 `retain` 是**按 id 计数**的引用计数（`dsh-api-session-controller/lib/client.js` 内 `retainScope` → `record.retention.retainedBy[source] += 1`，`count === 0` 才 `retireScope`），所以「一次 retain 全队 N 个」在机制上成立，不是 hack。代价在**别处**：① N 份 `eventSource` 同时 publish，每帧回调数 × N；② 泄漏面变大 —— 漏放一个就是永久多占一格（`lib/client.js:9005-9015` 记着这笔账），而现在只漏得起一个。**这是本轮唯一真正的架构级改动。** |
| 聊天框里直接看工具产出 | 要么把输出进行（每 1.2s 轮询载荷放大几十倍，`lib/graph.js:1916-1925` 记着这笔账），要么改成 SSE/WebSocket 推送（新增一条传输通道）。 |
| 跨会话的「全队对话流」 | 需要同时 retain 全队会话，同第一条。 |

---

## 6. 问题清单（按严重度分级，每条带依据）

### P0：会误导用户判断的事实错误

**P0-1（已修）角标在 62% 的步里滞后超过 5 秒**

- 依据：`lib/graph.js:345`（唯一写入口）+ 九个持久事件写点（§2.1 表）+ 实测 p50 ≈ 6.0s / p90 ≈ 16.7s。
- 用户感知：卡片写着「思考中」，而模型早在说话。
- 修法方向见 §5.3；不改的话，至少要把文案改成「最近一次记录到的动作」而不是「此刻在做的事」。

**P0-2（已修）`replying` 状态出现率只有 `tool` 的 2.1%**

> 这两条的修法都在 §2.6：接上官方 eventSource 后，`replying` 不再依赖
> 「`assistant/message` 最后一块是 text」那个罕见条件 ——
> transient 的 `text-delta` 一出现就是 `replying`，与模型真实在说话同步。

- 依据：`lib/graph.js:398-401` 只在 `assistant/message` 最后一块是 text 时写；实测 114 vs 5,314。
- 用户感知：永远看不到「正在回复」，看到的几乎全是「思考中」和「调用工具」。

### P1：降级没有如实标注 / 内容缺失

**P1-0 队员交给 Lead 的汇报（`agent-message`，全库 417 条）在聊天框里一条都不显示**

- 依据：`CONVO_SOURCE_KINDS`（`lib/graph.js:2087`）只有四个 kind，没有 `agent-message`；
  实测全库 `agent-message` = **417** 条，正文就是 `"Team message from <队员>: 【report_result】…"`。
- 严重度高于其余 P1：这是**用户明确想看的东西 100% 看不到**，不是降级、不是截断。
- 注意（改之前必须看）：它**没有 `messageId`**（只有 `senderSessionId`），
  所以 `lib/graph.js:2405-2409` 的去重对它不生效 —— 直接加进白名单会让同一条汇报
  在 `team/message/queued` 与 `user/message` 里各出现一次。要加就得同时给去重键。

**P1-1 聊天框里 7.0% 的行是断尾的**

- 依据：`LINE_MAX = 2000`（`lib/graph.js:1914`），实测 619 / 8,857（≈ 7.0%，2026-12-07T07:48Z）。
- 已有「展开全文」补救（`lib/client.js:7913` 的 `row.hasDetail === true` 分支），但**行本身没有任何视觉标记说它被截过**（只有点开才知道）。

**P1-2 `team-detail` / `team-questions` 在无活体会话上最坏读 60 秒前的数据**

- 依据：`COLD_LOG_TTL_MS = 60000`（`lib/graph.js:1274`）+ 命中即返回（`:1309`）+ `dropColdLog` 只被降级分支调用（`lib/runtime.js` → `lib/graph.js:1375`）。
- 缺口：没有任何字段告诉前端「这份数据是 N 秒前的快照」。

**P1-3 工具结果正文完全不在聊天框里**

- 依据：`lib/graph.js:2484` 只写标签 + 目标摘要。
- 这是有意的成本取舍，但用户不知道「要点开才看得到」。

### P2：可改进但当前不出错

**P2-1 `firstTime` / `generatingMs` 宿主算了、前端没读**

- 依据：§4.5 的字段比对。

**P2-2 （已被 P1-0 取代）** `agent-message` 曾被认为是「待验」，现已查清：全库 417 条、正文就是队员汇报、
且没有 `messageId` 去重键。见 §3.3 与 P1-0。

**P2-3 角标进指纹是「约定」而非「结构保证」**

- 依据：`wsFingerprint`（`lib/client.js:7503`）手工列了 `n.activity` 等字段；将来加第六种状态时，
  如果忘了一起加进指纹，角标变化不会触发重画，而且**没有任何闸门会红**。

---

## 7. 待验项（我没有下结论的）

下面四条是我**还没量过**的。前两条原本也在这个清单里，本轮已经查清并移出去了（见 §3.2 / §3.3）。

1. **画布 retain 全队的真实开销**：机制本身**已经查清**（官方 `retain` 按 id 计数，`count === 0` 才 retire，
   所以 retain 全队是成立的，见 §5.3）。**没量的部分**是运行时成本：N 份 `eventSource` 每帧 publish
   的回调总开销、以及 N 个 scope 常驻的内存。这两个数只能在真机团队上量，不能在文档里估。
2. **60 秒陈旧窗口在真实场景里会不会出现**：我证明了代码路径存在（§4.3），但没抓到
   「日志被另一个进程追加、同时本进程读到旧快照」的现场。
3. **拉活一个已停队员的时延**：`team-send` 对 `origin==='subagent'` 的队员要重建 agent
   （`lib/runtime.js:3975-3981` 记着这条分流），冷启动可能几十秒。我没量过实际分布。
4. **`ptc-mode` / `time-context` 这类注入占 5,969 / 3,676 条**：它们不进对话是对的，
   但**每轮请求都重付一遍**（缓存前缀的一部分）。这对缓存命中率的实际影响我没量。


---

## 8. 建议的动手顺序（按「每小时收益」排，不是按严重度）

这不是待办清单，是**排序建议** —— 每条都标了改动面与验证方式，你可以按顺序点菜。

### 第 1 档：一小时量级，改完用户立刻有感觉

| # | 改什么 | 改哪 | 验证 |
|---|---|---|---|
| ~~1~~ | ~~角标加「N 秒前」~~ | **已被更强的做法取代**：角标现在直连官方 eventSource（§2.6），不再滞后，所以不需要「N 秒前」这种补丁 | —— |
| 2 | **`agent-message` 进对话白名单** | `lib/graph.js:2087` 的 `CONVO_SOURCE_KINDS` + `:2405-2409` 补一条按 `senderSessionId` 的去重 | 拿有汇报的会话重跑 `extractConversation`，`team` 行数应该 > 0 |
| 3 | **任务板复用两账缺口标记** | `lib/client.js` 的 `wsTaskBoard`，用已经在读的 `graph.taskRecon.gaps` | 造一条 noEvidence 任务，任务卡应出现琥珀标记 |

### 第 2 档：半天量级，属于「把已经在手的数据画出来」

| # | 改什么 | 改哪 | 验证 |
|---|---|---|---|
| 4 | 卡片加「生成 vs 工具」占比条 | 前端用 `generatingMs` / `runtimeMs`（**已经在回包里**） | 角标旁边多一条细条 |
| 5 | 任务板按人分组（可切换） | 纯前端，`ownerName` 已在手 | 切换后同一个人名下几条聚在一起 |
| 6 | 承接连线悬停显示文件清单 | 前端，`edges[].files` 已在手（前 3 个） | 悬停线出「传了 a.ts、b.ts」 |
| 7 | 抽屉指标格加「这一步 token 明细」 | 服务端补 `usageLast.buckets` 进 node | 抽屉多一行 in/out/cache |

### 第 3 档：要动架构，先量再动

| # | 改什么 | 前置条件 |
|---|---|---|
| 8 | **角标真·实时（画布 retain 全队）** | 先量 §7-1 那两个数（N 份 publish 的回调开销、N 个 scope 内存）。量完再决定：全 retain，还是只 retain「最近活跃的 K 个」 |
| 9 | 聊天框内联工具输出 | 先量每轮载荷会涨多少；或者改成推送（SSE/WebSocket），但那要新增传输通道 |

### 第 0 档（不做也要做的事）

- **P1-2 那个 60 秒窗口**：如果短期不改，至少让 `team-detail` / `team-questions` 的回包带一个
  `snapshotAgeMs`，前端在抽屉上标一句「数据可能落后 N 秒」。**标明比修好更便宜，而且不会撒谎。**

> 以上每一条都不需要我在这里做完 —— 它们是**可执行的下一步**，不是愿望。
> 第 1 档三条加起来改动面很小（都是单文件、单函数），但它们直接消掉「用户以为界面在骗他」的观感。

---

## 9. 这份文档的证据怎么复跑

全部只读，一条命令：

```bash
node tools/workspace-audit.cjs                    # 四节全跑（默认 12 个最新会话）
node tools/workspace-audit.cjs --section activity # 只看角标新鲜度
node tools/workspace-audit.cjs --section kinds    # 只看事件/kind 普查
node tools/workspace-audit.cjs --section convo    # 只看聊天框缺口
node tools/workspace-audit.cjs --section fields   # 只看字段覆盖
node tools/workspace-audit.cjs --sessions 288     # 全库（慢，但能查到 team-message）
```

文档里的**行号**有闸门核（31 条全部命中）：`node .probe-tmp/verify-doc.cjs`。
（那个脚本在 `.probe-tmp/`，是临时件；行号核对逻辑本身在 `tools/selftest.cjs` 有一条常驻闸门盯着全仓的行号指针。）

---

## 10. 一句话总结

工作区的**数据链是对的**（活体增量折叠 + 持久兜底 + 官方 eventSource 推送），
**接口层没有越权**，`op` 对齐。
**画布侧**的问题是同一个根：**画布没有实时源，它只能事后读持久日志，而持久日志是整步结算才写的**。
角标滞后（P0-1）与 `replying` 罕见（P0-2）都是这一个根长出来的。

**聊天框侧**是另一个根，与实时性无关：**内容白名单漏了一类事件**（`agent-message`，P1-0）。
它不滞后、不截断，是「压根没进这条流水线」。

两个根要分开修：前者要开 transient 通道（贵），后者只改一个 Set 加一条去重（便宜）。

要根治，就得给画布开一条 transient 通道（§5.3）；在那之前，至少要让界面**如实说明**
「这个状态是最近一次记录的，不是此刻」。
