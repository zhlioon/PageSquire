# PageSquire 0.3.4 独立 QA 验收与全量回归报告

- **测试日期**：2026-12-02
- **被测版本 / 提交范围**：`3394701` ~ `66b81ae`（共 5 笔提交，构建产物 `dist-migration` 已同步至 `66b81ae`）
- **测试环境**：Windows 11 x64 · 无头 Microsoft Edge（Playwright `channel: 'msedge'`）· 独立 `PS_QA_PROFILE` · 隔离测试库（`.scratch/vault-psqa` 与 `.scratch/vault-psqa-notecard`）+ 本地 REST Mock（端口 `27224` 及随机临时端口）· 本机 Python + PyYAML `6.0.2` · 真实模型 `glm-5.3-flash`（用于 `note-card-e2e` 的 N1/N5b/N7a）与本地可控 Mock SSE LLM
- **安全与隔离核验**：全程未触碰用户真实 Obsidian 库（`127.0.0.1:27123`）与用户日常浏览器配置；未修改任何产品代码（`src/*`、`public/*`、`DESIGN.md`、`package.json` 一律只读）；未修改仓库内既有的三份独立回归报告。

## 一、总体结论

**在本轮已执行的 22 套自动化测试（2 套白盒单测 + 2 套 E2E 专项 + 18 套核心基线，共计 496 项断言）范围内，全部 496/496 项通过，未发现产品级回归或阻塞缺陷。**

本轮同时完成了测试底座与旧用例适配（均仅限 `qa/harness/`）：
1. `qa/harness/lib.mjs`：`clearSessionStorage` 补充清理 `ps.d.*`（按会话草稿键），防止跨套件残留 `ps.d.__blank__` 污染后续套件输入框初始值。
2. `qa/harness/note-card-unit-test.mjs`：保留原 80 项有效单测，新增 4 组共 18 项 0.3.4 白盒探针（98/98）。
3. `qa/harness/note-card-e2e-test.mjs`：适配 P1-03 移除全部前端正则口令（`N3e`/`N4a`/`N4b`/`N8a2`/`N10`）、适配清空日期留空（`A8b`），并新增功能 5 按会话草稿暂存/恢复 E2E 闭环（`D1`~`D5`，总计 48/48）。
4. `qa/harness/intent-layer-test.mjs`：适配 P1-03 移除全部前端正则口令（`F4`/`F7`/`F8`/`F15`/`F16` 改为验证全量走模型通道及「不要了」不误杀跨会话待处理任务，总计 19/19）。
5. `qa/harness/tab-shell-test.mjs`：首次运行基线时 `TS2b-confirm-clears-pending-dot` 因旧测试仍依赖已移除的前端「存进去」正则快捷通道而失败（非产品缺陷）；已将 `TS2b` 的 Mock LLM 适配为返回 `save_note` 工具调用，复跑 25/25 通过。

---

## 二、白盒单元测试明细（181 / 181）

### 2.1 `qa/harness/note-card-unit-test.mjs`（98 / 98）

合并打包 `src/lib/pipeline.ts`、`src/lib/sessions.ts`、`src/lib/localRest.ts`、`src/background/chat.ts`、`src/shared/drafts.ts`，确保共享同一模块图与内存锁表。

| 分组 | 用例数 | 通过 | 覆盖要点 |
|---|---:|---:|---|
| `normalizeNoteTags` | 9 | 9 | 数组/多分隔符拆分、前导 `#` 清理、20 项截断、非字符串容错 |
| `findDefaultNoteCard` | 7 | 7 | 空数组、单卡、多卡 `ts`/`savedAt`/`editedAt` 优先级与同分取后者 |
| `translateRestError` | 9 | 9 | 网络/Abort/ECONNREFUSED/401 中文翻译、零 `Failed to fetch` 与零「草稿」字样 |
| `stripDuplicateH1` | 8 | 8 | 全半角归一化、长度 ≥8 双向前缀、短标题保护、只剥一次 |
| `composeNote` | 4 | 4 | 完整 YAML frontmatter、空 tags 省略、长字段转义与截断 |
| `buildLlmMessages` | 9 | 9 | 无卡/多卡清单、元信息摘要、默认目标全文、同轮文字与无文字卡片历史过滤 |
| `composeNoteTurnText` | 13 | 13 | `SEARCH_UNAVAILABLE_NOTICE` 前缀拼接、去重与空串边界 |
| `0.3.3#1-sessionLock` | 3 | 3 | 同会话并发与 7 路混合写零丢失、跨会话不互阻 |
| `0.3.3#2-staleEditPreserved` | 4 | 4 | 写入挂起期间新编辑不被回退，`stalePreserved: true` 且保留新版内容与 `draft` 态 |
| `0.3.3#3-yamlEscape` | 7 | 7 | 特殊字符双引号转义、超长 URL 不截断、PyYAML `6.0.2` 往返解析 |
| `0.3.3#4-atomicIfNoneMatch` | 4 | 4 | `If-None-Match: *` 遇 412 / 500 `file exists` 自动换名重试、401/网络错立停 |
| `0.3.3#5-inFlightMergeLock` | 3 | 3 | 同卡正序/反序并发合并为 1 次 PUT、写完释锁后再次存入生成新副本 |
| **`0.3.4#P1-01-crossCardNoMerge`** | **3** | **3** | 挂起缺省 `mid` 存卡甲 → 期间 `updateNoteCard` 编辑卡乙成新默认目标 → 再发缺省 `mid` 存卡乙 → 断言 **2 次独立 PUT** 分别落盘甲/乙内容并返回各自不同 `notePath` |
| **`0.3.4#P1-02-sessionCleanupLockRecheck`** | **4** | **4** | `createSession` 快照后屏障期间对空会话 `appendMessage` → 旧会话与新消息完好保留，真为空会话及其 `ps.d.<id>` 正常清理；`pruneExpiredSessions(30)` 快照后屏障期间对过期会话 `updateNoteCard` → 该会话与新版卡片完好保留，真过期会话及其 `ps.d.<id>` 正常清理 |
| **`0.3.4#yamlC1AndEmptyDate`** | **5** | **5** | `yamlQuote`/`composeNote`/`composeRawSubtitleArchive` 清理 `U+0081`/`U+0085`/`U+009F` 等 C1 控制字符，PyYAML `6.0.2` 零报错解析；`date: ""` 卡片存入落盘含 `date: ""` 且卡片回写 `date === ""` 不回填当天时间；对照 `date: undefined` 老卡片仍自动补当天时间 |
| **`0.3.4#sessionDrafts`** | **6** | **6** | 同会话并发 `setComposerDraft` + `setNoteEditDraft` 互不覆盖；清空单项另一项保留；两项均空自动移除 `ps.d.<sid>`；`deleteSession` 与 `deleteSessionDraft` 清理草稿键 |

### 2.2 `qa/harness/ui-fixes-unit-test.mjs`（83 / 83）

| 套件 | 通过 / 总数 | 覆盖要点 |
|---|---:|---|
| `ui-fixes-unit-test.mjs` | 83 / 83 | `canScrollAxis`、`canScrollInWheelDirection`、`decideWheel`、`isAtBottom`、`finishAction`、`canClearUnread`、`initialPanelVisible` |

---

## 三、E2E 专项验收明细（67 / 67）

### 3.1 `qa/harness/note-card-e2e-test.mjs`（48 / 48）

重点 0.3.4 专项与适配验证项：
- **P1-03 移除全部前端正则口令（全走模型通道）**：
  - `N3e-nl-save-unblocked-when-button-locked-creates-third-copy`（PASS）：按钮置灰「已存入」态发「存入笔记」→ 走模型通道（`llmReqs: 0→1`，`tools` 含 `save_note`）调用 `save_note` 另存第 3 份带时间戳副本，前两份文件字节不变。
  - `N4a-model-save-note-hits-latest-card3`（PASS）：3 卡会话发「存入笔记」→ 走模型通道（`llmReqs: 1→2`）调 `save_note` 命中默认目标卡 3。
  - `N4b-default-target-switches-after-manual-edit`（PASS）：手改卡 2 后发「存入笔记」→ 走模型通道（`llmReqs: 2→3`）调 `save_note` 切换落盘卡 2 新版内容。
  - `N8a2-model-save-offline-no-dup-hint`（PASS）：Obsidian 死端口离线时发「存入笔记」经模型 `save_note` 返回单次「笔记内容已保留，可重试」，无「草稿」与 `Failed to fetch`。
  - `N10-negative-questions-and-discard-no-cross-session-cancel`（PASS）：有卡片会话且另一会话存在 `review` 待处理任务时，发送「怎么保存网页」「如何存入笔记？」「保存一下可以吗？」「不要了」「放弃」全部 5 条均走模型通道（`llmReqs +5`），零文件写入，且另一会话 `review` 任务完好保持 `review` 未被跨会话取消。
- **清空日期留空（`c74060a`）**：
  - `A8a-no-args-still-inherits-old-meta`（PASS）：不传 `sourceUrl`/`date` 仍继承旧值。
  - `A8b-empty-string-clears-source-and-date-preserved-on-save`（PASS）：清空日期后预览 `[data-testid="note-meta-date"]` 显示「未填写」；点击「存笔记」后落盘文件含 `date: ""`、会话卡片 `date === ""`、预览仍为「未填写」，不回填当天时间。
- **功能 5 按会话暂存与恢复（`66b81ae`）**：
  - `D1-draft-switch-session-restores-edit-and-composer`（PASS）：会话 A 编辑卡片标题/正文（未保存）+ 底部输入框打字 → 点「新对话」建会话 B（输入框为空、无编辑框）并在 B 输入草稿 → 历史层切回 A → A 卡片自动进入编辑态，标题/正文与底部输入框草稿全部完好恢复。
  - `D2-draft-f5-reload-restores-edit-and-composer`（PASS）：在会话 A 执行 F5 刷新 → 自动保持卡片编辑态，标题/正文草稿与底部输入框草稿全部完好。
  - `D3-cancel-clears-edit-draft-and-isolates-session-b`（PASS）：在会话 A 点「取消」→ 弹「已放弃未保存的修改」回到预览态；切去会话 B 验证 B 输入框草稿完好；切回 A 验证保持预览态不再弹出编辑框且 A 输入框草稿仍在。
  - `D4-send-clears-composer-draft-permanently`（PASS）：会话 B 发送消息后输入框清空，F5 刷新不再回填，且 `ps.d.<sidB>` 已删除（`null`）。
  - `D5-save-clears-note-edit-draft-stays-preview`（PASS）：会话 A 编辑保存成功后清除 `noteEdit` 草稿，切走切回保持保存后的预览态。
- **其余既有 N1~N9、N11、R12~R16、A1~A9（含真实 LLM `glm-5.3-flash` 生成/修订/B 站转写与关页续答）**：全部 36/36 通过。

### 3.2 `qa/harness/intent-layer-test.mjs`（19 / 19）

隔离 REST Mock 在线（端口 `27224`），全部 19 项无 SKIP 通过：
- `F1-model-convert`、`F2-no-false-positive`、`F3-model-subtitle`、`F4-write-command`（验证发「存进去」走模型通道 `reqs=1` + `save_note` 落盘）、`F7-model-save-note-no-archive`（验证发「存入笔记」走模型通道 `reqs=1` + 零多余任务）、`F8-write-and-discard-no-misfire`（验证「怎么保存网页」「不要了」均走模型通道且不误杀其他会话 `review` 任务）、`F11-save-note-tool`、`F12-question-no-tool`、`F13-tool-result-feed`、`F14-present-note-draft-card`、`F15-strip-dup-h1`、`F16-hyphen-suffix-strip`、`F2b-empty-draft-guard`、`F17-refresh-page`、`F18a-empty-retry`、`F18b-empty-error`、`F19-card-title-and-body`、`F5-model-tool-call`、`F6-stop-running`。

---

## 四、18 套核心基线回归明细（248 / 248）

每套均使用独立临时 `PS_QA_PROFILE` 执行，执行后即清理临时目录。

| # | 套件 | 通过 / 总数 | 备注 |
|---:|---|---:|---|
| 1 | `ui-fixes-e2e-test.mjs` | 15 / 15 | 首帧收起/展开、呼吸光晕、未读红点、滚轮不链式透传 |
| 2 | `session-per-tab-test.mjs` | 26 / 26 | 按标签页隔离、空白新鲜态、续聊 chips、任务归属隔离 |
| 3 | `session-per-url-test.mjs` | 12 / 12 | 同标签页换 URL / SPA `pushState` 切换与流式中止 |
| 4 | `session-switch-stream-test.mjs` | 13 / 13 | 流式输出中切会话/新对话不回跳、旧会话停流保留 |
| 5 | `chat-tabclose-test.mjs` | 5 / 5 | 关页后台续答、手动停止与断网报错落盘 |
| 6 | `msg-edit-test.mjs` | 10 / 10 | 消息编辑重生成、二次确认、键盘交互与关页续跑 |
| 7 | `ball-anchor-test.mjs` | 10 / 10 | 悬浮球四边锚点、视口缩放回弹与跨页同步 |
| 8 | `ball-news-test.mjs` | 12 / 12 | 悬浮球活动态呼吸、完成未读红点与展开清零（含 1 条常规 OBS 记录） |
| 9 | `pos-memory-test.mjs` | 10 / 10 | 面板拖拽位置与宽度记忆、首帧无跳变 |
| 10 | `firstframe-sync-test.mjs` | 7 / 7 | 首帧零闪烁落位与 `finally` 兜底就绪 |
| 11 | `scroll-follow-test.mjs` | 34 / 34 | 流式贴底、上滚解钉、回底按钮与零折叠帧 |
| 12 | `scroll-memory-test.mjs` | 7 / 7 | 会话滚动位置记忆、刷新恢复与切会话置底 |
| 13 | `migration-settings-test.mjs` | 12 / 12 | 5 分类设置页、脏态检测、端口校验、popup 任务卡 |
| 14 | `migration-panel-test.mjs` | 12 / 12 | 浮窗顶栏、自适应输入框、Esc 逐层关闭与宿主滚动不锁 |
| 15 | `retry-idle-test.mjs` | 13 / 13 | 静默超时判死、自动重试、保留部分正文与白名单防误重入 |
| 16 | `tab-shell-test.mjs` | 25 / 25 | 适配 P1-03（`TS2b` 改为模拟模型调 `save_note`）后全通过 |
| 17 | `tool-status-test.mjs` | 8 / 8 | 工具状态行展示、停止无残留与签名端点校验 |
| 18 | `subtitle-preview-test.mjs` | 17 / 17 | 独立运行（套件自带 `rest-vault-mock`），预览/复制/存盘/降级全通过 |

> 注：批量运行 Batch 3 时，因外层脚本预启动了端口 `27224` 的 `rest-vault-mock.mjs`，导致自带 mock 启动逻辑的 `subtitle-preview-test.mjs` 触发端口占用 `EADDRINUSE`；改为独立运行后 `subtitle-preview-test.mjs` 17/17 一次性通过，属测试编排因素而非产品缺陷。

---

## 五、未验证边界与局限说明

以下范围不在本轮自动化覆盖内，结论不向这些维度外推：
1. **真实 Obsidian 桌面端及 Local REST API 插件（`127.0.0.1:27123`）**：本轮严格按安全守则隔离，仅针对本地等价 `rest-vault-mock` 与隔离目录验证文件落盘、`If-None-Match: *` 412/500 冲突换名与 YAML 格式。
2. **真实 B 站登录态视频字幕抓取**：本轮 B 站视频字幕流均由 Playwright `ctx.route` 模拟（`subtitle-preview` S6d 走匿名公开请求确认降级路径），未覆盖携带真实 Cookie 的 WBI 签名在线拉取。
3. **跨浏览器兼容性**：本轮全部 E2E 运行于 Windows 11 无头 Microsoft Edge，未在 Google Chrome、macOS 或有头交互环境中实测。
4. **真实 LLM 端到端意图识别准确率**：本轮 `N1`/`N5b`/`N7a` 使用真实模型 `glm-5.3-flash` 验证了卡片生成、修改与转写，但 `N3e`/`N4a`/`N4b`/`N10` 及 `intent-layer` 中自然语言「存入笔记」「不要了」的 `save_note` 决策与拒调均在可控 Mock LLM 下验证工具链与无前端正则拦截，不代表所有真实大模型在复杂语境下的零误判。
