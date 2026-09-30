// SW 存活心跳：长异步处理器（存档、管线等）定期调用扩展 API 重置 idle 计时
let timer: ReturnType<typeof setInterval> | null = null;
let count = 0;

export function startKeepalive(): void {
  count++;
  if (timer) return;
  timer = setInterval(() => {
    void chrome.runtime.getPlatformInfo(() => void 0);
  }, 20000);
}

export function stopKeepalive(): void {
  count = Math.max(0, count - 1);
  if (count === 0 && timer) {
    clearInterval(timer);
    timer = null;
  }
}

/** 包裹长任务，执行期间保持 SW 存活 */
export async function withKeepalive<T>(fn: () => Promise<T>): Promise<T> {
  startKeepalive();
  try {
    return await fn();
  } finally {
    stopKeepalive();
  }
}
