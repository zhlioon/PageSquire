# A3 生产迁移交付报告

状态：候选冻结 `ee52900`（2026-11-18），最终全量验收进行中——本文档随验收结果同步更新。
分支 `codex/a3-production-migration`；迁移基线（源码）= `codex/muse-chat-v2 @ c931c9e`。

## 1. 提交清单

| 提交 | 内容 |
| --- | --- |
| `b522866` | 设计基线入库（A3 原型/规范 103 文件，状态更新为已验收 2026-11-18） |
| `cb9c850` | 隔离构建（PS_DIST，迁移期默认 dist-migration——保护日常运行版 dist） |
| `0044ee4` | LOGO 朱砂双页（工具栏图标重生成+目视核验） |
| `c3fee6b` | 公共设计基础（语义 token/基础样式/共享组件样式/图标组件）+ 迁移矩阵 |
| `13f9064` | 切换与回退方案 |
| `11af7d6` | 设置页 A3 分类导航重排 + 任务中心视觉统一（15 字段落位、全部行为保留） |
| `bbf2fdd` | 浮窗 A3 重排（Tab 移除/来源入输入区/任务与设置进更多/画布=note layer/输入框高度与滚动锁定按验收稿） |
| `404d5e5` | DESIGN.md 生产迁移约定更新 |
| `f2693a6` | 验收第一轮（矩阵 275/298 + 22 套件选择器更新 + 4 新套件） |
| `8101430` | 缺陷修复 D1-D4 + D5 根因 + 套件适配 |
| `ee52900` | 二轮补测（缺陷清零/BLOCKED 解除/SKIP 补测）——**冻结候选** |

回退参考：`.scratch/dist-baseline-20261118/`（迁移前 dist 哈希）；旧版可由 `c931c9e` 用 `PS_DIST=dist npm run build` 逐字节复现（已验证）。

## 2. 设计规范与组件使用

- **规范**：`DESIGN.md`（总纲+生产迁移约定）、`docs/design-system/`（tokens.draft.json 权威值、COMPONENTS/INTERACTIONS、方向探索记录）
- **共享层**（以后加功能的复用入口）：
  - `src/shared/design/tokens.css`——语义变量唯一来源（`:root,:host` 双上下文；浮窗 `?raw` 注入 Shadow DOM，扩展页正常引入；颜色/圆角/阴影原值只允许在此）
  - `src/shared/design/base.css`——元素级公共规则（reset/焦点/无障碍/reduced-motion）
  - `src/shared/design/components.css`——跨界面控件（按钮三态/字段/开关/任务卡/确认弹层/键位按钮），类名沿用 A3 原型
  - `src/shared/ui/Icon.tsx`——24×24 线性图标集 + Logo（朱砂双页）
- **界面专属布局**：`src/content/styles.ts`（浮窗）、`src/options/styles.css`（设置）、`src/popup/styles.css`（任务台）
- 新增功能规则：先入既有容器；新变体先评估 token 覆盖；跨第二界面复用时提升共享层。

## 3. 构建与包

- 构建：`npm run build` → `dist-migration/`（迁移期隔离）；候选包校验：21 文件，清单哈希见 `.scratch/candidate-dist-hashes.txt`（SHA-256 摘要 `1d34c57766a6cf48…`）
- 源码-构建对应：候选 `ee52900` 全量（含验收期间全部修复）
- typecheck 零错误；content.js 单文件 IIFE（`?raw` 样式内联正常）

## 4. 全量验收

- 矩阵：`qa/migration-acceptance.md`（第一轮 275/298 → 二轮缺陷清零+BLOCKED 解除+SKIP 补测；每项含证据路径与复跑命令）
- 第一轮 4 项产品缺陷（D1 滚动记忆/D3 拖拽竞态/D4 窄屏溢出/D5 权限挂起）全部修复并在复现位验证
- 真实集成：真实模型（coding 端点 glm-5.3-flash）流式工具调用端到端、真实剪贴板逐字一致、REST mock 真实落盘断言、真实 B 站 CC 字幕 47 条（subtitle-chat）
- 升级/回退预演：`qa/harness/upgrade-rollback-test.mjs` 9/9（旧版造数据→原地替换 ID 不变→数据全延续→回退可用→dist 哈希恢复）
- 剩余 SKIP（均注明语义归属）：CDP 平台限制（wheel/物理快捷键合成）、1c 前已移除入口的历史断言、m3/rel*/opt*/llm-ladder（对象已移除或 SW 零改动且语义已覆盖）

### 最终全量验收（候选 ee52900 冻结后重跑，全部通过）

- 批1 UI 核心 8 套件 **119/119**（tab-shell 27/session-per-tab 26/intent-layer 19/migration-panel 13/migration-settings 12/v12-narrow 5/scroll-memory 7/pos-memory 10）
- 批2 链路与页面 9 套件全绿（subtitle-preview 17/msg-edit 10/chat-tabclose 5/popup-qa 6/review-panel 13/retry-idle 13/round2-extra 3/upgrade-rollback 9）
- subtitle-chat 6/8：S3/S3b 为新 profile 深夜无头访问 B 站的环境性失败（同构建傍晚 8/8；同语义新增 subtitle-real-test 1/1——真实模型+真实 B 站 47 行/898 字符 6s 完成）
- 真实链路合计 18/18（m2 14 + intent-real-smoke 3 + subtitle-real 1）
- 详见 `qa/migration-acceptance.md` 最终验收章节（含复跑命令与证据路径）

## 5. 数据兼容与切换

- 存储结构零改动（迁移红线）；新增界面偏好均带兼容默认值
- 切换方式（保持扩展身份与数据）：见 `docs/migration-cutover.md`——**必须原地替换 `dist`**（unpacked 扩展 ID 由路径派生；ego lite 加载的正是 `C:\Project\PageSquire\dist`，ID `lnombpkcffoijndfcmjiclkamapleldl`）
- 切换步骤：确认无在途任务 → `PS_DIST=dist npm run build`（先备份当前 dist）→ 用户在 ego lite `edge://extensions` 点「重新加载」→ 真机 5 分钟冒烟
- 回退：`.scratch/dist-backup-pre-migration/` 恢复 + 再次重载；数据不受影响

## 6. 剩余问题与未验证事项

1. **ego lite 真机未验证**：全部测试在系统 Edge（headless）完成；ego lite（用户日常浏览器）从未跑过 QA——切换后的真机冒烟是该浏览器的首次验证（切换流程含 5 分钟冒烟清单）
2. 流式视觉（呼吸点/光标）在真实模型下已过 m2 streaming（增量 11 次）但未做像素级截图比对（低风险：样式与原型同源）
3. CDP 平台限制项（wheel 合成/物理快捷键）无自动化覆盖——由真实浏览器行为与命令注册断言替代
4. 通知路径中的适用操作（通知点击直达画布）沿用 review-panel 套件断言，未做系统通知真机弹窗验证（沿用既有限制）
5. 首次配置向导视觉 A3 化但步骤与守卫逻辑未变；向导端到端在新 profile 冒烟中走过（wizard 步骤条/跳过路径），完整三步向导 UI 交互未单独成套件（向导行为由 m1 前置+fix1 覆盖入口存在性）
