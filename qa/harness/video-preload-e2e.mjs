// PS_DIST 指定构建目录。仅使用隔离的 Edge 配置和本地页面、接口夹具。
import { chromium } from 'playwright-core';
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '../..');
const dist = path.resolve(root, process.env.PS_DIST || 'dist-migration');
const temp = path.resolve(root, '.tmp');
await fs.mkdir(temp, { recursive: true });
const dir = await fs.mkdtemp(path.join(temp, 'feedback-e2e-'));
process.env.TMP = process.env.TEMP = dir;
let browser;
try {
  browser = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
    channel: 'msedge', headless: true,
    args: ['--disable-background-networking', '--no-first-run', '--no-default-browser-check',
      '--disable-extensions-except=' + dist, '--load-extension=' + dist],
  });
  const bvid = 'BV1TEST06001';
  const url = 'https://www.bilibili.com/video/' + bvid;
  await browser.route('**/*', route => route.request().url() === url
    ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>隔离视频</h1><video></video>' })
    : route.abort());
  const sw = browser.serviceWorkers()[0] ?? await browser.waitForEvent('serviceworker');
  await sw.evaluate(id => {
    self.probe = [];
    self.events = [];
    chrome.runtime.onMessage.addListener((msg, sender) => {
      if (msg.type === 'feedback.preload') self.events.push([msg.key, sender.url, sender.tab?.url]);
    });
    self.fetch = async u => {
      const { pathname, searchParams: p } = new URL(u);
      const api = pathname.split('/').pop();
      self.probe.push(api + (p.get('oid') || ''));
      const json = data => Response.json({ code: 0, data });
      if (api === 'nav') return json({ isLogin: false, wbi_img: { img_url: 'a'.repeat(32), sub_url: 'b'.repeat(32) } });
      if (api === 'view') return json({ aid: 10, bvid: id, pages: [
        { page: 1, cid: 11, duration: 90 }, { page: 2, cid: 22, duration: 4200 },
      ] });
      if (api === 'seg.so') return new Response(new Uint8Array());
      if (api === 'main') return json({ cursor: { is_end: true }, replies: [] });
      throw Error('不允许网络访问');
    };
  }, bvid);
  const page = await browser.newPage();
  await page.goto(url);
  await page.bringToFront();
  const calls = () => sw.evaluate(() => self.probe);
  const waitFor = async fn => {
    for (let i = 0; i < 75; i++) {
      if (await fn()) return;
      await sleep(120);
    }
    throw Error('超时 ' + fn + ' ' + JSON.stringify(await calls()) + ' ' + JSON.stringify(await sw.evaluate(() => self.events)));
  };
  await page.locator('.launcher').waitFor({ timeout: 8000 });
  assert.deepEqual(await calls(), []);
  await page.locator('.launcher').click();
  await page.getByTestId('ps-panel').waitFor({ timeout: 3000 });
  await waitFor(() => sw.evaluate(async () => !!(await chrome.storage.session.get('ps.feedback.preload'))['ps.feedback.preload']));
  const first = await calls();
  assert.equal(first.filter(c => c === 'view').length, 1);
  assert.equal(first.filter(c => c === 'main10').length, 2);
  assert.equal(first.filter(c => c === 'seg.so11').length, 1);
  assert.ok(first.every(c => ['view','main10','seg.so11','nav'].includes(c)));
  const sessions = await sw.evaluate(async () => Object.keys(await chrome.storage.local.get(null)).filter(k => /^ps\.(s|fb)\./.test(k)));
  assert.deepEqual(sessions, []);
  console.log('PASS 展开触发且只读取 B 站，不创建会话及反馈记录', first);
  await page.evaluate(() => history.pushState({}, '', '?p=2'));
  await waitFor(async () => (await calls()).includes('seg.so22'));
  const other = await browser.newPage();
  await other.bringToFront();
  await sleep(400);
  assert.equal(await sw.evaluate(async () => (await chrome.tabs.query({ url: '*://*.bilibili.com/*' }))[0].active), false);
  const paused = (await calls()).length;
  await sleep(900);
  assert.equal((await calls()).length, paused);
  await page.bringToFront();
  await waitFor(async () => (await calls()).length > paused);
  console.log('PASS 切换标签停止，回到视频标签恢复');
  await page.evaluate(() => history.pushState({}, '', '/'));
  await sleep(550);
  const stop = (await calls()).length;
  await sleep(1000);
  assert.equal((await calls()).length, stop);
  assert.ok((await calls()).filter(c => c === 'seg.so22').length < 12);
  console.log('PASS 切分 P 使用新 CID，离开视频立即停止后续请求');
} finally {
  await browser?.close();
  if (path.dirname(dir) === temp && path.basename(dir).startsWith('feedback-e2e-')) {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
