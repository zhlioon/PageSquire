// 浮窗布局记忆与计算：位置/宽度的视口夹紧、球锚点展开、标签页镜像（sessionStorage）。
// 镜像解决 chrome.storage 只能异步读的首帧问题：挂载瞬间同步恢复本标签页上次的
// 可见性与布局（F5 后仍在），刷新零闪现；跨页面/重启的持久记忆仍在 ps.ui。
//
// A3 迁移（2026-11）：面板改为 430px 宽、上下留边近全高形态（top:58/bottom:22 量级）；
// 收起态采用紧凑的纯图标 launcher，位置夹紧与展开锚点均按实际尺寸计算。
// 本文件新增宿主页滚动锁定（A3 已验收方案，自原型 a3.js setPageScrollLocked 逐行移植）。

export interface Pos {
  x: number;
  y: number;
}

/** 消息区阅读位置快照（U5b：收起/刷新后重开恢复；sid=会话 id，须一致才恢复） */
export interface ScrollMemo {
  sid: string;
  top: number;
  bottom: boolean;
}

/** 标签页 UI 快照：v=面板是否展开；ball/panel/w 为布局记忆，scroll 为阅读位置记忆；
 *  sid 为会话绑定标签页时本标签页绑定的会话 id */
export interface UiMirror {
  v: 0 | 1;
  ball?: Pos;
  panel?: Pos;
  w?: number;
  scroll?: ScrollMemo;
  /** 本标签页当前绑定的会话 id（perTab 开=当前会话解析依据；关=仅作"本页上次会话"记录）。
   *  借 sessionStorage 按 tab+origin 隔离：同标签页刷新/站内跳转继续原会话，
   *  跨 origin 整页跳转自然换新会话、跳回即恢复；undefined 经 JSON.stringify 自然清除该键 */
  sid?: string;
}

const MIRROR_KEY = '__pagesquire_ui__';

export const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** 面板宽度范围（U1：可拖拽调整；A3 默认宽 430） */
export const PANEL_MIN_W = 360;
/** 面板默认宽度（A3：--ps-panel-width 430px） */
export const PANEL_DEFAULT_W = 430;

/** 纯图标入口尺寸（与 styles.ts .launcher 的 --ps-control-default 一致） */
export const LAUNCHER_W = 36;
export const LAUNCHER_H = 36;

/** 面板显示高度（与 styles.ts .panel 的 height/min-height 一致）：A3 上下留边近全高
 *  （top:58 + bottom:22 量级 = 100vh-80px），极矮窗口保底 320px */
function panelHeight(): number {
  return Math.max(320, window.innerHeight - 80);
}

/** launcher 图标位置（左上角）夹紧到当前视口 */
export function clampBall(p: Pos): Pos {
  return {
    x: clamp(p.x, 8, window.innerWidth - LAUNCHER_W - 8),
    y: clamp(p.y, 8, window.innerHeight - LAUNCHER_H - 8),
  };
}

/** 面板位置（左上角）夹紧到当前视口：完整可见，不越界 */
export function clampPanelPos(p: Pos, pw: number): Pos {
  const w = Math.min(pw, window.innerWidth - 16);
  const h = panelHeight();
  return {
    x: clamp(p.x, 8, Math.max(8, window.innerWidth - w - 8)),
    y: clamp(p.y, 8, Math.max(8, window.innerHeight - h - 8)),
  };
}

/** 无记忆位置时的展开锚点：以球为锚点朝屏幕中心方向展开，并按实际宽度夹进视口 */
export function anchorForPanel(b: Pos, pw: number): Pos {
  const ph = panelHeight();
  const x = b.x > window.innerWidth / 2 ? b.x - pw + LAUNCHER_W : b.x;
  const y = b.y > window.innerHeight / 2 ? b.y - ph + LAUNCHER_H : b.y;
  return clampPanelPos({ x, y }, pw);
}

/** 默认 launcher 位置（右下角；A3 原型 right:27 bottom:29） */
export function defaultBallPos(): Pos {
  return {
    x: Math.max(8, window.innerWidth - LAUNCHER_W - 27),
    y: Math.max(8, window.innerHeight - LAUNCHER_H - 29),
  };
}

// ===================== 标签页镜像（sessionStorage，同步 API） =====================

/** 兼容旧格式（'0'/'1' 纯字符串）与 JSON 快照；页面上下文禁用存储时按无镜像处理 */
export function readUiMirror(): UiMirror | null {
  try {
    const raw = sessionStorage.getItem(MIRROR_KEY);
    if (!raw) return null;
    if (raw === '1') return { v: 1 };
    if (raw === '0') return { v: 0 };
    const m = JSON.parse(raw) as UiMirror;
    return m && (m.v === 0 || m.v === 1) ? m : null;
  } catch {
    return null;
  }
}

export function writeUiMirror(m: UiMirror): void {
  try {
    sessionStorage.setItem(MIRROR_KEY, JSON.stringify(m));
  } catch { /* ignore */ }
}

/** 增量更新镜像（读-改-写；sessionStorage 同步，无并发问题） */
export function updateUiMirror(patch: Partial<UiMirror>): void {
  writeUiMirror({ ...(readUiMirror() ?? { v: 0 }), ...patch });
}

/** 首帧宿主位置：镜像优先（刷新后零位移闪现）；无镜像 → 右下角占位 */
export function hostPosFromMirror(): Pos {
  const m = readUiMirror();
  const fallback = defaultBallPos();
  if (!m) return fallback;
  if (m.v === 1) {
    const w = m.w
      ? clamp(m.w, PANEL_MIN_W, Math.max(PANEL_MIN_W, window.innerWidth - 16))
      : PANEL_DEFAULT_W;
    if (m.panel) return clampPanelPos(m.panel, w);
    return anchorForPanel(m.ball ?? fallback, w);
  }
  return m.ball ? clampBall(m.ball) : fallback;
}

// ===================== 宿主页滚动锁定（A3 已验收方案） =====================
// 展开时锁住宿主滚动与阅读位置，收起/卸载/异常退出可靠恢复。
// 方案自 design-demos/2026-10-29/a3.js setPageScrollLocked 逐行移植：
// - 锁定：保存 html/body 内联样式（含 priority）→ html overflow:hidden（有滚动条时
//   scrollbar-gutter:stable 防横向跳动）+ body position:fixed;top:-y;left:-x;right:0
// - 解锁：恢复内联样式（scroll-behavior 留到最后，避免平滑滚动干扰恢复）+ scrollTo(x,y)
// - wheel/touchmove 在浮窗外 preventDefault（document 捕获、passive:false、Ctrl+滚轮放行）
// - 浮窗内部滚动区用 overscroll-behavior:contain（styles.ts）

type SavedStyleProp = [name: string, value: string, priority: string];

interface PageScrollLock {
  x: number;
  y: number;
  root: SavedStyleProp[];
  body: SavedStyleProp[];
  release: () => void;
}

let pageScrollLock: PageScrollLock | null = null;

function saveStyleProperties(style: CSSStyleDeclaration, names: string[]): SavedStyleProp[] {
  return names.map((name) => [name, style.getPropertyValue(name), style.getPropertyPriority(name)]);
}

function restoreStyleProperties(style: CSSStyleDeclaration, properties: SavedStyleProp[]): void {
  for (const [name, value, priority] of properties) {
    if (value) style.setProperty(name, value, priority);
    else style.removeProperty(name);
  }
}

/** 事件目标是否发生在书童浮窗内（Shadow DOM 重定向后目标是宿主 div 本身） */
function eventInsideHost(e: Event): boolean {
  const host = document.getElementById('__pagesquire_host__');
  const t = e.target as Node | null;
  return !!host && !!t && (host === t || host.contains(t));
}

export function setPageScrollLocked(locked: boolean): void {
  const root = document.documentElement;
  const body = document.body;
  if (!root || !body) return;
  if (locked) {
    if (pageScrollLock) return;
    // 浮窗外滚轮/触摸一律拦截（Ctrl+滚轮 = 页面缩放，放行）；浮窗内靠内部滚动区消化
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !eventInsideHost(e)) e.preventDefault();
    };
    const onTouchMove = (e: TouchEvent) => {
      if (e.touches.length === 1 && !eventInsideHost(e)) e.preventDefault();
    };
    document.addEventListener('wheel', onWheel, { capture: true, passive: false });
    document.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
    const release = () => {
      document.removeEventListener('wheel', onWheel, { capture: true });
      document.removeEventListener('touchmove', onTouchMove, { capture: true });
    };
    pageScrollLock = {
      x: window.scrollX,
      y: window.scrollY,
      root: saveStyleProperties(root.style, ['overflow', 'scrollbar-gutter', 'scroll-behavior']),
      body: saveStyleProperties(body.style, ['position', 'top', 'left', 'right', 'overflow']),
      release,
    };
    const hadScrollbar = window.innerWidth > root.clientWidth;
    if (hadScrollbar && getComputedStyle(root).scrollbarGutter === 'auto') {
      root.style.scrollbarGutter = 'stable';
    }
    root.style.overflow = 'hidden';
    body.style.position = 'fixed';
    body.style.top = `${-pageScrollLock.y}px`;
    body.style.left = `${-pageScrollLock.x}px`;
    body.style.right = '0';
    body.style.overflow = 'hidden';
  } else if (pageScrollLock) {
    const saved = pageScrollLock;
    pageScrollLock = null;
    saved.release();
    restoreStyleProperties(body.style, saved.body);
    // scroll-behavior 最后恢复：先以当前（默认/上次）行为 scrollTo 回阅读位置
    restoreStyleProperties(root.style, saved.root.filter(([name]) => name !== 'scroll-behavior'));
    window.scrollTo(saved.x, saved.y);
    restoreStyleProperties(root.style, saved.root.filter(([name]) => name === 'scroll-behavior'));
  }
}
