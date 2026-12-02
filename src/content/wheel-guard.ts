// 滚轮放行判定（纯函数，Node 可直接导入）：模块不触碰 window/document/Element/
// getComputedStyle 等浏览器全局——样式读取经 getStyle 参数注入，默认实现取浏览器全局
// （生产路径）。index.tsx 的 wheel 监听器只负责从 composedPath() 整理路径并执行动作。

/** 可滚动性探测所需的结构化元素描述：真实 Element 或测试用普通对象均可 */
export interface ScrollableLike {
  scrollTop: number;
  scrollLeft: number;
  clientHeight: number;
  clientWidth: number;
  scrollHeight: number;
  scrollWidth: number;
  classList: { contains(name: string): boolean };
}

/** 注入式样式读取：只用到滚动溢出两轴；真实 getComputedStyle 返回的 CSSStyleDeclaration 满足此结构 */
export type GetStyle = (el: ScrollableLike) => { overflowY: string; overflowX: string };

/** 生产默认样式读取：浏览器全局 getComputedStyle（仅在真实调用时才触碰，导入本模块无副作用） */
export const defaultGetStyle: GetStyle = (el) => getComputedStyle(el as Element);

const SCROLLABLE_OVERFLOW = /^(auto|scroll|overlay)$/;

/** 判定元素在指定轴与滚轮方向上是否实际可滚动且未到边界（1px 容差兼容高 DPI / 缩放子像素取整） */
export function canScrollAxis(
  el: ScrollableLike,
  axis: 'y' | 'x',
  delta: number,
  getStyle: GetStyle = defaultGetStyle,
): boolean {
  if (delta === 0) return false;
  const scrollPos = axis === 'y' ? el.scrollTop : el.scrollLeft;
  const clientSize = axis === 'y' ? el.clientHeight : el.clientWidth;
  const scrollSize = axis === 'y' ? el.scrollHeight : el.scrollWidth;
  if (clientSize <= 0 || scrollSize - clientSize <= 1) return false;
  const canMove = delta < 0 ? scrollPos > 0 : scrollPos + clientSize < scrollSize - 1;
  if (!canMove) return false;
  const st = getStyle(el);
  return SCROLLABLE_OVERFLOW.test(axis === 'y' ? st.overflowY : st.overflowX);
}

/** 判定元素在当前滚轮主方向上是否可继续原生滚动 */
export function canScrollInWheelDirection(
  el: ScrollableLike,
  deltaX: number,
  deltaY: number,
  getStyle: GetStyle = defaultGetStyle,
): boolean {
  if (Math.abs(deltaY) >= Math.abs(deltaX)) {
    return canScrollAxis(el, 'y', deltaY, getStyle);
  }
  return canScrollAxis(el, 'x', deltaX, getStyle);
}

/** wheel 监听器按返回值执行的动作：
 *  'pass'   → 直接 return（不拦截、不阻断传播）
 *  'scroll' → stopPropagation（放行原生滚动，避免触发宿主页自定义 wheel 监听）
 *  'block'  → stopPropagation + preventDefault（面板吃掉滚轮，不穿透到宿主页） */
export type WheelDecision = 'pass' | 'scroll' | 'block';

export interface WheelDecisionInput {
  /** 已整理好的事件路径（Element 节点、遇 ShadowRoot/宿主截断、顺序不变） */
  path: readonly ScrollableLike[];
  deltaX: number;
  deltaY: number;
  ctrlKey: boolean;
  /** 注入 getComputedStyle；省略时用浏览器全局（生产路径） */
  getStyle?: GetStyle;
}

/** 滚轮放行决策（与原 wheel 监听器判定逐分支等价）：
 *  - 'pass'：Ctrl+滚轮（页面缩放/触控板捏合）、零位移，或路径不经过 .panel（收起态悬浮球）；
 *  - 'scroll'：路径经过 .panel，且沿路径（到 .panel 为止）存在至少一个在当前滚轮主方向上
 *    可滚动且未到边界的元素；
 *  - 'block'：路径经过 .panel 但找不到这样的元素。 */
export function decideWheel({
  path,
  deltaX,
  deltaY,
  ctrlKey,
  getStyle = defaultGetStyle,
}: WheelDecisionInput): WheelDecision {
  if (ctrlKey || (deltaX === 0 && deltaY === 0)) return 'pass';
  let inPanel = false;
  let canScroll = false;
  for (const node of path) {
    if (!canScroll && canScrollInWheelDirection(node, deltaX, deltaY, getStyle)) {
      canScroll = true;
    }
    if (node.classList.contains('panel')) {
      inPanel = true;
      break;
    }
  }
  if (!inPanel) return 'pass';
  return canScroll ? 'scroll' : 'block';
}
