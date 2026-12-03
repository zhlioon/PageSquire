# PageSquire 0.4.2 独立 QA 验收报告（R1 → R2 复测闭环）

- **验收日期**：2026-12-03
- **目标分支 / 复测基线**：`codex/0.4.2-interaction`
  - **R1 初测提交**：`471dab0`（对照基线：`f6fcda9`）→ 裁决 **FAIL**（2 项 P1 + 2 项 P2）
  - **R2 复测提交**：`7bbc031`（含修复提交 `2a138f8` 与回归防线提交 `7bbc031`）→ 裁决 **PASS**
- **验收环境**：Windows 11 (`win32 x64`)、Node.js `v22.18.0`、无头 Microsoft Edge `158.0.4370.45`（`headless: true` + 每套件独立临时 profile + 本地 mock；未触碰用户真实浏览器配置、真实 B 站账号或 `C:\Personal_knowledge_base`）
- **最终裁决**：**PASS（R2 复测通过，R1 全部 4 项缺陷均已闭环且无新回归，准予进入合并/发布流程）**

---

## 1. 基线与独立构建核验

| 检查项 | R1 (`471dab0`) | R2 (`7bbc031`) | 详情 |
| --- | --- | --- | --- |
| Git 基线 | PASS | **PASS** | 分支 `codex/0.4.2-interaction`，HEAD `7bbc031`，复测前除旧 R1 报告外无任何未提交改动；`471dab0..7bbc031` 产品代码仅改动 `src/content/App.tsx` 与 `src/content/QuoteFollowups.tsx` |
| TypeScript 类型检查 (`npx tsc --noEmit`) | PASS | **PASS** | 0 报错 |
| 独立构建 | PASS (`dist-qa-042/`) | **PASS (`dist-qa-042-r2/`)** | `PS_DIST=dist-qa-042-r2 npm run build` 构建成功，`manifest.json` 版本号 `0.4.2` |

### 独立构建产物 SHA-256 哈希对比（R1 vs R2）

| 文件 | R1 (`dist-qa-042/`) SHA-256 | R2 (`dist-qa-042-r2/`) SHA-256 | 变更核对 |
| --- | --- | --- | --- |
| `manifest.json` | `6be58dc4d49563a82eff32c3a0dec0e3ee08b6b2228efe37b1bd7869bb071a06` | `6be58dc4d49563a82eff32c3a0dec0e3ee08b6b2228efe37b1bd7869bb071a06` | 一致（version=`0.4.2`） |
| `content.js` | `4670da223ef2f0c7da73dd25c45a4049c937bf4bc41cab9efc1fdf8eb96a9a6d` | `1b390005de290429cc27b579f52b431adadbf0f98ccb48ebf6a1cec6efd6fafc` | 已更新（与 `src/content/` 改动一致） |
| `background.js` | `feff3ff4a16162bb12623b04671cb0e1e0de2442f187460d3d5b909e626ccaed` | `feff3ff4a16162bb12623b04671cb0e1e0de2442f187460d3d5b909e626ccaed` | 一致 |
| `assets/popup-C5p1nO6J.js` | `a2b0f732391e6e95234051d1782d4d09a4ab9f4337c543f0a4ab08a2b37d5a82` | `a2b0f732391e6e95234051d1782d4d09a4ab9f4337c543f0a4ab08a2b37d5a82` | 一致 |

---

## 2. R1 (`471dab0`) → R2 (`7bbc031`) 缺陷闭环核验

| 缺陷编号 | 级别 | R1 问题描述 | R2 修复实现 (`2a138f8` / `7bbc031`) | R2 独立复测证据 | 状态 |
| --- | --- | --- | --- | --- | --- |
| **QA-042-01** | **P1** | 同标签页刷新（F5 / `page.reload()`）时 `visibilitychange(hidden)` 误收起已展开面板并覆写 `sessionStorage` 镜像 `v: 0` | `App.tsx` 监听 `beforeunload` / `pagehide` / `pageshow` 维护 `unloadingRef` 与 800ms `beforeUnloadAtRef` 窗口；仅在 `byBlur` 且处于卸载保护期时豁免自动收起，并同步补回 `flushCurrentDrafts()` | `R2-01a/01b/01c`、`I09–I11/I13`、`U1b`、`native-search` 全通过：直接刷新保持展开（`panel: true, v: 1`），收起后刷新保持收起（`v: 0`）；`beforeunload` 被取消后超过 800ms 及 `pagehide -> pageshow`（bfcache）恢复后，点空白/iframe/切标签/切窗口/扩展弹窗仍照常自动收起；800ms 窗口内主动点收起按钮（`byBlur=false`）仍立即生效 | **CLOSED** |
| **QA-042-02** | **P1** | 字幕预览重拉失败时 `fetchFullSubtitleText` 丢弃 `r.message`，未登录失败原因与登录提示被吞掉 | `App.tsx` 改造 `fetchFullSubtitleText` 返回 `{ text, reason }`，`subPreview` 保留失败原因并在 `subtitle-partial-warn` 中透出 | `R2-02a/02b/02c` 与 `I13` 全通过：未登录且无字幕时明确显示 `未能取回完整字幕（未取到字幕：B 站未返回可用的字幕（CC 或 AI 字幕）。请在当前浏览器登录 B 站后重试），以下为已进入上下文的截断版…`；已登录无字幕时保留原失败原因且不误附登录提示；命中本地任务缓存时无告警且完整展示 | **CLOSED** |
| **QA-042-03** | **P2** | 全局快捷键监听闭包缺 `quoteEditor` 依赖导致自定义 `stopOrCollapse` 直接收起整个面板，且漏判 Windows IME `keyCode === 229` | `App.tsx` 快捷键 `useEffect` 依赖数组补齐 `quoteEditor`，且 `onKey` 同步检查 `e.isComposing \|\| e.keyCode === 229` | `R2-03` 与 `I13` 全通过：设 `stopOrCollapse='Alt+X'`，在 `QuoteEditor` 打开态按 `Alt+X` 仅关编辑框、面板保持展开，再按 `Alt+X` 才收起主面板；`keyCode=229` 模拟 IME Esc 不误关 `QuoteEditor` 与 `QuotePopover` | **CLOSED** |
| **QA-042-04** | **P2** | 消息原位编辑框按 Esc 未防 IME 组合态，且仅逐段问题消息原位编辑框初始为空缺少引导 | `App.tsx` 为 `Escape` 分支补全 `!e.isComposing && e.keyCode !== 229`，并为仅逐段问题消息补充 `placeholder="可补充整体问题（留空则保留上方逐段引用问题）"` | `R2-04` 与 `I13` 全通过：`isComposing: true` 与 `keyCode: 229` 按 Esc 均不误关编辑框；仅逐段问题消息具备清晰 placeholder 引导，普通消息不误显；留空保存重生成仍完整保留 `m.quotes` 并把逐段问题发给模型 | **CLOSED** |

### 本次额外改动副作用专项核查（`QuoteFollowups.tsx` 滚动首帧豁免）

- **改动点**：`QuoteFollowups.tsx` 为 `sent=true` 浮层的 `closeOnMessagesScroll` 增加 `requestAnimationFrame` 首帧豁免，并要求 `Math.abs(event.target.scrollTop - openScrollTop) > 2` 才自动关闭。
- **独立探针 `R2-05` 实测结果（PASS）**：已发送气泡 `sent-quotes` 浮层打开后首帧稳定不误关；下一帧 `armed` 后，`.messages` 发生 1px 微抖动（`1193 -> 1192`）浮层保持打开；手动滚动 60px（`> 2px`）浮层立即自动关闭；浮层内 `keyCode=229` IME Esc 亦不误关。**未引入回归。**

---

## 3. 六项 0.4.2 需求最终验收结论

| 编号 | 需求摘要 | R1 结论 | R2 最终结论 | R2 验收依据 |
| --- | --- | --- | --- | --- |
| **需求 1** | 字幕获取前检查登录状态（三入口生效、三态区分、未登录失败保留原因并附登录提示、探测失败不阻断、每次更新不沿用 30 分钟 WBI 缓存） | FAIL (P1) | **PASS** | `subtitle-login-unit-test` 9/9 + `I01`（聊天引入）+ `I13` & `R2-02a/02b/02c`（字幕预览）+ `P3b`（视频转笔记，且 `background.js` R2 哈希不变）全链路通过；三入口均正确区分未登录/已登录/未知态。 |
| **需求 2** | 统一进行中状态（共用组件、15px 次要文字色、统一间距、保留头部品牌圆点、末尾循环透明度省略号、结束后停止、适配 `prefers-reduced-motion`） | PASS | **PASS** | `I02`、`tool-status-test` 8/8、`native-search-e2e-test` 12/12 全部通过，样式/动效/减动效一致性无回归。 |
| **需求 3** | 原文旁展开追问输入框（就近浮层、自动聚焦、自动暂存、「完成」/关闭保留输入、底部统一提交、上下避让且不超面板） | PASS（带 P2） | **PASS** | `I03`/`I12`/`I13`、`quote-note-041-e2e` 12/12、`R2-03` 全部通过；自定义 `stopOrCollapse` 逐层关闭与 IME `keyCode=229` 保护均已补齐。 |
| **需求 4** | 底部输入区收成「N 处引用」标识（悬浮浮层带序号/摘录/逐段问题/编辑与移除、长内容内滚、指针过渡不关、保持输入焦点、键盘聚焦与 Esc 关闭、编辑回原文或旧引用就近编辑） | PASS | **PASS** | `I04`/`I05`/`I06`/`I12`、`quote-note-041-e2e` 12/12 全部通过。 |
| **需求 5** | 已发送气泡单行引用摘要（单行截断、悬浮详情浮在消息上/下方且消息高度固定、仅逐段问题直接显示于正文、历史展示原文快照） | PASS（带 P2） | **PASS** | `I07`/`I08`/`I13`、`msg-edit-test` 10/10、`R2-04`/`R2-05` 全部通过；气泡高度锁定、滚离自动关闭、仅逐段问题原位编辑引导与 IME Esc 保护均通过。 |
| **需求 6** | 点击浏览器顶部或其他非页面内容收起展开面板（含空白处、iframe、切标签、切窗口、扩展弹窗），同时遵守刷新保持展开态 | FAIL (P1) | **PASS** | `I09`/`I10`/`I11`/`I13`、`ui-fixes-e2e` 15/15、`native-search-e2e` 12/12、`intent-layer` 19/19、`R2-01a/01b/01c` 全部通过；同标签刷新保持态与页面外失焦自动收起互不冲突，`beforeunload` 取消与 bfcache 恢复后均不失效。 |

---

## 4. R2 复测套件实测明细（`PS_DIST=dist-qa-042-r2`）

### 4.1 白盒单元测试（6/6 套件 PASS，218/218 用例通过）

| 套件 | 结果 | 通过数 | 备注 |
| --- | --- | --- | --- |
| `qa/harness/subtitle-login-unit-test.mjs` | **PASS** | 9/9 | 匿名/已登录/未知态/探测失败/登出登录实时刷新全覆盖 |
| `qa/harness/bili-feedback-unit-test.mjs` | **PASS** | 18/18 | Protobuf 弹幕/评论续读/取消信号 |
| `qa/harness/video-feedback-context-test.mjs` | **PASS** | 4/4 | 反馈上下文预算与并发持久化 |
| `qa/harness/note-card-unit-test.mjs` | **PASS** | 98/98 | 含 PyYAML 6.0.2 严格往返解析与并发锁 |
| `qa/harness/ui-fixes-unit-test.mjs` | **PASS** | 83/83 | 滚轮判定/未读指纹/初始展开镜像 |
| `qa/harness/native-search-protocol-test.mjs` | **PASS** | 6/6 | 原生搜索协议与降级重试 |

### 4.2 E2E 专项与核心回归套件（11/11 套件 PASS，均独立临时 profile）

| 套件 | R1 结果 | R2 实测结果 | R2 通过数 | 说明 |
| --- | --- | --- | --- | --- |
| `qa/harness/interaction-042-e2e.mjs` | PASS (12/12) | **PASS** | **13/13** | `I01`–`I12` + R2 新增 `I13`（刷新保持 + 字幕预览未登录提示 + 自定义快捷键 + IME 保护）全通过 |
| `qa/harness/quote-note-041-e2e.mjs` | PASS (12/12) | **PASS** | **12/12** | `V1`（确认加载 0.4.2）、`Q0`/`QK`/`Q1`–`Q5`、`N1`–`N4` 全通过 |
| `qa/harness/tool-status-test.mjs` | PASS (8/8) | **PASS** | **8/8** | `T1`–`T6` 一次通过 |
| `qa/harness/native-search-e2e-test.mjs` | FAIL (2/12) | **PASS** | **12/12** | QA-042-01 修复后，第 3 项「重新载入后来源保留」及后续 9 项全部恢复通过 |
| `qa/harness/ui-fixes-e2e-test.mjs` | FAIL (1/2 中断) | **PASS** | **15/15** | `U1a`–`U1c`、`U2a`–`U2b`、`U3A`–`U3D`、`U4a`–`U4f` 全通过 |
| `qa/harness/subtitle-preview-test.mjs` | PASS (17/17) | **PASS** | **17/17** | `S1`–`S6d` 全通过 |
| `qa/harness/subtitle-guard-test.mjs` | PASS (22/22) | **PASS** | **22/22** | `A1`–`A13`、`B1`–`B10` 全通过 |
| `qa/harness/intent-layer-test.mjs` | FAIL (F18 中断) | **PASS** | **19/19** | 适配切标签自动收起后 `F1`–`F19` 全通过（本地测试库 REST `27224` 离线，`F4`/`F11` 走降级断言，`F15`/`F16` 按脚本规则 SKIP） |
| `qa/harness/msg-edit-test.mjs` | PASS (10/10) | **PASS** | **10/10** | `S1`–`S6` 全通过 |
| `qa/harness/unread-answer-test.mjs` | PASS (16/16) | **PASS** | **16/16** | 未读回答指纹 16/16 全通过 |
| `qa/harness/ball-anchor-test.mjs` | PASS (10/10) | **PASS** | **10/10** | `D1`–`D8b` 悬浮球与面板锚点记忆全通过 |

### 4.3 R2 独立边界探针实测结果（9/9 PASS）

在独立探针脚本（复测完成后已清理）中对 R2 全部修复点与潜在副作用做定向边界挑刺：

| 探针编号 | 验证场景 | 结果 | 关键实测证据 |
| --- | --- | --- | --- |
| `R2-01a` | 同标签页展开态直接 `page.reload()` 刷新 | **PASS** | `panel: true, v: 1` |
| `R2-01b` | 同标签页主动收起态直接 `page.reload()` 刷新 | **PASS** | `panel: false, ball: true, v: 0` |
| `R2-01c` | `beforeunload` 被取消后的 800ms 豁免与超时恢复 + 窗口内手动收起 + `pagehide -> pageshow` bfcache 恢复后切标签收起 | **PASS** | `keptIn800ms=true, collapsedAfter800ms=true, manualIn800ms=true, bfcacheTabSwitch=true` |
| `R2-02a` | 字幕预览重拉失败（未登录 `isLogin: false` + 字幕为空） | **PASS** | `subtitle-partial-warn` 展示具体原因并附「请在当前浏览器登录 B 站后重试」 |
| `R2-02b` | 字幕预览重拉失败（已登录 `isLogin: true` + 字幕为空） | **PASS** | `subtitle-partial-warn` 展示「未取到字幕：B 站未返回可用的字幕（CC 或 AI 字幕）」，不误附登录提示 |
| `R2-02c` | 字幕预览命中本地任务缓存 | **PASS** | `warnCount: 0`，完整渲染缓存字幕行 |
| `R2-03` | 自定义 `stopOrCollapse='Alt+X'` 两段式关闭 + `QuoteEditor` 内 `keyCode=229` IME Esc 保护 | **PASS** | `imeEdKept=true, altX1PanelOpen=true, altX2PanelClosed=true` |
| `R2-04` | 仅逐段问题消息原位编辑 placeholder + 普通消息无误显 + `isComposing: true` / `keyCode: 229` Esc 保护 + 留空保存重生成保留引用 | **PASS** | `phNormal=null, phQuoteOnly="可补充整体问题（留空则保留上方逐段引用问题）", composing=true, kc229=true, quotesPreserved=true, llmSawQuoteQ=true` |
| `R2-05` | `QuoteFollowups.tsx` `sent-quotes` 浮层首帧豁免 + `keyCode=229` Esc 保护 + 1px 微滚不误关 + 60px 手动滚动自动关闭 | **PASS** | `openAfterArm=true, ime229=true, tinyScrollKept=true, realScrollClosed=true` |

---

## 5. 未验证项说明

1. **真实外部 Obsidian Local REST API 写入（`127.0.0.1:27224`）**：本机独立测试库 Obsidian 实例未启动，故 `intent-layer-test.mjs` 的 `F4`/`F11` 走离线降级断言、`F15`/`F16` 按脚本规则 SKIP（`quote-note-041-e2e.mjs` 与 `subtitle-preview-test.mjs` 已通过内置本地 HTTP Mock Vault 完整验证落盘、防覆盖与 YAML 转义）。
2. **真实 B 站线上账号登录态切换与操作系统级原生地址栏点击**：遵循 QA 约束严禁触碰用户真实浏览器配置与真实 B 站账号，相关场景均通过无头 Edge + 本地 mock、真实浏览器多标签/多窗口切换、`window.blur`、原生 `<select>` 与扩展弹窗完整验证。
3. **非 0.4.2 改动范围的历史套件基线差异**：R1 已确认的 `note-card-e2e-test.mjs`（`ready` 状态命名变更）、`tab-shell-test.mjs`（老测试种 `review` 状态与 27224 离线）、`scroll-follow-test.mjs`（0.4.1 起未读输出才显按钮）三项历史测试基线差异不属 0.4.2 变更引入，本轮未纳入阻塞项。

---

## 6. 最终验收结论

- **最终裁决**：**PASS（通过）**
- **结论依据**：`codex/0.4.2-interaction` @ `7bbc031` 独立类型检查、独立构建、6/6 白盒单测（218/218）、11/11 专项与核心 E2E 回归（含 R1 失败的 3 套全部转绿）以及 9/9 独立边界挑刺探针全部通过；R1 发现的 2 项 P1 与 2 项 P2 缺陷全部彻底关闭，未发现新回归。满足 PageSquire 0.4.2 发布验收标准。
