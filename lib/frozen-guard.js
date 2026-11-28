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
    // ⚠️ 相对路径**只在 cwd 已知时**才绝对化（2026-11-28 第七轮，P2 清理）。
    // 原来这里是 `resolve(cwd ?? process.cwd(), trimmed)` —— cwd 取不到时，
    // 相对路径会被解析到**插件进程目录**（D:\Desktop\插件\dsh-dispatch-agent-team），
    // 与队员的会话目录（D:\Desktop\临时）无关，于是产出一个**语义错误的绝对路径**，
    // 再交给 findFrozenHit 去做逐字/目录比对 —— 那等于把「判不了」伪装成「没命中」。
    // 现在 cwd 未知时相对路径原样保留（isAbsolute() === false），由下面 ② 的尾段比对
    // 独立判断，绝不经过任何隐式基准。绝对路径本来就不需要 cwd，照旧 resolve。
    const abs = isAbsolute(trimmed) ? resolve(trimmed) : (typeof cwd === 'string' && cwd !== '' ? resolve(cwd, trimmed) : trimmed);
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
  // ── 为什么这里**不许**用 process.cwd() 兜底（2026-11-28 第三次真机复测）────────
  // 现场：守卫装上了（诊断有「已按这条任务重装」），队员用**绝对路径** edit 冻结文件，
  // 仍然被放行。Lead 的探针复现了漏判条件：
  //   frozen=相对 + cwd=正确(D:\Desktop\临时)  => 拦截
  //   frozen=相对 + cwd=插件目录                => **放行（漏判）**
  // 根因两处：
  //   ① lib/runtime.js 读的是 agent.session.cwd，而官方会话目录在 agent.session.header.cwd
  //      （asar 内 dsh-working-directory/src/index.ts:105 的 projection init 就是 header.cwd ?? null），
  //      于是 cwd 恒为 undefined；
  //   ② 兜底 process.cwd() 得到的是**插件进程的目录**（D:\Desktop\插件\dsh-dispatch-agent-team），
  //      与会话目录（D:\Desktop\临时）无关 —— 一旦 host 进程 cwd 不是会话目录，相对冻结项就解错。
  // 所以：cwd 未知时，**相对冻结项不参与解析**（宁可漏拦也不解错到无关目录）；
  // 同时把「目标路径的尾部是否等于冻结项」作为 cwd 无关的兜底判据（见下）。
  const roots = frozen
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => {
      const t = item.trim();
      if (isAbsolute(t)) return resolve(t);
      // cwd 未知时返回 null：这个冻结项**不做绝对化**，只参与下面的「尾部匹配」。
      return typeof cwd === 'string' && cwd !== '' ? resolve(cwd, t) : null;
    });
  // cwd 无关的兜底：把冻结项按路径段切开，看目标路径的**结尾**是否逐段等于它。
  // 例：冻结项 .probe-tmp/verify3/locked.test.mjs，目标 D:\Desktop\临时\.probe-tmp\verify3\locked.test.mjs
  //     → 尾段逐段相等 ⇒ 命中。这一条不依赖任何 cwd，正是它兜住 cwd 丢失的场景。
  const tails = frozen
    .filter((item) => typeof item === 'string' && item.trim() !== '')
    .map((item) => item.trim().replace(/[\\/]+/gu, '/').split('/').filter((seg) => seg !== '' && seg !== '.'));
  for (const target of paths) {
    // ⚠️ 只有**本来就绝对**的路径才 resolve（2026-11-28 第七轮，P2 清理）。
    // 原来无条件 resolve(target)：相对路径会被解析到**插件进程目录**，
    // 与 ① 的绝对化比对（它用的是 cwd）基准不一致 —— 两个不同的基准之间做比较，
    // 结果既可能是漏判也可能是误拦，而且从外面完全看不出来。
    // 相对路径现在**只走 ② 的尾段比对**（那一条本来就不依赖任何 cwd）。
    const targetAbs = isAbsolute(target) ? resolve(target) : target;
    // ① 绝对化比对（cwd 可靠时最准）。**只对绝对目标做** ——
    //    拿绝对 root 去 relative() 一个相对目标，得到的是一个没有意义的偏移量，
    //    再拿它判「在不在目录下」就是在两个不同的坐标系里做减法。
    if (isAbsolute(targetAbs)) {
      for (const root of roots) {
        if (root === null) continue;
        if (targetAbs === root) return { frozen: root, path: target };
        const rel = relative(root, targetAbs);
        if (rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel)) {
          return { frozen: root, path: target };
        }
      }
    }
    // ② cwd 无关的尾段比对 —— 兜住「cwd 丢失 / 与进程 cwd 不一致」的场景。
    const targetSegs = targetAbs.replace(/[\\/]+/gu, '/').split('/').filter((seg) => seg !== '' && seg !== '.');
    for (const tail of tails) {
      if (tail.length === 0 || tail.length > targetSegs.length) continue;
      const head = targetSegs.slice(targetSegs.length - tail.length);
      if (head.every((seg, i) => seg === tail[i])) return { frozen: tail.join('/'), path: target };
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