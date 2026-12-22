import type { ChatActivity } from '../shared/types';

const labels = { running: '进行中', done: '完成', failed: '失败', interrupted: '已中断', partial: '部分完成' };

export function ChatProgress({ steps, live = false }: { steps?: ChatActivity[]; live?: boolean }) {
  if (!steps?.length) return null;
  return <details class="chat-progress" open={live} data-testid="chat-progress">
    <summary>执行过程 · {steps.length} 步{steps.some(s => s.state === 'failed') ? '，有步骤失败' : ''}</summary>
    <ol>
      {steps.map((step, index) => <li key={index}>
        <div class="progress-head"><span>{step.label}</span><span class={step.state}>{labels[step.state]}</span></div>
        {step.detail && <div class="progress-detail">{step.detail}</div>}
      </li>)}
    </ol>
  </details>;
}
