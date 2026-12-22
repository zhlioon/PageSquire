import { useEffect, useRef, useState } from 'preact/hooks';
import { Logo } from '../shared/ui/Icon';
import { pageQuoteCandidate } from './stamp';
import type { QuickAskCandidate } from './quick-ask-position';

/** 只在选区附近显示入口。网页选择本身不聚焦、不写草稿，也不改动宿主选区。
 *  onAsk 收到整个候选（含定位信息），由接线方决定打开快捷提问小窗或其他动作。 */
export function PageQuoteButton({ onAsk }: { onAsk: (candidate: QuickAskCandidate) => void }) {
  const [candidate, setCandidate] = useState<ReturnType<typeof pageQuoteCandidate>>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    let held = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const hide = () => {
      clearTimeout(timer);
      setCandidate(null);
    };
    const cancel = () => {
      held = false;
      hide();
    };
    const schedule = () => {
      if (button.current?.matches(':focus')) return;
      hide();
      if (!held) timer = setTimeout(() => setCandidate(pageQuoteCandidate()), 160);
    };
    const start = (event: PointerEvent) => {
      if (button.current && event.composedPath().includes(button.current)) return;
      hide();
      held = event.button === 0 && !event.composedPath().includes(document.getElementById('__pagesquire_host__')!);
    };
    const end = () => {
      if (!held) return;
      held = false;
      schedule();
    };
    const key = (e: KeyboardEvent) => {
      if (!e.isComposing && e.key === 'Escape') cancel();
    };
    const events = new AbortController();
    const opts = { signal: events.signal, capture: true };
    document.addEventListener('selectionchange', schedule, opts);
    document.addEventListener('pointerdown', start, opts);
    document.addEventListener('pointerup', end, opts);
    document.addEventListener('pointercancel', cancel, opts);
    document.addEventListener('keydown', key, opts);
    document.addEventListener('contextmenu', cancel, opts);
    document.addEventListener('scroll', hide, opts);
    window.addEventListener('resize', cancel, opts);
    window.addEventListener('blur', cancel, opts);
    return () => {
      clearTimeout(timer);
      events.abort();
    };
  }, []);
  if (!candidate) return null;
  return <button type="button" ref={button} class="page-quote-button"
    aria-label="引用所选网页文字追问" title="追问" data-testid="btn-page-quote"
    style={{ left: candidate.x, top: candidate.y }}
    onPointerDown={event => event.preventDefault()}
    onBlur={() => setCandidate(null)}
    onClick={() => {
      setCandidate(null);
      if (candidate.url === location.href) onAsk(candidate);
    }}>
    <Logo size={15} />
  </button>;
}
