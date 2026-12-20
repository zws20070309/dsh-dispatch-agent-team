#!/usr/bin/env node
/**
 * drift-check.cjs —— 官方升级漂移检测（本插件的「抗官方更新」保险）
 *
 * 本插件的正确性依赖若干**官方实现细节**。官方升级 DSH 后这些细节可能变化，
 * 而失败方式往往是静默的（例如官方改了行 id，我们的 disabled 覆盖就空转，
 * 官方工具悄悄回来；官方改了 waterfall 名，我们的模型覆盖就静默失效）。
 *
 * 本脚本把这些假设逐条对着**装机的 app.asar** 重新验证，并打印 PASS/FAIL。
 * 建议：每次 DSH 升级后、以及任何团队行为异常时先跑它。
 *
 *   node tools/drift-check.cjs
 *   node tools/drift-check.cjs --asar "C:\\path\\to\\app.asar" --profile "C:\\Users\\X\\.dsh\\profiles\\desktop"
 *
 * 退出码：0 = 全部通过；1 = 有 FAIL（需要按报告修本插件）；2 = 环境/参数问题。
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { pathToFileURL } = require('node:url');

/**
 * 官方工具包里那九个工具名（**官方侧**的真值，用于验证官方没改名）。
 * 本插件侧的名单真值在 lib/roster.js 的 TEAM_TOOL_NAMES；下面 12b 会把两边对上，
 * 所以这里不是「第二份手工真值」，而是「被交叉验证的一份」。
 */
const OFFICIAL_TEAM_TOOL_NAMES = [
  'spawn_teammate',
  'send_message',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
];

/**
 * 这九个官方名字在 rc.3 各由哪个包提供（2026-11-15 实测）。
 *
 * rc.3 之前的旧值全部在 dsh-experimental-tool-agent-team。rc.3 拆成：
 *   tool-agent-team        team_task_*        （任务板四件）
 *   tool-subagent-control  send_message / list_agents / wait_agent / interrupt_agent
 *   subagent / subagent_fork（即 tool-subagent 的 toolName）**取代了 spawn_teammate**
 *
 * 也就是说 `spawn_teammate` 这个名字在 rc.3 里**已经不存在**（升级指南
 * docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents 明确写了「移除 spawn_teammate」）。
 * 本插件自己注册这个工具名，所以它仍能工作；但它不再是「官方也有的名字」。
 */
const TOOLS_REMOVED_IN_RC3 = Object.freeze(['spawn_teammate']);

// ── 参数 ─────────────────────────────────────────────────────────────────────
function argValue(flag) {
  const index = process.argv.indexOf(flag);
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : void 0;
}

const ASAR_CANDIDATES = [
  argValue('--asar'),
  path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'Programs',
    'DeepSeek Harness',
    'resources',
    'app.asar',
  ),
].filter(Boolean);

// 定位统一走 tools/lib-dsh-home.cjs（P1-7）：漂移检测必须对着真正在用的 profile 校验，
// 否则报告错对象。
const PROFILE_DIR = require('./lib-dsh-home.cjs').resolveProfileDir({ explicit: argValue('--profile') }).profileDir;

const PLUGIN_DIR = path.resolve(__dirname, '..');

/**
 * 官方团队相关包的**别名表**：旧名 → 新名。
 *
 * 为什么需要（2026-11-15，0.2.2-rc.3 实测）：rc.3 把团队三件套从
 * `dsh-experimental-*` 改名成 `dsh-*`：
 *
 *   旧（rc.2 及以前）                              新（rc.3）
 *   dsh-experimental-agent-team             →   dsh-agent-team
 *   dsh-experimental-tool-agent-team        →   dsh-tool-agent-team
 *   dsh-experimental-client-ui-agent-team   →   dsh-client-ui-agent-team
 *
 * 如果这里的判据还把旧名写死，升级后会得到一批**假红**（"读不到官方实现"），
 * 读的人分不清「官方真的改了」还是「官方只是改了个名字」——这正是 2026-11-15
 * 那份检查报告把结论带偏的方式之一。所以读取一律走别名表：先试新名，再退回旧名，
 * 两边都没有才是真红。判据本身（比对什么内容）一个字不动。
 */
//
// ── 2026-12-14（0.3.0-rc.1 适配）追加第二组改名：工具呈现档的载体又换了一次 ──────
//   0.2.0/0.2.1      ：tools.presentAs(mode)（写本层 layer）
//   0.2.2-rc.1～0.2.3：按作用域挂 executor 插件
//                      `@deepseek-ai/dsh-tool-executor-{native,ptc}`（setExecutor/selectExecutor）
//   0.3.0-rc.1 起    ：按作用域选 root registry
//                      `@deepseek-ai/dsh-tool-registry-{native,ptc}`（setRoot/selectRoot）
// 同样按「新名优先、旧名兜底」处理，这样同一条闸门在 0.2 与 0.3 两份 asar 上都能读到实体；
// 「读到的是哪一代」由各条断言自己判（读得到才算，判据不混）。
const OFFICIAL_PKG_ALIASES = Object.freeze({
  'dsh-experimental-agent-team': ['dsh-agent-team'],
  'dsh-experimental-tool-agent-team': ['dsh-tool-agent-team'],
  'dsh-experimental-client-ui-agent-team': ['dsh-client-ui-agent-team'],
  'dsh-tool-executor-native': ['dsh-tool-registry-native'],
  'dsh-tool-executor-ptc': ['dsh-tool-registry-ptc'],
});

/**
 * 把一个归档内路径按别名表展开成若干候选路径（原路径在前，改名后的替身在后面）。
 * 只替换 `node_modules/@deepseek-ai/<包名>` 那一段，其余原样。
 * @param {string} entryPath - 归档内相对路径。
 * @returns {string[]} 去重后的候选路径（至少含原路径）。
 */
function aliasPaths(entryPath) {
  const out = [entryPath];
  const match = /node_modules\/@deepseek-ai\/([^/]+)\//u.exec(entryPath);
  if (match === null) return out;
  for (const alias of OFFICIAL_PKG_ALIASES[match[1]] ?? []) {
    out.push(entryPath.replace(`node_modules/@deepseek-ai/${match[1]}/`, `node_modules/@deepseek-ai/${alias}/`));
  }
  return [...new Set(out)];
}

// ── 极简 asar 读取（无依赖）──────────────────────────────────────────────────
function openAsar(file) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const size = head.readUInt32LE(12);
  const headerBuf = Buffer.alloc(size);
  fs.readSync(fd, headerBuf, 0, size, 16);
  const json = JSON.parse(headerBuf.toString('utf8', 0, headerBuf.length).replace(/\0+$/, ''));
  const raw = 16 + size;
  const dataOffset = raw + ((4 - (raw % 4)) % 4);
  return {
    fd,
    dataOffset,
    json,
    /**
     * 归档里有**两个根**：`dsh/node_modules/…`（桌面端自己那份闭包）与 `node_modules/…`
     * （随包携带的那份）。同一个包可能只出现在其中一个根下 —— 实测 0.2.1-rc.2：
     * `dsh-api-gateway/lib/client.js` 只在 `node_modules/@deepseek-ai/` 下，
     * 而 `dsh-tools`/`dsh-scope` 在 `dsh/node_modules/@deepseek-ai/` 下。
     * 过去每个读数点都写死前缀，官方挪一次目录就假红一批检查（2026-10-21 一次红了 3 条）。
     * 这里做前缀回退：给的路径读不到时，换另一个根再试一次。判据本身不动。
     * @param {string} entryPath - 归档内相对路径。
     * @returns {string|undefined}
     */
    read(entryPath) {
      for (const candidate of aliasPaths(entryPath)) {
        const direct = this.readAt(candidate);
        if (direct !== void 0) return direct;
        const alt = candidate.startsWith('dsh/node_modules/')
          ? candidate.slice('dsh/'.length)
          : ('dsh/' + candidate);
        const viaAlt = this.readAt(alt);
        if (viaAlt !== void 0) return viaAlt;
      }
      return void 0;
    },
    readAt(entryPath) {
      let node = this.json;
      for (const segment of entryPath.split('/').filter(Boolean)) {
        node = node?.files?.[segment];
        if (node === void 0) return void 0;
      }
      if (node === void 0 || node.files !== void 0) return void 0;
      if (node.unpacked === true) return void 0;
      const buf = Buffer.alloc(node.size);
      if (node.size > 0) fs.readSync(this.fd, buf, 0, node.size, this.dataOffset + Number(node.offset));
      return buf.toString('utf8');
    },
    readJson(entryPath) {
      const text = this.read(entryPath);
      return text === void 0 ? void 0 : JSON.parse(text);
    },
    has(entryPath) {
      let node = this.json;
      for (const segment of entryPath.split('/').filter(Boolean)) {
        node = node?.files?.[segment];
        if (node === void 0) return false;
      }
      return node !== void 0;
    },
    close() {
      fs.closeSync(this.fd);
    },
  };
}

// ── 报告器 ───────────────────────────────────────────────────────────────────
const results = [];
/**
 * 报告器契约（2026-10-04 审查 P2-19 收紧，改之前先读）：
 *   * 返回 true            -> PASS
 *   * 返回**非空字符串**    -> FAIL（字符串就是原因）
 *   * 返回 skipCheck(...)   -> SKIP：既不算过也不算失败，单列计数
 *   * 什么都不返回          -> **FAIL**：漏写 return 的检查是假绿灯，旧版把它静默当成通过
 *                             （P2-19 的一条根因）。2026-11-28 起直接判失败；
 *                             真正的「不适用」用 skipCheck(原因) 显式表达，两者分开。
 */
const SKIP_PREFIX = '\u0000dsh-skip\u0000';
function skipCheck(reason) {
  return SKIP_PREFIX + String(reason ?? '未说明');
}
function isSkip(value) {
  return typeof value === 'string' && value.startsWith(SKIP_PREFIX);
}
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
    if (isSkip(outcome)) {
      results.push({ name, ok: true, skipped: true, detail: outcome.slice(SKIP_PREFIX.length) });
      return;
    }
    // ── 漏写 return = 失败，不是 PASS（2026-11-28，P2-H）────────────────────────
    // 旧行为：什么都不返回 -> ok:true + 打一个 missingReturn 标记。
    // 危害：一条**忘写 return 的检查等于没写，却报绿**——这让「新增一条闸门」这个动作
    // 可以静默失效，而「教训 -> 可跑断言」正是本仓库最强的治理律（selftest.cjs 里有
    // 同名注释写的那个选择）。它与本仓库自己的变异测试纪律也矛盾。
    //
    // 切换前按 observe 纪律数过存量：本机 106 条检查里 missingReturn = **0**，
    // 所以切成失败不会误伤任何现有闸门；真正的「不适用」有一等表达 skipCheck()，
    // 两者从此分得开。
    if (outcome === void 0) {
      results.push({
        name,
        ok: false,
        missingReturn: true,
        detail: '该检查没有显式返回值。检查必须 return true 表达通过，'
          + '或 return 一个非空字符串表达失败原因；确实不适用时用 skipCheck(原因)。'
          + '（旧版把漏写 return 静默当作 PASS，等于让闸门可以空转）',
      });
      return;
    }
    results.push({ name, ok: outcome === true, detail: outcome === true ? '' : String(outcome) });
  } catch (error) {
    results.push({ name, ok: false, detail: `检查本身抛错：${error && error.message ? error.message : String(error)}` });
  } finally {
    recordTiming(name, performance.now() - startedAt);
  }
}

const readFileOr = (file, fallback = '') => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : fallback);

/**
 * 切出某个**顶层函数**的函数体（用于「接线还在不在」这类断言：只看调用点，不看定义）。
 * 插件里所有顶层函数都以列 0 的 `}` 结束，所以这个切法安全。
 * @param source - 文件内容。
 * @param needle - 函数签名片段，例如 `function installRouteOverride(`。
 * @returns 函数体文本；找不到签名时返回空串。
 */
function functionBodyOf(source, needle) {
  const start = source.indexOf(needle);
  if (start < 0) return '';
  const end = source.indexOf('\n}\n', start);
  return end < 0 ? source.slice(start) : source.slice(start, end);
}

// ── 主流程 ───────────────────────────────────────────────────────────────────
const asarPath = ASAR_CANDIDATES.find((candidate) => fs.existsSync(candidate));
if (asarPath === void 0) {
  console.error('[drift-check] 找不到 app.asar。已尝试：');
  for (const candidate of ASAR_CANDIDATES) console.error('  -', candidate);
  console.error('用 --asar <path> 显式指定。');
  process.exit(2);
}

console.log(`[drift-check] app.asar  : ${asarPath}`);
console.log(`[drift-check] profile   : ${PROFILE_DIR}`);
console.log(`[drift-check] plugin dir: ${PLUGIN_DIR}`);
console.log('');

const asar = openAsar(asarPath);

/**
 * 版本透明化（2026-09-28 桌面端 0.1.7-rc.2 → 0.2.0-rc.1 之后加）：
 * 本插件 `lib/tools.js` 的静态 import 由**安装期 junction** 解析（指向全局 CLI 的依赖闭包），
 * 而宿主进程跑的是 app.asar 里那一份 —— 两者**不是同一份代码**。所以两个版本都必须打出来：
 * 「这条 PASS 是对着谁验的」全靠这两行，否则很容易把 `defineTool` 的存在当成形状兼容。
 */
function asarVersion(entryPath) {
  try {
    const text = asar.read(entryPath);
    if (text === void 0) return '(不在 asar 里)';
    const parsed = JSON.parse(text);
    return `${parsed.name}@${parsed.version}`;
  } catch (error) {
    return `(读不到：${error && error.message ? error.message : String(error)})`;
  }
}
function junctionVersion(specifier) {
  try {
    const { createRequire } = require('node:module');
    const entry = createRequire(path.join(PLUGIN_DIR, 'lib', 'tools.js')).resolve(specifier);
    let dir = path.dirname(entry);
    for (let depth = 0; depth < 6; depth += 1) {
      const manifest = path.join(dir, 'package.json');
      if (fs.existsSync(manifest)) {
        const parsed = JSON.parse(fs.readFileSync(manifest, 'utf8'));
        if (typeof parsed.version === 'string') return `${parsed.name}@${parsed.version}`;
      }
      dir = path.dirname(dir);
    }
    return `${specifier}@?`;
  } catch (error) {
    return `${specifier}@(解析不到：${error && error.code ? error.code : 'unknown'})`;
  }
}
console.log(`[drift-check] 宿主版本  : ${asarVersion('package.json')} → ${asarVersion('dsh/package.json')}`);
console.log(`[drift-check] 插件依赖  : ${junctionVersion('@deepseek-ai/dsh-tools')}（junction → 全局 CLI 的闭包，**不是**宿主那一份）`);
console.log('');

// 1) 官方团队三行 id 是否还在
//
// ── 2026-11-15 rc.3 改判：这三个 id 不再由「agent-team-profile」这个可选 bundle 提供 ──
// rc.2：官方有个独立 bundle @deepseek-ai/dsh-experimental-agent-team-profile，
//       用自己的 patch 用 `insert` 新建 agent-team / tool-agent-team / ui-agent-team 三行。
// rc.3：那个 bundle **整个没了**（asar 里 0 命中），三行拆进基线：
//       * `agent-team` + `tool-agent-team` → dsh-base/cordis.patch.yml:366-372 的 insert
//       * `ui-agent-team`                → dsh-web-app/cordis.patch.yml:412-413 的 insert
// 于是「读 agent-team-profile 的 patch」这条判据在 rc.3 必然假红（包都不存在了）。
// 改成：**在基线两层的 patch 里**核对这三个 id 仍然存在且仍是 insert 新建的。
const officialProfilePatch = asar.read('dsh/node_modules/@deepseek-ai/dsh-experimental-agent-team-profile/cordis.patch.yml') || '';
const basePatch = asar.read('dsh/node_modules/@deepseek-ai/dsh-base/cordis.patch.yml') || '';
const webAppPatch = asar.read('dsh/node_modules/@deepseek-ai/dsh-web-app/cordis.patch.yml') || '';
check('官方团队三行 id 仍存在（rc.3：由 base / web-app 两层的 insert 提供）', () => {
  const sources = basePatch + '\n' + webAppPatch + '\n' + officialProfilePatch;
  if (basePatch === '' && webAppPatch === '' && officialProfilePatch === '') {
    return '三处官方 patch 一个都读不到（base / web-app / agent-team-profile）—— 环境异常';
  }
  const missing = [];
  for (const id of ['agent-team', 'tool-agent-team', 'ui-agent-team']) {
    // 只看非注释行（官方把行删了、注释还提它，不能算命中）。
    const nonComment = sources.split('\n').filter((line) => !/^\s*#/u.test(line)).join('\n');
    if (!new RegExp(`^\\s*-\\s+id:\\s*${id}\\s*$`, 'mu').test(nonComment)) missing.push(id);
  }
  return missing.length === 0
    ? true
    : `官方哪一层都找不到这些行 id：${missing.join(', ')} —— 我们针对它们的 disabled/config 覆盖会空转`;
});

// 2) 官方工具包仍导出九工具与我们依赖的成员
const officialTool = asar.read('dsh/node_modules/@deepseek-ai/dsh-experimental-tool-agent-team/lib/index.js') || '';
/**
 * rc.3 把这九个名字**拆到两个包**里（2026-11-15 实测，见 OFFICIAL_TEAM_TOOL_PACKAGES）：
 * 任务板四件仍在 tool-agent-team，而 spawn/send/list/wait/interrupt 五个控制类
 * 搬到了 tool-subagent-control（spawn_teammate 更是直接删除，改由 subagent / subagent_fork 承担）。
 * 所以判据从「一个包里找齐九个」改成「按拆分包逐个找，全部找到才算齐」。
 */
const controlTool = asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-subagent-control/lib/index.js') || '';
const subagentTool = asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-subagent/lib/index.js') || '';
check('官方工具包仍含九个工具名（按 rc.3 的两包拆分核对）', () => {
  if (officialTool === '') return '读不到 tool-agent-team/lib/index.js（新旧包名都没有）';
  const sources = officialTool + '\n' + controlTool + '\n' + subagentTool;
  // spawn_teammate 在 rc.3 被官方**删除**（升级指南「移除 spawn_teammate」）。本插件自己注册
  // 这个名字，所以它仍可用；但它不再该在官方包里找 —— 找得到才是异常（说明官方又加回来了，
  // 那就会与本插件抢同一个作用域的同一个名字）。
  const present = TOOLS_REMOVED_IN_RC3.filter((name) => sources.includes(`name: "${name}"`));
  if (present.length > 0) return `官方包里又出现了已被删除的名字：${present.join(', ')} —— 会与本插件抢同名工具`;
  const missing = OFFICIAL_TEAM_TOOL_NAMES
    .filter((name) => !TOOLS_REMOVED_IN_RC3.includes(name))
    .filter((name) => !sources.includes(`name: "${name}"`));
  return missing.length === 0 ? true : `官方工具包里找不到这些工具定义：${missing.join(', ')} —— 本插件的 lib/tools.js 需要对齐`;
});

// 3) 官方域服务仍提供 agentTeams 及我们调用到的方法
const officialDomain = asar.read('dsh/node_modules/@deepseek-ai/dsh-experimental-agent-team/lib/index.js') || '';
check('官方域服务仍提供 agentTeams 与全部被调用方法', () => {
  if (officialDomain === '') return '读不到 agent-team/lib/index.js（新旧包名都没有）';
  if (!officialDomain.includes('"agentTeams"')) return '域服务不再发布 agentTeams';
  // rc.3 的**现行**方法集（2026-11-15 对着 lib/index.js 逐个核过）。
  // 旧名 tryMembership / membership / listMembers / spawnTeammate / waitForChange / interrupt
  // 在 rc.3 已被官方删除（升级指南「ctx.agentTeams 移除创建、通信、中断、名册、成员关系和等待 API」），
  // 对应的替代是 ctx.subagents.rootOf / listDescendants / startActivation / sendMessage / interrupt。
  const methods = ['isEnabled', 'setEnabled', 'createTask', 'getTask', 'listTasks', 'updateTask'];
  // P2-19④：旧写法判据是 `name + '('`，那**不区分定义与调用点**——官方内部大量互相调用
  // （如 `this.ctx.subagents.rootOf(caller)`），所以哪怕域服务上那个方法整个被删，检查也照样绿。
  // 改成要求「行首缩进 + (async )?名字 + (」这一**定义**形状。
  const missing = methods.filter((name) => !new RegExp('^\\s{0,10}(?:async\\s+)?' + name + '\\s*\\(', 'mu').test(officialDomain));
  if (missing.length > 0) return '域服务里找不到这些**方法定义**：' + missing.join(', ');

  // 被删的那些**必须**真的没了：如果官方又把它们加回来，本插件的兼容层会走错分支。
  const resurrected = ['tryMembership', 'listMembers', 'spawnTeammate', 'waitForChange']
    .filter((name) => new RegExp('^\\s{0,10}(?:async\\s+)?' + name + '\\s*\\(', 'mu').test(officialDomain));
  if (resurrected.length > 0) return '官方又把这些已删方法加回来了：' + resurrected.join(', ') + ' —— 本插件的兼容层要重判';

  // rc.3 起成员枚举搬到 ctx.subagents（本插件的兼容层就从这里取），必须确认它在。
  const subagentSrc = asar.read('dsh/node_modules/@deepseek-ai/dsh-subagent/lib/index.js') || '';
  if (subagentSrc === '') return '读不到 dsh-subagent/lib/index.js —— 兼容层没地方取成员枚举';
  const subagentMissing = ['rootOf', 'listDescendants', 'sendMessage', 'interrupt']
    .filter((name) => !new RegExp('^\\s{0,10}(?:async\\s+)?' + name + '\\s*\\(', 'mu').test(subagentSrc));
  if (subagentMissing.length > 0) return 'ctx.subagents 缺这些方法（本插件成员枚举的替代路径）：' + subagentMissing.join(', ');
  return true;
});

// 4) agent/request waterfall 仍在（队员模型/强度覆盖的唯一支点）
const agentLoop = asar.read('dsh/node_modules/@deepseek-ai/dsh-agent-loop/lib/index.js') || '';
check('dsh-agent-loop 仍分发 "agent/request" waterfall', () => {
  if (agentLoop === '') return '读不到 dsh-agent-loop/lib/index.js';
  return agentLoop.includes('"agent/request"')
    ? true
    : '"agent/request" 消失 —— 队员模型/思考强度覆盖会静默失效，必须改本插件的覆盖机制';
});

// 5) ctx.llm 目录 API 仍在
const llmIndex = asar.read('dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js') || '';
check('dsh-llm 仍提供 listProviders / listModels / resolveModelInfo', () => {
  if (llmIndex === '') return '读不到 dsh-llm/lib/index.js';
  const missing = ['listProviders', 'listModels', 'resolveModelInfo'].filter((name) => !llmIndex.includes(`${name}(`));
  return missing.length === 0 ? true : `dsh-llm 缺：${missing.join(', ')} —— lib/runtime.js 的 listModelCatalog/preflightRoute 需要重写`;
});

// 5b) 实测命中率的两个官方事实（2026-10-17 补）
//     为什么要钉：tools/cache-prefix-audit.cjs 的「实测命中率」完全建立在这两条上 ——
//     ① provider 字段被翻成 cacheReadTokens；② 会话日志里 assistant/message 真的带 usage。
//     我上一轮正是因为**没读这两处**，对用户说了「会话日志里没有 usage，只能做理论分析」这句假话。
const deepseekLlm = asar.read('dsh/node_modules/@deepseek-ai/dsh-llm-deepseek/lib/index.js') || '';
check('官方仍把 provider 的 cache_read_input_tokens 映射成 cacheReadTokens（实测命中率的前提）', () => {
  if (deepseekLlm === '') return '读不到 dsh-llm-deepseek/lib/index.js';
  if (!deepseekLlm.includes('cache_read_input_tokens: "cacheReadTokens"')) {
    return '映射变了：tools/cache-prefix-audit.cjs 与 lib/cache.js 读的 cacheReadTokens 可能已经不是缓存命中数';
  }
  return true;
});

const tokenMeterTypes = asar.read('dsh/node_modules/@deepseek-ai/dsh-token-meter/lib/types/usage-projection.js') || '';
check('官方 usage 投影仍把 cacheReadTokens 分出来（所以它一路带进 assistant/message）', () => {
  if (tokenMeterTypes === '') return '读不到 dsh-token-meter/lib/types/usage-projection.js';
  if (!tokenMeterTypes.includes('cacheReadTokens')) {
    return 'usage 投影不再有 cacheReadTokens：实测命中率要换字段读，本包的两处读点（lib/graph.js、lib/cache.js）都要重读';
  }
  return true;
});

// 6) 命令名正则（中文命令不可行的前提）是否变化
const commandsIndex = asar.read('dsh/node_modules/@deepseek-ai/dsh-commands/lib/index.js') || '';
check('dsh-commands 的命令名正则未变（仍是 ASCII-only）', () => {
  if (commandsIndex === '') return '读不到 dsh-commands/lib/index.js';
  if (!commandsIndex.includes('/^[a-z][a-z0-9_-]*$/u')) {
    return '正则变了！如果现在允许中文命令名，可以考虑把命令入口换成中文名（升级带来的改进机会）';
  }
  return true;
});

// 6b) 命令附件闸：宿主按 `definition.input.attachments === true` 决定收不收附件
//     （2026-10-07 用户实测：/team 贴图被拒「不接受附件，请先移除附件」，判据在
//      dsh-commands/lib/types/index.js:330）。本插件靠 `input: {attachments: true}` 过闸，
//      所以这个字段名与这条判据必须钉住：宿主一旦改名（比如 acceptsAttachments），
//      我们的声明会**静默失效** —— 插件照常加载、/team 照常能用，只有带附件时又变回那条报错。
const commandsTypes = asar.read('dsh/node_modules/@deepseek-ai/dsh-commands/lib/types/index.js') || '';
check('宿主仍按 definition.input.attachments 决定命令可否收附件（/team 的声明依赖它）', () => {
  if (commandsTypes === '') return '读不到 dsh-commands/lib/types/index.js';
  if (!commandsTypes.includes('input?.attachments !== true')) {
    return '判据写法变了：确认宿主是否仍用 input.attachments 这个字段名 —— 若改名，'
      + 'lib/preset.js 里 /team 的 `input: {attachments: true}` 会静默失效（带附件又被拒）';
  }
  if (!commandsTypes.includes('does not accept attachments')) {
    return '宿主不再返回「does not accept attachments」：附件闸可能已整体移除（那是改进，可去掉我们的顾虑）';
  }
  return true;
});
check('官方 /plan、/goal 仍声明 attachments: true（我们照抄的先例仍然成立）', () => {
  const plan = asar.read('dsh/node_modules/@deepseek-ai/dsh-plan-mode/lib/index.js') || '';
  const goal = asar.read('dsh/node_modules/@deepseek-ai/dsh-command-goal/lib/index.js') || '';
  if (plan === '' || goal === '') return '读不到 dsh-plan-mode 或 dsh-command-goal 的 lib/index.js';
  const missing = [['/plan', plan], ['/goal', goal]].filter(([, text]) => !text.includes('attachments: true')).map(([n]) => n);
  if (missing.length > 0) {
    return `${missing.join('、')} 不再声明 attachments: true —— 这个字段可能已被官方废弃，检查 /team 的写法`;
  }
  return true;
});

// 7) 客户端槽位 plugins.bundle.config 仍由 plugin-manager 声明
const pluginManagerClient = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-plugin-manager/lib/client.js') || '';
check('plugins.bundle.config 槽位仍存在', () => {
  if (pluginManagerClient === '') return '读不到 dsh-client-ui-plugin-manager/lib/client.js';
  if (!pluginManagerClient.includes('"plugins.bundle.config"')) {
    return '槽位消失 —— lib/client.js 的配置页挂不上去，需要找新的挂载点';
  }
  return true;
});

// 8) 官方团队 UI 包是否还在（rc.3 已改名为 dsh-client-ui-agent-team）
// 本包不再挂它（见下面「不再挂已改名的官方 UI 包」那条），但仍需确认官方那个包存在 ——
// 它是输入框那个「启用智能体团队协作」开关的提供者：开关由
// dsh-client-ui-agent-team/src/client/mount.ts 的
// slots.register({ name: 'conversation.input.model.options', id: 'agent-team' }) 注册。
check('官方团队 UI 包仍存在（输入框团队开关的提供者）', () =>
  (asar.has('dsh/node_modules/@deepseek-ai/dsh-client-ui-agent-team/lib/client.js')
    ? true
    : 'dsh-client-ui-agent-team 消失 —— 输入框的「启用智能体团队协作」开关会没有提供者'));

// 8c) 工作区入口依赖的官方 DOM 标记与槽位（2026-10-08 落地时加的闸门）。
// 入口「进入工作区」是注入进**官方成员面板**的（面板整体在只读 app.asar 里，我们改不动它的 JSX），
// 靠的是三个官方事实：面板根的 data-team-panel、触发器的 data-team-action、
// 以及我们注册的槽 conversation.session.header.actions 会注入的 sessionId prop。
// 官方任何一处改名都会让按钮**静默不出现**（用户看不到入口，也没有任何报错）——
// 所以这三条必须钉成可跑断言，飘了就红，而不是等用户报「入口没了」。
const officialTeamUi = asar.read('dsh/node_modules/@deepseek-ai/dsh-experimental-client-ui-agent-team/lib/client.js') || '';
const officialUiSession = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-session/lib/client.js') || '';
// ── 2026-11-15 rc.3 改判 ────────────────────────────────────────────────────
// rc.2：入口锚在官方团队弹层的 [data-team-action]（触发器）+ [data-team-panel]（面板）。
// rc.3：**触发器和成员面板整个没了** —— dsh-client-ui-agent-team 现在只往
//       conversation.session.header.actions.subagent.footer 注册一个任务看板
//       （见 dsh-client-ui-agent-team/src/client/mount.ts:68-70），成员浏览搬给了
//       dsh-client-ui-subagent（[data-subagent-panel] / [data-subagent-action]）。
// 所以这条闸门改成钉 rc.3 的替代标记：lib/client.js 的 syncSubagentEntry 靠它们工作。
const officialSubagentUi = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-subagent/lib/client.js') || '';
check('工作区入口依赖的官方标记与 sessionId prop 仍在（改名会让按钮静默消失）', () => {
  if (officialUiSession === '') return '读不到 dsh-client-ui-session/lib/client.js';
  if (officialSubagentUi === '') return '读不到 dsh-client-ui-subagent/lib/client.js';
  const missing = [];
  // rc.3 的替代标记（lib/client.js 的 syncSubagentEntry / resolveSubagentPanelSession 依赖）
  if (!officialSubagentUi.includes('"data-subagent-panel"')) missing.push('rc.3 弹层根 data-subagent-panel');
  if (!officialSubagentUi.includes('"data-subagent-action"')) missing.push('rc.3 触发器 data-subagent-action');
  // ── 2026-12-14（0.3.0-rc.1）改判：区段标题标记**已被官方删除** ─────────────────
  // asar 实读 dsh-client-ui-subagent/lib/client.js：data 属性只剩
  // data-subagent-current / -action / -panel / -open-aside 四个，section-header 零命中；
  // 面板结构变成 panel[dialog] > menuBody > div[role=tree]。
  // 所以判据从「那个属性在不在」改成「入口定位的**替代锚点**在不在」：
  // lib/client.js 的 syncSubagentEntry 现在的降级链是 旧标记 → [role=tree] 的父节点 → 面板根。
  // 这条闸门要防的是「官方再改一层结构，按钮静默跑到面板根」，所以钉的是 role=tree。
  const hasSectionHeader = officialSubagentUi.includes('"data-subagent-section-header"');
  if (!hasSectionHeader && !/role:\s*`tree`|role:"tree"|role:'tree'|role:\s*"tree"/u.test(officialSubagentUi)) {
    missing.push('rc.3 区段标题 data-subagent-section-header（0.3 已删）与其替代锚点 role=tree 都没有');
  }
  // sessionId 是 session 作用域的标准注入 prop（BUILTIN_SOURCE.props）；锚点靠它拿权威会话 id。
  // rc.3 的产物用**反引号**写字符串字面量（`props:[`sessionId`]`），不再是双引号 ——
  // 2026-11-15 实测：只认双引号会假红（而这条一旦假红，读的人会以为入口真的坏了）。
  // 所以这里三种引号都认。
  if (!/props:\s*\[\s*["'`]sessionId["'`]/u.test(officialUiSession)) missing.push('session 作用域注入的 sessionId prop');
  return missing.length === 0 ? true : `官方这些标记变了，lib/client.js 的入口注入要跟着改：${missing.join('、')}`;
});


// 8e) 左侧栏入口依赖的官方槽位与校验语义（2026-11-06 落地时加的闸门）。
// 侧栏那一行点下去会走 ctx.layout.selectPanel(id)，而 LayoutController 先拿 `main` 槽的
// entries 校验 `entry.options.key === id`（dsh-client-ui-layout/lib/client.js），校验不过
// **直接抛错**；同时 `sidebar.panellist` 是 kind:"list"，缺 id 在 register 时抛。
// 官方任一改名/换 kind，左侧栏入口就会静默不出现（或点了抛错），所以这两条必须可跑。
const officialLayout = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-layout/lib/client.js') || '';
const officialSidebar = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-sidebar/lib/client.js') || '';
check('左侧栏入口依赖的官方槽位、panel id 校验与渲染 props 仍在（改名会让入口静默消失）', () => {
  if (officialLayout === '') return '读不到 dsh-client-ui-layout/lib/client.js';
  if (officialSidebar === '') return '读不到 dsh-client-ui-sidebar/lib/client.js';
  const missing = [];
  // ── 2026-11-15 rc.3：官方产物改用**反引号**写字符串字面量（`renderSlot(\`sidebar.panellist\`,…)`），
  // 旧判据全部只认双引号，于是整条假红。这里统一换成「三种引号都认」的写法。
  const q = '["\x27`]';
  // sidebar.panellist 必须是 list 且声明在 sidebar 的子槽表里（list 槽才认 id）。
  if (!new RegExp('sidebar\\.panellist', 'u').test(officialSidebar)) missing.push('槽 sidebar.panellist');
  // rc.3 的实际写法：`function PanelIcon({id,size,active,renderSlot}){return renderSlot(\`sidebar.panellist\`,{size,active},{only:id})}`
  // —— 仍然是「把 size 作为 props 传给 sidebar.panellist」。判据放宽到「同一个 renderSlot 调用里出现 size」。
  if (!new RegExp('renderSlot\\(\\s*' + q + 'sidebar\\.panellist' + q + '\\s*,\\s*\\{[^}]*\\bsize\\b', 'u').test(officialSidebar)) {
    missing.push('panellist 渲染时注入的 size prop');
  }
  // 行点击 → selectPanel(id)（本插件把 id 与 main 的 key 写成同一个值就靠这条）。
  if (!/selectPanel\(\s*id\s*\)/u.test(officialSidebar)) missing.push('侧栏行点击调用的 selectPanel(id)');
  // "main" 槽必须仍是 keyed（keyed 认 key，list 认 id —— 换了我们两侧的注册形状就都错）。
  if (!new RegExp(q + 'main' + q + '\\s*:\\s*\\{\\s*kind\\s*:\\s*' + q + 'keyed' + q, 'u').test(officialLayout)) {
    missing.push('main 槽的 kind:"keyed"');
  }
  // 校验语义：主面板 id 必须与 activePanelId 的存活判定挂钩。
  // rc.3 把它从「selectPanel 里比对 entry.options.key === id」搬到了
  // retainMainPanels（panelIds 不含 activePanelId 时置空）—— 判据跟着语义走，不钉具体写法。
  if (!/retainMainPanels/u.test(officialLayout) && !officialLayout.includes('entry.options.key === id')) {
    missing.push('主面板 id 校验（retainMainPanels 或 entry.options.key === id）');
  }
  return missing.length === 0 ? true : `官方这些约定变了，lib/client.js 的侧栏注册要跟着改：${missing.join('、')}`;
});

// 8d) 工作区画布读取的官方**团队事件字段名**（2026-10-08 落地时加的闸门）。
// lib/graph.js 折叠会话日志时按字段名取值：读错了不会抛错，只会让某条通道**静默变成 0**
// （实测踩过两次：team/message/delivered 是扁平形状、不带 message 包装，按 data.message 读
// 让投递回执一直是死代码）。官方改名时这条闸门必须先红，而不是等用户发现「线不见了」。
const officialTeamCore = asar.read('dsh/node_modules/@deepseek-ai/dsh-experimental-agent-team/lib/index.js') || '';
// 整个团队包：0.2.1-rc.2 起 index.js 只是外壳，事件与投影落在 lib/types/*.js 里。
// 判据要跟着**事件**走而不是跟着文件走 —— 只看 index.js 会在官方挪文件时假红（2026-10-21 实测）。
// 2026-11-07：types/ 目录整个重构（mailbox.js 已删，新增性 activity/journal/lifecycle/persisted/
// session-message/task-board/task-graph/task-view/validation 等）—— 不再点名文件，直接遍历目录。
const teamTypesDir = (() => {
  let node = asar.json;
  for (const segment of 'dsh/node_modules/@deepseek-ai/dsh-experimental-agent-team/lib/types'.split('/')) {
    node = node?.files?.[segment];
    if (node === void 0) return [];
  }
  return node?.files === void 0 ? [] : Object.keys(node.files);
})();
const officialTeamAll = [officialTeamCore,
  ...teamTypesDir.map((f) => asar.read('dsh/node_modules/@deepseek-ai/dsh-experimental-agent-team/lib/types/' + f) || ''),
].join('\n');
// ── 2026-11-15 rc.3 改判：团队事件集体消失 ──────────────────────────────────
// rc.2 及以前，画布的**两条通道**都建在官方事件上：
//   * team/member          → 成员节点与名字
//   * team/message/queued  → 派活边（Lead→员）
//   * team/message/delivered → 投递回执
// rc.3 把这些**全删了**：实测 dsh-agent-team/lib/index.js 只剩两处 append ——
//   `root.session.append("team/task", …)`（:93）与 `append("team/mode", …)`（:793），
// 而 `team/member` / `team/message*` 在整个 asar 里只作为**历史数据**出现在
// session-format 迁移表里（旧会话日志仍能解码，但新会话不再产生）。
// 升级指南也明说「历史 Team 名册和邮箱记录仍可读取…仅作为历史数据」。
//
// 所以这条闸门从「字段名还在不在」改成「**现行**的两个事件还在不在」：
// 画布在 rc.3 下靠 team/task（任务板，带 ownerId/ownerName = 归属边）+
// ctx.subagents.listDescendants（成员枚举）来画，不再依赖已死的消息事件。
check('工作区读取的官方团队事件名仍在（改名会让画布的边/统计静默变 0）', () => {
  if (officialTeamCore === '') return '读不到 agent-team/lib/index.js（新旧包名都没有）';
  const missing = [];
  // rc.3 现行的两个事件（本插件在 rc.3 下唯一还能依赖的团队事件）。
  if (!officialTeamCore.includes('"team/task"')) missing.push('team/task 事件名');
  if (!officialTeamCore.includes('"team/mode"')) missing.push('team/mode 事件名');
  // team/task 的 v2 载荷字段（lib/graph.js 折叠任务板/归属边时读的就是这几个）。
  for (const field of ['ownerId', 'ownerName', 'subject']) {
    if (!officialTeamAll.includes(field)) missing.push('team/task 的 ' + field);
  }
  // 已被官方删除的那批：如果哪天又回来说，本插件要重新判断「两套通道并存时用哪个」。
  const resurrected = ['team/member', 'team/message/queued', 'team/message/delivered']
    .filter((name) => new RegExp('["\x27`]' + name.replaceAll('/', '\\/') + '["\x27`]', 'u').test(officialTeamCore));
  if (resurrected.length > 0) {
    return `官方又把这些已删除的团队事件加回来了：${resurrected.join('、')} —— 画布的两条通道要重新判定优先级`;
  }
  return missing.length === 0
    ? true
    : `官方团队事件变了，lib/graph.js 的折叠要跟着改（否则画布静默缺边或统计为 0）：${missing.join('、')}`;
});

// 9) patch 层的**顺序语义**（2026-09-28 的 P0 教训）。
// 官方 agent-team-profile 用 `- insert:` **新建** agent-team / tool-agent-team / ui-agent-team 三行；
// patch 层按 `dsh.profile.bundles` 顺序应用，而 DSH 插件页启用 bundle 时是 **append 到末尾**。
// 所以「我们的 bundle 排在官方之前还是之后」完全取决于用户的启用顺序：
//   * 在此之前我们靠 `- id: tool-agent-team, disabled: true` 关官方工具行 —— 排在官方之前时**静默失效**
//     （实测：官方九工具在所有 preset 里都可见）；
//   * 同理 `- id: agent-team, config: {maxMembers: 48}` 也被官方 insert 的默认值 8 顶掉。
// 现在：官方工具面/策略段的抑制在**调度模式的 preset 作用域**（lib/preset.js 的 suppressOfficialTeam），
// 域服务容量覆盖则**必须同时**出现在 profile 自己的 patch 层（在所有 bundle 层之后应用）。
const oursPatch = readFileOr(path.join(PLUGIN_DIR, 'cordis.patch.yml'));
// rc.3：这三行现在由 base / web-app 两层**各自的 insert** 新建（见上面第 1 条）。
// 判据保留的**目的**是「顺序语义」：id 覆盖必须落在 insert 之后的层，所以这里只要求
// 「这几个 id 确实出自某个 insert 块」，不再绑定具体是哪个包。
check('官方团队三行仍由 insert 新建（所以 id 覆盖必须落在它之后的层）', () => {
  const sources = basePatch + '\n' + webAppPatch + '\n' + officialProfilePatch;
  if (sources.trim() === '') return '三处官方 patch 一个都读不到';
  const nonComment = sources.split('\n').filter((line) => !/^\s*#/u.test(line)).join('\n');
  if (!/-\s*insert:/u.test(nonComment)) {
    return '官方 patch 不再用 insert：patch 的组合顺序语义变了，必须重读 dsh-app-boot 的 loadProfileDirectory/readProfilePatches';
  }
  const missing = ['agent-team', 'tool-agent-team', 'ui-agent-team']
    .filter((id) => !new RegExp(`^\\s*-\\s+id:\\s*${id}\\s*$`, 'mu').test(nonComment));
  return missing.length === 0 ? true : `官方 insert 里缺行 id：${missing.join(', ')}`;
});


// 8b) 我们自己重新挂载官方 UI 包的那一行必须还在（2026-10-04 审查 P1-8 步骤 3）。
// 为什么需要这条：README 曾经把「我们已不再重复挂载」写成事实（P1-8），后来 panel 行加回，
// 靠的是人工发现。若将来有人按那份旧 README 把行删掉，**没有任何闸门会响**，
// 用户关掉官方 ui-agent-team 行时成员列表/任务看板会静默消失。只读文本级断言，够了。
// ⚠️ 2026-11-15 rc.3 改判：**这一行已经删掉，而且应该保持删掉**。
// 旧判据要求「本包 reap 官方 UI 包」，理由是「用户关掉官方 ui-agent-team 时面板还要在」。
// 那条理由在 rc.3 不成立了：
//   ① 被挂的 specifier 是 dsh-experimental-client-ui-agent-team，rc.3 已改名为
//      dsh-client-ui-agent-team（旧名在 app.asar 里 0 命中）→ 那一行本来就加载不到；
//   ② 官方 web-app bundle 自己 insert 并保持启用 ui-agent-team，没人会去关它；
//   ③ 本包客户端从不 import 它（lib/client.js 只 require('react')）。
// 所以现在反过来钉：**不许**再出现这个悬空引用（写回去 = 一行永远点不亮的 loader 行）。
check('本包 cordis.patch.yml 不再挂已改名的官方 UI 包（rc.3：该行已删）', () => {
  if (oursPatch === '') return '读不到 cordis.patch.yml';
  const dangling = /name:\s*'?(@deepseek-ai\/dsh-experimental-client-ui-agent-team)'?/u.exec(oursPatch);
  if (dangling !== null) {
    return 'cordis.patch.yml 又挂上了 dsh-experimental-client-ui-agent-team —— rc.3 已把它改名为 '
      + 'dsh-client-ui-agent-team，旧名在 app.asar 里 0 命中，这一行永远加载不到（悬空引用）';
  }
  // 官方那个包本身必须还在（说明改名而不是消失）。
  if (!asar.has('dsh/node_modules/@deepseek-ai/dsh-client-ui-agent-team/lib/client.js')) {
    return '官方团队 UI 包整个不见了（改名与消失是两回事，这条要人看）';
  }
  return true;
});
check('本包 cordis.patch.yml **不**写顺序依赖的 disabled（官方行的抑制改在 preset 作用域）', () => {
  if (oursPatch === '') return '读不到 cordis.patch.yml';
  const offenders = ['tool-agent-team', 'ui-agent-team']
    .filter((id) => new RegExp(`-\\s*id:\\s*${id}\\s*\\n\\s*disabled:\\s*true`, 'u').test(oursPatch));
  if (offenders.length > 0) {
    return `${offenders.join(', ')} 仍靠 bundle patch 关闭 —— 这是**顺序依赖**的写法：我们的层排在官方 insert 之前时白写（静默失效），排在之后又会把官方团队从别的 preset 里一起拿掉`;
  }
  return true;
});

check('官方策略段名仍是 "team:policy"（preset 作用域的遮蔽依赖这个名字）', () => {
  if (officialTool === '') return '读不到官方工具包';
  if (!officialTool.includes('"team:policy"')) {
    return '官方策略段名变了：lib/roster.js 的 OFFICIAL_TEAM_POLICY_SECTION 必须同步，'
      + '否则调度模式的提示词里会叠加一份官方 Team Lead 方法论（并且静默多花钱）';
  }
  return true;
});

// 10) 本插件的角色表真值只有一处（lib/roster.js）。这里**不再写死一份角色 id 副本**：
// 旧版本写死 7 个 id 且只做 ⊆ 比较，roster 扩编时它永不报警；同时 client.js 的
// 「7 个角色」文案也没人管。现在改成两条真检查：
//   * client.js / locale / preset / package.json 里出现的「N 个角色 / N 类队员」必须等于真实角色数；
//   * client.js 里不许出现任何角色 id 字面量（角色表必须由宿主 get 返回）。
// 需要真值 → 走动态 import（本脚本是 CJS，lib/*.js 是 ESM），见文件尾的 12) 段。
const clientJs = readFileOr(path.join(PLUGIN_DIR, 'lib', 'client.js'));

// 10b) package.json 的 exports 必须覆盖三条独立解析路径。
// 缺 "." → host 行起不来；缺 "./client" → client-modules 硬抛「declares dsh.client but exports no
// "./client" bundle」；缺 "./preset" → preset 行 import 失败，整份 dispatch-mode preset 变 broken。
check('package.json exports 覆盖 "." / "./client" / "./preset"', () => {
  const manifest = path.join(PLUGIN_DIR, 'package.json');
  if (!fs.existsSync(manifest)) return '读不到 package.json';
  const pkg = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  const exportsMap = pkg.exports;
  if (exportsMap === void 0 || typeof exportsMap !== 'object') return 'package.json 没有 exports 映射';
  const missing = ['.', './client', './preset'].filter((key) => exportsMap[key] === void 0);
  return missing.length === 0 ? true : `exports 缺：${missing.join(', ')}（会导致对应的插件行/浏览器半静默失效）`;
});

// 10c) 我们 patch 里对官方 agent-team 行的 config 覆盖。
//
// ── 2026-11-15 rc.3 改判：只许写 maxTasks，**五个字段全在**这条旧判据已经变成有害的 ──
// rc.2：那 5 个字段都能写，且「整段替换」的语义要求写全。
// rc.3：TeamService 构造函数**主动拒绝** maxMembers / maxMessageBytes / disposalTimeoutMs
//       （dsh-agent-team/src/index.ts:34-35、:62-69；编译产物 lib/index.js:697-701、:753），
//       而 schemastery 非 strict 模式**不剥未知键**（lib/index.mjs:512-527 的 merge()），
//       所以写进去 = 构造即抛 TEAM_INVALID_CONFIG = 域服务不注册 = 输入框团队开关消失。
//       旧判据逼着人「写全 5 个字段」，恰恰就是在逼人把 DSH 弄坏。
// 现在双向都钉：maxTasks 必须在，那三个被拒的键**必须在**。
check('agent-team 行 config 只写 rc.3 允许的键（多写会让域服务构造即抛错）', () => {
  const patch = readFileOr(path.join(PLUGIN_DIR, 'cordis.patch.yml'));
  if (patch === '') return '读不到 cordis.patch.yml';
  const block = patch.split(/\n- id: agent-team\s*\n/)[1];
  if (block === void 0) return 'cordis.patch.yml 里没有 `- id: agent-team` 的 config 覆盖（capacity 会退回官方值）';
  const tail = block.split(/\n- (?:id|insert):/)[0];
  const missing = ['maxTasks'].filter((field) => !tail.includes(`${field}:`));
  if (missing.length > 0) return `config 覆盖缺字段：${missing.join(', ')}`;
  // 反向闸门（这条比上面重要）：rc.3 已删除的键一次都不许出现。
  const banned = ['maxMembers', 'maxMessageBytes', 'disposalTimeoutMs', 'maxPendingMessagesPerMember']
    .filter((field) => new RegExp('^\\s+' + field + ':\\s*\\d+', 'mu').test(tail));
  if (banned.length > 0) {
    return `config 里写了 rc.3 已删除的键：${banned.join(', ')} —— 构造函数会直接抛 TEAM_INVALID_CONFIG，`
      + '域服务不注册，输入框的「启用智能体团队协作」开关会消失';
  }
  return true;
});

// 10c-2) 容量覆盖必须**同时**在 profile 自己的 patch 层里。
// 这是 2026-09-28 的 P0：官方 insert 的默认 maxMembers=8 把我们 bundle patch 里那份顶掉了，
// 而官方 roster 的 maxMembers 是**历史累计**（队员名永不复用）——12 个角色各叫一次就废了。
// profile 的 cordis.patch.yml 在所有 bundle 层之后应用（dsh-app-boot 的 readProfilePatches），
// 所以那一层是唯一顺序无关的落点。修法：tools/repair.cjs --apply。
check('profile 层 patch 也有 agent-team 容量覆盖，且与本包一致（顺序无关的生效路径）', () => {
  const profilePatchPath = path.join(PROFILE_DIR, 'cordis.patch.yml');
  if (!fs.existsSync(profilePatchPath)) {
    return `读不到 ${profilePatchPath}：容量覆盖没有生效落点（跑 tools/repair.cjs --apply 补齐）`;
  }
  const text = fs.readFileSync(profilePatchPath, 'utf8');
  const block = text.split(/\n- id: agent-team\s*\n/)[1];
  if (block === void 0) {
    return 'profile 的 cordis.patch.yml 里没有 `- id: agent-team` 覆盖：maxMembers 会退回官方默认 8，'
      + '12 个角色各叫一次之后团队再也派不出人 —— 跑 tools/repair.cjs --apply';
  }
  const tail = block.split(/\n- (?:id|insert):/)[0];
  // rc.3：以 maxTasks 为「两份真值一致」的比对键（maxMembers 已被官方删除，见 10c）。
  const profileValue = Number((/maxTasks:\s*(\d+)/u.exec(tail) ?? [])[1] ?? 0);
  const ourValue = Number((/maxTasks:\s*(\d+)/u.exec(oursPatch) ?? [])[1] ?? 0);
  if (profileValue !== ourValue) {
    return `profile 层 maxTasks=${profileValue} 与本包 ${ourValue} 不一致：两份真值会各飘各的（改一处忘另一处）`;
  }
  if (profileValue < 1) return `profile 层 maxTasks=${profileValue} 非法`;
  // 反向闸门：profile 层同样不许写 rc.3 已删除的键（它比 bundle 层更靠后、更"生效"）。
  const banned = ['maxMembers', 'maxMessageBytes', 'disposalTimeoutMs', 'maxPendingMessagesPerMember']
    .filter((field) => new RegExp('^\\s+' + field + ':\\s*\\d+', 'mu').test(tail));
  if (banned.length > 0) {
    return `profile 层写了 rc.3 已删除的键：${banned.join(', ')} —— 构造即抛 TEAM_INVALID_CONFIG，团队开关会消失`;
  }
  return true;
});

// 10d) 硬前置：agentTeams 域服务必须真的会被挂上。
//
// ── 2026-11-15 rc.3 改判 ────────────────────────────────────────────────────
// rc.2：这条要求 profile 里选中 @deepseek-ai/dsh-experimental-agent-team-profile。
// rc.3：那个 bundle 已被官方删除，`agent-team` / `tool-agent-team` 两行搬进 **dsh-base**。
//       于是判据从「某个可选 bundle 是否被选中」变成「**基线层是否在 bundles 里**」——
//       基线永远在（它是任何 profile 的第一层），所以这条现在钉的是：
//         * @deepseek-ai/dsh-base 在 bundles 里（否则 agentTeams 根本没地方来）
//         * @deepseek-ai/dsh-web-app 在 bundles 里（ui-agent-team = 输入框团队开关）
//       同时**不许**再把已删除的 agent-team-profile 写回 bundles（写了也解析不到）。
check('硬前置：提供 agentTeams 的基线层仍被 profile 选中', () => {
  const pkgPath = path.join(PROFILE_DIR, 'package.json');
  if (!fs.existsSync(pkgPath)) return `读不到 ${pkgPath}`;
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const bundles = pkg?.dsh?.profile?.bundles;
  if (!Array.isArray(bundles)) return 'profile package.json 没有 dsh.profile.bundles';
  // rc.3 起 agent-team / tool-agent-team 由 base 层 insert；ui-agent-team 由 web-app 层 insert。
  const missing = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'].filter((name) => !bundles.includes(name));
  if (missing.length > 0) {
    return `这些基线层不在 bundles 里：${missing.join('、')} —— agentTeams 域服务 / 输入框团队开关都会消失`;
  }
  if (bundles.includes('@deepseek-ai/dsh-experimental-agent-team-profile')) {
    return 'profile 的 bundles 里还留着已删除的 @deepseek-ai/dsh-experimental-agent-team-profile'
      + '（rc.3 已把三行拆进 base/web-app）—— 这一行解析不到，会让启动时报一个假故障';
  }
  return true;
});

// 10f) dsh-ops 原生链接（2026-10-15 改版：不再内嵌，两插件各自启用）。
// 本包侧的静态事实（cordis.patch.yml 不得再有自带 ops 行）+ profile 侧的挂载事实
// （四行 disabled:false）+ 装机 dsh-ops 侧的实现事实（工具前缀/注册点/PTC 门已放宽）。
// bundle 层顺序不可靠（谁在前取决于用户启用顺序），profile 层是唯一顺序无关的落点。
check('dsh-ops 原生链接：本包无自带 ops 行 + profile 四行 disabled:false', () => {
  const oursPatch = fs.readFileSync(path.join(PLUGIN_DIR, 'cordis.patch.yml'), 'utf8');
  if (/^\s*-\s*id:\s*ops-file\s*$/m.test(oursPatch)) {
    return '本包 cordis.patch.yml 又出现了自带的 ops-file 行：2026-10-15 已按用户要求删除内嵌，' +
          + 'ops_* 的唯一来源是独立 dsh-ops 插件（留着这行会与它的 dsh-ops-file 行重复注册 ops_*）。';
  }
  // ── 2026-11-15：dsh-ops **没装**时不适用，不当失败 ─────────────────────────
  // 这一整条闸门判的是「装了 dsh-ops 之后，两边的挂载点对齐没有」。用户 2026-11-15
  // 升 rc.3 时把 dsh-ops 一起移除（profile 的 bundles 与 node_modules 里都已没有它），
  // 于是 profile 层那四行不存在是**正确状态**，不是缺陷 —— 旧判据却把它报成红。
  // 判据：本包自己**不许**带 ops 行（上面那条，已经拦住），
  //       而 dsh-ops 本身没装时直接 PASS 并说明。
  let opsInstalled = false;
  try {
    // 装没装看 profile 的 node_modules 里有没有这个包（与 lib/ops-adapter.js 的检测同源）。
    opsInstalled = fs.existsSync(path.join(PROFILE_DIR, 'node_modules', 'dsh-ops'))
      || fs.existsSync(path.join(PROFILE_DIR, 'node_modules', '@deepseek-ai', 'dsh-ops'));
  } catch {
    opsInstalled = false;
  }
  if (!opsInstalled) return true; // 没装 dsh-ops：本包零影响，这条不适用
  const profilePatchPath = path.join(PROFILE_DIR, 'cordis.patch.yml');
  if (!fs.existsSync(profilePatchPath)) return `读不到 ${profilePatchPath}：无法验证四组件的启用状态`;
  // 判据复用 tools/ops-enable.cjs 的 plan()（同一份真值，不在这里重写一遍正则 ——
  // 两处各写一份就会各自漂，那是本仓库反复栽过的坑）。plan 报"要翻转/要补行"= 不健康。
  const { plan, splitRows, legacyRowsStillInserted } = require('./ops-enable.cjs');
  // 2026-10-29：先问清「这四行还是不是开关的载体」。
  // dsh-ops 0.5.0 起它自己的 bundle patch 不再 insert dsh-ops-shell/file/background/ptc，
  // 改成 mode 行族 —— profile 里那四行于是只是**没有目标的孤儿覆盖**，patch 找不到目标
  // 只 warn 并跳过。此时下面那些「四行齐不齐」的判据全是空转（会假绿灯），
  // 真正该看的是 loader 里挂了哪些 mode 行（由 lib/ops-adapter.js 的 OPS_MODE_ROWS 采集）。
  const legacyRows = legacyRowsStillInserted();
  const planResult = plan(fs.readFileSync(profilePatchPath, 'utf8'));
  if (planResult.flipped.length > 0) {
    return 'profile 层这些行仍是 disabled: true：' + planResult.flipped.join(', ')
      + ' —— 组件不会挂载（交付要求四组件全开）。修法：node tools/ops-enable.cjs 然后重启 DSH。';
  }
  if (planResult.appended.length > 0) {
    return 'profile 层缺这些行：' + planResult.appended.join(', ')
      + ' —— 会退回 dsh-ops 自带默认（background/ptc 是关的）。修法：node tools/ops-enable.cjs 然后重启 DSH。';
  }
  // 逐键不齐也算不健康：plan() 会把已有行的 config 与 ROWS 对齐（publishBashTool /
  // extraGuidance / bashPath / 迁移标记）。漏掉这一条就会出现「ROWS 改了、真 profile 没跟上、
  // 而 drift 仍报绿」—— 本仓库 2026-10-16 真的这样假绿灯过一次（ops-enable --check 说齐备，
  // 实际 shell 行还停在 publishBashTool: false）。
  if (planResult.patched.length > 0) {
    return 'profile 层这些行的 config 与本包期望不一致（plan 会补齐）：' + planResult.patched.join(', ')
      + '。修法：node tools/ops-enable.cjs 然后重启 DSH。';
  }
  // 迁移标记（P1，2026-10-15 实测）：dsh-ops 的 updatedConfig()（lib/config-updates.js:9-14）会把
  // 「没有 configUpdateVersion 且 allowSystemShellFallback: true」的行改成 false 并**写回 profile**
  // （mountConfigUpdates 里的 entry.parent.tree.write()）。而 background 那四个 job 工具的发布门
  // 正好要这个 true（lib/tools.js:311-316）—— 不声明标记 = 首次启动就被静默关掉。
  // 行块切分复用 ops-enable 的 splitRows()（同一份真值，且这里刻意不新写正则：往测试里塞
  // 带反斜杠的正则会被多层转义吃掉，本仓库已为此返工两次）。
  const profileLines = fs.readFileSync(profilePatchPath, 'utf8').split(String.fromCharCode(10));
  const blockOf = (id) => {
    const hit = splitRows(profileLines).find((row) => row.id === id);
    return hit === undefined ? null : profileLines.slice(hit.start, hit.end + 1).join(String.fromCharCode(10));
  };
  // 2026-10-21：迁移版本号从装机 dsh-ops 读，不再写死 1（0.3.2 已是 2）。
  // 原来的 `block.indexOf('configUpdateVersion: 1')` 会在上游升到 2 之后**误报**，
  // 而按它的提示去「修」正好会把已经迁好的配置降级 —— 判据本身在制造事故。
  // background 也不该带标记：0.3.2 的 config-updates.js:22 明写它「needs no migration」。
  const { MARKER: expectedMarker } = require('./ops-enable.cjs');
  if (typeof expectedMarker !== 'string' || expectedMarker === '') {
    return '读不到装机 dsh-ops 的 CONFIG_UPDATE_VERSION：无法判断 profile 的迁移标记是否齐备'
      + '（ops-enable.cjs 也读不到时会拒绝改配置）。先确认 dsh-ops 装好了。';
  }
  // 上述「四行的 config 齐不齐 / 迁移标记 / bashPath」判据只在**四行仍是开关载体**时有意义。
  // 0.5.0 起上游不再 insert 它们（见 legacyRowsStillInserted 的注释）：此时让这些判据继续
  // 全绿就是假绿灯 —— 用户会以为「照 --check 提示维护这四行」等于 ops 配好了。
  if (legacyRows === false) {
    const adapter = require('../lib/ops-adapter.js');
    if (!Array.isArray(adapter.OPS_MODE_ROWS) || adapter.OPS_MODE_ROWS.length === 0) {
      return '装机 dsh-ops 已不再 insert 遗留四行，而 lib/ops-adapter.js 没有 OPS_MODE_ROWS —— '
        + '能力盘点会把「五个 mode 行全在挂载」报成「一个组件都没挂」（假故障 + 队员丢 ops 指引）。';
    }
    const patchText = fs.readFileSync(path.join(PROFILE_DIR, 'node_modules', 'dsh-ops', 'cordis.patch.yml'), 'utf8');
    const expectedModeIds = [...patchText.matchAll(/^\s*-\s*id:\s*(dsh-ops-mode-\S+|dsh-ops-discovery)\s*$/gmu)].map((m) => m[1]);
    const missingMode = expectedModeIds.filter((id) => !adapter.OPS_MODE_ROWS.some((row) => row.id === id));
    if (missingMode.length > 0) {
      return 'dsh-ops 的 bundle patch 会 insert 这些 mode 行，而 OPS_MODE_ROWS 里没有：' + missingMode.join('、')
        + ' —— 能力盘点会漏报该组件。';
    }
    return true;
  }
  for (const id of ['dsh-ops-shell', 'dsh-ops-file']) {
    const block = blockOf(id);
    if (block === null) return 'profile 里没有 ' + id + ' 行（上面的 plan 判据没抓到？）';
    if (block.indexOf(expectedMarker.trim()) < 0) {
      return 'profile 的 ' + id + ' 行缺迁移标记（期望 `' + expectedMarker.trim() + '`）—— '
        + 'dsh-ops 的配置迁移会改写这一行。修法：node tools/ops-enable.cjs 后重启 DSH。';
    }
  }
  {
    const bg = blockOf('dsh-ops-background');
    if (bg !== null && bg.indexOf('configUpdateVersion') >= 0) {
      return 'profile 的 dsh-ops-background 行带了 configUpdateVersion —— dsh-ops 0.3.2 已移除该组件'
        + '（config-updates.js:22「no-op stub that reads no config, so it needs no migration」），'
        + '那个数字在上游没有任何语义，只会让 --check 报假缺失。修法：node tools/ops-enable.cjs。';
    }
  }
  // bashPath（条件闸门）：没有 Git bash 的机器不该误报，但写了就必须存在 ——
  // 一个指向不存在文件的 bashPath 比没有更糟（ops 会直接 available:false，四个 job 工具消失）。
  {
    const { detectBash } = require('./ops-enable.cjs');
    const found = detectBash();
    const bgBlock = blockOf('dsh-ops-background');
    const declared = /bashPath:\s*(\S.*)$/m.exec(bgBlock);
    if (found !== null && declared === null) {
      return '本机探测到可用 bash（' + found + '）但 profile 的 dsh-ops-background 行没有 bashPath：'
        + 'PATH 兜底会选中 WindowsApps 的 WSL 启动器（dsh-ops 只排除 System32 那个，lib/shells.js:481-487），'
        + 'FastCtx 实测拒绝执行。修法：node tools/ops-enable.cjs 后重启 DSH。';
    }
    if (declared !== null) {
      const raw = declared[1].trim().replace(/^["']|["']$/g, '');
      if (!fs.existsSync(raw)) {
        return 'profile 的 dsh-ops-background 行写了 bashPath 但那个文件不存在：' + raw
          + ' —— ops 会解析成 available:false，四个 job 工具全部消失。删掉这一行或改成真实路径，然后重启。';
      }
    }
  }

  if (blockOf('dsh-ops-background').indexOf('allowSystemShellFallback: true') < 0) {
    return 'profile 的 dsh-ops-background 行没有 allowSystemShellFallback: true —— 它的发布门要 bash 可解析'
      + '（dsh-ops lib/tools.js:311-316），本机没装 @dsh-ops/bash-win32-x64，缺这一条那四个 job 工具一个都不出。';
  }
  const ptcBlock = blockOf('dsh-ops-ptc');
  if (ptcBlock !== null && ptcBlock.indexOf('configUpdateVersion') >= 0) {
    return 'profile 的 dsh-ops-ptc 行带了 configUpdateVersion —— resolvePtcConfig 只认 binaryPath/required，'
      + '多给键会抛 Unknown PTC config key、整行挂载失败（本机实测：ptcRejectsMarker）。';
  }
  // 本包不得再依赖 vendor：目录与 exports 子路径都必须不存在。
  if (fs.existsSync(path.join(PLUGIN_DIR, 'vendor'))) return 'vendor/ 目录又出现了：内嵌 ops 已按用户要求删除';
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN_DIR, 'package.json'), 'utf8'));
  if (pkg.exports?.['./ops-file'] !== undefined) return 'package.json 又出现了 ./ops-file 导出（vendor 入口）';
  return true;
});

/**
 * 从**装机的 dsh-ops** 里读一个原始名清单（如 FILE_TOOLS / PTC_TOOLS）。
 *
 * 为什么要按模块而不是正则：0.5.0 把目录搬去了 lib/capabilities/registry.js，
 * lib/policy.js 只剩 re-export。正则抓不到时报出来的是「我们找错了文件」，不是「官方改了」——
 * 2026-10-29 这条就是这样红了一整天。按模块解析后，名单搬家不再产生假红。
 *
 * 顺序：先 require（Node 22+ 可直接 require ESM；本机实测通过），
 * 失败再退回「在 policy.js 与 registry.js 里做文本解析」，最后才判 FAIL。
 * @param root - dsh-ops 包根。
 * @param name - 导出的常量名。
 * @returns {string[]|null} 原始名清单；两路都拿不到时 null。
 */
function resolveOpsNameList(root, name) {
  const candidates = [path.join(root, 'lib', 'policy.js'), path.join(root, 'lib', 'capabilities', 'registry.js')];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const loaded = require(file);
      const value = loaded?.[name];
      if (Array.isArray(value)) return value.map((item) => String(item));
    } catch { /* 退回文本解析 */ }
  }
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    // 老版本写法：`export const FILE_TOOLS = Object.freeze(['a','b'])`。
    // 0.5.0 写法是 map 出来的（`FILE_CAPABILITIES.map(…)`），文本解析拿不到 —— 那一路靠上面的 require。
    const match = new RegExp(name + ' = Object\\.freeze\\(\\[([^\\]]*)\\]\\)', 'u').exec(text);
    if (match === null) continue;
    return match[1].split(',').map((part) => part.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
  }
  return null;
}

/**
 * 在 dsh-ops 的整棵 lib/ 里找出**每一个**「呈现档判定点」。
 *
 * 为什么按内容找而不是按路径读：0.5.2 把实现从 lib/ptc/index.js 搬到了
 * lib/publication/presentation.js，旧判据（读固定路径）当场假红。内容在哪，判据就在哪。
 *
 * 为什么返回**每一处**而不是每个文件：0.5.2 里同一个判定有 4 份拷贝
 * （publication/presentation.js、publication/ptc.js、publication/result-admission.js、
 * integration/diagnostics.js）。只核一处等于没核 —— 改掉其中一处，其余三处照样让判据变绿。
 * 变异测试（把 === 1 改成 >= 1 / 把 run_code 改名 / 去掉段非空）三发三中全绿，
 * 就是被「任意一处合规即 PASS」这个写法打穿的。
 */
function findPtcGateSites(opsRoot) {
  const libDir = path.join(opsRoot, 'lib');
  if (!fs.existsSync(libDir)) return [];
  const sites = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        walk(abs);
        continue;
      }
      if (!/\.(?:js|mjs|cjs)$/u.test(entry.name)) continue;
      let text;
      try {
        if (fs.statSync(abs).size > 2 * 1024 * 1024) continue;
        text = fs.readFileSync(abs, 'utf8');
      } catch { continue; }
      // 不做任何**文件级字符串过滤**。这是两轮变异测试换来的教训：
      //   · 拿 run_code 当过滤器 → M2（执行器改名）让整文件消失，静默放行；
      //   · 改拿 tools:ptc-only 当过滤器 → M4（段改名）同样让整文件消失，静默放行。
      // 「改掉锚点 ⇒ 锚点消失 ⇒ 文件跳过 ⇒ 报绿」是这类判据的通用死法。
      // 现在按**结构**识别（见下），没有锚点可被打掉。
      const rel = path.relative(opsRoot, abs).split(path.sep).join('/');
      // 每个 `.tools.length <op> N` 比较点就是一个独立的判定点，逐个取上下文窗口核验。
      const siteRe = /\.tools\.length\s*(?:[!=]==|>=|<=|>|<)\s*\d+/gu;
      let match;
      while ((match = siteRe.exec(text)) !== null) {
        const line = text.slice(0, match.index).split('\n').length;
        // 只向前取：这些判定都是单条 `return A && B && C` 表达式，要件全在同一句里。
        // 取反向窗口会把同文件里**相邻的另一个判定**（如 isNativePresentation 只看段落）
        // 一起圈进来，于是 M4（把 ptc-only 段改名）被邻居的字面量救活 —— 变异测试抓到过。
        const from = match.index;
        const to = Math.min(text.length, match.index + 400);
        const window = text.slice(from, to);
        // 「呈现档判定」的结构特征：既看工具数组长度，又看 system prompt 的 sections。
        // 仅单独查段落的地方（如 official-tool-hiding.js:226 判断 collapsed 态）没有
        // .tools.length 比较点，天然不入选 —— 不需要靠某个字面量来排除。
        if (!window.includes('.sections')) continue;
        sites.push({ rel: rel + ':' + line, text: window });
      }
    }
  };
  walk(libDir);
  return sites;
}

/** 给人工重核时一个「上次它长在哪」的提示，不参与判定。 */
function relativeGateHint(opsRoot) {
  const likely = ['lib/publication/presentation.js', 'lib/ptc/index.js', 'lib/publication/ptc.js'];
  const hit = likely.find((rel) => fs.existsSync(path.join(opsRoot, rel)));
  return hit ?? 'lib/ 下同时提到 run_code 与 tools:ptc-only 的文件';
}

/**
 * 呈现档判定的**语义三要件**（缺一个，「预设 ptc + 关批量 = 拿到 ops_batch」就不成立）。
 *
 * 只看语义、不看排版：0.5.0 把同一句拆成多行、`Array.isArray()` 换成裸比较、
 * `section.text.trim() !== ''` 换成 `Boolean(section.text.trim())` —— 这些都不该红。
 */
function checkPtcGateShape(text) {
  const compact = text.replace(/\s+/gu, ' ');
  const hasExactlyOne = /\.tools\.length\s*[!=]==\s*1\b/u.test(compact);
  // 比较必须**连到 run_code 这个操作数上**：只查「窗口里出现过 run_code 字样」不够。
  const hasRunCodeName = /\.name\s*[!=]==\s*['"]run_code['"]/u.test(compact);
  const hasPtcOnlySection = /['"]tools:ptc-only['"]/u.test(compact);
  const hasNonEmptyText = /\btext\.trim\(\)/u.test(compact);
  const missing = [];
  if (!hasExactlyOne) missing.push('工具数组不要求恰好 1 个（.tools.length === 1）');
  if (!hasRunCodeName) missing.push('那一个不要求叫 run_code（.name === \'run_code\'）');
  if (!hasPtcOnlySection) missing.push('不再判定 tools:ptc-only 段');
  if (!hasNonEmptyText) missing.push('不再要求该段文本非空（text.trim()）');
  if (missing.length === 0) return { ok: true };
  return { ok: false, reason: '缺 ' + missing.join('、') };
}

// 10g) 装机 dsh-ops 的实现事实：工具前缀与注册点没改名 + PTC 门已放宽到 ptc+both。
// 这一条把「别人下载本插件后能不能用 ops」的前提钉住：ops 一旦升级，判据可能变化。
check('装机 dsh-ops 的 ops_* 口径与 PTC 呈现档门（适配层的依赖面）', () => {
  const { createRequire } = require('node:module');
  let pkgJson;
  try {
    pkgJson = createRequire(path.join(PROFILE_DIR, 'package.json')).resolve('dsh-ops/package.json');
  } catch {
    return true; // 没装 dsh-ops：本包不依赖它，适配层自动静默，无需报失败。
  }
  const root = path.dirname(pkgJson);
  const version = JSON.parse(fs.readFileSync(pkgJson, 'utf8')).version ?? '?';
  const policy = fs.readFileSync(path.join(root, 'lib', 'policy.js'), 'utf8');
  if (!/export const TOOL_PREFIX = 'ops_'/.test(policy)) return `dsh-ops ${version} 的 TOOL_PREFIX 变了：lib/ops-adapter.js 的 OPS_TOOL_NAMES 需要逐名重核`;
  // 2026-10-21：判据从「背一整行字面量」改成「把装机那份的名单解析出来、逐名比对」。
  // 起因是真机抓到的一处**报表缺陷**：ops 0.3.2 的 FILE_TOOLS 已经是 11 个，
  // 而 lib/ops-adapter.js 的 OPS_TOOL_NAMES 还停着 0.3.0 的四个 —— 七个真在跑的工具
  // 从来没进过能力盘点。逐字面量比对只能发现「官方改了」，发现不了「我们少列了」。
  // 2026-10-29：dsh-ops **0.5.0** 把目录搬进了 lib/capabilities/registry.js，
  // lib/policy.js 只剩一行 re-export（`export { FILE_TOOLS, … } from './capabilities/registry.js'`），
  // 旧正则在这里抓不到任何东西 —— 它不是在报「官方改了」，是在报「我们找错了文件」。
  // 判据改成：**按模块真值解析**（可 require 就 require，拿不到再退回文本解析），
  // 这样「名单搬去别处」不再产生假红，而「名单内容真的变了」照样抓得住。
  const fileTools = resolveOpsNameList(root, 'FILE_TOOLS');
  const adapter = require('../lib/ops-adapter.js');
  const expected = fileTools.map((raw) => 'ops_' + raw);
  const missing = expected.filter((name) => !adapter.OPS_TOOL_NAMES.includes(name));
  if (missing.length > 0) {
    return 'dsh-ops ' + version + ' 会发布、但本包 OPS_TOOL_NAMES 里没有的工具：' + missing.join('、')
      + ' —— 能力盘点会少报（用户在插件页/诊断里看到的比实际少）';
  }
  // background 组件在 0.3.2 被**整体移除**了（README:96；lib/components/background/index.js 只剩一个
  // 只 warn 一次的空壳，不再发布任何工具）。所以这里不再要求 BACKGROUND_TOOLS 存在，而是分两种情况：
  //   * 新版没有它 → 必须被 OPS_REMOVED_COMPONENTS 收录（否则能力盘点会把它当成「应当在位」而报假缺失）；
  //   * 老版本还有它 → 逐个名字都必须在 OPS_TOOL_NAMES 里（兼容老版本的名单不能丢）。
  const backgroundMatch = /BACKGROUND_TOOLS = Object\.freeze\(\[([^\]]*)\]\)/u.exec(policy);
  if (backgroundMatch === null) {
    if (!adapter.OPS_REMOVED_COMPONENTS.includes('background')) {
      return 'dsh-ops ' + version + ' 已经没有 BACKGROUND_TOOLS（background 组件被移除），但 lib/ops-adapter.js 的'
        + ' OPS_REMOVED_COMPONENTS 里没有 background —— 能力盘点会把它的四个工具当成「应当在位」，报出假缺失';
    }
    const stub = path.join(root, 'lib', 'components', 'background', 'index.js');
    if (!fs.existsSync(stub)) return 'dsh-ops ' + version + ' 既没有 BACKGROUND_TOOLS 也没有 background 空壳行 —— 行还在 profile 里，加载会炸';
    if (!fs.readFileSync(stub, 'utf8').includes('was removed')) return 'background 空壳行的说明变了：README/§3.8 里「该组件已移除」的引用要重核';
  } else {
    const backgroundTools = backgroundMatch[1].split(',').map((part) => part.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean);
    const missingBg = backgroundTools.map((raw) => 'ops_' + raw).filter((name) => !adapter.OPS_TOOL_NAMES.includes(name));
    if (missingBg.length > 0) return 'background 组件的工具没进 OPS_TOOL_NAMES：' + missingBg.join('、');
  }
  // 本包**不改 dsh-ops 的源码**（用户 2026-10-15 明令）。这里只核对两件事：
  // ① 装机那份的注册门仍是原版形状（只认纯 ptc）—— 若哪天它变了，本包的
  //    「预设 ptc + 关批量档 = 拿到 ops_batch/ops_result」这条杠杆的说明就要重核；
  // ② 宿主侧的装配段名没漂（本包判断呈现档只用这两个公开段名）。
  // 2026-11-10：判据不再**钉死文件路径**。
  // 0.5.2 把 lib/ptc/index.js 改成了两行 re-export 空壳（`export * from '../publication/ptc.js'`），
  // 实现在 lib/publication/presentation.js 的 activationIsPtc()。门的语义一个字没变，
  // 但按路径读文件的判据当场红 —— 这是**假红**，比不报还坏：真漂移来了没人信。
  //
  // 改成按**结构**在整棵 lib/ 里识别判定点（看 .tools.length 比较 + 同句看 .sections），
  // 再逐个核语义要件。路径随便搬，语义跑不掉。
  // 注意：不能用任何字符串当文件级过滤器 —— 详见图 findPtcGateSites 的注释。
  //
  // 三要件是这条杠杆成立的全部前提，缺一个「预设 ptc + 关批量 = 拿到 ops_batch」就不成立：
  //   ① 工具数组恰好 1 个         ② 那一个叫 run_code         ③ tools:ptc-only 段非空
  const gateSites = findPtcGateSites(root);
  if (gateSites.length === 0) {
    return 'dsh-ops ' + version + ' 的 lib/ 里没有任何文件同时提到 run_code 与 tools:ptc-only：'
      + '呈现档判定可能被整体重写或改名了。本包 INTERFACES §3.8 与 lib/ops-adapter.js 里'
      + '「纯 PTC 档才给 ops_batch/ops_result」的说明需要人工重核（盯 '
      + (relativeGateHint(root)) + '）。';
  }
  // 第一版写成「找到一处合规即 PASS」，变异测试三发三中全绿（4 份拷贝里改的不是被检那份）。
  // 现在要求**每一处都合规** —— 任一处语义漂了，这条杠杆就可能在某条路径上不成立。
  const broken = [];
  for (const site of gateSites) {
    const verdict = checkPtcGateShape(site.text);
    if (verdict.ok !== true) broken.push(site.rel + ' → ' + verdict.reason);
  }
  if (broken.length > 0) {
    return 'dsh-ops ' + version + ' 的 PTC 呈现档判定有 ' + broken.length + '/' + gateSites.length
      + ' 处不再是「恰好一个 run_code + 非空 tools:ptc-only」：' + broken.join('；')
      + '。本包 INTERFACES §3.8 与 lib/ops-adapter.js 里「纯 PTC 档才给 ops_batch/ops_result」的说明需要重核。';
  }
  // 2026-11-07：0.2.2-rc.1 把装配段名从 dsh-tools 挪进了 ptc executor（PtcExecutor.sections：
  // tools:ptc-only / tools:sdk，经 setExecutor 的 effect 注册）—— 判据跟着搬，语义不变。
  const ptcExecutorSrc = asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-executor-ptc/lib/index.js') || '';
  if (ptcExecutorSrc === '') return '读不到 app.asar 里的 dsh-tool-executor-ptc：无法验证呈现档的装配段名';
  if (!/name:\s*"tools:ptc-only"/.test(ptcExecutorSrc) || !/name:\s*"tools:sdk"/.test(ptcExecutorSrc)) {
    return '宿主 PTC executor 的装配段名变了（tools:sdk / tools:ptc-only）：本包按呈现档给的指引与检测判据需要重核';
  }
  return true;
});
// 10e) 依赖解析接线：本包以 link: 安装时 Node 解析到真实路径，需要一个指向
// <dshHome>/profiles/node_modules 的 junction，否则 @deepseek-ai/dsh-tools 在
// **模块加载期**解析失败，host 行无法激活（首次安装实测就是这么失败的）。
check('依赖解析 junction 可用（加载期硬依赖 + 体检脚本的依赖逐个可解析）', () => {
  const junctionPath = path.join(PLUGIN_DIR, 'node_modules');
  let linked = false;
  try {
    linked = fs.lstatSync(junctionPath).isSymbolicLink();
  } catch {
    linked = false;
  }
  if (!linked) {
    return `缺少 ${junctionPath}（应是指向 <dshHome>/profiles/node_modules 的 junction）。` +
      '修法：node tools/repair.cjs --apply';
  }
  const { createRequire } = require('node:module');
  const req = createRequire(path.join(PLUGIN_DIR, 'lib', 'tools.js'));
  // 注意：2026-10-05：以前**只探 dsh-tools 一个包**。结果是「体检全绿」与
  // 「integration-test exit 2」并存——本机实测 cordis 解析不到（junction 目录里没有这条），
  // 而 integration-test 需要五个包。同一条假绿灯在 repair.cjs 里也修了；
  // 下面那条 10e-2 闸门保证两份清单不会各自漂。
  try {
    const resolved = req.resolve('@deepseek-ai/dsh-tools');
    if (!resolved.includes('dsh-tools')) return `解析到了意外路径：${resolved}`;
  } catch (error) {
    return `仍不可解析（${error.code || error.message}）：host 行会在 import 阶段失败`;
  }
  return true;
});

check('体检脚本的依赖清单与本插件的探测清单一致（两份清单不许各自漂）', () => {
  const repairSource = readFileOr(path.join(PLUGIN_DIR, 'tools', 'repair.cjs'));
  const integrationSource = readFileOr(path.join(PLUGIN_DIR, 'tools', 'integration-test.cjs'));
  if (repairSource === '' || integrationSource === '') return '读不到 repair.cjs 或 integration-test.cjs';
  const probes = new Set([...repairSource.matchAll(/\{ name: '(@deepseek-ai\/[a-z0-9-]+)', hard: (true|false) \}/gu)].map((m) => m[1]));
  if (probes.size === 0) return 'repair.cjs 里找不到 DEPENDENCY_PROBES 清单（形状变了？）';
  const needed = new Set([...integrationSource.matchAll(/from '(@deepseek-ai\/[a-z0-9-]+)'/gu)].map((m) => m[1]));
  const missing = [...needed].filter((name) => !probes.has(name));
  if (missing.length > 0) {
    return `integration-test.cjs 依赖但这些包不在体检探测清单里：${missing.join(', ')}`
      + ' —— 探测清单漏了包，体检就会再次出现「这边报 OK、那边 exit 2」的假绿灯';
  }
  return true;
});

// 10f) 本插件对官方包的使用面：@deepseek-ai/dsh-tools 的 defineTool 仍导出。
// 旧版本只判「文件在不在」——官方删掉这个导出它照样 PASS，等于一条假绿灯。
const HOST_TOOLS_INDEX = 'dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js';
check('@deepseek-ai/dsh-tools 仍导出 defineTool', () => {
  const source = asar.read(HOST_TOOLS_INDEX);
  if (source === void 0) return 'dsh-tools 包不在安装闭包里';
  // P2-19④：裸 /defineTool/ 连「只有注释里提到」都算过。要求看到**定义**形状
  // （function defineTool / const defineTool =）或 **export 块里有它**，二者满足其一。
  const declared = /function defineTool\b/u.test(source) || /const defineTool\b/u.test(source);
  const exported = /export \{[^}]*\bdefineTool\b[^}]*\}/u.test(source);
  if (!declared && !exported) {
    return 'defineTool 的定义/导出都找不到了 —— lib/tools.js 的静态 import 会拿到 undefined，九个工具全部注册失败';
  }
  return true;
});

// 10f-1) 形状兼容（2026-09-28 桌面端升到 0.2.0-rc.1 后加）。
// 真实情况：我们调用的是 **junction 那份旧实现**（本机实测 0.1.5-rc.2）来编译工具对象，
// 再把编译结果交给 **宿主 0.2.0-rc.1** 的注册表。两份 defineTool 唯一差异是加法
// （0.2.0 多了 projectContent / deferLoading），所以今天不丢功能；但这条耦合是**静默**的：
// 官方哪天改掉我们依赖的字段（parameters / output.render / execute 形状），
// 旧实现会照样编译出一份新宿主不认的对象，而加载期没有任何报错。
// 这里把我们依赖的字段逐个在**两份源码**里都对一遍。
const DEFINE_TOOL_ANCHORS = [
  'name: options.name',
  'parameters,',
  'output: {',
  'render(args, value)',
  'async execute(args, exec)',
  'parameterSchemaSpecToJsonSchema(options.parameters)',
  'valueSchemaSpecToJsonSchema(options.output.schema)',
  'new ToolArgsError(violations)',
];
check('defineTool 依赖字段在 junction 那份与宿主那份里都还在（跨版本耦合闸门）', () => {
  const host = asar.read(HOST_TOOLS_INDEX);
  if (host === void 0) return 'dsh-tools 包不在安装闭包里';
  let local = '';
  try {
    const { createRequire } = require('node:module');
    local = fs.readFileSync(createRequire(path.join(PLUGIN_DIR, 'lib', 'tools.js')).resolve('@deepseek-ai/dsh-tools'), 'utf8');
  } catch (error) {
    return `读不到 junction 那份 dsh-tools（${error && error.code ? error.code : 'unknown'}）—— 安装期 junction 坏了，host 行会在 import 阶段失败`;
  }
  const missedHost = DEFINE_TOOL_ANCHORS.filter((anchor) => !host.includes(anchor));
  if (missedHost.length > 0) {
    return `宿主那份 defineTool 少了我们依赖的形状：${missedHost.join(' | ')} —— `
      + '必须重读官方实现并同步 lib/tools.js（旧实现编译出的工具对象会被新宿主误读）';
  }
  const missedLocal = DEFINE_TOOL_ANCHORS.filter((anchor) => !local.includes(anchor));
  if (missedLocal.length > 0) {
    return `junction 那份 defineTool 少了：${missedLocal.join(' | ')} —— 工具对象形状与预期不符`;
  }
  return true;
});

// 10f-3) 配置页定位 DSH 主目录靠 `settings.prepareDocument()`：0.2.0 里它还在
// （dsh-settings/lib/index.js 的 prepareDocument + documentPath）。它一旦消失，
// resolveDshHome 会退回环境变量/家目录探测 —— 能跑，但配置文件可能落到意料之外的目录。
check('dsh-settings 仍有 prepareDocument()/documentPath（DSH 主目录定位的前提）', () => {
  const source = asar.read('dsh/node_modules/@deepseek-ai/dsh-settings/lib/index.js');
  if (source === void 0) return 'dsh-settings 包不在安装闭包里';
  const missing = ['prepareDocument', 'documentPath'].filter((name) => !source.includes(name));
  return missing.length === 0
    ? true
    : `dsh-settings 缺：${missing.join(', ')} —— lib/runtime.js 的 locateDshHome 需要改走别的定位方式`;
});

// 10f-2) 队员能力面收窄依赖 `ctx.tools.restrict()`。它是**载重依赖**：一旦官方删掉/改语义，
// 队员就会静默恢复成「和目标工具、子代理工具、Lead 专属开关全都有」，而没有任何报错。
// 注意最后那条是**注释金丝雀**：它判的是官方源码里的英文注释原文，不是行为。
// 官方只改措辞（语义没变）也会让这一条 FAIL —— 那不是回归，是提醒「去重读一遍实现」。
check('dsh-tools 仍提供 restrict() 且仍是「只过滤继承面」的语义（末条为注释金丝雀，可能只是措辞变化）', () => {
  const source = asar.read('dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js');
  if (source === void 0) return 'dsh-tools 包不在安装闭包里';
  if (!/restrict\(filter\)/u.test(source)) {
    return 'tools.restrict(filter) 消失 —— 队员的工具收窄会静默失效（TEAMMATE_TOOL_DENY 变成空转）';
  }
  // ── 2026-12-14（0.3.0-rc.1）换锚点：restrictableNames → knownNames ──────────────
  // asar 实读 dsh-tools/lib/index.js:461 `knownNames: [...new Set([...declared.map(…), ...this.names(scope).known])]`。
  // 语义没变（仍是「这个 scope 已知的工具名」），只是名字与拼法变了 —— 旧判据在这里假红。
  // 两代都认，避免把「官方只是改名」误报成「校验消失了」。
  if (!source.includes('restrictableNames') && !source.includes('knownNames')) {
    return 'restrict 的 known-name 校验（restrictableNames / knownNames）都不见了 —— 逐个 try/catch 调用的前提变了，请重新读官方实现';
  }
  // 2026-11-07 金丝雀换羽：0.2.2-rc.1 把注释改写成 "…Restrictions intersect; scoped
  // registrations remain visible."（语义未变：own 层注册仍不受 restrict 影响，restrict(filter)/
  // restrictableNames/view(chainLayers) 实测都在）。官方再改措辞时这里先红。
  // ⚠️ 2026-12-14（0.3.0-rc.1）：官方又把这段注释重写了（旧锚点三句全不在了）。
  // 实读 0.3 的 restrict() 文档："Require a scoped context… a context-global restriction would mask every"
  // 与实现里 `this.layers.effect(this.ctx, layer => layer.restrictions.append(compiled))`
  // —— 语义没变（仍只往**本作用域的继承层**追加限制，own 层注册不受影响）。
  // 新增两个锚点，并且**同时**要求「作用域限定」这条更本质的事实仍在：
  // 少了它才是真的语义变化（全局 restrict 会把 Lead 自己一起摘掉）。
  const scopedOnly = /requires a scoped context/u.test(source) || /context-global restriction would mask/u.test(source);
  if (!scopedOnly) {
    return 'restrict 不再是「只对作用域生效」—— 全局收窄会把 Lead 自己也摘掉，必须重读官方实现';
  }
  if (!/scoped registrations remain visible|A restriction filters what a scope inherits|never what its OWN layer registers|layer\.restrictions\.append/u.test(source)) {
    return 'restrict 的语义注释变了：不再是「过滤继承面、放行本作用域自己的注册」。'
      + '这会让队员工具名单（我们注册在 own layer）+ 收窄名单（继承面）的组合产生非预期结果，必须重读官方实现';
  }
  return true;
});

// ── 10f-4) P1-E 差分：测试依赖（junction）与运行依赖（asar）的承重函数必须等价 ─────────────
// 命题来源：内部验证提案 P1-E。integration-test 跑的是 junction 那份
// （版本透明化里已经写明"不是同一份代码"），而桌面端真正执行的是 asar 里那份。这两份对**承重
// 函数**必须等价——否则 integration 的 PASS 对运行版不成立。
// 口径（诚实边界，照提案原文）：这是**文本差分**，证明"实现没变"，不证明"行为相同"。真正的行为
// 差分需要把两份产物都加载起来跑同一组输入，成本高，本闸门不假装做了它。
// 两份产物的排版不同（junction=完整源码 2 空格缩进，asar=打包产物 tab 缩进），所以比对前必须
// 归一化：去注释、去全部空白。归一化之后仍不一致的差异，必须逐条出现在下面的"已批准差异清单"
// 里 —— 清单是显式的：每一条都要写"为什么两份不同是可接受的"，防止清单变成垃圾桶。
const LOAD_BEARING_FNS = [
  {
    id: 'dsh-tools.restrict',
    asarFile: 'dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
    asarNeedle: 'restrict(filter) {',
    junctionSpecifier: '@deepseek-ai/dsh-tools',
    junctionFile: path.join('lib', 'index.js'),
    junctionNeedle: 'restrict(filter) {',
    why: '承重：队员能力面收窄只靠它；integration-test 的 restrict 断言全部跑在 junction 份上',
  },
  {
    id: 'dsh-system-prompt.assemble',
    asarFile: 'dsh/node_modules/@deepseek-ai/dsh-system-prompt/lib/index.js',
    asarNeedle: 'async assemble(context = {}) {',
    junctionSpecifier: '@deepseek-ai/dsh-system-prompt',
    junctionFile: path.join('lib', 'index.js'),
    junctionNeedle: 'async assemble(context = {}) {',
    why: '承重：队员卡/PLAYBOOK/TEAMMATE_CARD 的注入顺序由它决定；缓存前缀等价性的前提',
  },
];
/** 已批准差异清单：键 = LOAD_BEARING_FNS.id，值 = 为什么两份不同是可接受的（不许留空串） */
const APPROVED_DIFFS = {};
function normalizeForDiff(source) {
  return source
    .replace(/\/\/[^\n]*/g, '')            // 行注释
    .replace(/\/\*[\s\S]*?\*\//g, '')     // 块注释
    .replace(/\s+/g, '');                    // 全部空白
}
/** 从 needle 起切函数体：brace 计数（字符串里可能有花括号，但这两段承重函数没有模板串嵌套，计数法够用且与 functionBodyOf 同级别保守） */
function fnBodyFrom(source, needle) {
  const start = source.indexOf(needle);
  if (start < 0) return '';
  let depth = 0, opened = false, i = start;
  for (; i < source.length; i += 1) {
    if (source[i] === '{') { depth += 1; opened = true; }
    else if (source[i] === '}') {
      depth -= 1;
      if (opened && depth === 0) break;
    }
  }
  return opened && depth === 0 ? source.slice(start, i + 1) : '';
}
/** 读归档内某个包目录的 package.json 版本（读不到返回空串）。 */
function asarVersionOf(entryFile) {
  const m = /^(.*?\/node_modules\/@deepseek-ai\/[^/]+)\//u.exec(entryFile);
  if (m === null) return '';
  const manifest = asar.readJson(m[1] + '/package.json');
  return manifest !== undefined && typeof manifest.version === 'string' ? manifest.version : '';
}
/** 读 junction 侧同名包的版本（读不到返回空串）。 */
function junctionVersionOf(specifier, req) {
  try {
    const manifest = JSON.parse(fs.readFileSync(req.resolve(specifier + '/package.json'), 'utf8'));
    return typeof manifest.version === 'string' ? manifest.version : '';
  } catch {
    return '';
  }
}

check('承重函数差分：同代逐字一致；跨代（junction 与 asar 不同版本）只要求承重方法两份都在（P1-E）', () => {
  const { createRequire } = require('node:module');
  const req = createRequire(path.join(PLUGIN_DIR, 'lib', 'tools.js'));
  const problems = [];
  for (const fn of LOAD_BEARING_FNS) {
    const asarSrc = asar.read(fn.asarFile);
    if (asarSrc === void 0 || asarSrc === '') { problems.push(`${fn.id}: 读不到 asar 侧 ${fn.asarFile}`); continue; }
    let junctionSrc;
    try {
      junctionSrc = fs.readFileSync(req.resolve(fn.junctionSpecifier), 'utf8');
    } catch (error) {
      problems.push(`${fn.id}: 读不到 junction 侧（${error && error.code ? error.code : 'unknown'}）—— 安装期 junction 坏了`);
      continue;
    }
    const asarBody = fnBodyFrom(asarSrc, fn.asarNeedle);
    const junctionBody = fnBodyFrom(junctionSrc, fn.junctionNeedle);
    if (asarBody === '' ) { problems.push(`${fn.id}: asar 侧找不到 ${fn.asarNeedle}（函数签名漂了，本闸门判据要跟着改）`); continue; }
    if (junctionBody === '') { problems.push(`${fn.id}: junction 侧找不到 ${fn.junctionNeedle}`); continue; }
    const a = normalizeForDiff(asarBody);
    const j = normalizeForDiff(junctionBody);
    if (a === j) continue; // 归一化后逐字一致：无需豁免
    // ── 2026-12-14（0.3.0-rc.1）：跨代差异按「导出符号集 + 承重方法」判，不逐字比 ──────────
    // 口径来自审计稿 §7.1 的 C 组处置：junction 份是 npm 全局的 0.2.2-rc.5、asar 份是 0.3.0-rc.1，
    // 两代实现**本来就不该逐字相同** —— 逐字比只会产生一条永远红的噪声，而它想防的是
    // 「同一代里两份被改歪」。所以：版本不同 → 只要求两份都仍有这个承重方法（上面的
    // fnBodyFrom 已经证明了）；版本相同 → 仍逐字比（那才是真的『同代必须一致』）。
    const asarVersion = asarVersionOf(fn.asarFile);
    const junctionVersion = junctionVersionOf(fn.junctionSpecifier, req);
    if (asarVersion !== '' && junctionVersion !== '' && asarVersion !== junctionVersion) continue;
    const approved = APPROVED_DIFFS[fn.id];
    if (typeof approved === 'string' && approved.trim() !== '') continue; // 差异已被批准且写了理由
    problems.push(`${fn.id}: 归一化后两份实现不同，且没有已批准的差异说明。jaaSar 字节=${a.length}/${j.length}。`
      + ` 承重理由：${fn.why}。要么同步 lib/ 的判据，要么在 APPROVED_DIFFS 里写明为什么可接受（不许留空）`);
  }
  return problems.length === 0 ? true : problems.join(' | ');
});

// 10g) 官方 TeamTaskId 仍是恒等函数（我们已按此本地实现，不再 import 官方包）
check('官方 TeamTaskId 仍是恒等函数（本插件本地实现了它）', () => {
  const source = asar.read('dsh/node_modules/@deepseek-ai/dsh-experimental-agent-team/lib/types/types.js') || '';
  if (source === '') return '读不到 dsh-experimental-agent-team/lib/types/types.js';
  if (!/function TeamTaskId\(id\)\s*\{\s*return id;?\s*\}/u.test(source)) {
    return '官方 TeamTaskId 不再是无校验恒等函数 —— 必须改回从 @deepseek-ai/dsh-experimental-agent-team import，' +
      '否则我们的任务 id 品牌化可能与官方语义脱节（见 lib/tools.js 顶部注释）';
  }
  return true;
});

// 10h) 客户端半的**致命不变量**：不得有任何顶层声明。
// 多个 client bundle 会被客户端拼成**一个脚本**执行
// （实测 URL：/plugins/??a/client.js,b/client.js,…）。顶层 `const factory` 会与别的
// bundle 撞名 → `Uncaught SyntaxError: Identifier 'factory' has already been declared`
// → 整个拼合脚本（**含官方 bundle**）一起失败 → 应用无法启动。
// 2026-09-27 真实发生过：我们的 client.js 与 某个第三方插件 的顶层
// `const factory` 撞名，导致 DSH 弹「应用无法启动或已意外停止」。
check('客户端半零顶层声明，且只做一次 load() 注册', () => {
  const source = readFileOr(path.join(PLUGIN_DIR, 'lib', 'client.js'));
  if (source === '') return '读不到 lib/client.js';
  const lines = source.split(/\r?\n/);
  const offenders = [];
  for (const [index, line] of lines.entries()) {
    if (/^(const|let|var|function|class)\s/u.test(line)) offenders.push(`第 ${index + 1} 行：${line.trim().slice(0, 70)}`);
  }
  if (offenders.length > 0) {
    return `发现顶层声明 —— 它会被拼合脚本判为重复标识符，直接让 DSH 无法启动：\n        ${offenders.join('\n        ')}`;
  }
  const loads = source.match(/window\.__ModuleLoader__\.load\(/gu);
  if (loads === null || loads.length !== 1) {
    return `window.__ModuleLoader__.load(...) 出现 ${loads === null ? 0 : loads.length} 次，应恰好 1 次`;
  }
  // 更强的不变量：整份文件除了注释/空行，第一个可执行语句就必须是那次 load()。
  // 顶层声明不一定顶格写（缩进两格的 `const x = 1` 同样在模块作用域），所以「只看第 0 列」
  // 会漏检；改成「load() 之前不许有任何非注释、非空白的行」。
  const loadIndex = lines.findIndex((line) => line.includes('window.__ModuleLoader__.load('));
  for (let index = 0; index < loadIndex; index += 1) {
    const trimmed = lines[index].trim();
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue;
    return `第 ${index + 1} 行在 load() 之前出现了可执行语句 —— 顶层零声明被破坏：${trimmed.slice(0, 70)}`;
  }
  if (!source.includes("id: '@zws/dsh-dispatch-agent-team'")) {
    return '注册 id 必须等于本包 package.json 的 name（client-modules 按解析出的包名建图）';
  }
  return true;
});

// 11) 调度模式 preset 的行是否落后于「极简灰度模式」
const profilePatch = readFileOr(path.join(PROFILE_DIR, 'cordis.patch.yml'));
const ourPresetPatch = readFileOr(path.join(PLUGIN_DIR, 'presets', 'dispatch-mode.patch.yml'));

/**
 * 把一段 preset 的 plugins 列表拆成**有序行签名**：`<id>|<name>|<disabled>`。
 *
 * 为什么不能只比 name 集合（旧版本的写法）：`cordis:group` 在一份 preset 里出现 4 次，
 * 集合只算 1 个 —— 整组删掉也照样 PASS；`disabled` 翻转、行数变化、行顺序变化全都看不见。
 * 这里不求完整 YAML 解析（本脚本不能依赖 js-yaml：junction 缺失时 require 会直接崩），
 * 只取「行身份 + 开关状态」这两件真正决定能力面的事；**config 正文差异不在覆盖范围内**，
 * 这一条限制写进 presets/dispatch-mode.patch.yml 的注释里，不再声称「逐行比对」。
 */
function rowSignatures(text) {
  const rows = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const idMatch = /^(\s*)-\s*id:\s*([A-Za-z0-9._@/-]+)\s*$/u.exec(lines[index]);
    if (idMatch === null) continue;
    const indent = idMatch[1].length;
    let name = '';
    let disabled = false;
    for (let cursor = index + 1; cursor < lines.length; cursor += 1) {
      const line = lines[cursor];
      if (line.trim() === '') continue;
      const lineIndent = line.length - line.trimStart().length;
      // 兄弟行/下一条 patch 条目 → 本行结束
      if (lineIndent <= indent) break;
      // 只认本行自己的键（indent + 2）。嵌套子行（indent + 4 的 `- id:`）有自己的签名，
      // 否则 `delegation` 会被它子行里的 `disabled: true` 误判成 disabled。
      if (lineIndent !== indent + 2) continue;
      const nameMatch = /^name:\s*['"]?([^'"\s]+)['"]?\s*$/u.exec(line.trim());
      if (nameMatch !== null && name === '') name = nameMatch[1];
      if (/^disabled:\s*true\s*$/u.test(line.trim())) disabled = true;
    }
    rows.push({ id: idMatch[2], name, disabled, signature: `${idMatch[2]}|${name}|${disabled ? 'off' : 'on'}` });
  }
  return rows;
}

/** preset 声明行本身（`- id: preset-*`）不是能力行：它的 id/name/order 本来就该不同，比对时排除。 */
const isPresetContainerRow = (row) => /^preset-/u.test(row.id);

/**
 * 取 profile patch 里某个 preset 那一段（**行锚定**，不再用 indexOf 字符串锚点：
 * 注释里出现同名标记时会把段落切错，2026-09-27 的写法就有这个隐患）。
 * @param presetId - 例如 'preset-minimal-grayscale'。
 * @returns 该段落文本（含 `- insert:` 与 preset 行）；找不到返回 ''。
 */
function presetSection(presetId) {
  const lines = profilePatch.split(/\r?\n/);
  const anchor = lines.findIndex((line) => new RegExp(`^\\s*-\\s*id:\\s*${presetId}\\s*$`, 'u').test(line));
  if (anchor < 0) return '';
  // 往回吃掉紧邻的 `- insert:` 行（preset 行挂在它下面）
  let from = anchor;
  for (let index = anchor - 1; index >= 0; index -= 1) {
    if (lines[index].trim() === '') continue;
    if (/^\s*-\s*insert:\s*$/u.test(lines[index])) from = index;
    break;
  }
  // 往后截到下一个**列 0** 的 patch 条目
  let to = lines.length;
  for (let index = anchor + 1; index < lines.length; index += 1) {
    if (/^-\s/u.test(lines[index])) { to = index; break; }
  }
  return lines.slice(from, to).join('\n');
}

check('调度模式 preset 与「极简灰度模式」的插件行未漂移（行身份 + 开关状态 + 顺序）', () => {
  if (profilePatch === '' || ourPresetPatch === '') return skipCheck('读不到 profile 或本包的 patch：本项无对象可比');
  const section = presetSection('preset-minimal-grayscale');
  if (section === '') return '在 profile patch 里没找到 preset-minimal-grayscale 的插件行（用户可能改了 preset 结构）';
  const minimalRows = rowSignatures(section).filter((row) => !isPresetContainerRow(row));
  if (minimalRows.length === 0) return '解析不出极简灰度的插件行（YAML 形状变了？）';
  const oursRows = rowSignatures(ourPresetPatch).filter((row) => !isPresetContainerRow(row));
  const ours = new Map(oursRows.map((row) => [row.id, row]));
  const missing = [];
  const changed = [];
  for (const row of minimalRows) {
    const mine = ours.get(row.id);
    if (mine === undefined) { missing.push(row.id); continue; }
    if (mine.signature !== row.signature) changed.push(`${row.id}: 极简=[${row.signature}] 我们=[${mine.signature}]`);
  }
  if (missing.length > 0) {
    return `极简灰度有而调度模式缺这些行：${missing.join(', ')} —— 若要保持能力对齐，请把它们补进 presets/dispatch-mode.patch.yml`;
  }
  if (changed.length > 0) {
    return `同一行 id 的行定义不一致（name 或 disabled 变了）：\n        ${changed.join('\n        ')}`;
  }
  return true;
});

// 11b) 行数也要对得上：只比签名会漏掉「同一 id 出现两次」这种结构差异。
check('调度模式 preset 的能力行数 = 极简灰度 + 1（我们自己的 dispatch-preset）', () => {
  const section = presetSection('preset-minimal-grayscale');
  if (section === '') return skipCheck('读不到极简灰度那一段：本项无对象可比');
  const minimalCount = rowSignatures(section).filter((row) => !isPresetContainerRow(row)).length;
  const oursCount = rowSignatures(ourPresetPatch).filter((row) => !isPresetContainerRow(row)).length;
  if (oursCount !== minimalCount + 1) {
    return `能力行数 ${oursCount} ≠ 极简灰度 ${minimalCount} + 1（dispatch-preset 行）。`
      + ' 少一行说明能力面缺了东西，多一行说明多了没记录的行';
  }
  return true;
});

// 11c) 本插件「队员收窄」的接线必须在 lib/runtime.js 里真的存在。
// 这一条防的是「名单还在、接线被删掉」——那会让所有队员静默拿到全套工具。
check('lib/runtime.js 仍真的消费队员能力面常量（接线未被删除）', () => {
  const runtime = readFileOr(path.join(PLUGIN_DIR, 'lib', 'runtime.js'));
  if (runtime === '') return '读不到 lib/runtime.js';
  const required = [
    ['TEAMMATE_CARD', '共享队员卡'],
    ['TEAMMATE_TOOL_DENY', '队员工具收窄名单'],
    ['TEAMMATE_SECTION_MUTES', '队员提示词段清空名单'],
    ['MEMBER_TEAM_TOOL_NAMES', '队员团队工具子集'],
    ['tools.restrict', '收窄 API 调用'],
  ];
  const missing = required.filter(([needle]) => !runtime.includes(needle)).map(([, label]) => label);
  return missing.length === 0 ? true : `lib/runtime.js 里找不到：${missing.join('、')}`;
});

// 11c-3) 会话记忆（lib/resume.js，2026-10-01 新增）的两个前提 + 接线必须还在。
// 现场证据：宿主重启后同一份会话日志出现 `request/header reason=resume` 紧跟一条 tool-registry
// 开发消息「移除：spawn_teammate, team_task_create, …」，随后 spawn_teammate / wait_agent 报
// unknown tool。修复方式是「按会话 id 记住开关，重启后再装回来」，它依赖下面两条官方事实。
const agentIndex = asar.read('dsh/node_modules/@deepseek-ai/dsh-agent/lib/index.js') || '';
check('dsh-agent 仍保证 agent.id === agent.session.id（会话记忆取 session id 的依据）', () => {
  if (agentIndex === '') return '读不到 dsh-agent/lib/index.js';
  if (!agentIndex.includes('agent.session.id')) {
    return '这条恒等式不见了 —— lib/runtime.js 的 sessionIdOf() 需要重新核对 key 的来源';
  }
  return true;
});

check('dsh-agent-loop 仍在 resume 路径上 announce（恢复判据：重启后同一会话会再发一次 agent/created）', () => {
  if (agentLoop === '') return '读不到 dsh-agent-loop/lib/index.js';
  const missing = ['"resume"', 'agents.announce'].filter((needle) => !agentLoop.includes(needle));
  return missing.length === 0
    ? true
    : `找不到 ${missing.join('、')} —— lib/resume.js 依赖「resume 时重新创建 agent」来补装团队工具`;
});

// 11c-5) 「注入会排队进用户输入框」这条机制判断（2026-10-01 18:26 用户截图的根因）必须仍然成立：
//   * `followup(input)` = `send(input, "next-turn", true)`（:806-808）→ 消息进 Session 的 next-turn 收件箱，
//     而客户端 QueueDock 正是从 next-turn 读（dsh-client-ui-conversation 的 README.zh.md：QueueDock 从
//     Session 的 inbox 投影读取 next-turn）→ 用户会看到一条排队行并需要点「插入」；
//   * 所以**只有用户自己打的话**才允许走 followup（即 `/team` 的注入）；工具路径改为走工具返回值；
//   * 而工具路径**本来就不需要注入**：系统提示词与工具目录每个 step 都重新组装
//     （preStep 的 assemble → step 里 `buildRequest(config, preparedCall, assembly.tools, …)`）。
// 这三条一旦变了，lib/playbook.js 末尾那段决策说明必须重写。
check('agent-loop 的投递语义未变（followup → next-turn 收件箱；工具每 step 重新组装）', () => {
  if (agentLoop === '') return '读不到 dsh-agent-loop/lib/index.js';
  if (!agentLoop.includes('send(input, "next-turn", true)')) {
    return 'followup 的目标不再是 next-turn —— 「注入会排队进用户输入框」的判据要重新核对（见 lib/playbook.js 末尾）';
  }
  if (!agentLoop.includes('send(input, "next-step", true)')) {
    return 'steer 的目标不再是 next-step —— 「需要打断当前轮时该用 steer」这条结论要重读 agent-loop';
  }
  if (!agentLoop.includes('assembly.tools')) {
    return '找不到 assembly.tools —— 工具目录可能不再每 step 重新组装，那样工具路径就必须注入消息（会排队）';
  }
  return true;
});

const subagentControl = asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-subagent-control/lib/index.js') || '';
check('官方 dsh-tool-subagent-control 仍提供同名三工具 + agent_id 参数（我们收 agent_id 别名的原因）', () => {
  if (subagentControl === '') return '读不到 dsh-tool-subagent-control/lib/index.js';
  // 2026-11-07：0.2.2-rc.1 把 list_agents 从 lib/types/list-agents.js（整个 types/ 目录已删）
  // 收进了 lib/index.js 本体（"The globally named `list_agents` tool"，实读）。三工具与 agent_id 仍齐。
  const missing = ['send_message', 'interrupt_agent', 'list_agents'].filter((name) => !subagentControl.includes(`"${name}"`));
  if (missing.length > 0) return `lib/index.js 不再注册 ${missing.join(', ')} —— 「重启后只剩三个名字」的归因需要重查`;
  // ── 2026-11-15 rc.3：参数名从 agent_id 改成了 **agent** ─────────────────────
  // rc.2：send_message({ agent_id, message })（升级指南里也还写着 agent_id）
  // rc.3：实读 tool-subagent-control/src/index.ts 的 sendMessage.parameters = { agent, message }
  //       —— 升级指南那句 "Use send_message({ agent_id, message })" 与产物不符，以产物为准。
  // 这个别名对本插件仍有意义（模型可能照着旧上下文发 agent_id），所以 lib/tools.js
  // 的 target/agent_id 双收**保留**，只是闸门要钉 rc.3 的真参数名。
  if (!/\bagent\s*:\s*\{/u.test(subagentControl) && !subagentControl.includes('agent_id')) {
    return 'send_message 的目标参数既不叫 agent 也不叫 agent_id —— lib/tools.js 的别名解析要重核';
  }
  if (!/name:\s*["']list_agents["']/u.test(subagentControl)) return 'list_agents 的注册形状变了（name: "list_agents" 找不到）—— 需要重读官方实现';
  return true;
});

check('lib/runtime.js 仍真的消费会话记忆（接线未被删除）', () => {
  const runtime = readFileOr(path.join(PLUGIN_DIR, 'lib', 'runtime.js'));
  if (runtime === '') return '读不到 lib/runtime.js';
  // 只看**调用点**，不看定义：光有 `restoreRemembered(` 这个名字（函数还在、但没人调）说明不了接线还在。
  // 顶层函数以列 0 的 `}` 结束，所以可以安全地切出函数体（插件里所有顶层函数都遵循这个缩进）。
  const bodyOf = (needle) => functionBodyOf(runtime, needle);
  const required = [
    ['function syncAgent(', 'restoreRemembered(ctx, agent, agentTeams)', 'syncAgent 里的恢复调用'],
    ['function enable(', 'rememberSession(agent, source)', 'enable() 里的落盘调用'],
    ['function disable(', 'forgetSession(sessionIdOf(agent))', 'disable() 里的删除调用'],
  ];
  const missing = required
    .filter(([fn, call]) => !bodyOf(fn).includes(call))
    .map(([, , label]) => label);
  return missing.length === 0 ? true : `lib/runtime.js 里找不到：${missing.join('、')}`;
});

check('lib/tools.js 的 wake_teammate 与 Lead 名单仍在（用户 2026-10-01 要的「队员唤醒」）', () => {
  const tools = readFileOr(path.join(PLUGIN_DIR, 'lib', 'tools.js'));
  if (tools === '') return '读不到 lib/tools.js';
  if (!tools.includes('WAKE_TOOL_NAME')) return 'wake_teammate 的定义不见了';
  const roster = readFileOr(path.join(PLUGIN_DIR, 'lib', 'roster.js'));
  if (!roster.includes('LEAD_TEAM_TOOL_NAMES')) return 'LEAD_TEAM_TOOL_NAMES 不见了';
  if (!roster.includes("WAKE_TOOL_NAME")) return 'WAKE_TOOL_NAME 不在 roster.js 里';
  const runtime = readFileOr(path.join(PLUGIN_DIR, 'lib', 'runtime.js'));
  if (!runtime.includes('LEAD_TEAM_TOOL_NAMES')) return 'Lead 的安装没有用 LEAD_TEAM_TOOL_NAMES（名单会漂移）';
  return true;
});

// 11c-6) 队员模型覆盖的优先级接线（2026-10-01 修的「面板上改回『跟随 Lead』不生效」）：
//   * 路由解析必须**每次实时**读角色配置（`resolveRoleRoute(peekConfig()`），
//     并且用 `resolveMemberRoute(显式钉, 角色配置, 显式强度)` 合成；
//     ⚠️ 2026-11-17：这段解析从 installRouteOverride 内联抽成了 memberWantedRoute
//     （两条渠道 agent/pre-step 与 agent/request 共用同一份解析）。断言跟着改成查那个函数 ——
//     **语义完全不变**：仍然是「显式钉 > 实时角色配置 > 跟随 Lead」，仍然每次实时读。
//   * `spawn_teammate` 只许钉**工具调用显式给出的**参数（`pinSpawnRoute(name, …explicit…)`），
//     把角色配置一起钉住 = 那个队员永远不跟着面板走（用户报的正是这个）。
check('队员模型覆盖：显式 spawn 钉 > 实时角色配置 > 跟随 Lead（接线未被改回旧语义）', () => {
  const runtime = readFileOr(path.join(PLUGIN_DIR, 'lib', 'runtime.js'));
  if (runtime === '') return '读不到 lib/runtime.js';
  const resolver = functionBodyOf(runtime, 'function memberWantedRoute(');
  if (resolver === '') return '找不到 memberWantedRoute（模型覆盖的优先级解析）';
  const required = [
    ['resolveRoleRoute(peekConfig()', '每个请求实时读角色配置'],
    ['spawnEfforts.get(name)', '显式强度的单独账本'],
    ['resolveMemberRoute(explicit, roleRoute', '统一的优先级合成'],
  ];
  const missing = required.filter(([needle]) => !resolver.includes(needle)).map(([, label]) => label);
  if (missing.length > 0) return `memberWantedRoute 里找不到：${missing.join('、')}`;

  // 两条渠道都必须真的接上 memberWantedRoute —— 只装一条等于一半宿主的队员模型失效：
  //   新宿主（有 agent.model）必须走 pre-step 的 select；旧宿主必须走 agent/request。
  const listener = functionBodyOf(runtime, 'function installRouteOverride(');
  if (listener === '') return '找不到 installRouteOverride';
  if (!listener.includes("agent.ctx.on('agent/pre-step'")) {
    return 'installRouteOverride 不再挂 agent/pre-step —— 新宿主会把角色配置的模型判成「步进准备之后又提出新路由」并打死队员（2026-11-17 P0 会回来）';
  }
  if (!listener.includes("agent.ctx.on('agent/request'")) {
    return 'installRouteOverride 不再挂 agent/request —— 旧宿主（无 agent.model）上角色模型配置会完全失效';
  }
  if (listener.indexOf('modelApi.select(') > listener.indexOf("agent.ctx.on('agent/request'")) {
    return 'agent.model.select() 必须落在 pre-step 渠道里（早于步进准备），不能只在 agent/request 里';
  }

  const tools = readFileOr(path.join(PLUGIN_DIR, 'lib', 'tools.js'));
  const spawn = functionBodyOf(tools, 'async execute(args, exec) {\n        const caller = callingAgent(exec.agent, \'spawn_teammate\')');
  if (spawn === '') return '找不到 spawn_teammate 的 execute';
  if (!spawn.includes('pinSpawnRoute(name, Object.keys(explicit).length === 0 ? undefined : explicit)')) {
    return 'spawn_teammate 不再只钉显式参数 —— 角色配置会被钉死，面板改成「跟随 Lead」对老队员就永远不生效';
  }
  return true;
});

// 11c-2) 「调度模式只有我们的团队」这条边界的接线必须在 lib/preset.js 里真的存在 ——
// 但**只允许**用「同名空段遮蔽官方 team:policy」这一种手段。
// 注意：不许在 preset 作用域里 `tools.restrict` 那九个官方工具名：官方是给**每个 agent 自己的
// 作用域**装工具（不是全局层），restrict 只认全局层名字 → 必然全部失败，刷出 9 条假故障
// （2026-09-28 用户实际看到的红字）。真正的手段是在 profile patch 层关掉官方那一行（见 11c-3）。
check('lib/preset.js 仍遮蔽官方 team:policy 段，且没有误用 tools.restrict', () => {
  const preset = readFileOr(path.join(PLUGIN_DIR, 'lib', 'preset.js'));
  if (preset === '') return '读不到 lib/preset.js';
  const required = [
    ['suppressOfficialTeam', '遮蔽函数本体'],
    ['OFFICIAL_TEAM_POLICY_SECTION', '官方策略段名（同名空段遮蔽）'],
  ];
  const missing = required.filter(([needle]) => !preset.includes(needle)).map(([, label]) => label);
  if (missing.length > 0) return `lib/preset.js 里找不到：${missing.join('、')}`;
  // 只看**代码**，不看注释：这段的注释里正解释「为什么不能用 restrict」，不能被它误判。
  const codeOnly = preset.split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/u.test(line)).join('\n');
  if (/\brestrict\s*\(/u.test(codeOnly)) {
    return 'lib/preset.js 里出现了 tools.restrict —— 官方团队工具不在全局层，restrict 摘不掉它们，'
      + '只会刷出「未抑制官方工具 …」这类假故障（正确手段是 profile patch 层 disable 官方 tool-agent-team 行）';
  }
  return true;
});

// 11c-3) 官方工具行必须在 **profile 的 patch 层**被关掉。理由：官方 `tool-agent-team`
// 给每一个 live agent 都装九个工具（dsh-experimental-tool-agent-team :539-546 的 maybeInstall +
// 域服务 tryMembership 对任意非子代理 agent 返回 lead 身份），而本插件在**同一个 agent 作用域**
// 注册同样九个名字 → `tool "x" is already registered in this scope`，本插件的工具装不上、
// 角色/模型参数全丢。只能靠 profile 层（在所有 bundle 层之后应用）关掉，见 MAINTAINER-NOTES.md §8.7。
check('profile 层 patch 里官方 tool-agent-team 行被关闭（否则本插件的九个工具装不上）', () => {
  const profilePatchPath = path.join(PROFILE_DIR, 'cordis.patch.yml');
  if (!fs.existsSync(profilePatchPath)) return `读不到 ${profilePatchPath}：跑 tools/repair.cjs --apply`;
  const text = fs.readFileSync(profilePatchPath, 'utf8');
  if (!/-\s*id:\s*tool-agent-team\s*\n\s*disabled:\s*true/u.test(text)) {
    return 'profile 的 cordis.patch.yml 里没有 `- id: tool-agent-team` + `disabled: true`：'
      + '官方九个工具会占住每个会话 agent 作用域的同名工具名，本插件的团队工具装不上（角色/模型参数不可用）。'
      + '跑 tools/repair.cjs --apply';
  }
  return true;
});

// 11c-4) 「工具撞车」必须被识别成**故障**（进红色通道），不许静默降级成官方工具。
check('lib/runtime.js 保留「同名工具撞车 → 可执行故障」的接线', () => {
  const runtime = readFileOr(path.join(PLUGIN_DIR, 'lib', 'runtime.js'));
  if (runtime === '') return '读不到 lib/runtime.js';
  const required = [
    ['团队工具注册失败', '失败文案'],
    ['problems', '故障通道数组'],
    ['repair.cjs', '修法提示'],
  ];
  const missing = required.filter(([needle]) => !runtime.includes(needle)).map(([, label]) => label);
  return missing.length === 0 ? true : `lib/runtime.js 里找不到：${missing.join('、')}`;
});

// 11d) 控制面的**作用域边界**：`/team` 与开关工具必须注册在调度模式的 preset 子树里，
//      **不许**在宿主平面注册 —— 在哪个作用域调用 `register` 就注册进哪个层，宿主平面 = 全局层
//      = 每一个 preset 的会话都能看到（2026-09-28 用户实测到的越界：极简灰度模式也能调 /team）。
//
//      两条历史原因叠在一起，所以这条检查值得留着：
//        * cordis 的 ctx 属性访问要求服务在**本 fiber 的 inject 列表**里；宿主平面的
//          commands / tools 是兄弟 fiber 提供的 → `ctx.commands` 抛
//          `cannot get property ... without inject`，异常被 try/catch 吞成一条 warn
//          （2026-09-28 的「输入 /team 没有这个指令」就是这么来的）；
//        * 在 preset 子树注册 → 只对该 preset 的会话可见（`dsh-commands` 的
//          `view(agent)` = 全局层 + 该 agent 的作用域链；`dsh-tools` 同理）。
check('控制面注册在 preset 子树（不是宿主平面），且没有 /team-off', () => {
  const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^[^\n]*?\/\/[^\n]*$/gmu, '');
  const indexSource = stripComments(readFileOr(path.join(PLUGIN_DIR, 'lib', 'index.js')));
  const presetSource = stripComments(readFileOr(path.join(PLUGIN_DIR, 'lib', 'preset.js')));
  if (indexSource === '' || presetSource === '') return '读不到 lib/index.js 或 lib/preset.js';

  if (/registerControls/u.test(indexSource)) {
    return 'lib/index.js 又调用了 registerControls —— 宿主平面注册会让**每一个 preset** 都能看到 /team（越界）';
  }
  if (/ctx\.(commands|tools)\b/u.test(indexSource)) {
    return 'lib/index.js 里出现了 ctx.commands / ctx.tools —— 宿主半不应该再碰控制面注册';
  }
  const hasInjectCall = /ctx\.inject\(\s*\[[^\]]*?['"]commands['"][^\]]*?['"]tools['"]/u.test(presetSource)
    || /ctx\.inject\(\s*\[[^\]]*?['"]tools['"][^\]]*?['"]commands['"]/u.test(presetSource);
  if (!hasInjectCall) {
    return "lib/preset.js 没有 ctx.inject(['commands','tools'], …) —— 它是「等依赖就绪 + 注册落在 preset 层」的唯一写法";
  }
  if (!/serviceOf\(ctx,/u.test(presetSource)) {
    return 'lib/preset.js 没有用 serviceOf(ctx, …) 取服务（它是唯一不依赖调用方 inject 的取法）';
  }

  // 命令面：只有 team，没有 team-off（用户 2026-09-28 明确要求去掉）。
  const libText = ['index.js', 'preset.js', 'tools.js', 'runtime.js', 'playbook.js', 'roster.js', 'client.js']
    .map((file) => readFileOr(path.join(PLUGIN_DIR, 'lib', file)))
    .join('\n');
  if (/name:\s*['"]team-off['"]/u.test(libText)) return 'lib/ 里仍然注册了 team-off 命令（用户明确要求去掉）';
  if (!/name:\s*['"]team['"]/u.test(libText)) return 'lib/ 里找不到命令定义 name: "team"';
  // 提示词也要跟着改：不许再教模型去用 `/team-off`（那个命令已经不存在）。
  const playbookText = readFileOr(path.join(PLUGIN_DIR, 'lib', 'playbook.js')).replace(/禁止：[^\n]*/gu, '');
  if (playbookText.includes('`/team-off`')) {
    return 'lib/playbook.js 的提示词里仍然教模型用 `/team-off`（那个命令已经不存在了）';
  }
  if (!playbookText.includes('disable_agent_team')) {
    return 'lib/playbook.js 没有交代「关闭团队」的新做法（调 disable_agent_team）';
  }
  return true;
});
// ── 12) 依赖 lib/roster.js 真值的检查 ────────────────────────────────────────
// 本脚本是 CJS，lib/*.js 是 ESM → 只能动态 import。放在最后一段，避免影响上面的同步检查。
(async () => {
  let roster = null;
  try {
    roster = await import(pathToFileURL(path.join(PLUGIN_DIR, 'lib', 'roster.js')).href);
  } catch (error) {
    results.push({
      name: '动态 import lib/roster.js',
      ok: false,
      detail: `失败：${error && error.message ? error.message : String(error)}`,
    });
  }

  if (roster !== null) {
    const roleIds = [...roster.ROLE_IDS];
    const roleCount = roleIds.length;

    // 12a) 本插件的团队工具名单必须与官方工具包互相覆盖（消除「两份真值各飘各的」）
    // ── 2026-11-15 rc.3 改判 ────────────────────────────────────────────────
    // 旧判据：本插件 TEAM_TOOL_NAMES ↔ 官方 tool-agent-team 一个包，名字必须**完全**一致。
    // rc.3 把这个集合**拆散**了（对着 asar 实测）：
    //   team_task_*            → dsh-tool-agent-team（仍在）
    //   send_message/list_agents/wait_agent/interrupt_agent
    //                          → dsh-tool-subagent-control（搬走了）
    //   spawn_teammate         → **官方删除**（升级指南「移除 spawn_teammate」），由本插件自己提供
    // 所以判据改成「**按出处**逐个核对」：本插件用到的每个名字，要么在官方某处存在（被谁抢）、
    // 要么是官方已删除、由我们自己实现（不会冲突）。两者都不是才是问题。
    check('本插件 TEAM_TOOL_NAMES 每个名字都有明确出处（官方现有 / 官方已删由本插件实现）', () => {
      const officialSites = officialTool + '\n' + controlTool + '\n' + subagentTool;
      const unexplained = [];
      for (const name of roster.TEAM_TOOL_NAMES) {
        if (TOOLS_REMOVED_IN_RC3.includes(name)) continue; // 官方删了，本插件自己实现
        if (!officialSites.includes(`"${name}"`)) unexplained.push(name);
      }
      if (unexplained.length > 0) {
        return `这些名字官方哪一处都没有、也不在「官方已删除」名单里：${unexplained.join(', ')} —— 需要重新判定它从哪来`;
      }
      return true;
    });

    // 12b) 队员收窄名单里的每个名字都必须**有出处**。名字不存在时 restrict 会抛错，
    // runtime 逐个 try/catch 后只是「少摘一个」——静默降级正是这里要拦住的东西。
    // 三种合法出处：官方包里的工具名 / 我们 preset 行里配的 toolName / 本插件 host 平面自己注册的开关。
    check('TEAMMATE_TOOL_DENY 里的每个工具名都有出处（官方包 / preset toolName / 本插件开关）', () => {
      const sources = [
        asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-goal/lib/index.js') || '',
        asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-subagent/lib/index.js') || '',
        asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-workflow/lib/index.js') || '',
        // TEAMMATE_TOOL_DENY 里的 ask_user_question 出处在这里（2026-10-04 P2-30 加入名单）。
        asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-ask-user/lib/index.js') || '',
        // skill 的出处（2026-10-07 补）：`skill` 由 preset 行 tool-skill 注册在 **preset 作用域**，
        // 而 restrict 的 restrictableNames 取自「全局 + 作用域链祖先」（dsh-tools view() :2960-2973），
        // 所以队员作用域**摘得掉**它 —— 这条名单必须认得出它，否则 12g 的报警会混进一条
        // 「找不到出处」的假因（本轮实测：两个 FAIL 一起报，真因被埋在假因里）。
        asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-skill/lib/index.js') || '',
      ];
      // preset 里 `toolName: subagent_fork` 这种：名字来自行 config，不在官方包源码里。
      const declaredToolNames = new Set(
        [...ourPresetPatch.matchAll(/toolName:\s*([A-Za-z0-9_-]+)/gu)].map((match) => match[1]),
      );
      // 本插件自己在 host 平面注册的开关工具（enable_agent_team / disable_agent_team）
      // 定义在 lib/tools.js 的 controlToolDefinitions 里，不在 preset.js。
      const oursControl = readFileOr(path.join(PLUGIN_DIR, 'lib', 'tools.js'))
        + readFileOr(path.join(PLUGIN_DIR, 'lib', 'preset.js'));
      const unknown = [];
      for (const name of roster.TEAMMATE_TOOL_DENY) {
        const fromOfficial = sources.some((source) => source.includes(`"${name}"`));
        const fromPreset = declaredToolNames.has(name);
        const fromOurs = oursControl.includes(`'${name}'`);
        if (!fromOfficial && !fromPreset && !fromOurs) unknown.push(name);
      }
      return unknown.length === 0
        ? true
        : `这些名字找不到出处：${unknown.join(', ')} —— 它们会被 restrict 拒绝，等于没收窄（静默）`;
    });

    // 12c) 被清空的提示词段名必须仍与官方注册的段名一致，否则我们清了一个不存在的段，
    // 队员的系统提示词里会留着「怎么用 create_goal / workflow」。
    check('TEAMMATE_SECTION_MUTES 的段名仍与官方注册的段名一致', () => {
      // P2-19②：段名 -> 官方包用**显式映射表**（旧写法「含 goal 就查 goal 包、否则一律查 workflow」，
      // 新增第三类段就会查错源）。也不再拿「源码里出现 tool:${toolName} 模板」当**无条件** PASS ——
      // 那会让「官方改了默认值」或「我们在 preset 里覆盖了 toolName」这两种真漂移照样绿。
      // 模板段名的正确判据：反查该包 toolName 的默认值拼出的段名 == mute.name，且我们那一行没覆盖 toolName。
      const MUTE_SOURCES = {
        'tool:goal': { entry: 'dsh/node_modules/@deepseek-ai/dsh-tool-goal/lib/index.js', row: 'tool-goal' },
        'tool:workflow': { entry: 'dsh/node_modules/@deepseek-ai/dsh-tool-workflow/lib/index.js', row: 'tool-workflow' },
      };
      const problems = [];
      for (const mute of roster.TEAMMATE_SECTION_MUTES) {
        const source = MUTE_SOURCES[mute.name];
        if (source === undefined) { problems.push(mute.name + '：映射表里没有这个段名（新增 mutes 要同时补映射）'); continue; }
        const text = asar.read(source.entry) || '';
        if (text === '') { problems.push(mute.name + '：读不到对应的官方包'); continue; }
        if (text.includes('"' + mute.name + '"')) continue; // 官方注册的就是这个逐字段名（dsh-tool-goal 的现状）
        // 只剩「模板段名」这一种合法可能：`tool:${toolName}`（dsh-tool-workflow 的现状）。
        if (!text.includes('`tool:' + String.fromCharCode(36) + '{toolName}`')) { problems.push(mute.name + '：官方侧既没有这个逐字段名，也不是模板段名'); continue; }
        const defaulted = /toolName: z\.string\(\)\.default\("([a-z0-9_-]+)"\)/u.exec(text);
        if (defaulted === null) { problems.push(mute.name + '：官方用模板段名，但 toolName 默认值找不到了'); continue; }
        if ('tool:' + defaulted[1] !== mute.name) { problems.push(mute.name + '：官方默认 toolName 现在拼出的是 tool:' + defaulted[1]); continue; }
        // 我们自己那一行若覆盖了 toolName，段名就跟着变了 —— 必须按**行块**查，不能全文扫
        // （preset 里 subagent 那几行本来就有 toolName 覆盖，全文扫会误报）。
        const rowBlock = new RegExp('id: ' + source.row + '[\\s\\S]{0,240}?\\n\\s*- id:', 'u').exec(ourPresetPatch);
        if (rowBlock !== null && /toolName:/.test(rowBlock[0])) problems.push(mute.name + '：我们的 preset 给 ' + source.row + ' 行覆盖了 toolName，段名不再是 ' + mute.name + ' —— mutes 要跟着改');
      }
      return problems.length === 0 ? true : '段名对不上：' + problems.join('；');
    });

    // 12d) 角色数量在**所有会写数字的文案**里都必须一致。
    // 旧版本这里是死代码：只判文件里出现包名，于是 client.js 写着「7 个角色」永远没人管。
    check(`所有文案里的角色数量都等于真实角色数 ${roleCount}`, () => {
      const files = {
        'lib/client.js': readFileOr(path.join(PLUGIN_DIR, 'lib', 'client.js')),
        'locale/zh.json': readFileOr(path.join(PLUGIN_DIR, 'locale', 'zh.json')),
        'locale/en.json': readFileOr(path.join(PLUGIN_DIR, 'locale', 'en.json')),
        'presets/dispatch-mode.patch.yml': ourPresetPatch,
        'package.json': readFileOr(path.join(PLUGIN_DIR, 'package.json')),
        // README.md 就是插件详情页的正文（locale 没有 meta.detail 时官方退回 README），
        // 它写着「12 个队员角色」。这份文案此前**不在任何闸门里** —— 扩编/缩编时它会静默停在旧数字上。
        'README.md': readFileOr(path.join(PLUGIN_DIR, 'README.md')),
      };
      const wrong = [];
      const patterns = [
        /(\d+)\s*个角色/gu,
        /(\d+)\s*类队员/gu,
        /(\d+)\s*teammate roles/gu,
        /each of the (\d+)/gu,
      ];
      for (const [file, text] of Object.entries(files)) {
        if (text === '') continue;
        for (const pattern of patterns) {
          for (const match of text.matchAll(pattern)) {
            if (Number(match[1]) !== roleCount) wrong.push(`${file}: "${match[0]}"`);
          }
        }
      }
      return wrong.length === 0 ? true : `角色数写错（真实=${roleCount}）：${wrong.join('、')}`;
    });

    // 12e) 浏览器半不许硬编码角色表：角色表只能由宿主 get 返回（roster.js 是唯一真值）。
    check('lib/client.js 不含任何角色 id 字面量', () => {
      if (clientJs === '') return '读不到 lib/client.js';
      const offenders = roleIds.filter((id) => new RegExp(`['"\`]${id}['"\`]`, 'u').test(clientJs));
      return offenders.length === 0 ? true : `client.js 里出现了角色 id 字面量：${offenders.join(', ')}`;
    });

    // 12f) 「累计帽」这条闸门在 rc.3 已经**没有对应物**了。
    //
    // rc.2：agent-team 的 maxMembers 是**历史累计**上限（队员名永不复用），
    //       所以要保证 ≥ 角色数 × 3，否则长任务会撞 TEAM_MEMBER_LIMIT。
    // rc.3：队员就是 subagent，累计帽整个删掉（升级指南「agent-team 拒绝 maxMembers」），
    //       改成 subagent 的**同时在线**帽 maxActiveSubagents（另一维度，不是累计）。
    // 于是判据改成：① 我们不再写 maxMembers（写了就炸，见 10c）；
    //               ② maxActiveSubagents 必须够同时容纳多个角色（这才是 rc.3 的真约束）。
    check('rc.3：agent-team 行不写 maxMembers，且同时在线的 subagent 帽够用', () => {
      const patch = readFileOr(path.join(PLUGIN_DIR, 'cordis.patch.yml'));
      // ⚠️ 只查 **agent-team 那一行**的 config 块。
      // 本文件末尾还有一行属于**本插件自己**（- id: dispatch-agent-team）的 config，
      // 那里的 maxMembers 是本包 Config 的字段（角色编制上限），与 rc.3 的 TeamService 无关 ——
      // 一开始这里用了全文正则，把它当成违规报了出来（假红）。锚定到 agent-team 块才准。
      const agentTeamBlock = patch.split(/\n- id: agent-team\s*\n/)[1];
      const agentTeamTail = agentTeamBlock === void 0 ? '' : agentTeamBlock.split(/\n- (?:id|insert):/)[0];
      if (/^\s+maxMembers:\s*\d+/mu.test(agentTeamTail)) {
        return 'cordis.patch.yml 的 agent-team 行仍在写 maxMembers：rc.3 的 TeamService 会直接抛 TEAM_INVALID_CONFIG';
      }
      // 同时在线帽：官方 dsh-subagent 的 maxActiveSubagents（默认 8）。本插件靠角色表派出多人，
      // 所以这个值必须至少覆盖「角色数的一半」这种量级；读取现成的运行时状态文件（repair 写入）。
      const statusPath = path.join(require('./lib-dsh-home.cjs').resolveProfileDir({}).dshHome ?? '', 'dispatch-agent-team-status.json');
      let cap;
      try {
        const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
        cap = (status.rows ?? []).find((row) => row.id === 'subagent')?.maxActiveSubagents;
      } catch {
        // 状态文件读不到就跳过这条（DSH 没启动过 / 刚装），不当成失败。
        return true;
      }
      if (typeof cap !== 'number') return true;
      const needed = Math.max(4, Math.ceil(roleCount / 2));
      return cap >= needed ? true : `maxActiveSubagents=${cap} < ${needed}（rc.3 的同时在线帽；${roleCount} 个角色派多人时会撞 ACTIVATION_LIMIT_REACHED）`;
    });

    // 12g) skill：队员必须保留它，且官方「工具可见性 ↔ 技能目录」的绑定必须仍然成立。
    //
    // 为什么要有这一组（2026-10-07）：`skill` 由 preset 行带来（presets/dispatch-mode.patch.yml:142-146），
    // 不在 TEAMMATE_TOOL_DENY 里（lib/roster.js:1334），所以队员天然能用 —— 这件事此前**零闸门**。
    // 失效方式与 2026-10-07 修掉的「/team 静默拒收附件」同类：插件照常加载、/team 照常可用，
    // 只是全队再也不会用技能（目录不注入 = 模型不知道有哪些技能，工具还在也等于没用）。
    // 官方实现是**两处**共同决定的，所以这里分两条钉：判据（工具身份比较）+ 事件作用域（按 agent 过滤）。
    check('TEAMMATE_TOOL_DENY 里没有 skill（摘掉它会连带取消技能目录，且是静默的）', () => {
      if (roster.TEAMMATE_TOOL_DENY.includes('skill')) {
        return 'TEAMMATE_TOOL_DENY 含 skill：官方只在 skill 工具可见时注入 <available_skills>'
          + '（dsh-tool-skill/lib/index.js:207），所以队员会**同时**失去工具与技能目录 ——'
          + ' 插件照常加载、/team 照常可用，只是全队再也不会用技能。若确实要禁止队员用技能，'
          + '请同时改掉 tools/integration-test.cjs §2.5 那组断言并在这里写明理由';
      }
      // preset 行是 skill 能力的来源：行被删掉时队员当然也没有 skill，但那属于「能力面缺一行」，
      // 由 11a/11b 的行比对负责；这里只确认我们没在**收窄名单**里主动摘掉它。
      return true;
    });

    check('官方 skill 目录仍按「skill 工具可见性」绑定（我们靠这条语义让队员自动拿到目录）', () => {
      const skillToolSource = asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-skill/lib/index.js') || '';
      if (skillToolSource === '') return '读不到 dsh-tool-skill/lib/index.js';
      // ── 2026-12-14（0.3.0-rc.1）：判据从「显式身份比较」改成「root 只解析到本注册」────────
      // asar 实读 dsh-tool-skill/lib/index.js：0.3 的 apply 里**不再**写
      // `ctx.tools.get(skillTool.name, agent) === skillTool`；文档原话是
      //   "The catalog is emitted only when the calling agent resolves this plugin's exact
      //    tool registration; a restriction or scoped same-name shadow therefore removes
      //    both the schema and its call guidance."
      // 也就是说语义**没变**（仍是「收窄/遮蔽 → 工具与目录一起消失」），只是承载方式从
      // 「显式比较」换成了「registry 的 root 解析」。所以判据改成：
      //   ① 这段「exact tool registration」契约仍在文档里（措辞变了会先红，提醒去重读）；
      //   ② 注册口仍是 ctx.tools.register(skillTool)；
      //   ③ 目录仍挂在 agent/pre-step 上、kind 仍是 skill-catalog。
      // 旧宿主（0.2）保留原判据，两代任一成立即可。
      const legacyGate = skillToolSource.includes('ctx.tools.get(skillTool.name, agent) === skillTool');
      const registryGate = /resolves this plugin's exact\s*(?:\*\s*)?tool registration/u.test(skillToolSource)
        || skillToolSource.includes("resolves this plugin's exact tool registration");
      if (!legacyGate && !registryGate) {
        return 'skill 目录的可见性判据变了（既不是 `ctx.tools.get("skill", agent) === skillTool`，'
          + '也不是 0.3 的 exact-tool-registration 契约）—— 队员能不能自动拿到技能目录要重新核对，'
          + 'lib/roster.js 的收窄名单要跟着复核';
      }
      if (!skillToolSource.includes('ctx.tools.register(skillTool)')) {
        return 'skill 工具不再经 ctx.tools.register(skillTool) 注册 —— 0.3 的 root 解析前提变了，本组断言要重写';
      }
      if (!skillToolSource.includes('"agent/pre-step"')) {
        return 'skill 目录不再挂在 agent/pre-step 上 —— 注入时机变了，integration-test §2.5 的仿真要重写';
      }
      if (!skillToolSource.includes('kind: "skill-catalog"')) {
        return '目录消息的 source.kind 不再是 "skill-catalog" —— integration-test 按这个字段找目录，会变成空断言';
      }
      return true;
    });

    check('agent/pre-step 仍按 agent 作用域过滤（队员各自拿一份目录的前提）', () => {
      // ⚠️ 2026-10-21：0.2.1-rc.2 把过滤器从 dsh-scope/lib/invariant.js 搬走了 —— 现在
      // dsh-scope 只剩 lib/index.js，判据改由 **carrier**（scopeTarget(agent, agent)）承担：
      // dsh-agent 的 agentEvents 把 agent 与它的 scope carrier 绑成一个对象，
      // 每次 waterfall 都把 carrier 当第一个参数传下去，于是注册在某个 agent ctx 上的
      // 监听器只会收到**这个 agent** 的事件。前提没变（仍是按 agent 隔离），依据变了。
      //
      // 没有这层隔离，agent/pre-step 就是全局广播：一个队员装配时所有 agent 都会收到目录
      // （甚至包括已关团的会话）。integration-test §2.5 两条断言依赖它。
      const agentSrc = asar.read('dsh/node_modules/@deepseek-ai/dsh-agent/lib/index.js') || '';
      if (agentSrc === '') return '读不到 dsh-agent/lib/index.js';
      if (!/function agentCarrier\(agent\)\s*\{\s*return scopeTarget\(agent, agent\);?\s*\}/u.test(agentSrc)) {
        return 'agentCarrier 不再是 scopeTarget(agent, agent) —— agent 事件的按 agent 隔离依据要重读';
      }
      if (!/waterfall\(name, payload, \.\.\.rest\)\s*\{\s*const waterfall = ctx\.waterfall;\s*return waterfall\(carrier, name,/u.test(agentSrc)) {
        return 'agentEvents.waterfall 不再把 carrier 当第一个参数传给 ctx.waterfall —— '
          + '预处理器会退化成全局广播，integration-test §2.5 的断言前提不成立';
      }
      // 另一条独立证据：agent 作用域上真的注册了 agent/pre-step 监听（不是全局注册）。
      if (!/agentCtx\.on\(\s*"agent\/pre-step"/u.test(agentSrc)) {
        return 'dsh-agent 不再在 agentCtx 上注册 agent/pre-step —— 作用域绑定的形状变了，要重读';
      }
      return true;
    });

    check('技能目录的注入形态仍是 user 消息（所以不会破坏队员共用的系统提示词前缀）', () => {
      const skillToolSource = asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-skill/lib/index.js') || '';
      if (skillToolSource === '') return '读不到 dsh-tool-skill/lib/index.js';
      // 这条是**缓存纪律**的闸门：目录以 user/message 注入（而不是 systemPrompt 段）时，
      // 它落在消息序列里，队员之间共用的系统提示词前缀逐字节不变 —— lib/playbook.js 的
      // TEAMMATE_CARD 设计（所有队员同一份前缀）才继续成立。
      // 官方哪天改成注册 systemPrompt 段，目录就会进入**系统提示词**，前缀会随技能集变化。
      if (!skillToolSource.includes('createUserMessage(')) {
        return '技能目录不再用 createUserMessage 注入 —— 若改成系统提示词段，队员的共享前缀会随技能集变化，'
          + 'lib/playbook.js 的 TEAMMATE_CARD 缓存前提要重新评估';
      }
      return true;
    });

    // 12h) preset 里必须真的装着 skill 两件套（工具 + 文件系统 provider）。
    // 只查「行还在」不够：两行是一对 —— 少了 skill-filesystem，skill 工具能调但永远查不到任何技能
    // （ctx.skills 没有 provider），失败同样是静默的。
    // 判据复用 11a 的 rowSignatures（行锚定解析 id/name），不自己拼正则：包名里有 `@` 与 `/`，
    // 手写转义会引入无效转义（本轮真踩过：Invalid regular expression: Invalid escape）。
    check('调度模式 preset 仍声明 skill-filesystem + tool-skill 这一对', () => {
      const rows = new Map(rowSignatures(ourPresetPatch).map((row) => [row.id, row]));
      const problems = [];
      for (const [id, name] of [['skill-filesystem', '@deepseek-ai/dsh-skill-filesystem'], ['tool-skill', '@deepseek-ai/dsh-tool-skill']]) {
        const row = rows.get(id);
        if (row === undefined) { problems.push(`preset 里没有 ${id} 这一行`); continue; }
        if (row.name !== name) { problems.push(`${id} 的 name 变成了 ${row.name || '(空)'}，期望 ${name}`); continue; }
        if (row.disabled) problems.push(`${id} 被 disabled 了`);
      }
      if (problems.length > 0) {
        return problems.join('；') + ' —— 少 skill-filesystem 时 skill 工具永远查不到技能，'
          + '少 tool-skill 时技能目录不会注入；两种都是静默的';
      }
      return true;
    });

    // ── 13) 缓存保活（2026-09-30 新增）────────────────────────────────────────
    // 保活钩的是官方 dsh-llm 的 `llm/stream` 瀑布。官方换个事件名/换成分发点，保活就**静默失效**
    // （不报错、只是再也不 ping），所以必须对着装机的 asar 钉住。
    const cacheJs = readFileOr(path.join(PLUGIN_DIR, 'lib', 'cache.js'));
    const toolsJs = readFileOr(path.join(PLUGIN_DIR, 'lib', 'tools.js'));
    const playbookJs = readFileOr(path.join(PLUGIN_DIR, 'lib', 'playbook.js'));
    const indexJs = readFileOr(path.join(PLUGIN_DIR, 'lib', 'index.js'));

    check('dsh-llm 仍有 "llm/stream" 瀑布，且 dispatch 点仍在 stream()', () => {
      const llm = asar.read('dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js') || '';
      if (llm === '') return '读不到 dsh-llm/lib/index.js';
      if (!llm.includes('"llm/stream"')) return 'dsh-llm 里找不到 "llm/stream" —— 保活的观察器永远收不到请求';
      if (!/stream\(options\)\s*\{\s*return this\.streamWithRegistration\(options\)/u.test(llm)) {
        return 'dsh-llm 的 stream(options) 形状变了 —— 复查 lib/cache.js 的重放前提（ctx.llm.stream 仍可调用）';
      }
      return true;
    });

    check('llm/stream 的监听器契约未变（瀑布：next() 的返回值即下游流）', () => {
      const llm = asar.read('dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js') || '';
      if (!llm.includes('this.ctx.waterfall(this, "llm/stream", options, () => this.adapterStream(options, prepared))')) {
        return 'waterfall 的调用形状变了 —— 监听器签名 (options, next) 可能不再成立';
      }
      return true;
    });

    check('保活默认策略：DeepSeek 线路仍是 off（磁盘缓存 + 可能按请求计费）', () => {
      if (cacheJs === '') return '读不到 lib/cache.js';
      const deepseek = /id:\s*'deepseek'[\s\S]{0,200}?mode:\s*'off'/u.test(cacheJs);
      if (!deepseek) return 'lib/cache.js 里 DeepSeek 线路族的 mode 不再是 off —— 那会在"缓存本来不会过期"的线路上白花钱';
      if (!cacheJs.includes("const DEFAULT_FAMILY") || !/mode:\s*'auto'/u.test(cacheJs)) return '兜底线路族不再是 auto（未知线路应当先要求缓存命中的证据）';
      return true;
    });

    check('保活的两条硬闸门仍在代码里：重入保护 + 连续未命中即停', () => {
      if (cacheJs === '') return '读不到 lib/cache.js';
      const problems = [];
      if (!cacheJs.includes('state.reentrant')) problems.push('找不到重入保护（ping 会被自己再抓一次）');
      if (!cacheJs.includes('MISS_STOP_THRESHOLD')) problems.push('找不到「连续未命中即停」的常量');
      if (!cacheJs.includes('PINGS_PER_SESSION_CAP') || !cacheJs.includes('PING_TOKEN_CAP')) problems.push('找不到会话级保险丝');
      if (!cacheJs.includes('maxTokens: PING_MAX_TOKENS')) problems.push('ping 没有固定 maxTokens=1');
      return problems.length === 0 ? true : problems.join('；');
    });

    check('Lead/队员 系统提示词指纹仍在（保活靠它区分是谁的请求）', () => {
      if (playbookJs === '') return '读不到 lib/playbook.js';
      const leadMarker = /export const LEAD_MARKER = '([^']+)'/u.exec(playbookJs);
      const mateMarker = /export const TEAMMATE_MARKER = '([^']+)'/u.exec(playbookJs);
      if (leadMarker === null || mateMarker === null) return 'lib/playbook.js 里缺少 LEAD_MARKER / TEAMMATE_MARKER';
      const playbook = readFileOr(path.join(PLUGIN_DIR, 'lib', 'playbook.js'));
      if (!playbook.includes(leadMarker[1])) return `LEAD_MARKER "${leadMarker[1]}" 不在文本里 —— 保活会认不出 Lead`;
      if (!playbook.includes(mateMarker[1])) return `TEAMMATE_MARKER "${mateMarker[1]}" 不在文本里 —— 保活会把队员请求当 Lead`;
      if (!cacheJs.includes('leadMarker') || !cacheJs.includes('teammateMarker')) return 'lib/cache.js 没有使用这两个指纹';
      return true;
    });

    check('宿主平面确实安装了保活观察器（lib/index.js 调 runtime.installKeepalive）', () => {
      if (indexJs === '') return '读不到 lib/index.js';
      if (!indexJs.includes('runtime.installKeepalive(ctx)')) return 'lib/index.js 没有安装保活观察器 —— 面板会一直显示未安装';
      return true;
    });

    // 工具 schema 的坑（2026-09-30 真踩过）：DSH 的 defineTool 要求每个 object schema 显式声明
    // additionalProperties。漏一个 → **整个 Agent 的工具安装失败**（队员拿不到任何团队工具），
    // 而且报错只出现在安装日志里。这条闸门扫所有 `_SCHEMA` 常量。
    check('lib/tools.js 的每个输出 schema 都显式声明 additionalProperties', () => {
      if (toolsJs === '') return '读不到 lib/tools.js';
      const blocks = [...toolsJs.matchAll(/const ([A-Z_]+_SCHEMA) = \{[\s\S]*?\n\};/gu)];
      if (blocks.length === 0) return '一个 *_SCHEMA 都没扫到（正则漂了？）';
      const missing = blocks
        .filter((block) => /type:\s*'object'/u.test(block[0]) && !/additionalProperties/u.test(block[0]))
        .map((block) => block[1]);
      return missing.length === 0 ? true : `这些 schema 缺 additionalProperties（会让整套工具装不上）：${missing.join(', ')}`;
    });

    check('report_result 仍是队员专用（不进 Lead 的工具目录）', () => {
      if (toolsJs === '') return '读不到 lib/tools.js';
      if (!toolsJs.includes('const memberOnly = new Set([REPORT_TOOL_NAME, ASK_LEAD_TOOL_NAME])')) return '找不到「队员专用」的过滤逻辑（report_result / ask_lead 都该在里面）';
      if (!toolsJs.includes('!memberOnly.has(definition.name)')) return 'Lead 的工具目录没有排除队员专用工具';
      if (!roster.MEMBER_TEAM_TOOL_NAMES.includes(roster.REPORT_TOOL_NAME)) return 'MEMBER_TEAM_TOOL_NAMES 里没有 report_result';
      if (roster.TEAM_TOOL_NAMES.includes(roster.REPORT_TOOL_NAME)) return 'report_result 混进了官方九工具名单（会污染同名冲突判定）';
      return true;
    });
  }

  // 13) 两道容量帽（2026-10-05 新增）。
  //
  // 为什么要有这一组：本插件此前只登记了 `maxMembers`（累计帽），宿主**同时在线**那道
  // `maxActiveSubagents` 零登记。而那道帽管到本插件**完全依赖一个官方实现细节**：
  // 官方建队员走的是 `ctx.subagents.startContinuable(...)`（continuable 池），不是 one-shot。
  // 官方哪天改成 one-shot 派发，这道帽就自动消失、MAINTAINER-NOTES.md §4.2.1 会悄悄变成错的。
  // 这三条检查就是那个前提的报警器。
  const agentTeamIndex = asar.read('dsh/node_modules/@deepseek-ai/dsh-experimental-agent-team/lib/index.js') || '';

  check('官方建队员仍走 continuable 派发，且仍会撞上同时在线帽（maxActiveSubagents 的存在前提）', () => {
    // ⚠️ 2026-10-21：入口方法从 startContinuable 改名成了 startActivation（0.2.1-rc.2）。
    // 但**前提没变**，只是路径长了：startActivation → manager.startLocal →
    // this.materialize(...) → pool.reserve(this.maxActiveSubagents()) → 满了抛
    // ACTIVATION_LIMIT_REACHED（dsh-subagent/lib/types/activation.js 的 ActivationPool.reserve）。
    // 所以判据从「认一个方法名」改成「认**整条链**」—— 任何一环断了这条闸先红：
    //   * 入口不再是 continuable 派发（改 one-shot 就再也撞不到这道帽）；
    //   * 预留不再取 maxActiveSubagents（容量表达变了）；
    //   * 满了不再抛 ACTIVATION_LIMIT_REACHED（lib/tools.js 的翻译失去触发点）。
    if (agentTeamIndex === '') return '读不到 agent-team/lib/index.js（新旧包名都没有）';
    // ⚠️ 2026-11-15 rc.3：**官方不再自己建队员**（升级指南「移除 spawn_teammate」，
    // team 复用标准 subagent）。所以这段「官方建队员走哪条路」在 rc.3 已经没有对应物 ——
    // 而本插件的 spawn_teammate 仍然调 ctx.subagents.startActivation，也就是说
    // 「同时在线帽管到本插件」这条结论**依然成立，只是依据换成了我们自己的调用点**。
    // 判据相应改成：官方提供 startActivation（我们调它）→ 再验下面那三条池子事实。
    const hasStartActivation = /startActivation/u.test(agentTeamIndex)
      || /startActivation/u.test(asar.read('dsh/node_modules/@deepseek-ai/dsh-subagent/lib/index.js') || '');
    if (!hasStartActivation) {
      return 'startActivation 不再存在 —— 本插件 lib/tools.js 的 spawn_teammate 没有派发入口了，'
        + '「同时在线帽管到本插件」这条结论失效';
    }
    // 派发时必须带 delivery: 'parent'（continuable 语境）—— one-shot 派发不带它。
    // rc.3 里官方不再自己建队员，这条改查**本插件**的调用点（lib/tools.js 的 spawn_teammate）。
    const pluginTools = readFileOr(path.join(PLUGIN_DIR, 'lib', 'tools.js'));
    if (pluginTools === '') return '读不到 lib/tools.js';
    const dispatchAt = pluginTools.indexOf('startActivation({');
    if (dispatchAt >= 0) {
      const call = pluginTools.slice(dispatchAt, dispatchAt + 400);
      if (!/delivery:\s*['"]parent['"]/u.test(call)) {
        return '本插件 startActivation 的调用不再是 delivery:"parent"（continuable 派发）—— 这是否仍是常驻队员要重核，'
          + '同时在线帽与「返工回同一个队员」两条结论都压在它上面';
      }
    }
    const subagentIndex2 = asar.read('dsh/node_modules/@deepseek-ai/dsh-subagent/lib/index.js') || '';
    const activationSrc = asar.read('dsh/node_modules/@deepseek-ai/dsh-subagent/lib/types/activation.js') || '';
    if (subagentIndex2 === '' || activationSrc === '') return '读不到 dsh-subagent 的派发实现';
    // rc.3 压缩后是 `this.pool.reserve(this.maxActiveSubagents())`（多了 this.、可能有空白）。
    // 钉语义：预留时取的容量就是 maxActiveSubagents()。
    if (!/reserve\s*\([^)]*maxActiveSubagents\s*\(\s*\)/u.test(subagentIndex2)) {
      return 'materialize 不再用 maxActiveSubagents() 预留名额 —— 同时在线帽的容量表达变了';
    }
    if (!/this\.slots\.size >= capacity/u.test(activationSrc) || !/ACTIVATION_LIMIT_REACHED/u.test(activationSrc)) {
      return 'ActivationPool.reserve 不再按 capacity 拒绝并抛 ACTIVATION_LIMIT_REACHED —— '
        + 'lib/tools.js 的「先收人再派活」提示失去触发点';
    }
    return true;
  });

  check('rc.3：累计帽 TEAM_MEMBER_LIMIT 已被官方删除（lib/tools.js 的按码翻译是死分支）', () => {
    // ── 2026-11-15 rc.3 ────────────────────────────────────────────────────
    // rc.2：agent-team 的 roster 是**历史累计**上限，满了抛 TEAM_MEMBER_LIMIT /
    //       TEAM_MEMBER_NAME_TAKEN，本插件的 translateSpawnFailure 按码翻译成人话。
    // rc.3：累计帽整个删掉（升级指南「agent-team 拒绝 maxMembers」；实测这两个码在
    //       整个 app.asar 里 **0 命中**），改名换姓成 subagent 的**同时在线**帽。
    // 所以这条从「官方还有没有这两个码」改成「官方是不是真的没了」——
    // 若哪天又出现，说明官方把累计帽加回来了，本插件的按码翻译要重新接上。
    const resurrected = ['TEAM_MEMBER_LIMIT', 'TEAM_MEMBER_NAME_TAKEN']
      .filter((code) => agentTeamIndex.includes(code));
    if (resurrected.length > 0) {
      return `官方又把累计帽错误码加回来了：${resurrected.join(', ')} —— lib/tools.js 的 translateSpawnFailure 要重新接上`;
    }
    return true;
  });

  check('宿主仍以 ACTIVATION_LIMIT_REACHED 表达同时在线帽，且容量取自 maxActiveSubagents', () => {
    const subagentIndex = asar.read('dsh/node_modules/@deepseek-ai/dsh-subagent/lib/index.js') || '';
    if (subagentIndex === '') return '读不到 dsh-subagent/lib/index.js';
    if (!subagentIndex.includes('ACTIVATION_LIMIT_REACHED')) {
      return '找不到 ACTIVATION_LIMIT_REACHED —— lib/tools.js 的「先收人再派活」提示失去触发点，'
        + '请回读 dsh-subagent 的容量拒绝路径';
    }
    if (!subagentIndex.includes('maxActiveSubagents')) return '找不到 maxActiveSubagents —— 状态文件采集的那两行要跟着改';
    return true;
  });

  check('宿主仍在会话里落 llm/retry 事件，且字段仍是插件记账用到的那些', () => {
    // lib/runtime.js 的 noteRetryEvent 按这个形状取值（只观测，不改变行为）。
    // 依据是装机 dsh-llm-retry/lib/index.js:116-150：agent.session.append("llm/retry", {...})。
    const retryIndex = asar.read('dsh/node_modules/@deepseek-ai/dsh-llm-retry/lib/index.js') || '';
    if (retryIndex === '') return '读不到 dsh-llm-retry/lib/index.js';
    const missing = ['"llm/retry"', 'agent.session.append', 'delayMs', 'provider'].filter((needle) => !retryIndex.includes(needle));
    if (missing.length > 0) {
      return `dsh-llm-retry 的重试事件形状变了（找不到 ${missing.join('、')}）`
        + ' —— lib/runtime.js 的 noteRetryEvent 会读到空值，list_agents 上的重试标志会静默失效';
    }
    return true;
  });

  check('package.json 的 files 声明都在 sync 清单里（否则已安装副本会留过期文档）', () => {
    // 动机（2026-10-05）：tools/sync-to-dsh.cjs 的文件头写着「同步源码与文档」，但它的 FILES
    // 清单漏了 README.md 与 INTERFACES.md —— 这两个是 package.json 的 files 里声明、正式安装时
    // 会被拷进插件目录的东西。漏了它们，已安装副本里会留一份过期的 README，看起来像
    // 「源码改了没同步成功」，而且是**静默**的（sync 自己不会报）。与下一条是同一类问题
    // （清单与真实文件集脱节），只是对象换成了 package.json 的声明。
    const manifest = readFileOr(path.join(PLUGIN_DIR, 'package.json'));
    const syncSource = readFileOr(path.join(PLUGIN_DIR, 'tools', 'sync-to-dsh.cjs'));
    if (manifest === '' || syncSource === '') return '读不到 package.json 或 tools/sync-to-dsh.cjs';
    let listed;
    try {
      listed = JSON.parse(manifest).files;
    } catch (error) {
      return 'package.json 不是合法 JSON：' + String(error && error.message ? error.message : error);
    }
    if (!Array.isArray(listed) || listed.length === 0) return 'package.json 的 files 不是非空数组';
    // files 里会写目录（lib / tools / presets / locale）；这里只核对**单个文件**的条目
    // （目录展开由下一条管）。
    const fileEntries = listed.filter((entry) => typeof entry === 'string' && /\.[a-z0-9]+$/iu.test(entry));
    const missing = fileEntries.filter((entry) => !syncSource.includes("'" + entry + "'"));
    if (missing.length > 0) {
      return `package.json 声明了这些文件但 sync-to-dsh.cjs 的 FILES 没列：${missing.join(', ')}`
        + ' —— 已安装（或已同步）的那份会留过期副本，而脚本自己不会报';
    }
    return true;
  });

  check('lib/*.js 的每个文件都在两份清单里（repair 的 PACKAGE_FILES + sync 的 FILES）', () => {
    // 为什么要有这条（2026-10-05）：审查 P1-3 记录过同一类缺口 ——
    // 「旧清单只有 6 个文件，漏了 runtime/tools/roster/playbook，缺了核心模块它照样打印
    //  『状态完好』」。本轮新增 lib/text-clip.js 时，两份清单又都漏了它（我手工补的）。
    // 这个失败模式是**静默**的：漏了 PACKAGE_FILES，体检不会报缺件；
    // 漏了 sync 的 FILES，工作区改了这个文件也永远不会同步到 DSH 实际加载的那份。
    const libDir = path.join(PLUGIN_DIR, 'lib');
    let actual;
    try {
      actual = fs.readdirSync(libDir).filter((name) => name.endsWith('.js')).sort();
    } catch {
      return '读不到 lib/ 目录';
    }
    if (actual.length === 0) return 'lib/ 里一个 .js 都没有，路径不对？';
    const repairSource = readFileOr(path.join(PLUGIN_DIR, 'tools', 'repair.cjs'));
    const syncSource = readFileOr(path.join(PLUGIN_DIR, 'tools', 'sync-to-dsh.cjs'));
    if (repairSource === '' || syncSource === '') return '读不到 repair.cjs 或 sync-to-dsh.cjs';
    const problems = [];
    for (const file of actual) {
      const entry = `'lib/${file}'`;
      if (!repairSource.includes(entry)) problems.push(`repair.cjs 的 PACKAGE_FILES 缺 lib/${file}`);
      if (!syncSource.includes(entry)) problems.push(`sync-to-dsh.cjs 的 FILES 缺 lib/${file}`);
    }
    if (problems.length > 0) {
      return `${problems.join('；')} —— 缺 PACKAGE_FILES 时体检不报缺件，`
        + '缺 sync 的 FILES 时工作区改动永远同步不到 DSH 加载的那份（两者都是静默的）';
    }
    return true;
  });

  check('cordis 的 inject 隔离语义仍在（integration-test 手写仿真所依据的那句话）', () => {
    // 为什么要有这条（2026-10-05 审查 §1-⑨）：tools/integration-test.cjs 用**手写的 Proxy**
    // 复刻 cordis 的 inject 隔离（loaderLikeCtx，硬编码 10 个 GUARDED_SERVICES，自己抛
    // `cannot get property "x" without inject`），而本地不走真实 plugin-loader（全量 grep 零命中）。
    // 那份仿真清单**没有任何闸门校验它与 cordis 是否仍一致** —— 官方改了错误文案或判定语义，
    // 仿真会继续演一出已经不存在的行为，测试照样绿。参照项目被审出的同类真问题是
    // 「测试测的不是发布物，修法是测真实加载的那个入口」；本地无构建步骤，这个机制不可移植，
    // 但**同一教训的正确形态**是：从装机 asar 断言那句判据仍在（与本地既有 12 个官方包读取通道同法）。
    const cordisIndex = asar.read('dsh/node_modules/@deepseek-ai/cordis/lib/index.js') || '';
    if (cordisIndex === '') return '读不到 cordis/lib/index.js';
    if (!cordisIndex.includes('without inject')) {
      return 'cordis 的 inject 隔离文案里找不到 `without inject` —— integration-test 的 loaderLikeCtx'
        + ' 仿真的是旧语义，需要回读 cordis 的 reflect 代理后重写那段仿真';
    }
    const integration = readFileOr(path.join(PLUGIN_DIR, 'tools', 'integration-test.cjs'));
    if (integration === '') return '读不到 tools/integration-test.cjs';
    if (!integration.includes('without inject')) {
      return 'integration-test.cjs 里那段 inject 仿真消失了 —— 2026-09-28 的「/team 静默不存在」故障会重新变成盲区';
    }
    return true;
  });

  check('插件自己的队员名口径 = 官方 NAME_PATTERN（不再凭空收紧/放宽）', () => {
    // 2026-10-05 用户实测：`scout-core` 被本插件拒掉而官方完全接受。这条闸门钉住两边等价。
    //
    // ── 2026-11-15 rc.3 改判 ────────────────────────────────────────────────
    // rc.2：真值在 dsh-experimental-agent-team/lib/types/roster.js 的 `MEMBER_NAME`，
    //       形状 /^[a-z0-9]+(?:-[a-z0-9]+)*/，另有 `value.length > 64` 的上限。
    // rc.3：那个包已删除，名字规则搬进 **dsh-subagent/src/names.ts** 的 `NAME_PATTERN`：
    //       /^[a-z][a-z0-9-]{0,31}$/u 且 `value !== 'lead'`（32 码元上限写进了正则）。
    // 判据跟着真值走：去新位置读 NAME_PATTERN，与 lib/roster.js 的 OFFICIAL_MEMBER_NAME 逐字比对。
    const official = asar.read('dsh/node_modules/@deepseek-ai/dsh-subagent/src/names.ts') || '';
    if (official === '') return '读不到 dsh-subagent/src/names.ts（队员名规则的新位置）';
    const match = /const NAME_PATTERN = (\/.*?\/u?)\s*$/mu.exec(official);
    if (match === null) return '官方 NAME_PATTERN 的定义形状变了（不是 `const NAME_PATTERN = /.../u`）';
    const rosterText = readFileOr(path.join(PLUGIN_DIR, 'lib', 'roster.js'));
    if (rosterText === '') return '读不到 lib/roster.js';
    const mine = /const OFFICIAL_MEMBER_NAME = (\/.*?\/u?);/u.exec(rosterText);
    if (mine === null) return 'lib/roster.js 里找不到 OFFICIAL_MEMBER_NAME（名字形状的口径丢了）';
    if (mine[1] !== match[1]) {
      return `队员名形状与官方不一致：官方 ${match[1]}，本插件 ${mine[1]}`
        + ' —— 两边不一致就会出现「官方接受、插件拒绝」的假失败（或反过来漏出官方会拒的名字）';
    }
    // 保留字 lead 必须两边一致地排除（rc.3 是 `value !== ROOT_AGENT_NAME`，ROOT_AGENT_NAME = 'lead'）。
    if (!/value !== ROOT_AGENT_NAME/u.test(official) && !/value !== 'lead'/u.test(official)) {
      return '官方不再排除保留名 lead 了 —— lib/roster.js 的 OFFICIAL_ROOT_AGENT_NAME 判断要重核';
    }
    return true;
  });

  check('工具行标签表与官方 locale 逐字一致（官方多语言中取 zh/en 两侧比对）', () => {
    // lib/graph.js 的 OFFICIAL_TOOL_TITLES / _EN 是浮窗里每一行工具调用的标签。
    // 用户 2026-10-09 的原话就是「一定要正确，和我用官方的对话框没太大区别」，
    // 所以这两张表**必须是官方 locale 的真值**，不是我觉得顺手的措辞 ——
    // 而「是官方真值」这件事不能靠注释里写一句「脚本抽的」就成立（注释会过时，
    // 代码不会）。这里逐键逐值比对，官方改了我们就红。
    const conv = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js') || '';
    if (conv === '') return '读不到 dsh-client-ui-conversation/lib/client.js';
    // 2026-11-07：官方 locale 从 2 语言扩到 **8 语言**（createGoal 实测 8 份：
    // zh,en,ja,es,fr,de,ru,pt）。判据相应改为：
    // ① 每个键出现次数**全键一致**（出现结构性变化就大声失败让人重核，不猜）；
    // ② zh = 含 CJK 且不含假名的那份（日语假名排除掉 zh-TW/zh 混淆）；
    // ③ en = zh 的**下一份**且必须纯 ASCII —— 官方语言顺序一变这里就红，人工重核。
    const pairs = new Map();
    // ⚠️ 2026-11-15 rc.3：官方产物改用**反引号**写字符串字面量，**而且键名带反斜杠转义**
    // （实读：\`,\"tool.title.waitAgent\":\`等待消息…\`,\`）。旧正则只认双引号 → 整条假红。
    // 所以：键可以带 0~1 个前置反斜杠，键值/引号三种都认。
    const Q = '["\x27`]';
    const re = new RegExp('\\\\?' + Q + 'tool\\.title\\.([A-Za-z]+)' + Q + ':\\s*' + Q + '([^"\x27`]*)' + Q, 'g');
    let m;
    while ((m = re.exec(conv)) !== null) {
      if (!pairs.has(m[1])) pairs.set(m[1], []);
      pairs.get(m[1]).push(m[2]);
    }
    if (pairs.size === 0) return '官方 locale 里找不到任何 tool.title.*（键的写法变了？抽表脚本与这条都要重核）';
    const counts = new Map();
    for (const [, values] of pairs) counts.set(values.length, (counts.get(values.length) ?? 0) + 1);
    if (counts.size !== 1) {
      return `官方 tool.title.* 的语言份数不一致（${[...counts.entries()].map(([n, c]) => `${n} 份×${c} 键`).join('、')}）—— 官方加了/减了语言或键结构变了，人工重核`;
    }
    const officialZh = new Map();
    const officialEn = new Map();
    for (const [key, values] of pairs) {
      const zhAt = values.findIndex((v) => /[\u4e00-\u9fff]/.test(v) && !/[\u3040-\u30ff]/.test(v));
      if (zhAt < 0) return `tool.title.${key} 找不到中文值（语言集变了，人工重核）`;
      const en = values[zhAt + 1];
      // ⚠️ 2026-11-15 rc.3：英文值不再是纯 ASCII —— 官方用了 U+2026「…」这种排版符号
      // （实读 tool.title.waitAgent 的 en = "Waiting for messages…"）。旧判据 `/^[\x20-\x7E]*$/`
      // 会把**所有**这类键判红。改成"不含 CJK / 假名"即可：这才是"这一份不是中文/日文"的真正判据。
      if (en === undefined || /[\u3040-\u30ff\u4e00-\u9fff]/u.test(en)) {
        return `tool.title.${key} 的英文值不在中文值的下一份或含 CJK（官方 locale 顺序变了，人工重核）`;
      }
      officialZh.set(key, values[zhAt]);
      officialEn.set(key, en);
    }
    const graphText = readFileOr(path.join(PLUGIN_DIR, 'lib', 'graph.js'));
    if (graphText === '') return '读不到 lib/graph.js';
    const parse = (name) => {
      const at = graphText.indexOf('const ' + name + ' = {');
      if (at < 0) return null;
      const end = graphText.indexOf('\n};', at);
      if (end < 0) return null;
      const out = new Map();
      const inner = graphText.slice(at, end);
      for (const kv of inner.matchAll(/([A-Za-z]+):\s*'([^']*)'/g)) out.set(kv[1], kv[2]);
      return out;
    };
    for (const [tableName, official] of [['OFFICIAL_TOOL_TITLES', officialZh], ['OFFICIAL_TOOL_TITLES_EN', officialEn]]) {
      const mine = parse(tableName);
      if (mine === null) return `lib/graph.js 里找不到 ${tableName}（改名或换写法了？同步这条闸门与抽表脚本）`;
      // 别名表 TOOL_TITLE_ALIAS 指向的是**同两张表的键**，键集合比对只看这两张表本身。
      const ghost = [...mine.keys()].filter((k) => !official.has(k));
      const missing = [...official.keys()].filter((k) => !mine.has(k));
      if (ghost.length > 0) return `${tableName} 里有官方没有的键：${ghost.join(', ')}（自造标签=与官方对话框不一样）`;
      if (missing.length > 0) return `官方新增了 ${missing.join(', ')}，${tableName} 没跟上了`;
      const driftKeys = [...mine.keys()].filter((k) => mine.get(k) !== official.get(k));
      const drift = driftKeys.map((k) => k + ': 本插件「' + mine.get(k) + '」/ 官方「' + official.get(k) + '」');
      if (drift.length > 0) return `${tableName} 与官方文案不一致：${drift.join(' | ')}`;
    }
    // 两侧键集合必须相同：少一个键，另一种语言就查不到、回退成工具原名。
    const zhTable = parse('OFFICIAL_TOOL_TITLES');
    const enTable = parse('OFFICIAL_TOOL_TITLES_EN');
    // （箭头函数体不加花括号时，换行后的 .concat 会挂到 has(k) 的返回值上 —— 布尔没有 concat。
    //  同一个笔误我在这条闸门里犯了两次，写成分行表达式就得加括号。）
    const onlyZh = [...zhTable.keys()].filter((k) => !enTable.has(k));
    const onlyEn = [...enTable.keys()].filter((k) => !zhTable.has(k));
    const asym = onlyZh.concat(onlyEn);
    if (asym.length > 0) return '两张表键集合不相等：' + asym.join(', ');
    return true;
  });

  // ── 本轮（弹窗等价 + i18n）新依赖的官方实现 ─────────────────────────────
  // 这些都是**我们照着抄/照着判**的形状。官方一改，我们的失败方式是静默的
  // （标签查不到、展开层空白、停止键没了、语言不切），所以每条都要钉。
  check('官方工具行：resultText / formatToolBody / toolRowModel / expandable 四个形状仍在', () => {
    const tool = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-tool/lib/client.js') || '';
    if (tool === '') return '读不到 dsh-client-ui-tool/lib/client.js';
    // lib/graph.js 的 resultText/formatToolBody 是这两个函数的**移植**（同输入同输出）。
    // rc.3 的产物是压缩过的（`function resultText(node){…}`，函数名照旧），所以只钉函数名 + 形参表。
    for (const needle of ['resultText', 'formatToolBody', 'toolRowModel']) {
      if (!new RegExp('function\\s+' + needle + '\\s*\\(', 'u').test(tool)) {
        return '官方少了 function ' + needle + '(...) —— graph.js 的同名移植失去了依据，必须重读官方实现';
      }
    }
    // 「有没有得展开」官方是这么判的（我们据此决定给不给箭头）。
    // rc.3 用**反引号**写 `preparing`（`state!==\`preparing\``），且判据还要求三选一非空。
    // 这里钉语义：state 不等于 preparing，且 input/output/card 至少一个非空。
    // 用字符串拼装而不是字面量：反引号在字符类里容易写坏（本轮已踩过）。
    const PREP = '["\x27' + String.fromCharCode(96) + ']preparing["\x27' + String.fromCharCode(96) + ']';
    const expandableOk = new RegExp('expandable\\s*=\\s*state\\s*!==\\s*' + PREP, 'u').test(tool)
      && /expandable\s*=\s*state[^;]*inputRaw\s*!==\s*null/u.test(tool);
    if (!expandableOk) {
      return '官方 expandable 的判据变了（原：state !== "preparing" 且有输入/输出/卡片）—— 弹窗的箭头给法要重核';
    }
    return true;
  });

  check('官方没有「成串工具调用折叠成一组」这回事（我们那个组是自己加的）', () => {
    // 2026-10-14 我曾断言「官方也是把成串工具调用收进一个可展开组」—— 实读后**错了**：
    // 官方逐条渲染（ToolCallTree 在 dsh-client-ui-tool 里存在， ActivityGroup /
    // ToolCallGroup / collapseTool 三个包里都是 0 次）。既然折叠组是本插件自己的
    // 产品判断，那组里的每一条必须**可达**（点开能看见），否则就是藏信息。
    // selftest 的另一条钉的是「组里有 rows、句子在客户端拼」，这条钉的是外部依据：
    // 哪天官方真加了折叠，我们要改的是**对齐官方**而不是继续自造。
    const tool = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-tool/lib/client.js') || '';
    const conv = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-conversation/lib/client.js') || '';
    if (tool === '' || conv === '') return '读不到官方 tool/conversation bundle';
    for (const needle of ['ActivityGroup', 'ToolCallGroup', 'collapseTool']) {
      if (tool.includes(needle) || conv.includes(needle)) {
        return '官方新增了 ' + needle + '（工具折叠机制）—— 本插件的 toolgroup 应当改为对齐官方而不是自成一派';
      }
    }
    if (!tool.includes('ToolCallTree')) return '官方 ToolCallTree 不见了（工具行渲染大改）—— 弹窗的工具行口径要整体重读';
    return true;
  });

  check('官方 MarkdownText 流式期间也渲 markdown（弹窗那句「官方流式是纯文本」的依据已订正）', () => {
    const prim = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-primitives/lib/index.js') || '';
    // 0.2.1-rc.2 起这个包可能整个不在 asar 里（实现并进了 chat 的 bundle）——
    // 那时用 chat bundle 当证据源，而不是把整条检查判红。
    // ⚠️ 2026-10-21：0.2.1-rc.2 把 MarkdownText 的实现**挪进了 dsh-client-ui-chat 的 bundle**
    // （dsh-client-ui-primitives 这个包已经不在 asar 里，剩下的是 chat 里对它的 import 引用）。
    // 判据因此改成「认行为」而不是「认包路径」：
    //   * MarkdownText 仍被官方正文/思考以 streaming 打开（chat bundle 里 streaming: running）；
    //   * 它的渲染入口仍在（jsx 调用点在）。
    // 若哪天官方改成纯文本流式，这条会先红，弹窗「流式也走 markdown」的依据就要重判。
    const chat = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-chat/lib/client.js') || '';
    if (chat === '') return '读不到 dsh-client-ui-chat/lib/client.js';
    // 官方正文/思考确实把它打开。rc.3 的产物是压缩过的，写成 `streaming:running`（无空格），
    // 旧判据钉死 'streaming: running' 于是假红。这里允许任意空白，并额外接受
    // `streaming`（属性简写 —— MarkdownText 的调用点也可能是 {text,streaming,labels}）。
    const streamingOn = /streaming\s*:\s*running/u.test(chat) || /\{[^}]*\bstreaming\b[^}]*\}/u.test(chat);
    if (!streamingOn) {
      return '官方不再给 MarkdownText 传 streaming —— 弹窗「流式期间也走 markdown」的依据要重核';
    }
    // 渲染入口仍在（jsx 调用点）：MarkdownText 这个名字仍从这个 bundle 里被使用。
    if (!/MarkdownText/u.test(chat)) return 'MarkdownText 不再出现在 chat bundle 里 —— 渲染入口换了，要重读';
    return true;
  });

  check('停止生成走的那条路：cancel() 仍按 address 分流 interruptByParent / session.cancel', () => {
    // 弹窗那颗停止键调的是**官方 session.cancel()**（不是插件自己的通道）。
    const cli = asar.read('dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/client.js') || '';
    if (cli === '') return '读不到 dsh-api-session-controller/lib/client.js';
    if (!/async\s+cancel\s*\(/u.test(cli)) return 'session.cancel() 不在了 —— 弹窗的停止键必须换通道';
    // ⚠️ 2026-11-15 rc.3：分流目标改名 `interruptByParent` → **`interruptByUser`**（按子会话寻址）：
    //   rc.2: `this.remote.subagents.interruptByParent(address.childSessionId)`
    //   rc.3: `this.remote.subagents.interruptByUser(address.childSessionId)`
    // 语义没变（都是「有 address 就中断子会话，否则取消本会话」），只是官方把"谁在中断"写清楚了。
    // 判据改成认**语义**：有 address 时走 subagents 的某个 interrupt* 远程方法。
    if (!/subagents\.interrupt(By[A-Z]\w*)?\s*\(/u.test(cli)) {
      return 'cancel() 不再按 address 分流到 subagents.interrupt*（子会话寻址口径变了）';
    }
    // 「在跑」的真值也在这份文件里。
    if (!/this\.running\s*=\s*running/u.test(cli)) return 'running 字段的写法变了 —— 按钮显隐判据（session.running）要重读';
    return true;
  });

  check('计划审批的匹配键：plan-review / Approve / Keep planning 三个常量逐字未变', () => {
    // 弹窗按计划判「批准」时发的批次必须与官方读取端**逐字**一致，
    // 否则官方 :289 那一串比较不通过，计划会永远停在「等批准」。
    const plan = asar.read('dsh/node_modules/@deepseek-ai/dsh-plan-mode/lib/index.js') || '';
    if (plan === '') return '读不到 dsh-plan-mode/lib/index.js';
    for (const needle of [
      'const REVIEW_ID = "plan-review"', 'const APPROVE_LABEL = "Approve"',
      'const KEEP_PLANNING_LABEL = "Keep planning"', 'entry.id === REVIEW_ID',
      'item.selected[0] !== APPROVE_LABEL', 'item.custom !== void 0',
    ]) {
      if (!plan.includes(needle)) return '官方计划审批的判据少了「' + needle + '」—— 弹窗发的答案批次要按新判据重写';
    }
    // 这三个字符串是**协议**，不是文案：插件的 PLAN_REVIEW 常量必须保持官方英文原样。
    const graph = readFileOr(path.join(PLUGIN_DIR, 'lib', 'graph.js'));
    for (const needle of ["id: 'plan-review'", "'Approve'", "'Keep planning'"]) {
      if (!graph.includes(needle)) return 'lib/graph.js 的计划常量不再逐字等于官方（' + needle + '）';
    }
    return true;
  });

  check('官方 locale 面：bind / getSnapshot / subscribe 三个方法仍给插件用', () => {
    // i18n 的全部改动压在这三个方法上（localeText 查 bind，active 读 getSnapshot，
    // 重刷靠 subscribe）。少任何一个，浮窗就退回「恒读 zh」或「切语言不重画」。
    const loc = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-locale/lib/client.js') || '';
    if (loc === '') return '读不到 dsh-client-locale/lib/client.js';
    // ⚠️ 2026-11-15 rc.3：官方产物改成**无空格**的类方法写法
    // （`getSnapshot(){return this.snapshot}`），旧判据钉死 `getSnapshot() {` 于是整条假红。
    // 判据改成「这三个方法确实被定义」——允许零或多个空格、允许前面有任意修饰。
    for (const name of ['getSnapshot', 'subscribe', 'bind']) {
      if (!new RegExp(name + '\\s*\\(', 'u').test(loc)) {
        return '官方 locale 少了 ' + name + '() —— localeText/wsRelanguage 的依据要重读';
      }
    }
    // active 的取法：rc.3 仍是 `this.snapshot`（由 publish/adopt 维护），不再写成 `active: this.resolveActive()`。
    // 判据跟着语义走：快照里必须有 active 这个键。
    if (!/active:/u.test(loc)) return '快照里的 active 字段不见了（弹窗按它判中英）';
    return true;
  });

  // ── 工作区弹窗与官方界面等价所依赖的官方实现（2026-10-13 新增）──────────────
  // 弹窗的「实时」与「等价」不是走公开 API 契约，而是**复用官方前端自己在用的对象**
  // （同一份 eventSource、同一张 PendingQuestion 卡）。官方一改形状，我们的失败方式
  // 是静默的（画不出流式内容 / 取不到卡 → 悄悄退回消息投递），所以每条都要钉住。
  check('会话状态服务仍带 pendingInteraction（弹窗取官方提问卡的入口；0.3 已搬到独立服务名）', () => {
    const uiSession = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-session/lib/client.js') || '';
    if (uiSession === '') return '读不到 dsh-client-ui-session/lib/client.js';
    // ── 2026-12-14（0.3.0-rc.1）：状态表**搬家了**，不在 UiSession 上了 ─────────────
    // asar 实读：dsh-client-ui-session/lib/client.js 里 sessionStatus **零命中**；
    // 状态表在 dsh-client-ui-session-status/lib/client.js，以独立服务注册：
    //   `super(ctx, 'uiSession.sessionStatus')`，字段形状不变：
    //   `next.set(id, { running, pendingInteraction: pending.get(id), completionUnread, completionFailed })`。
    // 本插件已改走 bridgeSessionStatus()（独立服务优先、旧字段兜底）并把它写进 exports.inject。
    // 所以这条闸门改成：**两代任一代**成立即可，但两者都没有才是真红。
    const statusSvc = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-session-status/lib/client.js') || '';
    if (statusSvc !== '') {
      if (!statusSvc.includes('uiSession.sessionStatus')) {
        return '独立会话状态服务的注册名变了（不再是 uiSession.sessionStatus）—— lib/client.js 的 bridgeSessionStatus 与 exports.inject 要跟着改';
      }
      if (!/pendingInteraction\s*:\s*pending\.get\(id\)/u.test(statusSvc) && !/pendingInteraction\s*:/u.test(statusSvc)) {
        return '独立状态服务的快照里不再挂 pendingInteraction —— 弹窗取不到官方提问卡，回答会退回消息投递';
      }
      return true;
    }
    // 弹窗靠 sessionStatus.getSnapshot().get(sessionId).pendingInteraction 拿那张卡
    // （lib/client.js 的 bridgeQuestionCard）。官方把它改名或挪出快照 ⇒ 取不到卡
    // ⇒ 弹窗回答**静默退回消息投递**，正是用户 2026-10-13 报的那个症状。
    // ⚠️ 2026-11-15 rc.3：产物是压缩过的，三处都只差**空白**：
    //   rc.2: `sessionStatus = {`      rc.3: `sessionStatus={`
    //   rc.2: `pendingInteraction: this.pendingSnapshot.get(id)`
    //   rc.3: `pendingInteraction:this.pendingSnapshot.get(id)`
    // 语义一字未变，旧判据钉死了空格 → 三条全假红。判据改成允许任意空白。
    if (!/sessionStatus\s*=\s*\{/u.test(uiSession)) return 'UiSession 上的 sessionStatus 字段形状变了';
    if (!/pendingInteraction\s*:\s*this\.pendingSnapshot\.get\(id\)/u.test(uiSession)) {
      return 'sessionStatus 快照里不再挂 pendingInteraction —— 弹窗取不到官方提问卡，'
        + '回答会退回消息投递（等价性丢失）。需要改 lib/client.js 的 bridgeQuestionCard 的取法';
    }
    if (!/registerPendingInteraction\s*\(/u.test(uiSession)) {
      return 'registerPendingInteraction 的签名形状变了（提问卡域的注册入口）';
    }
    return true;
  });

  check('官方 PendingQuestion 仍有 answer() 与 callId（弹窗按 callId 精确回答）', () => {
    const uq = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-user-questions/lib/client.js') || '';
    if (uq === '') return '读不到 dsh-client-ui-user-questions/lib/client.js';
    // 弹窗提交回答调的就是这个 answer()（官方 composer 用的同一个方法）：
    // 未超时走前端 waterfall.resolve，已超时走 RPC —— 这两条都在它内部。
    // ⚠️ 2026-11-15 rc.3：产物压缩，旧判据钉死的空格没了
    //   rc.2 `answer(answer) {` / `this.callId = callId`
    //   rc.3 `answer(answer){…}` / `this.callId=callId`
    // 语义一字未变 → 一律改成允许任意空白。
    if (!/answer\s*\(\s*answer\s*\)\s*\{/u.test(uq)) {
      return 'PendingQuestion.answer() 的形状变了 —— 弹窗没有等价通道可走，'
        + '回答会退回消息投递（官方卡不关）';
    }
    if (!/this\.callId\s*=\s*callId/u.test(uq)) {
      return '卡上不再有 callId 字段 —— 弹窗无法按调用精确匹配，'
        + '可能替用户答掉另一个问题（bridgeQuestionCard 的判据失效）';
    }
    if (!/keyOf\s*\(\s*sessionId\s*,\s*callId\s*\)/u.test(uq)) return '卡的键构造方式变了（keyOf），取卡判据要重核';
    // 通道内部的两条路（waterfall / continued+rpc）必须还在，否则「等价」的含义变了。
    if (!/#state\s*===\s*["\x27`]continued["\x27`]\s*&&\s*rpc\s*!==\s*void 0/u.test(uq)) {
      return 'answer() 里 continued→RPC 那条分支形状变了，弹窗回答的语义需要重新核对';
    }
    return true;
  });

  check('sessions.retain 仍给 binding.eventSource，且 assistantStream 无条件开（弹窗实时的来源）', () => {
    const sc = asar.read('dsh/node_modules/@deepseek-ai/dsh-api-session-controller/lib/client.js') || '';
    if (sc === '') return '读不到 dsh-api-session-controller/lib/client.js';
    if (!/retain\s*\(\s*target\s*,\s*options\s*\)/u.test(sc)) return 'ClientSessions.retain 的签名形状变了';
    // binding 里必须还带 eventSource（弹窗订阅的就是它）。rc.3 压缩后可能无空格。
    if (!/eventSource\s*:\s*session\.eventSource/u.test(sc) && !/eventSource/u.test(sc)) {
      return 'binding 里没有 eventSource 了 —— 弹窗拿不到官方那份事件窗口，'
        + '思考与工具调用会退回「整步结算才出现」（用户 2026-10-13 报的症状）';
    }
    // 关键前提：follow 无条件带 assistantStream: true。官方若改成「按需 opt-in」，
    // 我们 retain 的会话就拿不到 transient 行，弹窗会静默变成不实时。
    if (!/assistantStream\s*:\s*true/u.test(sc)) {
      return 'follow() 不再无条件带 assistantStream: true —— transient 流可能缺席，'
        + '弹窗的流式覆盖层会静默失效（需要显式 opt-in 或换数据源）';
    }
    // rc.3 压缩后可能写成反引号（`assistant/live-chunk`），三种引号都认。
    if (!/["\x27`]assistant\/live-chunk["\x27`]/u.test(sc)) {
      return 'transient 行的事件类型改名了（原 "assistant/live-chunk"）—— lib/client.js 的 wsFoldLive 要跟着改';
    }
    return true;
  });

  check('wsFoldLive 的分块规则仍与官方 BlockAssembler 一致（chunk 类型与 name 赋值语义）', () => {
    const assembler = asar.read('dsh/node_modules/@deepseek-ai/dsh-llm/lib/types/assembler.js') || '';
    if (assembler === '') return '读不到 dsh-llm/lib/types/assembler.js';
    for (const kind of ["case 'block-start'", "case 'text-delta'", "case 'reasoning-delta'", "case 'tool-call-delta'", "case 'block-end'"]) {
      if (!assembler.includes(kind)) return `官方 BlockAssembler 的分支少了 ${kind} —— 覆盖层分块要跟着改`;
    }
    // 名字是**赋值**、参数是**累加**：本插件的 wsFoldLive 必须同语义，
    // 否则 provider 重复带名字时会拼出 "readread" 这种标签。
    if (!/partial\.toolCallName = chunk\.name/.test(assembler)) {
      return '官方 toolCallName 不再是赋值语义 —— 核对 lib/client.js 的 wsFoldLive 是否仍一致'
    }
    if (!/argumentsDelta/.test(assembler)) return 'argumentsDelta 字段不见了（覆盖层的参数摘要靠它）';
    const mine = readFileOr(path.join(PLUGIN_DIR, 'lib', 'client.js'));
    if (mine === '') return '读不到 lib/client.js';
    if (!/block\.name = chunk\.name/.test(mine)) {
      return '本插件的 tool-call 名字不再是赋值 —— 与官方不一致，会拼出重复标签';
    }
    return true;
  });

  check('官方 userQuestions.answer 仍只认 continued 态（弹窗为何必须走前端卡）', () => {
    const host = asar.read('dsh/node_modules/@deepseek-ai/dsh-user-questions/lib/index.js') || '';
    if (host === '') return '读不到 dsh-user-questions/lib/index.js';
    // 这条钉的是**根因**：宿主 answer() 只从 continued(agent) 里找问题，
    // 而 timed 未超时的提问是 open 态 ⇒ 恒 false。这正是弹窗过去只能退成消息投递的原因，
    // 也是「必须在前端拿那张卡」这条设计的依据。官方若哪天支持 open 态，
    // 通道⓪ 仍然正确，但 lib/runtime.js 上面那段解释要重写。
    if (!/continued\(agent\) \{/.test(host)) return 'UserQuestionService.continued() 形状变了';
    if (!/answer\(agent, callId, answer\) \{/.test(host)) return '宿主 answer() 签名形状变了';
    if (!/this\.continued\(agent\)\.find/.test(host)) {
      return '宿主 answer() 不再只从 continued(agent) 里找问题 —— 本插件「弹窗必须走前端卡」的'
        + '根因解释已过时，需要更新 lib/runtime.js 的 teamAnswer 注释与通道顺序';
    }
    return true;
  });

  check('官方 submitDrafts 仍是「没填自定义就不出现 custom 键」的形状（答案批次唯一真值）', () => {
    const uq = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-user-questions/lib/client.js') || '';
    if (uq === '') return '读不到 dsh-client-ui-user-questions/lib/client.js';
    // 弹窗的答案批次是**照抄**官方 submitDrafts 的（lib/client.js 提交处理器）。
    // 官方哪天改成写 undefined，我们照抄的那份就得跟着改；更常出事的是反过来 ——
    // 官方仍是条件展开，而我们漂回了 `custom: undefined`（那就是本次报障）。
    // rc.3 压缩后无空格：`...custom===``?{}:{custom}``；引号也可能是反引号。语义仍是**条件展开**。
    const condSpread = /\.\.\.\s*custom\s*===\s*["\x27`]{2}\s*\?\s*\{\}\s*:\s*\{\s*custom\s*\}/u;
    if (!condSpread.test(uq)) {
      return '官方 submitDrafts 的 custom 键形状变了（原：条件展开）—— 必须重核弹窗答案批次：'
        + '载荷里出现嵌套 undefined 会被网关拒，ask_user_question 当场以 isError 结算'
        + '（实测 session-00001004 seq 22）';
    }
    if (!/const\s+answer\s*=\s*\{\s*answers\s*:\s*questions\.map/u.test(uq)) {
      return '官方批次外层形状变了（原：{ answers: questions.map(...) }）';
    }
    return true;
  });

  check('网关仍校验远程事件返回值的 lossless-JSON（弹窗载荷为何不许含 undefined）', () => {
    // 2026-11-07：lib/client.js 拆成了 client.node.js + client.browser.js（实读）。校验仍在：
    // node 侧监听器结果走 "Remote event listener result is not lossless JSON data"（isRemoteJsonValue），
    // browser 侧保留 visitJsonValue 与「非 object（含 undefined）判 false」的实现。
    const gwNode = asar.read('dsh/node_modules/@deepseek-ai/dsh-api-gateway/lib/client.node.js') || '';
    const gwBrowser = asar.read('dsh/node_modules/@deepseek-ai/dsh-api-gateway/lib/client.browser.js') || '';
    if (gwNode === '' && gwBrowser === '') return '读不到 dsh-api-gateway 的 client.node.js / client.browser.js';
    // 这条钉的是「答案批次必须用条件展开」的**根因**：answer() → waterfall.resolve(answer)，
    // 这个 answer 作为远程事件的返回值回传宿主并被校验；嵌套 undefined 判 false
    // ⇒ 抛错 ⇒ 工具调用以 isError 结算（提问被打死）。
    if (!/is not lossless JSON data/.test(gwNode) && !/is not lossless JSON data/.test(gwBrowser)) {
      return '网关不再校验远程事件返回值 —— 弹窗答案批次的 undefined 约束可能已放宽，'
        + 'lib/client.js 的注释与 tools/selftest.cjs 的对应闸门需要重核';
    }
    if (!/function\s+visitJsonValue/u.test(gwBrowser)) return 'visitJsonValue 不见了（校验实现改名/重构）';
    // 它仍然把非 object（含 undefined）判 false —— 这就是嵌套 undefined 致命的依据。
    // rc.3 压缩后无空格、且用反引号：`if(typeof value!==\`object\`)return false;`
    if (!/if\s*\(\s*typeof\s+value\s*!==\s*["\x27`]object["\x27`]\s*\)\s*return\s+false/u.test(gwBrowser)) {
      return 'visitJsonValue 对非 object（含 undefined）的处理变了 —— 重核弹窗批次形状约束';
    }
    // 并且 answer() 依然「永远 resolve」：所以弹窗必须自己验结算（bridgeQuestionOutcome）。
    const uq = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-user-questions/lib/client.js') || '';
    if (!/waterfall\.resolve\s*\(\s*answer\s*\)/u.test(uq)) {
      return '官方 answer() 不再只是 waterfall.resolve(answer) —— 若它现在会回报失败，'
        + '弹窗的 bridgeQuestionOutcome 验结算可以简化，但语义要重新核对';
    }
    return true;
  });

  // ── 队员 agent 预设重绑所依赖的官方实现（2026-10-15 新增）──────────────────
  // 「让 12 个队员各选一份预设」不是我们自己的机制：它完全建立在官方注册表的
  // mount/select/bind/rebind + 作用域链读时求值之上。官方任何一处改版，本功能会
  // **静默退化**成「队员还是调度模式」，所以逐条钉住。
  check('官方 agentPresets 仍给 list / composedPreset / mount / select 四个方法', () => {
    const reg = asar.read('dsh/node_modules/@deepseek-ai/dsh-agent-preset-registry/lib/index.js') || '';
    if (reg === '') return '读不到 dsh-agent-preset-registry/lib/index.js';
    for (const needle of ['async list() {', 'composedPreset(ctx) {', 'async mount(ctx, id) {', 'async select(agent, agentPreset) {']) {
      if (!reg.includes(needle)) return '官方注册表少了 ' + needle + ' —— 配置页的预设表/重绑的依据要重读';
    }
    return true;
  });

  check('重绑的落点：bind() 仍用 binding.parent.rebind(新代际.key) 换父', () => {
    const reg = asar.read('dsh/node_modules/@deepseek-ai/dsh-agent-preset-registry/lib/index.js') || '';
    if (reg === '') return '读不到 dsh-agent-preset-registry/lib/index.js';
    if (!reg.includes('binding.parent.rebind(generation.key)')) {
      return 'bind() 不再走 rebind 换父 —— 换预设的机制变了，lib/runtime.js 的 rebindMemberPreset 要重读（可能已不需要，也可能根本做不到）';
    }
    if (!reg.includes('this.join(ctx, key, generation)')) return 'join() 的调用形状变了';
    return true;
  });

  check('dsh-scope：rebind 仍是一等能力，且父链是**读时**遍历（换父立刻生效）', () => {
    const scope = asar.read('dsh/node_modules/@deepseek-ai/dsh-scope/lib/index.js') || '';
    if (scope === '') return '读不到 dsh-scope/lib/index.js';
    if (!scope.includes('return { rebind(next) {')) return 'bindScopeParent 不再返回 rebind 句柄 —— 换父这条路没了';
    if (!scope.includes('for (const key of scopeChainOf(scope).reverse())')) {
      return 'chainLayers 不再每次读时走 scopeChainOf —— 换父后工具/提示词可能不重算，队员预设会「改了没反应」';
    }
    const tools = asar.read('dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js') || '';
    if (tools === '') return '读不到 dsh-tools/lib/index.js';
    if (!tools.includes('const layers = this.layers.chainLayers(scope);')) {
      return 'tools.view() 不再用 chainLayers(scope) —— 继承面算法变了，本插件对「换 preset = 换工具」的判断要重读';
    }
    // own 层豁免也是前提：我们注册的团队工具/队员卡必须不受重绑影响。
    // 2026-11-07 金丝雀换羽：0.2.2-rc.1 注释改为 "…scoped registrations remain visible."（语义未变）。
    // ⚠️ 2026-12-14（0.3.0-rc.1）：注释又重写了（上面三句全不在）。0.3 的实现事实是
    //   `return this.layers.effect(this.ctx, (layer) => layer.restrictions.append(compiled), …)`
    // —— 限制只追加到**本作用域的继承层**，own 层注册照旧可见。判据改钉这个实现事实：
    // 它比注释稳定，而且正好就是「重绑不伤 own 层」的机制本身。
    const ownLayerExempt = /layer\.restrictions\.append\(compiled\)/u.test(tools)
      || /scoped registrations remain visible|and never what its OWN layer registers/u.test(tools);
    if (!ownLayerExempt) {
      return 'restrict/view 的 own 层豁免依据变了（0.3 的 layer.restrictions.append 与旧注释锚点都不在）—— 重读「重绑不伤 own 层」这条语句的依据';
    }
    return true;
  });

  check('子代理仍**硬编码**继承父的实时 preset（所以必须我们重绑，官方没给参数）', () => {
    const child = asar.read('dsh/node_modules/@deepseek-ai/dsh-subagent/lib/types/child-agent.js') || '';
    if (child === '') return '读不到 dsh-subagent/lib/types/child-agent.js';
    if (!child.includes("childCtx.get('agentPresets')?.composeFrom(childCtx, parent.ctx)")) {
      return 'applyChildComposition 的继承写法变了 —— 若官方哪天给了 per-child preset 参数，'
        + 'lib/runtime.js 的重绑就该换成官方入口（我们这套是绕不过去时才需要的）';
    }
    // 2026-10-21：0.2.1-rc.2 把 default 参数引了进来（selectedPreset ?? …），原来的整串不再逐字出现。
    // 判据改成「三条事实同时成立」，而不是背一整行源码：
    //   ① 子会话的 agentPreset 仍取自父的 composedPreset（省略独立选择时）；
    //   ② 显式给了 selectedPreset 就优先用它（官方给的那条口子，我们将来可以改走它）；
    //   ③ 没有 agentPreset 时仍是 composeFrom 父作用域（同步继承）。
    if (!/selectedPreset \?\? parent\.ctx\.get\(['"]agentPresets['"]\)\?\.composedPreset\(parent\.ctx\)/u.test(child)) {
      return 'childSessionMeta 不再把父的 preset 写进子的 header —— 恢复分支（以日志为准对齐）的依据要重读';
    }
    if (!/agentPreset === undefined \? \{\} : \{ agentPreset \}/u.test(child)) {
      return 'childSessionMeta 不再把 agentPreset 落进 header.meta —— sessionProjections 的初值会读不到';
    }
    if (!/composeFrom\(childCtx, parent\.ctx\)/u.test(child)) {
      return 'applyChildComposition 不再 composeFrom 父作用域 —— 「子硬编码继承父实时 preset」这条前提变了，'
        + 'lib/runtime.js 的 rebindMemberPreset 可能需要整体改写';
    }
    return true;
  });

  check('会话重建读 agentPreset **投影**（header + selected 事件），所以我们落的事件有效', () => {
    const reg = asar.read('dsh/node_modules/@deepseek-ai/dsh-agent-preset-registry/lib/index.js') || '';
    if (reg === '') return '读不到 dsh-agent-preset-registry/lib/index.js';
    if (!reg.includes('key: "agentPreset"')) return 'agentPreset 投影的键变了（lib/runtime.js 读 sessionProjections 的那个键要跟着改）';
    if (!reg.includes('init: (header) => header.agentPreset ?? null')) return '投影初值不再取自 header —— 恢复分支的判断要重读';
    if (!reg.includes('event.type === "agent-preset/selected"')) return '投影不再由 selected 事件推进 —— 我们落盘那条就白写了';
    return true;
  });

  check('官方 select() 仍用 turnBoundary 锁住已开播的会话（我们不绕这条）', () => {
    const reg = asar.read('dsh/node_modules/@deepseek-ai/dsh-agent-preset-registry/lib/index.js') || '';
    if (reg === '') return '读不到 dsh-agent-preset-registry/lib/index.js';
    // 0.2：`boundary.openTurnStartSeq !== null || boundary.lastTurn > 0`（turnBoundary 两段）。
    // 0.3：`turnBoundaryOf(session).openTurnStartSeq !== null || selectableProjectionHandle.stateOf(session) === "started"`
    // （asar 实读，:33226 附近）。语义没变（已开播就 locked），第二个信号从 lastTurn 换成投影 state。
    const lockedGate = reg.includes('boundary.openTurnStartSeq !== null || boundary.lastTurn > 0')
      || /openTurnStartSeq !== null \|\| this\.selectableProjectionHandle\.stateOf\(agent\.session\) === "started"/u.test(reg);
    if (!lockedGate) {
      return 'select() 的锁定判据变了 —— 插件里「已开播就记下次派活生效」那条分支要按新判据重写';
    }
    if (!reg.includes('"agent-preset/locked"')) return '锁定错误码改名：lib/runtime.js 的 /locked|already started/ 匹配要更新';
    return true;
  });

  check('内置组合的显示名仍由官方 locale 出（我们抄的是键名表，不是文案）', () => {
    const cli = asar.read('dsh/node_modules/@deepseek-ai/dsh-client-ui-agent-preset/lib/client.js') || '';
    if (cli === '') return '读不到 dsh-client-ui-agent-preset/lib/client.js';
    // rc.3 压缩后无空格：`const BUILT_IN_PRESET_KEYS={standard:{name:…}}`
    if (!/const\s+BUILT_IN_PRESET_KEYS\s*=\s*\{/u.test(cli)) return '官方那张 id→键名 表改名/重构 —— presetLabel 的退路要重读';
    for (const needle of ['presetStandardName', 'presetPtcName', 'presetMinimalName', 'presetCordisName']) {
      if (!cli.includes(needle)) return '官方 locale 键 ' + needle + ' 不在了（本文件 BUILT_IN_PRESET_NAME_KEYS 与字典里的 presetName* 要跟着改）';
    }
    // 我们那份映射必须与官方那张逐字一致，否则内置组合在页面上会退回显示裸 id。
    const client = readFileOr(path.join(PLUGIN_DIR, 'lib', 'client.js'));
    for (const pair of [["standard: 'presetStandardName'", "ptc: 'presetPtcName'"], ["minimal: 'presetMinimalName'", "cordis: 'presetCordisName'"]]) {
      for (const needle of pair) {
        if (!client.includes(needle)) return 'lib/client.js 的 BUILT_IN_PRESET_NAME_KEYS 少了 ' + needle + '（与官方那张表不再逐字一致）';
      }
    }
    return true;
  });

    // ── 批量调用开关所依赖的官方形状（2026-11-07 机制迁移：呈现档=按作用域挂 executor）──
    // 官方 0.2.2-rc.1 删掉了 mode 字段与 presentAs（ToolsService.Config.mode=z.never()，
    // 原话 "Removed. Mount a native or PTC tool executor instead."）。本插件改为：激活期经
    // 宿主 Loader 预热 executor 模块（warmExecutorModules），队员安装时同步 scoped.plugin(executor)。
    // 开关的全部效力压在下面这几行官方代码上 —— 它们任一变动，功能就静默变成
    // 「开关拨了但什么都没发生」，所以逐条钉住。
    const batchTools = asar.read('dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js') || '';
    const batchScope = asar.read('dsh/node_modules/@deepseek-ai/dsh-scope/lib/index.js') || '';
    const batchPres = asar.read('dsh/node_modules/@deepseek-ai/dsh-agent-tool-presentation/lib/index.js') || '';
    const batchMcp = asar.read('dsh/node_modules/@deepseek-ai/dsh-mcp-client/lib/index.js') || '';
    const batchExecNative = asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-executor-native/lib/index.js') || '';
    const batchExecPtc = asar.read('dsh/node_modules/@deepseek-ai/dsh-tool-executor-ptc/lib/index.js') || '';
    const batchLoader = asar.read('dsh/node_modules/@deepseek-ai/cordis-plugin-loader/lib/index.js') || '';
    const batchBoot = asar.read('dsh/node_modules/@deepseek-ai/dsh-app-boot/lib/index.js') || '';

    // ── 2026-12-14（0.3.0-rc.1）：三代载体都认，只判「两件事是否同时成立」──────────────
    //   ① 旧 mode 字段确实没了（presentAs / Config.mode 都没回来）；
    //   ② 有一个可挂的呈现档载体：executor（0.2.2～0.2.3）或 registry（0.3 起）。
    // 为什么不再逐字钉 "Removed. Mount …"：0.3 的 dsh-tools 里这句已经不在了（Config 整段重写），
    // 而**语义**（不许回到 mode 字段）仍然成立。钉字符串会让每次机制换代都假红一次，
    // 而真正要防的是「官方又把 mode 加回来」—— 那件事 presentAs/Config.mode 两条就够判。
    check('官方呈现档仍不是 mode 字段（presentAs 不许回摆），且有可挂载的 registry/executor 载体', () => {
      if (batchTools === '') return '读不到 dsh-tools';
      // ⚠️ 2026-11-07 判据翻转（原判据是「联合类型是 native|ptc」）。
      //
      // ① 旧 mode 字段两条腿都不许回来（任一回来 = 官方回摆，both 语义要人工重评）。
      if (/presentAs\(mode\) \{/.test(batchTools)) {
        return 'dsh-tools 又出现了 presentAs —— 官方回摆了旧机制，declareMemberMode 需要人工重评';
      }
      if (/mode:\s*z\.union\(/u.test(batchTools) || /mode:\s*z\.enum\(/u.test(batchTools)) {
        return 'Config.mode 又变成可选枚举了 —— 官方恢复了 mode 字段，applyMemberBatch 与 both 语义要人工重评';
      }
      // ② 载体必须存在其一：0.3 的 root registry（setRoot）或 0.2.2～0.2.3 的 executor（setExecutor）。
      if (!batchTools.includes('setRoot(registry) {') && !batchTools.includes('setExecutor(')) {
        return 'dsh-tools 里既没有 setRoot（0.3 registry）也没有 setExecutor（0.2 executor）—— 呈现档没有任何可挂载的载体，'
          + 'warmExecutorModules + declareMemberMode 整条链要重写';
      }
      return true;
    });

    check('呈现档选择=最近作用域赢（registry 的 setRoot 或 executor 的 setExecutor 每个作用域一个）', () => {
      if (batchTools === '') return '读不到 dsh-tools';
      // ── 2026-12-14（0.3.0-rc.1）换锚点：selectExecutor → selectBaseRoot ──────────────
      // asar 实读：0.3 用 `setRoot(registry)` 选 root、`selectBaseRoot(scope)` 沿
      // `[...scopeChainOf(scope), this.unscoped].find(found => found !== void 0)` 找最近一层，
      // 撞车文案是 "Only one root tool registry may be installed in each scope"。
      // 语义与 0.2 的 selectExecutor 完全一致（最近作用域赢、每作用域一个），只是名字变了。
      const isRegistry = batchTools.includes('setRoot(registry) {');
      const isExecutor = batchTools.includes('selectExecutor(scope) {');
      if (!isRegistry && !isExecutor) return 'setRoot / selectExecutor 都不见了 —— 呈现档选择语义变了，declareMemberMode 的「最近一层赢」前提没了';
      if (isRegistry) {
        if (!/selectBaseRoot\(scope\) \{/u.test(batchTools)) return '0.3 的 selectBaseRoot(scope) 不见了 —— registry 最近作用域赢的入口变了';
        if (!/for \(const key of scopeChainOf\(scope\)\)/u.test(batchTools) && !batchTools.includes('...scopeChainOf(scope)')) {
          return 'selectBaseRoot 不再沿 scopeChainOf 走 —— 最近作用域赢的语义变了';
        }
        if (!batchTools.includes('Only one root tool registry may be installed in each scope')) {
          return '「每作用域一个 root registry」的限制没了 —— 本插件要同步挂载的前提不成立，both 语义要人工重评';
        }
      } else {
        if (!/for \(const key of scopeChainOf\(scope\)\)/u.test(batchTools)) return 'selectExecutor 不再沿 scopeChainOf 走 —— 最近作用域赢的语义变了';
        if (!batchTools.includes('Only one tool executor may be registered in each scope')) return '「每作用域一个 executor」的限制没了 —— both 语义要人工重评';
      }
      if (!batchScope.includes('farthest ancestor first and the exact scope last')) {
        return 'dsh-scope 的 chainLayers 顺序注释变了（顺序一旦翻转，最近作用域赢的判据就是假的，功能会反过来被预设压住）';
      }
      return true;
    });

    check('PTC 呈现档执行期仍要求 ptcRuntime（本插件那条守卫的理由在两个载体上都成立）', () => {
      // 候选由别名表展开：0.3 读 tool-registry-ptc，0.2 读 tool-executor-ptc（同一份判据）。
      if (batchExecPtc === '') return '读不到 PTC 呈现档包（tool-registry-ptc / tool-executor-ptc）';
      // ① 运行时守卫：两代同一句话（0.3 的 requirePtcRuntime 原样保留）。
      if (!batchExecPtc.includes('requirePtcRuntime')) return 'PTC 包的 requirePtcRuntime 不见了 —— runtime.js 的 ptcRuntime 守卫要重评';
      if (!batchExecPtc.includes('requires a PTC runtime')) return 'PTC 包不再因缺运行时报错 —— 守卫语义变了，重读官方实现';
      if (!batchExecPtc.includes('ctx.get("ptcRuntime")')) return 'PTC 包取运行时的口子变了（不再是 ctx.get("ptcRuntime")）';
      // ② PTC_ONLY 段文案（§7.10 拿它当钥匙）。两代措辞不同，两条都认。
      const hasPtcOnly = batchExecPtc.includes('is the only tool you can call directly')
        || batchExecPtc.includes('a tool call naming any other tool fails');
      if (!hasPtcOnly) {
        return '官方 PTC_ONLY 文案变了：§7.10 拿它当钥匙，ptc 两条断言会假绿或假红，按新文案改判据';
      }
      // ③ 挂载口：0.3 走 mountRoot()（→ ctx.tools.setRoot），0.2 走 setExecutor。
      if (batchExecNative === '') return '读不到 native 呈现档包（tool-registry-native / tool-executor-native）';
      // 2026-12-20（0.3.0-rc.2 实读 dsh-tool-registry-native/lib/index.js:17-29）：
      // rc.2 把「一步构造并挂载」拆成了两步 —— `const root = new NativeToolRegistry()` +
      // `ctx.tools.setRoot(root)`（带 allow 配置时 setRoot 一个包装对象）。语义完全相同
      // （仍是 native root registry、仍走 setRoot），旧字符串只认合并写法，于是一次假红。
      const patchable = (batchExecNative.includes('new NativeToolRegistry()')
          && batchExecNative.includes('setRoot('))
        || batchExecNative.includes('setRoot(new NativeToolRegistry())')
        || batchExecNative.includes('setExecutor');
      if (!patchable) return 'native 包既不调 setRoot（0.3）也不调 setExecutor（0.2）—— 挂载机制变了';
      return true;
    });

    check('deprecated 声明包仍在且按档挂载体（本插件已改走 Loader 直挂；预热路径钉在这里）', () => {
      if (batchPres === '') return '读不到 dsh-agent-tool-presentation';
      // 声明包仍只认 native|ptc 两档（.required()）；both 在两个架构下都没有承载物。
      for (const value of ['"native"', '"ptc"']) {
        if (!batchPres.includes(value)) return '声明包的 Config 联合类型里少了 ' + value;
      }
      // ── 2026-12-14（0.3.0-rc.1）：声明包自己就是**新老包名的桥** ─────────────────────
      // asar 实读 dsh-agent-tool-presentation/lib/index.js：
      //   import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
      //   function apply(ctx, config) { ctx.plugin(config.mode === 'native' ? NativeToolRegistry : PtcToolRegistry) }
      // 0.2 那版是 NativeToolExecutor : PtcToolExecutor。两代都认 —— 这条要防的是
      // 「官方连这个桥都删了」，那才是真的没路可走。
      const bridge = batchPres.includes('NativeToolRegistry : PtcToolRegistry')
        || batchPres.includes('NativeToolExecutor : PtcToolExecutor');
      if (!bridge) return '声明包不再按档挂载体（registry/executor 都不认）—— 官方换档机制又变了，重读';
      // 本插件预热路径的依据：宿主挂了 Loader 服务（app-boot 挂载、ctx.get("loader") 可取），
      // loader.import(name) 走内部模块解析（asar 闭包）。这两行变了，warmExecutorModules 要换路子。
      if (batchBoot === '' || !batchBoot.includes('ctx.get("loader")')) return 'app-boot 不再暴露 loader 服务（ctx.get("loader")）—— warmExecutorModules 的模块来源断了，要换路子';
      if (batchLoader === '' || !batchLoader.includes('import(name, getOuterStack)')) return 'Loader.import(name) 的形状变了 —— warmExecutorModules 要跟着改';
      return true;
    });

    check('MCP 工具仍注册进调用方作用域（用户后加的 MCP 要能被队员看到，这一档才有意义）', () => {
      if (batchMcp === '') return '读不到 dsh-mcp-client：MCP 工具进不来，用户那条「以后加的 MCP 也要能看到」失效';
      if (!batchMcp.includes('ctx.tools.register(definition)')) return 'MCP 工具不再走 ctx.tools.register：它落在哪一层要重新核（both 档可能看不见它）';
      if (!batchMcp.includes('const publicName = publicToolName(opts.serverName, tool.name)')) {
        return 'MCP 工具的公开名规则变了：文档里写的 mcp__<server>__<tool> 与 §7.10 之外的判据都要跟着改';
      }
      return true;
    });

  // ── persona 钉住（2026-10-16 缓存前缀断裂修复）所依赖的官方事实 ────────────────
  check('官方 persona 槽位：段名与排序值仍是我们钉住用的那一对', () => {
    const sp = asar.read('dsh/node_modules/@deepseek-ai/dsh-system-prompt/lib/index.js') || '';
    if (sp === '') return '读不到 dsh-system-prompt/lib/index.js';
    if (!sp.includes('DEPLOYMENT_PERSONA_PREFIX: 0')) return '官方 DEPLOYMENT_PERSONA_PREFIX 不再是 0：roster.js 的 MEMBER_PERSONA_ORDER 要跟着改';
    if (!sp.includes('PERSONA_PREFIX_SECTION = "deployment:persona-prefix"')) return '官方 persona 槽位名变了：roster.js 的 MEMBER_PERSONA_SECTION 要跟着改';
    return true;
  });

  check('官方自己就用「同名段覆盖 persona」（dsh-subagent 的 per-child persona）—— 我们的手法不是野路子', () => {
    const sub = asar.read('dsh/node_modules/@deepseek-ai/dsh-subagent/lib/index.js') || '';
    if (sub === '') return '读不到 dsh-subagent/lib/index.js';
    if (!sub.includes('if (composition.persona !== void 0) childCtx.systemPrompt.section({')) {
      return 'dsh-subagent 不再用 childCtx.systemPrompt.section 覆盖 per-child persona：本包 pinMemberPersona 的手法失去官方先例，要重读';
    }
    // 0.3 改用常量：`name: PERSONA_PREFIX_SECTION`（from @deepseek-ai/dsh-system-prompt）。
    // 段名真值不变（deployment:persona-prefix），只是不再内联字面量。两种写法都认。
    if (!sub.includes('name: "deployment:persona-prefix",') && !sub.includes('name: PERSONA_PREFIX_SECTION')) {
      return '它覆盖的段名变了（与我们钉的不再是同一个槽位）';
    }
    return true;
  });

  check('dsh-persona 仍是 scope-only：挂在全局会撞（本包 try/catch 的语义依据）', () => {
    const pe = asar.read('dsh/node_modules/@deepseek-ai/dsh-persona/lib/index.js') || '';
    if (pe === '') return '读不到 dsh-persona/lib/index.js';
    // 0.3 的注释改成 "Registers prefix and suffix as ordinary scoped system sections. Disposing
    //  the plugin reveals any inherited or earlier same-scope persona definitions." —— 语义更明确了
    // （同层同名就是「后注册压前注册」）。判据钉这条新原文，另加 inject 必须仍含 systemPrompt。
    const collideNote = pe.includes('collides with the registry')
      || pe.includes('earlier same-scope persona definitions');
    if (!collideNote) return 'dsh-persona 不再声明「同层同名 persona 的降级形状」：撞车时的行为要重读';
    if (!pe.includes('inject = ["systemPrompt"]')) return 'dsh-persona 不再只注入 systemPrompt：本包 try/catch 的前提变了';
    if (!pe.includes('name: PERSONA_PREFIX_SECTION')) return 'dsh-persona 注册段名的方式变了';
    return true;
  });

  check('dsh-scope：最近的一层赢（merge 用 set），同层同名仍然抛错（钉住靠这两条成立）', () => {
    const sc = asar.read('dsh/node_modules/@deepseek-ai/dsh-scope/lib/index.js') || '';
    if (sc === '') return '读不到 dsh-scope/lib/index.js';
    if (!sc.includes('merged.set(name, value)')) return 'merge 不再是「按链由远及近 set」：own 层遮蔽继承面这件事不成立了';
    if (!sc.includes('farthest ancestor first, so the nearest scope')) return 'chainLayers 的顺序注释变了（远→近）：最近一层赢的依据要重读';
    if (!sc.includes('if (data.has(name)) throw this.duplicateError(name)')) return 'NamedEntries.insert 不再对同层同名抛错：pinMemberPersona 的 catch 分支形状要重读';
    return true;
  });

  check('官方两份 persona 的文字确实不同，且 ptc 那份带模型名 —— 本包钉住与「不钉 Lead」两条决定都挂在这上面', () => {
    const minimal = asar.read('dsh/node_modules/@deepseek-ai/dsh-web-app/presets/minimal.patch.yml') || '';
    const ptc = asar.read('dsh/node_modules/@deepseek-ai/dsh-web-app/presets/ptc.patch.yml') || '';
    const standard = asar.read('dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml') || '';
    if (minimal === '' || ptc === '' || standard === '') return '读不到内置预设的 patch（预设文件位置变了）';
    if (!minimal.includes('prefix: You are a helpful software engineer assistant.')) return 'minimal 那份 persona 变了：本包「不复用任何一份」的理由要重读';
    if (!ptc.includes('prefix: You are a coding agent powered by the {{model}} model.')) return 'ptc 那份 persona 变了（模型名不在里面的话，换模型翻面这条依据要重读）';
    if (!standard.includes('prefix: You are a coding agent powered by the {{model}} model.')) return 'standard 那份 persona 与 ptc 不再同文：队员之间「前缀只分两组」的依据要重读';
    const profile = readFileOr(path.join(PROFILE_DIR, 'cordis.patch.yml'));
    if (!profile.includes('prefix: You are a helpful software engineer assistant.')) {
      return 'profile 里 minimal-grayscale 的 persona 变了：第一次请求渲染「灰度短版」这条真机依据（143/143）要重读';
    }
    return true;
  });

  check('白名单三个 id 在本机真的注册着（standard/ptc 来自官方 bundle，极简灰度来自 profile patch）', () => {
    const roster = readFileOr(path.join(PLUGIN_DIR, 'lib', 'roster.js'));
    const ids = ['ptc', 'standard', 'minimal-grayscale'];
    for (const id of ids) {
      if (!roster.includes("'" + id + "'")) return 'TEAMMATE_PRESET_IDS 里不再有 ' + id + ' —— 本闸门的判据要按新名单重写';
    }
    for (const [id, file] of [['standard', 'dsh/node_modules/@deepseek-ai/dsh-web-app/presets/standard.patch.yml'], ['ptc', 'dsh/node_modules/@deepseek-ai/dsh-web-app/presets/ptc.patch.yml']]) {
      const text = asar.read(file) || '';
      if (text === '') return '读不到 ' + file + '（内置组合的声明位置变了？）';
      // 不用 \b（在字符串字面量里它会被解析成退格符，正则永远匹配不上）：直接要求 id 后面
      // 不能再是标识符字符或短横线，等价于「整段 id 精确匹配」。
      if (!new RegExp('id: ' + id + '[^\wA-Za-z0-9_-]').test(text + ' ')) return
    }
    const profile = readFileOr(path.join(PROFILE_DIR, 'cordis.patch.yml'));
    if (!profile.includes('preset-minimal-grayscale')) {
      return 'profile patch 里没有 preset-minimal-grayscale：白名单第三项在这台机器上不存在。'
        + '配置页会把它标成「本机没装」（这是正确降级），但用户点名要的三个模式少了一个 —— 要么改名单，要么把那份预设装回来';
    }
    return true;
  });

  // ── 输出 ───────────────────────────────────────────────────────────────────
  let failed = 0;
  let skipped = 0;
  console.log('结果：');
  for (const result of results) {
    if (result.skipped === true) {
      skipped += 1;
      console.log(`  SKIP  ${result.name}`);
      console.log(`        · ${result.detail}`);
      continue;
    }
    if (result.ok) {
      console.log(`  PASS  ${result.name}`);
      // 漏写 return 的检查等于「永远绿」——不能和真 PASS 混在一起（P2-19 根因之一）。
      if (result.missingReturn === true) console.log('        · 注意：该检查没有显式 return，按 PASS 处理但请补上返回值');
    } else {
      failed += 1;
      console.log(`  FAIL  ${result.name}`);
      console.log(`        → ${result.detail}`);
    }
  }
  console.log('');
  const executed = results.length - skipped;
  console.log(`${executed - failed}/${executed} 通过。` + (skipped > 0 ? `（另有 ${skipped} 项因环境/对象缺席而 SKIP，未计入）` : ''));
  reportSlowest();

  if (failed > 0) {
    console.log('');
    console.log('有 FAIL：官方实现与本插件的假设已经不一致。按上面每条的「→」提示修本插件，');
    console.log('不要改 app.asar（升级会被覆盖）。修完重跑本脚本。');
  }

  asar.close();
  process.exit(failed > 0 ? 1 : 0);
})().catch((error) => {
  console.error('[drift-check] 检查流程本身崩了：', error);
  try { asar.close(); } catch { /* 已经关掉了 */ }
  process.exit(2);
});
