// 调度模式智能体团队 —— 工作区画布的图数据（host 半）
//
// 这里只做一件事：把「一个团队会话」的真实运行状态折叠成画布能直接消费的
// {nodes, edges, tasks, totals}。所有字段都有明确来源，**不编造**：
//
//   * 成员与角色        —— ctx.agentTeams.listMembers(lead)（dsh-experimental-agent-team/lib/index.js:1755）
//   * 任务与 TODO       —— ctx.agentTeams.listTasks(lead)（同上 :1799）+ 各会话的 todo/write 事件
//   * 模型 / 上下文窗口 —— 会话事件 model/selection、request/context（实测形状见下）
//   * token / 缓存命中  —— assistant/message 的 data.usage，按 token-meter 同款 last-wins 去重
//   * 运行时 / TPS      —— turn/start…turn/end 的 time 差值累计；TPS = outputTokens / 运行秒
//   * 上下文占用（环）  —— 最近一次 usage 的 prompt 侧（input+cacheRead+cacheWrite）/ contextWindow
//   * 派活边（Lead→员） —— Lead 会话里的 team/message/queued（senderName==='lead'，按 targetId 记）
//   * 交付边（员→Lead） —— 同一份账里 senderName===队员名 且发给 Lead 的消息（report_result/ask_lead
//                          实测落在 Lead 的会话日志，按发件人可查）；有则成员线转绿
//   * 承接边（员↔员）   —— A 的 tool/call(edit|write).file_path ∩ B 的 tool/call(read).file_path
//
// 事件读取走 `agent.session.eventAt(seq)` + `session.seq`（dsh-session/lib/index.js:1363/1401），
// 与官方 token-meter 的增量折叠同一套（dsh-token-meter/lib/index.js:718-721），不读磁盘、不碰 zstd。
// 每个会话的折叠结果按 sessionId 缓存，记录已消费到的 seq；再次请求只补增量。
//
// 依赖：纯函数部分只用 lib/text-clip.js（代理对安全截断，全插件统一走它）；
// live 部分只用 runtime 已验证过的 ctx 门面。

import { createHash } from 'node:crypto';
import { ROLE_IDS, deriveRole } from './roster.js';
import { clipText, sliceCodeUnitsSafely } from './text-clip.js';
import { listMemberRows as listMemberRowsShared } from './member-rows.js';

/**
 * 会话 id 归一：目录/事件里的 Lead id 带 `session-` 前缀，域服务的 member.id 不带。
 * 比较 targetId 时统一去掉前缀（实测：team/message 的 targetId = `session-<uuid>`，
 * 而 team/member 的 member.id = `<uuid>`）。
 * @param {string} id
 * @returns {string}
 */
export function normId(id) {
  return typeof id === 'string' ? id.replace(/^session-/, '') : '';
}

/** 事件类型常量（全部来自实测日志，见文件头）。 */
const EV_ASSISTANT = 'assistant/message';
const EV_ATTEMPT = 'assistant/attempt';
const EV_RETRY_START = 'llm/retry-started';
const EV_REQUEST_CONTEXT = 'request/context';
const EV_MODEL_SELECTION = 'model/selection';
const EV_TODO_WRITE = 'todo/write';
const EV_TOOL_CALL = 'tool/call';
const EV_STEP_START = 'step/start';
const EV_RETRY = 'llm/retry';
// compaction/end 不改变状态：压缩结束后紧接着就是新的 step/start（→ thinking），
// 在这里再写一次是多余的（而且它可能比 step/start 晚落盘，反而会闪一下）。
const EV_COMPACTION_START = 'compaction/start';
const EV_TURN_START = 'turn/start';
const EV_TURN_END = 'turn/end';
const EV_USER_MESSAGE = 'user/message';
const EV_TEAM_MESSAGE_QUEUED = 'team/message/queued';
const EV_TEAM_MESSAGE_DELIVERED = 'team/message/delivered';
const EV_TEAM_MEMBER = 'team/member';
const EV_TOOL_RESULT = 'tool/result';

const WRITE_TOOLS = new Set(['edit', 'write', 'search_replace', 'create_file']);
const READ_TOOLS = new Set(['read', 'read_file', 'view_file']);

/**
 * 派活工具名（Lead 用它把队员派出去）。
 *
 * ⚠️ 为什么派活账必须包含它：实测（2026-10-08，session-0000100c）Lead 用 `spawn_teammate`
 * 派了 3 个队员（seq 76/133/211），而 `team/message` 只有 2 条**后续补充消息**。
 * 只数 team/message 时：scout-slots 与 verify-copyid 都显示「Lead 派活 0 条」——
 * 但它们明明是 Lead 派的活。用户看到的就是这个（截图 #3）。
 * 判据：`tool/call` 且 `name` 在这个集合里，参数里的 `name` 字段就是队员名。
 */
const SPAWN_TOOLS = new Set(['spawn_teammate', 'spawn_agent']);

/**
 * 规范化文件路径用于跨成员比对：去掉盘符，保留最后 4 段。
 * 与 .probe/extract-deps.mjs 的判据逐字一致（承接边的唯一真值来源）。
 * @param {unknown} p - tool/call 参数里的 file_path / path / filePath / notebook_path。
 * @returns {string|null}
 */
export function normalizePath(p) {
  if (typeof p !== 'string' || p === '') return null;
  let s = p.replace(/\\/g, '/').replace(/^[A-Za-z]:\//, '');
  const parts = s.split('/').filter(Boolean);
  return parts.length === 0 ? null : parts.slice(-4).join('/');
}

/**
 * sparkline 保留的步数（最近 N 步的输出 token）。
 *
 * 为什么是 24：卡片宽 196px、底栏两侧还要放时长与 RO 计数，真留给一条 sparkline
 * 的横向空间约 60~70px。按 3px 一个点（含 1px 缝）算，24 点是 72px —— 再长就挤掉读数。
 * 而且它每 1.2~5 秒被序列化一次进 team-graph 回包，无界会让回包随会话变长而变长。
 */
const RECENT_OUT_CAP = 24;

/**
 * 从日志重建的汇报最多留几条（2026-12-07）。
 *
 * 为什么必须有界：`logReports` 挂在 stats 上，而 stats 会随轮询一直活着；
 * 一份跑了三小时的团队会话可以投递几十份汇报。留 200 条 = 一次团队会话的全部历史
 * （实测最大团队 26 人、单会话 team/member 612 条量级），足够对账；无界则每轮
 * 都要把整份数组序列化进回包。
 */
const LOG_REPORTS_CAP = 200;

/** 一个会话的初始折叠状态（幂等，可反复 reset）。 */
export function emptyStats() {
  return {
    consumedSeq: 0,
    firstTime: undefined,
    lastTime: undefined,
    /** provider 上报的四桶累计（last-wins 去重后）。 */
    usage: { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 },
    /** 上一条 assistant 结算的 {turn, step, buckets}，用于替换语义（重试会重写同一 turn/step）。 */
    usageLast: null,
    /**
     * provider 到底**报没报过**缓存桶（2026-12-07 真机修）。
     *
     * ⚠️ 这是「有没有测量」，**不是**「测到几」—— 两者必须分开，否则会把
     * 「这条线路不报缓存」和「报了、但这一场真的 0 命中」画成一模一样（都是破折号）。
     *
     * 真机取证（最近 80 个会话，逐个会话数 usage 的键）：
     *   * 'trae / deepseek-v4.1-flash' 的 28 个会话里，**28/28 都带 cacheReadTokens 键**
     *     （keyPresent 全部 > 0、keyAbsent 全部 = 0），其中 8 个会话报过非零值；
     *   * 也就是说这条线路**支持**缓存上报，那 20 个「整场全 0」的会话是**真的没命中**，
     *     不是「没测量」—— 破折号把它们画成「没测量」是错的；
     *   * 另有 3/60 个会话 usage 里**完全没有** cacheReadTokens 键（例如
     *     '{inputTokens, outputTokens, reasoningTokens}'），那才是真正的「没测量」。
     *
     * 判据只认「键在不在」（hasOwnProperty），不看值 —— 值 0 是一个**有效测量结果**。
     */
    cacheKeySeen: false,
    /**
     * 最近若干步的**输出 token 数列**（卡片 sparkline 的数据源，2026-12-07）。
     *
     * 为什么在折叠里顺手记：每一份 usage 已经在这里被拆成四桶、并且已经做过
     * 「重试重写同一 turn/step」的替换去重（见 usageLast）。再开一条独立扫描
     * 等于把同一批事件读两遍；顺手 push 一个数字是 O(1)。
     * 有界（RECENT_OUT_CAP）：卡片只画十几个点，留着几百个数没有意义，
     * 而且这份数组会随 team-graph 每 1.2~5 秒序列化一次。
     */
    recentOut: [],
    /**
     * 从**本会话日志**里读回来的队员报告（agent-message 正文里的 `【report_result】…` 头行）。
     *
     * 为什么需要它（2026-12-07 用户截图「有欠账」但汇报就在聊天框里）：
     * `runtime.recentReports()` 是**进程内存态**（lib/runtime.js:5654 的 REPORTS_CAP、:5822 的 recentReports，重启即空），
     * 而队员的报告实际是**以纯文本**投递到 Lead 会话里落盘的（全库实测：`data.name ===
     * 'report_result'` 的 tool 事件 **0 条**，它从不作为结构化工具调用落盘）。
     * 于是「账本被重启清空」与「队员真的没交」在旧判据下长得一模一样 —— 都是 noEvidence。
     * 这里把日志里那份**原样折进来**，让对账能分清这两种情况。
     */
    logReports: [],
    provider: undefined,
    model: undefined,
    effort: undefined,
    contextWindow: undefined,
    /** 最近一次 usage 的 prompt 侧占用（驱动上下文环）。 */
    pressureTokens: undefined,
    /** 该会话自己那份 todo/write 的计数：done / running / total。 */
    todo: { done: 0, running: 0, total: 0 },
    wrote: new Set(),
    read: new Set(),
    /** 运行秒累计（turn/start → turn/end）。 */
    runtimeMs: 0,
    /** 未闭合的 turn 起点：turn → time。 */
    openTurns: new Map(),
    /**
     * 工具调用占用的时间（**合并后的**闭区间总长，毫秒）。
     *
     * 为什么要单独记（用户 2026-10-21 报「tps 拿总 token / 对话时长，口径不对」）：
     * 「输出速度」这个词的含义是**模型每秒吐多少 token**。一次 turn 里工具调用那段时间
     * 模型根本没在生成（它在等 pwsh 跑完、等 MATLAB 出图），把它算进分母量出来的是
     * 「含工具等待的吞吐」，既不是模型速度，也不能用来比较两个模型。
     * 实测（session-0000100d，32 轮 / 1132 次工具调用）：turn 累计 75,609 秒，
     * 其中工具占 61,165 秒（81%）—— 旧口径 5.95 tps，扣掉工具后 31.14 tps，**差 5.2 倍**。
     *
     * 为什么是**合并区间**而不是把每次调用时长相加：同一 step 里可能并行发多个工具调用
     * （官方 maxParallel 默认 10），相加会把重叠的那段时间扣两遍。实测那次重叠只有 2.0 秒，
     * 但这笔账没有上限 —— 一批 10 个并行调用就能扣成负数。
     * 结构是闭区间数组，按起点有序、互不重叠（foldEvents 里并进去时就合并）。
     */
    toolIntervals: [],
    /** toolCallId → 发起时刻（等 tool/result 回来算时长；没回来的不扣）。 */
    openToolCalls: new Map(),
    /** Lead 会话里的团队消息账（targetId → {dispatched, delivered}）。 */
    teamMsg: new Map(),
    /**
     * Lead 用 spawn 工具派出队员的账（队员名 → 次数）。
     * 与 teamMsg 分开记：一个数「派出去几次」、一个数「后续发了几条消息」，
     * 浮窗里显示的是两者之和（见 buildGraph 的 dispatch 边）。
     */
    spawnByName: new Map(),
    /**
     * Lead 日志里**非 lead 发件人**的消息账（senderName → targetId → 条数）。
     * 团队域日志集中在 Lead 会话（TeamJournal 以 Lead 为根），所以「谁向 Lead 交过话」
     * 以这份账为准；targetId 有的带 session- 前缀有的不带，比较时统一（normId）。
     */
    msgFrom: new Map(),
    /** messageId → {senderName, targetId}：delivered 事件扁平，靠这张表回连发件人。 */
    msgSender: new Map(),
    /** 成员 id → name（Lead 会话里的 team/member 事件）。 */
    memberNames: new Map(),
    /** 最近一次 turn/end 的 reason.kind（截断/正常/中止），排查用。 */
    lastTurnEndReason: undefined,
    /**
     * 最近一次 turn/end 带回来的**错误正文与错误码**（reason.error.message / .code）。
     * 2026-10-14 审查 P1-4：此前只存 kind，错误正文整个丢了 —— 真机上那批
     * 「上一轮报错」全是 QUOTA_EXCEEDED（额度受限，换模型/换通道就能继续），
     * 用户看得到三个字却看不到该干什么。官方给的是整块 TurnErrorItem
     * （.probe-tmp/messageitem.js.txt:94-118：标题 + failureMessage(message, code)
     *  + <code>{node.code}</code>）；我们抄它的**信息**，不抄那一整套样式。
     */
    lastTurnErrorMessage: undefined,
    lastTurnErrorCode: undefined,
    /**
     * ── 「这名队员此刻在干什么」（2026-11-12 用户要求）────────────────────────
     *
     * 用户原话：「我想在这个工作区的卡片上加上这个会话的状态！比如说这个会话里面的
     * 模型在思考、再回复，等等的状态，还有调用工具什么的」。
     *
     * 为什么不能复用现成的 session.running / status：那两个只有「在跑 / 没在跑」两档，
     * 而用户要看的是**跑的时候在干嘛** —— 想事情（thinking）、写正文（replying）、
     * 调工具（tool）、重试（retry）、压缩上下文（compaction）。
     * 这五种状态在事件流里**都有直接证据**，不需要猜，所以全部按事件如实折：
     *
     *   turn/start           → thinking（回合已经开了头，模型还没吐东西）
     *   step/start           → thinking（每一步都是一次新的模型请求）
     *   assistant/message    → 按 content 的最后一块定性：reasoning=思考、text=写正文、
     *                          tool-call=待定（随后那条 tool/call 会覆盖成 tool）
     *   tool/call            → tool（带工具名，卡片上显示「调用 <名字>」）
     *   tool/result          → 工具回来了，模型接着想 → thinking
     *   llm/retry            → retry（上游限流/超时的退避重试，带 failure.code）
     *   compaction/start|end → compaction（上下文压缩中）
     *   turn/end             → 清空（回合结束 = 没有「正在进行的事」）
     *
     * `activity` 只描述**正在发生的事**，它不判断会话死活（那是 liveAt / openTurns 的事）。
     * 两者组合才是画布上那个角标：activity 有值 = 在做这件事；没有 = 空闲/已结束。
     */
    activity: undefined,
    /** 该状态的起始时刻（ms）：客户端用它算「这个动作已经持续多久」。 */
    activitySince: undefined,
    /**
     * 正在跑的工具：callId → 工具名（tool/call 记下、对应 tool/result 回来时删）。
     * 与 openToolCalls 互补 —— 那张表记「谁在等结果」用来算 tps 分母，
     * 这张表记「叫什么名字」用来显示「调用 <名字>」（多个并行时取最后一个）。
     */
    openToolNames: new Map(),
    /** 最近一次 llm/retry 的失败码（RATE_LIMIT / TIMEOUT…），重试态下挂在卡片说明里。 */
    retryCode: undefined,
  };
}

/**
 * 团队消息入账（queued / delivered 共用）。
 * senderName==='lead' → 记到 teamMsg（Lead 派出去的账，按 targetId）；
 * 其它发件人 → 记到 msgFrom（队员发往谁的账，按 senderName → normId(targetId)）。
 * @param stats - emptyStats() 形状。
 * @param senderName - 发件人名（delivered 事件里取不到时是空串，跳过）。
 * @param targetId - 收件会话 id。
 * @param delivered - true = 投递确认，false = 排队。
 */
function accountMessage(stats, senderName, targetId, delivered) {
  if (senderName === 'lead') {
    const row = stats.teamMsg.get(targetId) ?? { dispatched: 0, delivered: 0 };
    if (delivered) row.delivered += 1; else row.dispatched += 1;
    stats.teamMsg.set(targetId, row);
    return;
  }
  if (senderName === '') return;
  const byTarget = stats.msgFrom.get(senderName) ?? new Map();
  const key = normId(targetId);
  const row = byTarget.get(key) ?? { queued: 0, delivered: 0 };
  if (delivered) row.delivered += 1; else row.queued += 1;
  byTarget.set(key, row);
  stats.msgFrom.set(senderName, byTarget);
}

/**
 * 把一个工具调用的 [start, end] 闭区间并进 stats.toolIntervals（保持有序、互不重叠）。
 *
 * 合并而不是累加：并行的工具调用会重叠，累加会把同一段时间扣两遍（见 emptyStats 的注释）。
 * 常用情形是「追加在末尾」（工具一个接一个回来），所以先判末尾快路径，
 * 不命中再二分找插入点 —— 一份 1132 次工具的会话在每轮增量折叠里都会走这条路径。
 * @param {object} stats - emptyStats() 形状。
 * @param {number} start - 发起时刻（ms）。
 * @param {number} end - 结束时刻（ms，>= start）。
 * @returns {void}
 */
function addToolInterval(stats, start, end) {
  const list = stats.toolIntervals;
  const n = list.length;
  if (n === 0 || start > list[n - 1][1]) {
    list.push([start, end]);
    return;
  }
  if (end <= list[n - 1][1]) {
    // 完全被末尾那个区间盖住（同一 step 的第二个并行调用）：只可能扩展**起点**。
    if (start < list[n - 1][0]) list[n - 1][0] = start;
    return;
  }
  // 二分找第一个 end >= start 的区间，从它开始合并。
  let lo = 0;
  let hi = n - 1;
  let at = n;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid][1] >= start) { at = mid; hi = mid - 1; } else { lo = mid + 1; }
  }
  let s = start;
  let e = end;
  let last = at;
  while (last < list.length && list[last][0] <= e) {
    if (list[last][0] < s) s = list[last][0];
    if (list[last][1] > e) e = list[last][1];
    last += 1;
  }
  list.splice(at, Math.max(0, last - at), [s, e]);
}

/**
 * 工具调用一共占了多少毫秒（合并后的总长；并行重叠只算一次）。
 * @param {object} stats - emptyStats() 形状。
 * @param {number} [upTo] - 只统计起点不晚于此刻的区间（活体会话的「进行中」工具不算，见 tpsOf）。
 * @returns {number}
 */
export function toolBusyMs(stats, upTo) {
  const list = Array.isArray(stats?.toolIntervals) ? stats.toolIntervals : [];
  let sum = 0;
  for (const span of list) {
    if (!Array.isArray(span)) continue;
    const s = Number(span[0]);
    const e = Number(span[1]);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) continue;
    if (Number.isFinite(upTo) && s > upTo) continue;
    sum += e - s;
  }
  return sum;
}

/**
 * 模型**真正在生成**的时长 = 有效运行时长 − 工具占用（下限 0）。
 *
 * 这就是「输出速度」的分母（用户 2026-10-21 的口径）：
 * 一次 turn 里等 pwsh / 等 MATLAB 出图的时间模型并没有吐 token，
 * 把它算进分母量出来的是「含工具等待的吞吐」，不是模型速度。
 * @param {object} stats - 折叠统计。
 * @param {number} [now] - 当前时刻（仅活体会话传；见 effectiveRuntimeMs）。
 * @returns {number} 毫秒。
 */
export function generatingMs(stats, now) {
  const total = effectiveRuntimeMs(stats, now);
  if (total <= 0) return 0;
  return Math.max(0, total - toolBusyMs(stats));
}

/** 从 usage 对象取四桶（缺字段按 0，永不 NaN）。 */
function bucketsOf(usage) {
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    uncachedInputTokens: n(usage.inputTokens),
    outputTokens: n(usage.outputTokens),
    cacheReadTokens: n(usage.cacheReadTokens),
    cacheWriteTokens: n(usage.cacheWriteTokens),
  };
}

/** prompt 侧占用：input + cacheRead + cacheWrite（与 token-meter 的 pressureFrom 同式）。 */
function pressureFrom(buckets) {
  return buckets.uncachedInputTokens + buckets.cacheReadTokens + buckets.cacheWriteTokens;
}

/**
 * 卡片右上角角标认识的活动状态 —— **唯一真值**。
 *
 * 为什么要有这份常量（而不是让两边各自写字符串）：宿主在这里写 'replying'、客户端在
 * 那边认 'reply'，两边都不会报错，症状只是「某张卡片的角标凭空消失」或者更糟的
 * 「卡片上印出一个翻不出来的键名 wsActReplying」—— 静默、且极难发现。
 * 所以：① touchActivity 用它校验（拼错当场抛错，而不是画到界面上）；
 * ② selftest 拿它和 lib/client.js 的 ACTIVITY_KINDS 逐项比对（两侧集合必须相等）。
 */
export const ACTIVITY_KINDS = Object.freeze(['thinking', 'replying', 'tool', 'retry', 'compaction']);

const ACTIVITY_SET = new Set(ACTIVITY_KINDS);

/**
 * 记一次「此刻在做的事」。client 直接消费，不许有歧义。**四条不变式**：
 *
 *   ① 同一状态连续出现时**不刷新起点**：step/start 每秒都可能来，若每次都重置
 *      activitySince，卡片上「思考中 3s」会永远显示 0s（用户 2026-10-12 就报过
 *      「运行时间不实时」，同一类错误不再犯第二次）。
 *   ② 换状态才刷新起点 —— 计时永远是「这件正在做的事已经持续多久」。
 *   ③ time 缺失/非法时**保留原起点**，不写 NaN（坏事件不该污染已在走的那条计时）。
 *   ④ 状态字符串只允许 ACTIVITY_KINDS 里的五个：客户端按它查字典 + 选动画，
 *      写错一个字母就是「卡片上一个翻不出来的键名」（字典闸门挡不住运行时拼串）。
 *
 * @param stats - emptyStats() 形状（就地改）。
 * @param kind - 'thinking' | 'replying' | 'tool' | 'retry' | 'compaction'。
 * @param time - 事件时间（ms）；非有限值时不改起点。
 */
function touchActivity(stats, kind, time) {
  // 拼错的状态名不许画到界面上：客户端只认 ACTIVITY_KINDS 里的五个，
  // 多写一个（比如 'reply'）不会报错，只会让那张卡片的角标**永远不出现**。
  // 宁可在这里当场炸（能被单测与首轮折叠立刻抓到），也不要静默丢状态。
  if (!ACTIVITY_SET.has(kind)) throw new Error('未知的会话活动状态：' + String(kind));
  const changed = stats.activity !== kind
  stats.activity = kind
  if (!changed && Number.isFinite(stats.activitySince)) return
  stats.activitySince = Number.isFinite(time)
    ? time
    : (Number.isFinite(stats.activitySince) ? stats.activitySince : undefined)
}

/**
 * 把一批事件折进 stats（就地更新）。纯函数语义：不读外部状态、不抛错（坏事件跳过）。
 * @param {object} stats - emptyStats() 的形状。
 * @param {Array<{type:string, seq:number, time:number, data:object}>} events - 按 seq 升序。
 * @returns {object} 同一个 stats（便于链式）。
 */
export function foldEvents(stats, events) {
  for (const event of events) {
    if (event === null || typeof event !== 'object') continue;
    if (typeof event.time === 'number') {
      if (stats.firstTime === undefined) stats.firstTime = event.time;
      stats.lastTime = event.time;
    }
    const data = event.data ?? {};
    switch (event.type) {
      case EV_RETRY_START: {
        // 同 turn/step 的重试开始：**只关掉替换槽，不扣账**（官方 token-meter :422-425 同义）。
        // 语义：重试的那次是真实发生的消耗，两条 usage 都要计入总额；
        // 关槽只是让「重试后的结算」不再覆盖「重试前的结算」。没有重试事件时，
        // 同一 turn/step 的重复结算（attempt→message）仍然按替换处理（见 EV_ASSISTANT 分支）。
        if (stats.usageLast?.turn === data.turn && stats.usageLast?.step === data.step) {
          stats.usageLast = null;
        }
        break;
      }
      case EV_ASSISTANT:
      case EV_ATTEMPT: {
        // ── 这一步模型到底在干嘛（从 content 块如实读，不猜）──────────────────
        // 只在 assistant/message 上判：assistant/attempt 在实测里只有一条 finish 记录
        // （见 .probe 的真日志 seq=225：content 是空的，唯一的块是 finish/error），
        // 拿它定性会把「正在生成」误画成别的状态。
        //
        // 判据是**最后一块**而不是「有没有某类块」：一条消息常常是
        // reasoning → text → tool-call 的三段式，模型此刻的状态由**末尾**决定
        // （写完正文直接发工具 = 已经进入调工具阶段；正在吐正文 = replying）。
        // tool-call 结尾时不在这里写 'tool'：紧随其后的 tool/call 事件才带**工具名**，
        // 由那一条覆盖 —— 否则会先闪一下没有名字的「调用工具」再跳到具体名字。
        if (event.type === EV_ASSISTANT) {
          const blocks = Array.isArray(data.message?.content) ? data.message.content : [];
          const last = blocks.length === 0 ? undefined : blocks[blocks.length - 1];
          const kind = last?.type === 'reasoning' ? 'thinking'
            : last?.type === 'text' ? 'replying' : undefined;
          if (kind === 'thinking') touchActivity(stats, 'thinking', event.time);
          else if (kind === 'replying') touchActivity(stats, 'replying', event.time);
        }
        const usage = usageOf(event);
        if (usage === undefined) break;
        // 「provider 报没报缓存桶」只看**键在不在**，不看值（见 emptyStats.cacheKeySeen）。
        // 用 hasOwnProperty 而不是 `!== undefined`：有些线路会显式给 null，那也算报了。
        if (Object.prototype.hasOwnProperty.call(usage, 'cacheReadTokens')
          || Object.prototype.hasOwnProperty.call(usage, 'cacheWriteTokens')) {
          stats.cacheKeySeen = true;
        }
        const buckets = bucketsOf(usage);
        const turn = Number.isFinite(data.turn) ? data.turn : undefined;
        const step = Number.isFinite(data.step) ? data.step : undefined;
        const prev = stats.usageLast !== null && stats.usageLast.turn === turn && stats.usageLast.step === step
          ? stats.usageLast.buckets : undefined;
        for (const key of Object.keys(stats.usage)) {
          stats.usage[key] += buckets[key] - (prev?.[key] ?? 0);
        }
        stats.usageLast = { turn, step, buckets };
        stats.pressureTokens = pressureFrom(buckets);
        // sparkline 的一格（2026-12-07）：**重试会重写同一 turn/step**（上面 usageLast 的
        // 替换语义），所以这里也必须替换末位而不是再 push 一个 —— 否则一次 429 重试
        // 会让同一步在 sparkline 上出现两根柱子，看起来像模型吐了两遍。
        // prev !== undefined 就是「这一步已经记过一格」的判据（与扣账用同一个）。
        if (prev !== undefined) {
          if (stats.recentOut.length > 0) stats.recentOut[stats.recentOut.length - 1] = buckets.outputTokens;
        } else {
          stats.recentOut.push(buckets.outputTokens);
          if (stats.recentOut.length > RECENT_OUT_CAP) stats.recentOut.splice(0, stats.recentOut.length - RECENT_OUT_CAP);
        }
        break;
      }
      case EV_REQUEST_CONTEXT: {
        if (Number.isFinite(data.contextWindow)) stats.contextWindow = data.contextWindow;
        if (typeof data.provider === 'string') stats.provider = data.provider;
        if (typeof data.model === 'string') stats.model = data.model;
        break;
      }
      case EV_MODEL_SELECTION: {
        if (typeof data.provider === 'string') stats.provider = data.provider;
        if (typeof data.model === 'string') stats.model = data.model;
        if (typeof data.reasoningEffort === 'string') stats.effort = data.reasoningEffort;
        break;
      }
      case EV_TODO_WRITE: {
        const todos = Array.isArray(data.todos) ? data.todos : [];
        let done = 0;
        let running = 0;
        for (const todo of todos) {
          if (todo?.status === 'completed') done += 1;
          else if (todo?.status === 'in_progress') running += 1;
        }
        stats.todo = { done, running, total: todos.length };
        break;
      }      case EV_TOOL_CALL: {
        // 记下发起时刻：tool/result 回来时用它算这次调用占了多少时间（tps 的分母要扣掉它）。
        if (typeof data.callId === 'string' && data.callId !== '' && typeof event.time === 'number') {
          stats.openToolCalls.set(data.callId, event.time);
        }
        // 正在跑的工具名（卡片右上角要显示「调用 <名字>」）：与 openToolCalls 同一把钥匙。
        // 名字缺失（旧日志 / 畸形事件）时仍写 activity='tool'：没名字也不该把状态退回「思考中」
        // ——那一格是给用户看「它现在卡在工具上」的，名字只是补充。
        if (typeof data.name === 'string' && data.name !== '' && typeof data.callId === 'string' && data.callId !== '') {
          stats.openToolNames.set(data.callId, data.name);
        }
        touchActivity(stats, 'tool', event.time);
        const args = parseToolArgs(data.arguments);
        // 派活：`spawn_teammate({name})` 也算一次派活（见 SPAWN_TOOLS 的注释）。
        // 放在路径解析**之前**：spawn 参数里没有文件路径，走不到下面的 wrote/read。
        if (SPAWN_TOOLS.has(data.name)) {
          const spawned = typeof args?.name === 'string' ? args.name.trim() : '';
          if (spawned !== '') stats.spawnByName.set(spawned, (stats.spawnByName.get(spawned) ?? 0) + 1);
          break;
        }
        const path = args === undefined ? null
          : normalizePath(args.file_path ?? args.path ?? args.filePath ?? args.notebook_path);
        if (path === null) break;
        if (WRITE_TOOLS.has(data.name)) stats.wrote.add(path);
        else if (READ_TOOLS.has(data.name)) stats.read.add(path);
        break;
      }
      case EV_TOOL_RESULT: {
        // 工具调用结束：把 [发起, 结束] 并进 toolIntervals（合并重叠，见 emptyStats 的注释）。
        const callId = data?.message?.toolCallId;
        if (typeof callId !== 'string' || callId === '') break;
        // 名字表与间隔表**分开收**：即便这条 result 找不到对应发起时刻（畸形/截断日志），
        // 也该把名字清掉，否则卡片会一直挂着一个早就跑完的工具名。
        stats.openToolNames.delete(callId);
        // 工具回来了 = 模型拿到结果、接着往下想。**并行**场景下还有别的工具在跑，
        // 所以这里不能一律写 thinking：只要还有没回来的调用，就仍然是 tool。
        // （实测 Lead 一次能并发发 3 个 tool/call，见 .probe/seq.cjs 的 seq=27-33。）
        if (stats.openToolCalls.size - 1 > 0) {
          touchActivity(stats, 'tool', event.time);
        } else {
          touchActivity(stats, 'thinking', event.time);
        }
        const started = stats.openToolCalls.get(callId);
        if (started === undefined) break;
        stats.openToolCalls.delete(callId);
        if (typeof event.time !== 'number' || !Number.isFinite(event.time) || event.time < started) break;
        addToolInterval(stats, started, event.time);
        break;
      }
      case EV_STEP_START: {
        // 每一步都是一次新的模型请求 —— 模型正要开始想。回合开头（turn/start 之后
        // 还没吐任何东西）也落在这里，两者都是「在想」。
        touchActivity(stats, 'thinking', event.time);
        break;
      }
      case EV_RETRY: {
        // 上游失败后的退避重试（实测 zcode 的 RATE_LIMIT：429 连着重试 5 次）。
        // 这跟「在想」是两件不同的事：模型根本没在跑，它在等退避窗口。
        // 用户看到卡片一直「思考中」却什么都不出，会以为是卡死了 —— 必须如实说「重试中」。
        const code = typeof data?.failure?.code === 'string' ? data.failure.code : ''
        stats.retryCode = code === '' ? undefined : code
        touchActivity(stats, 'retry', event.time)
        break;
      }
      case EV_COMPACTION_START: {
        // 上下文压缩：这一步模型同样没有在生成（宿主在折历史），单独一档才对得上事实。
        touchActivity(stats, 'compaction', event.time)
        break;
      }
      case EV_TURN_START: {
        if (Number.isFinite(data.turn) && typeof event.time === 'number') {
          stats.openTurns.set(data.turn, event.time);
        }
        // 回合开了头 = 模型正在准备（第一次 step/start 之前也会有几百毫秒的空窗，
        // 不写这一条，卡片在那段时间会显示空的而不是「思考中」）。
        touchActivity(stats, 'thinking', event.time);
        stats.retryCode = undefined;
        // TODO 属于**当前这一轮**：新一轮开始时清空上一轮留下的清单。
        //
        // 为什么必须清（用户 2026-10-08 报的问题）：Lead 给队员发第二条团队消息 → 队员开 turn 2，
        // 而 turn 2 里**没有** todo/write。真实数据（session-0000100c 的 builder-copyid）：
        // turn 1 在 seq=520 结束、turn 2 在 seq=523 开始，最后一次 todo/write 在 seq=514（4/0/4）。
        // 不清的话，第二轮画布上仍显示第一轮的 4/0/4 —— 用户看到的就是「明明这轮没列 TODO，
        // 却还挂着上一轮的」。清空后语义是「这一轮还没写 TODO」，与事实一致；
        // 这一轮真写了 todo/write 就立刻填回来（单轮会话完全不受影响：turn/start 在 todo/write 之前）。
        stats.todo = { done: 0, running: 0, total: 0 };
        break;
      }
      case EV_TURN_END: {
        if (Number.isFinite(data.turn)) {
          const start = stats.openTurns.get(data.turn);
          if (start !== undefined && typeof event.time === 'number') {
            stats.runtimeMs += Math.max(0, event.time - start);
            stats.openTurns.delete(data.turn);
          }
        }
        stats.lastTurnEndReason = data?.reason?.kind;
        // ⚠️ 每轮**都要重算**这三兄弟：只在该轮有 error 时才写的话，
        // 下一轮正常收尾后上一轮的错误正文会一直挂着（画布与浮窗都读它）。
        stats.lastTurnErrorMessage = typeof data?.reason?.error?.message === 'string'
          ? data.reason.error.message : undefined;
        stats.lastTurnErrorCode = typeof data?.reason?.error?.code === 'string'
          ? data.reason.error.code : undefined;
        // 回合收尾 = 没有「正在进行的事」了。**必须清**：不清的话下一轮开始前
        // 卡片会一直停在上一轮最后那个动作上（典型：「调用 wait_agent」挂一整晚，
        // 而它其实早就返回、整轮也已经结束了）。这是「状态角标撒谎」最贵的一种。
        //
        // ⚠️ 只清 activity 三件套，**不动** openToolCalls / openToolNames：
        //   * 那两张表是 tps 分母（openToolCalls）与工具名的原料，属于**账本**不是状态快照，
        //     这里顺手清掉会让「回合末尾那次工具调用的时长」凭空消失（口径会漂）；
        //   * 而且它们只影响 activity==='tool' 时的显示，而 activity 已经清空 → 看不出来。
        stats.activity = undefined;
        stats.activitySince = undefined;
        stats.retryCode = undefined;
        break;
      }
      case EV_TEAM_MEMBER: {
        const member = data.member;
        if (member !== undefined && typeof member.id === 'string' && typeof member.name === 'string') {
          stats.memberNames.set(member.id, member.name);
        }
        break;
      }
      case EV_TEAM_MESSAGE_QUEUED: {
        const message = data.message;
        if (message === undefined) break;
        const targetId = typeof message.targetId === 'string' ? message.targetId : '';
        const senderName = typeof message.senderName === 'string' ? message.senderName : '';
        // messageId → 发件人：delivered 事件是**扁平形状**（只有 messageId/targetId，没有 message 包装，
        // 实测 dsh-experimental-agent-team/lib/index.js:958-962），靠这张表回连是谁发的。
        if (typeof message.id === 'string' && message.id !== '') {
          stats.msgSender.set(message.id, { senderName, targetId });
        }
        accountMessage(stats, senderName, targetId, false);
        break;
      }
      case EV_TEAM_MESSAGE_DELIVERED: {
        // 扁平：{version, teamId, messageId, targetId}。发件人从 queued 时记的表里取。
        const messageId = typeof data.messageId === 'string' ? data.messageId : '';
        const targetId = typeof data.targetId === 'string' ? data.targetId : '';
        const sender = stats.msgSender.get(messageId);
        const senderName = sender === undefined ? '' : sender.senderName;
        accountMessage(stats, senderName, targetId, true);
        break;
      }
      case EV_USER_MESSAGE: {
        // ── 从**落盘的汇报正文**重建报告账（2026-12-07）────────────────────────
        // 只认 source.kind === 'agent-message'：那是队员的话投递到 Lead 会话后的形状
        // （实测全库 417 条，两种信封形状穷尽命中，见 stripRelayEnvelope 的注释）。
        // 为什么必须在这里折、而不是对账时再扫日志：collectGraph 每 1.2~5 秒一轮，
        // 扫日志是整份解压级别的成本；而 foldEvents 本来就一轮只折**增量**事件。
        if (data.source?.kind !== 'agent-message') break;
        const relay = stripRelayEnvelope(textOfBlocks(data.content, { skipImages: true }));
        if (relay.body === '') break;
        const parsed = parseLogReport(relay.body);
        if (parsed === undefined) break;
        // 名字以**信封上的发件人**为准（body 里的名字是队员自己写的，可能手抖写错）。
        const name = relay.name !== '' ? relay.name : parsed.name;
        stats.logReports.push({
          source: 'log',
          name,
          status: parsed.status,
          ...(parsed.taskId === undefined ? {} : { taskId: parsed.taskId }),
          summary: parsed.summary,
          at: typeof event.time === 'number' ? new Date(event.time).toISOString() : '',
          // 日志里**没有**投递结果（delivered 是插件自己投递时才知道的），
          // 所以这里是 undefined 而不是 false —— 别把「不知道」画成「未投递」。
          delivered: void 0,
        });
        if (stats.logReports.length > LOG_REPORTS_CAP) {
          stats.logReports.splice(0, stats.logReports.length - LOG_REPORTS_CAP);
        }
        break;
      }
      default:
        break;
    }
  }
  return stats;
}

/**
 * assistant 结算里的 usage：优先 data.usage，退回流末的 usage chunk。
 *
 * ⚠️ 官方流记录的形状是**两层**：`{type:'chunk', chunk:{type:'usage', usage:{...}}}`
 * （dsh-llm/lib/types/assistant-stream.js:304-311），usage 嵌在 `record.chunk.usage` 里。
 * 只判 `record.type === 'usage'` / `record.usage` 两种扁平形状时**永远匹配不上** → 兜底恒为
 * undefined（审查实测：全库 8 条带 usage 的 assistant/attempt 里，1 条是真数且没有对应的
 * assistant/message，于是那个会话少算 17374 input token）。所以三种形状都要认。
 * @param {object} event - assistant/message 或 assistant/attempt 事件。
 * @returns {object|undefined} usage 对象。
 */
function usageOf(event) {
  if (event.data?.usage !== undefined) return event.data.usage;
  const stream = event.data?.stream;
  if (!Array.isArray(stream)) return undefined;
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const record = stream[i];
    if (record === null || record === undefined) continue;
    // ① 官方两层形状：{type:'chunk', chunk:{type:'usage', usage}}
    if (record.chunk?.type === 'usage' && record.chunk.usage !== undefined) return record.chunk.usage;
    // ② 扁平形状（防御：将来官方若拍平）
    if (record.type === 'usage' && record.usage !== undefined) return record.usage;
    // ③ 更宽松的兜底：任何带 usage 字段的记录
    if (record.usage !== undefined && typeof record.usage === 'object') return record.usage;
    if (record.chunk?.usage !== undefined && typeof record.chunk.usage === 'object') return record.chunk.usage;
  }
  return undefined;
}

/** tool/call.arguments 可能是字符串或对象；坏 JSON 返回 undefined（跳过，不猜）。 */
function parseToolArgs(raw) {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从一份完整事件数组建会话统计（单测与冷启动用）。
 * @param {Array} events
 * @returns {object} stats
 */
export function foldSession(events) {
  return foldEvents(emptyStats(), events);
}

/**
 * 「这个会话此刻还活着」的判定窗口。
 *
 * 为什么用窗口而不是一个恒真的标志：活体统计是**缓存**的（cacheBySession），
 * 队员的活体 agent 消失后那条缓存不会被立刻替换（statsForSession 的活体分支优先早返回）。
 * 若把「活着」写成永久标志，一个已经死掉的会话会带着未闭合 turn 无限增长运行时长（假数据）。
 * 窗口取 60s：客户端轮询 1.2~5s，活着的会话每轮都会刷新它；死了的会话最多多算 60s 就停。
 */
const LIVE_WINDOW_MS = 60000;

/**
 * 会话的**有效运行时长**：已闭合 turn 的累计 + 仍未闭合 turn 的已耗时。
 *
 * 为什么必须有它（用户 2026-10-08 报的 #4：卡片上运行时间/TPS 显示「—」）：
 * `runtimeMs` 只在 `turn/end` 结算，而真实会话经常没有 turn/end ——
 * 额度耗尽、用户中断、宿主被杀，turn 就永远挂着，于是 runtimeMs 保持 0，
 * 卡片与浮窗都显示「— —」，可它明明已经跑了几十分钟（用户截图里的 lead 就是这样）。
 *
 * 为什么在**读取时**算而不是在折叠时写回：活体路径是**每轮增量折叠**的，
 * 若在折叠时把「未闭合 turn 的已耗时」写进 runtimeMs，下一轮会再算一次 → 重复计数。
 * 读取时现算，永远只算一次，且随时间自然增长。
 *
 * ⚠️ 基准时刻的选择（2026-10-12 修「运行时长不实时」）：
 *   * 会话**活着**（传了 now）→ 用**现在**当基准。旧实现一律用「最后一条事件时间」，
 *     于是只有新事件到达时数字才跳一下 —— 长思考 / 长工具调用期间纹丝不动，
 *     用户看到的就是「运行时间不实时」「一直 0 秒」。
 *   * 会话已死（不传 now）→ 只能用最后一条事件时间：用 now 会把「会话停了多久」
 *     也算成运行时长（宿主重启后的历史队员会集体虚增）。
 * @param {object} stats - 折叠统计。
 * @param {number} [now] - 当前时刻（**仅当该会话此刻确有活体 agent** 时传）。
 * @returns {number} 毫秒。
 */
export function effectiveRuntimeMs(stats, now) {
  let ms = Number.isFinite(stats?.runtimeMs) ? stats.runtimeMs : 0;
  const last = Number.isFinite(stats?.lastTime) ? stats.lastTime : undefined;
  const reference = Number.isFinite(now) ? Math.max(now, last ?? now) : last;
  if (reference !== undefined && stats?.openTurns !== undefined) {
    for (const [, start] of stats.openTurns) {
      if (Number.isFinite(start)) ms += Math.max(0, reference - start);
    }
  }
  return ms;
}

/**
 * 该会话**此刻**是否活着（用于把运行时长按墙钟推进）。
 * 判据：statsForSession 在拿到活体 session 的那一轮盖的 `liveAt` 时间戳，
 * 且距今不超过 LIVE_WINDOW_MS（死了的会话停止续期，最多多算一个窗口）。
 * @param {object} stats - 折叠统计。
 * @returns {number|undefined} 活着返回当前时刻，否则 undefined（回落到最后事件时间）。
 */
function liveNowOf(stats) {
  const stamped = Number(stats?.liveAt);
  if (!Number.isFinite(stamped)) return undefined;
  const now = Date.now();
  return now - stamped <= LIVE_WINDOW_MS ? now : undefined;
}

/**
 * 「此刻在做的事」的**对外**取值：死会话的残留动作一律抹掉。
 *
 * 为什么需要这一步（不是多余的判断）：持久快照是**会话死掉那一刻**的折叠结果，
 * 里面很可能还留着 activity='tool'（队员被宿主回收时它的 tool/result 还没落盘）。
 * 那张卡片会一直显示「调用 pwsh」——用户看到的是一个永远不停的动作，而会话早已结束。
 * 判据与会话死活同源（liveNowOf）：活体路径每轮续 liveAt，死会话停续、60 秒窗口过期。
 * 所以「还活着」才认 activity，否则一律 undefined（进度角标消失，状态点如实转灰/绿/红）。
 *
 * @param stats - emptyStats() 形状。
 * @returns {string|undefined} thinking / replying / tool / retry / compaction；无则 undefined。
 */
export function activityOf(stats) {
  if (stats === undefined || stats === null) return undefined;
  const kind = stats.activity;
  if (typeof kind !== 'string' || kind === '') return undefined;
  // 活体会话（本轮读到过事件 → liveAt 由 statsForSession 续期）才认这个动作。
  // liveNowOf 返回 undefined 表示「已经不在窗口里」，也就是这个会话此刻没有活体 agent。
  if (liveNowOf(stats) === undefined) return undefined;
  return kind;
}

/**
 * activity==='tool' 时正在跑的工具名。并行多个时取**最后一个发起的**
 * （Map 保持插入顺序；最后发起的就是用户最可能关心的那个新动作）。
 * 没有任何未闭合的工具调用时返回 undefined（tool/call 与 tool/result 一一配对）。
 * @param stats - emptyStats() 形状。
 * @returns {string|undefined}
 */
export function activityToolOf(stats) {
  if (activityOf(stats) !== 'tool') return undefined;
  const names = stats.openToolNames;
  if (!(names instanceof Map) || names.size === 0) return undefined;
  const ids = [...names.keys()];
  const last = names.get(ids[ids.length - 1]);
  return typeof last === 'string' && last !== '' ? last : undefined;
}

/**
 * 把一段可能带换行/制表/连续空格的文本压成**一行**（任务标题、报告摘要都是这样上墙的）。
 *
 * 为什么要压：任务 subject/description 是人写的多行 markdown，直接塞进单行标题会被
 * CSS 的 ellipsis 截成「前半句 …」而把握手换行处之后的全部内容吃掉；压成一行后
 * 省略号出现在**真正超长**的位置，读起来才是同一句话被截断。
 * @param {unknown} text - 任意值（非字符串按 String() 处理）。
 * @returns {string} 压平后的文本（首尾空白已去掉）。
 */
export function flatText(text) {
  return String(text).replace(/\s+/gu, ' ').trim();
}

/** 节点悬停提示里最多列几条任务（再多就该去 DSH 自己的「共享任务」面板看了）。 */
export const TASK_TIP_LIMIT = 4;

/**
 * 某个成员在**共享任务板**上的条目，渲染成一句悬停提示（纯函数，可单测）。
 *
 * 为什么放在服务端算、客户端只画（2026-10-14）：
 *   * 归属判据只有一处真值 —— 官方任务视图的 `ownerName`（task-view.js 把 ownerId 翻成名字，
 *     Lead 自己的条目翻成 'lead'），客户端再算一遍就会与服务端口径分叉；
 *   * 浏览器半是独立 bundle，**不 import 本模块**，所以逻辑必须留在这一侧，客户端只读 `node.taskTip`。
 *
 * 为什么不进浮窗：用户 2026-10-08 明确要求点击卡片后只保留「指标 + 对话窗口」两块
 * （原话记在 lib/client.js 的 wsOpenDrawer 注释里），所以这条信息走**悬停 tooltip**，零布局成本。
 *
 * @param tasks - listTasks 的任务视图（含 ownerName/status/revision/subject）。
 * @param name - 节点名字（Lead 用 'lead'，与官方 ownerName 同口径）。
 * @param limit - 最多列几条。
 * @returns {total:number, rows:Array, omitted:number}；名下没有未删除条目时 total=0、rows 为空。
 */
export function taskTipOf(tasks, name, limit = TASK_TIP_LIMIT) {
  if (typeof name !== 'string' || name === '') return { total: 0, rows: [], omitted: 0 };
  const list = Array.isArray(tasks) ? tasks : [];
  const mine = list.filter((task) => task !== null && typeof task === 'object'
    && task.ownerName === name && task.status !== 'deleted');
  return tasksOf(mine, limit);
}

/**
 * 某个成员名下条目的**结构化**清单（服务端只做归属与裁剪，不拼句子）。
 *
 * 2026-10-14 从「服务端拼好一整句中文」改在这里断开：拼句子等于把语言焊死在宿主半，
 * 而**知道界面语言的只有浏览器**（dsh-client-locale 的 active）。所以这里发事实
 * （id / status / revision / subject + 被折掉的条数），句子由客户端按当前语言拼
 * （lib/client.js 的 wsTaskTip）。同一个理由也用在折叠工具组与回合结局上。
 * @param {Array} mine - 已按 ownerName 过滤过的条目。
 * @param {number} limit - 最多带几条。
 * @returns {Array} {name, total, rows, omitted}；名下没有条目时 rows 为空、total 为 0。
 */
function tasksOf(mine, limit) {
  const cap = Number.isSafeInteger(limit) && limit > 0 ? limit : TASK_TIP_LIMIT;
  const rows = mine.slice(0, cap).map((task) => ({
    id: flatText(task.id),
    status: flatText(task.status),
    revision: task.revision,
    ...(typeof task.subject === 'string' && task.subject !== ''
      ? { subject: flatText(task.subject).slice(0, 40) } : {}),
  }));
  return { total: mine.length, rows, omitted: Math.max(0, mine.length - rows.length) };
}

/**
 * 插件记录（report_result 的产物，runtime.recentReports().items）与官方任务板的
 * **双向对账**（2026-11-07 T10，28a4187 两账合一地基的对账面）。
 *
 * 为什么必须有它：reportBoardFollowUps（lib/tools.js）只在**队员交报告那一刻**提示一次
 * 「你还欠 team_task_update」——它把账记在了队员的工具回执里，Lead 与看板上看不见。
 * 现场另一面（session-00001000）是反方向：任务板 4 条从创建到会话结束一直 pending、
 * 7 份报告躺在插件记录里，两套口径零引用。这里把两个方向一次算齐：
 *
 *   * evidence（板 ← 账）：每条任务最近被哪些报告绑定过（taskId 对账）——
 *     「这条任务交付得怎么样」看任务就能答，不用去翻会话；
 *   * gaps（账 → 板的欠账清单）：
 *       - noEvidence  任务 completed 但**没有任何 completed 报告**绑它（无证据完成，
 *         正是账本 T10 记的「board complete 无证据报告」；reopen 后再 complete 会被重新算账）；
 *       - openClaim   有 completed 报告绑着、任务却还挂在 in_progress（欠 team_task_update
 *         complete——followUps 提示过的那笔账，这次在看板上也可见）；
 *       - orphanReport 报告绑的 taskId 在任务板上查无此条（拼错或从未存在；
 *         任务**已删除**不算——报告还在记录里可查，按 deleted 状态如实展示即可）；
 *       - unresolvedOpen 任务 completed 但绑定的报告带 unresolved 非空（P2-K 第一步：
 *         队员自己承认的未决项在"完成"时被吞——审查段丢失的直接证据）。
 *
 * 纯函数（同 taskTipOf 的理由：归属与状态判据只有一处真值，服务端算事实、
 * 客户端按界面语言拼句子）。任何输入畸形都退化成「没账可对」，绝不抛错——
 * 它挂在 team-graph 每 1.2~5 秒一轮的轮询路径上。
 *
 * @param tasks - listTasks 的任务视图（id/status/revision/ownerName/subject）。
 * @param reports - recentReports().items（at/name/taskId/status/delivered/summary）。
 * @returns {{evidenceById: Map<string, {count:number, last:{at,name,status,delivered,summary}|undefined}>,
 *            gaps: Array<{kind,taskId,name?,at?,ownerName?,revision?}>}}
 */
export function reconcileTasks(tasks, reports) {
  const list = Array.isArray(tasks) ? tasks : [];
  const items = Array.isArray(reports) ? reports : [];
  const byId = new Map();
  for (const task of list) {
    if (task === null || typeof task !== 'object' || task.id === undefined || task.id === null) continue;
    byId.set(String(task.id), task);
  }
  /** 报告按 taskId 归堆；只认报告里真的带坐标的（undefined = 未绑定，两账无涉）。 */
  const reportsByTask = new Map();
  for (const report of items) {
    if (report === null || typeof report !== 'object') continue;
    if (typeof report.taskId !== 'string' || report.taskId === '') continue;
    if (!reportsByTask.has(report.taskId)) reportsByTask.set(report.taskId, []);
    reportsByTask.get(report.taskId).push(report);
  }
  const evidenceById = new Map();
  for (const [taskId, bound] of reportsByTask) {
    // 时间正序落账（recordReport push 顺序），「最近一份」取末位。
    const last = bound[bound.length - 1];
    // 两份来源各记一个计数（2026-12-07）：账本（进程内存）与日志（会话落盘）。
    // 用户截图那次就是「账本 0 条 / 日志 8 条」—— 只报一个总数会让人分不清
    // 「真的没交」和「交过但账本被重启清空了」。
    let ledgerCount = 0;
    let logCount = 0;
    for (const report of bound) {
      if (report.source === 'log') logCount += 1; else ledgerCount += 1;
    }
    evidenceById.set(taskId, {
      count: bound.length,
      sources: { ledger: ledgerCount, log: logCount },
      last: {
        at: typeof last.at === 'string' ? last.at : '',
        name: typeof last.name === 'string' ? last.name : '',
        status: typeof last.status === 'string' ? last.status : '',
        /**
         * 投递结果**三态**（2026-12-07 修）：true 已投递 / false 投递失败 / undefined 不知道。
         *
         * ⚠️ 这里原来写的是 `last.delivered === true`，把 undefined 压成 false。
         * 账本条目在「刚落账、还没投完」时 delivered 本来就是 undefined，压成 false 已经不对；
         * 而这一轮加入了**日志重建**的报告（它们的 delivered 恒为 undefined，因为投递结果
         * 只有插件自己知道），于是每一份日志重建的报告都会被画成「（未投递到 Lead）」——
         * 一个纯属虚构的故障。不知道 ≠ 没投递，这条纪律在缓存命中率那边已经写过一次
         * （lib/client.js 的 cacheReported），这里是同一个错误的第二个现场。
         */
        delivered: typeof last.delivered === 'boolean' ? last.delivered : undefined,
        summary: typeof last.summary === 'string' ? last.summary : '',
        /** 'ledger' | 'log' —— 这一份证据是从哪儿读回来的（客户端据此加一句说明）。 */
        source: last.source === 'log' ? 'log' : 'ledger',
      },
    });
  }
  const gaps = [];
  /**
   * 「不适用」清单（2026-12-07，用户截图「有欠账」的第二个根因）。
   *
   * 为什么单开一个数组而不是塞进 gaps：这些条目**根本不是缺口**。
   * `report_result` 是**队员专用**工具 —— Lead 的工具目录里没有它
   * （lib/tools.js:3687：memberOnly = new Set([REPORT_TOOL_NAME, ASK_LEAD_TOOL_NAME])；
   * 队员名单见 lib/roster.js:1228-1055 的 MEMBER_TEAM_TOOL_NAMES）。
   * 所以「任务归 Lead 且 completed 却没有 completed 报告」在**架构上必然成立**，
   * 把它标成「有欠账」等于因为一个人没有某样他本来就不该有的东西而指控他。
   *
   * 不能直接静默丢掉：用户会问「那这条为什么没有证据」。所以单独带出来，
   * 客户端用**中性灰**标记 + 一句说明（「Lead 不提交 report_result」），
   * 与琥珀色的真缺口在视觉与措辞上都分开。
   */
  const notApplicable = [];
  for (const task of list) {
    if (task === null || typeof task !== 'object' || task.id === undefined || task.id === null) continue;
    const taskId = String(task.id);
    const bound = reportsByTask.get(taskId) ?? [];
    const completedProof = bound.some((report) => report?.status === 'completed');
    if (task.status === 'completed' && !completedProof) {
      // Lead 名下：report_result 结构性不存在 → 记「不适用」，不记缺口。
      if (task.ownerName === 'lead') {
        notApplicable.push({
          kind: 'leadNoReport', taskId, ownerName: 'lead', revision: task.revision,
        });
        continue;
      }
      gaps.push({
        kind: 'noEvidence', taskId,
        ...(typeof task.ownerName === 'string' ? { ownerName: task.ownerName } : {}),
        revision: task.revision,
        /**
         * 证据来源的如实说明（2026-12-07）：合并日志重建之后「账本空」不再直接
         * 导致 noEvidence，所以进到这里的条目意味着**账本与日志都查过了**。
         * 带这个字段是为了让前端能如实说「两边都查了，确实没有」，
         * 而不是拿一个含糊的标签掩盖两种成因不同的情况。
         */
        checked: { ledger: true, log: true },
      });
    }
    if (task.status === 'in_progress' && completedProof) {
      const last = bound[bound.length - 1];
      gaps.push({
        kind: 'openClaim', taskId,
        ...(typeof last.name === 'string' ? { name: last.name } : {}),
        ...(typeof last.at === 'string' ? { at: last.at } : {}),
      });
    }
    // P2-K 第一步（2026-11-29）：审查段丢失对账。报告带 unresolved 非空 = 队员自己承认有未决项
    // （Playbook 纪律：unresolved 阻止验收），而任务却 completed —— 审查发现的问题在"完成"时
    // 被吞掉了。这正是提案里说的最严重的一类丢失；两端都结构化，可程序化对账。
    // 口径：任一绑定报告 unresolved 非空即记（completedProof 的反面），每任务一条不堆叠；
    // unresolvedCount 取**最大**那条（最严重的未决数），句子由客户端拼。
    if (task.status === 'completed') {
      const withUnresolved = bound.filter((report) => Array.isArray(report?.unresolved) && report.unresolved.length > 0);
      if (withUnresolved.length > 0) {
        const worst = withUnresolved.reduce((a, b) => (b.unresolved.length > a.unresolved.length ? b : a));
        gaps.push({
          kind: 'unresolvedOpen', taskId,
          unresolvedCount: worst.unresolved.length,
          ...(typeof worst.name === 'string' ? { name: worst.name } : {}),
        });
      }
    }
  }
  // 孤儿报告：报告绑了坐标、板上没有这条（任务 deleted 的证据仍可从 evidenceById 读到，不重复报）。
  for (const [taskId, bound] of reportsByTask) {
    if (byId.has(taskId)) continue;
    const last = bound[bound.length - 1];
    gaps.push({
      kind: 'orphanReport', taskId,
      ...(typeof last.name === 'string' ? { name: last.name } : {}),
      ...(typeof last.at === 'string' ? { at: last.at } : {}),
    });
  }
  return { evidenceById, gaps, notApplicable };
}

/**
 * 把**两条来源**的报告合成一份对账输入（2026-12-07）。
 *
 * 为什么需要合并：`runtime.recentReports()` 是进程内存态（lib/runtime.js:5654 的 REPORTS_CAP
 * 与 :5569 的 recentReports，重启即空、上限 20 条），而队员的报告**实际是落盘的**
 * （以 agent-message 的纯文本正文）。
 * 只看内存那份时，「账本被重启清空」与「队员真的没交」长得一模一样 —— 都是 noEvidence。
 *
 * 去重口径（这条必须写清，否则同一步汇报会被数成两份证据）：
 *   * 账本条目带 `delivered` 这个**只有插件自己知道**的事实，日志条目永远是 undefined；
 *   * 所以同一个 (taskId, name, status) 只要账本里有，就**只留账本那条**；
 *   * 日志里多出来的（账本被清空后重建的那些）才追加。
 * 副作用是「同一份汇报在两处都有时不会重复计数」，不是「谁覆盖谁」。
 * @param {Array} ledger - recentReports().items。
 * @param {Array} logs - stats.logReports（foldEvents 从 agent-message 折出来的）。
 * @returns {Array} 合并后的报告数组（时间升序，reconcileTasks 取末位当「最近一份」）。
 */
export function mergeReportSources(ledger, logs) {
  const led = Array.isArray(ledger) ? ledger : [];
  const ext = Array.isArray(logs) ? logs : [];
  const keyOf = (report) => {
    const taskId = typeof report?.taskId === 'string' ? report.taskId : '';
    const name = typeof report?.name === 'string' ? report.name : '';
    const status = typeof report?.status === 'string' ? report.status : '';
    return taskId + '\u0000' + name + '\u0000' + status;
  };
  const seen = new Set();
  for (const report of led) seen.add(keyOf(report));
  const merged = led.map((report) => ({ ...report, source: 'ledger' }));
  for (const report of ext) {
    if (report === null || typeof report !== 'object') continue;
    const key = keyOf(report);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(report);
  }
  // 时间升序：reconcileTasks 的「最近一份」取末位（原注释逐字：「时间正序落账」）。
  // at 缺失（日志里取不到 event.time 的畸形事件）排在最前，不让它冒充「最新」。
  merged.sort((a, b) => {
    const ta = typeof a?.at === 'string' && a.at !== '' ? Date.parse(a.at) : 0;
    const tb = typeof b?.at === 'string' && b.at !== '' ? Date.parse(b.at) : 0;
    return (Number.isFinite(ta) ? ta : 0) - (Number.isFinite(tb) ? tb : 0);
  });
  return merged;
}

/**
 * 由 Lead + 成员统计构建画布图。纯函数，输入决定输出，便于断言。
 * @param {object} input
 * @param {string} input.leadId - Lead 会话 id。
 * @param {string} input.leadName - 通常 'lead'。
 * @param {Array<{id:string,name:string,role:string,status:string,model?:string,provider?:string,description?:string}>} input.members - listMembers 输出。
 * @param {Map<string,object>} input.statsBySession - sessionId → 折叠统计。
 * @param {Array<object>} input.tasks - listTasks 输出（含 ownerName/blockedBy/status/ready）。
 * @param {((name:string)=>{preset:string|undefined,mode:'ptc'|'native'})|undefined} input.profileOf
 *   队员名 → 档位组合（T12 ① 节点档分段条；undefined = 节点不带 profile 字段）。
 * @returns {{nodes: Array, edges: Array, tasks: Array, totals: object}}
 */
export function buildGraph({ leadId, leadName, members, statsBySession, tasks, profileOf }) {
  const nodes = [];
  const leadStats = statsBySession.get(leadId) ?? emptyStats();

  const nodeOf = (id, name, role, meta) => {
    const s = statsBySession.get(id) ?? emptyStats();
    const totalInput = s.usage.uncachedInputTokens + s.usage.cacheReadTokens + s.usage.cacheWriteTokens;
    const totalTokens = totalInput + s.usage.outputTokens;
    const cacheHit = totalInput > 0 ? s.usage.cacheReadTokens / totalInput : 0;
    /**
     * provider 到底有没有上报「缓存」这两个桶。
     *
     * ⚠️ 为什么必须区分（2026-11-10 用户截图「命中率为 0」+ 真机取证）：
     * 官方 token-meter 的四桶口径是 `cacheReadTokens: usage.cacheReadTokens ?? 0`
     * （装机 dsh-token-meter/lib/types/usage-projection.js 的 bucketsFrom，逐字），
     * 也就是「provider 没报就按 0 算」——**0 既可能是真的没命中，也可能是压根没测量**。
     * 实测 session-00933fdf 整场 257 条 assistant/message，usage 只有
     * `{inputTokens, outputTokens, reasoningTokens}` 三个键，缓存两桶**从未出现**；
     * 于是画布把每一张卡都画成 `0% hit`，看起来像"缓存全废了"，实际是这条线路不报缓存。
     * 现在把「有没有报过」如实告诉前端，由它决定画 `0%` 还是 `—`
     * （与 hasUsage 对 out/cache 的处理同一套哲学：没有测量 ≠ 测到 0）。
     *
     * ⚠️ 2026-12-07 修正：这里原来写的是
     *     `(s.usage.cacheReadTokens ?? 0) > 0 || (s.usage.cacheWriteTokens ?? 0) > 0`
     * —— 它判的是「桶**非零**」，而注释说的是「有没有**报过**」。两件事被混成了一件。
     * 后果（用户截图 scribe-readme 卡片）：这条线路报了 cacheReadTokens 键、这一场真的 0 命中，
     * 于是 cache 与 hit 两格都画成 `—`，看起来像「这条线路不报缓存」，而实际上
     * **它报了，只是没命中** —— 一个真实存在的信息被我们抹掉了。
     *
     * 真机取证（最近 80 个会话逐个会话数 usage 的键）：`trae / deepseek-v4.1-flash` 的
     * **28/28 个会话都带 cacheReadTokens 键**（keyAbsent 全 0），其中 8 个报过非零 ——
     * 说明这条线路支持缓存上报，那 20 个「整场全 0」是**真的没命中**。
     * 而真正的「没测量」是另一种形状：3/60 个会话的 usage 里**完全没有**这两个键。
     *
     * 判据因此改成只看 `cacheKeySeen`（foldEvents 里按 hasOwnProperty 记的），不看值。
     */
    const cacheReported = s.cacheKeySeen === true;
    // 运行时长用**有效值**（含未闭合 turn 的已耗时），否则额度中断/被杀的会话会显示「—」。
    // 活体会话按**墙钟**推进（见 liveNowOf / LIVE_WINDOW_MS）：长思考、长工具调用期间
    // 数字也在走，而不是只在有新事件时跳一格（2026-10-12 用户报「运行时间不实时」）。
    const runtimeMs = effectiveRuntimeMs(s, liveNowOf(s));
    /**
     * 工具占用时长（合并后的总长）：从「输出速度」的分母里扣掉。
     *
     * 用户 2026-10-21 的口径：「tps 应该是 总 token / (对话时长 − 工具调用时长)」。
     * 拿实测核过（session-0000100d，32 轮 / 1132 次工具）：
     *   turn 累计 75,609 秒，工具占 61,165 秒 → 旧口径 5.95 tps，新口径 31.14 tps。
     * 两个数字同屏出现时，用户会以为模型换了档 —— 那正是这个口径错误的代价。
     */
    const busyMs = toolBusyMs(s, liveNowOf(s));
    const generating = Math.max(0, runtimeMs - busyMs);
    const generatingSec = generating / 1000;
    // 0.5 秒门槛保留（原口径）：样本太短时除法会放大成荒谬的数字（1 个 token / 10ms = 100 tps）。
    const tps = generatingSec > 0.5 ? s.usage.outputTokens / generatingSec : 0;
    const contextRatio = s.contextWindow && s.pressureTokens !== undefined
      ? Math.min(1, s.pressureTokens / s.contextWindow) : 0;
    /**
     * 是否**真的**收到过 provider 的 usage。
     *
     * ── 为什么必须有这个标记（2026-10-10 用户报障「卡片看不到基本信息」）────────
     * 用户 `/team` 后中止那一轮，DSH 落盘的 assistant/message 里
     * `data.usage === undefined`，且 `data.stream` 只有 2 条记录
     * （`chunk/block-start(blockType:reasoning)` 与 `reasoning-chunks`）——
     * 一句话：**流被中止，usage chunk 从未产生**（实测 session-00001008 seq=19）。
     *
     * 于是四桶全停在 0，卡片把「**没有测量**」画成了「**测到 0**」：
     * `0 out  0 cache  0% hit` —— 用户看不出这是「没数据」还是「真的没消耗」。
     * 同一个屏幕上的「输出速度」却显示 `—`（client.js 用 `tps > 0 ? ... : '—'`），
     * 两处口径自相矛盾。
     *
     * 修法：把「有没有 usage」如实报给前端，由渲染层对没有测量的字段显示 `—`。
     */
    const hasUsage = s.usageLast !== null
      || totalInput > 0
      || s.usage.outputTokens > 0
      || s.usage.cacheWriteTokens > 0;
    return {
      id,
      name,
      role,
      status: meta?.status ?? (role === 'lead' ? 'active' : 'unknown'),
      model: s.model ?? meta?.model,
      provider: s.provider ?? meta?.provider,
      effort: s.effort,
      description: meta?.description,
      usage: { ...s.usage },
      totalTokens,
      cacheHit,
      /** provider 是否上报过缓存桶（false = 这条线路不报缓存，前端画 '—' 而不是 '0%'）。 */
      cacheReported,
      hasUsage,
      runtimeMs,
      /** 工具调用占用（合并后）。runtimeMs − busyMs = 真正在生成的时长。 */
      toolBusyMs: busyMs,
      /** 生成时长（tps 的分母）。客户端拿它解释 tps 是怎么算出来的。 */
      generatingMs: generating,
      tps,
      contextWindow: s.contextWindow,
      pressureTokens: s.pressureTokens,
      contextRatio,
      todo: { ...s.todo },
      firstTime: s.firstTime,
      lastTime: s.lastTime,
      /** 未闭合的 turn 数（>0 = 会话被打断/仍在跑；浮窗据此如实说明）。 */
      openTurns: s.openTurns?.size ?? 0,
      /**
       * 该成员在共享任务板上的条目（悬停提示文本；'' = 名下没有）。
       * 2026-10-14：任务归属此前在画布上**完全看不出来**（现场 session-00001000：
       * Lead 建了 4 条、派了 7 个队员，两边零引用）。归属在服务端算，客户端只画。
       */
      taskTip: taskTipOf(tasks, name),
      /**
       * 档位组合（T12 ① 节点档分段条）：{preset, mode} —— preset=undefined 表示「跟随 Lead」。
       * 服务端算事实（只有宿主读得到配置，roster.memberProfile 的口径），浏览器只画。
       */
      profile: meta?.profile,
      /**
       * 这名队员的**角色 id**（researcher / builder / …）。
       *
       * 为什么由宿主算：客户端手里没有角色表（它只有配置页返回的那一份，
       * 而工作区是独立打开的覆盖层，不保证配置已经拉过）。与其在浏览器里再抄一份
       * 12 个角色 id（抄了迟早和 roster.js 漂移），不如在这里用 roster 的**同一个**
       * deriveRole 算出来 —— 队员名本来就按 `<role>-<后缀>` 命名，这是它的定义。
       * 用途：卡片标题右侧的角色小字（2026-11-10 修「右侧重复印名字」时引入）。
       */
      roleId: role === 'lead' ? '' : (deriveRole(name) ?? ''),
      /**
       * 最近一次 turn 的结束原因（turn/end 的 reason.kind：completed / max-tokens / error…）。
       * 工作区用它把「撞输出上限罢工」的队员画成醒目状态（2026-10-12 真机：researcher
       * 撞上限后闲置 9 分钟无人察觉）；list_agents 的截断诊断是同一事实的 Lead 侧通道。
       */
      lastTurnEndReason: s.lastTurnEndReason,
      /** 该原因的错误正文/错误码（没有则 undefined；P1-4）。 */
      lastTurnErrorMessage: s.lastTurnErrorMessage,
      lastTurnErrorCode: s.lastTurnErrorCode,
      /**
       * **此刻在做的事**（2026-11-12 用户要求：卡片右上角显示会话状态）。
       *
       * 取值只有 5 个（见 graph.js 的 touchActivity）：
       *   thinking / replying / tool / retry / compaction；回合结束后是 undefined。
       *
       * ⚠️ 为什么是 undefined 而不是 'idle'/'done'：这一格描述的是「正在发生的事」，
       * 「没在做」这件事由 wsStateOf（running/done/failed/idle）负责，两套语义不能混在一格。
       * 客户端拿 undefined 就**不画**角标（空闲卡片的右上角应该是干净的）。
       *
       * 为什么加 activityStale：持久快照里折出来的 activity 可能是**会话死掉前**的那个动作
       * （典型：「调用 pwsh」停在上面一整晚，而会话早就没了）。判据与会话死活同源
       * （liveNowOf：活体路径每轮续 liveAt，死会话停续、窗口 60 秒过期），
       * 所以这里把「已经不再活着」的 activity 直接抹掉 —— 宁可空着，也不挂一个假的「正在调工具」。
       * 留一个布尔位而不是自己判断：抹掉的理由要能解释给用户看（悬停说明用）。
       */
      activity: activityOf(s),
      activitySince: s.activitySince,
      /** 正在跑的工具名（activity==='tool' 时有意义；并行多个时是**最后一个**发起的那个）。 */
      activityTool: activityToolOf(s),
      /** 最近一次 llm/retry 的失败码（activity==='retry' 时有意义）。 */
      activityCode: s.activity === 'retry' ? s.retryCode : undefined,
      /**
       * 这名成员**碰过多少个文件**（读 / 写各一个计数，2026-12-07）。
       *
       * 数据早就在折叠里（`s.wrote` / `s.read` 是两个 Set，见 emptyStats），
       * 而画布此前**一个字节都没读** —— 用户在卡片上完全看不出「这个人到底动没动文件」。
       * 只发**计数**不发清单：清单在承接边上已经有前 3 个样本（`edges[].files`），
       * 卡片上放清单会把 168px 的名义高度撑爆；计数是 O(1) 的一个数字。
       *
       * 口径如实：`wrote` 只认 WRITE_TOOLS（edit / write / search_replace / create_file），
       * `read` 只认 READ_TOOLS（read / read_file / view_file）—— pwsh 里 cat 出来的文件
       * **不算**，因为宿主拿不到那层路径（与 frozen-guard 同一条边界：不拦 pwsh）。
       */
      filesWrote: s.wrote instanceof Set ? s.wrote.size : 0,
      filesRead: s.read instanceof Set ? s.read.size : 0,
      /**
       * 最近 24 步的输出 token 数列（卡片 sparkline，2026-12-07）。
       *
       * 为什么发**数组**而不是让前端自己攒：这是**历史**（已经结算的步），前端只在
       * 轮询里看到「当前」这一帧，攒不出历史；而折叠本来就一步步走过全部 usage。
       * 有界（RECENT_OUT_CAP=24）+ 纯数字，回包增量约 24×5 = 120 字节/节点。
       * 空数组 = 一步都还没结算（前端不画，不画成一条 0 线）。
       */
      recentOut: Array.isArray(s.recentOut) ? [...s.recentOut] : [],
    };
  };

  nodes.push(nodeOf(leadId, leadName, 'lead', { status: 'active' }));
  // 先过滤成「形状完整且不是 Lead」的成员集合：节点、边、memberIds 三处共用同一份，
  // 任何一处各算各的都会画出悬空边（边指向一个不存在的节点）。
  const teammateRows = members.filter((member) => member !== undefined && member !== null
    && typeof member.id === 'string' && member.id !== ''
    && typeof member.name === 'string' && member.name !== ''
    && member.id !== leadId && member.role !== 'lead');
  for (const member of teammateRows) {
    // 节点档分段条（T12 ①）：队员带 profile（预设/呈现档，runtime 按 roster.memberProfile
    // 解析），Lead 不带（它没有角色行，画布上也不画这条分段条）。profileOf 缺省 = undefined。
    nodes.push(nodeOf(member.id, member.name, 'teammate', {
      ...member,
      profile: typeof profileOf === 'function' ? profileOf(member.name) : undefined,
    }));
  }

  // 派活 / 交付边：Lead 会话里的两本账 —— **spawn 派出次数** + **后续 team/message 条数**。
  //
  // ⚠️ 两本账都必须算：实测（2026-10-08，session-0000100c）Lead 用 spawn_teammate 派了 3 个队员，
  // 但 team/message 只有 2 条补充消息。只数 team/message 时 scout-slots 与 verify-copyid 都显示
  // 「Lead 派活 0 条」，而它们明明是 Lead 派的活（用户截图 #3 就是这个）。
  const edges = [];
  const memberIds = new Set(teammateRows.map((m) => m.id));
  const nameById = new Map(teammateRows.map((m) => [m.id, m.name]));
  nameById.set(leadId, leadName);

  for (const id of memberIds) {
    const name = nameById.get(id);
    const row = leadStats.teamMsg.get(id) ?? leadStats.teamMsg.get(`session-${id}`);
    const messaged = row?.dispatched ?? 0;
    const spawned = leadStats.spawnByName.get(name) ?? 0;
    const dispatched = spawned + messaged;
    // 交付判据：Lead 日志里该队员**发给 Lead** 的消息（report_result / ask_lead / send_message）。
    // 团队消息账集中在 Lead 会话，按 senderName 记（见 foldEvents 的 msgFrom）。
    const to = (leadStats.msgFrom.get(name) ?? new Map()).get(normId(leadId));
    const reported = to?.queued ?? 0;
    edges.push({
      from: leadName,
      to: name,
      fromId: leadId,
      toId: id,
      kind: 'dispatch',
      weight: dispatched,
      spawned,
      messaged,
      delivered: reported > 0,
      reported,
    });
  }

  // 承接边：成员两两之间「A 写 ∩ B 读」。
  //
  // ⚠️ 方向必须按**主导信息流**定，不能按遍历顺序定。
  // 用户 2026-10-08 报的 #7：「这个流光的方向问题，应该从右往左的，但是真实流光是从左往右的！」
  // 旧实现把 pair 内**先遇到的那条**当作 from（外层 a、内层 b 的循环顺序），
  // 于是「谁在名单里靠前」决定了流光方向 —— 与真实信息流无关，双向边里约一半会反着播。
  // 现在显式记两个方向的权重（a→b 与 b→a），最后让 **权重大的方向当 from→to**；
  // 权重相同时按名字排序（稳定、可复现，不随名单顺序漂移）。
  const memberStats = [...memberIds].map((id) => ({ id, name: nameById.get(id), s: statsBySession.get(id) ?? emptyStats() }));
  const pairSeen = new Map();
  for (const a of memberStats) {
    for (const b of memberStats) {
      if (a.id === b.id) continue;
      const shared = [];
      for (const f of a.s.wrote) if (b.s.read.has(f)) shared.push(f);
      if (shared.length === 0) continue;
      const key = [a.name, b.name].sort().join('\u0000');
      const existing = pairSeen.get(key);
      if (existing === undefined) {
        const edge = {
          from: a.name, to: b.name, fromId: a.id, toId: b.id,
          kind: 'handoff', weight: shared.length, both: false, files: shared.slice(0, 3),
          // 两个方向的真实权重（决定 from→to 与「双向」标记）。
          fwd: shared.length, bwd: 0,
        };
        pairSeen.set(key, edge);
        edges.push(edge);
      } else {
        // 反向也成立：累加该方向的权重，并保留两个方向的原始计数。
        if (a.name === existing.from && b.name === existing.to) existing.fwd += shared.length;
        else existing.bwd += shared.length;
        existing.both = true;
        existing.weight = existing.fwd + existing.bwd;
        // 样例文件名保持有界（tooltip 只展示前几个；全量会把响应撑大）。
        for (const f of shared) {
          if (existing.files.length >= 3) break;
          if (!existing.files.includes(f)) existing.files.push(f);
        }
      }
    }
  }
  // 定方向：主导方向（权重大的那侧）当 from→to。相同时按名字排序，保证稳定。
  for (const edge of pairSeen.values()) {
    if (edge.bwd > edge.fwd) {
      const from = edge.from; const fromId = edge.fromId;
      edge.from = edge.to; edge.fromId = edge.toId;
      edge.to = from; edge.toId = fromId;
      const t = edge.fwd; edge.fwd = edge.bwd; edge.bwd = t;
    } else if (edge.bwd === edge.fwd && edge.from > edge.to) {
      const from = edge.from; const fromId = edge.fromId;
      edge.from = edge.to; edge.fromId = edge.toId;
      edge.to = from; edge.toId = fromId;
    }
  }

  // 汇总（底栏）：全队累计 token、整体缓存命中、平均 TPS（按有产出的成员）。
  let sumInput = 0;
  let sumCacheRead = 0;
  let sumOutput = 0;
  let sumTokens = 0;
  let sumRuntime = 0;
  let sumBusy = 0;
  let sumGenerating = 0;
  let sumTpsOutput = 0;
  let tpsCount = 0;
  let tpsSum = 0;
  for (const node of nodes) {
    sumInput += node.usage.uncachedInputTokens + node.usage.cacheWriteTokens;
    sumCacheRead += node.usage.cacheReadTokens;
    sumOutput += node.usage.outputTokens;
    sumTokens += node.totalTokens;
    if (node.role === 'teammate') {
      sumRuntime += node.runtimeMs;
      sumBusy += node.toolBusyMs ?? 0;
      sumGenerating += node.generatingMs ?? 0;
      if (node.tps > 0) { tpsSum += node.tps; tpsCount += 1; sumTpsOutput += node.usage.outputTokens; }
    }
  }
  const totalPrompt = sumInput + sumCacheRead;
  const totals = {
    totalTokens: sumTokens,
    cacheHit: totalPrompt > 0 ? sumCacheRead / totalPrompt : 0,
    /** 全队是否有人上报过缓存桶（与 node.cacheReported 同口径）。 */
    cacheReported: nodes.some((node) => node.cacheReported === true),
    // 口径与 node.tps 一致：均值只平均「有产出的成员」，且分母是**生成时长**。
    avgTps: tpsCount > 0 ? tpsSum / tpsCount : 0,
    /** 全队输出速度（token 合计 ÷ 生成时长合计）：与 avgTps 并列，避免「平均的平均」。 */
    tps: sumGenerating > 500 ? sumTpsOutput / (sumGenerating / 1000) : 0,
    runtimeMs: sumRuntime,
    /** 全队工具占用与生成时长（与 node 同口径；底栏据此解释 tps 的分母）。 */
    toolBusyMs: sumBusy,
    generatingMs: sumGenerating,
    members: memberIds.size,
    outputTokens: sumOutput,
    /** 全队**是否**有真实 usage（与 node.hasUsage 同一口径）；false 时底栏显示 `—` 而不是 0。 */
    hasUsage: nodes.some((node) => node.hasUsage === true),
  };

  return { nodes, edges, tasks: tasks ?? [], totals };
}

// ─────────────────────────────────────────────────────────────────────────────
// 活体采集：从 ctx 走到真实 agent / session，增量折叠并缓存
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 每个会话的折叠缓存（sessionId → stats）。只在本进程活着，团队关掉/agent 销毁后
 * 残留条目由 sweep 清掉（见 collectGraph 里的 alive 集合）。
 * 为什么缓存：一次画布刷新要扫 18 个会话、每份几千事件；全量重放会让 API 请求变成秒级。
 * 增量正确性依据：会话日志 append-only 且 seq 连续（INTERFACES.md §0.1 第 29 条），
 * 所以「从 consumedSeq 续读」永远等价于「全量重放」。
 */
const cacheBySession = new Map();

/** 持久读取失败后的冷却时长：冷却期内复用空结果，避免每轮重读大日志；过后自动重试（自愈）。 */
const FAILED_RETRY_MS = 15000;

/**
 * 冷日志快照缓存（sessionId → 已解码事件）。**这是画布流畅度的唯一支点。**
 *
 * 为什么必须有它（2026-11-10 真机取证，用户报「有时候加载要很久、卡片还会加载失败」）：
 *   官方 jsonl 后端 `open(id,'read')` **每次都整份解码**会话日志（实测
 *   dsh-session-persistence-jsonl/lib/index.js:2501 requireStoredLog → :2843 readStableJsonlFile
 *   → :2850 readZstdPrefix，没有任何「只要头部」的捷径），它自己的冷日志 memo 只留
 *   **2 条**（同文件 :2289 COLD_LOG_MEMO_MAX_ENTRIES = 2）。
 *   而一次画布刷新要读 **N 个成员会话**（实测本机团队 12 人）。于是每一个成员都必然
 *   miss 官方那 2 格 memo → 12 次全量解压。实测单个会话成本：
 *     压缩 25 MB → 解压 87.7 MB，15646 个 zstd 帧，612 ms（同步解压，卡住事件循环）。
 *   整队一轮实测 3.0~4.0 s；画布 1.2 s 一轮、浮窗同时也在轮询 → 永远追不上。
 *
 * 为什么缓存「整份事件」而不是「统计结果」：`readConversationTail` 需要正文，
 * `statsForSession` 需要全量折叠，两者读的是同一份日志。共享一份解码快照，
 * 两处都只解压一次（实测浮窗那一轮从 397 ms 降到 0）。
 *
 * 容量有界（LRU，按条目）：一个团队最多几十人，留 64 条足够覆盖在册成员，
 * 又不会把多份大日志长期钉在内存里（单份解码后可达 87 MB，所以条数必须小）。
 */
const COLD_LOG_CACHE_MAX = 64;

/**
 * 冷日志快照的有效期。
 *
 * 为什么不是 1~2 秒（画布的轮询间隔）：一轮采集**本身**就要几秒（12 份日志），
 * TTL 比一轮还短时，每份快照在下一轮开头就已经过期 —— 缓存等于没生效（实测：一轮
 * 解压 12 份，下一轮又解压 12 份，永远 3~4 秒）。缓存的有效期必须长于它的使用周期。
 *
 * 正确性靠的不是这个 TTL，而是两条更强的判据：
 *   ① **活体会话根本不走这条路**（statsForSession 见 session != null 就用事件增量，
 *      并且会 delete 掉该会话的持久快照，见下面 statsForSession 开头）；
 *   ② 死会话的日志**不会再追加**（官方 append-only 且 agent 已销毁），快照本来就该复用。
 * 所以 TTL 只兜「一个会话在本进程里既没有活体、日志又确实变了」这种边角情形
 * （例如另一个 DSH 窗口在写同一份日志）。60 秒足够覆盖一次完整的看画布过程。
 */
const COLD_LOG_TTL_MS = 60000;

/**
 * 一轮采集里同时折叠多少个成员的持久日志。
 *
 * **必须是 1（串行）。** 这一点用真机团队（12 人、129.6 MB 日志）量过：
 * 官方后端 `open()` 每次都整份解码，而它自己的冷日志 memo 只留 **2 条**
 * （dsh-session-persistence-jsonl/lib/index.js:2289 COLD_LOG_MEMO_MAX_ENTRIES = 2）。
 * 并发 4 路时，A/B/C/D 四次 open 会把彼此从 memo 里挤掉 —— 紧接着的 `handle.read()`
 * 再各解压一遍。实测解码次数 **12 → 23**、冷启动 **3967 ms → 7328 ms**，也就是并发
 * 在这里是纯粹的负优化。串行时「open → read」紧邻，memo 必命中，每份日志只解一次。
 *
 * 这个常量留着是为了让上面这条结论可被复现与回归：改它之前先看这段数字。
 */
const STATS_FOLD_CONCURRENCY = 1;

/** sessionId → { value, promise, readAt }（LRU，按插入序淘汰）。 */
const coldLogCache = new Map();

/**
 * 取一份会话日志的快照（header + 完整事件），带 LRU 缓存、TTL 与并发去重。
 *
 * 并发去重不是优化而是成本：`statsForSession` 一轮里被调用两次（先给名册、
 * 再给成员），两次都在同一轮 poll 内 —— 没有 in-flight 复用时同一份日志被同时解压两遍。
 *
 * 这里连 `header` 一起缓存，是因为 `readParentSession`（runtime.js）只需要 header，
 * 而官方 `persistence.open()` **为了给出 header 也要整份解码**（实测 25 MB 日志 = 1205 ms）。
 * 沿 parentSession 上溯时一次要 open 好几层，那条路径的代价全在这一层。
 * @param {object} persistence - ctx.sessionPersistence。
 * @param {string} sessionId - 会话 id。
 * @param {number} [now] - 当前时刻（测试注入用）。
 * @returns {Promise<{events:Array, header:object|undefined, inheritedEventCount:(number|undefined), readAt:number}>}
 *   `readAt` = 这份快照**读盘**的时刻（不是这次调用的时刻）。命中缓存时它是过去的某一刻，
 *   调用方据此算「这份数据有多旧」—— 见 snapshotAgeMsOf。
 */
async function readColdLog(persistence, sessionId, now = Date.now()) {
  const hit = coldLogCache.get(sessionId);
  if (hit !== undefined && now - hit.readAt < COLD_LOG_TTL_MS) {
    // LRU 触碰：最近用过的移到队尾。
    coldLogCache.delete(sessionId);
    coldLogCache.set(sessionId, hit);
    // in-flight 时 value 还没有，等同一次 promise。
    return hit.value !== undefined ? hit.value : hit.promise;
  }
  // 过期条目就地复用（保位次），避免「过期删除 + 重新插入」把 LRU 顺序打乱。
  const entry = { value: undefined, promise: undefined, readAt: now };
  coldLogCache.delete(sessionId);
  coldLogCache.set(sessionId, entry);
  entry.promise = (async () => {
    const handle = await persistence.open(sessionId, 'read', {});
    try {
      const { events } = await handle.read(0, void 0, {});
      const snapshot = {
        events: Array.isArray(events) ? events : [],
        header: handle.header,
        inheritedEventCount: handle.inheritedEventCount,
        readAt: now,
      };
      entry.value = snapshot;
      entry.promise = undefined;
      return snapshot;
    } finally {
      if (typeof handle.close === 'function') await handle.close();
    }
  })();
  try {
    const snapshot = await entry.promise;
    // 容量闸门：淘汰最旧的那条。
    for (const oldest of coldLogCache.keys()) {
      if (coldLogCache.size <= COLD_LOG_CACHE_MAX) break;
      coldLogCache.delete(oldest);
    }
    return snapshot;
  } catch (error) {
    // 失败不缓存（下一轮自愈重试）；失败原因由调用方记 note，不在这里吞。
    coldLogCache.delete(sessionId);
    throw error;
  }
}

/**
 * 只在需要 **header** 时用的轻量入口（沿 parentSession 上溯用，见 runtime.js）。
 * 命中快照就零成本；未命中才付一次解码 —— 与统计/正文共用同一份结果。
 * @param {object} persistence - ctx.sessionPersistence。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<{header:(object|undefined)}|undefined>} 失败返回 undefined。
 */
export async function readSessionHeader(persistence, sessionId) {
  try {
    const snapshot = await readColdLog(persistence, sessionId);
    return { header: snapshot.header };
  } catch {
    return undefined;
  }
}

/**
 * 丢掉某个会话的冷日志快照（只在「必须读到最新一版」的低频路径上调用）。
 *
 * 用在哪：statsForSession 的「可疑缓存重读」与「失败重试」两条分支。
 * 那两条分支的语义就是「上一份结果不作数，再读一次」—— 不作废快照的话
 * 重读会拿到同一份旧事件，冷却形同虚设（selftest 的幻影灰点用例抓的就是这个）。
 * @param {string} sessionId - 会话 id。
 */
function dropColdLog(sessionId) {
  coldLogCache.delete(sessionId);
}

/**
 * 直接取一份会话日志的完整事件（带同一份冷日志快照）。
 *
 * 给 `recoverMemberIds` / `readLiveEvents` 这类**读全量事件**的调用方用：
 * 它们原本各自 `open()+read(0)` 一次，等于每次再从磁盘解压一遍。走这里就与
 * 画布/浮窗共用同一份解码结果（TTL 由 COLD_LOG_TTL_MS 兜住）。
 * @param {object} persistence - sessionPersistence 服务。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<{events:Array, snapshotAgeMs:number}|undefined>} 失败返回 undefined（调用方按原逻辑降级）。
 *   `snapshotAgeMs` = 这份快照距今多久（0 = 刚读盘）。**只对「没有活体 agent 的会话」有意义**：
 *   那条路上数据可能来自 60 秒 TTL 的缓存，而调用方（team-detail / team-questions）
 *   此前没有任何字段能如实说明「你拿到的是 N 秒前的快照」—— 这就是 P1-2 的缺口。
 *   活体路径（session.eventAt）根本不走这里，所以它的年龄恒为 0。
 */
export async function readSessionEvents(persistence, sessionId) {
  try {
    const snapshot = await readColdLog(persistence, sessionId);
    const readAt = Number(snapshot.readAt);
    return {
      events: snapshot.events,
      snapshotAgeMs: Number.isFinite(readAt) ? Math.max(0, Date.now() - readAt) : 0,
    };
  } catch {
    return undefined;
  }
}

/**
 * 测试接缝：清空冷日志快照缓存（selftest 隔离用；生产代码勿调）。
 */
export function resetColdLogCacheForTest() {
  coldLogCache.clear();
}

/**
 * 读一个 session 从 fromSeq 起的新事件；任何缺失都返回空数组（不猜）。
 *
 * ⚠️ **必须从「本会话自己的第一条」开始**（`inheritedEventCount`），不能从 0：
 * fork 出来的队员会话，日志开头是**父会话历史的整段拷贝**（实测：本团队 3 个 fork 成员
 * 各带 884 条继承事件，其中 97 条 assistant/message 就是 Lead 自己的）。
 * 官方 `eventAt(seq)` 是裸数组下标（dsh-session/lib/index.js:1363-1365），**包含继承前缀**；
 * 官方专门给了 `ownEvents()` / `isOwnSeq()`（同文件 :1389-1391 / :1397-1399）来排掉它。
 * 从 0 折的后果（实测）：Lead 的 token/时长/文件读写被同时记到 3 个 fork 队员头上 ——
 * 底栏总 token 多算 40659870（+28.8%）、承接边 32→14（前缀里的 tool/call 伪造了 18 条）、
 * 队员的 wrote/read/todo 全是 Lead 的。
 * @param {object} session - 活体 Session。
 * @param {number} fromSeq - 起点（调用方传的已经是「自己的」seq 空间）。
 * @returns {{events: Array, safeUntil: number}} 事件数组，以及**可以安全推进到的位置**。
 */
function readNewEvents(session, fromSeq) {
  if (session === null || session === undefined) return { events: [], safeUntil: fromSeq };
  if (typeof session.eventAt !== 'function' || typeof session.seq !== 'number') {
    return { events: [], safeUntil: fromSeq };
  }
  const out = [];
  const end = session.seq;
  // safeUntil = 「从 fromSeq 起**连续**都有事件」的边界。
  //
  // ── 为什么不能直接用 end（= session.seq）（2026-10-10 实测的 P1）──────────────
  // `session.seq` 是**会话已分配的序号**，而 `eventAt(seq)` 读的是**已落盘的日志**；
  // 两者在写入过程中会短暂不一致（seq 已推进、事件还没 flush）。三种口径的后果：
  //   * `consumedSeq += events.length`（**旧实现**）：与 seq 空间累积偏差 ⇒
  //     有空洞时游标永久落后 ⇒ 同一批事件被**反复折叠**（token/时长/TODO 重复累加）。
  //   * `consumedSeq = end`：空洞被**永久跳过** ⇒ 后补落盘的事件再也读不到（漏统计）。
  //   * `consumedSeq = safeUntil`（**本实现**）：只推进到「连续读到」的位置，
  //     空洞会被下一轮重新扫到；同时已确认的部分不会重复折叠。
  // 实测模拟（seq 0..9、3/4 缺失）：旧口径第二轮重折 seq 8；=end 口径永远漏掉 3/4。
  let safeUntil = fromSeq;
  for (let seq = fromSeq; seq < end; seq += 1) {
    const event = session.eventAt(seq);
    if (event === undefined) break; // 空洞：停在这里，下一轮从这个 seq 重扫
    out.push(event);
    safeUntil = seq + 1;
  }
  return { events: out, safeUntil };
}

/**
 * 取会话「自己的事件」起点（跳过 fork 继承来的父会话前缀）。
 *
 * 优先用官方的 `inheritedEventCount`（dsh-session/lib/index.js:1389-1399 的 ownEvents/isOwnSeq
 * 就是靠它）；拿不到时**退回到扫描 `subagent/descriptor`**（每个队员会话自己的第一条事件，
 * 实测：18 个成员里 15 个 index 0 就是它、3 个 fork 成员在 index 884）。
 * 两条判据都拿不到 → 返回 0（不猜，保持原行为）。
 * @param {object} session - 活体 Session。
 * @returns {number} 自己的事件起点 seq。
 */
function ownStartSeq(session) {
  if (session === null || session === undefined) return 0;
  const inherited = Number(session.inheritedEventCount);
  if (Number.isFinite(inherited) && inherited > 0) return inherited;
  if (typeof session.eventAt !== 'function' || typeof session.seq !== 'number') return 0;
  // 退回扫描：descriptor 之前的事件都属于父会话。
  const end = Math.min(session.seq, 2000);   // 有界：只扫前 2000 条（实测前缀最长 884）
  for (let seq = 0; seq < end; seq += 1) {
    const event = session.eventAt(seq);
    if (event?.type === 'subagent/descriptor') return seq;
  }
  return 0;
}

/**
 * 从**已经读出来的事件数组**里求「自己的起点」（持久路径用；与 ownStartSeq 同判据）。
 * @param {Array} events - 整份事件（含可能的继承前缀）。
 * @param {number|undefined} inheritedFromHandle - 持久句柄给的 inheritedEventCount。
 * @returns {number} 下标。
 */
function ownStartOfEvents(events, inheritedFromHandle) {
  const inherited = Number(inheritedFromHandle);
  if (Number.isFinite(inherited) && inherited > 0) return inherited;
  const limit = Math.min(events.length, 2000);
  for (let i = 0; i < limit; i += 1) {
    if (events[i]?.type === 'subagent/descriptor') return i;
  }
  return 0;
}

/**
 * 活体优先、持久兜底的折叠（collectGraph 用；persistence 缺省时等同纯活体）。
 *
 * 为什么必须有持久路径：宿主重启后只有 Lead 被 lib/resume.js 装回来，**队员没有活体 agent**。
 * 这时如果只认活体，画布上 18 个队员会全部显示 0 token / 0 时长 —— 那是假的。
 * 判据与官方队员恢复完全同一条路（dsh-experimental-agent-team/lib/index.js:248-260
 * readPersistedSession：persistence.open(id,'read') → handle.read(0) → 切掉 inheritedEventCount
 * 前缀）：会话日志 append-only 且 seq 从 0 连续，所以「整份读一次折一遍」与活体增量折叠等价。
 * 死会话不会再追加事件 → 持久快照折一次就缓存复用；队员被唤醒（活体回归）时丢掉持久快照
 * 重折一遍（一次性成本，发生在唤醒瞬间），避免两种来源的 consumedSeq 混用。
 * @param {string} sessionId - 域服务给的成员 id（裸 uuid；官方 readPersistedSession 同款键）。
 * @param {object|undefined} session - 活体 Session；undefined = 该会话此刻没有活体 agent。
 * @param {object|undefined} persistence - ctx.sessionPersistence（可选 bundle，缺了如实降级）。
 * @param {string[]} notes - 非致命事实的收集处（画布如实显示「读取失败」，不静默）。
 * @param {number} [now] - 当前时刻（测试注入用；缺省 Date.now()）。
 */
export async function statsForSession(sessionId, session, persistence, notes, now = Date.now()) {
  const entry = cacheBySession.get(sessionId);
  if (session !== undefined && session !== null) {
    if (entry !== undefined && entry.persisted === true) cacheBySession.delete(sessionId);
    let live = cacheBySession.get(sessionId);
    if (live === undefined) {
      // 起点 = **本会话自己的第一条**（跳过 fork 继承来的父会话前缀），
      // 否则 Lead 的产出会被记到 fork 队员头上（实测多算 28.8% 的 token）。
      live = { stats: emptyStats(), persisted: false, ownStart: ownStartSeq(session) };
      live.stats.consumedSeq = live.ownStart;
      cacheBySession.set(sessionId, live);
    }
    const { events, safeUntil } = readNewEvents(session, live.stats.consumedSeq);
    if (events.length > 0) {
      foldEvents(live.stats, events);
    }
    // 游标只推进到「连续读到」的位置（见 readNewEvents 的长注释）：
    //   用 events.length 会累积偏差（重复折叠）；用 session.seq 会永久跳过还没落盘的空洞。
    if (safeUntil > live.stats.consumedSeq) live.stats.consumedSeq = safeUntil;
    // 盖「本轮活着」的时间戳：buildGraph 用它决定运行时长是否按墙钟推进（见 liveNowOf）。
    // 每一轮活体读取都要续期，队员的 agent 消失后窗口自然过期。
    live.stats.liveAt = Date.now();
    return live.stats;
  }
  // 失败重试的冷却：既不能永久冻结在 0（自愈），也不能每 1.2 秒重读一份大日志（成本有界）。
  //
  // ⚠️ 「快照里还挂着未闭合 turn」的缓存**不可信**（2026-10-13 真机取证 session-0000100e）：
  // 队员 agent 被宿主回收的瞬间，它的最后一行 turn/end 往往**还没落盘**——
  // researcher 的 turn 2 在 22:42:18 闭合，持久快照却折到 22:42:11 为止，
  // openTurns=1 从此永久冻结（「死会话不再重折」），工作区把它画成灰色，
  // 而官方聊天框里它是绿色「完成」。同一快照里 runtimeMs 用 lastTime 当基准，
  // 所以运行时长看起来正常、唯独 openTurns 说谎 —— 极具迷惑性。
  // 处理：openTurns>0 的持久缓存视为可疑，冷却后重读；重读到 openTurns=0 即自愈
  // 并停止重读。真死在半路的成员（中止/额度断）重读依旧 >0 —— 有 FAILED_RETRY_MS
  // 节流，不会退化成每轮轮询都整读日志的性能事故。
  if (entry !== undefined) {
    if (entry.failedAt === undefined) {
      const suspect = (entry.stats?.openTurns?.size ?? 0) > 0;
      if (!suspect) return entry.stats;
      if (now - (entry.foldedAt ?? 0) < FAILED_RETRY_MS) return entry.stats;
    } else if (now - entry.failedAt < FAILED_RETRY_MS) {
      return entry.stats;
    }
  }
  if (persistence === undefined || persistence === null || typeof persistence.open !== 'function') {
    // ⚠️ **不缓存**这个空结果：sessionPersistence 可能是稍后才就绪的服务（或用户中途启用），
    // 缓存了就会永久停在 0（下一轮 entry !== undefined 直接早返回，再也不会重试）。
    // 每轮重新判断的成本只是一次 typeof，而「能自愈」比省这一次判断重要得多。
    notes.push({ code: 'noLiveAgent', params: { sessionId: String(sessionId) } });
    return emptyStats();
  }
  try {
    // ⚠️ 「可疑缓存」（openTurns>0）与「失败缓存」冷却到期时，**必须先丢掉冷日志快照**。
    // 快照是跨调用复用的（TTL 60 秒），如果不作废，下面读到的还是那份「turn/end 还没落盘」
    // 的旧事件 —— 折叠结果一模一样，冷却就没有任何意义（selftest 的幻影灰点用例正是这样抓到的：
    // 冷却过期后重读了，但读的是同一份缓存，openTurns 仍是 1）。
    // 这两条路径本来就是低频的（真死的成员 / 读失败），重解压一次的代价可接受。
    if (entry !== undefined) dropColdLog(sessionId);
    // 共享冷日志快照（见 readColdLog 的长注释）：画布一轮读 N 个成员，浮窗又同时读同一个
    // 成员的正文 —— 三条路径共用一份解码结果，日志只解压一次。
    const snapshot = await readColdLog(persistence, sessionId);
    if (snapshot === undefined) throw new Error('冷日志快照不可用');
    const all = snapshot.events;
    // 切掉 fork 继承前缀：优先官方 inheritedEventCount，拿不到就扫 subagent/descriptor
    // （与活体路径 ownStartSeq 同一判据，保证两条路径口径一致）。
    const stats = emptyStats();
    const own = all.slice(ownStartOfEvents(all, snapshot.inheritedEventCount));
    foldEvents(stats, own);
    stats.consumedSeq = all.length;
    cacheBySession.set(sessionId, { stats, persisted: true, foldedAt: now });
    return stats;
  } catch (error) {
    // 记录失败时刻并**在冷却期内复用这份空结果**：持久日志可能正被写入/临时锁定，
    // 永久缓存成 0 会让这个队员在整个会话里一直显示 0 token（假数据且永不恢复）；
    // 但每轮都重读一份大日志又是性能事故 —— 所以「失败 → 记时刻 → 冷却 15 秒后重试」。
    notes.push({ code: 'persistReadFailed', params: { sessionId: String(sessionId), message: String(error?.message ?? error) } });
    // 失败同样要作废快照：否则冷却到期后的重试还是走同一份坏数据。
    dropColdLog(sessionId);
    const failed = { stats: emptyStats(), persisted: true, failedAt: now };
    cacheBySession.set(sessionId, failed);
    return failed.stats;
  }
}

/**
 * 测试接缝：清空模块级会话统计缓存（selftest 隔离用；生产代码勿调）。
 */
export function resetStatsCacheForTest() {
  cacheBySession.clear();
}

/**
 * 取 sessionPersistence 服务（可选的官方 bundle）。
 *
 * ⚠️ 必须**先试 ctx.get()**：cordis 里属性访问一个不在本 fiber inject 列表里的服务会抛
 * `cannot get property "x" without inject`，而 `ctx.get(name)` 是官方给的显式逃生口
 * （缺服务返回 undefined 而不是抛错）。写成 `ctx.sessionPersistence ?? ctx.get(...)` 时，
 * 属性访问先抛，整个 `??` 被 try 吞掉 → persistence 恒为 undefined → 持久兜底**从未生效**，
 * 宿主重启后所有队员的统计都会显示成 0（假数据）。实测就是这么坏的。
 * 两步都要试：get 拿不到时仍退回属性访问（不同宿主平面两种都可能有效）。
 * @param {object} ctx - 宿主 ctx。
 * @returns {object|undefined} 服务实例。
 */
function persistenceOf(ctx) {
  if (ctx === undefined || ctx === null) return undefined;
  try {
    if (typeof ctx.get === 'function') {
      const got = ctx.get('sessionPersistence');
      if (got !== undefined && got !== null) return got;
    }
  } catch {
    /* 落到属性访问 */
  }
  try {
    return ctx.sessionPersistence ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * 给任务行补齐官方 `projectTaskView` 会算、但**投影缓存与日志事件里都没有**的派生字段。
 *
 * 为什么需要它（2026-12-20 真机 session-2581ba51 实测）：投影缓存里的任务行只有
 * `id/revision/subject/description/status/ownerId/ownerName/blockedBy/writeScopes` 九个键，
 * **没有** `ready` 与 `writeScopeWarnings`。而前端任务板（lib/client.js:7896 / :7908）
 * 正是按这两个字段画「可开工」与「写域撞车」徽标 —— 缺了它们，历史快照上这两类事实直接消失。
 * 官方口径（asar 内 dsh-agent-team/src/index.ts:46-64）：
 *   * ready = status === 'pending' 且 blockedBy 里每一条都 completed；
 *   * writeScopeWarnings = 与**另一条 in_progress 任务**的写域重叠时给
 *     `write scopes overlap with <id>`。
 * 只在字段缺失时补，已有值原样保留（活体路径的官方视图优先，不覆盖）。
 * @param {Array<object>} rows - 任务行。
 * @returns {Array<object>} 补齐后的任务行（新数组，不改入参）。
 */
function withDerivedTaskFields(rows) {
  const list = (Array.isArray(rows) ? rows : [])
    .filter((task) => task !== null && typeof task === 'object' && typeof task.id === 'string')
    .map((task) => ({ ...task }));
  const statusById = new Map(list.map((task) => [String(task.id), task.status]));
  const active = list.filter((task) => task.status === 'in_progress');
  return list.map((task) => {
    if (typeof task.ready !== 'boolean') {
      const blocked = Array.isArray(task.blockedBy) ? task.blockedBy.map((id) => String(id)) : [];
      task.ready = task.status === 'pending'
        && blocked.every((id) => statusById.get(id) === 'completed');
    }
    if (!Array.isArray(task.writeScopeWarnings)) {
      const mine = Array.isArray(task.writeScopes)
        ? task.writeScopes.filter((item) => typeof item === 'string' && item.trim() !== '')
        : [];
      task.writeScopeWarnings = task.status === 'in_progress' && mine.length > 0
        ? active
          .filter((other) => other.id !== task.id
            && Array.isArray(other.writeScopes)
            && other.writeScopes.some((item) => mine.includes(item)))
          .map((other) => 'write scopes overlap with ' + String(other.id))
        : [];
    }
    return task;
  });
}

/**
 * 从 Lead 会话日志的 `team/task` 事件折出任务板最新快照。
 *
 * 为什么需要这条兜底：官方任务板只认**活体 Lead** —— `agentTeams.listTasks(caller)`
 * 内部走 `ctx.subagents.rootOf(caller)`，而 `rootOf` 的第一句就是
 * `if (ctx.agents.get(caller.id) !== caller) throw UNAUTHORIZED`（asar 内 dsh-subagent
 * 的 rootOf 原文，三份副本一致）。历史快照用的合成 lead（runtime.recoverEndedTeam）不是
 * 活体 Agent，**必然**抛 `subagent tree access requires the exact live caller`。
 * 官方把每次任务变更都 append 成 `team/task` 事件（本会话实测 82 条），
 * 后写覆盖前写就是最新 revision —— 与 tools/taskboard-render.cjs:109-139 的折法一致。
 * @param {Array<object>} events - 会话事件（`readSessionEvents` 的输出）。
 * @returns {Array<object>} 任务行（按首次出现顺序；同 id 取最后一次写入）。
 */
export function tasksFromTeamEvents(events) {
  const byId = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object' || event.type !== 'team/task') continue;
    const task = event.data?.task;
    if (task === null || typeof task !== 'object' || typeof task.id !== 'string' || task.id === '') continue;
    byId.set(task.id, task);
  }
  return withDerivedTaskFields([...byId.values()]);
}

/**
 * 从 Lead 会话日志的 `subagent/catalog` 事件恢复历史队员名单（rc.3 形状）。
 *
 * 为什么需要：rc.3 的成员历史落在 append-only 的 `subagent/catalog` 上（本会话 18 条），
 * 而 `team/member` 事件在 rc.3 已不存在。旧的 roster 兜底只认 `team/member`，于是
 * 团队结束后画布只剩 Lead 一个节点 —— 2026-12-20 真机 session-2581ba51 实测：
 * 投影 `agentTeam.members` 缺省、`team/member` 0 条、`subagent/catalog` 18 条，
 * `collectGraph` 只画出 lead。任务板上的 owner 因此也没有可点的队员节点。
 * 只收有 name 的条目（官方的 append-only 目录里 named 行一直保留）；同一 childId 后写覆盖前写。
 * @param {Array<object>} events - 会话事件。
 * @returns {Array<{id:string,name:string,role:'teammate',status:'inactive'}>} 队员行。
 */
export function membersFromSubagentCatalog(events) {
  const byId = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event === null || typeof event !== 'object' || event.type !== 'subagent/catalog') continue;
    const data = event.data ?? {};
    const id = typeof data.childId === 'string' ? data.childId : '';
    const name = typeof data.name === 'string' ? data.name.trim() : '';
    if (id === '' || name === '') continue;
    byId.set(id, { id, name, role: 'teammate', status: 'inactive' });
  }
  return [...byId.values()];
}

/**
 * 从官方持久投影缓存恢复「已结束团队」的成员与任务。
 *
 * 为什么优先用它：一次调用同时拿到成员 + 任务，零活体依赖，且与官方面板读的是同一份权威投影。
 * 判据（缺一不可，均来自实测）：
 *   * 缓存服务存在（`sessionProjectionCache` 是可选 bundle，拿不到就返回 undefined 走日志兜底）；
 *   * `agentTeam.members.length > 1` —— **不能**用「有 agentTeam 行」当判据：
 *     实测 213 份缓存记录里含 agentTeam 行的有 172 份，而 members 非空的只有 9 份（其余是 lead 自己）。
 * @param ctx - 宿主 ctx。
 * @param {object|undefined} persistence - sessionPersistence（读存储头用）。
 * @param {string} leadId - Lead 会话 id。
 * @returns {Promise<{members:Array, tasks:Array}|undefined>}
 */
async function readProjectedTeam(ctx, persistence, leadId) {
  if (persistence === undefined || persistence === null || typeof persistence.open !== 'function') return undefined;
  let cache;
  try {
    cache = typeof ctx.get === 'function' ? ctx.get('sessionProjectionCache') : ctx.sessionProjectionCache;
  } catch {
    cache = undefined;
  }
  if (cache === undefined || cache === null || typeof cache.cachedSnapshot !== 'function') return undefined;
  let handle;
  try {
    // id 前缀双试：队员目录是裸 uuid、Lead 目录带 session- 前缀（实测）。
    for (const id of [leadId, normId(leadId), `session-${normId(leadId)}`]) {
      if (typeof id !== 'string' || id === '') continue;
      try { handle = await persistence.open(id, 'read', {}); break; } catch { /* 试下一种 */ }
    }
    if (handle === undefined) return undefined;
    // cachedSnapshot 的 meta 参数是**存储头**（不是 session 对象）。
    const team = cache.cachedSnapshot(handle.header, ['agentTeam'])?.values?.agentTeam;
    const members = Array.isArray(team?.members) ? team.members : [];
    const tasks = Array.isArray(team?.tasks) ? team.tasks : [];
    // 判据从「成员 > 1」改成「成员 > 1 **或** 有任务」：
    // 2026-12-20 真机 session-2581ba51 的投影是 { tasks: 非空, members: 缺省 } ——
    // 团队跑完后官方只留下任务账本，成员行被清空。旧判据把 21 条任务一起丢掉，
    // 任务板退化成「0 条 + 读不到任务板：subagent tree access requires the exact live caller」。
    if (members.length <= 1 && tasks.length === 0) return undefined;
    return {
      members: members
        .filter((row) => row !== null && row !== undefined && typeof row.id === 'string' && row.id !== '')
        .filter((row) => row.role !== 'lead')
        .map((row) => ({
          id: row.id,
          name: typeof row.name === 'string' && row.name !== '' ? row.name : String(row.id),
          role: row.role ?? 'teammate',
          status: row.status ?? 'inactive',
          model: row.model,
        })),
      tasks: withDerivedTaskFields(tasks),
    };
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined && typeof handle.close === 'function') {
      try { await handle.close(); } catch { /* 关闭失败不影响结果 */ }
    }
  }
}

/**
 * 采集一个团队的画布图。
 * @param {object} deps
 * @param {object} deps.ctx - 宿主 ctx（取 agents / sessionPersistence）。
 * @param {object} deps.agentTeams - 官方域服务。
 * @param {object} deps.leadAgent - Lead agent。
 * @param {(agent:object)=>boolean} deps.isTeamEnabled - runtime.isEnabled（用于排除非本插件的团队）。
 * @param {string|undefined} deps.clientLabelsHash - 客户端上一轮拿到的标签表指纹；
 *   与当前一致时**省略**表本体（见下面返回处的说明）。undefined = 客户端没有（首轮）。
 * @param {((name:string)=>{preset:string|undefined,mode:'ptc'|'native'})|undefined} deps.profileOf
 *   队员名 → 档位组合（runtime 传 roster.memberProfile 的柯里化；T12 ① 节点档分段条）。
 *   undefined = 调用方没有配置视图（测试/兜底），节点不带 profile，画布就不画那条分段条。
 * @param {((taskId:string)=>string[])|undefined} deps.acceptanceOf
 *   任务 id → 冻结验收文件清单（runtime 传 acceptanceFilesOf 的柯里化）。官方任务视图
 *   **没有**这个键（见下面任务行那段注释），只有本插件的账本里有。
 *   undefined = 调用方没有账本（测试/兜底），任务行就不带 acceptanceFiles。
 * @returns {Promise<{ok:true, graph:object, leadSessionId:string, notes:object[], toolLabelsHash:string, toolLabels?:object} | {ok:false, error:string}>}
 */
export async function collectGraph({ ctx, agentTeams, leadAgent, isTeamEnabled, clientLabelsHash, reports, profileOf, acceptanceOf }) {
  if (leadAgent === undefined || leadAgent === null) {
    return { ok: false, error: '缺少 Lead agent，无法采集团队图' };
  }
  // 域服务可以缺席**仅当**这是「团队已结束」的历史快照（leadAgent.historyOnly）：
  // 那时成员与任务都从持久投影缓存 / Lead 日志恢复，不需要域服务。
  if (agentTeams === undefined && leadAgent.historyOnly !== true) {
    return { ok: false, error: '缺少域服务或 Lead agent，无法采集团队图' };
  }
  const leadId = typeof leadAgent.session?.id === 'string' ? leadAgent.session.id : leadAgent.id;
  if (typeof leadId !== 'string') return { ok: false, error: 'Lead 没有可用的会话 id' };

  let rows;
  const notes = [];
  // ── rc.3 兼容（2026-11-15）──────────────────────────────────────────────────
  // rc.2：agentTeams.listMembers(lead) 同步给 roster 行。
  // rc.3：那个方法已被官方删除（升级指南「ctx.agentTeams 移除…名册…API」），成员改由
  //       ctx.subagents.listDescendants(rootSessionId) 递归给出。listMemberRows 两套都试，
  //       形状统一，下面的折叠逻辑一个字不用改。
  // 注意：onError 与 catch 都往 notes 推 `rosterReadFailed`。两者**互斥**——
  // listMemberRowsShared 内部已经把所有异常吞成 onError（它自己的契约是「永不抛错」），
  // 所以 catch 只在「它本身坏了」这种不可能的情况下走。以前两处都推，
  // selftest 的「同一个 code 不许出现两遍」闸门抓到过一次重复，这里显式只推一条。
  let rosterError;
  try {
    rows = await listMemberRowsShared({
      agentTeams,
      subagents: ctx?.get?.('subagents'),
      lead: leadAgent,
      onError: (message) => { rosterError = message; },
    });
  } catch (error) {
    rows = [];
    rosterError = String(error?.message ?? error);
  }
  if (rosterError !== undefined) notes.push({ code: 'rosterReadFailed', params: { message: rosterError } });

  // ── 团队已结束时的兜底 ─────────────────────────────────────────────────────
  //
  // 为什么需要它（用户 2026-10-08 报的 #5）：「我的额度没有了，对话断了，这很正常，
  // 但是工作区为啥看不了了？」—— 额度耗尽后队员 agent 全部销毁，域服务的成员名单空了
  // （或 listMembers 抛错），于是画布只剩 Lead 一个节点甚至整页报错。
  //
  // 两条恢复来源，**先投影缓存、后日志**：
  //   ① 官方持久投影缓存的 `agentTeam` 视图：一次同时拿到**成员 + 任务**（与官方面板同源）。
  //      判据必须是 `members.length > 1`，不能是「有 agentTeam 行」——
  //      实测 213 份缓存记录里含 agentTeam 行的有 172 份，而 members 非空的只有 9 份。
  //   ② 退回折 Lead 会话日志里的 `team/member` 事件（缓存不可用时）。
  // 画出来的是**历史快照**（notes 里如实说明），不是假装团队还活着。
  // 「这是历史快照」的**结构化**标志（2026-10-14 i18n）：客户端此前靠
  // notes 里有没有「团队可能已结束 / 历史成员」这两串中文来判断（改动前在 lib/client.js 的
  // wsStatusbar 里；2026-10-14 已改成读下面这个布尔位，判据不再依赖文案），
  // 那是把界面文案当协议用 —— 换语言、改标点，快照标记就静默消失。
  let historyRecovered = false;
  const persistence = persistenceOf(ctx);
  const recoveredTeam = rows.length === 0 ? await readProjectedTeam(ctx, persistence, leadId) : undefined;
  // 任务快照先取：投影里有任务但成员行缺失是**正常形态**（团队结束后官方只留任务账本，
  // 2026-12-20 session-2581ba51 实测 members 缺省、tasks 非空）。旧代码把两者绑在一个 if 里，
  // 成员行一空就连任务一起丢，任务板显示 0 条。
  let tasks = withDerivedTaskFields(recoveredTeam?.tasks ?? []);
  if (recoveredTeam !== undefined && recoveredTeam.members.length > 0) {
    rows = recoveredTeam.members;
    historyRecovered = true;
    notes.push({ code: 'recoveredFromProjection', params: {
      count: String(rows.length), tasks: String(tasks.length),
    } });
  } else if (recoveredTeam !== undefined && tasks.length > 0) {
    // 成员名单没有、任务账本还在：如实说明这是「只有任务的历史快照」。
    historyRecovered = true;
    notes.push({ code: 'recoveredTasksFromProjection', params: { tasks: String(tasks.length) } });
  }
  if (rows.length === 0) {
    const leadStatsForRoster = await statsForSession(
      leadId,
      leadAgent.session,
      persistence,
      notes,
    );
    if (leadStatsForRoster.memberNames.size > 0) {
      rows = [...leadStatsForRoster.memberNames.entries()].map(([id, name]) => ({
        id, name, role: 'teammate', status: 'inactive',
      }));
      historyRecovered = true;
      notes.push({ code: 'recoveredFromLog', params: { count: String(rows.length) } });
    } else if (leadAgent.session === undefined) {
      // rc.3 的成员历史在 subagent/catalog（team/member 已不存在）：18 个队员全在这里。
      const snapshot = await readSessionEvents(persistence, leadId);
      const catalogMembers = membersFromSubagentCatalog(snapshot?.events);
      if (catalogMembers.length > 0) {
        rows = catalogMembers;
        historyRecovered = true;
        notes.push({ code: 'recoveredFromCatalog', params: { count: String(rows.length) } });
      } else {
        // 既没有域服务名单、也没有历史成员记录：如实说明，别让用户看一张只有 lead 的图却不知为何。
        notes.push({ code: 'noHistoryRoster', params: {} });
      }
    }
  }

  // 任务板读取：历史快照**绝不能**问域服务（合成 lead 不是活体 Agent，rootOf 必抛
  // UNAUTHORIZED）；活体路径失败时退回 Lead 日志的 team/task 账本。
  if (tasks.length === 0 && leadAgent.historyOnly !== true && agentTeams !== undefined) {
    try {
      tasks = agentTeams.listTasks(leadAgent) ?? [];
    } catch (error) {
      const snapshot = await readSessionEvents(persistence, leadId);
      tasks = tasksFromTeamEvents(snapshot?.events);
      if (tasks.length > 0) {
        notes.push({ code: 'tasksFromLogAfterError', params: {
          count: String(tasks.length), message: String(error?.message ?? error),
        } });
      } else {
        // 日志里也没有：任务板坏了不该让整张图画不出来，如实带着错误继续。
        tasks = [];
        notes.push({ code: 'tasksReadFailed', params: { message: String(error?.message ?? error) } });
      }
    }
  } else if (tasks.length === 0 && leadAgent.historyOnly === true) {
    const snapshot = await readSessionEvents(persistence, leadId);
    tasks = tasksFromTeamEvents(snapshot?.events);
    if (tasks.length > 0) {
      historyRecovered = true;
      notes.push({ code: 'tasksFromLog', params: { count: String(tasks.length) } });
    }
  }

  // 任务行统一补齐**宿主已经算好、但两条来源里只有一条带**的字段（2026-12-07）。
  //
  // ⚠️ 这是两处口径漂移，不是「顺手补一个字段」：
  //   ① 活体路径 `agentTeams.listTasks()` 返回的是官方 `projectTaskView`（asar 内
  //      dsh-agent-team/src/index.ts:46-64，逐字）：它**带** `ready` 与 `writeScopeWarnings`，
  //      **不带** `acceptanceFiles`（官方 createTask/updateTask 不认这个键）；
  //   ② 历史快照路径 `recoveredTeam.tasks` 来自投影缓存的 `agentTeam.tasks`，那是
  //      `buildTeamProjection` 的 `projectTaskView`（同文件 :13229）—— 同样带 ready/writeScopeWarnings，
  //      但仍然没有 acceptanceFiles。
  //   所以 `acceptanceFiles` **两条来源都没有**，只有本插件自己的账本里有
  //   （`runtime.acceptanceFilesOf`，lib/tools.js:3286 的 `team_task_create` 在 complete 分支调用它记账）。
  //   而前端任务板一直在读 `task.acceptanceFiles`（lib/client.js:7980）—— 真机上恒为 undefined，
  //   那一行「验收文件」从来没显示过。**这不是 UI 问题，是回包里根本没有那个键。**
  //   这里把账本里的值并进去（账本没有就整键不出现，前端按「没有就不画」处理）。
  if (typeof acceptanceOf === 'function' && tasks.length > 0) {
    tasks = tasks.map((task) => {
      if (task === null || typeof task !== 'object' || typeof task.id !== 'string') return task;
      const files = acceptanceOf(task.id);
      return files.length > 0 ? { ...task, acceptanceFiles: files } : task;
    });
  }

  const members = [];
  const statsBySession = new Map();
  const alive = new Set([leadId]);
  /** 待折叠统计的成员（先收齐，再按有界并发批处理，见下面那段注释）。 */
  const pendingStats = [];

  const leadStatsForMembers = await statsForSession(leadId, leadAgent.session, persistence, notes);
  statsBySession.set(leadId, leadStatsForMembers);

  for (const row of rows) {
    if (row === undefined || row === null) continue;
    if (row.role === 'lead' || row.id === leadId || normId(row.id) === normId(leadId)) continue;
    // 成员 id 在域服务里是裸 uuid，而 agent 注册表按 agent.id===session.id 查（实测目录/事件里
    // 既有 `session-<uuid>` 也有裸 `<uuid>`），两种键都试，取到的那个才算活体。
    //
    // ⚠️ 必须用 ctx.get 取 agents，不能写 `ctx.agents?.get?.(...)`：
    // cordis 的上下文是 Proxy，属性访问未 inject 的服务会**抛错**
    // （cordis/lib/index.js:673-698：`cannot get property "x" without inject`），
    // 而可选链 `?.` 捕获不了抛错的 getter —— 于是整个 try/catch 静默吞掉，
    // agent 恒为 undefined，18 个成员**永远走持久兜底**（数字仍对，但每轮整读日志）。
    // ctx.get(name) 是官方逃生口：服务缺失返回 undefined 而不是抛错。
    // 两步都要试：get 拿不到时仍退回属性访问（宿主平面不同，两种都可能有效）。
    let registry;
    try {
      if (typeof ctx.get === 'function') registry = ctx.get('agents') ?? undefined;
    } catch {
      registry = undefined;
    }
    if (registry === undefined) {
      try {
        registry = ctx.agents ?? undefined;
      } catch {
        registry = undefined;
      }
    }
    let agent;
    try {
      agent = registry?.get?.(row.id) ?? registry?.get?.(`session-${row.id}`);
    } catch {
      agent = undefined;
    }
    // 域服务认它、但本插件没装过它（例如官方团队自己开的会话）→ 不画：
    // 画出来只会是一个没有任何统计的幽灵节点，还会把别人的团队当成我们的。
    //
    // ⚠️ 判据必须排除「**刚派出去的队员**」：本插件的启用账本（state.installed）挂在 agent
    // 生命周期事件上，而域服务的成员名单会**更早**出现这个新队员。旧写法一律
    // `isTeamEnabled(agent) !== true → continue`，于是新队员被整条跳过，画布少一个人，
    // 用户「只有两个队员时点进工作区，Lead 又派了一个，画布不更新，重进才看到三个」
    // （2026-10-08 报的实时更新问题）就是这个：重进时账本已补齐。
    // 现在的判据：**Lead 自己的日志里记着这个成员**（team/member 事件）就认它 ——
    // 那是「它确实属于本团队」的直接证据，比本地账本更权威，也不受事件时序影响。
    if (agent !== undefined && typeof isTeamEnabled === 'function' && isTeamEnabled(agent) !== true) {
      const names = leadStatsForMembers.memberNames;
      const inLeadLog = names.has(row.id)
        || names.has(`session-${row.id}`)
        || names.has(normId(row.id));
      if (!inLeadLog) continue;
    }
    members.push(row);
    const session = agent?.session;
    alive.add(row.id);
    if (typeof session?.id === 'string') alive.add(session.id);
    pendingStats.push({ id: row.id, session });
  }

  // ── 成员统计：**有界并发**折叠 ──────────────────────────────────────────────
  //
  // 为什么不是逐个 await（原来的写法）：每一次 statsForSession 对没有活体 agent 的成员
  // 都要读一份持久日志，而官方后端的 open() 是**同步整份解压**（见 readColdLog 的长注释）。
  // 串行 12 个成员 = 12 次解压排队，实测 3.0~4.0 秒；画布 1.2 秒一轮，永远追不上，
  // 用户看到的就是「有时候加载要很久」和「卡片加载失败」（20 秒超时）。
  //
  // 为什么必须有界：解压是 CPU 同步活，Promise.all 全放出去只会把事件循环独占更久
  // （宿主主线程被占住，HTTP 回执发不出去，一样超时）。4 路是折中：
  // 把「等 I/O」与「算 CPU」交错开，又不会长时间饿死其它请求。
  for (let i = 0; i < pendingStats.length; i += STATS_FOLD_CONCURRENCY) {
    const slice = pendingStats.slice(i, i + STATS_FOLD_CONCURRENCY);
    const settled = await Promise.all(slice.map((item) => statsForSession(item.id, item.session, persistence, notes)));
    for (let k = 0; k < slice.length; k += 1) statsBySession.set(slice[k].id, settled[k]);
  }

  // 清掉**已不在名单里**的会话缓存（团队散伙/成员被移除）；
  // 在册但此刻没有活体 agent 的成员**必须保留**它的持久快照 —— 否则 5 秒一轮的刷新
  // 会把同一份日志反复整读一遍，画布自己变成性能事故。
  for (const key of [...cacheBySession.keys()]) if (!alive.has(key)) cacheBySession.delete(key);

  const graph = buildGraph({
    leadId,
    leadName: 'lead',
    members,
    statsBySession,
    tasks,
    profileOf,
  });
  // 两账对账（2026-11-07 T10）：插件记录（report_result，runtime 传入）↔ 官方任务板。
  // reports 缺省 = 调用方没带（旧签名兼容 / 测试），退化为「没账可对」而不是报错。
  //
  // 2026-12-07 补第二条来源：Lead 会话日志里落盘的 agent-message 汇报正文
  // （leadStatsForMembers.logReports，由 foldEvents 折出）。为什么必须补：
  // 内存账本重启即空，而日志是持久的 —— 用户截图里那 9 条「有欠账」其实 8 条
  // 都能在日志里找到汇报（见 mergeReportSources 的注释）。
  const recon = reconcileTasks(graph.tasks, mergeReportSources(reports, leadStatsForMembers.logReports));
  graph.taskRecon = {
    /** 对账时点（ISO）：客户端可据此展示「账龄」，缺了就只画事实不画时间。 */
    checkedAt: new Date().toISOString(),
    /** 欠账清单（noEvidence / openClaim / orphanReport / unresolvedOpen），句子由客户端按语言拼。 */
    gaps: recon.gaps,
    /**
     * 「不适用」清单（2026-12-07）：现在只有一种 —— leadNoReport。
     * 归 Lead 的任务结构上不可能有 report_result（它是队员专用工具），
     * 见 lib/tools.js:3687 的 memberOnly（同时摘掉 report_result 与 ask_lead）；
     * 所以旧的 noEvidence 判据在那儿是**误报**。
     * 单独一条通道是为了让界面能如实说「这条不适用」而不是「这条欠账」。
     */
    notApplicable: recon.notApplicable,
    /** 有报告绑定的任务 → 证据摘要（客户端按 task.id 对齐后画进悬停浮窗）。 */
    evidence: [...recon.evidenceById.entries()].map(([id, value]) => ({ id, ...value })),
  };
  // toolLabels：官方工具标签整表（见 toolLabelTable）。浏览器半的**流式覆盖层**要给它
  // 官方工具标签表：随图下发，但**不逐轮重发**。
  // 为什么随图下发：浏览器半的流式覆盖层要给「正在生成的工具调用」出标签，而它拿不到
  // Node 侧这张表 —— 在 client.js 里再抄一份迟早和这里漂移（2026-10-09 就是这么报的障）。
  // ⚠️ 这里原来写着「每轮多几 KB 的常量，可忽略」—— 那句是我随口给的、没有依据。
  //   实测把账算清楚（2026-10-15）：整张双语表 7,286 字节，同一次回包的 graph 本体
  //   30,656 字节 → 约 19% 是白送的常量，而抽屉每 1.2~3 秒就轮询一次。
  //   所以改成内容指纹按需省略：客户端带回上次的 hash 且与当前一致 → 只回 hash。
  //   为什么用内容 hash 而不是「进程启动时间」这类值：那每次轮询都算「变了」，省不掉。
  const labelsOmit = TOOL_LABELS_HASH !== '' && typeof clientLabelsHash === 'string'
    && clientLabelsHash === TOOL_LABELS_HASH;
  return {
    ok: true, graph, leadSessionId: leadId, notes, historyRecovered,
    toolLabelsHash: TOOL_LABELS_HASH,
    ...(labelsOmit ? {} : { toolLabels: TOOL_LABELS }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 对话流：给浮动窗口用。只取**尾部**若干条，绝不为了刷新而全量重扫。
// ─────────────────────────────────────────────────────────────────────────────

/** 一条对话行的上限（码元）；超出走 clipText（代理对安全，见 lib/text-clip.js）。 */
const LINE_MAX = 2000;

/**
 * 展开层单次返回的正文上限（码元）。
 *
 * 为什么官方没有这个上限而我们要有：官方展开体是**同一个进程里的 React 组件**
 * （.probe-tmp/tool-client.js:1495 lazily mounted result card），拿的是内存里的 block；
 * 我们这条数据要**过 HTTP 路由**回浏览器，每 1.2~3 秒一轮的抽屉轮询不能被一份
 * 20 万码元的工具输出打满（实测本机最长 arguments 15,683 码元、最长 result 4,380，
 * 见 session-00001000 全 329 次调用；上限取 32,000 是它的两倍量级，留足余量）。
 */
const DETAIL_MAX = 32000;

/**
 * 聊天框里工具行的**内联结果预览**上限（码元，2026-12-07）。
 *
 * 为什么可以内联（这是本轮实测推翻了旧文档结论的一处）：旧文档 §8.4 写「内联工具输出
 * 要么把载荷放大几十倍、要么新增 SSE 通道」。**实测不是几十倍**：
 * 12 个最近会话、每份取尾部 120 条对话行，行 JSON 平均 21,429 字节；
 * 可行内联的工具行平均 63.4 条/会话。按 180 字符/条内联 → +12,810 字节 = **1.60x**；
 * 按 140 字符/条 → 约 1.45x。所以「几十倍」这个说法是错的，真实代价是 1.5 倍上下。
 *
 * 为什么不是把整份 output 内联：结果正文 p50=1,128 / p90=5,547 / p99=20,748 码元、
 * 最大 49,932（同一次实测）。整份内联确实会把回包放大十几倍 —— 那才是「几十倍」的来源。
 * 所以只给**第一行**、封顶 140 码元：够回答「这个工具到底返回了什么」这一眼，
 * 要看全文仍然走已有的 team-detail 懒取（一处缓存、点开才取）。
 */
const TOOL_PREVIEW_MAX = 140;

/**
 * 官方 `formatToolBody` 的本仓库移植（.probe-tmp/tool-client.js:255-264，逐字对照）。
 * 空参数 → null（官方 bodyRaw 同理：argsRaw === "" 时不给展开体）；
 * 坏 JSON → 原样给出（不猜、不丢）；`code` 类变体抽 code 字段；其余 pretty JSON。
 * @param {string} name - 工具名。
 * @param {string|object|undefined} raw - tool/call.arguments。
 * @returns {string|null}
 */
function formatToolBody(name, raw) {
  const argsRaw = typeof raw === 'string' ? raw
    : (raw === null || raw === undefined ? '' : JSON.stringify(raw));
  if (argsRaw === '') return null;
  let parsed;
  try { parsed = JSON.parse(argsRaw); } catch { return argsRaw; }
  // 官方 TOOL_VARIANTS 里只有 run_code → "code"（tool-client.js:94），
  // 那条分支把代码正文单独摊开而不是裹一层 JSON。
  if (name === 'run_code' && parsed !== null && typeof parsed === 'object' && typeof parsed.code === 'string' && parsed.code !== '') {
    return parsed.code;
  }
  return JSON.stringify(parsed, null, 2);
}

/**
 * 官方 `resultText` 的本仓库移植（.probe-tmp/tool-client.js:179-185，逐字对照）。
 * 注释原文：text blocks verbatim, other block shapes as pretty JSON. Empty content
 * on a failed call falls back to the structured error's `name: code` line.
 * @param {Array} content - result 消息的 content 块。
 * @param {object|undefined} error - result 消息的 error（有的话）。
 * @returns {string}
 */
function resultText(content, error) {
  const parts = [];
  const blocks = Array.isArray(content) ? content : [];
  for (const block of blocks) {
    if (block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else {
      try { parts.push(JSON.stringify(block, null, 2)); } catch { parts.push(String(block)); }
    }
  }
  if (parts.length === 0 && error !== null && typeof error === 'object') parts.push(`${error.name}: ${error.code}`);
  return parts.join('\n');
}

/**
 * 浮窗「展开看详情」的数据源（纯函数）。按 key 从事件里取那一行对应的正文。
 *
 * 为什么不随对话行一起返回、而要单独一个 op：抽屉每 1.2~3 秒就轮询一次
 * （lib/client.js 的 scheduleDrawer），把每次工具调用的输入输出都塞进对话行会把
 * 每一轮的载荷放大几十倍。所以对话行只带 `hasDetail` 标记，**用户真点开才取**。
 *
 * key 的两种形状就是行的身份，与 extractConversation 给的标记同源：
 *   * `call:<callId>` —— 工具行（arguments + result 正文）；
 *   * `turn:<turn>:<step>` —— 正文/思考行（被 LINE_MAX 截过的那一段全文）。
 * @param {Array} events - 已切掉继承前缀的事件。
 * @param {string} key - 上面两种之一。
 * @returns {{ok:boolean, input?:string|null, output?:string|null, error?:boolean, truncated?:boolean, note?:string}}
 */
export function detailOf(events, key) {
  if (!Array.isArray(events)) return { ok: false, note: '事件读不到' };
  const k = typeof key === 'string' ? key : '';
  if (k.indexOf('call:') === 0) {
    const callId = k.slice(5);
    if (callId === '') return { ok: false, note: '缺少 callId' };
    let input = null;
    let output = null;
    let failed = false;
    let hit = false;
    for (const event of events) {
      if (event?.type !== EV_TOOL_CALL && event?.type !== 'tool/result') continue;
      if (event.type === EV_TOOL_CALL && event.data?.callId === callId) {
        hit = true;
        input = formatToolBody(typeof event.data.name === 'string' ? event.data.name : '', event.data.arguments);
      }
      const message = event.data?.message;
      if (event.type === 'tool/result' && message !== null && typeof message === 'object') {
        const cid = typeof message.source?.callId === 'string' ? message.source.callId
          : (typeof message.toolCallId === 'string' ? message.toolCallId : '');
        if (cid === callId) {
          hit = true;
          failed = message.isError === true;
          const text = resultText(message.content, message.error);
          if (text !== '') output = text;
        }
      }
    }
    if (!hit) return { ok: false, note: '这次调用不在可读范围内（日志已滚动或 id 不对）' };
    if (input === null && output === null) return { ok: false, note: '这次调用既没有参数也没有结果正文' };
    return clipDetail({ ok: true, input, output, error: failed });
  }
  if (k.indexOf('turn:') === 0) {
    const parts = k.split(':');
    const turn = Number(parts[1]);
    const step = Number(parts[2]);
    if (!Number.isFinite(turn) || !Number.isFinite(step)) return { ok: false, note: 'key 形状不对' };
    for (const event of events) {
      if (event?.type !== EV_ASSISTANT) continue;
      if (event.data?.turn !== turn || event.data?.step !== step) continue;
      const content = event.data?.message?.content;
      // 思考与正文分开取，**两个都给**（抽屉里那是两行，展开各行看各的；
      // 这里一次带回，前端按行的 reasoning 标记决定用哪一份）。
      // 正文与思考**分开都带回去**：抽屉里它们是两行（extractConversation 一行正文 +
      // 一行思考），共用同一个 (turn, step)，前端按行的 reasoning 标记各取各的那一份。
      const text = textOfBlocks(content, { skipImages: true });
      const thinking = reasoningOfBlocks(content);
      if (text === '' && thinking === '') return { ok: false, note: '这一步没有正文' };
      return clipDetail({ ok: true, input: null,
        ...(text !== '' ? { output: text } : {}),
        ...(thinking !== '' ? { reasoning: thinking } : {}) });
    }
    return { ok: false, note: '这一步不在可读范围内' };
  }
  if (k.indexOf('msg:') === 0) {
    // 真人输入与队员汇报**同样会被 LINE_MAX 截**（实测 session-00001000：最长 user 行
    // 12,897 码元、最长 team 汇报 12,815）。这两类事件的 id 本来就在数据里
    // （user/message 的 data.id、team/message/queued 的 data.message.id，实测皆有），
    // 所以身份用消息 id，而不是编一个「第几条」的位置号 —— 位置号会随窗口滑动漂移。
    const msgId = k.slice(4);
    if (msgId === '') return { ok: false, note: '缺少消息 id' };
    for (const event of events) {
      let candidate = null;
      // agent-message 的信封必须在这里**一起剥**（与 extractConversation 同一把正则）：
      // 行上给的是剥过信封的正文，展开全文给的是带信封的原文 —— 同一行两种开头，
      // 用户会以为展开坏了。
      let relay = false;
      if (event?.type === EV_USER_MESSAGE || event?.type === 'developer/message' || event?.type === 'system/message') {
        if (event.data?.id === msgId) {
          candidate = event.data.content;
          relay = event.data?.source?.kind === 'agent-message';
        }
      } else if (event?.type === EV_TEAM_MESSAGE_QUEUED && event.data?.message?.id === msgId) {
        candidate = event.data.message.content;
      }
      if (candidate === null) continue;
      const raw = textOfBlocks(candidate, { skipImages: true });
      if (raw === '') return { ok: false, note: '这条消息没有正文' };
      return clipDetail({ ok: true, input: null, output: relay ? stripRelayEnvelope(raw).body : raw });
    }
    return { ok: false, note: '这条消息不在可读范围内' };
  }
  return { ok: false, note: 'key 形状不对' };
}

/** 给详情正文设有界（超出如实标 truncated，不静默截）。 */
function clipDetail(detail) {
  let truncated = false;
  const cap = (text) => {
    if (typeof text !== 'string' || text.length <= DETAIL_MAX) return text;
    truncated = true;
    return text.slice(0, DETAIL_MAX);
  };
  return { ...detail, input: cap(detail.input), output: cap(detail.output),
    ...(typeof detail.reasoning === 'string' ? { reasoning: cap(detail.reasoning) } : {}), truncated };
}

/**
 * 对话抽取的**内容来源白名单**（`user/message` 的 `data.source.kind`）。
 *
 * 为什么需要它（用户 2026-10-08 报的 #1：原话「不要放这些没用的什么记忆文件注入，消息啥的」）：
 * 实测 `builder-copyid` 抽出的 180 行里，`user` 行几乎全是**框架注入**而不是人说的话 ——
 *   `agent-instructions`（工作区 AGENTS.md 注入）、`skill-catalog`（技能目录）、
 *   `time-context`（"Time sampled while preparing turn N, step M…" + "Browser time zone…"）。
 * 这些是给模型看的上下文，不是对话内容，塞进浮窗纯属噪音。
 * 官方在事件里已经标好了 `source.kind`，所以用白名单（而不是靠正则猜文本）：
 *   user / team-message / subagent-settled 才是人看得懂的内容。
 * 判据来源：全库抽样 `user/message` 的 data 键与 source 形状（见 .probe/probe-user-msg.mjs）。
 *
 * ⚠️ 2026-12-07 补 `agent-message`（此前它被挡在门外，用户明确想看的队员汇报一条都看不到）。
 * 实测（本机全库 288 个会话，417 条，采集 2026-12-07T08:30Z）：
 *   * `source` 形状恒为 `{kind:'agent-message', form:'relay', senderSessionId}`（form 分布实测只有 relay 一种）；
 *   * 正文**恒**带一层官方投递信封，两种形状逐字节量过：
 *       `Team message from <名字>:`（92 条，冒号后**无**空格）
 *       `Agent <名字> sent a message: `（325 条，冒号后**有**一个空格）
 *     417 条全部命中这两种之一，未匹配 0 条 —— 所以剥信封的正则是**可穷尽验证**的，不是猜的；
 *   * 它**没有** `messageId`，所以上面 :2405-2409 那把按 messageId 的去重对它不生效；
 *     而它带 `data.id`（417/417 都有），因此用 `msg:<data.id>` 做展开身份（与 detailOf 的 msg: 分支同一把键）。
 *
 * **为什么不需要额外去重**（这是改之前必须先量清楚的一件事，改完才敢说）：
 *   * 全库 1277 条互不相同的正文里，同一条正文既以 `agent-message` 又以 `team/message/queued`
 *     或 `source.kind='team-message'` 出现的条数是 **0**（剥离信封后逐字比对）；
 *   * 含 `agent-message` 的 42 个会话里，**同时**含 `team/message/queued` 的会话数是 **0**、
 *     同时含 `source.kind='team-message'` 的也是 **0**。
 *   也就是说这两条流水线在真实数据里**从不重叠**，加进去不会让任何一条汇报显示两次。
 *   这一点是**量出来的**，不是推断 —— 将来宿主若让两条路径同时落同一条消息，
 *   判据要重跑 `node tools/workspace-audit.cjs --section convo` 复核。
 */
const CONVO_SOURCE_KINDS = new Set(['user', 'team-message', 'subagent-settled', 'team-task', 'agent-message']);

/**
 * 队员汇报正文前面那层**官方投递信封**（两种形状，全库实测可穷尽）。
 *
 * 为什么要在宿主剥、而不是让前端剥：行上的 `text` 还要喂给复制、展开全文、markdown 渲染，
 * 三处各剥一次就是三份正则，迟早一处漏掉 —— 与 `team/message/queued` 那条「正文保持纯净、
 * 发送者走结构化字段」的分工（见下面 extractConversation 里的注释）是同一条纪律。
 *
 * 剥不干净时**原样返回**（name='' / body=原文）：宁可让用户看到那截官方信封，
 * 也不静默吃掉正文开头（吃掉了用户就找不到那条汇报了）。
 * @param {string} text - 消息正文。
 * @returns {{name:string, body:string}} name='' 表示没认出来。
 */
function stripRelayEnvelope(text) {
  const raw = typeof text === 'string' ? text : '';
  /**
   * ⚠️ 冒号后必须吃掉**空白与换行**（2026-12-07 真机复现修）。
   *
   * 原来写的是 `[ ]?`（只吃一个空格）。而真实投递的形状是「信封 + 换行 + 正文」：
   *   `Agent builder-host sent a message: \n【report_result】builder-host · completed · 任务 task-1`
   * （本机 session-89e330f4 的 seq=461 逐字如此，14 条 agent-message 里 13 条是这个形状）。
   * 于是剥完信封剩下的 body 以 `\n` 开头 ⇒ 下游按 `^【report_result】` 判头行**全部失败** ⇒
   * 对账一条日志证据都读不到 ⇒ 界面上 8 条任务全标「有欠账」，而这 8 份汇报就躺在聊天框里。
   * 这是「正则少吃掉一个换行」造成的一整块功能失效，且**不报错、只是静默为空**。
   */
  const a = /^Team message from ([^\s:]+):[\s]*/u.exec(raw);
  if (a !== null) return { name: a[1], body: raw.slice(a[0].length) };
  const b = /^Agent ([^\s]+) sent a message:[\s]*/u.exec(raw);
  if (b !== null) return { name: b[1], body: raw.slice(b[0].length) };
  return { name: '', body: raw };
}

/**
 * 报告头行（`lib/tools.js` 的 formatReportParts 产出，逐字：`【report_result】<名字> · <状态>[ · 任务 <id>]`）。
 *
 * 为什么必须钉在**正文第一行**：队员会在自己的报告里**引用别人的报告**（实测
 * session-89e330f4 的 builder-host seq=444，正文以「[取证包 · 待复算]」开头，中间引了别的
 * 报告的摘要）。正则不带 ^ 就会把被引用的那份也当成一份独立汇报 —— 于是同一条任务上
 * 出现两份「证据」，对账数字凭空变大。
 */
const LOG_REPORT_HEAD = /^【report_result】([^\s·]+)\s*·\s*(completed|blocked|needs_decision|failed)(?:\s*·\s*任务\s+(\S+))?/u;

/**
 * 从一条**落盘的队员汇报正文**里还原一份结构化报告（2026-12-07）。
 *
 * 为什么走文本解析而不是读结构化字段：全库实测（288 个会话）
 * `data.name === 'report_result'` 的 tool/call 或 tool/ptc-dispatch 事件数是 **0** ——
 * 报告从不作为工具调用落盘，它只以 `user/message`（source.kind='agent-message'）的
 * **纯文本正文**存在。这个格式是我们自己（formatReportParts）产出的，但它**不是契约**：
 * 改一次文案就会让解析静默失效。所以：
 *   * 解析失败一律返回 undefined（不猜、不补），由调用方按「日志里没有」处理；
 *   * selftest 有一条闸门把这里的正则与 formatReportParts 的模板钉在一起，
 *     改文案而忘了改这里会立刻红（见 tools/selftest.cjs 的 log-report 一组）。
 * @param {string} text - 已剥掉投递信封的正文。
 * @returns {{name:string,status:string,taskId?:string,summary:string}|undefined}
 */
export function parseLogReportForTest(text) {
  return parseLogReport(text);
}

/** 测试接缝：暴露 stripRelayEnvelope（真机事故：信封后是换行而不是空格）。 */
export function stripRelayEnvelopeForTest(text) {
  return stripRelayEnvelope(text);
}

function parseLogReport(text) {
  const raw = typeof text === 'string' ? text : '';
  /**
   * 头行取**第一行非空**（2026-12-07）。
   *
   * 为什么不再要求「正文第 0 个字符就是头行」：那与上游剥信封的严格程度耦合 ——
   * 上游少吃掉一个换行，这里就整块失效（上面 stripRelayEnvelope 的注释记着那次事故）。
   * 两道判据各自独立才安全：这里只认「第一行非空是不是头行」，
   * 而「被引用的报告不算数」这条纪律由**只看第一行**保证（正文中间引用的那片不会被读到）。
   */
  const firstLine = raw.split('\n').find((line) => line.trim() !== '') ?? '';
  const head = LOG_REPORT_HEAD.exec(firstLine.trim());
  if (head === null) return undefined;
  // 摘要行：formatReportParts 里是 `摘要：<summary>`（全角冒号，固定行首）。
  // 取不到就留空串 —— 摘要只用于悬停展示，缺了不影响「这份报告存在」这个事实。
  let summary = '';
  for (const line of raw.split('\n')) {
    if (line.startsWith('摘要：')) { summary = line.slice(3).trim(); break; }
  }
  const status = head[2];
  const taskId = typeof head[3] === 'string' && head[3] !== '' ? head[3] : undefined;
  return {
    name: head[1],
    status,
    ...(taskId === undefined ? {} : { taskId }),
    summary: clipText(summary, 200),
  };
}

/**
 * 官方 `tool.title.*` 真值表（zh locale，逐字抄自官方 conversation bundle）。
 *
 * 来源：`dsh-client-ui-conversation/lib/client.js` 的 locale 资源块 ——
 *   `"tool.title.read":"读取"`、`"tool.title.grep":"搜索文件内容"`、`"tool.title.bash":"运行命令"` …
 * 提取脚本：`.probe/extract-tool-titles-zh.cjs`（2026-11-07 重新抽取：官方 locale 已扩到
 * 8 语言 61 键，zh=含 CJK 且不含假名的那份，en=zh 的下一份且纯 ASCII；drift-check 同口径钉住）。
 *
 * ⚠️ 2026-10-09 修正：此前用的是自造文案（「已读取文件」「修改了文件」「已搜索代码」），
 * **不是官方文案**，这正是用户说「和官方对话框有区别」的原因之一。官方是简洁的
 * 「动词 / 动宾」短语：读取、编辑、运行命令、搜索文件内容、查找文件。
 * 键是**工具名去掉下划线后的驼峰**（read_image → readImage），因为官方表就是这么编的。
 */
const OFFICIAL_TOOL_TITLES = {
  createGoal: '创建目标', getGoal: '查看目标', updateGoal: '更新目标',
  createSchedule: '创建自动化任务', listSchedules: '查看自动化任务',
  viewSchedule: '查看自动化任务详情', editSchedule: '编辑自动化任务',
  deleteSchedule: '删除自动化任务', updateSchedule: '修改自动化任务',
  inspectProviders: '检查提供方', queryRuntime: '查询运行时', inspectPlugins: '检查动态插件',
  workflow: '运行工作流', ralph: '运行循环工作流',
  readEvent: '读取事件', searchEvents: '搜索事件', traceEvent: '追踪事件',
  searchSessions: '搜索会话', traceSession: '追踪会话', listModels: '查看可用模型',
  subagent: '创建子智能体', subagentFork: '派生子智能体',
  listAgents: '查看子智能体', sendMessage: '发送消息',
  interruptAgent: '中断智能体', listJobs: '查看后台任务', readJob: '读取任务输出',
  killJob: '取消后台任务', openTerminal: '创建终端', readTerminal: '读取终端',
  listTerminals: '查看终端', signalTerminal: '发送终端信号', closeTerminal: '关闭终端',
  lsp: '查询代码符号', findDefinition: '查找定义', findReferences: '查找引用',
  findImplementation: '查找实现', hoverSymbol: '查看符号信息',
  spawnTeammate: '创建队友', createTeamTask: '创建团队任务', getTeamTask: '读取团队任务',
  updateTeamTask: '更新团队任务', listTeamTasks: '查看团队任务', waitAgent: '等待消息…',
  search: '搜索', read: '读取', bash: '运行命令', write: '写入', edit: '编辑',
  applyPatch: '编辑', code: '源代码',
  generic: '工具调用', inspect: '查询 Cordis 环境', runCordis: '运行 Cordis 插件',
  stopCordis: '停止 Cordis 插件', removeCordis: '移除 Cordis 插件', pwsh: '运行命令',
  readImage: '读取图片', grep: '搜索文件内容', glob: '查找文件',
  webSearch: '网页搜索', webFetch: '网页获取',
  officeRender: '渲染文档', officeConvert: '转换文档', officeRecalculate: '重算工作簿',
};

/**
 * 官方 tool.title.* 的 **en** 侧（与 OFFICIAL_TOOL_TITLES 同键集）。
 *
 * 这份表是脚本从官方 conversation bundle 的 locale 块里**抽出来**的，不是手抄
 * （手抄会错：我第一版把 grep 写成 Search contents、glob 写成 Find files、
 * webSearch 写成 Web search、webFetch 写成 Fetch page —— 官方其实是
 * Grep / Glob / Search / Fetch。自造措辞正是用户 2026-10-09 报「和官方对话框
 * 有区别」的那类根因，所以键序与值都由抽取结果决定）。
 *
 * 为什么标签要带两种语言下发：标签此前是**服务端**拼进行里的
 * （extractConversation 的 text: toolRowLabel(name)），等于把界面语言焊死在宿主半
 * —— 而知道语言的只有浏览器。现在整张表随图给一次，客户端按 active 挑
 * （lib/client.js 的 wsToolLabel + localeIsEnglish）。
 * 键序与官方一致；两语言键集合相等由 tools/drift-check.cjs 逐字比对钉住。
 */
const OFFICIAL_TOOL_TITLES_EN = {
  createGoal: 'Create goal', getGoal: 'View goal', updateGoal: 'Update goal',
  createSchedule: 'Create automation task', listSchedules: 'List automation tasks',
  viewSchedule: 'View automation task', editSchedule: 'Edit automation task',
  deleteSchedule: 'Delete automation task', updateSchedule: 'Update automation task',
  inspectProviders: 'Inspect providers', queryRuntime: 'Query runtime', inspectPlugins: 'Inspect plugins',
  workflow: 'Run workflow', ralph: 'Run ralph loop',
  readEvent: 'Read event', searchEvents: 'Search events', traceEvent: 'Trace event', searchSessions: 'Search sessions',
  traceSession: 'Trace session', listModels: 'List models', subagent: 'Create subagent', listAgents: 'List subagents',
  sendMessage: 'Send message', interruptAgent: 'Interrupt agent', listJobs: 'List background jobs', readJob: 'Read job output',
  killJob: 'Cancel background job', openTerminal: 'Open terminal', readTerminal: 'Read terminal', listTerminals: 'List terminals',
  signalTerminal: 'Signal terminal', closeTerminal: 'Close terminal', lsp: 'Query code symbols', findDefinition: 'Find definition',
  findReferences: 'Find references', findImplementation: 'Find implementation', hoverSymbol: 'Inspect symbol', spawnTeammate: 'Create teammate',
  createTeamTask: 'Create team task', getTeamTask: 'Read team task', updateTeamTask: 'Update team task', listTeamTasks: 'List team tasks',
  waitAgent: 'Waiting for messages…', search: 'Search', read: 'Read', bash: 'Bash',
  write: 'Write', edit: 'Edit', applyPatch: 'Edit', code: 'Source code', generic: 'Tool call',
  inspect: 'Query Cordis environment', runCordis: 'Run Cordis Plugin', stopCordis: 'Stop Cordis Plugin', removeCordis: 'Remove Cordis Plugin',
  pwsh: 'Pwsh', readImage: 'Read image', grep: 'Grep', glob: 'Glob',
  webSearch: 'Search', webFetch: 'Fetch',
  subagentFork: 'Fork subagent', officeRender: 'Render document',
  officeConvert: 'Convert document', officeRecalculate: 'Recalculate workbook'
};


/**
 * 官方表里没有、但本机工具面确实存在的工具 → 用官方**同类词**而不是自造新词
 * （保持「官方风格」的一致性，避免出现官方从没出现过的措辞）。
 */
const TOOL_TITLE_ALIAS = {
  apply_patch: 'edit',
  run_code: 'code',
  exec_command: 'bash',
  write_stdin: 'bash',
  request_user_input: 'generic',
  todo_write: 'updateGoal',
  team_task_create: 'createTeamTask',
  team_task_update: 'updateTeamTask',
  team_task_list: 'listTeamTasks',
  broadcast_message: 'sendMessage',
  wake_teammate: 'sendMessage',
  ask_lead: 'sendMessage',
  report_result: 'sendMessage',
  enable_agent_team: 'generic',
  disable_agent_team: 'generic',
  web_search: 'webSearch',
  web_fetch: 'webFetch',
  read_image: 'readImage',
  kill_job: 'killJob',
  read_job: 'readJob',
  list_jobs: 'listJobs',
  // ── 2026-10-21 真机补全（不是猜：拿 session-0000100d 的 builder-git 逐条对过）─────────
  // 那个会话 18 条工具行里 **12 条**显示泛泛的「工具调用」，而真实调用是
  // ops_bash×8 / ops_glob×2 / ops_grep×1 / team_task_get×1 —— 全都只是**没登记别名**。
  // 用户 2026-10-09 的要求原话是「一定要正确，和我用官方的对话框没太大区别」，
  // 67% 的行退成泛泛词显然不算「没太大区别」。
  // 纪律不变：**只用官方表里已有的同类词**，一个自造词都不加（下面的键都在官方 43 个驼峰键内）。
  // dsh-ops 四件套（Rust 实现，语义与官方同名工具一致）：
  ops_bash: 'bash',
  ops_grep: 'grep',
  ops_glob: 'glob',
  ops_inspect_local_file: 'read',
  ops_replace: 'edit',
  ops_edit_file: 'edit',
  ops_write_file: 'write',
  // ops 的批量/后台族映射到官方 job 词（语义就是后台任务 / 任务输出）：
  ops_run_background: 'bash',
  ops_job_output: 'readJob',
  ops_job_list: 'listJobs',
  ops_job_kill: 'killJob',
  ops_batch: 'bash',
  ops_result: 'readJob',
  ops_stat: 'read',
  ops_diff: 'read',
  ops_copy: 'write',
  ops_move: 'write',
  ops_remove: 'write',
  // 团队任务读取（create/list/update 早就有，只漏了 get —— 同一族里唯一一个缺口）：
  team_task_get: 'getTeamTask',
  // 其余本机工具面里没有官方直系词的，按**最接近的官方同义动词**归：
  present: 'sendMessage',
  skill: 'read',
  exit_plan_mode: 'generic',
  diagram_read: 'read',
  diagram_apply: 'edit',
  todo_write: 'updateGoal',
};

/** 工具名 → 官方驼峰键（read_image → readImage）。 */
function toolTitleKey(name) {
  const camel = String(name).replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase());
  if (Object.prototype.hasOwnProperty.call(OFFICIAL_TOOL_TITLES, camel)) return camel;
  const alias = TOOL_TITLE_ALIAS[name];
  if (alias !== undefined && Object.prototype.hasOwnProperty.call(OFFICIAL_TOOL_TITLES, alias)) return alias;
  // terminal_* / subagent_* 这类前缀族：映射到官方同类词。
  if (String(name).startsWith('terminal_')) return 'readTerminal';
  if (String(name).startsWith('subagent')) return 'subagent';
  return null;
}

/**
 * 工具名 → 官方行标签。
 *
 * 用户 2026-10-09：「能看到读取文件，修改文件，调用工具等等官方的界面能看到的，弹窗都能看到！」
 * 以及「一定要正确，和我用官方的对话框没太大区别」——所以标签**逐字用官方 locale 真值**，
 * 认不出来的工具回退到官方的 `generic`（「工具调用」），不自造新词。
 * @param {string} name - 工具名。
 * @returns {string} 中文行标签。
 */
export function toolRowLabel(name) {
  const key = toolTitleKey(name);
  if (key !== null) return OFFICIAL_TOOL_TITLES[key];
  return OFFICIAL_TOOL_TITLES.generic;
}

/**
 * 官方工具标签的**整表**，给浏览器半的流式覆盖层用（lib/client.js）。
 *
 * 为什么由宿主给、而不是在 client.js 里再抄一份：这张表是官方 locale 的真值，
 * 抄两份迟早漂移（2026-10-09 用户就是拿「和官方对话框不一样」报的障）。
 * 键同时给驼峰与下划线两种形式（事件里的工具名是 `read_image`，官方表编的是 `readImage`），
 * 前端只做一次查表 + 前缀兜底 + `generic` 兜底。
 * @returns {{titles:Record<string,string>, generic:string}}
 */
export function toolLabelTable() {
  // 两种语言各铺一份（同一条展开规则：驼峰键 + 下划线小写键 + 别名表），
  // 客户端按当前语言挑 —— 服务端**不猜**语言，它不知道。
  const spread = (table) => {
    const titles = {};
    for (const key of Object.keys(table)) {
      titles[key] = table[key];
      titles[key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase()] = table[key];
    }
    for (const alias of Object.keys(TOOL_TITLE_ALIAS)) {
      const key = toolTitleKey(alias);
      if (key !== null && typeof table[key] === 'string') titles[alias] = table[key];
    }
    return titles;
  };
  return {
    titles: spread(OFFICIAL_TOOL_TITLES),
    titlesEn: spread(OFFICIAL_TOOL_TITLES_EN),
    generic: OFFICIAL_TOOL_TITLES.generic,
    genericEn: OFFICIAL_TOOL_TITLES_EN.generic,
  };
}

/**
 * 标签表与它的**内容指纹**（模块级各算一次）。
 *
 * 表是官方 locale 抄来的常量，每次轮询重造两份 116 键对象 + 对 7KB 求 sha256
 * 都是纯浪费，所以在这里算一次。指纹是内容寻址的：
 *   * 表不变 → hash 不变 → 客户端带旧 hash 时省略表本体；
 *   * 官方文案改了 / 插件升级 → hash 变 → 自动回全量（客户端不会停在旧文案）。
 * 宿主重启不影响：内容一样 → hash 一样 → 继续省略（这正是想要的）。
 */
const TOOL_LABELS = toolLabelTable();
const TOOL_LABELS_HASH = createHash('sha256').update(JSON.stringify(TOOL_LABELS), 'utf8').digest('hex');

/**
 * 工具调用的「对象摘要」：官方行在标签后跟一个目标（文件路径 / 搜索词 / 命令首行）。
 * 取不到就返回空串（不猜）。
 * @param {string} name - 工具名。
 * @param {object|undefined} args - 解析后的参数。
 * @returns {string}
 */
function toolRowTarget(name, args) {
  if (args === undefined) return '';
  const s = (v) => (typeof v === 'string' ? v.trim().split('\n')[0] : '');
  if (name === 'grep' || name === 'glob') return s(args.pattern);
  if (name === 'bash' || name === 'pwsh' || name === 'exec_command' || name === 'run_code') return s(args.command);
  const p = args.file_path ?? args.path ?? args.notebook_path;
  if (typeof p === 'string' && p !== '') return p.split(/[\\/]/).slice(-1)[0];
  return '';
}

/**
 * 从一个消息的 content 里抽出**图片块**，产出 `image` 行。
 *
 * 用户 2026-10-10：「图片无法正常渲染！这个问题你也解决一下！」
 * 此前 image 块只被 `textOfBlocks` 降级成纯文本 `[图片]`，浮窗里是个占位方块。
 *
 * 一行一张图；`attachmentId` 交给前端再调 `team-image` 取 base64
 * （不在这里取字节：对话行要保持轻量，图片按需懒加载）。
 * @param {Array} rows - 目标行数组。
 * @param {*} content - 消息的 content（数组或字符串）。
 * @param {number} time - 事件时间。
 * @param {string} ownerKind - 这条消息属于谁（'user' / 'assistant' / …），用于渲染归属。
 * @returns {number} 追加的行数。
 */
function pushImageRows(rows, content, time, ownerKind) {
  if (!Array.isArray(content)) return 0;
  let added = 0;
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type !== 'image') continue;
    const ref = block.attachment;
    const attachmentId = typeof ref?.attachmentId === 'string' ? ref.attachmentId : '';
    if (attachmentId === '') continue;
    rows.push({
      kind: 'image',
      text: typeof ref?.name === 'string' && ref.name !== '' ? ref.name : '',
      attachmentId,
      mediaType: typeof ref?.mediaType === 'string' ? ref.mediaType : '',
      width: Number.isFinite(ref?.width) ? ref.width : 0,
      height: Number.isFinite(ref?.height) ? ref.height : 0,
      owner: ownerKind,
      time,
    });
    added += 1;
  }
  return added;
}

/**
 * 一行的**可展开身份**与「值不值得画箭头」的标记（2026-10-14 展开层）。
 * 三种来源，全部是数据里本来就有的稳定 id（不用「第几条」——窗口会滑动）：
 *   * 工具行 `call:<callId>`；
 *   * 正文/思考行 `turn:<turn>:<step>`；
 *   * 其余被截断的行（真人输入 / 队员汇报 / 系统通知）`msg:<message id>`。
 * hasDetail 只在**真的被 clipLine 截过**时为真：没截断却画个箭头、点开是同一份文字，
 * 那是骗人的控件（官方判据同型：tool-client.js:1518 expandable 认的是有没有内容）。
 * @param {string} full - 截断前的全文。
 * @param {string} clipped - 行上要显示的截断版。
 * @param {string} key - 行身份；空串 = 取不到身份。
 * @returns {object} 附加字段（不给就省略）。
 */
function markDetail(full, clipped, key) {
  if (key === '' || clipped.length === full.length) return {};
  return { detailKey: key, truncated: true, hasDetail: true };
}

/**
 * 从会话事件里抽对话行。
 *
 * 输出只包含**人能读的对话**：真人输入 / 助手正文 / 团队消息 / 子代理完成通知 / 逐条工具调用。
 * 工具行复刻官方样式（标签 + 目标，见 toolRowLabel）；连续超过 8 条工具行折成一条**可点开**的计数行
 * （本插件自己的折叠，官方逐条渲染；被折掉的那几条随行进上，见下面的 toolgroup 注释）。
 * 每行还带展开层身份：`detailKey` + `hasDetail`（前端据此才画展开箭头，取全文走 team-detail）。
 * 框架注入（工作区指令 / 技能目录 / 时间上下文）整类过滤。
 * @param {Array} events
 * @param {number} limit - 最多返回多少行（取尾部）。
 * @returns {Array<{kind:string, text:string, time:number, detail?:string, name?:string}>}
 */
export function extractConversation(events, limit = 120) {
  const rows = [];
  // 去重：同一条团队消息既可能是 `team/message/queued`（Lead 日志里），
  // 也可能是成员日志里的 `user/message`（source.kind='team-message' 且带 messageId）。
  const seenMessageIds = new Set();
  /** callId → 行对象（tool/result 回来时把 isError 标到行上）。 */
  const toolRows = new Map();
  const push = (row) => { rows.push(row); return row; };
  for (const event of events) {
    const data = event?.data;
    if (data === undefined || data === null) continue;
    if (event.type === EV_USER_MESSAGE || event.type === 'developer/message' || event.type === 'system/message') {
      const kindOfSource = data.source?.kind;
      // 白名单：没有 source（旧日志）时按文本兜底判断，避免把注入当对话显示。
      if (typeof kindOfSource === 'string') {
        if (!CONVO_SOURCE_KINDS.has(kindOfSource)) continue;
      } else if (looksLikeInjection(textOfBlocks(data.content))) continue;
      // 同一条团队消息只显示一次（queued 事件已记过 messageId）。
      const messageId = data.source?.messageId;
      if (typeof messageId === 'string' && messageId !== '') {
        if (seenMessageIds.has(messageId)) continue;
        seenMessageIds.add(messageId);
      }
      // ⚠️ skipImages：图片由下面的 pushImageRows 单独成行（渲染成真图片），
      // 这里不能再吐 `[图片]` 占位 —— 否则同一张图显示两次。
      const rawText = textOfBlocks(data.content, { skipImages: true });
      // 队员汇报（agent-message，2026-12-07）：正文前面恒带一层官方投递信封
      // （`Team message from X:` / `Agent X sent a message: `，全库 417/417 命中）。
      // 在这里剥掉、发送者放进结构化字段 —— 与 team/message/queued 那条「正文保持纯净、
      // sender 走 senderName」的分工完全一致（见下面 EV_TEAM_MESSAGE_QUEUED 分支的注释：
      // 把发送者拼进正文会破坏首行 markdown 标题语法）。
      const relay = kindOfSource === 'agent-message' ? stripRelayEnvelope(rawText) : null;
      const text = relay === null ? rawText : relay.body;
      // 队员的派活简报（本插件自己生成的使命提示词）不当对话显示，见 isTeammateBriefing。
      if (text !== '' && isTeammateBriefing(data, text)) continue;
      // 团队消息单独一类（浮窗里显示「谁 → 内容」），其余是真人/系统输入。
      // agent-message 归 team 类：它就是队员交给 Lead 的话，与 team-message 同一种语义
      // （抽屉里那行 who 标签走 senderName，见 lib/client.js 的 renderConvo）。
      const kind = kindOfSource === 'team-message' || kindOfSource === 'agent-message' ? 'team'
        : kindOfSource === 'subagent-settled' ? 'notice'
          : event.type === EV_USER_MESSAGE ? 'user' : 'system';
      // 用户发的图片也成行（用户 2026-10-10：「要支持直接在弹窗上传图片」——
      // 上传后消息里带的就是 image 块，必须能看见）。
      const images = pushImageRows(rows, data.content, event.time ?? 0, kind);
      if (text !== '') {
        const clip = clipLine(text);
        push({
          kind, text: clip, time: event.time ?? 0,
          ...(relay !== null && relay.name !== '' ? { senderName: relay.name } : {}),
          ...markDetail(text, clip, typeof data.id === 'string' ? 'msg:' + data.id : ''),
        });
      }
      // 只有图片、没有文字时也要成行（否则整条消息不可见）。
      if (text === '' && images === 0) continue;
      continue;
    }
    if (event.type === EV_ASSISTANT) {
      const content = data.message?.content;
      // 同上：图片走 pushImageRows，文本不再标 `[图片]` 占位。
      // turn/step 带给前端：流式覆盖层要按「这一步的正文已经进持久行了」把正在打的
      // 那份收回去（判据见 lib/client.js 的 wsFoldLive）。
      const step = { ...(typeof data.turn === 'number' ? { turn: data.turn } : {}), ...(typeof data.step === 'number' ? { step: data.step } : {}) };
      const text = textOfBlocks(content, { skipImages: true });
      // ── 思考行（2026-10-13 改口径：从「有正文就不显示思考」改成「折叠着一起显示」）──
      // 官方界面本来就把 reasoning 做成**可展开的披露行**（dsh-client-ui-chat 的
      // ReasoningRow，注释原文「Render one assistant reasoning block collapsed until
      // the reader opens it」），实测 session-0000100a 的 9 条 assistant/message
      // **每一条**都是 reasoning + text 并存。旧口径在有正文时整块丢掉思考，会让
      // 弹窗的流式覆盖层「思考实时冒出来 → 这一步结算后又凭空消失」。
      // 保留的旧不变量：思考**绝不顶替正文**（正文永远是那条 text 行）。
      const thinking = reasoningOfBlocks(content);
      // 展开层的行身份（2026-10-14）：正文与思考在抽屉里是**两行**，但共用同一个
      // (turn, step)，所以 key 也相同 —— 前端按 reasoning 标记各取各的那一份。
      // hasDetail 只在**真的被截过**时才为真：没截断的行画个箭头、点开是同一份文字，
      // 那是骗人的控件（判据与 detailOf 同源，见上面 clipDetail）。
      const bodyKey = (typeof event.data?.turn === 'number' && typeof event.data?.step === 'number')
        ? 'turn:' + String(event.data.turn) + ':' + String(event.data.step) : '';
      const markOf = (full, clipped) => ({
        ...(bodyKey !== '' ? { detailKey: bodyKey } : {}),
        ...(clipped.length !== full.length ? { truncated: true, hasDetail: bodyKey !== '' } : {}),
      });
      if (thinking !== '') {
        const clip = clipLine(thinking);
        push({
          kind: 'assistant', reasoning: true, collapsed: text !== '',
          text: clip, time: event.time ?? 0, ...step, ...markOf(thinking, clip),
        });
      }
      if (text !== '') {
        const clip = clipLine(text);
        push({ kind: 'assistant', text: clip, time: event.time ?? 0, ...step, ...markOf(text, clip) });
      }
      // 助手回复里的图片（例如 read_image 的结果）同样要能看见。
      pushImageRows(rows, content, event.time ?? 0, 'assistant');
      // 工具调用块**不在这里成行**：assistant/message 里的 tool-call 块与独立的
      // tool/call 事件是同一件事的两份记录（实测 seq 990/991 同 callId），
      // 逐条行统一由 tool/call 事件产出，避免重复。
      continue;
    }
    if (event.type === EV_TOOL_CALL) {
      const name = typeof data.name === 'string' ? data.name : '';
      // 提问不成普通工具行：抽屉里渲染成选择型问题卡（teamQuestions 提供数据）。
      if (name === 'ask_user_question' || name === 'request_user_input') continue;
      const args = parseToolArgs(data.arguments);
      // callId 一并带给前端：弹窗的**流式覆盖层**在工具调用还在流式生成时先画一行，
      // 这一条落进持久日志后必须让覆盖层**收回去**（否则同一行显示两遍）。判据只能是
      // callId —— 名字与目标都可能相同（连续两次 read 同一个文件），不能拿来去重。
      const callId = typeof data.callId === 'string' && data.callId !== '' ? data.callId : '';
      const row = push({
        kind: 'tool', text: toolRowLabel(name), detail: clipLine(toolRowTarget(name, args)),
        name, time: event.time ?? 0,
        ...(callId !== '' ? { callId } : {}),
        // 展开层身份 + 「有没有东西可展开」。官方判据：expandable =
        // state !== "preparing" && (inputRaw !== null || outputText !== null || card !== null)
        // （.probe-tmp/tool-client.js:1518）。这里先按**参数**判，result 回来时补标。
        ...(callId !== '' && formatToolBody(name, data.arguments) !== null
          ? { detailKey: 'call:' + callId, hasDetail: true } : {}),
      });
      if (callId !== '') toolRows.set(callId, row);
      continue;
    }
    if (event.type === 'tool/result') {
      const callId = data.message?.source?.callId;
      const row = typeof callId === 'string' ? toolRows.get(callId) : undefined;
      if (row !== undefined && data.message?.isError === true) row.error = true;
      // 有结果正文 → 这一行值得一个展开箭头（之前**一个字节都没取**，见 detailOf）。
      if (row !== undefined) {
        const text = resultText(data.message?.content, data.message?.error);
        if (row.hasDetail !== true && text !== '') {
          row.detailKey = 'call:' + String(callId);
          row.hasDetail = true;
        }
        // ── 内联预览（2026-12-07）────────────────────────────────────────────
        // 只取**第一行非空**、封顶 TOOL_PREVIEW_MAX：抽屉每 1.2~3 秒整批过 HTTP，
        // 整份 output 不能内联（p99 20,748 码元，会把回包放大十几倍）。
        // 判据：有正文就带上，**空正文不带这个键**（前端据此「没有就不画」，
        // 与 acceptanceFiles「没有就整键不出现」同一条纪律）。
        if (text !== '') {
          // 短结果**整份**给，长结果只给第一行（2026-12-07）。
          // 为什么不是「一律第一行」：p50 是 1,128 码元但分布左偏得厉害 —— 有大量调用的
          // 结果就几十个字（ok / PASS / 一条报错），对它们「只给第一行」与「全给」是同一件事；
          // 而一律取首行会让一条 30 字的回显也只显示半句。判据：整份 <= 上限就整份，否则首行截断。
          // 载荷上限不变（同是 140 码元），只是同一条上限换了取法。
          const flat = text.replace(/\r\n/gu, '\n').trim();
          if (flat !== '') {
            const short = clipText(flat, TOOL_PREVIEW_MAX);
            // 一律折叠成单行：这一格是 .tpv（white-space:nowrap），多行会把缩进与空行
            // 一起带过来（看起来像乱码）。所以未截断时也只保留首行 —— 但**不再**说「整份」。
            const firstLine = flat.split('\n').find((line) => line.trim() !== '') ?? '';
            const pick = short.length < flat.length ? firstLine : short;
            const merged = pick.split('\n').map((line) => line.trim()).filter((line) => line !== '').join(' ');
            if (merged !== '') row.preview = clipText(merged, TOOL_PREVIEW_MAX);
          }
        }
      }
      continue;
    }
    // ── 回合结局成行（2026-10-14 审查 P1-4）──────────────────────────────
    // 官方在回合末尾画 TurnErrorItem / TurnMaxTokensItem / 中止态
    // （.probe-tmp/messageitem.js.txt:94-139、chat-client.js:5960-5963）。
    // 本插件此前对话区**一条都没有**：错误只在浮窗指标格里剩「上一轮报错」三个字，
    // 而真机上那些错全是 QUOTA_EXCEEDED（.probe/real-events.json seq 349/362/371/382/527）——
    // 用户看得到「报错」，看不到「额度受限、换个模型就能继续」。
    // completed 故意**不**成行：正常收尾不是需要用户处理的事，
    // 每一轮都插一行「已完成」就是把对话区变成流水账。
    if (event.type === EV_TURN_END) {
      const reason = data?.reason;
      const kind = typeof reason?.kind === 'string' ? reason.kind : '';
      if (kind === '' || kind === 'completed') continue;
      const message = typeof reason?.error?.message === 'string' ? reason.error.message.trim() : '';
      const code = typeof reason?.error?.code === 'string' ? reason.error.code.trim() : '';
      // 同上：只发事实（reason / message / code），句子由客户端按语言拼。
      // message 与 code 本身**不翻译** —— 那是宿主与 provider 给的原文（真机如
      // 'opencode: 所有通道对该模型均受限' + 'QUOTA_EXCEEDED'），翻了反而对不上号。
      push({
        kind: 'turnend',
        reason: kind,
        ...(message !== '' ? { message } : {}),
        ...(code !== '' ? { code } : {}),
        error: kind === 'error',
        // 取不到 turn 就整个键不出现（与上面正文行 push 的 ...step 同一写法）。
        ...(typeof data?.turn === 'number' ? { turn: data.turn } : {}),
        time: event.time ?? 0,
      });
      continue;
    }

    if (event.type === EV_TEAM_MESSAGE_QUEUED) {
      const message = data.message;
      if (message === undefined) continue;
      if (typeof message.id === 'string' && message.id !== '') {
        if (seenMessageIds.has(message.id)) continue;
        seenMessageIds.add(message.id);
      }
      const text = textOfBlocks(message.content);
      if (text === '') continue;
      const sender = typeof message.senderName === 'string' && message.senderName !== '' ? message.senderName : '?';
      // ⚠️ sender 单独放 senderName 字段，**不**拼进正文（2026-10-11 用户报「弹窗乱码」）：
      //    队员的 report_result 正文是 markdown；旧写法把 `发送者 → ` 拼在正文最前面，
      //    两个问题：
      //      ① 渲染层对 team 行用 textContent 直出，正文里的 ## / ** / ` 全是裸符号
      //         （根因在渲染层，见 client.js 的 wsMarkdown 分支）；
      //      ② 就算正文修成 markdown，「plan-critic → ## 3) 抽查复核」的第一行也会把
      //         标题语法破坏掉（行首混入了非 markdown 前缀）。
      //    所以正文保持纯净，发送者走结构化字段，由渲染层用 who 标签显示。
      const clip = clipLine(text);
      push({ kind: 'team', senderName: sender, text: clip, time: event.time ?? 0,
        ...markDetail(text, clip, typeof message.id === 'string' ? 'msg:' + message.id : '') });
    }
  }
  // 连续工具行折叠：>8 条的组保留头 4 + 尾 2，中间压成一条**可点开**的行。
  // ⚠️ 这个折叠是**本插件自己的**，官方没有：官方 ToolCallTree 逐条渲染每个调用
  // （.probe-tmp/tool-client.js:1912，实测三个官方副本里 ActivityGroup/ToolCallGroup/
  //  collapseTool 出现次数都是 0）。我们留着它是因为抽屉一次只取 80 行，
  //  长工具串会把正文挤出可视区（2026-10-09 用户的原始诉求），但**被折掉的必须还点得开**。
  const collapsed = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind !== 'tool') { collapsed.push(rows[i]); i += 1; continue; }
    let j = i;
    while (j < rows.length && rows[j].kind === 'tool') j += 1;
    const run = rows.slice(i, j);
    if (run.length <= 8) collapsed.push(...run);
    else {
      collapsed.push(...run.slice(0, 4));
      // ⚠️ 这句文案以前写「可在「查看」中读取」——那是官方 detail.moreInInspect
      // （official-conversation-client.js:14644），可官方那句的前提是它**真有**一个
      // Inspect 按钮（.probe-tmp/tool-client.js:1684-1688）。本插件没有那个入口，
      // 照抄就成了空头承诺（2026-10-14 审查 P1-6）。现在改成描述这里**做得到**的事，
      // 并把被折叠的那几条**随行进上**（rows），点开就展开 —— 不再永久不可达。
      // 措辞**不在服务端拼**（2026-10-14 i18n）：这里发的是事实（count + 被折的那几条），
      // 由客户端按当前语言渲染（lib/client.js 的 wsToolgroup）。以前这里写死中文，
      // 英文界面下这一行就是整段对话里唯一的一句中文。
      collapsed.push({
        kind: 'toolgroup', count: run.length - 6, time: run[4].time,
        rows: run.slice(4, -2),
      });
      collapsed.push(...run.slice(-2));
    }
    i = j;
  }
  return collapsed.length > limit ? collapsed.slice(-limit) : collapsed;
}

/**
 * 官方计划审批的**逐字常量**（dsh-plan-mode/lib/index.js:35-41）。
 * 这不是文案翻译问题：答案批次按 id 匹配（同文件 :287 `entry.id === REVIEW_ID`），
 * 选项按 label 匹配（:289 `item.selected[0] !== APPROVE_LABEL`），
 * 改一个字这次调用就结算不上 —— 用户在浮窗里点了 Approve，官方那边却仍挂着卡。
 */
const PLAN_REVIEW = {
  toolName: 'exit_plan_mode',
  id: 'plan-review',
  header: 'Plan review',
  question: 'Approve this plan and leave plan mode?',
  approve: 'Approve',
  decline: 'Keep planning',
  approveDescription: 'Leave plan mode; the plan is carried out from the next step.',
  declineDescription: 'Stay in plan mode; feedback goes back to the model.',
};

/** 计划正文的上限（码元）：真机实测一份 6,021（session-00001007 seq 453），与 DETAIL_MAX 同档。 */
const PLAN_MAX = DETAIL_MAX;
/**
 * 从会话事件里抽「向用户提问」的记录（`ask_user_question` 工具调用）。
 *
 * 为什么直接从**日志**读、不用官方 `userQuestions` 投影（用户 2026-10-08 报的
 * 「他提问的时候我在工作区看不到也收不到任何的提问信息」）：
 *   * 实测全库有 **16 次** `ask_user_question` 调用，日志里带完整问题
 *     （`{questions:[{id, header, question, options:[{label, description}]}]}`）；
 *   * 官方投影 `userQuestions` 只跟踪 `mode: "timed"` 的提问
 *     （dsh-user-questions/lib/types/projection.js:200-215 对非 timed 直接短路），
 *     而本机 `tool-ask-user` 没配 mode（默认 legacy）→ 投影**恒为空且不报错**，
 *     靠它做功能会静默失效。日志是唯一无配置依赖的来源。
 *
 * ⚠️ 2026-10-14 补：**计划审批也认**（exit_plan_mode，见下面 PLAN_REVIEW）。
 * 官方退出计划模式走的不是 ask_user_question 而是 userQuestions.ask 一张带整份计划的
 * 审批卡，旧写法只认 ask_user_question ⇒ 浮窗里既不出现这张卡、也读不到计划，
 * 而官方界面正等着用户批准（审查 P0-3「等于让用户盲签」）。
 * @param {Array} events - 已切掉继承前缀的事件。
 * @param {number} limit - 最多返回多少条（取尾部）。
 * @returns {Array<{id:string, callId:string, header:string, question:string,
 *   options:Array<{label:string,description:string}>, multi:boolean, time:number,
 *   answered:boolean, answer:string,
 *   planReview?:boolean, detail?:string, detailTruncated?:boolean}>}
 */
export function extractQuestions(events, limit = 20) {
  // callId → tool/result 里的答案批次（真实日志实测：已回答的提问都有 result，
  // content[0].text 是 `{"answers":[{"id":"ui","selected":["纯图标…"]}]}`）。
  const answersByCall = new Map();
  // 只有 answers 批次的才算「答了」；但**任何** tool/result 都意味着这次调用已结算
  // （计划审批选 Keep planning 时官方抛错结算，正文是一句说明、没有 answers 批次，
  //  dsh-plan-mode/lib/index.js:289-292）。所以额外记一份「结算过」的名单。
  const settledCalls = new Set();
  for (const event of events) {
    if (event?.type !== 'tool/result') continue;
    const callId = event.data?.message?.source?.callId ?? event.data?.message?.toolCallId;
    if (typeof callId !== 'string' || callId === '') continue;
    settledCalls.add(callId);
    const text = textOfBlocks(event.data?.message?.content);
    if (text === '') continue;
    let parsed;
    try { parsed = JSON.parse(text); } catch { continue; }
    if (Array.isArray(parsed?.answers)) answersByCall.set(callId, parsed.answers);
  }
  const out = [];
  for (const event of events) {
    if (event?.type !== EV_TOOL_CALL) continue;
    if (event.data?.name !== 'ask_user_question') continue;
    const args = parseToolArgs(event.data.arguments);
    const questions = Array.isArray(args?.questions) ? args.questions : [];
    const callId = typeof event.data.callId === 'string' ? event.data.callId : '';
    const batch = answersByCall.get(callId);
    for (const q of questions) {
      if (q === null || typeof q !== 'object') continue;
      const options = Array.isArray(q.options)
        ? q.options
          .filter((o) => o !== null && typeof o === 'object')
          .map((o) => ({
            label: clipLine(String(o.label ?? '')).slice(0, 200),
            description: clipLine(String(o.description ?? '')).slice(0, 400),
          }))
        : [];
      const qid = typeof q.id === 'string' ? q.id : '';
      // 这一题在批次里有答案记录 = 已回答（官方投影判据同形：answer batch → settled）。
      const item = Array.isArray(batch) ? batch.find((a) => a?.id === qid) : undefined;
      const selected = Array.isArray(item?.selected) ? item.selected.map((v) => clipLine(String(v)).slice(0, 200)) : [];
      const custom = typeof item?.custom === 'string' ? clipLine(item.custom).slice(0, 600) : '';
      // 普通提问也能带 detail：官方对**每一题**都渲 question.detail
      // （dsh-client-ui-user-questions/lib/client.js:1077-1082 的 MarkdownText，
      //  不分是不是计划审批）。这个字段此前被整个丢掉。
      // 与计划正文同一条纪律：**不压行**（那是 markdown）、有界但不静默截。
      const qDetail = typeof q.detail === 'string' ? q.detail : '';
      out.push({
        id: qid,
        callId,
        header: clipLine(String(q.header ?? '')).slice(0, 200),
        question: clipLine(String(q.question ?? '')).slice(0, 1200),
        ...(qDetail !== '' ? {
          detail: qDetail.length <= PLAN_MAX ? qDetail : sliceCodeUnitsSafely(qDetail, PLAN_MAX),
          ...(qDetail.length > PLAN_MAX ? { detailTruncated: true } : {}),
        } : {}),
        options,
        multi: q.multi_select === true,
        time: event.time ?? 0,
        answered: item !== undefined,
        answer: selected.length > 0 ? selected.join('、') : custom,
      });
    }
  }
  // ── 计划审批（2026-10-14 审查 P0-3）──────────────────────────────────────
  // 官方退出计划模式时**不是**调 ask_user_question，而是 userQuestions.ask 一张
  // 带 detail=整份计划 的审批卡（dsh-plan-mode/lib/index.js:254-298），前端把 detail
  // 用 MarkdownText 渲在选项之上（dsh-client-ui-user-questions/lib/client.js:1077-1080）。
  // 上面那个循环只认 ask_user_question，所以计划审批在浮窗里一条都不出现 ——
  // 用户在官方界面被要求批准一份计划，在工作区浮窗里既看不到这张卡、也看不到计划。
  // 计划的真值来源是这条 tool/call 的 arguments.plan（实扫 274 份会话，
  // session-00001007 seq 453 就是这么记的：arguments='{"plan":"# …"}'，长 6021）。
  for (const event of events) {
    if (event?.type !== EV_TOOL_CALL) continue;
    if (event.data?.name !== PLAN_REVIEW.toolName) continue;
    const args = parseToolArgs(event.data.arguments);
    const plan = typeof args?.plan === 'string' ? args.plan : '';
    // 解析不出来 / 没有 plan 就不造卡：宁可浮窗里少一张卡，也不画一张**没有计划内容**
    // 却挂着 Approve 的卡 —— 那正是「盲签」，比不显示更糟。
    if (plan.trim() === '') continue;
    const callId = typeof event.data.callId === 'string' ? event.data.callId : '';
    const batch = answersByCall.get(callId);
    const item = Array.isArray(batch) ? batch.find((a) => a?.id === PLAN_REVIEW.id) : undefined;
    const selected = Array.isArray(item?.selected) ? item.selected.map((v) => clipLine(String(v)).slice(0, 200)) : [];
    out.push({
      id: PLAN_REVIEW.id,
      callId,
      header: PLAN_REVIEW.header,
      question: PLAN_REVIEW.question,
      // 官方这两个选项的 description 原话（dsh-plan-mode/lib/index.js:269/:272）。
      options: [
        { label: PLAN_REVIEW.approve, description: PLAN_REVIEW.approveDescription },
        { label: PLAN_REVIEW.decline, description: PLAN_REVIEW.declineDescription },
      ],
      multi: false,
      time: event.time ?? 0,
      // 结算过就是已答完（批准走 answers、拒绝走 isError，两条都算）：
      // 留着可点的按钮等于邀请用户再点一次，那会再挂一张新审批卡。
      answered: settledCalls.has(callId),
      answer: selected.length > 0 ? selected.join('、') : '',
      planReview: true,
      // 计划**不压行**：它是 markdown，clipLine 会把换行压平成空格、标题语法当场失效
      // （同一类错误 2026-10-11 已经犯过一次，见上面 team 行的注释）。
      // 有界仍然要做，但用 sliceCodeUnitsSafely 保住换行。
      detail: plan.length <= PLAN_MAX ? plan : sliceCodeUnitsSafely(plan, PLAN_MAX),
      ...(plan.length > PLAN_MAX ? { detailTruncated: true } : {}),
    });
  }
  out.sort((a, b) => (a.time ?? 0) - (b.time ?? 0));
  return out.length > limit ? out.slice(-limit) : out;
}

/**
 * 兜底判据：没有 `source.kind` 的旧日志里，靠开头特征认出框架注入。
 * @param {string} text
 * @returns {boolean} true = 是注入，不该当对话显示。
 */
function looksLikeInjection(text) {
  const t = text.trimStart();
  return t.startsWith('<system-reminder>')
    || t.startsWith('Time sampled while preparing turn')
    || t.startsWith('Browser time zone');
}

/**
 * 派活简报（队员的第一条输入）算不算「对话」？——**不算**。
 *
 * 实测：`spawn_teammate` 派出去的队员，第一条 `user/message` 的 `source.kind` 是 `'user'`，
 * 但内容是**本插件自己生成的队员使命提示词**（「你是智能体团队的队员 "X"，角色 builder…」，
 * 见 lib/roster.js 的 TEAMMATE_CARD）。它是系统给模型的指令，不是人说的话 ——
 * 用户 2026-10-08 说的「不要放这些没用的什么记忆文件注入」正包括它。
 * 判据：source.kind === 'user' 且正文以本插件的简报开头标记起头。
 * @param {object} data - user/message 的 data。
 * @param {string} text - 已抽出的正文。
 * @returns {boolean}
 */
function isTeammateBriefing(data, text) {
  if (data?.source?.kind !== 'user') return false;
  const t = text.trimStart();
  return t.startsWith('<system-reminder>\n你是智能体团队的队员')
    || t.startsWith('你是智能体团队的队员')
    || /^<system-reminder>\s*你是智能体团队的队员/u.test(t);
}

/**
 * 只取 reasoning（思考）块的文本，拼一行。
 *
 * ── 为什么需要它（2026-10-10 用户报障：工作区「看不到回复」）────────────────────
 * 用户 `/team` 后中止了那一轮，DSH 落盘的 assistant/message 里 **content 只有一个
 * `reasoning` 块**（实测 session-00001008 seq=19：`[{type:'reasoning', text:<37428 字符>}]`，
 * `data.stream` 只有 2 条记录：`chunk/block-start(blockType:reasoning)` 与 `reasoning-chunks`）。
 * 而 `textOfBlocks` 只认 `type === 'text'`，于是返回空串 ⇒ 对话详情**整片空白**，
 * 用户看不到任何内容 —— 尽管模型确实产出了 3.7 万字的思考。
 *
 * 设计取舍：**不回退到把 reasoning 混进正文**（那会让正常回合的对话被思考淹没，
 * 也可能泄露不该展示的中间推理）。只在「这一条消息**没有** text 块」时才用 reasoning
 * 兜底，并且由调用方打上 `reasoning: true` 标记，让渲染层能如实区分。
 * @param {*} content - 消息 content（数组或字符串）。
 * @returns {string} reasoning 文本（没有则为空串）。
 */
function reasoningOfBlocks(content) {
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('\n').trim();
}

/**
 * 消息块数组里的全部 text 块拼一行。
 *
 * 非文本块默认只标形状（`[图片]`），因为**其它调用方**（工具参数摘要等）需要
 * 知道"这里有个非文本块"。但**对话行**不该用它标形状 ——
 * image 块已经由 pushImageRows 单独成行渲染成真图片了，再标一次会**重复显示**
 * （实测 session-0000100f seq=634：content 是 `[image, text]`，
 *  于是同一张图既有一条 image 行、又在文本里多出一个 `[图片]` 字面量）。
 *
 * 注意：**reasoning 块不在这里处理** —— 见 `reasoningOfBlocks` 的说明。
 * @param {*} content - 消息 content（数组或字符串）。
 * @param {{skipImages?:boolean}} [options] - `skipImages:true` = 不提图片占位（对话行用）。
 * @returns {string}
 */
function textOfBlocks(content, options) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const skipImages = options?.skipImages === true;
  const parts = [];
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'image' && !skipImages) parts.push('[图片]');
  }
  return parts.join('\n').trim();
}

function clipLine(text) {
  return clipText(text, LINE_MAX);
}

/** 尾部扫描窗口：最多读这么多事件来凑 limit 行（对话行密度远低于事件密度，够用且有界）。 */
const TAIL_WINDOW = 6000;

/**
 * 「哪些 (turn, step) 已经结算」的名单 —— 弹窗**流式覆盖层**的去重判据。
 *
 * 为什么在宿主算、而不是让前端从返回的行里推：extractConversation 会把连续超过 8 条的
 * 工具行折叠成一条计数行（「另有 N 项」），被吞掉的那些行的 turn/step 就不在返回结果里了。
 * 前端若只看返回的行，会以为「那一步还没落盘」，于是把已经结算的流式内容又画一遍
 * （同一段思考显示两次）。这里直接吃**完整事件**，与折叠无关，才是准的。
 *
 * 判据：assistant/message 与 tool/call 都在**整步结算时**才落盘（实测 session-0000100a
 * 的 seq 19/20 同一毫秒）⇒ 名单里出现过这个 (turn, step)，就等于那一步的流式内容已经
 * 全部进持久行，覆盖层该收回去。
 * @param {Array} events - 已切掉继承前缀的事件。
 * @returns {string[]} 形如 ['1:2', '1:3']。
 */
export function settledStepsOf(events) {
  const out = new Set();
  if (!Array.isArray(events)) return [];
  for (const event of events) {
    if (event?.type !== 'assistant/message' && event?.type !== 'tool/call') continue;
    const turn = event.data?.turn;
    const step = event.data?.step;
    if (typeof turn !== 'number' || typeof step !== 'number') continue;
    out.add(turn + ':' + step);
  }
  return [...out];
}

/**
 * 读一个会话的对话尾部（浮动窗口用）。**不**走折叠缓存：缓存里没有正文，
 * 而且画布刷新不该被正文读取拖慢，所以这是独立的按需 op。
 * 活体优先、持久兜底（宿主重启后队员没有活体 agent，但日志还在 —— 与 statsForSession 同理）。
 * @param {string} sessionId - 域服务给的成员 id（裸 uuid）。
 * @param {object|undefined} session - 活体 Session；undefined = 此刻没有活体 agent。
 * @param {object|undefined} persistence - ctx.sessionPersistence（缺了如实降级）。
 * @param {number} limit - 行数上限。
 * @returns {Promise<{rows:Array, note?:string}>}
 */
export async function readConversationTail(sessionId, session, persistence, limit = 120) {
  const capped = Math.max(1, Math.min(400, Number(limit) || 120));
  if (session !== undefined && session !== null
    && typeof session.eventAt === 'function' && typeof session.seq === 'number') {
    const end = session.seq;
    // ⚠️ 下界必须 ≥ 本会话自己的起点：fork 队员的日志开头是**父会话历史的整段拷贝**
    // （实测 visual-critic-wxd 的 884 条前缀里含 47 条 Lead 的 user/message 与 68 条 team/message，
    // 而它自己的只有 2 条 / 0 条）。不切前缀 → 浮窗里显示的是 **Lead 的对话**。
    // 持久路径本来就用 handle.inheritedEventCount 切了，两条路径必须同口径。
    const ownStart = ownStartSeq(session);
    const from = Math.max(ownStart, end - TAIL_WINDOW);
    const events = [];
    for (let seq = from; seq < end; seq += 1) {
      const event = session.eventAt(seq);
      if (event !== undefined) events.push(event);
    }
    // 「本步还在生成」信号（2026-10-12 用户报「弹窗与官方聊天框不同步/有时差」的另一半）：
    // assistant/message 在**步骤完成时**才落日志，长步骤期间官方界面在流式打字，
    // 事件日志里却什么都没有 —— 抽屉唯一的诚实做法是把「正在生成」如实标出来，
    // 而不是让用户对着静默的对话区以为队员罢工了。
    const pending = events.length > 0 && events[events.length - 1]?.type === 'step/start';
    // 活体路径逐 seq 读 session.eventAt，恒为最新 ⇒ 年龄 0（与兜底那条路的字段同形，
    // 调用方不用判「有没有这个键」）。
    return { rows: extractConversation(events, capped), pending, settledSteps: settledStepsOf(events), snapshotAgeMs: 0 };
  }
  if (persistence === undefined || persistence === null || typeof persistence.open !== 'function') {
    return { rows: [], note: `会话 ${sessionId} 没有活体 agent，且 sessionPersistence 不可用：对话读不到`, snapshotAgeMs: 0 };
  }
  try {
    // 与 statsForSession 共用同一份解码快照：浮窗每 1.2 秒补拉一次正文，
    // 若各自 open+read 一次，同一份大日志会被反复全量解压（实测单次 397 ms）。
    const snapshot = await readColdLog(persistence, sessionId);
    if (snapshot === undefined) throw new Error('冷日志快照不可用');
    const all = snapshot.events;
    const own = all.slice(ownStartOfEvents(all, snapshot.inheritedEventCount));
    const tail = own.length > TAIL_WINDOW ? own.slice(-TAIL_WINDOW) : own;
    const readAt = Number(snapshot.readAt);
    return {
      rows: extractConversation(tail, capped), pending: false, settledSteps: settledStepsOf(own),
      // 这条路是「没有活体 agent」的兜底，数据可能来自 COLD_LOG_TTL_MS 的缓存。
      // 如实把年龄带出去（0 = 刚读盘），让前端能在抽屉上标一句「数据可能落后 N 秒」
      // 而不是让用户以为它和官方聊天框同帧（内部审计稿 的 P1-2）。
      snapshotAgeMs: Number.isFinite(readAt) ? Math.max(0, Date.now() - readAt) : 0,
    };
  } catch (error) {
    return { rows: [], note: `会话 ${sessionId} 的持久日志读取失败：${String(error?.message ?? error)}` };
  }
}
