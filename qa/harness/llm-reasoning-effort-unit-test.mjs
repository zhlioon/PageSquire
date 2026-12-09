// reasoning:{effort:'low'} 端点白名单与 Responses 请求体/预算校验单元验证。
// 合成数据、stub fetch，不访问真实模型服务。esbuild 内存打包（write:false），不落盘。
// 用法：node qa/harness/llm-reasoning-effort-unit-test.mjs（退出码 0 为通过，任意工作目录可运行）
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');

const bundle = await build({
  stdin: { contents: `export * from './src/lib/llm';`, resolveDir: root, loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'esm',
});
const { streamChat, fitsLlmRequest, isVerifiedResponsesLowEffort } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name} ${extra}`); }
}

// —— mock 响应（各协议最小可完成流）——
const event = (...values) => values.map(x => `data: ${JSON.stringify(x)}\n\n`).join('');
const responsesOk = event(
  { type: 'response.output_text.delta', delta: 'ok' },
  { type: 'response.completed', response: { status: 'completed', output: [] } },
);
const chatOk = [
  'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":null}]}',
  '',
  'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
  '',
  'data: [DONE]',
  '',
].join('\n');
const messagesOk = event(
  { type: 'message_start' },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
  { type: 'message_delta', delta: { stop_reason: 'stop' } },
  { type: 'message_stop' },
);

const tools = [{ type: 'function', function: { name: 'lookup', description: 'look', parameters: { type: 'object', properties: { q: { type: 'string' } } } } }];
const msgs = [{ role: 'user', content: '总结这一页' }];
const zhipu = { llmBaseUrl: 'https://open.bigmodel.cn/api/v1', llmApiKey: 'k', llmModel: 'glm-5.3-flash', llmProtocol: 'responses' };

/** 跑一次 streamChat 并捕获发往指定端点的请求体（responses 协议 mock）。 */
async function captureBody(settings, messages, toolsArg, options) {
  let body, url;
  globalThis.fetch = async (u, init) => { url = String(u); body = JSON.parse(init.body); return new Response(responsesOk, { headers: { 'Content-Type': 'text/event-stream' } }); };
  let done = null, error = '';
  await streamChat(settings, messages, { onDelta: () => {}, onDone: (s, m) => { done = [s, m]; }, onError: m => { error = m; } }, undefined, toolsArg, options);
  return { body, url, done, error };
}

// —— 纯函数：端点白名单判断 ——
for (const [name, url, want] of [
  ['F1 国内端点命中', 'https://open.bigmodel.cn/api/v1', true],
  ['F2 末尾带斜杠命中', 'https://open.bigmodel.cn/api/v1/', true],
  ['F3 主机名大写命中', 'HTTPS://OPEN.BIGMODEL.CN/api/v1', true],
  ['F4 智谱 coding 端点不命中', 'https://open.bigmodel.cn/api/coding/paas/v4', false],
  ['F5 智谱裸域名不命中', 'https://open.bigmodel.cn', false],
  ['F6 z.ai 海外端点不命中', 'https://api.z.ai/api/v1', false],
  ['F7 OpenAI 端点不命中', 'https://api.openai.com/v1', false],
  ['F8 MiniMax 端点不命中', 'https://api.minimax.io/v1', false],
  ['F9 DeepSeek 端点不命中', 'https://api.deepseek.com', false],
  ['F10 Kimi 端点不命中', 'https://api.kimi.com/coding/v1', false],
]) check(name, isVerifiedResponsesLowEffort(url) === want, url);
{
  let ok = true;
  try { ok = isVerifiedResponsesLowEffort('') === false && isVerifiedResponsesLowEffort('not-a-url') === false; } catch { ok = false; }
  check('F11 空串与不合法 URL 返回 false 不抛异常', ok);
}

// —— 请求体：responses 协议按端点决定是否带 reasoning ——
const zhipuCapture = await captureBody(zhipu, msgs, tools);
check('R1 智谱国内端点请求体带 reasoning:{effort:low}',
  zhipuCapture.body && zhipuCapture.body.reasoning && zhipuCapture.body.reasoning.effort === 'low' && Object.keys(zhipuCapture.body.reasoning).length === 1,
  JSON.stringify(zhipuCapture.body?.reasoning));
check('R2 智谱请求正常完成且走 /responses', zhipuCapture.done && !zhipuCapture.error && zhipuCapture.url.endsWith('/responses'));

const slashCapture = await captureBody({ ...zhipu, llmBaseUrl: 'https://open.bigmodel.cn/api/v1/' }, msgs, tools);
check('R3 baseUrl 末尾斜杠同样命中', slashCapture.body?.reasoning?.effort === 'low' && !slashCapture.error);

// 对照端点：一律不带 reasoning；与智谱同构的端点（无 include 等专属字段）逐字段 deepEqual
const stripReasoning = ({ reasoning, ...rest }) => rest;
for (const [name, baseUrl, deepEqualCheck] of [
  ['R4 api.z.ai 不带 reasoning', 'https://api.z.ai/api/v1', true],
  ['R5 api.openai.com 不带 reasoning', 'https://api.openai.com/v1', false],
  ['R6 api.minimax.io 不带 reasoning', 'https://api.minimax.io/v1', true],
]) {
  const c = await captureBody({ ...zhipu, llmBaseUrl: baseUrl }, msgs, tools);
  check(name, !('reasoning' in c.body) && !c.error, JSON.stringify(c.body?.reasoning));
  if (deepEqualCheck) {
    try { assert.deepEqual(stripReasoning(zhipuCapture.body), c.body); check(`${name} 且其余字段与智谱版完全一致`, true); }
    catch (e) { check(`${name} 且其余字段与智谱版完全一致`, false, e.message); }
  }
}
{
  // OpenAI 原有的 encrypted_content 上报字段不受影响
  const openaiCapture = await captureBody({ ...zhipu, llmBaseUrl: 'https://api.openai.com/v1' }, msgs, tools);
  check('R7 api.openai.com 仍带 include encrypted_content',
    Array.isArray(openaiCapture.body?.include) && openaiCapture.body.include[0] === 'reasoning.encrypted_content');
}

// —— 预算：fitsLlmRequest 把 reasoning 字段计入请求体预算 ——
{
  const budgetOf = (inputTokens) => ({ contextWindow: 65536, inputTokens, outputTokens: 4096, safetyTokens: 0, source: 'estimated' });
  const L = 200;
  const fits = (settings, pad, budget) => fitsLlmRequest(settings, [{ role: 'user', content: 'x'.repeat(pad) }], tools, { budget });
  let p = 0;
  while (p < 10000 && fits(zhipu, p, budgetOf(L))) p++;
  check('P1 找到智谱版首个超预算的输入长度', p > 0 && p < 10000, String(p));
  check('P2 边界处智谱版被拒', !fits(zhipu, p, budgetOf(L)));
  // 同一请求发往 api.z.ai（请求体少 reasoning 字段）即放行 → 预算校验确实把该参数算进去了
  check('P3 同一边界请求发往 api.z.ai 放行', fits({ ...zhipu, llmBaseUrl: 'https://api.z.ai/api/v1' }, p, budgetOf(L)));
  check('P4 边界前一字符智谱版仍在预算内（恰好贴边）', fits(zhipu, p - 1, budgetOf(L)));
  // 反证：拒绝确实来自预算而非其他端点分支
  check('P5 放大预算后智谱版同请求放行', fits(zhipu, p, budgetOf(L + 64)));
}

// —— 其他协议不回归 ——
{
  let body = null;
  globalThis.fetch = async (_u, init) => { body = JSON.parse(init.body); return new Response(chatOk, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }); };
  await streamChat({ llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', llmApiKey: 'k', llmModel: 'glm-5.3', llmProtocol: 'chat-completions' }, msgs, { onDelta: () => {}, onDone: () => {}, onError: m => { throw new Error(m); } }, undefined, tools);
  check('C1 chat-completions 仍带 reasoning_effort:low', body?.reasoning_effort === 'low');
  check('C2 chat-completions 无 reasoning 字段', body && !('reasoning' in body));
}
{
  let body = null;
  globalThis.fetch = async (_u, init) => { body = JSON.parse(init.body); return new Response(messagesOk, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }); };
  await streamChat({ llmBaseUrl: 'https://open.bigmodel.cn/api/v1', llmApiKey: 'k', llmModel: 'glm-5.3-flash', llmProtocol: 'messages' }, msgs, { onDelta: () => {}, onDone: () => {}, onError: m => { throw new Error(m); } }, undefined, tools);
  check('C3 messages 协议无 reasoning 字段（白名单端点也不加）', body && !('reasoning' in body));
}

console.log(`\n${fail === 0 ? 'ALL PASS' : 'HAS FAIL'}: ${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
