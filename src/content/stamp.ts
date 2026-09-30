// 页面邮戳：发送时提取当前页快照（标题/URL/Readability 正文）
import { Readability } from '@mozilla/readability';
import type { PageStamp } from '../shared/types';
import { STAMP_TEXT_LIMIT } from '../shared/constants';
import { clampText } from '../shared/util';

export function captureStamp(): PageStamp {
  const url = location.href;
  const title = (document.title || location.hostname || '未知页面').trim();
  let text = '';
  try {
    const docClone = document.cloneNode(true) as Document;
    const article = new Readability(docClone).parse();
    text = article?.textContent?.trim() ?? '';
  } catch {
    text = '';
  }
  if (!text) {
    text = document.body?.innerText?.trim() ?? '(无法提取正文)';
  }
  // 压缩多余空行
  text = text.replace(/\n{3,}/g, '\n\n');
  return { title, url, text: clampText(text, STAMP_TEXT_LIMIT) };
}
