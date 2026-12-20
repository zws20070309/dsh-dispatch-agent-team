# 接口冻结文档（v1）—— 实现者必须严格遵守

> **注意：时效性（2026-09-28 修订）**：本文件冻结于 2026-09-27 17:35，代码在 2026-09-28 01:4x 做过一次
> 整体改造（12 角色 / 共享队员卡 / 队员工具收窄 / 配置页 revision CAS）。**下面 §0.1 是勘误表：
> 凡与勘误表冲突，一律以 `lib/` 现行代码与勘误表为准。** 各被否证的章节内也加了行内提示。
> 未列入勘误表的条目（例如 webServer / dsh-commands / dsh-llm / `plugins.bundle.config` 槽位 /
> `agent/request` payload 形状）已逐条复核过，仍然有效。

本文件由 Lead 冻结。**不要修改本文件，也不要修改已存在的 `lib/roster.js` / `lib/playbook.js` /
`package.json` / `cordis.patch.yml` / `presets/*.yml`**。需要接口变更时向 `lead` 发消息。

## 0.1 勘误表（2026-09-28 起；44 条，全部有 `file:line` 依据）

| # | 本文档原文位置 | 现在的真相 |
|---|---|---|
| 1 | §0:18-19「可以直接 import 的只有 dsh-tools 与 dsh-experimental-agent-team」 | `lib/tools.js:$ln-34` 允许的静态 import **只剩** `@deepseek-ai/dsh-tools` 与 `./` 内部模块；`TeamTaskId` 已本地实现，不再 import 官方包 |
| 2 | §0:9-11 的 0.1.5/0.1.7 判断 | **正确**，但要补一条：从插件目录 `import.meta.resolve('@deepseek-ai/dsh-llm')` **是成功的**（解析到全局 CLI 的 0.1.5 副本），失败模式不是 `ERR_MODULE_NOT_FOUND` 而是**静默绑到另一份模块实例**。所以「不要 import」这条结论仍成立，理由要按这句写 |
| 3 | §1:28 的 `ROLES` 与 §1 导出清单 | 现在是 **12 个角色**（`lib/roster.js:29-198`），并按工作流阶段排序；另新增 7 个导出：`TEAM_TOOL_NAMES` / `LEAD_ONLY_TEAM_TOOL_NAMES` / `MEMBER_TEAM_TOOL_NAMES` / `TEAMMATE_TOOL_DENY` / `TEAMMATE_SECTION_MUTES` / `LEAD_TEAM_TOOL_NAMES`（Lead 的完整工具名单 = 官方九个 + `wake_teammate`）/ `WAKE_TOOL_NAME`（2026-10-01 新增，见第 38 条） |
| 4 | §2:45 `teammateCard(roleId)` | **该 API 已删除**。现在是与角色无关的常量 `TEAMMATE_CARD`（`lib/playbook.js`）+ 角色简报 `teammateBrief(roleId, name)`（走 Lead 派活提示词）。理由见 MAINTAINER-NOTES.md §4.5 |
| 5 | §3:56「所有函数都接受宿主 ctx 作为第一个参数」 | 与同段签名自相矛盾：`peekConfig()` / `isEnabled(agent)` / `status(agent)` / `peekRevision()` 都不收 ctx |
| 6 | §3.1:80/85 策略段与队员卡段 `order: 60` | **代码是 600**（`lib/runtime.js` 的 `TEAM_POLICY_ORDER` / `TEAMMATE_CARD_ORDER`），官方槽位 `TEAM_POLICY = 600`（dsh-system-prompt `SECTION_ORDERS`）。按 60 实现会把两段插到错误位置 |
| 7 | §3.1「顺序固定」清单 | 队员侧现在多了三步：**清空工具用法段**（`muteToolSections`）、**收窄继承面工具**（`restrictTeammateTools`）、**只注册队员子集团队工具**（`MEMBER_TEAM_TOOL_NAMES`） |
| 8 | §3.1:81/86 + §4:135/167-168「队员也是九个团队工具」 | 队员有 **10 个**（九个减去 `spawn_teammate` / `interrupt_agent`，再加队员专用的 `report_result` 与 `ask_lead`，以及两侧都有的 `handoff_evidence`），见 `MEMBER_TEAM_TOOL_NAMES` |
| 9 | §3.2:100-107、319-325「监听器必须写成」 | 现行实现多两件事：本次 spawn 的**显式路由钉** `spawnRoutes`，以及**只有模型真的广告该档位才写** `reasoningEffort`（`effortAdvertised`） |
| 10 | §3.3:120-122「`prepareDocument()` 取 dirname 即 DSH 主目录」 | **错**。`prepareDocument()` 返回的是 **profile 的 patch 路径**；现行实现按 `<home>/profiles/<profile>/<file>` 剥三段，再用 `<候选>/profiles` 是否为目录确认（`lib/runtime.js` 的 `resolveDshHome`） |
| 11 | §4:164「identity prefix 照抄官方英文」 | 已整体替换为中文 `teammateBrief`（`lib/playbook.js`），并且把角色简报拼在 Lead 写的任务正文**之前** |
| 12 | §4:169-170「`TeamTaskId` 从官方包 import」 | 已本地实现（`lib/tools.js`），drift-check 会持续校验官方是否仍是恒等函数 |
| 13 | §4:182 `teamToolDefinitions({runtime, agentTeams, config})` | 多一个可选 `include`（工具名单子集），队员侧用它过滤 |
| 14 | §4:184 `TEAM_TOOL_NAMES` 定义在 tools.js | 真值已搬到**零 dsh 依赖**的 `lib/roster.js`（这样 selftest / drift-check 能直接读），`lib/tools.js` 只做转发 |
| 15 | §5:191 `inject = ['systemPrompt','commands','tools','agents','agentTeams']` | **代码是 `['systemPrompt']`**（`lib/preset.js`）。多声明会让「那条可在插件页被关掉」变成整个 preset 半不 apply |
| 16 | §4:172 + §5.2:211-217 + §5.3:248「命令与开关工具注册在 preset scope」 | **本条已于 2026-10-29 作废，以第 20 条为准**（原文这里写的是「它们现在注册在宿主平面、由 lib/index.js 调用 registerControls」，那是 2026-09-28 那次**越界**的写法，当天就被否证）。现行代码：`lib/preset.js` 的 `apply()` 用 `ctx.inject(['commands','tools'], cb)` 调 `registerControls(scoped)`，`lib/index.js` **不 import** preset.js 也不碰命令/工具注册（源码注释与 `tools/drift-check.cjs` 的控制面作用域闸门都钉着这条）。仍然成立的那半句：在 preset 子树里**发布服务**（ctx.provide / ctx.set）会让整份 preset 判成 broken——但「注册命令/工具」不属于发布服务。详见第 20 条与第 27 条 |
| 17 | §6:258 `exports.inject = ['slots']` | 现在是 `['slots','locale']`；§6:275 签名里的 `subject` 不存在（官方只给 `plugins.detail.*` 传 subject）；§6:291 的 `N/7` 现在是 `N/12`（动态 `roles.length`） |
| 18 | §6:279-290 ops 响应形状 | `get` 现在额外返回 `revision` / `diagnostics`；`set` 支持 **revision CAS**（不一致时 `{ok:false, conflict:true, revision}`）；`reset` 也返回 `revision`。只按本文档实现客户端会丢掉乐观并发保护 |
| 19 | §5:191 / §5.2 / §5.3「控制面取服务的方式」 | **2026-09-28 的真实故障**：cordis 的 ctx 属性访问要求服务在**本 fiber 的 inject 列表**里，而宿主平面的 `commands` / `tools` 是**兄弟 fiber**（`dsh-base/cordis.patch.yml:286` / `:461`）提供的 → `ctx.commands` 抛 `cannot get property "commands" without inject`，异常被 try/catch 吞成一条 warn，于是插件正常加载、配置页正常，但 **`/team` 与两个开关工具全部消失**。现行写法：`lib/preset.js` 用 `ctx.inject(['commands','tools'], cb)` + `serviceOf(ctx, name)`（优先 `ctx.get`）。对照物：mcp-manager 把所有服务都写进了 inject（`lib/index.js:17`）。详见 README §8.3 |
| 20 | §5.2 / §5.3「命令与开关工具注册在 preset scope」+ 命令清单 | **用户 2026-09-28 划的边界，现已落地**：控制面**必须**注册在调度模式的 preset 子树（`lib/preset.js` 的 `apply`）——「在哪个作用域 `register` 就注册进哪个层」：preset 层 = 只有该 preset 的会话可见；宿主平面 = 全局层 = **所有 preset 都能看到**（这正是当时的越界：极简灰度也能调 `/team`）。`lib/index.js` **不再**注册任何控制面。命令只剩 **`/team`**，**`/team-off` 已删除**（关闭团队走 `disable_agent_team` 工具）。另加运行时断言 `assertDispatchPreset`（`lib/runtime.js`）：`enable()` 读 `agentPresets.composedPreset(agent.ctx)`，不是 `dispatch-mode` 就拒绝并给出可执行提示 |
| 21 | §0:53-57「判据以 0.1.7 的解包物为准」 | 桌面端已升级：`app.asar` 根包是 **`@deepseek-ai/dsh-desktop@0.2.0-rc.1`**，运行时 **`@deepseek-ai/dsh-desktop-runtime@0.2.0-rc.1`**（不再是 0.1.7-rc.2）。本文档里 0.1.7 的行号是**取证快照**（写这些行时跑的确实是 0.1.7-rc.2），现行判据是 0.2.0-rc.1 的 `app.asar`；`tools/drift-check.cjs` 开头会把**宿主版本**与**插件依赖（junction）版本**一起打出来。2026-09-28 对着 0.2.0-rc.1 逐条复核：官方 agent-team 三包与三行 id、九个工具名、域服务全部被调用方法、`agent/request` waterfall、`ctx.llm` 三方法、命令名正则、`plugins.bundle.config` 槽位、`restrict` 语义、`TeamTaskId` 恒等性 **全部未变**（drift-check 29/29）；新增两条闸门见第 22、23 条 |
| 22 | §0:59-64「`defineTool` 在 0.1.5/0.1.7 都接受我们的形状」 | 补一条**跨版本耦合**事实：本插件静态 import 解析到的仍是 junction 那份 **0.1.5-rc.2**（`<npm 全局目录>\...\node_modules\@deepseek-ai\dsh-tools`），而宿主是 **0.2.0-rc.1**。两份 `defineTool` 逐句比对结论：0.2.0 只多 `projectContent` / `deferLoading`（我们都没用），`parameters` / `output.render` / `execute` / `ToolArgsError` 校验逐句相同 → **今天不丢功能**；但这是**静默**耦合（旧实现编译工具对象，新宿主消费）。新增闸门：drift-check 逐个断言这 8 个依赖字段在**两份源码**里都存在，任一份少了就 FAIL |
| 23 | §0.1 第 18 条（§6:279-290 ops 响应形状） | `get` 现在把**故障**与**信息**分成两条通道：`diagnostics`（真故障 → 页面渲染成「配置文件可能有问题」的红色告警）与 `notes`（正常事实：DSH 主目录、配置文件路径、控制面注册结果、团队开/关回执、安装回执）。同两份也落进状态文件（`dispatch-agent-team-status.json` 的 `diagnostics` / `notes`）。为什么必须分开：把「一切正常」的事实写进故障通道，页面就会在**没有任何问题**的时候常驻一条红色告警（用户 2026-09-28 的截图，见 README §8.4） |
| 24 | §0.1 第 10 条（§3.3`resolveDshHome`） | 定位 DSH 主目录 / 配置文件路径的两个函数原先有 **check-then-act 竞态**：判断（`state.home !== undefined`）在 `await settings.prepareDocument()` **之前**，赋值在 await **之后**；而宿主启动时 `apply()` 会 fire-and-forget 地同时起两条路径（`lib/index.js:282` 的 `loadConfig` 与 `lib/index.js:336→:369` 的 `getConfigPath`），第二个调用者从同一个窗口挤进来把同一次定位重算并重记一遍 → 截图里「主目录 ×2 + 配置文件 ×2」。现行实现把「进行中的那一次」用 promise 缓存（`homePromise` / `configPathPromise`），并发调用共享同一次；回归测试用**独立模块实例**在 `tools/integration-test.cjs` 复现两种时序（同 tick 结算 / 隔 tick 结算） |
| 25 | §0.1 第 16、20 条与 §5「控制面/patch 的关系」 | **patch 层的顺序是语义的一部分（2026-09-28 的 P0）**。官方 `agent-team-profile` 的 patch 用 `- insert:` **新建** `agent-team` / `tool-agent-team` / `ui-agent-team`；patch 层按 `dsh.profile.bundles` 顺序应用（`dsh-app-boot` 的 `loadProfileDirectory` → `readProfilePatches` → `composeEntries`），而 DSH 插件页启用 bundle 时是 **append**（`dsh-plugin-manager` 的 `selectBundle`）。所以本包 patch 里的 `- id: tool-agent-team, disabled: true` 与 `- id: agent-team, config: {maxMembers: 48}` 在本机**都是静默无效的**（我们的 bundle 排在官方之前）→ 有效 `maxMembers` 退回官方默认 **8**（roster 是历史累计，8 次 spawn 后派不出人）。现行做法：**容量覆盖落在 profile 自己的 `cordis.patch.yml`**（在所有 bundle 层之后应用，`tools/repair.cjs --apply` 维护，`repair.cjs` / `drift-check.cjs` 都校验两份一致），本包 patch 里**不许**再出现顺序依赖的 `disabled` |
| 26 | §0.1 第 16、20 条（官方团队面的关闭方式） | 官方**工具面/策略段**不再靠 bundle patch 关闭，而是在**调度模式的 preset 作用域**里抑制（`lib/preset.js` 的 `suppressOfficialTeam`）：逐个 `tools.restrict({ deny:[TEAM_TOOL_NAMES] })` 摘掉九个**同名**的官方工具（restrict 只过滤**继承面**；本作用域自己注册的 `/team`+开关工具与更深作用域自己注册的队员团队工具不受影响），再注册同名空段遮蔽 `team:policy`（`renderPrompt` 丢空段，`lib/client.js` 无关）。结果是**只有调度模式**看得到/继承不到官方那一套，**别的 preset 照旧**（这修正了第 16/20 条里「关闭官方工具行」的说法）。官方 **UI 行与域服务行保持启用**；新增常量 `OFFICIAL_TEAM_POLICY_SECTION = 'team:policy'`（`lib/roster.js`，官方段名真值） |
| 27 | §3.1「顺序固定」清单（第 7 条） | 补一条**注册陷阱**：`ctx.effect(() => ctx.systemPrompt.section(...))` 里用**属性访问**取服务会按 **effect 回调所在 fiber** 的 `inject` 列表判定合法性 —— 回调与 `apply` 不是同一个 ctx，可能抛 `cannot get property "systemPrompt" without inject`，于是整段 PLAYBOOK **静默消失**（只留一条诊断）。现行写法：先在 `apply` 里 `serviceOf(ctx,'systemPrompt')` 取好服务再进 effect（`registerControls` 早就是这个手法）。集成测试断言「调度模式的提示词里**有** PLAYBOOK」，这条就是它的闸门 |
| 28 | §0.1 第 26 条（官方团队面的关闭方式） | **第 26 条的做法被实测否证并已改掉**：官方九个团队工具**不在全局层** —— `dsh-experimental-tool-agent-team/lib/index.js:539-546` 的 `maybeInstall` 给**每一个** live agent 装进**它自己的 agent 作用域**（:225 注释逐字原话 "Team tools are registered only in an exact Agent scope"；:229 是近义句），而域服务 `tryMembership`（`dsh-experimental-agent-team/lib/index.js:397-426`）对任意非子代理 agent 都返回 `{role:"lead"}`。所以 preset 作用域的 `tools.restrict({deny:[名字]})` **必然全部失败**（restrict 只认全局层：`names unknown global tool "x"`；用户看到的就是那 9 条红字），而且 restrict 从不影响本作用域自己的注册。现行做法：**profile 的 patch 层整行 `disabled: true` 关掉官方 `tool-agent-team`**（`tools/repair.cjs --apply` 维护，顺序无关），调度模式只保留「同名空段遮蔽 `team:policy`」；`drift-check` 禁止 `lib/preset.js` 里再出现 `restrict`。注意：附带事实：两边**同名同作用域**会抛 `tool "x" is already registered in this scope`，即官方行开着时本插件的九个工具**装不上**（角色/模型参数全丢）—— `lib/runtime.js` 的 `installTeamTools` 现在把这种情况记成**故障**（红色通道）并给出修法 |
| 29 | §0.1 第 20 条（`/team-off` 已删除） | 补一条**会话日志的硬约束**，它决定了「删命令 ≠ 删历史」：会话日志 append-only 且 **seq 必须从 0 连续** —— `dsh-session/lib/types/surface.js:400`（`session event seq N is not contiguous; expected M`）、`dsh-session-persistence/lib/index.js:230`（`append seq mismatch`）、`dsh-session/lib/types/index.js:429`（seed 要求 `seq === index`）。所以「旧会话里已渲染的斜杠命令气泡」**不能靠删事件消除**（会让整份会话读不出来，重新编号还要动 `messageSeqs` / `sourceEventSeqs` / 投影缓存）。判「历史 vs 活命令」的唯一判据是会话日志里的 `command/run`：`tools/history-audit.cjs`（只读）一次给出时间线 + 与现行 `lib/` mtime 的对比 |
| 30 | §0.1 第 21 条（0.2.0 逐条复核） | 追加两条 **0.2.0-rc.2** 实测事实（本轮从 `app.asar` 解包核对，12 967 文件 / 372 MB 全量）：① `dsh-experimental-agent-team` / `tool-agent-team` / `client-ui-agent-team` / `agent-team-profile` **不含任何斜杠命令注册**（`name:`/`registerCommand` 零命中，只有注释里的 task commands）→ 命令面 `team` 100% 属于本插件，`/team-off` 在任何官方版本里都不存在；② 全量扫 `team-off` **0 命中**。据此，页面上再出现 `/team-off` 只可能是**旧实例或旧会话历史**，不可能是官方行为 |
| 31 | §7.5 `ctx.llm`（新增低层 API） | **`llm/stream` 瀑布与 `ctx.llm.stream(options)`**（缓存保活用，0.2.0-rc.2 实测）：`dsh-llm/lib/index.js:2367-2372` 的 `stream(options) { return this.streamWithRegistration(options) }` → `:2371` `this.ctx.waterfall(this, "llm/stream", options, () => this.adapterStream(options, prepared))`。监听器签名 `(options, next)`，**必须把 `next()` 的结果原样交出去**（可包一层但不得改内容）；`options` 至少含 `{provider, model, messages, tools?, system?, maxTokens?, temperature?, reasoningEffort?, stop?, signal?}`（`:2314-2320` 的 projectedOptions）。`dsh-agent-loop/lib/index.js:1072` 是真实调用点（`this.loopCtx.llm.stream(request)`）。因此插件**可以**在进程内发一次与真实请求同前缀的调用；本插件只用它做「1 token 续缓存」（`lib/cache.js`），且对非 Lead 请求完全旁路。drift-check 有两条闸门钉住这个事件名与 dispatch 形状。**另需注意作用域语义**：dsh-llm 的 thisArg 是 Llm 服务实例（不带 `Context.filter`），而 cordis 的 dispatch 是 `hook.global \|\| !filter \|\| filter.call(thisArg, hook.ctx)`（`@deepseek-ai/cordis/lib/index.js:258-264`）——**没有过滤器就是全局广播**，所以插件在 `apply(ctx)` 的子作用域里注册也能收到 `llm/stream`；集成测试用「子作用域注册 + 父作用域派发」把这条前提钉住了。`dsh-scope` 只对带 agent 的派发（`agent/request` 等）做过滤 |
| 32 | §7.5（usage 形状） | **provider 上报的缓存字段叫 `cacheReadTokens` / `cacheWriteTokens`**：`dsh-token-meter/lib/types/usage-projection.js:14-18` 的分桶（`uncachedInputTokens` / `outputTokens` / `cacheReadTokens` / `cacheWriteTokens`），来源是会话事件 `assistant/message` 的 `data.usage`（`index.js:391-394`）与助手流里的 `usage` chunk（`turn-usage.js:19-21`）。**「这条线路有没有缓存命中」的唯一判据就是 `cacheReadTokens > 0`** —— 本插件的 auto 模式与「连续未命中即停」都读它，面板显示的命中率也是它（`lib/cache.js` 的 `foldUsage` / `hitRatio`） |
| 33 | §4（团队工具） | **`ctx.agentTeams.sendMessage(caller, {target, content, signal})`** 是官方 `send_message` 工具的实现（`dsh-experimental-tool-agent-team/lib/index.js:312-319`）→ 插件可以让**工具自己**把结构化报告投递给 Lead，而不是要求队员再手动发一条（`lib/tools.js` 的 `report_result`）。`content` 是 DSH 的消息块数组（`[{type:'text', text}]`），`caller` 必须是 peer 身份（用 `exec.agent`） |
| 34 | §3.1 / §4（工具定义） | **`defineTool` 的输出 schema 里每个 `type:'object'` 都必须显式写 `additionalProperties`**，否则注册期直接抛 `unsupported JSON schema: schema.additionalProperties must be explicitly true or false` —— 而这个错发生在**安装**路径上：整个 Agent 的团队工具都装不上（2026-09-30 真踩，集成测试表现为「队员缺 7 个团队工具」）。参数里的数组形状是 `{type:'array', items:{type:'string'}}`（官方 `team_task_create` 同形）。drift-check 现在会扫 `lib/tools.js` 里所有 `*_SCHEMA` |
| 35 | §3.1（工具面变化是**日志事件**） | 会话里那行「移除：spawn_teammate, team_task_create, …」不是 UI 文案，而是**开发消息**：`dsh-agent-loop/lib/index.js:1202-1248` 在每次 `request/header` 落盘时，把当前组装出的工具名集合与**上一次 header** 比差集，非空就 append 一条 `developer/message`（`source.kind = 'tool-registry'`，内容块 `tool-addition` / `tool-removal`）。UI 由 `dsh-client-ui-chat` 的 `ContextInjectionRow` 渲染（`message.toolsRemoved` = `移除：{names}`，`client.js:6035` 附近与 `:5477`）。**判据**：它出现 = 该请求的工具面与上一次**真的不同**；它**不**说明工具被卸载（2026-10-01 的根因是宿主重启后**没再装上**，见第 36 条）。排查入口：`node tools/session-probe.cjs --tools`（逐条 header 的工具名与增删） |
| 36 | §5（agent 生命周期与 id） | **`agent.id === agent.session.id`**，且重启/恢复会话时 `agent/created` 会**重发一次**：`dsh-agent/lib/index.js:512` 明确 `if (id !== agent.session.id) throw …`；`dsh-agent-loop/lib/index.js:1748-1752` 先 `sessions.enter` / `agents.enter` 再 `agents.announce(agent, source, signal)`，`source` 在启动路径是 `"startup"`（`:1867`）、在持久化会话恢复路径是 `"resume"`（`:1970`）。因此插件可以「按会话 id 记住团队开关，重启后在 `agent/created` 里同步补装」——**同步**很关键：`announce` 是 serial 分发、首个 turn 在它之后才投递，所以恢复后的**第一个** request header 就带上团队工具（否则用户会先看到一行「移除：…」再看到它们回来）。实现见 `lib/resume.js`，集成测试 §8.2 用「新模块实例 + reconcileAgents」复刻整次重启 |
| 37 | §7.5（同名工具的真实来源） | **`send_message` / `interrupt_agent` / `list_agents` 这三个名字由官方 `@deepseek-ai/dsh-tool-subagent-control` 在宿主平面提供**：`lib/index.js:22-92` 注册 `send_message`（参数 `agent_id` **required**；输出 render 是 `message delivered to agent ${args.agent_id}`）与 `interrupt_agent`；`lib/types/list-agents.js:1971` 的 `name: 'list_agents'` 走可独立加载的子模块。我们那三个同名工具在更深的作用域里**遮蔽**它们，所以「我们的安装消失后露出来的是官方那份、参数形状不同」——2026-10-01 现场 `send_message({agent_id,…})` 成功、而 `{message}`（我们的形状）报 `missing required property "agent_id"`，两种形状在同一个会话里先后出现就是这个原因。对策：`lib/tools.js` 的 `resolveTarget()` 同时收 `target`（队员名）与 `agent_id`，并按名字翻译（官方域服务的 `resolveActiveMember` **只认名字**：`dsh-experimental-agent-team/lib/index.js:350-362`） |
| 38 | §3.2（斜杠命令的注入与显示） | **命令的可见文案与注入文本**：`parseCommand` 的 `rawInput = line.slice(match[0].length)`（`dsh-commands/lib/types/index.js:73-82`，注释写明「不规范化尾部输入」）；handler 必须返回 `{kind:'success'\|'error', text?}`（`:171-200`，**success 允许不带 text**）。客户端 `GenericCommandCard` 只在有 text 时显示「>_ <name> · <text>」，没有就退回中性文案 `command.done`（`dsh-client-ui-chat/lib/client.js:6035-6110`）。因此 2026-10-01 起：`/team` 成功结果**不带 text**（用户要求别再出现「智能体团队已开启…」那行），注入给 Lead 的 user 消息就是**用户原文那一行** `/team …`（`lib/playbook.js` 的 `teamCommandLine`），不再改写成 `[系统] …` 长段落；模型自己调 `enable_agent_team` 时**不再注入任何消息**（状态说明走工具返回值，见第 40 条）。**`enableInstruction(rawInput)` / `ENABLE_INSTRUCTION` / `DISABLE_INSTRUCTION` 这三个导出都已删除**，由 `teamCommandLine()` + `wakeInstruction()`（`wake_teammate` 的正文）取代。命令生命周期仍落 `command/run`（含 `args = rawInput`）与 `command/done`（`:302-327`） |
| 39 | §7.5（插件往会话日志写自定义事件） | **仓库外事件必须带 `ignorable` 标记**才会被持久化读路径解释：`dsh-session/lib/types/known-event-types.js:7-20` 原话「Downstream (out-of-repo) plugin events are outside this list by construction… The persisted `SessionEvent.ignorable` marker is the compatibility mechanism；event-name registration was rejected」。本插件因此**不**往会话日志写自定义事件：「哪个会话开着团队」存在插件自己的小文件 `<DSH 主目录>/dispatch-agent-team-sessions.json`（`lib/resume.js`：TTL 7 天 / 上限 200 条 / 原子写 / 读写失败只记诊断），用户显式关团时立刻删除该条记录 |
| 40 | §5（给 agent 投递消息的三种语义） | **`agent.send(message, target, wakeup)` 的三个目标不是一回事**（`dsh-agent-loop/lib/index.js:800-814`）：`followup(input)` = `send(input, 'next-turn', true)`、`steer(input)` = `send(input, 'next-step', true)`、`inject(input)` = `send(input, 'next-step', false)`。**`next-turn` 那一条会显示在用户界面上**：客户端 `QueueDock` 从 Session 的 `inbox` 投影**读取 `next-turn`**（`dsh-client-ui-conversation/README.zh.md` 原话），用户在输入框上方看到排队行、还要点「插入/插话」——2026-10-01 18:26 我们注入的「团队已开启」就是这么跑到用户输入框里的（用户原话：「不要突然排队一句话行不？」）。**判据**：只有**用户自己打的字**才允许走 `followup`（本插件只有 `/team` 的注入）；插件想让模型知道的状态一律放进**工具返回值**，要打断当前轮用 `steer`。另：系统提示词与工具目录**每个 step 重新组装**（`:907` 的 preStep → `systemPrompt.assemble()`，`:1063` 的 `buildRequest(…, assembly.tools, …)`），所以「开团后必须注入一句提醒」这个前提本身是错的。drift-check 有闸门钉住这三条 |
| 41 | §4（队员的模型/强度覆盖） | **队员模型覆盖的优先级**（2026-10-01 修正）：只有 `spawn_teammate` 的**显式参数**（`provider`+`model` / `reasoning_effort`）才允许被钉住（`lib/runtime.js` 的 `spawnRoutes` 与 `spawnEfforts` 两个账本，agent 销毁时清空）；**角色配置必须每次请求实时读**（`resolveRoleRoute(peekConfig(), role)`），合成用纯函数 `resolveMemberRoute(explicit, roleRoute, explicitEffort)`（`lib/roster.js`），返回 `undefined` = 不覆盖 = 跟随 Lead。旧写法把**角色配置解析出来的路由**也钉进 `spawnRoutes`，于是「跟随 Lead」/改配置对**已经在跑的队员**永远不生效（用户 2026-10-01 报的：面板改回「跟随 Lead」后队员仍跑 spawn 时刻的旧模型）。对照事实：官方 `spawn` provider 让子代理**每请求**跟随父代理当前选择（用户日志里 `red-team` 在 Lead 换模型后 2 分钟内跟着换），所以「不覆盖」就是正确的「跟随 Lead」；而 `spawn_teammate` 显式给的路由仍必须真的生效，否则返回值里的 `route` 是假的 |
| 42 | §0.1 / §7.5（**本轮审查新增的官方事实，全部从 0.2.0-rc.2 的 `app.asar` 复核**） | ① **`ReactLoopAgent` 实例上没有 `name` 字段**（`dsh-agent-loop/lib/index.js:747-789` 的构造只赋 `id`/`session`/`options`/`ctx`）：任何「从 agent 拿名字」的写法都会拿到 `undefined`，队员名只能从 `ctx.agentTeams.tryMembership(agent)` 取——它返回 `{role, name, id, root}`（`dsh-experimental-agent-team/lib/index.js:405-410`）。本插件唯一踩这个坑的是 `report_result` 的报告头（已改为从 membership 取，`lib/tools.js` 的 `callerName`）；派活署名那条**不是缺陷**——`installMember` 一直用的就是 `membership.name`（`lib/runtime.js:1045-1053`），审查时被否证的子代理结论不再照抄。 ② `session/event` 是**不按 agent 过滤的全局广播**（`dsh-scope/lib/invariant.js:26` 把它标为 `null`），官方 agent-team 自己就监听它（`:1720-1722`），所以插件可以合法地用它记账：`turn/end` 的 `reason.kind === 'max-tokens'`（`:1151` 产生、`:979` 聚合、`:1027-1030` 落事件）现已驱动 §2.6 的截断标志。 ③ `agentPresets.compositionInventory()` 在**任何 await 之前**同步快照各 preset 的定义（`dsh-agent-preset-registry/lib/index.js:793`），所以状态文件里 preset 行内容的「准」只取决于快照时刻——本插件改为 boot/settled 两阶段写 + `ctx.loader.await()` 事件时机（官方先例：`dsh-app-boot/lib/index.js:3489`、`:4084`）。 ④ `ask_user_question` 对委派调用者是**硬拒**：`dsh-user-questions/lib/index.js:531-535` 的 `assertLiveRoot` 抛 `DELEGATED_CALLER`，但弹窗已在宿主全局排队；因此它进了 `TEAMMATE_TOOL_DENY`。 ⑤ `mountPreset` 只在 preset 的 `activate()` 里调一次（`:262`、`:534`），`agent/bind`/`session/join` **不会**重放它——「preset 子树每会话跑一次」是错的，实测口径见 README §6.1。 |
| 46 | §3.1 spawn 失败翻译 / T9 验收口径 | **2026-11-07 T9-5 实机两条**（Lead 取证并自我修正归因）。① **TEAM_PROVISIONING_CONFLICT 的真实根因**：官方 message "initial prompt was not durably accepted" 字面意思是「提示词没写进去」，实际是**思考强度冲突**——显式 reasoning_effort 与宿主步进准备固定的档（agent-default-model 钉的）不同；preflight 会正确放行被广告的档（挡不住也**不该**挡，它没有步进准备固定值的信息源），冲突在更下游的 agent/request 步进准备处爆发。`translateSpawnFailure` 现在识别该 code 并把 proposed/fixed 两个档位翻译成可执行提示（`lib/tools.js`）。**显式 effort=当前档 → 可用；≠当前档 → 崩溃**（T9-5 补跑实机双向验证：max 正常交付五处一致、low 崩溃）。② **T9 验收口径**：`agent-preset/selected` 配置事件在部分会话中 count=0（T9-4/T9-5 补跑均无，只有 T9-3 复验有）——按「该事件存在」判定会误判失败。统一口径：优先读 `agent-preset/selected`，缺失回落 `session.agentPreset`；「跟随 Lead」的正确表现就是 count=0（未发生重绑）。 |
| 45 | §1 roleBatchOn / §3.7 呈现档契约 / §3 pinSpawnRoute 钉子来源 / README 模型覆盖 | **2026-11-07 两条机制迁移**。① **呈现档（宿主 0.2.2-rc.1）**：官方删掉 tools 行 mode 字段与 presentAs/modeFor（ToolsService.Config.mode=z.never()，"Removed. Mount a native or PTC tool executor instead."），呈现档改为**按作用域挂 executor 插件**。现行：开=挂 ptc executor、关=挂 native executor（`declareMemberMode` 双路声明口：新宿主 ctx.plugin(executor)、0.2.0/0.2.1 回落 presentAs）；both 无承载物（executor 架构每作用域只准一个 executor）。§1/§3.7 的旧三档描述按本条理解。② **spawn 强度钉子来源**（eb98bb2）：强度钉子现有两个来源——spawn_teammate 显式参数（旧）+ 未显式给 effort 时读 Lead 的 `session.requestHeader().config.reasoningEffort` 显式钉住（新；规避 agent-default-model 步前固定与 adapter default 的冲突，实机 session-7d556240 根因链）。模型/路由仍逐请求实时。 |
| 44 | §3.5（技能）与 §3.1 第 4 步（队员收窄） | **`skill` 对队员是「能用且目录自动注入」，不是「按名字点名才可用」**（2026-10-07 查证并补闸门）。① 工具来源：preset 行 `skill-filesystem` + `tool-skill`（`presets/dispatch-mode.patch.yml:142-146`），**不在** `TEAMMATE_TOOL_DENY` 里（`lib/roster.js:472-482`）；`lib/tools.js:$ln-622` 的 `include` 只过滤本插件自己那 15 个团队工具（注释原话「名单外的工具连 schema 都不注册」），**不动** preset 继承来的工具面。② 目录注入：`dsh-tool-skill/lib/index.js:203-236` 挂在 `agent/pre-step`，注入一条 **user 消息**（`source.kind = "skill-catalog"`，内含 `<available_skills>`，描述截 500 字符），判据是 `:207` 的 `ctx.tools.get("skill", agent) === skillTool`——**身份比较**，即「谁能调这个工具，谁才有目录」；该事件按 agent 过滤（`dsh-scope/lib/invariant.js:17` `"agent/pre-step": (args) => args[0]["agent"]`），所以每个 agent 各一份，队员也有。③ 因为是 user 消息而非系统提示词段，队员共用的提示词前缀**不受影响**（§2 的缓存纪律 / `TEAMMATE_CARD` 逐字节相同仍成立）。④ **失效方式**：把 `skill` 加进 `TEAMMATE_TOOL_DENY` 会让队员**同时**失去工具与目录，而插件照常加载、`/team` 照常可用——与 2026-10-07 修掉的「`/team` 静默拒收附件」同类，故新增 `drift-check` 12g 五条 + `integration-test` §2.5 五条（含负对照：显式 `deny: ['skill']` 后工具与目录同时消失）。⑤ 附带事实：`SKILL.md` 写 `disable-model-invocation: true` 时不进目录（`:217` 的 `filter(isModelInvocable)`），按名字调**直接抛错** `skill "X" is not available for model invocation`（`:147`/`:150`）；旧键名（`disableModelInvocation` / `modelInvocable` / `userInvocable`）被官方拒掉（`dsh-skill-filesystem:850-852` 报 unsupported），只能用短横线写法。⑥ 顺带修掉一处**假因**：`drift-check` 12b 的「名字出处」来源清单原先没有 `dsh-tool-skill`，于是「把 skill 加进名单」时会同时报出「找不到出处」这条假原因，把真因（12g）埋在噪音里——已把该包补进来源清单。 |
| 43 | §2（新增能力）与 §0.1（工具面计数） | **2026-10-04 落地三件团队工具 + 一条工程纪律**，全部有真跑断言：① `broadcast_message`（Lead 专属，`lib/roster.js` 的 `planBroadcastTargets` + `lib/tools.js`）：一次把同一条消息发给多个队员；**默认只发 running/provisioning**，因为官方 `send_message` 对 inactive 目标会启动新 turn（投递链 `dispatchOnce` → `steerHostSubagentPrompt` → `deliverFollowup` 的 coldResume），「广播全体」会把停着的队员全部拉起来干活；被跳过的目标逐个给出可操作理由，要唤醒必须显式 `include_inactive: true`；**显式点名**（`targets`）不受该闸门限制——点名本身就是 Lead 的决定，等价于单独 `send_message`。② `ask_lead`（队员专属，`lib/roster.js` 的 `askLeadMessage`）：队员中途提需要拍板的问题；走官方 `sendMessage(→ lead)` 并加固定前缀 `[阻塞·等答复]`/`[可继续]` + `[需 Lead 决策]`，因为官方投递框架只写发件人（`dsh-experimental-agent-team/lib/index.js:971-976`）没有类型位；投递失败不静默，返回 `ok:false` + diagnostics 指路 `report_result` 的 `needs_decision`。③ **截断标志**（`lib/runtime.js` 的 `noteTurnEndReason`/`truncatedMemberIds` + `lib/roster.js` 的 `annotateTruncatedMembers`）：监听 `session/event` 的 `turn/end`，`reason.kind === 'max-tokens'` 时记账（正常收尾/中止/报错都清除），`list_agents` 把固定文案并进该队员行的 **diagnostics** 字段——不新增字段是因为 `diagnostics` 官方 schema 里已有，从而**不动 Lead 的工具目录 = 不动每次请求的缓存前缀**。写入点是监听器与集成测试**共用的同一个函数**，被测的就是生产路径。④ 队员工具面因此从 8 个变 **9 个**（+`ask_lead`），`TEAMMATE_TOOL_DENY` 增 `ask_user_question`（官方 `dsh-user-questions/lib/index.js:531-535` 的 `assertLiveRoot` 对委派调用者抛 `DELEGATED_CALLER`，弹窗却已在宿主全局排队）。⑤ PLAYBOOK 预算闸门按报告 P2-10 的建议从 `≤4100` 收到 `≤3800`（实测 3783，含 §一/§六 去重、§五 字段用法下沉、长句瘦身；27 个必备关键词全部保留）。⑥ 工程纪律（本轮事故的防复发）：测量提示词长度必须用**模块运行时值**（`import` 后读 `.length`），不许用字符串切片——本轮曾据此误判 `TEAMMATE_CARD` 超限并做「压缩」，用字符串替换误伤模板字符串、删掉整个 `teammateBrief`，导致模块语法崩。现已回滚并加结构完整性闸门（`tools/selftest.cjs`：三常量 + `teammateBrief` + `wakeInstruction` + 反引号成对 + 正文长度下限）。 |


**验证为对、可以继续依据的条目**（本次逐条复核过）：§7.5 的 `agent/request` payload 形状与
`mode=waterfall`、`ctx.llm` 六个方法、`ctx.webServer.register` 契约、`plugins.bundle.config` 槽位与
`registration` 声明、`dsh-commands` 的 `COMMAND_NAME` 正则与 `normalizeResult`、
`createUserMessage` 的 message 形状、第三方 `@xxxyz/dsh-mcp-manager` 的 API 通道写法、`agent/created` 的安装时机
（0.1.7 是 `await ctx.serial(...)`，逐个 await 监听器；`create()` 的调用者要等它 resolve）。

## 0. 运行环境事实（先读，避免写错 API）

- **运行中的桌面端是 `@deepseek-ai/dsh-desktop 0.2.0-rc.2` / 运行时同代**（2026-10-04 本机实测；
  2026-09-28 升到 0.2.0-rc.1、其后又升到 rc.2，此前是 0.1.7-rc.2）。本文档里出现的 `0.1.7`
  行号是**取证快照**，不是「现在跑的那一版」；现行判据是 0.2.0-rc.2 的 `app.asar`
  （`tools/drift-check.cjs` 开头会把宿主版本与插件依赖版本都打印出来）。
- `<DSH 主目录>\profiles\node_modules\@deepseek-ai\*` 是**陈旧的 0.1.5 树**（每个 package.json 的
  `version` 都是 `0.1.5-rc.2`），里面的 `installSection` / `settings.plugin.item` /
  `dsh-client-schema-form` 在这个运行时里**不存在**。
  **判断 API 是否存在，必须以 `app.asar`（0.2.0-rc.2）里的那一份为准。**
  注意：反过来也成立：**这些包在插件目录里能被 `import.meta.resolve` 成功解析**（junction 到全局 CLI 的
  0.1.5 副本）。所以「解析得到」不等于「是运行中的那一份」——这是一条静默的版本错配风险，
  不是 `ERR_MODULE_NOT_FOUND`。`tools/integration-test.cjs` 会在开头把实际解析到的版本打印出来，
  `tools/drift-check.cjs` 则把**两份**都打印出来。
- 0.1.7 的解包快照曾在 `<本地 asar 解包快照>\asar-017\`（历史证据，已被 0.2.0-rc.1 取代；
  现在读官方源码请直接用 `app.asar`：`tools/drift-check.cjs` 里有零依赖的 asar 读取实现可复用）。
- 任意 asar 条目：`node <本地 asar 解包快照>\asar-extract.cjs list|extract /dsh/node_modules/@deepseek-ai/<pkg> <dest>`
- **可以直接依赖并 import 的只有**：`@deepseek-ai/dsh-tools`（`defineTool`，已被同 profile 的
  `某个第三方插件/lib/index.js:13` 证明可行）、node 内置模块。
  **不要 import** `@deepseek-ai/cordis` / `schemastery` / `dsh-settings` / `dsh-subagent` /
  `dsh-experimental-agent-team`——我们不声明 Config schema，也不走 settings 体系。
  （`TeamTaskId` 已本地实现；`dsh-tools` 的 `defineTool` 在 0.1.5 / 0.2.0 都要求
  `output.render` 是函数，两版都接受我们 `{ schema, render }` 的形状——但**两份实现不是同一份**，
  0.2.0 多 `projectContent` / `deferLoading`，耦合由 drift-check 的字段闸门守着，见勘误表第 22 条。）

## 1. `lib/roster.js`（已存在，只读）

```js
export const CONFIG_VERSION = 1;
export const CONFIG_FILENAME = 'dispatch-agent-team.json';
export const ROLES;                 // [{id,label,labelEn,mission,duties[],writes,when}] —— 现在 12 个，按工作流阶段排序
export const ROLE_IDS;              // string[]
export const ROLE_BY_ID;            // Record<id, role>
// 注意：以下 5 个为 2026-09-28 新增（队员能力面真值，与角色无关；见 §0.1 第 3 条）：
export const TEAM_TOOL_NAMES;             // 九个团队工具名（真值在这里，不在 lib/tools.js）
export const LEAD_ONLY_TEAM_TOOL_NAMES;   // ['spawn_teammate','interrupt_agent']
export const MEMBER_TEAM_TOOL_NAMES;      // 队员可见的 10 个 = 九个减去上面两个，再加队员专用的 report_result 与 ask_lead，以及两侧都有的 handoff_evidence
export const TEAMMATE_TOOL_DENY;          // 队员身上要摘掉的工具名（继承面来的）。**不许含 'skill'**：见 §3.5。
                                          //    也不许含**队员 own 层注册**的 9 个团队工具名（restrict 摘不掉 own 层）；
                                          //    但 Lead 专属且官方确实注册在继承面上的（\`interrupt_agent\`）**必须**在里面：
                                          //    2026-11-17 它漏在这里，导致原生档队员真的拿到了能打断兄弟的工具。
export const TEAMMATE_SECTION_MUTES;      // 队员身上要清空的提示词段（[{name,orderKey,fallbackOrder}]）
export const TEAMMATE_PRESET_IDS;         // 2026-10-15：可指派给队员的 agent preset id 白名单（用户定案：只放 ptc / standard / minimal-grayscale）。
                                          //    存 id 不存显示名（注册表只回 id，名字是官方客户端本地化的）；配置里空 = 跟随 Lead。契约见 §3.6，页面那一列的渲染见 §6:1060「队员 agent 预设这一列」。
// 2026-10-16 新增（缓存前缀断裂修复，见 §3.6 末「persona 钉住」）：
export const MEMBER_PERSONA_SECTION;      // 'deployment:persona-prefix' —— 官方 persona 槽位名（本包不 import 宿主包，故在这里存字面量）
export const MEMBER_PERSONA_ORDER;        // 0 = 官方 DEPLOYMENT_PERSONA_PREFIX 的排序值；drift-check 钉住官方那张表
export const MEMBER_PERSONA_PIN;          // 钉给队员的那一句 persona：**常量**，不含 {{…}}、不含模型名、不按角色分叉
// 以下 4 个是 2026-09-30 起的既有导出（工具名与 Lead 名单的真值都在这里）：
export const WAKE_TOOL_NAME;              // 'wake_teammate'（Lead 专属）
export const REPORT_TOOL_NAME;            // 'report_result'（队员专用）
export const LEAD_TEAM_TOOL_NAMES;        // Lead 的安装名单（官方九个 + 本插件为 Lead 加的三个：wake_teammate / broadcast_message / handoff_evidence）
export const OFFICIAL_TEAM_POLICY_SECTION;// 官方 team:policy 段名（preset 作用域遮蔽它）
export const TOOLS_REMOVED_IN_RC3;        // rc.3 已删除的官方工具名（'spawn_teammate'）—— TEAM_TOOL_NAMES 不再是官方的镜像
// 注意：以下 5 个为 2026-10-04 新增（§8 三条建议落地）：
export const BROADCAST_TOOL_NAME;         // 'broadcast_message'（Lead 专属）
export const ASK_LEAD_TOOL_NAME;          // 'ask_lead'（队员专用）
// 2026-12-04 新增（用户需求：队员之间直接发消息，且要能"直捣黄龙"）：
export const HANDOFF_TOOL_NAME;           // 'handoff_evidence'（两侧都有：队员→队员 / Lead→审查者）
export const HANDOFF_LIMITS;              // 该工具每个字段的上限（与 REPORT_LIMITS 同口径，防整段日志灌入）
export function placeholderMarker(output); // -> 命中的自述词 | ''。识别「这条 output 是占位不是实证」。
export function commandRan(command);     // -> {ran:boolean, source:'declared'|'heuristic', marker:string}
                                          //    **自报优先，启发式兜底**（2026-12-04 用户裁决）：
                                          //    commands[] 新增可选 ran:boolean；给了它就是唯一真值，
                                          //    启发式完全不参与（ran:false 零歧义；ran:true 不许被推翻）。
                                          //    没给才退回 placeholderMarker 猜，且返回值里如实标 source=heuristic，
                                          //    让发件人知道「工具在猜」并提示下次直接写 ran。
                                          //    依据：placeholderMarker 连出三版、两版被真机证伪，
                                          //    说明「猜人类意图」这条路本身在打滑 —— 那是发件人自己知道的事。
export const STRONG_PLACEHOLDER_MARKERS; // 强陈述词表（预期回显/示例输出/没有真跑…），位置无关
export const FIRST_PERSON_MARKERS;        // 第一人称自述词（我没有真跑…），只在 ≤ FIRST_PERSON_LIMIT 的短文本里认
export const WEAK_PLACEHOLDER_MARKERS;    // 弱词（占位/TODO/PLACEHOLDER/示意/待补），只有整段恰好只剩它才算
export const FIRST_PERSON_LIMIT;          // 200 —— 第一人称自述的长度上限（长文里的「我没有」是叙述不是标注）
export const BARE_STRIP_RE;               // 弱词判据去掉的标点（**空格不删**，否则「abc 占位 xyz」会被误判）
                                          //    2026-12-04 真机 session-0c11603e：Lead 自己发的取证包里
                                          //    commands[].output 写着「（Lead 侧预期回显，verify 需自己重跑核对）…」
                                          //    —— 它没跑过。verify 在 report_result.unresolved 里当场识破，
                                          //    但那花掉它一整轮去分辨真假。工具没有执行权、验不了真假，
                                          //    但能认**自称**：命中就把该条标成占位，发件人当场看到提醒，
                                          //    审查者能直接跳过、不浪费复算。纯函数，selftest 直测。
                                          // 依据：官方 sendMessage 本来就允许队员互发（subagents.sendMessage 只拒
                                          // 发给自己，不要求发件人是祖先），卡住的是 list_agents 的树根解析
                                          // —— 已于同日修（team-api.listMembers 内部归一到 rootOf）。
export const TRUNCATED_DIAGNOSTIC;        // 截断标志的固定文案（进成员行 diagnostics）
export function planBroadcastTargets(members, {targets?, includeInactive?, callerName?});
                                    // -> {targets[], skipped[{target,reason}]}；纯函数，selftest 直测
export function broadcastTargetingHint(message, memberNames);
                                    // -> string（空串 = 不像定向指令）；文案点名了某几个队员 + 写着
                                    //    「其他人忽略」却没给 targets 时，返回一句"改用 send_message"的提醒。
                                    //    2026-11-10 真机 seq=1611：本该只给 builder-chain-c 的指令被广播给了
                                    //    7 个在跑的队员（还带 include_inactive），其中 verify-b1 正确判定
                                    //    "这不是我的活" 报 blocked，Lead 只好再发一条"撤销·误唤醒"——一来一回
                                    //    烧掉几轮。纯函数，selftest 直测；只提醒不拦（Lead 可能确实要告全体）。
export function annotateTruncatedMembers(rows, truncatedIds);
                                    // -> 新数组；被记账户里的队员行追加 TRUNCATED_DIAGNOSTIC，不改入参
export const RETRY_DIAGNOSTIC_PREFIX;     // '最近一次请求被宿主自动重试：'（同样进成员行 diagnostics）
export function annotateRetriedMembers(rows, retryBy);
                                    // -> 新数组；有重试记录的队员行追加该前缀 + 摘要，不改入参
// 2026-11-15 新增（第六轮真机 session-987dedcf）：分辨「已经死了」与「干完了在等验收」。
// 两者在官方行里**都是 status:"inactive"**；真相在队员的 turn/end reason.kind=error 里。
export const TURN_FAILED_DIAGNOSTIC_PREFIX; // '最近一次 turn 以错误结束（它没有正常收尾，名下任务不会自己闭环）：'
export const MODEL_UNOBSERVED_PREFIX;     // '部分队员没有 model 字段：'（进 Lead 行 diagnostics）
// 2026-12-07 新增（第八轮真机 session-89e330f4，用户投诉「Lead 放弃可救的队员」）：
// 队员 1da74926 以 {kind:'error', code:'TOOL_ARGS_INVALID'} 停下（工具参数不是合法 JSON，
// 调用被丢弃；错误原文自己写着「直接重试即可」）。Lead 只收到「failed before it finished」，
// 判定它没交付 → **自己接手**（seq 533），队员再没被叫醒过（1 次 spawn、0 次 send_message）。
// 这一组把「这种失败换一轮就能好」结构化地摆到 Lead 眼前。
// 2026-12-07 第九轮（用户要求「设置一下优先让 Lead 唤醒」）：自动唤醒三档。
// 光让 Lead「看见」不够 —— 真机重放里它仍写下「我要接管它」（主会话 seq=868），
// 因为把「参数写坏」误读成「输出中断」。所以改成插件代 Lead 投递，档位可配。
export const AUTO_WAKE_MODES;            // ['always','offer','off']
export const AUTO_WAKE_DEFAULT;          // 'always' —— 用户要的「优先唤醒」
export const AUTO_WAKE_MAX;              // 2 —— 每名队员每个失败周期最多自动唤醒几次（防烧钱循环）
export function autoWakeMode(config);             // -> 'always'|'offer'|'off'；坏值一律按默认档
export const RETRIABLE_TURN_END_CODES;    // Set：可重试的 turn/end reason.error.code（现含 TOOL_ARGS_INVALID）
export const RETRIABLE_TURN_END_HINTS;    // 无 code（rc.2 / 老宿主）时按正文识别的稳定片段
export const RETRIABLE_TURN_END_SUFFIX;   // 拼在 TURN_FAILED_DIAGNOSTIC_PREFIX 那句后面的行动指引
export function isRetriableTurnEnd(record);        // -> boolean。**只认事实**：code 优先，无码再看正文；
export const isRetriableTurnEndForTest;    //    无法归类的 error 不算可重试（宁可漏判也不误导唤醒真死人）
export const RETRIABLE_STALL_PREFIX;      // '可以救活 '（进 Lead 行 / wait_agent 回执 diagnostics）
export function retriableStallNote(rows, failedBy, tasks);
                                    // -> 一句提示 | undefined。与 orphanOwnerNote 是一对、动作相反：
                                    //    orphan 说「别再等，reassign/release」；
                                    //    这条说「先别放弃，wake_teammate 让它自己重试」。
                                    //    带 tasks 时点名它名下还挂着哪几条任务（那是「别自己接手」最硬的证据）。

export function modelCoverageNote(rows);
                                    // -> 一句说明 | undefined。**只在混合情况**（有的队员有 model、
                                    //    有的没有）时返回；全有或全无时没有信息量。
                                    //    2026-11-15 第七轮：验收方把「14 个没有、3 个有」归因成
                                    //    「新队员有、旧队员没有，是数据迁移遗留」——归因错了。
                                    //    真因是 appliedRoutes 为**内存账本**，T6→T7 之间隔了 4028 秒
                                    //    的一次重启；字段存在性取决于「本进程内发没发过请求」。
                                    //    这里说明它，但**不填猜测值**（填错比留空更糟，见 2026-10-16 P1）。
export const ORPHAN_OWNER_PREFIX;         // '僵尸任务 '（进 Lead 行 diagnostics；与上面那条不同：
                                          //  ｜上面讲「这个队员死了」，这条讲「这条任务别再等了」）
export function orphanOwnerNote(tasks, failedNames, idLimit?);
export const STILL_WORKING_PREFIX;  // '仍在活动 ' —— wait_agent 超时回执上那条「它没卡住」的提示前缀
export function stillWorkingNote(rows, idleMsById);
                                    // 把「等超时了但目标还活着」翻译成可执行的一句话。
                                    // 2026-11-19 session-9677126a：Lead 连续 8 次只拿到 {timedOut:true}，
                                    // 把「跑得久」读成「卡住」，interrupt 掉一个正在干活（1266s/96 次调用）的队员。
                                    // 队员干活时不会往 Lead 收件箱塞消息 ⇒ 超时回执本来就不含任何进度信息。
                                    // -> 一句提示 | undefined。把「任务 status=in_progress 且它的
                                    //    ownerName 在 failedNames 里」的条目点出来，并给出下一步
                                    //    （reassign / release / delete）。**不自动改任务板** ——
                                    //    release 是 Lead 的决定（与 reportBoardFollowUps 同一条哲学）。
                                    //    2026-11-15 第七轮：验收方用三种死法（关团/中断/正常未交付）
                                    //    验证过同一后果，而收尾提示当时只报「已 claim 未交 N 条」，
                                    //    分不清「在干」与「已经死了」。
export function annotateFailedMembers(rows, failedBy);
                                    // -> 新数组；failedBy: agentId → {kind:'error', message?}。
                                    //    只写 role==='teammate' 那几行的 diagnostics，不新增字段、不改入参
// 2026-10-14 新增（任务板闭环；现场 session-00001000，见 §2.1 的预算上调记录）：
export const BOARD_CLOSURE_PREFIX;        // '任务板未闭环 '（进 Lead 行与 wait_agent 的 diagnostics）
export const BOARD_CLOSURE_ID_LIMIT;      // 6：提示里最多点名的条目数
export function boardClosureNote(tasks, idLimit?);  // -> 一句提示 | undefined（全闭环或读不到）；纯函数
export function annotateBoardClosure(rows, note);
                                    // -> 新数组；只把 note 追加到 role==='lead' 那一行的 diagnostics，不改入参
export function annotateMemberModels(rows, routesByAgentId);
                                    // -> 新数组；把队员行的 model 换成该队员最近一次请求**真的用上**的那份；
                                    //    官方那份是继承自 Lead 的 options.model；记不到就不动那一行
export const ROLE_RECOMMENDATIONS;      // 角色 id → {preset, batch}：「推荐」按钮的取值（12 个角色全覆盖）
export function recommendedRoleConfig(roleId);
                                    // -> {preset, batch} | undefined（表里没这个角色的推荐；调用方跳过它，不猜）
export const RECOMMENDATION_RULE;       // 那句规则文本（按钮 title 直接用，页面不复制一份）
export function askLeadMessage(question, blocking);  // -> 投递给 lead 的正文（含固定前缀）
export function deriveRole(name);   // 'verify-2' / 'verify-deep' -> 'verify'（最长角色前缀）；
                                    // 形状不是官方队员名 -> undefined（'scout-' / 'Scout' / 'lead'）
export function isValidTeammateName(name);
export function nextTeammateName(role, taken);
export function defaultConfig();    // {version, roles:{}}
export function sanitizeConfig(raw, log?);   // 永不抛错；坏字段丢弃并 log(msg)
export function resolveRoleRoute(config, role); // {provider,model,reasoningEffort?}|undefined
export function resolveRolePreset(config, role); // -> preset id | undefined（undefined = 跟随 Lead，不重绑）。
                                          //    与 resolveRoleRoute 的关键差别：模型/强度每请求实时读，preset **只在派队员那一刻读一次**
                                          //    （官方 select() 在会话已开播时抛 agent-preset/locked）。
export function roleBatchOn(config, role); // -> boolean（**默认 true**：只有显式 batch:false 才关）
                                           //    = 这名队员要不要在**自己的作用域**上声明官方第三档呈现 both
                                           //    （原生工具照常直调 + 另加 run_code 程序内批量调用）。声明口
                                           //    ctx.tools.presentAs(mode)（dsh-tools/lib/index.js:2810）；解析口 modeFor
                                           //    :2767-2774「最近的一层赢」；守卫：没有 ptcRuntime 就不声明（:2863-2865 装配期会抛）。
                                           //    ⚠️ 勘误表第 45 条：0.2.2-rc.1 起 both 档被官方删除，本开关改为直接
                                           //    决定呈现档——开=挂 ptc executor / 关=挂 native executor。
export function memberProfile(config, name); // -> {preset, mode:'ptc'|'native'}（T12 ① 节点档分段条的数据源）。
                                           //    当前配置对 deriveRole(name) 角色的档位组合：preset=undefined 即
                                           //    「跟随 Lead」；mode 与 applyMemberBatch 的 wantRunCode 同真值来源
                                           //    （发「配置意图」，实际挂载失败走诊断通道，不设第二份真值）。
export function resolveMemberRoute(explicitRoute, roleRoute, explicitEffort);
    // -> {provider,model,reasoningEffort?}|undefined；2026-10-01 修复的优先级：显式参数 >
    //    角色配置 > 两者都无(=undefined=跟随 Lead)。钉子**只**由显式参数产生（lib/runtime.js），
    //    否则「跟随 Lead」永不生效（勘误第 41 条）。
export function configuredRoleCount(config);
```

## 2. `lib/playbook.js`（已存在，只读）

```js
export const PLAYBOOK;            // 调度模式主提示词（preset scope）
export const TEAM_POLICY;         // 团队协作策略（agent scope，开启后） **2026-12-07（第八轮）**：加「可重试的失败先救，别自己接手」（真机 session-89e330f4，用户投诉 Lead 放弃可救队员）；同一提交内**先做真减法**——把原 §五 的「队员停了没交 → wake_teammate」与新条目合并成一条（两条讲的是同一个动作的两种触发），385→244 字符，**净减 141，未抬上限**。 |
export const TEAMMATE_CARD;                // 注意：已替代 teammateCard(roleId)：与角色无关的共享队员卡（见 §0.1 第 4 条）
export function teammateBrief(roleId, name); // 角色简报，由 spawn_teammate 拼进 Lead 的派活提示词
export function enableInstruction(rawInput); // 否 已删除（见 §0.1 第 38 条）：命令路径改用 teamCommandLine(rawInput)，工具路径不再注入
export const DISABLE_INSTRUCTION;            // 否 已删除（见 §0.1 第 38/40 条）：工具路径的状态说明改走工具返回值 diagnostics
export function teamCommandLine(rawInput);   // 是 /team 注入的 user 消息正文 = 用户原文那一行（可能是 '/team'）
export function wakeInstruction(name, note); // 是 wake_teammate 发给队员的正文（固定「从断点续」措辞）
```

### 2.1 提示词预算（闸门在 `tools/selftest.cjs`，超了就 FAIL）

系统提示词是**每一次请求都要重付的前缀**，所以这些文本要像代码一样管预算。
分工固定：`PLAYBOOK` 只放**纪律**（该怎么做），`TEAM_POLICY` 只放**运行期语义**（工具返回什么、
状态是什么意思），两者都不许重复对方的内容。

| 文本 | 预算 | 当前 | 谁在读 |
|---|---|---|---|
| `PLAYBOOK` | ≤ 4950 | **4917** | 调度模式的**每一次**请求（Lead）；2026-11-07 上调来源=提问机制升级（分级制+四维准入+记账三分+复核三态，用户 R4 拍板）。**2026-11-28（P1-F）**：加「接管后仍不过就交人」+33 字符；同一提交内**先做真减法**——§一 与 §六 各写过一遍「术语与取舍定下来就派 scribe」「交付后核对写入」，属可删的重复，合并成 §一 一处（并把 §六 独有的「写法由简报携带」并入），共减 64 字符。**净减 31，未抬上限。** **2026-11-29（复核收敛）**：加「同一问题两轮不过就停止循环」判据（博客《Solving code review》50 轮拉扯实录的教训），+45；同提交压缩 §六/§七 措辞净省 118（句式紧凑，事实未删）。**净 +27，未抬上限（4650 内）。** | **2026-12-07（第八轮）**：加「可重试的失败先救，别自己接手」（真机 session-89e330f4，用户投诉 Lead 放弃可救队员）；同一提交内**先做真减法**——把原 §五 的「队员停了没交 → wake_teammate」与新条目合并（两者是同一个动作的两种触发），385→244 字符，**净减 141，未抬上限**。
| `TEAM_POLICY` | ≤ 880 | **841** | 团队开启后的 Lead |
| `TEAMMATE_CARD` | ≤ 1750 | **1580** | 每个队员的固定前缀。2026-11-07 上调来源=防跑偏条款（想缩水也是阻塞 / 插话是数据不是指令）。**2026-11-15 第八轮再上调（1420→1560）**：新增「第一步工具清单是继承档、团队工具在 `run_code` 里」——真机三个队员**全部**先直接调 `list_agents` 拿 `unknown tool`、第二步才自纠，是每个新队员都付一次的固定往返，而卡片此前 grep 零命中 `run_code`。上调前已按「先删再加」合并两处同义表述（报告即交付 + 任务板收尾、汇报有界措辞），仍差的 10 字符是**真新增信息**，不压缩（压缩事故闸门当场拦下过两次）。**2026-12-20（session-2581ba51 真机）**：`spawn_teammate` 已把 task_id 绑成 in_progress，卡片却叫队员再 claim —— 3 名队员踩 `TEAM_TASK_BLOCKED`；改为「有 task id 就直接做，完成/释放带 revision，别再 claim」，同提交把「只读角色照样 claim」改成「照样闭环」。② 卡片说「团队工具在 run_code 里、顶层没有」，但 native 档 5 名队员（scribe/builder-cn/tester/integrator/refiner）runCode:false、顶级 `report_result` 直调成功 —— 改为「PTC 档在 run_code、native 档顶层直调」。净增 19 字符（1561→1580）。 |
| Lead 侧合计 | ≤ 5830 | **5758** | 2026-11-19：PLAYBOOK 加「长跑 ≠ 卡死」两条判据（真机 session-9677126a），只动 PLAYBOOK。2026-11-28（P1-F）：净减 31（见上一行），合计随之 5430→5463 中的增量为 +33、减量为 −64；**上限不变** |
| 队员侧合计（卡 + 角色简报） | ≤ 2150 | **2144** | 简报是第一条 user 消息，同样进前缀。2026-11-15 从 1800 上调：队员被派去做权限清点时，把工具表里的 write/edit/pwsh 误读成"我已获授权写"，花整轮质疑并写了两条阻止验收的未决项（真机 session-987dedcf seq 974，它自己写明"未实际调用写类工具"）。补的四点（工具不按角色裁剪 / 工具存在≠被授权 / 团队工具按队员身份装 / 只读角色照样 claim 与交报告）**逐条比对过 TEAMMATE_CARD 原文，一句都没有** —— 不是可删的重复，而是把「纪律 ≠ 能力边界」讲清楚 |

> 2026-10-09 上调上限（3800→3900、1150→1200、合计 4900→5000 / 1550→1600）：新增用户要求的
> PTC 借鉴纪律（批量取证 / 先过滤后汇报），并修回同一次压缩中**误删的细节**（URL、「不知道就说
> 不知道」、`ask_lead` 之外的备选路径、blocked 的判据、冻结文件的举例与「让 Lead 判断」）。
> **教训**：压缩要合并同义表述，不许删事实——为守住上限而删信息是本末倒置。selftest 里同时
> 有专项断言钉住那些细节不许再消失。
>
> 2026-10-13 上调 PLAYBOOK 上限（3900→4000，实测 3899→3988）：唯一来源是第一章那条**新信息** ——
> 提问必须用 `ask_user_question` 弹**卡片**，不许把问题写成正文再结束回合。旧文本更短（它写的是
> 正文排版「**Q1 — <标题>**：<正文>」/「推荐：<推荐答案>」+「然后**停下来等**」），而**那套排版本身就是
> bug**：Lead 照做 → 回合结束 → 用户必须再发一条才能继续（= 会话断；实测 session-00001001
> seq 19 正文提问 → seq 21 turn/end → seq 26 用户自己打字纠正 → seq 27 才用卡片）。所以这次不是
> 往上堆，是把一条错指令换成一条对指令，并且**理由必须留在模型可见的文本里**（没有理由它不遵守）。
> 同时 `presets/dispatch-mode.patch.yml` 的 `tool-ask-user.timeout` 从 600 改为 **-1**：有限期限到期
> 返回 `{"pending":true}`，等于**在没有答案时把模型放行**，之后的答案以另一条 user 消息在新回合送达 ——
> 那是同一个「断」的第二条路径（实测本机 4 个会话真出现过 pending）。selftest 有闸门钉住 -1。
>
> **2026-12-04 上调（PLAYBOOK 4650→4950、CARD 1560→1750、合计 5510→5830）**：唯一来源是用户新需求
> 「加上队员之间发消息」——新增的是两条**此前完全不存在**的协作路径（队员→队员的取证包投递、
> 以及 Lead 派活时要指定这条路径），两处措辞都已压到只剩 `claims/commands/logs/concerns` 四个字段名。
> 依据：官方 `subagents.sendMessage` 本来就允许队员互发（只拒发给自己，manager.ts:570-571），
> 真正卡住的是 `list_agents` 的树根解析（同批已修，见 §2 的 2026-12-04 条）。
>
> 2026-10-14 上调四段预算（4000→4250 / 800→880 / 1250→1400 / 合计 5000→5150 与 1650→1800）：
> 唯一来源是**任务板闭环**这一条新纪律。依据取自 session-00001000 的会话日志——Lead 在 14:13:09
> 用 `team_task_create` 建了 4 条任务（seq 81/84/87/90，全 pending 无 owner），到 18:54:48
> turn/end（seq 1697）**再没有一条** `team/task` 记录；Lead 的 329 次 tool/call 里
> `team_task_update` 为 0，7 个队员的 tool/call 里 `team_task_*` 总计为 0（工具都在它们的
> 目录里，从各自 request/header 数出来的），而 7 个队员全部交了 `report_result` completed。
> 旧文本提过 `team_task_create` 的名字（所以「装了没人提」那条闸门是绿的），却没有任何一句
> **要求收尾** —— 这次补的就是那一句，加四处联动（report_result 对账 / spawn 绑定 / list_agents 与
> wait_agent 报未闭环数）。按「先删再加」已合并一处同义表述（队员卡「别灌整段 dump」与
> 「不贴整段日志、整个文件或长篇代码」同义，删前者），并逐句收紧新文案。
>
> 2026-10-15 **下调** 1740→1732（唯一来源是删掉简报首行的英文角色名）：用户先问「双语会不会
> 让模型读一遍中文、读一遍英文」，我量完账才动手 —— 12 个 `labelEn` 里 **11 个就是 `role.id`
> 的 Title-Case 改写**（scout→Scout、red-team→Red Team…，唯一例外 verify→Verifier 也只是同词形
> 变化），而 id 在同一行里已经用反引号给过，所以英文侧对模型是**纯重述**；承载区分度的是中文
> `label`（五个审查类角色的英文侧全是 …Auditor/Critic/Verifier，靠英文分不出来）。
> 每个队员省 8~19 字符（scout 8、frontier-auditor 19，平均 12），12 个角色合计 143 字符。
> 这是**补完一次迁移**，不是新方向：勘误表 §0.1 第 11 条记着「identity prefix 照抄官方英文」
> 早被整体替换成中文 `teammateBrief`，那个 ` / labelEn` 尾巴是那次留下的化石。
> `labelEn` **字段保留**：配置页角色行仍用它给人显示英文名（`lib/client.js:3563` 的 `role.labelEn`），字段契约见 §1 的 ROLES 行；
> 删的只是「进模型读的那半」。
> selftest 有一条专项闸门钉住「简报里不许出现任何 labelEn」并同时兜住角色区分
> （12 份简报必须互不相同 + 中文 label 不许重名），删错一侧会当场红。

改这四段文本后必须重跑 `node tools/selftest.cjs`：那条闸门会拿上面的数字与模块实测长度对账
（`README` 里的旧副本已随文档精简移除，现在这份表是唯一真值）。

## 3. `lib/runtime.js`（`builder-host` 写）—— 三模块共用单例

**这是唯一持有可变状态的模块。** `lib/index.js` 与 `lib/preset.js` 都 `import` 它；
两者解析到同一文件 URL，因此 Node ESM 模块缓存保证是**同一实例**。

```js
/** 注意：只对了一半：只有需要 ctx 的函数才收 ctx（见 §0.1 第 5 条）。本模块不 import 任何 dsh 包。 */

export async function getConfigPath(ctx);        // -> Promise<string>；<dshHome>/dispatch-agent-team.json
export async function loadConfig(ctx);           // -> 净化后的配置（磁盘为准，带 mtime 缓存）
export function peekConfig();                    // -> 最近一次成功读到的配置（同步，永不抛错；未读过返回 defaultConfig()）
export async function saveConfig(ctx, raw);      // -> {ok:true, config} | {ok:false, error:string}
                                                 //    净化后原子落盘（write tmp + rename），并立即更新 peekConfig()
export async function listModelCatalog(ctx);     // -> {groups:[{id,name,models:[{id,name,reasoning?:{efforts:[{id,name}],defaultEffort?}}]}], failures:[]}
export async function listTeammatePresets(ctx);  // 2026-10-15：-> {presets:[{id,name,available,reason,detail?}], notes:string[]}
                                                 //    白名单三个 id 乘 注册表现状：现读 agentPresets.list() 并筛掉 broken（与官方选择器同源），
                                                 //    只发事实（reason = not-registered / broken / 空），句子由页面拼；永不抛错。
export async function warmExecutorModules(ctx);  // 2026-12-14：-> Promise<void>；激活期（lib/index.js apply 第 0 步）
                                                 //    经宿主 loader.import 预热呈现档模块，**按候选表逐个试**：
                                                 //      REGISTRY_PACKAGES.native = [dsh-tool-registry-native, dsh-tool-executor-native]
                                                 //      REGISTRY_PACKAGES.ptc    = [dsh-tool-registry-ptc,    dsh-tool-executor-ptc]
                                                 //    顺序 = 新名优先、旧名兜底（两代包**不同时存在**：0.3 的 asar 里
                                                 //    tool-executor-* 零命中，0.2.2 里没有 tool-registry-*）。
                                                 //    命中的包名记进 executorModules.packageName 与诊断（registry=/executor= 可见）。
                                                 //    永不抛错：失败只记诊断并留空槽位，declareMemberMode 走诚实降级路。
export async function preflightRoute(ctx, route);// -> {ok:boolean, route, diagnostics:string[]}
                                                 //    有 reasoningEffort 但该模型未广告 / 不在列表里 => 丢掉该字段并记 diagnostics，
                                                 //    route 仍可用（ok 保持 true）。provider/model 无法解析 => ok:false。
export function isEnabled(agent);                // -> boolean（按 agent.id 记账；root 开启后其后代视为继承开启）
export async function enable(ctx, agent, opts);  // opts: {source:'command'|'tool'|'boot', rawInput?:string, extra?:string}
                                                 // -> {ok:boolean, enabled:boolean, member:boolean, diagnostics:string[]}
export function disable(ctx, agent);             // -> {ok:boolean, wasEnabled:boolean}
export function status(agent);                   // -> {enabled:boolean, role:string|undefined, route:object|undefined,
                                                 //    domain:boolean|null, restrictedTools:string[]|undefined, diagnostics:string[]}

// —— 以下是**其它模块以代码形式调用**的契约。selftest 有一条双向对账会验证这张表：
//    别人用了而这里没登记 -> FAIL；这里写了而 runtime 没有 -> FAIL。改名/新增必须同步。
export const TEAM_POLICY_ORDER = 600;      // 团队事实段的 order（官方槽位同为 600；写 60 会插错位置，§0.1 第 6 条）
export function peekRevision();            // -> number；配置文件的修订号（HTTP 保存的 revision CAS 用它）
export function notes();                   // -> string[]；注册期信息快照（浅拷贝）
export function diagnostics();             // -> string[]；故障快照（浅拷贝，外部改不到内部数组）
export function recordBootNote(message, kind); // 记一条注册期记录；kind='info' 走信息通道，其余走故障通道
export function inject(agent, text, attachments?); // 把 text（+ 可选的宿主已准入附件块）作为 user 消息
                                           //    投给该 agent 的下一个 turn；**抛错**而非返回 {ok:false}，
                                           //    否则 preset.js 的 tryInject 会把失败当成功（静默吞错）。
                                           //    附件块放在正文**之前**，与官方 /plan 注入同形（§5.2）
export function pinSpawnRoute(name, route);// 给某个队员钉路由；**只**由 spawn 的显式参数产生（§0.1 第 41 条）
export function installedMemberNames();    // -> string[]；本进程 installed 账本里的队员名（同步、零延迟）。spawn 判重第三来源：provisioning 窗口期 listMembers/投影都查不到刚建的队员（2026-11-29 真机 session-e1988689 的 P1），installed 恰好盖住这个窗口；队员 dispose 时删行，历史累计口径仍由 listMembers/historical 负责
export function noteRejectedSpawnName(name); // 官方 spawnTeammate 拒绝某名字时入账（只增不减；官方语义=队员名永不复用）
export function rejectedSpawnNames();      // -> string[]；官方拒绝名账本。spawn 判重第四来源：dispose 后 catalog 异步落盘延迟窗口内，三源都缺刚 dispose 的名字而官方 reserveName 用内存态判得准（2026-11-29 第五轮真机 9/9 复现的 dispose 后瞬时撞名）
export function watchAgents(ctx);          // 幂等订阅 agent/created、agent/disposed、session/event（截断记账的入口）
export function reconcileAgents(ctx);      // 给所有活体 agent 补齐安装：冷恢复 + 补装的统一入口
export function forceSyncMember(ctx, agent); // 给**刚派出去**的队员立刻装工具面（rc.3 的 agent/created 早于 resident 登记，靠事件装不上）；
                                            // 返回 {ok, reason?}。spawn_teammate 派完立刻调它，agent/created 再用微任务补一次。
export async function watchConfigFile(ctx);// 盯配置文件所在目录（重装语义先收旧）：绕过配置页直接改盘 200ms 内刷新快照。
                                            //    T9-3 实机根因闸门之一；watch 目录而非文件 = 对 saveConfig 的 tmp+rename 免疫。
                                            //    永不抛错（失败只记诊断）；index.js apply 在 await loadConfig 首读之后调用
export function disposeAll();              // 卸载全部注册并清内部状态（含截断账本与保活计时器）
export function setStatusRefresh(fn);      // 注入「重算并写状态文件」的回调（lib/index.js 用它做 settled 阶段重写）
export function installKeepalive(ctx);     // 挂 llm/stream 瀑布（缓存保活 + 统计）；幂等
export function keepaliveStats();          // -> 保活/缓存命中统计快照（插件页与状态文件都读它）
export function recentReports();           // -> {items[], dropped, cap}；items 是最近的队员报告（浅拷贝）
// 2026-12-04 新增（append-only 决策台账，从 dsh-leader 的 lib/audit.js 借来的手法）：
export function recordAudit(event, fields); // 从别的模块记一条决策台账；永不抛（旁路观测）。
                                           // event 必须在 lib/audit.js 的 AUDIT_EVENTS 白名单里；
                                           // fields 只放短标量 —— 台账**不记正文**是硬纪律。
export function auditStatus();             // -> {path, fileName, writeFailures}；写失败计数要暴露，
                                           //    否则「台账写不进去」这件事会静默（对方的同款教训）。
export function readAudit(limit);           // -> 最近 limit 条决策（新的在后）；文件不存在返回 []
                                            //    dropped = 被记录上限挤掉的条数（面板要如实说「另有 N 条未展示」）
export function recordReport(name, report);// 记一条队员报告：report_result 的落账口；**返回记录对象**（供下面那条补写）
export function markReportDelivered(entry, delivered);
                                            // 投递**之后**补写该记录的 delivered：
                                            //   插件页记录与 Lead 邮箱是两套口径，不补写就会出现
                                            //   「页面显示已交报告、Lead 从未收到」（2026-10-05 审查 §1-⑤）
export function verdictReport(target, verdict);
                                            // 给一份已交付的报告写质量判定（Verifier）。
                                            //   target = 报告作者名或任务 id；verdict = {by, state, reason?}
                                            //   **独立性是算出来的**：by 与报告作者同名 → 一律落 self-claimed，
                                            //   传什么都改不了（requested 保留原请求，便于面板显示「被降级」）。
                                            //   调用方是 lib/tools.js 的 report_result（by 取调用者名，不取模型自述）。
export function truncatedMemberIds();      // -> Set<agentId>；上一轮撞输出上限且未交付的队员（list_agents 标注用）
export function retriedMemberIds();         // -> Map<agentId, 摘要>；最近一次 llm/retry 的记录（list_agents 标注用）
export function appliedMemberRoutes();      // -> Map<agentId, {provider?, model?, reasoningEffort?}>；该队员
                                            //    最近一次请求**实际写进请求对象**的路由（list_agents 校正 model 用；
                                            //    覆盖失败退回原配置时不记 = 宁缺毋滥）
export function noteRetryEvent(agentId, data); // 重试账本的唯一写入点（监听器与测试共用）
export function clearRetryEvent(agentId);   // 新一轮开始时作废旧码（不跨轮沿用）
export function noteTurnEndReason(agentId, kind, detail?); // 截断账本 + 失败账本的唯一写入点（监听器与
                                            //  测试共用）。kind==='error' 时把 detail（官方 turn/end 的
                                            //  reason.error.message）截到 160 字记进失败账本；
                                            //  任何非 error 的收尾都会清掉该队员的失败记录
export function noteTurnStart(agentId);     // 「这一轮在跑」账本的唯一写入点（turn/start 监听器与测试共用）。
                                            //   关团推迟拆装的判据就是它：正在跑的队员不能立刻拆 executor
export function settleTurnEnd(agentId);     // turn/end 时收回「在跑」并兑现被推迟的拆装；返回是否真的拆了一个
export function failedMemberIds();          // -> Map<agentId, {kind:'error', message?}>；最近一次 turn
export function noteMemberActivity(agentId, at);   // 队员活动记账的唯一写入点（session/event 监听器调用）
export function memberIdleMs(agentId, now?);       // 距上次活动多少毫秒；**没有记录返回 undefined**（不是 0）
export function memberActivity();                  // 快照 Map<agentId, 时间戳>
export function recordAcceptanceFiles(taskId, files); // 任务 id -> 冻结验收文件（P0-A，2026-11-28）。
export function acceptanceFilesOf(taskId);         // -> string[]；没有记录时是**空数组**（不是 undefined）
export function reinstallFrozenGuard(ctx, agent);   // 按**当前**任务板重装该队员的冻结守卫；
                                            //   -> {ok, installed?, frozen?, reason?}
                                            //   为什么必须单独存在：spawn 的真实顺序是
                                            //   建队员 -> forceSyncMember（装工具面）-> reassign 绑任务，
                                            //   而冻结集靠在办任务的 owner 认领 —— 装工具面那一刻任务还没绑，
                                            //   守卫装不上且之后没有任何重装触发，口子会永久关着。
                                            //   tools.js 在 reassign 成功后调它（有闸门钉住这个顺序）。
                                            //   为什么自己记一份：官方 createTask/updateTask 只认它自己那几个键，
                                            //   塞新键要么被丢要么报错。进程内即可 —— 它的用途是保护**正在跑**的队员。
                                            //   runtime 的冻结守卫与 tools.js 的返回值回填读同一份账本；
                                            //   缺这两个键 = 守卫永远拿不到冻结集 = 静默失效（有闸门钉着）。
                                            // 2026-11-19：wait_agent 超时只回 {timedOut:true}，
                                            // 在跑的队员与卡死的队员在 Lead 眼里一模一样 —— 这三个口就是补这个缺口。
                                            //   **以错误结束**的队员（list_agents 标注用）。与 truncated 不同：
                                            //   agent/disposed **不清**它 —— 可续期子代理每轮结束都会 disposed，
                                            //   清了就等于把「它刚才是怎么死的」这条唯一证据抹掉
export function noteAppliedRoute(agentId, route); // 路由账本的唯一写入点（installRouteOverride 与
                                            //   测试共用）；provider/model/reasoningEffort 三个键都只收非空白字符串，
                                            //   全空则整条不记（宁缺毋滥：记了就是把没用上的报成用过）
export function clearAppliedRoute(agentId);      // 作废该队员的记账（卸载时调用）
export function sessionMemory();           // -> 会话级团队记忆快照（含 restoredThisProcess）
export async function historicalMemberNames(ctx, sessionId);
                                            // -> string[]：该团队**历史累计**的队员名（不含 lead），来源先投影缓存、
                                            //    后 Lead 日志里的 team/member 事件。spawn 判重必须用它 ——
                                            //    官方队员名**永不复用**（roster 历史累计，phase 只转 active/failed、
                                            //    从不移除），而 listMembers 只返回当前在册的行。两套口径不一致时，
                                            //    插件给出的"改成 X"会被官方以"历史记录里已经用过"再拒一次
                                            //    （2026-11-10 真机 session-7cb008a5 seq=102）。
                                            //    拿不到返回 []（调用方退化成活体名单，不阻断创建）。
export async function teamGraph(ctx, sessionId);      // 工作区画布数据源：从任一成员会话回到 Lead，
                                            //    折叠出 {nodes, edges, tasks, totals}（lib/graph.js）。
                                            //    每个节点带 `taskTip` = **结构化**归属清单
                                            //    `{total, rows:[{id,status,revision,subject?}], omitted}`（该成员名下
                                            //    未删除的共享任务条目；`rows: []` = 没有）。归属在**服务端**算
                                            //    （只有宿主读得到 listTasks），**句子在浏览器拼**（2026-10-14 i18n）：
                                            //    服务端拼中文等于把界面语言焊死在宿主半，而知道 active 的只有浏览器。
                                            //    同一理由用在折叠工具组（只发 `count`）与回合结局（只发
                                            //    `reason/message/code`）。判据见 §6:1023「服务端发事实，浏览器拼句子」那条。
                                            //    每个**队员**节点另带 `profile = {preset, mode}`（T12 ① 节点档分段条；
                                            //    Lead 不带）。口径 = **当前配置**对 deriveRole(name) 角色的解析
                                            //    （roster.memberProfile）：preset=undefined 即「跟随 Lead」；
                                            //    mode ∈ 'ptc'|'native'，与 applyMemberBatch 的 wantRunCode 同真值来源。
                                            //    发「配置意图」不发「实际挂载结果」：挂载失败走诊断通道，不设第二份真值。
                                            //    未开团队 → {ok:false, notEnabled:true}，页面据此提示先 /team。
                                            //    ── 卡片右上角的「此刻在干嘛」角标（2026-11-12 用户要求）──
                                            //    每个节点另带活动状态四件套，全部来自**事件事实**（不猜）：
                                            //      `activity`     ∈ 'thinking' | 'replying' | 'tool' | 'retry'
                                            //                      | 'compaction'，**回合结束后是 undefined**
                                            //                      （那一格描述「正在发生的事」，不是死活）
                                            //      `activitySince`  该状态的起始事件时刻（ms）
                                            //      `activityTool`   activity==='tool' 时正在跑的工具名
                                            //      `activityCode`   activity==='retry' 时最近一次失败的 code
                                            //    折叠判据（lib/graph.js 的 touchActivity）：turn/start 与 step/start → thinking；
                                            //    assistant/message 按 content **最后一块**定性（reasoning=thinking、text=replying）；
                                            //    tool/call → tool（带名字）；tool/result → 还有并行调用就仍是 tool、否则 thinking；
                                            //    llm/retry → retry（带 failure.code）；compaction/start → compaction；
                                            //    turn/end → 全部清空（不清会让卡片停在上一轮最后一个动作上）。
                                            //    同一状态连续出现**不刷新起点**（否则「思考中」永远显示 0s）。
                                            //    ⚠️ 死会话的残留动作**一律抹掉**（activityOf 用 liveNowOf 判活）：持久快照
                                            //    很可能停在「调用 pwsh」，而那个会话早就结束了 —— 那是比不显示更糟的谎。
                                            //    两侧状态集合由 selftest 闸门钉死一致（lib/graph.js 的 ACTIVITY_KINDS ↔
                                            //    lib/client.js 的 ACTIVITY_KINDS）。
                                            //    返回另带两个**结构化**字段（2026-10-14/15 加的）：
                                            //    `historyRecovered` —— 成员名单是否来自历史恢复。浏览器半原来靠
                                            //    `notes.some(n => n.includes('团队可能已结束'))` 判断，那是把**界面
                                            //    文案当协议**用：换语言或改一个标点，琥珀色快照标记就静默消失，
                                            //    而底栏仍写「真实会话日志」—— 用户以为团队还在跑。
                                            //    `toolLabels` —— 官方 tool.title.* 的**两种语言各一份**
                                            //    `{titles, titlesEn, generic, genericEn}`（同一条展开规则：驼峰键 +
                                            //    下划线小写键 + 别名表）。服务端不知道界面语言，所以两份都发、
                                            //    浏览器按 active 挑。与官方逐字一致由 drift-check 两侧都比对。
                                            //    **口径**：每个会话只统计「它自己的事件」，必须跳过
                                            //    fork 继承来的父会话前缀（官方 eventAt(seq) 是裸下标、
                                            //    含前缀；ownEvents()/isOwnSeq() 才是排掉它的 API）。
                                            //    不跳的后果（2026-10-08 实测）：3 个 fork 成员各带
                                            //    884 条 Lead 历史 → 底栏总 token 多算 40659870（+28.8%）、
                                            //    承接边 32（真值 14）、队员的 wrote/read/todo 全是 Lead 的。
                                            //    判据：session.inheritedEventCount，拿不到就扫
                                            //    subagent/descriptor 的位置（ownStartSeq/ownStartOfEvents）。
export async function teamConversation(ctx, sessionId, targetId, limit?);
                                            //    浮动窗口的对话尾部。**只**允许读该会话所在团队
                                            //    （Lead 或任一成员）的会话，越权 targetId 直接拒绝。
                                            //    同样跳过 fork 继承前缀（否则浮窗里显示的是 Lead 的对话）。
                                            //    白名单与 teamImage 共用 teamAllowedSessions（防两处漂移）。
export async function teamDetail(ctx, sessionId, targetId, key);
                                            //    浮窗展开层（2026-10-14）：按**行身份**取那一行的
                                            //    输入/输出全文。key 三种形状与 lib/graph.js 的 detailKey
                                            //    同源：`call:<callId>` / `turn:<turn>:<step>` / `msg:<id>`。
                                            //    授权与 teamConversation/teamImage 共用 teamAllowedSessions
                                            //    （拿到的是会话正文，放开一边就是越权读取的口子）。
                                            //    对话行只带 hasDetail 标记，**用户点开才调这个 op**：
                                            //    抽屉每 1.2~3 秒轮询，把全部工具参数与结果挂上行
                                            //    等于每轮把载荷放大几十倍（单次返回另有 DETAIL_MAX 上限）。
export async function teamSendImages(ctx, sessionId, targetId, text, images);
                                            //    工作区抽屉：**带图片**发消息（与官方对话页一致的
                                            //    上传能力）。用户 2026-10-10：「要支持直接在弹窗上传
                                            //    图片，和官方的对话页面应当一致」。
                                            //    图片块形状 `{type:'image', data:<canonical base64>,
                                            //    mediaType, name?}`，由官方
                                            //    `attachments.admitPromptContent` 落盘：
                                            //      * dsh-attachment/lib/types/index.js 的
                                            //        `admitPromptContent` → 对 image 块调
                                            //        `admitEncodedImages`；
                                            //      * dsh-attachment/lib/types/admission.js 的
                                            //        `admitEncodedImages` 做 **canonical base64 校验**
                                            //        （decode 后再 encode 必须与原文逐字相同，否则
                                            //        INVALID_IMAGE_BASE64）+ 张数/总字节/mediaType 白名单。
                                            //    「只有图片、没有文字」是合法 prompt：
                                            //      dsh-api-session-controller/lib/index.js:649
                                            //      `hasPromptContent = content.some(part =>
                                            //       part.type !== 'text' || part.text.trim() !== '')`。
                                            //    分流与 signal 要求同 teamSend（两处都是必填第二参数）。
export async function teamImage(ctx, sessionId, targetId, attachmentId);
                                            //    浮动窗口：读一张**会话日志引用过的图片**，返回
                                            //    `{ok, data:<base64>, mediaType}`，供浮窗真正渲染。
                                            //    用户 2026-10-10：「图片无法正常渲染！」（此前
                                            //    extractConversation 把 image 块降级成文本 `[图片]`）。
                                            //    走官方 `sessionController.attachment({sessionId,
                                            //    attachmentId})`（dsh-api-session-controller/lib/index.js:3105）
                                            //    —— 该 API **带授权校验**：只允许读被该会话日志
                                            //    引用过的图片（同文件 :919 referencedImage），
                                            //    否则抛 attachment authorization unavailable。
                                            //    ⚠️ 签名只有**一个参数**（没有 signal，与 prompt 不同）。
export async function teamQuestions(ctx, sessionId, targetId);
                                            //    工作区聊天框：读某个成员「向用户提过的问」
                                            //    （`ask_user_question` 工具调用）。数据源是**会话日志**
                                            //    而不是官方 `userQuestions` 投影 —— 后者只跟踪
                                            //    `mode: "timed"`，本机默认 legacy → 投影恒空且不报错
                                            //    （dsh-user-questions/lib/types/projection.js:200-215）。
export async function teamSend(ctx, sessionId, targetId, text);
                                            //    工作区聊天框：发一条用户消息。**必须按会话类型分流**：
                                            //    Lead → `sessionController.prompt({sessionId,content,mode:'queue',requestId}, signal)`
                                            //      （dsh-api-session-controller/lib/index.js:850 是内层实现；
                                            //       **:3096 才是服务暴露的那层**：`prompt(request, signal)`，
                                            //       且 :3097 `signal.throwIfAborted()` **不判空**）；
                                            //    队员（origin==='subagent'）→ prompt 恒被拒
                                            //      （同文件 :126-132 对 origin 恒 true → `session/agent-busy`），
                                            //      改走 `subagents.prompt({parentSessionId,childSessionId,
                                            //      mode:'continuable',delivery:'queue',content}, signal)`
                                            //      （dsh-subagent/lib/index.js:3010；signal 在 :967 被
                                            //      `inputs.signal.throwIfAborted()` 直接调用）。
                                            //    ⚠️⚠️ **两个通道的 signal 都是必填的第二位置参数**。
                                            //      漏传会抛 `Cannot read properties of undefined
                                            //      (reading 'throwIfAborted')` —— 用户 2026-10-10 报的
                                            //      「所有和发送有关的操作都失败」就是这个（Lead 分支漏了；
                                            //      integration-test 的旧桩只收一个参数所以一路绿灯，
                                            //      现已让桩复刻官方的 signal 契约）。
export async function teamAnswer(ctx, sessionId, targetId, callId, answers);
                                             //    工作区提问卡：回答一次 ask_user_question。两条通道依次：
                                             //    ① `userQuestions.answer(agent, callId, {answers})`
                                             //      （dsh-user-questions/lib/index.js:552）—— 只对
                                             //      **continued** 态有效（:554），答案写成
                                             //      `user-question-reply` 用户消息（:561-582，官方投影
                                             //      判「已回答」的同一条记录，projection.js:261-267）；
                                             //      队员抛 DELEGATED_CALLER（assertLiveRoot :531-535）。
                                             //    ② 兜底：格式化成一条消息走 teamSend（queue 投递，
                                             //      **不打断当前轮**）。返回 {ok, via:'userQuestions'|'message'}。
                                             //    ⚠️ 不做「插件注册 user-questions/request waterfall 抢答」：
                                             //      官方 client 已占该席位（dsh-client-ui-user-questions/
                                             //      lib/client.js:1927），抢单会挤掉官方提问卡造成双答案。
                                             //    已回答判定在**数据层**：extractQuestions 配对
                                             //      tool/result 的 answers 批次（实测已答提问都有 result）。
export async function leadForSession(ctx, sessionId); // 上面几个共用的「成员会话 → Lead agent」解析：
                                            //    先按 id（含/不含 session- 前缀两种键）找活体 agent，
                                            //    再用域服务 membership.root 回到 Lead。
```

### 3.1 `enable()` 必须做的事（顺序固定）

对**调用者 agent**（root）：
1. 幂等：已开启则直接返回。
2. 记 `enabledRoots.add(rootId)`；把 rootId→disposers[] 存起来。
3. 在 **`agent.ctx`**（不是宿主 ctx）上注册：
   - `ctx.systemPrompt.section({ name: 'dispatch:team-policy', order: 600, text: TEAM_POLICY })`  ← 注意：是 **600**，不是 60（§0.1 第 6 条）
   - 九个团队工具（见 §4）
   - `agent/request` waterfall 监听（仅当 root 自己也有角色配置时；一般没有，可跳过）
4. 对所有 `ctx.agents.list()` 里**已经存在**的本团队队员补装（冷恢复/重开同理）；
   并对 root 的**每个** `agent/created` 以后创建的队员，在其 `agent.ctx` 上注册（注意：现行实现比本文档多三步，见 §0.1 第 7/8 条）：
   - 共享队员卡段 `ctx.systemPrompt.section({ name: 'dispatch:teammate-card', order: 600, text: TEAMMATE_CARD })`
     —— **与角色无关**，所有队员逐字节相同（旧写法 `teammateCard(deriveRole(name))` 已删除）
   - **清空**被摘掉工具的用法段（`TEAMMATE_SECTION_MUTES`：`tool:goal` / `tool:workflow`，同名空段遮蔽）
   - **收窄继承面工具** `ctx.tools.restrict({ deny: [name] })`，逐个名字 try/catch（`TEAMMATE_TOOL_DENY`）
     —— **`skill` 故意不在名单里**（见 §3.4）
   - 只有 **10 个**团队工具（`MEMBER_TEAM_TOOL_NAMES`；= 官方九个去掉 `spawn_teammate` / `interrupt_agent`，再加队员专用的 `report_result` / `ask_lead` / `handoff_evidence`）
   - **模型/强度覆盖**（见 §3.2）
   - 另外尽力注册一个**同名空段** `dispatch:playbook`（order 1、text `''`）来遮蔽 preset 层的
     Lead 方法论段；**如果注册抛错就吞掉并记 diagnostic**，不要因此让 enable 失败。
5. 注册必须经过 `agent.ctx.effect(...)` 或把 disposer 收进本 root 的记录里——
   **插件卸载不会自动回卷 agent.ctx 上的注册**（官方 tool-agent-team 就是这么做的）。

### 3.2 队员模型/强度覆盖（核心机制，零改官方包）

在**队员自己的 agent scope** 上装一个 `agent/request` waterfall。写法照 0.1.7 官方
`dsh-agent/lib/types/model-selection.js` 的 `installModelSelection`（同目录同名，官方在
`dsh-agent-loop/lib/index.js:1179` 调用这个 waterfall）：

```js
const dispose = agent.ctx.on('agent/request', async (_payload, next) => {
  const resolved = await next();
  const route = /* 该队员的最终路由；没有覆盖就返回 resolved */;
  if (route === undefined) return resolved;
  const { reasoningEffort: _inherited, ...rest } = resolved;   // 先丢掉继承来的强度
  return { ...rest, provider: route.provider, model: route.model,
           ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) };
});
```

路由来源：`deriveRole(队员名)` → `resolveRoleRoute(peekConfig(), role)`；**undefined = 保持与 Lead 一致**。
若 config 在会话中途被改，下一次请求就要用新值 → 监听器里**每次请求都重新 resolve**，不要缓存死值。

**必须在 `agent/created` 的同步回调里注册**（0.1.7 `dsh-agent/lib/index.js` 的 `agent/created` 是同步派发，
首个 turn 在 `materialize()` 返回之后才投递，所以同步注册是安全的；异步 `recompose/select` 才是竞态）。

### 3.3 配置持久化

- 文件：`<dshHome>/dispatch-agent-team.json`，内容就是 `sanitizeConfig` 的形状：
  `{"version":1,"roles":{"scout":{"provider":"provider-d","model":"model-c","reasoningEffort":"high"}}}`
- `<dshHome>` 取法（照 `某个第三方插件/lib/index.js:351-364`）：
  `await ctx.settings.prepareDocument()` 返回的是 **profile 的 patch 路径**（不是 DSH 主目录）；
  现行实现先按 `<home>/profiles/<profile>/<file>` 剥三段，再用 `<候选>/profiles` 是否为目录确认
  （`lib/runtime.js` 的 `resolveDshHome`，见 §0.1 第 10 条）。
  该调用失败时回退到环境变量 `DSH_HOME`，再失败则 `os.homedir()/.dsh`。
- 写盘必须原子（同目录 tmp + `fs.rename`）；目录不存在先 `mkdir -p`。
- `peekConfig()` 必须是**同步**且永不抛错——它会被 `agent/request` 热路径调用。

**`autoWake` 键（2026-12-07 第九轮，用户要求「优先让 Lead 唤醒」）**：顶层可选键，
取值 `always`（默认）| `offer` | `off`，可用配置页的「队员失败时的自动唤醒」单选调整。

- `always`：队员因**可重试的一次性错误**（`TOOL_ARGS_INVALID` 一类）停下时，插件**代表 Lead**
  立刻投递一条 `wakeInstruction`（与 `wake_teammate` 逐字相同的续写措辞，见 `lib/playbook.js:250`）。
  投递点在 `lib/runtime.js` 的 `session/event` `turn/end` 分支，排在 `settleTurnEnd` **之前**
  （关团时 `settleTurnEnd` 会 `disposeInstalled`，之后取不到队员名）。
- `offer`：不投递，只在 `list_agents` / `wait_agent` 的诊断里给「可以救活」提示（= 第八轮行为）。
- `off`：连提示都不给（完全回到旧行为）。
- 上限：每名队员每个失败周期最多 `AUTO_WAKE_MAX`（=2）次；**正常收尾会把这个计数归零**
  （见 `noteTurnEndReason`）。为什么必须有上限：可重试错误若连续复现，无上限的自动唤醒就是烧钱机。
- 三条硬边界（变异测试逐条验过）：① 只对 `isRetriableTurnEnd` 为真的错误；② 团队必须 `isEnabled()`；
  ③ 投递失败只记诊断并把次数退回，绝不抛进 `session/event` 回调。
- 合并语义：`set` 不带 `autoWake` 时保持磁盘原值（与 `roles` / `cache` 同一套，见 `lib/index.js` 的 set 分支）。

### 3.4 模型目录

`listModelCatalog(ctx)` 用于配置页的下拉。优先用宿主 `ctx.llm` 的能力自建；
若 0.1.7 的 `ctx.llm` 没有列举接口，就**从已配置的 provider 适配器**列（`ctx.llm` 上的
provider/adapter 集合），并为每个 provider/model 调 `ctx.llm.resolveModelInfo(provider, model)`
拿 `reasoning.efforts`。**拿不到 reasoning 元数据的模型就不要给 efforts**（官方硬规则：
`dsh-client-ui-model-selection/README.md:32`「An adapter without reasoning metadata leaves the Effort row absent」）。
**先把这一步真跑通再往下写**：在同 profile 里用真实调用验证（写个临时脚本或先跑 host 路由的 GET）。

### 3.5 技能（skill）：队员**保留**它，且目录会自动注入

**结论**：Lead 与每个队员都能调 `skill`，而且**不需要用户点名** —— 技能目录会注入到每个 agent 的上下文里。
两条官方事实（对着装机 0.2.0-rc.2 复核）：

1. `skill` 工具由 preset 行带来（`presets/dispatch-mode.patch.yml:142-146` 的
   `skill-filesystem` + `tool-skill`），**不在** `TEAMMATE_TOOL_DENY` 里（`lib/roster.js:1334`）。
   注意 `lib/tools.js:$ln-987` 的 `include` 名单只过滤**本插件自己那 15 个团队工具**
   （注释原话：「名单外的工具连 schema 都不注册」），**不动** preset 继承来的工具面。
2. 目录注入在 `dsh-tool-skill/lib/index.js:203-236`：挂在 `agent/pre-step` 上，注入一条
   **user 消息**（`source.kind = "skill-catalog"`，内含 `<available_skills>`，描述截 500 字符），
   判据是 `:207` 的 `ctx.tools.get("skill", agent) === skillTool` —— **谁能调这个工具，谁才有目录**。
   该事件按 agent 过滤（`dsh-scope/lib/invariant.js:17` `"agent/pre-step": (args) => args[0]["agent"]`），
   所以每个 agent 各拿一份，队员也有。

**为什么这个设计对本插件友好**：目录是 **user 消息**而不是系统提示词段，所以它**不影响**队员共用的
系统提示词前缀（§2 的缓存纪律 / `TEAMMATE_CARD` 逐字节相同那条）。**不要**为了「让队员看到技能」
去注册什么提示词段 —— 那会打掉缓存命中率，而且完全没必要。

**两条硬约束（改这里之前先读）**：

- **不要把 `skill` 加进 `TEAMMATE_TOOL_DENY`**：可见性是**绑定**的，队员会**同时**失去工具与目录，
  而插件照常加载、`/team` 照常可用 —— 静默失效。`drift-check` 12g 与 `integration-test` §2.5 各有一条闸门。
- `SKILL.md` 的 frontmatter 写 `disable-model-invocation: true` 时：它**不进目录**
  （`dsh-tool-skill:217` 的 `filter(isModelInvocable)`），且**按名字调会直接抛错**
  `skill "X" is not available for model invocation`（`:147`/`:150`）。这类技能只能用户本人调用。
  旧键名（`disableModelInvocation` / `modelInvocable` / `userInvocable`）会被官方拒掉
  （`dsh-skill-filesystem:850-852` 报 unsupported），只能用短横线写法。

**测试怎么覆盖的**：`integration-test` §2.5 用**真的** `SKILL.md` 夹具 + 真的
`SkillRegistry` / `skill-filesystem` / `tool-skill` 装在 **preset 平面**（生产形状），
断言队员与 Lead 都拿到目录、`disable-model-invocation` 的技能被过滤掉，并有负对照
（显式 `deny: ['skill']` 后工具与目录**同时**消失）。

### 3.6 队员的 agent 预设（2026-10-15，用户功能）

**一句话**：Lead 用调度模式，但 12 个队员可以各自跑 PTC / 标准 / 极简灰度中的任一份组合。

**为什么必须插件自己做**：官方子代理的组合是硬编码继承父的实时 preset，
`dsh-subagent/lib/types/child-agent.js:157-158` 的 `applyChildComposition` 第一行就是
`composeFrom(childCtx, parent.ctx)`，而 `composeFrom(ctx, parent)`（官方
`dsh-agent-preset-registry/lib/index.js:708-718`）**没有 preset 参数**。
官方给的口子是**换挂载**：`select(agent, id)` → `recompose` → `bind` →
`binding.parent.rebind(新代际.key)`（同文件 `:661-674`）。生效机制是**读时**的：
`dsh-tools/lib/index.js:2959-2984` 的 `view(scope)` 每次都走 `layers.chainLayers(scope)`
→ `scopeChainOf(key)`（`dsh-scope/lib/index.js:162-169`），所以换父 = 换继承面；
队员 **own 层**（我们注册的队员卡段与团队工具）按自己的 key 存，不受影响 —— `view()`
的注释原话：restrict 只过滤继承面，「and never what its OWN layer registers」。

**落点**：`lib/runtime.js` 的 `rebindMemberPreset(ctx, agent, role, notes)`，由
`installMember` 在**最前面**发起（不 await；句柄存进 `state.installed` 的 `rebind` 字段）。
三条规则，按顺序判：

| 情况 | 判据 | 动作 | 依据 |
|---|---|---|---|
| 重启后恢复的老队员 | 会话投影 `agentPreset` ≠ 活体 `composedPreset` | `mount(agent.ctx, 投影值)` 对齐回**日志** | 官方 `dsh-agent-preset-registry/lib/index.js:31-58`：重建读投影不读 header |
| 新队员且配了预设 | 投影 == 活体（都还是 Lead 的）且 `want` 非空 | `select(agent, want)`：换挂载 + 落 `agent-preset/selected` | 官方同文件 `:753-771` |
| 已开播却改了配置 | `select` 抛 `agent-preset/locked` | **不绕**：记一条「面板改动只对之后新派的队员生效」 | 官方同文件 `:739-745` 的 turnBoundary 锁 |

任何失败（服务缺席 / id 没装 / 那份组合 broken）都只记诊断，队员保持跟随 Lead —— 与
`restrictTeammateTools` 同一套「逐个 try/catch，绝不打掉 spawn」的纪律。

**配置形状**：`roles.<id>.preset`（白名单见 `TEAMMATE_PRESET_IDS`：`ptc` / `standard` /
`minimal-grayscale`，用户 2026-10-15 定案只放这三个）。空 / 缺省 = 跟随 Lead = 不重绑。
`sanitizeConfig` 允许**只配预设不配模型**（旧写法在 provider/model 不配对时 `continue`
会把整行丢掉）；路由层 `validateRoles` 对白名单外**直接拒绝** —— 表单输入被静默丢掉等于骗用户。

**代价（必须告诉用户）**：混用多种预设会把队员的**工具目录**切成几份，跨组不再命中缓存；
默认「跟随 Lead」= 零变化，这条只在你主动选之后成立。
2026-10-16 之前这条代价还要再乘一倍：换预设会连第一屏的 persona 一起换掉，于是**每一名**被重绑
的队员第二次请求就从第 60 字节翻面（下面「persona 钉住」把**第一处**分叉往后抬到工具文档段，公共前缀 60 → 1,442~3,033 字节；剩下的分组代价仍在工具面）。

**测试覆盖**：`integration-test` §7.9 用**真的** `dsh-scope` 父子链 + 真的 `dsh-tools.view()`
（不是替身）：每份组合各注册一个独占工具与一句 persona，断言换预设后**工具集真的换了**、
own 层团队工具不受伤、会话日志落了 `agent-preset/selected` 且投影被推进、已开播的不绕锁、
id 没装时降级并留诊断；第一屏的 persona 则断言**不再跟着换**（那是下面的「persona 钉住」）。
§7.9b 再加三条物理断言（同一份作用域链换父：不钉 → 公共前缀落在 persona 那一行之内；
钉了 → **在本夹具内**装配结果逐字节相同——夹具只注册了 persona 一个段，真机还会在工具文档段分叉，见下面那两处更正；并把两者的差额钉成可算的量）。路由层另有 5 条（只配预设能落盘 /
读回来一致 / 可用性表形状 / 白名单外拒绝 / `roles` 整表替换语义）。
`drift-check` 钉住上面引用的每一处官方实现（含 persona 槽位、dsh-subagent 的同类覆盖、
dsh-scope 的「最近一层赢 / 同层同名抛错」、以及官方两份 persona 文字确实不同这五组事实）。

**persona 钉住（2026-10-16，缓存前缀断裂修复 P0）**

真机的账（现算命令：`node tools/cache-prefix-audit.cjs`；要全部队员会话就加 `--tail 0`。读的是 `~/.dsh/sessions` 里的会话日志）：

| 事实 | 数值 |
|---|---|
| 队员**第一次**请求渲染的 persona | 143 / 143 都是「跟随 Lead」那一份（灰度短版） |
| 出现多版本 system 的队员会话 | **15 / 143**，每一对的相邻两版都不同。其中 **12 个**是「队员卡已在第一版里」的 persona/装配翻面；另 3 个（8f140859 / 9269aaa9 / ce68a198）的**第一版根本没有队员卡**（11,560 字节、不含队员标记），第二版才变成 7,059 字节的队员卡 —— 是另一类现象，不算 persona 翻面 |
| **实测命中率**（读 `assistant/message.usage`；公式同 `lib/cache.js:262-264`） | `node tools/cache-prefix-audit.cjs --tail 0`（全部 **143** 个队员会话、**8,603** 次带 usage 的请求）= **94.9%**（命中 1,209,119,372 / 未命中 64,552,053）。分档：首次请求 **21.2%**（142 次）、**前缀变了的那一次 46.3%**（19 次）、其余 **95.1%**（8,442 次）。不加 `--tail` 时只看最近 40 个会话：**96.8%**（835 次请求）—— 两个数都对，区别只在样本范围 |
| 两版 system 的最长公共前缀 | **60 字节**（官方 harness:identity 那一句）—— persona 是**第一处**分叉 |
| 钉住 persona **之后**的最长公共前缀 | **1,442 ~ 3,033 字节**（同一批 12 个会话逐对实测）—— 只抬到第一处**工具文档段**的差异处，**不是**整段相同 |
| 钉住之后**真机验收**（2026-10-17 用户那轮 `session-00001002`，3 名新队员、8 个装配） | persona **真的钉住了**：三名队员的两版 system 里 `You are a coding agent.` 都在**第 50 字节**，不再翻面。**但 system 仍然会换版**：第一处分叉从第 60 字节被抬到 **3,105 字节**（researcher `acdebc16`）/ **2,946**（builder `00001015`），断点落在**工具文档段**（`Non-zero exits are reported…` 这段第一次请求里没有、第二次才有）。因此验收的正确写法是「**persona 不再翻面 + 断裂点后移**」，**不是**「system 版本 = 1 / 断裂 = 0」 |
| 装配对模型（**定位用，不是命中率**） | 最近 40 个会话的 21 对相邻**装配**：完整复用 5（23.8%）、system 断裂 16（76.2%）、字节加权复用率 27.6%、单次最大损失 152,576 字符 |
| 全部 61 个 ≥2 装配的队员会话 | 完整复用 96/116（82.8%）、字节加权复用率 93.6% |
| 冷重启恢复的队员 | 4da2b02d 四次请求是 短(76 工具)→长(1)→短(76)→长(1)：**每次 resume 翻两次** |

**两处更正（2026-10-17，我上一轮说错的话，逐条改准）**

1. **「会话日志里没有 usage，只能做理论分析」是假话。** `assistant/message.data.usage` 一直带
   `cacheReadTokens`：本机 143 个队员会话共 8,606 条 assistant/message，其中 **8,603 条带 usage**、
   8,041 条带 `cacheReadTokens`（剩下 3 条同属会话 00001019，没有 usage）；本包自己的
   `lib/graph.js:168` 与 `lib/cache.js:240` 也一直在读它。上一轮我把「字节加权 27.6%」
   （一个只看前缀字节是否相同的**推算模型**）当缓存现状汇报，而同一批会话的**实测**命中率是 **94.9%**。
2. **「两版 system 只有第一屏那一行不同」也是假的。** 真机上两版还差在**工具文档段**（实测
   0e572d03：两版工具数都是 1，system 却是 68,016 → 75,511 字节，hunk 级差分 17 处）。persona 是
   **第一处**分叉，所以钉住它把公共前缀从 60 字节抬到 1,442~3,033 字节 —— 有量可算的收益，但
   **不是**「整段复用」。整段相同只在我那份只注册 persona 的集成夹具里成立（`integration-test` §7.9b）。

根因由三条官方事实拼成：persona 属于**继承面**贡献（`dsh-persona/lib/index.js:8-11` 的原话——挂在
预设里就遮蔽部署级 persona，与 `dsh-subagent` 的 per-child persona 同一套路），而重绑换的正是继承面
（`binding.parent.rebind`）；又因为 `rebindMemberPreset` 不 await（官方在 `agent/created` 之后没有
可 await 的装配前钩子），翻面必然落在**第二次请求**。

修法：在真的换继承面之前，于队员**自己那一层**注册同名段 `deployment:persona-prefix`——真值在
`lib/roster.js` 的 `MEMBER_PERSONA_SECTION` / `MEMBER_PERSONA_ORDER` / `MEMBER_PERSONA_PIN`，落点在
`lib/runtime.js` 的 `pinMemberPersona`。依据是 `dsh-scope/lib/index.js:177-181` 的 merge：「由远及近
set，最近的一层赢」，所以本层一句就压得住部署级与预设级两份。注册写在两处 `await` **之前**，
因此第一次装配就用得上。**边界（2026-10-17 实测更正）**：钉住只消掉 persona 这一处分叉；两版 system 在它之后仍会因**工具文档段**不同而分叉，实测公共前缀 60 → 1,442~3,033 字节，**不是**整段相同。

三条边界，每条都有门：

1. **只钉「真的要换继承面」的队员**。`memberSessionStarted` 逐字镜像官方 `select()` 的锁判据
   （`dsh-agent-preset-registry/lib/index.js:755-759`）：官方必然拒绝的队员不钉——那种情况什么也
   不会换，钉了等于凭空多造一次翻面。没配预设的角色也不钉（零行为改动）。两条负对照在
   integration §7.9（builder / tester），并由变异 M32-a / M32-b 证明它们真会咬。
   「本机没装这份组合」（`not-found`）预判不了，所以照旧钉：少钉的代价是整段前缀重算，
   多钉的代价只是第一屏一句身份文字。
2. **Lead 不钉**。量化过：本会话 23 次请求 8 次 system 断裂，其中 5 次最长公共前缀只有 89 字节——
   触发条件是用户在 `provider-c/model-c` 与 `provider-a/model-a` 之间来回切。**跨 provider 本来就是
   两套缓存池**，钉住 persona 换不来命中，只会让用户主会话的身份行少一句模型名：收益≈0 而代价真实。
   `pinMemberPersona` 只要出现在 Lead 的安装路径里，selftest 当场红。
3. **第三处断裂源（compaction）判定为不可修**。依据：插件队员会话里 compaction 事件 **0 次**，
   19 次 system 断裂没有一次落在 compaction 边界 ±8 seq 内；它是 Lead 长会话的宿主行为，重写历史
   必然断一次前缀。本包能做的只有「不放大它」——已加一条反向门：全仓 `systemPrompt.section`
   注册的 `text` 只允许标识符或字面量，谁把实时状态塞进段里（那会让**每一轮**都翻面）当场红
   （变异 M30-k 验过它咬得住）。

**第四处断裂源（工具文档段）判定为不在本包修的范围，理由是实测不是推断**：钉住之后两版 system 仍会在
**工具文档段**分叉（本机逐对实测公共前缀 1,442~3,033 字节；`session-00001002` 里 3,105 / 2,946 字节）。
造成它的是宿主按**当次请求的真实工具集**渲染工具文档：官方 `dsh-system-prompt` 的 `TOOLS_SDK` 段 order 是
5000（`dsh-system-prompt/lib/index.js:37`），内容随可见工具变化，而这些工具是**异步**装进作用域的 ——
`session-00001002` 的 builder `00001015` 在两次请求之间收到 `tool-addition: subagent` / `web_fetch`
（`developer/message` 里的 `tool-addition` 块，header 工具数 78 → 80），文档段随之重排。
本包能让它稳定的唯一办法是自己接管工具文档的渲染，那等于改写宿主提示词、**违反「别改 ops/宿主源码」那条硬约束**；
所以这里只做两件事：① 把自己的段全部写成**逐字节常量**（M30-k 门守着）；② 如实记下这条边界，
不把「system 版本 = 1」写进验收标准。

**代价（如实）**：队员不再从 persona 那一句读到「我用的是哪个模型」；模型信息不参与任何行为
（工具目录、能力说明、任务边界都在后面的段里）。官方两份 persona 本来就不一致
（`minimal.patch.yml:14` 与 `ptc.patch.yml:15`），所以钉的是第三句中性的文本，不是替某一方改口；
Lead 与用户主会话一个字节都没改。

**两处已修的真机 P1（2026-10-17，`session-00001002` 那轮验收测试抓出来，都有变异门）**

1. **队员结束后 `list_agents` 报错模型**。可续期子代理**每一轮结束**都会触发 `agent/disposed`
   （官方 `dsh-subagent/lib/index.js:1176-1179` 的 `finishDisposal` 结算后调 `activation.handle.dispose()`，
   `dsh-agent/lib/index.js:543-544` 的 `detachEntered` 随即 `emitDisposed`），于是本包的
   `disposeInstalled` 被调用；旧实现里它 `clearAppliedRoute`，账本一清，`list_agents` 就退回官方那份
   **继承自 Lead 的** `options.model`。实测同一行数据里 `running` 的队员对、`inactive` 的全错
   （seq 62 `researcher` 就已是错的）。修法：**卸载单个队员时不再清路由账本**（账本按 agent id 存，
   永不重用；插件整体卸载时由 `disposeAll` 的 `appliedRoutes.clear()` 统一回收）。门：
   `integration-test` §7.9c「队员结束（agent/disposed）之后，list_agents 仍报它真用过的模型」；
   旧闸门（要求 `disposeInstalled` 必须清账本）**本身写错了**，已一并改成反向断言。
2. **`subagent` 摘不掉、还漏进模型清单**。`tools.restrict` 只遮**继承面**
   （`dsh-tools/lib/index.js:2891` 注释「scope-local names … fail」、实现 `:2970-2978`：own 层只进
   `visible`、永不受限），而官方 `dsh-tool-subagent` 把 `subagent` 注册进**每个 agent 自己的层**
   （`dsh-tool-subagent/lib/index.js:648-659`）。本机 299 个队员会话里 **21 个**中招（7 个是重绑后又被
   装回来，14 个从头就带着；`ask_user_question` 也在其中）。修法：在队员作用域装 `tools.guard`
   （官方原话 `dsh-tools/lib/index.js:2911-2926`：注册在 `agent.ctx` 上就只对这名 agent 生效；
   `:2928-2936` 的 `guardReason` 在**执行前**统一判定，own 层躲不过）。门：
   `integration-test` §6.1「注册在队员 own 层的工具也要被拦住」；变异 M35-a / M35-b。
   附带说明：这条同时是**工具文档段断裂**的一条因果链 —— 漏进来的 `subagent` 会进 system 的工具文档，
   把提示词重排一次。**但 guard 只拦「调用」，拦不住「可见」**（2026-10-17 第二轮真机实测更正，
   `session-00001002` 的 builder-2 `00001016`）：加了 guard 之后它的 `request/header.tools` 仍然从
   **78 → 80**（新增 `subagent`、`web_fetch`；同会话 `developer/message` 里就是
   `tool-addition:subagent` / `tool-addition:web_fetch`），即 `subagent` 依旧在模型清单里、只是**调不动**
   （`tools.subagent(...)` 抛 `本团队不给队员 subagent…`）。两者分工不同：restrict 管目录
   （`:2970-2978` 的 `visible` 对 own 层无条件放行）、guard 管执行（`:2928-2936`，执行前判定）。
   要让工具清单里也不出现只能改宿主渲染，不在本包范围；本包保证的是**调不动**，不是**看不见**。

### 3.7 队员的批量调用档（native / ptc 两档，2026-12-14 按 0.3.0-rc.1 重写）

> ⚠️ **`both` 档已不存在**（0.2.1-rc.2 起官方收窄，0.2.2-rc.1 连 `mode` 字段都删了）。
> 下表中 both 一行与「三档」的说法是 2026-10-21 之前的旧口径，保留只为追溯；
> 现行实现只有 native / ptc 两档，且载体在三代里换了三次（presentAs → executor → registry）。

官方把「工具怎么呈现给模型」做成**两档**（native / ptc；both 已删），本插件只在队员自己的作用域上换这一档，不开新预设、不改任何官方文件。

| 档 | 送给模型的工具 | 直调别的工具 | run_code | PTC_ONLY 那句提示词 |
|---|---|---|---|---|
| native | 全部 | 可 | **没有** | 无 |
| ptc | 只有 run_code | **报 unknown tool** | 有 | 有 |
| both | 全部 **+** run_code | 可 | 有 | 无 |

证据（**2026-12-14 对 0.3.0-rc.1 asar 实读**，路径都已按新版本重核）：
* 0.3 的载体是 `ctx.tools.setRoot(registry)`（dsh-tools/lib/index.js:717），每作用域只准一个 root
  （:721 "Only one root tool registry may be installed in each scope"），选择沿 `scopeChainOf` 最近一层赢（:759）。
* `getAll(scope)` = `resolveToolList(selectRoot(scope).getAll(scope))`（:673-675）—— 这是**模型能直呼**的名单。
* PTC registry 的程序内绑定在 `bindings(scope)`（dsh-tool-registry-ptc/lib/index.js:1324），
  `getAll()` 只返回 run_code 那一个 entry（:1313）。
* `PTC_ONLY_INSTRUCTION` 改成**条件渲染**：`text: ({toolStep}) => declaredBy(toolStep) ? … : ''`
  （同文件 mountRoot）。0.2 的 executor 是无条件写入 —— 这是两代行为差异，测试夹具必须给 toolStep。
* 0.2 时代的旧锚点（Config 在 :2665、wireSchemas :2831-2848、collapses() :3099、PTC_ONLY :2517）
  **在 0.3 里已全部不存在**，留给历史对照。

**三条规则**：

1. **默认开**。配置里没有 batch 键 = 开，只有显式 batch: false 才关（roleBatchOn 判 !== false）。
   老配置因此零迁移。关掉 = 沿用所选预设自己的档（选 PTC 就是纯 PTC），这是「关」的诚实语义。
   但**「沿用」不能靠等**：2026-10-16 真机证伪了旧实现（那一支什么都不做，等异步预设重绑把档带过来）。
   实测 researcher-ops（预设 ptc + 关批量）逐请求是 native(76)→ptc(1)→native(76)→ptc(1)，
   **第一次请求跑在继承来的 native 组合上**，于是它把「没有 run_code、没有 ops_batch」当事实报给 Lead，
   白跑一轮再自我更正；而 scout-ops（本包同步声明 both 在自己那层）是 both(77)→both(79) 稳定。
   现在这一支在预设是 ptc 时**同步** presentAs('ptc')（declareMemberMode，与 both 支完全对称、
   同样先探 ptcRuntime），standard 等原生档仍然什么都不做（那本来就是继承来的档，没有时序要抢）。
2. **声明在队员自己那一层**：`declareMemberMode` 在 `agent.ctx` 上同步 `scoped.plugin(registryModule)`
   （0.2.2 是 executor 模块；0.3.0-rc.1 是 root registry 模块）。它压得住预设那层带来的档，
   依据是 `selectBaseRoot/selectExecutor` 都沿 `scopeChainOf` 取**最近一层**
   （0.3: dsh-tools/lib/index.js:759 `[...scopeChainOf(scope), this.unscoped].find(…)`；
   0.2: `for (const key of scopeChainOf(scope))`）+ chainLayers 的顺序
   「farthest ancestor first and the exact scope last」。
   ⚠️ **每作用域只准一个 root**（0.3 :721 / 0.2 executor 同理），所以挂之前必须先看这一层有没有。
   与 §3.6 的预设重绑**互不依赖**：重绑换的是祖先层，这里写的是自己那层。
3. **守卫：没有 ptcRuntime 就不声明**。官方在**装配期**才要它（0.3 的 requirePtcRuntime 抛
   'mode "ptc" requires a PTC runtime'；0.3 的 PTC registry inject 还含 systemPrompt），
   而那句跑在 systemPrompt.assemble 里面 —— 后果是这名队员
   **每一次请求都失败**，比不开这一档糟得多。所以 applyMemberBatch 先 pick(ctx, 'ptcRuntime') 探一次，
   探不到就记一条点名原因的诊断（integration-test §7.10 有这条负对照：把守卫反过来写，测试当场崩在官方那句错上）。

**代价（必须让用户看见）**：both 会注册 SDK 段（sdkSection :2745-2757，按作用域现生成）。
真机实测同一名队员的系统提示词 7,821 字 → 45,874 字（session-00001003 的两名 ptc 队员）。
这一段进缓存前缀，跨队员按**预设**分组共享（2026-10-16 起模型名已从队员的 persona 里移除，见 §3.6「persona 钉住」；工具清单本身仍随预设与 ops 在场情况分叉）。

**MCP 工具（用户 2026-10-15 点名要考虑）**：MCP 服务器的工具由
@deepseek-ai/dsh-mcp-client/lib/index.js:153 的 ctx.tools.register(definition) 注册进**该行所在的作用域**；
本机 profiles/desktop/cordis.patch.yml:58-73 的 mcp-matlab 是**顶层行**，所以落在 host/全局层
→ Lead 与所有队员都继承得到，公开名 mcp__<serverName>__<tool>（:131）。以后新加 MCP 走同一条路，
**本插件不需要改任何代码**。呈现档只影响怎么用：ptc 下只能在 run_code 程序里 await tools.mcp__matlab__x(...)
（SDK 段列的是 view().visible 全量，:3027 sdkSchemas）；both 下**直调与程序内调用两条路都在**。
真机现状（2026-10-15 实测，别当成「已生效」）：MATLAB MCP 进程在跑（PID 42384/54328），
历史日志里 mcp__matlab__* 出现在 13,487 次请求中（37 个名字齐全），但**今天这个进程里 Lead 与 4 名队员
的 wire 都没有它**，只剩 list_mcp_resources 那三个资源工具 —— 即「服务器活着、工具没注册进本进程」，
与呈现档无关，是另一条待查项。

**已知缺陷（未修，别算进这一档的账）**：§3.6 的预设重绑落在队员**第一个请求之后**
（真机 seq=7 agent-preset/selected → seq=13 request/header 仍是 35 个工具 → seq=26 才剩 1 个）。
select() 是先 await recompose() 再落事件（registry :760-761），所以换挂载本身已完成，
晚生效的原因在装配侧（两个候选：presentAs 只赋 layer.mode 不发 tools/change，或 agent-loop 在回合起点快照工具表）。
批量档默认开时**恰好掩盖**它：第一发就是 both（自己那层、同步声明），所以看不到「旧档」的现象。
根因未钉死前不许说已修。

### 3.8 ops 原生链接（dsh-ops 插件，2026-10-15 用户改版：不再内嵌）

**结论先说**：本包**不含**任何 ops 代码。四个组件（shell / file / background / PTC 增强）全部由
独立插件 `dsh-ops` 自己挂载；本包只做两件事 —— ① 检测它在不在、哪几个组件活着（写进状态文件），
② 队员安装时注册一段**逐字节相同**的 ops 使用指引。没装 ops 的用户：① 静默、② 一个字节都不加。

历史：2026-10-11 曾 vendor 过 file 组件（`vendor/ops/` + 第 4 组件 `ops-file` 行 +
`lib/ops-coexist.js` 防重复注册自愈）。2026-10-15 用户明确要求改为两插件各自安装各自启用，
那三样**已全部删除**（`tools/drift-check.cjs` 10f 盯着它们不许复活）。

**ops_* 工具面**（逐名读自装机 dsh-ops 0.3.0，非文档转述）：

| 组件 | 注册的工具 | 注册在哪一层 | 权限门 |
|---|---|---|---|
| file | `ops_inspect_local_file` / `ops_grep` / `ops_glob` / `ops_replace` | 全局层（dsh-ops `lib/file/runtime.js:21-23`、`lib/tools.js:$ln`） | 无 |
| shell | `ops_bash`（每授权 agent）+ 把宿主 pwsh-sandbox 指向随包 PS7 | agent 子 fiber（dsh-ops `lib/session-shells.js:72`） | danger-full-access 或可 confine |
| background | `ops_run_background` / `ops_job_output` / `ops_job_list` / `ops_job_kill` | agent 子 fiber（dsh-ops `lib/tools.js:$ln-366`） | **bash 可解析** + 会话 danger-full-access（dsh-ops `lib/tools.js:$ln-316`） |
| PTC 增强 | `ops_batch` / `ops_result` | agent 子 fiber（dsh-ops `lib/ptc/index.js:52` 注册，装机 0.3.0 实读） | **仅纯 PTC 档**（`lib/ptc/index.js:20` 要求组合恰好只有一个 run_code），见下 |

`ops_run` 在 0.3.0 **任何组合都不发布**（`docs/manual-validation.md:17` 原话），所以 `OPS_TOOL_NAMES`
是 11 个而不是 12 个 —— 这条被 integration §7.11 钉住。四组件同时开**不会**重复注册：
shell 行拿到的 `runtime = undefined`（dsh-ops `lib/index.js:115`），只有 background 构造 FastCtxTools，
两行的工具集不交（dsh-ops `lib/index.js:79` 决定谁注册什么）。

**PTC 增强组件（`ops_batch` / `ops_result`）—— 只在本包这一侧适配，dsh-ops 的源码一行都不改**
（用户 2026-10-15 明令）。原版门（dsh-ops `lib/ptc/index.js:16-22`）只把这两个工具注册给
**纯 PTC 呈现档**的作用域（装配工具恰好只有 run_code + `tools:ptc-only` 段非空）。本包队员默认是
**批量档 both**（原生直调 + run_code 并存，§3.7），所以默认档下这两个工具不在 —— 那是 ops 自己的设计。

合法杠杆本来就在本包里，不需要新代码：**角色预设选 `ptc` 且把该角色的「批量调用」关掉**
（`batch: false`）→ 那名队员就是纯 PTC 档 → 原版 ops 自己把 `ops_batch`/`ops_result` 注册给他。
实测（`tools/ops-mount-check.mjs`，真挂原版组件 + 真宿主注册表，四个独立 Context）：
ptc 档拿到、both 档拿不到 ⇒ 因果确实只在呈现档这一项上；A 段还**真调一次** `ops_batch`
（见 §3.8 末），所以「能调用」不是从「能看见」推出来的。§3.7 的 `batch:false` 语义
（关掉 = 沿用所选预设自己的档）正是这条杠杆的前提 —— 前提成立要求**第一次装配**就是纯 PTC，
这就是 §3.7 规则 1 那条同步声明存在的理由（真机上它当时不成立）。

检测层如实报告，不假装可用，但**也不误报**（2026-10-16 修）：`missingPtcTools` 的前提是
调用方告知「该作用域是纯 PTC 档」（`detectOpsComponents(ctx, scope, purePtc)` 第三参）。
判据不能只看可见性 —— 那会把 Lead（原生档，无 run_code）和批量档队员（both）都误报成「拿不到
ops_batch 需要处理」，而那两者都是 ops 的设计使然（`dsh-ops/lib/ptc/index.js:20` 的门要
`assembly.tools.length === 1 && tools[0].name === 'run_code'`）。队员侧的真值由
`runtime.js installMember` 算：`purePtc = !batchDeclared && resolveRolePreset(...) === 'ptc'`
（预设 ptc 但本层被 `applyMemberBatch` 声明成 both 时，both 压住它 → 不是纯 PTC 档，所以
两个条件缺一不可）；Lead 那侧 `index.js` 传 `false`（调度模式下 Lead 保持原生档，是设计）。
purePtc 省略时**保守方向是不报警**。summary 点名缺什么，措辞只落在「ops 的 ptc 组件是否启用/它的门」，
三条负对照钉住它 —— 拿得到时不催、PTC 组件被关掉时不催、非纯 PTC 档看不到也不催（integration §7.11）。

**又一个真机 P1（2026-10-16，重启前的状态文件抓出来的）**：`profileDirs()` 的退回链漏了 `.dsh` 那一段。
上一版是 `process.env.DSH_HOME ?? homedir()` 再 `join(home, 'profiles', 'desktop')` —— 宿主 Electron 进程
**没有设 DSH_HOME**，于是 base = `<home>`，去看 `<home>\profiles\desktop`（不存在）→
`resolveOpsPackage()` 返回 null → `linkOpsForMember` 提前返回 → **一个队员都收不到 ops 指引段**，
而状态文件里四个 dsh-ops 组件行都 `phase: 2` 挂着（本机实测 `opsIntegration.package: null` + 四行全在）。
同一条规矩本仓库早就立过：`tools/lib-dsh-home.cjs:34-53`（2026-10-04 审查 P1-7）—— `DSH_HOME` 是
**主目录本身**，没给才是 `homedir()/.dsh`。这次是 lib 侧另写了一份、把它漂掉了；测试当时只用
`DSH_PROFILE_DIR` 注入假目录，**从不走退回链**，所以闸门全绿、真机是坏的（教训：注入式隔离测不到
默认路径，纯函数要可注入 env/home 才能测这条链）。现在 `profileDirs(env, home)` 与
`resolveOpsPackage(env, home)` 都导出成可注入纯函数，`selftest` 有专门一组断言钉住（含
`lib-dsh-home.cjs` 与 `profileDirs` 两侧必须同一条链、以及没装 ops 的机器必须得到 null 不许假红）。
**profile 层的启用（本机交付）**：`profiles/desktop/package.json` 的 bundles 里加了 `dsh-ops`；
`profiles/desktop/cordis.patch.yml` 用四行 `disabled: false` 覆盖它自带的关闭（`dsh-app-boot`
`applyEntryPatches:104-107` 逐键赋值，profile 层在所有 bundle 层之后 → 唯一与启用顺序无关的落点）。
两个刻意的配置决定（都不改 dsh-ops 一行源码）：
* `dsh-ops-shell` 开 `ops_bash`，但带 `extraGuidance` —— ops 的 shell 段会写
  "Prefer bash for command execution … do not switch shells"（dsh-ops 0.3.0 实测 `lib/policy.js:61`），
  与调度模式 preset 给每个 agent 装的 persistent-pwsh（`presets/dispatch-mode.patch.yml:114-126`）矛盾。
  2026-10-10 的解法是干脆不开 `ops_bash`（少一个工具）；用户 2026-10-15 要求「所有工具都要能用」，
  所以改成**开工具 + 用 ops 自己的公开扩展点**：`extraGuidance`（`lib/config.js` 接受、
  `lib/policy.js:64` 把它追加到该段末尾）把口径说清 —— 默认执行器仍是持久 PowerShell，
  `ops_bash` 只用于一次性 POSIX 命令。文案住在 `tools/ops-enable.cjs` 的 `SHELL_OVERRIDE_TEXT`，
  验收工具直接 require 同一份常量（两处各写一份就会漂）。实测（`ops-mount-check.mjs` D 段）：
  `ops_bash` 已发布、那句 OVERRIDE 确实进段。
* `dsh-ops-background` 同时带 `allowSystemShellFallback: true` 与 **`bashPath`** —— 它的发布门要求
  bash 可解析（dsh-ops `lib/tools.js:$ln`），而本机 `@dsh-ops/bash-win32-x64` 没装（实测
  `resolveShells` 返回 `available: false`），不加就一个 job 工具都不出。但**只加兜底是坑**：
  ops 的 PATH 兜底只排除 `%SystemRoot%\System32\bash.exe`（`lib/shells.js:481-487`），
  **不排除** `%LOCALAPPDATA%\...\WindowsApps\bash.exe` —— 那同样是 WSL 启动器，FastCtx 实测直接拒绝
  （"not a working bash … WindowsApps shim"）。所以 `detectBash()` 显式探测 Git for Windows 的 bash
  并写进 `bashPath`，探测不到才退回兜底。C 段还**真调一次** `ops_run_background`（发布 ≠ 可用）。

**一个差点毁掉交付的陷阱（P1，2026-10-15 读 dsh-ops 源码时发现，已修）**：ops 的配置迁移
`updatedConfig()`（dsh-ops `lib/config-updates.js:9-14`）会把「**没有** `configUpdateVersion` 且
`allowSystemShellFallback: true`」的行**改成 false 并写回 profile**（`mountConfigUpdates` 里的
`entry.parent.tree.write()`）。而 background 那四个 job 工具的发布门正好要这个 true
（dsh-ops `lib/tools.js:$ln-316` + 本机 `@dsh-ops/bash-win32-x64` 未装）—— 不声明标记的话，
首次启动就会被静默关掉，连我们写的注释理由都会当场失效。修法：三行（shell/file/background）
各自带 `configUpdateVersion: 1`（`lib/config.js:157-160` 接受并校验该键，语义就是「本行迁移已完成」）；
**ptc 行不能带**（`resolvePtcConfig` 只认 `binaryPath`/`required`，多给键抛 Unknown PTC config key，
本机实测）。两条闸门盯住：`drift-check` 10f 查 profile 三行的标记与 background 的 true；
`integration` §7.11 用**装机的真 updatedConfig** 跑双向断言（带标记 = 逐字节原样；不带 = 必须被翻成
false —— 后者是负对照，上游哪天修掉这个陷阱它会变红提醒我们重核，M14 变异验证过）。
**代价**：指引段每次改动都会变，所以这里**不写死数字** —— 要量就把 `OPS_LINK_TEXT` 现拼一遍看行数/字符数/UTF-8 字节（那是临时探针的活，本仓库不固化成工具）。它与队员无关、进共享前缀，按预设分组只冷读一次。
`ops_batch`/`ops_result` 两个 schema 走 both 档的**双份**账（wire schema + SDK 声明，见 §3.7 代价段）。

**验证**：`integration-test` §7.11 用真台架产出 native/ptc/both 三份**真实装配**（原版门的判据来源），
并走真安装路径证明 `batch:false` 的角色不被本包覆盖成批量档（对照：开着批量档就被覆盖成 both）；
检测层的 `missingPtcTools` 有三条负对照（拿得到时不催、PTC 关掉时不催、非纯 PTC 档看不到时不催 ——
最后一条就是防 Lead/both 被误报的那道）。含另两条负对照：
四行全 disabled 时 `mounted` 必须为空且不许注册指引段。变异验证 M1..M17 + M13b + M19（变异驱动
`.probe-tmp/mut-ops*.cjs`，跑完各自从干净副本还原）：改坏 `mounted` 判据、去掉 ops 在场检查、让指引段按
队员分叉、名单混入 `ops_run`、摘掉 `installMember` 的链接调用、复活自带 ops-file 行、把 ptc 行改回
disabled、摘掉迁移标记、把 fallback 改成 false、给 ptc 行误加标记、只摘 ops-enable 里 background 行的标记
（M13b）、把真 updatedConfig 改成恒等函数（模拟上游修掉陷阱 —— M12/M14 专门验证「闸门在故障消失时
也会红」，即不许静默假绿）、去掉「PTC 挂着才催」条件（M15）、清单漏 ops-mount-check（M16）、把
ops-enable --check 退化成只看两个键（M17，就是那次假绿灯的成因）、把 profileDirs 的退回链丢掉 .dsh
段（M19 = 复现 2026-10-16 的真机 P1，selftest 那条新闸门当场红，实测输出见提交 f217184）。

本机离线端到端验收（不需要重启 DSH）：`node tools/ops-mount-check.mjs` —— 四个**互相独立**的
真 Context（共用一个 root 会互相抢注，第一版就是这么把负对照搞失效的）。A 挂**原版未改**的 file+PTC 组件
（纯 PTC 档队员的**可见层**拿到 `ops_batch/ops_result`、批量档队员没有），并**真调一次** `ops_batch
（action=plan，无副作用预检）` —— 可见 ≠ 可用，这一调同时穿过 execute 里的二次 ptcOnly 校验
（装机 `lib/ptc/index.js:53`）。为此 makeRoot 的 subprocess 从「一律抛错」的替身改成按宿主契约
（装机 `lib/ptc/worker.js:61-66`）真起进程，但**白名单只放行 dsh-ops 自己的原生 worker**，其余 argv
照旧抛错 —— 探针不因此获得随便起进程的能力。实测 `id=j-3d5a8663… / failed=0 / logicalBytes=2163`，
事后核对目标文件**没有被创建**、worker 写的审计存根里 `state:"pending"`（确属无副作用）。
plan 的判据读**结构化字段**（status/failed/unknown/error.code），不拿 "error" 子串硬匹配 —— 成功的
plan 里 `error:null` 也会被子串命中（第一版就是这么假红的）。
B 同一份组件只差呈现档做负对照（ptc 拿到 / both 拿不到 ⇒ 因果在本包能配的那一项上），
C 真起 FastCtx 服务器验证四个 job 工具确实发布，并**真调一次** `ops_run_background`（发布 ≠ 可用），
D shell 组件：`ops_bash` 已发布，且 ops 原文「Prefer bash…」与本包的 OVERRIDE 同时进段。
（这条工具入库：别人装完也能跑；长期保护仍在 §7.11 与 drift-check 10f/10g。）
### 3.9 呈现档 root registry 必须**同步**挂（2026-12-14 第四轮真机 session-d710ceb7）

**症状**：队员每一轮的第一次工具调用报 `Error: unknown tool "X"`，模型原样重试就成功。
native / ptc 两档都中（tester-p4 的 `pwsh`、verify-p4 每轮首个 `run_code`）。

**根因**：`dsh-agent-loop` 的 `preStep()` 先 `ToolStep.capture(this.loopCtx.tools, this)`（`lib/index.js:713`），
之后 `dsh-tools.execute()` 只放行「`root.get(name)` 返回的 entry **与** 该步声明的是同一个对象」
（`lib/index.js:837` 的 `===`）。原来用 `scoped.plugin(registry)` 挂 root —— cordis fiber 是异步的，
`setRoot` 落在这份快照之后，于是这一步每个 entry 都换了身份，整步判 `UNKNOWN_TOOL`；
下一步重新 capture 就对了。

**约定**：
1. `declareMemberMode` 必须**先**走 `mountRootRegistryNow()`：native → `tools.setRoot(new NativeToolRegistry())`；
   ptc → `new PtcToolRegistry(scoped, { name: 'run_code', host: 'bound' }).mountRoot()`。两者都是纯同步的
   （`dsh-tool-registry-native/lib/index.js:13-15`、`dsh-tool-registry-ptc/lib/index.js:1423-1429`）。
2. `ctx.plugin(executor)` **只做回落**（老宿主 / 官方改了导出形状），且回执里必须写明「回落」——
   那一刻第一步仍可能有一次竞态，不能假装没有。
3. turn/start 的跨轮重装：账本还在 → 只 `topUpMemberTools` 补缺的工具（`tools.register` 单个补），
   **不许** `disposeInstalled` 再重装（拆 root = 换 entry）；账本已空 → 完整安装，但 `skipPresetRebind`，
   因为 `recompose()` 会 emit `tools/change` 并重算 PTC binding，同样是「快照之后改工具面」。
4. 预设重绑只在 spawn / `agent/created` 那一次做（那时没有在途快照）。

闸门：selftest「呈现档 root registry 必须**同步**挂上」（含接线顺序：`mountRootRegistryNow` 在 `scoped.plugin` 之前）、
drift-check「native 包必须 `setRoot(new NativeToolRegistry())`」。变异：把同步挂载改成直接 `return false` → 闸门红。
## 4. `lib/tools.js`（`builder-host` 写）—— 九个团队工具 + 两个开关工具

九个工具的**蓝本是官方 0.1.7 源码**（照抄，不要自创）：
`<本地 asar 解包快照>\official-agent-team\dsh\node_modules\@deepseek-ai\dsh-experimental-tool-agent-team\lib\index.js`

要改的只有 `spawn_teammate`：

```js
name: 'spawn_teammate'
parameters: {
  role: { type:'string', required:true, enum: ROLE_IDS, description:'队员角色 id；队员名由此决定。' },
  name: { type:'string', description:'可选，必须以角色 id 开头（<角色id> / <角色id>-<后缀>）；省略时自动取未占用的名字。' },
  description: { type:'string', required:true, description:'这个队员负责什么（一句话）。' },
  prompt: { type:'string', required:true, description:'自包含的初始任务：目标/已知事实+文件行号/要做什么/边界与写域/验收标准/回复格式/汇报方式。' },
  context: { type:'string', enum:['fresh','fork'], description:'默认 fresh。' },
  model: { type:'string', description:'可选，覆盖该角色的模型；必须与 provider 成对。' },
  provider: { type:'string', description:'可选，覆盖该角色的 provider；必须与 model 成对。' },
  reasoning_effort: { type:'string', description:'可选，覆盖该角色的思考强度；必须是该模型广告的档位。' },
  task_id: { type:'string', description:'可选：这条共享任务归这个队员。创建成功后插件用 team_task_update action=reassign 绑定（pending→in_progress + owner=该队员）。绑定失败绝不撤销已创建的队员，原因进 diagnostics。' }
}
```

`execute` 逻辑：
1. `role` 必须合法；`name` 若给了必须 `isValidTeammateName` 且 `deriveRole(name) === role`，
   否则报错。**显式给名字时也会查一次已占用名单**（同一个 `takenNames`），撞名直接给出下一个可用名
   —— 官方的 roster 是历史累计、名字永不复用，撞上时官方只抛一句英文
   `teammate name "X" was already used in this Team`（2026-10-05）。
   没给则用 `nextTeammateName(role, 现有队员名 + 'lead')`。
   `spawnTeammate` 抛出的官方错误码还会被翻译成带下一步动作的中文：
   `TEAM_MEMBER_NAME_TAKEN` / `TEAM_MEMBER_LIMIT`（累计帽）/ `ACTIVATION_LIMIT_REACHED`
   （同时在线帽，`maxActiveSubagents`，进程级共享、满了不排队）。
2. 路由：工具显式 `provider/model/reasoning_effort` > `resolveRoleRoute(peekConfig(), role)` > 不覆盖（继承 Lead）。
   显式给了 provider 或 model 其中一个而另一个缺失 → 报错。**先 `preflightRoute`**，
   `ok:false` 就报错，被丢掉的 effort 要写进返回值 diagnostics。
3. 调 `ctx.agentTeams.spawnTeammate(agent, {name, description, prompt: <identity prefix + 任务>, context, provider, signal})`，
   `provider` 由 `context` 决定（`fresh` → `spawn`，`fork` → `fork`）。
   identity prefix 照抄官方（`You are teammate "<name>".` 那段），并把角色名加进去。
4. 返回值就是官方 `{member}` 形状，再附加 `role` 与该队员最终路由（便于 Lead 确认真的生效）。
5. 给了 `task_id` 时：先 `getTask` 读当前 revision，再 `updateTask({action:'reassign', owner: <新队员名>})`。
   **为什么用 reassign 而不是 claim**：`claim` 把 owner 记成调用者（`task-board.js:117` `ownerId = caller.id`），
   而调用者是 Lead —— 条目会挂在 Lead 名下，队员反而不是 owner。`reassign` 是 Lead 专属（`:158-159`）且
   一次就把 `status: in_progress` + owner 都落对（`:170`）。绑定失败（不存在 / 被阻塞 / 已归别人 / CAS 过期）
   只写 diagnostics，不撤销已经创建出来的队员。

其余八个工具（`send_message` / `list_agents` / `wait_agent` / `interrupt_agent` /
`team_task_create` / `team_task_list` / `team_task_get` / `team_task_update`）**逐字照抄官方**，
**只有两处本插件附加**（2026-10-14 任务板闭环）：`list_agents` 在调用者是 Lead 时把「任务板未闭环 N 条」
追加进 **lead 行已有的** `diagnostics`（`annotateBoardClosure`，不新增字段 = 不动 Lead 的工具目录 =
不动缓存前缀，与 `TRUNCATED_DIAGNOSTIC` 同法）；`wait_agent` 给返回值附加可选 `diagnostics`
（**必须同时进 `WAIT_VALUE_SCHEMA`**：官方按 output.schema 校验返回值，漏声明就是模型侧一次
`ToolOutputError`，`dsh-tools/lib/index.js:3541-3544`）。两处都只在 Lead 调用且任务板确有未闭环条目时才出现。
包括 schema、description、错误处理与 `jsonOutput` 渲染方式。`TeamTaskId` 从
`@deepseek-ai/dsh-experimental-agent-team` import（官方就是这么做的）。

两个开关工具（注册在 **preset scope**，由 `lib/preset.js` 调用本模块导出）：
- `enable_agent_team`：无必填参数，可选 `note`（用户随命令给的补充意图）。
  → `runtime.enable(ctx, exec.agent, {source:'tool', rawInput: note})`，
  成功后 `exec.agent.followup(createUserMessage(...enableInstruction(note)...))`（见 §5.2 的注入写法），
  返回 `{ok, enabled, members: [...], diagnostics: [...]}`。
- `disable_agent_team`：→ `runtime.disable(ctx, exec.agent)`，成功后注入 `DISABLE_INSTRUCTION`。

导出形状（供 `lib/preset.js` 使用）：

```js
export function teamToolDefinitions({ runtime, agentTeams, config, include });  // -> ToolDefinition[]（include 给名单时只返回子集）
export function controlToolDefinitions({ runtime, inject });           // -> ToolDefinition[]（两个开关）
export { TEAM_TOOL_NAMES };                                            // 名字真值在 lib/roster.js，本模块只转发（§0.1 第 14 条）
```

### 4.1 2026-12-14 第四轮真机定的三条硬规则

1. **`report_result`：`completed` 不许带 `unresolved`**。`formatReportParts` 已经把它渲染成
   「未决项（N，每一项都阻止验收）」，所以非空的未决项 + `completed` 是**语义矛盾**，
   校验层直接拒（错误正文要求改成 `blocked` / `needs_decision`）。
   真机依据：builder-p4 的 completed 报告带 2 条阻止验收的未决项，第一次只被「验收没跑」的措辞拦下，
   改措辞后就过了；tester-p4 的独立复核因此判 rejected。
2. **`spawn_teammate` 回执必须写 `toolSurface`**：`{ tier: 'ptc'|'native'|'inherited', runCode?: boolean }`。
   来源是 runtime 安装账本里的 `mode`（`applyMemberBatch` 实际声明成功的那一档），**不许**按预设猜。
   同时写一条明说档位的诊断（native 注明「没有 run_code，这是配置结果」）。
3. **任务板拒绝 owner 时的候选名单不许截断**：`formatKnownOwners()`，24 个以内完整列出，
   更多才折叠并给总数。真机依据：名册按创建顺序排，`slice(0,8)` 把本轮在用的 p4 三名队员全吃掉，
   「现在能用的是」反而指向已不用的旧名字。

### 4.2 判定链与报告规则的第五轮真机增量（2026-12-14 session-d710ceb7 第 6 轮）

1. **自证不许覆盖独立判定**（`verdictReport`）：同一目标（同 `taskId`；无 `taskId` 时同作者）上
   已有 `independent: true` 的判定时，作者本人再提交的判定**一律拒绝落账**（`ok:false` + 可执行说明）。
   独立判定之间仍可互相覆盖（复核者后来改判是正常行为）。
   ⚠️ 判据必须**包含命中的那条记录本身**：选择器从最新往回找，命中的就是这条 ——
   写成 `row !== entry` 会让守卫形同不存在（selftest 当场打红过一版）。
2. **`completed` 的未决项判据**：`unresolved` 里 `无` / `无。…` / `none` / `N/A` / `不适用` 视为自报为空；
   `无风险…` / `无误…` 这类不紧跟分隔符的仍按真未决项拦。
3. **删掉未决项要留痕**：`report_result` 记住每个作者**最近一次被拒的入参**（进程内 Map，不落盘）；
   下一次通过时若未决项从 N 降到 0、且 `evidence`/`acceptance` 里没有那条的关键片段（前 12 字符），
   返回值 `diagnostics` 里给一条显式诊断。不抛错 —— 报告是交付本身；但沉默会让「删掉 = 通过」成捷径。
4. **安装回执去重**（`recordMemberNoteOnce`）：同一 agent id + 同一条原文只落一次。
   官方在 turn 边界重建作用域会让 `installMember` 反复执行，实测一轮 34 条 notes 里 20 条是重复。

## 5. `lib/preset.js`（`builder-preset` 写）

> 注意：**本节与 §5.2 / §5.3 已过时且危险，先读 §0.1 第 15/16 条**：
> `apply()` **只注册一个提示词段**，`inject` 只有 `['systemPrompt']`；
> 两个命令与两个开关工具由 `registerControls(ctx)` 导出、在**宿主平面**注册
> （`lib/index.js` 调用）。在 preset 子树里发布能力会让**整份 preset 变 broken**（MAINTAINER-NOTES.md §8.2）。

```js
export const name = '@zws/dsh-dispatch-agent-team/preset';
export const inject = ['systemPrompt'];   // 注意：只有这一个（旧写法多声明四个服务，会让 preset 半整体不 apply）
export function apply(ctx) { ... }        // 注册提示词段 + 控制面（preset 层，只对本 preset 可见），整段 try/catch
export function registerControls(ctx);    // 只由 apply() 在**调度模式的 preset scope** 里调用（宿主平面调用 = 越界）
```

### 5.1 提示词段
```js
ctx.effect(() => ctx.systemPrompt.section({
  name: 'dispatch:playbook', order: 1, text: PLAYBOOK,
}), 'dispatch-preset: playbook');
```

### 5.2 命令入口：**只有** `/team`（**没有** `/team-off`）

注意：命令与开关工具由 `apply()` 在 preset 子树里注册（见 §0.1 第 19/20 条）：
**注册作用域决定可见范围**——preset 层只有调度模式的会话能看到，宿主平面会变成所有 preset 都能看到（越界）。
**关闭团队不用命令**：用户说「关掉团队」，Lead 调 `disable_agent_team` 工具。

0.1.7 硬校验：`dsh-commands/lib/index.js:78` `const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u;`，
`:150` 不匹配就 `TypeError`。中文命令名**不可能**，别再试。

**并且（2026-09-27 实测修正）**：Web 客户端里未注册的 `/xxx` 输入会被命令面板**吞掉**——
既不发模型也不报错。所以不能靠「提示词识别中文斜杠命令」来兜底；唯一入口就是 ASCII 命令名。

```js
ctx.effect(() => ctx.commands.register({
  name: 'team',
  description: '智能体团队（仅调度模式）：为当前会话开启 Agent Teams 协作。关闭：直接说「关掉团队」，Lead 会调用 disable_agent_team。',
  input: { hint: '可选：补充你的意图，例如「只做调研」「先审计划」', attachments: true },
  async handler(invocation) { /* invocation.agent / invocation.rawInput / invocation.attachments */ },
}), 'dispatch-preset: /team');
```

**`input.attachments: true` 是必需的（2026-10-07 用户实测）**：宿主执行器按这一位判定要不要收附件
（`dsh-commands/lib/types/index.js:330` `if (command.definition.input?.attachments !== true)
return settle({kind:'error', text:'/x does not accept attachments'})`），客户端把它渲染成
「/team 不接受附件，请先移除附件」（`dsh-client-ui-commands/lib/client.js:111`
`notice.attachmentsUnsupported`）。**不声明 = 用户贴图 + `/team` 直接被拒**，
而「贴一张截图让团队查」恰恰是调度模式最常见的入口之一。官方 `/plan`、`/goal` 都声明了它
（`dsh-plan-mode/lib/index.js:187`、`dsh-command-goal/lib/index.js:181`）。

声明后宿主会先做**准入**（`:338` `admitCommandAttachments`）再把已持久化的块交给 handler：
图片规范化落盘成 `ImageBlock`，文件按只读路径引用成 `FileBlock`（`dsh-attachment` README：
非图片文件不设类型与大小限制）。所以 handler 拿到的 `invocation.attachments` 是
**冻结的持久块数组**，不是浏览器原始数据；无附件时是空数组（`:48` `NO_ATTACHMENTS` 共享常量）。
本插件的做法与官方 `/plan` 逐字同形：**附件在前、用户原文在后，并入同一条 user 消息**
（`dsh-plan-mode/lib/index.js:217-223`）。

`handler` 要做：
1. `const agent = invocation.agent`；拿不到就返回一条 `success` 说明无法定位会话。
2. `const result = await runtime.enable(ctx, agent, {source:'command', rawInput: invocation.rawInput})`。
3. 成功后把 `teamCommandLine(rawInput)` **连同 `invocation.attachments`** 作为**一条 user 消息注入**，
   让 Lead 立刻按团队方式继续（附件必须一起进，否则宿主放行了、模型却看不到图）。
   **注入写法已定（builder-preset 实测后裁定）**：**自造 message 对象**，不要 import
   `@deepseek-ai/dsh-llm`：
   ```js
   const message = {
     id: <randomUUID()>,            // node:crypto 的 randomUUID()
     role: 'user',
     content: [{ type: 'text', text: enableInstruction(raw) }],
     source: { kind: 'user' },
   };
   agent.followup(message);          // 0.1.7 dsh-agent-loop/lib/index.js:806
   ```
   理由（实测）：从插件源码目录 `import.meta.resolve('@deepseek-ai/dsh-llm')` → `ERR_MODULE_NOT_FOUND`；
   而 profile 的 node_modules 链上那个是**全局 CLI 0.1.5 的 junction**，与运行中的 0.1.7 版本不一致；
   静态 import 一旦解析失败就是**模块加载期硬崩**，会连带打掉命令与配置页。
   形状与官方 `createUserMessage` 同形（`dsh-llm/lib/types/message.js:34-58`），且 `MessageId`
   是纯类型品牌、运行时不校验。
4. 返回 `CommandResult`：**`{ kind: 'success' | 'error', text: string }`**。
   注意：0.1.7 `dsh-commands/lib/index.js:184-204` 的 `normalizeResult()`：**没有 `kind` 字段直接抛
   `TypeError`（"handler must return a CommandResult"）**；`kind:'success'` 时 `text` 可选但必须是
   string；`kind:'error'` 时 `text` 必须非空。**不要返回 `{ok:true,text}`。**

`team-off` **已删除**（§0.1 第 20 条）：关闭团队改由模型工具 `disable_agent_team` 完成
（`lib/tools.js` 的 `controlToolDefinitions` 里那一个工具，走 `runtime.disable` + 注入 `DISABLE_INSTRUCTION`）。

### 5.3 两个开关工具（`enable_agent_team` / `disable_agent_team`）
```js
for (const definition of controlToolDefinitions({ runtime, inject: ... })) ctx.effect(() => ctx.tools.register(definition), '...');
```
在 `apply()` 里、**与命令同一个 preset 作用域**注册（所以别的 preset 看不到、也调不到）。
`runtime.enable` 另有 `assertDispatchPreset` 断言：不是 `dispatch-mode` 会话直接拒绝。

## 6. `lib/client.js`（`builder-ui` 写）—— 浏览器半

- **手写 lazy-CJS factory，不需要任何构建**（先例：`某个第三方插件/lib/client.js:1-9` 与尾部 `:488-494`）：
  ```js
  window.__ModuleLoader__.load({ id: '@zws/dsh-dispatch-agent-team', factory: (require) => {
    var module = { exports: {} }; var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' });
    const React = require('react');
    exports.inject = ['slots', 'locale'];   // 注意：两个（§0.1 第 17 条）
    exports.apply = function (ctx) { ... };
    return module.exports;
  }});
  ```
  必须同时以**裸包名**注册（`dsh-client-modules` 把浏览器半挂到「specifier 是裸包名」的 loader 行）。
- 页面注册（0.1.7 真实挂载点，keyed = **本包 package.json 的 name**）：
  ```js
  ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: '@zws/dsh-dispatch-agent-team',
    locale: 'dispatchAgentTeam',
  }, RosterPage)), 'dispatch-team: config page');
  ```
  槽位声明证据：`<本地 asar 解包快照>\asar-pkgs\dsh\node_modules\@deepseek-ai\dsh-client-ui-plugin-manager\lib\client.js:30-34, :3449-3452`。
  **不要**注册 `plugins.item` / `plugins.row.config`（那是别的 subject）。
- 组件签名：`({ t, view }) => ReactNode`。`subject` **不存在**（官方只给 `plugins.detail.*` 传它）。
  `view === 'summary'` 分支是防御性的：官方只在 `plugins.bundle.config` 槽位上以 `{ view: 'page' }` 渲染本组件。
  bundle 详情页的**基本信息（图标/标题/版本/包名/描述）由页面白送**（plugin-manager README + `:1908-1947`），
  你只做：角色列表 + 模型/强度选择 + 保存/放弃 + 状态提示。
- 数据与写入**全部走我们自己的 host 路由**（先例：**第三方插件** `@xxxyz/dsh-mcp-manager` v2.2.7 的 `apiCall()`，本机路径 `~/.dsh/profiles/web/node_modules/@xxxyz/dsh-mcp-manager/lib/client.js:91-101` —— 它不是官方包、也不在 `app.asar` 里，但**本机确实装着、行号可逐字复核**；官方侧对应的只有 `@deepseek-ai/dsh-mcp-client` 与 `dsh-mcp-resources`。**别人机器上不一定有这个包**，所以这条只作写法先例，不当作可移植的依据）：
  - `POST /zws-dispatch-agent-team/api`，header 必须带 `content-type: application/json`
    与 `x-dsh-plugin: zws-dispatch-agent-team`（CSRF 门，照上面那个第三方插件的 `:92-95`）。
  - ops（注意：现行实现比这里多 `revision` / `diagnostics`，见 §0.1 第 18 条）：
    `{op:'get'}` → `{ok:true, config, roles:[...], path, revision, diagnostics}`；
    `{op:'list-models'}` → `{ok:true, groups, failures}`；
    `{op:'set', args:{roles, revision}}` → `{ok:true, config, revision}`，revision 不一致时
    `{ok:false, conflict:true, revision, error}`；`{op:'reset'}` → `{ok:true, config, revision}`；
    `{op:'team-graph', args:{sessionId}}` → `{ok:true, graph:{nodes,edges,tasks,totals}, leadSessionId, notes}`
    （工作区画布的唯一数据源，见 §3 的 teamGraph；未开团队时 `{ok:false, notEnabled:true}`）；
    `{op:'team-conversation', args:{sessionId, targetId, limit}}` → `{ok:true, rows:[{kind,text,time}]}`
    （浮动窗口的对话尾部；targetId 不属于该团队 → `{ok:false}`）。
- UI 要求（「原版 UI 味道」：灰阶、细边框、12–13px、克制，**不要花哨、不要浓 AI 味**）：
  - 用 `var(--dsw-alias-border-l2, rgba(128,128,128,.45))` 一类主题变量（第三方 `@xxxyz/dsh-mcp-manager` 的 CSS 可抄）。
  - 每个角色一行：角色名（中文）+ 角色 id（等宽小字）+ 使命一句话；「模型」下拉；「思考强度」下拉。
  - 下拉用原生 `<select>` 即可（官方等价物 `Menu` 需要 ui-primitives，本包**不注入**它以降低失败面）。
    模型选项 value 用 `provider + '\u0000' + model` 不透明键，label 用 `provider / model`；
    每行第一个选项是「跟随 Lead（默认）」。
  - **思考强度行只在所选模型有 efforts 时渲染**；没有时显示一行灰字说明
    「该模型未广告思考强度（官方规则）；只有声明了 reasoningEfforts 的模型可选」。
  - 顶部一行状态：`已配置 {count}/{total} 个角色`（**total 是动态的 `roles.length`**，不是写死的 7/12）；
    保存成功/失败/冲突都要有可见反馈；保存中禁用按钮；有未保存改动时提示；
    **宿主的 diagnostics 必须显示出来**（配置文件坏掉时宿主会退回空配置并记一条诊断，
    页面若忽略它，用户看到的就是「全部跟随 Lead」的假象，随手一保存就把残留内容整份覆盖）。
  - 底部一段说明：默认（不配置）= 与 Lead 完全相同的模型与思考强度。
- 画布上的**共享任务归属**走节点卡片的悬停 `title`（`el.title = wsTaskTip(node.taskTip, node.name)`：
  `wsNodeCard` 建卡时挂、`wsUpdateCard` 就地刷新）。用户 2026-10-08 明确要求点击卡片后的浮窗只保留
  「指标 + 对话窗口」两块，所以这里**不新增区块** —— tooltip 零布局成本。图例那行（`wsLegendCol`）
  同步说明「悬停卡片看任务归属」。服务端只发结构化清单，句子在这儿拼（理由见上一条与下一节）。
- **服务端发事实，浏览器拼句子**（2026-10-14/15 定下的纪律，跨半边的文案一律照此）：
  宿主半**不知道界面语言** —— `dsh-client-locale` 的 `getSnapshot().active` 只在浏览器里有值。
  所以凡是会上屏的文字，宿主半只发**结构化字段**，句子由 `wsText` 按当前语言拼：
  `taskTip` → `{total, rows, omitted}`；折叠工具组 → `{count, rows}`；回合结局 →
  `{reason, message, code}`；历史快照 → `historyRecovered: boolean`；**画布底栏的宿主提示
  `notes`** → `{code, params}`（七个降级事实，`code` 与浏览器半 `WS_NOTE_CODES` 双向对齐，
  selftest 有闸门；旧宿主发纯字符串时直通显示，本半不认识的未来 code 就显示 code 本身）；
  工具标签 → `{titles, titlesEn}` + 内容指纹 `toolLabelsHash`（**不逐轮重发**：客户端带回
  上次的 hash，一致时服务端省略表本体 —— 整张双语表实测 7,286 字节 / graph 本体 30,656 字节）。
  反面教材就是原先那句 `notes.some(n => n.includes('团队可能已结束'))`：把界面文案当协议用，
  换语言或改一个标点，功能就静默失效（快照标记消失，而底栏仍写「真实会话日志」）。
  现在这条判据是 `historyRecovered`，notes 本身也不再是句子 —— 那段 `includes` 只是历史记录，
  **不许再往回写**（selftest 有一条闸门扫 `state.notes.join(` 直接上屏的写法）。
- **浮窗必须跟着当前语言**（`wsText` / `fallbackText` → `localeText` → 官方 `locale.bind(NS)`）：
  此前 `wsText` 是 `zh[key]`，**恒读中文**，119 处调用全中；补齐 `en` 也不会变英文。
  查找顺序 = 官方 locale 链 → 本文件 `zh` → key（缺键退中文而不是退 `wsSend` 这种裸键名，
  那是刻意选择：宁可一句中文，不给一串 camelCase）。语言切换时 `locale.subscribe` 回调
  `wsRelanguage()`：覆盖层是命令式 DOM，官方那次 React 重渲染**不会**顺手刷它。
  顶栏标签就地换字；抽屉关掉再重开（它的标签散在十几个闭包变量里，逐个补等于再写第二套
  渲染逻辑 —— 那正是本仓库反复栽的「抄两份迟早漂移」；代价是滚动位置与展开态回初始，
  换语言极低频，如实记在这儿）。
- 两本内联字典的**键集合必须严格相等**（selftest 有闸门），且**字典之外不许有中文字面量**
  （另一条闸门扫字符串字面量、剥掉注释）。只补 `en` 而不扫后者，英文界面照样漏几句硬中文。
- 逐行时间与复制（P1-3）照官方**有/无与左右顺序**，不是照我觉得好用：
  `wsFormatClock` 移植 `formatMessageClock`（chat-client.js:1057-1068：当天 `HH:mm`，
  同年 `clock.md` + 时间，跨年 `clock.ymd` + 时间；日期格式值取自官方 locale，不写死「月/日」）。
  谁有一行：用户行 `clock=start`（时钟在左）、助手行 `clock=end`（复制在左）、团队/通知行只有时间。
  工具行**不给**（官方 `tool-client.js` 里 `formatMessageClock` 出现 0 次）。
  复制的是**全文**：被截断的行先走 `team-detail` 取全文再写剪贴板，取不到就报失败 ——
  静默复制断尾的 2000 码元比没有复制键更糟。剪贴板两条路都在（`navigator.clipboard.writeText`
  失败/缺失退隐藏 textarea + `execCommand`），照 `dsh-client-ui-primitives` 的 `writeClipboard`。
- 两本内联字典（`const zh` / `const en`，`ctx.locale.register(NS, { zh, en })`）**不许有零引用文案**：
  selftest 按「键名是否以字符串字面量出现在字典之外」判引用 —— 本文件唯一的取键方式是 `zh[key]` 与 `t('key')`，
  全文没有 `'ws' + 变量` 这类动态拼键（逐行扫过），所以字面量判据是充分的。2026-10-14 据此清掉 6 条残骸：
  `wsDrawerRelations` / `wsDrawerNoRel` / `wsDrawerTasks` / `wsDrawerNoTask`（2026-10-08 删区块时忘了删文案）、
  `cacheModeDefault`（zh+en，模式下拉只有 auto/on/off）、`wsCacheRead`（卡片用的是硬编码的 `cache` 微标签）、
  `wsStateProvisioning`（`wsStateOf` 把 provisioning 归进 running）、`wsQSentAsMsg`（被 `wsQNotSettled` 取代）。
- **队员 agent 预设这一列（2026-10-15）**：宿主只发事实 —— `agentPresets: {presets:[{id,name,available,reason,detail?}], notes:[]}`
  （'`reason`' 只有 `not-registered` / `broken` / 空 三种），句子由页面拼；显示名照官方
  `presetDisplayText` 的次序：注册表发布的 `name` → 官方 locale 的内置名（绑 `settings.agentPreset`
  命名空间读 `presetStandardName` 等键，**不复制第二份中文**）→ 本文件字典 → id。
  不可用的 id **留着并禁用 + 括号写原因**，不藏（藏起来只会让人以为功能坏了）；宿主没带这张表时整列
  禁用并给出唯一原因。草稿行是 `{key, effort, preset}` 三字段对象，被 8 处重新构造 ——
  **任何一处漏带一个字段就是静默丢配置**，所以 `tools/selftest.cjs` 直接禁掉两字段形状。
 - **配置页的下拉一律是 `.dat-bulk-ctl` / `.dat-ctl` 的**直接子节点**（2026-10-15 用户报「总控页面空白太多」）**：
   少一个闭括号时 React 把第三列塞进第二列里面，**一句不报**，坏的只有版面（flex 容器少一格 → 左边与中间
   各空出一整块）。判据在 `tools/client-smoke-test.cjs` §10，用的是 `node.props.children`（同级），
   **不是** `findAll`（后代）—— 后代搜索对套娃免疫，§9 那批定位全用 findAll，所以这个 bug 一路溜到用户面前。
 - **工具调用的展开层不许再写死尺寸**：`.dbox` 高度是 `min(52vh,480px)`（随视口），每块展开层顶上有一颗
   「放大查看」（`wsOpenDetailZoom`）。面板**挂在 `.dat-ws` 根节点**而不是抽屉里 —— 抽屉带 `transform`，
   固定定位的后代在它内部会改成相对抽屉定位，宽度照样被夹死；顶边必须让出 `--dat-chrome-top`，
   否则 Windows 的 −□× 点不动（与 `.ws-drawer` 同一条理由）。三条硬规矩：按钮点击要 `stopPropagation`
   （否则同一次点击顺带把那一行折叠掉，面板一闪就没）、Esc **先**关面板再关抽屉、关抽屉顺手关面板。
   闸门：`tools/selftest.cjs` 那条「放大查看」，五处各做过变异（改坏 → 各自报出各自的原因）。
 - **批量调用开关是第四维，且**不**摞进下拉那一列**（用户 2026-10-15 的版面要求）：它是
   `.dat-row` 的**直接子节点**、位于 `.dat-role` 与 `.dat-ctl` 之间（正好填掉原来那块空白）。
   默认打勾（`batch` 缺省 = 开，只有显式 `false` 才关，所以「关」才落键、配置不会越长越脏）；
   统一那一格的判据是「**全部角色都开才打勾**」，不一致时旁边写一句原因（可以不准，不许静默）。
   闸门：`tools/client-smoke-test.cjs` §11 七条（读回来=显示、同级、开关往返、脏标记回得去）。
 - **统一选择那一排的四格必须等高骨架**（2026-10-15 用户第二次报版面：「选择框不在一行，有些不美观」）：
   `.dat-bulk-ctl` 是 **`align-items:flex-start`**（顶对齐），每格恒定三个孩子 —— `span.dat-label` /
   控件 / `span.dat-hintslot`。**提示槽永远存在**，没话要说时也是空串而不是 `null`：一旦某格
   只在"有提示"时才有第三个孩子，那格就比别人高一行，底对齐的旧 CSS 会把它的下拉整个顶上去
   （截图里「agent 预设」高出半截就是这么来的）。勾选格的 `.dat-checkline` 固定 `height:24px`
   并带同款描边，与 `select` 同高。判据两半：结构在 `client-smoke` §12（含"全一致时也必须有空槽"
   那份配置 —— 第一版只测了"有话时三个孩子"，变异「没话时省掉槽」完全不红，是空转闸门），
   CSS 在 `selftest` 那条（把 `flex-start` 改回 `flex-end`，67 条冒烟全绿，只有这条会红）。
 - **草稿行只有一个构造口 `makeRow(key, effort, preset, batch)`**：加第四维时把原先散在 14 处的
   对象字面量全部收进来。selftest 那条闸门因此从「禁两字段形状」升级成「禁任何绕过 makeRow 的
   行字面量」—— 判据是十几条**字面文本**而不是正则（正则的转义在多层 here-string 里被吃掉过）。
- **绝对不要**：写 `context.mutate` 之外的通道、注入本包没声明的服务、import 本包没声明的模块。

## 7. `locale/zh.json` / `locale/en.json`（`builder-ui` 写）

`meta.title` / `meta.description`，插件页与「已安装」列表卡片用它们：
```json
{ "meta": { "title": "调度模式智能体团队", "description": "为 12 类队员分别指定模型与思考强度；保存后由调度模式的 Lead 在派队员时使用。" } }
```

**`meta.detail` 刻意不写（2026-11-06 用户定案）**：详情页正文就是 `README.md`。
官方 `@deepseek-ai/dsh-plugin-detail` 的 `readPackageDocument` 先读 `locale/<lang>.json` 的
`meta.detail`，**没有这个键才退回 README**（`README_NAMES`：`README.md` / `readme.md` /
`Readme.md` / `README.markdown` / `README`）。用户要的正是「详情页能看得到 README」——
这是官方更新后的正常形态，**不要**加 `meta.detail` 去换掉它，也不要用 CSS 藏正文。
副作用要记住：`README.md` 会原样显示在插件页，所以它同时也是**面向用户的门面**，
写它要按文档写（角色数量等数字由 drift-check 12d 对账，README 已纳入那张表）。

## 7.2 左侧栏入口（2026-11-06 加）

除了配置页，本包在**两处**各注册一对槽位。成对是硬约束，不是习惯：

| 槽位 | kind | 必填 | 我们给的值 | 组件 |
|---|---|---|---|---|
| `sidebar.panellist` | `list` | **`id`**（缺 id 在 `register` 时直接抛） | `id: 'dispatch-agent-team'`、`order: 20`、`locale: NS`、`label: () => localeText('wsPanelNav')` | `TeamPanelIcon` |
| `main` | `keyed` | **`key`**（缺 key 同理） | `key: 'dispatch-agent-team'`（**必须等于上面的 id**）、`locale: NS` | `TeamWorkspacePanel` |

为什么 `id` 与 `key` 必须同名：侧栏行的点击走 `selectPanel(id)`（`dsh-client-ui-sidebar/lib/client.js:218-225`），
而 `ctx.layout.selectPanel` 先校验 `ctx.slots.entries('main').some(entry => entry.options.key === id)`，
不成立就**抛错**（`dsh-client-ui-layout/lib/client.js:523-527`）。写成两个名字，点侧栏那一下就是一次未捕获异常。
两处各自独立 `try/catch`：任一注册失败只少一个入口，配置页（用户的主入口）不受影响。
**绝不**把 `main` / `sidebar.panellist` 写进 `exports.inject` —— 它们是官方 bundle 提供的**槽位**，
不是服务；写进去会让整行不 apply（本仓库踩过一次，插件直接消失）。

图标组件的 props 只有 `{ size, active }`（`dsh-client-ui-sidebar/lib/client.js:229-232`），
所以尺寸必须跟着 `size` 走；`label` 必须是 thunk，侧栏订阅 locale 变化后会重读它
（同文件 `:691-707` 的 `syncPanels`），写死字符串的话切语言得刷新才生效。**不需要 pin**：
未 pin 列表默认空（`:13 const NO_PANELS = []`），所有 panellist 行默认都显示。

面板里显示的是**配置页本体**：`TeamConfigPanel` 只包一层 `.dat-panel`（滚动 + 留白），
内容就是 `RosterConfigPage` —— 与插件详情页那一段**同一个组件**，同一套数据通道与保存语义。
用户 2026-11-06 明确纠正过一次：「跳转的不是工作区！跳转的是配置界面！」。
传参必须是 `{ t, view: 'page' }`：`view === 'summary'` 是给卡片留的防御分支，只渲染一行摘要。
**不要**再抄一份页面：两份必然漂移（本仓库反复栽的坑），smoke 有一条钉「面板的孩子是配置页组件本身」。
工作区仍是老入口（会话成员面板 →「进入工作区」），不受本次改动影响。

闸门：`tools/drift-check.cjs` 的 8e（官方槽位名 / `main` 的 `kind:"keyed"` /
`entry.options.key === id` 校验 / panellist 渲染时的 `size` prop 四条，逐条做过变异验证）、
`tools/client-smoke-test.cjs` 的「侧栏入口 / 侧栏图标 / 侧栏面板」三组。

## 7.5 活体 API 契约（Lead 用运行时 Inspect Provider 实测，**以此为准，不要再猜**）

### `agent/request` waterfall（队员模型/强度覆盖用）
```
'agent/request'(this: Scoped<Agent>, payload: { agent: Agent; turn: number; step: number; signal: AbortSignal },
                next: () => Promise<LlmCallConfig>): Promise<LlmCallConfig>
mode: waterfall
scope-filtered dispatch (@deepseek-ai/dsh-scope): agent-scoped listeners receive only that agent
```
> "Replace the frozen call configuration. `await next()` yields the config the machine would use (agent options on
> the first request, the logged header afterwards); return a replacement to switch. … On step admission, this runs
> after assembly and `step/start`, before the system prompt and accepted user batch are committed."
`LlmCallConfig = { provider, model, reasoningEffort?, temperature?, maxTokens?, stop? }`

**因此监听器必须写成**（与 0.1.7 `dsh-agent/lib/types/model-selection.js` 一致）：
```js
agent.ctx.on('agent/request', async (_payload, next) => {
  const resolved = await next();
  if (route === undefined) return resolved;
  const { reasoningEffort: _inherited, ...rest } = resolved;
  return { ...rest, provider: route.provider, model: route.model,
           ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) };
});
```

### `ctx.llm`（模型目录与 preflight，宿主侧）
```
@Remote listProviders(): LlmProviderInfo[]                         // [{id, name}]
@Remote listConfigurableProviders(): LlmConfigurableProvider[]
async listModels(provider: string): Promise<LlmModelInfo[]>        // [{provider,id,name,description?,inputModalities?}]
async resolveModelInfo(provider, model, signal?): Promise<LlmResolvedModelInfo>
        // { ...LlmModelInfo, context?, defaultMaxTokens?, reasoning?: { efforts: [{id,name,description?}], defaultEffort? } }
async resolveCallConfig(config: LlmCallConfig, signal?): Promise<LlmCallConfig>
        // 校验；不支持的 effort 会抛 LlmError(code='UNSUPPORTED_REASONING_EFFORT')，不做钳制/别名
```
`listModelCatalog(ctx)` 就按 `listProviders()` → 对每个 provider `listModels()` → 对每个 model
`resolveModelInfo()` 组装；`failures` 收集失败的 provider。**没有 `reasoning` 的模型一律不给 efforts。**
`preflightRoute` 可以用 `resolveModelInfo` 判定 effort 是否在 `reasoning.efforts` 里（不要用会抛错的 `resolveCallConfig` 做主判定，
但它可以用来做最终确认——注意两者都会碰适配器，注意 signal 与异常处理）。

### `ctx.webServer`（宿主 HTTP 路由）
```
register(route: { kind: 'exact'|'prefix'; path: string; handler: (req, res) => void|Promise<void> }): () => void
```
重复的 (kind, path) 会抛错；`register` 不会自动绑定生命周期，**必须**放进 `ctx.effect(...)`。
`res` 是 `ServerResponse`（node `http.ServerResponse`）。

### `plugins.bundle.config` 槽位（客户端，运行时实测）
```
name: "plugins.bundle.config"   kind: "keyed"   scope: "root"
registration: [{ name: "key", type: "string", required: true }]
purpose: "A bundle's own configuration, keyed by the bundle's package name and rendered on the
          bundle's page between its description and its rows (`view: 'page'` only)."
ownerProps: { view: 'summary' | 'page'; form?: ConfigPageForm }
```
URL 级事实：**必须**用 `key: '@zws/dsh-dispatch-agent-team'`；`view: 'summary'` 返回一行文本，
`view: 'page'` 返回完整表单。`form` 可能不存在（我们的行不声明 Config schema）——**不要依赖它**。

## 8. 通用纪律（所有人）

- **代码注释与文档里的行号指针会被编辑挪走**（2026-10-15 全仓实扫，数字都用闸门那套规则数，可复跑）：
  本仓库自引用 = 勘误表 9 处（日期化历史，闸门不核）+ 正文 17 处（官方速记 2 + 句中点不出
  符号而机器判不了 5 + **可判 10**）。**开工前的 HEAD：可判 9 条里 5 条已指错**
  （lib/runtime.js 对 index.js:282/:336/:539 与 integration-test 的同两条 —— 更早的欠账）。
  本轮`git diff` 可复跑：含行号的引用句共改动 **8 行 / 9 条指针**
  —— 上面那 5 条旧账，加上被我自己这几轮**当场弄坏**的 4 条：往 client.js 插进 800 行字典与
  注释后，上一轮刚写对的「lib/client.js:2123-2126」飘到 React.createElement；roster.js 加几十行
  后，一直对的 `TEAMMATE_TOOL_DENY :472-482` 也飘了。**这就是复发机制：写的时候对 ≠ 以后一直对**，
  指针是被别人的编辑挪走的，所以要有闸门，而不是改完就算。
  现在可判的 10 条 **0 失效**（`node tools/selftest.cjs` 里那条闸门可复跑）。闸门只管 `lib/X.js:NN` 这种**行号**指针；我最初犯的「见 §6」
  是**章节**指针，不在它覆盖内（那次靠自查抓到，改成核实过的 :2176 与 §1 的 ROLES 行）。规矩：
  写指针时**句子里必须点得出目标符号名**（`clipLine`、`LINE_MAX`、`TEAMMATE_TOOL_DENY`
  这类），改完自己那条句子后要能核；大段插行之后主动复查自己写过的指针。
  `tools/selftest.cjs` 有一条闸门核这件事：它只判「句里点得出符号」的指针（±8 行窗口
  里必须出现该符号），勘误表整行（日期化历史）与官方包路径（全路径尾巴 / 跨行折断 /
  句中点了 mcp-manager、dsh-xxx 的速记）都跳过，宁少判不误判。

- **报告器契约要写清「怎么算失败」，否则闸门会静默空转**（2026-10-15 实修）：
  `tools/selftest.cjs` 的 `check()` 过去只看「有没有抛错」，**返回值里的原因字符串被当成 PASS**；
  而 `tools/drift-check.cjs` 的 `check()` 是「返回非空字符串 = FAIL」。两套并存的结果是：照
  drift-check 的写法给 selftest 加闸门，**从诞生起就是绿的**，改坏被检代码也不报。现在 selftest
  与 drift-check 同契约（返回非空字符串一律 FAIL），既有 107 条无一受影响（它们都用 `assert` 抛错）。
  教训：**新加一条闸门时必须做一次变异测试** —— 把它保护的那段代码改坏，看它咬不咬；不咬的闸门比没有更坏，
  因为它给出的是「已经覆盖了」的假证据。本轮两条预设闸门正是靠变异测试现形的。
- **测试之间不许泄漏共享状态**：`integration-test` §7.9 的「预设没装」负例把 fake 注册表里的一项
  `stands.delete(...)` 了没还原，后面路由层读注册表的那条闸门就假失败（第一版就是这样）。
  负例要**当场还原**，并且把「为什么必须还原」写在删除处。
- **引用官方文件必须拼全包名**（同一天踩到）：注释里写裸 `lib/index.js:708` 指官方注册表，
  而**本仓库也有** `lib/index.js` —— 行号闸门按本仓库解释，于是把我引到「符号对得上但指的是
  另一处同名调用」的错上（`apply()` 的 `loadConfig` 预热在 :490，我引的 :250 是路由里另一处）。
  规矩：官方的一律写 `dsh-xxx/lib/index.js:NNN`；本仓库的才允许裸路径。
 - **变异测试必须每轮从干净副本还原**（2026-10-15 自己犯的）：我写的变异脚本每次 `apply` 都把「当前文件」
   备份成 clean，于是第二轮之后备份里已经带着上一轮的破坏 —— 四条变异跑完只报出**第一条**的原因，
   后三条根本没测到。正确形状：先存一份真正的干净副本，每轮 `restore → mutate(单点) → 跑 → restore`，
   并且核对**失败消息的文字**是不是这一轮该报的那条（只看到 FAIL 不算，它可能是别的变异留下的）。
   同一份脚本还要在「needle 没命中」时响亮失败（`NEEDLE MISS`），否则就是空跑一轮绿。
 - **别拿「报错文案」当「提示词判据」的钥匙**（2026-10-15 实犯）：`integration-test` §7.10 第一版
   用 `callable directly` 判「PTC_ONLY 那句在不在」—— 那是**运行时报错**里的词（dsh-tools:2545），
   提示词里那句官方原文是 `is the only tool you can call directly`（:2517）。结果正向断言假通过，
   只有我特意加的**负对照**（"ptc 档里必须能看到这句"）报了「本条断言是空转的」才现形。
   教训两条：① 判据字符串必须从**它要判的那个载体**里抄，不能从相邻现象抄；② 每条这类断言都配一个
   反向基线，「应该出现的没出现」要能自己喊出来 —— 没有负对照，判据漂了就是一台永绿的机器。
 - **加第 N 个维度之前，先把散落的构造点收成一个构造口**：草稿行从 14 处字面量收成 `makeRow` 一处，
   第四维才敢加。否则每加一维都要人肉找齐 14 处、再写 14 条字面量闸门，而漏一处的表现是
   「界面正常、保存回执正常、下次载入才发现配置没了」—— 最难查的那一类。

- 只写自己名下的文件；**不要**动别人名下的文件，也不要动本文件与已冻结文件。
- 每个 JS 文件写完后跑 `node --check <file>`（`lib/client.js` 会被 `node --check` 当作 CJS，
  它用了 `window`——用 `node --check` 仍可语法校验，若要更稳可只跑语法检查不看运行）。
- **不允许幻觉 API**：任何你 import 或调用的 API，必须在 0.1.7 的解包源码里能找到行号，
  并把 `文件路径:行号` 写进你的完成汇报。
- 不确定就停下来问 `lead`，不要猜着写下去。
- 完成汇报（`send_message` 给 `lead`）必须包含：改了哪些文件、每个关键 API 的证据行号、
  你实际跑过什么验证、还剩什么没验证。

---

## 8. 宿主耦合面 × 破了会看到什么（症状映射，2026-12-04）

**为什么需要这一节**：`tools/drift-check.cjs` 的报错是「期望在 X 文件找到 Y，实际没有」——
**精确但没有症状映射**。运维视角缺的是「所以我会看到什么」。`INTERFACES.md` 是契约清单、
drift-check 是可执行对账，两者合起来比「人工 checklist」强；缺的正是这一列症状。

**怎么用**：看到左列症状时，直接跳到对应耦合面去查，不用从 1415 行契约里翻。
drift-check 红的时候，它会给「精确位置」；这一节给「用户会怎么感知」。

| 耦合面 | 用什么（真值在代码里） | 破了会看到什么症状 |
|---|---|---|
| `systemPrompt.section` 注册 | `ctx.effect(() => systemPrompt.section({name, order, text}))` | `/team` 还在但 Lead **不遵守调度纪律**（PLAYBOOK 没注入）；队员之间提示词不再逐字节相同（缓存命中率掉） |
| `ctx.effect` 里用属性访问取服务 | 必须先在 apply 里 `serviceOf(ctx,'systemPrompt')` 再进 effect | **静默**：整段 PLAYBOOK 消失，只有一条诊断（2026-09-28 真实故障） |
| `ctx.inject(['commands','tools'])` | 控制面注册在 **preset 作用域** | 所有 preset 都能看到 `/team`（越界，2026-09-28 实测）；或反过来 `/team` 完全不存在 |
| `tools.register`（九个团队工具） | 注册进 agent 作用域；同名会 `already registered in this scope` | 开团后 spawn 报「工具已注册」→ 角色/模型参数全丢；页面「Team 暂不可用」 |
| `tools.restrict({ deny })` | 只过滤**继承面**，摘不掉 own 层 | 队员仍能拿到 `spawn_teammate` / `interrupt_agent`（本插件的新手最容易踩） |
| `tools.guard`（冻结验收文件） | `scoped.tools.guard(guard)`，拒绝是**终局** | 队员改掉测试文件而验收照样通过（判据被判定对象改写） |
| `agent/created` / `agent/disposed` | 同步回调里装覆盖与工具面 | 队员第一步用**继承来的**组合与模型（角色配置第一步不生效，2026-11-17 真机） |
| `agent/pre-step` **select** | 新宿主主路（0.2.1-alpha.4 起）。⚠️ preStep 在派发本事件**之前**就读走了 `model.current()`（`dsh-agent-loop:710`），所以这里 select 对**当前** step 太晚、只对下一步生效；当前步由 `turn/start` 的早钉 `repairMemberModelSelection()` 负责 | 角色模型不生效，且报 `agent/request proposed "X" after step preparation fixed "Y"` |
| `agent/request` waterfall | **只在旧宿主注册**（`modelApi === undefined`）。新宿主禁止再注册：官方步进准备已固定 selection，再提不同路由就整轮抛错（2026-12-14 第三轮 verify-p3） | 新宿主上它**不能改模型**（会抛）；只在旧宿主生效 |
| `subagents.rootOf / listDescendants` | rc.3 的成员枚举与树根解析 | **队员互发消息失效**：队员 `list_agents` 只看到自己（2026-12-04 修的就是这条） |
| `subagents.sendMessage` | 只拒「发给自己」，不要求发件人是祖先 | 队员之间发不出消息（但通常不是它的错：是名字解析/名单不全） |
| `subagents.namesOf` | 取队员的 model-facing 名字 | `report_result` 的任务坐标对不上（症状只是「task_id 不在你名下」） |
| `subagents.startActivation`（rc.3） | `delivery:'parent'` + continuable | 队员不是常驻的：一次跑完就没了，`send_message` 唤不醒 |
| `agentTeams` 任务板四件套 | `createTask/getTask/listTasks/updateTask`（rc.3 仍在） | 任务板永远是空的；或 claim/complete 报 revision 冲突 |
| `agentTeams.setEnabled/isEnabled` | 官方团队开关（**本插件只读**） | 若误调 setEnabled：与官方 UI 抢开关；只读失败：`/team` 报「请在插件页启用官方行」 |
| `workspaceRegistry.archiveSession` | `{ stopActivity }` | 归档变空操作；或把还在跑的队员停掉（自动归档必须传 `false`） |
| `webServer.register` | `kind:'exact'` + handler | **配置页整页打不开**（唯一数据通道没了），但团队能力仍可用 |
| `connection.admit` / `requestRejection` | 写路由的官方准入闸。**但 0.3 上不要从插件侧调**：WebServer 已在 dispatch 前按 `route.auth` 完成准入（`dsh-host-webserver:501/656`，官方 `dsh-host-open-in-app` 的 handler 也不调）。`admit` 内部的 `this.authentication` 会被 cordis traceable 代理转成 `ctx["connection.authentication"]`（`createTraceable` :136），非 connection 自己的 fiber 调用必抛。0.2 没有 authorize 层，`requestRejection` 是唯一一道 | 配置页 **500**「官方准入校验失败: connection.requestRejection is not a function」（0.3 删了那个 API）；或 **500**「cannot get property "connection.authentication" without inject」（0.3 上调了 admit）；或降级为「只有自定义头」，日志里有一条 warn |
| `ctx.locale` | `getSnapshot().active` 决定中英 | 页面语言与宿主设置不一致（或整页英文/中文不切换） |
| `settings.prepareDocument` | 定位 DSH 主目录 | 配置写到错的目录；状态文件里 `configPath` 异常 |
| `ctx.llm.resolveModelInfo` | 思考强度档位 | 选了 `reasoning_effort` 但被丢弃（宿主抛 UNSUPPORTED_REASONING_EFFORT） |
| `loader.import`（executor 预热） | 批量调用档（native / ptc） | 队员「批量调用」开关不生效：该给 run_code 的给了原生工具 |
| `ctx.slots.register`（客户端） | `plugins.detail.section` / `main` | 配置页那一块**整块不渲染**（服务器端一切正常，只有页面空白） |

### 症状 → 先查哪张表

- 「`/team` 没有这个指令」→ 控制面注册面（第 3 行）或 preset 是否被选中。
- 「开团了但队员不听话 / 不按简报干活」→ PLAYBOOK 注入（第 1–2 行）。
- 「队员说不认识队友」→ 树根解析（第 10 行，2026-12-04 的修复）。
- 「报告绑不上任务」→ `namesOf`（第 12 行）。
- 「配置页空白 / 打不开」→ webServer 路由（第 17 行）或准入闸（第 18 行）。
- 「模型没按角色走」→ pre-step select（第 8 行）与 agent/request（第 9 行）**两条路都要在**。
