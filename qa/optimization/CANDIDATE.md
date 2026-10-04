# QA 验收冻结候选（第 3 版——最终裁决关闭轮）

**当前状态：候选 3 验收通过，D1-D4 全部关闭，任务结束。** T1 证据提交 `d72de81`，主 Agent 终裁提交 `3ae0dfd`；以下冻结安排及扫码等待期记录保留为历史，当前结果以本文末尾交付态为准。

- 候选提交（完整 SHA）：`177e85ef2b81ed7d610c32bac4838e815126e90c`（分支 codex/pagesquire-optimization）
- 相对候选 2（`1b24b6c0c758bb13f00c5116e93fb5cd92e46c38`）的变更：
  1. 产品代码（D2 修复，提交 ab6553f）：API Key 验证状态失效修复——verifyState 增 apiKeyFp 指纹、key 单独变更即转待重新验证、失败测试也记录当时配置并清除旧已验证横幅、旧记录兼容；新增 src/lib/fingerprint.ts
  2. 测试驱动与 QA 产物（提交 177e85e）：rel3 新增 3 条 D2 回归用例；opt-login-bili.mjs 登录助手；opt-zoom.mjs 真实缩放驱动（U10R-0..4）；version-calibration.md 草案
- 构建命令：`npm run build`（候选检出下执行，产物 dist/）
- 关键构建文件 SHA-256（.scratch/candidate3-dist-hashes.txt 同份存档）：
  - manifest.json `e7779e2d37435a6b5620d55e0d8cfb6c09f2e2acf7ca560463842286847eb23f`
  - background.js `4a8f84ba01d0bf6f2d1948f07f257c3014e904522059c42bdee080bc86ddcbea`
  - content.js `93b25bd3ef25d2438a6c7fd05caa4384cc493d555c9ab9552f46c0f8489157c2`
  - popup.html `f012c684efa6820ac4dc305df546ca7e64524dc0aad5d6c2d9eee01c69657a88`
  - options.html `43ca8346864597144bc9321579c81a2e128e500826664693f94a9693eedf604b`（D2 修复使其变化，其余五文件与候选 2 一致——与"修复仅在设置页"吻合）
  - offscreen.html `2de3a04b6ab2c55e337f35ac7437d282e5f4c146358d09041e1b1832dcd914e6`
- 冻结时验证：typecheck ✅ build ✅ rel1 11/11 · rel2 17/17 · rel3 14/14（主 Agent 终跑）
- 本候选验收范围（对应 final-decision.md D1-D4）：
  - D2：真实设置页验证 key 单独变更→待重验（修改/保存/刷新/重测四路径）+ rel3 相关回归
  - D3：opt-zoom.mjs 真实 125% 缩放五用例
  - D1：opt-t.mjs --live --only=T1（**前置：用户在 QA 浏览器扫码登录，未登录保持 BLOCKED**）；建议先用 nav API 核对/适配 opt-t.mjs T1 的登录判据（现 document.cookie 判 DedeUserID 可能受 httpOnly 影响）
  - D4：补跑 mock opt-r 全量留存（修复 R11/R13 mock 无独立留存 + opt-r-live-results.json 被覆盖两缺口）；version-calibration.md 终稿（补候选 3 SHA 与驱动终版 blob）
  - 受影响回归：D2 影响面=opt-f 组 + m1 设置页用例 + rel3；核心端到端 m2/m3 各一轮
- 候选 2 的限制清单仅作历史参考：其中 API Key 单独变更问题已由 D2 修复并验收，真实缩放验证缺口已由 D3 补齐；其余记录见历史版本与 acceptance-report.md 候选 3 章节，T1 仍为必需验收阻塞。

## 历史中间状态（2026-10-04，核对至 ace7fcf，已由下方交付态取代）

- **任务未完成**：D2/D3/D4 已关闭，D1/T1 仍 BLOCKED；冻结记录上方的“本候选验收范围”为验收前安排，不代表当前剩余清单。
- 证据核对：opt-d2 为 8/8 PASS，opt-zoom 为 5/5 PASS，opt-r 完整故障注入为 14/14 记录（13 用例）；产品源码自本候选后无变化，现有 dist 六个关键文件 SHA-256 与本记录一致，本次未重复执行浏览器测试。
- T1 驱动已将登录主判据改为 nav API；四轮登录等待窗口结束后仍未取得登录态，等待用户明确准备好再启动登录助手，超时本身不能证明用户是否在电脑前。
- 关闭轮后的登录助手和共享启动库改动已在 version-calibration.md §7.6 单独登记；后续 T1 必须记录实际执行的驱动版本。
- 登录完成后从 qa/harness 执行 `node opt-t.mjs --live --only=T1`，实际通过后再回填结果、检查产物及版本并终裁；出现失败则继续修复与复测，不预填 PASS 或承诺固定完成时间。

## 当前交付态（2026-10-04，T1 通过后）

- 产品候选仍为 `177e85ef2b81ed7d610c32bac4838e815126e90c`；源码与现有 dist 六文件哈希核对一致，分支 `codex/pagesquire-optimization`，未合并 main、未推送、未发布。
- D1/T1 真实链路 PASS：真实字幕 47 条、转写 990 字符、5 标签、确认后自然完成，测试库文件 1321 字符，来源及 T1-EDITED 编辑段保留；证据见 acceptance-report.md C3-5 和 qa/shots/opt-t-live-results.json。
- T1 实际驱动 blob 为 `690a2e81e87295eb643e6d68e1d6caf97db7f32a`，已由证据提交 `d72de81` 留存，测试版本变更见 version-calibration.md §7。
- 终态总账：43 PASS + 0 BLOCKED + 5 注入类 SKIP = 48，跳过真实服务执行的故障场景另有完整注入证据；老套件 92/92，开发回归 rel1 11/11、rel2 17/17、rel3 14/14。
- 本次独立复核只读结果、日志和测试库笔记，未重跑浏览器用例；frontmatter 实际字段为 title、source、source_type、date、tags 共 5 个，关联笔记为空时未生成 links 字段，原文“六字段”为计数笔误。
