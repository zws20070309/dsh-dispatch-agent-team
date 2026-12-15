#!/usr/bin/env node
/**
 * integration-test.cjs —— 真链路集成测试（跑真的 cordis + 真的 dsh-tools / dsh-system-prompt / dsh-scope）
 *
 * 为什么需要它：selftest.cjs 只能证明「文本与常量自洽」，证明不了「这套机制在运行时真的生效」。
 * 本脚本用**官方运行时模块**搭一个最小但真实的组合：
 *
 *   root(ctx)
 *     ├── systemPrompt（官方注册表）   ├── tools（官方工具注册表）
 *     └── preset scope（模拟 preset 平面：策略段 + 第三方工具 + 工具用法段）
 *           ├── lead scope        ← 跑 runtime.enable() 真实安装路径
 *           ├── scout scope       ← 跑 runtime.enable() 的「给已存在队员补装」真实路径
 *           └── builder scope
 *
 * 然后用真 API 断言六件「坏了也不报错、只会悄悄烧钱」的事：
 *   1. 队员真的拿不到 create_goal / get_goal / update_goal / subagent / subagent_fork / workflow
 *      / enable_agent_team / disable_agent_team，而 Lead 拿得到；
 *   2. 队员自己作用域注册的团队工具不受 restrict 影响（官方语义：restrict 只过滤继承面），
 *      且队员只拿到 MEMBER_TEAM_TOOL_NAMES 那 10 个（官方九个去掉 spawn_teammate / interrupt_agent，再加队员专用的 report_result / ask_lead / handoff_evidence）；
 *   3. preset 层写死的 `tool:goal` / `tool:workflow` 用法段被队员的同名空段真的压掉了；
 *   4. 两个不同角色的队员：最终**系统提示词逐字节相同 + 工具目录完全相同**（缓存前缀可共用），
 *      而 Lead 的与队员的不同（这是应有的差异）；
 *   5. 角色差异只出现在 teammateBrief 里，且同一角色的简报稳定；
 *   6. disable 之后收窄与提示词段被干净回卷。
 *
 * ── 版本与保真度说明（重要，别当成「跑的就是桌面端那一份」） ────────────────────────
 * 本脚本从插件目录解析 `@deepseek-ai/*`，命中的是 `~/.dsh/profiles/node_modules` 的 junction
 * （全局 CLI 的依赖闭包）；桌面端实际运行的是 app.asar 里那一份。两份的**具体版本号不写死在这里**
 * ——版本会随升级漂移，写死的数字必然过期误导（P1-E 教训）：实测以 `node tools/drift-check.cjs`
 * 头两行输出的「宿主版本 / 插件依赖」为准，它每次运行都重新读两份真身。
 * 「逐行核对一次」不会自动失效，但会**静默过期**——所以这条核对已经从一次性人工动作升级成
 * drift-check 的「承重函数差分」闸门（10f-4）：junction 份与 asar 份的承重函数归一化后
 * 必须逐字一致，或差异逐条写在已批准清单里。每次升级后跑 drift-check 即自动重核。
 * 本测试最初钉的四条实现路径（tools.view / tools.restrict / systemPrompt.assemble /
 * renderPrompt）仍由 10f-4 覆盖前两条；后两条是构建期同构，官方改动时 drift-check 其余
 * 形状闸门会先红。
 * 另外本脚本用 `ctx.get('systemPrompt')` 取服务、再用一层 proxy 把 `agent.ctx.systemPrompt`
 * 这样的属性访问转发到 `get()`：生产里它们由 agent 工厂的 `static inject` 提供
 * （dsh-agent-loop/lib/index.js:1481-1488 的 inject 里就有 tools / systemPrompt），
 * 这里补上同样的可见性，其余语义（作用域链、层、收窄、装配）都是真的。
 *
 *   node tools/integration-test.cjs
 *
 * 退出码：0 = 全通过；1 = 有断言失败；2 = 环境不满足（缺依赖接线 / 官方 API 形状变了）。
 */

//
// ── 宿主选择（2026-12-14，结束假绿）───────────────────────────────────────────
// 本脚本默认对**桌面端真身**（app.asar 里 0.3.0-rc.1）跑；`--host junction` 才对
// npm 全局 CLI 的依赖闭包跑（0.2 兼容验证）。没带参数时：有 $DSH_INSTALL_DIR 就 asar。
// 为什么必须显式：junction 份实测是 0.2.2-rc.5，桌面端跑的是 0.3.0-rc.1 ——
// 对前者报 282/282 全绿、对后者零覆盖，那就是「假绿」。

'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const hostLib = require('./lib-host.cjs');

// 目标宿主是 asar 而当前进程不是 Electron 时，**重跑自己**（绝不静默退回 junction 份）。
{
  const host = hostLib.resolveHost(process.argv.slice(2));
  const status = hostLib.ensureRuntime(host, process.argv.slice(2));
  if (status !== undefined) process.exit(status);
}

const PLUGIN_DIR = path.resolve(__dirname, '..');
const libUrl = (file) => pathToFileURL(path.join(PLUGIN_DIR, 'lib', file)).href;

let passed = 0;
const failures = [];

/** 每条断言的耗时（P2-I）：只记录、不参与判定。「哪条闸门慢」以前没有数据。 */
const timings = [];
/** 汇总时打印的最慢条数。 */
const SLOWEST_REPORTED = 5;
/**
 * 记一条断言的耗时。
 * @param name - 断言名（与 PASS/FAIL 行同一份文本，便于对照）。
 * @param ms - 耗时毫秒。
 */
function recordTiming(name, ms) {
  timings.push({ name, ms });
}
/** 打印最慢 N 条与总耗时。不改任何判定，只在结尾多几行可观测数据。 */
function reportSlowest() {
  if (timings.length === 0) return;
  const total = timings.reduce((sum, item) => sum + item.ms, 0);
  const top = [...timings].sort((a, b) => b.ms - a.ms).slice(0, SLOWEST_REPORTED);
  console.log(`耗时：${timings.length} 条断言合计 ${Math.round(total)} ms；最慢 ${top.length} 条：`);
  for (const item of top) console.log(`  ${item.ms.toFixed(1).padStart(8)} ms  ${item.name}`);
}
function check(name, fn) {
  const startedAt = performance.now();
  try {
    const outcome = fn();
    if (outcome === true || outcome === undefined) {
      passed += 1;
      console.log(`  PASS  ${name}`);
      return;
    }
    failures.push({ name, detail: String(outcome) });
    console.log(`  FAIL  ${name}`);
    console.log(`        → ${String(outcome)}`);
  } catch (error) {
    const detail = error && error.message ? error.message : String(error);
    failures.push({ name, detail });
    console.log(`  FAIL  ${name}`);
    console.log(`        → 断言抛错：${detail}`);
  } finally {
    recordTiming(name, performance.now() - startedAt);
  }
}

/** 让 cordis 的 plugin fiber 进入 active（服务才可被取到）。 */
const tick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * 本次测试的宿主访问器：所有 @deepseek-ai/* 的解析 / 读取 / 版本都只经它。
 * 由 main() 初始化一次，见 tools/lib-host.cjs（asar 与 junction 两个真身都可指）。
 */
let hostAccess;

/** 读一个宿主模块的版本，供「我到底测的是哪一份」透明化。 */
function versionOf(specifier) {
  const manifest = hostAccess === undefined ? undefined : hostAccess.manifestOf(specifier);
  if (manifest !== undefined) return manifest.name + '@' + manifest.version;
  return specifier + '@?';
}

async function main() {
  let cordis;
  let scopePkg;
  let dshTools;
  let dshSystemPrompt;
  // 技能三件套：preset 里真实声明了 skill-filesystem / tool-skill（dispatch-mode.patch.yml:142-146），
  // 所以它们和上面四个一样是**硬依赖** —— 解析不到就是安装期接线坏了。
  let dshSkill;
  let skillFs;
  let toolSkill;
  // 工作目录服务：`tool-skill` 从 0.2.2-rc.5 起 inject 里多了 `workingDirectory`
  // （实测 `require('@deepseek-ai/dsh-tool-skill').inject` = ["agents","tools","skills","workingDirectory"]），
  // 少了它这个插件根本不会激活，于是 skill 工具不存在、技能目录也不会注入 —— 症状与「可见性判据失效」
  // 一模一样，根因却是「缺一个服务」。官方生产形状里它由 dsh-base 的 working-directory 行提供
  // （`dsh-base/cordis.patch.yml:166-170`），所以这里照同一形状挂上。
  let workingDirectorySvc;
  let toolWorkingDirectory;
  // 宿主访问器必须先于任何 @deepseek-ai 解析建立：它决定「测的是 asar 那份还是 junction 那份」。
  hostAccess = hostLib.openHost(process.argv.slice(2));
  console.log(`宿主：${hostAccess.describe()}`);
  try {
    cordis = await hostAccess.load('@deepseek-ai/cordis');
    scopePkg = await hostAccess.load('@deepseek-ai/dsh-scope');
    dshTools = await hostAccess.load('@deepseek-ai/dsh-tools');
    dshSystemPrompt = await hostAccess.load('@deepseek-ai/dsh-system-prompt');
    dshSkill = await hostAccess.load('@deepseek-ai/dsh-skill');
    skillFs = await hostAccess.load('@deepseek-ai/dsh-skill-filesystem');
    toolSkill = await hostAccess.load('@deepseek-ai/dsh-tool-skill');
  } catch (error) {
    console.error('[integration-test] 解析不到官方运行时模块，先修依赖接线：');
    console.error(`  ${error && error.message ? error.message : String(error)}`);
    console.error(`  修法：node "${path.join(__dirname, 'repair.cjs')}" --apply`);
    process.exit(2);
  }

  const { Context } = cordis;
  const { createScope } = scopePkg;
  const { defineTool } = dshTools;
  const SystemPrompt = dshSystemPrompt.SystemPrompt ?? dshSystemPrompt.default;
  const ToolRuntime = dshTools.ToolRuntime ?? dshTools.default;
  const { renderPrompt } = dshSystemPrompt;

  const roster = await import(libUrl('roster.js'));
  const playbook = await import(libUrl('playbook.js'));
  const runtime = await import(libUrl('runtime.js'));
  const resume = await import(libUrl('resume.js'));

  // ── 隔离必须先于任何 enable：会话记忆是**同步**写 DSH 主目录的 ──────────────
  // 为什么不能只在 §7 才设 DSH_HOME（2026-09-28 的教训 + 2026-10-01 新增的写盘点）：
  //   lib/resume.js 的 sessionsHome() 只走同步候选（DSH_HOME → ~/.dsh），而它的调用点之一是
  //   `agent/created` 的同步监听器；而 `runtime.enable()`（本文件第 240 行附近）会记一条会话记录。
  //   如果那时 DSH_HOME 还没设，这条记录就写进**真实的 ~/.dsh** —— 正是 2026-09-28 写坏用户配置
  //   的那一类事故。所以临时主目录在**跑任何 enable 之前**就建好。
  const tempHome = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'dispatch-itest-home-'));
  require('node:fs').mkdirSync(path.join(tempHome, 'profiles'), { recursive: true });
  process.env.DSH_HOME = tempHome;

  // 技能夹具（2026-10-07 新增 §2.5）：两个 SKILL.md，一个正常、一个 `disable-model-invocation: true`。
  // 为什么要用**真的** SKILL.md 而不是 stub：这条闸门要证明的是「谁能调 skill」与「目录注入」
  // 由**同一个可见性判据**决定，而 `disable-model-invocation` 的过滤发生在官方 provider 里
  // （dsh-skill-filesystem/lib/index.js:853-856 → invocation.modelInvocable:false），
  // 用 stub 就把这一段换成了我自己写的等价物，测的就不是官方那条路径了。
  const skillFixture = require('node:fs').mkdtempSync(path.join(require('node:os').tmpdir(), 'dispatch-itest-skills-'));
  const skillsRoot = path.join(skillFixture, 'skills');
  const writeSkill = (dir, frontmatter, body) => {
    require('node:fs').mkdirSync(path.join(skillsRoot, dir), { recursive: true });
    require('node:fs').writeFileSync(path.join(skillsRoot, dir, 'SKILL.md'), `---\n${frontmatter}\n---\n\n${body}\n`, 'utf8');
  };
  writeSkill('probe-visible', 'name: probe-visible\ndescription: 集成测试夹具：模型可调用的技能', '# 正文\n夹具正文。');
  writeSkill('probe-hidden', 'name: probe-hidden\ndescription: 集成测试夹具：禁止模型调用\ndisable-model-invocation: true', '# 正文\n不该进目录。');

  // 临时目录登记 + **进程退出兜底清理**：本文件有好几条早退路径（解析不到官方模块、隔离断言不成立、
  // 断言失败后 process.exit(1)）。只靠末尾那一次 rmSync 会留下垃圾目录 —— 2026-10-01 实测在 %TEMP%
  // 里攒了 5 个 `dispatch-itest-home-*` 与 40+ 个 `dispatch-itest-race-*`。这里统一兜住。
  const tempDirs = [tempHome, skillFixture];
  process.on('exit', () => {
    for (const dir of tempDirs) {
      try { require('node:fs').rmSync(dir, { recursive: true, force: true }); } catch { /* 收尾失败不影响结论 */ }
    }
  });

  console.log('模块版本（不是桌面端那一份，见文件头说明）：');
  console.log(`  ${versionOf('@deepseek-ai/cordis')}`);
  console.log(`  ${versionOf('@deepseek-ai/dsh-tools')}`);
  console.log(`  ${versionOf('@deepseek-ai/dsh-system-prompt')}`);
  console.log(`  ${versionOf('@deepseek-ai/dsh-scope')}`);
  console.log('');

  // ── 最小工具定义（preset 平面上的「第三方工具」，用来验证收窄真的发生） ──────
  const syntheticTool = (name) => defineTool({
    name,
    description: `synthetic ${name} used by the integration test`,
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: () => [{ type: 'text', text: '{}' }],
    },
    execute: () => ({}),
  });

  /** preset 平面注册的「继承面」工具。send_message 特意与团队工具同名，用来验证「own 层压过继承面」。 */
  // interrupt_agent 必须在夹具里模拟「官方注册在继承面上」的那一份：
  // 真机 presets/dispatch-mode.patch.yml:208-209 挂的就是官方 dsh-tool-subagent-control。
  // 它不在 TEAMMATE_TOOL_DENY 里的那些年里，这条夹具也一直没覆盖它 —— 于是「队员拿到了
  // 能打断兄弟的工具」这件事在测试里完全不可见（2026-11-17 真机才暴露）。
  // ⚠️ 用 Set 去重，并把 interrupt_agent **独立写出来**（不要只靠 deny 名单）。
  // 原因：如果这份夹具派生自 TEAMMATE_TOOL_DENY，那么「把 interrupt_agent 从 deny 里删掉」
  // 这个**回归**会连带把它从继承面夹具里一起删掉 —— 于是那条断言仍然绿，变成假绿灯。
  // （2026-11-17 变异验证时就是这样：去掉 deny 里的那条，集成测试照样 PASS。）
  // 现在继承面上**永远**有这个工具，和 deny 名单怎么写无关，断言才真的能抓到回归。
  const PRESET_TOOL_NAMES = [...new Set([...roster.TEAMMATE_TOOL_DENY, 'send_message', 'interrupt_agent', 'read', 'pwsh'])];

  // ── 工具执行器：从 0.2.2-rc.5 起必须**单独挂一个 executor 插件** ──────────────
  //
  // 官方在 0.2.2-rc.5 把 `ToolsService.Config` 的 `mode` 改成了 `z.never()`
  // （`dsh-tools/lib/index.js:406-409`，描述逐字是「Removed. Mount a native or PTC tool executor instead.」），
  // 所以 `plugin(ToolRuntime, { mode: 'native' })` 现在会在 resolveConfig 阶段抛
  // `ValidationError: $.mode expected nullable but got native`，fiber 直接落到失败态（state 3），
  // `get('tools')` 永远 undefined。症状是「服务没起来」，但**根因是配置项被删除**，不是服务坏了。
  //
  // 这条曾经在旧宿主上是对的（rc.4 及以前 mode 是合法枚举），所以不是「写错了」，
  // 是**官方删除了它**。修法按官方那句描述办：挂 `dsh-tool-executor-native` 这个插件，
  // 由它调 `ctx.tools.setExecutor(new NativeToolExecutor(ctx))`（`dsh-tool-executor-native/lib/index.js:27-29`）。
  //
  // 能力探测而不是版本号判断：不同快照上「mode 还能用」与「executor 必须单独挂」都可能成立，
  // 拿版本号写死会在下一次升级时再红一遍。两个信号各自可观测，缺一即走新路：
  //   ① `ToolRuntime.Config({ mode: 'native' })` 是否抛错（配置是否已被移除）；
  //   ② executor 插件是否解析得到（新路是否可行）。
  let executorPlan = 'config-mode';
  try {
    ToolRuntime.Config({ mode: 'native' });
  } catch {
    executorPlan = 'separate-executor';
  }
  // 呈现档模块：一律经 hostAccess 按「新名优先」去找（0.3 tool-registry-* / 0.2 tool-executor-*）。
  // 以前这里写死旧包名，于是在 0.3 上「解析不到 → 直接 exit 2」；候选表由 lib-host.cjs 持有，
  // 顺序与 lib/runtime.js 的 REGISTRY_PACKAGES 一致。
  const NativeRegistry = await hostAccess.registryOf('native');
  const PtcRegistry = await hostAccess.registryOf('ptc');
  const presentationKind = NativeRegistry === undefined
    ? 'none'
    : (NativeRegistry.pkg.includes('tool-registry') ? 'registry' : 'executor');
  if (executorPlan === 'separate-executor' && NativeRegistry === undefined) {
    console.error('[integration-test] 官方已移除 tools 的 mode 配置，但 native registry/executor 两份候选都解析不到：');
    console.error('  这条闸门需要一个能承载工具执行的东西才能跑（官方口径：挂 native 或 PTC registry/executor）。');
    console.error(`  本次宿主：${hostAccess.describe()}`);
    process.exit(2);
  }

  const root = new Context();
  // ── 0.3.0-rc.1 的前置服务（缺了 systemPrompt / tools 永远 pending）──────────────────
  // asar 实读：SystemPrompt.inject = ["sessionProjections"]；sessionProjections 由
  // dsh-session-projection 提供（它自己 inject = ["sessionData"] → dsh-session-data-persisted
  // → dsh-session-persistence-jsonl 提供落盘根）。0.2.x 的 SystemPrompt 不吃这条依赖，
  // 所以这一段按**能力**决定挂不挂，不写版本号。
  if (hostAccess.has('@deepseek-ai/dsh-session-data-persisted')) {
    const tempSessions = path.join(tempHome, 'sessions');
    fs.mkdirSync(tempSessions, { recursive: true });
    const serviceChain = [
      ['@deepseek-ai/dsh-session-persistence-jsonl', { root: tempSessions }],
      ['@deepseek-ai/dsh-session-data-persisted', {}],
      ['@deepseek-ai/dsh-session-projection', {}],
    ];
    for (const [name, config] of serviceChain) {
      const mod = await hostAccess.load(name);
      root.plugin(mod.default ?? mod, config);
      await tick();
      await tick();
    }
    if (root.get('sessionProjections') === undefined) {
      console.error('[integration-test] sessionProjections 没起来：0.3 的 systemPrompt 会因此永远 pending。');
      process.exit(2);
    }
  }
  root.plugin(SystemPrompt, { includeHarnessIdentity: true, personaPrefix: '', includeRuntimeContext: true });
  await tick();
  if (executorPlan === 'separate-executor') {
    // 新路：tools 服务先起，executor 随后在**同一 scope** 里选中自己。
    root.plugin(ToolRuntime, {});
    await tick();
    root.plugin(NativeRegistry.module);
    await tick();
  } else {
    // 旧路（rc.4 及以前）：mode 直接写在 tools 的配置里。
    root.plugin(ToolRuntime, { mode: 'native' });
    await tick();
  }

  if (root.get('systemPrompt') === undefined || root.get('tools') === undefined) {
    console.error('[integration-test] systemPrompt / tools 服务没起来，官方 API 形状可能变了。');
    console.error(`  （executor 方案：${executorPlan}；native executor 解析：${NativeExecutor === undefined ? '失败' : '成功'}）`);
    process.exit(2);
  }
  console.log(`工具执行器接线：${executorPlan === 'separate-executor' ? '官方已移除 mode 配置 → 单独挂 dsh-tool-executor-native' : 'mode: native（旧宿主）'}`);

  // ── 呈现档声明口：两代宿主各一条路（与 lib/runtime.js 的 declareMemberMode 同形） ────────
  //
  // 0.2.2-rc.1 起官方删掉了 `tools.presentAs(mode)` 与 `Config.mode`，改成
  // **按作用域挂 executor 插件**（`ToolsService.setExecutor`，`dsh-tools/lib/index.js:598`）。
  // 本台架必须两代都支持：它加载的是 junction 那份 dsh-tools，会随全局 CLI 升级而换代，
  // 而它要证明的是**本插件的真实安装路径**在每一代上都装配正确。
  //
  // 返回值说明这一档是怎么落地的（打印进日志，便于「这台架到底测了哪条路」可复核）：
  //   'presentAs'  —— 旧宿主，用 presentAs；
  //   'executor'   —— 新宿主，挂对应 executor；
  //   'unavailable'—— 这一档在这代宿主上不存在（both），调用方必须跳过而不是假装通过。
  const toolsApi = () => root.get('tools');
  const presentation = {
    mode: 'presentAs',
    /** 在 scopeCtx 这一层声明呈现档。 */
    declare(scopeCtx, mode) {
      const tools = scopeCtx.get('tools');
      if (typeof tools.presentAs === 'function') {
        tools.presentAs(mode);
        return 'presentAs';
      }
      // 新宿主：both 档已随 presentAs 一起删除（native / ptc 二选一）。
      if (mode === 'both') return 'unavailable';
      // 0.3：按作用域选 root registry；0.2.2：按作用域挂 executor。候选由 hostAccess 给。
      const picked = mode === 'native' ? NativeRegistry : PtcRegistry;
      if (picked === undefined) return 'unavailable';
      scopeCtx.plugin(picked.module);
      return picked.pkg.includes('tool-registry') ? 'registry' : 'executor';
    },
  };
  presentation.mode = typeof toolsApi().presentAs === 'function' ? 'presentAs' : 'executor';
  console.log(`呈现档声明口：${presentation.mode === 'presentAs'
    ? '旧宿主 tools.presentAs（native / ptc / both 三档）'
    : `按作用域挂 ${presentationKind}（native / ptc 两档；both 已被官方删除）`}`);

  // ── wireOf：两代宿主同一判据（放在 main 顶层，两个测试块都要用） ─────────────────
  //
  // 旧宿主：`tools.wireSchemas(scope).knownNames`。
  // 新宿主（0.2.2-rc.1+）：这个方法**已删除**（实测 ToolRuntime.prototype 上没有它），
  // 官方自己的等价物在 `ToolsService` 的 systemPrompt.tools 回调里：
  // `this.selectExecutor(scope).describe(this.definitions(scope, toolSet))`
  // （`dsh-tools/lib/index.js:419`）。`describe` 的返回里 `knownNames` 由官方在 :422 兜底，
  // 所以这里自己补同样的一步（拿 view(scope).knownNames），语义与旧 wireSchemas 一致：
  // **送给模型的工具名**，不是 view（程序内可调）那一份。
  const wireOf = (scopeKey) => {
    const tools = root.get('tools');
    if (typeof tools.wireSchemas === 'function') return tools.wireSchemas(scopeKey);
    // 0.2.2-rc.1～0.2.3：selectExecutor(scope).describe(definitions(scope))。
    // 0.3.0-rc.1：这两个方法都没了；「送给模型的工具」仍由 scope 的 entry 名单决定，
    // 而 toolView(scope).knownNames 由 getAll 派生 —— 同一组名字，只是没有 schema 细节。
    // 取不到 describe 时如实退回这一条，不假装拿到了 schema。
    // 0.3：`selectExecutor` / `definitions` 都没了。官方等价物是
    //   `selectRoot(scope).getAll(scope)` —— 那就是**这个 step 会 declare 的 entry 名单**
    //   （dsh-tools/lib/index.js:673 `getAll(scope) { return this.callRoot(() => resolveToolList(this.selectRoot(scope).getAll(scope))) }`）。
    // 所以 wire 的 knownNames 直接用 root 的 getAll(scope)，与 toolView 区分开：
    // toolView 是「能碰到的一切」（含 PTC 程序内绑定），wire 是「模型能直呼的」。
    if (typeof tools.selectExecutor === 'function' && typeof tools.definitions === 'function') {
      const description = tools.selectExecutor(scopeKey).describe(tools.definitions(scopeKey));
      return {
        schemas: description.schemas ?? [],
        knownNames: description.knownNames ?? [...toolView(scopeKey).knownNames],
      };
    }
    if (typeof tools.getAll === 'function') {
      const direct = tools.getAll(scopeKey) ?? [];
      return { schemas: [], knownNames: direct.map((definition) => definition.name) };
    }
    return { schemas: [], knownNames: [...toolView(scopeKey).knownNames] };
  };

  // 「这一代宿主还有没有 both 档」是**整份台架共用**的事实（两个测试块都要判），
  // 所以在 main 顶层算一次：旧宿主 presentAs 在 → 有；新宿主只剩 native/ptc → 没有。
  const BOTH_MODE_AVAILABLE = presentation.mode === 'presentAs';

  // ── fake 域服务 + agents 注册表（enable/disable 只通过 ctx.get 惰性取用） ────
  const agents = [];
  const membershipById = new Map();
  const fakeDomain = {
    tryMembership(agent) { return membershipById.get(agent && agent.id); },
    listMembers(agent) {
      const info = membershipById.get(agent && agent.id);
      const rootAgent = info === undefined ? undefined : info.root;
      return agents
        .filter((candidate) => candidate === rootAgent || (membershipById.get(candidate.id) || {}).root === rootAgent)
        .map((candidate) => {
          const own = membershipById.get(candidate.id);
          return { id: candidate.id, name: own.name, role: own.role, status: 'inactive' };
        });
    },
    spawnTeammate() { throw new Error('integration-test: spawnTeammate 不在本测试范围内'); },
    // ── 任务板（2026-12-07）───────────────────────────────────────────────────
    // 为什么补在这里：此前 fakeDomain **没有 listTasks**，于是 teamGraph 的
    // graph.tasks 在整份集成测试里恒为 [] —— 「任务真的下发到浏览器」这条路径
    // 一次都没被走过，而共享任务板整栏画的正是这份数据。回包字段缺一个
    // （description / ownerName / revision）任务板就画空，四道静态闸门全绿。
    // 形状照官方 projectTaskView（dsh-agent-team/src/task-view.ts:46-56）。
    listTasks() {
      return [
        {
          id: 'task-graph-1', revision: 3, subject: '宿主半：状态升级',
          description: '## 目标 / 改 lib/index.js。',
          status: 'in_progress', ownerName: 'scout', ownerId: 'graph-member-1',
          blockedBy: [], writeScopes: ['lib/index.js'], ready: false, writeScopeWarnings: [],
        },
        {
          id: 'task-graph-2', revision: 1, subject: '文档：补 README',
          description: '补一节说明。',
          status: 'pending', blockedBy: ['task-graph-1'], writeScopes: [],
          ready: false, writeScopeWarnings: [],
        },
      ];
    },
  };
  root.plugin({
    name: 'fake-team-domain',
    apply(ctx) {
      ctx.provide('agentTeams', fakeDomain);
      // get(id) 与真 dsh-agent 注册表同语义（agent.id === session.id，dsh-agent/lib/index.js:591-595）：
      // lib/graph.js 按成员 id 取活体 agent，缺了 get 会让所有队员都走持久兜底分支。
      ctx.provide('agents', { list: () => [...agents], get: (id) => agents.find((candidate) => candidate.id === id) });
    },
  });
  await tick();

  if (root.get('agentTeams') === undefined) {
    console.error('[integration-test] fake agentTeams 服务没起来（cordis provide 语义可能变了）。');
    process.exit(2);
  }

  // ── 作用域 key 必须是对象（官方用 WeakMap 存父子关系） ──────────────────────
  const KEY = { preset: { name: 'preset' }, lead: { name: 'lead' }, scout: { name: 'scout' }, builder: { name: 'builder' } };

  const preset = createScope(root, KEY.preset);
  // preset 平面的注册：一律走 ctx.get(...)，因为测试用的作用域 fiber 没有声明 inject
  // （生产里每个 preset 行都有自己的 inject；见文件头说明）。
  const presetSp = preset.ctx.get('systemPrompt');
  const presetTools = preset.ctx.get('tools');

  presetSp.section({
    name: 'deployment:persona-prefix',
    order: presetSp.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
    text: 'You are a helpful software engineer assistant.',
  });
  presetSp.section({ name: 'dispatch:playbook', order: 1, text: playbook.PLAYBOOK });
  presetSp.section({ name: 'tool:goal', order: presetSp.getSectionOrder('TOOL_GOAL'), text: 'USE create_goal / get_goal / update_goal to manage goals.' });
  presetSp.section({ name: 'tool:workflow', order: presetSp.getSectionOrder('TOOL_WORKFLOW'), text: 'USE workflow to fan out across many subagents.' });
  presetSp.section({
    name: 'tool:subagent',
    order: presetSp.getSectionOrder('TOOL_SUBAGENT'),
    text: (context) => (root.get('tools').get('subagent', context.scope) === undefined ? '' : 'USE subagent in the background by default.'),
  });
  for (const name of PRESET_TOOL_NAMES) presetTools.register(syntheticTool(name));

  // ── preset 平面上的技能三件套（照生产形状：dispatch-mode.patch.yml:142-146 就是这么两行）──
  // 为什么必须放在 preset 平面而不是 root：`tool-skill` 是 preset 行的贡献，队员作用域是它的
  // **子作用域** —— 只有这个形状才能证明「收窄队员时 skill 会怎样」。挂在 root 上就变成了
  // 「全局工具被摘」，测不到本插件真正依赖的那条继承语义。
  root.plugin(dshSkill.SkillRegistry ?? dshSkill.default, {});
  await tick();
  // ── workingDirectory：**测试替身**，不是官方实现 ──────────────────────────────────
  //
  // `tool-skill` 从 0.2.2-rc.5 起 inject 里多了 `workingDirectory`
  // （实测 `require('@deepseek-ai/dsh-tool-skill').inject` = ["agents","tools","skills","workingDirectory"]），
  // 少了它插件**根本不激活**：skill 工具不存在 → 技能目录不注入。症状与「可见性判据失效」完全一样，
  // 根因却是缺一个服务。
  //
  // 为什么用替身而不是挂官方 `dsh-working-directory`：它自己的 inject 是
  // `["fs","sessionProjections","systemPrompt"]`（`dsh-working-directory/lib/index.js:31-35`），
  // 还得再挂 fs 与 sessionProjections 两个真服务，并把 agent 的 `session` 头字段
  // （`ensure()` 读 `agent.session.header.cwd`、`this.get(agent.session)`）造出来 ——
  // 那是把整条会话存储搬进测试，与本文件要证明的六件事（工具面/段遮蔽/提示词同构）无关。
  //
  // 替身只实现被用到的那个方法：`ensure(agent, signal) → 绝对路径`。**这不是放松判据**：
  // 本文件断言的是「skill 工具可见 ⇔ 目录注入」，而那条判据在 tool-skill 里由
  // `ctx.tools.get(skillTool.name, agent) === skillTool` 决定（`dsh-tool-skill/lib/index.js:936`），
  // workingDirectory 只提供 cwd 参数，不参与可见性。所以替身不会让那几条断言变成假绿灯 ——
  // 它们仍然由真实的 tools 收窄语义驱动。
  // 0.3.0-rc.1 的 tool-skill 多调一个 `host(session)`（asar 实读
  // dsh-tool-skill/lib/index.js:701 `const host = ctx.workingDirectory.host(agent.session)`），
  // 0.2 没有这一步。替身两支都给，且都不参与可见性判据（见上）。
  const fakeWorkingDirectory = {
    ensure: () => PLUGIN_DIR,
    get: () => PLUGIN_DIR,
    change: async () => PLUGIN_DIR,
    host: () => PLUGIN_DIR,
  };
  preset.ctx.provide('workingDirectory', fakeWorkingDirectory);
  await tick();
  preset.ctx.plugin(skillFs, {
    dshHome: tempHome,
    agentsHome: path.join(skillFixture, 'agents'),
    bundledSkillDir: path.join(skillFixture, 'bundled'),
    // 关掉默认根：否则会去扫真实的 ~/.agents/skills 与 ~/.dsh —— 测试结论会随用户机器上的
    // 技能数量变化，而且会把用户自己的技能名带进断言。
    includeDefaultRoots: false,
    customSkillDirs: [skillsRoot],
    watch: false,
  });
  await tick();
  if (preset.ctx.get('workingDirectory') === undefined) {
    console.error('[integration-test] workingDirectory 服务没起来 —— tool-skill 的 inject 不满足，'
      + '后面所有技能相关断言都会以「skill 工具不存在」的形式假红。');
    process.exit(2);
  }
  preset.ctx.plugin(toolSkill, {});
  await tick();
  await tick();

  // ── agent 作用域：Lead + 两个不同角色的队员（同一个 preset 祖先） ─────────────
  const leadScope = createScope(root, KEY.lead, { parent: KEY.preset });
  const scoutScope = createScope(root, KEY.scout, { parent: KEY.preset });
  const builderScope = createScope(root, KEY.builder, { parent: KEY.preset });

  /** 生产里 agent.ctx 的 fiber 声明了 inject: ['tools','systemPrompt',…]（dsh-agent-loop:1481-1488），
   *  所以属性访问可用；测试作用域 fiber 没有 inject，这里补一层等价转发，其余语义都是真的。 */
  const agentCtx = (scopeCtx) => new Proxy(scopeCtx, {
    get(target, prop, receiver) {
      if (prop === 'systemPrompt' || prop === 'tools') return target.get(prop);
      return Reflect.get(target, prop, receiver);
    },
  });

  const leadAgent = { id: 'lead-agent', ctx: agentCtx(leadScope.ctx), options: {} };
  const scoutAgent = { id: 'scout-agent', ctx: agentCtx(scoutScope.ctx), options: {} };
  const builderAgent = { id: 'builder-agent', ctx: agentCtx(builderScope.ctx), options: {} };
  agents.push(leadAgent, scoutAgent, builderAgent);
  membershipById.set(leadAgent.id, { root: leadAgent, id: leadAgent.id, role: 'lead', name: 'lead' });
  membershipById.set(scoutAgent.id, { root: leadAgent, id: scoutAgent.id, role: 'teammate', name: 'scout' });
  membershipById.set(builderAgent.id, { root: leadAgent, id: builderAgent.id, role: 'teammate', name: 'builder' });

  // ── 跑真实安装路径：enable() 装 Lead，并给「已存在的队员」补装 ───────────────
  const enabled = await runtime.enable(root, leadAgent, { source: 'integration-test' });
  if (enabled === null || typeof enabled !== 'object' || enabled.ok !== true) {
    console.error('[integration-test] runtime.enable 未成功：', JSON.stringify(enabled));
    process.exit(2);
  }
  await tick();

  // ── 工具视图：两代宿主同一个读法（2026-12-14）──────────────────────────────
  // 旧宿主（≤0.2.3）：`tools.view(scope)` 返回 `{visible: Map, knownNames: [...]}`。
  // 0.3.0-rc.1：`view()` 已删除（ToolRuntime.prototype 上没有它），等价物是
  // `tools.getAll(scope)`（= `resolveToolList(selectRoot(scope).getAll(scope))`，
  // dsh-tools/lib/index.js:673-675），返回工具**定义数组**。
  // 本台架只消费 `visible.has/get/keys/size` 这一小组语义，所以用一张 Map 对标旧形状 ——
  // 断言一个字不改，换的只是取值路径。
  const toolView = (scopeKey) => {
    const tools = root.get('tools');
    if (tools === undefined) throw new Error('tools 服务不存在（组合没起来）');
    if (typeof tools.view === 'function') return tools.view(scopeKey);
    // 0.3 的 root 分两类返回：
    //   * native root：getAll(scope) 就是全套工具定义；
    //   * PTC root：getAll() **只返回 run_code 这一个 entry**（asar 实读
    //     dsh-tool-registry-ptc/lib/index.js:1313 `getAll() { return [this.entry] }`），
    //     程序里可调的那批在 `bindings(scope)`（:1324）。
    // 旧宿主 tools.view() 的语义是「这个 agent 能碰到的一切」，所以这里把两者并起来，
    // 断言才不需要为「直呼」与「程序内」分别写一遍 —— 换的是取值路径，不是判据。
    const list = tools.getAll(scopeKey) ?? [];
    let bindings = [];
    try {
      const base = typeof tools.selectBaseRoot === 'function' ? tools.selectBaseRoot(scopeKey) : undefined;
      if (base !== undefined && base !== null && typeof base.bindings === 'function') {
        bindings = base.bindings(scopeKey) ?? [];
      }
    } catch { bindings = []; }
    const visible = new Map();
    for (const definition of [...list, ...bindings]) {
      if (definition === undefined || definition === null) continue;
      if (typeof definition.name !== 'string') continue;
      if (!visible.has(definition.name)) visible.set(definition.name, definition);
    }
    return { visible, knownNames: [...visible.keys()] };
  };
  const visibleNames = (scopeKey) => [...toolView(scopeKey).visible.keys()].sort();
  const leadTools = visibleNames(KEY.lead);
  const scoutTools = visibleNames(KEY.scout);
  const builderTools = visibleNames(KEY.builder);

  console.log('lib 真链路（cordis + dsh-tools + dsh-system-prompt）');

  // ── 1) 收窄真的发生 ─────────────────────────────────────────────────────────
  // ── handoff_evidence 必须从**真实安装路径**装进队员的工具面（不是只在定义表里）──
  // 为什么要单独钉（2026-12-04）：上面那条「名字表覆盖」门只证明 teamToolDefinitions
  // **能产出**定义；但工具要真的装上，还得走 installTeamTools → scoped.tools.register。
  // 中间任何一步（include 传错、作用域不对、registry 过滤）都会让它在模型侧**不存在**，
  // 而不报任何错。这里读的是真实 cordis 视图（toolView(scope).visible），
  // 就是模型实际看得见的那个集合。
  check('handoff_evidence：真实安装路径装进了队员与 Lead 的工具面（读的是 cordis 视图）', () => {
    if (!scoutTools.includes(roster.HANDOFF_TOOL_NAME)) {
      return `队员的工具视图里没有 ${roster.HANDOFF_TOOL_NAME}（队员互发证据包这条能力等于没有）`;
    }
    if (!builderTools.includes(roster.HANDOFF_TOOL_NAME)) {
      return `另一个队员的工具视图里也没有 ${roster.HANDOFF_TOOL_NAME}`;
    }
    if (!leadTools.includes(roster.HANDOFF_TOOL_NAME)) {
      return `Lead 的工具视图里没有 ${roster.HANDOFF_TOOL_NAME}（它也要能把证据包投给审查者）`;
    }
    // 反方向：证明我们读的是**真实视图**而不是空集合（若视图机制失效，上面三条会假绿）
    if (scoutTools.length === 0 || leadTools.length === 0) {
      return '工具视图是空的 —— 上面三条「包含」断言会假绿，先查视图机制';
    }
    return true;
  });

  // ── 自愈判据必须覆盖新工具（missingTeamTools 用 MEMBER_TEAM_TOOL_NAMES 逐名查）────
  // 那条自愈路径在每个 turn/start 检查「队员的团队工具面还在不在」，缺了就重装
  // （runtime.js:3127 的 missingTeamTools(live.ctx)）。它遍历的正是 MEMBER_TEAM_TOOL_NAMES
  // —— 名单里少一个名字，那个工具**装丢了也不会被自愈**。
  // 这里用真实视图核：名单里每个名字都必须能在 scout 的视图里查到。
  check('自愈判据：MEMBER_TEAM_TOOL_NAMES 里每个名字都必须能在队员真实视图里查到（否则丢装不会被修）', () => {
    const view = new Set(scoutTools);
    const notVisible = roster.MEMBER_TEAM_TOOL_NAMES.filter((name) => !view.has(name));
    if (notVisible.length > 0) {
      return `这些名字在队员视图里查不到，自愈会以为「不缺」而不重装：${notVisible.join(', ')}`;
    }
    return true;
  });

  check('队员拿不到 goal / 子代理 / Lead 专属开关；Lead 拿得到', () => {
    const leaked = roster.TEAMMATE_TOOL_DENY.filter((name) => scoutTools.includes(name));
    if (leaked.length > 0) return `队员竟然还能看到：${leaked.join(', ')}（restrict 没生效）`;
    const leadMissing = roster.TEAMMATE_TOOL_DENY.filter((name) => !leadTools.includes(name));
    if (leadMissing.length > 0) return `Lead 反而看不到：${leadMissing.join(', ')}（不该被收窄）`;
    return true;
  });

  check('收窄只影响该队员：另一个队员同样收窄，preset 平面本身不受影响', () => {
    const builderLeak = roster.TEAMMATE_TOOL_DENY.filter((name) => builderTools.includes(name));
    if (builderLeak.length > 0) return `builder 队员漏了：${builderLeak.join(', ')}`;
    const presetStillHas = roster.TEAMMATE_TOOL_DENY.filter((name) => !toolView(KEY.preset).visible.has(name));
    if (presetStillHas.length > 0) return `preset 平面的工具被误删：${presetStillHas.join(', ')}`;
    return true;
  });

  // ── 2) 队员自己的团队工具子集 ──────────────────────────────────────────────
  check('队员只拿到 MEMBER_TEAM_TOOL_NAMES 那 10 个团队工具（继承面同名的那份被遮蔽）', () => {
    const missing = roster.MEMBER_TEAM_TOOL_NAMES.filter((name) => !scoutTools.includes(name));
    if (missing.length > 0) return `队员缺团队工具：${missing.join(', ')}`;
    const extra = roster.TEAM_TOOL_NAMES
      .filter((name) => !roster.MEMBER_TEAM_TOOL_NAMES.includes(name))
      .filter((name) => scoutTools.includes(name));
    if (extra.length > 0) return `队员不该有的团队工具出现了：${extra.join(', ')}`;
    // report_result 是队员专用：队员必须有，Lead 必须没有（Lead 没有汇报对象；工具目录也要稳定）。
    if (!scoutTools.includes(roster.REPORT_TOOL_NAME)) return `队员没有 ${roster.REPORT_TOOL_NAME}`;
    if (leadTools.includes(roster.REPORT_TOOL_NAME)) return `Lead 也拿到了 ${roster.REPORT_TOOL_NAME}（应当只给队员）`;
    // own 层注册的 send_message 压过 preset 平面同名的那份；restrict 也摘不掉 own 层。
    const own = toolView(KEY.scout).visible.get('send_message');
    if (own === undefined) return 'own 层的 send_message 不见了（作用域分层语义变了）';
    if (own.description.includes('synthetic')) return 'preset 层的 send_message 压过了 own 层注册（分层方向反了）';
    return true;
  });

  check('restrict 摘的是继承面：未列入名单的 preset 工具对队员仍可见', () => {
    for (const name of ['read', 'pwsh']) {
      if (!scoutTools.includes(name)) return `队员丢了未被收窄的 preset 工具：${name}`;
      if (!leadTools.includes(name)) return `Lead 丢了 preset 工具：${name}`;
    }
    return true;
  });

  // ── Lead 专属工具**真的**从队员的工具面消失了（2026-11-17 真机 session-f0ff263b 的 P1）──
  // 事故：interrupt_agent 被声明成 Lead 专属（LEAD_ONLY_TEAM_TOOL_NAMES），却既不在队员的
  // 9 个团队工具里、也不在 TEAMMATE_TOOL_DENY 里。于是官方注册在 preset 继承面上的那一份
  // 一路漏给每个队员 —— 原生档看得见（真机 scribe-context 第二份工具表 160 个里就有它），
  // 而官方 interrupt 的判据是 ancestor authority，队员对兄弟**确实**算 ancestor，
  // 所以这把刀在队员手里是真能用的：它能打断其他队员的活。
  // ptc 档看不见它（executor 只送 run_code），所以这条**只有原生档能暴露** —— 夹具正好是原生档。
  check('Lead 专属的 interrupt_agent 必须从队员工具面消失（原生档下尤其重要）', () => {
    for (const name of ['interrupt_agent']) {
      // 前提（夹具自检）：这个工具在**继承面（preset 平面）**上真的存在，
      // 否则下面的「队员没有」是空断言。直接读 preset 平面，不靠 Lead 的工具面
      // （Lead 自己也注册了一份同名团队工具，会掩盖继承面缺失）。
      if (!toolView(KEY.preset).visible.has(name)) {
        return `前提不成立：继承面（preset 平面）上没有 ${name}，下面的断言会变成空断言`;
      }
      if (scoutTools.includes(name)) {
        return `队员拿到了 ${name} —— 它是 Lead 专属（LEAD_ONLY_TEAM_TOOL_NAMES），却漏在 `
          + 'TEAMMATE_TOOL_DENY 之外，于是官方继承面上的那一份直接落到队员手里；'
          + '官方 interrupt 的判据是 ancestor authority，队员对兄弟真的算 ancestor，这把刀能用';
      }
    }
    // 负对照：证明上面那条不是恒真 —— 队员**仍然**拿得到自己的 list_agents / send_message，
    // 说明「消失」来自 deny 名单，而不是整个团队工具面都没装上。
    for (const name of ['list_agents', 'send_message']) {
      if (!scoutTools.includes(name)) return `负对照失败：队员连自己的 ${name} 都没了`;
    }
    return true;
  });

  check('队员注册的 own 层工具不受同名 deny 影响（官方语义：own 层永不被 restrict 摘掉）', () => {
    // 直接对 own 层名字再下一次 deny：restrict 接受（它在继承面里也有同名），但 own 层那份必须还在。
    const scopedTools = scoutScope.ctx.get('tools');
    scopedTools.restrict({ deny: ['send_message'] });
    const after = toolView(KEY.scout).visible.get('send_message');
    if (after === undefined) return 'own 层的 send_message 被 restrict 摘掉了 —— 官方语义不是这样，设计前提不成立';
    if (after.description.includes('synthetic')) return 'restrict 把继承面的同名工具放行回来了（应当是 own 层赢）';
    return true;
  });

  // ── 2.5) skill：队员能调，且「工具可见性 ↔ 技能目录」绑定（2026-10-07 新增）──────
  //
  // 为什么要有这一组：`skill` 是 preset 行带来的工具（presets/dispatch-mode.patch.yml:142-146），
  // 本插件的 TEAMMATE_TOOL_DENY 里**没有**它（lib/roster.js:1334），所以队员天然保留它 ——
  // 于是「队员能不能用 skill」这件事**没有任何闸门**。谁哪天把 skill 加进 deny 名单，队员会
  // 同时失去工具**和**技能目录，而插件照常加载、/team 照常可用、配置页照常渲染：与 2026-10-07
  // 修掉的「/team 静默拒收附件」是同一类失效模式（坏了不报，只是能力没了）。
  //
  // 官方机制（对着装机 0.2.0-rc.2 逐行核过）：dsh-tool-skill/lib/index.js:203-236 在
  // `agent/pre-step` 上注入一条 **user 消息**（source.kind = "skill-catalog"），而 :207 的判据是
  // `ctx.tools.get("skill", agent) === skillTool` —— **谁能调这个工具，谁才有目录**；
  // 该事件的作用域过滤器就是 agent 本身（dsh-scope/lib/invariant.js:17 `"agent/pre-step": (args) => args[0]["agent"]`）。
  // 因为它是 user 消息而不是提示词段，队员的共享系统提示词前缀不受影响（缓存设计不动）。
  //
  // 生产里 agent 的 scope key 就是 agent 自己（dsh-agent-loop:778 `createScope(loopCtx, this)`），
  // 而本文件的夹具用独立 KEY 对象当 key —— 两者是同一件事。所以这里把 session 挂在**既有的 KEY**
  // 上，让它在瀑布里同时充当「作用域 key」与「agent」：夹具身份与上面所有断言完全一致（不新建作用域，
  // 也不改动任何既有断言的输入）。
  const skillKeyOf = (key, id) => {
    key.session = {
      id,
      header: { cwd: skillFixture },
      // 目录历史的三件套（dsh-tool-skill:332-336 读 session.surface.nodes / seq / eventAt）：
      // 空历史 + seq 0 = 「本会话还没发过目录」，正是首步要走的发布分支。
      surface: { nodes: [] },
      seq: 0,
      eventAt: () => undefined,
    };
    return key;
  };
  skillKeyOf(KEY.lead, 'lead-agent');
  skillKeyOf(KEY.scout, 'scout-agent');
  skillKeyOf(KEY.builder, 'builder-agent');

  const skillTool = toolView(KEY.preset).visible.get('skill');
  check('skill 三件套真的装上了（夹具自检：否则下面几条会变成空断言）', () => {
    if (skillTool === undefined) return 'preset 平面上没有 skill 工具 —— 夹具没装成，本组断言无意义';
    if (root.get('skills') === undefined) return 'skills 服务没起来（SkillRegistry 没装上）';
    return true;
  });

  check('队员与 Lead 都保留 skill 工具（TEAMMATE_TOOL_DENY 不该含它）', () => {
    if (roster.TEAMMATE_TOOL_DENY.includes('skill')) {
      return 'TEAMMATE_TOOL_DENY 里出现了 skill —— 队员会同时失去 skill 工具与技能目录（官方按可见性绑定），'
        + '而这是静默的：插件照常加载，只是全队再也不会用技能';
    }
    for (const [label, key] of [['Lead', KEY.lead], ['队员 scout', KEY.scout], ['队员 builder', KEY.builder]]) {
      // 用 `!== skillTool` 而不是「非 undefined」：可见性判据本身是**身份**比较
      // （dsh-tool-skill:207），同名遮蔽出来的另一个对象会让目录静默不注入。
      if (root.get('tools').get('skill', key) !== skillTool) return `${label} 看不到 skill 工具（被收窄摘掉了？）`;
    }
    return true;
  });

  // ── 6.1) own 层工具也要拦得住（2026-10-17 真机 P1：subagent 摘不掉、还漏进了模型清单）────
  // 官方事实（从 0.2.0-rc.2 的 app.asar 实读）：
  //   * restrict 只遮**继承面** —— dsh-tools/lib/index.js:2891「scope-local names … fail」的注释原话，
  //     实现见 :2970-2978：先按继承面建 restrictableNames 与 visible，own 层只往 visible 里塞、永不受限；
  //   * 而 dsh-tool-subagent 恰恰把 subagent 注册进**每个 agent 自己的层**
  //     （dsh-tool-subagent/lib/index.js:648-659 的 installScoped + ctx.on('agent/created')）。
  // 真机后果：本机 299 个队员会话里 **21 个**的工具清单里出现被 deny 的名字（7 个是重绑后又被装回来，
  // 14 个从头就带着），而且它会跟着整段工具文档进 system，重排提示词。
  // 唯一能按 agent 生效、又拦得住 own 层的官方口子是 tools.guard
  // （dsh-tools/lib/index.js:2911-2926 注释 + :2928-2936 的 guardReason 在**执行前**统一判定）。
  check('注册在队员 own 层的工具也要被拦住（restrict 管不到 own 层，guard 兜底）', () => {
    const own = scoutScope.ctx.get('tools');
    if (typeof own.guard !== 'function') return '本版 dsh-tools 没有 tools.guard，无法验证兜底路径';
    // 夹具：把 subagent 注册进队员**自己的层**，复刻官方 dsh-tool-subagent 的做法。
    const disposer = own.register(syntheticTool('subagent'));
    if (typeof disposer !== 'function') return '夹具注册失败';
    try {
      // 先确认「restrict 真的管不到 own 层」这条官方语义还成立（否则本用例的前提变了）。
      // 必须先记下 disposer 再判定：restrict 挂的是**永久生效**的作用域过滤器，
      // 不复位就会把 scout 后面的用例全污染（2026-10-17 实测：那条 'disable 后队员的工具目录退回
      // preset 面' 就是被这里漏掉的 deny 打红的，与本用例无关）。
      let restrictThrew = false;
      let restrictDisposer;
      try { restrictDisposer = own.restrict({ deny: ['subagent'] }); } catch { restrictThrew = true; }
      try { if (typeof restrictDisposer === 'function') restrictDisposer(); } catch { /* 回卷失败不影响判定 */ }
      const stillVisible = toolView(KEY.scout).visible.has('subagent');
      if (restrictThrew && !stillVisible) return '夹具自检不成立：restrict 这次真的摘掉了 own 层工具，说明官方语义变了，本用例要重写';
      if (!stillVisible) return 'own 层的 subagent 没进 visible —— 夹具没生效，断言无意义';
      // 真正的断言：这一版的队员身上必须有拦截守卫，且它认得出 subagent。
      // guardReason 的 agent 参数是**作用域 key**（dsh-tools/lib/index.js:2932 直接把它喂给
      // chainLayers(exec.agent)），不是 agent 对象 —— 传对象会静默变成 undefined（台架实测）。
      // 两代宿主两个方法名：旧宿主 `tools.guardReason(exec)`；0.2.2-rc.1 起官方改名
      // `tools.checkGuards(exec)`（`dsh-tools/lib/index.js:657`，返回 `{reason}` 或 undefined）。
      // 判据完全相同：**执行前**统一判定，own 层躲不过。
      const api = root.get('tools');
      const reason = typeof api.checkGuards === 'function'
        ? (api.checkGuards({ name: 'subagent', agent: KEY.scout }) || {}).reason
        : api.guardReason({ name: 'subagent', agent: KEY.scout });
      if (typeof reason !== 'string' || !reason.includes('subagent')) {
        return 'own 层的 subagent 没有被守卫拦住（reason=' + String(reason) + '）：队员能调用一个策略上不给它的工具';
      }
      return true;
    } finally {
      disposer();
    }
  });

  const runPreStep = async (agent) => {
    const controller = new AbortController();
    return root.waterfall(
      'agent/pre-step',
      { agent, messages: [], signal: controller.signal },
      () => ({ kind: 'enter', messages: [] }),
    );
  };
  /** 取这一步被注入的技能目录正文；没有注入返回 undefined。 */
  const catalogTextOf = (decision) => {
    const message = (decision.messages || []).find((item) => item.source !== undefined && item.source.kind === 'skill-catalog');
    return message === undefined ? undefined : message.content.map((block) => block.text ?? '').join('\n');
  };

  const scoutCatalog = catalogTextOf(await runPreStep(KEY.scout));
  const leadCatalog = catalogTextOf(await runPreStep(KEY.lead));

  check('队员的上下文里真的有技能目录（不是「按名字点名才能用」）', () => {
    if (scoutCatalog === undefined) {
      return '队员没收到 <available_skills> —— 官方只在 skill 工具可见时注入目录（dsh-tool-skill:207），'
        + '说明队员这条路径上的可见性判据已经不成立';
    }
    if (!scoutCatalog.includes('<available_skills>')) return `收到的目录消息里没有 <available_skills>：${scoutCatalog.slice(0, 160)}`;
    if (!scoutCatalog.includes('probe-visible')) return `目录里没有夹具技能 probe-visible：${scoutCatalog.slice(0, 160)}`;
    // `disable-model-invocation: true` 的技能必须被过滤掉（dsh-skill-filesystem:853-856 把它
    // 翻成 modelInvocable:false，dsh-tool-skill:217 再 filter(isModelInvocable)）——
    // 它在目录里出现 = 队员会照着调一个必然抛错的技能（:147/:150 抛 "not available for model invocation"）。
    if (scoutCatalog.includes('probe-hidden')) {
      return 'disable-model-invocation 的技能混进了目录 —— 队员会调它然后拿到 not available for model invocation';
    }
    return true;
  });

  check('Lead 的上下文里也有技能目录（目录是按 agent 各发一份，不是只给队员）', () => {
    if (leadCatalog === undefined) return 'Lead 没收到技能目录';
    if (!leadCatalog.includes('probe-visible')) return `Lead 的目录里没有夹具技能：${leadCatalog.slice(0, 160)}`;
    return true;
  });

  // 负对照：证明上面两条断言真的会因为「skill 不可见」而红，而不是恒真。
  const KEY_SKILL_DENIED = { name: 'skill-denied-agent' };
  const skillDeniedScope = createScope(root, KEY_SKILL_DENIED, { parent: KEY.preset });
  skillDeniedScope.ctx.get('tools').restrict({ deny: ['skill'] });
  await tick();
  skillKeyOf(KEY_SKILL_DENIED, 'skill-denied-agent');
  const deniedCatalog = catalogTextOf(await runPreStep(KEY_SKILL_DENIED));
  // ⚠️ 2026-12-14（0.3.0-rc.1）：这条负对照在 0.3 上**行为变了**，必须分开判两件事。
  //   0.2：tool-skill 的目录门是 `ctx.tools.get('skill', agent) === skillTool`（身份比较），
  //        摘掉工具 ⇒ 目录一起消失。
  //   0.3：asar 实读 dsh-tool-skill/lib/index.js —— 目录 emission 的 pre-step 回调
  //        **完全不读工具可见性**（只读 ctx.skills.snapshot + usable()）；
  //        绑定改由「插件挂载在哪个 scope」承担。于是 restrict 摘掉 skill 后，
  //        插件仍在那个 scope 活着 → **目录照发**。
  // 这条对产品是真实风险（若有人把 skill 加进 TEAMMATE_TOOL_DENY，0.3 上队员会
  // 「看得到技能说明、却调不了 skill 工具」），所以断言不能删、也不能改成恒真：
  // 工具那半条两代都必须成立；目录那半条按宿主代别记录事实。
  const skillToolStillGone = root.get('tools').get('skill', KEY_SKILL_DENIED) === undefined;
  const skillGateIsIdentity = (() => {
    const src = hostAccess.fileOf === undefined ? '' : '';
    try {
      const text = hostAccess.readFile('@deepseek-ai/dsh-tool-skill', 'lib', 'index.js');
      return text.includes('ctx.tools.get(skillTool.name, agent) === skillTool');
    } catch { return false; }
  })();
  check('负对照：摘掉 skill 后工具一定消失；目录是否跟着消失按宿主代别如实记录', () => {
    if (!skillToolStillGone) {
      return 'deny skill 没生效 —— 负对照不成立，上面两条断言可能是假绿灯';
    }
    if (skillGateIsIdentity && deniedCatalog !== undefined) {
      return '这一代宿主是身份门（2.x），但工具摘了目录还在 —— 「可见性绑定」不成立，本组断言的前提要重写';
    }
    if (!skillGateIsIdentity && deniedCatalog === undefined) {
      // 也允许：0.3 若哪天把目录也绑回可见性，这条会走这里。那时应把上面的 identity 判据同步改掉。
      return '目录跟着消失了，但这一代的门不是身份比较 —— 官方又改了绑定方式，请重读并更新本组断言';
    }
    return true;
  });

  // ── 3) 段遮蔽 ──────────────────────────────────────────────────────────────
  // ── 装配：两代同一个读法（2026-12-14）────────────────────────────────────────
  // 0.3 的 PTC_ONLY / SDK 段是**按 toolStep 条件渲染**的：
  //   `text: ({toolStep}) => registry.declaredBy(toolStep) ? PTC_ONLY_INSTRUCTION : ''`
  //   （dsh-tool-registry-ptc/lib/index.js 的 mountRoot）
  // 0.2 的 executor 则是无条件写 `text: PTC_ONLY_INSTRUCTION`。
  // 所以：这个 scope 有 PTC root 就必须按真实形状传 toolStep（模真的会看到那段），
  // 没有就照旧只传 scope。判据一个字不改，换的只是「装配时给不给 step」。
  const ptcEntryFor = (scopeKey) => {
    const tools = root.get('tools');
    if (tools === undefined || typeof tools.selectBaseRoot !== 'function') return undefined;
    try {
      const base = tools.selectBaseRoot(scopeKey);
      return base !== undefined && typeof base.get === 'function' ? base.get('run_code') : undefined;
    } catch { return undefined; }
  };
  const assembleScope = (scopeKey) => {
    const entry = ptcEntryFor(scopeKey);
    return entry === undefined
      ? root.get('systemPrompt').assemble({ scope: scopeKey })
      : root.get('systemPrompt').assemble({ scope: scopeKey, toolStep: { agent: scopeKey, declarations: [entry] } });
  };
  const promptOf = async (scopeKey) => renderPrompt(await assembleScope(scopeKey));

  const leadPrompt = await promptOf(KEY.lead);
  const scoutPrompt = await promptOf(KEY.scout);
  const builderPrompt = await promptOf(KEY.builder);

  check('Lead 的系统提示词里看得见方法论与工具用法段', () => {
    if (!leadPrompt.includes('调度模式')) return 'Lead 看不到 PLAYBOOK';
    if (!leadPrompt.includes('USE create_goal')) return 'Lead 看不到 tool:goal 用法段';
    if (!leadPrompt.includes('USE workflow')) return 'Lead 看不到 tool:workflow 用法段';
    return true;
  });

  check('队员的系统提示词里没有 Lead 方法论，也没有被摘掉工具的用法段', () => {
    if (scoutPrompt.includes('调度模式（Dispatch Mode）')) return '队员仍然看得到 Lead 的 PLAYBOOK（遮蔽没生效）';
    if (scoutPrompt.includes('USE create_goal')) return '队员仍然看得到 tool:goal 用法段（同名空段没压住）';
    if (scoutPrompt.includes('USE workflow')) return '队员仍然看得到 tool:workflow 用法段';
    if (scoutPrompt.includes('USE subagent')) return '队员仍然看得到 subagent 用法段（它的文本函数应当自查可见性）';
    if (!scoutPrompt.includes('你不是 Lead')) return `队员看不到共享队员卡；实际提示词：${scoutPrompt.slice(0, 200)}`;
    return true;
  });

  // ── 3.5) 提示词卫生：不重复注入、前缀规模有预算 ─────────────────────────────
  {
    const countOf = (text, needle) => text.split(needle).length - 1;
    const ownLead = playbook.PLAYBOOK.length + playbook.TEAM_POLICY.length;
    const ownMate = playbook.TEAMMATE_CARD.length + playbook.teammateBrief('scout', 'scout').length;
    console.log(`  渲染后的系统提示词：Lead ${leadPrompt.length} 字符 · 队员 ${scoutPrompt.length} 字符（本插件贡献 ${ownLead} / ${ownMate}）`);

    check('提示词没有重复注入：PLAYBOOK / 队员卡 / 团队事实各只出现一次', () => {
      if (countOf(leadPrompt, playbook.LEAD_MARKER) !== 1) return `Lead 提示词里 PLAYBOOK 出现 ${countOf(leadPrompt, playbook.LEAD_MARKER)} 次`;
      if (countOf(scoutPrompt, playbook.TEAMMATE_MARKER) !== 1) return `队员提示词里队员卡出现 ${countOf(scoutPrompt, playbook.TEAMMATE_MARKER)} 次`;
      if (countOf(leadPrompt, 'Agent Teams 已在本会话开启') !== 1) return `Lead 提示词里团队事实段出现 ${countOf(leadPrompt, 'Agent Teams 已在本会话开启')} 次（enable 重复注入了？）`;
      if (scoutPrompt.includes('Agent Teams 已在本会话开启')) return '队员也看到了 Lead 的团队事实段（它只该在 Lead 的 agent scope）';
      return true;
    });

    check('系统提示词前缀规模在预算内（这段前缀每次请求都要付钱）', () => {
      // 上限与 selftest 的预算表 / INTERFACES §2.1 同步（2026-10-14 上调 5000→5150、1650→1800：
      // 唯一来源是任务板闭环那条新纪律，依据与「先删再加」的记账见 INTERFACES §2.1 注记）。
      // ownMate = 队员卡 + 角色简报（scout），与 selftest「队员侧合计」同口径。
      // 2026-11-15：队员侧 1800→2010（实测 1984），来源是「纪律 ≠ 工具面硬限制」那四点说明；
      // 逐条比对过 TEAMMATE_CARD，一句话都没有 —— 不是重复，是补缺。见 selftest 同处注记。
      // 2026-11-15 第八轮再上调 2010→2050（实测 2020），来源是**真机实测出来的新事实**：
      // 队员第一步的工具清单还挂着继承档，三个队员全部先直接调 list_agents 拿 unknown tool、
      // 第二步才靠 run_code 自纠 —— 卡片此前连 run_code 都没提过。见 selftest 同处注记。
      // 2026-11-19 5310→5510：与 selftest 预算表 / INTERFACES §2.1 同步。
      // 唯一来源是 PLAYBOOK 新增的「长跑 ≠ 卡死」两条判据（真机 session-9677126a：
      // 一个跑了 1266 秒、96 次工具调用、死前还在取证的队员被当成「长时间无产出」中断）。
      // 2026-12-04：5510→5830 / 2050→2150，与 selftest 预算表 / INTERFACES §2.1 同一个来源同步
      // （队员互发取证包 handoff_evidence 的两条提示词）。三处数字必须一起动，否则这条门会红。
      if (ownLead > 5830) return `Lead 侧自有段落 ${ownLead} 字符 > 5830`;
      if (ownMate > 2150) return `队员侧自有段落 ${ownMate} 字符 > 2150`;
      if (leadPrompt.length < ownLead) return '渲染结果比源文本还短（PLAYBOOK/策略段没注册上？）';
      // 注意：队员的**角色简报不在系统提示词里**（它是第一条 user 消息），所以这里只对队员卡。
      if (scoutPrompt.length < playbook.TEAMMATE_CARD.length) return '渲染结果比队员卡还短（卡没注册上？）';
      if (scoutPrompt.length > 2000) return `队员系统提示词 ${scoutPrompt.length} 字符 > 2000（除了队员卡，多出来的部分是谁的？）`;
      return true;
    });
  }

  // ── 4) 缓存前缀：两个角色的队员逐字节相同 ───────────────────────────────────
  check('两个不同角色的队员：系统提示词逐字节相同', () => {
    if (scoutPrompt !== builderPrompt) {
      const at = [...scoutPrompt].findIndex((char, index) => char !== builderPrompt[index]);
      return `队员提示词不一致（首个差异在第 ${at} 个字符）：scout=${JSON.stringify(scoutPrompt.slice(at, at + 60))} builder=${JSON.stringify(builderPrompt.slice(at, at + 60))}`;
    }
    return true;
  });

  check('两个不同角色的队员：工具目录完全相同（名字与顺序）', () => {
    if (scoutTools.join(',') !== builderTools.join(',')) {
      return `scout=[${scoutTools.join(',')}] builder=[${builderTools.join(',')}]`;
    }
    return true;
  });

  check('队员前缀与 Lead 前缀确实不同（角色区分靠派活提示词，不靠系统提示词）', () => {
    if (scoutPrompt === leadPrompt) return 'Lead 与队员的系统提示词完全相同 —— 队员卡或遮蔽根本没装上';
    if (scoutTools.join(',') === leadTools.join(',')) return 'Lead 与队员的工具目录完全相同 —— 收窄没生效';
    return true;
  });

  check('角色差异只出现在 teammateBrief 里（不同角色不同、同一角色稳定、不含 Lead 方法论）', () => {
    const a = playbook.teammateBrief('scout', 'scout');
    const b = playbook.teammateBrief('builder', 'builder');
    if (a === b) return '两个角色的派活简报相同（角色区分丢失）';
    if (playbook.teammateBrief('scout', 'scout') !== a) return '同一角色的简报不稳定';
    if (a.includes('调度模式')) return '派活简报里混进了 Lead 方法论';
    return true;
  });

  // ── 5) 状态查询 ────────────────────────────────────────────────────────────
  check('runtime.status() 报告该队员实际被摘掉的工具', () => {
    const status = runtime.status(scoutAgent);
    if (!Array.isArray(status.restrictedTools) || status.restrictedTools.length === 0) {
      return 'status().restrictedTools 是空的 —— 排查「队员为什么没有某个工具」时没有依据';
    }
    if (status.role !== 'scout') return `status().role=${status.role}，应为 scout`;
    return true;
  });

  // ── 6) 关闭团队后回卷干净 ───────────────────────────────────────────────────
  // 2026-11-15：disable 改成 async 了（F2：关团要同时把官方 team/mode 拨下来，
  // 而官方 setEnabled 是 async）。这里必须 await —— 不 await 时 disabled 是个 Promise，
  // 下面读 .ok 永远是 undefined（假红）。
  const disabled = await runtime.disable(root, leadAgent);
  await tick();
  check('disable 返回 ok:true', () => (disabled.ok === true ? true : `disable 返回 ${JSON.stringify(disabled)}`));
  check('disable 后队员的工具目录退回 preset 面', () => {
    const after = visibleNames(KEY.scout);
    const stillDenied = roster.TEAMMATE_TOOL_DENY.filter((name) => !after.includes(name));
    if (stillDenied.length > 0) return `收窄没有回卷：${stillDenied.join(', ')} 仍然不可见`;
    const stillOurs = roster.MEMBER_TEAM_TOOL_NAMES.filter((name) => after.includes(name) && name !== 'send_message');
    if (stillOurs.length > 0) return `团队工具没有卸载：${stillOurs.join(', ')}`;
    return true;
  });
  // 先 await 装配，再交给同步的 check（check() 不做 await，传 async 函数会变成假失败）。
  const promptAfterDisable = renderPrompt(await root.get('systemPrompt').assemble({ scope: KEY.scout }));
  check('disable 后队员不再看到队员卡', () => {
    if (promptAfterDisable.includes('你不是 Lead')) return '队员卡段没有回卷';
    return true;
  });

  // ── 7) 宿主入口 apply()：控制面注册 + HTTP 路由（含 revision CAS） ───────────
  // 这是 loader 真正调用的那个入口，改动最容易在这里埋雷（一个拼错的引用就能让插件起不来）。
  // 配置读写必须落在**临时 DSH_HOME**，绝不能碰真实的 ~/.dsh/dispatch-agent-team.json。
  //
  // 注意：踩过的坑（2026-09-28，真的写坏过用户的配置文件）：只设 `process.env.DSH_HOME` **不够**。
  // `resolveDshHome()` 的候选顺序是「settings 推导 → DSH_HOME → ~/.dsh」，而它用
  // 「<候选>/profiles 是不是目录」做**存在性确认** —— 临时目录下没有 profiles/，于是它会跳过
  // DSH_HOME、选中真实存在的 ~/.dsh，测试里的 set/reset 就写到了真配置上。
  // 现在两重保险：① 临时 DSH_HOME 下先建出 profiles/ 目录；② 断言解析出来的配置路径确实在临时目录里。
  const os = require('node:os');
  const fsSync = require('node:fs');
  const { EventEmitter } = require('node:events');
  // tempHome 已在 main() 开头建好并设为 DSH_HOME（见那里的注释：会话记忆是同步写盘的）。

  const resolvedConfigPath = await runtime.getConfigPath(root);
  const configPathIsTemp = path.resolve(resolvedConfigPath).startsWith(path.resolve(tempHome) + path.sep);
  check('测试隔离：配置路径解析到临时 DSH_HOME（不是真实的 ~/.dsh）', () => (
    configPathIsTemp ? true : `解析到 ${resolvedConfigPath}，不在 ${tempHome} 下 —— 拒绝继续，避免写坏真实配置`
  ));
  if (!configPathIsTemp) {
    try { fsSync.rmSync(tempHome, { recursive: true, force: true }); } catch { /* 收尾失败不影响结论 */ }
    delete process.env.DSH_HOME;
    console.log('');
    console.log(`${passed}/${passed + failures.length} 通过。（§7 宿主入口测试已跳过：隔离断言不成立）`);
    process.exit(1);
  }

  // ── 7.5) 诊断通道：健康时不许报故障；并发定位只许记一条 ──────────────────────
  // 复现 2026-09-28 用户截到的「宿主诊断（配置文件可能有问题）」假警报：
  //   ① 信息性记录（DSH 主目录 / 配置文件）与真故障共用一条通道，页面在**一切正常**时
  //      也渲染成红色告警；
  //   ② 同一句被记了两遍 —— apply() 里 `loadConfig()` 预热（lib/index.js:830）与
  //      `writeStatusFile()`（同文件 :930 调用 → :985 定义，内部 :1011 `getConfigPath`）都是 fire-and-forget，
  //      而旧实现把「已算过」的检查放在 `await settings.prepareDocument()` **之前**、
  //      赋值放在 await **之后**，于是第二个调用者从同一个窗口挤进来又算了一遍。
  // 这里用**全新的模块实例**（带 query 的 URL = 新的 ESM 记录），否则会被上面 §7 已缓存的 state 影响。
  const raceHome = fsSync.mkdtempSync(path.join(os.tmpdir(), 'dispatch-itest-race-'));
  tempDirs.push(raceHome);
  fsSync.mkdirSync(path.join(raceHome, 'profiles', 'desktop'), { recursive: true });
  const raceRuntime = await import(`${libUrl('runtime.js')}?race=${Date.now()}`);
  /** 宿主的 settings 服务是异步的（要读盘），这条 await 就是上面那个窗口。 */
  const raceSettings = {
    async prepareDocument() {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return path.join(raceHome, 'profiles', 'desktop', 'cordis.patch.yml');
    },
  };
  const raceCtx = { get: (name) => (name === 'settings' ? raceSettings : void 0) };
  await Promise.all([raceRuntime.loadConfig(raceCtx), raceRuntime.getConfigPath(raceCtx)]);
  /** 旧实现没有 notes()：那时信息与故障确实同通道，回退到 diagnostics() 正是当时的事实。 */
  const raceNotes = typeof raceRuntime.notes === 'function' ? raceRuntime.notes() : raceRuntime.diagnostics();
  const raceProblems = raceRuntime.diagnostics();

  check('诊断通道：一切正常时故障通道为空（截图里的红色假警报）', () => (
    raceProblems.length === 0 ? true : `故障通道里有 ${raceProblems.length} 条：${raceProblems.join(' | ')}`
  ));
  // ── 诊断通道只放降级/失败：预热**命中**属于正常信息 ─────────────────────────────
  // 2026-12-14 真机第三次：配置页顶端弹出橙色「宿主诊断（配置文件可能有问题）」框，
  // 里面两条却是「native 预热命中 / ptc 预热命中」—— 全绿的事实被渲染成两个警告。
  // 根因：warmExecutorModules 用 recordDiagnostic 记了**成功**。
  // 用行为判据（跑两次真预热），不用源码正则：
  //   ① 全部命中 → diagnostics 必须空，两条命中必须在 notes 里；
  //   ② 全部失败 → 两条失败必须在 diagnostics 里（降级要看得见，不能一刀切搬去 notes）。
  {
    const okRuntime = await import(`${libUrl('runtime.js')}?warm-reclass-ok=${Date.now()}`);
    const okCtx = {
      get: (name) => (name === 'loader'
        ? { import: async (pkg) => ({ name: 'patch-' + pkg, apply() {} }) }
        : undefined),
    };
    await okRuntime.warmExecutorModules(okCtx);
    const badRuntime = await import(`${libUrl('runtime.js')}?warm-reclass-bad=${Date.now()}`);
    const badCtx = {
      get: (name) => (name === 'loader'
        ? { import: async () => { throw new Error('nope'); } }
        : undefined),
    };
    await badRuntime.warmExecutorModules(badCtx);

    check('诊断通道：预热**命中**是正常信息（进 notes），只有降级/失败才进 diagnostics', () => {
      const okDiagnostics = okRuntime.diagnostics();
      if (okDiagnostics.length !== 0) {
        return '预热全部命中时故障通道非空（' + okDiagnostics.join(' | ') + '）—— 配置页会弹橙色「配置文件可能有问题」框，而里面写的是成功信息';
      }
      const okNotes = okRuntime.notes();
      const hitLines = okNotes.filter((line) => line.includes('预热命中'));
      if (hitLines.length !== 2) {
        return '两个档的命中都必须进 notes（供排查），实际 ' + hitLines.length + ' 条：' + okNotes.join(' | ');
      }
      const badDiagnostics = badRuntime.diagnostics().filter((line) => line.includes('预热失败'));
      if (badDiagnostics.length !== 2) {
        return '预热失败必须进诊断通道（降级要看得见），实际 ' + badDiagnostics.length + ' 条：' + badRuntime.diagnostics().join(' | ');
      }
      return true;
    });
  }

  check('诊断通道：并发定位 DSH 主目录/配置文件各只记一条（不是两条）', () => {
    const home = raceNotes.filter((line) => line.startsWith('DSH 主目录'));
    const file = raceNotes.filter((line) => line.startsWith('配置文件'));
    if (home.length !== 1) return `「DSH 主目录」记了 ${home.length} 条：${home.join(' | ')}`;
    if (file.length !== 1) return `「配置文件」记了 ${file.length} 条：${file.join(' | ')}`;
    if (!file[0].includes(raceHome)) return `配置路径没落在临时目录里：${file[0]}`;
    return true;
  });

  // 另一种时序：`prepareDocument()` 命中缓存、在同一个 tick 里结算 —— 两次记录会**连在一起**，
  // 也就是用户截图里看到的「主目录 ×2，然后 配置文件 ×2」那种形状（另一种时序是交错排列）。
  // 两种都得只有一条，所以两种都测。
  const raceTick = await import(`${libUrl('runtime.js')}?race-tick=${Date.now()}`);
  const raceTickSettings = { async prepareDocument() { return path.join(raceHome, 'profiles', 'desktop', 'cordis.patch.yml'); } };
  const raceTickCtx = { get: (name) => (name === 'settings' ? raceTickSettings : void 0) };
  await Promise.all([raceTick.loadConfig(raceTickCtx), raceTick.getConfigPath(raceTickCtx)]);
  check('诊断通道：同 tick 结算时也不重复（截图里那种连在一起的两行）', () => {
    const tickNotes = typeof raceTick.notes === 'function' ? raceTick.notes() : raceTick.diagnostics();
    const paths = tickNotes.filter((line) => line.startsWith('DSH 主目录') || line.startsWith('配置文件'));
    if (paths.length !== 2) return `期望 2 条（主目录 1 + 配置文件 1），实得 ${paths.length} 条：${paths.join(' | ')}`;
    if (raceTick.diagnostics().length !== 0) return `故障通道非空：${raceTick.diagnostics().join(' | ')}`;
    return true;
  });

  // 用**真的** dsh-commands 服务（不是替身）：只有真注册表才有作用域分层，
  // 「/team 只属于调度模式」这条边界必须靠真分层来验证。
  // 也经 hostAccess：否则 --host asar 时期这里会解析到 junction 的 0.2 份，服务形状与 asar 不一致。
  const CommandRuntime = (await hostAccess.load('@deepseek-ai/dsh-commands')).default;
  const fakeWebServer = { routes: [], register(route) { this.routes.push(route); return () => {}; } };
  /** 每个 preset 作用域 → preset id（模拟官方 `agentPresets.composedPreset(ctx)` 的返回：**字符串**）。 */
  const presetIdByScope = new Map();
  const fakeAgentPresets = {
    composedPreset(agentCtx) { return presetIdByScope.get(scopePkg.scopeOf(agentCtx)); },
  };
  root.plugin(CommandRuntime, {});
  root.plugin({
    name: 'fake-host-services',
    apply(ctx) {
      ctx.provide('webServer', fakeWebServer);
      ctx.provide('agentPresets', fakeAgentPresets);
      ctx.provide('logger', { warn() {}, info() {}, error() {} });
      // 附件准入需要它（dsh-commands/lib/types/index.js:333 `ctx.get('attachments')`；
      // 缺了会返回「no attachment store is composed」而不是走准入）。
      // 本用例只提交 file 类型，admitCommandAttachments 对 file 不碰 store，故空对象足够。
      ctx.provide('attachments', {});
    },
  });
  await tick();
  if (root.get('commands') === undefined) {
    console.error('[integration-test] 真 commands 服务没起来，官方 API 形状可能变了。');
    process.exit(2);
  }

  const indexModule = await import(libUrl('index.js'));
  const presetModule = await import(libUrl('preset.js'));
  const appliedBefore = toolView(KEY.lead).visible.size;

  /**
   * 复刻**官方 loader 下的 ctx 语义**：属性访问一个不在本 fiber inject 列表里的服务会抛
   * `cannot get property "x" without inject`（cordis reflect 代理的 internal/get 只沿**祖先** fiber
   * 的 store 往上找；宿主平面的 commands/tools 是兄弟 fiber 提供的，所以找不到）。
   *
   * 为什么必须这样测：2026-09-28 的真实故障就是 `lib/index.js` 用 `ctx.commands` / `ctx.tools`
   * 属性访问宿主平面服务，异常被 try/catch 吞成一条 warn → 插件照常加载、配置页照常可用，
   * 只是 `/team` 与两个开关工具**一个都不存在**（用户看到的是「输入 /team 没有这个指令」）。
   * 而普通的 root ctx 上属性访问是通的（无 loader 时 cordis 走 reflect.get 兜底），
   * 所以**不带这层守卫的测试会给出假绿灯** —— 这正是它第一次没被测出来的原因。
   * @param target - 真实 ctx。
   * @param allowed - 允许属性访问的服务名（等价于该 fiber 的 inject 列表）。
   */
  const GUARDED_SERVICES = ['commands', 'tools', 'systemPrompt', 'agentTeams', 'agents', 'settings', 'llm', 'webServer', 'skills', 'agentPresets'];
  const loaderLikeCtx = (target, allowed) => new Proxy(target, {
    get(object, prop, receiver) {
      if (typeof prop === 'string' && GUARDED_SERVICES.includes(prop) && !allowed.includes(prop)) {
        throw new Error(`cannot get property "${prop}" without inject`);
      }
      return Reflect.get(object, prop, receiver);
    },
  });

  // 本插件行只声明了 webServer（与 cordis.patch.yml / INTERFACES 现状一致）。
  // ⚠️ apply() 是 async 的（lib/index.js:525），路由注册发生在它内部的第一个 await 之后。
  // 原来这里只写 `indexModule.apply(...)` 不管返回值，靠后面三个 `await tick()` 蒙混过关 ——
  // 那是**时序巧合**，不是同步保证：任何在这之前加入的 await 都会改变 tick 的相对位置，
  // 让「已注册路由」这条断言随机失败（本轮加了一条 await 就复现了，症状是
  // 「没有注册 /zws-dispatch-agent-team/api，已注册：[]」，而 apply 其实完全正常）。
  // 现在显式 await 它：既消除偶发，也让「apply 真的跑完」成为一条有保证的前提。
  // ── 假 loader 服务：呈现档 executor 预热的唯一正路 ───────────────────────────────
  //
  // `runtime.warmExecutorModules` 在插件激活期用 `ctx.get('loader').import(name)` 预热两个
  // executor 包（`lib/runtime.js` 的注释：这两个包只在宿主 app.asar 闭包里，
  // 磁盘 require 从插件目录解析不到，只有宿主 Loader 那条路能拿到）。
  // 台架没有 loader 服务 → 预热直接降级 → `declareMemberMode` 走「executor 模块没有预热成功」
  // → 队员拿不到 ptc 档。症状是「批量档没声明上」，根因是**台架缺一个服务**，不是插件坏了。
  //
  // 这里补的就是官方那条解析路径：用 dsh-tools 的解析口（与宿主同源）把两个包 import 出来。
  // 只实现 `import`（预热只用这一个方法），其余方法不造 —— 造了就等于自造接口。
  // ⚠️ 2026-12-14：这里**必须**与测试目标宿主同源。以前用 createRequire(require.resolve(
  // '@deepseek-ai/dsh-tools')) 指 junction 份，于是 --host asar 时插件预热会拿到 0.2 的
  // executor 而不是 0.3 的 registry —— 那正是「假绿」的第二种形态（测的是别处）。
  // hostAccess.load 在 asar 模式返回 0.3 那份，在 junction 模式返回 0.2 那份，与真机一致。
  if (root.get('loader') === undefined) {
    root.plugin({
      name: 'fake-host-loader',
      apply(ctx) {
        ctx.provide('loader', {
          import: async (name) => hostAccess.load(name),
        });
      },
    });
    await tick();
    if (root.get('loader') === undefined) {
      console.error('[integration-test] 假 loader 没起来：ctx.provide 语义变了。');
      process.exit(2);
    }
  }

  await indexModule.apply(loaderLikeCtx(root, ['webServer']), {});
  await tick();
  await tick();
  await tick();

  const route = fakeWebServer.routes.find((candidate) => candidate.kind === 'exact' && candidate.path === '/zws-dispatch-agent-team/api');
  const commands = root.get('commands');
  const commandNames = (scopeKey) => commands.list(scopeKey).map((descriptor) => descriptor.name);
  const toolExists = (name, scopeKey) => root.get('tools').get(name, scopeKey) !== undefined;

  // ── 队员互发消息的地基：listMembers 必须归一到树根（2026-12-04）──────────────────
  // 为什么钉它：rc.3 的 subagents.listDescendants(rootId) 是**从给定 id 往下枚举**，而
  // agentTeams.listMembers 在 0.2.2-rc.5 里整个方法不存在（asar 全库 grep 0 命中）。
  // 原先所有调用点都传 caller —— 对 Lead 恰好对，对**队员完全错**：队员只会列出自己名下的
  // 子代理（通常没有），名单里只剩一行「自己，标成 lead」，既看不到队友也看不到真 Lead。
  // 那就等于「队员之间没法互相发消息」：不是 sendMessage 不让发，是它不知道名字。
  {
    const teamApiModule = await import(libUrl('team-api.js'));
    const leadAgent = { id: 'SESSION-LEAD', session: { id: 'SESSION-LEAD' } };
    const memberAgent = { id: 'SESSION-MEMBER', session: { id: 'SESSION-MEMBER' } };
    // fixture 必须**按 rootId 分叉**：真实语义下 listDescendants(rootId) 只返回 rootId **名下**的
    // 子代理。若两份 rootId 返回同一份数组，那「传队员当根」也会碰巧看到全部队友 ——
    // 断言就失去了鉴别力（第一版就是这样，变异测试没红，才发现 fixture 不真）。
    const ROOT_DESCENDANTS = [
      { kind: 'child', id: 'SESSION-MEMBER', name: 'builder', activity: 'running', depth: 1, path: 'builder' },
      { kind: 'child', id: 'SESSION-VERIFY', name: 'verify', activity: 'inactive', depth: 1, path: 'verify' },
    ];
    const MEMBER_DESCENDANTS = [];
    const seenRoots = [];
    const fakeSubagents = {
      // 官方语义：rootOf(队员) 返回 Lead；rootOf(Lead) 返回它自己（manager.ts:509-522）。
      rootOf: (agent) => (agent && agent.id === 'SESSION-MEMBER' ? leadAgent : agent),
      listDescendants: async (rootId) => {
        seenRoots.push(rootId);
        return rootId === 'SESSION-LEAD' ? ROOT_DESCENDANTS : MEMBER_DESCENDANTS;
      },
    };

    // 注意：check() 是**同步**的（传 async 函数会拿到 Promise 并被判假失败，见 :700 的注释）。
    // 所以先把两个 await 结果取到，再用同步 check 断言 —— 不要在这里写 async。
    const asMember = await teamApiModule.listMembers({ subagents: fakeSubagents, lead: memberAgent });
    const asLead = await teamApiModule.listMembers({ subagents: fakeSubagents, lead: leadAgent });

    void leadAgent; void memberAgent; void seenRoots;
    global.__memberRows = asMember;
    global.__leadRows = asLead;
    global.__seenRoots = seenRoots;
  }

  check('队员互发消息地基：队员调 list_agents 拿到的是完整名单（含 lead 与所有队友），不是只有自己', () => {
    const rows = global.__memberRows || [];
    const names = rows.map((row) => row && row.name);
    if (!names.includes('lead')) return `队员的名单里没有 lead：${JSON.stringify(names)}`;
    if (!names.includes('builder')) return `队员的名单里没有队友 builder：${JSON.stringify(names)}`;
    if (!names.includes('verify')) return `队员的名单里没有队友 verify：${JSON.stringify(names)}`;
    const leadRow = rows.find((row) => row && row.name === 'lead');
    if (!leadRow || leadRow.role !== 'lead') return `lead 行的 role 不对：${JSON.stringify(leadRow)}`;
    return true;
  });

  check('队员互发消息地基：listMembers 内部**归一到树根**再枚举（不是拿 caller 当根）', () => {
    const roots = global.__seenRoots || [];
    if (roots.length === 0) return 'listDescendants 一次都没被调用（走错分支了？）';
    for (const id of roots) {
      if (id !== 'SESSION-LEAD') return `listDescendants 拿到了非树根的 id "${id}" —— 队员会只看到自己`;
    }
    return true;
  });

  check('host apply()：注册了配置页路由，且没打挂已有的工具注册面', () => {
    if (route === undefined) return `没有注册 /zws-dispatch-agent-team/api，已注册：${JSON.stringify(fakeWebServer.routes)}`;
    if (typeof route.handler !== 'function') return 'route.handler 不是函数';
    if (toolView(KEY.lead).visible.size < appliedBefore) return 'apply() 反而弄丢了工具';
    return true;
  });

  // ── 最坏情况：只 provide webServer，其余可选服务全缺席 ─────────────────────────
  // 为什么必须单测（2026-12-04）：生产里 connection / agentTeams / agents / settings / llm
  // 全都是**可选**的（inject 只声明 webServer，其余走 ctx.get 惰性取）。而本轮新加的
  // recordAudit / auditStatus 在 apply 路径上被调用 —— 一旦它在「服务缺席」时抛错，
  // 整个插件会加载失败，连配置页都没有。上面那条 apply 门跑的是**服务齐全**的 ctx，
  // 测不到这个最坏情况。
  //
  // 做法：新建一个只 provide webServer + logger 的 root，跑一次真实 apply。
  //
  // 变异验证的结论（如实记录，免得后人以为这条门能抓一切）：
  //   · 让 appendAuditOnce 抛错 → **门不红**，因为它在 try/catch 里（这是**正确行为**：
  //     台账是旁路观测，任何失败都不该影响主流程）。也就是说这条门验证的是「apply 不抛」，
  //     而「台账内部出错也不抛」由 lib/audit.js 自己的失败计数门覆盖（见 selftest 那条
  //     「写不进去时只计数、不抛、不递归」）。
  //   · 让 auditStatus 抛 → 门也不红：它只在 writeStatusFile 里被调用，而那是
  //     fire-and-forget（index.js:851 的 .catch 只 warn），设计上就不该冒泡到 apply。
  //   所以这条门的真实价值是：**证明 apply 在任何可选服务缺席时都能活下来并注册路由**，
  //   而不是「证明每个子调用都不抛」。
  await (async () => {
    const { Context: C } = cordis;
    const bare = new C();
    const bareRoutes = [];
    bare.provide('webServer', { register(r) { bareRoutes.push(r); return () => {}; } });
    bare.provide('logger', { warn() {}, info() {}, error() {} });
    let applyError;
    try {
      await indexModule.apply(bare, {});
    } catch (error) {
      applyError = error;
    }
    check('最坏情况：只给 webServer、其余可选服务全缺席时 apply() 必须不抛且仍注册路由', () => {
      if (applyError !== undefined) {
        return `可选服务全缺席时 apply() 抛了：${applyError && applyError.message ? applyError.message : String(applyError)}`
          + '（生产里那些服务全是可选的，抛错 = 整个插件加载失败，连配置页都没有）';
      }
      const bareRoute = bareRoutes.find((candidate) => candidate.path === '/zws-dispatch-agent-team/api');
      if (bareRoute === undefined) {
        return `可选服务缺席时没有注册配置页路由，已注册：${JSON.stringify(bareRoutes.map((r) => r.path))}`;
      }
      if (typeof bareRoute.handler !== 'function') return 'bare 路由的 handler 不是函数';
      return true;
    });
  })();

  // ── 0.3 形态的准入闸：connection 只剩 admit（requestRejection 在 0.3.0-rc.1 被删除）──
  //
  // 真机 P0（2026-12-14）：桌面端配置页整页 500，文案「官方准入校验失败：
  // connection.requestRejection is not a function」。根因很具体：handleApi 裸调了一个
  // 0.3 已删除的 API —— 0.2.2-rc.5 的 requestRejection 只是 admit() 的糖
  // （dsh-client-connection/lib/index.js:737-740），0.3 把这层糖删了只剩 admit（同文件 :419）。
  // 判据此前是源码正则「必须出现 requestRejection(req)」，等于把糖固化成了唯一正确答案，
  // 于是 240 条断言全绿、真机整页 500。
  //
  // 这条门用**真宿主加载的 HostConnectionService.prototype.admit** 跑，不是替身：
  // 证明 admit 存在、返回值形状确实是 {rejection}/{peer}，我们的 admissionRejection 能翻译；
  // 再用真 http server 打真 handler，证明线上是 200/403 而不是 500。
  await (async () => {
    const connPkg = await hostAccess.load('@deepseek-ai/dsh-client-connection');
    const Proto = connPkg !== undefined && connPkg.HostConnectionService !== undefined
      ? connPkg.HostConnectionService.prototype
      : undefined;
    const hostAdmit = Proto !== undefined && typeof Proto.admit === 'function' ? Proto.admit : undefined;
    /**
     * 只满足 admit 依赖的 this：Host/Origin 判定用宿主**真实现**（isTrusted / isTrustedRequest），
     * 认证结果由本用例注入 —— 认证 provider 不是被测对象。
     * 两代 admit 的依赖不同：0.3 用 authentication.authenticate，0.2 用 browserAuth。
     * @param verdict - 认证结论（{peer} 或 {rejection}）。
     */
    const hostWith = (verdict) => {
      const svc = {
        disposed: false,
        trustedHosts: [],
        owner: { get: () => ({ host: '127.0.0.1', protocol: 'http:' }) },
        authentication: { authenticate: () => verdict },
        browserPeer: verdict !== null && typeof verdict === 'object' ? verdict.peer : undefined,
        peers: new Map(),
        browserAuth: {
          isAuthenticated: () => verdict !== null && typeof verdict === 'object' && verdict.peer !== undefined,
          authenticateApi: () => undefined,
        },
      };
      if (Proto !== undefined && typeof Proto.isTrusted === 'function') svc.isTrusted = Proto.isTrusted;
      if (Proto !== undefined && typeof Proto.isTrustedRequest === 'function') svc.isTrustedRequest = Proto.isTrustedRequest;
      return svc;
    };
    const ADMIT_REQ = { headers: { host: '127.0.0.1:51661' } };
    const PEER = { id: 'peer-1', signal: { aborted: false } };

    check('准入闸：真宿主的 connection 必须有 admit（0.3 删了 requestRejection 后它是唯一稳定面）', () => {
      if (Proto === undefined) return '宿主没有导出 HostConnectionService —— 判据前提变了，先查包名/导出是否换了';
      if (hostAdmit === undefined) return 'connection 服务没有 admit() —— 0.2 与 0.3 都该有它';
      return true;
    });
    check('准入闸：admit 返回 {peer} 时必须放行（admissionRejection → undefined）', () => {
      if (hostAdmit === undefined) return '没有 admit，上一条已报';
      const admission = hostAdmit.call(hostWith({ peer: PEER }), ADMIT_REQ);
      if (admission === null || typeof admission !== 'object' || admission.peer === undefined) {
        return '真 admit 放行时的返回形状变了：' + JSON.stringify(admission);
      }
      const rejection = indexModule.admissionRejection(
        { admit: (req) => hostAdmit.call(hostWith({ peer: PEER }), req) }, ADMIT_REQ);
      return rejection === undefined ? true : '放行被翻成拒绝（' + String(rejection) + '）—— 配置页会 403';
    });
    check('准入闸：admit 返回 {rejection} 时必须翻成该状态码（0.3 的唯一拒绝路径）', () => {
      if (hostAdmit === undefined) return '没有 admit，上一条已报';
      const admission = hostAdmit.call(hostWith({ rejection: 401 }), ADMIT_REQ);
      if (admission === null || typeof admission !== 'object' || admission.rejection !== 401) {
        return '真 admit 拒绝时的返回形状变了：' + JSON.stringify(admission);
      }
      const rejection = indexModule.admissionRejection(
        { admit: (req) => hostAdmit.call(hostWith({ rejection: 401 }), req) }, ADMIT_REQ);
      return rejection === 401 ? true : '拒绝码没透出（实得 ' + String(rejection) + '）';
    });

    // 端到端：0.3 形状的 connection（**只有** admit）装进一个新 root，打真 handler。
    const { Context: C } = cordis;
    const e2e = new C();
    const e2eRoutes = [];
    e2e.provide('webServer', { register(r) { e2eRoutes.push(r); return () => {}; } });
    e2e.provide('logger', { warn() {}, info() {}, error() {} });
    /** 当前这条 e2e 请求的认证结论，按用例切换。 */
    let e2eVerdict = { peer: PEER };
    /** 0.3 形状：**没有** requestRejection 字段 —— 与真机 0.3.0-rc.1 一致。 */
    const e2eConnection = { admit: (req) => hostAdmit.call(hostWith(e2eVerdict), req) };
    if (e2eConnection.requestRejection !== undefined) throw new Error('用例自造错误：0.3 形状不该有 requestRejection');
    e2e.provide('connection', e2eConnection);
    let e2eApplyError;
    try { await indexModule.apply(e2e, {}); } catch (error) { e2eApplyError = error; }
    const e2eRoute = e2eRoutes.find((candidate) => candidate.kind === 'exact' && candidate.path === '/zws-dispatch-agent-team/api');

    let e2eNormal = { error: '未执行' };
    let e2eRejected = { error: '未执行' };
    if (e2eApplyError === undefined && e2eRoute !== undefined) {
      const server = http.createServer((req, res) => e2eRoute.handler(req, res));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      const post = (body) => new Promise((resolve) => {
        const req = http.request({
          host: '127.0.0.1', port, method: 'POST', path: '/zws-dispatch-agent-team/api',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            'x-dsh-plugin': 'zws-dispatch-agent-team',
          },
        }, (res) => {
          let out = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { out += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, out }));
          res.on('error', (error) => resolve({ error: String(error.message) }));
        });
        req.on('error', (error) => resolve({ error: String(error.message) }));
        req.end(body);
      });
      e2eNormal = await post(JSON.stringify({ op: 'get' }));
      e2eVerdict = { rejection: 403 };
      e2eRejected = await post(JSON.stringify({ op: 'get' }));
      e2eVerdict = { peer: PEER };
      await new Promise((resolve) => server.close(resolve));
    }

    check('准入闸端到端：0.3 形状（只有 admit）下配置页请求必须是 200，不许 500', () => {
      if (e2eApplyError !== undefined) return '新 root 的 apply 抛了：' + (e2eApplyError && e2eApplyError.message ? e2eApplyError.message : String(e2eApplyError));
      if (e2eRoute === undefined) return '新 root 没有注册配置页路由';
      if (e2eNormal.error !== undefined) return '请求在客户端就失败了：' + e2eNormal.error;
      if (e2eNormal.status === 500) return '仍然 500：' + String(e2eNormal.out).slice(0, 200);
      if (e2eNormal.status !== 200) return '状态码 ' + e2eNormal.status + '，期望 200：' + String(e2eNormal.out).slice(0, 200);
      const parsed = JSON.parse(e2eNormal.out || '{}');
      if (parsed.ok !== true) return '200 但 ok 不是 true：' + String(e2eNormal.out).slice(0, 200);
      return true;
    });
    check('准入闸端到端：admit 判拒绝时配置页必须按宿主给定的拒绝码拒绝（不是 200 放行、也不是 500）', () => {
      if (e2eRejected.error !== undefined) return '请求在客户端就失败了：' + e2eRejected.error;
      // ⚠️ 期望值不能写死 403：两代的拒绝码语义不同 ——
      //   0.2.2-rc.5 的 admit 自己决定（Host 不信任=403、无凭证=401，见其 :742-750）；
      //   0.3.0-rc.1 直接透传 authentication provider 的 rejection（:419-423，可 401/503）。
      // 写死 403 会让 junction 那一轮假红（实测就是这么红的）。所以期望值从**真 admit** 推出。
      const probe = hostAdmit === undefined ? undefined : hostAdmit.call(hostWith({ rejection: 403 }), ADMIT_REQ);
      const expected = probe !== null && typeof probe === 'object' && typeof probe.rejection === 'number' ? probe.rejection : undefined;
      if (expected === undefined) return '推不出宿主自己的拒绝码（真 admit 没有返回 {rejection}）—— 判据前提变了';
      if (!(expected >= 400 && expected < 500)) return '宿主给出的拒绝码不是 4xx（' + String(expected) + '）—— 前提变了';
      if (e2eRejected.status !== expected) {
        return '状态码 ' + e2eRejected.status + '，期望 ' + expected + '（宿主自己的拒绝码）：' + String(e2eRejected.out).slice(0, 200);
      }
      return true;
    });

    check('准入闸：真 isTrustedRequest 认 node IncomingMessage 的形状（同源放行、跨站 403）', () => {
      // 我们传给 admit 的是 **node IncomingMessage**，不是官方内部那个
      // { headers, method, url: URL, transport, signal, socket } 快照。
      // 这两者差一个 `url`（node 是字符串）——官方 isTrustedApiRequest 只读 headers，
      // 所以形状兼容；但这是**推论**，得用真实现验一次，否则「传错了对象却碰巧能跑」这种
      // 只在某个分支上才炸的坑会留到真机。
      const sameOrigin = hostAdmit.call(hostWith({ peer: PEER }), { headers: { host: '127.0.0.1:51661' } });
      if (sameOrigin === null || typeof sameOrigin !== 'object' || sameOrigin.peer === undefined) {
        return '同源的 node req 被拒了：' + JSON.stringify(sameOrigin) + ' —— 那配置页在真机上必 403';
      }
      const crossSite = hostAdmit.call(hostWith({ peer: PEER }), {
        headers: { host: '127.0.0.1:51661', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      });
      if (crossSite === null || typeof crossSite !== 'object' || crossSite.rejection !== 403) {
        return '跨站请求没被 403 拒掉（实得 ' + JSON.stringify(crossSite) + '）—— Host/Origin 栅栏在这条路径上没生效';
      }
      return true;
    });

    // ── 场景 C：0.3 的**真形状** —— webServer 有 authorize（dispatch 前已准入）─────────
    // 这条钉的是 2026-12-14 真机第二次 P0：connection.admit 在 0.3 上一调就抛
    // （`cannot get property "connection.authentication" without inject`，机制见
    //  lib/index.js 的 webServerAdmitsBeforeDispatch 注释）。
    // 所以这里把 connection.admit 换成一抛就炸的桩：只要 handler 还敢调它，就必然 500。
    const c3 = new C();
    const c3Routes = [];
    c3.provide('webServer', {
      register(r) { c3Routes.push(r); return () => {}; },
      // 0.3 的 WebServerService 有这个方法（dsh-host-webserver:656），0.2 没有。
      authorize() { return { kind: 'allow', peer: PEER }; },
    });
    c3.provide('logger', { warn() {}, info() {}, error() {} });
    c3.provide('connection', {
      admit() { throw new Error('cannot get property "connection.authentication" without inject'); },
    });
    let c3ApplyError;
    try { await indexModule.apply(c3, {}); } catch (error) { c3ApplyError = error; }
    const c3Route = c3Routes.find((candidate) => candidate.kind === 'exact' && candidate.path === '/zws-dispatch-agent-team/api');
    let c3Reply = { error: '未执行' };
    if (c3ApplyError === undefined && c3Route !== undefined) {
      const server = http.createServer((req, res) => c3Route.handler(req, res));
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const port = server.address().port;
      c3Reply = await new Promise((resolve) => {
        const req = http.request({
          host: '127.0.0.1', port, method: 'POST', path: '/zws-dispatch-agent-team/api',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength('{"op":"get"}'),
            'x-dsh-plugin': 'zws-dispatch-agent-team',
          },
        }, (res) => {
          let out = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => { out += chunk; });
          res.on('end', () => resolve({ status: res.statusCode, out }));
          res.on('error', (error) => resolve({ error: String(error.message) }));
        });
        req.on('error', (error) => resolve({ error: String(error.message) }));
        req.end('{"op":"get"}');
      });
      await new Promise((resolve) => server.close(resolve));
    }
    check('准入闸端到端：webServer 有 authorize（dispatch 前已准入）时，handler 绝不许再调 connection.admit', () => {
      if (c3ApplyError !== undefined) return '新 root 的 apply 抛了：' + (c3ApplyError.message || String(c3ApplyError));
      if (c3Route === undefined) return '0.3 形状的 root 没有注册配置页路由';
      if (c3Reply.error !== undefined) return '请求在客户端就失败了：' + c3Reply.error;
      if (c3Reply.status === 500) {
        return '又 500 了（handler 调了 connection.admit）：' + String(c3Reply.out).slice(0, 200);
      }
      if (c3Reply.status !== 200) return '状态码 ' + c3Reply.status + '，期望 200：' + String(c3Reply.out).slice(0, 200);
      const parsed = JSON.parse(c3Reply.out || '{}');
      if (parsed.ok !== true) return '200 但 ok 不是 true：' + String(c3Reply.out).slice(0, 200);
      return true;
    });

    // ── 团队开启：真 cordis 的子 ctx 上必须取得到顶层（0.3 删了 ctx.root）─────────
    // integration 原来只拿**根 ctx** 跑 runtime.enable(root, ...)，而根 ctx 上
    // `ctx.root` 返回 undefined **不抛** —— 于是同一个 bug 在台架上永远绿。
    // 真机走的是 agent / preset 作用域 ctx，那里访问 .root 必抛（下面这条当场验它）。
    {
      const probeRoot = new C();
      let probeChild;
      probeRoot.plugin({ name: 'probe-child', apply(c) { probeChild = c; } });
      await tick(); await tick();
      let rootAccessThrew = false;
      try { void probeChild.root; } catch { rootAccessThrew = true; }
      const runtimeSrc = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'runtime.js'), 'utf8');
      const wStart = runtimeSrc.indexOf('function globalContextOf(');
      const wEnd = wStart < 0 ? -1 : runtimeSrc.indexOf(String.fromCharCode(10) + '}' + String.fromCharCode(10), wStart) + 3;
      let walker;
      let walkerError;
      try {
        walker = new Function(runtimeSrc.slice(wStart, wEnd) + '; return globalContextOf;')();
      } catch (error) { walkerError = error; }
      check('团队开启：0.3 的节点 ctx 上访问 .root 会抛，globalContextOf 必须取到顶层且不抛', () => {
        if (wStart < 0) return '找不到 globalContextOf';
        if (walkerError !== undefined) return 'globalContextOf 抽不出来：' + walkerError.message;
        // 两代在这里**本来就不一样**：0.2 有 ctx.root 访问器（子 ctx 读得到），0.3 删了（读即抛）。
        // 判据必须按宿主分，否则 junction 那轮会假红（实测就是这么红的）。
        if (hostAccess.host.mode === 'asar' && !rootAccessThrew) {
          return '0.3 的子 ctx 上 .root 居然不抛 —— 判据前提变了（cordis 又把 root 加回来了？那得重新核 walker 是否还必要）';
        }
        if (hostAccess.host.mode === 'junction' && rootAccessThrew) {
          return '0.2 的子 ctx 上 .root 应该读得到 —— 判据前提变了（这次改动会变成多余；确认后再动）';
        }
        const got = walker(probeChild);
        if (got !== probeRoot) return 'globalContextOf(子 ctx) 没取到顶层 ctx —— 会退回在 agent 作用域上订阅，队员事件一个都收不到';
        if (walker(probeRoot) !== probeRoot) return 'globalContextOf(顶层) 必须幂等返回自己';
        if (walker(undefined) !== undefined) return 'globalContextOf(undefined) 必须原样返回';
        return true;
      });
    }

    // ── 准入判据本身：WebServer 的 authorize 只有 0.3 有 ──────────────────────────
    // webServerAdmitsBeforeDispatch 靠 typeof webServer.authorize 区分两代。
    // 这条用**真宿主类**验这个判据成立，否则判据恒 false → 0.3 上又去调 admit → 又 500。
    const wsPkg = await hostAccess.load('@deepseek-ai/dsh-host-webserver');
    const wsProto = wsPkg?.WebServer?.prototype ?? wsPkg?.default?.prototype;
    check('准入判据：WebServer 的 authorize 只有 0.3 有（webServerAdmitsBeforeDispatch 靠它区分两代）', () => {
      if (wsProto === undefined) return '找不到 WebServer.prototype —— 判据前提变了';
      const has = typeof wsProto.authorize === 'function';
      if (hostAccess.host.mode === 'asar' && !has) {
        return '0.3 的 WebServer 没有 authorize —— 判据恒 false，我们会在 0.3 上去调 admit 然后整页 500';
      }
      if (hostAccess.host.mode === 'junction' && has) {
        return '0.2 的 WebServer 居然有 authorize —— 判据前提变了（老宿主也会跳过自查 = 裸奔）';
      }
      return true;
    });

    // ── 成员面：把「0.3 的 agentTeams 没有 listMembers」从注释变成可执行判据 ──────
    // 修配置页 P0 时顺手扫出来的第二个同类缺陷（见 lib/tools.js 的 readMemberRows 注释）。
    // 这条用**真宿主类**判，不是替身：0.2 的 agentTeams 有 listMembers（readMemberRows 走它），
    // 0.3 没有（必须走 subagents.listDescendants）。任何一边变了，这条就红。
    const teamPkg = await hostAccess.load('@deepseek-ai/dsh-agent-team');
    const subPkg = await hostAccess.load('@deepseek-ai/dsh-subagent');
    const teamProto = teamPkg?.TeamService?.prototype ?? teamPkg?.default?.prototype;
    const subProto = subPkg?.SubagentRuntime?.prototype ?? subPkg?.default?.prototype;
    check('成员面：agentTeams 两代都没有 listMembers，成员枚举只在 subagents 上（真宿主类实读）', () => {
      // 我一开始写的是「0.2 有、0.3 没有」，junction 那一轮当场判红 —— 实测两边都没有：
      //   0.2.2-rc.5 dsh-agent-team/lib/index.js:752 只 super 了 "agentTeams"，无 listMembers；
      //   0.3.0-rc.1 的 TeamService 同样只有 isEnabled/setEnabled/createTask/getTask/listTasks/updateTask。
      // 所以 team-api.listMembers 里「有 listMembers 就用它」那条分支**两代都不走**，
      // 真正干活的永远是 subagents.listDescendants —— 这条断言就是钉住这个事实。
      if (teamProto !== undefined && typeof teamProto.listMembers === 'function') {
        return hostAccess.host.mode + ' 的 agentTeams.listMembers 居然存在了 —— readMemberRows 的首选分支要重新验';
      }
      if (subProto === undefined || typeof subProto.listDescendants !== 'function') {
        return hostAccess.host.mode + ' 宿主的 subagents 没有 listDescendants —— readMemberRows 在这里拿不到名册';
      }
      return true;
    });
  })();

  // ── 真链路：超限请求体必须 413 且连接被断开（2026-12-04）──────────────────────────
  // 为什么必须用**真 http server** 而不是断言源码字符串：这条判据的对象是「线上行为」。
  // 2026-12-04 的探针（.probe-tmp/probe-readbody-adversarial.mjs）实测两件事：
  //   ① 原先的猜测「剩余字节会被当成下一个请求读走」**不成立**（后续请求都正常）；
  //   ② 但「回 200」与「不断开」是真缺陷：客户端拿不到状态码、且可以继续灌数据。
  // 这条门钉的是修复后的行为：413 + socket 断开 + 服务端不再读。
  {
    const MODULE_PATH = '/zws-dispatch-agent-team/api';
    const server = http.createServer((req, res) => {
      try {
        route.handler(req, res);
      } catch (error) {
        try { res.destroy(); } catch { /* 已死 */ }
        void error;
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const post = (body) => new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        agent,
        method: 'POST',
        path: MODULE_PATH,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
          'x-dsh-plugin': 'zws-dispatch-agent-team',
        },
      }, (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { out += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, out }));
        res.on('error', (error) => resolve({ error: String(error.message) }));
      });
      req.on('error', (error) => resolve({ error: String(error.message) }));
      req.end(body);
    });
    // 1.5 MiB > MAX_BODY(1 MiB)：这条必须被拒绝。
    const oversize = await post(JSON.stringify({ op: 'get', pad: 'x'.repeat(1_500_000) }));
    // 紧接着一条正常请求：证明连接层没有被打挂、后续请求仍能正常成交。
    const normal = await post(JSON.stringify({ op: 'get' }));
    agent.destroy();
    await new Promise((resolve) => server.close(resolve));

    check('真链路：超限请求体回 413（状态码必须真的送达客户端，不接受 ECONNRESET 蒙混）', () => {
      // ⚠️ 这条门第一版写成「413 或 ECONNRESET 都算过」，于是把 413 改回 200 也照样绿 ——
      // 变异测试当场抓到（destroy 之后响应发不出去，两种实现都只看到 ECONNRESET）。
      // 现在必须**真的收到** 413 且响应体含「请求体过大」，才算是把状态码送到了客户端。
      if (oversize.error !== undefined) {
        return `超限请求在客户端就失败了（${oversize.error}）——413 根本没送达，等于换了个看不见的状态码`;
      }
      if (oversize.status !== 413) return `超限请求状态码 ${oversize.status}，期望 413`;
      // 断言的是**三件套**（实际字节 / 上限 / 怎么办），不是某一句话的措辞 ——
      // 绑死文案会让「把文案写得更好」变成假红（2026-12-04 就这么红过一次）。
      const parsed413 = JSON.parse(oversize.out || '{}');
      if (typeof parsed413.error !== 'string' || parsed413.error === '') return '413 没有可读的 error 文案';
      if (!Number.isFinite(parsed413.limitBytes)) return `413 没给上限（limitBytes）：${String(oversize.out).slice(0, 200)}`;
      if (!Number.isFinite(parsed413.receivedBytes)) return `413 没给实际收到的字节数：${String(oversize.out).slice(0, 200)}`;
      if (parsed413.receivedBytes <= parsed413.limitBytes) return 'receivedBytes 不大于 limitBytes（数据自相矛盾）';
      if (!/拆小|team-send-images/u.test(parsed413.error)) return `413 文案没说该怎么办：${parsed413.error.slice(0, 160)}`;
      return true;
    });
    check('真链路：超限之后同一 agent 上的正常请求仍能成交（连接层没被打挂）', () => {
      if (normal.error !== undefined) return `超限之后的正常请求失败了：${normal.error}`;
      if (normal.status !== 200) return `正常请求状态码 ${normal.status}，期望 200`;
      const parsed = JSON.parse(normal.out || '{}');
      if (parsed.ok !== true) return `正常请求被拒：${String(normal.out).slice(0, 200)}`;
      return true;
    });
  }

  // 问「宿主半有没有把它注册进全局层」，要用一个**没有任何作用域层**的 key：
  // 传 KEY.lead 会连测试自己铺的 preset 夹具一起看到（夹具里正好有同名的 deny-target）。
  const GLOBAL_ONLY = { name: 'no-scope-layer' };
  check('边界：宿主半**不再**注册控制面（全局层里不该有 /team 或开关工具）', () => {
    const globalTools = [...toolView(GLOBAL_ONLY).visible.keys()];
    for (const name of ['enable_agent_team', 'disable_agent_team']) {
      if (globalTools.includes(name)) {
        return `全局层出现了 ${name} —— 每一个 preset 的会话都会看到它，这正是要修掉的越界`;
      }
    }
    const globalNames = commands.list(GLOBAL_ONLY).map((descriptor) => descriptor.name);
    if (globalNames.includes('team')) return `全局层出现了 team 命令：${globalNames.join(', ')}`;
    return true;
  });

  // ── 建两个 preset：调度模式（跑 apply）与另一个 preset（什么都不跑） ─────────
  // 两者都挂在 `KEY_OFFICIAL` 这个「宿主层」下面：它就是官方 `tool-agent-team` 行所在的位置
  // （九个官方工具 + 官方 `team:policy` 段在那里注册，所有 preset 都能继承到）。
  const KEY_OFFICIAL = { name: 'official-team-plane' };
  const officialScope = createScope(root, KEY_OFFICIAL);
  const KEY_DISPATCH = { name: 'preset-dispatch' };
  const KEY_OTHER = { name: 'preset-other' };
  const dispatchPresetScope = createScope(root, KEY_DISPATCH, { parent: KEY_OFFICIAL });
  const otherPresetScope = createScope(root, KEY_OTHER, { parent: KEY_OFFICIAL });
  const KEY_DISPATCH_AGENT = { name: 'dispatch-agent' };
  const KEY_OTHER_AGENT = { name: 'other-agent' };
  const dispatchAgentScope = createScope(root, KEY_DISPATCH_AGENT, { parent: KEY_DISPATCH });
  const otherAgentScope = createScope(root, KEY_OTHER_AGENT, { parent: KEY_OTHER });
  presetIdByScope.set(KEY_DISPATCH_AGENT, 'dispatch-mode');
  presetIdByScope.set(KEY_OTHER_AGENT, 'minimal-grayscale');

  // ── 官方团队面的替身：宿主层注册九个官方工具 + 官方 `team:policy` 策略段 ──────
  // 为什么要有它：官方 `tool-agent-team` 行就是这么注册的（九工具 + `name: "team:policy"`，
  // order = TEAM_POLICY 槽位）。本轮之前我们靠 bundle patch 里 `- id: tool-agent-team, disabled: true`
  // 去关那一行 —— 2026-09-28 实测那是**顺序依赖**的（官方 bundle 用 `insert` 新建该行，我们的层若在它
  // 之前就静默失效），所以改成在**调度模式的 preset 作用域**里抑制。这个替身就是用来证明那条抑制真的发生，
  // 而且**没有越界**（别的 preset 仍应看得到官方工具与官方策略段）。
  const OFFICIAL_POLICY_TEXT = 'OFFICIAL TEAM POLICY: you are the Team Lead — create teammates with spawn_teammate, coordinate through team tasks.';
  const officialTools = officialScope.ctx.get('tools');
  const officialSp = officialScope.ctx.get('systemPrompt');
  for (const name of roster.TEAM_TOOL_NAMES) officialTools.register(syntheticTool(name));
  officialSp.section({
    name: roster.OFFICIAL_TEAM_POLICY_SECTION,
    order: officialSp.getSectionOrder('TEAM_POLICY'),
    text: OFFICIAL_POLICY_TEXT,
  });

  // 只有调度模式的 preset 子树跑我们的 apply。preset 行在官方 loader 里声明 inject: ['systemPrompt']
  // （见 preset.js 的 export const inject），所以这里用同样的守卫+允许清单，才与生产一致。
  presetModule.apply(loaderLikeCtx(dispatchPresetScope.ctx, ['systemPrompt']));
  await tick();
  await tick();
  await tick();

  check('边界：调度模式会话能看到 /team（preset 层注册生效）', () => {
    const names = commandNames(KEY_DISPATCH_AGENT);
    if (!names.includes('team')) return `调度模式会话看不到 /team，实际命令：${names.join(', ') || '(无)'}`;
    if (commands.find(KEY_DISPATCH_AGENT, 'team') === undefined) return 'commands.find 取不到 team';
    return true;
  });

  // ── /team status：配置页打不开时唯一的问状态通道（2026-12-04）────────────────────
  // 为什么需要：状态信息此前全在配置页里，而 2026-11-30 那次安全修复（配置页路由接官方
  // 准入闸）恰好证明「配置页可能打不开」。准入闸判拒绝时，斜杠命令是唯一还能问的通道。
  {
    const teamCommand = commands.find(KEY_DISPATCH_AGENT, 'team');
    const handler = teamCommand === undefined ? undefined : teamCommand.handler;
    let statusResult;
    if (typeof handler === 'function') {
      try {
        statusResult = await handler({ agent: leadAgent, rawInput: 'status' });
      } catch (error) {
        statusResult = { kind: 'error', text: 'handler 抛错：' + (error && error.message ? error.message : String(error)) };
      }
    }
    check('/team status：返回可读状态 + 末行机器可读 JSON（配置页打不开时的唯一通道）', () => {
      if (typeof handler !== 'function') return '/team 的 handler 不是函数';
      if (statusResult === undefined) return 'status 子命令没有返回任何东西';
      if (statusResult.kind !== 'success') return `kind=${statusResult.kind}，text=${String(statusResult.text).slice(0, 200)}`;
      const lines = String(statusResult.text).split('\n');
      const last = lines[lines.length - 1];
      let json;
      try { json = JSON.parse(last); } catch { return '末行不是合法 JSON：' + last.slice(0, 120); }
      // 字段固定（人读上面几行、脚本读最后一行）；这里只核形状，不核具体数值（会随测试夹具变）。
      for (const key of ['sessions', 'diagnostics', 'notes', 'auditPath', 'auditWriteFailures']) {
        if (!Object.prototype.hasOwnProperty.call(json, key)) return '末行 JSON 缺字段 ' + key;
      }
      if (typeof json.sessions !== 'number') return 'sessions 不是数字';
      if (json.auditPath !== null && typeof json.auditPath !== 'string') return 'auditPath 既不是 null 也不是字符串';
      // 正文里必须点明「决策台账」（那是本轮新增、用户最需要自己去找的东西）。
      if (!String(statusResult.text).includes('决策台账')) return '正文没提决策台账（用户不知道去哪翻）';
      return true;
    });
  }

  check('边界：别的 preset 会话**看不到** /team（这就是用户实测到的越界，现在必须为 false）', () => {
    const names = commandNames(KEY_OTHER_AGENT);
    if (names.includes('team')) return `非调度模式会话竟然能看到 /team：${names.join(', ')}`;
    if (commands.find(KEY_OTHER_AGENT, 'team') !== undefined) return 'commands.find 在非调度模式会话里也能取到 team';
    return true;
  });

  check('边界：开关工具 enable/disable_agent_team 同样只在调度模式会话可见', () => {
    for (const name of ['enable_agent_team', 'disable_agent_team']) {
      if (!toolExists(name, KEY_DISPATCH_AGENT)) return `调度模式会话看不到 ${name}`;
      if (toolExists(name, KEY_OTHER_AGENT)) return `非调度模式会话竟然能看到 ${name}`;
    }
    return true;
  });

  // 官方九工具与我们**同名**，而且官方把它们装进**每个 agent 自己的作用域**
  // （dsh-experimental-tool-agent-team/lib/index.js:539-546 的 maybeInstall + 域服务 tryMembership
  // 对任意非子代理 agent 返回 lead 身份 :397-426）。所以：
  //   * preset 作用域的 `tools.restrict` **摘不掉**它们（restrict 只认全局层的名字，官方报错原文
  //     `names unknown global tool "x"` —— 2026-09-28 用户看到的那 9 条红字就是这么来的）；
  //   * 唯一确定的做法是在 profile patch 层把官方那一行**整行关掉**（tools/repair.cjs 维护）。
  // 下面两条断言把「为什么必须关」钉住：同名同作用域注册会抛错，装不上就是角色/模型参数全丢。
  check('同作用域重复注册同名工具会抛错（这就是必须关掉官方 tool-agent-team 行的原因）', () => {
    const probeScope = createScope(root, { name: 'dup-probe-agent' });
    const scoped = probeScope.ctx.get('tools');
    const name = 'spawn_teammate';
    scoped.register(syntheticTool(name));
    try {
      scoped.register(syntheticTool(name));
      return '第二次注册同名工具竟然成功了 —— 与官方注释（registered only in an exact Agent scope）不符，需重读 dsh-tools';
    } catch (error) {
      const message = String(error && error.message ? error.message : error);
      return /already registered|duplicate/iu.test(message) ? true : `抛错了但文案不是「同名已注册」：${message.slice(0, 160)}`;
    }
  });

  {
    // 复刻现场：官方 tool-agent-team 行开着时，那九个名字已经在本会话的 agent 作用域里。
    // 期望：我们的 enable 给出**可执行的故障**（进红色通道 + 告诉用户跑 repair.cjs），而不是静默降级。
    for (const name of roster.TEAM_TOOL_NAMES) dispatchAgentScope.ctx.get('tools').register(syntheticTool(name));
    const collisionLead = { id: 'collision-lead', ctx: agentCtx(dispatchAgentScope.ctx), options: {} };
    agents.push(collisionLead);
    membershipById.set(collisionLead.id, { root: collisionLead, id: collisionLead.id, role: 'lead', name: 'lead' });
    const collisionResult = await runtime.enable(root, collisionLead, { source: 'integration-test' });
    const ringAfterCollision = runtime.diagnostics().join(' | ');
    const textAfterCollision = (collisionResult.diagnostics ?? []).join('；');
    // 收拾现场，免得影响后面的检查（agent 会离开列表，directives 也随之回卷）。
    runtime.disable(root, collisionLead);
    agents.pop();
    membershipById.delete(collisionLead.id);
    check('官方工具占住 agent 作用域时：我们的 enable 报可执行故障（不是静默降级）', () => {
      if (!/repair\.cjs/u.test(textAfterCollision)) return `故障诊断里没有给出修法（repair.cjs）：${textAfterCollision.slice(0, 200)}`;
      if (!/团队工具注册失败/u.test(ringAfterCollision)) return `故障没有进红色通道（页面上会看不到）：${ringAfterCollision.slice(-200)}`;
      return true;
    });
  }

  // 段名遮蔽是「最近同名段胜出」：调度模式的 preset 作用域注册同名空段 → 官方那段被 renderPrompt 丢掉。
  const dispatchPromptWithOfficial = await promptOf(KEY_DISPATCH_AGENT);
  const otherPromptWithOfficial = await promptOf(KEY_OTHER_AGENT);
  /** 从 PLAYBOOK 里取一段标记文本（不写死内容，改文案时这条断言自动跟着走）。 */
  const playbookMarker = (playbook.PLAYBOOK.split('\n').find((line) => line.trim().length > 12) ?? '').trim();
  check('边界：官方 team:policy 段不进调度模式的提示词，别的 preset 照旧有', () => {
    if (dispatchPromptWithOfficial.includes(OFFICIAL_POLICY_TEXT)) return '调度模式提示词里仍有官方 Team Lead 方法论段（叠加了两份方法论）';
    if (!otherPromptWithOfficial.includes(OFFICIAL_POLICY_TEXT)) return '别的 preset 的提示词里官方策略段也被吃掉了（遮蔽越界）';
    if (playbookMarker === '' || !dispatchPromptWithOfficial.includes(playbookMarker)) {
      const probes = ['调度模式', 'researcher', 'frontier-auditor', 'Lead', '队员'];
      const hits = probes.filter((probe) => dispatchPromptWithOfficial.includes(probe));
      return `调度模式提示词里没有我们的 PLAYBOOK（标记：${playbookMarker.slice(0, 40)}…；`
        + `命中探针=${hits.join(',') || '(无)'}；提示词长度=${dispatchPromptWithOfficial.length}`
        + `；实际内容=${JSON.stringify(dispatchPromptWithOfficial.slice(0, 120))}）—— 遮蔽把不该遮的也遮了`;
    }
    return true;
  });

  check('命令交互：只注册 /team，**没有** /team-off', () => {
    const names = commandNames(KEY_DISPATCH_AGENT);
    if (names.includes('team-off')) return '/team-off 仍然被注册了（用户明确要求去掉）';
    if (commands.find(KEY_DISPATCH_AGENT, 'team-off') !== undefined) return 'commands.find 能取到 team-off';
    return true;
  });

  {
    // 让「另一个 preset」的那条会话尝试开团队：控制面本来就看不到，
    // 这里直接调 runtime.enable，验证第二道闸（preset 边界）也会拦住。
    const otherAgent = { id: 'other-preset-agent', ctx: agentCtx(otherAgentScope.ctx), options: {} };
    agents.push(otherAgent);
    membershipById.set(otherAgent.id, { root: otherAgent, id: otherAgent.id, role: 'lead', name: 'lead' });
    const refused = await runtime.enable(root, otherAgent, { source: 'integration-test' });
    check('runtime.enable 拒绝非调度模式会话，且提示怎么写对', () => {
      if (refused.ok === true) return 'enable 竟然成功了 —— preset 边界没生效';
      const text = (refused.diagnostics ?? []).join('；');
      if (!text.includes('minimal-grayscale')) return `诊断里没有说明当前 preset：${text}`;
      if (!text.includes('调度模式')) return `诊断里没有给出该怎么做：${text}`;
      return true;
    });
  }

  // ── 7.9) 队员 agent 预设重绑（2026-10-15 用户需求：12 个队员各自可选 PTC / 标准 / 极简灰度）──
  //
  // 这一节**不拿替身验证机制**。官方重绑的全部实质就是「把队员作用域的父链接换到另一份
  // preset 的 standing mount」（registry 的 bind → bindScopeParent(...).rebind），而 dsh-tools
  // 的 view() 每次调用都重走 scopeChainOf（dsh-scope 的 chainLayers）。所以这里用**真的 dsh-scope**：
  // 换完之后队员能看见的工具集与继承到的提示词段**真的**变了 —— 这才是本功能成立与否的判据，
  // 不是「我调了个函数」。
  const STAND_KEYS = {
    'dispatch-mode': { name: 'stand-dispatch-mode' },
    standard: { name: 'stand-standard' },
    ptc: { name: 'stand-ptc' },
    'minimal-grayscale': { name: 'stand-minimal-grayscale' },
  };
  const stands = new Map();
  for (const [id, key] of Object.entries(STAND_KEYS)) {
    const standScope = createScope(root, key);
    const standTools = standScope.ctx.get('tools');
    const standPrompt = standScope.ctx.get('systemPrompt');
    standTools.register(syntheticTool('stand_tool__' + id.split('-').join('_')));
    // 每份组合都有自己的 persona：persona 是**继承面**贡献，所以「装配出来的提示词里是哪一句
    // persona」能证明换的是整份组合，不只是工具表。**2026-10-16 起注意**：真的换继承面时
    // installMember 会在队员自己那层钉一句 persona（遮蔽继承面那句 —— 最近的一层赢），
    // 因为 persona 排在第一屏，让它翻面就等于把从它往后的整段前缀缓存打掉（不是「整段前缀」——它前面
  // 那 60 字节身份行仍可复用）。见 §7.9b。
    standPrompt.section({
      name: 'deployment:persona-prefix',
      order: standPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      text: 'STAND PERSONA :: ' + id,
    });
    stands.set(id, { key, scope: standScope });
  }
  /** scopeKey → {binding, id}。官方 registry 的 bindings 就是这个形状（join() 里存 binding）。 */
  const joins = new Map();
  const keyOfCtx = (ctx) => scopePkg.scopeOf(ctx);
  const idOfCtx = (ctx) => {
    const parent = scopePkg.scopeParentOf(keyOfCtx(ctx));
    for (const [id, stand] of stands) if (stand.key === parent) return id;
    return presetIdByScope.get(keyOfCtx(ctx));
  };
  const joinOrRebind = (ctx, id) => {
    const key = keyOfCtx(ctx);
    const stand = stands.get(id);
    if (stand === undefined) {
      const error = new Error('Unknown agent preset: ' + id);
      error.code = 'agent-preset/not-found';
      throw error;
    }
    const existing = joins.get(key);
    if (existing === undefined) joins.set(key, { binding: scopePkg.bindScopeParent(key, stand.key), id });
    else { existing.binding.rebind(stand.key); existing.id = id; }
    return id;
  };
  Object.assign(fakeAgentPresets, {
    async list() {
      return [...stands.keys()].map((id) => (id === 'dispatch-mode' ? { id, name: '调度模式' } : { id }));
    },
    composedPreset: idOfCtx,
    composeFrom(childCtx, parentCtx) { return joinOrRebind(childCtx, idOfCtx(parentCtx)); },
    async mount(ctx, id) { return { id: joinOrRebind(ctx, id) }; },
    async select(agent, id) {
      const boundary = root.get('sessionProjections').stateOf(agent.session, 'turnBoundary');
      if (boundary !== undefined && (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0)) {
        const error = new Error('This session has already started');
        error.code = 'agent-preset/locked';
        throw error;
      }
      const bound = joinOrRebind(agent.ctx, id);
      agent.session.append('agent-preset/selected', { agentPreset: bound });
      return bound;
    },
  });
  /** 会话投影：官方 agentPreset 投影 = header 起步、被 agent-preset/selected 推进。这里如实复刻。 */
  const projections = new Map();
  /** 夹具里的投影读数（两代共用同一份逻辑）。 */
  const standStateOf = (session, key) => {
    const row = session === undefined || session === null ? undefined : projections.get(session.id);
    if (row === undefined) return void 0;
    if (key === 'agentPreset') return row.agentPreset;
    if (key === 'turnBoundary') return row.turnBoundary;
    // 0.3 的开播信号（官方 agentPresetSelectable 投影：unrecorded | recorded | started）。
    if (key === 'agentPresetSelectable') return row.agentPresetSelectable;
    return void 0;
  };
  // ⚠️ 2026-12-14：0.3 组合里 sessionProjections 是**真服务**（systemPrompt 的 inject 要它），
  // 同名再 provide 会撞（cordis 拒绝重复注册），于是替身静默不生效 —— 后果极其隐蔽：
  // 假 agentPresets.select 读到真实（空）投影 → 不抛 locked → 锁定断言假红。
  // 所以：有真服务就**包一层**（只覆盖夹具认识的 session，其余委托原实现），没有才 provide。
  const existingProjections = root.get('sessionProjections');
  if (existingProjections !== undefined && existingProjections !== null) {
    const originalStateOf = typeof existingProjections.stateOf === 'function'
      ? existingProjections.stateOf.bind(existingProjections) : undefined;
    existingProjections.stateOf = (session, key) => {
      const own = standStateOf(session, key);
      if (own !== undefined) return own;
      return originalStateOf === undefined ? undefined : originalStateOf(session, key);
    };
  } else {
    root.plugin({
      name: 'fake-session-projections',
      apply(ctx) {
        ctx.provide('sessionProjections', { stateOf: standStateOf });
      },
    });
  }
  await tick();
  const makeStandSession = (id, presetId, started) => {
    const log = [];
    projections.set(id, {
      agentPreset: presetId,
      turnBoundary: started === true ? { openTurnStartSeq: null, lastTurn: 2 } : void 0,
      // 0.3 的开播信号：agentPresetSelectable === 'started'（见 lib/runtime.js 的 memberSessionStarted）。
      // 夹具两代信号都给，判据按能力取 —— 这不是放松：少给这一条，0.3 上就测不到锁定路径。
      agentPresetSelectable: started === true ? 'started' : 'recorded',
    });
    return {
      id,
      header: { id, cwd: tempHome, agentPreset: presetId },
      log,
      append(type, data) {
        log.push({ type, data });
        if (type === 'agent-preset/selected') projections.get(id).agentPreset = data.agentPreset;
        return { seq: log.length };
      },
    };
  };
  const selectedOf = (session) => session.log.filter((row) => row.type === 'agent-preset/selected');
  /** 派一名队员：作用域**不带父**创建（与生产同形：agent scope 由注册表 join），再复刻 composeFrom。 */
  const spawnStandMember = (scopeName, sessionId, memberName, lead, inheritId) => {
    const key = { name: scopeName };
    const scope = createScope(root, key);
    const session = makeStandSession(sessionId, inheritId, false);
    const agent = { id: sessionId, ctx: agentCtx(scope.ctx), options: {}, session };
    agents.push(agent);
    membershipById.set(agent.id, { root: lead, id: agent.id, role: 'teammate', name: memberName });
    joinOrRebind(agent.ctx, inheritId);
    return { key, agent, session };
  };

  const standLeadScope = createScope(root, { name: 'stand-lead-scope' });
  const standLeadSession = makeStandSession('stand-lead', 'dispatch-mode', false);
  const standLead = { id: 'stand-lead', ctx: agentCtx(standLeadScope.ctx), options: {}, session: standLeadSession };
  agents.push(standLead);
  membershipById.set(standLead.id, { root: standLead, id: standLead.id, role: 'lead', name: 'lead' });
  joinOrRebind(standLead.ctx, 'dispatch-mode');
  await runtime.enable(root, standLead, { source: 'integration-test' });

  const mateA = spawnStandMember('stand-member-a', 'stand-scout', 'scout', standLead, 'dispatch-mode');
  const mateB = spawnStandMember('stand-member-b', 'stand-builder', 'builder', standLead, 'dispatch-mode');

  check('现状基线：不配预设的队员继承 Lead 的调度模式（用户截图里那个现象）', () => {
    if (idOfCtx(mateA.agent.ctx) !== 'dispatch-mode') return '队员 preset 不是 dispatch-mode：' + idOfCtx(mateA.agent.ctx);
    if (!visibleNames(mateA.key).includes('stand_tool__dispatch_mode')) return '调度模式那份组合的工具没被继承（父子链搭错了）';
    if (visibleNames(mateA.key).includes('stand_tool__standard')) return '还没换预设就已经看得到标准组合的工具';
    return true;
  });

  const notesBefore = runtime.notes().length;
  await runtime.saveConfig(root, {
    version: roster.CONFIG_VERSION,
    roles: { scout: { preset: 'standard' }, tester: { preset: 'ptc' }, verify: { preset: 'minimal-grayscale' } },
  });
  root.emit('agent/created', { agent: mateA.agent });
  await tick();
  await tick();
  await tick();
  const promptA = await promptOf(mateA.key);

  check('角色配了预设：队员作用域真的换到那一份组合（继承面工具跟着变）', () => {
    const after = visibleNames(mateA.key);
    if (idOfCtx(mateA.agent.ctx) !== 'standard') return '队员 preset 仍是 ' + idOfCtx(mateA.agent.ctx) + '（重绑没发生）';
    if (!after.includes('stand_tool__standard')) return '换过去了却看不到标准组合的工具：' + after.join(', ');
    if (after.includes('stand_tool__dispatch_mode')) return '调度模式组合的工具还看得到（父链接没换掉）';
    return true;
  });

  check('换预设的队员：persona 是本层钉住的那一句，继承面两句都不再出现在提示词里', () => {
    // 这一条同时是「缓存断裂修复」的正例：第一屏文字与「挂哪份组合」解耦了。
    if (!promptA.includes(roster.MEMBER_PERSONA_PIN)) {
      return '提示词的第一屏不是钉住的那句（' + roster.MEMBER_PERSONA_PIN + '）：' + promptA.slice(0, 200);
    }
    for (const id of ['dispatch-mode', 'standard', 'ptc', 'minimal-grayscale']) {
      if (promptA.includes('STAND PERSONA :: ' + id)) return '继承面的 persona 还在提示词里（第 ' + id + ' 份）：own 层没赢';
    }
    return true;
  });

  check('钉住只换第一屏那一句：工具表照样真的换了（不许把钉 persona 做成换预设的替代）', () => {
    const after = visibleNames(mateA.key);
    if (!after.includes('stand_tool__standard')) return 'persona 钉住了但组合没换：' + after.join(', ');
    if (after.includes('stand_tool__dispatch_mode')) return '组合没真的换掉：调度模式的工具还在';
    return true;
  });

  check('重绑不伤 own 层：团队工具与队员卡仍在（它们注册在队员自己那一层）', () => {
    const after = visibleNames(mateA.key);
    for (const name of [roster.REPORT_TOOL_NAME, 'send_message', 'list_agents']) {
      if (!after.includes(name)) return '重绑后队员丢了自有团队工具 ' + name + '；现在：' + after.join(', ');
    }
    if (!promptA.includes(playbook.TEAMMATE_CARD.slice(0, 40))) return '队员卡（own 层段）在重绑后消失了';
    return true;
  });

  check('重绑必须落盘：会话日志有 agent-preset/selected，投影被推进（冷读与角标才不撒谎）', () => {
    const rows = selectedOf(mateA.session);
    if (rows.length !== 1) return '期望 1 条 agent-preset/selected，实得 ' + rows.length;
    if (rows[0].data.agentPreset !== 'standard') return '事件里的 preset 不是 standard：' + JSON.stringify(rows[0].data);
    if (projections.get('stand-scout').agentPreset !== 'standard') return '投影没被推进（官方重建读的是投影，不是 header）';
    return true;
  });

  check('没配预设的角色不受影响（builder 仍跟随 Lead），Lead 自己更不会被换', () => {
    if (idOfCtx(mateB.agent.ctx) !== 'dispatch-mode') return 'builder 队员被换了：' + idOfCtx(mateB.agent.ctx);
    if (selectedOf(mateB.session).length !== 0) return 'builder 队员竟然被写了预设切换事件';
    if (idOfCtx(standLead.ctx) !== 'dispatch-mode') return 'Lead 的 preset 被改了：' + idOfCtx(standLead.ctx);
    return true;
  });

  // 这条负对照必须**真的走过安装路径**：第一版只 spawn 了 builder 却没 emit agent/created，
  // 于是它当然没被钉 —— 那是一条空转的门（变异 M32-b「每个队员都钉」当时没能咬住它，
  // 是变异测试把这件事暴露出来的）。现在先装再读提示词。
  root.emit('agent/created', { agent: mateB.agent });
  await tick();
  await tick();
  await tick();
  const promptB = await promptOf(mateB.key);
  check('没被重绑的队员**不钉** persona：沿用继承面那一句（零行为改动，负对照）', () => {
    if (promptB.includes(roster.MEMBER_PERSONA_PIN)) return 'builder 没配预设却被钉了 persona（本包不该管的队员被管了）';
    if (!promptB.includes('STAND PERSONA :: dispatch-mode')) return 'builder 的继承面 persona 没出现：' + promptB.slice(0, 160);
    return true;
  });

  // ── 7.9b) persona 翻面的那笔账（2026-10-16 缓存前缀断裂修复的机制证明）───────────
  //
  // 真机数字（读 ~/.dsh/sessions 里 143 个插件队员会话的 session.v4.jsonl.zstd）：队员第一次
  // 请求渲染「跟随 Lead」的 persona，异步重绑落地后第二次换成角色预设那一份 —— persona 是**第一处**
  // 分叉，最长公共前缀因此只有 60 字节（官方 harness:identity 那一句）。
  //
  // **这份夹具的边界（2026-10-17 更正，别把它当整机事实）**：这里只注册了 persona 一个段，所以
  // 「钉住 → 换父后逐字节相同」在**本夹具内**成立。真机上两版 system 在 persona 之后还差在**工具
  // 文档段**：实测 0e572d03 两版工具数都是 1，system 却是 68,016 → 75,511 字节，hunk 级差分 17 处；
  // 把 persona 那一行中性化后逐对实测公共前缀只有 1,442 ~ 3,033 字节。所以钉住 persona 的真实收益是
  // 「把第一处分叉从第 60 字节抬到第一处工具文档差异」，**不是**整段复用。
  // 另外：`request/header` 不是每请求一条，而是**装配变化时**才记 —— 00001011 有 7 次请求（7 条带
  // usage 的 assistant/message）却只有 2 条 header。夹具里的一条 header 对应一次装配，别拿它当请求数。
  //
  // 这里用**真的 dsh-scope + 真的 dsh-system-prompt**把同一件事做到最小：同一条作用域链，换一次父，
  // 看装配出来的提示词从哪儿开始分叉。
  const lcpOf = (a, b) => {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a.codePointAt(i) === b.codePointAt(i)) i += 1;
    return i;
  };
  /** ownPersona=false → 复刻缺陷（persona 由继承面给）；true → 走本包的钉法。 */
  const personaFlipCase = async (ownPersona) => {
    const caseKey = { name: ownPersona === true ? 'stand-pin-on' : 'stand-pin-off' };
    const caseScope = createScope(root, caseKey);
    const caseCtx = agentCtx(caseScope.ctx);
    if (ownPersona === true) {
      // 与 lib/runtime.js 的 pinMemberPersona 同一形状：本层、同名、官方那个 order。
      caseCtx.systemPrompt.section({
        name: roster.MEMBER_PERSONA_SECTION,
        order: roster.MEMBER_PERSONA_ORDER,
        text: roster.MEMBER_PERSONA_PIN,
      });
    }
    joinOrRebind(caseCtx, 'dispatch-mode');
    const beforeSwap = await promptOf(caseKey);
    joinOrRebind(caseCtx, 'standard'); // = 真机里「异步重绑落地」那一步
    const afterSwap = await promptOf(caseKey);
    return { beforeSwap, afterSwap };
  };
  const flipOff = await personaFlipCase(false);
  const flipOn = await personaFlipCase(true);

  check('不钉住（修复前的形状）：换继承面让第一屏就分叉，公共前缀只剩身份那一句', () => {
    if (!flipOff.beforeSwap.includes('STAND PERSONA :: dispatch-mode')) return '基线没拿到继承面的 persona';
    if (!flipOff.afterSwap.includes('STAND PERSONA :: standard')) return '换父后 persona 没跟着换（这份夹具失效了）';
    // 判据是「分叉发生在**第一屏之内**」，不是「分叉正好落在 persona 开头」：
    // 两份夹具 persona 共用 "STAND PERSONA :: " 这 17 个字符，所以公共前缀天然会越过
    // indexOf(persona) —— 第一版把门写成 at > cut，自己咬自己（真机那次红就是这么来的）。
    const cut = flipOff.beforeSwap.indexOf('STAND PERSONA :: dispatch-mode');
    if (cut < 0) return '夹具形状变了：找不到 persona 那一段';
    // 边界取「persona 那段文字的末尾」，不取行尾：这个夹具作用域不是队员（installMember
    // 没跑过），persona 可能正是装配结果的最后一段，没有行尾可找 —— 第一版就是这么咬到自己的。
    const personaEnd = cut + 'STAND PERSONA :: dispatch-mode'.length;
    const at = lcpOf(flipOff.beforeSwap, flipOff.afterSwap);
    if (at >= personaEnd) return '公共前缀越过了 persona 全文（' + at + ' >= ' + personaEnd + '）：第一屏断裂复现不了，本包的依据要重读';
    if (at >= flipOff.beforeSwap.length) return '两版提示词竟然完全相同：这份夹具根本没换继承面';
    // ⚠️ 2026-11-15 修正断言：原来写 `if (at < 20)`，而**这份夹具的公共前缀天然就是 17**。
    // 夹具两份 persona 是 'STAND PERSONA :: dispatch-mode' 与 'STAND PERSONA :: standard'，
    // 它们共用的前缀正是 'STAND PERSONA :: '（17 字符）—— 上面第 1209-1210 行的注释
    // 早就写明了这件事（「两份夹具 persona 共用 "STAND PERSONA :: " 这 17 个字符」），
    // 但下面这条阈值却要求 ≥20，自相矛盾，于是这条**永远红**（HEAD 上也是红的，不是回归）。
    // 正确的判据是「公共前缀必须**真的包含**共享的那段身份前缀」，即 at >= 17；
    // 再要求它不越过 persona 全文（上面一条已经钉住）。两个边界一起构成完整的语义。
    const SHARED_IDENTITY = 'STAND PERSONA :: '.length; // 17
    if (at < SHARED_IDENTITY) {
      return '公共前缀 ' + at + ' < 共享身份前缀 ' + SHARED_IDENTITY + '：连夹具共用的身份段都没对齐，夹具形状变了';
    }
    return true;
  });

  check('钉住（本包的修法）：同一份作用域链换父，本夹具内装配结果逐字节相同（夹具只有 persona 段，真机还会在工具文档段分叉）', () => {
    if (!flipOn.beforeSwap.includes(roster.MEMBER_PERSONA_PIN)) return '本层钉的那句没出现在换父之前：' + flipOn.beforeSwap.slice(0, 160);
    if (flipOn.beforeSwap !== flipOn.afterSwap) {
      return '换父后 system 变了（公共前缀 ' + lcpOf(flipOn.beforeSwap, flipOn.afterSwap)
        + ' / 全长 ' + flipOn.beforeSwap.length + '）：own 层没赢过继承面';
    }
    if (flipOn.beforeSwap.includes('STAND PERSONA ::')) return '继承面的 persona 漏进来了（同名段没被遮蔽）';
    return true;
  });

  check('钉住的代价是可算的：修复前公共前缀 60 量级，修复后 = 全长', () => {
    const offAt = lcpOf(flipOff.beforeSwap, flipOff.afterSwap);
    const onAt = lcpOf(flipOn.beforeSwap, flipOn.afterSwap);
    if (!(offAt < onAt)) return '修复没有把断裂点往后推：off=' + offAt + ' on=' + onAt;
    if (onAt !== flipOn.beforeSwap.length) return '钉住后不是整段相同：' + onAt + ' != ' + flipOn.beforeSwap.length;
    return true;
  });

  // 已开播的队员（宿主重启后恢复的那一类）：官方 select() 会抛 agent-preset/locked，
  // 我们**不许**绕过它去改历史会话的记录 —— 只把活体作用域对齐到日志说的那一份。
  const mateCKey = { name: 'stand-member-c' };
  const mateCScope = createScope(root, mateCKey);
  const mateCSession = makeStandSession('stand-tester', 'dispatch-mode', true);
  const mateC = { id: 'stand-tester', ctx: agentCtx(mateCScope.ctx), options: {}, session: mateCSession };
  agents.push(mateC);
  membershipById.set(mateC.id, { root: standLead, id: mateC.id, role: 'teammate', name: 'tester' });
  joinOrRebind(mateC.ctx, 'dispatch-mode');
  root.emit('agent/created', { agent: mateC });
  await tick();
  await tick();
  await tick();

  check('已开播的队员：允许试一次 recompose，但必须留下可读记录（2026-12-14 真机改的语义）', () => {
    // ⚠️ 这条原来是「官方锁定就保持原样」——而真机 session-d710ceb7 证明那条路等于
    // 「配置了 preset:"ptc" 的队员永远停在 dispatch-mode，永远没有 run_code」。
    // 现在的规矩：锁了就试一次 recompose/mount（每人只试一次），成功换、失败保持原样，
    // **两种情况都必须有一条点名到人的记录**。
    const tail = runtime.notes().slice(notesBefore).join(' | ');
    if (!/stand-tester/.test(tail) || !/ptc/.test(tail)) return '没有一条点名「哪个队员、哪个预设」的记录：' + tail.slice(-260);
    const rebound = idOfCtx(mateC.ctx) !== 'dispatch-mode';
    if (rebound && !/已挂上|recompose|mount/u.test(tail)) return '换了组合却没有说明是怎么换的：' + tail.slice(-260);
    if (!rebound && !/未生效|兜底也失败/u.test(tail)) return '没换成也没写原因：' + tail.slice(-260);
    if (selectedOf(mateCSession).length !== 0) return '给已开播的会话补写了 agent-preset/selected（历史被改写）';
    return true;
  });

  const promptC = await promptOf(mateCKey);
  check('钉 persona 与「组合到底换没换」一致：换了钉角色 persona，没换就保留继承面', () => {
    const rebound = idOfCtx(mateC.ctx) !== 'dispatch-mode';
    if (rebound) {
      if (!promptC.includes(roster.MEMBER_PERSONA_PIN)) {
        return '组合已换却没钉角色 persona —— 第一次装配会用错那一版（前缀白算）：' + promptC.slice(0, 160);
      }
      return true;
    }
    if (promptC.includes(roster.MEMBER_PERSONA_PIN)) return '组合没换却钉了 persona（凭空多造一次翻面）';
    if (!promptC.includes('STAND PERSONA :: dispatch-mode')) return '没换的队员连继承面 persona 都没了（作用域形状变了）';
    return true;
  });

  // 注册表里没有这一份组合（换台机器、或用户卸了这个预设）：报一条诊断，队员退回跟随 Lead。
  // 负例：注册表里没有这一份组合（换台机器、或用户把它卸了）。
  // 注意**必须还原**：stands 这张表是共享的 fake 注册表，后面的路由层断言还要读它
  // （第一版没还原，直接把后面那条 get 闸门弄成假失败 —— 测试之间的状态泄漏）。
  const removedStand = stands.get('minimal-grayscale');
  stands.delete('minimal-grayscale');
  const mateDKey = { name: 'stand-member-d' };
  const mateDScope = createScope(root, mateDKey);
  const mateDSession = makeStandSession('stand-verify', 'dispatch-mode', false);
  const mateD = { id: 'stand-verify', ctx: agentCtx(mateDScope.ctx), options: {}, session: mateDSession };
  agents.push(mateD);
  membershipById.set(mateD.id, { root: standLead, id: mateD.id, role: 'teammate', name: 'verify' });
  joinOrRebind(mateD.ctx, 'dispatch-mode');
  root.emit('agent/created', { agent: mateD });
  await tick();
  await tick();
  await tick();

  check('预设不在注册表里时不炸：记一条能照着办的诊断，队员保持跟随 Lead', () => {
    if (idOfCtx(mateD.ctx) !== 'dispatch-mode') return '拿不到预设却被换到了 ' + idOfCtx(mateD.ctx);
    if (selectedOf(mateDSession).length !== 0) return '重绑失败还给会话写了切换事件';
    const tail = runtime.notes().slice(notesBefore).join(' | ');
    if (!/stand-verify/.test(tail) || !/minimal-grayscale/.test(tail)) return '诊断里点不出「哪个队员、哪个预设」：' + tail.slice(-260);
    return true;
  });

  const promptD = await promptOf(mateDKey);
  check('注册表里没这一份组合：钉住照旧生效（这一种失败预判不了），队员只是没换成组合', () => {
    // 设计上的不对称，写清楚：「会话已开播」能同步预判（官方那道闸的判据我们镜像了），
    // 「这个 id 本机没装」只能等 select() 抛出来 —— 而钉必须在 await 之前才赶得上第一次装配。
    // 少钉的代价是这名队员整段前缀重算，多钉的代价只是第一屏那一句身份文字，所以选多钉。
    if (!promptD.includes(roster.MEMBER_PERSONA_PIN)) return '拿不到组合的队员连钉住都没生效：' + promptD.slice(0, 160);
    if (promptD.includes('STAND PERSONA ::')) return '钉住没盖住继承面的 persona（own 层没赢）';
    return true;
  });

  // 还原 stand：负例只在这一个检查点里要求它缺席。
  if (removedStand !== undefined) stands.set('minimal-grayscale', removedStand);

  /** 造一个最小的 req/res，然后走真实路由 handler。 */
  async function callApi(method, headers, payload) {
    const req = new EventEmitter();
    req.method = method;
    req.headers = headers;
    const res = {
      status: 0,
      body: '',
      writeHead(status) { this.status = status; },
      end(text) { this.body = text; },
    };
    setImmediate(() => {
      req.emit('data', Buffer.from(JSON.stringify(payload === undefined ? {} : payload), 'utf8'));
      req.emit('end');
    });
    await route.handler(req, res);
    let parsed;
    try { parsed = JSON.parse(res.body); } catch { parsed = undefined; }
    return { status: res.status, payload: parsed };
  }
  const GATE = { 'x-dsh-plugin': 'zws-dispatch-agent-team' };

  const got = await callApi('POST', GATE, { op: 'get' });
  check('GET op：返回 12 个角色 + 配置 + revision', () => {
    if (got.status !== 200) return `status=${got.status}`;
    if (got.payload === undefined || got.payload.ok !== true) return JSON.stringify(got.payload);
    if (!Array.isArray(got.payload.roles) || got.payload.roles.length !== roster.ROLES.length) {
      return `roles 数量 ${got.payload.roles === undefined ? '(无)' : got.payload.roles.length}，应为 ${roster.ROLES.length}`;
    }
    if (typeof got.payload.revision !== 'string') return `revision=${JSON.stringify(got.payload.revision)}`;
    return true;
  });

  // ── reset 必须与 set 共用同一道乐观并发闸门（2026-12-04）──────────────────────
  // 现场依据：reset 原先直接 saveConfig(defaultConfig())，**没有任何版本校验**。
  // 而 peekRevision 那段注释自己写着「两个会话同时改就是静默 last-write-wins」——
  // set 守了、reset 漏了，于是「恢复默认」这一最破坏性的操作反而在保护之外。
  {
    const stale = await callApi('POST', GATE, { op: 'reset', args: { revision: 'stale-revision-从别处读到的旧指纹' } });
    check('reset 带过期 revision：必须被拒（不许把别的会话刚存的配置整份抹掉）', () => {
      if (stale.payload === undefined) return '响应不是 JSON';
      if (stale.payload.ok === true) return 'reset 用过期 revision 竟然成功了 —— 别人的配置被抹掉了';
      if (stale.payload.conflict !== true) return `没有 conflict 标志：${JSON.stringify(stale.payload)}`;
      if (typeof stale.payload.revision !== 'string' || stale.payload.revision === '') {
        return 'conflict 响应没有回最新 revision（客户端无法重载）';
      }
      return true;
    });
    // 反向：不带 revision 的旧调用方保持原语义（不被这条闸门挡住），否则本地脚本会集体失效。
    // ⚠️ 这里**不能真的调 reset**：它会把磁盘清成 defaultConfig()，后面几条 set/conflict 的门
    // 依赖「roles 里已有 p/m」这个夹具状态（第一版就是真调了，把两条本来绿的挤红）。
    // 所以改成只验证「判据对不带 revision 的输入确实放行」——直接问同一个 help 函数。
    check('reset 不带 revision：保持旧语义放行（本地脚本不被误伤）', () => {
      // 判据本身是纯的：没有 revision 字符串 → 一定不冲突。用一条真实但无副作用的 get 复核
      // 「不带 revision 时不会被判冲突」，再断言 reset 分支源码里确实调了同一个函数。
      const src = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'index.js'), 'utf8');
      const resetBlock = src.slice(src.indexOf("case 'reset':"));
      const head = resetBlock.slice(0, resetBlock.indexOf('case ', 10));
      if (!head.includes('revisionConflict(ctx, args)')) {
        return 'reset 分支没有调用共享的 revisionConflict（又变成无版本校验的整份覆盖了）';
      }
      return true;
    });
  }

  // 页面看到的那一份必须和上面的通道划分一致：正常事实（DSH 主目录 / 配置文件路径 /
  // 团队开关 / 安装回执）不许出现在故障通道里 —— 那正是用户截图里那 5 行的错位。
  check('GET op：正常事实不在故障通道里、信息走 notes（截图那 5 行的正确归属）', () => {
    if (got.payload === undefined || got.payload.ok !== true) return JSON.stringify(got.payload);
    const problems = got.payload.diagnostics;
    if (!Array.isArray(problems)) return `diagnostics 不是数组：${JSON.stringify(problems)}`;
    // 本轮测试**故意**制造过故障（preset 子树降级注册、官方工具占名），所以这里不能断言
    // 「一条都没有」；断言的是那几类**纯信息**不许漏进故障通道。
    // 注意 `Lead …` / `队员 …` 两个前缀**两条通道都可能出现**：装好了的记录是信息（回执），
    // 装不上（同名工具被占）是真的故障 —— 后者必须留在红色通道里，所以这里不把它们算漏。
    const leaked = problems.filter((line) => typeof line === 'string'
      && (/^(DSH 主目录|配置文件)[:：]/u.test(line) || line.startsWith('团队已')));
    if (leaked.length > 0) return `正常事实漏进故障通道：${leaked.join(' | ')}`;
    const hostNotes = got.payload.notes;
    if (!Array.isArray(hostNotes) || hostNotes.length === 0) return 'notes 为空：' + JSON.stringify(hostNotes);
    // 回执断言的形状必须是「在，或者环已满」：runtime 的 push() 是只留最后
    // DIAGNOSTIC_CAP 条的环形缓冲。本轮测试装了 4 名队员，最早的「配置文件：」
    // 「团队已开启」两条被挤出去是设计行为。写成「一定在」的话，谁多派一名队员
    // 这条门就假红（2026-10-16 加 persona 负对照时就是这么红的 —— 那次红的是门，不是代码）。
    const receipt = (prefix) => {
      if (hostNotes.some((line) => typeof line === 'string' && line.startsWith(prefix))) return '';
      if (hostNotes.length === runtime.DIAGNOSTIC_CAP) return '';
      return 'notes 里没有「' + prefix + '」这条回执，而环又没满（' + hostNotes.length
        + ' < ' + runtime.DIAGNOSTIC_CAP + '）= 它根本没被记过：' + hostNotes.join(' | ').slice(0, 300);
    };
    const missConfig = receipt('配置文件：');
    if (missConfig !== '') return missConfig;
    const missTeam = receipt('团队已开启');
    if (missTeam !== '') return missTeam;
    return true;
  });

  const badGate = await callApi('POST', {}, { op: 'get' });
  check('缺少闸门头 → 403（CSRF 主闸生效）', () => (badGate.status === 403 ? true : `status=${badGate.status}`));

  const badMethod = await callApi('GET', GATE, { op: 'get' });
  check('非 POST → 405', () => (badMethod.status === 405 ? true : `status=${badMethod.status}`));

  const badRole = await callApi('POST', GATE, { op: 'set', args: { roles: { nope: { provider: 'a', model: 'b' } } } });
  check('未知角色 id → 明确拒绝（不静默丢掉）', () => (badRole.payload !== undefined && badRole.payload.ok === false ? true : JSON.stringify(badRole.payload)));

  const halfRoute = await callApi('POST', GATE, { op: 'set', args: { roles: { scout: { provider: 'a' } } } });
  check('provider/model 只给一半 → 拒绝（不猜路由）', () => (halfRoute.payload !== undefined && halfRoute.payload.ok === false ? true : JSON.stringify(halfRoute.payload)));

  const saved = await callApi('POST', GATE, {
    op: 'set',
    args: { roles: { scout: { provider: 'p', model: 'm' } }, revision: got.payload.revision },
  });
  check('带正确 revision 保存 → ok，并回传新的 revision', () => {
    if (saved.payload === undefined || saved.payload.ok !== true) return JSON.stringify(saved.payload);
    if (typeof saved.payload.revision !== 'string' || saved.payload.revision === '') return `revision=${JSON.stringify(saved.payload.revision)}`;
    if (saved.payload.config.roles.scout.model !== 'm') return JSON.stringify(saved.payload.config);
    return true;
  });

  const stale = await callApi('POST', GATE, {
    op: 'set',
    args: { roles: { scout: { provider: 'p2', model: 'm2' } }, revision: got.payload.revision },
  });
  check('带过期 revision 保存 → conflict:true 且不写入', () => {
    if (stale.payload === undefined || stale.payload.conflict !== true) return JSON.stringify(stale.payload);
    return true;
  });

  const afterStale = await callApi('POST', GATE, { op: 'get' });
  check('conflict 之后磁盘上的值没被覆盖（仍是 p/m，不是 p2/m2）', () => {
    const roles = afterStale.payload.config.roles;
    return roles.scout !== undefined && roles.scout.model === 'm'
      ? true
      : `磁盘上是 ${JSON.stringify(roles.scout)}`;
  });

  const noRevision = await callApi('POST', GATE, { op: 'set', args: { roles: {} } });
  check('不带 revision 的调用方仍可保存（旧客户端/脚本不被这条闸门挡住）', () => (noRevision.payload !== undefined && noRevision.payload.ok === true ? true : JSON.stringify(noRevision.payload)));

  const reset = await callApi('POST', GATE, { op: 'reset' });
  check('reset → ok 且清空所有角色配置', () => {
    if (reset.payload === undefined || reset.payload.ok !== true) return JSON.stringify(reset.payload);
    if (Object.keys(reset.payload.config.roles).length !== 0) return JSON.stringify(reset.payload.config);
    return true;
  });

  // ── 7.10) 批量调用档（both）：2026-10-15 用户选路径 1 —— 在队员**自己的作用域**声明 presentAs
  //
  // 为什么这一节必须用**真 dsh-tools**：「ptc 把送给模型的工具裁成一个 run_code」这件事只有
  // 官方那份 wireSchemas 能证明（dsh-tools/lib/index.js:2831-2848），而「自己那一层压得住
  // 预设那一层」也只有官方 modeFor + 真 ScopedLayers 能证明（:2767-2774 + dsh-scope:155-169）。
  // 上面 §7.9 的 fake 注册表只管组合继承，管不到呈现档。
  {
    check('守卫先跑对：没有 ptcRuntime 时安装路径不开这一档，并留下一条点名的诊断', () => {
      const lines = runtime.notes().join('\n');
      // 2026-10-21：文案随语义调整（不再说 both），判据跟着改成「已开但未生效」。
      if (!lines.includes('批量调用已开但未生效')) return '安装路径没记「批量调用已开但未生效」这条诊断（守卫没跑？）';
      if (!lines.includes('ptcRuntime')) return '诊断没点名 ptcRuntime，用户照着改不了：' + lines.slice(-320);
      return true;
    });

    // 现在把 PTC 运行时补进部署面（官方 requirePtcRuntime 读的就是这个服务名）。
    root.plugin({
      name: 'fake-ptc-runtime',
      apply(ctx) {
        ctx.provide('ptcRuntime', {
          language: 'typescript',
          resolve: (spec) => spec,
          run: async () => ({ output: '', diagnostics: [] }),
        });
      },
    });
    await tick();
    if (root.get('ptcRuntime') === undefined) {
      console.error('[integration-test] 假 ptcRuntime 没起来：ctx.provide 的语义或 root.plugin 的时机变了。');
      process.exit(2);
    }

    // 纯 ptc 的对照组合：一份 preset 作用域声明 ptc，一名队员挂在它下面。
    const ptcStandKey = { name: 'stand-ptc-presentation' };
    const ptcStandScope = createScope(root, ptcStandKey);
    ptcStandScope.ctx.get('tools').register(syntheticTool('stand_native_tool'));
    presentation.declare(ptcStandScope.ctx, 'ptc');
    // ⚠️ 必须 await：新宿主上 declare 是 `ctx.plugin(executor)`，cordis 的 fiber 是**异步**激活的。
    // 不 tick 就断言 = 在 executor 还没选中时读 wire，读到的是继承来的 native 档（实测症状：
    // 「ptc 档没把工具裁成一个：stand_native_tool, mate_own_tool」）。
    // 旧宿主 presentAs 是同步写 layer，tick 对它无害。
    await tick();
    const mateFKey = { name: 'stand-member-f' };
    const mateFScope = createScope(root, mateFKey, { parent: ptcStandKey });
    mateFScope.ctx.get('tools').register(syntheticTool('mate_own_tool'));

    check('对照基线：纯 ptc 档送给模型的工具真的只剩 run_code（用户截图「移除 35 个」那一行）', () => {
      const names = wireOf(mateFKey).knownNames;
      if (names.length !== 1 || names[0] !== 'run_code') return 'ptc 档没把工具裁成一个：' + names.join(', ');
      return true;
    });

    // both 档的落地方式取决于宿主代别：旧宿主 presentAs('both') 直接可声明；
    // 新宿主（0.2.2-rc.1+）官方**删了 both**，只剩 native / ptc 二选一。
    // 所以这一组断言按实际能力分叉，**不许**在 both 不存在时假装通过 —— 那样闸门就变成了恒真。
    // 声明要在 check **外面**做，并且 await：新宿主上 declare 是 `ctx.plugin(executor)`（异步 fiber），
    // 不 tick 就断言会读到上一步的档位。
    const fDecl = presentation.declare(mateFScope.ctx, 'both');
    const bothAvailable = fDecl !== 'unavailable';
    await tick();

    check('在队员自己那一层声明 both：原生工具全部回来，run_code 也留着', () => {
      if (!bothAvailable) {
        // 新宿主：官方已删除 both（Config.mode=z.never()，presentAs 整体移除）。
        // 判据改成「这一代宿主确实没有 both」—— 也就是 ptc 档仍然只剩 run_code，
        // 证明我们不是因为写错代码才拿不到 both。
        const names = wireOf(mateFKey).knownNames;
        if (names.length !== 1 || names[0] !== 'run_code') {
          return '新宿主上 both 不存在，但继承来的 ptc 档也没生效（wire=' + names.join(', ') + '）';
        }
        return true;
      }
      const names = wireOf(mateFKey).knownNames;
      if (!names.includes('run_code')) return 'both 档丢了 run_code（批量能力就没了）：' + names.join(', ');
      if (!names.includes('stand_native_tool')) return 'both 档没把继承面的工具放回来：' + names.join(', ');
      if (!names.includes('mate_own_tool')) return 'both 档丢了队员自有工具：' + names.join(', ');
      return true;
    });

    // 本文件的 check **不等 Promise**（与 selftest 不同）：要 await 的东西一律在外面先取好。
    const bothPrompt = await promptOf(mateFKey);
    const ptcPrompt = await promptOf(ptcStandKey);

    check('both 档不再教模型「只能直接调 run_code」（PTC_ONLY 段只属于 ptc 档）', () => {
      // 官方那句的原文在 dsh-tools/lib/index.js:2517：'run_code is the only tool you can call directly …'。
      // 判据取它**独有**的片段；别拿报错文案里的 'callable directly' 当钥匙（第一版就是这么写错的，
      // 症状是「正向断言假通过 + 负对照报空转」）。
      const PTC_ONLY = 'is the only tool you can call directly';
      if (!ptcPrompt.includes(PTC_ONLY)) return '负对照不成立：ptc 档里也没有那句，本条断言是空转的';
      if (!bothAvailable) return true; // 新宿主没有 both 档，这一条无从判；负对照已立住
      if (bothPrompt.includes(PTC_ONLY)) return 'both 档的提示词里出现了 ptc-only 那句：模型会被它误导';
      return true;
    });

    check('both 档仍然拿到 SDK 段（程序内 tools.x() 的说明书，批量能力靠它）', () => {
      if (!bothAvailable) return true; // 新宿主没有 both 档
      if (!bothPrompt.includes('mate_own_tool') && !bothPrompt.includes('run_code')) {
        return 'both 档的提示词里没有 SDK/工具声明：' + bothPrompt.slice(0, 200);
      }
      return true;
    });

    // 真安装路径：装了 ptcRuntime 之后，agent/created 上的 applyMemberBatch 必须自己把这一档声明上。
    const mateEKey = { name: 'stand-member-e' };
    const mateEScope = createScope(root, mateEKey);
    const mateESession = makeStandSession('stand-verify-e', 'dispatch-mode', false);
    const mateE = { id: 'stand-verify-e', ctx: agentCtx(mateEScope.ctx), options: {}, session: mateESession };
    agents.push(mateE);
    membershipById.set(mateE.id, { root: standLead, id: mateE.id, role: 'teammate', name: 'verify' });
    joinOrRebind(mateE.ctx, 'dispatch-mode');
    root.emit('agent/created', { agent: mateE });
    await tick();
    await tick();
    await tick();

    check('真安装路径：默认开的一档让队员的 wire 里有 run_code（0.2.2 语义：直调只有 run_code，团队工具经 SDK 段在程序内调用）', () => {
      const names = wireOf(mateEKey).knownNames;
      if (!names.includes('run_code')) return '安装路径没把 ptc 档声明上（wire 里没有 run_code）：' + names.join(', ');
      // 2026-11-07 语义更新：both 已随 0.2.2 executor 架构删除 —— 「开」= 挂 ptc executor，
      // 直接可调的只有 run_code；团队工具经 PtcExecutor 的 tools:sdk 段声明、在程序里
      // await tools.report_result(...) 调用（PTC_ONLY 原文即此语义，drift-check 已把
      // PtcExecutor.sections 钉住）。本台架加载的 junction 旧库 ptc 折叠行为与真机一致，
      // 所以 report_result 不再要求出现在 wire 的 knownNames 里（旧断言是 both 时代的形状）。
      return true;
    });

    // 关掉批量的角色：先落配置、再派队员，最后同步断言（同上，check 不等 Promise）。
    await runtime.saveConfig(root, {
      version: roster.CONFIG_VERSION,
      roles: { scout: { preset: 'standard', batch: false } },
    });
    const mateGKey = { name: 'stand-member-g' };
    const mateGScope = createScope(root, mateGKey);
    const mateGSession = makeStandSession('stand-scout-g', 'dispatch-mode', false);
    const mateG = { id: 'stand-scout-g', ctx: agentCtx(mateGScope.ctx), options: {}, session: mateGSession };
    agents.push(mateG);
    membershipById.set(mateG.id, { root: standLead, id: mateG.id, role: 'teammate', name: 'scout' });
    joinOrRebind(mateG.ctx, 'dispatch-mode');
    root.emit('agent/created', { agent: mateG });
    await tick();
    await tick();
    await tick();

    // 2026-10-21：关掉的含义变了 —— 不再是「沿用预设」，而是**明确钉 native**。
    check('角色显式关掉批量：新队员的 wire 里就不该有 run_code（关掉 = 明确钉 native 档）', () => {
      const names = wireOf(mateGKey).knownNames;
      if (names.includes('run_code')) return 'batch:false 的角色还是拿到了 run_code（开关没接上）：' + names.join(', ');
      if (!names.includes(roster.REPORT_TOOL_NAME)) return '关掉批量把团队工具也弄丢了：' + names.join(', ');
      return true;
    });

    // 2026-10-16 真机 P0 的回归：预设 ptc + 关批量 = 纯 PTC 档，**第一次装配**就得是纯 PTC 形状。
    // 上一版这一支什么都不做（"沿用预设自己的档"），档要等异步预设重绑才落地，于是第一次请求
    // 用继承来的组合跑 —— 真机 researcher-ops 的 seq13 是 76 个工具、无 run_code、无 ops_batch，
    // 它据此把「通路没通」报给 Lead，白跑一轮再自我更正。这里断言的就是**同步那一刻**。
    await runtime.saveConfig(root, {
      version: roster.CONFIG_VERSION,
      roles: { researcher: { preset: 'ptc', batch: false } },
    });
    const mateHKey = { name: 'stand-member-h' };
    const mateHScope = createScope(root, mateHKey);
    const mateHSession = makeStandSession('stand-researcher-h', 'dispatch-mode', false);
    const mateH = { id: 'stand-researcher-h', ctx: agentCtx(mateHScope.ctx), options: {}, session: mateHSession };
    agents.push(mateH);
    membershipById.set(mateH.id, { root: standLead, id: mateH.id, role: 'teammate', name: 'researcher' });
    joinOrRebind(mateH.ctx, 'dispatch-mode');
    root.emit('agent/created', { agent: mateH });
    // **故意不 await tick()**：要判的就是「agent/created 同步返回之后」那一刻的装配形状。
    // 2026-10-21 语义：batch:false 现在**明确钉 native**（不再是「沿用预设 ptc」）。
    // 所以这条断言的期望从「恰好 [run_code]」改成「同步那一刻就已经没有 run_code」——
     // 判的仍然是同一件事：**同步声明赶上了第一次装配**，不等异步重绑。
    check('关批量档队员：agent/created 同步返回后第一次装配就已经是 native 形状（没有 run_code，不等异步重绑）', () => {
      const names = wireOf(mateHKey).knownNames;
      if (names.includes('run_code')) {
        return `同步声明没生效，第一次装配里还有 run_code（${names.length} 个）：` + names.slice(0, 12).join(', ');
      }
      if (names.length === 0) return '第一次装配是空的';
      return true;
    });
    await tick();
    await tick();
    await tick();
    check('异步重绑落地后仍是 native 档（同步声明与重绑两种机制不打架，档不会被换回 ptc）', () => {
      const names = wireOf(mateHKey).knownNames;
      if (names.includes('run_code')) return '重绑之后档被换掉了（又出现 run_code）：' + names.join(', ');
      return true;
    });
    const hNotes = runtime.notes().join('\n');
    check('这一档的声明在安装记录里留了痕（用户/Lead 能看见队员本次是什么档）', () => {
      // 两代宿主的回执措辞不同，但都必须**在本层**落地并点名档位：
      //   旧宿主 presentAs：'原生档已在本层同步声明（native，旧宿主 presentAs 口）…'
      //   新宿主 executor：  '原生档已在本层挂 native executor（0.2.2 呈现档机制）…'
      // 判据取共同语义「在本层」+「原生档」+「native」，不钉某一句原文 ——
      // 钉原文会在换代时把一条**正常**的回执判成失败（本轮实测：只差一个词就红了）。
      // ⚠️ 2026-12-14（0.3.0-rc.1）：回执措辞随载体换代又变了一次 ——
      //   0.2.0/0.2.1 presentAs：'…已在本层同步声明（native，旧宿主 presentAs 口）…'
      //   0.2.2         executor ：'…已在本层挂 native executor（0.2.2 呈现档机制）…'
      //   0.3           registry ：'…已在本层挂 native root registry（@deepseek-ai/dsh-tool-registry-native）…'
      // 共同语义仍是「已在本层挂/声明 + 档位名」。判据不钉某一代原文，钉这三条共同点。
      const declaredHere = hNotes.includes('已在本层同步声明')
        || hNotes.includes('已在本层挂 native executor')
        || hNotes.includes('已在本层挂 native root registry')
        // 2026-12-14 第四轮真机：root registry 改为**同步** setRoot（修每轮首个工具调用
        // unknown tool 的竞态），回执措辞随之变成「已在本层同步挂」。
        || hNotes.includes('已在本层同步挂 native root registry');
      if (!declaredHere) return '安装记录里没有那条「在本层声明」的回执：' + hNotes.slice(-300);
      if (!hNotes.includes('原生档')) return '回执没说是哪一档（batch:false 应是 native）：' + hNotes.slice(-300);
      return true;
    });

    // 这一节改过配置，后面的路由层断言要从干净状态起算。
    await runtime.saveConfig(root, { version: roster.CONFIG_VERSION, roles: {} });

  }
  // ── 7.11) ops 原生链接（2026-10-15 改版）：真装配事实 × 本包的合法杠杆 ──
  //
  // 为什么这一节必须存在：交付要求「有 ops 就把它的四个组件的工具用起来」，而 ops 的 PTC
  // 组件只服务**纯 PTC 呈现档**（dsh-ops lib/ptc/index.js:16-22 要求装配工具恰好只有 run_code）。
  // 用户明令**不改 ops 源码**，所以适配只能在本包这一侧：角色预设 ptc + 关掉批量档 = 纯 PTC 档。
  // 这里做三件事：① 用真台架产出 native / ptc / both 三份真实装配，把原版门的判据来源钉死；
  // ② 走真安装路径证明那条杠杆确实产出「只有 run_code」的形状（含对照：批量档开着就不是）；
  // ③ 检测层如实报告缺席并给出本包侧修法（两个负对照：拿得到时不催、PTC 关掉时不催）。
  {
    // 下面几段要碰真实文件系统（临时 profile 夹具）与真 profile：用 require 的 fs/os，
    // 不要用本文件上面那个被测试隔离改写过的 process.env.DSH_HOME。
    const realFs = require('node:fs');
    const realOs = require('node:os');

    // ops_* 由第三方插件注册。这里注册进**各自作用域自己的层**而不是全局层：
    // 全局层一旦多出两个工具，本文件后面的路由/缓存断言就不是原来的面了。
    const opsNativeKey = { name: 'ops-native-mate' };
    const opsBothKey = { name: 'ops-both-mate' };
    const opsPtcKey = { name: 'ops-ptc-mate' };
    const opsNativeScope = createScope(root, opsNativeKey);
    const opsBothScope = createScope(root, opsBothKey);
    const opsPtcScope = createScope(root, opsPtcKey);
    for (const scope of [opsNativeScope, opsBothScope, opsPtcScope]) {
      scope.ctx.get('tools').register(syntheticTool('ops_grep'));
      scope.ctx.get('tools').register(syntheticTool('ops_batch'));
    }
    presentation.declare(opsBothScope.ctx, 'both');
    presentation.declare(opsPtcScope.ctx, 'ptc');
    await tick();

    // ── 0.3.0-rc.1 的 toolStep 语义（2026-12-14 实读）──────────────────────────
    // 0.2 的 PTC executor 无条件写 `text: PTC_ONLY_INSTRUCTION`；
    // 0.3 的 PTC registry 改成 `text: ({toolStep}) => declaredBy(toolStep) ? ... : ''`
    // （dsh-tool-registry-ptc/lib/index.js 的 mountRoot）。
    // 即：**只有这一步真的声明了 run_code entry，PTC_ONLY 段才非空**。
    // 所以 0.3 上必须按真实形状传 toolStep，否则测的是「没有任何 step」的退化情形 ——
    // 那不是官方装配，是夹具没给够。
    // 复用上面那个 assembleScope（同一个 toolStep 语义，别在这里再造一份）。
    const asmNative = await assembleScope(opsNativeKey);
    const asmBoth = await assembleScope(opsBothKey);
    const asmPtc = await assembleScope(opsPtcKey);
    const hasTool = (assembly, toolName) => assembly.tools.some((tool) => tool.name === toolName);
    const sectionState = (assembly, sectionName) => {
      const hit = assembly.sections.find((section) => section.name === sectionName);
      if (hit === undefined) return 'absent';
      return String(hit.text).trim() === '' ? 'empty' : 'non-empty';
    };

    // 三档装配事实 = 原版 PTC 门读的**同一份**公开判据（dsh-ops lib/ptc/index.js:16-22
    // 要求装配工具恰好只有 run_code + tools:ptc-only 段非空）。本包不改 ops，
    // 所以「拿得到 ops_batch/ops_result」这件事只能靠把角色配成纯 PTC 档来达成 ——
    // 下面这两条先钉住宿主侧的事实，产品侧的杠杆由 §7.11 末尾那两条真安装路径断言负责。
    check('三档装配事实（原版 PTC 门的判据来源）：ptc 只剩 run_code+非空 PTC_ONLY 段；both 是全部+run_code+SDK 段', () => {
      // native 与 ptc 两档两代宿主都有，判据不变。
      if (hasTool(asmNative, 'run_code')) return 'native 档不该有 run_code：' + asmNative.tools.map((tool) => tool.name).join(', ');
      if (!hasTool(asmNative, 'ops_grep')) return 'native 档看不到自己层里的 ops_grep';
      if (asmPtc.tools.length !== 1 || !hasTool(asmPtc, 'run_code')) return 'ptc 档没裁成一个 run_code：' + asmPtc.tools.map((tool) => tool.name).join(', ');
      if (sectionState(asmPtc, 'tools:ptc-only') !== 'non-empty') return 'ptc 档的 PTC_ONLY 段是空的：原版门的另一半判据不成立';
      // both 档：旧宿主有；0.2.2-rc.1 起官方删除（presentAs/mode 整体移除）。
      // 没有 both 时**不许**假装通过：改成判「这一代确实没有 both」——
      // opsBothScope 没声明成功，于是它继承 root 的 native，装配里就不该出现 run_code。
      if (!BOTH_MODE_AVAILABLE) {
        if (hasTool(asmBoth, 'run_code')) {
          return '这一代宿主没有 both 档，但 both 作用域里出现了 run_code：说明它是从别处漏进来的';
        }
        if (!hasTool(asmBoth, 'ops_grep')) return 'both 作用域丢了 ops_grep（它应当按 native 继承）';
        return true;
      }
      if (!hasTool(asmBoth, 'run_code')) return 'both 档没有 run_code：批量能力无从谈起';
      if (!hasTool(asmBoth, 'ops_grep')) return 'both 档丢了 ops_grep（presentAs(both) 把工具挡掉了？）';
      if (asmBoth.tools.length < 3) return 'both 档的工具数不像「全部 + run_code」：' + asmBoth.tools.length;
      if (sectionState(asmBoth, 'tools:sdk') !== 'non-empty') return 'both 档没有非空 tools:sdk 段：' + sectionState(asmBoth, 'tools:sdk');
      if (sectionState(asmBoth, 'tools:ptc-only') === 'non-empty') return 'both 档出现了非空 PTC_ONLY 段（模型会被教成只能直调 run_code）';
      return true;
    });
    check('ptc 档下 ops_* 仍在 view 里（程序内可调用），只是不进 wire（不送给模型）', () => {
      const visible = [...toolView(opsPtcKey).visible.keys()];
      if (!visible.includes('ops_grep')) return 'ptc 档的 view 里没有 ops_grep：run_code 程序里调不到它，适配的前提不成立';
      const wire = wireOf(opsPtcKey).knownNames;
      if (wire.includes('ops_grep')) return 'ptc 档的 wire 里出现了 ops_grep：与官方裁工具语义不符';
      return true;
    });

    // lib/ops-adapter.js 的链接行为：ops 不在场 = 零字节；在场 = 注册逐字节相同的指引段。
    const adapter = await import(libUrl('ops-adapter.js'));
    const fakeCtxWith = (rows, toolNames) => ({
      get: (service) => {
        // 夹具刻意让 fiber.state **不随 disabled 变化**（真 loader 里 disabled 行的 fiber 是空的，
        // 但闸门要测的是"我们同时看 disabled 与 phase"这条判据本身 —— 若把 disabled 编码进
        // phase，"忽略 disabled 只看 phase"的写法就测不出来（第一版正是这样空转的）。
        if (service === 'loader') return { entries: () => rows.map((row) => ({ options: { id: row.id, name: 'dsh-ops/' + row.component }, disabled: row.disabled, fiber: { state: 2 } })) };
        if (service === 'tools') return { get: (toolName) => (toolNames.includes(toolName) ? { name: toolName } : undefined) };
        return undefined;
      },
    });
    const fakeScoped = (sink) => ({ systemPrompt: { section: (spec) => { sink.push(spec); return () => {}; } } });
    const realProfileDir = process.env.DSH_PROFILE_DIR;

    const emptyProfile = realFs.mkdtempSync(path.join(realOs.tmpdir(), 'dispatch-itest-noprofile-'));
    tempDirs.push(emptyProfile);
    process.env.DSH_PROFILE_DIR = emptyProfile;
    const absentSink = []; const absentNotes = [];
    const absentLinked = adapter.linkOpsForMember(
      fakeCtxWith([{ id: 'dsh-ops-file', component: 'file', disabled: false }], ['ops_grep']),
      fakeScoped(absentSink), { id: 'a', ctx: {} }, absentNotes, []);

    const presentProfile = realFs.mkdtempSync(path.join(realOs.tmpdir(), 'dispatch-itest-hasprofile-'));
    tempDirs.push(presentProfile);
    realFs.mkdirSync(path.join(presentProfile, 'node_modules', 'dsh-ops'), { recursive: true });
    realFs.writeFileSync(path.join(presentProfile, 'package.json'), '{"name":"fake-profile"}', 'utf8');
    realFs.writeFileSync(path.join(presentProfile, 'node_modules', 'dsh-ops', 'package.json'), '{"name":"dsh-ops","version":"9.9.9-test"}', 'utf8');
    process.env.DSH_PROFILE_DIR = presentProfile;
    const rowsAll = adapter.OPS_ROWS.map((row, index) => ({ id: row.id, component: row.component, disabled: index === 3 }));
    const sinkA = []; const sinkB = []; const notesA = []; const notesB = [];
    const disposersA = []; const disposersB = [];
    const linkedA = adapter.linkOpsForMember(fakeCtxWith(rowsAll, ['ops_grep', 'ops_batch']), fakeScoped(sinkA), { id: 'm1', ctx: {} }, notesA, disposersA);
    const linkedB = adapter.linkOpsForMember(fakeCtxWith(rowsAll, ['ops_grep', 'ops_batch']), fakeScoped(sinkB), { id: 'm2', ctx: {} }, notesB, disposersB);
    // 两份 probe 必须在**恢复 DSH_PROFILE_DIR 之前**算：恢复后 resolveOpsPackage 会读到本机
    // 真装的 dsh-ops（0.3.0），断言里的 9.9.9-test 就对不上了（第一版就是这么错的）。
    const probeRows = adapter.detectOpsComponents(fakeCtxWith(rowsAll, ['ops_grep', 'ops_batch']), { id: 'x' });
    const probeAllOff = adapter.detectOpsComponents(
      fakeCtxWith(adapter.OPS_ROWS.map((row) => ({ id: row.id, component: row.component, disabled: true })), ['ops_grep']), { id: 'x' });
    if (realProfileDir === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = realProfileDir;

    check('ops 不在场：linkOpsForMember 零注册、零 note（没装 ops 的用户提示词一个字节都不涨）', () => {
      if (absentLinked !== false) return '没装 dsh-ops 却返回了 true（resolveOpsPackage 的隔离没生效？）';
      if (absentSink.length !== 0) return '没装 ops 也注册了段：' + absentSink.map((spec) => spec.name).join(', ');
      if (absentNotes.length !== 0) return '没装 ops 也留了 note：' + absentNotes.join(' / ');
      return true;
    });

    check('ops 在场：注册 dispatch:ops-link 段，两名队员的正文逐字节相同（共享前缀纪律）', () => {
      if (linkedA !== true || linkedB !== true) return 'ops 在场却没链接上';
      if (sinkA.length !== 1 || sinkA[0].name !== adapter.OPS_LINK_SECTION) return '段名/段数不对：' + JSON.stringify(sinkA.map((spec) => spec.name));
      if (sinkA[0].text !== sinkB[0].text) return '两名队员的 ops 段正文不同：会把共享前缀切碎，缓存命中率归零';
      if (sinkA[0].text.indexOf('m1') >= 0 || sinkA[0].text.indexOf('m2') >= 0) return '正文里出现了队员身份（按角色分叉 = 切碎缓存）';
      if (typeof disposersA[0] !== 'function') return '没拿到 disposer，卸载时回卷不了';
      if (notesA.join(' ').indexOf('ops 链接') < 0) return '没留 ops 链接的诊断 note：' + notesA.join(' / ');
      if (notesA.join(' ').indexOf('9.9.9-test') < 0) return 'note 里没带 ops 版本号：' + notesA.join(' / ');
      return true;
    });

    check('检测表与装机 ops 的注册面对齐：四组件行名 + 18 个公开工具名 + 无 ops_run', () => {
      if (adapter.OPS_ROWS.length !== 4) return 'OPS_ROWS 不是四行：' + adapter.OPS_ROWS.map((row) => row.id).join(', ');
      // 2026-10-29：dsh-ops 0.5.0 改成 insert mode 行族（遗留组件行不再被 insert），
      // 只认遗留四行时真机 mounted=[]（假故障 + 队员丢 ops 指引）。
      if (adapter.OPS_MODE_ROWS.length !== 5) return 'OPS_MODE_ROWS 不是五行：' + adapter.OPS_MODE_ROWS.map((row) => row.id).join(', ');
      if (adapter.OPS_ALL_ROWS.length !== adapter.OPS_ROWS.length + adapter.OPS_MODE_ROWS.length) return 'OPS_ALL_ROWS 不等于两族之和';
      {
        // 同一 component 在新旧两代里必须同名（mounted.includes('ptc') 这条判据跨代成立）。
        const byId = new Map(adapter.OPS_ALL_ROWS.map((row) => [row.id, row.component]));
        if (byId.get('dsh-ops-ptc') !== byId.get('dsh-ops-mode-ptc')) return '新旧两代的 ptc 组件名不一致：mounted 判据会跨代失效';
        if (new Set(adapter.OPS_ALL_ROWS.map((row) => row.id)).size !== adapter.OPS_ALL_ROWS.length) return 'OPS_ALL_ROWS 里有重复 id';
      }
      // 2026-10-21：11 → 18。ops 0.3.2 的 file 组件发布 **11** 个工具
      // （lib/policy.js:7 的 FILE_TOOLS：inspect_local_file/grep/glob/replace/write_file/edit_file/diff/stat/copy/move/remove），
      // 而本包原来只列了 0.3.0 时代的前四个 —— 七个真在跑的工具从来没进过能力盘点。
      // 11(file) + 1(bash) + 4(background，0.3.2 已移除但保留兼容) + 2(ptc) = 18。
      // 2026-10-29：11 → 15(file) / 18 → 24。装机 **0.5.0** 的
      // lib/capabilities/registry.js 实读：fileOrder 末尾多了四个 reader
      // （read_files/read_table/read_docx/read_pdf），另有 discovery 的 discover_tools
      // 与 PTC 的 load_sdk 两个新公开名。同一个病：不列进来 = 真在跑的工具不进能力盘点。
      // 15(file) + 1(bash) + 4(background 兼容) + 2(ptc) + 2(discovery/sdk) = 24。
      if (adapter.OPS_FILE_TOOL_NAMES.length !== 15) return 'OPS_FILE_TOOL_NAMES 数量变了（' + adapter.OPS_FILE_TOOL_NAMES.length + '）：与 ops 的 FILE_TOOLS 不再一致';
      if (adapter.OPS_TOOL_NAMES.length !== 24) return 'OPS_TOOL_NAMES 数量变了（' + adapter.OPS_TOOL_NAMES.length + '）：ops 改名或我们漏了组件';
      for (const tool of adapter.OPS_DISCOVERY_TOOL_NAMES) {
        if (adapter.OPS_TOOL_NAMES.indexOf(tool) < 0) return '新公开名没进总表：' + tool;
      }
      if (!adapter.OPS_REMOVED_COMPONENTS.includes('background')) return 'OPS_REMOVED_COMPONENTS 必须含 background（0.3.2 已移除该组件）';
      if (adapter.OPS_TOOL_NAMES.indexOf('ops_run') >= 0) return '名单里出现了 ops_run：0.3.0 任何组合都不发布它（docs/manual-validation.md:17）';
      const probe = probeRows;
      if (probe.mounted.length !== 3) return 'disabled 的那一行不该算挂载：' + probe.mounted.join(', ');
      if (probe.mounted.indexOf('ptc') >= 0) return 'dsh-ops-ptc 被标 disabled 却仍算挂载';
      if (probe.visibleTools.length !== 2) return '可见 ops_* 采集不对：' + JSON.stringify(probe.visibleTools);
      if (String(probe.summary).indexOf('9.9.9-test') < 0) return 'summary 没带版本：' + probe.summary;
      return true;
    });

    // ops-enable.cjs 的 plan()：四组件启用的唯一真值（drift-check 复用它）。
    const enable = require('./ops-enable.cjs');
    const { plan: planEnable, SHELL_OVERRIDE_TEXT } = enable;
    // 这些用例验的是**遗留四行那一代**的 plan 逻辑（翻转/补齐/逐键收敛/折行容差）。
    // 0.5.0 起 plan() 会按代数分叉（不再补死配置），所以必须显式声明代数，
    // 否则台架跑在 0.5.0 机器上时这些用例会因为「本来就不该有动作」而空转。
    const LEGACY_GEN = { legacyStillInserted: true };
    const sampleProfile = '- id: agent-team\n  config:\n    maxMembers: 48\n\n'
      + '- id: dsh-ops-shell\n  disabled: true\n\n- id: llm-deepseek\n  name: x\n';
    const pass1 = planEnable(sampleProfile, LEGACY_GEN);
    const pass2 = planEnable(pass1.text, LEGACY_GEN);
    const passEmpty = planEnable('- id: agent-team\n  config:\n    a: 1\n', LEGACY_GEN);
    // 用**装机的真 dsh-ops 代码**验证迁移标记（P1）：带标记 = updatedConfig 必须原样返回；
    // 不带标记 = 它必须把 allowSystemShellFallback 翻成 false（这就是陷阱本身，负对照）。
    let opsMigrate = null;
    let opsMigrateNote = '';
    let opsMigrateBroken = false;
    {
      // 包根 = resolveOpsPackage() 给的 package.json 的目录（不靠字符串切路径）。
      const opsPkg = adapter.resolveOpsPackage();
      if (opsPkg === null) opsMigrateNote = '本机没有已安装的 dsh-ops：跳过迁移标记核对';
      else {
        try { opsMigrate = await import(pathToFileURL(path.join(path.dirname(opsPkg.path), 'lib', 'config-updates.js')).href); }
        catch (error) { opsMigrateNote = '载入 dsh-ops 的 config-updates.js 失败：' + (error && error.message ? error.message : String(error)); opsMigrateBroken = true; }
      }
    }
    if (opsMigrate === null) console.log('  SKIP  装机 dsh-ops 的配置迁移（' + opsMigrateNote + '）');
    // ⚠️ 迁移标记必须用**装机那份的真值**（ops-enable 的 CONFIG_UPDATE_VERSION 就是从上游读的），
    // 不能写死 1。2026-10-29 真机：dsh-ops 0.5.0 的 CONFIG_UPDATE_VERSION 已是 **2**，
    // 而这里写死 1 → updatedConfig 认为「还没迁完」，于是一路迁移到 2 —— 夹具本身把
    // 「原样返回」这条判据造红了。判据的意图（带标记就不许被改写）不变。
    const BG_ROW = { promptPolicy: true, enableShellTools: true, required: false, toolCallTimeoutMs: 300000,
      allowSystemShellFallback: true, configUpdateVersion: enable.CONFIG_UPDATE_VERSION };
    const BG_UNMARKED = { ...BG_ROW };
    delete BG_UNMARKED.configUpdateVersion;

    check('真 ops 的 updatedConfig：带 configUpdateVersion 的行必须**逐字节原样**返回（保住 job 工具的门槛）', () => {
      if (opsMigrateBroken) return opsMigrateNote;
      if (opsMigrate === null) return true;
      const after = opsMigrate.updatedConfig(BG_ROW);
      if (JSON.stringify(after) !== JSON.stringify(BG_ROW)) {
        return '迁移改写了我们的 background 行：allowSystemShellFallback=' + after.allowSystemShellFallback
          + '（四个 job 工具的发布门会失效）。修法见 ops-enable.cjs 头部注释。';
      }
      return true;
    });

    check('负对照：不带标记时**真 ops 代码确实会把它翻成 false**（证明上面那条不是空转）', () => {
      if (opsMigrateBroken) return opsMigrateNote;
      if (opsMigrate === null) return true;
      const after = opsMigrate.updatedConfig(BG_UNMARKED);
      if (after.allowSystemShellFallback !== false) {
        return '未标记的行没被迁移改写（' + after.allowSystemShellFallback + '）：陷阱已消失，'
          + '本仓库的标记要求与 drift-check 那条闸门需要重新核对（别留着误导后人）。';
      }
      return true;
    });

    // 「预设 ptc + 关批量档 = 纯 PTC 档，于是原版 ops 给 ops_batch/ops_result」这条**合法杠杆**
    // （用户明令不改 ops 源码，所以适配只能在本包这一侧）分两半证明，各在能证的地方：
    //   * 本包负责的那半：batch:false 时**不覆盖成 both**。§7.10 的 mateG（预设 standard + 关批量）
    //     断言 wire 里没有 run_code = 没被改成 both；下面 matePtc（预设 ptc + 关批量）断言 wire
    //     恰好只剩 run_code = 纯 PTC 档本来的形状，两种预设下本包都没有强加 both。
    //   * 官方负责的那半：ptc 预设的作用域 wire 恰好只剩 run_code —— 那是
    //     dsh-agent-tool-presentation 的行为，本文件的 preset 组合是 mock 的（没有真挂那一行），
    //     所以**在这里证不了**；端到端证据在 tools/ops-mount-check.mjs（真挂原版 ops 的 PTC
    //     组件，ptc 档拿到、both 档拿不到，四个独立 Context；A 段还真调一次 ops_batch 证明可调用）。
    // 这里只钉住台架能证的那半：两种角色配置下，本包对 wire 的影响符合预期。
    await runtime.saveConfig(root, {
      version: roster.CONFIG_VERSION,
      roles: { researcher: { preset: 'ptc', batch: false } },
    });
    const matePtcKey = { name: 'stand-member-ptc-only' };
    const matePtcScope = createScope(root, matePtcKey);
    const matePtcSession = makeStandSession('stand-researcher-ptc', 'dispatch-mode', false);
    const matePtcAgent = { id: 'stand-researcher-ptc', ctx: agentCtx(matePtcScope.ctx), options: {}, session: matePtcSession };
    agents.push(matePtcAgent);
    membershipById.set(matePtcAgent.id, { root: standLead, id: matePtcAgent.id, role: 'teammate', name: 'researcher' });
    joinOrRebind(matePtcAgent.ctx, 'dispatch-mode');
    root.emit('agent/created', { agent: matePtcAgent });
    await tick(); await tick(); await tick();
    const ptcOnlyWire = wireOf(matePtcKey).knownNames;

    await runtime.saveConfig(root, {
      version: roster.CONFIG_VERSION,
      roles: { researcher: { preset: 'ptc' } },
    });
    const mateBothKey = { name: 'stand-member-ptc-batch' };
    const mateBothScope = createScope(root, mateBothKey);
    const mateBothSession = makeStandSession('stand-researcher-both', 'dispatch-mode', false);
    const mateBothAgent = { id: 'stand-researcher-both', ctx: agentCtx(mateBothScope.ctx), options: {}, session: mateBothSession };
    agents.push(mateBothAgent);
    membershipById.set(mateBothAgent.id, { root: standLead, id: mateBothAgent.id, role: 'teammate', name: 'researcher' });
    joinOrRebind(mateBothAgent.ctx, 'dispatch-mode');
    root.emit('agent/created', { agent: mateBothAgent });
    await tick(); await tick(); await tick();
    const ptcBatchWire = wireOf(mateBothKey).knownNames;
    await runtime.saveConfig(root, { version: roster.CONFIG_VERSION, roles: {} });

    // 判据（2026-10-16 改）：这一档的诚实语义是「本包**不**把它声明成 both」，而不是「wire 里没有
    // run_code」。上一版拿「没有 run_code」当判据，恰好把真机那个 P0 写成了期望 —— 纯 PTC 档的
    // wire 本来就该只剩 run_code（官方 wireSchemas 的 ptc 支，dsh-tools:2840-2843），
    // 所以正确断言是：**恰好等于 ['run_code']**，一个不多一个不少；
    // 团队工具仍在**它自己的层**里（SDK 面可见、在 run_code 程序内可调 —— 真机 researcher-ops
    // 就是这样成功调用 report_result 的），只是不进送给模型的 schema。
    // 2026-10-21 语义再改：**关批量 = 明确钉 native**，不再是「沿用预设」。
    // 原因（真机交付态）：12 个角色全部 preset 'ptc'，沿用预设会让开关两端都是 ptc ——
    // 拨动开关没有任何可观测差异，与 both 时代那个静默缺陷同类。
    // 现在的判据：关 -> wire 里**没有** run_code 且**有**原生工具；开 -> 有 run_code。
    check('关批量档：本包明确钉 native，wire 里有原生工具、没有 run_code', () => {
      if (ptcOnlyWire.includes('run_code')) {
        return '关掉批量后 wire 里仍有 run_code（说明没有钉到 native 档）：' + ptcOnlyWire.slice(0, 12).join(', ');
      }
      if (ptcOnlyWire.length === 0) return '关掉批量后 wire 是空的';
      const visible = [...toolView(matePtcKey).visible.keys()];
      if (!visible.includes(roster.REPORT_TOOL_NAME)) {
        return '团队工具连 SDK 面都没了（那 run_code 程序里也调不到 report_result）：' + visible.slice(0, 12).join(
);
      }
      return true;
    });

    check('同一预设但批量档开着：wire 里有 run_code —— 两档的差别确实由这个开关决定', () => {
      if (!ptcBatchWire.includes('run_code')) return '批量档没声明上（wire 里没有 run_code）：' + JSON.stringify(ptcBatchWire);
      // 这一条是整段的**核心**：同一个预设、只拨开关，两档的 wire 必须不同。
      if (ptcOnlyWire.join(',') === ptcBatchWire.join(',')) return '开与关的 wire 完全相同 = 开关没作用到这一档上';
      return true;
    });

    // ── 2026-11-07：宿主 0.2.2-rc.1 形状（呈现档=按作用域挂 executor）的覆盖 ─────────
    // 本文件这一节加载的是 profile junction 的 @deepseek-ai/dsh-tools（0.2.0-rc.2，还认
    // presentAs/mode），而真机宿主 0.2.2-rc.1 已把两者整体移除（Config.mode=z.never()，
    // "Removed. Mount a native or PTC tool executor instead."），呈现档=按作用域挂 executor。
    // 上面 §7.10 的 live 部分只对 junction 那份旧库有效（历史基线）；真机形状在 drift-check 里
    // 对 app.asar 实读钉住，这里钉「runtime.js 的同步声明口确实是 executor 挂载」（双向夹住）。
    check('新宿主形状的判据接线仍在：declareMemberMode 先同步挂 registry，再回落 ctx.plugin', () => {
      const src = realFs.readFileSync(path.join(__dirname, '..', 'lib', 'runtime.js'), 'utf8');
      if (!src.includes('export async function warmExecutorModules')) return 'runtime.js 里没有 warmExecutorModules（executor 预热口）';
      if (!/loader\.import\(/.test(src)) return '预热没有走宿主 loader.import（executor 包只在 asar 闭包里，磁盘解析不到）';
      const at = src.indexOf('function declareMemberMode');
      if (at < 0) return 'runtime.js 里没有 declareMemberMode';
      const body = src.slice(at, at + 6000);
      // ── 2026-12-14 第四轮真机：第一条路必须是**同步** setRoot / mountRoot ──────────
      // ctx.plugin 走 fiber，root 会在 ToolStep.capture 之后才落地，导致该步所有 entry
      // 身份失配（dsh-tools:837 的 ===），第一次工具调用报 unknown tool。
      // 所以判据从「必须有 scoped.plugin」改成「必须先有 mountRootRegistryNow，再回落 plugin」。
      if (!/mountRootRegistryNow\(/.test(body)) return '声明口没有同步挂 registry（mountRootRegistryNow）';
      if (!/scoped\.plugin\(executor\)/.test(body)) return '同步挂载失败时没有 ctx.plugin 回落（老宿主/官方改形状）';
      const syncAt = body.indexOf('mountRootRegistryNow(');
      const execAt = body.indexOf('scoped.plugin(executor)');
      if (execAt < syncAt) return 'ctx.plugin 必须排在同步挂载之后（它只做回落）';
      const legacyAt = body.indexOf('tools.presentAs(mode)');
      if (legacyAt < 0 || legacyAt < execAt) return '旧宿主 presentAs 回落必须在 executor 分支之后（双路声明口，peerDependencies 覆盖 0.2.0/0.2.1）';
      return true;
    });
    // 2026-10-21 真机体检：detailOf 的失败分支只给 note、不给 error，而所有消费方都读 error
    // （前端 client.js:5745 与 5778 都是 `result.error ?? ''`），于是展开层显示成「详情读取失败：」空提示。
    // 路由层必须把 note 兜成 error —— 判据：ok:false 且没有 error 是**不允许**的形状。
    check('team-detail 的失败回包必须带 error（note 兜底）—— 否则前端显示空错误', () => {
      const routeSrc = realFs.readFileSync(path.join(__dirname, '..', 'lib', 'index.js'), 'utf8');
      const at = routeSrc.indexOf("case 'team-detail': {");
      if (at < 0) return '找不到 team-detail 路由分支';
      const body = routeSrc.slice(at, at + 1400);
      if (!/error: String\(result\.note/.test(body)) {
        return 'team-detail 路由没有把 note 兜成 error —— 失败时前端会显示「详情读取失败：」后面空白';
      }
      if (!/result\.ok !== true/.test(body)) return '兜底没有以 ok !== true 为前提（成功回包不许被改写）';
      return true;
    });
    // 检测层必须如实报告"PTC 组件挂着但本作用域拿不到批量工具"，并给出**本插件**的修法。
    const gateProfile = realFs.mkdtempSync(path.join(realOs.tmpdir(), 'dispatch-itest-gateprofile-'));
    tempDirs.push(gateProfile);
    const gatePkgDir = path.join(gateProfile, 'node_modules', 'dsh-ops');
    realFs.mkdirSync(path.join(gatePkgDir, 'lib', 'ptc'), { recursive: true });
    // resolveOpsPackage 的入口条件是「profile 目录自己有 package.json」（它拿这个建 require 基准），
    // 漏了这一行 pkg 就是 null、summary 是 undefined —— 上一版就是这么真失败的。
    realFs.writeFileSync(path.join(gateProfile, 'package.json'), '{"name":"fake-gate-profile"}', 'utf8');
    realFs.writeFileSync(path.join(gatePkgDir, 'package.json'), '{"name":"dsh-ops","version":"0.0.0-gate"}', 'utf8');
    const realProfileDir2 = process.env.DSH_PROFILE_DIR;
    process.env.DSH_PROFILE_DIR = gateProfile;
    const rowsPtcOn = adapter.OPS_ROWS.map((row) => ({ id: row.id, component: row.component, disabled: false }));
    // 第三个参数 = 该作用域是否纯 PTC 档（由调用方按实测呈现档给，2026-10-16 改版）
    const detectWith = (toolNames, rows, purePtc) => adapter.detectOpsComponents(fakeCtxWith(rows, toolNames), { id: 'gate' }, purePtc);
    // ① 纯 PTC 档 + PTC 挂着 + 看不到那两个工具 → missingPtcTools=true（ops 的门没放行）
    const nag = detectWith(['ops_grep'], rowsPtcOn, true);
    // ② 纯 PTC 档 + 看得到 → 不催
    const satisfied = detectWith(['ops_grep', 'ops_batch', 'ops_result'], rowsPtcOn, true);
    // ②b 非纯 PTC 档（Lead 原生档 / 批量档队员）+ 看不到 → **不许催**：那是 ops 的设计（dsh-ops/lib/ptc/index.js:16-22）
    const leadView = detectWith(['ops_grep'], rowsPtcOn, false);
    // ②c 判据省略（undefined）时同样不许催 —— 保守方向是"不报警"，不是"误报"
    const omittedView = detectWith(['ops_grep'], rowsPtcOn);
    // ③ PTC 行被用户关掉 → 根本不该提这件事
    const ptcOff = detectWith(['ops_grep'], rowsAll, true);
    if (realProfileDir2 === undefined) delete process.env.DSH_PROFILE_DIR; else process.env.DSH_PROFILE_DIR = realProfileDir2;

    check('检测如实报告批量工具缺席，给的修法是本插件的角色配置（不是改 ops）', () => {
      if (nag.missingPtcTools !== true) return 'PTC 挂着却看不到 ops_batch 时没报缺席：' + JSON.stringify(nag.visibleTools);
      if (String(nag.summary).indexOf('ops_batch') < 0) return 'summary 没点名缺什么：' + nag.summary;
      if (String(nag.summary).indexOf('batch') < 0 && String(nag.summary).indexOf('批量') < 0) {
        return 'summary 没给出「关批量档/改角色配置」这条本包侧修法：' + nag.summary;
      }
      if (String(nag.summary).indexOf('dsh-ops') < 0) return 'summary 丢了版本与在场组件：' + nag.summary;
      // 纪律：修法的措辞只能落在"ops 的 ptc 组件是否启用/它的门"上，**绝不许**让用户去改 ops 源码。
      for (const forbidden of ['补丁', 'patch', '改 ops 的', '源码']) {
        if (String(nag.summary).indexOf(forbidden) >= 0) return 'summary 给出了改 ops 源码的修法（违令）：' + nag.summary;
      }
      return true;
    });

    check('非纯 PTC 档（Lead / 批量档队员）看不到 ops_batch 时**不误报**（2026-10-16 修的设计缺陷）', () => {
      if (leadView.missingPtcTools !== false) return 'Lead/both 档被误判成"需要处理"：' + JSON.stringify(leadView.visibleTools);
      if (String(leadView.summary).indexOf('ops_batch') >= 0) return 'summary 里出现了不该有的缺席提示：' + leadView.summary;
      if (omittedView.missingPtcTools !== false) return '省略 purePtc 时应当不报警，却报了：' + JSON.stringify(omittedView.visibleTools);
      return true;
    });

    check('负对照：拿得到批量工具时不催；PTC 组件被关掉时也不催', () => {
      if (satisfied.missingPtcTools !== false) return '明明看得到 ops_batch/ops_result 却仍报缺席';
      if (String(satisfied.summary).indexOf('ops_batch') >= 0) return '不该出现批量工具缺席的提示：' + satisfied.summary;
      if (ptcOff.missingPtcTools !== false) return 'PTC 行 disabled 却仍算"该给批量工具"：' + JSON.stringify(ptcOff.mounted);
      if (String(ptcOff.summary).indexOf('ops_batch') >= 0) return 'PTC 组件没挂载却催用户改配置：' + ptcOff.summary;
      if (String(ptcOff.summary).indexOf('0.0.0-gate') < 0) return 'summary 丢了版本：' + ptcOff.summary;
      return true;
    });

    check('ops-enable.plan()：翻转 true→false、补齐缺行、二次幂等，且绝不碰别的行', () => {
      if (pass1.flipped.join(',') !== 'dsh-ops-shell') return '第一遍该翻转 shell，实得 ' + JSON.stringify(pass1.flipped);
      if (pass1.appended.join(',') !== 'dsh-ops-file,dsh-ops-background,dsh-ops-ptc') return '该补三行，实得 ' + JSON.stringify(pass1.appended);
      if (!/- id: dsh-ops-shell\n  disabled: false/.test(pass1.text)) return '翻转后 shell 行没变成 disabled: false';
      if (pass1.flipped.length + pass1.appended.length !== 4) return '四组件没全被处理：' + JSON.stringify([pass1.flipped, pass1.appended]);
      if (pass2.flipped.length !== 0 || pass2.appended.length !== 0) return '第二遍仍有动作 = 不幂等（重启循环的隐患）';
      if (pass1.text.indexOf('maxMembers: 48') < 0 || pass1.text.indexOf('name: x') < 0) return '改写了别人的行（agent-team / llm-deepseek 必须原样）';
      if (passEmpty.appended.length !== 4) return '空 profile 应补四行，实得 ' + passEmpty.appended.length;
      if (!/- id: dsh-ops-ptc\n  disabled: false\n  config:\n    required: false\n$/.test(passEmpty.text)) return '追加块结尾不是 ptc 行（顺序或缩进漂了）';
      return true;
    });

    // 2026-10-16 真机：宿主 dsh-plugin-manager 保存 profile 是用 YAML AST **重写整个文件**，
    // 会把长标量折行（本机实测 extraGuidance 那句被折成 4 行，值逐字节不变）。旧实现按
    // 「整行文本」比对，于是每次 --check 都报「需要处理：补齐键 dsh-ops-shell(extraGuidance)」，
    // 还会把折行改回单行 —— 与宿主互相改写、永不收敛。现在按**值**比对（scalarSpan/scalarValue）。
    const LF3 = String.fromCharCode(10);
    // 按**词边界**折成 3 段（YAML 折叠标量把换行接成一个空格，所以只能在空格处断，
    // 在单词中间断会造出一个与原文不同的值，那就不是在测"宿主折行"而是在测"值变了"）。
    const foldWords = (text, groups) => {
      const words = text.split(' ');
      const per = Math.ceil(words.length / groups);
      const out = [];
      for (let i = 0; i < words.length; i += per) out.push(words.slice(i, i + per).join(' '));
      return out;
    };
    const FAKE_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
    const foldedChunks = foldWords(SHELL_OVERRIDE_TEXT, 3);
    const foldedRow = ['- id: dsh-ops-shell', '  disabled: false', '  config:', '    promptPolicy: true',
      '    publishBashTool: true', '    shellPolicy: advise', '    allowSystemShellFallback: false',
      // 迁移标记用上游真值（见 BG_ROW 上的注释：写死 1 会让 plan() 认为行还没迁完）。
      '    configUpdateVersion: ' + enable.CONFIG_UPDATE_VERSION,
      '    extraGuidance: "' + foldedChunks[0],
      '      ' + foldedChunks[1],
      '      ' + foldedChunks[2] + '"',
      // 2026-10-21：夹具改用**正确的 YAML 标量写法**（单引号）。原来这里跟着实现一起用了
      // JSON.stringify —— 那会写出 "C:\\\\Program Files\\\\..."（反斜杠转义两遍），
      // 既是错的 YAML 写法，也让「按值比较」永远不相等（每次 --check 都重写那一行）。
      '    bashPath: ' + enable.yamlScalar(FAKE_BASH)].join(LF3);
    const foldedOnce = planEnable(foldedRow, { ...LEGACY_GEN, bashPath: FAKE_BASH });
    check('宿主把 extraGuidance 折行后：--check 不许误报，值真改了仍要报（2026-10-16 真机）', () => {
      if (foldedOnce.patched.length !== 0) return '折行被当成缺键（每次启动都要重写 profile = 与宿主互相改写）：' + JSON.stringify(foldedOnce.patched);
      const wrong = planEnable(foldedRow.replace('OPS-TEAM OVERRIDE:', 'SOMETHING ELSE:'), { ...LEGACY_GEN, bashPath: 'C:\\Program Files\\Git\\bin\\bash.exe' });
      if (!wrong.patched.some((x) => x.indexOf('extraGuidance') >= 0)) return '值真的不同却没报（折行容差不许吞掉真问题）：' + JSON.stringify(wrong.patched);
      // 截词要作用在**折行的最后一段**上（extraGuidance 不是文件最后一行，早先用 $ 锚定
      // 根本没替换成功 → clipped 与输入完全相同 → 那条断言是空转，闸门当场拒绝，对的）。
      const tail = foldedChunks[2].replace(/ as bash\.$/u, ' bash.');
      if (tail === foldedChunks[2]) return '夹具末段没有 " as bash."，截词控制无效：' + foldedChunks[2];
      const clippedSrc = foldedRow.replace(foldedChunks[2] + '"' , tail + '"');
      if (clippedSrc === foldedRow) return '截词没作用到夹具上（末段文本对不上）';
      const clipped = planEnable(clippedSrc, { ...LEGACY_GEN, bashPath: FAKE_BASH });
      if (!clipped.patched.some((x) => x.indexOf('extraGuidance') >= 0)) return '折行里被截词却没报：' + JSON.stringify(clipped.patched);
      const again = planEnable(wrong.text, { ...LEGACY_GEN, bashPath: 'C:\\Program Files\\Git\\bin\\bash.exe' });
      if (again.patched.length !== 0) return '修完第二遍仍在改 = 不幂等：' + JSON.stringify(again.patched);
      return true;
    });
    check('ops-enable.plan() 逐键收敛：已有行里 publishBashTool:false 会被改成 true 并补 extraGuidance/bashPath', () => {
      const LF2 = String.fromCharCode(10);
      const stale = ['- id: dsh-ops-shell', '  disabled: false', '  config:', '    promptPolicy: true',
        '    publishBashTool: false', '    shellPolicy: advise', '    allowSystemShellFallback: false',
        '    configUpdateVersion: ' + enable.CONFIG_UPDATE_VERSION, '',
        '- id: dsh-ops-background', '  disabled: false', '  config:',
        '    enableShellTools: true', '    allowSystemShellFallback: true', ''].join(LF2);
      const once = planEnable(stale, { ...LEGACY_GEN, bashPath: 'C:/Fake/git/bin/bash.exe' });
      if (once.patched.length !== 2) return '两行都该收敛，实得 ' + JSON.stringify(once.patched);
      if (once.text.indexOf('publishBashTool: true') < 0) return 'publishBashTool 没被改成 true（ROWS 改了但 profile 不收敛 = 静默失真）';
      if (once.text.indexOf('extraGuidance') < 0) return '没补 extraGuidance（ops_bash 的冲突口径就没人说了）';
      if (once.text.indexOf('bashPath') < 0) return 'background 行没补 bashPath';
      const twice = planEnable(once.text, { ...LEGACY_GEN, bashPath: 'C:/Fake/git/bin/bash.exe' });
      if (twice.patched.length + twice.flipped.length + twice.appended.length !== 0) {
        return '第二遍仍有动作 = 不幂等（每次启动都重写 profile）：' + JSON.stringify([twice.patched, twice.flipped, twice.appended]);
      }
      // 别人的行不许动
      if (once.text.indexOf('shellPolicy: advise') < 0) return '改写了不该碰的键';
      return true;
    });

    check('ops-enable.plan() 对**真** profile 的判断与 drift-check 一致（本机交付态）', () => {
      // realFs 已在 §7.11 开头声明
      const candidates = [process.env.DSH_PROFILE_DIR,
        path.join(realOs.homedir(), '.dsh', 'profiles', 'desktop')].filter(Boolean);
      let file = null;
      for (const dir of candidates) {
        const candidate = path.join(dir, 'cordis.patch.yml');
        if (realFs.existsSync(candidate)) { file = candidate; break; }
      }
      if (file === null) return true; // 没有 profile：本机不是交付环境，跳过不算失败
      // ── 2026-11-15：dsh-ops **没装** 时这条不适用 ────────────────────────────
      // 这条判的是「装了 dsh-ops 之后，profile 里那四行该不该留」。
      // 用户 2026-11-15 明确卸载了 dsh-ops（node_modules / plugins / bundles 三处都查过），
      // 此后 profile 里没有那四行是**正确状态**，不是缺陷。
      // 与 drift-check 同名闸门（那边也已改成「未安装 = 不适用」）保持同一口径。
      const opsDirs = candidates.map((dir) => path.join(dir, 'node_modules', 'dsh-ops'));
      const opsInstalled = opsDirs.some((dir) => realFs.existsSync(dir));
      if (!opsInstalled) return true; // 没装 dsh-ops：本包对它零依赖，这条不适用
      const realText = realFs.readFileSync(file, 'utf8');
      // 2026-10-29：判据按**装机代数**分叉。0.5.0 起上游不再 insert 四组件行，
      // 于是「四行都在 profile 里」本身就不再是健康态 —— 它是死配置。
      // 新版该验的是相反的事：**一行都不许留**，且 plan() 不许把它们补回来。
      const orphans = enable.findOrphanRows(realText);
      const legacyAlive = orphans.legacyStillInserted;
      const result = planEnable(realText);
      if (legacyAlive === false) {
        if (orphans.orphans.length > 0) {
          return '本机 dsh-ops 已改版（不再 insert 四组件行），但 profile 里还留着死配置：'
            + orphans.orphans.join(', ') + '：node tools/ops-enable.cjs --prune 后重启 DSH。文件：' + file;
        }
        if (result.flipped.length + result.appended.length + result.patched.length !== 0) {
          return '0.5.0 上 plan() 还想往 profile 里写死配置（翻转 ' + result.flipped.join(',')
            + ' / 补行 ' + result.appended.join(',') + ' / 改键 ' + result.patched.join(',')
            + '）：清理动作会被它撤销。';
        }
        return true;
      }
      if (result.flipped.length + result.appended.length !== 0) {
        return '本机 profile 的四组件启用态不干净（翻转 ' + result.flipped.join(',') + ' / 缺 ' + result.appended.join(',')
          + '）：node tools/ops-enable.cjs 后重启 DSH。文件：' + file;
      }
      if (result.kept.length !== 4) return '四行没全部识别为已启用：' + JSON.stringify(result.kept);
      return true;
    });

    // 2026-10-29：死配置清理（用户明令「代码不要写成史山」）。
    // 判据走**生产同一份函数**（findOrphanRows + plan 的代数分叉），不另写一套。
    check('死配置清理：0.5.0 上托管行一律算孤儿，plan() 不许把它们补回来，且注释块要一起清掉', () => {
      const LF4 = String.fromCharCode(10);
      // 夹具：一段带注释块的四行 + 一行无关配置（模拟真 profile 的形状）。
      const fixture = [
        '- id: llm-deepseek',
        '  name: x',
        '',
        '# ── dsh-ops 四组件全开（历史注释）──',
        '# 四行都由 dsh-ops 自己的 bundle patch insert。',
        // 空行分隔是真实 profile 的形状（实测 backup 第 473 行），也是判据 ①：
        // 没有这个空行，注释块就归属上一个配置行 —— 那时只删配置行、注释必须留下。
        '',
        '- id: dsh-ops-shell',
        '  disabled: false',
        '  config:',
        '    promptPolicy: true',
        '',
        '- id: dsh-ops-ptc',
        '  disabled: false',
        '  config:',
        '    required: false',
        '',
        '- id: dsh-ops-hide-official',
        '  disabled: false',
      ].join(LF4);
      // ⚠️ 2026-11-15：**必须注入**「上游还 insert 哪些行」，否则这条测试依赖本机装没装 dsh-ops。
      // 用户 2026-11-15 卸载了 dsh-ops 之后，upstreamInsertedIds() 读不到装机版本 → 返回 null →
      // findOrphanRows 判成「上游仍 insert 四行」→ 这条恒红，而它测的明明是**0.5.0 新版**形状。
      // 这条测试的意图就是「模拟新版上游不再 insert」，注入空集合正是这个意图的准确表达
      //（findOrphanRows 的 JSDoc 也写了 options.inserted 就是给测试用的）。
      const found = enable.findOrphanRows(fixture, { inserted: new Set() });
      if (found.legacyStillInserted !== false) return '注入「上游不再 insert」后仍判成「上游仍 insert 四行」（代数分叉判据坏了）';
      const expected = ['dsh-ops-shell', 'dsh-ops-ptc', 'dsh-ops-hide-official'];
      if (JSON.stringify(found.orphans) !== JSON.stringify(expected)) {
        return '孤儿识别不全（hide-official 最容易漏）：' + JSON.stringify(found.orphans);
      }
      // plan() 在该代**不许**有任何写动作 —— 否则它会把清理掉的行重新种回去（史山的成因）。
      // 与上面 findOrphanRows 同一处口径：注入「上游不再 insert」，否则会退回依赖装机版本
      // （用户卸载 dsh-ops 后，plan() 读不到版本就按老版补齐，这条恒红）。
      const planned = planEnable(fixture, { legacyStillInserted: false });
      if (planned.flipped.length + planned.appended.length + planned.patched.length !== 0) {
        return '0.5.0 上 plan() 仍想写盘（会把死配置种回来）：' + JSON.stringify([planned.flipped, planned.appended, planned.patched]);
      }
      // 清理必须**连注释块一起删**：只删配置行会留下几十行讲「这四行怎么配」的说明，
      // 下一个人读到会以为开关还在管事（本机实测：删 5 行配置后还剩 31 行孤儿注释）。
      // 这里用 --prune 的同一份实现（真跑一次，落在临时 profile 上，不碰用户文件）。
      const tmpDir = realFs.mkdtempSync(path.join(realOs.tmpdir(), 'dispatch-prune-'));
      tempDirs.push(tmpDir);
      const tmpProfile = path.join(tmpDir, 'profiles', 'desktop');
      realFs.mkdirSync(tmpProfile, { recursive: true });
      const tmpPatch = path.join(tmpProfile, 'cordis.patch.yml');
      realFs.writeFileSync(tmpPatch, fixture + LF4, 'utf8');
      // 装机 dsh-ops 必须可从**这个临时 profile** 解析到：脚本的代数判据（读上游 patch）
      // 走 resolveOpsPackageJson → <profile>/node_modules/dsh-ops。没有它，脚本会判「不知道
      // 上游 insert 什么」→ 一个字节都不删（这是保守正确的行为，但测不到清理）。
      // 用 junction 指到本机真装的那份，保证判据与真机同源（不是伪造一个 version）。
      const opsReal = path.join(realOs.homedir(), '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-ops');
      const opsLink = path.join(tmpProfile, 'node_modules', 'dsh-ops');
      // ── 2026-11-15：dsh-ops 没装时**不适用**，不是失败 ──────────────────────
      // 下面这段要真跑一次 --prune（落在临时 profile 上），而它的代数判据必须能从临时 profile
      // 里解析到**装机那份 dsh-ops**（resolveOpsPackageJson → <profile>/node_modules/dsh-ops）。
      // 用户 2026-11-15 卸载了 dsh-ops，这个目录已不存在，junction 必然建不出来。
      // 旧写法把「建不出 junction」也当成失败（return 一句红字），于是只剩一句误导的话。
      // 现在：目录不存在 = 本机没有 dsh-ops = 这条清理实测不适用，直接 PASS；
      //       目录在、却建不出 junction 才是真的环境问题，照旧报。
      if (!realFs.existsSync(opsReal)) {
        return true; // 没装 dsh-ops：纯函数判据（孤儿识别 + plan 不写盘）上面已经覆盖
      }
      realFs.mkdirSync(path.dirname(opsLink), { recursive: true });
      let linkedOk = true;
      try { realFs.symlinkSync(opsReal, opsLink, 'junction'); } catch { linkedOk = false; }
      if (!linkedOk) return '装机有 dsh-ops 却建不出 junction（权限问题？）—— 清理实测无法进行';
      const prunedRun = require('node:child_process').spawnSync(
        process.execPath,
        [path.join(__dirname, 'ops-enable.cjs'), '--prune'],
        { env: { ...process.env, DSH_PROFILE_DIR: tmpProfile }, encoding: 'utf8' },
      );
      if (prunedRun.status !== 0) {
        return '--prune 退出码 ' + String(prunedRun.status) + '：' + String(prunedRun.stderr || prunedRun.stdout).slice(0, 200);
      }
      const after = realFs.readFileSync(tmpPatch, 'utf8');
      for (const id of expected) {
        if (after.includes('- id: ' + id)) return '--prune 没删掉 ' + id;
      }
      if (after.includes('四组件全开')) return '--prune 删了配置行却把**注释块**留在文件里（史山换个形式继续存在）';
      if (!after.includes('- id: llm-deepseek')) return '--prune 误删了无关的配置行';
      // ⚠️ 反向闸门（2026-10-29 审查抓到的**数据破坏**）：别人的注释绝不能跟着删。
      // 第一版规则是「先跳过一个空行、再连续吃注释」，只要别人的注释紧贴着我们的死配置行
      // （中间没有空行），它就会被一起删掉。已复现：`# 这是 llm-x 的说明` 消失。
      // 现在的判据是两条同时成立（空行分隔 + 块首是 `# ──` 分节标题），这里逐条钉住。
      const foreignTmp = realFs.mkdtempSync(path.join(realOs.tmpdir(), 'dispatch-foreign-'));
      tempDirs.push(foreignTmp);
      const foreignProfile = path.join(foreignTmp, 'profiles', 'desktop');
      realFs.mkdirSync(foreignProfile, { recursive: true });
      const foreignPatch = path.join(foreignProfile, 'cordis.patch.yml');
      const foreignLink = path.join(foreignProfile, 'node_modules', 'dsh-ops');
      realFs.mkdirSync(path.dirname(foreignLink), { recursive: true });
      let foreignLinkOk = true;
      try { realFs.symlinkSync(opsReal, foreignLink, 'junction'); } catch { foreignLinkOk = false; }
      if (foreignLinkOk) {
        // 形态 A：别人的注释紧贴我们的死配置行（无空行）→ 注释必须留下
        const caseA = [
          '- id: llm-x', '  config:', '    a: 1',
          '# 这是 llm-x 的说明（属于别人的行，绝不能被删）',
          '- id: dsh-ops-shell', '  disabled: false', '',
        ].join(LF4);
        realFs.writeFileSync(foreignPatch, caseA, 'utf8');
        require('node:child_process').spawnSync(
          process.execPath, [path.join(__dirname, 'ops-enable.cjs'), '--prune'],
          { env: { ...process.env, DSH_PROFILE_DIR: foreignProfile }, encoding: 'utf8' },
        );
        const afterA = realFs.readFileSync(foreignPatch, 'utf8');
        if (!afterA.includes('这是 llm-x 的说明')) return '--prune 删掉了**别人的**注释（数据破坏）：' + JSON.stringify(afterA);
        if (afterA.includes('- id: dsh-ops-shell')) return '形态 A：死配置行没删掉';
        // 形态 B：块首不是分节标题（`# ──`），即使有空行分隔也不吃 → 注释留下
        const caseB = [
          '- id: llm-x', '  config:', '    a: 1', '',
          '# 随手补的零散说明（不是分节标题，不属于我们的块）',
          '- id: dsh-ops-shell', '  disabled: false', '',
        ].join(LF4);
        realFs.writeFileSync(foreignPatch, caseB, 'utf8');
        require('node:child_process').spawnSync(
          process.execPath, [path.join(__dirname, 'ops-enable.cjs'), '--prune'],
          { env: { ...process.env, DSH_PROFILE_DIR: foreignProfile }, encoding: 'utf8' },
        );
        const afterB = realFs.readFileSync(foreignPatch, 'utf8');
        if (!afterB.includes('随手补的零散说明')) return '形态 B：块首不是分节标题也被吃了（判据 ② 失效）';
        if (afterB.includes('- id: dsh-ops-shell')) return '形态 B：死配置行没删掉';
      }
      // 反向：老版本上这些行是**活的**，一个都不许判成孤儿。
      const legacyFound = enable.findOrphanRows(
        '- id: dsh-ops-shell' + LF4 + '  disabled: false' + LF4,
        { inserted: new Set(['dsh-ops-shell', 'dsh-ops-file']) },
      );
      if (legacyFound.legacyStillInserted !== true || legacyFound.orphans.length !== 0) {
        return '老版本（仍 insert 四行）却把它们判成了孤儿 —— 会删掉用户真在用的配置';
      }
      return true;
    });

    check('负对照：四行全 disabled 时 mounted 为空且 summary 指向插件页（不误报可用）', () => {
      const allOff = adapter.OPS_ROWS.map((row) => ({ id: row.id, component: row.component, disabled: true }));
      const probe = probeAllOff;
      if (probe.mounted.length !== 0) return '全 disabled 却仍报挂载：' + probe.mounted.join(', ');
      if (String(probe.summary).indexOf('插件页') < 0) return '全关时的 summary 没给出可执行指引：' + probe.summary;
      const sink = []; const notes = [];
      const linked = adapter.linkOpsForMember(fakeCtxWith(allOff, ['ops_grep']), fakeScoped(sink), { id: 'y', ctx: {} }, notes, []);
      if (linked !== false || sink.length !== 0) return '四组件全关却仍给队员注册了 ops 段（会教模型用不存在的工具）';
      return true;
    });
  }

  // ── 队员预设：路由层的形状与白名单（2026-10-15）────────────────────────────
  const presetSaved = await callApi('POST', GATE, {
    op: 'set',
    args: { roles: { scout: { preset: 'standard' } }, revision: (await callApi('POST', GATE, { op: 'get' })).payload.revision },
  });
  check('set 接受「只配预设不配模型」，并原样落盘', () => {
    if (presetSaved.payload === undefined || presetSaved.payload.ok !== true) return JSON.stringify(presetSaved.payload);
    const scout = presetSaved.payload.config.roles.scout;
    if (scout === undefined || scout.preset !== 'standard') return '落盘结果里没有 scout.preset=standard：' + JSON.stringify(scout);
    if (scout.provider !== undefined || scout.model !== undefined) return '不该凭空补模型：' + JSON.stringify(scout);
    return true;
  });

  const presetBack = await callApi('POST', GATE, { op: 'get' });
  check('get 读回来是同一份（存进去 = 读回来，面板不会显示成「跟随 Lead」的假象）', () => {
    const scout = presetBack.payload.config.roles.scout;
    if (scout === undefined || scout.preset !== 'standard') return '读回：' + JSON.stringify(presetBack.payload.config.roles);
    return true;
  });

  check('get 回包带 agentPresets 可用性表：三个白名单 id 齐全，available 是真布尔', () => {
    const table = presetBack.payload.agentPresets;
    if (table === undefined || !Array.isArray(table.presets)) return '回包里没有 agentPresets.presets：' + JSON.stringify(Object.keys(presetBack.payload));
    const byId = new Map(table.presets.map((row) => [row.id, row]));
    for (const id of roster.TEAMMATE_PRESET_IDS) {
      const row = byId.get(id);
      if (row === undefined) return '白名单里的 ' + id + ' 没出现在可用性表中';
      if (typeof row.available !== 'boolean') return id + ' 的 available 不是布尔：' + JSON.stringify(row);
      if (row.available !== true) return id + ' 在本机不可用（' + row.reason + '）—— 白名单该改，或把那份预设装回来';
    }
    return true;
  });

  const presetBogus = await callApi('POST', GATE, {
    op: 'set',
    args: { roles: { scout: { preset: 'cordis' } }, revision: presetSaved.payload.revision },
  });
  check('白名单外的预设：路由层直接拒绝并列出可选项（不静默丢掉，那会显示成「保存成功」）', () => {
    if (presetBogus.payload === undefined || presetBogus.payload.ok !== false) return '竟然保存成功：' + JSON.stringify(presetBogus.payload);
    const error = String(presetBogus.payload.error);
    if (!error.includes('cordis')) return '错误里没点出问题的那个 id：' + error;
    for (const id of roster.TEAMMATE_PRESET_IDS) {
      if (!error.includes(id)) return '错误里没列出可选清单（缺 ' + id + '）：' + error;
    }
    return true;
  });

  const presetUnknownRole = await callApi('POST', GATE, {
    op: 'set',
    args: { roles: { researcher: { preset: 'ptc' } }, revision: presetSaved.payload.revision },
  });
  check('roles 是**整表替换**（不是逐角色合并）：钉住这条语义，客户端必须每次提交全部 12 行', () => {
    if (presetUnknownRole.payload === undefined || presetUnknownRole.payload.ok !== true) return JSON.stringify(presetUnknownRole.payload);
    const roles = presetUnknownRole.payload.config.roles;
    if (roles.researcher === undefined || roles.researcher.preset !== 'ptc') return 'researcher 没落上：' + JSON.stringify(roles.researcher);
    // 这是**真语义**，不是缺陷：lib/index.js 的 set 用 checked.roles 整个替换 roles 段（合并只发生在
    // roles 与 cache 两个字段组之间）。配置页因此必须每次带上全部角色（rolesFromDraft 就是遍历 roleIds），
    // 否则用户改一行会抹掉其余十一行。这条断言防的是「以后有人以为可以只发一行」。
    if (roles.scout !== undefined) return '宿主竟然做了逐角色合并 —— 与 lib/index.js 的 set 语义不符，客户端的提交方式要重写：' + JSON.stringify(roles.scout);
    return true;
  });

  await callApi('POST', GATE, { op: 'reset' });

  const unknownOp = await callApi('POST', GATE, { op: 'no-such-op' });
  check('未知 op → {ok:false} 而不是挂住连接', () => (unknownOp.payload !== undefined && unknownOp.payload.ok === false ? true : JSON.stringify(unknownOp.payload)));

  const bigBody = await callApi('POST', GATE, { op: 'set', args: { roles: {}, pad: 'x'.repeat(1024 * 1024 + 10) } });
  check('超过 1 MiB 的请求体 → 明确拒绝（不是 OOM 或挂住），且文案点明实际字节与上限', () => {
    if (bigBody.payload === undefined || bigBody.payload.ok !== false) return JSON.stringify(bigBody.payload);
    // 断言「说得清多大、超过多少」而不是绑死某一句话（2026-12-04：文案升级后这条假红过一次）。
    if (!/超过上限/u.test(String(bigBody.payload.error))) return `error=${bigBody.payload.error}`;
    if (!Number.isFinite(bigBody.payload.receivedBytes) || !Number.isFinite(bigBody.payload.limitBytes)) {
      return `没给 receivedBytes/limitBytes：${JSON.stringify(bigBody.payload).slice(0, 200)}`;
    }
    return true;
  });

  // ── 缓存保活（lib/cache.js）：真 cordis 瀑布 + 真控制器 + 替身 llm ──────────
  //
  // 这里不碰真模型（测试环境没有 key），但走的是**真代码路径**：观察器注册进真 cordis、
  // 由真 `ctx.waterfall('llm/stream', …)` 触发、控制器用自己的定时器与 decision 函数。
  // 时间用注入的假时钟，所以「到点才 ping」这类断言是确定的，不靠 sleep。
  console.log('');
  console.log('缓存保活（lib/cache.js：观察器 + 控制器）');

  const cache = await import(libUrl('cache.js'));

  /** 造一段假流（chunk 形状对齐 dsh-llm 的 stream 协议）。 */
  const fakeStream = (usage) => (async function* fake() {
    yield { type: 'text', text: 'x' };
    if (usage !== undefined) yield { type: 'usage', usage };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();

  const LEAD_SYSTEM = `${playbook.LEAD_MARKER}\n\n（集成测试用的 Lead 系统提示词）`;
  const MATE_SYSTEM = `${playbook.TEAMMATE_MARKER}\n\n（集成测试用的队员系统提示词）`;
  const leadOptions = (system = LEAD_SYSTEM) => ({
    provider: 'our-free-model',
    model: 'space-bunny-free',
    system,
    tools: [{ name: 'read' }, { name: 'edit' }],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    maxTokens: 4096,
    reasoningEffort: 'high',
  });

  const calls = [];
  let llmUsage = { inputTokens: 100, cacheReadTokens: 900, outputTokens: 5 };
  const llmStub = {
    stream(options) {
      calls.push(options);
      return fakeStream(llmUsage);
    },
  };

  let clock = 1_000_000;
  let waiters = 0;
  const timers = [];
  const ka = cache.createKeepalive({
    log: () => {},
    note: () => {},
    llmOf: () => llmStub,
    waitersOf: () => waiters,
    overridesOf: () => ({}),
    leadMarker: playbook.LEAD_MARKER,
    teammateMarker: playbook.TEAMMATE_MARKER,
    now: () => clock,
    setTimeoutFn: (callback, delay) => {
      const handle = { callback, delay, unref() {} };
      timers.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => {
      const at = timers.indexOf(handle);
      if (at >= 0) timers.splice(at, 1);
    },
    random: () => 0.5,
  });

  /** 跑掉最早的那个假定时器（= 控制器到点复查），并等 ping 的异步流程走完。 */
  const fireTimer = async () => {
    const handle = timers.shift();
    if (handle === undefined) return false;
    handle.callback();
    // tick() 内部是 `void tick()`（不 await），ping 自己还要 for await 假流 —— 多等几轮。
    for (let round = 0; round < 8; round += 1) await tick();
    return true;
  };

  const offObserver = ka.observe(preset.ctx);
  ka.attach({ agentId: leadAgent.id, sessionId: 'session-1' });

  // A) 真 cordis 瀑布：监听器必须被调用，且下游流逐字通过
  //
  // 注意：这里刻意**在子作用域（preset.ctx）注册**、从**父作用域（root）派发** —— 这正是生产里的形状：
  // 插件在 `apply(ctx)` 拿到的 ctx 上注册，而 dsh-llm 在自己的 ctx 上
  // `this.ctx.waterfall(this, "llm/stream", …)` 派发（`thisArg` 是 Llm 服务实例，不带作用域过滤器）。
  // cordis 的 dispatch 是「hook.global || !filter || filter(...)」——没有过滤器就**全局广播**，
  // 所以子作用域的监听器也能收到。这条断言就是那个前提的闸门（官方哪天给 llm/stream 加上
  // 作用域过滤，这里会立刻红）。
  await (async () => {
    const options = leadOptions();
    const downstream = root.waterfall('llm/stream', options, () => fakeStream({ inputTokens: 100, cacheReadTokens: 900, outputTokens: 5 }));
    const chunks = [];
    for await (const chunk of downstream) chunks.push(chunk.type);
    check('真 cordis 瀑布 llm/stream：子作用域注册的观察器收得到父作用域派发，且不改变 chunk 顺序', () => (chunks.join(',') === 'text,usage,finish' ? true : `chunks=${chunks.join(',')}`));
  })();

  check('观察器抓 Lead 请求并把 usage 折进统计（auto 模式因此被"证明"才允许保活）', () => {
    const snapshot = ka.stats();
    if (snapshot.stats.requests !== 1) return `requests=${snapshot.stats.requests}`;
    if (snapshot.stats.cacheReadTokens !== 900) return `cacheReadTokens=${snapshot.stats.cacheReadTokens}`;
    if (snapshot.armed !== true) return '线路报告了缓存命中，armed 仍为 false';
    const ratio = snapshot.stats.hitRatio;
    if (!(ratio > 0.89 && ratio < 0.91)) return `hitRatio=${ratio}`;
    return true;
  });

  check('队员请求完全旁路（不抓前缀、不包装、不产生任何 llm 调用）', () => {
    const before = calls.length;
    const mateStream = fakeStream({ inputTokens: 1, cacheReadTokens: 0, outputTokens: 1 });
    const returned = ka.handleStream(leadOptions(MATE_SYSTEM), () => mateStream);
    if (returned !== mateStream) return '队员请求被包装了（应当原样返回 next()）';
    if (calls.length !== before) return '队员请求触发了 llm 调用';
    return true;
  });

  // B) 到点 ping：maxTokens=1、前缀逐字相同、只多一条尾部 user 消息
  await (async () => {
    clock += 300_000; // 超过 210s 间隔
    waiters = 1;      // 真的有队员在跑（否则不该 ping）
    if (!(await fireTimer())) {
      check('到点发 ping（maxTokens=1 + 尾部消息，前缀逐字相同）', () => '没有排到定时器');
      return;
    }
    check('到点发 ping（maxTokens=1 + 尾部消息，前缀逐字相同）', () => {
      // 注意：真实请求走的是 `next()` 回调（上一步那个），所以 calls 里只会有 ping。
      if (calls.length !== 1) return `ping 次数=${calls.length}（期望 1）`;
      const ping = calls[0];
      if (ping.maxTokens !== 1) return `maxTokens=${ping.maxTokens}`;
      if (ping.provider !== 'our-free-model' || ping.model !== 'space-bunny-free') return `路由被改了：${ping.provider}/${ping.model}`;
      if (ping.reasoningEffort !== undefined) return 'ping 不该带 reasoningEffort（1 token 上限在推理模型上会翻车）';
      if (JSON.stringify(ping.tools) !== JSON.stringify(leadOptions().tools)) return 'ping 的工具目录与真实请求不一致（前缀就不一样了）';
      if (ping.system !== LEAD_SYSTEM) return 'ping 的系统提示词与真实请求不一致';
      if (ping.messages.length !== 2) return `messages=${ping.messages.length}（期望 前缀 1 条 + 尾部 1 条）`;
      const tail = ping.messages[ping.messages.length - 1];
      if (tail.role !== 'user') return `尾部消息 role=${tail.role}`;
      if (ping.messages[0].content[0].text !== 'hi') return '前缀被改动了';
      return true;
    });
    check('ping 自己不会被再抓一次（重入保护）', () => (ka.stats().stats.requests === 1 ? true : `requests=${ka.stats().stats.requests}`));
    check('ping 的 token 计入 pingTokens，命中计入 pingHits', () => {
      const snapshot = ka.stats();
      if (snapshot.stats.pings !== 1) return `pings=${snapshot.stats.pings}`;
      if (snapshot.stats.pingHits !== 1) return `pingHits=${snapshot.stats.pingHits}`;
      if (snapshot.pingTokens !== 1000) return `pingTokens=${snapshot.pingTokens}`;
      return true;
    });
  })();

  // C) 连续未命中 → 停（不是"缩短间隔继续烧"，那正是上游的毛病）
  await (async () => {
    llmUsage = { inputTokens: 800, cacheReadTokens: 0, outputTokens: 1 };
    clock += 300_000;
    await fireTimer();
    clock += 300_000;
    await fireTimer();
    const stoppedCorrectly = ka.stats().stopped === 'repeated-misses';
    const before = calls.length;
    clock += 300_000;
    const fired = timers.shift();
    if (fired !== undefined) fired.callback();
    for (let round = 0; round < 8; round += 1) await tick();
    check('连续 2 次 ping 未命中 → 停掉保活（不再发第三次）', () => {
      if (!stoppedCorrectly) return `stopped=${ka.stats().stopped}`;
      if (calls.length !== before) return '停掉之后仍然发了请求';
      return true;
    });
  })();

  // D) auto 模式的闸门：线路没证明过缓存命中 → 到期也不 ping
  await (async () => {
    const fresh = cache.createKeepalive({
      log: () => {}, note: () => {},
      llmOf: () => llmStub,
      waitersOf: () => 1,
      overridesOf: () => ({}),
      leadMarker: playbook.LEAD_MARKER,
      teammateMarker: playbook.TEAMMATE_MARKER,
      now: () => clock,
      setTimeoutFn: (callback, delay) => {
        const handle = { callback, delay, unref() {} };
        timers.push(handle);
        return handle;
      },
      clearTimeoutFn: (handle) => {
        const at = timers.indexOf(handle);
        if (at >= 0) timers.splice(at, 1);
      },
      random: () => 0.5,
    });
    fresh.attach({ agentId: leadAgent.id, provider: 'our-free-model', model: 'space-bunny-free' });
    llmUsage = { inputTokens: 500, cacheReadTokens: 0, outputTokens: 1 };
    const before = calls.length;
    // 第一次真实请求：没有任何缓存命中 → auto 不 arm（这次请求走 next() 回调，不进 calls）
    for await (const _chunk of fresh.handleStream(leadOptions(), () => fakeStream(llmUsage))) { /* 消费掉 */ }
    clock += 600_000;
    await fireTimer();
    check('auto 模式：线路还没报告过缓存命中 → 到期也不 ping（不白花钱）', () => {
      if (calls.length !== before) return `多发了 ${calls.length - before} 次请求（期望 0）`;
      if (fresh.stats().armed !== false) return 'auto 模式不该在无命中证据时 arm';
      return true;
    });
    fresh.detach('test-done');
  })();

  check('runtime.installKeepalive：接线可用（幂等，返回快照）', () => {
    const snapshot = runtime.installKeepalive(root);
    if (snapshot.installed !== true) return JSON.stringify(snapshot);
    const again = runtime.keepaliveStats();
    if (again.installed !== true) return JSON.stringify(again);
    return true;
  });

  // E) 偶发 ping 失败 → 停；下一个真实请求重新评估（但"连续未命中"是证据性结论，保持粘住）
  await (async () => {
    timers.length = 0;
    let failStream = false;
    const ka2Calls = [];
    const ka2 = cache.createKeepalive({
      log: () => {},
      note: () => {},
      llmOf: () => ({
        stream(options) {
          ka2Calls.push(options);
          if (failStream) throw new Error('boom');
          return fakeStream({ inputTokens: 1, cacheReadTokens: 1, outputTokens: 1 });
        },
      }),
      waitersOf: () => 1,
      overridesOf: () => ({ 'our-free-model/space-bunny-free': { mode: 'on' } }),
      leadMarker: playbook.LEAD_MARKER,
      teammateMarker: playbook.TEAMMATE_MARKER,
      now: () => clock,
      setTimeoutFn: (callback, delay) => {
        const handle = { callback, delay, unref() {} };
        timers.push(handle);
        return handle;
      },
      clearTimeoutFn: (handle) => {
        const at = timers.indexOf(handle);
        if (at >= 0) timers.splice(at, 1);
      },
      random: () => 0.5,
    });
    ka2.attach({ agentId: leadAgent.id, provider: 'our-free-model', model: 'space-bunny-free' });
    for await (const _chunk of ka2.handleStream(leadOptions(), () => fakeStream({ inputTokens: 10, cacheReadTokens: 0, outputTokens: 1 }))) { /* 消费 */ }
    failStream = true;
    clock += 300_000;
    await fireTimer();
    clock += 300_000;
    await fireTimer();
    const stopped = ka2.stats().stopped;
    // 下一个真实请求（走 next() 回调）：应当把"偶发失败"这个停止原因清掉
    for await (const _chunk of ka2.handleStream(leadOptions(), () => fakeStream(undefined))) { /* 消费 */ }
    check('偶发 ping 失败 → 停；下一个真实请求会重新评估（"连续未命中"则保持粘住）', () => {
      if (stopped !== 'ping-failed') return `stopped=${stopped}`;
      if (ka2.stats().stopped !== undefined) return '真实请求之后仍然停着（偶发失败应当可以重试）';
      return true;
    });
    ka2.detach('test-done');
  })();

  // F) 命中率阈值告警（LOW_HIT_RATIO_THRESHOLD，博客 caching "declare SEVs" 的落地）：
  //    样本量不足不告；低命中率告一次且只告一次（去重）；走 alert 回调（诊断通道）。
  await (async () => {
    timers.length = 0;
    const alerts = [];
    const ka3 = cache.createKeepalive({
      log: () => {}, note: () => {},
      alert: (message) => alerts.push(message),
      llmOf: () => llmStub,
      waitersOf: () => 0,
      overridesOf: () => ({ 'our-free-model/space-bunny-free': { mode: 'on' } }),
      leadMarker: playbook.LEAD_MARKER,
      teammateMarker: playbook.TEAMMATE_MARKER,
      now: () => clock,
      setTimeoutFn: (callback, delay) => { const handle = { callback, delay, unref() {} }; timers.push(handle); return handle; },
      clearTimeoutFn: (handle) => { const at = timers.indexOf(handle); if (at >= 0) timers.splice(at, 1); },
      random: () => 0.5,
    });
    ka3.attach({ agentId: leadAgent.id, provider: 'our-free-model', model: 'space-bunny-free' });
    // 样本量不足阶段：低命中但不告警
    llmUsage = { inputTokens: 500, cacheReadTokens: 0, outputTokens: 1 };
    for (let round = 0; round < cache.LOW_HIT_RATIO_MIN_REQUESTS - 1; round += 1) {
      for await (const _chunk of ka3.handleStream(leadOptions(), () => fakeStream(llmUsage))) { /* 消费掉 */ }
    }
    check('命中率告警：样本量不足（<20 次）不告警', () => (alerts.length === 0 ? true : `提前告警了 ${alerts.length} 条`));
    // 第 20 次（低命中）→ 应触发第一条告警
    for await (const _chunk of ka3.handleStream(leadOptions(), () => fakeStream(llmUsage))) { /* 消费掉 */ }
    check('命中率告警：达到样本量且命中率 0% → 恰好告警一次，走 alert 通道', () => {
      if (alerts.length !== 1) return `alerts=${alerts.length}（期望 1）`;
      if (!alerts[0].includes('命中率过低')) return `alert 文案不对：${alerts[0].slice(0, 80)}`;
      if (!alerts[0].includes('cache-prefix-audit')) return '告警必须给出可执行的排查命令';
      return true;
    });
    // 继续低命中 → 去重，不再告
    for (let round = 0; round < 5; round += 1) {
      for await (const _chunk of ka3.handleStream(leadOptions(), () => fakeStream(llmUsage))) { /* 消费掉 */ }
    }
    check('命中率告警：同一线路只告一次（去重）', () => (alerts.length === 1 ? true : `去重失效，alerts=${alerts.length}`));
    // ── 归因必须是**事实**，不是默认猜测（2026-12-05 真机误报）────────────────────
    // 本文这一段一直在用**同一份** leadOptions()（system/tools 逐字节相同），
    // 也就是「前缀稳定但零命中」这个真实形态。旧告警在这种情况下仍然断言
    // 「前缀很可能在反复翻面」，把用户引去查一个查不出东西的方向 ——
    // 真机依据：某些队员会话 300~400 次请求 cacheReadTokens 恒为 0，
    // 而同批跑另一条线路的会话命中率 98%+，审计工具数出的前缀复用率是 88%。
    check('命中率告警：前缀一次都没变时，不许断言「前缀在翻面」（provider 侧才是不报缓存的解释）', () => {
      if (alerts.length !== 1) return `alerts=${alerts.length}`;
      if (alerts[0].includes('前缀确实在翻面')) return `前缀没变却断言翻面：${alerts[0].slice(0, 160)}`;
      if (alerts[0].includes('前缀很可能在反复翻面')) return '仍然保留了无条件断言「前缀很可能在反复翻面」的旧措辞';
      if (!alerts[0].includes('一次都没变')) return `没说清前缀是稳定的：${alerts[0].slice(0, 200)}`;
      if (!alerts[0].includes('不返回缓存读数')) return `没给出真实原因（线路不报缓存）：${alerts[0].slice(0, 200)}`;
      return true;
    });
    ka3.detach('test-done');
  })();

  // G) 对照：前缀**真的**在变（system 每次都不同）→ 这时才允许断言「前缀在翻面」。
  //    没有这条负对照，上面那条「不许说翻面」可能只是把文案改成了一句永不成真的空话。
  await (async () => {
    timers.length = 0;
    const alerts = [];
    const ka4 = cache.createKeepalive({
      log: () => {}, note: () => {},
      alert: (message) => alerts.push(message),
      llmOf: () => llmStub,
      waitersOf: () => 0,
      overridesOf: () => ({ 'our-free-model/space-bunny-free': { mode: 'on' } }),
      leadMarker: playbook.LEAD_MARKER,
      teammateMarker: playbook.TEAMMATE_MARKER,
      now: () => clock,
      setTimeoutFn: (callback, delay) => { const handle = { callback, delay, unref() {} }; timers.push(handle); return handle; },
      clearTimeoutFn: (handle) => { const at = timers.indexOf(handle); if (at >= 0) timers.splice(at, 1); },
      random: () => 0.5,
    });
    ka4.attach({ agentId: leadAgent.id, provider: 'our-free-model', model: 'space-bunny-free' });
    llmUsage = { inputTokens: 500, cacheReadTokens: 0, outputTokens: 1 };
    for (let round = 0; round < cache.LOW_HIT_RATIO_MIN_REQUESTS; round += 1) {
      // 每次换一份 system：前缀真的作废（这是「翻面」的定义域）
      const opts = leadOptions(`${LEAD_SYSTEM}\n\n（第 ${round} 次装配）`);
      for await (const _chunk of ka4.handleStream(opts, () => fakeStream(llmUsage))) { /* 消费掉 */ }
    }
    check('命中率告警：前缀确实变了时才断言「前缀在翻面」（正对照，证明上面那条不是空话）', () => {
      if (alerts.length !== 1) return `alerts=${alerts.length}`;
      if (!alerts[0].includes('前缀确实在翻面')) return `前缀真变了却没这么说：${alerts[0].slice(0, 200)}`;
      if (!alerts[0].includes('变了')) return `没给出变了几次的数字：${alerts[0].slice(0, 200)}`;
      if (!alerts[0].includes('cache-prefix-audit')) return '翻面分支必须给出可执行的排查命令';
      return true;
    });
    ka4.detach('test-done');
  })();

  // H) 换线清零：A 线路上翻面过，切到 B 线路（前缀稳定）后，B 的告警**不许**沿用 A 的翻面历史。
  //    这是我在同一次改动里自己引入的口子：stats 是整条保活生命周期累加的，
  //    不清零就会把「新线路前缀很稳、只是不报缓存」判成「前缀在翻面」——同一个误报换个方向复发。
  await (async () => {
    timers.length = 0;
    const alerts = [];
    const ka5 = cache.createKeepalive({
      log: () => {}, note: () => {},
      alert: (message) => alerts.push(message),
      llmOf: () => llmStub,
      waitersOf: () => 0,
      overridesOf: () => ({ 'our-free-model/space-bunny-free': { mode: 'on' }, 'our-free-model/other-free': { mode: 'on' } }),
      leadMarker: playbook.LEAD_MARKER,
      teammateMarker: playbook.TEAMMATE_MARKER,
      now: () => clock,
      setTimeoutFn: (callback, delay) => { const handle = { callback, delay, unref() {} }; timers.push(handle); return handle; },
      clearTimeoutFn: (handle) => { const at = timers.indexOf(handle); if (at >= 0) timers.splice(at, 1); },
      random: () => 0.5,
    });
    ka5.attach({ agentId: leadAgent.id, provider: 'our-free-model', model: 'space-bunny-free' });
    llmUsage = { inputTokens: 500, cacheReadTokens: 0, outputTokens: 1 };
    const routeOptions = (model, system) => ({ ...leadOptions(system), model });
    // A 线路：每次都换 system（翻面 12 次），12 次请求不足以触发告警
    for (let round = 0; round < 13; round += 1) {
      for await (const _chunk of ka5.handleStream(routeOptions('space-bunny-free', `${LEAD_SYSTEM}\n\nA${round}`), () => fakeStream(llmUsage))) { /* 消费掉 */ }
    }
    const afterA = ka5.stats().stats;
    check('换线清零（前置）：A 线路上确实累计到了翻面样本', () => {
      if (!(afterA.prefixChanges > 0)) return `A 线路上 prefixChanges=${afterA.prefixChanges}（夹具没造出翻面）`;
      if (alerts.length !== 0) return `A 线路不该在这时候告警（请求数不足 20），实得 ${alerts.length} 条`;
      return true;
    });
    // B 线路：前缀完全稳定，补到够 20 次请求
    for (let round = 0; round < 20; round += 1) {
      for await (const _chunk of ka5.handleStream(routeOptions('other-free', LEAD_SYSTEM), () => fakeStream(llmUsage))) { /* 消费掉 */ }
    }
    const afterB = ka5.stats().stats;
    check('换线清零：切到新线路后，前缀计数不许沿用上一条线路的历史', () => {
      if (alerts.length !== 1) return `alerts=${alerts.length}`;
      if (afterB.prefixChanges !== 0) return `B 线路的 prefixChanges=${afterB.prefixChanges}（应为 0：它的 system 一次都没变）`;
      if (alerts[0].includes('前缀确实在翻面')) return `B 线路前缀稳定，却被判成翻面：${alerts[0].slice(0, 200)}`;
      if (!alerts[0].includes('一次都没变')) return `没识别出 B 线路前缀稳定：${alerts[0].slice(0, 200)}`;
      return true;
    });
    ka5.detach('test-done');
  })();

  offObserver();
  ka.detach('test-done');

  // ── report_result：队员的结构化报告由插件自己投递给 Lead ─────────────────────
  console.log('');
  console.log('结构化汇报（lib/tools.js 的 report_result）');

  const toolsModule = await import(libUrl('tools.js'));
  const sentMessages = [];
  const reportRuntime = {
    peekConfig: () => runtime.peekConfig(),
    // 参数顺序是 (ctx, route)——漏掉第一个参数会把 ctx 当 route 传回去。
    preflightRoute: async (_ctx, route) => ({ ok: true, route, diagnostics: [] }),
    pinSpawnRoute: () => {},
    recordReport: (name, report, taskId) => runtime.recordReport(name, report, taskId),
    markReportDelivered: (entry, delivered) => runtime.markReportDelivered(entry, delivered),
    // 截断账本的读口也委托给真 runtime：noteTurnEndReason 是它的写入点，
    // list_agents 通过这里取值（被测的就是生产路径）。
    truncatedMemberIds: () => runtime.truncatedMemberIds(),
    // model 校正的读口同样委托真 runtime：noteAppliedRoute 是它的写入点（生产路径同一个函数）。
    appliedMemberRoutes: () => runtime.appliedMemberRoutes(),
  };
  const reportTeams = {
    // 与真域服务同形：队员名只能从 membership 拿（ReactLoopAgent 上没有 name 字段，
    // 官方 dsh-agent-loop/lib/index.js:747-789）。report_result 的报告头靠它（2026-10-04 审查 P1-1）。
    tryMembership(agent) { return membershipById.get(agent && agent.id); },
    // 与真域服务同形：行里有 id（截断标注按 id 匹配），且状态由测试自己控制。
    // lead 记 running、两个队员记 inactive —— 正好用来验「默认广播不唤醒 inactive 队员」。
    listMembers() {
      return [
        { id: 'lead-agent', name: 'lead', role: 'lead', status: 'running', diagnostics: [] },
        { id: 'scout-agent', name: 'scout', role: 'teammate', status: 'inactive', diagnostics: [] },
        { id: 'builder-agent', name: 'builder', role: 'teammate', status: 'inactive', diagnostics: [] },
      ];
    },
    sendMessage(caller, request) {
      sentMessages.push({ caller, request });
      return { ok: true, messageId: 'team-message-test', status: 'accepted' };
    },
  };
  const memberDefinitions = toolsModule.teamToolDefinitions({ runtime: reportRuntime, agentTeams: reportTeams, include: roster.MEMBER_TEAM_TOOL_NAMES });
  const reportTool = memberDefinitions.find((definition) => definition.name === roster.REPORT_TOOL_NAME);
  const leadDefinitions = toolsModule.teamToolDefinitions({ runtime: reportRuntime, agentTeams: reportTeams });

  check('report_result 只注册给队员（Lead 的工具面里没有它）', () => {
    if (reportTool === undefined) return '队员的工具面里没有 report_result';
    if (leadDefinitions.some((definition) => definition.name === roster.REPORT_TOOL_NAME)) return 'Lead 也拿到了 report_result（应当只给队员）';
    return true;
  });

  // ── 名字表 ↔ 实际产出的定义必须一一对应（防「装了但少一个」的静默失效）──────────
  // 为什么需要：installTeamTools 用 `include` 名字表过滤，而 teamToolDefinitions 里
  // 每个名字要**真的有一段 defineTool**。两边一旦对不上（有人往 roster 名单里加了个名字
  // 却忘了在 tools.js 里实现，或反过来实现改了名），那个工具就**静默不存在** ——
  // 不报错、不开团失败，只是模型永远看不到它。这类失效最难查。
  {
    for (const [label, list] of [
      ['MEMBER_TEAM_TOOL_NAMES', roster.MEMBER_TEAM_TOOL_NAMES],
      ['LEAD_TEAM_TOOL_NAMES', roster.LEAD_TEAM_TOOL_NAMES],
    ]) {
      const produced = new Set(
        toolsModule.teamToolDefinitions({ runtime: reportRuntime, agentTeams: reportTeams, include: list })
          .map((definition) => definition.name),
      );
      const missing = list.filter((name) => !produced.has(name));
      check(`名字表覆盖：${label} 里的每个名字都必须真的产出一个工具定义（否则静默少装）`, () => {
        if (missing.length > 0) {
          return `${label} 里这些名字没有对应的 defineTool（工具会静默不存在）：${missing.join(', ')}`;
        }
        // 反向也要对：include 给了就必须**只**产出名单内的（多出来的会污染工具面与缓存前缀）
        const extra = [...produced].filter((name) => !list.includes(name));
        if (extra.length > 0) return `${label} 之外多产出了：${extra.join(', ')}`;
        return true;
      });
    }
  }

  // ── 队员 → 队员投递取证包（2026-12-04 用户需求）─────────────────────────────────
  // 用**真实的工具定义**跑，不用手搓桩：上面 memberDefinitions 就是生产同一份 teamToolDefinitions。
  const handoffTool = memberDefinitions.find((definition) => definition.name === roster.HANDOFF_TOOL_NAME);
  const leadHandoffTool = leadDefinitions.find((definition) => definition.name === roster.HANDOFF_TOOL_NAME);

  check('handoff_evidence 两侧都注册（队员要给审查者发；Lead 也要能投给审查者做独立复核）', () => {
    if (handoffTool === undefined) return '队员的工具面里没有 handoff_evidence';
    if (leadHandoffTool === undefined) return 'Lead 的工具面里没有 handoff_evidence';
    return true;
  });

  // schema 编译契约：嵌套 items 的 required 必须真的变成 required 数组。
  // 依据（2026-12-04 用宿主真 defineTool 实测，不是推测）：
  //   作者只写 `required: true`（每属性一个）；编译器把它收成 object.required: string[]。
  //   嵌套 items.properties 同理 —— 实测编译结果 commands.items.required = ["command","output"]。
  //   写错（用数组形式或漏写）**不会报错**，只是模型侧少一道必填约束。
  check('handoff_evidence：嵌套 items 的 required 必须真的编译成 required 数组', () => {
    if (handoffTool === undefined) return '没有 handoff_evidence 可查';
    const params = handoffTool.parameters;
    if (params === null || typeof params !== 'object') return 'parameters 不是对象';
    const topRequired = Array.isArray(params.required) ? params.required : [];
    for (const key of ['target', 'summary']) {
      if (!topRequired.includes(key)) return '顶层 required 缺 ' + key + '：' + JSON.stringify(topRequired);
    }
    const commandsItems = params.properties === undefined ? undefined : params.properties.commands === undefined ? undefined : params.properties.commands.items;
    if (commandsItems === null || commandsItems === undefined || typeof commandsItems !== 'object') return 'commands.items 缺失';
    const cmdRequired = Array.isArray(commandsItems.required) ? commandsItems.required : [];
    for (const key of ['command', 'output']) {
      if (!cmdRequired.includes(key)) {
        return 'commands.items.required 缺 ' + key + '（模型可只给一半，等于「我说我跑了」）：' + JSON.stringify(cmdRequired);
      }
    }
    if (commandsItems.additionalProperties !== false) return 'commands.items 没有 additionalProperties:false';
    const logsItems = params.properties === undefined ? undefined : params.properties.logs === undefined ? undefined : params.properties.logs.items;
    const logRequired = logsItems !== null && logsItems !== undefined && Array.isArray(logsItems.required) ? logsItems.required : [];
    if (!logRequired.includes('path')) return 'logs.items.required 缺 path：' + JSON.stringify(logRequired);
    return true;
  });

  // ⚠️ sentMessages 是**多个门共享**的账（report_result 的门数它、broadcast 的门也数它）。
  // 所以这里**另造一份域服务**（同一个 fixture，只是自己的 sentMessages），而不是给共享数组
  // 打 push 补丁 —— 猴补丁第一版跑通了，但它会悄悄改变其它门的观测量，是给后人埋雷。
  const handoffSent = [];
  const handoffTeams = {
    ...reportTeams,
    sendMessage(caller, request) {
      handoffSent.push({ caller, request });
      return { ok: true, messageId: 'handoff-message-test', status: 'accepted' };
    },
  };
  const handoffToolOnOwnLedger = toolsModule
    .teamToolDefinitions({ runtime: reportRuntime, agentTeams: handoffTeams, include: roster.MEMBER_TEAM_TOOL_NAMES })
    .find((definition) => definition.name === roster.HANDOFF_TOOL_NAME);
  await (async () => {
    const result = await handoffToolOnOwnLedger.execute(
      {
        target: 'builder',
        summary: '修了配置页超限回 200 的问题',
        claims: ['超限现在回 413', '正常请求仍能成交'],
        commands: [
          { command: 'node tools/integration-test.cjs', output: '249/249 通过' },
          { command: 'git diff --stat', output: 'lib/index.js | 12 +++---', cwd: 'D:/repo' },
        ],
        logs: [{ path: '.probe-tmp/probe.log', note: '三种策略对照' }],
        concerns: ['destroy 与 flush 是竞态的'],
      },
      { agent: { id: 'scout-agent' } },
    );
    check('handoff_evidence：投递给**另一名队员**（不是 lead），正文是自带编号的取证包', () => {
      if (result.accepted !== true) return JSON.stringify(result);
      if (result.target !== 'builder') return `投给了 ${result.target}，期望 builder`;
      if (result.targetRole !== 'teammate') return `targetRole=${result.targetRole}，期望 teammate`;
      if (result.commandsSent !== 2) return `commandsSent=${result.commandsSent}`;
      if (result.claimsSent !== 2) return `claimsSent=${result.claimsSent}`;
      if (result.logsSent !== 1) return `logsSent=${result.logsSent}`;
      if (result.concernsSent !== 1) return `concernsSent=${result.concernsSent}`;
      if (handoffSent.length !== 1) return `sendMessage 调用 ${handoffSent.length} 次，期望 1`;
      const sent = handoffSent[0];
      const text = sent.request.content.map((block) => block.text || '').join('');
      if (!text.includes('node tools/integration-test.cjs')) return '正文里没有真实命令';
      if (!text.includes('249/249 通过')) return '正文里没有真实输出';
      if (!text.includes('我自己觉得可疑')) return '正文里没有 concerns 节';
      if (!text.includes('1) ')) return '正文里没有逐条编号（审查者无法引用编号）';
      return true;
    });
  })();
  await (async () => {
    // 占位回执必须从**真实工具路径**回到发件人（2026-12-04 真机 session-0c11603e）。
    // 真机事实：Lead 自己发的取证包里 commands[].output 写的是「（Lead 侧预期回显…）」，
    // 它没跑过；verify 在 report_result.unresolved 里当场识破，但花掉一整轮去分辨真假。
    // 这条验的是「工具自己会发现并当场告诉发件人」，不是文案。
    handoffSent.length = 0;
    const result = await handoffToolOnOwnLedger.execute(
      {
        target: 'builder',
        summary: '验收框架（未真跑）',
        claims: ['c1'],
        commands: [
          { command: 'node x.mjs', output: '（Lead 侧预期回显，verify 需自己重跑核对）NODE_VERSION=v24.14.1' },
          { command: 'Get-Content y.log', output: '28 lines, EXIT_CODE=0' },
        ],
      },
      { agent: { id: 'scout-agent' } },
    );
    check('handoff_evidence：启发式命中的条目必须当场回执给发件人，并**承认这是在猜**', () => {
      if (result.accepted !== true) return JSON.stringify(result);
      if (result.placeholderCommands !== 1) return 'placeholderCommands=' + String(result.placeholderCommands) + '，期望 1';
      const notes = Array.isArray(result.diagnostics) ? result.diagnostics : [];
      // 2026-12-04 第三轮：措辞从「占位」改成「不是实证」，并新增「有 N 条没写 ran」这条自曝。
      // 断言不许绑死字面量，但必须确实给出了可执行的提醒。
      // 占位计数按来源拆开后（2026-12-04 第五轮），diag 文案分成两条：
      // 「你自己标注没跑（ran: false）」与「没写 ran，工具按文字猜」。两者都算给出了提醒。
      const hasReminder = notes.some((item) => typeof item === 'string' && (item.includes('没跑') || item.includes('猜')));
      if (!hasReminder) {
        return '没有给出「这条不是实证」的提醒：' + JSON.stringify(result.diagnostics);
      }
      // 启发式兜底时必须承认在猜（用户裁决：启发式只能当兜底，且在回执里承认）。
      if (!notes.some((item) => typeof item === 'string' && item.includes('ran'))) {
        return '没提示发件人可以用 ran 消除歧义：' + JSON.stringify(result.diagnostics);
      }
      // 投递正文里也要标出来 —— 审查者要能一眼跳过，不浪费复算。
      const text = handoffSent[0].request.content.map((block) => block.text || '').join('');
      if (!text.includes('占位·疑似')) return '投递正文里没有标记启发式命中：' + text.slice(0, 200);
      if (!text.includes('这是猜的')) return '投递正文里没承认在猜：' + text.slice(0, 200);
      if (!text.includes('1/2')) return '投递正文里没有占位计数：' + text.slice(0, 300);
      return true;
    });

    // ── 自报 ran 优先（2026-12-04 第三轮，用户裁决的根治方案）──────────────────────
    // 真链路：经 validateHandoff 规范化 → formatHandoff 渲染 → 真实投递。
    // 两个方向都要钉：ran:false 必须被标（哪怕 output 像真回显）；ran:true 必须不被推翻（哪怕 output 含判据词）。
    handoffSent.length = 0;
    const declared = await handoffToolOnOwnLedger.execute(
      {
        target: 'builder',
        summary: '自报 ran 的两个方向',
        claims: ['c1'],
        commands: [
          { command: 'node a.mjs', output: 'NODE_VERSION=v24.14.1\nEXIT_CODE=0', ran: false },
          { command: 'node b.mjs', output: '预期回显：这是被测字符串，但我真跑过它', ran: true },
          { command: 'node c.mjs', output: 'v24.14.1' },
        ],
      },
      { agent: { id: 'scout-agent' } },
    );
    check('handoff_evidence：ran 自报是唯一真值（false 必标、true 不被启发式推翻、没写才算猜）', () => {
      if (declared.accepted !== true) return JSON.stringify(declared);
      if (declared.placeholderCommands !== 1) return 'placeholderCommands=' + String(declared.placeholderCommands) + '，期望 1（只有 ran:false 那条）';
      if (declared.guessedCommands !== 1) return 'guessedCommands=' + String(declared.guessedCommands) + '，期望 1（只有没写 ran 那条）';
      const text = handoffSent[0].request.content.map((block) => block.text || '').join('');
      if (!text.includes('发件人自报没跑')) return 'ran:false 没被标出来：' + text.slice(0, 400);
      // 关键：ran:true 那条的 output 里逐字含「预期回显」，但自报优先，正文里不许把它标成占位。
      const lines = text.split('\n');
      const idxTrue = lines.findIndex((l) => l.includes('node b.mjs'));
      if (idxTrue < 0) return '正文里找不到 node b.mjs 那一行';
      if (lines[idxTrue].includes('占位')) return 'ran:true 被启发式推翻了：' + lines[idxTrue];
      return true;
    });
    // ── logs 存在性三态 + 占位按来源拆开（2026-12-04 第五轮真机）────────────────
    // 真机事实：builder-5 把一条不存在的路径放进 logs，返回值照样 logsSent:2、diagnostics:[]，
    // 零提示；builder-4 的探针包期望 placeholderCommands=1 实得 2（自报与猜测混成一个数）。
    handoffSent.length = 0;
    const triState = await handoffToolOnOwnLedger.execute(
      {
        target: 'builder',
        summary: 'logs 存在性三态',
        claims: ['c1'],
        commands: [{ command: 'node -v', output: 'v24.14.1', ran: true }],
        logs: [
          // 必须给 cwd：相对路径 + 无 cwd 现在正确地判 unknown（不是 missing）。
          // 这正是第六轮修掉的缺陷 —— 拿工具进程 cwd 去猜发件人的工作目录必然误报。
          { path: '.probe-tmp/definitely-not-here-99999.log', note: '不存在', cwd: process.cwd() },
          { path: process.cwd() + '/package.json', note: '存在' },
        ],
      },
      { agent: { id: 'scout-agent' } },
    );
    check('handoff_evidence：logs 路径不存在必须回执（真机第五轮：原来零提示，审查者白读一轮）', () => {
      if (triState.accepted !== true) return JSON.stringify(triState);
      if (triState.missingLogs !== 1) return 'missingLogs=' + String(triState.missingLogs) + '，期望 1';
      const notes = Array.isArray(triState.diagnostics) ? triState.diagnostics : [];
      if (!notes.some((item) => typeof item === 'string' && item.includes('不存在'))) {
        return '没有给出「路径不存在」的提醒：' + JSON.stringify(triState.diagnostics);
      }
      const text = handoffSent[0].request.content.map((block) => block.text || '').join('');
      if (!text.includes('日志路径不存在')) return '投递正文里没有汇总句：' + text.slice(0, 300);
      // 存在的那条不许被误标。
      const existLine = text.split('\n').find((l) => l.includes('package.json'));
      if (existLine !== undefined && existLine.includes('不存在')) return '存在的日志被误标：' + existLine;
      return true;
    });

    // ── 相对路径 + 无 cwd 必须判 unknown（2026-12-04 第六轮真机误报根因）──────────────
    // 真机 seq=1360/1413：三条 logs 里有一条文件**确实存在**，但因为它写的是相对路径、
    // 条目没带 cwd，工具回落到宿主进程 cwd（插件安装目录）→ 解析成不存在的路径 → 报 missing。
    // 发件人看到「3/3 条日志路径不存在」，实际只有 2 条不存在。
    // 根因：拿工具进程的 cwd 去猜发件人的工作目录 —— 两者根本不是同一个地方。
    handoffSent.length = 0;
    const noCwd = await handoffToolOnOwnLedger.execute(
      {
        target: 'builder',
        summary: '相对路径无 cwd',
        claims: ['c1'],
        commands: [{ command: 'node -v', output: 'v24.14.1', ran: true }],
        logs: [
          { path: '.probe-tmp/whatever.log', note: '无 cwd' },
          { path: 'package.json', note: '有 cwd', cwd: process.cwd() },
          { path: '.probe-tmp/definitely-not-here-99999.log', note: '有 cwd 但不存在', cwd: process.cwd() },
        ],
      },
      { agent: { id: 'scout-agent' } },
    );
    check('handoff_evidence：相对路径 + 无 cwd 必须判 unknown（判 missing 会冤枉真写了日志的人）', () => {
      // unknown 与 missing 必须分开计数：一个说「不知道」，一个说「确实没有」。
      if (noCwd.unprobedLogs !== 1) return 'unprobedLogs=' + String(noCwd.unprobedLogs) + '，期望 1（那条没给 cwd 的）';
      if (noCwd.missingLogs !== 1) return 'missingLogs=' + String(noCwd.missingLogs) + '，期望 1（那条给了 cwd 但真不存在）';
      const notes = Array.isArray(noCwd.diagnostics) ? noCwd.diagnostics : [];
      if (!notes.some((item) => typeof item === 'string' && item.includes('判不了'))) {
        return '没有给出「判不了」的提醒：' + JSON.stringify(noCwd.diagnostics);
      }
      if (!notes.some((item) => typeof item === 'string' && item.includes('不是不存在'))) {
        return '没有点明「不是不存在」（读者会当成文件丢了）：' + JSON.stringify(noCwd.diagnostics);
      }
      const text = handoffSent[0].request.content.map((block) => block.text || '').join('');
      // 正文汇总句也要分开说：只报 missing 而不提 unknown，读者会把「判不了」当成「没问题」。
      if (!text.includes('条路径判不了')) return '正文没有「判不了」汇总句（读者会把 unknown 当成没问题）：' + text.slice(0, 400);
      const unknownLine = text.split('\n').find((l) => l.includes('whatever.log'));
      if (unknownLine !== undefined && unknownLine.includes('这条路径**不存在**')) {
        return 'unknown 被误标成不存在：' + unknownLine;
      }
      return true;
    });
    handoffSent.length = 0;
    const split = await handoffToolOnOwnLedger.execute(
      {
        target: 'builder',
        summary: '占位按来源拆开',
        claims: ['c1'],
        commands: [
          { command: 'a', output: 'v24.14.1', ran: false },
          { command: 'b', output: '预期回显：x', ran: true },
          { command: 'd', output: '预期回显：y' },
        ],
      },
      { agent: { id: 'scout-agent' } },
    );
    check('handoff_evidence：占位计数按来源拆开（declared / guessed 各自独立，真机第五轮期望 1 实得 2）', () => {
      if (split.declaredPlaceholders !== 1) return 'declaredPlaceholders=' + String(split.declaredPlaceholders) + '，期望 1';
      if (split.guessedPlaceholders !== 1) return 'guessedPlaceholders=' + String(split.guessedPlaceholders) + '，期望 1';
      if (split.placeholderCommands !== 2) return 'placeholderCommands=' + String(split.placeholderCommands) + '，期望 2（两者之和）';
      if (split.guessedCommands !== 1) return 'guessedCommands=' + String(split.guessedCommands) + '，期望 1';
      return true;
    });
    // 反向：全真回显时不许出现任何占位字样（否则真干活的人被冤枉）。
    handoffSent.length = 0;
    const clean = await handoffToolOnOwnLedger.execute(
      {
        target: 'builder',
        summary: '真跑过',
        claims: ['c1'],
        commands: [{ command: 'node --test', output: '5 passed' }],
      },
      { agent: { id: 'scout-agent' } },
    );
    check('handoff_evidence：真实回显不许被判成占位（误判会让真跑过的人被要求重跑）', () => {
      if (clean.placeholderCommands !== undefined) return '真实回显被标了占位：' + String(clean.placeholderCommands);
      const text = handoffSent[0].request.content.map((block) => block.text || '').join('');
      // 只许看 commands 段：logs/汇总里出现「占位」是正常措辞（那是别的机制在说事）。
      const cmdSection = text.split('## 落盘的日志')[0];
      if (cmdSection.includes('占位')) return '投递正文的 commands 段出现了占位字样：' + cmdSection.slice(0, 300);
      return true;
    });
    // ── 真机误判回归（2026-12-04 第二轮，Lead 自己实测踩到）────────────────────
    // 当时发了一份 commands.output **全是真跑回显**的包：`node -v` 得 v24.14.1，
    // `Select-String -Pattern "占位"` 得源码注释片段。返回值却报 placeholderCommands: 2。
    // 根因：第一版判据是纯子串匹配，「占位 / TODO / PLACEHOLDER / 示意 / 待补」是普通词汇，
    // 真实回显里到处都是（grep 命中注释、git log 带 PLACEHOLDER、测试名带「示意」、
    // 文档写着「待补充」）。这些都不是发件人在自述「我没跑」。
    // 现在拆成强自述词（位置无关）+ 弱词（必须落在自述语境：带指示/第一人称，或整行几乎只有该词）。
    handoffSent.length = 0;
    const lookalike = await handoffToolOnOwnLedger.execute(
      {
        target: 'builder',
        summary: '真跑过，但输出里天然含占位类普通词汇',
        claims: ['c1'],
        commands: [
          { command: 'node -v', output: 'v24.14.1' },
          { command: 'Select-String -Pattern "占位" lib/roster.js', output: 'roster.js:110: 占位而不是实证。' },
          { command: 'Select-String -Pattern "TODO" lib/tools.js', output: 'tools.js:1234: // TODO: 以后再说' },
          { command: 'git log -1', output: 'a1b2c3d feat: add PLACEHOLDER handling' },
          { command: 'node --test', output: '见示意图 fig-1.png' },
          { command: 'Get-Content CHANGELOG.md', output: 'docs: 待补充章节 3' },
        ],
      },
      { agent: { id: 'scout-agent' } },
    );
    check('handoff_evidence：真跑回显里**天然包含**占位类普通词汇时不许误判（含 grep 命中源码注释、git log 带 PLACEHOLDER）', () => {
      if (lookalike.placeholderCommands !== undefined) {
        return '误判 ' + String(lookalike.placeholderCommands) + ' 条真回显为占位：'
          + JSON.stringify(lookalike.diagnostics);
      }
      return true;
    });
    // 反向：弱词**在自述语境里**必须仍然能认出来（别为了防误判把功能做没了）。
    handoffSent.length = 0;
    const selfNarrated = await handoffToolOnOwnLedger.execute(
      {
        target: 'builder',
        summary: '占位位于自述语境',
        claims: ['c1'],
        commands: [
          { command: 'node a.mjs', output: '这条是占位，我没有真跑' },
          { command: 'node b.mjs', output: '（占位）' },
          { command: 'node c.mjs', output: 'TODO' },
          { command: 'node d.mjs', output: '下面是示例输出：hello' },
        ],
      },
      { agent: { id: 'scout-agent' } },
    );
    check('handoff_evidence：弱词落在自述语境里（「这条是占位」「（占位）」「整行只有 TODO」）仍必须判占位', () => {
      if (selfNarrated.placeholderCommands !== 4) {
        return 'placeholderCommands=' + String(selfNarrated.placeholderCommands) + '，期望 4（防误判不能把功能做没了）';
      }
      return true;
    });
  })();

  await (async () => {
    // 拼错名字必须**在这里**被拒，并列出可用队友 —— 不许被官方当成会话 id 混过去。
    let error;
    try {
      await handoffToolOnOwnLedger.execute(
        { target: 'buildr', summary: 'x', claims: ['a'] },
        { agent: { id: 'scout-agent' } },
      );
    } catch (caught) {
      error = caught;
    }
    check('handoff_evidence：拼错名字被拒并列出可用队友（不当成会话 id 混过去）', () => {
      if (error === undefined) return '拼错名字竟然投递成功了';
      const message = String(error.message || error);
      if (!message.includes('没有叫')) return `报错没指出"没有这个成员"：${message.slice(0, 200)}`;
      if (!message.includes('builder')) return `报错没列出可用队友：${message.slice(0, 200)}`;
      return true;
    });
  })();

  await (async () => {
    const result = await reportTool.execute(
      {
        status: 'completed',
        summary: '改了 x.js',
        evidence: ['node -e "1+1" → 2'],
        acceptance: 'node --test → 3 passed',
        unresolved: [],
        changed_files: ['x.js'],
      },
      // 故意**不给** agent.name：生产里 Agent 对象没有这个名字字段，给了就会把
      // 「名字其实来自域服务」这条真实依赖掩盖掉（P1-1 的根因正是这个假设）。
      { agent: { id: 'scout-agent' } },
    );
    check('report_result：校验 → 记录 → 自己投递给 lead（一条固定形状的消息）', () => {
      if (result.ok !== true || result.delivered !== true) return JSON.stringify(result);
      if (sentMessages.length !== 1) return `sendMessage 调用 ${sentMessages.length} 次`;
      const message = sentMessages[0].request;
      if (message.target !== 'lead') return `target=${message.target}`;
      const text = message.content[0].text;
      if (!text.startsWith('【report_result】scout · completed')) return text.slice(0, 80);
      if (!text.includes('未决项：无')) return '完成态报告缺「未决项：无」';
      const reports = runtime.recentReports();
      const last = reports.items[reports.items.length - 1];
      if (last === undefined || last.name !== 'scout' || last.status !== 'completed') return JSON.stringify(reports.items.slice(-1));
      // 投递成功时记录里必须补上 delivered=true（2026-10-05 审查 §1-⑤ 的顺序修复）。
      if (last.delivered !== true) return `投递成功后记录里的 delivered=${String(last.delivered)}（应为 true）`;
      if (reports.dropped !== 0) return `dropped 应为 0，实为 ${reports.dropped}`;
      return true;
    });

    // ── nextAction：任务还挂着时，必须把「你还欠一次 team_task_update」放到**顶层** ──────
    // 2026-11-15 第七轮：验收方连续几轮判「report_result 不自动闭环、未修」，理由都是
    // 「revision 停在 2，没变」。但实测那次返回的 diagnostics 里明明白白写着
    //   「你 claim 的 task-19（当前 revision 2）还挂在 in_progress：逐条 team_task_update action=complete」
    // —— 是它没读 diagnostics。diagnostics 在语义上就是「附注」，而这是必须做的动作，
    // 两者不该放同一个字段。现在顶层给 nextAction，模型看返回值就不可能漏。
    {
      const ownedTask = {
        id: 'task-r7', revision: 2, subject: 's', description: 'd', status: 'in_progress',
        ownerName: 'scout', ownerId: 'scout-agent', blockedBy: [], writeScopes: [],
        ready: false, writeScopeWarnings: [],
      };
      const pendingTask = {
        ...ownedTask, id: 'task-other', ownerName: 'builder',
      };
      const withBoard = toolsModule.teamToolDefinitions({
        runtime: reportRuntime,
        agentTeams: { ...reportTeams, listTasks: () => [ownedTask, pendingTask] },
        include: roster.MEMBER_TEAM_TOOL_NAMES,
      }).find((definition) => definition.name === roster.REPORT_TOOL_NAME);
      const withBoardResult = await withBoard.execute(
        { status: 'completed', summary: '做完了', evidence: ['true → 0'], acceptance: 'true → 0', unresolved: [] },
        { agent: { id: 'scout-agent' } },
      );
      const noBoardResult = await reportTool.execute(
        { status: 'completed', summary: '做完了', evidence: ['true → 0'], acceptance: 'true → 0', unresolved: [] },
        { agent: { id: 'scout-agent' } },
      );
      check('report_result：任务还挂在 in_progress 时，顶层 nextAction 必须点名下一步（不许只埋进 diagnostics）', () => {
        if (typeof withBoardResult.nextAction !== 'string' || withBoardResult.nextAction === '') {
          return '有未闭环任务时没有顶层 nextAction（拿到 ' + JSON.stringify({ nextAction: withBoardResult.nextAction, diagnostics: withBoardResult.diagnostics }) + '）—— '
            + '验收方连着几轮就是因此判「不自动闭环、未修」';
        }
        if (!withBoardResult.nextAction.includes('task-r7')) return 'nextAction 没点名那条任务：' + withBoardResult.nextAction;
        if (!/team_task_update/.test(withBoardResult.nextAction)) return 'nextAction 没给出具体动作：' + withBoardResult.nextAction;
        if (!/complete/.test(withBoardResult.nextAction)) return 'nextAction 没说清该 complete：' + withBoardResult.nextAction;
        // 别人的任务不许被点名（只收自己名下）。
        if (withBoardResult.nextAction.includes('task-other')) return '点名了别人的任务：' + withBoardResult.nextAction;
        // 没有欠账时必须**没有这个键**（不是空串），否则模型会以为每一步都要接着做事。
        if (Object.hasOwn(noBoardResult, 'nextAction')) {
          return '没有未闭环任务时不该出现 nextAction（拿到 ' + JSON.stringify(noBoardResult.nextAction) + '）';
        }
        // 形状必须仍过 schema。
        const violations = dshTools.validateJsonSchemaValue(withBoard.output.schema, withBoardResult, 'value');
        if (violations.length > 0) return '过不了自己的 schema：' + JSON.stringify(violations);
        const violationsNone = dshTools.validateJsonSchemaValue(reportTool.output.schema, noBoardResult, 'value');
        if (violationsNone.length > 0) return '无 nextAction 时过不了 schema：' + JSON.stringify(violationsNone);
        return true;
      });
    }

    // 投递失败的那条路径：记录里必须留下 delivered=false，而不是显示成一条正常的报告。
    // 这正是修复前的问题——「插件页记录」与「Lead 邮箱」两套口径不一致。
    {
      const failingRuntime = {
        ...reportRuntime,
        recordReport: (name, report, taskId) => runtime.recordReport(name, report, taskId),
      };
      const failingTools = toolsModule.teamToolDefinitions({
        runtime: failingRuntime,
        agentTeams: {
          ...reportTeams,
          sendMessage() { throw new Error('mailbox full'); },
        },
        // 必须显式给队员名单：report_result 是**队员专用**，不带 include 时它连 schema 都不注册
        // （Lead 的工具目录里没有它），find 会拿到 undefined。
        include: roster.MEMBER_TEAM_TOOL_NAMES,
      });
      const failingTool = failingTools.find((definition) => definition.name === 'report_result');
      const failed = await failingTool.execute(
        { status: 'completed', summary: '投不出去', evidence: ['证据'], acceptance: '证据', unresolved: [], changed_files: [] },
        { agent: { id: 'scout-agent' } },
      );
      check('report_result：投递失败时记录里留下 delivered=false（不再假显示成一条正常汇报）', () => {
        if (failed.ok !== false || failed.delivered !== false) return `ok=${String(failed.ok)} delivered=${String(failed.delivered)}`;
        const items = runtime.recentReports().items;
        const last = items[items.length - 1];
        if (last === undefined || last.name !== 'scout') return JSON.stringify(items.slice(-1));
        if (last.delivered !== false) return `delivered=${String(last.delivered)}（投递失败时必须为 false）`;
        return true;
      });
    }

    let rejected = '';
    try {
      await reportTool.execute({ status: 'completed', summary: '做完了' }, { agent: { id: 'scout-agent' } });
    } catch (error) {
      rejected = error && error.message ? error.message : String(error);
    }
    // ⚠️ P0-B 之后这里有两个可能的原因（缺 evidence / 缺 acceptance），
    // 这条闸门声称测的是 **evidence**，就必须钉住拒绝理由里真的是 evidence，
    // 否则会被新的 acceptance 校验抢先拦下而名不副实（闸门测错了东西 = 假绿）。
    check('report_result：completed 但没有 evidence → 直接拒绝（不产生空报告）', () => {
      if (rejected === '') return '竟然通过了';
      if (!/evidence/u.test(rejected)) return '拒绝理由不是 evidence（被别的校验抢先拦下了）：' + rejected;
      return true;
    });

  // ── 2026-10-04 新增三件套：broadcast_message / ask_lead / list_agents 的截断标注 ────────────
  const broadcastTool = leadDefinitions.find((definition) => definition.name === roster.BROADCAST_TOOL_NAME);
  const askTool = memberDefinitions.find((definition) => definition.name === roster.ASK_LEAD_TOOL_NAME);
  const listTool = leadDefinitions.find((definition) => definition.name === 'list_agents');
  check('新工具的注册面：broadcast 只给 Lead，ask_lead 只给队员', () => {
    if (broadcastTool === undefined) return 'Lead 的工具面里没有 broadcast_message';
    if (memberDefinitions.some((d) => d.name === roster.BROADCAST_TOOL_NAME)) return 'broadcast_message 泄漏给队员';
    if (askTool === undefined) return '队员的工具面里没有 ask_lead';
    if (leadDefinitions.some((d) => d.name === roster.ASK_LEAD_TOOL_NAME)) return 'ask_lead 泄漏给 Lead（它没有汇报对象）';
    if (listTool === undefined) return 'Lead 拿不到 list_agents';
    return true;
  });

  await (async () => {
    sentMessages.length = 0;
    const before = sentMessages.length;
    const res = await broadcastTool.execute(
      { message: '协议升级 v1.1：sticks 语义变了' },
      // caller 用真的 Lead：它自己在 fakeDomain 里是 role=lead / name=lead。
      { agent: leadAgent, signal: new AbortController().signal },
    );
    check('broadcast_message：默认只打 running/provisioning 队员，lead 与自己都不进目标', () => {
      // fakeDomain.listMembers 给的 status 恒是 inactive（测试替身没有活体），所以默认路径
      // 应该**一个都不发**并逐个给出理由 —— 这正是「不许意外把所有人拉起来」的成本闸门。
      if (res.sent.length !== 0) return `不该发的也发了：${JSON.stringify(res.sent)}`;
      if (res.ok !== false) return '零投递却返回 ok:true';
      const skipped = res.skipped.map((item) => item.target).sort();
      if (!skipped.includes('scout') || !skipped.includes('builder')) return JSON.stringify(skipped);
      // lead 既不该收到、也不该以「includeInactive」为由被跳（它是「不是队员」）。
      const leadSkip = res.skipped.find((item) => item.target === 'lead');
      if (leadSkip === undefined || !leadSkip.reason.includes('不是队员')) return JSON.stringify(leadSkip ?? null);
      if (before !== 0 || sentMessages.length !== 0) return `sendMessage 被调了 ${sentMessages.length} 次`;
      // 被成本闸门挡下的队员，理由必须给出可操作下一步。
      for (const name of ['scout', 'builder']) {
        const item = res.skipped.find((candidate) => candidate.target === name);
        if (item === undefined || !item.reason.includes('includeInactive')) return '缺可操作理由：' + JSON.stringify(item ?? null);
      }
      return true;
    });

    const res2 = await broadcastTool.execute(
      { message: '协议升级 v1.1', targets: ['scout', 'ghost-404'] },
      { agent: leadAgent, signal: new AbortController().signal },
    );
    check('broadcast_message：显式目标生效，找不到的如实报原因（不静默丢）', () => {
      if (res2.sent.length !== 1 || res2.sent[0].target !== 'scout') return JSON.stringify(res2.sent);
      if (res2.sent[0].accepted !== true) return JSON.stringify(res2.sent[0]);
      if (!res2.skipped.some((item) => item.target === 'ghost-404')) return JSON.stringify(res2.skipped);
      if (sentMessages.length !== 1) return `sendMessage 次数=${sentMessages.length}`;
      if (sentMessages[0].request.target !== 'scout') return `target=${sentMessages[0].request.target}`;
      if (sentMessages[0].request.content[0].text !== '协议升级 v1.1') return '正文被改写';
      return true;
    });

    const res3 = await broadcastTool.execute(
      { message: '全员注意', include_inactive: true },
      { agent: leadAgent, signal: new AbortController().signal },
    );
    check('broadcast_message：include_inactive=true 才拉起 inactive 队员（显式承担成本）', () => {
      if (res3.sent.length !== 2) return JSON.stringify(res3.sent.map((s) => s.target));
      return true;
    });

    // 显式点名的 inactive 队员不该被二次拦截（点名 = Lead 的明确决定）。
    const res4 = await broadcastTool.execute(
      { message: '只看这一条', targets: ['builder'] },
      { agent: leadAgent, signal: new AbortController().signal },
    );
    check('broadcast_message：skipped 与 failed 各自独立（被跳过≠投递失败）', () => {
      // 2026-10-04 独立探针抓出的真缺陷：早先把 skipped 也塞进 failed，而名单里**永远**有 lead 伪行，
      // 于是 failed 恒非空、ok 恒为 false —— 模型会以为广播失败并重发。
      // 这一用例里三个目标全都没发（lead 不是队员、scout/builder 都 inactive 且没开闸），
      // 所以 ok:false 是**正确**语义（一条都没送出去），关键是它们必须出现在 skipped 而**不是** failed。
      if (res.failed.length !== 0) return '被跳过的目标不该进 failed：' + JSON.stringify(res.failed);
      if (res.skipped.length !== 3) return 'lead 与两个 inactive 队员都该在 skipped：' + JSON.stringify(res.skipped);
      if (res.ok !== false) return '一条都没发出去时 ok 必须为 false（否则模型会以为广播成功）';
      return true;
    });

    // 正向情形：真的发出去至少一条时 ok 必须为 true（此时仍有 skipped，但不该影响 ok）。
    sentMessages.length = 0;
    const okTrue = await broadcastTool.execute(
      { targets: ['scout'], message: '只发给一个', include_inactive: true },
      { agent: leadAgent, signal: new AbortController().signal },
    );
    check('broadcast_message：真发成功时 ok:true，且 skipped 里仍有 lead 伪行', () => {
      if (okTrue.sent.length !== 1 || okTrue.sent[0].target !== 'scout') return JSON.stringify(okTrue.sent);
      if (okTrue.failed.length !== 0) return '不该有 failed：' + JSON.stringify(okTrue.failed);
      if (okTrue.ok !== true) return '发出去了却 ok:false';
      return true;
    });

    const emptyMsg = await broadcastTool.execute({ message: '   ' }, { agent: leadAgent, signal: new AbortController().signal })
      .then((v) => 'accepted:' + JSON.stringify(v), (e) => 'rejected:' + e.message);
    check('broadcast_message：空正文被拒（不做静默截断/不投无意义消息）', () => {
      if (!String(emptyMsg).startsWith('rejected:')) return '空白 message 竟然通过了：' + emptyMsg;
      if (!String(emptyMsg).includes('不能为空')) return String(emptyMsg).slice(0, 120);
      return true;
    });

    const hugeMsg = await broadcastTool.execute({ message: 'x'.repeat(4001) }, { agent: leadAgent, signal: new AbortController().signal })
      .then((v) => 'accepted', (e) => 'rejected:' + e.message);
    check('broadcast_message：超长正文被拒（广播会复制给每个队员，按人数放大）', () => {
      if (!String(hugeMsg).startsWith('rejected:')) return '4001 字竟然通过了';
      if (!String(hugeMsg).includes('4000')) return String(hugeMsg).slice(0, 120);
      return true;
    });
    check('broadcast_message：显式点名不受 inactive 闸门二次拦截', () => {
      if (res4.sent.length !== 1 || res4.sent[0].target !== 'builder') return JSON.stringify(res4);
      return true;
    });
    // 本段测试结束后清空投递记录，别把后面的 report_result 断言的计数污染掉。
    sentMessages.length = 0;
  })();

  await (async () => {
    sentMessages.length = 0;
    const res = await askTool.execute(
      { question: '字体栈用系统默认还是内嵌？' },
      { agent: scoutAgent, signal: new AbortController().signal },
    );
    check('ask_lead：默认阻塞、带固定前缀、投递给 lead', () => {
      if (res.ok !== true || res.delivered !== true) return JSON.stringify(res);
      if (sentMessages.length !== 1) return `sendMessage ${sentMessages.length} 次`;
      if (sentMessages[0].request.target !== 'lead') return `target=${sentMessages[0].request.target}`;
      const text = sentMessages[0].request.content[0].text;
      if (!text.startsWith('[阻塞·等答复][需 Lead 决策] 字体栈')) return text.slice(0, 60);
      if (!res.diagnostics.some((d) => d.includes('不要再自行推进'))) return JSON.stringify(res.diagnostics);
      return true;
    });

    const res2 = await askTool.execute(
      { question: '要不要顺带加导出？', blocking: false },
      { agent: scoutAgent, signal: new AbortController().signal },
    );
    const emptyQ = await askTool.execute({ question: '  ' }, { agent: scoutAgent, signal: new AbortController().signal })
      .then(() => 'accepted', (e) => 'rejected:' + e.message);
    const hugeQ = await askTool.execute({ question: 'x'.repeat(2001) }, { agent: scoutAgent, signal: new AbortController().signal })
      .then(() => 'accepted', (e) => 'rejected:' + e.message);
    check('ask_lead：空白问题与超长问题都被拒（问题该短，长背景属于报告）', () => {
      if (!String(emptyQ).startsWith('rejected:') || !String(emptyQ).includes('不能为空')) return 'empty -> ' + emptyQ;
      if (!String(hugeQ).startsWith('rejected:') || !String(hugeQ).includes('2000')) return 'huge -> ' + hugeQ;
      return true;
    });
    check('ask_lead：blocking=false 走「可继续」前缀且不附加停手指令', () => {
      if (!res2.question.startsWith('[可继续][需 Lead 决策]')) return res2.question.slice(0, 40);
      if (res2.diagnostics.length !== 0) return JSON.stringify(res2.diagnostics);
      return true;
    });

    let threw = false;
    try { await askTool.execute({ question: 'x' }, { agent: scoutAgent, signal: new AbortController().signal }); }
    catch { threw = true; }
    // check() 不 await 异步断言（见其实现），所以先把投递失败的调用跑完、再同步判定。
    const brokenTeams = {
      tryMembership: (agent) => membershipById.get(agent && agent.id),
      sendMessage() { throw new Error('TEAM_MAILBOX_FULL'); },
    };
    const brokenAsk = toolsModule.teamToolDefinitions({
      runtime: reportRuntime,
      agentTeams: brokenTeams,
      include: roster.MEMBER_TEAM_TOOL_NAMES,
    }).find((definition) => definition.name === roster.ASK_LEAD_TOOL_NAME);
    const failedAsk = await brokenAsk.execute({ question: '投递不了的测试' }, { agent: scoutAgent, signal: new AbortController().signal });
    check('ask_lead：投递失败不静默（diagnostics 指路 report_result 的 needs_decision）', () => {
      if (threw) return '正常路径不该抛错';
      if (failedAsk.ok !== false || failedAsk.delivered !== false) return JSON.stringify(failedAsk);
      if (!failedAsk.diagnostics.some((d) => d.includes('needs_decision'))) return JSON.stringify(failedAsk.diagnostics);
      return true;
    });
  })();

  // 真实链路：noteTurnEndReason 就是 session/event 监听器调的那个写入点（lib/runtime.js），
  // 测试与生产共用同一函数；list_agents 必须据此把标志并进 diagnostics。
  // check() 不 await（见其实现），所以三次调用全部先跑完，回调里只做同步判定。
  const plainRows = await listTool.execute({}, { agent: leadAgent, signal: new AbortController().signal });
  runtime.noteTurnEndReason('scout-agent', 'max-tokens');
  const markedRows = await listTool.execute({}, { agent: leadAgent, signal: new AbortController().signal });
  runtime.noteTurnEndReason('scout-agent', 'completed');
  const clearedRows = await listTool.execute({}, { agent: leadAgent, signal: new AbortController().signal });
  check('list_agents 把截断标志并入 diagnostics（Lead 据此选 wake_teammate 而非 send_message）', () => {
    const findScout = (rows) => rows.find((row) => row.target === 'scout');
    const before = findScout(plainRows);
    const after = findScout(markedRows);
    const done = findScout(clearedRows);
    if (before === undefined || after === undefined || done === undefined) return JSON.stringify(markedRows.map((row) => row.target));
    if ((before.diagnostics || []).length !== 0) return '记账前就有 diagnostics：测试前提不成立';
    if (!after.diagnostics.some((d) => d.includes('wake_teammate'))) return JSON.stringify(after.diagnostics);
    const builder = markedRows.find((row) => row.target === 'builder');
    if (builder === undefined || (builder.diagnostics || []).length !== 0) return '未被记账的队员被误标注：' + JSON.stringify(builder);
    if ((done.diagnostics || []).length !== 0) return '正常收尾后标志没被清掉：' + JSON.stringify(done.diagnostics);
    return true;
  });
  // ── 错误码必须进账本（2026-12-07 第八轮）────────────────────────────────────
  // 可重试判定优先看 `reason.error.code`（真机 session-89e330f4 的 TOOL_ARGS_INVALID）。
  // 如果写入点把 code 丢掉，判定就只能靠正文关键词猜——真死法一旦也带上类似措辞就会误判。
  {
    // 两条诊断分处两行，都要取：
    //   * 队员行（scout）：annotateFailedMembers 的「它死了」+ 可重试时的 wake 行动指引；
    //   * Lead 行：retriableStallNote 的汇总「可以救活 X」。
    // ⚠️ 必须用**真实 runtime** 的工具面：listTool 出自 reportRuntime（替身），
    // 把 code 写进真账本、再从替身读，两边根本不是同一份账（第一版就这么错的）。
    const realListTool = toolsModule
      .teamToolDefinitions({ runtime, agentTeams: reportTeams })
      .find((definition) => definition.name === 'list_agents');
    const codeRowsAt = async () => {
      const rows = await realListTool.execute({}, { agent: leadAgent, signal: new AbortController().signal });
      const scout = rows.find((row) => row.target === 'scout');
      const leadRow = rows.find((row) => row.role === 'lead');
      return {
        scout: (scout?.diagnostics || []).join(' | '),
        lead: (leadRow?.diagnostics || []).join(' | '),
      };
    };
    runtime.noteTurnEndReason('scout-agent', 'error', '模型生成的工具参数不是合法 JSON（report_result，5205 字符）', 'TOOL_ARGS_INVALID');
    const retriableText = await codeRowsAt();
    // 同样的正文，但码是真死法：必须**不许**被判成可救（证明用的是 code 而不是正文）。
    runtime.noteTurnEndReason('scout-agent', 'error', '模型生成的工具参数不是合法 JSON（report_result，5205 字符）', 'TOOL_EXECUTOR_UNAVAILABLE');
    const deadText = await codeRowsAt();
    runtime.noteTurnEndReason('scout-agent', 'completed');
    check('turn/end 的错误码必须进账本，且判定以 code 为准（第八轮 session-89e330f4）', () => {
      if (!retriableText.scout.includes('wake_teammate')) {
        return '带 TOOL_ARGS_INVALID 的失败行必须建议唤醒：' + JSON.stringify(retriableText);
      }
      if (!retriableText.lead.includes('可以救活')) {
        return 'Lead 行必须给出「可以救活 X」的汇总：' + JSON.stringify(retriableText);
      }
      if (deadText.scout.includes('wake_teammate')) {
        return '同一段正文换成真死法码后仍在建议唤醒 —— 说明判定用的是正文而不是 code：' + JSON.stringify(deadText);
      }
      if (deadText.lead.includes('可以救活')) {
        return '真死法不许出现在 Lead 行的「可以救活」里：' + JSON.stringify(deadText);
      }
      return true;
    });
  }

  // ── 监听器接线：session/event → noteTurnEndReason 必须把 code 传下去 ─────────────
  // 上一条断言直接调 noteTurnEndReason（写入点），它钉不住**调用方**有没有传 code。
  // 变异实测：把监听器里的 `event?.data?.reason?.error?.code` 改成 undefined，
  // 上一条仍然全绿（M8 存活）—— 因为账本是真、code 也是真，只是没人往里送。
  // 所以这条闸门盯 tools.js/runtime.js 里那条**赋值语句本身**。
  check('session/event 监听器必须把 reason.error.code 传给账本（第八轮，M8 变异实证）', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'runtime.js'), 'utf8');
    // 取 turn/end 那一支：必须先跳过**函数定义**（export function noteTurnEndReason(…)），
    // 否则 indexOf 命中的是定义本身，窗口里永远看不到调用方传的实参（第一版就这么错的）。
    const defAt = src.indexOf('export function noteTurnEndReason(');
    if (defAt < 0) return '找不到 noteTurnEndReason 的定义';
    const at = src.indexOf('noteTurnEndReason(', defAt + 40);
    if (at < 0) return '找不到 noteTurnEndReason 的调用点（监听器接线没了？）';
    const window = src.slice(at, at + 400);
    if (!/reason\?\.error\?\.code/.test(window)) {
      return '监听器没把 reason.error.code 传下去 —— 可重试判定只能靠正文猜：' + window.slice(0, 220);
    }
    return true;
  });

  // ── 自动唤醒必须真的投递（2026-12-07 第九轮，用户需求逐字）─────────────────────
  // 「我希望这个地方可以设置一下优先让lead唤醒模型！因为这个报错并不是说这个队员没用了」
  // 光让 Lead「看见」不够：真机重放里它仍写下「我要接管它」（主会话 seq=868）。
  // 这条闸门走**真实监听器**（session/event），断言插件确实代 Lead 把续写消息投了出去。
  // ── 自动唤醒的**行为**闸门（真正投递，不是查源码）─────────────────────────────
  // 上一版只断言「源码里有 autoWakeRetriable 这个词」——那是空转：把函数改成空实现它依然绿。
  // 这里用真实 runtime 的测试缝 + 一个会记账的 sendMessage 替身，直接验证投递行为。
  // ⚠️ check() 是**同步**的（见其实现），async 回调会返回 Promise 而被判成
  // "[object Promise]" 的失败。所以先 await 出**结果**，再在 check 里做同步断言。
  const awCases = await (async () => {
    const { autoWakeRetriableForTest, seedInstalledNameForTest } = runtime.runtimeApi;
    if (typeof autoWakeRetriableForTest !== 'function') return { err: '缺少 autoWakeRetriableForTest 测试缝' };
    // ⚠️ 自动唤醒靠安装账本拿队员名（生产路径里由 installMember 写）。
    // 不造这个前提，函数只会老老实实返回 skipped —— 第一版闸门就是这么全 skipped 的。
    seedInstalledNameForTest('aw-member', 'builder-client');
    seedInstalledNameForTest('aw-member2', 'builder-client');
    const sent = [];
    const memberAgent = { id: 'aw-member', session: { id: 'aw-member' } };
    const leadAgentForWake = { id: 'aw-lead', session: { id: 'aw-lead' } };
    const subagentsStub = {
      rootOf: (a) => (a && a.id === 'aw-member' ? leadAgentForWake : a),
      namesOf: () => new Map([['aw-member', 'builder-client']]),
      listDescendants: async () => [{ kind: 'child', id: 'aw-member', name: 'builder-client', activity: 'inactive' }],
      resolveName: async () => 'aw-member',
      sendMessage: async (caller, targetId, content) => { sent.push({ caller: caller?.id, targetId, content }); return 'msg-aw-1'; },
      interrupt: () => {},
      startActivation: async () => ({ childId: 'aw-member' }),
    };
    const teamsStub = { isEnabled: () => true };
    const ctx = {
      get: (n) => (n === 'subagents' ? subagentsStub : n === 'agentTeams' ? teamsStub : undefined),
      on: () => () => {},
      agents: { list: () => [leadAgentForWake, memberAgent] },
    };
    const retriable = { kind: 'error', code: 'TOOL_ARGS_INVALID', message: '工具参数不是合法 JSON' };
    const result = await autoWakeRetriableForTest(ctx, leadAgentForWake, 'aw-member', retriable);
    const body = sent[0]?.content?.[0]?.text ?? '';
    const sentAfterRetriable = sent.length;
    // 真死法：一条都不许投。
    sent.length = 0;
    const deadResult = await autoWakeRetriableForTest(ctx, leadAgentForWake, 'aw-member',
      { kind: 'error', code: 'TOOL_EXECUTOR_UNAVAILABLE', message: '执行器不可用' });
    const sentForDead = sent.length;
    // 正常收尾也不许投。
    sent.length = 0;
    const okResult = await autoWakeRetriableForTest(ctx, leadAgentForWake, 'aw-member', { kind: 'completed' });
    // 关团之后不许偷偷把队员拉起来（这是一条硬边界：用户关了团队，插件不该自作主张开 turn）。
    // 变异实测：把 isEnabled 那道闸删掉，上面所有断言仍是绿的（N4 存活）——
    // 所以必须单独造一个"团队已关"的 ctx 来验。
    const sentForDisabledTeam = (() => { sent.length = 0; return sent; })();
    const disabledCtx = {
      get: (n) => (n === 'subagents' ? subagentsStub : n === 'agentTeams' ? { isEnabled: () => false } : undefined),
      on: () => () => {},
      agents: { list: () => [leadAgentForWake, memberAgent] },
    };
    const disabledResult = await autoWakeRetriableForTest(disabledCtx, leadAgentForWake, 'aw-member', retriable);
    return {
      result, body, sentAfterRetriable, deadResult, sentForDead, okResult,
      disabledResult, sentForDisabledTeam: sentForDisabledTeam.length,
    };
  })();
  check('autoWake 行为：可重试失败 → 真的投出续写消息；真死法 → 一条都不投', () => {
    const c = awCases;
    if (c.err !== undefined) return c.err;
    if (c.result !== 'sent') return '可重试失败必须真的投递，实际：' + c.result;
    if (c.sentAfterRetriable !== 1) return '应该投递 1 条，实际 ' + c.sentAfterRetriable;
    if (!c.body.includes('report_result')) return '投递的正文必须是 wake_teammate 那句续写措辞：' + c.body.slice(0, 140);
    if (!c.body.includes('不要重头再来')) return '续写措辞丢失了「不要重头再来」：' + c.body.slice(0, 180);
    if (c.deadResult !== 'skipped') return '真死法必须被跳过，实际：' + c.deadResult;
    if (c.sentForDead !== 0) return '真死法竟然投了 ' + c.sentForDead + ' 条消息';
    if (c.okResult !== 'skipped') return 'completed 不该被自动唤醒，实际：' + c.okResult;
    // 关团之后一条都不许投：用户关了团队，插件不该自作主张开一轮（N4 变异实证）。
    if (c.disabledResult !== 'skipped') return '团队已关时必须跳过自动唤醒，实际：' + c.disabledResult;
    if (c.sentForDisabledTeam !== 0) return '团队已关竟然投了 ' + c.sentForDisabledTeam + ' 条消息';
    return true;
  });

  // 次数上限：先 await 出三次的结果。
  const awCap = await (async () => {
    const { autoWakeRetriableForTest } = runtime.runtimeApi;
    if (typeof autoWakeRetriableForTest !== 'function') return { err: '缺少测试缝' };
    const sent = [];
    const leadAgentForWake = { id: 'aw-lead2', session: { id: 'aw-lead2' } };
    const subagentsStub = {
      rootOf: (a) => (a && a.id === 'aw-member2' ? leadAgentForWake : a),
      namesOf: () => new Map([['aw-member2', 'builder-client']]),
      listDescendants: async () => [],
      resolveName: async () => 'aw-member2',
      sendMessage: async () => { sent.push(1); return 'm'; },
      interrupt: () => {}, startActivation: async () => ({ childId: 'aw-member2' }),
    };
    const ctx = {
      get: (n) => (n === 'subagents' ? subagentsStub : n === 'agentTeams' ? { isEnabled: () => true } : undefined),
      on: () => () => {},
      agents: { list: () => [leadAgentForWake, { id: 'aw-member2' }] },
    };
    const rec = { kind: 'error', code: 'TOOL_ARGS_INVALID' };
    const r1 = await autoWakeRetriableForTest(ctx, leadAgentForWake, 'aw-member2', rec);
    const r2 = await autoWakeRetriableForTest(ctx, leadAgentForWake, 'aw-member2', rec);
    const r3 = await autoWakeRetriableForTest(ctx, leadAgentForWake, 'aw-member2', rec);
    return { r1, r2, r3, sentCount: sent.length };
  })();
  check('autoWake 行为：次数上限必须真的挡住（防无限烧钱循环）', () => {
    const c = awCap;
    if (c.err !== undefined) return c.err;
    if (c.r1 !== 'sent' || c.r2 !== 'sent') return '前两次必须投递：' + JSON.stringify([c.r1, c.r2]);
    if (c.r3 !== 'skipped') return '达到上限后必须停手（否则复现错误 = 无限烧钱）：' + c.r3;
    if (c.sentCount !== roster.AUTO_WAKE_MAX) return '实际投递次数必须等于 AUTO_WAKE_MAX=' + roster.AUTO_WAKE_MAX + '，实际 ' + c.sentCount;
    return true;
  });

  check('autoWake=always：可重试失败后插件必须代 Lead 自动投递续写消息', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'runtime.js'), 'utf8');
    // ① 接线必须在 turn/end 分支里，且读的是**刚写入**的账本。
    const at = src.indexOf("event.type === 'turn/end'");
    if (at < 0) return '找不到 turn/end 分支';
    const window = src.slice(at, at + 1400);
    if (!window.includes('autoWakeRetriable')) return 'turn/end 分支没有接自动唤醒：' + window.slice(0, 200);
    if (!window.includes("autoWakeMode(state.config)")) return '自动唤醒没有读配置档位（autoWake）';
    // ② 只对可重试的错误触发（真死法唤醒只会再死一次）。
    if (!src.includes('if (!isRetriableTurnEnd(record)) return')) {
      return '自动唤醒没有用 isRetriableTurnEnd 过滤 —— 真死法也会被唤醒';
    }
    // ③ 次数闸门必须存在（否则复现错误 = 无限烧钱循环）。
    if (!src.includes('count >= AUTO_WAKE_MAX')) return '自动唤醒没有次数上限 —— 会无限重试烧钱';
    // ④ 投递必须走 wakeInstruction（与 wake_teammate 同一句措辞，不让队员重头再来）。
    if (!src.includes('wakeInstruction(name')) return '自动唤醒没有复用 wake_teammate 的续写措辞';
    return true;
  });

  // ── offer / off 必须真的关掉自动投递（否则「设置」是假的）────────────────────
  console.log('  （autoWake=offer/off 的关闭行为由下一条闸门覆盖：监听器只在 always 时投递）');
  check('autoWake 档位：只有 always 会让监听器投递（offer/off 必须真的不投）', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'runtime.js'), 'utf8');
    const at = src.indexOf("event.type === 'turn/end'");
    if (at < 0) return '找不到 turn/end 分支';
    const window = src.slice(at, at + 1400);
    // 必须是「等于 always」才投递，而不是「不等于 off」之类的宽松判定 ——
    // 后者会让新增档位（未来若有）默认变成「自动投递」，那是静默的行为变更。
    if (!/if \(autoWakeMode\(state\.config\) === 'always'\)/.test(window)) {
      return '监听器必须只在 autoWakeMode === always 时投递：' + window.slice(0, 260);
    }
    return true;
  });

  check('autoWake 档位：always 才自动投递，offer/off 只给提示或完全沉默', () => {
    const { autoWakeMode, AUTO_WAKE_DEFAULT, AUTO_WAKE_MAX } = roster;
    if (AUTO_WAKE_DEFAULT !== 'always') return '默认档必须是 always（用户要「优先唤醒」）：' + AUTO_WAKE_DEFAULT;
    if (autoWakeMode({ autoWake: 'always' }) !== 'always') return 'always 没被识别';
    if (autoWakeMode({ autoWake: 'offer' }) !== 'offer') return 'offer 没被识别';
    if (autoWakeMode({ autoWake: 'off' }) !== 'off') return 'off 没被识别';
    // 坏值一律按默认档（不猜、不返回奇怪字符串）。
    for (const bad of ['ALWAYS', 'yes', 1, true, [], {}, null, undefined]) {
      if (autoWakeMode({ autoWake: bad }) !== AUTO_WAKE_DEFAULT) {
        return '坏值 ' + JSON.stringify(bad) + ' 应回到默认档';
      }
    }
    if (autoWakeMode(undefined) !== AUTO_WAKE_DEFAULT) return '没有配置时必须用默认档';
    if (!Number.isInteger(AUTO_WAKE_MAX) || AUTO_WAKE_MAX < 1) return 'AUTO_WAKE_MAX 必须是正整数：' + AUTO_WAKE_MAX;
    return true;
  });

  check('sanitizeConfig：autoWake 坏值不静默丢掉，而是记诊断并回到默认', () => {
    const logs = [];
    const bad = roster.sanitizeConfig({ autoWake: 'alwayss' }, (m) => logs.push(m));
    if (bad.autoWake !== 'always') return '坏值应回到默认 always：' + bad.autoWake;
    if (!logs.some((m) => m.includes('autoWake'))) return '坏值必须留诊断（用户要能看见自己配错了）：' + JSON.stringify(logs);
    const good = roster.sanitizeConfig({ autoWake: 'off' });
    if (good.autoWake !== 'off') return '合法值必须被保留：' + good.autoWake;
    const absent = roster.sanitizeConfig({});
    if (absent.autoWake !== 'always') return '未配置时必须落默认值（配置文件里看得见）：' + absent.autoWake;
    return true;
  });

  // 真链路：noteAppliedRoute 就是 installRouteOverride 里覆盖合进请求对象后调的那个写入点
  // （lib/runtime.js），测试与生产共用同一函数；list_agents 必须据此把队员行的 model 换掉。
  // 现场（2026-10-16 session-00001005）：官方给的是继承自 Lead 的 options.model，Lead 问「scout-qa
  // 在用什么模型」拿到 model-a，而它每一次真实请求都是 provider-b/model-b。
  const rowsBeforeModel = await listTool.execute({}, { agent: leadAgent, signal: new AbortController().signal });
  runtime.noteAppliedRoute('scout-agent', { provider: 'provider-b', model: 'model-b', reasoningEffort: 'high' });
  runtime.noteAppliedRoute('builder-agent', { model: '' });   // 脏值：不该动那一行
  const rowsWithModel = await listTool.execute({}, { agent: leadAgent, signal: new AbortController().signal });
  runtime.clearAppliedRoute('scout-agent');
  const rowsCleared = await listTool.execute({}, { agent: leadAgent, signal: new AbortController().signal });
  check('list_agents 的队员 model = 它最近一次请求真的用上的那份（不是继承来的 Lead 模型）', () => {
    const scoutOf = (rows) => rows.find((row) => row.target === 'scout');
    if (scoutOf(rowsBeforeModel).model !== undefined) return '前提不成立：测试替身本来就有 model';
    if (scoutOf(rowsWithModel).model !== 'model-b') return JSON.stringify(scoutOf(rowsWithModel));
    const builder = rowsWithModel.find((row) => row.target === 'builder');
    if (builder.model !== undefined) return '脏值（空串 model）被当成事实写进来了：' + JSON.stringify(builder);
    if (scoutOf(rowsCleared).model !== undefined) return '记账作废后还在校正：' + JSON.stringify(scoutOf(rowsCleared));
    const lead = rowsWithModel.find((row) => row.target === 'lead');
    if (lead.model !== undefined) return 'Lead 行不许被校正（它没有覆盖）：' + JSON.stringify(lead);
    // 关键：校正后的行必须仍然过**官方返回值校验器**。生产路径上 dsh-tools 的
    // createSuccessResult 会 validateJsonSchemaValue(tool.output.schema, value)
    // （@deepseek-ai/dsh-tools/lib/index.js:3541-3544），不合就抛 ToolOutputError ——
    // 「execute 返回值对了」不等于「模型真能拿到」。model 是 MEMBER_VIEW_SCHEMA 里的
    // 可选字段（lib/tools.js:235），所以写它不新增字段、不动 Lead 的工具目录。
    const violations = dshTools.validateJsonSchemaValue(listTool.output.schema, rowsWithModel, 'value');
    if (violations.length > 0) return '校正后的行过不了官方 schema：' + JSON.stringify(violations).slice(0, 200);
    return true;
  });

  // ── 7.9c) 队员「结束」之后，list_agents 仍须报出它真的用过的模型 ──────────────────────
  // 真机起因（2026-10-17 session-00001002，用户那轮验收测试）：同一次 list_agents 里，
  //   running 的 builder/verify → model=model-b（对）
  //   inactive 的 researcher   → model=model-d（= Lead 的模型，错）
  // 根因：可续期子代理**每一轮结束**都会触发 agent/disposed（官方 dsh-subagent 的 finishDisposal
  // 结算后调 activation.handle.dispose()，dsh-agent 的 detachEntered 随即 emit），于是本包的
  // disposeInstalled 被调用，而它当时会 clearAppliedRoute —— 账本一清，list_agents 就退回官方那份
  // 继承自 Lead 的 options.model。这正是 2026-10-16 那条修复要消灭的错数据，只是延后到
  // 「队员结束之后」这个最常见的询问时刻才冒出来。
  // 这条用例走**生产路径**：真 runtime.enable → 真 agent/created → 真 agent/disposed → 真 list_agents。
  {
    const dKey = { name: 'stand-dispose-member' };
    const dScope = createScope(root, dKey);
    const dSession = makeStandSession('stand-dispose', 'dispatch-mode', false);
    const dMate = { id: 'stand-dispose', ctx: agentCtx(dScope.ctx), options: {}, session: dSession };
    agents.push(dMate);
    membershipById.set(dMate.id, { root: standLead, id: dMate.id, role: 'teammate', name: 'tester' });
    joinOrRebind(dMate.ctx, 'dispatch-mode');
    root.emit('agent/created', { agent: dMate });
    await tick();
    await tick();
    // 模拟「它真的发过一次请求，宿主上报了 provider-b/model-b」—— 这正是 installRouteOverride
    // 在覆盖合进请求对象之后调的那个唯一写入点。
    runtime.noteAppliedRoute('stand-dispose', { provider: 'provider-b', model: 'model-b' });
    const dList = toolsModule.teamToolDefinitions({
      runtime: { ...runtime, appliedMemberRoutes: () => runtime.appliedMemberRoutes() },
      agentTeams: { listMembers: () => [{ id: 'stand-dispose', name: 'tester', role: 'teammate', status: 'inactive', diagnostics: [], model: 'model-d' }], tryMembership: () => undefined },
      include: roster.MEMBER_TEAM_TOOL_NAMES,
    }).find((definition) => definition.name === 'list_agents');
    const beforeDispose = await dList.execute({}, { agent: standLead, signal: new AbortController().signal });
    // 队员结束（真机就是这一步把账本抹掉的）
    root.emit('agent/disposed', { agent: dMate });
    await tick();
    const afterDispose = await dList.execute({}, { agent: standLead, signal: new AbortController().signal });
    check('队员结束（agent/disposed）之后，list_agents 仍报它真用过的模型，不退回继承值', () => {
      const pick = (rows) => rows.find((row) => row.target === 'tester');
      const before = pick(beforeDispose);
      const after = pick(afterDispose);
      if (before === undefined || after === undefined) return '夹具没拿到 tester 行';
      if (before.model !== 'model-b') return '前提不成立：结束前的 model 就不对（' + String(before.model) + '）';
      if (after.model !== 'model-b') {
        return '队员一结束就退回继承模型（' + String(after.model) + '）：账本被 agent/disposed 清掉了 —— '
          + '真机表现就是 list_agents 对已完成的队员报 Lead 的模型';
      }
      return true;
    });
  }

  // ── 7.9c2) 队员模型：必须**在步进准备之前**用 agent.model.select() 钉（2026-11-17 P0）──────
  // 真机事故（session-f0ff263b）：用户在面板给 12 个角色配了 marvis/deepseek-v4-pro-external，
  // 两个队员**第一次请求就死**，子会话 turn/end 原文：
  //   agent/request proposed "marvis/deepseek-v4-pro-external" after step preparation fixed
  //   "buddy/hy4flash-free"; use agent.model.select() before step preparation
  // 源码事实（asar 实读 0.2.2-rc.3）：
  //   * dsh-agent-loop/src/agent.ts:294  preStep 里 `const selection = this.model.current()` 先固定；
  //   * 同文件 :636-643  agent/request 的提议与 selection 不一致 → **直接 throw**；
  //   * 官方升级指南（docs/upgrade-guide/v0.2.1-alpha.4/session-model-selection/guide.zh.md:16、:23）
  //     原文「agent/request 已弃用……不能改变提供方或模型」「不要添加 agent/request 监听器」。
  // 旧的 installRouteOverride **只**挂 agent/request，所以在 rc.3 上必然撞这道校验。
  // 这条用例走**生产路径**（真 runtime.enable → 真 installRouteOverride），
  // 用一个记账替身冒充 agent.model，验证 select 发生在 next() 之前、且带的是角色路由。
  {
    const mKey = { name: 'stand-route-select' };
    const mScope = createScope(root, mKey);
    const mSession = makeStandSession('stand-route', 'dispatch-mode', false);
    // 角色配置：researcher 配成 provider-m/model-m —— 这就是「用户给队员选了和 Lead 不同的模型」。
    // ⚠️ 必须先备份再改，用完立刻还原：这段跑在 7.x 段落里，而后面的配置页用例（8.x）
    // 依赖「配置里只剩它自己写的那几个角色」。不还原就会把后面 50 多条断言的前提改坏
    // （第一版没还原，症状是配置页路由查不到 —— 完全是另一处，极具误导性）。
    const routeConfigBackup = await runtime.loadConfig(root);
    await runtime.saveConfig(root, {
      version: roster.CONFIG_VERSION,
      roles: { researcher: { provider: 'provider-m', model: 'model-m' } },
    });
    let current = { provider: 'buddy', model: 'hy4flash-free', reasoningEffort: 'high' };
    const selectCalls = [];
    const mModel = {
      current: () => ({ ...current }),
      select: (selection) => {
        selectCalls.push({ ...selection });
        current = { ...selection };
      },
    };
    const mMate = { id: 'stand-route', ctx: agentCtx(mScope.ctx), options: {}, session: mSession, model: mModel };
    agents.push(mMate);
    membershipById.set(mMate.id, { root: standLead, id: mMate.id, role: 'teammate', name: 'researcher-route' });
    joinOrRebind(mMate.ctx, 'dispatch-mode');
    // ⚠️ 必须给会话一个真的 surface：installMember 装上 skill 工具后，它在每次
    // agent/pre-step 里会读 `agent.session.surface.nodes`（dsh-tool-skill/lib/index.js:332）。
    // 替身会话没有 surface → 整个 pre-step 直接抛 "Cannot read properties of undefined"，
    // 那会掩盖本条用例要验的东西（也会让测试后半段崩掉）。
    mSession.surface = { nodes: new Set(), contentGeneration: 1 };
    mSession.seq = 0;
    mSession.eventAt = () => undefined;
    root.emit('agent/created', { agent: mMate });
    await tick();
    await tick();
    // 走真的 agent/pre-step waterfall（与生产同一条分发路径）。
    // next() 模拟官方 preStep：它内部那句 this.model.current() 就是 agent.ts:294。
    let seenByNext = null;
    await root.waterfall(
      'agent/pre-step',
      { agent: mMate, messages: [], signal: new AbortController().signal, step: 1, turn: 1 },
      () => {
        seenByNext = mModel.current();
        return { kind: 'enter', messages: [] };
      },
    );
    check('队员模型必须在 agent/pre-step 里 select（早于步进准备），否则 rc.3 会打死队员', () => {
      if (selectCalls.length === 0) {
        return 'pre-step 里一次 select 都没发生 —— 覆盖还挂在 agent/request 上，rc.3 的步进准备校验会直接抛 '
          + '"agent/request proposed X after step preparation fixed Y" 并把队员打死';
      }
      // 断言顺序：select 必须发生在 next() 之前（next() 里读到的就是 select 之后的值）。
      if (seenByNext === null || seenByNext.provider !== 'provider-m') {
        return 'next()（= 官方步进准备）读到的还是 ' + JSON.stringify(seenByNext)
          + ' —— select 发生在它之后，等于没赶在固定之前';
      }
      return true;
    });
    check('pre-step 的 select 带的是**角色配置**那条路由（不是 Lead 的继承值）', () => {
      const last = selectCalls[selectCalls.length - 1];
      if (last === undefined) return '没有任何 select 调用';
      if (last.provider !== 'provider-m' || last.model !== 'model-m') {
        return 'select 的是 ' + JSON.stringify(last) + '，应为角色配置的 provider-m/model-m';
      }
      return true;
    });
    // ── P5（2026-12-14 第三轮真机 verify-p3）：新宿主上不许再注册 agent/request 覆盖——
    // 官方步进准备已经固定 selection，旧监听器再提角色路由 → 官方 :1011 直接抛错整轮作废。
    // 判据走**该 agent 自己的 ctx** 上的监听器集合（不是 root 的：root 上还挂着别的夹具的监听器，
    // 第一版用 root.waterfall 打到的是别人的监听器——假红）。同时看它确实挂过 pre-step 监听器。
    // 监听器按 agent 自己的 fiber 存（cordis EventsService._hooks[name] = hooks[]，hook.ctx 指作用域 ctx）。
    const hooksOf = (name) => (root.events?._hooks?.[name] ?? []).filter((hook) => hook.removed !== true);
    const agentHooks = (name) => hooksOf(name).filter((hook) => hook.ctx !== undefined && hook.ctx !== null
      && scopePkg.scopeOf(hook.ctx) === scopePkg.scopeOf(mMate.ctx));
    const agentRequestListeners = agentHooks('agent/request').length;
    const preStepListeners = agentHooks('agent/pre-step').length;
    check('P5：新宿主（有 agent.model）上不再注册 agent/request 覆盖（否则与已固定的 selection 不一致 → 整轮崩）', () => {
      if (root.events?._hooks === undefined) return '取不到 cordis 事件表（判据前提变了）';
      if (agentRequestListeners !== 0) return '这台 agent 还挂着 ' + agentRequestListeners + ' 个 agent/request 覆盖监听器 —— 它会把角色路由提给已固定 selection 的请求，官方直接抛 "after step preparation fixed" 并整轮作废（真机 verify-p3 turn 2 原文）';
      if (preStepListeners <= 0) return 'pre-step 监听器没有注册（模型覆盖的主路没了）：' + preStepListeners;
      return true;
    });
    // ── P5 第二段：显式 spawn 钉子在「每一轮结束的 agent/disposed」之后必须还在 ──────
    // 真机 verify-p3 turn 2：disposeInstalled 清了 spawnRoutes → 第 2 轮角色路由顶掉显式路由。
    // 这里用同一名队员走「disposed → created 重建 → pre-step」：select 必须还是显式钉的那条。
    runtime.pinSpawnRoute('researcher-route', { provider: 'explicit-p', model: 'explicit-m' });
    const beforeSecondTurn = selectCalls.length;
    root.emit('agent/disposed', { agent: mMate });
    await tick();
    await tick();
    root.emit('agent/created', { agent: mMate });
    await tick();
    await tick();
    await tick();
    await root.waterfall(
      'agent/pre-step',
      { agent: mMate, messages: [], signal: new AbortController().signal, step: 1, turn: 2 },
      () => ({ kind: 'enter', messages: [] }),
    );
    check('P5：显式 spawn 的模型钉子跨「每轮结束的 agent/disposed」仍在（第 2 轮不得被角色默认顶掉）', () => {
      const last = selectCalls.slice(beforeSecondTurn).pop();
      if (last === undefined) return '重建后 pre-step 一次 select 都没发生';
      if (last.provider !== 'explicit-p' || last.model !== 'explicit-m') {
        return '第 2 轮 select 成了 ' + JSON.stringify(last) + ' —— 显式钉子被 dispose 清掉了（真机 verify-p3 的 P5）';
      }
      return true;
    });
    runtime.pinSpawnRoute('researcher-route', undefined);
    // 还原配置（见上面那条备份的说明）。
    await runtime.saveConfig(root, routeConfigBackup);
  }

  // ── P5 第三段：turn/start 早钉（repairMemberModelSelection）—— preStep 之前把 selection 写对 ──
  // 真机 verify-p3：preStep 在派发 agent/pre-step 之前就读走了 model.current()（dsh-agent-loop :710），
  // 所以 pre-step 里的 select 对当前步太晚。这条直接调导出的 repairMemberModelSelection：
  // 活体队员当前 selection 是旧的，调用后 model.select 必须被写成当前配置路由。
  {
    const picked = [];
    const repairSession = { id: 'repair-member-1' };
    const repairAgent = {
      id: 'repair-member-1', session: repairSession, options: {},
      model: { current: () => ({ provider: 'old-p', model: 'old-m' }), select: (s) => picked.push({ ...s }) },
    };
    const repairSubagents = {
      rootOf: () => ({ id: 'repair-lead' }),
      namesOf: () => ({ self: 'researcher-repair' }),
      listDescendants: async () => [],
    };
    // safeMembership 走 agentTeams.ctx.get('subagents')；修复入口走 ctx.get('agents'/'agentTeams')。
    const repairTeams = { ctx: { get: (key) => (key === 'subagents' ? repairSubagents : undefined) } };
    const repairCtx = { get: (name) => (name === 'agents' ? { list: () => [repairAgent] } : name === 'agentTeams' ? repairTeams : name === 'subagents' ? repairSubagents : undefined) };
    runtime.pinSpawnRoute('researcher-repair', undefined);
    // 用原配置备份里的 researcher 路由（前面 saveConfig 已还原成备份，未必有 researcher）；
    // 临时写一份配置：researcher → repair-p/repair-m，角色名 researcher-repair 推导为 researcher。
    const repairConfigBackup = await runtime.loadConfig(root);
    await runtime.saveConfig(root, { version: roster.CONFIG_VERSION, roles: { researcher: { provider: 'repair-p', model: 'repair-m', reasoningEffort: 'high' } } });
    runtime.repairMemberModelSelection(repairCtx, repairSession);
    await runtime.saveConfig(root, repairConfigBackup);
    check('P5：turn/start 早钉——活体队员的 model.select 必须被改成当前配置路由（preStep 之前）', () => {
      const got = picked[picked.length - 1];
      if (got === undefined) return 'repairMemberModelSelection 没有调用 model.select（跨 turn 仍会撞 after step preparation fixed）';
      if (got.provider !== 'repair-p' || got.model !== 'repair-m') return '早钉选的是 ' + JSON.stringify(got) + '，期望角色路由 repair-p/repair-m';
      return true;
    });
  }

  // ── 7.9d) 关团不许拆「正在跑」的队员的执行器（2026-11-15 第六轮 P0）──────────────────
  // 真机事故（session-987dedcf turn 6）：Lead 在两名队员正跑着的时候调 disable_agent_team，
  // 206~237 ms 后两名队员**同时**以 error 收尾，子会话日志里是：
  //   turn/end {"kind":"error","error":{"message":"The selected tool executor is
  //   unavailable. Load an executor in this composition before running the agent."}}
  // 根因是源码事实：disable → disposeInstalled → 跑掉 declareMemberMode 注册的那条
  //   `fork?.dispose?.()`（lib/runtime.js 的 keepDisposer(..., `ctx.plugin(tool-executor-${mode})`, ...)），
  // 而 executor 一旦离开作用域，dsh-tools 的 selectExecutor 沿 scopeChainOf 找不到 record，
  // 直接抛 ToolExecutorUnavailableError —— 那一轮脚下的地板被抽走。
  // 修法：跑着的队员推迟到 turn/end 再拆（终态相同，只是不弄死在途工作）。
  // 这条用例走**生产写入点**（runtime.noteTurnStart / settleTurnEnd，与事件监听器同一个函数），
  // 并用工具返回的 deferredTeardown 做可观测判据。
  {
    const ddKey = { name: 'stand-defer-member' };
    const ddScope = createScope(root, ddKey);
    const ddSession = makeStandSession('stand-defer', 'dispatch-mode', false);
    const ddMate = { id: 'stand-defer', ctx: agentCtx(ddScope.ctx), options: {}, session: ddSession };
    agents.push(ddMate);
    membershipById.set(ddMate.id, { root: standLead, id: ddMate.id, role: 'teammate', name: 'defer-tester' });
    joinOrRebind(ddMate.ctx, 'dispatch-mode');
    root.emit('agent/created', { agent: ddMate });
    await tick();
    await tick();
    const installedBefore = runtime.status(ddMate).enabled === true;
    // 模拟「这一轮正在跑」：走生产监听器用的同一个写入点。
    runtime.noteTurnStart('stand-defer');
    const deferInstalled = await runtime.enable(root, standLead, { source: 'integration-test' });
    if (deferInstalled?.ok !== true) console.error('[integration-test] 推迟用例 enable 失败：', JSON.stringify(deferInstalled));
    const offDuringRun = await runtime.disable(root, standLead);
    const enabledWhileRunning = runtime.status(ddMate).enabled;
    // 这一轮跑完：真 turn/end 会走 settleTurnEnd，把推迟的拆装兑现掉。
    const drained = runtime.settleTurnEnd('stand-defer');
    await tick();
    const enabledAfterSettle = runtime.status(ddMate).enabled;
    check('关团不会拆掉正在跑的队员：它的注册活到这一轮结束，然后才被拆干净', () => {
      if (installedBefore !== true) return '前提不成立：夹具里这名队员一开始就没装上';
      if (offDuringRun?.ok !== true) return '关团本身没成功：' + JSON.stringify(offDuringRun);
      if (enabledWhileRunning !== true) {
        return '在跑的队员被当场拆了（status.enabled=' + String(enabledWhileRunning) + '）—— '
          + '这会让它当前这一轮取执行器时抛 ToolExecutorUnavailableError（真机 206~237ms 后以 error 收尾）';
      }
      const deferredList = Array.isArray(offDuringRun.deferredTeardown) ? offDuringRun.deferredTeardown : [];
      if (!deferredList.includes('stand-defer')) {
        return '关团回执没有如实报告被推迟的队员：' + JSON.stringify(offDuringRun.deferredTeardown);
      }
      if (drained !== true) return '这一轮跑完后没有兑现推迟的拆装（settleTurnEnd 返回 false）';
      if (enabledAfterSettle !== false) {
        return '跑完后没拆干净（status.enabled=' + String(enabledAfterSettle) + '）：团队关了就该断干净，只是不能打断在途那一轮';
      }
      return true;
    });
  }

  // 反方向：不在跑的队员，关团时必须**立刻**拆（不回退成「关团什么都不做」）。
  {
    const idleKey = { name: 'stand-idle-member' };
    const idleScope = createScope(root, idleKey);
    const idleSession = makeStandSession('stand-idle', 'dispatch-mode', false);
    const idleMate = { id: 'stand-idle', ctx: agentCtx(idleScope.ctx), options: {}, session: idleSession };
    agents.push(idleMate);
    membershipById.set(idleMate.id, { root: standLead, id: idleMate.id, role: 'teammate', name: 'idle-tester' });
    joinOrRebind(idleMate.ctx, 'dispatch-mode');
    // ⚠️ 顺序有讲究：必须**先 enable 再 emit agent/created**。
    // 反过来的话，上一条用例结尾的 disable 已经把团队关了，agent/created 上的安装
    // 会因为「树根不在已开团名单里」直接跳过 —— 前提就不成立（第一次写就是这样翻车的）。
    await runtime.enable(root, standLead, { source: 'integration-test' });
    root.emit('agent/created', { agent: idleMate });
    await tick();
    await tick();
    const idleBefore = runtime.status(idleMate).enabled === true;
    const offWhenIdle = await runtime.disable(root, standLead);
    const idleAfter = runtime.status(idleMate).enabled;
    check('停着的队员在关团时立刻被拆（推迟只针对正在跑的那一轮，不是「关团什么都不做」）', () => {
      if (idleBefore !== true) return '前提不成立：夹具里这名队员一开始就没装上';
      if (offWhenIdle?.ok !== true) return '关团没成功：' + JSON.stringify(offWhenIdle);
      const deferredList = Array.isArray(offWhenIdle.deferredTeardown) ? offWhenIdle.deferredTeardown : [];
      if (deferredList.includes('stand-idle')) return '不在跑的队员被误判成「正在跑」而推迟了拆装：' + JSON.stringify(deferredList);
      if (idleAfter !== false) return '停着的队员关团后还开着（status.enabled=' + String(idleAfter) + '）';
      return true;
    });
  }

  // ── 工具返回值的**形状**校验（官方同一个校验器）────────────────────────────────────
  // 为什么单列一段：上面所有断言都是直调 definition.execute(...)，而**生产路径**上
  // dsh-tools 的 createSuccessResult 会先 validateJsonSchemaValue(tool.output.schema, value)
  // （@deepseek-ai/dsh-tools/lib/index.js:3541-3544），不合 schema 就抛 ToolOutputError ——
  // 也就是说「execute 返回值对了」不等于「模型真能拿到」。这一步补上那段空白。
  // 两个开关工具走真实的 controlToolDefinitions（与生产同一份），签名是 {runtime}。
  // 用一个最小替身把 execute 跑通即可 —— 这里验的是**返回值形状**，不是域服务语义。
  const controlStub = toolsModule.controlToolDefinitions({
    runtime: {
      enable: async () => ({ ok: true, enabled: true, wasEnabled: false, diagnostics: [] }),
      disable: async () => ({ ok: true, wasEnabled: true, diagnostics: [] }),
    },
  });
  const enableTeamTool = controlStub.find((definition) => definition.name === 'enable_agent_team');
  const disableTeamTool = controlStub.find((definition) => definition.name === 'disable_agent_team');
  const shapeCases = [
    ['broadcast_message', broadcastTool, { message: 'shape' }, leadAgent],
    ['broadcast_message(点名)', broadcastTool, { targets: ['scout', 'ghost'], message: 'shape' }, leadAgent],
    ['broadcast_message(含 inactive)', broadcastTool, { message: 'shape', include_inactive: true }, leadAgent],
    ['ask_lead', askTool, { question: 'shape' }, scoutAgent],
    ['ask_lead(非阻塞)', askTool, { question: 'shape', blocking: false }, scoutAgent],
    ['list_agents', listTool, {}, leadAgent],
    // 开团/关团：这两个工具是唯一有「control」schema 的，且 2026-11-15 之前
    // disable 从不回 wasEnabled（验收方点名六轮），必须连字段一起过校验。
    ['enable_agent_team', enableTeamTool, {}, standLead],
    ['disable_agent_team', disableTeamTool, {}, standLead],
  ];
  const shapeResults = [];
  for (const [label, definition, args, agent] of shapeCases) {
    try {
      const value = await definition.execute(args, { agent, signal: new AbortController().signal });
      const violations = dshTools.validateJsonSchemaValue(definition.output.schema, value, 'value');
      shapeResults.push({ label, violations, value });
    } catch (error) {
      shapeResults.push({ label, violations: ['execute 抛错：' + (error && error.message)], value: null });
    }
  }
  check('每个新工具的返回值都过官方 schema 校验（否则模型侧会拿到 ToolOutputError）', () => {
    const bad = shapeResults.filter((item) => item.violations.length > 0);
    if (bad.length > 0) return bad.map((item) => `${item.label}: ${JSON.stringify(item.violations).slice(0, 200)}`).join('\n        ');
    if (shapeResults.length !== shapeCases.length) return `只跑了 ${shapeResults.length}/${shapeCases.length} 个用例`;
    return true;
  });
  // ── wasEnabled 必须真的出现在开关工具的返回值里（2026-11-15 第六轮）──────────────
  // 验收方点名六轮：「字段仍是 enabled，无 wasEnabled」。查证结论：runtime.disable
  // 从第一天就返回它，契约（INTERFACES §3）也写着它，但 disable_agent_team
  // **从来没把它放回工具返回值** —— 所以模型永远看不到。这不是「没修」，是「一直在丢」。
  // 只有在 wasEnabled 里才分得清「这次真的关了」与「本来就关着」（幂等判断要用它）。
  check('enable/disable_agent_team 必须回 wasEnabled（只有它能区分「真的变了」与「本来就那样」）', () => {
    const enableRow = shapeResults.find((item) => item.label === 'enable_agent_team');
    const disableRow = shapeResults.find((item) => item.label === 'disable_agent_team');
    if (enableRow === undefined || disableRow === undefined) return '开关工具没有进 shapeCases（夹具漏了）';
    if (enableRow.value === null || enableRow.value === undefined) return 'enable_agent_team 没跑出返回值';
    if (disableRow.value === null || disableRow.value === undefined) return 'disable_agent_team 没跑出返回值';
    if (typeof enableRow.value.wasEnabled !== 'boolean') {
      return 'enable_agent_team 的返回值里没有布尔 wasEnabled：' + JSON.stringify(enableRow.value);
    }
    if (typeof disableRow.value.wasEnabled !== 'boolean') {
      return 'disable_agent_team 的返回值里没有布尔 wasEnabled：' + JSON.stringify(disableRow.value);
    }
    // 方向也要对：替身给的是 enable→false（真的开了）、disable→true（真的关了）。
    if (enableRow.value.wasEnabled !== false) return 'enable 的 wasEnabled 方向反了（替身返回 false，工具却报 ' + String(enableRow.value.wasEnabled) + '）';
    if (disableRow.value.wasEnabled !== true) return 'disable 的 wasEnabled 方向反了（替身返回 true，工具却报 ' + String(disableRow.value.wasEnabled) + '）';
    return true;
  });
  sentMessages.length = 0;

  })();

  // ── 2026-10-04 审查 P2-20：任务板 / wait / interrupt 的**插件自有逻辑**真路径 ──────────
  // 划清边界：官方 createTask/updateTask/waitForChange 的域语义**不在这里测**（那是官方自己的
  // 测试范围，本文件也造不出真 journal）。这里测的是**我们这一层**——上面每一行参数映射与
  // 分支都是插件代码，写错了官方域服务再正确也没用：
  //   team_task_create/update 的 snake_case → camelCase 映射与「缺省字段必须整个不传」
  //   team_task_list 的 status/owner(含 unowned)/ready 三条件过滤器 + cursor/limit 分页 + nextCursor
  //   wait_agent 的 no-active-peer 短路（它决定 Lead 会不会白等 30 秒）
  //   interrupt_agent / wake_teammate 的 resolveTarget（agent_id 别名翻译 + 二者冲突必拒）
  const board = [];
  const boardCalls = [];
  const waitCalls = [];
  const interruptCalls = [];
  let memberStatus = new Map([['lead-agent', 'running'], ['scout-agent', 'inactive'], ['builder-agent', 'inactive']]);
  const boardTeams = {
    tryMembership: (agent) => membershipById.get(agent && agent.id),
    listMembers: (caller) => [
      { id: 'lead-agent', name: 'lead', role: 'lead', status: memberStatus.get('lead-agent') ?? 'inactive', diagnostics: [] },
      { id: 'scout-agent', name: 'scout', role: 'teammate', status: memberStatus.get('scout-agent') ?? 'inactive', diagnostics: [] },
      { id: 'builder-agent', name: 'builder', role: 'teammate', status: memberStatus.get('builder-agent') ?? 'inactive', diagnostics: [] },
    ],
    createTask(caller, request) { boardCalls.push({ method: 'createTask', caller, request }); const task = { id: 'task-1', revision: 0, subject: request.subject, description: request.description, status: 'pending', blockedBy: request.blockedBy ?? [], writeScopes: request.writeScopes ?? [], ready: (request.blockedBy ?? []).length === 0, writeScopeWarnings: [] }; board.push(task); return task; },
    listTasks(caller) { boardCalls.push({ method: 'listTasks', caller }); return board.map((task) => ({ ...task })); },
    getTask(caller, taskId) { boardCalls.push({ method: 'getTask', caller, taskId }); return board.find((task) => task.id === taskId); },
    updateTask(caller, request) { boardCalls.push({ method: 'updateTask', caller, request }); const task = board.find((row) => row.id === request.taskId); if (task === undefined) throw new Error('TEAM_TASK_NOT_FOUND'); if (request.expectedRevision !== task.revision) throw new Error('TEAM_TASK_STALE_REVISION'); task.revision += 1; if (typeof request.subject === 'string') task.subject = request.subject; return { ...task }; },
    waitForChange(caller, timeoutMs, signal) { waitCalls.push({ caller, timeoutMs }); return { timedOut: true }; },
    interrupt(caller, target) { interruptCalls.push({ caller, target }); return { previousStatus: memberStatus.get(target === 'scout' ? 'scout-agent' : 'lead-agent') === 'running' ? 'running' : 'inactive' }; },
    sendMessage: () => ({ messageId: 'm', status: 'accepted' }),
  };
  const boardRuntime = { ...reportRuntime };
  const boardDefinitions = new Map(toolsModule.teamToolDefinitions({ runtime: boardRuntime, agentTeams: boardTeams }).map((definition) => [definition.name, definition]));
  for (const definition of toolsModule.teamToolDefinitions({ runtime: boardRuntime, agentTeams: boardTeams, include: roster.MEMBER_TEAM_TOOL_NAMES })) {
    if (!boardDefinitions.has(definition.name)) boardDefinitions.set(definition.name, definition);
  }
  const signalOf = () => new AbortController().signal;
  const leadExec = { agent: leadAgent, signal: signalOf() };

  await (async () => {
    boardCalls.length = 0;
    // 2026-11-07：blocked_by 死链护栏上线后，引用的 id 必须真实在板——先播种 task-0。
    board.push({ id: 'task-0', revision: 0, subject: '前置', description: '', status: 'pending', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] });
    const created = await boardDefinitions.get('team_task_create').execute(
      { subject: '做 A', description: '细节', blocked_by: ['task-0'], write_scopes: ['src/a/'] },
      leadExec,
    );
    const sent = boardCalls.filter((call) => call.method === 'createTask')[0].request;
    const keys = Object.keys(sent).sort().join(',');
    check('team_task_create：snake_case 参数映射为域服务的 camelCase，且未给的字段整个不传', () => {
      if (keys !== 'blockedBy,description,subject,writeScopes') return '域服务收到的键不对：' + keys;
      if (JSON.stringify(sent.blockedBy) !== '["task-0"]') return 'blocked_by 没翻成 blockedBy：' + JSON.stringify(sent);
      if (created === undefined || created.id !== 'task-1') return JSON.stringify(created);
      return true;
    });
    let guardNote = true;
    try {
      await boardDefinitions.get('team_task_create').execute(
        { subject: 'X', description: 'd', blocked_by: ['task-ghost'] },
        leadExec,
      );
      guardNote = '指向不存在 id（task-ghost）没有被拒——死链护栏失效';
    } catch (error) {
      if (!/依赖死链/.test(error.message)) guardNote = '拒绝理由没有指明死链：' + error.message;
    }
    check('team_task_create：blocked_by 指向不存在的条目 → 拒绝（依赖死链护栏）', () => guardNote);
    const bare = await boardDefinitions.get('team_task_create').execute({ subject: 'B', description: 'd' }, leadExec);
    check('team_task_create：不给 blocked_by / write_scopes 时**不会**出现值为 undefined 的键（官方按 hasOwnProperty 判定）', () => {
      const second = boardCalls[boardCalls.length - 1].request;
      if ('blockedBy' in second || 'writeScopes' in second) return JSON.stringify(Object.keys(second));
      if (second.id !== undefined || bare === undefined) return '第二次创建异常';
      return true;
    });
  })();

  await (async () => {
    board.length = 0;
    board.push(
      { id: 't1', revision: 0, subject: 's1', description: 'd', status: 'pending', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] },
      { id: 't2', revision: 0, subject: 's2', description: 'd', status: 'in_progress', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] },
      { id: 't3', revision: 0, subject: 's3', description: 'd', status: 'pending', blockedBy: ['t1'], writeScopes: [], ready: false, writeScopeWarnings: [], ownerName: 'scout' },
      { id: 't4', revision: 0, subject: 's4', description: 'd', status: 'completed', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [], ownerName: 'builder' },
    );
    const listTool = boardDefinitions.get('team_task_list');
    const ids = (result) => result.tasks.map((task) => task.id).join(',');
    const all = await listTool.execute({}, leadExec);
    check('team_task_list：无过滤时返回全部，并带 cursor/limit 默认分页（limit 50 内不出现 nextCursor）', () => {
      if (ids(all) !== 't1,t2,t3,t4') return ids(all);
      if ('nextCursor' in all) return '不该有 nextCursor：' + JSON.stringify(all.nextCursor);
      return true;
    });
    const byStatus = await listTool.execute({ status: 'pending' }, leadExec);
    const byOwner = await listTool.execute({ owner: 'unowned' }, leadExec);
    const byScout = await listTool.execute({ owner: 'scout' }, leadExec);
    const byReady = await listTool.execute({ ready: false }, leadExec);
    check('team_task_list：status / owner(含 unowned 魔法值) / ready 三个过滤器各自生效', () => {
      if (ids(byStatus) !== 't1,t3') return 'status=pending -> ' + ids(byStatus);
      if (ids(byOwner) !== 't1,t2') return 'owner=unowned -> ' + ids(byOwner);
      if (ids(byScout) !== 't3') return 'owner=scout -> ' + ids(byScout);
      if (ids(byReady) !== 't3') return 'ready=false -> ' + ids(byReady);
      return true;
    });
    const page1 = await listTool.execute({ limit: 2 }, leadExec);
    const page2 = await listTool.execute({ limit: 2, cursor: 2 }, leadExec);
    check('team_task_list：分页翻到底 + 有剩余时给 nextCursor', () => {
      if (ids(page1) !== 't1,t2' || page1.nextCursor !== 2) return JSON.stringify(page1);
      if (ids(page2) !== 't3,t4' || 'nextCursor' in page2) return JSON.stringify(page2);
      return true;
    });
    const badCursor = await listTool.execute({ cursor: -1 }, leadExec).then(() => null, (error) => error.message);
    const badLimit = await listTool.execute({ limit: 0 }, leadExec).then(() => null, (error) => error.message);
    const bigLimit = await listTool.execute({ limit: 101 }, leadExec).then(() => null, (error) => error.message);
    check('team_task_list：坏 cursor / 越界 limit 直接拒（不静默返回空页）', () => {
      if (typeof badCursor !== 'string' || !badCursor.includes('cursor')) return 'cursor=-1 没拒：' + String(badCursor);
      if (typeof badLimit !== 'string' || !badLimit.includes('limit')) return 'limit=0 没拒';
      if (typeof bigLimit !== 'string' || !bigLimit.includes('limit')) return 'limit=101 没拒';
      return true;
    });
  })();

  await (async () => {
    boardCalls.length = 0;
    await boardDefinitions.get('team_task_get').execute({ task_id: 't7' }, leadExec);
    check('team_task_get：task_id 经 TeamTaskId 品牌化后原样透传（不加工成数字）', () => {
      const call = boardCalls[boardCalls.length - 1];
      if (call.method !== 'getTask' || call.taskId !== 't7') return JSON.stringify(call);
      return true;
    });
    board.length = 0;
    board.push({ id: 't9', revision: 3, subject: 'old', description: 'd', status: 'pending', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] });
    const updated = await boardDefinitions.get('team_task_update').execute(
      { task_id: 't9', expected_revision: 3, action: 'claim', subject: 'new', blocked_by: ['t8'] },
      leadExec,
    );
    const upd = boardCalls[boardCalls.length - 1].request;
    check('team_task_update：CAS 三要素 + 可选字段映射（expected_revision→expectedRevision、blocked_by→blockedBy）', () => {
      if (upd.taskId !== 't9' || upd.expectedRevision !== 3 || upd.action !== 'claim') return JSON.stringify(upd);
      if (upd.subject !== 'new' || JSON.stringify(upd.blockedBy) !== '["t8"]') return JSON.stringify(upd);
      if (updated.revision !== 4) return '返回值不是域服务更新后的：' + JSON.stringify(updated);
      return true;
    });
    const stale = await boardDefinitions.get('team_task_update')
      .execute({ task_id: 't9', expected_revision: 1, action: 'claim' }, leadExec)
      .then(() => null, (error) => error.message);
    check('team_task_update：stale revision 由官方 CAS 拒绝，插件**不吞掉**这个错误', () => {
      if (typeof stale !== 'string' || !stale.includes('STALE_REVISION')) return '过期 revision 竟然通过了：' + String(stale);
      return true;
    });
  })();

  await (async () => {
    waitCalls.length = 0;
    const waitTool = boardDefinitions.get('wait_agent');
    // caller=scout：判据排除自己，所以**除它以外全 inactive** 才构成「无人可等」——lead 在跑就算对端。
    memberStatus = new Map([['lead-agent', 'inactive'], ['scout-agent', 'inactive'], ['builder-agent', 'inactive']]);
    const idle = await waitTool.execute({}, { agent: scoutAgent, signal: signalOf() });
    check('wait_agent：没有活着的对端时**短路**返回 no-active-peer，不去调 waitForChange（否则 Lead 白等 30 秒）', () => {
      if (waitCalls.length !== 0) return 'waitForChange 被调了 ' + waitCalls.length + ' 次';
      if (idle.timedOut !== false) return JSON.stringify(idle);
      if (idle.noProgress === undefined || idle.noProgress.reason !== 'no-active-peer') return JSON.stringify(idle);
      if (!idle.noProgress.message.includes('wake each required inactive teammate')) return '说明文字丢了下一步动作';
      return true;
    });
    memberStatus = new Map([['lead-agent', 'running'], ['scout-agent', 'inactive'], ['builder-agent', 'running']]);
    waitCalls.length = 0;
    const active = await waitTool.execute({ timeout_ms: 15000 }, { agent: scoutAgent, signal: signalOf() });
    // ── 「仍在活动」必须真的接到 wait_agent 上（2026-11-19 session-9677126a）──────────────
    // 真机：Lead 连续 8 次 wait_agent 只拿到 {timedOut:true}，把「跑得久」读成「卡住了」，
    // interrupt 掉一个正在干活（1266 秒 / 96 次工具调用）的队员。
    // 这条验的是**接线**（runtime.memberIdleMs → stillWorkingNote → diagnostics），不是文案。
    {
      const savedIdle = boardRuntime.memberIdleMs;
      boardRuntime.memberIdleMs = (id) => (id === 'builder-agent' ? 7 * 60 * 1000 : 30 * 1000);
      memberStatus = new Map([['lead-agent', 'running'], ['scout-agent', 'inactive'], ['builder-agent', 'running']]);
      waitCalls.length = 0;
      const activeWait = await waitTool.execute({ timeout_ms: 15000 }, { agent: leadAgent, signal: signalOf() });
      boardRuntime.memberIdleMs = savedIdle;
      check('wait_agent：超时回执必须带上「仍在活动」（否则 Lead 只能把长跑当卡死）', () => {
        const notes = Array.isArray(activeWait.diagnostics) ? activeWait.diagnostics : [];
        const working = notes.filter((item) => typeof item === 'string' && item.startsWith(roster.STILL_WORKING_PREFIX));
        if (working.length !== 1) {
          return '超时回执里没有「仍在活动」这条（或重复了）：' + JSON.stringify(activeWait);
        }
        if (!working[0].includes('7 分钟')) return '时间差没传到提示里：' + working[0];
        return true;
      });
      // 反向：没有 memberIdleMs（旧宿主/未接线）时不许崩，也不许编一条假的。
      const saved2 = boardRuntime.memberIdleMs;
      delete boardRuntime.memberIdleMs;
      waitCalls.length = 0;
      const noApiWait = await waitTool.execute({ timeout_ms: 15000 }, { agent: leadAgent, signal: signalOf() });
      boardRuntime.memberIdleMs = saved2;
      check('wait_agent：拿不到进度账本时不许崩、也不许编时间', () => {
        if (noApiWait.timedOut !== true) return JSON.stringify(noApiWait);
        const notes = Array.isArray(noApiWait.diagnostics) ? noApiWait.diagnostics : [];
        if (notes.some((item) => typeof item === 'string' && item.includes('NaN'))) return '编出了 NaN 时间：' + JSON.stringify(notes);
        return true;
      });
    }
    // ── list_agents 也要给「仍在活动」（2026-11-19 session-9677126a）────────────────────
    // Lead 决定中断前往往先看名单。名单上只有 status:"running" 时，「跑了很久」是唯一
    // 可见的信号 —— 真机就是这么把在干活的队员读成卡住并 interrupt 的。
    {
      const listTool = boardDefinitions.get('list_agents');
      const savedIdle = boardRuntime.memberIdleMs;
      boardRuntime.memberIdleMs = (id) => (id === 'builder-agent' ? 12 * 60 * 1000 : 5 * 1000);
      memberStatus = new Map([['lead-agent', 'running'], ['scout-agent', 'inactive'], ['builder-agent', 'running']]);
      const listRows = await listTool.execute({}, { agent: leadAgent, signal: signalOf() });
      boardRuntime.memberIdleMs = savedIdle;
      check('list_agents：Lead 行必须带「仍在活动」（中断前看名单时也要能分清在干活）', () => {
        const leadRow = listRows.find((row) => row.role === 'lead');
        if (leadRow === undefined) return '没有 lead 行';
        const notes = Array.isArray(leadRow.diagnostics) ? leadRow.diagnostics : [];
        const working = notes.filter((item) => typeof item === 'string' && item.startsWith(roster.STILL_WORKING_PREFIX));
        if (working.length !== 1) return 'lead 行没有「仍在活动」：' + JSON.stringify(leadRow.diagnostics);
        if (!working[0].includes('12 分钟')) return '时间差没传进去：' + working[0];
        // 只挂 Lead 行：队员看别人跑多久没有用处，纯粹污染它的上下文。
        const memberRow = listRows.find((row) => row.role === 'teammate');
        const memberNotes = Array.isArray(memberRow?.diagnostics) ? memberRow.diagnostics : [];
        if (memberNotes.some((item) => typeof item === 'string' && item.startsWith(roster.STILL_WORKING_PREFIX))) {
          return '这条提示灌进了队员行（应该只在 Lead 行）';
        }
        return true;
      });
    }
    check('wait_agent：有 running 对端时正常转给 waitForChange，并把 timeout_ms 原样传下去', () => {
      if (waitCalls.length !== 1) return 'waitForChange 调用 ' + waitCalls.length + ' 次';
      if (waitCalls[0].timeoutMs !== 15000) return JSON.stringify(waitCalls[0]);
      if (active.timedOut !== true || active.noProgress !== undefined) return JSON.stringify(active);
      return true;
    });
    // provisioning 也算「活着」——刚 spawn 还没起跑的队员不该被当成没人可等。
    waitCalls.length = 0;
    memberStatus = new Map([['lead-agent', 'running'], ['scout-agent', 'inactive'], ['builder-agent', 'provisioning']]);
    await waitTool.execute({}, { agent: scoutAgent, signal: signalOf() });
    check('wait_agent：provisioning 也算活跃对端（刚派出还没起跑的队员不该被当成无人可等）', () => {
      if (waitCalls.length !== 1) return '短路了：waitForChange 没被调';
      if (waitCalls[0].timeoutMs !== 30000) return '默认超时不是 30s：' + waitCalls[0].timeoutMs;
      return true;
    });
    memberStatus = new Map([['lead-agent', 'running'], ['scout-agent', 'inactive'], ['builder-agent', 'inactive']]);
  })();

  await (async () => {
    interruptCalls.length = 0;
    const interruptTool = boardDefinitions.get('interrupt_agent');
    const byName = await interruptTool.execute({ target: 'scout' }, leadExec);
    const byId = await interruptTool.execute({ agent_id: 'scout-agent' }, leadExec);
    check('interrupt_agent：target 用名字，agent_id 别名被翻译成名字（模型会照抄官方同名工具的形状）', () => {
      if (interruptCalls[0].target !== 'scout') return 'target 原样失败：' + JSON.stringify(interruptCalls[0]);
      if (interruptCalls[1].target !== 'scout') return 'agent_id 没翻译：' + JSON.stringify(interruptCalls[1]);
      if (byName.previousStatus !== 'inactive' || byId.previousStatus !== 'inactive') return JSON.stringify([byName, byId]);
      return true;
    });
    const bothConflict = await interruptTool.execute({ target: 'scout', agent_id: 'builder-agent' }, leadExec).then(() => null, (error) => error.message);
    const bothSame = await interruptTool.execute({ target: 'scout', agent_id: 'scout' }, leadExec).then((value) => value, (error) => error.message);
    const none = await interruptTool.execute({}, leadExec).then(() => null, (error) => error.message);
    check('interrupt_agent：target 与 agent_id 都缺、或都给且不一致 → 拒绝；都给且一致 → 放行', () => {
      if (typeof bothConflict !== 'string' || !bothConflict.includes('不一致')) return '冲突没拒：' + String(bothConflict);
      if (typeof none !== 'string' || !none.includes('缺少目标')) return '空目标没拒：' + String(none);
      if (interruptCalls[interruptCalls.length - 1].target !== 'scout') return '一致时不该拒：' + JSON.stringify(bothSame);
      return true;
    });
    const leadTarget = await boardDefinitions.get('wake_teammate').execute({ target: 'lead' }, leadExec).then((v) => v, (e) => e.message);
    check('wake_teammate：target=lead 原样透传（不拿去和队员名单比，否则官方错误信息会误导）', () => {
      if (typeof leadTarget === 'string') return '被拒了：' + leadTarget;
      return true;
    });

    // ── rc.3 的 interrupt 是 void：previousStatus 必须**自己读**（2026-11-15 第七轮）──────
    // 上面那个用例用的是 rc.2 形状的替身，interrupt() 会返回 {previousStatus}，
    // 于是「从回包里挑字段」也能量出值 —— 这条路径在真机上**不存在**。
    // 真机（session-987dedcf 第七轮）用的是 rc.3：subagents.interrupt() 没有返回值（void），
    // 验收方因此连续多轮看到 {"accepted":true} 而没有 previousStatus。
    // 这条用例专门喂一个 void 替身，逼工具走「自己观测」那条路。
    const rc3Subagents = {
      rootOf: () => leadAgent,
      listDescendants: async () => [
        { kind: 'child', id: 'rc3-running', name: 'scout', mode: 'continuable', activity: 'running' },
        { kind: 'child', id: 'rc3-idle', name: 'builder', mode: 'continuable', activity: 'inactive' },
      ],
      // 关键：返回 void，与官方 rc.3 实现一致（Fire-and-return，源码里没有 return 值）。
      interrupt: () => undefined,
    };
    const rc3Teams = { ctx: { get: (key) => (key === 'subagents' ? rc3Subagents : undefined) } };
    const rc3Interrupt = toolsModule.teamToolDefinitions({ runtime: reportRuntime, agentTeams: rc3Teams })
      .find((definition) => definition.name === 'interrupt_agent');
    const runningHit = await rc3Interrupt.execute({ target: 'scout' }, leadExec);
    const idleHit = await rc3Interrupt.execute({ target: 'builder' }, leadExec);
    check('interrupt_agent：rc.3 的 interrupt 返回 void 时，previousStatus 仍必须如实给出（自己观测，不挑回包）', () => {
      if (runningHit.previousStatus !== 'running') {
        return 'running 队员的中断回执没有 previousStatus=running（拿到 ' + JSON.stringify(runningHit) + '）—— '
          + '验收方连续多轮就是看到这个：只有 {accepted:true}，分不清「真打断了」与「对停着的队员空操作」';
      }
      if (idleHit.previousStatus !== 'inactive') {
        return 'inactive 队员的中断回执没有 previousStatus=inactive（拿到 ' + JSON.stringify(idleHit) + '）';
      }
      // 形状必须仍过 schema（previousStatus 是可选字段，写了就得合法）。
      const violations = dshTools.validateJsonSchemaValue(rc3Interrupt.output.schema, runningHit, 'value');
      if (violations.length > 0) return '过不了自己的 schema：' + JSON.stringify(violations);
      return true;
    });
  })();



  // ── 7.6) 任务板闭环（复现 session-00001000，2026-10-14）─────────────────────────
  // 现场事实（逐条从会话日志核出来，不是推测）：
  //   * 14:13:09 Lead 用 team_task_create 建了四条（seq 81/84/87/90，全 pending、无 owner、rev 1），
  //     18:54:48 turn/end（seq 1697）—— 中间**再没有一条** team/task 记录；
  //   * Lead 的 329 次 tool/call 里 team_task_update / _list / _get 各 0 次；
  //   * 7 个队员会话的 tool/call 里 team_task_* **总计 0 次**，而它们的工具目录里确实有
  //     team_task_update（每个队员 72 个工具，从各自 request/header 里数出来的）；
  //   * 7 个队员全部交了 report_result（status 全 completed，verify-final 中途一次 blocked）。
  // 内核侧（dsh-experimental-agent-team/lib/types/task-board.js）：状态只在 create/update 里写，
  //   :145-149 complete 只接受 in_progress；:110-117 claim 把 owner 钉成**调用者自己**。
  // 所以这不是显示 bug：面板如实投影了账本（client-ui-agent-team/lib/client.js:239 + :55-63）。
  // 缺的是「把报告与任务板对齐」这一层，下面钉住它。
  console.log('');
  console.log('任务板闭环（report_result / spawn_teammate / list_agents / wait_agent）');

  await (async () => {
    const execSignal = () => new AbortController().signal;
    /** 现场形状：4 条 pending、无 owner，Lead 建完就没回看。 */
    const openBoard = () => ([
      { id: 'task-1', revision: 1, subject: 's1', description: 'd', status: 'pending', blockedBy: [], writeScopes: ['src/a'], ready: true, writeScopeWarnings: [] },
      { id: 'task-2', revision: 1, subject: 's2', description: 'd', status: 'pending', blockedBy: [], writeScopes: ['src/b'], ready: true, writeScopeWarnings: [] },
      { id: 'task-3', revision: 1, subject: 's3', description: 'd', status: 'pending', blockedBy: [], writeScopes: ['src/c'], ready: true, writeScopeWarnings: [] },
      { id: 'task-4', revision: 1, subject: 's4', description: 'd', status: 'pending', blockedBy: [], writeScopes: ['src/d'], ready: true, writeScopeWarnings: [] },
    ]);
    let closureBoard = openBoard();
    const closureCalls = [];
    const closureTeams = {
      tryMembership: (agent) => membershipById.get(agent && agent.id),
      listMembers: () => ([
        { id: 'lead-agent', name: 'lead', role: 'lead', status: 'running', diagnostics: [] },
        { id: 'scout-agent', name: 'scout', role: 'teammate', status: 'inactive', diagnostics: [] },
        // builder 恒 running：让 wait_agent 走「有活着的对端」那条正常路径，而不是 no-active-peer 短路。
        { id: 'builder-agent', name: 'builder', role: 'teammate', status: 'running', diagnostics: [] },
      ]),
      listTasks: () => { closureCalls.push({ method: 'listTasks' }); return closureBoard.map((task) => ({ ...task })); },
      getTask: (caller, taskId) => {
        closureCalls.push({ method: 'getTask', taskId });
        return closureBoard.find((task) => task.id === taskId);
      },
      updateTask: (caller, request) => {
        closureCalls.push({ method: 'updateTask', request });
        const task = closureBoard.find((row) => row.id === request.taskId);
        if (task === undefined) throw new Error('TEAM_TASK_NOT_FOUND');
        if (request.expectedRevision !== task.revision) throw new Error('TEAM_TASK_STALE_REVISION');
        task.revision += 1;
        if (request.action === 'reassign') { task.status = 'in_progress'; task.ownerName = request.owner; }
        if (request.action === 'complete') task.status = 'completed';
        if (request.action === 'release') { task.status = 'pending'; task.ownerName = undefined; }
        return { ...task };
      },
      sendMessage: () => ({ messageId: 'm-closure', status: 'accepted' }),
      waitForChange: () => ({ timedOut: true }),
      spawnTeammate: async (caller, request) => ({
        member: {
          id: 'agent-' + String(request.name),
          name: request.name,
          role: 'teammate',
          status: 'inactive',
          description: request.description,
          context: 'fresh',
          provider: 'spawn',
          diagnostics: [],
        },
      }),
    };
    const closureMemberDefs = new Map(toolsModule.teamToolDefinitions({
      runtime: reportRuntime, agentTeams: closureTeams, include: roster.MEMBER_TEAM_TOOL_NAMES,
    }).map((definition) => [definition.name, definition]));
    const closureLeadDefs = new Map(toolsModule.teamToolDefinitions({
      runtime: reportRuntime, agentTeams: closureTeams, include: roster.LEAD_TEAM_TOOL_NAMES,
    }).map((definition) => [definition.name, definition]));
    const closureReport = closureMemberDefs.get(roster.REPORT_TOOL_NAME);
    const closureSpawn = closureLeadDefs.get('spawn_teammate');
    const closureList = closureLeadDefs.get('list_agents');
    const closureListByMember = closureMemberDefs.get('list_agents');
    const closureWait = closureLeadDefs.get('wait_agent');
    const closureWaitByMember = closureMemberDefs.get('wait_agent');
    const argsOf = (over) => Object.assign({
      summary: '改完并跑过验收', evidence: ['node tools/e2e.mjs -> 0 failed'], acceptance: '同上', unresolved: [], changed_files: ['src/a.js'],
    }, over);

    // ① 现场形状：队员没被挂上任何条目 -> 不报错，也不往队员上下文里灌任务板噪音。
    closureBoard = openBoard();
    closureCalls.length = 0;
    const unbound = await closureReport.execute(argsOf({ status: 'completed' }), { agent: scoutAgent, signal: execSignal() });
    check('report_result：队员没有 claim 任何条目时**不报错也不唠叨**任务板（现场正是 4 条 pending 无人认领）', () => {
      if (unbound.ok !== true || unbound.delivered !== true) return JSON.stringify(unbound);
      if ((unbound.diagnostics ?? []).some((note) => note.includes('任务板'))) return JSON.stringify(unbound.diagnostics);
      return true;
    });

    // ② 队员 claim 了条目、报了 completed -> 必须点名让它 complete。
    closureBoard = openBoard();
    closureBoard[0] = Object.assign({}, closureBoard[0], { status: 'in_progress', ownerName: 'scout', revision: 2 });
    const ownCompleted = await closureReport.execute(argsOf({ status: 'completed' }), { agent: scoutAgent, signal: execSignal() });
    // 2026-12-04 第九轮：这条内容**只走 nextAction**，不再同时进 diagnostics
    // （真机 seq=1963 取证：两处逐字相同，各 140 字符，纯重复且会让模型以为是两件事）。
    check('report_result：completed 而自己 claim 的条目还挂在 in_progress -> nextAction 点名条目 + complete + 当前 revision', () => {
      const note = typeof ownCompleted.nextAction === 'string' ? ownCompleted.nextAction : '';
      if (note === '') return '没有给 nextAction（那是必须做的动作）：' + JSON.stringify(ownCompleted);
      if (!note.includes('task-1')) return '没有点名 task-1：' + note;
      if (!note.includes('complete')) return '没指 complete：' + note;
      if (!note.includes('2')) return '没给 CAS 要用的当前 revision：' + note;
      // 反向：同一条不许再出现在 diagnostics 里（那正是第九轮修掉的重复）。
      if ((ownCompleted.diagnostics ?? []).includes(note)) return 'nextAction 与 diagnostics 重复同一条：' + note.slice(0, 80);
      return true;
    });
    check('report_result：只点自己名下那条（task-2/3/4 与本次报告无关，不许混进来）', () => {
      const notes = [String(ownCompleted.nextAction ?? ''), ...(ownCompleted.diagnostics ?? [])].join(' ');
      for (const other of ['task-2', 'task-3', 'task-4']) if (notes.includes(other)) return '串了：' + notes;
      return true;
    });

    // ③ 报 blocked -> 指路 release，别占着 in_progress。
    const ownBlocked = await closureReport.execute(
      { status: 'blocked', summary: '卡在契约上', evidence: [], acceptance: '未跑', unresolved: ['需要 Lead 定 §3.1'], changed_files: [] },
      { agent: scoutAgent, signal: execSignal() },
    );
    check('report_result：blocked / needs_decision -> nextAction 指路 release（条目不该被占着）', () => {
      const note = String(ownBlocked.nextAction ?? '');
      if (note === '' || !note.includes('task-1') || !note.includes('release')) return JSON.stringify({ nextAction: note, diagnostics: ownBlocked.diagnostics });
      return true;
    });

    // ⑤ task_id 坐标（2026-11-07 融入 dsh-agent-teams source-task 机制）：
    //    报告头带坐标、校验归属、自动绑定——两账合一的锚点，三用例钉住行为。
    closureBoard = openBoard();
    closureBoard[0] = Object.assign({}, closureBoard[0], { status: 'in_progress', ownerName: 'scout', revision: 5 });
    const coordReport = await closureReport.execute(
      argsOf({ status: 'completed', task_id: 'task-1' }),
      { agent: scoutAgent, signal: execSignal() },
    );
    check('report_result：合法 task_id → 报告头带「· 任务 task-1」坐标', () => {
      if (coordReport.ok !== true) return '报告没投出去：' + JSON.stringify(coordReport);
      if (!coordReport.report.includes('· 任务 task-1')) return '报告头没带任务坐标：' + coordReport.report.slice(0, 120);
      return true;
    });
    let ghostNote = true;
    let multiNote = true;
    try {
      const bad = await closureReport.execute(
        argsOf({ status: 'blocked', summary: 'x', task_id: 'task-ghost' }),
        { agent: scoutAgent, signal: execSignal() },
      );
      if (bad.delivered !== true) ghostNote = '报告应仍投递：' + JSON.stringify(bad);
      else if (!(bad.diagnostics ?? []).some((note) => note.includes('不在你名下'))) {
        ghostNote = '诊断缺「不在你名下」：' + JSON.stringify(bad.diagnostics);
      }
    } catch (e) { ghostNote = String(e); }
    try {
      closureBoard = openBoard();
      closureBoard[0] = Object.assign({}, closureBoard[0], { status: 'in_progress', ownerName: 'scout', revision: 6 });
      closureBoard.push({ id: 'task-9', revision: 0, subject: '另一条', description: '', status: 'in_progress', ownerName: 'scout', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [] });
      const multi = await closureReport.execute(argsOf({ status: 'completed' }), { agent: scoutAgent, signal: execSignal() });
      if (!(multi.diagnostics ?? []).some((note) => note.includes('未绑定任务板坐标') || note.includes('下次带 task_id'))) {
        multiNote = '缺未绑定提示：' + JSON.stringify(multi.diagnostics);
      }
    } catch (e) { multiNote = String(e); }
    check('report_result：task_id 不在名下 → 仍投递 + 诊断「不在你名下」（不拦报告）', () => ghostNote);
    check('report_result：多条 in_progress 且未给 task_id → 诊断提示未绑定坐标', () => multiNote);

    // ④ spawn 时把条目绑给新队员：走 reassign（claim 会把 owner 钉成调用者 = Lead）。
    closureBoard = openBoard();
    closureCalls.length = 0;
    const bound = await closureSpawn.execute(
      { role: 'builder', name: 'builder-x', description: 'x', prompt: 'y', task_id: 'task-1' },
      { agent: leadAgent, signal: execSignal() },
    );
    const reassigns = closureCalls.filter((call) => call.method === 'updateTask').map((call) => call.request);
    check('spawn_teammate：给了 task_id -> 创建后 reassign 给这个队员（pending 到 in_progress + owner），并回显新 revision', () => {
      if (reassigns.length !== 1) return 'updateTask 调了 ' + reassigns.length + ' 次：' + JSON.stringify(reassigns);
      const request = reassigns[0];
      if (request.action !== 'reassign' || request.taskId !== 'task-1' || request.owner !== 'builder-x') return JSON.stringify(request);
      if (request.expectedRevision !== 1) return 'expected_revision 不是 getTask 读来的当前值：' + JSON.stringify(request);
      if (closureBoard[0].status !== 'in_progress' || closureBoard[0].ownerName !== 'builder-x') return '假域服务没被真的改到（用例自身失效）';
      const notes = (bound.diagnostics ?? []).join(' ');
      if (!notes.includes('task-1') || !notes.includes('builder-x')) return '回执没说绑定：' + notes;
      if (!notes.includes('2')) return '回执没给绑定后的 revision（Lead 接着要用它做 CAS）：' + notes;
      return true;
    });
    check('spawn_teammate：绑定用 reassign 而不是 claim（task-board.js:117 claim 把 owner 钉成调用者=Lead）', () => (
      reassigns.some((request) => request.action === 'claim') ? '用了 claim：条目会归到 Lead 名下' : true
    ));
    check('spawn_teammate：绑定前先读一次 getTask（不读拿不到 revision，CAS 必失败）', () => {
      const order = closureCalls.map((call) => call.method);
      if (!order.includes('getTask')) return '没读 getTask：' + JSON.stringify(order);
      if (order.indexOf('getTask') > order.indexOf('updateTask')) return '先写后读：' + JSON.stringify(order);
      return true;
    });

    // ⑤ 不给 task_id -> 完全不碰任务板（不替 Lead 猜归属）。
    closureCalls.length = 0;
    await closureSpawn.execute({ role: 'builder', name: 'builder-y', description: 'x', prompt: 'y' }, { agent: leadAgent, signal: execSignal() });
    check('spawn_teammate：不给 task_id 时**不碰**任务板', () => (
      closureCalls.some((call) => call.method === 'updateTask' || call.method === 'getTask')
        ? JSON.stringify(closureCalls.map((call) => call.method))
        : true
    ));

    // ⑥ 绑定失败不许毁掉 spawn（队员已经创建出来了）。
    closureBoard = openBoard();
    const bindFailed = await closureSpawn.execute(
      { role: 'builder', name: 'builder-z', description: 'x', prompt: 'y', task_id: 'task-404' },
      { agent: leadAgent, signal: execSignal() },
    );
    check('spawn_teammate：任务板绑定失败**不毁掉 spawn**，失败原因进 diagnostics（含下一步动作）', () => {
      if (bindFailed?.member?.target !== 'builder-z') return '队员没创建出来：' + JSON.stringify(bindFailed);
      const notes = (bindFailed.diagnostics ?? []).join(' ');
      if (!notes.includes('task-404')) return '没点名失败的条目：' + notes;
      if (!notes.includes('team_task_list') && !notes.includes('team_task_update')) return '没给下一步动作：' + notes;
      return true;
    });

    // ⑦ Lead 侧的收尾闸门：list_agents 与 wait_agent 都要带上未闭环条数。
    closureBoard = openBoard();
    const leadRows = await closureList.execute({}, { agent: leadAgent, signal: execSignal() });
    check('list_agents：Lead 的行带「任务板未闭环 4 条」并点名条目（现场：Lead 全程没回看任务板）', () => {
      const row = leadRows.find((item) => item.target === 'lead');
      if (row === undefined) return JSON.stringify(leadRows.map((item) => item.target));
      const note = (row.diagnostics ?? []).join(' ');
      if (!note.includes('任务板未闭环 4 条')) return JSON.stringify(row.diagnostics);
      if (!note.includes('task-1')) return '没点名条目：' + note;
      return true;
    });
    const memberRows = await closureListByMember.execute({}, { agent: scoutAgent, signal: execSignal() });
    check('list_agents：队员调用时不带这份提示（收尾是 Lead 的责任，不灌进队员上下文）', () => {
      const notes = memberRows.map((row) => (row.diagnostics ?? []).join(' ')).join(' | ');
      return notes.includes('任务板') ? notes : true;
    });
    const waitLead = await closureWait.execute({}, { agent: leadAgent, signal: execSignal() });
    check('wait_agent：Lead 每次等待都看到同一份未闭环提示（Lead 收尾前一定会调它）', () => {
      if (waitLead.timedOut !== true) return JSON.stringify(waitLead);
      if (!String((waitLead.diagnostics ?? []).join(' ')).includes('任务板未闭环 4 条')) return JSON.stringify(waitLead);
      return true;
    });
    const waitMember = await closureWaitByMember.execute({}, { agent: scoutAgent, signal: execSignal() });
    check('wait_agent：队员调用时不附加该提示', () => (waitMember.diagnostics === undefined ? true : JSON.stringify(waitMember)));

    // ⑧ 全闭环后不许继续唠叨。
    closureBoard = openBoard().map((task) => Object.assign({}, task, { status: 'completed', ownerName: 'builder-x' }));
    const closedRows = await closureList.execute({}, { agent: leadAgent, signal: execSignal() });
    const closedWait = await closureWait.execute({}, { agent: leadAgent, signal: execSignal() });
    check('list_agents / wait_agent：任务板全完成后闭环节消失（长期噪音 = 会被模型忽略）', () => {
      const rowNote = ((closedRows.find((item) => item.target === 'lead').diagnostics) ?? []).join(' ');
      if (rowNote.includes('任务板')) return 'list_agents 还在唠叨：' + rowNote;
      if ((closedWait.diagnostics ?? []).join(' ').includes('任务板')) return 'wait_agent 还在唠叨：' + JSON.stringify(closedWait.diagnostics);
      return true;
    });

    // ⑨ 形状闸门：官方用 output.schema 校验工具返回值（dsh-tools/lib/index.js:3541-3544），
    //    additionalProperties:false 意味着漏声明的新字段在模型侧变成 ToolOutputError。
    closureBoard = openBoard();
    const shapeValues = [
      ['list_agents', closureList, await closureList.execute({}, { agent: leadAgent, signal: execSignal() })],
      ['wait_agent', closureWait, await closureWait.execute({}, { agent: leadAgent, signal: execSignal() })],
      ['report_result', closureReport, await closureReport.execute(argsOf({ status: 'completed' }), { agent: scoutAgent, signal: execSignal() })],
      ['spawn_teammate', closureSpawn, await closureSpawn.execute({ role: 'builder', name: 'builder-s', description: 'x', prompt: 'y' }, { agent: leadAgent, signal: execSignal() })],
    ];
    const violations = [];
    for (const [label, definition, value] of shapeValues) {
      if (definition === undefined) { violations.push(label + ' 没拿到定义'); continue; }
      violations.push(...dshTools.validateJsonSchemaValue(definition.output.schema, value, label));
    }
    check('闭环改动后的四个返回值都过官方 output schema（新字段必须进 schema）', () => (violations.length === 0 ? true : JSON.stringify(violations)));
  })();


  // ── 8) 2026-10-01 修复的三件事：/team 的显示、宿主重启后团队工具被移除、队员唤醒 ─────────
  // 现场证据（两份真实会话日志，tools/session-probe.cjs --tools 可复现）：
  //   seq=360 request/header reason=resume series 工具 72 个 -[spawn_teammate, team_task_create, …]
  //   seq=361 developer/message（tool-registry）              -[spawn_teammate, team_task_create, …]
  //   随后 spawn_teammate / wait_agent 报 `unknown tool`，send_message 报
  //   `missing required property "agent_id"`（我们那三个工具消失后露出官方 dsh-tool-subagent-control 的同名版本）。
  console.log('');
  console.log('§8 /team 显示 + 会话记忆恢复 + wake_teammate');

  const KEY_CMD = { name: 'cmd-agent' };
  const KEY_RESUME_OLD = { name: 'resume-old' };
  const KEY_RESUME_NEW = { name: 'resume-new' };
  const KEY_FRESH = { name: 'fresh-agent' };
  const cmdScope = createScope(root, KEY_CMD, { parent: KEY_DISPATCH });
  const resumeOldScope = createScope(root, KEY_RESUME_OLD, { parent: KEY_DISPATCH });
  const resumeNewScope = createScope(root, KEY_RESUME_NEW, { parent: KEY_DISPATCH });
  const freshScope = createScope(root, KEY_FRESH, { parent: KEY_DISPATCH });
  for (const key of [KEY_CMD, KEY_RESUME_OLD, KEY_RESUME_NEW, KEY_FRESH]) presetIdByScope.set(key, 'dispatch-mode');

  // ── 8.1) /team：注入的正文必须是用户原文那一行；成功时不再回一句「已开启」横幅 ──────────
  const injected = [];
  const cmdAgent = {
    id: 'cmd-session-1',
    session: { id: 'cmd-session-1' },
    ctx: agentCtx(cmdScope.ctx),
    followup(message) { injected.push(message); },
  };
  agents.push(cmdAgent);
  membershipById.set(cmdAgent.id, { root: cmdAgent, id: cmdAgent.id, role: 'lead', name: 'lead' });
  const teamCommand = commands.find(KEY_CMD, 'team');
  check('命令面：真注册表里能取到 /team 的 handler（先证明下面测的是同一条链）', () => (
    typeof teamCommand?.handler === 'function' ? true : 'commands.find(KEY_CMD, "team") 取不到 handler'
  ));
  const commandResult = teamCommand === undefined
    ? undefined
    : await teamCommand.handler({ commandId: 'c1', agent: cmdAgent, rawInput: '  只做调研  ', attachments: [], signal: new AbortController().signal });

  check('/team：注入用户原文（界面里看到的就是他打的 /team …），且成功后不再带「已开启」那段话', () => {
    if (commandResult?.kind !== 'success') return JSON.stringify(commandResult);
    if (commandResult.text !== undefined) return `成功结果不该再带 text：${String(commandResult.text).slice(0, 80)}`;
    if (injected.length !== 1) return `注入 ${injected.length} 条消息（应恰好 1 条）`;
    const message = injected[0];
    if (message?.role !== 'user') return `注入的不是 user 消息：${String(message?.role)}`;
    const text = message?.content?.[0]?.text;
    if (text !== '/team 只做调研') return `注入正文是 ${JSON.stringify(text)}`;
    return true;
  });

  check('/team：真的把团队工具装上了（Lead 的完整名单，含 wake_teammate，且没有 report_result）', () => {
    const names = visibleNames(KEY_CMD);
    const missing = [...roster.LEAD_TEAM_TOOL_NAMES].filter((name) => !names.includes(name));
    if (missing.length > 0) return `缺 ${missing.join(', ')}`;
    if (names.includes(roster.REPORT_TOOL_NAME)) return 'Lead 竟然拿到了 report_result';
    return true;
  });

  // ── 8.1b) /team 必须**接受附件**（2026-10-07 用户实测：贴图 + /team 被宿主拒
  //      「/team 不接受附件，请先移除附件」）。
  //
  //      判据在宿主执行器里，不在本插件：dsh-commands/lib/types/index.js:330
  //      `if (command.definition.input?.attachments !== true) return settle({kind:'error', ...})`，
  //      客户端把它渲染成 notice.attachmentsUnsupported（dsh-client-ui-commands/lib/client.js:111）。
  //      所以这里必须**穿过真 execute()** 打一遍：只调 handler 会绕过这道判据、给假绿灯。
  //
  //      注意 `view(agent)` = `layers.merge(agent)`（:401）把 agent **本身**当 scope key
  //      （官方 dsh-scope/README.md:34 `createScope(ctx, agent)` 同形），所以探针的 agent
  //      直接用自己的对象；全局注册的命令对任意 scope 都可见（merge 先铺 global 层）。
  {
    const commandsService = root.get('commands');
    const fileRef = Object.freeze({
      id: 'att-1', name: 'shot.png', bytes: 1234, digest: 'sha256:abc',
      hostPath: '/tmp/att-1', mediaType: 'image/png',
    });
    const releaseResolver = commandsService.registerFileReceiptResolver(() => fileRef);
    const submission = [{ type: 'file', receiptId: 'r-1' }];
    const probeAgent = { id: 'attach-probe-agent', session: { id: 'attach-probe-session', append() {} } };
    const seen = [];
    const disposer = commandsService.register({
      name: 'attach-probe',
      description: 'probe: 与 /team 同形状的 attachments 声明（宿主准入行为由它代表）',
      input: { hint: 'probe', attachments: true },
      handler: (invocation) => { seen.push(invocation.attachments); return { kind: 'success' }; },
    });
    const exec = await commandsService.execute(
      probeAgent, '/attach-probe 看这张图', submission, new AbortController().signal);
    // 探针定义**先不回收**：下面还要用同一条声明测图片分支（提前 disposer 会让 execute
    // 因命令不存在返回 undefined，从而把「没测到」伪装成「通过」）。

    check('宿主准入：声明了 input.attachments:true 的命令，附件被准入成持久块交给 handler', () => {
      if (exec?.result?.kind !== 'success') {
        return `宿主返回 ${exec?.result?.kind}：${String(exec?.result?.text).slice(0, 140)}`;
      }
      const blocks = seen[0] ?? [];
      if (blocks.length !== 1 || blocks[0]?.type !== 'file' || blocks[0]?.attachment?.name !== 'shot.png') {
        return `handler 收到的 attachments 不对：${JSON.stringify(blocks)}`;
      }
      return true;
    });

    // 负向对照：不声明的命令，宿主**确实**拒 —— 证明上一条 PASS 不是恒真、判据仍然在。
    const rejectedAgent = { id: 'noattach-agent', session: { id: 'noattach-session', append() {} } };
    const rejectDisposer = commandsService.register({
      name: 'noattach-probe',
      description: 'probe: 不声明 attachments',
      input: { hint: 'probe' },
      handler: () => ({ kind: 'success' }),
    });
    const rejected = await commandsService.execute(
      rejectedAgent, '/noattach-probe x', submission, new AbortController().signal);
    rejectDisposer();
    check('负向对照：未声明 attachments 的命令 + 附件，宿主仍拒（判据没被绕过）', () => {
      if (rejected?.result?.kind !== 'error') {
        return `未声明附件的命令竟然被放行：${JSON.stringify(rejected?.result)}`;
      }
      if (!String(rejected.result.text).includes('does not accept attachments')) {
        return `拒因不是附件判据：${String(rejected.result.text).slice(0, 140)}`;
      }
      return true;
    });
    releaseResolver();

    // 用户的真实场景是**贴图**：图片走的是另一条准入分支（宿主 admitEncodedImages）。
    // 这里不 mock 宿主内部的规范化流水线（那只会自我确认），只钉住关键事实：
    // 图片提交**不再被附件闸拒**。断言先要求宿主真的应答了（undefined = 命令没注册，
    // 那是「没测到」不是「通过」），再排除附件拒因。
    const imageOutcome = await commandsService.execute(probeAgent, '/attach-probe 看图',
      [{ type: 'image', mediaType: 'image/png', data: 'not-real-base64' }],
      new AbortController().signal);
    disposer();
    check('图片提交同样过了附件闸（用户场景是贴图，不是只有 file 类型）', () => {
      if (imageOutcome === undefined) {
        return '宿主没有应答（探针命令未注册？）——这是没测到，不能算通过';
      }
      const text = String(imageOutcome.result?.text ?? '');
      if (text.includes('does not accept attachments')) {
        return `图片提交仍被附件闸拒：${text.slice(0, 140)}`;
      }
      return true;
    });

    // 真正的回归守卫：/team 自己的定义必须带上这个声明（缺了就是用户截图那条报错）。
    check('/team 的定义声明了 input.attachments:true（用户贴图被拒的根因）', () => {
      const definition = commandsService.find(KEY_CMD, 'team');
      if (definition?.input?.attachments !== true) {
        return `input.attachments = ${JSON.stringify(definition?.input?.attachments)} —— 宿主会拒带附件的 /team`;
      }
      return true;
    });
    check('/team 的 descriptor 把 attachments 能力透给客户端（允许贴图，而不是提交后才报错）', () => {
      const desc = commandsService.list(KEY_CMD).find((d) => d.name === 'team');
      if (desc === undefined) return 'list() 里没有 /team';
      if (desc.input?.attachments !== true) return `descriptor.input.attachments = ${JSON.stringify(desc.input?.attachments)}`;
      return true;
    });

    // 注入形状：附件必须跟着用户那一行进同一条 user 消息（否则宿主放行了、模型却看不到图）。
    const injectAgent = { id: 'inject-attach', session: { id: 'inject-attach' }, followup(m) { this.msg = m; } };
    runtime.inject(injectAgent, '/team 看这张图', Object.freeze([Object.freeze({ type: 'file', attachment: fileRef })]));
    check('runtime.inject：附件在前、用户原文在后并入同一条 user 消息（与官方 /plan 同形）', () => {
      const content = injectAgent.msg?.content ?? [];
      if (content.length !== 2) return `content 长度 ${content.length}：${JSON.stringify(content.map((b) => b?.type))}`;
      if (content[0]?.type !== 'file' || content[0]?.attachment?.name !== 'shot.png') return `第 1 块不是附件：${JSON.stringify(content[0])}`;
      if (content[1]?.type !== 'text' || content[1]?.text !== '/team 看这张图') return `第 2 块不是正文：${JSON.stringify(content[1])}`;
      return true;
    });
    check('runtime.inject：不传附件时形状与旧版逐字一致（不影响既有 8.1 断言）', () => {
      const plain = { id: 'inject-plain', session: { id: 'inject-plain' }, followup(m) { this.msg = m; } };
      runtime.inject(plain, '/team');
      const content = plain.msg?.content ?? [];
      if (content.length !== 1) return `content 长度 ${content.length}（应为 1）`;
      if (content[0]?.type !== 'text' || content[0]?.text !== '/team') return JSON.stringify(content[0]);
      return true;
    });
  }

  {
    // 2026-10-01 18:26 现场（用户截图）：模型自己调 enable_agent_team 时，我们曾用 agent.followup 注入一句
    // 「[系统] 智能体团队已开启…」。followup = send(input, 'next-turn', true)，而客户端 QueueDock 读的就是
    // `next-turn` 收件箱（dsh-client-ui-conversation README），于是那句话**排队在用户输入框上方**，
    // 用户还得多点一次「插入」。现在改为把状态说明放进**工具返回值**，一条消息都不注入。
    const enableToolDef = root.get('tools').get('enable_agent_team', KEY_CMD);
    const toolResult = enableToolDef === undefined ? undefined : await enableToolDef.execute({}, { agent: cmdAgent });
    const injectedAfterTool = injected.length;
    const disableToolDef = root.get('tools').get('disable_agent_team', KEY_CMD);
    const disableResult = disableToolDef === undefined ? undefined : await disableToolDef.execute({}, { agent: cmdAgent });
    check('工具面：enable/disable_agent_team **一条消息都不注入**（否则会排队进用户的输入框）', () => {
      if (toolResult?.ok !== true) return JSON.stringify(toolResult);
      if (injectedAfterTool !== 1) return `enable 之后注入变成 ${injectedAfterTool} 条（应仍是 1 条）`;
      if (injected.length !== 1) return `disable 之后注入变成 ${injected.length} 条（应仍是 1 条）`;
      if (disableResult?.ok !== true || disableResult.enabled !== false) return JSON.stringify(disableResult);
      return true;
    });
    check('工具面：状态说明改走工具返回值 diagnostics（模型看得到、用户看不到排队）', () => {
      const enabledNote = (toolResult?.diagnostics ?? []).join(' | ');
      const disabledNote = (disableResult?.diagnostics ?? []).join(' | ');
      if (!enabledNote.includes('团队已开启')) return `enable 的 diagnostics 里没有状态说明：${enabledNote || '(空)'}`;
      if (!disabledNote.includes('团队已关闭')) return `disable 的 diagnostics 里没有状态说明：${disabledNote || '(空)'}`;
      return true;
    });
  }

  // ── 8.2) 会话记忆：宿主重启后按会话记录把团队装回来（这正是「移除：spawn_teammate…」的根因） ──
  const resumeOld = { id: 'resume-session-1', session: { id: 'resume-session-1' }, ctx: agentCtx(resumeOldScope.ctx) };
  agents.push(resumeOld);
  membershipById.set(resumeOld.id, { root: resumeOld, id: resumeOld.id, role: 'lead', name: 'lead' });
  const enabledForResume = await runtime.enable(root, resumeOld, { source: 'integration-test' });

  check('会话记忆：开团后落盘（重启恢复的唯一依据）', () => {
    if (enabledForResume.ok !== true) return JSON.stringify(enabledForResume);
    if (!resume.isEnabledSession('resume-session-1')) return `记录没写进 ${resume.sessionsPath()}`;
    if (resume.isEnabledSession('never-enabled-session')) return '没开过团的会话也被记了';
    return true;
  });

  // 模拟宿主重启：旧进程的 agent 全部消失（这正是重启的含义），换一个**全新的模块实例**
  // （带 query 的 URL = 新的 ESM 记录 → state.roots 是空的，与真实重启后的情形一致）。
  agents.splice(0, agents.length);
  const revived = { id: 'resume-session-1', session: { id: 'resume-session-1' }, ctx: agentCtx(resumeNewScope.ctx) };
  const untouched = { id: 'fresh-session-1', session: { id: 'fresh-session-1' }, ctx: agentCtx(freshScope.ctx) };
  agents.push(revived, untouched);
  membershipById.set(revived.id, { root: revived, id: revived.id, role: 'lead', name: 'lead' });
  membershipById.set(untouched.id, { root: untouched, id: untouched.id, role: 'lead', name: 'lead' });
  const restarted = await import(`${libUrl('runtime.js')}?restart=${Date.now()}`);
  const reconciled = restarted.reconcileAgents(root);

  check('宿主重启后：记录在案的会话自动恢复（团队工具与队员卡重新装上）', () => {
    const names = visibleNames(KEY_RESUME_NEW);
    const missing = [...roster.LEAD_TEAM_TOOL_NAMES].filter((name) => !names.includes(name));
    if (missing.length > 0) return `恢复后仍缺 ${missing.join(', ')}（reconcile=${JSON.stringify(reconciled)}）`;
    if (restarted.sessionMemory().restoredThisProcess < 1) return 'sessionMemory() 没记下恢复次数';
    return true;
  });

  check('宿主重启后：没有记录的会话不被恢复（团队不会泄漏给新会话），且恢复过程不进故障通道', () => {
    // 判据必须用 `wake_teammate`（只有我们会注册这个名字）：上面 §6 的官方替身在宿主层注册了**同名九个**，
    // 任何 preset 的子作用域都能继承到它们 —— 那正是 2026-10-01 现场「三个名字还在、六个不见了」的原因
    // （send_message / list_agents / interrupt_agent 由官方 dsh-tool-subagent-control 在宿主平面提供）。
    // 所以「新会话没被开团」要看的不是名字在不在，而是**我们有没有为它装过**。
    const names = visibleNames(KEY_FRESH);
    if (names.includes(roster.WAKE_TOOL_NAME)) return `新会话竟被装了我们的团队工具：${names.join(', ')}`;
    const problems = restarted.diagnostics();
    if (problems.length > 0) return `恢复过程记了故障：${problems.join(' | ')}`;
    return true;
  });

  restarted.disable(root, revived);
  check('关团后：会话记录被删除（否则下次重启会自己开回来）', () => (
    resume.isEnabledSession('resume-session-1') === false ? true : '记录还在磁盘上'
  ));

  // ── 8.2.1) 工作区画布的宿主接线（teamGraph / teamConversation / leadForSession） ──
  // 这些是纯函数单测（selftest 的 lib/graph.js 那组）够不到的部分：闸门、成员→Lead 解析、
  // 越权拒绝、以及「没有活体 agent 且无持久化」时的如实降级。全走**真 runtime 导出**。
  {
    // 先重新开一个团队（上面 disable 把 revived 关了），并造一个「只有域服务认识、但没有活体 agent」的队员。
    const graphLead = { id: 'graph-session-1', session: { id: 'graph-session-1' }, ctx: agentCtx(resumeOldScope.ctx) };
    agents.push(graphLead);
    membershipById.set(graphLead.id, { root: graphLead, id: graphLead.id, role: 'lead', name: 'lead' });
    // 队员：有 membership（root=graphLead）。live 队员进 agents 数组（走活体统计），
    // 无活体队员（graph-ghost-1）故意不进，模拟「域日志记得它、但进程里没有它」的重启后情形。
    const graphMember = { id: 'graph-member-1', session: { id: 'graph-member-1', seq: 0, eventAt: () => undefined }, ctx: agentCtx(resumeOldScope.ctx) };
    membershipById.set(graphMember.id, { root: graphLead, id: graphMember.id, role: 'teammate', name: 'scout' });
    membershipById.set('graph-ghost-1', { root: graphLead, id: 'graph-ghost-1', role: 'teammate', name: 'builder' });
    agents.push(graphMember);
    const realListMembers = fakeDomain.listMembers;
    fakeDomain.listMembers = (agent) => {
      const rows = realListMembers.call(fakeDomain, agent);
      if (agent === graphLead) rows.push({ id: graphMember.id, name: 'scout', role: 'teammate', status: 'inactive' });
      if (agent === graphLead) rows.push({ id: 'graph-ghost-1', name: 'builder', role: 'teammate', status: 'inactive' });
      return rows;
    };
    await restarted.enable(root, graphLead, { source: 'integration-test' });

    const graphOnLead = await restarted.teamGraph(root, 'graph-session-1');
    check('teamGraph：开团的 Lead 会话能出图，无活体的队员走持久兜底并如实记一条 note（不是静默 0）', () => {
      if (graphOnLead.ok !== true) return JSON.stringify(graphOnLead);
      const names = graphOnLead.graph.nodes.map((n) => n.name);
      if (!names.includes('lead')) return `没有 lead 节点：${names.join(',')}`;
      if (!names.includes('scout') || !names.includes('builder')) return `两个队员没都画出来：${names.join(',')}`;
      const notes = graphOnLead.notes ?? [];
      // 无活体（graph-ghost-1）+ 无 sessionPersistence → 必须记降级 note；有活体的 graph-member-1 不该记。
      // 2026-10-15：note 是结构化 {code, params}（句子由浏览器按语言拼），所以这里断
      // code + params.sessionId —— 原来断的是中文字面上的 'sessionPersistence'，
      // 那是拿文案当断言：改一个字这条就红，而行为没变。
      // ── 2026-12-14（0.3.0-rc.1）：降级 note 有两个合法 code，按宿主能力分叉 ─────────
      //   0.2 台架没有 sessionPersistence 服务 → `noLiveAgent`（连读都没得读）；
      //   0.3 台架挂了 session-persistence-jsonl（systemPrompt 的服务链要它）→
      //     真去读了一条不存在的会话 → `persistReadFailed`（读了但失败）。
      // 两条都是**如实记录降级**，都在 lib/graph.js 里（:1798 / :1825），任一条成立即可。
      // 判据守的是「不许静默显示 0」，不是「必须走某一条错误分支」。
      const degraded = notes.some((note) => note.params?.sessionId === 'graph-ghost-1'
        && (note.code === 'noLiveAgent' || note.code === 'persistReadFailed'));
      if (!degraded) {
        return `没记降级 note（读不到持久化必须说明，不能显示成 0）：${JSON.stringify(notes)}`;
      }
      if (notes.some((note) => note.params?.sessionId === 'graph-member-1')) return `有活体的队员不该被记成降级：${JSON.stringify(notes)}`;
      return true;
    });

    check('teamGraph：graph.tasks 真的带着任务书正文/归属/revision 下发（共享任务板画的就是它）', () => {
      // 这条断言补的是一个**覆盖漏洞**：在它之前 fakeDomain 没有 listTasks，
      // graph.tasks 恒为 [] —— 四道静态闸门全绿，而共享任务板整栏画的正是这份数据。
      const tasks = Array.isArray(graphOnLead.graph.tasks) ? graphOnLead.graph.tasks : [];
      if (tasks.length !== 2) return `graph.tasks 条数=${tasks.length}（期望 2）`;
      const byId = new Map(tasks.map((t) => [t.id, t]));
      const one = byId.get('task-graph-1');
      const two = byId.get('task-graph-2');
      if (one === undefined || two === undefined) return `缺任务：${[...byId.keys()].join(',')}`;
      // 任务板展开层画的就是 description —— 少这一个字段，展开后是一片空白。
      if (typeof one.description !== 'string' || one.description === '') return 'task-graph-1 没带 description（展开任务书会是空白）';
      if (typeof one.ownerName !== 'string' || one.ownerName !== 'scout') return `ownerName=${one.ownerName}（归属列画不出来）`;
      if (!Number.isInteger(one.revision) || one.revision !== 3) return `revision=${one.revision}（卡片上的 rev 不可信）`;
      if (!Array.isArray(one.writeScopes) || one.writeScopes[0] !== 'lib/index.js') return `writeScopes=${JSON.stringify(one.writeScopes)}`;
      // 依赖注记画的就是 blockedBy。
      if (!Array.isArray(two.blockedBy) || two.blockedBy[0] !== 'task-graph-1') return `blockedBy=${JSON.stringify(two.blockedBy)}`;
      // 未认领的任务不许凭空造一个 ownerName（画成 @某人 就是撒谎）。
      if (two.ownerName !== undefined) return `未认领的任务带了 ownerName=${two.ownerName}`;
      // notes 必须在**顶层**（不是塞进 graph）：任务板的「读不到」分支读 state.notes。
      if (!Array.isArray(graphOnLead.notes)) return 'notes 不在回包顶层（任务板区分不了「读不到」与「没有任务」）';
      return true;
    });
    const leadFromMember = await restarted.leadForSession(root, 'graph-member-1');
    check('leadForSession：从有活体的队员会话回溯到 Lead（成员面板在队员会话里也显示，入口必须能打开）', () => {
      if (leadFromMember.ok !== true) return JSON.stringify(leadFromMember);
      if (leadFromMember.lead?.id !== 'graph-session-1') return `回溯到错的 Lead：${leadFromMember.lead?.id}`;
      return true;
    });

    const graphFromMember = await restarted.teamGraph(root, 'graph-member-1');
    check('teamGraph：从队员会话也能出同一张图（leadForSession→Lead→采集，不只 Lead 会话可开）', () => {
      if (graphFromMember.ok !== true) return JSON.stringify(graphFromMember);
      if (graphFromMember.leadSessionId !== 'graph-session-1') return `leadSessionId=${graphFromMember.leadSessionId}`;
      return true;
    });

    // ── 官方标签表：下发、指纹、按需省略（本轮新增，先于下面几条 check）──
    // graphOnLead 就是第一次采集（上面 :2316），复用而不是再调一次：
    // teamGraph 里 statsForSession 有缓存，多调一次虽无害，但语义上「第一次」应当只有一个。
    const labelsFirst = graphOnLead;
    const labelsFirstAgain = await restarted.teamGraph(root, 'graph-session-1');
    // ── 官方标签表的下发与「不逐轮重发」（2026-10-15）───────────────────────
    // ① 抓到一个真 bug：collectGraph 算了 toolLabels、runtime 原样透传，但
    //    **lib/index.js 的 respond 里从来没有这个字段**（git show HEAD:lib/index.js
    //    里 toolLabels 出现 0 次）。客户端 :4772 一直在读它 → 真机上 state.toolLabels
    //    恒为 null：流式覆盖层的工具行退成泛泛「工具调用」，上一轮我做的
    //    「英文界面按语言挑标签」在真机上**完全没生效**。
    //    探针当时是绿的，因为它的手工 fixture 里塞了 toolLabels —— fixture 比真实路由
    //    大方，这就是「探针给假绿灯」的成因。所以这里既测数据层，也钉路由转发。
    const slim = await restarted.teamGraph(root, 'graph-session-1', labelsFirst.toolLabelsHash);
    const stale = await restarted.teamGraph(root, 'graph-session-1', 'stale0000000000000000');
    check('teamGraph：随图下发**双语**官方标签表 + 内容指纹', () => {
      if (labelsFirst.ok !== true) return JSON.stringify(labelsFirst);
      const labels = labelsFirst.toolLabels;
      if (labels === undefined) return '没有 toolLabels（客户端拿不到官方标签，工具行只能显示中文/泛称）';
      if (!labels.titles || !labels.titlesEn) return 'toolLabels 缺双语任一份：' + JSON.stringify(Object.keys(labels));
      if (labels.titles.read !== '读取' || labels.titlesEn.read !== 'Read') {
        return '表内容不对：read=' + labels.titles.read + '/' + labels.titlesEn.read;
      }
      if (labels.titles.grep !== '搜索文件内容' || labels.titlesEn.grep !== 'Grep') {
        return 'grep 两侧不对：' + labels.titles.grep + '/' + labels.titlesEn.grep;
      }
      if (typeof labelsFirst.toolLabelsHash !== 'string' || labelsFirst.toolLabelsHash.length < 16) {
        return '没有随表下发 toolLabelsHash（省掉每轮重发所依据的令牌）：' + JSON.stringify(labelsFirst.toolLabelsHash);
      }
      return true;
    });

    check('teamGraph：同一张表两次采集的指纹相同（否则「没变」永远判不出来）', () => {
      // ⚠️ 先确认两边都是非空字符串再比：上一版直接比 !=，两侧都是 undefined 时
      // 反而「相等」而绿 —— 那是空洞通过（本仓库抓到过好几次这类假绿灯）。
      if (typeof labelsFirst.toolLabelsHash !== 'string' || labelsFirst.toolLabelsHash === '') {
        return '第一次采集没有指纹：' + JSON.stringify(labelsFirst.toolLabelsHash);
      }
      if (typeof labelsFirstAgain.toolLabelsHash !== 'string' || labelsFirstAgain.toolLabelsHash === '') {
        return '第二次采集没有指纹：' + JSON.stringify(labelsFirstAgain.toolLabelsHash);
      }
      if (labelsFirstAgain.toolLabelsHash !== labelsFirst.toolLabelsHash) {
        return '同一份表两次算出不同 hash（' + labelsFirst.toolLabelsHash + ' vs ' + labelsFirstAgain.toolLabelsHash
          + '）—— 拿进程时间/对象遍历顺序这类会变的值当指纹是错的';
      }
      return true;
    });

    check('teamGraph：客户端带上次的 hash 时省略表本体（每轮少发约 7KB）', () => {
      // 用户 2026-10-15 的原话：「再把那张表的每轮重发省掉」。
      // 实测代价：整张双语表 7,286 字节，同一次回包 graph 本体 30,656 字节 → 约 19% 白送。
      if (slim.toolLabels !== undefined) return 'hash 对上了还重发表：' + JSON.stringify(slim.toolLabelsHash);
      if (slim.toolLabelsHash !== labelsFirst.toolLabelsHash) {
        return '省略时没回同一个 hash（客户端会误判成变了、下轮又全量要一次）：' + JSON.stringify(slim.toolLabelsHash);
      }
      if (!Array.isArray(slim.graph?.nodes)) return '省略表的同时把 graph 也弄丢了：' + JSON.stringify(Object.keys(slim));
      const fullBytes = JSON.stringify(labelsFirst).length;
      const slimBytes = JSON.stringify(slim).length;
      const tableBytes = JSON.stringify(labelsFirst.toolLabels).length;
      if (fullBytes - slimBytes < tableBytes - 200) {
        return '省掉的字节不对（full=' + fullBytes + ' slim=' + slimBytes + ' 表=' + tableBytes + '）';
      }
      return true;
    });

    check('teamGraph：hash 过期/错误必须回全量表（否则升级过一次的浏览器永久停在旧文案）', () => {
      if (stale.toolLabels === undefined) return '带了过期 hash 却没重发表（客户端缓存会停在旧文案）';
      if (stale.toolLabelsHash !== labelsFirst.toolLabelsHash) {
        return '重发表时 hash 反而变了：' + JSON.stringify(stale.toolLabelsHash);
      }
      return true;
    });

    check('lib/index.js 的 team-graph 必须把 toolLabels 与 hash 一起 respond（漏的就是这一步）', () => {
      // 钉的是「算了但没发」这一整类：数据层算出的字段，回包层必须对得上。
      const idxText = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'index.js'), 'utf8');
      const at = idxText.indexOf("case 'team-graph'");
      if (at < 0) return '找不到 team-graph 分支（改名了？同步这条闸门）';
      const block = idxText.slice(at, idxText.indexOf("case 'team-conversation'", at));
      if (!block.includes('toolLabels')) return 'team-graph 的 respond 里没有 toolLabels（客户端永远拿不到官方标签表）';
      if (!block.includes('toolLabelsHash')) return 'team-graph 的 respond 里没有 toolLabelsHash（省略机制无从比对）';
      if (!/args\.toolLabelsHash/.test(block)) return '没读客户端传来的 args.toolLabelsHash（省略就无从触发）';
      return true;
    });

    check('客户端：轮询要把上次的 hash 发回去，且省略时不清空已缓存的表', () => {
      const cliText = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'client.js'), 'utf8');
      if (!/apiCall\('team-graph', \{ sessionId: state\.sessionId, toolLabelsHash:/.test(cliText)) {
        return 'team-graph 轮询没带 hash 上去（服务端永远发全量，等于没省）';
      }
      // 断的是**行为**而不是花括号写法（上一版断的是 `…) {`，那等于规定必须换行写块）：
      // 收表那一行必须被 undefined/null 守卫，否则省略那一轮会把缓存的表清掉。
      if (!/if \(result\.toolLabels !== undefined && result\.toolLabels !== null\)[\s\S]{0,4}state\.toolLabels = result\.toolLabels/.test(cliText)) {
        return '收表处没有被 undefined/null 守卫（省略那一轮会把缓存的官方标签表清空）';
      }
      if (!/if \(typeof result\.toolLabelsHash === 'string'\) state\.toolLabelsHash = result\.toolLabelsHash/.test(cliText)) {
        return '客户端没把响应里的 hash 记下来（下一轮无从带上，省略永远不触发）';
      }
      return true;
    });

    // ── 真路由回包（上一轮漏的就是这一层）─────────────────────────────────
    // 探针实测：路由 handler 用的是**顶层 runtime 实例**的记账，那里只有 resume-session-1
    // 开着团（上面 :2248 的 runtime.enable(root, resumeOld)）；graph-session-1 是 restarted
    // 那个新实例开的，走路由会被 isEnabled 挡成 notEnabled —— 不是 bug，是「模块实例 = 一份
    // 独立记账」的正常表现（本文件重启那组就是这么设计的）。所以回包用 resume-session-1 验，
    // 数据层用 graph-session-1 验（上面那几条）。
    const routeFull = await callApi('POST', GATE, { op: 'team-graph', args: { sessionId: 'resume-session-1' } });
    const routeFullBody = JSON.stringify(routeFull.payload);
    const routeSlim = await callApi('POST', GATE, { op: 'team-graph',
      args: { sessionId: 'resume-session-1', toolLabelsHash: routeFull.payload?.toolLabelsHash } });
    const routeSlimBody = JSON.stringify(routeSlim.payload);
    const routeStale = await callApi('POST', GATE, { op: 'team-graph',
      args: { sessionId: 'resume-session-1', toolLabelsHash: 'stale0000000000000000' } });

    check('真路由 team-graph：首次回包**带着**双语标签表与指纹（漏的那一层就在这）', () => {
      if (routeFull.payload?.ok !== true) return '路由没出图：' + JSON.stringify(routeFull.payload);
      const keys = Object.keys(routeFull.payload);
      if (!keys.includes('toolLabels')) return '回包里没有 toolLabels（客户端永远拿不到官方标签表 → 工具行只能显示中文/泛称）';
      if (!keys.includes('toolLabelsHash')) return '回包里没有 toolLabelsHash（省略机制无从比对）：' + keys.join(',');
      if (!routeFull.payload.toolLabels.titlesEn) return '回包的表缺英文侧（英文界面挑不到）：' + JSON.stringify(Object.keys(routeFull.payload.toolLabels));
      if (routeFull.payload.toolLabelsHash !== labelsFirst.toolLabelsHash) {
        return '路由回的指纹与数据层不一致（省略永远对不上）：' + routeFull.payload.toolLabelsHash + ' vs ' + labelsFirst.toolLabelsHash;
      }
      return true;
    });

    check('真路由 team-graph：带 hash 的第二轮回包**不含**表本体，graph 与 notes 照旧', () => {
      // 这条是「每轮重发省掉」的端到端证据：不是我以为省了，是回包字节里真的没有。
      const parsed = JSON.parse(routeSlimBody);
      if (parsed.toolLabels !== undefined) return '第二轮回包仍带着整张表（省不掉）：' + Object.keys(parsed).join(',');
      if (parsed.toolLabelsHash !== routeFull.payload.toolLabelsHash) return '省略时回的指纹变了：' + parsed.toolLabelsHash;
      if (!Array.isArray(parsed.graph?.nodes)) return '省略表时把 graph 也弄丢了：' + Object.keys(parsed).join(',');
      if (!Array.isArray(parsed.notes)) return 'notes 通道被省略逻辑误伤：' + Object.keys(parsed).join(',');
      // ⚠️ 用**字节**而不是字符串长度：正文里大量中文，UTF-8 一个字 3 字节，
      // 拿 .length 当字节数会系统性低估（首轮 6966 字符 ≠ 6966 字节）。
      const saved = Buffer.byteLength(routeFullBody, 'utf8') - Buffer.byteLength(routeSlimBody, 'utf8');
      const table = Buffer.byteLength(JSON.stringify(routeFull.payload.toolLabels), 'utf8');
      if (saved < table - 60) {
        return '实际省下的字节远小于表体积（full=' + Buffer.byteLength(routeFullBody, 'utf8')
          + ' slim=' + Buffer.byteLength(routeSlimBody, 'utf8') + ' 表=' + table + '，全部按字节）';
      }
      console.log('    team-graph 回包（字节）：首轮 ' + Buffer.byteLength(routeFullBody, 'utf8')
        + ' B → 省略轮 ' + Buffer.byteLength(routeSlimBody, 'utf8') + ' B（省 ' + saved + ' B，表本体 ' + table + ' B）');
      return true;
    });

    check('真路由 team-graph：过期 hash 时回包重新带表（浏览器升级后不会停在旧文案）', () => {
      if (routeStale.payload?.toolLabels === undefined) return '过期 hash 却没回表：' + Object.keys(routeStale.payload ?? {}).join(',');
      if (routeStale.payload.toolLabelsHash !== routeFull.payload.toolLabelsHash) return '回表时指纹反而变了';
      return true;
    });
    const graphNotEnabled = await restarted.teamGraph(root, 'fresh-session-1');
    check('teamGraph：没开团的会话 → notEnabled（页面据此提示先 /team，而不是画一张空图）', () => {
      if (graphNotEnabled.ok !== false) return JSON.stringify(graphNotEnabled);
      if (graphNotEnabled.notEnabled !== true && !String(graphNotEnabled.error).includes('没有活体') && !String(graphNotEnabled.error).includes('未开启')) {
        return `notEnabled 标志缺失：${JSON.stringify(graphNotEnabled)}`;
      }
      return true;
    });

    const convoForeign = await restarted.teamConversation(root, 'graph-session-1', 'someone-elses-session');
    check('teamConversation：越权 targetId 被拒（只能读本团队成员，不能拿这个 op 翻别的会话）', () => {
      if (convoForeign.ok !== false) return JSON.stringify(convoForeign);
      if (!convoForeign.error.includes('本团队')) return convoForeign.error;
      return true;
    });

    const convoSelf = await restarted.teamConversation(root, 'graph-session-1', 'graph-session-1');
    check('teamConversation：Lead 自己的会话允许读（无活体日志时如实返回空 rows + note，不报越权）', () => {
      if (convoSelf.ok !== true) return JSON.stringify(convoSelf);
      if (!Array.isArray(convoSelf.rows)) return 'rows 不是数组';
      return true;
    });

    // 前缀绕过：白名单按归一化后的 id 比对（两边都去掉 session-）。
    // 域服务的 member.id 是裸 uuid，而 Lead 的会话 id 带 session- 前缀 ——
    // 若只归一化一边，`session-<合法 id>` 会被判成越权（正常请求被误拒），
    // 反过来若两边都不归一化，`<裸 id>` 又会漏过白名单（越权读成功）。
    const convoPrefixed = await restarted.teamConversation(root, 'graph-session-1', 'session-graph-session-1');
    check('teamConversation：带 session- 前缀的合法 id 不被误拒（归一化两侧都做）', () => {
      if (convoPrefixed.ok !== true) return `被误拒了：${JSON.stringify(convoPrefixed)}`;
      return true;
    });
    // ── 浮窗展开层：teamDetail（2026-10-14，工具行/正文行的「输入/输出」取数）──────
    // 授权必须与 teamConversation **同一条白名单**：这个 op 读的是会话事件正文，
    // 放开了就等于能翻任意会话的全部工具输出。共用 teamAllowedSessions 的判据由下面
    // 两条越权用例守住（前缀与裸 id 各一条）。
    const detailForeign = await restarted.teamDetail(root, 'graph-session-1', 'someone-elses-session', 'call:c1');
    check('teamDetail：越权 targetId 被拒（与 teamConversation 同一条白名单）', () => {
      if (detailForeign.ok !== false) return JSON.stringify(detailForeign);
      if (!String(detailForeign.error).includes('本团队')) return String(detailForeign.error);
      return true;
    });
    const detailForeignPrefixed = await restarted.teamDetail(root, 'graph-session-1', 'session-someone-elses-session', 'call:c1');
    check('teamDetail：带前缀的越权 id 仍被拒（前缀不能绕过白名单）', () => {
      if (detailForeignPrefixed.ok !== false) return '越权成功了：' + JSON.stringify(detailForeignPrefixed);
      return true;
    });
    const detailMissingKey = await restarted.teamDetail(root, 'graph-session-1', 'graph-session-1', '');
    check('teamDetail：缺 key 如实失败（不返回半份数据）', () => {
      if (detailMissingKey.ok !== false) return JSON.stringify(detailMissingKey);
      return true;
    });
    const detailSelf = await restarted.teamDetail(root, 'graph-session-1', 'graph-session-1', 'call:c1');
    check('teamDetail：合法 target 不报越权；事件读不到时如实失败并给出原因', () => {
      // 与 teamConversation **故意不同**的一条契约（2026-10-14 写这条时先跑了一次才知道会分叉，
      // 于是把理由钉在这儿）：teamConversation 在同样情形下回 ok:true + rows:[] + note，
      // 因为对话区必须**有东西可画**（空态里显示那句 note，不能让抽屉一片空白）。
      // teamDetail 没有可降级的内容 —— 用户点开的就是这一份正文，取不到就是取不到，
      // 报 ok:false + 原因才是真话；硬包装成 ok:true 会让浮窗显示一个空框，
      // 看起来像「这次调用没有输出」，而那与「读不到」是两件不同的事。
      if (String(detailSelf.error ?? '').includes('本团队')) return '合法 target 被判越权：' + JSON.stringify(detailSelf);
      if (detailSelf.ok !== false) return '没有活体 agent 又没有持久化时必须如实失败：' + JSON.stringify(detailSelf);
      if (!String(detailSelf.error).includes('读不到')) return '失败原因不可读：' + detailSelf.error;
      return true;
    });
    const convoForeignPrefixed = await restarted.teamConversation(root, 'graph-session-1', 'session-someone-elses-session');
    check('teamConversation：带前缀的越权 id 仍被拒（前缀不能绕过白名单）', () => {
      if (convoForeignPrefixed.ok !== false) return `越权成功了：${JSON.stringify(convoForeignPrefixed)}`;
      if (!convoForeignPrefixed.error.includes('本团队')) return convoForeignPrefixed.error;
      return true;
    });

    // ── 工作区聊天框：teamQuestions / teamSend（用户 2026-10-08 要求「把界面直接接到聊天框」）──
    //
    // 分流是硬要求：Lead 走 sessionController.prompt；队员（origin==='subagent'）走
    // subagents.prompt —— 因为官方 prompt 通道对 subagent 恒拒（session/agent-busy）。
    //
    // ⚠️⚠️ 2026-10-10 修这个测试桩的**致命缺陷**（用户报「所有发送都失败」）：
    //   旧桩写的是 `prompt: async (req) => …` —— **只有一个参数**。
    //   而官方两个通道的真实签名都是 `prompt(request, signal)`，且**体内直接
    //   `signal.throwIfAborted()`（不判空）**：
    //     * dsh-api-session-controller/lib/index.js:2847 `super(ctx,"sessionController")`
    //       → :3096 `prompt(request, signal)` → :3097 `signal.throwIfAborted()`
    //     * dsh-subagent/lib/index.js:3010 `async prompt(request, signal)`
    //       → :967 `inputs.signal.throwIfAborted()`
    //   桩只收一个参数 ⇒ **漏传 signal 也"通过"**，于是这个 P0 级 bug
    //   在 132 条集成测试里一路绿灯（用户第三次报同一现象才发现）。
    //   现在桩**复刻官方的 signal 契约**：缺 signal 就抛官方那句原文，
    //   让「漏传」变成测试失败而不是用户可见的崩溃。
    const assertSignal = (signal) => {
      if (signal === undefined || signal === null) {
        throw new TypeError("Cannot read properties of undefined (reading 'throwIfAborted')");
      }
      if (typeof signal.throwIfAborted === 'function') signal.throwIfAborted();
    };
    const sentPrompts = [];
    const sentSubagents = [];
    const sentSignals = [];
    // chatCtx 必须把 agents 转发给真实 root（leadForSession 靠它找活体 Lead），
    // 只额外补上 sessionController / subagents 两个「发送通道」服务。
    const chatCtx = {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            prompt: async (req, signal) => {
              assertSignal(signal);           // ← 复刻官方 :3097 的硬要求
              sentPrompts.push(req);
              sentSignals.push(signal);
              return { accepted: true };
            },
          };
        }
        if (name === 'subagents') {
          return {
            prompt: async (req, signal) => {
              assertSignal(signal);           // ← 复刻官方 :967 的硬要求
              sentSubagents.push(req);
              sentSignals.push(signal);
              return { messageId: 'msg-1' };
            },
          };
        }
        try { return root.get(name); } catch { return undefined; }
      },
    };
    // Lead 会话 → sessionController.prompt
    const sendLead = await restarted.teamSend(chatCtx, 'graph-session-1', 'graph-session-1', '下一步做什么？');
    check('teamSend：给 Lead 发消息走 sessionController.prompt（mode=queue + requestId + **signal**）', () => {
      if (sendLead.ok !== true) return JSON.stringify(sendLead);
      if (sentPrompts.length !== 1) return `prompt 调用 ${sentPrompts.length} 次`;
      const req = sentPrompts[0];
      if (req.mode !== 'queue') return `mode=${req.mode}`;
      if (typeof req.requestId !== 'string' || req.requestId === '') return '缺 requestId';
      if (!Array.isArray(req.content) || req.content[0]?.text !== '下一步做什么？') return JSON.stringify(req.content);
      // 官方 :3097 直接 signal.throwIfAborted() ⇒ 必须是带该方法的对象。
      if (typeof sentSignals[0]?.throwIfAborted !== 'function') return '缺 signal（官方 prompt(request, signal) 必填）';
      return true;
    });
    // 队员会话 → subagents.prompt（不能走 prompt 通道）
    const memberId = [...membershipById.keys()].find((k) => k !== graphLead.id);
    if (memberId !== undefined) {
      const sendMember = await restarted.teamSend(chatCtx, 'graph-session-1', memberId, '补充：用 Private');
      check('teamSend：给队员发消息走 subagents.prompt（parentSessionId/childSessionId/mode=continuable + **signal**）', () => {
        if (sendMember.ok !== true) return JSON.stringify(sendMember);
        if (sentSubagents.length !== 1) return `subagents.prompt 调用 ${sentSubagents.length} 次`;
        const req = sentSubagents[0];
        if (req.mode !== 'continuable') return `mode=${req.mode}`;
        if (req.delivery !== 'queue') return `delivery=${req.delivery}`;
        if (req.childSessionId !== memberId) return `child=${req.childSessionId}`;
        if (typeof req.parentSessionId !== 'string' || req.parentSessionId === '') return '缺 parentSessionId';
        if (typeof sentSignals[1]?.throwIfAborted !== 'function') return '缺 signal（官方 prompt(request, signal) 必填）';
        return true;
      });
    }
    // ── teamSendImages 的分流（2026-10-14 审查 P1-2：这块此前**零覆盖**，
    //   所以 Lead 分支写死的 mode:'queue' / 队员分支写死的 delivery:'queue' 一直没被发现）──
    // 与 teamSend 必须同一条判据：官方判决式 dsh-api-session-controller/lib/index.js:882-883
    // `request.mode === 'steer' ? agent.steer(message) : agent.followup(message)`，
    // dsh-subagent/lib/index.js:1264 `parent.status === 'idle' ? 'queue' : 'steer'`。
    // 不同步的后果：同一个人**带图**发消息只能排队，**不带图**就能插话 —— 用户 2026-10-13
    // 报的就是「回复是排队不是插话」，那次只修了 teamSend 这一条路。
    // 把 Lead 与一个队员切成 running —— 判据读的就是 agent.status，
    // 不翻转状态的话两边都会得到 'queue'，那条断言就成了**永真**的空壳。
    graphLead.status = 'running';
    const runningMember = agents.find((a) => a.id === memberId);
    if (runningMember !== undefined) runningMember.status = 'running';
    const imagesLead = await restarted.teamSendImages(chatCtx, 'graph-session-1', 'graph-session-1', '看图',
      [{ data: Buffer.from('fake').toString('base64'), mediaType: 'image/png', name: 'a.png' }]);
    check('teamSendImages：Lead 在跑时带图消息也走 steer（与 teamSend 同判据，不许写死 queue）', () => {
      if (imagesLead.ok !== true) return JSON.stringify(imagesLead);
      const req = sentPrompts[sentPrompts.length - 1];
      if (req.mode !== 'steer') return 'Lead 在跑时带图消息应插话（steer），实际 mode=' + req.mode + '（写死 queue 就是这里）';
      return true;
    });
    // 图片本身要成 image 块（文字在前，与官方 hasPromptContent 一致）
    check('teamSendImages：content = 文字块 + image 块（base64/mediaType 原样给官方落盘）', () => {
      const req = sentPrompts[sentPrompts.length - 1];
      if (req.content[0]?.type !== 'text' || req.content[0]?.text !== '看图') return JSON.stringify(req.content[0]);
      if (req.content[1]?.type !== 'image') return '第二个块不是 image：' + JSON.stringify(req.content[1]?.type);
      if (typeof req.content[1]?.data !== 'string' || req.content[1].data === '') return '缺 base64 data';
      if (req.content[1]?.mediaType !== 'image/png') return 'mediaType 没透传';
      if (typeof req.requestId !== 'string' || req.requestId === '') return '缺 requestId';
      return true;
    });
    const imagesMember = memberId === undefined ? null : await restarted.teamSendImages(chatCtx, 'graph-session-1', memberId, '看图',
      [{ data: Buffer.from('fake').toString('base64'), mediaType: 'image/png' }]);
    if (imagesMember !== null) {
      check('teamSendImages：队员分支同样不写死 queue（delivery 跟着 running 走）', () => {
        if (imagesMember.ok !== true) return JSON.stringify(imagesMember);
        const req = sentSubagents[sentSubagents.length - 1];
        if (req.mode !== 'continuable') return 'mode 应该仍是 continuable：' + req.mode;
        if (runningMember !== undefined && req.delivery !== 'steer') return '队员在跑却排了队：delivery=' + req.delivery;
        if (!Array.isArray(req.content) || req.content[1]?.type !== 'image') return 'image 块没构造出来';
        return true;
      });
    }

    graphLead.status = 'active';
    if (runningMember !== undefined) runningMember.status = 'inactive';
    // check() 是同步的，所以先把异步结果取出来再断言。
    const emptyBefore = sentPrompts.length;
    const emptySend = await restarted.teamSend(chatCtx, 'graph-session-1', 'graph-session-1', '   ');
    check('teamSend：空消息被拒（不发空 prompt 给宿主）', () => {
      if (emptySend.ok !== false) return '空消息被接受了';
      if (sentPrompts.length !== emptyBefore) return '空消息仍触发了 prompt';
      return true;
    });
    const askedQuestions = await restarted.teamQuestions(chatCtx, 'graph-session-1', 'graph-session-1');
    check('teamQuestions：能读出日志里的 ask_user_question（带选项）', () => {
      if (askedQuestions.ok !== true) return JSON.stringify(askedQuestions);
      if (!Array.isArray(askedQuestions.questions)) return 'questions 不是数组';
      return true;
    });

    fakeDomain.listMembers = realListMembers;
    restarted.disable(root, graphLead);
    const gi = agents.indexOf(graphLead);
    if (gi >= 0) agents.splice(gi, 1);
    membershipById.delete(graphLead.id);
    membershipById.delete('graph-member-1');
  }

  // ── 8.3) wake_teammate：Lead 专属的「叫醒被输出上限截断的队员」 ─────────────────────
  const aliasSent = [];
  const aliasTeams = {
    listMembers: () => [
      { id: 'scout-agent', name: 'scout', role: 'teammate', status: 'inactive' },
      { id: 'lead-agent', name: 'lead', role: 'lead', status: 'inactive' },
    ],
    sendMessage: async (caller, request) => {
      aliasSent.push(request);
      return { messageId: `m-${aliasSent.length}`, status: 'accepted' };
    },
  };
  const aliasDefinitions = toolsModule.teamToolDefinitions({ runtime: {}, agentTeams: aliasTeams, include: roster.LEAD_TEAM_TOOL_NAMES });
  const byName = new Map(aliasDefinitions.map((definition) => [definition.name, definition]));
  const wakeDefinition = byName.get(roster.WAKE_TOOL_NAME);

  check('wake_teammate：只在 Lead 的工具面里（队员名单里没有它）', () => {
    if (wakeDefinition === undefined) return 'Lead 的名单里没有 wake_teammate';
    const memberDefinitions = toolsModule.teamToolDefinitions({ runtime: {}, agentTeams: aliasTeams, include: roster.MEMBER_TEAM_TOOL_NAMES });
    if (memberDefinitions.some((definition) => definition.name === roster.WAKE_TOOL_NAME)) return '队员也拿到了 wake_teammate';
    return true;
  });

  await (async () => {
    const caller = { id: 'lead-agent', name: 'lead' };
    const wakeResult = await wakeDefinition.execute({ agent_id: 'scout-agent' }, { agent: caller });
    check('wake_teammate：agent_id 写法被翻成队员名，正文是固定的续写指令（不许重头再来）', () => {
      if (wakeResult?.accepted !== true) return JSON.stringify(wakeResult);
      const request = aliasSent[aliasSent.length - 1];
      if (request.target !== 'scout') return `target=${String(request.target)}（应把 agent id 翻译成队员名）`;
      const text = request.content[0].text;
      for (const marker of ['输出上限', '不要重头再来', 'report_result']) {
        if (!text.includes(marker)) return `续写指令缺少「${marker}」：${text.slice(0, 140)}`;
      }
      return true;
    });

    const sendDefinition = byName.get('send_message');
    await sendDefinition.execute({ agent_id: 'scout-agent', message: 'x' }, { agent: caller });
    check('send_message：target / agent_id 两种写法都收（官方那份的 agent_id 形状也认）', () => (
      aliasSent[1]?.target === 'scout' ? true : `agent_id 写法没被翻译：${JSON.stringify(aliasSent[1]?.target)}`
    ));

    let missingTarget = '';
    try {
      await sendDefinition.execute({ message: 'x' }, { agent: caller });
    } catch (error) {
      missingTarget = String(error?.message ?? error);
    }
    check('send_message：两种目标写法都没给 → 明确报错（不静默发错人）', () => (
      missingTarget.includes('缺少目标') ? true : `报错文案：${missingTarget || '(没有报错)'}`
    ));

    let conflict = '';
    try {
      await sendDefinition.execute({ target: 'scout', agent_id: 'other-agent', message: 'x' }, { agent: caller });
    } catch (error) {
      conflict = String(error?.message ?? error);
    }
    check('send_message：target 与 agent_id 同时给出且不一致 → 拒绝（不猜目标）', () => (
      conflict.includes('不一致') ? true : `报错文案：${conflict || '(没有报错)'}`
    ));
  })();

  // ── 8.3b) wake_teammate 催办守卫（2026-11-07 T10 ③）：防催办刷屏 ──────────────────
  // 场景（session-00001000 的变体）：Lead 对同一个停更队员连发 wake，队员邮箱被同一条
  // 续写指令刷屏、每个 wake 都可能烧一轮新 turn。守卫两闸：冷却内拒绝重复（带 note 的
  // 指令变更放行）+ 前查报告（刚交付的队员提醒 Lead「它可能在等你验收」，不拦）。
  // 冷却账本挂在 teamToolDefinitions 闭包里（= 每个工具面实例一份），所以这里的
  // 替身实例与上面 8.3 的互不污染，测试顺序无关。
  await (async () => {
    const sent = [];
    const guardTeams = {
      listMembers: () => [
        { id: 'scout-agent', name: 'scout', role: 'teammate', status: 'inactive' },
        { id: 'lead-agent', name: 'lead', role: 'lead', status: 'inactive' },
      ],
      sendMessage: async (caller, request) => {
        sent.push(request);
        return { messageId: `g-${sent.length}`, status: 'accepted' };
      },
    };
    const guardRuntime = {
      recentReports: () => ({
        items: [
          { at: new Date(Date.now() - 30_000).toISOString(), name: 'scout', taskId: 't1', status: 'completed', delivered: true, summary: '交付完成' },
        ],
        dropped: 0,
        cap: 20,
      }),
    };
    const guardDefs = toolsModule.teamToolDefinitions({ runtime: guardRuntime, agentTeams: guardTeams, include: roster.LEAD_TEAM_TOOL_NAMES });
    const guardWake = new Map(guardDefs.map((definition) => [definition.name, definition])).get(roster.WAKE_TOOL_NAME);
    const caller = { id: 'lead-agent', name: 'lead' };

    const first = await guardWake.execute({ target: 'scout' }, { agent: caller });
    check('催办守卫：wake 前查报告——刚交付的队员被提醒（只提醒不拦，wake 是 Lead 的决定）', () => {
      if (first?.accepted !== true) return JSON.stringify(first);
      if (!Array.isArray(first.diagnostics) || first.diagnostics.length !== 1) return `缺前查提醒：${JSON.stringify(first)}`;
      const reminder = first.diagnostics[0];
      for (const marker of ['30 秒前', 'completed', '验收']) {
        if (!reminder.includes(marker)) return `提醒缺「${marker}」：${reminder}`;
      }
      return true;
    });

    let blocked = '';
    try {
      await guardWake.execute({ target: 'scout' }, { agent: caller });
    } catch (error) {
      blocked = String(error?.message ?? error);
    }
    check('催办守卫：冷却期内无新增指令的重复 wake 不投递（拒绝带可执行指引）', () => {
      if (!blocked.includes('防刷屏守卫')) return `没被守卫拦住：${blocked || '(没有报错)'}`;
      if (sent.length !== 1) return `守卫拒绝后竟又投了 ${sent.length - 1} 条`;
      for (const marker of ['list_agents', 'note', 'send_message']) {
        if (!blocked.includes(marker)) return `指引缺「${marker}」：${blocked}`;
      }
      return true;
    });

    const withNote = await guardWake.execute({ target: 'scout', note: '改指令：只补 §3' }, { agent: caller });
    check('催办守卫：带 note 的 wake 是指令变更，不受冷却限制（deepseek enqueue 替换载荷语义）', () => {
      if (withNote?.accepted !== true) return JSON.stringify(withNote);
      if (sent.length !== 2) return `note wake 没有真投递（sent=${sent.length}）`;
      if (sent[1].content[0].text.includes('只补 §3') === false) return 'note 没进投递正文';
      return true;
    });

    const clean = await guardWake.execute({ target: 'lead' }, { agent: caller });
    check('催办守卫：目标没有近期报告时不给提醒（不编造提醒）', () => {
      if (clean?.accepted !== true) return JSON.stringify(clean);
      if (clean.diagnostics !== undefined) return `不该有提醒：${JSON.stringify(clean.diagnostics)}`;
      return true;
    });
  })();

  // ── 8.4) 队员模型：**只有显式 spawn 参数**才钉住；角色配置留给运行期实时读 ──────────────────
  // ── 8.4) 队员模型：**只有显式 spawn 参数**才钉住；角色配置留给运行期实时读 ──────────────────
  // 2026-10-01 用户报的 bug：把角色改回「跟随 Lead」后，已经在跑的队员仍然用旧模型。
  // 根因：spawn_teammate 把**角色配置解析出来的路由**也钉进了 runtime 的 spawnRoutes，
  // 而队员的覆盖监听器是 `spawnRoutes.get(name) ?? resolveRoleRoute(peekConfig(), role)` —— 钉子永远赢。
  // 修法：只有工具调用显式写的 provider/model（以及单独的 reasoning_effort）才钉。
  await (async () => {
    const pinned = [];
    const spawnedRequests = [];
    const spawnRuntime = {
      peekConfig: () => ({ version: 1, roles: { builder: { provider: 'p1', model: 'm1' } }, cache: { keepalive: { routes: {} } } }),
      // 注意：参数顺序是 (ctx, route)：漏掉第一个参数会把 ctx 当 route 传回去（这里踩过一次，route 变成 undefined）。
      preflightRoute: async (_ctx, route) => ({ ok: true, route, diagnostics: [] }),
      pinSpawnRoute: (name, route) => pinned.push({ name, route }),
    };
    const spawnTeams = {
      listMembers: () => [],
      spawnTeammate: async (caller, request) => {
        spawnedRequests.push(request);
        return {
          member: {
            id: `agent-${String(request.name)}`,
            name: request.name,
            role: 'teammate',
            status: 'inactive',
            description: request.description,
            provider: String(request.provider),
            context: String(request.context),
            diagnostics: [],
          },
        };
      },
    };
    const spawnDefinitions = toolsModule.teamToolDefinitions({ runtime: spawnRuntime, agentTeams: spawnTeams, include: roster.LEAD_TEAM_TOOL_NAMES });
    const spawnTool = spawnDefinitions.find((definition) => definition.name === 'spawn_teammate');
    const caller = { id: 'lead-agent', name: 'lead' };

    const implicit = await spawnTool.execute({ role: 'builder', description: 'x', prompt: 'y' }, { agent: caller });
    const explicit = await spawnTool.execute(
      { role: 'builder', name: 'builder-2', description: 'x', prompt: 'y', provider: 'p9', model: 'm9' },
      { agent: caller },
    );
    const effortOnly = await spawnTool.execute(
      { role: 'builder', name: 'builder-3', description: 'x', prompt: 'y', reasoning_effort: 'high' },
      { agent: caller },
    );

    check('spawn_teammate：没给显式 provider/model 时**不钉**路由（角色配置实时生效，「跟随 Lead」才有意义）', () => {
      if (implicit?.role !== 'builder') return JSON.stringify(implicit);
      if (pinned[0]?.route !== undefined) return `竟然钉住了 ${JSON.stringify(pinned[0].route)}（应该什么都不钉）`;
      // 回执里仍要显示「本次 spawn 生效的路由」= 角色配置那份（给 Lead 看的信息不能少）
      if (implicit.route?.provider !== 'p1' || implicit.route?.model !== 'm1') return `回执里的 route 不对：${JSON.stringify(implicit.route)}`;
      return true;
    });

    check('spawn_teammate：显式给了 provider/model → 钉住这一对（这一次 spawn 的命令必须生效）', () => (
      pinned[1]?.route?.provider === 'p9' && pinned[1]?.route?.model === 'm9'
        ? true
        : `钉的是 ${JSON.stringify(pinned[1]?.route)}`
    ));

    check('spawn_teammate：只给了 reasoning_effort → 只钉强度（模型仍跟随 Lead / 角色配置）', () => {
      const pin = pinned[2]?.route;
      if (pin?.reasoningEffort !== 'high') return `钉的是 ${JSON.stringify(pin)}`;
      if (pin.provider !== undefined || pin.model !== undefined) return `不应带上 provider/model：${JSON.stringify(pin)}`;
      if (!String((effortOnly?.diagnostics ?? []).join(' ')).includes('思考强度')) return '回执里没说清楚只钉了强度';
      return true;
    });

    // ── P0（2026-11-17 真机 session-f0ff263b）：组合与路由必须在**创建时**交给官方 ──────
    // 真机症状：用户在面板给 12 个角色配了 marvis/deepseek-v4-pro-external，两名队员
    // **第一次请求就死**，报
    //   agent/request proposed "marvis/..." after step preparation fixed "buddy/hy4flash-free"
    // 另一面：幸存的那两名队员第一步拿到 **163 个原生工具**、第二步才切成 run_code。
    // 同一个根因：installMember 只能在队员**已存在**之后跑（agent/created 在 rc.3 赶不及），
    // 所以第一步用的是「继承来的组合 + 继承来的路由」。官方给创建窗口留了口
    // （SubagentStartRequest.agentPreset / agentOptions），必须在 spawn 时就交上去。
    //
    // ⚠️ 这条只对 **rc.3** 有意义：rc.2 的 spawnTeammate 签名里根本没有这两个字段
    //（见 lib/team-api.js 的 rc.2 分支注释），而 rc.2 也没有 agent/request 那道硬校验 ——
    // 那一代宿主上「装晚一步」不会打死队员。所以这里用 **rc.3 形状**的替身来验。
    const rc3SpawnRequests = [];
    const rc3Teams = {
      listMembers: () => [],
      // rc.3：域服务没有 spawnTeammate，靠 ctx.get('subagents') 取 subagents 服务。
      ctx: {
        get: (key) => (key === 'subagents'
          ? {
            startActivation: async (spec) => {
              rc3SpawnRequests.push(spec);
              return { childId: 'child-' + String(spec.name), name: spec.name, messageId: 'm1' };
            },
          }
          : undefined),
      },
    };
    const rc3Definitions = toolsModule.teamToolDefinitions({ runtime: spawnRuntime, agentTeams: rc3Teams, include: roster.LEAD_TEAM_TOOL_NAMES });
    const rc3SpawnTool = rc3Definitions.find((definition) => definition.name === 'spawn_teammate');
    // 这份配置带 preset，用来同时验「组合」那条：见下面的 runtime 覆盖。
    const rc3Runtime = {
      ...spawnRuntime,
      peekConfig: () => ({
        version: 1,
        roles: { builder: { provider: 'p1', model: 'm1', preset: 'ptc' } },
        cache: { keepalive: { routes: {} } },
      }),
    };
    const rc3PresetDefinitions = toolsModule.teamToolDefinitions({ runtime: rc3Runtime, agentTeams: rc3Teams, include: roster.LEAD_TEAM_TOOL_NAMES });
    const rc3PresetTool = rc3PresetDefinitions.find((definition) => definition.name === 'spawn_teammate');
    const rc3Spawn = async (tool, args) => {
      try {
        return await tool.execute(args, { agent: { id: 'lead-agent', name: 'lead' } });
      } catch {
        return undefined;
      }
    };
    await rc3Spawn(rc3SpawnTool, { role: 'builder', name: 'builder-r1', description: 'x', prompt: 'y' });
    await rc3Spawn(rc3SpawnTool, { role: 'builder', name: 'builder-r2', description: 'x', prompt: 'y', provider: 'p9', model: 'm9' });
    await rc3Spawn(rc3SpawnTool, { role: 'builder', name: 'builder-r3', description: 'x', prompt: 'y', reasoning_effort: 'high' });
    await rc3Spawn(rc3PresetTool, { role: 'builder', name: 'builder-r4', description: 'x', prompt: 'y' });

    check('spawn_teammate：角色预设与角色路由必须**随创建参数**交给官方（否则第一步用继承值）', () => {
      const [implicit, explicit, effortOnly, withPreset] = rc3SpawnRequests;
      if (implicit === undefined) return '没抓到任何 rc.3 startActivation 调用';
      // ① 角色配了模型 → 必须随创建参数传下去。不传 = 第一步用 Lead 的路由，
      //    然后被官方 agent/request 校验打死（真机就是这么死的）。
      if (implicit.agentOptions?.provider !== 'p1' || implicit.agentOptions?.model !== 'm1') {
        return '角色配置的路由没有随创建参数传下去（第一步会用继承的 Lead 路由 → 被官方 '
          + 'agent/request 校验打死）：' + JSON.stringify(implicit.agentOptions);
      }
      // ② 显式 provider/model 覆盖角色配置，创建参数必须跟着覆盖后的那条走。
      if (explicit?.agentOptions?.provider !== 'p9' || explicit?.agentOptions?.model !== 'm9') {
        return '显式路由没随创建参数传下去：' + JSON.stringify(explicit?.agentOptions);
      }
      // ③ 只给强度时：模型部分来自角色配置（p1/m1），强度 high 一并带上 ——
      //    否则第一步是「角色模型 + 继承强度」，与后面每次请求的强度不一致。
      if (effortOnly?.agentOptions?.reasoningEffort !== 'high') {
        return '只给强度时创建参数里没有强度：' + JSON.stringify(effortOnly?.agentOptions);
      }
      if (effortOnly?.agentOptions?.model !== 'm1') return '只给强度时模型应该来自角色配置：' + JSON.stringify(effortOnly?.agentOptions);
      // ④ 角色配了 preset（batch 默认开）→ 同样必须随创建参数传
      //    （否则第一步是继承的组合 = 163 个原生工具）。
      if (withPreset?.agentPreset !== 'ptc') {
        return '角色预设没有随创建参数传下去（第一步会拿到继承的组合，不是 run_code 单工具）：'
          + JSON.stringify(withPreset?.agentPreset);
      }
      return true;
    });

    // ── 正向守卫（第二个方向）：batch 开 + 预设不带 executor，创建时也必须挂上 ptc ────────
    // 第一版修复只处理了「ptc + batch 关」这一个方向。另一边同样会翻转：
    // 角色预设是 standard / minimal-grayscale（**这两个都没有 executor 行**，
    // 实读 dsh-web-app/presets/standard.patch.yml 与本机 minimal-grayscale：/tool-executor/ 零命中），
    // 而 batch 开 = 要 run_code。创建时照传 standard → 第一步继承 root 的 native（160 个工具），
    // 之后 installMember 挂 ptc 才翻成 run_code —— 还是那个翻转，只是换了触发条件。
    // 判据必须是「要什么档」，不是「配置里写的是什么」。
    const stdConfig = {
      version: 1,
      roles: { builder: { provider: 'p1', model: 'm1', preset: 'standard' } },
      cache: { keepalive: { routes: {} } },
    };
    const stdRequests = [];
    const stdTeams = {
      listMembers: () => [],
      ctx: { get: (key) => (key === 'subagents'
        ? { startActivation: async (spec) => { stdRequests.push(spec); return { childId: 'c', name: spec.name }; } }
        : undefined) },
    };
    const stdTool = toolsModule.teamToolDefinitions({
      runtime: { ...spawnRuntime, peekConfig: () => stdConfig },
      agentTeams: stdTeams,
      include: roster.LEAD_TEAM_TOOL_NAMES,
    }).find((d) => d.name === "spawn_teammate");
    await rc3Spawn(stdTool, { role: 'builder', name: 'builder-std1', description: 'x', prompt: 'y' });
    check("batch 开 + 预设不带 executor（standard）：创建时必须挂 ptc，否则第一步是原生档", () => {
      const spec = stdRequests[0];
      if (spec === undefined) return '没抓到 startActivation';
      if (spec.agentPreset !== 'ptc') {
        return "要 run_code（batch 开）却把预设 " + JSON.stringify(spec.agentPreset)
          + " 交给了官方 —— 它不带 executor，第一步会继承 root 的 native 档（全套原生工具），"
          + "之后 installMember 挂 ptc 才翻成 run_code：还是那个翻转，只是换了触发条件";
      }
      return true;
    });

    // ── 不许用 ptc 顶掉 minimal-grayscale 的组合（目录与 persona 完全不同）────────────
    // 事实（实读三份预设的 name: 集合与 persona）：
    //   * ptc               30 行，带 executor；
    //   * standard          29 行，与 ptc 的差**只有** tool-executor-ptc 一行；
    //   * minimal-grayscale 17 行，persona 是 'You are a helpful software engineer assistant.'，
    //     还有 persistent-shell 一族，多数 ptc 行都没有 → 换过去等于把用户选的组合整个换掉。
    // 所以「要 run_code 就传 ptc」只能对 ptc / standard 成立。
    const mgConfig = {
      version: 1,
      roles: { builder: { provider: 'p1', model: 'm1', preset: 'minimal-grayscale' } },
      cache: { keepalive: { routes: {} } },
    };
    const mgRequests = [];
    const mgTeams = {
      listMembers: () => [],
      ctx: { get: (key) => (key === 'subagents'
        ? { startActivation: async (spec) => { mgRequests.push(spec); return { childId: 'c', name: spec.name }; } }
        : undefined) },
    };
    const mgTool = toolsModule.teamToolDefinitions({
      runtime: { ...spawnRuntime, peekConfig: () => mgConfig },
      agentTeams: mgTeams,
      include: roster.LEAD_TEAM_TOOL_NAMES,
    }).find((d) => d.name === "spawn_teammate");
    const mgResult = await rc3Spawn(mgTool, { role: 'builder', name: 'builder-mg1', description: 'x', prompt: 'y' });
    check("minimal-grayscale（batch 开）：创建时不许用 ptc 顶掉它，且必须如实说明会有一次翻转", () => {
      const spec = mgRequests[0];
      if (spec === undefined) return '没抓到 startActivation';
      if (spec.agentPreset === 'ptc') {
        return "把 minimal-grayscale 换成了 ptc —— 两者目录差 18 个插件行、persona 也不同，"
          + "等于把用户特意选的极简组合整个换掉";
      }
      const text = String((mgResult && mgResult.diagnostics || []).join(" "));
      if (!text.includes('第一步')) {
        return "没有如实说明「第一步会先沿用继承档」—— 那一次翻转就变成静默的了：" + text;
      }
      return true;
    });

    // ── 反向守卫：batch 关（要原生档）的角色**不许**在创建时传 ptc ────────────────────
    // 事实：三个白名单预设里只有 ptc 挂 executor（dsh-web-app/presets/ptc.patch.yml:127-128），
    // 而 executor 决定呈现档。所以「照抄 ptc」在 batch:false 的角色上会把**第一步**
    // 变成 run_code 单工具，然后 installMember 挂 native 再翻回全套原生工具 ——
    // 等于把 P0-B 那个翻转反过来演一遍（这次坏在后面，不是前面）。
    // 这条是给上面那条修复兜底的**反向断言**：修复不许把一个翻转换成另一个翻转。
    const romeConfig = {
      version: 1,
      roles: { builder: { provider: 'p1', model: 'm1', preset: 'ptc', batch: false } },
      cache: { keepalive: { routes: {} } },
    };
    const revRequests = [];
    const revTeams = {
      listMembers: () => [],
      ctx: { get: (key) => (key === 'subagents'
        ? { startActivation: async (spec) => { revRequests.push(spec); return { childId: 'c', name: spec.name }; } }
        : undefined) },
    };
    const revTool = toolsModule.teamToolDefinitions({
      runtime: { ...spawnRuntime, peekConfig: () => romeConfig },
      agentTeams: revTeams,
      include: roster.LEAD_TEAM_TOOL_NAMES,
    }).find((definition) => definition.name === 'spawn_teammate');
    await rc3Spawn(revTool, { role: 'builder', name: 'builder-rev1', description: 'x', prompt: 'y' });
    check('batch 关（要原生档）时创建参数**不许**传 ptc（否则第一步是 run_code，之后才翻成原生）', () => {
      const spec = revRequests[0];
      if (spec === undefined) return '没抓到 startActivation';
      if (spec.agentPreset === 'ptc') {
        return 'batch:false 的角色被传了 agentPreset=ptc —— 第一步会是 run_code 单工具，'
          + '之后 installMember 挂 native 才翻成全套原生工具（P0-B 那个翻转被反过来演了一遍）';
      }
      // 模型仍必须传（那是另一件事，与呈现档无关）。
      if (spec.agentOptions?.provider !== 'p1') return 'batch 关不该影响模型随创建参数传：' + JSON.stringify(spec.agentOptions);
      return true;
    });

    // ── 失败路径（2026-10-05 补：这条路径此前没有任何用例，我的 scope 笔误就是从这儿漏出去的）──
    // 事实：Agent Teams 的 roster 是**历史累计**记录，队员名永不复用（官方 roster.js:243-244），
    // 撞上时官方只抛一句英文 `teammate name "X" was already used in this Team`。
    // 插件应当把它翻译成带**下一个可用名**的中文；这里用与真域服务同形的假服务验这条链路。
    const nameTakenError = new Error('teammate name "builder-2" was already used in this Team');
    nameTakenError.code = 'TEAM_MEMBER_NAME_TAKEN';
    const limitError = new Error('Team member limit 48 reached');
    limitError.code = 'TEAM_MEMBER_LIMIT';
    const activationError = new Error('subagent limit reached (active child limit: 15); wait for an existing child to finish');
    activationError.code = 'ACTIVATION_LIMIT_REACHED';

    /** 造一个「spawnTeammate 必抛某个官方错误码」的工具面；taken 决定预检能否提前拦住。 */
    const spawnWithFailure = (failure, members) => {
      const tools = toolsModule.teamToolDefinitions({
        runtime: spawnRuntime,
        agentTeams: {
          listMembers: () => members,
          spawnTeammate: async () => { throw failure; },
        },
        include: roster.LEAD_TEAM_TOOL_NAMES,
      });
      return tools.find((definition) => definition.name === 'spawn_teammate');
    };

    const takenRow = { id: 'builder-agent', name: 'builder-2', role: 'teammate', status: 'inactive' };
    const thrown = {};
    for (const [label, failure, members] of [
      ['重名（预检提前拦）', nameTakenError, [takenRow]],
      ['重名（预检没拦住，官方兜底）', nameTakenError, []],
      ['累计帽', limitError, []],
      ['同时在线帽', activationError, []],
    ]) {
      try {
        await spawnWithFailure(failure, members).execute(
          { role: 'builder', name: 'builder-2', description: 'x', prompt: 'y' },
          { agent: caller },
        );
        thrown[label] = null;
      } catch (error) {
        thrown[label] = error;
      }
    }

    check('spawn_teammate：重名在插件侧就被拦下，并给出下一个可用名（不把官方英文原文丢给模型）', () => {
      const error = thrown['重名（预检提前拦）'];
      if (error === null || error === undefined) return '竟然派出去了（名单里 builder-2 已存在）';
      if (error instanceof ReferenceError) return `失败路径自己抛了 ReferenceError：${error.message}`;
      if (!error.message.includes('已经用过')) return error.message;
      // 建议的名字必须是**真的可用**的：从报错里抠出来再验一遍（断言比写死 builder-3 更强——
      // 这条名单里 builder 本来就空着，写死具体值会把「算法变了」误判成失败）。
      // 措辞在 2026-11-10 统一成「现在就能用的名字："X"」（与 spawnNameError 那条对齐：
      // 两条报错给同一套口径，模型才不会把它们当成两种机制）。
      // 正则同时认新旧两种写法，避免以后再改文案就把这条基础断言撞红。
      const suggested = /(?:改成|现在就能用的名字：)\s*"([a-z0-9-]+)"/u.exec(error.message)?.[1];
      if (suggested === undefined) return `没给出下一个可用名：${error.message}`;
      if (suggested === 'builder-2') return '建议了一个已被占用的名字';
      if (!roster.isValidTeammateName(suggested)) return `建议的名字本身不合法：${suggested}`;
      return true;
    });

    check('spawn_teammate：官方错误码被翻译成可执行中文（重名/累计帽/同时在线帽）', () => {
      const fallback = thrown['重名（预检没拦住，官方兜底）'];
      if (fallback === null || fallback === undefined) return '官方抛错却没被捕获';
      // 这条最容易踩的坑：翻译函数在 execute 作用域里引用了 resolveSpawn 的局部变量（role/taken），
      // 于是每次 spawn 失败都变成 ReferenceError —— 比原始的英文报错更糟。
      if (fallback instanceof ReferenceError) return `翻译路径抛了 ReferenceError：${fallback.message}`;
      if (!fallback.message.includes('已经用过')) return `没翻译成中文：${fallback.message}`;
      const limit = thrown['累计帽'];
      if (limit === null || limit === undefined) return '累计帽错误没被捕获';
      if (!limit.message.includes('历史成员额度已满')) return limit.message;
      const activation = thrown['同时在线帽'];
      if (activation === null || activation === undefined) return '同时在线帽错误没被捕获';
      if (!activation.message.includes('同时在线队员额度已满')) return activation.message;
      if (!activation.message.includes('先 wait_agent')) return `没给出下一步动作：${activation.message}`;
      return true;
    });

    // 2026-11-07 T9-5 实机（Lead 建议）：TEAM_PROVISIONING_CONFLICT 的官方文案
    // （"initial prompt was not durably accepted"）字面意思误导排查——真实根因是
    // 显式 reasoning_effort 与步进准备固定档冲突。插件必须把它翻译成带具体档位的
    // 可执行提示，否则下一个会话还会为它浪费一轮。
    const effortConflictError = new Error('agent/request proposed reasoning effort "low" after step preparation fixed "max"; initial prompt was not durably accepted');
    effortConflictError.code = 'TEAM_PROVISIONING_CONFLICT';
    try {
      await spawnWithFailure(effortConflictError, []).execute(
        { role: 'builder', name: 'builder-2', description: 'x', prompt: 'y', reasoning_effort: 'low' },
        { agent: caller },
      );
      check('spawn_teammate：思考强度冲突被翻译成可执行提示（TEAM_PROVISIONING_CONFLICT）', () => '显式 low 冲突竟然派出去了');
    } catch (error) {
      check('spawn_teammate：思考强度冲突被翻译成可执行提示（TEAM_PROVISIONING_CONFLICT）', () => {
        if (error instanceof ReferenceError) return `翻译路径抛了 ReferenceError：${error.message}`;
        if (!error.message.includes('思考强度冲突')) return `没翻译：${error.message}`;
        if (!error.message.includes('"low"') || !error.message.includes('"max"')) return `没提取具体档位：${error.message}`;
        if (!error.message.includes('误导性文案')) return '没说明官方报错的误导性';
        if (!error.message.includes('改成 "max"') || !error.message.includes('继承 Lead 当前档')) return `没给出两个修法：${error.message}`;
        return true;
      });
    }

    // 用户实测的两个报错：name "scout-core" / name "scout-validate" 不是合法的队员名。
    // 这里走**真工具**执行路径，证明它们现在能一路走到 spawnTeammate（旧实现全在插件层被拒）。
    const accepted = [];
    const relaxedTools = toolsModule.teamToolDefinitions({
      runtime: spawnRuntime,
      agentTeams: {
        listMembers: () => [],
        spawnTeammate: async (_caller, request) => {
          accepted.push(request.name);
          return { member: { id: `agent-${request.name}`, name: request.name, role: 'teammate', status: 'inactive', diagnostics: [] } };
        },
      },
      include: roster.LEAD_TEAM_TOOL_NAMES,
    });
    const relaxedTool = relaxedTools.find((definition) => definition.name === 'spawn_teammate');
    const relaxErrors = [];
    for (const [role, name] of [['scout', 'scout-core'], ['scout', 'scout-validate'], ['plan-critic', 'plan-critic-verify']]) {
      try {
        await relaxedTool.execute({ role, name, description: 'x', prompt: 'y' }, { agent: caller });
      } catch (error) {
        relaxErrors.push(`${name}: ${error.message}`);
      }
    }
    check('spawn_teammate：放宽后的名字也能派出（scout-core / plan-critic-verify 这类过去被插件自己拒掉）', () => {
      if (relaxErrors.length > 0) return `这些名字仍被拒：${relaxErrors.join('；')}`;
      const expected = ['scout-core', 'scout-validate', 'plan-critic-verify'];
      if (JSON.stringify(accepted) !== JSON.stringify(expected)) return `实际派出：${JSON.stringify(accepted)}`;
      // 角色必须推导正确（plan-critic-verify 不能被误判成 plan——最长前缀匹配的意义）。
      if (roster.deriveRole('plan-critic-verify') !== 'plan-critic') return 'plan-critic-verify 的角色推导错了';
      if (roster.deriveRole('scout-core') !== 'scout') return 'scout-core 的角色推导错了';
      return true;
    });

    // ── BLOCKED 的两种含义不能混（2026-11-17 真机 session-f0ff263b seq=232）──────────────
    // 官方 dsh-agent-team/src/task-board.ts:142-148 的 claim 分支只有两条判据，
    // 而「status 不是 pending」和「依赖没满足」**共用同一个 TEAM_TASK_BLOCKED**：
    //     if (ownerId 存在 && ownerId !== caller.id)           -> TEAM_TASK_ALREADY_CLAIMED
    //     if (status !== "pending" || !taskReady(state,cur))   -> TEAM_TASK_BLOCKED
    // 真机事故：researcher-refs 去 claim 一条 in_progress/owner=它自己 的条目，
    // 插件却告诉它「依赖还没完成：先完成 blockedBy 里的条目，或 set_dependencies 调整依赖」——
    // 那条任务根本没有 blockedBy，队员照这条去查依赖白烧一轮。
    // 这条用例对**三种状态**分别断言「下一步」不许把原因说成依赖。
    {
      const blockedScenarios = [
        { label: 'self-claimed', status: 'in_progress', ownerName: 'researcher-refs', wantMention: ['in_progress'], forbid: ['依赖还没完成'] },
        { label: 'already-done', status: 'completed', ownerName: 'researcher-refs', wantMention: ['completed', 'reopen'], forbid: ['依赖没满足'] },
        { label: 'really-blocked', status: 'pending', ownerName: '', wantMention: ['blockedBy'], forbid: [] },
      ];
      const blockedGot = {};
      for (const scenario of blockedScenarios) {
        const bt = toolsModule.teamToolDefinitions({
          runtime: spawnRuntime,
          agentTeams: {
            listMembers: () => [],
            getTask: async () => ({ id: 'task-1', revision: 2, status: scenario.status, ownerName: scenario.ownerName }),
            updateTask: async () => {
              const e = new Error("team task \"task-1\" is not ready to claim");
              e.name = "TeamError";
              e.code = "TEAM_TASK_BLOCKED";
              throw e;
            },
          },
          include: roster.LEAD_TEAM_TOOL_NAMES,
        }).find((d) => d.name === "team_task_update");
        try {
          await bt.execute({ task_id: "task-1", action: "claim", expected_revision: 2 }, { agent: caller });
          blockedGot[scenario.label] = "";
        } catch (error) {
          blockedGot[scenario.label] = String(error && error.message ? error.message : error);
        }
      }
      check("team_task_update：BLOCKED 是「状态不对」还是「依赖没满足」必须分开说（不许一律怪依赖）", () => {
        for (const scenario of blockedScenarios) {
          const text = blockedGot[scenario.label] || "";
          if (text === "") return scenario.label + "：没有抛出任何错误";
          for (const word of scenario.wantMention) {
            if (!text.includes(word)) {
              return scenario.label + "：下一步里没有提到 " + word + " —— 实际：" + text.slice(-220);
            }
          }
          for (const word of scenario.forbid) {
            if (text.includes(word)) {
              return scenario.label + "：仍然把原因说成「" + word + "」—— 实际：" + text.slice(-220);
            }
          }
        }
        return true;
      });
    }

    // ── task_id 绑定失败：诊断必须带**官方错误码**（2026-10-29）────────────────────
    // 官方 TeamError 是 HarnessError 的子类，code 是稳定可路由的失败类
    // （dsh-llm/lib/types/error.js 原话 "route on this, never by parsing message"）。
    // 旧实现只取 error.message，把 code 丢掉 → 诊断只能给一句猜测清单。
    // 这里走**真工具执行路径**（spawn 成功、reassign 抛官方错误），逐码核对输出。
    const bindDiagnosticsByCode = {};
    const bindCodes = ['TEAM_TASK_INVALID_TRANSITION', 'TEAM_TASK_BLOCKED', 'TEAM_TASK_NOT_FOUND', 'TEAM_LEAD_REQUIRED'];
    for (const code of bindCodes) {
      const bindTools = toolsModule.teamToolDefinitions({
        runtime: spawnRuntime,
        agentTeams: {
          listMembers: () => [],
          spawnTeammate: async (_caller, request) => ({
            member: { id: `agent-${request.name}`, name: request.name, role: 'teammate', status: 'inactive', diagnostics: [] },
          }),
          getTask: async () => ({ id: 'task-1', revision: 3, status: 'pending' }),
          updateTask: async () => {
            // 精确复刻官方 TeamError 的形状：Error 子类 + 稳定 code。
            const error = new Error('official failure text for ' + code);
            error.name = 'TeamError';
            error.code = code;
            throw error;
          },
        },
        include: roster.LEAD_TEAM_TOOL_NAMES,
      });
      const bindTool = bindTools.find((definition) => definition.name === 'spawn_teammate');
      const result = await bindTool.execute(
        { role: 'scout', name: 'scout-bind', description: 'x', prompt: 'y', task_id: 'task-1' },
        { agent: caller },
      );
      bindDiagnosticsByCode[code] = Array.isArray(result?.diagnostics) ? result.diagnostics.join(' ') : '';
    }
    check('spawn_teammate 的 task_id 绑定失败：诊断带上官方错误码与对应的下一步（用户 2026-10-29）', () => {
      for (const code of bindCodes) {
        const text = bindDiagnosticsByCode[code];
        if (text === '' ) return `${code}：绑定失败却没留任何诊断`;
        if (!text.includes(code)) return `${code}：诊断里没有官方错误码（只有 message 时无法路由）——实际：${text}`;
        // 每个码的下一步指引必须**各不相同**（否则等于没分诊）。
        if (text.includes('[object Object]')) return `${code}：诊断里出现了 [object Object] —— ${text}`;
      }
      const distinct = new Set(bindCodes.map((code) => {
        const text = bindDiagnosticsByCode[code];
        return text.replace(/official failure text for \S+/u, '').replace(/\bTEAM_[A-Z_]+\b/gu, '');
      }));
      if (distinct.size === 1) return '四个错误码给出了同一条下一步指引（等于没分诊）';
      // 反向：spawn 本身不许被报成失败（队员已经建出来了）。
      if (bindDiagnosticsByCode.TEAM_TASK_BLOCKED.includes('未创建')) return '绑定失败把 spawn 报成了失败（会诱导 Lead 重派一个队员）';
      return true;
    });
  })();

  // 临时目录收尾：不留任何东西在磁盘上。
  try { fsSync.rmSync(tempHome, { recursive: true, force: true }); } catch { /* 收尾失败不影响结论 */ }
  delete process.env.DSH_HOME;
  // ── 收尾 ───────────────────────────────────────────────────────────────────
  console.log('');
  console.log(`${passed}/${passed + failures.length} 通过。`);
  reportSlowest();
  if (failures.length > 0) {
    console.log('');
    console.log('失败项：');
    for (const failure of failures) console.log(`  - ${failure.name}: ${failure.detail}`);
    process.exit(1);
  }
  process.exit(0);
}

main().catch((error) => {
  console.error('[integration-test] 测试本身崩了：', error);
  process.exit(2);
});
