// 快捷提问小窗的定位与选区信息类型（纯函数，无 chrome/DOM 渲染依赖，可白盒单测；
// Range 只作为 DOM 类型出现，运行时方法不触碰 document）。
// placeQuickAsk：由选区行矩形（视口坐标）推导小窗坐标。规则：优先放选区末行下方
// （左缘对齐末行左缘）；下方放不下且上方空间更大则放首行上方；两侧都放不下整窗时
// 放空间大的一侧（可用空间≥120 时 maxHeight 不低于 120，放不下时取可用高度）；被迫
// 与行重叠（选区贴近对侧边缘/视口极矮）时取重叠面积小的一侧。maxHeight 统一为所选
// 一侧的可用高度（盒体可长高的上限）：放得下的一侧给足空间，输入增高后由调用方以
// 同一条规则重新定位（放不下就换侧/限高）；放上方时盒底贴选区上沿。左右夹紧在视口内
// （各留 8），顶/底不越出视口，窗口再矮也给合法坐标。

/** 网页选段信息（pageQuoteCandidate 的返回内容；PageQuoteButton 与 QuickAsk 共用） */
export interface QuickAskCandidate {
  text: string;
  url: string;
  /** 选区在视口内可见的行矩形（视口坐标；输入框内选区为控件边界） */
  rects: QuickAskRect[];
  /** 普通选区的 Range 克隆，供滚动/缩放后重新定位；输入框内选区无 */
  range?: Range;
}

/** 视口坐标下的行矩形（只取参与定位计算的四个值） */
export interface QuickAskRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface QuickAskViewport {
  width: number;
  height: number;
}

export interface PlaceQuickAskInput {
  /** 选区行矩形（至少一行；来自 pageQuoteCandidate 或 rectsFromRange） */
  rects: QuickAskRect[];
  viewport: QuickAskViewport;
  /** 期望宽度（调用方传 min(360, 视口宽-16)；越界时函数内再夹紧） */
  width: number;
  /** 小窗实测高度（offsetHeight） */
  height: number;
  gap?: number;
  margin?: number;
}

export interface PlaceQuickAskResult {
  left: number;
  top: number;
  /** CSS max-height：所选一侧的可用高度（盒体可长高的上限；两侧放不下时即该侧可用
   *  高度，输入框在容器内部滚动）。不是放置时刻的实测高度。 */
  maxHeight: number;
  placement: 'below' | 'above';
}

/** 小窗与选区的间距 / 与视口的边距（DESIGN 4px 尺度：space-2） */
export const QUICK_ASK_GAP = 8;
export const QUICK_ASK_MARGIN = 8;

/** 两侧放不下整窗时 maxHeight 的下限：可用空间≥此值就不低于它，放不下取可用高度 */
export const QUICK_ASK_MIN_BOX_H = 120;

/** 小窗期望宽度：min(360, 视口宽 - 16) */
export function quickAskWidth(viewportWidth: number): number {
  return Math.min(360, viewportWidth - 16);
}

/** Range → 视口内可见行矩形（滚动/缩放后重定位用）。Range 失效或行全部滚出视口
 *  时返回空数组，调用方保持上次位置并夹紧。 */
export function rectsFromRange(
  range: Range | null | undefined,
  viewportWidth: number,
  viewportHeight: number,
): QuickAskRect[] {
  if (!range) return [];
  let clientRects: DOMRectList;
  try {
    clientRects = range.getClientRects();
  } catch {
    return []; // Range 已从文档移除：部分引擎抛错
  }
  const out: QuickAskRect[] = [];
  for (const r of clientRects) {
    if (!r.width || !r.height) continue;
    if (r.bottom <= 0 || r.top >= viewportHeight || r.right <= 0 || r.left >= viewportWidth) continue;
    out.push({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
  }
  return out;
}

/** 矩形与任一行矩形的重叠面积之和（被迫重叠时选小的一侧用） */
function overlapArea(rows: QuickAskRect[], box: QuickAskRect): number {
  let sum = 0;
  for (const row of rows) {
    const w = Math.min(box.right, row.right) - Math.max(box.left, row.left);
    const h = Math.min(box.bottom, row.bottom) - Math.max(box.top, row.top);
    if (w > 0 && h > 0) sum += w * h;
  }
  return sum;
}

/** 小窗坐标：选区行矩形 → { left, top, maxHeight, placement }（规则见文件头）。 */
export function placeQuickAsk(input: PlaceQuickAskInput): PlaceQuickAskResult {
  const vw = Math.max(0, input.viewport.width);
  const vh = Math.max(0, input.viewport.height);
  const gap = input.gap ?? QUICK_ASK_GAP;
  const margin = input.margin ?? QUICK_ASK_MARGIN;
  const rects = input.rects;
  const first = rects[0]!;
  const last = rects[rects.length - 1]!;
  const width = Math.max(0, Math.min(input.width, vw - margin * 2));
  const maxLeft = Math.max(margin, vw - margin - width);
  const clampLeft = (l: number) => Math.min(Math.max(l, margin), maxLeft);

  const belowTop = last.bottom + gap;
  const belowAvail = vh - margin - belowTop; // 下方可用高度（末行下沿到视口底边距）
  const aboveAvail = first.top - gap - margin; // 上方可用高度（视口顶边距到首行上沿）

  // 1) 末行下方放得下整窗 → 下方（左缘对齐末行）。maxHeight=下方可用高度：输入增高后
  //    盒体可在该侧长到可用高度为止，再高由调用方以同一条规则重新定位
  if (belowAvail >= input.height) {
    return { left: clampLeft(last.left), top: belowTop, maxHeight: belowAvail, placement: 'below' };
  }
  // 2) 下方放不下、上方放得下且空间更大 → 首行上方（左缘对齐首行），盒底贴选区上沿；
  //    maxHeight=上方可用高度（含义同上）
  if (aboveAvail >= input.height && aboveAvail > belowAvail) {
    return { left: clampLeft(first.left), top: first.top - gap - input.height, maxHeight: aboveAvail, placement: 'above' };
  }

  // 3) 两侧都放不下整窗：放空间大的一侧（同大取下方），maxHeight = 该侧可用高度
  //   （≥120 时保持 ≥120，不足 120 取可用高度——小窗内部滚动）；放上方时盒底贴首行上沿，
  //   保证限制高度后的盒体完整落在该侧空隙里（顶点不越出视口）
  if (Math.max(belowAvail, aboveAvail) >= QUICK_ASK_MIN_BOX_H) {
    const below = belowAvail >= aboveAvail;
    const avail = below ? belowAvail : aboveAvail;
    return {
      left: clampLeft(below ? last.left : first.left),
      top: below ? belowTop : first.top - gap - avail,
      maxHeight: avail,
      placement: below ? 'below' : 'above',
    };
  }

  // 4) 被迫重叠（选区贴近对侧边缘/视口极矮，连 120 都放不下）：整窗高度下比较两侧
  //   重叠面积取小的一侧，坐标夹紧在视口内；maxHeight 取视口内可用高度，窗口再矮
  //   也保证盒体可渲染（最小 40）且顶点在视口内。
  const candidateAt = (below: boolean) => {
    const row = below ? last : first;
    const left = clampLeft(row.left);
    const boxH = Math.max(Math.min(input.height, Math.max(vh - margin * 2, 40)), 40);
    const t0 = below ? belowTop : first.top - gap - boxH;
    const top = Math.min(Math.max(t0, margin), Math.max(margin, vh - margin - boxH));
    return {
      left,
      top,
      maxHeight: boxH,
      placement: (below ? 'below' : 'above') as 'below' | 'above',
      overlap: overlapArea(rects, { left, top, right: left + width, bottom: top + boxH }),
    };
  };
  const b = candidateAt(true);
  const a = candidateAt(false);
  return b.overlap <= a.overlap ? b : a;
}

/** 重定位小工具：滚动/缩放后由 Range（失效时退回上次矩形）重算「选区矩形 → 小窗坐标」。
 *  返回 rects = 实际参与定位的行矩形（Range 失效时即 lastRects），调用方可回存供下次
 *  回退；返回 null = 无法取得行矩形（选区已从文档移除且无残留矩形），调用方保持上次
 *  位置并用 clampBoxIntoViewport 夹紧。 */
export function repositionQuickAsk(args: {
  range?: Range | null;
  lastRects?: QuickAskRect[];
  viewport: QuickAskViewport;
  /** 小窗实测高度（offsetHeight） */
  height: number;
}): { result: PlaceQuickAskResult; rects: QuickAskRect[] } | null {
  const fresh = rectsFromRange(args.range, args.viewport.width, args.viewport.height);
  const rows = fresh.length ? fresh : (args.lastRects ?? []);
  if (!rows.length) return null;
  return {
    result: placeQuickAsk({
      rects: rows,
      viewport: args.viewport,
      width: quickAskWidth(args.viewport.width),
      height: args.height,
    }),
    rects: rows,
  };
}

/** 保持上次位置时把盒体夹紧在视口内（左右各留 margin，顶/底不越出） */
export function clampBoxIntoViewport(args: {
  left: number;
  top: number;
  width: number;
  height: number;
  viewport: QuickAskViewport;
  margin?: number;
}): { left: number; top: number } {
  const margin = args.margin ?? QUICK_ASK_MARGIN;
  const vw = Math.max(0, args.viewport.width);
  const vh = Math.max(0, args.viewport.height);
  const w = Math.min(args.width, Math.max(0, vw - margin * 2));
  const h = Math.min(args.height, Math.max(0, vh - margin * 2));
  return {
    left: Math.min(Math.max(args.left, margin), Math.max(margin, vw - margin - w)),
    top: Math.min(Math.max(args.top, margin), Math.max(margin, vh - margin - h)),
  };
}
