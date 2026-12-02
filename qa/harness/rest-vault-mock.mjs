// 测试库 Local REST API 等价服务（qa 专用）：Obsidian 未运行时代替 obsidian-local-rest-api
// 插件在 127.0.0.1:<insecurePort> 提供的最小 HTTP 面，文件真实落盘到测试库目录（.scratch/vault-psqa，
// gitignored），供套件的磁盘断言（frontmatter/H1 剥重/双链过滤）走真实数据。
// 语义对齐（见 src/lib/localRest.ts 与 FINAL_REPORT「PUT 对已存在文件返回 500」）：
//   GET  /            → 200（套件 restOk 探测）
//   GET  /vault/      → 200 + 目录项字符串数组（目录带 / 后缀，点开头跳过）
//   GET  /vault/<p>   → 404（不存在）/ 200 文本
//   PUT  /vault/<p>   → 已存在 500（防覆盖，与真实插件一致）/ 写入成功 204（自动建目录）
//   DELETE /vault/<p> → 204（不存在亦 204）
// 用法：node qa/harness/rest-vault-mock.mjs   （Ctrl-C 或外部 kill 停止）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const VAULT = process.env.PS_VAULT || 'C:/Project/PageSquire/.scratch/vault-psqa';

function insecurePort() {
  if (process.env.PS_REST_PORT) return Number(process.env.PS_REST_PORT);
  const f = path.join(VAULT, '.obsidian/plugins/obsidian-local-rest-api/data.json');
  return JSON.parse(fs.readFileSync(f, 'utf8')).insecurePort ?? 27224;
}

/** URL 路径（/vault/ 后）→ vault 相对路径：逐段 decodeURIComponent，拦路径穿越 */
function decodeRel(raw) {
  const segs = raw.split('/').map((s) => {
    const d = decodeURIComponent(s);
    if (d.includes('..') || d.includes('\\') || d.includes('\0')) throw new Error('bad-segment');
    return d;
  });
  return segs.filter((s) => s !== '' && s !== '.').join('/');
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const reply = (status, body = '', type = 'text/plain; charset=utf-8') => {
    res.writeHead(status, { 'Content-Type': type });
    res.end(body);
  };
  if (url.pathname === '/' || url.pathname === '') return reply(200, 'qa rest vault mock');
  if (!url.pathname.startsWith('/vault/')) return reply(404);

  let rel = '';
  try {
    rel = decodeRel(url.pathname.slice('/vault/'.length));
  } catch {
    return reply(400);
  }
  const abs = rel ? path.join(VAULT, rel) : VAULT;

  if (req.method === 'GET') {
    if (!rel) { // 根目录列表
      const names = fs.existsSync(VAULT) ? fs.readdirSync(VAULT) : [];
      return reply(200, JSON.stringify(names.filter((n) => !n.startsWith('.')).map((n) => (fs.statSync(path.join(VAULT, n)).isDirectory() ? n + '/' : n))), 'application/json');
    }
    let st = null;
    try { st = fs.statSync(abs); } catch { return reply(404); }
    if (st.isDirectory()) {
      const names = fs.readdirSync(abs);
      return reply(200, JSON.stringify(names.filter((n) => !n.startsWith('.')).map((n) => (fs.statSync(path.join(abs, n)).isDirectory() ? n + '/' : n))), 'application/json');
    }
    return reply(200, fs.readFileSync(abs, 'utf8'));
  }

  if (req.method === 'PUT') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      if (fs.existsSync(abs)) {
        // Obsidian Local REST API 5.5.0+：条件写入 If-None-Match: * 命中已存在文件 → 412
        if (req.headers['if-none-match'] === '*') {
          return reply(412, 'Precondition Failed: file exists');
        }
        return reply(500, 'file exists'); // 与真实插件一致：已存在拒写
      }
      try {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, body);
        return reply(204);
      } catch (e) {
        return reply(500, String(e));
      }
    });
    return;
  }

  if (req.method === 'DELETE') {
    try {
      if (fs.existsSync(abs)) fs.rmSync(abs, { recursive: true });
    } catch { /* 忽略 */ }
    return reply(204);
  }

  return reply(405);
});

const port = insecurePort();
server.listen(port, '127.0.0.1', () => {
  console.log(`[qa-rest-mock] listening on http://127.0.0.1:${port} vault=${VAULT}`);
});
