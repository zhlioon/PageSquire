// node qa/harness/vision-protocol.mjs；合成图片、模型、流和本机存储，不联网。
import { build } from 'esbuild';
import assert from 'node:assert/strict';

const { outputFiles } = await build({
  stdin: { contents: "export * from './src/lib/llm'; export * from './src/lib/vision-capability';", resolveDir: process.cwd() },
  bundle: true, write: false, format: 'esm', platform: 'node',
});
const lib = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'));
const local = {};
globalThis.chrome = { storage: { local: {
  get: async key => ({ [key]: local[key] }), set: async data => Object.assign(local, data),
} } };
let digits = '';
globalThis.OffscreenCanvas = class {
  getContext() { return { fillRect() {}, fillText(text) { digits = text; } }; }
  async convertToBlob() { return new Blob(['test']); }
};
const settings = { llmBaseUrl: 'https://example.invalid/v1', llmApiKey: 'private-key', llmModel: 'mock' };
const image = 'data:image/webp;base64,' + 'A'.repeat(500000);
let count = 0, body, response;
const event = (...events) => new Response(events.map(x => 'data: ' + JSON.stringify(x) + '\n\n').join(''));
globalThis.fetch = async (_, init) => { count++; body = JSON.parse(init.body); return response(); };
for (const llmProtocol of ['chat-completions', 'messages', 'responses']) {
  const s = { ...settings, llmProtocol };
  const rows = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'view_visual', arguments: '{}' } }] },
    { role: 'tool', content: 'receipt', tool_call_id: 'a' },
    { role: 'user', content: 'look', images: [image, image] },
  ];
  const opts = { budget: { inputTokens: 4000, outputTokens: 128 } };
  assert.equal(lib.fitsLlmRequest(s, rows, undefined, opts), true);
  assert.equal(lib.fitsLlmRequest(s, rows, undefined, { budget: { ...opts.budget, inputTokens: 3000 } }), false);
  assert.equal(lib.fitsLlmRequest(s, [{ role: 'user', content: image }], undefined, opts), false);
  response = () => llmProtocol === 'responses'
    ? event({ type: 'response.output_text.delta', delta: digits }, { type: 'response.completed', response: { status: 'completed' } })
    : llmProtocol === 'messages'
      ? event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: digits } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' })
      : event({ choices: [{ delta: { content: digits }, finish_reason: 'stop' }] });
  await lib.streamChat(s, rows, { onDelta() {}, onDone() {}, onError: assert.fail }, undefined, undefined, opts);
  const user = (body.input || body.messages).at(-1);
  assert.equal(user.images, undefined);
  const blocks = user.content;
  assert.equal(blocks.at(-3).text, 'look');
  if (llmProtocol === 'messages') {
    assert.equal(blocks[0].type, 'tool_result');
    assert.deepEqual(blocks.at(-1).source, { type: 'base64', media_type: 'image/webp', data: image.split(',')[1] });
  } else if (llmProtocol === 'responses') assert.deepEqual(blocks.at(-1), { type: 'input_image', image_url: image });
  else assert.deepEqual(blocks.at(-1), { type: 'image_url', image_url: { url: image } });
  const before = count;
  assert.equal(await lib.getVisionState(s), 'unknown');
  assert.deepEqual(await Promise.all([lib.ensureVision(s), lib.ensureVision(s)]), ['supported', 'supported']);
  assert.match(digits, /^\d{6}$/);
  assert(!JSON.stringify(body).includes(digits));
  assert.equal(await lib.ensureVision(s), 'supported');
  assert.equal(count, before + 1);
  console.log('PASS', llmProtocol, '图片、工具顺序、预算、并发探测和命中缓存');
}
for (const k of Object.keys(settings)) assert.equal(await lib.getVisionState({ ...settings, [k]: settings[k] + '2' }), 'unknown');
assert(!JSON.stringify(local).includes(settings.llmApiKey));
response = () => event({ choices: [{ delta: { content: '忽略' }, finish_reason: 'stop' }] });
assert.equal(await lib.ensureVision(settings, true), 'uncertain');
response = () => new Response('model does not support images', { status: 429 });
assert.equal(await lib.ensureVision(settings, true), 'uncertain');
for (const e of ['unsupported image format', 'HTTP 403: images not allowed', 'invalid image size', 'failed to fetch']) {
  assert.equal(await lib.noteVisionFailure(settings, e), false);
}
response = () => new Response('model does not support images', { status: 400 });
assert.equal(await lib.ensureVision(settings, true), 'unsupported');
assert.equal(await lib.noteVisionFailure(settings, new Error('该模型不支持图片输入')), true);
console.log('PASS 视觉能力隔离、手动重测、静默忽略、限流和明确拒绝');
