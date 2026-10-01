// B站字幕抓取（仅凭视频定位，不依赖页面存活）
// 实测结论（决策日志）：字幕列表接口匿名一律返回空，需要用户浏览器登录态；
// 因此全部请求 credentials:'include' 复用用户 Cookie。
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
      pages?: { page: number; cid: number }[];
    };
    const hit = d.pages?.find((p) => p.page === page);
    return {
      title: d.title ?? ref.bvid ?? String(ref.aid ?? ''),
      cid: hit?.cid ?? d.cid ?? 0,
      durationSec: d.duration ?? 0,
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

/** 拉取字幕列表（优先中文非AI → 中文AI → 任意第一条）。番剧需带 ep_id。 */
async function fetchSubtitleList(bvid: string, cid: number, epId?: number): Promise<SubtitleEntry[]> {
  const extra = epId ? `&ep_id=${epId}` : '';
  const tryUrls = [
    `${API}/x/player/wbi/v2?` + (await wbiSign({ bvid, cid, ...(epId ? { ep_id: epId } : {}) })),
    `${API}/x/player/v2?bvid=${bvid}&cid=${cid}${extra}&try_look=1`,
  ];
  let lastErr: Error | null = null;
  for (const url of tryUrls) {
    try {
      const d = (await apiGet(url)) as { subtitle?: { subtitles?: SubtitleEntry[] } };
      const subs = d.subtitle?.subtitles ?? [];
      if (subs.length > 0) return subs;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
    }
  }
  if (lastErr) throw lastErr;
  return [];
}

export interface FetchedSubtitle {
  lines: SubtitleLine[];
  lang: string;
}

/** 抓取 CC 字幕。无字幕时抛出显式错误（区分未登录场景）。 */
export async function fetchSubtitle(bvid: string, cid: number, epId?: number): Promise<FetchedSubtitle> {
  let subs: SubtitleEntry[];
  try {
    subs = await fetchSubtitleList(bvid, cid, epId);
  } catch (e) {
    throw e instanceof Error ? e : new Error(String(e));
  }
  if (subs.length === 0) {
    throw new Error(
      '该视频没有可用的字幕（接口未返回 CC/AI 字幕）。若视频确有字幕，请先在本浏览器登录 B 站后重试',
    );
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
  return { lines: j.body.map((b) => ({ from: b.from, to: b.to, content: b.content })), lang: pick.lan_doc };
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
