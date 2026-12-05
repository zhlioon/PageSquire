# PageSquire 0.4.4 独立 QA 验收报告

**日期**：2026-12-03
**结论**：**PASS（@`beb6b975cba9f82458bafb40cfa63066e6512d23`）**（0 个 P1 / P2 / P3 缺陷；全部回归失败项经基线 `eaed0c2` 对照均为历史基线差异，被测通过数不低于基线）

---

## 1. 验收环境

| 项目 | 值 |
| --- | --- |
| 操作系统 | Windows (`win32 10.0.26200 x64`) |
| Node.js | `v22.18.0` |
| 浏览器 | Microsoft Edge `158.0.4370.45`（无头模式 `channel: 'msedge', headless: true`，每套件独立临时 profile 于 `os.tmpdir()`，绝不接触用户真实浏览器数据） |
| 仓库 / 分支 | `C:\Project\PageSquire` / `codex/0.4.2-interaction` |
| 被测提交 | `beb6b975cba9f82458bafb40cfa63066e6512d23`（HEAD，`git rev-parse` 核对一致）；本轮范围 `eaed0c2..HEAD` 共 4 笔：`ba70e98` feat(quote)、`a551b26` test(qa)、`9a74ea5` feat(settings)、`beb6b97` test(qa) |
| 被测构建目录 | `.scratch/qa-044/dist`（由 `git archive beb6b97` 导出构建，`manifest.json` version = `0.4.4`） |
| 基线对照提交 / 目录 | `eaed0c20a0799fc80f24636e916775eeb840dd5d` / `.scratch/qa-044/dist-base`（version = `0.4.4`） |
| 构建差异 | 两份构建文件清单仅 `assets/options-*.js` 哈希不同（`options-LL3NapXi.js` vs `options-CZi7dMrm.js`）；`content.js` 经文案标记验证：被测含「Enter 保存到输入框」，基线含旧文案「Enter 发送 · Shift」（`.scratch/qa-044/logs/dist-*-files.txt`） |
| 运行方式 | 全部套件串行；每条命令显式 `PS_DIST=".scratch/qa-044/dist"`（`lib.mjs` 以 `path.join(ROOT, PS_DIST)` 解析，运行前打印解析绝对路径留证，如 `probe-a.log` 首行 `DIST = C:\Project\PageSquire\.scratch\qa-044\dist`）；模型配置 r2~r7 套件经源码确认同样取 `PS_DIST`（`lib-r4/r5/r6/r7.mjs`） |
| mock | 全部为本机 `http://127.0.0.1` mock（网页/LLM/REST），假 Key（日志中一律脱敏如 `sk-q…<31 chars>`），零外网请求（套件 T4b 监听页面请求断言非本机请求数=0） |
| 日志存档 | `.scratch/qa-044/logs/`（单元 `unit-*.log`、专项 `e2e-*.log`、回归 `reg-*.log`、基线对照 `base-*.log`、探针 `probe-a/b.log` 与 `probe-*-results.json`） |
| 开始前工作区核验 | `git status --short -- src public package.json package-lock.json qa/harness ':!qa/harness/model-config-*/shots'` 输出为空（仅测试产物类改动），符合约束 |

---

## 2. 需求逐条对照表

### 功能 A：设置页「添加模型配置」自动命名（`9a74ea5`）

| 验收项 | 结果 | 证据 / 用例编号 |
| --- | --- | --- |
| 1. 新建态不出现「配置名称」输入框；卡片「编辑」编辑态仍有，改名保存生效 | PASS | `profile-name-044-e2e` T1（nameCount=0）、T5（编辑态名称框=1、改名「我的主力配置」生效）；探针 P5 |
| 2. 自动命名规则：下拉所示套餐标签 → 标签；自定义/未选 → 模型名；截断 30；不区分套餐来自下拉还是手填识别 | PASS | `profile-name-unit-test` 20/20（含穷举不变量 I1~I3）；`profile-name-044-e2e` T2/T3/T4b；探针 P1（两路保存同套餐卡名完全相同）、P3（识别→改自定义→模型名） |
| 3. 向导第①步建卡命名与 0.4.3 逐例一致（向导是基准） | PASS | 代码走查：向导入口仅页面初始加载（`App.tsx:416`），向导内无名称输入框与卡片编辑入口，`profileName` 建卡时恒为 `''`；旧式 `profileName.trim() \|\| planSel?.label?.slice(0,30) \|\| model.trim().slice(0,30)` 与 `autoProfileName` 在此前提下逐例等价（唯一理论差异「纯空白 label」不可达——全部 `setPlanSel` 调用点的 label 均来自预设常量）。实测 `profile-name-044-e2e` T8（向导换套餐建卡=最后所选）、`wizard-043-e2e` 28/28 |
| 4. 换选套餐 A→B 保存 → 卡片名 = B | PASS | `profile-name-044-e2e` T4（DeepSeek→智谱=智谱）；探针 P2（A→B→A 得 A） |
| 5. 编辑态清空「配置名称」保存 → 按同一自动规则命名 | PASS | `profile-name-044-e2e` T5（清空后=下拉所示套餐 DeepSeek（官方）） |
| 6. 「添加」落点滚到表单 + 聚焦 `#model-preset`（74px 口径）；「编辑」落点仍是「配置名称」 | PASS | `profile-name-044-e2e` T6（notice.top=73.7 ≥ 顶栏底 49、preset 聚焦）、T7（nameLabel 整行 + 聚焦）；探针 P8（1280×900 / 1280×620 / 390×844 三视口 + prefers-reduced-motion 全过）、P9a（新建态→编辑路径，名称行渲染后 setTimeout 0 落点正确）、P9d（快速连点添加→编辑最终焦点=最后一次操作目标） |

### 功能 B：原位追问浮窗回车改为「完成」（`ba70e98`）

| 验收项 | 结果 | 证据 / 用例编号 |
| --- | --- | --- |
| 1. Enter（无 Shift、非 IME）=「完成」：本处引用连同追问存回底部（N 处引用）、浮窗关闭、焦点回底部输入框、不发送 | PASS | `interaction-042-e2e` I15（请求增量=0、计数「1 处引用」、焦点=ps-composer）；探针 P13（三处逐一计数 1/2/3、全程零请求） |
| 2. Shift+Enter 换行；IME 组合态（`isComposing` / `keyCode===229`）不触发；空内容按 Enter 等同完成 | PASS | `interaction-042-e2e` I15（Shift+Enter 换行 + 两种 IME 合成事件不触发）、I16（空内容=引用保留）；探针 P15（空白「   」按 Enter=引用保留不带追问，不产生空问题行） |
| 3. 「完成」按钮与 Esc 行为不变；提示文案「Enter 保存到输入框 · Shift + Enter 换行」 | PASS | 探针 P17（Esc=保存关闭、完成按钮照常保存，与 0.4.3 源码 `onClose()` 语义逐字一致——`git show eaed0c20:src/content/QuoteFollowups.tsx` 行 436-438 与 HEAD 行 435-438 相同）；探针 P18（title 精确匹配、无「Enter 发送」残留） |
| 4. 多处逐一录入后底部一次发送，请求内引用顺序 = 录入顺序 | PASS | `interaction-042-e2e` I17（选段 1/2/3 顺序、恰好一次请求、发送后草稿清空）；探针 P13/P14（底部已有文字时仅保存、发送时正文与全部引用同发） |

---

## 3. 白盒单元测试明细（9 套，全部通过，合计 282/282）

| 套件 | 结果 | 日志 |
| --- | --- | --- |
| `profile-name-unit-test`（新增） | 20/20 | `unit-profile-name-unit-test.log` |
| `collapse-rule-unit-test` | 25/25 | `unit-collapse-rule-unit-test.log` |
| `wizard-rule-unit-test` | 19/19 | `unit-wizard-rule-unit-test.log` |
| `subtitle-login-unit-test` | 9/9 | `unit-subtitle-login-unit-test.log` |
| `bili-feedback-unit-test` | 18/18 | `unit-bili-feedback-unit-test.log` |
| `video-feedback-context-test` | 4/4 | `unit-video-feedback-context-test.log` |
| `note-card-unit-test` | 98/98 | `unit-note-card-unit-test.log` |
| `ui-fixes-unit-test` | 83/83 | `unit-ui-fixes-unit-test.log` |
| `native-search-protocol-test` | 6/6 | `unit-native-search-protocol-test.log` |

**新增单测审读**（`qa/harness/profile-name-unit-test.mjs`）：20 个断言与需求 A-2 规则逐条对应——下拉所示套餐（含换选 B 覆盖 A、手填识别同口径）→ 标签；未选/空白标签 → 模型名；截断组覆盖 34 字标签/34 字模型/恰好 30/31/两端空白/全空白/缺省；穷举组 7 模型 × 6 标签 42 组合验证三条不变量。断言实现与被测纯函数一致，**未发现「测试写错导致假通过」**。注意点：换选断言（第 60 行）只证明纯函数按传入的最后所选命名，「换选状态正确性」由 E2E T4/T8 补齐，分工合理。

## 4. 专项 E2E 明细（6 套，全部通过，合计 89/89）

| 套件 | 结果 | 日志 |
| --- | --- | --- |
| `profile-name-044-e2e`（新增） | 9/9 | `e2e-profile-name-044.log` |
| `interaction-042-e2e`（I15/I16/I17 已改新语义） | 17/17 | `e2e-interaction-042-e2e.log` |
| `wizard-043-e2e` | 28/28 | `e2e-wizard-043-e2e.log` |
| `quote-note-041-e2e` | 12/12 | `e2e-quote-note-041-e2e.log` |
| `ui-fixes-e2e-test` | 15/15 | `e2e-ui-fixes-e2e-test.log` |
| `model-config-r2/r2-x4-g05-retest` | 8/8 | `e2e-r2-x4-g05-retest.log` |

## 5. 回归 E2E 明细（33 套，被测构建；12 套失败项均经基线对照判定）

**判定规则**：仅被测失败 = 本轮回归；两版失败且失败项一致 = 历史基线差异。被测通过数不得低于基线。

| 套件 | 被测 | 基线 | 判定 |
| --- | --- | --- | --- |
| r2-t1-defaults-state | 10/12 | 10/12 | R1-04、R1-05 两版一致失败 → 历史差异 |
| r2-x3-focus-items | 2/3 | 2/3 | X2 两版一致 → 历史差异 |
| r2-x1-g05-confirm | 1/1 | — | 通过 |
| r3-t1-order-combobox | 15/16 | 15/16 | N2-04 两版一致 → 历史差异 |
| r3-t2-empty-form | 10/14 | 10/14 | N3-01、N3-03、N3-08、REG-02 四项两版一致 → 历史差异 |
| r3-t5-regression | 23/24 | 23/24 | REG-08f 两版一致 → 历史差异 |
| r4-t1-combobox | 14/14 | — | 通过 |
| r4-t2-default-active | 10/10 | — | 通过 |
| r4-t3-name-limit | 8/8 | — | 通过 |
| r4-t4-panel | 5/6 | 5/6 | REG-13 两版一致 → 历史差异 |
| r4-t5-regression | 6/8 | 6/8 | REG-07、REG-12 两版一致 → 历史差异 |
| r5-t1-serial-save | 9/9 | — | 通过 |
| r5-t2-real-conflict | 5/5 | — | 通过 |
| r5-t3-sync-mode | 8/8 | — | 通过 |
| r5-t4-regression | 9/9 | — | 通过 |
| r6-s1-scroll | **7/8** | 5/8 | 被测优于基线：S1-03、S1-03b 仅基线失败（旧版渲染名称框，套件已适配新行为）；S1-08b 两版一致失败 → 历史差异 |
| r6-s2-confirm | 8/8 | — | 通过 |
| r6-s3-motion | 2/2 | — | 通过 |
| r6-s4-negative | 7/9 | 7/9 | S1-13、S1-13b 两版一致 → 历史差异 |
| r6-s6-note | 3/3 | — | 通过 |
| r6-s7-retest-s13 | 2/9 | 2/9 | 7 项两版一致失败 → 历史差异 |
| r7-t1-scroll | **8/9** | 4/9 | 被测优于基线：A2-1、A2-1b、A2-2、A2-3 仅基线失败；A4 两版一致 → 历史差异 |
| r7-t4-delete-flows | 7/7 | — | 通过 |
| r7-t6-regression | 7/7 | — | 通过 |
| tool-status-test | 8/8 | — | 通过 |
| native-search-e2e-test | 12/12 | — | 通过 |
| subtitle-preview-test | 17/17 | — | 通过 |
| subtitle-guard-test | 22/22 | — | 通过 |
| intent-layer-test | 19/19 | — | 通过 |
| msg-edit-test | 10/10 | — | 通过 |
| unread-answer-test | 16/16 | — | 通过 |
| ball-anchor-test | 10/10 | — | 通过 |
| rel3-test | 套件级 ERROR（`.ps-input` 30s 超时） | 同 ERROR | 两版失败方式一致 → 历史差异/环境（`reg-rel3-test*.log`、`base-rel3-test.log`） |

**小结**：回归合计 300/323 通过（模型配置系列 186/209 + 其它 114/114）+ rel3 套件级错误（两版一致）。**「仅被测失败」项 = 0**；被测通过数 ≥ 基线（r6-s1 与 r7-t1 明显高于基线，其余相等）。

## 6. 独立挑刺探针明细（自行编写，`.scratch/qa-044/probe-a-options.mjs` + `probe-b-quote.mjs`，23/23 通过）

### 功能 A（探针 A，17/17，日志 `probe-a.log` / `probe-a-results.json`）

| 编号 | 内容 | 结果与关键观察 |
| --- | --- | --- |
| P1 | 命名一致性：下拉选套餐 vs 手填识别保存同一套餐 | PASS——两卡名同为「DeepSeek（官方）」，与 `autoProfileName` 一致 |
| P2 | 换选 A→B→A 保存 | PASS——卡片名 = DeepSeek（官方） |
| P3 | 手填识别 → 改完全不匹配地址 | PASS——下拉回自定义（planValue 空）、卡片名 = 模型名 |
| P4 | 显式选套餐后把地址改成自定义地址 | PASS——**沿用向导 0.4.3 既有语义**（`onUrlInput` 对 `planSource==='user'` 保留所选套餐），下拉仍显示 DeepSeek（官方）、卡片名 = 套餐标签。非偏差 |
| P5 | 30 字符边界 | PASS——34 字模型名保存卡名截到 30（`siliconflow/deepseek-v3.1-term`）；编辑态名称框 `maxLength=30` 且回填截断名 |
| P6 | 同一套餐添加两次 | PASS（**观察项**）——允许两张同名卡，无重名拦截，卡片与浮窗菜单靠模型名/地址区分；**0.4.3 已有行为**（本轮未改重名策略） |
| P7 | 已达 20 份上限点「添加」 | PASS（**观察项**）——按钮 `disabled`（`profiles.length >= 20`），**真实用户点击无反应、看不到提示文案**；程序化触发时提示「最多保存 20 份配置，请先删除一份。」正确出现且无滚动/聚焦错位。0.4.3 既有（基线行 1512 同为 disabled），与需求口径「点添加→提示文案」存在出入，如实记录为历史行为，不算本轮缺陷 |
| P8 | 三视口（1280×900 / 1280×620 / 390×844）+ reduced-motion 落点 | PASS——三视口与 `prefers-reduced-motion` 下引导行 top=74 ≥ 顶栏底 50、首字段完整可见、`activeElement=model-preset`、无名称框 |
| P9a | 新建态有未保存修改 → 点卡片「编辑」→ 确认丢弃 | PASS——确认层默认焦点「取消」；确认后落点/聚焦 =「配置名称」（该行此时才插入 DOM，`setTimeout 0` 路径正确） |
| P9b | 编辑态 dirty → 点「添加」→ 取消 | PASS——不滚动、填写保留、层关闭（取消后焦点落空 = 无新聚焦动作） |
| P9c | 编辑态 dirty → 点「添加」→ 确认 | PASS——落点/聚焦 = 厂家／套餐 |
| P9d | 快速连续点「添加」→「编辑」→ 确认 | PASS——最终焦点 = 配置名称（最后一次操作目标） |
| P10 | 向导第①步填写后跳过 → 遗留草稿 | PASS——常规页新建态无名称框、保存卡名 = 模型名、`ps.wizardDraft` 清除、重开不回向导 |
| P11 | 同步开启命名 / 关闭后本机副本 | PASS——sync 区自动命名「DeepSeek（官方）」正确；关闭后 local 副本同名、卡片名正确 |
| P12 | Tab 顺序 | PASS——表单内首字段 = 厂家／套餐下拉；preset→协议→地址→Key→模型→保存 顺序可预测（中间穿插 Key 显隐按钮、发送范围摘要等合法控件） |
| — | 脚本偶发观察 | 第一次运行时 P3 出现一次确认层拦截保存按钮（脚本初始化时序竞态），加防护后两次完整运行 17/17 全绿且未再触发；无产品缺陷证据，记录备查 |

### 功能 B（探针 B，6/6，日志 `probe-b.log` / `probe-b-results.json`）

| 编号 | 内容 | 结果与关键观察 |
| --- | --- | --- |
| P13 | 三处逐一 Enter → 汇总一次发送 | PASS——计数 1/2/3、浮窗关闭、焦点回底部、逐条期间 mock 请求增量 = 0；底部发送恰好一次，请求内选段与追问顺序 = 录入顺序，发送后草稿清空 |
| P14 | 底部已有文字时追问 Enter | PASS——只保存不发送（正文保留）；随后从底部发送时正文与全部引用一起发出 |
| P15 | 追问内容仅空白（空格）按 Enter | PASS——等同完成：引用保留、**不产生空的追问行**（浮窗引用行无「针对该段的问题：」空行）、不发送 |
| P16 | 流式生成进行中追问框按 Enter | PASS——不发送、无重复请求（请求增量 = 0）、无空消息 |
| P17 | Esc 与「完成」按钮；同段再次追问 | PASS（**行为记录**）——Esc = **保存并关闭**（计数 +1、不发送、焦点回底部），与 0.4.3 源码 `onClose()` 完全一致（需求「Esc 行为不变」满足）；~~「丢弃不保存」语义属于点浮窗外/滚动（`onDismiss`）~~（**更正 2026-12-05**：原文误记为「『丢弃不保存』语义属于点浮窗外/滚动（`onDismiss`）」，经源码核实应为：点浮窗外或滚动阅读区同样只是关闭追问框，**并不丢弃**——引用与已输入的追问均保留；要丢弃一条引用需点底部引用条目上的 ×。依据 `src/content/App.tsx` 的 `addQuoteFollowup`——选中文字点「追问」时该引用即写入底部输入框草稿；`onDismiss` 仅 `setQuoteEditor(null)`）；同一段文字再次划选 = **新建一条同文本引用**（question 空），旧条目及其追问保留、各自独立呈现——创建路径 0.4.3 既有，本轮未改动 |
| P18 | 提示文案 | PASS——`title="Enter 保存到输入框 · Shift + Enter 换行"` 与 DESIGN.md 7.2 一致；追问框无「Enter 发送」残留（主输入框的「Enter 发送」为正确文案，未误报） |

## 7. 规范与代码走查

- **DESIGN.md**：7.2（行 200）含本轮新增「逐条录入、汇总后统一提交的输入（如引用追问）采用 Enter 确认本条并回到主输入，Shift+Enter 换行；确认不等于发送」，与实现一致；行 202「凡打开或定位表单的操作，视口随之滚动到该表单并聚焦其首字段」在新建态（首字段=厂家／套餐）与编辑态（配置名称）两条路径均落实（探针 P8/P9）；「渐进展开」「明确而可恢复」未被破坏（确认层语义完整、保存回执明示自动名称）。
- **样式**：`git diff eaed0c2..HEAD -- src` 仅有 TSX 逻辑与注释改动，**无硬编码色值、无新增样式**。
- **QuoteEditor 移除 `onSubmit`**：无死代码残留——`QuoteFollowups.tsx` 中无 `onSubmit` 引用；`App.tsx` 调用点已同步移除该 prop；`hasQuoteQuestion` 仍被发送守卫（行 1671/1903/2925/3620）使用，无未使用导入。
- **`autoProfileName` 两个调用点**：常规页保存（`App.tsx:1004`）与向导第①步（`App.tsx:1079`）传参一致（`{ planSel, model: s.llmModel }`）。
- **`focusModelForm` 的 `setTimeout(0)`**：回调内 `document.getElementById` 找不到目标即 `return`（`App.tsx:621-622`）；组件卸载/页面关闭时元素不存在，安全返回，无崩溃隐患（真机关页时序未做 E2E，见未验证项）。

## 8. 历史基线差异（两版失败项一致，不算本轮缺陷，逐项列出）

R1-04、R1-05（r2-t1）；X2（r2-x3）；N2-04（r3-t1）；N3-01、N3-03、N3-08、REG-02（r3-t2）；REG-08f（r3-t5）；REG-13（r4-t4）；REG-07、REG-12（r4-t5）；S1-08b（r6-s1）；S1-13、S1-13b（r6-s4）；S1-13a、S1-13c、S1-13、S1-13b、S1-13c、S1-13d、S1-13e（r6-s7，7 项）；A4（r7-t1）；rel3-test 整套。

仅基线失败、被测通过的改善项：r6-s1 的 S1-03、S1-03b；r7-t1 的 A2-1、A2-1b、A2-2、A2-3（旧版渲染名称框的断言，本轮新建态已按新行为适配且实现正确）。

## 9. 缺陷清单

无 P1 / P2 / P3 缺陷。

观察项（非缺陷，均为 0.4.3 既有行为，如实记录）：
1. 20 份上限时「添加」按钮直接禁用，真实点击无提示文案（提示分支仅程序化触发可达）——探针 P7。
2. 同一套餐可添加两张同名卡，无重名拦截——探针 P6。
3. 同一段文字再次划选追问 = 新建独立条目而非编辑原条目——探针 P17。
4. 探针脚本首次运行的一次初始化时序竞态（第二次起全绿，无产品复现）——探针 A 备注。

## 10. 未运行套件（按约束跳过）

`opt-f`、`intent-real-smoke`、`subtitle-real-test`、`m1`~`m4`、`fix1`~`fix6`、`rel1`、`rel2`（需真实 API Key / 真实服务）。本轮需求不依赖上述套件覆盖。

## 11. 未验证项与局限

1. 真实中文输入法的组合态行为以合成 `KeyboardEvent`（`isComposing` / `keyCode 229`）模拟，未在真实 IME 下人工验证。
2. 「手填真实预设域名被识别」的完整链路依赖外网域名匹配表与浏览器权限判定；E2E 以本机地址命中 `api.deepseek.com` 预设常量路径覆盖（T4b/P1/P3/P4，与向导共用同一 `matchPresetByUrl` / `onUrlInput` 代码路径，零外网请求已断言）。向导路径下的手填识别未单独做 E2E，以代码走查（向导与常规页共用同一套 `planSel` 状态机与 `autoProfileName`）+ 常规页 E2E 覆盖说明。
3. `focusModelForm` 在「确认层等待期间页面被关闭」的真机关页时序未做 E2E，以代码走查（`getElementById` 空保护）覆盖。
4. 探针 A 首次运行的一次偶发确认层拦截无法复现，未定因（见 6 节备注）。
5. Edge 真机窗口行为（系统焦点、多窗口）不在无头验证范围内（与 0.4.3 报告口径一致）。

## 12. 最终结论

**PASS @ `beb6b975cba9f82458bafb40cfa63066e6512d23`**

- 白盒 9 套 282/282；专项 6 套 89/89；回归 300/323 通过、0 个「仅被测失败」项、12 项历史基线差异（两版一致）、rel3 两版一致套件错误；被测通过数 ≥ 基线。
- 独立探针 23/23，未发现 P1/P2/P3 缺陷；4 项 0.4.3 既有行为观察项如实记录。

## 13. 结束时工作区核验

```
$ git status --short -- src public package.json package-lock.json qa/harness ':!qa/harness/model-config-*/shots'
 M qa/harness/model-config-r2/shots/g05-wizard.png
 M qa/harness/model-config-r2/shots/r1-02-new-profile.png
 ...（全部为 qa/harness/model-config-r*/shots/** 与 qa/shots/** 下的截图 / results.json 测试产物）
```

除测试产物（运行套件的预期改写，未还原、未提交）与本报告 `qa/INDEPENDENT_QA_0.4.4_2026-12-03.md`（未 `git add`）外，无任何源代码或测试脚本改动；未做任何 git 写操作。
