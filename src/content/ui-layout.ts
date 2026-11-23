// 浮窗布局记忆与计算：位置/宽度的视口夹紧、球锚点展开、标签页镜像（sessionStorage）。
// 镜像解决 chrome.storage 只能异步读的首帧问题：挂载瞬间同步恢复本标签页上次的
// 可见性与面板布局、全局球位的最新缓存（F5 后仍在），刷新零闪现；跨页面/重启的
// 持久记忆仍在 ps.ui。
//
// A3 迁移（2026-11）：面板改为 430px 宽、上下留边近全高形态（top:58/bottom:22 量级）；
// 收起态采用紧凑的纯图标 launcher，位置夹紧与展开锚点均按实际尺寸计算。
// 本文件新增宿主页滚动锁定（A3 已验收方案，自原型 a3.js setPageScrollLocked 逐行移植）。
import type { BallAnchor } from '../shared/types';

export type { BallAnchor };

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

/** 标签页 UI 快照：v=面板是否展开；ballA 为全局球位的本地即时缓存（见字段注释），
 *  panel/w 为本标签页独立的面板布局记忆，scroll 为阅读位置记忆；
 *  sids 为按页面 URL 绑定的会话 id（见字段注释） */
export interface UiMirror {
  v: 0 | 1;
  /** @deprecated 已废弃，只为旧格式迁移保留读取——新代码一律写 ballA（距边锚点）。
   *  旧版存视口左上坐标，挂载时被各页 clampBall 夹过的显示值回写覆盖，每经过一个更窄
   *  页面球单向缩一点、回宽页面不恢复（漂移根因）；读取处经 ballAnchorFromStored 归一兼容，
   *  ballA 优先 */
  ball?: Pos;
  /** 球位锚点（距边锚点，见 BallAnchor）：全局球位（ps.ui.ballPos）的本地即时缓存，不是独立
 *  记忆源——本页拖拽落点、跨标签页经 storage.onChanged 收到的全局球位都会刷新它，刷新快速
 *  路径（首帧同步读）拿到的永远是全局最新，不再回跳到本页拖动前的旧值；挂载/拖拽只写锚点
 *  不写夹紧后的显示坐标 */
  ballA?: BallAnchor;
  panel?: Pos;
  w?: number;
  scroll?: ScrollMemo;
  /** @deprecated 已废弃，只为旧格式迁移保留读取——新代码一律用 sids 与 pageKey/sidForPage/bindSidToPage。
   *  旧版把整个标签页绑到单一会话，同站跳转续用同一会话，上一个页面的上下文会串进下一个页面；
   *  现改为按页面 URL 绑定。升级后首次挂载由 migrateLegacySid 把它归到当前页面名下并清掉本键 */
  sid?: string;
  /** 按页面 URL 绑定的会话 id 列表（perTab 开=当前会话解析依据）。
   *  u=规范化 URL（href 去 hash），sid=绑定的会话 id；按绑定时间顺序，最近在尾；
   *  超 MAX_PAGE_BINDINGS 页清最旧。借 sessionStorage 按 tab 隔离：同标签页同 URL（刷新）续原会话，
   *  站内/跨站换 URL 即新会话，返回看过的页面恢复该页会话。 */
  sids?: Array<{ u: string; sid: string }>;
  /** 生成完成未读标记（D6：收起期间回答收尾时置位，点开面板清除——只表示"打开面板有新事项"，
   *  不区分来源）。借 sessionStorage 在刷新/站内跳转后保留：会话还在、事实没变，用户点开才清 */
  unread?: boolean;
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

// ===================== 球位锚点（距边记忆，根治视口坐标记忆的逐页夹紧漂移） =====================
// 旧方案存视口左上坐标 {x,y}：每页挂载按当前视口 clampBall（贴右缘的球在带滚动条的窄页面
// 被往里夹），夹过的显示值回写镜像/存储覆盖原记忆——同标签页每经过一个更窄页面球单向缩一点。
// 锚点改为每轴记「距较近边的距离 + 靠哪条边」：滚动条出现/消失（宽度 ±15px）、窗口尺寸变化
// 时贴边距离不变，球贴边不动，天然不漂。

/** 屏幕坐标 → 距边锚点：每轴取坐标 ≤ 视口中线 ? 近左/上 : 近右/下（边界归近侧，右下默认位恒落 r/b） */
export function toBallAnchor(p: Pos): BallAnchor {
  return {
    ax: p.x <= window.innerWidth / 2 ? p.x : window.innerWidth - p.x,
    axEdge: p.x <= window.innerWidth / 2 ? 'l' : 'r',
    ay: p.y <= window.innerHeight / 2 ? p.y : window.innerHeight - p.y,
    ayEdge: p.y <= window.innerHeight / 2 ? 't' : 'b',
  };
}

/** 距边锚点 → 当前视口的屏幕坐标（不夹紧，越界由调用方 clampBall 兜底——锚点跨视口还原
 *  时近边距离在小视口可能放不下球，夹紧只为显示，不得回写记忆） */
export function fromBallAnchor(a: BallAnchor): Pos {
  return {
    x: a.axEdge === 'l' ? a.ax : window.innerWidth - a.ax,
    y: a.ayEdge === 't' ? a.ay : window.innerHeight - a.ay,
  };
}

/** 归一化已存储的球位：接受锚点格式或旧 {x,y} 坐标格式（老用户升级后首次读取按当前视口
 *  一次性换算成锚点，下次拖拽自然落新格式，不做存储迁移写入）；形状异常返回 null */
export function ballAnchorFromStored(v: unknown): BallAnchor | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : null);
  const ax = num(o.ax);
  const ay = num(o.ay);
  if (ax !== null && ay !== null && (o.axEdge === 'l' || o.axEdge === 'r') && (o.ayEdge === 't' || o.ayEdge === 'b')) {
    return { ax, axEdge: o.axEdge, ay, ayEdge: o.ayEdge };
  }
  const x = num(o.x);
  const y = num(o.y);
  if (x !== null && y !== null) return toBallAnchor({ x, y }); // 旧坐标格式：按当前视口换算
  return null;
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

// ===================== 会话按页面绑定（镜像 sids） =====================

/** 按页面绑定条目上限（bindSidToPage 超出删最旧）：一个标签页的浏览过程里通常远达不到，
 *  封顶只为防 sessionStorage 无限增长；被挤掉的是最久没重新绑定的页面 */
export const MAX_PAGE_BINDINGS = 30;

/** 页面标识：href 去 hash（锚点跳转不算新内容，同一 key）；站内路由、换页即不同 key */
export function pageKey(href: string = location.href): string {
  const i = href.indexOf('#');
  return i >= 0 ? href.slice(0, i) : href;
}

/** 取某页面绑定的会话 id（无绑定或无镜像 → undefined） */
export function sidForPage(m: UiMirror | null, key: string): string | undefined {
  return m?.sids?.find((e) => e.u === key)?.sid;
}

/** 把会话绑到页面（写镜像）：sid=undefined 删该页条目；否则去重更新——同页先删旧条目再追加到尾
 *  （最近绑定在尾），超 MAX_PAGE_BINDINGS 删最旧 */
export function bindSidToPage(key: string, sid: string | undefined): void {
  const rest = (readUiMirror()?.sids ?? []).filter((e) => e.u !== key);
  const next = sid === undefined ? rest : [...rest, { u: key, sid }];
  updateUiMirror({
    sids: next.length > MAX_PAGE_BINDINGS ? next.slice(next.length - MAX_PAGE_BINDINGS) : next,
  });
}

/** 旧格式迁移（纯函数，幂等）：旧镜像用单值 sid 把整个标签页绑到一个会话。有旧 sid 就把它归到
 *  指定页面（默认当前页）名下并清掉旧键——老用户升级后，正开着的页面照旧续原会话，此后换页才开新会话。
 *  sids 已存在时仍以旧 sid 为准：新代码不再写 sid，两者并存只可能是降级到旧版后又升级，旧键是更晚的绑定。
 *  无旧 sid 时原样返回（调用方据此决定是否回写）。 */
export function migrateLegacySid(m: UiMirror, key: string = pageKey()): UiMirror {
  if (m.sid === undefined) return m;
  const next: UiMirror = {
    ...m,
    sids: [...(m.sids ?? []).filter((e) => e.u !== key), { u: key, sid: m.sid }],
  };
  delete next.sid; // undefined 经 JSON.stringify 自然清除该键；显式删是为让内存对象与新格式一致
  return next;
}

/** 挂载时调用一次：读镜像 → migrateLegacySid → 有变化才回写。须早于任何按页面解析会话的读取 */
export function migrateMirrorSid(): void {
  const m = readUiMirror();
  if (!m) return;
  const next = migrateLegacySid(m);
  if (next !== m) writeUiMirror(next);
}

/** 镜像球位字段 → 锚点（ballA 优先，旧 ball 坐标归一兼容；均无 → null）。
 *  归一后以锚点还原屏幕坐标再夹紧：锚点是记忆真源，clamp 只作用于显示 */
function ballPosFromMirror(m: UiMirror): Pos | null {
  const a = m.ballA ?? (m.ball ? ballAnchorFromStored(m.ball) : null);
  return a ? clampBall(fromBallAnchor(a)) : null;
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
    return anchorForPanel(ballPosFromMirror(m) ?? fallback, w);
  }
  return ballPosFromMirror(m) ?? fallback;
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
