// B 站可转笔记页面的 URL 判定与解析（content 浮窗与 popup 任务台共用）
// 覆盖形态：/video/BV、/video/av、/bangumi/play/ep|ss、/festival/…?bvid=
import type { BiliRef } from '../shared/types';

const BILI_PAGE_RE =
  /^https?:\/\/(?:www\.|m\.)?bilibili\.com\/(?:video\/(?:BV[0-9A-Za-z]+|av\d+|\d+)|bangumi\/play\/(?:ep|ss)\d+|festival\/[a-zA-Z0-9_-]+)/i;

/** 是否为可转笔记的 B 站观看页 */
export function isBiliWatchUrl(url: string): boolean {
  return BILI_PAGE_RE.test(url);
}

/** 解析页面 URL → 视频定位 + 分 P 号（非观看页返回 null） */
export function parseBiliUrl(url: string): (BiliRef & { page: number }) | null {
  if (!BILI_PAGE_RE.test(url)) return null;
  try {
    const u = new URL(url);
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
    // festival 活动页：bvid 在查询串
    const bv = u.searchParams.get('bvid');
    if (bv && /^BV[0-9A-Za-z]+$/.test(bv)) return { bvid: bv, page: 1 };
    return null;
  } catch {
    return null;
  }
}
