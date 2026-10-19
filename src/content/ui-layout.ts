// 浮窗布局记忆与计算：位置/宽度的视口夹紧、球锚点展开、标签页镜像（sessionStorage）。
// 镜像解决 chrome.storage 只能异步读的首帧问题：挂载瞬间同步恢复本标签页上次的
// 可见性与布局（F5 后仍在），刷新零闪现；跨页面/重启的持久记忆仍在 ps.ui。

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

/** 面板宽度范围（U1：可拖拽调整） */
export const PANEL_MIN_W = 360;
/** 面板默认宽度 */
export const PANEL_DEFAULT_W = 400;

/** 面板显示高度（与 styles.ts .panel 的 height 一致） */
function panelHeight(): number {
  return Math.min(620, window.innerHeight - 40);
}

/** 悬浮球位置夹紧到当前视口 */
export function clampBall(p: Pos): Pos {
  return { x: clamp(p.x, 8, window.innerWidth - 54), y: clamp(p.y, 8, window.innerHeight - 54) };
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
  const x = b.x > window.innerWidth / 2 ? b.x - pw + 46 : b.x;
  const y = b.y > window.innerHeight / 2 ? b.y - ph + 46 : b.y;
  return clampPanelPos({ x, y }, pw);
}

/** 默认悬浮球位置（右下角） */
export function defaultBallPos(): Pos {
  return { x: Math.max(8, window.innerWidth - 66), y: Math.max(8, window.innerHeight - 66) };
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
