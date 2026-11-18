# A3 迁移矩阵：现有功能 → 新入口 → 验收用例

状态：迁移基准（2026-11-18）。本文档是团队分工契约与验收矩阵的功能基线。
功能事实依据 = 当前代码（c931c9e）；设计依据 = `DESIGN.md` + `docs/design-system/revision-a3.md` + A3 原型。
原型未画出但产品已有的功能，按下表去处安置，**不得删除**。

## 一、浮窗结构重排总览

| 现状（c931c9e） | A3 新形态 | 说明 |
| --- | --- | --- |
| 悬浮球 `.ball`（拖拽/红点/呼吸） | launcher 胶囊（LOGO+「书童」） | 保留拖拽、红点、呼吸动画、位置记忆、点击展开 |
| Tab 组（对话/任务/历史） | **移除 Tab** | 对话=主界面；历史=顶栏标题点击开 layer；任务=更多菜单 layer |
| 顶栏（logo+Tab+新对话+设置+收起） | 一条顶栏：标题（点开历史）+ 新对话 + 更多 + 收起 | 保留顶栏拖动定位；高度 50px 量级 |
| ＋弹出层（快捷指令/自定义指令/引用管理） | ＋按钮保留在输入区工具行（source-trigger 左侧）；「引用管理」入口并入来源 layer | QUICK_COMMANDS、自定义指令管理（增删）原样保留 |
| 引用抽屉（pin/排除/字幕徽标） | 来源 layer：每项并列「查看全文」「复制全文」；页面项保留 pin；字幕项进 transcript 子层 | 排除原因（over-budget/failed）如实展示；Esc 从 transcript 回 sources |
| 字幕预览抽屉 | transcript 子层（逐行时间戳+复制全部+存入 Obsidian） | 三件套行为原样（预览/复制/即时存盘不建任务） |
| 任务 Tab（徽标+行+全屏打开） | tasks layer（更多菜单），更多按钮 has-pending 状态点替代 Tab 徽标 | 「全屏打开」按钮保留（开 popup 标签页） |
| 历史 Tab（倒序+删除） | history layer（最近分组+删除按钮） | continue-chips 与空态最近会话卡共存 |
| 审阅画布 TaskCanvas | note layer（任务卡整卡打开） | 状态分派（running/writing/cancelled→运行视图；review/failed→编辑器；done→结果）原样 |
| 设置按钮 | 更多菜单「设置」 | open.options 消息不变 |
| — | 更多菜单「整理本次对话」 | 仅填入可编辑指令到输入框，不直接执行 |

## 二、交互细节基线（已验收，逐项落实）

1. **输入框**：默认单行 32px；上沿拖拽条（28px 横条 hover 变 40px 朱砂）调高/缩小；双击恢复 32；ArrowUp/Down ±16、Home/End=32/280；上限 min(280, workspace*0.45, workspace-extra-180)；手动高度跨输入/发送/切会话/收起保持；超长内容输入框内滚动（overscroll-behavior:contain）。Enter 发送、Shift+Enter 换行、IME 组合不发（keyCode 229）。
2. **宿主页滚动锁定**（替换现有 wheel 拦截方案为已验收方案）：锁定时保存 html/body 内联样式（含 priority）→ `overflow:hidden` + 有滚动条时 `scrollbar-gutter:stable` + body `position:fixed;top:-y;left:-x;right:0`；解锁恢复内联样式 + `window.scrollTo(x,y)`（scroll-behavior 最后恢复）。wheel/touchmove 在浮窗外 preventDefault（capture、passive:false、Ctrl+滚轮放行）。收起、卸载、异常退出可靠恢复。
3. **消息区滚动**：pinned 只由用户滚动改变（上滚解除/回底 48~65px 恢复）；回底按钮（「最新回答」）仅在未钉底且远离底部时出现；程序滚动豁免；任务卡滚入视野 block:'nearest'。现有 U5b 阅读位置记忆（ScrollMemo+镜像）保留。
4. **消息操作**：用户消息复制+原位编辑（编辑确认弹层含丢弃条数与「不再提醒」；流式中禁编辑；Enter=确认重生成）；AI 回复仅复制（无单条保存按钮）；incomplete 徽标（已停止/截断）、archived 徽标（已归档+打开笔记/任务台待确认）保留。
5. **任务卡**：整卡 task-open 覆盖按钮（absolute inset-0 z-1）；删除右上角 32px（z-2）、停止/重试/查看为同级按钮；状态徽标色（failed=error/draft=warning/success=success）；删除确认弹层（已写入笔记不受影响文案）；运行中删除=先停后删（保留现逻辑）。
6. **Esc 逐层**：confirm 弹层 → transcript/pagefull → 其他 layer → 更多菜单 → 流式停止 → 收起浮窗。（A3 顺序：最内层先关，transcript 先回 sources。）
7. **panelShortcuts 五项**：stopOrCollapse/newChat/copyLastReply/historyDrawer/sourcesPanel；拦截条件（面板内+非 IME+capture）不变；历史快捷键开 history layer。
8. **快捷指令与自定义指令**：＋弹出层形态保留在输入区；指令点击即发送；管理（增删）原样。
9. **视频位置**：仅当可靠取得播放进度时在用户消息下显示「提问于视频 mm:ss」；现有代码无此能力 → 本轮不展示（原型演示滑块不迁移）。
10. **通知/角标**：球红点（运行中呼吸+待确认）与更多按钮状态点共用判定；taskNotifications 默认关。

## 三、设置页与任务中心

1. **设置页**（options，独立页）：左侧分类导航（AI 模型/Obsidian/笔记与归档/对话与通知/快捷键）+ 右侧字段；15 个可见字段全保留（映射见 revision-a3.md 表格）；窄屏分类横向滚动。
2. **分组内容**：AI 模型（baseUrl/key/model+测试+验证状态+数据发送范围）；Obsidian（端口/key+测试+Vault 名+连接准备）；笔记与归档（noteDir/tagRulesPath/previewBeforeWrite/archiveRawSubtitle/transcribePromptOverride 折叠）；对话与通知（sessionPerTab/autoExpand/taskNotifications/sessionRetentionDays）；快捷键（5 浮窗+4 浏览器级+录入/冲突/禁用/恢复默认）。
3. **保留行为**：首次向导 F1（3 步）、未保存脏标记+beforeunload、验证状态持久化+参数变更转待重测、保存时动态权限申请、模型测试可测未保存值、REST 失败自动恢复检测、无效值就地校验定位。
4. **任务中心**（popup 标签页形态）：任务列表（进行中置顶正序/完结倒序封顶 30）、行操作（重试/预览确认/打开笔记/返回来源全状态显示）、编辑器与浮窗共用 useNoteDraft、?task=/?summon= 深链、「页面问答」唤回按钮、chat-cmd-tip。视觉统一到 A3。
5. **llmTimeoutOverrideMs** 不出现在 UI。

## 四、不动区（迁移红线）

- `src/background/*`、`src/lib/*`、`src/shared/storage.ts|types.ts|constants.ts|shortcuts.ts|review-draft.ts|util.ts`、`src/content/stamp.ts`、`src/offscreen/*`、消息协议、存储结构、管线状态机、LLM 链路：**不改**（发现必须改的问题上报主 agent 裁决）。
- 共享设计层 `src/shared/design/*` 与 `src/shared/ui/*` 由主 agent 维护；开发 agent 可提出增补，不直接改。
- 现有 QA 套件断言的业务行为不因 UI 重排消失；选择器由验收 agent 更新。

## 五、验收用例映射（验收 agent 据此扩展为全量矩阵）

每项标 PASS/FAIL/BLOCKED/SKIP；后两者不计通过。

| # | 用例 | 对应功能 |
| --- | --- | --- |
| V1 | 唤出/收起/新对话/历史切换/跨标签接续/刷新恢复（含镜像） | 浮窗骨架 |
| V2 | 滚动锁定与恢复（展开锁/收起复/卸载复/视频全屏） | 交互基线 2 |
| V3 | 输入框高度全行为（拖拽/键盘/双击/窄窗钳制/保持） | 交互基线 1 |
| V4 | 页面/选区/字幕提问、来源层查看全文+复制全文、pin、排除原因 | 来源机制 |
| V5 | 真实流式回答、停止、错误、重试、编辑重生成（含确认弹层） | 消息操作 |
| V6 | 多轮整理对话→草稿→编辑自动保存→明确存入→失败重试保留修改 | 笔记流程 |
| V7 | 视频转笔记任务全状态+整卡操作+关页后台+删除后笔记仍在 | 任务 |
| V8 | 设置 15 字段+向导+权限+连接测试+验证过期+未保存提示+快捷键录入 | 设置 |
| V9 | 旧数据加载、新旧切换、扩展重载、SW 恢复、重复注入 | 数据兼容 |
| V10 | 真实剪贴板、实际快捷键、通知中适用操作 | 系统集成 |
| V11 | 键盘隔离（Shadow DOM）、Esc 逐层、焦点管理 | 平台 |
| V12 | 窄窗口/长消息/长标题/减少动效 | 自适应 |

## 六、分工与文件归属

| 角色 | 文件域 |
| --- | --- |
| 主 agent | `src/shared/design/*`、`src/shared/ui/*`、`tools/gen-icons.mjs`、集成/Git/发布 |
| 问答界面 agent | `src/content/App.tsx`、`src/content/styles.ts`、`src/content/ui-layout.ts`、`src/content/index.tsx` |
| 设置任务 agent | `src/options/*`、`src/popup/*`、`options.html`、`popup.html` |
| 验收 agent | `qa/harness/*`（新套件+旧套件选择器更新）、验收矩阵 |

Git：主 agent 统一提交；开发 agent 完成后报告改动清单与自测结果，由主 agent 审查后提交（或开发 agent 在获准后自行提交到各自域）。
