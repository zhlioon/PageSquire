// 模型候选自绘下拉（combobox/listbox 模式）——替换原生 datalist。
// 背景：原生 datalist 在输入框有值时只展开"以已填文字开头"的候选项且无法关闭过滤，
// 用户填了 m3.1-flash 后在下拉里看不到 m3。本组件：全部候选始终完整保留在列表中，
// 前缀匹配项排前并高亮匹配段，无匹配时显示「直接使用输入的名称」提示——绝不静默隐藏候选。
// 键盘（DESIGN.md「返回与焦点」）：↓/↑ 移动、Enter 选择、Esc 关闭（焦点返回触发按钮）、
// Home/End 首尾；可访问性：role=combobox + aria-expanded + aria-activedescendant + role=option。
// 样式用 tokens 语义角色（.ps-combo-*，见 shared/design/components.css），弹层阴影 --ps-shadow-pop。
import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { Icon } from './Icon';

export interface ModelNameComboboxProps {
  /** 输入框 id（FieldGroup 的 label for= 指向它） */
  id: string;
  value: string;
  /** 候选列表（调用方已去重）；为空时不显示触发按钮（无命中预设，直接自由输入） */
  candidates: ReadonlyArray<string>;
  /** 任意输入（打字或选择候选）都走这里 */
  onValue: (v: string) => void;
  placeholder?: string;
  invalid?: boolean;
  inputTestid?: string;
  triggerTestid?: string;
  popTestid?: string;
}

export function ModelNameCombobox({
  id,
  value,
  candidates,
  onValue,
  placeholder,
  invalid,
  inputTestid,
  triggerTestid,
  popTestid,
}: ModelNameComboboxProps) {
  const uid = useId();
  const [open, setOpen] = useState(false);
  /** 当前高亮（aria-activedescendant）的候选下标；-1 = 无 */
  const [activeIdx, setActiveIdx] = useState(-1);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const listId = `${uid}-list`;

  const typed = value.trim();
  const lower = typed.toLowerCase();
  // 命中项排前（保持原相对顺序），其余候选跟后——全部保留，绝不过滤掉。
  // 匹配是「包含」而非前缀：模型名多带厂商前缀（如 MiniMax-M3.1-Flash），
  // 用户输入 m3.1-flash / MiniMax-M3 均应命中对应候选（原生 datalist 亦为包含匹配）
  const isMatch = (c: string) => (lower ? c.toLowerCase().includes(lower) : false);
  const ordered = lower
    ? [...candidates.filter(isMatch), ...candidates.filter((c) => !isMatch(c))]
    : [...candidates];
  const matchCount = lower ? candidates.filter(isMatch).length : 0;
  const noMatch = !!lower && matchCount === 0;

  // 打开时高亮合理位置：有前缀命中 → 第一个命中项；否则首项（无命中时不高亮任何项）
  useEffect(() => {
    if (!open) return;
    setActiveIdx(matchCount > 0 ? 0 : -1);
  }, [open]);

  // 点外关闭（焦点仍在输入框；Esc 才回触发按钮）
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      for (const node of e.composedPath()) {
        if (node instanceof Element && rootRef.current?.contains(node)) return;
      }
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  // 焦点离开组件（Tab 到别处）即关闭弹层
  useEffect(() => {
    if (!open) return;
    const onFocusOut = (e: FocusEvent) => {
      if (!e.relatedTarget) return;
      if (rootRef.current?.contains(e.relatedTarget as Node)) return;
      setOpen(false);
    };
    rootRef.current?.addEventListener('focusout', onFocusOut);
    return () => rootRef.current?.removeEventListener('focusout', onFocusOut);
  }, [open]);

  function pick(name: string) {
    onValue(name);
    setOpen(false);
    setActiveIdx(-1);
    inputRef.current?.focus();
  }

  function openList() {
    if (!candidates.length) return;
    setOpen(true);
  }

  function onInputKeyDown(e: KeyboardEvent) {
    if (!candidates.length) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        return;
      }
      setActiveIdx((i) => Math.min(i + 1, ordered.length - 1));
    } else if (e.key === 'ArrowUp') {
      if (!open) return;
      e.preventDefault();
      setActiveIdx((i) => Math.max(i - 1, 0));
    } else if (e.key === 'Home' && open) {
      e.preventDefault();
      setActiveIdx(0);
    } else if (e.key === 'End' && open) {
      e.preventDefault();
      setActiveIdx(ordered.length - 1);
    } else if (e.key === 'Enter' && open && activeIdx >= 0 && ordered[activeIdx]) {
      e.preventDefault();
      pick(ordered[activeIdx]!);
    } else if (e.key === 'Escape' && open) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
      setActiveIdx(-1);
      // DESIGN.md「返回与焦点」：关闭后焦点返回触发处
      triggerRef.current?.focus();
    }
  }

  /** 渲染候选文本：命中段（含匹配位置，不限于开头）高亮（文字为主、强调色为辅） */
  function renderLabel(name: string) {
    const idx = lower ? name.toLowerCase().indexOf(lower) : -1;
    if (idx < 0) return <span>{name}</span>;
    return (
      <span>
        <span>{name.slice(0, idx)}</span>
        <span style={{ color: 'var(--ps-action-text)', fontWeight: 600 }}>{name.slice(idx, idx + typed.length)}</span>
        <span>{name.slice(idx + typed.length)}</span>
      </span>
    );
  }

  return (
    <div class="ps-combo" ref={rootRef}>
      <input
        ref={inputRef}
        class="field"
        type="text"
        id={id}
        data-testid={inputTestid}
        role="combobox"
        aria-expanded={candidates.length ? open : undefined}
        aria-controls={candidates.length ? listId : undefined}
        aria-activedescendant={open && activeIdx >= 0 ? `${listId}-opt-${activeIdx}` : undefined}
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-invalid={invalid ? 'true' : undefined}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        onInput={(e) => {
          onValue((e.target as HTMLInputElement).value);
          if (open) setActiveIdx(noMatch ? -1 : 0);
        }}
        onKeyDown={onInputKeyDown}
      />
      {candidates.length > 0 && (
        <button
          type="button"
          class="ps-combo-trigger"
          ref={triggerRef}
          data-testid={triggerTestid}
          aria-label="展开模型候选列表"
          aria-expanded={open}
          aria-controls={listId}
          aria-haspopup="listbox"
          title="展开模型候选列表"
          onClick={() => (open ? setOpen(false) : openList())}
          onKeyDown={(e) => {
            // 焦点在触发按钮上时 Esc 同样关闭弹层（焦点已在按钮，无需再移动）
            if (e.key === 'Escape' && open) {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            }
          }}
        >
          <Icon name="down" size={12} />
        </button>
      )}
      {open && candidates.length > 0 && (
        <ul class="ps-combo-pop" id={listId} role="listbox" data-testid={popTestid} aria-label="模型候选">
          {noMatch && (
            <li class="ps-combo-cap" role="presentation" data-testid="combo-no-match">
              未命中候选，将直接使用输入的名称「{typed}」
            </li>
          )}
          {matchCount > 0 && matchCount < ordered.length && (
            <li class="ps-combo-cap" role="presentation">匹配 {matchCount} 项</li>
          )}
          {ordered.map((name, i) => (
            <li
              key={name}
              id={`${listId}-opt-${i}`}
              role="option"
              aria-selected={i === activeIdx}
              class="ps-combo-opt"
              data-testid="combo-option"
              data-value={name}
              // 列表项不可聚焦（焦点保持在输入框，经 aria-activedescendant 表达高亮）
              tabindex={-1}
              onPointerDown={(e) => {
                // 先于输入框 blur 处理，否则弹层先卸载导致点击丢失
                e.preventDefault();
                pick(name);
              }}
              onMouseEnter={() => setActiveIdx(i)}
            >
              {renderLabel(name)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
