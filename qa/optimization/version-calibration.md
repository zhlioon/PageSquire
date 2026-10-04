# 测试版本与统计校准（D4 关闭交付物）

> **状态：草案（2026-10-04）**——产品候选当前仍为 `1b24b6c0c758bb13f00c5116e93fb5cd92e46c38`（候选 2）。**候选 3 冻结后须回填终稿**：更新候选 3 SHA、将本轮新增驱动（opt-login-bili.mjs / opt-zoom.mjs）与新复测结果按本文口径入账，方可关闭 D4。
> 依据：final-decision.md D4 退回意见。本文不改写 acceptance-report.md 历史段落，矛盾以「修订」节呈现。
> 数据来源：git 只读命令（hash-object / ls-tree / show / log）+ qa/optimization 既有日志 + qa/shots 结果 JSON。本轮未执行任何浏览器验收用例（候选 3 未冻结）。

## 1. 版本台账

### 1.1 产品候选与证据提交时间线

| 角色 | 提交 | 说明 |
|---|---|---|
| 候选 1（产品冻结） | `7d974a7ebdc96421eecae4e8a6a296d3508f705a` | 冻结记录 2f35295（CANDIDATE.md v1） |
| 候选 1 验收证据 | `76922b9` | acceptance-report §0-§7 执行 2026-10-03 17:40–21:40 |
| 候选 2（产品冻结，**当前候选**） | `1b24b6c0c758bb13f00c5116e93fb5cd92e46c38` | 缺陷 #1/#2 修复；冻结记录 2209927（CANDIDATE.md v2） |
| 候选 2 复测证据 | `b8acd56` | acceptance-report C2 章节 + 9 份 recheck 日志 |
| 最终裁决（当前 HEAD） | `5bf3e8f` | final-decision.md；其后驱动零变更 |
| 候选 3（D2 修复后冻结） | **待回填** | 冻结后由 QA 做正式验收（第二轮） |

### 1.2 测试驱动 git blob SHA 台账（当前工作区 = HEAD 5bf3e8f + 本轮新增，`git hash-object`）

共 36 个 .mjs + 2 个配置。相对候选 2 复测基线（b8acd56）**零变更**；相对候选 1 验收基线（76922b9）变更 2 个（见 §2）；本轮新增 1 个（opt-login-bili.mjs，登录助手，非断言驱动，不计入验收统计）。

| 驱动（qa/harness/） | blob SHA（当前） | 候选1验收 76922b9 | 候选2复测 b8acd56 | 备注 |
|---|---|---|---|---|
| lib.mjs | `5e91618708c1c88007a4da99252547fcd1402ccb` | 同 | 同 | 全程稳定 |
| server.mjs | `9f7186092575ff11b20a85bb8bd1005b8acd3b41` | 同 | 同 | |
| opt-c.mjs | `46d1245c5d48a3655f0b1535b33a4abb9a250e7a` | 同 | 同 | |
| opt-r.mjs | `fd4df4e17346cc12782e0b61ae55fed422c4ebd0` | 同 | 同 | |
| opt-t.mjs | `e91a697cb6421d670202cdf9d565658232adfaac` | 同 | 同 | |
| opt-u.mjs | `322b6e9eb3608735c210f91d7fb756496e7ba447` | 同 | 同 | U10=CDP 近似（D3 退回原因） |
| opt-env-check.mjs | `ac30cca4bafdfe6e9e2b53000b2b3dc1dd35b5a2` | 同 | 同 | |
| opt-open-vault.mjs | `f8737f38d622b47237d68700c7af9f2ca1d39b7c` | 同 | 同 | |
| opt-vault.mjs | `deb2522d85febd3228308cb84ef61a19a5825b38` | 同 | 同 | |
| **m4-test.mjs** | `fe6951c244268e304524ff0a10a73813d9d2d0b8` | `23b475e…` | **变更** | 候选 2 复测期重构（§2.2） |
| **opt-f.mjs** | `f41dfb33380405fca2629ab1a76433d820aa5ebb` | `37ad423…` | **变更** | 候选 2 复测期改静默观察（§2.2） |
| rel2-test.mjs | `499aabd3f0cacc4b75bf46f5babbb72a6595af6f` | `33aa5bb…` | 同（1b24b6c 起） | 候选 2 提交内 +2 用例 |
| rel3-test.mjs | `6755f1b63b39b6da1c26c645d7eb10e9ce84063e` | `fbbbc4b…` | 同（1b24b6c 起） | |
| rel1-test.mjs | `994e6e547853deb71ce34639325ddc46582c5d6e` | 同 | 同 | |
| m1-test.mjs | `4acce34e56a043ee130520031e10e74738d16b5c` | 同 | 同 | 76922b9 验收期适配 |
| m2-test.mjs | `4795069ff610159a6ca14182898c7ae8044d18c9` | 同 | 同 | 同上 |
| m3-test.mjs | `b3bb67eef8853de3676bfe5a997e6b4f21ab25de` | 同 | 同 | |
| fix1-test.mjs | `8e9dd2b2acc78905992d3870ca1c003c137ba4ed` | 同 | 同 | |
| fix2-test.mjs | `005b4d444d2be9f47498d1944f38a61b6f96b34a` | 同 | 同 | |
| fix3-test.mjs | `784121b2c27903bc701b833cc397e5549d19aab3` | 同 | 同 | |
| fix4-test.mjs | `ae0f284dd167cef4d4ca44d67933bf625bf78cb3` | 同 | 同 | |
| fix5-test.mjs | `92e61de015b0cf472ce1a42e6833d732ca6f65ee` | 同 | 同 | |
| fix6-test.mjs | `b953a3468c524deba9cd161d2642fd63940d00a2` | 同 | 同 | |
| debug-*.mjs（9 个） | 见 .scratch 台账附注* | 同 | 同 | 诊断脚本，非验收驱动 |
| **opt-login-bili.mjs（本轮新增）** | `78c19c9d947b5d7d16645f566ad630b4bac2ab7c` | — | — | D1 前置登录助手（未跟踪；首轮 2026-10-04 运行 15 分钟超时未扫码，证据 opt-login-bili-evidence.json 如实记录 isLogin=false；脚本已加探针页自恢复，幂等待重跑） |
| **opt-zoom.mjs（本轮新增）** | `08added3af768e482a295d624f5dcb22a899ea1a` | — | — | D3 真实缩放驱动（node --check 通过，本轮不实跑；候选 3 冻结后执行） |

\* debug 九件 blob（当前）：boot `0bb3485b…`、extpage `d24a3cd9…`、m1 `2fffebb1…`、m2 `3d98afd7…`、m4 `26797eca…`、port `cb6485dd…`、save `02a5ec58…`、uia `8b275b47…`、uia2 `ebb197fc…`；另有 fix4-diag `495e09b6…`、fix4-orphan-diag `bf9f05af…`、grant-bubble.ps1 `6d592e93…`。

### 1.3 关键校准事实：候选提交驱动 ≠ 验收执行驱动

- **候选 1 冻结点（7d974a7）的驱动是骨架版**（m4 `4fc0ecb` / opt-f `9b7f260` / opt-t `e1dc2fb` / opt-u `5c7ce0b` / rel2 `33aa5bb`）。候选 1 验收执行（17:40–21:40）期间驱动持续强化，与验收证据一同提交于 76922b9（9 个驱动文件 +721/−152：fix2/fix6/m1/m2/m4/opt-c/opt-f/opt-t/opt-u）。
- 因此**候选 1 验收结果的绑定驱动 = 76922b9 树**，而非候选 1 提交树。此事实此前未在任何文档中显式记录，是 D4「版本需校准」的实质内容之一。
- 候选 2 复测（b8acd56）绑定驱动 = b8acd56 树（仅 m4/opt-f 相对 76922b9 变化，见 §2.2）。

## 2. 「候选之后仅证据变更」更正

### 2.1 候选 1（7d974a7）之后、验收提交（76922b9）之前

9 个驱动在验收执行期间变更（UI 入口适配、断言强化），变更内容与执行证据同批提交于 76922b9（acceptance-report §5.6「适配记录见 legacy-adaptation.md」及 §0 执行记录）。验收结果与变更后驱动一致，无追溯断点。

### 2.2 候选 2（1b24b6c）之后、复测提交（b8acd56）——D4 点名的两处

| # | 驱动 | blob 变更 | 变更内容（git show b8acd56 实录） | 对应复测证据 |
|---|---|---|---|---|
| 1 | m4-test.mjs | `23b475e` → `fe6951c`（+35/−4 行） | 段 2 `save-rest-fail-feedback` 恢复链断言重构：等待条件增加 `waiting-rest`；新增期望路径分支——waiting-rest 反馈 → 恢复 restPort → alarm 重臂自动续跑至 review（180s 窗口）→ 任务台确认写入 → done 终态断言；失败文案分支保留 | `candidate2-m4-recheck.log`（`save-rest-fail-feedback — waiting-rest 反馈 ✓ → 端口恢复后 45s 自动续跑至 review → 终态 done=true`；m4 8/8） |
| 2 | opt-f.mjs | `37ad423` → `f41dfb3`（+14/−12 行） | F3 改静默观察：删除「唤醒 SW 的 runtime 消息」步骤，改为 150s 只读 storage 轮询（evaluate 不唤醒 SW），验证 ps-selfheal alarm + 冷启动复位可自主完成（候选 1 此处必须外部唤醒） | `candidate2-f123-recheck.log`（`[F3-recheck] silent observing 150s → status = done — 自主恢复成功（无需外部唤醒）`，PASS F3-archive-after-obsidian）。注：`candidate2-f3-recheck.log` 为同日一次中断的首次尝试（btn-save-note 定位 30s 超时，TEST ERROR 退出），有效证据以 f123 日志为准 |

### 2.3 b8acd56 之后

驱动零变更（5bf3e8f 仅新增裁决与项目记忆文档）。本轮（关闭轮第一轮）新增 opt-login-bili.mjs / opt-zoom.mjs 两个独立驱动，**不触碰任何既有断言驱动**，避免再次产生「候选后驱动漂移」。

## 3. 修订（2026-10-04）：R 组 live SKIP 计数矛盾

**矛盾**：acceptance-report §2 汇总 R 组「13 执行 / 9 PASS / 4 SKIP」，§5.1 明细列出 R5/R6/R8/R11/R13 五个「SKIP（live）」。汇总与明细不一致。

**逐项核对**（optr-live-seg1-4.log 原文）：

| 段 | 记录 | 结果 |
|---|---|---|
| seg1 | R1 / R2-pipeline-reached-review / R2-note-written-live / R3 / R4 | 5/5 PASS |
| seg2 | R7 PASS；R5-timeout-injection、R6-stream-cut-injection、R8-length-flag | 1/4（3 条 SKIP 记录） |
| seg3 | R9 / R10 | 2/2 PASS |
| seg4 | R12 PASS；R11-sw-restart-resume（SKIP-live-timing）、R13-429-backoff | 1/3（2 条 SKIP 记录） |

合计：**14 条记录 = 9 条 PASS 记录 + 5 条 SKIP 记录；用例级 = 13 用例 = 8 PASS + 5 SKIP**（R2 在驱动中固定产生两条子断言记录 `R2-pipeline-reached-review` + `R2-note-written-live/mock`，见 opt-r.mjs 与两份 results JSON）。

**差异原因**：§2 汇总把「9 条 PASS 记录」误作「9 个 PASS 用例」（R2 双记录重复计数），同时把 SKIP 用例数 5 压缩为 4 以凑满 13。§2 备注栏实际列出了全部 5 个 SKIP 名单（R5 超时/R6 断流/R8 length/R13 429、R11 live 时序），与明细一致，仅计数格错误。

**修订后正确口径**：
- R 组 live：**8 PASS + 5 注入类 SKIP**（13 用例）；
- opt 矩阵整体（候选 2 交付态）：**42 PASS + 1 BLOCKED（T1/B1）+ 5 注入类 SKIP = 48 执行**；§1「43/48」与 C2-4「43 PASS + 4 SKIP」均应按此修正为 **42/48（42 PASS + 1 BLOCKED + 5 SKIP）**；
- PASS 率（PASS/执行，SKIP/BLOCKED 不计）= 42/48 = 87.5%（原报告 95.7% 系以 134/140 全组合并口径，含老套件，两者口径不同、均需注明分母定义）。

**附带证据缺口（如实记录，不改变结论）**：
1. `qa/shots/opt-r-live-results.json` 现仅含 4 条（R2×2/R9/R10）——候选 2 复测腿（candidate2-r2r9r10-recheck.log）重跑时 makeRecorder 同名覆盖。live 全量以 seg1-4 日志为准，日志完整在场。
2. mock 侧「13/13 全绿佐证」的结果文件同样被分段覆盖：`opt-r-results.json` 在 e14f267、76922b9、HEAD 三个时点均只含最后一段 5 条（R1/R2×2/R3/R4）。R5/R6/R8 有截图（opt-r5-timeout.png / opt-r6-cut.png / opt-r8-truncated.png），**R11/R13 的 mock PASS 当前无可独立复核的留存文件**，依据为 e14f267 与 76922b9 提交说明及报告 §5.1 描述。
   → 建议候选 3 正式验收时补跑 `node opt-r.mjs`（mock 全量，约 10 分钟）留存完整 results JSON，一并消除该缺口；不补跑则本条作为已知证据限制随终稿披露。

## 4. 矩阵总数映射（54 ↔ 48 ↔ 92）

### 4.1 test-matrix.md 54 用例 ↔ acceptance-report 实际执行 48

结构：54 = R13 + C9 + T9 + U10 + F13；实际 48 = R13 + C9 + T9 + U10 + **F7**。差异全部来自 F 组：F8-F13 按矩阵注记由老套件复用承载（见 4.2）。

| 组 | 矩阵→实际映射 | 说明 |
|---|---|---|
| R 13 | 一一对应 | 无合并/拆分；执行方式与矩阵分类有 3 处口径差（R8 矩阵「注入+真实 LLM」实际 mock 确定性注入；R11 矩阵「真链路」实际 live 时序不可控 SKIP+mock PASS；R13 矩阵「机会性」实际 mock 确定性注入） |
| C 9 | 一一对应 | C1 兼有 live 抽查与 mock 精确断言双证据；C3/C8/C9 为 mock 执行 |
| T 9 | **编号错位 +1 换 1** | 矩阵 T2（草稿恢复）=报告 T3；矩阵 T3（失败重试）=报告 T4；矩阵 T4（chat e2e）=报告 T5；矩阵 T5（35 条）=报告 T6；矩阵 T6（无字幕负面，注明「复用 m3-A」）**未在 opt-t 执行，由老套件 m3 段 A 承载**（m3-test.mjs:55 起，BV1GJ411x7h7）；驱动新增 T2（种子字幕关全部测试页续跑，零页面依赖强证明）对应矩阵 T4/F11 的「关页→后台续跑」维度，矩阵未单独编号。净效果：矩阵 9 ↔ 执行 9 |
| U 10 | 一一对应 | U10 为 CDP 近似（D3 退回，真实缩放由 opt-zoom.mjs 于候选 3 执行） |
| F 13 | F1-F7 opt-f 执行；**F8-F13 六条由老套件承载** | F8→m2；F9→fix2/3/4；F10→fix5；F11→m3；F12→m4；F13→fix1 |

### 4.2 老套件 92/92 来源（候选 2 交付态）

92 = m1 6 + m2 14 + m3 13 + m4 8 + fix1 7 + fix2 9 + fix3 6 + fix4 14 + fix5 6 + fix6 9。候选 1 时点为 91/92（m4 7/8，save-rest-fail-feedback FAIL=缺陷 #2）；候选 2 修复后 m4 8/8（§2.2 表第 1 行证据）。

### 4.3 PASS 的候选绑定（预演与正式分开）

| 绑定 | 用例/套件 | 驱动版本 | 证据 |
|---|---|---|---|
| **候选 2（1b24b6c）直接复测** | F1/F2/F3、T4/T5、R2/R9/R10（live）、m4 8/8、m2 14/14、m3 13/13、rel2 17/17（QA 独立复跑） | b8acd56 树（m4=fe6951c、opt-f=f41dfb3） | candidate2-f123 / t45 / r2r9r10 / m4 / m2 / m3 / rel2-recheck.log |
| **候选 1（7d974a7）执行、候选 2 沿用**（依据：候选 2 唯一变更=SW/后台层，CANDIDATE.md v2） | R1/R3/R4/R7/R12（live）、C1-C9、T2/T3/T7/T8/T9、U1-U10、F4-F7、m1 6/6、fix1-6 全绿、rel1 11/11、rel3 11/11（开发隔离复跑） | 76922b9 树 | acceptance-report §5 各行 + optc/optu/legacy 日志 |
| **历史预演（mock，冻结前）** | opt-c 9/9、opt-r mock 分段 | e14f267 树 | e14f267 提交记录；**不作为验收 PASS 证据**（提交说明明示） |

## 5. 四分类口径定义与逐用例归类

口径定义（本轮起作为 D4 关闭的统一分类标准）：

1. **真实链路**：系统 Edge 加载候选冻结 dist + 真实 LLM API + 测试库真实 REST/真实磁盘落盘（或真浏览器交互不涉服务 mock）。
2. **真实扩展中的故障注入**：真实扩展加载在真浏览器，但 LLM/REST 为本地 mock/故障注入，或经扩展页种子数据/写 storage 构造场景——扩展代码真实参与，服务端不真实或数据构造。
3. **纯模拟**：不加载扩展、无真实浏览器参与的模拟。**本项目 48 用例与老套件 92 用例中为 0 个**（全部驱动均 launchEdge 加载 dist）。
4. **历史预演**：候选冻结前的 mock 预演执行（e14f267），仅作开发佐证，不计验收 PASS。

逐用例归类（48 用例；「候选」列=证据绑定，见 §4.3）：

| 用例 | 四分类 | 执行模式 | 候选 | 证据锚点 |
|---|---|---|---|---|
| R1/R2/R3/R7/R9/R10/R12 | 真实链路 | live | R12:候选2复测；余候选1沿用 | seg 日志 / recheck 日志 |
| R4 | 真实扩展中的注入（storage 并发构造） | live 执行 | 候选1 | seg1 |
| R5/R6/R8/R11/R13 | 真实扩展中的注入 | **live SKIP + mock PASS** | 候选1（mock=e14f267 预演） | §3 证据缺口注记 |
| C1/C2/C4/C5/C6/C7 | 真实链路（C1 兼 mock 精确断言） | live | 候选1 | optc-acceptance / optc-live-C1/C2 |
| C3/C8/C9 | 真实扩展中的注入（mock LLM echo/数据构造） | mock | 候选1 | opt-c-results.json |
| T1 | 真实链路 | **BLOCKED(B1)** | —（候选 3 补测） | D1 |
| T2/T3/T4/T5/T7/T8 | 真实链路 | live | T4/T5:候选2复测；余候选1 | optt-acceptance / t45-recheck |
| T6/T9 | 真实扩展中的注入（种子构造） | live/数据构造 | 候选1 | §5.3 |
| U1-U10 | 真实链路（U6 含 script 注入子步骤；U10 为 CDP 近似→D3 退回） | 真浏览器 | 候选1 | optu-acceptance |
| F1-F7 | 真实链路 | live | F1/F2/F3:候选2复测；F4-F7 候选1 | optf-acceptance / f123-recheck |
| 老套件 92 | 真实链路为主（mock REST 注入子步骤按套件日志标注） | — | 按套件（§4.2/4.3） | 各 acceptance 日志 |

## 6. 候选 3 冻结后的终稿待办

1. 回填候选 3 SHA 与六文件构建哈希；opt-zoom.mjs / opt-login-bili.mjs blob 入账。
2. 按修订口径出正式统计（42 PASS + 1 BLOCKED + 5 SKIP 为候选 2 交付态基线；候选 3 增量另列）。
3. 补跑 mock opt-r 全量留存 results JSON（消除 §3 附带缺口 2），或将其列入披露。
4. D1（T1 真链路）/D2（Key 失效逻辑）/D3（真实 125% 缩放）复测结果并入 §4.3 绑定表后，D4 方可宣告关闭。
