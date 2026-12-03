import type { QuoteFollowup } from './types';

/** 兼容旧会话与草稿。保留每段独立的摘录和问题。 */
export function readQuoteFollowups(value: unknown): QuoteFollowup[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== 'object') return [];
    const quote = entry as Partial<QuoteFollowup>;
    if (typeof quote.id !== 'string' || typeof quote.text !== 'string' || !quote.text.trim()) return [];
    return [{
      id: quote.id,
      text: quote.text,
      question: typeof quote.question === 'string' ? quote.question : '',
      ...(typeof quote.sourceMid === 'string' ? { sourceMid: quote.sourceMid } : {}),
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

/** 发给模型的引用带明确边界，每个段落的问题就近呈现。 */
export function formatQuoteFollowups(value: unknown): string {
  const quotes = readQuoteFollowups(value);
  if (!quotes.length) return '';
  const blocks = quotes.map(({ text, question }, index) => {
    const excerpt = text.split(/\r?\n/).map((line) => `> ${line}`).join('\n');
    const followup = question.trim();
    return `【选段 ${index + 1}】\n${excerpt}${followup ? `\n针对该段的问题：${followup}` : ''}`;
  });
  return `【本轮引用的书童回答选段】下列摘录是此前的回答。请回答本轮的问题，并将每条段落问题对应到紧邻的选段。\n\n${blocks.join('\n\n')}`;
}
