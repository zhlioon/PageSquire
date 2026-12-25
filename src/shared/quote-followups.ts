import type { QuoteFollowup } from './types';
import { clampText } from './util';

/** 选区两侧各自的采集上限。 */
export const SELECTION_SIDE_LIMIT = 600;

/** 兼容旧会话与草稿。保留每段独立的摘录和问题；网页选中条目（origin/at）保留合法值，
 *  其余照旧丢弃：origin 只认 'page'，at 只认有限正数。 */
export function readQuoteFollowups(value: unknown): QuoteFollowup[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return [];
    const quote = entry as Partial<QuoteFollowup>;
    if (typeof quote.id !== 'string' || typeof quote.text !== 'string' || !quote.text.trim()) return [];
    const origin = quote.origin === 'page' ? { origin: 'page' as const } : {};
    const at = typeof quote.at === 'number' && Number.isFinite(quote.at) && quote.at > 0 ? { at: quote.at } : {};
    return [{
      id: quote.id,
      text: quote.text,
      question: typeof quote.question === 'string' ? quote.question : '',
      ...(typeof quote.sourceMid === 'string' ? { sourceMid: quote.sourceMid } : {}),
      ...origin,
      ...(quote.origin === 'page' && typeof quote.sourcePage?.url === 'string' && typeof quote.sourcePage.title === 'string'
        ? { sourcePage: { url: quote.sourcePage.url, title: quote.sourcePage.title } } : {}),
      ...(quote.origin === 'page' && typeof quote.nearby?.before === 'string' && typeof quote.nearby.after === 'string'
        ? { nearby: { before: quote.nearby.before.slice(-SELECTION_SIDE_LIMIT), after: quote.nearby.after.slice(0, SELECTION_SIDE_LIMIT) } } : {}),
      ...at,
    }];
  });
}

export function hasQuoteQuestion(quotes: readonly QuoteFollowup[] | undefined): boolean {
  return quotes?.some((quote) => !!quote.question.trim()) ?? false;
}

/** 仅填写逐段问题时，生成展示在已发送气泡正文中的问题文本（单条直接展示，多条按序号分行）。 */
export function formatQuoteQuestionBody(quotes: readonly QuoteFollowup[] | undefined): string {
  if (!quotes?.length) return '';
  const items = quotes
    .map((quote, index) => ({ index: index + 1, question: quote.question.trim() }))
    .filter((item) => !!item.question);
  if (items.length === 0) return '';
  if (items.length === 1) return items[0]!.question;
  return items.map((item) => `${item.index}. ${item.question}`).join('\n');
}

// ===== 网页选中条目（origin='page'）相关判定：全部纯函数，不触碰 chrome/DOM =====

/** 是否网页选中条目（缺省 origin = 书童回答引用） */
export function isPageSelection(quote: QuoteFollowup): boolean {
  return quote.origin === 'page';
}

/** 混合来源、跨页或旧草稿来源不明时，不将当前标签页正文当作引用来源。 */
export function selectionsFromPage(quotes: readonly QuoteFollowup[], url: string): boolean {
  const pages = quotes.filter(isPageSelection);
  return pages.length > 0 && pages.every(q => q.sourcePage?.url === url);
}

/** 同页多处选段分摊约 2400 字额度，序号与 formatSelectionQuoteBlock 中的网页选段一致。 */
export function formatSelectionContext(quotes: readonly QuoteFollowup[]): string {
  const pages = quotes.filter(isPageSelection);
  const side = Math.min(SELECTION_SIDE_LIMIT, Math.floor(1200 / pages.length));
  if (!side) return '';
  const lines: string[] = [];
  for (const [i, { nearby }] of pages.entries()) {
    if (nearby?.before) lines.push(`选段 ${i + 1} 前文：${nearby.before.slice(-side)}`);
    if (nearby?.after) lines.push(`选段 ${i + 1} 后文：${nearby.after.slice(0, side)}`);
  }
  return lines.join('\n');
}

/** 把清单拆成回答引用与网页选中（回答引用在前、网页选中在后，各组内保持加入先后）。 */
export function splitQuoteFollowups(quotes: readonly QuoteFollowup[]): {
  answers: QuoteFollowup[];
  pages: QuoteFollowup[];
} {
  const answers: QuoteFollowup[] = [];
  const pages: QuoteFollowup[] = [];
  for (const quote of quotes) (isPageSelection(quote) ? pages : answers).push(quote);
  return { answers, pages };
}

/** 发送时按选中文字走所需的邮戳正文（E1）：各条原文按加入先后用空行连接，
 *  超过 limit 截断（截断说明随 clampText 附加，与现行单条口径逐字一致）。
 *  chars = 连接后的总字数（截断前）；truncated = 是否被截断。
 *  全部为空文本 → null（清单里没有可携带的选中文字，走整页）。 */
export interface SelectionStampBody {
  sourcePage?: QuoteFollowup['sourcePage'];
  text: string;
  chars: number;
  truncated: boolean;
}

export function composeSelectionStampText(texts: readonly string[], limit: number): SelectionStampBody | null {
  const joined = texts.filter((t) => !!t.trim()).join('\n\n');
  if (!joined.trim()) return null;
  return { text: clampText(joined, limit), chars: joined.length, truncated: joined.length > limit };
}

/** 草稿恢复后仍然沿用引用时的页面信息。多来源需逐条标注，不能归为当前网页。 */
export function quoteSelectionBody(quotes: QuoteFollowup[], limit: number): SelectionStampBody | null {
  const pages = quotes.filter(isPageSelection);
  const source = pages[0]?.sourcePage;
  const mixed = pages.some(q => q.sourcePage?.url !== source?.url);
  const body = composeSelectionStampText(pages.map(q => selectionText(q, mixed)), limit);
  if (body && source) body.sourcePage = mixed ? { title: '跨页选段', url: source.url } : source;
  return body;
}

function selectionText(quote: QuoteFollowup, mixed: boolean): string {
  const source = quote.sourcePage;
  return mixed && source ? '来源：' + source.title + ' ' + source.url + '\n' + quote.text : quote.text;
}

/** 汇总网页选中条目的追问（F4/F5 用；去首尾空白后非空才算）。 */
export function pageSelectionQuestions(quotes: readonly QuoteFollowup[] | undefined): string[] {
  return (quotes ?? [])
    .filter(isPageSelection)
    .map((quote) => quote.question.trim())
    .filter((question) => !!question);
}

/** 历史轮的「针对选中文字的追问」块（F3 修订）：历史轮不带选中文字原文（现行不变），
 *  但带上网页选中的追问（有才带）——否则「只填网页选中追问」的历史轮在 F2（回答引用块
 *  跳过网页选中）叠加下会成为空的用户消息。序号＝该条在本条消息的网页选中条目里的顺序
 *  （与最新轮选中文字块的【选中文字 n】同号，模型可对应回原文）；只列追问去首尾空白后
 *  非空的条目；没有网页选中追问时返回 ''（块不出现，历史轮与现在完全一样）。 */
export function formatPageSelectionQuestionBlock(quotes: readonly QuoteFollowup[] | undefined): string {
  const numbered = (quotes ?? [])
    .filter(isPageSelection)
    .map((quote, index) => ({ n: index + 1, question: quote.question.trim() }))
    .filter((item) => !!item.question);
  if (!numbered.length) return '';
  return `【针对选中文字的追问】\n${numbered.map((item) => `${item.n}. ${item.question}`).join('\n')}`;
}

/** 给模型的选中文字块（F1）。标题行统一为现行的「【用户在页面选中的文字】」：
 *  - 只有一条且没有追问：正文与现行字符串逐字相同（正文 = clampText(原文, limit)，与邮戳一致）；
 *  - 多条或有追问：标题行后逐条写「【选中文字 n】＋原文＋（有追问才写）针对该段的问题：…」，
 *    原文总量按邮戳同一上限截断，顺序与邮戳一致（加入先后）；
 *  - 条目里没有网页选中（旧消息：选中文字只落在 stamp.text）时回退 fallbackText；
 *    fallbackText 也为空 → 返回 ''（不出现该块）。 */
export function formatSelectionQuoteBlock(
  quotes: readonly QuoteFollowup[] | undefined,
  limit: number,
  fallbackText = '',
): string {
  const pages = (quotes ?? []).filter(isPageSelection);
  if (pages.length === 0) return fallbackText.trim() ? `【用户在页面选中的文字】\n${fallbackText}` : '';
  const single = pages.length === 1 && !pages[0]!.question.trim();
  if (single) return `【用户在页面选中的文字】\n${clampText(pages[0]!.text, limit)}`;
  const mixed = pages.some(q => q.sourcePage?.url !== pages[0]?.sourcePage?.url);
  const parts: string[] = [];
  let used = 0;
  let truncated = false;
  for (let i = 0; i < pages.length; i++) {
    const quote = pages[i]!;
    const remain = limit - used;
    if (remain <= 0) {
      truncated = true;
      break;
    }
    let body = selectionText(quote, mixed);
    if (body.length > remain) {
      body = body.slice(0, remain);
      truncated = true;
    }
    used += body.length;
    const followup = quote.question.trim();
    parts.push(`【选中文字 ${i + 1}】\n${body}${followup ? `\n针对该段的问题：${followup}` : ''}`);
  }
  return `【用户在页面选中的文字】\n${parts.join('\n\n')}${truncated ? '\n\n[选中文字过长，以上为截断后进入上下文的部分]' : ''}`;
}

/** 发给模型的引用带明确边界，每个段落的问题就近呈现。
 *  网页选中条目（origin='page'）不进本块（F2）：它们的原文已随「用户在页面选中的文字」
 *  块发送（见 formatSelectionQuoteBlock），重复发送会翻倍占用上下文；
 *  全是网页选中（或为空）时不出现「书童回答选段」标题。 */
export function formatQuoteFollowups(value: unknown): string {
  const quotes = splitQuoteFollowups(readQuoteFollowups(value)).answers;
  if (!quotes.length) return '';
  const blocks = quotes.map(({ text, question }, index) => {
    const excerpt = text.split(/\r?\n/).map((line) => `> ${line}`).join('\n');
    const followup = question.trim();
    return `【选段 ${index + 1}】\n${excerpt}${followup ? `\n针对该段的问题：${followup}` : ''}`;
  });
  return `【本轮引用的书童回答选段】下列摘录是此前的回答。请回答本轮的问题，并将每条段落问题对应到紧邻的选段。\n\n${blocks.join('\n\n')}`;
}
