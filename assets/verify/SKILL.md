---
name: verify
description: 调度模式插件的真机验收 harness：改完 lib/*.js 或预设后，用真实会话证明它真的能用。含只读体检六条命令、两档工具面判据、主验收提示词、逐条判过标准、出错取证路径。
---
# 调度模式插件：真机验收（verify）

> 这份技能回答一个问题：**改完这个插件之后，怎么用真实会话证明它真的能用。**
> 它不是发布清单（在 `README.md` 的「维护」节），也不是实现契约（在 `INTERFACES.md`）。
> 这里只讲「怎么测、看什么才算过」。

## 什么时候加载这个技能

- 改过本插件的 `lib/*.js`、`presets/*.yml`、`cordis.patch.yml`，准备说「改完了」之前。
- 用户报「还是不行 / 没生效 / 行为跟文档不一致」，需要自证到底跑的是哪份代码时。
- 升级 DSH 桌面端之后（官方实现变了，本插件的假设要重新核）。

## 三条硬前置（不满足就别测，测的是空气）

1. **重启 DSH 桌面端**：宿主半 `lib/*.js` 只在启动时加载。改了不重启 = 测的是旧代码。
2. 改了 `lib/client.js` 还要**刷新浏览器**：浏览器半随页面加载。
3. 会话要**完全访问** + **调度模式**（只有这个 preset 注册本插件的团队工具）。

> 判断「到底加载的是哪份代码」：`node tools/repair.cjs` 会告诉你 profile 链到哪个目录；
> 那个目录必须是你的源码目录，否则改的地方和跑的地方是两回事。

## 只读体检：先跑这六条（不需要人工会话，随时可跑）

```bash
node tools/selftest.cjs           # 纯逻辑回归（零 dsh 依赖）
node tools/drift-check.cjs        # 官方实现假设校验（升级 DSH 后必跑）
node tools/integration-test.cjs   # 真链路集成
node tools/client-smoke-test.cjs  # 浏览器半渲染冒烟
node tools/repair.cjs             # 安装状态体检
node tools/ops-mount-check.mjs    # dsh-ops 四组件挂载（不用重启）
```

> 除 `client-smoke-test` 外，其余要先有安装期那个依赖 junction（跑过 `repair.cjs --apply`）。
> 报 `ERR_MODULE_NOT_FOUND` 是「还没装好」，不是插件坏了。
> 四个套件结尾都会打印**最慢 5 条断言**——先看那个再决定要不要全量重跑。

## 下面是原 VERIFY.md 的完整内容（人工会话验收）

---

# 真机验收指南

> 这份文件回答一个问题：**改完代码之后，怎么用真实会话证明它真的能用。**
> 它不是发布清单（那个在 `README.md` 的「维护」节），也不是实现契约（那个在
> [`INTERFACES.md`](./INTERFACES.md)）。这里只讲"怎么测、看什么才算过"。

## 零、先决条件（不满足就别测，否则测的是空气）

| 项 | 要求 | 为什么 |
|---|---|---|
| **重启 DSH 桌面端** | 必须 | 宿主半（`lib/*.js`）只在启动时加载。改了不重启 = 测的是旧代码，这条踩过多次 |
| 浏览器刷新 | 改了 `lib/client.js` 时必须 | 浏览器半随页面加载 |
| 会话权限 | **完全访问** | `ops_bash` 与四个 job 工具的发布门要求它 |
| 推理模式 | **调度模式** | 只有这个 preset 会注册本插件的团队工具 |

> 判断"到底加载的是哪份代码"：`node tools/repair.cjs` 会告诉你 profile 链到哪个目录。
> 目录必须是你的源码目录，否则改的地方和跑的地方是两回事。

## 一、两档工具面（这是最容易测错的地方）

「批量调用」这个开关决定队员**拿到什么工具**，与它的角色无关：

| 开关 | 呈现档 | 队员实际拿到的 | 按推荐配置属于这档的角色 |
|---|---|---|---|
| **开**（默认） | `ptc` | **只有 `run_code`**；原生工具不可见。只有这档能拿到 dsh-ops 的 `ops_batch`/`ops_result` | researcher · scout · frontier-auditor · plan-critic · verify · red-team · visual-critic |
| **关** | `native` | 全套原生 `edit`/`write`/`read`/`grep`/`pwsh`…；**没有** `run_code` | builder · integrator · tester · refiner · scribe |

**配置页点一次「推荐」按钮**就会按上表填好。

> **判据只看 `spawn_teammate` 回执里的 `toolSurface`**（`tier: "ptc" | "native" | "inherited"`、
> `runCode: true/false`）。**不要按「预设是不是 ptc」去猜**：这一档由「批量调用」开关决定，
> 与 agent 预设无关。2026-12-14 第四轮真机就是这么误判的 —— builder 的角色配置是
> `preset:"ptc" + batch:false`，它拿到 native（没有 `run_code`）**完全正确**，
> 探针却按「preset=ptc 就该有 run_code」判了 FAIL-A。

> ⚠️ 官方已删掉 `both`（原生 + `run_code` 并存）这一档。历史文档里凡是提到 "both 档"
> 的都是 2026-10-21 之前的旧口径，不要照着配。

怎么看队员**真的**拿到了什么：`node tools/session-probe.cjs --tools --session <会话子串>`

## 二、主验收提示词（一次覆盖全部关键路径）

把下面整段贴给 Lead。**每一行括号里的内容是我要看的证据**，缺一行就算没测到。

```text
/team 【真机验收】只在 .probe-tmp/verify/ 下写，不要改 lib/、tools/、presets/、README.md。

1. 不传 name 派一个 builder，记下自动分配的名字。
   （证据：实际名字）
2. 故意用 name="builder-1" 派一个，把报错全文一字不改抄下来。
   （证据：报错全文。要能看到「现在就能用的名字："X" 或 "Y"」，
     且 X/Y 互不相同、都不是已占用或历史用过的名字）
3. 故意用 name="chain-a" 再派一个，同样抄全文。
   （证据：报错全文。应当只给一套答案，不许出现「改成 builder-2」这种与候选段打架的句子）
4. 用第 2 步报错里给的第一个候选名真派出去，确认成功。
   （证据：成功/失败 + 返回的 member）
5. 建 3 条任务，写域写成具体文件（verify/a.mjs、verify/b.mjs、verify/c.mjs），不要写目录。
   （证据：创建返回里 writeScopeWarnings 是空数组；官方面板上没有红字 overlap）
6. 先 complete 一条还没 claim 的任务，抄下报错全文。
   （证据：报错里必须有「下一步：…先 claim…」）
7. 用 send_message 给单个队员发指令 2 次。
   （证据：两次都返回 accepted:true；全程不许出现 INVALID_TOOL_OUTPUT）
8. 做一次「定向指令误用广播」：文案写「【builder-x 请执行·其他人忽略】……」，但不传 targets。
   （证据：返回值 diagnostics 里有「改用 send_message」那句提醒）
9. 派一名 verify 实跑核验第 4/5 步的产出。
   （证据：verify 的 report_result 状态与验收结论）
10. 收尾把任务板全部闭环。
   （证据：team_task_list 里 open 数为 0）
```

## 三、判过标准（逐条对，不许"差不多"）

| # | 通过条件 | 失败通常意味着什么 |
|---|---|---|
| 1 | 自动分配了形如 `builder` / `builder-2` 的名字 | 命名算法坏了 |
| 2 | 候选名**互不相同**且**都空闲**（含历史名单） | 判重口径错了（只用活体名单就会撞历史） |
| 3 | 报错里**只有一套**建议 | 提示拼了两处、互不一致 |
| 4 | 照建议改真能成功 | 建议的名字不可用 —— 这比不给建议更坏 |
| 5 | 写域是具体文件、无 overlap 告警 | 写域填成目录（官方按路径前缀判重叠） |
| 6 | 报错带可执行的「下一步」 | 错误码翻译丢了 |
| 7 | 无 `INVALID_TOOL_OUTPUT` | 工具返回值与 `output.schema` 不一致（曾导致每次成功投递都报错） |
| 8 | 出现定向广播提醒 | 护栏没接线 |
| 9 | verify 有独立证据、状态正确 | 队员在走过场 |
| 10 | 未闭环 0 条 | 收尾没做完 |

## 四、出错时抓什么回来

1. **会话 ID**（`session-xxxxxxxx-…`，Lead 那个）
2. 跑的是哪一段提示词、当时的配置（哪档开关）
3. 你肉眼看到的异常（截图最好）

拿到会话 ID 后可直接定位：

```bash
node tools/session-probe.cjs --tools --session <会话子串>   # 该会话真实的工具面
node tools/session-probe.cjs --calls --session <会话子串>   # 它的工具调用明细
node tools/cache-prefix-audit.cjs --all --tail 200           # 缓存命中与断点（按会话滚动）
```

### 两个 2026-12-14 之后的新判据

- **队员每轮第一次工具调用 `unknown tool "X"`**：这是第四轮真机修掉的竞态，修好后**不该再出现**。
  若又出现，先看状态文件 `notes` 里那名队员挂档那条：写「**同步挂** native/ptc root registry」= 走的新路径
  （问题在别处）；写「**回落 ctx.plugin**」= 同步挂载失败（多半是官方改了 registry 的导出形状，跑 `drift-check`）。
- **`report_result 失败：status=completed 与未决项矛盾`**：这是服务端在拦「自相矛盾的完成报告」，不是工具坏了。
  先解决未决项，或把 `status` 改成 `blocked` / `needs_decision` 再交。

### ⚠️ 会话日志里**没有**插件的正向执行证据

`session-probe.cjs` 只解密 `session.v4.jsonl.zstd`，那是**宿主的**会话事件流。
插件自己的 `recordNote` / `recordDiagnostic` **不进会话日志** —— 它们只落在这两个地方：

```bash
# ① 状态文件（插件每次 settled / 开团关团 / 队员汇报后刷盘）
$j = Get-Content "$env:USERPROFILE\.dsh\dispatch-agent-team-status.json" -Raw | ConvertFrom-Json
$j.notes          # 正常事实（装配回执、重装回执、配置路径…）
$j.diagnostics    # 故障通道（非空才由页面渲染成红色告警）
```

② 配置页的信息 / 告警两栏（与状态文件同一份数据）。

**这条区别在验收时会误导人。** 实例：第七轮跨 turn 复测，`--tools` 只看到一条
`seq=14 initial 160`（第二个 turn 没有请求头变化），看起来像「重装没发生」。
去状态文件的 `notes` 里一查，原文是：

```
队员 f87e9c33-…：新 turn 开始时团队工具面不在（缺 9 个 / 账本 已空），已重装
```

「缺 9 个 / 账本已空」正是根因诊断——**重装分支确实执行了**。

所以判「某条代码路径有没有跑到」时：

| 想看什么 | 去哪看 |
|---|---|
| 模型实际拿到了哪些工具 | `session-probe.cjs --tools`（请求头） |
| 模型实际调了哪些工具 | `session-probe.cjs --calls` |
| **插件内部某条分支跑没跑** | **状态文件的 `notes` / `diagnostics`** |

> 反过来也成立：`notes` 为空**不等于**没执行过——只记故障的路径失败时才写 diagnostics，
> 成功时可能是静默的。要钉「一定执行过」，代码里得有一条 `recordNote`（本仓库的重装路径有）。

## 五、只读体检（不需要人工会话，随时可跑）

```bash
node tools/selftest.cjs           # 纯逻辑回归（零 dsh 依赖）
node tools/drift-check.cjs        # 官方实现假设校验（升级 DSH 后必跑）
node tools/integration-test.cjs   # 真链路集成
node tools/client-smoke-test.cjs  # 浏览器半渲染冒烟
node tools/repair.cjs             # 安装状态体检
node tools/ops-mount-check.mjs    # dsh-ops 四组件挂载（不用重启）
```

> 除 `client-smoke-test` 外，其余都要先有安装期那个依赖 junction
> （跑过 `repair.cjs --apply`），否则报 `ERR_MODULE_NOT_FOUND` ——
> 那是"还没装好"，不是插件坏了。

## 六、测「关键词判据」时，载荷本身会把测试骗过去（2026-12-04 真机踩到）

这一节讲一类**测试自己骗自己**的坑。它不是插件的缺陷，是验收方法的缺陷；不写下来会反复踩。

现场：要证明「占位判据不会误伤真回显」，必须构造一份 output 里**天然含判据词**的真实回显。
当时用的是：

```powershell
Select-String -Path lib/roster.js -Pattern "占位" | Select-Object -First 3
```

结果 `placeholderMarker` 报命中 —— 看起来像误判。但真相是：**`lib/roster.js` 的判据注释区
里逐字写着「预期回显 / 示例输出 / 没有真跑 / 占位 / TODO」这一整套判据词**。
被测对象和测量工具是同一个文件，载荷天然被污染 —— 这个测试从设计上就不可能通过。

### 规矩

| 要测什么 | 载荷**不能**取自 | 应该取自 |
|---|---|---|
| 占位判据不会误伤真回显 | `lib/roster.js` 的判据注释区、`lib/tools.js` 的 `formatHandoff` 区 | 与被测判据无关的文件（例如 `git log`、`package.json`、`.probe-tmp/` 下自造的临时文件） |
| 任何「关键词命中」类判据 | 定义那套关键词的源码文件本身 | 目标文件之外的语料 |

一句话判据：**载荷里不许出现「判据词表的定义处」。** 想验证「不误伤」，就要让载荷来自
一个**根本不知道这套判据**的地方。

> 更根本的解法不在测试侧，而在接口侧：凡是「工具要猜人类意图」的地方，都给一个**显式声明字段**
> 让当事人自报（例如 `handoff_evidence` 的 `commands[].ran`）。自报是零歧义的，猜永远有代价。
> 启发式留在「没自报」时兜底，并在回执里**承认自己在猜**。

### 提交修复时必须自查的三件事

1. 这个测试的载荷，是不是从**被测源码自己**取的？是 → 换语料，否则结果无意义。
2. 判据有没有一个**显式声明**的入口？有 → 主路径测声明，启发式只测兜底。
3. 变异测试能不能把它咬红？把判据改坏一次（放宽/收紧/删词），闸门必须变红。

---
