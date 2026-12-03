// 字幕登录状态边界。内存 mock，不访问真实 B 站或浏览器账号。
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const result = await build({
  stdin: {
    contents: "export { fetchSubtitle } from './src/lib/bilibili.ts';",
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
});
const moduleUrl = 'data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64');
const originalTimeout = globalThis.setTimeout;
const originalFetch = globalThis.fetch;
// 避免真实等待字幕空列表重试，其余定时保持原样。
globalThis.setTimeout = (fn, ms, ...args) => originalTimeout(fn, ms === 2000 ? 0 : ms, ...args);
const { fetchSubtitle } = await import(moduleUrl);
const keys = {
  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
};
let scenario;
let calls;
globalThis.fetch = async (url, options = {}) => {
  const target = new URL(String(url));
  calls.push({ path: target.pathname, credentials: options.credentials });
  if (target.pathname.endsWith('/nav')) {
    if (scenario.probeFails && calls.filter(call => call.path.endsWith('/nav')).length === 1) {
      throw new Error('登录状态请求失败');
    }
    const data = { wbi_img: keys };
    if (scenario.login !== null) data.isLogin = scenario.login;
    return new Response(JSON.stringify({ code: scenario.login === false ? -101 : 0, data }));
  }
  if (target.pathname.endsWith('/v2')) {
    if (scenario.playerError) return new Response(JSON.stringify({ code: -403, message: '风控' }));
    const subtitles = scenario.track
      ? [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: 'https://fixture.hdslb.com/subtitle' }]
      : [];
    return new Response(JSON.stringify({ code: 0, data: { subtitle: { subtitles } } }));
  }
  if (target.pathname === '/subtitle') {
    if (scenario.brokenTrack) return new Response('', { status: 503 });
    return new Response(JSON.stringify({ body: [{ from: 0, to: 90, content: '字幕内容' }] }));
  }
  throw new Error('未知测试请求 ' + target.pathname);
};

async function check(name, spec) {
  scenario = spec;
  calls = [];
  let outcome;
  try {
    outcome = await fetchSubtitle('BVtest', 1, undefined, 100);
  } catch (error) {
    outcome = error.message;
  }
  assert.equal(calls[0].path, '/x/web-interface/nav', name);
  assert.equal(calls[0].credentials, 'include', name);
  if (spec.success) {
    assert.equal(outcome.lines[0].content, '字幕内容', name);
  } else {
    assert.equal(typeof outcome, 'string', name);
    assert.equal(outcome.includes('当前浏览器未登录 B 站，请登录后重试'), spec.login === false && !spec.probeFails, name);
    assert.ok(outcome.includes(spec.playerError ? 'code=-403' : spec.brokenTrack ? 'HTTP 503' : '未取到字幕'), name);
  }
  console.log('PASS ' + name);
}

try {
  await check('匿名空列表提示登录', { login: false });
  await check('已登录空列表保留错误', { login: true });
  await check('匿名可用字幕正常返回', { login: false, track: true, success: true });
  await check('未知登录状态保留原错误', { login: null });
  await check('登录检查失败不阻断可用字幕', { login: null, probeFails: true, track: true, success: true });
  await check('匿名风控保留错误并提示登录', { login: false, playerError: true });
  await check('匿名下载错误保留错误并提示登录', { login: false, track: true, brokenTrack: true });
  await check('登出后重新检查登录态', { login: false });
  await check('登录后重新检查登录态', { login: true });
} finally {
  globalThis.setTimeout = originalTimeout;
  globalThis.fetch = originalFetch;
}
