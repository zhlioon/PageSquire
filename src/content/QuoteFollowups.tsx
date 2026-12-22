import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import type { QuoteFollowup } from '../shared/types';
import { isPageSelection } from '../shared/quote-followups';
import { STAMP_TEXT_LIMIT } from '../shared/constants';
import { Icon } from '../shared/ui/Icon';

const ACTION_WIDTH = 104;
const ACTION_HEIGHT = 32;
const EDGE = 8;

/** 相对主面板左上角的锚点区域（用于浮层上下避让定位）。 */
export interface QuoteAnchor {
  left: number;
  top: number;
  bottom: number;
}

interface QuoteSelection {
  text: string;
  sourceMid?: string;
  left: number;
  top: number;
  anchorTop: number;
  anchorBottom: number;
}

function findSource(node: Node): HTMLElement | null {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest<HTMLElement>('[data-quote-source]') ?? null;
}

function getRootSelection(root: ShadowRoot): Selection | null {
  return (root as ShadowRoot & { getSelection?(): Selection | null }).getSelection?.() ?? document.getSelection();
}

function getActiveInRoot(el: Element | null): Element | null {
  const root = el?.getRootNode();
  return root instanceof ShadowRoot ? root.activeElement : document.activeElement;
}

/** 在已渲染的书童回答元素中定位引用原文的文本 Range，便于编辑时回到原文附近。 */
export function findQuoteRange(source: HTMLElement, rawText: string): Range | null {
  const needle = rawText.trim();
  if (!needle) return null;
  const walker = document.createTreeWalker(source, NodeFilter.SHOW_TEXT);
  const segments: Array<{ node: Text; start: number; end: number }> = [];
  let combined = '';
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? '';
    if (!text) continue;
    const start = combined.length;
    combined += text;
    segments.push({ node: node as Text, start, end: combined.length });
  }
  if (!combined) return null;

  let matchStart = combined.indexOf(needle);
  let matchEnd = matchStart >= 0 ? matchStart + needle.length : -1;

  if (matchStart < 0) {
    const compactChars: string[] = [];
    const indexMap: number[] = [];
    for (let i = 0; i < combined.length; i++) {
      const ch = combined[i]!;
      if (!/\s/.test(ch)) {
        compactChars.push(ch);
        indexMap.push(i);
      }
    }
    const compactNeedle = needle.replace(/\s+/g, '');
    const compactIdx = compactNeedle ? compactChars.join('').indexOf(compactNeedle) : -1;
    if (compactIdx >= 0) {
      matchStart = indexMap[compactIdx]!;
      matchEnd = indexMap[compactIdx + compactNeedle.length - 1]! + 1;
    }
  }
  if (matchStart < 0 || matchEnd <= matchStart) return null;

  const startSeg = segments.find((s) => matchStart >= s.start && matchStart < s.end);
  const endSeg = segments.find((s) => matchEnd > s.start && matchEnd <= s.end);
  if (!startSeg || !endSeg) return null;
  const range = document.createRange();
  range.setStart(startSeg.node, matchStart - startSeg.start);
  range.setEnd(endSeg.node, matchEnd - endSeg.start);
  return range;
}

function readSelection(panel: HTMLElement, root: ShadowRoot): QuoteSelection | null {
  const selection = getRootSelection(root);
  if (!selection?.rangeCount || selection.isCollapsed) return null;

  // ComposedRange 保留开放 Shadow Root 内真实端点，旧 Chromium 从 ShadowRoot 取选区。
  const sourceRange = selection.getComposedRanges?.({ shadowRoots: [root] })[0] ?? selection.getRangeAt(0);
  const source = findSource(sourceRange.startContainer);
  if (!source || !panel.contains(source) || source !== findSource(sourceRange.endContainer)) return null;
  const text = selection.toString();
  if (!text.trim()) return null;

  const range = document.createRange();
  range.setStart(sourceRange.startContainer, sourceRange.startOffset);
  range.setEnd(sourceRange.endContainer, sourceRange.endOffset);
  const scrollBounds = source.closest('.messages')?.getBoundingClientRect();
  if (!scrollBounds) return null;
  const visibleRects = Array.from(range.getClientRects()).filter(
    (rect) => rect.width && rect.top < scrollBounds.bottom && rect.bottom > scrollBounds.top,
  );
  const firstRect = visibleRects[0];
  if (!firstRect) return null;
  const lastRect = visibleRects[visibleRects.length - 1]!;

  const bounds = panel.getBoundingClientRect();
  const anchorTop = Math.max(scrollBounds.top - bounds.top, firstRect.top - bounds.top);
  const anchorBottom = Math.min(scrollBounds.bottom - bounds.top, lastRect.bottom - bounds.top);
  const above = firstRect.top - bounds.top - ACTION_HEIGHT - EDGE;
  const below = firstRect.bottom - bounds.top + EDGE;
  return {
    text,
    sourceMid: source.dataset.sourceMid,
    left: Math.max(EDGE, Math.min(firstRect.left - bounds.left, panel.clientWidth - ACTION_WIDTH - EDGE)),
    top: Math.max(EDGE, Math.min(above >= scrollBounds.top - bounds.top ? above : below, panel.clientHeight - ACTION_HEIGHT - EDGE)),
    anchorTop,
    anchorBottom,
  };
}

/** 仅显示已完成的书童回答正文内的单段选区操作。 */
export function useQuoteSelection(panelRef: { current: HTMLDivElement | null }, enabled: boolean) {
  const [selection, setSelection] = useState<QuoteSelection | null>(null);
  const actionRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setSelection(null);
    const mountedPanel = panelRef.current;
    const shadowRoot = mountedPanel?.getRootNode();
    if (!enabled || !mountedPanel || !(shadowRoot instanceof ShadowRoot)) return;
    const panel = mountedPanel;
    const root = shadowRoot;

    let frame = 0;
    let selecting = false;
    function clearSelection() {
      cancelAnimationFrame(frame);
      setSelection(null);
    }
    function updateSelection() {
      cancelAnimationFrame(frame);
      if (selecting || actionRef.current && root.activeElement === actionRef.current) return;
      frame = requestAnimationFrame(() => setSelection(readSelection(panel, root)));
    }
    function onPointerDown(event: PointerEvent) {
      if (actionRef.current && event.composedPath().includes(actionRef.current)) return;
      selecting = true;
      clearSelection();
    }
    function onPointerUp() {
      selecting = false;
      updateSelection();
    }
    function onCancel() {
      selecting = false;
      clearSelection();
    }
    function onKeyDown(event: KeyboardEvent) {
      const button = actionRef.current;
      if (!button || event.isComposing || event.keyCode === 229 || !event.composedPath().includes(panel)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (root.activeElement === button) panel.querySelector<HTMLElement>('.messages')?.focus({ preventScroll: true });
        getRootSelection(root)?.removeAllRanges();
        clearSelection();
      } else if (event.key === 'Tab') {
        if (root.activeElement === button) {
          // 允许原生 Tab 继续导航，同时结束这次选区，避免再把焦点拉回按钮。
          getRootSelection(root)?.removeAllRanges();
          clearSelection();
        } else if (!event.shiftKey && readSelection(panel, root)) {
          event.preventDefault();
          button.focus({ preventScroll: true });
        }
      }
    }

    document.addEventListener('selectionchange', updateSelection);
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('pointerup', onPointerUp, true);
    document.addEventListener('pointercancel', onCancel, true);
    document.addEventListener('keydown', onKeyDown, true);
    panel.addEventListener('scroll', clearSelection, true);
    window.addEventListener('blur', onCancel);
    window.addEventListener('resize', clearSelection);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', updateSelection);
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('pointerup', onPointerUp, true);
      document.removeEventListener('pointercancel', onCancel, true);
      document.removeEventListener('keydown', onKeyDown, true);
      panel.removeEventListener('scroll', clearSelection, true);
      window.removeEventListener('blur', onCancel);
      window.removeEventListener('resize', clearSelection);
    };
  }, [enabled, panelRef]);

  function clearSelection() {
    const panel = panelRef.current;
    const root = panel?.getRootNode();
    if (panel && root instanceof ShadowRoot && readSelection(panel, root)) getRootSelection(root)?.removeAllRanges();
    setSelection(null);
  }

  return { selection: enabled ? selection : null, actionRef, clearSelection };
}

interface DraftProps {
  quotes: QuoteFollowup[];
  onRemove: (id: string) => void;
  onEdit: (quote: QuoteFollowup, fallbackAnchor: QuoteAnchor) => void;
}

/** 引用浮层定位在主面板，避免撑开消息并避免被消息区滚动容器裁剪。 */
function QuotePopover({ quotes, onRemove, onEdit, sent = false }: {
  quotes: QuoteFollowup[];
  onRemove?: (id: string) => void;
  onEdit?: (quote: QuoteFollowup, fallbackAnchor: QuoteAnchor) => void;
  sent?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<{ left: number; top: number; maxHeight?: number }>({ left: EDGE, top: EDGE });
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const hoveredRef = useRef(false);
  const suppressFocusOpenRef = useRef(false);
  const removeFocusRafRef = useRef(0);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const panel = trigger.current?.closest<HTMLElement>('.panel');
  const cancelClose = () => { if (closeTimer.current) clearTimeout(closeTimer.current); closeTimer.current = null; };
  const cancelRemoveFocusRaf = () => {
    if (removeFocusRafRef.current) cancelAnimationFrame(removeFocusRafRef.current);
    removeFocusRafRef.current = 0;
  };
  const scheduleClose = (fromPointer = false) => {
    cancelClose();
    closeTimer.current = setTimeout(() => {
      if (hoveredRef.current) return;
      const active = getActiveInRoot(trigger.current);
      if (popup.current?.contains(active)) return;
      if (!fromPointer && trigger.current?.contains(active)) return;
      cancelRemoveFocusRaf();
      setOpen(false);
    }, 180);
  };
  useEffect(() => () => { cancelClose(); cancelRemoveFocusRaf(); }, []);

  useLayoutEffect(() => {
    if (!open || !trigger.current || !popup.current || !panel) return;
    const bounds = panel.getBoundingClientRect();
    const anchor = trigger.current.getBoundingClientRect();
    const box = popup.current.getBoundingClientRect();
    const maxLeft = Math.max(EDGE, bounds.width - box.width - EDGE);
    const left = Math.max(EDGE, Math.min(anchor.left - bounds.left, maxLeft));
    const gap = 6;
    const availAbove = Math.max(0, anchor.top - bounds.top - EDGE - gap);
    const availBelow = Math.max(0, bounds.bottom - anchor.bottom - EDGE - gap);
    const cap = Math.min(300, Math.floor(bounds.height * 0.45));
    const contentHeight = popup.current.scrollHeight;
    // 优先在上方展示；若上方不够而下方空间更大则翻到下方，同时限制最大高度防止遮挡触发按钮。
    const placeAbove = availAbove >= Math.min(contentHeight, cap) || availAbove >= availBelow;
    const maxHeight = Math.max(80, Math.min(cap, placeAbove ? availAbove : availBelow));
    const actualHeight = Math.min(contentHeight, maxHeight);
    const top = placeAbove
      ? Math.max(EDGE, anchor.top - bounds.top - actualHeight - gap)
      : Math.min(bounds.height - actualHeight - EDGE, anchor.bottom - bounds.top + gap);
    setPosition({ left, top: Math.max(EDGE, top), maxHeight });
  }, [open, panel, quotes.length]);

  useEffect(() => {
    if (!open || !panel) return;
    const closeOnEsc = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      const active = getActiveInRoot(trigger.current);
      const focusInsidePopup = !!(active && popup.current?.contains(active));
      cancelRemoveFocusRaf();
      setOpen(false);
      // 仅当焦点在浮层内部时回退给触发按钮（抑制归还焦点瞬间的 onFocus 反手重开）；鼠标悬浮查看时保持当前输入焦点不动。
      if (focusInsidePopup) {
        suppressFocusOpenRef.current = true;
        trigger.current?.focus({ preventScroll: true });
        requestAnimationFrame(() => { suppressFocusOpenRef.current = false; });
      }
    };
    const messagesEl = panel.querySelector('.messages');
    let armed = false;
    let openScrollTop = messagesEl?.scrollTop ?? 0;
    const armRaf = requestAnimationFrame(() => {
      armed = true;
      openScrollTop = messagesEl?.scrollTop ?? 0;
    });
    const closeOnMessagesScroll = (event: Event) => {
      if (!sent || !armed) return;
      if (event.target instanceof Element && event.target.classList.contains('messages')) {
        if (Math.abs(event.target.scrollTop - openScrollTop) > 2) setOpen(false);
      }
    };
    window.addEventListener('keydown', closeOnEsc, true);
    panel.addEventListener('scroll', closeOnMessagesScroll, true);
    return () => {
      cancelAnimationFrame(armRaf);
      window.removeEventListener('keydown', closeOnEsc, true);
      panel.removeEventListener('scroll', closeOnMessagesScroll, true);
    };
  }, [open, panel, sent]);

  if (!quotes.length) return null;
  const firstSnippet = quotes[0]!.text.replace(/\s+/g, ' ').trim();
  // B5：未发送清单里只要有网页选中条目，就在标题行下方显示一行说明（已发送清单不显示）
  const hasPageEntry = quotes.some(isPageSelection);
  const handleEditClick = (quote: QuoteFollowup, button: HTMLButtonElement) => {
    if (!onEdit || !panel) return;
    const bounds = panel.getBoundingClientRect();
    const rowEl = button.closest('li') ?? trigger.current ?? button;
    const rect = rowEl.getBoundingClientRect();
    const fallbackAnchor: QuoteAnchor = {
      left: rect.left - bounds.left,
      top: rect.top - bounds.top,
      bottom: rect.bottom - bounds.top,
    };
    setOpen(false);
    onEdit(quote, fallbackAnchor);
  };
  const handleRemoveClick = (id: string) => {
    if (!onRemove) return;
    const remaining = quotes.length - 1;
    onRemove(id);
    cancelRemoveFocusRaf();
    if (remaining > 0) {
      removeFocusRafRef.current = requestAnimationFrame(() => {
        removeFocusRafRef.current = 0;
        if (!popup.current) return;
        const active = getActiveInRoot(trigger.current);
        if (!active || (!popup.current.contains(active) && !trigger.current?.contains(active))) {
          const nextBtn = popup.current.querySelector<HTMLButtonElement>('button');
          nextBtn?.focus({ preventScroll: true });
        }
      });
    } else {
      setOpen(false);
    }
  };

  return (
    <div class={sent ? 'sent-quotes' : 'composer-quotes'} data-testid={sent ? 'sent-quotes' : 'composer-quotes'}>
      <button type="button" class="quote-summary" ref={trigger} data-testid="quote-summary"
        aria-label={`查看 ${quotes.length} 处引用`} aria-expanded={open} aria-haspopup="true"
        onMouseEnter={() => { hoveredRef.current = true; cancelClose(); setOpen(true); }}
        onMouseLeave={() => { hoveredRef.current = false; scheduleClose(true); }}
        onFocus={() => { if (suppressFocusOpenRef.current) return; cancelClose(); setOpen(true); }}
        onBlur={() => scheduleClose(false)}
        onClick={() => setOpen((value) => !value)}>
        <Icon name="message" size={14} />
        <span>{sent ? `引用 ${quotes.length} 处 · ${firstSnippet}` : `${quotes.length} 处引用`}</span>
      </button>
      {open && panel && createPortal(
        <div class="quote-popover" ref={popup} data-testid="quote-popover" role="region" aria-label={sent ? '已发送的引用' : '待发送的引用'}
          style={{ left: `${position.left}px`, top: `${position.top}px`, ...(position.maxHeight ? { maxHeight: `${position.maxHeight}px` } : {}) }}
          onMouseEnter={() => { hoveredRef.current = true; cancelClose(); }}
          onMouseLeave={() => { hoveredRef.current = false; scheduleClose(true); }}
          onFocus={cancelClose} onBlur={() => scheduleClose(false)}>
          <div class="quote-popover-label">{sent ? '引用内容' : `本次将携带 ${quotes.length} 处引用`}</div>
          {!sent && hasPageEntry && (
            <p class="quote-popover-note" data-testid="quote-page-note">
              本次提问只带所选文字，不带整页正文。发送后清空引用。
            </p>
          )}
          <ol class="quote-popover-list">
            {quotes.map((quote, index) => <li key={quote.id} data-testid="composer-quote-row">
              <span class="quote-number">{index + 1}</span>
              <div class="quote-popover-content">
                {isPageSelection(quote) && <p class="quote-origin-note" data-testid="quote-origin-page">
                  网页选中{quote.sourcePage && quote.sourcePage.url !== location.href ? ' · ' + quote.sourcePage.title : ''}
                </p>}
                {isPageSelection(quote) && quote.text.length > STAMP_TEXT_LIMIT && (
                  <p class="quote-origin-note" data-testid="quote-page-oversize">超出上限，发送时只带前 {STAMP_TEXT_LIMIT} 字</p>
                )}
                <blockquote>{quote.text}</blockquote>{quote.question.trim() && <p>{quote.question}</p>}
              </div>
              {onEdit && <button type="button" class="icon-button" data-testid="btn-quote-edit" aria-label={`编辑第 ${index + 1} 处引用的追问`}
                onClick={(event) => handleEditClick(quote, event.currentTarget)}><Icon name="edit" size={14} /></button>}
              {onRemove && <button type="button" class="icon-button" data-testid="btn-quote-remove" aria-label={`移除第 ${index + 1} 处引用`}
                onClick={() => handleRemoveClick(quote.id)}><Icon name="close" size={14} /></button>}
            </li>)}
          </ol>
        </div>, panel)}
    </div>
  );
}

export function ComposerQuoteFollowups({ quotes, onRemove, onEdit }: DraftProps) {
  return <QuotePopover quotes={quotes} onRemove={onRemove} onEdit={onEdit} />;
}

export function SentQuoteFollowups({ quotes }: { quotes?: QuoteFollowup[] }) {
  if (!quotes?.length) return null;
  return <QuotePopover quotes={quotes} sent />;
}

export function QuoteEditor({ quote, anchor, panel, onQuestion, onClose, onDismiss }: {
  quote: QuoteFollowup; anchor: QuoteAnchor; panel: HTMLElement;
  onQuestion: (question: string) => void; onClose: () => void; onDismiss: () => void;
}) {
  const editorRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [adjusted, setAdjusted] = useState({ left: anchor.left, top: anchor.bottom + EDGE });

  useLayoutEffect(() => {
    const box = editorRef.current?.getBoundingClientRect();
    if (!box) return;
    const bounds = panel.getBoundingClientRect();
    const messagesRect = panel.querySelector('.messages')?.getBoundingClientRect();
    const maxLeft = Math.max(EDGE, bounds.width - box.width - EDGE);
    const left = Math.max(EDGE, Math.min(anchor.left, maxLeft));
    const below = anchor.bottom + EDGE;
    const above = anchor.top - box.height - EDGE;
    // 若选段在阅读区内，尽量不压住底部输入区：先按阅读区底边判下方是否够放，不够则向上避让。
    const preferredBottom = messagesRect && anchor.bottom <= messagesRect.bottom - bounds.top + 2
      ? messagesRect.bottom - bounds.top
      : bounds.height;
    let top: number;
    if (below + box.height <= preferredBottom - EDGE) {
      top = below;
    } else if (above >= EDGE) {
      top = above;
    } else if (below + box.height <= bounds.height - EDGE) {
      top = below;
    } else {
      const spaceBelow = bounds.height - EDGE - anchor.bottom;
      const spaceAbove = anchor.top - EDGE;
      top = spaceAbove > spaceBelow ? EDGE : Math.max(EDGE, bounds.height - box.height - EDGE);
    }
    setAdjusted({ left, top });
  }, [quote.id, anchor.left, anchor.top, anchor.bottom, panel]);

  useEffect(() => {
    inputRef.current?.focus({ preventScroll: true });
  }, [quote.id]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.isComposing && event.keyCode !== 229 && event.composedPath().includes(panel)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [panel, onClose]);

  useEffect(() => {
    let armed = false;
    // 跳过挂载首帧（如点击编辑滚回原文时由程序触发的异步 scroll 事件），仅响应用户后续滚动。
    const raf = requestAnimationFrame(() => { armed = true; });
    const onPointerDown = (event: PointerEvent) => {
      if (editorRef.current && !event.composedPath().includes(editorRef.current)) onDismiss();
    };
    const onScroll = (event: Event) => {
      if (armed && event.target instanceof Element && event.target.classList.contains('messages')) onDismiss();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    panel.addEventListener('scroll', onScroll, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('pointerdown', onPointerDown, true);
      panel.removeEventListener('scroll', onScroll, true);
    };
  }, [panel, onDismiss]);

  return createPortal(<div class="quote-editor" ref={editorRef} data-testid="quote-editor" role="group" aria-label="引用追问"
    style={{ left: `${adjusted.left}px`, top: `${adjusted.top}px` }}>
    <div class="quote-editor-head"><span>所选文字</span><button type="button" class="icon-button" aria-label="关闭引用追问" onClick={onClose}><Icon name="close" size={14}/></button></div>
    <blockquote>{quote.text}</blockquote>
    <textarea ref={inputRef} class="field quote-question" data-testid="quote-question" aria-label="针对这段的追问" placeholder="针对这段的追问（可选）" title="Enter 保存到输入框 · Shift + Enter 换行" rows={2} value={quote.question} onInput={(event) => onQuestion(event.currentTarget.value)}
      onKeyDown={(event) => {
        // 逐条录入、汇总后统一提交：Enter 确认本条（等同「完成」，仅保存回底部输入框）不发送；Shift+Enter 换行；IME 组合态不拦截。
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
          event.preventDefault();
          onClose();
        }
      }} />
    <div class="quote-editor-actions"><button type="button" class="primary" onClick={onClose}>完成</button></div>
  </div>, panel);
}
