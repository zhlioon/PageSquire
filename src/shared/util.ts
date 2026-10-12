// 通用工具

/** 简易唯一 ID */
export function uid(prefix = ''): string {
  return (
    prefix +
    Date.now().toString(36) +
    Math.random().toString(36).slice(2, 10)
  );
}

/** 文件名安全化（去除 Windows/Obsidian 非法字符） */
export function sanitizeFileName(name: string): string {
  return (
    name
      .replace(/[\\/:*?"<>|#^\[\]]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || '未命名'
  );
}

/** B站页面标题净化（D11 终局统一；1g G3 补连字符形态）：剥离站点后缀
 *  `_哔哩哔哩…` / `_bilibili…` / ` - bilibili…` / `-哔哩哔哩视频…` / `-哔哩哔哩…` / `-bilibili…`，
 *  以及「稍后再看」页的连字符后缀链 `…-UP主-稍后再看-哔哩哔哩视频`。
 *  顺序：先剥长的后缀词（稍后再看，含带 UP 名段的复合形态）再剥短的（哔哩哔哩）。
 *  入队前与写入前统一调用——document.title 自带后缀，曾导致 notePath 出现站点尾巴、
 *  以及任务标题带后缀 ≠ 模型正文干净 H1 的双标题残留。 */
export function cleanBiliTitle(title: string): string {
  return title
    // 连字符形态（稍后再看页）：先剥「-UP名-稍后再看…」复合后缀——UP 名一段不含连字符，
    // 防止误吞视频标题自身含连字符的段（如「MiniMax-M2 详评-UP-稍后再看…」只剥 UP 段起）
    .replace(/-[^-]+-稍后再看.*$/, '')
    .replace(/-稍后再看.*$/, '')
    .replace(/-哔哩哔哩视频.*$/, '')
    .replace(/-哔哩哔哩.*$/, '')
    .replace(/-bilibili.*$/i, '')
    .replace(/_哔哩哔哩.*$/, '')
    .replace(/_bilibili.*$/i, '')
    .replace(/ - bilibili.*$/i, '')
    .trim();
}

/** vault 相对路径 → Local REST /vault/ URL（逐段 URL 编码，中文安全；拒绝 .. 越权段） */
export function encodeVaultPath(relPath: string): string {
  const segs = relPath
    .replace(/\\/g, '/')
    .split('/')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '.')
    .map((s) => encodeURIComponent(s));
  if (segs.includes('..')) throw new Error('非法路径：不允许包含 ..');
  return segs.join('/');
}

/** 规范化笔记目录：反斜杠归一化、确保以 / 结尾、去掉开头 / */
export function normalizeDir(dir: string): string {
  let d = dir.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (d && !d.endsWith('/')) d += '/';
  return d;
}

/** 本地时间字符串，如 2026-10-01 12:30 */
export function localDateTime(ts = Date.now()): string {
  const d = new Date(ts);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function clampText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return text.slice(0, limit) + `\n\n[正文已截断，原文共 ${text.length} 字符]`;
}
