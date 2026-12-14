// 页面结构提取（纯函数，可独立打包）：章节大纲 + 页面简介（导语）+ 副标题。
// 只依赖传入参数、不读全局、不碰 chrome；供 captureStamp 调用，也可用 esbuild 打包后
// 注入真实网页直接调用（验收口径）。
//
// 参数约定：
// - doc 为原始活动文档（Readability 解析用的克隆文档在 parse 前已剔除 script，JSON-LD 会
//   随之丢失，因此结构信息从这份原始文档读取）。函数对 doc 只读使用：不修改/挂载任何现有
//   节点，大纲偏移计算用 doc.createElement 建立的分离容器承载 article.content，不进文档树。
// - article 为 @mozilla/readability 的 parse() 结果（title/content/textContent/excerpt）。
//   正文偏移坐标系 = 传入的 textContent（captureStamp 以 trim() 后的字符串作为正文/邮戳文本）；
//   容器文本与之逐字节一致（同一 HTML 片段的确定性解析），仅去首尾空白的偏移差会被校正。
import type { OutlineSection, PageStampStructure } from '../shared/types';

/** Readability 结果中结构提取用到的字段（避免依赖其类型导出） */
export interface PageArticleInput {
  title: string;
  content: string;
  textContent: string;
  excerpt?: string;
}

const HEADING_SELECTOR = 'h1,h2,h3,h4,h5,h6';
/** 章节判定：一个标题算合格章节需同时满足
 *  ①去空白后 2–80 字符；②与下一个合格标题（或文末）之间的正文 ≥ 150 字符；
 *  ③不命中垃圾词正则（真实网页正文尾部/侧栏的「发现更多」「相关推荐」类导航标题）；
 *  ④与文章标题相同或互相包含的不算（那是标题本身）。合格章节 ≥ 2 个才保留大纲。 */
const CHAPTER_TITLE_MIN = 2;
const CHAPTER_TITLE_MAX = 80;
const CHAPTER_MIN_BODY = 150;
const CHAPTER_MIN_COUNT = 2;
const CHAPTER_JUNK_RE = /更多|相关|推荐|延伸|热门|评论|分享|点赞|为你推荐|发现|阅读|点击|扫码|关注|下载|APP|责任编辑|返回|广告|图源|来源|声明|举报|版权|登录|注册/i;

/** 页面简介块候选排除：作者/日期行 */
const BYLINE_RE = /作者|责编|编辑|记者|来源|浏览量|字号|点击|关注|分享|发布时间|责任编辑/;
/** 作者行排除词只对 ≤40 字的短文本生效：更长的文本视为正文，不因含「来源/记者/编辑」等词被排除（B1） */
const BYLINE_SHORT_MAX = 40;
/** 日期/时间行（B1）：去掉首部分隔符与空白后，整行是日期、时间或「N 秒/分钟/小时/天/周/月/年前」形态 */
const DATE_TIME_LINE_RE = new RegExp(
  '^(?:'
  + '\\d{4}[-/年]\\d{1,2}[-/月]\\d{1,2}日?(?:\\s*\\d{1,2}:\\d{2}(?::\\d{2})?)?'
  + '|\\d{1,2}[-/]\\d{1,2}\\s*\\d{1,2}:\\d{2}'
  + '|\\d{1,2}:\\d{2}(?::\\d{2})?'
  + '|\\d+\\s*(?:秒钟?|分钟|小时|天|周|个月|月|年)前'
  + ')$',
);
function isDateTimeLine(text: string): boolean {
  const stripped = text.replace(/^[\s·•|｜\-—]+/, '');
  return stripped.length > 0 && DATE_TIME_LINE_RE.test(stripped);
}
/** 简介块的 class/id 关键词（命中者优先） */
const LEAD_CLASS_RE = /summary|abstract|lead|intro|desc|brief|digest|standfirst|dek|subtitle|导语|摘要|简介|提要|导读/i;
/** 站点口号词（实测不少站点的 og:description 是口号） */
const SLOGAN_RE = /官网|首页|门户网站|客户端|高品质|致力于|为您提供/;
/** 简介/副标题统一排除：规范化后最小长度 */
const LEAD_MIN_CHARS = 15;
/** 页面简介块自身直接含的字符数范围 */
const LEAD_BLOCK_MIN = 10;
const LEAD_BLOCK_MAX = 600;
/** lead 输出上限 */
const LEAD_MAX_CHARS = 600;
/** 副标题输出上限 */
const SUBTITLE_MAX_CHARS = 200;
/** 末尾「分隔符 + 短站名」的剥除：尾段最长 20 字（再剥仍成立则继续，至多 3 段） */
const TAIL_SITE_RE = /[-_｜—]\s*[^-_｜—]{1,20}$/;
/** 简介/正文第一段定位用：正文规范化前缀长度 */
const BODY_HEAD_MATCH = 30;
/** 书童浮窗宿主（活动文档上做简介块扫描时排除面板自身的宿主元素） */
const HOST_ID = '__pagesquire_host__';

/** 供块级子孙判定用的选择器：候选块内部不得再含这些块级元素（只允许行内内容） */
const BLOCK_CHILDREN_SELECTOR =
  'p,div,section,article,aside,header,footer,main,nav,ul,ol,li,table,thead,tbody,tr,td,th,blockquote,pre,figure,figcaption,form,h1,h2,h3,h4,h5,h6';

/** 归一化（比较用）：去掉全部空白字符 */
function norm(text: string): string {
  return text.replace(/\s+/g, '');
}

function punctuationStats(text: string): { comma: number; stop: number } {
  let comma = 0;
  let stop = 0;
  for (const ch of text) {
    if ('，,、;；'.includes(ch)) comma++;
    else if ('。！？!?'.includes(ch)) stop++;
  }
  return { comma, stop };
}

/** 末尾「- 站名 / _站名 / ｜站名」剥除（剥完再判断；分隔符后只剩 ≤20 字的尾段才剥，至多 3 段） */
function stripTailSite(text: string): string {
  let out = text.trim();
  for (let i = 0; i < 3; i++) {
    const m = TAIL_SITE_RE.exec(out);
    if (!m) break;
    const stripped = out.slice(0, m.index).trim();
    if (!stripped) break;
    out = stripped;
  }
  return out;
}

/** lead/副标题统一排除规则（宁缺勿错）；通过时返回清洗后的文本 */
function passesLeadExclusions(raw: string, articleTitle: string): string | null {
  const text = stripTailSite(raw);
  const nt = norm(text);
  if (nt.length < LEAD_MIN_CHARS) return null;
  const titleKey = norm(articleTitle ?? '');
  if (titleKey && (nt === titleKey || nt.includes(titleKey) || titleKey.includes(nt))) return null;
  const { comma, stop } = punctuationStats(text);
  if (comma >= 4 && stop <= 1) return null; // 关键词堆砌型（站点口号的常见形态）
  if (SLOGAN_RE.test(text)) return null;
  return text;
}

function capChars(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

function containedInBody(text: string, normalizedBody: string, lenient = true): boolean {
  const nt = norm(text);
  if (!nt || !normalizedBody) return false;
  if (normalizedBody.includes(nt)) return true;
  // 宽松判定只用于 jsonld / meta 来源（网站会把描述截断）；dom 来源保持严格逐字包含
  // （R2-1：extractDomIntro 的候选本就要求不在正文里，前 40 字相同但结尾不同不算在正文里）
  if (!lenient) return false;
  // 截断型描述（B2，新浪式：正文首段被截断、末尾带「...」）：取前 40 字包含在正文里即视为在正文里
  const head = nt.slice(0, 40);
  if (head.length >= 15 && normalizedBody.includes(head)) return true;
  // 去掉尾部省略号后剩余 ≥15 字包含在正文里，同样视为在正文里
  const noEllipsis = nt.replace(/(?:…+|\.{2,}|。{2,})+$/u, '');
  if (noEllipsis.length >= 15 && normalizedBody.includes(noEllipsis)) return true;
  return false;
}

interface JsonLdArticleMeta {
  abstract?: string;
  description?: string;
  alternativeHeadline?: string;
}

/** 从 JSON-LD 提取文章结构化描述：@type 为 NewsArticle/Article/ReportageNewsArticle/WebArticle
 *  （含数组与 @graph 嵌套）的 abstract → description，及 alternativeHeadline。非法 JSON 忽略。 */
function readJsonLdArticle(doc: Document): JsonLdArticleMeta {
  const wanted = new Set(['newsarticle', 'article', 'reportagenewsarticle', 'webarticle']);
  const out: JsonLdArticleMeta = {};
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const obj = value as Record<string, unknown>;
    const type = obj['@type'];
    const typeOk = Array.isArray(type)
      ? type.some((t) => typeof t === 'string' && wanted.has((t as string).toLowerCase()))
      : typeof type === 'string' && wanted.has(type.toLowerCase());
    if (typeOk) {
      if (out.abstract === undefined && typeof obj.abstract === 'string') out.abstract = obj.abstract;
      if (out.description === undefined && typeof obj.description === 'string') out.description = obj.description;
      if (out.alternativeHeadline === undefined) {
        const ah = obj.alternativeHeadline;
        if (typeof ah === 'string') out.alternativeHeadline = ah;
        else if (Array.isArray(ah)) {
          const joined = ah.filter((t) => typeof t === 'string').join(' / ').trim();
          if (joined) out.alternativeHeadline = joined;
        }
      }
    }
    for (const child of Object.values(obj)) {
      if (child && typeof child === 'object') visit(child);
    }
  };
  for (const el of doc.querySelectorAll('script[type="application/ld+json"]')) {
    const raw = el.textContent ?? '';
    if (!raw.trim()) continue;
    try {
      visit(JSON.parse(raw) as unknown);
    } catch {
      /* 非法 JSON-LD 忽略 */
    }
  }
  return out;
}

/** 元描述兜底：og:description → meta[name=description]（Readability excerpt 由调用方传入，
 *  优先级在其之前，见 extractLead） */
function readMetaDescription(doc: Document): string | undefined {
  const og = doc.querySelector('meta[property="og:description" i]')?.getAttribute('content') ?? '';
  if (og.trim()) return og.trim();
  const meta = doc.querySelector('meta[name="description" i]')?.getAttribute('content') ?? '';
  return meta.trim() || undefined;
}

function isElementVisible(el: Element): boolean {
  if (typeof el.checkVisibility === 'function') return el.checkVisibility();
  const he = el as HTMLElement;
  return he.offsetParent !== null || he.offsetHeight > 0;
}

/** 章节大纲：article.content 装入分离容器，TreeWalker 遍历文本节点累计偏移——
 *  容器 textContent 与 article.textContent 逐字节一致，偏移即正文字符区间。 */
function extractOutline(doc: Document, article: PageArticleInput, bodyText: string): OutlineSection[] {
  if (!article.content) return [];
  let container: HTMLElement;
  try {
    container = doc.createElement('div');
    container.innerHTML = article.content;
  } catch {
    return [];
  }
  // 与传入正文的对齐：正文是 trim 后的字符串，前导空白造成的偏移差在此校正
  const rawText = container.textContent ?? '';
  const shift = rawText.length - rawText.trimStart().length;

  interface Candidate {
    level: number;
    title: string;
    start: number;
  }
  const candidates: Candidate[] = [];
  let curEl: Element | null = null;
  let curStart = 0;
  let curTitle = '';
  let curLevel = 0;
  const flush = (): void => {
    if (!curEl) return;
    const title = curTitle.replace(/\s+/g, ' ').trim();
    if (title) candidates.push({ level: curLevel, title, start: curStart });
    curEl = null;
  };
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let pos = 0;
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const text = node.nodeValue ?? '';
    if (text) {
      const el = node.parentElement?.closest(HEADING_SELECTOR) ?? null;
      if (el) {
        if (el !== curEl) {
          flush();
          curEl = el;
          curStart = pos;
          curTitle = '';
          curLevel = Number(el.tagName.slice(1)) || 1;
        }
        curTitle += text;
      } else {
        flush();
      }
      pos += text.length;
    }
  }
  flush();

  const titleKey = norm(article.title ?? '');
  // ①③④：长度、垃圾词、与文章标题相同/互相包含
  const shaped = candidates.filter((c) => {
    if (c.title.length < CHAPTER_TITLE_MIN || c.title.length > CHAPTER_TITLE_MAX) return false;
    if (CHAPTER_JUNK_RE.test(c.title)) return false;
    const nt = norm(c.title);
    if (!nt) return false;
    if (titleKey && (nt === titleKey || nt.includes(titleKey) || titleKey.includes(nt))) return false;
    return true;
  });
  // ②：与下一个合格标题（或文末）之间的正文长度；从后往前链式判定
  const valid: OutlineSection[] = [];
  const isValid = new Array<boolean>(shaped.length).fill(false);
  for (let i = shaped.length - 1; i >= 0; i--) {
    let nextStart = bodyText.length;
    for (let j = i + 1; j < shaped.length; j++) {
      if (isValid[j]) {
        nextStart = shaped[j]!.start;
        break;
      }
    }
    const headingEnd = shaped[i]!.start + shaped[i]!.title.length;
    const bodyLen = nextStart - headingEnd;
    isValid[i] = bodyLen >= CHAPTER_MIN_BODY;
    if (isValid[i]) {
      const start = shaped[i]!.start - shift;
      if (start >= 0 && start < bodyText.length) {
        valid.push({ level: shaped[i]!.level, title: shaped[i]!.title, start, end: nextStart - shift });
      }
    }
  }
  valid.reverse(); // 上述自后向前收集，恢复文档序
  if (valid.length < CHAPTER_MIN_COUNT) return [];
  // end 收口为下一个合格章节起点或正文末尾
  for (let i = 0; i < valid.length; i++) {
    valid[i]!.end = i + 1 < valid.length ? valid[i + 1]!.start : bodyText.length;
  }
  return valid;
}

/** 页面简介块（规则 2）：位于 h1 之后、正文第一段之前（文档序）、自身直接含 10–600 字符、
 *  可见、非作者/日期行、非 h2–h6、规范化后不等于文章标题、且文本不包含在正文里的块。
 *  class/id 命中简介关键词者优先；无命中时取正文第一段之前最近的 4 个合格块中离正文最近的。 */
function extractDomIntro(doc: Document, article: PageArticleInput, normalizedBody: string): string | undefined {
  if (article.textContent.trim().length < BODY_HEAD_MATCH) return undefined;
  const head = norm(article.textContent).slice(0, BODY_HEAD_MATCH);
  if (!head) return undefined;
  // 正文第一段：第一个以正文规范化前 30 字开头的 <p>
  let firstParagraph: Element | null = null;
  for (const p of doc.querySelectorAll('p')) {
    if (norm(p.textContent ?? '').startsWith(head)) {
      firstParagraph = p;
      break;
    }
  }
  if (!firstParagraph) return undefined;
  const h1 = doc.querySelector('h1');
  if (!h1) return undefined;
  // h1（不含其内部节点）之后、firstParagraph 之前的元素
  const between: Element[] = [];
  const root = doc.body ?? doc.documentElement;
  if (!root) return undefined;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let inRange = false;
  let el: Node | null;
  while ((el = walker.nextNode())) {
    const node = el as Element;
    if (node === h1) {
      inRange = true;
      continue;
    }
    if (node === firstParagraph) break;
    if (inRange && !h1.contains(node)) between.push(node);
  }
  const titleKey = norm(article.title ?? '');
  const qualifies = (node: Element): string | null => {
    const tag = node.tagName.toLowerCase();
    if (/^h[2-6]$/.test(tag)) return null;
    if (node.closest(`#${HOST_ID}`)) return null; // 书童面板自身不参与
    if (!isElementVisible(node)) return null;
    if (node.querySelector(BLOCK_CHILDREN_SELECTOR)) return null; // 只取直含文字的块
    const text = (node.textContent ?? '').trim();
    if (text.length < LEAD_BLOCK_MIN || text.length > LEAD_BLOCK_MAX) return null;
    if (isDateTimeLine(text)) return null; // 日期/时间行一律不是简介（关键词命中与无关键词路径都适用）
    if (text.length <= BYLINE_SHORT_MAX && BYLINE_RE.test(text)) return null;
    const nt = norm(text);
    if (!nt) return null;
    if (titleKey && nt === titleKey) return null;
    if (normalizedBody.includes(nt)) return null; // 简介块必须不在正文里
    return text;
  };
  const withKeyword = between.filter((node) => {
    const attrs = `${node.getAttribute('class') ?? ''} ${node.getAttribute('id') ?? ''}`;
    return LEAD_CLASS_RE.test(attrs) && qualifies(node);
  });
  if (withKeyword.length > 0) return qualifies(withKeyword[withKeyword.length - 1]!) ?? undefined;
  // 无关键词命中的结构候选块必须像一句话：≥20 字且含句末标点（过滤日期行、无句号短广告词等噪声）
  const plain = between.filter((node) => {
    const text = qualifies(node);
    return text !== null && text.length >= 20 && /[。！？!?]/.test(text);
  });
  const nearest = plain.slice(-4);
  if (nearest.length === 0) return undefined;
  return qualifies(nearest[nearest.length - 1]!) ?? undefined;
}

/** 汇总：大纲 + lead（识别优先级 1)JSON-LD 2)页面简介块 3)网页描述，命中即停）+ 副标题。
 *  各级命中都过同一组排除规则；任何来源的文字包含在正文里都记 leadInBody=true（它就是
 *  正文的一部分，简介里不重复输出）。 */
export function extractPageStructure(doc: Document, article: PageArticleInput): PageStampStructure {
  const bodyText = article.textContent ?? '';
  const normalizedBody = norm(bodyText);
  const outline = extractOutline(doc, article, bodyText);

  const pickLead = (): { lead: string; source: 'jsonld' | 'dom' | 'meta'; leadInBody: boolean } | null => {
    // 1) JSON-LD 结构化描述：abstract → description
    const ld = readJsonLdArticle(doc);
    const ldRaw = ld.abstract?.trim() || ld.description?.trim();
    if (ldRaw) {
      const lead = passesLeadExclusions(ldRaw, article.title);
      if (lead) {
        return { lead: capChars(lead, LEAD_MAX_CHARS), source: 'jsonld', leadInBody: containedInBody(lead, normalizedBody) };
      }
    }
    // 2) 页面简介块
    const block = extractDomIntro(doc, article, normalizedBody);
    if (block) {
      const lead = passesLeadExclusions(block, article.title);
      if (lead) {
        // dom 来源只做严格逐字包含：候选块本就要求不在正文里，恒为 false（R2-1，36氪前缀相同结尾不同不算）
        return { lead: capChars(lead, LEAD_MAX_CHARS), source: 'dom', leadInBody: containedInBody(lead, normalizedBody, false) };
      }
    }
    // 3) 网页描述：Readability excerpt（内部依次 og:description → meta description，全无时
    //    回退正文第一段——回退情况靠 leadInBody 判定排除）→ 直接读 og/meta 兜底
    const metaRaw = article.excerpt?.trim() || readMetaDescription(doc) || '';
    if (metaRaw) {
      const lead = passesLeadExclusions(metaRaw, article.title);
      if (lead) {
        return { lead: capChars(lead, LEAD_MAX_CHARS), source: 'meta', leadInBody: containedInBody(lead, normalizedBody) };
      }
    }
    return null;
  };
  const leadInfo = pickLead();

  // 副标题：JSON-LD alternativeHeadline，过同一组排除且不得包含在正文里（正文里能看到就不重复带）
  let subtitle: string | undefined;
  const ldAlt = readJsonLdArticle(doc).alternativeHeadline?.trim();
  if (ldAlt) {
    const cleaned = passesLeadExclusions(ldAlt, article.title);
    if (cleaned && !containedInBody(cleaned, normalizedBody)) subtitle = capChars(cleaned, SUBTITLE_MAX_CHARS);
  }

  return {
    outline,
    ...(leadInfo ? { lead: leadInfo.lead, leadSource: leadInfo.source, leadInBody: leadInfo.leadInBody } : { leadInBody: false }),
    ...(subtitle ? { subtitle } : {}),
  };
}
