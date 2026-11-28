// 冻结验收文件的**路径级**硬保护（2026-11-28，P0-A）。
//
// ── 为什么（先读这段，再改）────────────────────────────────────────────────────
// 文章最硬的一条：If a change can modify the check that judges it, the check is broken.
// 本插件此前只有**纪律**：队员卡说「冻结的验收文件只读」，而 playbook 自己就承认
// 那只是纪律、不是工具面的硬限制（write / edit / pwsh 由整套预设共用，不按角色裁剪）。
// 一个能被判定对象改写的判据，在逻辑上已经不成立 —— 与它写得多严厉无关。
//
// ── 为什么现在做得到（asar 实读 dsh-tools/src/contracts.ts）────────────────────
//   * :186  ToolExecutionInput.arguments: unknown  —— guard **拿得到解析后的入参**
//   * :410  ToolGuard = (execution) => string | ToolGuardDenial | undefined
//   * :405  guards have no allow result, listener ordering cannot turn a denial back
//           into permission  —— **拒绝是终局**，别的监听器翻不回来
//   * :214  入参在策略前已过 lossless-JSON 边界并深冻结 —— 读它是安全的
// 这三条合起来正是「隔离」律需要的性质。lib/runtime.js 已经在用同一个口子（只按工具名判），
// 这里把判据从「工具名」扩到「工具名 + 结构化路径」。
//
// ── 边界（必须诚实；文档里也写了同一句）──────────────────────────────────────
// **只拦结构化路径参数**（write / edit / apply_patch）。
// pwsh 的路径藏在任意命令字符串里，**无法可靠解析** —— 不要写一个会被 Set-Content、
// 重定向、变量拼接绕过的正则。写一个假装能拦的正则比不拦更坏：它制造虚假安全感。
// shell 走「申报 + 事后可查」（report_result 的 changed_files + unresolved）。

import { isAbsolute, relative, resolve, sep } from 'node:path';

/** 结构化路径出现在哪些工具的哪些入参里（asar 实读 dsh-tool-fs 的 parse*Args）。 */
const PATH_PARAMS = Object.freeze({
  write: ['file_path'],
  edit: ['file_path'],
  // apply_patch 的补丁正文里带 '*** Update File: <path>' 头。
  apply_patch: ['input'],
});

/**
 * 从 apply_patch 的补丁正文里抽出目标路径。
 * 只认标准头；认不出来返回空数组 —— 宁可漏判，也不误拦。
 * @param text - 补丁正文。
 * @returns 路径数组。
 */
export function extractPatchPaths(text) {
  if (typeof text !== 'string' || text === '') return [];
  const out = [];
  const re = /^\*\*\* (?:Update|Add|Delete) File: (.+)$/gmu;
  for (const match of text.matchAll(re)) {
    const p = match[1].trim();
    if (p !== '' && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * 把一个写类工具的入参归一成**绝对路径**列表。
 * @param toolName - 工具名。
 * @param args - guard 拿到的 execution.arguments（已 JSON 解析）。
 * @param cwd - 会话工作目录（相对路径按它解析）。
 * @returns 绝对路径数组（去重、保序）。
 */
export function writtenPaths(toolName, args, cwd) {
  const params = PATH_PARAMS[toolName];
  if (params === undefined) return [];
  if (args === null || typeof args !== 'object') return [];
  const out = [];
  const push = (raw) => {
    if (typeof raw !== 'string' || raw.trim() === '') return;
    const trimmed = raw.trim();
    const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd ?? process.cwd(), trimmed);
    if (!out.includes(abs)) out.push(abs);
  };
  for (const key of params) {
    const value = args[key];
    if (typeof value !== 'string') continue;
    if (toolName === 'apply_patch') {
      for (const p of extractPatchPaths(value)) push(p);
    } else {
      push(value);
    }
  }
  return out;
}

/**
 * 判定一次写入是否命中冻结集。
 *
 * 两种匹配都成，且都按**路径段边界**判（不是字符串前缀）：
 *   * 冻结项是文件 -> 绝对路径逐字相等；
 *   * 冻结项是目录   -> 目标在它下面（relative 不以 .. 开头且不是绝对路径）。
 * 用 startsWith 会把 /a/bc 误判成在 /a/b 之下 —— 这类误伤会让人不敢用这个功能。
 *
 * @param paths - writtenPaths 的结果。
 * @param frozen - 冻结集（绝对或相对路径的数组）。
 * @param cwd - 相对冻结项按它解析。
 * @returns {{frozen: string, path: string}|undefined} 没命中时 undefined。
 */
export function findFrozenHit(paths, frozen, cwd) {
  if (!Array.isArray(paths) || !Array.isArray(frozen) || frozen.length === 0) return undefined;
  const roots = frozen
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => {
      const t = item.trim();
      return isAbsolute(t) ? resolve(t) : resolve(cwd ?? process.cwd(), t);
    });
  for (const target of paths) {
    for (const root of roots) {
      if (target === root) return { frozen: root, path: target };
      const rel = relative(root, target);
      if (rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) {
        return { frozen: root, path: target };
      }
    }
  }
  return undefined;
}

/**
 * 生成给模型的拒绝理由。
 * 必须写清三件事：拦了什么、为什么、**怎么办**（否则模型会反复重试同一次写入）。
 * @param hit - findFrozenHit 的结果。
 * @param toolName - 工具名。
 * @returns 面向模型的一句话。
 */
export function frozenDenialReason(hit, toolName) {
  return '本团队禁止用 ' + toolName + ' 改冻结的验收文件：' + hit.path
    + '（命中冻结项 ' + hit.frozen + '）。验收文件是判定你这次交付的依据，改了它就等于改判据。'
    + '要改请把它写进 report_result 的 unresolved（点名哪个、为什么），让 Lead 判断。';
}

/**
 * 判断一个工具调用是否要被冻结规则拦下（供 runtime 的 tools.guard 直接调用）。
 * @param execution - guard 收到的 Readonly<ToolExecution>。
 * @param frozen - 冻结集。
 * @param cwd - 会话工作目录。
 * @returns 拒绝理由字符串，或 undefined（放行）。
 */
export function frozenGuardReason(execution, frozen, cwd) {
  if (execution === null || execution === undefined) return undefined;
  const name = typeof execution.name === 'string' ? execution.name : '';
  const paths = writtenPaths(name, execution.arguments, cwd);
  if (paths.length === 0) return undefined;
  const hit = findFrozenHit(paths, frozen, cwd);
  return hit === undefined ? undefined : frozenDenialReason(hit, name);
}