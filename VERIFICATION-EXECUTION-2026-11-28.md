# 执行记录：VERIFICATION-PROPOSALS-2026-11-28 的落地结果

> 日期：**2026-11-28**　分支：`dev`　起点：`6001deb`
> 逐项提交，每项都已推送到 `origin/dev`（GitHub 443 的 git 传输在本机不通，走 REST API，
> 每次推送都校验远端 tree == 本地 tree）。

---

## 一、执行总览

| # | 提案 | 结果 | 提交（本地 → 远端） | 闸门增量 |
|---|---|---|---|---|
| 1 | **P2-I** 闸门耗时可见 | 已落地，并揪出 10 秒空等 | `7e095b8` → `66968ee` | 四套件各加计时 |
| 2 | **P0-B** `completed` 必须带显式验收 | 已落地 | `8944a19` → `293f35d` | selftest +1 |
| 3 | **P2-H** 漏 return 不再记 PASS | 已落地（observe 后切 enforce） | `040b89f` → `edc9513` | selftest +1 |
| 4 | **P1-F** 接管后仍不过必须交人 | 已落地（**未抬预算**） | `743a73a` → `ed060c4` | selftest +1 |
| 5 | **P1-C** `VERIFY.md` → `verify` 技能 | 已落地（新模块 + 新资产） | `34a6c6c` → `e8c8391` | selftest +1 |
| 6 | **P0-A** 冻结验收文件路径级硬保护 | 已落地（新模块 + 任务板新字段） | `0f2a85c` → `eb7320f` | selftest +2 |
| 7 | **P1-D** 生成式不变量测试 | 已落地，**抓出真缺陷** | `a7ab610` → `ae7e873` | selftest +1 |
| 8 | **P2-J** 章节指针闸门 | 已落地 | `ea83f0e` → `5448351` | selftest +1 |

未执行（按文档的分批建议留到后续，理由见第四节）：**P1-E**、**P1-G**、**P2-K**。

### 闸门总数变化

| 套件 | 起点 | 现在 |
|---|---|---|
| selftest | 168 | **175**（+7） |
| drift-check | 106 | 106 |
| integration-test | 242 | 242 |
| client-smoke-test | 79 | 79 |

合计 **175 + 106 + 242 + 79 = 602** 条，每轮全绿；新增的每一条都做过**变异验证**（改坏让它真红，再恢复）。

---

## 二、每一项做了什么、为什么这么做

### P2-I　闸门耗时可见（并揪出 10 秒空等）

四个套件的 `check()` 都不记耗时，所以「哪条闸门慢」此前没有数据。
加了 `recordTiming` / `reportSlowest`（只记录、不参与判定），数据一出来就抓到：

```
selftest 168 条断言合计 10517 ms，其中一条占 10012 ms（95%）。
```

根因：`cases` 表里的 `['wait_agent', { timeout_ms: 10000 }]` 配的替身 `listDescendants`
里有一个 `activity:'running'` 的队员，而 `timeout_ms` 的下限就是 10000
（`lib/tools.js:1777` schema、`:1857` 范围校验）—— 这条闸门**真的干等 10 秒**。

改成走瞬时分枝（无活跃同伴 ⇒ `noProgress`，`lib/tools.js:1899-1904`），
**并新增一条更准的断言**：没有其他活跃队员时必须立刻回 `noProgress`，且必须在 2 秒内返回。
断言强度是上升的。

实测：**10517 ms → 512 ms（−95%）**，168/168 不变。

### P0-B　`completed` 必须带显式验收结论

修的是同一份返回值里的**语义自相矛盾**：`status` 的 schema 描述是 `completed = done and verified`，
而 `acceptance` 缺省会被渲染成「验收：未提供（按未验证处理）」。

- 提常量 `NOT_VERIFIED_ACCEPTANCE`，开始校验按**身份**判它（`===`），不 grep 中文 ——
  措辞一改 grep 就静默失效，常量比较会当场红。
- **只收紧 `completed`**：`blocked` / `needs_decision` 仍然允许不给 `acceptance`。
  「诚实地报未验证」不该被惩罚，这是插件一直在保护的行为（有负对照闸门钉着）。

### P2-H　漏 return 不再记 PASS

旧行为：检查什么都不返回 ⇒ `ok:true` + 一个 `missingReturn` 标记。
**一条忘写 return 的闸门等于没写，却报绿** —— 这让「新增一条闸门」可以静默失效。

按 observe 纪律先数存量：**106 条里 missingReturn = 0**，所以切成失败不会误伤任何现有闸门。
真正的「不适用」有一等表达 `skipCheck()`，两者从此分得开。

### P1-F　接管后仍不过必须交人

缺口：`lib/` 里 grep `human|escalate|三轮|交给人` **全部 0 命中** —— 只有「连续两轮返工仍不过 ⇒
自己接管」，**接管之后没有出口**。此时 Lead 同时是验收标准的作者、裁决者与修理工。

**预算处理（按既有铁律）**：新句 +33 字符，超上限 13 字符。**没有抬上限**，
先找真重复：§一 与 §六 各写过一遍「术语与取舍定下来就派 `scribe`」「交付后核对写入」，
合并成 §一 一处（并把 §六 独有的「写法由简报携带」并入）。
结果 **PLAYBOOK 4622（净减 31），合计 5463，上限一个字没动。**

### P1-C　`VERIFY.md` → 模型可调用的 `verify` 技能

`VERIFY.md` 内容早就写好了，但原文写着「把下面整段贴给 Lead」—— 要求**人类手动粘贴**。
技能是懒加载的（目录里只有 name + description），所以搬进技能 = 把固定前缀成本变成按需成本。
这是本插件提示词预算困境（上限已抬过六次）的根本解法。

- `assets/verify/SKILL.md`：原 `VERIFY.md` 正文整体搬入，一个字都没重写。
- `lib/skills.js`：解析与校验做成纯函数（`parseSkill` / `loadSkill` / `buildCandidate`），
  接线只转发。没有 `skills` 服务时**安静跳过**，不拖垮主行。
- `cordis.patch.yml` 单独一行；`package.json` files 加 `assets`、exports 加 `./skills`。

机制依据：官方 `dsh-skill-office` 就是「插件自带技能」的范例（asar 实读）；
另一半本仓库自己验证过 —— `INTERFACES.md:60` 勘误第 44 条写明「`skill` 对队员是能用且目录自动注入」，
且目录走 **user 消息**，队员之间逐字节相同的前缀**不受影响**。

真链路：真实 `apply` → `list` 返回 1 条候选 → `get` 取回 4522 字符正文。

### P0-A　冻结验收文件的路径级硬保护（最硬的一条）

此前只有**纪律**：队员卡说「冻结的验收文件只读」，而 playbook 自己就承认那「不是工具面的硬限制」。
**一个能被判定对象改写的判据，在逻辑上已经不成立。**

为什么现在做得到（asar 实读 `dsh-tools/src/contracts.ts`）：

| 行 | 事实 | 意义 |
|---|---|---|
| `:186` | `ToolExecutionInput.arguments: unknown` | guard **拿得到解析后的入参** |
| `:410` | `ToolGuard = (execution) => string | ToolGuardDenial | undefined` | 返回字符串即拒绝 |
| `:405` | guards have no allow result, listener ordering cannot turn a denial back into permission | **拒绝是终局** |
| `:214` | 入参在策略前已过 lossless-JSON 边界并深冻结 | 读它是安全的 |

- `lib/frozen-guard.js`（新）：纯函数 `writtenPaths` / `extractPatchPaths` / `findFrozenHit` / `frozenGuardReason`。
  按**路径段边界**判（用 `relative`，不用 `startsWith`：那会把 `a/bc` 误判进 `a/b`）。
- `runtime` 新增 `installFrozenGuard`：**单独一道 guard**，与工具名 deny 分开 ——
  前者是策略（能力永远不给），后者是运行时（取决于此刻名下的任务）。
- 冻结集来源：任务板新增结构化字段 `acceptance_files`（`team_task_create` 入参），
  账本记在 runtime（官方 `createTask` 不认这个键），读任务时回填、守卫读同一份。
- **空冻结集不注册守卫**：那样会变成「什么都写不了」，把插件变成不可用。宁可漏拦，不误拦。

**边界（诚实地写进代码、文档与提交信息）**：只拦结构化路径参数（`write` / `edit` / `apply_patch`）。
`pwsh` 的路径藏在任意命令字符串里，**无法可靠解析** —— 写一个会被 `Set-Content`、重定向、
变量拼接绕过的正则比不拦更坏（虚假安全感）。shell 走「申报 + 事后可查」。

真机链路（真实 `enable` + `forceSyncMember`）：`guards added=2`，`guard#1` 对冻结文件 **DENY**、
对写域内文件放行，拒绝理由点名绝对路径并给出「写进 `unresolved` 让 Lead 判」的出路。

### P1-D　生成式不变量测试（并抓出真缺陷）

**不引 fast-check**（对文章的一处 push back）：`tools/selftest.cjs:667-683` 有一条闸门钉着
「纯逻辑模块只许 import `node:` 与 `./`」，动机是「在没有安装期 junction 的机器上也能直接跑」。
改用手写的**确定性**生成器（seeded 线性同余 + 边界值表）：拿到非作者偏置的输入，且失败可复现。

300 轮随机 × 9 个边界长度，字母表混入 ASCII / 中文 / emoji / ZWJ 家庭表情 / 组合附加符 / NUL / 换行。
四条不变量：长度有界、不含孤立代理项、未超长时逐字恒等、超长时必有省略号。
另加**负对照**：朴素 `slice(0,10)` 必须真的切出孤立高代理。

**生成式输入当场抓到一个真缺陷**：

```
describeValue("") 返回 ""  —— 而它自己的文档写着「永不返回空串，也永不抛」。
```

它被用在**报错回显路径**上（`tools.js` 的 `asArray` / `cleanList` 都调它），把「值是空串」
渲染成「什么都没有」，读报错的人分不清是没取到值还是值真的是空的。已修：空串给可读占位
`（空字符串，原长 N 码元）`；空白仍保留一个空格不丢。

### P2-J　章节指针闸门

行号指针有闸门，**章节指针没有** —— `INTERFACES.md:1355-1356` 自己写着「我最初犯的『见 §6』
是章节指针，不在它覆盖内」，而那一处**已经悬空过**。

按 observe 纪律先数存量：**41 处章节指针、0 处悬空**，所以开闸门不会误伤。
两条自检：解析器必须认得 §2.1；扫描数必须 ≥ 20（否则是正则漂了，不是「没有指针」——
那种假绿本仓库踩过）。`MAINTAINER-NOTES` 故意跳过：它不入库（`.gitignore:35-38`）。

---

## 三、过程中的自纠（都写在代码注释里）

1. **P1-D 的闸门自己先红了一次**：我手拼了带平台分隔符的期望路径，在 Windows 上直接错。
   改成断言「相对路径按 cwd 解析成绝对路径」这个**事实**，而不是自己拼一份期望。（那是 P0-A 的闸门。）
2. **P2-H 的反向正则过宽**：`/ok:true[^}]{0,200}missingReturn/` 误命中了 `skipCheck` 分支，
   闸门自己先红。收紧成「只在 `outcome === void 0` 那个分支里」——
   这类「宽松正则扫源码」的断言必须把范围限定在目标分支内。
3. **P0-A 接线后出现相邻双 JSDoc 块**：我把新函数插进了 `restrictTeammateTools` 的文档块中间，
   它的注释成了孤儿。仓库自带的 JSDoc 闸门当场抓到。同一个坑我踩了**两次**（第二次是加账本函数时）。

另外两处闸门主动抓到我的疏漏，值得记下来：

- 新增 `lib/skills.js` / `lib/frozen-guard.js` 后，**drift-check 的「两份清单」闸门**两次报红 ——
  提醒我 `tools/repair.cjs` 的 `PACKAGE_FILES` 与 `tools/sync-to-dsh.cjs` 的 `FILES` 都要登记。
- 加 `runtime` 导出后，**「`tools.js` 用到的每个 `runtime.<name>` 都必须在 runtimeApi 门面上」**
  与 **「INTERFACES §3 契约双向对账」** 两条闸门同时报红 —— 缺键就是静默失效。

---

## 四、没做的三项及理由

| 提案 | 为什么不在这轮做 |
|---|---|
| **P1-E** 差分（测试依赖 vs 运行依赖） | 需要逐一确认「生产代码 import 了哪些官方符号」，再定「已批准差异清单」的粒度。粒度定错会变成一堵会自己刷红的墙。属于需要先设计的一项。 |
| **P1-G** 验证戳 + 只读查询 | 本机**无 CI、无 hook**（`.github/workflows` 与 `.husky` 均为空、`package.json` 无 scripts），enforce 无处可挂。按文章建议只能先做 observe/stamp。 |
| **P2-K** 分阶段留证 | 原文档已标为**方向性提案**：第三段（最终答复）是自由文本，没有精确落点。 |

---

## 五、验证方式（本轮实际做过的）

| 手段 | 次数 | 说明 |
|---|---|---|
| 四套件全量回归 | 每项提交前各跑 1 次 | 终态 175 / 106 / 242 / 79 |
| **变异验证** | **16 处** | 每处都确认「改坏 ⇒ 真红」，再恢复 ⇒ 全绿 |
| 真链路验证 | 2 处 | P1-C 的真实 `apply → list → get`；P0-A 的真实 `enable → forceSyncMember → guard 拒绝` |
| observe 先行 | 2 处 | P2-H（missingReturn 存量 0）、P2-J（章节指针 41 处 / 悬空 0） |
| 远端校验 | 8 次推送 | 每次都比对「远端 tree == 本地 tree」 |

**没有做过的事**（不宣称）：没有在真机 DSH 会话里跑过 `/team` 验收（`VERIFY.md` 那套人工流程）；
没有重启 DSH 验证 `lib/*.js` 的实际加载；P0-A 的守卫只在进程内的忠实替身上验证过。

---

## 六、下一步（给后面接手的人）

1. **重启 DSH**，然后按新 `verify` 技能走一遍真机验收 —— 现在它可以被模型直接加载了。
2. 重点看三处新行为：`wait_agent` / `list_agents` 的「仍在活动」提示、
   `report_result` 的 `completed` 是否开始要求 `acceptance`、
   任务板 `acceptance_files` 是否真的拦住写入。
3. 若 `report_result` 的收紧在真实使用中造成误伤（模型报 `completed` 却说验收没跑），
   那**不是**要回退校验，而是要看它为什么给不出 `acceptance` —— 回退会让 P0-B 白做。