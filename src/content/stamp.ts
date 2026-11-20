// 页面邮戳：发送时提取当前页快照（标题/URL/正文或选区）
// C3：如实记录提取方式（page/selection/failed）、实际字符数、是否截断；
// C4：发送时若页面存在非平凡选区（≥SELECTION_MIN_CHARS），正文以选区为主；
// B 站观看页正文取焦点视频内容（标题/UP/简介），播放清单不进正文（见 biliFocusBodyText）。
import { Readability } from '@mozilla/readability';
import type { BiliStampState, PageStamp } from '../shared/types';
import { STAMP_TEXT_LIMIT, SELECTION_MIN_CHARS, SELECTION_TTL_MS } from '../shared/constants';
import { clampText } from '../shared/util';
import { isBiliWatchUrl, parseBiliUrl } from '../lib/bili-url';

/** 浮窗宿主 id（选区跟踪时用于排除面板内文本选择） */
const HOST_ID = '__pagesquire_host__';

let lastSelection: { text: string; at: number } | null = null;

function selectionInsidePanel(node: Node | null): boolean {
  let cur: Node | null = node;
  while (cur) {
    if (cur instanceof Element && cur.id === HOST_ID) return true;
    cur = cur.parentNode;
  }
  return false;
}

/** 初始化选区跟踪：记录页面上最近一次非平凡选区（面板内选择不算）。
 *  背景：用户选中正文后再点击浮窗输入框，document 选区会被移到输入框内——
 *  发送时 window.getSelection() 拿不到原选区，因此持续跟踪最近一次页面选区。 */
export function initSelectionTracker(): void {
  document.addEventListener('selectionchange', () => {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0) return;
    if (selectionInsidePanel(sel.anchorNode) || selectionInsidePanel(sel.focusNode)) return;
    const text = String(sel);
    if (text.trim().length >= SELECTION_MIN_CHARS) {
      lastSelection = { text: text.trim(), at: Date.now() };
    }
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

/** 当前有效选区：实时选区（面板外，不设 TTL——它就是"此刻"的）优先；
 *  其次最近跟踪到的页面选区，但仅在 TTL 内生效（陈旧选区不得永远覆盖整页正文）。 */
function effectiveSelection(): string | null {
  const sel = window.getSelection();
  if (sel && !selectionInsidePanel(sel.anchorNode)) {
    const live = String(sel).trim();
    if (live.length >= SELECTION_MIN_CHARS) return live;
  }
  if (
    lastSelection &&
    lastSelection.text.length >= SELECTION_MIN_CHARS &&
    Date.now() - lastSelection.at <= selectionTtlMs()
  ) {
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

/** 页面正文提取：克隆文档并剔除浮窗宿主与 script/style，避免面板文字/代码文本混入邮戳 */
function pageBodyText(): string {
  try {
    const docClone = document.cloneNode(true) as Document;
    docClone.getElementById?.(HOST_ID)?.remove();
    docClone.querySelectorAll('script,style,noscript').forEach((el) => el.remove());
    const article = new Readability(docClone).parse();
    const fromReadability = article?.textContent?.trim() ?? '';
    if (fromReadability) return fromReadability;
    return (docClone.body?.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
  } catch {
    return '';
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
  const text = (isBiliWatchUrl(url) ? biliFocusBodyText() : null) ?? pageBodyText();
  // C3：两种途径都拿不到正文 → 如实标记 failed，不再伪装成有正文
  if (!text) {
    return { title, url, text: '', mode: 'failed', chars: 0, truncated: false, ...(biliState ? { biliState } : {}) };
  }
  return {
    title,
    url,
    text: clampText(text, STAMP_TEXT_LIMIT),
    mode: 'page',
    chars: text.length,
    truncated: text.length > STAMP_TEXT_LIMIT,
    ...(biliState ? { biliState } : {}),
  };
}
