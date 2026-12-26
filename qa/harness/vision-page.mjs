// node qa/harness/vision-page.mjs。独立 Edge、内存打包、截图由浏览器提供，模拟后台消息边界。
import { build } from 'vite';
import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const bundle = await build({
  configFile: false, logLevel: 'error',
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  plugins: [{ name: 'test', transform(code, id) {
    if (id.endsWith('visual-media.ts')) return code + "\nexport * from './visual-page';";
  } }],
  build: { write: false, target: 'chrome120', lib: {
    entry: path.resolve(import.meta.dirname, '../../src/content/visual-media.ts'), name: 'visual', formats: ['iife'],
  } },
});
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 680, height: 400 }, deviceScaleFactor: 1.5 });
  let count = 0;
  await page.exposeFunction('screenData', async () => {
    count++;
    return 'data:image/png;base64,' + (await page.screenshot()).toString('base64');
  });
  await page.setContent('<!doctype html><style>body{margin:0} #bg {width:150px;height:80px;background-image:url("https://img.invalid/bg.jpg")}</style>' +
    '<div id="bg"></div><canvas width=140 height=70></canvas><img alt="原图" width=180 height=90><img width=5 height=5>' +
    '<iframe style="display:block;border:0;width:200px;height:100px" srcdoc="<canvas width=140 height=60></canvas>"></iframe>' +
    '<video width=300 height=150></video><svg width=240 height=100><title>图表</title></svg><table style="width:200px;height:100px"><caption>指标</caption></table>' +
    '<img width=180 height=90 src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==">' +
    '<iframe width=200 height=200 src="about:blank#test.pdf"></iframe>');
  await page.addScriptTag({ content: bundle[0].output[0].code });
  await page.evaluate(() => {
    window.chrome = window.chrome || {};
    chrome.runtime = { sendMessage: async ({ type }) => type === 'visual.screen'
      ? { ok: true, dataUrl: await screenData() } : { ok: false, error: '图片不可用' } };
    // 只在测试页面记录 closed shadow，用真实输入验证授权，另测模拟点击无效。
    const original = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (options) {
      const node = original.call(this, options);
      if (this.id === '__pagesquire_visual_permission__') window.bar = node;
      return node;
    };
    document.querySelector('img').src = document.querySelector('canvas').toDataURL();
    window.cap = target => visual.capturePageVisual(target, new AbortController().signal);
  });
  const items = await page.evaluate(() => visual.listVisuals());
  assert.equal(items.filter(it => it.type === 'image').length, 2);
  assert.equal(items.filter(it => it.type === 'element').length, 5);
  for (const type of ['video', 'gif', 'document']) assert.ok(items.some(it => it.type === type));
  assert.deepEqual(items, await page.evaluate(() => visual.listVisuals()));
  const image = await page.evaluate(target => cap(target), items.find(it => it.label.includes('原图')));
  assert.equal(image[0].width, 140);
  const region = await page.evaluate(async () => {
    const password = document.createElement('input');
    password.type = 'password';
    password.style.cssText = 'position:absolute;left:0;top:0;opacity:0.75!important';
    document.body.append(password);
    const card = document.createElement('input');
    card.autocomplete = 'cc-number';
    document.querySelector('iframe').contentDocument.body.append(card);
    const send = chrome.runtime.sendMessage;
    try {
      chrome.runtime.sendMessage = msg => {
        if ([password, card].some(field => getComputedStyle(field).opacity !== '0')) throw Error('敏感字段未隐藏');
        return send(msg);
      };
      const result = await cap({ type: 'region', rect: { x: 0, y: 0, width: 200, height: 120 } });
      if (password.style.opacity !== '0.75' || password.style.getPropertyPriority('opacity') !== 'important' ||
          card.style.opacity !== '') throw Error('敏感字段原样式未恢复');
      return result;
    } finally {
      chrome.runtime.sendMessage = send;
      password.remove();
      card.remove();
    }
  });
  assert.deepEqual([region[0].width, region[0].height], [300, 180]);
  const canvas = await page.evaluate(target => cap(target), items.find(it => it.label.includes('canvas') && it.height === 60));
  assert.deepEqual([canvas[0].width, canvas[0].height], [210, 90]);
  console.log('目录、图片、区域、敏感字段遮挡与恢复、嵌套 iframe 裁剪通过');
  await page.evaluate(() => {
    document.body.innerHTML = '<div style="height:400px;background:#f00"></div><div style="height:400px;background:#0f0"></div>' +
      '<div style="height:170px;background:#00f"></div><input style="position:fixed;bottom:0">' +
      '<div id="fixed" style="height:40px;width:100%;background:black;position:fixed;top:0"></div>' +
      '<div id="__pagesquire_host__" style="height:100px;width:100%;background:white;position:fixed;top:0"></div>';
    scrollTo(0, 140);
    document.querySelector('input').focus();
    window.start = (signal = new AbortController().signal) => {
      window.signal = signal;
      window.outcome = visual.capturePageVisual({ type: 'page' }, signal).catch(e => e.message);
    };
    start();
    bar.querySelector('.primary').click();
  });
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'INPUT');
  assert.equal(await page.evaluate(() => scrollY), 140);
  const click = async selector => {
    const rect = await page.evaluate(sel => bar.querySelector(sel).getBoundingClientRect().toJSON(), selector);
    assert.ok(rect.left >= 0 && rect.right <= 680);
    await page.mouse.click(rect.x + rect.width / 2, rect.y + rect.height / 2);
  };
  await click('.secondary');
  assert.match(await page.evaluate(() => outcome), /拒绝/);
  assert.match(await page.evaluate(() => { start(signal); return outcome; }), /未获授权/);
  assert.equal(count, 2);
  await page.evaluate(() => {
    const s = new AbortController().signal;
    return Promise.all([0, 30].map(y => visual.capturePageVisual({ type: 'region',
      rect: { x: 4, y, width: 10, height: 20 } }, s)));
  });
  assert.equal(count, 3);
  await page.evaluate(() => start());
  await click('.primary');
  await page.waitForFunction(() => scrollY === 400);
  await click('.secondary');
  assert.match(await page.evaluate(() => outcome), /停止/);
  assert.equal(await page.evaluate(() => scrollY), 140);
  await page.evaluate(() => start());
  await click('.primary');
  const result = await page.evaluate(async () => {
    const images = await outcome;
    if (typeof images === 'string') return images;
    const pixels = [];
    for (const image of images) {
      const bitmap = await createImageBitmap(await (await fetch(image.dataUrl)).blob());
      const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      for (const y of (pixels.length ? [85] : [20, 70, 420])) {
        pixels.push([...ctx.getImageData(bitmap.width / 2, y * 1.5, 1, 1).data].slice(0, 3).map(c => +(c > 128)));
      }
    }
    return { pixels, y: scrollY, opacity: fixed.style.opacity, removed: !bar.host.isConnected };
  });
  assert.deepEqual(result, { pixels: [[0,0,0],[1,0,0],[0,1,0],[0,0,1]], y: 140, opacity: '', removed: true });
  await page.evaluate(() => {
    chrome.runtime.sendMessage = async () => ({ ok: false, error: '截图权限不可用' });
    start();
  });
  await click('.primary');
  assert.match(await page.evaluate(() => outcome), /截图权限不可用/);
  assert.deepEqual(await page.evaluate(() => [scrollY, !bar.host.isConnected, __pagesquire_host__.style.opacity]), [140, true, '']);
  console.log('可信授权、保留焦点、拒绝不重复、停止、整页像素、界面隐藏及恢复通过');
  await page.route('http://localhost/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><video muted width=320 height=180></video><img width=180 height=120>' }));
  await page.goto('http://localhost/');
  await page.addScriptTag({ content: bundle[0].output[0].code });
  const clip = execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i','color=red:s=320x180:r=10:d=1',
    '-f','lavfi','-i','color=blue:s=320x180:r=10:d=1','-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0',
    '-c:v','libvpx','-g','5','-f','webm','pipe:1'], { windowsHide: true }).toString('base64');
  await page.evaluate(async input => {
    const original = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (options) {
      const node = original.call(this, options);
      if (this.id === '__pagesquire_visual_permission__') window.bar = node;
      return node;
    };
    const gif = '47494638396101000100800000ff00000000ff' +
      ['44','4c','44'].map(data => '21f904000a0000002c0000000001000100000202' + data + '0100').join('') + '3b';
    document.querySelector('img').src = 'data:image/gif;base64,' +
      btoa(String.fromCharCode(...gif.match(/../g).map(byte => parseInt(byte,16))));
    window.video = document.querySelector('video');
    window.clip = new Blob([Uint8Array.from(atob(input), c => c.charCodeAt(0))], { type: 'video/webm' });
    video.src = URL.createObjectURL(clip);
    await new Promise(res => { video.onloadeddata = res; });
    if (!Number.isFinite(video.duration)) await new Promise(res => { video.onseeked = res; video.currentTime = 1e5; });
    await new Promise(res => { video.onseeked = res; video.currentTime = 0.1; });
    const items = visual.listVisuals();
    window.gifItem = items.find(it => it.type === 'gif');
    window.videoItem = items.find(it => it.type === 'video');
    window.frame = visual.freezeVideoFrame();
    window.read = (target, times) => visual.captureMedia({ ...target, times }, new AbortController().signal, frame);
    window.colors = async data => {
      const out = [];
      for (const item of data) {
        const img = await createImageBitmap(await (await fetch(item.dataUrl)).blob());
        const ctx = new OffscreenCanvas(1,1).getContext('2d');
        ctx.drawImage(img,0,0);
        const [r,,b] = ctx.getImageData(0,0,1,1).data;
        out.push(r > 180 ? 'red' : b > 180 ? 'blue' : 'unknown');
      }
      return out;
    };
    await new Promise(res => { video.onseeked = res; video.currentTime = 1.2; });
  }, clip);
  assert.deepEqual(await page.evaluate(() => read(gifItem).then(colors)), ['red','blue','red']);
  assert.deepEqual(await page.evaluate(() => read(gifItem,[0.15]).then(colors)), ['blue']);
  assert.deepEqual(await page.evaluate(() => read(videoItem).then(colors)), ['red']);
  await assert.rejects(page.evaluate(() => read({ ...videoItem, id: 'other' })), /提问时/);
  await page.evaluate(() => { window.extract = read(videoItem,[.1,1.5]).then(colors).catch(e => e.message); });
  await page.waitForFunction(() => window.bar?.host.isConnected);
  await click('.primary');
  assert.deepEqual(await page.evaluate(() => extract), ['red','blue']);
  assert.deepEqual(await page.evaluate(() => [video.currentTime, video.paused]), [1.2,true]);
  await page.setViewportSize({ width: 320, height: 540 });
  await page.evaluate(async () => {
    video.currentTime = .2;
    video.playbackRate = .25;
    await video.play();
    window.extract = read(videoItem, [1.5]).then(colors).catch(e => e.message);
  });
  await page.waitForFunction(() => window.bar?.host.isConnected);
  assert.ok(await page.evaluate(() => [...bar.querySelectorAll('button')].every(b => {
    const r = b.getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight;
  })));
  await click('.primary');
  assert.deepEqual(await page.evaluate(() => extract), ['blue']);
  assert.ok(await page.evaluate(() => !video.paused && video.currentTime < 1.1));
  console.log('GIF 代表帧和指定帧、提问时冻结原帧、跨视频拒绝、窄屏授权、暂停与播放状态恢复通过');
} finally {
  await browser.close();
}
