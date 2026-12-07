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

### 0.2 第二版新增的四条（第一轮）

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

### 0.3 第三批新增的五条（2026-12-07 晚）

8. **「有欠账」在归 Lead 的任务上是结构性误报** —— **已修**。
   'report_result' 是**队员专用**工具（'lib/tools.js:3186' 的 'memberOnly'），
   Lead 的目录里根本没有它，所以「Lead 的任务 completed 却没有报告」必然成立。
   现在这类记进 'taskRecon.notApplicable'（中性灰「不适用」），与琥珀色的真缺口分开。
9. **账本一重启，全部汇报都变成「无证据」** —— **已修**（这是上一轮留下的矛盾）。
   'runtime.recentReports()' 是进程内存态（'lib/runtime.js:4859'/'4920'），重启即空、上限 20 条；
   而汇报其实是**落盘**的：以 'user/message'(source.kind='agent-message') 的纯文本正文。
   全库实测 'data.name === \'report_result\'' 的 tool 事件 **0 条** —— 它从不以结构化工具调用落盘。
   所以新增 'parseLogReport' + 'mergeReportSources'：从日志正文重建报告，与账本合并对账。
   实测本会话 8 条任务全部能从日志里对上（14 条 agent-message 里 13 条带头行、8 条带 task 坐标）。
10. **聊天框看不到工具返回了什么** —— **已修**（旧文档说「要几十倍载荷或新增 SSE」，实测不是）。
    真机实测：12 会话尾部 120 行、行 JSON 平均 21,429 字节、可内联行 63.4 条/会话 ——
    按 140 码元内联 = **+1.45x**，不是几十倍。实测 10 个会话 4,606 条工具行，preview 覆盖率 99.8%、
    长度 p50=41 / p90=112 / max=141，**含换行 0 条**（已折叠成单行）。全文仍走 team-detail 懒取。
11. **角标能显示「本步已生成 N 字」** —— **已做**，且**不需要**新开宿主路径。
    旧文档的判断错在「宿主半拿不到 transient 所以做不到」：那段代码（'wsActivityFromEntries'）
    **输入本来就是 eventSource 的 transient entries**，它就在浏览器半。口径是**字符数**（码点），
    不是 token（浏览器没有 tokenizer，把字符数说成 token 就是编数）。不足 12 字不报（避免闪烁）。
12. **每步输出 sparkline + 任务板按人分组** —— **已做**。
    sparkline 数据来自 'foldEvents' 的 'recentOut'（有界 24 步；重试重写同一步时替换末位而不是再 push）；
    任务板多一个分组口径按钮（按状态 / 按人），两种口径共用同一份判据与卡片。
13. **「日志重建」第一版其实一条都读不到 —— 因为信封后是换行而不是空格**（2026-12-07 第二次真机，用户截图）。
    'stripRelayEnvelope' 原来写 '[ ]?'（只吃一个空格），而真实投递形状是「信封 + **换行** + 正文」：
    'Agent builder-host sent a message: \\n【report_result】builder-host · completed · 任务 task-1'
    （session-89e330f4 的 seq=461 逐字如此，14 条里 13 条是这个形状）。
    于是剥完信封 body 以换行开头 ⇒ 头行判据 '^【report_result】' **全部失败** ⇒ logReports 恒空
    ⇒ 对账 0 条证据 ⇒ 9 条任务里 8 条全标「有欠账」，而那 8 份汇报就躺在聊天框里。
    **这条的代价在于它是静默的**：不报错、日志干净、界面上只是「就是没有」。
    修法两道：① 信封后吃 '[\\s]*'（不只是空格）；② 头行判据改成「第一行非空」，
    不再与上游剥信封的严格程度耦合。两道各自独立，任一单独退回都会被新闸门抓住（变异实测 3/3 杀掉）。

14. **三条 @media 兜底规则漏了 .dat-ws 作用域，会命中宿主的同名类**（2026-12-07 第三次真机）。
    '.ws-node.ws-enter' / '.ws-act .dots i, .ws-act .pulse::after, .ws-act .spin' / '.ws-skel i' ——
    这三条写在 '@media (prefers-reduced-motion: reduce){…}' 里，**没有 .dat- 前缀**。
    后果不是「我们自己的样式难看」，而是：系统开了「减少动态效果」时，**宿主界面里同名的类**
    （'.ws-skel i'、'.ws-act .spin' 这类名字宿主也完全可能有）的动画会被我们一并关掉。
    **为什么闸门一直没红**：client-smoke-test 那条作用域闸门为了避开 @keyframes 里的 0%/to/from，
    把 at-rule **整块剥掉**再查 —— 顺带把 @media 里的真选择器一起放过了。这是闸门盲区，不是漏写。
    修法：闸门单独把 @media 块抠出来再查一遍（@keyframes 仍跳过），并加 3 条变异验证它会红。

15. **「delivered」把 undefined 压成 false，虚构出「未投递」**（第三批自查抓到）。
    'reconcileTasks' 里原来写 'delivered: last.delivered === true'，把 undefined 压成 false。
    账本条目在「刚落到账、还没投完」时 delivered 本来就是 undefined；而日志重建的条目
    **恒为 undefined**（投递结果只有插件自己知道）。于是每一份日志重建的报告都被画成
    「（未投递到 Lead）」—— 一个纯属虚构的故障。改成三态（true / false / undefined），
    并补了断言把两头都钉住。**这与缓存命中率那条（'cacheReported'）是同一个错误的第二个现场**：
    「没有测量 ≠ 测到 0」，这里是「不知道 ≠ 没投递」。

### 0.3b 「更多操作」按钮与「自定义注入提示词设置界面」不属本插件（取证记录）

用户在 2026-12-07 20:27 的截图里报了「更多操作按钮点了没反应」，同屏的标题是
「自定义注入提示词设置界面」。**这两者都不属于本插件**，逐条取证：

| 判据 | 结果 |
|---|---|
| 本插件源码 'lib/*.js' 里搜 '更多操作' / '自定义注入' | **0 命中** |
| 装机副本 '~/.dsh/plugins/dsh-dispatch-agent-team/lib/*.js' 同上 | **0 命中** |
| 全机源码（'D:\\Desktop\\插件' + 'D:\\Desktop' + '~/.dsh/plugins'，限深 3、跳过 node_modules，扫 3,539 个文件） | '自定义注入提示词' 只出现在 **'D:\\Desktop\\插件\\_tmp\\oc-plan-v1.3.md'**（一份计划文档） |
| 官方 'app.asar'（21,722 个条目）里搜同两串 | '更多操作' 命中 6 个官方 bundle（其中 'conversation/lib/client.js' 的键是 'header.more'，由 'renderFactorySlot(\'contextMenu.button\', …)' 渲染）；'自定义注入' **0 命中** |
| 该标题的归属 | **超频模式 v1.3**（'~/.dsh/plugins/dsh-overclock-mode'），它的设置页 id 是 'overclock'、槽位 'settings.section'、order 60（'client.js:1704-1723' 逐字） |

**本插件有没有可能在会话页抢走那颗按钮的点击**（三条判据，都是代码事实）：

1. 全局监听只有五个，且**没有** click/pointerdown 级别的代理：
   'window' 的 'pointermove' / 'pointerup' / 'pointercancel'（三个都在 resizer 的 pointerdown 回调里现绑、up 时解绑，
   见 'lib/client.js:10145-10172'）、'document' 的 'keydown'（工作区快捷键）、'window' 的 'resize'。
2. 唯一可能遮挡点击的是覆盖层 'root'（'z-index:9000' 的 position:fixed 全屏层），而它**只在**
   'openWorkspace' 里 'document.body.appendChild(root)'（:10175）、**只在** 'closeWorkspace' 里 'ws.root.remove()'（:10433）。
   截图里是会话页面、工作区没开 —— 覆盖层根本没挂。
3. 样式侧：'client-smoke-test' 有一条常驻闸门核「CSS 常量里的选择器都带 .dat- 前缀」；
   本次顺手补了它在 '@media' 上的盲区（见 §0.3 第 14 条），补完之后 385 个选择器里
   **只剩 2 个例外**，两个都是合法的：'body[data-ds-dark-theme] .dat-ws'（宿主主题锚点，最终仍命中我们的容器）
   与一处注释切分产生的假阳性。**没有任何裸类选择器能命中宿主界面。**

所以「更多操作点了没反应」要去**超频模式 v1.3**（或那颗按钮对应的 'contextMenu.button' 工厂注册方）那边查，
不在本插件的作用域里。本插件这边**没有可改的东西**；这一节留作取证，免得下次再从头查一遍。
（如果用户希望我在那个工程里修，需要给出那个工程的路径 —— 它不在当前工作区内。）

### 0.3c Lead 卡片永远是「蓝色脉冲」——`wsStateOf` 把它无条件画成在跑（2026-12-07 第四次真机）

现场（用户截图）：Lead 已经干完活（TODO `0/0/0`、最后一次 `turn/end` 是 `completed`、
`activityOf` 返回 `undefined`），可卡片上的状态点**一直是蓝色脉冲**，永远不转绿。

**根因在渲染层，不在数据层**。先量数据（`session-89e330f4`，3,229 条事件）：

| 字段 | 值 | 判读 |
|---|---|---|
| `openTurns.size` | **0** | 没有未闭合回合 |
| `lastTurnEndReason` | `'completed'` | 正常收尾 |
| `activity` / `activityOf(stats)` | `undefined` / `undefined` | 此刻没在做任何事 |
| `turn/start` / `turn/end` | 6 / 6 | 6 轮全部闭合，最后一轮 6 completed |
| `usage` 四桶 | out 252,948 / cacheRead 198,046,080 | 确实干了大量活（`hasUsage=true`） |

按队员那套判据，这些字段**全部指向 `done`**。而 `wsStateOf` 的第一行是：

    if (node.role === 'lead') return 'running'

——无条件 `running`，于是 `done` 分支对 Lead **永远不可达**。

**为什么当年会这么写**：Lead 节点的 `status` 在宿主侧恒为 `'active'`
（`lib/graph.js:1269` `nodes.push(nodeOf(leadId, leadName, 'lead', { status: 'active' }))`），
而队员拿得到域服务的 `running` / `provisioning` / `inactive`。所以「按 status 判」对 Lead 完全失效，
当时的做法是干脆不判 —— 那是**用一个谎换另一个谎**。

**修法**：Lead 改用两条**独立证据**判「在跑」，任一成立才算 running：

1. `node.activity` 非空 —— 它是 `activityOf` 的产物，而 `activityOf` 会用 60 秒活体窗口把**死会话的残留动作抹掉**
   （`lib/graph.js:791-799`），所以「有 activity」等价于「此刻活着且在做某件事」；
2. 浏览器半的实时覆盖层有值 —— 宿主那份要等整步结算才更新（p50 ≈ 6 s），而 `wsLiveActivity` 吃的是官方
   `eventSource` 的 transient，两者取或才不会「刚开始干活还显示绿」。

两条都不成立 → **落到与队员同一套 done / failed / idle 判据**。Lead 与队员的口径就此统一。

**真机验证**（真实日志 → 真实 `buildGraph` → 真实 `wsStateOf` → 真浏览器计算样式）：

| 步 | 结果 |
|---|---|
| `wsStateOf(lead)` | `'done'`（旧代码返回 `'running'`） |
| 真浏览器 `getComputedStyle(.ws-dot).backgroundColor` | `rgb(21, 163, 74)`（绿） |
| `animationName` | `none`（脉冲停了） |

**连锁反应逐条核过**（6 个调用点）：

| 调用点 | 影响 |
|---|---|
| `wsNodeCard` / `wsUpdateCard` 卡片点 | **就是要改的目标**（变绿） |
| `wsDrawerValues` 抽屉「状态」格 | 同口径变「已完成」，一致 |
| `wsOpenDrawer` 抽屉头部点 | 同上，一致 |
| `wsDrawWires` 派活边 `done` | 取的是 **`b`（边终点，队员端）**，Lead 在 `a` 端 —— **不受影响** |
| `wsStatusbar` 底栏计数 | `teammates` 已 `filter(role !== 'lead')` —— **不受影响** |

变异验证：退回「Lead 无条件 running」**杀死**；把 Lead 判据整段删掉（落到 idle）**也杀死**。

### 0.4 一句话

工作区的**数据链是对的**（活体增量折叠 + 持久兜底 + 官方 eventSource 推送），
**接口层没有越权**。三类问题到本批为止的状态：
**① 数据早就有、只是没画** —— 已全部画完（§8.1）；
**② 宿主算了但回包里没有** —— 已补齐，且追出一处更深的：对账的输入面漏了日志那条来源（§0.3 第 9 条）；
**③ 曾判为「需要新能力」的两条（内联工具输出 / 角标字数）—— 实测都是误判，已做**（§8.4）；
**④ 判据本身写错了**（不是数据错、也不是少字段）—— 已修两处：对账只看内存账本（§0.3 第 9、13 条）、
Lead 被无条件画成在跑（§0.3c）。第四条这个类别最值得记：两条都是**静默的**，
一条静默为空、一条静默为一个永久的蓝点，界面都不报错。
剩下真正需要新能力的只有「跨会话全队对话流」一条，理由见 §8.4。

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

### 8.2 零成本档（第三批已画完）

| 想法 | 数据来源 | 状态 |
|---|---|---|
| 任务板按人分组（可切换） | 'graph.tasks' 的 'ownerName' | **已画**（标题行右侧一个口径按钮，两种口径共用同一份判据与卡片） |
| 每张卡片一条 sparkline | 'foldEvents' 的 'recentOut'（有界 24 步） | **已画**（少于 2 点不画 —— 一个点画不出趋势） |
| 角标「本步已生成 N 字」 | 'wsActivityFromEntries' 里的 transient 字符数 | **已画**（口径是字符数不是 token；不足 12 字不报） |
| 任务板「不适用」标记 | 'taskRecon.notApplicable' | **已画**（中性灰，与琥珀色真缺口分开） |

### 8.3 零成本档里还没画的

| 想法 | 数据来源（已在手） | 为什么还没画 |
|---|---|---|
| 承接关系的**文件清单** | 'edges[].files'（前 3 个） | 悬停已有（'wsSharedFiles'），只是没做成可点开 |
| 任务卡上「谁认领了但还没动」 | 'status === in_progress' 且该 owner 的 activity 为空 | 判据要用实时角标，等这批改动稳定一轮再上 |
| 抽屉里显示「这一步的输入 token 明细」 | 'usageLast.buckets' 已在 stats 里，没进 nodeOf | 服务端加只读字段 |
| 提问卡的历史已回答记录 | 'extractQuestions' 只取未决的 20 条 | 加一个「已答」查询 |
| 抽屉里按「只看向上汇报」过滤 | 无 | 纯前端过滤（'kind === team'） |

### 8.4 【重要更正】上一版把两条「其实是便宜的」判成了「需要新能力」

上一版（本节原文）写了两条「为什么贵」。第三批逐条量过之后，**两条都不成立**：

| 旧判断（原文） | 实测 | 结论 |
|---|---|---|
| 「聊天框内联工具输出：要么把载荷放大**几十倍**，要么新增 SSE」 | 12 会话 × 尾部 120 行：行 JSON 平均 **21,429 B**；可内联工具行 **63.4 条/会话**；按 140 码元内联 = **+1.45x**。真实结果长度 p50 1,128 / p90 5,547 / p99 20,748 / max 49,932 码元 —— 「几十倍」来自**整份内联**这个假设，而首行预览根本不是整份 | **已做**，没有新增传输通道：复用同一条 'team-conversation'，只加一个 'preview' 字段（封顶 140 码元）。全长仍走 'team-detail' 懒取 |
| 「角标显示 N 字：宿主半拿不到 transient，要新开一条读 transient 的宿主路径」 | 加字数那段代码（'wsActivityFromEntries'）的**全部输入就是 eventSource 的 transient entries** —— 它本来就在浏览器半。宿主半确实拿不到（'dsh-session' 里 'eventSource' 出现 0 次），但**这条功能不需要宿主半** | **已做**，零新增通道 |

**为什么会判错**：两条都犯的是同一个错 —— 拿「最贵的那个实现」当唯一实现。
内联 = 整份内联；字数 = 宿主侧统计。两处都没先问一句「有没有更小的那一刀」。

### 8.5 真正需要新能力的（只剩一条）

| 想法 | 为什么贵 |
|---|---|
| 跨会话的「全队对话流」 | 需要同时 retain 全队会话（**已经做了**，画布角标那条路）；但全队流要按时间合并 N 份 eventSource，是另一套排序与去重 |

---

## 9. 待验项：本轮量了四条，明确剩下的边界

这一节原来有五条「我没量」。这一批逐条量过：**四条量出了数**（其中 60 秒窗口只量到机制与陈旧度、
现场没抓到），剩下两条如实列为「仍然没量」。报告在 'measure/M1..M4'。

### 9.1 已量（**实测**与**折算**分开写）

**① 画布 retain 全队的 CPU（'measure/M1-retain-cpu.md'）**

| 项 | 数 | 性质 |
|---|---|---|
| 回调体单次成本（entries ≥200 后严格线性） | **15.1 ns / entry**（p50），p95 ≈ 1.90× | 实测，源码原文基准化 |
| 端到端热路径（含官方 'getSnapshot().entries' 惰性 materialize） | 窗口 2000 → **39,200 ns/次** | 实测（官方 eventSource 原文 + 回调原文串起来跑） |
| 真实 token 速率（132,208 步 / 797 会话） | output p50 **53.5 tok/s**、p90 **149**、p99 218 | 实测 |
| 折算：18 人全 retain、窗口 1000~2000、p90 速率 | **3.7% ~ 9.7%** 单核占用 | **折算**（成本 × 速率 × N） |
| 按全库平均速率 | 0.6% ~ 2.6% | **折算** |

**失控点不是人数，是 'entries' 单调变长**：单步最大 70,363 chunk 时，单成员窗口涨到上万行，
那一步无界口径烧 39.9 s CPU（占该步 11.8%）。也就是说**这个成本的上界由「最长的一步」决定，不是人数**。
现在 'wsActivityFromEntries' 已经是 O(entries)，真要压只能改官方窗口策略 —— 不在本插件能力范围内。

**没量到的**（如实）：'notifySubscribers' 对其它插件 listener 的扇出、N 个 scope 常驻内存（要活浏览器）、
'state.onLiveChange' 触发的重绘成本、活会话真实的 'entries.length'（离线读不出）。

**② 拉活一个已停队员（'measure/M3-wake-latency.md'）**

| 项 | 数 |
|---|---|
| 日志解码 CPU 下界（帧扫描+解压+逐行 parse） | **22.89 ms / 压缩 MB**（n=32，R²=0.9963，覆盖 0–130 MB） |
| 成员日志 p50 = 0.49 MB | 解码 **11 ms**，含官方后处理 **15 ms** |
| p90 = 1.37 MB | 31 ms / **41 ms** |
| max = 8.64 MB | 198 ms / **258 ms** |
| 与 'lib/graph.js:1293-1298' 记的 12 人/129.6 MB/3967 ms 对账 | 预算 **3870 ms** vs 实测 **3967 ms** = **1.03×** |

**没量到的**：真跑官方 'persistence.open()+read()' 的端到端墙钟（'JsonlSessionPersistence' 
**不在包的导出表里**，'jsonl/lib/index.js:3650' 只导出 '{Config, JsonlCompressionSchema, apply, name}'）；
以及**真实 agent 构造**（模型 client / 工具注册 / 系统提示词装配）——**一条都没量到**。
所以「拉活几十秒」这个说法仍然**没有证据**，能说的只是「日志解码这一环是个位数到几百毫秒」。

**③ 截断率按类别拆**

全库口径 10.2%、12 会话样本 7.0% 这两个数都对但都不是「按类别」。
第三批没有再单独跑一遍分类统计 —— 这条**仍然没做**，如实留在下面。

### 9.2 【已量，且推翻了本文上一版的一个定性】注入文本对缓存的影响（'measure/M4-cache-prefix.md'）

上一版（以及我第一轮回答用户时）说这些注入是「**缓存前缀的一部分**」。**实测这个定性是错的**：

| 实测事实 | 数 |
|---|---|
| 四类注入（time-context / agent-instructions / skill-catalog / ptc-mode）的落盘位置 | 100% 是 'user/message' 且 'surfaceOp:\"append\"' |
| 'system/message' 里出现 time-context / AGENTS.md 正文的份数 | **0 / 0**（共 1,637 份 system 快照） |
| 「前一条 user/message 就是 time-context」的请求占比 | **56.6%**（74,616 / 131,876） |

结论：它们是**对话流末尾的追加**，不是 system 前缀。所以「前缀一个字节变了后面全失效」这条机制
**不适用于它们** —— 前面的历史仍然逐字不变，只是追加的那段每次都要全新计价。

**净效应（同一位置对比，剥掉「turn 首条天生要重建前缀」这层）**：

| 位置 | 有注入 | 无注入 | 差 |
|---|---|---|---|
| turn 首条 | 75.0%（n=3,438） | 86.9%（n=58,635） | **-11.9pp** |
| turn 中段 | 89.4%（n=6,121） | 91.8%（n=64,402） | **-2.4pp** |

对照组：位置本身的效应是 -4.9pp / -14.4pp，与注入效应**同量级** —— 所以不能把掉下来的命中率全算在注入头上。

**量级上界**：全库注入 16,923,479 字符，全库未命中 token 3,928,020,242 —— 就算把每个字符都当 1 token，
占比也只有 **0.4%**（232 倍差）。要让注入成为「命中率的主要杀手」，这个比例得是两位数。

**这里仍然没有干净因果估计**（如实）：会话级相关 r = -0.1638（n=519）是横截面，混杂了 provider/上下文长度/工具面；
四象限虽剥掉位置层，但 A/B 组样本量严重不平衡（3,438 vs 58,635），且「有注入」与「新 turn」在时序上几乎不可分离。
要做因果得有一次**受控实验**（同上下文、人为开/关注入各跑 N 轮）——本报告没有。
另外：字符→token **没有换算**（本机没跑过 tokenizer），所以只能横向比量级，不能折算成钱。

**顺带纠正一个数字**：上一版写「5,969 / 3,676 条」，本轮全库实测是 **6,138 / 5,278 条**（样本范围不同，见 M4 §1）。

**④ 60 秒冷日志窗口（'measure/M2-stale-window.md'）—— 机制量化了，现场没抓到**

| 项 | 值 | 性质 |
|---|---|---|
| 缓存命中率（12 会话 × 30 轮 × 1.2s = 360 次读） | **96.7%**（348 命中 / 12 真读盘） | 实测 |
| 陈旧度 p50 / p90 / max | **18.0 s** / 32.4 s / **35.9 s** | 实测（照抄 readColdLog 的 TTL 语义） |
| 理论上限 | 60,000 ms（= 'lib/graph.js:1288' 的 TTL） | 代码事实 |
| 60 秒内全库 797 份日志变长的份数 | **0** | 实测（每 3 秒扫一次 × 20 轮） |

**为什么 96.7% 不等于「96.7% 的场景会陈旧」**：1.2 秒 × 30 轮 = 36 秒 < 60 秒 TTL，
所以整段观测期内每份日志**只读盘一次**。这个数说明的是「60 秒内反复轮询只有第一次读的是磁盘」。

**没抓到现场，而且要说清它与「窗口无害」的区别**：全库 60 秒 0 字节增长 = 采集期本机没有会话在跑。
单会话 20 秒 0 增长还额外说明一件事：宿主**不是每个 token 都 flush**，它在 turn/step 边界批量落盘 —— 
所以拿短窗口抓「追加现场」在原理上就会漏。机制层不需要现场也已经闭合：
**命中缓存 = 不重读**（'lib/graph.js:1323-1331' 是纯代码事实），只要日志在这 60 秒内被追加过，
读到旧快照就是**必然**。所以能下的结论只有「窗口存在、陈旧度可测且会如实上报」，
**不能下**「我抓到过一次真的丢事件」。要抓它需要三个条件同时成立（见 M2 §5），其中最容易漏的是
「同一进程在这 60 秒里至少读它两次」—— 而画布轮询的是**活体**会话（走 'session.eventAt'、不进冷日志缓存），
走冷日志缓存的是**没有活体 agent 的成员**，所以真正的现场是「队员 agent 被回收、但团队还开着、画布还在刷新」。

### 9.3 仍然没量（本轮没有进展的）

1. **截断率按消息类别拆分**（正文行 / 思考行 / 汇报行各占多少）。
2. **真实 agent 构造时延**（见 9.1 ② 的「没量到」）。

> 测量报告随本文件一起交付：'measure/M1-retain-cpu.md'、'measure/M2-stale-window.md'、
> 'measure/M3-wake-latency.md'、'measure/M4-cache-prefix.md'。selftest 有一条闸门核「本文引用的测量报告必须真实存在」。
>
> ⚠️ **测量脚本本身不进仓库**：它们全在 '.probe-tmp/'（'.gitignore' 第 30 行起明列，
> 因为里面有本机真实路径与 shell 痕迹）。所以报告里的「复跑命令」在**本机**可跑、
> 在别人的 clone 上跑不了 —— 这是仓库既有约定，不是本轮的疏漏。
> 报告里的每个数字都标明了它是**实测**还是**折算**，以及没量到的是什么。

---

## 10. 闸门与验证

### 10.1 这一轮的闸门结果

| 检查项 | 第一轮 | 第三批（现在） |
|---|---|---|
| selftest | 227/227 | **229/229** |
| drift-check | 107/107 | 107/107 |
| integration-test | 274/274 | 274/274 |
| client-smoke-test | 83/83 | 83/83 |
| taskboard-render | 25/25 | 25/25 |
| live-activity-e2e | 11/11 | 11/11 |
| **workspace-cards** | 42/42 | **72/72** |
| verify-load | PASS | PASS |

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

### 10.3b 第三批的 16 条变异（全部被杀死）

前端 10 条：按人分组恒 false / 不画「不适用」/ 「不适用」写成「有欠账」的措辞 /
sparkline 单点也画 / 最新柱不标 last / 就地刷新不摘 sparkline / sparkline 不写 title /
角标不显示字数 / 重绘键不含字数 / 指纹漏掉 notApplicable。

宿主半 6 条：归 Lead 的不跳过 noEvidence / 头行正则不钉第一行 / 合并时不去重 /
合并后不排序 / mergeReportSources 不并日志那条 / parseLogReport 不取摘要。

**其中 3 条第一次跑是 SURVIVED，每一条都指向一个真实缺陷**（不是改断言凑绿）：

1. **'按人分组' 的断言换个行就被判成假绿**：我把 'check(\'标题\'' 与 '&& grpTexts.some(...)'
   写成两行，于是 '&&' 与字符串连成了**第一个实参**，'ok' 拿到的是 detail 那个非空字符串 —— **断言恒真**。
   现在拆成单行独立判据。
2. **'不适用' 只断言了类名**：把 na 的文字改成「有欠账」时类名仍是 '.na'，变异存活。
   用户读的是**字**，所以补了「措辞不等于 wsTasksGap」与「措辞等于 wsTasksNa」两条。
3. **'合并后排序' 的输入本身就是正确顺序**：账本那条恰好早于日志那条，不排序也能过。
   把输入改成「账本更晚、日志更早」之后才真正杀掉。

**还有一条是闸门自己写错、不是产品错**（如实记）：按人分组的断言用 'cls(n) === \'grp\''
过滤组标题，而**第一组的类名是 'grp first'** —— 整组被漏掉，症状看起来像「产品只分了一半组」。
过滤改成 'startsWith(\'grp\')' 之后正常。

第四批（收口时补的 3 条）：**把 'delivered' 压回 '=== true'**（会把每一份日志重建的报告
画成「未投递」，纯属虚构的故障）、**'checked' 措辞恒说「内存账本里」**（两边都查过的事实被吞掉）、
**'mergeReportSources' 不排序**。三条全部一次杀掉（前两条是先写断言再验变异）。

合计：**第一轮 35 + 第三批 16 + 第四批 3 = 54 条变异，全部被杀死。**

### 10.4 证据怎么复跑

全部只读：

    node tools/workspace-audit.cjs                    # 四节全跑（默认 12 个最新会话）
    node tools/workspace-audit.cjs --section activity # 只看角标新鲜度
    node tools/workspace-audit.cjs --section kinds    # 只看事件/kind 普查
    node tools/workspace-audit.cjs --section convo    # 只看聊天框缺口
    node tools/workspace-audit.cjs --section fields   # 只看字段覆盖
    node tools/workspace-audit.cjs --sessions 288     # 全库（慢，但能查到 team-message）

真浏览器视觉审查（第一轮截图 '.probe-tmp/shots/r1..r5-*.png'，第三批 'r6..r8-*.png'）：

    node .probe-tmp/make-ws-page2.cjs   # 生成 harness 页（加载真实 lib/client.js）
    node .probe-tmp/measure-card.cjs    # 量卡片真实高度与净空隙
    node .probe-tmp/drive-r1.cjs        # 全景 + 局部截图 + 几何量测（第一轮那批）
    node .probe-tmp/drive-r3.cjs        # 第三批：sparkline / 不适用 / 内联预览 / 分组切换

第三批的实测几何（真浏览器，zoom=1）：

| 项 | 实测 |
|---|---|
| 卡片高度（.bd 六块，含 sparkline） | lead **183**、带档位条的队员 **204** ⇒ WS_NODE_H 提到 **210** |
| 相邻卡净空隙（builder-a 底 / builder-b 顶） | aBottom=311 / bTop=334 ⇒ **22px** |
| sparkline | 12 根柱，峰值 1.5k，悬停说明含「12 步 / 峰值 1.5k」 |
| 内联预览 | 正常行 1 条、失败行 1 条（红字）、无 preview 的行不画空框 |
| 分组切换 | 点一次 → 按钮文字「按人分组」→ 组标题 '@builder-b · 3 / @builder-a · 1 / @lead · 1' |
| 页面异常 | **0 条**（Runtime.exceptionThrown 与 console.error 均无） |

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
