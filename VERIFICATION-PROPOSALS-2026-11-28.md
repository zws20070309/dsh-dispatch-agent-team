# 验证体系：Claude Code 团队的启发与本插件改造提案

> 来源：Addy Osmani（Member of Technical Staff），*How the Claude Code team thinks about verification*，claude.dev Blog，**2026-11-16**
> 原文：<https://claude.dev/blog/how-the-claude-code-team-thinks-about-verification/>
> 正文取自官方 markdown 副本：<https://claude.dev/blog/how-the-claude-code-team-thinks-about-verification.md>
> 本文日期：**2026-11-28**　分析对象：`@zws/dsh-dispatch-agent-team`，HEAD `6001deb`，分支 `dev`
>
> **2026-11-28 更新：本文已部分执行。** 落地结果、逐项提交号、变异验证与未做项的理由，
> 见 [VERIFICATION-EXECUTION-2026-11-28.md](./VERIFICATION-EXECUTION-2026-11-28.md)。
> 已落地 8 项（P0-A / P0-B / P1-C / P1-D / P1-F / P2-H / P2-I / P2-J），
> 未做 3 项（P1-E / P1-G / P2-K），selftest 168 → 175。

---

## 零、本文边界（先读这一节）

- **只分析，未执行任何改造。** 本文不含代码改动；未跑任何测试套件；除本文自身外未写任何文件。
- 所有「现状」结论来自**实读源码**，逐条给 `文件:行号`。没有读到的地方写「未找到」，不猜。
- 三类信息严格分开：**【事实】**＝实读原文／实测输出；**【推断】**＝我的判断；**【未实测】**＝本文没有验证的部分。
- **行号口径**：以 `read` 工具的 `totalLines` 为准。`Measure-Object -Line` 跳过空行，用它数行会偏小（本文写作时踩到过一次，故在此声明，避免后续引用错行）。
- **宿主版本**【事实】：`app.asar` = `0.2.2-rc.5`，21722 条目（`node tools/asar-probe.cjs --version` 实输）。
- 本文对 asar 的读取全部走 `--list` / `--grep` 与只读 stdout 解包，**未用 `--extract`**，未在磁盘留下解包产物。

---

## 一、文章的底层逻辑：它不是「三种测试」的清单

把文章读成「E2E + 属性 + 差分」三件套，会漏掉它真正的论证。它的骨架是四条命题，外加一条最容易被跳过的度量方法。

### 1.1 主命题：验证闭环决定的是**并行度上限**，不是质量下限

原文：

> Verification loops are the building block that lets you delegate more work to Claude. Without them, you can really only run one or two Claudes at a time, because you have to check everything yourself. With them, you can run dozens or hundreds in parallel.

这句对本插件是**正面命中**：本插件的全部产品价值就是「一个 Lead 并行派多个队员」。`cordis.patch.yml:37` 把 `maxTasks` 设到 512；`INTERFACES.md:40` 记着 `maxMembers` 8→48。

**【推断】因此：验证能力就是本插件的产能天花板。** 队员数量不是瓶颈，「Lead 能独立核验多少份交付」才是瓶颈。文章末句把这点说穿了：

> your job shifts from reading every diff to defining what done looks like and reviewing the evidence, which is what lets you run many Claudes at once.

现状方向是一致的：`lib/playbook.js:103` 已经写着「**独立复核，不要只转述**：抽关键结论自己回证据；队员给的 `文件:行号` 对不上就退回，**不许当事实**」。缺的不是这条纪律，而是**让复核变便宜的机制**。

### 1.2 第二命题：验证器本身是一个需要被治理的系统

原文末节：

> Treat your verification layer like you would any other system. Keep it out of reach of the changes they judge, grade them against the bugs that mattered to you, and write down lessons when they miss something so that it doesnt happen more than once, and prune those lessons so they stay worth running.

拆成四条治理律，本文后续提案按这四律归类：

| 治理律 | 原文小节 | 一句话 |
|---|---|---|
| **隔离** | Changes cant modify their own checks | 判定者不能被被判定者改写 |
| **校准** | Test your checks on what actually matters | 用真实事故给验证器打分，并分阶段算召回 |
| **学习** | Turn misses into rules | 漏检要变成规则，且规则要能被证伪 |
| **剪枝** | Rules need cleaning up too | 规则只增不减，就会失去价值 |

### 1.3 第三命题：成本结构已经反转

> What was once expensive to verify (tests, benchmarks, specs, real end-to-end runs) is now cheap to request from an agent. ... once generated, these tests and benchmarks run as software so they can be run frequently without using many additional tokens.

**【推断】对本插件的含义：闸门是资产，提示词是负债。** 闸门写一次、跑无数次、**不占前缀 token**；提示词每一次请求都要重付——`INTERFACES.md:230` 原话就是「系统提示词是**每一次请求都要重付的前缀**，所以这些文本要像代码一样管预算」。

所以「把纪律从提示词搬进可执行物」在成本上永远是赢的。这条直接支撑 §3 的 **P1-C（verify 技能）** 与 **P2-J（触发索引）**，也是本文认为最有杠杆的一条。

### 1.4 第四命题：失败模式会**训练出行为**

> If your tests are flaky youll train the agent to run them again rather than fixing the failing code. If your tests are slow, the agent will do fewer tests across batches which can make pinpointing issues difficult.

**【推断】这是把测试当训练信号看，而不是当检查看。** 本插件的闸门是**智能体自己在跑**的（`VERIFY.md:96-103` 那六条命令），所以这条对它是直接的行为塑形。

而当前四个 `check()` 辅助函数**都不记耗时**（`tools/selftest.cjs:38`、`tools/integration-test.cjs:57`、`tools/drift-check.cjs:201`、`tools/client-smoke-test.cjs:31`，四处实现均已实读）。**没有任何数据能回答「哪条闸门慢」**。见 P2-I。

### 1.5 最容易被跳过的一条：分阶段召回率

> They also evaluated the recall rate for raw findings, post-verification, and final review separately. This lets them see if the system is losing bugs it had already found. Any evaluation that treats all these as one end-to-end score wont capture this nuance.

**【推断】本插件的链条恰好是三段**：队员 `report_result` → `verify` / `red-team` 审查 → Lead 逐条裁决 → 最终答复。每一段都能把上一段**已经找到**的问题弄丢。

而本插件**没有任何留证能回答「verify 找到、但最终答复没写进去的问题有几条」**。这是本文认为**最被低估**的一条启发，见 P2-K。

---

## 二、现状对照表（文章 15 条机制 × 本插件）

判定口径：**已具备**＝有可执行机制；**纪律有·强制无**＝只写在提示词/文档里，无代码强制；**部分**＝有但不完整；**缺失**＝未找到。

| # | 文章机制 | 本插件现状 | 证据（实读） | 判定 |
|---|---|---|---|---|
| 1 | 建一个 `verify` 技能当冒烟 harness | 有 `VERIFY.md` 但它是**人工粘贴脚本**；有 `verify` **角色**但无 harness；仓库无 skills 目录。**而技能机制已装且已验证对队员可用** | `VERIFY.md:37`「把下面整段贴给 Lead」；`lib/roster.js:633-645`；`presets/dispatch-mode.patch.yml:141-146`；`INTERFACES.md:60` 勘误 44（已有 drift 12g + integration §2.5 闸门） | **缺失**（机制就绪） |
| 2 | 属性测试（生成上千输入证伪） | 无任何属性测试库；`Math.random` 全仓库仅 1 处且只为 id 唯一 | grep `fast-check|jsverify|testcheck|proptest` 0 命中；`package.json` 无 devDependencies；`tools/selftest.cjs:1441` | **缺失** |
| 3 | 差分测试（旧系统当 oracle） | `drift-check` 比的是**源码文本/形状**，不是同输入比输出；`selftest` 内有三处「旧算法」行为差分 | `tools/drift-check.cjs:1252`、`:2242`、`:2525-2537`；`tools/selftest.cjs:3828`、`:3850` | **部分** |
| 4 | 验证＝真的跑一遍变更 | 角色纪律要求真跑；工具只校验 `evidence` 非空，**不校验跑过** | `lib/roster.js:638`；`lib/tools.js:466-468`；`:459` acceptance 缺省「未提供（按未验证处理）」 | **纪律有·强制无** |
| 5 | 失败三轮后停下来交给人 | 是**两轮后 Lead 自己接管**；`lib/` 内 grep `human|escalate|三轮|交给人` 0 命中 | `lib/playbook.js:98` ②「连续两轮返工仍不过…（同一套验收，答复写明接管）」 | **缺失** |
| 6 | 代码所有者写自己的检查 | 闸门与源码同仓库、同作者 | `tools/selftest.cjs` 与 `lib/` 同在 dev 分支 | **已具备**（双刃，见 #9） |
| 7 | 可靠性清单按 diff 触发（39 条挑 3-10） | 笔记按**日期/主题**组织；**无任何代码读取它** | `MAINTAINER-NOTES.md:9`、`:889`；32 条实质条目中 16 条 diff 可判；lib/tools 对它的引用全是注释互指 | **缺失** |
| 8 | 一个审查者多轮，不叠加更贵的第二审查者 | 「返工回同一个队员」符合；但编制里有 **5 个审查类角色** | `lib/playbook.js:93`；`lib/roster.js` frontier-auditor / plan-critic / verify / red-team / visual-critic | **部分**（见 §4 分歧） |
| 9 | 改动不能修改判它自己的检查 | 只有纪律 + 申报义务；**无路径级强制** | `lib/playbook.js:156`、`:209`「这句是**纪律，不是工具面的硬限制**」；`lib/roster.js:939-960` deny 表不含 write/edit/pwsh；`lib/runtime.js:1656-1658` guard 只看工具名 | **纪律有·强制无** |
| 10 | 便宜检查先跑、提交前跑完 | 有推荐顺序，无强制；无 CI、无 hook、`package.json` 无 scripts | `VERIFY.md:96-103`；glob `.github/workflows` 与 `.husky` 均空 | **部分** |
| 11 | 验证戳（含 `none`）+ observe/enforce 三态 | commit body 有**散文**测试计数，无固定 schema、无 `none`、无法查询 | `git log` 实输「测试：selftest 168/168（+3）…」；grep `enforce|验证戳` 在 lib+tools 0 命中 | **缺失** |
| 12 | 用真实事故校准 + 重要性分级 | **重要性分级已具备**（P0/P1/P2 是全局纪律）；无召回度量 | `lib/playbook.js:109`；`REVIEW-*.md` 的 P0/P1/P2 发现表 | **部分** |
| 13 | 漏检变规则（两 PR 门槛 + 三智能体证伪 + 人审） | **已具备且更强**：事故直接编码成可跑闸门，而不是散文规则 | `tools/selftest.cjs:667-674`「纯文档的边界声明会滞后失效——所以这里借的是「可跑断言」那一半，不抄一份文档」 | **已具备** |
| 14 | flaky 不许 skip/sleep/retry 蒙过 | 无 harness 重试、无 xfail 白名单；但存在**静默绿通道** | `tools/integration-test.cjs:2125` `if (file === null) return true;`；`tools/drift-check.cjs:208-210` 漏 return 记 `ok:true` | **部分** |
| 15 | 规则要定期剪枝 | 勘误**只增不删**；预算只抬不降；备份章节空壳 | 勘误表标题称 44、表内实有 46 行（`INTERFACES.md:12` vs `:58-61`）；`MAINTAINER-NOTES.md:893-903` 四个备份标题正文全空 | **缺失** |

**【推断】总体判断**：本插件在**「学习」律上强于文章**（#13：它把教训做成了可执行闸门，文章做的是散文规则库），在**「隔离」律上最弱**（#9：最硬的一条只写在提示词里），在**「剪枝」律上缺失**（#15）。这个分布决定了 §5 的执行顺序。

---

## 三、提案（P0 / P1 / P2）

每条固定七段：**命题 → 现状缺陷 → 为什么优于现状 → 落点 → 可行性证据 → 成本与边界 → 验收闸门**。
「落点」只指**已存在的挂点**，不新造接口（复用现有 > 创造接口）。

---

### P0-A　冻结验收文件的**路径级硬保护**

**命题**（文章最硬的一条）：

> If a change can modify the check that judges it, the check is broken. ... The Claude Code team ensures the rules that gate changes are on a branch that the change cant modify.

**现状缺陷**【事实】：

1. `lib/playbook.js:156`（队员卡）：「**冻结的验收文件**（测试、验收脚本）只读；必须改时在 `unresolved` 里点名「改了哪个、为什么」，让 Lead 判断。」
2. `lib/playbook.js:209` **自己承认这不是强制**：「这句是**纪律，不是工具面的硬限制**：write / edit / pwsh 这类工具由整套预设共用，不会按角色裁剪，所以它们出现在你的工具表里**不代表你被授权写**。」
3. `lib/roster.js:939-960` 的 `TEAMMATE_TOOL_DENY` 共 10 项，**不含 `write` / `edit` / `pwsh`**。
4. `lib/runtime.js:1656-1658` 的兜底守卫**只按工具名判**：

```js
const guard = (exec) => (exec !== undefined && exec !== null && denySet.has(exec.name)
  ? `本团队不给队员 ${exec.name}（团队策略：目标 / 子代理 / Lead 专属开关只属于 Lead）`
  : undefined);
```

5. 写域是建议不是锁：`lib/tools.js:220`「写域是 advisory 不是锁」、`:2165` schema 描述 `Advisory workspace-relative paths`；`writeScopeAdvice`（`lib/tools.js:225-256`）只回提醒、不拦截。

**这不是假设风险，本仓库已有实证**【事实】：HEAD `6001deb` **同一次提交**既改了 `lib/playbook.js`、`lib/roster.js`、`lib/runtime.js`、`lib/tools.js`，又改了 `tools/selftest.cjs`、`tools/integration-test.cjs`、`tools/drift-check.cjs`、`INTERFACES.md`，并在同提交里把 Lead 预算上限 5310→5510（`tools/selftest.cjs:1576`、`tools/integration-test.cjs:606`）。`git show --name-only` 实输。

**为什么优于现状**：

- 现状把「只读」写在**被约束者自己读的提示词里**。文章的原话是「the check is broken」——不是「the check is weak」。一个能被判定对象改写的判据，在逻辑上已经不成立，与它写得多严厉无关。
- 提示词纪律的失效率**随上下文长度上升**：队员卡是固定前缀，但任务正文、Lead 插话、工具结果都在它之后。本插件第九轮的真机事故（`lib/tools.js:1817` 记「Lead 连续 8 次 wait_agent 只拿到 `{timedOut:true}`」）已经证明：**当纪律与它看到的证据冲突时，模型跟证据走**。所以纪律不能承担安全边界。
- 关键优势：**这条改动不需要新接口**。插件已经在用官方唯一能拦住 own 层工具的口子，只是没把它的判据从「工具名」扩到「工具名 + 路径」。

**落点**：`lib/runtime.js:1654-1667` 那个 `if (typeof scoped.tools.guard === 'function')` 块内的 guard 闭包。

**可行性证据**【事实，实读宿主 `app.asar` 内 `dsh-tools/src/contracts.ts`】：

| 行 | 原文 | 意义 |
|---|---|---|
| `:186` | `readonly arguments: unknown` | guard **拿得到解析后的入参**（含路径） |
| `:182` | `readonly name: string` | 现有判据 |
| `:220` | `export interface ToolExecution extends ToolExecutionInput` | guard 收到的就是带 arguments 的那个对象 |
| `:410` | `export type ToolGuard = (execution: Readonly<ToolExecution>) => string \| ToolGuardDenial \| undefined` | 返回字符串即拒绝 |
| `:405-406` | `Because guards have no allow result, listener ordering cannot turn a denial back into permission.` | **拒绝是终局**，别的监听器翻不回来 |
| `:214-216` | `Parsed arguments cross one lossless-JSON materialization boundary before policy and are deep-frozen` | 入参在策略前已解析且深冻结，读它是安全的 |

最后一条是决定性的：它保证「拒绝不可被翻案」，这正是「隔离」律需要的性质。`lib/runtime.js:1653` 的注释也已写明「台架已验证它真的拦得住」。

**成本与边界**（必须诚实）：

- `write` / `edit` 的路径在**结构化入参**里（`file_path`），可以可靠判定 → **硬拦**。
- `pwsh` 的路径藏在**任意命令字符串**里，无法可靠解析 → **不要假装能拦**。对它的正确做法是「申报 + 事后可查」，而不是写一个会被 `Set-Content`、重定向、变量拼接绕过的正则。写一个假装能拦的正则，比不拦更坏：它制造虚假安全感。
- 因此本提案的范围是：**对结构化路径参数的写类工具做硬拦；对 shell 只做审计**。这个边界要写进 `INTERFACES.md`，否则下一个人会以为 shell 也被锁了。
- 冻结集从哪来：`spawn_teammate` 的 `prompt` 里已经要求写「冻结的验收文件（只读）」（`lib/playbook.js:75`），但那是自由文本。需要一个**结构化入口**——见 P0-B 的同类问题与 §4 的取舍讨论。

**验收闸门**：

- `tools/integration-test.cjs` 新增：队员对冻结文件调 `edit` → 被 guard 拒，且拒绝理由里点名该文件。
- **变异验证**（必须真红）：① 去掉路径判定只留名字判定 → 红；② 把 guard 注册到错误的层 → 红；③ 冻结集为空时仍拦 → 红（证明它不是无条件禁写）。

---

### P0-B　`completed` 必须带**显式验收结论**

**命题**：

> The reason E2E tests are so effective is that they are difficult to fool–either the whole feature works or it doesnt. They also have **definitive done criteria**.

**现状缺陷**【事实，`lib/tools.js:446-469` 实读】：

```js
const acceptanceRaw = raw.acceptance;
let acceptance = '未提供（按未验证处理）';          // :459
...
if (status === 'completed' && evidence.length === 0) {   // :466
  throw new Error('report_result 失败：status=completed 时必须至少给一条 evidence…');
}
```

`completed` 的**唯一**硬校验是 `evidence` 非空。`acceptance` 可以完全不传，缺省值就是「未提供（按未验证处理）」。

于是同一份返回值里会并存两个互相矛盾的字段：
- `status: 'completed'`——而它的 schema 描述是 `completed = done and verified`（`lib/tools.js:2320`）
- `验收：未提供（按未验证处理）`（`formatReport` 渲染，`lib/tools.js:482`）

而 Lead 被告知「**`report_result` 就是验收对象**」（`lib/playbook.js:100`）。它收到的却是一份**自称未验证的「已完成」**。

**为什么优于现状**：

- 这是**语义自相矛盾**，不是宽严问题。`done and verified` 与「按未验证处理」不能同时为真。当前实现让「完成」这个词失去了确定判据，正是文章说 E2E 有价值的那个反面。
- 现状把判断责任全部推给 Lead 的注意力：它必须自己注意到那行「未提供」并推翻 `completed`。而 `lib/tools.js:395-399` 的注释已经记录过同类失败：「验收方连续几轮判『report_result 不闭环、未修』，就是因为这条当时只在 diagnostics 里」——**插件自己已经学到「附注模型会跳过」**。同一条教训在这里还没应用。
- 成本极低：`validateReport` 里加一条判断。

**落点**：`lib/tools.js:466` 那个 `if` 旁边。

**建议规则**（与现有诚实通道兼容，不是收紧成死路）：

1. `status === 'completed'` → `acceptance` 必须显式提供（不接受缺省）。
2. `acceptance` 表达「没跑」时，`completed` 不成立，改报 `blocked` / `needs_decision`。

第 2 条**不是新纪律**，是把已有的两条对齐：`lib/tools.js:2332` 的 schema 描述已经写着 `not run is a valid honest answer — say why`；`lib/playbook.js:155`（队员卡）已经写着「跑不起来就写「原命令+报错+替代命令」」。缺的只是**工具层把这条纪律变成校验**。

**成本与边界**：

- 会让一部分历史调用方式报错。这是**期望行为**，但要先统计影响面：`tools/session-probe.cjs --calls` 能取真实调用明细，先数一遍有多少 `completed` 没带 acceptance，再决定是否需要一轮 observe。
- 不要顺手把 `acceptance` 改成结构化对象（命令/退出码/计数三字段）。那会动 `REPORT_VALUE_SCHEMA` 与 `formatReport` 两处，且 `acceptance` 上限 2000 字符（`lib/tools.js:381`）承载的是人读结论。**先补校验，结构化留到后面**——一次只改一件事。

**验收闸门**：`tools/selftest.cjs` 的 `validateReport` 段新增两条；**变异**：① 去掉新校验 → 红；② 把「没跑」也放行 → 红。

---

### P1-C　把 `VERIFY.md` 变成**模型可调用的 `verify` 技能**

**这是文章的第一建议，也是本文认为杠杆最大的一条。**

**命题**：

> To codify how to start the simulator or run your app, create a skill called verify. ... Claude knows to use the verify skill before committing changes.
> Then invest in making your verify skill fast and reliable. ... Its your smoke test harness, so you want it rock solid.

**现状缺陷**【事实】：

1. `VERIFY.md` 的内容**已经写好了**，而且质量很高：先决条件（`:9-17`：重启 DSH / 刷新浏览器 / 完全访问 / 调度模式）、两档工具面（`:19-33`）、主验收提示词（`:39-63`）、逐条判过标准（`:67-78`）、出错抓什么（`:80-92`）、六条只读体检命令（`:96-103`）。
2. **但它没有入口**：`VERIFY.md:37` 原话「把下面整段贴给 Lead」。这是一份**要求人类手动粘贴**的脚本。模型不会自己去读它——`lib/` 与 `tools/` 里没有任何代码把它注入上下文。
3. 仓库**没有 skills 目录**（glob 全仓库无 `SKILL.md`）。
4. **而技能机制早就装好了**：`presets/dispatch-mode.patch.yml:141-146`

```yaml
# ── skills ──────────────────────────────────────────────────────────────
- id: skill-filesystem
  name: '@deepseek-ai/dsh-skill-filesystem'

- id: tool-skill
  name: '@deepseek-ai/dsh-tool-skill'
```

5. 用户级技能根目录 `~/.dsh/skills` **存在但为空**（`Test-Path` = True，无子项）。

**为什么优于现状**（这条是本提案的核心论证）：

本插件有一条**结构性矛盾**，文章正好给了唯一的解法。

【事实】预算轨迹（`INTERFACES.md:236-240` + `tools/selftest.cjs:1558-1561`、`:1578`）：

| 文本 | 上限轨迹 | 当前 |
|---|---|---|
| `PLAYBOOK` | 3800 → 3900 → 4000 → 4250 → 4450 → **4650** | 4589 |
| Lead 侧合计 | 4900 → 5000 → 5150 → 5310 → **5510** | 5430 |
| `TEAMMATE_CARD` | … → 1420 → **1560** | 1427 |

【事实】插件自己的结论是「抬上限，而不是继续压缩」（`tools/selftest.cjs:1557`），理由是「为守住上限而删信息是本末倒置」（`INTERFACES.md:245`）。**这个结论是对的**，本文不建议推翻它。

**【推断】但文章的「漏检→规则」循环与固定前缀预算在结构上冲突**：规则只会变多（文章自己承认「Test suites, verification steps and .md files only grow if you let them」），而前缀预算是硬的。于是每一次新增验证纪律，都要在「抬上限」与「压缩」之间做一次痛苦取舍——本插件已经做了至少六次。

**技能是懒加载的**：目录里只有 `name` + `description`，正文只在 `skill` 调用时才进上下文。所以把「怎么验」从 `PLAYBOOK` 搬进技能，是**把固定成本变成按需成本**。

这不是省几个 token 的小优化。这是**让「漏检→规则」这条循环第一次变得可持续**：以后新增一条验收判据，不再需要动 Lead 的每一次请求。

**落点（两条路，都可行，建议先走第一条验证价值）**：

**路线 a：零代码。** 把 `SKILL.md` 放进 `<项目根>/.dsh/skills/verify/SKILL.md`。
【事实，实读 asar 内 `dsh-skill-filesystem/src/index.ts`】`:256` 明确扫描该路径：

```ts
{ path: join(projectRoot, '.dsh/skills'), source: 'project-dsh', rank: PROJECT_DSH_RANK, projectRoot },
{ path: join(projectRoot, '.agents/skills'), source: 'project-agents', rank: PROJECT_AGENTS_RANK, projectRoot },
```

`:263-264` 另有用户级根 `join(this.dshHome, 'skills')` 与 `join(this.agentsHome, 'skills')`。
代价：它是**按项目**生效的，不随插件分发。

**路线 b：随插件分发。** 完全照抄官方 `dsh-skill-office` 的形状——它就是「一个插件自带技能」的现成范例。
【事实，实读 asar 内 `dsh-skill-office/lib/index.js` 全文（5950B）】它的结构是：

- 技能正文放在 `assets/<技能名>/SKILL.md`（该包实有 `assets/office/SKILL.md`、`assets/office-docx/SKILL.md` 等 4 份）
- `export const inject = ['skills']`
- `ctx.skills.registerProvider((control) => ({ name, async list(options), async get(candidate, options) }))`
- `SKILL.md` 必须有 YAML frontmatter，且 `description` 非空，否则该技能被剔除（`parseSkill` 抛错）
- 候选项形状：`{ name, description, invocation: { modelInvocable: true, userInvocable: true }, provider, source: 'bundled', rank: BUNDLED_SKILL_RANK, resourceBase: { kind: 'directory', path }, locator }`
- `BUNDLED_SKILL_RANK` 从 `@deepseek-ai/dsh-skill` 导入

本插件已有 `cordis.patch.yml:55-59` 的 host 行，加一个 `inject: ['skills']` 的技能注册行即可。`package.json:17-28` 的 `files` 白名单需要加 `assets`。

**技能正文写什么**：把 `VERIFY.md` 现有六节**原样搬过去**，一个字都不用重写。这份文档已经是文章说的那种 harness——有先决条件、有判过标准、有失败取证路径。它缺的从来不是内容，是入口。

**本仓库已经验证过这条路（关键证据）**【事实，`INTERFACES.md:60` 勘误第 44 条，2026-10-07 查证并补闸门】：

- 结论原文：「**`skill` 对队员是「能用且目录自动注入」，不是「按名字点名才可用」**」
- 工具来源就是那两行 preset（`presets/dispatch-mode.patch.yml:142-146`），且 `skill` **不在** `TEAMMATE_TOOL_DENY` 里
- 目录注入挂在 `agent/pre-step`（`dsh-tool-skill/lib/index.js:203-236`），注入的是一条 **user 消息**（`source.kind = 'skill-catalog'`，内含 `<available_skills>`，描述截 500 字符）
- 第 ③ 点原文：「因为是 user 消息而非系统提示词段，队员共用的提示词前缀**不受影响**（§2 的缓存纪律 / `TEAMMATE_CARD` 逐字节相同仍成立）」
- **已有闸门**：`drift-check` 12g 五条 + `integration-test` §2.5 五条，**含负对照**（显式 `deny: ['skill']` 后工具与目录同时消失）
- 第 ⑤ 点：`SKILL.md` 写 `disable-model-invocation: true` 时不进目录；旧键名（`disableModelInvocation` / `modelInvocable` / `userInvocable`）被官方拒掉，**只能用短横线写法**

**【推断】这把 P1-C 从「照宿主源码推断可行」升级为「本仓库已实测可行、且已有闸门守着」。** 第 ③ 点比本文原先的估计更有利：目录走 user 消息，**不碰逐字节相同的队员前缀**，所以插件最看重的缓存纪律不受损。

**成本与边界**（诚实）：

- **不是零成本**：目录条目（name + description，描述截 500 字符）每个 pre-step 注入一次。它不破坏前缀共用，但这份目录本身仍要付。所以描述要短。
- 技能**不会自动被调用**。文章说「Claude knows to use the verify skill before committing changes」，那是靠目录描述 + 一条纪律。所以 `PLAYBOOK` 仍需**一句**「交付前加载 `verify` 技能」——净效果是「一句换一整节」，而不是「完全不占前缀」。
- 路线 b 需要重启 DSH（改 `lib/*.js` 与 patch），与 `VERIFY.md:11` 的既有约束一致。

**验收闸门**：
- `tools/drift-check.cjs` 新增：`SKILL.md` frontmatter 有非空 `description`；`presets/dispatch-mode.patch.yml` 的 `skill-filesystem` / `tool-skill` 两行仍在（被人删掉技能就静默消失）。
- `tools/integration-test.cjs` 新增：provider 注册后 `list()` 能返回该技能。
- **变异**：① 删掉 frontmatter 的 description → 红；② 删掉 preset 的 skill 行 → 红；③ 技能正文为空 → 红。

---

### P1-D　给**未被覆盖的纯函数**补不变量（属性测试，但不引依赖）

**命题**：

> Property libraries are a great way to keep agents honest by using edge cases that **arent created with the same bias as the agent that created the original code**.

**现状缺陷**【事实】：

1. 全部闸门都是**固定样例 + 确定性枚举**。grep `fast-check|jsverify|testcheck|proptest` **0 命中**；`package.json` 无 `devDependencies`。
2. 唯一的随机数是 `tools/selftest.cjs:1441` 的 `'gate-agent-' + Math.random()`，只为 id 唯一，不是输入生成。
3. **一批承重的纯函数没有任何直接测试**：`clipText` / `sliceCodeUnitsSafely` / `describeValue`（`lib/text-clip.js:35` / `:26` / `:96`）在 `tools/` 里 grep **0 命中**，只经 `graph.js` 的 `LINE_MAX` 间接覆盖（`tools/selftest.cjs:3447`）。`errorText` 是唯一被直测的（`:5362-5394`）。
4. **但插件已经接受过往返不变量这个模式**——只是只用在一处：`tools/client-smoke-test.cjs:1326` 注释原话「所以断言同时盯**结构**（直接子节点）与**往返**（读回来 = 显示 = 存回去）」，实现在 `:1391`、`:1458`。

**为什么优于现状**（用本仓库真实发生过的缺陷论证，不空谈）：

第九轮修「Lead 杀掉长跑队员」时，我自己写出了一个 bug：把**投影后**的成员行传给了需要 `id` 的函数。`modelMember` 投影**不保留 `id`**，于是查表全部落空，提示退化成「还没有活动记录」。

这个 bug 是**集成测试**抓到的——也就是说，它要等到接线跑起来才暴露。而它本质上是一条**往返不变量被破坏**：「投影前有的身份，投影后必须还能定位」。一条生成式不变量能在**写函数的时候**就抓住它，而不是等到集成阶段。

这就是文章那句话的实际含义：**固定样例带着作者的偏置**。我写样例时想的正是我以为的实现，所以我想不到的边界，样例里也不会有。

**落点与具体不变量**（点名到函数，不给空泛建议）：

| 函数 | 不变量 | 为什么这条值得写 |
|---|---|---|
| `sliceCodeUnitsSafely(text, max)`（`lib/text-clip.js:26`） | 结果码元长度 ≤ max，且**不含孤立代理项** | 「不切断代理对」正是这个函数存在的理由，而它当前**零直测** |
| `clipText(text, max)`（`:35`） | 对任意 s 与 n：`clipText(s, n)` 长度有界；`n ≥ len(s)` 时逐字等于 s | 幂等 + 边界，两条都是文章列的典型性质 |
| `describeValue(value, max)`（`:96`） | 永不抛、永不返回空串、长度有界 | 它被用在**报错路径**上（`lib/tools.js:416`），报错路径自己抛错是最坏情形 |
| `deriveRole` / `isValidTeammateName`（`lib/roster.js`） | 两者判定等价 | `tools/selftest.cjs:220` 已有这条断言，但语料只有 5 个名字（`:219`）→ 升级为生成式 |
| `noteMemberActivity` / `memberIdleMs`（`lib/runtime.js`） | 任意时间戳序列后，账本等于序列最大值；无记录时返回 `undefined` 而非 0 | 第九轮新增，当前是固定样例；单调性天生是属性 |
| 成员投影（`modelMember`） | 投影后仍能定位回原成员 | **就是上面那个真实 bug** |

**成本与边界 —— 这里我要 push back 文章**：

文章推荐 `fast-check`。**本插件不要引它。** 理由【事实】：`tools/selftest.cjs:667-683` 有一条闸门钉着「纯逻辑模块只许 import `node:` 与 `./`」，其动机原文是「selftest / drift-check 能在**没有安装期 junction** 的机器上直接 import 这几个模块」。引入测试依赖会破坏「零依赖、直接跑真代码」这个既有性质。

**替代方案**：手写**确定性生成器**（ seeded 线性同余 + 边界值表：空串、单代理项、满长度、超长、全角、emoji、`\u0000`）。它给的是文章要的「非作者偏置的输入」，而不引入依赖。**确定性**还额外带来一个好处：失败可复现，不会变成文章警告的 flaky。

**验收闸门**：`tools/selftest.cjs` 新增一段；**变异**：① 把 `sliceCodeUnitsSafely` 换成朴素 `slice` → 红（证明它真的在盯代理对）；② 把生成器退化成单一固定样例 → 该段仍绿则说明断言太弱，需加强。

---

### P1-E　差分：**测试依赖与运行依赖不是同一份**（已实测版本号）

**命题**：

> you run both the old system and the new system with the same inputs and see if you get different results. ... normalize irrelevant factors like whitespace and **keep a list of approved changes**.

**现状缺陷**【事实，本文实测】：

| 侧 | 解析路径 | `dsh-tools` 版本 |
|---|---|---|
| 集成测试 import 到的 | `node_modules` → junction → `C:\Users\ZWS\.dsh\profiles\node_modules` | **0.2.0-rc.2** |
| 桌面端实际运行的 | `app.asar` 内 `dsh/node_modules/@deepseek-ai/dsh-tools` | **0.2.2-rc.5** |

（asar 侧 `dsh-scope` / `dsh-agent-loop` / `dsh-skill` 同为 `0.2.2-rc.5`。）

**插件已经诚实标注了这条裂缝**：`tools/integration-test.cjs:26` 的小节标题就是「**版本与保真度说明（重要，别当成「跑的就是桌面端那一份」）**」。

但要注意【事实】：该注释里的版本号（`:28` 写 0.1.5-rc.2 / 0.1.7-rc.2）是**历史值**，宿主现已到 0.2.2-rc.5。**结构性事实成立，注释里的具体数字已过时。**

现有的缓解手段是**人工一次性核对**：`:29` 原话「本测试依赖的四条实现路径两份**逐字一致**（已逐行核对，行号见下）」，随后列出 `tools.view()` / `tools.restrict()` / `systemPrompt.assemble()` / `renderPrompt()` 四条。

**为什么优于现状**：

- 「已逐行核对」是**过去某一刻**的事实。宿主升级后它不会自动失效——它会**静默过期**。而 `VERIFY.md:98` 已经把 `drift-check` 定为「升级 DSH 后必跑」，说明插件自己知道升级是常态。
- 文章的做法把这件事变成**可重复执行的差分**：同输入、比输出、差异必须落在「已批准清单」里。这正好把「人工核对一次」升级成「每次升级自动重核」。
- **本插件已经有「已批准差异清单」的雏形**：勘误表。所以这不是引入新概念，是给既有概念接上执行体。

**落点**：`tools/drift-check.cjs` 已经同时具备两侧读取能力——
- asar 读取器：`:121-125`（`fs.readSync(fd, head, 0, 16, 0)` + `head.readUInt32LE(12)` 解 JSON 头）
- junction 解析器：`:268-269`（`createRequire(path.join(PLUGIN_DIR, 'lib', 'tools.js')).resolve(specifier)`）

新增一段：对**少数承重函数**，从两份产物各取源码，**归一化后**（去空白、去注释）比对；不一致必须命中一份显式的「已批准差异清单」，否则 FAIL。

**成本与边界**（诚实）：

- **不要做全量文本差分**。噪声会淹没信号，且违反文章「便宜检查先跑」。范围限定到那四条已被点名的承重路径。
- 文本差分**不等于行为差分**。它证明「实现没变」，不证明「行为相同」。真正的行为差分需要把两份产物都加载起来跑同一组输入——那需要两个 module 实例共存，成本高。**本文建议先做文本差分，并明确写清它证明的是什么、不证明什么。** 把它说成行为差分是过度宣称。
- 顺手修 `:28` 的过时版本号（改成「以本脚本实测输出为准」而不是写死数字），否则下一个人会照着旧数字判断。

**验收闸门**：`drift-check` 新增该段；**变异**：① 往「已批准清单」里删掉一条真实差异 → 红；② 把归一化关掉 → 因空白差异而红（证明归一化真的在起作用）。

---

### P1-F　失败升级：**补「交给人」这一段，而不是替换 Lead 接管**

**命题**：

> Claude runs the checks and tries to fix anything that fails. **If a check is still failing after three rounds, Claude stops and brings in a human.**

**现状缺陷**【事实】：`lib/playbook.js:98` 原文——

> **你的 token 比队员贵**：批量实现、跑测试、反复修复都交出去；你只做设计、简报、审查、验收与**一两处**小修。三种情况自己动手：①改动比写简报还便宜；②连续两轮返工仍不过或 blocked/失联（同一套验收，答复写明接管）；③用户要求。

`lib/` 内 grep `human|escalate|三轮|3 轮|交给人` **0 命中**。无轮次计数器、无自动升级实现。

**为什么优于现状 —— 但要先承认现状是对的**：

【推断】插件的「两轮不过 → Lead 自己接管」是**有意的成本设计**，针对的是「队员能力不足」。这个判断合理，本文不建议推翻。

文章针对的是**另一种情形**：「检查本身出错」。这时继续修代码是徒劳。

真正的缺口在于：**Lead 接管之后如果还不过，没有出口。** 此时 Lead 同时是三个角色——验收标准的作者（`lib/playbook.js:75` 要求简报写验收标准）、裁决者（`:101` 逐条裁决）、修复者（`:98` ②）。**三个角色合一，验收就失去了独立性**，而这正是文章「Code owners write their own checks」与「one reviewer, multiple rounds」两条共同指向的性质。

**建议规则（分流，不是替换）**：

- 两轮不过 → Lead 接管（**保留现状**）
- **Lead 接管后仍不过 → 必须 `ask_user_question` 交人**，不许继续自证

**落点**：`lib/playbook.js:98` 那一条末尾追加一句。

**成本与边界**：
- 约 40 字符。按插件既有预算纪律处理：**先查重再压，仍超才抬上限并写明来源**（`INTERFACES.md:245`、`tools/selftest.cjs:1572`「先删再加，别往上堆」）。当前 `PLAYBOOK` 4589 / 上限 4650，余量 61 字符——这一句放得下，**不需要抬上限**。
- 不要实现自动轮次计数器。轮次是 Lead 的语义判断，做成计数器会引入新的状态与新的失效面，收益不明。

**验收闸门**：`tools/selftest.cjs` 关键词闸门（该句必须在 `PLAYBOOK`、且不许在 `TEAM_POLICY` 重复——插件已有「同一关键词只许出现在一处」的闸门）；预算闸门。

---

### P1-G　验证戳：把已有的**散文习惯**变成**可查询事实**

**命题**：

> In our own repos, we stamp each commit with how it was verified. **The stamp even includes none so we can query for commits that werent verified.**
> Weve also created a commit gate ... with **off, observe, and enforce** modes.

**现状缺陷**【事实】：

插件**已经有这个习惯**——`git log` 实输，commit body 里写着：

```
测试：selftest 168/168（+3）、integration 242/242（+3）、drift 106/106、smoke 79/79。
```

缺的是三件事：
1. **无固定 schema**：措辞每次不同（有的写「闸门：selftest 164（+1）、drift 106…」），无法机器解析。
2. **无 `none`**：没跑验证的提交与跑了的提交在文本上无法区分。
3. **无法查询**：grep `enforce|验证戳` 在 `lib/` + `tools/` **0 命中**。

**为什么优于现状**：

这条的性价比高得不成比例：**习惯已经在了，只差一个固定格式**。一行 trailer 就把「我记得跑过」变成「可以查询哪些提交没验过」。

文章特别强调 `none` 的价值——它让「未验证」成为**一等事实**而不是缺失。本插件当前正是「缺失」：没写测试计数的提交，读者分不清是没跑还是忘了写。

**落点**：
- `VERIFY.md` 增一节「提交戳格式」，规定一行 trailer，例如 `Verified: selftest=168/168 integration=242/242 drift=106/106 smoke=79/79` 或 `Verified: none (原因)`。
- 一个**只读**查询脚本（可并入现有 `tools/history-audit.cjs`，159 行，已是只读审计工具），列出 `Verified: none` 与无戳的提交。

**成本与边界 —— 这里必须 push back 文章的 enforce**：

【事实】本插件**没有 CI、没有 hook**：glob `.github/workflows` 与 `.husky` 均为空；`package.json` 无 `scripts`。闸门全靠手动跑（`VERIFY.md:96-103`）。

所以 **enforce 模式当前无处可挂**。文章自己也主张「Start a new gate in observe mode」，并给了防卡死阀：「If commits have been blocked twice in the session, the next one will be allowed through so Claude doesnt get stuck」。

**建议顺序**：先做 **stamp + 只读查询（＝observe）**。enforce 需要先建 hook 基础设施，属于后续独立工作，**不要和本条捆在一起**。

**验收闸门**：查询脚本自身的断言（能识别三种状态：有戳全过 / 有戳 none / 无戳）；**变异**：喂一条无戳提交 → 必须被列出。

---

### P2-H　闸门自身的诚实性：三条**静默绿**通道

**命题**：

> what the Claude Code team does to **keep its verifiers honest**

**现状缺陷**【事实，逐条实读】：

**① 漏写 return 记 PASS** —— `tools/drift-check.cjs:208-210`：

```js
if (outcome === void 0) {
  results.push({ name, ok: true, detail: '', missingReturn: true });
  return;
}
```

一条检查**忘了写返回值**，结果是 `ok: true`。它只打一个 `missingReturn` 标记，`:2880` 仅告警。

**② 无 profile 直接绿** —— `tools/integration-test.cjs:2125`：

```js
if (file === null) return true; // 没有 profile：本机不是交付环境，跳过不算失败
```

**③ 未装 dsh-ops 直接绿** —— `tools/integration-test.cjs:2133`：`if (!opsInstalled) return true;`

**为什么优于现状**：

- **① 是真缺陷，②③ 不是。** 必须分开处理，否则是表面修复。
- ① 的危害：它让「新增一条闸门」这个动作**可以静默失效**。而插件的核心方法论正是「教训→闸门」（`tools/selftest.cjs:667-674`）。一条忘写 return 的闸门等于没写，却报绿——**这直接击穿了插件最强的那条治理律**。它也与插件自己的变异测试纪律矛盾（`tools/selftest.cjs:43` 记「靠变异测试…才抓出来」）。
- ②③ 是**有明确理由的「不适用」**：`:2126-2130` 写了完整理由（用户 2026-11-15 卸载了 dsh-ops，profile 里没有那四行是正确状态）。**这条不该改。**
- 所以正确修法不是「禁止跳过」，而是**把「不适用」与「忘了写」分开**：前者走显式声明，后者算失败。

**落点**：`tools/drift-check.cjs` **已经有现成机制**——`:194-197` 的 `SKIP_PREFIX` / `skipCheck(reason)` / `isSkip()`。

```js
const SKIP_PREFIX = '\u0000dsh-skip\u0000';
function skipCheck(reason) { return SKIP_PREFIX + String(reason ?? '未说明'); }
```

显式跳过已经有一等表达。把 `outcome === void 0` 从 `ok:true` 改成失败（或独立计数并影响退出码），「不适用」继续走 `skipCheck`。**零新接口。**

**成本与边界**：
- 切换后**存量闸门会立刻红一批**（数量本文未实测）。这是好事，但按文章的 observe 纪律：**先统计有多少条 `missingReturn`，再切判定**。不要一次切完然后被一片红淹没。

**验收闸门**：**变异**：① 故意写一条忘 return 的检查 → 必须红；② 把它改成 `skipCheck('理由')` → 必须不计失败。两条都做，才证明区分是对的。

---

### P2-I　让闸门**耗时可见**（最便宜的一条，建议先做）

**命题**：

> If your tests are slow, the agent will do fewer tests across batches which can make pinpointing issues difficult.

**现状缺陷**【事实】：四个 `check()` 实现均已实读，**都不记耗时**：

| 文件 | 行 | 记录了什么 |
|---|---|---|
| `tools/selftest.cjs` | `:38` | name / 失败 message |
| `tools/integration-test.cjs` | `:57` | name / detail |
| `tools/drift-check.cjs` | `:201` | name / ok / skipped / detail / missingReturn |
| `tools/client-smoke-test.cjs` | `:31` | 同 integration |

**为什么优于现状**：

文章这条对本插件是**直接的行为塑形**：跑闸门的是智能体自己。慢闸门 → 少跑批次 → 定位变难。而当前**没有任何数据**能回答「哪条闸门慢」，所以这个反馈回路是断的。

补上耗时是**纯增量、零风险**：不改任何判定，只多记一个数。

**落点**：四个 `check()` 各加一次 `performance.now()` 差值；汇总打印最慢 N 条。

**成本与边界**：每套 3-5 行。`performance` 是 Node 全局，不引依赖，不违反 import 边界闸门。

**验收闸门**：**变异**：塞一条故意慢的检查 → 它必须出现在最慢榜首位。

---

### P2-J　给**已有闸门**加触发条件 + 剪枝（不是把笔记变成规则库）

**命题**：

> We maintain a reliability checklist with 39 items, each with **a trigger that can be read from a diff**, a check, and the incidents or PRs behind it. ... Claude reads the diff and checks only the items whose trigger matches–usually 3 to 10–so nobody has to memorize past outages.
> Rules need cleaning up too. Test suites, verification steps and .md files only grow if you let them, so we tidy them up on a routine.

**现状**【事实】：

1. `MAINTAINER-NOTES.md`（903 行）按**主题章 + 事故日期**组织：`:9`「## 甲、设计取舍与实现细节」、`:889`「## 乙、其余章节的完整备份」。32 条实质条目中 **16 条** diff 可判。
2. **无任何代码读取它**。`lib/` 24 处、`tools/` 38 处引用**全是注释互指**。真正读文件的只有 `tools/selftest.cjs:606,700,754,1394`（读 INTERFACES）与 `:1406`（读 README）。
3. 勘误表**计数已漂**：标题称 44（`INTERFACES.md:12`「## 0.1 勘误表（2026-09-28 起；44 条，全部有 `file:line` 依据）」），表内实有 **46 行**——`INTERFACES.md:58-61` 在 #42 之后倒序接 #46、#45、#44、#43。
4. `MAINTAINER-NOTES.md:893-903` 四个「备份」标题**正文全空**，而 `:891` 声称保留原文。
5. **悬空章节指针**：`lib/roster.js:833`、`lib/tools.js:2295` 指向「MN §2.4」，而 MN 无 §2；`INTERFACES.md:34/38/57` 指向 README §8.3/§8.4/§6.1，README 无这些节。`INTERFACES.md:1355-1356` 明言**章节指针不在行号闸门覆盖内**。
6. 预算表**两份并存且不一致**：`MAINTAINER-NOTES.md:217-221`（旧值 ≤3800/3783）vs `INTERFACES.md:236-240`（现值 ≤4650/4589），而 MN `:283` 自称「现在这份表是唯一真值」。

**为什么优于现状 —— 但先为插件辩护**：

【事实】`tools/selftest.cjs:673-674` 原话：

> 注意：参照项目的教训（ARCHITECTURE.md:110-112）：纯文档的边界声明会滞后失效——所以这里借的是「可跑断言」那一半，**不抄一份文档**。

**【推断】插件这个选择比文章的 REVIEW.md 更强。** 文章把教训写成**散文规则**，靠模型读 diff 去挑；插件把教训写成**可执行断言**，靠代码判定。可执行 > 可读。所以本文**不建议**把笔记改造成规则库——那是降级。

真正的缺口是另外两个：

**缺口一：闸门没有触发条件，所以只能全量跑。** 文章的「39 条挑 3-10」省的是**注意力**；对本插件，省的是**时间**——而时间直接决定智能体跑几批（P2-I 那条因果）。
建议：给闸门加一个「适用文件集」字段，`selftest` 支持 `--changed <files>` 只跑适用子集。这与 P2-I 的耗时数据配合，才构成完整的「便宜检查先跑」。

**缺口二：剪枝没有执行体。** 勘误只增不删、计数漂移、空壳备份、悬空指针——这些是**真实缺陷**，不是风格问题。`INTERFACES.md:1355-1356` 已经承认章节指针无闸门覆盖，而它**已经悬空了**。
建议：把行号指针闸门（`tools/selftest.cjs:3018-3051`，±8 行窗口）**扩展到章节指针**。这是复用现成闸门，不是新造。

**成本与边界 —— 这里必须尊重一个既有决定**：

【事实】`.gitignore:35-38` 排除 `REVIEW-*.md` 与 `MAINTAINER-NOTES.md`，注释写明理由：「含本机真实路径/用户名，不进仓库；只在你本机查阅」。`package.json:17-28` 的 `files` 也不含它。

**这是有意的隐私决定，本文不建议推翻。** 但它带来一个真实风险：承重教训只存本机、不入库、不进包、不同步。
正确提案是**拆分**而不是入库：把不含本机路径的「触发条件 + 判据 + 出处」抽成一份**入库**的清单，本机路径与事故细节留在 MN。这样既保住隐私决定，又让教训随仓库分发。

**验收闸门**：章节指针闸门扩展后，**变异**：把 `lib/roster.js:833` 的「MN §2.4」改成一个不存在的节 → 必须红（当前它是绿的，这就是缺陷本身）。

---

### P2-K　分阶段留证：找出**系统自己弄丢的 bug**（方向性提案）

**命题**（本文认为最被低估的一条）：

> They also evaluated the recall rate for **raw findings, post-verification, and final review separately**. This lets them see if the system is losing bugs it had already found.

**现状缺陷**【事实】：

本插件的链条是三段，每段都有留证，但**没有跨段对账**：

| 段 | 留证 | 位置 |
|---|---|---|
| 队员原始发现 | `report_result` 的 `evidence` / `unresolved` | `lib/runtime.js:4299` `recordReport`、`:4343` `recentReports` |
| 审查段 | `verify` / `red-team` 的报告 | 同上（同一套接口） |
| Lead 裁决 | 最终答复文本 | **无结构化留证** |

已有的对账只覆盖**任务板**：`lib/graph.js:817` `reconcileTasks`（报告↔任务板两账）。**没有任何机制对账「审查发现的问题」与「最终答复写进去的问题」。**

**为什么值得做**：

【推断】这是唯一能回答「我们的审查是不是白做了」的度量。插件派 `verify` 与 `red-team` 是有成本的（`lib/roster.js:644`「最终答案之前必叫」、`:658` 涉及安全面必叫）。如果它们发现的问题在 Lead 汇总时被丢掉，那份成本就是纯浪费——**而当前无法察觉**。

文章那句「Any evaluation that treats all these as one end-to-end score wont capture this nuance」正是在说：端到端「看起来没问题」掩盖了中间段的丢失。

**落点与边界（诚实：这条本文给不出精确落点）**：

- 前两段的留证已存在，可直接读。
- **第三段（最终答复）是自由文本**，无法可靠结构化比对。要做对账，需要先让 Lead 的裁决**留下结构化痕迹**（例如每条硬性要求的裁决结论已经按 `lib/playbook.js:101` 要求「单独给结论与证据」，但那是散文）。
- 所以这条**必须先设计，不能直接施工**。本文把它列为方向性提案，**不给假精确的行号落点**。
- 一个低成本的第一步：只统计「`verify`/`red-team` 报告里 `unresolved` 非空、而任务板对应条目却被 `complete`」的条数。这个对账**两端都是结构化的**，可以立刻做，且它捕捉的正是最严重的一类丢失。

---

## 四、与文章的分歧（独立判断，不照抄）

### 4.1 不要照搬「只投 E2E」——本插件的 E2E 天然贵

文章说：

> If you have to focus on one test type, pick end-to-end. ... Running the app end to end matters more than tests.

**【事实】对本插件，「app」就是 DSH 桌面端本身，而它每次改 `lib/*.js` 都要重启**：`VERIFY.md:11` 原话「宿主半（`lib/*.js`）只在启动时加载。改了不重启 = 测的是旧代码，这条踩过多次」。

**【推断】所以本插件的四套件分层是对这个约束的正确适配**，不是偷懒：`selftest`（纯逻辑、零依赖）→ `integration`（真链路组合）→ `drift-check`（官方假设）→ `client-smoke`（渲染）。**照抄文章去削 `selftest` 会是退步。** 文章的建议适用于「E2E 便宜」的应用；本插件的 E2E 成本被宿主加载模型钉住了。

正确的读法是：文章要的是**「有一份能真跑的端到端验收」**，而本插件的 `VERIFY.md` 就是它——缺的是入口（P1-C），不是缺层次。

### 4.2 flaky 处置：不要删闸门，要降级为显式跳过

文章说：

> Claude cant skip them, add sleeps or retry until they pass. If it cant find the root cause, **it deletes the test and writes down why**.

**【推断】这条对本插件要加限定。** 本插件有一类闸门钉的是**宿主 API 的形状**（`drift-check` 全部、`selftest` 的 import 边界等）。删掉它等于**失去漂移探测能力**——而宿主升级是常态（本会话期间就从 rc.3 升到 rc.5）。

所以正确做法是：**降级为 `skipCheck('原因')` 并保留条目**，而不是删除。`tools/drift-check.cjs:194-197` 已经有这个机制。这样既不蒙混（跳过是显式、可见、可统计的），也不丢失未来的探测点。

### 4.3 不要再加审查角色——文章的证据反对叠加

文章说：

> We dont try to improve reviews by stacking on more reviewers. **Adding a second, more expensive, reviewer on top of the primary one is often a worse approach than tuning the primary.**

**【事实】本插件编制里已有 5 个审查类角色**：`frontier-auditor`、`plan-critic`、`verify`、`red-team`、`visual-critic`（`lib/roster.js`）。

**【推断】所以本文的全部提案都指向「调优 `verify` 这一个」，没有一条建议新增角色。** 如果有人从这篇文章读出「再加一个验证智能体」，那是读反了。文章的经验是：**把主审调准，比叠一个更贵的更划算。**

### 4.4 不要引入测试依赖

见 P1-D。文章推荐 `fast-check`；本插件的「零依赖、可在无 junction 机器上直接跑」是**已有闸门钉着的性质**（`tools/selftest.cjs:667-683`）。用确定性生成器取得同样的「非作者偏置输入」，且不破坏该性质。

### 4.5 不要一上来做 enforce 提交门

见 P1-G。无 CI、无 hook。文章自己主张 observe 起步，并给了「被挡两次就放行」的防卡死阀。**先 stamp + 只读查询。**

### 4.6 不要为守预算删事实

这条是**插件已有的铁律**，本文完全支持，并在此重申以免执行时被误用：`INTERFACES.md:245`「压缩要合并同义表述，不许删事实——为守住上限而删信息是本末倒置」。P1-C 的价值恰恰是**让这条铁律不再需要频繁动用**。

---

## 五、建议执行顺序

排序依据：**先做零风险纯增量的，再做需要新判据的，最后做需要设计的。** 每条都必须按插件既有纪律做**变异验证**（改坏 → 必须真红）。

### 第一批：零风险、纯增量（建议先做这三条）

| 提案 | 内容 | 为什么排最前 |
|---|---|---|
| **P2-I** | 四个 `check()` 记耗时 | 不改判定，只多记一个数；且它产出的数据是后续排序的依据 |
| **P0-B** | `completed` 必须带显式验收 | 3 行；修的是语义自相矛盾；与既有诚实通道兼容 |
| **P2-H** | 漏 return 不再记 PASS（先 observe 统计） | 修的是「闸门可以静默失效」，它击穿插件最强的治理律 |

### 第二批：补强制与入口

| 提案 | 内容 | 前置 |
|---|---|---|
| **P0-A** | 冻结文件路径级 guard | 需要先定「冻结集从哪来」的结构化入口 |
| **P1-C** | `verify` 技能（先走路线 a 验证价值，再做路线 b 分发） | 无 |
| **P1-F** | Lead 接管后仍不过 → 交人 | 余量 61 字符，不需抬上限 |
| **P1-G** | 验证戳 + 只读查询（observe） | 无 |

### 第三批：需要设计或范围较大

| 提案 | 内容 | 注意 |
|---|---|---|
| **P1-D** | 确定性生成器 + 六条不变量 | 不引依赖 |
| **P1-E** | 承重函数文本差分 + 已批准差异清单 | 明确它证明「实现没变」，不证明「行为相同」 |
| **P2-J** | 闸门触发条件 + 章节指针闸门 + 教训拆分入库 | 尊重 `.gitignore` 的隐私决定 |
| **P2-K** | 分阶段留证 | **先设计**；可先做「审查 unresolved 非空 vs 任务板 complete」这一条结构化对账 |

### 每条的共同验收要求

1. 新增闸门必须**先证明它会红**（变异验证），再证明它变绿。
2. 动提示词的，按「先查重 → 压缩 → 仍超才抬上限并写明来源」处理，三处预算表（`selftest` / `integration` / `INTERFACES`）同步。
3. 动 `lib/*.js` 的，**重启 DSH** 后按 `VERIFY.md` 走真机验收；只跑 `--help` / `--version` 不算验证。
4. 行号指针改动后跑 `selftest` 的行号闸门（`tools/selftest.cjs:3018-3051`）。

---

## 六、附录

### 6.1 本文**未实测**的部分（不宣称已验证）

- **未跑任何测试套件**（用户要求只分析不执行）。所以本文**不给套件耗时数字**，也不宣称任何闸门当前是红是绿。
- 闸门数量存在两种口径，本文不混用：**静态调用点**（grep `^\s*(await\s+)?check\(`）＝ selftest 166 / integration 244 / drift 106 / smoke 79；**运行计数**（commit body 记录）＝ 168 / 242 / 106 / 79。差异来自 check 内循环（`tools/selftest.cjs:2273-2277`、`tools/client-smoke-test.cjs:1438-1441`）与条件 check（`tools/selftest.cjs:5862`、`:5883`）。
- `missingReturn` 存量条数**未统计**（P2-H 的 observe 第一步就是数它）。
- 「`completed` 不带 acceptance」的历史调用占比**未统计**（P0-B 的影响面评估）。
- P1-E 的**行为差分未做**，本文只建议文本差分，并已说明它证明的边界。
- P2-K 的第三段对账**无精确落点**，本文标为方向性提案。
- `~/.dsh/skills` 为空是实测；**该目录是否被当前 preset 实际扫描到，未在真机验证**（P1-C 路线 a 的第一步就是验证它）。

### 6.2 关键证据索引（全部实读）

**本插件**

| 主题 | 位置 |
|---|---|
| 冻结文件只是纪律 | `lib/playbook.js:156`、`:209` |
| 两轮后 Lead 自己接管 | `lib/playbook.js:98` |
| 基线优先、不新增失败 | `lib/playbook.js:99` |
| report_result 即验收对象 | `lib/playbook.js:100` |
| 逐条裁决、先过 verify | `lib/playbook.js:101` |
| 独立复核不许转述 | `lib/playbook.js:103` |
| 验收命令原样跑一次 | `lib/playbook.js:155` |
| acceptance 缺省与 completed 校验 | `lib/tools.js:459`、`:466-468` |
| completed = done and verified | `lib/tools.js:2320` |
| not run 是诚实回答 | `lib/tools.js:2332` |
| 写域是 advisory | `lib/tools.js:220`、`:2165`、`:225-256` |
| deny 表 10 项 | `lib/roster.js:939-960` |
| verify 角色 | `lib/roster.js:633-645` |
| guard 只按名字判 | `lib/runtime.js:1654-1667` |
| 报告留证 | `lib/runtime.js:4299`、`:4343` |
| 任务板对账 | `lib/graph.js:817` |
| 纯函数导出 | `lib/text-clip.js:26`、`:35`、`:57`、`:96` |
| 预算表与铁律 | `INTERFACES.md:230`、`:236-240`、`:245` |
| 章节指针无闸门 | `INTERFACES.md:1355-1356` |
| 教训→可跑断言的选择 | `tools/selftest.cjs:667-674` |
| 预算上限常量 | `tools/selftest.cjs:1558-1561`、`:1578`、`:1599` |
| 行号指针闸门 | `tools/selftest.cjs:3018-3051` |
| 漏 return 记 PASS | `tools/drift-check.cjs:208-210` |
| 显式跳过机制 | `tools/drift-check.cjs:194-197` |
| 静默绿（无 profile / 未装 ops） | `tools/integration-test.cjs:2125`、`:2133` |
| 版本保真度自述 | `tools/integration-test.cjs:26-34` |
| 往返断言唯一一处 | `tools/client-smoke-test.cjs:1326`、`:1391`、`:1458` |
| 人工验收脚本 | `VERIFY.md:37`、`:9-17`、`:96-103` |
| 技能机制已装 | `presets/dispatch-mode.patch.yml:141-146` |
| 技能对队员可用（已验证 + 已有闸门） | `INTERFACES.md:60` 勘误 44 |
| 勘误表计数漂移 | `INTERFACES.md:12`（称 44）vs `:58-61`（实有 46 行） |
| 笔记不入库 | `.gitignore:35-38`；`package.json:17-28` |

**宿主 `app.asar`（0.2.2-rc.5）**

| 主题 | 位置 |
|---|---|
| guard 拿得到入参 | `dsh-tools/src/contracts.ts:186`、`:220` |
| guard 签名 | `dsh-tools/src/contracts.ts:410` |
| 拒绝不可翻案 | `dsh-tools/src/contracts.ts:405-406` |
| 入参深冻结 | `dsh-tools/src/contracts.ts:214-216` |
| guard 注册与检查 | `dsh-tools/src/index.ts:384`、`:393-396` |
| 技能 provider 注册范例 | `dsh-skill-office/lib/index.js`（全文实读） |
| 技能正文布局 | `dsh-skill-office/assets/office/SKILL.md` 等 4 份 |
| 技能根目录 | `dsh-skill-filesystem/src/index.ts:256`、`:263-264` |

### 6.3 一句话总结

**【推断】本插件不缺验证纪律，缺的是三样东西：让纪律变成强制的**（P0-A / P0-B）、**让验证知识不占前缀预算的**（P1-C）、**让验证器自己可被度量的**（P2-H / P2-I / P2-K）。文章的价值不在那三种测试，而在它把「验证层」当成一个需要隔离、校准、学习、剪枝的**系统**来治理——而本插件恰好在「学习」上已经领先，在「隔离」上最弱。
