// B站字幕抓取（仅凭视频定位，不依赖页面存活）
// 全部请求 credentials:'include' 复用用户 Cookie（登录态有助于字幕列表返回）；
// 空列表不代表无字幕：AI 字幕偶发生成延迟/接口偶发空返回——fetchSubtitleList 会延迟重试一轮。
// 2026-11-26：只使用 wbi 签名端点并对字幕做时长体检（fetchSubtitle）——未签名端点
// 在登录态下会返回其他视频的字幕（详见 qa/harness/subtitle-guard-test.mjs 头注）。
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
    // 多 P：时长必须取当前分 P 的——顶层 duration 是全部分 P 总和，
    // 字幕时长体检（fetchSubtitle）按「当前分 P 时长」核对，取总时长会漏判
    return {
      title: d.title ?? ref.bvid ?? String(ref.aid ?? ''),
      cid: hit?.cid ?? d.cid ?? 0,
      durationSec: hit?.duration ?? d.duration ?? 0,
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

/** 拉取字幕列表（wbi 签名端点，优先中文非AI → 中文AI → 任意第一条）。番剧需带 ep_id。
 *  2026-11-26 字幕错配修复：只用 wbi 签名端点，未签名端点（x/player/v2）已移除——
 *  实测（登录态，10 视频多轮）该端点约半数请求返回其他视频的字幕且元数据无法区分，
 *  签名端点 80+ 次观测零异常、报空稳定可信。
 *  报错与报空都等 2 秒重试一次（确定性错误如「视频不存在」不重试）；仍失败才上抛/返回空。 */
async function fetchSubtitleList(bvid: string, cid: number, epId?: number): Promise<SubtitleEntry[]> {
  const attemptOnce = async (): Promise<SubtitleEntry[]> => {
    const url =
      `${API}/x/player/wbi/v2?` +
      (await wbiSign({ bvid, cid, try_look: 1, ...(epId ? { ep_id: epId } : {}) }));
    const d = (await apiGet(url)) as { subtitle?: { subtitles?: SubtitleEntry[] } };
    return d.subtitle?.subtitles ?? [];
  };
  let first: SubtitleEntry[];
  try {
    first = await attemptOnce();
  } catch (e) {
    if (e instanceof Error && /视频不存在或已下架/.test(e.message)) throw e; // 确定性错误，重试无意义
    await new Promise((r) => setTimeout(r, 2000));
    return attemptOnce();
  }
  if (first.length > 0) return first;
  // E4：空列表延迟重试一轮（AI 字幕生成延迟与接口偶发空返回通常可自愈）
  await new Promise((r) => setTimeout(r, 2000));
  return attemptOnce();
}

export interface FetchedSubtitle {
  lines: SubtitleLine[];
  lang: string;
}

/** 字幕时长体检容差（秒）：字幕末行允许略微超过视频末尾（时间轴取整/片尾静音），
 *  但明显超出（如 109 秒的视频配 7 分钟字幕）即判定为其他视频的字幕，拒绝使用。 */
const SUBTITLE_DURATION_TOLERANCE_SEC = 10;

/** 抓取 CC 字幕。无字幕/字幕与视频时长不符时抛出显式错误。
 *  durationSec：当前分 P 时长（getVideoInfo 提供），用于字幕时长体检——
 *  2026-11-26 实测 B 站字幕接口会在登录态下返回其他视频的字幕（详见套件 subtitle-guard），
 *  末行时间超出视频时长 + 容差即判定不属于本视频，丢弃并如实报错。 */
export async function fetchSubtitle(
  bvid: string,
  cid: number,
  epId?: number,
  durationSec?: number,
): Promise<FetchedSubtitle> {
  let subs: SubtitleEntry[];
  try {
    subs = await fetchSubtitleList(bvid, cid, epId);
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e));
  }
  if (subs.length === 0) {
    throw new Error('未取到字幕：该视频没有可用的字幕（CC 或 AI 字幕）');
  }
  const pick =
    subs.find((s) => s.lan === 'zh-CN' && !s.ai_type) ??
    subs.find((s) => s.lan.startsWith('zh')) ??
    subs.find((s) => s.lan === 'zh-CN') ??
    subs[0];
  const raw = pick.subtitle_url.startsWith('//') ? 'https:' + pick.subtitle_url : pick.subtitle_url;
  // 字幕 JSON 托管在 hdslb.com（URL 自带 auth 签名），不需要也不应带 Cookie：
  // 请求方（扩展上下文）已有 *://*.hdslb.com/* host permission，无 CORS 限制
  const r = await fetch(raw);
  if (!r.ok) throw new Error(`字幕文件下载失败 HTTP ${r.status}`);
  const j = (await r.json()) as { body?: { from: number; to: number; content: string }[] };
  if (!j.body || j.body.length === 0) throw new Error('字幕文件内容为空');
  const lines = j.body.map((b) => ({ from: b.from, to: b.to, content: b.content }));
  // 字幕时长体检：末行明显超出视频时长 → B 站给了别的视频的字幕，拒绝使用（不猜不将就）
  if (durationSec != null && durationSec > 0 && lines.length > 0) {
    const lastTo = lines[lines.length - 1]!.to;
    if (lastTo > durationSec + SUBTITLE_DURATION_TOLERANCE_SEC) {
      throw new Error(
        `B站返回的字幕不属于本视频（字幕 ${Math.round(lastTo)} 秒，视频 ${Math.round(durationSec)} 秒），已拒绝使用`,
      );
    }
  }
  return { lines, lang: pick.lan_doc };
}

/** 字幕行 → 带时间戳的文本（喂给 LLM） */
export function formatSubtitleText(lines: SubtitleLine[]): string {
  const mmss = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}]`;
  };
  return lines.map((l) => `${mmss(l.from)} ${l.content}`).join('\n');
}
