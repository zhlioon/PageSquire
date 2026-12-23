// 排队专项 e2e 共享件（R9）：可控 mock 模型（扣住/失败/毁连接/全程记录）与面板操作小工具。
// 模型一律本机 mock（chat-completions SSE），不访问真实服务。
import http from 'node:http';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * chat-completions SSE mock：
 *  - hold(n)：到达序号命中的请求扣住，直到 release(n)（release 可先于到达调用）；
 *  - chunks/chunkMs：非扣住请求按段吐字（控制流式时长，观察「处理中」窗口）；
 *  - setFailure(n, status)：接下来 n 个到达的请求直接返回 JSON 错误（401/500…）；
 *  - requests：完整记录 body/到达时刻/收尾时刻/是否被客户端中止；count()/inFlight()；
 *  - destroyOpen()：毁掉全部在途响应（模拟连接断开）；
 *  - armNextHtml(html)：下一次 GET 的响应体替换为 html（一次性，S1「刷新后内容变化」）；
 *  - armRedirect(to)：下一次 GET 返回 302 到 to（一次性，S3「刷新后跳转」）；
 *  - setDelay(pathPrefix, ms)：匹配路径前缀的 GET 延迟响应（S7「各标签页加载快慢不一」）。
 * GET 默认返回 pageHtml（测试页）。
 */
export function createQueueMock({
  pageHtml = '<title>队列e2e</title><article><p>队列e2e正文标记</p></article>',
  chunks = 3,
  chunkMs = 120,
} = {}) {
  const requests = [];
  const waiters = new Map();
  const holdSet = new Set();
  const released = new Set();
  const open = new Set();
  let failNext = 0;
  let failStatus = 500;
  let nextHtmlOverride = null; // armNextHtml：一次性 GET 响应体替换
  let nextRedirect = null; // armRedirect：一次性 302
  const delays = []; // setDelay：[{ prefix, ms }]
  const markDone = (info, res) => {
    if (info.finishedAt === null) info.finishedAt = Date.now();
    if (!res.writableEnded) info.aborted = true;
    open.delete(res);
  };
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST') {
      if (nextRedirect) {
        const to = nextRedirect;
        nextRedirect = null;
        res.writeHead(302, { Location: to });
        return res.end();
      }
      const html = nextHtmlOverride ?? pageHtml;
      nextHtmlOverride = null;
      const d = delays.find((x) => req.url.startsWith(x.prefix));
      const send = () => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      };
      if (d) {
        setTimeout(send, d.ms);
        return;
      }
      return send();
    }
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', async () => {
      const info = { index: requests.length + 1, body, at: Date.now(), finishedAt: null, aborted: false };
      requests.push(info);
      open.add(res);
      res.on('close', () => markDone(info, res));
      if (failNext > 0) {
        failNext--;
        res.writeHead(failStatus, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'mock error' } }));
        return;
      }
      if (holdSet.has(info.index) && !released.has(info.index)) {
        await new Promise((resolve) => waiters.set(info.index, resolve));
      }
      if (res.destroyed || res.writableEnded) return; // 扣住期间被中止
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
      const chunk = (text) => {
        try {
          res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n');
        } catch { /* 连接已毁 */ }
      };
      chunk(`回答${info.index}：`);
      for (let i = 1; i <= chunks; i++) {
        await sleep(chunkMs);
        if (res.destroyed) return;
        chunk(`第${i}段。`);
      }
      try {
        res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\n');
        res.end('data: [DONE]\n\n');
      } catch { /* ignore */ }
    });
  });
  return {
    server,
    requests,
    listen: () => new Promise((r) => server.listen(0, '127.0.0.1', r)),
    origin: () => 'http://127.0.0.1:' + server.address().port,
    baseUrl: () => 'http://127.0.0.1:' + server.address().port + '/v1',
    hold: (n) => holdSet.add(n),
    release: (n = 1) => {
      released.add(n);
      const w = waiters.get(n);
      if (w) {
        waiters.delete(n);
        w();
      }
    },
    setFailure: (n, status = 500) => {
      failNext = n;
      failStatus = status;
    },
    armNextHtml: (html) => {
      nextHtmlOverride = html;
    },
    armRedirect: (to) => {
      nextRedirect = to;
    },
    setDelay: (prefix, ms) => {
      delays.push({ prefix, ms });
    },
    clearDelay: (prefix) => {
      const i = delays.findIndex((x) => x.prefix === prefix);
      if (i >= 0) delays.splice(i, 1);
    },
    count: () => requests.length,
    inFlight: () => requests.filter((r) => r.finishedAt === null).length,
    destroyOpen: () => {
      for (const res of [...open]) {
        try {
          res.destroy();
        } catch { /* ignore */ }
      }
    },
    close: () => new Promise((r) => server.close(r)),
  };
}

/** 展开面板打开页面（settings 已含 autoExpand=true）：等面板与挂载稳定 */
export async function openQueuePage(ctx, url) {
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(url, { waitUntil: 'load' });
  await p.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  await p.waitForTimeout(700); // 挂载异步读回稳定
  return p;
}

/** 面板里发送一条（fill + 点发送） */
export async function sendViaComposer(p, text) {
  await p.getByTestId('ps-composer').fill(text);
  await p.getByTestId('btn-send').click();
}

/** 等 mock 的请求数到达 n（否则超时） */
export async function waitForRequests(mock, n, timeout = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (mock.count() >= n) return;
    await sleep(80);
  }
  throw new Error(`等待第 ${n} 个模型请求超时（当前 ${mock.count()}）`);
}

/** 轮询等待条件成立 */
export async function waitUntil(fn, timeout = 8000, step = 120) {
  const t0 = Date.now();
  for (;;) {
    let ok = false;
    try {
      ok = !!(await fn());
    } catch {
      ok = false;
    }
    if (ok) return true;
    if (Date.now() - t0 > timeout) return false;
    await sleep(step);
  }
}

/**
 * 面板内高频采样（页面侧执行，避免 Node 往返误差）：每 intervalMs 取一次 getter 的值，
 * 持续 holdMs。getter 在 shadowRoot 内执行，返回字符串。
 */
export async function sampleInPage(p, shadowSelector, attr, holdMs, intervalMs = 30) {
  return p.evaluate(
    ({ selector, attr: name, holdMs: hold, intervalMs: iv }) =>
      new Promise((resolve) => {
        const vals = [];
        const timer = setInterval(() => {
          const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
          const el = root ? root.querySelector(selector) : null;
          if (!el) vals.push('hidden');
          else vals.push(el.getAttribute(name) ?? '');
        }, iv);
        setTimeout(() => {
          clearInterval(timer);
          resolve(vals);
        }, hold);
      }),
    { selector: shadowSelector, attr, holdMs, intervalMs },
  );
}

/**
 * 高频采样 shadowRoot 内元素的 textContent（S1/S7 全程采样「待发送」条文案）：
 * 元素不存在时记 'hidden'。页面侧执行，返回字符串数组。
 */
export async function sampleShadowText(p, shadowSelector, holdMs, intervalMs = 30) {
  return p.evaluate(
    ({ selector, holdMs: hold, intervalMs: iv }) =>
      new Promise((resolve) => {
        const vals = [];
        const timer = setInterval(() => {
          const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
          const el = root ? root.querySelector(selector) : null;
          if (!el) vals.push('hidden');
          else vals.push(el.textContent ?? '');
        }, iv);
        setTimeout(() => {
          clearInterval(timer);
          resolve(vals);
        }, hold);
      }),
    { selector: shadowSelector, holdMs, intervalMs },
  );
}

/**
 * shadowRoot 内同一 JS 任务连续动作（R12 竞态用）：设输入框值 → 派发 input → 依次 click。
 * 全程不 await 面板逻辑，点击之间零间隙。
 */
export async function rawShadowClicks(p, actions) {
  return p.evaluate((acts) => {
    const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
    if (!root) return 'no-host';
    const out = [];
    for (const act of acts) {
      if (act.type === 'fill') {
        const ta = root.querySelector('[data-testid="ps-composer"]');
        if (!ta) {
          out.push('no-composer');
          continue;
        }
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
        setter.call(ta, act.text);
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        out.push('filled');
      } else if (act.type === 'click') {
        const el = root.querySelector(`[data-testid="${act.id}"]`);
        if (!el) {
          out.push('no-' + act.id);
          continue;
        }
        el.click();
        out.push('clicked:' + act.id);
      } else if (act.type === 'clickText') {
        // 按可见文本点（历史层条目等没有稳定 testid 的元素）
        const el = [...root.querySelectorAll(act.selector)].find((n) => n.textContent.includes(act.text));
        if (!el) {
          out.push('no-text:' + act.text);
          continue;
        }
        el.click();
        out.push('clickedText:' + act.text);
      }
    }
    return out;
  }, actions);
}
