# 独立 QA 报告：0.5.0 对话上下文管理修复（2026-12-08 B 站长视频总结事故）

- 白盒部分独立验证人：与开发者不同上下文的独立 QA
- 日期：2026-12-09（R2 补修复测同日完成）
- 最终结论：**通过（R2 复测通过；无阻断、无严重问题；第一轮一般问题 1 已修复并经反向验证，另有 3 项建议）**

## 1. 被测对象

- 当前工作区源码（分支 `codex/chat-context-management`，未提交），含本轮四项修复：
  - F1 输出预算：`DEFAULT_MAX_OUTPUT` 4_096 → 32_768；首选输出 = min(显式请求 ?? 默认, max(1, floor(窗口/8)))；配置 `maxOutputTokens` 只向下夹紧；分段分析输出预留 1_024 → 8_192（`SEGMENT_OUTPUT_TOKENS`）。
  - F2 低思考档：`isVerifiedResponsesLowEffort(baseUrl)` 白名单（仅 `open.bigmodel.cn` + 路径 `/api/v1`），`protocolPayload` responses 分支带 `reasoning:{effort:'low'}`；`fitsLlmRequest` 与实际发送共用同一份请求体。
  - F3 空返守卫：`emptyReplyError(finishReason, retried, outputTokens)`；`length` 且零正文不重试、报明额度新文案；`'stop'/null` 保持重试一次旧文案；detached 路径同样生效。
  - F4 工具意图：`SYSTEM_PROMPT` 增加「只总结=提问」规则；`convert_video_to_note` 描述收窄并删除「总结视频成笔记」触发说法；两者改为 `export`。
- 修复前留底：提交对象 `4d3bbf0`（`refs/snapshots/050-prefix`），已 `git archive` 导出至 `.scratch/050-fix-qa-white/prefix-src/`（依赖沿目录向上解析仓库根 `node_modules`，无任何链接）。
- 收尾说明（主控于提交后补记）：QA 期间源码尚未提交；现已在基线提交 `fe36a5a` 之上按功能提交为 `6273796`（F1 输出预算）、`4ab34a5`（F2 低思考档）、`33b94cd`（F3 空返守卫）、`9ebd556`（F4 工具意图）。快照引用 `refs/snapshots/050-prefix` 与 `.scratch/` 下的导出树均已清理；该快照的树与基线提交 `fe36a5a` 完全相同，复现反向验证请改用 `git archive fe36a5a`（R2 的补修前源码则由 `4ab34a5` 的 `llm.ts` 加 `9ebd556` 的 `chat.ts` 去掉 outputCap 一行还原）。
- 全程未联网、未调用真实模型、未读取 `qa/harness/.env`、未启动浏览器；所有模型响应为合成 SSE 夹具 + stub fetch（对非模型域名一律抛错防泄漏联网）。

## 2. 完整性核对

### 开始（sha256）
| 文件 | sha256（前 16 位） |
|---|---|
| src/lib/chat-budget.ts | def6ff6cb0de77f7… |
| src/lib/chat-long-read.ts | 37bb3fea722e35fe… |
| src/lib/llm.ts | e6251428bc59314a… |
| src/background/chat.ts | b148e678771b1115… |
| qa/harness/chat-output-budget-unit-test.mjs | a6060ce52737e620… |
| qa/harness/llm-reasoning-effort-unit-test.mjs | 2ef6773241d5acb4… |
| qa/harness/chat-empty-reply-unit-test.mjs | af6438abb3d9ec56… |
| qa/harness/chat-tool-intent-unit-test.mjs | 4946eadc9371082f… |

### 结束
8 个文件 sha256 与开始完全一致；`git status --short` 相比开始仅新增：
- `?? qa/harness/chat-050-fix-qa.mjs`（本 QA 新建套件）
- `?? qa/INDEPENDENT_QA_0.5.0_FIX_2026-12-09.md`（本报告）
- `qa/shots/` 下大量 M（另一位 QA 浏览器套件的截图/结果；其中 `note-card-unit-results.json` 亦为 D 节 `note-card-unit-test` 套件自身写出，属该套件固有行为）
- `src/` 下无任何内容变化（修改过的文件清单与开始一致）。
- 中途曾写入并已删除的临时探针脚本位于 `.scratch/050-fix-qa-white/`（probe-ladder-empty*.mjs，用完即删）。

## 3. A 节：四个新套件复跑与审查

| 套件 | 命令 | 结果 | 通过/失败 |
|---|---|---|---|
| chat-output-budget-unit-test | `node qa/harness/chat-output-budget-unit-test.mjs` | 通过，rc=0 | 8 节连续断言全过 |
| llm-reasoning-effort-unit-test | 同上 | 通过，rc=0 | 28 pass / 0 fail |
| chat-empty-reply-unit-test | 同上 | 通过，rc=0 | 6/6 用例 |
| chat-tool-intent-unit-test | 同上 | 通过，rc=0 | 5/5 用例 |

### 审查结论
- **chat-output-budget-unit-test**：断言设计数学化（窗口/输入/输出上限/显式请求四维组合的不变量扫描 441 例 + `inputTokens` 随 `maxInputTokens` 单调性细扫 >10 万步），无恒真断言；第 7 节用真实 `streamChat` + 假 fetch 断言三协议上限字段等于 `budget.outputTokens`，第 8 节断言分段请求 `max_tokens=8_192` 且 3 段全送达。夹具与真实流程一致。注意点：估算窗口（32_768）经 1/8 缩放后输出恰为 4_096，与事故旧默认数值相同但语义不同（窗口缩放结果），套件断言本身正确。
- **llm-reasoning-effort-unit-test**：白名单 11 例穷举（含大写主机、末尾斜杠、coding 端点、裸域名、z.ai/OpenAI/MiniMax/DeepSeek/Kimi 负例、空串与非法 URL 不抛异常）；R4/R6 用「strip reasoning 后逐字段 deepEqual」证明非白名单端点无任何新增字段；P1–P5 以输入长度边界反证 `reasoning` 字段确实计入预算校验（同一请求在智谱版被拒、z.ai 版放行、放大预算后放行）。覆盖缺口：未对智谱版断言除 reasoning 外的字段逐项不变（隐含在 deepEqual 中，可接受）。
- **chat-empty-reply-unit-test**：端口级真实 agent loop（假 port + 假存储 + stub fetch）；明确断言 chat.start 载荷里的会话用户消息进入了请求体（夹具与真实流程一致的关键证据）；断言文案额度数字与请求 `max_tokens` 同源；覆盖 responses 协议 `response.incomplete` 解析与 detached（关页续答）落盘。覆盖缺口：未覆盖「工具回喂轮之后的空返」（守卫代码同分支，但回喂轮 `acc` 重置后的判定值得独立验证——本 QA 独立套件已补，见第 5 节用例 4）。
- **chat-tool-intent-unit-test**：纯结构断言（文案存在性 + 负向「不得回潮」+ emoji 检查且对系统提示中刻意保留的反例示范做了先锚定再豁免）。模型真实工具选择行为超出白盒范围，文件头已如实声明。断言均非恒真。

四个套件均以退出码判定成败，未发现「打印 PASS 但未执行断言」的结构性问题（B 节在修复前源码上的失败进一步证明断言真实生效）。

## 4. B 节：修复前反向验证（开发者四套件 × prefix-src）

导出命令：`mkdir -p .scratch/050-fix-qa-white/prefix-src && git archive 4d3bbf0 | tar -x -C .scratch/050-fix-qa-white/prefix-src`，四套件复制至 `prefix-src/qa/harness/` 后运行（全部退出码 1）：

| 套件 | 修复前失败点（首个致命断言/异常） | 修复前实际值 |
|---|---|---|
| chat-output-budget-unit-test | `assert.equal(budget.outputTokens, 32_768)` 失败 | 4_096（`DEFAULT_MAX_OUTPUT=4_096`） |
| llm-reasoning-effort-unit-test | `isVerifiedResponsesLowEffort is not a function` | 函数不存在（无白名单实现） |
| chat-empty-reply-unit-test | 4 FAIL / 2 PASS：① `emptyReplyError` 不存在；② length+零正文发出 **2** 次请求（盲目重试）≠1；③ responses 同样 2 次；④ detached 落盘旧文案「模型未返回内容（已自动重试一次），请重发或换个问法」 | 旧守卫不区分 finishReason，一律重试一次 |
| chat-tool-intent-unit-test | `CHAT_TOOLS` 未导出（undefined） | `SYSTEM_PROMPT`/`CHAT_TOOLS` 非导出；旧描述含「总结视频成笔记」 |

修复前 PASS 的两条（'stop' 重试旧文案、length 非空正文 truncated）与修复后行为一致，反向印证夹具真实。

## 5. C 节：独立白盒套件 `qa/harness/chat-050-fix-qa.mjs`

- 命令：`node qa/harness/chat-050-fix-qa.mjs`；**当前源码 10/10 PASS，rc=0**。
- 设计视角与开发者套件独立：以「事故场景应当被修好」为纲，端口级复演 + 预算边界 + 降档阶梯 + 端点纯净性。夹具要点：`registerChatPort` 驱动真实 agent loop；智谱 Responses 事故同款配置（`open.bigmodel.cn/api/v1` + `glm-5.3-flash` + 无 limits）；用 `createSubtitleSource` 生成 200 条字幕直接种入 `chat.start` 载荷的 `session.subtitleSource`（与 `import_subtitle` 的缓存命中路径 `subtitleMatchesPage` 一致，不触发网络抓取）；namespace import 保证在修复前源码上可加载（失败落在断言而非加载错误）。

### 用例与结果（当前源码）
1. **事故重演（端口级）**：第一轮模型调 `import_subtitle(scope:'full')` → 断言第一轮 `max_output_tokens=32768`、`reasoning.effort='low'`、注入工具定义；回喂轮（第二轮）`max_output_tokens=32768`、`reasoning` 仅含 `{effort:'low'}`、请求体 `input` 含 `function_call`/`function_call_output` 且 JSON 串包含全量字幕正文标志性句；模型正常回答 → `done`、正文正确、无 `incomplete` 标记；**全程 `ps.tasks`（索引 + `ps.t.*` 记录键）为 0**（全量读字幕未产生转笔记任务）。
2. **额度耗尽只发一次**：`response.incomplete + max_output_tokens` 零正文 → 仅 1 次请求、`error` 事件、F3 新文案逐字匹配、文案中「32,768」与请求 `max_output_tokens` 数值一致。
3. **'stop' 零正文**：重试一次（共 2 次请求）后报旧文案（逐字）。
4. **工具回喂轮空返守卫**（开发者套件缺口）：回喂后连续两次 'stop' 空返 → 共 3 次请求（工具轮 + 文字重试一次上限）、旧文案、无任务新增。
5. **预算边界**：窗口 24_000 无 `maxOutputTokens` 时分段请求输出 = min(8_192, 3_000) = 3_000 且分段流程跑完出结果；窗口 24_000 + `maxOutputTokens` 2_000 时分段输出 = 2_000；`maxOutputTokens=1_024` 对话请求输出 1_024、`999_999` 不抬高默认（仍 32_768）；窗口 128_000 输出 16_000 且 输入+输出+安全余量 = 128_000（恰好铺满）。
6. **补充**：Responses 首档 32_768 被 400（错误指名 max_output_tokens）拒绝后降档 1_024 仍正常完成（共 2 次请求）；非智谱端点（api.z.ai）Responses 请求体无 `reasoning` 字段，chat-completions 请求体字段白名单恰为 `model/messages/stream/reasoning_effort/max_tokens`（本次修复零新增）。

### 修复前反向验证（整文件复制到 prefix-src，rc=1：7 FAIL / 3 PASS）
| 用例 | 修复前结果 | 失败点（实际值） |
|---|---|---|
| 1 事故重演 | FAIL | 第一轮 `max_output_tokens` 实际 **4_096** ≠ 32_768 |
| 2 额度耗尽 | FAIL | 实际发出 **2** 次请求 ≠ 1 次 |
| 3 'stop' 旧文案 | PASS | 旧行为保持（预期一致） |
| 4 回喂轮空返 | PASS | 旧行为保持 |
| 5a 24_000 分段 | FAIL | 首个分段请求 `max_tokens` 实际 **1_024**（`SEGMENT_OUTPUT_TOKENS` 未提升，经请求层断言抛出后被 `analyzeLongArticle` 失败兜底吞掉，最终以「0 次分段请求」呈现）≠ 3_000 |
| 5b 24_000+2_000 分段 | FAIL | 同上机制，实际 1_024 ≠ 2_000 |
| 5c 1_024 / 999_999 | FAIL | `resolveChatBudget` 实际 **4_096** ≠ 32_768 |
| 5d 128_000 | FAIL | 输出实际 **4_096** ≠ 16_000 |
| 6a 降档阶梯 | FAIL | 首档实发 4_096 未被夹具的 400（仅对 32_768 拒绝）拦截，1 次请求即成功 ≠ 2 次 |
| 6b 非智谱无多字段 | PASS | 旧行为保持 |

## 6. D 节：相关纯 node 套件回归（均独立进程，均 rc=0）

| 套件 | 结果 | 备注 |
|---|---|---|
| chat-context-budget-qa | RESULT PASS | |
| chat-context-050-qa | 21/21 pass | |
| chat-sources-unit-test | PASS | |
| bili-feedback-unit-test | 19/19 | |
| video-feedback-context-test | 4/4 PASS | |
| note-card-unit-test | 98/98 | 自写 `qa/shots/note-card-unit-results.json`（套件固有行为） |
| subtitle-login-unit-test | PASS | |
| deepseek-route-regression-test | PASS | 自写 `.scratch/qa-deepseek-route-bundle.mjs`（套件自身行为） |
| llm-ladder-test | 6/6 | 覆盖 400 降档重试 |
| llm-protocol-test | PASS | 依赖 `.scratch/llm-protocol-test.mjs` |
| llm-connection-stream-test | PASS | 同上 |
| native-search-protocol-test | PASS | 依赖 `.scratch/qa-native-search-llm.mjs` |
| native-search-history-test | PASS | 依赖 `.scratch/qa-native-search-chat.mjs` |

三个辅助 bundle 新鲜度核对：mtime 2026-12-09 08:45，内容含 `isVerifiedResponsesLowEffort`、`DEFAULT_MAX_OUTPUT = 32768`、`SEGMENT_OUTPUT_TOKENS = 8192`，与当前源码一致；未覆盖、未重建。

## 7. 问题清单（按严重度）

**阻断**：无。
**严重**：无。

**一般**
1. **降档成功后「额度耗尽」文案的额度数字口径失真**（**状态更新：已修复，见 R2 第 10 节**）。复现：模型首档 32_768 被服务端 400（错误指名 max_output_tokens）拒绝 → 降档以 1_024 发送成功 → 该档返回 `length` 且正文零字。实际行为正确（不重试、报 error、文案给出建议），但文案显示「模型用完了本次输出额度（**32,768** token）…」，与实际最后一次请求的输出上限（1,024）不符——`emptyReplyError` 传入的是 `budget.outputTokens`（`src/background/chat.ts:1428`），而降档发生在 `streamOtherProtocol`/`streamChat` 内部（`src/lib/llm.ts`，caps 阶梯），实际档位未回传。影响：数字可能显著大于真实额度，轻微误导用户判断；触发需同时满足「首档被 400 拒 + 低档可用 + 低档内思考耗尽额度」，现实概率低。证据：临时探针（已删）复现「发送序列 32768 → 1024、文案数字 32,768」。建议：让 streamChat 回传实际生效档位，或将文案措辞与 `budget.outputTokens` 解耦。

**建议**
2. `chat-tool-intent-unit-test` 只能证明提示词/工具描述的文案结构，模型实际是否不再把「总结视频」误判为转笔记无法在白盒内证明（文件头已声明；浏览器端到端验证属另一位 QA 范围）。
3. `chat-empty-reply-unit-test` 未覆盖「工具回喂轮之后」的空返场景；本 QA 独立套件用例 4 已补并验证守卫在续答轮同样只重试一次。
4. `isVerifiedResponsesLowEffort` 的「low 档实测思考 9 token」依据来自代码注释（开发者的真实模型实测），白盒只能验证请求体形态与白名单边界，无法复核真实模型行为（列入未验证项）。

## 8. 未验证项（如实列出）

- 真实智谱 `glm-5.3-flash` 在 `reasoning:{effort:'low'}` 下的实际思考量与正文产出（真实模型行为，白盒范围外）。
- 真实模型的工具选择：`SYSTEM_PROMPT`/`convert_video_to_note` 新文案能否消除「为整个视频做总结 → 误转笔记」的误判（需真实模型/浏览器端到端）。
- ego lite 浏览器环境下的端到端表现（浮窗 UI、detached 落盘、MV3 SW 生命周期）。
- 服务端真实 400 行为（智谱 code 1210 等）与真实 SSE 流的边界形态（分块、多事件合并）仅以合成流模拟。
- 非 `en-US` locale 下 `toLocaleString('en-US')` 的千分位显示（代码显式指定 en-US，风险极低，未单独验证）。
- `qa/shots/` 的截图变化由另一位 QA 的浏览器套件产生，本 QA 未校验其内容。

## 9. 本次 QA 产物

- 新套件：`qa/harness/chat-050-fix-qa.mjs`（R2 后：当前源码 12/12 PASS rc=0；第一轮 prefix 上 7 FAIL / 3 PASS rc=1；补修前树 prefix-r2 上 2 FAIL / 10 PASS rc=1）
- 本报告：`qa/INDEPENDENT_QA_0.5.0_FIX_2026-12-09.md`
- 临时目录：`.scratch/050-fix-qa-white/`（prefix-src / prefix-r2-src 导出树 + 套件副本；临时探针与调试脚本已删除）
- 未修改任何产品代码与既有测试文件；未执行任何 git 写操作。

## 10. R2（补修复测）

### 10.1 补修说明与审查

**补修内容**（相对第一轮仅三个文件变化）：
- `src/lib/llm.ts`：`StreamDoneMeta` 新增可选 `outputCap?: number`＝最终成功那次请求实际发出的输出上限；`streamOtherProtocol`（含搜索被拒后同档重发）与 `streamChat`（SSE 主路径 + 非流式兜底）共 3 处 `onDone` 带出（`outputCap === undefined` 时字段完全不出现）；请求体、降档阶梯、`onError`/`onAbort` 未改动（`git diff --no-index .scratch/050-fix/commit-split/llm.f2-only.ts src/lib/llm.ts` 核对）。
- `src/background/chat.ts:1429`：空返额度数字改为 `emptyReplyError(..., outcome.meta.outputCap ?? budget.outputTokens)`。
- `qa/harness/chat-empty-reply-unit-test.mjs`：6 条 → 12 条（三协议 outputCap、两协议降档 outputCap、两协议降档后 length 零正文报 1,024、detached 降档落盘）。

**副作用审查结论：无副作用**。`git diff --no-index` 确认 llm.ts 差异仅限上述内容；排查全部 meta 消费点：
- `src/lib/pipeline.ts`（`llmOnceEx`）：`onDone: (full, meta) => { result = { text: full || acc, finishReason: meta.finishReason }; }` —— 字段挑取，`LlmOnceResult` 只含 text/finishReason，不透传 meta；
- `src/lib/chat-long-read.ts`（`runSummarize`）：只用 `meta.finishReason`；
- `src/background/chat.ts`：`doneMeta` 各处只挑 `finishReason`/`responsesOutput`/`search` 使用；发往前端的 `search.meta` 是 `SearchTrace`，与 `StreamDoneMeta` 无关；会话落盘 `persist(...)` 只挑 role/content/ts/mid/error/incomplete/search 字段，meta 不落盘；
- `src/options/App.tsx`、`src/popup/App.tsx`：无 `onDone`/meta 使用；
- 全仓库无对 meta 的 deepEqual / 整体解构 / 序列化；新字段为可选且缺省时不出现在对象里。

补修语义核对：未降档时 `outputCap === budget.outputTokens`（首档即命中）；末档省略上限参数时 `outputCap` 缺省、chat.ts 回退 `budget.outputTokens`；搜索被拒重发记录同一档。语义正确。

### 10.2 完整性核对（R2）

开始（与主控提供一致）：
| 文件 | sha256 前 16 位 |
|---|---|
| src/lib/chat-budget.ts | def6ff6cb0de77f7 |
| src/lib/chat-long-read.ts | 37bb3fea722e35fe |
| src/lib/llm.ts | **df67406ba5fb8160**（变） |
| src/background/chat.ts | **003b0a5be630e71b**（变） |
| qa/harness/chat-output-budget-unit-test.mjs | a6060ce52737e620 |
| qa/harness/llm-reasoning-effort-unit-test.mjs | 2ef6773241d5acb4 |
| qa/harness/chat-empty-reply-unit-test.mjs | **85839eef8bf6f66c**（变） |
| qa/harness/chat-tool-intent-unit-test.mjs | 4946eadc9371082f |

结束：8 个文件与上述完全一致；`git status --short`（排除 `qa/shots/`）相比 R2 开始仅新增本报告的 R2 修改（我的两个既有文件的更新）与另一位 QA 的产物（`qa/harness/chat-050-fix-e2e.mjs`、`qa/INDEPENDENT_QA_0.5.0_FIX_E2E_2026-12-09.md`，忽略）；`src/` 下无本 QA 造成的变化。

### 10.3 套件结果（全部独立进程）

| 套件 | 命令 | 结果 |
|---|---|---|
| chat-output-budget-unit-test | `node qa/harness/chat-output-budget-unit-test.mjs` | PASS，rc=0 |
| llm-reasoning-effort-unit-test | 同上 | 28 pass / 0 fail，rc=0 |
| chat-empty-reply-unit-test（12 条新版） | 同上 | RESULT PASS，rc=0 |
| chat-tool-intent-unit-test | 同上 | RESULT PASS，rc=0 |
| chat-050-fix-qa（12 用例） | 同上 | **12/12 PASS，rc=0** |
| D 节 13 个回归（chat-context-budget-qa、chat-context-050-qa、chat-sources-unit-test、bili-feedback-unit-test、video-feedback-context-test、note-card-unit-test、subtitle-login-unit-test、deepseek-route-regression-test、llm-ladder-test、llm-protocol-test、llm-connection-stream-test、native-search-protocol-test、native-search-history-test） | 逐个独立进程 | **13/13 rc=0**（`.scratch/` 三个辅助 bundle 为主控 09:27 生成，未覆盖） |

### 10.4 新用例与反向验证

`qa/harness/chat-050-fix-qa.mjs` 由 10 条扩至 **12 条**（文件头清单与结尾总数同步更新），新增：
- **R2 端口级**（用例 11）：智谱 Responses 事故配置（预算 32,768）下，首档 32,768 被 400（错误指名 max_output_tokens）拒绝 → 降档 1,024 → `response.incomplete(max_output_tokens)` 零正文 → 断言恰 2 次请求（第一次 `max_output_tokens=32768`、第二次 `=1024`）、终止事件 error、文案为「…（**1,024** token）…」且数字与第二次请求的实际上限一致。
- **R2 请求层**（用例 12）：`streamChat` 层断言 `meta.outputCap` 带出——未降档 = 32,768；responses 降档后 = 1,024；chat-completions 同构降档后 = 1,024（首档 `max_tokens=32768` 被 400 拒、第二档 1,024）。

夹具备注：chat-completions 的 400 错误措辞按协议区分（`max_tokens`…），因为产品对 chat-completions 的降档阶梯只识别 `max_tokens`/`max_completion_tokens` 字样（与真实服务端及开发套件夹具同口径）；首版夹具对两协议都写 `max_output_tokens` 导致 chat-completions 分支不降档，属夹具错误、非产品缺陷，已修正。

**补修前反向验证**：从 `git archive 4d3bbf0` 导出树构造「第一轮 QA 时源码」（`.scratch/050-fix-qa-white/prefix-r2-src/`）——`chat-budget.ts`/`chat-long-read.ts`/`chat-sources.ts` 取当前工作区版本，`llm.ts` 用补修前副本 `llm.f2-only.ts`，`chat.ts` 用当前文件还原 `outcome.meta.outputCap ?? budget.outputTokens` → `budget.outputTokens`（删除补修注释）。还原后哈希 `b148e678771b1115`（chat.ts）与 `e6251428bc59314a`（llm.ts）与第一轮记录完全一致，证明构造无误。运行结果 **2 FAIL / 10 PASS（rc=1）**：

| 用例 | 失败点 | 补修前实际值 |
|---|---|---|
| R2 端口级 | 文案额度数字断言 | 「模型用完了本次输出额度（**32,768** token）…」≠ 期望的 1,024（即第一轮发现的失真） |
| R2 请求层 | `meta.outputCap` 断言 | **undefined**（字段不存在）≠ 32,768 |

其余 10 条用例（含降档后正常完成的用例 9）在补修前树上全部通过——证明补修只影响空返文案数字与 meta 字段，未改变降档行为本身。

### 10.5 原问题状态更新与 R2 新发现

- **一般 1（降档后空返文案额度数字失真）：已修复（R2 验证）**。当前源码上文案数字与实际生效档位一致，且反向验证证明新用例在补修前确实失败。
- **R2 新发现问题：无**。补修无副作用（见 10.1）；开发套件 12 条与我的 12 条全部通过；13 个回归全通过。
- **建议项 2/3/4** 状态不变（建议 3 已由开发套件 12 条版本与我的用例 4 双重覆盖）。

### 10.6 R2 剩余未验证项

- 第一轮第 8 节全部未验证项继续有效（真实模型 low 档表现、真实模型工具选择、ego lite 浏览器端到端、真实服务端 400/SSE 边界形态）。
- 补充：真实服务端在 chat-completions 下对过大 `max_tokens` 的 400 错误措辞（是否恰好含 `max_tokens`/`max_completion_tokens` 字样）依据既有 `llm-ladder-test` 所测行为，未用真实服务端复核；`outputCap` 在「末档省略上限参数」场景（caps 阶梯第三档）走 chat.ts 回退分支的正确性由代码审查与类型保证，未单独构造端口级用例（`emptyReplyError` 纯函数路径已被开发套件用例 1 覆盖）。
