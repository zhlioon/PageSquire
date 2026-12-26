// 共享线性图标体系 —— 与 A3 原型同一组 24×24 path（stroke 1.6）。
// 关键动作优先配文字；纯图标按钮必须给中文 aria-label（见 IconButton）。
import type { JSX } from 'preact';

const PATHS: Record<string, string> = {
  plus: 'M12 5v14M5 12h14',
  capture: 'M3 8V4h5m8 0h5v4m0 8v4h-5M8 20H3v-4M7 8h10v8H7z',
  image: 'M3 4h18v16H3zM3 17l5-5 4 4 4-5 5 6M10 9a1.5 1.5 0 1 1-3 0 1.5 1.5 0 1 1 3 0',
  chevron: 'm9 5 7 7-7 7',
  down: 'm6 9 6 6 6-6',
  up: 'M12 19V5m-6 6 6-6 6 6',
  minus: 'M5 12h14',
  history: 'M3 11a9 9 0 1 1 2.5 6.2M3 4v7h7M12 7v5l3 2',
  close: 'm6 6 12 12M18 6 6 18',
  back: 'm12 5-7 7 7 7M5 12h14',
  copy: 'M9 9h11v11H9zM5 15H3V3h12v2',
  save: 'M5 3h14v18l-7-4-7 4z',
  check: 'm5 12 4 4L19 6',
  source:
    'M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-3 3M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l3-3',
  video: 'm10 8 6 4-6 4zM3 5h18v14H3z',
  article: 'M6 3h12v18H6zM9 7h6M9 11h6M9 15h4',
  message: 'M21 15a4 4 0 0 1-4 4H7l-4 3V7a4 4 0 0 1 4-4h10a4 4 0 0 1 4 4z',
  tasks: 'M9 3h6v4H9zM6 5H4v16h16V5h-2M8 12l2 2 5-5M8 18h8',
  settings:
    'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M9 3h6l1 3 3 1 2 5-2 5-3 1-1 3H9l-1-3-3-1-2-5 2-5 3-1z',
  pin: 'm16 3 5 5-5 3-2 5-3-3-6 6M4 20l3-3M8 5l3-2 5 5-2 3-6-6z',
  arrow: 'M5 12h14m-5-5 5 5-5 5',
  refresh: 'M20 7v5h-5M4 17v-5h5M6 7a7 7 0 0 1 11-2l3 3M4 16l3 3a7 7 0 0 0 11-2',
  edit: 'm16 3 5 5-12 12-6 1 1-6L16 3zM14 5l5 5',
  folder: 'M3 6h7l2 3h9v11H3V6z',
  alert: 'M12 3 2 21h20L12 3zM12 9v5M12 17h.01',
  stop: 'M6 6h12v12H6z',
  clock: 'M12 8v4l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0',
  dots: '',
};
PATHS.dots = '__dots__'; // 特例：更多按钮为三个实心圆，见 Icon 渲染分支

export type IconName = keyof typeof PATHS;

export function Icon({
  name,
  size = 18,
  ...rest
}: { name: IconName; size?: number } & Omit<JSX.SVGAttributes<SVGSVGElement>, 'size'>) {
  if (name === 'dots') {
    return (
      <svg
        viewBox="0 0 24 24"
        width={size}
        height={size}
        fill="currentColor"
        aria-hidden="true"
        {...rest}
      >
        <circle cx="5" cy="12" r="1.5" />
        <circle cx="12" cy="12" r="1.5" />
        <circle cx="19" cy="12" r="1.5" />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      {...rest}
    >
      <path d={PATHS[name] ?? PATHS.message} />
    </svg>
  );
}

/** 书童 LOGO：朱砂双页（验收稿 logo-a2.svg，512 viewBox 等比缩放） */
export function Logo({ size = 24, ...rest }: { size?: number } & Omit<JSX.SVGAttributes<SVGSVGElement>, 'size'>) {
  return (
    <svg
      viewBox="0 0 512 512"
      width={size}
      height={size}
      fill="var(--ps-action-primary, #b83c36)"
      aria-hidden="true"
      {...rest}
    >
      <path d="M80 100h76c30 0 58 11 80 30v268c-22-19-50-30-80-30H80V100Z" />
      <path d="M276 130c22-19 50-30 80-30h76v260l-80 60v-52h-76V130Z" />
    </svg>
  );
}
