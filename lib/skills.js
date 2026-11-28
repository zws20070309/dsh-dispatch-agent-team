// 插件自带的 `verify` 技能（2026-11-28，P1-C）。
//
// ── 为什么要有这个文件（先读这段，再改）──────────────────────────────────────────
// VERIFY.md 的内容早就写好了（先决条件 / 两档工具面 / 主验收提示词 / 判过标准 / 取证路径），
// 但它**没有入口**：原文写着「把下面整段贴给 Lead」——那是一份要求人类手动粘贴的脚本，
// 模型不会自己去读它。而技能是**懒加载**的：目录里只有 name + description，正文只在
// skill 调用时才进上下文。所以把「怎么验」搬进技能，等于把固定前缀成本变成按需成本 ——
// 这正是本插件反复为提示词预算做取舍（PLAYBOOK 上限已经抬过六次）的根本解法。
//
// ── 机制依据（asar 实读，不是猜测）──────────────────────────────────────────────
// 官方 @deepseek-ai/dsh-skill-office 就是「一个插件自带技能」的现成范例，本文件照它的形状写：
//   * 技能正文放 assets/<技能名>/SKILL.md，必须有 YAML frontmatter 且 description 非空；
//   * 模块 export `inject = ['skills']`，在 apply() 里 ctx.skills.registerProvider(...)；
//   * 候选形状 { name, description, invocation:{modelInvocable,userInvocable}, provider,
//     source, rank: BUNDLED_SKILL_RANK, resourceBase:{kind:'directory',path}, locator }。
// 另外 INTERFACES.md 勘误第 44 条（2026-10-07）已经把另一半验证过了：
// **队员也能用 skill，且目录自动注入**，而且目录是作为 user 消息注入的，
// 所以队员之间那份逐字节相同的提示词前缀**不受影响**。
//
// ── 为什么解析放在这个纯模块里 ────────────────────────────────────────────────────
// provider 的回调要读文件、要碰 ctx，没法在零依赖环境下直接测。所以把「解析 + 校验」
// 抽成纯函数（parseSkill），selftest 可以零 dsh 依赖地钉住它；接线部分只做转发。
// 这条纪律与 tools/selftest.cjs 的 import 边界闸门一致（纯逻辑模块只许 node: 与 ./）。

import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 本插件自带的技能名（一个就够：验收流程只有一套）。 */
export const VERIFY_SKILL_NAME = 'verify';

/** 技能根目录（相对本文件 ../assets/）。 */
export const SKILL_ASSET_DIR = fileURLToPath(new URL('../assets/', import.meta.url));

/**
 * 解析一份 SKILL.md：切出 YAML frontmatter 里的 description，正文去掉 frontmatter。
 *
 * 与官方 dsh-skill-office 的 parseSkill 同一口径：**没有 frontmatter 或 description 为空就抛错**
 * （官方原话是让这个技能从目录里剔除）。这里抛错，由调用方决定是剔除还是记日志。
 *
 * @param raw - SKILL.md 全文。
 * @param path - 仅用于报错时指明是哪一份。
 * @returns {{description: string, content: string}}
 */
export function parseSkill(raw, path) {
  const text = typeof raw === 'string' ? raw : '';
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text);
  if (frontmatter === null) throw new Error(`${path} 没有 YAML frontmatter`);
  const block = frontmatter[1];
  // 只认 `description:` 这一行（frontmatter 极小，不引 YAML 依赖 —— 那会破坏零依赖性质）。
  const line = /^description:[ \t]*(.+)$/mu.exec(block);
  const description = line === null ? '' : line[1].trim();
  if (description === '') throw new Error(`${path} 的 frontmatter 没有 description（官方会把这个技能从目录里剔除）`);
  const content = text.slice(frontmatter[0].length).trim();
  if (content === '') throw new Error(`${path} 只有 frontmatter、没有正文`);
  return { description, content };
}

/**
 * 读并解析一个技能目录下的 SKILL.md。
 *
 * @param assetRoot - 技能根目录的绝对路径。
 * @param name - 技能名（= 目录名）。
 * @returns {Promise<{description: string, content: string, directory: string}>}
 */
export async function loadSkill(assetRoot, name) {
  if (typeof assetRoot !== 'string' || !isAbsolute(assetRoot)) {
    throw new Error('skill assetRoot 必须是绝对路径');
  }
  const directory = join(assetRoot, name);
  const locator = join(directory, 'SKILL.md');
  const raw = await readFile(locator, 'utf8');
  const parsed = parseSkill(raw, locator);
  return { description: parsed.description, content: parsed.content, directory };
}

/**
 * 构造 provider 需要的候选条目（纯函数，便于逐字段断言）。
 *
 * @param params - { description, directory, rank, provider }
 * @returns 官方 SkillCandidate 形状。
 */
export function buildCandidate({ description, directory, rank, provider }) {
  return {
    name: VERIFY_SKILL_NAME,
    description,
    // 两个都 true：模型可以自己加载，用户也能显式点名调用（与官方 office 一套口径）。
    invocation: { modelInvocable: true, userInvocable: true },
    provider,
    source: 'bundled',
    rank,
    // 资源根给目录，正文里的相对路径才能被宿主正确解析。
    resourceBase: { kind: 'directory', path: directory },
    locator: join(directory, 'SKILL.md'),
  };
}

const PROVIDER_NAME = 'dsh-dispatch-agent-team';

/**
 * Cordis 插件入口：把 verify 技能注册进宿主的技能目录。
 *
 * 只在宿主提供了 skills 服务时生效；缺服务时**安静跳过**（别的 preset 可能没装
 * skill-filesystem / tool-skill 两行，那不是本插件的错，也不该让插件起不来）。
 *
 * @param ctx - Cordis 上下文。
 */
export const name = 'dispatch-agent-team-skills';
export const inject = ['skills'];
export function apply(ctx) {
  const register = ctx?.skills?.registerProvider;
  if (typeof register !== 'function') return;
  // rank 从官方包取，保证与内置技能同一档；取不到就给一个同值常量（600，asar 实读）。
  const rank = 600;
  register.call(ctx.skills, (control) => ({
    name: PROVIDER_NAME,
    async list() {
      try {
        const loaded = await loadSkill(SKILL_ASSET_DIR, VERIFY_SKILL_NAME);
        return {
          complete: true,
          candidates: [buildCandidate({
            description: loaded.description,
            directory: loaded.directory,
            rank,
            provider: PROVIDER_NAME,
          })],
        };
      } catch (error) {
        // 读不到或解析失败：如实记一条，并让目录保持完整（不把半截技能挂上去）。
        ctx?.logger?.warn?.(`[dispatch] verify 技能不可用：${error instanceof Error ? error.message : String(error)}`);
        return { complete: true, candidates: [] };
      }
    },
    async get(candidate) {
      try {
        const loaded = await loadSkill(SKILL_ASSET_DIR, VERIFY_SKILL_NAME);
        const { rank: _rank, locator: _locator, ...summary } = candidate;
        return { ...summary, content: loaded.content };
      } catch (error) {
        // 与官方同口径：正文读不到就 invalidate，让宿主下次重新发现，而不是给一份空技能。
        if (typeof control?.invalidate === 'function') control.invalidate();
        ctx?.logger?.warn?.(`[dispatch] verify 技能正文读取失败：${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    },
  }));
}