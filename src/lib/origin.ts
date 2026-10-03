/** 从 Base URL 提取权限用 origin（用于 optional host permission 申请）。
 *  剥离端口：chrome 权限的 match pattern 语义本就不区分端口，带端口的 pattern 会被判定非法
 *  （本地网关如 http://127.0.0.1:11434/v1 也因此可正确比对 host_permissions）。 */
export function llmOrigin(baseUrl: string): string | null {
  try {
    const u = new URL(baseUrl.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    return `${u.protocol}//${u.hostname}`;
  } catch {
    return null;
  }
}
