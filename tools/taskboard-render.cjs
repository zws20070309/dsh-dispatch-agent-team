#!/usr/bin/env node
'use strict';
/**
 * taskboard-render.cjs —— 共享任务板的**真实数据 + 真实源码**渲染闸门（2026-12-07）
 *
 * 为什么需要它（这是四个静态闸门共同的盲区）：
 *   selftest / drift-check / integration-test / client-smoke-test 全都是**字符串断言**
 *   ——「这行代码在不在」。它们能证明 wsTaskBoard 被调用了，却证明不了它**画得出东西**：
 *   一个 undefined 引用、一个把 textContent 当 innerHTML 用的写法、一个被 CSS 压成
 *   0 高度的容器，四道门全是绿的。
 *
 * 做法（两步都不许省）：
 *   ① 从 lib/client.js 里按**花括号配平**切出 wsTaskBoard 的**真实函数源码**，
 *      连同它依赖的自由变量（document / wsText / wsMarkdown / wsSkeleton / wsOpenDrawer）
 *      一起喂给 new Function —— 跑的是真机上跑的那段字节，不是抄一份逻辑；
 *   ② 数据取**真实会话**里的 team/task 事件（官方 projectTaskView 的原样投影），
 *      再补 projectTaskView 会算的 ready / writeScopeWarnings 两个派生字段。
 *
 *   node tools/taskboard-render.cjs                      # 默认用 session-89e330f4…
 *   node tools/taskboard-render.cjs --session <id>       # 指定会话（默认自动挑最近一份含 team/task 的）
 *
 * 退出码：0 = 全通过；1 = 有断言失败；2 = 环境不满足（会话日志不存在 / 源码结构变了）。
 *
 * ⚠️ 它**只读**会话日志，不写任何东西。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const ZSTD = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
/**
 * 目标会话：给了 `--session` 就用它，否则**自动挑一份最近写入、且真的含 team/task 事件的**。
 *
 * ── 为什么不写死一个会话 id（2026-12-07 脱敏轮）────────────────────────────────
 * 这一版之前这里硬编码了一个真实会话 id 当默认值。两宗罪：
 *   ① 那是本机隐私（会话 id 能反查到会话目录，里面的用量属于使用画像），开源不该带；
 *   ② 对它自己的机器之外任何人都是**必然失败**——换台机器跑就「找不到会话日志」。
 * 自动挑选把这两个问题一起解决：既不泄漏，也在任何装过本插件的机器上都能跑。
 * 代价是「挑到的会话可能没有 team/task」，所以挑选时**真的去读一遍**再决定（见 pickSession）。
 */
const SESSION_ARG = (() => {
  const at = process.argv.indexOf('--session');
  return at >= 0 && at + 1 < process.argv.length ? process.argv[at + 1] : '';
})();
const SESSIONS_ROOT = path.join(
  process.env.DSH_HOME && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : path.join(os.homedir(), '.dsh'),
  'sessions',
);

/** 递归列出所有会话日志（含所在目录名 = 会话 id）。永不抛错。 */
function listSessionLogs() {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const log = path.join(dir, e.name, 'session.v4.jsonl.zstd');
      try {
        if (fs.existsSync(log)) {
          out.push({ id: e.name, log, mtime: fs.statSync(log).mtimeMs });
        }
      } catch { /* 瞬间消失的文件不算 */ }
      walk(path.join(dir, e.name));
    }
  };
  walk(SESSIONS_ROOT);
  return out;
}

/** 这份日志里有没有 team/task 事件（只看前面若干帧，够判断就行）。 */
function hasTeamTask(log) {
  let buf;
  try { buf = fs.readFileSync(log); } catch { return false; }
  const offs = [];
  let i = 0;
  while (true) { const p = buf.indexOf(ZSTD, i); if (p < 0) break; offs.push(p); i = p + 1; }
  if (offs.length === 0) return false;
  offs.push(buf.length);
  const limit = Math.min(offs.length - 1, 60);
  for (let k = 0; k < limit; k += 1) {
    try {
      const d = zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1])).toString('utf8');
      if (d.includes('"team/task"')) return true;
    } catch { /* 尾帧或坏帧 */ }
  }
  return false;
}

const PICKED = (() => {
  const all = listSessionLogs();
  if (SESSION_ARG !== '') {
    const hit = all.find((s) => s.id === SESSION_ARG);
    return { session: SESSION_ARG, log: hit === undefined ? undefined : hit.log, reason: '' };
  }
  // 最近的先试：倒序按 mtime，第一个真的含 team/task 的就是它。
  const byNewest = all.slice().sort((a, b) => b.mtime - a.mtime);
  for (const cand of byNewest) {
    if (hasTeamTask(cand.log)) return { session: cand.id, log: cand.log, reason: 'auto-picked' };
  }
  return { session: '', log: undefined, reason: all.length === 0 ? 'no-sessions' : 'no-team-task' };
})();
const SESSION = PICKED.session;
const LOG = PICKED.log;
const PLUGIN_DIR = path.resolve(__dirname, '..');
const CLIENT = path.join(PLUGIN_DIR, 'lib', 'client.js');

// ── 1) 真实任务：从会话日志折出每条任务的**最新**版本 ────────────────────────
function readTasks() {
  const buf = fs.readFileSync(LOG);
  const offs = [];
  let i = 0;
  while (true) { const p = buf.indexOf(ZSTD, i); if (p < 0) break; offs.push(p); i = p + 1; }
  offs.push(buf.length);
  const NL = String.fromCharCode(10);
  const lines = [];
  for (let k = 0; k < offs.length - 1; k += 1) {
    try {
      const d = zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1]));
      for (const l of d.toString('utf8').split(NL)) lines.push(l);
    } catch { /* 尾帧 */ }
  }
  const byId = new Map();
  for (const line of lines) {
    if (!line.trim()) continue;
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev.type !== 'team/task') continue;
    const t = ev.data && ev.data.task;
    if (!t || typeof t.id !== 'string') continue;
    byId.set(t.id, t);           // 后写覆盖前写 = 最新 revision
  }
  // projectTaskView 会补的两个派生字段（task-view.ts:46-56）。
  return [...byId.values()].map((t) => ({
    ...t,
    ready: t.status === 'pending' && (t.blockedBy ?? []).every(() => true),
    writeScopeWarnings: [],
  }));
}

// ── 2) 从 client.js 切出 wsTaskBoard 的真实源码（花括号配平）──────────────────
function extractFn(source, signature) {
  const start = source.indexOf(signature);
  if (start < 0) throw new Error('找不到 ' + signature);
  let depth = 0;
  let i = source.indexOf('{', start);
  const from = i;
  for (; i < source.length; i += 1) {
    const c = source[i];
    if (c === '{') depth += 1;
    else if (c === '}') { depth -= 1; if (depth === 0) { i += 1; break; } }
  }
  if (depth !== 0) throw new Error('花括号没配平：' + signature);
  return source.slice(start, i);
}

// ── 3) 极小 DOM 替身（只实现 wsTaskBoard 真正用到的那几个方法）─────────────────
let nextId = 0;
function createNode(tag) {
  const node = {
    tag, id: 'n' + (nextId += 1), children: [], className: '', textContent: '', title: '',
    type: '', innerHTML: '', listeners: {}, attrs: {},
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, force) { if (force === true) this._set.add(c); else if (force === false) this._set.delete(c); else if (this._set.has(c)) this._set.delete(c); else this._set.add(c); },
      contains(c) { return this._set.has(c); },
    },
    appendChild(child) { node.children.push(child); return child; },
    append(...kids) { for (const k of kids) node.children.push(k); },
    addEventListener(name, fn) { (node.listeners[name] = node.listeners[name] || []).push(fn); },
    setAttribute(k, v) { node.attrs[k] = v; },
    getAttribute(k) { return node.attrs[k]; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
  };
  // textContent 的 setter 语义：赋值会清空子节点（与真 DOM 一致）——这条很关键，
  // 任务板靠它做「先清空再重画」。
  let text = '';
  Object.defineProperty(node, 'textContent', {
    get() {
      if (node.children.length === 0) return text;
      return text + node.children.map((c) => c.textContent).join('');
    },
    set(v) { text = String(v); node.children.length = 0; },
  });
  return node;
}
const document = {
  createElement: createNode,
  // 文本节点：任务板用 createTextNode 拼写域列表（避免把内容当 HTML 解释）。
  createTextNode: (text) => {
    const n = createNode('#text');
    n.textContent = String(text);
    return n;
  },
};

// 文案：直接读 zh 字典（真实文案，不是占位）。
const clientSource = fs.readFileSync(CLIENT, 'utf8');
function dictOf(name) {
  const lines = clientSource.split('\n');
  const start = lines.findIndex((l) => l.trim().startsWith('const ' + name + ' = {'));
  if (start < 0) throw new Error('找不到字典 ' + name);
  let end = start;
  while (end + 1 < lines.length && lines[end].trim() !== '}') end += 1;
  const dict = {};
  for (let i = start + 1; i < end; i += 1) {
    const line = lines[i];
    if (!line.startsWith('    ')) continue;
    const cut = line.indexOf(':');
    if (cut <= 4) continue;
    const key = line.slice(4, cut);
    const raw = line.slice(cut + 1).trim().replace(/,$/, '');
    const m = /^'((?:\\.|[^'])*)'$/.exec(raw);
    if (m === null) continue;
    dict[key] = m[1].replace(/\\n/g, '\n').replace(/\\'/g, "'");
  }
  return dict;
}
const zh = dictOf('zh');
const wsText = (key, params) => {
  const raw = typeof zh[key] === 'string' ? zh[key] : key;
  if (params === undefined) return raw;
  return raw.replace(/\{(\w+)\}/g, (m, name) => (params[name] === undefined ? m : String(params[name])));
};
const wsMarkdown = (text) => '<md>' + String(text).slice(0, 40) + '</md>';
const wsSkeleton = (count, label) => { const b = createNode('div'); b.className = 'ws-skel'; b.textContent = label; return b; };
const opened = [];
const wsOpenDrawer = (state, node) => { opened.push(node.name); };

// ── 4) 跑真实源码 ────────────────────────────────────────────────────────────
const fnSource = extractFn(clientSource, 'function wsTaskBoard(state) {');
const factory = new Function('document', 'wsText', 'wsMarkdown', 'wsSkeleton', 'wsOpenDrawer',
  fnSource + '\n return wsTaskBoard;');
const wsTaskBoard = factory(document, wsText, wsMarkdown, wsSkeleton, wsOpenDrawer);

if (LOG === undefined || !fs.existsSync(LOG)) {
  if (SESSION_ARG !== '') {
    console.error('[taskboard-render] 你指定的会话 ' + SESSION_ARG + ' 找不到日志：'
      + '<dsh-home>/sessions/**/' + SESSION_ARG + '/session.v4.jsonl.zstd');
  } else if (PICKED.reason === 'no-team-task') {
    console.error('[taskboard-render] 自动挑选失败：本机有会话日志，但没有一份含 team/task 事件。'
      + '这条闸门要真实任务板数据，空数据跑出来的绿是假绿。');
    console.error('  先在本机用 /team 跑一次带任务板的会话，或用 --session <id> 指定一个。');
  } else {
    console.error('[taskboard-render] 自动挑选失败：' + SESSIONS_ROOT + ' 下没有任何会话日志。');
    console.error('  先在本机跑一次 DSH 会话，或用 --session <id> 指定，或设 DSH_HOME 指向正确的主目录。');
  }
  process.exit(2);
}
const tasks = readTasks();
if (tasks.length === 0) {
  console.error('[taskboard-render] 会话 ' + SESSION + ' 里一条 team/task 事件都没有 —— '
    + '这条闸门要的是真实任务板数据，空数据跑出来的绿是假绿。');
  process.exit(2);
}
const byName = new Map();
for (const t of tasks) {
  if (typeof t.ownerName === 'string' && t.ownerName !== '' && !byName.has(t.ownerName)) {
    byName.set(t.ownerName, { name: t.ownerName, id: t.ownerId, role: 'teammate', status: 'inactive' });
  }
}
const host = createNode('div');
const state = {
  taskBoard: host,
  taskBoardOff: false,
  taskOpen: new Set(),
  byName,
  // ⚠️ notes 挂在 **state** 上，不是挂在 graph 上 —— 真实回包是
  // {ok, graph, notes, historyRecovered}（lib/index.js 的 team-graph 分支），
  // wsLoad 把 notes 单独收进 state.notes。第一版探针把它塞进 graph 里，
  // 正好掩盖了实现里 graph.notes 那个 bug（fixture 比真实回包大方）。
  data: {
    tasks,
    taskRecon: { checkedAt: new Date().toISOString(), gaps: [], evidence: [] },
  },
  notes: [],
};

wsTaskBoard(state);

// ── 5) 断言 ──────────────────────────────────────────────────────────────────
let pass = 0;
const fails = [];
const check = (name, ok, detail) => { if (ok) { pass += 1; } else { fails.push(name + (detail === undefined ? '' : ' → ' + detail)); } };

const walk = (node, out = []) => {
  out.push(node);
  for (const c of node.children) walk(c, out);
  return out;
};
const all = walk(host);
const cards = all.filter((n) => n.className === 'tk' || n.className === 'tk open');
check('九条真实任务各画一张卡', cards.length === tasks.length, '实际 ' + cards.length + ' / 期望 ' + tasks.length);
const ids = all.filter((n) => n.className === 'id').map((n) => n.textContent);
check('每条任务的 id 都上墙', tasks.every((t) => ids.includes(t.id)), ids.join(','));
const subs = all.filter((n) => n.className === 'sj').map((n) => n.textContent);
check('每条任务的 subject 都上墙', tasks.every((t) => subs.includes(t.subject.trim())), subs.slice(0, 3).join(' | '));
const owners = all.filter((n) => n.className === 'ow' || n.className === 'ow none').map((n) => n.textContent);
// 归属：有 ownerName 的任务必须显示成「@名字」；没有命名的必须是「未认领」那一刻的文案。
// ⚠️ 2026-12-14 修正：真机 fixture 里确实存在**没有主人**的任务（未认领），
// 旧断言对全部任务都要求 '@名字'，于是空归属那条必然红 —— 判据写错了，不是实现错了。
// 现在两条都钉：有主的逐个对得上，无主的必须落到 unowned 文案。
const unownedText = wsText('wsTasksUnowned');
check('归属显示成 @名字（无主的显示未认领）', tasks.every((t) => {
  const want = typeof t.ownerName === 'string' && t.ownerName !== '' ? '@' + t.ownerName : unownedText;
  return owners.some((text) => text === want || text.indexOf(want) >= 0);
}), owners.join(','));
const st = all.filter((n) => typeof n.className === 'string' && n.className.startsWith('st '));
check('每条都有状态徽章', st.length === tasks.length, String(st.length));
const groups = all.filter((n) => typeof n.className === 'string' && n.className.startsWith('grp')).map((n) => n.textContent);
// 判据必须随真实数据走：有 in_progress/pending 时第一组是「进行中 / 待派」，
// 全完成时第一组才是「已完成」。旧断言把「已完成在第一组」写死了 —— 只在
// fixture 恰好全完成时成立；2026-12-20 真机 session-2581ba51 有 3 条 in_progress，
// 旧断言当场假红（实际分组顺序是对的）。
const hasLiveTask = tasks.some((t) => t.status === 'in_progress' || t.status === 'pending');
const firstGroupWant = hasLiveTask ? wsText('wsTasksGroupLive') : wsText('wsTasksGroupDone');
check('分组标题按「活 → 已完成」出现', groups[0] !== undefined && groups[0].indexOf(firstGroupWant) >= 0, JSON.stringify(groups));
check('标题行给出总数', all.some((n) => n.className === 'cnt' && n.textContent === String(tasks.length)),
  JSON.stringify(all.filter((n) => n.className === 'cnt').map((n) => n.textContent)));
// 四态计数：真实数据里 completed 与 deleted 都有，所以旧断言「已完成 = 任务总数」必然红。
// 判据改成「徽标里的每个数字都等于真实分组计数，且没有多余/缺失的态」。
const toneCount = new Map();
for (const t of tasks) { const tone = typeof t.status === 'string' ? t.status : 'pending'; toneCount.set(tone, (toneCount.get(tone) ?? 0) + 1); }
check('四态计数与真实数据一致',
  all.some((n) => {
    if (n.className !== 'sum') return false;
    const text = String(n.textContent ?? '');
    const seen = new Map();
    for (const part of text.split(' · ')) {
      const m = /^(.*?)\s+(\d+)$/u.exec(part.trim());
      if (m === null) continue;
      seen.set(m[1], Number(m[2]));
    }
    const shown = [...seen.values()].reduce((a, b) => a + b, 0);
    if (shown !== tasks.length) return false;
    return [...toneCount.entries()].every(([tone, count]) => {
      if (count === 0) return true;
      const label = wsText({
        completed: 'wsTaskCompleted', in_progress: 'wsTaskInProgress',
        pending: 'wsTaskPending', deleted: 'wsTaskDeleted',
      }[tone] ?? 'wsTaskPending');
      return seen.get(label) === count;
    });
  }),
  JSON.stringify(all.filter((n) => n.className === 'sum').map((n) => n.textContent)) + ' / 真实 ' + JSON.stringify([...toneCount.entries()]));

// 展开：点第一条卡 → 出现 .dt 正文；再点一次收起。
const firstCard = cards[0];
const click = (node) => { for (const fn of node.listeners.click || []) fn({ stopPropagation() {} }); };
click(firstCard);
const afterOpen = walk(host).filter((n) => typeof n.className === 'string' && n.className.startsWith('dt'));
check('点卡片展开任务书正文', afterOpen.length === 1, String(afterOpen.length));
check('展开状态记在 state.taskOpen（不是 DOM）', state.taskOpen.size === 1, String(state.taskOpen.size));
check('正文走 markdown 渲染器', afterOpen[0] !== undefined && JSON.stringify(afterOpen[0]).indexOf('<md>') >= 0, '没走到 wsMarkdown');
click(walk(host).filter((n) => typeof n.className === 'string' && n.className.startsWith('tk'))[0]);
check('再点一次收起', walk(host).filter((n) => typeof n.className === 'string' && n.className.startsWith('dt')).length === 0);

// 归属按钮 → 打开抽屉
const owBtns = walk(host).filter((n) => n.className === 'ow' && n.tag === 'button');
// ⚠️ 2026-12-14 修正：无主任务按设计渲染成 span（不给死按钮），
// 旧断言要求 button 数 === 任务数，于是有未认领任务时必然红。
// 判据改成「有归属的任务都渲染成可点的 button」。
const ownedCount = tasks.filter((t) => typeof t.ownerName === 'string' && t.ownerName !== '').length;
check('归属是 button（可点；无主的按设计是纯文本）', owBtns.length === ownedCount, String(owBtns.length) + ' / 有主 ' + ownedCount);
if (owBtns.length > 0) { click(owBtns[0]); check('点 @名字 打开该队员的抽屉', opened.length === 1, JSON.stringify(opened)); }

// 收起整栏
state.taskBoardOff = true;
wsTaskBoard(state);
check('收起后整栏清空（display:none 由 CSS 负责）', host.children.length === 0 && host.classList.contains('off') === true);

// 读不到 vs 确认空
state.taskBoardOff = false;
state.data = { tasks: [], taskRecon: {} };
state.notes = [{ code: 'tasksReadFailed', params: { message: 'TEAM_DISABLED' } }];
wsTaskBoard(state);
const emptyText = walk(host).filter((n) => n.className === 'empty').map((n) => n.textContent)[0] || '';
check('读失败画成「读不到 + 原因」，不是「没有任务」',
  emptyText.indexOf('TEAM_DISABLED') >= 0 && emptyText.indexOf('还没有条目') < 0, JSON.stringify(emptyText));
state.data = { tasks: [], taskRecon: {} };
state.notes = [];
wsTaskBoard(state);
const emptyText2 = walk(host).filter((n) => n.className === 'empty').map((n) => n.textContent)[0] || '';
check('确认空画成空态文案', emptyText2.indexOf('还没有条目') >= 0, JSON.stringify(emptyText2));

// 首帧（data 为 null）→ 骨架，不是空态
state.data = null;
wsTaskBoard(state);
check('首帧未到画骨架（不是「没有任务」）',
  walk(host).some((n) => n.className === 'ws-skel') && walk(host).every((n) => n.className !== 'empty'));

// ── 6) 混合状态：验分组次序（真实会话 9 条全 completed，光靠它验不出「活排最前」）──
// 字段仍是真任务的（subject/description/writeScopes 都不改），只把 status 铺开。
const mixed = tasks.map((t, i) => ({
  ...t,
  status: i === 0 ? 'in_progress' : i === 1 ? 'pending' : i === 2 ? 'deleted' : 'completed',
  blockedBy: i === 1 ? [tasks[0].id] : (t.blockedBy ?? []),
}));
const host2 = createNode('div');
const state2 = {
  taskBoard: host2, taskBoardOff: false, taskOpen: new Set(),
  byName: new Map(tasks.filter((t) => typeof t.ownerName === 'string' && t.ownerName !== '')
    .map((t) => [t.ownerName, { name: t.ownerName, role: 'teammate', status: 'inactive' }])),
  data: { tasks: mixed, taskRecon: { gaps: [], evidence: [] } },
  notes: [],
};
wsTaskBoard(state2);
const all2 = walk(host2);
const groups2 = all2.filter((n) => typeof n.className === 'string' && n.className.startsWith('grp'))
  .map((n) => n.textContent);
check('混合状态：活排最前、已完成居中、已删除沉底',
  groups2.length >= 3 && groups2[0].indexOf('进行中 / 待派') === 0
  && groups2.some((g) => g.indexOf('已完成') === 0)
  && groups2.some((g) => g.indexOf('已删除') === 0),
  JSON.stringify(groups2));
const toneOrder = all2.filter((n) => typeof n.className === 'string' && n.className.startsWith('st '))
  .map((n) => n.className.slice(3));
check('混合状态：卡片按活→完成→删除排列（不是创建序）',
  toneOrder.indexOf('deleted') > toneOrder.indexOf('completed')
  && toneOrder.indexOf('completed') > toneOrder.indexOf('in_progress'),
  JSON.stringify(toneOrder));
const depText = all2.filter((n) => n.className === 'dp').map((n) => n.textContent)[0] || '';
check('混合状态：blockedBy 画出依赖注记', depText.indexOf(tasks[0].id) >= 0, JSON.stringify(depText));

// ── 7) 多条任务：整栏必须自洽（卡片数对、分组覆盖全量）──
// 浏览器里已实测「30 条 → list 内部滚动、底栏不被挤出视口」（.probe 截图 06）；
// 这里补结构层：30 条一张不少、四态分组都出现、标题行的计数等于 30。
// 为什么值得单独一条：分组是 filter 出来的，某个 status 拼错就会**静默少画**一批
// 任务（画面上看不出来少了谁），而 count 用的又是 all.length —— 两个数字会互相矛盾。
const many = [];
for (let i = 0; i < 30; i += 1) {
  const t = tasks[i % tasks.length];
  many.push({ ...t, id: 'task-many-' + (i + 1), status: ['in_progress', 'pending', 'completed', 'deleted'][i % 4] });
}
const host3 = createNode('div');
const state3 = {
  taskBoard: host3, taskBoardOff: false, taskOpen: new Set(), byName: new Map(),
  data: { tasks: many, taskRecon: { gaps: [], evidence: [] } }, notes: [],
};
wsTaskBoard(state3);
const all3 = walk(host3);
const cards3 = all3.filter((n) => typeof n.className === 'string'
  && (n.className === 'tk' || n.className === 'tk open'));
check('30 条任务一张不少（分组 filter 不许静默漏画）', cards3.length === 30, String(cards3.length));
const ids3 = all3.filter((n) => n.className === 'id').map((n) => n.textContent);
check('30 条任务的 id 全在（漏一条就是画面上少一行而没人知道）',
  many.every((t) => ids3.includes(t.id)), ids3.length + ' 个 id');
check('30 条时标题行计数 = 30',
  all3.some((n) => n.className === 'cnt' && n.textContent === '30'),
  JSON.stringify(all3.filter((n) => n.className === 'cnt').map((n) => n.textContent)));
const groups3 = all3.filter((n) => typeof n.className === 'string' && n.className.startsWith('grp'))
  .map((n) => n.textContent).filter((g) => g.indexOf(' · ') > 0);
check('30 条时三个分组都出现且计数之和 = 30',
  groups3.length === 3
  && groups3.reduce((sum, g) => sum + Number(g.split(' · ')[1] || 0), 0) === 30,
  JSON.stringify(groups3));

console.log('真实数据：' + tasks.length + ' 条任务（' + SESSION.slice(0, 16) + '…）');
console.log('状态分布：' + JSON.stringify(tasks.reduce((acc, t) => { acc[t.status] = (acc[t.status] || 0) + 1; return acc; }, {})));
console.log('归属：' + [...new Set(tasks.map((t) => t.ownerName))].join(', '));
console.log('');
console.log('断言 ' + pass + '/' + (pass + fails.length) + ' 通过');
for (const f of fails) console.log('  FAIL  ' + f);
process.exit(fails.length === 0 ? 0 : 1);
