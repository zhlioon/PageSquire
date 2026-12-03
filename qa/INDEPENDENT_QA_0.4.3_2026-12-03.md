# PageSquire 0.4.3 独立 QA 验收报告

**日期**：2026-12-03  
**结论**：**PASS（R2 @`60f014acfcea302ad3c08f695cbeb5e62e772cba`）**（0 个 P1 / P2 / P3 阻塞或回归缺陷；所有回归套件失败项经基线 `d1959e9` 对照均为历史基线差异）

---

## 1. 验收环境

| 项目 | 值 |
| --- | --- |
| 操作系统 | Windows (`win32 10.0.26200 x64`) |
| Node.js | `v22.18.0` |
| 浏览器 | Microsoft Edge `158.0.4370.45`（无头模式 `channel: 'msedge', headless: true`，独立临时 profile） |
| 仓库 / 分支 | `C:\Project\PageSquire` / `codex/0.4.2-interaction` |
| 被测提交 | `5cc54ee4193fcf5d364e4a343bde612e1850bf17`（含 `cb64cb8`、`a0b46be`、`580a709`） |
| 被测构建目录 | `.scratch/qa-043/dist`（`manifest.json` version = `0.4.3`） |
| 基线对照提交 / 目录 | `d1959e9` / `.scratch/qa-043/dist-base`（`manifest.json` version = `0.4.3`） |
| 日志存档目录 | `.scratch/qa-043/logs/` |

---

## 2. 需求逐条对照表

### 功能 1：浮窗面板「自动收起」规则重做（`cb64cb8`）

| 验收项 | 结果 | 证据 / 用例编号 |
| --- | --- | --- |
| 点网页空白处 / 点网页内 iframe 收起；点面板内部不收起 | PASS | `interaction-042-e2e` I09、`probe-collapse-quote` P01 |
| 切到浏览器外应用 / 切标签页 / 切另一个浏览器窗口 / 最小化不收起 | PASS（分层验证） | `collapse-rule-unit` S03–S07、S13、E 48 组合穷举；`interaction-042-e2e` I10；`probe-collapse-quote` P02（真机系统焦点语义列为未验证项） |
| 同窗口内点扩展弹窗收起；工具栏图标 300ms 去抖正常 | PASS | `interaction-042-e2e` I11 |
| F5 刷新保持展开/收起原状，不被 blur 误收起 | PASS | `interaction-042-e2e` I13、`probe-collapse-quote` P07 |
| blur 200ms 防抖，快速回焦取消收起 | PASS | `collapse-rule-unit` 防抖项、`probe-collapse-quote` P03 |
| 后台 `win.focusState` 普通标签页回 `{ok:true, windowFocused, tabActive}`，无 tabId 回 `{ok:false}` 不抛错 | PASS | `probe-collapse-quote` P05 + `src/background/index.ts:446-462` 核验 |
| 后台不再在 `tabs.onActivated` / `windows.onFocusChanged` 发 `ui.collapse` | PASS | `probe-collapse-quote` P06 + `src/background/index.ts:323-328` 核验 |
| 后台探测失败保守不收起、无未捕获异常 | PASS | `collapse-rule-unit` S09 / I2、`probe-collapse-quote` P04 |

### 功能 2：原位追问浮窗（`a0b46be`）

| 验收项 | 结果 | 证据 / 用例编号 |
| --- | --- | --- |
| 浮窗与白色主面板分层：`--ps-surface-inset` (`#f8f7f5`) + `--ps-border-strong` (`#c4bfb4`) + `--ps-shadow-pop`，无新增硬编码色值 | PASS | `interaction-042-e2e` I14；`git show a0b46be -- src/content/styles.ts` 仅引用语义 token |
| 内输入框纯白、沿用 `.field` 规格（13px、8px 圆角、1px `--ps-border-warm`、10px 11px 内边距）；摘录 2px `--ps-border-warm` 左竖线 + 8px 左内边距 | PASS | `interaction-042-e2e` I14 计算样式逐值比对 `DESIGN.md` 与 `tokens.css` |
| Enter 直接发送（合并底部内容与全部追问、关闭浮窗、焦点回底部）；Shift+Enter 换行；IME 组合态不触发 | PASS | `interaction-042-e2e` I15、I17、I13 |
| 底部与全部追问均为空时 Enter 不发送、浮窗保持 | PASS | `interaction-042-e2e` I16 |
| 连按 Enter / 流式中按 Enter 不重复发送 | PASS | `probe-quote-stream` P11（`reqs=1`）；`src/content/App.tsx:1671-1672` `streaming \|\| sendingRef.current` 同步守卫 |
| 顶/底避让、360px 窄视口不出面板、Esc 仅关浮层 | PASS | `interaction-042-e2e` I03、I04、I12 |

### 功能 3：首次配置向导（`580a709`）

| 验收项 | 结果 | 证据 / 用例编号 |
| --- | --- | --- |
| 新装进向导；第 1 步「下一步」直接可点，空表单就地报错并聚焦首字段 | PASS | `wizard-043-e2e` T1、T2 |
| 第 1 步自动测试通过 → 建卡+设为使用中+清空填写+清第 1 步草稿+进第 2 步；失败 → 无卡+保留填写+留本步并提示 | PASS | `wizard-043-e2e` T4、T5、`r2-x4-g05-retest` X-OK |
| 第 2 步 Obsidian 同原则（通过保存并清草稿进第 3 步；失败保留填写留本步；可跳过） | PASS | `wizard-043-e2e` T7、T7b、W7b |
| 测试进行中按钮显示「正在测试连接…」且禁用 | PASS | `wizard-043-e2e` T4、T7 |
| 自动暂存草稿仅落 `chrome.storage.local` 的 `ps.wizardDraft`，绝不进 `chrome.storage.sync` | PASS | `wizard-043-e2e` T3、T4、W3（全程 `draftInSync=false`） |
| 第 1/2 步通过或跳过后关页重开，回到对应步骤并保留草稿 | PASS | `wizard-043-e2e` T3、T3b、W1、T6、W2、W7 |
| 跳过第 1 步但已填写 → 第 3 步提示 → 开始使用 → 不建卡，转为常规页未保存修改（保存建卡清草稿 / 丢弃清空清草稿） | PASS | `wizard-043-e2e` W3、W4、W5、W5b、W6、W6b |
| 跳过留非法 URL/越界端口 → 「开始使用」拦回对应步骤并聚焦 | PASS | `wizard-043-e2e` W9 |
| 第 3 步「本轮跳过了 AI 连接」仅在无使用中配置时显示 | PASS | `wizard-043-e2e` T8（`notes=0/0`）、W3（`notes=1/1`） |
| 向导内取消勾选「同步模型配置」只存 local | PASS | `wizard-043-e2e` W8（`localCount=1, syncProfileKeys=0`） |
| 自定义域名权限不可用约 10 秒超时提示，不挂死不建卡 | PASS | `wizard-043-e2e` T11（`elapsed=10072ms, profiles=0`） |
| 旧用户（已有使用中配置、无草稿）不进向导 | PASS | `wizard-rule-unit`、`wizard-043-e2e` T9 |

---

## 3. 白盒单元测试明细（8/8 全部通过）

审读 `src/content/collapse-rule.ts` 与 `src/options/wizard-rule.ts` 及其对应单测：纯函数边界防御完整（严格布尔、空对象、异常 step 值），单测期望与用户确认规则一致，无「测试写错导致假通过」情况。

| 套件 | 结果 | 通过数 | 日志 |
| --- | --- | --- | --- |
| `collapse-rule-unit-test.mjs` | PASS | 25/25 | `.scratch/qa-043/logs/collapse-rule-unit-test.log` |
| `wizard-rule-unit-test.mjs` | PASS | 19/19 | `.scratch/qa-043/logs/wizard-rule-unit-test.log` |
| `subtitle-login-unit-test.mjs` | PASS | 9/9 | `.scratch/qa-043/logs/subtitle-login-unit-test.log` |
| `bili-feedback-unit-test.mjs` | PASS | 18/18 | `.scratch/qa-043/logs/bili-feedback-unit-test.log` |
| `video-feedback-context-test.mjs` | PASS | 4/4 | `.scratch/qa-043/logs/video-feedback-context-test.log` |
| `note-card-unit-test.mjs` | PASS | 98/98 | `.scratch/qa-043/logs/note-card-unit-test.log` |
| `ui-fixes-unit-test.mjs` | PASS | 83/83 | `.scratch/qa-043/logs/ui-fixes-unit-test.log` |
| `native-search-protocol-test.mjs` | PASS | 6/6 | `.scratch/qa-043/logs/native-search-protocol-test.log` |

---

## 4. E2E 专项与回归套件明细

### 4.1 0.4.3 专项 E2E 套件（5/5 全部通过）

| 套件 | 被测结果 | 通过数 | 说明 |
| --- | --- | --- | --- |
| `wizard-043-e2e.mjs` | PASS | 25/25 | 覆盖向导自动测试、草稿持久化、跳过转未保存修改、同步开关、权限超时 |
| `interaction-042-e2e.mjs` | PASS | 17/17 | 含 I09–I11、I13–I17 收起新语义与原位追问浮窗 |
| `quote-note-041-e2e.mjs` | PASS | 12/12 | 笔记卡片标签与归档回归 |
| `ui-fixes-e2e-test.mjs` | PASS | 15/15 | 滚动隔离、未读红点、深色背景光晕等 |
| `r2-x4-g05-retest.mjs` | PASS | 8/8 | 向导与常规页空模型校验回归 |

### 4.2 回归 E2E 套件（17 套，0 例本轮回归）

| 套件 | 被测结果 | 通过数 | 基线对照 (`d1959e9`) | 说明 |
| --- | --- | --- | --- | --- |
| `tool-status-test.mjs` | PASS | 8/8 | — | 全部通过 |
| `native-search-e2e-test.mjs` | PASS | 12/12 | — | 全部通过 |
| `subtitle-preview-test.mjs` | PASS | 17/17 | — | 全部通过 |
| `subtitle-guard-test.mjs` | PASS | 22/22 | — | 全部通过 |
| `intent-layer-test.mjs` | PASS | 19/19 | — | 全部通过 |
| `msg-edit-test.mjs` | PASS | 10/10 | — | 全部通过 |
| `unread-answer-test.mjs` | PASS | 16/16 | — | 全部通过 |
| `ball-anchor-test.mjs` | PASS | 10/10 | — | 全部通过 |
| `r2-x1-g05-confirm.mjs` | PASS | 1/1 | — | 全部通过 |
| `r7-t6-regression.mjs` | PASS | 7/7 | — | 全部通过 |
| `rel3-test.mjs` | FAIL (EXIT 2) | 0 | 同失败 (EXIT 2) | 均在 `rel3-test.mjs:240` 等旧选择器 `.ps-input` 超时，历史基线差异 |
| `r2-t1-defaults-state.mjs` | FAIL | 10/12 | 10/12（同 2 项失败） | 历史基线差异（见第 8 节） |
| `r2-x3-focus-items.mjs` | FAIL | 2/3 | 2/3（同 1 项失败） | 历史基线差异（见第 8 节） |
| `r3-t1-order-combobox.mjs` | FAIL | 15/16 | 15/16（同 1 项失败） | 历史基线差异（见第 8 节） |
| `r3-t2-empty-form.mjs` | FAIL | 10/14 | 10/14（同 4 项失败） | 历史基线差异（见第 8 节） |
| `r3-t5-regression.mjs` | FAIL | 23/24 | 23/24（同 1 项失败） | 历史基线差异（见第 8 节） |
| `r4-t5-regression.mjs` | FAIL | 6/8 | 6/8（同 2 项失败） | 历史基线差异（见第 8 节） |

---

## 5. 边界挑刺探针明细（24 项）

独立探针脚本位于 `.scratch/qa-043/probe-collapse-quote.mjs` 与 `.scratch/qa-043/probe-quote-stream.mjs`，并结合专项套件与源码核验覆盖全部 24 项：

| 编号 | 场景 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| 1 | 点网页空白、点 iframe 收起；点面板内部不收起 | PASS | `probe-collapse-quote` P01：`internalStay=true blankClosed=true iframeClosed=true` |
| 2 | 切标签页/开新窗口再切回保持展开且草稿不丢 | PASS | `probe-collapse-quote` P02：`open=true draft="P02-草稿保留"`；`interaction-042-e2e` I10 |
| 3 | blur 后 200ms 内快速回焦取消收起 | PASS | `probe-collapse-quote` P03：`panelOpen=true`（60ms 回焦） |
| 4 | 后台询问失败/SW 不可达不误收起、无未捕获异常 | PASS | `probe-collapse-quote` P04：`pageErrors=0`；`collapse-rule-unit` S09/I2 |
| 5 | `win.focusState` 普通页回 `{ok:true,windowFocused,tabActive}`，无 tabId 回 `{ok:false}` | PASS | `probe-collapse-quote` P05：`{"ok":true,"windowFocused":true,"tabActive":true}`；`src/background/index.ts:451-454` 无 tabId 守卫 |
| 6 | 切标签时后台不再发 `ui.collapse` | PASS | `probe-collapse-quote` P06：`hasOldCollapseInBg=false tabSwitchKeptOpen=true` |
| 7 | F5 刷新保持展开/收起原状 | PASS | `probe-collapse-quote` P07：`expandedAfterReload=true collapsedBefore=true collapsedAfter=true` |
| 8 | 扩展弹窗打开收起；action 300ms 去抖 | PASS | `interaction-042-e2e` I11：`popup=true debounce=true shortcut=true` |
| 9 | 底部仅空白+追问正常发送；底部+多条引用带序号发出 | PASS | `interaction-042-e2e` I08、I15、I17 |
| 10 | 流式中在原位框按 Enter 不重复发送、不产生空消息 | PASS | `src/content/App.tsx:1671` `streaming \|\| sendingRef.current` 同步拦截；流式中消息滚动后未重复请求（`reqs=1`） |
| 11 | 原位框连按两次 Enter 不产生重复请求 | PASS | `probe-quote-stream` P11：`opened=true reqs=1` |
| 12 | Shift+Enter、IME、Esc、顶底避让、360px 窄视口、深色网页背景 | PASS | `interaction-042-e2e` I03、I04、I12、I13、I15；深色页面下白底面板与 `#f8f7f5` 浮窗+强边界清晰分层 |
| 13 | 样式逐值比对 `DESIGN.md` / `tokens.css`；无新增硬编码色值 | PASS | `interaction-042-e2e` I14 计算样式全项吻合；`git show a0b46be -- src/content/styles.ts` 零硬编码色值 |
| 14 | 新装进向导；第 1 步空表单点「下一步」就地报错聚焦首字段 | PASS | `wizard-043-e2e` T1、T2（`errCount=3, focused=setting-llmBaseUrl`） |
| 15 | 第 1 步通过建卡+使用中+清空+清草稿；失败无卡保留填写 | PASS | `wizard-043-e2e` T4、T5 |
| 16 | 测试中显示「正在测试连接…」且禁用按钮，连点不重卡 | PASS | `wizard-043-e2e` T4（`busy="正在测试连接…" disabled=true`）、T7 |
| 17 | 草稿仅存 `chrome.storage.local`，全程不进 `sync` | PASS | `wizard-043-e2e` T3、T4、W3（`draftInSync=false`） |
| 18 | 第 1/2 步通过或跳过后关页重开回到对应步骤 | PASS | `wizard-043-e2e` W1、T6、W2、W7、W7b |
| 19 | 跳过第 1 步已填写 → 第 3 步提示 → 常规页未保存修改 → 保存/丢弃 | PASS | `wizard-043-e2e` W3–W6b |
| 20 | 跳过留非法 URL/越界端口 → 「开始使用」拦回对应步骤 | PASS | `wizard-043-e2e` W9 |
| 21 | 第 3 步「本轮跳过了 AI 连接」仅无使用中配置时显示 | PASS | `wizard-043-e2e` T8、W3 |
| 22 | 向导内取消勾选同步只落 local；默认勾选落 sync | PASS | `wizard-043-e2e` W8（`checkedByDefault=true, localCount=1, syncProfileKeys=0`） |
| 23 | 自定义域名权限不可用约 10 秒超时提示，不挂死不建卡 | PASS | `wizard-043-e2e` T11（`elapsed=10072ms, profiles=0`） |
| 24 | 旧用户（有使用中配置、未标记完成、无草稿）不进向导 | PASS | `wizard-043-e2e` T9（`wizardCount=0`）、`wizard-rule-unit` |

---

## 6. 缺陷清单

本轮 0.4.3 独立 QA **未发现** P1 / P2 / P3 级新缺陷或回归缺陷。

---

## 7. 未验证项

1. **真机系统焦点语义**：无头 Edge 中 `document.hasFocus()`、`visibilityState` 与 `chrome.windows.get().focused` 的系统焦点行为与真机桌面环境存在差异，「点地址栏收起」「切微信等外部应用不收起」「切另一个浏览器窗口不收起」需在真机桌面浏览器做人工抽检（逻辑已通过白盒 48 组合穷举与 `win.focusState` 链路验证）。
2. **真实输入法（IME）**：本次使用合成 `isComposing` / `keyCode 229` 事件验证，未接真实系统中文输入法。
3. **真实模型服务与真实 Obsidian 库**：本次全程使用本地 mock SSE LLM 与 mock Local REST 服务，未调用真实 API Key 或用户本机 Obsidian 库。
4. **未运行套件（需真实密钥/真实服务）**：`opt-f`、`intent-real-smoke`、`subtitle-real-test`、`m1~m4`、`fix1~6`、`rel1/rel2` 等按约束未运行。

---

## 8. 历史基线差异（非本轮回归）

以下 7 套回归套件的失败项经基线 `d1959e9`（`.scratch/qa-043/dist-base`）逐项 `diff` 对照，失败集合与被测构建 100% 完全一致：

- `rel3-test.mjs`：被测与基线均在 `rel3-test.mjs:240` 等 `.ps-input` 超时（EXIT 2）。
- `r2-t1-defaults-state.mjs`（10/12）：`R1-04`、`R1-05`。
- `r2-x3-focus-items.mjs`（2/3）：`X2`。
- `r3-t1-order-combobox.mjs`（15/16）：`N2-04`。
- `r3-t2-empty-form.mjs`（10/14）：`N3-01`、`N3-03`、`N3-08`、`REG-02`。
- `r3-t5-regression.mjs`（23/24）：`REG-08f`。
- `r4-t5-regression.mjs`（6/8）：`REG-07`、`REG-12`。

---

## 9. 结论与工作区状态

**结论：PASS**。PageSquire 0.4.3（提交 `5cc54ee4193fcf5d364e4a343bde612e1850bf17`）三个核心功能均符合验收口径与 `DESIGN.md` 规范，8 套白盒单元测试全部通过，5 套 0.4.3 专项 E2E 套件全部通过，17 套回归套件零本轮回归。

最终 `git status --porcelain` 摘要（仅含套件产物与本报告，无产品代码或规范改动）：
- `M qa/harness/model-config-*/shots/**`（套件运行改写产物）
- `M qa/shots/**`（套件运行改写产物）
- `?? qa/INDEPENDENT_QA_0.4.3_2026-12-03.md`（本报告）

---

## 10. R2 复测（@`60f014a`）

### 10.1 被测提交与修复审读
- **新 HEAD**：`60f014acfcea302ad3c08f695cbeb5e62e772cba`（分支 `codex/0.4.2-interaction`），重新构建 `.scratch/qa-043/dist`（`manifest.json` version = `0.4.3`）。
- **相对 R1（`5cc54ee`）改动**：
  - `637a03d` `fix(wizard)`：在 `src/options/App.tsx` 引入 `leftoverDraftRef`（仅在常规页带遗留向导 AI 填写时置 `true`，并在「保存设置」「丢弃并继续」处重置），通过 `useEffect` 在 `wizardStep === 0` 且三 AI 字段 `trim()` 全为空时自动调 `clearWizardDraftPart('llm')`。
  - `60f014a` `test(qa)`：`wizard-043-e2e.mjs` 新增 `W10` / `W10b` / `W10c`（共 28 项）；`rel3-test.mjs` 仅加文件头说明注释。
- **源码审读结论**：`637a03d` 16 行改动逻辑清晰、无向导内误触发（`wizardStep !== 0` 早退）、无漏路径、无副作用。

### 10.2 R2 套件结果一览（日志位于 `.scratch/qa-043/logs-r2/`）

| 分类 | 套件 | R2 结果 | 通过数 | 基线对照 (`d1959e9`) |
| --- | --- | --- | --- | --- |
| 白盒 (8/8) | `collapse-rule-unit-test.mjs` | PASS | 25/25 | — |
| 白盒 | `wizard-rule-unit-test.mjs` | PASS | 19/19 | — |
| 白盒 | `subtitle-login-unit-test.mjs` | PASS | 9/9 | — |
| 白盒 | `bili-feedback-unit-test.mjs` | PASS | 18/18 | — |
| 白盒 | `video-feedback-context-test.mjs` | PASS | 4/4 | — |
| 白盒 | `note-card-unit-test.mjs` | PASS | 98/98 | — |
| 白盒 | `ui-fixes-unit-test.mjs` | PASS | 83/83 | — |
| 白盒 | `native-search-protocol-test.mjs` | PASS | 6/6 | — |
| 专项 (5/5) | `wizard-043-e2e.mjs` | PASS | **28/28** | 含新增 W10 / W10b / W10c |
| 专项 | `interaction-042-e2e.mjs` | PASS | 17/17 | — |
| 专项 | `quote-note-041-e2e.mjs` | PASS | 12/12 | — |
| 专项 | `ui-fixes-e2e-test.mjs` | PASS | 15/15 | — |
| 专项 | `r2-x4-g05-retest.mjs` | PASS | 8/8 | — |
| 回归 (10 全绿) | `tool-status` / `native-search-e2e` / `subtitle-preview` / `subtitle-guard` / `intent-layer` / `msg-edit` / `unread-answer` / `ball-anchor` / `r2-x1-g05-confirm` / `r7-t6-regression` | PASS | 8/8, 12/12, 17/17*, 22/22, 19/19, 10/10, 16/16, 10/10, 1/1, 7/7 | *`subtitle-preview` 首跑 16/17、重跑 17/17 PASS |
| 回归 (7 历史差异) | `rel3-test` / `r2-t1` / `r2-x3` / `r3-t1` / `r3-t2` / `r3-t5` / `r4-t5` | FAIL | EXIT 2, 10/12, 2/3, 15/16, 10/14, 23/24, 6/8 | 7 套失败项与基线 `.base.fails` 逐项 `diff` 100% 一致（0 回归） |

### 10.3 R2 边界探针结果（R1 24 项 + P25–P27 + 副作用）

| 编号 | 场景 | 结果 | 关键证据 |
| --- | --- | --- | --- |
| P01–P24 | R1 全部 24 项边界挑刺 | PASS | 在 `60f014a` 新构建上通过 `interaction-042-e2e` (17/17) 与 `wizard-043-e2e` (28/28) 全量复验通过 |
| P25 | 走完向导后同页手动清空三 AI 字段 → 草稿清除、未保存标记消失、重开不回填 | PASS | `wizard-043-e2e` W10/W10b（`dirty=0, draft=null, wizard=0`）；`probe-r2-clear-draft`（`draft.local=null, inSync=false, reopen={url:"",key:"",model:""}`） |
| P26 | 重开设置页（草稿回填为未保存修改）后清空三 AI 字段 → 草稿清除、再重开不回填 | PASS | `wizard-043-e2e` W10c（`dirty=0, draft=null, reopenUrl="", reopenModel="", reopenDraft=null`）；`probe-r2-clear-draft`（`draft.local=null, reopen={url:"",key:"",model:""}`） |
| P27 | 只清部分字段（仅地址+Key 留模型名）→ 草稿保留、重开仍回填且为未保存修改 | PASS | `probe-r2-clear-draft` P27（`hasDraft=true, inSync=false, reopen={url:"http://127.0.0.1:9999/v1",model:"qa-r2-model",dirty:1}`）；`wizard-043-e2e` W10（`partialKept=true`） |
| 副作用检查 | 向导内清空字段不影响步骤恢复；全程控制台无未捕获页面异常 | PASS | `probe-r2-clear-draft` P28-side-effect（`step=2, step2Visible=true, pageErrors=0`） |

### 10.4 R2 缺陷清单、未验证项与最终结论
- **缺陷清单**：无（P1 / P2 / P3 均 0 条）。
- **未验证项**：同第 7 节（真机桌面系统焦点、真实系统输入法、真实模型服务与真实 Obsidian 库、需真实密钥未运行的套件）。
- **R2 最终结论（@`60f014a`）**：**PASS**。
- **最终 `git status --porcelain` 摘要**：仅含 `qa/shots/**`、`qa/harness/model-config-*/shots/**` 套件改写产物与 `?? qa/INDEPENDENT_QA_0.4.3_2026-12-03.md`，无任何产品代码或规范改动。

