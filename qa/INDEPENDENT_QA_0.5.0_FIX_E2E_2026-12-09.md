# 0.5.0 修复独立 QA（构建与浏览器回归部分）

- 日期：2026-12-09
- 执行者：独立 E2E QA（与开发者、白盒 QA 均不同上下文）
- 范围：构建层核对 + 无头 Edge 浏览器回归（候选包 17 个必跑套件）+ 失败项基线对照归因 + F3 空返守卫补充 E2E；R2 节为补修后的复测（见文末）
- 硬约束遵守：未修改任何产品代码与既有测试文件；未动 git 状态；全程无头、独立 profile（`.scratch/050-fix-qa-e2e/`）；未联网调用真实模型、未读取 `qa/harness/.env`、未运行 real/smoke/login 类套件；用户真实 Obsidian 库零接触。

> **最终结论（R1 + R2）：通过，无本轮回归。** R1（09:28 前候选包）与 R2（09:28 补修候选包）两轮浏览器回归均未发现「基线过、候选败」的用例；全部历史遗留失败两轮表现一致；F3 空返守卫新旧行为经补充 E2E 双向验证符合设计，补修（outputCap 空返额度数字）未引入回归。

## 被测对象

| 对象 | 路径 | 说明 |
| --- | --- | --- |
| 候选包（被测） | `.scratch/050-fix/candidate-dist/` | 2026-12-09 08:46 由当前工作区源码构建，版本 0.5.0 |
| 基线包（对照） | `.scratch/050-fix/prefix-dist/` | 2026-12-08 21:00 的 0.5.0 构建副本（事故版本） |

> 收尾说明（主控于提交后补记）：两个构建目录均为 `.scratch/` 下的临时产物，已清理。交付包 `dist/`（2026-12-09 09:40 原地构建）与 R2 被测候选包逐字节一致；基线包对应基线提交 `fe36a5a`，需要时可用 `PS_DIST=<临时目录> npm run build` 重建。

运行方式：`PS_DIST=.scratch/050-fix/candidate-dist PS_QA_PROFILE=.scratch/050-fix-qa-e2e/profile node qa/harness/<套件>.mjs`，逐套件独立进程串行执行；基线对照用 `prefix-dist` + `profile-prefix`。

## 完整性核对

开始与结束各核对一次，结果一致：

- `git status --short`：开始与结束的 `src/`、`public/`、`package*`、既有 `qa/harness/` 文件状态完全一致（工作区改动为本轮修复源码，QA 未触碰）；结束时新增内容仅限 `qa/shots/` 截图产物、另一位 QA 的新文件（`qa/harness/chat-050-fix-qa.mjs`、`qa/INDEPENDENT_QA_0.5.0_FIX_2026-12-09.md`、`qa/shots` 下部分并行产物如 `note-card-unit-results.json`）与本 QA 新文件。
- 8 个关键文件 sha256 前后一致：

| 文件 | sha256（前 12 位） |
| --- | --- |
| `src/lib/chat-budget.ts` | `def6ff6cb0de…` |
| `src/lib/chat-long-read.ts` | `37bb3fea722e…` |
| `src/lib/llm.ts` | `e6251428bc59…` |
| `src/background/chat.ts` | `b148e678771b…` |
| `qa/harness/chat-output-budget-unit-test.mjs` | `a6060ce52737…` |
| `qa/harness/llm-reasoning-effort-unit-test.mjs` | `2ef6773241d5…` |
| `qa/harness/chat-empty-reply-unit-test.mjs` | `af6438abb3d9…` |
| `qa/harness/chat-tool-intent-unit-test.mjs` | `4946eadc9371…` |

## A 节：构建层核对

1. **版本号**：候选包 `manifest.json` = 0.5.0，基线包 = 0.5.0。Edge 实际加载（`chrome.runtime.getManifest().version`）亦为 0.5.0（quote-note-041-e2e V1 断言佐证）。
2. **新文案**：候选包 `background.js` 含「模型用完了本次输出额度」「只要求总结、概括或提炼视频」「没有提到笔记时不要调用」（各 1 处）；基线包均不含。F1 默认输出常量 32768 与 F2 智谱 Responses 端点判断（`open.bigmodel.cn` + `/api/v1` → `reasoning:{effort:'low'}`）在候选包公共 chunk 中可见。
3. **两包文件差异**（按 sha256 逐文件对比，共 19 文件）：
   - 内容不同：`background.js`（预期，F1–F4 全部在 service worker 侧）；`assets/chunk-DIur0vAe.js` vs `assets/chunk-B9vghUq2.js`（同一公共 chunk，被改模块 chat-budget/llm 等被其引用，重新打包后 hash 名变化，内容含新增预算常量与 reasoning 逻辑）；`assets/offscreen-*.js` 与 `offscreen.html`（仅因 chunk 文件名引用联动更新，两包 offscreen js 逻辑逐字一致，仅 import 路径不同）。
   - 其余全部一致：`manifest.json`、`content.js`、`options.html`、`popup` 相关、各 html、图标、`background.html` 等。
   - 结论：差异模式符合「仅 service worker 相关产物变化」预期，无意外差异。
4. **无头 Edge 加载**：候选包与基线包均加载成功——service worker 启动无报错（console error = none）、`options.html` 可打开（标题「书童 PageSquire · 设置」、根节点存在）。脚本：`.scratch/050-fix-qa-e2e/boot-check.mjs`，截图 `.scratch/050-fix-qa-e2e/boot-options-*.png`。

## B 节：浏览器回归（候选包）

必跑 17 套件，结果如下（通过数/总数为断言级统计；SKIP 计入但不计失败）：

| 套件 | 类别 | 候选包结果 | 基线包结果（仅失败项） | 归因 |
| --- | --- | --- | --- | --- |
| subtitle-chat-test | 必跑 | 5/8（S2、S3、S3b 失败） | S2、S3、S3b 同样失败 | 历史遗留（见 C1） |
| intent-layer-test | 必跑 | 16/19（F3、F13、F17 失败） | F3、F13、F17 同样失败 | 历史遗留（见 C2） |
| retry-idle-test | 必跑 | 10/13（T2、T4、T5a 失败） | T2、T4、T5a 同样失败，数值一致 | 历史遗留/环境（见 C3） |
| tool-status-test | 必跑 | 8/8 通过 | — | — |
| session-switch-stream-test | 必跑 | 13/13 通过 | — | — |
| chat-tabclose-test | 必跑 | 5/5 通过 | — | — |
| subtitle-guard-test | 必跑 | 13/22（A1、A7 失败；B 组 7 项按约束致败） | A1、A7 同样失败；B 组同样 | A1/A7 历史遗留（见 C4）；B 组 SKIP(约束) |
| subtitle-preview-test | 必跑 | 17/17 通过 | — | — |
| native-search-e2e-test | 必跑 | 12/12 通过 | — | — |
| unread-answer-test | 必跑 | 16/16 通过 | — | — |
| msg-edit-test | 必跑 | 10/10 通过 | — | — |
| task-lifecycle-test | 必跑 | 5/5 通过 | — | — |
| session-per-url-test | 必跑 | 11/12（B13 失败） | B13 同样失败 | 历史遗留（见 C5） |
| session-per-tab-test | 必跑 | 23/26（T1a、T9a、T9b 失败） | T1a、T9a、T9b 同样失败 | 历史遗留（见 C5） |
| scroll-follow-test | 必跑 | 33/34（F5 失败） | F5 同样失败（detail 逐字一致） | 历史遗留（见 C5） |
| note-card-e2e-test | 必跑 | **SKIP(约束)** | — | 套件无条件向真实模型端点 `open.bigmodel.cn` 发 probe（内部调用 `readLlmApiKey()` 读 `.env` 并联网），违反「不联网调用真实模型、不读 .env」，故整包未跑 |
| quote-note-041-e2e | 必跑 | 12/12 通过（以套件自带参数 `PS_EXPECT_VERSION=0.5.0` 对齐被测版本） | — | — |

**必跑合计：16/17 套件实际执行，15 个全过或仅历史遗留失败；本轮回归 0 项。**

选跑套件：本轮未执行（必跑覆盖了对话/模型/字幕/笔记/任务全部主链路，时间预算内优先保证必跑与基线归因完整）。跳过的其他脚本：`subtitle-real-test`、`intent-real-smoke`、`opt-login-bili` 及全部 `debug-*`/`opt-*`/`fix*-test`/`rel*-test`/`m1`~`m4-test`/`v12-narrow-test`/`round2-extra-test`（任务指定不跑）。

## C 节：失败归因

规则：候选败 + 基线过 = 本轮回归；候选败 + 基线也败 = 历史遗留/环境。结果：**全部失败项基线同样失败，本轮回归清单为空**。

- **C1 subtitle-chat-test**
  - `S2-system-has-subtitle-block`：断言 system 提示直接含「【引用1｜测试视频（视频字幕）｜…」字幕引用块；两包实际 system 均为新提示词（「…当前页面、字幕、评论与弹幕可能只提供简短目录。需要核实细节时用工具读取原文…」），引用块 0 个。基线包（事故版本）已含该重构 → 套件断言写死了更早版本的旧行为。功能本身可用：S2c 回复正常渲染。源码中 `【引用` 引用块模板已不存在（`src/background/chat.ts`）。
  - `S3-real-pull` / `S3b-empty-session-renamed`：S3 需匿名访问真实 B 站页面并抓取真实字幕（`BV1GJ411x7h7`），字幕未落盘 → 环境依赖失败（无登录态下抓取不到可引入字幕），两包一致。
- **C2 intent-layer-test**
  - `F3-model-subtitle` / `F13-tool-result-feed`：mock 返回 `import_subtitle` 工具调用后字幕未落盘（`sysHasSub=false sub=未落盘`），与 S2 同一链条（system 不再内嵌字幕块、字幕经工具结果回喂后断言点变化），两包一致 → 历史遗留。
  - `F17-refresh-page`：`fresh=false stampOld=true`，页面刷新标记断言不满足，两包一致 → 历史遗留。
  - 注意：F18b 在两包均显示旧文案「模型未返回内容（已自动重试一次）」——符合 F3 修复设计（仅 finish reason = length 走新文案，其余空返保持旧行为）。
- **C3 retry-idle-test**
  - `T2-slow-stream-not-killed`（elapsed=75139ms）、`T4-first-hang-retry-ok`（elapsed=75195ms）、`T5a-card-retry-to-review`（status=ready 而非 review）：基线同跑 elapsed=75198/75370ms、同样 status=ready，数值几乎逐字一致。失败为套件时序预期与实际执行环境（任务串行执行器排队致 elapsed≈75s，超套件 15s 上限）的组合，且 `status=ready` vs 注释预期 `review` 在两包一致出现，属行为在事故基线上已如此 → 历史遗留/环境问题，非本轮引入。
- **C4 subtitle-guard-test**
  - A 组 13 项中 `A1-signed-track-imported`（`sysHasSub=false`，同 C1 引用块断言过时）、`A7-pipeline-junk-rejected`（错误变为「未能确认当前视频的第 2 分 P」而非假字幕拒用文案）两包一致失败 → 历史遗留；A2–A13、A5（零未签名端点命中）全部通过。
  - B 组 7 项（B1–B5、B9、B10）：**SKIP(约束)**。套件无条件调用 `readLlmApiKey()`（会读 `.env`），本轮以 `PS_LLM_KEY=qa-no-real-key`、`PS_LLM_BASE_URL=http://127.0.0.1:9/invalid` 隔离，确保不读 `.env`、不向真实模型端点发包；B 组依赖真实模型作答，故必然失败，不计入缺陷。
- **C5 其余历史遗留**
  - `session-per-url` B13、`session-per-tab` T1a：断言设置页存在 `session-per-tab` 开关（`getByTestId('session-per-tab')`），两包均找不到该控件（`checked=null`）——设置页 UI 已改版（多模型档案改造），套件断言过时。
  - `session-per-tab` T9a/T9b：任务层菜单计数断言与实际任务状态机输出不一致（`count=2/2 dot=true/false`），两包一致。
  - `scroll-follow` F5：`visible=false`（流式期间「未钉住」指示不可见），两包 detail 逐字一致。
- **max_tokens 断言排查**：全部 16 个实际执行的必跑套件中，无任何用例断言请求体 `max_tokens`/`max_output_tokens` 数值，不存在「套件写死 4096 旧值导致假失败」的情形。

## D 节：补充 E2E（F3 空返守卫）

现有 mock 模式可注入「finish reason = length 且正文为零」（自定义 SSE 即可触发，守卫在 SW 流收尾处按 finishReason 分流），故新建 `qa/harness/chat-050-fix-e2e.mjs`：

- **候选包**（`PS_EMPTY_EXPECT=new`）：3/3 通过——模型请求恰 **1 次**（不自动重试）；错误文案为「**模型用完了本次输出额度（4,096 token）**仍没有写出正文，通常是思考占满了额度。可以重发一次、换个问法，或在模型配置里换思考量更少的模型。」，其中 4,096 与捕获请求体 `max_tokens` 一致（mock 模型无窗口配置，按估算窗口 32768 的 1/8 得 4096，符合 F1「随窗口 1/8 缩小」逻辑；真实智谱模型 catalog 带窗口时额度会更大）；文案不含旧「已自动重试一次」。
- **基线包**（`PS_EMPTY_EXPECT=old`）：2/2 通过——模型请求恰 **2 次**（旧行为自动重试一次）；错误文案为旧文案「模型未返回内容（已自动重试一次），请重发或换个问法」，不含新文案。
- 双向对照证明 F3 行为按预期分叉。产物：`qa/shots/chat-050-fix-e2e-{new,old}.png` 及 results.json。

## 进程清理

运行结束后用 PowerShell 检索命令行含 `.scratch\050-fix-qa-e2e` 的 msedge 进程：`killed=0 remaining=0`——所有套件退出时已自行关闭，无残留，未触碰用户浏览器进程。

## `qa/shots` 改动清单

`git status --short qa/shots`：已跟踪文件被更新 **68 个**（各套件截图 `*.png` 与 `*-results.json`，套件正常产物，未自行还原）；新增未跟踪 4 个（本 QA 的 E2E 产物 `chat-050-fix-e2e-{new,old}.png/-results.json`）。另有白盒 QA 并行产物（如 `note-card-unit-results.json`）混于其中，未区分处理。

## 未验证项

- **真实模型端到端表现**：F1/F2/F3 在真实智谱 `glm-5.3-flash` + Responses 协议下的实际请求体（`max_output_tokens`、`reasoning:{effort:'low'}`）与真实思考/正文配比未验证（约束禁止联网调用真实模型）；白盒单测与本轮 D 节 mock E2E 覆盖了逻辑分支。
- **真实 B 站长视频字幕**：7 小时视频、23 万字字幕的分段预算/截断未用真实数据验证（S3 类用例匿名抓取失败为环境依赖）。
- **带登录态场景**：所有套件均用全新无登录态 profile，B 站登录态下的字幕抓取、nav 登录判定未覆盖。
- **ego lite 浏览器**：未触碰、未验证。
- **note-card-e2e-test 全部 10 场景**：因套件无条件 probe 真实模型端点而整体跳过（其中 N2/N3/N4/N6/N8/N9/N10 本身是 mock 用例，但无法绕过前置 probe）。
- **subtitle-guard-test B 组（依据原则作答）**：依赖真实模型，未验证。
- **选跑套件**：`ball-anchor-test` 等 16 个选跑套件未执行。

## 结论（R1）

候选包（0.5.0 修复后构建）在浏览器回归层面**无本轮回归**：必跑 17 套件中 15 个全过或仅历史遗留失败，2 个按约束跳过/部分跳过并已说明；所有失败项经基线对照确认均为历史遗留/环境问题；F3 空返守卫新旧行为经补充 E2E 双向验证符合设计。

---

# R2（补修复测）

## 背景

R1 白盒 QA 发现一般级问题已补修：服务端用 400 拒绝首档输出上限、降档到 1,024 后若仍为「额度耗尽的空返」，提示语额度数字原显示预算值（如 32,768），补修后显示实际生效值。改动仅 service worker 侧（`src/lib/llm.ts` 完成元信息新增 `outputCap` 字段；`src/background/chat.ts` 空返报错改用它），界面/内容脚本/设置页未改。

## 被测对象

| 对象 | 路径 | 说明 |
| --- | --- | --- |
| 新候选包（R2 被测） | `.scratch/050-fix/candidate-dist/` | 2026-12-09 09:28 重新构建（目录内 `background.js`/`assets` mtime 09:27–09:28），版本 0.5.0 |
| 基线包 | `.scratch/050-fix/prefix-dist/` | 与 R1 相同，未变，无需重跑 `old` 对照 |

## R2 完整性核对

- R2 开始与结束时 8 个关键文件 sha256 一致；其中 `llm.ts`=`df67406ba5fb8160…`、`chat.ts`=`003b0a5be630e71b…`（与主控给定一致），`chat-budget.ts`、`chat-long-read.ts`、`chat-output-budget-unit-test.mjs`、`llm-reasoning-effort-unit-test.mjs`、`chat-tool-intent-unit-test.mjs` 五个与 R1 相同。
- **与主控说明的一处出入，如实记录**：`qa/harness/chat-empty-reply-unit-test.mjs` 在 R2 开始时与 R1 不同（R1 `af6438abb3d9ec56…` → R2 `85839eef8bf6f66c…`）。该文件为本 QA 与白盒 QA 均未改动的白盒单测，判断为开发者随 outputCap 补修同步更新（非 QA 侧改动）；R2 结束时保持 `85839eef8bf6f66c…` 不变。
- `git status --short`（除 `qa/shots`）R2 前后一致；`src/` 改动集与 R1 相同（补修源码），QA 未触碰。

## R2 A 节：构建层核对

1. **版本**：新候选包 `manifest.json` = 0.5.0；无头 Edge 实际加载版本 0.5.0。
2. **文案**：`background.js` 三条新文案（「模型用完了本次输出额度」「只要求总结、概括或提炼视频」「没有提到笔记时不要调用」）均在，基线包均无；补修标识 `outputCap` 在新候选包 `background.js` 出现 1 次、基线包 0 次。
3. **与基线逐文件对比**（19 文件）：内容不同仅 4 处——`background.js`（补修+F1–F4）、`assets/chunk-BA_2RQsU.js` vs 基线 `chunk-B9vghUq2.js`（同一公共 chunk，被改模块重新打包致 hash 名变化）、`assets/offscreen-Bm9GgzuT.js` 与 `offscreen.html`（仅 import/script 引用名联动，offscreen 逻辑逐字一致）。其余 15 个文件（`manifest.json`、`content.js`、options/popup 等）哈希全部一致——差异模式仍仅为 service worker 相关产物，无意外差异。
4. **无头 Edge 加载**：SW 启动无报错（console error = none）、`options.html` 可打开（标题与根节点正常）。

## R2 浏览器回归结果

重跑范围：R1 全过的 9 个必跑套件 + `intent-layer-test`（含空返重试 F18b）；R1 有历史遗留失败的 6 个套件不重跑（补修不触及：其失败点为字幕引用块断言过时、真实网络/登录态依赖、设置页控件改版、scroll/任务层菜单断言——均与本轮 outputCap 补修无关），**沿用 R1 结论**：subtitle-chat-test 5/8、retry-idle-test 10/13、subtitle-guard-test 13/22（A1/A7 历史遗留、B 组 SKIP(约束)）、session-per-url-test 11/12、session-per-tab-test 23/26、scroll-follow-test 33/34；note-card-e2e-test 仍 SKIP(约束)。

| 套件 | R2 结果（新候选包） | R1 结果 | 对照 |
| --- | --- | --- | --- |
| tool-status-test | **8/8 通过** | 8/8 | 一致 |
| session-switch-stream-test | **13/13 通过** | 13/13 | 一致 |
| chat-tabclose-test | **5/5 通过** | 5/5 | 一致 |
| subtitle-preview-test | **17/17 通过** | 17/17 | 一致 |
| native-search-e2e-test | **12/12 通过** | 12/12 | 一致 |
| unread-answer-test | **16/16 通过** | 16/16 | 一致 |
| msg-edit-test | **10/10 通过** | 10/10 | 一致 |
| task-lifecycle-test | **5/5 通过** | 5/5 | 一致 |
| quote-note-041-e2e（PS_EXPECT_VERSION=0.5.0） | **12/12 通过** | 12/12 | 一致 |
| intent-layer-test | **16/19**（F3、F13、F17 失败，与 R1 逐项一致；F18a/F18b 通过） | 16/19（同三项） | 一致，无新增失败 |
| chat-050-fix-e2e（本 QA 套件，`PS_EMPTY_EXPECT=new`） | **3/3 通过**（reqs=1 + 新文案含额度数字 4,096 + 无旧文案） | 3/3 | 一致 |

- F18b 在 R2 仍通过且文案为「模型未返回内容（已自动重试一次）」——非 length 空返保持旧文案+重试一次，与补修设计一致；length 空返走新文案（E2E 验证）。mock 场景额度数字仍为 4,096（请求未被 400 拒绝、未触发降档路径，降档后显示实际生效值的分支属白盒单测覆盖范围，浏览器侧可验证的是文案数字取自实际生效 cap 这一数据来源改动未破坏原路径）。
- 失败项归因：intent-layer F3/F13/F17 与 R1 基线对照结论相同（历史遗留，基线同败），本轮无新失败 → **R2 本轮回归清单：空**。

## R2 进程清理与产物

- 结束后检索命令行含 `.scratch\050-fix-qa-e2e` 的 msedge 进程：`killed=0 remaining=0`，无残留。
- `git status --short qa/shots`：被改动已跟踪文件当前共 **23 个**（本轮重跑覆盖的截图与 results.json 正常产物，未还原；R1 期间的 68 个改动在两轮之间已被仓库侧处理，非本 QA 操作）；新增未跟踪 4 个为 `chat-050-fix-e2e-{new,old}.png/-results.json`。

## R2 结论

新候选包（09:28 补修构建）在浏览器回归层面**无本轮回归**：重跑 10 个套件结果与 R1 完全一致（9 个全过 + intent-layer 同样 3 项历史遗留），补修 E2E 3/3 通过；A 节差异模式不变；完整性核对通过。最终结论维持：**通过，无本轮回归**。
