// 调度模式智能体团队 —— 宿主入口（host plane）
//
// 这个文件只做四件事，所有状态与逻辑都在 lib/runtime.js：
//   1. 注册 `POST /zws-dispatch-agent-team/api`（配置页的唯一数据通道）；
//   2. 启动时预热配置（peekConfig 是 agent/request 热路径，必须已有值）、
//      给已存在的队员补装覆盖、订阅 agent/created；
//   3. 插件卸载时整体回卷 agent 作用域上的注册；
//   4. 提供 `name` / `inject` / `apply` 三个导出（官方 0.1.7 包用命名导出，
//      dsh-experimental-tool-agent-team/lib/index.js:557 `export { Config, apply, inject, name }`）。
//
// HTTP 路由的写法照本 profile 里**跑通的**先例（某个第三方插件）：
//   <DSH 主目录>/profiles/desktop/node_modules/<某个第三方插件>/lib/index.js
//   * inject 里声明 webServer（:17），ctx.webServer.register 放在 ctx.effect 里（:1349-1352、:1422）
//   * POST-only + `x-dsh-plugin` 自定义头作为 CSRF 主闸（:1366-1375）+ Origin 同源兜底（:1376-1391）
//   * 1 MiB 请求体上限（:1347 的 MAX_BODY 判据）
//   * 所有业务失败都走 HTTP 200 + {ok:false,error}（:1420 的 `{ ok: false, error: '未知操作: ' + op }`、:1427 的 catch 支）
// 服务名与签名证据：`webServer.register(route): () => void`（重复 (kind,path) 抛错）——
// dsh-host-webserver/lib/types/index.d.ts:34-38(WebRoute)/:85-90(register)（本机为 0.1.5 的类型声明，
// 但真实运行行为已由 INTERFACES §7.5 实测 + mcp-manager 真机跑通双重确认；桌面端现为 0.2.0-rc.1）。
//
// 注意：**不 inject agentTeams**。官方 agent-team-profile 是可选 bundle，硬依赖会让整个插件
// （含配置页）一起挂掉；runtime.js 一律用 ctx.get('agentTeams') 惰性取用并降级。

import { ROLES, CONFIG_VERSION, AUTO_WAKE_MODES, defaultConfig, ROLE_IDS, TEAMMATE_PRESET_IDS, recommendedRoleConfig, RECOMMENDATION_RULE } from './roster.js';
import { KEEPALIVE_MODES, MAX_INTERVAL_SECONDS, MIN_INTERVAL_SECONDS, ROUTE_FAMILIES, DEFAULT_FAMILY } from './cache.js';
import * as runtime from './runtime.js';
import { createStatusPump } from './status-pump.js';
import { healManagedBlock } from './self-heal.js';
import { detectOpsComponents } from './ops-adapter.js';
import { errorText } from './text-clip.js';
// 注意：故意**不** import lib/preset.js：控制面（/team 与开关工具）由 preset 子树自己注册，
// 宿主平面一旦也注册一次就会落进**全局层**，那等于让每一个 preset 都能调 /team（2026-09-28 修掉的越界）。

/** Cordis 插件名。 */
export const name = '@zws/dsh-dispatch-agent-team';

/**
 * 需要宿主先就绪的服务。
 * **刻意只有 webServer**：desktop/web profile 必有它，而配置页路由必须可靠注册。
 * 除它以外的依赖一律走 ctx.get(...) 惰性取用并降级（runtime.js 的 pick()）：
 *   * `settings`（定位 DSH 主目录，dsh-settings/lib/index.js:330 服务名 "settings"）——缺了就退回 DSH_HOME / ~/.dsh；
 *   * `agentTeams`（官方可选 bundle）、`llm`、`agents` —— 全部可选，缺了只降级不崩。
 * 把可选依赖写进 inject 会让「那一行被禁用 = 我们整个插件（含团队能力与配置页）都不 apply」，与降级设计冲突。
 */
export const inject = ['webServer'];

/** 配置页与 host 半约定的 CSRF 门头值（client 半必须带同一个值）。 */
const PLUGIN_GATE = 'zws-dispatch-agent-team';
/** 路由路径（精确匹配）。 */
const API_PATH = '/zws-dispatch-agent-team/api';
/** 请求体上限：这个 API 没有合法的巨大负载，无上限缓冲等于给本地攻击者一个内存放大面。 */
const MAX_BODY = 1024 * 1024;

/** 日志：优先用 Cordis 的 ctx.logger，缺失时退回 console（绝不静默）。 */
function warn(ctx, message) {
  try {
    if (ctx?.logger !== undefined && typeof ctx.logger.warn === 'function') {
      ctx.logger.warn(`[${name}] ${message}`);
      return;
    }
  } catch {
    /* logger 本身不可用时退回 console */
  }
  console.warn(`[${name}] ${message}`);
}

/**
 * 把请求体读成字符串，超过上限立即拒绝。
 *
 * 必须**按字节**收、最后一次性解码：以前逐块 `String(chunk)` 是每个 Buffer 各自做一次
 * utf8 解码，一个多字节字符被分块切开时两块都会解出替换符（U+FFFD），中文描述会被静默改写。
 * 上限也按字节算，`text.length` 数的是字符，一个 1 MiB 的 UTF-8 请求体可能只算 300 KB 字符。
 *
 * ── 超限后的处置（2026-12-04 三轮真机探针实测，不是推测）───────────────────────
 * 探针：`.probe-tmp/probe-readbody-adversarial.mjs`（chunked 2 MB）与
 * `.probe-tmp/probe-413-delivery.mjs`（三种策略对照），都是真 http server + 真 keep-alive agent。
 *
 * 实测否掉的两条**原先的错误认识**：
 *   * 「剩余字节会被当成下一个请求读走」**不成立**。原先只 reject，后续两个正常请求都完整正确：
 *     Node 的 http parser 按 framing 自己排空，而本函数的 data 监听器一直挂着、流始终 flowing，
 *     超限之后每个 chunk 仍进这个监听器（只是被 `settled` 丢掉）。不是连接污染，是假警报。
 *   * 「超限就 req.destroy() 最安全」**是错的**。实测 destroy 与 flush 是竞态的：响应还没写完
 *     socket 就没了，客户端拿到的是 ECONNRESET，那个 413 **根本观测不到**（策略 A 与 B 都是这样，
 *     B 里把 destroy 挪到 res.end 回调同样没过）。等于把一个错的状态码换成了一个看不见的状态码。
 *
 * 最终处置（策略 C，唯一实测能让客户端看到 413 的）：
 *   * 这里**不 destroy**，只置 settled 停止累积（内存有界：后续 chunk 直接丢）；
 *   * 由调用方回 413 并带 `Connection: close`，让 Node 在响应写完后自己关连接；
 *   * 实测：超限请求拿到 `413 {ok:false,error:"请求体过大"}`，其后同一 agent 的正常请求仍 200。
 * 为什么不是 `req.resume()` 排空：那等于替攻击者把剩下的字节全部读完（白耗带宽），
 * `Connection: close` 直接关掉才是止损。
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    // 只置 settled、不 destroy（理由见上方「超限后的处置」实测：destroy 会让 413 观测不到）。
    // 置位之后每个后续 chunk 都进同一个监听器并被丢弃 —— 内存有界，且不需要额外摘监听器。
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buffer.length;
      if (size > MAX_BODY) {
        // 错误对象带**实际字节数**与上限：上层要把它们写进文案。
        // 只写「请求体过大」等于让调用方自己猜是大了一点还是大了一百倍 —— 那正是对方
        // lib/route.js:150-157 的教训（超长文案必须点明长度与唯一出路，否则会错误归因）。
        const error = new Error('request body too large');
        error.status = 413;
        error.code = 'body-too-large';
        error.receivedBytes = size;
        error.limitBytes = MAX_BODY;
        fail(error);
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

/**
 * 写一个 JSON 响应。
 *
 * 容错是必需的：连接可能已经被对端关掉（客户端取消、超时、或 `Connection: close` 之后的
 * 复用尝试），此时 `writeHead`/`end` 会抛 `ERR_STREAM_DESTROYED`。那个异常若冒到
 * handleApi 最外层，会把一条**注定发不出去**的响应变成一条误导性的错误日志。
 * 同理，重复响应（headersSent）也不许再写第二次。
 * @param res - node ServerResponse。
 * @param status - HTTP 状态码。
 * @param payload - 要被 JSON.stringify 的值。
 * @param extraHeaders - 额外响应头（例如 413 分支的 `{ connection: 'close' }`）。
 */
function respond(res, status, payload, extraHeaders) {
  if (res === null || res === undefined) return;
  try {
    if (res.headersSent === true || res.writableEnded === true || res.destroyed === true) return;
    res.writeHead(status, {
      'content-type': 'application/json',
      ...(extraHeaders !== null && typeof extraHeaders === 'object' ? extraHeaders : {}),
    });
    res.end(JSON.stringify(payload));
  } catch {
    /* socket 已被销毁 / 响应已发出：不再抛，见上方注释 */
  }
}

/**
 * 可读的错误文本 —— 统一走 lib/text-clip.js 的 errorText。
 *
 * 旧写法 `String(error.message ?? error)` 在「抛的是结构化对象」时渲染成
 * **`[object Object]`**（官方 TeamError 就带稳定 code、未必带可读 message），
 * 而 `String(Object.create(null))` 还会**再抛一次**，把报错点打挂。
 * errorText 逐条覆盖这些形状且永不抛（见它的注释与 selftest 闸门）。
 */
function messageOf(error) {
  return errorText(error);
}

/**
 * `set` 的 `cache` 入参校验：**不猜**。
 *
 * 形状（全部可选，缺省 = 不动）：
 *   `{ keepalive: { routes: { '<provider>/<model>' | '<provider>' | '<族id>': {mode, intervalSeconds} } } }`
 *
 * 为什么要自己校验一遍：`sanitizeConfig` 的语义是「坏字段丢掉 + 记 log」（永不拒绝），
 * 而配置页需要**明确的失败原因**——用户填了 `mode: 'always'` 时必须看到「只能是 auto/on/off」，
 * 而不是保存成功、字段静默消失。
 *
 * @param raw - payload.args.cache。
 * @returns {ok:true, cache: object|undefined} 或 {ok:false, error}。
 */
function validateCache(raw) {
  if (raw === undefined || raw === null) return { ok: true, cache: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'cache 必须是一个对象' };
  const keepalive = raw.keepalive;
  if (keepalive === undefined || keepalive === null) return { ok: true, cache: { keepalive: { routes: {} } } };
  if (typeof keepalive !== 'object' || Array.isArray(keepalive)) return { ok: false, error: 'cache.keepalive 必须是一个对象' };
  const routes = keepalive.routes;
  if (routes === undefined || routes === null) return { ok: true, cache: { keepalive: { routes: {} } } };
  if (typeof routes !== 'object' || Array.isArray(routes)) return { ok: false, error: 'cache.keepalive.routes 必须是一个对象' };
  const clean = {};
  for (const [key, value] of Object.entries(routes)) {
    const trimmed = String(key).trim();
    if (trimmed === '') return { ok: false, error: 'cache.keepalive.routes 的键不能是空串' };
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: `cache.keepalive.routes["${trimmed}"] 必须是对象（如 {mode:"auto", intervalSeconds:210}）` };
    }
    const entry = {};
    if (value.mode !== undefined && value.mode !== null && value.mode !== '') {
      if (typeof value.mode !== 'string' || !KEEPALIVE_MODES.includes(value.mode)) {
        return { ok: false, error: `cache.keepalive.routes["${trimmed}"].mode 只能是 ${KEEPALIVE_MODES.join(' / ')}` };
      }
      entry.mode = value.mode;
    }
    if (value.intervalSeconds !== undefined && value.intervalSeconds !== null && value.intervalSeconds !== '') {
      const interval = Number(value.intervalSeconds);
      if (!Number.isFinite(interval) || interval < MIN_INTERVAL_SECONDS || interval > MAX_INTERVAL_SECONDS) {
        return { ok: false, error: `cache.keepalive.routes["${trimmed}"].intervalSeconds 必须在 ${MIN_INTERVAL_SECONDS}~${MAX_INTERVAL_SECONDS} 秒之间` };
      }
      entry.intervalSeconds = Math.round(interval);
    }
    if (Object.keys(entry).length === 0) return { ok: false, error: `cache.keepalive.routes["${trimmed}"] 里没有任何有效字段（mode / intervalSeconds）` };
    clean[trimmed] = entry;
  }
  return { ok: true, cache: { keepalive: { routes: clean } } };
}

/**
 * `set` 的 `autoWake` 入参校验：**不猜**。
 *
 * 形状：`'always' | 'offer' | 'off'`。缺省 = 不动（合并语义，见 :515 的注释）。
 *
 * 为什么要单独校验而不是交给 sanitizeConfig：后者的语义是「丢掉坏值 + 记 log」，
 * 而配置页需要**明确的失败原因** —— 用户选了不认识的值时必须当场看到可选值，
 * 而不是保存"成功"、设置静默回到默认（与 validateCache 同一条理由）。
 *
 * @param raw - payload.args.autoWake。
 * @returns {ok:true, autoWake: string|undefined} 或 {ok:false, error}。
 */
function validateAutoWake(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, autoWake: undefined };
  if (typeof raw !== 'string' || !AUTO_WAKE_MODES.includes(raw)) {
    return { ok: false, error: `autoWake 只能是 ${AUTO_WAKE_MODES.join(' / ')}` };
  }
  return { ok: true, autoWake: raw };
}

/**
 * `set` 的入参校验：**不猜**。
 * provider/model 必须成对；未知角色 id 直接拒绝（否则客户端的数据会被静默丢掉）。
 * @param raw - payload.args.roles。
 * @returns 合法返回 {ok:true, roles}，否则 {ok:false, error}。
 */
function validateRoles(raw) {
  if (raw === undefined || raw === null) return { ok: true, roles: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'roles 必须是一个对象' };
  const roles = {};
  for (const [roleId, entry] of Object.entries(raw)) {
    if (!ROLE_IDS.includes(roleId)) return { ok: false, error: `未知角色 id: ${roleId}` };
    if (entry === null || entry === undefined) continue;
    if (typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, error: `角色 ${roleId} 的配置必须是一个对象` };
    const hasProvider = typeof entry.provider === 'string' && entry.provider.trim() !== '';
    const hasModel = typeof entry.model === 'string' && entry.model.trim() !== '';
    if (hasProvider !== hasModel) {
      return { ok: false, error: `角色 ${roleId} 的 provider 与 model 必须成对给出（只给一半会猜错路由，所以直接拒绝）` };
    }
    const clean = {};
    if (hasProvider && hasModel) {
      clean.provider = entry.provider.trim();
      clean.model = entry.model.trim();
      if (typeof entry.reasoningEffort === 'string' && entry.reasoningEffort !== '') clean.reasoningEffort = entry.reasoningEffort;
    } else if (!hasProvider && !hasModel) {
      if (entry.reasoningEffort !== undefined && entry.reasoningEffort !== null && entry.reasoningEffort !== '') {
        return { ok: false, error: `角色 ${roleId} 只给了 reasoningEffort 却没给 provider/model` };
      }
      // 只给空对象 = 该角色跟随 Lead；但**只配了预设**也算有内容，见下面 preset 分支。
    }
    // 队员的 agent 预设：空串/缺省 = 跟随 Lead（不落这个键）；白名单外**直接拒绝**。
    // 这里比 sanitizeConfig 严格是故意的：这条路径的输入是客户端刚提交的表单，
    // 静默丢掉会让用户看到「保存成功」但预设没生效；读盘那条路径才是容错丢字段。
    const preset = entry.preset;
    if (preset !== undefined && preset !== null && preset !== '') {
      if (typeof preset !== 'string' || !TEAMMATE_PRESET_IDS.includes(preset.trim())) {
        return { ok: false, error: `角色 ${roleId} 的 preset "${String(preset)}" 不在可选清单（${TEAMMATE_PRESET_IDS.join(' / ')}）` };
      }
      clean.preset = preset.trim();
    }
    // 批量调用档：表单路径与 preset 同一套纪律 —— 非法值**直接拒绝**，不静默丢。
    // `true` 与不写等价（默认就是开），所以归一成「不落键」，配置文件里只留真关掉的角色。
    if (entry.batch !== undefined && entry.batch !== null) {
      if (typeof entry.batch !== 'boolean') {
        return { ok: false, error: `角色 ${roleId} 的 batch 必须是布尔值（true = 开批量调用，false = 关）` };
      }
      if (entry.batch === false) clean.batch = false;
    }
    if (Object.keys(clean).length > 0) roles[roleId] = clean;
  }
  return { ok: true, roles };
}

/**
 * 取官方 connection 服务（Web 路由准入闸，2026-11-30 安全披露的修复）。
 *
 * 刻意不写进 inject：本插件的 inject 只有 webServer，多一项会让
 * 「那一行被禁用 = 整个插件（含配置页与团队能力）都不 apply」。
 * 官方在 desktop/web profile 里由 @deepseek-ai/dsh-client-connection 提供
 * （服务名逐字 "connection"）。拿不到就返回 undefined，调用方降级并留痕。
 *
 * @param ctx - 宿主 ctx。
 * @returns {{requestRejection?: Function, admit?: Function} | undefined}
 */
function pickConnection(ctx) {
  if (ctx === undefined || ctx === null || typeof ctx.get !== 'function') return undefined;
  let service;
  try {
    service = ctx.get('connection');
  } catch {
    return undefined;
  }
  if (service === undefined || service === null) return undefined;
  if (typeof service.requestRejection !== 'function' && typeof service.admit !== 'function') return undefined;
  return service;
}

/**
 * 宿主 WebServer 是否在 **dispatch 之前**做准入。
 *
 * 为什么必须有这个判据（2026-12-14 真机第二次 P0）：
 *   * 0.3.0-rc.1 的 WebServerService 有 `authorize(request, auth)`
 *     （dsh-host-webserver/lib/index.js:656），由 `:501 this.authorize(request, responder.auth)`
 *     在**调用 handler 之前**执行；`auth` 缺省就是 `'required'`（同文件 `:654`），
 *     我们又把 route.auth 明确写成 'required'（lib/index.js 路由声明处）——
 *     于是请求能进 handler，就说明它已经过了官方准入。
 *     官方 dsh-host-open-in-app 的路由 handler 因此不再自己调 connection
 *     （该包 index.js:1147 原话 "WebServer admits requests before dispatch"）。
 *   * 0.2.2-rc.5 的 webServer 没有这层（该文件 authorize / admission 零命中），
 *     handler 里调 connection.requestRejection 是**唯一**一道。
 *
 * 判据用 `typeof webServer.authorize === 'function'`：两代都有 webServer 服务，
 * 但只有 0.3 的那个带 authorize 方法。不用版本号猜到不了的分支（版本可能被本地改）。
 *
 * @param ctx - 宿主 ctx（webServer 在我们 inject 里，取值安全）。
 * @returns {boolean} true = 宿主已挡过，handler 不必再自查。
 */
function webServerAdmitsBeforeDispatch(ctx) {
  let web;
  try {
    web = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined;
  } catch {
    return false;
  }
  return web !== undefined && web !== null && typeof web.authorize === 'function';
}

/**
 * 用宿主**当下真正提供的**准入 API 判一次请求，返回拒绝状态码或 undefined。
 *
 * 为什么不能直接写 `connection.requestRejection(req)`（2026-12-14 真机 P0）：
 *   * 0.2.2-rc.5 的 dsh-client-connection/lib/index.js:737-740 里，
 *     `requestRejection(request)` 的实现就是 `admit(request)` 后取 `rejection` —— 它只是**糖**；
 *   * 0.3.0-rc.1 **删掉了这层糖**，同一个服务只剩 `admit(request)`（同文件 :419）。
 *     全 asar 搜 `requestRejection` 命中 0 次。
 * 于是旧写法在 0.3 上「取得到服务、调不到方法」，抛 TypeError，配置页整页 500
 * （用户看到「官方准入校验失败：connection.requestRejection is not a function」）。
 *
 * `admit` 是两代都在的稳定面，语义一致：返回 `{ rejection: 状态码 }` 表示拒绝，
 * 返回 `{ peer }` 表示放行（0.2 同款 :742-750）。所以优先用旧糖（老宿主），
 * 没有就走 `admit`；两个都没有就**抛** —— 调用点按 500 拒绝，
 * 绝不因为判不出来就放行。
 *
 * @param connection - pickConnection 取到的服务。
 * @param request - node IncomingMessage（admit 只读 headers / signal / socket）。
 * @returns {number|undefined} 拒绝状态码；undefined = 放行。
 */
export function admissionRejection(connection, request) {
  if (typeof connection.requestRejection === 'function') return connection.requestRejection(request);
  if (typeof connection.admit === 'function') {
    const admission = connection.admit(request);
    if (admission !== null && typeof admission === 'object' && 'rejection' in admission) return admission.rejection;
    return undefined;
  }
  throw new Error('connection 服务既没有 requestRejection 也没有 admit（宿主准入 API 不认识，拒绝放行）');
}

/**
 * 乐观并发的**唯一**判据：客户端带上它读到的磁盘指纹，与当前磁盘比对。
 *
 * 为什么抽成函数而不是在 set / reset 各写一遍（2026-12-04）：`reset` 原先漏了这道闸门，
 * 它把磁盘整份覆盖成 `defaultConfig()` —— 比普通保存更容易抹掉别的会话刚存的角色配置。
 * 两份实现必然漂移（一份改了另一份忘），所以抽成单一入口。
 *
 * 语义（刻意保持向后兼容）：**不传 revision 的调用方不被挡**（旧客户端 / 本地脚本）。
 * 传了就必须对上，对不上返回带 `conflict:true` 与最新 `revision` 的响应体，让客户端重载。
 *
 * @param ctx - 宿主 ctx。
 * @param args - 请求里的 args。
 * @returns {Promise<object|undefined>} 冲突时的响应体；无冲突（或没带 revision）时 undefined。
 */
async function revisionConflict(ctx, args) {
  const expected = typeof args?.revision === 'string' ? args.revision : undefined;
  if (expected === undefined) return undefined;
  await runtime.loadConfig(ctx);
  const actual = runtime.peekRevision();
  if (actual === expected) return undefined;
  // 决策点：并发冲突是「为什么这次保存没生效」的直接答案，必须留在台账里（不只是返回给前端）。
  try {
    runtime.recordAudit('config-conflict', { expected, actual });
  } catch { /* 台账是旁路，绝不影响主流程 */ }
  return {
    ok: false,
    conflict: true,
    revision: actual,
    error: '磁盘上的配置在这期间被改过，本次操作已取消',
  };
}

/**
 * 处理一次 API 调用。所有失败都返回 HTTP 200 + {ok:false,error}（不把 HTTP 当错误通道）。
 * @param ctx - 宿主 ctx。
 * @param req - node IncomingMessage。
 * @param res - node ServerResponse。
 */
async function handleApi(ctx, req, res) {
  const header = (headerName) => {
    const value = req.headers?.[headerName];
    return Array.isArray(value) ? value[0] ?? '' : value ?? '';
  };

  // 官方准入闸（2026-11-30，awesome-dsh-plugin 维护者的安全披露）。
  // 披露原文：检测到 webServer.register 路由未调用 DSH 的 connection.requestRejection /
  // connection.admit，且 engines.dsh 未限定 >=0.2.3。
  //
  // ⚠️ 2026-12-14 真机 P0 修正：这条 API 在 0.3.0-rc.1 **已经不存在了**。
  //   * 0.2.2-rc.5：connection.requestRejection(request) 只是 admit() 的语法糖
  //     （dsh-client-connection/lib/index.js:737-740 = admit 后取 rejection）；
  //   * 0.3.0-rc.1：糖被删掉，同一服务只剩 admit(request)（同文件 :419）；全 asar 搜
  //     requestRejection 命中 0 次。
  //   旧写法在 0.3 上「取得到服务、调不到方法」，抛 TypeError，配置页整页 500
  //   （用户看到「官方准入校验失败：connection.requestRejection is not a function」）。
  //   现在统一走 admissionRejection()：优先旧糖、没有就用 admit，两个都没有就抛
  //   （调用点按 500 拒绝，绝不静默放行）。
  //
  // 0.3 还有一层：WebServer 在 dispatch 前已按 route.auth 统一准入
  // （dsh-host-webserver/lib/index.js:501 的 this.authorize(request, responder.auth)），
  // 官方插件 dsh-host-open-in-app 的路由 handler 里因此**不再自己调 connection**
  // （该包 index.js 第 1147 行原话 "WebServer admits requests before dispatch"）。
  // 0.2 的 webServer 没有这一层（该文件 authorize / admission 零命中），所以下面
  // 这段自查在 0.2 上是唯一的一道 —— 两代都保留。
  //
  // 这道闸补的是我们原来两道闸盖不住的两类：Host/Origin 栅栏挡 DNS rebinding；
  // 浏览器登录凭证挡本机其它进程直接打这个端口。自定义头只挡跨站。
  //
  // 用 ctx.get 而不是 inject：本插件 inject 只有 webServer（见文件头 :37-45），
  // 把 connection 写进 inject 会让那一行被禁用时整个插件不 apply。connection 在
  // desktop/web profile 由 @deepseek-ai/dsh-client-connection 提供（服务名逐字
  // "connection"，其 host 半 super(ctx, "connection")），旧宿主可能没有 ——
  // 缺了降级到原有两道闸并记诊断，不静默。
  const connection = pickConnection(ctx);
  const preAdmitted = webServerAdmitsBeforeDispatch(ctx);
  if (connection === undefined) {
    // 降级：仍走下面的自定义头 + Origin 两道闸，但要留痕（页面/日志看得到）。
    try {
      const logger = typeof ctx.get === 'function' ? ctx.get('logger') : undefined;
      if (logger !== undefined && typeof logger.warn === 'function') {
        logger.warn('[dispatch-agent-team] 未取到官方 connection 服务：本路由只有自定义头与 Origin 两道闸，缺官方 Host/Origin 与浏览器凭证校验');
      }
    } catch {
      /* 记日志失败不影响请求 */
    }
  } else if (preAdmitted) {
    // 0.3：宿主已在 dispatch 前完成准入，这里**不再**调 connection（见 webServerAdmitsBeforeDispatch 注释）。
    //
    // ⚠️ 不只是"多余"，而是**会炸**：HostConnectionService 的 `authentication` 字段名恰好等于
    // 服务名 "connection.authentication"。cordis 的 traceable 代理由 service 包装后，
    // createTraceable 的 get 陷阱（cordis/lib/index.js 第 136 行）看到
    // `useSite.reflect.props["connection.<prop>"]` 存在，就把属性访问**转成服务访问**：
    //   `this.authentication` → `ctx["connection.authentication"]` → locate() 失败
    //   → 抛 `cannot get property "connection.authentication" without inject`
    // 而我们的 fiber 只 inject webServer（刻意的，见文件头），locate 必然失败。
    // 症状就是 2026-12-14 用户第二次截图：整页 500「官方准入校验失败：cannot get property ...」。
    // 结论：0.3 上**不能**从插件侧调 connection.admit —— 官方也是这么设计的。
  } else {
    let rejection;
    try {
      rejection = admissionRejection(connection, req);
    } catch (error) {
      // 服务在但调用抛错：按最严处理，绝不因为判不出来就放行。
      respond(res, 500, { ok: false, error: '官方准入校验失败：' + messageOf(error) });
      return;
    }
    if (rejection !== undefined && rejection !== null) {
      // rejection 是状态码（官方约定）。响应体不写细节，避免向未授权调用方暴露内部状态。
      respond(res, typeof rejection === 'number' ? rejection : 403, { ok: false, error: 'rejected' });
      return;
    }
  }

  if (String(req.method || 'POST').toUpperCase() !== 'POST') {
    respond(res, 405, { ok: false, error: 'method not allowed' });
    return;
  }
  // CSRF 主闸：浏览器跨站请求无法在不触发 CORS 预检的前提下带上自定义头，而本路由不应答预检。
  if (header('x-dsh-plugin') !== PLUGIN_GATE) {
    respond(res, 403, { ok: false, error: 'missing plugin gate header' });
    return;
  }
  // 纵深防御：Origin 存在时必须与 Host 同源或本机回环。
  const origin = header('origin');
  if (origin !== '') {
    let sameOrigin = false;
    try {
      const url = new URL(origin);
      const hostHeader = header('host');
      sameOrigin = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(url.hostname) || url.host === hostHeader;
    } catch {
      /* Origin 不可解析 → 按不同源拒绝 */
    }
    if (!sameOrigin) {
      respond(res, 403, { ok: false, error: 'cross-origin request rejected' });
      return;
    }
  }

  let payload = {};
  try {
    payload = JSON.parse((await readBody(req)) || '{}');
  } catch (error) {
    // 超限：回 413 + Connection: close（原先回 200，客户端拿不到「这次没说成」的状态码）。
    // 实测见 readBody 的注释：立刻 destroy 会让 413 观测不到，所以是「回完 413 让 Node 自己关连接」。
    if (error?.code === 'body-too-large' || messageOf(error).includes('body too large')) {
      // 文案三件套：**实际多大 / 上限多大 / 该怎么办**。缺任何一件，调用方都只能靠猜
      // （「过大」既可能是多了 2 字节，也可能是把整张图塞了进来 —— 处置方式完全不同）。
      const received = Number.isFinite(error?.receivedBytes) ? error.receivedBytes : null;
      const limit = Number.isFinite(error?.limitBytes) ? error.limitBytes : MAX_BODY;
      const detail = received === null
        ? `请求体超过上限 ${limit} 字节`
        : `请求体 ${received} 字节，超过上限 ${limit} 字节（多出 ${received - limit}）`;
      respond(res, 413, {
        ok: false,
        error: `${detail}。本接口只收配置类小负载：请拆小块发送；图片走 "team-send-images" 的 images 字段，不要塞进普通文本 op。`,
        limitBytes: limit,
        ...(received === null ? {} : { receivedBytes: received }),
      }, { connection: 'close' });
      return;
    }
    respond(res, 200, { ok: false, error: `请求体不是合法 JSON：${messageOf(error)}` });
    return;
  }

  const op = typeof payload?.op === 'string' ? payload.op : '';
  const args = payload?.args !== undefined && payload.args !== null && typeof payload.args === 'object' ? payload.args : {};
  try {
    switch (op) {
      case 'get': {
        await runtime.loadConfig(ctx);
        const configPath = await runtime.getConfigPath(ctx);
        // 可选队员预设：白名单 id 乘 注册表现状（宿主现读，页面只拿事实）。
        // 与 list-models 同一类「页面打开时现查」的数据，所以放在 get 里一起回，省一次往返。
        const agentPresets = await runtime.listTeammatePresets(ctx);
        respond(res, 200, {
          ok: true,
          config: runtime.peekConfig(),
          roles: ROLES,
          path: configPath,
          /** 磁盘版本指纹：客户端保存时带回来，用来发现「另一个会话刚改过」。 */
          revision: runtime.peekRevision(),
          /** 故障通道：非空才由页面渲染成告警。 */
          diagnostics: runtime.diagnostics(),
          /** 信息通道：DSH 主目录 / 配置文件路径 / 控制面注册结果，页面用中性样式展示。 */
          notes: runtime.notes(),
          /** 缓存保活：策略 + 统计（面板显示「这条线路到底省没省」）。 */
          cache: runtime.keepaliveStats(),
          /**
           * 保活的线路默认表（面板在没有活动会话时也要能显示「哪些线路默认开/关、为什么」）。
           * 顺序即匹配优先级；`match` 是正则，不下发（客户端只用 id/mode/ttl/why）。
           */
          cacheFamilies: [...ROUTE_FAMILIES, DEFAULT_FAMILY].map((family) => ({
            id: family.id,
            mode: family.mode,
            ttlSeconds: family.ttlSeconds,
            why: family.why,
          })),
          /** 最近的结构化汇报（队员 report_result 的产物）+ 被上限挤掉的条数。 */
          reports: runtime.recentReports(),
          /** 可选队员预设：{presets:[{id,name,available,reason,detail?}],notes:[]}。 */
          agentPresets,
          /**
           * 「推荐」按钮的取值（lib/roster.js 是唯一真值，页面不自己写一份）。
           * 每条 = {roleId, preset, batch}；规则文本随包，用户不用翻源码就知道为什么这么分。
           */
          recommendations: ROLE_IDS.flatMap((roleId) => {
            // 走 roster 的取值函数而不是直接查表：将来加角色忘了配推荐时，这里只是「这个角色
            // 没有推荐」（按钮跳过它），而不是 get 抛错 = 整页打不开。
            const rec = recommendedRoleConfig(roleId);
            return rec === undefined ? [] : [{ roleId, preset: rec.preset, batch: rec.batch }];
          }),
          recommendationRule: RECOMMENDATION_RULE,
          /** 会话级团队开关记忆：宿主重启后哪几个会话会被自动恢复（见 lib/resume.js）。 */
          sessions: runtime.sessionMemory(),
        });
        return;
      }
      case 'list-models': {
        const catalog = await runtime.listModelCatalog(ctx);
        respond(res, 200, { ok: true, groups: catalog.groups, failures: catalog.failures });
        return;
      }
      case 'set': {
        const checked = validateRoles(args.roles);
        if (checked.ok !== true) {
          respond(res, 200, { ok: false, error: checked.error });
          return;
        }
        const cacheChecked = validateCache(args.cache);
        if (cacheChecked.ok !== true) {
          respond(res, 200, { ok: false, error: cacheChecked.error });
          return;
        }
        const awChecked = validateAutoWake(args.autoWake);
        if (awChecked.ok !== true) {
          respond(res, 200, { ok: false, error: awChecked.error });
          return;
        }
        // 乐观并发：客户端带上它读到的磁盘指纹。比对不一致 → 拒绝，而不是静默覆盖别人的改动。
        const conflict = await revisionConflict(ctx, args);
        if (conflict !== undefined) {
          respond(res, 200, conflict);
          return;
        }
        // 合并语义：本次请求没带的字段**保持不变**（只改保活设置时不该把角色配置清空，反之亦然）。
        const current = runtime.peekConfig();
        const saved = await runtime.saveConfig(ctx, {
          version: CONFIG_VERSION,
          roles: args.roles === undefined ? (current?.roles ?? {}) : checked.roles,
          cache: cacheChecked.cache === undefined ? current?.cache : cacheChecked.cache,
          // 自动唤醒档（2026-12-07 第九轮，用户要「设置一下优先让 Lead 唤醒」）：
          // 没带就保持原值 —— 与上面两行同一条合并语义。
          autoWake: awChecked.autoWake === undefined ? current?.autoWake : awChecked.autoWake,
        });
        if (saved.ok !== true) {
          respond(res, 200, { ok: false, error: saved.error });
          return;
        }
        respond(res, 200, {
          ok: true,
          config: saved.config,
          revision: runtime.peekRevision(),
          diagnostics: saved.diagnostics ?? [],
        });
        return;
      }
      case 'reset': {
        // ⚠️ 2026-12-04 修：原先这里**没有任何版本校验**，直接把磁盘整份覆盖成 defaultConfig()。
        // 而 peekRevision 那段注释写得很清楚：「两个会话同时改就是静默 last-write-wins —— 后保存
        // 的一方把前一方刚加的配置整段抹掉，而且双方都看到『已保存』」。set 守了，reset 漏了，
        // 于是「恢复默认」比普通保存更容易抹掉别人刚存的 12 个角色配置。
        // 现在与 set 共用同一道判据；不带 revision 的旧调用方保持原语义（不被挡住）。
        const conflict = await revisionConflict(ctx, args);
        if (conflict !== undefined) {
          respond(res, 200, conflict);
          return;
        }
        const saved = await runtime.saveConfig(ctx, defaultConfig());
        if (saved.ok !== true) {
          respond(res, 200, { ok: false, error: saved.error });
          return;
        }
        respond(res, 200, { ok: true, config: saved.config, revision: runtime.peekRevision() });
        return;
      }
      // 工作区画布：团队图（成员/统计/承接关系/汇总）。sessionId 由客户端从官方成员面板
      // 的 DOM 归属（data-conversation-session）拿到，服务端只认「本团队」。
      case 'team-graph': {
        const result = await runtime.teamGraph(ctx, typeof args.sessionId === 'string' ? args.sessionId : '',
          typeof args.toolLabelsHash === 'string' ? args.toolLabelsHash : undefined);
        if (result.ok !== true) {
          respond(res, 200, { ok: false, error: result.error, ...(result.notEnabled ? { notEnabled: true } : {}) });
          return;
        }
        // historyRecovered 是**结构化**标志（成员名单来自历史恢复那条路）：客户端此前靠
        // 在 notes 里搜中文字串判断，那是把界面文案当协议用，换语言就静默失效。
        //
        // ⚠️ 2026-10-15 抓到的真 bug：**这里从来没有下发过 toolLabels**。
        //   collectGraph 算了表、runtime.teamGraph 原样透传，到 respond 这一步被丢掉 ——
        //   而客户端（lib/client.js）一直在 `if (result.toolLabels !== undefined)` 读它，
        //   于是真机上那张表**恒为 null**：流式覆盖层的工具行退成泛泛「工具调用」，
        //   上一轮做的「英文界面按语言挑标签」在真机上完全没生效。
        //   探针当时是绿的，因为它的手工 fixture 塞了 toolLabels —— fixture 比真实路由大方。
        //   教训：**测试必须走真实回包**，不要拿手工 fixture 冒充路由。
        // args.toolLabelsHash：客户端带回上次的指纹，一致时 collectGraph 就省略表本体
        //   （整张双语表 7,286 字节，graph 本体 30,656 字节 → 每轮少白送约 19%）。
        respond(res, 200, {
          ok: true, graph: result.graph, leadSessionId: result.leadSessionId,
          notes: result.notes ?? [], historyRecovered: result.historyRecovered === true,
          toolLabels: result.toolLabels, toolLabelsHash: result.toolLabelsHash,
        });
        return;
      }
      // 浮动窗口：某个团队成员的对话尾部。服务端校验 target 属于该会话所在团队。
      case 'team-conversation': {
        const result = await runtime.teamConversation(
          ctx,
          typeof args.sessionId === 'string' ? args.sessionId : '',
          typeof args.targetId === 'string' ? args.targetId : '',
          Number.isFinite(Number(args.limit)) ? Number(args.limit) : 120,
        );
        respond(res, 200, result);
        return;
      }
      // 浮窗展开层：按行身份取那一行的输入/输出全文（用户点开才取，见 runtime.teamDetail）。
      case 'team-detail': {
        const result = await runtime.teamDetail(
          ctx,
          typeof args.sessionId === 'string' ? args.sessionId : '',
          typeof args.targetId === 'string' ? args.targetId : '',
          typeof args.key === 'string' ? args.key : '',
        );
        // ⚠️ 2026-10-21 真机体检：detailOf 的失败分支只给 `note`（'这次调用不在可读范围内…'），
        // 不给 `error`。而**所有消费方都读 error**：
        //   前端 lib/client.js:5745 `{ ok:false, note: String(result.error ?? '') }` → 空串；
        //   展开层 wsDetailFailed 于是显示成「详情读取失败：」（冒号后面什么都没有）。
        // 这条不是推测：本轮直接打路由拿到 {"ok":false,"note":"…"}，error 字段根本不存在。
        // 在**路由层**统一兜底而不是改 detailOf：note 是给人读的原因，error 是契约字段，
        // 两者都该有；改在这里能一次覆盖 detailOf 的全部失败分支（5 处）。
        const payload = result !== null && typeof result === 'object' && result.ok !== true
          && (typeof result.error !== 'string' || result.error === '')
          ? { ...result, error: String(result.note ?? '详情读取失败（宿主没有给出原因）') }
          : result;
        respond(res, 200, payload);
        return;
      }
      // 工作区聊天框：读某个成员「向用户提过的问」（用户报「他提问时我在工作区看不到」）。
      case 'team-questions': {
        const result = await runtime.teamQuestions(
          ctx,
          typeof args.sessionId === 'string' ? args.sessionId : '',
          typeof args.targetId === 'string' ? args.targetId : '',
        );
        respond(res, 200, result);
        return;
      }
      // 工作区聊天框：向某个成员发一条用户消息（Lead 走 prompt，队员走 subagent delivery）。
      case 'team-send': {
        const result = await runtime.teamSend(
          ctx,
          typeof args.sessionId === 'string' ? args.sessionId : '',
          typeof args.targetId === 'string' ? args.targetId : '',
          typeof args.text === 'string' ? args.text : '',
        );
        respond(res, 200, result);
        return;
      }
      // 工作区抽屉：读一张会话日志引用过的图片（base64），供浮窗真正渲染。
      // 用户 2026-10-10：「图片无法正常渲染！」「要支持直接在弹窗上传图片」。
      // 走官方 sessionController.attachment（带授权校验，本插件不碰存储）。
      case 'team-image': {
        const result = await runtime.teamImage(
          ctx,
          typeof args.sessionId === 'string' ? args.sessionId : '',
          typeof args.targetId === 'string' ? args.targetId : '',
          typeof args.attachmentId === 'string' ? args.attachmentId : '',
        );
        respond(res, 200, result);
        return;
      }
      // 工作区抽屉：**带图片**发消息（与官方对话页一致的上传能力）。
      // 图片以 canonical base64 放进 prompt content 的 image 块，由官方
      // attachments.admitPromptContent 落盘并转成 durable ref。
      case 'team-send-images': {
        const result = await runtime.teamSendImages(
          ctx,
          typeof args.sessionId === 'string' ? args.sessionId : '',
          typeof args.targetId === 'string' ? args.targetId : '',
          typeof args.text === 'string' ? args.text : '',
          Array.isArray(args.images) ? args.images : [],
        );
        respond(res, 200, result);
        return;
      }
      // 工作区提问卡：回答一次 ask_user_question（先 userQuestions.answer，兜底转消息）。
      case 'team-answer': {
        const result = await runtime.teamAnswer(
          ctx,
          typeof args.sessionId === 'string' ? args.sessionId : '',
          typeof args.targetId === 'string' ? args.targetId : '',
          typeof args.callId === 'string' ? args.callId : '',
          Array.isArray(args.answers) ? args.answers : [],
        );
        respond(res, 200, result);
        return;
      }
      default: {
        respond(res, 200, { ok: false, error: `未知操作: ${op || '(空)'}` });
        return;
      }
    }
  } catch (error) {
    // 任何未预期异常都必须变成可读错误，不能把连接挂着，也不能静默。
    warn(ctx, `API op "${op}" 失败：${messageOf(error)}`);
    respond(res, 200, { ok: false, error: messageOf(error) });
  }
}

/**
 * 挂载宿主半。
 * @param ctx - 宿主 ctx。
 * @param config - 本插件行的 config（cordis.patch.yml 里给了 {configFile, maxMembers}；
 *   这两个字段由官方 agent-team 行负责，本插件不消费，只在此说明以免被误认为遗漏）。
 */
export async function apply(ctx, config) {
  void config;
  // 0. 呈现档 executor 预热（0.2.2-rc.1 起呈现档=按作用域挂 executor 插件）：
  //    ⚠️ 2026-11-07 T9-3 实机发现时序竞争：warm 是异步的，第一次 spawn 时预热可能
  //    还没完成 → executor 模块为 undefined → declareMemberMode 走降级 → native/ptc
  //    挂载静默失效。修复：apply 改 async，**await 预热**确保完成后再注册 watchAgents。
  //    warm 内部永不抛错（try/catch 全吞，失败只留槽位空并记诊断），await 是安全的。
  //    ⚠️ 2026-12-04 复核：这句话**实测为真**（.probe-tmp/probe-warm-throw.mjs 拿六种异常
  //    ctx 打它：undefined / null / 空对象 / get 抛错 / loader.import 抛错 / async import reject，
  //    全部返回 undefined 不抛）。但它仍被包进 try/catch —— 理由不是「现在会抛」，
  //    而是**这是 apply 里唯一一条在保护圈外的顶层 await**：整份 apply 的纪律是
  //    「任何一块失败只 degrade，其余照常绑」（见下面那 12 处 warn），
  //    warm 一旦将来破例（新增一行动态解析、或 pick 的行为变了），整个插件会静默不加载，
  //    连配置页都没有 —— 那正是这条纪律要防的形态。包一层是零成本的。
  try {
    await runtime.warmExecutorModules(ctx);
  } catch (error) {
    warn(ctx, `呈现档 executor 预热异常（不影响插件加载，批量调用档将按预设档降级）：${messageOf(error)}`);
  }

  // 1. 预热配置：peekConfig() 会被 agent/created 与请求热路径**同步**读取，启动时必须
  //    await 首读完成（冷恢复补装的队员在 reconcileAgents 里就要按**当前磁盘**配置走）。
  //    loadConfig 只在 dshHome 定位失败时才可能 reject（文件级失败全部内部消化），兜住。
  //    ⚠️ 2026-11-07 T9-3 实机根因（Lead 修正）的一半：快照必须先于任何同步读路径就位。
  try {
    await runtime.loadConfig(ctx);
  } catch (error) {
    warn(ctx, `启动读取配置失败（不影响插件加载）：${messageOf(error)}`);
  }

  // 1.5 配置文件 watcher：**绕过配置页直接改盘**（队员用文件工具改 dispatch-agent-team.json、
  //     外部脚本改）不触发任何 cordis 配置事件，快照会一直停在旧值 —— T9-3 实机根因的
  //     另一半（磁盘已是 minimal-grayscale+批量关，spawn 整份按 standard+批量开 走）。
  //     目录级 watch + 200ms 防抖 + mtime+size 指纹短路（没变=零成本）。内部永不抛错，
  //     失败只记诊断；spawn 路径另有 refreshConfigForSpawn 兜底（lib/tools.js resolveSpawn）。
  try {
    await runtime.watchConfigFile(ctx);
  } catch (error) {
    warn(ctx, `配置 watcher 安装失败（不影响插件加载）：${messageOf(error)}`);
  }

  // 2. 生命周期接线：agent/created 必须在**同步**回调里安装模型/强度覆盖
  //    （dsh-agent/lib/index.js:572-588 的 serial 分发；首个 turn 在 materialize 返回后才投递）。
  try {
    runtime.watchAgents(ctx);
  } catch (error) {
    warn(ctx, `订阅 agent 生命周期失败（团队覆盖可能不生效）：${messageOf(error)}`);
  }
  // 冷恢复/补装：当前进程里已存在的活体 agent 按已开启的 root 记账补齐（启动瞬间通常为空）。
  try {
    runtime.reconcileAgents(ctx);
  } catch (error) {
    warn(ctx, `启动补装失败（已吞掉）：${messageOf(error)}`);
  }
  // 域服务缺失时明确记一条诊断，供配置页与排查使用（不抛、不硬依赖）。
  if (ctx.get('agentTeams') === undefined) {
    // P2-5（2026-11-15 rc.3）：旧文案指向已被官方删除的 bundle。rc.3 起 agentTeams 来自基线。
    warn(ctx, '官方 Agent Teams 域服务未挂载（ctx.get("agentTeams") 拿不到）：rc.3 起它由 @deepseek-ai/dsh-base 的 agent-team 行提供，'
      + '请确认 profile 的 dsh.profile.bundles 含 @deepseek-ai/dsh-base 且未把 agent-team 行关掉，否则 /team 会明确失败');
  }

  // 2.2 启动期**自愈**：profile 层的托管块丢失时自动补回来。
  //
  // 为什么需要（用户 2026-10-10 的真实事故）：他做的插件把 DSH 搞崩，重启时选
  // 「关闭所有插件并重启」—— 那个流程会重置 profile 的 cordis.patch.yml，于是
  // 本插件写的托管块（关掉官方 tool-agent-team 行 + agent-team 容量 48）**整段消失**，
  // 后果是官方九个团队工具与本插件同名冲突（tool "spawn_teammate" is already registered
  // in this scope）、界面显示「Team 暂不可用」。此前唯一修法是用户手动跑 repair.cjs，
  // 但用户不可能知道。现在插件自己检测并补齐（写入后**需再重启一次**才生效 ——
  // profile patch 在启动时读入，这是架构决定的，注释见 lib/self-heal.js）。
  try {
    const healed = healManagedBlock(ctx);
    if (healed.status === 'healed') warn(ctx, healed.message ?? '托管块已自动补齐');
    else if (healed.status === 'failed') warn(ctx, `托管块自愈失败：${healed.message ?? ''}`);
    // 'ok' / 'skipped' 都是正常路径，不打扰用户（skipped 的原因已在返回值里，供排查）。
  } catch (error) {
    // 自愈绝不能影响插件加载。
    warn(ctx, `托管块自愈异常（已吞掉，不影响加载）：${messageOf(error)}`);
  }

  // 2.4 dsh-ops 适配（2026-10-15 改版：不再内嵌，改为「检测到 ops 就用它的工具」）。
  //
  // 本包曾经自带第 4 组件 ops-file（vendor/ops 的完整拷贝 + lib/ops-coexist.js 钉住
  // 独立 dsh-ops 的同名行）。现在那套全部删除：ops 的四个组件由 dsh-ops 插件自己挂载，
  // 本包只做两件事 —— ① 检测哪几个组件真的活着（写进状态文件，页面/排查看得到），
  // ② 在**队员**作用域里链接 ops 的能力（见 lib/ops-adapter.js 与 runtime.installMember）。
  // 这里只做 ① 的启动期一次采集；任何异常都吞掉，绝不影响插件加载。
  // 这里**不在启动期采集**：apply 当场 dsh-ops 的 bundle 行还没挂载（phase 全空），
  // 此刻的结论恒为「四个组件都没挂载」= 假告警。真值由 writeStatusFile 在 loader settle
  // 之后重拍（writeStatusFile 调 ops-adapter 的 detectOpsComponents），落在状态文件的 opsIntegration 字段里。
  // 队员侧的链接在 runtime.installMember 里按需检测（lib/ops-adapter.js linkOpsForMember）。

  // 2.5 缓存保活观察器（llm/stream 瀑布）。
  //
  // 为什么在宿主平面注册：`llm/stream` 由 dsh-llm 在自己的 ctx 上派发
  // （dsh-llm/lib/index.js:2367-2371），只有宿主平面的监听器能收到全部模型请求。
  // 我们对**非 Lead 请求完全旁路**（直接 return next()），并且团队没开时一行代码都不做；
  // 真正的挂载/卸载跟着 `enable_agent_team` / `disable_agent_team` 走（runtime.attachKeepalive）。
  // 观察器自身出任何错都只记信息，绝不影响模型请求（lib/cache.js 的 handleStream 全包了）。
  try {
    runtime.installKeepalive(ctx);
  } catch (error) {
    warn(ctx, `缓存保活安装失败（团队功能不受影响）：${messageOf(error)}`);
  }

  // 3. 禁止：控制面（`/team`、enable_agent_team、disable_agent_team）**不在这里注册**。
  //
  //    2026-09-28 的边界修正（用户要求：「/team 是调度模式专属，别的 preset 不许调」）：
  //    控制面必须注册在**调度模式的 preset 子树**里（lib/preset.js 的 apply），因为
  //      * `dsh-commands` 的 `view(agent)` = 全局层 + 该 agent 的**作用域链**；
  //        `dsh-tools` 的 `view(scope)` 同理；
  //      * ctx 的方法调用会被 traceable 代理重绑到**调用者自己的作用域**，
  //        所以「在哪个作用域调用 register，就注册进哪个层」。
  //    在宿主平面注册 = 进全局层 = **每一个 preset 的会话都能看到 `/team` 与开关工具**，
  //    这正是用户实测到的越界（极简灰度模式下也能调 /team）。
  //
  //    这里只保留宿主平面的两件与 preset 无关的事：配置页路由（步骤 4）与状态文件（步骤 5）。
  //    注意：`dsh-tools` / `dsh-commands` 是宿主平面服务，本插件行**不把它们写进 inject** ——
  //    否则「服务缺席 = 整个插件不 apply」，连配置页都会一起消失（这也是 preset 子树里用
  //    `ctx.inject` + `ctx.get` 而不是属性访问的原因，详见 lib/preset.js）。

  // 4. 配置页数据通道。register 不自动绑定生命周期，必须放进 ctx.effect（先例：第三方
  //    @xxxyz/dsh-mcp-manager v2.2.7 的 lib/index.js:1357-1360 注释原话「ctx.effect wires the route's
  //    disposer into this plugin's scope… webServer.register does not auto-scope」，注册收尾在 :1430）。
  try {
    ctx.effect(
      () => ctx.webServer.register({
        kind: 'exact',
        path: API_PATH,
        // 0.3.0-rc.1 起 WebServer 在 **dispatch 之前**统一准入
        // （dsh-host-webserver/lib/index.js:501 的 this.authorize(request, responder.auth)），
        // 官方宿主插件全部显式写 auth:"required" 并在 handler 里收 peer
        // （dsh-host-open-in-app/lib/index.js:1147 原话 "WebServer admits requests before dispatch;
        //   these routes require an owner Peer"）。
        // 0.2.2-rc.5 的 webServer **没有这一层**（该文件里 authorize / admission 零命中，
        // register 只把 route 塞进 Map），所以 handleApi 里那句按能力分派的准入判定
        // 在 0.2 上是唯一的一道 —— 两代都要留。0.2 的 register 不认 auth 字段，多余键无害。
        auth: 'required',
        handler: (req, res) => handleApi(ctx, req, res),
      }),
      'dispatch-agent-team: api route',
    );
  } catch (error) {
    // 路由注册失败不能打掉整个插件（预设半与团队能力仍然可用）。
    warn(ctx, `webServer 路由注册失败（配置页将不可用）：${messageOf(error)}`);
  }

  // 5. 写状态文件，供排查「/team 没出现 / 调度模式 preset 是否挂上」这类问题。
  //    为什么需要它：preset 子树的 broken 原因只在宿主的 logger.warn 里，桌面端不落盘、看不到。
  //    这里把 agentPresets.compositionInventory() 的结果与我们的注册结果一起落成 JSON。
  //
  //    注意：时机（2026-10-04 审查 P1-6）：compositionInventory() 读的是 agentPresets 服务当下的
  //    definitions（官方 dsh-agent-preset-registry/lib/index.js:500-509，register 发生在每个
  //    preset 行的 Service.init），而 loader 的挂载是**异步**的：本行 apply 时，同配置文件里
  //    后面的 preset 行（含 preset-dispatch-mode）还没注册进来。只写一次的状态文件于是
  //    对「调度模式 preset 到底挂没挂上」这个它唯一的用途系统性失明。
  //    准确根因（2026-10-04 修复阶段实测细化）：compositionInventory() 在**任何 await 之前**
  //    就同步快照了 definitions（官方 registry:793 的 [...this.definitions.values()]），
  //    它内部的 diagnostic() 自己会 await loader.await()（registry:563）也只能重审计「已经注册」
  //    的那些 preset——快照里根本没有的行，等多久都补不进来。所以修法必须是
  //    「等 loader settle 之后再重新调用一次」，而不是等同一次调用返回。
  //    处理：① 立即写一份 phase='boot' 的快照（证明 host 半活着）；
  //          ② 等 ctx.loader.await() 结束后写 phase='settled'（官方时机：dsh-app-boot:3489、
  //             :4084 就是这么用的；loader.await 只等各行的 import/生命周期 init 任务，
  //             已存活的 fiber 不在等待集合里，所以不会等自己）；
  //          ③ 拿不到 loader 服务时退回定时器兜底；
  //          ④ enable/disable 成功时也重写（那条路径上 preset 必然已挂好——
  //             /team 只存在于调度模式的 preset 层，见 lib/preset.js）。
  writeStatusFile(ctx, 'boot').catch((error) => warn(ctx, `写状态文件失败：${messageOf(error)}`));
  // settled 快照的全部路径走**串行 pass 泵**（lib/status-pump.js，2026-11-07 T10 融入
  // deepseek 原型 Passes.pump）：refreshStatusFile 的事件源是运行期高频动作（recordNote 40+ 处、
  // report_result 落账三连），此前每事件各起一个并发 writeStatusFile —— 全量快照白算 N-1 份
  // （每次都要 await compositionInventory 等宿主服务），且两个 fs.writeFile 并发写同一个文件
  // 可能交错出半份 JSON。泵把它收成「至多一个在跑 + 在跑期间的所有请求合并为一次 follow-up」，
  // follow-up 拿到的就是合并窗口里全部事件之后的最新快照。
  const statusPump = createStatusPump(
    () => writeStatusFile(ctx, 'settled'),
    (error) => warn(ctx, `刷新状态文件失败：${messageOf(error)}`),
  );
  runtime.setStatusRefresh(() => { statusPump.request(); });
  const loaderSettled = ctx.get('loader');
  if (loaderSettled !== undefined && typeof loaderSettled.await === 'function') {
    loaderSettled.await()
      .then(() => statusPump.request())
      .catch((error) => warn(ctx, `等 loader settle 后重写状态文件失败：${messageOf(error)}`));
  }
  // 兜底：loader 服务缺席（或 await 永不 resolve）时，定时器保证状态文件最终会有一份 settled。
  // 走同一个泵：与事件驱动的刷新天然串行，不再依赖「后写的覆盖前写的」这种时序巧合。
  const settledTimer = setTimeout(() => {
    statusPump.request();
  }, STATUS_SETTLE_DELAY_MS);
  // 定时器不许钉住进程（退出时还有挂起的 timer 会让 Node 等它）。
  settledTimer.unref?.();

  // 6. 卸载回卷：agent.ctx 上的注册不会随本插件卸载自动回卷，必须自己收口。
  ctx.effect(() => () => {
    try {
      runtime.disposeAll();
    } catch (error) {
      warn(ctx, `卸载回卷失败：${messageOf(error)}`);
    }
  }, 'dispatch-agent-team: dispose agent-scope registrations');
}

/** 状态文件名（与配置文件同目录）。 */
const STATUS_FILENAME = 'dispatch-agent-team-status.json';
/**
 * settled 快照的延迟（毫秒）。经验值：本机冷启动到 loader 全行挂载远小于这个数；
 * cordis loader 没有公开的「全部行已就绪」事件（见 writeStatusFile 的注释），
 * 所以用定时器兜底，并由 enable/disable 的钩子提供事件驱动的那一路。
 */
const STATUS_SETTLE_DELAY_MS = 15000;


/**
 * 采集并写出诊断状态文件：我们的注册结果、域服务可用性、**每个 preset 的组合健康度**
 * （含 `broken` 原因）、以及我们自己的 loader 行状态。
 * `diagnostics`（故障）与 `notes`（正常事实）分两条通道落盘，和页面看到的一致。
 * 永不抛错（调用方还会再兜一层）；写不进去只 warn。
 * @param ctx - 宿主 ctx。
 * @param phase - 'boot'（apply 当场）或 'settled'（loader 挂载完成 / 开团关团之后）。
 * @returns Promise<void>
 */
async function writeStatusFile(ctx, phase = 'boot') {
  const status = {
    generatedAt: new Date().toISOString(),
    /** 'boot' = apply 当场拍的（preset 行可能还没注册进来）；'settled' = loader 挂载完成后重拍的。 */
    phase,
    plugin: name,
    agentTeams: ctx.get('agentTeams') === undefined ? null : true,
    diagnostics: runtime.diagnostics(),
    notes: runtime.notes(),
    presets: null,
    rows: null,
    configPath: null,
    /** 缓存保活状态与统计（重启后复查「保活到底有没有在跑、有没有命中」直接看这里）。 */
    cache: runtime.keepaliveStats(),
    /** 会话级团队开关记忆（宿主重启后靠它恢复；见 lib/resume.js）。 */
    sessions: runtime.sessionMemory(),
    /**
     * append-only 决策台账的状态（2026-12-04）。
     * 暴露两件**用户需要知道**的事：台账落在哪个文件（他要能自己去翻）、
     * 以及写了多少次失败（写不进去必须可见 —— 否则「台账停摆」是静默的）。
     */
    audit: runtime.auditStatus(),
    /** 最近的结构化汇报（队员交付的证据链）+ dumped 计数（面板要如实说「另有 N 条没展示」）。 */
    reports: runtime.recentReports(),
  };
  try {
    status.configPath = await runtime.getConfigPath(ctx);
  } catch (error) {
    status.configPath = `(取不到：${messageOf(error)})`;
  }
  // preset 组合健康度：`broken` 就是那一份「为什么整份 preset 被拒」的原因。
  try {
    const agentPresets = ctx.get('agentPresets');
    if (agentPresets !== undefined && typeof agentPresets.compositionInventory === 'function') {
      const inventory = await agentPresets.compositionInventory();
      status.presets = (Array.isArray(inventory) ? inventory : []).map((entry) => ({
        id: entry?.id,
        name: entry?.name,
        isDefault: entry?.isDefault === true,
        broken: entry?.broken === undefined ? null : String(entry.broken),
        rowCount: Array.isArray(entry?.rows) ? entry.rows.length : null,
      }));
    }
  } catch (error) {
    status.presets = `(取不到：${messageOf(error)})`;
  }
  // 我们自己的 loader 行状态。
  try {
    const loader = ctx.get('loader');
    if (loader !== undefined && typeof loader.entries === 'function') {
      status.rows = [...loader.entries()]
        .filter((entry) => {
          const entryId = entry?.options?.id;
          const entryName = entry?.options?.name;
          if (entryId === 'agent-team' || entryId === 'tool-agent-team' || entryId === 'ui-agent-team') return true;
          // `subagent` 是**第二道容量帽**的所在行（maxActiveSubagents，本机 15）：
          // 队员是 continuable 子代理，这道帽管着同时在线数，且池是进程级共享的。
          // 此前本地只登记了 maxMembers 那道，同时在线这道零登记（2026-10-05 审查 §2）。
          if (entryId === 'subagent') return true;
          if (entryId === 'dispatch-agent-team' || entryId === 'dispatch-agent-team-panel') return true;
          // dsh-ops 四个组件行（2026-10-15 改版：不再内嵌，采集独立插件的挂载事实）。
          if (typeof entryId === 'string' && entryId.startsWith('dsh-ops-')) return true;
          return typeof entryName === 'string' && entryName.includes('dsh-dispatch-agent-team');
        })
        .map((entry) => {
          const id = entry?.options?.id;
          const config = entry?.options?.config;
          return {
            id,
            name: entry?.options?.name,
            disabled: entry?.disabled === true,
            phase: entry?.fiber?.state ?? null,
            // `agent-team` 的 maxMembers 是**承重参数**：它的 roster 是累计上限，被顶回官方默认 8
            // 之后 8 次 spawn 就再也派不出人。2026-09-28 它就是这样被静默顶掉的（MAINTAINER-NOTES.md §8.6），
            // 所以把 patch **之后的有效值**记进可观测的状态文件，而不是只信我们自己 patch 里那份。
            ...(id === 'agent-team' && config !== null && typeof config === 'object'
              ? { maxMembers: config.maxMembers, maxTasks: config.maxTasks }
              : {}),
            // 第二道帽：maxActiveSubagents 是 continuable 池的容量（宿主默认 8，本机 15）。
            // 与上面 maxMembers 同法——记 **patch 之后的有效值**，才能发现「被顶回默认」。
            // 它是 .volatile() 的（dsh-subagent/lib/index.js:2823），设置页可改，
            // 所以这里如实采集、不猜、不写死。
            ...(id === 'subagent' && config !== null && typeof config === 'object'
              ? { maxActiveSubagents: config.maxActiveSubagents, maxDepth: config.maxDepth }
              : {}),
          };
        });
    }
  } catch (error) {
    status.rows = `(取不到：${messageOf(error)})`;
  }
  // dsh-ops 体检（2026-10-15 改版）：独立 dsh-ops 插件四个组件行的挂载事实与 ops_* 存活情况。
  // 全部只读采集，永不抛错（调用方还会再兜一层）；每一项都是「实测事实」，拿不到就写取不到。
  // 末位 false：这里是 **Lead 的作用域**，调度模式下 Lead 保持原生呈现档（无 run_code），
  // 而 ops 的 PTC 工具只放行纯 PTC 档（dsh-ops/lib/ptc/index.js:16-22）—— 所以 Lead 看不到
  // ops_batch/ops_result 是设计使然，传 false 让它不进「需要处理」告警（队员侧由 runtime.js 传实测档）。
  status.opsIntegration = detectOpsComponents(ctx, void 0, false);
  const path = status.configPath !== null && !String(status.configPath).startsWith('(')
    ? String(status.configPath).replace(/dispatch-agent-team\.json$/u, STATUS_FILENAME)
    : void 0;
  if (path === void 0) return;
  const fs = await import('node:fs/promises');
  await fs.writeFile(path, `${JSON.stringify(status, null, 2)}\n`, 'utf8');
}

/**
 * 具名导出 + default 导出同形：官方包用命名导出（tool-agent-team:557），
 * 本 profile 里跑通的 某个第三方插件 用 default 导出（:15-18），两种 loader 形态都实测可用。
 *
 * 注意：维护约束（2026-10-04 审查 P2-26）：default 里的三个成员必须**始终**指向上面同一组
 * name/inject/apply 实现。若将来 apply 带上模块级状态，两处各写一份就会出现「loader 走哪条
 * 路径行为不同」的静默分叉 —— 加这条注释是为了让下一次改动时看得见这个约束。
 */
export default { name, inject, apply };