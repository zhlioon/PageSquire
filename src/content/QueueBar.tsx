// 待发送队列条（第二波 R7，architecture §5）：渲染在 .composer-wrap 内、.composer-box 之上。
// 折叠态：一个「待发送 N」切换按钮＋暂停时的状态文字与「继续」；展开态：有序列表
// （序号＋摘要＋取消）。队列空（无待发送项且无在途项）整体不渲染；inflight 存在但已暂停
// 且没有待发送项时，渲染一条只含原因与「继续」的条（用户可手动接续那条未完成的消息）。
// 样式取中性轻量口径：辅助文字角色、4px 间距尺度，不加大边框与阴影、不用大面积强调色。
import { Icon } from '../shared/ui/Icon';
import type { QueueItem, QueuePauseReason, QueueState } from '../shared/types';

/** 暂停原因文案（§5 固定口径；refresh 已随暂停机制取消移除） */
const REASON_TEXT: Record<QueuePauseReason, string> = {
  stopped: '已停止，待发送的问题已暂停',
  failed: '上一条回答失败，待发送的问题已暂停',
  page: '已切换到其他网页，待发送的问题已暂停',
  model: '模型配置不可用，待发送的问题已暂停',
  session: '已切换会话，待发送的问题已暂停',
  uncertain: '上一条的执行结果未确认，待发送的问题已暂停',
};

/** 多个原因时的展示优先级（§5）：取第一条命中的原因 */
const REASON_PRIORITY: QueuePauseReason[] = ['failed', 'uncertain', 'model', 'page', 'session', 'stopped'];

/** 行摘要：无主问题取首条引用的追问，都没有则显示「引用提问」 */
function itemSummary(item: QueueItem): string {
  const main = item.msg.content.trim();
  if (main) return main;
  const question = item.msg.quotes?.find((q) => !!q.question.trim())?.question.trim();
  return question || item.msg.images?.find(i => i.annotation)?.annotation || (item.msg.images?.length ? `图片提问（${item.msg.images.length} 张）` : '引用提问');
}

export function QueueBar(props: {
  queue: QueueState | null;
  /** 列表展开态受控于宿主（App）：展开/收起改变 composer-wrap 高度，输入框上限重算须随之触发 */
  open: boolean;
  onToggleOpen: () => void;
  onResume: () => void;
  onCancel: (itemId: string) => void;
  onOpenModelSettings: () => void;
}) {
  const { queue, open, onToggleOpen, onResume, onCancel, onOpenModelSettings } = props;
  const items = queue?.items ?? [];
  const paused = queue?.paused ?? [];
  const hasItems = items.length > 0;
  const pausedActive = paused.length > 0;
  // 只在没有待发送项且（无 inflight 或 inflight 未暂停）时不渲染；
  // inflight＋暂停且无待发送项 → 只含原因与「继续」的最小条
  const showMinimal = !hasItems && pausedActive && !!queue?.inflight;
  if (!queue || (!hasItems && !showMinimal)) return null;
  const reason = REASON_PRIORITY.find((r) => paused.includes(r));

  return (
    <div class="queue-bar" data-testid="queue-bar" role="status">
      <div class="queue-bar-row">
        {hasItems && (
          <button
            class="queue-toggle"
            data-testid="queue-toggle"
            aria-expanded={open && hasItems}
            title={open ? '收起待发送列表' : '展开待发送列表'}
            onClick={onToggleOpen}
          >
            待发送 <span data-testid="queue-count">{items.length}</span>
            <Icon name={open ? 'down' : 'up'} size={10} />
          </button>
        )}
        {reason && (
          <span class="queue-reason" data-testid="queue-reason">{REASON_TEXT[reason]}</span>
        )}
        {reason === 'model' && (
          <button class="text-button" data-testid="queue-model-settings" onClick={onOpenModelSettings}>
            去设置
          </button>
        )}
        {pausedActive && (
          <button class="text-button queue-resume" data-testid="queue-resume" onClick={onResume}>
            继续
          </button>
        )}
      </div>
      {open && hasItems && (
        <ol class="queue-list" data-testid="queue-list">
          {items.map((item, index) => (
            <li class="queue-item" data-testid="queue-item" data-index={index} key={item.id}>
              <span class="queue-index">{index + 1}</span>
              <span class="queue-summary" title={itemSummary(item)}>{itemSummary(item)}</span>
              <button
                class="queue-cancel"
                data-testid="queue-cancel"
                aria-label={`取消第 ${index + 1} 条待发送`}
                title={`取消第 ${index + 1} 条待发送`}
                onClick={() => onCancel(item.id)}
              >
                <Icon name="close" size={12} />
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
