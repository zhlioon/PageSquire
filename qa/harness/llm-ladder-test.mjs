// max_tokens 降级阶梯单元验证（stub fetch，不依赖网络/浏览器）
// 用法：node qa/harness/llm-ladder-test.mjs（前置：esbuild 打包 llm.ts → qa/tmp/llm-ladder.bundle.mjs）
import { streamChat } from '../tmp/llm-ladder.bundle.mjs';

const SSE_OK = [
  'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":null}]}',
  '',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
  '',
  'data: [DONE]',
  '',
].join('\n');

const settings = { llmApiKey: 'k', llmModel: 'm', llmBaseUrl: 'https://x/v4' };
const msg = [{ role: 'user', content: 'hi' }];
let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
}

// 场景A：前两档 400(指名 max_tokens)，末档(省略参数)成功 → 阶梯完整走完且流式正常
{
  const caps = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    caps.push(body.max_tokens ?? null);
    if (body.max_tokens !== undefined) {
      return new Response(
        JSON.stringify({ error: { code: '1210', message: 'max_tokens参数非法：限制数值范围[1,4096]' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      );
    }
    return new Response(SSE_OK, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  };
  const deltas = [];
  let done = null;
  await streamChat(settings, msg, {
    onDelta: (t) => deltas.push(t),
    onDone: (full, meta) => { done = [full, meta.finishReason]; },
    onError: (m) => { done = ['ERR', m]; },
  });
  check('A1 阶梯顺序 32768→8192→省略', JSON.stringify(caps) === '[32768,8192,null]', JSON.stringify(caps));
  check('A2 末档成功流式出正文', done && done[0] === 'OK' && done[1] === 'stop', JSON.stringify(done));
}

// 场景B：400 但错误与 max_tokens 无关 → 不降级，立即抛出且只发一次请求
{
  const caps = [];
  globalThis.fetch = async (_url, init) => {
    caps.push(JSON.parse(init.body).max_tokens ?? null);
    return new Response(
      JSON.stringify({ error: { code: '1214', message: '消息格式不合法' } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } },
    );
  };
  let thrown = null;
  try { await streamChat(settings, msg, { onDelta: () => {}, onDone: () => {}, onError: () => {} }); }
  catch (e) { thrown = e.message; }
  check('B1 非max_tokens的400不重试(仅1次请求)', caps.length === 1, JSON.stringify(caps));
  check('B2 错误信息透传', /HTTP 400.*消息格式不合法/.test(thrown ?? ''), thrown ?? '(未抛错)');
}

// 场景C：429 余额不足 → 不重试，附加换模型提示（原有行为保持）
{
  const calls = [];
  globalThis.fetch = async () => {
    calls.push(1);
    return new Response(
      JSON.stringify({ error: { code: '1113', message: '余额不足或无可用资源包,请充值。' } }),
      { status: 429, headers: { 'Content-Type': 'application/json' } },
    );
  };
  let thrown = null;
  try { await streamChat(settings, msg, { onDelta: () => {}, onDone: () => {}, onError: () => {} }); }
  catch (e) { thrown = e.message; }
  check('C1 429不重试(仅1次请求)', calls.length === 1, String(calls.length));
  check('C2 保留1113换模型提示', /资源包不可用/.test(thrown ?? ''), thrown ?? '(未抛错)');
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'HAS FAIL'}: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
