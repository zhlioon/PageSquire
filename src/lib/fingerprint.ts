// API Key 不可逆指纹（F3 验证状态用）：SHA-256 取前 16 hex。
// verifyState 只存指纹不存明文副本，用于"当前输入框 key 与验证时是否一致"的比对。
// options 页运行在 chrome-extension://（secure context），crypto.subtle 可用。
export async function keyFingerprint(key: string): Promise<string> {
  const data = new TextEncoder().encode(key);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return hex.slice(0, 16);
}
