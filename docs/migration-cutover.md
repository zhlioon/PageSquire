# 迁移切换与回退方案

## 硬约束：扩展身份由路径决定

- 用户日常扩展：ego lite（Profile 3）以开发者模式 unpacked 加载 **`C:\Project\PageSquire\dist`**，扩展 ID `lnombpkcffoijndfcmjiclkamapleldl`。
- `public/manifest.json` 无 `key` 字段 → unpacked 扩展 ID 由**加载路径绝对值**派生。换目录加载 = 新 ID = `chrome.storage.local` 数据全部不可见（会话/任务/设置/密钥全丢）。
- 因此：**切换必须原地替换 `dist` 目录内容**；迁移期一切构建走 `dist-migration`（PS_DIST 隔离，2026-11-18 起）。
- 回退材料：`.scratch/dist-baseline-20261118/`（旧版文件哈希清单）；旧版源码 = `codex/muse-chat-v2 @ c931c9e`；旧版构建可随时 `PS_DIST=dist npm run build` 从该提交复现（dist 与 c931c9e 构建逐字节一致已验证）。

## 升级预演（验收阶段执行，不触用户浏览器）

QA 专用 profile（`qa/tmp/edge-profile-upgrade`）加载 `dist` 路径：

1. **旧版造数据**：dist 保持旧内容（c931c9e），profile 中完成配置（LLM key）、创建多轮会话、触发任务（review/done/failed 各留至少一条）、设置 panelWidth/panelPos 等界面偏好。
2. **换新版**：备份 `dist` → `.scratch/dist-backup-pre-migration/`；将 `dist-migration` 内容复制进 `dist`（ID 不变）。
3. **升级断言**：同一 profile 重启浏览器加载扩展 → 旧会话可读可续、任务记录与状态完整、设置与密钥保留、界面偏好按兼容默认值生效（新偏好缺失不报错）、SW 自愈/孤儿清扫正常。
4. **回退断言**：恢复备份 → 重启 → 数据仍可用（新版未改存储结构——迁移红线保证；新版可能新增的 ps.ui 字段旧版忽略即可）。
5. **恢复现场**：dist 保持旧版直到正式切换；预演产物（profile、备份）留档。

## 正式切换（最终全量验收通过后）

1. 与用户确认切换时点：扩展无正在生成的回答、无运行中写入任务（问用户或按其习惯的空闲时段）。
2. `PS_DIST=dist npm run build`——新版直接构建进 `dist`（构建前再备份一次当前 dist 为回退包）。
3. 指导用户在 ego lite 的 `edge://extensions` 对书童扩展点「重新加载」（文件替换不会自动重载；重载后 ID、数据不变）。
4. 切换后冒烟（用户真机，5 分钟清单）：任一网页唤出浮窗→提问一轮→收起再展开→历史接续→（可选）触发一次存入测试库。
5. 回退路径：`.scratch/dist-backup-pre-migration/` 恢复 + 再次「重新加载」即可回到旧版；数据不受影响。

## 风险与边界

- 预演/切换窗口内，若用户恰好手动重载扩展会提前看到新版/旧版——窗口控制在分钟级，并在交付报告中注明。
- ego lite 从未跑过 QA（QA 用系统 Edge headless）——切换后冒烟必须由用户在 ego lite 真机完成，作为该浏览器的首次验证。
- 远程推送与商店发布不在本次授权范围。
