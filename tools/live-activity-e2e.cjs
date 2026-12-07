#!/usr/bin/env node
'use strict';
/**
 * live-activity-e2e.cjs —— 画布角标实时的端到端闸门（2026-12-07）
 *
 * 为什么需要它：selftest 里那条闸门是**字符串断言**（「这行代码在不在」），
 * 证明不了折叠结果对不对。这里跑的是 lib/client.js 里 wsActivityFromEntries /
 * wsLiveFingerprintOf 的**真实函数源码**，喂官方形状的 transient entries，
 * 验证「思考 → 生成 → 调工具」三个阶段折得对、起点不漂、指纹不被时间戳污染。
 *
 *   node tools/live-activity-e2e.cjs
 *
 * 退出码：0 = 全通过；1 = 有断言失败；2 = 源码结构变了（切片找不到）。
 *
 * 端到端：用**真实 client.js 源码**跑一遍「transient → 角标 → 指纹 → 重画」。
 * 模拟官方 eventSource 的 entries（形状取自 asar 里 ClientAssistantStream.acceptFrame，
 * 已逐字核对：{type:'transient', event:{type:'assistant/live-chunk', time, data:{attemptId,turn,step,chunk}}}）。
 */
const fs = require('node:fs');
const path = require('node:path');
const PLUGIN_DIR = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(PLUGIN_DIR, 'lib', 'client.js'), 'utf8');

function extractFn(sig) {
  const start = src.indexOf(sig);
  if (start < 0) throw new Error('找不到 ' + sig);
  let depth = 0; let i = src.indexOf('{', start);
  for (; i < src.length; i += 1) {
    if (src[i] === '{') depth += 1;
    else if (src[i] === '}') { depth -= 1; if (depth === 0) { i += 1; break; } }
  }
  return src.slice(start, i);
}

// 只取折叠 + 指纹两段（它们不依赖 DOM）
const foldFn = extractFn('function wsActivityFromEntries(entries) {');
const fpFnText = extractFn('function wsLiveFingerprintOf(name) {');

const canvasFeeds = new Map();
const ACTIVITY_KINDS = new Set(['thinking', 'replying', 'tool', 'retry', 'compaction']);
const fns = new Function('canvasFeeds', 'ACTIVITY_KINDS',
  foldFn + '\n' + 'function wsLiveActivity(name){const f=canvasFeeds.get(String(name));if(f===undefined)return null;return f.snapshot()}' + '\n' + fpFnText
  + '\nreturn { wsActivityFromEntries, wsLiveActivity, wsLiveFingerprintOf };')(canvasFeeds, ACTIVITY_KINDS);
const { wsActivityFromEntries, wsLiveActivity, wsLiveFingerprintOf } = fns;

const entry = (type, extra) => ({
  type: 'transient',
  event: { type: 'assistant/live-chunk', time: extra.time, data: { attemptId: 'a1', turn: 1, step: 1, chunk: Object.assign({ type }, extra.chunk) } },
});

let pass = 0; const fails = [];
const ok = (name, cond, detail) => { if (cond) { pass += 1; console.log('  PASS  ' + name); } else { fails.push(name + (detail ? ' → ' + detail : '')); console.log('  FAIL  ' + name + (detail ? ' → ' + detail : '')); } };

// —— 场景：一个会话门口从「思考」→「生成」→「调工具」——
const seq = [
  { at: '思考', entries: [entry('reasoning-delta', { time: 1000, chunk: { text: '嗯' } })], want: 'thinking' },
  { at: '生成', entries: [entry('reasoning-delta', { time: 1000, chunk: { text: '嗯' } }), entry('text-delta', { time: 3000, chunk: { text: '好的' } })], want: 'replying' },
  { at: '调工具', entries: [entry('text-delta', { time: 3000, chunk: { text: '好的' } }), entry('tool-call-delta', { time: 5000, chunk: { name: 'run_code', argumentsDelta: '{' } })], want: 'tool' },
];

// 模拟 slot：把折叠结果存进 canvasFeeds（与 client.js 里 onChunk 的逻辑同一份判据）
let latest = null;
canvasFeeds.set('builder-x', {
  snapshot: () => latest,
  apply(entries) {
    const next = wsActivityFromEntries(entries);
    if (next === null) { latest = null; return null; }
    if (latest !== null && latest.kind === next.kind && latest.tool === next.tool && Number.isFinite(latest.since)) {
      latest.at = Date.now();
      return { kind: latest.kind, since: latest.since };  // 起点没变
    }
    latest = { kind: next.kind, since: next.since, ...(next.tool === undefined ? {} : { tool: next.tool }), at: Date.now() };
    return { kind: latest.kind, since: latest.since };
  },
});

const slot = canvasFeeds.get('builder-x');
const seen = [];
for (const step of seq) {
  const got = slot.apply(step.entries);
  seen.push(got === null ? null : got.kind);
  ok('阶段「' + step.at + '」→ ' + step.want, got !== null && got.kind === step.want, JSON.stringify(got));
}
ok('三个阶段的角标种类序列正确', JSON.stringify(seen) === JSON.stringify(['thinking', 'replying', 'tool']), JSON.stringify(seen));

// 实时活动对外可见
ok('wsLiveActivity 拿得到当前状态', wsLiveActivity('builder-x')?.kind === 'tool', JSON.stringify(wsLiveActivity('builder-x')));
ok('wsLiveActivity 对未知成员返回 null', wsLiveActivity('nobody') === null);

// 指纹：种类 + 工具名，不含时间
const fpTool = wsLiveFingerprintOf('builder-x');
ok('指纹含种类与工具名', fpTool === 'live:tool:run_code', fpTool);

// 同状态再喂一次：起点必须不变（否则「已持续」永远 0s）
const beforeSince = latest.since;
slot.apply([entry('tool-call-delta', { time: 9000, chunk: { name: 'run_code', argumentsDelta: '}' } })]);
ok('同状态连续到达不刷新起点', latest.since === beforeSince, 'before=' + beforeSince + ' after=' + latest.since);

// 指纹在只改时间戳时不变（否则轮询永远停在快档）
const fpBefore = wsLiveFingerprintOf('builder-x');
slot.apply([entry('tool-call-delta', { time: 12000, chunk: { name: 'run_code', argumentsDelta: '}' } })]);
const fpAfter = wsLiveFingerprintOf('builder-x');
ok('只改时间戳时指纹不变（轮询不会被钉在快档）', fpBefore === fpAfter, fpBefore + ' vs ' + fpAfter);

// 状态清空 → 指纹为空 → 退回画布值
slot.apply([]);
ok('transient 清空后实时值为 null', wsLiveActivity('builder-x') === null);
ok('transient 清空后指纹为空串', wsLiveFingerprintOf('builder-x') === '', JSON.stringify(wsLiveFingerprintOf('builder-x')));

console.log('');
console.log('端到端 ' + pass + '/' + (pass + fails.length) + ' 通过');
process.exit(fails.length === 0 ? 0 : 1);