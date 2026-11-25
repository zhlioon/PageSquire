// 合成数据；先运行 esbuild src/lib/llm.ts --bundle --platform=node --format=esm --outfile=.scratch/llm-protocol-test.mjs
import assert from 'node:assert/strict';
import { testLlm } from '../../.scratch/llm-protocol-test.mjs';

const config = { llmBaseUrl: 'https://example.invalid/v1', llmApiKey: 'fake', llmModel: 'mock', llmProtocol: 'chat-completions' };
const body = (...events) => events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('');
const text = { choices: [{ delta: { content: 'OK' }, finish_reason: null }] };
const done = { choices: [{ delta: {}, finish_reason: 'stop' }] };
let request;
globalThis.fetch = async (_url, init) => { request = JSON.parse(init.body); return new Response(body(text, done), { headers: { 'Content-Type': 'text/event-stream' } }); };
assert.equal((await testLlm(config)).ok, true);
assert.equal(request.stream, true);
globalThis.fetch = async () => new Response(body(text), { headers: { 'Content-Type': 'text/event-stream' } });
assert.equal((await testLlm(config)).ok, false, '断流不能标记成功');
globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { headers: { 'Content-Type': 'application/json' } });
assert.equal((await testLlm(config)).ok, false, '非流式 JSON 不能标记成功');
globalThis.fetch = async () => new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 });
assert.match((await testLlm(config)).message, /401/);
globalThis.fetch = async () => { throw new DOMException('aborted', 'AbortError'); };
assert.equal((await testLlm(config)).ok, false);
console.log('PASS chat connection verifies stream, truncation, JSON, auth, abort');
