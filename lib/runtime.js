// 调度模式智能体团队 —— host 侧共享单例（runtime）
//
// 本模块是**唯一持有可变状态**的地方：配置（<dshHome>/dispatch-agent-team.json）、
// 「哪些 Lead 开启了团队」、以及每个 agent 作用域上已注册的提示词段/工具/模型覆盖的
// disposer 账本。`lib/index.js`（宿主入口）与 `lib/preset.js`（preset 入口）都 import 它；
// 两者解析到同一文件 URL，Node ESM 模块缓存保证是同一实例。
//
// 只依赖 node 内置 + 本包内的 roster.js / playbook.js / tools.js。
// 本模块**不** import 任何 @deepseek-ai/* 包（模型目录等能力一律走 ctx.get(name) 取活体服务）。
//
// 关键活体 API 证据（行号取自 0.1.7-rc.2 解包源码快照；2026-09-28 桌面端升到 0.2.0-rc.1 后
// 已用 tools/drift-check.cjs 对着新 app.asar 逐条复核，全部未变，见 INTERFACES 勘误表第 21-24 条）：
//   * ctx.get(name)                       —— 取可选服务：dsh-subagent/lib/index.js:472 等
//   * ctx.agents.list()                   —— dsh-agent/lib/index.js:612
//   * ctx.agents.isOwnedBy(id, owner)     —— dsh-agent/lib/index.js:605（本模块未用，改用 membership.root）
//   * agent.id / agent.ctx / agent.session—— dsh-agent-loop/lib/index.js:749/757/779
//   * agent.followup(input)               —— dsh-agent-loop/lib/index.js:806
//   * agent/request waterfall payload      —— dsh-agent/lib/index.js:243-246（注入 agent 字段）+ :268
//   * agent/request 分发点                 —— dsh-agent-loop/lib/index.js:1179（prepareRequest 内；:1164-1168 只是同一函数开头的 route 种子）
//   * 监听器写法蓝本                       —— dsh-agent/lib/types/model-selection.js:61-75
//   * systemPrompt.section({name,order,text}) —— dsh-system-prompt/lib/index.js:240-243
//   * tools.register(definition)           —— dsh-tools/lib/index.js:2878-2886
//   * ctx.effect(fn, label)                —— dsh-agent/lib/index.js:490
//   * ctx.on('agent/created'|'agent/disposed') —— 官方 dsh-experimental-tool-agent-team/lib/index.js:544-550
//   * ctx.llm.listProviders/listModels/resolveModelInfo —— dsh-llm/lib/index.js:1899/2073/2098
//   * LlmProviderInfo/LlmModelInfo/LlmResolvedModelInfo —— dsh-llm/lib/typert.host.js:385/377/393
//   * ctx.settings.prepareDocument()       —— dsh-settings/lib/index.js:406-408；服务名 "settings" :330
//   * agentTeams 服务与方法                —— dsh-experimental-agent-team/lib/index.js:1704("agentTeams")/1747/1755/1764/1836
//   * tools.restrict({allow,deny})         —— dsh-tools/lib/index.js:2790(0.1.5)/:2895(0.1.7-rc.2)；语义见 view() 的
//     「A restriction filters what a scope inherits … and never what its OWN layer registers」，
//     未知名字抛 `names unknown global tool`。官方同型用法：dsh-subagent/lib/index.js:522
//     （applyChildComposition 里的 `childCtx.tools.restrict(composition.toolFilter)`）。

import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { existsSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import {
  CONFIG_FILENAME,
  LEAD_TEAM_TOOL_NAMES,
  MEMBER_PERSONA_ORDER,
  MEMBER_PERSONA_PIN,
  MEMBER_PERSONA_SECTION,
  MEMBER_TEAM_TOOL_NAMES,
  TEAMMATE_PRESET_IDS,
  TEAMMATE_SECTION_MUTES,
  TEAMMATE_TOOL_DENY,
  AUTO_WAKE_MAX,
  defaultConfig,
  deriveRole,
  isRetriableTurnEnd,
  autoWakeMode,
  memberProfile,
  resolveMemberRoute,
  resolveRolePreset,
  roleBatchOn,
  resolveRoleRoute,
  sanitizeConfig,
} from './roster.js';
import { LEAD_MARKER, TEAMMATE_CARD, TEAMMATE_MARKER, TEAM_POLICY, wakeInstruction } from './playbook.js';
import { createKeepalive } from './cache.js';
import { clipText, errorText } from './text-clip.js';
import { teamToolDefinitions } from './tools.js';
import { createAuditLog, AUDIT_FILENAME, auditWriteFailuresCount } from './audit.js';
import {
  collectGraph,
  detailOf,
  extractQuestions,
  readConversationTail,
  readSessionEvents,
  readSessionHeader,
} from './graph.js';
import { linkOpsForMember } from './ops-adapter.js';
import { listMemberRows as listMemberRowsShared } from './member-rows.js';
// 双代宿主的团队 API 兼容层（rc.2 ⇄ rc.3）。runtime 只用它的 setEnabled 同步与 waitForChange。
import * as teamApi from './team-api.js';
import { frozenGuardReason } from './frozen-guard.js';
import {
  isEnabledSession,
  markDisabled,
  markEnabled,
  sessionMemoryStats,
  touchSession,
} from './resume.js';

/** 团队协作策略段的排序值。取 600 = 官方 TEAM_POLICY 槽位（dsh-system-prompt/lib/index.js:14）。
 *  官方那段由 `lib/preset.js` 在调度模式的 preset 作用域里用**同名空段**遮蔽（见那里的长注释），
 *  本插件的策略段则接在同一个槽位上，所以两边共用这一个常量。 */
export const TEAM_POLICY_ORDER = 600;
/** 队员卡段的排序值。与策略段同区（600）：先读策略，紧接着读「你是队员、请跳过 Lead 编排章节」。 */
const TEAMMATE_CARD_ORDER = 600;
/** 被清空的段用一个固定 order 兜底（`getSectionOrder` 拿不到官方槽位时用）。 */
const MUTE_FALLBACK_ORDER = 2600;
/** preset 层 Lead 方法论段的段名；队员作用域里注册同名空段以尽力遮蔽它。 */
const PLAYBOOK_SECTION = 'dispatch:playbook';
/** 官方 agent-team bundle 的 fresh/fork 子代理 provider（官方默认值，tool-agent-team/lib/index.js:17-18）。 */
const FRESH_PROVIDER = 'spawn';
const FORK_PROVIDER = 'fork';
/**
 * 诊断环上限，防止长会话里无限增长。
 * 导出它只为一件事：`tools/integration-test.cjs` 里「回执在不在」的断言必须区分
 * 「从没记过」与「记过但被环形缓冲挤掉」（push 只留最后 CAP 条，见下面 push 的实现）。
 * 不导出的话那条门只能写成「一定在」，多装几名队员就会假失败。
 */
export const DIAGNOSTIC_CAP = 50;

/**
 * 模块级共享状态。
 * - config / configStat：最近一次成功读到的配置与它的 (mtimeMs,size) 指纹。
 * - roots：已开启团队的 Lead agent id 集合。
 * - installed：agentId -> {ownerId, role, disposers[], diagnostics[]}，所有我们注册进 agent 作用域的东西。
 * - watch：宿主 ctx 上的 agent 生命周期订阅（幂等，只注册一次）。
 */
const state = {
  config: defaultConfig(),
  configPath: undefined,
  home: undefined,
  /**
   * append-only 决策台账（lib/audit.js）。**懒创建**：第一次真正要写时才定位目录，
   * 因为 dshHome 是异步算出来的（resolveDshHome），而 recordDiagnostic 是同步热路径。
   * undefined = 还没创建；null = 创建失败（不要再重试，只记一次）。
   */
  audit: undefined,
  configStat: undefined,
  loaded: false,
  loadPromise: undefined,
  roots: new Set(),
  installed: new Map(),
  watch: undefined,
  /** 故障通道：真的出错了才写这里（配置坏掉、注入失败…）。页面只对这条通道报红色告警。 */
  diagnostics: [],
  /** 信息通道：正常事实（DSH 主目录、配置文件路径、控制面注册成功）。页面用中性样式展示。 */
  notes: [],
  /** 最近一次 `ctx.get('agentTeams')` 的观察结果：undefined = 还没观察过（status 里报 null）。 */
  domainAvailable: undefined,
  /**
   * 最近一次见到的宿主 ctx（只为 rc.3 兼容层取 `ctx.subagents` 用）。
   *
   * 为什么需要：rc.3 删掉了 `agentTeams.tryMembership/listMembers`，成员关系改由
   * `ctx.subagents.rootOf` / `listDescendants` 表达。而本模块里一堆辅助函数
   * （safeMembership / takenNames / listMemberRows…）只拿得到 `agentTeams`，
   * 拿不到 ctx。把 ctx 记在这里，让它们能在 rc.3 下继续工作，签名不用全改。
   */
  hostCtx: undefined,
  /**
   * rc.3 专用：最近一次异步刷新的「在跑队员数」。
   *
   * 为什么需要：保活的 `waitersOf()` 是**同步**契约，而 rc.3 的成员枚举
   * （`ctx.subagents.listDescendants`）是 async。用一个缓存值兜住：
   * 保活只拿它判断「要不要 ping」，晚一拍不影响判定。
   * rc.2 走同步的 `listMembers`，根本不会读这个字段。
   */
  memberCountCache: undefined,
  /** 保活观察器（llm/stream）的 disposer 账本：插件卸载时由 lib/index.js 回卷。 */
  keepaliveDisposers: [],
  /** 本进程内按会话记忆恢复过几次团队（排查用；恢复细节见 lib/resume.js）。 */
  sessionsRestored: 0,
  /**
   * 当前**有 turn 在跑**的 agent id（turn/start 进、turn/end 出）。
   *
   * ── 为什么必须有它（2026-11-15 第六轮真机 session-987dedcf，P0）──────────────
   * 第六轮 Lead 在两名队员正跑着的时候调了 `disable_agent_team`。随后那两名队员
   * **当场死掉**，会话日志（子会话 seq 29/31、seq 27/29）给出的原因是：
   *   turn/end {"kind":"error","error":{"message":"The selected tool executor is
   *   unavailable. Load an executor in this composition before running the agent."}}
   * 时间线对得上：Lead 的 disable 在 1794751416732，两名队员的 turn/end 分别在
   * 1794751416938 / 1794751416969 —— **晚 206~237 ms**。
   *
   * 根因（源码事实，不是推测）：
   *   * `disable()` 对每名队员调 `disposeInstalled()`，而它的 disposer 账本里有一条
   *     `fork?.dispose?.()`（本文件 declareMemberMode 注册，注释见 :1624-1627），
 *     挂的就是这名队员作用域上的工具 root registry / executor 插件；
   *   * executor 一旦从作用域里卸掉，`ToolsService.selectExecutor(scope)`
   *     沿 scopeChainOf 找不到任何 record，于是 `record?.executor` 是 undefined，
   *     直接抛 ToolExecutorUnavailableError（asar 实读 dsh-tools 的
   *     `selectExecutor`：`if (executor === void 0) throw new ToolExecutorUnavailableError()`）。
   *   * 而这时队员的那一轮**已经在装配**，模型手里已有工具清单 —— 卸掉执行器等于
   *     把脚下地板抽走。它连一条 tool/result 都拿不到，只剩一句 interrupted。
   *
   * 所以：**正在跑的队员不能立刻拆**。等它这一轮跑完（turn/end）再拆 —— 结果是
   * 「关团断干净」的同一个终态，只是不把在途工作弄死。
   */
  running: new Set(),
  /**
   * 因为「这一轮还没跑完」而推迟拆装的队员 agent id（turn/end 时再 disposeInstalled）。
   * 语义：团队已经关了（roots 已删、不会再派新活），只是**不打断在途的那一轮**。
   */
  deferred: new Set(),
};

/**
 * **显式** spawn 参数的两个钉子（队员名 → 值）：只有 `spawn_teammate` 的**工具调用参数**里
 * 明确写了 provider/model（或 reasoning_effort）才进这里。
 *
 * 为什么必须与「角色配置」分开：角色配置是**用户随时会改**的东西（面板上改模型、或改回「跟随 Lead」），
 * 每次请求都要重读（`resolveMemberRoute(explicit, resolveRoleRoute(peekConfig(), role), effortPin)`）。
 * 曾经把角色配置解析出来的路由也钉进 `spawnRoutes` —— 结果「跟随 Lead」永远不生效，队员一直跑旧模型
 * （用户 2026-10-01 报的 bug，证据见 MAINTAINER-NOTES.md §8.12）。
 */
const spawnRoutes = new Map();
/** 本次 spawn 显式给的思考强度（可以与模型无关地单独存在）。 */
const spawnEfforts = new Map();

/**
 * 每名队员**最近一次请求实际用上的路由**（agent id → {provider, model, reasoningEffort?}）。
 *
 * 为什么必须有它（2026-10-16 真机 session-00001005 抓出来的 P1）：官方 listMembers 的 model
 * 取 `live?.options.model ?? root.options.model`（dsh-experimental-agent-team/lib/index.js:698、:449），
 * 而 `agent.options.model` 是**继承自父会话**的那份 —— 本包的角色路由覆盖发生在 agent/request
 * 拦截器里（installRouteOverride），**不会**回写 options.model。于是 Lead 问「scout-qa 在用什么模型」，
 * list_agents 答 model-a（= Lead 自己的模型），而它的每一次真实请求都是
 * provider-b/model-b（实测：两名队员 descriptor/header.config=model-a，request/header 的
 * header.config 与 request/context 全是 provider-b/model-b）。这是**报错数据**，不是显示滞后：
 * 前端画布通常是对的（lib/graph.js:536 的节点 model 取 s.model ?? meta?.model，s.model 来自
 * 该队员日志里的 request/context / model/selection），但当那些事件读不到时它会退到 meta ——
 * 也就是同一个错来源。本轮修的是 Lead 的 list_agents 这一面。
 *
 * 只记「真的写进请求对象里的那份」：route 解析出来但没被采用的（比如模型不支持该档位就不写 effort）
 * 一律不记 —— 宁缺毋滥，缺了显示退回官方那份（继承模型），错了显示就是骗人。
 */
const appliedRoutes = new Map();

/** 已确认「该模型广告了哪些思考档位」的缓存：`provider\u0000model` → Set<effortId>；失败不进缓存。 */
const advertisedEfforts = new Map();

/**
 * 上一轮 turn 因输出上限结束的队员（agentId → true）。
 * 来源是官方 turn/end 事件：dsh-agent-loop/lib/index.js:1151 产生 max-tokens、
 * :979 在 turn 内聚合、:1027-1030 以 append("turn/end", { turn, reason }) 落进会话日志；
 * 事件本身经宿主 ctx 的 session/event 广播拿到（dsh-scope/lib/invariant.js:26 把 session/event
 * 标为 null = 不按 agent 过滤；官方 agent-team 自己就这么监听：dsh-experimental-agent-team/lib/index.js:1720-1722）。
 * 用途：list_agents 给 Lead 一行固定诊断，把 wake_teammate 的触发从「猜」变成「看标志」
 * （2026-10-04 审查 §8 建议 A）。每个队员的**最近一次** turn/end 覆盖这条记录，不累积。
 */
const truncatedMembers = new Set();

/**
 * 队员的**最近一条** llm/retry 记录（agentId → 一行可读摘要）。
 *
 * 为什么需要它（2026-10-05 审查 §1-⑥）：宿主**本来就在自动退避**
 * （dsh-llm/lib/index.js 的 DEFAULT_MAX_RETRIES=5 / initialDelayMs=500 / maxDelayMs=1e4 /
 * jitterRatio=.1，可重试码集合含 RATE_LIMIT）；而这条路此前在插件里**整个被丢掉**
 * （session/event 监听器第一行就是 `if (event.type !== 'turn/end') return;`，全仓 grep llm/retry 零命中）。
 * 后果：队员被 429 打死后，表现是「看起来只是停下来了」，与「干完了忘了交报告」
 * 「撞了输出上限」在状态面上**不可区分**；唯一区分手段是 Lead 去读队员正文。
 *
 * 观测口径（只报事实，不推断）：记 provider / 第几次重试 / 等待多久 / 失败码。
 * 事件形状依据装机 0.2.0-rc.2 的 dsh-llm-retry/lib/index.js:116-150：
 * `agent.session.append("llm/retry", {retryId, turn, step, provider, mode, policyKey, retry,
 * maxRetries, delayMs, failure})` —— maxRetries 只在 mode==='normal' 时才带。
 * 每个队员的**最近一次**覆盖这条记录，不累积（同 truncatedMembers 的手法）。
 */
const retriedMembers = new Map();

/**
 * 每名队员**最近一次** turn 是怎么结束的（agentId → {kind, message?}）。
 *
 * ── 为什么必须有它（2026-11-15 第六轮真机 session-987dedcf）──────────────
 * 第六轮里两个队员死掉之后，Lead 的 `list_agents` 只看到 `status:"inactive"` ——
 * 与「正常干完、等验收」**完全一样**。它自己在报告里写：
 *   「它把这当成'队员还没交付'，而不是'队员已经不在了'。这两种情况需要不同处理，
 *     但插件分不清。」
 * 而真相是清楚的：这两个队员的 turn/end 是
 *   `{"kind":"error","error":{"message":"The selected tool executor is unavailable. …"}}`
 * （子会话日志 seq 31 / seq 29，紧随 Lead 的 disable 之后 230 ms）。
 *
 * 也就是说：**「以错误结束」这个事实在会话日志里一直有，是我们没记。**
 * noteTurnEndReason 原来只认 `max-tokens`，其它 kind 一律 `truncatedMembers.delete()`
 * —— 错误被当成「正常收尾」，信息在那一步被丢掉。
 *
 * 口径与 truncatedMembers 一致：每个队员只留最近一条，不累积。
 */
const lastTurnEnds = new Map();

/**
 * 自动唤醒的**次数账本**（agentId → {count, at}）。
 *
 * ── 为什么必须有它（2026-12-07 第九轮）────────────────────────────────────────
 * 用户要求「优先让 Lead 唤醒」，而唤醒的代价是**一整轮 turn**。可重试错误若连续复现
 * （模型真的写不出合法参数的 JSON），无上限的自动唤醒就是一台烧钱机。
 * 所以按「每名队员 / 每次失败周期」计数，到 AUTO_WAKE_MAX 就停手降级为提示。
 *
 * 归零时机：这名队员**下一次正常收尾**（completed / max-tokens）或**换了一种失败**
 * —— 见 noteTurnEndReason。按 agent id 存、id 永不复用，不泄漏。
 */
const autoWakeAttempts = new Map();

/**
 * 每名队员**最近一次活动**的时间戳（agentId → 毫秒）。
 *
 * ── 为什么必须有它（2026-11-19 真机 session-9677126a，用户投诉）───────────────
 * 用户原话：「为什么要中断那个智能体？？？你不要乱搞啊！！！」
 * 现场（Lead 自己的 reasoning 原文，seq 563 / 568）：
 *   「frontier-auditor 还在跑。我应该检查一下它是否完成」
 *   「The frontier auditor is still running. Let me interrupt it since it's been
 *     running a very long time — it may be stuck.」
 *   「前沿审查已停止（长时间无产出，事实已足够）。」
 * 而那个队员的真实状态（它自己的子会话日志）：
 *   * 存活 **1266 秒**、**96 次工具调用** / 97 个 step，平均每个 step 一次调用 —— **一直在干活**；
 *   * 死前最后几秒还在读 asar、比对 preset 配置，并**真的找到了** PLAN 里的缺陷
 *     （modelSelectionSettings 是陈旧键、48 个 checker 只有 12 个收位置参数等等）；
 *   * turn/end = {"kind":"aborted","reason":{"kind":"parent"}} —— 是 Lead 掐掉的。
 *
 * 根因不是模型判断力差，是**插件没给它任何判据**：
 *   * wait_agent 等的是 **Lead 自己的收件箱**（lib/team-api.js 的 waitForInbox）；
 *     队员闷头干活时**不会**往 Lead 收件箱塞任何东西，于是 Lead 每次都只拿到
 *     `{"timedOut":true}`。一个正在高速干活的队员与一个真卡死的队员，
 *     在 Lead 眼里的信息量**完全相同**。
 *   * 连查两次（seq 518/533/565 的 list_agents）也只看到 `status:"running"`，
 *     没有任何「它多久没动了」的维度。
 *   于是「跑了很久」成了唯一可见的信号，而「很久」被合理地读成「可能卡了」。
 *
 * 口径：只记**事实**（最近一次活动发生在什么时候），不推断「它是否卡住」。
 * 由调用方（wait_agent / list_agents 的提示文案）把时间差翻译成人话。
 * 每个队员只留最近一条，不累积；按 agent id 存、id 永不复用，不泄漏。
 */
const lastActivity = new Map();

/** 保留重试摘要里的字段上限（防一条畸形事件把状态文件撑大）。 */
const RETRY_FIELD_LIMIT = 120;

/** 保留 turn/end 错误信息的字段上限（同上）。官方错误文本很短，给 160 足够。 */
const TURN_ERROR_LIMIT = 160;

/**
 * 保留 turn/end `reason.error.code` 的字段上限（2026-12-07 第八轮）。
 * 错误码是短标识符（真机实测最长 `TOOL_ARGS_INVALID`），64 足够且能挡住畸形事件。
 */
const TURN_ERROR_CODE_LIMIT = 64;

/** 已经说过一次的能力缺口（同一句话不重复刷状态文件/日志）。 */
const capabilityNotes = new Set();

/**
 * 记录一条队员的 llm/retry（由 session/event 监听器调用）。永不抛错。
 * @param agentId - 会话/agent id。
 * @param data - 事件的 data 字段。
 */
export function noteRetryEvent(agentId, data) {
  if (typeof agentId !== 'string' || agentId === '') return;
  const failure = data?.failure ?? void 0;
  const code = typeof failure?.code === 'string' && failure.code !== '' ? failure.code : (typeof failure?.name === 'string' ? failure.name : '未知失败码');
  const retry = Number.isFinite(data?.retry) ? data.retry : void 0;
  const maxRetries = Number.isFinite(data?.maxRetries) ? data.maxRetries : void 0;
  const delayMs = Number.isFinite(data?.delayMs) ? data.delayMs : void 0;
  const provider = typeof data?.provider === 'string' ? clipText(data.provider, RETRY_FIELD_LIMIT) : '';
  const parts = [`失败码 ${clipText(code, RETRY_FIELD_LIMIT)}`];
  if (provider !== '') parts.push(`线路 ${provider}`);
  if (retry !== void 0) parts.push(maxRetries === void 0 ? `第 ${retry} 次重试` : `第 ${retry}/${maxRetries} 次重试`);
  if (delayMs !== void 0) parts.push(`等 ${Math.round(delayMs)}ms`);
  retriedMembers.set(agentId, parts.join(' · '));
}

/**
 * 清掉某个队员的重试记录（新一轮开始时调用）。
 * @param agentId - 会话/agent id。
 */
export function clearRetryEvent(agentId) {
  if (typeof agentId !== 'string' || agentId === '') return;
  retriedMembers.delete(agentId);
}

/** 读重试记录（list_agents 标注用）：agentId → 最近一次的重试摘要。 */
export function retriedMemberIds() {
  return new Map(retriedMembers);
}

/**
 * 读「最近一次 turn 以错误结束」的账本（agentId → {kind:'error', message?}）。
 * list_agents 用它把「已经死了」与「干完了在等验收」分开。
 * @returns 新的 Map，调用方改不到内部账本。
 */
export function failedMemberIds() {
  return new Map(lastTurnEnds);
}

/**
 * 记一条队员活动（session/event 监听器的**唯一**写入点，测试也走这里）。
 *
 * 活动 = 这名队员的会话里**追加了任何事件**。这个口径是故意的：
 *   * 比「有工具调用」宽 —— 纯推理（reasoning 很长的模型）也算活着；
 *   * 比「有 turn」细 —— turn 可以跑 20 分钟，光看 turn 分不出里面是否还在推进。
 * 真机依据见 lastActivity 的注释（1266 秒里 96 次调用，全程都有事件）。
 *
 * @param agentId - 会话/agent id。
 * @param at - 事件时间戳（毫秒）；非有限数时用当前时间（不因为一个坏时间戳丢掉整条记录）。
 */
export function noteMemberActivity(agentId, at) {
  if (typeof agentId !== 'string' || agentId === '') return;
  const stamp = Number.isFinite(at) ? at : Date.now();
  const previous = lastActivity.get(agentId);
  // 只前进不后退：会话事件是顺序追加的，但**多个会话**（含恢复/并发）可能乱序到达。
  if (previous !== undefined && stamp < previous) return;
  lastActivity.set(agentId, stamp);
}

/**
 * 某队员距上一次活动过了多久（毫秒）。
 * @param agentId - 会话/agent id。
 * @param now - 参考时刻（默认当前时间；测试可注入）。
 * @returns 毫秒差；**没有记录**时 undefined（不是 0 —— 「不知道」和「刚动过」必须分开）。
 */
export function memberIdleMs(agentId, now) {
  const stamp = lastActivity.get(agentId);
  if (stamp === undefined) return undefined;
  const reference = Number.isFinite(now) ? now : Date.now();
  const delta = reference - stamp;
  return delta < 0 ? 0 : delta;
}

/** 进度账本快照（agentId → 最近活动时间戳）；没记到就不在表里。 */
export function memberActivity() {
  return new Map(lastActivity);
}

/**
 * 状态文件刷新钩子（由 lib/index.js 在宿主半 apply 时注册，卸载时清掉）。
 * runtime 不能自己写状态文件（那需要 host ctx 与 writeStatusFile），所以反向调用宿主半注册的回调；
 * 没注册时是空操作。用途见 refreshStatusFile()。
 */
let statusRefresh;

/**
 * 把任意异常变成可读字符串；本模块不允许吞掉错误，只允许把它变成诊断。
 *
 * 统一走 lib/text-clip.js 的 errorText：旧写法 `String(error.message ?? error)`
 * 在「抛的是结构化对象」时渲染成 **`[object Object]`**（官方 TeamError 带稳定 code），
 * 而 null-prototype 对象会**再抛一次**把报错点打挂。errorText 永不抛（见其注释）。
 */
function messageOf(error) {
  return errorText(error);
}

/**
 * 往一条通道里压一条记录（带上限，防止长会话里无限增长）。
 *
 * **相邻同文本去重**（2026-10-04 审查 P2-12）：本机实测 op=get 返回的 notes 里，
 * 「调度模式控制面已注册…」与「已在本 preset 遮蔽官方 team:policy 段…」各出现两次，
 * 而 diagnostics 为空。成因未完全定位，但已排除「preset 子树按会话重跑」这一种：
 * 官方 dsh-agent-preset-registry 里 mountPreset 只在 activate() 调一次（:262 定义、:534 唯一调用），
 * bind/join（:661-686）只把 agent scope 挂到共享 generation 上，collect（:569-573）只销毁
 * retired 且 users===0 的 generation——所以逐会话绑定不会重新 apply 子树。
 * 无论重复来自哪一种挂载路径，同一条事实被记 N 遍都不该原样堆进通道。
 * 只去**相邻**重复而不是全局去重：两条之间只要夹了别的内容（例如「DSH 主目录」行）
 * 就仍算两条独立事实，不能压掉。
 * @param ring - state.diagnostics 或 state.notes。
 * @param message - 任意可读文本。
 */
function push(ring, message) {
  const text = String(message);
  if (ring.length > 0 && ring[ring.length - 1] === text) return;
  ring.push(text);
  if (ring.length > DIAGNOSTIC_CAP) ring.splice(0, ring.length - DIAGNOSTIC_CAP);
}

/**
 * 记一条**故障**诊断，供 status()/返回值/HTTP 路由展示。
 *
 * 注意：只记真的出问题的事：这条通道直接渲染成页面上的红色告警（client.js 的 diagnosticsTitle
 * 写的是「配置文件可能有问题」）。把「一切正常」的事实写进来，用户就会在**没有任何问题**的时候
 * 一直看到一条红色警告 —— 2026-09-28 的截图就是这么来的。
 * @param message - 任意可读文本。
 */
function recordDiagnostic(message) {
  push(state.diagnostics, message);
  // 决策台账：故障通道是「当时哪里坏了」的唯一凭据，必须留得比 50 条环形缓冲久。
  // 这里**不记 notes**（40+ 处高频、绝大多数是注册回执），只记故障。
  //
  // ⚠️ 必须去重（2026-12-04 真机台账实测抓到的真问题）：
  // 第一版无条件 appendAudit，于是 `liveAgents` 那条「ctx.agents 不可用」在**一个会话里
  // 写了 138 次**（台账实际内容：138x 同一条消息）—— 它在队员创建热路径上被反复触发，
  // 每次都做一次 appendFileSync。这不是「多记了几条日志」，是**热路径上的磁盘 I/O**。
  // 现在按消息文本在**进程内**去重：同一条诊断只落盘一次，重复次数只进内存计数。
  // 为什么用「整条消息」而不是「前 N 字符」：消息里带具体参数时它们是不同的故障，
  // 压掉会丢信息；完全相同的文本才是真正的重复。
  appendAuditOnce('diagnostic', String(message));
}

/**
 * 取（或懒创建）决策台账句柄。**永不抛**：建不出来就返回 null 并只记一次。
 *
 * 为什么懒创建：`dshHome` 由 `resolveDshHome` 异步算出，而 recordDiagnostic 是同步热路径。
 * 首次调用时若 home 还没定位好，就先不建；等 `loadConfig` 定位完 home 之后第一批调用
 * 自然就建起来了。建失败（权限/磁盘）记为 null，**不再重试**，避免每次记诊断都撞一次 IO。
 * @returns {object|null}
 */
function auditLog() {
  if (state.audit === null) return null;
  if (state.audit !== undefined) return state.audit;
  // ── 目录选择：**显式 DSH_HOME 优先**（2026-12-04 探针实测抓到的陷阱）──────────────
  // locateDshHome 的候选顺序里，「<candidate>/profiles 确实存在」这条启发式**排在**
  // 显式 DSH_HOME 之前判断的结果更靠前 —— 于是：
  //   探针把 DSH_HOME 设成临时目录 → 该目录没有 profiles/ → 启发式跳过它 →
  //   state.home 落到 ~/.dsh → **台账写进了用户真实主目录**（探针实测：
  //   path = <用户主目录>/.dsh/dispatch-agent-team-audit.jsonl，而 DSH_HOME 是临时目录）。
  // 对配置文件那条路径这是既有的、被测试覆盖的行为（不动它，风险太大）；
  // 但台账是**旁路观测**，尊重显式环境变量是更安全的默认：显式说了在哪，就写在哪。
  // 这也直接消除了「跑一次测试在用户真实目录留一条台账」这类污染。
  const envHome = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  const dir = envHome !== '' ? path.resolve(envHome) : state.home;
  if (typeof dir !== 'string' || dir === '') return null;
  try {
    state.audit = createAuditLog({ dir, maxMB: 5 });
    return state.audit;
  } catch {
    state.audit = null;
    return null;
  }
}

/**
 * 记一条决策台账。**永不抛、永不阻塞**：写不进去由 lib/audit.js 计数，调用方无感。
 * @param {string} event - 见 lib/audit.js 的 AUDIT_EVENTS 白名单。
 * @param {object} [fields] - 短标量字段。
 */
function appendAudit(event, fields) {
  try {
    const log = auditLog();
    if (log === null) return;
    log.append(event, fields);
  } catch {
    /* 台账是旁路观测：它自己坏掉绝不能影响主流程 */
  }
}

/**
 * 从别的模块记一条决策台账（lib/index.js 的配置冲突、lib/tools.js 的派活/任务板拒绝都走这里）。
 * **永不抛**：台账是旁路观测，调用方不该因为它失败而改变行为。
 * @param {string} event - 必须在 lib/audit.js 的 AUDIT_EVENTS 白名单里。
 * @param {object} [fields] - 短标量字段（不要放正文）。
 */
export function recordAudit(event, fields) {
  appendAudit(event, fields);
}

/**
 * 已落盘的诊断文本集合（进程内去重）。
 *
 * 为什么必须有界：诊断文本可能带具体路径/参数，长时间运行的进程里会无限增长。
 * 上限取 500 —— 远超任何一次会话里「不同的真实故障」数量，又不至于泄漏。
 * 超限时清空重建（而不是逐个淘汰）：它只影响「要不要再写一次盘」，清空只会多写几条，
 * 不会丢任何已经落盘的记录。
 */
const auditedDiagnostics = new Set();
const AUDITED_DIAGNOSTIC_CAP = 500;

/**
 * 「这条诊断要不要落盘」的**纯判据**（拆出来是为了能真跑测试）。
 *
 * 语义：同一个文本在一进程内只返回 true 一次；超过容量上限时清空重来。
 * 为什么要拆出来（2026-12-04）：`recordDiagnostic` 是内部函数、不导出，所以去重行为
 * **无法从外部真跑验证** —— 而静态扫源码只能证明「调了 appendAuditOnce」，
 * 证明不了「它真的只写一次」。拆成导出的纯函数后，selftest 可以连写 138 次并数结果。
 * @param {Set<string>} seen - 已落盘集合（调用方持有）。
 * @param {string} message - 诊断全文。
 * @param {number} cap - 容量上限。
 * @returns {boolean} true = 应当落盘；false = 重复，跳过。
 */
export function shouldAuditDiagnostic(seen, message, cap = AUDITED_DIAGNOSTIC_CAP) {
  if (!(seen instanceof Set)) return true;
  if (typeof message !== 'string') return false;
  if (seen.has(message)) return false;
  // 上限取正数；非法值按默认，避免调用方传 0 导致「每次都清空、永远不去重」。
  const limit = Number.isInteger(cap) && cap > 0 ? cap : AUDITED_DIAGNOSTIC_CAP;
  if (seen.size >= limit) seen.clear();
  seen.add(message);
  return true;
}

/**
 * 同一条消息在一进程内**只落盘一次**。
 *
 * 这个函数存在的理由见 recordDiagnostic 里的注释：台账第一版无条件写盘，导致同一条
 * 热路径诊断在一个会话里刷了 138 次，每次都是 appendFileSync。
 * @param {string} event - 台账事件名（白名单）。
 * @param {string} message - 诊断全文（去重键就是它）。
 */
function appendAuditOnce(event, message) {
  try {
    if (!shouldAuditDiagnostic(auditedDiagnostics, message)) return;
    appendAudit(event, { message });
  } catch {
    /* 台账是旁路观测，绝不影响主流程 */
  }
}

/** 台账路径与写失败计数（状态文件用；让「台账写不进去」这件事看得见）。 */
export function auditStatus() {
  const log = auditLog();
  return {
    path: log === null ? null : log.filePath,
    fileName: AUDIT_FILENAME,
    writeFailures: auditWriteFailuresCount(),
  };
}

/** 读最近 N 条决策台账（新的在后）。永不抛：文件不存在返回空数组。 */
export function readAudit(limit = 200) {
  const log = auditLog();
  if (log === null) return [];
  try {
    const all = log.readAll();
    const n = Number.isInteger(limit) && limit > 0 ? limit : 200;
    return all.slice(-n);
  } catch {
    return [];
  }
}

/**
 * 记一条**信息**（正常事实，不是故障）。与故障分开两条通道，页面样式与语义都不混。
 * @param message - 任意可读文本。
 */
export function recordNote(message) {
  push(state.notes, message);
}

/** 读信息快照（浅拷贝，外部改不到内部数组）。 */
export function notes() {
  return [...state.notes];
}

/** 读故障快照（浅拷贝，外部改不到内部数组）。 */
export function diagnostics() {
  return [...state.diagnostics];
}

/**
 * 记录一条**注册期**记录（preset 子树与 host 半共用同一条通道）。
 * 用途：preset 子树里注册失败时不能抛（抛出去会让整份 preset 变 broken，而且宿主导看不到原因），
 * 只能把原因记到这里，再由 host 半写进状态文件 / 配置页。
 * @param message - 任意可读文本。
 * @param kind - `'info'` 走信息通道；其余（含省略）= 故障通道。
 */
export function recordBootNote(message, kind) {
  if (kind === 'info') recordNote(message);
  else recordDiagnostic(message);
}

/**
 * 取一个可选服务：`ctx.get(name)` 是 Cordis 的显式逃生口（服务缺失返回 undefined 而不是抛错）。
 * 只有拿不到 `get` 时才退回属性访问，且属性访问失败也降级为 undefined。
 * @param ctx - 任意作用域的宿主/preset ctx。
 * @param name - 服务名。
 * @returns 服务实例或 undefined。
 */
function pick(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined;
  if (typeof ctx.get === 'function') {
    try {
      return ctx.get(name) ?? undefined;
    } catch (error) {
      recordDiagnostic(`ctx.get("${name}") 失败：${messageOf(error)}`);
    }
  }
  try {
    return ctx[name] ?? undefined;
  } catch {
    return undefined;
  }
}

/** agent 的稳定 id；不是活体 agent 形状就返回 undefined。 */
function agentIdOf(agent) {
  return agent !== null && typeof agent === 'object' && typeof agent.id === 'string' && agent.id !== '' ? agent.id : undefined;
}

/**
 * 取 agent 的**会话 id**（= 会话日志目录名），用于会话级记忆（lib/resume.js）。
 *
 * 依据：`agent.id === agent.session.id` 是官方硬约束 —— dsh-agent/lib/index.js:512
 * `if (id !== agent.session.id) throw new Error(...)`，且注册表把 agent id 当 session id 查
 * （同上 :591-595「The shared agent/session id to look up」）。所以优先读 `agent.session.id`，
 * 取不到再退回 `agent.id`；两者都没有就返回 undefined（不猜）。
 * @param agent - 任意 agent。
 * @returns {string|undefined}
 */
function sessionIdOf(agent) {
  if (agent === null || typeof agent !== 'object') return undefined;
  const id = agent.session?.id;
  if (typeof id === 'string' && id !== '') return id;
  return agentIdOf(agent);
}

/**
 * 取官方 Agent Teams 域服务，并记录「是否可用」供 status()/配置页排查。
 * **永不硬依赖**：`@deepseek-ai/dsh-experimental-agent-team-profile` 是可选 bundle，
 * 用户关掉它之后本插件的 patch 项会被跳过、域服务消失，此时必须降级而不是崩。
 * @param ctx - 任意作用域 ctx。
 * @returns 域服务或 undefined。
 */
function agentTeamsOf(ctx) {
  // 顺手记住 ctx：rc.3 的兼容层要靠它取 ctx.subagents（见 state.hostCtx 的说明）。
  if (ctx !== undefined && ctx !== null) state.hostCtx = ctx;
  const teams = pick(ctx, 'agentTeams');
  state.domainAvailable = teams !== undefined;
  return teams;
}

/**
 * 取 rc.3 的 `ctx.subagents` 服务（成员枚举与树根解析的替代入口）。
 *
 * rc.3 把 roster 从 `ctx.agentTeams` 移到了这里：`rootOf(agent)` 给树根、
 * `listDescendants(rootSessionId)` 递归列出整棵树的成员行。
 *
 * @param ctx - 优先用调用方给的 ctx；**不给时**才退回最近登记的 state.hostCtx。
 *   为什么要让调用方传：session/event 监听器可能早于任何 enable() 触发
 *   （F3 反向同步正是在「用户拨开关」那一刻跑的，那时 hostCtx 未必已登记），
 *   只靠 state.hostCtx 会拿到 undefined 而静默跳过根判定。
 * @returns 服务实例或 undefined（旧版宿主没有它 → 走旧路径）。
 */
function subagentsOf(ctx) {
  return pick(ctx ?? state.hostCtx, 'subagents');
}

/**
 * 枚举本团队当前在册的成员行（rc.2 走 listMembers，rc.3 走 ctx.subagents）。
 * 真值在 lib/member-rows.js（单独一个模块，避免 runtime ⇄ graph 的循环 import）。
 * @param agentTeams - 域服务（可缺）。
 * @param lead - 团队根 agent。
 * @returns {Promise<Array<object>>}
 */
async function listMemberRows(agentTeams, lead) {
  return listMemberRowsShared({
    agentTeams,
    subagents: subagentsOf(),
    lead,
    onError: (message) => recordDiagnostic(message),
  });
}

/**
 * 取一个活体 agent 的**名字**。
 *
 * rc.3 里名字不再由 roster 行携带，而是落在 subagent 目录的 `name` 字段上；
 * 会话 header 也可能带一个。两条都取不到就退回 id（如实，不猜）。
 * @param agent - 活体 agent。
 * @returns {string}
 */
function agentNameOf(agent) {
  const fromDescriptor = agent?.descriptor?.name;
  if (typeof fromDescriptor === 'string' && fromDescriptor !== '') return fromDescriptor;
  const fromHeader = agent?.session?.header?.name;
  if (typeof fromHeader === 'string' && fromHeader !== '') return fromHeader;
  const subagents = subagentsOf();
  const id = sessionIdOf(agent);
  if (subagents !== undefined && id !== undefined) {
    try {
      const found = subagents.nameOf?.(id);
      if (typeof found === 'string' && found !== '') return found;
    } catch {
      // 名字解析失败不阻断任何路径，退回 id。
    }
  }
  return String(agent?.id ?? 'teammate');
}

/**
 * 解析一个 agent 的团队身份，永不抛错。
 *
 * ── rc.3 兼容（2026-11-15）──────────────────────────────────────────────────
 * rc.2 及以前：域服务对任何非子代理的活体 agent 都返回
 * `{root,id,role:'lead'|'teammate',name}`，只有「不是团队成员的子代理」才返回 undefined
 * （dsh-experimental-agent-team/lib/index.js:397-430）。
 *
 * rc.3：**tryMembership 已被官方删除**（升级指南「ctx.agentTeams 移除创建、通信、中断、
 * 名册、成员关系和等待 API」）。成员关系改由 `ctx.subagents.rootOf(agent)` 表达：
 * 返回 agent 所在子代理树的根；本身是根（= Lead）时返回它自己。所以判据变成：
 *   * rootOf(agent) === agent  → Lead（role: 'lead'）
 *   * 否则该 agent 是某棵树里的成员（role: 'teammate'）
 * 名字从 session header 的名字字段取（rc.3 里名字由 subagent 目录携带，不再是 roster 的字段）。
 */
function safeMembership(agentTeams, agent) {
  if (agent === undefined || agent === null) return undefined;
  // rc.2 及以前的路径（旧版域服务还在时优先用它：它带官方 name，最准）。
  if (agentTeams !== undefined && typeof agentTeams.tryMembership === 'function') {
    try {
      return agentTeams.tryMembership(agent) ?? undefined;
    } catch (error) {
      recordDiagnostic(`tryMembership 失败：${messageOf(error)}`);
      return undefined;
    }
  }
  // rc.3 路径：ctx.subagents.rootOf。
  const subagents = subagentsOf();
  if (subagents === undefined) return undefined;
  try {
    const root = subagents.rootOf(agent);
    if (root === undefined || root === null) return undefined;
    const isLead = root === agent || root.id === agent.id;
    return {
      root,
      id: agent.id,
      role: isLead ? 'lead' : 'teammate',
      name: agentNameOf(agent),
    };
  } catch (error) {
    // ── 2026-11-17：这条**不是故障**，别放进红色通道 ────────────────────────────
    // rc.3 的 rootOf 在「child 还没被 startActivation 登记进 resident」时抛 UNAUTHORIZED
    // （dsh-subagent/lib/index.js:1643-1651），而 agent/created 恰恰**早于**那次登记
    // （本文件 forceSyncMember 的长注释记着这件事）。所以每一个新队员都会在
    // agent/created 那一刻命中一次这个异常 —— 它是**预期时序**，不是宿主坏了。
    // 原来把它记成 recordDiagnostic（红色故障通道），于是每次开团页面都挂一条
    // "rootOf 失败：agent has no active runtime owner（UNAUTHORIZED）"，用户会以为出错了。
    // 真机证据：session-f0ff263b 的 status 文件里 diagnostics 只有这一条，而整个会话运行正常。
    // 真正「装不上」的情形由调用方（syncAgent/forceSyncMember）自己诊断，这里不该抢着报。
    return undefined;
  }
}

// ── DSH 主目录与配置文件路径 ────────────────────────────────────────────────

/**
 * 定位 DSH 主目录（`<dshHome>`）。
 *
 * ── 并发语义（2026-09-28 修） ────────────────────────────────────────────────
 * 这里的检查 (`state.home !== undefined`) 与赋值之间**隔着 `await`**，所以必须把「正在进行的那一次」
 * 也缓存下来：宿主启动时 `apply()` 会 fire-and-forget 地同时起两条路径
 * （lib/index.js:830 的 `loadConfig` 预热，与 :930 的 `writeStatusFile`（定义在 :985）内部 :1011 的 `getConfigPath`），
 * 第二个调用者会在第一个还没回来时从同一个窗口挤进来，把同一次定位**重算一遍**，于是
 * 「DSH 主目录 / 配置文件」各被记两遍（用户截图里那 4 行重复就是这么来的）。
 * 旧实现的判断在 await 之前、赋值在 await 之后，属于典型的 check-then-act 竞态。
 * @param ctx - 宿主 ctx（需要其中的 settings 服务）。
 * @returns Promise<`<dshHome>` 绝对路径>。
 */
async function resolveDshHome(ctx) {
  if (state.home !== undefined) return state.home;
  if (homePromise === undefined) homePromise = locateDshHome(ctx);
  try {
    return await homePromise;
  } finally {
    // 只清「进行中」的引用：失败（本函数不抛，但有兜底）后下一次调用能重试；
    // 成功时 state.home 已经落定，后续调用直接短路。
    homePromise = undefined;
  }
}

/** 进行中的主目录定位：并发调用共享同一次（见 resolveDshHome 的并发语义）。 */
let homePromise;

/**
 * 真正干活的定位逻辑：只被 resolveDshHome 单一入口调用一次。
 *
 * 0.1.7 的 `ctx.settings.prepareDocument()` 返回的是 **profile 的 patch 文件路径**
 * （`dsh-settings/lib/index.js:406-408` → `documentPath`，本机实测为
 * `<DSH 主目录>\profiles\desktop\cordis.patch.yml`）。所以直接取 dirname 得到的是
 * profile 目录而不是 DSH 主目录；这里先按 `<home>/profiles/<profile>/<file>` 的形状剥掉
 * `profiles/<profile>/<file>` 三段，再用「<候选>/profiles 是不是目录」做存在性确认。
 * 0.2.0-rc.1 的 `dsh-settings` 里 `prepareDocument` / `documentPath` 都还在（drift-check 守着）。
 *
 * 候选顺序：文档推导 → `DSH_HOME` 环境变量 → `os.homedir()/.dsh`。
 * @param ctx - 宿主 ctx（需要其中的 settings 服务）。
 * @returns Promise<`<dshHome>` 绝对路径>。
 */
async function locateDshHome(ctx) {
  /** 候选顺序（Lead 裁决）：文档剥离推导 → DSH_HOME → ~/.dsh → 最后退回 profile 目录本身。 */
  const candidates = [];
  let profileDir;
  const settings = pick(ctx, 'settings');
  if (settings !== undefined && typeof settings.prepareDocument === 'function') {
    try {
      const document = await settings.prepareDocument();
      if (typeof document === 'string' && document !== '') {
        const absolute = path.resolve(document);
        profileDir = path.dirname(absolute);
        const parts = absolute.split(path.sep);
        // <home>/profiles/<profile>/cordis.patch.yml → 剥掉 profiles/<profile>/<file> 三段
        const profilesIndex = parts.lastIndexOf('profiles');
        if (profilesIndex > 0 && parts.length - profilesIndex === 3) {
          candidates.push(parts.slice(0, profilesIndex).join(path.sep) || path.sep);
        }
      }
    } catch (error) {
      recordDiagnostic(`settings.prepareDocument() 失败，改用环境变量定位 DSH 主目录：${messageOf(error)}`);
    }
  }
  const envHome = process.env.DSH_HOME;
  if (typeof envHome === 'string' && envHome.trim() !== '') candidates.push(path.resolve(envHome.trim()));
  candidates.push(path.join(homedir(), '.dsh'));
  if (profileDir !== undefined && path.isAbsolute(profileDir)) candidates.push(profileDir);

  const usable = candidates.filter((candidate) => path.isAbsolute(candidate));
  // 先在候选里找「<candidate>/profiles 确实是目录」的那个（本机命中 ~/.dsh）。
  for (const candidate of usable) {
    if (isDirectory(path.join(candidate, 'profiles'))) {
      state.home = candidate;
      recordNote(`DSH 主目录：${state.home}（由 <home>/profiles 存在性确认）`);
      return state.home;
    }
  }
  state.home = usable[0] ?? path.join(homedir(), '.dsh');
  recordDiagnostic(`无法确认 DSH 主目录（候选里都没有 profiles 目录），按候选顺序取 "${state.home}"`);
  return state.home;
}

/** 同步的存在性探测，只在目录定位时用。 */
function isDirectory(target) {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 配置文件绝对路径：`<dshHome>/dispatch-agent-team.json`。
 *
 * 与 resolveDshHome 同样的并发语义：检查与实际算之间隔着 await，必须缓存「进行中的那一次」，
 * 否则同一个进程里并发进来的第二个调用者会把路径重算并重记一遍。
 * @param ctx - 宿主/preset ctx。
 * @returns Promise<string>。
 */
export async function getConfigPath(ctx) {
  if (state.configPath !== undefined) return state.configPath;
  if (configPathPromise === undefined) configPathPromise = locateConfigPath(ctx);
  try {
    return await configPathPromise;
  } finally {
    configPathPromise = undefined;
  }
}

/** 进行中的配置文件路径定位：并发调用共享同一次。 */
let configPathPromise;

/**
 * 真正算路径的那一次（只被 getConfigPath 单一入口调用）。
 * @param ctx - 宿主/preset ctx。
 * @returns Promise<string>。
 */
async function locateConfigPath(ctx) {
  const home = await resolveDshHome(ctx);
  const file = path.join(home, CONFIG_FILENAME);
  state.configPath = file;
  recordNote(`配置文件：${file}`);
  return file;
}

// ── 配置读写 ────────────────────────────────────────────────────────────────

/**
 * 读取并净化配置。以磁盘为准；mtime+size 未变时直接用缓存。
 * 永不抛错：文件不存在 → 空配置；读失败 → 保留上一次成功值并记诊断。
 * @param ctx - 宿主/preset ctx。
 * @returns Promise<净化后的配置>。
 */
export async function loadConfig(ctx) {
  if (state.loadPromise !== undefined) return state.loadPromise;
  state.loadPromise = (async () => {
    const file = await getConfigPath(ctx);
    let fingerprint;
    try {
      const info = await stat(file);
      fingerprint = { mtimeMs: info.mtimeMs, size: info.size };
    } catch (error) {
      if (error?.code === 'ENOENT') {
        state.config = defaultConfig();
        state.configStat = undefined;
        state.loaded = true;
        return state.config;
      }
      recordDiagnostic(`读取配置失败（保留上次值）：${messageOf(error)}`);
      return state.config;
    }
    if (state.loaded && state.configStat !== undefined && state.configStat.mtimeMs === fingerprint.mtimeMs && state.configStat.size === fingerprint.size) {
      return state.config;
    }
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      recordDiagnostic(`读取配置失败（保留上次值）：${messageOf(error)}`);
      return state.config;
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      recordDiagnostic(`配置文件不是合法 JSON，已按空配置处理：${messageOf(error)}`);
      state.config = defaultConfig();
      state.configStat = fingerprint;
      state.loaded = true;
      return state.config;
    }
    const config = sanitizeConfig(raw, (message) => recordDiagnostic(`配置：${message}`));
    state.config = config;
    state.configStat = fingerprint;
    state.loaded = true;
    return config;
  })();
  try {
    return await state.loadPromise;
  } finally {
    state.loadPromise = undefined;
  }
}

/**
 * 最近一次成功读到的配置（**同步**热路径，永不抛错）。
 * 未读过任何文件时返回空配置（= 全部角色跟随 Lead）。
 * @returns 净化后的配置。
 */
export function peekConfig() {
  return state.config;
}

/**
 * 磁盘配置的版本指纹（**同步**；必须在 loadConfig/get 之后读才是新鲜的）。
 *
 * 为什么需要它：配置页会整份替换 roles，两个会话同时改就是静默 last-write-wins
 * ——后保存的一方把前一方刚加的配置整段抹掉，而且双方都看到「已保存」。
 * 客户端把读到的指纹带回来，`set` 比对不一致就拒绝并让它重新载入。
 *
 * 形状 `'<mtimeMs>:<size>'`；文件不存在时返回 `''`（= 还没有配置，任何非空指纹都算冲突）。
 * @returns 版本指纹。
 */
export function peekRevision() {
  const info = state.configStat;
  if (info === undefined) return '';
  return `${info.mtimeMs}:${info.size}`;
}

// ── 配置快照的旁路刷新（spawn 前刷新 + 目录 watcher）───────────────────────
// 背景（2026-11-07 T9-3 实机根因，Lead 修正）：快照只在「配置页 get/set」与「启动预热」
// 时从磁盘重建。谁绕过配置页直接改 dispatch-agent-team.json（队员用文件工具改、外部
// 脚本改），peekConfig() 就一直返回旧值 —— 磁盘已是 minimal-grayscale+批量关，spawn
// 出来的队员却整份按 standard+批量开 走，且没有任何报错。下面两道闸把它关死：
//   * refreshConfigForSpawn：spawn 前强制对一次磁盘指纹（封死 watcher 防抖窗口）；
//   * watchConfigFile：目录级 fs.watch，改动 200ms 内自动刷新（覆盖其余全部消费点）。

/**
 * spawn 等决策前的快照刷新：路径未定位（还没首读过）就跳过 —— apply 已 await 首读。
 * 指纹（mtime+size）没变时 loadConfig 内部零成本短路；失败不外抛（保留旧快照继续走）。
 * @returns Promise<void>。
 */
export async function refreshConfigForSpawn() {
  if (state.configPath === undefined) return;
  try {
    await loadConfig(undefined);
  } catch {
    /* loadConfig 只在路径定位失败时 reject；走到这里路径必已定位，兜住即可 */
  }
}

/** 活着的目录 watcher 与它的防抖计时器（watchConfigFile 重装语义：先收旧再装新）。 */
let configWatcher;
let configRefreshTimer;

/**
 * 盯住配置文件所在目录：**绕过配置页直接改盘**的旁路刷新。
 *
 * 为什么 watch **目录**而不 watch 文件：saveConfig 用 tmp+rename 原子落盘，盯文件本身
 * 的 watcher 在替换后会失明；目录级 watch 对替换免疫。事件防抖 200ms 后走 loadConfig
 * —— 它自带 mtime+size 指纹，没变就是零成本短路（插件自己 saveConfig 已同步更新过
 * configStat，所以自家的写不会误报「外部修改」）。检测到指纹真的变了才记一条 note，
 * 给配置页与下一轮验证留可见证据。
 * 永不抛错：目录定位/watch 挂载失败只记诊断（配置页 get/set 仍是兜底刷新路径）。
 * 每次调用都**重装**（先收旧再装新）：插件重载后 ctx 已换代，闭包必须换新。
 * @param ctx - 宿主/preset ctx。
 * @returns Promise<void>。
 */
export async function watchConfigFile(ctx) {
  stopConfigWatcher();
  let file;
  try {
    file = await getConfigPath(ctx);
  } catch (error) {
    recordDiagnostic(`配置 watcher：定位配置文件失败，放弃盯盘（配置页 get/set 仍是刷新路径）：${messageOf(error)}`);
    return;
  }
  const dir = path.dirname(file);
  const base = path.basename(file);
  let watcher;
  try {
    watcher = watch(dir, { persistent: false }, (_event, filename) => {
      // filename 在个别平台可能为 null：宁可多刷一次（指纹短路，成本=一次 stat）。
      if (filename !== null && filename !== undefined && filename !== base) return;
      if (configRefreshTimer !== undefined) clearTimeout(configRefreshTimer);
      configRefreshTimer = setTimeout(() => {
        configRefreshTimer = undefined;
        const before = peekRevision();
        loadConfig(undefined)
          .then(() => {
            const after = peekRevision();
            if (after !== before) recordNote(`配置文件被绕过配置页直接修改，快照已刷新（${before === '' ? '空' : before} → ${after === '' ? '空' : after}）`);
          })
          .catch((error) => recordDiagnostic(`配置 watcher 刷新失败（保留旧快照）：${messageOf(error)}`));
      }, 200);
    });
  } catch (error) {
    recordDiagnostic(`配置 watcher：watch 目录失败，放弃盯盘（配置页 get/set 仍是刷新路径）：${messageOf(error)}`);
    return;
  }
  watcher.on('error', (error) => {
    recordDiagnostic(`配置 watcher 出错并停止（配置页 get/set 仍是刷新路径）：${messageOf(error)}`);
    stopConfigWatcher();
  });
  configWatcher = watcher;
  recordNote(`配置 watcher 已就位：盯住 ${dir}（直接改盘 200ms 内刷新快照）`);
}

/** 收掉 watcher 与未决的防抖计时器（幂等；watchConfigFile 重装与 watcher 自身错误都走这里）。 */
export function stopConfigWatcher() {
  if (configRefreshTimer !== undefined) {
    clearTimeout(configRefreshTimer);
    configRefreshTimer = undefined;
  }
  if (configWatcher !== undefined) {
    const current = configWatcher;
    configWatcher = undefined;
    try {
      current.close();
    } catch {
      /* 已经关了就算成功 */
    }
  }
}

/**
 * 净化后原子落盘（同目录 tmp + rename），并立即更新 peekConfig()。
 * @param ctx - 宿主/preset ctx。
 * @param raw - 客户端/命令提交的任意值。
 * @returns Promise<{ok:true, config, diagnostics}|{ok:false, error}>。
 */
export async function saveConfig(ctx, raw) {
  const notes = [];
  const config = sanitizeConfig(raw, (message) => notes.push(`配置：${message}`));
  const file = await getConfigPath(ctx);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(tmp, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
    await rename(tmp, file);
  } catch (error) {
    try {
      await unlink(tmp);
    } catch {
      /* tmp 可能根本没创建成功，忽略清理失败 */
    }
    return { ok: false, error: `写入配置失败：${messageOf(error)}` };
  }
  state.config = config;
  state.loaded = true;
  try {
    const info = await stat(file);
    state.configStat = { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    state.configStat = undefined;
  }
  // 保活策略来自配置：保存后立刻重算（新的 mode/间隔对当前会话生效，不用重启）。
  reconfigureKeepalive();
  return { ok: true, config, diagnostics: notes };
}

// ── 模型目录与路由预检 ──────────────────────────────────────────────────────

/**
 * 列 provider → model → reasoning.efforts 目录，供配置页下拉。
 * 依据 0.1.7 的 ctx.llm：`listProviders()`（dsh-llm/lib/index.js:1899 → `{id,name}`，形状见
 * typert.host.js:385）→ `listModels(provider)`（:2073）→ `resolveModelInfo(provider,model)`
 * （:2098，reasoning 形状见 :2143-2149）。
 * **拿不到 reasoning 元数据的模型一律不给 efforts**（官方硬规则）。
 * @param ctx - 宿主/preset ctx。
 * @returns Promise<{groups:[{id,name,models:[{id,name,reasoning?}]}], failures:[{id,name,message}]}>。
 */
export async function listModelCatalog(ctx) {
  const failures = [];
  const llm = pick(ctx, 'llm');
  if (llm === undefined) {
    failures.push({ id: 'llm', name: 'ctx.llm', message: 'ctx.llm 服务不可用，无法列举模型目录' });
    return { groups: [], failures };
  }
  if (typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    failures.push({ id: 'llm', name: 'ctx.llm', message: 'ctx.llm 缺少 listProviders/listModels，无法列举模型目录' });
    return { groups: [], failures };
  }
  let providers;
  try {
    providers = await llm.listProviders();
  } catch (error) {
    failures.push({ id: 'llm', name: 'ctx.llm', message: `listProviders 失败：${messageOf(error)}` });
    return { groups: [], failures };
  }
  const groups = [];
  for (const provider of Array.isArray(providers) ? providers : []) {
    const providerId = typeof provider?.id === 'string' ? provider.id : undefined;
    const providerName = typeof provider?.name === 'string' && provider.name !== '' ? provider.name : providerId;
    if (providerId === undefined) {
      failures.push({ id: 'unknown', name: 'unknown', message: 'provider 条目缺少 id，已跳过' });
      continue;
    }
    let models;
    try {
      models = await llm.listModels(providerId);
    } catch (error) {
      failures.push({ id: providerId, name: providerName ?? providerId, message: `listModels 失败：${messageOf(error)}` });
      continue;
    }
    const rows = [];
    for (const model of Array.isArray(models) ? models : []) {
      const modelId = typeof model?.id === 'string' ? model.id : undefined;
      if (modelId === undefined || modelId === '') {
        failures.push({ id: providerId, name: providerName ?? providerId, message: 'model 条目缺少 id，已跳过' });
        continue;
      }
      const modelName = typeof model.name === 'string' && model.name !== '' ? model.name : modelId;
      const row = { id: modelId, name: modelName };
      if (typeof llm.resolveModelInfo === 'function') {
        try {
          const info = await llm.resolveModelInfo(providerId, modelId);
          const reasoning = info?.reasoning;
          const efforts = reasoning?.efforts;
          if (Array.isArray(efforts) && efforts.length > 0) {
            row.reasoning = {
              efforts: efforts
                .filter((effort) => typeof effort?.id === 'string' && effort.id !== '')
                .map((effort) => ({ id: effort.id, name: typeof effort.name === 'string' && effort.name !== '' ? effort.name : effort.id })),
              ...(typeof reasoning.defaultEffort === 'string' && reasoning.defaultEffort !== '' ? { defaultEffort: reasoning.defaultEffort } : {}),
            };
          }
        } catch (error) {
          // 单个模型拿不到元数据不影响目录本身：该模型就是「无思考强度」。
          failures.push({ id: modelId, name: modelName, message: `resolveModelInfo 失败（该模型不显示思考强度）：${messageOf(error)}` });
        }
      }
      rows.push(row);
    }
    if (rows.length > 0) groups.push({ id: providerId, name: providerName ?? providerId, models: rows });
  }
  return { groups, failures };
}

/**
 * 配置页的「可选队员预设」表：白名单三个 id 乘 注册表现状。
 *
 * 为什么必须由宿主给：注册表是**活体**事实（用户装/卸预设、某份 preset 挂载失败都会变），
 * 客户端猜不出来。官方那个选择器用的是同一份来源（`ctx.remote.agentPresets.list()`，
 * `dsh-client-ui-agent-preset/lib/client.js:1082`），并且同样把 `broken` 的行筛掉（同文件 :1139）。
 *
 * 服务端只发事实（id / 官方发布的 name / 可用性与原因码），句子由浏览器拼 —— 与浮窗同一套纪律。
 * 永不抛错：取不到服务或调用失败时三个 id 一律标不可用并带上原因码，页面照常渲染，
 * 用户能看到「为什么现在不能选」，而不是面对一个空下拉。
 * @param ctx - 宿主 ctx。
 * @returns Promise<{presets:Array<{id:string,name:string,available:boolean,reason:string,detail?:string}>, notes:string[]}>。
 */
export async function listTeammatePresets(ctx) {
  const notes = [];
  const agentPresets = pick(ctx, 'agentPresets');
  let rows;
  if (agentPresets === undefined || typeof agentPresets.list !== 'function') {
    notes.push('无法读取 agentPresets 域服务（队员预设下拉暂时全部标为不可用）');
  } else {
    try {
      rows = await agentPresets.list();
    } catch (error) {
      notes.push('读取 agent preset 列表失败：' + messageOf(error));
    }
  }
  const byId = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (typeof row?.id === 'string') byId.set(row.id, row);
  }
  const presets = TEAMMATE_PRESET_IDS.map((id) => {
    const row = byId.get(id);
    if (row === undefined) return { id, name: '', available: false, reason: 'not-registered' };
    // 官方语义：broken 非空 = 这一份组合挂载失败、整份被拒（registry 的 diagnostic()）。
    if (typeof row.broken === 'string' && row.broken !== '') {
      return { id, name: typeof row.name === 'string' ? row.name : '', available: false, reason: 'broken', detail: row.broken };
    }
    return { id, name: typeof row.name === 'string' ? row.name : '', available: true, reason: '' };
  });
  return { presets, notes };
}

/**
 * 派队员前预检一条路由。
 * 规则（INTERFACES §3）：
 *   * provider/model 必须成对且非空，且能被 `ctx.llm.resolveModelInfo` 解析；解析失败 → ok:false。
 *   * 给了 reasoningEffort 但该模型没有广告这个档位（或压根没有 reasoning 元数据）→ **丢掉该字段**
 *     并记 diagnostics，route 仍可用（ok 保持 true）。理由是官方不做钳制/别名：
 *     显式传不支持的档位会让请求直接抛 UNSUPPORTED_REASONING_EFFORT
 *     （dsh-llm/lib/index.js:2177-2178）。
 *   * ⚠️ 这道防线挡不住另一种冲突（2026-11-07 T9-5 实机，Lead 取证并自我修正归因）：
 *     档位**被模型广告**、但与宿主步进准备固定的档（agent-default-model 钉的）不同时，
 *     preflight 会正确放行，冲突在更下游的官方 agent/request 步进准备处爆发
 *     （TEAM_PROVISIONING_CONFLICT，报错文案误导性地写 "initial prompt was not
 *     durably accepted"）。preflight 挡不住也**不该**挡——它没有步进准备固定值的
 *     信息源；该冲突由 spawn 失败路径的 translateSpawnFailure 翻译成可执行提示。
 *   * ctx.llm 不可用时无法校验：保留 ok:true、丢掉 effort 并记诊断（不能因为校验能力缺失就阻断派队员）。
 * @param ctx - 宿主/preset ctx。
 * @param route - {provider, model, reasoningEffort?} 或 undefined。
 * @returns Promise<{ok:boolean, route:object|undefined, diagnostics:string[]}>。
 */
export async function preflightRoute(ctx, route) {
  const notes = [];
  if (route === undefined || route === null) return { ok: true, route: undefined, diagnostics: notes };
  const provider = typeof route.provider === 'string' ? route.provider.trim() : '';
  const model = typeof route.model === 'string' ? route.model.trim() : '';
  if (provider === '' || model === '') {
    return { ok: false, route, diagnostics: ['provider/model 必须成对且非空'] };
  }
  const clean = { provider, model };
  const requested = typeof route.reasoningEffort === 'string' && route.reasoningEffort !== '' ? route.reasoningEffort : undefined;
  const llm = pick(ctx, 'llm');
  let info;
  if (llm !== undefined && typeof llm.resolveModelInfo === 'function') {
    try {
      info = await llm.resolveModelInfo(provider, model);
    } catch (error) {
      return {
        ok: false,
        route: clean,
        diagnostics: [`无法解析 provider "${provider}" / model "${model}"：${messageOf(error)}`],
      };
    }
  } else {
    notes.push('ctx.llm 不可用：无法校验模型元数据，已丢弃思考强度（不猜、不钳制）');
  }
  if (requested === undefined) return { ok: true, route: clean, diagnostics: notes };
  if (info === undefined) return { ok: true, route: clean, diagnostics: notes };
  const efforts = info?.reasoning?.efforts;
  const advertised = Array.isArray(efforts) ? efforts.some((effort) => effort?.id === requested) : false;
  if (!advertised) {
    notes.push(`模型 ${provider}/${model} 未广告思考强度 "${requested}"，已丢弃该字段`);
    return { ok: true, route: clean, diagnostics: notes };
  }
  clean.reasoningEffort = requested;
  return { ok: true, route: clean, diagnostics: notes };
}

// ── agent 作用域安装 / 卸载 ─────────────────────────────────────────────────

/** 收一个 disposer：同步函数记入账本；不是函数就记诊断（绝不静默）。 */
function keepDisposer(disposers, disposer, label, notes) {
  if (typeof disposer === 'function') {
    disposers.push(disposer);
    return;
  }
  notes.push(`${label}：注册未返回 disposer，卸载时无法回卷`);
}

/** 调用一个 disposer，吞掉的是「清理失败」这个异常本身，但必须记成诊断。 */
function runDisposer(disposer, label) {
  try {
    const result = disposer();
    if (result !== undefined && typeof result?.catch === 'function') {
      result.catch((error) => recordDiagnostic(`${label}：卸载失败 ${messageOf(error)}`));
    }
  } catch (error) {
    recordDiagnostic(`${label}：卸载抛错 ${messageOf(error)}`);
  }
}

/**
 * 注册团队工具到某个 agent 作用域。
 *
 * P0：官方 `dsh-experimental-tool-agent-team` 也在 **agent 作用域**注册同样九个名字 ——
 * 而且它是给**每一个** live agent 都装（官方 agent-team 的域服务 `tryMembership` 对任意非子代理
 * agent 返回 lead 身份，`@deepseek-ai/dsh-experimental-agent-team/lib/index.js:397-426`；
 * 官方原先那个 `maybeInstall` 这个名字在当前版本里已搜不到（2026-10-15 实读 asar 核实），
 * 所以不再给行号免得指错）。。两层落在**同一个作用域**时
 * dsh-tools 会抛 `tool "x" is already registered in this scope`，本插件的工具就装不上，
 * 角色/模型参数全部丢失（这是**故障**，不是提示 —— 所以进 problems 通道并进页面红色告警）。
 * 因此这里**逐个 try/catch，任何一个失败就回滚本次已注册的全部**，并且绝不向外抛
 * （否则会打掉 agent 创建）。返回是否成功装上了本插件的工具。
 * @param scoped - agent 作用域 ctx（必须有 tools 服务）。
 * @param ctx - 用于取服务/预检的 ctx。
 * @param agentTeams - 官方域服务。
 * @param agent - 调用者/被安装的 agent。
 * @param notes - 诊断累积数组（调用方的；会回给 Lead）。
 * @param disposers - disposer 账本（调用方的）。
 * @param include - 只注册名单内的工具；不传 = 九个全给（Lead 用）。
 * @param problems - 故障累积数组（调用方的；会进页面的红色告警通道）。
 * @returns {ok:boolean, message?:string}
 */
function installTeamTools(scoped, ctx, agentTeams, agent, notes, disposers, include, problems) {
  const fail = (message) => {
    notes.push(message);
    if (Array.isArray(problems) && !problems.includes(message)) problems.push(message);
  };
  if (scoped?.tools === undefined || typeof scoped.tools.register !== 'function') {
    fail('该作用域没有 tools 服务，团队工具未安装');
    return { ok: false, message: '该作用域没有 tools 服务，团队工具未安装' };
  }
  const definitions = teamToolDefinitions({
    runtime: runtimeApi,
    agentTeams,
    agent,
    config: { freshProvider: FRESH_PROVIDER, forkProvider: FORK_PROVIDER },
    ...include === void 0 ? {} : { include },
  });
  const registered = [];
  for (const definition of definitions) {
    try {
      const disposer = scoped.tools.register(definition);
      if (typeof disposer !== 'function') {
        notes.push(`工具 ${definition.name}：注册未返回 disposer，卸载时无法回卷`);
        registered.push(undefined);
        continue;
      }
      registered.push(disposer);
    } catch (error) {
      // 回滚本次已注册的全部，避免留下「装了一半」的工具面。
      for (const rollback of [...registered].reverse()) {
        if (typeof rollback === 'function') runDisposer(rollback, `回滚工具 ${definition.name}`);
      }
      // P2-5（2026-11-15 rc.3）：原来的文案把原因钉死成「官方 agent-team-profile 的
      // tool-agent-team 行仍开着」。rc.3 里那个 bundle 已经不存在，行来自 dsh-base。
      // 现在描述**现象与判据**，不指向一个可能不存在的包名，并把装配步骤也写出来。
      const message = `团队工具注册失败（${definition.name}）：${messageOf(error)}。`
        + '最可能的原因：官方 tool-agent-team 行仍处于启用状态（rc.3 里它由 @deepseek-ai/dsh-base 的 insert 提供）——'
        + '它会把同名团队工具装进同一个 agent 作用域，两边不可能共存。'
        + '修法：node tools\\repair.cjs --apply（在 profile 层关掉那一行）后重启 DSH；'
        + '不修的话本会话只能用官方工具，角色与模型/强度参数都不会生效。';
      fail(message);
      return { ok: false, message };
    }
  }
  for (const disposer of registered) disposers.push(disposer);
  return { ok: true };
}

/**
 * 读「该模型是否广告了某档位」，带正向缓存（失败的查询不缓存，下次重试）。
 * 校验点：dsh-llm/lib/index.js:2177-2178 在模型无 reasoning 元数据却收到 reasoningEffort 时
 * 直接抛 UNSUPPORTED_REASONING_EFFORT；:2182 是档位不在广告集合里也抛。
 * @returns Promise<boolean>
 */
async function effortAdvertised(ctx, provider, model, effort) {
  const key = `${provider}\u0000${model}`;
  const cached = advertisedEfforts.get(key);
  if (cached !== undefined) return cached.has(effort);
  const llm = pick(ctx, 'llm');
  if (llm === undefined || typeof llm.resolveModelInfo !== 'function') return false;
  let efforts;
  try {
    const info = await llm.resolveModelInfo(provider, model);
    efforts = info?.reasoning?.efforts;
  } catch (error) {
    recordDiagnostic(`思考强度校验失败（本次不写 effort，下次请求重试）：Provider "${provider}" model "${model}"：${messageOf(error)}`);
    return false;
  }
  const set = new Set(Array.isArray(efforts) ? efforts.filter((item) => typeof item?.id === 'string').map((item) => item.id) : []);
  advertisedEfforts.set(key, set);
  return set.has(effort);
}

/**
 * 一名队员**此刻想用的**路由（纯解析，不区分渠道）。
 *
 * 优先级（与 resolveMemberRoute 一致，2026-10-01 修 bug 后不变）：
 *   1. 本次 spawn 显式给的 provider/model（`spawnRoutes` 钉子）；
 *   2. 角色配置（`peekConfig()` 每次实时读，所以面板上改完下一次请求就跟着变）；
 *   3. 都没有 → undefined（跟随 Lead，不加任何覆盖）。
 * 强度单独一层：显式钉的强度 > 角色配置的强度。
 *
 * @param name - 队员名。
 * @param role - 角色 id（undefined = 名字推不出角色，不读角色配置）。
 * @returns `{provider?, model?, reasoningEffort?}` 或 undefined。
 */
function memberWantedRoute(name, role) {
  const explicit = spawnRoutes.get(name);
  const roleRoute = explicit === undefined && role !== undefined ? resolveRoleRoute(peekConfig(), role) : undefined;
  return resolveMemberRoute(explicit, roleRoute, spawnEfforts.get(name));
}

/**
 * 在**队员自己的 agent 作用域**上装模型/强度覆盖（核心机制，零改官方包）。
 *
 * ── 两条渠道，缺一不可（2026-11-17 真机 session-f0ff263b 的 P0 之后）────────────
 * ⚠️ **渠道 A（新宿主，主路）：`agent/pre-step` 最外层 select**
 *   官方从 0.2.1-alpha.4 起在 preStep 里固定 selection 并硬校验 agent/request 不许改
 *   （证据与后果见 pinMemberModelSelection 的长注释）。所以本函数把监听器装在
 *   `agent/pre-step` 上、用 `{ prepend: true }` 抢在所有人之前（与官方
 *   installModelSelection 的手法一致，model-selection.ts:158-172），**先 `agent.model.select()`
 *   定好这一 step 要用的路由，再调 next()** —— 于是 preStep 里 `this.model.current()`
 *   读到的就是角色配置那条，agent/request 的校验自然通过。
 *
 *   为什么挂在 pre-step 而不是装一次就完事：路由必须**每个 turn 重新 resolve**，
 *   否则用户在面板上改了模型，已经在跑的队员永远用旧值（2026-10-01 那个 bug 会回来）。
 *   pre-step 是唯一「每 step 必过、且在 selection 固定之前」的位置。
 *
 *   冷启动那一步（会话刚从磁盘恢复、还没有任何 model/selection）也由此覆盖 ——
 *   官方 current() 在没有记录时会退回 options（= 继承自 Lead 的那条），
 *   我们抢在它之前把记录写进去。
 *
 * ── 渠道 B（旧宿主，兼容路）：`agent/request` 拦截器
 *   0.2.0 / 0.2.1-rc.x 没有 `agent.model`，那时 agent/request 是唯一支点（原实现）。
 *   新宿主上这条渠道会**自动退化成空操作**：pre-step 已经把 selection 固定成同一条路由，
 *   拦截器再算一遍得到相同结果，不改任何东西（也仍然会记一遍账本，无害）。
 *   保留它的另一个理由：旧宿主的 waterfall 分发点确实在（drift-check 钉着
 *   dsh-agent-loop 里 "agent/request" 这个字符串），删了等于放弃旧宿主。
 *
 * ── reasoningEffort 的铁律（不变）─────────────────────────────────────────────
 * **只在模型真的广告该档位时**才写；模型没有 reasoning 元数据、或档位不在
 * `reasoning.efforts` 里 → 选择对象里**根本没有这个键**（不设成 undefined，
 * 因为 spread 出来的 undefined 键会覆盖掉别的语义）。校验结果正向缓存。
 *
 * @param agent - 队员（或 Lead）agent。
 * @param name - 队员名（用于查本次 spawn 的显式路由钉）。
 * @param role - 由队员名推导出的角色 id；undefined 表示不覆盖（与 Lead 一致）。
 * @param ctx - 任一能取到 ctx.llm 的 ctx（strength 校验要用）。
 * @param notes - 诊断累积数组。
 * @param disposers - 安装账本。
 */
function installRouteOverride(agent, name, role, ctx, notes, disposers) {
  if (role === undefined && !spawnRoutes.has(name) && !spawnEfforts.has(name)) return;
  if (agent?.ctx === undefined || typeof agent.ctx.on !== 'function') {
    notes.push('该 agent 没有可用的 agent.ctx，模型/强度覆盖未安装');
    return;
  }
  const llmCtx = ctx ?? agent.ctx;
  // 模型选择口：新宿主有 agent.model.select；旧宿主没有（那时渠道 A 不存在）。
  const modelApi = typeof agent.model === 'object' && agent.model !== null && typeof agent.model.select === 'function'
    ? agent.model
    : undefined;

  // ── 渠道 A：agent/pre-step（新宿主主路）────────────────────────────────────
  if (modelApi !== undefined) {
    try {
      const disposer = agent.ctx.on('agent/pre-step', async (_payload, next) => {
        // ⚠️ 必须**先** select，再 next()：next() 会一路走到官方 preStep 里那句
        // `const selection = this.model.current()`（dsh-agent-loop/src/agent.ts:294），
        // 之后任何改动都会被 :641 判成「步进准备之后又提出新路由」并抛错。
        try {
          const route = memberWantedRoute(name, role);
          if (route !== undefined) {
            // fallback = 这名队员**此刻**的选择（官方 current() 优先读已记录的选择，
            // 没有记录时退回 AgentOptions，也就是继承自 Lead 的那条）——
            // 「只给了思考强度、模型跟随 Lead」这种配置靠它补齐 provider/model。
            let fallback;
            try {
              fallback = modelApi.current();
            } catch {
              fallback = undefined;
            }
            const settled = await settleRoute(llmCtx, route, fallback);
            if (settled !== undefined) {
              modelApi.select(settled);
              // 渠道 B 在新宿主上已不再注册（2026-12-14 P5：它会把旧路由提给 agent/request
              // 撞上步进准备已固定的 selection）。list_agents 的模型账本因此改由这里记。
              noteAppliedRoute(agent.id, settled);
            }
          }
        } catch (error) {
          // 覆盖失败只是「这次用继承的路由」，绝不能让队员的 step 死掉。
          recordDiagnostic(`模型/强度覆盖失败（本 step 使用原配置）：${messageOf(error)}`);
        }
        return next();
      }, { prepend: true });
      keepDisposer(disposers, disposer, `角色 ${role ?? name} 的模型/强度覆盖（agent/pre-step）`, notes);
    } catch (error) {
      notes.push(`注册角色 ${role ?? name} 的 pre-step 模型覆盖失败：${messageOf(error)}`);
    }
  }

  // ── 渠道 B：agent/request（**只给旧宿主**；新宿主上绝不改动已固定的选择）─────
  // 2026-12-14 第三轮真机 P5：新宿主（有 agent.model.select）上这条监听器曾经把角色路由
  // 重新提给 agent/request，而官方步进准备早已固定过 selection → :1011 直接抛错整轮作废。
  // 新宿主的路由由 agent/pre-step 的 model.select() 负责；这里不再注册，从根上避免偏离。
  if (modelApi === undefined) try {
    const disposer = agent.ctx.on('agent/request', async (_payload, next) => {
      const resolved = await next();
      try {
        // 每次请求**实时**解析：显式 spawn 参数（钉子）优先，其次读当前角色配置。
        // 注意：这里曾经把「角色配置解析出来的路由」也钉进 spawnRoutes，导致面板上改成「跟随 Lead」
        // 之后已在跑的队员永远用旧模型（用户 2026-10-01 报的 bug）。现在钉子只由显式参数产生，
        // 角色配置每次请求重读（用户在面板上改完，队员下一次请求就生效）。
        const route = memberWantedRoute(name, role);
        if (route === undefined) return resolved;
        const { reasoningEffort: _inherited, ...rest } = resolved ?? {};
        // 只给了强度（没给模型）时：模型用继承了的那份，只换强度。
        const provider = route.provider ?? rest.provider;
        const model = route.model ?? rest.model;
        if (provider === undefined || model === undefined) return resolved;
        let effort;
        if (route.reasoningEffort !== undefined
          && (await effortAdvertised(llmCtx, provider, model, route.reasoningEffort))) {
          effort = route.reasoningEffort;
        }
        // 旧宿主（0.2.0/0.2.1-rc.x）：没有 agent.model、也没有 0.3 的步进准备硬校验，
        // agent/request 是唯一支点，可以直接改请求配置（这条语义不变）。
        const override = { ...rest, provider, model };
        if (effort !== undefined) override.reasoningEffort = effort;
        noteAppliedRoute(agent.id, {
          provider,
          model,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        });
        return override;
      } catch (error) {
        // 覆盖逻辑本身出错时退回未改动的请求配置：宁可少一个覆盖，也不能让队员的请求失败。
        recordDiagnostic(`模型/强度覆盖失败（本次请求使用原配置）：${messageOf(error)}`);
        return resolved;
      }
    });
    keepDisposer(disposers, disposer, `角色 ${role ?? name} 的模型/强度覆盖（agent/request）`, notes);
  } catch (error) {
    notes.push(`注册角色 ${role ?? name} 的模型/强度覆盖失败：${messageOf(error)}`);
  }
}

/**
 * 把一条「想要的路由」结算成一份**可以直接交给 `agent.model.select()` 的完整选择**。
 *
 * 与渠道 B 的区别：select 要的是**完整**选择（官方原话 "Replace the next step's complete
 * selection"，model-selection.ts:71），不吃「只给强度」这种半条；所以这里必须凑齐
 * provider + model。只给了强度时由调用方用继承值补齐（见 settleRoute 的 fallback）。
 *
 * 强度同样过广告校验：模型不广告就**不带这个键**，让适配器自己定默认值。
 *
 * @param ctx - 取 ctx.llm 用。
 * @param route - `{provider?, model?, reasoningEffort?}`。
 * @param fallback - 只给强度时用来补齐 provider/model 的那份（通常是继承来的选择）。
 * @returns 完整选择；凑不齐 provider/model 时 undefined（= 这一步不改选择）。
 */
async function settleRoute(ctx, route, fallback) {
  if (route === null || route === undefined) return undefined;
  const provider = typeof route.provider === 'string' && route.provider.trim() !== ''
    ? route.provider.trim()
    : (typeof fallback?.provider === 'string' && fallback.provider !== '' ? fallback.provider : undefined);
  const model = typeof route.model === 'string' && route.model.trim() !== ''
    ? route.model.trim()
    : (typeof fallback?.model === 'string' && fallback.model !== '' ? fallback.model : undefined);
  if (provider === undefined || model === undefined) return undefined;
  let effort;
  if (typeof route.reasoningEffort === 'string' && route.reasoningEffort !== ''
    && await effortAdvertised(ctx, provider, model, route.reasoningEffort)) {
    effort = route.reasoningEffort;
  }
  return {
    provider,
    model,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  };
}

/**
 * 钉住**本次 spawn 显式给出**的路由（队员名 → 路由）；显式给 undefined 表示清掉旧钉。
 * 由 lib/tools.js 的 spawn_teammate 在 spawn 前调用、spawn 失败时清掉。
 *
 * 注意：只许钉「工具调用里显式写的 provider/model/reasoning_effort」：
 * 角色配置解析出来的路由**不能**钉（钉了就再也不会跟着面板走 —— 2026-10-01 的 bug）。
 * 现在分成两个账本：`spawnRoutes`（显式 provider/model）与 `spawnEfforts`（显式强度），
 * 后者可以单独存在（只覆盖思考强度、模型仍跟随 Lead 或角色配置）。
 *
 * @param name - 队员名。
 * @param route - `{provider?, model?, reasoningEffort?}` 或 undefined（= 清掉该队员的两个钉子）。
 */
export function pinSpawnRoute(name, route) {
  if (typeof name !== 'string' || name === '') return;
  if (route === undefined || route === null) {
    spawnRoutes.delete(name);
    spawnEfforts.delete(name);
    return;
  }
  const hasRoute = typeof route.provider === 'string' && route.provider !== '' && typeof route.model === 'string' && route.model !== '';
  if (hasRoute) spawnRoutes.set(name, { provider: route.provider, model: route.model });
  else spawnRoutes.delete(name);
  if (typeof route.reasoningEffort === 'string' && route.reasoningEffort !== '') spawnEfforts.set(name, route.reasoningEffort);
  else spawnEfforts.delete(name);
}

/**
 * 在**步进准备之前**把队员的模型路由钉进它自己的持久选择里。
 *
 * ── 为什么必须这样做（2026-11-17 真机 session-f0ff263b，P0）────────────────────
 * DSH 0.2.1-alpha.4 起，官方把「每个 step 用哪条路由」在 **preStep 里就固定**了：
 *   `const selection = this.model.current()`
 *   （dsh-agent-loop/src/agent.ts:294，官方原话 "Session 模型选择从下一个步骤开始生效"）。
 *   紧接着的 `agent/request` waterfall（同文件 :636-639）拿到的 seed 就是这条 selection，
 *   而 :641-643 **硬校验**：
 *
 *     if (proposedConfig.provider !== selection.provider || proposedConfig.model !== selection.model)
 *       throw new Error(... "agent/request proposed \"X\" after step preparation fixed \"Y\"; use agent.model.select() before step preparation")
 *
 *   官方升级指南把这件事写成迁移条款：**"`agent/request` 已弃用……不能改变提供方或模型"**
 *  （dsh/docs/upgrade-guide/v0.2.1-alpha.4/session-model-selection/guide.zh.md:16、:23
 *    "不要添加 `agent/request` 监听器"）。
 *
 * 本插件原来**只**在 agent/request 里改 provider/model（installRouteOverride），在旧宿主上
 * 那是唯一支点；在 rc.3 上它必然撞上这道校验 —— 而且撞得**极其致命**：
 *   * 队员的第一个 turn 在 :294 用继承来的 options（Lead 的路由）固定 selection，
 *   * 拦截器把它改成角色配置的路由，
 *   * :641 立刻抛错 → turn/end { kind: 'error' } → 队员**第一次请求就死**。
 * 真机后果（session-f0ff263b：用户在面板上给 12 个角色都配了 marvis/deepseek-v4-pro-external）：
 *   两个队员 cebbfadf/9ff6a9fb 的 turn/end：
 *     `agent/request proposed "marvis/deepseek-v4-pro-external" after step preparation fixed "buddy/hy4flash-free"`
 *   Lead 只看到 "failed before it finished"，完全不知道是**用户自己配的模型**被拒；
 *   它于是改用 subagent 或显式降级到 Lead 的模型 —— 用户「给队员选不同模型」这个功能
 *   **在 rc.3 上等于完全不可用**，而且失败方式是把队员打死。
 *
 * 修法 = 用官方指定的那个口：**在步进准备之前**调 `agent.model.select(selection)`。
 * 它往会话里 append 一条 `model/selection`（dsh-agent/src/model-selection.ts:112-115），
 * 官方的 `AgentModel.current()` 优先读它（:105-110：`recordedSelection()` 先于 options），
 * 于是 preStep 固定下来的 selection 就是角色配置的那条 —— :641 的校验自然通过。
 *
 * 时机：必须在**任何 turn 开始之前**。官方 createAgent 的顺序是
 *   setup(agent.ctx, agent)  →  agents.announce(agent)  →  首次装配
 *   （dsh-agent-loop/src/index.ts:631、:637-638）
 * 而队员的首次 turn 由 startActivation 投递首条 inbox 消息驱动，晚于 announce。所以
 * `ctx.on('agent/created')`（watchAgents 里订阅）与 spawn 后的 forceSyncMember 两条路
 * 都**赶得上**；反过来，任何「等第一次请求来了再改」的做法都晚了。
 *
 * 幂等：官方 `select()` 对「与已记录的相同」是 no-op（model-selection.ts:113），
 * 所以每次 install 都调一遍是安全的，也天然支持「面板上改了模型，下一次请求跟着变」
 * （installRouteOverride 原来的实时语义在 select 这条路上同样成立 —— 每个 turn 的第一
 * 个 step 之前都会重新 select 一次，见 syncMemberRoute）。
 *
 * 失败绝不抛：拿不到 `agent.model`（旧宿主没有这个口）时**静默跳过**，退回原来的
 * agent/request 拦截器行为 —— 旧宿主上那条路是对的，新宿主上这条路是对的，两者共存不冲突
 * （新宿主上拦截器会因为 provider/model 已经一致而什么都不改）。
 *
 * @param agent - 刚创建（尚未开播）的队员 agent。
 * @param route - 本次要钉的路由 `{provider?, model?, reasoningEffort?}`；undefined = 不动。
 * @returns {{applied: boolean, reason?: string}} applied=false 时 reason 说明为什么没钉。
 */
export function pinMemberModelSelection(agent, route) {
  if (agent === undefined || agent === null) return { applied: false, reason: '没有 agent' };
  if (route === null || typeof route !== 'object') return { applied: false, reason: '没有路由' };
  const provider = typeof route.provider === 'string' ? route.provider.trim() : '';
  const model = typeof route.model === 'string' ? route.model.trim() : '';
  // 只给强度（没给模型）时无法 select —— 官方 select 要的是**完整**选择
  // （model-selection.ts:71 "Replace the next step's complete selection"）。
  // 这种情形的模型部分交给调用方补齐（resolveMemberRoute 已经把继承值并进来了）。
  if (provider === '' || model === '') return { applied: false, reason: 'provider/model 不成对，无法在步进准备前固定' };
  const selection = typeof agent.model === 'object' && agent.model !== null && typeof agent.model.select === 'function'
    ? agent.model
    : undefined;
  if (selection === undefined) {
    // 旧宿主（0.2.0 / 0.2.1-rc.x）：没有 agent.model，覆盖只能走 agent/request。
    // 这不是故障，是那一代宿主的事实 —— 不记诊断，避免旧宿主上一片红。
    return { applied: false, reason: '该宿主没有 agent.model.select（旧版本），覆盖仍走 agent/request 拦截器' };
  }
  const effort = typeof route.reasoningEffort === 'string' && route.reasoningEffort !== '' ? route.reasoningEffort : undefined;
  try {
    selection.select({
      provider,
      model,
      ...(effort === undefined ? {} : { reasoningEffort: effort }),
    });
  } catch (error) {
    return { applied: false, reason: 'agent.model.select 抛错：' + messageOf(error) };
  }
  // 记进账本：这条路由**已经真的被固定**进会话选择（下一 step 必然用它），
  // 所以它比 installRouteOverride 记的那份更早、也更可靠（后者在 rc.3 上根本执行不到）。
  noteAppliedRoute(agentIdOf(agent), {
    provider,
    model,
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  });
  return { applied: true };
}

/** 取官方槽位 order；拿不到（官方改了槽位名/没这个槽位）时退回常量，绝不因为一个排序值放弃遮蔽。 */
function sectionOrderOf(scoped, orderKey, fallbackOrder) {
  try {
    if (typeof scoped?.systemPrompt?.getSectionOrder === 'function') {
      const order = scoped.systemPrompt.getSectionOrder(orderKey);
      if (Number.isFinite(order)) return order;
    }
  } catch (error) {
    recordDiagnostic(`读取官方槽位 ${orderKey} 的 order 失败（退回 ${fallbackOrder}）：${messageOf(error)}`);
  }
  return fallbackOrder;
}

/**
 * 在队员作用域里把「它已经拿不到的工具」的用法段清空。
 *
 * 为什么必须有这一步：`tools.restrict` 只过滤**工具 schema**，而「工具怎么用」是各工具行
 * 自己用 `systemPrompt.section` 注册的**独立**提示词段。工具摘了、段还在，系统提示词就会
 * 教队员调用一个它没有的工具——既浪费 token（每个队员都白读一遍），又会诱发注定失败的调用。
 *
 * 做法是**同名遮蔽**：在队员自己的作用域里注册同名段、文本为空。`dsh-system-prompt` 的
 * `merge` 取作用域链上最近的同名段，而 `renderPrompt` 会丢掉渲染后为空的段
 * （dsh-system-prompt/lib/index.js:114 `filter(text => text.length > 0)`），所以祖先那份
 * 文本被真正压掉，不会在成品提示词里留下一个空行。
 *
 * 段名不在上游时（用户关掉了对应 preset 行）只是多注册一个空段，依然被丢弃 → 无害，
 * 因此这里不需要逐项 try/catch，但仍然逐项包一层以免一处异常带走整张队员卡。
 */
function muteToolSections(scoped, notes, disposers) {
  for (const mute of TEAMMATE_SECTION_MUTES) {
    const order = sectionOrderOf(scoped, mute.orderKey, mute.fallbackOrder ?? MUTE_FALLBACK_ORDER);
    try {
      keepDisposer(
        disposers,
        scoped.systemPrompt.section({ name: mute.name, order, text: '' }),
        `${mute.name} 清空段`,
        notes,
      );
    } catch (error) {
      notes.push(`清空 ${mute.name} 段失败（队员仍会看到它的用法说明）：${messageOf(error)}`);
    }
  }
}

/**
 * 任务 id -> 该任务的**冻结验收文件**（P0-A）。
 *
 * 为什么记在这里而不是任务板上：官方 `createTask` / `updateTask` 只认它自己那几个键，
 * 塞一个新键进去要么被丢、要么报错。所以本插件自己记一份；读任务时由 tools.js 回填。
 * 进程内即可 —— 它的用途是**保护正在跑的队员**，重启后没有在跑的队员，也就没有要保护的对象。
 */
const acceptanceFilesByTask = new Map();

/**
 * 记下某条任务的冻结验收文件。
 * @param taskId - 任务 id。
 * @param files - 路径数组；空数组 = 清掉这条记录。
 */
export function recordAcceptanceFiles(taskId, files) {
  if (typeof taskId !== 'string' || taskId === '') return;
  const list = Array.isArray(files)
    ? files.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim())
    : [];
  if (list.length === 0) acceptanceFilesByTask.delete(taskId);
  else acceptanceFilesByTask.set(taskId, list);
}

/**
 * 读某条任务的冻结验收文件（给 tools.js 回填返回值用）。
 * @param taskId - 任务 id。
 * @returns 路径数组（没有记录时为空数组，不是 undefined）。
 */
export function acceptanceFilesOf(taskId) {
  if (typeof taskId !== 'string' || taskId === '') return [];
  const found = acceptanceFilesByTask.get(taskId);
  return Array.isArray(found) ? [...found] : [];
}
/**
 * 队员的**冻结集**：它的任务 write_scopes 之外、且属于「验收文件」的那些路径（P0-A）。
 *
 * 冻结集从哪来 —— 这是 P0-A 落地时最需要交代的一件事：
 *   * 简报里已经要求写「冻结的验收文件（只读）」（lib/playbook.js:75），但那是**自由文本**，
 *     工具层读不到，不能当判据；
 *   * 所以改用一个**已经结构化**的既有来源：任务板的 write_scopes 是这次交付**允许写**的范围，
 *     验收文件按定义就在它之外。于是冻结 = 该队员名下任务的 write_scopes 的补集。
 *
 * 但这只在任务绑定了 write_scopes 时才成立 —— 没绑（或没有任务）时**不冻结任何东西**。
 * 宁可漏拦，也不误拦：一个空冻结集会变成「什么都写不了」，那会把插件变成不可用。
 *
 * @param agentTeams - 官方域服务（拿任务板）。
 * @param agent - 队员 agent（用 id / 名字认领条目）。
 * @param name - 队员名。
 * @returns {{frozen: string[], scopes: string[]}} 冻结集与它对照的写域。
 */

function memberFrozenPaths(agentTeams, agent, name, caller) {
  const empty = { frozen: [], scopes: [] };
  try {
    if (agentTeams === undefined || agentTeams === null || typeof agentTeams.listTasks !== 'function') return empty;
    const id = typeof agent?.id === 'string' ? agent.id : '';
    // ⚠️ 必须传 caller（2026-11-28 第二次真机复测抓出来的）：
    // 官方签名是 listTasks(caller: Agent)，内部 `this.tasks.list(this.ctx.subagents.rootOf(caller))`
    // （asar 内 dsh-agent-team/src/index.ts:147-149）。不传 caller 时 rootOf(undefined) 直接抛
    // TypeError，而这里的 catch 把它吞成「空冻结集」⇒ 守卫静默不装。
    // 第一次修（child is not defined）之后仍然没装上，就是因为这一条 —— 我又静默吞了一次。
    // 补充判据：调用者优先用 Lead（owner），它一定是这棵树的活体成员。
    const readCaller = caller !== undefined && caller !== null ? caller : agent;
    const rows = agentTeams.listTasks(readCaller);
    if (!Array.isArray(rows)) return empty;
    const scopes = [];
    const frozen = [];
    for (const task of rows) {
      if (task === null || typeof task !== 'object') continue;
      if (task.status === 'deleted' || task.status === 'completed') continue;
      // 只认「这个队员自己的」条目：owner 是它（id 或名字都算，不同代际叫法不同）。
      // ⚠️ 2026-11-28 真机 session-70779bb1：reassign 刚返回时任务板上的 ownerId/ownerName
      // **可能还没刷新到这名队员**（CAS 写成功但读回来的快照是旧的），于是这里认领失败、
      // 冻结集为空、守卫静默不装。所以再加一条**账本兜底**：
      // 本插件自己的 acceptanceFilesOf 记录了这条任务的冻结项，而 spawn 时是**按名字**绑的，
      // 名字对得上就说明这条任务属于它（名字在一个团队里永不复用，判据是可靠的）。
      const mineByOwner = (id !== '' && task.ownerId === id)
        || (typeof name === 'string' && name !== '' && task.ownerName === name);
      // 账本兜底：这条任务登记过冻结验收文件，且没被**别的**队员占着。
      // 为什么需要它：reassign 刚返回时任务板快照可能还是旧的（ownerName 尚未刷新），
      // 只按 owner 认领会漏掉；而「本项目自己的账本里有这条任务的冻结项」是更可靠的判据。
      // 不要求 ownerName 相等，是因为那一刻它可能还空着；要求「没有别人的 owner」即可。
      // ⚠️ 2026-11-28：这里必须按**空值**判，不能写 String(task.ownerName ?? '') ——
      // 任务板上 ownerName 未刷新时是 **undefined**，用 String() 会变成字符串 "undefined"，
      // 于是 `owner === ''` 永远不成立，兜底形同虚设（行为断言当场抓到了这个）。
      const owner = typeof task.ownerName === 'string' ? task.ownerName : '';
      const mineByLedger = acceptanceFilesOf(String(task.id)).length > 0
        && (owner === '' || (typeof name === 'string' && name !== '' && owner === name));
      if (!mineByOwner && !mineByLedger) continue;
      const write = Array.isArray(task.writeScopes) ? task.writeScopes : [];
      for (const item of write) {
        if (typeof item === 'string' && item.trim() !== '' && !scopes.includes(item.trim())) scopes.push(item.trim());
      }
      // ⚠️ 必须是「非空数组才用任务板上的，否则回退账本」。
      // 第一版写成 `Array.isArray(x) ? x : 账本`：官方任务板上没有这个键时它是 **undefined** 才回退，
      // 但只要有人传了空数组 `[]`（比如从我们自己的 create 里回填），它就**永远不读账本**，
      // 冻结集为空 → 守卫不装。行为断言当场抓到了（installed:false, frozen:[]）。
      const fromBoard = Array.isArray(task.acceptanceFiles) ? task.acceptanceFiles : [];
      const protect = fromBoard.length > 0 ? fromBoard : acceptanceFilesOf(String(task.id));
      for (const item of protect) {
        if (typeof item === 'string' && item.trim() !== '' && !frozen.includes(item.trim())) frozen.push(item.trim());
      }
    }
    return { frozen, scopes };
  } catch {
    // 任务板读不到不该让队员建不出来（与 list_agents / report_result 同一条纪律）。
    return empty;
  }
}

/**
 * 这名活体 agent **此刻**是不是本团队队员 —— 判断**不依赖 state.installed**。
 *
 * 为什么需要它（2026-11-28 第六轮真机 R6）：agent/disposed 会把 state.installed 里
 * 这条清掉，而宿主在下一个 turn 会重建整个成员作用域。此时如果要判断「该不该重装」，
 * 只能问官方域服务（membership.role === 'teammate'），账本已经不可信了。
 * 拿不到 membership 时**返回 false**（宁可不装，也不给非队员塞团队工具面）。
 *
 * @param agentTeams - 官方域服务（可能不可用）。
 * @param agent - 活体 agent。
 * @returns {boolean}
 */
function isTeammateAgent(agentTeams, agent) {
  if (agentTeams === undefined || agentTeams === null) return false;
  const membership = safeMembership(agentTeams, agent);
  return membership !== undefined && membership.role === 'teammate';
}

/** 队员作用域 -> 它当前那道冻结守卫的 disposer（重装时先卸旧的）。 */
const frozenGuardDisposers = new WeakMap();

/** 卸掉某个作用域上的冻结守卫（没有就什么都不做）。 */
function uninstallFrozenGuard(scoped) {
  const disposer = frozenGuardDisposers.get(scoped);
  if (typeof disposer !== 'function') return;
  try { disposer(); } catch { /* 卸载失败不该影响重装 */ }
  frozenGuardDisposers.delete(scoped);
}

/**
 * 冻结验收文件的**路径级**守卫（2026-11-28，P0-A）。
 *
 * 为什么单开一道 guard，而不是并进上面那个按工具名判的 guard：
 *   * 工具名 deny 是**策略**（这个能力永远不给队员）；
 *   * 冻结文件是**运行时**的（取决于这名队员此刻名下的任务）。
 * 合在一起会让「拒绝理由」既说不清又难测；分开之后两条各自能被变异验证。
 *
 * 边界（与 lib/frozen-guard.js 的文件头同一句，改之前先读）：只拦结构化路径参数，
 * **不拦 pwsh** —— shell 的路径藏在任意命令字符串里，写个正则只会制造虚假安全感。
 *
 * @param scoped - 队员作用域（注册 guard 的地方）。
 * @param agentTeams - 官方域服务（读任务板）。
 * @param agent - 队员 agent。
 * @param name - 队员名。
 * @param notes - 诊断收集数组。
 * @param disposers - 卸载器收集数组。
 * @param caller - 读任务板用的调用者（**必须传**：官方 listTasks(caller) 内部要 rootOf(caller)）。
 * @returns {{installed: boolean, frozen: string[]}}
 */
function installFrozenGuard(scoped, agentTeams, agent, name, notes, disposers, caller) {
  if (typeof scoped?.tools?.guard !== 'function') return { installed: false, frozen: [] };
  const { frozen } = memberFrozenPaths(agentTeams, agent, name, caller);
  if (frozen.length === 0) return { installed: false, frozen: [] };
  // ── cwd 的权威来源（2026-11-28 第三次真机复测）──────────────────────────────
  // 官方会话目录在 agent.session.header.cwd，**不是** session.cwd：
  // asar 内 dsh-working-directory/src/index.ts:105 的 projection init 就是 `header.cwd ?? null`，
  // 而 dsh-tool-fs 的 sessionResolveOptions 走 ctx.workingDirectory.ensure(agent)（:154-175），
  // 它最终读的也是 header.cwd（:167）。
  // 我原来写 `agent?.session?.cwd` —— 那个字段不存在，恒为 undefined；
  // 于是 findFrozenHit 把相对冻结项按 **插件进程的 cwd** 解析，
  // 与队员的真实目录（<会话目录>）无关 ⇒ 绝对路径的写入直接漏判。
  // 真机证据：session-70779bb1 第三轮 seq=375 守卫装上了，seq=47 的 edit 仍然成功。
  // 注意这里**不调** ctx.workingDirectory.ensure()：guard 是同步函数，它是 Promise；
  // 拿 header.cwd 足够，且 findFrozenHit 还有一条 cwd 无关的尾段比对兜底。
  const sessionCwd = agent?.session?.header?.cwd;
  const cwd = typeof sessionCwd === 'string' && sessionCwd !== '' ? sessionCwd : undefined;
  try {
    const guard = (exec) => {
      const reason = frozenGuardReason(exec, frozen, cwd);
      // 冻结拒绝是典型的**决策点**：事后要回答「那次为什么没让改这个文件」。
      // 只记角色名 + 被拒文件 + 工具名，不记正文（台账不记正文是硬纪律）。
      if (typeof reason === 'string' && reason !== '') {
        appendAudit('frozen-denied', {
          role: typeof name === 'string' ? name : undefined,
          tool: typeof exec?.name === 'string' ? exec.name : undefined,
          path: (() => {
            const args = exec?.arguments;
            if (args === null || typeof args !== 'object') return undefined;
            const p = args.file_path ?? args.path;
            return typeof p === 'string' ? p : undefined;
          })(),
        });
      }
      return reason;
    };
    // 重装前先卸上一次的：否则每次 reassign 都叠一道，同一份冻结集被判 N 次。
    uninstallFrozenGuard(scoped);
    const disposer = scoped.tools.guard(guard);
    if (typeof disposer === 'function') {
      disposers.push(disposer);
      frozenGuardDisposers.set(scoped, disposer);
    }
    else notes.push('冻结文件守卫：guard 未返回 disposer，卸载时无法回卷');
    // ⚠️ 这条 note 只在 installMember 的账本（state.installed.diagnostics）里看得到：
    // forceSyncMember 的返回值只有 { ok }，**不带 notes**。所以排查「守卫到底装没装」
    // 要去看 status 文件或 state.installed，不要在这里等一个返回值（2026-11-28 我自己等过）。
    notes.push(`冻结验收文件守卫已装上（${frozen.length} 个冻结项）：write / edit / apply_patch 改它们会被拒`);
    return { installed: true, frozen };
  } catch (error) {
    notes.push(`冻结文件守卫未装上（冻结文件仍可被改，只是会进 changed_files）：${messageOf(error)}`);
    return { installed: false, frozen: [] };
  }
}

/**
 * 当前作用域里，团队工具**是否真的还在**（2026-11-28 第三次真机复测）。
 *
 * 为什么不能只看 state.installed：真机 session-70779bb1 的队员在同一会话的
 * 第二个 turn 里，工具面从 9 个团队工具**退回**官方那 3 个（list_agents/send_message/wait_agent），
 * 而 state.installed 仍然有它 —— 账本说装了，实际作用域里已经没了。
 * 于是 report_result 变成 unknown tool，队员只能改用自由文本汇报。
 * 判据用「注册口还能不能看到这个工具」而不是账本，才能反映真实状态。
 *
 * @param scoped - 队员作用域。
 * @returns 缺了几个（0 = 都在）。
 */
function missingTeamTools(scoped) {
  try {
    const tools = scoped?.tools;
    if (tools === undefined || tools === null || typeof tools.get !== 'function') return 0;
    let missing = 0;
    for (const toolName of MEMBER_TEAM_TOOL_NAMES) {
      let found;
      try { found = tools.get(toolName); } catch { found = undefined; }
      if (found === undefined || found === null) missing += 1;
    }
    return missing;
  } catch {
    return 0;
  }
}
/**
 * 在队员作用域里摘掉它不该有的工具（目标 / 子代理 / Lead 专属开关）。
 *
 * 依据：`ctx.tools.restrict({ deny })`（dsh-tools 的 `restrict(filter)`）过滤的是**继承面**
 * ——全局层 + 作用域链上的祖先层，也就是 preset 行的贡献；本作用域自己注册的不受影响。
 * 这正是官方为「per-child capability filter」留的口子（`view()` 的注释原话），
 * 也是官方 `applyChildComposition` 给子代理装 `toolFilter` 用的同一个 API。
 *
 * 注意：逐名调用而不是一次性传整张名单，因为 `restrict` 对**不存在的名字会抛错**
 * （`names unknown global tool ...`）而不是忽略。逐个调用 + try/catch 后：用户关掉某个
 * preset 行时我们只是少摘一个，绝不会因为一个名字消失就让队员建不出来。
 * 多条 restriction 是**取交集**的，所以逐个调用与一次性调用语义等价。
 *
 * @returns 摘掉的名字（供返回值/状态文件展示）。
 */

function restrictTeammateTools(scoped, notes, disposers) {
  const removed = [];
  if (scoped?.tools === undefined || typeof scoped.tools.restrict !== 'function') {
    notes.push('该作用域没有 tools.restrict，队员仍会拿到 goal/子代理工具');
    return removed;
  }
  const denySet = new Set(TEAMMATE_TOOL_DENY);
  // ── 兜底守卫（2026-10-17 真机 P1，session-00001002 抓出来）───────────────────────
  // restrict 只遮**继承面**（dsh-tools/lib/index.js:2891 的注释原话、:2970-2978 的实现：
  // 先按继承面建 restrictableNames 与 visible，own 层只往 visible 里塞、永不受限）。
  // 而官方 dsh-tool-subagent 把 subagent 注册进**每个 agent 自己的层**
  // （asar 实读 dsh-tool-subagent/lib/index.js:648-659 的 installScoped + ctx.on('agent/created')），
  // 于是 restrict 对它两眼一抹黑：既不抛错（名字确实 known）、也摘不掉。
  // 真机后果（本机 299 个队员会话里 **21 个**中招，00001015/00001011/00001017/00001018/
  // c1914804/cf315233/d3f77f7b 是「重绑后又被装回来」，1126e3e6 等 14 个是「从头就带着」）：
  //   * 队员的模型清单里出现 subagent —— 一个策略上不给它的能力；
  //   * 更糟的是它**跟着整段工具清单进 system**，把 67→80 个工具的文档段重排，
  //     第二次请求的公共前缀因此断在工具文档段（这就是 persona 钉住之后剩下的那处断裂）。
  //     （0.2.0-rc.2 时代 header.tools 只有 run_code，文档段随工具集变化；此处记录的是同一现象的
  //      另一条因果链：能力泄漏本身也该堵。）
  // guard 是官方给的唯一「按 agent 生效、且能拦住 own 层工具」的口子
  // （dsh-tools/lib/index.js:2911-2926 的注释：注册在 agent.ctx 上就只对这名 agent 生效；
  //  :2928-2936 的 guardReason 在**执行前**统一判定，own 层躲不过）。台架已验证它真的拦得住。
  if (typeof scoped.tools.guard === 'function') {
    try {
      const guard = (exec) => (exec !== undefined && exec !== null && denySet.has(exec.name)
        ? `本团队不给队员 ${exec.name}（团队策略：目标 / 子代理 / Lead 专属开关只属于 Lead）`
        : undefined);
      const disposer = scoped.tools.guard(guard);
      if (typeof disposer === 'function') disposers.push(disposer);
      else notes.push('队员工具兜底守卫：guard 未返回 disposer，卸载时无法回卷');
    } catch (error) {
      notes.push(`队员工具兜底守卫未装上（own 层工具将摘不掉）：${messageOf(error)}`);
    }
  } else {
    notes.push('该作用域没有 tools.guard：注册在队员 own 层的工具（如 subagent）摘不掉');
  }
  for (const name of TEAMMATE_TOOL_DENY) {
    try {
      const disposer = scoped.tools.restrict({ deny: [name] });
      if (typeof disposer === 'function') disposers.push(disposer);
      else notes.push(`摘掉工具 ${name}：restrict 未返回 disposer，卸载时无法回卷`);
      removed.push(name);
    } catch (error) {
      // 两种原因要分开说，否则会误导排查（2026-10-16 真机就是这样被绕进去的）：
      //   ① 该 preset 真没有这个工具 —— 正常，少摘一个而已；
      //   ② 这个工具被注册在**队员自己那一层**（不是继承面）—— restrict 按官方语义管不到它，
      //      于是**永远摘不掉**。实测中招的就是 subagent：官方 dsh-tool-subagent 用 installScoped
      //      把它注册进每个 agent 自己的 scoped ctx（asar 实读：scopedInstalls + ctx.on("agent/created")），
      //      而 restrict 的可选名单 view().restrictableNames **只收继承层**（own 层只进 visible）。
      //      台架复现：own 层注册 subagent → restrict 抛 unknown global tool → 之后 visible 仍有它。
      const ownLayer = /unknown global tool/.test(messageOf(error));
      notes.push(ownLayer
        ? `摘不掉工具 ${name}：它注册在该队员**自己的层**里（不在继承面），restrict 按官方语义管不到 —— 这是宿主的真实边界，不是配置错了`
        : `未摘掉工具 ${name}（该名字不在继承面里，通常是这个 preset 没有它）：${messageOf(error)}`);
    }
  }
  return removed;
}

/**
 * 这名队员的会话是否**已经开播** —— 镜像官方 select() 的锁判据。
 * 两代判据（2026-12-14 对 0.3.0-rc.1 asar 实读后补第二条）：
 *   0.2：`boundary.openTurnStartSeq !== null || boundary.lastTurn > 0`
 *   0.3：`turnBoundaryOf(session).openTurnStartSeq !== null
 *         || selectableProjectionHandle.stateOf(session) === 'started'`
 *        （dsh-agent-preset-registry/lib/index.js:33226 附近）
 * 即 0.3 把「已开播」的第二个信号从 lastTurn 换成了 agentPreset 投影的 'started' 态。
 * 少了第二条，0.3 上「会话已开播」会被判成 false → 会去钉 persona、会去换预设，
 * 结果每条都被官方的 locked 拒掉，凭空多造一次翻面。
 *
 * 只用来决定「要不要提前钉 persona」：**不**决定是否调用 select —— 官方那道闸才是裁判，
 * 我们照旧调它、照旧把它的报错记成诊断。读不到投影就当没开播：漏钉的代价是每名队员
 * 一次整段前缀重算（见下面 pinMemberPersona 那笔账），多钉的代价只是一句身份文字。
 *
 * @param projections - ctx.get('sessionProjections')，可能缺席。
 * @param session - 该队员的会话对象，可能缺席。
 * @returns {boolean} true = 官方会拒绝换预设。
 */
function memberSessionStarted(projections, session) {
  if (projections === undefined || session === undefined || typeof projections.stateOf !== 'function') return false;
  let boundary;
  try {
    boundary = projections.stateOf(session, 'turnBoundary');
  } catch (error) {
    return false;
  }
  // 0.2 的两条判据（boundary 缺席时下面还会补 0.3 的投影判据）。
  const byBoundary = boundary !== undefined && boundary !== null && typeof boundary === 'object'
    && (boundary.openTurnStartSeq !== null || boundary.lastTurn > 0);
  if (byBoundary) return true;
  // 0.3 的第二条：`agentPresetSelectable` 投影 = 'started'。
  // asar 实读 dsh-agent-preset-registry/lib/index.js:68-80 ——
  //   key: "agentPresetSelectable"，state ∈ unrecorded | recorded | started，
  //   `apply` 里只在 turn/start 且已是 recorded 时才转 started；official select() 正是读它
  //   （`selectableProjectionHandle.stateOf(session) === 'started'`）。
  // ⚠️ 不是 'agentPreset'（那个键存的是预设 id 字符串，不是开播态）。
  let selectable;
  try {
    selectable = projections.stateOf(session, 'agentPresetSelectable');
  } catch {
    selectable = undefined;
  }
  return selectable === 'started';
}

/**
 * 已经为哪名队员做过「锁后重绑」（recompose / mount）。
 *
 * 为什么需要它（2026-12-14 第二轮真机 session-d710ceb7）：canRecomposeBeforeStart 在真机上
 * 拿不到 agents / turnBoundaryOf，判据恒 false —— 于是「刚 spawn、一次请求都没发」的队员
 * 也被拒绝兜底，永远停在 dispatch-mode（没有 run_code / report_result / team_task_*）。
 * 判据改成「拿不到 = 允许」之后，必须有另一个东西防止**每轮都重绑**（那会反复重算前缀）。
 * 这个 Set 就是那道闸：同一名队员只重绑一次，之后无论判据说什么都不再动。
 */
const recomposedMembers = new Set();

/**
 * 预设重绑诊断的去重账本（2026-12-14 第四轮真机）。
 *
 * 现场：同一名队员每次 install 都往状态文件写一条「预设 ptc 未生效 / 不再重绑」，
 * 一轮跑下来 notes 里同一句话出现五六次，把真正的新信息淹掉了。
 * 同一条结论（队员 + 原文）只落一次；换了结论（成功 → 失败）仍然会各记一条。
 */
const rebindNoticeSeen = new Set();

/**
 * 每名队员**已经写进 notes 的安装回执**（进程内，按 agent id 分桶）。
 *
 * 为什么需要它（2026-12-14 第五轮真机 session-d710ceb7）：官方在 turn 边界会重建队员作用域
 * （agent/disposed + 重新 installMember），而 installMember 每次都会把「呈现档已挂 / 批量调用」
 * 那几行原样再写一遍。实测一轮里 34 条 notes 有 20 条是同一名队员的三行回执重复 4 次，
 * 真正的信息（谁交了什么报告、谁被降级）被挤到最后，排障要翻二十行。
 * 去重口径：**同一条原文只落一次**；装档真的变了（native→ptc）会写新原文，照样各记一条。
 * 按 agent id（= 会话 id，官方永不复用）存，条数上界 = 一个团队出现过的队员数；
 * 插件卸载时随进程一起消失，不落盘、不跨会话。
 */
const memberInstallNotes = new Map();

/**
 * 记一条「每名队员只该看到一次」的操作回执（2026-12-14 第五轮真机 session-d710ceb7）。
 *
 * 为什么需要它：官方在 turn 边界会重建队员作用域 → agent/disposed + 重新 installMember，
 * 于是「呈现档已挂 / 批量调用 / 新 turn 开始时工具面不在」这几行**每轮**原样重写一遍。
 * 实测一轮里 34 条 notes 有 20 条是同一名队员的三行回执重复 4 次 —— 真正要看的
 * 「谁交了报告、谁被降级」被挤到最后。
 * 口径：**同一条原文只落一次**。装档真的变了（native→ptc）原文也变，照样各记一条；
 * 去重的是**重复**，不是**变化**。按 agent id（会话 id，官方永不复用）分桶，不落盘。
 *
 * @param agentId - 队员 agent id。
 * @param text - 要记的整行（含前缀）。
 * @returns {boolean} true = 真的写进去了（false = 这条之前已经记过）。
 */
// 导出仅为 selftest 的行为断言（仓库内没有第二个调用方）：去重语义只能靠行为验证，
// 源码正则证明不了「第二次真的没写」。
export function recordMemberNoteOnce(agentId, text) {
  const key = String(agentId);
  const seen = memberInstallNotes.get(key) ?? new Set();
  if (seen.has(text)) return false;
  // 每个队员最多记住 40 条不同回执：装档变化是有限集，超了说明文案在抖动，
  // 让它回落成「都记」比无限增长安全（DIAGNOSTIC_CAP 仍在兜底）。
  if (seen.size >= 40) seen.clear();
  seen.add(text);
  memberInstallNotes.set(key, seen);
  recordNote(text);
  return true;
}

/**
 * 把这名队员的 persona 钉在**它自己那一层**（同步，跟重绑一起发起）。
 *
 * ── 为什么这一句值这么多钱（2026-10-16 真机量化，读的是 ~/.dsh/sessions 里
 *    143 个插件队员会话的 session.v4.jsonl.zstd）─────────────────────────────────
 * 队员的 persona 原本只由**继承面**给：Lead 的组合一份、角色预设一份，文字不同。
 *   * **143 / 143** 名队员的第一次请求渲染的都是「跟随 Lead」那一版；
 *   * 异步重绑落地后，第二次请求换成角色预设那一版 —— 两版 system 的**最长公共前缀只有
 *     60 字节**（就是官方 harness:identity 那句 "You are an AI agent powered by DeepSeek
 *     Harness."，`dsh-system-prompt/lib/index.js:219-221`），后面 68,016 ~ 75,892 字节的
 *     system、2,126 ~ 59,492 字节的工具清单、以及已经跑出来的整段历史**全部不计入缓存**
 *     （DeepSeek 只认「完整匹配一个已落盘的缓存前缀单元」，见官方 kv_cache 文档）。
 *   * 也就是说：**每一名队员的第一次翻面都会把从第 60 字节往后的整段前缀作废一次**，跟它跑几轮无关。
 *     实测那一档请求的命中率是 **46.3%**（19 次），而前缀没变的续跑是 **95.1%**（8,442 次）。
 *
 * ── 这段账 2026-10-17 的两处更正（我上一轮说错的话）──────────────────────────
 *   1. 「日志里没有 usage，只能做理论分析」是**假话**：`assistant/message.data.usage` 一直带
 *      `cacheReadTokens`（本机 143 个队员会话共 8,606 条 assistant/message，其中 8,603 条带 usage、
 *      8,041 条带 cacheReadTokens）。同一批会话的**实测**命中率是 **94.9%**（`--tail 0`，8,603 次带 usage 的请求；
 *      最近 40 个会话那一档 96.8%），而不是「字节加权 27.6%」那个前缀模型数。
 *      `tools/cache-prefix-audit.cjs` 现在两个口径都报。
 *   2. 「两版只差 persona 那一行」也是假的：真机上两版还差在**工具文档段**（0e572d03：两版工具数
 *      都是 1，system 却 68,016 → 75,511 字节）。所以钉住 persona 的真实收益是把**第一处**分叉从
 *      第 60 字节抬到第一处工具文档差异（逐对实测公共前缀 1,442 ~ 3,033 字节），不是整段复用。
 *
 * ── 为什么是「本层注册同名段」这个手法 ─────────────────────────────────────────
 * `dsh-scope/lib/index.js:177-181` 的 merge：先放全局，再按作用域链**由远及近**逐个
 * `set(name, value)` —— 同一个名字，**最近的一层赢**。persona 的槽位名与 order 是官方公开的
 * （`dsh-persona/lib/index.js:36-41`、`dsh-subagent/lib/index.js:517-521` 给子代理覆盖 persona
 * 用的就是同一个名字），dsh-persona 自己的注释（:8-11）也写明「挂在预设里就是遮蔽部署级
 * persona，与 dsh-subagent 的 per-child persona 同一套路」。所以本包在队员 own 层写一句，
 * 就把「继承面换成哪一份」这件事与第一屏文字解耦了。
 *
 * ── 为什么必须同步、且就挂在重绑的两处 await 之前 ───────────────────────────────
 * 官方没有「装配前」钩子：`systemPrompt.assemble` 在 `dsh-agent-loop/lib/index.js:907`，
 * 它前面没有任何 await 点。而 rebindMemberPreset 被调用的那个 tick 里，直到 select/mount
 * 之前全是同步代码 —— 所以钉在 await 之前一定赶得上第一次装配（declareMemberMode 走的就是
 * 同一个窗口；真机证据：77d30110 的 initial 请求就已经是 1 个工具）。
 *
 * ── 代价（如实）──────────────────────────────────────────────────────────────
 * 队员不再从 persona 那一句里读到「我用的是哪个模型」。模型信息不影响任何行为：工具目录、
 * 能力说明、任务边界都在后面的段里，且 persona 槽位本来就不参与工具装配。
 * **Lead 完全不受影响**：本包只在队员作用域注册，用户主会话的 persona 一个字节都没改。
 *
 * @param agent - 刚创建的队员（取 agent.ctx 与 agent.id）。
 * @param notes - 该队员的安装记录数组。
 * @param disposers - 安装账本（卸载时逆序释放）。
 * @returns {boolean} true = 钉上了。
 */
function pinMemberPersona(agent, notes, disposers) {
  if (!Array.isArray(disposers)) {
    notes.push('persona 未钉住：没有安装账本可登记 disposer（不敢只注册不回卷，队员沿用继承来的 persona）');
    return false;
  }
  const scoped = agent === null || agent === undefined ? void 0 : agent.ctx;
  if (scoped === undefined || scoped === null
    || scoped.systemPrompt === undefined || typeof scoped.systemPrompt.section !== 'function') {
    notes.push('persona 未钉住：该作用域没有 systemPrompt 服务（换预设时这名队员的前缀仍会从第 60 字节翻面）');
    return false;
  }
  try {
    keepDisposer(
      disposers,
      scoped.systemPrompt.section({
        name: MEMBER_PERSONA_SECTION,
        order: MEMBER_PERSONA_ORDER,
        text: MEMBER_PERSONA_PIN,
      }),
      'deployment:persona-prefix 段',
      notes,
    );
    notes.push('persona 已在本层同步钉住（' + MEMBER_PERSONA_PIN + '）：换预设前后这一句逐字节相同，第一处分叉从第 60 字节抬到工具文档段');
    return true;
  } catch (error) {
    // 只有**同一层已有同名段**才会撞（dsh-scope/lib/index.js:27-29 NamedEntries.insert「Insert one
    // unique name」）。那说明官方已经在这名队员自己那层写过 persona（dsh-subagent 的
    // composition.persona 支路），我们不覆盖它 —— 少钉一句只是前缀还会翻面，不许把队员打掉。
    notes.push('persona 未钉住：' + messageOf(error) + '（该作用域已有同名段，沿用它的文本）');
    return false;
  }
}

/**
 * 把一名队员的 agent 预设重绑到角色配置指定的那一份组合（2026-10-15，用户需求）。
 *
 * ── 为什么必须存在 ───────────────────────────────────────────────────────
 * 官方子代理的组合是**硬编码继承父的实时 preset**：
 *   * `dsh-subagent/lib/types/child-agent.js:157-158` 的 applyChildComposition 第一行就是
 *     `childCtx.get(「agentPresets」)?.composeFrom(childCtx, parent.ctx)`；
 *   * 而 `composeFrom(ctx, parent)`（官方 `dsh-agent-preset-registry/lib/index.js:708-718`）只收两个参数，
 *     **没有任何 preset 入口** —— 所以「调度模式的队员也是调度模式」不是我们配错，是官方没给口子。
 * 官方留的口子是**换一个 agent 挂在哪个 standing mount 上**：
 *   * `mount(ctx, id)` / `select(agent, id)`（官方 `dsh-agent-preset-registry/lib/index.js:693-702` / `dsh-agent-preset-registry/lib/index.js:753-771`）
 *     → `recompose` → `bind` → `binding.parent.rebind(新代际.key)`（同文件 `:661-674`）；
 *   * `rebind` 是 dsh-scope 的一等能力（`dsh-scope/lib/index.js:256-262`，注释原话
 *     「Cycle-checked write shared by the bind and every rebind」）；
 *   * 换完立刻生效的机制：`dsh-tools/lib/index.js:2959-2984` 的 view() 每次调用都重走
 *     `layers.chainLayers(scope)` → `scopeChainOf(key)`（`dsh-scope/lib/index.js:162-169`）——
 *     继承面按**读时**的父链算；队员 own 层（我们的团队工具与队员卡段）按自己的 key 存，不受影响。
 *
 * ── 三条不许越过的线 ───────────────────────────────────────────────────────
 * 1. **已开播的会话不许改**：官方 `select()` 自己用 turnBoundary 判（官方 `dsh-agent-preset-registry/lib/index.js:739-745`），
 *    已开播就抛 `agent-preset/locked`。绕过去会让模型历史里的工具与当前工具目录不一致，
 *    还会改写一份已经落盘的历史。所以我们不绕：改不动就记一条「下次派活生效」。
 * 2. **恢复的队员以日志为准，不以面板为准**：官方重建读的是 `agentPreset` 会话投影
 *    （header 起步 + `agent-preset/selected` 推进；官方 `dsh-agent-preset-registry/lib/index.js:31-58` 的注释原话
 *    「Reconstruction reads the agentPreset Session projection, never the header alone」）。
 *    宿主重启后官方 composeFrom 会把它重新挂回 Lead 的组合，所以这里必须把活体**对齐回日志**；
 *    面板上后来改的值只作用于之后新派的队员。
 * 3. **任何失败都不许打掉 spawn**：拿不到服务、预设不存在（换台机器/用户卸了）、那份组合 broken
 *    —— 一律记一条能照着办的诊断，队员保持「跟随 Lead」。与 restrictTeammateTools 同一套纪律。
 *
 * @param ctx - 宿主 ctx（取 agentPresets / sessionProjections）。
 * @param agent - 刚创建的队员 agent。
 * @param role - 由队员名推导出的角色 id（undefined = 推不出角色，不动）。
 * @param notes - 该队员的安装记录数组（异步结果也追加进去，供 status/画布展示）。
 * @param disposers - 安装账本：换继承面会连带换掉第一屏的 persona，所以每次**真的**要换
 *   挂载之前先在本层钉一句 persona（见上面 pinMemberPersona 那段量化）。账本缺席就不钉。
 * @returns Promise<void>（调用方不等待；失败已在内部消化，绝不外抛）。
 */
async function rebindMemberPreset(ctx, agent, role, notes, disposers) {
  const agentPresets = pick(ctx, 'agentPresets');
  const want = resolveRolePreset(peekConfig(), role);
  if (want === undefined && agentPresets === undefined) return;
  if (agentPresets === undefined || typeof agentPresets.composedPreset !== 'function') {
    if (want !== undefined) {
      const line = `队员预设 ${want} 未生效：取不到 agentPresets 域服务（保持跟随 Lead）`;
      notes.push(line);
      recordNote(`队员 ${String(agent?.id)}：${line}`);
    }
    return;
  }
  const live = agentPresets.composedPreset(agent.ctx);
  const projections = pick(ctx, 'sessionProjections');
  const session = agent === null || agent === undefined ? undefined : agent.session;
  let recorded;
  if (session !== undefined && projections !== undefined && typeof projections.stateOf === 'function') {
    try {
      recorded = projections.stateOf(session, 'agentPreset');
    } catch (error) {
      notes.push(`读取队员会话的 agentPreset 投影失败（按无记录处理）：${messageOf(error)}`);
    }
  }
  // 线 2：活体与日志不一致 = 这是宿主重启后恢复的老队员。以日志为准对齐回去，面板不插手。
  if (typeof recorded === 'string' && recorded !== live) {
    if (typeof agentPresets.mount !== 'function') {
      const line = `无法把队员对齐回它记录的预设 ${recorded}（agentPresets.mount 不可用）`;
      notes.push(line);
      recordNote(`队员 ${String(agent?.id)}：${line}`);
      return;
    }
    let line;
    // 这一句必须在这个 await **之前**：mount 会把队员的继承面换到 recorded 那份组合上，
    // 而 persona 是继承面贡献的 —— 不钉住，这名队员的第一次与第二次请求就从第 60 字节分叉。
    pinMemberPersona(agent, notes, disposers);
    try {
      await agentPresets.mount(agent.ctx, recorded);
      line = `按会话记录恢复预设 ${live} → ${recorded}（面板当前值 ${String(want)} 只作用于之后新派的队员）`;
    } catch (error) {
      line = `恢复队员记录的预设 ${recorded} 失败：${messageOf(error)}`;
    }
    notes.push(line);
    recordNote(`队员 ${String(agent?.id)}：${line}`);
    return;
  }
  // ── 2026-11-17：本插件自己把队员的预设定成了 ptc（要 run_code 时）────────────────────
  // 这时 recorded === live === 'ptc'，而面板上写的可能是 'standard'。照下面的逻辑会去
  // select('standard')，官方因会话已开播而 locked，于是记一条「面板改动只对之后新派的队员生效」——
  // **但用户根本没有改过面板**，那条提示会把人引去查一个不存在的手动改动。
  // 所以这里先认出「是我们自己定的」，只如实说明「呈现档需要 ptc executor，本层已挂」。
  if (want === 'standard' && live === 'ptc') {
    const line = '这名队员的组合按呈现档需求定成了 ptc（它比 standard **只多一行** 工具 registry）：'
      + '你要的 run_code 由它提供；工具目录与 standard 完全相同，不需要再切换';
    notes.push(line);
    recordNote(`队员 ${String(agent?.id)}：${line}`);
    return;
  }
  if (want === undefined || want === live) return;
  if (typeof agentPresets.select !== 'function') {
    const line = `队员预设 ${want} 未生效：agentPresets.select 不可用（保持跟随 Lead）`;
    notes.push(line);
    recordNote(`队员 ${String(agent?.id)}：${line}`);
    return;
  }
  // 同上：select 换继承面，persona 跟着换。钉在 await 之前才赶得上第一次装配。
  // 但**只有真的会换才钉**：官方 select() 自己用 turnBoundary 判「会话已开播」
  // （dsh-agent-preset-registry/lib/index.js:755-759），已开播就必然抛 locked、什么也不会换 ——
  // 那种情况下钉一句 persona 只会凭空多出一次翻面。select 仍是唯一裁判（它的错误照旧走下面）。
  if (!memberSessionStarted(projections, session)) pinMemberPersona(agent, notes, disposers);
  try {
    await agentPresets.select(agent, want);
    const line = `队员预设已切换为 ${want}（原本跟随 Lead = ${String(live)}）；只影响这一名新队员`;
    notes.push(line);
    recordNote(`队员 ${String(agent?.id)}：${line}`);   // recordNote 本身就是信息通道（同文件 :246），没有 kind 参数
  } catch (error) {
    const text = messageOf(error);
    if (/locked|already started/iu.test(text)) {
      // ── 已开播锁的兜底（2026-12-14 真机 session-d710ceb7 的第二个 P0）──────────
      // 官方 select() 在 `openTurnStartSeq !== null` **或** 可选择性投影是 'started' 时
      // 抛 agent-preset/locked（dsh-agent-preset-registry/lib/index.js:838）。原来我们只记
      // 一条「未生效」就放弃了 —— 而真机上这名队员**刚 spawn 完、一次请求都还没发**，
      // 它照样被判 started（投影在会话建立时就写了），于是：
      //   * 配置里 preset:"ptc" 的队员永远停在 dispatch-mode；
      //   * 它拿到的工具面就是原生全套（127 项），**没有 run_code / report_result / team_task_***。
      // 官方自己留了另一条路：`recompose(ctx, id)`（:817）= mount + emit("tools/change")，
      // **不检查锁**、并且会通知工具面观察者（PTC binding 也随之重算）。
      // 所以锁死时用它兜底；没有 recompose 就退 mount（只挂组合、不 emit）。
      // 但**不能无条件**绕过：官方 recompose 的契约原文是「Rebind an Agent **whose preset can
      // still change**; the caller owns that check」（:812-813）。所以只在「这一轮还没开」
      // 时兜底 —— 那正是刚 spawn、一次请求都还没发的队员；已经跑过的会话保持原样。
      // ⚠️ 2026-12-14 第二轮真机（session-d710ceb7）打回过一版：当时把「这一轮还没开」
      // 当成**硬门**（canRecomposeBeforeStart 必须为 true 才兜底）。而真机上 installMember 是在
      // turn/start **之后**跑的，那时 openTurnStartSeq 早就不为 null —— 判据恒 false，
      // notes 于是每次都写「宿主没有 recompose/mount 可兜底」，队员永远停在 dispatch-mode。
      // 现在的规矩：**安全**（判据为真）**或**从没为这名队员重绑过，都允许兜底 ——
      // 后者覆盖「刚 spawn 完、一次请求都没发」这个真实场景，而进程内 recomposedMembers
      // 保证每人只重绑一次，不会每轮都重算前缀。
      const memberId = String(agent?.id ?? '');
      const mayRebind = canRecomposeBeforeStart(ctx, agent)
        || (memberId !== '' && !recomposedMembers.has(memberId));
      const fallback = !mayRebind ? undefined
        : (typeof agentPresets.recompose === 'function'
          ? (id) => agentPresets.recompose(agent.ctx, id)
          : (typeof agentPresets.mount === 'function' ? (id) => agentPresets.mount(agent.ctx, id) : undefined));
      if (fallback !== undefined) {
        // ⚠️ 2026-12-14 第三轮真机（session-d710ceb7）：以前这里在 await fallback() **之后**才
        // pinMemberPersona —— 太晚了。官方在重绑的 await 期间就完成第一次装配，persona 已经
        // 按旧的继承面渲染完了。必须在调用之前钉（与上面 mount 恢复那条路一致）。
        // 另外：recomposedMembers 只在**成功之后**记账 —— 失败还记账的话，下一次 sync 会认为
        // 「这名队员已经重绑过」而不再尝试，永远停在 dispatch-mode（真机 notes 里连续三条
        // 「未生效」就是这么来的：第一次失败记了账，后面全被 mayRebind=false 拒绝）。
        try {
          pinMemberPersona(agent, notes, disposers);
          const applied = await fallback(want);
          if (memberId !== '') recomposedMembers.add(memberId);
          const appliedId = applied !== null && typeof applied === 'object' && typeof applied.id === 'string' ? applied.id : want;
          const line = `队员预设 ${want} 已挂上（官方 select 因「会话已开播」锁住，改用 ${typeof agentPresets.recompose === 'function' ? 'recompose' : 'mount'} 直接组合）：这次拿到的是 ${appliedId} 的工具面；官方不改写会话记录，下次 resume 仍以记录为准`;
          notes.push(line);
          recordNote(`队员 ${String(agent?.id)}：${line}`);
          return;
        } catch (fallbackError) {
          const line = `队员预设 ${want} 锁死后兜底也失败：${messageOf(fallbackError)}（保持 ${String(live)}）`;
          notes.push(line);
          recordNote(`队员 ${String(agent?.id)}：${line}`);
          return;
        }
      }
    }
    // ── 2026-12-14 第四轮真机：这条措辞原来把「已经成功重绑过」也写成「未生效」──────
    // 现场：builder-p4 先有一条「预设 ptc 已挂上（recompose）」，之后每次 install 都再写
    // 一条「未生效：…且宿主没有 recompose/mount 可兜底」—— 同一件事两种相反的说法。
    // 真相是 recomposedMembers 已经记过账，mayRebind=false 只是「不再重复动」，不是失败。
    const memberKey = String(agent?.id ?? '');
    const alreadyRebound = memberKey !== '' && recomposedMembers.has(memberKey);
    const line = alreadyRebound
      ? `队员预设 ${want} 本轮不再重绑：早前已用 recompose 直接组合挂过一次（官方不改写会话记录，下次 resume 仍以记录为准）；当前保持 ${String(live)}`
      : (/locked|already started/iu.test(text)
        ? `队员预设 ${want} 未生效：这名队员的会话已经开播（官方锁定切换，且宿主没有 recompose/mount 可兜底），保持 ${String(live)}`
        : `队员预设 ${want} 未生效：${text}（这个 id 可能没装、或那份组合挂载失败；队员保持 ${String(live)}）`);
    notes.push(line);
    if (!rebindNoticeSeen.has(memberKey + '\u0000' + line)) {
      rebindNoticeSeen.add(memberKey + '\u0000' + line);
      recordNote(`队员 ${memberKey}：${line}`);
    }
  }
}


/**
 * 由 turn/start 事件里的 session 找回**活体队员 agent**（用于跨 turn 的模型修复）。
 * @param ctx - 全局 ctx。
 * @param agentId - 会话/agent id。
 * @returns {{ agent: object, name: string }|undefined}
 */
function liveTeammateFor(ctx, agentId) {
  if (typeof agentId !== 'string' || agentId === '') return undefined;
  let live;
  try {
    live = liveAgentsQuiet(ctx).find((candidate) => agentIdOf(candidate) === agentId);
  } catch {
    live = undefined;
  }
  if (live === undefined || live === null) return undefined;
  let name;
  try {
    const teams = agentTeamsOf(ctx);
    if (isTeammateAgent(teams, live)) {
      const subs = subagentsOf(ctx);
      if (subs !== undefined && typeof subs.namesOf === 'function') {
        const names = subs.namesOf(live);
        if (typeof names?.self === 'string' && names.self !== '') name = names.self;
      }
    }
  } catch {
    name = undefined;
  }
  const entry = state.installed.get(agentId);
  if (name === undefined && typeof entry?.name === 'string' && entry.name !== '' && entry.name !== 'lead') name = entry.name;
  if (name === undefined || name === 'lead') return undefined;
  return { agent: live, name };
}

/**
 * 在 turn/start（preStep 之前）把 model.selection 对齐到本插件现在想要的路由。
 *
 * P5（2026-12-14 第三轮真机 session-d710ceb7）：`dsh-agent-loop` 的 `preStep()` 在派发
 * `agent/pre-step` **之前**就执行了 `const selection = this.model.current()`（:710），
 * 所以我们在 pre-step 监听器里的 `model.select()` 对当前 step 太晚，只能影响下一步。
 * turn/start 在 preStep 之前（:749 vs :760），在这里同步写 model.select() 才赶得上当前步。
 * 拿不准的 reasoningEffort（未确认广告）不写，交给 pre-step 的 settleRoute 强筛；
 * 失败只记诊断，绝不影响 turn。
 * @param ctx - 全局 ctx。
 * @param session - 事件上的 session。
 * @returns {void}
 */
export function repairMemberModelSelection(ctx, session) {
  try {
    const agentId = typeof session?.id === 'string' ? session.id : undefined;
    if (agentId === undefined) return;
    const found = liveTeammateFor(ctx, agentId);
    if (found === undefined) return;
    const { agent, name } = found;
    const role = deriveRole(name);
    const route = memberWantedRoute(name, role);
    if (route === undefined) return;
    const selection = typeof agent.model === 'object' && agent.model !== null && typeof agent.model.select === 'function'
      ? agent.model : undefined;
    if (selection === undefined) return;
    let current;
    try { current = selection.current(); } catch { current = undefined; }
    const provider = typeof route.provider === 'string' && route.provider !== '' ? route.provider : current?.provider;
    const model = typeof route.model === 'string' && route.model !== '' ? route.model : current?.model;
    if (provider === undefined || model === undefined) return;
    // 只写已确认被模型广告的强度（缓存命中才带）；未缓存的留给 pre-step settleRoute。
    let effort;
    if (typeof route.reasoningEffort === 'string' && route.reasoningEffort !== '') {
      const cached = advertisedEfforts.get(provider + '\u0000' + model);
      if (cached !== undefined && cached.has(route.reasoningEffort)) effort = route.reasoningEffort;
    }
    if (effort === undefined && current !== undefined && current !== null && current.provider === provider && current.model === model) {
      // provider/model 没变：保留当前强度（可能刚在 pre-step 被筛过），不制造无谓的 append。
      return;
    }
    const wanted = { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
    if (current !== undefined && current !== null && current.provider === wanted.provider && current.model === wanted.model
      && (current.reasoningEffort ?? undefined) === (wanted.reasoningEffort ?? undefined)) return;
    selection.select(wanted);
    recordNote('队员 ' + agentId + '：新 turn 开始时把模型选择对齐到当前路由 ' + provider + '/' + model + (effort === undefined ? '' : ' (' + effort + ')'));
  } catch (error) {
    recordDiagnostic('新 turn 模型选择自愈失败（已吞掉）：' + messageOf(error));
  }
}

/**
 * 这一名队员现在能不能安全地**换组合**（recompose / mount）。
 *
 * 为什么要这个判据（2026-12-14 真机 session-d710ceb7）：
 *   官方 `select()` 在 `openTurnStartSeq !== null` **或** 可选择性投影是 'started' 时抛
 *   `agent-preset/locked`（dsh-agent-preset-registry :838）。而刚 spawn 完、一次请求都没发的
 *   队员**照样落在 'started' 那一侧**（投影在会话建立时就写了）—— 于是配置里的 preset 永远不生效，
 *   队员拿到的就是原生全套（127 项），没有 run_code / report_result / team_task_*。
 *   官方自己留了 `recompose`（:817 = mount + emit tools/change，不检查锁），但它的契约原文是
 *   「Rebind an Agent **whose preset can still change**; the caller owns that check」（:812-813）——
 *   也就是说「该不该绕过」由调用方判。
 *
 * 判据：`agents.turnBoundaryOf(session).openTurnStartSeq === null`（这一轮还没开）。
 * 拿不到 agents 服务、或这个宿主的 turnBoundaryOf 形状不对时**一律返回 false**（不冒险）——
 * 宁可保持原组合、只记一条原因，也不去改一个可能正在跑的会话。
 *
 * @param ctx - 宿主 ctx。
 * @param agent - 目标队员。
 * @returns {boolean}
 */
function canRecomposeBeforeStart(ctx, agent) {
  // ⚠️ 默认值从 false 改成 true（2026-12-14 第二轮真机）：原来「拿不到信息 = 不许兜底」，
  // 而真机上 agents / turnBoundaryOf 恰恰拿不到（队员作用域的 ctx 上没有），于是判据恒 false。
  // 语义纠正：这个函数回答的是「**现在换组合安全吗**」，不是「有没有资格换」。
  // 拿不到信息时，真正的保护是调用方的 recomposedMembers（每人只重绑一次），
  // 而不是把一个说不清的 false 当成禁止。
  if (agent === undefined || agent === null || agent.session === undefined || agent.session === null) return true;
  let agents;
  try {
    agents = typeof pick === 'function' ? pick(ctx, 'agents') : undefined;
  } catch {
    return true;
  }
  if (agents === undefined || agents === null || typeof agents.turnBoundaryOf !== 'function') return true;
  try {
    const boundary = agents.turnBoundaryOf(agent.session);
    if (boundary === undefined || boundary === null) return true;
    return boundary.openTurnStartSeq === null;
  } catch {
    return true;
  }
}

/**
 * 在**队员自己那一层**同步声明呈现档（'native' | 'ptc' 两档）。
 *
 * ── 机制三代（2026-12-14 对 0.3.0-rc.1 asar 实读后重写）────────────────────────
 *   0.2.0/0.2.1：`tools.presentAs(mode)` 写本层 layer（presentAs/modeFor）。
 *   0.2.2-rc.1～0.2.3：官方删掉 mode 字段与 presentAs，改成**按作用域挂 executor 插件**
 *     （`@deepseek-ai/dsh-tool-executor-{native,ptc}`，`setExecutor()` / `selectExecutor()`）。
 *   0.3.0-rc.1 起：再换成**按作用域选一个 root registry**
 *     （`@deepseek-ai/dsh-tool-registry-{native,ptc}`，`ctx.tools.setRoot()` / `selectRoot()`）。
 *     asar 实读：`dsh-tools/lib/index.js:721` → "Only one root tool registry may be installed
 *     in each scope"；`selectBaseRoot(scope)` 沿 `scopeChainOf(scope)` 找最近一层，语义仍是
 *     「最近作用域赢」，所以本包的同步挂载策略**不需要变**，只是包名与守卫变了。
 * 本插件的等价做法：激活期用宿主 Loader（`ctx.get('loader').import`，与官方 preset 行同一条
 * 解析路径）把候选包预热成模块对象缓存住（新名优先、旧名兜底，见 REGISTRY_PACKAGES），
 * 队员安装时**同步** `scoped.plugin(registryModule)` —— 与官方（已 @deprecated 的）
 * dsh-agent-tool-presentation 的 apply 内部实现完全同形（它的 apply 就是
 * `ctx.plugin(mode === 'native' ? NativeToolRegistry : PtcToolRegistry)`）。
 * 预热必须在激活期完成：队员安装路径是同步的
 * （官方在 agent/created 后立刻装配首次提示词，dynamic import 的 await 等不起）。
 *
 * 为什么必须同步：官方在 `agent/created` 之后没有任何可 await 的装配前钩子
 * （`systemPrompt.assemble` 在 dsh-agent-loop/lib/index.js:907，前面没有 await 点），
 * 而预设重绑 rebindMemberPreset 是异步的。所以「等重绑把档带过来」会让**第一次请求**
 * 用着继承来的组合跑 —— 2026-10-16 真机就是这么让 researcher-ops 白跑一轮：
 * 它的第一次请求是 76 个工具、无 run_code、无 ops_batch/ops_result，于是它断定「通路没通」，
 * 下一轮才自我更正。
 *
 * 守卫两条（都遵循同一条纪律：与其装空壳，不如不装并如实记一条）：
 *   1. 只有 **非 native** 档才需要 PTC 运行时 —— PTC registry 的 inject 含 `ptcRuntime`，
 *      而执行期 `requirePtcRuntime` 拿不到就抛 'mode "ptc" requires a PTC runtime'
 *      （0.3 asar 实读 dsh-tool-registry-ptc/lib/index.js 的同名函数）。缺 runtime 时
 *      run_code 永远不会出现（ops 的 purePtc 判据也依赖这个诚实性）。
 *   2. 0.3 的 PTC registry inject 还含 `systemPrompt`；作用域看不到它时 cordis 不会
 *      激活这个插件 —— 挂上也不生效。
 * @param ctx - 宿主 ctx（探 ptcRuntime 在不在）。
 * @param agent - 刚创建的队员。
 * @param mode - 要声明的呈现档（'native' | 'ptc'）。
 * @param who - 诊断里用的身份串。
 * @param notes - 该队员的安装记录数组。
 * @param disposers - 安装账本（卸载时逆序释放）。
 * @returns {boolean} true = 声明成功。
 */
/*
 * 同步把一个呈现档 root registry 挂进队员作用域（2026-12-14 第四轮真机）。
 *
 * 为什么不能只靠 `ctx.plugin(registry)`：cordis 的 plugin fiber 是异步激活的，而
 * `ToolStep.capture()` 在 `preStep` 里**先抓工具快照**（dsh-agent-loop:713），随后
 * `execute()` 用 `root.get(name) === step.declarations[i]` 判可调用（dsh-tools:837）。
 * root 在快照之后才 setRoot ⇒ 这一步所有 entry 的身份都变了 ⇒ 第一次调用判 UNKNOWN_TOOL，
 * 模型原样重试（下一步重新 capture）就成功。真机证据：tester-p4 首个 `pwsh`、verify-p4
 * 每轮首个 `run_code` 都是这个形状。
 *
 * 官方两档的 apply 都是纯同步的（见 registry-native/lib/index.js:13-15、
 * registry-ptc/lib/index.js:1423-1429 → mountRoot() → ctx.effect 一路同步到 setRoot），
 * 所以这里直接构造并挂载，拿到的 disposer 与 ctx.plugin 的效果相同。
 *
 * @param scoped - 队员自己的 ctx。
 * @param mode - 'native' | 'ptc'。
 * @param executor - 预热好的 registry 模块命名空间（含 NativeToolRegistry / PtcToolRegistry）。
 * @param notes - 安装记录。
 * @param disposers - 卸装账本。
 * @returns {boolean} true = 已同步挂上。
 */
// 导出仅为 selftest/变异闸门（仓库内没有第二个调用方）：它的正确性只能靠「同步落地」
// 这个行为断言，不能靠源码正则。
export function mountRootRegistryNow(scoped, mode, executor, notes, disposers) {
  try {
    const tools = scoped === null || scoped === undefined ? void 0 : scoped.tools;
    if (tools === undefined || tools === null || typeof tools.setRoot !== 'function') return false;
    if (mode === 'native') {
      const Registry = executor === null || executor === undefined ? void 0 : executor.NativeToolRegistry;
      if (typeof Registry !== 'function') return false;
      const dispose = tools.setRoot(new Registry());
      keepDisposer(disposers, dispose, 'tools.setRoot(native)', notes);
      return true;
    }
    const Registry = executor === null || executor === undefined ? void 0 : executor.PtcToolRegistry;
    if (typeof Registry !== 'function') return false;
    const registry = new Registry(scoped, { name: 'run_code', host: 'bound' });
    if (registry === null || registry === undefined || typeof registry.mountRoot !== 'function') return false;
    const dispose = registry.mountRoot();
    keepDisposer(disposers, dispose, 'ptc-tool-registry.mountRoot()', notes);
    return true;
  } catch (error) {
    notes.push(`同步挂载 ${mode} root registry 未成（回落到 ctx.plugin）：${messageOf(error)}`);
    return false;
  }
}

function declareMemberMode(ctx, agent, mode, who, notes, disposers) {
  const scoped = agent === null || agent === undefined ? void 0 : agent.ctx;
  // ⚠️ 只有 **非 native** 档才需要 PTC 运行时（语义沿用 2026-10-21）：
  // native executor 不需要任何程序运行时；ptc executor 缺 runtime 时永远注册不出 run_code。
  if (mode !== 'native' && pick(ctx, 'ptcRuntime') === undefined) {
    const line = `呈现档 ${mode} 未声明：这个部署里没有 PTC 运行时（ptcRuntime），队员沿用继承来的档`;
    notes.push(line);
    recordNote(`${who}：${line}`);
    return false;
  }
  const executor = mode === 'native' ? executorModules.native : executorModules.ptc;
  const executorPkg = executorModules.packageName[mode];
  const tools = scoped === undefined || scoped === null ? void 0 : scoped.tools;
  // 双路声明口：0.2.2-rc.1 起官方走 executor 挂载（首选）；0.2.0/0.2.1 的宿主
  // （peerDependencies 覆盖区间，tools.presentAs 仍在）走旧的 per-scope 声明口。
  // 集成测试台架加载的 junction dsh-tools 就是旧形态，所以这条回落必须保留 ——
  // 否则台架只能测到「降级」，测不到真实安装路径的行为。
  const legacyPresentAs = tools !== undefined && typeof tools.presentAs === 'function';
  if (executor === undefined && !legacyPresentAs) {
    const line = `呈现档 ${mode} 未声明：registry/executor 模块没有预热成功（${executorModules.state}），队员沿用继承来的档`;
    notes.push(line);
    recordNote(`${who}：${line}`);
    return false;
  }
  if (scoped === undefined || scoped === null || typeof scoped.plugin !== 'function') {
    const line = `呈现档 ${mode} 未声明：这个作用域取不到 ctx.plugin（无法挂 registry），队员沿用继承来的档`;
    notes.push(line);
    recordNote(`${who}：${line}`);
    return false;
  }
  // ── 0.3.0-rc.1 的额外守卫：PTC registry 的 inject 含 systemPrompt ────────────────
  // asar 实读 dsh-tool-registry-ptc/lib/index.js: `inject = ['tools','systemPrompt','ptcRuntime']`。
  // 缺 systemPrompt 时 cordis 根本不会激活这个插件 —— 挂上去也是个不生效的空壳，
  // 队员会「以为有 run_code」。与其装空壳，不如不装并如实记一条（与 ptcRuntime 守卫同一纪律）。
  const isRegistry = modeKindOf(mode, executorPkg) === 'registry';
  if (isRegistry && mode !== 'native' && (scoped === undefined || scoped === null || scoped.systemPrompt === undefined)) {
    const line = `呈现档 ${mode} 未声明：这个作用域看不到 systemPrompt（0.3 的 PTC registry 的 inject 含它），`
      + '挂上也激活不了，队员沿用继承来的档';
    notes.push(line);
    recordNote(`${who}：${line}`);
    return false;
  }
  try {
    if (executor !== undefined) {
      // ── 2026-12-14 第四轮真机（session-d710ceb7 / tester-p4 & verify-p4）────────────
      // 现象：每名队员**每一轮**的第一次工具调用报 `Error: unknown tool "X"`，原样重试即成功
      //（tester-p4 的 pwsh、verify-p4 的 run_code 都能复现；native / ptc 两档都有）。
      // 根因：`ctx.plugin(registry)` 走 cordis fiber，setRoot 落在 `ToolStep.capture()`
      //（dsh-agent-loop:713，preStep 里先抓快照）**之后**；那一步声明的 entry 对象与 root
      // 重新解析出来的不是同一个，dsh-tools 的 execute() 用 `===` 比对
      //（dsh-tools/lib/index.js:837），于是整步判 UNKNOWN_TOOL；下一步重新 capture 就正常。
      // 官方两个 registry 的 apply 都是**同步**的（native: `ctx.tools.setRoot(new NativeToolRegistry())`；
      // ptc: `new PtcToolRegistry(...).mountRoot()` → `ctx.effect` 一路同步到 setRoot），
      // 所以直接调它们：root 在 turn/start 同步落地，赶得上 capture。
      const mounted = mountRootRegistryNow(scoped, mode, executor, notes, disposers);
      if (mounted === true) {
        notes.push(mode === 'native'
          ? `原生档已在本层同步挂 native ${isRegistry ? 'root registry' : 'executor'}（${executorPkg}）：第一次请求就是全套原生工具、没有 run_code，不等异步预设重绑`
          : `纯 PTC 档已在本层同步挂 ptc ${isRegistry ? 'root registry' : 'executor'}（${executorPkg}）：第一次请求就是纯 PTC 组合，不等异步预设重绑`);
        return true;
      }
      // 同步挂载失败时先看「这个作用域是不是已经有一个 root」：官方每作用域只准一个
      // （dsh-tools:722），这时再走 ctx.plugin 只会以同样的方式失败（而且是在 fiber 里抛，
      // 更难定位）。如实记一条「沿用已有档」就够 —— 它本来就是最近作用域赢。
      const rootReady = (() => {
        try { scoped.tools.getAll(agent); return true; } catch { return false; }
      })();
      if (rootReady === true) {
        const line = `呈现档 ${mode} 未在**本层**声明：这个作用域已经有一个 root registry（官方每作用域只准一个），队员沿用它的档`;
        notes.push(line);
        recordNote(`${who}：${line}`);
        return false;
      }
      // 回落：老宿主、或官方改了导出形状时，才走 ctx.plugin（它是异步的，可能仍有一次竞态，
      // 但至少不会「挂不上就干脆不挂」）。诊断里明确写出这是回落，便于下次真机定位。
      const fork = scoped.plugin(executor);
      // 挂载是 cordis 子 fiber：随队员作用域销毁自动回卷；这里再记一笔 best-effort，
      // 供 uninstall 主动回卷（runDisposer 会吞掉并记录清理失败）。
      keepDisposer(disposers, () => { try { fork?.dispose?.(); } catch { /* 卸载失败交由诊断，不打断回卷 */ } }, `ctx.plugin(${isRegistry ? 'tool-registry' : 'tool-executor'}-${mode})`, notes);
      notes.push((mode === 'native'
        ? `原生档已在本层挂 native ${isRegistry ? 'root registry' : 'executor'}（${executorPkg}）：第一次请求就是全套原生工具、没有 run_code，不等异步预设重绑`
        : `纯 PTC 档已在本层挂 ptc ${isRegistry ? 'root registry' : 'executor'}（${executorPkg}）：第一次请求就是纯 PTC 组合，不等异步预设重绑`)
        + '（回落 ctx.plugin：root 可能在第一步之后才落地，第一步的第一次工具调用可能报一次 unknown tool）');
      return true;
    }
    // 旧宿主回落：presentAs 仍在（0.2.0/0.2.1），modeFor「最近的一层赢」语义一致。
    keepDisposer(disposers, tools.presentAs(mode), `tools.presentAs(${mode})`, notes);
    notes.push(mode === 'native'
      ? '原生档已在本层同步声明（native，旧宿主 presentAs 口）：第一次请求就是全套原生工具、没有 run_code，不等异步预设重绑'
      : `纯 PTC 档已在本层同步声明（${mode}，旧宿主 presentAs 口）：第一次请求就是纯 PTC 组合，不等异步预设重绑`);
    return true;
  } catch (error) {
    // 三种撞法，措辞分开说（混在一起会让人以为是插件自己的 bug）：
    //   * 0.3 registry：同一作用域已选过 root（官方原文 "Only one root tool registry may be
    //     installed in each scope"，dsh-tools/lib/index.js:721）
    //   * 0.2.2 executor：同一作用域已挂过 executor（"Only one tool executor may be registered
    //     in each scope"）
    //   * 0.2.0/0.2.1 presentAs：同一层已经声明过一档（dsh-tools:2815）
    // 宁可少一档，也不许把队员打掉。
    const text = messageOf(error);
    const why = /Only one root tool registry/u.test(text)
      ? '（这个作用域已经选过一个 root registry：0.3 每作用域只准一个）'
      : /Only one tool executor|Only one tool host registry/u.test(text)
        ? '（这个作用域已经挂过一个 executor/host registry：官方每作用域只准一个）'
        : '';
    const line = `呈现档 ${mode} 未声明：${text}${why}`;
    notes.push(line);
    recordNote(`${who}：${line}`);
    return false;
  }
}

// ── 呈现档 root registry 预热缓存（0.3.0-rc.1 registry 机制的模块来源）─────────────
// 官方把呈现档改成「按作用域选一个 root registry 插件」后，presentAs 与 executor 一起没了；
// 等价物是拿到 `@deepseek-ai/dsh-tool-registry-{native,ptc}` 的模块对象并 ctx.plugin 挂进队员作用域。
// 这两个包只在宿主 app.asar 闭包里（profiles/node_modules 没有），磁盘 require 解析不到；
// 唯一正路是宿主 Loader（`ctx.get('loader').import`）—— 与官方 preset 行挂载同一条解析路径。
// 预热在插件激活期发起（lib/index.js apply 的第 0 步）：队员安装是同步路径，等不起 import。
//
// ── 双代包名（2026-12-14，0.3.0-rc.1 适配）────────────────────────────────────
// 0.3 的包叫 tool-registry-*，0.2.2-rc.1 的包叫 tool-executor-*，两者**不同时存在**：
// 本机 0.3.0-rc.1 的 asar 里递归扫 tool-{registry,executor}* 只命中
// dsh-tool-registry-native / dsh-tool-registry-ptc（tool-executor-* 零命中）。
// 所以按「新名优先、旧名兜底」的顺序逐个试，**把实际命中的包名记进诊断**，
// 让「用户拨的开关」和「真正挂上的 registry」成为两件看得见的事。
/** 呈现档候选包名：顺序 = 优先 0.3 的 registry，命中不了再退回 0.2 的 executor。 */
const REGISTRY_PACKAGES = Object.freeze({
  native: ['@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-tool-executor-native'],
  ptc: ['@deepseek-ai/dsh-tool-registry-ptc', '@deepseek-ai/dsh-tool-executor-ptc'],
});
/** `阶段 → 0.3 名 / 0.2 名` 的第二个键，用于诊断措辞（registry vs executor）。 */
function modeKindOf(mode, packageName) {
  return String(packageName).includes('tool-registry') ? 'registry' : 'executor';
}
// `packageName` = 实际命中的包名（诊断与 disposer 标签用它）；undefined = 没预热成功。
const executorModules = { native: undefined, ptc: undefined, packageName: { native: undefined, ptc: undefined }, state: 'pending' };

/**
 * 激活期预热两个呈现档 executor 模块（lib/index.js apply 的第 0 步调用）。
 *
 * 失败语义：任何一步失败都只记诊断并把对应槽位留空 —— declareMemberMode 会走
 * 「registry 模块没有预热成功」的诚实降级路（队员沿用预设带来的档），绝不抛错、
 * 绝不影响插件加载。state 取值：pending（还没跑）/ loading / ready / unavailable。
 *
 * 每一档按 REGISTRY_PACKAGES 的顺序逐个试包：0.3 的 tool-registry-* 优先，
 * 0.2.2 的 tool-executor-* 兜底。首个「能 import 且形状是 cordis 插件」的胜出，
 * 命中的包名记进 executorModules.packageName 与诊断（registry=/executor= 一目了然）。
 * @param {object} ctx - 宿主 ctx。
 * @returns {Promise<void>}
 */
export async function warmExecutorModules(ctx) {
  if (executorModules.state === 'ready' || executorModules.state === 'loading') return;
  executorModules.state = 'loading';
  const loader = pick(ctx, 'loader');
  if (loader === undefined || loader === null || typeof loader.import !== 'function') {
    executorModules.state = 'unavailable（宿主 loader 服务缺席）';
    recordDiagnostic('呈现档预热：取不到宿主 loader 服务，批量调用开关将按「沿用预设档」降级');
    return;
  }
  const unwrap = (ns) => (ns === undefined || ns === null ? undefined : (ns.default ?? ns));
  const failures = [];
  for (const [key, candidates] of [['native', REGISTRY_PACKAGES.native], ['ptc', REGISTRY_PACKAGES.ptc]]) {
    for (const name of candidates) {
      try {
        const mod = unwrap(await loader.import(name));
        if (mod === undefined || typeof mod.apply !== 'function' || typeof mod.name !== 'string') {
          throw new Error('模块形状不是 cordis 插件（缺 name/apply）');
        }
        executorModules[key] = mod;
        executorModules.packageName[key] = name;
        // ⚠️ 2026-12-14 真机第三次：这条是**成功信息**，原来记进了故障通道（recordDiagnostic），
        // 于是配置页顶端弹出一个橙色「宿主诊断（配置文件可能有问题）」框，里面写的却是
        // 「native 预热命中 / ptc 预热命中」——两条全绿的事实被渲染成两个警告，
        // 用户自然以为还有问题。诊断通道只放**降级/失败**；命中属于「一切正常，供排查」。
        recordNote(`呈现档 ${key} 预热命中：${name}（kind=${modeKindOf(key, name)}，patch name=${mod.name}）`);
        break;
      } catch (error) {
        failures.push(`${name}: ${messageOf(error)}`);
      }
    }
    if (executorModules[key] === undefined) {
      recordDiagnostic(`呈现档 ${key} 预热失败（候选全部未命中）：${failures.slice(-candidates.length).join(' | ')} —— 对应档位将降级`);
    }
  }
  executorModules.state = executorModules.native !== undefined || executorModules.ptc !== undefined ? 'ready' : 'unavailable（registry 包解析失败）';
}

/**
 * 把一批方案「真机成色」记录下来（状态文件 + 日志），**只记一次**每组。
 *
 * 为什么需要它：能力的消失必须是**看得见**的。DSH 0.2.1-rc.2 把呈现档的联合类型从
 * native|ptc|both 收窄成 native|ptc（asar 实读 dsh-tools/lib/index.js:2763 的
 * `mode: z.union(["native","ptc"]).default("native")`；台架实测 `Config({mode:"both"})`
 * 报 `$.mode expected "native" | "ptc" but got "both"`）。而 `presentAs()` 自己**不校验**
 * 取值 —— 它只是把字符串写进 layer.mode，于是「批量调用」这个开关会静默变成
 * 「拨了但什么也没发生」，直到某次请求在装配期抛错才暴露。
 * @param {string} kind - 能力名（目前只有 'batch-ptc-pin'）。
 * @param {string} line - 要说给用户的那句话。
 * @returns {void}
 */
function noteCapabilityOnce(kind, line) {
  if (capabilityNotes.has(kind)) return;
  capabilityNotes.add(kind);
  recordNote(line);
}

/**
 * 按「批量调用」开关决定这名队员的呈现档。
 *
 * ── 机制代数（2026-12-14 按 0.3.0-rc.1 asar 实读更新）──────────────────────────
 * 三代同一个语义、三个载体：0.2.0/0.2.1 是 `tools.presentAs(mode)`（写本层 layer）；
 * 0.2.2-rc.1～0.2.3 是**按作用域挂 executor 插件**（`setExecutor` / `selectExecutor`）；
 * 0.3.0-rc.1 起是**按作用域选 root registry**（`setRoot` / `selectRoot`，
 * `dsh-tools/lib/index.js:717-772`，`selectBaseRoot` 沿 `scopeChainOf` 找最近一层）。
 * 「最近作用域赢」在三代里都没变，所以本函数的选择逻辑不变，只有包名与守卫跟着换。
 *
 * 语义（每一档都有可观测差异，铁律沿用 2026-10-21）：
 *   * 开（默认）= 在本层挂 `ptc` registry：队员拿到 run_code，原生工具不直接可见。
 *   * 关 = 在本层挂 `native` registry：全套原生工具（edit/write/read/...），没有 run_code。
 * 两条分支都**同步**挂载（预设重绑是异步的，赶不上首次装配 —— 2026-10-16 那个 P0 的根因）。
 * 模块来源见 REGISTRY_PACKAGES / executorModules / warmExecutorModules（宿主 Loader 预热）。
 *
 * ── both 档的终局 ────────────────────────────────────────────────────────────
 * both（原生 + run_code 并存）在 0.2.1-rc.2 被官方收窄掉，0.2.2-rc.1 起连 mode 字段都没有了，
 * 0.3 的 registry 架构同样是**每作用域只准一个 root** —— 「原生 + run_code 并存」在三代里
 * 都没有承载物。原 presentationModeSupported 探测已随死分支一并移除（drift-check 钉住两条
 * 官方原文："Removed. Mount …" 与 "Only one root tool registry may be installed in each scope"，
 * 官方若回摆会先红，届时人工重评）。
 *
 * 与预设重绑（rebindMemberPreset）互不依赖：重绑换的是**祖先层**（挂哪份组合），
 * 这里挂的是**自己那层**的 registry；无论重绑落没落，本档都是这名队员本次的呈现档。
 *
 * @param ctx - 宿主 ctx（用它探 'ptcRuntime' 在不在，见 declareMemberMode 的守卫说明）。
 * @param agent - 刚创建的队员 agent（取 agent.ctx 与 agent.id）。
 * @param role - 角色 id（undefined = 名字推不出角色，仍按默认开处理）。
 * @param notes - 该队员的安装记录数组。
 * @param disposers - 安装账本（卸载时逆序释放）。
 * @returns {'ptc'|'native'|undefined} **实际声明成功的档**；undefined = 没声明成
 *   （守卫未过、registry 预热失败、或挂载抛错），此时队员沿用预设带来的档。
 *   purePtc 就是「实际档 === 'ptc'」，一个真值来源（2026-10-21 的签反教训）。
 */
function applyMemberBatch(ctx, agent, role, notes, disposers) {
  const who = `队员 ${String(agent === null || agent === undefined ? '(无 agent)' : agent.id)}`;
  // ── 开关 = 「要不要 run_code」，**必须自己说了算**（2026-10-21 第二次修正，语义不变）──
  // 这个开关直接决定呈现档，与所选 agent 预设无关：
  //   开（默认）= 挂 ptc executor   → 拿到 run_code（程序里批量调用工具），原生工具不直接可见；
  //   关          = 挂 native executor → 拿到全套原生工具（edit/write/read/...），没有 run_code。
  // 两条分支都**同步**挂载；selectExecutor 沿作用域链最近的一层赢，压得住预设带来的任何档。
  const wantRunCode = roleBatchOn(peekConfig(), role) !== false;
  if (wantRunCode === false) {
    // 关：明确挂 native。注意 executor 只决定「执行/呈现方式」——
    // 队员真正能看见哪些工具目录仍由预设决定；这里保证的是「不把 run_code 塞给它、原生工具不被折叠掉」。
    // 只有**真的挂载成功**才算 native；失败时如实返回 undefined（调用方按「档未知」处理）。
    const declared = declareMemberMode(ctx, agent, 'native', who, notes, disposers) === true;
    notes.push('批量调用已关闭：这名队员按**原生档**装配（全套原生工具，没有 run_code）');
    return declared ? 'native' : undefined;
  }
  // 守卫：PTC registry 在**执行期**要 PTC 运行时（dsh-tool-registry-ptc 的 requirePtcRuntime
  // 拿不到 ctx.get("ptcRuntime") 就抛 'mode "ptc" requires a PTC runtime'）。挂上而没有
  // runtime 时 run_code 永远不会出现 —— 与其装个空壳让队员误判，不如不挂并如实记一条
  // （本仓库集成测试的部署面就没有 ptcRuntime，靠这条守住；ops 的 purePtc 判据也依赖它）。
  if (pick(ctx, 'ptcRuntime') === undefined) {
    const line = '批量调用已开但未生效：这个部署里没有 PTC 运行时（ptcRuntime），拿不到 run_code；'
      + '队员沿用继承来的呈现档（要原生工具请把这个角色的批量调用关掉）';
    notes.push(line);
    recordNote(`${who}：${line}`);
    return undefined;
  }
  noteCapabilityOnce('batch-ptc-pin',
    '批量调用：本机这一版 DSH 的呈现档是「按作用域选一个工具 root registry」（native / ptc 两档，'
    + '官方早就删了 both 档与 mode 字段），所以「开」= 挂 ptc registry —— 队员拿到 run_code'
    + '（在程序里批量调用工具），原生工具不再直接可见；「关」= 挂 native registry'
    + '（全套原生工具，没有 run_code）。两端都由这个开关决定，与所选预设无关。');
  return declareMemberMode(ctx, agent, 'ptc', who, notes, disposers) === true ? 'ptc' : undefined;
}

/** 在 Lead 的 agent 作用域上装团队协作策略段 + 团队工具。 */
function installRoot(ctx, agent, agentTeams) {
  const notes = [];
  const disposers = [];
  const scoped = agent.ctx;
  // 会话记忆：装一次就算「这个会话还在用团队」，刷新 TTL（记录不存在时是空操作）。
  touchSessionMemory(sessionIdOf(agent));
  if (scoped?.systemPrompt !== undefined && typeof scoped.systemPrompt.section === 'function') {
    try {
      keepDisposer(
        disposers,
        scoped.systemPrompt.section({ name: 'dispatch:team-policy', order: TEAM_POLICY_ORDER, text: TEAM_POLICY }),
        'dispatch:team-policy 段',
        notes,
      );
    } catch (error) {
      notes.push(`注册 dispatch:team-policy 段失败：${messageOf(error)}`);
    }
  } else {
    notes.push('该作用域没有 systemPrompt 服务，团队策略段未安装');
  }
  const problems = [];
  const tools = installTeamTools(scoped, ctx, agentTeams, agent, notes, disposers, LEAD_TEAM_TOOL_NAMES, problems);
  // Lead 自己的名字是 "lead"，deriveRole 推不出角色 → 天然不覆盖（保持与「默认 = 与 Lead 相同」一致）。
  installRouteOverride(agent, 'lead', deriveRole('lead'), ctx, notes, disposers);
  state.installed.set(agent.id, { ownerId: agent.id, role: undefined, name: 'lead', disposers, diagnostics: notes });
  // 安装过程记录走**信息通道**：它描述「装了什么/哪一步没装成」，是给 Lead 看的操作回执
  // （完整清单仍随返回值回给调用方），不是「配置文件可能有问题」那种用户要处理的故障。
  // 规则：故障通道只放「宿主/配置/注册真的坏了」且要用户在这个页面上处理的事。
  // 例外：`problems` 里的条目是**真的装不上**（例如官方团队行占住了同名工具的 agent 作用域），
  // 那属于要用户动手的事（跑 repair.cjs --apply + 重启），所以进红色通道。
  for (const problem of problems) recordDiagnostic(`Lead ${agent.id}：${problem}`);
  for (const note of notes) if (!problems.includes(note)) recordNote(`Lead ${agent.id}：${note}`);
  return { toolsOk: tools.ok, toolsMessage: tools.message, notes };
}

/**
 * 在队员的 agent 作用域上装：
 *   1. **共享的**队员卡（所有队员逐字节相同 → 提示词前缀可共用缓存，见 lib/playbook.js）；
 *   2. 遮蔽 Lead 方法论的 `dispatch:playbook` 段；
 *   3. 清空它拿不到的工具的用法段；
 *   4. 摘掉它不该有的工具（目标 / 子代理 / Lead 专属开关）；
 *   5. **队员子集**的团队工具；
 *   6. 模型/强度覆盖；
 *   7. 换预设时先在它**自己那层**钉一句 persona（rebindMemberPreset 内部发起，见 pinMemberPersona）——
 *      persona 排在 system 第一屏，不钉住的话「异步重绑落地」会让这名队员的第二次请求
 *      从第 60 字节翻面，整段前缀连同已跑出来的历史一起不计入缓存。
 *
 * 注意 1–5 与 7 全部与角色无关：角色差异只走 Lead 的派活提示词（lib/playbook.js 的 teammateBrief）。
 * 任何「按角色分叉」的改动都会把队员的共享前缀切碎，直接打掉缓存命中率。
 */
function installMember(owner, agent, name, ctx, agentTeams, options) {
  const notes = [];
  const disposers = [];
  const scoped = agent.ctx;
  const role = deriveRole(name);
  // 预设重绑**放在最前面发起**：官方在 agent/created 之后就会装配这名队员的第一次提示词
  // （dsh-agent-loop 的 systemPrompt.assemble 在 :907，而它前面没有任何可 await 的钩子），
  // 所以越早越好。restrict 与下面的 own 层注册确实互不依赖（restrict 只过滤继承面、own 层永不受
  // 影响，dsh-tools view() 的注释原话）；唯一有先后要求的是 rebindMemberPreset **内部**那句
  // pinMemberPersona：它必须落在 select/mount 的 await 之前，才赶得上第一次装配。
  // 不 await：这是同步安装路径，且失败已在内部消化成诊断；句柄存进账本供 status/排查看。
  // 2026-12-14 第四轮真机（session-d710ceb7）：turn/start 的重装**不做预设重绑**。
  // recompose() 会 emit tools/change 并重算 PTC binding，而官方 ToolStep 已在 preStep 里
  // 抓过快照（dsh-agent-loop:713），重绑一落地就把这一步的 entry 身份全换掉 ⇒ 第一次
  // 工具调用 unknown tool。spawn / agent-created 那一次仍然做（那时没有在途快照）。
  const rebind = options?.skipPresetRebind === true
    ? Promise.resolve()
    : rebindMemberPreset(ctx, agent, role, notes, disposers).catch((error) => {
      const line = `队员预设重绑抛错（已吞掉，队员保持它当前的组合）：${messageOf(error)}`;
      notes.push(line);
      recordNote(`队员 ${String(agent?.id)}：${line}`);
    });
  // 批量调用档（both，默认开）：**同步**调用，不 await。它写的是队员自己那一层，
  // 与上面的预设重绑（换祖先层）没有先后依赖；放在这里是因为官方在 agent/created 之后
  // 就会装配这名队员的第一次提示词，任何 await 都可能来不及。
  // applyMemberBatch 返回**实际声明的档**（'ptc' | 'native' | undefined）—— 不再返回布尔。
  // 2026-10-21：语义改成「开=ptc / 关=native」之后，布尔返回值把 purePtc 判据**签反了**：
  // 原来 `!batchDeclared && preset==='ptc'`，而新语义下 batch=true 才得到 ptc、batch=false 得到 native。
  // 结果是两个方向都算反 —— ops 的告警会在该报时不报、不该报时乱报。
  // 现在直接拿「实际档」，purePtc 就是「实际档 === 'ptc'」，一个真值来源。
  const declaredMode = applyMemberBatch(ctx, agent, role, notes, disposers);
  // ops 链接（2026-10-15 改版）：检测到独立 dsh-ops 插件在场时，给这名队员注册一段
  // 逐字节相同的 ops 使用指引（共享前缀，不吃缓存）。ops 不在场 = 一个字节都不加。
  // 工具本身不需要我们注册：ops_* 由 dsh-ops 自己挂进全局层/队员作用域层，队员直接可见。
  // 末位 = 这名队员此刻是否纯 PTC 档（ops 的 PTC 门只放行 assembly 恰好 run_code 单工具的组合，
  // dsh-ops/lib/ptc/index.js:16-22）：预设 ptc 且本层没声明成 both 时才是 true。它只影响一条诊断
  // 告警的判据 —— 不给它，Lead/both 队员会被误报「拿不到 ops_batch 需要处理」（那是设计使然）。
  const purePtc = declaredMode === 'ptc';
  linkOpsForMember(ctx, scoped, agent, notes, disposers, purePtc);
  if (scoped?.systemPrompt !== undefined && typeof scoped.systemPrompt.section === 'function') {
    try {
      keepDisposer(
        disposers,
        scoped.systemPrompt.section({ name: 'dispatch:teammate-card', order: TEAMMATE_CARD_ORDER, text: TEAMMATE_CARD }),
        'dispatch:teammate-card 段',
        notes,
      );
    } catch (error) {
      notes.push(`注册队员卡失败：${messageOf(error)}`);
    }
    // 遮蔽 preset 层（Lead 可见）的 dispatch:playbook 段：同名段在更深的作用域里覆盖它。
    // 官方语义是「同层同名重复才抛错」，跨作用域同名是遮蔽（dsh-system-prompt/lib/index.js:232-243）。
    // 万一这里抛错，只是队员仍能看到 Lead 方法论段，不影响团队可用性。
    try {
      keepDisposer(
        disposers,
        scoped.systemPrompt.section({ name: PLAYBOOK_SECTION, order: 1, text: '' }),
        `${PLAYBOOK_SECTION} 遮蔽段`,
        notes,
      );
    } catch (error) {
      notes.push(`遮蔽 ${PLAYBOOK_SECTION} 段失败（队员仍能看到 Lead 方法论段）：${messageOf(error)}`);
    }
    muteToolSections(scoped, notes, disposers);
  } else {
    notes.push('该作用域没有 systemPrompt 服务，队员卡未安装');
  }
  const restricted = restrictTeammateTools(scoped, notes, disposers);
  // 冻结验收文件的路径级守卫（P0-A）。没有冻结项时它什么都不做，不产生噪音。
  installFrozenGuard(scoped, agentTeams, agent, name, notes, disposers, owner);
  const problems = [];
  const tools = installTeamTools(scoped, ctx, agentTeams, agent, notes, disposers, MEMBER_TEAM_TOOL_NAMES, problems);
  installRouteOverride(agent, name, role, ctx, notes, disposers);
  if (role === undefined) notes.push(`队员名 "${name}" 推不出角色 id，模型/强度覆盖未安装（保持与 Lead 一致）`);
  state.installed.set(agent.id, {
    ownerId: owner.id, role, name, disposers, diagnostics: notes, restricted, rebind,
    // 实际声明的呈现档（'ptc' | 'native' | undefined）。spawn 回执要把这个档告诉 Lead：
    // 「这个队员到底有没有 run_code」是配置结果，不该靠猜（2026-12-14 第四轮真机的 V1 误判）。
    mode: declaredMode,
  });
  // 同 installRoot：装队员的记录是操作回执，走信息通道；`problems` 里的（装不上）走故障通道。
  for (const problem of problems) recordDiagnostic(`队员 ${agent.id}（${name}）：${problem}`);
  // ── 安装回执**每名队员每次安装只记一遍**（2026-12-14 第五轮真机 session-d710ceb7）──────────
  // 现场：队伍刚重启的一轮里，状态文件 34 条 notes 有 **20 条**是同一名队员的三行安装回执
  // 被重复写了 4 次（「原生档已在本层同步挂…」「批量调用已关闭…」「新 turn 开始时…已重装」），
  // 因为官方在 turn 边界会重建作用域 → agent/disposed + 重新 installMember。
  // 真正的信息（谁交了什么报告、谁被降级）被这堵墙挤到最后，排障时必须翻二十行才能看到。
  // 判据：同一名队员 + 同一条回的原文，只落一次。装档变了（native→ptc）会写新原文，
  // 仍然各记一条 —— 去重的是**重复**，不是**变化**。
  for (const note of notes) {
    if (problems.includes(note)) continue;
    recordMemberNoteOnce(agent.id, `队员 ${agent.id}（${name}）：${note}`);
  }
  notifyKeepalive();
  return { toolsOk: tools.ok, toolsMessage: tools.message, notes };
}

/** 卸载某个 agent 作用域上的全部注册（含清掉该队员的显式路由钉）。
 *
 * **注意：这里故意不 clearAppliedRoute**（2026-10-17 真机 session-00001002 抓出来的 P1）。
 * 原来这里清掉了路由账本，后果是：可续期子代理**每一轮结束都会触发 agent/disposed**
 * （官方 dsh-subagent 的 finishDisposal 在结算后调 activation.handle.dispose()，
 *  dsh-agent 的 detachEntered 随即发 agent/disposed），于是队员一跑完，它「最近一次真的用过的
 * 模型」就被抹掉，list_agents 退回官方那份**继承自 Lead 的** options.model —— 正是 2026-10-16
 * 那条修复要消灭的错数据，只是延后到了「队员结束之后」这个最常见的询问时刻才出现。
 * 实测：同一次 list_agents 里，running 的队员 model 正确、inactive 的队员全部变成 Lead 的模型。
 *
 * 账本按 agent id（= 会话 id，永不重用）存，条数上界 = 一个团队出现过的队员数；
 * 插件卸载时由 disposeAll 的 appliedRoutes.clear() 统一回收。所以不清它既不泄漏也不串会话。
 */
function disposeInstalled(agentId) {
  const entry = state.installed.get(agentId);
  if (entry === undefined) return false;
  state.installed.delete(agentId);
  truncatedMembers.delete(agentId);
  // ⚠️ 这里**故意不删** lastTurnEnds。
  // 它是「这名队员最近一次 turn 怎么结束的」这个**历史事实**，不是安装状态。
  // 删了就等于：任何一次 agent/disposed（可续期子代理**每轮结束**都会触发，
  // 见本文件 disposeInstalled 原注释）都把「它刚才是以错误死的」这条唯一证据抹掉 ——
  // 于是 Lead 又在 list_agents 里看到一条干干净净的 inactive，回到第六轮那个
  // 「分不清死了还是干完了」的原点。账本按 agent id 存、id 永不复用，不泄漏。
  if (typeof entry.name === 'string' && entry.name !== 'lead') {
    // ⚠️ 2026-12-14 第三轮真机（session-d710ceb7 / verify-p3 的 P5）：
    // **不要在这里清 spawnRoutes / spawnEfforts**。
    // 官方可续期子代理**每一轮结束**都会发 agent/disposed（见上面那段注释），
    // 原来这里按名字删钉子 → 第 2 轮 memberWantedRoute(name, role) 只剩角色配置那条，
    // 于是显式 spawn 的模型（magpie/qwen-cn/qwen4-max）第 2 轮就被换回角色默认
    // （trae/deepseek-v4.1-flash），和已固定的步进选择不一致 → 官方直接抛
    // agent/request proposed ... after step preparation fixed ...，整轮作废。
    // 显式钉子是「这一次 spawn 的命令」，按语义钉到该队员生命周期结束；而队员名官方
    // 永不复用（历史累计），按名字保留不会串到别人；插件卸载时 disposeAll 统一清。
    // dispose 那一刻就把名字记入"官方拒绝名"账本（第六轮真机 G1/G5/G9 残留撞名的归零修复）：
    // 官方语义是队员名历史累计、永不复用——dispose 就是"此名从此不可用"的**同步**信号点，
    // 不必等 catalog 异步落盘，也不必等下一次 spawn 吃一次 DUPLICATE_AGENT_NAME 才入账。
    // 记账让 dispose 后紧接着的 spawn 第一次就跳开此名（上轮 3/9 组"偶发一次失败后自愈"归零）。
    // 与 tools.js 拒绝路径的入账共用同一本账（noteRejectedSpawnName 幂等），语义同为"此名已占用"。
    noteRejectedSpawnName(entry.name);
  }
  for (const disposer of [...entry.disposers].reverse()) runDisposer(disposer, entry.role === undefined ? `agent ${agentId}` : `队员 ${agentId}`);
  if (entry.name === 'lead' && keepaliveLead === agentId) detachKeepalive('lead-disposed');
  return true;
}

/** 按 agent 的团队身份补齐安装（幂等）。返回 {handled, toolsOk, toolsMessage}。 */
function syncAgent(ctx, agent, agentTeams) {
  const membership = safeMembership(agentTeams, agent);
  const agentId = agentIdOf(agent);
  if (agentId === undefined) return { handled: false };
  if (membership !== undefined && membership.role === 'teammate') {
    const ownerId = agentIdOf(membership.root);
    if (ownerId === undefined || !state.roots.has(ownerId)) return { handled: false };
    const existing = state.installed.get(agentId);
    if (existing !== undefined) return { handled: true, toolsOk: true };
    const result = installMember(membership.root, agent, membership.name, ctx, agentTeams);
    return { handled: true, toolsOk: result.toolsOk, toolsMessage: result.toolsMessage };
  }
  if (state.roots.has(agentId)) {
    if (state.installed.has(agentId)) return { handled: true, toolsOk: true };
    const result = installRoot(ctx, agent, agentTeams);
    return { handled: true, toolsOk: result.toolsOk, toolsMessage: result.toolsMessage };
  }
  // 会话记忆恢复：宿主重启后 state.roots 是空的，靠 lib/resume.js 的按会话记录把团队装回来。
  // `membership === undefined`（域服务还没认这个 agent）也走这条路：恢复的判据是**会话记录**，
  // 不是域服务当下的回答；装之前照样过 preset 边界。
  const restored = restoreRemembered(ctx, agent, agentTeams);
  if (restored !== undefined) return restored;
  if (membership === undefined) return { handled: false };
  return { handled: true, toolsOk: true };
}

/**
 * 记下「这个会话开着团队」（会话级记忆）。任何失败都只记**故障**诊断：写不进去意味着
 * 下次宿主重启本会话会掉团队工具（2026-10-01 现场就是这么坏的），用户需要知道。
 * @param agent - 被开启团队的 Lead。
 * @param source - 'command' | 'tool' | 'boot' 等，仅作可读备注。
 */
function rememberSession(agent, source) {
  const sessionId = sessionIdOf(agent);
  if (sessionId === undefined) return;
  const outcome = markEnabled(sessionId, { source });
  if (outcome.ok !== true) {
    recordDiagnostic(`会话 ${sessionId} 的团队开关记忆写入失败：宿主重启后本会话不会自动恢复团队工具（团队本次已开启）`);
  }
}

/** 刷新某会话的最后使用时间（TTL 用）；失败只记诊断。 */
function touchSessionMemory(sessionId) {
  if (sessionId === undefined) return;
  const outcome = touchSession(sessionId);
  if (outcome.ok !== true) recordDiagnostic(`会话 ${sessionId} 的团队开关记忆刷新失败（记录会在 TTL 到期后被清掉）`);
}

/** 忘掉一个会话的团队记录（用户显式关团）。 */
function forgetSession(sessionId) {
  if (sessionId === undefined) return;
  const outcome = markDisabled(sessionId);
  if (outcome.ok !== true) recordDiagnostic(`会话 ${sessionId} 的团队开关记忆删除失败：下次宿主重启它可能又自动开团`);
}

/**
 * 宿主重启后按会话记忆恢复团队：只有「记录在案 + 当前 preset 仍是调度模式 + 不是队员」三条同时成立才装。
 *
 * 为什么必须在这里（而不是只在 reconcileAgents）：`agent/created` 是 serial 分发、首个 turn 在它之后
 * 才投递（dsh-agent/lib/index.js:499-521、dsh-agent-loop/lib/index.js:1748-1752 先 `sessions.enter`/
 * `agents.enter` 再 `announce`）。同步恢复就能让恢复后的**第一个** request header 里就带上团队工具 ——
 * 否则用户会先在会话里看到一行「移除：spawn_teammate, team_task_create, …」再看到它们回来。
 *
 * @param ctx - 宿主/preset ctx。
 * @param agent - 刚创建的 agent。
 * @param agentTeams - 官方域服务。
 * @returns {{handled:true, restored:true, toolsOk:boolean, toolsMessage?:string}|undefined} 未恢复时 undefined。
 */
function restoreRemembered(ctx, agent, agentTeams) {
  const sessionId = sessionIdOf(agent);
  if (sessionId === undefined) return undefined;
  if (!isEnabledSession(sessionId)) return undefined;
  const agentId = agentIdOf(agent);
  if (agentId === undefined) return undefined;
  const membership = safeMembership(agentTeams, agent);
  if (membership !== undefined && membership.role === 'teammate') return undefined;
  const boundary = assertDispatchPreset(ctx, agent);
  if (boundary.allowed !== true) {
    recordNote(`会话 ${sessionId} 有团队记录，但当前 preset 是 "${String(boundary.presetId)}"：不恢复（记录保留，切回调度模式再恢复）`);
    return undefined;
  }
  state.roots.add(agentId);
  state.sessionsRestored += 1;
  let result;
  try {
    result = installRoot(ctx, agent, agentTeams);
  } catch (error) {
    recordDiagnostic(`按会话记录恢复团队时安装失败（已吞掉，团队处于降级状态）：${messageOf(error)}`);
    result = { toolsOk: false, toolsMessage: '安装过程抛错，已吞掉' };
  }
  attachKeepalive(agent);
  recordNote(`团队已按会话记录恢复开启（Lead ${agentId}，session ${sessionId}）`);
  return { handled: true, restored: true, toolsOk: result.toolsOk, ...(result.toolsMessage === undefined ? {} : { toolsMessage: result.toolsMessage }) };
}

/**
 * 记一次 turn 结束：只有「撞输出上限」进账本，任何一次正常收尾/中止/报错都清掉它。
 *
 * 这是截断标志的**唯一写入点**：session/event 的 turn/end 监听器与集成测试都走这里，
 * 被测的就是生产路径本身，而不是为测试另造的假入口。
 * 官方语义：dsh-agent-loop/lib/index.js:1151 产生 max-tokens、:979 turn 内聚合、
 * :1027-1030 以 append("turn/end", { turn, reason }) 落事件。
 * @param agentId - 结束 turn 的 agent id（= session id）。
 * @param kind - turn/end 的 reason.kind。
 */
export function noteTurnEndReason(agentId, kind, detail, code) {
  if (typeof agentId !== 'string' || agentId === '') return;
  if (kind === 'max-tokens') truncatedMembers.add(agentId);
  else truncatedMembers.delete(agentId);
  // ── 非正常收尾 = 一条必须留下来的事实（2026-11-15 第六轮起，第七轮补全）────────
  //
  // 旧写法只认 max-tokens，其余 kind 走 else 分支被**删掉** —— 等于把「它死了」
  // 当成「它正常收尾」。真机后果见 lastTurnEnds 的注释：Lead 分辨不出「还在跑」与
  // 「已经死了」，只能人肉猜，于是僵尸任务永远清不掉。
  //
  // 第七轮验收方用**三种死法**验证过同一后果，对应的 reason.kind 并不相同：
  //   * 关团拆了执行器 / 宿主报错  → kind='error'（第六轮实测，带 reason.error.message）；
  //   * interrupt_agent 强制中断   → kind='aborted'（官方把中止也记在 turn/end 里）；
  //   * 正常跑完但没交付          → kind='completed'，**这一种不能靠 kind 判**。
  // 前两种在这里直接记成「非正常收尾」；第三种只能由任务板那一侧兜（owner 交没交报告
  // 是任务板的事实，不是 turn/end 的事实），见 lib/roster.js 的 orphanOwnerNote。
  //
  // 归一化：只要不是 completed / max-tokens，就都算「这一轮没正常收尾」。
  // max-tokens 单独走 truncatedMembers（它有自己的 wake_teammate 提示）。
  if (kind === 'completed' || kind === 'max-tokens') {
    lastTurnEnds.delete(agentId);
    // 正常收尾 = 这个「失败周期」结束了：自动唤醒的次数账本归零，
    // 下次同一个人再遇到可重试错误时仍然有完整的 AUTO_WAKE_MAX 次机会。
    autoWakeAttempts.delete(agentId);
    return;
  }
  const normalized = typeof kind === 'string' && kind !== '' ? kind : 'unknown';
  const message = detail === undefined || detail === null ? '' : clipText(String(detail), TURN_ERROR_LIMIT);
  // ── 错误码也要记（2026-12-07 第八轮，用户投诉的那次失败）────────────────────
  // 官方 turn/end 的形状是 { kind, reason:{ kind, error:{ message, code } } }
  //（真机 session-89e330f4 子会话 seq=888：code='TOOL_ARGS_INVALID'）。
  // 原来只留 message，于是「可重试的一次性错误」与「真死」只能靠正文关键词去猜。
  // code 是**结构化**的判据，优先级高于正文（见 roster.isRetriableTurnEnd）。
  // 只截 64 字符：错误码是短标识符，防一条畸形事件把账本撑大。
  const errorCode = code === undefined || code === null ? '' : clipText(String(code), TURN_ERROR_CODE_LIMIT);
  lastTurnEnds.set(agentId, {
    kind: normalized,
    ...(message === '' ? {} : { message }),
    ...(errorCode === '' ? {} : { code: errorCode }),
  });
}

/**
 * 可重试失败的**自动唤醒**（2026-12-07 第九轮，用户需求逐字：
 * 「我希望这个地方可以设置一下优先让lead唤醒模型！因为这个报错并不是说这个队员没用了」）。
 *
 * ── 为什么是「插件代 Lead 投递」而不是「再提醒 Lead 一次」（真机证据）────────────
 * 第八轮已经让 Lead 在两处**看见**「可以救活」，但真机重放证明那不够：
 *   子会话 seq=888 队员以 TOOL_ARGS_INVALID 死掉；
 *   主会话 seq=868 Lead 自己的原文：「task-2 仍是 in_progress（builder-client 输出中断，
 *   没 complete）。**我要接管它**」→ seq=869 reassign 给自己 → seq=1980 自己 complete。
 * 它甚至把「参数写坏」读成了「输出中断」。也就是说：**只给判据，它仍可能读成「这活儿归我了」**。
 * 用户要的是机制。所以这里直接走 `sendMessage`（与 wake_teammate 同一条通道、同一句措辞），
 * 不需要 Lead 先想到；Lead 醒来时会看到收件箱里已有结果。
 *
 * ── 边界（缺一不可）──────────────────────────────────────────────────────────
 *   ① 只对**可重试**的错误触发（isRetriableTurnEnd）—— 真死法唤了也只会再死一次；
 *   ② 每名队员每个失败周期最多 AUTO_WAKE_MAX 次 —— 否则复现错误会变成无限烧钱；
 *   ③ 团队/自愈开关必须真的开着（isEnabled），关团后不许偷偷拉起队员；
 *   ④ 任何异常都只记诊断、绝不抛出 —— 这个函数跑在 session/event 的回调里，
 *      抛出去会打断宿主的事件分发。
 *
 * @param ctx - 宿主 ctx（取 agentTeams / subagents）。
 * @param leadAgent - 团队根 agent（作为**投递者**，与 Lead 自己调 send_message 等价）。
 * @param agentId - 结束 turn 的队员 agent id。
 * @param record - 本次 turn/end 的账本记录（含 kind / message / code）。
 * @returns {Promise<'sent'|'skipped'|'failed'>} 供测试与诊断使用。
 */
async function autoWakeRetriable(ctx, leadAgent, agentId, record) {
  // ① 只救可重试的失败。
  if (!isRetriableTurnEnd(record)) return 'skipped';
  // ③ 团队必须真的开着（关团/自愈中不许拉起队员）。
  const teams = agentTeamsOf(ctx);
  if (teams === undefined || teams === null) return 'skipped';
  try {
    if (typeof teams.isEnabled === 'function' && teams.isEnabled() !== true) return 'skipped';
  } catch {
    return 'skipped';
  }
  // ② 次数闸门。
  const prior = autoWakeAttempts.get(agentId);
  const count = prior === undefined ? 0 : prior.count;
  if (count >= AUTO_WAKE_MAX) return 'skipped';
  // 队员名：从安装账本取（dispose 之后仍留名字，见 disposeInstalled 的注释）。
  const entry = state.installed.get(agentId);
  const name = typeof entry?.name === 'string' && entry.name !== '' ? entry.name : '';
  if (name === '') return 'skipped';
  try {
    await teamApi.sendMessage({
      agentTeams: teams,
      subagents: subagentsOf(ctx),
      caller: leadAgent,
      target: name,
      // ⚠️ subagents 必须从 **ctx** 取（subagentsOf(ctx)），不能传 teams：
      // rc.3 的 sendMessage 就在 ctx.subagents 上，传域服务进去只会得到
      // 「当前宿主既没有 agentTeams.sendMessage 也没有 subagents.sendMessage」。
      // 第一版就这么错了，行为闸门当场拿到 failed。
      // 与 wake_teammate 完全同一句措辞（见 playbook.wakeInstruction）：
      // 先说明做到哪、为什么停、从断点续写、不要重头再来。
      content: [{ type: 'text', text: wakeInstruction(name, '') }],
    });
  } catch (error) {
    // ④ 投递失败**不许装成功**：降级为提示（诊断里会带上原因），并把次数退回去，
    // 让 Lead 手动 wake 时不受这条已失败尝试的挤占。
    recordDiagnostic(`自动唤醒 ${name} 失败（已吞掉，降级为提示）：${messageOf(error)}`);
    return 'failed';
  }
  autoWakeAttempts.set(agentId, { count: count + 1, at: Date.now() });
  recordNote(`${name} 因可重试错误停下（${String(record?.code ?? record?.kind ?? 'error')}），`
    + `已自动唤醒它续写（第 ${String(count + 1)}/${String(AUTO_WAKE_MAX)} 次；可用配置项 autoWake 调整）`);
  return 'sent';
}

/**
 * 记一次 turn **开始**（state.running 的唯一写入点；监听器与集成测试共用）。
 *
 * 单独抽出来而不是在监听器里内联 `state.running.add()`：关团推迟拆装这条 P0 的判据
 * 就是「它此刻在不在跑」，集成测试必须能走**同一条**账本，否则测的就不是生产路径
 * （同 noteTurnEndReason 的理由）。
 * @param agentId - 开始 turn 的 agent id（= session id）。
 */
export function noteTurnStart(agentId) {
  if (typeof agentId !== 'string' || agentId === '') return;
  state.running.add(agentId);
}

/**
 * 收回「这一轮已经跑完」这件事并兑现推迟的拆装（state.running 的唯一删除点，turn/end 用）。
 * @param agentId - 结束 turn 的 agent id（= session id）。
 * @returns 是否真的拆掉了一个被推迟的队员注册。
 */
export function settleTurnEnd(agentId) {
  if (typeof agentId !== 'string' || agentId === '') return false;
  state.running.delete(agentId);
  if (!state.deferred.delete(agentId)) return false;
  try {
    disposeInstalled(agentId);
    recordNote(`队员 ${agentId}：这一轮已跑完，按关团时的推迟安排现在拆掉它的团队注册`);
    return true;
  } catch (error) {
    recordDiagnostic(`推迟拆装队员 ${agentId} 失败（已吞掉）：${messageOf(error)}`);
    return false;
  }
}


/**
 * 路由账本的**唯一写入点**（installRouteOverride 与测试共用，同 noteTurnEndReason 的手法）：
 * 只在覆盖**已经合进请求对象**之后调用 —— 覆盖自己抛错退回原配置的那一支不许记，
 * 记了就是把没用上的东西报成用过。
 * @param agentId - 队员 agent id（= 官方成员行的 id，见 dsh-experimental-agent-team 的 memberView）。
 * @param route - {provider?, model?, reasoningEffort?}；空对象/非对象不记。
 */
export function noteAppliedRoute(agentId, route) {
  if (typeof agentId !== 'string' || agentId === '') return;
  if (route === null || typeof route !== 'object') return;
  const clean = {};
  for (const key of ['provider', 'model', 'reasoningEffort']) {
    const v = route[key];
    if (typeof v === 'string' && v.trim() !== '') clean[key] = v;
  }
  if (Object.keys(clean).length === 0) return;
  appliedRoutes.set(agentId, clean);
}

/** 作废某队员的路由记账（卸载该队员时调用；不跨会话沿用）。 */
export function clearAppliedRoute(agentId) {
  if (typeof agentId !== 'string' || agentId === '') return;
  appliedRoutes.delete(agentId);
}

/** 队员最近一次请求实际用上的路由（agent id → {provider, model, reasoningEffort?}）；没记到就不在表里。 */
export function appliedMemberRoutes() {
  return new Map(appliedRoutes);
}

/**
 * 当前被判定「上一轮撞了输出上限且未交付」的队员 agent id 快照（list_agents 用它标注）。
 * @returns 新的 Set，调用方改不到内部账本。
 */
export function truncatedMemberIds() {
  return new Set(truncatedMembers);
}

/** 会话级记忆的只读快照（状态文件/排查用）。 */
export function sessionMemory() {
  const stats = sessionMemoryStats();
  return { ...stats, restoredThisProcess: state.sessionsRestored };
}

/**
 * 官方开关 → 本插件团队（F3，2026-11-15）。
 *
 * 用户要的是「拨那个开关就等于开关整个团队」。官方的选择落在 Lead 会话日志里的
 * `team/mode { enabled }` 事件（dsh-agent-team/src/types.ts:177），这里把它当作**用户意图**，
 * 驱动本插件的 enable / disable。
 *
 * ── 四处必须小心的地方（每一处都对应一个真实的坑）────────────────────────
 * ① **回环**：本插件自己拨开关（F1/F2）会广播同一个事件。若不设防，监听器会把
 *    「我自己的写入」当成用户操作再 enable 一次 —— 轻则重复动作，重则无限递归。
 *    用 team-api 的 applyingOfficialMode 位标志挡掉（它跨越整个 await）。
 * ② **非 root**：官方 setEnabled 只允许在 root 上调用（index.ts:113-114 抛
 *    TEAM_LEAD_REQUIRED）。队员会话理论上不会产生 team/mode，但**判一次**比假设强：
 *    拿 subagents.rootOf 确认这个 session 就是根，否则直接忽略。
 * ③ **历史回放**：会话冷恢复时既有日志会重新走一遍投影，但 session/event 只在
 *    **新 append** 时广播（dsh-session/src/index.ts:586「Seed events never publish on
 *    session/event」），所以不会因为「打开一个旧会话」就把团队开起来。
 * ④ **失败不致命**：这条路径在每次会话事件的回调里，抛出去会影响别人的会话。
 *    全部 try/catch，只记诊断。
 *
 * @param ctx - 订阅用的（根）ctx。
 * @param session - 事件来自哪个会话。
 * @param event - team/mode 事件。
 */
function syncFromOfficialMode(ctx, session, event) {
  try {
    // ① 回环闸：这次写入是我们自己发起的，忽略。
    if (teamApi.isApplyingOfficialMode()) return;
    const wanted = event?.data?.enabled;
    // 只认**布尔**：官方 schema 是 { enabled: boolean }，形状不对就不猜。
    if (typeof wanted !== 'boolean') return;
    const sessionId = typeof session?.id === 'string' ? session.id : undefined;
    if (sessionId === undefined) return;
    // 找到这个会话对应的活体 agent（setEnabled/enable/disable 都要 agent 实例）。
    const agents = liveAgents(ctx);
    const agent = agents.find((candidate) => agentIdOf(candidate) === sessionId);
    if (agent === undefined) {
      // 会话不在活体表里（已结束/尚未恢复）：**不**据此开团 —— 没有 agent 就没有工具面可装。
      // 但「关团」是安全的（只是清账），所以关的那一支可以继续。
      if (wanted === true) return;
    }
    // ② 只认根：官方只允许 root 改团队模式。
    const subagents = subagentsOf(ctx);
    if (subagents !== undefined && typeof subagents.rootOf === 'function' && agent !== undefined) {
      try {
        const root = subagents.rootOf(agent);
        const isRoot = root === agent || root?.id === agent?.id;
        if (!isRoot) return;
      } catch {
        return;
      }
    }
    const agentTeams = agentTeamsOf(ctx);
    if (wanted === true) {
      // 已经开着就什么都不做（/team 也走同一条路，幂等）。
      if (agent === undefined) return;
      const enableAgentId = agentIdOf(agent);
      if (enableAgentId === undefined) return;
      if (state.roots.has(enableAgentId)) return;
      // 用 source='official-switch' 记账，便于排查「这次是谁开的」。
      void enable(ctx, agent, { source: 'official-switch' }).then((result) => {
        if (result?.ok === true) {
          recordNote(`官方开关已打开 → 本插件团队随之开启（Lead ${enableAgentId}）`);
        } else {
          recordNote(`官方开关已打开，但本插件团队开启失败：${(result?.diagnostics ?? []).join('；') || '未提供原因'}`);
        }
      }).catch((error) => {
        recordDiagnostic(`按官方开关开启团队失败（已吞掉）：${messageOf(error)}`);
      });
      return;
    }
    // wanted === false：官方关了 → 本插件也关（没有 agent 也要清账）。
    if (agent === undefined) {
      if (state.roots.has(sessionId)) {
        state.roots.delete(sessionId);
        // ⚠️ 与 disable() 同一条 P0 规则：跑着的队员推迟到 turn/end 再拆。
        // 这条分支（Lead 会话已不活跃、只剩一条 team/mode 事件）原来也是无条件拆，
        // 所以同样会把在途的那一轮 executor 抽走。两处必须同口径，否则「哪种关团方式
        // 会打死队员」取决于用户是点开关还是调工具 —— 那是最难复现的一类不一致。
        const deferred = [];
        for (const [installedId, entry] of [...state.installed.entries()]) {
          if (entry.ownerId !== sessionId) continue;
          if (state.running.has(installedId)) {
            state.deferred.add(installedId);
            deferred.push(installedId);
            continue;
          }
          disposeInstalled(installedId);
        }
        recordNote(`官方开关已关闭 → 本插件团队随之关闭（Lead ${sessionId}，会话已不活跃）`
          + (deferred.length === 0 ? '' : `；${String(deferred.length)} 名仍在跑的队员（${deferred.join('、')}）推迟到本轮跑完再拆`));
      }
      return;
    }
    if (!state.roots.has(agentIdOf(agent)) && !state.installed.has(agentIdOf(agent))) return;
    void disable(ctx, agent).then((result) => {
      if (result?.ok === true) {
        recordNote(`官方开关已关闭 → 本插件团队随之关闭（Lead ${agentIdOf(agent)}）`);
      }
    }).catch((error) => {
      recordDiagnostic(`按官方开关关闭团队失败（已吞掉）：${messageOf(error)}`);
    });
  } catch (error) {
    recordDiagnostic(`官方开关同步失败（已吞掉）：${messageOf(error)}`);
  }
}

/**
 * 取「能收到全局 agent 事件」的 ctx。
 *
 * ⚠️ 为什么不能写 `ctx.root`（2026-12-14 真机 session-d710ceb7 的 P0，用户截图
 * 「开启智能体团队失败：cannot get property "root" without inject」）：
 *   * **0.2** 的 cordis 在 Context 上挂了 `root` 访问器，子 ctx 原型继承它，所以能读；
 *   * **0.3 删了它** —— 只留 `static root = symbols.root`，实例上**没有**字符串属性 `root`；
 *   * 而 ctx 是 reflect 代理：访问**不存在的属性会抛**，不是返回 undefined
 *     （cordis/lib/index.js 的 ReflectService.handler.get 第 1114 行 `cannot get property "..." without inject`）。
 *   于是原来那句 `ctx.root !== undefined && ctx.root !== null` **本身就抛**，而且它写在
 *   try 外面 —— 整个 `enable()` 抛掉，用户看到「开启智能体团队失败」，
 *   更糟的是 `state.roots.add()` 已经执行过、官方开关 `setEnabled` 却永远没跑到，
 *   任务板从此恒报 TEAM_DISABLED。
 *
 * 现在走 cordis 的**公开结构**：`ctx.fiber.parent` 就是父 ctx（实测
 * `childCtx.fiber.parent === root` 为 true，且 `typeof ctx.fiber === 'object'`）。
 * 逐级往上，用 visited 防环、深度上限 64 防病态图；取不到就原样返回，**绝不抛**。
 *
 * @param ctx - 任意作用域 ctx（可能是 agent 作用域）。
 * @returns {object} 尽可能靠上的 ctx。
 */
function globalContextOf(ctx) {
  if (ctx === undefined || ctx === null) return ctx;
  const seen = new Set();
  let cur = ctx;
  for (let depth = 0; depth < 64; depth += 1) {
    if (seen.has(cur)) break;
    seen.add(cur);
    let parent;
    try {
      parent = cur.fiber === undefined || cur.fiber === null ? undefined : cur.fiber.parent;
    } catch {
      break;
    }
    if (parent === undefined || parent === null) break;
    let parentFiber;
    try {
      parentFiber = parent.fiber;
    } catch {
      break;
    }
    if (parentFiber === undefined || parentFiber === null) break;
    cur = parent;
  }
  return cur;
}

/**
 * 在宿主 ctx 上订阅 agent 生命周期（幂等）。
 * 必须在**同步**回调里安装：agent/created 是 serial 分发（dsh-agent/lib/index.js:572-588），
 * 首个 turn 在 materialize 返回之后才投递，所以同步安装不会与首次请求竞态。
 * @param ctx - 宿主 ctx。
 */
export function watchAgents(ctx) {
  if (state.watch !== undefined) return;
  // 订阅必须落在**全局** ctx 上：agent/created 是按 scope carrier 过滤分发的
  // （cordis EventsService._resolve 里的 `filter.call(thisArg, hook.ctx)`），
  // 若把监听器挂在某个 agent 作用域上，它只会收到那个 agent 的事件。
  let target;
  try {
    target = globalContextOf(ctx);
  } catch {
    target = ctx;
  }
  const disposers = [];
  try {
    disposers.push(
      target.on('agent/created', ({ agent } = {}) => {
        // 整个回调包 try/catch：这里抛出去会让 agent 创建失败（agent/created 是 serial 分发）。
        try {
          syncAgent(target, agent, agentTeamsOf(target));
        } catch (error) {
          recordDiagnostic(`agent/created 处理失败（已吞掉以避免打掉 agent 创建）：${messageOf(error)}`);
        }
        // ── rc.3 补装（2026-11-15 真机 session-987dedcf 第四轮）─────────────────
        // agent/created 在 rc.3 上**赶不上**：那一刻 subagents.resident 里还没有这名 child
        // 的 activation，rootOf(child) 会抛 UNAUTHORIZED（dsh-subagent/lib/index.js:1643-1651），
        // 于是上面这次 syncAgent 判「不是队员」直接返回。
        // 主路径已经改成 spawn_teammate 派完立刻 forceSyncMember；这里补一条**微任务重试**，
        // 兜住另外两种情形：跨会话的成员进入（冷恢复）、以及 activation 恰好晚于 created 的场景。
        // 用 queueMicrotask 而不是 setTimeout：resident 登记与本次 created 在同一轮同步代码里，
        // 微任务结束时它已经就位；用定时器会在测试替身里引入不必要的时序依赖。
        queueMicrotask(() => {
          try {
            const agentId = agentIdOf(agent);
            if (agentId === undefined || state.installed.has(agentId)) return;
            const synced = forceSyncMember(target, agent);
            if (synced.ok === true) recordNote(`队员 ${agentId}：agent/created 之后补装团队工具面成功`);
          } catch (error) {
            recordDiagnostic(`agent/created 补装失败（已吞掉）：${messageOf(error)}`);
          }
        });
      }),
    );
  } catch (error) {
    recordDiagnostic(`订阅 agent/created 失败：${messageOf(error)}`);
  }
  try {
    disposers.push(
      target.on('agent/disposed', ({ agent } = {}) => {
        try {
          const agentId = agentIdOf(agent);
          if (agentId === undefined) return;
          // ⚠️ 顺序：先清运行/推迟记账，再 disposeInstalled。
          // 否则某次 agent/disposed 若发生在 turn/end 之前（会话被直接销毁/宿主收尾），
          // 这条 agent id 会永远留在 state.running 里，之后任何一次 disable 都会
          // 把它判成「还在跑」而无限推迟 —— 那就是把一个健壮性修复变成新的泄漏。
          state.running.delete(agentId);
          state.deferred.delete(agentId);
          if (state.roots.has(agentId)) state.roots.delete(agentId);
          if (state.installed.has(agentId)) disposeInstalled(agentId);
        } catch (error) {
          recordDiagnostic(`agent/disposed 处理失败：${messageOf(error)}`);
        }
      }),
    );
  } catch (error) {
    recordDiagnostic(`订阅 agent/disposed 失败：${messageOf(error)}`);
  }
  try {
    disposers.push(
      target.on('session/event', (session, event) => {
        // 只记本插件已安装的队员；整个回调不许抛（它在每一次会话事件的路径上）。
        try {
          if (session === undefined || session === null || event === undefined || event === null) return;
          const agentId = typeof session.id === 'string' ? session.id : undefined;
          if (agentId === undefined) return;
          // ── F3（2026-11-15）：官方开关 → 本插件团队（反向同步）────────────
          // ⚠️ 这一段**必须**排在下面「只关心队员」的过滤之前。
          // 那个过滤是 `if (entry === undefined || entry.name === 'lead') return`，
          // 而 team/mode 恰恰只会出现在 **Lead 自己**的会话里 —— 放在后面等于永远不执行
          //（第一版我就写反了，端到端测试里 isEnabled 一直是 false 才暴露出来）。
          //
          // 用户要求「拨那个开关就等于开关整个团队」。官方把选择写成 Lead 会话里的
          // `team/mode { enabled }`（dsh-agent-team/src/index.ts:116、types.ts:177），
          // 而 session/event 对每次 append 都同步广播（dsh-session/src/index.ts:972-992
          // 的 commit()），所以这个事件是**唯一可靠的观察点**。
          if (event.type === 'team/mode') {
            syncFromOfficialMode(target, session, event);
            return;
          }
          // ── 跨 turn 重装必须排在账本过滤**之前**（2026-11-28 第六轮真机 R6）──────────
          // 现场（子会话 ddf299fb）：turn 1 交了报告 → 官方 dsh-subagent 的
          // watchLocalSettlement 判定 idle → finishDisposal → 销毁整个队员作用域
          //   （dsh-subagent/lib/index.js:2077-2105 的 settle、:2153 的 handle.dispose()），
          // 于是 agent/disposed 打到我们这里 → disposeInstalled 把 state.installed 清掉。
          // turn 2 开始时宿主已经把成员作用域整个重建过：团队工具 9 个 → 164 个（官方全套），
          // report_result 变 unknown tool（seq=70 原文），冻结守卫也一并消失（seq=46 的 edit 真的写成功了）。
          // 而重装逻辑原来排在下面 `entry === undefined` 之后 —— 账本刚被清空，
          // 于是**提前 return，重装永远执行不到**。诊断通道还是空的，因为它压根没跑。
          // 修法：把「这名 agent 是不是队员」的判断改成**不依赖账本**的活体查表，
          // 重装放在账本过滤前面；重装成功后会重建账本，后面那段再走原路。
          //
          // ⚠️ 进度记账必须排在这个分支**之前**（仓库闸门当场抓到过）：
          // 活动记账的口径是「这名队员的会话里追加了任何事件」，而 turn/start 本身就是
          // 最该被记成「动过」的那类事件。放在下面那个 return 之后 = 纯推理的队员永远
          // 显示没活动，Lead 会把一个正在干活的队员当成卡死。
          noteMemberActivity(agentId, event.time);
          if (event.type === 'turn/start') {
            // ── P5（2026-12-14 第三轮真机 verify-p3）：在 preStep 之前对齐模型选择 ──
            // preStep 在派发 agent/pre-step 之前就读走了 this.model.current()（dsh-agent-loop :710），
            // 我们在 pre-step 监听器里的 select() 对当前步太晚。turn/start 早于 preStep，必须这里做。
            repairMemberModelSelection(target, session);
            try {
              const live = liveAgents(target).find((candidate) => agentIdOf(candidate) === agentId);
              if (live !== undefined && live !== null && isTeammateAgent(agentTeamsOf(target), live)) {
                const missing = missingTeamTools(live.ctx);
                const known = state.installed.get(agentId);
                // ── 2026-12-14 第四轮真机（session-d710ceb7）：两条路分开走 ─────────────
                // 账本**还在**、只是工具被就地清过 → **只补缺的那几个**，绝不拆已装的：
                //   dispose 会连带卸掉 root registry，再挂就是一套新的 entry 对象；
                //   而 preStep 的健康路径要求「这一步声明的 entry === root 解析的 entry」
                //   （dsh-tools:837 的 `===`），重挂就等于把当前步的工具全判成 unknown。
                // 账本**已空**（作用域被官方销毁重建）→ 只能完整安装；但这一步**不做预设重绑**：
                //   select() 对已开播会话必然被官方锁拒，recompose() 会 emit tools/change 并重算
                //   PTC binding —— 在 turn 进行中做这件事同样是「快照之后改工具面」。
                //   重绑只在 spawn（agent/created）那一次做，那时还没有任何 ToolStep 快照。
                if (known !== undefined && missing > 0) {
                  const topUp = topUpMemberTools(target, live, known);
                  if (topUp.ok === true) recordNote(`队员 ${agentId}：新 turn 开始时团队工具面缺 ${missing} 个（只补缺，不重建），已补 ${topUp.added.length} 个`);
                  else recordDiagnostic(`队员 ${agentId}：新 turn 补装团队工具面失败：${String(topUp.reason ?? '未提供原因')}`);
                } else if (known === undefined) {
                  const rerun = forceSyncMember(target, live, { skipPresetRebind: true });
                  const why = `缺 ${missing} 个 / 账本 已空`;
                  if (rerun.ok === true) recordNote(`队员 ${agentId}：新 turn 开始时团队工具面不在（${why}），已重装（本轮不做预设重绑）`);
                  else recordDiagnostic(`队员 ${agentId}：新 turn 重装团队工具面失败：${String(rerun.reason ?? '未提供原因')}`);
                }
              }
            } catch (error) {
              recordDiagnostic(`新 turn 重装团队工具面抛错（已吞掉）：${messageOf(error)}`);
            }
          }
          const entry = state.installed.get(agentId);
          // 只关心队员：Lead 那一条记录 name 恒为 'lead'（installRoot），队员恒是队员名。
          if (entry === undefined || entry.name === undefined || entry.name === 'lead') return;
          // ── 进度记账（2026-11-19 session-9677126a 的根因）────────────────────
          // 这一段必须排在下面所有 return **之前**：turn/start / turn/end / llm/retry
          // 都会提前 return，而「队员动过」恰恰包括这些事件。放在任何一个 return 后面，
          // 都会让最需要被观察的那类活动（整轮只在推理、没有工具调用）漏记。
          // 这条就是 Lead 区分「在干活」与「真卡住」的唯一事实来源，见 lastActivity 的注释。
          // 写入点已经上移到 team/mode 之后、turn/start 重装之前（那里才真正「所有 return 之前」）。
          // llm/retry：**只观测，不改变任何行为**（2026-10-05 审查 §1-⑥）。
          // 宿主本来就在自动退避（dsh-llm 的 maxRetries=5 / 500ms 起 / 1e4 上限 / 抖动 .1，
          // 可重试码含 RATE_LIMIT），插件要做的是**让 Lead 看得见**它发生过——
          // 否则「被限流打死的队员」与「干完没交报告的队员」在状态面上长得一模一样。
          // 注意：审查报告明确列了「不该借参照的退避重排队」：本地队员是常驻 continuable 会话，
          // 重排队要么杀会话（丢掉「返工回同一个队员」这条纪律），要么挂着继续占名额。
          // 参照自己那份「开启前 4 条实机确认」里还有 2 条本地未验证 ⇒ 未确认前只做观测。
          if (event.type === 'llm/retry') {
            noteRetryEvent(agentId, event?.data);
            return;
          }
          // 新一轮开始 = 上一条重试记录作废。参照的采集内核特意点过这个细节
          //（src/rate-limit-signal.ts 的「不跨轮沿用旧码」）：一个十分钟前被限流、
          // 现在跑得好好的队员，不该继续挂着那条旧码——那会让 Lead 误判它还在挨限流。
          if (event.type === 'turn/start') {
            clearRetryEvent(agentId);
            noteTurnStart(agentId);
            // 跨 turn 重装**不在这里**：它必须排在账本过滤之前（上面那一段）。
            // 原因见那段注释 —— agent/disposed 会清空 state.installed，
            // 而这里只在 entry 存在时才可达，账本一空这条路就永远进不来了。
            return;
          }
          if (event.type === 'turn/end') {
            // 第三个实参是错误正文：error 收尾时必须留下「为什么」（2026-11-15 第六轮）。
            // 第四个实参是错误码（2026-12-07）：可重试判定优先看它，而不是猜正文。
            noteTurnEndReason(
              agentId,
              event?.data?.reason?.kind,
              event?.data?.reason?.error?.message,
              event?.data?.reason?.error?.code,
            );
            // ── 自动唤醒（2026-12-07 第九轮，用户要求「优先让 Lead 唤醒」）──────────
            // 排在 settleTurnEnd **之前**读账本：settleTurnEnd 会兑现推迟的拆装
            // （关团场景下 disposeInstalled 清掉 state.installed，队员名就取不到了）。
            // 必须 fire-and-forget：这是 session/event 的同步回调，await 会阻塞事件分发。
            // 失败全部在 autoWakeRetriable 内部吞掉并记诊断，绝不冒泡到这里。
            if (autoWakeMode(state.config) === 'always') {
              const record = lastTurnEnds.get(agentId);
              if (record !== undefined) {
                void autoWakeRetriable(target, agentOfEntry(target, agentId), agentId, record)
                  .catch((error) => recordDiagnostic(`自动唤醒路径抛错（已吞掉）：${messageOf(error)}`));
              }
            }
            // 关团时因「这一轮还在跑」被推迟拆装的队员，现在拆（终态与立刻拆完全相同，
            // 只是没有在它中途把脚下的 executor 抽走）。见 state.running 的长注释。
            settleTurnEnd(agentId);
            return;
          }
        } catch (error) {
          recordDiagnostic(`session/event 记账失败（已吞掉）：${messageOf(error)}`);
        }
      }),
    );
  } catch (error) {
    recordDiagnostic(`订阅 session/event 失败（截断标志不可用，团队功能不受影响）：${messageOf(error)}`);
  }
  state.watch = disposers;
}

/**
 * 按当前已开启的 root 记账，给所有活体 agent 补齐安装（幂等）。
 * 由 lib/index.js 在宿主启动时调用；启动瞬间通常还没有 root 被开启（团队默认关闭、
 * 开启状态不跨重启持久化），所以它是「冷恢复 + 补装」的统一入口，而不是持久化开关。
 * @param ctx - 宿主 ctx。
 * @returns 每个 agent 的处理结果（供日志/排查）。
 */
export function reconcileAgents(ctx) {
  const agentTeams = agentTeamsOf(ctx);
  const results = [];
  for (const candidate of liveAgents(ctx)) {
    try {
      const result = syncAgent(ctx, candidate, agentTeams);
      if (result.handled === true) results.push({ agentId: agentIdOf(candidate), ...result });
    } catch (error) {
      recordDiagnostic(`补装 agent ${agentIdOf(candidate) ?? '?'} 失败（已吞掉）：${messageOf(error)}`);
    }
  }
  return results;
}

// ── 工作区画布（lib/graph.js 的接线）────────────────────────────────────────

/**
 * 找到某个会话所属团队的 Lead agent。
 * 官方成员面板在**队员会话**里也会显示（openTeammate 用 parentSessionId 回到 Lead），
 * 所以画布的入口同样必须从队员会话打得开：先按 sessionId 找活体 agent，
 * 再用域服务的 membership.root 回到 Lead；找不到就退回「这个会话自己就是 Lead」。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 客户端报来的会话 id（可能带 session- 前缀，也可能不带）。
 * @returns {Promise<{ok:boolean, lead?:object, error?:string}>}
 */
export async function leadForSession(ctx, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, error: '缺少 sessionId' };
  const agentTeams = agentTeamsOf(ctx);
  const bare = normSessionId(sessionId);
  let self;
  for (const agent of liveAgents(ctx)) {
    const id = normSessionId(agentIdOf(agent) ?? '');
    const sid = normSessionId(sessionIdOf(agent) ?? '');
    if (id === bare || sid === bare) { self = agent; break; }
  }
  if (self === undefined) {
    // ── 团队已结束（额度耗尽 / 会话中断）时的兜底 ────────────────────────────
    //
    // 用户 2026-10-08 报的 #5（原话）：「我的额度没有了，对话断了，这很正常，
    // 但是工作区为啥看不了了？」截图错误：「找不到会话 00001010-… 对应的活动 agent」。
    //
    // 根因：额度耗尽后**队员 agent 全部销毁**，而用户是在**队员会话**里打开工作区的
    // （官方成员面板在队员会话里也显示），于是 liveAgents 里找不到这个会话 → 直接失败 →
    // 画布整页打不开。可历史事实全在日志里，画布完全可以按「历史快照」画出来。
    //
    // 判据：读该会话日志的 `session` 头，取 `parentSession`（队员 → 父会话）；
    // 若父会话本身也是某人的子会话就继续向上（有界 8 层，防环）。
    // 拿到的顶层 id 就是 Lead 会话 id —— 用它合成一个**只带 session 的假 agent**：
    // 统计与成员名单都从日志折出来（lib/graph.js 的持久路径），不需要任何活体 agent。
    const recovered = await recoverEndedTeam(ctx, sessionId, bare);
    if (recovered !== undefined) return recovered;
    if (state.roots.has(sessionId) || state.roots.has(bare) || state.roots.has(`session-${bare}`)) {
      return { ok: false, error: '该会话的 Lead 当前没有活体 agent（团队可能已结束）' };
    }
    return { ok: false, error: `找不到会话 ${sessionId} 对应的活动 agent（团队未开启或已切换会话）` };
  }
  if (agentTeams === undefined) return { ok: true, lead: self };
  const membership = safeMembership(agentTeams, self);
  if (membership !== undefined && membership.root !== undefined && membership.root !== null) {
    return { ok: true, lead: membership.root };
  }
  return { ok: true, lead: self };
}

/** 从日志恢复已结束团队的顶层会话 id 时，向上追溯的最大层数（防环/防坏数据）。 */
const RECOVER_MAX_DEPTH = 8;

/**
 * 团队已结束时的兜底：沿 `parentSession` 找到顶层（Lead）会话，合成一个「只读历史」的 Lead agent。
 *
 * 返回的 agent 带 `session: undefined`（没有活体会话）与一个 `historyOnly: true` 标记，
 * 让上层（collectGraph）知道「这是从日志恢复的历史快照」而不是活体团队。
 *
 * ⚠️ 合成的 agent **绝对不能**带 `session`：`statsForSession` 见 `session != null` 就走
 * **活体增量**路径，而假 session 折不到任何事件 → 持久路径被短路 → 全部统计变 0
 * （实测：给假 session 后只剩 lead 一个节点、全 0；不给则是 4 节点 30166059 token）。
 *
 * 三条恢复路径（缺一条就会让某类用户打不开工作区，均已用真实日志验证）：
 *   ① 队员会话 → 沿 header.parentSession 上溯到 Lead；
 *   ② id 前缀双试：队员目录是**裸 uuid**、Lead 目录**带 session- 前缀**，
 *      真实目录里 `session-00001010-…` 并不存在 → 原样 open 会失败（实测）；
 *   ③ **Lead 自己的会话**（没有 parentSession）→ 用官方持久投影缓存判「这是不是某个团队的 Lead」，
 *      否则「在 Lead 会话里点进入工作区」这条常规路径在额度耗尽后仍然报错（实测）。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 原始会话 id（可能带 session- 前缀）。
 * @param {string} bare - 去掉前缀的 id。
 * @returns {Promise<{ok:true, lead:object, historyOnly:true}|undefined>} 恢复失败返回 undefined。
 */
async function recoverEndedTeam(ctx, sessionId, bare) {
  const persistence = pick(ctx, 'sessionPersistence');
  if (persistence === undefined || persistence === null || typeof persistence.open !== 'function') return undefined;
  let current = sessionId;
  let moved = false;
  for (let depth = 0; depth < RECOVER_MAX_DEPTH; depth += 1) {
    const parent = await readParentSession(persistence, current);
    if (typeof parent !== 'string' || parent === '') {
      // 没有父会话了：current 就是顶层。
      // 若第一轮就没有 parent（depth === 0 且没上溯过），说明请求的**就是 Lead 会话**本身
      // —— 还要确认它真的是某个团队的 Lead（见 ③），否则会把「一个普通会话」当成团队。
      break;
    }
    if (normSessionId(parent) === normSessionId(current)) break;   // 自环
    current = parent;
    moved = true;
  }
  const rootBare = normSessionId(current);
  if (rootBare === '') return undefined;
  if (!moved) {
    // 没上溯过：请求的就是顶层会话。只有它确实是某个团队的 Lead 才恢复。
    if (bare === rootBare && !(await isTeamLeadSession(ctx, persistence, current))) return undefined;
  }
  // 合成 agent：没有活体 session（session 留 undefined），collectGraph 会全走持久路径。
  return { ok: true, lead: { id: current, historyOnly: true }, historyOnly: true };
}

/**
 * 判断一个**顶层会话**（没有 parentSession）是不是某个团队的 Lead 会话。
 *
 * 判据：官方持久投影缓存里的 `agentTeam` 视图有 **>1 个成员**（lead + 至少一个队员）
 * **或至少一条任务**。为什么加上任务：2026-12-20 真机 session-2581ba51 的投影是
 * `{ tasks: 非空, members: 缺省 }` —— 团队结束后官方只保留任务账本、成员行被清空。
 * 旧判据只看成员，于是「在 Lead 会话里打开工作区」直接报「找不到活动 agent」，任务板更打不开。
 * 任务只能由团队模式创建（team_task_create 只在开团后出现），「有任务」本身就是团队证据。
 * 为什么不用「有 agentTeam 行」当判据：实测 213 份缓存记录里只有 9 份 `members` 非空，
 * 其余是空行 —— 用「有行」会把普通会话误判成团队。
 * 为什么读缓存而不是折日志：官方把成员与任务都投影在 `agentTeam` 里（一次拿到两样），
 * 且与官方面板读的是同一份权威数据。
 * @param ctx - 宿主 ctx。
 * @param {object} persistence - sessionPersistence 服务。
 * @param {string} sessionId - 顶层会话 id。
 * @returns {Promise<boolean>}
 */
async function isTeamLeadSession(ctx, persistence, sessionId) {
  const cache = pick(ctx, 'sessionProjectionCache');
  if (cache === undefined || cache === null || typeof cache.cachedSnapshot !== 'function') return false;
  const header = await readSessionHeaderWithFallback(persistence, sessionId);
  if (header === undefined) return false;
  try {
    // cachedSnapshot 的 meta 参数是**存储头**（不是 session 对象）。
    const snapshot = cache.cachedSnapshot(header, ['agentTeam']);
    const team = snapshot?.values?.agentTeam;
    const members = team?.members;
    const tasks = team?.tasks;
    return (Array.isArray(members) && members.length > 1)
      || (Array.isArray(tasks) && tasks.length > 0);
  } catch {
    return false;
  }
}

/**
 * 打开一个会话句柄，**id 前缀双试**。
 *
 * 为什么必须双试（实测 2026-10-08）：持久层按目录名**精确匹配**，而真实目录里
 * 队员是裸 uuid（`00001010-…`）、Lead 带前缀（`session-0000100c-…`）。
 * 客户端报上来的 id 可能带也可能不带前缀，只试一种就会有一半路径 open 失败。
 * @param {object} persistence - sessionPersistence 服务。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<object|undefined>} handle 或 undefined。
 */
async function openWithPrefixFallback(persistence, sessionId) {
  const bare = normSessionId(sessionId);
  const candidates = [sessionId];
  if (bare !== sessionId) candidates.push(bare);
  else candidates.push(`session-${bare}`);
  for (const id of candidates) {
    if (typeof id !== 'string' || id === '') continue;
    try {
      return await persistence.open(id, 'read', {});
    } catch {
      /* 试下一种写法 */
    }
  }
  return undefined;
}

/**
 * 只要**存储头**时的入口（双前缀写法与 openWithPrefixFallback 同款）。
 *
 * 为什么单独存在：官方 `persistence.open()` 为了给出 header 也会把整份日志解码一遍
 * （实测 25 MB 会话 = 1205 ms）。而下面两处只读 header 就够：
 *   - `isTeamLeadSession`（判「这个顶层会话是不是某个团队的 Lead」）；
 *   - `recoverMemberIds` 的投影缓存分支（`cachedSnapshot(handle.header, …)`）。
 * 走 graph.js 的冷日志快照后，这两处与画布/浮窗共用同一份解码结果。
 * @param {object} persistence - sessionPersistence 服务。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<object|undefined>} 存储头或 undefined。
 */
async function readSessionHeaderWithFallback(persistence, sessionId) {
  const bare = normSessionId(sessionId);
  const candidates = [sessionId];
  if (bare !== sessionId) candidates.push(bare);
  else candidates.push(`session-${bare}`);
  for (const id of candidates) {
    if (typeof id !== 'string' || id === '') continue;
    const snapshot = await readSessionHeader(persistence, id);
    if (snapshot !== undefined) return snapshot.header;
  }
  return undefined;
}

/**
 * 读一个会话日志的 `parentSession`（没有则空串）。
 *
 * ⚠️ **必须读 `handle.header`，不能扫 `handle.read()` 的 events**。
 * 实测证据链（2026-10-08）：
 *   * 会话日志是 jsonl，`session` 头就是**第 1 行**
 *     （`{"type":"session","version":4,"id":"00001010-…","parentSession":"session-0000100c-…",…}`）；
 *   * 官方 jsonl 后端 `scanLog(buffer)` 把第 1 行解析成 `meta`，events 只从第 2 行开始
 *     （dsh-session-persistence-jsonl/lib/index.js:2801，随后 :2825 `const { events, ...rest } = parsed`
 *      把 meta 剥掉）；
 *   * `handle.read()` 只返回 `{ eventState, events }`（同文件 :62-92）。
 * 所以「在 events 里找 type==='session'」**一次都命中不了** —— 我第一版就是这么写的，
 * 恢复功能静默失效（这个错误只有用真后端跑才能发现，纯读代码看不出来）。
 * 官方自己也读 header：dsh-experimental-agent-team 的 readPersistedSession 返回 `header: handle.header`。
 * @param {object} persistence - sessionPersistence 服务。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<string>} 父会话 id 或空串。
 */
async function readParentSession(persistence, sessionId) {
  // ⚠️ 走 graph.js 的**冷日志快照**，不要在这里自己 open 一次。
  // 官方 jsonl 后端 open() 为了给出 header 也要整份解码日志（实测 25 MB 会话 = 1205 ms），
  // 而这条路径在「团队已结束」时要沿 parentSession 上溯多层 —— 那几层各自都是一次全量解码。
  // 快照与画布/浮窗共用，命中即零成本；TTL（graph.js 的 COLD_LOG_TTL_MS）保证活体写入后仍读到最新一版。
  const bare = normSessionId(sessionId);
  const candidates = [sessionId];
  if (bare !== sessionId) candidates.push(bare);
  else candidates.push(`session-${bare}`);
  for (const id of candidates) {
    if (typeof id !== 'string' || id === '') continue;
    const snapshot = await readSessionHeader(persistence, id);
    if (snapshot === undefined) continue;
    // 权威位置：header。同时兜住「header 缺失但 events 里真有」的其它后端实现。
    const fromHeader = snapshot.header?.parentSession;
    if (typeof fromHeader === 'string' && fromHeader !== '') return fromHeader;
    return '';
  }
  return '';
}

/**
 * 取某个团队**历史累计**的队员名（含已结束的），用于 spawn 的名字去重。
 *
 * ⚠️ 为什么必须有（2026-11-10 真机 session-7cb008a5 seq=102）：
 * 官方的队员名是**永不复用**的——roster 是历史累计记录，phase 只转 active/failed、从不移除。
 * 而 `agentTeams.listMembers(lead)` 只返回**当前在册**的活体行。
 * 于是插件侧用活体名单算候选名，给出的名字可能早已被历史用过：
 *   seq=102 我建议 "改成 builder"，Lead 照做却被官方以
 *   「name "builder-alpha" 在本团队的历史记录里已经用过」拒掉 ——
 *   两套判重口径不一致，插件给的"下一步"反而是错的。
 * 来源两条，与 recoverMemberIds 同一套顺序（先投影缓存、后日志），都能拿到历史：
 *   ① 官方持久投影缓存的 `agentTeam.members`（与官方面板同源）；
 *   ② 退回 Lead 会话日志里的 `team/member` 事件（每一次创建都留痕）。
 * 拿不到就返回空数组 —— 调用方退化成只用活体名单，不阻断创建（官方自己会再判一次）。
 * @param {object} ctx - 宿主 ctx。
 * @param {string} sessionId - 发起会话 id（Lead 或任一队员）。
 * @returns {Promise<string[]>} 历史队员名（不含 lead）。
 */
export async function historicalMemberNames(ctx, sessionId) {
  const names = [];
  try {
    const found = await leadForSession(ctx, sessionId);
    if (found.ok !== true) return [];
    const leadId = typeof found.lead?.session?.id === 'string' ? found.lead.session.id : found.lead?.id;
    if (typeof leadId !== 'string' || leadId === '') return [];
    const persistence = pick(ctx, 'sessionPersistence');
    if (persistence === undefined || persistence === null) return [];
    // ① 投影缓存（权威、一次拿全）
    const cache = pick(ctx, 'sessionProjectionCache');
    if (cache !== undefined && cache !== null && typeof cache.cachedSnapshot === 'function') {
      const header = await readSessionHeaderWithFallback(persistence, leadId);
      if (header !== undefined) {
        try {
          const members = cache.cachedSnapshot(header, ['agentTeam'])?.values?.agentTeam?.members;
          if (Array.isArray(members)) {
            for (const row of members) {
              if (typeof row?.name === 'string' && row.name !== '' && row.role !== 'lead') names.push(row.name);
            }
          }
        } catch {
          /* 落到 ② */
        }
      }
    }
    if (names.length > 0) return [...new Set(names)];
    // ② Lead 日志里的 team/member 事件（rc.2 形状；rc.3 已无此事件，读法保留为兼容）
    const snapshot = await readSessionEvents(persistence, leadId);
    if (snapshot !== undefined) {
      for (const event of snapshot.events) {
        if (event?.type !== 'team/member') continue;
        const row = event.data?.member;
        if (typeof row?.name === 'string' && row.name !== '' && row.role !== 'lead') names.push(row.name);
      }
    }
    if (names.length > 0) return [...new Set(names)];
    // ③ Lead 日志里的 subagent/catalog 事件（rc.3 形状）——官方判重的同一份账本。
    // 2026-11-29 真机 session-e1988689 第二轮（10/10 历史撞名复活）的根因修复：
    // rc.3 的成员历史累计落在 Lead 会话的 `subagent/catalog` 事件上（官方
    // dsh-subagent/lib/index.js 的 subagentCatalogProjectionDefinition，key="subagentCatalog"，
    // 事件 data 形状 {version:3, childId, childCreatedAt, mode, label, name}；官方 reserveName
    // → catalogNames(catalogOf(...)) 判的就是这份 append-only 目录）。上面的 "team/member"
    // 是 rc.2 形状、rc.3 上**不存在**（本会话日志实测 0 条），投影缓存又是 rc.2 的 agentTeam
    // 键——于是跨宿主重启后三源全空，自动命名撞死在上一轮用过的名字上。
    // catalog 事件是 append-only 且带 name（"historical entries contribute none" 指的是
    // 无名行，named 行一直在），直接读事件即可，不依赖投影缓存版本。
    if (snapshot !== undefined) {
      for (const event of snapshot.events) {
        if (event?.type !== 'subagent/catalog') continue;
        const name = event.data?.name;
        if (typeof name === 'string' && name !== '') names.push(name);
      }
    }
  } catch {
    return [];
  }
  return [...new Set(names)];
}

/**
 * 采集团队画布图（工作区页的唯一数据源）。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 发起会话 id（Lead 或任一队员）。
 * @param clientLabelsHash - 可选：客户端上一轮拿到的标签表指纹，一致时省略表本体
 *   （见 lib/graph.js 的 TOOL_LABELS_HASH；抽屉每 1.2~3 秒轮询，整张双语表实测 7KB）。
 * @returns {Promise<object>} {ok:true, graph, leadSessionId, toolLabelsHash} 或 {ok:false, error}。
 */
export async function teamGraph(ctx, sessionId, clientLabelsHash) {
  const found = await leadForSession(ctx, sessionId);
  if (found.ok !== true) return found;
  const agentTeams = agentTeamsOf(ctx);
  // 历史快照（团队已结束、从日志恢复）：此时**允许域服务缺席** ——
  // 成员与任务都从持久投影缓存/日志恢复（collectGraph 的兜底路径），
  // 拿不到域服务不该让用户看不到历史拓扑。
  if (agentTeams === undefined && found.historyOnly !== true) {
    return { ok: false, error: '官方 Agent Teams 域服务不可用（agent-team 行被禁用？）' };
  }
  // 历史快照：isEnabled 查的是活体 agent 的账，这里没有活体，所以跳过这道闸门 ——
  // 能恢复出 parentSession / 投影缓存里有成员，本身就证明「这个会话属于某个团队」。
  if (found.historyOnly !== true && !isEnabled(found.lead)) {
    return { ok: false, error: '该会话还没有开启团队：先用 /team 开启，再进入工作区。', notEnabled: true };
  }
  // 两账对账（2026-11-07 T10）：把插件记录的结构化报告一并交给画布采集，
  // graph.js 的 reconcileTasks 据此算「报告 ↔ 任务板」的双向欠账（evidence + gaps）。
  // 报告是插件进程内存态（重启清空）——历史快照里对不出账是**如实**的，不是缺陷。
  // 节点档分段条（T12 ①）：按当前配置快照解析每名队员的预设/呈现档（roster.memberProfile
  // 的口径），随画布发给浏览器——只有宿主读得到配置，浏览器只画事实（§6:1023 的分工）。
  const config = peekConfig();
  return collectGraph({
    ctx,
    agentTeams,
    leadAgent: found.lead,
    isTeamEnabled: isEnabled,
    clientLabelsHash,
    reports: recentReports().items,
    profileOf: (name) => memberProfile(config, name),
    // 冻结验收文件账本（P0-A，lib/tools.js:3286 的 team_task_create 在 complete 分支记的）：
    // 官方 projectTaskView 没有 acceptanceFiles 这个键，前端任务板却一直在读它 ——
    // 由 collectGraph 并进任务行（见那里任务行那段注释）。
    acceptanceOf: (taskId) => acceptanceFilesOf(taskId),
  });
}

/**
 * 团队已结束时恢复成员 id 列表（给 `teamConversation` 的白名单用）。
 *
 * 两条来源，先缓存后日志：
 *   ① 官方持久投影缓存的 `agentTeam.members`（一次拿到权威成员名单）；
 *   ② 退回折 Lead 会话日志里的 `team/member` 事件（缓存不可用时）。
 * 拿不到就返回空数组 —— 调用方据此按原错误失败（**不放开**白名单，避免越权读别的会话）。
 * @param ctx - 宿主 ctx。
 * @param {string} leadId - Lead 会话 id。
 * @returns {Promise<string[]>} 成员 id 列表（不含 Lead）。
 */
async function recoverMemberIds(ctx, leadId) {
  const persistence = pick(ctx, 'sessionPersistence');
  if (persistence === undefined || persistence === null || typeof persistence.open !== 'function') return [];
  const ids = [];
  // ① 投影缓存
  const cache = pick(ctx, 'sessionProjectionCache');
  if (cache !== undefined && cache !== null && typeof cache.cachedSnapshot === 'function') {
    try {
      const header = await readSessionHeaderWithFallback(persistence, leadId);
      if (header !== undefined) {
        const members = cache.cachedSnapshot(header, ['agentTeam'])?.values?.agentTeam?.members;
        if (Array.isArray(members)) {
          for (const row of members) {
            if (typeof row?.id === 'string' && row.id !== '' && row.role !== 'lead') ids.push(row.id);
          }
        }
      }
    } catch {
      /* 落到 ② */
    }
  }
  if (ids.length > 0) return ids;
  // ② Lead 日志里的 team/member 事件（走冷日志快照：与画布/浮窗共用同一份解码结果）
  try {
    const snapshot = await readSessionEvents(persistence, leadId);
    if (snapshot === undefined) return [];
    for (const event of snapshot.events) {
      if (event?.type !== 'team/member') continue;
      const id = event.data?.member?.id;
      if (typeof id === 'string' && id !== '') ids.push(id);
    }
  } catch {
    return [];
  }
  return [...new Set(ids)];
}

/**
 * 读某个成员会话的对话尾部（浮动窗口用）。
 * 权限：只允许读**本团队**的会话（Lead 或任一成员 id），防止拿这个 op 翻别的会话。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 发起会话 id。
 * @param targetId - 要读对话的成员会话 id。
 * @param limit - 行数上限。
 * @returns {Promise<object>}
 */
export async function teamConversation(ctx, sessionId, targetId, limit = 120) {
  const found = await leadForSession(ctx, sessionId);
  if (found.ok !== true) return found;
  if (typeof targetId !== 'string' || targetId === '') return { ok: false, error: '缺少 targetId' };
  // 权限：只允许读**本团队**的会话（Lead 或任一成员）。白名单逻辑与 teamImage 共用
  // teamAllowedSessions —— 两处各写一份迟早会漂移（一处放开了另一处没放开）。
  const allowedResult = await teamAllowedSessions(ctx, found);
  if (allowedResult.ok !== true) return allowedResult;
  const allowed = allowedResult.allowed;
  const wanted = normSessionId(targetId);
  if (wanted === '' || !allowed.has(wanted)) {
    return { ok: false, error: '只能查看本团队成员的对话' };
  }
  // ⚠️ 用 pick()（= ctx.get 逃生口）取 agents：cordis 属性访问未 inject 的服务会抛错，
  // 而 `ctx.agents?.get?.(...)` 的可选链捕获不了抛错的 getter（这里以前也没有 try/catch，
  // 异常会一路冒到 handleApi 变成 {ok:false} → 浮窗读不到对话）。
  const registry = pick(ctx, 'agents');
  const agent = registry?.get?.(wanted) ?? registry?.get?.(targetId);
  // 活体优先、持久兜底：宿主重启后队员没有活体 agent，但它的日志还在（判据同 statsForSession）。
  // ⚠️ 必须先试 pick()（= ctx.get）：cordis 里属性访问未 inject 的服务会抛错，
  // 写成 `ctx.sessionPersistence ?? pick(...)` 时属性访问先抛、整个表达式被 try 吞掉 →
  // persistence 恒为 undefined → 兜底从未生效（和 lib/graph.js 里同一个坑）。
  let persistence = pick(ctx, 'sessionPersistence');
  if (persistence === undefined) {
    try {
      persistence = ctx.sessionPersistence ?? undefined;
    } catch {
      persistence = undefined;
    }
  }
  const result = await readConversationTail(wanted, agent?.session, persistence, limit);
  // pending / settledSteps 必须一起带回去（2026-10-13）：
  //   * pending —— 宿主此前算了却没返回，前端那句「正在生成本步回复…」于是**永远不显示**；
  //   * settledSteps —— 弹窗的流式覆盖层靠它判断「这一步的流式内容已经进持久行了」，
  //     少了它就会把同一段思考画两遍（判据见 lib/graph.js 的 settledStepsOf）。
  return {
    ok: true,
    rows: result.rows,
    pending: result.pending === true,
    settledSteps: Array.isArray(result.settledSteps) ? result.settledSteps : [],
    // 数据年龄（2026-12-07，P1-2）：活体路径恒 0；兜底路径（没有活体 agent）可能来自
    // 60 秒 TTL 的冷日志快照，此前没有任何字段能如实说明「你拿到的是 N 秒前的快照」。
    snapshotAgeMs: Number.isFinite(result.snapshotAgeMs) ? Math.max(0, Math.round(result.snapshotAgeMs)) : 0,
    ...(result.note === undefined ? {} : { note: result.note }),
  };
}

/**
 * 浮窗「展开看详情」的取数（2026-10-14）。按行身份取那一行的输入/输出全文。
 *
 * 为什么不随对话行一起返回：抽屉每 1.2~3 秒轮询一次（lib/client.js 的 scheduleDrawer），
 * 把每次工具调用的参数与结果都塞进行里，等于每轮把载荷放大几十倍。所以对话行只带
 * `hasDetail`，**用户真点开才走这个 op**（与官方 lazily mounted result card 同一分工，
 * 见 .probe-tmp/tool-client.js:1495）。
 *
 * ⚠️ 授权与 teamConversation / teamImage **同一条白名单**（共用 teamAllowedSessions）：
 * 这个 op 拿到的是会话正文，放开一边没放开另一边就是越权读取的口子 ——
 * 三处各写一份迟早漂移，所以白名单本身也是共用的。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 发起会话 id（工作区所在会话）。
 * @param targetId - 要读哪个成员的会话。
 * @param key - 行身份：`call:<callId>` 或 `turn:<turn>:<step>`（extractConversation 给的 detailKey）。
 * @returns {Promise<object>} {ok:true, ...detail} 或 {ok:false, error}
 */
export async function teamDetail(ctx, sessionId, targetId, key) {
  const found = await leadForSession(ctx, sessionId);
  if (found.ok !== true) return found;
  if (typeof targetId !== 'string' || targetId === '') return { ok: false, error: '缺少 targetId' };
  if (typeof key !== 'string' || key === '') return { ok: false, error: '缺少 key' };
  const allowedResult = await teamAllowedSessions(ctx, found);
  if (allowedResult.ok !== true) return allowedResult;
  const wanted = normSessionId(targetId);
  if (wanted === '' || !allowedResult.allowed.has(wanted)) {
    return { ok: false, error: '只能查看本团队成员的对话' };
  }
  const registry = pick(ctx, 'agents');
  const agent = registry?.get?.(wanted) ?? registry?.get?.(targetId);
  // pick() = ctx.get 逃生口：属性访问未 inject 的服务会抛错（本文件同一条坑，见 :1643 的注释）。
  const persistence = pick(ctx, 'sessionPersistence');
  const read = await readOwnEvents(wanted, agent?.session, persistence);
  if (read === null) {
    return { ok: false, error: `会话 ${wanted} 的事件读不到（没有活体 agent 且持久日志不可用）` };
  }
  const detail = detailOf(read.events, key);
  // 数据年龄如实带回（P1-2）：展开全文走的是同一份冷日志快照，可能落后最多 60 秒。
  return detail.ok === true ? { ...detail, snapshotAgeMs: read.snapshotAgeMs } : detail;
}
/**
 * 读一张**会话日志里引用过的图片**，返回 base64 —— 供浮窗真正渲染图片。
 *
 * 用户 2026-10-10 原话：「图片无法正常渲染！这个问题你也解决一下！」
 * 此前 `extractConversation` 把 image 块降级成纯文本 `[图片]`（lib/graph.js 的 textOfBlocks），
 * 所以用户只看到一个「[图片]」方块，看不到图。
 *
 * ── 为什么必须走官方 API，而不能自己读磁盘 ──────────────────────────────────
 * 附件存在**会话存储**里（不是普通文件），且官方 `sessionController.attachment(request)`
 * 带**授权校验**：
 *   dsh-api-session-controller/lib/index.js:3105 `attachment(request)` → `commands.attachment`
 *   同文件 :919 `const ref = referencedImage(source.events, String(request.attachmentId))`
 *        —— 只允许读「**被该会话日志引用过**的图片」，否则抛 attachment authorization unavailable
 *   返回 `{ attachment: <ref>, data: <base64> }`（:923-926；:922 是 ctx.attachments.readImage）
 *
 * 所以这里把「会话 + 附件 id」原样转给官方，由它做授权；本插件不碰存储、不绕校验。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 发起会话 id（工作区所在会话）。
 * @param targetId - 图片属于哪个会话（Lead 或某队员）。
 * @param attachmentId - 形如 `sha256:...` 的附件标识（来自对话行里的 image 块）。
 * @returns {Promise<{ok:boolean, data?:string, mediaType?:string, error?:string}>}
 */
export async function teamImage(ctx, sessionId, targetId, attachmentId) {
  const found = await leadForSession(ctx, sessionId);
  if (found.ok !== true) return found;
  if (typeof attachmentId !== 'string' || attachmentId === '') return { ok: false, error: '缺少 attachmentId' };
  // 授权口径与 teamConversation 完全一致：只允许读**本团队**成员的会话里的图片。
  const allowedResult = await teamAllowedSessions(ctx, found);
  if (allowedResult.ok !== true) return allowedResult;
  const wanted = normSessionId(targetId);
  if (wanted === '' || !allowedResult.allowed.has(wanted)) {
    return { ok: false, error: '只能查看本团队成员的对话' };
  }
  const controller = pick(ctx, 'sessionController');
  if (controller === undefined || typeof controller.attachment !== 'function') {
    return { ok: false, error: 'sessionController.attachment 不可用，无法读取图片' };
  }
  // ⚠️ 官方签名是 `attachment(request)` —— **只有一个参数**（与 prompt 不同，没有 signal）。
  //    这一点是本文件里两处「发送类」API 的差异所在，别照抄 prompt 的写法。
  //
  // ⚠️⚠️ id 形式必须**两种都试**（2026-10-10 用户报「图片显示成红框」的根因）：
  //    官方 `readSessionState(sessionId)`（dsh-api-session-controller/lib/index.js:1022-1029）
  //    先 `this.ctx.sessions.get(sessionId)` **精确匹配**，再退回 `inspectApiSession(ctx, sessionId)`。
  //    拿不到会话 → :919 `referencedImage(source.events, attachmentId)` 就没有 events 可查
  //    → :920 抛 `session/attachment-invalid` reason=`ATTACHMENT_NOT_REFERENCED`
  //    （"Image is not referenced by this session."）→ 前端渲染成红框。
  //    而本插件历史代码里两种形式都出现过（Lead 的 id 带 `session-` 前缀、
  //    域服务 member.id 是裸 uuid），所以**不能假定哪一种**：先试原名、
  //    再试归一后的形式，谁成功用谁。
  const candidates = [];
  for (const id of [targetId, wanted, `session-${wanted}`]) {
    if (typeof id === 'string' && id !== '' && !candidates.includes(id)) candidates.push(id);
  }
  let lastError = '';
  for (const candidate of candidates) {
    try {
      const result = await controller.attachment({ sessionId: candidate, attachmentId });
      if (result === null || result === undefined) { lastError = '附件不存在或无权读取'; continue; }
      const data = typeof result.data === 'string' ? result.data : '';
      if (data === '') { lastError = '附件读取返回空数据'; continue; }
      const mediaType = typeof result.attachment?.mediaType === 'string' ? result.attachment.mediaType : '';
      return { ok: true, data, ...(mediaType === '' ? {} : { mediaType }) };
    } catch (error) {
      lastError = messageOf(error);
      // 只在「会话/附件对不上」时换下一种 id 形式重试；其它错误（存储故障等）直接返回。
      const text = String(lastError);
      if (!/not-referenced|not referenced|not-found|attachment-invalid|authorization unavailable/i.test(text)) {
        return { ok: false, error: lastError };
      }
    }
  }
  return { ok: false, error: lastError === '' ? '附件读取失败' : lastError };
}

/**
 * 本团队允许被读取的会话集合（teamConversation / teamImage 共用，避免两套白名单漂移）。
 * @param ctx - 宿主 ctx。
 * @param {{ok:boolean, lead?:object}} found - leadForSession 的结果。
 * @returns {Promise<{ok:boolean, allowed?:Set<string>, error?:string}>}
 */
async function teamAllowedSessions(ctx, found) {
  const leadId = sessionIdOf(found.lead) ?? agentIdOf(found.lead);
  const allowed = new Set([normSessionId(leadId)]);
  const agentTeams = agentTeamsOf(ctx);
  if (agentTeams === undefined) return { ok: false, error: '官方 Agent Teams 域服务不可用' };
  // rc.3 下 listMemberRows 走 ctx.subagents.listDescendants；rc.2 下走 listMembers。
  const rows = await listMemberRows(agentTeams, found.lead);
  if (rows.length > 0) {
    for (const row of rows) {
      if (typeof row?.id === 'string') allowed.add(normSessionId(row.id));
    }
    return { ok: true, allowed };
  }
  // 两套来源都空：退回会话日志里翻历史成员 id。
  const recovered = await recoverMemberIds(ctx, leadId);
  if (recovered.length === 0) return { ok: false, error: '读取团队成员名单失败（listMemberRows 与日志两条来源都为空）' };
  for (const id of recovered) allowed.add(normSessionId(id));
  return { ok: true, allowed };
}

/**
 * 从工作区**带图片**发一条消息（用户 2026-10-10：「要支持直接在弹窗上传图片，
 * 和官方的对话页面应当一致」）。
 *
 * ── 为什么不能走 teamSend ────────────────────────────────────────────────────
 * `teamSend` 只构造 `content: [{type:'text', text}]`。图片需要
 * `{type:'image', data:<canonical base64>, mediaType, name?}` 块，由官方
 * `attachments.admitPromptContent` 转成 durable ref：
 *   dsh-attachment/lib/types/index.js 的 `admitPromptContent(content)`
 *     → 对 image 块调 `admitEncodedImages(this, content.filter(p => p.type==='image'))`
 *   dsh-attachment/lib/types/admission.js 的 `admitEncodedImages`：
 *     * **canonical base64 校验**（decode 后再 encode 必须与原文完全一致，否则
 *       抛 INVALID_IMAGE_BASE64）；
 *     * 再交给 saveImages 做张数/总字节/mediaType 白名单校验。
 * 而 prompt 的**内容闸门**本身允许「只有图片、没有文字」：
 *   dsh-api-session-controller/lib/index.js:649
 *     `hasPromptContent = content.some(part => part.type !== 'text' || part.text.trim() !== '')`
 *
 * ── 两条投递路径与 teamSend 完全一致（分流是硬要求）──────────────────────────
 *   * Lead  → `sessionController.prompt({sessionId, content, mode:'queue', requestId}, signal)`
 *   * 队员  → `subagents.prompt({parentSessionId, childSessionId, mode:'continuable',
 *              delivery:'queue', content}, signal)`
 *   ⚠️ 两处的 signal 都是**必填的第二位置参数**（见 teamSend 的长注释）。
 *
 * @param ctx - 宿主 ctx。
 * @param sessionId - 发起会话 id。
 * @param targetId - 发给谁。
 * @param text - 可选文字（与图片一起发时作为第一个 text 块）。
 * @param images - `[{data:<base64>, mediaType, name?}]`，最多 8 张。
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
export async function teamSendImages(ctx, sessionId, targetId, text, images) {
  const found = await leadForSession(ctx, sessionId);
  if (found.ok !== true) return found;
  if (typeof targetId !== 'string' || targetId === '') return { ok: false, error: '缺少 targetId' };
  const body = typeof text === 'string' ? text.trim() : '';
  const list = Array.isArray(images) ? images : [];
  if (list.length === 0) return { ok: false, error: '没有图片' };
  if (list.length > MAX_UPLOAD_IMAGES) return { ok: false, error: `一次最多 ${MAX_UPLOAD_IMAGES} 张图片` };
  // 构造官方 content：文字在前（若有），图片依次跟随。
  const content = [];
  if (body !== '') content.push({ type: 'text', text: body });
  let totalBytes = 0;
  for (const item of list) {
    if (item === null || typeof item !== 'object') return { ok: false, error: '图片形状不对' };
    const data = typeof item.data === 'string' ? item.data : '';
    const mediaType = typeof item.mediaType === 'string' ? item.mediaType : '';
    if (data === '') return { ok: false, error: '图片数据为空' };
    if (!UPLOAD_MEDIA_TYPES.has(mediaType)) {
      return { ok: false, error: `不支持的图片格式：${mediaType === '' ? '(未提供)' : mediaType}` };
    }
    // base64 体积估算（3/4）用于提前拦截超大图，避免把几十 MB 递给宿主。
    totalBytes += Math.floor((data.length * 3) / 4);
    if (totalBytes > MAX_UPLOAD_BYTES) return { ok: false, error: `图片总量超过 ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)}MB` };
    content.push({
      type: 'image',
      data,
      mediaType,
      ...(typeof item.name === 'string' && item.name !== '' ? { name: item.name.slice(0, 200) } : {}),
    });
  }
  const wanted = normSessionId(targetId);
  const leadId = sessionIdOf(found.lead) ?? agentIdOf(found.lead);
  const isLead = normSessionId(leadId ?? '') === wanted;
  const requestId = `dat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const tz = safeTimeZone();
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), SUBAGENT_SEND_TIMEOUT_MS);
  try {
    if (isLead) {
      const controller = pick(ctx, 'sessionController');
      if (controller === undefined || typeof controller.prompt !== 'function') {
        return { ok: false, error: 'sessionController 服务不可用，无法发送' };
      }
      // ⚠️ 判据必须与 teamSend **同一条**（2026-10-14 审查 P1-2）：这里原来写死 'queue'，
      // 于是同一个人**带图**发消息只能排队、**不带图**就能插话。用户 2026-10-13 报的
      // 「回复是排队不是插话」那次只修了 teamSend，这条路漏了（teamSendImages 零覆盖）。
      const leadRunning = found.lead?.status === 'running';
      const result = await controller.prompt({
        sessionId: leadId, content, mode: leadRunning ? 'steer' : 'queue', requestId,
        ...(tz === undefined ? {} : { clientTimeZone: tz }),
      }, abort.signal);
      return { ok: true, accepted: result?.accepted !== false, ...(leadRunning ? { via: 'steer' } : {}) };
    }
    const subagents = pick(ctx, 'subagents');
    if (subagents === undefined || typeof subagents.prompt !== 'function') {
      return { ok: false, error: 'subagents 服务不可用，无法给队员发消息' };
    }
    // 与 teamSend 的队员分支同判据（原来同样写死 delivery: 'queue'）。
    const registry = pick(ctx, 'agents');
    const memberAgent = registry?.get?.(wanted) ?? registry?.get?.(targetId);
    const memberRunning = memberAgent?.status === 'running';
    const result = await subagents.prompt({
      requestId, parentSessionId: leadId, childSessionId: targetId,
      mode: 'continuable', delivery: memberRunning ? 'steer' : 'queue', content,
      ...(tz === undefined ? {} : { clientTimeZone: tz }),
    }, abort.signal);
    return { ok: true, accepted: true, messageId: result?.messageId, ...(memberRunning ? { via: 'steer' } : {}) };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  } finally {
    clearTimeout(timer);
  }
}

/** 上传图片的格式白名单与配额（与官方 imageLimits 的常规取值一致；超限由官方再校验一次）。 */
const UPLOAD_MEDIA_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MAX_UPLOAD_IMAGES = 8;
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;

/**
 * 读某个成员会话「向用户提过的问」（`ask_user_question`）。
 *
 * 用户 2026-10-08 原话：「他提问的时候我在工作区看不到也收不到任何的提问信息，
 * 所以需要把界面直接接到聊天框里面」。
 *
 * 数据来源是**会话日志**（不是官方 `userQuestions` 投影）：实测全库 16 次
 * `ask_user_question` 调用都在日志里带完整问题与选项；而官方投影只跟踪 `mode: "timed"`，
 * 本机默认 legacy → 投影恒为空且不报错（靠它会静默失效，见 lib/graph.js 的 extractQuestions）。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 发起会话 id。
 * @param targetId - 要看谁的提问。
 * @returns {Promise<{ok:boolean, questions?:Array, error?:string, note?:string}>}
 */
export async function teamQuestions(ctx, sessionId, targetId) {
  const found = await leadForSession(ctx, sessionId);
  if (found.ok !== true) return found;
  if (typeof targetId !== 'string' || targetId === '') return { ok: false, error: '缺少 targetId' };
  const wanted = normSessionId(targetId);
  if (wanted === '') return { ok: false, error: '缺少 targetId' };
  const registry = pick(ctx, 'agents');
  const agent = registry?.get?.(wanted) ?? registry?.get?.(targetId);
  const persistence = pick(ctx, 'sessionPersistence');
  // 问题需要**整份**事件（ask 可能很早），用专门的读取路径而不是对话尾部窗口。
  const read = await readOwnEvents(wanted, agent?.session, persistence);
  if (read === null) {
    return { ok: true, questions: [], note: `会话 ${wanted} 的事件读不到（没有活体 agent 且持久日志不可用）`, snapshotAgeMs: 0 };
  }
  // 数据年龄如实带回（P1-2）：提问卡也走冷日志快照，可能落后最多 60 秒。
  return { ok: true, questions: extractQuestions(read.events, 20), snapshotAgeMs: read.snapshotAgeMs };
}

/**
 * 读一个会话的「自己的事件」（跳过 fork 继承前缀）。读不到返回 null。
 * @param sessionId - 会话 id（裸 uuid）。
 * @param session - 活体 session（可能 undefined）。
 * @param persistence - sessionPersistence（可能 undefined）。
 * @returns {Promise<{events:Array, snapshotAgeMs:number}|null>}
 *   `snapshotAgeMs` = 这份数据距今多久（活体路径恒 0；兜底路径来自冷日志快照，可能落后
 *   最多 COLD_LOG_TTL_MS）。2026-12-07 补：此前只回数组，调用方没有任何办法如实标注
 *   「你拿到的是 N 秒前的快照」（内部审计稿 的 P1-2）。
 */
async function readOwnEvents(sessionId, session, persistence) {
  if (session !== undefined && session !== null
    && typeof session.eventAt === 'function' && typeof session.seq === 'number') {
    const out = [];
    for (let seq = 0; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq);
      if (event !== undefined) out.push(event);
    }
    return { events: out, snapshotAgeMs: 0 };
  }
  if (persistence === undefined || persistence === null || typeof persistence.open !== 'function') return null;
  try {
    // 走冷日志快照：提问卡片轮询（team-questions）与画布/浮窗读的是同一份日志，
    // 各读各的会让同一份大日志在同一个 1.2 秒里被解压三次。
    const snapshot = await readSessionEvents(persistence, sessionId);
    if (snapshot === undefined) return null;
    return { events: snapshot.events, snapshotAgeMs: snapshot.snapshotAgeMs };
  } catch {
    return null;
  }
}

/**
 * 给队员投递消息的超时（毫秒）。
 *
 * 为什么需要：官方 `subagents.prompt(request, signal)` 的 signal 承担「调用方取消」语义，
 * 冷启动一个已停的队员（要重建 agent、可能还要等模型额度）可能耗时很久。
 * 没有超时的话，前端会一直停在「发送中」，用户以为卡死（2026-10-10 用户报的现象之一）。
 * 60s 足够覆盖正常冷启动，又不会让界面无限挂住。
 */
const SUBAGENT_SEND_TIMEOUT_MS = 60000;

/**
 * 从工作区向某个会话发一条用户消息（等价于用户在官方输入框里打字回车）。
 *
 * ⚠️ 两条投递路径，**必须按会话类型分流**（2026-10-08 查证官方源码）：
 *   * Lead（普通会话）→ `sessionController.prompt(request)`
 *     （dsh-api-session-controller/lib/index.js:850，服务名 `sessionController`）；
 *   * **队员（origin==='subagent'）→ 会被 prompt 直接拒**：
 *     `resolve()` 里 `hasApiSessionSubagentOwner` 对 `origin==='subagent'` 恒为 true
 *     （同文件 :126-132），返回 `session/agent-busy` + reason
 *     "use subagent delivery for this child session"。官方给的唯一路径是
 *     `subagents.prompt({parentSessionId, childSessionId, mode:'continuable', delivery, content})`
 *     （dsh-subagent/lib/index.js:3011，服务名 `subagents`），且要求**父会话有活体 agent**。
 * @param ctx - 宿主 ctx。
 * @param sessionId - 发起会话 id（工作区所在会话）。
 * @param targetId - 要发给谁。
 * @param text - 消息正文。
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
export async function teamSend(ctx, sessionId, targetId, text) {  const found = await leadForSession(ctx, sessionId);
  if (found.ok !== true) return found;
  if (typeof targetId !== 'string' || targetId === '') return { ok: false, error: '缺少 targetId' };
  const body = typeof text === 'string' ? text.trim() : '';
  if (body === '') return { ok: false, error: '消息不能为空' };
  if (body.length > 8000) return { ok: false, error: '消息过长（上限 8000 字符）' };
  const wanted = normSessionId(targetId);
  const leadId = sessionIdOf(found.lead) ?? agentIdOf(found.lead);
  const isLead = normSessionId(leadId ?? '') === wanted;
  const content = [{ type: 'text', text: body }];
  const requestId = `dat-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const tz = safeTimeZone();
  // ① Lead：走官方普通 prompt 通道。
  if (isLead) {
    const controller = pick(ctx, 'sessionController');
    if (controller === undefined || typeof controller.prompt !== 'function') {
      return { ok: false, error: 'sessionController 服务不可用，无法发送' };
    }
    // ⚠️⚠️ 官方签名是 `prompt(request, signal)` —— **signal 是第二个位置参数，且必填**。
    //
    // 证据（dsh-api-session-controller/lib/index.js）：
    //   L2847  super(ctx, "sessionController", ...)        ← 服务就是这个类
    //   L3096  prompt(request, signal) {
    //   L3097    signal.throwIfAborted();                  ← **不判空**，直接调用
    //
    // 所以不传 signal 会立刻抛
    //   `Cannot read properties of undefined (reading 'throwIfAborted')`
    // —— 用户 2026-10-10 报的「所有和发送有关的操作都失败」根因就是这里：
    //   **Lead 分支也漏了 signal**（上一轮我只修了队员分支，所以问题依旧）。
    //
    // 传一个带超时的 AbortController：既满足官方的必填要求，
    // 又能在宿主挂起时让前端拿到明确失败，而不是永远停在「发送中」。
    //
    // ⚠️ mode：**对齐官方输入框的插话语义**（2026-10-13 用户报「回复是排队不是插话」）。
    // 宿主判决式（dsh-api-session-controller/lib/index.js:882-883）：
    //   `request.mode === "steer" ? agent.steer(message) : agent.followup(message)`
    //   —— steer = 插进当前 step（agent-loop:809 `steer(input){ this.send(input, "next-step", true) }`），
    //   followup = 排队到下一 turn。旧写法恒 'queue' ⇒ Lead 正在跑时弹窗回复只能排队。
    // 官方 subagent 管理器的同款判据（dsh-subagent/lib/index.js:1264）：
    //   `parent.status === "idle" ? "queue" : "steer"` —— 空闲排队、在跑插话，照抄。
    const running = found.lead?.status === 'running';
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), SUBAGENT_SEND_TIMEOUT_MS);
    try {
      const result = await controller.prompt({
        sessionId: leadId,
        content,
        mode: running ? 'steer' : 'queue',
        requestId,
        ...(tz === undefined ? {} : { clientTimeZone: tz }),
      }, abort.signal);
      return { ok: true, accepted: result?.accepted !== false, ...(running ? { via: 'steer' } : {}) };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    } finally {
      clearTimeout(timer);
    }
  }
  // ② 队员：走官方 subagent delivery（prompt 通道对 subagent 恒拒）。
  const subagents = pick(ctx, 'subagents');
  if (subagents === undefined || typeof subagents.prompt !== 'function') {
    return { ok: false, error: 'subagents 服务不可用，无法给队员发消息' };
  }
  try {
    // ⚠️ 官方签名是 `prompt(request, signal)` —— **signal 是第二个位置参数**，
    // 不是 request 里的字段（dsh-subagent/lib/index.js:3010）。
    // 不传它会在官方内部崩：`materialize()` 里 `inputs.signal.throwIfAborted()`
    // 抛 `Cannot read properties of undefined (reading 'throwIfAborted')`
    // —— 用户 2026-10-10 报的「点队员弹窗发消息失败」就是这个（原实现只传了 request）。
    //
    // 这个 signal 同时承担「调用方取消」语义：这里给它一个**超时**，
    // 避免冷启动队员（要重建 agent）时无限挂住，让前端一直停在「发送中」。
    //
    // ⚠️ delivery：与 Lead 分支同一条官方判据 —— 队员在跑 → 'steer'（插话到最近
    // step，dsh-subagent/lib/index.js:692-694 `delivery === "steer" && this.agent.steer(message)`），
    // 空闲 → 'queue'（唤醒成新 turn）。旧写法恒 'queue' ⇒ 队员干活时弹窗回复也只能排队。
    const registry = pick(ctx, 'agents');
    const memberAgent = registry?.get?.(wanted) ?? registry?.get?.(targetId);
    const memberRunning = memberAgent?.status === 'running';
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), SUBAGENT_SEND_TIMEOUT_MS);
    let result;
    try {
      result = await subagents.prompt({
        requestId,
        parentSessionId: leadId,
        childSessionId: targetId,
        mode: 'continuable',
        delivery: memberRunning ? 'steer' : 'queue',
        content,
        ...(tz === undefined ? {} : { clientTimeZone: tz }),
      }, abort.signal);
    } finally {
      clearTimeout(timer);
    }
    return { ok: true, accepted: true, messageId: result?.messageId, ...(memberRunning ? { via: 'steer' } : {}) };
  } catch (error) {
    return { ok: false, error: messageOf(error) };
  }
}

/** 本机时区（官方 prompt 的 clientTimeZone 是可选字段，拿不到就不传）。 */
function safeTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从工作区回答一次 `ask_user_question`（用户 2026-10-09：「回答问题不是回复型的是选择型的，
 * 不会打断对话」+「我已经回答过了，为什么还能回答？设计问题非常的大！！」）。
 *
 * ── ⚠️⚠️ 2026-10-10 重大修正：本机是 **legacy 模式**，官方宿主 API 关不掉它 ──────────
 *
 * 用户报障：「我点击选择的答案点发送后状态显示已回答，但退出工作区后官方页面并没有显示
 * 问题已经回答，而是等待我回答」。
 *
 * 根因（全部对着官方源码，并用真实会话 session-0000100f 复算过判据）：
 *   官方提问有**两条互不相通的路径**，由工具 schema 是否有 `timeout` 参数决定：
 *     * **timed**：`dsh-user-questions/lib/index.js:190` 的 `timed` 为 true
 *       → :199-237 把 ask_user_question 记进 `userQuestions` 投影（continued）
 *       → `answer(agent, callId, ...)`（:552）能 settle 它。
 *     * **legacy（本机）**：:200 `if (!fold.timed || ...) return fold` —— **投影整条跳过**，
 *       提问走 :681 `ctx.waterfall("user-questions/request", request, noAnswerer)`。
 *       答案只能由**持有该 waterfall 的那一方**给出：
 *       `dsh-client-ui-user-questions/lib/client.js:1927`
 *       `ctx.remote.$on("user-questions/request", (request, next) => answerQuestion(...))`
 *       → 同文件 :1795 `return await waterfall.result`（官方卡片阻塞在这里等）。
 *
 *   实测判据（.probe/verify-timed-legacy-real.cjs 复刻官方算法）：
 *     会话 session-0000100f 的 request/header.tools 里
 *     `ask_user_question.parameters.properties` 只有 `["questions"]`，**没有 `timeout`**
 *     ⇒ `legacy`。于是宿主侧 `userQuestions.answer()` 的
 *     :554 `this.continued(agent).find(...)` 必然找不到 → :555 `return false`。
 *
 *   结论：**legacy 模式下插件无法通过宿主 API 关闭官方提问卡**；
 *   发普通消息也没用 —— agent 正**阻塞在 ask_user_question 工具调用里**等 waterfall，
 *   消息只会排进 inbox，官方界面照样显示「等待回答」。
 *
 * ── 因此本函数的契约（如实标注，不再谎报）──────────────────────────────────────
 *   通道⓪（**首选，在浏览器半**）官方那张 PendingQuestion 卡的 answer()。
 *     2026-10-13 起弹窗回答走的就是它（lib/client.js 的 bridgeQuestionCard）：
 *     timed 未超时 → 前端 waterfall.resolve，阻塞中的工具调用当场拿到结果、
 *     官方卡片自己关 —— 与用户在聊天界面点提交**完全等价**，不是消息投递。
 *     上面「插件关不掉官方卡」的结论只对**宿主平面**成立；通道⓪之所以可行，
 *     正是因为它是**前端**（那里才有卡与 waterfall）。
 *   通道① `userQuestions.answer(...)`：仅 timed 且已超时转 continued 态时有效
 *     （open 态不在 continued 集合里 → 恒 false，这就是过去弹窗只能退成消息的根因）。
 *   通道② 兜底：把答案作为一条**普通消息**投递，**不关闭**官方提问卡。
 *   返回值里 `settlesOfficial` 明确告诉前端「这次回答有没有真正关掉官方等待」，
 *   前端据此**如实显示**，不再把「已发出」谎报成「已回答」（本次报障的直接观感来源）。
 *
 * 为什么不在宿主平面「注册 user-questions/request waterfall 抢答」：那条 waterfall 是
 * **每个 agent 作用域**的，官方 client 已在前端占席位；插件在宿主平面抢单会与官方
 * 前端争夺同一请求，且答案必须回到**发起提问的那个前台工具调用**，
 * 宿主平面拿不到 `createWaterfallRequest` 的 channel 对象（它只存在于前端内存里）
 * —— 通道⓪ 就是「在前端拿那个对象」这条正路。
 *
 * @param ctx - 宿主 ctx。
 * @param sessionId - 发起会话 id（工作区所在会话）。
 * @param targetId - 提问的是谁（Lead 或队员）。
 * @param callId - ask_user_question 的工具调用 id。
 * @param answers - `[{id, selected:[string], custom?:string}]`（官方 answer batch 同形）。
 * @returns {Promise<{ok:boolean, via?:'userQuestions'|'message', settlesOfficial?:boolean,
 *   fallback?:object, error?:string}>}
 */
export async function teamAnswer(ctx, sessionId, targetId, callId, answers) {
  const found = await leadForSession(ctx, sessionId);
  if (found.ok !== true) return found;
  if (typeof targetId !== 'string' || targetId === '') return { ok: false, error: '缺少 targetId' };
  if (typeof callId !== 'string' || callId === '') return { ok: false, error: '缺少 callId' };
  if (!Array.isArray(answers) || answers.length === 0 || answers.length > 20) {
    return { ok: false, error: '答案批次为空或过大' };
  }
  // 批次形状闸门（官方 BAD_ANSWER 校验 :559-560 的插件侧预检，别把脏数据递给宿主）。
  const batch = [];
  for (const item of answers) {
    if (item === null || typeof item !== 'object') return { ok: false, error: '答案形状不对' };
    const id = typeof item.id === 'string' ? item.id : '';
    if (id === '') return { ok: false, error: '答案缺少题目 id' };
    const selected = Array.isArray(item.selected)
      ? item.selected.filter((v) => typeof v === 'string' && v !== '').map((v) => v.slice(0, 300))
      : [];
    const custom = typeof item.custom === 'string' ? item.custom.trim().slice(0, 2000) : '';
    if (selected.length === 0 && custom === '') return { ok: false, error: '每题必须选择或填写' };
    batch.push({ id, selected, ...(custom === '' ? {} : { custom }) });
  }
  // 通道①：userQuestions.answer（仅 continued 态；队员会抛 DELEGATED_CALLER → 落②）。
  const wanted = normSessionId(targetId);
  const registry = pick(ctx, 'agents');
  const agent = registry?.get?.(wanted) ?? registry?.get?.(targetId);
  const uq = pick(ctx, 'userQuestions');
  // 诊断收集（用户 2026-10-10：「面板显示已回答，但官方页面仍等待我回答」）：
  // 以前这里 `catch {}` **静默吞掉**所有失败原因，于是「通道①为什么没生效」完全不可见，
  // 只能看到「成功了」而官方投影没关。现在把每一步结论带回去（unavailable/reason），
  // 前端据此**如实**显示，不再谎报「已回答」。
  const diag = {
    hasService: uq !== undefined && typeof uq.answer === 'function',
    hasAgent: agent !== undefined,
    isRoot: false,
    note: '',
  };
  if (diag.hasService && diag.hasAgent) {
    try {
      // 官方 assertLiveRoot（dsh-user-questions/lib/index.js:531-535）要求
      // `agents.get(agent.id) === agent` **且** `agents.roots().includes(agent)`；
      // 队员被 Lead 拥有 ⇒ 不是 root ⇒ 必然抛 DELEGATED_CALLER。
      // 提前判定，避免把「注定失败」当成「通道①失败」而误导诊断。
      try {
        const roots = typeof registry?.roots === 'function' ? registry.roots() : undefined;
        if (Array.isArray(roots)) diag.isRoot = roots.includes(agent);
      } catch { /* roots() 不可用：留给下面的真实调用判定 */ }
    } catch { /* */ }
    try {
      const accepted = uq.answer(agent, callId, { answers: batch });
      // answer() 是同步方法（@Remote 包装），false = 不在 continued 集合里。
      if (accepted === true) return { ok: true, via: 'userQuestions' };
      if (accepted !== false && typeof accepted?.then === 'function') {
        const settled = await accepted;
        if (settled === true) return { ok: true, via: 'userQuestions' };
        diag.note = 'answer() 解析为未接受';
      } else if (accepted === false) {
        // 官方 :554-555：投影里没有这条 continued 问题就直接 return false。
        // 最常见原因：官方投影只跟踪 `mode:"timed"`（legacy 模式恒空，见 extractQuestions 注释）。
        diag.note = '投影里没有这条 continued 问题（官方投影只跟踪 timed 模式）';
      }
    } catch (error) {
      // CALLER_NOT_LIVE / DELEGATED_CALLER / REPLY_QUEUED / BAD_ANSWER。
      diag.note = messageOf(error);
    }
  } else if (!diag.hasService) {
    diag.note = 'userQuestions 服务不可用';
  } else {
    diag.note = '取不到该会话的活体 agent（宿主重启后队员没有活体 agent）';
  }
  // 通道②：格式化成消息（不打断，queue 投递）。
  const lines = batch.map((item) => `${item.id}：${item.selected.length > 0 ? item.selected.join('、') : item.custom}`);
  const text = `【回答提问】\n${lines.join('\n')}`;
  const sent = await teamSend(ctx, sessionId, targetId, text);
  if (sent.ok !== true) return { ...sent, via: 'message', fallback: diag };
  // ⚠️ **如实标注**：通道② 只发了一条普通文本消息，**不会**产生官方投影要求的
  // `source.kind === 'user-question-reply'` 记录（projection.js:263 是唯一判据），
  // 所以官方界面**仍会显示等待回答**。以前这里返回 via:'message' 但不说明这一点，
  // 前端就乐观地把卡片标成「已回答」→ 用户看到「我们这边说已回答、官方还在等」（本次报障）。
  return {
    ok: true,
    via: 'message',
    // `settlesOfficial:false` = 官方提问卡不会被关闭（前端必须如实提示）。
    settlesOfficial: false,
    fallback: diag,
  };
}

/** 去掉 session- 前缀的 id。 */
function normSessionId(id) {
  return typeof id === 'string' ? id.replace(/^session-/, '') : '';
}

/** 插件卸载时的整体回卷：卸载全部 agent 作用域注册、退订生命周期、清空开启记录与缓存。 */
export function disposeAll() {
  for (const agentId of [...state.installed.keys()]) disposeInstalled(agentId);
  state.roots.clear();
  spawnRoutes.clear();
  spawnEfforts.clear();
  advertisedEfforts.clear();
  truncatedMembers.clear();
  appliedRoutes.clear();
  state.running.clear();
  state.deferred.clear();
  if (state.watch !== undefined) {
    for (const disposer of [...state.watch].reverse()) runDisposer(disposer, 'agent 生命周期订阅');
    state.watch = undefined;
  }
  // 缓存保活：先停控制器（清定时器、中止在途 ping），再摘掉 llm/stream 观察器。
  detachKeepalive('plugin-disposed');
  if (state.keepaliveDisposers.length > 0) {
    for (const disposer of [...state.keepaliveDisposers].reverse()) runDisposer(disposer, 'llm/stream 保活观察器');
    state.keepaliveDisposers.length = 0;
  }
  // 丢掉控制器本身：插件被重新 apply（HMR/重载）时要能重新建一个，而不是返回一个观察器已摘掉的旧实例。
  keepalive = undefined;
  keepaliveCtx = undefined;
  keepaliveLead = undefined;
  // 状态文件刷新钩子由宿主半持有，插件被卸载/HMR 重载后必须丢掉，
  // 否则 enable/disable 会去调一个已经失效的 writeStatusFile（它闭包里的 ctx 已 dispose）。
  statusRefresh = undefined;
}

// ── enable / disable / status ───────────────────────────────────────────────

/** 是否是活体 agent 形状（有 id 和 agent 作用域 ctx）。 */
function isAgentLike(agent) {
  return agentIdOf(agent) !== undefined && agent.ctx !== undefined && agent.ctx !== null;
}

/**
 * 按 agent.id 记账：root 开启后，其后代（队员）在安装时也记入 enabled。
 * 同步、永不抛错。
 * @param agent - 任意 agent。
 */
export function isEnabled(agent) {
  const agentId = agentIdOf(agent);
  if (agentId === undefined) return false;
  return state.roots.has(agentId) || state.installed.has(agentId);
}

/** 我们插件的 preset id：只有它能看到 /team 与开关工具（见 lib/preset.js 的边界说明）。 */
const DISPATCH_PRESET_ID = 'dispatch-mode';

/**
 * 判断调用者会话跑的是不是「调度模式」preset。
 *
 * 这是**纵深防御**，不是唯一闸门：控制面（`/team` 与开关工具）只注册在调度模式的 preset 层里，
 * 别的 preset 根本看不到它们。但「看不到」靠的是注册位置，一旦将来有人把注册挪回宿主平面，
 * 这个判断就能在运行时挡住越界，并给出一句可执行的说明。
 *
 * 取不到 `agentPresets` 服务时**放行**（fail-open）：那时无法判断，而误拒会让整个团队功能失效；
 * 放行是安全的，因为此时控制面本来就只可能在调度模式里存在。
 * @param ctx - 任意作用域 ctx。
 * @param agent - 调用者 agent。
 * @returns {allowed:boolean, presetId:string|undefined, reason?:string}
 */
function assertDispatchPreset(ctx, agent) {
  const agentPresets = pick(ctx, 'agentPresets');
  if (agentPresets === undefined || typeof agentPresets.composedPreset !== 'function') {
    return { allowed: true, presetId: void 0 };
  }
  let composed;
  try {
    composed = agentPresets.composedPreset(agent.ctx);
  } catch (error) {
    recordDiagnostic(`读取当前 preset 失败（本次不做边界拦截）：${messageOf(error)}`);
    return { allowed: true, presetId: void 0 };
  }
  // `composedPreset(agentCtx)` 返回的是 **preset id 字符串**
  // （dsh-agent-presets/lib/index.js:1550-1552 → standingMountFor(agentCtx)?.presetId）；
  // 这里同时容忍「返回 {id}」的实现，免得官方哪天换形状就误判。
  const presetId = typeof composed === 'string' && composed !== ''
    ? composed
    : (typeof composed?.id === 'string' ? composed.id : void 0);
  if (presetId === void 0) return { allowed: true, presetId: void 0 };
  if (presetId === DISPATCH_PRESET_ID) return { allowed: true, presetId };
  return {
    allowed: false,
    presetId,
    reason: `本会话的 preset 是 "${presetId}"，不是「调度模式」（${DISPATCH_PRESET_ID}）——`
      + '本插件的智能体团队只属于调度模式。请在新建会话时把推理模式选成「调度模式」再开团队。',
  };
}

/**
 * 为调用者（Lead）开启团队：安装团队策略段与九个工具、给已存在的队员补装、
 * 并订阅生命周期以便后续创建的队员被自动覆盖。
 * @param ctx - 宿主/preset ctx。
 * @param agent - 调用者 agent（必须是 Lead；队员调用会被拒绝）。
 * @param opts - {source:'command'|'tool'|'boot', rawInput?:string, extra?:string}。
 * @returns {ok, enabled, member, diagnostics}
 */
export async function enable(ctx, agent, opts = {}) {
  const notes = [];
  const source = typeof opts?.source === 'string' ? opts.source : 'tool';
  if (!isAgentLike(agent)) {
    return { ok: false, enabled: false, member: false, diagnostics: ['无法定位调用会话：工具/命令没有拿到调用者 agent'] };
  }
  // 边界：只有调度模式的会话能开本插件的团队（别的 preset 去用官方团队，不混用）。
  const boundary = assertDispatchPreset(ctx, agent);
  if (boundary.allowed !== true) {
    // 一次被边界拒绝的调用：调用方拿到的 diagnostics 里有完整原因（见下一行返回值），
    // 这里只记信息 —— 否则别的 preset 里的一次尝试会以红色告警出现在本页面上。
    recordNote(`已按 preset 边界拒绝开启团队：调用会话的 preset 是 "${String(boundary.presetId)}"`);
    return { ok: false, enabled: false, member: false, diagnostics: [boundary.reason ?? '本会话的 preset 不是调度模式，已拒绝开启团队'] };
  }
  if (boundary.presetId === void 0) {
    notes.push('无法读取当前 preset（agentPresets 不可用），未做 preset 边界拦截；控制面本身只在调度模式注册');
  }
  const agentTeams = agentTeamsOf(ctx);
  const agentId = agent.id;
  if (agentTeams === undefined) {
    // P1：域服务是可选 bundle。缺了就明确失败（不抛），不装半套工具。
    return {
      ok: false,
      enabled: false,
      member: false,
      // ── P2-5（2026-11-15 rc.3）：这条文案原来指向一个**已被官方删除**的包 ────────
      // 旧文案让用户去启用 @deepseek-ai/dsh-experimental-agent-team-profile，
      // 而 rc.3 已把那个 bundle 整个删掉（asar 里 0 命中），三行拆进了基线：
      //   agent-team + tool-agent-team → @deepseek-ai/dsh-base
      //   ui-agent-team              → @deepseek-ai/dsh-web-app
      // 照着旧文案去插件页找，只会找不到那个包。现在指向真的能修的地方。
      diagnostics: ['官方 Agent Teams 域服务未挂载（ctx.get("agentTeams") 拿不到）：'
        + 'rc.3 起它来自基线 bundle @deepseek-ai/dsh-base 的 agent-team 行。'
        + '请确认 profile 的 dsh.profile.bundles 里有 @deepseek-ai/dsh-base（缺了整层都不在），'
        + '并检查 profile 的 cordis.patch.yml 里没有把 agent-team 行关掉。'],
    };
  }
  const membership = safeMembership(agentTeams, agent);
  if (membership !== undefined && membership.role === 'teammate') {
    return { ok: false, enabled: true, member: true, diagnostics: ['当前会话是团队成员，只有 Lead 能开启团队'] };
  }
  if (state.roots.has(agentId)) {
    // 幂等：已经开启过；顺手把可能漏装的队员补齐（例如上次 enable 时机早于队员恢复）。
    for (const candidate of liveAgents(ctx)) {
      try {
        syncAgent(ctx, candidate, agentTeams);
      } catch (error) {
        notes.push(`补齐已存在队员失败（已吞掉）：${messageOf(error)}`);
      }
    }
    // ── 幂等分支也必须补一次官方开关（2026-12-14 真机 session-d710ceb7）─────────
    // 上一次 enable 可能在 watchAgents 处抛掉：state.roots 已经记了本会话，
    // 而 `setOfficialTeamMode` 永远没跑到。此时再按一次 /team 会走这条幂等分支，
    // 如果这里什么都不补，这个会话的任务板就**永远** TEAM_DISABLED ——
    // 用户症状正是 team_task_create 一直报
    // "enable Agent Teams for this Session before using the task board"（官方文案）。
    // setEnabled 本身幂等（官方 if (isEnabled(root) !== enabled) 才写事件），补调无副作用。
    try {
      const official = await teamApi.setOfficialTeamMode(agentTeams, agent, true);
      if (official.ok === true && official.changed === true) {
        notes.push('官方团队开关已同步打开（幂等补调：上一次 enable 可能在中途抛过）。');
      } else if (official.ok !== true) {
        notes.push(`官方团队开关未能同步（${official.reason ?? '未知原因'}）——rc.3 下任务板四个工具会因 TEAM_DISABLED 失败。`);
      }
    } catch (error) {
      notes.push(`幂等分支补同步官方开关失败（已吞掉）：${messageOf(error)}`);
    }
    // 也补一次会话记忆：万一第一次 enable 时工具没装上（同名撞车），后来补装成功，
    // 这条会话照样应该能在宿主重启后恢复（markEnabled 本身幂等）。
    if (state.installed.has(agentId)) rememberSession(agent, source);
    // wasEnabled=true：这次是幂等重复（/team 再按一次、工具被调两次）。与 disable 的
    // wasEnabled 同一个语义面 —— 「这次真的改变了状态吗」。
    return { ok: true, enabled: true, wasEnabled: true, member: false, diagnostics: notes };
  }
  state.roots.add(agentId);
  // 直接给调用者安装，**不经过 syncAgent/membership**：域服务的 tryMembership 在
  // 「该 agent 还不在注册表里/不是它认识的身份」时会返回 undefined
  // （dsh-experimental-agent-team/lib/index.js:397-399），若依赖它来判断就可能在
  // 返回 ok:true 的同时**什么都没装**。调用者是 Lead 这一点由命令/工具本身保证。
  let rootTools;
  try {
    rootTools = state.installed.has(agentId) ? { toolsOk: true } : installRoot(ctx, agent, agentTeams);
  } catch (error) {
    notes.push(`安装团队工具面失败（已吞掉，团队处于降级状态）：${messageOf(error)}`);
    rootTools = { handled: true, toolsOk: false, toolsMessage: '安装过程抛错，已吞掉' };
  }
  for (const candidate of liveAgents(ctx)) {
    try {
      syncAgent(ctx, candidate, agentTeams);
    } catch (error) {
      notes.push(`给已存在的队员补装失败（已吞掉）：${messageOf(error)}`);
    }
  }
  // ⚠️ 必须包 try：订阅失败绝不能打掉「开启团队」这条主路径。
  // 2026-12-14 真机 session-d710ceb7 就是这里抛出去（ctx.root 不存在），
  // 导致 state.roots 已记、setEnabled 却没跑 —— 任务板从此恒 TEAM_DISABLED。
  try {
    watchAgents(ctx);
  } catch (error) {
    notes.push(`订阅 agent 生命周期失败（已吞掉，团队照常可用；新队员的团队工具面靠 spawn 路径补装）：${messageOf(error)}`);
  }
  if (rootTools.toolsOk === false) {
    // P0：工具注册撞车不能让 enable 失败——最坏是降级到官方工具，而不是崩溃。
    notes.push(`本插件的团队工具没有装上，本会话使用的是官方团队工具：队员卡/工具收窄/模型强度覆盖可能不完整。原因：${rootTools.toolsMessage ?? '未提供'}`);
  } else {
    // 只有真的装上了才记「这个会话开着团队」：记了一个装不上的会话，重启后只会反复恢复失败。
    rememberSession(agent, source);
  }
  recordNote(`团队已开启（Lead ${agentId}，source=${source}）`);
  // ── F1（2026-11-15）：同步官方团队开关 ─────────────────────────────────────
  // rc.3 的任务板 `state()` 第一行就是 `if (state.enabled !== true) throw TEAM_DISABLED`
  // （dsh-agent-team/lib/index.js:436，get/list 都走它）。也就是说：**只走 /team 而不开官方开关，
  // team_task_* 四个工具全部抛错**。用户 2026-11-15 明确选择了这条修法
  //（「/team 后开关自动打开」），这里照办。
  //
  // 为什么安全：setEnabled 是官方公开方法且**幂等**
  //   async setEnabled(agent, enabled) { if (this.isEnabled(root) !== enabled) append('team/mode', …) }
  // 已经开着时什么都不写（不产生多余事件、不影响缓存前缀）。
  // rc.2 没有这个方法 → teamApi 返回 changed:false，什么都不做（那边本来就不需要）。
  const official = await teamApi.setOfficialTeamMode(agentTeams, agent, true);
  if (official.ok === true && official.changed === true) {
    notes.push('官方团队开关已同步打开（任务板 team_task_* 依赖它；rc.3 的 list/get 会检查 enabled）。');
  } else if (official.ok !== true) {
    // 不静默吞：拿不到 setEnabled 时要说清楚，否则用户会看到「任务板一直是空的」却不知道为什么。
    notes.push(`官方团队开关未能同步（${official.reason ?? '未知原因'}）——`
      + ' rc.3 下这会令 team_task_create/list/get/update 因 TEAM_DISABLED 失败；'
      + '若确实需要任务板，请手动打开输入框菜单里的「启用智能体团队协作」。');
  }
  attachKeepalive(agent);
  refreshStatusFile();
  // wasEnabled=false：这次是真的从关到开。
  return { ok: true, enabled: true, wasEnabled: false, member: false, diagnostics: notes };
}

/**
 * 开团/关团成功后重拍一份 settled 状态快照：那条路径上 preset 必然已经挂好
 * （/team 与开关工具只存在于调度模式的 preset 层），比纯靠定时器更早拿到完整的
 * preset 清单（2026-10-04 审查 P1-6）。
 */
export function setStatusRefresh(fn) {
  statusRefresh = typeof fn === 'function' ? fn : undefined;
}

/** 调一次刷新钩子；钩子自己出任何错都不许影响开团/关团这条主路径。 */
function refreshStatusFile() {
  if (statusRefresh === undefined) return;
  try {
    statusRefresh();
  } catch (error) {
    recordNote(`状态文件刷新钩子失败（已吞掉）：${messageOf(error)}`);
  }
}

/**
 * 按 agent id 找活体 agent（自动唤醒要拿**团队根**当投递者，拿不到就放弃）。
 *
 * 为什么不能直接用 session 对象：`sendMessage` 的 caller 必须是真实的 agent
 * （官方用它判树内成员与身份），而 session 只是它的日志面。
 * @param ctx - 宿主 ctx。
 * @param agentId - 目标队员 id（只用来判断它在不在活体名单里，避免给已销毁的会话投递）。
 * @returns 团队根 agent | undefined
 */
function agentOfEntry(ctx, agentId) {
  const list = liveAgentsQuiet(ctx);
  const target = list.find((candidate) => agentIdOf(candidate) === agentId);
  if (target === undefined) return undefined;
  const members = safeMembership(agentTeamsOf(ctx), target);
  const root = members?.root;
  return root === undefined || root === null ? undefined : root;
}

/**
 * 与 liveAgents 相同，但**不记诊断**。
 *
 * 自动唤醒跑在每一次 turn/end 上；liveAgents 在 ctx.agents 缺席时会记一条诊断，
 * 那会让「宿主没提供 agents」这件事被每个队员的每一轮重复写进决策台账。
 * @param ctx - 宿主 ctx。
 * @returns 活体 agent 数组（拿不到就是空数组）
 */
function liveAgentsQuiet(ctx) {
  const agents = pick(ctx, 'agents');
  if (agents === undefined || typeof agents.list !== 'function') return [];
  try {
    const list = agents.list();
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

/** 读活体 agent 列表；永不抛错。 */
function liveAgents(ctx) {
  const agents = pick(ctx, 'agents');
  if (agents === undefined || typeof agents.list !== 'function') {
    recordDiagnostic('ctx.agents 不可用，无法给已存在的队员补装');
    return [];
  }
  try {
    const list = agents.list();
    return Array.isArray(list) ? list : [];
  } catch (error) {
    recordDiagnostic(`ctx.agents.list() 失败：${messageOf(error)}`);
    return [];
  }
}

/**
 * 关闭调用者会话的团队：卸载该 Lead 与其全部队员的注册。
 * 同步（不等待卸载完成），队员调用会被拒绝。
 * @param ctx - 宿主/preset ctx。
 * @param agent - 调用者 agent。
 * @returns {ok, wasEnabled}
 */
export async function disable(ctx, agent) {
  const agentId = agentIdOf(agent);
  if (agentId === undefined) return { ok: false, wasEnabled: false };
  const agentTeams = agentTeamsOf(ctx);
  const membership = safeMembership(agentTeams, agent);
  if (membership !== undefined && membership.role === 'teammate') {
    return { ok: false, wasEnabled: true };
  }
  const wasEnabled = state.roots.has(agentId) || state.installed.has(agentId);
  // 会话记忆：无论当前有没有装着，用户显式关团就把记录删掉 —— 否则它会在下次重启时自己开回来。
  forgetSession(sessionIdOf(agent));
  // ── F2（2026-11-15）：关团时把官方开关也关掉 ─────────────────────────────────
  // 与 F1 对称：/team 开了会把官方开关拨上，关团就必须拨下来，
  // 否则「插件认为关了、官方还开着」，官方那几个 team_task_* 会继续出现在工具面上，
  // 而且缓存前缀也跟着变。幂等（官方内部判 !== 才写）。
  const officialOff = await teamApi.setOfficialTeamMode(agentTeams, agent, false);
  if (!wasEnabled) {
    return { ok: true, wasEnabled: false, officialChanged: officialOff.ok === true && officialOff.changed === true };
  }
  state.roots.delete(agentId);
  // ── P0（2026-11-15 第六轮真机 session-987dedcf）：不许拆正在跑的那一轮 ────────
  // 原来这里无条件 disposeInstalled()，而 disposer 账本里有一条 fork?.dispose?.()
  // （declareMemberMode 挂的工具 registry / executor 插件）。把它从作用域里卸掉之后，
  // 该队员**在途的那一轮**再取工具面时 selectRoot/selectExecutor 抛
  // ToolRegistryUnavailableError / ToolExecutorUnavailableError，于是整轮以 error 收尾 —— 实测 206~237 ms 后两名
  // 队员同时死掉（子会话 turn/end reason.kind=error）。详见 state.running 的注释。
  //
  // 修法：跑着的推迟到它这一轮结束（turn/end）再拆；终态完全一样。
  const deferred = [];
  for (const [installedId, entry] of [...state.installed.entries()]) {
    if (entry.ownerId !== agentId) continue;
    if (state.running.has(installedId) && installedId !== agentId) {
      state.deferred.add(installedId);
      deferred.push(installedId);
      continue;
    }
    disposeInstalled(installedId);
  }
  // 兜底：万一某个 agent 的 ownerId 记账丢失，也把自己那份卸载掉。
  if (state.installed.has(agentId)) disposeInstalled(agentId);
  detachKeepalive('team-disabled');
  recordNote(`团队已关闭（Lead ${agentId}）`);
  if (deferred.length > 0) {
    recordNote(`团队已关闭，但 ${String(deferred.length)} 名队员这一轮还在跑（${deferred.join('、')}）：`
      + '不打断它们，等各自 turn 结束后再拆团队注册（拆掉执行器会让在途那一轮直接以 error 收尾）');
  }
  refreshStatusFile();
  return {
    ok: true,
    wasEnabled: true,
    officialChanged: officialOff.ok === true && officialOff.changed === true,
    // 如实回报「谁还没拆」：模型看得到就不会以为「一关就全没了」，
    // 也不会在它们报错时误判成插件坏了。
    ...(deferred.length === 0 ? {} : { deferredTeardown: deferred }),
  };
}

/**
 * 同步状态查询：是否开启、该 agent 的角色与最终路由、域服务是否可用、
 * 该队员实际被摘掉了哪些工具，以及在安装/遮蔽过程中产生的诊断。
 * @param agent - 任意 agent。
 */
export function status(agent) {
  const agentId = agentIdOf(agent);
  const entry = agentId === undefined ? undefined : state.installed.get(agentId);
  const role = entry?.role;
  return {
    enabled: isEnabled(agent),
    role,
    route: role === undefined ? undefined : resolveRoleRoute(state.config, role),
    /** 官方 Agent Teams 域服务是否可用；null = 还没观察过。缺它时整个团队功能不可用。 */
    domain: state.domainAvailable === undefined ? null : state.domainAvailable,
    /** 该队员被摘掉的工具名（Lead 为 undefined）。排查「队员为什么没有某个工具」看这里。 */
    restrictedTools: entry?.restricted,
    /** 这名队员实际声明的呈现档：'ptc'（只有 run_code）/ 'native'（全套原生、没有 run_code）/ undefined（沿用预设）。 */
    mode: entry?.mode,
    diagnostics: entry?.diagnostics ?? [],
  };
}

/**
 * 把一条文本作为 user 消息注入 agent 的下一个 turn（**唯一实现**，preset.js 优先用它）。
 *
 * 失败语义与 lib/preset.js 的兜底完全一致：**抛错**而不是返回 {ok:false}，
 * 否则 preset.js 的 tryInject 会把失败当成功（静默吞错）。
 *
 * 写法依据 0.1.7：`agent.followup(input)` = `send(input, 'next-turn', true)`
 * （dsh-agent-loop/lib/index.js:806-808）；消息身份由 `randomUUID()` 生成
 * （与 dsh-llm 的 createMessage 同形，dsh-llm/lib/types/message.js:34-38）。
 * **不 import @deepseek-ai/dsh-llm**：从插件源码目录解析到的是版本不一致的 0.1.5 junction，
 * 静态 import 会在模块加载期硬崩。
 * @param agent - 目标 agent。
 * @param text - 要注入的非空文本。
 * @param attachments - 宿主已准入的附件块（`invocation.attachments`）；按原顺序放在正文之前。
 * @throws TypeError 调用者形状不对或文本为空。
 */
export function inject(agent, text, attachments = []) {
  if (agent === undefined || agent === null || typeof agent.followup !== 'function') {
    throw new TypeError('dispatch team: 无法注入 user 消息——没有拿到带 followup() 的 agent');
  }
  if (typeof text !== 'string' || text === '') {
    throw new TypeError('dispatch team: 注入内容必须是非空字符串');
  }
  const blocks = Array.isArray(attachments) ? attachments.filter((block) => block !== null && block !== undefined) : [];
  // 与 lib/preset.js 兜底的形状逐字一致（Lead 裁决）：冻结的 user 消息；
  // 附件在前、正文在后，与官方 /plan 的注入同形（dsh-plan-mode/lib/index.js:217-223）。
  agent.followup(Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: Object.freeze([...blocks, Object.freeze({ type: 'text', text })]),
    source: Object.freeze({ kind: 'user' }),
  }));
}

/**
 * 给**刚派出去**的队员立刻装工具面（不依赖 agent/created 的时序）。
 *
 * ── 为什么必须显式调（2026-11-15 真机 session-987dedcf 第四轮的根因）───────────
 * 插件的队员安装原来只靠一条路：`agent/created` 事件 → syncAgent。
 * 但在 rc.3 上这条路**根本不成立**：
 *   dsh-subagent 的 rootOf(child) 只在 resident.get(child.id) 已有该 child 的
 *   activation 时才返回根，否则**抛 UNAUTHORIZED**
 *   （dsh-subagent/lib/index.js:1643-1651：
 *     const activation = this.resident.get(caller.id);
 *     if (activation !== void 0 && ...) return activation.root;
 *     if (delegated || activation !== void 0) throw ... 'agent has no active runtime owner'）。
 *   agent/created 由 dsh-agent 在**创建**时发出，早于 startActivation 登记 resident，
 *   所以那一刻 rootOf 抛错 → safeMembership 返回 undefined → syncAgent 判「不是队员」
 *   → **队员从来没被装过团队工具面**。
 * 实测后果（队员自己的汇报，是工具清单不是推测）：
 *   · team_task_list / team_task_get → Error: unknown tool
 *   · report_result → 工具面里根本没有
 *   · list_agents 返回的是**官方**格式（name/status/description，没有 target）
 *   · 队员拿到的是完整通用工具集（blender / diagram / grep …），团队收窄也没生效
 * 也就是说：之前那些「通过」只证明了 Lead 侧能用，队员侧一直是坏的。
 *
 * @param ctx - 宿主 ctx。
 * @param agent - 刚创建的队员 agent。
 * @param options - `{ force: true }` = 即使账本说装过也拆掉重装（用于「账本与真实状态不一致」的自愈）；
 *   `{ skipPresetRebind: true }` = 只装工具面/提示词段，不发起异步预设重绑（turn 内重装用）。
 * @returns {{ok: boolean, reason?: string}} ok=false 表示没装上（原因可读）。
 */
/*
 * 只补**缺的那几个**团队工具，不拆已装的（2026-12-14 第四轮真机）。
 *
 * 为什么不能用 forceSyncMember 代替：force 会先跑 disposeInstalled，把上一次的
 * root registry / 工具注册 / 提示词段全部卸掉再重装。卸掉 root 再挂上一套新的，
 * 这一步（已被 ToolStep.capture 抓过快照）里所有 entry 的身份都变了，dsh-tools:837
 * 的 `===` 比对会把这步每一个工具都判成 UNKNOWN_TOOL。
 * 而「账本还在、只是工具被就地清掉」是真实场景（官方在 turn 边界重建作用域），
 * 此时只需要把缺的 register 回去，其余一律不动。
 *
 * @param ctx - 宿主 ctx。
 * @param agent - 活体队员。
 * @param entry - state.installed 里的账本条目（disposers 会继续追加）。
 * @returns {{ok: boolean, added: string[], missing: string[], reason?: string}}
 */
function topUpMemberTools(ctx, agent, entry) {
  const scoped = agent === null || agent === undefined ? void 0 : agent.ctx;
  if (scoped === undefined || scoped === null || scoped.tools === undefined
    || typeof scoped.tools.get !== 'function') {
    return { ok: false, added: [], missing: [], reason: '队员作用域没有 tools 服务' };
  }
  const missing = [];
  for (const name of MEMBER_TEAM_TOOL_NAMES) {
    let found;
    try { found = scoped.tools.get(name); } catch { found = undefined; }
    if (found === undefined || found === null) missing.push(name);
  }
  if (missing.length === 0) return { ok: true, added: [], missing: [] };
  const notes = [];
  const problems = [];
  const result = installTeamTools(
    scoped, ctx, agentTeamsOf(ctx), agent, notes, entry.disposers, missing, problems,
  );
  return {
    ok: result.ok === true,
    added: result.ok === true ? missing : [],
    missing,
    reason: result.ok === true ? undefined : result.message,
  };
}

export function forceSyncMember(ctx, agent, options) {
  if (agent === undefined || agent === null || agentIdOf(agent) === undefined) {
    return { ok: false, reason: '拿不到刚创建的队员 agent' };
  }
  const agentTeams = agentTeamsOf(ctx);
  if (agentTeams === undefined) return { ok: false, reason: 'agentTeams 域服务不可用' };
  const subagents = subagentsOf(ctx);
  if (subagents === undefined || typeof subagents.rootOf !== 'function') {
    return { ok: false, reason: 'rc.3 的 ctx.subagents 不可用（无法判定树根）' };
  }
  let root;
  try {
    root = subagents.rootOf(agent);
  } catch (error) {
    return { ok: false, reason: 'rootOf 失败：' + messageOf(error) };
  }
  if (root === undefined || root === null) return { ok: false, reason: 'rootOf 返回空' };
  const ownerId = agentIdOf(root);
  if (ownerId === undefined || !state.roots.has(ownerId)) {
    return { ok: false, reason: '树根 ' + String(ownerId) + ' 不在已开团名单里' };
  }
  const agentId = agentIdOf(agent);
  // ── force 语义（2026-11-28 第三次真机复测）──────────────────────────────────
  // 默认幂等：账本说装过就直接 ok。但「账本说装过、作用域里其实没了」是真机上发生过的事
  // （队员跨 turn 后团队工具退回官方档，而 state.installed 仍在）。
  // 那种场景必须真的重装，所以允许调用方传 force：先拆旧注册，再走完整安装。
  if (state.installed.has(agentId)) {
    if (typeof options?.force !== 'boolean' || options.force !== true) return { ok: true };
    try { disposeInstalled(agentId); } catch (error) {
      return { ok: false, reason: '强制重装前拆旧注册失败：' + messageOf(error) };
    }
  }
  // 名字优先用 namesOf().self（与任务板 ownerName 同一套口径），退回 agentNameOf。
  let name;
  try {
    const names = typeof subagents.namesOf === 'function' ? subagents.namesOf(agent) : undefined;
    if (names !== undefined && names !== null && typeof names.self === 'string' && names.self !== '') name = names.self;
  } catch {
    name = undefined;
  }
  if (name === undefined) name = agentNameOf(agent);
  try {
    const result = installMember(root, agent, name, ctx, agentTeams, options);
    if (result !== undefined && result !== null && result.toolsOk === false) {
      return { ok: false, reason: result.toolsMessage === undefined ? 'installMember 报工具未装上' : result.toolsMessage };
    }
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: 'installMember 抛错：' + messageOf(error) };
  }
}

/**
 * 按**当前**任务板重装某个队员的冻结守卫（2026-11-28，P0-A 的时序修复）。
 *
 * 为什么需要它（真机验收前我自己查出来的口子）：
 * `spawn_teammate` 的真实顺序是
 *   建队员 → forceSyncMember（装工具面）→ reassign 绑任务，
 * 而冻结集靠在办任务的 owner 认领 —— 装工具面那一刻任务**还没绑**，
 * 于是 frozen 为空、守卫装不上；而 reassign 之后**没有任何重装触发**，
 * 这个口子就永久关着：P0-A 在真机上等于没做（探针实测 guards added=1，只有 deny 那道）。
 *
 * 所以 tools.js 在 reassign 成功后调这一个：只重装冻结守卫这一道，
 * 不动工具面、不动提示词段、不重复注册工具 —— 代价小、语义单一。
 *
 * @param ctx - 宿主上下文。
 * @param agent - 队员 agent。
 * @returns {{ok: boolean, installed?: boolean, frozen?: string[], reason?: string}}
 */
export function reinstallFrozenGuard(ctx, agent) {
  const scoped = agent?.ctx;
  if (scoped === undefined || scoped === null) return { ok: false, reason: '拿不到队员作用域' };
  const agentTeams = agentTeamsOf(ctx);
  if (agentTeams === undefined) return { ok: false, reason: 'agentTeams 域服务不可用' };
  let name;
  try {
    const subagents = subagentsOf(ctx);
    const names = subagents !== undefined && typeof subagents.namesOf === 'function' ? subagents.namesOf(agent) : undefined;
    if (names !== undefined && names !== null && typeof names.self === 'string' && names.self !== '') name = names.self;
  } catch {
    name = undefined;
  }
  if (name === undefined) name = agentNameOf(agent);
  const notes = [];
  // disposers 传空数组：重装出来的 disposer 由 frozenGuardDisposers 自己管，
  // 再塞进成员账本会让同一道守卫被卸两次。
  try {
    // caller 用它自己：官方 listTasks(caller) 只要求「活体成员」，队员自己也是。
    const result = installFrozenGuard(scoped, agentTeams, agent, name, notes, [], agent);
    return { ok: true, installed: result.installed, frozen: result.frozen };
  } catch (error) {
    return { ok: false, reason: messageOf(error) };
  }
}
/** 传给 lib/tools.js 的 runtime 门面（tools.js 只需要这几个函数，避免它 import 本模块造成环）。 */
/**
 * 本进程已安装队员的名字集合（installed 账本的活体投影，含 lead 之外的成员名）。
 *
 * 为什么 spawn 判重需要它（2026-11-29 真机 session-e1988689 的 P1）：
 * 官方 rc.3 建队员走 continuable 派发，roster 行**晚于** spawn 返回才进 listMembers；
 * historicalMemberNames 走投影缓存/日志，同样有落地延迟。窗口期内这两个来源都查不到
 * "刚建还在跑"的队员 → nextTeammateName 把刚占用的名字当成空闲 → 自动命名撞官方
 * DUPLICATE_AGENT_NAME，报错建议还自相矛盾（"builder 被占用，可用：builder"）。
 * installed 账本是**同步**写入的（installMember 在 spawn 路径上直接 set），恰好盖住这个窗口；
 * 队员 dispose 时删行（disposeInstalled），历史累计口径仍由 listMembers/historical 负责——
 * 三源各管一段，互不越权。
 * @returns {string[]} 名字数组（去重；不含 'lead'）。
 */
export function installedMemberNames() {
  const names = [];
  for (const entry of state.installed.values()) {
    if (typeof entry?.name === 'string' && entry.name !== '' && entry.name !== 'lead') names.push(entry.name);
  }
  return [...new Set(names)];
}

/**
 * 官方 spawnTeammate 拒绝过的名字（本进程内存账本，只增不减）。
 *
 * 为什么需要（2026-11-29 第五轮真机，session-e1988689 的 dispose 后瞬时撞名 9/9）：
 * 队员 dispose 后立刻不传 name 派单，自动命名每次都先撞死在刚 dispose 的名字上（3-7 次重试穿透）。
 * 三个判重源在这个窗口全部缺数据：catalog 事件宿主异步落盘（dispose 后尚未写入）、
 * installed 账本 dispose 即删行、listMembers 有延迟——而官方 reserveName 用**内存态**目录，
 * 永远判得准。官方拒绝本身就是最权威的"此名已占用"事实，把它记下来，下一次自动命名
 * 就不再撞同一堵墙（9/9 复现里插件建议的名字与官方判重一致，说明缺口只在"记住被拒名"这一环）。
 * 只增不减是有意的：官方语义是队员名**永不复用**（历史累计），所以这些名字在本进程生命周期内
 * 永远不可用；体量上界 = 一个团队出现过的队员数，无需清理。
 * @param {string} name - 被官方拒绝的名字。
 */
const rejectedSpawnNamesLedger = new Set();
export function noteRejectedSpawnName(name) {
  if (typeof name === 'string' && name !== '') rejectedSpawnNamesLedger.add(name);
}
export function rejectedSpawnNames() {
  return [...rejectedSpawnNamesLedger];
}

const runtimeApi = {
  peekConfig,
  // spawn 判重的第三来源（2026-11-29 真机 P1）：provisioning 窗口期唯一同步准确的名单。
  installedMemberNames,
  // 官方拒绝名账本（2026-11-29 第五轮真机 P2）：dispose 后 catalog 落盘延迟窗口的最后一道判重来源。
  noteRejectedSpawnName,
  rejectedSpawnNames,
  // 刚派出去的队员立刻装工具面（2026-11-15：rc.3 的 agent/created 早于 resident 登记，
  // 靠事件装不上 —— 见 forceSyncMember 的长注释）。
  forceSyncMember,
  preflightRoute,
  enable,
  disable,
  isEnabled,
  status,
  loadConfig,
  getConfigPath,
  inject,
  pinSpawnRoute,
  watchAgents,
  reconcileAgents,
  diagnostics,
  recordReport,
  markReportDelivered,
  // 催办守卫的前查报告口（2026-11-07 T10 ③）：wake_teammate 投递前查目标最近一份报告，
  // 刚交付的队员提醒 Lead「它可能在等你验收」——读-only，账本真值仍在本文件。
  recentReports,
  truncatedMemberIds,
  retriedMemberIds,
  appliedMemberRoutes,
  noteAppliedRoute,
  clearAppliedRoute,
  noteTurnEndReason,
  // turn 起止的两个唯一写入点（关团推迟拆装的判据，集成测试走同一条账本）。
  noteTurnStart,
  settleTurnEnd,
  // 「最近一次 turn 以错误结束」的账本（2026-11-15 第六轮）：list_agents 用它把
  // 「已经死了」与「干完了在等验收」分开。两者原本都是 status:"inactive"。
  failedMemberIds,
  // 自动唤醒的次数账本（2026-12-07 第九轮）：list_agents 用它告诉 Lead「还剩几次自动重试」，
  // 测试也读它证明「每名队员每个失败周期最多 AUTO_WAKE_MAX 次」这条闸门真的生效。
  autoWakeCounts() { return new Map(autoWakeAttempts); },
  // 自动唤醒的**行为**测试缝（2026-12-07 第九轮）：它是私有函数，而这条需求的核心
  // 恰恰是「插件真的把续写消息投出去了」——只断言源码里有这行等于没测。
  // 与 stripRelayEnvelopeForTest / isRetriableTurnEndForTest 同一种做法。
  autoWakeRetriableForTest: autoWakeRetriable,
  /**
   * 测试缝：把一个队员名登记进安装账本（生产路径里由 installMember 写）。
   *
   * 为什么必须有：自动唤醒靠 `state.installed.get(agentId).name` 拿队员名，
   * 而那是**安装链路**的产物 —— 行为测试若不来真的装一遍团队，就只能测到
   * "skipped"（第一版闸门就是这么拿到全 skipped 的）。让测试显式造这个前提，
   * 比让测试去复刻整条 enable 链路更接近它真正要验的东西。
   * @param agentId - 队员 agent id。
   * @param name - 队员名。
   */
  seedInstalledNameForTest(agentId, name) {
    if (typeof agentId !== 'string' || agentId === '') return false;
    if (typeof name !== 'string' || name === '') return false;
    const existing = state.installed.get(agentId);
    if (existing !== undefined) { existing.name = name; return true; }
    state.installed.set(agentId, { name, role: 'teammate', disposers: [] });
    return true;
  },
  noteTurnEndReasonForTest: noteTurnEndReason,
  // 「队员最近一次活动在什么时候」（2026-11-19 session-9677126a）：
  // wait_agent / list_agents 用它把「在干活」与「真卡住」分开 —— 前者以前根本不可见，
  // Lead 只能看到 timedOut:true，于是把长跑当成卡死并 interrupt。
  memberActivity,
  memberIdleMs,
  // 历史累计队员名（2026-11-10）：spawn 的判重必须用它，不能只用活体名单 ——
  // 官方队员名**永不复用**，而 listMembers 只返回当前在册的行，两套口径不一致时
  // 插件给出的"改成 X"会被官方以"历史记录里已经用过"再拒一次（真机 seq=102）。
  historicalMemberNames,
  // 冻结验收文件（2026-11-28，P0-A）：tools.js 的 team_task_create 记账、读任务时回填；
  // runtime 的冻结守卫读同一份账本。缺这两个键，冻结守卫永远拿不到冻结集 = 静默失效。
  recordAcceptanceFiles,
  acceptanceFilesOf,
  // P0-A 的时序修复（2026-11-28）：spawn 时任务还没绑，冻结守卫装不上；
  // reassign 成功后由 tools.js 调它重装。缺这个键 = 守卫永远装不上 = 静默失效。
  reinstallFrozenGuard,
  // Verifier 判定（2026-12-14 接线）：lib/tools.js 的 report_result 带 verdict 时调它。
  // 缺这个键 = 工具那边 typeof 检查不过 = 静默不落账（而 schema 里明明有这个参数）。
  verdictReport,
  // 跨 turn 模型选择自愈（2026-12-14 P5）：turn/start 监听器调用；也是行为测试的缝（集成测试直调）。
  repairMemberModelSelection,
};

export { runtimeApi };

// ─────────────────────────────────────────────────────────────────────────────
// 缓存保活（lib/cache.js 的接线）与结构化汇报记录
// ─────────────────────────────────────────────────────────────────────────────

/** 保活控制器单例（插件进程内唯一）。 */
let keepalive;
/** 保活挂载时的宿主 ctx（取 llm / agents / agentTeams 用；不持有 agent 引用）。 */
let keepaliveCtx;
/** 当前挂了保活的 Lead agent id；undefined = 没有会话开着团队。 */
let keepaliveLead;

/** 最近的结构化汇报（队员 report_result 的产物），有界。 */
const REPORTS_CAP = 20;
const reports = [];

/** 被上限挤掉的汇报条数（面板显示「另有 N 条更早的汇报未展示」，而不是假装只有这些）。 */
let reportsDropped = 0;

/**
 * 记录一份结构化报告（lib/tools.js 的 report_result 调用）。
 *
 * 注意：顺序纪律（2026-10-05 审查 §1-⑤）：投递结果由调用方在**投递之后**补写（`delivered`），
 * 因为「插件页记录」与「Lead 邮箱」是两套状态：本函数先落记录、投递却可能失败，
 * 那时页面上会有一条“已交报告”而 Lead 从未收到。补写 delivered 才能让两套口径对齐。
 * @param name - 队员名。
 * @param report - validateReport 的产物。
 * @param taskId - 报告绑定的任务坐标（2026-11-07 融入，undefined = 未绑定）。
 * @returns 记录对象（调用方可用它补写 delivered）。
 */
export function recordReport(name, report, taskId) {
  const entry = {
    at: new Date().toISOString(),
    name: typeof name === 'string' ? name : String(name ?? 'teammate'),
    /** 任务坐标：report_result 的 task_id / 自动绑定结果；两账合一对账用。 */
    taskId: typeof taskId === 'string' && taskId !== '' ? taskId : void 0,
    status: report?.status,
    summary: report?.summary,
    acceptance: report?.acceptance,
    evidence: Array.isArray(report?.evidence) ? [...report.evidence] : [],
    unresolved: Array.isArray(report?.unresolved) ? [...report.unresolved] : [],
    changedFiles: Array.isArray(report?.changedFiles) ? [...report.changedFiles] : [],
    /** 三态：true 已投递给 Lead / false 投递失败（正文要照 Lead 邮箱口径读）/ undefined 还没投完。 */
    delivered: void 0,
    /**
     * 质量判定（2026-12-14，审计稿 §4.3 的 Verifier 最小增量）。
     *
     * ── 为什么必须由**别人**判 ────────────────────────────────────────────────
     * 审计稿原话：「只有 Verifier 将 ready 改为 accepted 后，Lead 才能把 Ticket 标为完成」。
     * 现在 Lead 既是派活的人又是判定的人：它看到「队员说做完了」就关票，
     * 而 report_result 只保证「有证据」，不保证「证据支持这个结论」。
     *
     * 判据机械、不新增工具、不改队员的调用方式：
     *   * `pending`     —— 刚交上来，还没人验（默认）；
     *   * `accepted`    —— 由**不是作者本人**的 agent 验过并认可；
     *   * `rejected`    —— 验过但不通过（必须带理由）；
     *   * `needs-human` —— 验不了（缺权限/缺环境），要人拍；
     *   * `self-claimed`—— 作者自己说「我验过了」。语义上**不是** accepted，
     *     单列一档，让 Lead 与面板都看得见「这条是自证」。
     * 独立性由 `verdict.by` 与 `report.name` 比较得出，**不信任调用方自述**。
     */
    verdict: void 0,
  };
  reports.push(entry);
  if (reports.length > REPORTS_CAP) {
    reportsDropped += reports.length - REPORTS_CAP;
    reports.splice(0, reports.length - REPORTS_CAP);
  }
  const statusText = typeof report?.status === 'string' ? report.status : 'unknown';
  const unresolved = Array.isArray(report?.unresolved) ? report.unresolved.length : 0;
  recordNote(`收到队员 ${String(name)} 的结构化报告：${statusText}${unresolved > 0 ? `（未决项 ${unresolved} 条，阻止验收）` : ''}`);
  // 观测通道即时性（2026-11-07 T9-4/T9-5 轮 Lead 实机发现）：状态文件此前只在
  // boot/settled/开团关团时落盘，运行期新收的报告、新记的 note（含配置 watcher 的
  // 「外部修改已刷新」）要等下次重启才可见 —— 排障时读盘会读到滞后快照。
  // 队员汇报是运行期最高频的「值得观测」事件，落账后立即刷一次盘。
  refreshStatusFile();
  return entry;
}

/** 判定的合法取值（与 entry.verdict.state 同一份真值）。 */
export const VERDICT_STATES = Object.freeze(['pending', 'accepted', 'rejected', 'needs-human', 'self-claimed']);

/**
 * 给一份已交付的报告写质量判定（Verifier 的最小增量，审计稿 §4.3）。
 *
 * ── 独立性是**算出来的**，不是调用方声称的 ──────────────────────────────────
 * 审计稿要求「Builder 和 Verifier 使用不同 Agent 或不同权限」。这里不信任任何
 * 自述的 independent，而是拿 by 与这份报告的 name 比：
 *   * 同一个名字 → 无论传什么 state，一律落成 self-claimed；
 *   * 不同名字   → 采纳传入的 state（accepted / rejected / needs-human）。
 * 于是「自己给自己发合格证」在数据层就不可能，将来有人绕过 UI 也破不了。
 *
 * ── 为什么用「名字」而不是 agent id ────────────────────────────────────────
 * 与插件其余部分同一口径（reportBoardFollowUps 判断「这条任务是不是我的」
 * 用的就是 task.ownerName === callerName(...)）。换口径会造出第二种身份真值。
 *
 * @param {string} target - 报告作者名或任务 id（二选一，按最近一份命中）。
 * @param {{by: string, state: string, reason?: string}} verdict - 判定。
 * @returns {{ok: boolean, entry?: object, error?: string}}
 */
export function verdictReport(target, verdict) {
  const by = typeof verdict?.by === 'string' ? verdict.by.trim() : '';
  if (by === '') return { ok: false, error: 'verdict 需要一个 by（谁验的）' };
  const wanted = typeof verdict?.state === 'string' ? verdict.state.trim() : '';
  if (!VERDICT_STATES.includes(wanted) || wanted === 'pending') {
    return { ok: false, error: 'verdict.state 只能是 accepted / rejected / needs-human / self-claimed（收到 ' + JSON.stringify(verdict?.state) + '）' };
  }
  const reason = typeof verdict?.reason === 'string' ? verdict.reason.trim() : '';
  if (wanted === 'rejected' && reason === '') {
    return { ok: false, error: 'rejected 必须带 reason（不给出理由的否决，对队员不可执行）' };
  }
  const wantedKey = typeof target === 'string' ? target.trim() : '';
  if (wantedKey === '') return { ok: false, error: 'verdict 需要一个目标：报告作者名或任务 id' };
  // 从**最新**往回找：同一名队员可能交了多份报告，判定针对最近那一份。
  let entry;
  for (let i = reports.length - 1; i >= 0; i -= 1) {
    const row = reports[i];
    if (row.name === wantedKey || row.taskId === wantedKey) { entry = row; break; }
  }
  if (entry === undefined) return { ok: false, error: '找不到目标为 ' + wantedKey + ' 的报告（按作者名或任务 id 找都没有）' };
  const independent = entry.name !== by;
  const state = independent ? wanted : 'self-claimed';
  // ── 自证不许覆盖**已有的独立判定**（2026-12-14 第五轮真机 session-d710ceb7）──────────
  // 现场：tester-p5 把 builder-p5 的 task-4 判为 rejected（independent:true）；
  // 随后 builder-p5 自己又交一份报告并带 verdict{state:accepted} → 落成 self-claimed，
  // 而它**写在了最新一条记录上**，于是状态文件与 notes 的最后一句话变成
  // 「task-4 → self-claimed」，独立否决看起来被推翻了 —— 实际上什么都没被复核。
  // 这不是「降级」的边界问题，是判定链的完整性：作者有权自证，但**无权改写别人给出的
  // 结论**。判据是机械的：同一目标（同 taskId；无 taskId 时同作者）上已有独立判定，
  // 则自证一律拒绝落账，并把「要改结论必须由别人重判」直接说给调用方。
  // 独立判定之间仍可覆盖（复核者后来改判是正常行为），只有 self-claim 被挡住。
  const targetKeyOf = (row) => (typeof row?.taskId === 'string' && row.taskId !== ''
    ? 'task:' + row.taskId
    : 'name:' + String(row?.name ?? ''));
  // ⚠️ 必须**包含 entry 自己**（2026-12-14 第五轮 selftest 当场打红的那一版就是漏了它）：
  // 真机上独立判定与自证落在**同一条**报告记录上（选择器从最新往回找，命中的就是这条），
  // 写成 `row !== entry` 会把「这条已经被独立判过」这件事整个跳过 —— 守卫形同不存在。
  const priorIndependent = reports.find((row) => row.verdict !== undefined
    && row.verdict !== null && row.verdict.independent === true
    && targetKeyOf(row) === targetKeyOf(entry));
  if (independent === false && priorIndependent !== undefined) {
    return {
      ok: false,
      error: '自证不能覆盖已有的独立判定：目标 ' + String(wantedKey) + ' 上已经有 '
        + String(priorIndependent.verdict.state) + '（by ' + String(priorIndependent.verdict.by) + '）。'
        + '要改变这个结论，必须由**不是作者本人**的成员重新判一次（verdict.by 不能是你自己）；'
        + '作者本人的判定只会被记成 self-claimed，而 self-claimed 不推翻独立判定。',
    };
  }
  // ⚠️ reason 必须**条件展开**，不能写 reason: undefined：
  // 残留的 undefined 键会让整个返回值序列化成非 lossless JSON，宿主直接拒收
  // （真机原文 tool "report_result" returned invalid output: value is not lossless JSON），
  // 而落账已经发生了 —— 症状是「判定成功但调用方报错」。
  entry.verdict = {
    state,
    by,
    ...(reason === '' ? {} : { reason }),
    at: new Date().toISOString(),
    /** 调用方**要**的是什么：与 state 分开记，面板能看出「被降级成自证」这件事。 */
    requested: wanted,
    independent,
  };
  recordNote('报告判定：' + String(entry.name) + ' 的 ' + String(entry.taskId ?? '(未绑任务)') + ' → ' + state
    + '（by ' + by + (independent ? '' : ' · 同一作者，已降级为自证') + '）');
  refreshStatusFile();
  return { ok: true, entry };
}

/** 投递结束后补写这一条记录的 delivered（找不到就走 no-op；永不抛错）。 */
export function markReportDelivered(entry, delivered) {
  if (entry === null || typeof entry !== 'object') return;
  entry.delivered = delivered === true;
  // delivered 补写在 recordReport 刷盘之后毫秒级发生，这里再刷一次让两套口径
  // （插件页记录 / Lead 邮箱）在盘上就对齐；重复写幂等快照，无害。
  refreshStatusFile();
}

/**
 * 读最近的结构化报告（状态文件 / 面板用）。
 * @returns {{items: object[], dropped: number, cap: number}}
 */
export function recentReports() {
  return {
    items: reports.map((item) => ({ ...item, evidence: [...item.evidence], unresolved: [...item.unresolved], changedFiles: [...item.changedFiles] })),
    dropped: reportsDropped,
    cap: REPORTS_CAP,
  };
}

/**
 * 统计「正在 running / provisioning 的队员数」——保活用它判断「Lead 是不是真的在等人」。
 * 没有队员在跑时不 ping（等待窗口不存在，ping 只会白花钱）。
 * 这里**不**调 liveAgents()（那条路径在 agents 服务缺失时会记诊断），只走 agentTeams.listMembers。
 */
function activeMemberCount() {
  if (keepaliveCtx === undefined || keepaliveLead === undefined) return 0;
  const agents = pick(keepaliveCtx, 'agents');
  if (agents === undefined || typeof agents.list !== 'function') return 0;
  let lead;
  try {
    lead = agents.list().find((agent) => agentIdOf(agent) === keepaliveLead);
  } catch (error) {
    recordNote(`缓存保活：统计队员状态失败（按 0 处理）：${messageOf(error)}`);
    return 0;
  }
  if (lead === undefined) return 0;
  const teams = agentTeamsOf(keepaliveCtx);
  // rc.2 路径是同步的，直接用（保活这条热路径不吃 async）。
  if (teams !== undefined && typeof teams.listMembers === 'function') {
    try {
      let count = 0;
      for (const member of teams.listMembers(lead)) {
        if (member?.role !== 'teammate') continue;
        if (member.status === 'running' || member.status === 'provisioning') count += 1;
      }
      return count;
    } catch (error) {
      recordNote(`缓存保活：统计队员状态失败（按 0 处理）：${messageOf(error)}`);
      return 0;
    }
  }
  // rc.3 路径：listDescendants 是 async，而 waitersOf 必须同步返回。
  // 用**上一次**异步刷新出来的计数（refreshMemberCountCache 在团队事件与状态轮询时更新）：
  // 保活只拿它判断「要不要 ping」，晚一拍不影响判定（队员在跑这件事不会在几百毫秒内反复翻转）。
  return state.memberCountCache ?? 0;
}

/**
 * 刷新 `state.memberCountCache`（rc.3 的同步保活路径靠它）。
 * @param ctx - 宿主 ctx。
 * @param lead - 团队根 agent。
 * @returns {Promise<number>} 刷新后的计数（失败按 0）。
 */
export async function refreshMemberCountCache(ctx, lead) {
  try {
    const rows = await listMemberRows(agentTeamsOf(ctx), lead);
    let count = 0;
    for (const member of rows) {
      if (member?.role !== 'teammate') continue;
      if (member.status === 'running' || member.status === 'provisioning') count += 1;
    }
    state.memberCountCache = count;
    return count;
  } catch (error) {
    recordNote(`刷新队员计数失败（保留旧值）：${messageOf(error)}`);
    return state.memberCountCache ?? 0;
  }
}

/**
 * 安装保活观察器（幂等；由 lib/index.js 的 apply 调用一次）。
 *
 * `ctx.on('llm/stream', handler)` 的语义：这是 dsh-llm 的瀑布（dsh-llm/lib/index.js:2367-2371
 * `streamWithRegistration` → `this.ctx.waterfall(this, "llm/stream", options, …)`），
 * 监听器必须把 next() 的结果原样交出去。我们对**非 Lead 请求完全旁路**（直接返回 next()）。
 *
 * @param ctx - 宿主根 ctx。
 */
export function installKeepalive(ctx) {
  if (keepalive !== undefined) return keepaliveStats();
  keepaliveCtx = ctx;
  keepalive = createKeepalive({
    log: (message) => recordNote(`缓存保活：${message}`),
    note: (message) => recordNote(message),
    // 命中率过低是故障信号，走诊断红通道（博客 caching "declare SEVs" 的落点；notes/diagnostics
    // 双通道纪律：故障信息进 notes 会让用户在没有任何问题时看到红色警告——反过来，故障进 notes
    // 会被当成"备注"忽略。这里必须走 recordDiagnostic。
    alert: (message) => recordDiagnostic(`缓存保活：${message}`),
    llmOf: () => pick(ctx, 'llm'),
    waitersOf: () => activeMemberCount(),
    overridesOf: () => state.config?.cache?.keepalive?.routes ?? {},
    leadMarker: LEAD_MARKER,
    teammateMarker: TEAMMATE_MARKER,
  });
  try {
    const off = keepalive.observe(ctx);
    keepDisposer(state.keepaliveDisposers, off, 'llm/stream 保活观察器', []);
  } catch (error) {
    recordNote(`缓存保活：注册 llm/stream 观察器失败（保活不可用，团队功能不受影响）：${messageOf(error)}`);
  }
  return keepaliveStats();
}

/** 团队开启时挂载保活（Lead 已知）。 */
function attachKeepalive(agent) {
  if (keepalive === undefined) return;
  const agentId = agentIdOf(agent);
  keepaliveLead = agentId;
  // 挂载初值取**最后一次真实请求**的 header（官方 dsh-agent-loop/lib/index.js:1165-1171 读的就是
  // session.requestHeader().config 上的 provider/model）：恢复会话或 Lead 已跑过若干请求后再开团时，
  // 这一步就能拿到真实线路。**不要用 resolveRoleRoute(config,'lead')**——'lead' 不在 ROLE_IDS 里，
  // sanitizeConfig 根本不存这个键，那条路恒 undefined，线路族判定会一直错到第一个真实请求
  // （2026-10-04 审查 P1-9）。首请求之前 requestHeader() 为 undefined，交给 cache.js 的
  // handleStream → applyPolicy 在抓到真实请求时校准。
  const headerConfig = agent?.session?.requestHeader?.()?.config;
  try {
    keepalive.attach({
      agentId,
      sessionId: agent?.session?.id,
      provider: typeof headerConfig?.provider === 'string' && headerConfig.provider !== '' ? headerConfig.provider : undefined,
      model: typeof headerConfig?.model === 'string' && headerConfig.model !== '' ? headerConfig.model : undefined,
    });
  } catch (error) {
    recordNote(`缓存保活：挂载失败（已吞掉，团队功能不受影响）：${messageOf(error)}`);
  }
}

/** 团队关闭 / 卸载时停掉保活。 */
function detachKeepalive(reason) {
  if (keepalive === undefined) return;
  keepaliveLead = undefined;
  try {
    keepalive.detach(reason);
  } catch (error) {
    recordNote(`缓存保活：卸载失败（已吞掉）：${messageOf(error)}`);
  }
}

/** 队员状态可能变了：让保活重排定时器（不会唤醒任何人）。 */
export function notifyKeepalive() {
  if (keepalive === undefined) return;
  try {
    keepalive.notifyActivity();
  } catch (error) {
    recordNote(`缓存保活：重排定时器失败（已吞掉）：${messageOf(error)}`);
  }
}

/** 配置变化后重算保活策略。 */
export function reconfigureKeepalive() {
  if (keepalive === undefined) return undefined;
  try {
    return keepalive.reconfigure();
  } catch (error) {
    recordNote(`缓存保活：重算策略失败（已吞掉）：${messageOf(error)}`);
    return undefined;
  }
}

/** 保活状态快照（状态文件 / HTTP / 面板）。 */
export function keepaliveStats() {
  if (keepalive === undefined) return { installed: false };
  try {
    return { installed: true, ...keepalive.stats() };
  } catch (error) {
    return { installed: true, error: messageOf(error) };
  }
}
