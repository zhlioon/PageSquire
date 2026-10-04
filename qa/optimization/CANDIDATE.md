# QA 验收冻结候选（第 3 版——最终裁决关闭轮）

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
- 已知限制沿用候选 2 清单 8 项（qa/optimization/CANDIDATE.md 历史版本见 git 历史）
