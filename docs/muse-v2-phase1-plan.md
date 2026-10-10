# PageSquire v2 对话化改造 · Phase 1 实施计划

> 分支 `codex/muse-chat-v2`（起点 44dc4a4）。批准后按 Agent Team 模式执行：
> 主 Agent（协调/裁决/审查）→ 开发 Agent（实现）→ QA Agent（只测不改码，独立上下文）。
> Phase 1 = 1a + 1b 全部完成、自动化 QA 全绿后交付真人测试（附 5 分钟冒烟清单，不阻塞 Phase 2）。

## 完成后的产品形态

- 浮窗 = 纯对话 + 顶部 Tab（对话 / 任务(徽标) / 历史）；所有操作走对话指令，按钮全删。
- 任务卡片在对话流中呈现：进度 → 就绪（点击开画布）→ 定格；含审计轨迹与运行中停止。
- 卡片 = 预览/编辑画布（无任何确认按钮）；写入与放弃由对话指令触发。
- 文案全部结果语言（"笔记已记好""已存入 Obsidian"），manifest/README 定位语重写。

## 1a 意图层与任务卡片（新旧并存，旧按钮暂留）

### A. 意图层

**快速通道（content 侧，发送前同步判定，零模型延迟）**
- 转笔记：命中"转成笔记 / 转笔记 / 把这个视频转成笔记 / 总结这个视频(成笔记)"类固定说法 → 直接入队。
- 归档上一条：命中"(存|保存|归档).*(Obsidian|库里|笔记)"。
- 引入字幕：命中"(引入|加载|拉取).{0,4}字幕"。
- 命中即：执行动作 + AI 回执（结果语言），不进入聊天流。

**模型通道（SW 侧，chat.start 的流式请求携带 tools）**
- 工具定义（首批三个）：
  - `convert_video_to_note`（参数：无——绑定当前标签页视频）
  - `archive_last_reply`（参数：无——绑定会话内最近一条 AI 回复）
  - `import_subtitle`（参数：无——绑定当前 B 站页）
- 流式解析：文字增量照常转发；若增量是 tool_calls → 累积完整后执行工具 + 回执落会话。
- 兜底：若 glm-5.3-flash「流式+tools」实测异常，回退两段式（先非流式意图预判、再流式答）——QA 阶段定夺。
- 已实测（2026-10-10，coding 端点）：非流式 tools 判定正确、闲聊不误触。

**对话触发写入/放弃（画布协作的前置）**
- 就绪任务存在时，"存进去 / 可以了 / 写入吧" → 写入最近就绪任务（writeReviewedNote）+ 回执"已存入 11_Generate/xxx.md" + 卡片定格；"不要了 / 放弃" → 取消。

### B. 任务卡片

- 数据：`Task.steps: Array<{at:number, event:string, detail?:string}>`，管线各状态转移点追加（入队/字幕条数/转写字数/打标结果/写入路径）；记录级写已有，无新存储机制。
- 渲染（content App，消息流末尾、面板级非会话消息）：运行中（阶段/进度条/**停止**按钮/轨迹「▾」展开含"计划"行）→ 就绪（高亮入口卡）→ 定格（已存入/已放弃/已停止）。
- 画布 = 现审阅编辑器改造：正文编辑+预览切换、标签、双链；**删除确认/放弃按钮**，顶部提示"编辑后回到对话，说'存进去'即可写入"。
- 生命周期：切会话/关面板即消失（任务 Tab 持久可见）；收起期间就绪 = 悬浮球提醒点 + 系统通知（沿用）。
- 停止：新消息 `task.stopRunning` → SW 以 AbortController 中止在途 LLM 请求 → 状态 cancelled（保留 partialBody）。

### C. 1a QA

- 新套件 `intent-layer-test`：mock LLM 验证快速通道命中/不命中、流式 tools 解析、工具执行→入队→卡片→停止→就绪→对话"存进去"→测试库真实落盘（REST 前置由主 Agent 准备）。
- 回归六套件应全绿（旧 UI 未动）。
- 真实 key 冒烟：流式+tools 兼容性、真实工具调用（key 入 qa/harness/.env，gitignored）。

## 1b Tab 壳与旧入口移除

### A. UI 重构

- 顶栏 = logo + Tab（对话/任务(徽标)/历史）+ 新对话 + 收起；删除：header 转笔记按钮、session-bar、快捷指令行、引入字幕按钮、引用按钮。
- 会话标题：不再常驻对话页，在「历史」Tab 呈现（对话身份不丢，只是搬家）。
- 引用管理（C3 价值保留）：入口收进输入框左侧「＋」弹出层（页面总结 / 引用管理 / 自定义指令）。
- 「任务」Tab = 任务列表三态 + 运行/就绪徽标 +「全屏打开」（popup.html 标签页）。
- 「历史」Tab = 现历史抽屉平移。
- popup 任务台保留（B 站页工具栏图标行为不变）：转笔记按钮删除，队列/重试/深链仍在。
- 快捷键全部保留（toggle-squire / summon-new-chat / bili-convert / open-tasks）。
- 系统通知文案、README、manifest description、设置页文案：结果语言 + 新定位语（"浏览器中的 AI 助手：答疑，把有价值的内容落入你的 Obsidian，并参考你过往笔记的记录方式做好归档与双链"）。

### B. 1b QA

- 适配受影响套件（flash / scroll-memory / msg-edit / subtitle-chat / popup-qa 的 UI 断言大面积更新）+ 新增 tab-shell-test；emoji-smoke 等照跑。
- 全绿后整体提交；任何回退以 1a 提交为基线。

## 执行与交付

| 步骤 | 产物 | 提交 |
|---|---|---|
| 1a | 意图层+卡片+轨迹+停止 | `feat(v2): intent layer & task cards` |
| 1b | Tab 壳+入口移除+文案 | `feat(v2): tab shell, remove legacy entries` |

每步：Dev Agent 实现 → 主 Agent 审查 → QA Agent 跑套件 → 主 Agent 裁决 → 修复循环 → typecheck+build+QA 全绿才提交。

## 风险与兜底

- glm 流式+tools 兼容未知 → QA 先验，异常回退两段式（见 1a.A）。
- 回归套件大面积适配 → 1b 独立提交，可整体回退至 1a。
- 平台坑沿用既有经验：套件分段跑、bringToFront、SW idle 唤醒等。
