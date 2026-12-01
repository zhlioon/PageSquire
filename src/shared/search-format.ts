import type { SearchSource, SearchTrace } from './types';

/** 返回可安全打开的网络来源；同一 URL 只显示一次。 */
export function safeSearchSources(search?: SearchTrace): SearchSource[] {
  if (!search) return [];
  const all = [...(search.citations ?? []), ...(search.sources ?? [])];
  const seen = new Set<string>();
  const out: SearchSource[] = [];
  for (const source of all) {
    if (typeof source.url !== 'string') continue;
    let url: URL;
    try { url = new URL(source.url); } catch { continue; }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
    // Markdown 的链接语法不允许括号原样出现在地址中。
    const href = url.href.replace(/\(/g, '%28').replace(/\)/g, '%29');
    if (seen.has(href)) continue;
    seen.add(href);
    out.push({ url: href, ...(typeof source.title === 'string' && source.title ? { title: source.title } : {}), ...('snippet' in source && typeof source.snippet === 'string' && source.snippet ? { snippet: source.snippet } : {}) });
  }
  return out;
}

/** 复制及存笔记时补全来源；正文已包含的链接不重复附加。 */
export function appendSearchSources(content: string, search?: SearchTrace): string {
  const existing = new Set((content.match(/https?:\/\/[^\s<>"'()\[\]]+/gi) ?? []).map((raw) => {
    try { return new URL(raw.replace(/[.,;，。；]+$/, '')).href; } catch { return raw; }
  }));
  const missing = safeSearchSources(search).filter((source) => !existing.has(source.url));
  if (!missing.length) return content;
  const links = missing.map((source) => {
    const title = (source.title || source.url).replace(/[\[\]\r\n]/g, ' ').trim() || source.url;
    return `- [${title}](${source.url})`;
  });
  return `${content.trimEnd()}\n\n来源：\n${links.join('\n')}`;
}
