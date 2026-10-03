# QA 验收冻结候选（第 2 版——缺陷修复后）

- 候选提交（完整 SHA）：`1b24b6c0c758bb13f00c5116e93fb5cd92e46c38`（分支 codex/pagesquire-optimization）
- 相对候选 1（`7d974a7ebdc96421eecae4e8a6a296d3508f705a`）的唯一代码变更：验收必修缺陷 #1/#2 修复（keepalive 四层加固 + SW 直接通知 + 自愈 alarm + popup 端口断开兜底），见提交 1b24b6c 说明
- 构建命令：`npm run build`（候选检出下执行，产物 dist/，20 个文件）
- 关键构建文件 SHA-256（本候选，.scratch/candidate2-dist-hashes.txt 同份存档）：
  - manifest.json `e7779e2d37435a6b5620d55e0d8cfb6c09f2e2acf7ca560463842286847eb23f`
  - background.js `4a8f84ba01d0bf6f2d1948f07f257c3014e904522059c42bdee080bc86ddcbea`
  - content.js `93b25bd3ef25d2438a6c7fd05caa4384cc493d555c9ab9552f46c0f8489157c2`
  - popup.html `f012c684efa6820ac4dc305df546ca7e64524dc0aad5d6c2d9eee01c69657a88`
  - options.html `987d8b9f1d9cd2755df49056a3c221d2d2da006996878767cf2a627e6ea5d192`
  - offscreen.html `2de3a04b6ab2c55e337f35ac7437d282e5f4c146358d09041e1b1832dcd914e6`
- 提交时验证：typecheck ✅ build ✅ rel1 11/11 · rel2 17/17（含 2 条缺陷回归用例）· rel3 11/11（主 Agent 隔离复跑；多套件连跑偶发 Edge profile 占用属已知环境现象，隔离执行稳定）
- 历史候选 1（7d974a7）验收结论：opt 43/48 PASS + 老套件 91/92，2 项必修缺陷已在本候选修复（qa/optimization/acceptance-report.md §3）
- 本候选复测范围（QA）：F3、T4、T5、m4 段 1-2、R2/R9/R10 + 核心端到端（m2/m3 各一轮）；其余用例沿用候选 1 证据（对应被测代码未变）
- 已知限制：
  1. 流式 SSE 中扩展 reload（developerPrivate）可致 Edge 153 进程退出（平台级；正常更新路径不触发；产品有启动复位兜底）
  2. B 站字幕抓取需浏览器登录态（BLOCKED B1，待用户在 QA 浏览器人工扫码后补测 T1）
  3. Markdown 表格不支持单元格内 `\|` 转义
  4. obsidian:// 打开笔记直达依赖设置页正确填写 Vault 名（空则复制路径）
  5. 连接验证状态不检测"仅修改 API Key"的场景
  6. U5 高渲染压力下自动跟随可能暂停（上滚保护核心语义稳定，滚回底部即恢复）
  7. U10 浏览器缩放检查为 CDP deviceScaleFactor 近似（真实 Ctrl+= 缩放列入人工复验）
  8. 多套件单进程连跑偶发 Edge 随机退出（分段执行稳定，既有环境现象）
