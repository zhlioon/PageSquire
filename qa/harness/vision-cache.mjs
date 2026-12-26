// node qa/harness/vision-cache.mjs。独立浏览器 IndexedDB，模拟扩展 local 存储和 onChanged 事件。
import assert from 'node:assert/strict';
import path from 'node:path';
import { build } from 'vite';
import { chromium } from 'playwright-core';

const output = await build({
  configFile: false, logLevel: 'error', build: { write: false, target: 'chrome116', lib: {
    entry: path.resolve(import.meta.dirname, '../../src/background/visual-cache.ts'), name: 'cache', formats: ['iife'],
  } },
});
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  for (const legacy of [false, true]) {
    const page = await browser.newPage();
    await page.route('http://localhost/**', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    await page.goto('http://localhost/');
    const install = () => page.addScriptTag({ content: output[0].output[0].code });
    await install();
    await page.evaluate(legacy => {
      window.records = { 'ps.settings': { other: true } };
      window.reads = [];
      window.at = Date.now();
      Date.now = () => at;
      window.local = {
        async get(keys) {
          reads.push(keys);
          const snapshot = structuredClone(Object.fromEntries(Object.entries(records).filter(([key]) => !keys || keys.includes(key))));
          if (window.hold) await hold;
          return snapshot;
        },
      };
      if (!legacy) local.getKeys = async () => Object.keys(records);
      window.chrome = window.chrome || {};
      chrome.storage = { local };
      window.update = changes => {
        const event = {};
        for (const [key, value] of Object.entries(changes)) {
          event[key] = { oldValue: records[key], newValue: value };
          if (value) records[key] = value;
          else delete records[key];
        }
        return cache.releaseUnused(event);
      };
      const png = document.createElement('canvas').toDataURL();
      window.save = () => cache.cacheVisual({ dataUrl: png, width: 300, height: 150, label: '测试图' });
      window.alive = id => cache.readVisual(id, false).then(() => true, () => false);
    }, legacy);
    assert.equal(await page.evaluate(async () => {
      const refs = await Promise.all([save(),save(),save()]);
      window.ref = refs[0];
      const bytes = await cache.pruneVisuals();
      return refs.every(r => r.id === ref.id) && ref.id.length === 64 &&
        bytes === (await (await fetch(await cache.readVisual(ref.id))).blob()).size;
    }), true);
    assert.equal(await page.evaluate(async () => {
      window.msg = { images: [ref] };
      window.session = { messages: [msg,msg] };
      window.queueItem = { items: [{ msg }] };
      await update({ 'ps.s.a': session, 'ps.s.b': session, 'ps.q.b': queueItem, 'ps.d.__blank__': msg });
      await update({ 'ps.s.a': { messages: [msg] } });
      return reads.length;
    }), 0);
    const refs = await page.evaluate(async () => {
      const result = [];
      for (const change of [
        { 'ps.s.a': null },                      // 删会话，共用
        { 'ps.s.b': { messages: [] } },          // 截断
        { 'ps.q.b': null },                      // 取消排队
        { 'ps.d.__blank__': { composer: '保留正文' } }, // 删除最后的引用
      ]) {
        await update(change);
        result.push(await alive(ref.id));
      }
      await save();
      await update({ 'ps.q.b': queueItem });
      await update({ 'ps.q.b': null, 'ps.s.b': session }); // 出队与写入原子转移
      result.push(await alive(ref.id));
      await update({ 'ps.s.b': null });
      result.push(await alive(ref.id));
      await save();
      await update({ 'ps.q.a': queueItem });
      await update({ 'ps.q.a': null });
      result.push(await alive(ref.id));
      return { result, reads };
    });
    assert.deepEqual(refs.result, [true,true,true,false,true,false,false]);
    assert.equal(refs.reads.length, 1);
    if (legacy) assert.deepEqual(refs.reads, [null]);
    else assert.ok(refs.reads[0].every(key => /^ps\.[sqd]\./.test(key)));

    // 重新执行脚本，模拟 SW 冷唤醒。让首次扫描停在取得快照之后，再交错新增和删除。
    await install();
    const race = await page.evaluate(async () => {
      await save();
      await update({ 'ps.s.1': session, 'ps.s.2': session });
      window.hold = new Promise(resolve => { window.resume = resolve; });
      const first = update({ 'ps.s.1': null });
      while (reads.length < 2) await new Promise(res => setTimeout(res, 0));
      const second = update({ 'ps.s.2': null, 'ps.d.3': msg });
      resume();
      await Promise.all([first, second]);
      const exists = await alive(ref.id);
      await update({ 'ps.d.3': null });
      return [exists, await alive(ref.id), reads.length];
    });
    assert.deepEqual(race, [true,false,2]);
    assert.deepEqual(await page.evaluate(async () => {
      const month = 30 * 86400_000;
      await save();
      at += month - 1;
      const before = await alive(ref.id);
      at++;
      const boundary = await alive(ref.id); // 预览不续期
      await save();
      at += month - 1;
      await cache.readVisual(ref.id);       // 真正使用续期
      at += month - 1;
      const afterTouch = await alive(ref.id);
      at++;
      return [before, boundary, afterTouch, await cache.pruneVisuals(), await alive(ref.id)];
    }), [true,false,true,0,false]);

    // 用真实 IDB 事务写入等效字节元数据，避免生成大量图片或占用 200 MiB 测试磁盘。
    const lru = await page.evaluate(async () => {
      const unit = 1024 * 1024;
      const db = await new Promise(resolve => {
        const req = indexedDB.open('ps-visuals');
        req.onsuccess = () => resolve(req.result);
      });
      async function seed(sizes) {
        const tx = db.transaction(['entries','images'], 'readwrite');
        sizes.forEach((mb,i) => {
          const id = 'img' + i;
          tx.objectStore('entries').put({ id, bytes: mb * unit, used: at - sizes.length + i });
          tx.objectStore('images').put(new Blob(['test']), id);
        });
        await new Promise(resolve => { tx.oncomplete = resolve; });
      }
      const results = [];
      await seed([1,10,191]);
      results.push(await cache.pruneVisuals() / unit, await alive('img0'), await alive('img1'), await alive('img2'));
      await cache.pruneVisuals(true);
      await seed([100,100]);
      results.push(await cache.pruneVisuals() / unit);
      await cache.readVisual('img0');
      await save();
      results.push(await alive('img0'), await alive('img1'), await alive(ref.id));
      await cache.pruneVisuals(true);
      results.push(await alive('img0'), await alive(ref.id), await cache.pruneVisuals());
      db.close();
      return results;
    });
    assert.deepEqual(lru, [191,false,false,true,200,true,false,true,false,false,0]);
    console.log((legacy ? '无 getKeys' : '有 getKeys') + '：并发去重、引用释放、冷启动交错、30 天、200 MiB、LRU 和清空通过');
    await page.close();
  }
} finally {
  await browser.close();
}
