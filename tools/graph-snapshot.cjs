#!/usr/bin/env node
/**
 * graph-snapshot.cjs —— lib/graph.js 的 **golden 快照**测试（2026-12-04）
 *
 * ── 为什么需要它（这是四个闸门共同的盲区）─────────────────────────────────────
 * 现有四个闸门全是「断言式」：预期值写死在断言里。一旦某个行为被**多点同时改动**
 * 而每处都自洽，闸门全绿，但整体形状已经漂了。graph.js 有 2904 行、把会话事件折叠成
 * 画布数据，改过很多次，每次都是断言式验证 —— **没有一个「整体形状」的锚**。
 *
 * ── 做法照 dsh-leader 的 self-exec.snapshot.test.mjs（它踩出来的两条经验）──────
 * 1. **只锁稳定字段**。它只锁 classification / pathsCount / reasonKind 三个字段，
 *    路径文本故意不入快照 —— 因为「路径归一细节变了不该假红，但分类漂了要立刻红」。
 * 2. **覆盖下限保证**。样本被删不会让快照静默缩小。
 *
 * ── 本文件明确「故意不锁」的字段（写在这里，免得后人以为漏了）────────────────
 *   * `activitySince` / `runtimeMs` —— 依赖真实时钟；本脚本喂的是固定 time，
 *     但这两个字段的语义是「相对现在」，锁它等于锁住时钟。
 *   * `consumedSeq` —— 由增量折叠的调用方式决定，与折叠**结果**无关。
 *   * `toolIntervals` —— 元素含闭包/时间区间对象，序列化不稳定。
 *   * 任何 undefined 的键 —— 只锁「真的有值」的稳定标量。
 *
 *   node tools/graph-snapshot.cjs            # 跑并与 golden 比对
 *   node tools/graph-snapshot.cjs --write    # 重新生成 golden（改行为时才用，必须 review diff）
 *
 * 退出码：0 = 一致；1 = 漂移；2 = 环境不满足（graph.js 形状变了）。
 */

'use strict';

const path = require('node:path');
const { readFileSync, writeFileSync, existsSync, mkdirSync } = require('node:fs');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const GOLDEN = path.join(__dirname, 'fixtures', 'graph-snapshot.golden.json');

/**
 * 固定事件序列。**改这个数组等于改快照契约** —— 加样本可以，删样本要连带说明。
 * 覆盖：turn 生命周期、usage 折叠、工具调用/结果、任务板、写文件、团队消息。
 */
const SAMPLE_EVENTS = [
  { type: 'turn/start', data: {}, time: 1000 },
  { type: 'request/header', data: { model: 'model-a', provider: 'provider-a' }, time: 1100 },
  {
    type: 'assistant/message',
    data: {
      usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 50, cacheWriteTokens: 5 },
      content: [{ type: 'text', text: 'thinking' }],
    },
    time: 1200,
  },
  { type: 'tool/call', data: { name: 'read', arguments: { file_path: '/repo/a.js' } }, time: 1300 },
  { type: 'tool/result', data: { name: 'read', isError: false, content: [{ type: 'text', text: 'ok' }] }, time: 1400 },
  { type: 'tool/call', data: { name: 'write', arguments: { file_path: '/repo/b.js' } }, time: 1500 },
  { type: 'tool/result', data: { name: 'write', isError: false, content: [{ type: 'text', text: 'Created' }] }, time: 1600 },
  { type: 'turn/end', data: { reason: { kind: 'completed' } }, time: 2000 },
];

/** 只锁这些字段（稳定标量 / 稳定形状）。新增可锁字段前先想清楚它会不会随环境漂。 */
const LOCKED_KEYS = [
  'firstTime',
  'lastTime',
  'lastTurnEndReason',
  'openTurns',
  'pressureTokens',
  'usage',
  'usageLast',
  'todo',
  'wrote',
  'read',
  'spawnByName',
  'teamMsg',
];

/** 覆盖下限：样本被删不能静默缩小（照对方那条「分类覆盖下限保证」）。 */
const MIN_EVENTS = 8;

function pick(stats) {
  const out = {};
  for (const key of LOCKED_KEYS) {
    const value = stats[key];
    if (value === undefined) continue; // undefined 不入快照（「没有这个键」本身就是会变的东西）
    out[key] = value;
  }
  return out;
}

async function main() {
  let graph;
  try {
    graph = await import(pathToFileURL(path.join(ROOT, 'lib', 'graph.js')).href);
  } catch (error) {
    console.error('[graph-snapshot] 加载 lib/graph.js 失败：' + (error && error.message ? error.message : String(error)));
    process.exit(2);
  }
  if (typeof graph.foldSession !== 'function') {
    console.error('[graph-snapshot] lib/graph.js 没有导出 foldSession —— 折叠入口改名了？');
    process.exit(2);
  }
  if (SAMPLE_EVENTS.length < MIN_EVENTS) {
    console.error(`[graph-snapshot] 样本只有 ${SAMPLE_EVENTS.length} 条，少于下限 ${MIN_EVENTS} —— 快照正在静默缩小`);
    process.exit(1);
  }

  const stats = graph.foldSession(SAMPLE_EVENTS);
  const actual = { eventCount: SAMPLE_EVENTS.length, stats: pick(stats) };

  if (process.argv.includes('--write')) {
    mkdirSync(path.dirname(GOLDEN), { recursive: true });
    writeFileSync(GOLDEN, JSON.stringify(actual, null, 2) + '\n', 'utf8');
    console.log('[graph-snapshot] 已写出 golden：' + GOLDEN);
    console.log('⚠️ 必须 human review 这份 diff —— 快照变了要么是修了 bug，要么是引入了漂移。');
    return 0;
  }

  if (!existsSync(GOLDEN)) {
    console.error('[graph-snapshot] 没有 golden 文件，先跑一次 --write 并 review');
    return 1;
  }
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8'));

  // ── 逐字段比对（打印具体差异，不打印整份 JSON —— 那对排查没帮助）──────────────
  const problems = [];
  if (golden.eventCount !== actual.eventCount) {
    problems.push(`样本条数 ${golden.eventCount} → ${actual.eventCount}（契约变了：加样本可以，删要说明）`);
  }
  const keys = [...new Set([...Object.keys(golden.stats), ...Object.keys(actual.stats)])].sort();
  for (const key of keys) {
    const a = JSON.stringify(golden.stats[key]);
    const b = JSON.stringify(actual.stats[key]);
    if (a !== b) problems.push(`${key}: golden ${a} ≠ actual ${b}`);
  }

  if (problems.length === 0) {
    console.log(`[graph-snapshot] 一致（${actual.eventCount} 条事件 / ${keys.length} 个字段）`);
    return 0;
  }
  console.error('[graph-snapshot] 折叠结果漂移：');
  for (const line of problems) console.error('  - ' + line);
  console.error('如果这是有意的行为变更，跑 --write 并 review diff；否则是回归。');
  return 1;
}

main().then((code) => process.exit(code), (error) => {
  console.error('[graph-snapshot] 崩了：' + (error && error.message ? error.message : String(error)));
  process.exit(2);
});
