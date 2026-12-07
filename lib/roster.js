// 调度模式智能体团队 —— 角色表与配置模型（共享模块，无外部依赖）
//
// 本文件是 host 半、preset 半、client 半三方共用的**唯一真值**：
//   * 角色 id 表（队员名必须由它推导，见 deriveRole）
//   * 配置文件形状与净化（sanitizeConfig）
//   * 角色 → LLM 路由解析（resolveRoleRoute）
//   * 队员命名（nextTeammateName）与名字校验（isValidTeammateName）
//   * 队员的能力面常量（MEMBER_TEAM_TOOL_NAMES / TEAMMATE_TOOL_DENY / TEAMMATE_SECTION_MUTES）
//
// 任何对角色 id 的改动都会同时影响：模型/强度配置页、spawn_teammate 校验、
// 角色表提示词段、drift-check 与 selftest。改前先看 MAINTAINER-NOTES.md。

import { KEEPALIVE_MODES, clampIntervalSeconds } from './cache.js';

/** 配置文件格式版本。结构不兼容变更时必须 +1，并在 sanitizeConfig 里做迁移。 */
export const CONFIG_VERSION = 1;

/** 配置文件路径（相对 DSH 主目录）。 */
export const CONFIG_FILENAME = 'dispatch-agent-team.json';

/** 队员专用结构化汇报工具名（Lead 不注册；见 MEMBER_TEAM_TOOL_NAMES 的注释）。 */
export const REPORT_TOOL_NAME = 'report_result';

/**
 * 本插件**自己加的** Lead 专属工具名（不属于官方那九个，所以不进 TEAM_TOOL_NAMES —— 那张表
 * 是与官方工具面逐名对齐的镜子，drift-check 靠它发现官方改名）。
 *
 * `wake_teammate`：把一个**因输出上限被截断而停下**的队员叫醒续写。
 * 依据（截图 2026-10-01 + 会话日志）：一些第三方模型会撞输出上限，turn 直接结束、状态变
 * inactive，`report_result` 也没发出来；此前只能由用户在输入框里手打「继续」。这个工具把
 * 「续写」这件事交给 Lead，并固定措辞（从断点续、不重头再来、立刻汇报）。
 */
export const WAKE_TOOL_NAME = 'wake_teammate';

/**
 * 自动唤醒档（用户 2026-12-07 第九轮需求，逐字）：
 * 「我希望这个地方可以设置一下优先让lead唤醒模型！因为这个报错并不是说这个队员没用了什么的」
 *
 * ── 为什么需要「设置」（而不是把提示写死）──────────────────────────────────────
 * 第八轮已经让 Lead **看见**「可以救活」（list_agents / wait_agent 的诊断）。但真机重放证明
 * 那不够：Lead 在 seq=868 写下「task-2 仍是 in_progress（builder-client 输出中断，没 complete）。
 * **我要接管它**」，随即 reassign 给自己、最后自己 complete（seq=869 / 1980）。
 * 也就是说，光给判据，它仍可能读成「这活儿归我了」。用户要的是**机制**，不是又一句提示。
 *
 * ── 三档（默认 always）──────────────────────────────────────────────────────────
 *   * `always`：队员因**可重试的一次性错误**停下时，插件**代表 Lead** 立刻唤醒它续写一轮。
 *     与 `wake_teammate` 走同一条投递通道、同一句续写措辞（见 playbook.wakeInstruction），
 *     只是不需要 Lead 先想到。失败会降级为「只提示」并记诊断，绝不静默吞掉。
 *   * `offer`：不自动投递，只在诊断里给「可以救活」（= 第八轮的行为，保留给想手动控的团队）。
 *   * `off`：连提示都不加（完全回到旧行为）。
 *
 * 为什么默认 `always`：这类失败**不是队员的错**（它写的参数被丢弃，上下文还在它脑子里），
 * 而 Lead 从零接手要重读一遍全部材料；用户的原意就是「优先让它自己重试」。
 */
export const AUTO_WAKE_MODES = Object.freeze(['always', 'offer', 'off']);

/** 自动唤醒的默认档（用户要求「优先唤醒」）。 */
export const AUTO_WAKE_DEFAULT = 'always';

/**
 * 读一份配置的自动唤醒档（坏值一律按默认档处理，绝不返回奇怪字符串）。
 * @param config - 已净化或未净化的配置。
 * @returns {'always'|'offer'|'off'}
 */
export function autoWakeMode(config) {
  const raw = config?.autoWake;
  return AUTO_WAKE_MODES.includes(raw) ? raw : AUTO_WAKE_DEFAULT;
}

/**
 * 自动唤醒的**次数上限**（每名队员、每个"失败周期"内）。
 *
 * 为什么必须有上限：可重试错误若连续复现（模型真的写不出合法 JSON），
 * 自动唤醒就会变成**无限烧钱循环**。用户说的是「优先唤醒」，不是「无限重试」。
 * 到达上限后降级为提示，把决定权交回 Lead。
 */
export const AUTO_WAKE_MAX = 2;

/**
 * `broadcast_message`：Lead 一次把同一条消息发给多个队员。
 * 依据（2026-10-04 审查 §8 建议 B，真实会话日志取证）：某可视交付任务会话里 Lead 对 4 个 builder
 * **逐条 send_message 同一份协议变更**（seq 544/547/550、400/404/408），纯重复且会漏发。
 * 它不是新的域语义：内部就是对每个目标调用官方 sendMessage。
 */
export const BROADCAST_TOOL_NAME = 'broadcast_message';

/**
 * `ask_lead`：队员在任务**中途**向 Lead 提一个需要拍板的问题（区别于 report_result 的交付时判定）。
 * 依据（2026-10-04 审查 §8 建议 C + P2-30）：官方挡掉了队员的 ask_user_question
 * （dsh-user-questions/lib/index.js:531-535 抛 DELEGATED_CALLER），而 TEAMMATE_CARD 的纪律是
 * 「有问题停下来报告给 Lead」；此前队员只有自由文本 send_message，Lead 无法机器区分
 * 「进度汇报」与「我在等你拍板」。
 */
export const ASK_LEAD_TOOL_NAME = 'ask_lead';

/**
 * `handoff_evidence`：**队员 → 另一名队员**投递一份可复算的取证包。
 *
 * ── 为什么需要它（用户 2026-12-04 需求，逐字）──────────────────────────────────
 * 「现在整个项目可以 lead 和各个队员之间发消息，能不能加上队员之间发消息呢？比如落地执行者
 *  把自己的日志以及自己执行的思路等等发给审查者，这样审查者就可以直接抓代码实测以及
 *  落地者的日志，还有信息等等直捣黄龙，审查出真的有问题的地方并就行修复指令的精准攥写」
 *
 * ── 为什么不能直接用 send_message（这才是本工具存在的唯一理由）────────────────────
 * 官方的 sendMessage 走 `subagents.sendMessage`，**技术上一开始就允许队员互发**：
 *   * `resolveName(caller, name)` 从 **treeRootOf(caller)** 解析（dsh-subagent/src/index.ts:331-343，
 *     内部 `rootOf(caller)` → manager.ts:509-522），所以名字是**全树可达**的；
 *   * `sendMessage(sender, targetId, ...)` 只拒「发给自己的 id」（manager.ts:570-571），
 *     不要求 sender 是 target 的祖先，也不要求是 Lead。
 * 真正卡住的是**它不知道队友叫什么**：我们自己的 `list_agents` 把 `caller` 当树根去枚举
 * （team-api.js 的 listMembers），队员拿到的名单里只有它自己 —— 已于 2026-12-04 修好。
 *
 * 但「知道名字」还不够。用户要的不是「发一句话」，是**让审查者能直捣黄龙**：
 * 落地者必须能把「我改了什么、跑了什么、输出是什么、卡在哪」以**结构化、可复算**的形式交出去，
 * 而不是一段散文。散文到审查者手里就变成了「它说它测过了」，那正是本插件反复在治的病
 * （见 TEAMMATE_CARD「验收命令原样跑一次」「报告即交付」）。
 *
 * 所以 `handoff_evidence` = 官方 sendMessage 的**载荷规范化**（不新增任何域语义）：
 *   * 必填 `claims`（它声称做成了什么）与 `commands`（它真跑过的命令+真实输出）；
 *   * 可选 `logs`（落盘路径 + 摘要，不把整段日志灌进对方上下文）；
 *   * 可选 `concerns`（自己觉得可疑、要审查者重点看的地方 —— 这是「精准攥写修复指令」的输入）。
 * 生成一条**自带编号与结论摘要**的消息正文，让审查者拿到的第一步就是「该复算哪几条」。
 */
export const HANDOFF_TOOL_NAME = 'handoff_evidence';

/** `handoff_evidence` 每个字段的上限（与 REPORT_LIMITS 同口径：不把整份日志塞进一条消息）。 */
export const HANDOFF_LIMITS = Object.freeze({
  claimItem: 600,
  claimCount: 20,
  commandItem: 900,
  commandCount: 20,
  outputChars: 1200,
  logPath: 400,
  logNote: 400,
  logCount: 10,
  concernItem: 600,
  concernCount: 12,
  summary: 1200,
});

/**
 * 占位判据的三档词表（导出以便闸门直接测，不必复制一份字面量）。
 *
 * ── 为什么必须是三档，而不是一张表（2026-12-04 两轮真机实测）────────────────────
 * 第一版是**单表纯子串匹配**，真机当场误判：
 *   Lead 发了一份 commands.output 全是**真跑回显**的包 —— `node -v` 得 v24.14.1、
 *   `Select-String -Pattern "占位"` 得源码注释片段、`git log` 得 "add PLACEHOLDER handling"。
 *   返回值却报 placeholderCommands: 2/3。根因：`占位 / TODO / PLACEHOLDER / 示意 / 待补`
 *   是**普通词汇**，真实回显里到处都是（grep 命中注释、git log、测试名、文档）。
 * 第二版改成「强词位置无关 + 弱词需自述语境（带指示代词/行首/整行只有该词）」，
 *   仍然误判 2 条，因为自述语境那一档的**指示词太宽**：
 *     · 回显里天然有「需自己重跑」（它就是本插件源码里的注释文字）；
 *     · 回显里天然有「TODO」，而同一行恰好有「这条」——于是被当成自述。
 * 第三版（当前）把判据换成**结构判据**，不再靠词表堆语境：
 *   ① 强陈述：本身就是「没跑」的断言（预期回显/示例输出/没有真跑…）→ 位置无关；
 *   ② 第一人称：仅限**短文本**（长文里的「我没有」是叙述，不是标注）；
 *   ③ 弱词：只有**整段去掉标点后恰好只剩这个词**才算 —— grep 命中一行永远过不了这关。
 * 实测：16 条真实回显 0 误判、17 条真实/构造占位 0 漏判（两轮会话全部 handoff 载荷重放）。
 *
 * 取舍方向仍然是「宁可漏判，也不误判」：误判会让真跑过的人被要求重跑一轮，
 * 而漏判最坏只是审查者多问一句。
 */
export const STRONG_PLACEHOLDER_MARKERS = Object.freeze([
  '预期回显', '预期输出', '预期结果',
  '示例输出',
]);

/** 第一人称自述词（只在 ≤ FIRST_PERSON_LIMIT 的短文本里认）。 */
export const FIRST_PERSON_MARKERS = Object.freeze([
  '我没有真跑', '我没真跑', '我还没跑',
  '我没有执行', '我没执行', '我未执行', '我未真跑',
  // 不带「我」但明确是「没跑」的短标注：只在短文本里认，长文里可能是叙述别人的事。
  '没有真跑', '没真跑', '未真跑', '没有执行', '未执行',
]);

/** 弱词：普通词汇，只有整段恰好只剩它时才算占位。 */
export const WEAK_PLACEHOLDER_MARKERS = Object.freeze([
  '占位', 'TODO', 'PLACEHOLDER', '示意', '待补',
]);

/** 第一人称自述的文本长度上限（字符）。 */
export const FIRST_PERSON_LIMIT = 200;

/**
 * 弱词判据要去掉的字符：括号、各种标点、列表符。**空格不删**。
 *
 * ── 为什么空格不能删（2026-12-04 第二轮真机，第三次修正）──────────────────────
 * 前一版把空格也删了，于是 `abc 占位 xyz` 去掉空格后正好是「占位」→ 被判成占位。
 * 这类输入在真机上真的出现过：Lead 的探针包就是 `abc 占位 xyz`，
 * 用来验证「裸占位不算自述」。所以空格必须留着，判据只能是「整段恰好等于该词」。
 */
const BARE_STRIP_CHARS = ["(",")","（","）","[","]","【","】",":","：",",","，",".","。","!","！","?","？","-","—","_","/","\\\\","|","\"","'","`","*","•",">"];
/** 由字符表构造，避免手写正则字面量时的多层转义错误。 */
export const BARE_STRIP_RE = new RegExp('[' + BARE_STRIP_CHARS.map((c) => c.replace(/[\\\]\^\-]/g, (m) => '\\' + m)).join('') + ']', 'gu');
/**
 * 判断一条 command 的 output 到底算不算**实证** —— 自报优先，启发式兜底。
 *
 * ── 为什么必须让发件人自报（2026-12-04 第三轮，用户裁决）────────────────────────
 * `placeholderMarker` 连出三版：第一版纯子串匹配误判；第二版加「自述语境」仍误判；
 * 第三版收紧到「整段恰好只剩那个词」才立住，代价是 `TODO 等它跑完再填` 这种真实写法漏判。
 * 两版被真机证伪、第三版靠收紧到极致才立住 —— 这本身就说明**启发式这条路在打滑**：
 * 它要猜「发件人是不是在自述没跑」，而那是发件人**自己知道**的事，不该由工具猜。
 *
 * 所以改成两档：
 *   * `ran` 明确给了 → **它就是唯一真值**，启发式完全不参与（false 零歧义，true 也不许被误判）；
 *   * `ran` 没给 → 退回启发式（`placeholderMarker`），并在返回值里点明「这是猜的」，
 *     提示发件人下次直接写 `ran`。启发式只当兜底，不再当主判据。
 *
 * 这样「漏判 TODO 等它跑完再填」不再是缺陷：发件人写 `ran: false` 就零歧义；
 * 没写才轮到猜，而返回值会告诉它「我猜了，你可以直接说」。
 *
 * @param command - 已规范化的 commands[] 项（`{command, output, cwd?, ran?}`）。
 * @returns `{ran:boolean, source:'declared'|'heuristic', marker:string}`
 *   —— `marker` 只在 heuristic 档有意义（命中的判据词）。
 */
export function commandRan(command) {
  const entry = command !== null && typeof command === 'object' ? command : {};
  const declared = entry.ran;
  if (typeof declared === 'boolean') {
    // 自报优先：声明 false 时不再跑启发式（用户明确说「这是预期」，工具不许反驳）；
    // 声明 true 时也不跑（他说真跑过就是真跑过，启发式没有资格推翻）。
    return { ran: declared, source: 'declared', marker: '' };
  }
  const marker = placeholderMarker(entry.output);
  return { ran: marker === '', source: 'heuristic', marker };
}

/**
 * 判断一条 commands[].output 是不是**自称占位**（没真跑）而不是真实回显。
 *
 * 工具没有执行权、验不了输出真假，但它认得**自称** —— 而「预期回显 / 示例输出 /
 * 我没有真跑」这类自述，恰好是审查者最该被提前告知的东西。
 *
 * @param output - commands[].output 原文。
 * @returns 命中的判据词；没命中返回空串。
 */
export function placeholderMarker(output) {
  const text = typeof output === 'string' ? output : '';
  if (text.trim() === '') return '';
  // ① 强陈述：本身就是「没跑」的断言，出现在哪都算。
  for (const marker of STRONG_PLACEHOLDER_MARKERS) {
    if (text.includes(marker)) return marker;
  }
  // ② 第一人称自述：只在**短文本**里认。
  // 为什么限长：长报告里出现「我没有真跑」可能是在**叙述别人的事**或引用旧报告，
  // 而真正的标注一定很短（它就在 output 那一格里）。200 字符覆盖实测全部真实标注。
  if (text.length <= FIRST_PERSON_LIMIT) {
    for (const marker of FIRST_PERSON_MARKERS) {
      if (text.includes(marker)) return marker;
    }
  }
  // ③ 弱词（普通词汇）：只有**整段几乎就是那个词**时才算。
  // ⚠️ 这一档是本函数最容易写错的地方，改动前先读上面的实测记录。
  // 严格判据：去掉标点（**空格保留**）并 trim 后，整段必须恰好等于那个弱词。
  const bare = text.replace(BARE_STRIP_RE, '').trim();
  for (const marker of WEAK_PLACEHOLDER_MARKERS) {
    if (bare === marker) return marker;
  }
  return '';
}

/**
 * 固定前缀：让 Lead 一眼分清「等决策的提问」与进度消息。官方投递框架只给发件人
 * （dsh-experimental-agent-team/lib/index.js:971-976），没有类型位，所以前缀由我们自己加。
 * @param question - 队员的问题正文（调用方已去空白/限长）。
 * @param blocking - false = 队员继续做不受影响的部分；其余（含 undefined）= 停下等答复。
 * @returns 投递给 lead 的消息正文。
 */
export function askLeadMessage(question, blocking) {
  const text = typeof question === 'string' ? question.trim() : '';
  const head = blocking === false ? '[可继续][需 Lead 决策]' : '[阻塞·等答复][需 Lead 决策]';
  return head + ' ' + (text === '' ? '（队员没有写清问题，请让它补充）' : text);
}

/**
 * 截断标志的固定诊断文本（由 list_agents 附给「上一轮撞输出上限、且没有交付报告」的队员行）。
 * 放进 diagnostics 数组而不是新增字段：那个字段官方 schema 里已有（MEMBER_VIEW_SCHEMA），
 * 不用改 Lead 的工具目录（工具 schema 属于请求前缀，能不变更就不变更）。
 */
export const TRUNCATED_DIAGNOSTIC = '上一轮 turn 因输出上限结束且未交付 report_result：用 wake_teammate 叫它从断点续写。';

/**
 * 规划一次广播的目标（纯函数，可单测）。
 *
 * 为什么默认只发给 **running** 的队员（2026-10-04 审查 §8 建议 B 的成本警告）：
 * 官方 send_message 对 inactive 目标会**启动/唤醒一个新的 turn**
 * （dsh-experimental-agent-team 的投递链：dispatchOnce → steerHostSubagentPrompt →
 * deliverFollowup 的 coldResume），所以「广播给全体队员」实际会把所有停着的队员都拉起来干活，
 * 与 Lead 的成本预期直接冲突。要那种效果必须显式 includeInactive=true。
 * 但**显式点名**的目标不受这条限制：点名本身就是 Lead 的明确决定（等价于对它单独 send_message），
 * 再拦一次只会让工具变得不可预测。
 *
 * @param members - listMembers 风格的行（{name, role, status}），可含 lead 伪行。
 * @param options - {targets?, includeInactive?, callerName?}。
 * @returns {{targets:string[], skipped:{target:string, reason:string}[]}}
 */
export function planBroadcastTargets(members, options = {}) {
  const rows = Array.isArray(members) ? members : [];
  const includeInactive = options.includeInactive === true;
  const callerName = typeof options.callerName === 'string' ? options.callerName.trim() : '';
  const requested = Array.isArray(options.targets) && options.targets.length > 0
    ? options.targets.map((item) => (typeof item === 'string' ? item.trim() : '')).filter((item) => item !== '')
    : null;
  const skipped = [];
  const targets = [];
  const seen = new Set();
  const byName = new Map(rows.map((row) => [String(row?.name ?? ''), row]));
  const consider = (row, explicit) => {
    const name = String(row?.name ?? '');
    if (name === '') return;
    if (seen.has(name)) return;
    seen.add(name);
    if (row?.role !== 'teammate') { skipped.push({ target: name, reason: '不是队员（lead 伪行或无名字）' }); return; }
    if (callerName !== '' && name === callerName) { skipped.push({ target: name, reason: '官方禁止给自己发消息（TEAM_SELF_MESSAGE）' }); return; }
    // 显式点名 = Lead 已经做出选择，与它直接对该队员调 send_message 等价，不再二次拦截；
    // 闸门只管**未点名（广播全体）**时的意外唤醒 —— 那才是 Lead 没意识到的成本。
    if (explicit !== true && !includeInactive && row?.status !== 'running' && row?.status !== 'provisioning') {
      skipped.push({ target: name, reason: `状态是 ${String(row?.status ?? '未知')}，广播默认不唤醒停着的队员（会额外开 turn）；确有其事请带 includeInactive=true 重发` });
      return;
    }
    targets.push(name);
  };
  if (requested === null) {
    for (const row of rows) consider(row, false);
  } else {
    for (const name of requested) {
      // 名字优先；名字对不上再按 agent id 认（与 lib/tools.js 的 resolveTarget 同一兼容策略：
      // 官方 subagent-control 的同名工具用 agent_id，会话里出现过那个形状，模型会照抄）。
      const row = byName.get(name) ?? rows.find((candidate) => candidate?.id === name);
      if (row === undefined) { skipped.push({ target: name, reason: '名单里没有这个队员（名字或 id 都对不上，用 list_agents 查）' }); continue; }
      consider(row, true);
    }
  }
  return { targets, skipped };
}

/**
 * 广播文案的**单目标点名探测**（纯函数，可单测）。
 *
 * 2026-11-10 真机取证（session-00933fdf seq=1611）：Lead 想给 **builder-chain-c 一个人**发
 * 「你上次被中断了，去补交付」，但它调的是 `broadcast_message` 且**没写 targets**
 * —— 于是这条本该只给一个人的指令，发给了当时 **7 个**在跑的队员（还带了 include_inactive），
 * 把本来没活的队员全拉起来干活。其中 verify-b1 收到后正确地判定「这不是我的活」并报 blocked，
 * Lead 只好再发一条「【撤销·误唤醒】……请立即停止工作」——一来一回烧掉好几轮。
 *
 * 判据只用**文案自身的形状**，不看目标数：
 *   文案里点名了某几个队员、同时又要求"其他人忽略/不是给你的"——那就是**定向指令**，
 *   走 broadcast 又不给 targets 一定是用错了工具。
 * 这是"提醒"不是"拦截"：工具照常执行（Lead 可能确实要告全体），但返回值里带一条
 * 可执行的 diagnostics，让它下次直接 send_message。
 * @param message - 广播正文。
 * @param memberNames - 当前在册队员名（用来判断"文案点的是不是队员"）。
 * @returns {string} 提醒文本；不像定向指令时返回空串。
 */
export function broadcastTargetingHint(message, memberNames) {
  const text = typeof message === 'string' ? message : '';
  if (text === '') return '';
  const names = (Array.isArray(memberNames) ? memberNames : [])
    .filter((name) => typeof name === 'string' && name !== '');
  const mentioned = names.filter((name) => text.includes(name));
  if (mentioned.length === 0) return '';
  // "其他人忽略 / 不是给你的 / 只给 X" 这类措辞 = 明确只针对某几个人。
  const exclusive = /其他人(请)?忽略|其他队员忽略|不是给你的|只给|仅限|不要执行|别人不用/.test(text);
  if (!exclusive) return '';
  return '这条文案点名了 ' + mentioned.join('、') + '，并写明"其他人忽略"——它是**定向指令**，'
    + '但这次走的是 broadcast（不带 targets 就会发给所有在跑/被 include_inactive 拉起的队员）。'
    + '收件人会被误唤醒并烧掉一整轮。只给这几个人发请改用 send_message（或 broadcast 带上 targets）。';
}
/**
 * Lead 的团队工具名单：官方九个 + 本插件为 Lead 另加的三个（wake_teammate / broadcast_message / handoff_evidence）。
 * Lead 的安装传这个名字表（不传 undefined），于是名单本身就是「Lead 能看见什么」的唯一真值。
 */
export const LEAD_TEAM_TOOL_NAMES = Object.freeze([
  'spawn_teammate',
  'send_message',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  WAKE_TOOL_NAME,
  BROADCAST_TOOL_NAME,
  // Lead 也能用同一个工具把取证包投给某个审查者（例如它自己接管后做了修复、要让
  // red-team 独立复核）。语义与队员侧完全相同，只是发件人不同。
  HANDOFF_TOOL_NAME,
]);

/**
 * 把「上一轮撞了输出上限且没交付」的队员行附上一条固定诊断（纯函数，可单测）。
 *
 * 为什么走 diagnostics 而不是新增字段（2026-10-04 审查 §8 建议 A）：
 *   * `diagnostics` 本来就在成员行的 schema 里（官方 listMembers 用它放创建失败原因），
 *     不新增字段 = 不动 Lead 的工具目录 = 不动每次请求的缓存前缀；
 *   * 截断这件事的真实来源是官方 turn/end 的 reason.kind === 'max-tokens'
 *     （dsh-agent-loop/lib/index.js:1151 产生、:979 turn 内聚合、:1027-1030 写入事件），
 *     插件在宿主 ctx 上监听 session/event 记账（官方 agent-team 自己就是这么用的：
 *     dsh-experimental-agent-team/lib/index.js:1720-1722）。
 *
 * @param rows - 官方 listMembers 的原始行（含 id/role/diagnostics）。
 * @param truncatedIds - 被判定截断的 agent id 集合（Set 或数组）。
 * @returns 新数组；被标记的行拿到一份新的 diagnostics，**不修改入参**。
 */
export function annotateTruncatedMembers(rows, truncatedIds) {
  const flagged = truncatedIds instanceof Set ? truncatedIds : new Set(Array.isArray(truncatedIds) ? truncatedIds : []);
  const list = Array.isArray(rows) ? rows : [];
  if (flagged.size === 0) return [...list];
  return list.map((row) => {
    if (row === null || typeof row !== 'object') return row;
    if (row.role !== 'teammate' || !flagged.has(row.id)) return row;
    const current = Array.isArray(row.diagnostics) ? row.diagnostics : [];
    if (current.includes(TRUNCATED_DIAGNOSTIC)) return row;
    return { ...row, diagnostics: [...current, TRUNCATED_DIAGNOSTIC] };
  });
}

/**
 * 重试标志的固定前缀（由 list_agents 附给「最近一次请求被宿主自动重试过」的队员行）。
 *
 * 与 TRUNCATED_DIAGNOSTIC 同法：放进成员行**已有**的 diagnostics 字段，不新增字段
 * ——新增字段就是改 Lead 的工具目录，也就是动每次请求的缓存前缀。
 * 为什么值得让 Lead 看见：宿主本来就在自动退避，而插件此前把 llm/retry 整个丢掉，
 * 于是「被限流打死的队员」与「干完了忘了交报告的队员」在状态面上长得一模一样。
 * 只报事实（失败码 / 线路 / 第几次 / 等了多久），不替 Lead 推断该不该采取行动。
 */
export const RETRY_DIAGNOSTIC_PREFIX = '最近一次请求被宿主自动重试：';

/**
 * 把有重试记录的队员行附上一条诊断（纯函数，可单测）。
 *
 * @param rows - 官方 listMembers 的原始行（含 id/role/diagnostics）。
 * @param retryBy - agentId → 摘要文本（Map 或普通对象）；空 = 原样返回。
 * @returns 新数组；被标注的行拿到一份新的 diagnostics，**不修改入参**。
 */
export function annotateRetriedMembers(rows, retryBy) {
  const list = Array.isArray(rows) ? rows : [];
  const lookup = retryBy instanceof Map ? retryBy : new Map(Object.entries(retryBy ?? {}));
  if (lookup.size === 0) return [...list];
  return list.map((row) => {
    if (row === null || typeof row !== 'object') return row;
    if (row.role !== 'teammate') return row;
    const summary = lookup.get(row.id);
    if (typeof summary !== 'string' || summary === '') return row;
    const note = RETRY_DIAGNOSTIC_PREFIX + summary;
    const current = Array.isArray(row.diagnostics) ? row.diagnostics : [];
    if (current.includes(note)) return row;
    return { ...row, diagnostics: [...current, note] };
  });
}

/**
 * 「最近一次 turn 以错误结束」的固定前缀（由 list_agents 附给该队员行）。
 *
 * ── 为什么必须有它（2026-11-15 第六轮真机 session-987dedcf）────────────────
 * 第六轮 Lead 关闭团队时，两个正在跑的队员当场死掉。它们留下的是：
 *   turn/end {"kind":"error","error":{"message":"The selected tool executor is unavailable. …"}}
 * 而 Lead 在 list_agents 里只看到 `status:"inactive"` —— 与「干完在等验收」一模一样。
 * 它自己在报告里点破了这一点：
 *   「它把这当成'队员还没交付'，而不是'队员已经不在了'。这两种情况需要不同处理，
 *     但插件分不清。」
 * 顺带把「僵尸任务」也解释清楚了：队员以错误死掉时**不会** complete / release 它
 * 名下的任务，于是任务永久挂在 in_progress + 保留 owner，只能人肉清理。
 * 把失败如实标出来，Lead 至少知道该去 release，而不是干等一个已经不存在的人。
 *
 * 与 TRUNCATED_DIAGNOSTIC 同法：只写成员行**已有**的 diagnostics 字段，不新增字段
 * —— 新增字段就是改 Lead 的工具目录，也就是动每次请求的缓存前缀。
 */
export const TURN_FAILED_DIAGNOSTIC_PREFIX = '最近一次 turn 以错误结束（它没有正常收尾，名下任务不会自己闭环）：';

/**
 * 可重试的 turn/end 错误码（官方 agent-loop 的 `reason.error.code`）。
 *
 * ── 为什么是这几个（2026-12-07 第八轮，真机 session-89e330f4 取证）───────────────
 * `TOOL_ARGS_INVALID`：模型把工具参数写成了非法 JSON，**本次调用被丢弃，重试即可**。
 *   这正是用户投诉的那一次（队员 1da74926，report_result 5205 字符）。
 * 单独成表而不是内联到判定里：将来官方补新码只需改这里，判定逻辑不动。
 *
 * ⚠️ 故意**不含** `TOOL_EXECUTOR_UNAVAILABLE` 一类的真死法（2026-11-15 第六轮：
 * 关团把执行器抽走，那个队员是真的没了，唤醒只会再失败一次）。
 */
export const RETRIABLE_TURN_END_CODES = new Set(['TOOL_ARGS_INVALID']);

/**
 * 没有错误码时的正文特征（老宿主 / rc.2 只给 message）。
 *
 * 只收「参数非法 / JSON 解析失败」这一族的**稳定片段**：它们是 agent-loop 在
 * 丢弃一次工具调用时写下的固定措辞，不是模型的自由文本。
 * 故意不写「JSON」单独一个词——上下文压缩、读文件等正常步骤也会提到 JSON。
 */
export const RETRIABLE_TURN_END_HINTS = Object.freeze([
  '不是合法 JSON',
  '工具参数不是合法 JSON',
  'invalid JSON',
  '不是输出 token 上限',
]);

/**
 * 可重试档的行动指引，直接拼在 TURN_FAILED_DIAGNOSTIC_PREFIX 那句后面。
 *
 * 措辞刻意与用户的原意一致（「这个报错并不是说这个队员没用了」），并给出**动作**：
 * 先 wake，别急着 release / 自己接手。它必须短——这条进 Lead 的每次 list_agents。
 */
export const RETRIABLE_TURN_END_SUFFIX = ' —— 这是可重试的一次性错误（工具参数写坏、调用被丢弃），'
  + '不是它没用了，也不是输出上限：先 wake_teammate 让它自己重试一次（任务还挂在它名下时更该如此），'
  + '别急着 release 任务或自己接手；连续两次以上同样报错才考虑换模型或拆分它那一步的跨度。';

/** 「这个失败是可以唤醒救活的」提示前缀（由 wait_agent / list_agents 附给 Lead）。 */
export const RETRIABLE_STALL_PREFIX = '可以救活 ';

/**
 * 把「以可重试错误停下」的队员 + 被他**卡在名下**的任务，翻译成 Lead 能直接动手的一句话。
 *
 * ── 为什么需要它（2026-12-07 第八轮，用户投诉的第二个根因）────────────────────────
 * 只给队员行加一条 diagnostics（见 annotateFailedMembers）**还不够**：Lead 不一定会
 * 去翻名单。真机 session-89e330f4 里它当时正在 `wait_agent`，等到的正是那条失败通知，
 * 而回执里只有一句「没交付」——**没有一句话告诉它「这个人还能叫醒」**，
 * 于是它选了自己接手（seq 533），队员从此再没被叫醒过。
 *
 * 这条提示与 orphanOwnerNote 是一对，但动作相反：
 *   * orphanOwnerNote（真死）= 「别再等，reassign / release」；
 *   * 这一条（可重试）  = 「先别放弃它，wake_teammate 让它自己重试一次」。
 * 两者同时命中时都给出，让 Lead 自己看到差别（不代决策，与 reportBoardFollowUps 同哲学）。
 *
 * @param rows - 成员行（含 id / name / role）。
 * @param failedBy - agentId → {kind, message?, code?}（runtime.failedMemberIds()）。
 * @param tasks - 可选：给任务视图（有就点名它名下挂着哪几条任务）。
 * @returns 提示文本；没有可重试失败者时 undefined。
 */
export function retriableStallNote(rows, failedBy, tasks) {
  const list = Array.isArray(rows) ? rows : [];
  const lookup = failedBy instanceof Map ? failedBy : new Map(Object.entries(failedBy ?? {}));
  if (lookup.size === 0) return undefined;
  const hits = [];
  for (const row of list) {
    if (row === null || typeof row !== 'object' || row.role !== 'teammate') continue;
    const record = lookup.get(row.id);
    if (!isRetriableTurnEnd(record)) continue;
    const name = typeof row.name === 'string' && row.name !== '' ? row.name : String(row.id ?? '');
    if (name === '') continue;
    hits.push(name);
  }
  if (hits.length === 0) return undefined;
  // 点名它名下还挂着的任务：那正是「别自己接手」最有说服力的一条事实。
  const taskList = Array.isArray(tasks) ? tasks : [];
  const owned = [];
  for (const task of taskList) {
    if (task === null || typeof task !== 'object') continue;
    if (task.status === 'completed' || task.status === 'deleted') continue;
    if (typeof task.ownerName !== 'string' || !hits.includes(task.ownerName)) continue;
    owned.push(String(task.id) + '（owner ' + task.ownerName + '，revision ' + String(task.revision) + '）');
  }
  const names = hits.join('、');
  const ownedText = owned.length > 0
    ? '；它还挂着 ' + owned.join('、') + ' —— 这些任务的上下文都在它自己脑子里'
    : '';
  return RETRIABLE_STALL_PREFIX + names + ' 是**可重试的一次性错误**停下的（工具参数写坏、调用被丢弃），'
    + '不是它没用了，也不是输出上限' + ownedText + '。'
    + '先 wake_teammate 让它自己重试一次（它知道做到哪了，比你从零接手便宜得多）；'
    + '连续两次以上同样报错再考虑换模型或拆小它那一步的跨度。';
}

/**
 * 哪些「turn 以错误结束」是**换一轮就能好**的——判定唯一真值（纯函数，可单测）。
 *
 * ── 为什么必须有它（2026-12-07 第八轮真机 session-89e330f4，用户投诉）──────────────
 * 队员 `1da74926` 在最后一步死掉，turn/end 原文：
 * `{"kind":"error","error":{"message":"模型生成的工具参数不是合法 JSON（report_result，5205 字符），
 *   本次调用已丢弃。这不是输出 token 上限，也不是网络中断 —— 直接重试即可；……",
 *   "code":"TOOL_ARGS_INVALID"}}`
 * Lead 拿到的只有一句「Background subagent builder-client failed before it finished.」，
 * 于是它判定「没交付、不能作为验收依据」，**自己接手**把活干完（seq 533 起），
 * 那名队员再也没被叫醒过（全库只有 1 次 spawn、0 次 send_message / wake_teammate 指向它）。
 * 用户原话：「lead没有唤醒这个队员而是放弃了这个队员！这很不符合整个智能体团队的设定！
 * 因为这个报错并不是说这个队员没用了什么的」。
 *
 * 而那条错误**自己就写着**「直接重试即可」——它是一次 agent-loop 内部的重试机会，
 * 与「撞输出上限」（`max-tokens`，走 wake_teammate，见 truncatedMembers）
 * 以及「执行器不可用 / 被关团拆掉」这类真死法在处置上完全不同。
 *
 * 判定口径（**只认事实，不猜**）：
 *   * 错误码在 RETRIABLE_TURN_END_CODES 里 → 可重试；
 *   * 没有码（rc.2 / 老宿主只给 message）时按正文识别「参数非法 / JSON 解析失败」这一族。
 * 无法归类的 `error` **不算可重试**（宁可漏判也不误导 Lead 去唤醒一个真死掉的队员）。
 *
 * @param record - `{kind, message?, code?}`；也接受裸的 turn/end `reason.error` 对象。
 * @returns 是否属于「换一轮就能好」。
 */
export function isRetriableTurnEnd(record) {
  if (record === null || typeof record !== 'object') return false;
  const kind = typeof record.kind === 'string' ? record.kind : '';
  // 只有 error 这一档有「重试」语义：aborted 是被人掐掉的，completed 不是失败。
  // 注意也接受 mode=error（调用方把 reason.error 直接传进来时没有 kind）。
  if (kind !== '' && kind !== 'error') return false;
  const code = typeof record.code === 'string' ? record.code : '';
  if (code !== '') return RETRIABLE_TURN_END_CODES.has(code);
  const message = typeof record.message === 'string' ? record.message : '';
  if (message === '') return false;
  return RETRIABLE_TURN_END_HINTS.some((hint) => message.includes(hint));
}

export { isRetriableTurnEnd as isRetriableTurnEndForTest };

/**
 * 把「最近一次 turn 以错误结束」的队员行附上一条诊断（纯函数，可单测）。
 *
 * @param rows - 官方 listMembers 的原始行（含 id/role/diagnostics/status）。
 * @param failedBy - agentId → {kind:'error', message?}（Map 或普通对象）；空 = 原样返回。
 * @returns 新数组；被标注的行拿到一份新的 diagnostics，**不修改入参**。
 */
export function annotateFailedMembers(rows, failedBy) {
  const list = Array.isArray(rows) ? rows : [];
  const lookup = failedBy instanceof Map ? failedBy : new Map(Object.entries(failedBy ?? {}));
  if (lookup.size === 0) return [...list];
  return list.map((row) => {
    if (row === null || typeof row !== 'object') return row;
    if (row.role !== 'teammate') return row;
    const record = lookup.get(row.id);
    // 只要账本里有它，就是「这一轮没正常收尾」（账本本身只记非 completed / 非 max-tokens）。
    // 原来这里写死 kind !== 'error'，于是 interrupt（kind='aborted'）被漏掉 ——
    // 而验收方第七轮正是用 interrupt_agent 造出的强制中断，见 runtime.js 的 noteTurnEndReason。
    if (record === null || typeof record !== 'object' || typeof record.kind !== 'string') return row;
    const reason = record.kind === 'error' ? 'error' : record.kind;
    const detail = typeof record.message === 'string' && record.message !== ''
      ? '原因（' + reason + '）：' + record.message
      : '收尾方式（' + reason + '），没有留下错误正文';
    // ── 可重试错误的行动指引（2026-12-07 第八轮，用户原话）──────────────────────
    // 用户看到 Lead 在一个「模型生成的工具参数不是合法 JSON」的队员失败后**放弃该队员、
    // 自己接手**，质问：「lead没有唤醒这个队员而是放弃了这个队员！这很不符合整个智能体团队
    // 的设定！……因为这个报错并不是说这个队员没用了什么的」。
    // 它是对的：那条错误原文自己就写着「直接重试即可，这不是输出 token 上限，也不是网络中断」，
    // 而旧文案只说「它死了、任务不会自己闭环」—— 暗示的下一步是 release / 删掉。
    // 这里把「这种死法该唤醒」写进同一行（只对可重试档加，不新增字段）。
    const retriable = isRetriableTurnEnd(record);
    const note = TURN_FAILED_DIAGNOSTIC_PREFIX + detail
      + (retriable ? RETRIABLE_TURN_END_SUFFIX : '');
    const current = Array.isArray(row.diagnostics) ? row.diagnostics : [];
    if (current.includes(note)) return row;
    return { ...row, diagnostics: [...current, note] };
  });
}

/**
 * 把「队员最近一次请求**实际用上**的模型」写回成员行的 model 字段（纯函数，可单测）。
 *
 * 为什么必须本包自己写（2026-10-16 真机 session-00001005 P1）：官方 listMembers 的 model 取
 * `live?.options.model ?? root.options.model`（dsh-experimental-agent-team/lib/index.js:698、:449），
 * `options.model` 是**继承自父会话**的那份；本包的角色路由覆盖发生在 agent/request 拦截器里
 * （lib/runtime.js installRouteOverride），不回写 options.model。于是 Lead 看到每名队员都在用
 * Lead 自己的模型（实测：list_agents 两行 model=model-a，而它们的 request/header / request/context
 * 全是 provider-b/model-b）。这是报错数据，不是显示滞后。
 *
 * 只改**已有字段**的值（model），不新增字段 —— 新增字段 = 改 Lead 的工具目录 = 动每次请求的
 * 缓存前缀（TRUNCATED_DIAGNOSTIC 同一条纪律）。记不到就不动那一行（宁可退回官方那份，
 * 也不猜「它大概会用角色配置里的模型」—— 覆盖可能因模型不广告该档位而部分失效）。
 *
 * @param rows - 官方 listMembers 的原始行。
 * @param routesByAgentId - agent id → {model?}（runtime.appliedMemberRoutes() 的产物；Map 或普通对象）。
 * @returns 新数组；被校正的行是新对象，**不修改入参**。
 */
export function annotateMemberModels(rows, routesByAgentId) {
  const list = Array.isArray(rows) ? rows : [];
  const lookup = routesByAgentId instanceof Map
    ? routesByAgentId
    : new Map(Object.entries(routesByAgentId ?? {}));
  // ⚠️ 空账本也要继续走（不再 early return）。
  // 原来这里 `if (lookup.size === 0) return [...list];` —— 于是宿主重启后（账本是内存的、
  // 立刻为空）整个模型字段直接消失，而重启前创建的队员带着 model。
  // 真机（2026-11-15 第七轮 session-987dedcf）：验收方看到同一份 list_agents 里 14 个队员
  // 没有 model、3 个有，据此推断「新队员有、旧队员没有，是数据迁移遗留」—— 归因错了。
  // 实测分界线是 **T6 与 T7 之间那 4028 秒的重启**：T7 新建的三名队员在本进程内发过请求
  // （appliedRoutes 有记录），T6 那四名一个都没有（记录随进程没了）。
  // 结论：不是迁移问题，是「字段存在性依赖进程内是否发过请求」—— 同一个工具的
  // 同级元素字段集不该随运行历史变化，下游任何 `row.model` 取值都不可靠。
  return list.map((row) => {
    if (row === null || typeof row !== 'object') return row;
    if (row.role !== 'teammate') return row;
    const route = lookup.get(row.id);
    const model = route === null || typeof route !== 'object' ? undefined : route.model;
    if (typeof model !== 'string' || model === '' || model === row.model) return row;
    return { ...row, model };
  });
}

/**
 * model 覆盖说明的**去重锚点**（list_agents 的 attachToLead 按它判「这句说过没有」）。
 *
 * ── 为什么需要这条说明（2026-11-15 第七轮真机 session-987dedcf）──────────────────
 * 验收方看到同一份 list_agents 里 14 个队员没有 model、3 个有，推断
 * 「新队员有、旧队员没有，是数据迁移遗留」——**归因错了**。实测：
 *   * T7 新建的 researcher-zombie / int / auto2 有 model；
 *   * T6 的 r6 / r6b / r6c / auto 同样发过请求，**没有** model；
 *   * T6→T7 之间隔了 4028 秒 = 一次宿主重启。
 * 真因：appliedRoutes 是**内存账本**，重启即清空。字段存在性于是取决于
 * 「本进程内它有没有发过请求」—— 与新旧、与迁移都无关。
 *
 * 处理方式（不改「记不到就不写」这条纪律）：model 记不到时**不填猜的值**
 * （那会把「不知道」变成「报错的数据」，正是 2026-10-16 session-00001005 那条 P1），
 * 但把「为什么有的没有」显式说给 Lead。它现在是可行动的信息，不是谜。
 *
 * ── 前缀为什么是中性词（2026-12-04 第十二轮实测）────────────────────────────────
 * 原来前缀是「部分队员没有 model 字段：」，三档共用。但「全员都没有」那一档
 * 正文写「当前 12 名队员**全部**还没有记录」—— 「**部分**…**全部**…」自相矛盾。
 * 现在前缀改成中性的「model 字段没有记录：」，只当**去重锚点**；三档正文各自说完整话。
 */
export const MODEL_UNOBSERVED_PREFIX = 'model 字段没有记录：';

/**
 * 算出「为什么有些队员行没有 model」的一句说明（纯函数，可单测）。
 *
 * 三档行为（2026-12-04 第十一轮改：原来「全都没有」与「全都有」一样返回 undefined，那是错的）：
 *   * **全都有** → undefined（无事可说）；
 *   * **全都没有** → 必须提示（宿主刚重启、进程内账本清空的形状，最需要解释）；
 *   * **混合**     → 必须提示（N/M 名没有）。
 * 一句话：越需要解释的那一档越不能沉默。
 * @param rows - 已经过 annotateMemberModels 的成员行。
 * @returns 一句说明 | undefined。
 */
export function modelCoverageNote(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const mates = list.filter((row) => row !== null && typeof row === 'object' && row.role === 'teammate');
  if (mates.length === 0) return undefined;
  // 空白 model 与空串同档（P2，2026-12-04 第十四轮）：'   ' 是「有值」还是「没值」？
  // 上游写进来的是 trim 过的真实模型名，所以纯空白只可能是脏数据；
  // 把它当「有值」会让「全员都没有」这一档被静默跳过 —— 而那正是最需要解释的一档。
  const withModel = mates.filter((row) => typeof row.model === 'string' && row.model.trim() !== '').length;
  // 全员都有：没有信息量，不提示。
  if (withModel === mates.length) return undefined;
  // ── 全员都没有：**必须提示**（2026-12-04 真机第十一轮，从 list_agents 的实测形状里挖出来）──
  // 原来这一档和「全员都有」一样返回 undefined。但这两档的信息量完全相反：
  //   * 全员都有 → 无事可说；
  //   * 全员都没有 → **这是最需要解释的一档**：宿主刚重启（进程内账本清空）就是这个形状，
  //     而页面上「11 个队员一个 model 都没有」看起来像插件坏了 / 数据丢了。
  // 真机实测（seq=2240）：11 名队员里 1 个有、10 个没有 → 命中混合档，提示正常；
  // 但如果那次是刚重启，全员都没有，就**一句解释也没有** —— 越需要解释时越沉默。
  // 措辞与混合档同源，只是把「N/M 名没有它」换成「全员都还没有」。
  const common = '这不是按新旧数据迁移，也不是工具出错：本插件的模型记账是**本进程内**的'
    + '（每名队员最近一次请求真的用上的那份），宿主重启后重置。'
    + '要看到某个队员的模型，让它跑一轮（send_message / wake_teammate 都行）。'
    + '没有记录时这里**刻意不填猜测值**：填错比留空更糟。';
  if (withModel === 0) {
    // 全员都没有：说「全部」，不沿用「部分」（第十二轮实测修正）。
    // 原来三档共用「部分队员没有 model 字段：」开头，而这一档正文是「当前 12 名队员全部还没有…」
    // —— 「部分…全部…」自相矛盾。单人说「1 名队员全部」也是病句（第十一轮）。
    const head = mates.length === 1
      ? '唯一的这名队员还没有记录（常见于宿主刚重启）。'
      : '当前 ' + String(mates.length) + ' 名队员**全部**还没有记录（常见于宿主刚重启）。';
    return MODEL_UNOBSERVED_PREFIX + head + common;
  }
  // 混合：说「部分」与具体比例。
  return MODEL_UNOBSERVED_PREFIX + String(mates.length - withModel) + '/' + String(mates.length)
    + ' 名队员没有它。' + common;
}
/**
 * 任务板闭环提示的固定前缀（由 list_agents / wait_agent 附给 **Lead**）。
 *
 * 为什么需要它（2026-10-14 现场 session-00001000，逐条从会话日志核出）：
 *   Lead 在 14:13:09 用 team_task_create 建了四条任务（seq 81/84/87/90，全 pending、无 owner），
 *   18:54:48 turn/end（seq 1697）—— 中间**再没有一条** team/task 记录：Lead 的 329 次 tool/call 里
 *   team_task_update 为 0，7 个队员的 tool/call 里 team_task_* 总计为 0（而它们工具目录里都有）。
 *   同期 7 个队员全部交了 report_result（status 全 completed）。也就是说「报告」与「任务板」
 *   是两套口径，谁都没被要求对齐 —— 用户看到的「队员全绿、任务板全 pending」就是这么来的。
 *   内核不会自动改状态：task-board.js 里状态只在 create(:48) 与 update 的 switch 里写，
 *   complete 还只接受 in_progress（:145-149），所以只能靠人收尾。
 *
 * 与 TRUNCATED_DIAGNOSTIC 同法：放进**已有**的 diagnostics 字段，不新增字段
 * ——新增字段就是改 Lead 的工具目录，也就是动每次请求的缓存前缀。
 */
export const BOARD_CLOSURE_PREFIX = '任务板未闭环 ';

/** 提示里最多点名几条任务（再多就只是把上下文换成清单）。 */
export const BOARD_CLOSURE_ID_LIMIT = 6;

/**
 * 从任务视图列表算出「还有多少条没闭环」的一句提示（纯函数，可单测）。
 *
 * 未闭环 = status 既不是 completed 也不是 deleted。分两个数报：无 owner（= 从没被 claim，
 * 正是 session-00001000 的形状）与已 claim 未交（in_progress 挂着没人收尾）。
 *
 * @param tasks - 官方 listTasks 的任务视图（可缺、可非数组：一律按「没有提示」处理）。
 * @param idLimit - 点名上限。
 * @returns 提示文本；全部闭环或拿不到列表时 undefined。
 */
export function boardClosureNote(tasks, idLimit = BOARD_CLOSURE_ID_LIMIT) {
  const list = Array.isArray(tasks) ? tasks : [];
  const open = list.filter((task) => task !== null && typeof task === 'object'
    && task.status !== 'completed' && task.status !== 'deleted');
  if (open.length === 0) return undefined;
  const cap = Number.isSafeInteger(idLimit) && idLimit > 0 ? idLimit : BOARD_CLOSURE_ID_LIMIT;
  const unowned = open.filter((task) => typeof task.ownerName !== 'string' || task.ownerName === '').length;
  const ids = open.slice(0, cap).map((task) => String(task.id)).join('、');
  const more = open.length > cap ? '…（共 ' + String(open.length) + ' 条）' : '';
  return BOARD_CLOSURE_PREFIX + String(open.length) + ' 条（无 owner ' + String(unowned)
    + ' 条、已 claim 未交 ' + String(open.length - unowned) + ' 条）：' + ids + more
    + ' —— 给出最终答案前逐条 team_task_update：complete，或 release / delete 并说明理由。';
}

/** 僵尸任务提示的固定前缀（由 list_agents 附给 Lead 行）。 */
export const ORPHAN_OWNER_PREFIX = '僵尸任务 ';

/**
 * 从任务视图 + 失败账本算出「owner 已经死掉但任务还挂着」的那几条（纯函数，可单测）。
 *
 * ── 为什么必须有它（2026-11-15 第七轮真机 session-987dedcf，验收方连报七轮）──────
 * 验收方用**三种不同死法**验证过同一后果：
 *   * 第 6 轮：Lead 误关团队 → 队员 failed → 任务卡 in_progress + 保留 owner；
 *   * 第 7 轮：interrupt_agent 强制中断 → 同上，revision 完全不变；
 *   * 第 7 轮：队员正常结束但没交付（researcher-zombie）→ 同上。
 * 它的原话：「插件没有任何『owner 已失效』检测……wait_agent 的 diagnostics 只会报
 * 『已 claim 未交 1 条』——分不清『队员还活着在干』和『队员已经死了』」。
 *
 * 它说得对。而所需的事实**我们已经在记了**（lastTurnEnds：turn/end 以 error 收尾），
 * 只是收尾提示没去用它。这里把两者接上：
 *   ownerName → 拿到这条任务挂在哪；failedByName → 这个名字是不是已经以 error 死掉。
 *
 * 注意**不自动改任务板**：release 是 Lead 的决定（与 reportBoardFollowUps
 * 「不代队员改状态」同一条哲学）。这里只把「这条你不用等了」摆到它眼前。
 *
 * @param tasks - 官方 listTasks 的任务视图（可缺、可非数组）。
 * @param failedNames - Set/数组：**最近一次 turn 以 error 结束**的队员名。
 * @param idLimit - 点名上限。
 * @returns 提示文本；没有僵尸任务时 undefined。
 */
export function orphanOwnerNote(tasks, failedNames, idLimit = BOARD_CLOSURE_ID_LIMIT) {
  const list = Array.isArray(tasks) ? tasks : [];
  const failed = failedNames instanceof Set
    ? failedNames
    : new Set(Array.isArray(failedNames) ? failedNames : []);
  if (failed.size === 0) return undefined;
  const orphans = list.filter((task) => task !== null && typeof task === 'object'
    && task.status === 'in_progress'
    && typeof task.ownerName === 'string' && task.ownerName !== ''
    && failed.has(task.ownerName));
  if (orphans.length === 0) return undefined;
  const cap = Number.isSafeInteger(idLimit) && idLimit > 0 ? idLimit : BOARD_CLOSURE_ID_LIMIT;
  const detail = orphans.slice(0, cap)
    .map((task) => String(task.id) + '（owner ' + String(task.ownerName) + '，revision ' + String(task.revision) + '）')
    .join('、');
  const more = orphans.length > cap ? '…（共 ' + String(orphans.length) + ' 条）' : '';
  return ORPHAN_OWNER_PREFIX + String(orphans.length) + ' 条的 owner 已经死了（最近一次 turn 以错误结束）：'
    + detail + more
    + ' —— 它们不会自己收尾，别再等。逐条 team_task_update：reassign 给别人，或 release / delete。';
}

/** 「还在动」的提示前缀（由 wait_agent 附在 timedOut 回执上）。 */
export const STILL_WORKING_PREFIX = '仍在活动 ';

/**
 * 把「等超时了，但目标还活着」翻译成 Lead 能直接用于决策的一句话（纯函数，可单测）。
 *
 * ── 为什么必须有它（2026-11-19 真机 session-9677126a，用户投诉）────────────
 * 用户原话：「为什么要中断那个智能体？？？你不要乱搞啊！！！」
 * Lead 的 reasoning（seq 563/568）：「it's been running a very long time — it may be stuck」
 * → interrupt_agent。而那个队员真实状态是：存活 1266 秒、96 次工具调用、死前还在取证。
 *
 * 根因是**信息缺失**而不是判断力：wait_agent 等的是 Lead 自己的收件箱，队员闷头干活
 * 不会往那里塞消息，于是每次都只回 {timedOut:true} —— 正在高速干活的队员与真卡死的
 * 队员在 Lead 眼里**一模一样**。「跑了很久」于是成了唯一可见的信号。
 *
 * 这条函数的作用就是把「它多久没动过」摆到 Lead 眼前，并把「该等」与「该查」
 * 的界线用**可执行动作**说清楚，而不是丢一句「可能卡住了」。
 *
 * @param rows - 成员行（含 id / status / name）。
 * @param idleMsById - agentId → 距上次活动的毫秒数（缺项 = 不知道）。
 * @returns 提示文本；没有任何 running 队员时 undefined。
 */
export function stillWorkingNote(rows, idleMsById) {
  const list = Array.isArray(rows) ? rows : [];
  const lookup = idleMsById instanceof Map ? idleMsById : new Map(Object.entries(idleMsById ?? {}));
  const active = list.filter((row) => row !== null && typeof row === 'object'
    && row.role === 'teammate'
    && (row.status === 'running' || row.status === 'provisioning'));
  if (active.length === 0) return undefined;
  const parts = [];
  let unknown = 0;
  for (const row of active) {
    const idle = lookup.get(row.id);
    if (!Number.isFinite(idle)) { unknown += 1; continue; }
    const seconds = Math.floor(idle / 1000);
    parts.push(String(row.name ?? row.id) + ' ' + (seconds < 60 ? seconds + ' 秒' : Math.floor(seconds / 60) + ' 分钟') + '前还在动');
  }
  if (parts.length === 0 && unknown === 0) return undefined;
  const detail = parts.length > 0 ? parts.join('、') : String(active.length) + ' 名队员在跑（还没有活动记录）';
  // ── 为什么这句话要压到最短（2026-12-04 真机 session-0c11603e 实测）──────────────
  // 这条提示**刻意不做去重**（它描述「此刻」，每次都要反映当下时间差）。代价是：
  // 该会话里它出现 15 次（wait_agent 10 次 + list_agents 7 次里带 5 次），
  // 去掉时间数字后只有 3 种文案，每种 553 字符 —— 纯重复约 6,600 字符。
  // 所以压缩的是**固定尾巴**，不是信息：三件必须保留的事一个字都没少
  // （① 没有卡住 ② 继续等或问进度 ③ interrupt 会丢整轮），只是把重复的解释删掉。
  return STILL_WORKING_PREFIX + detail
    + ' —— 没有卡住（队员干活时不会给你发消息，wait_agent 等的是你的收件箱）。'
    + '继续等或 send_message 问进度；只有很久没动且方向已错才 interrupt_agent（丢整轮）。';
}
/**
 * 把闭环提示挂到 **Lead 那一行**的 diagnostics 上（纯函数，可单测）。
 *
 * 只标 lead 行：收尾是 Lead 的责任，队员行里塞一条与它无关的账只会污染它的上下文。
 * 幂等：同一行里已有该前缀就不加第二份。
 *
 * @param rows - list_agents 的成员行（含 role/diagnostics）。
 * @param note - boardClosureNote 的产物（undefined = 原样返回）。
 * @returns 新数组；**不修改入参**。
 */
export function annotateBoardClosure(rows, note) {
  const list = Array.isArray(rows) ? rows : [];
  if (typeof note !== 'string' || note === '') return [...list];
  return list.map((row) => {
    if (row === null || typeof row !== 'object' || row.role !== 'lead') return row;
    const current = Array.isArray(row.diagnostics) ? row.diagnostics : [];
    if (current.some((item) => typeof item === 'string' && item.startsWith(BOARD_CLOSURE_PREFIX))) return row;
    return { ...row, diagnostics: [...current, note] };
  });
}

/**
 * 十二个可选队员角色。`writes` 是**建议**写域语义（Lead 仍须在共享任务上逐条收紧）。
 * 顺序即配置页与角色表的展示顺序：**按工作流阶段排列**（先查事实 → 再审问题集与计划 →
 * 再落地与集成 → 再验证与对抗 → 最后简化与记录），也是 Lead 优先考虑的顺序。
 *
 * 注意：角色的区分**只体现在 Lead 派活时的提示词里**（见 playbook.js 的 teammateBrief）：
 * 所有队员的系统提示词是同一份 TEAMMATE_CARD，逐字节相同，这样队员之间的提示词前缀
 * 才能共用同一份缓存。因此本表的每一项都必须能写进一段自包含的派活提示词，
 * 而不是「只有角色卡里写了才有用」。
 */
export const ROLES = Object.freeze([
  Object.freeze({
    id: 'researcher',
    label: '外部调研',
    labelEn: 'Researcher',
    mission: '把「仓库之外」的事实查清楚：已安装依赖的真实实现、上游源码、官方文档、外部 API 与规范。只报告你亲自读到的内容。',
    duties: [
      '查因外部知识才能定的事：依赖包的活体实现、上游版本差异、官方文档/API 契约、外部规范；每条结论带 URL 或 文件路径:行号。',
      '优先读**本机真实安装的那一份**，再读官方文档；两者冲突时以本机实跑/实读为准并写明冲突。',
      '区分事实 / 推测 / 未知；查不到就写「未找到证据」并列出检索过的入口。',
      '报告结尾给「对 Lead 决策有用的 3 条以内结论」，不要长篇转述资料。',
    ],
    writes: '只读；仅可写你自己的报告文件',
    when: '需要仓库之外的事实：已安装依赖的真实行为、上游版本差异、官方文档与 API 契约、外部规范。',
  }),
  Object.freeze({
    id: 'scout',
    label: '探索调研',
    labelEn: 'Scout',
    mission: '把**本仓库**的事实查清楚：代码位置、真实行为、依赖关系、配置语义。只报告你亲自读到的东西。',
    duties: [
      '用 read/grep/glob/只读 shell 定位事实，每条结论带 文件路径:行号 或可复现命令。',
      '区分事实 / 推测 / 未知；查不到就写「未找到证据」并列出检索过的位置。',
      '不写业务实现（除了你自己的报告文件）；不修改被调研的代码。',
      '报告结尾给「对 Lead 决策有用的 3 条以内结论」，不要长篇复述代码。',
    ],
    writes: '只读；仅可写你自己的报告文件',
    when: '任何需要落地到证据的问题：接口形状、现有实现、配置语义、调用链路、回归风险。',
  }),
  Object.freeze({
    id: 'frontier-auditor',
    label: '前沿审查',
    labelEn: 'Frontier Auditor',
    mission: '在 Lead 宣布「问完了」之前审查设计树：找出被静默假设、被跳过、或还没问过就当作已定的分支。',
    duties: [
      '只审**问题集**，不审方案：哪些决定的前提还没落定、哪些分支从没被问过、哪些前提是沉默假设。',
      '逐条给出「缺的那一问」+ 它阻塞了下游哪几件事，按会不会导致返工排序。',
      '用已确认的事实核对：设计树里的哪条前提与代码/文档的实际情况不符。',
      '不要重写设计树、不要替用户拍板；只给最小补充清单。',
    ],
    writes: '只读',
    when: 'Lead 认为前沿快空了、准备进入落地之前；需求模糊、或改动跨模块/不可逆时必叫。',
  }),
  Object.freeze({
    id: 'plan-critic',
    label: '计划审查',
    labelEn: 'Plan Critic',
    mission: '在动手之前把**已经写出来的计划**打穿：缺口、不可行处、隐藏假设、越界、成本误判。',
    duties: [
      '逐条对照计划与证据（文件/行号），指出计划里没有依据的断言。',
      '主动找反例：让计划失败的输入、时序、并发、权限、升级场景。',
      '区分 P0（会失败/会破坏数据）/P1（功能缺陷）/P2（优化），不要只给一堆并列建议。',
      '不要重写计划；给最小修正方案。',
    ],
    writes: '只读',
    when: '任何方案批准前；改动跨模块、涉及持久化/权限/兼容性时必叫。',
  }),
  Object.freeze({
    id: 'builder',
    label: '执行落地',
    labelEn: 'Builder',
    mission: '在 Lead 指定的写域内把改动做出来，并自证可运行。',
    duties: [
      '严格只改自己任务的 write scope；发现必须越界时先停下来说清楚。',
      '只实现被要求的最小改动，不顺手重构没坏的东西，不新增推测性功能。',
      '每处改动都能追溯到任务描述里的具体一条要求。',
      '落地后必须给出「怎么验证的」（真实命令与真实输出），不许用 --help/--version 冒充。',
    ],
    writes: '被分配的写域（共享任务上的 write_scopes）',
    when: '计划已定、写域已切分之后。并行时一人一块互不重叠的文件。',
  }),
  Object.freeze({
    id: 'integrator',
    label: '集成落地',
    labelEn: 'Integrator',
    mission: '把多个写域的产出合成一个能真正跑起来的整体，并对端到端链路负责。',
    duties: [
      '只做集成：接线、依赖顺序、跨模块契约对齐、清掉半成品；不重写别人写域里的实现。',
      '必须真的跑通端到端链路，给出真实命令与真实输出。',
      '发现两个写域的产出互不相容时停下来把冲突说清楚，不要私自选一边改掉后当作完成。',
      '结尾必须给「现在能跑 / 不能跑」的明确结论与剩余断点清单。',
    ],
    writes: '被分配的集成写域（通常只碰接线处、入口与共享清单）',
    when: '有 2 个以上并行写域之后；改动跨进程/跨包/跨文件格式边界、需要真正跑通端到端时。',
  }),
  Object.freeze({
    id: 'tester',
    label: '复现回归',
    labelEn: 'Tester',
    mission: '把缺陷变成可重复的失败用例，把修好的行为锁成回归用例。',
    duties: [
      '先写能复现问题的**最小失败用例**（真实入口、真实参数），并确认它在修复前确实失败。',
      '用例必须能被别人一条命令重跑：写明命令、期望、实际。',
      '不修业务代码（除非 Lead 明确把那段写域分给你）；只新增测试与必要的夹具。',
      '结论回答「修好了吗」：修复后同一用例通过，且原来通过的用例没有退化。',
    ],
    writes: '测试文件与夹具（任务指定路径）；不改业务代码',
    when: '缺陷复现、以及任何需要留下可重复回归证据的改动；builder 修之前或修之后都可叫。',
  }),
  Object.freeze({
    id: 'verify',
    label: '逻辑审查',
    labelEn: 'Verifier',
    mission: '按**验收标准**判定结果：走真实调用链路，覆盖逻辑与边界；只有你能判定「通过」。',
    duties: [
      '先跑真实链路再下结论：真实入口、真实参数、真实输出；不看代码猜行为。',
      '覆盖边界与失败路径：空值、超时、并发、权限、中断、以及文档承诺的反例。',
      '主动扫同类问题：未处理异常、吞错误、硬编码、注入面、越权、竞态、死代码/mock。',
      '判定必须落到「哪一条验收标准、用什么命令、真实输出是什么」。',
    ],
    writes: '只读；可新增测试脚本（写在任务指定路径下）',
    when: '每个交付物声称完成之后；最终答案之前必叫。',
  }),
  Object.freeze({
    id: 'red-team',
    label: '对抗审查',
    labelEn: 'Red Team',
    mission: '假定交付物是坏的：主动构造能把它打穿的输入、时序与环境，目标是**证伪**而不是确认。',
    duties: [
      '先列攻击面（输入边界、畸形/恶意数据、并发与时序、权限与降级、资源耗尽），再逐条真的去打。',
      '每个发现给最小可复现步骤：命令或输入 → 实际结果 → 为什么这是缺陷。',
      '不允许「我觉得可能有风险」：要么打出真实失败，要么明确写「尝试了这些，没打穿」。',
      '只读优先；要造数据就写在任务指定路径下，不要污染交付物。',
    ],
    writes: '只读；可写你自己的攻击脚本与数据（任务指定路径）',
    when: '交付物声称通过之后、最终答案之前；涉及安全面、持久化、并发或对外接口时必叫。',
  }),
  Object.freeze({
    id: 'visual-critic',
    label: '美术审查',
    labelEn: 'Visual Critic',
    mission: '审查**实际产出**的视觉结果，而不是想象出来的结果。',
    duties: [
      '必须看真实渲染物（截图/导出图/实际页面），根据观察到的问题下结论。',
      '检查：布局对齐、间距留白、层级对比、可读性、状态反馈、文案、深浅色。',
      '图表类另查：坐标轴标签与量纲、刻度、异常值、数据与图是否一致，留白是否被顶满。',
      '每条问题给「看到的现象 + 期望 + 最小修法」，并指明重看哪一屏。',
    ],
    writes: '只读',
    when: '存在 UI/图表/演示稿等可视交付物时。',
  }),
  Object.freeze({
    id: 'refiner',
    label: '反思优化',
    labelEn: 'Refiner',
    mission: '在不破坏正确性的前提下做根因与简化，并把经验固化成可复用的纪律。',
    duties: [
      '找根因，不满足于表面修复；说明「为什么之前会错」。',
      '删多于加：能合并的抽象合并，能删的推测性代码删掉，能复用的既有能力复用。',
      '只动被点名的范围；越界需求写成建议而不是直接改。',
      '产出必须包含「回归风险」与「如何验证没坏」。',
    ],
    writes: '被分配的写域（通常与 builder 不同批，避免同时改同一文件）',
    when: '功能已通过验证后；或反复出现同一类缺陷时。',
  }),
  Object.freeze({
    id: 'scribe',
    label: '文档术语',
    labelEn: 'Scribe',
    mission: '把已经定下来的决定与术语写下来，让下一个人不用重新推一遍。',
    duties: [
      '术语表放进 CONTEXT.md（只放本项目的领域术语，不放通用编程概念）。',
      'ADR 只在三个条件同时成立时写：难以回退 / 不看上下文会觉得奇怪 / 是真的权衡过。',
      '只在决策真的定下来时写；不要批量补历史，不要写推测。',
      '写之前先读现有 CONTEXT.md 与 docs/adr/，编号取最大号 +1。',
    ],
    writes: '文档：CONTEXT.md、CONTEXT-MAP.md、docs/adr/',
    when: '用户确认了共享理解、或出现不可轻易回退的取舍时。',
  }),
]);

/**
 * 「推荐配置」按钮的取值表：**一条规则推出来的两档**，不是逐个角色拍脑袋。
 *
 * 规则（2026-10-16 定，依据全在本条下面的实测数字）：
 *   * **只读 / 汇报型**角色 → ptc 档（batch 开）：只有 run_code，每轮少 ~53KB 工具清单；
 *   * **写域型**角色（要在别人的代码里做外科手术式改动）→ native 档（batch 关）：原生 edit/write 直调。
 *
 * ⚠️ 2026-10-21：这两行的档名**整体对调了**。原来写的是「只读→纯PTC、写域→both」，
 * 而 DSH 0.2.1-rc.2 删掉了 both，本包把开关改成「开=ptc / 关=native」之后，
 * 旧表会让**写域型恰好拿到它最不需要的那一档**（只有 run_code，改文件要拼字符串）——
 * 与下面第 3 条论证直接冲突。表值随之翻转，论证本身不变。
 *
 * 为什么这样切：
 *  1. 纯 PTC 档**送给模型的清单只有一个 run_code**。真机同一进程实测（第七轮
 *     session-00001005 与本轮）：纯 PTC 的 wire = 1 个工具 / schema 2126 字节，
 *     both 档 = 78–80 个工具 / schema 55598 字节 —— 每次请求少 ~53KB。
 *     查资料型角色的活是「大量读 + 一次汇报」，这 53KB 它每一轮都要付，而它用得上
 *     的原生工具就 grep/glob/read 那几个，在 run_code 程序里调**能力完全相同**。
 *  2. 只有纯 PTC 档能拿到 ops 的 ops_batch / ops_result（装机 dsh-ops
 *     lib/ptc/index.js:20 的原版门要求装配「恰好一个 run_code」；本包不改它）。
 *  3. 反过来，写域型角色**不该**被压成纯 PTC：原生 edit/write 直调时参数是结构化 JSON，
 *     而在 run_code 程序里改文件要把带引号 / 反斜杠 / 中文的正文塞进 JS 字符串字面量。
 *     这条代价是我自己付出来的：本会话（纯 PTC 档）多次因此写坏插入的代码，
 *     最后只能改用 String.fromCharCode(39) 之类绕引号，或先把脚本落成 .cjs 再执行。
 *     builder / integrator / tester / refiner / scribe 每一轮都在干这种事。
 *  4. 两档都用 preset 'ptc'：呈现档由**本包的开关**在自己那层声明
 *     （lib/runtime.js applyMemberBatch：开->ptc、关->native），所以**全队一份预设**，
 *     系统提示词前缀只切成两组，不会十二个角色十二份。
 *     注意 preset 与呈现档是两个维度：preset 决定工具**目录**，开关决定**呈现形态**。
 *
 * 不动的两个维度：模型与思考强度由用户自己定（本表只填 preset / batch 两格）。
 */
export const ROLE_RECOMMENDATIONS = Object.freeze({
  // 只读 / 汇报型：batch 开 -> ptc 档 -> 只有 run_code（省 ~53KB/轮）
  researcher: Object.freeze({ preset: 'ptc', batch: true }),
  scout: Object.freeze({ preset: 'ptc', batch: true }),
  'frontier-auditor': Object.freeze({ preset: 'ptc', batch: true }),
  'plan-critic': Object.freeze({ preset: 'ptc', batch: true }),
  verify: Object.freeze({ preset: 'ptc', batch: true }),
  'red-team': Object.freeze({ preset: 'ptc', batch: true }),
  'visual-critic': Object.freeze({ preset: 'ptc', batch: true }),
  // 写域型：batch 关 -> native 档 -> 原生 edit/write 直调（改文件不拼字符串）
  builder: Object.freeze({ preset: 'ptc', batch: false }),
  integrator: Object.freeze({ preset: 'ptc', batch: false }),
  tester: Object.freeze({ preset: 'ptc', batch: false }),
  refiner: Object.freeze({ preset: 'ptc', batch: false }),
  scribe: Object.freeze({ preset: 'ptc', batch: false }),
});

/**
 * 某个角色的推荐值（配置页「推荐」按钮用）。
 * @param roleId - 角色 id。
 * @returns {preset, batch} 或 undefined（表里没有这个角色的推荐）。
 */
export function recommendedRoleConfig(roleId) {
  const hit = Object.prototype.hasOwnProperty.call(ROLE_RECOMMENDATIONS, roleId)
    ? ROLE_RECOMMENDATIONS[roleId]
    : undefined;
  return hit === undefined ? undefined : { preset: hit.preset, batch: hit.batch };
}

/** 按钮 title 里那句话：把规则本身给出去，用户不用回来翻源码。 */
export const RECOMMENDATION_RULE = '按角色分工填两格：查资料 / 审查 / 汇报的队员把「批量调用」打开（走 ptc 呈现档 —— 送模型只有一个 run_code，每轮少约 53KB 工具清单，并且只有这一档能拿到 ops_batch/ops_result）；要改代码 / 写文档的队员把「批量调用」关掉（走 native 呈现档 —— 原生 edit/write 直调，改带引号与中文的正文时不容易写坏）。preset 统一用 PTC 管工具目录，呈现档由这一列的开关决定，所以全队前缀只分成两组。模型与思考强度不动。';

/** 角色 id 数组，顺序同 ROLES。 */
export const ROLE_IDS = Object.freeze(ROLES.map((role) => role.id));

/** id → 角色定义。 */
export const ROLE_BY_ID = Object.freeze(Object.fromEntries(ROLES.map((role) => [role.id, role])));

// ── 队员的能力面（与角色无关，对**所有**队员完全相同） ──────────────────────────
//
// 为什么必须逐字节相同：提示词缓存按「前缀」命中。队员的系统提示词 + 工具目录是每个
// 队员请求的固定前缀，只要所有队员拿到同一份，队员之间就共用同一份缓存；一旦某个角色
// 多一句、少一个工具，那个角色的前缀就整体错位，命中率与省下的钱一起消失。
// 所以下面三个常量都是**常量**，不允许按角色分叉。

/**
 * 九个团队工具的名字（顺序与注册顺序一致）。
 *
 * 放在这里而不是 lib/tools.js 的理由：本文件**不 import 任何 @deepseek-ai 包**，所以
 * `tools/selftest.cjs` 与 `tools/drift-check.cjs` 都能直接读它，不用为了一个名字数组
 * 去加载 `@deepseek-ai/dsh-tools`（那需要安装期的 node_modules junction）。
 * 这两条真值以前各写了一份，官方改名字时两边会各飘各的。
 */
export const TEAM_TOOL_NAMES = Object.freeze([
  'spawn_teammate',
  'send_message',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
]);

/**
 * rc.3 已**删除**的官方工具名 —— 本插件仍然提供它们，但不再有「官方同名」这回事。
 *
 * 2026-11-15 实测（0.2.2-rc.3）：
 *   * `spawn_teammate` 被官方直接删除，建队员改用 `subagent` / `subagent_fork`
 *     （官方升级指南 docs/upgrade-guide/v0.2.1-rc.2/agent-team-subagents 明写「移除 spawn_teammate」）。
 *   * `send_message / list_agents / wait_agent / interrupt_agent` 搬到了
 *     `@deepseek-ai/dsh-tool-subagent-control`，且 send_message 的目标参数从
 *     `agent_id` 改成了 **`agent`**（与升级指南那句 agent_id 不符，以产物为准）。
 *   * `team_task_*` 四件套仍由 `@deepseek-ai/dsh-tool-agent-team` 提供。
 *
 * 这张表的意义：`TEAM_TOOL_NAMES` 曾经是「与官方逐名对齐的镜子」，drift-check 靠它
 * 发现官方改名。rc.3 之后这个集合**不再是官方的镜像**——所以把「官方没有的」显式列出来，
 * 免得读代码的人以为这九个名字今天仍与官方一一对应。
 */
export const TOOLS_REMOVED_IN_RC3 = Object.freeze(['spawn_teammate']);

/**
 * Lead 专属的**官方**团队工具：不给队员。`MEMBER_TEAM_TOOL_NAMES`
 * = 官方九个减去这两个，再加队员专用的 `report_result` / `ask_lead` / `handoff_evidence`，selftest 会核对这条关系。
 * （本插件给 Lead 另加的 `wake_teammate` 不在官方名单里，见 LEAD_TEAM_TOOL_NAMES 与 WAKE_TOOL_NAME。）
 */
export const LEAD_ONLY_TEAM_TOOL_NAMES = Object.freeze(['spawn_teammate', 'interrupt_agent']);

/**
 * 队员可见的团队工具名（顺序即注册顺序）。
 * `spawn_teammate` 与 `interrupt_agent` 是 Lead 专属：前者是「再派子代理」的权限
 * （工具描述里就写着 Only the Team Lead may call this tool），后者按契约同样 Lead only。
 *
 * `report_result` 是本插件加的**队员专用**结构化汇报工具（Lead 不注册它）：
 * 它把「完成 / 受阻 / 待决 + 证据 + 验收 + 未决项」的结构固化下来，并由插件自己把这份
 * 报告投递给 Lead —— 于是「没有结构化报告就当没完成」这条纪律不再只是一句话。
 * 形状、校验与投递行为见 MAINTAINER-NOTES.md §2.4。（另有一说「机制对照 dsh-model-fusion 的同名工具」，
 * 该对照**本机未经验证**——那份插件目录现在只剩 state.sqlite，无从比对，2026-10-04 审查 P2-28。）
 */
export const MEMBER_TEAM_TOOL_NAMES = Object.freeze([
  'send_message',
  'list_agents',
  'wait_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  REPORT_TOOL_NAME,
  ASK_LEAD_TOOL_NAME,
  // 队员 → 队员投递取证包（用户 2026-12-04 需求）。**两侧都注册**：Lead 也用它把取证包
  // 投给某个审查者做独立复核（见 LEAD_TEAM_TOOL_NAMES 的注释），发件人不同、语义相同。
  HANDOFF_TOOL_NAME,
]);

/**
 * 可以指派给队员的 agent preset id —— **用户 2026-10-15 定案：只放这三个**。
 *
 * ── 为什么存 id 而不是显示名 ───────────────────────────────────────────────
 * 注册表（`@deepseek-ai/dsh-agent-preset-registry`）的键就是 id；`standard`/`ptc`
 * 在注册表里**根本没有显示名**：`list()` 只回 id，名字是官方客户端本地化的
 * （`dsh-client-ui-agent-preset/lib/client.js:225-242` 的 `BUILT_IN_PRESET_KEYS` 加上
 * 同文件 :283-316 的 `presetStandardName` = 标准模式 / `presetPtcName` = PTC 模式）。
 * 所以配置里存 id、界面按官方那套规则现取显示名，不造第二套真值。
 *
 * ── 为什么写死三个而不是列全注册表 ─────────────────────────────────────────
 * 用户明确要求「就放 PTC、标准、极简灰度模式」。代价如实记着：
 *   * `minimal-grayscale` 是**本机用户装**的 preset（~/.dsh/profiles/desktop/cordis.patch.yml
 *     里 `preset-minimal-grayscale` 那一行），换一台机器它可能不存在；
 *   * 官方新增 preset 时这里不会自动出现。
 * 两条都由「可用性」兜住：配置页把每个 id 标成可用/不可用（`get` 回包带 `agentPresets`，
 * 宿主现读 `agentPresets.list()` 并过滤 `broken`），不可用的**禁用并写明原因**而不是
 * 藏起来；运行时遇到注册表里没有的 id 会拿到官方的 `agent-preset/not-found`，记一条诊断后
 * 该队员退回「跟随 Lead」（见 lib/runtime.js 的 rebindMemberPreset）。
 *
 * 数组顺序即下拉顺序。
 */
export const TEAMMATE_PRESET_IDS = Object.freeze(['ptc', 'standard', 'minimal-grayscale']);

/**
 * 队员 persona 的**槽位名** —— 官方也是这个名字：`dsh-persona/lib/index.js:2` 与
 * `dsh-system-prompt/lib/index.js:55` 的 PERSONA_PREFIX_SECTION；`dsh-subagent/lib/index.js:517-521`
 * 给子代理覆盖 persona 用的就是同一个名字、同一个 order。
 *
 * 本包不 import 那两个包（roster.js 一个 @deepseek-ai 都不碰，理由同上面 TEAMMATE_PRESET_IDS
 * 那一段）：selftest / drift-check 才能不装宿主就直接读这个文件。
 */
export const MEMBER_PERSONA_SECTION = 'deployment:persona-prefix';

/**
 * 该槽位在官方排序表里的值 —— `dsh-system-prompt/lib/index.js:12` 的
 * `DEPLOYMENT_PERSONA_PREFIX: 0`。官方改了这里由 tools/drift-check.cjs 报红。
 */
export const MEMBER_PERSONA_ORDER = 0;

/**
 * 钉给队员的那一句 persona。**必须是常量**：不含双花括号（渲染期会被当严格变量插值，
 * selftest 那条「全部模型可见文本都不含双花括号」会当场红）、不含模型名、不按角色分叉。
 *
 * 为什么需要这一句（2026-10-16 真机量化，落点与完整理由见 lib/runtime.js 的 pinMemberPersona）：
 * persona 原本是**继承面**贡献 —— 换预设就是换继承面，也就是换这一句。而它排在 system 的
 * 第一屏（order 0，在所有工具用法段之前），所以「异步预设重绑落地」让**每一名**队员的
 * 第二次请求从第 60 字节翻面：前面那整段前缀一起不计入缓存。钉在队员自己那一层之后，
 * 换不换预设这一句都逐字节相同，第一处分叉从第 60 字节抬到第一个真正不同的段（真机逐对实测
 * 公共前缀 1,442 ~ 3,033 字节；两版在工具文档段仍有差异，所以**不是**整段复用）。
 *
 * 为什么不复用官方两份里的任何一份：它们本来就不一致 —— `minimal.patch.yml:14` 是
 * "You are a helpful software engineer assistant."，`ptc.patch.yml:15` 是
 * "You are a coding agent powered by the {{model}} model."（带一个 {{model}} 严格变量）。复用任何一份都等于让另一份的
 * 队员改口；而带模型名那份正是「换模型即翻面」的源头。
 */
export const MEMBER_PERSONA_PIN = 'You are a coding agent.';

/**
 * 队员身上要**摘掉**的工具名（这些工具来自 preset 继承，不是我们注册的）。
 *
 * 依据 dsh-tools 的 `ctx.tools.restrict({deny})`：它过滤的是**继承面**（全局层 + 作用域链上
 * 的祖先层，也就是 preset 行的贡献），本作用域自己注册的不受影响——正好是「per-child
 * capability filter」的官方语义（dsh-tools/lib/index.js 的 `view()` 注释）。
 *
 * 四条理由：
 *   1. 不给队员「目标」：goal 是 Lead 的编排手段，队员的目标就是它那一条任务。
 *   2. 不给队员「再派子代理」的权限：subagent / subagent_fork / workflow 都会起子代理，
 *      多一层递归只会烧预算并让汇报链断掉。
 *      **这一条要靠两层**（2026-10-17 更正，此前这里写的是「对 subagent 实际做不到」）：
 *      ① 本名单交给 `restrict` 去摘**继承面**（官方语义：`view()` 的 `restrictableNames` 只收继承层，
 *         own 层只进 `visible`，原话「Empty filters, unknown names, scope-local names … fail.
 *         Restrictions intersect; scoped registrations remain visible」）；
 *      ② 但官方 dsh-tool-subagent 用 installScoped 把 subagent 注册进**每个 agent 自己的层**
 *         （asar 实读 dsh-tool-subagent/lib/index.js:648-659 的 installScoped + ctx.on("agent/created")），
 *         那一层 restrict 够不着 —— 所以 `lib/runtime.js` 的 `restrictTeammateTools` 另外装了
 *         `tools.guard` 作兜底（官方口子，`dsh-tools/lib/index.js:2911-2926` 注明注册在 agent.ctx 上
 *         只对这名 agent 生效；`:2928-2936` 的 `guardReason` 在**执行前**统一判定，own 层躲不过）。
 *      真机账：本机 299 个队员会话里 **21 个**的 header.tools 出现过被本名单 deny 的名字
 *      （7 个是重绑后又被装回来，14 个从头就带着；`ask_user_question` 也在其中）。闸门：
 *      integration-test §6.1 + 变异 M35-a/M35-b。
 *   3. 摘掉 Lead 专属的团队开关：队员调用只会拿到「只有 Lead 能开启团队」的拒绝。
 *   4. 摘掉 ask_user_question：官方本来就挡（dsh-user-questions/lib/index.js:531-535 的
 *      assertLiveRoot 对非 roots() 成员抛 DELEGATED_CALLER，
 *      dsh-agent/lib/index.js:621-623 的 roots() 只含 owner===undefined 的 agent），
 *      所以队员调用是**一次注定失败的往返**；而 TEAMMATE_CARD 的纪律是「有问题停下来报告给
 *      Lead」。摘掉它让工具目录与纪律口径一致（2026-10-04 审查 P2-30）。
 *
 * 注意：`restrict` 对**不存在的名字会抛错**，所以 runtime 逐个名字 try/catch 地调用它：
 * 用户关掉某个 preset 行（例如 tool-goal、tool-ask-user）时，我们只是少摘一个，不会让队员建不出来。
 */
export const TEAMMATE_TOOL_DENY = Object.freeze([
  'create_goal',
  'get_goal',
  'update_goal',
  'subagent',
  'subagent_fork',
  'workflow',
  'enable_agent_team',
  'disable_agent_team',
  'ask_user_question',
  // ── 2026-11-17 真机 session-f0ff263b 抓出来的 P1：这里原来**漏了 interrupt_agent** ──
  // 事实：LEAD_ONLY_TEAM_TOOL_NAMES（本文件 :778）明确写着 interrupt_agent 是 Lead 专属，
  //   而它既不在成员工具表（MEMBER_TEAM_TOOL_NAMES 只有 9 个，没有它），也**不在这张 deny 表**里。
  //   后果：官方 dsh-tool-subagent-control 把它注册在 preset 层的**继承面**上
  //   （presets/dispatch-mode.patch.yml:208-209 那一行），于是它一路漏给每个队员。
  // 真机证据（scribe-context = batch:false / 原生档，它的第二步工具表 160 个里就有
  //   interrupt_agent / list_agents / wait_agent / send_message）。而官方 interrupt 的
  //   权限判据是 **ancestor authority**（dsh-subagent）：队员确实是它兄弟的 ancestor，
  //   所以这个工具在队员手里**是真的能用的** —— 它能打断其他队员的活。
  //   ptc 档看不到它（ptc executor 只送 run_code 一个 schema），只有原生档会把它摊开。
  'interrupt_agent',
]);

/**
 * 队员身上要**清空**的提示词段。
 *
 * 为什么摘掉工具还不够：`systemPrompt.section` 注册的「工具用法」段是**独立**注册的，
 * 过滤工具不会连带清掉它（dsh-tools 只提供工具 schema，不提供段）。工具没了、段还在，
 * 系统提示词就在教队员用一个它没有的工具——既浪费 token 又会让它反复发起注定失败的调用。
 *
 * `tool:${toolName}` 这种段名有两种实现：一种写死文本（必须我们清），一种在文本函数里
 * 自查 `tools.get(toolName, scope) === undefined ? '' : ...`（工具被摘掉后自己变空）。
 * 这里只列**写死文本**的那些；`orderKey` 走官方 `getSectionOrder`，拿不到时退回 fallback。
 */
export const TEAMMATE_SECTION_MUTES = Object.freeze([
  Object.freeze({ name: 'tool:goal', orderKey: 'TOOL_GOAL', fallbackOrder: 2400 }),
  Object.freeze({ name: 'tool:workflow', orderKey: 'TOOL_WORKFLOW', fallbackOrder: 2600 }),
]);

/**
 * 官方 `tool-agent-team` 行注册的**策略段名**（系统提示词里的「Team Lead 方法论」）。
 *
 * 为什么需要它：官方那九个工具的**名字与我们的完全相同**（drift-check 逐名对齐），
 * 所以「这个模式里用的是谁的团队」在工具面上分不出来 —— 但策略段分得出来。
 * 调度模式的 preset 作用域里用**同名空段**遮蔽它（`renderPrompt` 会丢掉空段），
 * 让本模式的提示词里只有我们的 PLAYBOOK，不叠加一份官方方法论。
 * 名字取自官方源码 `scoped.systemPrompt.section({ name: "team:policy", … })`；
 * drift-check 会持续校验这个名字没变。
 */
export const OFFICIAL_TEAM_POLICY_SECTION = 'team:policy';

/**
 * 队员名规则：**以某个角色 id 开头**（`<role>` 本身，或 `<role>-<任意后缀>`）。
 *
 * 为什么从「`<role>` 或 `<role>-<数字>`」放宽（2026-10-05，用户实测截图）：
 * 真实会话里 Lead 想给同一角色的两个队员起可区分的语义名，于是派出 `scout-core` /
 * `scout-validate`，两次都被本插件自己拒掉：
 *   `spawn_teammate 失败：name "scout-core" 不是合法的队员名（必须是 <角色id> 或 <角色id>-N，N>=2）`
 * 而同一天官方域服务对这两个名字**完全接受**（官方 `MEMBER_NAME` 见下），所以这条限制
 * 是本插件凭空收紧的，收益为零、代价是模型被迫用 `scout-2`/`scout-3` 这种无信息量的名字。
 *
 * 放宽后的三条口径：
 *   1. 形状以**官方**为准（逐字照抄 dsh-experimental-agent-team/lib/types/roster.js:10
 *      的 `MEMBER_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/`）——我们不再比官方更严，
 *      否则官方接受而插件拒绝的这类假失败会再次出现；
 *   2. 角色用**最长前缀**匹配（`deriveRole`）。今天 12 个角色 id 之间实测没有任何前缀关系，
 *      所以最长与首个匹配等价；写成最长是为了将来加角色时不会把 `plan-critic-x` 错判成 `plan`；
 *   3. 纯数字后缀仍从 2 起（见 isValidTeammateName）：`-N` 是本插件自动命名
 *      （nextTeammateName）自己的命名空间，`scout-0`/`scout-1` 不在其中。
 *      非数字后缀（`scout-core`）是自由标签，不再受这条约束。
 *
 * 注意：放宽的已知代价：名字与角色不再一一对应（`scout-core` 与 `scout-validate` 都是 scout）。
 * 角色只用来选模型/强度与拼派活简报，两者本就不需要唯一；需要区分时看名字即可。
 *
 * ── 2026-11-15 rc.3：官方又换了正则，这里跟过去 ─────────────────────────────
 * rc.2 及以前（dsh-experimental-agent-team/lib/types/roster.js:10）：
 *   MEMBER_NAME ≈ /^[a-z0-9]+(-[a-z0-9]+)+/  —— 允许**数字开头**、**无长度上限**
 * rc.3（dsh-subagent/src/names.ts:15 的 NAME_PATTERN）：
 *   /^[a-z][a-z0-9-]{0,31}$/u 且 value !== 'lead'
 *   —— 必须**字母开头**、总长 ≤ 32、保留字 lead 不可用。
 *
 * 我们不再比官方宽松（宽松 = 造出官方会拒的名字 → spawn 当场失败），
 * 也不再比官方更严（更严 = 官方能接受的名字被我们提前拒 → 假失败）。
 * 所以这里逐字对齐 rc.3。
 */
const OFFICIAL_MEMBER_NAME = /^[a-z][a-z0-9-]{0,31}$/u;

/** 官方保留的根名（rc.3 names.ts:12 ROOT_AGENT_NAME）：队员名不得占用。 */
const OFFICIAL_ROOT_AGENT_NAME = 'lead';

/** 有效的强度 id 只做形状校验；具体是否被模型支持由 host 侧向 llm 预检决定。 */
const EFFORT_SHAPE = /^[a-z][a-z0-9_-]*$/u;

/**
 * 从队员名推导角色 id。
 * @param name - 模型可见的队员名。
 * @returns 角色 id；名字不符合 `<role>` / `<role>-N` 或角色未知时返回 undefined。
 */
export function deriveRole(name) {
  if (typeof name !== 'string') return void 0;
  const trimmed = name.trim();
  if (trimmed === '') return void 0;
  // 形状先过官方那一关：这样「deriveRole(name) !== undefined」与「name 是一个
  // 角色派生的队员名」严格等价 —— `scout-` / `scout--2` / `Scout` 这些官方根本
  // 造不出来的名字不会被本函数认领，冷恢复路径也不需要再自己判一遍形状。
  if (!OFFICIAL_MEMBER_NAME.test(trimmed)) return void 0;
  // 最长前缀匹配（见 OFFICIAL_MEMBER_NAME 上方的口径 2）：
  //   'scout' -> 'scout'；'scout-core' -> 'scout'；'scout-2' -> 'scout'；
  //   'plan-critic-verify' -> 'plan-critic'；'lead' -> undefined（没有任何角色 id 是它的前缀）。
  let matched = '';
  for (const id of ROLE_IDS) {
    if (trimmed !== id && !trimmed.startsWith(`${id}-`)) continue;
    if (id.length > matched.length) matched = id;
  }
  return matched === '' ? void 0 : matched;
}

/**
 * 校验一个队员名是否合法且能推导出角色。
 * @param name - 候选名字。
 * @returns 合法返回 true。
 */
export function isValidTeammateName(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  // 形状口径逐字对齐官方（rc.3 names.ts 的 isAgentName）：
  //   `NAME_PATTERN.test(value) && value !== 'lead'`
  // rc.3 的正则本身已经把总长限制在 32（`{0,31}` + 首字符），所以旧的
  // `length > 64` 判断已经没有意义 —— 留着反而**更宽松**（正则才是真判据）。
  // 插件只保留**更严**的那一条：必须以角色 id 开头。
  if (trimmed.length === 0) return false;
  if (!OFFICIAL_MEMBER_NAME.test(trimmed)) return false;
  if (trimmed === OFFICIAL_ROOT_AGENT_NAME) return false;
  if (!deriveRole(trimmed)) return false;
  // 纯数字后缀是本插件自动命名（nextTeammateName）的命名空间，从 2 起；
  // `foo-0` 会被自动命名跳过，接受它等于制造一个与 `foo` 语义相同的名字。
  // 注意只对**纯数字**后缀生效：`scout-core` 这类自由标签不受约束。
  const suffix = /-(\d+)$/u.exec(trimmed);
  return suffix === null || Number(suffix[1]) >= 2;
}

/**
 * 为角色挑一个尚未占用的队员名。
 * @param role - 角色 id。
 * @param taken - 已占用的名字集合（roster 里的现有队员名，含 lead）。
 * @returns 可用的 `<role>` 或 `<role>-N`（N 从 2 起）。
 */
export function nextTeammateName(role, taken = []) {
  const used = new Set(taken);
  if (!used.has(role)) return role;
  for (let index = 2; index <= 99; index += 1) {
    const candidate = `${role}-${index}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error(`角色 "${role}" 的队员名已用尽（99 个）`);
}

/** 空配置。roles 里没有条目的角色 = 与 Lead 同模型同强度。 */
export function defaultConfig() {
  return {
    version: CONFIG_VERSION,
    roles: {},
    cache: { keepalive: { routes: {} } },
    // 自动唤醒档（2026-12-07 第九轮，用户要求「优先让 Lead 唤醒」）。
    // 落盘时总是写出来：让用户在配置文件里**看得见**有这项可调（默认值也写）。
    autoWake: AUTO_WAKE_DEFAULT,
  };
}

const LOG_OFF = () => void 0;

/**
 * 净化缓存保活设置。
 *
 * 形状（全部可选）：
 *   `cache.keepalive.routes = { '<provider>/<model>' | '<provider>' | '<线路族id>': {mode, intervalSeconds} }`
 * `mode` 只认 auto/on/off；`intervalSeconds` 夹到 [60, 3540]。坏值丢掉并记 log —— 配置页里
 * 一个手滑的字符串不该让整份配置被重置。
 */
function sanitizeCache(raw, log) {
  const out = { keepalive: { routes: {} } };
  const cache = raw?.cache;
  if (cache === undefined || cache === null) return out;
  if (typeof cache !== 'object' || Array.isArray(cache)) {
    log('cache 不是对象，已忽略');
    return out;
  }
  const keepalive = cache.keepalive;
  if (keepalive === undefined || keepalive === null) return out;
  if (typeof keepalive !== 'object' || Array.isArray(keepalive)) {
    log('cache.keepalive 不是对象，已忽略');
    return out;
  }
  const routes = keepalive.routes;
  if (routes === undefined || routes === null) return out;
  if (typeof routes !== 'object' || Array.isArray(routes)) {
    log('cache.keepalive.routes 不是对象，已忽略');
    return out;
  }
  for (const [key, value] of Object.entries(routes)) {
    if (typeof key !== 'string' || key.trim() === '') continue;
    if (value === undefined || value === null || typeof value !== 'object' || Array.isArray(value)) {
      log(`cache.keepalive.routes["${key}"] 不是对象，已忽略`);
      continue;
    }
    const clean = {};
    if (value.mode !== undefined && value.mode !== null && value.mode !== '') {
      if (typeof value.mode !== 'string' || !KEEPALIVE_MODES.includes(value.mode)) {
        log(`cache.keepalive.routes["${key}"].mode "${String(value.mode)}" 非法（只能是 ${KEEPALIVE_MODES.join('/')}），已丢弃`);
      } else {
        clean.mode = value.mode;
      }
    }
    if (value.intervalSeconds !== undefined && value.intervalSeconds !== null && value.intervalSeconds !== '') {
      const interval = clampIntervalSeconds(Number(value.intervalSeconds));
      if (interval === undefined) {
        log(`cache.keepalive.routes["${key}"].intervalSeconds "${String(value.intervalSeconds)}" 不是数字，已丢弃`);
      } else {
        clean.intervalSeconds = interval;
      }
    }
    if (Object.keys(clean).length > 0) out.keepalive.routes[key.trim()] = clean;
  }
  return out;
}

/**
 * 把任意来源的配置净化为可信形状。永不抛错：坏字段被丢掉并记入 log。
 * @param raw - 文件里读到的或客户端提交的值。
 * @param log - 诊断回调，默认丢弃。
 * @returns 净化后的配置（新对象）。
 */
export function sanitizeConfig(raw, log = LOG_OFF) {
  const out = defaultConfig();
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    if (raw !== void 0) log('配置不是对象，已重置为空配置');
    return out;
  }
  const rawVersion = raw.version;
  if (rawVersion !== void 0 && rawVersion !== CONFIG_VERSION) {
    log(`配置版本 ${String(rawVersion)} 与当前 ${CONFIG_VERSION} 不同，按当前版本读取`);
  }
  out.cache = sanitizeCache(raw, log);
  // ── 自动唤醒档（2026-12-07 第九轮）────────────────────────────────────────
  // 坏值**不静默丢掉**：它直接决定「队员失败了要不要自动救」，猜错方向的代价是一轮 turn 的钱
  // （多唤醒）或一个可救的队员被放弃（少唤醒）——两者都要让用户在诊断里看见。
  if (raw.autoWake !== void 0 && raw.autoWake !== null && raw.autoWake !== '') {
    if (typeof raw.autoWake !== 'string' || !AUTO_WAKE_MODES.includes(raw.autoWake)) {
      log(`autoWake "${String(raw.autoWake)}" 非法（只能是 ${AUTO_WAKE_MODES.join(' / ')}），已回到默认 "${AUTO_WAKE_DEFAULT}"`);
    } else {
      out.autoWake = raw.autoWake;
    }
  }
  const roles = raw.roles;
  if (typeof roles !== 'object' || roles === null || Array.isArray(roles)) {
    if (roles !== void 0) log('roles 不是对象，已忽略');
    return out;
  }
  for (const roleId of ROLE_IDS) {
    const entry = roles[roleId];
    if (entry === void 0 || entry === null) continue;
    if (typeof entry !== 'object' || Array.isArray(entry)) {
      log(`角色 "${roleId}" 的配置不是对象，已忽略`);
      continue;
    }
    const clean = {};
    const provider = entry.provider;
    const model = entry.model;
    // provider/model 必须成对，且都不为空；只有一个则**只丢模型设置**（不猜）。
    // 注意：这里以前是 continue —— 整条角色配置都被丢掉。现在角色可以只配预设不配模型，
    // 所以不能因为模型不合法就连累 preset，也不能因为只配了 preset 就整条不落盘。
    if (typeof provider === 'string' && typeof model === 'string' && provider.trim() !== '' && model.trim() !== '') {
      clean.provider = provider.trim();
      clean.model = model.trim();
      const effort = entry.reasoningEffort;
      if (effort !== void 0 && effort !== null && effort !== '') {
        if (typeof effort !== 'string' || !EFFORT_SHAPE.test(effort)) {
          log(`角色 "${roleId}" 的 reasoningEffort "${String(effort)}" 形状非法，已丢弃该强度`);
        } else {
          clean.reasoningEffort = effort;
        }
      }
    } else if (provider !== void 0 || model !== void 0) {
      log(`角色 "${roleId}" 的 provider/model 不成对或是空串，已忽略该角色的模型设置`);
    }
    // 队员的 agent 预设：白名单外的 id 丢掉（不猜），空串 = 跟随 Lead = 不写这个键。
    const preset = entry.preset;
    if (preset !== void 0 && preset !== null && preset !== '') {
      if (typeof preset !== 'string' || !TEAMMATE_PRESET_IDS.includes(preset.trim())) {
        log(`角色 "${roleId}" 的 preset "${String(preset)}" 不在可选清单（${TEAMMATE_PRESET_IDS.join(' / ')}）里，已忽略该角色的预设设置`);
      } else {
        clean.preset = preset.trim();
      }
    }
    // 批量调用档：只有显式 `false` 才关（默认开，见 roleBatchOn）。写 `true` 与不写等价，
    // 为了配置文件干净**只落 false**；非布尔值不猜意图，丢掉并记一条诊断（= 回到默认开）。
    if (entry.batch === false) clean.batch = false;
    else if (entry.batch !== void 0 && entry.batch !== null && entry.batch !== true) {
      log(`角色 "${roleId}" 的 batch "${String(entry.batch)}" 不是布尔值，已忽略（批量调用回到默认「开」）`);
    }
    if (Object.keys(clean).length > 0) out.roles[roleId] = clean;
  }
  return out;
}

/**
 * 解析一个角色最终要用的 LLM 路由。
 * @param config - 已净化的配置。
 * @param role - 角色 id。
 * @returns 有覆盖时返回 `{provider, model, reasoningEffort?}`；没有覆盖时返回 undefined（= 继承 Lead）。
 */
export function resolveRoleRoute(config, role) {
  if (typeof config !== 'object' || config === null) return void 0;
  const entry = config.roles?.[role];
  if (entry === void 0) return void 0;
  // 2026-11-07 冒烟实测修正（session-7d556240）：角色条目只配了 preset/batch、没配模型时，
  // 旧写法返回 {provider:undefined, model:undefined} —— installRouteOverride 把「键存在但值空」
  // 当成显式覆盖，spawn 被「路由不可用——provider/model 必须成对且非空」拒绝。
  // 正确语义：provider/model 任一缺失 = 该角色没有模型覆盖 = 返回 undefined（继承 Lead）。
  if (typeof entry.provider !== 'string' || entry.provider === '' ||
      typeof entry.model !== 'string' || entry.model === '') return void 0;
  return { provider: entry.provider, model: entry.model, ...entry.reasoningEffort === void 0 ? {} : { reasoningEffort: entry.reasoningEffort } };
}

/**
 * 解析一个角色要用的 agent preset id。
 *
 * 与 `resolveRoleRoute` 的关键差别：**这里没有「每次请求实时生效」这回事**。
 * preset 决定一个 agent 的工具目录与提示词组成，官方只在 agent 创建窗口里允许改（`select()` 在
 * 会话已开播时抛 `agent-preset/locked`，见 dsh-agent-preset-registry/lib/index.js:753-771），
 * 所以本函数的值只在`派新队员`那一刻被读一次；已在跑的队员保持它创建时的组合
 * （官方语义：现有 Agent 保留已经使用的组合）。配置页必须把这条写清楚。
 *
 * @param config - 已净化的配置。
 * @param role - 角色 id。
 * @returns 白名单内的 preset id；未配置时 undefined（= 跟随 Lead，不重绑）。
 */
export function resolveRolePreset(config, role) {
  if (typeof config !== 'object' || config === null) return void 0;
  const entry = config.roles?.[role];
  if (entry === void 0 || typeof entry.preset !== 'string' || entry.preset === '') return void 0;
  // 白名单在 sanitizeConfig 已经过滤过；这里再挡一次，防调用方传进未净化的对象。
  return TEAMMATE_PRESET_IDS.includes(entry.preset) ? entry.preset : void 0;
}
/**
 * 这名队员要不要「要 run_code」—— 也就是「批量调用」这个开关的值。
 *
 * ── 2026-10-21 语义变更（必须读）──────────────────────────────────────────────
 * 它原来是「要不要声明官方 `both` 档」。**DSH 0.2.1-rc.2 删掉了 both**（Config 联合类型
 * 只剩 native|ptc），于是开关改成直接决定呈现档：
 *   * 开（默认）→ lib/runtime.js 在本层挂 ptc executor → 只有 run_code，可程序内批量调用；
 *   * 关         → 挂 native executor → 全套原生工具（edit/write 直调），没有 run_code。
 * 两端都由**本开关**决定，与所选 agent 预设无关 —— 否则交付态里 12 个角色全是 preset ptc 时，
 * 开关两端会完全相同 = 拨了没反应（那是本轮修掉的静默缺陷）。
 *
 * 默认**开**（用户 2026-10-15 的决定）：配置里没写 = 开，只有显式 `batch: false` 才关。
 * 所以判据是 `!== false` 而不是 `=== true` —— 老配置文件（一个 batch 键都没有）在新版本
 * 下自动得到「开」，不需要迁移、也不需要用户重设 12 个角色。
 *
 * 官方事实（2026-11-07 asar 实读，0.2.2-rc.1）：呈现档=按作用域挂 executor 插件——
 * ptc executor 的 describe 只送 run_code（PTC_ONLY + SDK 两段），native executor 送全套 schema；
 * 选择口 selectExecutor 沿 scopeChainOf「最近的一层赢」，root 兜底 native，每作用域只准一个
 * executor（"Only one tool executor may be registered in each scope"）。
 *
 * @param config - 已净化的配置。
 * @param role - 角色 id。
 * @returns true = 开（要 run_code，走 ptc），false = 关（要原生工具，走 native）。
 */
export function roleBatchOn(config, role) {
  if (typeof config !== 'object' || config === null) return true;
  const entry = config.roles === void 0 ? void 0 : config.roles[role];
  if (entry === void 0 || entry === null || typeof entry !== 'object') return true;
  return entry.batch !== false;
}

/**
 * 一名队员的「档位组合」——工作区**节点档分段条**的数据源（T12 ①，融入 dsh-agent-teams 看板可视化）。
 *
 * 口径 = **当前配置**对该队员角色（deriveRole 最长前缀，确定性推导）的解析：
 *   * `preset` = resolveRolePreset；没配 = undefined（即「跟随 Lead」，画布上画空心段）；
 *   * `mode`   = roleBatchOn ? 'ptc' : 'native'——与 applyMemberBatch 的 wantRunCode 是
 *     同一个真值来源（roleBatchOn 默认开；角色推不出的队员同样落默认开，行为一致）。
 *
 * 为什么发「配置意图」而不是「实际挂载结果」：实际档只在安装瞬间可知（declareMemberMode
 * 的返回值没有记账），而挂载失败本来就会走诊断通道（工作区底栏的琥珀提示）——画布上
 * 再画一份等于两处真值各飘各的。历史快照里的队员按同一规则解析；角色行已删时 preset
 * 落回「跟随 Lead」——如实，不编造。
 *
 * 纯函数（同 resolveRoleRoute 的理由：同输入同输出，服务端每轮重算零成本）。
 * @param config - 已净化的配置（peekConfig() 快照）。
 * @param name - 队员名。
 * @returns {{preset: string|undefined, mode: 'ptc'|'native'}}。
 */
export function memberProfile(config, name) {
  const role = deriveRole(name);
  return {
    preset: resolveRolePreset(config, role),
    mode: roleBatchOn(config, role) ? 'ptc' : 'native',
  };
}


/**
 * 判断配置里是否有任何角色被覆盖（用于 UI 的「已配置 / 全默认」提示与 diagnostics）。
 * @param config - 已净化的配置。
 * @returns 被覆盖的角色数量。
 */
export function configuredRoleCount(config) {
  if (typeof config !== 'object' || config === null || typeof config.roles !== 'object' || config.roles === null) return 0;
  return ROLE_IDS.filter((roleId) => config.roles[roleId] !== void 0).length;
}

/**
 * 解析**一名队员本次请求**要用的路由（纯函数，可单测）。
 *
 * 优先级的真值（2026-10-01 修 bug 后）：
 *   1. `explicitRoute` —— 只在 `spawn_teammate` **工具调用显式给了 provider+model** 时存在。
 *      它是「这一次 spawn 的命令」，钉死到该队员生命周期是**正确**的；
 *   2. `roleRoute` —— 角色配置，**每次请求实时读**（`peekConfig()`）。所以用户在面板上把某角色改成
 *      另一个模型、或改回「跟随 Lead」，**已经在跑的队员下一次请求就生效**；
 *   3. 两者都没有 → `undefined` = **不覆盖** = 跟随 Lead（本插件对「跟随 Lead」的定义就是「不加任何覆盖，
 *      让官方的继承/选择自己决定」，member 每请求都会跟着 Lead 当前的选择走）。
 *   `explicitEffort` 是工具显式给的思考强度，叠加在上面两者之上（只有强度没给模型时也能生效）。
 *
 * 注意：曾经这里写成 `pinSpawnRoute` 会把**角色配置解析出来的路由**也钉住，于是「跟随 Lead」永远不生效：
 * 队员按 spawn 那一刻的旧模型一直跑下去（用户 2026-10-01 报的正是这个）。现在钉子只由显式参数产生。
 *
 * @param explicitRoute - `{provider, model}` 或 undefined。
 * @param roleRoute - `resolveRoleRoute(peekConfig(), role)` 的结果。
 * @param explicitEffort - 本次 spawn 显式给的 reasoningEffort 或 undefined。
 * @returns `{provider, model, reasoningEffort?}`（可能要覆盖）或 undefined（跟随 Lead，不覆盖）。
 */
export function resolveMemberRoute(explicitRoute, roleRoute, explicitEffort) {
  const base = explicitRoute ?? roleRoute;
  const effort = explicitEffort ?? base?.reasoningEffort;
  if (base === undefined && effort === undefined) return void 0;
  return {
    ...(base ?? {}),
    ...(effort === undefined ? {} : { reasoningEffort: effort }),
  };
}