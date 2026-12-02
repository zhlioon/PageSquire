// 未读红点判定规则（纯函数，Node 可直接导入）：只做判定，不触碰浏览器全局、
// 组件状态与镜像存储。App.tsx 的 markUnread/clearUnread（ref/state/镜像三写副作用）留在组件内。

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
