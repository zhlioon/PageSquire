// 储藏室：offscreen document —— 无 UI 长任务执行器（备用执行器，与 SW 互斥竞争 storage 锁）
// 注：Edge 153 未打包扩展下本环境 offscreen 不执行脚本（实测）；SW 为主执行器。
//     若在其他环境脚本能运行，此处同样驱动队列，锁保证不重复处理。
import { kickPipeline, setPipelineOwner } from '../lib/pipeline';
import { KEYS } from '../shared/constants';

setPipelineOwner('offscreen');

// 启动即续跑（崩溃/重启恢复：任务状态全部在 storage）
kickPipeline();

// SW 的派活消息
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'offscreen.kick') kickPipeline();
});

// 兜底：storage 队列变化时自行驱动（不依赖 SW 转发）
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[KEYS.tasks]) kickPipeline();
});
