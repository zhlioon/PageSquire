// 快捷提问小窗：网页选区附近的轻量提问框（不展开主面板、不动主输入框草稿）。
// 契约见 architecture.md §3.4：handle（open/isOpen/takeOver/reset）+ props（submit/busy/
// modelBlocked/panelVisible/launcherRef/pageUrl）。渲染在 Shadow DOM 根下、与 .panel 同级，
// position: fixed 视口坐标（fixed 子元素的定位基准是视口，宿主 left/top 偏移不影响），
// z-index 高于划选图标（100）且盖在面板之上；不引起网页布局变化、不造成页面滚动。
// 动画用 Web Animations API（element.animate）；prefers-reduced-motion 下呼出与收起都不做动画。
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { forwardRef } from 'preact/compat';
import { Icon } from '../shared/ui/Icon';
import { STAMP_TEXT_LIMIT } from '../shared/constants';
import type { QuoteFollowup } from '../shared/types';
import { captureSelectionNearby } from './stamp';
import { createQuickAskDrafts } from './quick-ask-draft';
import {
  type QuickAskCandidate,
  type QuickAskRect,
  type PlaceQuickAskResult,
  repositionQuickAsk,
  clampBoxIntoViewport,
} from './quick-ask-position';
import type { SubmitResult } from './submit-types';

/** 呼出动画时长（透明度 0→1、缩放 0.96→1） */
const OPEN_ANIM_MS = 100;
/** 提交成功且面板收起时的收起动画时长（向 .launcher 实际位置缩小淡出） */
const CLOSE_ANIM_MS = 180;
/** 追问输入框自动增高上限（超过后内部滚动） */
const QA_INPUT_MAX_H = 120;

/** 草稿仓：按选中文字原文为键，文档生命周期内共享（QuickAsk 因设置切换卸载重装不丢草稿） */
const drafts = createQuickAskDrafts();

export interface QuickAskInput {
  text: string;
  question: string;
  sourcePage: { url: string; title: string };
  nearby?: QuoteFollowup['nearby'];
}

/** 用户在小窗编辑时点了主图标 → 转移到主面板（第三波接线 openPanelFromLauncher 消费） */
export interface QuickAskTakeover extends QuickAskInput {
  /** 追问输入框光标位置（按 selectionDirection 的焦点端） */
  caret: number;
  /** 追问输入框内选区（无选中时 start === end === caret）；direction=活动端方向，
   *  转移后按原方向恢复（反向选区扩选仍从原活动端延伸） */
  select: { start: number; end: number; direction?: 'forward' | 'backward' | 'none' };
}

/** 经 ref 暴露给 App 的句柄 */
export interface QuickAskHandle {
  /** 打开/切换到该选段的小窗，恢复该选段草稿 */
  open(candidate: QuickAskCandidate): void;
  isOpen(): boolean;
  /** 关闭小窗、保留该选段草稿（Esc 逐层链最内层与组件内 Esc/点外部共用） */
  close(): void;
  /** 有小窗在编辑 → 返回内容并关闭小窗、清该选段草稿；否则 null */
  takeOver(): QuickAskTakeover | null;
  /** 页面切换/卸载：关闭小窗、清空全部临时草稿 */
  reset(): void;
}

export interface QuickAskProps {
  submit: (input: QuickAskInput) => Promise<SubmitResult>;
  /** 当前会话正在生成或已有待发送项 → 发送按钮旁低强调文字「发送后排队」 */
  busy: boolean;
  /** 有值：发送禁用，显示提示与入口 */
  modelBlocked: { hint: string; actionLabel: string; onAction: () => void } | null;
  /** 主面板已展开：提交成功后直接消失，不播收起动画 */
  panelVisible: boolean;
  /** 收起动画目标；并用于识别「点了主图标」（外部收起判定忽略落在 .launcher 上的按下） */
  launcherRef: { current: HTMLButtonElement | null };
  /** 当前页面 URL：变化即 reset（切页不把上一页的选段与小窗带到新页面） */
  pageUrl: string;
}

interface QuickAskSel extends Omit<QuickAskInput, 'question'> {
  rects: QuickAskRect[];
  range?: Range;
}

/** 「持续提示」：提交得到 full / error 后保留，直到下次输入或关闭 */
type StickyHint = { kind: 'full' } | { kind: 'error'; message: string };

function reduceMotion(): boolean {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

// 注意：Preact 核心会把 ref 从 props 剥离（ref.current 落在组件实例上），函数组件拿不到——
// 必须经 preact/compat 的 forwardRef 转发（QuoteFollowups 的 createPortal 已有 compat 先例）。
export const QuickAsk = forwardRef<QuickAskHandle, QuickAskProps>(function QuickAsk(props, handleRef) {
  /** 当前展示的选段（null = 小窗关闭） */
  const [sel, setSel] = useState<QuickAskSel | null>(null);
  const [value, setValue] = useState('');
  const [pos, setPos] = useState<PlaceQuickAskResult | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [sticky, setSticky] = useState<StickyHint | null>(null);
  /** submit 返回 blocked 而 props.modelBlocked 尚未有值时的兜底提示（modelInfo 异步刷新的间隙） */
  const [blockedLocal, setBlockedLocal] = useState<{ hint: string } | null>(null);
  /** 收起动画的残影：小窗本体已卸下，残影独立播放缩小淡出（pointer-events: none） */
  const [ghost, setGhost] = useState<{
    left: number; top: number; width: number; height: number; dx: number; dy: number; scale: number;
  } | null>(null);

  const boxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const ghostRef = useRef<HTMLDivElement | null>(null);
  // 实时镜像（事件回调与异步收尾读最新值，不经闭包旧帧）
  const selRef = useRef<QuickAskSel | null>(null);
  selRef.current = sel;
  const valueRef = useRef(value);
  valueRef.current = value;
  const posRef = useRef<PlaceQuickAskResult | null>(null);
  posRef.current = pos;
  const propsRef = useRef(props);
  propsRef.current = props;
  const submittingRef = useRef(false);
  /** 呼出动画/聚焦待办标记（open 置位，首个定位结果消费；visibility:hidden 不可聚焦，
   *  所以聚焦延到定位落地，但仍不等动画结束即可输入） */
  const enterPendingRef = useRef(false);
  const focusPendingRef = useRef(false);
  /** 上一次渲染时是否处于打开态（识别 null→sel 的呼出） */
  const wasOpenRef = useRef(false);
  /** 小窗自然高度（输入框不被限高压缩时）：定位判断用自然高度——被限高压缩后的实测
   *  高度恰好等于该侧可用高度，会让 placeQuickAsk 误判「放得下」而不换侧/不限高 */
  const naturalHRef = useRef(0);
  /** 提交开始那一刻的盒体矩形：提交期间 busy 提示行闪现会使容器长高/重定位，
   *  收起残影按用户按下发送时的盒体起播，不起播位置跳动 */
  const submitStartRectRef = useRef<{ left: number; top: number; width: number; height: number } | null>(null);
  /** 上一帧 pageUrl（变化即 reset；首帧不 reset） */
  const prevPageUrlRef = useRef<string | undefined>(undefined);

  function close() {
    setSel(null);
    setPos(null); // 复位定位：下次 open 必然重算且 [pos] effect 必然重跑（聚焦/呼出动画挂在其上）
    setSticky(null);
    setBlockedLocal(null);
  }

  function reset() {
    close();
    setValue('');
    valueRef.current = '';
    drafts.clearAll();
  }

  function open(candidate: QuickAskCandidate) {
    const wasOpen = !!selRef.current;
    enterPendingRef.current = !wasOpen; // 已打开时切换选段不再播呼出动画
    focusPendingRef.current = true;
    setSel({
      text: candidate.text,
      sourcePage: { url: location.href, title: document.title || location.hostname },
      nearby: captureSelectionNearby(candidate.range),
      rects: candidate.rects,
      range: candidate.range,
    });
    const draft = drafts.get(candidate.text) ?? '';
    setValue(draft);
    valueRef.current = draft;
    setSticky(null);
    setBlockedLocal(null);
  }

  /** 追问输入框自动增高（上限 QA_INPUT_MAX_H，之后内部滚动）。容器被限高（两侧空间都
   *  放不下，maxHeight=该侧可用高度）时，把显式高度压回输入行被 flex 挤压后的可用空间
   *  ——输入框在容器内部滚动，不再向上溢出盖住引用行/越出容器。压缩前的自然高度记入
   *  naturalHRef 供定位判断使用 */
  function autoSize() {
    const el = inputRef.current;
    const box = boxRef.current;
    if (!el || !box) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, QA_INPUT_MAX_H)}px`;
    // 自然盒高：容器已限高时读到的 offsetHeight 是压缩值，临时解除限高量一次
    // （定位判断要用「长高后的大小」，见 naturalHRef；同步读写不产生中间绘制）
    const prevMaxH = box.style.maxHeight;
    box.style.maxHeight = 'none';
    naturalHRef.current = box.offsetHeight;
    box.style.maxHeight = prevMaxH;
    const row = el.parentElement;
    if (!(row instanceof HTMLElement)) return;
    const rowH = row.clientHeight; // 限高容器里输入行的实际可用高度（未限高时=内容高度）
    const border = el.offsetHeight - el.clientHeight; // 上下边框合计（clientHeight 不含边框）
    if (rowH > 0 && el.offsetHeight > rowH) el.style.height = `${Math.max(rowH - border, 0)}px`;
  }

  /** 滚动/缩放后重定位：Range 还活着 → 用实时行矩形；选区已从文档移除/滚出视口 →
   *  保持上次位置并夹紧在视口内 */
  function reposition() {
    const s = selRef.current;
    const box = boxRef.current;
    if (!s || !box) return;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const measured = naturalHRef.current || box.offsetHeight || 160; // 定位判断用自然高度（见 naturalHRef）
    const rp = repositionQuickAsk({ range: s.range, lastRects: s.rects, viewport, height: measured });
    if (rp) {
      s.rects = rp.rects; // 回存实际行矩形，Range 失效后仍可回退定位
      setPos((p) => {
        const np = rp.result;
        return p && p.left === np.left && p.top === np.top && p.maxHeight === np.maxHeight && p.placement === np.placement ? p : np;
      });
      return;
    }
    const p = posRef.current;
    if (!p) return;
    const c = clampBoxIntoViewport({
      left: p.left,
      top: p.top,
      width: box.offsetWidth,
      height: measured,
      viewport,
    });
    setPos((prev) => (prev && prev.left === c.left && prev.top === c.top ? prev : { ...p, ...c }));
  }

  /** 提交成功（sent/queued）：面板已展开或球不在 → 直接消失；否则从交互上立刻关闭本体，
   *  用独立残影向 .launcher 当前实际中心缩小淡出（动画期间不阻塞网页点击、不影响再次划选） */
  function closeWithSuccess() {
    const box = boxRef.current;
    const launcher = propsRef.current.launcherRef.current;
    setSel(null);
    setPos(null);
    setSticky(null);
    setBlockedLocal(null);
    if (!box || propsRef.current.panelVisible || !launcher || reduceMotion()) return;
    // 残影按提交开始那一刻的盒体起播（doSubmit 开头快照）：提交期间 busy 提示行闪现
    // 会使容器长高/重定位，用户心智里小窗还在按下发送时的位置
    const r = submitStartRectRef.current ?? box.getBoundingClientRect();
    submitStartRectRef.current = null;
    if (!r.width || !r.height) return;
    const lr = launcher.getBoundingClientRect();
    setGhost({
      left: r.left,
      top: r.top,
      width: r.width,
      height: r.height,
      dx: lr.left + lr.width / 2 - (r.left + r.width / 2),
      dy: lr.top + lr.height / 2 - (r.top + r.height / 2),
      scale: Math.max(0.08, Math.min(1, lr.width / Math.max(1, r.width))),
    });
  }

  async function doSubmit() {
    const s = selRef.current;
    if (!s || submittingRef.current) return; // submittingRef 同步防重复（含渲染前的连续 Enter）
    const question = valueRef.current;
    if (!question.trim() || propsRef.current.modelBlocked) return;
    const boxNow = boxRef.current;
    submitStartRectRef.current = boxNow ? boxNow.getBoundingClientRect() : null; // 视口坐标（残影 left/top 同基准）
    submittingRef.current = true;
    setSubmitting(true);
    setSticky(null);
    setBlockedLocal(null);
    try {
      const r = await propsRef.current.submit({ text: s.text, question, sourcePage: s.sourcePage, nearby: s.nearby });
      if (r.mode === 'sent' || r.mode === 'queued') {
        drafts.clear(s.text);
        if (selRef.current === s) closeWithSuccess();
      } else if (r.mode === 'full') {
        setSticky({ kind: 'full' });
      } else if (r.mode === 'blocked') {
        setBlockedLocal({ hint: r.hint });
      } else {
        setSticky({ kind: 'error', message: r.message });
      }
    } catch (err) {
      setSticky({ kind: 'error', message: err instanceof Error ? err.message : String(err) });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  /** submit 返回 blocked 而 props.modelBlocked 尚未有值（modelInfo 异步刷新间隙）时的兜底入口 */
  function openModelSettingsFallback() {
    void chrome.runtime.sendMessage({ type: 'open.modelSettings' }).catch(() => undefined);
  }

  // 句柄：经 forwardRef 转发（见组件上方说明），渲染期赋最新句柄
  const handle: QuickAskHandle = {
    open,
    isOpen: () => selRef.current !== null,
    close,
    takeOver() {
      const s = selRef.current;
      const input = inputRef.current;
      if (!s || !input) return null;
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      const direction = input.selectionDirection;
      const caret = direction === 'backward' ? start : end;
      const takeover: QuickAskTakeover = {
        text: s.text,
        question: input.value,
        sourcePage: s.sourcePage,
        nearby: s.nearby,
        caret,
        select: { start, end, direction },
      };
      drafts.clear(s.text);
      close();
      return takeover;
    },
    reset,
  };
  if (typeof handleRef === 'function') handleRef(handle);
  else if (handleRef) handleRef.current = handle;

  // 打开/切换：先按当前内容压好输入框高度，再定位（渲染后实测高度）。聚焦放到定位
  // 结果落地之后——visibility:hidden 的元素不可聚焦，先定位再聚焦（仍不等动画结束即可输入）
  useLayoutEffect(() => {
    if (!sel) {
      wasOpenRef.current = false;
      return;
    }
    wasOpenRef.current = true;
    autoSize();
    reposition();
  }, [sel]);

  // 定位结果就位：聚焦（仅打开/切换时一次）＋首帧播呼出动画（origin 朝向选区所在一侧）
  useLayoutEffect(() => {
    if (!pos) return;
    if (focusPendingRef.current) {
      focusPendingRef.current = false;
      inputRef.current?.focus({ preventScroll: true });
    }
    if (!enterPendingRef.current) return;
    enterPendingRef.current = false;
    const box = boxRef.current;
    if (!box || reduceMotion()) return;
    box.style.transformOrigin = pos.placement === 'below' ? '50% 0%' : '50% 100%';
    box.animate(
      [
        { opacity: 0, transform: 'scale(0.96)' },
        { opacity: 1, transform: 'scale(1)' },
      ],
      { duration: OPEN_ANIM_MS, easing: 'ease-out' },
    );
  }, [pos]);

  // 定位结果变化（换侧/限高改变容器可用高度）后再压一次输入框高度：换到空间更大的
  // 一侧时解除内部滚动，限高时按新上限收缩（幂等，直接改样式不触发渲染）
  useLayoutEffect(() => {
    if (pos) autoSize();
  }, [pos]);

  // 打开期间：页面滚动（捕获、passive）与窗口缩放跟随重定位；Esc 在 document 捕获阶段
  // 关小窗（R8：小窗是最内层，不管焦点在小窗输入框、面板内还是宿主网页上都先关它，
  // preventDefault+stopPropagation 不让面板收起链与网页收到；closeTopmost 的小窗层是
  // 另一条入口——浮窗内快捷键循环先拦时经它关闭，两条路互斥不重复关）。关闭后草稿保留。
  const openNow = sel !== null;
  useEffect(() => {
    if (!openNow) return;
    document.addEventListener('scroll', reposition, { capture: true, passive: true });
    window.addEventListener('resize', reposition);
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('scroll', reposition, { capture: true } as EventListenerOptions);
      window.removeEventListener('resize', reposition);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [openNow]);

  // 输入内容变化后：先重算输入框高度，再以新的实测高度重新走一遍定位（同一条规则：
  // 放得下留在当前侧、必要时换侧、两侧放不下限高）——小窗随内容长高且不越界。
  // 用 layout effect：高度与定位都在绘制前落定，不闪出「盖住引用行」的中间帧
  useLayoutEffect(() => {
    autoSize();
    reposition();
  }, [value]);

  // 点网页其他区域收起（捕获阶段 pointerdown；路径含小窗自身或 .launcher 不收起——
  // 主图标上的按下留给主图标自己的处理，窗口 blur 不关闭）。关闭后草稿保留。
  useEffect(() => {
    if (!openNow) return;
    const onDown = (e: PointerEvent) => {
      const box = boxRef.current;
      const launcher = propsRef.current.launcherRef.current;
      for (const n of e.composedPath()) {
        if (!(n instanceof Element)) continue;
        if (box?.contains(n) || launcher?.contains(n)) return;
      }
      close();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [openNow]);

  // 页面切换（pageUrl 变化）与卸载：reset（关闭小窗、清空全部临时草稿）
  useEffect(() => {
    if (prevPageUrlRef.current !== undefined && prevPageUrlRef.current !== props.pageUrl) reset();
    prevPageUrlRef.current = props.pageUrl;
  }, [props.pageUrl]);
  useEffect(() => {
    const onUnload = () => reset();
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
    };
  }, []);

  // 收起残影：独立元素播放缩小淡出（时长 CLOSE_ANIM_MS），结束即移除
  useEffect(() => {
    if (!ghost || !ghostRef.current) return;
    const el = ghostRef.current;
    const anim = el.animate(
      [
        { opacity: 1, transform: 'translate(0, 0) scale(1)' },
        { opacity: 0, transform: `translate(${ghost.dx}px, ${ghost.dy}px) scale(${ghost.scale})` },
      ],
      { duration: CLOSE_ANIM_MS, easing: 'ease-in', fill: 'forwards' },
    );
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      setGhost(null);
    };
    anim.finished.then(finish).catch(finish);
    const timer = setTimeout(finish, CLOSE_ANIM_MS + 400); // 动画事件缺失时的兜底
    return () => clearTimeout(timer);
  }, [ghost]);

  const modelBlocked = props.modelBlocked;
  const blocked = modelBlocked
    ? { hint: modelBlocked.hint, actionLabel: modelBlocked.actionLabel, onAction: modelBlocked.onAction }
    : blockedLocal
      ? { hint: blockedLocal.hint, actionLabel: '去设置', onAction: openModelSettingsFallback }
      : null;
  const oversize = !!sel && sel.text.length > STAMP_TEXT_LIMIT;
  const hintMode: 'blocked' | 'error' | 'full' | 'busy' | null =
    blocked ? 'blocked' : sticky?.kind === 'error' ? 'error' : sticky?.kind === 'full' ? 'full' : props.busy ? 'busy' : null;

  // 提示行出现/消失（提交失败、队列满、busy、模型引导——含打开之后才出现的情形）改变
  // 小窗自然高度：与输入变化同样重压高度并重新落位——放上方时盒底仍贴选区上沿、
  // 放下方贴近视口底边时换侧/限高；否则多出的提示行把小窗往下顶、盖住选段
  useLayoutEffect(() => {
    if (!pos) return;
    autoSize();
    reposition();
  }, [hintMode]);

  return (
    <>
      {ghost && (
        <div
          class="quick-ask quick-ask-ghost"
          data-testid="quick-ask-ghost"
          ref={ghostRef}
          style={{ left: `${ghost.left}px`, top: `${ghost.top}px`, width: `${ghost.width}px`, height: `${ghost.height}px` }}
        />
      )}
      {sel && (
        <div
          class="quick-ask"
          data-testid="quick-ask"
          ref={boxRef}
          style={{
            left: `${pos?.left ?? -9999}px`,
            top: `${pos?.top ?? -9999}px`,
            ...(pos ? { maxHeight: `${pos.maxHeight}px` } : {}),
            visibility: pos ? 'visible' : 'hidden',
          }}
        >
          <div class="quick-ask-quote" data-testid="quick-ask-quote" title={sel.text}>
            {sel.text}
          </div>
          {oversize && <p class="quick-ask-quote-note">超出上限，发送时只带前 {STAMP_TEXT_LIMIT} 字</p>}
          <div class="quick-ask-row">
            <textarea
              class="quick-ask-input"
              data-testid="quick-ask-input"
              ref={inputRef}
              aria-label="针对所选文字提问"
              placeholder="结合网页内容，问问这段文字"
              value={value}
              rows={1}
              onKeyDown={(e: KeyboardEvent) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  e.stopPropagation();
                  void doSubmit();
                }
                // Shift+Enter 换行走默认行为
              }}
              onInput={(e: InputEvent) => {
                const v = (e.target as HTMLTextAreaElement).value;
                setValue(v);
                valueRef.current = v;
                setSticky(null); // 错误提示保留到下次输入或关闭
                const s = selRef.current;
                if (s) drafts.set(s.text, v);
              }}
            />
            <button
              type="button"
              class="send"
              data-testid="quick-ask-send"
              aria-label="发送"
              title="发送"
              disabled={!value.trim() || submitting || !!modelBlocked}
              onClick={() => void doSubmit()}
            >
              <Icon name="up" size={17} />
            </button>
          </div>
          {hintMode && (
            <div class="quick-ask-hint" data-testid="quick-ask-hint">
              {blocked ? (
                <>
                  <span>{blocked.hint}</span>
                  <button type="button" class="text-button" data-testid="quick-ask-settings" onClick={() => blocked.onAction()}>
                    {blocked.actionLabel}
                  </button>
                </>
              ) : sticky && sticky.kind === 'error' ? (
                <span class="quick-ask-hint-err">{sticky.message}</span>
              ) : sticky && sticky.kind === 'full' ? (
                <span>待发送队列已满（最多 10 条），请稍后再发</span>
              ) : (
                <span class="quick-ask-hint-busy">发送后排队</span>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
});

// re-export 便于 App 从一处取类型（QuickAskCandidate 定义与定位同源）
export type { QuickAskCandidate };
