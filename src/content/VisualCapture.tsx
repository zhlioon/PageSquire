import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { JSX } from 'preact';
import { Icon } from '../shared/ui/Icon';
import { encodeVisual, MAX_VISUALS, saveVisual, type VisualRect, type VisualRef } from '../shared/visual';
import { captureViewport } from './visual-page';
import { VisualImage } from './VisualImages';

// 坐标始终相对于冻结画面；浏览器缩放或窗口变动时同步缩放选框，最后按截图原始分辨率裁切。
type Area = VisualRect & { annotation: string };
type Point = { x: number; y: number };
type Drag = { id: number; start: Point; area?: Area; handle: string };
const clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(x, b));
const position = (r: VisualRect) => ({
  left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.width * 100 + '%', height: r.height * 100 + '%',
});
const handles = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

/** 跳过浮窗、页面外壳和近乎覆盖整个窗口的容器，保留可见部分。 */
function smartRect(point: Point, view: DOMRect): VisualRect | null {
  for (const el of document.elementsFromPoint(point.x * view.width, point.y * view.height)) {
    if (el.id === '__pagesquire_host__' || el === document.body || el === document.documentElement) continue;
    const rect = el.getBoundingClientRect();
    const x = clamp(rect.left / view.width), y = clamp(rect.top / view.height);
    const width = clamp(rect.right / view.width) - x, height = clamp(rect.bottom / view.height) - y;
    if (width * view.width < 8 || height * view.height < 8) continue;
    if (width * height < .92 || el.matches('img,video,canvas,iframe,svg')) return { x, y, width, height };
  }
  return null;
}

function adjust(area: Area, handle: string, dx: number, dy: number): Area {
  if (handle === 'move') {
    return { ...area, x: clamp(area.x + dx, 0, 1 - area.width), y: clamp(area.y + dy, 0, 1 - area.height) };
  }
  const right = area.x + area.width, bottom = area.y + area.height;
  const x = handle.includes('w') ? clamp(area.x + dx, 0, right - .005) : area.x;
  const y = handle.includes('n') ? clamp(area.y + dy, 0, bottom - .005) : area.y;
  return {
    ...area, x, y,
    width: (handle.includes('e') ? clamp(right + dx, x + .005) : right) - x,
    height: (handle.includes('s') ? clamp(bottom + dy, y + .005) : bottom) - y,
  };
}

export function VisualCapture({ offset, warning, onFinish, onCancel }: {
  offset: number; warning: string; onFinish: (entries: VisualRef[]) => void; onCancel: (error?: string) => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const drag = useRef<Drag | null>(null);
  const [frozen, setFrozen] = useState<{ url: string; blob: Blob; width: number; height: number }>();
  const [areas, setAreas] = useState<Area[]>([]);
  const [active, setActive] = useState(-1);
  const [hover, setHover] = useState<VisualRect | null>(null);
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [error, setError] = useState('');
  const [top, setTop] = useState(false);
  const selected = areas[active];
  const full = offset + areas.length >= MAX_VISUALS;

  useLayoutEffect(() => {
    let alive = true;
    void (async () => {
      try {
        const url = await captureViewport();
        if (!alive) return;
        const blob = await (await fetch(url)).blob();
        const bitmap = await createImageBitmap(blob);
        const { width, height } = bitmap;
        bitmap.close();
        if (alive) setFrozen({ url, blob, width, height });
      } catch (e) {
        if (alive) onCancel(e instanceof Error ? e.message : '截图失败，请刷新后重试。');
      }
    })();
    return () => { alive = false; };
  }, []);

  useLayoutEffect(() => {
    if (discard) stage.current?.querySelector<HTMLButtonElement>('[data-resume]')?.focus();
    else if (frozen && selected) field.current?.focus({ preventScroll: true });
    else stage.current?.focus({ preventScroll: true });
  }, [active, discard, frozen]);

  function cancel() {
    if (busy) return;
    if (discard) setDiscard(false);
    else if (areas.some(area => area.annotation.trim())) setDiscard(true);
    else onCancel();
  }

  async function finish() {
    if (!frozen || busy || !areas.length || discard) return;
    setBusy(true);
    setError('');
    try {
      const entries: VisualRef[] = [];
      for (const area of areas) {
        const rect = {
          x: area.x * frozen.width, width: area.width * frozen.width,
          y: area.y * frozen.height, height: area.height * frozen.height,
        };
        const ref = await saveVisual(await encodeVisual(frozen.blob, '网页截图', rect));
        entries.push({ ...ref, restricted: true, annotation: area.annotation.trim() });
      }
      onFinish(entries);
    } catch (e) {
      setError(e instanceof Error ? e.message : '处理失败，请重新框选。');
      setBusy(false);
    }
  }

  function update(area: Area, index = active) {
    setAreas(prev => prev.map((item, i) => i === index ? area : item));
  }

  function add(rect: VisualRect) {
    if (full) return;
    setAreas([...areas, { ...rect, annotation: '' }]);
    setActive(areas.length);
    setTop(rect.y + rect.height / 2 > .5);
    setHover(null);
    setError('');
  }

  function pointer(e: JSX.TargetedPointerEvent<HTMLDivElement>) {
    if (!frozen || busy || discard || !e.isTrusted || !e.isPrimary) return;
    const view = e.currentTarget.getBoundingClientRect();
    const point = { x: clamp((e.clientX - view.left) / view.width), y: clamp((e.clientY - view.top) / view.height) };
    const target = e.target as HTMLElement;
    if (e.type === 'pointerdown') {
      if (e.button !== 0) return;
      e.preventDefault();
      const box = target.closest<HTMLElement>('[data-area]');
      const index = Number(box?.dataset.area);
      if (box) setActive(index);
      else if (full || selected) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = { id: e.pointerId, start: point, area: areas[index], handle: target.dataset.handle || 'move' };
      setHover(null);
      return;
    }
    const held = drag.current;
    if (!held) {
      if (!selected && !full && e.type === 'pointermove') {
        setHover(target.closest('[data-area]') ? null : smartRect(point, view));
        if (point.y < .16) setTop(false);
        else if (point.y > .84) setTop(true);
      }
      return;
    }
    if (held.id !== e.pointerId) return;
    const end = e.type === 'pointerup';
    if (end) drag.current = null;
    const { start, area, handle } = held;
    const dx = point.x - start.x, dy = point.y - start.y;
    if (area) {
      const next = adjust(area, handle, dx, dy);
      update(next);
      if (end) {
        setTop(next.y + next.height / 2 > .5);
        field.current?.focus();
      }
      return;
    }
    const small = Math.abs(dx) * view.width < 4 || Math.abs(dy) * view.height < 4;
    const rect = small ? smartRect(start, view) : {
      x: Math.min(start.x, point.x), y: Math.min(start.y, point.y), width: Math.abs(dx), height: Math.abs(dy),
    };
    if (!end) setHover(rect);
    else if (rect) add(rect);
    else setError('请拖动鼠标框选区域。');
  }

  function keyboard(e: JSX.TargetedKeyboardEvent<HTMLDivElement>) {
    if (!e.isTrusted || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
      return;
    }
    if (e.key === 'Tab') {
      const controls = [e.currentTarget, ...e.currentTarget.querySelectorAll<HTMLElement>('button:enabled, textarea:enabled, [data-area][tabindex="0"]')];
      const i = controls.indexOf(e.target as HTMLElement);
      e.preventDefault();
      controls[(i + (e.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
      return;
    }
    if (!frozen || busy || discard || e.target instanceof HTMLButtonElement) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (e.target instanceof HTMLTextAreaElement) void finish();
      else if (e.target instanceof HTMLElement && e.target.dataset.area) setActive(Number(e.target.dataset.area));
      else if (!selected && !full) add({ x: .25, y: .25, width: .5, height: .5 });
      else field.current?.focus();
    }
    if (e.target instanceof HTMLTextAreaElement || !selected || !e.key.startsWith('Arrow')) return;
    e.preventDefault();
    const dx = (e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0) * 4 / innerWidth;
    const dy = (e.key === 'ArrowUp' ? -1 : e.key === 'ArrowDown' ? 1 : 0) * 4 / innerHeight;
    update(adjust(selected, e.shiftKey ? 'se' : 'move', dx, dy));
  }

  return (
    <div ref={stage} class="visual-capture" role="dialog" tabIndex={-1} aria-modal="true" aria-label="截图注释"
      data-testid="visual-capture" onKeyDown={keyboard} onWheel={e => {
        if (!e.ctrlKey && !(e.target instanceof HTMLTextAreaElement)) e.preventDefault();
        e.stopPropagation();
      }}>
      {frozen && <>
        <VisualImage src={frozen.url} alt="当前网页截图" fit="fill" />
        <div class="visual-stage" data-testid="visual-stage"
          onPointerDown={pointer} onPointerMove={pointer} onPointerUp={pointer}
          onPointerCancel={() => { drag.current = null; setHover(null); }}>
          {hover && <div class="visual-area hover" style={position(hover)} />}
          {areas.map((area, i) => (
            <div class={`visual-area${i === active ? ' active' : ''}`} key={i} style={position(area)}
              data-area={i} tabIndex={0} role="button" aria-label={`图 ${offset + i + 1}，按方向键移动，Shift 加方向键调整大小`}>
              <span class="visual-number">{offset + i + 1}</span>
              {i === active && handles.map(h => (
                <span key={h} data-handle={h} style={{
                  left: h.includes('w') ? '0' : h.includes('e') ? '100%' : '50%',
                  top: h.includes('n') ? '0' : h.includes('s') ? '100%' : '50%', cursor: h + '-resize',
                }} />
              ))}
            </div>
          ))}
        </div>
      </>}
      <div class={`visual-bar${top ? ' top' : ''}`}>
        {(error || warning) && <span role="alert">{error || warning}</span>}
        {discard ? <div class="visual-tools">
          放弃本次框选和注释？
          <button class="secondary" data-resume onClick={() => setDiscard(false)}>继续编辑</button>
          <button class="primary" onClick={() => onCancel()}>放弃</button>
        </div> : <>
          {selected && (
            <div class="visual-tools">
              图 {offset + active + 1}
              <textarea ref={field} class="field" rows={2} aria-label="区域注释" placeholder="添加注释或问题（选填）"
                disabled={busy} value={selected.annotation}
                onInput={e => update({ ...selected, annotation: e.currentTarget.value })} />
              <button class="icon-button" disabled={busy} title="移除区域" aria-label="移除区域" onClick={() => {
                setAreas(areas.filter((_, i) => i !== active)); setActive(-1); setError('');
              }}><Icon name="close" /></button>
            </div>
          )}
          <div class="visual-tools">
            {!selected && <span>{frozen ? '单击选取元素，拖动自由框选，或按 Enter 创建选框' : '正在截取当前画面…'}</span>}
            <button class="text-button" disabled={busy} onClick={cancel}>取消</button>
            {selected && !full && (
              <button class="secondary" disabled={busy} onClick={() => setActive(-1)}>继续框选</button>
            )}
            {!!areas.length && (
              <button class="primary" data-testid="visual-done" disabled={busy} onClick={e => { if (e.isTrusted) void finish(); }}>
                {busy ? '处理中…' : '完成'}
              </button>
            )}
          </div>
        </>}
      </div>
    </div>
  );
}
