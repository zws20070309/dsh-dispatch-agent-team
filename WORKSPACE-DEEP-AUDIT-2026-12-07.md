# 工作区深挖：能展示什么、哪里不同步、接口层有什么问题

> 取证日期：2026-12-07。**第二版**（同日第二次修订）：第一版只做了取证与文档，
> 这一版把其中「用户明确想看却看不到」的问题**全部改掉了**，并且在改的过程中
> 又抓到 4 个新问题（其中一个是本轮自己引入的）。
>
> 本文每一条结论都能在代码里指到行，或在本机真实会话日志里量到数。
> 凡是「我推的」都标明推测；凡是「我量的」都给出样本量、采集时刻与复现命令。
>
> **关于本文里的数字**：它们是**某个采集时刻的快照**，而 DSH 会话日志是 append-only 的 ——
> 你读到这份文档时，同一批会话又写了新事件，重跑会得到略有差异的数。所以本文的判据是
> **数量级与比例**，不是小数点后的精确值；每个数字后面都写了采集时刻和命令，你可以自己复跑对账。
>
> 采集时刻：**2026-12-07T09:40Z ~ 10:05Z**（UTC，对应本地 17:40 ~ 18:05）。

---

## 0. 先说结论

### 0.1 第一版的三句话（仍然成立）

1. **角标曾经是结构上做不到实时的**（数据源里没有中间状态），**已修**（第一版就修了）。
   实测 'step/start' → 'assistant/message' 的 p50 ≈ 6.0s、p90 ≈ 16.7s、max = 322s
   （5,258 步，12 个会话，2026-12-07T07:48Z）。旧实现的一张卡片会在「思考中」上停 6 秒到 5 分钟。
   修法：画布和聊天框吃**同一份**官方 'eventSource'，把 transient 的 'assistant/live-chunk'
   折成活动状态 —— 见 §2。
2. **聊天框的实时性靠官方 eventSource（这一半是对的），但内容有实质缺口** ——
   缺口本轮已修，见 §3。
3. **接口层没有越权口子，但有一处语义缺口**（60 秒冷日志 TTL 无标注）—— 本轮已修，见 §4。

### 0.2 这一版新增的四条

4. **队员交给 Lead 的汇报在聊天框里一条都看不到**（全库 417 条）—— **已修**。
   根因是白名单漏了一类事件；改之前先量清了「加了会不会显示两次」（答案：不会，0 条重叠）。
5. **任务板上「验收文件」那一行从来是空的** —— **已修**。
   根因不是 UI：官方任务视图**根本没有** 'acceptanceFiles' 这个键，只有本插件自己的账本里有，
   而回包里没把它并进去。这条是「注释说得清清楚楚、代码也没报错、但功能其实一直没生效」的典型。
6. **指纹只覆盖了 30 个节点字段里的 7 个** —— **已修**（改成全字段）。
   后果是宿主那边 23 个字段中的任何一个变了而指纹没变，卡片就停在上一个值（详见 §6.1）。
7. **卡片高度常量第二次被内容撑破** —— **已修**。
   本轮加「生成 vs 工具」占比条后，队员卡实测 183px 而名义常量是 168，
   相邻两张卡的**净空隙只剩 1px**（真浏览器实测 aBottom=291 / bTop=292）。
   同一个坑 2026-11-10 踩过一次（名义 142 / 实际 163 → 重叠 5px）。详见 §7。

### 0.3 一句话

工作区的**数据链是对的**（活体增量折叠 + 持久兜底 + 官方 eventSource 推送），
**接口层没有越权**。剩下的问题分三类：
**① 数据早就有、只是没画**（本轮全部画了）；**② 宿主算了但回包里没有**（本轮补了）；
**③ 需要新能力才能做**（聊天框内联工具输出 —— 仍然待做，见 §8）。

---

## 1. 实时性：三套时钟

| 层 | 数据源 | 刷新方式 | 实测间隔 |
|---|---|---|---|
| 画布节点（token/时长/TODO/tps/占比条） | 持久事件 + 活体 'session.eventAt' | 'team-graph' 轮询 | 1.2s（变化中）/ 5s（稳定） |
| 卡片角标 + 抽屉头部角标 | **官方 eventSource（含 transient）** | 订阅推送 + 轮询兜底 | 每帧（推送）/ 200ms 节流重画 |
| 抽屉对话 | 官方 eventSource + 'team-conversation' 兜底 | 订阅推送 + 轮询 | 每帧 / 1.2s→10s |

代码位置：

- 画布轮询：'lib/client.js' 的 'openWorkspace' 内 'FAST_MS = 1200' / 'SLOW_MS = 5000'。
- 抽屉轮询：'DRAWER_FAST_MS = 1200' / 'DRAWER_SLOW_MS = 3000' / 'DRAWER_LIVE_MS = 10000'。
- 角标实时：'wsSyncCanvasFeeds'（画布全队订阅）+ 'wsActivityFromEntries'（折叠判据）。

**这一版的变化**：抽屉**头部**也挂上了同一颗角标（第一版只有卡片有）——
用户点开一个人正是为了盯他，点进来那一格反而没了，这不合理。
两处读的是**同一个** 'wsActivityOf'（同一个实时槽），所以永远同帧同字。

---

## 2. 卡片右上角角标：为什么不实时（第一版的硬发现）+ 已修

### 2.1 数据是怎么来的

'lib/graph.js' 的 'touchActivity' 是唯一的写入口，允许的五个值在 'ACTIVITY_KINDS'。
九个写调用点**全部是持久事件**：

| 事件 | 写入 |
|---|---|
| 'turn/start' / 'step/start' | thinking |
| 'assistant/message'（最后一块是 reasoning） | thinking |
| 'assistant/message'（最后一块是 text） | replying |
| 'tool/call' | tool（并记工具名） |
| 'tool/result'（还有未回调用） | tool |
| 'tool/result'（全部回来） | thinking |
| 'llm/retry' | retry（并记错误码） |
| 'compaction/start' | compaction |

### 2.2 transient 事件根本不在这条链上

官方把流式 token 折成 'assistant/live-chunk' 的 **transient** 行，只存在于 'eventSource' 窗口里。
扫 12 个最新会话的**整份持久日志**，事件类型直方图里**没有任何** live/chunk/stream 类事件。

> ⚠️ 判据必须精确到「活体流」这个词，不能裸搜 live/chunk/stream：
> 'deliverables/presented' 里含 "deLIVErables"，裸正则会把一个**持久**事件
> 当成「transient 落盘了」的证据 —— 第一版就这么假阳性过。
> 正确判据：'/live-chunk|live-delta|^assistant\/live|chunk\/|transient/i' 且 '!/deliverab/i'。

### 2.3 量化：角标多久才更新一次

'assistant/message' 是**整步结算**时写的一条。于是 'step/start' 写下 thinking 之后，
一直要到 'assistant/message' 落盘才会变成 replying 或 tool。

实测（12 个最新会话，5,258 步，2026-12-07T07:48Z）：

| 分位 | 间隔 |
|---|---|
| p50 | **≈ 5,984 ms** |
| p90 | **≈ 16,733 ms** |
| p99 | **≈ 46,592 ms** |
| max | **322,160 ms** |
| > 5 秒的步数占比 | **62.0%**（3,258 / 5,258） |

命令：'node tools/workspace-audit.cjs --section activity'

### 2.4 'replying' 几乎看不见

'replying' 只在 'assistant/message' 的最后一块是 'text' 时写，随即被下一条事件覆盖。
实测：会写 'replying' 的条数 **114**，对比 'tool/call' 5,314 / 'step/start' 5,236 ——
出现频率只有 tool 的 **2.1%**。

### 2.5 【已修】把角标接到官方 eventSource 上

#### 为什么只能在浏览器半做

- **宿主侧拿不到**：'dsh-session' 的 Session 里 'eventSource' / 'transient' / 'live-chunk' 各出现 **0 次**；
- **浏览器侧拿得到**：官方 'sessions.retain(id)' 的 binding 上就有。

#### 改了什么（全部在 'lib/client.js'）

| 件 | 作用 |
|---|---|
| 'canvasFeeds'（Map） | 成员名 → 该会话的 eventSource 订阅槽 |
| 'wsSyncCanvasFeeds(state)' | 每帧按名单增删订阅（**幂等**），在渲染**之前**调 |
| 'wsReleaseCanvasFeeds()' | 'closeWorkspace' 时**全部**释放 |
| 'wsActivityFromEntries(entries)' | 把 transient chunk 折成 '{kind, since, tool}' |
| 'wsLiveActivity(name)' | 对外取「此刻在干什么」 |
| 'wsLiveFingerprintOf(name)' | 进指纹的那一小段（**不含**时间戳） |
| 'state.onLiveChange' | 状态种类变了 → 200ms 节流后就地重画角标 + 抽屉头部角标 + 任务板 |
| 'wsSyncDrawerAct(host, node)' | 抽屉头部那颗角标的就地刷新（**本版新增**） |

#### 折叠判据与官方逐字对齐

官方 'ClientAssistantStream.acceptFrame' 产出的 transient 行形状（asar 实读）：

    { type: 'transient', event: { type: 'assistant/live-chunk', seq, time,
                                 data: { attemptId, turn, step, chunk: frame.chunk } } }

'chunk' 的三种 delta 由 'expandAssistantStream' 产出（同文件，逐字核对）：
'text-delta' / 'reasoning-delta' / 'tool-call-delta'（后者带 'name' 与 'argumentsDelta'）。

折叠规则（**最后到的那个 delta 决定状态**，与官方 BlockAssembler 同口径）：
'reasoning-delta' → thinking；'text-delta' → replying；'tool-call-delta' → tool + 工具名；
其它（block-end / usage / finish）→ 不改变状态。

#### 四条不变式（都有变异钉住）

1. **同一状态连续到达不刷新起点** —— 否则「已持续 N 秒」永远显示 0s。
2. **指纹只含种类与工具名，不含时间戳** —— 含了会让「数据变了」恒真，自适应轮询永远停在 1.2s 快档。
3. **实时为空时必须退回画布那份值** —— 历史快照 / 团队已结束没有活体 eventSource，不退回的话历史画布一张角标都看不到。
4. **关闭工作区必须全部释放** —— retain 是引用计数（'retainScope' → 'retainedBy[source] += 1'，'count === 0' 才 retire），漏放 N 个就是 N 格永久泄漏。

#### 验证

- 'tools/live-activity-e2e.cjs'：跑真实源码，喂官方形状的 entries。**11/11**。
- **真浏览器端到端**：把 'lib/client.js' 原样装进 harness 页，headless Chrome 打开，
  往 'canvasFeeds' 放一个实时槽，等 2.2 秒：
  'before' = 「思考中 | 思考中 | 思考中」，'after' = 「思考中 | 回复中 | 思考中」，异常数 0。
- 变异 **8/8** 全杀。

#### 代价（如实）

N 个成员 = N 份 eventSource 订阅，每个 token 都会回调一次。
回调里**只累加计数、不碰 DOM**，重画统一节流到 200ms 且只在**状态种类真的变了**时才发生。
真实 N=12 团队下的 CPU 占用**我没有量过** —— 这是 §9 的待验项之一。

---

## 3. 聊天框：实时性对了，内容缺口本轮修完

### 3.1 实时这条是对的

抽屉打开时 'bridgeRetain(node.id)' 拿到官方**同一个** 'eventSource'，订阅后每个 token 都 publish，
用 rAF 合并到一帧重画。这条路径是真的实时 —— 和官方聊天框同帧。

### 3.2 【已修】队员汇报（'agent-message'）此前一条都不显示

'CONVO_SOURCE_KINDS' 只有四个：'user' / 'team-message' / 'subagent-settled' / 'team-task'。
实测被挡掉的 kind 分布（mtime 最新 12 个会话，2026-12-07T07:48Z）：

| kind | 条数 | 该不该出现在对话里 |
|---|---|---|
| 'ptc-mode' | 195 | 否（框架注入） |
| 'time-context' | 162 | 否（时间戳注入） |
| **'agent-message'** | **67** | **该 —— 它就是队员交给 Lead 的汇报正文** |
| 'spine-checkpoint' | 38 | 否 |
| 'tool-jobs' | 38 | 否 |
| 'goal' / 'runtime-context' / 'skill-catalog' / 'model-selection' / 'agent-instructions' / 'tool-goal' | 33 / 26 / 18 / 16 / 14 / 14 | 否 |

全库 **417** 条（42 个会话）。真实正文：

    source 键 = kind, form, senderSessionId
    正文 = "Team message from scout-conv: 【report_result】scout-conv · completed · 任务 task-1 …"

#### 改之前必须先量清楚的三件事（都量了）

1. **信封形状可穷尽吗** —— 是。全库 417 条逐字节比对，只有两种：
   'Team message from <名字>:'（**92** 条，冒号后**无**空格）
   'Agent <名字> sent a message: '（**325** 条，冒号后**有**一个空格）
   未匹配 **0** 条。所以剥信封的正则是**可穷尽验证**的，不是猜的。
2. **'form' 有几种** —— 只有 'relay' 一种（417/417）。
3. **加了会不会显示两次** —— 不会，这是关键：
   - 全库 1277 条互不相同的正文里，同一条正文既以 'agent-message' 又以 'team/message/queued'
     或 'source.kind=team-message' 出现的条数是 **0**（**剥离信封后**逐字比对）；
   - 含 'agent-message' 的 42 个会话里，**同时**含 'team/message/queued' 的会话数是 **0**、
     同时含 'source.kind=team-message' 的也是 **0**。

   也就是说这两条流水线在真实数据里**从不重叠**。

#### 改了什么

- 'CONVO_SOURCE_KINDS' 加 'agent-message'；
- 新增 'stripRelayEnvelope(text)'：宿主剥信封、发送者放进**结构化** 'senderName'
  （与 'team/message/queued' 那条「正文保持纯净、sender 走字段」的分工一致 ——
  把 sender 拼进正文会破坏首行 markdown 标题语法）；
- 'detailOf' 的 'msg:' 分支**一起剥**（否则同一行两种开头，用户以为展开坏了）；
- 归到 'team' 类（抽屉里那行 who 标签走 senderName）。

#### 验证（实测数字）

    全库 extractConversation：行数 178306
      team 1036（带 senderName 1036）  tool 94228  assistant 78882
      user 2079  notice 834  image 622  turnend 386  toolgroup 239
    行文本里仍带信封的: 0

1036 = 417（'agent-message'）+ 619（'team/message/queued'），逐条对得上。

### 3.3 团队消息行：两个口径必须分开读

第一版在这里差点写错，单独列出来：

| 口径 | 'source.kind === team-message' | 'team/message' 类事件 | 结论 |
|---|---|---|---|
| **全库 288 个会话** | **320** | **619** | 团队消息确实存在，判据能对上真实形状 |
| **mtime 最新 12 个会话**（默认样本） | **0** | **0** | 这批会话里就是没有团队消息 ⇒ 抽 0 条是对的 |

两个数都对，错的是「拿一个口径去解释另一个口径」。

### 3.4 仍然存在：10.2% 的行被截断在 2000 码元

'LINE_MAX = 2000'，被截的行带 'truncated: true' + 'hasDetail'，前端画一个「展开全文」。
这条设计是对的（每 1.2s 轮询不能带全文）。

实测（全库 288 会话，178,306 行）：被截断 **18,169 行 = 10.2%**。
第一版写的 7.0% 是 12 会话样本的比例 —— 全库口径更高，**判据看比例的话两个都成立，
但全库那个更接近真相**（12 个会话恰好偏短）。

### 3.5 仍然存在：工具结果正文不在对话行里

'tool/call' 成行时只带标签 + 目标摘要，'tool/result' 的正文**不进行**，只标 'hasDetail'。
这是成本上的正确取舍，但用户体验上等于：**聊天框里看不到任何工具的产出**，除非逐条点开。
官方聊天框是同一个进程内的 React 组件，拿的是内存里的 block —— 它没有这个限制。

---

## 4. 接口层审计

### 4.1 op 清单与调用面对齐（干净）

'lib/index.js' 暴露 12 个 op，前端实际调用 12 个，**没有调用不存在的 op**，
也没有「路由有但前端从不调」的死 op。

### 4.2 授权：三个读正文的 op 共用同一张白名单（干净）

'teamConversation' / 'teamDetail' / 'teamImage' 都走 'teamAllowedSessions(ctx, found)'，
白名单只含**本团队**的 Lead 与成员会话。三个 op 共用一份而不是各写一份 —— 这个设计是对的。

### 4.3 【已修】'team-detail' / 'team-questions' 的 60 秒陈旧窗口

两条路径都走 'readOwnEvents'：

- 会话**有**活体 agent → 逐 seq 读 'session.eventAt'，是最新的；
- 会话**没有**活体 agent → 'readSessionEvents' → 'readColdLog'，**带 60 秒 TTL**
  （'COLD_LOG_TTL_MS = 60000'），命中时直接返回旧快照。

而作废它只有一个入口 'dropColdLog'，只被 'statsForSession' 的两条**降级分支**调用。

**后果（如实说边界）**：

- 会话**活着**时读不到旧数据（走活体分支，根本不碰缓存）；
- 会话**刚死 / agent 被回收、而日志还在被写**（另一个 DSH 窗口、或残余进程 flush）时，
  这两个 op **最坏可以返回 60 秒前的数据**，而且用户看不到任何提示。

**这一版的修法**：把「这份数据有多旧」如实带出去，而不是改 TTL（TTL 是有意的成本取舍：
整份解压一秒钟级，见 'lib/graph.js' 里 'COLD_LOG_TTL_MS' 的注释）。

- 'readColdLog' 的快照带 'readAt'（**读盘**时刻，不是这次调用的时刻）；
- 'readSessionEvents' / 'readConversationTail' / 'readOwnEvents' 三个出口都回 'snapshotAgeMs'；
- 活体路径显式给 **0**（字段形状统一，调用方不用判「有没有这个键」）；
- 'teamConversation' / 'teamDetail' / 'teamQuestions' 三个 op 透传。

**这个语义差异是字符串断言永远抓不到的** —— 'snapshotAgeMs' 这个词在文件里出现十几次，
把它改成「恒 0」四道字符串门全绿。所以 'tools/workspace-cards.cjs' 里有五条**行为**断言：
喂一个假 persistence，第二次调用（命中缓存）时年龄必须 **> 100ms**，
活体路径必须 **=== 0**。

### 4.4 'team-graph' 的载荷

'collectGraph' 返回 '{graph, notes, historyRecovered, toolLabels, toolLabelsHash}'，
'lib/index.js' 原样下发。'toolLabels' 已做内容指纹按需省略 ——
实测整张双语表 7,286 字节 vs graph 本体 30,656 字节，省掉约 19%。这一层已经优化过。

### 4.5 【已修】宿主算了但前端没读的字段

逐个比对 'nodeOf' 的字段与前端引用，**这一版把能画的都画了**：

| 字段 | 宿主生成 | 第一版 | 这一版 |
|---|---|---|---|
| 'generatingMs' | 'nodeOf' | 没读 | **卡片「生成 vs 工具」占比条** + 抽屉指标格 |
| 'toolBusyMs' | 同上 | 只在 'wsTpsTip' 用 | 同上（占比条第二段） |
| 'firstTime' | 同上 | 没读 | **抽屉指标格「首次活动」** |
| 'filesWrote' / 'filesRead' | **本轮新增**（'stats.wrote' / 'stats.read' 两个 Set 的 size） | 不存在 | **卡片底栏两枚小圆点 + 抽屉指标格** |
| 'totals.toolBusyMs' / 'totals.generatingMs' | 'totals' | 没读 | **底栏「全队生成」** |

### 4.6 【已修】任务板「验收文件」那一行从来是空的

**这不是 UI 问题，是回包里根本没有那个键。**

两条任务来源都**没有** 'acceptanceFiles'：

- 活体路径 'agentTeams.listTasks()' 返回官方 'projectTaskView'
  （asar 内 'dsh-agent-team/src/index.ts:46-64'，逐字）：
  它带 'ready' 与 'writeScopeWarnings'，**不带** 'acceptanceFiles'
  —— 官方 'createTask' / 'updateTask' 根本不认这个键；
- 历史快照路径 'recoveredTeam.tasks' 来自投影缓存的 'agentTeam.tasks'，
  那是 'buildTeamProjection' 的 'projectTaskView'（同文件 :13229）—— 同样没有。

而这个键只有本插件自己的账本里有（'runtime.acceptanceFilesOf'，
'lib/tools.js' 在 'team_task_create' 时记的）。前端任务板一直在读 'task.acceptanceFiles' ——
**真机上恒为 undefined，那一行从来没显示过**。

修法：'collectGraph' 接一个 'acceptanceOf' 依赖，把账本里的值并进任务行。

---

## 5. 【已修】指纹只覆盖 30 个字段里的 7 个

'wsFingerprint' 是「这轮数据变没变」的判据：指纹相同 ⇒ 'wsApplyGraph' 早返回、不重绘。

第一版手工列了 7 个字段（name / status / model / totalTokens / runtimeMs / todo / cacheHit /
contextRatio / profile + 实时那一小段）。而卡片渲染（'wsNodeCard' / 'wsUpdateCard' /
'wsActivityOf' / 'wsStateOf' / 'wsCardTip'）**实际读到 30 个字段**。

差出来的那 23 个里，有几个一旦变化而指纹没变，卡片就**停在上一个值**：

| 字段 | 什么情况下会变而指纹不变 | 后果 |
|---|---|---|
| 'activity' / 'activityTool' / 'activityCode' | 宿主那边角标换了种类而 token 数没动 | 角标停在旧状态 |
| 'taskTip' | 任务归属变了（claim / complete / 换人）而条目数没变 | 悬停说明停在旧版 |
| 'lastTurnEndReason' / 'lastTurnErrorMessage' / 'lastTurnErrorCode' | 上一轮从 completed 变成 error | 状态点该翻红却没翻 |
| 'hasUsage' / 'cacheReported' / 'usage' | 从「没测量」翻成「测到 0」而 token 仍是 0 | 卡片一直画 '—' |
| 'openTurns' / 'delivered' / 'lastTime' | 'wsStateOf' 的三条判据 | 状态点算错 |
| 'filesWrote' / 'filesRead'（本轮新增） | 任何一次工具调用 | 计数不涨 |

第一版靠「我列全了」的**约定**活着，而这条约定没有任何闸门保护，宿主加一个字段就静默失效
（第一版把它记成 P2-3「约定而非结构保证」）。

**修法**：把节点部分改成**按节点全部自有可枚举字段取值**（按 key 排序后逐个取），
只排除两个时间戳类字段（'activitySince' / 'firstTime' —— 值每轮都变，放进指纹会让
「数据变了」恒真，自适应轮询永远停在 1.2 秒快档）。

任务行同理：'ready' / 'writeScopeWarnings' / 'acceptanceFiles' / 'gaps' 的每一项都进指纹
（'ready' 随**别的任务**完成而翻转 —— 不进指纹的话那条任务永远停在旧的「可开工」）。

---

## 6. 本轮新增的前端表现

### 6.1 卡片：「生成 vs 工具」占比条

数据早就在回包里（'generatingMs' / 'toolBusyMs'，宿主 'nodeOf' 算好），
前端此前**一个字节都没读**（实测 'client.js' 里 '.generatingMs' 出现 0 次）。

它回答的是用户最常问的那句「这人在跑但怎么不动」—— 底栏那个 tps 只给速度，不给「时间花在哪」。

- 生成 = 绿（有产出）、工具 = 紫（机器动作），与角标 replying / tool 同一套语义色；
- 'runtimeMs <= 0'（还没跑过）时**不画** —— 「没测量」不能画成「100% 在生成」；
- 悬停给出三个真实数字（回合总时长 / 生成 / 工具占用），与 'wsTpsTip' 同一口径，两处永远对得上；
- 建卡与就地刷新各一份，两处都走**同一个** 'wsSplitOf'（抄两份迟早漂移）。

### 6.2 卡片底栏：碰过多少文件

'stats.wrote' / 'stats.read' 是两个 Set，宿主早就折好了，前端此前没读。
本轮 'nodeOf' 补两个**计数**字段（'filesWrote' / 'filesRead'），卡片底栏画两枚小圆点 + 数字。

只发计数不发清单：清单在承接边的悬停里已有前 3 个样本（'edges[].files'），
卡片上放清单会把 188px 的名义高度撑爆。

口径如实：只认结构化路径参数（edit / write / read 等），**pwsh 里 cat 出来的文件不算**
（宿主拿不到那层路径 —— 与 frozen-guard 同一条边界）。

### 6.3 抽屉头部：实时角标

第一版只有卡片有角标，点开一个人之后那一格反而没了。本轮补上，
读的是**同一个** 'wsActivityOf'（同一个实时槽），所以永远同帧同字。

### 6.4 任务板：四枚新标记

全部是**已有数据没画**的：

| 标记 | 数据来源 | 语义 |
|---|---|---|
| 「可开工」 | 官方 'projectTaskView' 的 'ready' | pending 且所有 blockedBy 都 completed |
| 「写域撞车 N」 | 官方 'writeScopeWarnings' | 与另一条 in_progress 任务的写域重叠 |
| 「有欠账」 | 'reconcileTasks' 的 'gaps' | 完成了没证据 / 报告没落到板上 / 带未决项完成 |
| 「（未投递到 Lead）」 | 'evidence[].last.delivered === false' | 队员交了报告但 Lead 没收到 |

前两个是官方**自己算好**的派生字段（asar 实读 'projectTaskView'），前端此前出现 0 次。
后两个此前只在底栏那个悬停浮窗里可见 —— 鼠标不移到分段条上就看不到，
而任务板才是「所有任务都在眼前」的那一栏。

### 6.5 底栏：全队生成占比

'totals.runtimeMs' / 'toolBusyMs' / 'generatingMs' 宿主早就在算，前端此前一次都没读。
底栏原本只有平均 tps —— 那个数看不出整队的时间花在哪（是都在等工具，还是都在吐字）。

---

## 7. 【已修】卡片高度常量第二次被撑破

'WS_NODE_H' 是布局用的**名义上界**：layout 按它排行（'node.y = top + i * (WS_NODE_H + WS_GAP_Y)'），
卡片实际画多高由内容决定。名义值 < 实际值 ⇒ 相邻两张卡的净空隙被吃掉。

**同一个坑踩了两次**：

| 时间 | 名义值 | 实测最大值 | 后果 |
|---|---|---|---|
| 2026-11-10 | 142 | 163（带档位条的队员） | 相邻卡**重叠 5px** |
| 2026-12-07 | 168 | **183**（带档位条 + 占比条的队员） | **净空隙只剩 1px** |

本轮的真浏览器实测（zoom=1，deviceScaleFactor=1）：

    lead  总高 163   hd=31  bd=89   ft=41   .bd 内：model / ws-split / ws-tl / ws-mx
    队员  总高 183   hd=31  bd=110  ft=41   .bd 内：model / ws-prof / ws-split / ws-tl / ws-mx
    builder-a 底 = 291 / builder-b 顶 = 292 → 净空隙 1px

修法：'WS_NODE_H' 168 → **188**（实测最大值 183 + 5px 余量）。修完复测：净空隙 **21px**。

**为什么第二次还会踩**：第一版文档里写「selftest 有一条闸门钉住 WS_NODE_H >= 卡片最大实测高度」，
但**那条闸门并不存在**（我在 selftest 里搜 'WS_NODE_H' 是 0 处）。文档写了一条不存在的闸门，
所以本轮加行时没有任何东西变红。

本轮补上真闸门（'tools/selftest.cjs'）：按 **.bd 的实际块数**（不是 'append' 的调用次数 ——
'body.append(tl, mx)' 一次传两个块，按调用数算会少算一个）推上界，断言 'WS_NODE_H >= 上界'。
第一版按调用次数算，上界偏小，**变异实测漏杀**（「退回 168」仍绿）；改成按实参个数后杀死。

---

## 8. 还能展示什么（按「数据是否已经在手」分档）

### 8.1 已经画完的（原 §5.1 零成本档）

「生成 vs 工具」占比条、首次活动时刻、全队生成总账、两账缺口落到任务卡、
写域冲突提示、可开工标记、报告未投递标记 —— **本轮全部落地**。

### 8.2 零成本档里还没画的

| 想法 | 数据来源（已在手） | 为什么还没画 |
|---|---|---|
| 任务板按人分组（可切换） | 'graph.tasks' 的 'ownerName' | 纯前端，但会改变现有三段分组的信息密度，要先看用户是否需要 |
| 承接关系的**文件清单** | 'edges[].files'（前 3 个） | 悬停已有（'wsSharedFiles'），只是没做成可点开 |
| 任务卡上「谁认领了但还没动」 | 'status === in_progress' 且该 owner 的 activity 为空 | 判据要用实时角标，等这批改动稳定一轮再上 |

### 8.3 低成本档（差一个字段或一条 op）

| 想法 | 缺什么 | 代价 |
|---|---|---|
| 角标显示「本步已生成 N 字」 | 把 transient live-chunk 的字数折进 'team-graph' | 要新开一条「读 transient」的宿主路径（浏览器半现在靠 eventSource，宿主半拿不到） |
| 每张卡片一条 sparkline（最近 N 步的输出 token） | 'foldEvents' 里加一个环形缓冲 | 服务端十几行 + 回包多几百字节 |
| 抽屉里显示「这一步的输入 token 明细」 | 'usageLast.buckets' 已在 stats 里，没进 nodeOf | 服务端加只读字段 |
| 提问卡的历史已回答记录 | 'extractQuestions' 只取未决的 20 条 | 加一个「已答」查询 |
| 抽屉里按「只看向上汇报」过滤 | 无 | 纯前端过滤（'kind === team'） |

### 8.4 需要新能力（说清代价，不假装便宜）

| 想法 | 为什么贵 |
|---|---|
| 聊天框内联工具输出 | 要么把输出进行（每 1.2s 轮询载荷放大几十倍），要么改成 SSE/WebSocket 推送（新增一条传输通道） |
| 跨会话的「全队对话流」 | 需要同时 retain 全队会话（**已经做了**，画布角标那条路）；但全队流要按时间合并 N 份 eventSource，是另一套排序与去重 |

---

## 9. 待验项（我没有下结论的）

1. **画布 retain 全队的真实开销**：机制本身已查清（官方 'retain' 按 id 计数，'count === 0' 才 retire），
   **没量**的是运行时成本：N 份 'eventSource' 每帧 publish 的回调总开销、N 个 scope 常驻的内存。
   这两个数只能在真机团队上量，不能在文档里估。
2. **60 秒陈旧窗口在真实场景里会不会出现**：我证明了代码路径存在并把它标注出来了，
   但没抓到「日志被另一个进程追加、同时本进程读到旧快照」的现场。
3. **拉活一个已停队员的时延**：'team-send' 对 'origin === subagent' 的队员要重建 agent，
   冷启动可能几十秒。我没量过实际分布。
4. **'ptc-mode' / 'time-context' 这类注入占 5,969 / 3,676 条**：它们不进对话是对的，
   但**每轮请求都重付一遍**（缓存前缀的一部分）。这对缓存命中率的实际影响我没量。
5. **截断率 10.2% 这个数**：是全库口径。12 会话样本是 7.0%。两者都对，
   但我没有按「消息类别」拆过（正文行 / 思考行 / 汇报行各占多少）。

---

## 10. 闸门与验证

### 10.1 这一轮的闸门结果

| 检查项 | 结果 |
|---|---|
| selftest | **227/227** |
| drift-check | 107/107 |
| integration-test | 274/274 |
| client-smoke-test | 83/83 |
| taskboard-render | 25/25 |
| live-activity-e2e | 11/11 |
| **workspace-cards（新增）** | **42/42** |
| verify-load | PASS |

### 10.2 为什么必须新增 workspace-cards

这一轮 13 条前端改动第一次跑变异测试时，**有 13 条漏杀** ——
变异后代码里那串字符还在，只是逻辑已经不对了。典型：

- 把 'const warns = Array.isArray(task?.writeScopeWarnings)' 改成 'const warns = []' →
  字符串断言仍命中 'writeScopeWarnings' 这个词；
- 把 'snapshotAgeMs' 改成恒 0 → 那个词在文件里出现十几次；
- 把 'WS_NODE_H' 退回 168 → 没有任何闸门读这个常量。

所以补了 'tools/workspace-cards.cjs'：按花括号配平切出**真实函数源码**，
喂一个极小 DOM 替身（'innerHTML' 会解析标记、'firstElementChild' 空时返回 **null** ——
这两条都是真 DOM 契约，替身写错会让真实代码崩，那是替身太薄不是产品的问题），
数据用真实形状。补完之后 **35/35 全杀**。

### 10.3 变异清单（35 条，全部被杀死）

宿主半 11 条：agent-message 不进白名单 / 不剥信封（两处）/ 不归 team 类 /
senderName 不结构化 / 活体路径不给年龄 0 / readColdLog 不带 readAt /
年龄量成调用时刻 / 任务行不并 acceptanceFiles / nodeOf 不带 filesWrote / filesRead。

前端 21 条：指纹退回固定字段清单 / 不排除时间戳 / 丢实时段 /
wsSplitOf 门槛恒真 / 占比条百分比算错 / 建卡不画占比条 / 就地刷新不画占比条 /
建卡不画文件计数 / 就地刷新不画文件计数 / 抽屉角标不换状态 / 抽屉角标不摘 /
抽屉角标插入分支不写 title / 关抽屉不撤登记 / 任务板不读 ready /
in_progress 也画 ready / 不读写域告警 / 只画一枚占位 / 告警悬停不写原文 /
不画缺口 / 不画未投递 / 底栏占比算错。

runtime 3 条：三个 op 各自不带年龄。

**两条变异本身写错过一次**（如实记）：把 'const warns = Array.isArray(...)' 换成
'const warns = []' 时，后面还留着 '? task.writeScopeWarnings.map(...)'，
而 '[]' 是 truthy —— **行为没变**。那是变异无效，不是闸门漏杀。

### 10.4 证据怎么复跑

全部只读：

    node tools/workspace-audit.cjs                    # 四节全跑（默认 12 个最新会话）
    node tools/workspace-audit.cjs --section activity # 只看角标新鲜度
    node tools/workspace-audit.cjs --section kinds    # 只看事件/kind 普查
    node tools/workspace-audit.cjs --section convo    # 只看聊天框缺口
    node tools/workspace-audit.cjs --section fields   # 只看字段覆盖
    node tools/workspace-audit.cjs --sessions 288     # 全库（慢，但能查到 team-message）

真浏览器视觉审查（截图在 '.probe-tmp/shots/r1..r5-*.png'）：

    node .probe-tmp/make-ws-page2.cjs   # 生成 harness 页（加载真实 lib/client.js）
    node .probe-tmp/measure-card.cjs    # 量卡片真实高度与净空隙
    node .probe-tmp/drive-r1.cjs        # 全景 + 局部截图 + 几何量测

文档里的**行号**有闸门核（selftest 有一条常驻闸门盯着全仓的行号指针）。

---

## 11. 改代码后的生效方式

| 改了哪 | 怎么生效 |
|---|---|
| 'lib/client.js'（浏览器半） | **刷新页面**。bundle URL 带 'rev' 哈希（由文件 mtime/ctime/size 算出），改了就会重新拉 |
| 'lib/graph.js' / 'lib/runtime.js' / 'lib/index.js'（宿主半） | **重启 DSH**。宿主半只在 DSH 启动时加载一次 |

本轮改了宿主半（'lib/graph.js' / 'lib/runtime.js'），所以**要重启 DSH** 才能看到
队员汇报进聊天框、验收文件上任务板、陈旧度标注这三项；
卡片占比条 / 文件计数 / 抽屉角标 / 任务板四枚标记 / 底栏全队占比是浏览器半，刷新即可。

---

## 12. 一句话总结

第一版量出了「哪里不同步」，这一版把「用户明确想看却看不到」的三类问题**全部改掉**了：
**① 数据早就有、只是没画**（占比条 / 文件计数 / 抽屉角标 / 任务板四枚标记 / 底栏全队占比）；
**② 宿主算了但回包里没有**（验收文件 / 文件计数 / 冷日志年龄）；
**③ 白名单漏了一类事件**（队员汇报 417 条）。

改的过程中又抓到 4 个新问题，其中一个是本轮自己引入的（卡片高度撑破）——
而它之所以能进到真浏览器截图才被发现，是因为**第一版文档里写的那条闸门并不存在**。
这一版把它补成了真闸门，并把「加行必改常量」钉死在 selftest 里。
