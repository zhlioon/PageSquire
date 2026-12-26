// node qa/harness/vision-tools.mjs。真实对话端口、工具循环、视觉控制器。
// 模拟本地缓存、内容脚本、浏览器和模型服务，不访问网络。
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { setTimeout as wait } from 'node:timers/promises';

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/background/chat'; export * from './src/lib/vision-capability'; export * from './src/lib/chat-budget';", resolveDir: process.cwd() },
  bundle: true, write: false, platform: 'browser', format: 'esm',
  plugins: [{ name: 'cache', setup(b) {
    b.onResolve({ filter: /\/visual-cache$/ }, () => ({ path: 'mock', namespace: 'cache' }));
    b.onLoad({ filter: /.*/, namespace: 'cache' }, () => ({ contents: `
      export async function cacheVisual({label}) { return { id: label, label, width: 100, height: 100 }; }
      export async function readVisual(id) { return 'data:image/png;base64,' + btoa(id); }
    ` }));
  } }],
});
const { registerChatPort, visionKey, estimateInputTokens } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const profile = { id: 't', name: 'test', provider: '自定义', protocol: 'chat-completions', baseUrl: 'http://127.0.0.1:12345/v1', model: 'test', apiKey: 'fake' };
const key = await visionKey({ llmBaseUrl: profile.baseUrl, llmModel: profile.model, llmApiKey: profile.apiKey });
const store = { 'ps.modelProfiles.local': [profile], 'ps.modelProfiles.meta': { activeId: 't', sync: false, initialized: true } };
const local = {
  async get(keys) {
    const list = keys == null ? Object.keys(store) : [keys].flat();
    return Object.fromEntries(list.map(k => [k, structuredClone(store[k])]));
  },
  async set(items) { Object.assign(store, structuredClone(items)); },
  async remove(keys) { for (const k of [keys].flat()) delete store[k]; },
};
const listener = () => ({ addListener(fn) { this.emit = fn; } });
const onConnect = listener();
let requests, events, replies, port, ends, captures, simultaneous, peak, pause;
let extraItems = [];
globalThis.chrome = {
  storage: { local, sync: { get: async () => ({}) } },
  runtime: { onConnect, getPlatformInfo() {} },
  permissions: { async contains() { return true; } },
  tabs: { async sendMessage(_, msg) {
    if (msg.type === 'visual.list') return { ok: true, width: 800, height: 600, items: ['a','b','bad'].map(id => ({ type: 'image', id })).concat(extraItems) };
    if (msg.type === 'visual.end') { ends++; return; }
    if (msg.type === 'visual.get') captures++;
    peak = Math.max(peak, ++simultaneous);
    await wait(pause);
    simultaneous--;
    if (msg.type === 'page.inspect') return { ok: true, stats: { view: '100' } };
    if (msg.type === 'page.recapture') return { ok: true, text: 'page body', title: 'title', url: 'https://example.invalid/' };
    if (msg.target?.id === 'bad') return { ok: false, error: '图像不可用' };
    return { ok: true, data: [{ label: msg.target.id, dataUrl: 'data:image/png;base64,' + btoa(msg.target.id) }] };
  } },
};
registerChatPort();
globalThis.fetch = async (_, init) => {
  requests.push(JSON.parse(init.body));
  const reply = replies.shift();
  if (!reply) throw Error('意外请求');
  if (reply instanceof Response) return reply;
  const call = Array.isArray(reply);
  const delta = call ? { tool_calls: reply.map(([name, args], index) => ({
    index, id: 'tool-' + requests.length + '-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) } : { content: reply };
  return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: call ? 'tool_calls' : 'stop' }] }) + '\n\n');
};
const ask = (...ids) => ['view_visual', { targets: ids.map(id => ({ type: 'image', id })) }];
async function run(plan, { direct = false, disabled = false, stop = false, detach = false } = {}) {
  requests = []; events = []; replies = plan; ends = captures = peak = simultaneous = 0; pause = stop ? 60 : 4;
  store[key] = { state: disabled ? 'unsupported' : 'supported', at: Date.now() };
  const session = { id: 's', title: 'test', messages: [
    { role: 'user', content: '历史问题', ts: 1, images: [{ id: 'old', label: 'old' }] },
    { role: 'assistant', content: '历史答案', ts: 2 },
    { role: 'user', content: '看图', ts: 3, ...(direct ? { images: [{ id: 'direct', label: 'direct' }] } : {}) },
    { role: 'assistant', content: '', ts: 4, mid: 'm' },
  ] };
  store['ps.s.s'] = structuredClone(session);
  store['ps.sessions'] = ['s'];
  port = { name: 'ps-chat', sender: { tab: { id: 1 }, documentId: 'doc' }, onMessage: listener(), onDisconnect: listener(), postMessage: x => events.push(x) };
  onConnect.emit(port);
  port.onMessage.emit({ type: 'chat.start', session, sessionId: 's', mid: 'm', pageCtx: { url: 'https://example.invalid/' } });
  if (detach) port.onDisconnect.emit();
  for (let i = 0; i < 300; i++) {
    await wait(5);
    if (stop && captures) { port.onMessage.emit({ type: 'chat.stop' }); await wait(100); return; }
    if (detach && store['ps.s.s'].messages.at(-1)?.content) return store['ps.s.s'].messages.at(-1);
    if (['done', 'error'].includes(events.at(-1)?.type)) return events.at(-1);
  }
  port.onMessage.emit({ type: 'chat.stop' });
  throw Error('等待终态超时');
}

const result = await run([[ask('a','bad','b'), ['refresh_page', {}], ['inspect_page', {target:'stats'}]], [ask('a','bad','b')], '完成'], { direct: true });
assert.equal(result.full, '完成');
assert.equal(ends, 1);
assert.equal(captures, 3);
assert.ok(peak >= 3 && peak <= 4);
assert.deepEqual(result.images.map(i => i.id), ['a','b']);
assert(!JSON.stringify(events).includes('data:image'));
assert(!JSON.stringify(requests).includes('base64,' + btoa('old')));
assert(JSON.stringify(requests[0]).includes('base64,' + btoa('direct')));
assert(!JSON.stringify(requests[1]).includes('base64,' + btoa('direct')));
assert.deepEqual(requests[1].messages.slice(-4).map(m => m.role), ['tool','tool','tool','user']);
assert.equal(requests[1].messages.at(-1).content.filter(b => b.type === 'image_url').length, 2);
assert.match(requests[1].messages.at(-4).content, /图像不可用/);
assert(events.some(e => e.step?.state === 'partial'));
assert(!JSON.stringify(requests[2]).includes('data:image'));
assert(!requests[2].tools.some(t => t.function.name === 'view_visual'));
console.log('PASS 多图、局部失败、按序回喂、并发、防重、活动及引用');
const failed = await run([[ask('a')], new Response('model does not support images', { status: 400 })]);
assert.match(failed.message, /拒绝图片/);
assert.equal(store[key].state, 'unsupported');
assert.equal(failed.images, undefined);
profile.limits = { maxInputTokens: Math.ceil((estimateInputTokens(requests[0]) + 400) / .95) };
const limited = await run([[ask('a')], '模型已回复']);
assert.match(limited.full, /未发送给模型/);
assert(!JSON.stringify(requests).includes('data:image'));
assert.equal(limited.images, undefined);
extraItems = Array.from({ length: 37 }, (_, i) => ({ type: 'image', id: 'item' + i, label: '长标题'.repeat(40) }));
const compact = await run(['目录已截短']);
assert.equal(compact.full, '目录已截短');
assert.match(requests[0].messages.at(-1).content, /看图[\s\S]*视觉目录因输入预算不足已截短/);
extraItems = [];
delete profile.limits;
console.log('PASS 超预算回执、用户提示、未送达图片不落盘');
await run([[ask('a')]], { disabled: true });
assert.equal(captures, 0);
assert(!requests[0].tools.some(t => t.function.name === 'view_visual'));
await run([[ask('a')]], { stop: true });
assert.equal(ends, 1);
assert.equal(requests.length, 1);
assert(!events.some(e => ['done', 'error'].includes(e.type)));
const detached = await run([[ask('b')], '完成'], { detach: true });
assert.equal(detached.images[0].id, 'b');
assert(!JSON.stringify(store).includes('data:image'));
console.log('PASS 明确拒绝、非视觉模型、停止中止和断开后落盘');
