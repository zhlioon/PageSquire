// 测试静态页服务：http://127.0.0.1:8787/{a,b}.html
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.join(import.meta.dirname, 'pages');
const MIME = { '.html': 'text/html; charset=utf-8' };

http
  .createServer((req, res) => {
    const name = (req.url ?? '/').split('?')[0].replace(/^\//, '') || 'a.html';
    const file = path.join(DIR, path.basename(name));
    try {
      const data = fs.readFileSync(file);
      if(req.url.includes('beacon')){console.log('[BEACON]',req.url);res.writeHead(200);res.end('ok');return;}
    res.writeHead(200, { 'Content-Type': MIME['.html'] });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end('not found');
    }
  })
  .listen(8787, '127.0.0.1', () => console.log('test pages on http://127.0.0.1:8787/'));
