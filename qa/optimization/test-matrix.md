# 五项优化 · QA 测试矩阵（验收期执行）

> 依据：`docs/optimization-plan.md` §1（R1-R6/C1-C4/T1-T4/U1-U6/F1-F5）与 §2（五组验收最低要求）。
> 环境基线与 BLOCKED 项见 `qa/optimization/env-report.md`。
> 约定：**真链路** = 系统 Edge 加载候选冻结 dist + 真实 LLM（glm-4.5-flash，key 走 .env）+ 真实 Obsidian Local REST（测试库 vault-psqa:27224）；**注入** = 故障注入或数据构造（方法与真实结果分别记录，不得以注入结果冒充真链路）。
> testid 以候选冻结版为准（下表基于当前源码 testid 摸底：`ps-panel/ps-ball/ps-toast/ps-drawer/btn-send/btn-stop/btn-bili-convert/btn-review/btn-confirm-write/btn-discard/review-editor/review-body/review-tags/review-links/task-row/btn-retry/...`；设置页 `llm-base-url/llm-api-key/llm-model/rest-port/rest-api-key/note-dir/tag-rules-path/retention-days/auto-expand/archive-raw/preview-before-write/transcribe-prompt/btn-save/btn-test/btn-llm-test`）。

## 0. 公共前置（所有用例）

1. `cd qa/harness && node opt-vault.mjs && node opt-open-vault.mjs`（测试库 + 独立 Obsidian 实例 + REST 27224 就绪）
2. `node server.mjs`（测试页 http://127.0.0.1:8787/{a,b,tall}.html 后台服务，spawn 方式，参考 fix6）
3. `npm run build`（候选冻结后；记录 dist 哈希进报告）
4. 产品设置基线（种入 storage）：`llmBaseUrl=https://open.bigmodel.cn/api/paas/v4`、key/model 走 .env、`restPort=27224`、`restApiKey=测试库key`（L.readRestApiKey()）、`noteDir='11_Generate/.ps-qa/'`、`tagRulesPath='11_Generate/.ps-qa/rules-test.md'`
5. 驱动模式沿用既有套件：浮窗=测试页 getByTestId（m2 模式）；任务台=`chrome-extension://<id>/popup.html` 标签页（fix6 模式）；设置页=options.html（m1 模式）；SW/storage=ctrl 页 evaluate（chrome.runtime.sendMessage / chrome.storage）

---

## 1. 可靠性组（OPT-R*，对应 R1-R6）

| 编号 | 需求 | 前置 | 操作步骤 | 预期 | 证据 | 分类 | 来源 |
|---|---|---|---|---|---|---|---|
| OPT-R1 | R1 | 公共前置 | a.html 呼出浮窗，问"页面里原型机代号是什么"（页面预埋代号，m2 页面复用） | 流式回答正确引用代号；完成态无截断/不完整标记 | 截图 + 消息 JSON（storage 导出） | 真链路 | 改造自 m2-02 |
| OPT-R2 | R4 | OPT-R1 | 种子字幕任务（300 行/20min，m3-B 方式）→ 等待 review → 任务台确认写入 | done；落盘 md 含 frontmatter title/source/tags、正文书面化、双链全部指向测试库真实文件 | 落盘文件 + 磁盘双链校验（bad=[]） | 真链路 | 改造自 m3-B |
| OPT-R3 | R5 | 公共前置 | 两个测试页（a/b.html）各自会话同时发送消息（真 LLM 双流并发） | 两会话消息全部完整落盘，无互相覆盖/丢消息 | storage 导出两会话全文对比 | 真链路（并发） | 新增 |
| OPT-R4 | R5 | 公共前置 | 双 ctrl 页 evaluate 并发写 sessions/tasks（交错窗口：A 读改写与 B 读改写竞态构造，各 20 条交错写） | 记录级键生效：最终 storage 40 条记录无一丢失（对照旧集合读改写会丢一半） | storage 前后快照 JSON | 注入（并发构造） | 新增 |
| OPT-R5 | R1/R2 | 慢服务器（.scratch 下 node 脚本：收请求挂起 25s） | llmBaseUrl 指向慢服务器 → 触发超时路径（设置页测试按钮 20s 超时 / 管线超时） | 明确"生成超时"类文案；若产生部分结果，带**不完整标记**（Task incomplete 标志），不作为成功 | 截图 + Task JSON + 注入方法记录 | 注入 | 新增 |
| OPT-R6 | R1/R3 | SSE 截断代理（本地 node：转发 bigmodel，读 ~200 字节后 destroy 连接） | 浮窗提问走截断代理 | 部分回答保留 + "已中断/不完整"标记；不静默丢、不伪装完成 | 消息 JSON + 注入方法记录 | 注入 | 新增 |
| OPT-R7 | R3 | OPT-R1 | 真实流式回答中途点浮窗"停止"（btn-stop） | 回答停在当前内容 + "已停止/不完整"标记；会话与消息正常落盘 | 截图 + storage 消息态 | 真链路 | 新增 |
| OPT-R8 | R1 | 公共前置 | 真实 LLM 请求但 max_tokens 极小（产品路径选最小可行：转写管线无此参数时用截断代理实现 finish_reason=length） | 截断标志向上传递：UI/Task 呈现"输出被截断"而非完整 | Task/消息 JSON | 注入+真实 LLM | 新增 |
| OPT-R9 | R4 | 任务在 review | 把 ps.settings.restPort 改 29999（不通）→ 任务台确认写入 | `task.confirm` 回 `ok:false`+原因；任务台显示**失败**（不显示成功）；失败可重试 | 消息回包 JSON + 任务台截图 | 注入 | 新增 |
| OPT-R10 | R4/T1 | OPT-R9 | 恢复 restPort=27224 → 任务台编辑正文/标签 → 重试 | 重试沿用**编辑后草稿**（不回退管线原始产物）；最终落盘内容=编辑后 | 落盘文件 diff | 注入→恢复 | 新增 |
| OPT-R11 | R5 | 种子任务 queued（长字幕） | 立即重载扩展（getExtId 的 reload）模拟 SW 重启 | 任务从中间态续跑至 review/done；无重复入队、无状态错乱 | 任务时间线（updatedAt 序列） | 真链路 | 改造自 fix4/m3 |
| OPT-R12 | R5 | 构造旧格式数据（ps.sessions/ps.tasks 为 Record + taskOrder） | 种入旧数据 → 重载扩展触发一次性迁移 | 迁移到记录级键（ps.s.\*/ps.t.\* + 索引）；会话/任务/消息条数与内容零丢失；迁移后读写正常 | 迁移前后 storage 快照对比 | 注入（数据构造） | 新增 |
| OPT-R13 | R2 | 资源包耗尽窗口（机会性） | 若 LLM 真实返回 429 → 观察退避重试 | 0/30/90/180s 退避后成功，或持续耗尽显式失败；文案准确 | SW 日志/任务 attempts | 机会性注入 | 对照 m3 记录 |

## 2. 上下文组（OPT-C*，对应 C1-C4）

| 编号 | 需求 | 前置 | 操作步骤 | 预期 | 证据 | 分类 | 来源 |
|---|---|---|---|---|---|---|---|
| OPT-C1 | C1 | a/b.html 各预埋独有代号 | a.html 问 A 代号 → 切 b.html **连续追问 4 轮**（B 页自身内容）→ 第 5 轮问"A 页的代号是什么" | 回答正确给出 A 代号（A 正文未被 B 页 4 轮挤出） | 对话全程截图 + 消息 JSON | 真链路 | 深化自 m2-06 |
| OPT-C2 | C2 | OPT-C1 页面对 | 引用面板分别固定 A、B → 问"对比两个页面各自独有代号" | 回答同时命中 A/B 代号；固定状态随会话持久化（切走再回仍在） | 截图 + storage 会话 pinned 字段 | 真链路 | 新增 |
| OPT-C3 | C1 | a.html | 同一 a.html 连续追问 5 轮 | 引用面板该页仅一份邮戳（多轮不重复占用预算）；面板字符计数稳定 | 引用面板截图/状态 | 真链路 | 新增 |
| OPT-C4 | C3 | 2+ 页面上下文 | 打开引用面板逐项核对 | 每页展示：标题/URL/实际提取字符数/是否截断/是否固定；与真实值一致 | 面板截图 + 期望值对照表 | 真链路 | 新增 |
| OPT-C5 | C4 | a.html | 选中页面局部文字（page.evaluate Selection API 或真实拖选）→ 发问 | 邮戳正文以选区为主；引用面板提取范围显示"选区（N 字符）"；回答基于选区内容 | 面板截图 + 回答 JSON | 真链路 | 新增 |
| OPT-C6 | C3 | 空正文页（无阅读主体的页面，本地 pages/ 新增 blank.html） | 呼出浮窗 → 打开引用面板 | 如实显示"未提取到正文"，不伪装有正文；问答仍可用（仅无正文上下文） | 截图 | 真链路（负面） | 新增 |
| OPT-C7 | C3 | tall.html 或注入 15000+ 字符正文页 | 发问后查引用面板 | PageStamp truncated=true/chars=12000 上限，面板显示"已截断" | 面板截图 + stamp JSON | 真链路（边界） | 新增 |
| OPT-C8 | C2 | a.html pinned | pin A 后 b/c/d/e 四页各问 1 轮（超出历史预算页数）→ 再问 A 代号 | A 仍可答（固定页不被挤出）；未固定页按预算淘汰 | 回答 JSON + 面板列表 | 真链路（边界） | 新增 |
| OPT-C9 | C1 | a.html | 同页带锚点/参数变体（a.html#sec、a.html?utm=qa）各发一问 | URL 归一化后视为同一来源：引用面板不出现重复条目 | 面板截图 | 真链路（边界） | 新增 |

## 3. 任务归档组（OPT-T*，对应 T1-T3 + R4）

| 编号 | 需求 | 前置 | 操作步骤 | 预期 | 证据 | 分类 | 来源 |
|---|---|---|---|---|---|---|---|
| OPT-T1 | T3/R4 | **B 站登录态**（当前 BLOCKED，见 env-report §6 B1） | 登录 Edge → 打开有 CC 字幕的视频页 → header"字幕转笔记"→ 立即关页 → 后台续跑 → review → 确认 | 全链路：真实字幕抓取→转写→打标→预览确认→落盘测试库 | 落盘文件 + 任务时间线 + 截图 | 真链路（BLOCKED） | 改造自 m3 原话场景 |
| OPT-T2 | T1 | 种子任务停在 review | 任务台打开编辑器改正文/标签/双链 → 关闭弹窗 → 关闭任务台标签 → 重开 | 草稿完整恢复（三字段）；写入沿用草稿 | 前后编辑器值对照 + storage 草稿字段 | 真链路 | 新增 |
| OPT-T3 | T1/R4 | OPT-T2 编辑后 | 编辑期间制造写入失败（坏端口）→ 重试 → 恢复端口再重试 | 首次失败如实显示；重试**保留人工编辑**；最终落盘=编辑后内容 | 回包 JSON + 落盘 diff | 注入→恢复 | 新增 |
| OPT-T4 | T3 | OPT-R1 会话有回答 | 浮窗某条回答点"存入 Obsidian"→ 进入任务队列（类型 chat）→ 任务台预览/编辑 → 确认写入 → 消息上出现持久"已归档"标识 → "打开笔记"（obsidian URI 唤起 psqa 实例）→ "返回来源"回到原 URL | 全流程闭环；标识持久（刷新/重开仍在，非组件 state）；打开笔记/返回来源可达 | 全程截图 + storage 消息 archived 字段 + 落盘文件 | 真链路 | 改造自 m4-01 |
| OPT-T5 | T2 | 构造 35 任务：32 未完结（queued/transcribing/tagging/review/failed/waiting-rest 混合）+ 3 done | 种入 → 打开任务台 | **全部 32 条待办可见且置顶**（不被 30 条截断）；最近完成填充其后；无渲染卡死 | 任务台滚动截图（全量） + 行数断言 | 注入（数据构造） | 新增 |
| OPT-T6 | R4 | 匿名可用 | 真实无字幕视频（BV1GJ411x7h7）→ 入队 → 关页 | 显式失败（"没有可用字幕/请登录"）+ 红色行 + 重试路径 | 截图 + error 字段 | 真链路（负面） | 复用 m3-A |
| OPT-T7 | — | archiveRawSubtitle=true | 种子字幕任务跑完 | `.ps-raw/` 生成原始字幕归档文件（内容=种子） | 落盘文件 | 真链路 | 复用 m4 |
| OPT-T8 | — | 种子 review 任务 | 任务台"放弃"→ 确认对话框 | cancelled；不落盘 | storage + 磁盘 absence | 真链路 | 复用 fix6 |
| OPT-T9 | T1/R5 | 旧格式任务（含 review 草稿 draftTags/draftLinks） | 种入旧格式 → 重载迁移 → 打开任务台 | 迁移后 review 草稿三字段完整，可编辑可确认写入 | 迁移前后快照 + 落盘 | 注入（数据构造） | 新增 |

## 4. UI 阅读组（OPT-U*，对应 U1-U5）

| 编号 | 需求 | 前置 | 操作步骤 | 预期 | 证据 | 分类 | 来源 |
|---|---|---|---|---|---|---|---|
| OPT-U1 | U1 | 浮窗展开 | 拖拽边缘/切换宽度档位 → 量面板宽 → 刷新页面重开 | 宽度实时变化且内容自适应；持久化（重开一致）；默认宽度回归 | 前后宽度值 + storage 持久字段 + 截图 | 真链路 | 新增 |
| OPT-U2 | U1 | 窄视口（800x600） | 加宽到最大档 | 面板夹紧不越视口（锚定逻辑适配实际宽度） | getBoundingClientRect 断言 + 截图 | 真链路（边界） | 新增 |
| OPT-U3 | U2 | a.html + B 站页 | 逐个点 header 收敛后的入口：设置/任务台/历史/（B 站页）字幕转笔记 | 全部可达且功能正常；B 站转笔记入口在 B 站页可见 | 每入口截图 | 真链路 | 改造自 fix2/fix6 |
| OPT-U4 | U3 | 会话有 ≥2 条回答 | 检查每条 AI 回答的操作栏（复制/存入 Obsidian 或查看归档/重试） | 常显（不依赖 hover：computed opacity/visibility 恒可见）；复制可用（剪贴板或 toast） | computed style + 点击后截图 | 真链路 | 新增 |
| OPT-U5 | U4 | 长回答流式输出中 | 流式期间向上滚动 2 屏 → 停 2s 观察 → 滚回底部 | 上滚后视口不再被拉回底部；滚回底部后恢复跟随（注意平台坑：断言 scrollTop 行为，不用 CDP 合成滚轮的 preventDefault） | scrollTop 时序采样 JSON + 截图 | 真链路 | 改造自 fix3 思路 |
| OPT-U6 | U5 | 浮窗 | 让模型输出含 GFM 表格的回答（提示词要求表格），另注入含 `<script>` 的表格单元格验证转义 | 表格渲染为 `<table>` 且行列正确；HTML 转义安全（无脚本执行） | DOM 片段 + 截图 | 真链路+注入 | 新增 |
| OPT-U7 | U5 | review 任务 | 任务台预览默认**渲染态**（表格/代码/标题渲染）↔ 编辑态切换往返 | 渲染态与浮窗同渲染器；切换不丢内容 | 截图（两态） | 真链路 | 新增 |
| OPT-U8 | — | 1280x800 / 1920x1080 | 浮窗全流程操作（开/问/宽/存） | 布局正常可操作 | 各尺寸截图 | 真链路 | 新增 |
| OPT-U9 | — | 800x600 窄窗口 | 同上 | 不越界、输入框/按钮可点 | 截图 + rect 断言 | 真链路（边界） | 新增 |
| OPT-U10 | — | 浏览器缩放 125%（CDP Emulation.setDeviceMetricsOverride deviceScaleFactor≈1.25 近似 + UIA Ctrl+= 真实路径，两者其一） | 浮窗打开/调宽/发问 | 布局不错位可操作；若自动化近似不可靠则标注人工复验 | 截图 | 真链路（边界，附人工建议） | 新增 |

## 5. 配置回归组（OPT-F*，对应 F1-F5）

| 编号 | 需求 | 前置 | 操作步骤 | 预期 | 证据 | 分类 | 来源 |
|---|---|---|---|---|---|---|---|
| OPT-F1 | F1 | **干净 storage**（清 ps.\*） | 开 options.html → 分步向导：①LLM（填 base/key/model+点测试→成功态）②Obsidian（27224+测试 key+测试→成功态）③完成 | 向导顺序与独立验证状态正确；完成后进常规设置页且配置生效 | 每步截图 | 真链路 | 新增 |
| OPT-F2 | F1 | 仅完成向导①（只连 AI） | a.html 浮窗提问；尝试"存入 Obsidian" | 问答可用；归档入口给出"未配置 Obsidian"引导（可跳向导②） | 截图 | 真链路 | 新增 |
| OPT-F3 | F1 | 完成向导② | 存入 Obsidian 流程 | 归档写入成功（落测试库） | 落盘文件 | 真链路 | 新增 |
| OPT-F4 | F3 | 设置页已保存态 | 修改任一字段（不保存）→ 观察 → 尝试关标签页 | "未保存"标记出现；关闭前 beforeunload 警告；保存后消失 | dialog 事件捕获 + 截图 | 真链路 | 新增 |
| OPT-F5 | F3 | 连接测试通过后 | 测试连接成功 → 看"已验证·时间" → 改字段 | 已验证状态持久（刷新仍在）；字段再改即转"待重新验证" | 截图 + storage 验证字段 | 真链路 | 新增 |
| OPT-F6 | F4 | 向导与设置页 | 核对数据发送范围说明文案 | 明示：页面标题/URL/正文摘录、用户问题；转笔记=字幕全文；API Key 仅发所配置 LLM 服务；文案与实际行为一致 | 文案截图 | 真链路（文案断言） | 新增 |
| OPT-F7 | F2 | 设置页 | 高级设置折叠区：目录/规则/清理天数/自动展开/原始归档/提示词/预览开关 | 默认折叠；展开后可改可保存可回读 | 截图 + 回读 JSON | 真链路 | 新增 |
| OPT-F8 | F5 | — | 回归：多会话新建/切换/删除/自动命名/30 天清理；快捷指令增删；Alt+Shift+S 注册绑定 | 与 m2 基线一致 | 复用 m2 产物 | 真链路 | 复用 m2 |
| OPT-F9 | F5 | — | 回归：悬浮球拖拽记忆/点外 pointerdown 收起/滚动隔离 | 与 fix2-4 基线一致 | 复用套件 | 真链路 | 复用 fix2/3/4 |
| OPT-F10 | F5 | B 站页（含 /video/BV、/list/watchlater?bvid=、番剧） | 回归：入口 URL 形态全覆盖 | 与 fix5 基线一致 | 复用套件 | 真链路 | 复用 fix5 |
| OPT-F11 | F5 | 种子任务 | 回归：关页续跑（后台管线零页面依赖） | 与 m3 基线一致 | 复用套件 | 真链路 | 复用 m3 |
| OPT-F12 | F5 | restPort 先坏后好 | 回归：REST 不通→引导；恢复后页面轮询自动转"已恢复" | 与 m4-03 基线一致 | 截图 | 真链路 | 复用 m4 |
| OPT-F13 | F5 | — | 回归：设置页"测试 LLM 连接"（成功/Key 无效/资源包不可用三态文案） | 与 fix1 基线一致 | 复用套件 | 真链路 | 复用 fix1 |

> 注：OPT-F8-F13 执行前提 = env-report §8 的老套件端口改造（B2）已授权完成；否则只能跑非写入子集。

---

## 6. 规模统计

| 组 | 用例数 | 真链路 | 注入/构造 | 机会性 | BLOCKED |
|---|---|---|---|---|---|
| R 可靠性 | 13 | 8 | 4（R4/R5/R6/R12） | 1（R13） | 0 |
| C 上下文 | 9 | 9 | 0 | 0 | 0 |
| T 任务归档 | 9 | 6 | 3（T3/T5/T9） | 0 | 1（T1，随 B1 解锁） |
| U UI 阅读 | 10 | 10 | 0 | 0 | 0 |
| F 配置回归 | 13 | 13 | 0 | 0 | 0 |
| **合计** | **54** | **46（85%）** | **7（13%）** | **1（2%）** | **1** |

- 计划 §2 五组最低要求逐条均有对应用例（§2.1→R1/R2/R3+R4/R5-R10/R11；§2.2→C1-C9；§2.3→T1-T5；§2.4→U1-U10；§2.5→F1-F7+F8-F13）。
- 边界用例（超出最低要求）：窄窗口 U2/U9、缩放 U10、超预算页 C8、URL 归一化 C9、截断上限 C7、>30 条构造 T5、旧格式迁移 R12/T9、SW 重启 R11。

## 7. 验收脚本结构建议（qa/harness/opt-\*.mjs，候选期实现）

```
qa/harness/
  opt-a-lib.mjs        # 组公共：种设置基线（27224/测试key/noteDir/rules）、种任务（种子字幕/旧格式/35条）、
                       #   waitTaskStatus(pred,timeout)（轮询 ps.t.*+索引，兼容新记录键）、
                       #   restGet/restPut（测试库 REST helper）、导出 storage 快照、清理 vault 写入物
  opt-a-reliability.mjs  # OPT-R1..R13（含本地慢服务器/SSE 截断代理的启停，随脚本 spawn/kill）
  opt-a-context.mjs      # OPT-C1..C9（pages/ 需补 blank.html、superlong.html——候选期加）
  opt-a-tasks.mjs        # OPT-T1..T9
  opt-a-ui.mjs           # OPT-U1..U10（浮窗调宽/滚动跟随/表格渲染）
  opt-a-config.mjs       # OPT-F1..F7（向导流）+ F8-F13 复用调起
```

- 每文件：`node opt-a-<组>.mjs [--only=CASE_ID]`；结果与截图前缀 `opt-*` 落 `qa/shots/`（makeRecorder 沿用 lib.mjs）。
- 驱动要点：浮窗一律经测试页（m2 模式 getByTestId）；SW 注入用 ctrl 页 evaluate；故障注入的慢服务器/截断代理在 `.scratch/` 起本地端口（仅 127.0.0.1），脚本结束即 kill。
- 每个用例先写"注入方法/前置构造"到 detail（可复核），再写断言结果——满足计划"方法与真实结果分别记录"。

## 8. 执行顺序建议（验收日）

1. OPT-F1-F7（配置/向导，顺带验证 27224 链路）→ 2. OPT-R1-R13 → 3. OPT-C1-C9 → 4. OPT-T2-T9（T1 视登录态解锁）→ 5. OPT-U1-U10 → 6. F8-F13 老套件回归（需 B2 完成）→ 7. 汇总 `qa/optimization/acceptance-report.md`（PASS/FAIL/BLOCKED + 证据索引 + 被测 dist 哈希）。
