# PageSquire 统一笔记卡片 R2 独立 QA 验收报告

- **验收日期**：2026-12-01
- **被测构建**：`dist-migration/`
- **测试结论**：**全绿（20 个测试套件，318/318 项断言全部通过，0 缺陷）**
- **环境安全**：全部浏览器测试使用无头 Edge + 独立临时 `PS_QA_PROFILE`；Obsidian REST 全部走随机端口本地 mock + `.scratch/` 隔离目录，未触碰用户浏览器与真实知识库（`127.0.0.1:27123`）。
- **边界遵守**：仅修改 `qa/` 目录内测试脚本与报告产物，未修改任何 `src/**`、`public/**`、`package.json`、`DESIGN.md`，未执行 git commit/push。

---

## 一、白盒单元测试覆盖矩阵（`qa/harness/note-card-unit-test.mjs`）

产物 JSON：`C:\Project\PageSquire\qa\shots\note-card-unit-results.json`

| 被测模块 / 函数 | 源文件 | 用例数 | 通过 | 失败 | 覆盖分支要点 |
|---|---|---:|---:|---:|---|
| `normalizeNoteTags` | `src/lib/pipeline.ts` | 9 | 9 | 0 | 数组/中英文逗号顿号换行拆分、前导 `#`/`###` 清理、空白过滤、保序去重、20 项上限截断、`null`/`undefined`/数字/混合数组容错 |
| `findDefaultNoteCard` | `src/lib/sessions.ts` | 7 | 7 | 0 | 空数组、无 `note` 消息、单卡、多卡按 `ts` 取最新、`savedAt` 优先于后卡 `ts`、`editedAt` 优先于 `savedAt` 与后卡 `ts`、同分值取后者 |
| `translateRestError` | `src/lib/localRest.ts` | 9 | 9 | 0 | `TypeError('Failed to fetch')`、`AbortError`、`ECONNREFUSED`、`HTTP 401`、普通 `HTTP 500` 透传、非 Error 包装；定量断言网络/401 分支 100% 含「笔记内容已保留，可重试」、「草稿」出现 0 次、`Failed to fetch` 出现 0 次 |
| `stripDuplicateH1` | `src/lib/pipeline.ts` | 8 | 8 | 0 | 完全一致、全半角标点与大小写归一化、长度 ≥8 双向前缀、短标题 <8 字不误剥、前导空行后首行 H1、非 H1（`##`）不剥、仅剥一次 |
| `composeNote` | `src/lib/pipeline.ts` | 4 | 4 | 0 | 完整元信息 YAML frontmatter + 唯一 H1、空 `tags` 不输出 `tags:`、`sourceType='bilibili'`、`title`/`tags` 含引号/换行/超长截断安全转义（限长 40） |
| `buildLlmMessages` | `src/background/chat.ts` | 5 | 5 | 0 | 无卡片会话不追加清单块；多卡会话含全部序号/字数/状态/默认目标标识、含 `元信息：来源=…｜类型=…｜日期=…｜标签=…` 摘要行与全文；卡片消息 `content===""` 不作为空助手消息误入历史 |
| **合计** | — | **42** | **42** | **0** | **100% 通过** |

---

## 二、新功能 E2E 与样式定量核验（`qa/harness/note-card-e2e-test.mjs`）

总计 **27/27 PASS**（含原有 N1–N11 及本轮新增 R12–R16），控制台错误 0，页面错误 0。

### 2.1 本轮 4 项核心改动定量实测数据

| 验收项 | 用例 ID | 实测结果 | 判定 |
|---|---|---|---|
| 元信息展示与 6 字段编辑 + YAML 落盘 | `R12-meta-edit-save-yaml` | 预览 4 项元信息齐全；编辑态题头徽标=`"编辑笔记"` 且 `.note-card-title` 数量=`0`；改 6 字段保存后预览刷新 `B站视频`、`2026-12-01 23:45`、去重后 3 个 `.tag`（`["AI","工具","效率"]`）；F5 持久化保留；落盘 `.md` YAML 含精确 `title`/`source`/`source_type: bilibili`/`date: "2026-12-01 23:45"`/`tags:` | PASS |
| 仅改元信息的 dirty 取消校验 | `R13-meta-only-dirty-cancel` | 仅改标签后点取消 → toast=`"已放弃未保存的修改"`，原标签 `"初始标签"` 不变 | PASS |
| 同源页自然语言修改继承手改元信息 | `R14-nl-edit-inherits-meta` | mock LLM 抓包 `system` 含最新 `元信息：` 行；返回不带元信息参数的 `present_note_draft` 后，新卡片完整继承 `sourceUrl`/`sourceType: "bilibili"`/`date: "2026-12-01 23:45"`/`tags: ["AI","工具","效率"]` | PASS |
| 草稿旧文案清零（卡片/离线报错/设置页） | `N1`、`N8a`、`N8a2`、`R15` | 未存入状态行=`"未存入"`；离线报错（卡片内 + 快速通道）均含 `"笔记内容已保留，可重试"`、`"已保留"` 出现次数=`1`、`"草稿"` 出现次数=`0`、`Failed to fetch` 出现次数=`0`；设置页含 `"提醒笔记就绪、写入完成或失败"` 且不含 `"草稿"` 与 `"等待连接"` | PASS |
| `DESIGN.md` 样式定量核验（Shadow DOM） | `R15-design-styles-and-notify-copy` | `.note-card-status.is-draft` `color`=`rgb(128, 90, 22)`；`.note-card-status.is-saved` `color`=`rgb(33, 99, 75)`；`.note-card-badge` 含 `.tag` 类且 `color=rgb(141, 107, 92)`、`backgroundColor=rgb(247, 240, 233)` 与共享 `.tag` 完全一致；`.note-card-actions svg` 实测 `16×16px` | PASS |
| **更正注记（R3，2026-12-02）**：上一行「`.note-card-actions svg` 实测 `16×16px`」的「偏差」系 R2 误判——该改动之前实际渲染一直是全局 `18×18px`，R2 把 16px 当作实测值记录并判为「14px→16px 修复」是错误结论。该局部覆盖规则已于 R3 撤回（删除 `.note-card-actions svg` 覆盖与 `size={16}`），恢复规范默认 18×18px，R3 实测 18×18 且注入样式文本已不含该规则（见 `qa/UNIFIED_NOTE_CARD_R3_QA_REPORT.md` 2.1 / R15 条目）。原文保留不改。 | | | |
| 390×844 窄视口（含超长 URL + 多标签） | `N11-narrow-viewport-card-layout` | 预览态 `scrollDiff=0`、`viewportOverflow=-31`；编辑态 `scrollDiff=0`、`viewportOverflow=-31` | PASS |
| 多余卡片修复专项（核心） | `R16-no-redundant-task-card` | `review` 落卡后聊天流 `note-card=1`、`task-card=0`；收起态悬浮球红点 `ball-dot=true`；「更多 → 笔记与任务」列表内 `task-card` 存在且点击跳转高亮 `is-highlighted=true`；构造 `failed` 任务在聊天流出现失败卡（含 `btn-card-retry`），转为 `review` 后自动从聊天流消失 | PASS |

### 2.2 截图产物路径

- `C:\Project\PageSquire\qa\shots\note-card-01-generated.png`
- `C:\Project\PageSquire\qa\shots\note-card-08-obsidian-offline-error.png`
- `C:\Project\PageSquire\qa\shots\note-card-09c-legacy-archived.png`
- `C:\Project\PageSquire\qa\shots\note-card-11-narrow-preview.png`
- `C:\Project\PageSquire\qa\shots\note-card-11b-narrow-edit.png`

---

## 三、既有测试脚本适配清单

| 脚本文件 | 适配内容 | 原因 |
|---|---|---|
| `qa/harness/note-card-e2e-test.mjs` | 更新 N1/N8 文案断言；增强 N11 窄视口卡片元信息与 `scrollDiff === 0` 严格断言；新增 R12–R16 | 对齐本轮 4 项改动与定量验收要求 |
| `qa/harness/retry-idle-test.mjs` | 更新 T7b 离线报错文案断言（`草稿已保留` → `笔记内容已保留，可重试` 且不含 `草稿`） | 清理「草稿」旧文案 |
| `qa/harness/tab-shell-test.mjs` | TS2a2 改为断言聊天流 `readyCard === 0`；TS16 播种任务状态由 `review` 改为 `failed` | 聊天流不再渲染 `review` 态 `task-card`，仅渲染 `failed`/`cancelled` |
| `qa/harness/deepseek-route-regression-test.mjs` | mock `../lib/pipeline` 补齐 `normalizeNoteTags` 导出 | `src/background/chat.ts` 本轮新增导入 `normalizeNoteTags` |

---

## 四、全量回归总表（分段执行）

| 批次 | 测试套件 | 通过 / 总数 | 状态 |
|---|---|---:|---|
| 白盒单元 | `qa/harness/note-card-unit-test.mjs` | 42 / 42 | PASS |
| 新功能 E2E | `qa/harness/note-card-e2e-test.mjs` | 27 / 27 | PASS |
| 回归批 1 | `qa/harness/retry-idle-test.mjs` | 13 / 13 | PASS |
| 回归批 1 | `qa/harness/migration-settings-test.mjs` | 12 / 12 | PASS |
| 回归批 1 | `qa/harness/migration-panel-test.mjs`（含保护 `btn-summarize` 已移除） | 12 / 12 | PASS |
| 回归批 1 | `qa/harness/popup-qa-test.mjs` | 6 / 6 | PASS |
| 回归批 2 | `qa/harness/tab-shell-test.mjs` | 25 / 25 | PASS |
| 回归批 2 | `qa/harness/intent-layer-test.mjs` | 19 / 19 | PASS |
| 回归批 3 | `qa/harness/v12-narrow-test.mjs` | 5 / 5 | PASS |
| 回归批 3 | `qa/harness/composer-autosize-qa-probe.mjs` | 17 / 17 | PASS |
| 回归批 3 | `qa/harness/ball-news-test.mjs` | 12 / 12 | PASS |
| 回归批 3 | `qa/harness/pos-memory-test.mjs` | 10 / 10 | PASS |
| 回归批 3 | `qa/harness/scroll-follow-test.mjs` | 34 / 34 | PASS |
| 回归批 4 | `qa/harness/session-switch-stream-test.mjs` | 13 / 13 | PASS |
| 回归批 4 | `qa/harness/chat-tabclose-test.mjs` | 5 / 5 | PASS |
| 回归批 4 | `qa/harness/msg-edit-test.mjs` | 10 / 10 | PASS |
| 回归批 5 | `qa/harness/deepseek-route-regression-test.mjs` | 9 / 9 | PASS |
| 回归批 5 | `qa/harness/subtitle-guard-test.mjs` | 22 / 22 | PASS |
| 回归批 5 | `qa/harness/subtitle-preview-test.mjs` | 17 / 17 | PASS |
| 回归批 5 | `qa/harness/tool-status-test.mjs` | 8 / 8 | PASS |
| **总计** | **20 个套件** | **318 / 318** | **全绿** |

---

## 五、缺陷列表与未验证项

- **发现缺陷**：**0 项**。
- **未验证项说明**：
  1. `qa/harness/llm-protocol-test.mjs` 依赖预先手动打包到 `.scratch/llm-protocol-test.mjs` 的临时产物，本轮未运行；协议与路由核心回归已由 `deepseek-route-regression-test.mjs`（9/9）与 `note-card-e2e-test.mjs`（真实 `glm-5.3-flash` + mock）覆盖。
  2. 本轮未触碰用户真实 Obsidian 知识库（`127.0.0.1:27123`），全部写入与 YAML frontmatter 校验均在独立隔离 mock vault（`.scratch/vault-psqa-notecard`）中完成。
