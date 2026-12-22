// B 站可转笔记页面的 URL 判定与解析（content 浮窗与 popup 任务台共用）
// 覆盖形态：/video/BV、/video/av、/bangumi/play/ep|ss、/festival/…?bvid=、
//          /list/*（稍后再看、收藏夹列表内嵌播放）、/medialist/play/*、任意带 ?bvid= 的播放场景
// 转笔记管线只依赖视频定位（bvid/ep_id 等）走 API 抓字幕，不依赖页面 DOM——按钮出现即可用
import type { BiliRef } from '../shared/types';

const BILI_HOST_RE = /^https?:\/\/(?:www\.|m\.)?bilibili\.com\//i;
const BILI_PATH_RE =
  /^\/(?:video\/(?:BV[0-9A-Za-z]+|av\d+|\d+)|bangumi\/play\/(?:ep|ss)\d+|festival\/[a-zA-Z0-9_-]+|list\/[a-zA-Z0-9_-]+|medialist\/play\/[a-zA-Z0-9_-]+)/i;
const BV_RE = /^BV[0-9A-Za-z]+$/;

/** 仅普通视频支持弹幕和评论，忽略与视频无关的时间锚点、分享等参数。 */
export function videoPreloadKey(url: string): string | null {
  const ref = parseBiliUrl(url);
  if (!ref || (!ref.bvid && !ref.aid) || !Number.isSafeInteger(ref.page) || ref.page < 1) return null;
  return (ref.bvid || 'av' + ref.aid) + ':' + ref.page;
}

/** 是否为可转笔记的 B 站观看页（路径形态匹配，或查询串带合法 bvid 的播放场景） */
export function isBiliWatchUrl(url: string): boolean {
  if (!BILI_HOST_RE.test(url)) return false;
  try {
    const u = new URL(url);
    if (BILI_PATH_RE.test(u.pathname)) return true;
    // 兜底：稍后再看/收藏夹等列表页可能改路径结构，但 bvid 一定在查询串
    const bv = u.searchParams.get('bvid');
    return !!bv && BV_RE.test(bv);
  } catch {
    return false;
  }
}

/** 解析页面 URL → 视频定位 + 分 P 号（非观看页返回 null） */
export function parseBiliUrl(url: string): (BiliRef & { page: number }) | null {
  if (!isBiliWatchUrl(url)) return null;
  try {
    const u = new URL(url);
    const bvQuery = u.searchParams.get('bvid');
    let m = u.pathname.match(/\/video\/(BV[0-9A-Za-z]+|av\d+|\d+)/i);
    if (m) {
      const id = m[1];
      const page = Number(u.searchParams.get('p') ?? '1') || 1;
      return /^BV/i.test(id) ? { bvid: id, page } : { aid: Number(id.replace(/^av/i, '')), page };
    }
    m = u.pathname.match(/\/bangumi\/play\/ep(\d+)/i);
    if (m) return { epId: Number(m[1]), page: 1 };
    m = u.pathname.match(/\/bangumi\/play\/ss(\d+)/i);
    if (m) return { seasonId: Number(m[1]), page: 1 };
    // festival 活动页 / list 列表页 / medialist 播放页：bvid 在查询串
    if (bvQuery && BV_RE.test(bvQuery)) {
      const page = Number(u.searchParams.get('p') ?? '1') || 1;
      return { bvid: bvQuery, page };
    }
    // 列表页无 bvid（停在列表本身）→ 不可转
    return null;
  } catch {
    return null;
  }
}
