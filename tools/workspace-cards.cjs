#!/usr/bin/env node
'use strict';
/**
 * workspace-cards.cjs —— 卡片 / 抽屉头部 / 任务板 / 底栏的**行为闸门**（2026-12-07）
 *
 * 为什么需要它：taskboard-render.cjs 已经证明了「静态字符串断言」的盲区 ——
 * 一个把 textContent 当 innerHTML 用的写法、一个被 CSS 压成 0 高度的容器，
 * 四道字符串闸门全绿。这一轮新增的 13 条改动第一次跑变异时**有 13 条漏杀**
 * （变异后代码里那串字符还在，只是逻辑已经不对了），所以这一批必须有行为闸门。
 *
 * 做法与 taskboard-render.cjs 同一条：不抄逻辑，从 lib/client.js 里按花括号配平
 * 切出**真实函数源码**，连同它依赖的自由变量一起喂给 new Function。
 *
 *   node tools/workspace-cards.cjs
 *
 * 退出码：0 = 全通过；1 = 有断言失败；2 = 源码结构变了（切不出函数）。
 */

const fs = require('node:fs');
const path = require('node:path');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const CLIENT = path.join(PLUGIN_DIR, 'lib', 'client.js');
const clientSource = fs.readFileSync(CLIENT, 'utf8');

// ── 1) 极小 DOM 替身 ────────────────────────────────────────────────────────
let nextId = 0;
function createNode(tag) {
  const node = {
    tag, id: 'n' + (nextId += 1), children: [], className: '', title: '', type: '',
    // tagName 是真 DOM 契约（大写的标签名）。替身之前只有 tag，于是「这是不是 button」
    // 这类断言写不出来 —— 那是替身太薄，补在这里而不是把断言改歪。
    get tagName() { return String(tag).toUpperCase(); },
    innerHTML: '', listeners: {}, attrs: {}, style: {}, parentNode: null,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, force) { if (force === true) this._set.add(c); else if (force === false) this._set.delete(c); else if (this._set.has(c)) this._set.delete(c); else this._set.add(c); },
      contains(c) { return this._set.has(c); },
    },
    appendChild(child) { child.parentNode = node; node.children.push(child); return child; },
    insertBefore(child, ref) {
      const at = ref === null || ref === undefined ? node.children.length : node.children.indexOf(ref);
      child.parentNode = node;
      node.children.splice(at < 0 ? node.children.length : at, 0, child);
      return child;
    },
    append(...kids) { for (const k of kids) { k.parentNode = node; node.children.push(k); } },
    replaceChild(fresh, old) {
      const at = node.children.indexOf(old);
      if (at >= 0) { fresh.parentNode = node; node.children[at] = fresh; }
      return old;
    },
    remove() {
      const p = node.parentNode;
      if (p !== null && p !== undefined) {
        const at = p.children.indexOf(node);
        if (at >= 0) p.children.splice(at, 1);
        node.parentNode = null;
      }
    },
    addEventListener(name, fn) { (node.listeners[name] = node.listeners[name] || []).push(fn); },
    setAttribute(k, v) { node.attrs[k] = String(v); },
    getAttribute(k) { return node.attrs[k]; },
  };
  // firstChild / firstElementChild 必须是**惰性**的（children 会变），且空时必须返回
  // **null**（真 DOM 的契约）—— 写成对象字面量的属性会读到 undefined，而 wsSyncDrawerAct
  // 用 `existing === null` 判断「角标在不在」，undefined 会让它掉进「就地改」分支再崩。
  Object.defineProperty(node, 'firstChild', { get() { return node.children[0] ?? null; } });
  Object.defineProperty(node, 'firstElementChild', { get() { return node.children[0] ?? null; } });
  let text = '';
  Object.defineProperty(node, 'textContent', {
    get() {
      if (node.children.length === 0) return text;
      return text + node.children.map((c) => c.textContent).join('');
    },
    set(v) { text = String(v); for (const c of node.children) c.parentNode = null; node.children.length = 0; },
  });
  // innerHTML 的 setter：真 DOM 会**解析**标记并建子节点。wsNodeCard / wsUpdateCard 用
  // `el.innerHTML = '<b></b> out'` 这种写法先建骨架、再 querySelector('b') 填值 ——
  // 替身不解析的话 querySelector 返回 null，真实代码直接崩（那不是代码的错，是替身太薄）。
  // 这里只解析本闸门用得到的那几种：`<tag attr="v">` 开/闭标签与纯文本。
  Object.defineProperty(node, 'innerHTML', {
    get() { return node.children.map((c) => c.outerHTML ?? c.textContent).join(''); },
    set(v) {
      for (const c of node.children) c.parentNode = null;
      node.children.length = 0;
      text = '';
      const src = String(v);
      const stack = [node];
      const re = /<(\/?)([a-zA-Z0-9]+)([^>]*?)(\/?)>|([^<]+)/g;
      let m;
      while ((m = re.exec(src)) !== null) {
        if (m[5] !== undefined) {
          const t = createNode('#text'); t.textContent = m[5];
          stack[stack.length - 1].appendChild(t);
          continue;
        }
        const closing = m[1] === '/';
        const tag = m[2];
        const attrText = m[3] ?? '';
        if (closing) { if (stack.length > 1) stack.pop(); continue; }
        const child = createNode(tag);
        const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
        let a;
        while ((a = attrRe.exec(attrText)) !== null) {
          if (a[1] === '/') continue;
          child.setAttribute(a[1], a[2] ?? '');
          if (a[1] === 'class') child.className = a[2] ?? '';
        }
        stack[stack.length - 1].appendChild(child);
        if (m[4] !== '/') stack.push(child);
      }
    },
  });
  // querySelector / querySelectorAll：只支持本闸门用到的几种选择器
  //   '.cls'、'.cls .cls2'、'.a b'、'.a .b c'、'tag.cls'、'.a:nth-child(N) b'
  const selfMatches = (n, sel) => {
    if (sel.startsWith('.')) return String(n.className).split(/\s+/).includes(sel.slice(1));
    const m = /^([a-z0-9]+)\.([A-Za-z0-9_-]+)$/.exec(sel);
    if (m !== null) return n.tag === m[1] && String(n.className).split(/\s+/).includes(m[2]);
    return n.tag === sel;
  };
  const nthOf = (sel) => {
    const m = /^(.*):nth-child\((\d+)\)$/.exec(sel);
    return m === null ? null : { base: m[1], index: Number(m[2]) };
  };
  const matchPath = (n, parts) => {
    // parts 是从外到内的选择器链；n 必须匹配最后一段，且向上能找到整条链
    if (parts.length === 0) return false;
    if (!selfMatches(n, parts[parts.length - 1])) return false;
    let rest = parts.slice(0, -1);
    let cur = n.parentNode;
    while (rest.length > 0 && cur !== null && cur !== undefined) {
      if (selfMatches(cur, rest[rest.length - 1])) rest = rest.slice(0, -1);
      cur = cur.parentNode;
    }
    return rest.length === 0;
  };
  node.querySelectorAll = (selector) => {
    const parts = selector.trim().split(/\s+/);
    const out = [];
    const visit = (n) => {
      for (const c of n.children) {
        const nth = nthOf(parts[parts.length - 1]);
        if (nth !== null) {
          const base = parts.slice(0, -1).concat([nth.base]);
          if (matchPath(c, base)) {
            const siblings = n.children.filter((x) => selfMatches(x, nth.base));
            if (siblings.indexOf(c) === nth.index - 1) out.push(c);
          }
        } else if (matchPath(c, parts)) out.push(c);
        visit(c);
      }
    };
    visit(node);
    return out;
  };
  node.querySelector = (selector) => node.querySelectorAll(selector)[0] ?? null;
  return node;
}
const document = {
  createElement: createNode,
  createElementNS: (_ns, tag) => createNode(tag),
  createTextNode: (text) => { const n = createNode('#text'); n.textContent = String(text); return n; },
};

// ── 2) 真实字典 ─────────────────────────────────────────────────────────────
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
    dict[key] = m[1].replace(/\\n/g, '\n').replace(/\\'/g, "'").replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  }
  return dict;
}
const zh = dictOf('zh');
const wsText = (key, params) => {
  const raw = typeof zh[key] === 'string' ? zh[key] : key;
  if (params === undefined) return raw;
  return raw.replace(/\{(\w+)\}/g, (m, name) => (params[name] === undefined ? m : String(params[name])));
};

// ── 3) 切真实函数源码 ───────────────────────────────────────────────────────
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

const wsFmtN = (n) => {
  const v = Number(n);
  if (!Number.isFinite(v) || v === 0) return '0';
  if (v >= 1e6) return (v / 1e6).toFixed(v >= 1e7 ? 0 : 1) + 'M';
  if (v >= 1e3) return (v / 1e3).toFixed(v >= 1e4 ? 0 : 1) + 'k';
  return String(Math.round(v));
};
const wsFmtD = (ms) => {
  const v = Number(ms);
  if (!Number.isFinite(v) || v <= 0) return '—';
  const s = Math.round(v / 1000);
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm' + String(s % 60).padStart(2, '0') + 's';
  return Math.floor(m / 60) + 'h' + String(m % 60).padStart(2, '0') + 'm';
};
const wsSvg = (tag, attrs) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const key of Object.keys(attrs)) node.setAttribute(key, String(attrs[key]));
  return node;
};
const wsPct = (r) => (Number.isFinite(Number(r)) ? Math.round(Number(r) * 100) : 0) + '%';
const wsMarkdown = (t) => '<md>' + String(t).slice(0, 40) + '</md>';
const wsSkeleton = (count, label, row) => { const b = createNode('div'); b.className = 'ws-skel' + (row === true ? ' row' : ''); b.textContent = label; return b; };
const wsOpenDrawer = () => {};
// 剪贴板替身（2026-12-07）：卡片上那颗「复制会话 ID」只能靠它驱动。
// 记录每一次写入的**原文**，并允许测试切换成功/失败 —— 否则「复制到缩略串」这类
// 变异会假绿（替身不记内容就无从断言）。
// ⚠️ 这个替身必须能**同步冲刷**：本闸门是同步 CJS（没有顶层 await），
// 而产品的反馈在 .then() 里。所以替身把 pending 回调记下来，由 flushClip() 同步跑。
let clipCalls = [];
let clipOk = true;
let clipPending = [];
const wsWriteClipboard = (text) => {
  clipCalls.push(text);
  const ok = clipOk;
  return { then: (fn) => { clipPending.push(() => fn(ok)); return { catch: () => {} }; } };
};
const flushClip = () => { const ps = clipPending; clipPending = []; for (const fn of ps) fn(); };
// 最小 window 替身：那颗图标用 window.setTimeout 做 1.2s 复位。
// 替身把定时器**记下来**而不是真跑 —— 测试要能断言「挂了几次、撤了几次」，
// 而真实计时会让闸门变成 1.2 秒一轮的慢测。
let winTimers = [];
let winCleared = [];
let winSeq = 0;
const fakeWindow = {
  setTimeout: (fn, ms) => { winSeq += 1; winTimers.push({ id: winSeq, fn, ms }); return winSeq; },
  clearTimeout: (id) => { winCleared.push(id); },
};
/** 跑掉所有挂起的定时器（模拟 1.2s 过去）。 */
const runTimers = () => {
  const pending = winTimers.slice();
  winTimers = [];
  for (const t of pending) t.fn();
};
// 实时活动的**可控替身**（2026-12-07）：角标里「本步已生成 N 字」只能靠它驱动。
// 写死 null 的话，那条分支永远走不到 —— 于是「角标不显示字数」这类变异会假绿。
let liveOverride = null;
const wsLiveActivity = () => liveOverride;
const ACTIVITY_KINDS = new Set(['thinking', 'replying', 'tool', 'retry', 'compaction']);
const wsToolShort = (name) => { const parts = String(name).split('__').filter((p) => p !== ''); return parts.length > 1 ? parts[parts.length - 1] : String(name); };
const wsActDuration = () => '1s';
const wsFormatClock = (ms) => { const d = new Date(Number(ms)); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); };
const wsCtxTip = () => 'ctx';
const wsRing = () => { const s = wsSvg('svg', {}); s.className = 'ring'; return s; };
const wsRoleOf = (node) => (typeof node?.roleId === 'string' ? node.roleId : '');
const wsTaskTip = () => '';
const wsTpsTip = () => 'tps';

// 真实源码：占比条取值、卡片、就地刷新、抽屉角标、任务板、底栏
const splitSrc = extractFn(clientSource, 'function wsSplitOf(node) {');
const sparkSrc = extractFn(clientSource, 'function wsSparkOf(node) {');
const sparkSvgSrc = extractFn(clientSource, 'function wsSparkSvg(spark) {');
const firstTimeSrc = extractFn(clientSource, 'function wsFirstTimeOf(node) {');
const actOfSrc = extractFn(clientSource, 'function wsActivityOf(node) {');
const actChipSrc = extractFn(clientSource, 'function wsActChip(act) {');
const liveTextKeySrc = extractFn(clientSource, 'function wsLiveTextKeyOf(name) {');
const drawerActSrc = extractFn(clientSource, 'function wsSyncDrawerAct(host, node) {');
const stateOfSrc = extractFn(clientSource, 'function wsStateOf(node) {');
const cardTipSrc = extractFn(clientSource, 'function wsCardTip(node) {');
const profClassSrc = extractFn(clientSource, 'function wsProfPresetClass(preset) {');
const profTipSrc = extractFn(clientSource, 'function wsProfTip(prof) {');
const sidCopySrc = extractFn(clientSource, 'function wsSidCopyBtn(node) {');
const cardSrc = extractFn(clientSource, 'function wsNodeCard(state, node) {');
const updateSrc = extractFn(clientSource, 'function wsUpdateCard(state, el, node) {');
const boardSrc = extractFn(clientSource, 'function wsTaskBoard(state) {');
const statusSrc = extractFn(clientSource, 'function wsStatusbar(state) {');

const factory = new Function(
  'document', 'wsText', 'wsFmtN', 'wsFmtD', 'wsSvg', 'wsPct', 'wsMarkdown', 'wsSkeleton',
  'wsOpenDrawer', 'wsLiveActivity', 'ACTIVITY_KINDS', 'wsToolShort', 'wsActDuration', 'wsWriteClipboard', 'window',
  'wsFormatClock', 'wsCtxTip', 'wsRing', 'wsRoleOf', 'wsTaskTip', 'wsTpsTip',
  splitSrc + '\n' + sparkSrc + '\n' + sparkSvgSrc + '\n' + firstTimeSrc + '\n' + actOfSrc + '\n' + actChipSrc + '\n' + drawerActSrc + '\n'
  + liveTextKeySrc + '\n' + stateOfSrc + '\n' + cardTipSrc + '\n' + profClassSrc + '\n' + profTipSrc + '\n' + sidCopySrc + '\n'
  + cardSrc + '\n' + updateSrc + '\n' + boardSrc + '\n' + statusSrc + '\n'
  + 'return { wsSplitOf, wsSparkOf, wsSparkSvg, wsFirstTimeOf, wsActivityOf, wsActChip, wsSyncDrawerAct, wsLiveTextKeyOf, wsStateOf, wsSidCopyBtn, wsNodeCard, wsUpdateCard, wsTaskBoard, wsStatusbar };',
);
const api = factory(document, wsText, wsFmtN, wsFmtD, wsSvg, wsPct, wsMarkdown, wsSkeleton,
  wsOpenDrawer, wsLiveActivity, ACTIVITY_KINDS, wsToolShort, wsActDuration, wsWriteClipboard, fakeWindow,
  wsFormatClock, wsCtxTip, wsRing, wsRoleOf, wsTaskTip, wsTpsTip);

// ── 4) 断言 ─────────────────────────────────────────────────────────────────
let pass = 0;
const fails = [];
const check = (name, ok, detail) => { if (ok) pass += 1; else fails.push(name + (detail === undefined ? '' : ' → ' + detail)); };
const walk = (node, out = []) => { out.push(node); for (const c of node.children) walk(c, out); return out; };
const cls = (n) => String(n.className);
const node = (over = {}) => ({
  id: 'sess-1', name: 'builder-a', role: 'teammate', status: 'running', model: 'gpt', profile: undefined,
  runtimeMs: 100000, toolBusyMs: 30000, generatingMs: 70000, tps: 12.3, hasUsage: true, cacheReported: true,
  usage: { outputTokens: 1200, uncachedInputTokens: 300, cacheReadTokens: 900, cacheWriteTokens: 0 },
  cacheHit: 0.75, contextWindow: 200000, pressureTokens: 50000, todo: { done: 2, running: 1, total: 5 },
  filesWrote: 7, filesRead: 23, firstTime: 1790000000000, activity: 'thinking', activitySince: 1790000000000,
  taskTip: { total: 0, rows: [], omitted: 0 }, ...over,
});
const stateFor = (over = {}) => ({ byName: new Map(), taskOpen: new Set(), notes: [], taskBoard: createNode('div'), statusEl: createNode('div'), ...over });

// ⓪-sid 会话 ID 显示与复制（2026-12-07 用户要求：工作区里要能复制会话 ID）
// 判据必须落在**真实函数**上：显示串的省略方式错了会让两个会话看起来一样（用户会复制错的），
// 而复制本身错了（复制到缩短值）是更严重的一类 —— 所以两条都要断言。
const sidSrc = extractFn(clientSource, 'function wsSidLabel(id) {');
const wsSidLabel = new Function(sidSrc + '\nreturn wsSidLabel;')();
const FULL = 'session-89e330f4-8694-447b-8926-433853d22355';
const label = wsSidLabel(FULL);
check('会话 ID 显示串保留 session- 前缀', label.indexOf('session-') === 0, label);
// 尾巴 8 位必须保留 —— uuid 前几位常常相同，末几位才是区分度。
check('会话 ID 显示串保留末尾 8 位（区分度最高那段）', label.slice(-8) === FULL.slice(-8), label);
check('会话 ID 显示串中间省略（不许原样铺满顶栏）', label.indexOf('…') > 0 && label.length < FULL.length, label);
// 两个只有末尾不同的 ID，显示串必须不同（否则用户会复制错）
const a1 = wsSidLabel('session-11111111-1111-1111-1111-111111111111');
const a2 = wsSidLabel('session-11111111-1111-1111-1111-222222222222');
check('末位不同的两个 ID 显示串必须不同', a1 !== a2, a1 + ' vs ' + a2);
check('短 id 原样显示（没什么可省略）', wsSidLabel('session-abcd') === 'session-abcd', wsSidLabel('session-abcd'));
check('空 id 返回空串', wsSidLabel('') === '' && wsSidLabel(undefined) === '');
// 顶栏必须真的把它 append 进去，且复制的是**原文整串**（不是 label）
const openFn = extractFn(clientSource, 'function openWorkspace(sessionId) {');
check('顶栏把会话 ID chip 挂上去了', openFn.includes('top.append(title, sub, sid, sp,'), 'openWorkspace 的 top.append 里没有 sid');
check('复制用的是原文 sessionId（不是缩短后的显示值）',
  /wsWriteClipboard\(want\)/.test(openFn) && /const want = typeof sessionId === 'string'/.test(openFn),
  '复制源不是 sessionId 原文 —— 用户会复制到 … 缩略串');
// ⚠️ 只断言「三个键都出现过」是不够的：变异实测（把成功/失败压成同一个键）**存活过** ——
// 因为两个键的**字面量**都还在源码里，只是不再按 ok 分叉。
// 用户读的是那**一句话**，所以必须断言「按 ok 分叉」这个结构本身。
// ⚠️ 判据必须钉在 **sidVal.textContent** 上。第一版写成裸的「ok === true ? A : B」，
// 而紧邻的 `sid.title = ok === true ? … : …` 那行**也**匹配同一个正则 —— 于是把
// `sidVal.textContent` 压成常量后，断言被 title 那行骗过（变异实测存活）。
// 这是「断言命中了隔壁的相似代码」这一类假绿，判据要带左值。
check('复制反馈的**文字**按 ok 分叉（成功说成功、失败说失败）',
  /sidVal\.textContent = ok === true \? wsText\('wsSidCopied'\) : wsText\('wsSidCopyFailed'\)/.test(openFn),
  'sidVal.textContent 没有按 ok 分叉');
check('失败时也换 title（否则悬停还写着「点击复制」）',
  /sid\.title = ok === true \? wsText\('wsSidCopied'\) : wsText\('wsSidCopyFailed'\)/.test(openFn));
check('三态文案各自存在（成功/失败/空）',
  openFn.includes("wsText('wsSidCopied')") && openFn.includes("wsText('wsSidCopyFailed')") && openFn.includes("wsText('wsSidEmpty')"));
// 复位定时器必须**先撤再挂**：连点两次时旧定时器不撤，第二次的还原会被第一次的回调提前触发
// （症状：连点后「已复制」一闪就没）。变异实测：把 clearTimeout 那行去掉，闸门曾存活。
check('连点保护：挂新定时器前必须先撤旧的',
  /if \(sidTimer !== 0\) \{ window\.clearTimeout\(sidTimer\); sidTimer = 0 \}/.test(openFn) && openFn.includes('sidReset()'),
  'sidReset 没有真的 clearTimeout（连点会一闪就没）');
check('没有会话 ID 时按钮禁用（点了没反应比没有按钮更糟）', /sid\.disabled = true/.test(openFn));
check('复位定时器登记在 state 上（关窗要能撤，否则回调改已卸载节点）',
  openFn.includes('sidReset,') && clientSource.includes('if (typeof state.sidReset === \'function\') state.sidReset()'));

// ⓪-sidcopy 卡片上的「复制会话 ID」图标（2026-12-07 用户要求）
// 三条必须钉住的纪律，每条都对应一个真实会发生的故障：
//   ① 复制的是 node.id **原文** —— 复制到缩略串 = 给用户一份残缺 ID；
//   ② 点击必须 hasStopPropagation —— 卡片 onclick 是开抽屉，不拦会「复制 + 顺手开抽屉」；
//   ③ 建卡与就地刷新共用同一个构造函数 —— 两处各写一份会「刚建出来能点、刷一轮变死图标」。
const sidNode = { id: 'session-89e330f4-8694-447b-8926-433853d22355', name: 'builder-a', role: 'teammate' };
const scBtn = api.wsSidCopyBtn(sidNode);
// tagName 按真 DOM 契约是**大写**的（'BUTTON'），替身已补这个契约。
check('复制图标是 button（可聚焦、可回车触发）', scBtn.tagName === 'BUTTON', scBtn.tagName);
check('复制图标的类名是 sidcopy', String(scBtn.className) === 'sidcopy', scBtn.className);
// ⚠️ 判据不能用 innerHTML 字符串：替身的 setter 会**解析**标记建子节点，读回来是序列化后的样子。
// 真 DOM 也不保证 innerHTML 逐字保留（属性顺序会被规范化）。所以按**结构**判：有一颗 svg 子节点。
check('复制图标内联了 SVG 图标（不是文字占位）',
  scBtn.children.length === 1 && String(scBtn.children[0].tag).toLowerCase() === 'svg',
  JSON.stringify(scBtn.children.map((c) => c.tag)));
check('悬停说明带队员名与完整 id',
  String(scBtn.title).indexOf('builder-a') >= 0 && String(scBtn.title).indexOf(sidNode.id) >= 0, scBtn.title);
check('aria-label 与 title 同源（读屏用户也拿得到）', scBtn.getAttribute('aria-label') === scBtn.title);
// ② 点击 → 复制原文 + 必须有 stopPropagation
let stopped = 0; let prevented = 0;
clipCalls = []; clipOk = true;
const evt = { stopPropagation: () => { stopped += 1; }, preventDefault: () => { prevented += 1; } };
for (const fn of (scBtn.listeners.click || [])) fn(evt);
check('点击时 stopPropagation（否则会顺带打开抽屉）', stopped >= 1, 'stopPropagation 调用次数=' + stopped);
check('点击时 preventDefault', prevented >= 1);
check('复制的是 node.id 原文（不是名字、不是缩略串）',
  clipCalls.length === 1 && clipCalls[0] === sidNode.id, JSON.stringify(clipCalls));
// 没有 id 的节点：禁用并如实说明（点了没反应比没有按钮更糟）
const noIdBtn = api.wsSidCopyBtn({ id: '', name: 'x', role: 'teammate' });
check('没有会话 id 时按钮禁用', noIdBtn.disabled === true);
check('没有会话 id 时说明不是「复制」（不许点了没反应还说能复制）',
  String(noIdBtn.title) === zh.wsSidCopy, noIdBtn.title);
// ③ 建卡时真的把它挂进底栏，且在 .rg 之前（.rg 是贴着右边缘那一格，放它后面会溢出）
const sidCard = api.wsNodeCard(stateFor(), node({ id: 'session-abcdef12' }));
const sidCardAll = walk(sidCard);
const sidBtnEl = sidCardAll.find((n) => cls(n) === 'sidcopy');
check('建卡画了复制会话 ID 图标', sidBtnEl !== undefined);
const ftEl = sidCardAll.find((n) => cls(n) === 'ft');
if (ftEl !== undefined && sidBtnEl !== undefined) {
  const order = ftEl.children.map((c) => cls(c));
  const atBtn = order.indexOf('sidcopy');
  const atRing = order.indexOf('rg');
  check('复制图标排在 .rg 之前（.rg 贴右边缘，排它后面会溢出卡片）',
    atBtn >= 0 && atRing > atBtn, JSON.stringify(order));
}
check('建卡时就写入了 data-sid（就地刷新据此判断要不要换新的）',
  sidBtnEl !== undefined && sidBtnEl.getAttribute('data-sid') === 'session-abcdef12',
  sidBtnEl?.getAttribute('data-sid'));
// ④ 就地刷新不许整卡重建（否则正在显示的「已复制」对勾会被打断）
const sidUp = api.wsNodeCard(stateFor(), node({ id: 'session-abcdef12' }));
const sidBefore = walk(sidUp).find((n) => cls(n) === 'sidcopy');
api.wsUpdateCard(stateFor(), sidUp, node({ id: 'session-abcdef12' }));
const sidAfter = walk(sidUp).find((n) => cls(n) === 'sidcopy');
check('id 没变时就地刷新**不重建**那颗图标（否则反馈对勾一闪就没）',
  sidBefore !== undefined && sidAfter === sidBefore, '同一性丢了（被重建）');
// id 变了才换新的
api.wsUpdateCard(stateFor(), sidUp, node({ id: 'session-99999999' }));
const sidChanged = walk(sidUp).find((n) => cls(n) === 'sidcopy');
check('id 变了换一颗新图标（data-sid 跟着更新）',
  sidChanged !== undefined && sidChanged !== sidBefore && sidChanged.getAttribute('data-sid') === 'session-99999999',
  sidChanged?.getAttribute('data-sid'));
// ④b 反馈三态：成功换成对勾、失败换成叉号、1.2s 后复位成复制图标
// 为什么必须断言**形状**：只变色的话色觉障碍用户看不出成功还是失败（这条写在函数注释里，
// 注释不算数，得有闸门）。
const fbBtn = api.wsSidCopyBtn({ id: 'session-abcdef12', name: 'builder-a', role: 'teammate' });
const svgPathOf = (b) => (b.children[0] === undefined ? '' : String(b.children[0].children[0]?.getAttribute('d') ?? ''));
const copyPath = svgPathOf(fbBtn);
clipCalls = []; clipOk = true; winTimers = []; winCleared = [];
for (const fn of (fbBtn.listeners.click || [])) fn({ stopPropagation: () => {}, preventDefault: () => {} });
flushClip();
const okPath = svgPathOf(fbBtn);
check('复制成功 → 图标换成对勾（形状变了，不只是颜色）', okPath !== copyPath && okPath.indexOf('13 5') >= 0, okPath);
check('复制成功 → 加 .ok 类（转绿）', fbBtn.classList.contains('ok'), String(fbBtn.className));
check('复制成功 → 悬停说明带队员名（说清复制了谁的）',
  String(fbBtn.title).indexOf('builder-a') >= 0, fbBtn.title);
// 1.2s 后复位
runTimers();
check('1.2s 后图标复位成复制图标', svgPathOf(fbBtn) === copyPath, svgPathOf(fbBtn));
check('1.2s 后 .ok 类被摘掉', !fbBtn.classList.contains('ok'), String(fbBtn.className));
// 失败分支
const failBtn = api.wsSidCopyBtn({ id: 'session-abcdef12', name: 'builder-a', role: 'teammate' });
clipCalls = []; clipOk = false; winTimers = [];
for (const fn of (failBtn.listeners.click || [])) fn({ stopPropagation: () => {}, preventDefault: () => {} });
flushClip();
check('复制失败 → 图标换成叉号（不是对勾）', svgPathOf(failBtn) !== okPath && svgPathOf(failBtn) !== copyPath, svgPathOf(failBtn));
check('复制失败 → 加 .fail 类（转红）', failBtn.classList.contains('fail'), String(failBtn.className));
check('复制失败 → 悬停说明说「失败」而不是「已复制」',
  String(failBtn.title) === zh.wsSidCopyFailed, failBtn.title);
// 连点保护：挂新定时器前必须撤旧的（否则第一次的回调把第二次的对勾提前抹掉）
const dblBtn = api.wsSidCopyBtn({ id: 'session-abcdef12', name: 'builder-a', role: 'teammate' });
clipCalls = []; clipOk = true; winTimers = []; winCleared = [];
for (const fn of (dblBtn.listeners.click || [])) fn({ stopPropagation: () => {}, preventDefault: () => {} });
flushClip();
for (const fn of (dblBtn.listeners.click || [])) fn({ stopPropagation: () => {}, preventDefault: () => {} });
flushClip();
check('连点两次会撤掉旧定时器（否则「已复制」一闪就没）', winCleared.length >= 1, 'clearTimeout 次数=' + winCleared.length);

// ⑤ 从无到有：旧卡（刷新前没有这颗图标）补上
const bareFt = createNode('div'); bareFt.className = 'ft';
const bareCard = createNode('div'); bareCard.className = 'ws-node';
bareCard.appendChild(bareFt);
api.wsUpdateCard(stateFor(), bareCard, node({ id: 'session-abcdef12' }));
check('旧卡（没有这颗图标）刷新后补上', walk(bareCard).some((n) => cls(n) === 'sidcopy'));

// ⓪ wsStateOf：Lead 的状态必须按**证据**判，不许无条件画成 running（2026-12-07 用户截图）
// 现场：Lead 已经干完活（TODO 0/0/0、最后一轮 turn/end=completed、activityOf 返回 undefined），
// 卡片上的点却是**蓝色脉冲**，永远不转绿。根因就是那一行 `if (node.role === 'lead') return 'running'`。
// 判据必须能抓住「无条件 running」这个变异 —— 所以下面每条都断言**具体值**，不是「不是 running」。
liveOverride = null;
const leadDone = { id: 'lead', name: 'lead', role: 'lead', status: 'active', hasUsage: true, lastTime: 1790000000000, openTurns: 0, lastTurnEndReason: 'completed' };
check('Lead 干完活 → done（不是 running）', api.wsStateOf(leadDone) === 'done', api.wsStateOf(leadDone));
check('Lead 上一轮 error → failed（不许被绿色吞掉）',
  api.wsStateOf({ ...leadDone, lastTurnEndReason: 'error' }) === 'failed',
  api.wsStateOf({ ...leadDone, lastTurnEndReason: 'error' }));
check('Lead 撞输出上限 → failed',
  api.wsStateOf({ ...leadDone, lastTurnEndReason: 'max-tokens' }) === 'failed');
check('Lead turn 没闭合（死在半路）→ failed',
  api.wsStateOf({ ...leadDone, openTurns: 1 }) === 'failed');
check('Lead 从没跑过（无 usage 无时间戳）→ idle', api.wsStateOf({ id: 'lead', name: 'lead', role: 'lead', status: 'active' }) === 'idle',
  api.wsStateOf({ id: 'lead', name: 'lead', role: 'lead', status: 'active' }));
// 宿主那边还在做事（activity 非空）→ running（这条不能被上一条修坏）
check('Lead 宿主 activity=thinking → running',
  api.wsStateOf({ ...leadDone, activity: 'thinking' }) === 'running',
  api.wsStateOf({ ...leadDone, activity: 'thinking' }));
// 浏览器半的实时覆盖层有值（宿主那份还没结算）→ running
liveOverride = { kind: 'replying', since: Date.now() - 1000 };
check('Lead 只有实时覆盖层有值 → running（不等到整步结算）',
  api.wsStateOf({ ...leadDone, lastTurnEndReason: 'completed' }) === 'running',
  api.wsStateOf(leadDone));
liveOverride = null;
// 队员侧不受影响（回归：别把 Lead 的修法溅到队员身上）
check('队员 running 仍按 status 判', api.wsStateOf(node({ status: 'running', role: 'teammate' })) === 'running');
check('队员 inactive + completed → done', api.wsStateOf(node({ status: 'inactive', role: 'teammate' })) === 'done',
  api.wsStateOf(node({ status: 'inactive', role: 'teammate' })));

// ① wsSplitOf 的「没有测量」判据
const s1 = api.wsSplitOf({ runtimeMs: 100000, toolBusyMs: 30000 });
check('wsSplitOf：70/30 → 70%', s1 !== null && s1.genPct === 70 && s1.gen === 70000 && s1.busy === 30000, JSON.stringify(s1));
check('wsSplitOf：runtimeMs=0 返回 null（没跑过不画 100%）', api.wsSplitOf({ runtimeMs: 0, toolBusyMs: 0 }) === null);
check('wsSplitOf：runtimeMs 缺失返回 null', api.wsSplitOf({}) === null);
check('wsSplitOf：busy 大于 total 时夹住（不出现负的生成时长）',
  api.wsSplitOf({ runtimeMs: 1000, toolBusyMs: 5000 }).gen === 0);

// ② 建卡：占比条 + 文件计数
const card = api.wsNodeCard(stateFor(), node());
const cardAll = walk(card);
const splitEl = cardAll.find((n) => cls(n) === 'ws-split');
check('建卡画了占比条', splitEl !== undefined);
check('占比条两段 flex 与真实数值一致',
  splitEl !== undefined && splitEl.querySelectorAll('.bar i')[0].style.flex === '70000'
  && splitEl.querySelectorAll('.bar i')[1].style.flex === '30000',
  splitEl === undefined ? '没有条' : JSON.stringify(splitEl.querySelectorAll('.bar i').map((i) => i.style.flex)));
check('占比条百分比上墙', splitEl !== undefined && splitEl.querySelectorAll('.pc')[0].textContent === '70%');
check('占比条整行说明含三个真实数字',
  splitEl !== undefined && /70%/.test(splitEl.title) && /1m40s/.test(splitEl.title) && /30s/.test(splitEl.title), splitEl?.title);
const fl = cardAll.find((n) => cls(n) === 'fl');
check('建卡画了文件计数', fl !== undefined);
check('文件计数两个数字正确', fl !== undefined && fl.querySelectorAll('b')[0].textContent === '7' && fl.querySelectorAll('b')[1].textContent === '23',
  fl === undefined ? '没有' : JSON.stringify(fl.querySelectorAll('b').map((b) => b.textContent)));

// ③ 建卡：runtimeMs=0 时不画占比条（没有测量 ≠ 100%）
const idleCard = walk(api.wsNodeCard(stateFor(), node({ runtimeMs: 0, toolBusyMs: 0, generatingMs: 0 })));
check('runtimeMs=0 的卡不画占比条', idleCard.every((n) => cls(n) !== 'ws-split'));
// ④ 建卡：没有文件记录时不画文件计数（不画两个 0）
const noFileCard = walk(api.wsNodeCard(stateFor(), node({ filesWrote: 0, filesRead: 0 })));
check('没有文件记录时不画文件计数', noFileCard.every((n) => cls(n) !== 'fl'));

// ⑤ 就地刷新：三种情况
const upEl = api.wsNodeCard(stateFor(), node());
api.wsUpdateCard(stateFor(), upEl, node({ runtimeMs: 200000, toolBusyMs: 50000, filesWrote: 9, filesRead: 30 }));
const upAll = walk(upEl);
const upSplit = upAll.find((n) => cls(n) === 'ws-split');
check('就地刷新改了占比条数值（不重建卡片）',
  upSplit !== undefined && upSplit.querySelectorAll('.bar i')[0].style.flex === '150000'
  && upSplit.querySelectorAll('.pc')[0].textContent === '75%', JSON.stringify(upSplit?.querySelectorAll('.pc').map((p) => p.textContent)));
check('就地刷新改了文件计数', upAll.find((n) => cls(n) === 'fl')?.querySelectorAll('b')[0].textContent === '9');
// ⑥ 从无到有：刷新时冒出占比条与文件计数
const bare = api.wsNodeCard(stateFor(), node({ runtimeMs: 0, toolBusyMs: 0, filesWrote: 0, filesRead: 0 }));
check('裸卡（无条无计数）先确认是空的', walk(bare).every((n) => cls(n) !== 'ws-split' && cls(n) !== 'fl'));
api.wsUpdateCard(stateFor(), bare, node());
const bareAll = walk(bare);
check('刷新后占比条冒出来', bareAll.some((n) => cls(n) === 'ws-split'));
check('刷新后文件计数冒出来', bareAll.some((n) => cls(n) === 'fl'));
// ⑦ 从有到无：runtimeMs 归零时摘掉
api.wsUpdateCard(stateFor(), bare, node({ runtimeMs: 0, toolBusyMs: 0, filesWrote: 0, filesRead: 0 }));
check('runtimeMs 归零后占比条被摘掉', walk(bare).every((n) => cls(n) !== 'ws-split'));
check('文件计数归零后被摘掉', walk(bare).every((n) => cls(n) !== 'fl'));

// ⑦b sparkline（2026-12-07）：三态与判据
const sparkCard = walk(api.wsNodeCard(stateFor(), node({ recentOut: [100, 400, 200, 800] })))
const sparkEl = sparkCard.find((n) => cls(n) === 'ws-spark')
check('建卡画了 sparkline', sparkEl !== undefined)
// 悬停说明必须写出来（变异实测：删掉建卡分支的 sp.title 后，只断言「画了」会假绿）。
check('sparkline 建卡时就带悬停说明（含步数与峰值）',
  sparkEl !== undefined && /4/.test(sparkEl.title) && /800/.test(sparkEl.title), sparkEl?.title)
check('sparkline 峰值取最大值（800）', sparkEl !== undefined && sparkEl.querySelectorAll('.pk')[0].textContent === '800',
  sparkEl === undefined ? '没有' : JSON.stringify(sparkEl.querySelectorAll('.pk').map((p) => p.textContent)))
const sparkSvgEl = sparkEl === undefined ? undefined : sparkEl.querySelectorAll('svg')[0]
check('sparkline 每步一根柱', sparkSvgEl !== undefined && sparkSvgEl.children.length === 4,
  sparkSvgEl === undefined ? '没有 svg' : JSON.stringify(sparkSvgEl.children.length))
check('sparkline 最新那根带 last 类', sparkSvgEl !== undefined
  && sparkSvgEl.children[3].getAttribute('class') === 'last' && sparkSvgEl.children[2].getAttribute('class') === undefined,
  sparkSvgEl === undefined ? '没有 svg' : JSON.stringify(sparkSvgEl.children.map((c) => c.getAttribute('class'))))
// 低于 2 点不画：一个点画不出趋势（与 hasUsage「没测量不画」同一条纪律）。
check('只有 1 个点时不画 sparkline', walk(api.wsNodeCard(stateFor(), node({ recentOut: [500] }))).every((n) => cls(n) !== 'ws-spark'))
check('没有 recentOut 字段时不画 sparkline', walk(api.wsNodeCard(stateFor(), node())).every((n) => cls(n) !== 'ws-spark'))
check('空数组时不画 sparkline', walk(api.wsNodeCard(stateFor(), node({ recentOut: [] }))).every((n) => cls(n) !== 'ws-spark'))
// 就地刷新：条数变了必须重画（viewBox 与柱子数都变）
const sparkUp = api.wsNodeCard(stateFor(), node({ recentOut: [100, 200] }))
api.wsUpdateCard(stateFor(), sparkUp, node({ recentOut: [100, 200, 300, 400, 500] }))
const sparkUpSvg = walk(sparkUp).find((n) => cls(n) === 'ws-spark')?.querySelectorAll('svg')[0]
check('就地刷新重画了 sparkline（点数跟上）', sparkUpSvg !== undefined && sparkUpSvg.children.length === 5,
  sparkUpSvg === undefined ? '没有 svg' : String(sparkUpSvg.children.length))
// 从无到有 / 从有到无
const sparkBare = api.wsNodeCard(stateFor(), node())
check('裸卡先确认没有 sparkline', walk(sparkBare).every((n) => cls(n) !== 'ws-spark'))
api.wsUpdateCard(stateFor(), sparkBare, node({ recentOut: [10, 20] }))
check('刷新后 sparkline 冒出来', walk(sparkBare).some((n) => cls(n) === 'ws-spark'))
api.wsUpdateCard(stateFor(), sparkBare, node({ recentOut: [10] }))
check('点数掉到 1 时 sparkline 被摘掉', walk(sparkBare).every((n) => cls(n) !== 'ws-spark'))

// ⑦c 三态对账（2026-12-07）：归 Lead 的任务画「不适用」而不是「有欠账」
const naTaskBase = { id: 'task-1', revision: 2, subject: 'x', description: '', status: 'completed', ownerName: 'builder-a', blockedBy: [], writeScopes: [] }
const naHost = createNode('div')
const naState2 = stateFor({ data: { tasks: [{ ...naTaskBase, ownerName: 'lead' }], taskRecon: { gaps: [], notApplicable: [{ kind: 'leadNoReport', taskId: 'task-1' }], evidence: [] } }, notes: [], taskBoard: naHost })
api.wsTaskBoard(naState2)
const naAll = walk(naHost)
check('归 Lead 的完成任务画「不适用」标记', naAll.some((n) => cls(n) === 'na'), JSON.stringify(naAll.map((n) => cls(n)).filter((c) => c !== '')))
check('「不适用」不画成「有欠账」', naAll.every((n) => cls(n) !== 'gp'))
// ⚠️ 只断言类名不够：把 na 的文字改成「有欠账」时类名仍是 .na（变异实测存活过）。
// 用户读的是**字**，所以必须断言那两个字不是欠账的措辞。
check('「不适用」的措辞不是「有欠账」',
  naAll.filter((n) => cls(n) === 'na').every((n) => n.textContent !== zh.wsTasksGap),
  JSON.stringify(naAll.filter((n) => cls(n) === 'na').map((n) => n.textContent)))
check('「不适用」的措辞就是字典里的 wsTasksNa',
  naAll.some((n) => cls(n) === 'na' && n.textContent === zh.wsTasksNa), JSON.stringify(naAll.filter((n) => cls(n) === 'na').map((n) => n.textContent)))
// 换成真缺口时必须是 .gp（对照，防止「两个都画/都不画」这类假绿）
const gapHost = createNode('div')
// checked 是服务端这一轮新加的（账本 + 日志都查过），真数据一定带；这里照真实形状造。
api.wsTaskBoard(stateFor({ data: { tasks: [{ ...naTaskBase }], taskRecon: { gaps: [{ kind: 'noEvidence', taskId: 'task-1', ownerName: 'builder-a', revision: 2, checked: { ledger: true, log: true } }], notApplicable: [], evidence: [] } }, notes: [], taskBoard: gapHost }))
const gapAll = walk(gapHost)
check('真缺口仍画「有欠账」', gapAll.some((n) => cls(n) === 'gp'))
check('真缺口不画「不适用」', gapAll.every((n) => cls(n) !== 'na'))
// 「查了哪些来源」必须写进悬停说明（2026-12-07）：合并日志来源之后，noEvidence 的含义
// 从「账本里没有」变成「账本与日志都没有」。压成一句含糊的话，用户无法分辨两者。
const gapTitle = gapAll.find((n) => cls(n) === 'gp')?.title ?? ''
check('缺口悬停写明「两边都查过」（gap.checked.log=true）',
  gapTitle.indexOf(zh.wsReconCheckedBoth) >= 0, JSON.stringify(gapTitle.slice(0, 120)))
const gapHost2 = createNode('div')
api.wsTaskBoard(stateFor({ data: { tasks: [{ ...naTaskBase }], taskRecon: { gaps: [{ kind: 'noEvidence', taskId: 'task-1', ownerName: 'builder-a', revision: 2 }], notApplicable: [], evidence: [] } }, notes: [], taskBoard: gapHost2, taskGroupBy: 'owner' }))
const gapTitle2 = walk(gapHost2).find((n) => cls(n) === 'gp')?.title ?? ''
// 缺 checked 字段（旧宿主）时按**只查了账本**说 —— 不许假装两边都查过。
check('旧宿主的缺口不带 checked 时如实说成「内存账本里」',
  gapTitle2.indexOf(zh.wsReconCheckedLedger) >= 0 && gapTitle2.indexOf(zh.wsReconCheckedBoth) < 0, JSON.stringify(gapTitle2.slice(0, 120)))
// ⑦d 按人分组（2026-12-07）
const groupHost = createNode('div')
const groupTasks = [
  { ...naTaskBase, id: 'task-1', ownerName: 'builder-a', status: 'in_progress' },
  { ...naTaskBase, id: 'task-2', ownerName: 'builder-a', status: 'pending' },
  { ...naTaskBase, id: 'task-3', ownerName: 'verify-x', status: 'completed' },
]
const gState = stateFor({ data: { tasks: groupTasks, taskRecon: { gaps: [], notApplicable: [], evidence: [] } }, notes: [], taskBoard: groupHost, taskGroupBy: 'owner' })
api.wsTaskBoard(gState)
// ⚠️ 过滤必须用 startsWith('grp') 而不是 === 'grp'：**第一组**的类名是 'grp first'，
// 用全等会把它整组漏掉 —— 实测症状是「按人分组只出了一组」，看起来像产品只分组了 half。
// （末尾那行提示文案也带 grp 类，所以下面的断言只认标题形状，不数条数。）
const grpTexts = walk(groupHost).filter((n) => cls(n).startsWith('grp')).map((n) => n.textContent)
// ⚠️ 这里第一版写成 `check('标题'\n  && grpTexts.some(...), detail)` —— 换行让 `&&` 与字符串
// 连成了**第一个实参**，于是 ok 拿到的是 detail 那个**非空字符串**，断言恒真（假绿）。
// 变异实测发现的：把 byOwner 恒 false 之后这条仍然 PASS。现在改成单行独立判据。
check('按人分组：两个人各一组，标题带 @名字与条数',
  grpTexts.some((t) => t.indexOf('@builder-a') >= 0 && /· 2$/.test(t)), JSON.stringify(grpTexts))
check('按人分组：活多的组排在前面（builder-a 2 条活先于 verify-x 0 条）',
  grpTexts.findIndex((t) => t.indexOf('@builder-a') >= 0) < grpTexts.findIndex((t) => t.indexOf('@verify-x') >= 0),
  JSON.stringify(grpTexts))
// 默认口径仍是按状态（不许「改了开关就默认变」）
const toneHost = createNode('div')
api.wsTaskBoard(stateFor({ data: { tasks: groupTasks, taskRecon: { gaps: [], notApplicable: [], evidence: [] } }, notes: [], taskBoard: toneHost }))
const toneTexts = walk(toneHost).filter((n) => cls(n).startsWith('grp')).map((n) => n.textContent)
// ⚠️ 判据不能写「grp 里没有 @」：末尾那行提示文案（wsTasksHint）里就有「点 @名字」几个字，
// 那是说明文字不是分组标题。所以只认**以 @ 开头**的标题（按人分组的标题正是这个形状）。
check('默认仍按状态分组（没有以 @ 开头的组标题）',
  toneTexts.every((t) => t.indexOf('@') !== 0), JSON.stringify(toneTexts))

// ⑦e 角标「本步已生成 N 字」与它的重绘键（2026-12-07）
// 为什么必须单独断言：这两个东西(driver=wsActivityOf / key=wsLiveTextKeyOf)驱动的是
// **同一个数字**的两条用途——画出来、以及决定要不要重画那一格。任一条坏掉都是静默的：
// 画不出来只是少几个字；键不含字数则字数会永远停在状态刚变的那一刻。
liveOverride = { kind: 'replying', since: Date.now() - 2000, chars: 345 };
const chipAct = api.wsActivityOf(node());
check('角标在 replying 时带「已生成 N 字」', chipAct !== null && /345/.test(chipAct.text), JSON.stringify(chipAct?.text));
liveOverride = { kind: 'replying', since: Date.now() - 2000, chars: 3 };
check('不足 12 字不报（避免一冒头就变的闪烁读数）',
  api.wsActivityOf(node()) !== null && !/字/.test(api.wsActivityOf(node()).text), JSON.stringify(api.wsActivityOf(node())?.text));
liveOverride = { kind: 'tool', since: Date.now() - 2000, tool: 'run_code', chars: 900 };
check('tool 态不报字数（那不是「在生成」）', !/字/.test(api.wsActivityOf(node()).text), JSON.stringify(api.wsActivityOf(node())?.text));
liveOverride = { kind: 'replying', since: Date.now() - 2000, chars: 100 };
const k1 = api.wsLiveTextKeyOf('builder-a');
liveOverride = { kind: 'replying', since: Date.now() - 2000, chars: 250 };
const k2 = api.wsLiveTextKeyOf('builder-a');
check('重绘键随字数变化（否则角标数字永远停在状态刚变那一刻）', k1 !== k2 && k1 !== '' && k2 !== '', k1 + ' vs ' + k2);
liveOverride = null;
check('没有实时数据时重绘键是空串（不硬造一个值）', api.wsLiveTextKeyOf('builder-a') === '');

// ⑧ 抽屉头部角标：三种情况 + 同源
const host = createNode('span'); host.className = 'ws-dact';
api.wsSyncDrawerAct(host, node({ activity: 'tool', activityTool: 'run_code' }));
check('抽屉角标：tool 态画出来', host.children.length === 1 && cls(host.children[0]) === 'ws-act tool');
// ⚠️ 插入分支也必须写 title（真浏览器实测抓到：第一版只在就地刷那一支写，
// 第一次插入后 title 恒为空串，悬停没说明）。
check('抽屉角标：**插入**时就有悬停说明（不等到下一帧）',
  host.children[0] !== undefined && String(host.children[0].title).indexOf('run_code') >= 0, host.children[0]?.title);
check('抽屉角标文字带工具名', host.children[0].querySelectorAll('.tx')[0].textContent.indexOf('run_code') >= 0,
  host.children[0].querySelectorAll('.tx')[0]?.textContent);
api.wsSyncDrawerAct(host, node({ activity: 'replying' }));
check('抽屉角标：换状态就地改类名与文字（不重建）',
  host.children.length === 1 && cls(host.children[0]) === 'ws-act replying'
  && host.children[0].querySelectorAll('.tx')[0].textContent === zh.wsActReplying);
api.wsSyncDrawerAct(host, node({ activity: undefined }));
check('抽屉角标：没活动时摘掉', host.children.length === 0);

// ⑨ 任务板四枚标记
const taskBase = {
  id: 'task-1', revision: 2, subject: 's', description: 'd', status: 'pending',
  ownerName: 'builder-a', blockedBy: [], writeScopes: [], ready: true, writeScopeWarnings: [],
};
const board = createNode('div');
const bstate = stateFor({ taskBoard: board, byName: new Map([['builder-a', node()]]) });
bstate.data = {
  tasks: [
    { ...taskBase },
    { ...taskBase, id: 'task-2', status: 'in_progress', ready: false, writeScopeWarnings: ['write scopes overlap with task-1'] },
    { ...taskBase, id: 'task-3', status: 'completed', ready: false, ownerName: 'builder-a' },
  ],
  taskRecon: {
    gaps: [{ kind: 'noEvidence', taskId: 'task-3', ownerName: 'builder-a', revision: 2 }],
    evidence: [{ id: 'task-2', count: 1, last: { at: 1790000000000, name: 'builder-a', status: 'completed', delivered: false, summary: 'x' } }],
  },
};
api.wsTaskBoard(bstate);
const bAll = walk(board);
check('任务板：pending+ready 画「可开工」', bAll.some((n) => cls(n) === 'rd'));
const wnEl = bAll.find((n) => cls(n) === 'wn');
check('任务板：写域撞车画标记', wnEl !== undefined);
check('任务板：写域撞车的**计数**与真实条数一致（不是只画一枚占位）',
  wnEl !== undefined && wnEl.textContent.indexOf('1') >= 0, wnEl?.textContent);
check('任务板：写域撞车的悬停是官方原文',
  wnEl !== undefined && wnEl.title === 'write scopes overlap with task-1', wnEl?.title);
// 两条告警时计数必须是 2 —— 只画一枚占位（不读真实条数）会被这一条抓出来。
const boardW = createNode('div');
const bstateW = stateFor({ taskBoard: boardW, byName: new Map([['builder-a', node()]]) });
bstateW.data = {
  tasks: [{ ...taskBase, id: 'task-w', status: 'in_progress', writeScopeWarnings: ['write scopes overlap with task-1', 'write scopes overlap with task-2'] }],
  taskRecon: { gaps: [], evidence: [] },
};
api.wsTaskBoard(bstateW);
const wn2 = walk(boardW).find((n) => cls(n) === 'wn');
check('任务板：两条告警时计数是 2', wn2 !== undefined && wn2.textContent.indexOf('2') >= 0, wn2?.textContent);
check('任务板：两账缺口落到任务卡', bAll.some((n) => cls(n) === 'gp'));
// ── 指纹覆盖（2026-12-07）────────────────────────────────────────────────────
// 这两个字段变了但 gaps/evidence **条数没变**时，指纹必须也变 —— 否则任务板与悬停
// 停在旧内容上（那条误报会原地复发）。判据用真实 wsFingerprint 源码跑两遍比字符串。
const fpSrc = extractFn(clientSource, 'function wsFingerprint(graph) {');
const fpFactory = new Function('wsLiveFingerprintOf', fpSrc + '\nreturn wsFingerprint;');
const fp = fpFactory(() => '');
const fpBase = { nodes: [], edges: [], tasks: [], taskRecon: { gaps: [], evidence: [], notApplicable: [] } };
const fpNoNa = fp({ ...fpBase });
const fpWithNa = fp({ ...fpBase, taskRecon: { gaps: [], evidence: [], notApplicable: [{ kind: 'leadNoReport', taskId: 'task-5', revision: 1 }] } });
check('指纹包含 notApplicable（条数变了就要重绘）', fpNoNa !== fpWithNa, fpNoNa + ' vs ' + fpWithNa);
const fpLedger = fp({ ...fpBase, taskRecon: { gaps: [], notApplicable: [], evidence: [{ id: 't1', count: 1, last: { source: 'ledger' } }] } });
const fpLog = fp({ ...fpBase, taskRecon: { gaps: [], notApplicable: [], evidence: [{ id: 't1', count: 1, last: { source: 'log' } }] } });
check('指纹包含证据来源（账本↔日志重建时悬停要跟着变）', fpLedger !== fpLog, fpLedger + ' vs ' + fpLog);
check('任务板：报告未投递落到任务卡', bAll.some((n) => cls(n) === 'ud'));
// ready=false 的 pending 不画
const board2 = createNode('div');
const bstate2 = stateFor({ taskBoard: board2, byName: new Map([['builder-a', node()]]) });
bstate2.data = { tasks: [{ ...taskBase, ready: false }], taskRecon: { gaps: [], evidence: [] } };
api.wsTaskBoard(bstate2);
check('任务板：ready=false 的 pending 不画「可开工」', walk(board2).every((n) => cls(n) !== 'rd'));
// in_progress + ready=true 不画（它已经在做）
const board3 = createNode('div');
const bstate3 = stateFor({ taskBoard: board3, byName: new Map([['builder-a', node()]]) });
bstate3.data = { tasks: [{ ...taskBase, status: 'in_progress', ready: true }], taskRecon: { gaps: [], evidence: [] } };
api.wsTaskBoard(bstate3);
check('任务板：in_progress 不画「可开工」（已经在做）', walk(board3).every((n) => cls(n) !== 'rd'));

// ⑩ 底栏全队生成占比
const sb = createNode('div');
const sstate = stateFor({ statusEl: sb });
sstate.data = {
  nodes: [node({ role: 'lead', name: 'lead' }), node()],
  edges: [], tasks: [],
  totals: { runtimeMs: 100000, toolBusyMs: 80000, generatingMs: 20000, hasUsage: true, cacheReported: true, cacheHit: 0.5, totalTokens: 100, outputTokens: 50, avgTps: 10 },
};
api.wsStatusbar(sstate);
const sbText = walk(sb).map((n) => n.textContent).join('|');
check('底栏画了全队生成占比（20%）', sbText.indexOf('20%') >= 0, sbText.slice(0, 400));
const sb2 = createNode('div');
const sstate2 = stateFor({ statusEl: sb2 });
sstate2.data = {
  nodes: [node({ role: 'lead', name: 'lead' })], edges: [], tasks: [],
  totals: { runtimeMs: 0, toolBusyMs: 0, generatingMs: 0, hasUsage: false, avgTps: 0 },
};
api.wsStatusbar(sstate2);
check('底栏：没跑过时占比是 0%（不崩、不 NaN）',
  walk(sb2).map((n) => n.textContent).join('|').indexOf('NaN') < 0
  && walk(sb2).map((n) => n.textContent).join('|').indexOf('0%') >= 0);

// ⑪ wsFirstTimeOf
check('wsFirstTimeOf：给得出 HH:mm', /^\d{2}:\d{2}$/.test(api.wsFirstTimeOf({ firstTime: 1790000000000 })));
check('wsFirstTimeOf：没有记录给空串', api.wsFirstTimeOf({}) === '' && api.wsFirstTimeOf({ firstTime: 0 }) === '');

// ── 5) 冷日志陈旧度（snapshotAgeMs）—— 行为断言，宿主半 ─────────────────────
// 为什么必须跑真实模块而不是字符串断言：这条改动第一次跑变异时**两道闸门都绿**
// （`snapshotAgeMs: 0` 这串字符被删掉后，`/snapshotAgeMs/` 仍在文件别处命中；
//  `readAt: now` 删掉后，`readAt` 在别处也还有）。只有真跑一遍才知道「年龄」到底量的是
// **快照读盘时刻**还是「这次调用时刻」—— 后者恒为 0，等于这个字段白加。
const graphSrc = path.join(PLUGIN_DIR, 'lib', 'graph.js');
const { pathToFileURL } = require('node:url');
const stale = (async () => {
  const graph = await import(pathToFileURL(graphSrc).href);
  const events = [{ type: 'step/start', seq: 0, time: 1, data: { turn: 1, step: 1 } }];
  const persistence = {
    open: async () => ({ read: async () => ({ events }), header: { id: 'x' }, inheritedEventCount: 0, close: async () => {} }),
  };
  graph.resetColdLogCacheForTest();
  const first = await graph.readSessionEvents(persistence, 'stale-probe');
  check('snapshotAgeMs：首次读盘 ≈ 0', first.snapshotAgeMs >= 0 && first.snapshotAgeMs < 60, String(first.snapshotAgeMs));
  await new Promise((r) => setTimeout(r, 120));
  const second = await graph.readSessionEvents(persistence, 'stale-probe');
  // 命中缓存 ⇒ 第二次调用发生在 120ms 之后，但数据是**第一次**读的那份 ⇒ 年龄必须 > 100。
  // 如果实现写成「这次调用的时刻 − now」它会是 0 —— 那这个字段就是假的。
  check('snapshotAgeMs：命中缓存时量的是**快照年龄**（>100ms），不是调用时刻',
    second.snapshotAgeMs > 100 && second.snapshotAgeMs < 60000, String(second.snapshotAgeMs));
  const live = await graph.readConversationTail('stale-probe', { seq: events.length, eventAt: (i) => events[i] }, undefined, 10);
  check('snapshotAgeMs：活体路径恒 0（字段形状统一，调用方不用判有没有这个键）', live.snapshotAgeMs === 0, String(live.snapshotAgeMs));
  const cold = await graph.readConversationTail('stale-probe', undefined, persistence, 10);
  check('snapshotAgeMs：兜底路径走缓存 ⇒ 年龄 > 100ms', cold.snapshotAgeMs > 100, String(cold.snapshotAgeMs));
  const none = await graph.readConversationTail('stale-probe', undefined, undefined, 10);
  check('snapshotAgeMs：连 persistence 都没有时也给 0（不抛、形状统一）', none.snapshotAgeMs === 0, String(none.snapshotAgeMs));
})();

stale.then(() => {
  console.log('断言 ' + pass + '/' + (pass + fails.length) + ' 通过');
  if (fails.length > 0) {
    for (const f of fails) console.log('  - ' + f);
    process.exit(1);
  }
}, (error) => {
  console.error('[workspace-cards] 冷日志那组断言崩了：', error);
  process.exit(2);
});
