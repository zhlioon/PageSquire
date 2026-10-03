# QA 验收冻结候选

- 候选提交（完整 SHA）：`7d974a7ebdc96421eecae4e8a6a296d3508f705a`（分支 codex/pagesquire-optimization）
- 冻结时间：2026-10-03（提交 7d974a7 说明见 git log）
- 构建命令：`npm run build`（在候选提交检出下执行，产物 dist/，20 个文件）
- 关键构建文件 SHA-256：见 .scratch/candidate-dist-hashes.txt（manifest/background/content/popup/options/offscreen）
- 提交时验证：typecheck ✅ build ✅ rel1 11/11 · rel2 15/15 · rel3 11/11（主 Agent 独立复跑）
- 验收期间禁止修改候选产品代码；任何代码变更 → 新候选 → 受影响用例+核心端到端复测
- 已知限制：①流式 SSE 中扩展 reload（developerPrivate）致 Edge 153 进程退出（平台级，产品有启动复位兜底）②B 站字幕抓取需登录态（BLOCKED B1，需用户人工扫码）③表格不支持单元格内 \| 转义④obsidian:// 直达依赖正确 Vault 名⑤验证状态不检测仅改 API Key 的场景
