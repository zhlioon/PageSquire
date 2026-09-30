// Obsidian Local REST API 客户端（M1）
// 文档: https://github.com/coddingtonbear/obsidian-local-rest-api
import type { Settings } from '../shared/types';
import { encodeVaultPath } from '../shared/util';

export interface RestConn {
  baseUrl: string;
  apiKey: string;
}

export function restConnFromSettings(s: Settings): RestConn {
  const p = Number(s.restPort);
  const port = Number.isInteger(p) && p >= 1 && p <= 65535 ? p : 27123;
  return { baseUrl: `http://127.0.0.1:${port}`, apiKey: s.restApiKey };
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
  timeoutMs = 5000,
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

/** 写入笔记（PUT，自动建目录）。relPath 为 vault 相对路径。 */
export async function putNote(conn: RestConn, relPath: string, content: string): Promise<void> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30000);
  try {
    const res = await fetch(vaultUrl(conn, relPath), {
      method: 'PUT',
      headers: headers(conn),
      body: content,
      signal: ac.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`写入失败 HTTP ${res.status}${body ? `：${body.slice(0, 200)}` : ''}`);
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

export interface VaultEntry {
  path: string;
  type: 'file' | 'folder';
  extension?: string;
}

/** 列出 vault 内全部文件（递归），返回 md 文件相对路径数组 */
export async function listVaultMarkdown(conn: RestConn): Promise<string[]> {
  const res = await timedFetch(`${conn.baseUrl}/vault/`, {
    headers: { Authorization: `Bearer ${conn.apiKey}` },
  }, 30000);
  if (!res.ok) throw new Error(`列目录失败 HTTP ${res.status}`);
  const data = (await res.json()) as unknown;
  const files: string[] = [];
  const walk = (entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      const ent = e as VaultEntry & { children?: unknown; files?: unknown };
      if (ent.type === 'file' && typeof ent.path === 'string' && ent.path.endsWith('.md')) {
        files.push(ent.path);
      }
      // 兼容嵌套结构（children / files 字段）
      if (Array.isArray(ent.children)) walk(ent.children);
      if (Array.isArray(ent.files)) walk(ent.files);
    }
  };
  if (Array.isArray(data)) {
    walk(data);
  } else if (data && typeof data === 'object' && Array.isArray((data as { files?: unknown }).files)) {
    walk((data as { files: unknown[] }).files);
  }
  return files;
}

/** 删除文件/目录（仅测试清理用） */
export async function deleteVaultPath(conn: RestConn, relPath: string): Promise<void> {
  const res = await timedFetch(vaultUrl(conn, relPath), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${conn.apiKey}` },
  }, 15000);
  if (!res.ok && res.status !== 404) throw new Error(`删除 ${relPath} 失败 HTTP ${res.status}`);
}
