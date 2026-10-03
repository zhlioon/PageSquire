# 老套件正交改造记录（legacy-adaptation）

- 日期：2026-10-03（阶段一 dc8b792 提交后，按主 Agent B2 授权执行）
- 范围：`qa/harness/{m1,m3,m4,fix1,fix4,fix5,fix6}-test.mjs` + `lib.mjs`（新增 helper）
- 不改验证语义/步骤/截图命名；每处改动最小化。**本次只保证 node --check 通过，未运行**（阶段二开发中，运行无意义；验收期冻结后跑）。
- m2/fix2/fix3/debug-\* 未在授权范围，未动（m2 无 REST/任务存储写读；debug-\* 非回归必需）。

## 改动依据

- 端口：测试库 REST 在 27224（用户实例占用 27123/27124，见 env-report §2），统一改经 `L.readRestPort()` 派生。
- 存储：R5（dc8b792）后任务/会话为记录级键 `ps.t.<id>` / `ps.s.<id>` + 数组索引 `ps.tasks` / `ps.sessions`；`ps.taskOrder` 退役。旧 map 直写会触发产品迁移或直接失效，断言读旧 map 也拿不到数据。

## lib.mjs 新增 helper（7 个）

| helper | 作用 |
|---|---|
| `readTasksMap(ctrl)` | 索引 → 批量取 `ps.t.<id>` 汇成 `Record<id,Task>`（兼容读到旧 map 时取键） |
| `readSessionsMap(ctrl)` | 同理 `ps.s.<id>` |
| `writeTaskRecord(ctrl, task)` | 写 `ps.t.<id>` + 并入索引（新 id 尾部追加 = 入队序；与产品 putTaskRecord 语义一致） |
| `writeSessionRecord(ctrl, session)` | 同理 `ps.s.<id>` |
| `seedLegacyStorage(ctrl, sessionsMap, tasksMap, order)` | 种旧格式整表（先清记录键/索引/迁移锁，再写 map + taskOrder），供迁移用例 |
| `clearTaskStorage(ctrl)` | 清全部 `ps.t.*` + `ps.tasks` + `ps.taskOrder` |
| `clearSessionStorage(ctrl)` | 清全部 `ps.s.*` + `ps.sessions` + `ps.activeSessionId` |

注：主 Agent 指定前 5 个；`clearTaskStorage`/`clearSessionStorage` 为改造中多处需要的清空操作（7 处清理点）而增加，避免每处手写枚举。

## 逐文件改动点

### m1-test.mjs（2 处）

| # | 位置 | 改动 | 原因 |
|---|---|---|---|
| 1 | REST 端口表单 fill | `'27123'` → `String(L.readRestPort())` | 指向测试库 |
| 2 | 回读断言 expectFields | `restPort: 27123` → `L.readRestPort()` | 断言值与实际端口一致 |

### m3-test.mjs（7 处）

| # | 位置 | 改动 | 原因 |
|---|---|---|---|
| 1 | conn 定义 | 硬编码 baseUrl 27123 → 新增 `const REST_PORT = L.readRestPort()` 派生 | 指向测试库 |
| 2 | 规则文件 PUT fetch | 27123 → `conn.baseUrl` | 同上 |
| 3 | seed evaluate | 追加 `stored.restPort`/`stored.restApiKey` 注入（参数对象扩展） | 独立跑 m3 时 settings 可能残留/缺失，保证管线写入与磁盘校验同库 |
| 4 | 队列清空 | `remove(['ps.tasks','ps.taskOrder'])` → `L.clearTaskStorage(ctrl)` | 记录级键清理 |
| 5 | waitStatus 轮询 | 读 `ps.tasks` map → `L.readTasksMap(ctrl)` | 新格式读取 |
| 6 | 种子任务 | map+taskOrder set → 写 `ps.t.<id>` + 索引尾部追加 | 新格式写入（含 offscreen.kick 不变） |
| 7 | confirm 前取任务 & 超时 dump | map[id] → `get('ps.t.'+id)` / 索引汇总 | 新格式读取 |

### m4-test.mjs（8 处）

| # | 位置 | 改动 | 原因 |
|---|---|---|---|
| 1 | 环境准备 restPort | `= 27123` → 参数 `REST_PORT` | 指向测试库 |
| 2 | 环境准备 | 追加 `stored.restApiKey = REST_KEY` | 同 m3 #3（独立跑同库） |
| 3 | 环境清理 | `remove([ps.sessions,ps.activeSessionId,ps.tasks,ps.taskOrder])` → `clearSessionStorage` + `clearTaskStorage` | 记录级键清理（语义等价，含 activeSessionId） |
| 4 | 规则文件 PUT fetch | 27123 → REST_PORT | 同上 |
| 5 | 恢复 restPort（坏端口探测后） | `= 27123` → 参数 `REST_PORT` | 同上 |
| 6 | options 表单恢复端口 | `fill('27123')` → `fill(String(REST_PORT))` | 同上（`fill('29999')` 坏端口探测保持不变） |
| 7 | 30 天清理旧会话种子与迁移后读取 | 写 `ps.sessions` map → `ps.s.<id>`+索引；读 map → `readSessionsMap` | 新格式读写。附带修正：原 evaluate 只返回 `{id,title}`，`recentKept` 里 `s.messages?.length` 恒 undefined；现返回完整记录使原断言意图成立（断言表达式未改） |
| 8 | 归档种子任务与轮询 | map+taskOrder → 记录键+索引（返回 id）；轮询按 `ps.t.<id>` 精确读 | 新格式读写（轮询原为按 title 全表扫描，改为按 id 精确读，语义等价且更快） |

### fix1-test.mjs（2 处）

| # | 位置 | 改动 | 原因 |
|---|---|---|---|
| 1 | bili 入队后 taskCount | 读 map → `Object.keys(await L.readTasksMap(ctrl)).length` | 新格式读取 |
| 2 | 清理测试任务 | `remove(['ps.tasks','ps.taskOrder'])` → `L.clearTaskStorage(ctrl)` | 记录级键清理 |

### fix4-test.mjs（2 处）

| # | 位置 | 改动 | 原因 |
|---|---|---|---|
| 1 | av 任务状态读取 | 读 map → 索引汇总 `ps.t.*`（avTask 判定 `t.aid===1709 ?? list 末位` 保持） | 新格式读取 |
| 2 | 清理 | set `{}`/`[]` → `L.clearTaskStorage(c2)` | 记录级键清理 |

### fix5-test.mjs（2 处）

| # | 位置 | 改动 | 原因 |
|---|---|---|---|
| 1 | 入队任务读取 | map 末位 → 索引末位（`ids[ids.length-1]`，入队序语义不变） | 新格式读取 |
| 2 | 清理 | set `{}`/`[]` → `L.clearTaskStorage(c)` | 记录级键清理 |

### fix6-test.mjs（6 处）

| # | 位置 | 改动 | 原因 |
|---|---|---|---|
| 1 | 干净起点 | `ps.tasks:{}/ps.taskOrder:[]` set → `L.clearTaskStorage`；**并显式种 `restPort/restApiKey`（测试库）** | 记录级键清理；安全关键项——fix6 原依赖运行前残留的 settings（历史上是 27123），确认写入会打向用户真实库；现强制指向测试库（与磁盘校验 L.VAULT 一致） |
| 2 | 种 t1（review） | map+order+ackAt 一次 set → `writeTaskRecord` + `ps.taskAckAt` 单独 set | 新格式写入（ackAt 语义不变） |
| 3 | 确认后读 t1 | map[id] → `get('ps.t.'+id)` | 新格式读取 |
| 4 | 种 t2（放弃流） | map 合并+order push → `writeTaskRecord` | 新格式写入 |
| 5 | 放弃后读 t2 | map[id] → `get('ps.t.'+id)` | 新格式读取 |
| 6 | 清场 | set `{}`/`[]` → `L.clearTaskStorage` | 记录级键清理 |

## 计数汇总

- 授权套件改动点：m1 2 + m3 7 + m4 8 + fix1 2 + fix4 2 + fix5 2 + fix6 6 = **29 处**
- lib.mjs 新增 helper：**7 个**（指定 5 + 清理 2）
- 验证：8 文件 `node --check` 全过；授权范围内 `grep 27123` 零残留；剩余 `'ps.tasks'/'ps.sessions'` 引用均为新格式数组索引读写（读索引/尾部追加 id），无旧 map 写法

## 已知行为差异（非语义变更）

1. m4 #7：旧会话种子现在以新格式落库（原 map 直写会触发产品迁移路径，语义漂移）；`recentKept` 的 messages 条件从恒 false 变为真实可满足——若因此暴露清理回归问题属真实缺陷而非误报。
2. m4 #8：归档轮询从全表 title 扫描改为按种子 id 精确读（更快、不受其它任务干扰）。
3. fix6 #1：每次运行都会重写 restPort/restApiKey 为测试库值（原样保留其余 settings 字段）。

## 运行前提（验收期）

- 测试库就绪：`node opt-vault.mjs && node opt-open-vault.mjs`（REST 27224 起来后老套件写入均落 `.scratch/vault-psqa/11_Generate/.ps-qa/`）
- m3/m4/fix6 首段会自种 restPort/restApiKey；m1 经表单种入；无任何路径再写用户真实库

## 追加：候选 7d974a7 验收期适配（2026-10-03，主 Agent 授权）

阶段三（UI 收纳/设置页重构）落地后，老套件的 4 处 UI 入口适配（语义不变）：

| 文件 | 位置 | 改动 | 原因 |
|---|---|---|---|
| m1-test.mjs | note-dir/tag-rules-path fill 前 | 插入展开 advanced-section（点 summary） | 目录/规则字段移入「高级设置」折叠区，折叠态不可见不可填 |
| m2-test.mjs | 两处 btn-history 点击 | 封装 openMenuAnd：先点 btn-menu 开 ps-menu 再点 btn-history | 历史会话入口收进 ⋯ 菜单 |
| fix2-test.mjs | btn-settings / btn-tasks 点击 | 同上 openMenuAnd 前置 | 设置/任务队列入口收进 ⋯ 菜单 |

其余老套件（m3/m4/fix1/fix3/fix4/fix5/fix6）不使用被收纳入口（popup 页与 header 的 B 站按钮均未变），无需适配；fix3 滚动断言沿用 overscroll-behavior 效果路径未动。

## 追加：m4 预览流语义适配（2026-10-03 验收期，主 Agent 授权范围内）

阶段二 T3 后「存入 Obsidian」默认预览确认流，m4 原「直写等已存入 toast」断言基于 fix6 时代默认。验收期实测 previewBeforeWrite=false 直写在 live 下稳定踩中缺陷#1（打标+写盘一次跑完期间 SW 回收），且该设置已非产品默认。按产品当前默认语义做等价适配：

| 段 | 改动 | 说明 |
|---|---|---|
| 环境准备 | `previewBeforeWrite = true`（显式预览流，产品默认） | 存入段按预览流断言 |
| 段 1 存入 | 等 arch-pending → 任务台 data-kind=chat 确认（含 SW 唤醒兜底）→ **磁盘**校验 frontmatter/source/混排（原断言集不变，证据从 toast 改为落盘文件） | 语义等价增强：原 toast 路径改直接读测试库文件 |
| 段 2 REST 失败 | 坏端口下任务两段式判定：打标阶段 failed（断言错误文案含 REST/Obsidian）或 review 后确认 failed+write-error | 实测走第三形态：**停滞无反馈（缺陷#2）**→ 如实 FAIL 记录并继续段 3-7 |
| 防御 | 段 1/2 前置超时（300s/420s）不再 throw 中断（段 2 已知缺陷#2 记录后继续） | 保证段 3-7（引导/清理/归档/开关/UI）可执行 |
