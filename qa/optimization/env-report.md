# 环境基线报告（五项优化 · QA 准备阶段）

- 日期：2026-10-03
- 产出者：QA Agent（准备阶段，未测产品功能）
- 用途：记录验收环境基线与证据、发现的风险、老套件回归所需夹具。验收期以候选冻结后的复测为准。

## 1. 环境基线摘要

| 项 | 值 | 证据 |
|---|---|---|
| 系统 Edge | **153.0.4234.48**（与 FINAL_REPORT 的 Chromium 153 一致） | `opt-env-check.mjs` 输出（ctx.browser().version()） |
| 扩展加载 | 正常（含 developerPrivate.reload 强制重载，扩展 id `lnombpkcffoijndfcmjiclkamapleldl`） | 同上 |
| LLM 真实 ping | **HTTP 200，576ms**，模型 `glm-4.5-flash`（.env 配置），max_tokens=8 → finish_reason=length（思考型 8 token 全部用于思考，content 为空属正常） | 本报告 §3 |
| B 站登录态 | **未登录**（document.cookie 无 DedeUserID，QA 专用 profile 干净） | 同上，BLOCKED 见 §6 |
| 用户 Obsidian 实例 | 运行中，占用 **127.0.0.1:27123（HTTP）+ 127.0.0.1:27124（HTTPS 自签）**（netstat 同一 PID） | §4 |
| QA 测试库实例 | 运行中，`vault-psqa` 已打开、插件已信任，REST **127.0.0.1:27224（HTTP）**，鉴权正常 | §5 |
| dist 快照 | 20 文件，聚合哈希 `27e38667869936e04ce4135252a6ecb2`，清单 `.scratch/dist-manifest.txt` | §7 |

## 2. 测试库（任务一交付）

- 位置：`C:\Project\PageSquire\.scratch\vault-psqa\`（目录名即 vault 名）
- 初始化脚本：`qa/harness/opt-vault.mjs`（幂等；`--reset` 全量重建并重新生成 apiKey；`--status` 只读状态；`--port N` 自定义 HTTP 端口，HTTPS=N+1）
- 实例保活脚本：`qa/harness/opt-open-vault.mjs`（幂等：CDP 可连则复用，否则自动拉起实例 → 打开 vault → 点信任 → 验证 REST 200）
- 插件来源：从真实库**只读复制** main.js（3.8MB）/ manifest.json / styles.css；data.json 为测试库独立生成（apiKey=随机 UUID，仅存在于测试库 data.json 与运行时内存）
- 插件配置：`enableInsecureServer=true`，**insecurePort=27224（HTTP，产品用）**，port=27225（HTTPS，未用）

### 与任务书的偏差（端口）：27124 → 27224

任务书原定测试库用 27124，实测不可行：用户实例 data.json 的 `port` 字段即为 **27124**（HTTPS），且 netstat 证实 127.0.0.1:27124 由用户 Obsidian 进程 LISTENING。27123（HTTP）同样被占。故测试库改用 **27224/27225**（实测 27220-27229 空闲）。`lib.mjs` 的 `readRestPort()` 从测试库 data.json 读取，端口单一来源、不会漂移；env `PS_REST_PORT` 可覆盖。

### 与任务书的偏差（实例启动方式）：--config-dir → --user-data-dir + CDP

`--config-dir=psqa` 与位置参数均被本机 Obsidian 1.13.7 的 CLI 开关拦截（"Command line interface is not enabled. Please turn it on in Settings > General > Advanced."，开关默认关闭，进程直接退出，obsidian.log 有 3 次记录）。该开关属于用户全局设置，QA 不擅自修改。解法：

1. 以 Electron 层标准参数 `--user-data-dir=%APPDATA%\psqa` 启动（Chromium 层处理、不经过 Obsidian CLI 检查；独立 user-data-dir 同时绕开 single-instance lock → 与用户实例并存）
2. vault 打开与"信任仓库作者并启用插件"对话框经 `--remote-debugging-port=9223` CDP + playwright 驱动（UIA 对 Electron 渲染内容默认不可见；SendKeys/剪贴板受 UIPI 拒绝，均不可靠；CDP 一次到位且可复跑）
3. 附注：Obsidian 实际安装于 `C:\Software\Obsidian\Obsidian.exe`（任务书给的 `$LOCALAPPDATA/Obsidian/Obsidian.exe` 不存在）；QA 实例跑 1.13.7（与用户实例同版本：psqa 首启时自动加载了更新包 asar）

## 3. LLM 真实 ping（按 testLlm 同款请求体）

- 端点：`POST https://open.bigmodel.cn/api/paas/v4/chat/completions`
- 请求体：`{model, messages:[{role:'user',content:'ping'}], max_tokens:8, stream:false}`（与 `src/lib/llm.ts` testLlm 一致）
- key/model：从 `qa/harness/.env` 读取（PS_LLM_KEY / PS_LLM_MODEL），key 未落任何输出
- 结果：**200 / 576ms / glm-4.5-flash / finish_reason=length / usage total=14**
- 未出现 429，无需按 FINAL_REPORT 惯例换模型；资源包当前可用

## 4. 用户真实库探测（全程只读）

- 真实库插件 data.json 字段结构：`port / insecurePort / enableInsecureServer / apiKey / crypto{cert,privateKey,publicKey}`（值全部脱敏，apiKey 未出现在任何输出）
- 用户实例：HTTP 27123（200 探测通过）+ HTTPS 27124（200 探测通过）双端口监听
- **零写入**：本轮对 C:/Personal_knowledge_base 仅执行了 ls 与 JSON 读取（脚本内），无任何写/删

## 5. 测试库 REST 验证证据（脱敏）

| 检查 | 结果 |
|---|---|
| GET /vault/ 正确 key | **200**，JSON，files=[]（顶层无文件，正常） |
| GET /vault/ 错误 key | **401**（鉴权生效） |
| PUT `11_Generate/.ps-qa/opt-probe.md`（中文正文） | **204**，磁盘落盘内容一致 |
| PUT 已存在同路径 | **500**（与真实库行为一致——产品 uniquePath 策略的前提，行为对齐 ✅） |
| DELETE 同路径（URL 编码） | **404**（该插件版本对编码路径 DELETE 返回 404，文件未删；产品不依赖 DELETE，测试清理走文件系统直接删除，已清理探针文件） |

## 6. BLOCKED 项与最小解锁条件

| # | 项 | 状态 | 最小解锁条件 |
|---|---|---|---|
| B1 | **B 站登录态用例**（矩阵 T 组真实链路：登录 B 站抓字幕） | 未登录（无 DedeUserID） | 在 QA 专用 Edge profile（`qa/tmp/edge-profile`，持久）里人工登录一次 B 站（扫码即可）。后续自动化复跑均复用该 profile，登录态保持。登录前相关用例按 BLOCKED 记录，不得以模拟结果替代（计划 §3.3） |
| B2 | **老套件回归的端口改造授权**（见 §8） | 待主 Agent 决策 | 授权将 m1/m3/m4/fix6 中硬编码 `27123` 批量替换为 `L.readRestPort()`（或 27224）；或授权以适配层运行。未授权前老写入类套件不得运行（否则写向用户真实库） |

非阻塞提醒：OS 级系统通知无法自动截图（平台已知限制，沿用 FINAL_REPORT #7，以队列状态/落盘文件佐证）。

## 7. dist 快照（环境准备期，非候选冻结）

- 构建命令：`npm run build`（开发 Agent 正在改动源码，本次构建仅为让 QA 的 Edge 启动有可用 dist 并记录基线；**验收期将重新冻结并复测**）
- 快照：20 文件，逐文件 SHA256 前 16 位清单见 `.scratch/dist-manifest.txt`，聚合 `27e38667869936e04ce4135252a6ecb2`
- 观察到的进行中开发痕迹：`src/shared/storage.ts` 已出现记录级键（`ps.s.*` / `ps.t.*` 索引+单记录键、`ps.storage.migrating` 迁移标记）——R5 已在源码落地；QA 矩阵已覆盖其并发与迁移用例

## 8. 既有套件审计（任务二，grep VAULT/QA_DIR/27123 全量）

### lib.mjs 改造（已完成）

- `VAULT`：默认 `C:/Project/PageSquire/.scratch/vault-psqa`，env `PS_VAULT` 可覆盖（已验证）
- 新增 `readRestPort()`：从测试库 data.json 的 `insecurePort` 读取（当前 27224），env `PS_REST_PORT` 可覆盖
- `readRestApiKey()`：改从测试库 data.json 读取（不再碰真实库）
- 真实库路径不再出现在 lib.mjs 任何导出中

### 套件逐个审计结论

| 套件 | 磁盘校验路径（改造后） | REST 端口（套件内） | 改造后写入去向 | 判定 |
|---|---|---|---|---|
| m1 | `path.join(VAULT, ...)` → 测试库 ✅ | **硬编码 27123**（表单 fill + 回读断言） | 扩展 SW putNote 会写向**用户真实库** ❌ | 必须改端口后才能跑 |
| m3 | `path.join(VAULT, ...)` ✅ | **硬编码 27123**（harness fetch PUT 规则文件 ×1）；管线端口来自 ps.settings（m1 种下 27123） | 规则文件 PUT 与管线写入均打向真实库 ❌ | 必须改端口 |
| m4 | `path.join(L.VAULT, ...)` ✅ | **硬编码 27123**（fetch 规则文件 + 两处 `stored.restPort = 27123` + 表单 fill） | 同上 ❌ | 必须改端口 |
| fix6 | 读 `path.join(L.VAULT, ...)` ✅（写入走产品 ps.settings 端口，依赖 m1/m4 种下 27123） | 间接 27123 | 确认写入会落真实库 ❌ | 必须改端口（或运行前把 ps.settings.restPort 种为 27224） |
| m2/fix1-5 | 无 REST 写入（纯扩展存储/浮窗/页面） | — | 不落库 ✅ | 可直接跑 |
| debug-\* | 同 m1/m4 模式 | 27123 | 同上 ❌ | 非回归必需，不跑 |

**结论**：lib 层改造后所有磁盘校验已指向测试库；但 m1/m3/m4/fix6 内部硬编码 27123 使 REST 写入仍会打向用户真实实例（27123 正是用户实例端口）。在主 Agent授权改动前，**老套件中的写入类用例一律不得运行**（计划 §4 末条）。最小改动：4 个文件中 `27123` → `L.readRestPort()`（m1 两处、m3 一处、m4 四处；fix6 无硬编码但受 ps.settings 影响，回归前先种 `restPort=27224`）。

### 老套件回归需在测试库预置的夹具（opt-vault.mjs 已全部预置，`--reset` 后自动重建）

| 夹具 | 位置（测试库内） | 消费方 |
|---|---|---|
| 打标规则文件 | `11_Generate/.ps-qa/rules-test.md` | m3/m4（tagRulesPath 设置指向它） |
| 原始字幕归档目录 | `11_Generate/.ps-qa/.ps-raw/` | m4 归档开关用例（archiveRawSubtitle） |
| 笔记目录设置 | `noteDir='11_Generate/.ps-qa/'`（套件自行种入 storage，相对路径在测试库下解析） | m3/m4 管线写入 |

## 9. 风险清单

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | 用户 data.json `port=27124`：若用户重启其 Obsidian，其实例仍占 27123/27124，与测试库无冲突；但**若用户日后把 insecurePort 改成 27224 会撞端口** | 测试库插件绑定失败（REST 不通） | `opt-vault.mjs --port N` 可整体迁端口；readRestPort() 单一来源自动跟随 |
| R2 | Obsidian CLI 开关若被用户开启，`--user-data-dir` 方式依旧有效（不依赖该开关） | 无 | — |
| R3 | psqa 实例随 QA 会话保活；机器重启后需重跑 `opt-open-vault.mjs`（幂等，约 30s 内完成） | 验收日忘记拉起 → REST 不通 | 验收 runbook 第一步即 opt-open-vault.mjs；opt-accept 各分文件启动时先探 27224 |
| R4 | 测试库 apiKey 存于 `.scratch/`（gitignore 需确认）——`git status` 不得出现 .scratch；主 Agent 提交时注意 | key 泄漏风险 | `.scratch/` 在项目内未跟踪；已确认不在 git 索引（本 QA 未执行任何 git 命令，提交边界由主 Agent 把握） |
| R5 | 开发 Agent 与 QA 并行：dist 快照非候选；Edge profile 里的扩展可能被后续构建覆盖 | 版本混淆 | 验收期重新构建 + 记录候选哈希 + getExtId 强制 reload（lib.mjs 已内置）；报告注明被测 dist 哈希 |
| R6 | Local REST API 对已存在文件 PUT 返回 500（与真实库一致）；DELETE 对编码路径 404 | 测试清理 | 沿用产品 uniquePath 语义；清理走文件系统 |
| R7 | B 站匿名环境字幕列表必空（FINAL_REPORT §3），登录态用例 BLOCKED（§6 B1） | 部分真链路用例推迟 | 解锁条件已列；未登录用例不伪造 |

## 10. 可复跑命令（验收日 runbook 起点）

```bash
cd C:/Project/PageSquire/qa/harness
node opt-vault.mjs          # 测试库幂等初始化（已初始化则秒过）
node opt-open-vault.mjs     # 确保 psqa Obsidian 实例 + vault 打开 + 插件信任 + REST 27224 通
node opt-env-check.mjs      # Edge/扩展/B站登录态/REST 四项快检
# （老套件回归需先完成 §6 B2 的端口改造授权）
```
