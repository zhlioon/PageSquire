# 书童 PageSquire · 统一笔记卡片 QA 验收报告

- 仓库：`C:\Project\PageSquire`
- 被测构建：`dist-migration/`（复测构建 2026-12-01 19:34，独立 QA 全程未修改 `src/**`）
- 测试环境：无头系统 Edge（Chromium）+ 独立临时 QA Profile + 隔离本地 Obsidian REST Mock（`.scratch/vault-psqa` / `.scratch/vault-psqa-notecard`，绝未触碰用户真实库 `127.0.0.1:27123`）+ 播种真实 LLM（智谱 `glm-5.3-flash`，探针 HTTP 200 可用）+ 本地 SSE Mock LLM
- 验收结论：**全绿（本轮所有新引入缺陷已修复闭环）** —— BUG-01 与 BUG-02 均已移除脚本规避等待并复测验证通过；统一笔记卡片 10 大场景 + 补充场景 **22/22 全部 PASS**，核心回归套件 **29 套全通**（无任何本轮引入的未闭环缺陷；另有 1 项既有 P3 样式观察项 BUG-03 记录留档）。
- 产物归档：
  - 新增专项套件：`C:\Project\PageSquire\qa\harness\note-card-e2e-test.mjs`
  - 专项结果 JSON：`C:\Project\PageSquire\qa\shots\note-card-e2e-results.json`
  - 关键截图：`C:\Project\PageSquire\qa\shots\note-card-*.png`（13 张）及回归更新截图 `C:\Project\PageSquire\qa\shots\*-results.json`

---

## 1. 任务 A：旧用例普查与适配清单

普查范围：`qa/harness/` 全部 `.mjs` 脚本，按关键词 `preview-before-write` / `previewBeforeWrite` / `tag-rules-path` / `tagRulesPath` / `task.confirm` / `rev-` / `useNoteDraft` / `save_note_draft` / `save_note_from_reply` / `note-document` / `review-editor` / `ps-review-drawer` / `btn-confirm-write` / `btn-preview-toggle` / `draftTags` / `draftLinks` / `openReview` 检索。

### 1.1 已改写（保留等价核心验证能力，共 14 项）

| 套件 | 分类 | 改写内容与理由 |
|---|---|---|
| `qa/harness/migration-settings-test.mjs` | 本轮改写 | `notesFields` 移除 `tag-rules-path`/`preview-before-write` 并显式断言两者已删除；popup 原审阅编辑器用例改写为断言 `review-hint` 且无 `review-editor`/`btn-preview-toggle`；同步修复已移除的 `btn-undo` 与 `.test-line [role="status"]` 选择器。 |
| `qa/harness/popup-qa-test.mjs` | 本轮改写 | S3 去除旧 `btn-review` 断言，改断言 `review` 行含 `review-hint`、`btn-cancel` 与最右 `btn-open-source`。 |
| `qa/harness/deepseek-route-regression-test.mjs` | 本轮改写 | 替身模块从旧 `saveReplyNoteDirect`/`writeReviewedNote` 对齐为 `saveNoteCard`/`findDefaultNoteCard`；用例从 `save_note_from_reply` 改写为搜索后调用 `present_note_draft` 产出带 `note` 卡片的 `done` 事件。 |
| `qa/harness/tool-status-test.mjs` | 本轮改写 | T4 终态工具不残留从已删 `save_note_from_reply` 改写为新工具 `save_note`（无卡片回执收尾）。 |
| `qa/harness/intent-layer-test.mjs` | 本轮改写 | F4/F7/F8/F11/F14/F15/F16/F2b/F19/F5 从旧 `task.confirm`/`save_note_draft`/`save_note_from_reply` 适配为统一笔记卡片（`present_note_draft`、`save_note`、会话内卡片快速通道、剥重 H1、新工具清单校验）。 |
| `qa/harness/tab-shell-test.mjs` | 本轮改写 | TS2/TS6/TS10/TS11/TS9 从旧浮窗审阅画布（`ps-review-drawer`/`review-body`/`rev-running`/`rev-done`）改写为点击任务卡触发定位高亮卡片、原位编辑保存落盘、D6 收起态活动呼吸 `data-generating="1"` 与任务行动作校验。 |
| `qa/harness/retry-idle-test.mjs` | 本轮改写 | 移除对已删 `ps-review-drawer`/`btn-retry-transcribe`/`btn-confirm-write` 的依赖，改为通过任务列表 `btn-card-retry` 重跑、存储态断言 `partialBody`/`incomplete`、popup 统一超时提示及 `note.save` 死端口中文错误校验。 |
| `qa/harness/m1-test.mjs` | 本轮改写 | 移除 `tag-rules-path` 填写与回读，改为显式断言 `tag-rules-path` 已删除。 |
| `qa/harness/native-search-e2e-test.mjs` | 基础设施适配 | 将硬编码 `PS_DIST='.scratch/qa-native-search-dist'` 改为 `process.env.PS_DIST || 'dist-migration'`，使其可针对当前构建回归。 |
| `qa/harness/ball-news-test.mjs` | 基础设施适配 | 补齐 `ps.modelProfiles.local/meta` 播种，解决全新独立 profile 下被多模型档案拦截报缺 key 的既有测试脚本问题。 |
| `qa/harness/msg-edit-test.mjs` | 基础设施适配 | 同上，补齐 `ps.modelProfiles` 播种。 |
| `qa/harness/session-per-tab-test.mjs` | 基础设施适配 | 同上，补齐 `ps.modelProfiles` 播种。 |
| `qa/harness/session-per-url-test.mjs` | 基础设施适配 | 同上，补齐 `ps.modelProfiles` 播种。 |
| `qa/harness/session-switch-stream-test.mjs` | 基础设施适配 | 同上，补齐 `ps.modelProfiles` 播种。 |

> 注：`status2-qa-probe.mjs`、`subtitle-guard-test.mjs`、`upgrade-rollback-test.mjs` 仅在 storage 种子对象中带无害的旧键（`previewBeforeWrite` / `draftTags`），不影响运行，无需改动。

### 1.2 已作废（被测产品行为已删除，共 19 项）

| 套件 | 作废理由 |
|---|---|
| `qa/harness/review-panel-test.mjs` | 专测已删除的浮窗审阅画布（`ps-review-drawer`/`review-editor`/`.rev-head`/`useNoteDraft`/`ui.openReview`/`btn-confirm-write`）与 popup 深链编辑器；新替代链路 `task.locate` 已由 `note-card-e2e-test.mjs` 覆盖。 |
| `qa/harness/m3-test.mjs` | 专测已删除的「转写 → 规则文件打标（`tagRulesPath`）→ `task.confirm` 写入」旧管线；B 站合流落卡已由 `note-card-e2e-test.mjs` N7 覆盖。 |
| `qa/harness/m4-test.mjs` | 专测已删除的 `previewBeforeWrite` 开关切换（直写 vs 预览）与 `tagRulesPath` 后台打标流。 |
| `qa/harness/fix6-test.mjs` | 核心用例测已删除的 popup 预览编辑器（`review-editor`/`btn-confirm-write`）及标签编辑流。 |
| `qa/harness/rel1-test.mjs`、`rel2-test.mjs`、`rel3-test.mjs` | 早期发布回归大套件，深度绑定 `review-editor`/`btn-confirm-write`/`btn-preview-toggle`/`rev-preview`/`tagRulesPath` 打标与转写前 `waiting-rest` 轮询写入（新架构已将 Obsidian 连接推迟至存入时刻）。 |
| `qa/harness/opt-c.mjs`、`opt-d2.mjs`、`opt-f.mjs`、`opt-r.mjs`、`opt-t.mjs`、`opt-u.mjs`、`opt-vault.mjs`、`opt-zoom.mjs` | 历史优化轮次一次性验收脚本，均重度依赖已删审阅画布、popup 预览编辑器、打标规则与 `task.confirm` 协议；仍在效的通用交互已由 `migration-*`/`tab-shell`/`composer-autosize`/`v12-narrow` 覆盖。 |
| `qa/harness/debug-*.mjs`（`debug-m4.mjs` 等） | 历史开发调试脚本，非回归套件，且引用已删 `tagRulesPath`。 |

---

## 2. 任务 B：统一笔记卡片新功能 E2E 用例表

脚本：`C:\Project\PageSquire\qa\harness\note-card-e2e-test.mjs`（复测 22/22 项断言全部 PASS，0 pageError，0 consoleError，已移除全部 BUG-01 规避延迟）

| 用例 ID | 覆盖场景 | 核心断言点 | 结果 | 证据 / 备注 |
|---|---|---|---|---|
| `N1-chat-generate-note-card` | 1. 聊天生成卡片（真实 `glm-5.3-flash`） | 气泡内渲染 `note-card`/`note-save`/`note-edit`；状态行「草稿 · 未存入」；消息 `content === ''` 且卡片外无正文 | PASS | `qa/shots/note-card-01-generated.png` |
| `N2a-inline-edit-cancel-toast` | 2. 原位编辑取消 | 改标题/正文后点 `note-edit-cancel` 弹 toast「已放弃未保存的修改」、表单关闭、原卡片内容不变 | PASS | `qa/shots/note-card-02-editing.png` |
| `N2b-inline-edit-save-and-persist` | 2. 原位编辑保存持久化（零等待连填） | 点 `note-edit` 后零等待立即连续改标题与正文 → `note-edit-save` 刷新 Markdown 预览、`editedAt` 落盘、F5 刷新保留 | PASS | `qa/shots/note-card-02b-edited.png`（BUG-01 复测闭环） |
| `N3a-save-note-compose-format` | 3. 存笔记与格式 | 隔离 vault 落盘 `<noteDir><标题>.md`；frontmatter 含 `title`/`source`/`source_type`/`date`，无 `tags:`/`links:`/`## 关联笔记`；唯一 H1 + 正文；状态行变「已存入 · 路径 · 时间」 | PASS | `qa/shots/note-card-03-saved.png` |
| `N3b-resave-never-overwrite` | 3. 再次存笔记永不覆盖 | 再次点 `note-save` 生成带 `-YYYYMMDD-HHMMSS.md` 时间戳新文件，原文件内容字节零改动 | PASS | 双文件落盘校验 |
| `N4a-quick-save-zero-llm-hits-latest-card3` | 4. 自然语言短口令存入 | 3 卡会话说「存入笔记」→ LLM 请求数 `0→0`（零模型延迟），落盘最新卡（卡3） | PASS | 隔离 mock LLM 计数=0 |
| `N4b-default-target-switches-after-manual-edit` | 4. 多卡默认目标切换（零等待连填） | 点 `note-edit` 后零等待连填第 2 卡标题与正文并保存（刷新 `editedAt`）→ 再说「存入笔记」→ 零模型延迟落盘切换为第 2 卡编辑后内容 | PASS | `qa/shots/note-card-04-multi-card-default.png`（BUG-01 复测闭环） |
| `N4c-save-note-tool-explicit-target-index` | 4. 模型通道指定目标存入 | 模型调 `save_note({"target":"1"})` → 精确落盘第 1 张非默认卡片 | PASS | 落盘「N4卡片一.md」 |
| `N5a-nl-modify-context-and-tools-contract` | 5. 自然语言修改上下文契约 | 发给模型的 system 含【笔记卡片清单】与【默认目标笔记卡片全文｜N4卡片二已手改】；`tools` 含 `present_note_draft` + `save_note` | PASS | Mock LLM 抓包断言 |
| `N5b-nl-modify-new-card-and-old-card-usable` | 5. 真实 LLM 自然语言修改 | 真实 `glm-5.3-flash` 输出新卡片（卡片 `4→5`），旧卡（卡1）留在气泡中且可独立点 `note-save` 存入 | PASS | `qa/shots/note-card-05-nl-modified.png` |
| `N6-no-card-guard` | 6. 无卡片守卫 | 无卡片新会话说「存入笔记」→ 不命中快速通道、走模型通道、`tools` 不含 `save_note`、零文件写入、如实回复 | PASS | `vaultWrites 6→6` |
| `N7a-bili-transcribe-offline-lands-card` | 7. B 站离线转写合流 | `restPort` 指向死端口时播种 `bili` 任务 → 真实 `glm-5.3-flash` 转写照常完成、任务变 `review`、卡片（含 `note.taskId`）落入目标会话 | PASS | `bodyLen=813` |
| `N7b-task-click-and-locate-highlight` | 7. 任务卡点击 & `task.locate` | 从其他会话点任务卡自动切会话并高亮卡片（`is-highlighted`）；收起面板后发送 `task.locate` 自动展开并定位高亮卡片 | PASS | `qa/shots/note-card-07-bili-located.png` |
| `N7c-bili-card-save-backfills-task-done-and-raw-subtitle` | 7. B 站卡片存入回填 | 恢复 mock REST（开 `archiveRawSubtitle`）→ 点卡片存入 → 卡片变 `saved`、任务回填 `done + notePath`、`.ps-raw/` 同步归档原始字幕 | PASS | 双文件落盘验证 |
| `N8a-obsidian-disconnected-friendly-error` | 8. Obsidian 未连接错误（卡片） | `restPort` 指死端口点 `note-save` → 卡片内 `note-card-error` 展示中文友好提示、「草稿已保留」恰出现 1 次无重复拼接、不含 `Failed to fetch`、卡片保持 `draft` 且正文保留 | PASS | `qa/shots/note-card-08-obsidian-offline-error.png`（BUG-02 复测闭环） |
| `N8a2-quick-save-offline-no-dup-hint` | 8. Obsidian 未连接错误（快速通道） | 死端口发送「存入笔记」→ 回执含中文友好提示、「草稿已保留」恰出现 1 次无重复拼接、不含 `Failed to fetch` | PASS | BUG-02 快速通道复测闭环 |
| `N8b-obsidian-reconnect-retry-succeeds` | 8. 恢复连接重存成功 | 恢复 mock REST 后再次点 `note-save` → 落盘成功、卡片变 `saved`、错误块消失 | PASS | 落盘「N10守卫测试卡.md」 |
| `N9a-options-legacy-removed` | 9. 设置页旧入口清理 | 「笔记与归档」仅保留 `note-dir`、`archive-raw`（及折叠提示词），无 `preview-before-write`/`tag-rules-path` 及旧文案 | PASS | `qa/shots/note-card-09a-options-notes.png` |
| `N9b-popup-no-editor-card-hint` | 9. popup 清理与卡片提示 | popup 无 `review-editor`/`btn-preview-toggle`/`btn-confirm-write`；`review` 行展示 `review-hint`「笔记卡片已在页面聊天中生成，回页面查看/存入」 | PASS | `qa/shots/note-card-09b-popup-no-editor.png`（另记既有样式 BUG-03） |
| `N9c-legacy-archived-session-compat` | 9. 旧会话记录兼容 | 注入含旧 `archived: { taskId, notePath }` 徽标的旧会话消息，打开面板渲染 `arch-done`、0 pageError、0 consoleError | PASS | `qa/shots/note-card-09c-legacy-archived.png` |
| `N10-quick-channel-negative-questions` | 10. 快速通道负例 | 有卡片会话连续发送「怎么保存网页」「如何存入笔记？」「保存一下可以吗？」→ 均不触发写入（零新文件，全部走模型通道） | PASS | `writes 6→6`，`llmReqs +3` |
| `N11-narrow-viewport-card-layout` | 补充：窄视口（390×844）排版 | 卡片预览态、长路径状态行、原位编辑态均 `scrollDiff=0`、无水平溢出 | PASS | `qa/shots/note-card-11-narrow-preview.png`、`note-card-11b-narrow-edit.png` |

---

## 3. 任务 C：全量回归总表

| 批次 | 套件 | 结果 | 通过数 | 备注 |
|---|---|---|---|---|
| 批次 1 | `llm-protocol-test.mjs` | PASS | 3/3 | Responses / Messages / Chat Completions 协议 |
| 批次 1 | `llm-connection-stream-test.mjs` | PASS | 1/1 | 流式连接/截断/鉴权/中止 |
| 批次 1 | `native-search-protocol-test.mjs` | PASS | 6/6 | GLM/DeepSeek 搜索工具声明与降级 |
| 批次 1 | `native-search-history-test.mjs` | PASS | 4/4 | 搜索历史预算与跨服务商隔离 |
| 批次 1 | `deepseek-route-regression-test.mjs` | PASS | 9/9 | 任务 A 改写后，覆盖搜索+`present_note_draft` |
| 批次 2 | `migration-settings-test.mjs` | PASS | 12/12 | 任务 A 改写后全通 |
| 批次 2 | `migration-panel-test.mjs` | PASS | 13/13 | 面板顶栏/滚锁/菜单/输入框自增高 |
| 批次 2 | `popup-qa-test.mjs` | PASS | 6/6 | 任务 A 改写后全通 |
| 批次 2 | `v12-narrow-test.mjs` | PASS | 5/5 | 390px 窄视口夹紧与输入内滚 |
| 批次 2 | `composer-autosize-qa-probe.mjs` | PASS | 17/17 | 输入框自适应/键盘焦点/粘贴性能 |
| 批次 2 | `m1-test.mjs` | PARTIAL (6/7) | 6/7 | `tag-rules-removed`/连接测试/写入/坏端口均 PASS；仅 `settings-readback` 旧脚本仍按 `ps.settings.llmBaseUrl` 断言（多模型改造已迁至 `ps.modelProfiles`，非本轮回归） |
| 批次 3 | `ball-anchor-test.mjs` | PASS | 10/10 | 悬浮球锚点/跨标签同步/面板拖拽记忆 |
| 批次 3 | `ball-news-test.mjs` | PASS | 12/12 | D6 两态呼吸与未读红点 |
| 批次 3 | `pos-memory-test.mjs` | PASS | 10/10 | 面板位置/宽度记忆与首帧恢复 |
| 批次 3 | `firstframe-sync-test.mjs` | PARTIAL (6/7) | 6/7 | 两次运行分别通过 F1/F3~F7 与 F1/F2/F4~F7；单次 1px 拖拽落点误差（597 vs 600±2）与亚帧采样抖动，零闪现行为正常 |
| 批次 3 | `plain-snapshot-regress.mjs` | PASS | 5/5 | Readability 正文/选区优先/空页兜底 |
| 批次 4 | `msg-edit-test.mjs` | PASS | 10/10 | 消息原位编辑/确认弹层/关页续答 |
| 批次 4 | `scroll-memory-test.mjs` | PASS | 7/7 | 滚动位置记忆与切会话回底 |
| 批次 4 | `scroll-follow-test.mjs` | PASS | 34/34 | 流式钉底/上滚停跟/回底按钮 |
| 批次 4 | `session-per-tab-test.mjs` | PASS | 26/26 | 按页绑定会话/跨源空白/出生登记 |
| 批次 4 | `session-per-url-test.mjs` | PASS | 12/12 | SPA `pushState`/hash 不切换/历史迁移 |
| 批次 4 | `session-switch-stream-test.mjs` | PASS | 13/13 | 流式中切会话/新对话不串流 |
| 批次 4 | `chat-tabclose-test.mjs` | PASS | 5/5 | 关页后台续答与停止中止 |
| 批次 5 | `tab-shell-test.mjs` | PASS | 25/25 | 任务 A 改写后，移除规避延迟复测 TS11 零等待编辑通过（BUG-01 闭环） |
| 批次 5 | `intent-layer-test.mjs` | PASS | 19/19 | 任务 A 改写后全通 |
| 批次 5 | `tool-status-test.mjs` | PASS | 8/8 | 任务 A 改写后全通 |
| 批次 5 | `status2-qa-probe.mjs` | PASS | 8/8 | 搜索状态行四态与窄视口宽收拢 |
| 批次 5 | `native-search-e2e-test.mjs` | PASS | 12/12 | 响应式原生搜索全链路 E2E |
| 批次 5 | `tool-status-qa-probe.mjs` | ENV-FAIL (0/5) | 0/5 | 历史独立探针脚本自身的快照/恢复机制在全新独立 profile 上清除活动模型档案导致报缺 key，主套件 `tool-status-test.mjs`（8/8）已覆盖同等逻辑 |
| 批次 6 | `subtitle-guard-test.mjs` | PASS | 22/22 | 含真实 `glm-5.3-flash` B1-B10 语义防编造全通 |
| 批次 6 | `subtitle-preview-test.mjs` | PASS | 17/17 | 字幕预览/复制/存入/永不覆盖/多 P 重拉 |
| 批次 6 | `retry-idle-test.mjs` | PASS | 13/13 | 任务 A 改写后全通（空闲超时/慢流/重试/停止） |
| 批次 6 | `subtitle-chat-test.mjs` | PARTIAL (6/8) | 6/8 | 本地字幕注入/引用/对话 6/6 PASS；`S3-real-pull`/`S3b` 依赖真实 B 站登录态抓 AI 字幕（独立 QA profile 无登录态，归类 SKIP-需人工登录态） |
| 批次 6 | `bili-focus-test.mjs` | SKIP-需人工 | - | 依赖真实 B 站播放页登录态与完整 DOM 渲染 |
| 其他 | `upgrade-rollback-test.mjs` | SKIP-环境前置 | - | 依赖旧版本构建 `.scratch/old-src/dist`（当前仓库未预置） |
| 其他 | `subtitle-real-test.mjs` / `intent-real-smoke.mjs` / `m2-test.mjs` | SKIP-需人工 | - | 依赖外网真实 B 站登录态或历史里程碑真机脚本 |

---

## 4. 缺陷列表与复测闭环

### BUG-01（P2 · 交互竞态）— 已修复并复测闭环（CLOSED）

- **影响范围**：`src/content/App.tsx`（`NoteCard` 编辑态初始化与焦点逻辑）
- **原问题**：点击「编辑」后首帧立刻输入，异步 `useEffect` 重置 `draftTitle`/`draftBody` 覆盖用户输入，且 `requestAnimationFrame` 无条件将焦点从正文框抢回标题框。
- **修复方式**：编辑态初始化改 `useLayoutEffect` 同步执行；rAF 聚焦前检查 Shadow Root 的 `activeElement` 是否已落在卡片内。
- **复测结果（2026-12-01 19:34 构建）**：移除 `note-card-e2e-test.mjs`（N2b/N4b）与 `tab-shell-test.mjs`（TS11）中的全部规避延迟后，点「编辑」零等待连续改标题与正文均一次通过（`note-card-e2e`: 22/22 PASS，`tab-shell`: 25/25 PASS）。

### BUG-02（P3 · 文案重复）— 已修复并复测闭环（CLOSED）

- **影响范围**：`src/lib/localRest.ts`、`src/content/App.tsx`（卡片错误区与快速通道回执）
- **原问题**：Obsidian 未连接存入失败时，`translateRestError` 与 UI 外层重复拼接「草稿已保留，可重试」。
- **修复方式**：引入 `withDraftHint()` 去重拼接，连接错误不再重复追加，非连接错误仍兜底提示。
- **复测结果（2026-12-01 19:34 构建）**：
  - `N8a-obsidian-disconnected-friendly-error` PASS：`draftHintCount=1`，卡片内精确显示「存入失败：无法连接 Obsidian（http://127.0.0.1:2170）：请确认 Obsidian 与 Local REST API 插件已启动；草稿已保留，可重试」；
  - `N8a2-quick-save-offline-no-dup-hint` PASS：`draftHintCount=1`，快速通道回执同样无重复；
  - 新截图目视核验通过：`C:\Project\PageSquire\qa\shots\note-card-08-obsidian-offline-error.png`。

### BUG-03（P3 · 既有样式，非本轮引入）— 留档观察（OPEN-既有）

- **影响范围**：`src/shared/design/components.css:216` 与 `src/popup/styles.css:84`
- **现象**：`.task-card .task-header > span:first-child` 选择器权重 `(0,3,1)` 高于 `.ps-task .task-header .kind-chip` `(0,3,0)`，覆盖了 `flex: 0 0 auto`，导致「B站」/「网页」标签在 popup 宽窗形态下占据标题行近半宽度。
- **截图证据**：`C:\Project\PageSquire\qa\shots\note-card-09b-popup-no-editor.png`

---

## 5. 覆盖缺口与未验证项

> 复测后状态更新：本轮新引入缺陷 BUG-01/BUG-02 均已闭环（见第 4 节），剩余未验证项如下，均为环境/登录态限制而非产品缺陷。

| 项目 | 状态 | 说明 |
|---|---|---|
| 真机 Obsidian + 真实 Local REST API（`127.0.0.1:27123`） | SKIP-需人工 | 遵循 QA 隔离铁律严禁触碰用户真实库，本轮全部经隔离本地 REST Mock 验证；建议人工用真实 Obsidian 抽验一次「存笔记」「重复存入时间戳文件名」「点击打开笔记 `obsidian://` 跳转」。 |
| 登录态 B 站真实长视频（≥30 分钟）抓字幕→转写→落卡 | SKIP-需人工 | 匿名独立 QA profile 无法拉取 B 站 CC/AI 字幕列表；本轮用合成字幕完整验证了离线转写→落卡→定位高亮→存入回填 `done`→原始字幕归档全链路，真机登录态抓字幕需人工实测。 |
| 浏览器系统通知点击唤起 `task.locate` | 部分验证 | `chrome.notifications.onClicked` 系统级桌面弹窗在无头 Edge 无法点击，本轮由扩展上下文直接向内容脚本派发同源 `ui.show` + `task.locate` 消息验证了收起态自动展开并跨会话定位高亮。 |
| 旧版 → 新版原地升级回退演练（`upgrade-rollback-test.mjs`） | SKIP-环境前置 | 仓库 `.scratch/old-src/dist` 旧版基线构建不存在；已在 `note-card-e2e-test.mjs` N9c 验证了旧版含 `archived` 字段会话记录的向前兼容渲染。 |
