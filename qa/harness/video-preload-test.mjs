// node qa/harness/video-preload-test.mjs，内存中的 B 站、浏览器和时钟夹具。
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import path from 'node:path';

const bundle = await build({
  stdin: { resolveDir: path.resolve(import.meta.dirname, '../..'), contents: `
    export * from './src/background/video-preload';
    export * from './src/content/video-preload';
    export * from './src/lib/bili-feedback';
    export * from './src/lib/bili-feedback-full';
    export * from './src/lib/bili-comments-full';
    export * from './src/lib/feedback-cache';` },
  bundle: true, write: false, format: 'esm', platform: 'browser',
});
const src = 'data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64');
const { trackVideoPreload, startVideoPreload, preloadFeedback, readBiliFeedback, readBiliFeedbackFull,
  readCommentsFull, feedbackCache, FeedbackCache } = await import(src);
const bvid = 'BV1TEST06001';
const url = 'https://www.bilibili.com/video/' + bvid;
const key = bvid + ':1';
const request = { url, ref: { bvid, page: 1 }, title: '', kind: 'danmaku' };
const tab = { id: 1, url, active: true, windowId: 1 };
const sender = { tab, url, frameId: 0 };
const win = { focused: true };
const stored = {}, messages = [];
globalThis.chrome = {
  storage: { session: {
    get: async k => ({ [k]: stored[k] }), set: async o => Object.assign(stored, o), remove: async k => { delete stored[k]; },
  } },
  runtime: { id: 'fixture', onMessage: { addListener() {}, removeListener() {} },
    sendMessage: async m => { messages.push(m); return { ok: true }; } },
  tabs: { get: async () => tab }, windows: { get: async () => win },
};
const player = { currentTime: 0, paused: false };
let clock = 0, running = false;
globalThis.window = Object.assign(new EventTarget(), {
  setInterval() { running = true; return 1; },
  clearInterval() { running = false; },
});
globalThis.document = Object.assign(new EventTarget(), { querySelector: () => player, hasFocus: () => win.focused });
globalThis.location = { href: url };
const nativePerformance = performance;
globalThis.performance = { now: () => clock };
const panel = { current: false };
const tracker = trackVideoPreload(key, panel);
function advance(n) {
  for (let i = 0; i < n; i++) {
    clock += 1000;
    if (!player.paused) player.currentTime++;
    tracker.tick();
  }
}
advance(30);
player.currentTime += 2000;
player.paused = true;
advance(90);
player.paused = false;
win.focused = false;
window.dispatchEvent(new Event('blur'));
assert.equal(running, false);
advance(62);
assert.equal(await startVideoPreload(sender, key, 0), false);
win.focused = true;
window.dispatchEvent(new Event('focus'));
advance(29);
assert.equal(messages.length, 0);
advance(1);
panel.current = true;
tracker.tick();
assert.equal(messages.length, 1);
await Promise.resolve();
clock += 480_000;
assert.equal(running, false);
assert.equal(messages.length, 1);
tracker.panelOpened();
assert.equal(messages.length, 2);
tracker.dispose();
globalThis.performance = nativePerformance;
assert.equal(await startVideoPreload({ ...sender, frameId: 9 }, key, 1), false);
assert.equal(await startVideoPreload({ ...sender, url: 'https://example.org' }, key, 1), false);
assert.equal(await startVideoPreload(sender, bvid + ':2', 1), false);
tab.active = false;
assert.equal(await startVideoPreload(sender, key, 1), false);
tab.active = true;
console.log('PASS 播放累计、跳播、暂停、失焦、双触发去重和消息来源核验');

let account = 0;
const calls = [];
const json = data => Response.json({ code: 0, data });
const comment = (id, reply = false) => ({
  rpid: id, content: { message: '账号' + account }, rcount: reply ? 0 : 1, parent: reply ? 1 : 0, root: reply ? 1 : 0,
});
globalThis.fetch = async u => {
  const { pathname, searchParams: p } = new URL(u);
  const api = pathname.split('/').pop();
  if (api === 'nav') return json({ isLogin: account === null ? null : !!account, mid: account,
    wbi_img: { img_url: 'a'.repeat(32), sub_url: 'b'.repeat(32) } });
  calls.push(api + (p.get('segment_index') ?? ''));
  if (api === 'view') return json({ aid: 1, bvid, pages: [{ page: 1, cid: 55, duration: 1080 }, { page: 2, cid: 56, duration: 90 }] });
  if (api === 'main') return json({ cursor: { is_end: true }, replies: [comment(1)] });
  if (api === 'reply') return json({ page: { count: 1 }, replies: [comment(2, true)] });
  if (api === 'seg.so') {
    const unit = Number(p.get('segment_index'));
    const bytes = [8, unit, 16, 100, 58, 1, 64 + unit];
    return new Response(new Uint8Array([10, bytes.length, ...bytes]));
  }
  throw Error('意外网络访问 ' + pathname);
};
const warm = preloadFeedback(url, 380, new AbortController().signal);
await new Promise(done => setTimeout(done, 70));
const local = await readBiliFeedback({ ...request, position: 420 });
assert.equal(local.scannedCount, 1);
await warm;
assert.deepEqual(calls.filter(s => s.startsWith('seg')), ['seg.so2', 'seg.so1', 'seg.so3']);
assert.equal(calls.filter(s => s === 'view').length, 1);
assert.equal(calls.filter(s => s === 'reply').length, 1);
const initial = calls.length;
await preloadFeedback(url, 1, new AbortController().signal);
const noWait = { timings: { wait: async () => { throw Error('缓存命中不应等待网络间隔'); } } };
const all = await readBiliFeedbackFull(request, undefined, undefined, noWait);
assert.deepEqual(all.addedRecords.map(r => r.id), ['1', '2', '3']);
const comments = { ...request, kind: 'comments' };
const guest = await readCommentsFull(comments, undefined, undefined, noWait);
assert.equal(guest.login, false);
assert.equal(guest.snapshot.records.length, 2);
assert.equal((await readBiliFeedback({ ...comments, order: 'hot' })).records.length, 1);
const restarted = await import(src + '#restart');
assert.equal((await restarted.readBiliFeedbackFull(request, undefined, undefined, noWait)).snapshot.records.length, 3);
assert.equal(calls.length, initial);
assert.deepEqual(Object.keys(stored), ['ps.feedback.preload']);
console.log('PASS 当前段优先、共享在途请求、整片按序、评论主楼与回复、局部命中、SW 重启后复用');
for (account of [11, 12, null, null]) {
  const before = calls.length;
  const result = await readBiliFeedback({ ...comments, order: 'hot' });
  assert.equal(result.records[0].text, '账号' + account);
  assert.equal(calls.length, before + 1);
}
const otherPart = await readBiliFeedback({ ...request, position: 2, ref: { bvid, page: 2 } });
assert.equal(otherPart.cid, 56);
const now = Date.now;
Date.now = () => now() + 301_000;
assert.equal(await feedbackCache(key), undefined);
assert.deepEqual(stored, {});
account = 0;
const oldRequests = calls.length;
await preloadFeedback(url, 0, new AbortController().signal);
assert.ok(calls.length > oldRequests);
Date.now = now;
console.log('PASS 游客→登录→切换账号、未知身份不复用、分 P 隔离、到期释放，超时后重新展开可再预取');
const pool = new FeedbackCache(key), controller = new AbortController();
const first = pool.read(url, controller.signal, () => new Promise((_, reject) =>
  controller.signal.addEventListener('abort', () => reject(controller.signal.reason))));
const second = pool.read(url, new AbortController().signal, async () => '用户问答');
controller.abort();
await assert.rejects(first, { name: 'AbortError' });
assert.equal(await second, '用户问答');
await assert.rejects(pool.read(url + '/bad', controller.signal, async () => 0));
const signal = new AbortController().signal;
await assert.rejects(pool.read(url + '/bad', signal, async () => { throw Error('429'); }));
assert.equal(await pool.read(url + '/bad', signal, async () => 2), 2);
console.log('PASS 预加载取消后用户继续读取、失败不缓存');
