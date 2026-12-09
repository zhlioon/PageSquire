// B站字幕抓取（仅凭视频定位，不依赖页面存活）
// 全部请求 credentials:'include' 复用用户 Cookie（登录态有助于字幕列表返回）；
// 空列表不代表无字幕：AI 字幕偶发生成延迟/接口偶发空返回——fetchSubtitleList 会延迟重试一轮。
// 2026-11-26：只使用 wbi 签名端点并对字幕做时长体检（fetchSubtitle）——未签名端点
// 在登录态下会返回其他视频的字幕（详见 qa/harness/subtitle-guard-test.mjs 头注）。
// 2026-11-28：体检增强（详见 fetchSubtitle）——覆盖率下界 30%、取不到视频时长不采用、
// 按全行最晚时间核对、逐轨换轨重试并在全轨失败后重取列表再试一轮。
import type { BiliRef, SubtitleLine } from '../shared/types';
import { wbiSign } from './wbi';

const API = 'https://api.bilibili.com';

// 注：Fetch 规范的 forbidden headers（User-Agent/Referer 等）由浏览器自动携带，
// 手动设置会被静默丢弃，无需也无法在此伪装。
async function apiGet(url: string): Promise<unknown> {
  const r = await fetch(url, { credentials: 'include' });
  const text = await r.text();
  if (text.startsWith('<')) {
    throw new Error('B站接口返回了网页（疑似触发风控）。请稍后重试，或在浏览器中正常访问 B 站后再试');
  }
  let j: { code: number; message?: string; data?: unknown; result?: unknown };
  try {
    j = JSON.parse(text) as { code: number; message?: string; data?: unknown; result?: unknown };
  } catch {
    throw new Error(`B站接口响应无法解析（HTTP ${r.status}）`);
  }
  if (j.code !== 0) {
    // E4：视频不存在/审核中单列（view/player API code=-404 或 message 指明），不再报成裸 code
    if (j.code === -404 || /不存在|审核/.test(j.message ?? '')) {
      throw new Error('视频不存在或已下架');
    }
    throw new Error(`B站接口错误 code=${j.code}：${j.message ?? '未知'}`);
  }
  return j.data ?? j.result;
}

export interface VideoInfo {
  title: string;
  cid: number;
  durationSec: number;
  /** 归一化出的规范 bvid（av/番剧入口回填到 task.bvid） */
  bvid?: string;
}

/** 视频定位 → 规范 bvid + 基本信息（view API 支持 bvid/aid/ep_id 三种参数） */
export async function getVideoInfo(ref: BiliRef, page: number): Promise<VideoInfo> {
  // av 号 / BV 号：普通视频 view 接口（已验证匿名可用）
  if (ref.bvid || ref.aid) {
    const q = ref.bvid ? `bvid=${ref.bvid}` : `aid=${ref.aid}`;
    const d = (await apiGet(`${API}/x/web-interface/view?${q}`)) as {
      bvid?: string;
      title?: string;
      cid?: number;
      duration?: number;
      pages?: { page: number; cid: number; duration?: number }[];
    };
    const hit = d.pages?.find((p) => p.page === page);
    if (!hit && (page !== 1 || d.pages?.length)) {
      throw new Error(`未能确认当前视频的第 ${page} 分 P，已停止读取字幕`);
    }
    // 多 P：时长必须取当前分 P 的——顶层 duration 是全部分 P 总和，
    // 字幕时长体检（fetchSubtitle）按「当前分 P 时长」核对，取总时长会漏判
    return {
      title: d.title ?? ref.bvid ?? String(ref.aid ?? ''),
      cid: (hit ? hit.cid : d.cid) ?? 0,
      durationSec: (hit ? hit.duration : d.duration) ?? 0,
      bvid: d.bvid ?? ref.bvid,
    };
  }
  // 番剧单集：view API 带 ep_id 直接归一化
  if (ref.epId) {
    const d = (await apiGet(`${API}/x/web-interface/view?ep_id=${ref.epId}`)) as {
      bvid?: string;
      title?: string;
      cid?: number;
      duration?: number;
    };
    return {
      title: d.title ?? `ep${ref.epId}`,
      cid: d.cid ?? 0,
      durationSec: d.duration ?? 0,
      bvid: d.bvid,
    };
  }
  // 番剧整季：pgc season 接口取第一集（匿名可能被风控，失败时给用户明确指引）
  if (ref.seasonId) {
    const d = (await apiGet(`${API}/pgc/view/web/season?season_id=${ref.seasonId}`)) as {
      episodes?: { bvid?: string; cid?: number; title?: string; long_title?: string; duration?: number }[];
    };
    const ep = d.episodes?.[0];
    if (!ep?.bvid) throw new Error('未找到该番剧的剧集信息（可能需要登录 B 站或存在地区限制）');
    return {
      title: ep.long_title || ep.title || `ss${ref.seasonId}`,
      cid: ep.cid ?? 0,
      durationSec: Math.round((ep.duration ?? 0) / 1000),
      bvid: ep.bvid,
    };
  }
  throw new Error('缺少视频定位（bvid/aid/epId/seasonId 至少其一）');
}

interface SubtitleEntry {
  lan: string;
  lan_doc: string;
  subtitle_url: string;
  ai_type?: number;
}

export interface SubtitleChapter {
  from: number;
  to?: number;
  title: string;
}

interface PlayerSubtitlePayload {
  subtitles: SubtitleEntry[];
  chapters?: SubtitleChapter[];
}

function parseViewPoints(raw: unknown): SubtitleChapter[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const chapters: SubtitleChapter[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as { from?: unknown; to?: unknown; content?: unknown };
    const from = Number(record.from);
    const to = record.to === undefined ? undefined : Number(record.to);
    const title = typeof record.content === 'string' ? record.content.trim() : '';
    if (!Number.isFinite(from) || from < 0 || !title) continue;
    chapters.push({
      from,
      ...(to !== undefined && Number.isFinite(to) && to >= from ? { to } : {}),
      title,
    });
  }
  if (!chapters.length) return undefined;
  chapters.sort((a, b) => a.from - b.from);
  return chapters;
}

/** 拉取字幕列表（wbi 签名端点，优先中文非AI → 中文AI → 任意第一条）。番剧需带 ep_id。
 *  2026-11-26 字幕错配修复：只用 wbi 签名端点，未签名端点（x/player/v2）已移除——
 *  实测（登录态，10 视频多轮）该端点约半数请求返回其他视频的字幕且元数据无法区分，
 *  签名端点 80+ 次观测零异常、报空稳定可信。
 *  报错与报空都等 2 秒重试一次（确定性错误如「视频不存在」不重试）；仍失败才上抛/返回空。 */
async function fetchSubtitleList(bvid: string, cid: number, epId?: number): Promise<PlayerSubtitlePayload> {
  const attemptOnce = async (): Promise<PlayerSubtitlePayload> => {
    const url =
      `${API}/x/player/wbi/v2?` +
      (await wbiSign({ bvid, cid, try_look: 1, ...(epId ? { ep_id: epId } : {}) }));
    const d = (await apiGet(url)) as {
      subtitle?: { subtitles?: SubtitleEntry[] };
      view_points?: unknown;
    };
    const chapters = parseViewPoints(d.view_points);
    return {
      subtitles: d.subtitle?.subtitles ?? [],
      ...(chapters ? { chapters } : {}),
    };
  };
  let first: PlayerSubtitlePayload;
  try {
    first = await attemptOnce();
  } catch (e) {
    if (e instanceof Error && /视频不存在或已下架/.test(e.message)) throw e; // 确定性错误，重试无意义
    await new Promise((r) => setTimeout(r, 2000));
    return attemptOnce();
  }
  if (first.subtitles.length > 0) return first;
  // E4：空列表延迟重试一轮（AI 字幕生成延迟与接口偶发空返回通常可自愈）
  await new Promise((r) => setTimeout(r, 2000));
  return attemptOnce();
}

export interface FetchedSubtitle {
  lines: SubtitleLine[];
  lang: string;
  chapters?: SubtitleChapter[];
}

/** 每次取字幕前独立检查登录状态，失败时返回未知，不影响字幕获取。 */
async function checkBiliLogin(): Promise<boolean | null> {
  try {
    const response = await fetch(`${API}/x/web-interface/nav`, {
      credentials: 'include',
      signal: AbortSignal.timeout(4000),
    });
    if (!response.ok) return null;
    const result = (await response.json()) as { code?: number; data?: { isLogin?: unknown } };
    if (result.code === 0 && typeof result.data?.isLogin === 'boolean') return result.data.isLogin;
    if (result.code === -101) return false;
  } catch {
    // 登录状态未知时保留字幕获取和其原始错误。
  }
  return null;
}

/** 字幕时长体检容差（秒）：字幕最晚时间允许略微超过视频末尾（时间轴取整/片尾静音），
 *  但明显超出（如 109 秒的视频配 7 分钟字幕）即判定为其他视频的字幕，拒绝使用。 */
const SUBTITLE_DURATION_TOLERANCE_SEC = 10;

/** 字幕覆盖率下界（2026-11-28 用户拍板）：字幕最晚时间须达到视频时长的 30% 才采用。
 *  实测：正常字幕覆盖率 ≥93%（最低 93%）；已知假字幕 10 条覆盖率 2%–52%，
 *  30% 可拦 7 条（其余靠模型按内容对不上自纠），误伤仅「前段说话后长时间无人声」的视频。 */
const SUBTITLE_MIN_COVERAGE_RATIO = 0.3;

/** 抓取 CC 字幕：按优先级逐轨下载并体检，全部轨失败后重取一次列表再试一轮，仍全败才抛显式错误。
 *  durationSec：当前分 P 时长（getVideoInfo 提供），是体检的前提——取不到时长直接放弃字幕，
 *  不再跳过体检照用。2026-11-26 实测 B 站字幕接口会在登录态下返回其他视频的字幕（详见套件
 *  subtitle-guard）。2026-11-28 增强：
 *  ① 覆盖率下界 30%：字幕最晚时间低于视频时长的 30% → 无法确认属于本视频，不采用；
 *  ② 取不到视频时长 → 不采用字幕（上界/下界都无从核对）；
 *  ③ 体检取全部字幕行的最晚时间（行可能乱序，末行未必最晚）；
 *  ④ 某轨下载失败或体检不过 → 换下一轨；全轨失败 → 重取列表（新列表带新的带签名临时地址）再试一轮。 */
export async function fetchSubtitle(
  bvid: string,
  cid: number,
  epId?: number,
  durationSec?: number,
): Promise<FetchedSubtitle> {
  const loggedIn = await checkBiliLogin();
  try {
    return await fetchSubtitleTracks(bvid, cid, epId, durationSec);
  } catch (error) {
    if (loggedIn !== false) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${reason}。请在当前浏览器登录 B 站后重试`);
  }
}

async function fetchSubtitleTracks(
  bvid: string,
  cid: number,
  epId?: number,
  durationSec?: number,
): Promise<FetchedSubtitle> {
  if (!durationSec || durationSec <= 0) {
    throw new Error('未取到视频时长，无法核验字幕是否属于本视频，已放弃使用字幕');
  }
  // 下载某条轨并体检；任何一关不过都抛错，由调用方决定是否换轨
  const loadAndCheck = async (t: SubtitleEntry): Promise<FetchedSubtitle> => {
    const raw = t.subtitle_url.startsWith('//') ? 'https:' + t.subtitle_url : t.subtitle_url;
    // 字幕 JSON 托管在 hdslb.com（URL 自带 auth 签名），不需要也不应带 Cookie：
    // 请求方（扩展上下文）已有 *://*.hdslb.com/* host permission，无 CORS 限制
    const r = await fetch(raw);
    if (!r.ok) throw new Error(`字幕文件下载失败 HTTP ${r.status}`);
    const j = (await r.json()) as { body?: { from: number; to: number; content: string }[] };
    if (!j.body || j.body.length === 0) throw new Error('字幕文件内容为空');
    const lines = j.body.filter((b) => Number.isFinite(b.from) && b.from >= 0 && Number.isFinite(b.to) && b.to >= b.from && typeof b.content === 'string')
      .map((b) => ({ from: b.from, to: b.to, content: b.content }));
    if (!lines.length) throw new Error('字幕文件缺少有效的时间或内容');
    // 字幕时长体检（取全行最晚时间——行可能乱序，末行未必最晚）：
    // 上界明显超出 → 判定别的视频的字幕；下界覆盖率不足 → 无法确认属于本视频。均拒绝使用（不猜不将就）
    const maxT = lines.reduce((latest, line) => Math.max(latest, line.to), 0);
    if (maxT > durationSec + SUBTITLE_DURATION_TOLERANCE_SEC) {
      throw new Error(
        `B站返回的字幕不属于本视频（字幕 ${Math.round(maxT)} 秒，视频 ${Math.round(durationSec)} 秒），已拒绝使用`,
      );
    }
    if (maxT < durationSec * SUBTITLE_MIN_COVERAGE_RATIO) {
      throw new Error(
        `字幕只走到视频的 ${Math.round((maxT / durationSec) * 100)}% 处，无法确认属于本视频，已忽略`,
      );
    }
    return { lines, lang: t.lan_doc };
  };
  // 按现有优先级排轨：zh-CN 非 AI 优先，其余保持原顺序跟上；逐轨尝试，全失败抛最后一个错误
  const tryAllTracks = async (entries: SubtitleEntry[]): Promise<FetchedSubtitle> => {
    const first =
      entries.find((s) => s.lan === 'zh-CN' && !s.ai_type) ??
      entries.find((s) => s.lan.startsWith('zh')) ??
      entries.find((s) => s.lan === 'zh-CN') ??
      entries[0];
    const ordered = [first, ...entries.filter((s) => s !== first)];
    let lastErr: unknown;
    for (const t of ordered) {
      try {
        return await loadAndCheck(t);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  };
  const firstPayload = await fetchSubtitleList(bvid, cid, epId);
  if (firstPayload.subtitles.length === 0) {
    throw new Error('未取到字幕：B 站未返回可用的字幕（CC 或 AI 字幕）');
  }
  let firstErr: unknown;
  try {
    const result = await tryAllTracks(firstPayload.subtitles);
    return firstPayload.chapters ? { ...result, chapters: firstPayload.chapters } : result;
  } catch (e) {
    firstErr = e;
  }
  // 全轨失败：重取一次列表再试一轮（列表接口刚成功过，只是轨不可用；重取失败/仍空则按第一轮错误抛，
  // 不吞掉具体原因）。第二轮仍失败的错误原样上抛。
  let secondPayload: PlayerSubtitlePayload;
  try {
    secondPayload = await fetchSubtitleList(bvid, cid, epId);
  } catch {
    throw firstErr;
  }
  if (secondPayload.subtitles.length === 0) throw firstErr;
  const result = await tryAllTracks(secondPayload.subtitles);
  const chapters = secondPayload.chapters ?? firstPayload.chapters;
  return chapters ? { ...result, chapters } : result;
}

export function formatSubtitleLine(line: SubtitleLine): string {
  const minutes = Math.floor(line.from / 60);
  const seconds = Math.floor(line.from % 60);
  return `[${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}] ${line.content}`;
}

/** 字幕行 → 带时间戳的文本 */
export function formatSubtitleText(lines: SubtitleLine[]): string {
  return lines.map(formatSubtitleLine).join('\n');
}
