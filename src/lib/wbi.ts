// B站 wbi 签名（mixinKey 来自 nav 接口，缓存 30 分钟）
const TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
];

/** Web Crypto 无同步 md5（subtle 只有 SHA 系列），自带紧凑实现（导出供测试对拍）。
 *  仅保证 ASCII/latin1 输入与标准一致（代理对按 CESU-8 编码）；
 *  本项目输入为 encodeURIComponent 产物与 hex key，均为 ASCII。 */
export function md5Hex(s: string): string {
  return md5(s);
}

let cached: { key: string; at: number; login?: boolean } | null = null;
/** 最近一次 nav 请求的失败结果：同一次弹幕/评论读取内复用（登录态检查与签名共用同一次请求，
 *  失败后不重发、直接复用同一错误）。每次读取开始时由读取入口调用 beginBiliFeedbackRead 清除，
 *  nav 成功时同样清除；TTL 只兜底读取链路之外的使用方（如字幕列表签名），避免陈旧失败长期生效。 */
let lastNavFailure: { at: number; error: unknown } | null = null;
const NAV_FAILURE_REUSE_MS = 10_000;

/** 开始一次新的弹幕/评论读取：丢弃上次读取遗留的 nav 失败结果，使本次读取重新确认。
 *  三个读取入口（readBiliFeedback／readCommentsFull／readBiliFeedbackFull）进入时调用。 */
export function beginBiliFeedbackRead(): void {
  lastNavFailure = null;
}

// 弹幕与评论并行预加载或提问时，共享正在进行的签名信息请求。
let navInFlight: ReturnType<typeof requestNav> | undefined;
function fetchNav() {
  return navInFlight ??= requestNav().finally(() => { navInFlight = undefined; });
}

/** 请求一次 nav 接口：刷新签名密钥缓存并返回本次登录态（未知时为 null）。
 *  登录态仅在已登录时随密钥缓存（未登录不缓存，调用方每次读取重新确认，登录后即可发现）。 */
async function requestNav(): Promise<{ key: string; login: boolean | null; account?: number }> {
  if (lastNavFailure && Date.now() - lastNavFailure.at < NAV_FAILURE_REUSE_MS) throw lastNavFailure.error;
  try {
    const r = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      credentials: 'include',
      signal: AbortSignal.timeout(10_000),
    });
    const j = (await r.json()) as {
      code: number;
      data?: { isLogin?: unknown; mid?: number; wbi_img?: { img_url?: string; sub_url?: string } };
    };
    const img = (j.data?.wbi_img?.img_url ?? '').split('/').pop()?.split('.')[0] ?? '';
    const sub = (j.data?.wbi_img?.sub_url ?? '').split('/').pop()?.split('.')[0] ?? '';
    const raw = img + sub;
    if (raw.length < 32) throw new Error('wbi keys unavailable');
    const key = TAB.map((i) => raw[i]).join('').slice(0, 32);
    const login = j.data?.isLogin === true ? true : j.data?.isLogin === false ? false : null;
    cached = { key, at: Date.now(), ...(login === true ? { login: true } : {}) };
    lastNavFailure = null;
    return { key, login, account: j.data?.mid };
  } catch (error) {
    lastNavFailure = { at: Date.now(), error };
    throw error;
  }
}

async function fetchMixinKey(): Promise<string> {
  if (cached && Date.now() - cached.at < 30 * 60 * 1000) return cached.key;
  return (await fetchNav()).key;
}

/** 读全模式的前置条件：开始读任何单元之前先确认签名密钥可用（一次即可，命中 30 分钟缓存时
 *  不发请求）。取不到时抛出中文说明的整体错误，由调用方让这次读全调用直接失败——
 *  不记录任何单元失败、不推进断点。仅供读全入口调用；普通读取路径保持原样
 *  （signedUrl 内部签名失败按原有各单元错误处理）。 */
export async function ensureWbiKey(): Promise<void> {
  try {
    await fetchMixinKey();
  } catch (error) {
    throw new Error(`暂时无法取得B站签名信息，请稍后重试（${error instanceof Error ? error.message : String(error)}）`);
  }
}

/** 评论读取前置：确认 B 站登录态。已登录时登录态随签名密钥缓存 30 分钟（命中即零额外请求）；
 *  未登录不缓存（每次评论读取重新确认，用户登录后下一次读取即可发现）。取不到时返回 null
 *  而不是抛错（网络失败、响应异常均按「未知」处理），调用方照常读取、不加未登录提示，
 *  绝不让评论读取因登录态获取失败而失败。 */
export async function ensureBiliLoginState(): Promise<boolean | null> {
  try {
    if (cached && Date.now() - cached.at < 30 * 60 * 1000 && cached.login === true) return true;
    return (await fetchNav()).login;
  } catch {
    return null;
  }
}

/** 缓存命中前重新确认当前账号，不能沿用签名密钥的 30 分钟登录态，
 *  否则登录/退出后会把另一种可读范围的缓存误报为「已读全」。 */
export async function commentAccess(useCache: boolean): Promise<{ login: boolean | null; scope?: string }> {
  if (!useCache) return { login: await ensureBiliLoginState() };
  try {
    const { login, account } = await fetchNav();
    if (login === false) return { login, scope: 'guest' };
    if (login && account && Number.isSafeInteger(account)) return { login, scope: 'member-' + account };
    return { login };
  } catch {
    return { login: null };
  }
}

/** 对参数做 wbi 签名，返回 querystring。
 *  注意：wts 与普通参数一起参与字母序排序（当前键集恰好排在最后）。 */
export async function wbiSign(params: Record<string, string | number>): Promise<string> {
  const mixinKey = await fetchMixinKey();
  const chr = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, '');
  const all: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) all[k] = String(v);
  all.wts = String(Math.floor(Date.now() / 1000));
  const q = Object.keys(all)
    .sort()
    .map((k) => `${chr(k)}=${chr(all[k])}`)
    .join('&');
  return q + '&w_rid=' + md5Hex(q + mixinKey);
}

/* ---------------- 紧凑 MD5 实现（无依赖，导出 md5Hex 供对拍测试） ---------------- */
function md5(input: string): string {
  const rl = (x: number, c: number): number => (x << c) | (x >>> (32 - c));
  const add = (x: number, y: number): number => (x + y) | 0;

  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else if (c < 0x10000)
      bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    else
      bytes.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
  }
  const bitLenLo = bytes.length << 3;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  // 64 位长度（小端）；JS 安全整数内高位恒为 0（消息 < 512MB）
  bytes.push(bitLenLo & 0xff, (bitLenLo >>> 8) & 0xff, (bitLenLo >>> 16) & 0xff, (bitLenLo >>> 24) & 0xff, 0, 0, 0, 0);

  const S = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const K = new Array(64).fill(0).map((_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296));

  // 轮函数：按 spec a/b/c/d 依序吸收
  const step = (
    regs: number[],
    slot: number,
    f: (a: number, b: number, c: number, d: number) => number,
    m: number,
    s: number,
    k: number,
  ) => {
    const a = regs[slot];
    const b = regs[(slot + 1) % 4];
    const c = regs[(slot + 2) % 4];
    const d = regs[(slot + 3) % 4];
    const sum = add(add(a, f(a, b, c, d)) | 0, add(m, k));
    regs[slot] = add(rl(sum, s), b);
  };

  const FF = (_a: number, b: number, c: number, d: number) => (b & c) | (~b & d);
  const GG = (_a: number, b: number, c: number, d: number) => (b & d) | (c & ~d);
  const HH = (_a: number, b: number, c: number, d: number) => b ^ c ^ d;
  const II = (_a: number, b: number, c: number, d: number) => c ^ (b | ~d);

  let a = 0x67452301, b = 0xefcdab89, c = 0x98badcfe, d = 0x10325476;
  const SLOT = [0, 3, 2, 1]; // a → d → c → b 循环

  for (let chunkStart = 0; chunkStart < bytes.length; chunkStart += 64) {
    const M = new Array(16).fill(0);
    for (let j = 0; j < 16; j++) {
      M[j] =
        bytes[chunkStart + j * 4] |
        (bytes[chunkStart + j * 4 + 1] << 8) |
        (bytes[chunkStart + j * 4 + 2] << 16) |
        (bytes[chunkStart + j * 4 + 3] << 24);
    }
    const regs = [a, b, c, d];
    for (let i = 0; i < 64; i++) {
      const slot = SLOT[i % 4];
      const g = i < 16 ? i : i < 32 ? (5 * i + 1) % 16 : i < 48 ? (3 * i + 5) % 16 : (7 * i) % 16;
      const f = i < 16 ? FF : i < 32 ? GG : i < 48 ? HH : II;
      step(regs, slot, f, M[g], S[i], K[i]);
    }
    a = add(a, regs[0]);
    b = add(b, regs[1]);
    c = add(c, regs[2]);
    d = add(d, regs[3]);
  }

  const hex = (n: number) => {
    let s = '';
    for (let i = 0; i < 4; i++) s += ((n >>> (i * 8)) & 0xff).toString(16).padStart(2, '0');
    return s;
  };
  return hex(a) + hex(b) + hex(c) + hex(d);
}
