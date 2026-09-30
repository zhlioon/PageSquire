// B站字幕抓取（仅凭 bvid，不依赖页面存活）
// 实测结论（决策日志）：字幕列表接口匿名一律返回空，需要用户浏览器登录态；
// 因此全部请求 credentials:'include' 复用用户 Cookie。
import type { SubtitleLine } from '../shared/types';
import { wbiSign } from './wbi';

const API = 'https://api.bilibili.com';

function headers(): HeadersInit {
  return {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    Referer: 'https://www.bilibili.com/',
    'Accept-Language': 'zh-CN,zh;q=0.9',
  };
}

async function apiGet(url: string): Promise<unknown> {
  const r = await fetch(url, { headers: headers(), credentials: 'include' });
  const text = await r.text();
  if (text.startsWith('<')) {
    throw new Error('B站接口返回了网页（疑似触发风控）。请稍后重试，或在浏览器中正常访问 B 站后再试');
  }
  let j: { code: number; message?: string; data?: unknown };
  try {
    j = JSON.parse(text) as { code: number; message?: string; data?: unknown };
  } catch {
    throw new Error(`B站接口响应无法解析（HTTP ${r.status}）`);
  }
  if (j.code !== 0) {
    throw new Error(`B站接口错误 code=${j.code}：${j.message ?? '未知'}`);
  }
  return j.data;
}

export interface VideoInfo {
  title: string;
  cid: number;
  durationSec: number;
}

/** bvid + 分P → 基本信息 */
export async function getVideoInfo(bvid: string, page: number): Promise<VideoInfo> {
  const d = (await apiGet(`${API}/x/web-interface/view?bvid=${bvid}`)) as {
    title?: string;
    cid?: number;
    duration?: number;
    pages?: { page: number; cid: number }[];
  };
  const hit = d.pages?.find((p) => p.page === page);
  return {
    title: d.title ?? bvid,
    cid: hit?.cid ?? d.cid ?? 0,
    durationSec: d.duration ?? 0,
  };
}

interface SubtitleEntry {
  lan: string;
  lan_doc: string;
  subtitle_url: string;
  ai_type?: number;
}

/** 拉取字幕列表（优先中文非AI → 中文AI → 任意第一条） */
async function fetchSubtitleList(bvid: string, cid: number): Promise<SubtitleEntry[]> {
  const tryUrls = [
    `${API}/x/player/wbi/v2?` + (await wbiSign({ bvid, cid })),
    `${API}/x/player/v2?bvid=${bvid}&cid=${cid}&try_look=1`,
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
export async function fetchSubtitle(bvid: string, cid: number): Promise<FetchedSubtitle> {
  let subs: SubtitleEntry[];
  try {
    subs = await fetchSubtitleList(bvid, cid);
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
  const r = await fetch(raw, { headers: headers(), credentials: 'include' });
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
