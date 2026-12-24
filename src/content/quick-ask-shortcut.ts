// 快捷提问的快捷键判定与监听（document 捕获阶段）。
// 与浮窗内快捷键的分层：quickAsk 在宿主网页聚焦且有选中文字时生效；按键发生在书童
// 浮窗内（含面板与收起球）时不归本监听管——浮窗内快捷键循环会跳过 quickAsk（App 接线），
// 这里再按事件路径兜底一次。只有判定全部通过才 preventDefault + stopPropagation。
import { useEffect, useRef } from 'preact/hooks';
import { formatKeyCombo } from '../shared/shortcuts';
import { pageQuoteCandidate } from './stamp';
import type { QuickAskCandidate } from './quick-ask-position';

/** 浮窗宿主 id（与 stamp.ts / index.tsx 同一口径） */
const HOST_ID = '__pagesquire_host__';

/** 快捷键事件需要的字段（KeyboardEvent 的超集子集，方便白盒构造） */
export interface QuickAskKeyEvent {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export interface QuickAskShortcutCtx {
  /** 按键发生在书童浮窗内（事件路径含宿主元素） */
  insideHost: boolean;
  /** 事件目标是宿主网页的可编辑元素（input/textarea/contenteditable 及其可编辑祖先） */
  editableTarget: boolean;
  /** 当前有有效网页选区（pageQuoteCandidate() 非空） */
  hasCandidate: boolean;
}

/** 判定是否触发快捷提问。依次：输入法组合中 → 浮窗内 → 可编辑元素 → 组合不匹配 →
 *  无有效选区 → 全过才 true。只在 true 时由调用方拦截按键。 */
export function shouldTriggerQuickAsk(e: QuickAskKeyEvent, combo: string, ctx: QuickAskShortcutCtx): boolean {
  if (e.isComposing || e.keyCode === 229) return false; // IME 组合中不触发
  if (ctx.insideHost) return false; // 浮窗内按键归浮窗内快捷键体系
  if (ctx.editableTarget) return false; // 不劫持网页输入
  if (formatKeyCombo(e) !== combo) return false;
  if (!ctx.hasCandidate) return false; // 没有有效选区不拦截
  return true;
}

/** 事件目标是否为宿主网页的可编辑元素。contenteditable 的 isContentEditable 已含
 *  祖先可编辑的继承；表单控件单独判定（其 isContentEditable 恒为 false）。
 *  导出供浮窗内 keydown 监听的「可编辑目标不劫持」兜底共用同一口径（App 接线）。 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) return true;
  return target.isContentEditable;
}

/** 事件路径是否包含书童浮窗宿主 */
function pathInsideHost(e: KeyboardEvent): boolean {
  if (typeof e.composedPath !== 'function') return false;
  return e.composedPath().some((n) => n instanceof Element && n.id === HOST_ID);
}

/** 快捷提问快捷键监听。combo 为 null（禁用）时不注册；其余情况在 document 捕获阶段
 *  监听 keydown，判定通过才拦截并回调 onTrigger(pageQuoteCandidate())，其余按键一律
 *  不拦截、不冒泡干扰。组合不匹配时先廉价返回，避免每次按键都枚举选区矩形。 */
export function useQuickAskShortcut(args: {
  combo: string | null;
  onTrigger: (candidate: QuickAskCandidate) => void;
}): void {
  const cbRef = useRef(args.onTrigger);
  cbRef.current = args.onTrigger;
  useEffect(() => {
    const combo = args.combo;
    if (combo === null) return;
    const onKey = (e: KeyboardEvent) => {
      if (formatKeyCombo(e) !== combo) return; // 廉价前置：组合不匹配不碰选区
      const candidate = pageQuoteCandidate();
      if (!shouldTriggerQuickAsk(e, combo, {
        insideHost: pathInsideHost(e),
        editableTarget: isEditableTarget(e.target),
        hasCandidate: !!candidate,
      })) return;
      e.preventDefault();
      e.stopPropagation();
      if (candidate) cbRef.current(candidate);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [args.combo]);
}
