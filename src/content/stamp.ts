// 页面邮戳：发送时提取当前页快照（标题/URL/正文或选区）
// C3：如实记录提取方式（page/selection/failed）、实际字符数、是否截断；
// C4：网页框选并入引用清单后，选中文字由调用方（App）从清单计算并显式传入
//     （composeSelectionStampText：多条按加入先后空行连接、超限截断）；
// B 站观看页正文取焦点视频内容（标题/UP/简介），播放清单不进正文（见 biliFocusBodyText）。
import { Readability } from '@mozilla/readability';
import type { BiliStampState, PageSourceRecord, PageStamp, PageStampStructure } from '../shared/types';
import { STAMP_TEXT_LIMIT, SELECTION_TTL_MS } from '../shared/constants';
import { clampText } from '../shared/util';
import type { SelectionStampBody } from '../shared/quote-followups';
import { isBiliWatchUrl, parseBiliUrl } from '../lib/bili-url';
import { normalizeSourceUrl } from '../lib/context';
import { extractPageStructure } from './page-structure';

/** 浮窗宿主 id（选区跟踪时用于排除面板内文本选择） */
const HOST_ID = '__pagesquire_host__';

/** 书童自身动作（复制兜底的临时 textarea 选区等）之后忽略 selectionchange 的窗口（毫秒） */
const SUPPRESS_TRACK_MS = 1000;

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

// ===== 网页选区「落定」跟踪（A1/A2）=====
// stamp.ts 不再保存「最近一次选区」：只判定选区何时落定并通知 App，由 App 把落定的
// 选中文字加入「引用」清单（内容脚本内存，按标签页保存，含 TTL）。captureStamp 改为
// 由调用方显式传入选中文字（没有 = 整页），所有读选中文字的地方口径一致地走清单。

type SelectionSettledListener = (text: string) => void;

const settledListeners = new Set<SelectionSettledListener>();
/** 按住拖选进行中（pointerdown → pointerup）：期间 selectionchange 不落定，松开时一次落定 */
let pointerHeld = false;
/** 非按住方式（键盘 Shift+方向键、网页脚本设置选区）：选区停止变化 300ms 后落定 */
const SETTLE_DEBOUNCE_MS = 300;
let settleTimer: ReturnType<typeof setTimeout> | null = null;

/** 当前的网页选区文字：面板内划选（C1）、复制兜底的临时选区（C2）不算；
 *  去首尾空白后为空的选区不算（C3），其余任意长度都算（C4 宿主页输入框划选维持现状）。
 *  注意不得按 isCollapsed/rangeCount 提前排除：宿主页 textarea/input 内的划选不进
 *  document 选区模型（Selection 对象是折叠的），但 String(sel) 仍返回控件内选区文字
 *  （Chrome 兼容行为，现行框选依赖它）；点击清空选区时 String(sel) 为空串，由 C3 兜住。 */
function pageSelectionText(): string | null {
  const sel = window.getSelection();
  if (!sel) return null;
  if (isPanelSelection(sel) || insideCopyHelper(sel.anchorNode) || insideCopyHelper(sel.focusNode)) return null;
  const text = String(sel).trim();
  return text || null;
}

/** 以此刻的网页选区落定一次：清掉挂起的 debounce，通知全部订阅者（空选区不通知）。 */
function settleCurrentSelection(): void {
  if (settleTimer) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  if (Date.now() < suppressTrackUntil) return; // 复制兜底等书童自身动作的屏蔽窗
  const text = pageSelectionText();
  if (!text) return;
  for (const l of settledListeners) l(text);
}

/** 非按住方式：选区停止变化 300ms 后落定（每次 selectionchange 重置计时）。 */
function scheduleSettle(): void {
  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = setTimeout(() => {
    settleTimer = null;
    settleCurrentSelection();
  }, SETTLE_DEBOUNCE_MS);
}

function onPointerDown(e: PointerEvent): void {
  if (e.button !== 0) return; // 只认主键/触摸/笔的按下
  if (settleTimer) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  pointerHeld = true;
  // A2 稳健性：按住状态丢失（鼠标在浏览器窗口外松开等）在下一次按下时复位，并按当时的
  // 网页选区落定一次——已进清单的同段文字由 App 去重，不会重复添加
  settleCurrentSelection();
}

function onPointerUp(): void {
  if (!pointerHeld) return;
  pointerHeld = false;
  settleCurrentSelection(); // 拖选松开的那一刻以当时选区落定（A1）
}

function onPointerCancel(): void {
  if (!pointerHeld) return;
  pointerHeld = false;
  scheduleSettle(); // 拖选被系统打断（触摸滚动等）：复位后按 debounce 落定当时选区
}

function onWindowBlur(): void {
  if (!pointerHeld) return;
  pointerHeld = false;
  settleCurrentSelection(); // A2 稳健性：窗口失焦复位按住状态并落定一次
}

/** 订阅「网页选区落定」：落定＝按住划选松开的那一刻（非按住方式为选区停止变化 300ms 后）。
 *  按住拖选过程中不通知（中途停顿再继续也不拆成两条）；面板内划选、复制兜底的临时选区、
 *  空选区不落定。返回退订函数。 */
export function subscribeSelectionSettled(cb: SelectionSettledListener): () => void {
  settledListeners.add(cb);
  return () => {
    settledListeners.delete(cb);
  };
}

/** 清掉网页当前的选区高亮（B4：移除网页选中条目时调用，避免一松开鼠标又被加回来）。 */
export function clearLiveSelection(): void {
  try {
    window.getSelection()?.removeAllRanges();
  } catch { /* ignore */ }
}

/** 当前生效的选区 TTL：默认 SELECTION_TTL_MS；可被 documentElement 的 data-ps-sel-ttl
 *  属性覆盖（毫秒）——content script 在 isolated world，测试无法注入 JS 变量，
 *  DOM 属性是两个 world 共享的桥梁，仅供自动化注入时间控制。 */
export function selectionTtlMs(): number {
  const raw = document.documentElement.getAttribute('data-ps-sel-ttl');
  if (raw === null) return SELECTION_TTL_MS; // 注意 Number(null)===0，必须先判空
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : SELECTION_TTL_MS;
}

/** 初始化选区跟踪（落定判定）：selectionchange 驱动非按住方式的 debounce 落定；
 *  pointerdown/up/cancel 与窗口失焦驱动按住拖选的松开落定与状态复位。 */
export function initSelectionTracker(): void {
  document.addEventListener('selectionchange', () => {
    if (Date.now() < suppressTrackUntil) return; // 复制兜底等书童自身动作的屏蔽窗
    if (pointerHeld) return; // 按住拖选进行中不落定（A2：松开时一次落定）
    scheduleSettle();
  });
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('pointerup', onPointerUp, true);
  document.addEventListener('pointercancel', onPointerCancel, true);
  window.addEventListener('blur', onWindowBlur);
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

export function captureStamp(selection?: SelectionStampBody | null): PageStamp {
  const url = location.href;
  const title = (document.title || location.hostname || '未知页面').trim();
  // B 站观看页播放状态（WP2）：非观看页/取不到播放器为 null，字段整体不填
  const biliState = biliWatchState(url) ?? undefined;

  // C4：调用方显式传入的选中文字优先（网页框选并入引用清单后，选中文字由 App 从清单
  // 计算：多条按加入先后空行连接、超限截断，见 composeSelectionStampText；无 = 整页）。
  // 单条无追问时 selection 与现行逐字段一致（composeSelectionStampText 的截断口径同 clampText）。
  if (selection && selection.text.trim()) {
    return {
      title,
      url,
      text: selection.text,
      mode: 'selection',
      chars: selection.chars,
      truncated: selection.truncated,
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
