# PageSquire 0.3.3「数据保护与防重加固」独立 QA 验收报告

- **验收日期**：2026-12-02
- **被测产物**：`dist-migration`（构建于 2026-12-02 19:17，对应工作区未提交的 0.3.3 变更：`src/lib/sessions.ts`、`src/lib/pipeline.ts`、`src/lib/localRest.ts`、`src/background/index.ts`、`src/content/App.tsx`）
- **运行环境**：Windows 11 x64、Node.js v22.18.0、Python 3.11 + PyYAML 6.0.2、无头 Microsoft Edge（隔离配置 `PS_QA_PROFILE`、隔离测试库 `.scratch/vault-psqa` 与 `.scratch/vault-psqa-notecard`，未触碰用户日常浏览器配置及 `127.0.0.1:27123` 真实 Obsidian 库）
- **独立 QA 边界**：严禁且未修改任何产品代码（`src/*`、`public/*`、`DESIGN.md`、`package.json` 一律只读）；未触碰他人未跟踪报告 `qa/INDEPENDENT_REGRESSION_0.3.1_2026-12-02.md` 和 `qa/REGRESSION_MERGE_1cb39bc_2026-12-02.md`。

---

## 一、验收结论

**在本轮已执行用例范围内通过**：0.3.3「数据保护与防重加固」全部 5 项核心机制（同会话写串行队列与跨会话不阻塞、写入期间新编辑防回退、YAML 特殊字符安全转义与 PyYAML 往返一致、`If-None-Match: *` 原子防同名覆盖、同卡在途合并锁与 UI 按钮置灰/编辑重亮/自然语言不锁）均已通过白盒单测与无头 Edge E2E 实证；18 套核心 E2E 回归套件与 2 套白盒套件均已执行并核验。

> 严谨声明：本结论仅覆盖本轮已执行的自动化白盒与隔离环境 E2E 用例，不代表“0 缺陷”，亦不覆盖文末列出的未验证边界（真实 Obsidian 进程、真实 B 站登录态字幕、Chrome 浏览器等）。

---

## 二、白盒单元测试结果

### 1. 统一笔记卡片与 0.3.3 数据保护专项（`qa/harness/note-card-unit-test.mjs`）

将 `src/lib/pipeline.ts`、`src/lib/sessions.ts`、`src/lib/localRest.ts`、`src/background/chat.ts` 通过 esbuild 合并打包（共享同一模块图与锁表，模拟真实 Service Worker 运行态）后执行，**总计 80 / 80 通过（原有 59 项 + 本轮新增 21 项）**：

| 测试分组 | 覆盖范围 | 结果 |
| --- | --- | --- |
| 原有 7 组（`normalizeNoteTags`、`findDefaultNoteCard`、`translateRestError`、`stripDuplicateH1`、`composeNote`、`buildLlmMessages`、`composeNoteTurnText`） | 保留全部 59 项有效单测；同步 `composeNote` 中 `source: "https://example.com/post"` 双引号断言 | **59 / 59** |
| `0.3.3#1-sessionLock` | 带人为异步延迟的内存 `chrome.storage.local` 替身：① 同会话并发 `appendMessage` + `updateNoteCard` 双双保留；② 同会话 7 路混合并发写（append ×3 / updateNoteCard / replaceMessageByMid / renameSession / setSourcePinned）零丢失；③ 不同会话 ID 并发互不串行阻塞（B 在 A 140ms 锁持有期间提前完成） | **3 / 3** |
| `0.3.3#2-staleEditPreserved` | 挂起 `saveNoteCard` 的 `PUT` 期间调用 `updateNoteCard` 修改正文/标题/元信息并更新 `editedAt`，再放行 `PUT` 返回 `204`：① 落盘 Markdown 为写入开始前的旧版；② 返回 `stalePreserved === true` 与有效 `notePath`；③ 会话卡片保留全部新版内容与元信息；④ 保持 `status === 'draft'` 且已记录 `notePath` 与 `savedAt` | **4 / 4** |
| `0.3.3#3-yamlEscape` | 对 `composeNote` 和 `composeRawSubtitleArchive` 输入含冒号/井号/双引号/反斜杠/换行的 `source`、含双引号/制表符的 `date` 以及 194 字符正常 URL：① 不截断长 URL；② 本地 **PyYAML 6.0.2** (`yaml.safe_load`) 解析 frontmatter 后，精确往返还原 `source`、`date` 及超长 URL | **7 / 7** |
| `0.3.3#4-atomicIfNoneMatch` | ① `GET` 返回 404 但首次 `PUT` 返回 `412` → 验证携带 `If-None-Match: *` 并自动换带时间戳的新文件名重试成功、不覆盖原路径；② `500 file exists` 同样触发换名重试成功；③ 非冲突错误（`401` 与 `TypeError('Failed to fetch')`）立即停止重试（`PUT=1`）并抛出翻译后的中文提示（「认证失败（401）」/「无法连接 Obsidian」+「笔记内容已保留，可重试」） | **4 / 4** |
| `0.3.3#5-inFlightMergeLock` | ① 挂起 `PUT` 同时并发 2 次 `saveNoteCard(sid, mid)` + 1 次缺省 `mid` 的 `saveNoteCard(sid)` → 仅触发 **1 次** `PUT` 且三者拿到完全相同 `notePath`；② 反序并发（先缺省 `mid` 后显式 `mid`）同样合并为 1 次 `PUT`；③ 写入完成后再次调用 `saveNoteCard(sid)`（模拟自然语言再次存入）→ 不拦截，正常发出新 `PUT` 生成带时间戳副本 | **3 / 3** |

### 2. 界面四项修复白盒（`qa/harness/ui-fixes-unit-test.mjs`）

- 结果：**83 / 83 通过**（`canScrollAxis`、`canScrollInWheelDirection`、`decideWheel`、`isAtBottom`、`finishAction`、`canClearUnread`、`initialPanelVisible`）。

---

## 三、笔记卡片 E2E 专项结果（`qa/harness/note-card-e2e-test.mjs`）

本轮同步脚本并修复 `0/0` 假绿退出码漏洞（引入 `fatal` 标志与 `recordedCount > 0` 校验，中途异常或 0 用例强制以退出码 2 失败）、适配 `A4` 新标签默认收起（先点击悬浮球展开面板）、同步 `source: "..."` 双引号断言、并将 `N3` 扩展为 `N3a–N3e`（同步调整 `N5b` 在重存已锁定的旧卡前先编辑解锁）。

- 真实模型探活：`glm-5.3-flash` 返回 HTTP 200（`N1`、`N5b`、`N7a` 走真实模型链路，其余按套件原设计走本地可控 Mock LLM）。
- **结果：43 / 43 通过**（0 页面异常 `pageErrors`）。

### 本轮新增 / 更新关键实证摘要（`N3a–N3e` & `A4`）

| 用例 ID | 实测结果与关键证据 | 状态 |
| --- | --- | --- |
| `N3a-save-note-compose-format-and-button-locked` | 首次点击 `note-save` 写入 `11_Generate/.ps-qa-notecard/QA原位编辑后标题.md`，请求头实测 `if-none-match: *`，frontmatter 含 `source: "http://127.0.0.1:<port>/article"`；状态行变为「已存入」，`note-save` 按钮置为 `disabled` 且文案为「已存入」 | PASS |
| `N3b-saved-button-disabled-ignores-clicks` | 在按钮 `disabled`（「已存入」）状态下强制连续点击 3 次，写入计数保持 `1 → 1`，不产生额外文件 | PASS |
| `N3c-noop-edit-keeps-saved-locked` | 点「编辑」一字不改直接点「保存」，弹出 toast「内容未修改」，卡片仍为 `data-status="saved"`，`note-save` 保持 `disabled`「已存入」 | PASS |
| `N3d-edit-reenables-save-and-creates-second-copy` | 点「编辑」修改正文保存后，状态行显示「未存入（有新修改）·上次：…QA原位编辑后标题.md」，「打开笔记」按钮保留可见，`note-save` 重新启用并恢复「存笔记」；再次点击存入第 2 份副本 `QA原位编辑后标题-20261202-193000.md`（`if-none-match: *`），第 1 份文件字节完全未变，按钮再次置灰「已存入」 | PASS |
| `N3e-nl-save-unblocked-when-button-locked-creates-third-copy` | 按钮处于 `disabled`「已存入」状态下，经输入框发送自然语言「存入笔记」，不拦截，另存第 3 份副本 `QA原位编辑后标题-20261202-193000-2.md`（`if-none-match: *`），前两份文件字节均保持原样 | PASS |
| `A4-tabclose-detached-persists-text-and-card` | 关页后新开标签页 B 默认收起，先点悬浮球展开浮窗，验证气泡内同轮文字与卡片完整落盘恢复 | PASS |

---

## 四、全量基线回归结果

所有套件均使用独立 `PS_QA_PROFILE` 分段运行；同步更新了 `qa/harness/session-per-tab-test.mjs` 的 `T9c` 过时任务卡断言（对齐统一笔记卡片设计：聊天流只渲染 `failed` 态任务卡，不再重复渲染多余 `review` 态任务卡）以及 `qa/harness/subtitle-preview-test.mjs` 的 `S3b` `source: "..."` 双引号断言。

| 类别 | 套件名称 | 结果 | 说明 |
| --- | --- | --- | --- |
| 白盒单测 | `note-card-unit-test.mjs` | **80 / 80** | 原有 59 + 本轮 0.3.3 新增 21 |
| 白盒单测 | `ui-fixes-unit-test.mjs` | **83 / 83** | 界面四项修复纯函数全绿 |
| 专项 E2E | `note-card-e2e-test.mjs` | **43 / 43** | 含真实 `glm-5.3-flash` + 本轮 N3a–N3e |
| 专项 E2E | `ui-fixes-e2e-test.mjs` | **15 / 15** | 界面四项修复全绿 |
| 会话与流式 | `session-per-tab-test.mjs` | **26 / 26** | `T9c` 同步统一笔记卡片断言后全绿 |
| 会话与流式 | `session-per-url-test.mjs` | **12 / 12** | 首跑 `B13` 因 `openExtPage` 未等选项页挂载出现 1 次瞬时竞态（11/12），复跑 12/12 通过 |
| 会话与流式 | `session-switch-stream-test.mjs` | **13 / 13** | 全绿 |
| 会话与流式 | `chat-tabclose-test.mjs` | **5 / 5** | 全绿 |
| 会话与流式 | `msg-edit-test.mjs` | **10 / 10** | 全绿 |
| 悬浮球与位置 | `ball-anchor-test.mjs` | **10 / 10** | 全绿 |
| 悬浮球与位置 | `ball-news-test.mjs` | **12 / 12** | 全绿（含 1 项既定 OBS 观察记录） |
| 悬浮球与位置 | `pos-memory-test.mjs` | **10 / 10** | 全绿 |
| 悬浮球与位置 | `firstframe-sync-test.mjs` | **6 / 7** | `F3-refresh-zero-flash` 两次执行均在 `dragBallTo(p3, 700, 600)` 时落于 `(700, 596)`（期望 `600±2`）：原因为脚本 `waitBallSeen` 后未等 160ms `ps-arrive` 入场动画结束即读取球盒坐标（含 +4px `translateY`）；F5 刷新本身 0ms 同拍渲染且与镜像 `ay=304` 误差 0px，属测试脚本既有动画窗口偏差，非 0.3.3 产品回归 |
| 滚动体验 | `scroll-follow-test.mjs` | **34 / 34** | 全绿 |
| 滚动体验 | `scroll-memory-test.mjs` | **7 / 7** | 全绿 |
| 面板与设置 | `migration-settings-test.mjs` | **12 / 12** | 全绿 |
| 面板与设置 | `migration-panel-test.mjs` | **12 / 12** | 全绿 |
| 任务与意图 | `retry-idle-test.mjs` | **13 / 13** | 全绿 |
| 任务与意图 | `intent-layer-test.mjs` | **19 / 19** | 隔离 `rest-vault-mock` (27224) 下全绿 |
| 任务与意图 | `tab-shell-test.mjs` | **25 / 25** | 隔离 `rest-vault-mock` (27224) 下全绿 |
| 任务与意图 | `tool-status-test.mjs` | **8 / 8** | 全绿 |
| 字幕预览 | `subtitle-preview-test.mjs` | **17 / 17** | 同步 `S3b` `source: "..."` 双引号断言后全绿；`S6d` 在匿名无登录态下如实走降级截断分支 |

- **汇总**：2 套白盒单测 **163 / 163**；20 套 E2E 套件（含笔记卡片与界面修复专项）**319 / 320**（唯一 1 项未通过为 `firstframe-sync` 的 `F3` 拖拽入场动画 4px 偏移脚本问题，已定位与 0.3.3 变更无关）。

---

## 五、未验证边界与风险说明

以下范围未纳入本轮自动化覆盖，交付或发布前如需覆盖应单独验证：
1. **真实 Obsidian 客户端与真实 Local REST API 插件（5.5.0+ 及旧版）**：本轮全部通过隔离 Mock REST 服务验证 `If-None-Match: *` → `412` 及 `500 file exists` 语义，未连接用户真实库 `127.0.0.1:27123`；未验证 `obsidian://` 协议唤起行为。
2. **真实 B 站登录态字幕抓取**：`subtitle-preview` 的 `S6d` 在无登录态隔离浏览器中按预期触发匿名无 CC 字幕降级分支，未在真实 B 站登录态下实测。
3. **跨浏览器与系统集成**：本轮仅在 Windows 无头 Edge 下执行，未覆盖 Chrome、桌面系统通知弹窗以及浏览器账户同步。
4. **多上下文真实跨进程高频竞态**：`src/background/index.ts` 的 `session.op` 跨上下文代理经由 E2E 常规路径（编辑/发送/存入）间接覆盖，并发确定性屏障验证在 Node 白盒中直接覆盖 `withSessionLock` 与 `mutateNoteCard`。
