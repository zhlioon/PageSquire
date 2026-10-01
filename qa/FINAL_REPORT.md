# 书童 PageSquire · 交付报告

- 仓库：`C:\Project\PageSquire`（main 分支可直接 `npm install && npm run build` 出 `dist/`）
- 里程碑 tag：`m1` `m2` `m3` `m4`（12 个提交，Conventional Commits）
- 最终回归（tag m4 后全量重跑）：**M1 6/6 · M2 14/14 · M3 12/12 · M4 8/8 全部通过**
- 真机环境：本机 Edge 153（Chromium 153）+ 系统 Obsidian + Local REST API（127.0.0.1:27123）+ 智谱 GLM
- 测试证据：截图与逐项结果 JSON 见 `qa/shots/`（m1~m4 系列），测试 harness 见 `qa/harness/`

---

## 1. 功能状态表

| 功能 | 状态 | 说明 |
|---|---|---|
| 设置页（LLM/REST/目录/规则/清理/开关/提示词） | ✅ | 全部配置可保存/回读，保存时动态申请 LLM 域名权限 |
| Local REST 连接测试 + 安装引导 + 自动恢复 | ✅ | 不通→引导安装；装好后页面轮询自动转"已恢复连接" |
| 浮窗（Shadow DOM 样式隔离，快捷键 Alt+Shift+S） | ✅ | 与任意页面互不污染；自动展开开关生效 |
| 多会话（新建/切换/删除/自动命名/30 天清理） | ✅ | 每轮实时落盘，重开完整恢复 |
| 页面邮戳（Readability 正文 + 标题/URL） | ✅ | 事实核验通过（页面独有代号被正确引用） |
| 流式输出（SSE，思考型只渲染 content） | ✅ | 采样验证增量渲染；模型先后实测 glm-5.3-flash/4.5-flash（思考型）与 4-flash |
| 跨页对比 | ✅ | A 页→B 页追问，回答同时命中两页主题 |
| 快捷指令（页面总结 + 自定义追加） | ✅ | 自定义指令可增删，存扩展存储 |
| B 站转笔记：入队 1 秒内返回 | ✅ | 实测 ≤1s（含页面加载全程 <2.2s） |
| 关页续跑（不依赖页面存活） | ✅ | 开视频页→入队→立刻关页→任务照常推进；管线全程零页面依赖 |
| 无字幕显式失败（红色状态+原因+通知+重试） | ✅ | 真实 B 站 API 实测（view 成功、字幕列表空） |
| 长视频（≥30 分钟）转写 | ✅ | 450 行/30 分钟字幕全量转写通过（tag m3 记录）；回归用例用 300 行/20 分钟（见已知问题 #3） |
| 打标双链（规则文件+库内文件清单，防红链） | ✅ | 规则真实读取注入；双链仅指向库内真实文件（磁盘校验 bad=[]）；LLM 返回的截断名/编造名均被过滤 |
| 原始字幕归档开关 | ✅ | 开启后 `.ps-raw/` 生成归档文件 |
| popup 任务控制台 + 角标实时 | ✅ | 状态机/失败原因/重试；角标随任务数实时增减 |
| AI 回复"存入 Obsidian"全流程 | ✅ | 来源 frontmatter（标题/URL/日期）+ 打标 + 写入 + 通知 |
| 30 天自动清理 | ✅ | 40 天前会话被清、近期会话保留（扩展重启触发实测） |
| 全部失败路径反馈 | ✅ | LLM 未配置/未授权、REST 不通、无字幕、风控、限流均有明确文案 |
| 中英混排无乱码 / 图标与命名 | ✅ | UI、笔记、通知中文正常；书童 PageSquire + 自绘图标就位 |
| 永不覆盖库内既有文件 | ✅ | 写入前探测，重名自动秒级时间戳+序号后缀（Local REST 的 PUT 对已存在文件返回 500） |

## 2. 验收清单逐条对照（任务书 §6）

### M1 地基
- [x] 设置页可保存/回读全部配置 —— PASS（`m1-05-options-readback.png`，m1-results.json `settings-readback`）
- [x] 连接测试：通→成功提示；不通→安装引导 —— PASS（`m1-03-test-connection-ok.png`；引导与自动恢复见 M4 `m4-03-guide.png`/`m4-03b-auto-recovered.png`）
- [x] 测试目录真实写入 md 并在库中出现 —— PASS（`m1-06-after-putnote.png`，中文路径+中文文件名落盘核验）

### M2 对话
- [x] 浮窗呼出/收起/自动展开；Shadow DOM 双向隔离 —— PASS（`m2-01-floating-open.png`；computed font 证明页面样式未侵入）
- [x] "这个页面讲了什么"答对（邮戳生效）；流式输出 —— PASS（`m2-02-answer-a.png`；页面独有代号 QBIT-777/PSQ-A-2026 被正确回答；流式 16~28 次增量采样）
- [x] 多会话新建/切换/删除；A 页聊→切 B 页→历史完整恢复→可对比两页 —— PASS（`m2-03-answer-compare.png`、`m2-04`、`m2-05`、`m2-06`；普通网站召唤 `m2-07`）

### M3 字幕管线
- [x] B 站页点转笔记→立刻关页→任务继续→通知+成品笔记（书面化正文+tags+双链） —— PASS（`m3-02-queue-done.png`；成品含 frontmatter tags 与 5 条真实双链）
- [x] 双链仅指向库内真实存在的笔记 —— PASS（每条 `[[链接]].md` 磁盘存在性校验 bad=[]）
- [x] 无字幕视频：队列红色失败+原因+通知+重试可用 —— PASS（`m3-01-queue-failed-nosub.png`；重试 attempts=2 实测）
- [x] popup 状态实时准确；角标正常 —— PASS（处理中 badge="1"、终态清空）

### M4 打磨
- [x] AI 回复"存入 Obsidian"按钮全流程 —— PASS（`m4-01-save-toast.png`，笔记含来源 frontmatter+tags，中英混排无乱码）
- [x] 30 天自动清理生效；Local REST 未装引导页 —— PASS（`m4-03-guide.png` + `m4-03b-auto-recovered.png`；清理 oldGone=true）
- [x] 全部失败路径有明确反馈；设置页各开关真实生效 —— PASS（REST 失败 toast `m4-02`；归档开关 rawFiles>0；自动展开关=切页不呼出）
- [x] 中英文混排 UI 无乱码；图标与命名就位 —— PASS（`m4-04-popup.png`）

## 3. B 站接口实测结论（决策日志 #D5）

1. `x/web-interface/view` 匿名可用（标题/cid/分P）。
2. `x/player/v2` 与 `x/player/wbi/v2` 匿名**一律返回空字幕列表**：实测热门榜 40 个视频 + wbi 签名搜索 20 个样本全部为空——字幕列表接口要求**浏览器登录态**。产品所有 B 站请求 `credentials:'include'` 复用用户 Cookie（用户日常浏览器天然满足）。
3. 无登录自动化环境的"成功抓取"分支无法真实触发，QA 用预置字幕数据驱动 转写→打标→写入 全链路（真实 LLM+真实 REST），抓取步骤的失败路径（含风控 HTML 挑战页）真实执行。
4. 字幕 JSON 托管于 `hdslb.com`（URL 自带签名，无需 Cookie），已加入 host_permissions；`/vault/` 列表非递归（决策 #D12）；频繁无浏览器调用会触发 view 接口风控（返回 HTML），产品内有明确报错。
5. **人工验证指引**（在登录过 B 站的浏览器里，约 2 分钟）：安装扩展→配置→打开任一有 CC 字幕的视频→工具栏点"字幕转笔记"→关页→等待通知→检查笔记目录。

## 4. 已知问题清单

1. **B 站字幕获取需要浏览器登录态**（接口侧限制）。未登录时显式提示"没有可用的字幕……请先登录 B 站后重试"。
2. **Edge 153 在未打包扩展下 offscreen document 不执行脚本**（经典/模块脚本均不运行；同 URL 作为标签页打开则正常；手动启动 Edge 与自动化启动均复现）。应对：管线以 service worker 为主执行器（20s 心跳保活 + 任务中间产物全落盘 + 启动复位续跑），offscreen document 仍按架构创建并保留执行逻辑，两方用 storage 锁互斥——若未来浏览器修复，架构自动受益（决策 #D6）。
3. **免费档 LLM 的 TPM 限流**：≥7k 字符的大请求在窗口耗尽时被拒（code 1302）；管线有 0/30/90/180s 退避重试（实测扛过分钟级窗口），持续耗尽则显式失败。全量 30 分钟字幕的转写在资源包充足时已验证（tag m3 记录），回归用例使用 20 分钟级输入以稳定复跑。
4. **轻量模型对打标规则的硬性指令遵守不稳定**（glm-4-flash 会忽略"tags 第一项固定为 B 站"；思考型 4.5/5.3-flash 遵守良好）。规则文件的读取、注入与执行机制已多轮验证。
5. **SW 上下文的 LLM 请求受大模型风控区别对待**：同 key/同 UA/同请求头，扩展页 200 而 SW 429（httpbin 抓包证明头完全一致）。当前 4-flash 资源包不受影响；若复现，退避重试可缓解。
6. 浏览器级快捷键无法在 CDP 自动化中模拟：已验证命令注册与绑定（Alt+Shift+S），实际按键路径与收起/呼出按钮同源。
7. OS 级系统通知无法自动化截图：以队列状态、落盘文件与通知代码路径佐证。

## 5. 决策日志（自行决策及理由）

| # | 决策 | 理由 |
|---|---|---|
| D1 | 图标点击→popup 控制台（内含"页面问答"呼出浮窗），浮窗呼出 = Alt+Shift+S + popup 按钮 + 浮窗自带收起 | MV3 一个 action 只有一种点击行为；工具栏图标必须保留给任务控制台 |
| D2 | "自定义追加"实现为可增删的自定义快捷指令（存 chrome.storage） | 任务书要求"页面总结、自定义追加"，未规定存储形态 |
| D3 | content script 发起对话前先 `sendMessage` 唤醒 SW 再 `connect` | 实测 MV3 的 runtime.connect 不会唤醒已停止的 SW（"Receiving end does not exist"） |
| D4 | QA harness 启动后用 developerPrivate.reload 强制重载扩展 | 持久 profile 下 Edge 缓存首次安装副本，SW 可能停留在旧构建（实测踩坑） |
| D5 | B 站请求全 `credentials:'include'`；无字幕/未登录/风控显式报错 | 见 §3 实测结论 |
| D6 | 管线主执行器 = SW（心跳保活），offscreen 保留为锁互斥的备用执行器 | Edge 153 offscreen 不执行脚本（实测），任务书"关页续跑"硬需求优先 |
| D7 | 一切写入走 uniquePath：探测+秒级时间戳+序号循环，重名永不覆盖 | Local REST 的 PUT 对已存在文件返回 500；同时是库保护铁律的代码化 |
| D8 | 打标失败降级：笔记照常写入（无 tags/links），通知注明"打标失败已跳过" | 不因打标环节丢用户笔记；失败原因可见 |
| D9 | LLM 429 指数退避重试（0/30/90/180s），非限流错误不重试 | 免费档限流是分钟级窗口；挂起类错误由 5-10min 超时兜底 |
| D10 | QA 模型随资源包耗尽递进切换 5.3-flash→4.5-flash→4-flash；产品默认仍 glm-5.3-flash | 三个是独立免费资源包；思考型 reasoning_content 处理已在 5.3/4.5 上验证 |
| D11 | 测试目录用 `11_Generate/.ps-qa/`（点目录） | Obsidian 不索引点目录→测试产物不污染用户库视图；文件仍可直读（规则文件读取已验证） |
| D12 | vault 文件清单 = 递归遍历（≤300 目录/≤2000 文件），跳过点目录 | `/vault/` 只返回顶层；点目录天然排除测试目录自身 |
| D13 | 转写提示词 = 内置默认 + 设置页覆盖字段 | 任务书"提示词内置可配置" |
| D14 | 会话整表读改写接受 last-writer-wins；消息按 mid 定点回写 | chrome.storage 无事务；单用户低频写；mid 回写杜绝跨标签页覆盖他人消息（审核建议落地） |
| D15 | 30 天清理 = alarms 每 6 小时 + 启动时执行 | SW 无法常驻，alarms 是官方周期机制 |
| D16 | 手写 MD5（对拍 node crypto 全向量通过）+ wbi wts 参与排序 | Web Crypto 无同步 md5；导出供审计 |
| D17 | host_permissions 增加 `*://*.hdslb.com/*` | 字幕 JSON 的 CDN 域（审核确认的必要权限，非越权） |
| D18 | 空会话在新对话创建时清理；占位消息按 mid 回写，启动时清扫残留 | 防脏数据累积（M2/M4 审核严重级落地） |

**审核加固落地摘记**：M1（路径 `..` 越权拒绝/端口校验/超时补齐/权限被拒不阻断保存）；M2（popup URL 误判修复/connect 异常守卫/占位 mid 机制/双发竞态锁/LLM 权限预检/邮戳上下文预算 4 条）；M3（僵尸任务启动复位/hdslb 权限/URL 兜底解析/递归列目录/YAML 块序列/LLM 超时/waiting-rest 不阻塞队列）；M4（同名同分钟覆盖 S1：秒级后缀+探测循环/通知不阻断回包 A2/toast 计时器 A3/存入互斥 A4/清理参数归一 A6）。

## 6. 新增依赖及理由

运行时依赖仅 2 个（均为任务书锁定技术栈）：`preact`（浮窗 UI）、`@mozilla/readability`（正文提取）。其余为 devDependencies：`vite`、`@preact/preset-vite`、`typescript`、`@types/chrome`。QA harness 独立目录使用 `playwright-core`（不进产品依赖，不打包进 dist）。图标为零依赖脚本自绘 PNG。**MD5/wbi 签名/SSE 解析/Markdown 渲染均为自研**，未新增任何重量级依赖。

## 7. 密钥清除确认

- 测试用 LLM key 与本机 Local REST API key：**全仓扫描 0 命中**（工作区全部文件 + git 全历史 766 个对象逐一比对，两个 key 均无任何痕迹）
- key 只存在于：本机 `chrome.storage.local`（用户自己的浏览器数据）与 `qa/harness/.env`（已被 `.gitignore` 排除，未提交）
- 源码/控制台日志/通知/错误消息/交付报告均不含任何密钥（四个里程碑的独立代码审核均专项核查通过）

## 8. 库保护确认

- 测试写入仅发生于 `11_Generate/.ps-qa/`（含 `.ps-raw/` 子目录），交付前已整体删除（28 个测试文件清单见 git 历史中的执行记录）
- 库内既有文件零改动：`11_Generate` 根下 63 个既有 md 数量不变；全程写入均经"永不覆盖"路径策略；Obsidian 插件配置未做任何修改

## 9. git 摘要与 tag

```
b3c069c merge: M4 打磨（QA 8/8 + 全量回归全绿）          ← tag m4
1934e2c merge: M3 字幕管线（QA 12/12）                    ← tag m3
b6bce7d merge: M2 对话（QA 14/14）                        ← tag m2
8ed60db merge: M1 地基（QA 6/6）                          ← tag m1
```

12 个提交：1 骨架 + 2×M1 + 2×M2 + 3×M3 + 2×M4 + 4 个 merge；分支纪律：main 受保护，全部开发在 `feature/m1-foundation` / `feature/m2-chat` / `feature/m3-pipeline` / `feature/m4-polish`，QA（自测→独立审核→真机测试→修复→回归）通过后 `--no-ff` 合并打 tag。

## 10. 如何复验

```bash
npm install && npm run build        # main 直接构建 dist
# 未打包加载：见 README 或 docs/INSTALL-GUIDE.md
# 自动化回归：cd qa/harness && npm install && node m1-test.mjs / m2 / m3 / m4 / fix1
#（m2-m4/fix1 需在 qa/harness/.env 提供 PS_LLM_KEY= / PS_LLM_MODEL=，.env 已被 gitignore）
```

## 11. 人工测试反馈修复轮（fix1，已全部落地并回归）

人工反馈 6 项 → 根因与修复 → 真机验证 `fix1-test.mjs` **7/7 通过**，M1-M4 全量回归再次全绿（6/6 + 14/14 + 12/12 + 8/8）：

| # | 反馈 | 根因 | 修复 | 验证 |
|---|---|---|---|---|
| 1 | 呼出入口太深 | 图标默认弹 popup，「页面问答」藏在二层 | 点击工具栏图标**直接呼出/收起浮窗**（B 站视频页例外→弹任务控制台，`tabs.onActivated/onUpdated` 动态 setPopup）；浮窗收起后页面右下角**悬浮球**常驻 | fix1 `summon-with-injection-fallback`、`floating-ball` |
| 2 | 很多页面无法弹出浮窗 | 扩展安装/重载前已打开的标签页没有 content script，sendMessage 无接收端 | 新增 `scripting`+`activeTab` 权限：点击/快捷键时先 ping，失败则 `chrome.scripting.executeScript` 动态注入后重试；content script 挂载改为"移除旧宿主重建"以接管孤儿上下文；不可注入页面（chrome:// 等）返回明确文案 | fix1 `summon-with-injection-fallback`（reload 扩展制造孤儿场景）、`unsupported-page-friendly-error` |
| 3 | 浮窗左上角图标无法加载 | content script 向页面注入 `chrome-extension://` 图片资源需 `web_accessible_resources` 声明，缺失 | manifest 声明 `icons/*.png` 对 http/https 可访问 | fix1 `floating-icon-loads`（naturalWidth>0） |
| 4 | 没看到字幕提取按钮 | 原设计仅在 B 站视频页的 popup 显示，且依赖 tab.url 可读性 | B 站视频页**浮窗 header 直接显示「▶ 字幕转笔记」按钮**（content script 天然知道页面 URL，无权限歧义），点击 1 秒内入队并提示"页面可以关了"；popup 保留 | fix1 `bili-convert-button`（真实 B 站页点击→入队） |
| 5 | 需要设置页 LLM 测试连接 | — | 设置页新增**「测试 LLM 连接」**：用当前表单值（无需先保存）真实发起一次对话，区分 Key 无效/模型资源包不可用/超时，给出可操作指引 | fix1 `llm-test-detects-quota`、`llm-test-ok` |
| 6 | 新 key 报 429「余额不足或无可用资源包」 | 该 key 的**默认模型 glm-5.3-flash 资源包不可用**（HTTP 429 code 1113，实测）；同一 key 下 glm-4.5-flash（思考型）与 glm-4-flash 均正常 | 429 资源包类错误的文案增加"请到设置页更换模型名"指引；配合 #5 的测试按钮可在保存前发现问题。**用该 key 完整实测：glm-4.5-flash 连通可用（573ms），M2 回归三轮真实对话全部用此 key 通过**；产品默认模型保持 glm-5.3-flash 不变，用户在设置页改为可用模型即可 | fix1 `llm-test-ok` + M2 回归（.env 已配置该 key） |

本轮顺带修复：转写/存档类 429 资源包错误文案指引化；`mount()` 孤儿上下文接管（重注入时移除旧宿主重建，防"旧面板挂着但不响应"）。

**权限变更说明**：新增 `scripting`（动态注入）与 `activeTab`（仅在用户点击图标/快捷键时对当前标签页授权，不扩大常驻权限面）；`web_accessible_resources` 仅暴露 `icons/*.png`。审核关注点（最小权限/无远程代码/密钥零泄漏）均未回退；`qa/harness/.env` 中的测试 key 已确认被 gitignore，git 全历史 0 命中。

## 12. 人工测试反馈修复轮（fix2，已全部落地并回归）

反馈 4 项 → 根因与修复 → 真机验证 `fix2-test.mjs` **9/9 通过**，M1-M4 全量回归再次全绿（6/6 + 14/14 + 12/12 + 8/8）：

| # | 反馈 | 根因 | 修复 | 验证 |
|---|---|---|---|---|
| 1 | 点图标弹"唤起失败，请刷新页面后重试"通知 | 动态注入成功后 SW **立刻** sendMessage，而浮窗的消息监听器在组件 mount 后才注册——亚秒级竞态窗口内消息无人接收 | content script 的 `ui.show/ui.toggle` 监听器**提前到模块级**（脚本一执行即可达），挂载前的命令排队、初始化完成后消化；SW 注入后另加 3×350ms 重试兜底 | fix2 `inject-immediate-message-race`（注入后零间隔 sendMessage → 立即送达且面板显示） |
| 2 | 找不到设置按钮 | 上轮移除常驻 popup 后设置入口消失 | 浮窗头部新增 **⚙ 设置**（openOptionsPage，已有标签页时聚焦）与 **📋 任务队列**（popup.html 以标签页打开）入口 | fix2 `header-settings-entry`、`header-tasks-entry` |
| 3 | 看不到字幕提取按钮 | 对照任务书 §3.3 复查：popup 应在 B 站视频页显示"字幕转笔记"✓ 代码在，但 (a) 动态 setPopup 依赖 tab 事件，扩展安装/重载时**已存在的标签页收不到事件**→popup 没挂上；(b) **B 站是 SPA**，站内跳转不重载页面，浮窗内按钮的 URL 判断不重算 | (a) 启动引导全量补配 `sweepActionPopups` + `tabs.onCreated`；(b) 浮窗**轮询 URL 变化（800ms）**触发重渲染，pushState 模拟站内跳转实测按钮自动出现 | fix2 `popup-assigned-on-bili`、`popup-empty-on-normal`、`bili-spa-button-appears` |
| 4 | 悬浮球要可拖拽 + 记忆位置 | — | 指针拖拽（>5px 判定拖拽，否则视为点击展开；PointerCapture 保证移出球体仍跟踪）；位置写入 `ps.ui.ballPos`，重开页面/重启浏览器后 clamp 进当前视口恢复；**面板展开时以球为锚点朝屏幕中心方向定位**并夹紧视口 | fix2 `ball-drag-and-remember`（拖动 +120/-160px 落库一致）、`ball-position-restored`（重开页面位置恢复）、`panel-anchor-in-viewport` |

本轮 UI 结构变化：宿主定位由内联 `right/bottom` 改为 App 驱动的 `left/top`（悬浮球位置与面板锚定统一管理）；Shadow DOM 样式同步移除 :host 的固定偏移。

## 13. 人工测试反馈修复轮（fix3，已全部落地并回归）

反馈 3 项 → 修复 → 真机验证 `fix3-test.mjs` **6/6 通过**，全量回归（M1-M4 + fix1 + fix2）全部通过：

| # | 反馈 | 修复 | 验证 |
|---|---|---|---|
| 1 | 展开浮窗后点网页空白区域应收起 | document 捕获阶段 click 监听：pointerdown 起点在面板内则不视为"外部点击"；收起为悬浮球（对话不中断，流式后台继续落盘） | fix3 `click-outside-collapses`、`click-inside-keeps-open`（面板内点击不误收） |
| 2 | 浮窗内滚动条效果穿透到网页 | 两层：(a) 消息区/会话列表/输入框 `overscroll-behavior: contain`（合成器级，滚到边界不链动页面）；(b) shadow root wheel 拦截器——面板非滚动区与滚动边界 preventDefault（真实输入路径） | fix3 `wheel-inside-contained`（消息区滚 7500px 到底页面 0 穿透）、`wheel-outside-normal`（面板外正常滚） |
| 3 | 找不到获取字幕的入口 | **B 站视频页新增页面常驻「▶ 字幕转笔记」胶囊按钮**（右下角、悬浮球上方，不依赖打开浮窗；面板展开时自动让位避免重复入口；SPA 站内跳转自动出现）；原两入口保留（浮窗顶部按钮 / 工具栏图标任务台） | fix3 `bili-pill-convert`（真实 B 站页可见+点击入队+toast）、`bili-pill-yield-to-panel`（让位与回归） |

**已知限制（记录）**：本机 Edge 153 对 CDP 合成滚轮事件的 preventDefault 完全不生效（主世界无条件拦截亦然，实测）——面板**非滚动区**（头部/底栏）上真实鼠标滚轮是否穿透无法自动化验证，JS 拦截器已按真实输入路径保留；滚动区边界的穿透由 overscroll-behavior 在合成器层解决，已验证。此条列入人工复验建议。

## 14. 人工测试反馈修复轮（fix4，已全部落地并回归）

反馈 2 项 → 修复 → 真机验证 `fix4-test.mjs` **14/14 通过**，全量回归（M1-M4 + fix1-3，其中 fix3 一条断言按新行为更新）全部通过（6/6 + 14/14 + 12/12 + 8/8 + 7/7 + 9/9 + 6/6 + 14/14）：

| # | 反馈 | 根因诊断 | 修复 | 验证 |
|---|---|---|---|---|
| 1 | 点网页空白收起面板**延迟明显** | 收起监听挂在 `click` 上——须等 mouseup + 浏览器合成 click 事件才触发，重页面主线程阻塞时派发滞后 | 改为 **pointerdown 捕获阶段直接收起**（按下即收，无需等待抬起与 click 合成；仅主键触发，右键/中键不收起；起点在浮窗内不收起） | fix4 `pointerdown-collapse-instant`（**28ms**，mouse.down 后无需 mouse.up）、`right-click-keeps-open`、`click-inside-keeps-open`（回归） |
| 2 | **依然看不到字幕入口**（用户截图里浮窗开着、无入口） | 二次图像分析确认：用户截图的浮窗头部**其实有**"字幕转笔记"按钮（首轮分析漏报），但作为小文字按钮夹在一排图标中不显眼；而最显眼的页面胶囊**仅在面板收起时渲染**——用户面板常开（floatingVisible 持久化），永远看不到胶囊。即：功能在、**可见性设计不足** | **胶囊改为常驻**：面板收起时固定右下角（原样）；面板展开时 `pinned` 态贴面板正下方右对齐（宿主坐标系绝对定位，出视口自动贴底）。头部按钮保留为第二入口 | fix4 `pill-visible-collapsed`、`pill-visible-while-panel-open`（pinned 类名+截图视觉确认无遮挡）、`pill-click-queues`（点胶囊面板不收起+入队 toast）、`pill-absent-on-normal-page`（普通页不出现） |

本轮顺带加固（同一用户场景的相邻风险面）：

| 加固 | 说明 | 验证 |
|---|---|---|
| **入口 URL 形态扩展** | 可转笔记页从仅 `/video/BV` 扩展到 **av 号**（`/video/av\d+`）、**番剧**（`/bangumi/play/ep|ss\d+`）、**活动页**（`/festival/…?bvid=`）；共享解析模块 `src/lib/bili-url.ts`（浮窗/popup/SW 三处统一） | fix4 `pill-on-av-url`、`pill-on-bangumi-ep-url`、`pill-on-festival-url`、`pill-hidden-on-home` |
| **av/番剧管线归一化** | Task 增加 `aid/epId/seasonId/pageUrl`；fetching 阶段 view API（`?aid=`/`?ep_id=`，已实测支持）归一化回填 bvid 后走既有链路；番剧字幕请求带 `ep_id`；笔记来源链接保留原始页面 URL（番剧不误拼 `/video/BV`） | fix4 `av-task-normalized`（aid=1709 入队 → bvid 回填 `BV1xx411c7qE`；匿名环境按预期失败于"无字幕"，证明归一化链路通） |
| **扩展重载后旧标签页自动恢复** | 平台实测新发现：扩展重载后旧标签页 content script 的 **JS isolate 被整体终止**（浮窗 DOM 僵尸保留、点击无反应，轮询/React/interval 全死——脚本内自检横幅方案因此不可行，已实证后放弃）。改为 **SW `onInstalled` 时对有 host 权限的域（B 站/本地页）重新 executeScript**，`mount()` 移除僵尸宿主重建活浮窗（状态从 storage 恢复）；无权限域由用户点图标走 activeTab 注入（既有兜底） | fix4 `orphan-panel-revived`、`orphan-panel-alive`（重载后面板复活且点击有反应） |

**fix3 断言更新说明**：`bili-pill-yield-to-panel` 原断言"面板打开时胶囊隐藏"是 fix3 的让位设计；fix4 有意改为常驻（正是本轮用户反馈的修复），断言更新为"面板打开时胶囊 pinned 存在、收起后仍在"。

**已知限制（更新）**：番剧（bangumi）匿名环境 view/season 接口偶发风控（-400/-404），登录态下预期可用但**未在登录态真机验证**；番剧 CC 字幕通常需登录（部分需大会员），失败时任务会给出明确错误文案。其余限制见 §13。

## 15. 人工测试反馈修复轮（fix5，已全部落地并回归）

反馈 2 项：#1 点外收起延迟**已确认解决**（用户验证通过）；#2 转笔记按钮依然未见——用户删除旧扩展、重新加载 `dist/` 后仍未出现（附「稍后再看」页面截图）。

**#2 根因（用户截图给出决定性证据）**：用户观看路径是**「稍后再看」列表播放页**——URL 形态 `https://www.bilibili.com/list/watchlater?bvid=BV1FZap6CEw6&oid=…`，路径不含 `/video/`，bvid 在查询参数中。fix4 覆盖了 `/video/BV|av`、番剧、festival，仍漏 `/list/*` 形态。截图同时证明扩展注入与悬浮球工作正常（右下角悬浮球可见）——**使用方式正确，纯 URL 形态盲区**。

修复（`fix5`）：

| 修复 | 说明 | 验证 |
|---|---|---|
| **列表播放页支持** | `src/lib/bili-url.ts` 路径匹配扩展 `/list/*`（稍后再看、收藏夹）、`/medialist/play/*`；bvid 从查询参数解析 | fix5 `watchlater-pill-appears`（**用户确切 URL** 上胶囊出现、pinned 态）、`watchlater-enqueue-bvid`（入队 bvid=BV1FZap6CEw6 正确） |
| **bvid 查询兜底** | bilibili.com 域下**任何带合法 `?bvid=` 的页面**均显示入口——转笔记管线只依赖 bvid 走 API 抓字幕（不依赖页面 DOM），按钮出现即可用；列表本身（无 bvid）不显示 | fix5 `generic-bvid-query-pill`、`list-without-bvid-no-pill`、`video-bv-pill-regression`（常规页回归） |
| **SW 判定单源化** | 图标 setPopup 的"是否 B 站观看页"判定改为直接复用 `bili-url.ts` 共享模块（与浮窗入口同一实现，杜绝再漂移） | fix5 `popup-shared-verdict`（构建级同源） |

真机验证 `fix5-test.mjs` **6/6 通过**；全量回归 9 套件全绿（m1 6/6 + m2 14/14 + m3 12/12 + m4 8/8 + fix1 7/7 + fix2 9/9 + fix3 6/6 + fix4 14/14 + fix5 6/6；其中 m4 首跑因 LLM 分钟级 TPM 限流停于 tagging，等窗口后重跑 8/8 通过——与既往记录一致，非代码回归）。

## 16. 人工测试反馈修复轮（fix6，已全部落地并回归）

反馈 5 项 → 修复 → 真机验证 `fix6-test.mjs` **9/9 通过**：

| # | 反馈 | 修复 | 验证 |
|---|---|---|---|
| 1 | 页面"字幕转笔记"胶囊按钮累赘 | **移除页面胶囊**（fix3-5 的演化结论：胶囊是"看不到入口"时期的最重解法，用户知晓入口后回归克制）。入口收敛为：浮窗 header 按钮（B 站观看页）+ 工具栏图标任务台（B 站观看页弹 popup，内含同款按钮） | fix6 `pill-removed`（收起/展开态均无胶囊、球与 header 按钮在）；fix3/4/5 断言同步改为 header 按钮版 |
| 2 | "已加入转写队列"提示看不到 | toast 从右下角改为**屏幕居中**（42% 高度，加大字号/内边距，pointer-events:none 不挡操作） | fix6 `toast-centered`（几何中心偏差 <60px/80px） |
| 3 | 报错入口太深（要进任务列表页） | **图标角标状态化**：失败=红 `!` > 进行中=蓝数字 > 待确认=绿数字 > 新完成=绿 `✓`（以最近查看任务台时间为界）；失败/待确认通知**点击直达任务台**（通知 id 前缀路由） | fix6 `badge-failed-exclam`、`badge-review-green-count`、`badge-review-after-ack`、`badge-done-cleared-after-ack` |
| 4 | 任务台以标签页打开时缩在左上角 | popup 样式加 `@media (min-width:520px)`（真 popup 视口 ≈350px 可稳定区分）：渐变背景 + 内容卡片居中（max-width 620px + 阴影圆角），预览编辑器加高 | fix6 `console-tab-centered`（1280px 视口下容器居中） |
| 5 | 不应直接存 Obsidian，应可预览修改 | **预览确认流**（默认开，设置页可关）：管线在打标完成后停于 `review` 态（不入库），系统通知+绿角标触达；任务台卡片展开**笔记编辑器**（Markdown 正文 + 标签 + 双链均可改）→「✓ 确认写入 Obsidian」/「✕ 放弃」（放弃=cancelled 不落盘）；确认后经编辑内容写入，编辑结果回写任务 | fix6 `review-edit-confirm-writes`（编辑正文/标签 → 落盘文件含编辑后内容与用户自定标签）、`review-discard`（cancelled 且无文件）；m3 更新为 review→confirm 端到端 |

涉及 `TaskStatus` 新增 `review/cancelled`、Task 新增 `draftTags/draftLinks`、Settings 新增 `previewBeforeWrite`（默认 true）、`task.confirm/task.cancel/task.ackDone` 消息、popup 持续 ack（任务台开着时新完成不记"未读"）。m4 归档段改走 `previewBeforeWrite=false` 直写路径（预览流由 m3 全程覆盖），避免重复消耗 LLM 配额。
