# PageSquire 项目记忆

## 五项优化当前状态（2026-10-04 · 最终裁决通过）

- 分支：`codex/pagesquire-optimization`；被测产品候选 3：`177e85ef2b81ed7d610c32bac4838e815126e90c`（验收全程零产品代码变更）；终裁提交 `3ae0dfd`。
- 状态：**最终裁决通过，任务结束；尚未合并 main 或发布。**
- 验收终态：opt 矩阵 48 = 43 PASS + 0 BLOCKED + 5 注入 SKIP（mock 13 用例+14 记录佐证）；老套件 92/92；开发回归 rel1 11/11 · rel2 17/17 · rel3 14/17→14/14；关闭轮新增 D2×8 / D3×5 / D4 补跑与台账 / T1 真链路全绿。
- 关键证据索引：[最终裁决](../qa/optimization/final-decision.md)（含独立核对表）· [验收报告](../qa/optimization/acceptance-report.md)（候选 1/2/3 三轮章节）· [版本校准](../qa/optimization/version-calibration.md)（§7 终稿：驱动 blob 台账/总账对账）· [候选记录](../qa/optimization/CANDIDATE.md) v3（dist 六文件 SHA-256）。
- T1 真链路（B 站登录态）已于 2026-10-04 实测通过：真实 CC 字幕→关页续跑→真实转写打标→编辑确认→测试库落盘（笔记磁盘核验）；QA 浏览器登录态保留于 `qa/tmp/edge-profile`（持久）。
- 交付态已知限制 6 项见最终裁决文档（流式中 reload 平台级崩溃/表格 \|/obsidian:// 依赖 vault 名/高渲染压力自动跟随暂停/连跑偶退分段稳/登录态与 REST 在线为运行条件）。
- 后续若继续开发：新变更需新候选+受影响复测+核心端到端回归（流程见 [主控计划](optimization-plan.md) §3）。
- 保持用户真实知识库只读；所有测试写入仅面向项目内专用测试库 `.scratch/vault-psqa`（REST 27224）；凭据不进入文档、日志或 Git。
