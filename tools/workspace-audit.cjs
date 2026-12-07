#!/usr/bin/env node
'use strict';
/**
 * workspace-audit.cjs —— 工作区「实时性 / 内容缺口」的**只读取证**工具（2026-12-07）
 *
 * 为什么要有它：工作区的一堆「看起来不实时」的报障，根因都在**数据源**上，而数据源的
 * 事实只有两类：① 代码里读什么事件；② 真实会话日志里那些事件多久出现一次。
 * 这两类都能量，不该靠猜。本工具把这一轮用到的全部测量收在一处，供复现与回归。
 *
 *   node tools/workspace-audit.cjs                 # 全部四节
 *   node tools/workspace-audit.cjs --section activity
 *   node tools/workspace-audit.cjs --section kinds
 *   node tools/workspace-audit.cjs --section convo
 *   node tools/workspace-audit.cjs --section fields
 *   node tools/workspace-audit.cjs --sessions 30   # 改样本数（默认 12）
 *
 * 全程**只读**：不改会话、不写盘、不碰配置。
 * 数字是**某一刻的快照**（会话日志 append-only，重跑会漂）—— 判据看比例，不看绝对值。
 *
 * 退出码：0 = 跑完；2 = 环境不满足（找不到 ~/.dsh/sessions）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const ZSTD = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ROOT = path.resolve(__dirname, '..');
const HOME = process.env.DSH_HOME && process.env.DSH_HOME.trim() !== ''
  ? process.env.DSH_HOME : path.join(os.homedir(), '.dsh');
const SESSIONS = path.join(HOME, 'sessions');

const argOf = (flag, fallback) => {
  const at = process.argv.indexOf(flag);
  return at >= 0 && at + 1 < process.argv.length ? process.argv[at + 1] : fallback;
};
const SECTION = argOf('--section', 'all');
const SAMPLE = Math.max(1, Number(argOf('--sessions', '12')) || 12);

function walkSessions(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const p = path.join(dir, e.name);
    if (e.name.startsWith('session-')) {
      const log = path.join(p, 'session.v4.jsonl.zstd');
      if (fs.existsSync(log)) out.push(log);
    } else walkSessions(p, out);
  }
  return out;
}

/** 解一个多帧 zstd 会话日志（zstdDecompressSync 只解第一帧，必须按 magic 切）。 */
function decode(file) {
  const buf = fs.readFileSync(file);
  const offs = [];
  let i = 0;
  while (true) {
    const p = buf.indexOf(ZSTD, i);
    if (p < 0) break;
    offs.push(p);
    i = p + 1;
  }
  offs.push(buf.length);
  const NL = String.fromCharCode(10);
  const lines = [];
  for (let k = 0; k < offs.length - 1; k += 1) {
    try {
      const d = zlib.zstdDecompressSync(buf.subarray(offs[k], offs[k + 1]));
      for (const l of d.toString('utf8').split(NL)) lines.push(l);
    } catch { /* 尾帧 */ }
  }
  const events = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    try { events.push(JSON.parse(line)); } catch { /* 半行 */ }
  }
  return events;
}

/** 取 mtime 最新的 N 个会话。 */
function newest(n) {
  return walkSessions(SESSIONS).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs).slice(0, n);
}

const stamp = () => console.log('采集时刻:', new Date().toISOString());
const pct = (sorted, p) => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]);

function sectionActivity(files) {
  console.log('=== ① 角标（activity）的数据新鲜度 ===');
  console.log('判据：assistant/message 只在**整步结算**时落盘，而 touchActivity 的九个写点全是持久事件');
  console.log('      （lib/graph.js:345 / :398-401 / :450 / :477-479 / :491 / :500 / :505 / :514）');
  console.log('      所以「step/start → assistant/message」的间隔 = 角标停在 thinking 的时长');
  console.log('');
  let steps = 0;
  let noAssistant = 0;
  let over5s = 0;
  let max = 0;
  let maxAt = '';
  const deltas = [];
  for (const f of files) {
    const events = decode(f);
    const starts = new Map();
    for (const ev of events) {
      const d = ev.data || {};
      const turn = Number.isFinite(d.turn) ? d.turn : undefined;
      const step = Number.isFinite(d.step) ? d.step : undefined;
      if (turn === undefined || step === undefined) continue;
      const key = turn + ':' + step;
      if (ev.type === 'step/start' && Number.isFinite(ev.time) && !starts.has(key)) starts.set(key, ev.time);
      if (ev.type === 'assistant/message' && Number.isFinite(ev.time) && starts.has(key)) {
        const dt = ev.time - starts.get(key);
        if (dt < 0) continue;
        deltas.push(dt);
        steps += 1;
        if (dt > 5000) over5s += 1;
        if (dt > max) { max = dt; maxAt = path.basename(path.dirname(f)).slice(0, 18) + ' turn' + turn + ' step' + step; }
      }
    }
    for (const key of starts.keys()) {
      const [t, s] = key.split(':').map(Number);
      if (!events.some((ev) => ev.type === 'assistant/message' && ev.data && ev.data.turn === t && ev.data.step === s)) noAssistant += 1;
    }
  }
  deltas.sort((a, b) => a - b);
  console.log('样本会话数:', files.length);
  console.log('带 (turn,step) 的 assistant/message 步数:', steps);
  console.log('有 step/start 但没有 assistant/message 的步数:', noAssistant);
  console.log('  p50 =', pct(deltas, 0.5), 'ms');
  console.log('  p90 =', pct(deltas, 0.9), 'ms');
  console.log('  p99 =', pct(deltas, 0.99), 'ms');
  console.log('  max =', max, 'ms @', maxAt);
  console.log('  >5 秒的步数 =', over5s, '(' + (steps === 0 ? '0' : (over5s / steps * 100).toFixed(1)) + '%)');
  console.log('');
  console.log("'replying' 的可见性（只在 assistant/message 最后一块是 text 时写，随即被下一条覆盖）：");
  let replying = 0;
  let toolCalls = 0;
  let stepStarts = 0;
  const lives = [];
  const OVERRIDE = new Set(['tool/call', 'step/start', 'tool/result', 'llm/retry', 'compaction/start', 'turn/end', 'turn/start']);
  for (const f of files) {
    const events = decode(f).filter((e) => Number.isFinite(e.time));
    for (const e of events) { if (e.type === 'step/start') stepStarts += 1; if (e.type === 'tool/call') toolCalls += 1; }
    for (let i = 0; i < events.length; i += 1) {
      const e = events[i];
      if (e.type !== 'assistant/message') continue;
      const blocks = Array.isArray(e.data?.message?.content) ? e.data.message.content : [];
      const last = blocks.length === 0 ? undefined : blocks[blocks.length - 1];
      if (last?.type !== 'text') continue;
      replying += 1;
      for (let j = i + 1; j < events.length; j += 1) {
        if (OVERRIDE.has(events[j].type)) { lives.push(events[j].time - e.time); break; }
      }
    }
  }
  lives.sort((a, b) => a - b);
  console.log('  会写 replying 的条数 =', replying, '（对比 tool/call', toolCalls, '/ step/start', stepStarts, '）');
  console.log('  replying 存活 p50 =', pct(lives, 0.5), 'ms / p90 =', pct(lives, 0.9), 'ms');
  console.log('  <200ms 的条数 =', lives.filter((v) => v < 200).length, '/', lives.length);
  console.log('');
}

function sectionKinds(files) {
  console.log('=== ② 事件类型与 source.kind 普查 ===');
  console.log('用途：判断「哪些事件根本不落盘」与「哪些注入被对话白名单挡掉」');
  console.log('');
  const types = new Map();
  const kinds = new Map();
  let teamQueued = 0;
  let teamMessageKind = 0;
  let agentMessage = 0;
  for (const f of files) {
    for (const ev of decode(f)) {
      types.set(ev.type, (types.get(ev.type) || 0) + 1);
      if (ev.type === 'team/message/queued' || ev.type === 'team/message') teamQueued += 1;
      const k = ev.data?.source?.kind;
      if (typeof k !== 'string') continue;
      if (ev.type !== 'user/message' && ev.type !== 'developer/message' && ev.type !== 'system/message') continue;
      kinds.set(k, (kinds.get(k) || 0) + 1);
      if (k === 'team-message') teamMessageKind += 1;
      if (k === 'agent-message') agentMessage += 1;
    }
  }
  console.log('--- 持久事件类型（前 20）---');
  for (const [t, n] of [...types.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
    console.log('  ' + String(n).padStart(7) + '  ' + t);
  }
  // ⚠️ 判据必须精确到「活体流」这个词，不能裸搜 live/chunk/stream：
  // `deliverables/presented` 里含 "deLIVErables"，裸正则会把一个**持久**事件
  // 当成「transient 落盘了」的证据 —— 第一版就这么假阳性过（输出里真出现了
  // "deliverables/presented"，与「live-chunk 从不落盘」的结论直接冲突）。
  // 正确判据：只认真正的活体/流式事件名。
  const liveTypes = [...types.keys()].filter((t) => /live-chunk|live-delta|^assistant\/live|chunk\/|transient/i.test(t)
    && !/deliverab/i.test(t));
  console.log('');
  console.log('名字里带 live/chunk/stream 的类型:', liveTypes.length === 0
    ? '一个都没有 —— transient 的 assistant/live-chunk **从不落盘**'
    : liveTypes.join(', '));
  console.log('');
  console.log('--- source.kind 分布（前 16）---');
  for (const [k, n] of [...kinds.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16)) {
    const allowed = new Set(['user', 'team-message', 'subagent-settled', 'team-task']);
    console.log('  ' + String(n).padStart(6) + '  ' + (allowed.has(k) ? '[进对话] ' : '[被挡掉] ') + k);
  }
  console.log('');
  console.log('team/message 类事件（queued + message）:', teamQueued);
  console.log("source.kind === 'team-message':", teamMessageKind);
  console.log("source.kind === 'agent-message'（队员汇报正文，**被挡掉**）:", agentMessage);
  console.log('');
}

function sectionConvo(files) {
  console.log('=== ③ 聊天框内容缺口 ===');
  const graphPath = path.join(ROOT, 'lib', 'graph.js');
  const { pathToFileURL } = require('node:url');
  const run = async () => {
    const graph = await import(pathToFileURL(graphPath).href);
    let rows = 0;
    let assistant = 0;
    let user = 0;
    let team = 0;
    let tool = 0;
    let truncated = 0;
    for (const f of files) {
      const out = graph.extractConversation(decode(f), 100000);
      rows += out.length;
      for (const r of out) {
        if (r.kind === 'assistant') assistant += 1;
        else if (r.kind === 'user') user += 1;
        else if (r.kind === 'team') team += 1;
        else if (r.kind === 'tool') tool += 1;
        if (r.truncated === true) truncated += 1;
      }
    }
    console.log('extractConversation 产出行数:', rows);
    console.log('  assistant:', assistant);
    console.log('  user:', user);
    console.log('  team:', team);
    console.log('  tool:', tool);
    console.log('  被 LINE_MAX(2000) 截断的行:', truncated,
      '(' + (rows === 0 ? '0' : (truncated / rows * 100).toFixed(1)) + '%)');
    console.log('');
    console.log('工具结果正文：对话行里一个字节都不带（lib/graph.js:2484 只写标签+目标摘要），只有 detailKey。');
    console.log('所以聊天框看到的是「工具标签 + 目标」，结果要点开才走 team-detail。');
    console.log('');
  };
  return run();
}

function sectionFields() {
  console.log('=== ④ node 字段：宿主生成 vs 前端消费 ===');
  const g = fs.readFileSync(path.join(ROOT, 'lib', 'graph.js'), 'utf8');
  const cli = fs.readFileSync(path.join(ROOT, 'lib', 'client.js'), 'utf8');
  const start = g.indexOf('const nodeOf = ');
  const end = g.indexOf('nodes.push(nodeOf(');
  if (start < 0 || end < 0) { console.log('找不到 nodeOf（结构变了）'); return; }
  const body = g.slice(start, end);
  const fields = [...new Set([...body.matchAll(/^\s{6}([a-zA-Z][a-zA-Z0-9]*):/gm)].map((m) => m[1]))];
  const unused = fields.filter((f) => !new RegExp('\\.' + f + '\\b').test(cli));
  console.log('node 字段总数:', fields.length);
  console.log('前端一次都没读过的:', unused.length === 0 ? '（无）' : unused.join(', '));
  console.log('');
  if (unused.length > 0) {
    console.log('这些是「宿主已经算好、前端还没画」的现成料（见 WORKSPACE-DEEP-AUDIT 的 §5.1）。');
    console.log('');
  }
  const opsInIndex = [...fs.readFileSync(path.join(ROOT, 'lib', 'index.js'), 'utf8')
    .matchAll(/case '([a-z-]+)'/g)].map((m) => m[1]);
  const called = [...new Set([...cli.matchAll(/apiCall\('([a-z-]+)'/g)].map((m) => m[1]))];
  console.log('index.js 的 op:', opsInIndex.join(', '));
  console.log('client 调用:', called.join(', '));
  const missing = called.filter((c) => !opsInIndex.includes(c));
  console.log('调用了但路由没有的:', missing.length === 0 ? '（无）' : missing.join(', '));
  console.log('');
}

(async () => {
  // fields 节不读会话日志，所以会话目录不在也不该拦它（装机副本 / 新机器上要能跑）。
  if (SECTION !== 'fields' && !fs.existsSync(SESSIONS)) {
    console.error('[workspace-audit] 找不到会话目录：' + SESSIONS);
    process.exit(2);
  }
  stamp();
  // fields 节只读源码，不需要会话日志 —— 不扫，既快又少一个失败面。
  const needsSessions = SECTION !== 'fields';
  const files = needsSessions ? newest(SAMPLE) : [];
  if (needsSessions) {
    console.log('样本（mtime 最新 ' + files.length + ' 个会话）:');
    for (const f of files) console.log('  ' + path.basename(path.dirname(f)) + '  ' + fs.statSync(f).size + ' B');
    console.log('');
  }
  if (SECTION === 'all' || SECTION === 'activity') sectionActivity(files);
  if (SECTION === 'all' || SECTION === 'kinds') sectionKinds(files);
  if (SECTION === 'all' || SECTION === 'convo') await sectionConvo(files);
  if (SECTION === 'all' || SECTION === 'fields') sectionFields();
  console.log('（数字是某一刻的快照；会话日志 append-only，重跑会漂 —— 判据看比例，不看绝对值）');
})();
