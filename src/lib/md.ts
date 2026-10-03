// 极简 Markdown → HTML 渲染（先转义再转换，无外部依赖，防注入）
// U5：支持 GFM 表格（| 分隔 + --- 对齐行）；浮窗气泡与任务台笔记预览共用同一 renderer
// （阶段三由 src/content/md.ts 移至 src/lib/，供 popup 直接 import）。

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function safeHref(url: string): string | null {
  const m = url.trim().match(/^https?:\/\//i);
  return m ? url.trim() : null;
}

function inline(md: string): string {
  let s = escapeHtml(md);
  // 行内代码
  s = s.replace(/`([^`\n]+)`/g, '<code>$1</code>');
  // 粗体 + 斜体
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  // 链接 [text](http...)
  s = s.replace(/\[([^\]\n]+)\]\(([^)\s]+)\)/g, (_m, text: string, url: string) => {
    const href = safeHref(url);
    return href ? `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer noopener">${text}</a>` : text;
  });
  return s;
}

/** 拆分表格行的单元格（去掉首尾边界竖线；不支持单元格里转义 \|，见报告限制） */
function splitRow(line: string): string[] {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
}

/** 表格分隔行（| --- | :---: | ---: |），返回各列对齐方式；不是分隔行返回 null */
function sepAlign(line: string): Array<'left' | 'center' | 'right' | null> | null {
  const t = line.trim();
  if (!/^\|?.*\|/.test(t) && !/^:\s*-/.test(t)) return null;
  const cells = splitRow(t);
  if (cells.length === 0) return null;
  const aligns: ('left' | 'center' | 'right' | null)[] = [];
  for (const c of cells) {
    const m = c.match(/^(:?)-+:?$/);
    if (!m) return null;
    const left = c.startsWith(':');
    const right = c.endsWith(':');
    aligns.push(left && right ? 'center' : right ? 'right' : left ? 'left' : null);
  }
  return aligns;
}

const alignStyle = (a: 'left' | 'center' | 'right' | null): string =>
  a ? ` style="text-align:${a}"` : '';

/** 渲染一个 GFM 表格（调用方保证 i 行是表头、i+1 行是分隔行）；返回 [html, 下一行索引] */
function renderTable(lines: string[], i: number): [string, number] {
  const header = splitRow(lines[i]);
  const aligns = sepAlign(lines[i + 1]) ?? [];
  const rows: string[][] = [];
  let j = i + 2;
  for (; j < lines.length; j++) {
    const t = lines[j].trim();
    if (!t || !t.includes('|')) break;
    if (sepAlign(t)) break; // 连续表格之间空行/其他内容分隔
    rows.push(splitRow(t));
  }
  const thead = `<thead><tr>${header
    .map((c, k) => `<th${alignStyle(aligns[k] ?? null)}>${inline(c)}</th>`)
    .join('')}</tr></thead>`;
  const tbody = `<tbody>${rows
    .map(
      (r) =>
        `<tr>${header
          .map((_h, k) => `<td${alignStyle(aligns[k] ?? null)}>${inline(r[k] ?? '')}</td>`)
          .join('')}</tr>`,
    )
    .join('')}</tbody>`;
  return [`<table>${thead}${tbody}</table>`, j];
}

export function renderMarkdown(md: string): string {
  const lines = md.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inCode = false;
  let codeBuf: string[] = [];
  let listType: 'ul' | 'ol' | null = null;

  const closeList = () => {
    if (listType) {
      out.push(listType === 'ul' ? '</ul>' : '</ol>');
      listType = null;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line.trim())) {
      if (inCode) {
        out.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
        codeBuf = [];
        inCode = false;
      } else {
        closeList();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(line);
      continue;
    }
    const t = line.trim();
    if (!t) {
      closeList();
      continue;
    }
    // GFM 表格：当前行含 | 且下一行是分隔行
    if (t.includes('|') && i + 1 < lines.length && sepAlign(lines[i + 1])) {
      closeList();
      const [html, next] = renderTable(lines, i);
      out.push(html);
      i = next - 1;
      continue;
    }
    const h = t.match(/^(#{1,4})\s+(.*)$/);
    if (h) {
      closeList();
      const level = h[1].length;
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(t)) {
      closeList();
      out.push('<hr/>');
      continue;
    }
    const ul = t.match(/^[-*]\s+(.*)$/);
    if (ul) {
      if (listType !== 'ul') {
        closeList();
        out.push('<ul>');
        listType = 'ul';
      }
      out.push(`<li>${inline(ul[1])}</li>`);
      continue;
    }
    const ol = t.match(/^\d+[.、]\s+(.*)$/);
    if (ol) {
      if (listType !== 'ol') {
        closeList();
        out.push('<ol>');
        listType = 'ol';
      }
      out.push(`<li>${inline(ol[1])}</li>`);
      continue;
    }
    if (t.startsWith('&gt; ') || t.startsWith('> ')) {
      closeList();
      out.push(`<blockquote>${inline(t.replace(/^(&gt;|>)\s?/, ''))}</blockquote>`);
      continue;
    }
    closeList();
    out.push(`<p>${inline(t)}</p>`);
  }
  if (inCode) out.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
  closeList();
  return out.join('\n');
}
