// 未读红点判定规则（纯函数，Node 可直接导入）：只做判定，不触碰浏览器全局、
// 组件状态与镜像存储。App.tsx 的 markUnread/clearUnread（ref/state/镜像三写副作用）留在组件内。
import type { ChatMessage } from '../shared/types';

/** 最近一条实际助手输出的指纹。实时正文独立于存储占位，同 mid 同正文收尾保持指纹一致。 */
export function latestAnswerSignature(
  messages: ChatMessage[],
  stream?: { mid: string | null; text: string },
): string {
  // listSessions 会清理空占位，不能依赖消息数组里仍保留本轮 mid 才识别实时正文。
  const liveMessage: ChatMessage | undefined = stream?.text
    ? { role: 'assistant', mid: stream.mid ?? undefined, content: stream.text, ts: 0 }
    : undefined;
  const outputs = liveMessage ? [...messages, liveMessage] : messages;
  for (let i = outputs.length - 1; i >= 0; i--) {
    const message = outputs[i]!;
    if (message.role !== 'assistant') continue;
    const content = stream && stream.mid === message.mid ? stream.text : message.content;
    if (!content && !message.note && !message.error && !message.incomplete) continue;
    const output = JSON.stringify([
      message.mid ?? i,
      content,
      message.note ?? null,
      message.error ?? '',
      message.incomplete ?? '',
    ]);
    let hash = 2166136261;
    for (let p = 0; p < output.length; p++) hash = Math.imul(hash ^ output.charCodeAt(p), 16777619);
    return `${output.length}:${hash >>> 0}`;
  }
  return '';
}

/** 判断消息区是否已滚动到底部：el 为 null/undefined → false；
 *  否则 scrollHeight - clientHeight - scrollTop <= threshold（内容不满一屏自然满足） */
export function isAtBottom(
  el: { scrollHeight: number; clientHeight: number; scrollTop: number } | null | undefined,
  threshold = 48,
): boolean {
  if (!el) return false;
  return el.scrollHeight - el.clientHeight - el.scrollTop <= threshold;
}

export interface FinishDecisionInput {
  /** 面板是否展开 */
  visible: boolean;
  /** 是否处于任一覆盖层（layer !== null） */
  layerOpen: boolean;
  /** 是否钉底跟随 */
  pinned: boolean;
  /** 消息区是否已在底部（isAtBottom 的结果） */
  atBottom: boolean;
}

/** 回答收尾的未读处置：'mark'=置未读红点；'recheck'=下一帧复检；'none'=不处理 */
export type FinishAction = 'mark' | 'recheck' | 'none';

/** 收尾未读决策（与 finishAssistantNow 尾部原判定逐分支等价）：
 *  - 面板收起或处于覆盖层 → 'mark'；
 *  - 否则钉底 → 'none'；
 *  - 否则在底部 → 'recheck'；
 *  - 否则 → 'mark' */
export function finishAction({ visible, layerOpen, pinned, atBottom }: FinishDecisionInput): FinishAction {
  if (!visible || layerOpen) return 'mark';
  if (pinned) return 'none';
  if (atBottom) return 'recheck';
  return 'mark';
}

export interface CanClearUnreadInput {
  /** 面板是否展开 */
  visible: boolean;
  /** 是否处于任一覆盖层（layer !== null） */
  layerOpen: boolean;
  /** 消息区是否已在底部（isAtBottom 的结果） */
  atBottom: boolean;
}

/** 是否满足清除未读条件：面板展开、位于主对话视图且消息区已滚到底部（含不满一屏） */
export function canClearUnread({ visible, layerOpen, atBottom }: CanClearUnreadInput): boolean {
  return visible && !layerOpen && atBottom;
}
