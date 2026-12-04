// append-only 决策台账（2026-12-04，从 dsh-leader 的 lib/audit.js 借来的工程手法）。
//
// ── 为什么需要它（这是本次深挖最痛的一条，不是灵感）──────────────────────────────
// 我方在此之前**只有内存环形缓冲**：state.diagnostics 上限 50 条、reports 上限 20 条，
// **溢出即丢**；状态文件 dispatch-agent-team-status.json 是**全量重写**，只反映「此刻」。
// 于是一个真实后果：真机 session-e1988689 的问题之所以要挖九轮，正是因为事后拿不到
// 「三小时前那次派活为什么被拒」——50 条缓冲开团一轮就被刷掉了，只剩一张此刻快照。
// 对方（dsh-leader）的做法是 audit.jsonl：append-only、11 类事件、5MB 轮转。
//
// ── 我们借哪一半、不借哪一半（有意的取舍）─────────────────────────────────────
// 借：append-only 结构、按大小轮转（当前 + 2 份归档）、写失败独立计数且**不递归**、
//     坏行跳过不影响后续读取。
// 不借：**不**把所有诊断都落盘。recordDiagnostic 有 40+ 个调用点，全落会带来 I/O 抖动；
//     而且绝大多数是「注册回执」这类一次性事实，写进台账只会把真正的决策点淹掉。
//     所以只接**决策点**：派活被拒、保存冲突、reset、冻结文件被拒、任务板被拒、
//     以及故障通道（diagnostic）—— 判据是「事后要回答『当时为什么这么做』的那一类」。
//
// ── 三条硬纪律（照对方的教训，逐条都有理由）──────────────────────────────────
// 1. **写失败只计数，不递归**：审计自身失败时若再调自己记一次，会无限递归。
// 2. **永不抛给调用方**：这是旁路观测，绝不能因为它写不进去而让一次派活失败。
// 3. **不记正文**：只记「谁、对什么、做了什么决定、为什么一句话」。把整段 prompt 或
//    整份配置写进台账，等于自己造了一个隐私与体积问题。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 归档份数：file.1、file.2，连同当前文件合计 3 份。 */
export const AUDIT_ARCHIVE_COPIES = 2;

/** 默认轮转上限（MB）。与对方同口径。 */
export const AUDIT_DEFAULT_MAX_MB = 5;

/** 台账文件名（与 dispatch-agent-team.json 同目录）。 */
export const AUDIT_FILENAME = 'dispatch-agent-team-audit.jsonl';

// 进程内累计的追加失败数；只增不减。暴露给状态文件，让「台账写不进去」这件事看得见。
let auditWriteFailures = 0;

/** 进程内累计的追加失败数（只增不减）。 */
export function auditWriteFailuresCount() {
  return auditWriteFailures;
}

/** 仅供测试：把失败计数清零。 */
export function resetAuditWriteFailures() {
  auditWriteFailures = 0;
}

/**
 * 台账事件白名单。
 *
 * **只接决策点**：这些是「事后要回答『当时为什么这么做』」的事实。
 * 加新事件前先问：它会不会每小时产生几百条？会就不是决策点，别加。
 */
export const AUDIT_EVENTS = Object.freeze([
  'dispatch-denied',   // 派活被拒（含原因码与目标名）
  'config-conflict',   // 配置保存 / reset 撞上并发（乐观锁拒绝）
  'config-saved',      // 配置被保存（谁改了什么键，不记值）
  'frozen-denied',     // 冻结验收文件被拒（角色名 + 文件路径）
  'task-denied',       // 任务板操作被拒（claim/complete/edit 的原因码）
  'diagnostic',        // 故障通道（recordDiagnostic）—— 这是「当时哪里坏了」的唯一凭据
  'team-enabled',      // 团队开启 / 关闭（哪个会话、来源）
  'spawn-rejected',    // 建队员被拒（官方错误码 + 试图用的名字）
]);

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * 造一个台账句柄。所有方法都**永不抛**：写不进去只把失败计数 +1。
 * @param {object} [options]
 * @param {string} [options.filePath] - 绝对路径；不给就用 dir/默认名。
 * @param {string} [options.dir] - 目录（filePath 缺省时用）。
 * @param {number} [options.maxMB] - 轮转上限（MB），默认 5。
 * @param {() => number} [options.now] - 注入时钟（测试用）。
 * @returns {{append: Function, readAll: Function, filePath: string, maxMB: number}}
 */
export function createAuditLog(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const file = typeof opts.filePath === 'string' && opts.filePath !== ''
    ? opts.filePath
    : join(typeof opts.dir === 'string' && opts.dir !== '' ? opts.dir : '.', AUDIT_FILENAME);
  const clock = typeof opts.now === 'function' ? opts.now : Date.now;
  const limitMB = typeof opts.maxMB === 'number' && Number.isFinite(opts.maxMB) && opts.maxMB > 0
    ? opts.maxMB
    : AUDIT_DEFAULT_MAX_MB;
  const limitBytes = Math.max(1, Math.floor(limitMB * 1024 * 1024));
  const archivePath = (n) => file + '.' + n;

  function rotate() {
    // file.2 先丢 → 逐级后移 → 当前挪成 file.1；随后 append 会新建当前文件。
    // 单级失败不阻断追加（宁可超限也不丢记录）—— 这条是对方的原话，确实是右的。
    try {
      rmSync(archivePath(AUDIT_ARCHIVE_COPIES), { force: true });
    } catch { /* 删不掉就让下面的 rename 决定成败 */ }
    for (let n = AUDIT_ARCHIVE_COPIES - 1; n >= 1; n -= 1) {
      const from = archivePath(n);
      if (!existsSync(from)) continue;
      try { renameSync(from, archivePath(n + 1)); } catch { /* 下一轮还会再试 */ }
    }
    if (existsSync(file)) {
      try { renameSync(file, archivePath(1)); } catch { /* 保留现场，继续向当前文件追加 */ }
    }
  }

  function sizeOf(target) {
    try { return statSync(target).size; } catch { return 0; }
  }

  return {
    filePath: file,
    maxMB: limitMB,

    /**
     * 追加一条决策记录。
     *
     * 反面写法（**不要**改回这样）：失败时调 recordDiagnostic 或再 append 一次 —— 那会在
     * 磁盘满 / 权限坏的时候无限递归。这里只 `+= 1` 然后把错误**吞掉**（不抛给调用方）。
     * @param {string} event - 必须在 AUDIT_EVENTS 里（白名单外的直接丢，不写脏数据）。
     * @param {object} [fields] - 附加字段（只放短标量）。
     * @returns {boolean} 真的写进去了没有。
     */
    append(event, fields) {
      if (typeof event !== 'string' || !AUDIT_EVENTS.includes(event)) return false;
      try {
        const record = { ts: new Date(clock()).toISOString(), event };
        if (isPlainObject(fields)) {
          for (const [key, value] of Object.entries(fields)) {
            if (value === undefined || value === null) continue;
            // 只收短标量：把整段 prompt / 整份配置写进台账 = 自造隐私与体积问题。
            if (typeof value === 'string') record[key] = value.length > 400 ? value.slice(0, 400) + '…' : value;
            else if (typeof value === 'number' || typeof value === 'boolean') record[key] = value;
          }
        }
        mkdirSync(dirname(file), { recursive: true });
        if (sizeOf(file) >= limitBytes) rotate();
        appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
        return true;
      } catch {
        auditWriteFailures += 1;
        return false;
      }
    },

    /** 读当前文件全部记录（归档文件不在此列）；坏行 / 空行跳过，永不抛。 */
    readAll() {
      let text;
      try { text = readFileSync(file, 'utf8'); } catch { return []; }
      const records = [];
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try { records.push(JSON.parse(line)); } catch { /* 半行写入或人为破坏：跳过 */ }
      }
      return records;
    },
  };
}
