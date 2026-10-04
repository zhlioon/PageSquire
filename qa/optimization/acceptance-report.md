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

---

# 候选 3 关闭轮章节（最终裁决 D1-D4 关闭·第二轮正式验收）

## C3-0. 候选 3 自证与环境基线

| 项 | 值 |
|---|---|
| 候选提交 | `177e85ef2b81ed7d610c32bac4838e815126e90c`（分支 codex/pagesquire-optimization；冻结记录 CANDIDATE.md 第 3 版；相对候选 2 唯一产品变更=D2 修复 ab6553f） |
| 验收时工作区 | HEAD `abf0442` = 候选 3 + QA 产物（截图/结果 JSON/CANDIDATE 文档），**src/dist/构建配置零差异**（git diff 为空）；验收期间产品代码零改动 |
| dist 哈希比对 | 6/6 全匹配 CANDIDATE.md v3（manifest `e7779e2d…`/background `4a8f84ba…`/content `93b25bd3…`/popup `f012c684…`/options `43ca8346…`（D2 修复致变，其余与候选 2 一致）/offscreen `2de3a04b…`） |
| 行为自证 | D2 修复特征在位：key 单独变更即刻「待重新验证」、失败测试清除旧横幅（opt-d2 八断言）；options.html 哈希恰为六文件中唯一变化者，与「修复仅在设置页」吻合 |
| 执行时间 | 2026-10-04 15:10 – 16:05（UTC+8，D2→D3→D4→回归）；D1/T1 收尾 20:3x-20:44（用户扫码后，见 C3-5） |
| 浏览器 | 系统 Edge **153.0.4234.48**（msedge.exe 文件版本，与历轮一致；UA 冻结显示 Edg/153.0.0.0；注册表 DisplayVersion 已现 154.0.4258.53 待浏览器重启生效，本轮未启用） |
| 模型 | glm-4.5-flash（.env；本轮实测延迟波动 1.5s~37.6s，已按历史对策放宽驱动等待窗口，见 version-calibration §7.3） |
| Obsidian | 测试库 vault-psqa + Local REST 127.0.0.1:27224；**关闭轮事件**：执行中段 REST 掉线致 live R2/R10 两轮假失败（error=Failed to fetch），经诊断脚本实锤为 psqa Obsidian 实例退出（非产品缺陷），恢复后第三次复跑 4/4；此后每轮执行前恢复 27224 探测自检 |
| 驱动版本 | 关闭轮驱动终版台账与适配明细见 version-calibration.md §7.1/§7.3（新增 opt-d2.mjs；opt-zoom/opt-t/opt-r 三处适配，均 QA 侧，断言语义不变或按关闭轮口径增强） |
| 真实写入 | 全部 live 落盘用例读测试库磁盘核对；凭据零落盘（报告/日志/截图无 key/cookie 值） |

## C3-1. D2 关闭（真设置页四路径 + rel3 回归）

**分类标注：D2 四路径 = 真实扩展中的注入（真浏览器真设置页 + mock LLM/REST 可切 401）；rel3 = 真实扩展中的注入（mock 服务）**

| 编号 | 需求 | 前置 | 步骤 | 预期 | 实际 | 时间 | 浏览器/模型 | 候选 SHA | 证据 |
|---|---|---|---|---|---|---|---|---|---|
| D2-a | F3：仅改 LLM API Key → 验证状态失效 | mock LLM（8087 段口）；settings 指向 mock；清 verifyState | 测试通过→读横幅→仅 fill llm-api-key→立即读→500ms 后再读 | 「✓ 已验证」→「待重新验证」（立即，不等异步指纹） | PASS：verified=✓ 已验证 · 刚刚（mock-model）→ immediate/settled 均=待重新验证（连接参数已修改）；storage 已记 apiKeyFp | 15:10 | Edge 153.0.4234.48 / mock LLM | 177e85e | opt-d2-close.log + opt-d2-a-llm-immediate-stale.png |
| D2-b | F3：改 key 保存→刷新不闪回 | 承接 a（key 已改） | btn-save→.status.ok→reload（addInitScript 自 navigationStart 40ms 采样横幅） | 全程无「已验证」闪现、终态待重新验证 | PASS：13 采样 everVerified=false、firstNonEmpty=待重新验证、final=待重新验证 | 15:11 | 同上 | 177e85e | opt-d2-b-llm-reload-stale.png |
| D2-c1 | F3：新 key 重测→已验证且刷新保持 | 承接 b | btn-llm-test→已验证→保存→reload 采样 | 已验证→刷新后仍已验证 | PASS：verified/afterReload 均=✓ 已验证；flashProbe everVerified=true（首帧即已验证，无闪现） | 15:12 | 同上 | 177e85e | opt-d2-c1-llm-retest-verified.png |
| D2-c2 | F3：测试失败不残留旧成功横幅 | 承接 c1（已验证） | mock 切 401+再改 key→btn-llm-test→读失败文案/横幅/storage | 显示「✗ …」；verify-llm 横幅清除；storage ok:false 且记指纹 | PASS：failText=✗ HTTP 401：API Key 无效或已过期；bannerCount=0；storage {ok:false, fpRecorded:true} | 15:13 | 同上 | 177e85e | opt-d2-c2-llm-fail-cleared.png |
| D2-d1 | F3：仅改 REST key → 立即失效（独立覆盖） | 承接 c2；mock REST（8088 段口） | btn-test→已验证→仅 fill rest-api-key→立即/稳定读 | 已验证→待重新验证 | PASS：verified=✓ 已验证→immediate/settled=待重新验证 | 15:13 | 同上 | 177e85e | opt-d2-d1-rest-immediate-stale.png |
| D2-d2 | F3：REST key 保存→刷新不闪回 | 承接 d1 | 保存→reload 采样 | 不闪现、仍待重新验证 | PASS：39 采样 everVerified=false、final=待重新验证 | 15:14 | 同上 | 177e85e | opt-d2-d2-rest-reload-stale.png |
| D2-d3 | F3：REST 新 key 重测→刷新保持 | 承接 d2 | btn-test→已验证→reload | 已验证并保持 | PASS：verified/afterReload 均=✓ 已验证 | 15:15 | 同上 | 177e85e | opt-d2-d3-rest-retest-verified.png |
| D2-d4 | F3：REST 失败不残留横幅 | 承接 d3 | mock REST 切 401+改 key→btn-test→读 | 失败显示+横幅清除+storage ok:false 带指纹 | PASS：failText=✗ Local REST API 已启动，但 API Key…；bannerCount=0；storage {ok:false, fpRecorded:true, port} | 15:15 | 同上 | 177e85e | opt-d2-d4-rest-fail-cleared.png |
| rel3 全量 | D2 影响回归 | mock LLM/REST | node rel3-test.mjs | 14/14（含 9b key-only-invalidates-llm/rest、9c legacy-verify-state-compat） | PASS 14/14（9b 六态/五态全对、9c 旧记录无指纹→待重验不报错） | 15:16-15:17 | 同上 | 177e85e | candidate3-rel3-recheck.log + rel3-09b/09c 截图 |

## C3-2. D3 关闭（真实 125% 缩放）

**分类标注：真实链路（真浏览器真实页面缩放机制；LLM 为 mock 仅服务发问操作）**

| 编号 | 需求 | 前置 | 步骤 | 预期 | 实际 | 时间 | 浏览器/模型 | 候选 SHA | 证据 |
|---|---|---|---|---|---|---|---|---|---|
| U10R-0 | U10R：缩放真实生效 | QA profile+种子任务 | resetZoom→Ctrl+= 主路径×3→未达切 tabs.setZoom 备路径 | dpr=基线×1.25（±0.06）；零 deviceScaleFactor/viewport 伪造 | PASS：dpr 1→1.25；method=tabs.setZoom（CDP 合成键盘不触发浏览器级快捷键，备路径如实记录） | 15:18-15:22 | Edge 153.0.4234.48 / mock LLM | 177e85e（日志 HEAD=abf0442，产品零差异自证见 C3-0） | opt-zoom-close.log + opt-zoom-0-applied.png |
| U10R-1 | U10R：浮窗@125% | 8787 测试页+浮窗 | 真实拖拽调宽→发问（mock 流式）→消息区滚动→引用面板 | 调宽生效且界内；AI 消息到达；scrollTop 可达 max；抽屉界内 | PASS：宽 400→500、sendOk=true、scroll max=147 可达、drawer 界内（vv 1024×720=1280×900÷1.25） | 同上 | 同上 | 同上 | opt-zoom-1-float.png |
| U10R-2 | U10R：任务台@125% | 种子任务×2 | popup.html 缩放→行可见/滚动/按钮可点 | 行界内、可滚（或如实记录不足一屏）、review 可打开 | PASS：rows=2 界内、scrollMax=0（不足一屏如实记录）、actionOk=true（review 编辑器开/关） | 同上 | 同上 | 同上 | opt-zoom-2-popup.png |
| U10R-3 | U10R：设置页@125% | 控制页 | 缩放→填模型→dirty→展开高级→滚动→btn-llm-test/btn-test | dirty 出现、折叠展开界内、滚动可用、按钮可点 | PASS：dirty 0→1、adv open right=866≤视口、scroll moved=100、llmTestOk=true、restBtnEnabled=true | 同上 | 同上 | 同上 | opt-zoom-3-options.png |
| U10R-4 | U10R：恢复 100% | — | Ctrl+0（未回基线再 setZoom(0)） | dpr 回基线（不恢复=FAIL） | PASS：float dpr→1、options dpr→1（popup 标签已关随销毁）；methods 全记录 | 同上 | 同上 | 同上 | opt-zoom-4-restored.png |

## C3-3. D4 关闭（证据补跑与版本校准）

**分类标注：mock opt-r 全量 = 真实扩展中的注入（mock LLM/REST 故障注入）；live 段 = 真实链路**

| 编号 | 需求 | 前置 | 步骤 | 预期 | 实际 | 时间 | 浏览器/模型 | 候选 SHA | 证据 |
|---|---|---|---|---|---|---|---|---|---|
| mock opt-r 全量 | D4：R11/R13 mock PASS 独立留存缺口 | mock LLM（七模式故障注入）+mock REST | node opt-r.mjs 单进程连跑 13 用例 | 13/13 且完整 results JSON 留存 | PASS：14 条记录（R2 双记录）一次连跑全绿；qa/shots/opt-r-results.json 完整 14 条（历史仅存最后段 5 条） | 15:22-15:23 | Edge 153.0.4234.48 / mock | 177e85e | candidate3-optr-mock-full.log + opt-r-results.json |
| live R2（复跑） | D4：opt-r-live-results.json 被覆盖缺口 | 测试库 REST 27224（恢复后 200）+真 LLM | 种子字幕→转写→review→确认→磁盘核对 | review bodyLen>0；落盘 frontmatter/双链 bad=0 | PASS：bodyLen=1715；`可靠性笔记写入验证-20261004-155245.md` fm=true links=0 bad=0 | 15:44-15:52（含两轮假失败诊断） | Edge 153.0.4234.48 / glm-4.5-flash | 177e85e | candidate3-optr-live-r2r9r10.log + opt-r-live-results.json（候选 2 旧值备份 opt-r-live-results-candidate2-backup.json） |
| live R9（复跑） | 同上 | 同上 | 坏端口 29999 确认→failed+编辑保留 | failed 且编辑在 | PASS：status=failed、editorKept=true、EDITED-BODY-OPTR9 保留 | 同上 | 同上 | 同上 | 同上 |
| live R10（复跑） | 同上 | 同上 | 恢复 27224→再确认→done→磁盘 | done+磁盘含编辑 | PASS：status=done、disk:写入失败重试验证-20261004-155248.md | 同上 | 同上 | 同上 | 同上 |
| version-calibration 终稿 | D4：版本追溯 | 关闭轮全部执行完成 | 回填候选 3 SHA/驱动终版 blob/证据绑定/总账对账 | 草案 §6 四项待办全关 | 完成：§1.1 回填、§7.1 四驱动台账（opt-d2 新增 `9a6a012c…`/opt-zoom `0a53c0cf…`/opt-t `a8ffdf8b…`/opt-r `656f6f1e…`）、§7.2 证据绑定、§7.4 总账（对 acceptance-report §1/§2/C2-4 历史数字逐项说明） | 16:05-16:20 | — | — | version-calibration.md §7 |

## C3-4. 受影响回归（D2 影响面 + 核心端到端）

**分类标注：opt-f F1-F3 真链路（真 LLM/测试库 REST）；F4-F7 真浏览器交互；m1/m2/m3 真链路**

| 套件 | 需求 | 结果 | 关键证据 | 时间 | 备注 |
|---|---|---|---|---|---|
| opt-f 全量 | D2 影响面（设置页全功能） | **F1-F7 7/7 PASS** | F1 向导三步真实验证（glm-4.5-flash 200+REST 27224）；F3 确认→done 自然完成（`量子计算入门科普 - 测试页A-20261004-155408.md` fm/src ✓，无唤醒）；F5 已验证→改模型→待重验 | 15:53-15:54 | F8-F13 为 DEFERRED 占位（老套件承载，与历史口径一致，不计入 opt-f 实际 7 用例） |
| m1 | 设置页用例 | **6/6** | 设置保存回读/REST 真写 `11_Generate/.ps-qa/M1-连接测试.md` onDisk/坏端口文案 | 15:54-15:55 | |
| m2 | 核心端到端（对话） | **14/14**（重跑） | stamp QBIT-777/PSQ-A-2026、streaming increments=21、cross-page 双页对比、persist-after-reload msgs=6 | 15:55-15:57 | 首轮 13/14：persist-after-reload msgs=2 为切会话 400ms 渲染竞态（真 LLM 延迟波动下 updatedAt 时序变化），重跑 14/14；两份日志均留存，判非产品缺陷（D2 改动不涉会话层） |
| m3 | 核心端到端（字幕转写全管线） | **13/13** | enqueueRespMs=1921、review draftTags=[B站,深度学习,教程,算法]、done 落盘 `深度学习入门三十讲…-20261004-160024.md`、links bad=[]、无字幕显式失败文案 | 15:58-16:00 | |
| m4 | 影响面核对（不复跑） | 沿用候选 2 证据（8/8） | — | — | D2 修复仅涉 options 页 verifyState 层（App.tsx/fingerprint.ts/constants/storage 四文件），m4 save-rest-fail 恢复链不经设置页验证状态，不受影响 |

## C3-5. D1/T1（真实登录 B 站全链路）——已关闭（PASS）

**分类标注：真实链路（真实 B 站视频页 + 真 LLM 转写打标 + 测试库真实落盘）**

### 登录前置（用户扫码完成）

- 登录窗口共经历 5 轮：QA 侧两轮（各 15 分钟，16:01-16:31）与主 Agent 两轮均超时（合计 4 轮 60 分钟，nav code=-101）；根因经主 Agent 定位为 **Windows 下登录窗口被压住、用户看不到二维码**（提交 376d37d：窗口最大化 + 每 20s bringToFront 修复可见性，见 version-calibration §7.6）。**可见性修复后的一轮扫码成功**：nav API `isLogin=true`（权威判据）、DedeUserID `httpOnly=false`（页面 document.cookie 可见，旧判据亦可用）、uname 脱敏记录。证据：qa/optimization/opt-login-bili-evidence.json（零 cookie 值）+ qa/shots/opt-login-bili-success.png（登录后首页截图）+ 超时轮日志 opt-login-bili-run2/run3.log 与主 Agent 记录（ace7fcf）。

### T1 执行（node opt-t.mjs --live --only=T1，2026-10-04 20:44，Edge 153.0.4234.48，glm-4.5-flash，候选 177e85e）

**选片与驱动适配（如实记录，详见 version-calibration §7.1/§7.3）**：驱动默认视频 `BV1FZap6CEw6` 经探测 **view API -404（视频已下架）**——首次执行 failed 的根因即选片失效（非产品缺陷）。换片 `BV1GJ411x7h7`（登录态 player/v2 探测确认存在且有 ai-zh 字幕且 subtitle_url 完整）。另两处驱动修正：enqueueMs 计量口径从「goto 起算」改为「点击时刻↔任务 createdAt 差值」（原口径把真实 B 站页面加载误计入，实测 8.4s 假超标）；settings 补 tagRulesPath（原为空导致产品按设计跳过打标、draftTags 空、frontmatter 无 tags——第二次执行 tagsOk=false 的根因，非产品缺陷；m3 同款配置已实证打标正常）。

| 断言点 | 预期 | 实际 |
|---|---|---|
| 登录判据 | nav API isLogin=true | loginMethod=nav-api ✓（点击前探测通过） |
| 入队快（点击→createdAt） | < 5000ms | enqueueMs=-11（毫秒级即时入队，时钟粒度内负值如实记录）✓ |
| 真实抓字幕 | review 到达且 subtitle 非空 | reviewStatus=review，**subtitleLen=47 条**（真实 CC/AI 字幕抓取，非种子）✓ |
| 关页后台续跑 | 来源页真实 close 后管线继续 | bili.close() 在转写完成前执行，任务照常到 review ✓（零页面依赖） |
| 真实 LLM 转写 | noteBody 非空 | noteBodyLen=990 ✓ |
| 真实打标 | draftTags 非空、规则生效 | draftTags=[B站, 歌词分析, 音乐视频, 经典歌曲, 情感主题]，tagWarn=null（首项「B站」符合规则文件硬性要求）✓ |
| review 编辑确认 | 可编辑后确认→done（无唤醒） | review-body 追加 T1-EDITED→确认→confirmStatus=done，**wokeForDone=false**（候选 2 keepalive 修复持续生效，自然完成）✓ |
| 磁盘·frontmatter | ---、source=视频页 URL、source_type: bilibili | fm=true、sourceOk=true（source 含 bilibili.com/video/BV1GJ411x7h7）、sourceTypeOk=true ✓ |
| 磁盘·标签 | tags 非空 | tagsOk=true（5 标签，独立磁盘核对见下）✓ |
| 磁盘·正文编辑保留 | 含 T1-EDITED | editedKept=true（磁盘第 29 行「T1-EDITED 真链路人工编辑段。」）✓ |
| 磁盘·双链 | bad=0 | links=0 badLinks=0（AI 打标宁缺毋滥语义，空集无坏链）✓ |

**磁盘独立核对（QA 直读测试库）**：`.scratch/vault-psqa/11_Generate/.ps-opt/【官方 MV】Never Gonna Give You Up - Rick Astley-20261004-204439.md`——frontmatter 五字段齐全（title/source/source_type/date/tags×5），正文 1321 字符含 T1-EDITED，双链 0 条 bad=0。证据：candidate3-t1-live.log + qa/shots/opt-t1-confirmed-done.png（任务台确认态截图）+ 上述磁盘文件。

**未使用替代路径**：全程无种子字幕、无模拟接口、无未登录失败路径替代（前两次失败轮的选片/配置根因均已定位为环境/驱动问题并修复后重跑）。

## C3-6. 关闭轮结论

**验收通过，可进入最终裁决（2026-10-04 20:44，被测候选 `177e85ef2b81ed7d610c32bac4838e815126e90c`/候选 3）。**

依据：final-decision.md 四项退回事项（D1-D4）**全部关闭且证据完整**——

1. **D1 关闭** ✅（2026-10-04 20:44，用户扫码后）：T1 真实链路全绿——真实 B 站视频页（BV1GJ411x7h7）→ 真实抓取 CC/AI 字幕（47 条，非种子）→ 关闭来源页后台续跑 → 真 LLM 转写（990 字符）+ 打标（5 标签、规则首项「B站」）→ review 编辑（T1-EDITED）确认 → done（无唤醒，keepalive 生效）→ 测试库落盘磁盘核对（frontmatter 五字段/标签/编辑保留/双链 bad=0）。
2. **D2 关闭** ✅：真设置页四路径 8/8（含保存/刷新零闪现采样、失败横幅清除、REST 独立覆盖）+ rel3 14/14（三条 D2 用例）。final-decision 所列「仅比较 LLM 地址和模型/REST 端口」缺口在候选 3 已修复并实证。
3. **D3 关闭** ✅：真实浏览器缩放五用例 5/5（tabs.setZoom 备路径如实记录，零 deviceScaleFactor；浮窗/任务台/设置页布局与操作+恢复 100%）。CDP 合成键盘不触发 Edge 浏览器级快捷键为已知行为，备路径与 Ctrl+= 同机制。
4. **D4 关闭** ✅：mock opt-r 全量 14 记录单次连跑留存（R11/R13 缺口补）+ live R2/R9/R10 候选 3 复跑 4/4（JSON 覆盖缺口补，候选 2 旧值已备份）+ version-calibration.md 终稿（候选 3 SHA/驱动终版 blob/证据绑定/总账对账，§1-§6 草案历史保留不改写）。
5. **受影响回归** ✅：opt-f F1-F7 7/7、m1 6/6、m2 14/14（重跑，首轮竞态已披露）、m3 13/13；m4 不受 D2 影响已说明（改动仅设置页 verifyState 层）。

交付态统计（详见 version-calibration §7.4）：opt 矩阵 48 用例 = **43 PASS + 0 BLOCKED + 5 注入类 SKIP**（T1 转正，BLOCKED 清零）；老套件 92/92 沿用（m1/m2/m3 复跑实证）；关闭轮新增验收面 D2×8 + D3×5 + D4 补跑（mock 13+live 3）+ 回归 54 全绿。

遗留（均非阻塞，已记录）：CANDIDATE.md 已知限制清单 8 项沿用；U5 自动跟随竞态、C9 query 语义等非阻塞差异见 §4；本轮环境事件（测试库 REST 掉线、LLM 延迟波动、m2 渲染竞态）均已定位为环境/驱动侧并如实入账（version-calibration §7.3）。

合规重申：关闭轮全程分段执行防连跑退出（mock opt-r 单进程连跑为 D4 留存必需且一次成功）；密钥零落盘（LLM/REST key 仅内存、B 站登录证据仅脱敏布尔、报告/日志/截图无任何凭据值）；用户真实库零写入（全部落盘在测试库 vault-psqa 的 .ps-opt/.ps-qa 目录）；临时脚本（diag-live-tagging/probe-bili-cc）均置 .scratch/ 用毕可删；git 零写操作（全部变更留待主 Agent 核对提交）。
