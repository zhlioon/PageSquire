// Obsidian Local REST API 客户端（M1）
// 文档: https://github.com/coddingtonbear/obsidian-local-rest-api
import type { Settings } from '../shared/types';
import { encodeVaultPath } from '../shared/util';

export interface RestConn {
  baseUrl: string;
  apiKey: string;
}

/** createOnly 写入时目标路径已存在（412/409 或旧版插件 500 file exists） */
export class RestConflictError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'RestConflictError';
    this.status = status;
  }
}

export function restConnFromSettings(s: Settings): RestConn {
  const p = Number(s.restPort);
  const port = Number.isInteger(p) && p >= 1 && p <= 65535 ? p : 27123;
  return { baseUrl: `http://127.0.0.1:${port}`, apiKey: s.restApiKey };
}

/** 将 Local REST API 的底层 fetch/网络错误翻译为可直接展示的中文提示（绝不漏出原始 Failed to fetch） */
export function translateRestError(conn: RestConn, err: unknown): Error {
  const msg = err instanceof Error ? err.message : String(err);
  const isNetwork =
    (err instanceof Error && (err.name === 'TypeError' || err.name === 'AbortError')) ||
    /failed to fetch|networkerror|load failed|err_connection|econnrefused|aborted/i.test(msg);
  if (isNetwork) {
    return new Error(
      `无法连接 Obsidian（${conn.baseUrl}）：请确认 Obsidian 与 Local REST API 插件已启动；笔记内容已保留，可重试`,
    );
  }
  if (/HTTP 401\b/.test(msg)) {
    return new Error('Obsidian Local REST API 认证失败（401），请检查设置中的 API Key；笔记内容已保留，可重试');
  }
  return err instanceof Error ? err : new Error(msg);
}

function headers(conn: RestConn): HeadersInit {
  return {
    Authorization: `Bearer ${conn.apiKey}`,
    'Content-Type': 'text/plain;charset=utf-8',
  };
}

function vaultUrl(conn: RestConn, relPath: string): string {
  return `${conn.baseUrl}/vault/${encodeVaultPath(relPath)}`;
}

/** 连接探测：GET /vault/ 列根目录。
 *  - 200 → 全部正常
 *  - 401 → 服务在但 key 错
 *  - 网络错误 → 服务未启动 */
export async function probeRest(
  conn: RestConn,
  timeoutMs = 12000,
): Promise<{ ok: true } | { ok: false; kind: 'unreachable' | 'unauthorized' | 'error'; message: string }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${conn.baseUrl}/vault/`, {
      headers: { Authorization: `Bearer ${conn.apiKey}` },
      signal: ac.signal,
    });
    if (res.ok) return { ok: true };
    if (res.status === 401)
      return { ok: false, kind: 'unauthorized', message: 'Local REST API 已启动，但 API Key 不正确' };
    return {
      ok: false,
      kind: 'error',
      message: `Local REST API 返回异常状态 ${res.status}`,
    };
  } catch (e) {
    const msg =
      e instanceof Error && (e.name === 'TypeError' || e.name === 'AbortError')
        ? `无法连接 ${conn.baseUrl}，请确认 Obsidian 与 Local REST API 插件已启动`
        : `连接异常：${e instanceof Error ? e.message : String(e)}`;
    return { ok: false, kind: 'unreachable', message: msg };
  } finally {
    clearTimeout(timer);
  }
}

/** 写入笔记（PUT，自动建目录）。relPath 为 vault 相对路径。
 *  opts.createOnly=true 时附加 If-None-Match: *，若目标已存在抛出 RestConflictError。 */
export async function putNote(
  conn: RestConn,
  relPath: string,
  content: string,
  opts?: { createOnly?: boolean },
): Promise<void> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30000);
  try {
    const reqHeaders: Record<string, string> = {
      ...(headers(conn) as Record<string, string>),
      ...(opts?.createOnly ? { 'If-None-Match': '*' } : {}),
    };
    const res = await fetch(vaultUrl(conn, relPath), {
      method: 'PUT',
      headers: reqHeaders,
      body: content,
      signal: ac.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const msg = `写入失败 HTTP ${res.status}${body ? `：${body.slice(0, 200)}` : ''}`;
      if (
        opts?.createOnly &&
        (res.status === 412 ||
          res.status === 409 ||
          (res.status === 500 && /file exists|already exists/i.test(body)))
      ) {
        throw new RestConflictError(msg, res.status);
      }
      throw new Error(msg);
    }
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') throw new Error('写入超时（30 秒）');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 带超时的 GET（辅助） */
async function timedFetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: ac.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** 读取 vault 内文件文本；404 返回 null */
export async function getVaultFile(conn: RestConn, relPath: string): Promise<string | null> {
  const res = await timedFetch(vaultUrl(conn, relPath), {
    headers: { Authorization: `Bearer ${conn.apiKey}` },
  }, 15000);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`读取 ${relPath} 失败 HTTP ${res.status}`);
  return res.text();
}

/** 列出 vault 内全部 md 文件（递归遍历目录；点开头目录 Obsidian 不索引，天然跳过） */
export async function listVaultMarkdown(conn: RestConn): Promise<string[]> {
  const out: string[] = [];
  const queue: string[] = [''];
  let dirCount = 0;
  while (queue.length > 0 && dirCount < 300) {
    const dir = queue.shift()!;
    dirCount++;
    const rel = dir ? encodeVaultPath(dir) + '/' : '';
    const res = await timedFetch(`${conn.baseUrl}/vault/${rel}`, {
      headers: { Authorization: `Bearer ${conn.apiKey}` },
    }, 15000);
    if (!res.ok) continue;
    const data: unknown = await res.json().catch(() => null);
    const entries: unknown[] = Array.isArray(data)
      ? data
      : Array.isArray((data as { files?: unknown } | null)?.files)
        ? ((data as { files: unknown[] }).files)
        : [];
    for (const e of entries) {
      if (typeof e !== 'string' || !e) continue;
      if (e.endsWith('/')) {
        const name = e.slice(0, -1);
        if (!name.startsWith('.')) queue.push(dir ? `${dir}/${name}` : name);
      } else if (e.endsWith('.md')) {
        out.push(dir ? `${dir}/${e}` : e);
      }
    }
  }
  return out.slice(0, 2000);
}

/** 删除文件/目录（仅测试清理用） */
export async function deleteVaultPath(conn: RestConn, relPath: string): Promise<void> {
  const res = await timedFetch(vaultUrl(conn, relPath), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${conn.apiKey}` },
  }, 15000);
  if (!res.ok && res.status !== 404) throw new Error(`删除 ${relPath} 失败 HTTP ${res.status}`);
}
