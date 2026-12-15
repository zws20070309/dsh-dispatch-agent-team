#!/usr/bin/env node
/**
 * lib-host.cjs —— 「本次测试到底跑的是哪一份宿主」的唯一真值来源。
 *
 * ── 为什么需要它（2026-12-14，0.3.0-rc.1 升级的真实教训）──────────────────────
 * 插件的 `node_modules` 是指向 `~/.dsh/profiles/node_modules` 的 junction，那里的
 * `@deepseek-ai/*` 又指向 **npm 全局 CLI** 的依赖闭包。而桌面端真正运行的是
 * `app.asar` 里那一份。实测两者根本不是同一个版本：
 *
 *   junction 份：@deepseek-ai/dsh-tools@0.2.2-rc.5   ← selftest/integration 一直在测它
 *   asar 份    ：@deepseek-ai/dsh-tools@0.3.0-rc.1   ← 运行期真正生效的那一份
 *
 * 于是 selftest 报 237/237、integration 报 282/282 全绿，却对真实的 0.3 毫无覆盖 ——
 * 这就是「假绿」。本模块把「测哪一份」变成一个**显式参数**，并拒绝在两者不一致时
 * 假装通过。
 *
 * ── asar 的硬约束 ───────────────────────────────────────────────────────────
 * 普通 node 进程读不进 app.asar（Electron 才打了 fs 补丁）。所以 mode=asar 时本模块要求
 * 进程是 asar-aware 的（`process.versions.electron` 存在）；不满足时**重新以 Electron
 * 的 node 模式执行自己**（ELECTRON_RUN_AS_NODE=1 + $DSH_NODE_EXECUTABLE），而不是降级
 * 到 junction 份然后报 PASS。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/integration-test.cjs --host asar    # 对桌面端真身跑（推荐）
 *   node tools/integration-test.cjs --host junction # 对 npm 全局 CLI 跑（0.2 兼容验证）
 *   不带 --host：有 DSH_INSTALL_DIR 就 asar，没有就 junction。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

/** 呈现档候选包名：与 lib/runtime.js 的 REGISTRY_PACKAGES 保持同一顺序（新名优先）。 */
const REGISTRY_PACKAGES = Object.freeze({
  native: ['@deepseek-ai/dsh-tool-registry-native', '@deepseek-ai/dsh-tool-executor-native'],
  ptc: ['@deepseek-ai/dsh-tool-registry-ptc', '@deepseek-ai/dsh-tool-executor-ptc'],
});

/** 宿主根目录里的包目录（`<root>/<pkg-name-minus-scope>`）。 */
function packageDir(root, specifier) {
  return path.join(root, specifier.replace(/^@deepseek-ai\//u, ''));
}

/** 读一个包目录里的 package.json（asar 感知由调用方保证）。 */
function readManifest(dir) {
  const file = path.join(dir, 'package.json');
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof parsed.name === 'string' && typeof parsed.version === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 从 `$DSH_INSTALL_DIR` 推出 `@deepseek-ai` 根目录。
 * DSH_INSTALL_DIR 指向 `.../resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`。
 * @returns {string|undefined}
 */
function rootFromEnv() {
  const install = process.env.DSH_INSTALL_DIR;
  if (typeof install !== 'string' || install === '') return undefined;
  const scopeDir = path.dirname(install);
  if (path.basename(scopeDir) !== '@deepseek-ai') return undefined;
  return scopeDir;
}

/**
 * 把命令行里的 `--host <mode>` / `--host=<mode>` 读出来（其余参数原样留给脚本）。
 * @param {string[]} argv
 * @returns {{mode: string|undefined, rest: string[]}}
 */
function parseHostArg(argv) {
  const rest = [];
  let mode;
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === '--host') { mode = argv[index + 1]; index += 1; continue; }
    if (item.startsWith('--host=')) { mode = item.slice('--host='.length); continue; }
    rest.push(item);
  }
  return { mode, rest };
}

/**
 * 解析本次测试要跑的宿主。
 * @param {string[]} [argv] - 命令行参数（默认 process.argv.slice(2)）。
 * @returns {{mode: string, root: string|undefined, asarAware: boolean, requested: string|undefined}}
 */
function resolveHost(argv) {
  const { mode: requested } = parseHostArg(argv ?? process.argv.slice(2));
  const asarAware = process.versions.electron !== undefined;
  const envRoot = rootFromEnv();
  let mode = requested;
  if (mode === undefined) mode = envRoot !== undefined ? 'asar' : 'junction';
  if (mode !== 'asar' && mode !== 'junction') throw new Error(`未知的 --host 取值：${mode}（只接受 asar / junction）`);
  if (mode === 'asar' && envRoot === undefined) {
    throw new Error('--host asar 需要 $DSH_INSTALL_DIR（指向 <app.asar>/dsh/node_modules/@deepseek-ai/dsh）；当前环境没有它');
  }
  return { mode, root: mode === 'asar' ? envRoot : undefined, asarAware, requested };
}

/** 当前进程能否读 asar 里的文件。 */
function canReadAsar() {
  return process.versions.electron !== undefined;
}

/**
 * 确保当前进程能读目标宿主；若目标是 asar 而进程不是 Electron，就**重跑自己**。
 * 注意：这是唯一应当发生的「跨运行时」动作 —— 绝不静默退回 junction 份。
 * @param {{mode: string}} host
 * @param {string[]} [argv]
 * @returns {number|undefined} 需要重跑时返回子进程退出码（调用方应立刻 process.exit 它）
 */
function ensureRuntime(host, argv) {
  if (host.mode !== 'asar' || canReadAsar()) return undefined;
  const exe = process.env.DSH_NODE_EXECUTABLE;
  if (typeof exe !== 'string' || exe === '') {
    throw new Error('需要以 Electron 的 node 模式读取 app.asar，但 $DSH_NODE_EXECUTABLE 缺席；请手动设置它，或改用 --host junction');
  }
  const args = [process.argv[1], ...(argv ?? process.argv.slice(2))];
  const child = spawnSync(exe, args, {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
  return child.status === null ? 1 : child.status;
}

/** 建立宿主访问器：所有 `@deepseek-ai/*` 的解析、读取、版本都只经它。 */
function openHost(argv) {
  const host = resolveHost(argv);
  /** 包目录（junction 模式返回 undefined，交给 node 的模块解析）。 */
  const dirOf = (specifier) => (host.root === undefined ? undefined : packageDir(host.root, specifier));
  /**
   * junction 模式下从 dsh-tools 的位置解析（与 lib/runtime.js 的预热同一条依赖闭包）。
   * 为什么必须这样：npm 全局 CLI 里 tool-executor-* 是 dsh-tools 的**同级依赖**，
   * 从插件目录 createRequire 解析会 MODULE_NOT_FOUND（实测）。
   * @returns {object|undefined} 一个解析器（`resolve(p)`），解析不了返回 undefined。
   */
  const fromToolsRequire = (() => {
    if (host.root !== undefined) return undefined;
    try {
      const { createRequire } = require('node:module');
      const anchor = require.resolve('@deepseek-ai/dsh-tools');
      return createRequire(anchor);
    } catch {
      return undefined;
    }
  })();
  /** 请求的包是否真的在这一份宿主里。 */
  const has = (specifier) => {
    const dir = dirOf(specifier);
    if (dir === undefined) {
      try { require.resolve(specifier); return true; } catch { /* 再从 dsh-tools 的位置试 */ }
      if (fromToolsRequire !== undefined) { try { fromToolsRequire.resolve(specifier); return true; } catch { return false; } }
      return false;
    }
    return fs.existsSync(dir);
  };
  /** 读一个包的 manifest（版本/名称，用于「我到底测的是哪一份」）。 */
  const manifestOf = (specifier) => {
    const dir = dirOf(specifier);
    if (dir === undefined) { try { return readManifest(path.dirname(require.resolve(`${specifier}/package.json`))); } catch { return undefined; } }
    return readManifest(dir);
  };
  /** 动态 import 一个包（asar 模式走绝对 file URL；junction 模式走裸 specifier）。 */
  const load = async (specifier) => {
    const dir = dirOf(specifier);
    if (dir !== undefined) return import(pathToFileURL(path.join(dir, 'lib', 'index.js')).href);
    // junction：先按裸 specifier（插件目录能解析的，如 cordis / dsh-tools / dsh-scope）；
    // 解析不到就改用 dsh-tools 的同级闭包（tool-executor-* 只在那里）。
    try {
      return await import(specifier);
    } catch (error) {
      if (fromToolsRequire === undefined) throw error;
      const resolved = fromToolsRequire.resolve(specifier);
      return import(pathToFileURL(resolved).href);
    }
  };
  /** `node_modules/<pkg>` 下任意文件的绝对路径（读源码做形状断言用）。 */
  const fileOf = (specifier, ...segments) => {
    const dir = dirOf(specifier);
    if (dir !== undefined) return path.join(dir, ...segments);
    return path.join(path.dirname(require.resolve(`${specifier}/package.json`)), ...segments);
  };
  /** 读源码文本（读不到返回空串，由断言自己报「读不到」而不是假装通过）。 */
  const readFile = (specifier, ...segments) => {
    try { return fs.readFileSync(fileOf(specifier, ...segments), 'utf8'); } catch { return ''; }
  };
  /** 呈现档模块：按新名优先的顺序找，返回 `{pkg, module}` 或 undefined。 */
  const registryOf = async (mode) => {
    for (const name of REGISTRY_PACKAGES[mode]) {
      if (!has(name)) continue;
      try { return { pkg: name, module: await load(name) }; } catch { /* 换下一个候选 */ }
    }
    return undefined;
  };
  /** 一句话描述（打印进日志）。 */
  const describe = () => {
    const tools = manifestOf('@deepseek-ai/dsh-tools');
    const version = tools === undefined ? '?' : tools.version;
    const where = host.root === undefined ? 'node 模块解析（junction → npm 全局 CLI）' : host.root;
    return `host=${host.mode} dsh-tools@${version} root=${where}`;
  };
  return { host, dirOf, has, manifestOf, load, fileOf, readFile, registryOf, describe };
}

module.exports = { REGISTRY_PACKAGES, resolveHost, openHost, ensureRuntime, canReadAsar, parseHostArg, readManifest };
