/** 编辑输入、模型数据和旧卡片沿用相同的标签分隔和归一化规则。 */
export function normalizeNoteTags(raw: unknown): string[] {
  const values = Array.isArray(raw) ? raw : [raw];
  const tags = new Set<string>();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    for (const part of value.split(/[,，、\r\n\u2028\u2029]+/)) {
      const tag = part
        .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ' ')
        .trim()
        .replace(/^(?:#\s*)+/, '');
      if (tag) tags.add(tag);
      if (tags.size === 20) return [...tags];
    }
  }
  return [...tags];
}
