// 用独立 Edge 配置和本地 HTTP 服务检查未配置、模型错误、原位重试及配置删除。
// PS_DIST 指定构建目录，不读取个人配置、真实知识库或外部模型。
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const root = path.resolve(import.meta.dirname, '../..');
const dist = path.resolve(root, process.env.PS_DIST ?? 'dist');
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).version;
assert.equal(JSON.parse(fs.readFileSync(path.join(dist, 'manifest.json'))).version, version);
const tmp = path.join(root, '.tmp');
fs.mkdirSync(tmp, { recursive: true });
const profile = fs.mkdtempSync(path.join(tmp, 'model-recovery-'));
process.env.TEMP = process.env.TMP = profile;
let status = 401;
const requests = [];
const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<title>重试测试</title><article><p>首次页面材料</p></article>');
  }
  let body = '';
  req.on('data', chunk => body += chunk);
  req.on('end', () => {
    requests.push(JSON.parse(body));
    if (status !== 200) {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'mock error' } }));
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const response = JSON.stringify({ choices: [{ delta: { content: '已恢复' }, finish_reason: 'stop' }] });
    res.end('data: ' + response + '\n\ndata: [DONE]\n\n');
  });
});
await new Promise(resolve => mock.listen(0, '127.0.0.1', resolve));
const origin = 'http://127.0.0.1:' + mock.address().port;
const models = ['a', 'b', 'c'].map(id => ({
  id, name: '模型' + id, provider: '自定义', model: 'mock-' + id,
  apiKey: 'mock-' + id, baseUrl: origin + '/v1', protocol: 'chat-completions',
}));
let ctx;
try {
  ctx = await chromium.launchPersistentContext(path.join(profile, 'edge'), {
    channel: 'msedge', headless: true, viewport: { width: 1000, height: 750 },
    args: ['--disable-extensions-except=' + dist, '--load-extension=' + dist, '--disable-background-networking'],
  });
  ctx.setDefaultTimeout(10000);
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
  const host = await ctx.newPage();
  const show = async () => {
    await host.bringToFront();
    if (await host.getByTestId('ps-ball').isVisible()) await host.getByTestId('ps-ball').click();
    await host.getByTestId('ps-composer').waitFor();
  };
  const seed = async (profiles, activeId) => sw.evaluate(({ profiles, activeId }) => chrome.storage.local.set({
    'ps.modelProfiles.meta': { sync: false, initialized: true, activeId },
    'ps.modelProfiles.local': profiles, 'ps.wizardDone': true,
  }), { profiles, activeId });
  const openSettings = async button => {
    const [options] = await Promise.all([ctx.waitForEvent('page'), button.click()]);
    await options.waitForURL(/options\.html\?model=/);
    return options;
  };
  await host.goto(origin);
  await host.getByTestId('ps-ball').waitFor();
  await show();
  const input = host.getByTestId('ps-composer');
  const help = host.getByTestId('model-help');
  const send = host.getByTestId('btn-send');
  await help.waitFor();
  await input.fill('测试问题');
  assert(await send.isDisabled());
  await input.press('Enter');
  const wizard = await openSettings(help.getByRole('button'));
  await wizard.locator('.wiz-card').first().waitFor();
  assert.equal(requests.length, 0);
  await wizard.close();
  await seed([], undefined);
  await host.bringToFront();
  const selectArticle = () => host.locator('article p').evaluate(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    window.getSelection().removeAllRanges();
    window.getSelection().addRange(range);
  });
  await selectArticle();
  // 本轮：点图标＝打开快捷提问小窗；转移入口是收起态主图标——面板展开时先收起
  //（收起按「点外部」关小窗、草稿保留），重设同一选区让划选图标重现后再走转移
  await host.getByTestId('btn-page-quote').click();
  await host.getByTestId('quick-ask').waitFor();
  await host.getByTestId('btn-collapse').click();
  await host.getByTestId('ps-panel').waitFor({ state: 'hidden' });
  await selectArticle();
  await host.getByTestId('btn-page-quote').click();
  await host.getByTestId('quick-ask').waitFor();
  await host.getByTestId('ps-ball').click();
  const followup = host.getByTestId('quote-question');
  await followup.waitFor();
  await followup.fill('引用追问内容');
  await followup.press('Enter');
  const configure = await openSettings(help.getByRole('button'));
  await configure.getByTestId('model-preset').waitFor();
  await seed(models, 'a');
  await show();
  await help.waitFor({state:'hidden'});
  assert.equal(await input.inputValue(), '测试问题');
  await host.getByTestId('composer-quotes').waitFor();
  await configure.close();
  console.log('PASS 未配置阻止请求，打开向导，返回保留问题');

  await send.click();
  const retry = host.getByTestId('btn-retry-reply');
  const fix = host.getByTestId('btn-error-model-settings');
  await retry.waitFor();
  await fix.waitFor();
  assert.equal(requests.length, 1);
  await input.fill('未发送的草稿');
  await host.locator('article p').evaluate(el => el.textContent = '变化后的网页');
  await seed(models, 'b');
  const settings = await openSettings(fix);
  const field = settings.locator('#setting-modelName');
  await field.waitFor();
  assert.equal(await field.inputValue(), '模型a');
  await settings.close();
  await show();
  status = 200;
  await retry.evaluate(btn => { btn.click(); btn.click(); });
  await host.getByText('已恢复', { exact:true }).first().waitFor();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].model, 'mock-b');
  assert(JSON.stringify(requests[1]).includes('首次页面材料'));
  assert(JSON.stringify(requests[1]).includes('引用追问内容'));
  assert(!JSON.stringify(requests[1]).includes('变化后的网页'));
  assert.equal(await input.inputValue(), '未发送的草稿');
  const messages = await sw.evaluate(async () => {
    const store = await chrome.storage.local.get(null);
    return store['ps.s.' + store['ps.sessions'][0]].messages;
  });
  assert.deepEqual(messages.map(m => m.role), ['user', 'assistant']);
  assert.equal(messages[1].content, '已恢复');
  console.log('PASS 401 定位原配置，双击仅重发一次，复用快照与原问题，切换模型并保留草稿');

  status = 503;
  await send.click();
  await retry.waitFor();
  assert.equal(await fix.count(), 0);
  status = 200;
  await input.fill('后续问题');
  await send.click();
  await host.getByText('已恢复', { exact:true }).nth(1).waitFor();
  assert.equal(await retry.count(), 0);
  assert.equal(await host.getByText('编辑原问题').count(), 1);
  console.log('PASS 503 只展示重试，后续对话不被旧错误覆盖');

  await sw.evaluate(async models => {
    await chrome.storage.sync.set({ 'ps.modelProfile.a':models[0], 'ps.modelProfile.b':models[1] });
    await chrome.storage.local.set({ 'ps.modelProfiles.meta': {sync:true, initialized:true, activeId:'b'} });
  }, models);
  await host.getByTestId('btn-model-entry').filter({hasText:'mock-b'}).waitFor();
  await host.waitForTimeout(300);
  await sw.evaluate(() => chrome.storage.sync.remove('ps.modelProfile.b'));
  await help.waitFor();
  assert(await send.isDisabled());
  await help.getByText('选择模型 →').click();
  await host.getByRole('menuitemradio').first().click();
  await help.waitFor({state:'hidden'});
  assert.equal(await sw.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'].activeId), 'a');
  await seed(models, 'a');
  const opts = await ctx.newPage();
  await opts.goto(new URL('/options.html', sw.url()).href);
  assert.equal(await opts.getByTestId('opt-version').innerText(), version);
  await opts.setViewportSize({width:390,height:760});
  await opts.getByTestId('profile-delete').first().click();
  const replacement = opts.getByTestId('profile-replacement');
  assert.equal(await replacement.inputValue(), 'b');
  await replacement.selectOption('c');
  await opts.getByTestId('profile-delete-confirm').click();
  await opts.getByTestId('model-notice').filter({hasText:'模型c'}).waitFor();
  assert.equal(await sw.evaluate(async () => (await chrome.storage.local.get('ps.modelProfiles.meta'))['ps.modelProfiles.meta'].activeId), 'c');
  assert.equal(await opts.getByTestId('profile-card').count(), 2);
  console.log('PASS 面板已打开时同步删除不自动启用，手动选择，窄屏删除并确认替代模型');
} finally {
  await ctx?.close();
  mock.close();
  if (path.dirname(profile) === tmp && path.basename(profile).startsWith('model-recovery-')) {
    fs.rmSync(profile, {recursive:true, force:true, maxRetries:5, retryDelay:200});
  }
}
