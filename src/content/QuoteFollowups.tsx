import { useEffect, useRef, useState } from 'preact/hooks';
import type { QuoteFollowup } from '../shared/types';
import { Icon } from '../shared/ui/Icon';

const ACTION_WIDTH = 104;
const ACTION_HEIGHT = 32;
const EDGE = 8;

interface QuoteSelection {
  text: string;
  sourceMid?: string;
  left: number;
  top: number;
}

function findSource(node: Node): HTMLElement | null {
  const element = node instanceof Element ? node : node.parentElement;
  return element?.closest<HTMLElement>('[data-quote-source]') ?? null;
}

function getRootSelection(root: ShadowRoot): Selection | null {
  return (root as ShadowRoot & { getSelection?(): Selection | null }).getSelection?.() ?? document.getSelection();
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
  const visibleRect = Array.from(range.getClientRects()).find(
    (rect) => rect.width && rect.top < scrollBounds.bottom && rect.bottom > scrollBounds.top,
  );
  if (!visibleRect) return null;

  const bounds = panel.getBoundingClientRect();
  const above = visibleRect.top - bounds.top - ACTION_HEIGHT - EDGE;
  const below = visibleRect.bottom - bounds.top + EDGE;
  return {
    text,
    sourceMid: source.dataset.sourceMid,
    left: Math.max(EDGE, Math.min(visibleRect.left - bounds.left, panel.clientWidth - ACTION_WIDTH - EDGE)),
    top: Math.max(EDGE, Math.min(above >= scrollBounds.top - bounds.top ? above : below, panel.clientHeight - ACTION_HEIGHT - EDGE)),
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
  onQuestion: (id: string, question: string) => void;
}

export function ComposerQuoteFollowups({ quotes, onRemove, onQuestion }: DraftProps) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const visibleQuotes = showAll ? quotes : quotes.slice(0, 2);

  if (!quotes.length) return null;
  return (
    <div class="composer-quotes" data-testid="composer-quotes" aria-label="引用追问">
      <div class="quote-list-label" aria-live="polite">已引用 {quotes.length} 段</div>
      <ul class="quote-list" aria-label="待发送的引用">
        {visibleQuotes.map((quote) => (
          <li key={quote.id} class="quote-row" data-testid="composer-quote-row">
            <div class="quote-row-head">
              <button
                type="button"
                class="quote-expand"
                data-testid="btn-quote-expand"
                aria-expanded={expanded === quote.id}
                onClick={() => setExpanded((current) => current === quote.id ? null : quote.id)}
              >
                <Icon name="message" size={14} />
                <span>{quote.text}</span>
                <Icon name="down" size={12} />
              </button>
              <button
                type="button"
                class="icon-button quote-remove"
                data-testid="btn-quote-remove"
                aria-label={`移除引用：${quote.text.slice(0, 40)}`}
                onClick={() => onRemove(quote.id)}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
            {expanded === quote.id ? (
              <div class="quote-row-detail">
                <blockquote>{quote.text}</blockquote>
                <textarea
                  class="field quote-question"
                  data-testid="quote-question"
                  rows={2}
                  aria-label="针对这段的追问"
                  placeholder="针对这段的追问（可选）"
                  value={quote.question}
                  onInput={(event) => onQuestion(quote.id, event.currentTarget.value)}
                />
              </div>
            ) : quote.question.trim() && <p class="quote-question-summary">{quote.question}</p>}
          </li>
        ))}
      </ul>
      {quotes.length > 2 && (
        <button
          type="button"
          class="text-button quote-show-all"
          data-testid="btn-quote-show-all"
          aria-expanded={showAll}
          onClick={() => setShowAll((current) => !current)}
        >
          {showAll ? '收起部分引用' : `查看全部 ${quotes.length} 段`}
        </button>
      )}
    </div>
  );
}

export function SentQuoteFollowups({ quotes }: { quotes?: QuoteFollowup[] }) {
  if (!quotes?.length) return null;
  return (
    <details class="sent-quotes" data-testid="sent-quotes">
      <summary>已引用 {quotes.length} 段</summary>
      <ul class="quote-list">
        {quotes.map((quote) => (
          <li key={quote.id}>
            <blockquote>{quote.text}</blockquote>
            {quote.question.trim() && <p>{quote.question}</p>}
          </li>
        ))}
      </ul>
    </details>
  );
}
