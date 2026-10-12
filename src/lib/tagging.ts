// 打标双链：规则文件 + vault 文件清单 + LLM → tags 与 [[双链]]（防红链）
import type { Settings } from '../shared/types';
import type { RestConn } from './localRest';
import { getVaultFile, listVaultMarkdown } from './localRest';

export interface TaggingResult {
  tags: string[];
  links: string[]; // 不带 .md 的文件名
}

const TAGGING_PROMPT = `你是 Obsidian 知识库的整理助手，任务是为一篇新笔记打标签并建立双链。

【打标规则】（用户自定义，严格遵守）
{RULES}

【库内已有笔记清单】（双链只能指向其中的文件名，禁止编造）
{FILES}

【笔记全文】
{NOTE}

要求：
1. 【打标规则】中的"必须/第一项/固定"等字样是硬性要求，逐条执行，不得省略；其余 tags 共 3~6 个短词（无规则约束时按主题/类型/来源提取）；
2. links：仅允许上面清单中的文件名（去掉 .md 后缀，必须逐字符与清单一致），最多 5 个；没有真正相关的就给空数组，绝不编造、绝不截断文件名；
3. 只输出一个 JSON 对象，格式：{"tags": ["..."], "links": ["..."]}，不要输出任何其他文字。`;

/** yaml 字符串安全化（标签等短值）：去引号/控制字符/flow 语法字符，限长 40 */
function yamlSafe(s: string): string {
  return yamlEscape(s).slice(0, 40);
}

/** yaml 转义（不限长）：链接等需要保留完整文件名的场景 */
function yamlEscape(s: string): string {
  return s
    .replace(/["'\\\n\r]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/** 从 LLM 输出解析 JSON（容忍代码块围栏与前后杂文） */
function parseJsonLoose(text: string): { tags?: unknown; links?: unknown } | null {
  const cleaned = text.replace(/```(?:json)?/g, '').trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as { tags?: unknown; links?: unknown };
  } catch {
    return null;
  }
}

/** 完整打标流程；rulesContent 为空则跳过（返回空结果） */
export async function runTagging(
  settings: Settings,
  conn: RestConn,
  noteTitle: string,
  noteBody: string,
  llm: (prompt: string) => Promise<string>,
): Promise<TaggingResult & { skipped: boolean; skipReason?: string }> {
  if (!settings.tagRulesPath.trim()) return { tags: [], links: [], skipped: true, skipReason: '未配置打标规则' };

  const rules = await getVaultFile(conn, settings.tagRulesPath);
  if (rules === null) {
    throw new Error(`打标规则文件不存在：${settings.tagRulesPath}`);
  }

  const files = await listVaultMarkdown(conn);
  if (files.length === 0) {
    return { tags: [], links: [], skipped: true, skipReason: 'vault 内没有 md 文件可双链' };
  }
  const allowed = new Set(files.map((f) => f.replace(/\.md$/, '')));

  const prompt = TAGGING_PROMPT.replace('{RULES}', rules.slice(0, 6000))
    .replace('{FILES}', files.map((f) => `- ${f}`).join('\n').slice(0, 20000))
    .replace('{NOTE}', `# ${noteTitle}\n\n${noteBody}`.slice(0, 30000));

  const raw = await llm(prompt);
  const parsed = parseJsonLoose(raw);
  if (!parsed) throw new Error(`打标模型输出无法解析为 JSON：${raw.slice(0, 80)}`);
  if (!Array.isArray(parsed.tags) && !Array.isArray(parsed.links)) {
    throw new Error(`打标模型输出结构异常：${raw.slice(0, 80)}`);
  }

  const tags = Array.isArray(parsed.tags)
    ? parsed.tags
        .filter((t): t is string => typeof t === 'string' && !!t.trim())
        .map((t) => yamlSafe(t))
        .slice(0, 6)
    : [];
  // 防红链：仅保留清单内文件名，去重后限量（模型可能返回重复项）
  const links = Array.isArray(parsed.links)
    ? parsed.links
        .filter((l): l is string => typeof l === 'string')
        .map((l) => l.trim().replace(/\.md$/, '').replace(/^\[\[|\]\]$/g, ''))
        .filter((l) => allowed.has(l))
    : [];
  const uniqueLinks = [...new Set(links)].slice(0, 5);

  return { tags, links: uniqueLinks, skipped: false };
}

/** 标题归一化（F8 剥重复 H1 用）：去全部空白与非字母数字字符（全/半角标点一并忽略），
 *  小写比较——「# 星舰策略 ：第一部分」与标题「星舰策略: 第一部分」视为相等 */
function normalizeTitleForDup(s: string): string {
  return s
    .replace(/[\s\u3000]/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
    .toLowerCase();
}

/** 1f F8 / 1g G3：剥重复 H1 标题——若 body 首个非空行是「# X」，且 X 与任务标题归一化相等、
 *  或一方是另一方的前缀（双向；任务标题可能残留模型 H1 没有的站点后缀尾巴，反之模型
 *  也可能截短），剥掉该行（仅剥一次）。
 *  前缀规则护栏：较短一方归一化后 ≥8 字符才启用，防「# 简介」这类短标题被前缀误剥。
 *  完全相等规则保留（1f 原口径：全/半角标点与空白差异视为相等）。
 *  转写提示词虽已要求不重复标题，模型偶发不听话——这是写入前的最后防线，
 *  writeReviewedNote 与 saveReplyNoteDirect（对话回复直接存）共用。 */
export function stripDuplicateH1(body: string, title: string): string {
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!line.trim()) continue; // 跳过前导空行，只看首个非空行
    const m = /^#\s+(.+?)\s*$/.exec(line);
    if (m) {
      const h = normalizeTitleForDup(m[1]!);
      const t = normalizeTitleForDup(title);
      const eq = h === t;
      const prefixOk =
        Math.min(h.length, t.length) >= 8 && (h.startsWith(t) || t.startsWith(h));
      if (eq || prefixOk) lines.splice(i, 1);
    }
    break; // 首个非空行无论是否命中都终止（仅剥一次）
  }
  return lines.join('\n');
}

/** 合成最终 markdown（frontmatter + 正文 + 双链区） */
export function composeNote(input: {
  title: string;
  url: string;
  date: string;
  body: string;
  tags: string[];
  links: string[];
  sourceType?: 'bilibili' | 'web';
}): string {
  const fm: string[] = [
    '---',
    `title: "${yamlSafe(input.title)}"`,
    `source: ${input.url}`,
    `source_type: ${input.sourceType ?? 'bilibili'}`,
    `date: "${input.date}"`,
  ];
  if (input.tags.length) {
    fm.push('tags:');
    for (const t of input.tags) fm.push(`  - "${yamlSafe(t)}"`);
  }
  if (input.links.length) {
    fm.push('links:');
    for (const l of input.links) fm.push(`  - "[[${yamlEscape(l)}]]"`);
  }
  fm.push('---', '');

  let md = fm.join('\n') + `\n# ${input.title}\n\n${input.body.trim()}\n`;
  if (input.links.length) {
    md += `\n## 关联笔记\n\n${input.links.map((l) => `- [[${l}]]`).join('\n')}\n`;
  }
  return md;
}

/** 原始字幕归档文件内容 */
export function composeRawSubtitleArchive(input: { title: string; url: string; lang: string; text: string }): string {
  return [
    '---',
    `title: "${yamlSafe(input.title)}-原始字幕"`,
    `source: ${input.url}`,
    'source_type: bilibili_subtitle_raw',
    `subtitle_lang: "${yamlSafe(input.lang)}"`,
    `date: "${new Date().toISOString().slice(0, 16).replace('T', ' ')}"`,
    '---',
    '',
    `# ${input.title}（原始字幕：${input.lang}）`,
    '',
    input.text,
    '',
  ].join('\n');
}
