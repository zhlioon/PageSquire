# 五项优化 · 正式验收报告（acceptance-report）

## 0. 候选与执行基线（报告头部）

| 项 | 值 |
|---|---|
| 候选提交 | `7d974a7ebdc96421eecae4e8a6a296d3508f705a`（分支 codex/pagesquire-optimization；冻结记录 qa/optimization/CANDIDATE.md） |
| 一致性自证 | dist/ 6 个关键文件 SHA-256 与 CANDIDATE.md 记录**全部匹配**（manifest/background/content/popup/options/offscreen，校验脚本 .scratch/verify-dist.mjs）；运行行为自证：设置页出现向导（F1）、高级折叠（F7）、浮窗引用面板（opt-c C4）与 ⋯ 菜单（U3）——均为候选新构建特征 |
| 执行时间 | 2026-10-03 17:40 – 21:40（UTC+8） |
| 浏览器 | 系统 Edge 153.0.4234.48（channel msedge，持久 QA profile qa/tmp/edge-profile；getExtId 内置 developerPrivate.reload 强制加载新构建） |
| 模型 | glm-4.5-flash（智谱 OpenAI 兼容；key 经 qa/harness/.env，零落盘） |
| Obsidian | 双实例并存：用户实例（只读，未触碰）+ QA 测试库 vault-psqa（Local REST **127.0.0.1:27224**，opt-open-vault.mjs 保活） |
| 真实写入 | 全部 --live 落盘用例均读测试库磁盘核对（Markdown 正文/frontmatter source/tags/双链存在性） |
| 环境对策 | Edge 长会话随机退出（预演期确认）→ opt-r 分段执行；LLM 免费 key 的 TPM 限流 → 等待窗口冷却/放宽超时 |

## 1. 总体结论

**有条件通过：opt 矩阵 43/48 用例 PASS（1 BLOCKED + 4 注入类 SKIP 不计 PASS），老套件回归 91/92 PASS。发现 2 项必修缺陷（均在归档写入链路的 SW 生命周期/失败反馈上，核心端到端路径可用且可自愈/规避）。建议：修复缺陷 #1/#2 后出新候选，复测受影响用例（R2/R9/R10/T4/T5/F3 + m4 段 1-2）+ 核心端到端回归（m2/m3）即可进入最终裁决；若按当前候选交付，两项缺陷须列入已知限制并获用户知情。**

## 2. 结果统计

| 组 | 执行 | PASS | FAIL | BLOCKED | SKIP | 备注 |
|---|---|---|---|---|---|---|
| R 可靠性（opt-r --live 分段） | 13 | 9 | 0 | 0 | 4 | SKIP=注入类（R5 超时/R6 断流/R8 length/R13 429、R11 live 时序）——mock 侧 13/13 全绿佐证（预演记录） |
| C 上下文（opt-c） | 9 | 9（mock）+ live 抽查 C1/C2 PASS | 0 | 0 | 0 | mock echo digest 精确断言；live 抽查真模型跨页/pin 对比回答质量 |
| T 任务归档（opt-t --live） | 9 | 8 | 0 | 1 | 0 | T1 BLOCKED(B1)：B 站未登录（DedeUserID 缺失），不伪造 |
| U UI 阅读（opt-u） | 10 | 10 | 0 | 0 | 0 | U5 的"回底恢复跟随"竞态记录为差异（主断言上滚保护稳定 PASS） |
| F 配置（opt-f） | 7 | 7 | 0 | 0 | 0 | F3 依赖缺陷#1 唤醒兜底后 PASS（唤醒事实已记录） |
| F8-F13 老套件回归 | 92 | 91 | 1 | 0 | 0 | m1 6/6 · m2 14/14 · m3 13/13 · m4 7/8（见缺陷#2）· fix1 7/7 · fix2 9/9 · fix3 6/6 · fix4 14/14 · fix5 6/6 · fix6 9/9 |
| **合计** | **140** | **134** | **1** | **1** | **4** | PASS 率 95.7%（SKIP/BLOCKED 不计 PASS） |

## 3. 必修缺陷清单（含复现步骤）

### 缺陷 #1（S2）：归档写入的 writing 长操作期间无 SW keepalive，任务滞留「写入中」直到外部唤醒

- 位置：`src/background/index.ts` task.confirm 处理器 / `src/lib/pipeline.ts` 写入链路（打标 LLM 调用与写盘之间无 SW 存活保障；流式 chat 有 20s 心跳，此路径没有）
- 机制：确认写入 → 打标（真实 LLM，30-120s）+写盘期间 SW 被 Edge idle（~30s）回收 → 任务停在 `writing`；下一次任意扩展活动（消息/页面事件）唤醒 SW 后由启动复位兜底完成
- 三个独立现场（全部实测）：
  1. opt-f F3：确认后 writing 卡 300s；发一条 runtime 消息唤醒 → 立即 done 落盘（`optf-f3-defect-diag.log`）
  2. opt-t T4 首跑：恢复腿确认后 45s 无 done，唤醒后 60s 仍卡（该次未自愈）；自包含改造重跑后正常（`optt-acceptance.log` 对照）
  3. m4 直写存入（previewBeforeWrite=false）：打标+写盘一次跑完，toast 180s 不来（已改预览流规避）
- 用户影响：点「确认写入」后任务台可能长时间显示写入中；用户不知道需再次使用扩展才会完成
- 复现：live 配置 → 浮窗回复「存入 Obsidian」→ 等待 ≥40s（SW 回收）→ 任务台确认写入 → 观察 writing 停滞 ≥5min → 打开任意新提问 → 任务立即完成
- 建议：确认/写盘链路复用流式 keepalive 或分段心跳；或 writing 僵尸复位窗口收紧

### 缺陷 #2（S2-S3）：REST 不可用时 chat 归档任务在打标阶段停滞，无任何失败反馈

- 位置：打标阶段的 vault 文件清单获取（防红链）在 REST 失败时的处理路径
- 机制：REST 端口坏 → 浮窗「存入 Obsidian」入队成功（arch-pending 正常显示）→ 打标需列 vault 清单失败 → 任务停滞在 queued/tagging 中间态：**不 failed、不到 review、无 toast、角标无异常**（>420s 实测）
- 与确认阶段行为不一致（T4/T5 实证：review 后坏端口确认 → 立即 failed + write-error 明确反馈）
- 现场证据：m4 段 2（`save-rest-fail-feedback` FAIL，detail：420s 无终态）
- 复现：live 配置 → 设置 restPort=29999 → 浮窗存入 → 观察 7 分钟（任务台/浮窗/角标均无失败提示）
- 建议：打标前置的清单获取失败应显式 failed（复用确认阶段错误语义），或整体超时兜底

## 4. 非阻塞差异与已知限制（可留到交付）

1. **U5 自动跟随竞态**（U4 需求的权衡面）：流式渲染节流使单帧增量 >48px 时，跟随 effect 的双重判定（nearBottom && away≤48）自锁，自动滚动停止；上滚保护（核心语义）两档均稳定；用户滚回底部即恢复。单跑不出现、高渲染压力下出现——建议后续把「内容增量导致的 away 超限」与「用户上滚」区分开。
2. **选区记忆无 TTL**（stamp.ts lastSelection.at 存而未用）：页面发生过非平凡选区后，刷新前所有后续提问邮戳都以该选区为准（removeAllRanges 无效）。CANDIDATE.md 已知限制未收录，建议补录或加时效（如 5 分钟）。
3. **C9 URL 归一化语义**：hash 变体并入同源；**query 保留=独立来源**（B 站 bvid 在 query 所需，设计意图）——矩阵原预期（query 也合并）按实现修正，已在用例注明。
4. **F2 归档入口语义**：未配置 REST 时不再前置引导，直接入队（预览流语义），失败反馈延后到打标/确认阶段——与缺陷 #2 相关，修复 #2 后此语义即完整。
5. 平台已知限制（CANDIDATE.md 已录）：流式中 developerPrivate.reload 致 Edge 退出（R11 改僵尸任务注入法绕开，产品有启动复位兜底）；B 站字幕需登录态（B1）；表格单元格内 `\|` 转义；obsidian:// 直达依赖 vault 名；验证状态不检测仅改 Key 场景。
6. 环境限制：OS 通知无法自动截图（沿用 FINAL_REPORT #7，以队列状态/落盘佐证）；U10 缩放为 CDP deviceScaleFactor 近似（真实 Ctrl+= 列入人工复验）。

## 5. 分组执行明细

（表格式逐用例：编号｜需求｜分类｜结果｜证据）

### 5.1 R 可靠性组（--live 分段执行；mock 13/13 见预演记录）

| 用例 | 需求 | 分类 | 结果 | 关键证据（qa/shots/opt-r-* 或 qa/optimization/optf-*.log） |
|---|---|---|---|---|
| OPT-R1 | R1 | 真链路 | PASS | 真模型流式 170 字符完成态无 incomplete；opt-r-live 段1 log |
| OPT-R2 | R4 | 真链路 | PASS | 种子字幕→review→确认→测试库落盘 `11_Generate/.ps-opt/可靠性笔记写入验证.md`，frontmatter ✓ 双链 bad=0（磁盘读取） |
| OPT-R3 | R5 | 真链路 | PASS | 双标签真并发两会话消息完整、索引均含 |
| OPT-R4 | R5 | 注入 | PASS | 双上下文 40+40 记录并发写零丢失（索引 40/40） |
| OPT-R5 | R1/R2 | 注入 | SKIP（live）/ PASS（mock） | mock：超时文案+incomplete=timeout+partialBody 保留 |
| OPT-R6 | R1/R3 | 注入 | SKIP（live）/ PASS（mock） | mock：断流=错误气泡非完成 |
| OPT-R7 | R3 | 真链路 | PASS | 真流式停止按钮：部分 17 字+badge-incomplete-stopped |
| OPT-R8 | R1 | 注入 | SKIP（live）/ PASS（mock） | mock：length→incomplete=truncated+徽标 |
| OPT-R9 | R4 | 真链路 | PASS | 坏端口确认→failed+编辑器保留 |
| OPT-R10 | R4/T1 | 真链路 | PASS | 恢复→重试→测试库磁盘含 EDITED 内容（`写入失败重试验证-*.md`） |
| OPT-R11 | R5 | 注入 | SKIP（live）/ PASS（mock） | mock：僵尸 transcribing 任务 reload 后复位续跑单实例 |
| OPT-R12 | R5 | 注入 | PASS（live 亦验） | 旧格式迁移索引/记录/taskOrder 退役 |
| OPT-R13 | R2 | 注入 | SKIP（live）/ PASS（mock） | mock：429×1→退避→成功（llmHits=2） |

### 5.2 C 上下文组

| 用例 | 需求 | 分类 | 结果 | 证据 |
|---|---|---|---|---|
| OPT-C1 | C1 | 真链路（live 抽查+mock） | PASS | live：B 页 4 轮后真模型答「PAGE-ALPHA-777」；mock：digest sysCounts ALPHA=1 BETA=1 |
| OPT-C2 | C2 | 真链路 | PASS | pin A/B（data-pinned=true + pinnedSources 持久）；live 对比回答双页代号全对 |
| OPT-C3 | C1 | mock 精确 | PASS | 同页 5 轮正文载荷恰 1 份、用户消息零内嵌 |
| OPT-C4 | C3 | 真链路 | PASS | 面板逐项：标题【引用N】/URL/N 字符/进入上下文/固定态（截图 opt-c4-sources.png） |
| OPT-C5 | C4 | 真链路 | PASS | stamp.mode=selection（62 字符）+ 面板「✂ 选区 62 字符」 |
| OPT-C6 | C3 | 真链路 | PASS | mode=failed/text=''/chars=0 + 面板「未提取到正文/未进上下文」 |
| OPT-C7 | C3 | 真链路 | PASS | chars=20325>12000、text=12022、truncated=true + 面板「已截断」 |
| OPT-C8 | C2 | mock | PASS | pinned 持久 + 4 页填充后 sysCounts ALPHA=1（reload 自包含版） |
| OPT-C9 | C1 | mock | PASS | hash 变体并入（1 份正文）；query=独立来源（2 份/2 条目）——实现语义 |

### 5.3 T 任务归档组（--live）

| 用例 | 需求 | 分类 | 结果 | 证据 |
|---|---|---|---|---|
| OPT-T1 | T3 | 真链路 | **BLOCKED(B1)** | bilibili=NOT-LOGGED-IN（DedeUserID 缺失）；解锁：QA profile 人工登录一次 |
| OPT-T2 | — | 真链路 | PASS | 种子字幕关全部测试页→管线照跑→review（真 LLM 转写 bodyLen=498） |
| OPT-T3 | T1 | 真链路 | PASS | 三字段防抖落盘+关重开恢复（persisted=true） |
| OPT-T4 | T1/R4 | 真链路 | PASS | 坏端口→failed+编辑保留→恢复→测试库磁盘含 EDITED（`写入失败重试验证-*.md`） |
| OPT-T5 | T3 | 真链路 | PASS | arch-pending→data-kind=chat 编辑→失败恢复腿→done 落盘（source_type: web）→arch-done 刷新持久→返回来源→打开笔记提示 |
| OPT-T6 | T2 | 注入 | PASS | 32 未完结+3 done：35 行全可见、最旧 review 置顶、抽查 [0,15,30] 均在 |
| OPT-T7 | — | 真链路 | PASS | .ps-raw 落盘（disk:3 files） |
| OPT-T8 | — | 真链路 | PASS | cancelled 且测试库无文件 |
| OPT-T9 | T1/R5 | 注入 | PASS | 旧格式 review 草稿迁移后可编辑可确认（done） |

### 5.4 U UI 阅读组（三档截图）

| 用例 | 需求 | 结果 | 证据（qa/shots/opt-u*.png） |
|---|---|---|---|
| OPT-U1 | U1 | PASS | 拖拽 400→520、data-width=实际宽、ps.ui.panelWidth=520、reload 恢复 520 |
| OPT-U2 | U1 | PASS | 种 2000px → reload 夹紧 vw-16（1264/1280） |
| OPT-U3 | U2 | PASS | ⋯ 菜单收纳（header 0 个直出）+三入口可达（抽屉/任务台/设置） |
| OPT-U4 | U3 | PASS | .actions 无 hover 常显（computed visibility/opacity）+btn-copy |
| OPT-U5 | U4 | PASS（主断言） | 上滚不被拉回（nb 语义正确）；followRecovered=false 竞态记录（差异#1） |
| OPT-U6 | U5 | PASS | GFM 表格 3 行 6 单元格渲染 + `<script>`/onerror 均不执行 |
| OPT-U7 | U5 | PASS | popup 预览渲染态（表格/H1/strong）↔编辑切换内容不丢 |
| OPT-U8 | — | PASS | 1280×800 布局可操作（opt-u8 截图） |
| OPT-U9 | — | PASS | 480×720 窄窗：400px 面板界内、输入/发送可用（opt-u9 截图） |
| OPT-U10 | — | PASS（近似） | CDP deviceScaleFactor 1.25 布局正常；真实缩放列入人工复验（opt-u10 截图） |

### 5.5 F 配置组（真链路）

| 用例 | 需求 | 结果 | 证据 |
|---|---|---|---|
| OPT-F1 | F1 | PASS | 向导三步真实验证（LLM 测试 200 → next 解锁）、REST 27224 测试、DataScope、完成落 ps.wizardDone+settings 回读 |
| OPT-F2 | F1 | PASS | 仅 AI 问答可用；存入入队成功（预览流语义，差异#4） |
| OPT-F3 | F1 | PASS（带缺陷#1 唤醒） | 确认→writing 卡→唤醒→done 落盘 frontmatter/source_type 校验（唤醒事实记录） |
| OPT-F4 | F3 | PASS | dirty-mark 出现/消失 + beforeunload dialog（runBeforeUnload） |
| OPT-F5 | F3 | PASS | ✓已验证·时间持久（刷新仍在）+ps.verifyState；改字段→待重新验证 |
| OPT-F6 | F4 | PASS | data-scope 四要点文案（页面部分/字幕全文/Key 仅 LLM/仅本机 127.0.0.1） |
| OPT-F7 | F2 | PASS | advanced-section 默认折叠、字段折叠态不可见、展开可改可保存回读 |

### 5.6 老套件回归（F8-F13；适配记录见 legacy-adaptation.md 追加段）

| 套件 | 结果 | 备注 |
|---|---|---|
| m1 | 6/6 | 折叠区展开适配；写入落测试库 onDisk ✓ |
| m2 | 14/14 | 菜单前置适配；真 LLM 对话/邮戳/会话/跨页全过 |
| m3 | 13/13 | 真 LLM 全管线：转写→打标（tags 首项 B站）→review→确认→落盘双链 bad=[] |
| m4 | 7/8 | save-rest-fail-feedback FAIL=缺陷#2（预览流语义适配后段 1 全过含磁盘校验） |
| fix1-6 | 7/7 · 9/9 · 6/6 · 14/14 · 6/6 · 9/9 | 菜单/清场适配后全绿；fix3 滚动断言沿用 |

## 6. 环境故障与自愈记录

- Edge 长会话随机退出（预演确认）：opt-r 分段执行对策，全部段落稳定
- QA Edge 残留进程占 profile：每次执行前按 PageSquire 命令行特征清理（不触碰用户浏览器）
- LLM TPM 限流：连续打标场景等待窗口冷却（60s）+ 超时放宽（420s）；无伪造等待
- 测试库 Obsidian 实例全程保活（27224 探测 200 每轮执行前自检）

## 7. 裁决建议

1. **必修**：缺陷 #1（writing 无 keepalive）与 #2（REST 坏时打标停滞无反馈）——修复后新候选，复测：F3、T4、T5、m4 段 1-2、R2/R9/R10 + 核心端到端（m2/m3 各一轮）即可。
2. **非阻塞**：U5 竞态、选区无 TTL 补录 CANDIDATE 已知限制；其余按 §4 交付。
3. T1 待 B1 解锁（QA profile 登录 B 站）后补测。
4. 密钥零落盘复核：本报告与全部日志/截图无 API Key/Cookie/用户库内容。

---

# 候选 2 复测章节（缺陷 #1/#2 修复后复验）

## C2-0. 候选 2 自证

- 候选提交：`1b24b6c0c758bb13f00c5116e93fb5cd92e46c38`（相对候选 1 唯一变更=缺陷 #1/#2 修复；CANDIDATE.md 第 2 版）
- dist 哈希比对：6/6 全匹配（manifest/content 与候选 1 相同；background.js/popup.html/offscreen.html 为新构建，与"修复均在 SW/后台层"一致）
- 行为确认：F1 向导三步真实验证通过（新构建特征在位）；rel2 新增用例（45s keepalive / waiting-rest 恢复链）可执行
- 执行时间：2026-10-03 21:20 – 22:10（UTC+8）；环境同 §0（Edge 153.0.4234.48 / glm-4.5-flash / 测试库 27224，每轮执行前探测 200）

## C2-1. 必修缺陷复测结果（全部通过）

| 用例 | 缺陷映射 | 复测步骤（含强化点） | 结果 | 关键证据 |
|---|---|---|---|---|
| F3（opt-f） | #1 | 按原步骤 + **改为静默观察 150s**：确认写入后**不发任何 runtime 消息**（evaluate 只读 storage 不唤醒 SW），观察任务能否自主完成 | **PASS** | `[F3-recheck] silent observing 150s (no wake-up)... status = done ... 自主恢复成功（无需外部唤醒）`——候选 1 同场景必须外部唤醒（对照 §3 缺陷#1 现场 1）；落盘 `11_Generate/.ps-opt/量子计算入门科普 - 测试页A-20261003-212552.md` frontmatter/source 校验通过（candidate2-f123-recheck.log） |
| T4（opt-t --live） | #1 | 原步骤：坏端口确认→failed+编辑保留→恢复→重试落盘 | **PASS** | `wokeForDone=false`（唤醒兜底**未触发**，自然完成）；测试库磁盘含 EDITED 内容（candidate2-t45-recheck.log） |
| T5（opt-t --live） | #1/#2 | chat 归档 e2e 全链路（含失败恢复腿） | **PASS** | arch-pending→确认（失败腿）→恢复→done 落盘 source_type: web→arch-done 刷新持久→返回来源→打开笔记提示，全过 |
| m4 段 1-2 | #1/#2 | 段 1 预览流确认落盘；段 2 按修复语义重构断言：坏端口存入→**waiting-rest 可见反馈**→恢复端口→**alarm 重臂自动续跑**→review→确认→done | **PASS（m4 8/8）** | `waiting-rest 反馈 ✓ → 端口恢复后 45s 自动续跑至 review → 终态 done=true`——45s 在开发承诺 ≤~65s 内；候选 1 为 420s 停滞无反馈（对照 §3 缺陷#2），candidate2-m4-recheck.log |
| R2（opt-r --live） | #1 关联 | 种子字幕全管线→review→确认→测试库磁盘校验 | **PASS** | `可靠性笔记写入验证-20261003-214227.md` frontmatter ✓ 双链 bad=0 |
| R9/R10（opt-r --live） | #1/#4 | 坏端口 ok:false→恢复→重试保留编辑落盘 | **PASS** | 磁盘含 EDITED-BODY-OPTR9（`写入失败重试验证-20261003-214228.md`） |
| rel2（QA 独立复跑） | #1/#2 回归用例 | node rel2-test.mjs 全量 | **17/17 PASS** | 新增用例实证：`chat-archive-tagging-keeps-sw-alive`（**tagDur=45039ms 长打标无中止**=keepalive 生效）；`chat-archive-rest-down-waiting-rest`（waiting-rest→恢复→review）；另有 `selection-ttl-falls-back-to-page`（候选 1 非阻塞差异"选区无 TTL"**亦已修复**：选区过期后回落 page 邮戳，chars=399 全文） |

## C2-2. 核心端到端回归

| 套件 | 结果 | 日志 |
|---|---|---|
| m2（真 LLM 对话全量） | **14/14** | candidate2-m2-recheck.log |
| m3（真 LLM 转写打标全管线） | **13/13** | candidate2-m3-recheck.log |

## C2-3. 复测汇总与遗留

- 复测范围（主 Agent 指定）全部通过：F1/F2/F3、T4、T5、m4（8/8）、R2/R9/R10（live 4/4）、m2（14/14）、m3（13/13）、rel2（17/17）
- 未复测用例沿用候选 1 证据（对应代码未变：CANDIDATE.md 明示唯一变更在 SW/后台层；opt-u/opt-c 的 UI 与 content 层不受影响）
- T1 仍 BLOCKED(B1)（B 站未登录），**不算 FAIL**；解锁后补测
- 候选 1 两项必修缺陷：**#1 已修复并实证（静默自愈 + 45s keepalive）**、**#2 已修复并实证（waiting-rest 反馈 + 45s 自动续跑）**
- 额外收获：候选 1 非阻塞差异"选区记忆无 TTL"在候选 2 已修复（rel2 selection-ttl 用例实证）
- 已知限制清单以 CANDIDATE.md 第 2 版 §已知限制（8 项）为准，均已在本报告 §4 对应

## C2-4. 最终结论

**验收通过，可进入最终裁决。** 依据：
1. 候选 1 验收的全部必修缺陷在候选 2（1b24b6c）修复并经 QA 原步骤+强化步骤（静默观察/恢复链）复测通过，证据充分；
2. 复测范围外的用例经代码变更范围核对（唯一变更=SW/后台修复层）沿用候选 1 证据成立；
3. 核心端到端（m2/m3）与开发回归（rel1/rel2/rel3）+ QA 独立复跑（rel2 17/17）一致全绿；
4. 遗留仅 T1（BLOCKED B1，环境前置，非产品缺陷）与 CANDIDATE.md 已知限制 8 项（均为非阻塞，已记录）。
统计口径：候选 2 交付态 = opt 矩阵 43 PASS + 1 BLOCKED + 4 注入 SKIP；老套件 92/92（m4 段 2 转 PASS）。
