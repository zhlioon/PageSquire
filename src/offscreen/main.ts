// 储藏室：offscreen document —— 无 UI 长任务执行器
// 生命周期：由 SW 创建；浏览器重启后 SW 会重建并触发续跑
import { kickPipeline } from '../lib/pipeline';
import { KEYS } from '../shared/constants';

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
