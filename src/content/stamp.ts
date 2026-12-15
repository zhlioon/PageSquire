// 页面邮戳：发送时提取当前页快照（标题/URL/正文或选区）
// C3：如实记录提取方式（page/selection/failed）、实际字符数、是否截断；
// C4：发送时若页面存在有效选区（去首尾空白后非空，任意长度都算），正文以选区为主；
// B 站观看页正文取焦点视频内容（标题/UP/简介），播放清单不进正文（见 biliFocusBodyText）。
import { Readability } from '@mozilla/readability';
import type { BiliStampState, PageSourceRecord, PageStamp, PageStampStructure } from '../shared/types';
import { STAMP_TEXT_LIMIT, SELECTION_TTL_MS } from '../shared/constants';
import { clampText } from '../shared/util';
import { isBiliWatchUrl, parseBiliUrl } from '../lib/bili-url';
import { normalizeSourceUrl } from '../lib/context';
import { extractPageStructure } from './page-structure';

/** 浮窗宿主 id（选区跟踪时用于排除面板内文本选择） */
const HOST_ID = '__pagesquire_host__';

/** 书童自身动作（复制兜底的临时 textarea 选区等）之后忽略 selectionchange 的窗口（毫秒） */
const SUPPRESS_TRACK_MS = 1000;

let lastSelection: { text: string; at: number } | null = null;
/** >Date.now() 期间忽略 selectionchange（复制兜底等书童自身动作的屏蔽窗） */
let suppressTrackUntil = 0;

/** 复制兜底（App.copyText 的 textarea+execCommand 路径）专用：该路径会临时插入 textarea
 *  并全选来复制，是书童自己的动作；走兜底前调用，屏蔽随后约 1 秒内的选区跟踪，
 *  防止程序选区被记成网页框选。 */
export function suppressSelectionTracking(): void {
  suppressTrackUntil = Date.now() + SUPPRESS_TRACK_MS;
}

/** 沿 composed tree 向上找宿主：普通节点沿 parentNode，到 ShadowRoot 改走 .host。
 *  面板内容在开放 Shadow DOM 里，只沿 parentNode 到片段根即断、永远到不了宿主元素。 */
function selectionInsidePanel(node: Node | null): boolean {
  let cur: Node | null = node;
  while (cur) {
    if (cur instanceof Element && cur.id === HOST_ID) return true;
    cur = cur instanceof ShadowRoot ? cur.host : cur.parentNode;
  }
  return false;
}

/** 选区端点落在复制兜底的临时 textarea（data-ps-copy-helper 标记）里 */
function insideCopyHelper(node: Node | null): boolean {
  const el = node instanceof Element ? node : node?.parentElement;
  return !!el?.closest('[data-ps-copy-helper]');
}

/** 面板内文本控件（底部输入框/消息编辑框/引用追问输入等 textarea/input）的划选：
 *  表单控件的内部选区不进 document 选区模型，window.getSelection() 的
 *  anchorNode/focusNode 不一定落在控件里——改看面板 shadowRoot 当前聚焦控件是否为
 *  textarea/input 且有非折叠选区。只取 shadowRoot.activeElement：在 root 里取得到的
 *  元素本身就在面板内；取不到（焦点在宿主页、面板未开）本规则直接不适用——
 *  宿主页自己输入框里的划选维持既有行为（会被当作网页框选记录），不得以
 *  document.activeElement 回退代替（宿主页控件并非面板内，回退会把它的划选误判掉）。 */
function selectionInPanelTextControl(): boolean {
  const active = document.getElementById(HOST_ID)?.shadowRoot?.activeElement;
  if (!(active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement)) return false;
  return active.selectionStart !== active.selectionEnd;
}

/** getComposedRanges 形状（较新 Chromium 才有；缺失时退回端点沿树判定） */
type ComposedSelection = Selection & {
  getComposedRanges?: (options?: { shadowRoots?: ShadowRoot[] }) => Range[];
};

/** 节点是否在 root 的树内（沿 composed tree 上溯到 root 即真；出根到文档即假） */
function nodeUnderRoot(node: Node | null, root: ShadowRoot): boolean {
  let cur: Node | null = node;
  while (cur) {
    if (cur === root) return true;
    cur = cur instanceof ShadowRoot ? cur.host : cur.parentNode;
  }
  return false;
}

/** 该 document 选区是否属于面板内部。三层判定：
 *  1) 端点沿 composed tree 落在面板内（部分引擎/形态下 anchorNode 直落 Shadow DOM）；
 *  2) 当前聚焦控件是面板内 textarea/input 且有非折叠选区；
 *  3) Chromium 对面板内（Shadow DOM 内）划选会把 document 选区端点重定向到文档根
 *     （anchorNode=<html>，两端的 parentNode 都是 null），但 String(sel) 仍返回面板文字——
 *     必须经 getComposedRanges 拿真实端点，才能判定制选点是否在面板内。 */
function isPanelSelection(sel: Selection | null): boolean {
  if (!sel) return false;
  if (selectionInsidePanel(sel.anchorNode) || selectionInsidePanel(sel.focusNode)) return true;
  if (selectionInPanelTextControl()) return true;
  const root = document.getElementById(HOST_ID)?.shadowRoot;
  if (!root) return false;
  const range = (sel as ComposedSelection).getComposedRanges?.({ shadowRoots: [root] })?.[0];
  if (!range) return false;
  return nodeUnderRoot(range.startContainer, root) && nodeUnderRoot(range.endContainer, root);
}

type SelectionListener = (text: string | null) => void;

const selectionListeners = new Set<SelectionListener>();
let notifyRaf = 0;
let ttlTimer: ReturnType<typeof setTimeout> | null = null;
/** 上次通知给订阅者的文本；undefined = 尚未通知过任何值 */
let lastNotified: string | null | undefined;

/** 通知订阅者当前有效选区（含 TTL 过期变 null）；文本没变不通知 */
function notifySelectionListeners(): void {
  const text = effectiveSelection();
  if (lastNotified !== undefined && lastNotified === text) return;
  lastNotified = text;
  for (const l of selectionListeners) l(text);
}

/** 拖动划选会连发 selectionchange：requestAnimationFrame 合并到一帧，一次计算一次通知 */
function scheduleSelectionNotify(): void {
  if (notifyRaf) return;
  notifyRaf = requestAnimationFrame(() => {
    notifyRaf = 0;
    notifySelectionListeners();
  });
}

/** 按 lastSelection 的 TTL 到点主动通知订阅者（到期后 effectiveSelection 变 null，
 *  界面提示随之消失）。定时器实现可能略早于到期触发，未到期就补一拍再查。 */
function armSelectionTtlTimer(): void {
  if (ttlTimer) clearTimeout(ttlTimer);
  ttlTimer = null;
  if (!lastSelection) return;
  const remaining = lastSelection.at + selectionTtlMs() - Date.now();
  ttlTimer = setTimeout(() => {
    ttlTimer = null;
    if (lastSelection && Date.now() - lastSelection.at < selectionTtlMs()) {
      armSelectionTtlTimer(); // 定时器早于到期：再补一拍
      return;
    }
    notifySelectionListeners();
  }, Math.max(0, remaining) + 15);
}

/** 订阅"当前有效选区"变化：文本变化即通知（含 TTL 过期变 null），立即回放一次当前值。
 *  供界面「已框选 N 字」提示使用；stamp 本身不引入界面代码。返回退订函数。 */
export function subscribeEffectiveSelection(cb: SelectionListener): () => void {
  selectionListeners.add(cb);
  cb(effectiveSelection());
  armSelectionTtlTimer();
  return () => {
    selectionListeners.delete(cb);
  };
}

/** 取消使用框选的文字：清掉记住的选区并清掉实时选区（removeAllRanges），
 *  之后发送按整页（mode='page'）。 */
export function clearTrackedSelection(): void {
  lastSelection = null;
  if (ttlTimer) {
    clearTimeout(ttlTimer);
    ttlTimer = null;
  }
  try {
    window.getSelection()?.removeAllRanges();
  } catch { /* ignore */ }
  notifySelectionListeners();
}

/** 初始化选区跟踪：记录页面上最近一次页面选区（面板内选择不算，任意长度都记）。
 *  背景：用户选中正文后再点击浮窗输入框，document 选区会被移到输入框内——
 *  发送时 window.getSelection() 拿不到原选区，因此持续跟踪最近一次页面选区。 */
export function initSelectionTracker(): void {
  document.addEventListener('selectionchange', () => {
    if (Date.now() < suppressTrackUntil) return; // 复制兜底等书童自身动作的屏蔽窗
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || isPanelSelection(sel) || insideCopyHelper(sel.anchorNode) || insideCopyHelper(sel.focusNode)) {
      // 面板内划选/选区清空也可能改变"当前有效选区"（如实时选区消失回落到记住的选区），仍要通知
      scheduleSelectionNotify();
      return;
    }
    const text = String(sel).trim();
    // 去首尾空白后非空即算（任意长度生效）；全是空白/换行的选区忽略
    if (text) {
      lastSelection = { text, at: Date.now() };
      armSelectionTtlTimer();
    }
    scheduleSelectionNotify();
  });
}

/** 当前生效的选区 TTL：默认 SELECTION_TTL_MS；可被 documentElement 的 data-ps-sel-ttl
 *  属性覆盖（毫秒）——content script 在 isolated world，测试无法注入 JS 变量，
 *  DOM 属性是两个 world 共享的桥梁，仅供自动化注入时间控制。 */
function selectionTtlMs(): number {
  const raw = document.documentElement.getAttribute('data-ps-sel-ttl');
  if (raw === null) return SELECTION_TTL_MS; // 注意 Number(null)===0，必须先判空
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : SELECTION_TTL_MS;
}

/** 当前有效选区：实时选区（面板外，不设 TTL——它就是"此刻"的；面板内划选不算）优先；
 *  其次最近跟踪到的页面选区，但仅在 TTL 内生效（陈旧选区不得永远覆盖整页正文）。 */
function effectiveSelection(): string | null {
  const sel = window.getSelection();
  if (
    sel &&
    !isPanelSelection(sel) &&
    !insideCopyHelper(sel.anchorNode) &&
    !insideCopyHelper(sel.focusNode)
  ) {
    const live = String(sel).trim();
    if (live) return live;
  }
  if (lastSelection && Date.now() - lastSelection.at <= selectionTtlMs()) {
    return lastSelection.text;
  }
  return null;
}

/** B 站观看页的焦点视频正文：标题 + UP 主名 + 完整简介。
 *  背景：稍后再看等列表内嵌播放页（/list/watchlater?bvid=…）上 Readability 会把左侧
 *  播放清单（24 条标题+播放量）当正文，当前视频的标题/UP/完整简介整丢，AI 把播放页
 *  误判成"列表页"。改为直读播放页信息区 DOM，播放清单不进正文。
 *  选择器实测（无头+登录态）：标题 .video-info-title（h1 兜底）、简介 .desc-info-text
 *  （折叠是 CSS 效果，DOM 里全文完整）、UP 主名 .up-name。
 *  全缺失（移动版/番剧页/DOM 改版）→ 返回 null，回退 Readability 老路。 */
function biliFocusBodyText(): string | null {
  const title =
    document.querySelector('.video-info-title')?.textContent?.trim() ||
    document.querySelector('h1')?.textContent?.trim() ||
    '';
  const up = document.querySelector('.up-name')?.textContent?.trim() || '';
  const desc = document.querySelector('.desc-info-text')?.textContent?.trim() || '';
  if (!title && !up && !desc) return null;
  return [
    ...(title ? [`标题：${title}`] : []),
    ...(up ? [`UP 主：${up}`] : []),
    ...(desc ? [`简介：${desc}`] : []),
  ].join('\n');
}

/** 播放器元素的运行时形状：bwp-video 是 B 站自研播放器的 custom element，
 *  DOM 类型上不是 HTMLVideoElement，但同样暴露 paused/currentTime/duration（实测可读） */
interface PlayableLike {
  paused: boolean;
  currentTime: number;
  duration: number;
}

/** B 站观看页播放状态：URL 解析视频定位（bvid/分P）+ video 元素读播放进度。
 *  只在 bvid 与可用的 video 元素（时长有限值）齐备时返回，否则字段整体不填——
 *  SW 侧页面状态块按"字段缺失即省略"处理，不输出残缺行。 */
function biliWatchState(url: string): BiliStampState | null {
  const ref = parseBiliUrl(url);
  if (!ref?.bvid) return null; // 番剧 ep/ss 入口无 bvid：状态块从简（不填，正文仍走焦点提取/回退）
  const video = document.querySelector('video, bwp-video') as PlayableLike | null;
  // 直播/播放器未就绪：duration 非有限值或为 0，无可靠进度可言
  if (!video || !Number.isFinite(video.duration) || video.duration <= 0) return null;
  const title =
    document.querySelector('.video-info-title')?.textContent?.trim() ||
    document.querySelector('h1')?.textContent?.trim() ||
    '';
  if (!title) return null;
  return {
    title,
    bvid: ref.bvid,
    page: ref.page,
    playing: !video.paused,
    position: Math.floor(video.currentTime || 0),
    duration: Math.floor(video.duration),
  };
}

/** MediaWiki 系站点的章节「编辑」控件（新版皮肤 .mw-editsection、旧版皮肤 .editsection）：
 *  未登录访客的每个标题旁都挂着「[编辑]」链接。Readability 清理可疑短块时会把这种
 *  「标题文字短 + 块内带链接」的标题包裹层判定为低权重块，连同标题一起删掉——
 *  wiki 类长文因此大纲为空、正文混入控件文字。在解析前的克隆文档里移除该控件
 *  （它是页面交互件，本不属于正文；只按这两个类名定点移除，不动标题里的普通链接）。 */
const WIKI_EDIT_SECTION_SELECTOR = '.mw-editsection,.editsection';

/** pageBodyCapture 的主体（导出仅供 harness 回归测试以同一口径驱动，生产上只读活动文档）：
 *  docClone 为待解析的文档克隆；structureDoc 为结构提取用文档——克隆剔除 script 后
 *  JSON-LD 随之丢失，lead 等结构信息须从原始活动文档只读读取（见 page-structure.ts 头注）。 */
export function pageBodyFromDocClone(
  docClone: Document,
  structureDoc: Document,
): { text: string; structure?: PageStampStructure } | null {
  docClone.getElementById?.(HOST_ID)?.remove();
  docClone.querySelectorAll('script,style,noscript').forEach((el) => el.remove());
  docClone.querySelectorAll(WIKI_EDIT_SECTION_SELECTOR).forEach((el) => el.remove());
  const article = new Readability(docClone).parse();
  const fromReadability = article?.textContent?.trim() ?? '';
  if (fromReadability && article) {
    let structure: PageStampStructure | undefined;
    try {
      structure = extractPageStructure(structureDoc, {
        title: article.title ?? '',
        content: article.content ?? '',
        textContent: fromReadability,
        ...(article.excerpt ? { excerpt: article.excerpt } : {}),
      });
    } catch {
      /* 结构提取失败不影响正文 */
    }
    return { text: fromReadability, ...(structure ? { structure } : {}) };
  }
  const fallback = (docClone.body?.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
  return fallback ? { text: fallback } : null;
}

/** 页面正文提取：克隆文档并剔除浮窗宿主与 script/style，避免面板文字/代码文本混入邮戳；
 *  同时定点移除 MediaWiki 章节编辑控件（见 WIKI_EDIT_SECTION_SELECTOR，否则标题会被
 *  Readability 连带清掉）。正文口径不变（Readability textContent）；结构信息（章节大纲/
 *  页面简介）从原始活动文档只读提取（克隆剔除 script 后 JSON-LD 会丢失，见
 *  page-structure.ts），提取失败不影响正文。 */
function pageBodyCapture(): { text: string; structure?: PageStampStructure } | null {
  try {
    return pageBodyFromDocClone(document.cloneNode(true) as Document, document);
  } catch {
    return null;
  }
}

/** inspect_page（WP4）：播放清单条目（标题+播放量+当前播放标记）。
 *  稍后再看等列表内嵌播放页实测为 .action-list-item（内部 .singlep-list-item-inner，
 *  当前项带 siglep-active 类；标题在 .info .title 的 title 属性里含全文，播放量 .views）；
 *  普通播放页另有 .play-list-item 形态，取不到前者时兼容。
 *  注意不能用 [class*="play"] 找播放量——会先命中条目内 .playing-gif（空文本）。 */
export function inspectPlaylist(): Array<{ title: string; play: string; active: boolean }> {
  let els = [...document.querySelectorAll('.action-list-item')];
  if (els.length === 0) els = [...document.querySelectorAll('.play-list-item')];
  const items: Array<{ title: string; play: string; active: boolean }> = [];
  for (const el of els) {
    const titleEl = el.querySelector('.info .title, .title');
    const title = (titleEl?.getAttribute('title') || titleEl?.textContent || '').trim();
    if (!title) continue; // 结构不符的条目跳过，不让残缺条目混进结果
    const play = (el.querySelector('.views')?.textContent ?? '').replace(/\s+/g, '').replace(/播放$/, '');
    const active =
      !!el.querySelector('.siglep-active') || /(^|\s)(active|selected)(\s|$)/i.test(String(el.className));
    items.push({ title, play, active });
  }
  return items;
}

/** inspect_page（WP4）：当前视频互动数据（播放/点赞/投币/收藏/转发，页面展示原文如"1.2万"）。
 *  选择器实测：播放 .video-info-detail-list .view-text（.view 兜底）；点赞/投币/收藏/转发
 *  .video-like/.video-coin/.video-fav/.video-share。全部取不到返回 null（非B站播放页）。 */
export function inspectVideoStats(): {
  view: string;
  like: string;
  coin: string;
  fav: string;
  share: string;
} | null {
  const txt = (sel: string) => document.querySelector(sel)?.textContent?.replace(/\s+/g, '').trim() ?? '';
  const view = txt('.video-info-detail-list .view-text') || txt('.video-info-detail-list .view');
  const like = txt('.video-like');
  const coin = txt('.video-coin');
  const fav = txt('.video-fav');
  const share = txt('.video-share');
  if (!view && !like && !coin && !fav && !share) return null;
  return { view, like, coin, fav, share };
}

/** 发送时从整页邮戳组装页面正文记录（R2）：正文 = 邮戳 text（≤STAMP_TEXT_LIMIT，含截断说明），
 *  章节区间以截断后的文本为坐标系收口（起点超出上限的章节丢弃、末章 end 收口；不足 2 章不保留
 *  大纲）。选区/失败邮戳返回 null（无页面记录）。 */
export function pageRecordFromStamp(stamp: PageStamp): PageSourceRecord | null {
  if (stamp.mode !== 'page' || !stamp.text) return null;
  const st = stamp.structure;
  const sections = st?.outline
    ?.filter((s) => s.start < stamp.text.length)
    .map((s) => ({ ...s, end: Math.min(s.end, stamp.text.length) }))
    .filter((s) => s.end > s.start);
  return {
    url: stamp.url,
    key: normalizeSourceUrl(stamp.url),
    title: stamp.title,
    text: stamp.text,
    chars: stamp.chars ?? stamp.text.length,
    truncated: !!stamp.truncated,
    capturedAt: Date.now(),
    ...(sections && sections.length >= 2 ? { outline: sections } : {}),
    ...(st?.lead ? { lead: st.lead } : {}),
    ...(st?.leadSource ? { leadSource: st.leadSource } : {}),
    leadInBody: st?.leadInBody ?? false,
    ...(st?.subtitle ? { subtitle: st.subtitle } : {}),
  };
}

export function captureStamp(): PageStamp {
  const url = location.href;
  const title = (document.title || location.hostname || '未知页面').trim();
  // B 站观看页播放状态（WP2）：非观看页/取不到播放器为 null，字段整体不填
  const biliState = biliWatchState(url) ?? undefined;

  // C4：选区优先
  const selText = effectiveSelection();
  if (selText) {
    return {
      title,
      url,
      text: clampText(selText, STAMP_TEXT_LIMIT),
      mode: 'selection',
      chars: selText.length,
      truncated: selText.length > STAMP_TEXT_LIMIT,
      ...(biliState ? { biliState } : {}),
    };
  }

  // B 站观看页：正文取焦点视频内容（播放清单不进正文）；选择器全缺失回退 Readability
  const focus = isBiliWatchUrl(url) ? biliFocusBodyText() : null;
  const capture = focus ? { text: focus } : pageBodyCapture();
  const text = capture?.text ?? '';
  // C3：两种途径都拿不到正文 → 如实标记 failed，不再伪装成有正文
  if (!capture || !text) {
    return { title, url, text: '', mode: 'failed', chars: 0, truncated: false, ...(biliState ? { biliState } : {}) };
  }
  return {
    title,
    url,
    text: clampText(text, STAMP_TEXT_LIMIT),
    mode: 'page',
    chars: text.length,
    truncated: text.length > STAMP_TEXT_LIMIT,
    ...(capture.structure ? { structure: capture.structure } : {}),
    ...(biliState ? { biliState } : {}),
  };
}
