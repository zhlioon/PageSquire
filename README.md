# 书童 PageSquire

一个 Edge/Chrome 浏览器扩展（Manifest V3），把「网页 → AI → Obsidian」的工作流装进浏览器：

- **网页 AI 问答**：Kimi 式页面内浮窗对话，回答基于当前页内容；对话可跨页面延续、跨页对比
- **B 站字幕转笔记**：视频页一键触发，字幕 → AI 书面化转写 → 按你的规则打标签建双链 → 写入 Obsidian，全程不依赖页面存活
- **手动存档**：浮窗中任意一条 AI 回复可一键存入 Obsidian（带来源页面 frontmatter，经打标流程）

写入通道为 Obsidian 的 [Local REST API](https://github.com/coddingtonbear/obsidian-local-rest-api) 社区插件（本机 `127.0.0.1:27123`）。

> 不会安装扩展？请看逐步图文指引：[docs/INSTALL-GUIDE.md](docs/INSTALL-GUIDE.md)

## 安装（开发者模式加载未打包扩展）

1. 构建产物（或直接使用仓库内已构建的 `dist/`）：
   ```bash
   npm install
   npm run build      # 产物输出到 dist/
   ```
2. 打开 Edge/Chrome → `edge://extensions`（或 `chrome://extensions`）
3. 打开右上角「开发人员模式 / 开发者模式」
4. 点「加载解压缩的扩展」→ 选择本项目的 **`dist`** 目录

## 配置（扩展设置页）

工具栏书童图标 → 设置（或在扩展管理页点"扩展选项"），填入：

| 配置 | 说明 | 默认 |
|---|---|---|
| LLM Base URL | OpenAI 兼容接口 | `https://open.bigmodel.cn/api/paas/v4` |
| LLM API Key | 你的 API Key（仅存本机扩展存储） | 空 |
| 模型名 | 思考型模型亦可（浮窗只显示正式回答） | `glm-5.3-flash` |
| Local REST 端口 / API Key | 对应 Obsidian 插件里的配置 | 27123 / 空 |
| 笔记目标目录 | vault 相对路径 | `11_Generate/` |
| 打标规则文件 | vault 相对路径，留空则跳过打标 | 空 |
| 会话自动清理天数 | 过期对话自动删除 | 30 |
| 浮窗自动展开 | 切页后浮窗自动重新呼出 | 关 |
| 原始字幕归档 | 转笔记时另存原始字幕 | 关 |
| 转写提示词覆盖 | 自定义"字幕→笔记"风格 | 空（内置） |

保存时会请求访问 LLM 域名的权限（LLM 服务地址可自定义，权限按实际地址动态申请）。**测试 LLM 连接**按钮会用当前填写项真实发起一次对话，验证 Key/模型可用性（模型资源包不可用时会提示更换）；**测试连接**按钮可验证 Local REST API 连通性，未安装时会显示安装指引，装好后自动恢复。

## 使用

### 网页问答
- **点击工具栏书童图标**直接呼出/收起浮窗；或按 **Alt+Shift+S**；收起后有**悬浮球**随时展开
- **悬浮球可自由拖拽**到任意位置，重开网页/重启浏览器后记住上次位置；展开面板时自动朝屏幕中心方向锚定
- 点击浮窗外的网页空白处**按下即收起**面板（回到悬浮球；对话不中断；右键/中键不受影响）
- 浮窗内滚动（消息区/会话列表）**不会穿透**带动页面滚动
- 浮窗头部入口：历史会话 · 任务队列（转笔记进度）· 设置 · 新对话 · 收起
- 扩展安装/更新前就已打开的标签页：B 站等已授权站点会**自动恢复**书童（无需手动刷新）；其余站点首次点击图标时自动注入
- 每轮提问自动附带当前页面快照（标题/URL/正文）——可跨页面追问"对比当前页与之前页面"
- 顶部按钮：历史会话 / 新对话 / 收起；支持「页面总结」与自定义快捷指令
- 每条 AI 回复旁可 **⬇ 存入 Obsidian**（带来源 frontmatter，经打标流程后写入目标目录）

### B 站字幕转笔记
1. 打开带 CC 字幕的 B 站观看页（普通视频 `/video/BV`、av 号链接、番剧 `/bangumi/play/`、活动页、「稍后再看」等列表播放页均可——**任何带 `?bvid=` 的 B 站播放页面**都会显示入口）：**「▶ 字幕转笔记」胶囊按钮常驻可见**——面板收起时在页面右下角（悬浮球上方），面板展开时贴在面板正下方，点它即可（1 秒内入队，页面可以关）；浮窗顶部与工具栏图标弹出的任务台里也有同一功能
2. 立即可以关闭视频页——任务在后台继续（后台管线不依赖页面存活）
3. 完成后系统通知里含落盘路径；B 站视频页点工具栏图标弹出任务控制台，可看队列状态与失败原因、可重试
4. 无字幕视频会显式失败并说明原因（B 站字幕接口需要浏览器处于登录状态）

## 构建与开发

```bash
npm run typecheck   # TypeScript 检查
npm run build       # 双阶段构建：content script（单文件 IIFE）→ 页面与 SW（ES 模块）
npm run icons       # 重新生成扩展图标（零依赖脚本）
```

- 技术栈：TypeScript + Vite + Preact + Readability，无其他运行时依赖
- 目录：`src/content`（浮窗）/ `src/popup`（任务控制台）/ `src/options`(设置页) / `src/offscreen` + `src/lib/pipeline.ts`（转写管线）/ `src/background`（service worker 调度）
- 真机测试 harness 见 `qa/harness`（Playwright + 系统 Edge，`npm run m1..m4`）

## 权限说明

- `*://*.bilibili.com/*`、`*://*.hdslb.com/*`：B 站视频信息与字幕文件
- `http://127.0.0.1/*`：本机 Obsidian Local REST API
- LLM 服务域名：可选权限，保存设置时按实际地址申请
- `scripting` + `activeTab`：仅在**你点击图标/快捷键**时向当前页注入书童浮窗（扩展安装前已打开的页面也能呼出）
- 所有 API Key 仅保存在本机 `chrome.storage.local`，不进入任何代码、日志或网络上传
