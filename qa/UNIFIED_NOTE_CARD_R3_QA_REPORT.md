# PageSquire 统一笔记卡片 R3 独立 QA 验收报告

- **验收日期**：2026-12-02
- **被测构建**：`dist-migration/`（版本号显示仍为 0.3.1，主 Agent 收口时升版）
- **被测改动**（涉及 `src/background/chat.ts`、`src/content/App.tsx`、`src/content/styles.ts`）：
  - **A. 笔记卡片与模型同轮文字同气泡显示**：`present_note_draft` 出卡片的那一轮，模型同轮输出的文字不再被丢弃——`done.full` / detached 落盘 `content` 为该轮文字（DeepSeek「搜索→action→出卡片」拼 `搜索答复\n\naction轮文字`；搜索不可用补 `SEARCH_UNAVAILABLE_NOTICE` 前缀；空文字仍为 `''` 不加前缀）。前端带文字的卡片消息渲染为同一条书童消息：文字在上（`note-card-text`，复用 `answer-content` 排版）、卡片在下（`note-card`），来源区（`answer-search-sources` / `btn-citation`）位于两者之间且与普通回复共用同一渲染片段。复制快捷键：有文字复制 `content\n\n# 标题\n\n正文`，无文字仍仅笔记 Markdown。
  - **B. 撤回上一轮图标误改**：删除 `.note-card-actions svg { width:16px; height:16px }` 局部覆盖，「编辑」「存笔记」按钮 `<Icon>` 去掉 `size={16}`，恢复全局 18×18px。
  - **C. 模型显式清空来源/日期生效**：`present_note_draft` 的 `sourceUrl` / `date` 传空字符串表示「清空」，不再被当作「未传」而继承默认目标卡片旧值。
- **测试结论**：**本轮用例 378/380 通过，未发现新缺陷**。2 项失败均在 `subtitle-chat` 套件，经直连探测确认为 B 站匿名字幕接口外部依赖变化（详见「缺陷列表与未验证项」第 3 条），与本轮 A/B/C 改动无关。此结论仅覆盖本轮用例范围，不等同于「产品无缺陷」。
- **环境安全**：全部浏览器测试使用无头 Edge + 独立 `PS_QA_PROFILE`；Obsidian REST 全部走随机端口本地 mock + `.scratch/` 隔离目录，未触碰用户浏览器与真实知识库（`127.0.0.1:27123`）。
- **边界遵守**：仅修改 `qa/` 目录内测试脚本与报告产物（另按套件自身头部说明重建了 `.scratch/` 下的两个临时 esbuild 产物 `qa-native-search-llm.mjs`、`qa-native-search-chat.mjs`、`llm-protocol-test.mjs`，用后即为既有套件约定的临时产物）；未修改任何 `src/**`、`public/**`、`package.json`、`DESIGN.md`，未执行 git commit/push。

---

## 一、白盒单元测试覆盖矩阵（`qa/harness/note-card-unit-test.mjs`）

产物 JSON：`C:\Project\PageSquire\qa\shots\note-card-unit-results.json`（suite 总数 59 / 通过 59 / 失败 0）

| 被测模块 / 函数 | 源文件 | 用例数 | 通过 | 失败 | 覆盖分支要点 |
|---|---|---:|---:|---:|---|
| `normalizeNoteTags` | `src/lib/pipeline.ts` | 9 | 9 | 0 | 原有 9 项全部保留（拆分/去重/截断/容错） |
| `findDefaultNoteCard` | `src/lib/sessions.ts` | 7 | 7 | 0 | 原有 7 项全部保留 |
| `translateRestError` | `src/lib/localRest.ts` | 9 | 9 | 0 | 原有 9 项全部保留（含 3 条定量断言） |
| `stripDuplicateH1` | `src/lib/pipeline.ts` | 8 | 8 | 0 | 原有 8 项全部保留 |
| `composeNote` | `src/lib/pipeline.ts` | 4 | 4 | 0 | 原有 4 项全部保留 |
| `buildLlmMessages` | `src/background/chat.ts` | 9 | 9 | 0 | 原有 5 项保留；**R3 新增 4 项**：带文字卡片消息的同轮文字作为 assistant 消息进入上下文、system 卡片清单块（含序号/字数/状态/默认目标标识）仍存在、system 默认目标全文块仍存在、混合会话中无文字卡片不进历史而有文字卡片进历史（user×2 + assistant 文字×1 = 3 条） |
| `composeNoteTurnText` + `SEARCH_UNAVAILABLE_NOTICE` | `src/background/chat.ts`（R3 新增导出） | 14 | 14 | 0 | 常量值精确匹配 `'当前模型不支持联网搜索，以下回答未联网核实。\n\n'`；空文字不加前缀返回 `''`；普通路由纯文字；首尾空白 trim；`actionStage` 以 `\n\n` 拼 `searchAnswer`；`actionStage` 且 `turnText` 空/全空白 → 仅 `searchAnswer`；`actionStage` 且两者皆空 → `''`；`searchUnavailable` 补前缀；前缀加在 `searchAnswer` 之前（actionStage 组合）；已带前缀不重复（两种形态）；`searchUnavailable` 且文字为空 → 仍为 `''` |
| **合计** | — | **59** | **59** | **0** | 原有 42 项无回归，新增 17 项全过 |

---

## 二、新功能 E2E 与定量核验（`qa/harness/note-card-e2e-test.mjs`）

总计 **40/40 PASS**（原有 N1–N11、R12–R16 共 27 项保留；R3 新增 13 项），控制台错误 0，页面错误 0。真实 LLM（`glm-5.3-flash`）探测可用并在 N1/N5b 中真实调用。

### 2.1 本轮 A/B/C 三项改动的定量实测数据

| 验收项 | 用例 ID | 实测结果 | 判定 |
|---|---|---|---|
| 同气泡·有文字（文字在上卡片在下） | `A1-same-bubble-text-above-card` | mock LLM 同一流先输出两段文字增量再发 `present_note_draft`：`note-card-text` 文本与模型文字逐字相等；几何断言 `textBottom=264.47 ≤ cardTop=301.77`（文字在上）；`textScrollDiff=0`；落盘 `content === 模型文字` 且 `note.title/body` 完整 | PASS |
| 同气泡·有文字 F5 保持 | `A1b-reload-keeps-text-and-card` | F5 后文字逐字保留、卡片仍在文字之后（`compareDocumentPosition` 验证） | PASS |
| 同气泡·卡片仍可编辑/存入 | `A1c-card-still-editable-and-savable` | 编辑→改标题→取消弹 toast「已放弃未保存的修改」且原题保留；存笔记落盘 `…/A1同气泡卡片.md`、状态变「已存入」 | PASS |
| 同气泡·无文字（旧行为不回归） | `A2-same-bubble-card-only` | mock 仅发工具调用：`note-card-text` 数量 = 0、落盘 `content === ''`、仅 1 张卡片 | PASS |
| 流式过程（采样） | `A3-stream-sampling-text-first` | 采样窗口内 `stream-answer` 文本 === 前半段文字、卡片数 = 0（文字增量先显示）；done 后 `stream-answer` 消失、`note-card-text` 数量 = 1、文本与完整模型文字逐字相等、无重复拼接 | PASS |
| 关页续答 | `A4-tabclose-detached-persists-text-and-card` | 文字增量到达后关页（工具调用未到），SW detached 续跑完成：页 B（跨站 example.org 自动展开同会话）同气泡恢复文字+卡片；落盘 `content === 模型文字`、`note.title = A4关页续答卡片` | PASS |
| DeepSeek 形态渲染（文字+来源区+卡片次序） | `A5-deepseek-shape-render-text-sources-card` | 播种 `content = searchAnswer\n\naction轮文字` + `search` + `note` 消息：`note-card-text` 两段落（`paraCount=2`）且含搜索答复与 action 轮文字；`textBottom=278.47 ≤ sourcesTop=290.47 ≤ sourcesBottom=310.86 ≤ cardTop=336.16`；`btn-citation` 存在；`textScrollDiff=0` | PASS |
| 来源区位于文字与卡片之间 | `A7-search-sources-between-text-and-card` | 同上几何数据独立判定：来源区 `bottom ≤ 卡片 top` 且 `top ≥ 文字 bottom` | PASS |
| 复制快捷键（有文字） | `A6a-copy-with-text-content-plus-note-md` | Alt+C 后剪贴板 === `'卡片同轮文字X：已按页面要点整理。\n\n# A6复制卡标题\n\nA6卡片正文第一行'`（Windows 剪贴板平台层将 `\n` 归一化为 `\r\n`，按归一化后逻辑内容比对） | PASS |
| 复制快捷键（无文字） | `A6b-copy-card-only-note-md` | 最后一条为无文字卡片时剪贴板 === `'# A6无文字卡标题\n\nA6无文字卡正文'`（仅笔记 Markdown，旧行为不回归） | PASS |
| 空串清空对照（不传仍继承） | `A8a-no-args-still-inherits-old-meta` | 不带元信息参数的 `present_note_draft` → 新卡片 `sourceUrl === 页面URL`、`date === '2026-12-01 09:00'`（继承旧值，既有行为不回归） | PASS |
| 空串清空生效 | `A8b-empty-string-clears-source-and-date` | `present_note_draft({…, sourceUrl:"", date:""})` → 新卡片 `sourceUrl === ''`（`note-meta-source` 文本「未填写」）、`date === ''`（预览回落显示消息时间 `2026-12-02 10:09`，格式 `YYYY-MM-DD HH:mm` 且不含旧值） | PASS |
| 窄视口（390×844）同气泡长文字 | `A9-narrow-viewport-text-card-same-bubble` | 长文字+卡片同气泡：文字块与卡片 `scrollDiff` 均 = 0、`rightOverflow=-23`、`viewportOverflow=-31`、文字仍在卡片上方 | PASS |
| 图标恢复 18×18（定量） | `R15-design-styles-and-notify-copy`（更新） | `.note-card-actions svg` 实测 `18×18px`（原 16×16 断言已更新）；注入 Shadow DOM 的样式文本**不含** `.note-card-actions svg` 规则（`hasActionSvgRule=false`）；其余 DESIGN.md 定量断言（状态色/徽标与共享 `.tag` 同款）全部保留通过 | PASS |

### 2.2 受影响旧断言的更新（在同套件内）

| 用例 ID | 变更 | 理由 |
|---|---|---|
| `N1-chat-generate-note-card` | 重写：真实模型出卡片不再断言 `content === ''` 与「气泡内无 `.answer-content`」，改为断言 `content` 为字符串（空或文字皆可）；若渲染了 `note-card-text` 则文字块非空，且**不得包含**笔记正文首个非空段落前 40 字（防模型把正文既写进文字又写进卡片）。本轮实测 `contentLen=0`（该轮模型未输出伴随文字）、`bodyExcerptInText=false` | 改动 A 使带文字卡片成为合法形态；防重复要求来自提示词「不要在文字里重复卡片内容」 |
| `R15-design-styles-and-notify-copy` | `.note-card-actions svg` 16×16 → 18×18 + 新增样式文本检查 | 改动 B 撤回误改、恢复全局 18px |
| `N7a-bili-transcribe-offline-lands-card` 的 `content === ''` | **未改** | B 站转写管线的卡片仍由 `src/lib/pipeline.ts` 落盘 `content:''`（该文件本轮未改），实测仍通过 |

### 2.3 截图产物（R3 新增 6 张）

- `C:\Project\PageSquire\qa\shots\note-card-r3-01-text-above-card.png` —— 同气泡「文字在上+卡片在下」预览态（任务要求的截图 1）
- `C:\Project\PageSquire\qa\shots\note-card-r3-02-card-only.png` —— 无文字仅卡片
- `C:\Project\PageSquire\qa\shots\note-card-r3-04-tabclose.png` —— 关页续答页 B 恢复
- `C:\Project\PageSquire\qa\shots\note-card-r3-05-deepseek-render.png` —— DeepSeek 形态（文字+来源区+卡片）
- `C:\Project\PageSquire\qa\shots\note-card-r3-08-clear-meta.png` —— 空串清空后「未填写」预览
- `C:\Project\PageSquire\qa\shots\note-card-r3-10-narrow-text-card.png` —— 390×844 窄视口长文字同气泡（任务要求的截图 2，`scrollDiff === 0`）

---

## 三、既有测试脚本适配清单

| 脚本文件 | 适配内容 | 适配理由（均因本轮 A/B/C 行为变化） |
|---|---|---|
| `qa/harness/deepseek-route-regression-test.mjs` | ① 原第 1 例断言 `assert.equal(doneEv.full,'')` → `assert.equal(doneEv.full,'本次天气搜索回答')`；② 新增第 2 例「搜索后 action 轮同轮文字一并拼入卡片轮 full」：mock action 轮带说明文字 → `done.full === '本次天气搜索回答\n\n已按来源整理完成，局限是仅取了一个来源'`（10/10 通过，原 9 例无回归） | 改动 A：DeepSeek 路由卡片轮 `done.full` 由 `''` 变为 `composeNoteTurnText` 的拼接结果；本例 action 轮无文字 → 仅搜索答复。新增例覆盖任务 2.5 的节点级拼接断言（浏览器渲染半边由 `A5` 承接） |
| `qa/harness/note-card-e2e-test.mjs` | N1 重写、R15 更新为 18×18 + 样式文本检查、新增 13 条 R3 用例与 2 个 mock 能力（`text_then_draft` 模式 + 剪贴板权限授予） | 见 2.2；新增用例为任务 2.1–2.10 的载体 |
| `qa/harness/note-card-unit-test.mjs` | 新增 `composeNoteTurnText` 组 14 项与 `buildLlmMessages` 带文字卡片组 4 项（原 42 项全部保留） | 覆盖改动 A 新增导出函数与新上下文行为 |
| `qa/harness/intent-layer-test.mjs` | **无需适配**（F14 断言 `content === ''` 保留原样，19/19 通过） | 其 mock `toolcall` 模式不发文字增量 → 同轮文字为空串 → `content === ''` 在新行为下仍成立 |
| `qa/harness/tab-shell-test.mjs` | **无需适配**（25/25 通过） | 未涉及卡片消息 `content` / `done.full` / 图标尺寸断言 |
| `qa/harness/subtitle-chat-test.mjs` | **无需适配**（无卡片轮断言；S3/S3b 失败为外部依赖，见第五节） | — |

---

## 四、全量回归总表（分段执行，25 个套件）

| 批次 | 测试套件 | 通过 / 总数 | 失败 | 跳过 | 状态 |
|---|---|---:|---:|---:|---|
| 白盒单元 | `qa/harness/note-card-unit-test.mjs` | 59 / 59 | 0 | 0 | PASS |
| 新功能 E2E | `qa/harness/note-card-e2e-test.mjs` | 40 / 40 | 0 | 0 | PASS |
| 回归批 1 | `qa/harness/retry-idle-test.mjs` | 13 / 13 | 0 | 0 | PASS（见备注 2） |
| 回归批 1 | `qa/harness/migration-settings-test.mjs` | 12 / 12 | 0 | 0 | PASS |
| 回归批 1 | `qa/harness/migration-panel-test.mjs` | 12 / 12 | 0 | 0 | PASS |
| 回归批 1 | `qa/harness/popup-qa-test.mjs` | 6 / 6 | 0 | 0 | PASS |
| 回归批 2 | `qa/harness/tab-shell-test.mjs` | 25 / 25 | 0 | 0 | PASS |
| 回归批 2 | `qa/harness/intent-layer-test.mjs` | 19 / 19 | 0 | 0 | PASS |
| 回归批 3 | `qa/harness/v12-narrow-test.mjs` | 5 / 5 | 0 | 0 | PASS |
| 回归批 3 | `qa/harness/composer-autosize-qa-probe.mjs` | 17 / 17 | 0 | 0 | PASS |
| 回归批 3 | `qa/harness/ball-news-test.mjs` | 12 / 12 | 0 | 0 | PASS |
| 回归批 3 | `qa/harness/pos-memory-test.mjs` | 10 / 10 | 0 | 0 | PASS |
| 回归批 3 | `qa/harness/scroll-follow-test.mjs` | 34 / 34 | 0 | 0 | PASS |
| 回归批 4 | `qa/harness/session-switch-stream-test.mjs` | 13 / 13 | 0 | 0 | PASS |
| 回归批 4 | `qa/harness/chat-tabclose-test.mjs` | 5 / 5 | 0 | 0 | PASS |
| 回归批 4 | `qa/harness/msg-edit-test.mjs` | 10 / 10 | 0 | 0 | PASS（见备注 1） |
| 回归批 5 | `qa/harness/deepseek-route-regression-test.mjs` | 10 / 10 | 0 | 0 | PASS（新增 1 例） |
| 回归批 5 | `qa/harness/subtitle-guard-test.mjs` | 22 / 22 | 0 | 0 | PASS |
| 回归批 5 | `qa/harness/subtitle-preview-test.mjs` | 17 / 17 | 0 | 0 | PASS（见备注 1） |
| 回归批 5 | `qa/harness/tool-status-test.mjs` | 8 / 8 | 0 | 0 | PASS |
| 补跑（本轮相关） | `qa/harness/native-search-protocol-test.mjs` | 6 / 6 | 0 | 0 | PASS |
| 补跑（本轮相关） | `qa/harness/native-search-e2e-test.mjs` | 12 / 12 | 0 | 0 | PASS |
| 补跑（本轮相关） | `qa/harness/native-search-history-test.mjs` | 4 / 4 | 0 | 0 | PASS |
| 补跑（本轮相关） | `qa/harness/subtitle-chat-test.mjs` | 6 / 8 | **2** | 0 | 部分通过（见第五节第 3 条） |
| 补跑（本轮相关） | `qa/harness/llm-connection-stream-test.mjs` | 1 / 1 | 0 | 0 | PASS |
| **总计** | **25 个套件** | **378 / 380** | **2** | **0** | — |

**环境事件备注**（均为 QA 环境问题，非产品缺陷，重跑后恢复）：

1. 共享 profile（`qa/tmp/edge-profile`）在批量回归中损坏一次：Edge 将 unpacked 扩展置为「已停用」，导致后续两个套件启动时 SW 20s 超时、`subtitle-preview` 首轮浏览器中途关闭（5/6 + SUITE-ERROR）。删除该一次性测试 profile（套件会自动重建并自播种）后全部恢复：`msg-edit` 10/10、`subtitle-preview` 重跑 17/17。`msg-edit` 首轮另有一例 `S4b-stop-works`（badge=0）超时型失败，与同口径的 `chat-tabclose S2`（通过）交叉验证后判定为负载抖动，重跑稳定通过。
2. `retry-idle` 首轮 13/13；本报告整理期间一次**并发**误重跑出现 `T5a-card-retry-to-review`（drip 流在机器高负载下触发 idle 超时误判），单独重跑恢复 13/13。两次独立干净运行均为全绿。
3. `subtitle-chat` S3/S3b 两项失败与本轮改动无关（见下节）。

---

## 五、缺陷列表与未验证项

### 5.1 本轮发现的业务缺陷

- **0 项**（准确表述：**本轮用例范围内未发现新缺陷**；上述 A/B/C 全部断言通过。此结论仅限本轮用例覆盖范围）。

### 5.2 环境依赖失败（非本轮改动引入，已做归因验证）

1. **`subtitle-chat` S3-real-pull / S3b-empty-session-renamed（2 项失败）**：
   - **复现步骤**：`node qa/harness/subtitle-chat-test.mjs` → 该例在 bilibili 真实视频页（`BV1GJ411x7h7`）通过 `import_subtitle` 工具通道引入字幕，轮询 25s 等待 `subtitleSource` 落盘。
   - **期望**：字幕落盘（`lines > 0`）并回执；空会话自动改名。
   - **实际**：`subtitle=未落盘 receipt=`（`S3b` 因前置失败连带未改名）。
   - **归因**：与本轮改动无关——改动仅涉卡片轮文字/渲染/图标/元信息清空，`import_subtitle` 路径未触碰；直连探测 `https://api.bilibili.com/x/player/wbi/v2?bvid=BV1GJ411x7h7&cid=97359371` 当前返回 `subtitle.subtitles: []`（B 站匿名（未登录）请求现拿不到该视频的自动字幕清单），属外部接口/登录态依赖变化。该套件头部本就标注「真实抓取依赖网络/登录态；失败如实记录」。旁证：同样依赖字幕管线的 `subtitle-guard`（mock 字幕数据）22/22、`note-card-e2e` N7（播种字幕转写）全绿。
   - **建议**：后续为主 Agent 侧跟进（如该视频字幕恢复或换有字幕视频/登录态），QA 侧不改断言。

### 5.3 未验证项

1. 真实 DeepSeek 服务（`api.deepseek.com` 真实端点）未验证——DeepSeek 路由由节点级替身（`deepseek-route-regression-test.mjs` 10 例，含本轮新增拼接例）+ 浏览器渲染半边（`A5`，播种 DeepSeek 形态消息）共同覆盖；真实端点需要真实 key，不在本轮范围。
2. 浏览器内真实触发 DeepSeek 三段路由的 E2E 未做：`isDeepSeekFlashResponses` 要求 hostname 为 `api.deepseek.com`，无头 Edge 环境无法安全地把该域名指到本地 mock（HTTPS/证书限制），故按任务书「参照替身/夹具做法」拆为节点级 `done.full` 断言 + 浏览器渲染断言两半。
3. `subtitle-chat` S3/S3b 依赖的 B 站真实字幕何时恢复未确认（外部依赖）。
4. 版本号仍为 0.3.1（主 Agent 收口时升版），未验证升版后的展示。
5. 本轮未触碰用户真实 Obsidian 知识库（`127.0.0.1:27123`），全部写入与 YAML 校验均在 `.scratch/vault-psqa-notecard` 隔离 mock 完成。
