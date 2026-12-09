# 0.5.0「对话上下文按需加载」验证报告

- 分支：`codex/chat-context-management`
- 生成时间：2026-12-09（2026-12-10 主控复核并汇总）
- 负责分工：一（白盒自动断言）、二（界面级复跑）、三～四（真实模型实验）由三个子 Agent 分别完成；结论、口径修正与第五节由主控复核后写入。

## 结论（主控汇总，2026-12-10；三个子 Agent 的结果均经主控复跑或逐项核对）

1. **0.5.0 的「对话上下文按需加载」成立。** 白盒 7/7、界面级 25/25（主控各复跑一次，结果一致），反向验证 7 项全部生效。锁定的事实：新轮次请求里没有上一轮及更早的工具消息；资料原文不跨轮（字幕原文只在读取的那一轮和主动重读的那一轮出现）；资料在【资料目录】只占 1 条且不含正文；需要时能重新读到（字幕走 `import_subtitle` 命中会话缓存，零网络请求）；历史问答主干按预算全量保留；刷新页面后不泄漏。
2. **一个与任务描述不同的实现细节（不影响目标）**：`read_chat_reference` 读不到字幕原文（它只有「问答文字」和「网页来源」两支）；字幕的重读工具是 `import_subtitle`。
3. **搜索对照：把整份搜索记录回放换成「搜索结果清单常驻」，没有观察到追问答得更差。** 7 个「答案只在搜索记录里」的问题各问 2 变体 × 2 次：现状回放 13/14 命中，清单常驻 14/14 命中，编造均为 0，耗时持平，平均输入 token 10,683 → 4,806。样本量小（1 个搜索会话、1 个模型），结论只能表述为「未观察到变差」，不是「清单更好」。
4. **服务端不会因为收到回放条目而重新挂上网页正文**（单来源、单问题的判别）：只在网页全文里的细节，带回放也答不出。也就是说整份回放换不来摘要之外的信息。
5. **第 3 项的形态建议（主控）**：采用「清单常驻 + 保留那一轮的回答文字 + 完整搜索记录按需读取」。实验里的「清单」变体连回答文字也去掉了，但回答文字属于用户已定不改的「历史问答主干」，产品里应保留。按此前 25 个搜索轮的真实重放构成估算：只留清单约省 79% 的回放体积，清单 + 回答约省 57%。本实验测得的「输入 token 省 55%」是只留清单、且该会话思考很少时的数字，口径不同，不宜直接外推（见第四节「口径修正」）。
6. **用量估算偏保守**：书童本地的 token 估算高于服务端实际计费，4 个中文为主的小请求里约高 2.2 倍，较大的搜索回放请求里约高 15%。方向安全（不会超预算），代价是分段、降级可能提前触发。是否校准另议。

## 一、白盒自动断言（Agent A）

### 1.1 方法与覆盖

- 脚本：`qa/harness/chat-on-demand-verify-qa.mjs`（纯 Node，不联网、不开浏览器）。
- 做法：esbuild 内存打包真实 TS 模块（`src/background/chat.ts`、`src/lib/llm.ts`、`src/lib/chat-budget.ts` 等，做法同 `chat-context-050-qa.mjs`），经真实 chat Port 走完整 agent loop（工具执行、tail 回喂、落盘），再用真实 `buildLlmMessages` / 真实协议序列化捕获每一轮实际请求体。
- 对话夹具：5 轮、同一会话、B 站视频页（`BV1OND050QA`），字幕 150 行、每行唯一哨兵 `⟦SUB-L0001⟧…⟦SUB-L0150⟧`（共 7,082 字符）；预算 `contextWindow=128000 / maxInputTokens=96000 / maxOutputTokens=4096`。
  - T1 读字幕（`import_subtitle` full → 工具回喂大段原文 → 总结）
  - T2 追问（不调工具直接答）
  - T3 无关闲聊
  - T4 回查（`import_subtitle` 再次读取，命中会话缓存）
  - T5a 出笔记卡片（`present_note_draft`，终态 done 带 note）→ T5b 存入（`save_note`，终态回执落盘）
  - TX（证据性附加轮，不计入 5 轮主对话）：`read_chat_reference(turn=1)`，用于核实字幕原文的回查工具归属（见 1.5）。
- 结构判定不依赖字符串猜测：chat-completions 形态检查 `messages[].role==='tool'` / `assistant.tool_calls`；responses 形态检查 `input[].type==='function_call' / 'function_call_output'`。

### 1.2 结构级断言结果（7/7 通过）

逐条 id / pass / detail 见 `qa/shots/chat-on-demand-verify-results.json`。摘要：

| id | 内容 | 结果 |
|---|---|---|
| F1-fixture-sentinels-in-T1-tail | 造数有效：T1 续答请求的 tail 工具消息含全部 150 个唯一哨兵（工具消息 8,351 字符） | PASS |
| S1-no-stale-tool-messages | 新轮次请求（T2/T3/T4#0/T5a/T5b）均无 `role:'tool'` 或 `assistant.tool_calls` 痕迹；T1#1/T4#1 的工具痕迹全部属于本轮且 `tool_calls` 与 `role:'tool'` 严格配对 | PASS |
| S2-subtitle-not-carried-across-turns | T2/T3/T4#0/T5a/T5b 请求体中字幕哨兵出现均为 0 次；T1 tail（本轮回喂）与 T4#1（主动回查）按规则允许 | PASS |
| S3-subtitle-single-catalog-entry | 各新轮次请求目录中字幕恰占 1 条（「按需加载验证样本访谈（BV1OND050QA / P1）已缓存 150 条字幕…」），含「当前 B 站页面可按需尝试读取字幕、弹幕和评论」工具提示，目录不含字幕正文 | PASS |
| S4-reread-rediscovers-subtitle | T4 经真实 `import_subtitle` 命中会话缓存（`subtitleSource`）路径，工具输出再现全部 150 个哨兵；T4 期间 B 站网络请求数 = 0（证明是缓存回读而非重新抓取） | PASS |
| S5-history-qa-retained | T3 请求含 T1、T2 的提问与回答全文；T5a 含 T1–T3；T5b 含 T1–T4（纳入 6 个历史提问组） | PASS |
| S1R-responses-form-no-stale-tool-items | responses 协议形态下，新轮次请求 `input` 中无 `function_call` / `function_call_output` 项（`web_search_call` 原样回放属已知例外⑤，不计入） | PASS |

### 1.3 反向验证（2/2 通过，`--self-check` 可单独触发）

| id | 注入的违规 | 期望与实测 |
|---|---|---|
| SC1 | 向 T2 历史请求注入上一轮 `assistant.tool_calls(call_T1)` + `role:'tool'(call_T1)` 消息 | S1 判定报出 2 条违规（tool_calls 与 tool 消息各 1）——断言真实生效 |
| SC2 | 向 T2 请求的【资料目录】字幕条目后追加 150 行字幕全文（含哨兵） | S3「目录哨兵数=0」失败（实测 150）、S2「全 body 哨兵数=0」失败（实测 150）——断言真实生效 |

### 1.4 例外①～⑤量测（只量不断言）与每轮体量

主对话每轮请求（chat-completions）：

| 轮次 | 请求总字符 | 估算输入 token（`estimateInputTokens`） | 纳入历史提问组 | 哨兵数 | 本轮 tail 工具消息字符 |
|---|---|---|---|---|---|
| T1#0 | 6,065 | 4,966 | 1 | 0 | 0 |
| T1#1 | 14,849 | 13,554 | 1 | 150 | 8,351 |
| T2 | 6,286 | 5,153 | 2 | 0 | 0 |
| T3 | 6,391 | 5,226 | 3 | 0 | 0 |
| T4#0 | 6,496 | 5,300 | 4 | 0 | 0 |
| T4#1 | 15,209 | 13,831 | 4 | 150 | 8,351 |
| T5a | 6,604 | 5,378 | 5 | 0 | 0 |
| T5b | 7,201 | 5,872 | 6 | 0 | 0 |

对照可见：T2/T3/T5 等新轮请求回落到 6.3k 字符量级（约为 T1 续答轮的 42%），字幕原文（8,351 字符）仅在 T1 轮内与 T4 主动回查时出现。

例外逐项数字：

| 例外 | 出现轮次 / 条件 | 字符数 | 占该轮请求比例 | 说明 |
|---|---|---|---|---|
| ① 终态工具回执随历史重发 | T5b 落盘为最终回复（`save_note` 回执「已存入 Obsidian：…」，36 字符）；T5 为最后一轮，5 轮内无后续请求重发 | 回执 36；后续重发 0 | 0 | 代码路径：`finishWithReceipt`（chat.ts:1119-1139、1521-1527）把终态回执作为 assistant 文本落盘，之后随历史组重发。本对话未构造 T5 之后的第 6 轮，故重发实测为 0 |
| ② 当前页正文每轮自动带（≤12000 字符） | B 站分支：T1–T5 全部 8 次请求中【当前页面正文】块出现 0 次（符合「B 站页不带」） | 0 | 0 | 普通网页分支（旁支独立会话）：stamp 正文 9,758 字符（`STAMP_TEXT_LIMIT=12000` 内）→ system 自动携带【当前页面正文】块 9,772 字符，占该轮请求 62.2%，尾标完整到达 |
| ③ 默认目标笔记卡片全文进 system | 仅 T5b（会话首张卡片出现于 T5a 之后）；T1–T4 及 T5a 的 8 次请求中出现 0 次 | T5b 中卡片清单块 1,060 + 默认卡片全文块 55（fixture 卡片正文 33 字） | 全文块占 0.8% | fixture 卡片正文较短，比例随真实卡片体量线性放大；预算不足时先去全文、再去整块（chat.ts:926-930） |
| ④ 引用追问选段随旧轮重发 | 旁支独立会话第 3 轮请求（历史为第 2 轮带 quotes 的消息） | 引用块 283 字符随历史重发 | 4.4% | `conversationGroups` 对每条 user 消息拼 `formatQuoteFollowups`（chat.ts:842），不限于最新一条 |
| ⑤a `search.output` 跨轮回放（预算内全额） | 旁支 responses 会话第 2 轮请求（同服务同模型） | 存盘 output JSON 256 字符 → 回放 256 字符（含 1 个 `web_search_call` + 1 个 `message` 项） | 4.1% | 条件 `canReplaySearchOutput`（chat.ts:821-829）：responses 协议 + 同 provider + 同模型 |
| ⑤b `search.output` 超预算降级 | 旁支 responses 会话第 2 轮请求，存盘 output JSON 63,611 字符 > 36,000 预算 | 降级为【先前搜索摘要】448 字符，原文 0 字符进入请求 | 6.8% | 预算 `SEARCH_REPLAY_BUDGET=36000`（chat.ts:801），超出后降级为可读来源摘要（chat.ts:859-874） |

### 1.5 与「已知例外」描述不一致之处（逐条给 文件:行号 证据）

1. **T4 回查工具归属：任务描述说「模型调 `read_chat_reference` 把字幕再读一次」，实际实现中字幕原文不在 `read_chat_reference` 可读范围；字幕的回查工具是 `import_subtitle`（命中会话缓存）。**
   - `read_chat_reference` 只有两个读取分支（`src/background/chat.ts:645-681`）：`turn` → `conversationGroups(session)[turn-1]`，而 `conversationGroups` 只产出 user/assistant 的文本消息（`chat.ts:837-857`），不含任何工具输出；`source` → `pageReferences(session)[source-1]`，而 `pageReferences` 调 `collectSources(session.messages, session.pinnedSources, undefined, Infinity)`（`chat.ts:797-799`），第三个参数 subtitle 传 `undefined`，字幕不在页面清单里。
   - 实测（TX 证据轮）：`read_chat_reference(turn=1)` 回执仅 75 字符（第 1 轮问答文本），字幕哨兵 0 次；而 `import_subtitle` 走 `session.subtitleSource` 缓存回读（`chat.ts:586-637`，`sameSource` 时不发网络请求），150 个哨兵完整再现（S4）。脚本与 results.json 均按产品真实路径以 `import_subtitle` 锁定 S4，并保留 `readChatReferenceReach` 量测佐证。
   - 影响：对「资料原文不跨轮、需要时按需重读」这一核心目标无影响；仅任务文本中的工具名与实现不符。
2. 例外②「≤12000 字符」对应的是 content 侧邮戳截断 `STAMP_TEXT_LIMIT=12000`（`src/shared/constants.ts:71`）；进入请求还叠加 `SOURCE_CONTEXT_BUDGET=36000` 的整页预算与 `fits` 判断（`src/lib/context.ts:87-177`、`chat.ts:931-937`）。旁支实测 9,758 字符正文完整自动携带。描述方向一致，口径上是两层限制。
3. 其余例外①③④⑤的描述与实现一致（`finishWithReceipt` 落盘回执、`noteCardsBlock` 全文进 system、`formatQuoteFollowups` 随旧轮重发、`canReplaySearchOutput` + `SEARCH_REPLAY_BUDGET` 回放/降级），均在本脚本中构造并量到数字。

### 1.6 本节限制

- 断言与量测基于真实模块与真实 chat Port 流程，但模型响应为合成 SSE 夹具、网络为本地夹具；请求体是实际经 `streamChat`/`protocolPayload` 序列化前的 `LlmChatMessage` 形态（chat-completions 下即请求 `messages` 字段本体）。
- 例外①的「回执随历史重发」在本对话中因 T5 为最后一轮而实测为 0 次重发，仅验证了落盘路径与代码位置；如需实测重发体量需追加第 6 轮或复用真实会话（留给界面级复跑/真实对账）。
- 例外②③④⑤的「带」分支数字来自独立旁支会话（不污染主对话），样本为单轮；未覆盖多卡片、超大卡片、多条引用、多次搜索并存等组合场景。

## 二、界面级复跑（Agent B）

### 2.1 方法与被测构建

- 被测构建：`PS_DIST=.scratch/i2-verify/dist npm run build` 独立产出（未触碰 `dist/`、`dist-migration/`）；Edge profile 用 `PS_QA_PROFILE=.scratch/i2-verify/profile`（独立）。
- 脚本：`qa/harness/chat-on-demand-verify-e2e.mjs`。playwright-core 无头（headless）启动系统 Edge 加载被测构建，无可见窗口；LLM 指向本机 mock 服务（127.0.0.1 随机端口，SSE chat-completions，做法同 `chat-050-fix-e2e.mjs`），**在 mock 服务端捕获扩展实际发出的全部 11 个请求体**。
- 对话走真实界面：在浮窗（Shadow DOM）输入框真实输入并发送每一轮。宿主页为 B 站视频 URL（`https://www.bilibili.com/video/BVPSVERIFY0001`），页面本体由 playwright route 本机拦截填充——URL 保持 B 站域名以触发扩展的 `isBili`/`parseBiliUrl` 识别，页面 DOM 本机生成，全程零外网。
- 资料与离线 mock：B 站字幕，沿用 `subtitle-chat-test.mjs` 的种子做法——会话预置 `subtitleSource`（60 行、3,381 字符、每行唯一哨兵 `⟦SUB-L0001⟧…⟦SUB-L0060⟧`），T1 由模型调 `import_subtitle {scope:'full'}`，扩展真实执行（命中会话缓存、B 站网络请求 0 次），工具回执携带全文 3,381 字符（≥3000）与全部 60 个哨兵。
- `save_note` 的 Obsidian 写入指向本机 mock Local REST 服务（`ps.settings.restPort` → 127.0.0.1 随机端口），扩展真实写入成功（`已存入 Obsidian：11_Generate/哨兵资料验证笔记.md`）。
- 预算：模型档案 limits `contextWindow=131072 / maxInputTokens=98304 / maxOutputTokens=8192`——充足预算下验证「按需加载」本身，不混入预算裁剪因素。

### 2.2 对话剧本（同一会话，浮窗真实发送）

T1 读长资料（→`import_subtitle` full，工具回喂全文后作答）→ T2 依赖资料的追问（直接答）→ T3 无关闲聊 → T4 把资料再读一遍 → T5 出笔记卡片 → T6 存入笔记 → **刷新页面** → T7 新提问。

与任务文本的两处差异（与 1.5 第 1 条同源发现，界面级同样证实）：

1. **T4 工具**：字幕不在 `read_chat_reference` 可读范围（`pageReferences` 调 `collectSources(..., undefined, Infinity)`，subtitle 传 `undefined`，`chat.ts:797-799`）。T4 实际串联两次工具调用：先 `read_chat_reference {turn:1}`（真实回查第 1 轮问答，覆盖任务点名的工具），再 `import_subtitle {scope:'search', keyword:'⟦SUB-L0007⟧'}`（把资料原文再读一遍，哨兵由此进入 T4 请求）。
2. **T5 工具**：「出笔记卡片」的工具是 `present_note_draft`；`save_note` 只能存入**已存在**的卡片（无卡片时回执「当前会话还没有可存入的笔记卡片」），无法产生 U1 要求的卡片。实际跑法：T5=`present_note_draft` 出卡片（满足 U1），追加 T6=`save_note` 真实存入。主对话为 6 轮 + 刷新后 1 轮。

### 2.3 断言结果（6/6 通过；同脚本连续两次运行结果一致）

逐条 id/pass/detail 见 `qa/shots/chat-on-demand-verify-e2e-results.json`（25 条，含流程与量测项）：

| id | 内容 | 结果 |
|---|---|---|
| S1-no-stale-tool-messages | 新轮次请求（T2/T3/T5/T6/T7，共 5 个）均无 `role:'tool'` 与 `assistant.tool_calls`；工具消息只存在于 T1/T4 本轮 tail | PASS |
| S2-sentinel-only-T1-T4 | 各轮哨兵数：T1=60（本轮工具回执）、T4=2（search 回执 1 + 模型工具调用参数回显关键词 1）、T2/T3/T5/T6/T7=0；同时证明 T1 造数有效 | PASS |
| S3-catalog-single-entry | 各新轮【资料目录】恰 1 条「哨兵资料验证集（BVPSVERIFY0001 / P1）已缓存 60 条字幕…」，system 含「用工具读取原文」与 `import_subtitle` 提示，目录无正文/哨兵 | PASS |
| S5-history-trunk-kept | T3 请求含 T1、T2 问答原文；T5 请求含 T1–T4 全部问答原文 | PASS |
| U1-note-card-visible | T5 后笔记卡片在浮窗 Shadow DOM 内可见（标题「哨兵资料验证笔记」，截图 `.scratch/i2-verify/b/chat-on-demand-verify-e2e-T5-card.png`）；负控：T5 之前 note-card=0 | PASS |
| U2-refresh-no-leak | 刷新页面后 T7 请求仍满足 S1/S2/S3（哨兵 0、无历史工具消息、目录仍恰 1 条）——跨刷新不泄漏 | PASS |

### 2.4 反向验证（`--self-check`，5/5 通过）

S1/S3 的违规无法在不改 `src/` 的前提下由产品真实产生（工具消息不落盘会话、目录条目格式固定），故按任务说明的两类注入方式，对捕获的请求体人为制造违规后复跑同一套断言函数，验证判别力：

| id | 注入的违规 | 期望与实测 |
|---|---|---|
| SC-S1 / SC-S2 | 向 T3 请求历史塞入上一轮（T1）`assistant.tool_calls` + `role:'tool'` 消息对（内含哨兵） | S1 判 FAIL（报出 T3#0 历史工具消息）；S2 判 FAIL（T3 哨兵=3） |
| SC-S3 | 向 T3 请求【资料目录】追加含字幕全文的第 2 条条目 | S3 判 FAIL（目录条目数=2） |
| SC-S5 | 从 T3 请求抹掉 T1/T2 历史问答 | S5 判 FAIL（报缺 4 段历史） |
| SC-U1（负控，真实 UI） | T5 之前检查 note-card | 数量=0，此时做 U1 正断言必失败 |
| SC-U2 | 对刷新后的 T7 请求注入历史工具消息 | S1 判 FAIL（报出 T7#0） |

### 2.5 例外①～⑤量化（只量不断言）与每轮体量

每轮请求（chat-completions，JSON 序列化实测字符）：

| 轮次 | 请求（字符数 / 哨兵数 / 纳入历史问答组数） |
|---|---|
| T1 | #0：6,076 / 0 / 0；#1（工具续答）：9,963 / 60 / 0 |
| T2 | 6,246 / 0 / 1 |
| T3 | 6,369 / 0 / 2 |
| T4 | #0：6,486 / 0 / 3；#1：6,797 / 0 / 3；#2：7,170 / 2 / 3 |
| T5 | 6,598 / 0 / 4 |
| T6 | 7,227 / 0 / 5 |
| T7（刷新后） | 7,349 / 0 / 6 |

字幕原文（3,381 字符）只在 T1 本轮 tail 与 T4 主动回查时进请求；新轮请求回落到 6.2k–7.3k 字符量级（T1 续答轮的 62–74%）。

例外逐项数字：

| 例外 | 出现轮次 / 条件 | 字符数 | 占该轮请求比例 |
|---|---|---|---|
| ① 终态工具回执随历史重发 | T6 `save_note` 回执（36 字符）落盘为最终回复，在 **T7（刷新后）** 请求随历史重发 | 回执 36 | 0.5% |
| ② 普通网页当前页正文每轮自动带 | 本对话未触发（对话在 B 站页进行；全部 11 个请求 0 处【当前页面正文】） | 0 | 0 |
| ③ 默认目标笔记卡片全文进 system | T6、T7（卡片产生于 T5 之后；T1–T5 的请求中 0 处） | 【笔记卡片清单】块 270（含默认卡片全文） | 3.7% |
| ④ 引用追问选段随旧轮重发 | 本对话未触发（未使用引用追问/选区） | 0 | 0 |
| ⑤ `search.output` 跨轮回放 | 本对话未触发（chat-completions 协议且未联网搜索；0 处【先前搜索摘要】/`web_search_call`） | 0 | 0 |

补充量测（产品行为，不计断言）：T5 的 assistant 消息 content 为空（卡片轮无同轮文字），`conversationGroups` 排除空 assistant——T6 历史含 T5 的提问（historyGroups=5）但无 T5 回答文字，卡片信息经【笔记卡片清单】进 system。

### 2.6 本节限制与未覆盖

- 界面级复跑仅覆盖 chat-completions 协议（responses/messages 的序列化形态由第一节白盒覆盖）。
- 分批理解路径未触发：60 行字幕在充足预算下一次装下，`analyzeLongSubtitle` 分批、预算裁剪、`fitToolTail` 压缩均未走到（属预算维度，白盒节已覆盖）。
- 反向验证中 SC-S1/S2/S3/S5/U2 为捕获体注入（产品侧无法在不改 `src/` 时制造违规）；SC-U1 为真实 UI 负控。
- mock LLM 侧未模拟 max_tokens 降档、SSE 中断等异常路径（不在本次验证目标内）。
- 运行方式：`PS_DIST=.scratch/i2-verify/dist PS_QA_PROFILE=.scratch/i2-verify/profile node qa/harness/chat-on-demand-verify-e2e.mjs --self-check`；临时产物（构建日志、运行日志、截图）均在 `.scratch/i2-verify/b/`。

## 三、真实模型用量对账（Agent C 执行，主控核对原始数据）

- 脚本：`qa/harness/chat-ondemand-real-exp.mjs`（esbuild 打包真实模块，调真实 `buildLlmMessages` 与 `streamChat`；endpoint、鉴权、请求体全由产品代码拼装）。结果：`qa/shots/chat-ondemand-real-exp-results.json`。
- 测试密钥（`qa/harness/.env`，git 忽略）；模型 `glm-5.3-flash`，responses 协议，端点 `https://open.bigmodel.cn/api/v1/responses`。E0 可行性探测通过（联网搜索可用）。

E1：4 轮离线造数对话逐轮发真实模型（E1 另有 1 个请求因脚本首次运行时在记录响应前崩溃而损耗，已计入总数、不进样本）。

| 轮 | 请求字符 | 本地估算 token | 服务端 input_tokens | 服务端/本地 |
|---|---|---|---|---|
| 1 | 2,207 | 2,271 | 996 | 0.439 |
| 2 | 2,941 | 3,021 | 1,347 | 0.446 |
| 3 | 3,135 | 3,108 | 1,365 | 0.439 |
| 4 | 3,545 | 3,515 | 1,517 | 0.432 |

主控补充：这 4 个都是中文为主的小请求，本地估算约为计费的 2.2~2.3 倍；但在 E2 较大的请求上，同一口径的比值是现状回放 0.87、清单 0.59。所以准确说法是「本地估算偏高约 15%~120%，取决于内容」，不是固定倍数。样本 4 + 28 个请求，未做系统标定。

## 四、搜索对照实验（Agent C 执行，主控核对判分与原始回答）

设置：只做 1 个真实搜索会话（「最近一周全球人工智能行业的重要新闻综述」），得到 40 条来源、5 个搜索词，回放体积 20,341 字符（低于 36,000 预算，产品现状会完整回放）。从这份记录里出 7 个「针问题」（答案只在搜索记录里：搜索词原文、某条来源的模型名、数字、两条链接、一条标题、一个百分比），每题 2 个变体各重复 2 次，共 28 个请求；两种变体提问措辞完全相同，只有上下文不同。

- **V1 现状回放**：照产品现状把 `search.output` 跨轮回放（由真实 `buildLlmMessages` 拼装）。
- **V2 清单常驻**：只带「搜索词 + 每条来源的标题 + 链接 + 完整摘要片段」（10,760 字符），不带思考过程、不带上一轮回答。

| 指标 | V1 现状回放 | V2 清单常驻 |
|---|---|---|
| 命中 | 13/14（92.9%） | 14/14（100%） |
| 编造（回答里出现记录中不存在的链接或标题） | 0 | 0 |
| 平均耗时 | 2,656 ms | 2,622 ms |
| 平均输入 token（服务端计费） | 10,683 | 4,806 |

唯一失手是第 5 题（微软博客标题）的 V1 第一次：整份回放之下模型答「记录中没有」；V2 两次全中。主控核对了该条与另外两条命中的原始回答，判分与原文一致。编造判定第一版把中文标点带进 URL 造成 1 条误判，已离线重判（零新增请求）。

E3「服务端收到回放条目时是否重新挂上网页正文」：挑一篇能拿到全文的来源，问一个只在网页全文、不在搜索摘要里的细节（某通谕的拉丁文名）。

| 变体 | 答对 | 模型回答要点 |
|---|---|---|
| 带现状回放 | 否 | 「记录中没有……搜索结果里只有摘要、没有正文」 |
| 不带任何搜索上下文 | 否 | 「我不确定」（以知识截止日期为由） |

结论：回放条目被当作静态文本，追问时服务端不会重新挂上网页正文（把握度较高；单来源、单问题）。

### 口径修正（主控）

1. **V2 同时去掉了上一轮的回答文字。** 产品里那一轮的回答属于「历史问答主干」（用户已定不改），应当保留。实验没有单独测「清单 + 回答」这一形态；它是 V2 的信息超集，事实类追问的命中不会更低，但体积节省会小于 55%。按此前 25 个搜索轮的真实重放构成（思考 38%、搜索调用 39%、回答 22%；清单约为整份回放的 21%）估算：只留清单约省 79%，清单 + 回答约省 57%。
2. **本会话的构成与真实流量差别大**：思考条目只有 230 字符（约 1%），6 个搜索调用条目占了约 88%。因此本实验对 V2 的体积偏不利，测得的 token 节省不宜直接外推到真实流量。
3. 追问轮两个变体都没有声明搜索工具（措辞与工具双重禁止重搜，两侧对称）；产品现状的追问轮会重新声明联网搜索，模型可以重搜自纠，这一层未覆盖。

实际请求总数 37（硬上限 40）。密钥泄漏检查：主控扫描 `.scratch/i2-verify/`、`qa/harness/`、`qa/shots/` 与本报告共 971 个文件，密钥只出现在它自己的文件 `qa/harness/.env`。

## 五、未验证项与限制（汇总）

1. 搜索对照样本量小：1 个搜索会话、7 题、1 个模型（`glm-5.3-flash`）、1 家服务商；只覆盖「事实类追问」，未覆盖依赖上一轮回答叙述的追问（如「刚才第 2 件事再展开讲讲」），也未覆盖「完整记录按需读取」这一环（第 3 项才实现）。
2. 真实模型只用于用量对账（4 个请求）与搜索对照；「按需加载」本身在真实模型上的端到端对话未跑（白盒与界面级用本地 mock）。
3. 界面级只覆盖 chat-completions 协议；responses / messages 的序列化形态只有白盒覆盖。
4. 预算不足路径只量不断言：分批理解、预算裁剪、工具尾部压缩未走到；搜索回放超预算降级为薄摘要只量到一次（63,611 → 448 字符）。
5. 例外①（终态工具回执随历史重发）：白盒里 T5 是末轮、实测重发 0 次；界面级实测 36 字符、占该轮 0.5%。多卡片、超大卡片、多条引用、多次搜索并存未覆盖。
6. 例外②（普通网页正文每轮自动带）在界面级未触发（对话在 B 站页），数字来自白盒旁支会话。
7. 本地 token 估算与计费的比值只测了 32 个请求，未按语种、内容类型标定。
