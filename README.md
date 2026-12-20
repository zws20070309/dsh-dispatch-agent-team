# 调度模式智能体团队

<p align="center">
  <img src="./icon.svg" width="96" alt="调度模式智能体团队">
</p>

<p align="center">
  一个 <b>DSH 桌面端插件</b> + 一个 agent preset。<br>
  它把官方实验性的 Agent Teams 改造成一套「<b>先把需求问清楚，再动手</b>」的团队工作方式。
</p>

<p align="center">
  <img alt="DSH" src="https://img.shields.io/badge/DSH-0.2.0--rc.2%2B-2563eb">
  <img alt="Node" src="https://img.shields.io/badge/Node-%E2%89%A518-15a34a">
  <img alt="License" src="https://img.shields.io/badge/License-MIT-7c3aed">
</p>

---

## 它解决什么问题

一个人对着 AI 干活，最容易出的问题不是「它不会写代码」，而是**它在你没想清楚的地方自己替你决定了**。

这个插件把一次任务拆成一支**有编制的小队**，并且强制一条纪律：

> **需求来自你的原话与已定决定。** 没有静默假设，用户确认共享理解之前不动手。

具体落在四件事上：

| | 做法 |
|---|---|
| **问清楚** | Lead 分轮把问题**一次列完**，用聊天界面的**提问卡片**（选项 + 推荐项）问你。卡片的答案以工具结果回到**同一个回合**，会话不断 |
| **分好工** | 12 个角色按工作流阶段排好，按需叫、不必叫满；每个角色自带使命与纪律 |
| **有交付** | 队员做完必须调 `report_result`（状态 / 证据 / 验收 / 未决项），插件把它投递给 Lead |
| **看得见** | 工作区画布把真实团队拓扑画出来：谁在跑、花了多少 token、谁把文件交给了谁 |

---

## 快速开始

```bash
# 1. 先完全退出 DSH 桌面端（官方要求 desktop profile 的操作在它退出后进行）
# 2. 在本目录执行
node tools/install.cjs
```

然后重启桌面端 → 新建会话 → 推理模式选「**调度模式**」→ 输入 `/team`。

- 只想看这条命令会做什么、不改任何东西：`node tools/install.cjs --dry-run`
- **界面安装**（等价路径）：插件 → 已安装 → 添加插件 → 填本目录的**绝对路径**，然后再跑一次 `node tools/repair.cjs --apply`

> **为什么装完还要补跑一次 `repair.cjs --apply`**
> 官方安装器不负责两件必需品：包内指向 `~/.dsh/profiles/node_modules` 的依赖 junction
> （缺了插件行在**加载期**就起不来），以及 profile 层的 `agent-team` 容量覆盖
> （缺了有效容量退回官方默认 8，8 次派活之后团队就派不出人）。
> `install.cjs` 会自动串跑它；走界面安装时才需要手动补一次。

> **注意**：安装会把 profile 指向**你运行 `install.cjs` 的那个目录**。
> 如果你另外留着一份副本，那份就是死代码 —— 改它不会生效。
> 用 `node tools/repair.cjs` 可以确认 profile 实际链接到哪一份。

### 装完之后在哪里找

| 入口 | 去哪 |
|---|---|
| **左侧栏「智能体团队」** | 直接进**配置页**（每个角色的模型 / 思考强度 / 预设） |
| **插件 → 已安装 → 调度模式智能体团队** | 同一个配置页的详情视图 |
| **会话顶栏「智能体团队」** | 成员面板；面板里「成员」标题右侧有**进入工作区**（拓扑画布） |
| **推理模式选择器** | 多出「调度模式」 |

> 侧栏那个按钮进的是**配置页**，不是工作区画布；工作区要从**会话顶栏**的成员面板进。
> 两处入口各管各的。

> 本插件**不**改新会话的默认 preset（安全选择：preset 配错会让新建会话直接失败）。
> 要用调度模式请手选一次；已开始过的会话不能切换 preset，需要新建会话。

---

## 12 个角色

按工作流阶段排列。**按需叫，不必叫满**；角色差异只体现在 Lead 派活的那段提示词里，
队员卡与工具目录是**同一份**（这是缓存能命中的前提）。

| 角色 | 干什么 |
|---|---|
| `researcher` | 把「仓库之外」的事实查清楚：已安装依赖的真实实现、上游源码、官方文档、外部 API 与规范 |
| `scout` | 把**本仓库**的事实查清楚：代码位置、真实行为、依赖关系、配置语义 |
| `frontier-auditor` | 在「问完了」之前审查设计树：找出被静默假设、被跳过、或还没问过就当作已定的分支 |
| `plan-critic` | 动手之前把**已经写出来的计划**打穿：缺口、不可行处、隐藏假设、越界、成本误判 |
| `builder` | 在指定的写域内把改动做出来，并自证可运行 |
| `integrator` | 把多个写域的产出合成一个能真正跑起来的整体，对端到端链路负责 |
| `tester` | 把缺陷变成可重复的失败用例，把修好的行为锁成回归用例 |
| `verify` | 按**验收标准**判定结果：走真实调用链路，覆盖逻辑与边界 |
| `red-team` | 假定交付物是坏的：主动构造能打穿它的输入、时序与环境，目标是**证伪**而不是确认 |
| `visual-critic` | 审查**实际产出**的视觉结果，而不是想象出来的结果 |
| `refiner` | 在不破坏正确性的前提下做根因与简化，把经验固化成可复用的纪律 |
| `scribe` | 把已经定下来的决定与术语写下来，让下一个人不用重新推一遍 |

---

## 配置队员的模型与思考强度

插件 → 已安装 → 调度模式智能体团队 → 详情页（或左侧栏「智能体团队」）。

页面顶部有一个**统一选择队员模型与思考强度**：选一次就把下面**所有**角色的对应项都改成这一个；
只想给某个角色特殊待遇时，再单独改它那一行。

- 默认每行都是**跟随 Lead**：不配置 = 不加任何覆盖，队员跟着 Lead 当前的选择走。
- 思考强度依附于模型（档位是**每个模型各自广告**的），所以要先把模型统一才能选强度；
  没统一时它会保持可见但禁用，并写明原因与下一步。
- 统一选择时，思考强度会按新模型重算：仍然支持的档位保留，不支持的退回「模型默认」。
- 改完**立即生效**：已经在跑的队员也在下一次请求就用上新路由，不需要重启。
  （实现上走官方的 `agent.model.select()`，在**步进准备之前**固定 —— DSH 0.2.1-alpha.4 起
  `agent/request` 已弃用，改模型只能走这条路；旧宿主没有这个口时自动退回拦截器。）
- 唯一的例外是 `spawn_teammate` 的显式参数（`provider`/`model`/`reasoning_effort`）——
  那是「这一次派活」的命令，会钉在该队员身上。思考强度未显式给时，spawn 会**继承
  Lead 当前生效档并钉住**；模型与路由仍逐请求实时跟随。
- 配置文件在 `~/.dsh/dispatch-agent-team.json`。

### 缓存保活（可选，默认按线路自动判断）

Lead 派完活等队员时，它那段对话前缀可能几分钟到几十分钟没被再读，缓存条目过期后，
下一次真实请求要把整段前缀按**全价**重读一次。

保活的做法：在等待期间用**完全相同的前缀**再发一次请求（输出只要 1 个 token），
让缓存条目「被使用一次」，从而续命。

- 三种模式：`auto`（等线路自己证明有缓存命中后才开，**默认**）/ `on` / `off`。
- 只在**Lead 没有在途请求**、且确有队员在跑时才 ping；ping 期间来了真实请求立刻放弃。
- ping 的响应**只排空**：文本与工具调用永不进会话、永不执行。
- 连续 2 次报「零缓存命中」就**停掉这条线路**并记录原因（不烧钱）。
- 安全底线：没有 API key / 没有 llm 服务 / 线路不支持 → 一律静默降级成 `off`，绝不抛错。

---

## 使用

### 开启与关闭团队

这些入口**只在「调度模式」的会话里**出现（别的 preset 看不到、也开不了本插件的团队）。

| 操作 | 怎么做 |
|---|---|
| 开启 | 输入 `/team`（推荐，`/` 菜单里能搜到），或直接说「组队」「开团队」让 Lead 自己开 |
| 关闭 | 直接说「关掉团队」「解散团队」，Lead 会调 `disable_agent_team` |

**关团不会打断正在跑的那一轮（2026-11-15 起）。** 如果这时还有队员在跑，
它这一轮会照常跑完，跑完那一刻才拆它的注册；回执里用 `deferredTeardown` 列出这些队员。

为什么必须这样：拆团队注册会连带卸掉这名队员作用域上的**执行器**，
而执行器一没，它当前那一轮再取工具就直接以
`The selected tool executor is unavailable` 收尾 —— 整轮白干，而且看起来像插件坏了。
这是实测出来的（一次真机验收里，关团后 206~237 ms 两名队员同时以 error 结束）。
停着的队员仍然是**立刻**拆，所以「关团 = 断干净」没有变。

- **没有 `/team-off`**：团队开关只有一个斜杠命令 `/team` 与两个模型工具，不需要记第二个命令。
- 命令执行后命令行只显示 `>_ team`，**不会**再追加一段横幅。
- **不要用 `/智能体团队` 这类自造斜杠命令**：命令名在宿主侧只允许 ASCII，
  未注册的 `/xxx` 会被客户端命令面板吞掉 —— 既不报错也不发给模型，也就是什么都不会发生。
- 团队开关**按会话记忆**：`/team` 成功后这个会话会被记下来，宿主重启或重开该会话时自动装回来。
- **`/team` 可以带附件**：贴一张截图再打 `/team 帮我查这个报错`，图片会和那行文字一起进 Lead 的上下文。

#### 输入框那个「启用智能体团队协作」开关，和 `/team` 是什么关系？

**它们现在是一件事（2026-11-15 起）。** 你只打 `/team` 就够了。

DSH 0.2.2-rc.3 把「团队模式」的选择存在 Lead 会话日志里的 `team/mode` 事件中
（`agentTeams.setEnabled()`），而官方那个输入框开关就是它的界面。本插件的 `/team`
管的是**另一套**状态（哪些会话开着本插件的团队，记在
`~/.dsh/dispatch-agent-team-sessions.json`）。

两套状态原来**互不相通**，于是有一个很难查的坑：

- rc.3 的任务板读接口 `TeamTaskBoard.state()` 第一行就是
  `if (state.enabled !== true) throw TEAM_DISABLED`
  （`dsh-agent-team/lib/index.js:436`，`get` / `list` 都走它）。
- 也就是说：**只用 `/team` 开团、而输入框开关是关的**时，
  `team_task_create / list / get / update` 四个工具**全部报错**。
- 更糟的是插件当时把这类错误静默吞成「空数组」，于是界面上看起来是
  「任务板一直是空的」——不是报错，是**什么都没发生**。

从 2026-11-15 起：

| 动作 | 官方开关 | 本插件团队 |
|---|---|---|
| 输入 `/team` | **自动打开** | 打开 |
| Lead 调 `enable_agent_team` | **自动打开** | 打开 |
| 说「关掉团队」（`disable_agent_team`） | **自动关闭** | 关闭 |
| **手动拨输入框开关** | 开 / 关 | **跟着开 / 跟着关** |

**两个方向都同步**（2026-11-15 双向打通）：你用 `/team`，开关自动打开；
你手动拨开关，团队也跟着开关。两边任意一边动，另一边都会跟上。

实现上走官方公开方法 `agentTeams.setEnabled(agent, enabled)`
（`dsh-agent-team/lib/index.js:789`）。它内部有 `if (this.isEnabled(root) !== enabled)`
判断，所以**重复调用是幂等的**：不会重复写事件，也不会无谓地改动缓存前缀。
rc.2 及更早的宿主没有这个方法，插件会跳过同步（那边本来就不需要）。

反向那一半靠监听 Lead 会话里的 `team/mode` 事件实现
（官方每次改选择都 append 一条，`dsh-session` 的 `commit()` 会同步广播
`session/event`）。这里有两个容易写错的地方，都已在代码里钉住：

- **防回环**：本插件自己拨开关时也会广播同一个事件，必须把它和自己的监听取分开，
  否则会「自己触发自己」。用一个跨越整个 `await` 的位标志挡掉，并在 `finally` 里复位
  （不复位的话，一次抛错就会让监听器永久失灵）。
- **只认根会话**：官方 `setEnabled` 只允许在 root 上调用
  （`dsh-agent-team/src/index.ts:113-114` 抛 `TEAM_LEAD_REQUIRED`），所以非根会话的
  `team/mode` 直接忽略。

这两条都有 selftest 闸门 + 变异测试守着（故意改坏会红）。

万一你手动关掉开关而任务板仍读不到（例如宿主没广播事件），`list_agents` 的返回里会
明确写出「任务板不可用：…官方团队开关没开」，而不是假装 0 条任务。

#### 怎么看出一个队员是「干完了」还是「已经死了」

两者在状态字段里**都是 `inactive`** —— 因为 `inactive` 的意思只是「此刻没有 turn 在执行」。
2026-11-15 之前只能靠猜，于是会出现两种很难查的错：

- 一个**没正常收尾**的队员看起来和「干完在等验收」一模一样；
- 它名下的任务会永久挂在 `in_progress` 且保留 owner（它死前没来得及 complete / release），
  只能人肉清理；而 `wait_agent` 只会继续催你「已 claim 未交 N 条」。

现在 `list_agents` 会给这类队员挂诊断，并**单独点名僵尸任务**：

```
最近一次 turn 以错误结束（它没有正常收尾，名下任务不会自己闭环）：原因（error）：<官方错误正文>
僵尸任务 2 条的 owner 已经死了：task-18（owner researcher-int，revision 2）、…
  —— 它们不会自己收尾，别再等。逐条 team_task_update：reassign 给别人，或 release / delete。
```

「没正常收尾」覆盖**三种死法**（都是实测出来的）：

| 场景 | `turn/end` 的 `reason.kind` |
|---|---|
| 关团拆了执行器、宿主报错 | `error`（带 `reason.error.message`） |
| `interrupt_agent` 强制中断 | `aborted` |
| 正常跑完但没交付 | `completed` ← 这一种靠 kind 判不出来，由任务板那一侧兜（owner 一直没交报告） |

看到这些就该去 `release` 或 `reassign` 那条任务，而不是干等一个已经不在的人。
**插件不会替你改任务板**：release 是你的决定。

另外两类状态**有意**保持原样，别指望它们变成 `failed`：

- `max-tokens` 收尾（撞输出上限）：挂的是另一条「该 `wake_teammate` 了」的诊断；
- 正常 `completed` 收尾且已交付：什么都不挂。

这两条提示（队员失败 + 僵尸任务）现在**同时出现在** \`list_agents\` 和 \`wait_agent\` 的返回里。
理由很实际：你在 \`wait_agent\` 上等的时候，最需要的恰恰是「我等的这个人是不是已经没了」——
只写在 \`list_agents\` 里等于要求你先想起来去翻名单。

#### 队员第一步的工具清单（0.2.2-rc.3 起已修好）

历史上，队员的**第一步**工具清单挂的是继承档（160~170 个通用工具，没有 `run_code`），
呈现档要等第一个 step 之后才切到它身上 —— 于是每个新队员都会先直接调 `list_agents` /
`skill` / `glob`，拿到一串 `unknown tool ... only run_code is callable directly`，
第二步才自我更正。

根因是**安装时机**：组合（预设）与路由过去要等 `installMember` 才生效，而它只能在队员
**已经存在**之后才跑（`agent/created` 在 rc.3 上来不及）。现在这两项随官方的创建参数
（`SubagentStartRequest.agentPreset` / `agentOptions`）一起交上去，**第一步就是对的**。

所以：新队员第一步就应该拿到 `run_code`。如果你**仍然**看到第一步是原生工具、或者
第一步用的模型是 Lead 的而不是角色配置那条，那是回归，请报出来。

#### 为什么有的队员没有 `model` 字段

因为本插件的模型记账是**本进程内**的（记的是「这名队员最近一次请求真的用上的那份」），
宿主重启就重置。所以「重启前跑过、重启后还没跑过」的队员显示不出模型。

这**不是**数据迁移遗留，也不是工具出错。记不到时插件**刻意不填猜测值**——
把「不知道」写成「大概用哪个模型」比留空更糟。想看到某个队员的模型，让它跑一轮就行。

当同一份 `list_agents` 里有的有、有的没有时，Lead 那一行会附一句说明解释这件事。


两者在状态字段里**都是 `inactive`** —— 因为 `inactive` 的意思只是「此刻没有 turn 在执行」。
2026-11-15 之前只能靠猜，于是会出现两种很难查的错：

- 一个**以 error 收尾**的队员看起来和「干完在等验收」一模一样；
- 它名下的任务会永久挂在 `in_progress` 且保留 owner（它死前没来得及 complete / release），
  只能人肉清理；而 `wait_agent` 只会继续催你「已 claim 未交 N 条」。

现在 `list_agents` 会给这类队员挂一条诊断：

```
最近一次 turn 以错误结束（它没有正常收尾，名下任务不会自己闭环）：原因：<官方错误正文>
```

数据来源是官方 `turn/end` 事件的 `reason.kind === 'error'` 与 `reason.error.message`
——这个事实一直躺在会话日志里，之前只是没被记下来。看到这条就该去 `release` 或
`reassign` 那条任务，而不是干等一个已经不在的人。

另外两类状态**有意**保持原样，别指望它们变成 `failed`：

- `max-tokens` 收尾（撞输出上限）：挂的是另一条「该 `wake_teammate` 了」的诊断；
- 正常 `completed` 收尾：什么都不挂。

#### 调度模式下用的是谁的团队？

**用本插件的，不是官方的。** 这由 profile 的 `cordis.patch.yml` 保证：
官方的 `tool-agent-team` 行是 `disabled: true`（`tools/repair.cjs --apply` 维护），
所以官方那套同名工具根本不会注册。

即使有人把那一行重新打开，本插件的工具仍会**赢**：本插件把 11 个工具注册在
**agent 作用域**，而官方注册在**全局层**，而 `dsh-tools` 的解析规则是
「本作用域自己的注册无条件覆盖继承面」（`dsh-tools/src/index.ts:219-225`）。
所以调度模式里你看到的永远是本插件这套（角色编制、队员分工、模型/强度覆盖）。

> 遇到「Team 暂不可用」或 `tool "x" is already registered in this scope`：
> 跑一次 `node tools/repair.cjs --apply` 再重启 DSH。它负责把官方那一行关掉
> （`tools/repair.cjs` 是只读体检，带 `--apply` 才会写盘）。

同理，官方那段 `team:policy`（Team Lead 方法论）也进不来：本插件在调度模式的
preset 作用域里注册了一个**同名空段**把它盖掉（官方语义：scoped section shadows
global，`dsh-system-prompt/src/index.ts:477-483`）。

#### 关团之后，那四个名字会变回官方版本（**已决定的取舍**）

调度模式的 preset 里还启用着官方 `@deepseek-ai/dsh-tool-subagent-control`
（`presets/dispatch-mode.patch.yml:208`），它注册了四个与本插件**同名**的工具：

`list_agents` / `wait_agent` / `send_message` / `interrupt_agent`

团队开着时，本插件在更深的 agent 作用域遮蔽它们。**一旦关团卸载，官方那四个就露出来**，
而它们**同名不同义**：

| | 本插件（团队开着） | 官方（团队关闭后） |
|---|---|---|
| `list_agents` 返回 | JSON 数组，每行带 `target` | `name [status] — description` 文本行，**没有 `target`** |
| `send_message` 目标参数 | `target`（队员名） | `agent` |
| `wait_agent` 等待对象 | 团队成员的邮箱/状态 | 调用者自己的 inbox |

**这是刻意的设计，不是缺陷**：关团就断干净，不该再留着团队的四个工具，
否则「团队已关闭」和「还能用团队工具」在工具面上自相矛盾。

代价是模型可能按团队时期的字段名继续调官方那份然后失败 —— 所以
`disable_agent_team` 的返回值里会明确写出这件事，让模型知道字段变了。

> 如果你更希望「关团后仍保留本插件的四个降级版」以消除歧义，那需要改
> `lib/tools.js` 的 disable 分支与 selftest 里那条约定闸门（代码里都写了位置）。
> 当前选择是**保持断干净**。

### 典型的协作节奏

```
你说需求（可以很模糊）
  ↓
Lead 派 1–3 个 scout / researcher 去查事实
  ↓
Lead 把不依赖这些事实的问题【一次性】列成一轮 ──► 你点选提交
  ↓                                    （答案回到同一回合，会话不断）
frontier-auditor 复核有没有被跳过的分支
  ↓
你确认共享理解 ──► Lead 切写域、建任务、派 builder
  ↓
多个写域 ──► integrator 接线
  ↓
verify 走真实链路验证，高风险改动加 red-team 主动证伪
  ↓
Lead 自己复核关键结论后给你最终答案
```

### Lead 能用的工具

| 工具 | 作用 |
|---|---|
| `spawn_teammate` | 创建一个具名队员（带角色；可选覆盖模型 / 思考强度） |
| `send_message` / `broadcast_message` | 给一个 / 多个队员发消息 |
| `list_agents` / `wait_agent` / `interrupt_agent` | 看成员状态、等变化、打断某个队员 |
| `team_task_create` / `team_task_list` / `team_task_get` / `team_task_update` | 共享任务板（含写域与依赖） |
| `wake_teammate` | 队员被输出上限截断、没交报告时叫它**从断点续写** |
| `handoff_evidence` | 把一份**可复算的取证包**投给某个队员（claims + 真跑的命令与真实输出 + 日志路径 + 自己没底的地方） |
| `enable_agent_team` / `disable_agent_team` | 开启 / 关闭团队（`/team` 的模型侧入口） |

队员看到的是另一份子集：没有 `spawn_teammate` / `interrupt_agent`（只有 Lead 能创建或打断），
多一个 `report_result`（交付报告）与 `ask_lead`（中途向 Lead 提问），也没有目标与子代理工具。

`spawn_teammate` 的回执里还有 `toolSurface: { tier, runCode }`：`tier="ptc"` 表示这名队员
只有 `run_code`（批量调用开），`tier="native"` 表示全套原生工具、**没有** `run_code`
（该角色的「批量调用」是关）——这是**配置结果**，不是故障。判「队员该不该有 run_code」看这个字段，
不要按它选的 agent 预设去猜。

### `/team status`（配置页打不开时的唯一通道）

`/team status` 把已有的 runtime 状态投影成可读文本，**末行是机器可读 JSON**（人读上面几行，脚本读最后一行）：

| 输出 | 来源 |
|---|---|
| 已开启团队的会话数 | `runtime.sessionMemory()` |
| 故障 / 信息通道条数 + 最近 5 条故障 | `runtime.diagnostics()` / `runtime.notes()` |
| 缓存保活模式与命中率 | `runtime.keepaliveStats()` |
| **决策台账路径 + 写入失败次数** | `runtime.auditStatus()` |

不是新采集：配置页读的是同一份，所以命令行与页面**永远说同一件事**。
加它是因为 2026-11-30 那次安全修复（配置页路由接官方准入闸）证明「配置页可能打不开」——
准入闸判拒绝时，斜杠命令是唯一还能问状态的通道。仍然**没有** `/team off`（关闭走 `disable_agent_team` 工具，用户 2026-09-28 的明确要求）。

### 决策台账（`dispatch-agent-team-audit.jsonl`）

内存里的诊断是**环形缓冲**（50 条，溢出即丢），状态文件是**全量重写**（只反映此刻）。
所以「三小时前那次派活为什么被拒」事后拿不到 —— 这是真机排查里最痛的一条。

现在多了一份 **append-only** 台账，落在 `<DSH_HOME>/dispatch-agent-team-audit.jsonl`：

| 项 | 值 |
|---|---|
| 内容 | **只记决策点**：`dispatch-denied` / `config-conflict` / `config-saved` / `frozen-denied` / `task-denied` / `diagnostic` / `team-enabled` / `spawn-rejected` |
| 不记什么 | **不记正文**（长字符串截到 400 字符）、**不记 notes**（40+ 处高频，只会把决策点淹掉） |
| 轮转 | 5 MB × 3 份（当前 + `file.1` / `file.2`） |
| 写失败 | 只累加计数、**不抛、不递归**；计数进状态文件的 `audit.writeFailures`（写不进去必须看得见） |
| 目录 | **显式 `DSH_HOME` 优先**，否则 <DSH 主目录>（否则跑测试会在真实主目录留台账） |

### 队员之间可以直接互发消息（`handoff_evidence`）

`list_agents` 给的是**全树名单**（Lead 与队员看到的是同一份），所以落地的队员可以直接把活交给
审查的队员，不必绕回 Lead 排队。`handoff_evidence` 要求四样东西：

| 字段 | 为什么必须是它 |
|---|---|
| `claims` | 每一条都是**可独立判真假**的声称；审查者逐条裁决，不许只看总述 |
| `commands` | **真跑过的命令 + 真实输出**。只给命令 = 「我说我跑了」；只给输出 = 不知道哪来的 |
| `logs` | 只给**路径 + 一行摘要**，不贴正文 —— 审查者是另一个上下文窗口，整段日志灌进去等于烧光它的预算 |
| `concerns` | 发件人自己**最没底**的地方。这是「精准攥写修复指令」的第一手输入，比审查者自己猜准得多 |

拼错名字会被拒并列出可用队友 —— 不会被当成会话 id 混过去（官方 `resolveName` 对不含斜杠的
未知名字会原样返回，等于把「拼错」变成「成员不可用」；这条我们不用官方的那个行为）。

**「这条到底跑没跑过」由发件人自己声明：`commands[].ran`。**

```jsonc
{ "command": "node x.mjs", "output": "NODE_VERSION=v24.14.1", "ran": true }   // 真跑过，output 是真回显
{ "command": "node x.mjs", "output": "（预期值）v24.14.1", "ran": false }     // 没跑，这是占位
```

写 `ran` 之后工具**不再猜**：`ran:false` 一条不落地标出来（哪怕 output 长得像真回显）；
`ran:true` 也不会被推翻（哪怕 output 里逐字含判据词）。

**占位计数按来源拆开**（2026-12-04 第五轮真机：原来混成一个数，发件人看不出「我这份包到底几条是真空的」）：

| 字段 | 含义 | 出错的代价 |
|---|---|---|
| `declaredPlaceholders` | 发件人**自己写 `ran:false`** 的条数 | 零歧义，他说的算 |
| `guessedPlaceholders` | 没写 `ran`、工具**按文字猜**出来的占位条数 | 可能猜错，已在正文标成「这是猜的」 |
| `placeholderCommands` | 上面两者之和（占位总数） | —— |
| `guessedCommands` | 没写 `ran`、需要猜的**全部**条数（含被判真跑的） | —— |

**`logs[].path` 会做存在性检查**（2026-12-04 第五轮真机：builder-5 把一条不存在的路径放进 logs，
返回值照样 `logsSent:2`、`diagnostics:[]`，零提示，审查者按路径去读才发现是空的）。现在三态：

| `exists` | 含义 | 基准 |
|---|---|---|
| `exists` | 解析到真实文件 | 绝对路径，或相对路径 + 该条自带的**绝对** `cwd` |
| `missing` | 确定不存在 | 同上 |
| `unknown` | **判不了** | 相对路径且没给 cwd / 给了**相对** cwd —— 不是不存在，是不知以哪为基准 |

相对路径**必须**由该条自带的 `cwd` 解析；没给就判 `unknown`，**绝不回落到工具进程的 cwd**。
`cwd` 自己也**必须是绝对路径** —— 相对 cwd 与「没给 cwd」在可信度上完全等价：都定不了基准。

`cwd` 的边界形态有一整族，判错任何一种都会让基准错位（2026-12-04 第八轮，builder-5 逐条点名）：

| 形态 | 判什么 | 为什么 |
|---|---|---|
| `C:foo` | **相对**（→ `unknown`） | 最险：长得像绝对，语义是「C 盘当前目录下的 foo」，没斜杠就不是绝对 |
| `\\server\share` | 绝对（UNC） | 走 declared-cwd 分支 |
| `D:/x` | 绝对 | 正斜杠形式同样合法 |
| `D:\a\..\b` | 绝对 | 含 `..` 不影响「是否绝对」，`existsSync` 自己做归一化 |
| `  D:\x  ` | 绝对 | `cwd.trim()` 先去掉首尾空白 |
| `.` / `..` / `.probe-tmp/x` | **相对**（→ `unknown`） | 同上 |

**结论必须与进程 cwd 无关。** 这条是机器断言的，不靠人眼比输出：同一批载荷在三个
差异极大的进程 cwd 下必须给出**完全相同**的 state —— 因为该缺陷的本质就是「结论依赖进程 cwd」，
所以证据必须直接操纵这个变量。

> 这两条都是真机打回来改的，各修一轮：
>
> **第六轮**（seq=1360/1413）：上一版拿工具进程的 cwd 去猜发件人的工作目录，
> 而工具进程跑在插件安装目录、发件人跑在自己的工作区 —— 两者根本不是同一个地方。
> 结果三条 logs 里有一条**确实存在**的文件被报成 `missing`，发件人看到「3/3 条日志路径不存在」，
> 实际只有 2 条不存在。真写了日志的人被要求重写 —— 这正是「宁可判不了，也不冤判」。
>
> **第七轮**（seq=1624/1630）：只判 `cwd` 非空就往下拼，于是 `cwd: ".probe-tmp/round7"`
> 拼出的 target 仍是相对路径 → 又按进程 cwd 解析 → 又踩回同一个坑。
> 实测同一个输入：在 `<会话目录>` 下 `exists`、在插件目录下 `missing`。

返回值给出 `missingLogs` 与 `unprobedLogs` 两个计数，正文里**分开**汇总（`N 条路径不存在` /
`N 条路径判不了`）—— 审查者既能跳过空路径，也不会把「判不了」当成「没问题」。
`unknown` 的提示语还会按原因分档（没给 cwd / cwd 是相对路径 / 解析出错），
不会把「你填了相对 cwd」说成「你没填」。

**不写 `ran` 时，工具才退回按文字猜，并且会承认自己在猜**：返回值里出现 `guessedCommands`
（猜了几条）+ 一句「下次写上 ran 就没有歧义」。判据是三档结构式：强陈述（`预期回显`/`示例输出`，
位置无关）→ 第一人称（`我没有真跑`，且整段 ≤200 字符）→ 弱词（`占位`/`TODO`/`PLACEHOLDER`，
且**整段去掉标点后恰好只剩它**）。

> 这条来自 2026-12-04 的真机实测（session-0c11603e）：Lead 自己发的取证包里，
> `commands[].output` 写的是「（Lead 侧预期回显，verify 需自己重跑核对）…」——它没跑过。
> 审查者（verify）在 `report_result.unresolved` 里当场识破了，但那花掉它一整轮。

**兜底判据只认「自述」，不认「内容里恰好有这个词」。** 这一点被真机打过两次脸。三档是：

| 档 | 认什么 | 为什么不更宽 |
|---|---|---|
| 强陈述 | `预期回显` / `预期输出` / `示例输出` | 它们本身就是「没跑」的断言，出现在哪都算 |
| 第一人称 | `我没有真跑` 这类，且**整段 ≤200 字符** | 长文里的「我没有真跑」可能是在叙述别人的事或引用旧报告 |
| 弱词 | `占位` / `TODO` / `PLACEHOLDER` / `示意` / `待补`，且**整段去掉标点后恰好只剩它** | 这些是普通词汇：grep 命中源码注释、`git log` 带 PLACEHOLDER、文档写「待补充」都不是自述 |

取舍方向是**宁可漏判，也不误判**：误判会让真跑过的人被要求重跑一轮，漏判最坏只是审查者多问一句。
已知且故意接受的漏判：`TODO 等它跑完再填`（弱词后面跟了别的内容，就不再是「整段只剩它」）。

> 但**根治不在这套判据里**：只要还是要猜，就还会漏判。根治是 `ran` —— 那是发件人自己知道的事。
> 下面这段是「没写 ran 时」的兜底判据被真机证伪两轮的记录，留着是为了说明它为什么只配当兜底：
>
> 第一版纯子串匹配，Lead 发真回显包时报
> `placeholderCommands: 2/3`；第二版加「自述语境」，仍误判 2 条（回显里天然有「需自己重跑」
> ——那是本插件自己的源码注释；以及「TODO」恰好与「这条」同行）。第三版才改成结构判据，
> 16 条真实回显 0 误判、17 条真实/构造占位 0 漏判（两轮会话全部 handoff 载荷重放）。

**两档呈现都能用**（2026-12-04 实测，不是推测）：同一场验收里 builder 是原生档
（164 个工具，直接调 `handoff_evidence`），verify 是 ptc 档（工具面只有 `run_code`）。
ptc 档下 `handoff_evidence` **在程序里 `await tools.handoff_evidence({...})` 调用成功**
（实测 2 次调用、0 次报错），所以「批量调用」开关开着也能互发取证包。

---

## 工作区（团队拓扑可视化）

会话顶栏点「智能体团队」打开成员面板 → 「进入工作区」。

画布上每个方块是一个真实成员，数据全部来自**你自己的会话日志与团队域服务**，不是演示数字：

- **列 = 真实依赖深度**：Lead 在最左；只读别人产出的在左列；互相读写的成员被收进
  虚线「协作核」容器（点容器或顶栏「展开协作核」摊开看内部关系）。
- **线 = 真实关系**：
  - 蓝虚线 = Lead 正在派活（流光 Lead → 队员）
  - 绿实线 = 该队员已向 Lead 交付（流光 队员 → Lead）
  - 紫线 = 承接关系，即「A 写的文件被 B 读了」（越粗共享文件越多）
- **右上角状态角标 = 此刻在干嘛**（2026-11-12 加）：`思考中`（蓝，三点跳动）／`回复中`
  （绿，三点更快）／`调用 ops_bash`（紫，光圈扩散）／`重试中`（琥珀，转圈，悬停看失败码）／
  `压缩上下文`（灰，光圈）。五种全部来自**事件事实**，不是推测：回合结束后角标消失，
  死掉的会话不会留下一个假的「正在调用」。悬停整张卡片看「此刻在做 X（已持续 Y）」；
  名字与角标争宽度时名字先省略（角标保留工具名 —— 那才是这一格的信息量）。
- **方块内容**：TODO（完成/进行中/总数）、模型、输出/缓存 token、缓存命中率、运行时长、
  输出速度（TPS）、上下文占用圆环、**档位分段条**（两枚色段 = 该队员的 agent 预设族 +
  呈现档：空心段 = 跟随 Lead；整行悬停看确切说明）。
- **底栏**：全队总 token、整体缓存命中率、平均 TPS、承接关系数。
- **点任意方块**弹出该成员的详情浮窗（指标 + 实时对话 + 提问回答）。
- 顶栏可开关流光 / 弱关系、缩放、适配窗口。`Esc` 退出。

### 浮窗与官方聊天界面等价

不是「另做一套再想办法同步」：

- **实时**：浮窗吃的是官方对话自己在用的那份事件窗口，所以思考、正文、工具调用
  都是**一个 token 一个 token 长出来**的，与你在官方界面看到的同帧；这一步结算后
  由宿主的正式对话行接管（按 callId 与 (turn, step) 去重，不会显示两遍）。
- **回答提问**：弹窗里点「提交回答」调的是**官方那张提问卡自己的** `answer()`，
  与你在聊天界面点提交是同一个方法、同一个对象 —— 阻塞中的那次提问当场拿到答案、
  官方卡片自己关闭。**不是**把答案拼成一条消息插进对话。
- 答案批次的形状照抄官方 `submitDrafts`（没填自定义时 `custom` 键**不出现**）：
  写成 `custom: undefined` 会被网关的 lossless-JSON 校验拒掉，那次提问会当场
  以 isError 结算。而官方 `answer()` 永远 resolve、不回报失败，所以弹窗**另外去查
  这次工具调用的结算结果**，只有确认被接受了才说「已回答」；查出来是死的就如实报错。
- 拿不到这套对象层时（宿主版本不对 / 该会话没有活体对象）自动退回「轮询会话日志」，
  功能不丢，只是不再逐 token 实时，并且会如实说明答案只是投递。

### 任务板浮窗 + DAG 聚焦

悬停底栏的任务分段条，浮窗列出每条任务的状态 / 标题 / 归属与关联报告摘要，
每行尾注 `← 依赖任务`（blockedBy 前驱）。

**点一行** = 聚焦它的完整上下游依赖链（链上主色高亮、链外淡出，标题行给出相关条数）；
再点一次或 `Esc` 取消。

### 加载与空是两种态

打开工作区时，画布（队员卡）、底栏（任务板）、浮窗对话（队员报告流）三处
先显示呼吸骨架占位；数据读到后换成真实内容 —— 确认「什么都没有」时才显示空态文案。

如果**首轮就读取失败**（例如宿主正忙），画布上给的是**红字 + 一个「重试」按钮**，
而不是一屏没有任何出路的错误。不点也会自愈：轮询链会继续自动重试。

### 性能

画布用**自适应刷新**：团队在变化时约 1.2 秒一轮，稳定后退回 5 秒一轮（数据没变不重绘，
流光动画与悬停提示都不会被打断）。

宿主侧对会话日志做了**共享快照**：统计、正文、以及「沿 parentSession 上溯」三条路径
共用同一份解码结果，同一份日志在一个刷新周期内只解压一次。

---

## ops 工具（可选插件 dsh-ops，原生链接）

[dsh-ops](https://github.com/T-Auto/dsh-ops) 是另一个插件：用 Rust 实现的文件检索、后台任务与批量操作，
比宿主同名工具更快、输出更省 token。**本插件不内嵌它、也不依赖它** —— 两个插件各自安装、各自启用；
检测到它在场时，队员**不需要任何配置**就直接看得到它的工具，并额外收到一段简短的使用指引。

分工要说准（实测，别当成「全都一样」）。**dsh-ops 的呈现方式随版本变过**，两代都要认清：

- **0.3.x（旧）**：`file` 组件的工具注册在全局层，Lead 与每个队员都直接看得到；
  `shell` / `background` / `PTC 增强` 注册在**各 agent 自己的作用域**上，各有一道门。
- **0.5.x**：改成「一条预设一档」的 **mode 行族**（`dsh-ops-mode-*` + `dsh-ops-discovery`），
  并且把 file 工具从「全部常驻」改成 **按需加载**：native 档常驻的只有 `ops_read_files`，
  其余（grep / glob / replace / diff / stat / copy / move / remove / read_pdf / read_docx / read_table …）
  要先经 `ops_discover_tools` 选中才在下一步出现；纯 PTC 档常驻的是 `ops_inspect_local_file` 与 `ops_result`，
  其余在 `run_code` 程序里通过 `ops_load_sdk` 加载。
  **所以新版里「工具清单里没有 `ops_grep`」是设计，不是没装好** —— 这是最容易误判的一条。

| dsh-ops 组件 | 队员拿到什么 |
|---|---|
| file | 常驻：`ops_read_files`（0.5.x）/ 整套 `ops_*` 文件工具（0.3.x）。其余按需：`ops_discover_tools` 选中后于下一步出现 |
| background | `ops_run_background` / `ops_job_output` / `ops_job_list` / `ops_job_kill`（需会话处于完全访问）。**0.3.2 起该组件已被 dsh-ops 整体移除** |
| shell | `ops_bash`（一次性 POSIX 命令）+ 把命令执行器换成随包 PowerShell 7 |
| discovery（0.5.x 新增） | `ops_discover_tools` —— file 工具的按需激活入口，native 档才有 |
| PTC 增强 | `ops_batch` / `ops_result`（+ 0.5.x 的 `ops_load_sdk`）—— **仅纯 PTC 档队员** |

三点如实说明：

1. **`ops_batch`/`ops_result` 要纯 PTC 档才有**：本包**不改 dsh-ops 一行源码**，用已有的配置就能拿到 ——
   把该角色的**预设设为 `ptc`** 并**打开它的「批量调用」开关**。注意方向：2026-10-21 起这个开关的语义是
   「**开 = 钉 ptc 档 / 关 = 钉 native 档**」（宿主已删掉 both 档）。所以「关掉批量」恰恰会把它变成原生档。
2. **没装 dsh-ops 的用户零影响**：不注册任何提示词、不多一个字节，插件页也不会出现 ops 组件。
3. **状态可查**：`~/.dsh/dispatch-agent-team-status.json` 的 `opsIntegration` 字段记录组件的挂载事实、
   当前可见的 `ops_*` 清单，以及一句点名的修法。

想确认这套链接在你机器上真的通了（**不用重启 DSH**）：

```bash
node tools/ops-mount-check.mjs
```

它挂真 dsh-ops 组件与真宿主注册表跑一遍，四段各自独立：A 交付态、B 负对照、
C 后台任务、D shell 通道。判定是三值的（true / false / 跳过）。

---

## 维护

改完代码、以及每次官方升级 DSH 之后，建议跑一遍（全部只读）：

```bash
node tools/selftest.cjs           # 纯逻辑回归（零 dsh 依赖）
node tools/drift-check.cjs        # 官方实现假设校验（升级后必跑）
node tools/integration-test.cjs   # 真链路集成测试
node tools/client-smoke-test.cjs  # 浏览器半渲染冒烟
node tools/taskboard-render.cjs   # 共享任务板：真实会话数据 + 真实渲染源码
node tools/live-activity-e2e.cjs  # 画布角标实时：真实折叠源码 + 官方 transient 形状
node tools/workspace-cards.cjs    # 卡片/抽屉/任务板/底栏：真源码 + DOM 替身 + 冷日志年龄语义
node tools/repair.cjs             # 安装状态体检（bundles / junction / 文件齐全）
```

后三条是「**不是字符串断言**」的行为闸门：它们按花括号配平切出 `lib/client.js` 里
对应函数的**真实源码**，喂一个极小 DOM 替身跑一遍。

* `taskboard-render.cjs` —— `wsTaskBoard`；数据取真实会话的 `team/task` 事件
  （默认 `session-89e330f4…`，可用 `--session <id>` 换）。
* `workspace-cards.cjs` —— `wsNodeCard` / `wsUpdateCard` / `wsSyncDrawerAct` /
  `wsTaskBoard` / `wsStatusbar` / `wsSplitOf` 六个函数，加上宿主半的
  `readSessionEvents` / `readConversationTail`（验 `snapshotAgeMs` 量的是**快照年龄**
  而不是调用时刻 —— 那个语义差异是字符串断言永远抓不到的）。

理由：前四道门只能证明「这行代码在」，证明不了「它画得出东西」——一个 undefined
引用、一个把 `textContent` 当 `innerHTML` 用的写法、一个把分子分母写反的百分比，
四道门全是绿的。**这条理由有实测数字**：2026-12-07 那一批 13 条前端改动第一次跑
变异测试时有 **13 条漏杀**，全部是「字符还在、逻辑已错」；补上行为闸门后 35/35 全杀。

> 除 `client-smoke-test`、`taskboard-render` 与 `workspace-cards` 外，其余脚本都需要先有
> 安装期那个依赖 junction（也就是跑过 `repair.cjs --apply`），否则会报
> `ERR_MODULE_NOT_FOUND` —— 那是「还没装好」，不是插件坏了。

还有几个只读探针，排查问题时很有用：

```bash
node tools/session-probe.cjs --tools --session <会话子串>   # 会话里团队工具面的真实增删
node tools/asar-probe.cjs --grep "<字符串>" --list "dsh-llm/lib"  # 官方安装包里到底有没有这个东西
node tools/cache-prefix-audit.cjs                          # 缓存命中率：实读 + 前缀复用模型
node tools/cache-prefix-audit.cjs --all --tail 200          # 连非本插件的会话一起看
node tools/ops-mount-check.mjs                             # dsh-ops 四组件挂载（不用重启）
```

**要用真实会话验收？** 上面这些是"机器能自己跑的体检"，证明"代码没坏"；
它们**不能**证明"换个真实会话还能用"。后者看 [`VERIFY.md`](./VERIFY.md)：
它写了必须重启什么、两档工具面各是什么、一段覆盖全部关键路径的验收提示词、
以及每条通过/失败分别意味着什么。

### 2026-12-14 第四轮真机（session-d710ceb7）修复

| 现象 | 根因 | 修法 |
|---|---|---|
| 队员**每一轮**的第一次工具调用报 `unknown tool "X"`，原样重试就成功 | `ctx.plugin(registry)` 走 cordis fiber，`setRoot` 落在 `ToolStep.capture()`（`dsh-agent-loop:713`）之后；`execute()` 用 `===` 比对快照里的 entry（`dsh-tools:837`），整步判 UNKNOWN_TOOL | 改成同步 `tools.setRoot()` / `PtcToolRegistry.mountRoot()`；turn 内重装只补缺的工具，不拆已有 root、不做预设重绑 |
| `report_result` 的 `completed` 能带着「每一项都阻止验收」的未决项通过 | 校验层只拦「没跑验收」的措辞，没拦 status 与 unresolved 的语义矛盾 | `completed` + 非空 `unresolved` 直接拒，要求改成 `blocked` / `needs_decision` |
| 任务板拒绝 owner 时，「现在能用的是」只列前 8 个，本轮在用的成员被 `…` 吃掉 | 名单截断（名册按创建顺序排，新成员在最后） | 24 个以内完整列出；更多才折叠，并给出总数与 `list_agents` |
| spawn 回执只写模型路由，没写「这名队员到底有没有 `run_code`」 | 回执缺字段，验收探针只能按预设猜 | 新增 `toolSurface: {tier, runCode}`，native / ptc 各补一条明说档位的诊断 |

### 2026-12-14 第五轮真机（session-d710ceb7 第 6 轮）修复

| 现象 | 根因 | 修法 |
|---|---|---|
| 队员**每轮**的第一次工具调用报 `unknown tool "X"`（四轮一直存在） | 同步挂载已在第四轮修好；本轮真机证实**已消失**（builder-p5 首个 `pwsh`、verify-p5 每轮首个 `run_code` 全成功） | 保持 |
| **作者自证覆盖了别人的独立否决**：`task-4` 先被 tester-p5 判 `rejected`，随后作者自己交一份带 `accepted` 的报告，状态文件最后一句话变成 `task-4 → self-claimed`，看起来像否决被推翻 | `verdictReport` 只做「自证降级」，**没有挡住「自证改写已有独立判定」**；且判定落在**同一条**记录上，`row !== entry` 的判据会整个跳过 | 同一目标（同 taskId；无 taskId 时同作者）上已有独立判定时，自证**拒绝落账**并说明「要改结论必须由别人重判」；独立判定之间仍可覆盖 |
| **删掉未决项就能通过**：completed 报告因 `unresolved` 里有「run_code 不存在」被拒，下一次把这条删掉就过了 | 校验只能看文本，「删掉」与「解决」不可区分 | 记下「最近一次被拒的那份入参」，下一次通过时若未决项**从 N 降到 0** 且 `evidence`/`acceptance` 里**没有那条的关键片段**，返回值里给一条显式诊断 —— 不抛错（删未决项不是伪造证据），但沉默会让「删掉 = 通过」成为捷径 |
| **自报为空的未决项被当成阻止验收**：`unresolved: ["无。备注（非阻塞）：…"]` 被拒 | 判据只看条数 | `无` / `无。…` / `none` / `N/A` / `不适用` 视为自报为空；`无风险…` / `无误…` 这类不紧跟分隔符的仍按真未决项拦 |
| 状态文件 `notes` 被安装回执刷屏：34 条里 20 条是同一名队员的三行重复 4 次 | 官方在 turn 边界重建队员作用域 → 重新 `installMember`，回执原样重写 | 同一名队员 + 同一条原文只落一次；装档真的变了（native→ptc）原文也变，照样各记一条 |

### 改动后的生效方式

| 改动 | 生效方式 |
|---|---|
| `lib/*.js`（宿主半） | **重启 DSH** |
| `lib/client.js`（浏览器半） | 刷新页面即可 |
| `presets/*.patch.yml`、`cordis.patch.yml` | 重新加载插件后生效 |

如果源码目录与桌面端实际加载的那份是两个目录，改完要同步一次：

```bash
node tools/sync-to-dsh.cjs          # --dry-run 只看差异
```

### 分支约定

**日常改动一律在 `dev`，提交后推 `origin/dev`；攒一批再合并进 `main`。**

`main` 是仓库默认分支，也是「已发布」的那一份。为什么必须定期合：GitHub 贡献图
**只统计默认分支可达的提交** —— 实测那 17 个提交只推了 dev 时图上当天是 0，
合并进 main 后同一格变成 17。

合并的做法：

1. `git merge-tree --write-tree origin/main origin/dev` 先干跑，确认零冲突；
2. **用临时 worktree 操作**（`git worktree add <tmp> --detach origin/main`），不要在正在运行的
   插件目录里 checkout —— 那个目录是桌面端实际加载的 junction，切分支会当场改变插件代码；
3. `git merge --no-ff origin/dev`（保留合并提交）；
4. 核对 `git diff --stat HEAD origin/dev` 为空，再 `git push origin HEAD:main`；
5. `git worktree remove <tmp>`，确认插件目录仍在 `dev` 且工作树干净。

---

## 卸载

```bash
node tools/install.cjs --uninstall          # 推荐：走官方 CLI（先退出桌面端）
```

- 界面卸载：插件 → 已安装 → 调度模式智能体团队 → 卸载。
- 卸载后把推理模式选择器里的默认 preset 换回你原来的那个。
- 界面卸载或应急摘除**不会**自动回收 profile 层那段托管块（`tool-agent-team: disabled` +
  `agent-team` 容量覆盖），需要自己补一次：`node tools/repair.cjs --revert`（幂等）。
- 角色配置与会话记忆文件会留在 `~/.dsh/` 下，可以手动删。
- DSH 起不来时的应急路径：`node tools/emergency-disable.cjs`（把本插件从 bundles 里摘掉）。

---

## 要求

| 项 | 要求 |
|---|---|
| DSH 桌面端 | 0.2.0-rc.2 或更新（更早的版本请先跑 `node tools/drift-check.cjs` 看兼容性） |
| Node.js | ≥ 18 |
| 官方 bundle | 需要 `@deepseek-ai/dsh-base` 与 `@deepseek-ai/dsh-web-app`（任何 profile 的基线两层，通常本来就在）。**rc.3 起不再需要** `@deepseek-ai/dsh-experimental-agent-team-profile` —— 那个可选 bundle 已被官方删除，`agent-team` / `tool-agent-team` 两行改由 `dsh-base` 的 `insert` 提供，`ui-agent-team` 由 `dsh-web-app` 提供 |
| 可选：dsh-ops | 装了并启用后，Lead 与每个队员自动获得它的文件检索能力。**不装也完全能用**，本插件不依赖它 |

---

## 兼容性（DSH 0.3.0-rc.1 起）

**当前版本 1.3.0-rc.11 声明支持 0.3.0-rc.1 / 0.3.0-rc.2**（`engines.dsh = ^0.3.0-rc.1`）。
0.2.2 时代的 `^0.2.0-rc.2 || ^0.2.2-rc.4` 已撤下：0.3 换了工具呈现档的载体，
旧声明会让安装器把新插件判成不兼容、或更糟 —— 装上去之后静默跑在半失效状态。

rc.2 是**非破坏性**更新：本插件的官方耦合面（`drift-check` 的 107 条假设）与真链路
（`integration --host asar` 296 条）在 rc.2 的 `app.asar` 上逐条重跑通过，无需改代码。
升级到新的 0.3.0-rc.x 之后，建议固定跑这两条确认是否仍成立：

```bash
node tools/drift-check.cjs
node tools/integration-test.cjs --host asar
```

### 0.3.0-rc.1 改了什么（本轮适配）

| 官方变化 | 影响 | 本插件的应对 |
|---|---|---|
| 工具呈现档载体：`presentAs` → **`tool-executor-*`** → **`tool-registry-*`** | 旧包名 `dsh-tool-executor-*` 在 0.3 的 asar 里**零命中** → 预热必然失败 → 批量调用开关「拨了没反应」 | `lib/runtime.js` 的 `REGISTRY_PACKAGES` 候选表：新名优先、旧名兜底；命中包名进诊断 |
| 每作用域只准一个 root registry（`setRoot`） | 同一层重复挂会抛 `Only one root tool registry…` | 挂之前先判这一层有没有；撞了分开措辞 |
| PTC registry 的 `inject` 含 `systemPrompt` | 作用域看不到它就**不激活**，挂了也是空壳 | `declareMemberMode` 加 systemPrompt 守卫 |
| 会话状态搬到独立服务 `uiSession.sessionStatus` | 仍读 `ui.sessionStatus` 会**静默**取不到提问卡 | `bridgeSessionStatus()` 两代都试 + 写进 `exports.inject` |
| `data-subagent-section-header` 已删 | 入口按钮定位退到面板根（不崩但位置不对） | 降级链：旧标记 → `[role=tree]` 父节点 → 面板根 |
| 官方 `tool.title.code` = 「源代码」/`Source code` | 工具行标签差一个词 | `lib/graph.js` 两张表同步 |
| `ToolsService.view()` / `selectExecutor` 已删 | 测试读不到工具面 | 测试改走 `getAll(scope)` + PTC `bindings(scope)` |
| Node 最低 24.22.3 | 旧 `>=18` 掩盖真实前提 | `engines.node` 已改 |

### 0.2.2-rc.3 时代的历史变更（仍适用）

rc.3 还对官方 Agent Teams 做过一次大改：**队员就是 subagent**。下表留作追溯，
其中的包名判据已由 `tools/drift-check.cjs` 的别名表统一处理（新名优先、旧名兜底）。

| 官方变化（rc.3） | 影响 | 本插件的应对 |
|---|---|---|
| 包名 `dsh-experimental-*` → `dsh-*` | 旧名在 asar 里 0 命中 | `tools/drift-check.cjs` 加别名表，先试新名再退回旧名 |
| `agentTeams` 构造函数**拒绝** `maxMembers` / `maxMessageBytes` / `disposalTimeoutMs` | 写了就抛 `TEAM_INVALID_CONFIG`，域服务不注册，**输入框开关消失** | 托管块只写 `maxTasks`；加了反向闸门，任何一处写回这三个键都会红 |
| `agentTeams.listMembers` / `tryMembership` / `spawnTeammate` / `waitForChange` **已删除** | 成员枚举、通信、中断全部失效 | `lib/member-rows.js` + `lib/team-api.js`：rc.3 走 `ctx.subagents`（`rootOf` / `listDescendants` / `startActivation` / `sendMessage` / `interrupt`），rc.2 走旧路，形状统一 |
| `team/member` + `team/message*` 事件**已删除** | 工作区画布的成员节点与派活边会变 0 | 判据改钉现行的 `team/task` + `team/mode`；派活边靠 `SPAWN_TOOLS` 与 task `ownerId` |
| `spawn_teammate` **已删除**；`send_message` 的 `agent_id` 改成 `agent` | 官方九个名字不再一一对应 | 插件自己提供 `spawn_teammate`；`target` / `agent_id` 两种写法都收 |
| 队员名正则 `^[a-z0-9]+…`（≤64）→ `^[a-z][a-z0-9-]{0,31}$` + 排除 `lead` | 旧规则会造出官方拒绝的名字 | `lib/roster.js` 逐字对齐 rc.3 |
| 输入框团队开关的触发器 `data-team-action` **已删除**，成员浏览搬到 `dsh-client-ui-subagent` | 工作区入口按钮会静默消失 | 入口注入同时支持 rc.2 的 `data-team-*` 与 rc.3 的 `data-subagent-*` 两套标记 |
| `team:policy` 段 | 官方 Team Lead 方法论若进来会与调度模式的 playbook 打架 | preset 作用域同名空段遮蔽；今天更主要靠 profile 层关掉官方工具行（见下文实况说明） |

自检命令（改完 DSH 版本后先跑）：

```bash
node tools/drift-check.cjs    # 官方实现与本插件假设的逐条对账，应当 106/106
node tools/selftest.cjs       # 纯逻辑与文档一致性，应当 152/152
node tools/integration-test.cjs
node tools/client-smoke-test.cjs
```

---

## 开发者文档

| 文件 | 什么时候读 |
|---|---|
| [`INTERFACES.md`](./INTERFACES.md) | **改代码之前必读**。实现契约、精确 API 签名、官方行为实测记录（`agent/request` waterfall 形状、`ctx.webServer.register`、`plugins.bundle.config` 槽位契约），以及一份逐条标注「原文哪里错了」的勘误表 |
| [`VERIFY.md`](./VERIFY.md) | **改完之后怎么证明它真的能用**。先决条件（含"必须重启"）、两档工具面、验收提示词、判过标准 |

---

## 许可

MIT
