import * as L from './lib.mjs';

const ctx = await L.launchEdge();
try {
  const extId = await L.getExtId(ctx);
  const page = await ctx.newPage();
  await page.goto(`edge://extensions/?id=${extId}`);
  await page.waitForLoadState('domcontentloaded');
  await page.waitForTimeout(1500);
  // chrome/edge 内部页是 polymer + open shadow DOM，Playwright CSS 可穿透
  const text = await page.evaluate(() => {
    function walk(node, depth, out) {
      if (depth > 30) return;
      if (node.nodeType === Node.ELEMENT_NODE && /^(STYLE|SCRIPT|LINK)$/.test(node.nodeName)) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const t = node.textContent?.trim();
        if (t) out.push(t);
      }
      const kids = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
      for (const k of kids) walk(k, depth + 1, out);
    }
    const out = [];
    walk(document.documentElement, 0, out);
    // 去重相邻
    const dedup = out.filter((t, i) => t !== out[i - 1]);
    return dedup.join(' | ').slice(0, 4000);
  });
  console.log('DETAIL:', text);
  // 再抓所有可见的 select/checkbox/toggle 的 id+aria
  const controls = await page.evaluate(() => {
    function walkControls(node, depth, out) {
      if (depth > 30) return;
      if (node.nodeType === Node.ELEMENT_NODE) {
        const el = node;
        const tag = el.nodeName.toLowerCase();
        const id = el.id || el.getAttribute?.('id') || '';
        if (tag === 'select' || tag === 'input' || tag === 'cr-toggle' || (id && /permission|site|host/i.test(id))) {
          out.push(`${tag}#${id} aria=${el.getAttribute?.('aria-label') ?? ''} value=${el.value ?? ''}`);
        }
      }
      const kids = node.shadowRoot ? node.shadowRoot.childNodes : node.childNodes;
      for (const k of kids) walkControls(k, depth + 1, out);
    }
    const out = [];
    walkControls(document.documentElement, 0, out);
    return out.join('\n').slice(0, 2000);
  });
  console.log('CONTROLS:\n' + controls);
  await ctx.close();
} catch (e) {
  console.error('ERR', e);
  try { await ctx.close(); } catch {}
  process.exit(1);
}
