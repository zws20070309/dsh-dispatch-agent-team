# M1 · 「画布 retain 全队」真实 CPU 开销（可测量部分）

> 只读测量。脚本：`.probe-tmp/m1-retain-cpu.cjs`；原始结果：`.probe-tmp/m1-result.json`；
> 被抠出来基准的函数原文：`.probe-tmp/wsActivityFromEntries.snippet.js`。
> 机器：Intel(R) Core(TM) i7-14650HX / 24 逻辑核 / Node v24.14.1 / win32 x64。
> 数据面：`~/.dsh/sessions` 全库 **797 份** `session.v4.jsonl.zstd`（823.5 MB，多帧 zstd 逐帧解压，读法照抄 `tools/session-probe.cjs:46-108`）。

## 0. 复跑命令

```
cd D:\Desktop\插件\dsh-dispatch-agent-team
node .probe-tmp/m1-retain-cpu.cjs          # 约 40 s（全库解压） + 约 20 s（基准）
node .probe-tmp/m1-report.cjs              # 从 m1-result.json 重出上面这些表
```

## 1. 被测对象是什么（代码事实）

| 事实 | 依据 |
|---|---|
| 画布给每个成员 retain 一份官方 eventSource，N 份常驻 | `lib/client.js:191`（`canvasFeeds`）、`:218-270`（`wsSyncCanvasFeeds`，逐节点 `bridgeRetain`） |
| 每个 chunk 触发一次 `onChunk`：先 `getSnapshot()` 取 `.entries`，再把**整份 entries** 丢给 `wsActivityFromEntries` | `lib/client.js:239-256` |
| 回调体对 entries 做**一次完整线性扫描**，每行判 `event.type === 'assistant/live-chunk'` | `lib/client.js:292-324`（1,536 字符，基准即原文，`new Function` 还原，未改一字） |
| 官方 eventSource 的 `getSnapshot().entries` 是 **getter + 惰性 materialize**，每次 publish 换一个新 snapshot 对象 → 每个 token 都重建一次整份 entries 数组 | `app.asar@22636874`：`windowSnapshot(node,..){let entries;return{get entries(){entries??=materialize(node);return entries},...}}`；`append()` 里 `this.window=concat(this.window,leaf([entry]))`（`app.asar@22637360`） |
| transient 行由官方 producer 造出，形状固定 | `app.asar@23504343` / `@23889934`：`{type:'transient',event:{type:'assistant/live-chunk',seq,time,data:{attemptId,turn,step,chunk}}}` |
| 客户端历史窗口上限（决定 entries 长度量级） | `app.asar@22646156`：`const PAGE_MESSAGES=50; const HISTORY_PAGE_OPTIONS={maxMessages:500, turnWindow:{minMessages:50,minTurns:2}}; const JUMP_PAGE_MESSAGES=200;` |

**关键结构推论（实测支撑，见 §4）**：entries 长度 = 持久行 + 当前 attempt 的 transient 行；transient 行**每来一个 chunk 就多一行**，所以同一步内 entries 是**单调变长**的，单次回调成本随生成进度线性上升。

## 2. 实测 A：回调体本身（`wsActivityFromEntries`）

entries 长度 50 / 200 / 500 / 1000 / 2000（另加 4000 / 8000 / 16000 看伸缩性），transient 占 90%（活窗口的真实构成，见 §4 组成敏感性）。
交错跑 3 轮 × 每档 500 次，表里给 3 轮 p50 的中位数。

| entries 长度 | transient/durable | p50 (ns) | mean (ns) | p95 (ns) | ns / entry |
|---:|---:|---:|---:|---:|---:|
| 50 | 45/5 | 1,500 | 1,928 | 2,900 | 30.00 |
| 200 | 180/20 | 3,300 | 3,895 | 6,300 | 16.50 |
| 500 | 450/50 | 7,700 | 9,097 | 14,600 | 15.40 |
| 1000 | 900/100 | 15,100 | 17,609 | 29,000 | 15.10 |
| 2000 | 1800/200 | 30,200 | 34,197 | 58,600 | 15.10 |
| 4000 | 3600/400 | 61,900 | 71,066 | 117,600 | 15.47 |
| 8000 | 7200/800 | 119,900 | 136,264 | 231,400 | 14.99 |
| 16000 | 14400/1600 | 251,100 | 282,556 | 480,900 | 15.69 |

**结论（实测）**：≥200 条后严格线性，**15.1 ns/entry**（p50），p95 ≈ 1.90 × p50。
**组成敏感性（2000 条，交错 500 次）**：0% transient → 12,500 ns（6.25 ns/entry）；50% → 21,500 ns；90% → 44,200 ns（22.10 ns/entry）。
即：**成本由 transient 行数决定，不是由 entries 总长度决定**——纯持久行窗口便宜 3.5 倍。

## 3. 实测 B：真实热路径（官方 eventSource 原文 + 回调体原文，端到端）

把 `leaf / concat / materialize / windowSnapshot / MutableSessionEventSource` 五个符号**原文**从 `app.asar@22533606` 抠出来（`notifySubscribers` 用等价空实现替换，它只做 listeners 遍历），
然后按真实路径驱动：`live.append(transient) → publish() → 订阅者 onChunk → getSnapshot().entries(materialize) → wsActivityFromEntries`。
每次 append 前窗口已有 500 / 2000 / 8000 行，连续 append 300 次，3 轮取 p50 中位数。

| 窗口起点 | p50 / 次 append (ns) | ns / entry | 3 轮 p50 原始值 |
|---:|---:|---:|---|
| 500 | 20,100 | 40.20 | 16,200 / 20,100 / 23,200 |
| 2000 | 39,200 | 19.60 | 35,800 / 39,200 / 40,400 |
| 8000 | 132,400 | 16.55 | 132,300 / 132,400 / 140,100 |

**结论（实测）**：`getSnapshot().entries` 的 materialize（`new Array(len)` + 遍历左深 concat 链）在小窗口下是**主要成本**：
窗口 500 时 20,100 ns 里回调体只占 7,700 ns，**61.7% 花在 materialize + publish 挂链**；窗口 8000 时降到 9.5%（materialize 摊薄成 ~2 ns/entry）。
这是画布 retain 路径上比 `wsActivityFromEntries` 本身更大的那块，且**每个 token 一次**。

## 4. 实测 C：真实 token / chunk 速率（全库 797 会话）

持久日志里 **没有** `assistant/live-chunk`（它是 Client-only transient，见 `app.asar@23846844` 的 `AssistantLiveChunkEvent` 定义）。
可观测代理有两个，都量了：

**代理 1：outputTokens ÷ 步耗时**（`step/start.time → assistant/message.time`），**132,208 步 / 797 会话**：

| 指标 | mean | p50 | p90 | p95 | p99 | min | max |
|---|---:|---:|---:|---:|---:|---:|---:|
| tokens / 秒 | 68.1 | **53.5** | **149.0** | 174.4 | 217.8 | 0.011 | 390.7 |

**代理 2：每步展开后的 live-chunk 行数 ÷ 步耗时**（更贴近回调次数：一个 chunk 行 = 一次 publish = 一次 onChunk）：
全库 `assistant/message.stream` 按官方 `expandAssistantStream`（`app.asar@22638776`）展开共 **83,551,850** 行 transient。

| 指标 | mean | p50 | p90 | p95 | p99 | max |
|---|---:|---:|---:|---:|---:|---:|
| chunks / 秒（步内） | 47.0 | **23.6** | **137.0** | 166.3 | **210.0** | 355.7 |
| chunks / 步 | 631.9 | 217 | **1,475** | 2,533 | 6,563 | 70,363 |

**团队人数（实测）**：`team/member` 事件 612 条，涉及 **36** 个会话，**单会话最多 26 名成员**，全库 261 个不同成员 id。
N 档按任务要求取 1 / 3 / 8 / 18，另把实测最大 26 一并列出。

## 5. 折算：「每秒回调总耗时 / 占主线程百分比」

公式：`占比% = 回调次数/秒 × N × 单次成本(ns) / 1e9 × 100`。
**两套单次成本分别列表**：A = 回调体实测 p50（下限），B = 热路径实测 p50（含 materialize，更接近真实）。

### 5.1 稳态折算（用回调体成本 A，p50 速率）

| 窗口 W | 单次成本 (ns) | 速率档 | N=1 | N=3 | N=8 | N=18 | N=26 |
|---:|---:|---|---:|---:|---:|---:|---:|
| 500 | 7,700 | chunk p50 (23.6/s) | 0.018% | 0.055% | 0.146% | 0.328% | 0.473% |
| 500 | 7,700 | chunk p90 (137.0/s) | 0.105% | 0.316% | 0.844% | 1.898% | 2.742% |
| 500 | 7,700 | chunk p99 (210.0/s) | 0.162% | 0.485% | 1.293% | 2.910% | 4.204% |
| 1000 | 15,100 | chunk p50 | 0.036% | 0.107% | 0.286% | 0.642% | 0.928% |
| 1000 | 15,100 | chunk p90 | 0.207% | 0.620% | 1.654% | 3.722% | 5.377% |
| 1000 | 15,100 | chunk p99 | 0.317% | 0.951% | 2.536% | 5.707% | 8.243% |
| 2000 | 30,200 | chunk p50 | 0.071% | 0.214% | 0.571% | 1.285% | 1.856% |
| 2000 | 30,200 | chunk p90 | 0.414% | 1.241% | 3.309% | 7.445% | 10.753% |
| 2000 | 30,200 | chunk p99 | 0.634% | 1.902% | 5.073% | 11.414% | 16.487% |
| 8000 | 119,900 | chunk p90 | 1.642% | 4.926% | 13.136% | 29.557% | 42.693% |

### 5.2 热路径折算（用实测 B：append→publish→onChunk→materialize→回调体，p90 速率）

| 窗口 W | 单次成本 (ns) | N=1 | N=3 | N=8 | N=18 | N=26 |
|---:|---:|---:|---:|---:|---:|---:|
| 500 | 20,100 | 0.275% | 0.826% | 2.202% | 4.955% | 7.157% |
| 2000 | 39,200 | 0.537% | 1.611% | 4.295% | 9.663% | 13.958% |
| 8000 | 132,400 | 1.813% | 5.440% | 14.506% | 32.638% | 47.144% |

### 5.3 用 token 速率（代理 1）折算（粗口径参考）

| 窗口 W | 单次成本 (ns) | p50 tok/s → N=1/3/8/18 | p90 tok/s → N=1/3/8/18 |
|---:|---:|---|---|
| 500 | 7,700 | 0.041% / 0.124% / 0.330% / 0.742% | 0.115% / 0.344% / 0.918% / 2.065% |
| 1000 | 15,100 | 0.081% / 0.243% / 0.647% / 1.455% | 0.225% / 0.675% / 1.800% / 4.049% |
| 2000 | 30,200 | 0.162% / 0.485% / 1.294% / 2.910% | 0.450% / 1.350% / 3.599% / 8.099% |

> 口径说明：代理 1 的 token 速率对应的是**一次回调**（一个 token），代理 2 的 chunk 速率对应的是**一次 publish**。DSH 的 chunk 比 token 稀（平均每步 631.9 个 chunk / 平均 68 token/s），两者不是一个刻度，**代理 2 才是回调次数的正确刻度**；代理 1 表只作交叉核对。

### 5.4 整步积分折算（窗口随时间增长的上界口径，132,208 步全量）

不假设 W 恒定，而按实测的「chunk 数 × 该 chunk 到来时的窗口长度」逐步累加（`Σ cost(i)`，i 从 1 到该步 chunk 数）。

| 口径 | 每成员、每步平均占主线程 | N=1 | N=3 | N=8 | N=18 |
|---|---:|---:|---:|---:|---:|
| 有界窗口 W=500 | 0.036% | 0.036% | 0.108% | 0.289% | 0.651% |
| 有界窗口 W=1000 | 0.071% | 0.071% | 0.213% | 0.567% | 1.277% |
| 有界窗口 W=2000 | 0.142% | 0.142% | 0.426% | 1.135% | 2.553% |
| 无界（窗口随 chunk 增长，理论最坏） | 0.054%（p99 0.834%，最大单步 11.8%） | 0.054% | 0.163% | 0.434% | 0.976% |

最坏单体：单步 70,363 个 chunk、耗时 337.7 s 的那一步，无界口径下这一步烧掉 **39.9 s** CPU（占该步墙钟 11.8%）——**单步 10 分钟、17 万 token 的长任务会自己把自己拖住**，这是唯一量到的「真的会疼」的场景。

## 6. 哪些是实测、哪些是折算、哪些没量到

**实测（本机、本仓库、本机全库日志）**
1. `wsActivityFromEntries` 原文基准：15.1 ns/entry（p50），线性到 16,000 条。
2. 端到端热路径（官方 eventSource 原文 + 回调原文）：20,100 / 39,200 / 132,400 ns per append（W=500/2000/8000）。
3. token 速率 132,208 步：p50 53.5 / p90 149.0 / p99 217.8 tok/s。
4. chunk 速率 132,208 步：p50 23.6 / p90 137.0 / p99 210.0 chunks/s；每步 631.9 chunk（p90 1,475，max 70,363）。
5. 团队规模：612 条 `team/member`、36 个会话、单会话最大 26 人。
6. 客户端历史窗口常量：`HISTORY_PAGE_OPTIONS.maxMessages = 500`（app.asar@22646156）。

**折算（相乘，不是直接测量）**
- §5 的所有百分比 = chunk/秒 × N × 单次 ns；N 与窗口长度是参数，不是观测值。
- 合成 entries：transient 行按官方 producer 的字段形状造（`attemptId/turn/step/chunk`），持久行按真实日志事件形状造；chunk 文本/参数长度从真实语料里采样（text 4/20/80/1370 字符、reasoning 4/20/80/1735、tool args 0/11/205）。**entries 数组本身是合成的**，长度与组成受控。

**没量到**
1. **官方 publish/dispatch 机制本身的开销**：`notifySubscribers` 对**其它插件 listener**（会话抽屉、官方对话面板等）的扇出没算进来，只算到画布这一条 listener 为止。
2. **N 个 scope 常驻内存**：需要活的浏览器会话，日志里量不出。
3. **React 重渲染 / 画布重绘**：`state.onLiveChange()`（`lib/client.js:256`）每次状态种类变化会排一次重画，这部分成本没测。
4. **真实常驻窗口长度 W**：`HISTORY_PAGE_OPTIONS.maxMessages=500` 是**消息**上限，不是 **events** 上限；一次 assistant/message 展开后平均 631.9 个 transient 行，所以 W 的量级取决于消息条数与 chunk 数，本机离线无法直接读出活会话的 entries.length。表里按 W=500/1000/2000/8000 参数化给出。
5. 单线程基准不含 GC 停顿（`--expose-gc` 未启用，未做强制 GC 前后对比）。

## 7. 一句话结论

在 **W=500~2000 的常驻窗口、p90 生成速率（137 chunk/s）、18 人全 retain** 这组条件下，画布 retain 的可测量 CPU 是 **1.9% ~ 7.4%（仅回调体）** 或 **5.0% ~ 9.7%（含官方 materialize 的端到端热路径）** 的单核主线程占用；
按**全库平均速率（47 chunk/s）**算则为 **0.6% ~ 2.6%**。
真正会失控的不是平均态，而是**长步**：单步 chunk 数 p99 = 6,563、最大 70,363，此时单个成员的窗口在一步内涨到上万行，无界口径下单步可烧 39.9 s CPU（占该步 11.8%）——**放大系数来自 entries 单调增长，不是来自团队人数**。
