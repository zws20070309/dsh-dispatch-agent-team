// 调度模式智能体团队 —— 九个团队工具 + 两个开关工具
//
// 九个工具的**蓝本**是官方 0.1.7-rc.2 源码（照抄 schema、description、错误处理与 jsonOutput 渲染）：
//   <本地 asar 解包快照>\official-agent-team\dsh\node_modules\@deepseek-ai\dsh-experimental-tool-agent-team\lib\index.js
// 逐字对应关系（官方行号 → 本文件函数）：
//   spawn_teammate   官方 :242-294（**本文件唯一有行为改动**：role/name/model/provider/reasoning_effort
//                    与 preflight，见 INTERFACES §4）
//   send_message     官方 :295-321
//   list_agents      官方 :322-330
//   wait_agent       官方 :331-352
//   interrupt_agent  官方 :353-365
//   team_task_create 官方 :366-400
//   team_task_list   官方 :401-444
//   team_task_get    官方 :445-457
//   team_task_update 官方 :458-523
//   jsonOutput()     官方 :214-222；callingAgent() 官方 :224-228；modelMember() 官方 :73-79
//   ACTIVE_WAIT_STATUSES / NO_ACTIVE_PEER_MESSAGE 官方 :28-29
//
// 值 schema 会在**运行时**被校验：dsh-tools/lib/index.js:3543-3544 用 output.schema 校验工具返回值，
// 违反 additionalProperties/required 会抛 ToolOutputError。所以任何新增返回字段都必须同时进 schema。
//
// 允许的静态 import（Lead 裁决）：**只剩** @deepseek-ai/dsh-tools 与 ./ 内部模块。
// 注意：它由安装期 node_modules **junction 解析到全局 CLI 的闭包**（本机实测 0.1.5-rc.2），
// **不是**宿主 0.2.0-rc.1 那一份（同一先例：第三方 @xxxyz/dsh-mcp-manager 也走这条路，真机跑通）。
// 两份 defineTool 的差异目前只有加法（0.2.0 多 projectContent / deferLoading），
// 但这条耦合是静默的，所以 drift-check 有专门的字段闸门（INTERFACES 勘误表第 22 条）。
//
// 为什么不再 import @deepseek-ai/dsh-experimental-agent-team 的 TeamTaskId：
//   官方实现就是恒等函数（`export function TeamTaskId(id) { return id; }`，
//   dsh-experimental-agent-team/lib/types/types.js:15-17），运行期不做任何校验。
//   而该包的入口会连带 import @deepseek-ai/dsh-subagent/internal、@deepseek-ai/dsh-brand、zod、
//   @deepseek-ai/schemastery —— 为一个恒等函数付出四份加载期依赖是不划算的。
//   tools/drift-check.cjs 会持续校验官方 TeamTaskId 是否仍是恒等函数；一旦官方给它加了真实
//   校验，就说明这里必须改回 import（脚本会 FAIL 并给出提示）。

import { existsSync } from 'node:fs';
import { defineTool } from '@deepseek-ai/dsh-tools';

// 双代宿主兼容层（rc.2 的 agentTeams.* ↔ rc.3 的 subagents.*）。
// 为什么必须经过它：rc.3 删掉了 spawnTeammate / listMembers / tryMembership，
// 成员与通信搬到 ctx.subagents；本文件只调这里的函数，不再直接摸官方形状。
// 详见 lib/team-api.js 文件头。
import * as teamApi from './team-api.js';
import { teammateBrief, wakeInstruction } from './playbook.js';
import { clipText, describeValue, errorText } from './text-clip.js';
import {
  ASK_LEAD_TOOL_NAME,
  BROADCAST_TOOL_NAME,
  MEMBER_TEAM_TOOL_NAMES,
  REPORT_TOOL_NAME,
  ROLE_IDS,
  TEAM_TOOL_NAMES,
  WAKE_TOOL_NAME,
  annotateBoardClosure,
  annotateFailedMembers,
  annotateMemberModels,
  MODEL_UNOBSERVED_PREFIX,
  modelCoverageNote,
  ORPHAN_OWNER_PREFIX,
  RETRIABLE_STALL_PREFIX,
  orphanOwnerNote,
  retriableStallNote,
  STILL_WORKING_PREFIX,
  stillWorkingNote,
  broadcastTargetingHint,
  annotateRetriedMembers,
  annotateTruncatedMembers,
  askLeadMessage,
  boardClosureNote,
  deriveRole,
  isValidTeammateName,
  nextTeammateName,
  planBroadcastTargets,
  resolveRolePreset,
  resolveRoleRoute,
  roleBatchOn,
  HANDOFF_LIMITS,
  HANDOFF_TOOL_NAME,
  placeholderMarker,
  commandRan,
} from './roster.js';

// TEAM_TOOL_NAMES 的**真值在 lib/roster.js**（那个模块没有 @deepseek-ai 依赖，脚本能直接读）。
// 这里只做转发，兼容既有的 `import { TEAM_TOOL_NAMES } from './tools.js'`。
export { TEAM_TOOL_NAMES };


/**
 * 每个作者「最近一次被 report_result 校验拒掉的那份入参」（进程内，不落盘）。
 *
 * 用途只有一个：下次它交报告时判「未决项是被解决还是被删掉」（见 unresolvedDropNote）。
 * 为什么按作者名分桶、而不是按 agent id：报告的作者名就是判定链里用的身份（verdict.by 同一口径），
 * 换口径会造出第二种身份真值。为什么不落盘：它只在本进程内有意义 —— 重启前的「被拒」与
 * 重启后的提交没有可比性（中间可能有别的授权/改需求），把旧账带过来只会制造误报。
 * 帽子按 WAKE_COOLDOWN_CAP 同量级（团队上限 15 + lead），超限淘汰最旧。
 */
const rejectedReports = new Map();
/** `wake_teammate` 的补充指令上限（字符）：续写指令必须短，长了会挤掉队员自己的上下文。 */
const WAKE_NOTE_LIMIT = 600;
/**
 * 催办冷却窗口（毫秒，2026-11-07 T10 ③防催办刷屏）：窗口内对同一目标的**无新增指令**重复
 * wake 不再投递。融入 deepseek superagent 效果队列的「同 key 合并」思想
 * （dsh-superagent-prototype/src/app/effects.ts:60-66，enqueue 同 kind+key 合并载荷）——
 * 区别在于 wake 是即时投递不是队列，已投的指令无法撤回，所以合并语义落成「冷却内拒绝重复」。
 * 90 秒：被 max-tokens 截断的队员续写一轮普遍超过它，窗口结束 Lead 重发也来得及。
 */
const WAKE_COOLDOWN_MS = 90_000;
/** 冷却账本容量帽：roster 上限 15 + lead，32 足够；超限淘汰最旧，防长会话无界增长。 */
const WAKE_COOLDOWN_CAP = 32;
/** 前查报告的回看窗口（毫秒）：刚交过报告的队员再被 wake，多半是白烧一轮完整 turn。 */
const WAKE_REPORT_LOOKBACK_MS = 300_000;
/**
 * broadcast_message 的正文上限。为什么需要它：广播把同一份正文复制进**每个**目标的邮箱，
 * 官方每成员待投递消息数与消息字节数都有上限（maxPendingMessagesPerMember / maxMessageBytes），
 * 一份任意长的文本按人数放大既可能撞官方上限、也会让每个队员的上下文里塞进同一大段。
 * 4000 字足够写下一条协议变更或契约 delta；更长的东西应该是文件或任务，不是聊天正文。
 */
const BROADCAST_MESSAGE_LIMIT = 4000;
/** ask_lead 的问题上限（同 broadcast 口径：问题该短，长内容属于报告或文件）。 */
const ASK_LEAD_QUESTION_LIMIT = 2000;
/**
 * 报错回显的上限（码元）。
 *
 * 为什么必须有（2026-10-05 审查 §1-①）：`toolErrorResult` 只把 `Error: <message>`
 * 放进工具结果进模型上下文，而宿主参数层**只管类型不管长度**。实测把一个 20 万码元的名字
 * 传进 `spawn_teammate`，报错正文长 200,062 码元——一次参数写错的代价是上下文被这条报错挤爆。
 * 120 够放下「哪个参数、什么值、错在哪」；超出的部分对自纠没有任何帮助。
 */
const ERROR_ECHO_LIMIT = 120;

/**
 * `spawn_teammate` 的 task_id 绑定失败时，按官方错误码给出的**可执行**下一步（2026-10-29）。
 *
 * 官方 `TeamError` 是 `HarnessError` 的子类，code 是稳定、机器可路由的失败类
 * （`dsh-llm/lib/types/error.js` 原话："route on this, never by parsing `message`"）。
 * reassign 分支的判据读自装机官方 `dsh-experimental-agent-team/lib/types/task-board.js`：
 *   * `TEAM_LEAD_REQUIRED`         —— `if (!lead)`
 *   * `TEAM_TASK_INVALID_TRANSITION` —— status 既不是 pending 也不是 in_progress
 *   * `TEAM_TASK_BLOCKED`          —— `if (!taskReady(state, current))`
 * 其余两个（NOT_FOUND / INVALID_ARGUMENT）来自同一文件的通用分支。
 * 键是官方原文，值是一句「接下来该做什么」——不是对失败的猜测清单。
 */
const TASK_BIND_HINTS = Object.freeze({
  TEAM_TASK_INVALID_TRANSITION: '该条目已经 completed / deleted（官方明确只有 pending 或 in_progress 能被 reassign）：用 team_task_list 挑一条在办的，或先 reopen 再绑。',
  // ⚠️ 这条文案原来写死了「依赖还没完成」，但官方 reassign 分支的 BLOCKED 判据是
  // taskReady(state,current)，其中 in_progress 也会被判 false —— 依赖没满足只是其中一种。
  // 这里不再替模型断言原因，只给**两条**都能走通的动作。
  TEAM_TASK_BLOCKED: '该条目现在不能被绑：要么依赖还没完成（blockedBy 未满足），要么它已经在 in_progress。先用 team_task_get 看 status：依赖没完成就先完成那些条目；已经在进行中就直接改派或让它跑完。',
  TEAM_TASK_NOT_FOUND: '任务板上没有这个 id（拼错或已被 delete）：用 team_task_list 取真实 id。',
  TEAM_LEAD_REQUIRED: '调用者不是 Lead（应当不可能）：这说明团队身份解析出了偏差，请把这条诊断报给维护者。',
  TEAM_INVALID_ARGUMENT: 'owner 名字不被团队 roster 认（队员可能还没真正在册）：用 list_agents 确认名字，再 team_task_update 手动绑。',
});

/**
 * 队员名不合法时的**可执行**报错（2026-11-10，session-00933fdf 取证）。
 *
 * 现象：Lead 两次被自己的合法性问题挡回来，每次都要重试一轮：
 *   · `frontier-auditor-1` —— 纯数字后缀从 **2** 起（`-1` 是自动命名不用的号段）；
 *   · `chain-a` —— `chain` 不是任何角色 id（名字必须由角色派生）。
 * 原来的报错把规则背了一遍，但**没有说"这两个字该怎么改"**，模型只能自己试。
 * 这里按实际失败原因给出**当前就能用**的候选名（从真实在册名单算，不是编的）。
 * @param {string} name - 被拒的名字。
 * @param {string} role - 本次请求的角色。
 * @param {string[]} taken - 当前已占用的名字。
 * @returns {string} 含具体改法的报错正文。
 */
function spawnNameError(name, role, taken) {
  const head = `spawn_teammate 失败：name "${describeValue(name, ERROR_ECHO_LIMIT)}" 不是合法的队员名`;
  // ⚠️ 2026-11-15 rc.3：上限从 64 变成 **32**，且**必须字母开头**。
  // 旧文案写 "<=64 字符" 会让人以为 40 字的名字也行 —— 而官方 rc.3 的
  // NAME_PATTERN 是 /^[a-z][a-z0-9-]{0,31}$/（dsh-subagent/src/names.ts:15），
  // 32 是硬上限。这里同步，并把「必须字母开头」也说出来（2scout 这类会被拒）。
  const rule = '（规则：必须**以角色 id 开头**，形如 <角色id> 或 <角色id>-<后缀>；'
    + '只能小写字母/数字/短横线，且必须以字母开头；最长 32 个字符；不能叫 lead）';
  const hints = [];
  // taken 可能是 Set（takenNames 的返回）也可能是数组：统一成 Set。
  //
  // ⚠️ 2026-11-10 真机 session-7cb008a5 seq=84/89：我第一版写成 `taken.includes(role)`，
  // Set 上没有 includes → 抛 "taken.includes is not a function"。
  // 后果比"文案不好"严重得多：**本该给出的候选名提示变成了我们的内部异常**，
  // 模型看到 TypeError 而不是"该怎么改名"，于是同一个错误被连着踩两次。
  const takenSet = taken instanceof Set ? taken : new Set(Array.isArray(taken) ? taken : []);
  // 被拒的名字（attempt）一定不可用——即使 taken 因为名单延迟而缺它（2026-11-29 真机 P2-a：
  // 候选提示曾把刚 spawn 还没进 listMembers 的 "builder" 列成"现在就能用"）。并进去，候选永不包含它。
  if (typeof name === 'string' && name.trim() !== '') takenSet.add(name.trim());
  /** 某个候选是否真的可用（名字合法 + 不在占用名单里）。 */
  const usable = (candidate) => isValidTeammateName(candidate) && !takenSet.has(candidate);
  /** 从一个起点往后找一个**真的空闲**的名字。 */
  const pickFree = (base) => {
    if (usable(base)) return base;
    for (let index = 2; index <= 99; index += 1) {
      const candidate = `${base}-${index}`;
      if (usable(candidate)) return candidate;
    }
    return '';
  };
  // ① 纯数字后缀从 2 起：这条最容易被踩（-1 看着很自然）。
  //
  // ⚠️ 但**不能硬写 "-2 或 base"**（2026-11-10 真机 seq=405）：
  // 当时 builder / builder-2 / builder-3 / builder-alpha 都已在册，
  // 提示却仍说「把 "builder-1" 改成 "builder-2" 或 "builder"」——
  // 两个都已被占，照着改必然再失败一次。而且它与下面第②条给出的
  // 「可以用的名字："builder-4" 或 "builder-5"」**自相矛盾**，同一段报错里两套答案。
  // 现在这条只解释**规则**（为什么 -1 不行），候选一律由 pickFree 从真实名单算。
  const numeric = /-(\d+)$/u.exec(typeof name === 'string' ? name.trim() : '');
  if (numeric !== null && Number(numeric[1]) < 2) {
    hints.push('纯数字后缀从 **2** 起（-0 / -1 是自动命名不用的号段），所以 "' + String(name).trim() + '" 本身不能用');
  }
  // ② 给出一组**当前真的空闲**的候选（角色名优先，其次按 -2/-3… 递增）。
  //
  // 候选只从 pickFree 取，绝不自己拼 role：nextTeammateName 在 role 空闲时
  // **本来就返回 role 本身**，早先我又补了一个 、"role"，同一值出现两次
  // （真机 seq=275 印成「例如 "builder"、"builder"」，模型会以为有两个选择）。
  const firstChoice = pickFree(role);
  const alternatives = firstChoice === '' ? [] : [firstChoice];
  for (let index = 2; index <= 99 && alternatives.length < 2; index += 1) {
    const candidate = `${role}-${index}`;
    if (!alternatives.includes(candidate) && usable(candidate)) alternatives.push(candidate);
  }
  if (alternatives.length > 0) {
    hints.push(`本次 role 是 "${role}"，现在就能用的名字：${alternatives.map((item) => `"${item}"`).join(' 或 ')}`);
  }
  hints.push('或者干脆**不传 name**，插件会自动分配一个空闲名字');
  return head + rule + '。\n怎么改：\n- ' + hints.join('\n- ');
}

/**
 * 写域**撞车护栏**（2026-11-10，用户截图 141818 的红字）。
 *
 * 现象：官方「共享任务」面板里每条任务下面都有红字
 *   `write scopes overlap with task-7`
 * 真机取证（session-00933fdf，24 条任务）：12 条任务里，写域写成**目录**的那些
 * （`.probe-tmp/team-test/reports`、`.probe-tmp/team-test/tier`、`.probe-tmp/team-test/edge`）
 * 全部两两互相告警。原因在官方 task-view.js（装机源码，逐字）：
 *   `function scopesOverlap(a, b) { return a === b || a.startsWith(b + '/') || b.startsWith(a + '/') }`
 * 且它把**任何** in_progress 的其它任务拿来比 —— 目录写域**必然**包含同目录下所有人的文件，
 * 于是"同目录不同文件"这种完全合法的分工被报成告警，红字永远消不掉。
 *
 * 结论：这不是 bug，是"写域填得太粗"的**正确反馈**。插件能做的是在创建时就把规则讲清楚、
 * 并把明显过粗的写域**当场指出来**（而不是等用户去官方面板里看见红字再猜）。
 * 我们**不擅自改写**用户/Lead 给的写域（那是它的决策，且写域是 advisory 不是锁）。
 * @param {string[]} scopes - 本次要创建/编辑的写域。
 * @param {Array} siblings - 板上其它任务（含 writeScopes）。
 * @returns {string[]} 需要回给模型的提醒（空数组 = 没有明显问题）。
 */
function writeScopeAdvice(scopes, siblings) {
  if (!Array.isArray(scopes) || scopes.length === 0) return [];
  const advice = [];
  // ① 目录级写域（没有扩展名、且不是具体文件）：必然与同目录的其它任务互相包含。
  const dirLike = scopes.filter((s) => {
    const t = String(s).replace(/\\/g, '/').replace(/\/+$/, '');
    if (t === '') return false;
    const last = t.split('/').pop() ?? '';
    return !/\.[A-Za-z0-9]+$/.test(last);
  });
  if (dirLike.length > 0) {
    advice.push('写域里有目录级路径（' + dirLike.join('、') + '）：官方按**路径前缀**判重叠，'
      + '目录必然包含同目录下所有人的文件，于是同目录的并行任务会互相告警「write scopes overlap」。'
      + '并行作业请把写域写到**具体文件**（例如 x/width.mjs 而不是 x），只读产出目录才用目录。');
  }
  // ② 与在办任务真的共享同一个"具体文件"：这才是真撞车，必须点名。
  const mine = new Set(scopes.map((s) => String(s).replace(/\\/g, '/')));
  const clash = [];
  for (const task of siblings) {
    if (!task || task.status === 'deleted' || task.status === 'completed') continue;
    const theirs = Array.isArray(task.writeScopes) ? task.writeScopes : [];
    for (const other of theirs) {
      const o = String(other).replace(/\\/g, '/');
      if (mine.has(o)) clash.push(String(task.id) + ' 也写了 ' + o);
    }
  }
  if (clash.length > 0) {
    advice.push('与在办任务**共享同一个具体文件**（真撞车，不是误报）：' + clash.join('；')
      + '。要么换文件，要么让它先做完（用 blocked_by 排序）。');
  }
  return advice;
}

/**
 * 任务板状态机的**可执行纠正提示**（2026-11-10，真机 session-00933fdf 取证）。
 *
 * 现象（用户截图）：Lead 那一栏反复出现红字
 *   `Error: only an in-progress task can complete`
 * 在整场会话里出现 5 次。翻日志看到真实序列（task-17）：
 *   rev1 pending → （过了 200 多步）→ Lead 直接 `complete`（expected_revision=1）
 *   → 报错 → 它随后才 claim、再 complete 才成功。
 * 也就是说：**工具其实是对的，但报错只说了"不行"，没说"该怎么改"**，
 * 模型只能自己摸索（这一次它摸对了，但每次都花掉一整轮）。
 *
 * 官方状态机（装机 dsh-experimental-agent-team/lib/types/task-board.js，逐条核对过）：
 *   claim    : pending + 依赖就绪 → in_progress（owner = 调用者）
 *   complete : **必须** in_progress
 *   release  : 必须 in_progress → pending
 *   reopen   : 必须 completed → pending
 *   edit / set_dependencies : owner 或 Lead
 * 所以这里有两条信息缺一不可：① 官方原文（保真，便于对账）② 当前真实状态 + 下一步怎么做。
 * 当前状态是**再读一次** board 得到的（CAS 已失败，读是安全且廉价的），不是猜的。
 * @param {object} error - 官方抛出的 TeamError（带稳定 code）。
 * @param {object} args - 本次 team_task_update 的参数。
 * @param {object} team - agentTeams 服务。
 * @param {object} caller - 调用者 agent。
 * @returns {Promise<Error>} 要抛出去的错误（消息已补全）。
 */
async function taskUpdateFailure(error, args, team, caller) {
  const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
  const raw = errorText(error);
  const head = '任务板 ' + String(args.task_id) + ' 的 ' + String(args.action) + ' 失败：' + clipText(raw, ERROR_ECHO_LIMIT);
  // 再读一次拿真实状态：只有读得到 state/status 才能给出"你该先做什么"。
  let status = '';
  let revision = '';
  let ownerName = '';
  try {
    const current = await team.getTask(caller, TeamTaskId(args.task_id));
    if (current !== null && current !== undefined) {
      status = String(current.status ?? '');
      revision = String(current.revision ?? '');
      ownerName = String(current.ownerName ?? '');
    }
  } catch {
    /* 读不到就只给通用提示，不编状态 */
  }
  const stateLine = status === '' ? '' : `（当前状态 ${status}${revision === '' ? '' : '，revision ' + revision}${ownerName === '' ? '' : '，owner ' + ownerName}）`;
  let next = '';
  if (code === 'TEAM_TASK_INVALID_TRANSITION') {
    if (args.action === 'complete') {
      next = status === 'pending'
        ? '它还是 pending：先 claim（把 owner 设成执行者、进入 in_progress），做完再 complete。'
        : status === 'completed' ? '它已经 completed 了，不需要再 complete；要重开先 reopen。' : '只有 in_progress 能 complete：先 claim 再 complete。';
    } else if (args.action === 'release') next = '只有 in_progress 能 release：它不在进行中，不需要释放。';
    else if (args.action === 'reopen') next = status === 'pending' ? '它本来就是 pending，直接 claim 即可。' : '只有 completed 能 reopen。';
    else next = '这个状态不允许 ' + String(args.action) + '：先看 team_task_get 的当前状态再选动作。';
  } else if (code === 'TEAM_TASK_STALE_REVISION') {
    next = 'revision 已经变了：重新 team_task_get 取最新 revision，再带着它重试（不要猜一个数）。';
  } else if (code === 'TEAM_TASK_BLOCKED') {
    // ⚠️ 「BLOCKED」这个词有两个完全不同的含义，混淆过一次真的误导了队员。
    // 官方源码（dsh-agent-team/src/task-board.ts:142-148）里 claim 分支只有两条判据：
    //     if (ownerId 存在 && ownerId !== caller.id) -> TEAM_TASK_ALREADY_CLAIMED
    //     if (status !== 'pending' || !taskReady(state,current)) -> TEAM_TASK_BLOCKED   ← 同一句
    // 也就是说 **status 不是 pending 也报 BLOCKED**，跟依赖毫无关系。
    // 真机（session-f0ff263b seq=232）：researcher-refs 去 claim 一条
    //   in_progress / owner=researcher-refs 的条目（它自己，早已 claim 过），
    // 插件却告诉它「依赖还没完成：先完成 blockedBy 里的条目，或 set_dependencies 调整依赖」——
    // 那条任务根本没有 blockedBy，队员照这条去查依赖只会浪费一轮。
    if (status === 'in_progress') {
      next = ownerName === ''
        ? '它已经处于 in_progress（不是依赖没完成）：不需要再 claim；正在做就继续做完后 complete。'
        : '它已经处于 in_progress，owner 是 ' + ownerName + '（不是依赖没完成）：'
          + '如果那就是你自己，接着做、做完 complete 即可，不用再 claim。';
    } else if (status === 'completed') {
      next = '它已经 completed（不是依赖没完成）：要重开先 reopen，再 claim。';
    } else if (status === 'pending') {
      next = '它是 pending 但依赖没满足：先完成 blockedBy 里的条目，或按实际情况 set_dependencies 调整依赖。';
    } else {
      next = '它不是 pending，所以不能 claim（BLOCKED 在这里也可能表示状态不对，不只是依赖）：'
        + '先 team_task_get 看当前 status，再决定 claim / reopen / complete。';
    }
  } else if (code === 'TEAM_TASK_ALREADY_CLAIMED') {
    next = '这条已被别人领走：需要换人就用 reassign（Lead 专属），否则换一条任务。';
  } else if (code === 'TEAM_TASK_UNAUTHORIZED') {
    next = '你不是它的 owner 也不是 Lead：让 owner 自己改，或由 Lead reassign 给你。';
  } else if (code === 'TEAM_TASK_NOT_FOUND') {
    next = '任务板上没有这个 id：用 team_task_list 取真实 id。';
  } else if (code === 'TEAM_TASK_DELETED') {
    next = '这条已被删除：换一条，或者新建。';
  } else if (code === 'TEAM_LEAD_REQUIRED') {
    next = '这个动作只有 Lead 能做。';
  } else if (code === 'TEAM_INVALID_ARGUMENT') {
    next = '参数不合法：检查 action 需要的字段是否给全（edit 要 subject/description/write_scopes 之一；set_dependencies 要 blocked_by；reassign 要 owner）。';
  } else {
    next = '先 team_task_get 读一次当前状态（status + revision），再决定动作。';
  }
  const enriched = new Error(head + stateLine + '。下一步：' + next);
  // 保留官方错误码：Lead 与日志都靠它机器路由（官方原话 route on this, never by parsing message）。
  if (code !== '') enriched.code = code;
  return enriched;
}

/** 等待类工具认为「还有活人」的状态集合（官方 :28）。 */
const ACTIVE_WAIT_STATUSES = new Set(['running', 'provisioning']);
/** 没有可推进的对端时的固定说明（官方 :29）。 */
const NO_ACTIVE_PEER_MESSAGE = 'No other Team member is running or provisioning. wait_agent cannot make progress or wake inactive teammates. Re-list with list_agents and team_task_list, then use send_message to wake each required inactive teammate before waiting again.';
/**
 * 把任务 id 品牌化。**与官方逐字等价**：官方实现是恒等函数
 * （`export function TeamTaskId(id) { return id; }`，
 * dsh-experimental-agent-team/lib/types/types.js:15-17），运行期不校验。
 * 这里本地实现以去掉一份加载期依赖；drift-check 会持续校验官方是否仍是恒等函数。
 * @param id - 任务 id 字符串。
 * @returns 同一个字符串。
 */
function TeamTaskId(id) {
  return id;
}

/** 报告里每个字段的长度上限（防止把整份日志塞进一条消息）。 */
export const REPORT_LIMITS = Object.freeze({
  summary: 4000,
  evidenceItem: 2000,
  evidenceCount: 24,
  unresolvedItem: 1000,
  unresolvedCount: 24,
  changedFiles: 64,
  acceptance: 2000,
});

/**
 * `acceptance` 缺省时的文本。**只有它**代表「调用方根本没提供验收结论」。
 *
 * 提成常量是因为 P0-B 的开始校验要按**身份**判它（===），不是在正文里 grep 中文：
 * 一旦有人改了这句措辞，grep 会静默失效，而常量比较会当场红。
 */
export const NOT_VERIFIED_ACCEPTANCE = '未提供（按未验证处理）';

/**
 * 表达「验收命令没跑」的措辞。命中它 + status=completed = 自相矛盾（P0-B）。
 *
 * 只收**明确说自己没跑**的说法，不误伤「跑过但没写细节」。
 */
const NOT_RUN_ACCEPTANCE = /(?:^|[^a-z])not\s+run(?:[^a-z]|$)|没有?跑|未运行|未执行|没测试/iu;

/**
 * `acceptance` 是不是**整段只在说没跑**。
 *
 * 为什么不能直接 `NOT_RUN_ACCEPTANCE.test(acceptance)`：2026-12-20 真机 session-2581ba51
 * 的 frontier-auditor 交了一份 completed：主验收是「产物写入后 `read` 回读 total 255 行 /
 * 16853 字节」，但文末如实写了一句「未运行论文编译与出图（写域仅限本审计文件）」——
 * 旧正则命中「未运行」就把整份报告判成「验收没跑」，逼它删掉这句真实限制才过。
 * 判据：命中「没跑」措辞时，若同段还有**不含该措辞的具体句子**（长度 ≥ 40 或带证据形状），
 * 说明这是「某项没跑」的如实披露，不是整段没验收。
 * @param {string} text - acceptance 正文。
 * @returns {boolean} true = 整段只有「没跑」，应拒绝 completed。
 */
function acceptanceOnlySaysNotRun(text) {
  const source = typeof text === 'string' ? text : '';
  if (!NOT_RUN_ACCEPTANCE.test(source)) return false;
  if (EVIDENCE_SHAPE_RE.test(source)) return false;
  const rest = source
    .split(/[\r\n。；;]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '' && !NOT_RUN_ACCEPTANCE.test(segment));
  return !rest.some((segment) => segment.length >= SUBSTANTIVE_ACCEPTANCE_LENGTH);
}


/**
 * 「这条未决项其实是**自报为空**」的判据（2026-12-14 第五轮真机 session-d710ceb7）。
 *
 * 现场：builder-p5 提交 `unresolved: ["无。备注（非阻塞）：最初要求的 run_code 工具…"]`，
 * 它自报为空、后面跟一句非阻塞备注；而「completed 不许带未决项」把它当成 1 条阻止验收的
 * 未决项拒了 —— 队员只能再交一次并整条删掉，**连带把那条有用的备注也删了**。
 * 判据只认明确的自报空：整条以「无」开头且紧跟分隔符/结尾，或整条就是 none / n/a / 不适用。
 * 「无风险…」「无误」这类不紧跟分隔符的**不算** —— 宁可误报也不能把真实未决项抹掉。
 */
const SELF_DECLARED_EMPTY = /^(?:无(?=$|[\s。，,.;；:：、)）]|（|\()|none\b|n\/a\b|不适用(?=$|[\s。，,.;；:：]))/iu;
/** `acceptance` 算作「够具体」的最短长度（码元）。低于它且不含证据特征时，不算验收结论。 */
const SUBSTANTIVE_ACCEPTANCE_LENGTH = 40;

/**
 * `acceptance` 是否**看起来含真证据**：命令、路径、行号、退出码、编号步骤。
 *
 * 2026-11-28 第四轮真机（session-70779bb1 R4 seq=53）：队员把逐条编号的完整证据写在
 * acceptance 里、evidence 留空，被「completed 必须有 evidence」拒掉一次。
 * 两处都是有效载荷，规则必须认可两种写法 —— 否则惩罚的是写法不同，不是没证据。
 */
const EVIDENCE_SHAPE_RE = /[`\r\n]|\d+\)|=>|->|→|:[0-9]+|(?:^|\s)(?:node|npm|pnpm|pwsh|git|pytest|npx)\s/iu;

/** `report_result` 的返回值形状。 */
const REPORT_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    delivered: { type: 'boolean', required: true },
    status: { type: 'string', required: true, enum: ['completed', 'blocked', 'needs_decision'] },
    unresolved: { type: 'array', required: true, items: { type: 'string' } },
    /**
     * 报告头行 + 未决项（**不是全文**，2026-12-04 改）。
     * 全文已经投递给 Lead 了；发件人自己写的内容没必要再读一遍 —— 实测该字段
     * 在 builder 会话里 4 次共 6,922 字符，全是它自己刚写进参数里的东西。
     * 保留头行（证明投给谁、绑哪条任务）与未决项（它还要处理的动作）。
     */
    report: { type: 'string', required: true },
    diagnostics: { type: 'array', required: true, items: { type: 'string' } },
    // 顶层「你还没做完的那一步」（2026-11-15 第七轮）。
    // 与 diagnostics 的语义**刻意分开**：diagnostics 是附注、模型会跳过；
    // 而「任务还挂在 in_progress，你还欠一次 team_task_update」是必须做的动作。
    // 验收方连续几轮判「report_result 不闭环、未修」，就是因为这条当时只在 diagnostics 里。
    // 没有欠账时不写这个键（省略，不是空串）。
    nextAction: { type: 'string' },
    /**
     * 质量判定（Verifier，2026-12-14 接线）。只在本次调用带了 verdict 参数时出现。
     * `state` 是**服务端算出来的**：作者自证一律落成 self-claimed，`requested` 保留
     * 调用方原本要的那一档，于是「被降级」这件事在数据里看得见。
     */
    verdict: {
      type: 'object',
      additionalProperties: false,
      properties: {
        state: { type: 'string', required: true },
        by: { type: 'string', required: true },
        requested: { type: 'string', required: true },
        independent: { type: 'boolean', required: true },
        reason: { type: 'string' },
        // ⚠️ 2026-12-14 真机第二轮（session-d710ceb7）：这个键**必须**声明。
        // runtime.verdictReport 会往 entry.verdict 写 at（判定时间），而输出 schema 是
        // additionalProperties:false + 宿主对返回值做严格校验 ——
        // 漏声明 = 6/6 次调用都报 "value.verdict.at" is not a declared property，
        // 而**落账其实是成功的**（副作用先于返回值校验），于是调用方永远看不到判定结果。
        at: { type: 'string' },
      },
    },
  },
};

/**
 * 公共入口的容器判型（纵深防御，不是现网缺陷）。
 *
 * 宿主参数层对 `type:'array'` 会做 `Array.isArray` 并在 execute 之前抛 ToolArgsError，
 * 所以今天生产路径不可达；但这两个字面上是「导出函数 + 参数对象」的公共边界，
 * 非数组走到 `.map` 会以 `TypeError: ... is not a function` 的形式失败——
 * 报错说不清是哪个字段错了。成本两行，收益是失败可读（2026-10-05 审查 §1-⑦）。
 * @param value - 候选值。
 * @param label - 报错里显示的字段名。
 * @returns 原数组。
 */
function asArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`${label} 必须是数组（收到 ${describeValue(value, ERROR_ECHO_LIMIT)}）`);
  return value;
}

/** 把一个字符串数组净化成「非空、去空白、有上限」的列表。 */
function cleanList(raw, itemLimit, countLimit, label) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error(`report_result 失败：${label} 必须是数组`);
  const out = [];
  for (const item of raw) {
    if (typeof item !== 'string') throw new Error(`report_result 失败：${label} 里每一项都必须是字符串`);
    const trimmed = item.trim();
    if (trimmed === '') continue;
    if (trimmed.length > itemLimit) throw new Error(`report_result 失败：${label} 里有一项超过 ${itemLimit} 字符（把细节压缩成结论）`);
    out.push(trimmed);
    if (out.length >= countLimit) break;
  }
  return out;
}

/**
 * 校验 `report_result` 的入参，返回规范化报告。
 *
 * 这里有**两条硬规则**（不是建议）：
 *   * `status === 'completed'` 必须有至少一条证据 —— 「做完了但没有任何证据」不接受；
 *   * `unresolved` 里的每一项都会被 Lead 当成「未完成」处理（所以它非空时 status 通常是 blocked）。
 *
 * @param args - 工具入参。
 * @returns {{status, summary, evidence, acceptance, unresolved, changedFiles}}
 */
export function validateReport(args) {
  const raw = args !== undefined && args !== null && typeof args === 'object' ? args : {};
  const status = raw.status;
  if (status !== 'completed' && status !== 'blocked' && status !== 'needs_decision') {
    throw new Error('report_result 失败：status 只能是 completed / blocked / needs_decision');
  }
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  if (summary === '') throw new Error('report_result 失败：summary 不能为空');
  if (summary.length > REPORT_LIMITS.summary) throw new Error(`report_result 失败：summary 超过 ${REPORT_LIMITS.summary} 字符（给结论，不要贴原文）`);
  const evidence = cleanList(raw.evidence, REPORT_LIMITS.evidenceItem, REPORT_LIMITS.evidenceCount, 'evidence');
  const unresolvedRaw = cleanList(raw.unresolved, REPORT_LIMITS.unresolvedItem, REPORT_LIMITS.unresolvedCount, 'unresolved');
  // ── 「无 / 无。备注…」不是未决项（2026-12-14 第五轮真机 session-d710ceb7）──────────────
  // 现场：builder-p5 提交 unresolved: ["无。备注（非阻塞）：最初要求的 run_code 工具在本会话
  // 工具表中仍不存在，本次结果来自 Lead 批准的替代执行面 pwsh"] —— 它**自报为空**，
  // 紧跟一句非阻塞备注。而上面那条「completed 不许带未决项」把它当成 1 条阻止验收的未决项拒了，
  // 它只能再交一次并整条删掉（连带把备注也删了 —— 那条备注其实是有用的信息）。
  // 判据只认**明确的自报空**：整条以「无」开头且紧跟标点/结尾，或整条是 none/n/a/不适用。
  // 「无风险…」「无误」这类不以分隔符收尾的**不算**（避免把真实未决项抹掉）。
  const unresolved = unresolvedRaw.filter((item) => !SELF_DECLARED_EMPTY.test(item));
  const changedFiles = cleanList(raw.changed_files, 500, REPORT_LIMITS.changedFiles, 'changed_files');
  const acceptanceRaw = raw.acceptance;
  let acceptance = NOT_VERIFIED_ACCEPTANCE;
  if (acceptanceRaw !== undefined && acceptanceRaw !== null && acceptanceRaw !== '') {
    if (typeof acceptanceRaw !== 'string') throw new Error('report_result 失败：acceptance 必须是字符串');
    const trimmed = acceptanceRaw.trim();
    if (trimmed.length > REPORT_LIMITS.acceptance) throw new Error(`report_result 失败：acceptance 超过 ${REPORT_LIMITS.acceptance} 字符`);
    if (trimmed !== '') acceptance = trimmed;
  }
  // ── 「证据」的判据：evidence 或 acceptance 里有实质内容即可（2026-11-28 第四轮真机）──
  // 现场（session-70779bb1 R4 seq=53）：队员把**全部真实证据**写在 acceptance 里
  // （逐条编号：team_task_list 的 revision、claim 的 TEAM_TASK_BLOCKED 原文、
  //  write 的 Created file、read 读回的行、edit 被拒的原文），evidence 留空，
  // 于是被「completed 必须有 evidence」拒了 —— 一份**完全诚实**的报告被打回，
  // 它只能重发一次（seq=58 才成功）。这是我们自己的规则在误伤诚实行为。
  //
  // 判据改法：两个字段本就可以放证据，不再只认 evidence。
  // 仍拒绝「什么都没有」的 completed —— 那才是要拦的那种（只发一句「做完了」）。
  const acceptanceProvided = acceptance !== NOT_VERIFIED_ACCEPTANCE;
  // acceptance 里是否**含具体证据**（命令/输出/文件行号/编号步骤）。
  // 为什么需要这条：真机上同一个人可能把证据写在 evidence，也可能全写在 acceptance。
  // 两处都是有效载荷，规则必须认可两种写法，否则就是在惩罚「写法不同」而不是「没证据」。
  // 但**空泛的一句「做完了」仍然不算** —— 那正是要拦的。
  // 反过来也成立：evidence 里如果有真实命令与输出，它本身就说明了「验过什么」，
  // 不该再强制另写一段 acceptance（那同样是惩罚写法）。
  const evidenceLooksLikeAcceptance = evidence.length > 0
    && evidence.some((item) => SUBSTANTIVE_ACCEPTANCE_LENGTH <= item.length || EVIDENCE_SHAPE_RE.test(item));
  const acceptanceLooksLikeEvidence = acceptanceProvided
    && (acceptance.length >= SUBSTANTIVE_ACCEPTANCE_LENGTH || EVIDENCE_SHAPE_RE.test(acceptance));
  if (status === 'completed' && evidence.length === 0 && !acceptanceLooksLikeEvidence) {
    throw new Error('report_result 失败：status=completed 既要验收结论、又要证据。'
      + '证据放 evidence（推荐，一行一条：真实命令与输出 / 文件:行号）；'
      + '写进 acceptance 也可以，但要具体（含命令、输出、行号或编号步骤），空泛一句「做完了」不算。'
      + '没有证据就报 blocked 或 needs_decision。');
  }
  // ── completed 必须带**显式**验收结论（2026-11-28，内部验证提案 P0-B）────
  // 修的是同一份返回值里的**语义自相矛盾**：status 的 schema 描述是
  // `completed = done and verified`（本文件上方 :2320 附近的 parameters 描述），
  // 而 acceptance 缺省会被渲染成「验收：未提供（按未验证处理）」。
  // 于是一份「已完成」可以同时自称「按未验证处理」—— 这不算宽严问题，是自相矛盾。
  // 而 PLAYBOOK 告诉 Lead「report_result 就是验收对象」，它收到的却是一份自称未验证的完成。
  //
  // 只收紧 completed：blocked / needs_decision **仍然允许**不提供 acceptance ——
  // 「诚实地报未验证」不该被惩罚（那是本插件一直在保护的行为）。
  if (status === 'completed' && acceptance === NOT_VERIFIED_ACCEPTANCE && !evidenceLooksLikeAcceptance) {
    throw new Error('report_result 失败：status=completed 必须让 Lead 看得出「你验了什么」——'
      + '写 acceptance（推荐：你跑了哪条验收命令、真实结果），'
      + '或把同样内容写进 evidence（真实命令与输出 / 文件:行号 本身就说明了验过什么）。'
      + '验收没跑就说明白，并把 status 改成 blocked 或 needs_decision —— 不要用 completed 掩盖未验证。'
      + '（acceptance 写「not run + 原因」是诚实回答，但它不构成 completed。）');
  }
  if (status === 'completed' && acceptanceOnlySaysNotRun(acceptance)) {
    throw new Error('report_result 失败：acceptance 表明验收**没有跑**（' + acceptance.slice(0, 60) + '），'
      + '这与 status=completed 矛盾。要么真跑一次并写真实结果，要么把 status 改成 blocked / needs_decision。');
  }
  // ── completed 与未决项自相矛盾（2026-12-14 第四轮真机 session-d710ceb7）────────────
  // 现场：builder-p4 交了一份 status=completed 的报告，unresolved 里却有 2 条
  // 「每一项都阻止验收」的未决项；第一次因 acceptance 写「未运行」被拒，第二次只把
  // acceptance 改写成「核查型验收」就让同一事实过了 —— tester-p4 的独立复核正是据此
  // 判它 rejected（「report 的 status=completed 与自身未决项矛盾」）。
  // 这不是宽严问题：本插件的 formatReportParts 已经把未决项渲染成
  // 「未决项（N，每一项都阻止验收）」，所以 completed + 非空 unresolved 就是**自相矛盾**，
  // 不该靠 Lead 肉眼发现。要报 completed 就先解决它们；解决不了就报 blocked / needs_decision。
  if (status === 'completed' && unresolved.length > 0) {
    throw new Error('report_result 失败：status=completed 与未决项矛盾 —— 未决项的定义是「每一项都阻止验收」，'
      + '你列了 ' + String(unresolved.length) + ' 条。先解决它们再报 completed；'
      + '解决不了就把 status 改成 blocked / needs_decision，未决项照旧留在 unresolved 里。'
      + '（研究局限、非阻断观察不是未决项：写进 summary 或 evidence，不要放这里。）'
      + '（把未决项留在 completed 报告里，Lead 会以为已经通过。）');
  }
  // ── 「删掉未决项」不是解决（2026-12-14 第五轮真机 session-d710ceb7）────────────────
  // 现场：builder-p5 的 completed 报告因 unresolved 里写着「run_code 不存在」被上面那条拒了，
  // 它下一次提交**把这条删掉**就通过了 —— 而那个事实一条没变，只是被 Lead 授权用 pwsh 替代。
  // 「删除一条真实存在的未决项」在结构上无法与「真的解决了它」区分（我们只有文本），
  // 所以这里不假装能判真假，只钉**可以判的那部分**：同一份报告在同一轮里被同一条规则拒过，
  // 紧接着的那份如果**未决项从 N 条降到 0**、而 evidence/acceptance 里**没有出现该未决项的
  // 关键片段**，就必须在返回值里留一条显式诊断，让 Lead 一眼看到「这是删掉的，不是解决的」。
  // 放在**返回值**而不是抛错：报告本身是交付，删掉未决项也不是伪造证据 —— 但沉默会让
  // 「删掉 = 通过」变成一条可复制的捷径。
  return { status, summary, evidence, acceptance, unresolved, changedFiles };
}

/**
 * 把一份报告渲染成**两份产物**：投递给 Lead 的全文，与发件人自己看的那一小段。
 *
 * ── 为什么必须一次生成、而不是「先拼全文再按行拆回来」────────────────────────────
 * 旧实现是 `formatReport()` 拼字符串，然后 `reportHead(text)` 用
 * `lines.findIndex((line) => line.startsWith('未决项'))` 把未决项那一段**从字符串里找回来**。
 * 这个设计连着出了两次真机事故，都是同一类：
 *   ① 第一版从**前**找 → evidence 里抄了上一份报告，切点被劫持，21 行 / 1458 字符全回灌；
 *   ② 第二版改成从**后**找 → 这一轮扛住了，但它是**对症修复**：
 *      只要 summary / evidence / acceptance 能塞任意文本，任何「按行首关键字切」的做法
 *      都有被劫持的可能；而且它给后来者留下一条**隐式约束** ——
 *      「改 formatReport 时必须记住未决项节要放在最后」，写错了不会报错，只会静默回灌。
 *
 * 根治办法是**结构共享**：头行与未决项节都由同一个 `report` 对象直接生成，
 * 全程不解析自己刚拼出来的字符串。于是：
 *   * 不存在切点，也就没有劫持；
 *   * `formatReport` 想怎么排布正文都不影响 digest；
 *   * 那条隐式约束消失（不再有「必须放最后」这条规矩要记）。
 *
 * @param name - 队员名。
 * @param report - validateReport 的返回值。
 * @param taskId - 绑定的任务 id（可选）。
 * @returns `{ full, head }`：full = 投递给 Lead 的正文；head = 发件人自己看的头行 + 未决项。
 */
export function formatReportParts(name, report, taskId) {
  const header = `【report_result】${name} · ${report.status}${taskId === undefined ? '' : ` · 任务 ${taskId}`}`;
  // 未决项节：结构直接给，不经字符串。
  const unresolvedLines = report.unresolved.length > 0
    ? [`未决项（${report.unresolved.length}，每一项都阻止验收）：`, ...report.unresolved.map((item) => `- ${item}`)]
    : ['未决项：无'];
  const lines = [
    header,
    '',
    `摘要：${report.summary}`,
    `验收：${report.acceptance}`,
  ];
  if (report.evidence.length > 0) {
    lines.push('', '证据：');
    for (const item of report.evidence) lines.push(`- ${item}`);
  }
  if (report.changedFiles.length > 0) {
    lines.push('', `改动文件（${report.changedFiles.length}）：`);
    for (const item of report.changedFiles) lines.push(`- ${item}`);
  }
  lines.push('', ...unresolvedLines);
  return {
    full: lines.join('\n'),
    // 发件人只需要两样：证明投给谁/绑哪条任务的头行，以及它接下来还要处理的未决项。
    head: [header, ...unresolvedLines].join('\n'),
  };
}

/**
 * 把报告渲染成投递给 Lead 的文本。格式固定，便于 Lead（与排查者）一眼看出未决项。
 *
 * 只是 `formatReportParts().full` 的薄包装（保留这个导出是因为测试与外部调用点读它）。
 * @param name - 队员名。
 * @param report - validateReport 的返回值。
 */
export function formatReport(name, report, taskId) {
  return formatReportParts(name, report, taskId).full;
}

/**
 * 把「上一份被同一条规则拒过的报告」与「这一次的提交」比对，判断未决项是不是被**删掉**的。
 *
 * 为什么需要它（2026-12-14 第五轮真机 session-d710ceb7）：
 * builder-p5 的 completed 报告因 unresolved 里有「run_code 不存在，无法执行…」被拒；
 * 下一次它把这条**删掉**就通过了 —— 而那个事实一条没变（只是 Lead 授权改用 pwsh 替代）。
 * 「删掉一条真实未决项」与「真的解决了它」在纯文本层面无法区分，所以这里只判**能判的部分**：
 * 上次被拒时未决项非空、这次一条都没有、且这次的 evidence/acceptance 里没有出现那些未决项
 * 的关键片段（前 12 字符）—— 也就是「没有留下任何解决痕迹」。
 * 命中就返回一句话给调用方（进 diagnostics），不抛错：报告是交付本身，删未决项也不是伪造证据；
 * 但**沉默**会让「删掉 = 通过」变成一条可复制的捷径。
 *
 * @param previous - 上一份被拒的报告（{unresolved, evidence, acceptance}），可能 undefined。
 * @param report - 本次 validateReport 的产物。
 * @returns {string|undefined} 提示语；undefined = 看不出问题。
 */
export function unresolvedDropNote(previous, report) {
  if (previous === null || previous === undefined) return undefined;
  const prior = Array.isArray(previous.unresolved)
    ? previous.unresolved.filter((item) => typeof item === 'string' && item.trim() !== '')
    : [];
  if (prior.length === 0) return undefined;
  const now = Array.isArray(report?.unresolved) ? report.unresolved : [];
  if (now.length > 0) return undefined;
  const haystack = [...(Array.isArray(report?.evidence) ? report.evidence : []), String(report?.acceptance ?? '')].join('\n');
  const trace = prior.some((item) => {
    const key = item.trim().slice(0, 12);
    return key !== '' && haystack.includes(key);
  });
  if (trace) return undefined;
  return '这份 completed 报告把上一次被拒时列出的 ' + String(prior.length) + ' 条未决项删掉了，'
    + '而 evidence / acceptance 里没有出现它们任何一条的解决痕迹（前 12 字符都搜不到）。'
    + '删掉不等于解决：如果它们确实已经不需要了，请在报告里用一句话说明「为什么它可以撤回」'
    + '（Lead 会据此判断，而不是靠你去掉那一行）。';
}

/**
 * 一个成员的模型可见行（官方 :35-71）。
 * Lead 伪行省略只有队员才有的 provisioning 字段，所以只要求 identity/role/status/diagnostics。
 */
const MEMBER_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    target: { type: 'string', required: true },
    role: { type: 'string', required: true, enum: ['lead', 'teammate'] },
    status: { type: 'string', required: true, enum: ['running', 'inactive', 'provisioning', 'failed'] },
    description: { type: 'string' },
    provider: { type: 'string' },
    context: { type: 'string', enum: ['fresh', 'fork'] },
    model: { type: 'string' },
    diagnostics: { type: 'array', required: true, items: { type: 'string' } },
  },
};

/**
 * 把成员行暴露成模型可见的 `target`（官方 :73-79）。
 *
 * ── 2026-11-15 真机 P0：这里原来用 `...details` **原样透传**，直接炸了两类错 ──────
 * 实测（session-987dedcf）每一次 `list_agents` 都是 ToolOutputError：
 *   Error: tool "list_agents" returned invalid output:
 *     missing required property "value[1].diagnostics";
 *     "value[1].path" is not a declared property (additionalProperties: false);
 *     "value[1].depth" is not a declared property (additionalProperties: false)
 *
 * 根因是**两代宿主的成员行形状不一样**，而透传把它们都原样送进了 schema 校验
 * （dsh-tools 会拿 MEMBER_LIST_VALUE_SCHEMA 校验返回值，dsh-tools/lib/index.js:3543-3544）：
 *   * rc.2 的 listMembers 行：带 diagnostics，不带 path/depth —— 恰好合规；
 *   * rc.3 的 listDescendants 行：带 **path / depth**（两个都没声明），
 *     且 **不保证带 diagnostics**（我们自己的注解链也只在有内容时才加）→ required 缺失。
 * 所以「透传」在 rc.3 上是必然失败。这里改成**显式投影**：只取 schema 里声明过的字段，
 * 没内容就补空数组。多一个字段都不要 —— additionalProperties:false 会当场拒收。
 *
 * 注：path 其实是好信息（队员在树里的路径，也是任务 ownerName 的来源），
 * 但**加字段必须同时改 schema**，否则就是一次 ToolOutputError。这里先不加，
 * 免得把「显示多一列」变成「工具直接报错」；要加的话必须连 schema 一起改。
 * @param member - 任意一代的成员行。
 * @returns {object} 严格符合 MEMBER_VIEW_SCHEMA 的对象。
 */
function modelMember(member) {
  const row = member !== null && typeof member === 'object' ? member : {};
  const out = {
    target: typeof row.target === 'string' ? row.target : (typeof row.name === 'string' ? row.name : String(row.id ?? 'teammate')),
    role: row.role === 'lead' ? 'lead' : 'teammate',
    status: typeof row.status === 'string' && row.status !== '' ? row.status : 'inactive',
    // required 字段：没有就补空数组，绝不省略。
    diagnostics: Array.isArray(row.diagnostics) ? row.diagnostics.filter((d) => typeof d === 'string') : [],
  };
  // 可选字段：只在真有值时才写（写 undefined 同样会被校验判错）。
  for (const key of ['description', 'provider', 'context', 'model']) {
    if (typeof row[key] === 'string' && row[key] !== '') out[key] = row[key];
  }
  return out;
}

/** 一条共享任务（官方 :81-132）。 */
const TASK_VIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', required: true },
    revision: { type: 'integer', required: true },
    subject: { type: 'string', required: true },
    description: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['pending', 'in_progress', 'completed', 'deleted'] },
    ownerName: { type: 'string' },
    // ⚠️ 2026-11-15 真机 P0（session-987dedcf 第二轮）：rc.3 的 projectTaskView
    // **一定会**把 ownerId 投出来（dsh-agent-team/src/task-view.ts:51
    // `...task.ownerId === undefined ? {} : { ownerId: task.ownerId }`），
    // 而这份 schema 是照 rc.2 抄的、没声明该字段 →
    //   Error: tool "team_task_update" returned invalid output:
    //     "value.ownerId" is not a declared property (additionalProperties: false)
    // 只要任务被谁 claim 过，team_task_get / list / update 三个工具就**全部报错**。
    // ownerId 是会话 id，ownerName 是给人看的名字，两个都要。
    ownerId: { type: 'string' },
    blockedBy: { type: 'array', required: true, items: { type: 'string' } },
    writeScopes: { type: 'array', required: true, items: { type: 'string' } },
    ready: { type: 'boolean', required: true },
    writeScopeWarnings: { type: 'array', required: true, items: { type: 'string' } },
    // 本插件附加（官方没有）：创建时的写域建议，只给模型看。
    // 为什么必须在这里声明 —— 宿主会用这份 schema 校验返回值（dsh-tools/lib/index.js:3543-3544），
    // 声明漏了就是一次 ToolOutputError，而这条任务的创建其实已经成功了
    // （2026-11-10 的 send_message P0 就是同一个坑，见 SEND_VALUE_SCHEMA 的长注释）。
    advice: { type: 'array', items: { type: 'string' } },
    // 本插件附加（官方没有）：这条任务的**冻结验收文件**（P0-A，2026-11-28）。
    // 官方 createTask 不认这个键，所以它在 lib/runtime.js 的账本里按任务 id 记着，
    // 读任务时再回填进来 —— 声明在这里是因为宿主会用这份 schema 校验返回值，
    // 漏声明就是一次 ToolOutputError，而任务其实已经建成了（与上面 advice 同一个坑）。
    acceptanceFiles: { type: 'array', items: { type: 'string' } },
  },
};

/**
 * spawn_teammate 的返回值：官方 `{member}` + 本插件附加的 `role` / `route` / `diagnostics`
 * （INTERFACES §4 第 4 条：让 Lead 确认模型/强度真的生效；被丢掉的 effort 写进 diagnostics）。
 */
const SPAWN_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    member: { ...MEMBER_VIEW_SCHEMA, required: true },
    role: { type: 'string' },
    route: {
      type: 'object',
      additionalProperties: false,
      properties: {
        provider: { type: 'string', required: true },
        model: { type: 'string', required: true },
        reasoningEffort: { type: 'string' },
      },
    },
    diagnostics: { type: 'array', items: { type: 'string' } },
    // 本插件附加（官方没有）：这名队员**实际拿到的呈现档**。
    // 2026-12-14 第四轮真机（session-d710ceb7）：builder 的角色配置是「批量调用=关」，
    // 它拿到的就是 native（没有 run_code），但 spawn 回执里只有模型路由，没写档位，
    // 于是验收探针按「preset=ptc 就该有 run_code」判了 FAIL —— 这是回执缺信息，不是功能坏了。
    toolSurface: {
      type: 'object',
      additionalProperties: false,
      properties: {
        tier: { type: 'string', enum: ['ptc', 'native', 'inherited'], required: true },
        runCode: { type: 'boolean' },
      },
    },
  },
};

/** 成员列表的返回值（官方 :141-144）。 */
const MEMBER_LIST_VALUE_SCHEMA = { type: 'array', items: MEMBER_VIEW_SCHEMA };

/**
 * send_message / wake_teammate 的返回值。
 *
 * ⚠️ **这是 2026-11-10 一个 P0 的根因，改之前先读完这段。**
 *
 * 真机取证（session-00933fdf，21 名队员实测）：`send_message` 与 `wake_teammate`
 * 在 Lead 侧**每一次调用都失败**，模型看到的是：
 *   `Error: tool "send_message" returned invalid output: missing required property "value.status"`
 * 同一次会话里 12 次这种报错，Lead 只好改用 broadcast，还被误导以为「工具本身坏了」，
 * 在它自己的思考里写下「这是工具输出 schema 校验失败，说明工具本身有问题」。
 *
 * 根因：官方 `dsh-experimental-agent-team` 的 `sendAdmitted` 只返回
 *   `return { messageId };`（装机源码 lib/index.js，@returns "accepted inbox identity"），
 * **没有 status**；官方自己的 `send_message` 也不透传它，而是返回
 *   `return { sent: true };`（dsh-experimental-tool-agent-team/lib/index.js，
 *   其 SEND_VALUE_SCHEMA 是 `{sent: {type:'boolean', required:true, const:true}}`）。
 * 而本文件原先声明 `status` 为 required 并把官方返回值原样透传 ——
 * 于是**每一次成功投递都被宿主判定为输出非法**，成功变成了报错。
 *
 * 修法：schema 与 execute 的返回值**由我们自己定形**，不复用官方那个"内部结构"：
 *   * `status` 不再 required（官方值里没有，我们只在真拿到 `queued` 时才写）；
 *   * 新增 `accepted`（布尔，恒定 true = 这条消息确实进了对方邮箱）；
 *   * `messageId` 保留但**不 required**（官方回包偶尔给空串，不该因此判失败）。
 * 校验仍然有意义（拦截真正的坏形状），但不再把正常成功判成失败。
 */
const SEND_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    /** 投递被接受（进邮箱成功）。恒 true —— 失败会抛错，不会走到这里。 */
    accepted: { type: 'boolean', required: true },
    messageId: { type: 'string' },
    status: { type: 'string', enum: ['accepted', 'queued'] },
    // 本插件附加（官方没有；**仅 wake_teammate** 在前查到刚交付的报告时返回）：
    // 催办守卫的提醒，只给 Lead 看（2026-11-07 T10 ③）。send_message 不返回这个键。
    diagnostics: { type: 'array', items: { type: 'string' } },
  },
};

/**
 * 把官方 `sendMessage` 的回包**收敛成我们自己声明的形状**。
 *
 * 为什么不直接把官方返回值交出去（2026-11-10 P0）：官方 `sendAdmitted` 返回 `{ messageId }`，
 * 没有 `status`；官方自己的工具甚至完全丢掉它、只回 `{ sent: true }`。
 * 我们要比官方多一点信息（messageId 便于排查），但**不能让 schema 依赖官方内部结构** ——
 * 官方哪天加/减一个键，模型侧就会开始出现"输出非法"，而投递其实已经成功了。
 * 这里只承诺三件我们真的知道的事：进了邮箱（accepted）、官方给的回执 id（有就带上）、
 * 以及只有在官方明确回 `queued` 时才标注的 status。
 * @param value - 官方 sendMessage 的返回值（形状不保证）。
 * @returns {{accepted:true, messageId?:string, status?:'queued'}}
 */
function sendReceipt(value) {
  const id = value !== null && typeof value === 'object' ? value.messageId : undefined;
  const receipt = { accepted: true };
  if (typeof id === 'string' && id !== '') receipt.messageId = id;
  // 只认**官方明确说过 queued**；其它一律不写这个键（不猜 accepted，也不填默认值）。
  if (value !== null && typeof value === 'object' && value.status === 'queued') receipt.status = 'queued';
  return receipt;
}

/** `handoff_evidence` 的返回值形状。 */
const HANDOFF_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    /** 投递被接受（进对方邮箱成功）。恒 true —— 失败会抛错，不会走到这里。 */
    accepted: { type: 'boolean', required: true },
    /** 收件人的**名字**（已解析成树内真实成员；不是拼错就原样吞下的字符串）。 */
    target: { type: 'string', required: true },
    /** 收件人的角色（lead / teammate），便于发件人确认自己发对了层。 */
    targetRole: { type: 'string' },
    messageId: { type: 'string' },
    /** 本次投递里**审查者最该先复算几条**（= commands 的条数），一条不给就等于没交证据。 */
    commandsSent: { type: 'number', required: true },
    claimsSent: { type: 'number', required: true },
    logsSent: { type: 'number', required: true },
    concernsSent: { type: 'number', required: true },
    /**
     * 有几条 commands 的输出是**自称占位**（不是真跑出来的回显）。
     * 发件人靠它当场发现自己交的是清单而不是实证；>0 时 diagnostics 里还有一句指路。
     */
    placeholderCommands: { type: 'number' },
    /** 有几条没写 ran、只能按文字猜（启发式兜底的条数）。 */
    /** 发件人自报没跑（ran: false）的条数 —— 零歧义。 */
    declaredPlaceholders: { type: 'number' },
    /** 工具按文字猜出来的占位条数（没写 ran）—— 可能猜错。 */
    guessedPlaceholders: { type: 'number' },
    /** 路径确定不存在的 logs 条数（相对路径判不了的不计入）。 */
    missingLogs: { type: 'number' },
    /** 路径判不了的 logs 条数（相对路径且没给绝对 cwd）—— 不是不存在。 */
    unprobedLogs: { type: 'number' },
    guessedCommands: { type: 'number' },
    diagnostics: { type: 'array', items: { type: 'string' } },
  },
};

/**
 * 把一份取证包渲染成**给审查者看的消息正文**（纯函数，可单测）。
 *
 * ── 设计约束（每一条都有理由，改之前先读）──────────────────────────────────────
 * 1. **命令与真实输出必须成对出现**：只给命令不给输出 = 「我说我跑了」；只给输出不给命令 =
 *    「不知道这是哪来的」。两者都在，审查者才能**原样重跑**并逐字比对。
 * 2. **日志只给路径 + 摘要，绝不贴整段**：审查者是另一个上下文窗口，把 5000 行日志灌进去
 *    等于把它的预算烧光（这正是 TEAMMATE_CARD「取数与汇报有界」要防的）。
 * 3. **concerns 单独成节且排在最后**：发件人自己标「这里我不确定」的地方，是审查者
 *    「精准攥写修复指令」的第一手输入 —— 它比审查者自己猜要准得多。
 * 4. 每条 claim / command 都带**编号**：审查者的回复可以直接引用「第 3 条不成立」，
 *    不必复述长句。这是「精准」二字的落点。
 *
 * @param {object} payload - 已校验的取证包。
 * @param {string} payload.fromName - 发件队员名。
 * @param {string} payload.fromRole - 发件角色 id（可为空）。
 * @param {string} payload.summary - 这次交付在做什么。
 * @param {string[]} payload.claims - 声称做成了什么。
 * @param {Array<{command:string, output:string, cwd?:string}>} payload.commands - 真跑过的命令与输出。
 * @param {Array<{path:string, note?:string}>} payload.logs - 落盘日志路径 + 摘要。
 * @param {string[]} payload.concerns - 发件人自己觉得可疑、要对方重点看的地方。
 * @returns {string} 投递给审查者的正文。
 */
export function formatHandoff(payload) {
  const data = payload !== null && typeof payload === 'object' ? payload : {};
  const from = typeof data.fromName === 'string' && data.fromName !== '' ? data.fromName : '一名队员';
  const role = typeof data.fromRole === 'string' && data.fromRole !== '' ? `（角色 \`${data.fromRole}\`）` : '';
  const claims = Array.isArray(data.claims) ? data.claims : [];
  const commands = Array.isArray(data.commands) ? data.commands : [];
  const logs = Array.isArray(data.logs) ? data.logs : [];
  const concerns = Array.isArray(data.concerns) ? data.concerns : [];
  const lines = [];
  lines.push(`[取证包 · 待复算] 来自 ${from}${role}。`);
  const summary = typeof data.summary === 'string' ? data.summary.trim() : '';
  if (summary !== '') lines.push('', '## 这次交付在做什么', summary);
  lines.push(
    '',
    '## 我声称做成了什么（逐条独立，请逐条判真假）',
    ...(claims.length === 0 ? ['（未声明 —— 这份取证包没有可判的对象，直接退回）'] : claims.map((item, index) => `${index + 1}. ${item}`)),
    '',
    '## 我真跑过的命令与真实输出（请原样重跑并逐字比对；编号就是回复时该引用的编号）',
  );
  if (commands.length === 0) {
    lines.push('（一条都没给 —— 这就是「它说它测过了」，不许当成已验证）');
  } else {
    // 占位符标记（2026-12-04 真机 session-0c11603e 取证）：Lead 自己发的那份取证包里，
    // commands[].output 写的是「（Lead 侧预期回显，verify 需自己重跑核对）…」——它没跑过。
    // 审查者当场在 unresolved 里识破了，但那花掉了它一整轮去分辨真假。
    // 这里把**自称占位**的条目当场标出来：发件人看得见提醒，审查者能直接跳过、不浪费复算。
    let placeholders = 0;
    let guessed = 0;
    commands.forEach((item, index) => {
      const cwd = typeof item?.cwd === 'string' && item.cwd !== '' ? `   # cwd: ${item.cwd}` : '';
      // 自报优先、启发式兜底（见 roster.commandRan 的注释：两版启发式都被真机证伪，
      // 所以「这条跑没跑过」以发件人自己写的 ran 为唯一真值，猜只在它没写时才发生）。
      const verdict = commandRan(item);
      if (verdict.source === 'heuristic') guessed += 1;
      if (verdict.ran === false) placeholders += 1;
      let tag = '';
      if (verdict.ran === false && verdict.source === 'declared') {
        tag = '   ⚠️ 占位·发件人自报没跑（ran: false）：这条**没有真实回显**，复算只能自己跑，不许当已验证';
      } else if (verdict.ran === false) {
        tag = `   ⚠️ 占位·疑似（命中「${verdict.marker}」，这是猜的）：复算前先确认它是不是真跑过；下次直接写 ran: false/true 就不用猜`;
      }
      lines.push(`${index + 1}) \`${item?.command ?? ''}\`${cwd}${tag}`, '   输出：', ...String(item?.output ?? '').split('\n').map((row) => `   | ${row}`));
    });
    if (placeholders > 0) {
      lines.push(`（${placeholders}/${commands.length} 条命令是占位：这份取证包只能当「要跑哪几条」的清单，不能当复算依据）`);
    }
    if (guessed > 0) {
      lines.push(`（有 ${guessed} 条没写 ran，工具只能按文字猜；写上 ran: true/false 可以消除歧义 —— 猜错的代价是真跑过的人被要求重跑）`);
    }
  }
  if (logs.length > 0) {
    lines.push('', '## 落盘的日志/产物（按路径自己读，不要让它贴给你）');
    // 存在性标注（2026-12-04 真机 session-0c11603e 第五轮，builder-5 当场验出）：
    // 路径不存在时原来照样计数、零提示，审查者按路径去读才发现是空的。
    // 现在 exists===false 的条目直接标出来：审查者不必浪费一轮去读一个空路径。
    let missing = 0;
    let unprobed = 0;
    logs.forEach((item, index) => {
      const note = typeof item?.note === 'string' && item.note !== '' ? ` —— ${item.note}` : '';
      // unknown 的三种原因必须分开说（builder-5 第七轮点出的 P2）：
      // 说成「没给 cwd」会让**给了相对 cwd** 的人以为自己填了却没用 —— 措辞误导。
      const why = item?.basis === 'relative-cwd'
        ? '你给的 cwd 是相对路径，工具无法确定基准 —— cwd 必须是绝对路径'
        : item?.basis === 'stat-failed'
          ? '解析时出错了（权限或非法字符）'
          : '相对路径且没给 cwd，工具不知道以哪为基准';
      const gone = item?.exists === 'missing'
        ? '   ⚠️ 这条路径**不存在**（发件人给的那一刻就没有）：读之前先让它确认，别当成「它忘贴了」'
        : item?.exists === 'unknown'
          ? `   （路径判不了：${why}。不是不存在，是工具看不到基准目录）`
          : '';
      if (item?.exists === 'missing') missing += 1;
      if (item?.exists === 'unknown') unprobed += 1;
      lines.push(`${index + 1}. \`${item?.path ?? ''}\`${note}${gone}`);
    });
    if (missing > 0) {
      lines.push(`（${missing}/${logs.length} 条日志路径不存在：这几条读不到任何内容，别把它们算作证据）`);
    }
    if (unprobed > 0) {
      const hasRelativeCwd = logs.some((item) => item?.basis === 'relative-cwd');
      const hint = hasRelativeCwd
        ? 'cwd 必须是**绝对路径**（相对 cwd 定不了基准）；或直接写绝对路径'
        : '给它加 cwd（绝对路径），或直接写绝对路径';
      lines.push(`（${unprobed}/${logs.length} 条路径判不了：工具不知道以哪为基准 —— **不是不存在**。要判就${hint}）`);
    }
  }
  if (concerns.length > 0) {
    lines.push('', '## 我自己觉得可疑、请你重点看的地方（这是我最没底的部分）', ...concerns.map((item, index) => `${index + 1}. ${item}`));
  }
  // 收尾要求压成一行（2026-12-04 真机实测）：原来三行 190 字符，而审查者
  // （TEAMMATE_CARD 的 verify 角色稿）**本来就知道**该复算、该按编号回执、该给修复指令。
  // 实测三份取证包各带这 190 字符 × 4 份 = 760 字符纯重复。压成一行保留全部三个动作。
  lines.push('', '## 给你的要求', '别信声称：逐条复算后按编号指出**哪一条不成立**、依据是什么，产出精准修复指令（不用重做这份活）。');
  return lines.join('\n');
}

/**
 * 探测一条 logs[].path 是否真的存在（纯副作用最小：只 stat，不读内容）。
 *
 * 返回三态而不是布尔：
 *   * `true`  —— 解析到真实文件/目录；
 *   * `false` —— 确定不存在（绝对路径，或相对 cwd 能解析且父目录存在）；
 *   * `undefined` —— **判不了**（相对路径且没有 cwd / 父目录都不存在 / 权限拒绝）。
 * 把「判不了」与「确定不存在」分开是必须的：混成一个布尔会让「跨机路径」
 * 被误报成「文件丢了」，那比不检查更糟。
 *
 * @param filePath - logs[].path 原文。
 * @param cwd - 该条的 cwd（可选；相对路径以它为基准）。
 * @returns {boolean|undefined}
 */
function probePath(filePath, cwd) {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (raw === '') return undefined;
  let target = raw;
  if (!isAbsolutePath(raw)) {
    const base = typeof cwd === 'string' && cwd.trim() !== '' ? cwd.trim() : '';
    if (base === '') return undefined; // 相对路径又没有 cwd：基准不明，不猜
    target = base.replace(/[\\/]+$/u, '') + '/' + raw;
  }
  try {
    return existsSync(target);
  } catch {
    return undefined; // 权限/非法字符等：判不了，不冤判
  }
}

/**
 * 把 logs[] 里每条路径的**存在性结论**算出来（三态，且**判不了时也如实说**）。
 *
 * ── 为什么不能只返回 true/false（2026-12-04 真机第五轮，我自己踩的）──────────────
 * 第一版只给 `true` / `undefined`，而 `undefined` 在 JSON 里会被**丢掉**，
 * 于是「相对路径 + 没给 cwd」的条目在正文与返回值里**完全没有痕迹** ——
 * 看起来跟「检查过、没问题」一样。而真机上队员的写域常常是相对路径、
 * cwd 又不一定给（它就是自己当前目录），所以这一档恰恰最常见。
 *
 * 现在返回 `{ state, target }`：
 *   * `state: 'exists'`    —— 解析到真实文件；
 *   * `state: 'missing'`   —— 确定不存在（绝对路径，或相对路径 + 给了 cwd）；
 *   * `state: 'unknown'`   —— **判不了**（相对路径没给 cwd / 权限拒绝）。
 * `unknown` 会明确写进正文与 diagnostics，措辞是「判不了，不是不存在」——
 * 不冤判，也不假装检查过。
 *
 * @param filePath - logs[].path 原文。
 * @param cwd - 该条的 cwd（可选；相对路径以它为基准）。
 * @returns {{state:'exists'|'missing'|'unknown', target:string}}
 */
function probeLogPath(filePath, cwd) {
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (raw === '') return { state: 'unknown', target: '', basis: 'empty' };
  let target = raw;
  let basis = 'absolute';
  if (!isAbsolutePath(raw)) {
    const declared = typeof cwd === 'string' ? cwd.trim() : '';
    if (declared === '') {
      // ── 相对路径 + 没给 cwd：**不许判 missing**（2026-12-04 第六轮真机，builder-5 当场验出）──
      // 真机事故：三条 logs 里有一条文件**确实存在**，但因为它写的是相对路径、而条目没带 cwd，
      // 工具回落到**宿主进程的 cwd**（插件目录），于是解析成一个不存在的路径 → 报 missing。
      // 发件人（Lead）看到的是「3/3 条日志路径不存在」，而实际只有 2 条不存在。
      // 根因是我上一版的设计错：**拿工具进程的 cwd 去猜发件人的工作目录**。
      // 工具进程的 cwd 是插件的安装目录，与发件人的工作区根本不是同一个地方 ——
      // 用它解析相对路径必然误报，而误报的代价是「真写了日志的人被要求重写」。
      //
      // 所以这一档只能判 unknown：不是不存在，是**我们不知道它以哪为基准**。
      // 想让它判 exists/missing，给该条加 cwd（schema 已加），或写绝对路径。
      return { state: 'unknown', target: raw, basis: 'no-cwd' };
    }
    // ── cwd 自己也必须是**绝对路径**（2026-12-04 第七轮真机，builder-5 与我共同确认）──
    // 真机事故：只判 `declared !== ''` 就往下拼，于是 `cwd: ".probe-tmp/round7"` 这种
    // **相对 cwd** 拼出来的 target 仍是相对路径 → existsSync 又按进程 cwd 解析 →
    // 又踩回「拿进程 cwd 当基准」那个老坑。同一个输入，结论随进程而变（实测：在
    // <会话目录> 下 exists、在插件目录下 missing）。
    // 相对 cwd 与「没给 cwd」在**可信度上完全等价**：都定不了基准。
    // 所以同样判 unknown，但 basis 分开记 —— 提示语要能告诉发件人「你填的 cwd 得是绝对路径」，
    // 否则它会以为自己没填（措辞误导是 builder-5 特意点出来的 P2）。
    if (!isAbsolutePath(declared)) {
      return { state: 'unknown', target: raw, basis: 'relative-cwd' };
    }
    basis = 'declared-cwd';
    target = declared.replace(/[\\/]+$/u, '') + '/' + raw;
  }
  try {
    return { state: existsSync(target) ? 'exists' : 'missing', target, basis };
  } catch {
    return { state: 'unknown', target, basis: 'stat-failed' };
  }
}

/** 跨平台绝对路径判据（Windows 盘符 / UNC / POSIX 根）。 */
function isAbsolutePath(value) {
  const text = typeof value === 'string' ? value : '';
  return /^[A-Za-z]:[\\/]/u.test(text) || /^\\\\/u.test(text) || text.startsWith('/');
}

/**
 * 校验并规范化 `handoff_evidence` 的入参。
 *
 * 与 `validateReport` 同一条纪律：**空壳不接受**。一份没有 claims 也没有 commands 的
 * 「取证包」等于发了一句「我干完了」—— 那正是本插件反复在治的病。
 *
 * @param args - 工具入参。
 * @returns {{summary:string, claims:string[], commands:Array, logs:Array, concerns:string[]}}
 */
export function validateHandoff(args) {
  const raw = args !== undefined && args !== null && typeof args === 'object' ? args : {};
  const pickText = (value, limit, label, required) => {
    if (value === undefined || value === null) {
      if (required) throw new Error(`handoff_evidence 失败：${label} 不能为空`);
      return '';
    }
    if (typeof value !== 'string') throw new Error(`handoff_evidence 失败：${label} 必须是字符串`);
    const trimmed = value.trim();
    if (required && trimmed === '') throw new Error(`handoff_evidence 失败：${label} 不能为空`);
    if (trimmed.length > limit) throw new Error(`handoff_evidence 失败：${label} 超过 ${limit} 字符（给结论，细节放日志文件）`);
    return trimmed;
  };
  const list = (value, itemLimit, countLimit, label) => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw new Error(`handoff_evidence 失败：${label} 必须是数组`);
    const out = [];
    for (const item of value) {
      if (typeof item !== 'string') throw new Error(`handoff_evidence 失败：${label} 里每一项都必须是字符串`);
      const trimmed = item.trim();
      if (trimmed === '') continue;
      if (trimmed.length > itemLimit) throw new Error(`handoff_evidence 失败：${label} 里有一项超过 ${itemLimit} 字符（把细节压成结论或写进日志文件）`);
      out.push(trimmed);
      if (out.length >= countLimit) break;
    }
    return out;
  };

  const summary = pickText(raw.summary, HANDOFF_LIMITS.summary, 'summary', true);
  const claims = list(raw.claims, HANDOFF_LIMITS.claimItem, HANDOFF_LIMITS.claimCount, 'claims');
  const concerns = list(raw.concerns, HANDOFF_LIMITS.concernItem, HANDOFF_LIMITS.concernCount, 'concerns');

  const commands = [];
  if (raw.commands !== undefined && raw.commands !== null) {
    if (!Array.isArray(raw.commands)) throw new Error('handoff_evidence 失败：commands 必须是数组（每项 {command, output, cwd?}）');
    for (const entry of raw.commands.slice(0, HANDOFF_LIMITS.commandCount)) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('handoff_evidence 失败：commands 里每一项都必须是 {command, output, cwd?} 对象');
      }
      const command = pickText(entry.command, HANDOFF_LIMITS.commandItem, 'commands[].command', true);
      const output = pickText(entry.output, HANDOFF_LIMITS.outputChars, 'commands[].output', true);
      const cwd = pickText(entry.cwd, HANDOFF_LIMITS.logPath, 'commands[].cwd', false);
      // ran：发件人**自报**这条是否真跑过（可选）。这是零歧义的一档，见 commandRan 的注释。
      if (entry.ran !== undefined && typeof entry.ran !== 'boolean') {
        throw new Error('handoff_evidence 失败：commands[].ran 必须是布尔值（true = 你真跑过，false = 这是预期/占位）');
      }
      commands.push({ command, output, ...(cwd === '' ? {} : { cwd }), ...(entry.ran === undefined ? {} : { ran: entry.ran }) });
    }
  }

  const logs = [];
  if (raw.logs !== undefined && raw.logs !== null) {
    if (!Array.isArray(raw.logs)) throw new Error('handoff_evidence 失败：logs 必须是数组（每项 {path, note?}）');
    for (const entry of raw.logs.slice(0, HANDOFF_LIMITS.logCount)) {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error('handoff_evidence 失败：logs 里每一项都必须是 {path, note?} 对象');
      }
      const filePath = pickText(entry.path, HANDOFF_LIMITS.logPath, 'logs[].path', true);
      const note = pickText(entry.note, HANDOFF_LIMITS.logNote, 'logs[].note', false);
      // ── 存在性校验（2026-12-04 真机 session-0c11603e 第五轮，builder-5 当场验出）──────
      // 真机事实：logs 里放一条**不存在**的路径，返回值照样 logsSent:2、diagnostics:[]，
      // 零提示。审查者按路径去读才发现是空的 —— 而「日志路径」正是这份取证包里
      // 唯一不可复算的字段（命令能重跑，路径只能去读）。
      //
      // 为什么不直接 throw：三条理由，每条都是真机教训。
      //   ① 相对路径的基准是**发件人的 cwd**，工具进程的 cwd 未必相同（队员各写各的写域）；
      //   ② 发件人可能刚写完、还没来得及 flush（同一 turn 内并发）；
      //   ③ 「路径不存在」不等于「这份包没用」——其它 claims/commands 可能完全成立。
      // 所以改成**标注**：能判的判（绝对路径或相对 cwd 可解析），判不了的说判不了，
      // 并把结论放进 logs[] 的 exists 字段 + 一条 diagnostics，让审查者一眼知道
      // 「这条日志别去读了，读也是空的」。
      // 三态：exists / missing / unknown。**unknown 也要落字段** ——
      // 第一版把「判不了」写成 undefined，JSON 直接丢掉，看起来跟「检查过没问题」一样。
      const probe = probeLogPath(filePath, entry.cwd);
      logs.push({ path: filePath, ...(note === '' ? {} : { note }), exists: probe.state, ...(probe.state === 'unknown' ? { basis: probe.basis } : {}) });
    }
  }

  // 空壳闸门：一份既没有声称、也没有命令的「取证包」不接受。
  // 依据：用户在 2026-12-04 明确要的是「审查者能直捣黄龙」，而不是转达一句「我干完了」。
  if (claims.length === 0 && commands.length === 0) {
    throw new Error('handoff_evidence 失败：claims 与 commands 至少要有一项。'
      + '审查者拿到的必须是可复算的东西：你声称做成了什么（claims），以及你真跑过什么命令、真实输出是什么（commands）。'
      + '只有一句「我干完了」不算取证。');
  }

  return { summary, claims, commands, logs, concerns };
}

/** wait_agent 的返回值；`noProgress` 只在跳过等待的快捷路径上出现（官方 :160-185）。 */
const WAIT_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    timedOut: { type: 'boolean', required: true },
    // 本插件附加（官方没有这一项）：任务板未闭环提示，只给 Lead。
    // 官方 dsh-tools 会拿这份 schema 校验返回值（dsh-tools/lib/index.js:3541-3544），
    // 不声明就是模型侧一次 ToolOutputError。
    diagnostics: { type: 'array', items: { type: 'string' } },
    noProgress: {
      type: 'object',
      additionalProperties: false,
      properties: {
        reason: { type: 'string', required: true, const: 'no-active-peer' },
        message: { type: 'string', required: true },
      },
    },
  },
};

/**
 * interrupt_agent 的返回值。
 *
 * ── 2026-11-15 真机 P0：这份 schema 是照官方抄的，但我们两代实现都产不出它 ─────
 * 实测（session-987dedcf）每一次 interrupt_agent 都是 ToolOutputError：
 *   Error: tool "interrupt_agent" returned invalid output:
 *     missing required property "value.previousStatus";
 *     "value.accepted" is not a declared property (additionalProperties: false)
 * 原因：
 *   * rc.2 的 `agentTeams.interrupt(caller, target)` 官方实现根本不回 `previousStatus`；
 *   * rc.3 的 `subagents.interrupt(id, authority)` 是**同步、无返回值**（void），
 *     所以 team-api 只能回 `{accepted:true}`。
 * 也就是「中断**已经发生了**，但工具因为返回值不合 schema 而报错」——
 * 与 spawn_teammate 那个坑同一类：动作成功、报错假象、模型重试。
 *
 * 现在按**两代都真的能产出**的字段重写：
 *   accepted（required）：中断请求已被接受；
 *   previousStatus（可选）：只在确实观测到中断前的状态时才写（rc.2 可能给）。
 * 不再把它设成 required —— 没有任何一代能保证给。
 */
const INTERRUPT_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    accepted: { type: 'boolean', required: true },
    previousStatus: { type: 'string', enum: ['running', 'inactive'] },
    // 本插件附加（官方没有）：这次中断**丢掉什么**。只对 previousStatus==='running' 时给 ——
    // 真机 session-9677126a 里 Lead 只拿到 {accepted:true}，看不出代价，于是以为
    // 「停了个没在产出的东西」，实际丢掉的是整轮取证结果，用户当场质问。
    // 官方 dsh-tools 会拿这份 schema 校验返回值（dsh-tools/lib/index.js:3541-3544），
    // 不声明就是模型侧一次 ToolOutputError（集成测试已经拦到过一次）。
    diagnostics: { type: 'array', items: { type: 'string' } },
  },
};

/** team_task_list 的返回值（官方 :195-206）。 */
const TASK_LIST_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    tasks: { type: 'array', required: true, items: TASK_VIEW_SCHEMA },
    nextCursor: { type: 'integer' },
  },
};

/**
 * ask_lead 的返回值。`question` 回显实际投递出去的正文（含固定前缀），
 * 队员能据此确认 Lead 看到的是哪一句。
 */
const ASK_LEAD_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    delivered: { type: 'boolean', required: true },
    question: { type: 'string', required: true },
    message_id: { type: 'string', required: true },
    status: { type: 'string', required: true, enum: ['accepted', 'queued'] },
    diagnostics: { type: 'array', required: true, items: { type: 'string' } },
  },
};

/**
 * broadcast_message 的返回值：每个目标独立成功/失败，汇总成 lossless JSON。
 * 官方 dsh-tools 会用 output.schema 校验工具返回值（dsh-tools/lib/index.js:3543-3544），
 * 所以这里声明的字段必须与 execute 实际返回的形状完全一致。
 */
const BROADCAST_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    sent: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', required: true },
          // 与 SEND_VALUE_SCHEMA 同形：accepted 恒 true，其余可选（理由见那边的长注释）。
          accepted: { type: 'boolean', required: true },
          messageId: { type: 'string' },
          status: { type: 'string', enum: ['accepted', 'queued'] },
        },
      },
    },
    failed: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', required: true },
          error: { type: 'string', required: true },
        },
      },
    },
    skipped: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: { type: 'string', required: true },
          reason: { type: 'string', required: true },
        },
      },
    },
    // 定向指令误用广播时的提醒（只有在串里有点名 + "其他人忽略" 时才出现）。
    // 必须在这里声明：宿主按 output.schema 校验返回值，漏声明就是一次 ToolOutputError
    // —— 而这次广播其实已经发出去了（2026-11-10 send_message 的 P0 就是同一个坑）。
    diagnostics: { type: 'array', items: { type: 'string' } },
  },
};

/** 两个开关工具的返回值（本插件定义；schema 必须覆盖所有返回字段，见文件头）。 */
const CONTROL_VALUE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    enabled: { type: 'boolean', required: true },
    members: { type: 'array', items: { type: 'string' } },
    diagnostics: { type: 'array', required: true, items: { type: 'string' } },
    // ── 2026-11-15 第六轮：这个字段被验收方点名六轮，一直没有真的出现过 ────────────
    // runtime.disable 从第一天就返回 wasEnabled（INTERFACES §3 :284 也这么写的），
    // 但 disable_agent_team **从来没把它放回工具返回值** —— 于是验收方每轮都看到
    // {ok,enabled,members,diagnostics}，把这记成「六轮未修」。
    // 它确实缺失，且是有用的：只有 wasEnabled 才能区分「这次真的关了」与「本来就关着」。
    wasEnabled: { type: 'boolean' },
    // 关团时**还没来得及拆**的队员（它们这一轮还在跑）。必须声明：
    // 宿主按 output.schema 校验返回值，漏声明就是一次 ToolOutputError
    // —— 而那次关团其实已经生效了。
    // 有这个字段，模型才知道「团队已关」不等于「它们已经不在了」，
    // 也就不会在它们稍后报错时误判成插件坏了。
    deferredTeardown: { type: 'array', items: { type: 'string' } },
  },
};

/**
 * 声明规范输出 schema + 紧凑的模型可见 JSON（官方 :214-222 逐字）。
 * @param schema - 单个工具的值 schema。
 * @returns defineTool 接受的 output 声明。
 */
function jsonOutput(schema) {
  return {
    schema,
    render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
  };
}

/** 取回 Agent 作用域工具发现保证的精确调用者（官方 :224-228 逐字）。 */
function callingAgent(agent, toolName) {
  /* v8 ignore next 2 -- Team tools are registered only in an exact Agent scope, so discovery supplies this carrier. */
  if (agent === void 0) throw new Error(`${toolName} requires a calling Agent`);
  return agent;
}

/**
 * 取 rc.3 的 ctx.subagents（成员/通信/中断的替代入口）。
 *
 * rc.3 把 roster 与消息从 ctx.agentTeams 搬到了这里。拿不到就是拿不到 ——
 * team-api 会据此退回 rc.2 的路径，或给出可执行的报错。
 * @param {object} agentTeams - 当前持有的域服务（rc.3 下它的 ctx 上有 subagents）。
 * @returns {object|undefined}
 */
function subagentsOf(agentTeams) {
  if (agentTeams === undefined || agentTeams === null) return undefined;
  const ctx = agentTeams.ctx;
  if (ctx === undefined || ctx === null) return undefined;
  try {
    if (typeof ctx.get === 'function') {
      const found = ctx.get('subagents');
      if (found !== undefined && found !== null) return found;
    }
  } catch {
    // 落到属性访问
  }
  try {
    return ctx.subagents ?? undefined;
  } catch {
    return undefined;
  }
}

/** 域服务缺失时给出可读错误，而不是 `undefined.spawnTeammate is not a function`。 */
function requireTeam(agentTeams, toolName) {
  if (agentTeams === undefined || agentTeams === null) {
    throw new Error(`${toolName} 失败：ctx.agentTeams 不可用（官方 agent-team 行未启用？）`);
  }
  return agentTeams;
}

/**
 * 安全解析调用者的团队身份，永不抛错（诊断文本取值不许把交付路径带崩）。
 * @param agentTeams - 官方域服务（可缺）。
 * @param agent - 调用者 agent。
 * @returns membership 或 undefined。
 */
function safeMembership(agentTeams, agent) {
  if (agent === undefined || agent === null) return undefined;
  // ── rc.2：域服务自己带 roster ──
  if (agentTeams !== undefined && agentTeams !== null && typeof agentTeams.tryMembership === 'function') {
    try {
      return agentTeams.tryMembership(agent) ?? undefined;
    } catch {
      return undefined;
    }
  }
  // ── rc.3：tryMembership 已被官方删除（升级指南「ctx.agentTeams 移除…名册…API」）──
  // ⚠️ 2026-11-15 修的一处**静默致命**：这一份原来只认 rc.2 的 tryMembership，
  // 于是 rc.3 下它**恒返回 undefined**，连带：
  //   * callerIsLead() 恒 false → 所有「只给 Lead」的诊断（任务板未闭环提醒、
  //     任务板不可用提示）**在 rc.3 里一次都不会出现**；
  //   * callerName() 恒退化成裸会话 id。
  // 这类「功能还在但永远不触发」的失效最难看出来了：不报错、也不生效。
  // rc.3 的成员关系改由 ctx.subagents.rootOf 表达：rootOf(agent) === agent 即根（Lead）。
  const subagents = subagentsOf(agentTeams);
  if (subagents === undefined || typeof subagents.rootOf !== 'function') return undefined;
  try {
    const root = subagents.rootOf(agent);
    if (root === undefined || root === null) return undefined;
    const isLead = root === agent || root.id === agent.id;
    // ⚠️ 名字必须走官方的 namesOf().self，**不能**用 agent.id 兜底：
    // rc.3 的任务视图里 ownerName = member.path，若这里返回裸 id，
    // callerName() 会命中这个分支拿到 id → report_result 的
    // `task.ownerName === name` 永远 false → 报告永远绑不上任务坐标
    // （而症状只是「task_id 不在你名下」，看起来像用户填错了 id）。
    let name = isLead ? 'lead' : undefined;
    if (name === undefined && typeof subagents.namesOf === 'function') {
      try {
        const names = subagents.namesOf(agent);
        if (typeof names?.self === 'string' && names.self !== '') name = names.self;
      } catch {
        // 落到 id
      }
    }
    return {
      root,
      id: agent.id,
      role: isLead ? 'lead' : 'teammate',
      name: name ?? String(agent.id),
    };
  } catch {
    return undefined;
  }
}

/**
 * 调用者（队员）的**模型可见名字**。唯一可靠来源是域服务：
 * ReactLoopAgent 上没有 name 字段（官方 dsh-agent-loop/lib/index.js:747-789 的字段清单），
 * 而 tryMembership 对队员返回 {root, id, role: 'teammate', name}
 * （官方 dsh-experimental-agent-team/lib/index.js:405-410）。拿不到时如实退回 id，不猜。
 * @param agentTeams - 官方域服务（可缺）。
 * @param caller - 调用者 agent。
 * @returns 队员名，或退化的 id 文本。
 */
function callerName(agentTeams, caller) {
  const membership = safeMembership(agentTeams, caller);
  if (typeof membership?.name === 'string' && membership.name !== '') return membership.name;
  // ── rc.3：tryMembership 已删，名字改用官方的 namesOf(agent).self ──────────────
  // ⚠️ 2026-11-15 修的一处**会静默毁掉任务绑定**的 bug：
  //   rc.3 的任务视图里 `ownerName` 是 **member.path**（= 队员名，见
  //   dsh-agent-team/src/task-board.ts:236 `ownerName: member.path`），
  //   而 report_result 用 `task.ownerName === callerName(...)` 判断「这条任务是不是我的」。
  //   如果 callerName 退化成裸会话 id，这个相等判断**永远为 false**
  //   → 报告永远绑不上任务坐标，且只留一条「task_id 不在你名下」的误导性诊断
  //   （用户会以为是 id 写错了）。
  // 正确来源：dsh-subagent 的 namesOf(agent) 返回 {self, parent}，
  // 根是 'lead'，队员是从根算起的路径名 —— 与任务视图的 ownerName 同一套口径。
  const subagents = subagentsOf(agentTeams);
  if (subagents !== undefined && typeof subagents.namesOf === 'function') {
    try {
      const names = subagents.namesOf(caller);
      if (typeof names?.self === 'string' && names.self !== '') return names.self;
    } catch {
      // 落到 id
    }
  }
  return String(caller?.id ?? 'teammate');
}

/**
 * 读任务板列表，**永不抛错**：这些调用点全部在诊断/提示路径上，
 * 任务板读不到不该把交付路径带崩（report_result 已经把报告投出去了，list_agents 已经把名单拿到了）。
 *
 * ── 2026-11-15 P0-1：为什么现在要单独记下 `lastBoardError` ────────────────────
 * rc.3 的任务板 `state()` 会抛 `TEAM_DISABLED`（dsh-agent-team/lib/index.js:436），
 * 而这个函数把它**吞成空数组**。于是「官方开关没开」与「任务板真的没有任务」
 * 在调用方看来**完全一样**——用户看到的就是「任务板一直是空的」，没有任何报错。
 * 这正是最难查的那种失败。现在把最近一次失败原因记下来，让诊断路径（list_agents /
 * wait_agent 的收尾提示）能如实说「读不到，因为 X」而不是假装「0 条」。
 * @param agentTeams - 官方域服务（可缺）。
 * @param caller - 调用者 agent。
 * @returns 任务视图数组；任何异常都退化成空数组（失败原因见 lastBoardError()）。
 */
let boardReadError;
function safeTasks(agentTeams, caller) {
  if (agentTeams === undefined || agentTeams === null || typeof agentTeams.listTasks !== 'function') {
    boardReadError = undefined;
    return [];
  }
  try {
    const rows = agentTeams.listTasks(caller);
    boardReadError = undefined;
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    boardReadError = error instanceof Error ? error.message : String(error);
    return [];
  }
}

/**
 * 最近一次任务板读取失败的原因（读成功过就清空）。
 * @returns {string|undefined}
 */
function lastBoardError() {
  return boardReadError;
}

/** 调用者是不是这个团队的 Lead（域服务是唯一真值；拿不到就按「不是」处理 = 不加提示）。 */
function callerIsLead(agentTeams, caller) {
  return safeMembership(agentTeams, caller)?.role === 'lead';
}

/**
 * report_result 之后补一句任务板对账（2026-10-14 现场 session-00001000：
 * 7 个队员全部交了 completed 报告，而任务板 4 条从创建到会话结束一直是 pending）。
 *
 * 只管**调用者自己名下**的条目：别人的、以及没被 claim 的都不归它收尾
 * （队员卡里那条「Lead 没给 task id 就别碰任务板」是同一件事的另一面）。
 * 这里**不代队员改状态**：complete 是它的决定，插件只把「你还欠一次 team_task_update」
 * 摆到它眼前，并带上 CAS 要用的当前 revision。
 *
 * @param tasks - safeTasks 的产物。
 * @param name - 调用者名字（官方任务视图里 owner 就是按名字暴露的 ownerName）。
 * @param status - 本次报告的 status。
 * @param taskId - 本次报告绑定的任务坐标（undefined = 未绑定，按旧口径全部点名）。
 * @returns 零或一条诊断。
 */
function reportBoardFollowUps(tasks, name, status, taskId) {
  const mine = tasks.filter((task) => task?.status === 'in_progress'
    && typeof task.ownerName === 'string' && task.ownerName === name
    && (taskId === undefined || String(task.id) === taskId));
  if (mine.length === 0) return [];
  const listed = mine.map((task) => String(task.id) + '（当前 revision ' + String(task.revision) + '）').join('、');
  if (status === 'completed') {
    return ['报告已投递给 Lead，但你 claim 的 ' + listed + ' 还挂在 in_progress：逐条 team_task_update action=complete（expected_revision 用上面那个）。Lead 验收不过会 reopen。'];
  }
  return ['你 claim 的 ' + listed + ' 还挂在 in_progress，而这次报的是 ' + status + '：team_task_update action=release 把它交回任务板，别占着（expected_revision 用上面那个）。'];
}

/**
 * 读当前团队名册（两代同一套路由，**不自己判代际**）。
 *
 * 为什么必须走 team-api 而不是直接调 agentTeams.listMembers（2026-12-14 真机连带的第二个 P0）：
 * 0.3.0-rc.1 的 TeamService 只有 {isEnabled, setEnabled, createTask, getTask, listTasks, updateTask}
 * （asar 实读 dsh-agent-team/lib/index.js），**没有 listMembers**；成员面搬到了
 * ctx.subagents（listDescendants / rootOf）。直接调会抛 TypeError —— 而本文件的调用点都在
 * try/catch 里，于是不崩，但会**静默降级**：名字去重失效、Ticket.owner 校验形同虚设。
 * team-api.listMembers 已经做了两代分派（0.2 用它、0.3 走 listDescendants），
 * 所以这里只留一条路，不许再长出第二套实现。
 *
 * @param agentTeams - ctx.get('agentTeams')（可缺）。
 * @param caller - 任意树成员（内部归一到树根）。
 * @returns {Promise<Array<object>|undefined>} 成员行；读不到时 undefined（不抛，缺口由调用方留痕）。
 */
async function readMemberRows(agentTeams, caller) {
  if (agentTeams === undefined || agentTeams === null) return undefined;
  // 「名册源在不在」必须**先判**，不能直接等 team-api 的返回值：
  // team-api.listMembers 在 subagents 也不可用时返回 `[]`（它的末行
  // `if (typeof subagents?.listDescendants !== 'function') return []`），
  // 而 `[]` 在本文件里表示「名册确实为空」—— 那会把 owner 校验从
  // 「读不到 → 放行并留痕」变成「读不到 → 全拒」，正常的 claim 全部被拦。
  // 能力缺失时这里返回 undefined（=读不到），语义才与原来一致。
  const subagents = subagentsOf(agentTeams);
  const hasSource = typeof agentTeams.listMembers === 'function'
    || (subagents !== undefined && subagents !== null && typeof subagents.listDescendants === 'function');
  if (!hasSource) return undefined;
  try {
    const rows = await teamApi.listMembers({ agentTeams, subagents, lead: caller });
    return Array.isArray(rows) ? rows : undefined;
  } catch {
    return undefined;
  }
}

/** 现有队员名集合（含 lead），供 nextTeammateName 去重；域服务不可用/查询失败时退化为只有 lead。 */
async function takenNames(agentTeams, agent) {
  const taken = new Set(['lead']);
  const rows = await readMemberRows(agentTeams, agent);
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.name === 'string' && row.name !== '') taken.add(row.name);
  }
  return taken;
}

/**
 * 生成投递幂等键（Assignment.idempotencyKey 的键构造，单独成函数便于单测）。
 *
 * 为什么键里要含**正文指纹**而不是只含「发件人+收件人」：
 * 同一个人给同一个人发两条**不同**指令是正常操作（改需求、补充说明）。
 * 只按人对人做键，会把第二条正确投递当成「重复」吞掉 —— 那比重复投递还糟。
 * 反之，模型超时后重试时正文是**逐字相同**的，指纹一致，才该被判定为同一次投递。
 * @param {string} from - 发件人名字。
 * @param {string} to - 收件人名字。
 * @param {string} text - 正文。
 * @returns {string} 幂等键。
 */
function idempotencyKeyOf(from, to, text) {
  const seed = String(from ?? '') + '\u0000' + String(to ?? '') + '\u0000' + String(text ?? '');
  // FNV-1a 32 位：够用（只在一个进程的台账里做键），且无依赖。
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return 'msg:' + hash.toString(16) + ':' + seed.length;
}
/**
 * 归属强校验（Ticket.owner，审计稿 §4.3「禁止孤儿任务」的最小增量）。
 *
 * ── 现状与缺口 ───────────────────────────────────────────────────────────────
 * 现在「孤儿任务」（owner 已死但任务还挂在 in_progress）由 orphanOwnerNote
 * **事后标注**给 Lead 看（lib/roster.js 的 orphanOwnerNote）。那是补救不是预防：
 * 任务板照样被占着，Lead 照样得逐条 reassign / release。
 *
 * ── 这条门做什么 / 不做什么 ──────────────────────────────────────────────────
 * 它只在**写入那一刻**拦一种情况：owner 指向一个**不在当前名册**的名字。
 * 三种合法的「不校验」场景必须放行，否则会误伤正常用法：
 *   ① 名册读不到（域服务缺席 / 查询抛错）→ 放行并记诊断（不能因为查不到就拒绝干活）；
 *   ② owner 是会话 id（rc.3 的 reassign 要求 id）→ 放行，它不在 name 表里是正常的；
 *   ③ owner 恰好等于调用者自己 → 放行（claim 自己不必再查一遍名册）。
 * 与插件既有哲学一致：**只在能确定错的时候拒绝**，不确定就放行并留痕。
 * @param agentTeams - ctx.get('agentTeams')。
 * @param caller - 调用者 agent。
 * @param owner - 本次要写入的 owner（可能已被翻译成 id）。
 * @param diagnostics - 出参：放行时也要能说明「为什么没校验」。
 * @returns {string|undefined} 拒绝理由；undefined = 放行。
 */
async function ownerRejection(agentTeams, caller, owner, diagnostics) {
  const text = typeof owner === 'string' ? owner.trim() : '';
  if (text === '') return void 0; // omit / 空 = 取消指派，不是指向一个不存在的 owner
  const self = safeMembership(agentTeams, caller);
  if (self?.name === text) return void 0;
  // 会话 id 形状：不参与名字校验（rc.3 的 reassign 收的就是 id）。
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/iu.test(text) || text.startsWith('session-')) return void 0;
  const rows = await readMemberRows(agentTeams, caller);
  const names = Array.isArray(rows)
    ? (() => {
      const set = new Set();
      for (const row of rows) {
        if (typeof row?.name === 'string' && row.name !== '') set.add(row.name);
        if (typeof row?.id === 'string' && row.id !== '') set.add(row.id);
      }
      return set;
    })()
    : void 0;
  if (names === void 0) {
    diagnostics?.push('名册读不到：本次没有校验 owner "' + text + '" 是否真实存在（不是不校验，是无从校验）。');
    return void 0;
  }
  if (names.has(text)) return void 0;
  const known = [...names].filter((n) => !/^[0-9a-f]{8}-[0-9a-f]{4}-/iu.test(n) && !n.startsWith('session-'));
  // ── 候选名单不许截断到「看不见当前成员」（2026-12-14 第四轮真机）──────────────
  // 原来只列前 8 个 + `…`，而名册是**按创建顺序**排的：本轮真正在用的
  // builder-p4 / tester-p4 / verify-p4 全被 `…` 吃掉，提示里列出来的全是前几轮的旧名字。
  // 一条写着「现在能用的是」的提示把人引向已经不再使用的名字，比不给提示更坏。
  // 团队规模有上限（12 角色编制 + Lead），完整列出来最多几十个字符；超过 24 个才折叠，
  // 且明确给出总数与去处。
  const listed = formatKnownOwners(known);
  return '任务板拒绝：owner "' + text + '" 不在当前团队名册里 —— 这会把任务派给一个不存在的成员（孤儿任务）。'
    + (known.length === 0 ? '当前名册为空。' : ('现在能用的是：' + listed + '。'))
    + ' 要么用 list_agents 核对名字后重试，要么先 spawn_teammate 把人建出来。';
}

/**
 * 任务板拒绝 owner 时展示的「现在能用的是」名单（2026-12-14 第四轮真机）。
 *
 * 单独成函数是为了能被 selftest 逐字钉住：这条文案的缺陷是**看不见当前成员**，
 * 而它不是逻辑错误 —— 只有对着名单读一遍才发现。名单按创建顺序给（域服务原序），
 * 24 个以内完整列出；更多才折叠，并同时给出总数与完整名单的去处。
 *
 * @param {string[]} known - 名册里的成员名（不含会话 id）。
 * @returns {string} 可直接拼进错误正文的名单。
 */
export function formatKnownOwners(known) {
  const names = Array.isArray(known) ? known.filter((name) => typeof name === 'string' && name !== '') : [];
  if (names.length <= 24) return names.join('、');
  return names.slice(0, 24).join('、') + '…（共 ' + String(names.length) + ' 个，完整名单用 list_agents）';
}
/**
 * 解析工具的目标成员：同时接受 `target`（队员名，官方语义）与 `agent_id`（agent id 写法）。
 *
 * 为什么要有 `agent_id` 这个别名（2026-10-01 现场）：官方的
 * `@deepseek-ai/dsh-tool-subagent-control` 也提供 `send_message` / `list_agents` / `interrupt_agent`
 * 三个**同名**工具，但它的参数是 `agent_id`、`list_agents` 输出的是裸 agent id。我们那三个工具
 * 在更深的 agent 作用域里遮蔽它；一旦我们的安装缺失（宿主重启，修法见 lib/resume.js），
 * 露出来的就是官方那份 —— 会话里于是留下 `send_message({agent_id: …})` 这种调用形状。
 * 模型会照着上下文里的旧形状再调一次，所以这里把两种写法都收下，并按名字翻译：
 * 官方域服务的 `resolveActiveMember` 只认**名字**（dsh-experimental-agent-team/lib/index.js:350-362
 * `state.members.find(candidate => candidate.name === name)`），所以 id 必须先翻译成名字。
 *
 * @param args - 工具参数。
 * @param agentTeams - 官方域服务（可能 undefined）。
 * @param caller - 调用者 agent（列成员用）。
 * @param toolName - 报错文案里的工具名。
 * @returns {Promise<string>} 可直接交给域服务的队员名（或 'lead'）。
 */
async function resolveTarget(args, agentTeams, caller, toolName) {
  const byName = typeof args?.target === 'string' ? args.target.trim() : '';
  const byId = typeof args?.agent_id === 'string' ? args.agent_id.trim() : '';
  if (byName !== '' && byId !== '' && byName !== byId) {
    throw new Error(`${toolName} 失败：target 与 agent_id 同时给出且不一致（二者指同一个成员，只给一个）`);
  }
  const raw = byName !== '' ? byName : byId;
  if (raw === '') throw new Error(`${toolName} 失败：缺少目标（给 target（队员名）或 agent_id（agent id））`);
  if (raw === 'lead') return raw;
  // 名字优先原样使用；不在名单里才尝试当 id 翻译（与原实现的判据一致）。
  //
  // ⚠️ 2026-12-14：**唯一的改动**是名册来源 —— 原来直接调 `agentTeams.listMembers`，
  // 而 0.3.0-rc.1 的 TeamService 没有这个方法（成员面在 ctx.subagents），于是
  // `typeof agentTeams.listMembers !== 'function'` 那个前置守卫让 0.3 上**恒走 return raw**：
  // agent_id 写法从来没被翻译过。现在统一走 readMemberRows（team-api 两代分派）。
  //
  // 为什么不改成「只有像 uuid 才查名册」省 IO（试过，被自己的闸门打红）：
  // 测试与真机上都有 `agent_id: 'builder-7'` 这种**短 id** 形状，按形状猜会把它们当名字放行，
  // 于是 id→name 翻译失效。语义比 IO 重要 —— 名册读一次而已，工具调用本来就不是热路径。
  const rows = await readMemberRows(agentTeams, caller);
  if (!Array.isArray(rows)) return raw; // 名单查不到就把原样交给域服务，让它的错误信息说话
  if (rows.some((row) => row?.name === raw)) return raw;
  const byAgentId = rows.find((row) => row?.id === raw);
  return typeof byAgentId?.name === 'string' && byAgentId.name !== '' ? byAgentId.name : raw;
}

/**
 * 把 `spawnTeammate` 抛出的**官方错误码**翻译成带下一步动作的中文报错。
 *
 * 为什么不在插件侧自己判完就算了（2026-10-05 审查 §2.2 推论 2 + 用户截图）：
 * 官方的三道闸门都抛**英文散文**，模型看到的是「发生了错误」而不是「我该做什么」：
 *   * `TEAM_MEMBER_NAME_TAKEN`  `teammate name "X" was already used in this Team`
 *     （官方 roster.js:243-244）——插件已在 resolveSpawn 里预判过一次，这里兜的是
 *     并发窗口（预判是 check-then-use，不是原子的）；
 *   * `TEAM_MEMBER_LIMIT`      `Team member limit 48 reached`（官方 :246-247）
 *     ——历史累计帽，撞上就得抬 `maxMembers` 或换个团队；
 *   * `ACTIVATION_LIMIT_REACHED` `subagent limit reached (active child limit: 15)`
 *     （dsh-subagent/lib/index.js:728，容量来源 `maxActiveSubagents`，本机 15）
 *     ——**同时在线帽**，与上面那道完全不同：**满了不排队、直接拒绝**，而且池是
 *     进程级的（多个会话一起用团队会互相挤）。这条错在本地一直没有登记（MAINTAINER-NOTES.md §4.2）。
 *
 * 路由判据用官方的稳定错误码字段 `error.code`，不去 parse message——这是宿主自己
 * 写死的纪律（dsh-llm/lib/types/error.js:13「route on this, never by parsing message」）。
 *
 * @param error - spawnTeammate 抛出的值。
 * @param name - 本次尝试的队员名。
 * @param role - 本次尝试的角色 id。
 * @param taken - 已占用名字集合（用于给出可用建议）。
 * @returns 原错误，或换成带动作的中文错误（保留 cause）。
 */
function translateSpawnFailure(error, name, role, taken, agentTeams) {
  const code = typeof error?.code === 'string' ? error.code : '';
  // ── 2026-11-28 真机 session-70779bb1 seq=45 新增 DUPLICATE_AGENT_NAME ──────────
  // 现场：Lead 先派了 builder（自动命名），两秒后又想要一个 builder-*，于是直接调
  // spawn_teammate 不给 name —— 官方回的是**整句英文**：
  //   agent name "builder" is already used by another subagent you created; choose another name
  // 没被翻译是因为白名单里只有 rc.2 那四个 code。rc.3 的判重在 dsh-subagent
  // （asar 内 dsh-subagent 的 lib/index.js:798 与 src/names.ts:96，code = "DUPLICATE_AGENT_NAME"），
  // 而插件侧那次预判只查 listMembers + 历史名 —— 那个队员**刚建还在跑**，
  // 两边都没登记到它，于是预判没命中，英文原文就漏到了模型面前。
  if (code !== 'TEAM_MEMBER_NAME_TAKEN' && code !== 'TEAM_MEMBER_LIMIT' && code !== 'ACTIVATION_LIMIT_REACHED' && code !== 'TEAM_PROVISIONING_CONFLICT' && code !== 'DUPLICATE_AGENT_NAME') return error;
  if (code === 'TEAM_PROVISIONING_CONFLICT') {
    // 2026-11-07 T9-5 实机（Lead 取证 + 自我修正归因）：官方这条错误的 message
    // （"initial prompt was not durably accepted"）字面意思是「提示词没写进去」，
    // 真实根因几乎总是**思考强度冲突**——显式 reasoning_effort 与宿主步进准备固定的档
    // （agent-default-model 钉的）不同。preflight 放行了这个档（模型确实广告它），
    // 冲突在更下游的 agent/request 步进准备处爆发。这个会话为这条误导性文案浪费过
    // 一整轮排查（被引向 prompt 内容）。code 是稳定判据；message 里的 proposed/fixed
    // 两个值只用来把提示写具体（提取不到就给通用文案，不猜）。
    const conflict = /proposed reasoning effort "([^"]*)" after step preparation fixed "([^"]*)"/.exec(String(error?.message ?? ''));
    const proposed = conflict === null ? undefined : conflict[1];
    const fixed = conflict === null ? undefined : conflict[2];
    return new Error(`spawn_teammate 失败：思考强度冲突——`
      + (proposed !== undefined && fixed !== undefined
        ? `显式 reasoning_effort "${proposed}" 与宿主步进准备固定的档 "${fixed}" 不同（官方拒绝提议档；报错里的 "initial prompt was not durably accepted" 是误导性文案，与提示词内容无关）。`
        : '显式 reasoning_effort 与宿主步进准备固定的档（agent-default-model 钉的）不同。')
      + `修法：把 reasoning_effort 改成${fixed !== undefined ? ` "${fixed}"` : '步进准备固定的那个档'}，或省略该参数让其继承 Lead 当前档。`, { cause: error });
  }
  const attempt = typeof name === 'string' && name !== '' ? name : String(role);
  // rc.3 的判重（插件侧预判查不到「刚建还在跑」的那个队员时就会走到这里）。
  // 措辞与下面 TEAM_MEMBER_NAME_TAKEN 那条**完全一致**：同一个原因不许有两套说法，
  // 模型会把它们当成不同机制（2026-10-05 真机五轮就是这么被绕进去的）。
  if (code === 'DUPLICATE_AGENT_NAME') {
    // 官方刚判 attempt 重复 = attempt 一定被占。把它并进建议计算（2026-11-29 真机 P1：
    // taken 不完整时 suggestion 曾等于刚被拒的名字，报错自相矛盾——"builder 被占用，可用：builder"）。
    const takenWithAttempt = new Set(taken instanceof Set ? taken : []);
    const attemptName2 = typeof name === 'string' && name !== '' ? name : String(role);
    takenWithAttempt.add(attemptName2);
    let suggestion = '';
    try {
      suggestion = nextTeammateName(role, takenWithAttempt);
    } catch {
      suggestion = '';
    }
    const attemptName = typeof name === 'string' && name !== '' ? name : String(role);
    const tail = suggestion === ''
      ? '省略 name 让我自动挑一个。'
      : '现在就能用的名字："' + suggestion + '"，或者省略 name 让我自动挑一个。';
    return new Error('spawn_teammate 失败：name "' + attemptName + '" 已经被另一个你在跑的队员用掉了（或刚用完）'
      + '——队员名在同一团队里**永不复用**。' + tail, { cause: error });
  }
  if (code === 'TEAM_MEMBER_NAME_TAKEN') {
    // 同 DUPLICATE_AGENT_NAME：建议计算前并入 attempt，保证建议永不含刚被拒的名字。
    const takenWithAttempt = new Set(taken instanceof Set ? taken : []);
    takenWithAttempt.add(attempt);
    let suggestion = '';
    try {
      suggestion = nextTeammateName(role, takenWithAttempt);
    } catch {
      suggestion = '';
    }
    return new Error(`spawn_teammate 失败：name "${attempt}" 在本团队的历史记录里已经用过（队员名永不复用）。`
      + (suggestion === '' ? '换一个名字，或省略 name 让我自动挑一个。' : `改成 "${suggestion}"，或省略 name 让我自动挑一个。`), { cause: error });
  }
  if (code === 'TEAM_MEMBER_LIMIT') {
    // ── P2-6（2026-11-15 rc.3）：这条分支在 rc.3 已经**不可能命中** ──────────────
    // rc.2 的 `maxMembers` 是历史累计帽，撞上抛 TEAM_MEMBER_LIMIT；
    // rc.3 把累计帽整个删掉（实测 TEAM_MEMBER_LIMIT / TEAM_MEMBER_NAME_TAKEN 在整个
    // app.asar 里 0 命中），换成 subagent 的**同时在线**帽（下面那条分支）。
    // 保留这条翻译只为了 rc.2 宿主，但**文案必须与现实一致**：不能再叫人去调一个
    // rc.3 会拒绝的配置键（那会让用户去改 cordis.patch.yml 并触发 TEAM_INVALID_CONFIG）。
    const cap = readMaxMembers(agentTeams);
    return new Error(`spawn_teammate 失败：团队的历史成员额度已满（${cap === undefined ? 'maxMembers' : `maxMembers=${cap}`}，**累计**计数、队员名永不复用，与当前有几个队员在跑无关）。`
      + '这枚累计帽只存在于 rc.2 及更早的宿主；rc.3 已移除它（改成 subagent 的同时在线帽 maxActiveSubagents）。'
      + '修法：换一个会话重新组队（新会话 = 新团队 = 新额度）；'
      + '若你在 rc.3 上看到本错误，说明宿主仍在用旧语义，升级 DSH 即可消失。', { cause: error });
  }
  const cap = readMaxActiveSubagents(agentTeams);
  return new Error(`spawn_teammate 失败：同时在线队员额度已满（${cap === undefined ? 'maxActiveSubagents' : `maxActiveSubagents=${cap}`}，**进程级**共享，闲着的队员也照样占一格，满了不排队）。`
    + '修法：先 wait_agent / interrupt_agent 收掉已经完成或不再需要的队员，再派新的；同一台机器上多个会话一起用团队时会互相挤。', { cause: error });
}

/**
 * 读团队**累计**成员帽的有效值（只用于报错文案；读不到就不写数字）。
 * 有效值在服务自己的 config 上（官方 TeamService 构造后 `this.config.maxMembers`，
 * 官方 index.js:1705-1711；`roster.maxMembers` 是同一份值的内部副本，不从这里取）。
 */
function readMaxMembers(agentTeams) {
  const value = agentTeams?.config?.maxMembers;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/**
 * 读**同时在线**帽的有效值。
 *
 * 刻意不给一个写死的默认值：这道帽是 `.volatile()` 的（dsh-subagent/lib/index.js:2823），
 * 用户可以在设置页改，写死 8 或 15 都会在别的机器上变成假事实。读不到就如实不写。
 * @param agentTeams - 官方域服务（可能读不到 subagents 服务）。
 * @returns 有效值，或 undefined。
 */
function readMaxActiveSubagents(agentTeams) {
  const value = agentTeams?.ctx?.get?.('subagents')?.config?.maxActiveSubagents;
  const resolved = typeof value?.get === 'function' ? value.get() : value;
  return typeof resolved === 'number' && Number.isFinite(resolved) ? resolved : undefined;
}

/**
 * 构建九个团队工具（每个 agent 作用域一份新实例；官方 install() 也是每作用域新建）。
 *
 * `spawn_teammate` 的执行顺序（INTERFACES §4）：
 *   1. role 合法；name 若给了必须是 `<角色id>` 或 `<角色id>-N` 且 deriveRole(name) === role；
 *      没给就用 nextTeammateName(role, 现有队员名 + 'lead')。
 *   2. 路由：显式 provider/model/reasoning_effort > 角色配置 > 不覆盖（继承 Lead）；
 *      显式只给一半 → 报错；先 preflightRoute，ok:false → 报错；被丢掉的 effort 进 diagnostics。
 *   3. ctx.agentTeams.spawnTeammate(...)，provider 由 context 决定（fresh→spawn / fork→fork）。
 *   4. 返回 {member, role, route, diagnostics}。
 *
 * 派活提示词的内容 = `teammateBrief(name, role)`（角色使命/纪律/写权限）**拼在** Lead 写的
 * 自包含任务正文之前，成为队员的第一条 user 消息。这是整套设计里唯一承载**角色差异**的地方：
 * 队员卡（TEAMMATE_CARD）与工具目录对所有角色**逐字节相同**，所以它们构成可共用的前缀。
 * 注意别把这句话读成「整份系统提示词逐字相同」—— 每个队员还会按自己的角色配置挂
 * 各不相同的收窄段/遮蔽段/预设重绑/ops 指引（lib/runtime.js 的 installMember），
 * 那些差异落在共享前缀**之后**。纪律见 lib/playbook.js 文件头。
 *
 * @param options - {runtime, agentTeams, agent?, config?, include?}。
 *   runtime 需提供 peekConfig / preflightRoute / pinSpawnRoute（runtime.js 的模块命名空间或 runtimeApi 都满足）。
 *   include 可选：只注册名单内的工具（队员用 MEMBER_TEAM_TOOL_NAMES，Lead 不传 = 全部九个）。
 * @returns ToolDefinition[]（顺序固定，便于缓存前缀稳定）。
 */
export function teamToolDefinitions({ runtime, agentTeams, config, include } = {}) {
  const freshProvider = config?.freshProvider ?? 'spawn';
  const forkProvider = config?.forkProvider ?? 'fork';
  /** 名字过滤器：不传 = 九个全给；传了 = 只给名单里的（名单外的工具连 schema 都不注册）。 */
  const allowed = include === void 0 ? undefined : new Set(include);
  /**
   * 催办冷却账本（T10 ③）：target → { at, count }，count = 本窗口内真投出去的条数。
   * **必须挂在本次 teamToolDefinitions 闭包里**（= 每个 Lead 会话的工具面一份）：
   * 挂模块级会在同一进程里的测试替身/多会话之间互相污染；挂这里冷却随工具面实例走，
   * 会话结束实例被回收，账本自然清零。
   */
  const wakeCooldowns = new Map();
  /**
   * 上一次推给模型的「任务板未闭环」原文（去重账本）。
   *
   * 为什么需要（2026-11-10 session-00933fdf 取证）：wait_agent 一场会话被调 41 次，
   * 每次都在 diagnostics 里塞一遍未闭环清单，共 51 条、23 种不同清单 —— 全进了上下文。
   * 收尾提醒应当**状态变化时才算新信息**，否则只是把同一句话重复念给模型。
   * undefined 初值 = 还没推过，第一次一定推。
   */
  let lastBoardNote;

  /**
   * 解析本次 spawn 的最终路由 + 队员名（异步：preflightRoute 要问 ctx.llm）。
   *
   * 返回值里的 `route` 是**本次 spawn 生效的路由**（用于回执与预检）；
   * `explicit` 只含**工具调用参数显式写的东西**（provider/model/reasoning_effort），
   * 它是唯一允许被钉住（`pinSpawnRoute`）的部分 —— 角色配置必须留给运行期实时读，
   * 否则用户在面板上改回「跟随 Lead」对已存在的队员永远不生效（2026-10-01 修）。
   *
   * @returns Promise<{name, route, explicit, diagnostics}>
   */
  async function resolveSpawn(args, caller, hostCtx) {
    const diagnostics = [];
    // spawn 前对一次磁盘指纹（2026-11-07 T9-3 实机根因）：角色配置走 peekConfig() 快照，
    // 谁绕过配置页直接改盘（队员用文件工具改/脚本改）时，不刷新就会整份按旧配置 spawn。
    // 指纹没变=零成本短路；刷新失败不阻断 spawn（保留旧快照，watcher 仍会异步补刷）。
    if (typeof runtime?.loadConfig === 'function') {
      try {
        await runtime.loadConfig(hostCtx);
      } catch {
        /* loadConfig 只在路径定位失败时 reject；spawn 不因刷新失败而中断 */
      }
    }
    const role = args.role;
    if (typeof role !== 'string' || !ROLE_IDS.includes(role)) {
      throw new Error(`spawn_teammate 失败：role "${describeValue(role, ERROR_ECHO_LIMIT)}" 不是合法角色（可选：${ROLE_IDS.join(', ')}）`);
    }
    // 名单只查一次，两条路径共用：自动命名要它去重，显式命名要它提前发现重名（见下）。
    // 域服务不可用/查询失败时它退化成只有 'lead'，此时不阻断创建（官方自己会再判一次）。
    // ⚠️ 判重必须用**历史累计**，不能只用活体名单（2026-11-10 真机 seq=102）。
    // 官方的队员名永不复用（roster 历史累计，phase 只转 active/failed、从不移除），
    // 而 listMembers 只返回当前在册的行 —— 两套口径不一致时，插件给出的"改成 X"
    // 会被官方以「历史记录里已经用过」再次拒掉，方向就有害了。
    // runtime 提供历史名（投影缓存/日志）；拿不到就退化成活体名单，不阻断创建。
    const taken = await takenNames(agentTeams, caller);
    // 第三来源（2026-11-29 真机 session-e1988689 的 P1）：本进程 installed 账本。
    // listMembers（roster 行）与 historicalMemberNames（投影/日志）在"刚 spawn 还在
    // provisioning"的窗口期都查不到那个队员，nextTeammateName 会把刚占用的名字当空闲，
    // 撞官方 DUPLICATE_AGENT_NAME 且报错建议自相矛盾。installed 是同步写入的，恰好补窗口。
    if (typeof runtime?.installedMemberNames === 'function') {
      try {
        for (const liveName of runtime.installedMemberNames()) taken.add(liveName);
      } catch {
        /* 账本读不到就退化成前两源：官方自己会再判一次 */
      }
    }
    // 第四来源（2026-11-29 第五轮真机，dispose 后瞬时撞名 9/9）：官方 spawnTeammate 拒绝过的
    // 名字。dispose 后 catalog 异步落盘未完成时三源都缺刚 dispose 的名字，而官方 reserveName
    // 用内存态目录判得准——官方的拒绝就是最权威的占用事实，记住它，自动命名不再反复撞墙。
    if (typeof runtime?.rejectedSpawnNames === 'function') {
      try {
        for (const rejectedName of runtime.rejectedSpawnNames()) taken.add(rejectedName);
      } catch {
        /* 账本读不到就退化成前三源：官方自己会再判一次 */
      }
    }
    if (typeof runtime?.historicalMemberNames === 'function') {
      try {
        // ⚠️ 这里在 resolveSpawn 内部：宿主 ctx 的形参叫 **hostCtx**，不是 exec。
        // 第一版我照抄了别处的 resolveHostContext(exec)，而本函数里根本没有 exec ——
        // 整段被 try/catch 静默吞掉（ReferenceError），于是历史判重从未生效，
        // 候选名照旧撞上只在历史里存在的名字。selftest 的"注入历史名"用例抓到了这一点。
        const history = await runtime.historicalMemberNames(hostCtx, caller?.session?.id ?? '');
        if (Array.isArray(history)) for (const historicalName of history) if (typeof historicalName === 'string' && historicalName !== '') taken.add(historicalName);
      } catch {
        /* 历史名拿不到就不加：退化成活体名单，官方自己会再判一次 */
      }
    }
    let name = args.name;
    if (name === undefined) {
      name = nextTeammateName(role, taken);
    } else {
      // 不用 String(name)：Object.create(null) 会在隐式转换里抛 TypeError，
      // 那会让「报错」本身再抛一次（2026-10-05 审查 §1-⑦）。
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!isValidTeammateName(trimmed)) {
        throw new Error(spawnNameError(trimmed, role, taken));
      }
      if (deriveRole(trimmed) !== role) {
        throw new Error(`spawn_teammate 失败：name "${trimmed}" 推导出的角色是 "${String(deriveRole(trimmed))}"，与 role "${role}" 不一致`);
      }
      // 队名永不复用：官方的 roster 是**历史累计**记录（phase 只转 failed/active，不移除），
      // 撞上时官方抛 `teammate name "X" was already used in this Team`（TEAM_MEMBER_NAME_TAKEN）
      // ——一句英文、没有任何可执行的下一步。这里用**同一份 listMembers 数据**提前判一次，
      // 把「换个名字」写进报错（2026-10-05 用户实测截图：`name "scout"` 已被用过）。
      // 官方判定仍是最终裁决（下面 spawnTeammate 的 catch 会把它翻译成人话），
      // 因为这是 check-then-use，不是原子操作。
      if (taken.has(trimmed)) {
        // 给出**一个**真空闲的建议（nextTeammateName 已经只在 taken 之外挑，
        // 而 taken 现在并入了历史累计名单，所以它与 spawnNameError 的候选口径一致）。
        // 措辞与 spawnNameError 统一成「现在就能用的名字」，让两处报错看起来是同一套规则
        // （真机五轮里出现过两套措辞并存，模型会把它们当成不同机制）。
        const suggestion = nextTeammateName(role, taken);
        throw new Error(`spawn_teammate 失败：name "${trimmed}" 在本团队的**历史记录**里已经用过（队员名永不复用，即使那个队员已经结束）。现在就能用的名字："${suggestion}"，或者省略 name 让我自动挑一个。`);
      }
      name = trimmed;
    }

    const hasProvider = typeof args.provider === 'string' && args.provider.trim() !== '';
    const hasModel = typeof args.model === 'string' && args.model.trim() !== '';
    if (hasProvider !== hasModel) {
      throw new Error('spawn_teammate 失败：provider 与 model 必须成对给出（只给一半会猜错路由，所以直接拒绝）');
    }
    const effort = typeof args.reasoning_effort === 'string' && args.reasoning_effort.trim() !== '' ? args.reasoning_effort.trim() : undefined;
    /** 只有工具调用显式给出的部分会被钉住；角色配置留给运行期实时解析。 */
    const explicit = {
      ...(hasProvider && hasModel ? { provider: args.provider.trim(), model: args.model.trim() } : {}),
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    };

    let route;
    /** 终审 #1 修正：effort 是否来自「继承 Lead」——fork 警告要排除这一来源（不算换路由）。 */
    let inheritedEffort = false;
    if (hasProvider && hasModel) {
      route = { provider: args.provider.trim(), model: args.model.trim(), ...(effort === undefined ? {} : { reasoningEffort: effort }) };
      diagnostics.push(`本次 spawn 使用显式路由 ${route.provider}/${route.model}${effort === undefined ? '' : ` (${effort})`}`);
    } else {
      route = resolveRoleRoute(typeof runtime?.peekConfig === 'function' ? runtime.peekConfig() : undefined, role);
      if (route === undefined) {
        if (effort !== undefined) {
          diagnostics.push(`未给 provider/model 且角色 "${role}" 没有配置：本次 spawn 只把思考强度钉为 "${effort}"，模型仍跟随 Lead（能生效才会写进请求，模型不支持时自动忽略）`);
        }
      } else if (effort !== undefined) {
        route = { ...route, reasoningEffort: effort };
        diagnostics.push(`本次 spawn 在角色配置之上覆盖思考强度为 "${effort}"`);
      } else {
        diagnostics.push(`本次 spawn 使用角色 "${role}" 的配置路由 ${route.provider}/${route.model}${route.reasoningEffort === undefined ? '' : ` (${route.reasoningEffort})`}（角色配置是实时的：面板上改了，这个队员下一次请求就跟着变）`);
      }
    }
    // 思考强度显式继承 Lead（2026-11-07 冒烟 session-7d556240 实机定位的 P0）：
    // cordis.patch.yml 的 agent-default-model 给默认路由钉了 reasoningEffort（随宿主配置走，
    // 不是常量 —— Lead 会话当前生效档由下面 requestHeader 实时读），而 spawn 不带
    // reasoning_effort 时，队员的请求会提议 "adapter default"，与步前准备固定的档位冲突
    // → turn/end 直接 error（官方报 "initial prompt was not durably accepted"，是下游症状）。
    // 修法 = 把「强度跟随 Lead」这条既有语义从隐式改成**显式**：
    // 读 Lead 当前生效档（session.requestHeader().config，attachKeepalive 同款官方口），
    // 钉进本次 spawn 的 per-request 账本。读不到（Lead 还没发过请求）就维持旧行为如实不变。
    if (effort === undefined && (route === undefined || route.reasoningEffort === undefined)) {
      const leadConfig = caller?.session?.requestHeader?.()?.config;
      const leadEffort = typeof leadConfig?.reasoningEffort === 'string' && leadConfig.reasoningEffort !== ''
        ? leadConfig.reasoningEffort
        : undefined;
      if (leadEffort !== undefined) {
        explicit.reasoningEffort = leadEffort;
        inheritedEffort = true;
        if (route !== undefined) route = { ...route, reasoningEffort: leadEffort };
        diagnostics.push(`思考强度未显式指定：已继承 Lead 当前生效档 "${leadEffort}" 并显式钉住（规避官方 agent-default-model 步前固定与 adapter default 的强度冲突）。`);
      }
    }

    if (route !== undefined) {
      if (typeof runtime?.preflightRoute !== 'function') {
        throw new Error('spawn_teammate 失败：runtime.preflightRoute 不可用，无法预检路由（不预检就可能派出一个请求必失败的队员）');
      }
      const checked = await runtime.preflightRoute(hostCtx, route);
      if (checked?.ok !== true) {
        // diagnostics 是 runtime 自己产出的文案（有界），但仍然封顶：这条路径同样是
        // 「失败把成功攒下的预算吃光」的高危入口之一。
        throw new Error(`spawn_teammate 失败：路由不可用 —— ${clipText((checked?.diagnostics ?? []).join('；'), ERROR_ECHO_LIMIT)}`);
      }
      for (const note of checked.diagnostics ?? []) diagnostics.push(note);
      route = checked.route;
    }
    // fork × 换路由：**不拒绝，但必须让 Lead 知道代价**（2026-10-05 审查 §1-④）。
    // 事实基础（对着装机 0.2.0-rc.2 核过）：fork 提供方的能力声明里
    // `inheritsParentContext: true`、`agentOptions: true`（dsh-subagent-fork-in-process/lib/index.js:37-44），
    // 也就是说宿主**不会**替你挡这个组合 —— start 会成功，损失静默地落在成本上：
    // fork 的全部价值是子代理复用父会话的 KV cache 前缀，换一条线路会让继承来的历史
    // 在新模型上整段重算。参照项目为此立了一条硬拒的错误码（FORK_MODEL_CONFLICT）。
    //
    // 为什么这里选择「提示」而不是「拒绝」（Lead 的独立判断，与参照不同）：
    //   本地团队形态下 fork 是低频路径，且**换模型是用户可能的真实需求**
    //   （用便宜线路跑一个继承上下文的小任务）。默认拒绝会把一个合法意图变成一次失败调用，
    //   代价可能高于它防住的成本。所以走 diagnostics：模型看得到代价，仍可自行决定。
    // 2026-11-07 终审修正：effort 的「继承钉住」不算换路由——fork 本就继承 Lead 的模型，
    // 继承 Lead 的 effort 也不改变 KV 前缀（effort 不影响前缀复用），误报成本警告。
    // 只有**显式**给的 provider/model/effort 才触发本提示。
    if (args.context === 'fork' && !inheritedEffort && (explicit.provider !== undefined || explicit.reasoningEffort !== undefined)) {
      const parts = [];
      if (explicit.provider !== undefined) parts.push(`模型 ${explicit.provider}/${explicit.model}`);
      if (explicit.reasoningEffort !== undefined) parts.push(`思考强度 ${explicit.reasoningEffort}`);
      diagnostics.push(`注意：context=fork 同时换了路由（${parts.join('、')}）。fork 的价值是子代理复用你已完成轮次的 KV cache 前缀，换路由会让继承来的历史在新模型上整段重算——这次 spawn 因此更贵。若不需要继承你的上下文，用 context=fresh 更划算。`);
    }
    // taken 一并返回：spawn 失败时的重名翻译要用它给出「下一个可用名」。
    return { name, route, explicit, diagnostics, taken };
  }

  const definitions = [
    defineTool({
      name: 'spawn_teammate',
      description: 'Create one named, durable teammate with a role. Only the Team Lead may call this tool. The role decides the teammate\'s duties, write scope, and default model/effort; the role brief is prepended to the prompt you pass, so do not restate duties — write the task itself.',
      parameters: {
        role: {
          type: 'string',
          required: true,
          enum: [...ROLE_IDS],
          description: 'Teammate role id; the teammate name is derived from it.',
        },
        name: {
          type: 'string',
          description: 'Optional; must start with the role id (<role-id> or <role-id>-<suffix>, e.g. scout-verify). Omit to auto-pick an unused name. Names are never reused inside one Team, including names of members that already finished.',
        },
        description: { type: 'string', required: true, description: 'Short description of the delegated responsibility.' },
        prompt: {
          type: 'string',
          required: true,
          description: 'Self-contained initial task: goal / known facts with file:line / what to do / boundaries and write scope / acceptance criteria / reply format / how to report back.',
        },
        context: {
          type: 'string',
          enum: ['fresh', 'fork'],
          description: 'fresh starts without Lead history; fork inherits completed Lead turns and reuses their KV cache prefix, so it is the expensive option and should keep the same route. Defaults to fresh.',
        },
        model: { type: 'string', description: 'Optional override of that role\'s model; must be paired with provider.' },
        provider: { type: 'string', description: 'Optional override of that role\'s provider; must be paired with model.' },
        reasoning_effort: { type: 'string', description: 'Optional override of that role\'s reasoning effort; must be one the model advertises.' },
        task_id: { type: 'string', description: 'Optional shared task id this teammate owns. Once the member is created the plugin binds it with team_task_update action=reassign (pending -> in_progress, owner = this teammate), so the task board and the actual assignment cannot drift apart. A binding failure never cancels the spawn - it is reported in diagnostics.' },
      },
      output: jsonOutput(SPAWN_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, 'spawn_teammate');
        const context = args.context ?? 'fresh';
        const { name, route, explicit, diagnostics, taken } = await resolveSpawn(args, caller, resolveHostContext(exec));
        // ── 组合与路由在**创建时**就交给官方（2026-11-17 真机 session-f0ff263b 的 P0）──
        // 队里配置了角色预设/角色模型时，这两项原来要等 installMember 才生效，而 installMember
        // 只能在这名队员**已经存在**之后跑（agent/created 在 rc.3 上赶不及）——
        // 于是第一步永远是「继承来的组合 + 继承来的路由」，用户配的角色模型会被官方
        // agent/request 校验直接打死。见 lib/team-api.js 里 spawnTeammate 的长注释。
        // ⚠️ 组合不能照抄角色配置里的 preset —— 必须先看它会不会**反向**改变呈现档。
        // 事实（asar 实读 0.2.2-rc.3）：
        //   * 三个白名单预设里**只有 ptc 挂 executor**（dsh-web-app/presets/ptc.patch.yml:127-128
        //     的 tool-executor-ptc 行）；standard 一行都没有，本机的 minimal-grayscale 也没有。
        //   * executor 决定呈现档：挂了 ptc → 只有 run_code；没挂 → 沿用最近的一层（root 兜底 native）。
        // 于是「照抄预设」会在两个方向上都制造翻转：
        //   ① 角色预设是 ptc、但 batch 关（要原生）→ 照抄 ptc 会把第一步变成 run_code，
        //      然后 installMember 挂 native 再翻回原生；
        //   ② 角色预设是 standard / minimal-grayscale、但 batch 开（要 run_code）→
        //      **这两个预设根本没有 executor 行**（实读 dsh-web-app/presets/standard.patch.yml
        //      与本机 minimal-grayscale：/tool-executor/ 零命中），于是第一步继承 root 的 native，
        //      之后 installMember 挂 ptc 再翻成 run_code。
        // 判据必须是「**要什么档**」，而不是「配置里写的预设叫什么」：
        //   * 要 run_code（batch 开）→ 创建时必须挂上 ptc（它就是唯一带 executor 的那份）；
        //   * 要原生（batch 关）→ 创建时**不传**预设（不带 executor 的预设不会改变档；
        //     而 ptc 会强制 run_code，所以要剔除）。
        // ⚠️ 能不能把预设「换成 ptc」取决于**那份预设的目录差多少**，这个必须实读，不能想当然：
        //   * ptc              （30 行）：带 executor → 换成它 = 只加 executor，安全；
        //   * standard         （29 行）：**与 ptc 的目录差只有 'tool-executor-ptc' 那一行**
        //                                （实读两文件的 name: 集合逐项比对）→ 换成 ptc 安全；
        //   * minimal-grayscale（17 行）：目录与 persona 都**完全另一套**
        //                                （persona 是 'You are a helpful software engineer assistant.'，
        //                                另有 persistent-shell 一族，且多数 ptc 行都没有）
        //                                → **绝不能**换成 ptc：那会把用户特意选的极简组合整个换掉。
        // 所以「要 run_code 就传 ptc」只对 ptc / standard 成立；极简灰度与「跟随 Lead」
        // 只能不传，让第一步沿用继承档（那一档残留一次翻转 —— 如实记进诊断，不假装没有）。
        const roleConfig = typeof runtime?.peekConfig === 'function' ? runtime.peekConfig() : undefined;
        const rolePreset = context === 'fork' ? undefined : resolveRolePreset(roleConfig, args.role);
        const wantRunCode = roleBatchOn(roleConfig, args.role) !== false;
        let spawnPreset;
        if (context === 'fork') spawnPreset = undefined;
        else if (wantRunCode === false) {
          // 要原生：ptc 会强制 run_code，必须剔除；其余预设没有 executor，照传即可。
          spawnPreset = rolePreset === 'ptc' ? undefined : rolePreset;
        } else if (rolePreset === undefined || rolePreset === 'minimal-grayscale') {
          // 没有可换的等价组合（见上），只能沿用继承档。
          spawnPreset = undefined;
          diagnostics.push(
            '这次不替这名队员指定预设：角色' + (rolePreset === undefined ? '没配预设（跟随 Lead）' : '配的是 minimal-grayscale，')
            + '而「批量调用」开着（要 run_code）。它的**第一步**会先沿用继承来的呈现档，'
            + '装上团队工具后才切成 run_code。要第一步就是 run_code，把这个角色的预设设成 PTC 或标准模式。',
          );
        } else {
          // ptc 或 standard：两者目录只差 executor 那一行，换成 ptc 安全且必要。
          spawnPreset = 'ptc';
        }
        // agentOptions 只需要 provider/model（其余从 Lead 继承）；reasoningEffort 也带上，
        // 但**只在模型真的广告那个档位时**才写 —— 否则官方 resolveChildAgentOptions
        // 会把不支持的强度原样交给请求，模型直接抛 UNSUPPORTED_REASONING_EFFORT。
        const spawnRoute = route === undefined
          ? undefined
          : {
            ...(route.provider === undefined ? {} : { provider: route.provider }),
            ...(route.model === undefined ? {} : { model: route.model }),
            ...(route.reasoningEffort === undefined || route.reasoningEffort === '' ? {} : { reasoningEffort: route.reasoningEffort }),
          };
        // 只钉**工具调用显式给出的**那份（`explicit`）：角色配置必须留给运行期每次请求实时读，
        // 否则面板上把角色改回「跟随 Lead」对已经在跑的队员永远不生效（用户 2026-10-01 报的 bug）。
        if (typeof runtime?.pinSpawnRoute === 'function') {
          runtime.pinSpawnRoute(name, Object.keys(explicit).length === 0 ? undefined : explicit);
        }
        let member;
        // ⚠️ 这两个必须声明在**最外层**（与 member 同级，2026-11-28 真机验收 session-70779bb1）：
        // 第一版我把它们写在「立刻装工具面」那个 try 里面，而 reassign 在 **catch 之后** 才用到 child ——
        // 那里已经出了 try 的作用域，于是每次带 task_id 的 spawn 都报 `child is not defined`，
        // 冻结守卫的重装静默失败（诊断里只有一行「重装冻结守卫失败」）。
        // 真机证据：session-70779bb1 seq=50 的 spawn 返回 diagnostics 第三项就是它。
        let hostCtx;
        let child;
        try {
          requireTeam(agentTeams, 'spawn_teammate');
          // rc.2 走 agentTeams.spawnTeammate、rc.3 走 subagents.startActivation(delivery:'parent')，
          // 两者由 lib/team-api.js 收敛成同一套入参/返回（都回 { member }）。
          member = (await teamApi.spawnTeammate({
            agentTeams,
            subagents: subagentsOf(agentTeams),
            caller,
            name,
            description: args.description,
            prompt: [
              { type: 'text', text: teammateBrief(args.role, name) },
              { type: 'text', text: args.prompt },
            ],
            context,
            provider: context === 'fork' ? forkProvider : freshProvider,
            signal: exec.signal,
            // ── 创建时就定下「组合」与「路由」（2026-11-17 真机 session-f0ff263b）──
            // 不给的话，这两项要等 installMember 装上去才生效，而 installMember 只能在队员
            // **已存在**之后跑 → 第一步用继承的组合与路由。
            // fork 不传 agentPreset：官方 fork 提供方声明 agentPreset:false
            // （dsh-subagent-fork-in-process/src/index.ts:63）且 inheritsParentContext:true，
            // 传了会被 assertCapabilities 直接拒（types 原文：「requires a provider with
            // capabilities.agentPreset that does not inherit parent context」）。
            ...(context === 'fork' ? {} : { agentPreset: spawnPreset }),
            ...(spawnRoute === undefined ? {} : { agentOptions: spawnRoute }),
          })).member;
          // ── 立刻给新队员装工具面（2026-11-15 真机 session-987dedcf 第四轮根因）──
          // 不能等 agent/created：rc.3 的 rootOf(child) 在那时还查不到 activation，
          // 会抛 UNAUTHORIZED，于是 syncAgent 判「不是队员」，队员永远拿不到
          // team_task_* / report_result，用的是官方那套通用工具面。
          // 这里派完立刻用 childId 取回活体 agent 并显式安装。
          try {
            hostCtx = resolveHostContext(exec);
            const agents = hostCtx?.get?.('agents');
            const childId = member?.id;
            child = childId !== undefined && typeof agents?.get === 'function'
              ? agents.get(childId)
              : undefined;
            if (typeof runtime?.forceSyncMember === 'function') {
              if (child === undefined) {
                diagnostics.push('队员已创建，但立刻取不到它的活体 agent（agent/created 路径也可能没赶上）——'
                  + '它的团队工具面可能没装上。用 list_agents 看它是否只有官方工具；'
                  + '若确实缺 team_task_* / report_result，请把这些诊断报给维护者。');
              } else {
                const synced = runtime.forceSyncMember(hostCtx, child);
                if (synced?.ok !== true) {
                  diagnostics.push('队员已创建，但立刻安装团队工具面失败：' + String(synced?.reason ?? '未提供原因')
                    + '。它可能只有官方工具面（没有 team_task_* / report_result）。');
                } else {
                  // 把「这一档到底有没有 run_code」写进回执 —— 2026-12-14 第四轮真机的 V1 误判
                  // 就是回执里只写了模型路由、没写档位，验收探针按「preset=ptc 就该有 run_code」
                  // 判了 FAIL。档位由「批量调用」开关决定，是配置结果，不该靠猜。
                  let tier;
                  try { tier = runtime?.status?.(child)?.mode; } catch { tier = undefined; }
                  if (tier === 'native') {
                    diagnostics.push('呈现档 native（这个角色的「批量调用」=关）：这名队员**没有** run_code，'
                      + '全套原生工具直调；这是配置结果，不是故障。要让它拿到 run_code，在配置页把该角色的「批量调用」打开。');
                  } else if (tier === 'ptc') {
                    diagnostics.push('呈现档 ptc（这个角色的「批量调用」=开）：这名队员的工具面只有 run_code，'
                      + '其余工具在程序里用 tools.<名字> 调。');
                  }
                }
              }
            }
          } catch (error) {
            diagnostics.push('给新队员立刻装工具面时抛错（已吞掉，不影响已创建的队员）：' + errorText(error));
          }
        } catch (error) {
          if (typeof runtime?.pinSpawnRoute === 'function') runtime.pinSpawnRoute(name, undefined);
          // role 用 args.role（resolveSpawn 的 role 是它的局部变量，在这里不可见——
          // 这里曾经写成裸 role，于是每次 spawn 失败都变成 ReferenceError，
          // 比原始的英文报错更糟；integration-test 的失败路径用例就是为此加的）。
          // 官方拒绝名入账（2026-11-29 第五轮真机）：dispose 后 catalog 落盘延迟窗口内，
          // 这是唯一能同步补上"此名已占用"事实的机会。只记名字类错误码——其它失败与名字无关。
          const failedCode = typeof error?.code === 'string' ? error.code : '';
          if (failedCode === 'DUPLICATE_AGENT_NAME' || failedCode === 'TEAM_MEMBER_NAME_TAKEN') {
            try { runtime?.noteRejectedSpawnName?.(name); } catch { /* 记账失败不改变报错路径 */ }
          }
          throw translateSpawnFailure(error, name, args.role, taken, agentTeams);
        }
        // 把任务板条目绑到这个队员身上（2026-10-14 现场 session-00001000：Lead 建了 4 条任务、
        // 派了 7 个队员，两边**没有任何一处**互相引用，于是任务板全程 pending）。
        // 用 reassign 而不是 claim：claim 把 owner 钉成**调用者**（task-board.js:117 ownerId = caller.id），
        // 而调用者是 Lead —— 条目会挂在 Lead 名下，队员反而不是 owner，complete 时还要 authorizeOwner 兜一圈。
        // reassign 是 Lead 专属（:158-159），且把 status 直接置为 in_progress + owner = 指名的队员。
        const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
        if (taskId !== '') {
          const team = requireTeam(agentTeams, 'spawn_teammate');
          // ── rc.3：reassign 的 owner 必须是**会话 id**，不是队员名 ──────────────
          // ⚠️ 2026-11-15 真机 P0（session-987dedcf 第二轮 seq 405）：
          //   「队员 researcher-bind2 已创建，但任务板 task-4 没绑上：
          //     agent "researcher-bind2" is not a continuable descendant of this task board's root
          //     （TEAM_MEMBER_NOT_FOUND）」
          // 根因：rc.3 的 resolveAssignee(root, target) 把 target 当 **SessionId** 用
          //   （dsh-agent-team/src/task-board.ts:232-237：
          //    `entry.id === target` 才认，找不到就抛 TEAM_MEMBER_NOT_FOUND），
          // 而 rc.2 的语义是 **owner 名字**（resolveActiveMember 按 name 找）。
          // 也就是说：同一行 `owner: name` 在 rc.2 对、在 rc.3 **必然失败**。
          // 修法：rc.3 用刚创建出来的 member.id（= 子会话 id）；
          //       rc.2 保持传名字（那边要名字）。
          const ownerRef = hasAgentTeamsSpawn(agentTeams)
            ? name
            : (typeof member?.id === 'string' && member.id !== '' ? member.id : name);
          try {
            // 必须先读一次：updateTask 是 CAS，expected_revision 只能来自当前值。
            const current = await team.getTask(caller, TeamTaskId(taskId));
            if (current === undefined || current === null) throw new Error('任务板上没有这条（id 拼错或已被 delete）');
            const bound = await team.updateTask(caller, {
              taskId: TeamTaskId(taskId),
              expectedRevision: current.revision,
              action: 'reassign',
              owner: ownerRef,
            });
            diagnostics.push('任务板 ' + taskId + ' 已绑给 ' + name + '（in_progress，现 revision ' + String(bound?.revision ?? current.revision + 1) + '，owner 见 ownerName）：它交付时自己 complete；你验收不过就 reopen 或 reassign 给别人。');
            // ── P0-A 的时序修复（2026-11-28）─────────────────────────────────────
            // 冻结守卫靠「在办任务的 owner」认领冻结项，而装工具面（forceSyncMember）
            // 发生在**这一步之前**——那会儿任务还没绑给这名队员，冻结集为空、守卫装不上。
            // 所以绑定成功后必须重装一次，否则 P0-A 在真机上等于没做。
            // 只有绑上了任务才重装：没绑就没有冻结集，重装是空操作。
            try {
              if (typeof runtime?.reinstallFrozenGuard === 'function' && child !== undefined && child !== null && hostCtx !== undefined) {
                const guardResult = runtime.reinstallFrozenGuard(hostCtx, child);
                if (guardResult?.installed === true) {
                  diagnostics.push('冻结验收文件守卫已按这条任务重装（' + guardResult.frozen.length + ' 个冻结项会被拒写）。');
                } else {
                  // 装不上也要说清楚为什么 —— 静默不装是最糟的一种（2026-11-28 真机 session-70779bb1：`child is not defined` 把这一整段吞掉了）。
                  diagnostics.push('冻结验收文件守卫**没装上**（冻结文件仍可被改）：' + String(guardResult?.reason ?? '冻结集为空：这条任务没有 acceptance_files，或任务板没把 owner 记成这名队员'));
                }
              }
            } catch (error) {
              diagnostics.push('重装冻结守卫失败（冻结文件仍可被改，只是会进 changed_files）：' + (error instanceof Error ? error.message : String(error)));
            }
          } catch (error) {
            // 队员已经创建出来了，**绝不**因为绑不上任务板就把这次 spawn 报成失败（那会让 Lead 重派一个队员）。
            //
            // 2026-10-29：诊断里必须带上官方**错误码**。官方 TeamError 是 HarnessError 的子类，
            // 它的 code 是稳定、机器可路由的失败类（源码原话 route on this, never by parsing
            // message），而 reassign 只有几种真实结局，每一种的下一步都不同：
            //   TEAM_TASK_INVALID_TRANSITION -> 条目已 completed/deleted，绑不了，换条或重开；
            //   TEAM_TASK_BLOCKED           -> 依赖没满足，先解依赖；
            //   TEAM_TASK_NOT_FOUND         -> id 拼错或已被删；
            //   TEAM_LEAD_REQUIRED          -> 调用者不是 Lead（不该发生，但要能立刻看出来）；
            //   TEAM_INVALID_ARGUMENT       -> owner 名字不被 roster 认（队员没真正在册）。
            // 旧写法只取 error.message，把 code 丢掉，于是诊断只能给一句「可能是…或…」的猜测清单。
            const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : '';
            const hint = TASK_BIND_HINTS[code];
            diagnostics.push('队员 ' + name + ' 已创建，但任务板 ' + taskId + ' 没绑上：' + clipText(errorText(error), ERROR_ECHO_LIMIT)
              + '。' + (hint === undefined
                ? '用 team_task_list 核对条目状态后，再决定要不要 team_task_update（也可能它已自己 claim，那属正常）。'
                : hint));
          }
        }
        // 实际呈现档：从 runtime 的安装账本读（'ptc' | 'native' | undefined）。
        // 读不到就是 unknown → 报 'inherited'，绝不猜。
        let toolSurface;
        try {
          const st = child !== undefined && typeof runtime?.status === 'function' ? runtime.status(child) : undefined;
          if (st !== undefined && st !== null && typeof st.mode === 'string') {
            toolSurface = { tier: st.mode, runCode: st.mode === 'ptc' };
          } else if (st !== undefined && st !== null) {
            toolSurface = { tier: 'inherited', runCode: undefined };
          }
        } catch {
          toolSurface = undefined;
        }
        return {
          member: modelMember(member),
          role: args.role,
          ...(route === undefined ? {} : { route }),
          ...(toolSurface === undefined ? {} : { toolSurface }),
          diagnostics,
        };
      },
    }),
    defineTool({
      name: 'send_message',
      description: 'Send one durable message to another Team member. A running target receives it at the nearest step boundary; an inactive target starts or resumes a turn.',
      parameters: {
        target: { type: 'string', description: 'Member name from list_agents or spawn_teammate, including lead. Give exactly one of target / agent_id.' },
        agent_id: { type: 'string', description: 'Member agent id, accepted as an alias of target (the host lists bare agent ids).' },
        message: { type: 'string', required: true, description: 'Self-contained message for the target.' },
      },
      output: jsonOutput(SEND_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, 'send_message');
        requireTeam(agentTeams, 'send_message');
        // sendReceipt：把官方 {messageId} 收敛成我们声明的形状（见它的注释 ——
        // 直接透传官方回包会让每一次成功投递都被判成 "missing required property"）。
        // rc.3 的 subagents.sendMessage 要的是**会话 id**，名字→id 由 team-api 解析。
        const target = await resolveTarget(args, agentTeams, caller, 'send_message');
        return teamApi.sendMessage({
          agentTeams,
          subagents: subagentsOf(agentTeams),
          caller,
          target,
          content: [{ type: 'text', text: args.message }],
          signal: exec.signal,
        }).then(sendReceipt);
      },
    }),
    defineTool({
      name: HANDOFF_TOOL_NAME,
      description: 'Send a machine-checkable evidence package to ANOTHER teammate (usually the reviewer) — not just prose. '
        + 'Give what you claim you did (claims) and the commands you actually ran with their real output (commands); '
        + 'logs are passed as file paths with a short note, never pasted. The reviewer re-runs your commands and reads your logs, '
        + 'so this is the difference between "it says it tested" and "it can be re-tested". '
        + 'Teammates may message each other directly; use list_agents to get names.',
      parameters: {
        target: { type: 'string', required: true, description: 'Receiving teammate name (or slash path / session id) from list_agents. Use "lead" for the Lead. A misspelled name is rejected with the available names — it is never treated as a session id.' },
        summary: { type: 'string', required: true, description: 'What this handoff is about, one or two sentences. Details belong in claims / commands / logs.' },
        claims: { type: 'array', items: { type: 'string' }, description: 'Each claim is one independently checkable statement of what you did or fixed. The reviewer judges them one by one.' },
        commands: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              command: { type: 'string', required: true, description: 'The command exactly as you ran it (copy the real line, do not paraphrase).' },
              output: { type: 'string', required: true, description: 'The real output: exit codes, counts, the lines that prove it. Not a summary of what you think it printed.' },
              cwd: { type: 'string', description: 'Working directory if it is not the shared one.' },
              ran: { type: 'boolean', description: 'Self-report: true = you really ran this and output is its real echo; false = output is expected/placeholder, not evidence. Set it and the tool stops guessing (heuristics only cover the case where you leave it out).' },
            },
          },
          description: 'Commands you actually ran, with their real output. This is the core of the package: the reviewer re-runs these.',
        },
        logs: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              path: { type: 'string', required: true, description: 'Path to a log or artifact you left on disk (absolute, or relative to the shared cwd).' },
              note: { type: 'string', description: 'One line: what is in there and which part matters.' },
              cwd: { type: 'string', description: 'Base directory for a RELATIVE path. Give it when your cwd is not the shared one — the existence check resolves relative paths against it, and without it a file that does exist can be reported missing.' },
            },
          },
          description: 'Logs/artifacts on disk. Pass paths plus a one-line note — never paste the whole log, the receiver reads it itself.',
        },
        concerns: { type: 'array', items: { type: 'string' }, description: 'Places you yourself are unsure about, that you want the reviewer to attack first. This is what makes the repair instructions precise.' },
      },
      output: jsonOutput(HANDOFF_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, HANDOFF_TOOL_NAME);
        requireTeam(agentTeams, HANDOFF_TOOL_NAME);
        const subagents = subagentsOf(agentTeams);
        // 名字必须是**树内真实成员**（resolveMemberTarget 的注释解释了为什么不直接用官方 resolveName：
        // 它对不含斜杠、查不到的名字会原样当会话 id 返回，把「拼错名字」变成「成员不可用」）。
        const resolved = await teamApi.resolveMemberTarget({
          agentTeams,
          subagents,
          caller,
          target: args?.target,
          toolName: HANDOFF_TOOL_NAME,
        });
        if (resolved.ok !== true) throw new Error(resolved.error);
        const payload = validateHandoff(args);
        const self = safeMembership(agentTeams, caller);
        // 发件人名字走 safeMembership（rc.3 下它已经纠到官方 namesOf().self，不能用裸 id）。
        // 角色 id 由**名字前缀**推（本插件的命名规则：队员名必须以角色 id 开头，见 roster.deriveRole）；
        // 推不出就留空，不编一个角色出来。
        const fromName = typeof self?.name === 'string' && self.name !== '' ? self.name : '';
        const derivedRole = fromName === '' || fromName === 'lead' ? undefined : deriveRole(fromName);
        const text = formatHandoff({
          ...payload,
          fromName: fromName === '' ? '一名队员' : fromName,
          fromRole: typeof derivedRole === 'string' ? derivedRole : '',
        });
        // ── 投递目标按**代别**分别给（这条差点踩坑，记下来）────────────────────────
        // rc.2 的 agentTeams.sendMessage(caller, { target }) 的 target 是**名字**；
        // rc.3 的 subagents.sendMessage(sender, targetId) 的 targetId 是**会话 id**。
        // 两代对同一个字段的期望完全不同 —— 统一传 id 会在 rc.2 上把名字换成 id、投错人。
        // 所以：rc.2 给名字，rc.3 给 id（我们已经用 resolveMemberTarget 核过它真是树内成员，
        // 不该再让官方 resolveName 对「查不到且不含斜杠」的输入静默当成 id —— 见 index.ts:336-342）。
        const isRc2 = typeof agentTeams?.sendMessage === 'function';
        const hasUsableId = typeof resolved.id === 'string' && resolved.id !== '';
        // ── 幂等投递（2026-12-14，Assignment.idempotencyKey）─────────────────────
        // 键 = 发件人 + 收件人 + 正文指纹。同一条消息在**同一进程里**被重发时，
        // 不再真发一次，而是回放上一次的结论（sent 回原 messageId / failed 重抛 /
        // unknown 抛 DELIVERY_UNKNOWN）。这正是「超时后模型立刻重试」那个高频场景。
        // 正文变了就是另一条消息，键自然不同 —— 不会把不同内容误判成重复。
        const deliveryKey = idempotencyKeyOf(fromName, resolved.name, text);
        const receipt = await teamApi.sendMessageOnce({
          agentTeams,
          subagents,
          caller,
          target: isRc2 || !hasUsableId ? resolved.name : resolved.id,
          content: [{ type: 'text', text }],
          signal: exec.signal,
          idempotencyKey: deliveryKey,
        });
        const normalized = sendReceipt(receipt);
        // 占位计数回执（2026-12-04 真机 session-0c11603e）：工具无法验证输出真假，
        // 但发件人自己写了「预期回显」这种自述时，必须当场告诉它这份包只能当清单用。
        // 2026-12-04 第三轮改成「自报优先」：ran 明确的条目按 ran 算，只有没写的才由启发式猜。
        // ── 两个计数必须彻底分开（2026-12-04 真机 session-0c11603e 第五轮）──────────
        // 真机事故：builder-4 的探针包里 3 条显式 ran（2 true / 1 false）+ 1 条不写 ran，
        // 它期望 placeholderCommands=1、guessedCommands=1，实测拿到 2 / 1。
        // 根因是 placeholderCommands 直接数 `ran === false`，把「启发式猜出来的占位」
        // 和「发件人自报没跑」混成一个数 —— 而这是**两种不同的事实**：
        //   ① declaredPlaceholders：发件人自己说没跑（零歧义，他说的算）；
        //   ② guessedPlaceholders：工具按文字猜的（可能错，必须标成猜的）。
        // 合并成一个数会让发件人无法判断「我的包到底有几条是真空的」。
        const verdicts = payload.commands.map((item) => commandRan(item));
        const declaredPlaceholders = verdicts.filter((v) => v.ran === false && v.source === 'declared').length;
        const guessedPlaceholders = verdicts.filter((v) => v.ran === false && v.source === 'heuristic').length;
        const placeholderCommands = declaredPlaceholders + guessedPlaceholders;
        const guessedCommands = verdicts.filter((v) => v.source === 'heuristic').length;
        const handoffDiagnostics = [];
        if (declaredPlaceholders > 0) {
          handoffDiagnostics.push(
            `${declaredPlaceholders}/${payload.commands.length} 条 commands 是**你自己标注没跑**的（ran: false）：`
            + '这份取证包只能当「要跑哪几条」的清单，审查者无法用它复算。'
            + '要让它成为实证，就在本地真跑一次，把真实回显粘进 output（细节可以只摘关键行，全量放 logs）。',
          );
        }
        // 日志路径不存在的条数（真机 builder-5 的判据：返回值里必须有明确提示）。
        const missingLogs = payload.logs.filter((item) => item.exists === 'missing').length;
        const unprobedLogs = payload.logs.filter((item) => item.exists === 'unknown').length;
        if (missingLogs > 0) {
          handoffDiagnostics.push(
            `${missingLogs}/${payload.logs.length} 条 logs 的路径**不存在**：`
            + '审查者按路径去读只会读到空，这几条不算证据。要么把文件真写出来，要么把 note 改成说明它为什么没有。',
          );
        }
        if (unprobedLogs > 0) {
          handoffDiagnostics.push(
            `${unprobedLogs}/${payload.logs.length} 条 logs 的路径**判不了**（基准目录不明）：`
            + '不是不存在，是工具不知道基准目录。给该条加 cwd（必须是**绝对路径**），或直接写绝对路径。',
          );
        }
        if (guessedPlaceholders > 0) {
          handoffDiagnostics.push(
            `另有 ${guessedPlaceholders} 条**没写 ran**，工具按 output 文字猜它们没跑（可能猜错）：`
            + '把 ran: true / false 写上就以你的自报为准，不再猜。',
          );
        }
        // 「我猜了哪几条」必须明说：猜错的代价是真跑过的人被要求重跑一轮（用户裁决的原话），
        // 所以工具既要猜，也要承认自己在猜，并把消除猜测的办法直接给出来。

        return {
          accepted: true,
          target: resolved.name,
          ...(typeof resolved.role === 'string' ? { targetRole: resolved.role } : {}),
          ...(normalized.messageId === undefined ? {} : { messageId: normalized.messageId }),
          commandsSent: payload.commands.length,
          claimsSent: payload.claims.length,
          logsSent: payload.logs.length,
          concernsSent: payload.concerns.length,
          // 占位总数（declared + guessed）；下面两个是它的拆解，语义各自独立。
          ...(placeholderCommands === 0 ? {} : { placeholderCommands }),
          // 发件人自报没跑（ran: false）—— 零歧义，他说的算。
          ...(declaredPlaceholders === 0 ? {} : { declaredPlaceholders }),
          // 工具猜出来的占位（没写 ran，按文字判）—— 可能猜错，已标成猜的。
          ...(guessedPlaceholders === 0 ? {} : { guessedPlaceholders }),
          // 有几条没写 ran、只能按文字猜（含被判真跑的那些）。
          ...(guessedCommands === 0 ? {} : { guessedCommands }),
          // 路径不存在的 logs 条数（判不了的相对路径不计入）。
          ...(missingLogs === 0 ? {} : { missingLogs }),
          ...(unprobedLogs === 0 ? {} : { unprobedLogs }),
          diagnostics: handoffDiagnostics,
        };
      },
    }),
    defineTool({
      name: 'list_agents',
      description: 'List the Lead and every durable teammate with an addressable target and current availability. inactive means no turn is executing, not a task result. provisioning and failed describe member creation.',
      parameters: {},
      output: jsonOutput(MEMBER_LIST_VALUE_SCHEMA),
      async execute(_args, exec) {
        const caller = callingAgent(exec.agent, 'list_agents');
        requireTeam(agentTeams, 'list_agents');
        // 先标注再投影：三条标注都来自插件自己的记账，且只写成员行**已有**的字段
        // （diagnostics / model）—— 不新增字段 = 不动 Lead 的工具目录 = 不动缓存前缀。
        //   截断   → 该 wake_teammate（runtime.truncatedMemberIds）
        //   被重试 → 它最近一次请求被宿主自动退避过（runtime.retriedMemberIds），
        //            这条让「被限流打死」与「干完没交报告」在状态面上能分开
        //   model  → 换成它最近一次请求**真的用上**的模型（runtime.appliedMemberRoutes）
        // rc.3：listMembers 已删，改由 ctx.subagents.listDescendants 枚举（team-api 统一）。
        const members = await teamApi.listMembers({
          agentTeams,
          subagents: subagentsOf(agentTeams),
          lead: caller,
        });
        const withTruncation = annotateTruncatedMembers(members, runtime?.truncatedMemberIds?.() ?? []);
        const withRetries = annotateRetriedMembers(withTruncation, runtime?.retriedMemberIds?.() ?? new Map());
        // 失败标注（2026-11-15 第六轮）：必须在 model 校正**之前**，且与上面两条同法只写
        // diagnostics。它回答的是「这条 inactive 是干完了，还是已经死了」—— 第六轮里
        // Lead 分不出这两者，只能人肉猜，而真相一直躺在队员的 turn/end 事件里。
        const withFailures = annotateFailedMembers(withRetries, runtime?.failedMemberIds?.() ?? new Map());
        // model 校正放在标注链**最后**：官方那一份是继承来的（= Lead 的模型），本包的路由覆盖
        // 在 agent/request 拦截器里发生、不回写 options.model，所以只有 runtime 知道它真正用了什么。
        const rows = annotateMemberModels(withFailures, runtime?.appliedMemberRoutes?.() ?? new Map());
        // 收尾闸门（2026-10-14 现场 session-00001000）：Lead 每次 list_agents 都会看到未闭环条数。
        // 只标 Lead 那一行，且只在调用者是 Lead 时标 —— 收尾是它的责任，不该灌进队员的上下文。
        const leadRows = callerIsLead(agentTeams, caller) ? safeTasks(agentTeams, caller) : [];
        const note = callerIsLead(agentTeams, caller) ? boardClosureNote(leadRows) : undefined;
        // P0-1（2026-11-15）：任务板**读失败**时必须说出来。
        // rc.3 的 state() 会抛 TEAM_DISABLED，而这个读取点是「永不抛错」的，
        // 不说的话「开关没开」与「真的没有任务」在界面上完全一样（都是空）。
        const boardError = callerIsLead(agentTeams, caller) ? lastBoardError() : undefined;
        // ── 僵尸任务（2026-11-15 第七轮）：owner 已经死了，任务还挂在 in_progress ──────
        // failedMemberIds() 的键是 **agent id**，而任务视图的 ownerName 是**队员名**，
        // 所以必须先用成员行把 id 翻成名字，否则两边永远对不上（这也是这条提示
        // 之前一直没做出来的原因之一：中间差一层映射）。
        // 只在丢失既是 Lead 又有失败账时才加到 Lead 行 —— 与 boardClosureNote 同一条纪律。
        const failedById = runtime?.failedMemberIds?.() ?? new Map();
        const failedNames = new Set();
        for (const row of Array.isArray(members) ? members : []) {
          const id = row !== null && typeof row === 'object' ? row.id : undefined;
          const nm = row !== null && typeof row === 'object' ? row.name : undefined;
          if (typeof id === 'string' && typeof nm === 'string' && nm !== '' && failedById.has(id)) failedNames.add(nm);
        }
        const orphanNote = callerIsLead(agentTeams, caller)
          ? orphanOwnerNote(leadRows, failedNames)
          : undefined;
        // 「为什么有的队员没有 model」（第七轮）：model 记账是内存账本，重启即空，
        // 于是字段存在性随「本进程内发没发过请求」变化。这里把原因说清楚，
        // 免得 Lead 像验收方那样把它归因成「数据迁移遗留」。
        // ⚠️ 第十一轮改：**「全员都没有」也要说**（原来这条注释写着「全都一样时没有信息量」，
        // 那是错的）。宿主刚重启就是这个形状，而页面上「N 个队员一个 model 都没有」
        // 看起来像插件坏了 / 数据丢了 —— 越需要解释的一档越不能沉默。
        // 只有「全员都有」才返回 undefined。
        const modelNote = callerIsLead(agentTeams, caller) ? modelCoverageNote(rows) : undefined;
        const rows2 = annotateBoardClosure(rows, note).map(modelMember);
        // 两条「解释性」诊断都只挂 Lead 行（与 boardClosureNote 同一条纪律：
        // 收尾是 Lead 的责任，不该灌进队员的上下文）。
        const attachToLead = (text, prefix) => {
          if (typeof text !== 'string' || text === '') return;
          const leadRow = rows2.find((row) => row.role === 'lead');
          if (leadRow === undefined) return;
          const current = Array.isArray(leadRow.diagnostics) ? leadRow.diagnostics : [];
          if (current.some((item) => typeof item === 'string' && item.startsWith(prefix))) return;
          leadRow.diagnostics = [...current, text];
        };
        attachToLead(orphanNote, ORPHAN_OWNER_PREFIX);
        attachToLead(modelNote, MODEL_UNOBSERVED_PREFIX);
        // ── 可重试失败（2026-12-07 第八轮，用户投诉）：与僵尸提示并列，但动作相反 ──────
        // 僵尸提示说「别再等，reassign / release」；这一条说「先别放弃，wake_teammate 叫它重试」。
        // 两者同时命中就都给出 —— 由 Lead 看到差别后自己决定（不代决策）。
        // 只挂 Lead 行（同一条纪律：别的队员看到谁死了没有任何用处）。
        attachToLead(
          callerIsLead(agentTeams, caller) ? retriableStallNote(rows, failedById, leadRows) : undefined,
          RETRIABLE_STALL_PREFIX,
        );
        // ── 「仍在活动」（2026-11-19 session-9677126a）──────────────────────────
        // wait_agent 超时时会给（那条最该给），但 Lead 在**决定中断之前**往往先 list_agents；
        // 名单上只有 status:"running" 时，「它跑了很久」是唯一可见的信号 —— 真机就是这么
        // 把在干活的队员读成卡住并 interrupt 的。所以两个观察点都要给，口径同一份账本。
        // 与 orphanNote 一样只挂 Lead 行（队员看别人跑多久没有用处，纯粹污染它的上下文）。
        if (callerIsLead(agentTeams, caller) && typeof runtime?.memberIdleMs === 'function') {
          const idleById = new Map();
          // ⚠️ 必须用 **rows**（投影前）而不是 rows2：modelMember() 的投影**不保留 id**
          // （它只留 target/role/status/diagnostics + 几个可选字段，见同文件 modelMember），
          // 用 rows2 取 id 会永远拿到 undefined → 全部落进「还没有活动记录」那一支。
          // 第一次就是这么写错的，集成测试直接抓到（提示里写着「1 名队员在跑（还没有活动记录）」）。
          for (const row of Array.isArray(rows) ? rows : []) {
            const id = row !== null && typeof row === 'object' ? row.id : undefined;
            if (typeof id !== 'string' || id === '') continue;
            const idle = runtime.memberIdleMs(id);
            if (Number.isFinite(idle)) idleById.set(id, idle);
          }
          // stillWorkingNote 只按 role/status 筛（rows2 有），idle 表按 id 查（rows 有）—— 两张表各取所需。
          // 传 **rows**（投影前）而不是 rows2：stillWorkingNote 既要按 role/status 筛，
          // 又要用 id 去 idle 表里查 —— 只有投影前的行同时有这两样
          //（modelMember 会丢掉 id，只留 target）。
          attachToLead(stillWorkingNote(rows, idleById), STILL_WORKING_PREFIX);
        }
        if (boardError === undefined) return Promise.resolve(rows2);
        const hint = /TEAM_DISABLED|enable Agent Teams/i.test(boardError)
          ? '官方团队开关没开。用 /team 开团时会自动同步打开它；若你是手动关掉的，请在输入框菜单里重新打开「启用智能体团队协作」。'
          : '任务板读取失败（原因见下），相关工具会缺任务数据。';
        // 只挂到 Lead 那一行，不灌进队员上下文（与 boardClosureNote 同一条纪律）。
        const leadRow = rows2.find((row) => row.role === 'lead');
        if (leadRow !== undefined) {
          const current = Array.isArray(leadRow.diagnostics) ? leadRow.diagnostics : [];
          leadRow.diagnostics = [...current, `任务板不可用：${boardError}。${hint}`];
        }
        return Promise.resolve(rows2);
      },
    }),
    defineTool({
      name: 'wait_agent',
      description: 'Wait for the next teammate status, mailbox, or shared-task change after this call starts. This never wakes inactive members and returns noProgress immediately when no other member is running or provisioning. Re-list after wakeup or timeout instead of polling.',
      parameters: {
        timeout_ms: { type: 'integer', description: 'Wait duration in milliseconds, from 10000 through 3600000. Defaults to 30000.' },
      },
      output: jsonOutput(WAIT_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, 'wait_agent');
        const team = requireTeam(agentTeams, 'wait_agent');
        // 收尾闸门（与 list_agents 同一句提示）：Lead 在「等队员」这个动作上停留最久，
        // 也最容易在等到之后直接写最终答复。只给 Lead。
        //
        // ⚠️ 但**不能每次都推一遍**（2026-11-10 真机 session-00933fdf 取证）：那次会话
        // wait_agent 被调 41 次，这条诊断因此**重复推送 51 次**，而其中 23 句是不同的
        // 任务 id 清单 —— 每一句都进上下文，等于把同一份账反复念给模型听，纯 token 浪费，
        // 还把真正有用的「timedOut / noProgress」挤到后面。
        // 现在按内容去重：**同一句只发一次**，清单变了（有任务收尾 / 新任务上板）才再发。
        // 用闭包心跳而不是全局 Map：账本跟这份工具面实例走，会话结束自然清空
        // （与 wakeCooldowns 同一套理由，见上面那段）。
        const note = callerIsLead(agentTeams, caller) ? boardClosureNote(safeTasks(agentTeams, caller)) : undefined;
        const noteChanged = note !== undefined && note !== lastBoardNote;
        lastBoardNote = note;
        // 成员行在下面「有没有别的队员在跑」那一步才读。这里先取一次，
        // 因为僵尸任务提示要把 failedMemberIds 的 **agent id** 翻成任务视图认的 **ownerName**
        // （与 list_agents 同一套映射；少这一步两边永远对不上）。
        const rosterRows = await teamApi.listMembers({ agentTeams: team, subagents: subagentsOf(team), lead: caller });
        // ── 僵尸任务也要在 wait_agent 上说（2026-11-15 第八轮验收方的收尾建议）───────
        // 它的原话：「可以在 wait_agent 的 diagnostics 里把『已 claim 未交』拆成两类 ——
        // 『owner 还活着』vs『owner 已 failed』。现在它只报『已 claim 未交 N 条』，
        // 我无法区分该等还是该清理。」
        // 这条建议成立：Lead 卡在 wait_agent 上时最需要的恰恰是这句话 —— 它可能正在
        // 「等一个已经不存在的人」。list_agents 里有这条，但等待时未必会去翻名单。
        const waitFailed = runtime?.failedMemberIds?.() ?? new Map();
        const waitFailedNames = new Set();
        for (const row of Array.isArray(rosterRows) ? rosterRows : []) {
          const id = row !== null && typeof row === 'object' ? row.id : undefined;
          const nm = row !== null && typeof row === 'object' ? row.name : undefined;
          if (typeof id === 'string' && typeof nm === 'string' && nm !== '' && waitFailed.has(id)) waitFailedNames.add(nm);
        }
        const orphanNote = callerIsLead(agentTeams, caller)
          ? orphanOwnerNote(safeTasks(agentTeams, caller), waitFailedNames)
          : undefined;
        // ── 「还在活动」提示（2026-11-19 session-9677126a 的根因）────────────────────
        // 真机：Lead 连续 8 次 wait_agent 只拿到 {"timedOut":true}，于是把「跑得久」
        // 读成「卡住了」，interrupt 掉一个正在干活（1266 秒 / 96 次工具调用）的队员。
        // 队员干活时不会往 Lead 的收件箱塞消息，所以超时回执**本来就不含任何进度信息**；
        // 这里把「它多久没动过」补上，让「该等」与「该查」第一次有据可依。
        // 与僵尸任务提示同理：**不受去重限制** —— 它描述的是「此刻的状态」，
        // 每多等一次就多一次被误判的机会，这句话必须一直可见。
        const idleById = new Map();
        if (typeof runtime?.memberIdleMs === 'function') {
          for (const row of Array.isArray(rosterRows) ? rosterRows : []) {
            const id = row !== null && typeof row === 'object' ? row.id : undefined;
            if (typeof id !== 'string' || id === '') continue;
            const idle = runtime.memberIdleMs(id);
            if (Number.isFinite(idle)) idleById.set(id, idle);
          }
        }
        const workingNote = callerIsLead(agentTeams, caller) ? stillWorkingNote(rosterRows, idleById) : undefined;
        // ── 诊断必须在**等到之后**重新算一次（2026-12-07 第八轮 P0）──────────────
        // 旧写法把 orphanNote / workingNote 在 wait 之前算好，然后无脑拼进回执。
        // 而 rc.3 的 wait_agent 等的正是「一条要进我上下文的新消息」——队员失败的通知
        // 恰恰是**在等待期间**才落到 Lead 收件箱的。于是最该看见「它已经死了」的那一次
        // 等待，回执里带的是**死之前**的旧快照：
        //   真机 session-89e330f4 seq=521 —— 队员 1da74926 已在 seq=520 以
        //   {"kind":"error","code":"TOOL_ARGS_INVALID"} 失败，而 Lead 收到的回执是
        //   {"timedOut":false,"diagnostics":["仍在活动 builder-client 2 秒前还在动 —— 没有卡住…"]}
        //   一个字都没提它已经死了，只说「还在动」。
        // Lead 因此只看到「没交付」，判定自己接手（seq 533），队员再没被叫醒过。
        // 修法：把「算诊断」抽成 recompute(value) 并在 wait 返回**之后**调用；
        // wait 之前那次仍然保留（no-active-peer 那个**不 waiting** 的早退分支要用）。
        const composeNote = (value, snap) => {
          if (value === null || typeof value !== 'object') return value;
          let current = Array.isArray(value.diagnostics) ? value.diagnostics : [];
          // 僵尸任务提示与闭环提示不同：它**不受去重限制**。
          // 理由：闭环提示是「你还欠收尾」，同一份清单说一次够了；而僵尸任务提示是
          // 「你正在等一个已经不存在的人」—— 只要它还在等，每多等一次就多烧一份时间，
          // 这句话必须一直可见。内容本身是确定的（同一批任务、同一批 owner），不会刷屏。
          const orphan = snap.orphan;
          if (typeof orphan === 'string' && orphan !== '') {
            if (!current.some((item) => typeof item === 'string' && item.startsWith(ORPHAN_OWNER_PREFIX))) {
              current = [...current, orphan];
            }
          }
          // 「还在活动」同样不去重：它每次都要反映**当下**的时间差，
          // 去重会让第二次等待看到第一次的旧数字（那比没有更糟 —— 像卡住了）。
          const working = snap.working;
          if (typeof working === 'string' && working !== '') {
            current = [...current.filter((item) => !(typeof item === 'string' && item.startsWith(STILL_WORKING_PREFIX))), working];
          }
          // 可重试失败（2026-12-07）：与僵尸提示同一档——「你正在等一个其实还能救的人」，
          // 每多等一次就多烧一份时间，所以不去重、每次都摆到眼前。
          const retriable = snap.retriable;
          if (typeof retriable === 'string' && retriable !== '') {
            if (!current.some((item) => typeof item === 'string' && item.startsWith(RETRIABLE_STALL_PREFIX))) {
              current = [...current, retriable];
            }
          }
          if (snap.boardChanged === true && typeof snap.board === 'string' && snap.board !== '') {
            current = [...current, snap.board];
          }
          if (current.length === 0) return value;
          return { ...value, diagnostics: current };
        };
        // 等待前的那一份（no-active-peer 早退分支用；那时没有任何事件发生过，快照是准的）。
        const beforeSnap = {
          orphan: orphanNote,
          working: workingNote,
          retriable: callerIsLead(agentTeams, caller)
            ? retriableStallNote(rosterRows, runtime?.failedMemberIds?.() ?? new Map(), safeTasks(agentTeams, caller))
            : undefined,
          board: note,
          boardChanged: noteChanged,
        };
        const withNote = (value) => composeNote(value, beforeSnap);
        /**
         * 等到之后重算诊断：重读**名单**与**失败账本**，把等待期间发生的事算进去。
         *
         * 为什么必须重读名单而不是复用 rosterRows：僵尸/可重试判定要 join 三份数据
         * （成员行拿 id+name、失败账本拿「它死了吗」、任务板拿 ownerName 拿 revision），
         * 而等待期间这三份都可能变。复用旧名单 = 又把旧快照拼回回执里。
         * 读失败不许影响回执本身（wait 已经成功，诊断只是附加值）：
         * 读不到就退回等待前那份快照，绝不因为诊断失败让 wait_agent 抛错。
         */
        const recompute = async (value) => {
          if (value === null || typeof value !== 'object') return value;
          if (!callerIsLead(agentTeams, caller)) return composeNote(value, beforeSnap);
          let rowsAfter = rosterRows;
          try {
            const fresh = await teamApi.listMembers({ agentTeams: team, subagents: subagentsOf(team), lead: caller });
            if (Array.isArray(fresh)) rowsAfter = fresh;
          } catch {
            // 读不到就沿用等待前那份（不是致命：诊断只是附加值）。
          }
          const failedAfter = runtime?.failedMemberIds?.() ?? new Map();
          const idleAfter = new Map();
          if (typeof runtime?.memberIdleMs === 'function') {
            for (const row of Array.isArray(rowsAfter) ? rowsAfter : []) {
              const id = row !== null && typeof row === 'object' ? row.id : undefined;
              if (typeof id !== 'string' || id === '') continue;
              const idle = runtime.memberIdleMs(id);
              if (Number.isFinite(idle)) idleAfter.set(id, idle);
            }
          }
          const failedNamesAfter = new Set();
          for (const row of Array.isArray(rowsAfter) ? rowsAfter : []) {
            const id = row !== null && typeof row === 'object' ? row.id : undefined;
            const nm = row !== null && typeof row === 'object' ? row.name : undefined;
            if (typeof id === 'string' && typeof nm === 'string' && nm !== '' && failedAfter.has(id)) failedNamesAfter.add(nm);
          }
          const boardAfter = callerIsLead(agentTeams, caller)
            ? boardClosureNote(safeTasks(agentTeams, caller))
            : undefined;
          const boardChangedAfter = boardAfter !== lastBoardNote || noteChanged;
          lastBoardNote = boardAfter;
          return composeNote(value, {
            orphan: orphanOwnerNote(safeTasks(agentTeams, caller), failedNamesAfter),
            working: stillWorkingNote(rowsAfter, idleAfter),
            retriable: retriableStallNote(rowsAfter, failedAfter, safeTasks(agentTeams, caller)),
            board: boardAfter ?? note,
            boardChanged: boardChangedAfter,
          });
        };
        const timeoutMs = args.timeout_ms ?? 3e4;
        // rc.3：waitForChange 已删，改等调用者自己的 inbox（team-api 统一，见它的长注释）。
        const waitArgs = { agentTeams: team, caller, timeoutMs, signal: exec.signal };
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1e4 || timeoutMs > 36e5) {
          // 非法超时值也走「等到再算」：这一支同样会真的等，等待期间队员可能已经死了。
          const waited = await teamApi.waitForChange(waitArgs);
          return recompute(waited);
        }
        // 「没有别的在跑的队员」——rc.2 靠 listMembers 的 status，rc.3 靠 listDescendants 的 activity。
        // 复用上面那份 rosterRows：同一份名单读两次没有意义，而且两次之间可能变化，
        // 会让「僵尸任务提示」与「要不要等」基于不同快照（那是最难查的一类不一致）。
        //
        // ⚠️ 2026-12-07 第八轮：这一支也必须走 recompute，不能 withNote。
        // 它虽然「不进真实等待」，但 rosterRows 读完之后到返回之间同样有窗口 ——
        // 队员可能恰好在这一刻失败，而 withNote 带的是读名单**之前**的快照。
        // 行为闸门（selftest 的「等待期间死掉的队员」那一组）第一次就是在这里抓到我写错的：
        // 回执里仍然是「仍在活动 builder-client 2 秒前还在动」，与真机 seq=521 一模一样。
        if (!rosterRows.some((member) => member.id !== caller.id && ACTIVE_WAIT_STATUSES.has(member.status))) {
          return recompute({
            timedOut: false,
            noProgress: { reason: 'no-active-peer', message: NO_ACTIVE_PEER_MESSAGE },
          });
        }
        const waited = await teamApi.waitForChange(waitArgs);
        // 等到之后重算：这一句就是本次 P0 的修复点（见上面 recompute 的长注释）。
        return recompute(waited);
      },
    }),
    defineTool({
      name: 'interrupt_agent',
      // 描述里必须写清「会丢什么、先做什么」(2026-11-19 session-9677126a)。
      // 真机：Lead 把「跑了很久」当成「卡住了」，直接中断一个正在干活（1266 秒 / 96 次工具调用）
      // 的队员 —— 用户当场质问「为什么要中断那个智能体？？？」。
      // 模型决策时读到的就是这几行，所以判据必须在这里，不能只写在 PLAYBOOK 里。
      description: 'Interrupt one teammate\'s current turn while preserving its pending inbox. Team Lead only. '
        + 'This DROPS the target\'s in-progress work for the current turn (it cannot resume that turn — '
        + 'use wake_teammate to make it start over). A long-running teammate is NOT a stuck one: '
        + 'a teammate does not message you while it works, so wait_agent timeouts say nothing about progress. '
        + 'Before interrupting, check the "still active N ago" note from wait_agent or list_agents and '
        + 'send_message to ask for progress; interrupt only when its direction is clearly wrong or it has '
        + 'shown no new activity for a long time.',
      parameters: {
        target: { type: 'string', description: 'Teammate name from list_agents or spawn_teammate. Give exactly one of target / agent_id.' },
        agent_id: { type: 'string', description: 'Teammate agent id, accepted as an alias of target.' },
      },
      output: jsonOutput(INTERRUPT_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, 'interrupt_agent');
        const team = requireTeam(agentTeams, 'interrupt_agent');
        const target = await resolveTarget(args, agentTeams, caller, 'interrupt_agent');
        // rc.2：agentTeams.interrupt(caller, target)。rc.3：subagents.interrupt(id, {kind:'ancestor'})。
        // 两代都由 team-api 收敛，调用方不用判代际。
        //
        // ── previousStatus 为什么必须**自己读**，而不是从回包里挑（2026-11-15 第七轮）────
        // 验收方连续多轮报「interrupt_agent 依然只有 {accepted:true}，没有 previousStatus」。
        // 上一轮我把 normalize 写成「回包里有就带上」——那是**空转**：
        //   * rc.2 的 roster.interrupt 确实回 {previousStatus}（装机 roster.js 逐字核对），
        //   * 但 rc.3 的 subagents.interrupt 是 **void**（dsh-subagent 的 interrupt 文档原话
        //     「Fire-and-return」，源码里没有 return 值），
        // 于是 rc.3 路径上「有就带上」永远不成立 —— 字段永远不出现。
        // 而 rc.3 正是当前宿主。所以这条不是「没修」，是**修在了不会执行的分支上**。
        // 现在改成：中断**之前**主动读一次名单拿到它的状态，再中断。
        // 这样两代都有值，而且这个值不依赖官方回什么。
        const normalize = (value, observed) => {
          const row = value !== null && typeof value === 'object' ? value : {};
          const out = { accepted: row.accepted === false ? false : true };
          // 官方回包优先（rc.2 那份更权威：它在中断瞬间读的状态）；没有就用我们自己观测到的那份。
          const previous = row.previousStatus === 'running' || row.previousStatus === 'inactive'
            ? row.previousStatus
            : observed;
          if (previous === 'running' || previous === 'inactive') out.previousStatus = previous;
          return out;
        };
        // 中断前读状态：只有这一步能区分「真打断了一个在跑的队员」与「对一个停着的队员空操作」。
        // 读失败不影响中断（中断本身是 fire-and-return，不能因为这个辅助信息失败而放弃）。
        const observeStatus = async (name) => {
          try {
            const rows = await teamApi.listMembers({ agentTeams: team, subagents: subagentsOf(team), lead: caller });
            const want = typeof name === 'string' ? name : '';
            const hit = (Array.isArray(rows) ? rows : []).find((member) => member !== null
              && typeof member === 'object'
              && (member.name === want || member.id === want || member.target === want));
            return hit === undefined || hit.status === undefined ? undefined : hit.status;
          } catch {
            return undefined;
          }
        };
        const observed = await observeStatus(target);
        // ── 「你刚丢了什么」必须回执出来（2026-11-19 session-9677126a）──────────────
        // 真机：Lead 中断了一个已经跑了 1266 秒、96 次工具调用的队员，但回执只有
        // {accepted:true, previousStatus:"running"} —— 完全看不出代价，于是它以为
        // 「停了一个没在产出的东西」，而实际丢掉的是整轮取证结果。用户当场质问。
        // 这里把代价写进 diagnostics：跑得越久、越该被看见（也只对真正在跑的中断才说）。
        const dropNote = (value, status) => {
          if (value === null || typeof value !== 'object') return value;
          if (status !== 'running') return value;
          const note = '这次中断丢掉了它的**当前整轮**未提交工作：它不能从中断处续写，'
            + '要它继续只能 wake_teammate（从头再来，很贵）。若只是想问进度或纠方向，send_message 更合适。';
          const current = Array.isArray(value.diagnostics) ? value.diagnostics : [];
          return { ...value, diagnostics: [...current, note] };
        };
        if (typeof team?.interrupt === 'function') {
          return dropNote(normalize(await team.interrupt(caller, target), observed), observed);
        }
        return dropNote(normalize(await teamApi.interruptAgent({
          subagents: subagentsOf(team),
          caller,
          target,
          signal: exec.signal,
        }), observed), observed);
      },
    }),
    defineTool({
      name: WAKE_TOOL_NAME,
      description: 'Wake one teammate whose previous turn was cut off by the model output limit, so it continues from where it stopped instead of starting over. Use it when list_agents shows the member inactive but it never delivered a report_result. Team Lead only. This is a normal durable message: it starts or resumes the member\'s turn.',
      parameters: {
        target: { type: 'string', description: 'Teammate name from list_agents (or agent_id).' },
        agent_id: { type: 'string', description: 'Teammate agent id, accepted as an alias of target.' },
        note: { type: 'string', description: 'Optional extra instruction appended after the standard continuation wording, e.g. the exact file to finish.' },
      },
      output: jsonOutput(SEND_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, WAKE_TOOL_NAME);
        const target = await resolveTarget(args, agentTeams, caller, WAKE_TOOL_NAME);
        // 走 clipText 而不是裸 .slice：后者会把一个 emoji 从中间劈开，留下孤立高代理，
        // 投递给队员后是乱码且写进会话日志不可逆（2026-10-05 审查 §1-②，探针实测）。
        const note = typeof args.note === 'string' ? clipText(args.note.trim(), WAKE_NOTE_LIMIT) : '';
        // ── 催办守卫（2026-11-07 T10 ③）：两道闸都在**投递前**算完 ──────────────
        // 闸 1（冷却合并）：窗口内对同一目标的重复 wake 不再投递——队员邮箱里已有待投的
        // 续写指令，再投只会排队刷屏、多烧 turn。带 note 放行：note 是「改指令」信号，
        // 指令变更优先于防刷屏（同 deepseek enqueue 替换载荷的语义）。
        const now = Date.now();
        const last = wakeCooldowns.get(target);
        if (last !== undefined && now - last.at < WAKE_COOLDOWN_MS && note === '') {
          throw new Error(
            `${WAKE_TOOL_NAME} 失败（防刷屏守卫）：过去 ${Math.round(WAKE_COOLDOWN_MS / 1000)} 秒里已向 ${target} 真投递过 ${last.count} 条 wake（最近一条 ${Math.round((now - last.at) / 1000)} 秒前）。`
            + '它邮箱里已有待投的续写指令，重复 wake 只会排队刷屏——等它跑完这一轮自然会继续。'
            + '真的停了就用 list_agents 看状态；要改续写指令就带 note 参数（指令变更不受冷却限制）；派新任务用 send_message。',
          );
        }
        // 闸 2（前查报告，账本 T10 原文「wake 前查报告」）：刚交过报告的队员多半在等
        // Lead 验收/决策，不是在偷懒——这时再 wake 是白烧一轮完整 turn。只提醒不拦：
        // wake 是 Lead 的决定，插件不代决策（与 reportBoardFollowUps「不代队员改状态」同一哲学）。
        const diagnostics = [];
        const recent = typeof runtime?.recentReports === 'function' ? runtime.recentReports() : undefined;
        const items = Array.isArray(recent?.items) ? recent.items : [];
        let lastReport;
        for (const item of items) {
          if (item !== null && typeof item === 'object' && item.name === target) lastReport = item;
        }
        if (lastReport !== undefined && typeof lastReport.at === 'string') {
          const since = now - Date.parse(lastReport.at);
          if (Number.isFinite(since) && since >= 0 && since < WAKE_REPORT_LOOKBACK_MS) {
            diagnostics.push(
              `${target} 在 ${Math.round(since / 1000)} 秒前刚交了 ${lastReport.status ?? '?'} 报告`
              + `（投递${lastReport.delivered === true ? '已到达 Lead' : '未到达 Lead'}）。`
              + '先确认它不是在等你验收或等你对 needs_decision 表态，再决定要不要真的唤醒它烧一轮新 turn。',
            );
          }
        }
        // Promise.resolve 包一层：官方域服务的 sendMessage 是 async，但返回值形状由
        // 宿主决定——同步回包（替身/旧宿主）经它统一成 promise，投递后的守卫记账才有挂点。
        return Promise.resolve(teamApi.sendMessage({
          agentTeams: requireTeam(agentTeams, WAKE_TOOL_NAME),
          subagents: subagentsOf(agentTeams),
          caller,
          target,
          content: [{ type: 'text', text: wakeInstruction(target, note) }],
          signal: exec.signal,
        })).then((value) => {
          // 投递成功才记冷却：投递失败允许立即重试——失败重试不该被自己的守卫挡住。
          // count = **本窗口内**真投出去的条数：上一次投递已在窗口外就重置为 1，
          // 别让上个窗口的账流进这次的报错文案。LRU 两步（delete+set）保持账本尾部是最近活跃目标。
          const deliveredAt = Date.now();
          const inWindow = last !== undefined && deliveredAt - last.at < WAKE_COOLDOWN_MS;
          wakeCooldowns.delete(target);
          wakeCooldowns.set(target, { at: deliveredAt, count: inWindow ? (last?.count ?? 0) + 1 : 1 });
          if (wakeCooldowns.size > WAKE_COOLDOWN_CAP) {
            wakeCooldowns.delete(wakeCooldowns.keys().next().value);
          }
          // 同样走 sendReceipt：官方回 {messageId}，我们声明的是 {accepted, messageId?, status?, diagnostics?}。
          const receipt = sendReceipt(value);
          return diagnostics.length === 0 ? receipt : { ...receipt, diagnostics };
        });
      },
    }),
    defineTool({
      name: BROADCAST_TOOL_NAME,
      description: 'Send one identical message to several teammates in a single call (protocol or contract changes). Only the Team Lead may call this tool. Omit targets to reach every teammate that is currently running or provisioning: an inactive teammate is SKIPPED by default, because sending to one would start a new turn for it and cost another full run; pass include_inactive=true when waking everyone really is intended. One rejected target never blocks the others - every result is reported separately.',
      parameters: {
        targets: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional teammate names (or agent ids) from list_agents. Omit to broadcast to all running/provisioning teammates. The Lead itself is never a target.',
        },
        message: { type: 'string', required: true, description: 'Self-contained message every target receives verbatim.' },
        include_inactive: { type: 'boolean', description: 'Default false. true also wakes inactive teammates (each wake costs them a new turn).' },
      },
      output: jsonOutput(BROADCAST_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, BROADCAST_TOOL_NAME);
        const team = requireTeam(agentTeams, BROADCAST_TOOL_NAME);
        // 正文限长：广播会把它复制进**每个**目标的邮箱（官方 maxPendingMessagesPerMember=64、
        // maxMessageBytes 也有上限），一份巨型文本按人数放大。超限直接拒，不做静默截断
        // ——静默截断会让部分队员收到半句话，比报错危险得多（2026-10-04 独立探针）。
        const message = typeof args.message === 'string' ? args.message : '';
        if (message.trim() === '') throw new Error(`${BROADCAST_TOOL_NAME} 失败：message 不能为空`);
        if (message.length > BROADCAST_MESSAGE_LIMIT) {
          throw new Error(`${BROADCAST_TOOL_NAME} 失败：message 超过 ${BROADCAST_MESSAGE_LIMIT} 字符（广播会复制给每个队员；把长文写成文件或任务，让队员自己读）`);
        }
        // 目标解析是纯函数（lib/roster.js 的 planBroadcastTargets）：排除 lead、去重、
        // 默认不唤醒 inactive，并把每个被跳过的原因如实报出来。
        let rows = [];
        try {
          rows = await teamApi.listMembers({ agentTeams: team, subagents: subagentsOf(team), lead: caller });
        } catch (error) {
          rows = [];
        }
        const plan = planBroadcastTargets(rows, {
          ...(Array.isArray(args.targets) ? { targets: args.targets } : {}),
          includeInactive: args.include_inactive === true,
          callerName: callerName(agentTeams, caller),
        });
        const sent = [];
        const failed = [];
        // 2026-10-04 独立探针抓出的缺陷：「被跳过」不是「投递失败」。早先把 skipped 也塞进 failed，
        // 于是只要名单里有 lead 伪行（**始终**有）就 failed.length > 0，ok 永远为 false ——
        // 模型看到 ok:false 会以为广播失败并重发。现在三者各自独立：
        //   sent    = 真投出去的
        //   failed  = 真调用 sendMessage 且抛错的（邮箱满、目标消失…）
        //   skipped = 按规则没发的（不是队员 / 你自己 / inactive 未开闸 / 名单里没有）
        // ok 的语义：**至少发出一条，且没有任何一条真投递失败**。全被跳过（例如全员 inactive 且没开闸）
        // 时 ok=false 是正确的 —— 那条消息确实一条都没送出去。
        for (const target of plan.targets) {
          // 每个目标独立 try/catch：邮箱满(TEAM_MAILBOX_FULL)、目标消失(TEAM_MEMBER_NOT_FOUND)
          // 之类只该影响这一个收件人，绝不带走整批。
          try {
            const result = await teamApi.sendMessage({
              agentTeams: team,
              subagents: subagentsOf(team),
              caller,
              target,
              content: [{ type: 'text', text: message }],
              signal: exec.signal,
            });
            // 与 sendReceipt 同一口径：不凭"官方没给"就编一个 accepted。
            sent.push({ target, ...sendReceipt(result) });
          } catch (error) {
            failed.push({ target, error: error instanceof Error ? error.message : String(error) });
          }
        }
        // 定向指令误用广播的提醒（见 roster.broadcastTargetingHint 的长注释）：
        // 只在「没写 targets」且文案自身写着"其他人忽略"时给，不拦执行。
        const hint = Array.isArray(args.targets) && args.targets.length > 0
          ? ''
          : broadcastTargetingHint(message, rows.map((row) => String(row?.name ?? '')).filter((name) => name !== ''));
        return {
          ok: sent.length > 0 && failed.length === 0,
          sent,
          failed,
          skipped: plan.skipped,
          ...(hint === '' ? {} : { diagnostics: [hint] }),
        };
      },
    }),
    defineTool({
      name: ASK_LEAD_TOOL_NAME,
      description: 'Ask the Team Lead one question that only the Lead (or the user) can settle, while you are still working. Every teammate may call this; the Lead does not have it. A decision you need now must go through here - asking the end user directly is not available to you, and guessing wrong is worse than waiting. Set blocking=false when you can keep working on the parts that do not depend on the answer. Self-check facts first (grep/read the repo yourself); ask only about decisions or things you truly cannot look up, and state the question precisely with concrete options - vague asks waste a round-trip on both sides.',
      parameters: {
        question: { type: 'string', required: true, description: 'The concrete question, self-contained: what you tried, what you are stuck on, and what options the Lead can choose between.' },
        blocking: { type: 'boolean', description: 'Default true = you stop and wait for an answer. false = you continue with work that does not depend on it.' },
      },
      output: jsonOutput(ASK_LEAD_VALUE_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, ASK_LEAD_TOOL_NAME);
        // 走官方 sendMessage(-> lead)，只加一个固定前缀让 Lead 能区分「等决策」与进度汇报：
        // 官方投递框架本身只写发件人（dsh-experimental-agent-team/lib/index.js:971-976），没有类型位。
        // 空白问题直接拒：探针显示原来会投出一条「（队员没有写清问题，请让它补充）」给 Lead，
        // 那对 Lead 是纯噪音（它无从判断到底想问什么）。非空但**过长**由 askLeadMessage 的
        // 调用方限长——这里与 broadcast 同口径（问题该短，长内容属于报告）。
        const question = typeof args.question === 'string' ? args.question : '';
        if (question.trim() === '') throw new Error(`${ASK_LEAD_TOOL_NAME} 失败：question 不能为空（写清你卡在哪、有哪些选项）`);
        if (question.length > ASK_LEAD_QUESTION_LIMIT) {
          throw new Error(`${ASK_LEAD_TOOL_NAME} 失败：question 超过 ${ASK_LEAD_QUESTION_LIMIT} 字符（问题要短；长背景写进 report_result 或让它去读文件）`);
        }
        const text = askLeadMessage(question, args.blocking !== false);
        const diagnostics = [];
        let delivered = false;
        let messageId = '';
        let status = 'queued';
        try {
          const result = await teamApi.sendMessage({
            agentTeams: requireTeam(agentTeams, ASK_LEAD_TOOL_NAME),
            subagents: subagentsOf(agentTeams),
            caller,
            target: 'lead',
            content: [{ type: 'text', text }],
            signal: exec.signal,
          });
          delivered = true;
          messageId = String(result?.messageId ?? '');
          status = result?.status === 'accepted' ? 'accepted' : 'queued';
        } catch (error) {
          diagnostics.push('把问题投递给 lead 失败：' + (error instanceof Error ? error.message : String(error)) + '。把它写进 report_result 的 unresolved 里，状态用 needs_decision。');
        }
        if (args.blocking !== false) {
          diagnostics.push('已按阻塞处理：不要再自行推进依赖这个答案的部分；等 Lead 回消息后再继续。');
        }
        return { ok: delivered, delivered, question: text, message_id: messageId, status, diagnostics };
      },
    }),
    defineTool({
      name: 'team_task_create',
      description: 'Create one unowned pending task on the shared Team task board.',
      parameters: {
        subject: { type: 'string', required: true, description: 'Concise task title.' },
        description: { type: 'string', required: true, description: 'Complete task details and acceptance criteria.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Task ids that must complete first.' },
        write_scopes: {
          type: 'array',
          items: { type: 'string' },
          description: 'Advisory workspace-relative paths this task expects to modify. PREFER CONCRETE FILES (e.g. src/a.ts) over directories: the shared board flags "write scopes overlap" by plain path-prefix containment, so a directory scope overlaps every other task writing inside it and the warning becomes permanent noise. Use a directory only for a read-only output folder no other task writes to.',
        },
        acceptance_files: {
          type: 'array',
          items: { type: 'string' },
          description: 'Frozen acceptance files this task must NOT modify: tests, verification scripts, fixtures, golden data. The teammate owning this task is HARD-BLOCKED from write/edit/apply_patch on them (enforced by a tool guard, not just advice) and must declare any needed change in report_result.unresolved instead. Leave empty when the task has no frozen inputs. Note this is enforcement, unlike write_scopes which is advisory.',
        },
      },
      output: jsonOutput(TASK_VIEW_SCHEMA),
      async execute(args, exec) {
        // 依赖死链护栏（2026-11-07 融入 dsh-agent-teams quality-gates 的 blocked_by 校验）：
        // blocked_by 指向不存在 / 已删除的条目，会让这条任务永远无法被认领（自动闭环的死链）。
        // 创建前挡下并给可执行指引；失败/被删条目做依赖 = 因果边，写进描述而不是 blocked_by。
        if (args.blocked_by !== void 0) {
          const caller = callingAgent(exec.agent, 'team_task_create');
          const known = new Map(safeTasks(agentTeams, caller).map((task) => [String(task?.id), task]));
          const dead = asArray(args.blocked_by, 'blocked_by').map(String).filter((id) => {
            const row = known.get(id);
            return row === void 0 || row?.status === 'deleted';
          });
          if (dead.length > 0) {
            throw new Error(`team_task_create 失败：blocked_by 指向不存在或已删除的任务（${dead.join('、')}）——依赖死链会让这条任务永远无法被认领。先用 team_task_list 核对 id；来自失败/被删条目的依赖写进描述，不要放进 blocked_by。`);
          }
        }
        const creator = callingAgent(exec.agent, 'team_task_create');
        const scopes = args.write_scopes === void 0 ? [] : asArray(args.write_scopes, 'write_scopes');
        // 写域撞车护栏：不擅自改用户给的写域，只在明显会挂红字时当场说明（见 writeScopeAdvice）。
        const advice = writeScopeAdvice(scopes, safeTasks(agentTeams, creator));
        const task = await requireTeam(agentTeams, 'team_task_create').createTask(creator, {
          subject: args.subject,
          description: args.description,
          ...(args.blocked_by === void 0 ? {} : { blockedBy: asArray(args.blocked_by, 'blocked_by').map(TeamTaskId) }),
          ...(args.write_scopes === void 0 ? {} : { writeScopes: scopes }),
        });
        // 冻结验收文件（P0-A）：官方 createTask 不认这个键，所以记在本插件自己的账本里，
        // 由 runtime 的故障守卫读取。记失败不影响任务创建（它只是保护，不是前置条件）。
        if (args.acceptance_files !== void 0) {
          const files = asArray(args.acceptance_files, 'acceptance_files').map(String).filter((s) => s.trim() !== '');
          try {
            if (typeof runtime?.recordAcceptanceFiles === 'function' && task !== null && typeof task === 'object') {
              runtime.recordAcceptanceFiles(String(task.id), files);
            }
          } catch { /* 记账失败不该让任务建不出来 */ }
          if (files.length > 0 && task !== null && typeof task === 'object') {
            return advice.length === 0 ? { ...task, acceptanceFiles: files } : { ...task, acceptanceFiles: files, advice };
          }
        }
        // 提醒塞进 description 的**不可行**（那是用户写的内容），所以只在返回值里加一个
        // 只给模型看的字段；schema 里已声明（TASK_VIEW_SCHEMA 之外的附加字段会被宿主拒），
        // 因此这里走"没有提醒就不加键"的写法，且 schema 只放宽 advice 一项。
        return advice.length === 0 ? task : { ...task, advice };
      },
    }),
    defineTool({
      name: 'team_task_list',
      description: 'List shared tasks, including readiness, owner, revision, blockers, and write-scope warnings.',
      parameters: {
        status: { type: 'string', enum: ['pending', 'in_progress', 'completed'], description: 'Optional exact status filter.' },
        owner: { type: 'string', description: 'Optional member target from spawn_teammate or list_agents, matching ownerName; use unowned for tasks without an owner.' },
        ready: { type: 'boolean', description: 'Optional readiness filter.' },
        cursor: { type: 'integer', description: 'Zero-based result offset. Defaults to 0.' },
        limit: { type: 'integer', description: 'Number of rows, 1 through 100. Defaults to 50.' },
      },
      output: jsonOutput(TASK_LIST_VALUE_SCHEMA),
      execute(args, exec) {
        const team = requireTeam(agentTeams, 'team_task_list');
        const status = args.status;
        const filtered = team.listTasks(callingAgent(exec.agent, 'team_task_list')).filter((task) => (status === void 0 || task.status === status) && (args.owner === void 0 || (args.owner === 'unowned' ? task.ownerName === void 0 : task.ownerName === args.owner)) && (args.ready === void 0 || task.ready === args.ready));
        const cursor = args.cursor ?? 0;
        const limit = args.limit ?? 50;
        if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('cursor must be a non-negative safe integer');
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error('limit must be an integer from 1 through 100');
        return Promise.resolve({
          tasks: filtered.slice(cursor, cursor + limit),
          ...(cursor + limit < filtered.length ? { nextCursor: cursor + limit } : {}),
        });
      },
    }),
    defineTool({
      name: 'team_task_get',
      description: 'Read the complete latest value of one shared task before changing or executing it.',
      parameters: { task_id: { type: 'string', required: true, description: 'Shared task id.' } },
      output: jsonOutput(TASK_VIEW_SCHEMA),
      async execute(args, exec) {
        return Promise.resolve(requireTeam(agentTeams, 'team_task_get').getTask(callingAgent(exec.agent, 'team_task_get'), TeamTaskId(args.task_id)));
      },
    }),
    defineTool({
      name: 'team_task_update',
      description: 'Compare-and-set a shared task action using the latest revision from team_task_get or team_task_list.',
      parameters: {
        task_id: { type: 'string', required: true, description: 'Shared task id.' },
        expected_revision: { type: 'integer', required: true, description: 'Current task revision used as the CAS precondition.' },
        action: {
          type: 'string',
          required: true,
          enum: ['claim', 'release', 'edit', 'set_dependencies', 'complete', 'reopen', 'reassign', 'delete'],
          description: 'Task transition to apply.',
        },
        subject: { type: 'string', description: 'Replacement title for edit.' },
        description: { type: 'string', description: 'Replacement details for edit.' },
        blocked_by: { type: 'array', items: { type: 'string' }, description: 'Complete blocker list for set_dependencies.' },
        write_scopes: { type: 'array', items: { type: 'string' }, description: 'Replacement advisory write scopes for edit.' },
        owner: { type: 'string', description: 'Member target from spawn_teammate or list_agents for Lead-only reassign; omit to unassign.' },
      },
      output: jsonOutput(TASK_VIEW_SCHEMA),
      async execute(args, exec) {
        const caller = callingAgent(exec.agent, 'team_task_update');
        const team = requireTeam(agentTeams, 'team_task_update');
        // ── rc.3：reassign 的 owner 必须是**会话 id** ──────────────────────────
        // 同 spawn_teammate 里那个坑（见那边的长注释）：rc.2 的 resolveActiveMember
        // 按 name 找，rc.3 的 resolveAssignee 按 entry.id === target 找
        // （dsh-agent-task-board.ts:232-237），传名字必然 TEAM_MEMBER_NOT_FOUND。
        // 这里把「模型给的名字」翻译成会话 id —— 用官方 resolveName（它同时接受名字与 id），
        // 失败就原样交给官方，让它的错误码说话（不猜）。
        let owner = args.owner;
        // ── Ticket.owner 强校验（2026-12-14，审计稿 §4.3「禁止孤儿任务」）────────────
        // 在**解析之前**用模型给的原值判：模型给的名字才是它以为的那个成员。
        // 解析之后拿到的是 id，那时再判就只剩「id 在不在名册」这一件事了。
        const ownerDiagnostics = [];
        const ownerReject = await ownerRejection(agentTeams, caller, owner, ownerDiagnostics);
        if (ownerReject !== void 0) throw new Error(ownerReject);
        if (typeof owner === 'string' && owner !== '' && !hasAgentTeamsSpawn(agentTeams)) {
          const subs = subagentsOf(agentTeams);
          if (subs !== undefined && typeof subs.resolveName === 'function') {
            try {
              const resolved = await subs.resolveName(caller, owner.trim(), exec.signal);
              if (typeof resolved === 'string' && resolved !== '') owner = resolved;
            } catch {
              // 解析不到就原样传：官方会以 TEAM_MEMBER_NOT_FOUND 拒绝并给出可路由的码。
            }
          }
        }
        try {
          return await team.updateTask(caller, {
            taskId: TeamTaskId(args.task_id),
            expectedRevision: args.expected_revision,
            action: args.action,
            ...(args.subject === void 0 ? {} : { subject: args.subject }),
            ...(args.description === void 0 ? {} : { description: args.description }),
            ...(args.blocked_by === void 0 ? {} : { blockedBy: args.blocked_by.map(TeamTaskId) }),
            ...(args.write_scopes === void 0 ? {} : { writeScopes: args.write_scopes }),
            ...(args.owner === void 0 ? {} : { owner }),
          });
        } catch (error) {
          throw await taskUpdateFailure(error, args, team, caller);
        }
      },
    }),
  ];

  /**
   * `report_result` —— **队员专用**的结构化汇报工具。
   *
   * 为什么需要它（形状与投递行为见 MAINTAINER-NOTES.md §2.4）：
   * 只靠提示词要求「如实汇报」，验收方拿到的是散文；散文里没有办法机器判定
   * 「有没有未决项 / 有没有验收证据 / 有没有动冻结的验收文件」。把它做成工具以后：
   *   1. 形状固定（status / summary / evidence / acceptance / unresolved / changed_files），
   *      插件可以**自己**检查（completed 必须有证据、unresolved 非空就会阻止验收）；
   *   2. 插件**自己把报告投递给 Lead**（`agentTeams.sendMessage`），所以「没有结构化报告 = 未完成」
   *      这条纪律不依赖队员是否记得再发一条消息；
   *   3. 报告进 runtime 的记录（状态文件里能看到最近几份），排查「它到底报了什么」不用翻会话。
   *
   * Lead 不注册这个工具（它没有汇报对象），所以它只在队员的工具目录里。
   */
  const reportDefinition = defineTool({
    name: REPORT_TOOL_NAME,
    // ⚠️ 描述里必须写明「它不闭环任务」（2026-11-15 第六轮真机）：
    // 旧描述说它是交付的终点（"A delivery without this report is treated as unfinished"），
    // 队员就真的只调它、不碰任务板 —— researcher-auto 严格照做，结果 task-16 一直挂在
    // in_progress + 保留 owner，Lead 只能人肉 release。它自己还在报告里写：
    //   「本队员按要求不查询任务板、不自证」。
    // 也就是说：**队员没做错，是描述骗了它。** 现在把职责边界写进模型看得到的地方。
    description: 'Submit the structured delivery report for your assignment: it records status/summary/evidence/acceptance/unresolved and delivers the report to the lead for you. A delivery without this report is treated as unfinished. IMPORTANT: this tool only DELIVERS the report - it does NOT close your team task. If you own a task, you must also call team_task_update action=complete (or release when blocked) or the task stays in_progress forever. ok=true means the report was generated AND delivered to the lead; ok=false means it was not delivered - follow the diagnostics and resend via send_message. The returned report field is only the header line plus your unresolved items, not the full text you just wrote - the lead already has that.',
    parameters: {
      status: {
        type: 'string',
        required: true,
        enum: ['completed', 'blocked', 'needs_decision'],
        description: 'completed = done and verified; blocked = hard obstacle (needs lead decision or missing condition); needs_decision = the task itself is ambiguous and guessing would be wrong.',
      },
      summary: { type: 'string', required: true, description: 'What you did or what happened, bounded (conclusions, not raw logs).' },
      task_id: {
        type: 'string',
        description: 'Optional. id of the team task this report closes out. Given, it is verified against your claimed tasks; omitted, it is auto-bound when exactly one of your in_progress tasks matches. The bound id is prepended to the report the lead sees.',
      },
      evidence: {
        type: 'array',
        items: { type: 'string' },
        description: 'Concrete evidence: real commands with their real output, file:line references, URLs. Required (non-empty) when status is completed.',
      },
      acceptance: { type: 'string', description: 'The acceptance command you ran with its real result (include test counts when it is a suite). "not run" is a valid honest answer — say why.' },
      unresolved: {
        type: 'array',
        items: { type: 'string' },
        description: 'Every requirement not yet satisfied, assumption not verified, or shortcut taken. Each item blocks acceptance — never hide one to look done. Research limitations and non-blocking observations are NOT unresolved items: put them in summary or evidence. When this array is non-empty, status must be blocked/needs_decision; completed with unresolved items is rejected.',
      },
      changed_files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Workspace-relative files you changed. Frozen acceptance files you had to touch must appear here AND be explained in unresolved.',
      },
      verdict: {
        type: 'object',
        additionalProperties: false,
        description: 'Optional quality verdict on a DELIVERED report (Verifier role). Independence is computed server-side from WHO submits it: if the submitter is the report author, the result is downgraded to self-claimed no matter which state you ask for. Omit it to just deliver your own report.',
        properties: {
          target: {
            type: 'string',
            description: 'Report author name or task id. Omit to judge your own latest report (which will be downgraded to self-claimed).',
          },
          state: {
            type: 'string',
            required: true,
            enum: ['accepted', 'rejected', 'needs-human'],
            description: 'accepted = you re-ran the evidence and it holds; rejected = it does not (reason required); needs-human = you cannot verify it (missing permission/environment).',
          },
          reason: { type: 'string', description: 'Required when state is rejected. One sentence the author can act on.' },
        },
      },
    },
    output: jsonOutput(REPORT_VALUE_SCHEMA),
    async execute(args, exec) {
      const caller = callingAgent(exec.agent, REPORT_TOOL_NAME);
      const name = callerName(agentTeams, caller);
      // ── 被拒快照（2026-12-14 第五轮真机 session-d710ceb7）────────────────────────
      // 「删掉未决项」与「解决了未决项」在文本上无法区分，唯一能比的是**上一次被拒时的内容**。
      // 所以在校验失败时把这次入参按作者名记下（进程内 Map，不落盘、不跨会话），
      // 下一次通过时用 unresolvedDropNote 给出显式诊断。校验判据本身一个字节都不变。
      const hadRejected = rejectedReports.get(name);
      let report;
      try {
        report = validateReport(args);
      } catch (error) {
        rejectedReports.set(name, {
          unresolved: Array.isArray(args?.unresolved) ? [...args.unresolved] : [],
          evidence: Array.isArray(args?.evidence) ? [...args.evidence] : [],
          acceptance: typeof args?.acceptance === 'string' ? args.acceptance : '',
        });
        if (rejectedReports.size > WAKE_COOLDOWN_CAP) {
          const oldest = rejectedReports.keys().next();
          if (oldest.done !== true) rejectedReports.delete(oldest.value);
        }
        throw error;
      }
      rejectedReports.delete(name);
      const diagnostics = [];
      const dropNote = unresolvedDropNote(hadRejected, report);
      if (dropNote !== undefined) diagnostics.push(dropNote);
      // ── Verifier 判定（2026-12-14 接线；函数 verdictReport 早就在 lib/runtime.js）─────
      // 两件事决定了它的位置：
      //   ① **形状校验必须在投递之前** —— 参数错（rejected 没给理由 / state 拼错）要立刻抛，
      //      不能让「报告已经发出去、verdict 却失败」，那会让模型以为整份报告都没成。
      //   ② **`by` 必须由服务端填** —— 模型自述的 by 不可信，独立性就建在这个字段上
      //      （lib/runtime.js 的 verdictReport：by 与报告作者同名 → 一律落 self-claimed）。
      const verdictInput = args.verdict;
      let verdictPlan;
      if (verdictInput !== undefined && verdictInput !== null) {
        if (typeof runtime?.verdictReport !== 'function') {
          diagnostics.push('runtime.verdictReport 不可用：本次 verdict 不会落账（报告本身照常投递）');
        } else {
          const state = typeof verdictInput.state === 'string' ? verdictInput.state.trim() : '';
          if (!['accepted', 'rejected', 'needs-human'].includes(state)) {
            throw new Error('report_result 的 verdict.state 只能是 accepted / rejected / needs-human（收到 ' + JSON.stringify(verdictInput.state) + '）');
          }
          const reason = typeof verdictInput.reason === 'string' ? verdictInput.reason.trim() : '';
          if (state === 'rejected' && reason === '') {
            throw new Error('report_result 的 verdict.state=rejected 必须带 reason（不给出理由的否决，对队员不可执行）');
          }
          verdictPlan = {
            // 省略 target = 判自己刚交的这份 → 必然 self-claimed（作者自证），这是设计而非缺陷。
            target: typeof verdictInput.target === 'string' && verdictInput.target.trim() !== ''
              ? verdictInput.target.trim()
              : name,
            state,
            reason,
          };
        }
      }
      // 任务坐标（2026-11-07 融入 dsh-agent-teams 的 source-task 机制）：报告与任务板
      // 「两账合一」的锚点——给了就校验归属，没给且名下恰一条 in_progress 就自动绑定。
      // 校验失败**不拦报告**（报告是交付本身），只如实记一条诊断。
      const tasks = safeTasks(agentTeams, caller);
      let taskId;
      const givenTaskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
      const mine = tasks.filter((task) => typeof task?.ownerName === 'string' && task.ownerName === name);
      if (givenTaskId !== '') {
        if (mine.some((task) => String(task.id) === givenTaskId)) taskId = givenTaskId;
        else diagnostics.push(`task_id "${givenTaskId}" 不在你名下：报告仍会投递，但不绑定任务板（用 team_task_list 核对 id，或先 claim）。`);
      } else {
        const open = mine.filter((task) => task?.status === 'in_progress');
        if (open.length === 1) taskId = String(open[0].id);
        else if (open.length > 1) diagnostics.push('你名下有多条 in_progress 且未给 task_id：本报告未绑定任务板坐标（下次带 task_id）。');
      }
      // 结构共享：正文与「发件人自己看的那段」由同一个 report 对象生成，不在字符串上二次解析。
      // 旧实现是 formatReport() 拼串 → reportHead(text) 再按行首关键字切回来，
      // 连着出过两次劫持事故（见 formatReportParts 的注释）。
      const { full: text, head: reportDigest } = formatReportParts(name, report, taskId);
      let entry;
      if (typeof runtime?.recordReport === 'function') {
        try {
          entry = runtime.recordReport(name, report, taskId);
        } catch (error) {
          diagnostics.push(`报告已生成，但写入插件记录失败（已吞掉异常本身）：${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        diagnostics.push('runtime.recordReport 不可用：报告没有进插件记录（仍会尝试投递给 Lead）');
      }
      let delivered = false;
      try {
        await teamApi.sendMessage({
          agentTeams: requireTeam(agentTeams, REPORT_TOOL_NAME),
          subagents: subagentsOf(agentTeams),
          caller,
          target: 'lead',
          content: [{ type: 'text', text }],
          signal: exec.signal,
        });
        delivered = true;
      } catch (error) {
        diagnostics.push(`把报告投递给 lead 失败：${error instanceof Error ? error.message : String(error)}。请改用 send_message({target:"lead"}) 把上面这份报告原文发过去。`);
      }
      // 投递结果**投递之后**才补写进记录（2026-10-05 审查 §1-⑤）：
      // 否则「投递失败」时插件记录里已经有一条报告，而 Lead 从未收到——
      // 面板与 Lead 邮箱是两套口径，必须在这里对齐。
      if (entry !== undefined && typeof runtime?.markReportDelivered === 'function') {
        try {
          runtime.markReportDelivered(entry, delivered);
        } catch (error) {
          diagnostics.push(`报告投递结果没能写进插件记录（已吞掉）：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      // 任务板对账（2026-10-14 现场 session-00001000）：7 个队员全部交了 completed 报告，
      // 而任务板 4 条从 14:13 创建到 18:54 会话结束一直是 pending —— 报告与任务板是两套口径，
      // 谁都没被要求对齐。放在投递**之后**：报告是交付本身，这条只是补账，绝不因为它失败而吞掉报告。
      //
      // ⚠️ 2026-11-15 第七轮：这条提示原来**只进 diagnostics 数组**，于是验收方连着几轮
      // 都判「report_result 不自动闭环，未修」—— 它的理由是「revision 停在 2，没变」。
      // 但实测那次返回里 diagnostics 明明白白写着
      //   「你 claim 的 task-19（当前 revision 2）还挂在 in_progress：逐条 team_task_update action=complete」
      // 是**它没读 diagnostics**。这不是它的错：diagnostics 在语义上是「附注」，
      // 而「你还欠一步收尾」是**必须做的动作**，两者不该放同一个字段。
      // 现在同时给一个顶层字段 `nextAction`：模型只要看返回值就不可能漏掉这一步。
      // 判定落账放在**投递之后**：报告是交付本身，判定是附注 —— 后者失败不该吞掉前者。
      let verdictOut;
      if (verdictPlan !== undefined) {
        const outcome = runtime.verdictReport(verdictPlan.target, {
          by: name,
          state: verdictPlan.state,
          reason: verdictPlan.reason,
        });
        if (outcome.ok === true) verdictOut = outcome.entry.verdict;
        else diagnostics.push('verdict 没有落账：' + String(outcome.error));
      }
      const followUps = reportBoardFollowUps(tasks, name, report.status, taskId);
      // ⚠️ 不再往 diagnostics 里也塞一份（2026-12-04 第九轮真机，builder-7 的返回值取证）──
      // 原来 followUps 会被推两遍：一遍进 diagnostics，一遍拼进 nextAction。
      // 真机实测：nextAction 与那条 diagnostics **逐字完全相同**（各 140 字符），
      // 同一条「你还欠一次 team_task_update」在一份返回值里出现两次 —— 纯重复 140 字符，
      // 而且会让模型以为是**两件事**（两处都在催，是不是有两个任务没收尾？）。
      // 语义上它们本来就该分家：diagnostics = 附注（可忽略），nextAction = 必须做的动作。
      // 同一条内容同时出现在两边，等于把「必须做」降级成「顺带提一句」。
      return {
        // ok 的语义 = 「报告已生成**且**已成功投递给 Lead」。投递失败时它是 false，
        // 与 delivered 一致；模型只看 ok 就不会误以为 Lead 收到了（2026-10-04 审查 P2-25）。
        ok: delivered,
        delivered,
        status: report.status,
        unresolved: report.unresolved,
        // ── report 只回**头行 + 未决项**，不再把整份报告原样回灌（2026-12-04 真机实测）──
        // 事实（session-0c11603e 的 builder 子会话）：4 次 report_result 的返回值里
        // report 字段共 6,922 字符，而**发件人自己刚写完这份内容** —— 它一个字都不需要再读。
        // 这些字符要进它的上下文，并且挤掉它真正需要的东西（同一会话另有一次 compaction）。
        // 保留头行与未决项：头行证明「投给了谁、绑了哪条任务」，未决项是它还要处理的动作。
        // 依据与「不许静默截断」不冲突：这里截的是**发件人自己写的内容**，不是别人的证据。
        report: reportDigest,
        diagnostics,
        // 顶层「你还没做完的那一步」。语义与 diagnostics **互斥**（不再重复出现）：
        // diagnostics = 附注（可忽略），nextAction = 必须做的动作（别忽略）。
        // 没有欠账时不写这个键（不让模型以为每一步都要接着做事）。
        ...(followUps.length === 0 ? {} : { nextAction: followUps.join(' ') }),
        ...(verdictOut === undefined ? {} : { verdict: verdictOut }),
      };
    },
  });

  // 队员拿到的是**子集**：spawn_teammate / interrupt_agent 是 Lead 专属，report_result 是队员专属。
  // 过滤放在最后，保证「名单外的工具连 schema 都不注册」，而不是注册了再靠权限拒绝——后者会把
  // 队员（或 Lead）的工具目录撑大、prompt 里还要解释它们为什么不能用。
  //
  // 注意：Lead 的目录里**不含** report_result：这里用 `!=` 显式把队员专属工具从「全部」里摘掉。
  // 这一点对缓存也重要：工具目录是提示词前缀的一部分，目录必须逐次请求完全一致。
  const memberOnly = new Set([REPORT_TOOL_NAME, ASK_LEAD_TOOL_NAME]);
  const allowedDefinitions = allowed === void 0
    ? definitions.filter((definition) => !memberOnly.has(definition.name))
    : definitions.filter((definition) => allowed.has(definition.name));
  const withReport = allowed !== void 0 && allowed.has(REPORT_TOOL_NAME) ? [...allowedDefinitions, reportDefinition] : allowedDefinitions;
  return withReport;
}

/**
 * 构建两个开关工具（注册在 **preset scope**，由 lib/preset.js 调用）。
 *
 * 注意：这两个工具**不再往会话里注入任何消息**（2026-10-01 18:26 现场）：
 * 以前开团成功后会用 `agent.followup(...)` 塞一句「团队已开启…」，而 `followup` 的语义是
 * `send(input, 'next-turn', true)`（`dsh-agent-loop/lib/index.js:806-808`）——消息进的是 Session 的
 * `next-turn` 收件箱，客户端的 **QueueDock 正是从那里读**，于是那句话**排队在用户的输入框上方**，
 * 用户还得手动点一次「插入」。而它本来就不必要：系统提示词与工具目录**每个 step 都会重新组装**
 * （`dsh-agent-loop/lib/index.js:907` 的 preStep → `systemPrompt.assemble()`，`:1063` 的
 * `buildRequest(..., assembly.tools, …)`），所以模型在本轮的下一个 step 就拿着新工具与新策略段了。
 *
 * 现在改为把一句**状态说明放进工具返回值**（`diagnostics`）：它随工具结果回到模型，
 * 不进收件箱、不出现在用户输入框、也不占对话气泡。
 *
 * @param options - {runtime}。runtime 需提供 enable / disable（enable: async，disable: 同步）。
 * @returns 两个 ToolDefinition。
 */
export function controlToolDefinitions({ runtime } = {}) {
  /** 列当前队员名（best effort；只用于给 Lead 一个确认清单）。 */
  function memberNames(hostCtx, agent) {
    const teams = hostCtx?.get?.('agentTeams');
    if (teams === undefined || typeof teams.listMembers !== 'function') return [];
    try {
      return (teams.listMembers(agent) ?? [])
        .filter((row) => row?.role === 'teammate' && typeof row?.name === 'string')
        .map((row) => row.name);
    } catch {
      return [];
    }
  }

  return [
    defineTool({
      name: 'enable_agent_team',
      description: 'Enable Agent Teams collaboration for this session: install the team tools and policy, then keep working as the Team Lead. Only the Lead may call this.',
      parameters: { note: { type: 'string', description: 'Optional extra intent from the user, e.g. "research only" or "review the plan first".' } },
      output: jsonOutput(CONTROL_VALUE_SCHEMA),
      async execute(args, exec) {
        const agent = callingAgent(exec.agent, 'enable_agent_team');
        if (runtime === undefined || typeof runtime.enable !== 'function') {
          return { ok: false, enabled: false, members: [], diagnostics: ['runtime.enable 不可用：本插件的 host 半未加载'] };
        }
        const hostCtx = resolveHostContext(exec);
        const result = await runtime.enable(hostCtx, agent, {
          source: 'tool',
          rawInput: typeof args.note === 'string' ? args.note : undefined,
        });
        const diagnostics = Array.isArray(result?.diagnostics) ? [...result.diagnostics] : [];
        if (result?.ok === true) {
          // 状态说明走工具返回值（模型看得到、用户不会被排队打断）。纪律在 PLAYBOOK 里，不在这里复述。
          diagnostics.push('团队已开启：队员卡与团队工具从下一个 step 起生效，按调度模式继续（先查事实 → 需要用户拍板的问题一次性列全并给推荐答案 → 计划与写域定好再派 builder）。');
        }
        // ⚠️ `enabled` 必须能反映"这一步之后团队是否真的开着"。
        // 原来直接抄 `result.enabled`，而它是 runtime 的**内部字段**，不是契约的一部分：
        // 只要某次返回漏了它（替身、旧宿主半、将来重构），模型就会看到
        // `{ok:true, enabled:false}` —— "成功了但没开" 这种自相矛盾的结论，
        // 于是它很可能重试一次 enable，或者干脆放弃。
        // 现在以 `ok` 为准（ok=true 就表示这一步之后团队是开着的），
        // 只有 ok=false 时才回落到 enabled（那可能是"已经是队员"这类 ok:false/enabled:true 的情形）。
        const ok = result?.ok === true;
        return {
          ok,
          enabled: ok ? true : result?.enabled === true,
          // 与 disable_agent_team 对称：区分「这次真的开了」与「本来就开着」（/team 幂等路径）。
          wasEnabled: result?.wasEnabled === true,
          members: memberNames(hostCtx, agent),
          diagnostics,
        };
      },
    }),
    defineTool({
      name: 'disable_agent_team',
      description: 'Disable Agent Teams collaboration for this session: uninstall the team tools. Only the Lead may call this.',
      parameters: {},
      output: jsonOutput(CONTROL_VALUE_SCHEMA),
      async execute(_args, exec) {
        const agent = callingAgent(exec.agent, 'disable_agent_team');
        if (runtime === undefined || typeof runtime.disable !== 'function') {
          return { ok: false, enabled: false, members: [], diagnostics: ['runtime.disable 不可用：本插件的 host 半未加载'] };
        }
        const result = await runtime.disable(resolveHostContext(exec), agent);
        const diagnostics = Array.isArray(result?.diagnostics) ? [...result.diagnostics] : [];
        if (result?.ok === true && result.wasEnabled === true) {
          // 同样只走工具返回值：告诉模型「工具面已经在下一个 step 卸掉」，纪律见 PLAYBOOK §2。
          diagnostics.push('团队已关闭：团队工具从下一个 step 起不再可用。不要再创建或指挥队员；已派出的队员产出仍可采纳，后续工作自己完成（需要并行查事实时用 subagent / subagent_fork）。');
          // ⚠️ 2026-11-15 真机（session-987dedcf seq 628）：关团之后，调度模式 preset 里那个
          // 官方 @deepseek-ai/dsh-tool-subagent-control 会**露出**它的同名四件套
          // （list_agents / wait_agent / send_message / interrupt_agent）。
          // 它们原本被本插件在更深的 agent 作用域遮蔽，卸载后就露出来了
          // （官方 render：dsh-tool-subagent-control/lib/index.js:62-65
          //   `${name} [${status}] — ${description}`，与团队的 JSON 数组格式完全不同）。
          // 后果是**同名不同义**：官方 list_agents 返回 {name,status,description}（没有 target，
          // 也不认队员名），官方 send_message 的目标参数叫 agent 而不是 target。
          // 实测那一轮模型调 list_agents 拿到的就是官方文本行格式，与团队开启时截然不同。
          //
          // ── 这是一个**已决定的取舍**，不是待修的缺陷（2026-11-15 用户拍板「保持现状」）──
          // 另一条路是「关团后仍把本插件那四个降级版留着」，能彻底消除歧义，
          // 但那样模型在关团后仍看得见 list_agents / send_message，与「团队已关闭」的语义相混。
          // 用户选择：**关团就断干净**（卸载本插件的四个，让官方那四个露出来），
          // 代价用这条返回值提示来补 —— 让模型知道字段变了，别按旧形状硬调。
          // 所以：**不要**把它"修"成一直留着。真要改，先改这条注释与 selftest 那条闸门。
          diagnostics.push('注意：团队关闭后，list_agents / send_message / wait_agent / interrupt_agent 这四个名字会变回**官方版本**，字段与参数名都不同（官方 list_agents 没有 target 字段，send_message 的目标参数叫 agent 不叫 target）。需要它们时用 /team 重新开团，或者改用 subagent / subagent_fork。');
        }
        // 关团时还没拆的队员（这一轮还在跑）。说清楚「关了 ≠ 它们已经不在了」，
        // 否则它们稍后交出的结果会被当成幽灵数据，或者它们稍后报错时被误判成插件坏了。
        const deferred = Array.isArray(result?.deferredTeardown)
          ? result.deferredTeardown.filter((id) => typeof id === 'string' && id !== '')
          : [];
        if (deferred.length > 0) {
          diagnostics.push(`这 ${String(deferred.length)} 名队员这一轮还在跑，所以没有立刻拆它们的团队注册（拆掉执行器会让在途那一轮直接以 error 收尾）：${deferred.join('、')}。它们这一轮跑完后会自动拆干净；这期间不要再指望它们的团队工具，但它们交出的产出仍然有效。`);
        }
        return {
          ok: result?.ok === true,
          enabled: false,
          // 只有 wasEnabled 能区分「这次真的关了」与「本来就关着」。
          // 契约见 INTERFACES §3，真值来源是 runtime.disable 的返回值。
          wasEnabled: result?.wasEnabled === true,
          members: [],
          diagnostics,
          ...(deferred.length === 0 ? {} : { deferredTeardown: deferred }),
        };
      },
    }),
  ];
}

/**
 * 两个开关工具注册在 preset scope，但 runtime.enable/disable 需要宿主 ctx 才能取服务。
 * 工具执行时 `exec` 上没有宿主 ctx，所以退化用 `exec.agent.ctx`（agent scope 同样能 `ctx.get(...)`
 * 到 agentTeams/llm/agents —— Cordis 的服务容器对任意作用域 ctx 都可见），并优先使用 exec.ctx（若存在）。
 */
function resolveHostContext(exec) {
  if (exec !== undefined && exec !== null && exec.ctx !== undefined && exec.ctx !== null) return exec.ctx;
  return exec?.agent?.ctx;
}

/** rc.2 形状（域服务自己就有 spawnTeammate）？否则按 rc.3 走 ctx.subagents。 */
function hasAgentTeamsSpawn(agentTeams) {
  return typeof agentTeams?.spawnTeammate === 'function';
}
