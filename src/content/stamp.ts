// 页面邮戳：发送时提取当前页快照（标题/URL/正文或选区）
// C3：如实记录提取方式（page/selection/failed）、实际字符数、是否截断；
// C4：网页框选并入引用清单后，选中文字由调用方（App）从清单计算并显式传入
//     （composeSelectionStampText：多条按加入先后空行连接、超限截断）；
// B 站观看页正文取焦点视频内容（标题/UP/简介），播放清单不进正文（见 biliFocusBodyText）。
import { Readability } from '@mozilla/readability';
import type { BiliStampState, PageSourceRecord, PageStamp, PageStampStructure, QuoteFollowup } from '../shared/types';
import { STAMP_TEXT_LIMIT } from '../shared/constants';
import { clampText } from '../shared/util';
import {
  formatSelectionContext, quoteSelectionBody, selectionsFromPage, SELECTION_SIDE_LIMIT, type SelectionStampBody,
} from '../shared/quote-followups';
import { isBiliWatchUrl, parseBiliUrl } from '../lib/bili-url';
import { normalizeSourceUrl } from '../lib/context';
import { extractPageStructure } from './page-structure';
import type { QuickAskCandidate } from './quick-ask-position';

/** 浮窗宿主 id（选区跟踪时用于排除面板内文本选择） */
const HOST_ID = '__pagesquire_host__';
const EDITABLE = 'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"]';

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

/** 只在需要显示按钮/快捷提问时读取位置。禁止把面板自身、密码及复制兜底的选区当成网页选段。
 *  返回值在 { text, x, y, url } 基础上带 rects（视口内可见行矩形，输入框选区为控件边界）
 *  与 range（普通选区的 Range 克隆，供快捷提问小窗滚动/缩放后重定位）——判定规则不变。 */
export function pageQuoteCandidate(): (QuickAskCandidate & { x: number; y: number }) | null {
  if (Date.now() < suppressTrackUntil) return null;
  const sel = window.getSelection();
  if (!sel || isPanelSelection(sel) || insideCopyHelper(sel.anchorNode) || insideCopyHelper(sel.focusNode)) return null;
  const field = document.activeElement;
  const inField = field instanceof HTMLTextAreaElement || field instanceof HTMLInputElement;
  if (inField && (field.type === 'password' || insideCopyHelper(field))) return null;
  const text = String(sel).trim();
  if (!text) return null;
  // 文本框内部选区没有 Range，用控件边界避让。普通选区沿首尾可见行定位，
  // 并克隆 Range 供小窗在滚动/缩放后重新取行矩形。
  const range = !inField && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : undefined;
  const rects = inField ? [field.getBoundingClientRect()] : sel.rangeCount ? [...sel.getRangeAt(0).getClientRects()] : [];
  const rows = rects.filter(r => r.width && r.height && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth);
  if (!rows.length) return null;
  const base = {
    text,
    rects: rows.map(r => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom })),
    ...(range ? { range } : {}),
    url: location.href,
  };
  const size = 24, gap = 8;
  const hostRect = document.getElementById(HOST_ID)?.getBoundingClientRect();
  const overlaps = (x: number, y: number, r: DOMRect) =>
    x < r.right && x + size > r.left && y < r.bottom && y + size > r.top;
  // 段落内优先利用行尾和段落空隙，避免把入口放到紧接选区的下一个字上。
  // 超长正文不再额外枚举整段字形，仅使用已取得的选区矩形。
  const context = sel.focusNode?.parentElement;
  let nearby: DOMRect[] = [];
  if (!inField && context && (context.textContent?.length ?? 0) < 8000) {
    const nearbyRange = document.createRange();
    nearbyRange.selectNodeContents(context);
    nearby = [...nearbyRange.getClientRects()];
  }
  let fallback: (QuickAskCandidate & { x: number; y: number }) | null = null;
  for (const edge of [rows[rows.length - 1]!, rows[0]!]) {
    const right = Math.min(innerWidth - size - gap, Math.max(gap, edge.right - size));
    const left = Math.max(gap, edge.left);
    for (const [x,y] of [
      [right, edge.top - gap - size], [right, edge.bottom + gap],
      [left, edge.top - gap - size], [left, edge.bottom + gap],
      [edge.right + gap, edge.top], [edge.left - gap - size, edge.top],
    ] as const) {
      if (x < 2 || x + size > innerWidth - 2 || y < 2 || y + size > innerHeight - 2) continue;
      if (rows.some(row => overlaps(x, y, row)) || (hostRect && overlaps(x, y, hostRect))) continue;
      const candidate = { ...base, x, y };
      if (nearby.every(row => !overlaps(x, y, row))) return candidate;
      fallback ??= candidate;
    }
  }
  return fallback;
}

/** 仅在主动打开提问小窗时，按选区的真实首尾节点短距离向外读，避免同词多次出现时定位到首处。
 *  不修改宿主选区，不读取输入控件的值，也不为普通划选扫描网页。 */
export function captureSelectionNearby(range?: Range): QuoteFollowup['nearby'] {
  const root = document.body;
  if (!range || range.collapsed || !root?.contains(range.commonAncestorContainer)) return;
  const skip = `${EDITABLE},#${HOST_ID},script,style,noscript,template,[hidden],[aria-hidden="true"]`;
  function read(boundary: Node, offset: number, before: boolean): string {
    const parent = boundary instanceof Element ? boundary : boundary.parentElement;
    if (!parent || parent.closest(skip)) return '';
    const walker = document.createTreeWalker(root);
    let node: Node | null = boundary;
    // 元素边界的 offset 指向两个子节点之间；往前读从前一棵子树末尾开始。
    if (boundary.nodeType !== Node.TEXT_NODE) {
      node = boundary.childNodes[offset - 1] ?? boundary;
      if (offset) while (node.lastChild) node = node.lastChild;
    }
    walker.currentNode = node;
    const next = () => before ? walker.previousNode() : walker.nextNode();
    if (boundary.nodeType !== Node.TEXT_NODE && (!before || !offset)) node = next();
    let text = '';
    // 限制遍历量，避免遇到大量非正文节点时卡住打开动作。
    for (let n = 0; node && text.length < SELECTION_SIDE_LIMIT && n < 512; n++, node = next()) {
      if (node.nodeType !== Node.TEXT_NODE || !node.parentElement || node.parentElement.closest(skip)) continue;
      const value = node.nodeValue ?? '';
      const part = node === boundary ? (before ? value.slice(0, offset) : value.slice(offset)) : value;
      const piece = (before ? part.slice(-SELECTION_SIDE_LIMIT) : part.slice(0, SELECTION_SIDE_LIMIT)).replace(/\s+/g, ' ').trim();
      if (!piece || !node.parentElement.checkVisibility({ visibilityProperty: true, opacityProperty: true })) continue;
      text = before ? `${piece} ${text}` : `${text} ${piece}`;
    }
    return (before ? text.trim().slice(-SELECTION_SIDE_LIMIT) : text.trim().slice(0, SELECTION_SIDE_LIMIT));
  }
  const before = read(range.startContainer, range.startOffset, true);
  const after = read(range.endContainer, range.endOffset, false);
  return before || after ? { before, after } : undefined;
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
function pageBodyCapture(forSelection: boolean): { text: string; structure?: PageStampStructure } | null {
  try {
    const clone = document.cloneNode(true) as Document;
    // 框选附带页面背景时，不把表单初始值或其他编辑区的未提交内容带入正文兜底。
    if (forSelection) clone.querySelectorAll(EDITABLE).forEach(el => el.remove());
    return pageBodyFromDocClone(clone, document);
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

export function captureStamp(selection?: SelectionStampBody | null, forSelection = false): PageStamp {
  const url = location.href;
  const title = (document.title || location.hostname || '未知页面').trim();
  // B 站观看页播放状态（WP2）：非观看页/取不到播放器为 null，字段整体不填
  const biliState = biliWatchState(url) ?? undefined;

  // C4：调用方显式传入的选中文字优先（网页框选并入引用清单后，选中文字由 App 从清单
  // 计算：多条按加入先后空行连接、超限截断，见 composeSelectionStampText；无 = 整页）。
  // 单条无追问时 selection 与现行逐字段一致（composeSelectionStampText 的截断口径同 clampText）。
  if (selection && selection.text.trim()) {
    return {
      title: selection.sourcePage?.title ?? title,
      url: selection.sourcePage?.url ?? url,
      text: selection.text,
      mode: 'selection',
      chars: selection.chars,
      truncated: selection.truncated,
      ...(biliState && (!selection.sourcePage || selection.sourcePage.url === url) ? { biliState } : {}),
    };
  }

  // B 站观看页：正文取焦点视频内容（播放清单不进正文）；选择器全缺失回退 Readability
  const focus = isBiliWatchUrl(url) ? biliFocusBodyText() : null;
  const capture = focus ? { text: focus } : pageBodyCapture(forSelection);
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

/** 在提交时一次组装消息邮戳和同轮正文记录。排队和立即发送使用同一份快照。 */
export function captureQuestion(quotes: QuoteFollowup[]): { stamp: PageStamp; record: PageSourceRecord | null } {
  const selection = quoteSelectionBody(quotes, STAMP_TEXT_LIMIT);
  const stamp = captureStamp(selection);
  if (selection) {
    if (!selectionsFromPage(quotes, location.href)) return { stamp, record: null };
    const record = pageRecordFromStamp(captureStamp(null, true));
    if (record) stamp.selectionHasPage = true;
    const context = formatSelectionContext(quotes);
    if (context) stamp.selectionContext = context;
    return { stamp, record };
  }
  const record = pageRecordFromStamp(stamp);
  // 普通提问仅在页面记录保存正文与结构，消息不重复保存。
  if (record) {
    stamp.text = '';
    delete stamp.structure;
  }
  return { stamp, record };
}
