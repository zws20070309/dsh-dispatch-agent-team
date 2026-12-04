#!/usr/bin/env node
/**
 * verify-load.cjs —— **独立加载验证**：用一个临时 dsh profile 真实组合本插件，不碰桌面端。
 *
 * ── 为什么需要它（2026-12-04）───────────────────────────────────────────────────
 * 桌面端 profile 被 Electron 独占：
 *   `dsh --profile desktop --dump-config` → "profile desktop is managed exclusively by
 *   the Electron application"
 * 所以「改了 lib/*.js 到底能不能被宿主组装进去」这件事，在重启桌面端之前**没法在桌面端验证**。
 * 但 dsh CLI 支持自定义 profile —— 本脚本就建一个临时的，真实跑一遍组合，然后把结论打出来。
 *
 * ── 它验证什么、不验证什么（诚实边界）──────────────────────────────────────────
 * 验证：
 *   · 插件的 bundle patch 能不能被解析（cordis.patch.yml / presets/*.patch.yml）；
 *   · 插件行、skills 行、preset 行能不能进组合树；
 *   · 有没有解析错误（"skipping profile bundle" / "cannot resolve"）。
 * **不验证**：
 *   · 运行时行为（apply 后服务能不能起来、工具能不能注册）——那要靠 tools/integration-test.cjs；
 *   · 桌面端特有配置（桌面端有 Electron 注入的服务与额外 bundle）。
 *
 * ── 一条已知 warning 的正确解读（看到不要慌）─────────────────────────────────────
 *   patch: entry "agent-team" not found
 * 原因：我们的 cordis.patch.yml 里 `- id: agent-team, config:` 是**覆盖已存在的行**，
 * 而那行由官方 agent-team bundle 用 insert 新建。临时 profile 只挂 dsh-base，没有那个
 * bundle，所以行不存在 → 覆盖落空 → warning。
 * 真实桌面端不存在此问题：profile 的 cordis.patch.yml 里 repair.cjs 维护着托管块。
 * 这正是 tools/repair.cjs:10-12 记录过的已知陷阱（「落在还不存在的行上、静默失效」）——
 * 临时 profile 里它不是静默的，CLI 会把 warning 打出来，比静默失效强。
 *
 *   node tools/verify-load.cjs            # 建临时 profile、装、dump、清理
 *   node tools/verify-load.cjs --keep     # 不清理（排查用）
 *
 * 退出码：0 = 插件行全部进树且无解析错误；1 = 有；2 = 环境不满足（找不到 dsh CLI）。
 */

'use strict';

const { execFileSync } = require('node:child_process');
const { mkdtempSync, writeFileSync, mkdirSync, rmSync, existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PLUGIN_DIR = path.resolve(__dirname, '..');
const PLUGIN_NAME = '@zws/dsh-dispatch-agent-team';

/** 期望出现在组合树里的行 id（改了 bundle patch 就要同步这里）。 */
// 真值来自 cordis.patch.yml 与 presets/dispatch-mode.patch.yml 里的 id: 行（不是记忆）。
const EXPECTED_ROWS = ['dispatch-agent-team', 'dispatch-agent-team-skills', 'preset-dispatch-mode'];

/** 已知且已解释的 warning 片段（见文件头）。 */
const KNOWN_WARNINGS = ['entry "agent-team" not found'];

function runDsh(args, env) {
  return execFileSync('dsh', args, {
    encoding: 'utf8',
    env,
    // Windows 上 dsh 是 .ps1/.cmd：shell 让它能被解析；Linux/macOS 上不影响。
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });
}

function main() {
  const keep = process.argv.includes('--keep');
  let home;
  try {
    home = mkdtempSync(path.join(os.tmpdir(), 'dsh-verify-load-'));
  } catch (error) {
    console.error('[verify-load] 建临时目录失败：' + error.message);
    return 2;
  }
  const profileDir = path.join(home, 'profiles', 'verify');
  const env = { ...process.env, DSH_HOME: home };

  try {
    mkdirSync(profileDir, { recursive: true });
    writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-verify',
      private: true,
      dependencies: { [PLUGIN_NAME]: 'link:' + PLUGIN_DIR.replace(/\\/g, '/') },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', PLUGIN_NAME] } },
    }, null, 2) + '\n', 'utf8');
    writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n', 'utf8');
    writeFileSync(path.join(profileDir, 'cordis.patch.yml'), '[]\n', 'utf8');

    // ① 装依赖（link: 指向本仓库，不会动桌面端）
    try {
      runDsh(['plugin', '--profile', 'verify', 'install'], env);
    } catch (error) {
      console.error('[verify-load] 安装依赖失败（dsh CLI 不可用？）：' + (error.stderr || error.message).slice(0, 400));
      return 2;
    }

    // ② dump 组合树
    let dump;
    try {
      dump = runDsh(['--profile', 'verify', '--dump-config'], env);
    } catch (error) {
      // dump-config 在 Windows 上可能以非 0 退出（warning 走 stderr），但仍产出内容
      dump = String(error.stdout || '') + String(error.stderr || '');
      if (!dump.trim()) {
        console.error('[verify-load] dump-config 没有任何输出：' + (error.message || '').slice(0, 300));
        return 2;
      }
    }

    // ③ 判定
    //
    // ⚠️ 必须**逐行精确匹配**，不能用 `dump.includes('id: ' + row)`：
    // 2026-12-04 第一版就是 includes，变异测试（把行 id 改成 ...-BROKEN）**没红** ——
    // 因为 dump 里到处都有插件名字符串（`name: '@zws/dsh-dispatch-agent-team'`、
    // 以及 bundle 注释），includes 被那些串满足了，等于没判。
    // 现在先按行切、去掉缩进与列表前缀，只认「这一行**就是** id: <row>」。
    const problems = [];
    const idLines = new Set(
      dump.split('\n')
        .map((line) => line.trim().replace(/^-\s*/u, ''))
        .filter((line) => line.startsWith('id:'))
        .map((line) => line.slice(3).trim()),
    );
    for (const row of EXPECTED_ROWS) {
      if (!idLines.has(row)) problems.push('组合树里没有行 id: ' + row);
    }
    const fatal = dump.split('\n').filter((line) => /skipping profile bundle|cannot resolve/u.test(line));
    for (const line of fatal) problems.push('解析错误：' + line.trim());
    const warnings = dump.split('\n')
      .filter((line) => /patch: entry .* not found/u.test(line))
      .filter((line) => !KNOWN_WARNINGS.some((known) => line.includes(known)));

    console.log('[verify-load] 临时 profile：' + home);
    console.log('[verify-load] 期望的行：' + EXPECTED_ROWS.join(', '));
    for (const row of EXPECTED_ROWS) {
      console.log('  ' + (dump.includes('id: ' + row) ? '[OK]  ' : '[MISS]') + ' id: ' + row);
    }
    if (warnings.length > 0) {
      console.log('[verify-load] 未解释的 warning（需要看）：');
      for (const line of warnings) console.log('  ' + line.trim());
    } else {
      console.log('[verify-load] 没有未解释的 warning。');
    }
    // 统一走 console.log：stderr 与 stdout 的缓冲不同，混用会让「FAIL」跑到明细前面，
    // 读起来像是先有结论后有证据（2026-12-04 变异测试时的实际观感）。
    if (problems.length === 0) {
      console.log('[verify-load] PASS：插件行全部进组合树，无解析错误。');
      return 0;
    }
    console.log('[verify-load] FAIL：');
    for (const problem of problems) console.log('  - ' + problem);
    return 1;
  } finally {
    if (!keep && existsSync(home)) {
      try { rmSync(home, { recursive: true, force: true }); } catch { /* 清理失败不影响结论 */ }
    } else if (keep) {
      console.log('[verify-load] 已保留临时目录（--keep）：' + home);
    }
  }
}

process.exit(main());
