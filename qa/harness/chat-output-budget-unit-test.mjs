// 白盒单元验证：resolveChatBudget 输出预算（默认 32_768、窗口 1/8 缩放、maxOutputTokens
// 上限语义、显式请求缩放、窗口/输入/输出三条不等式与单调性）与请求层各协议的上限字段、
// 分段笔记输出预留。stub fetch，不依赖网络/浏览器。
// 用法：node qa/harness/chat-output-budget-unit-test.mjs
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');
const bundle = await build({
  stdin: {
    contents: `export { resolveChatBudget } from './src/lib/chat-budget';
export { streamChat } from './src/lib/llm';
export { analyzeLongArticle } from './src/lib/chat-long-read';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
});
const { resolveChatBudget, streamChat, analyzeLongArticle } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

// 目录未收录的地址（走保守估算）；重扫描用空 baseUrl 直接跳过目录匹配，聚焦纯函数不变量。
const UNKNOWN = { llmBaseUrl: 'https://qa.invalid/v1', llmModel: 'qa-unknown-model' };
const UNSPECIFIED = { llmBaseUrl: '', llmModel: 'qa-unknown-model' };
// 智谱三协议入口均为目录收录的大窗口模型（contextWindow 1_000_000、maxOutputTokens 131_072）。
const ZHIPU = {
  'chat-completions': { llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4', llmApiKey: 'qa-key', llmModel: 'glm-5.3-flash', llmProtocol: 'chat-completions' },
  responses: { llmBaseUrl: 'https://open.bigmodel.cn/api/v1', llmApiKey: 'qa-key', llmModel: 'glm-5.3-flash', llmProtocol: 'responses' },
  messages: { llmBaseUrl: 'https://open.bigmodel.cn/api/anthropic/v1', llmApiKey: 'qa-key', llmModel: 'glm-5.3-flash', llmProtocol: 'messages' },
};

// ---- 1. 大窗口目录模型：默认输出 32_768，输入额度按三条不等式保持 965_184 ----
{
  const budget = resolveChatBudget(ZHIPU.responses);
  assert.equal(budget.source, 'catalog');
  assert.equal(budget.contextWindow, 1_000_000);
  assert.equal(budget.outputTokens, 32_768);
  assert.equal(budget.inputTokens, 965_184);
  assert.equal(budget.safetyTokens, 2_048);
}

// ---- 2. 窗口缩放（不配输出上限）：默认输出按「窗口的 1/8」收缩 ----
{
  const estimated = resolveChatBudget(UNKNOWN);
  assert.equal(estimated.source, 'estimated');
  assert.equal(estimated.contextWindow, 131_072); // 2026-12-14 起兜底窗口为 128K（见 chat-budget.ts 依据注释）
  assert.equal(estimated.outputTokens, 16_384);
  // 只配窗口、不配任何上限：输出默认值仍随窗口缩放。
  assert.equal(resolveChatBudget({ ...UNKNOWN, llmLimits: { contextWindow: 100_000 } }).outputTokens, 12_500);
  assert.equal(resolveChatBudget({ ...UNKNOWN, llmLimits: { contextWindow: 8_000 } }).outputTokens, 1_000);
}

// ---- 3. maxOutputTokens 的上限语义：更小的值向下夹紧，更大的值不抬高默认输出 ----
{
  assert.equal(resolveChatBudget({ ...ZHIPU.responses, llmLimits: { maxOutputTokens: 1_024 } }).outputTokens, 1_024);
  const raised = resolveChatBudget({ ...ZHIPU.responses, llmLimits: { maxOutputTokens: 999_999 } });
  assert.equal(raised.outputTokens, 32_768);
  assert.equal(raised.source, 'catalog');
}

// ---- 4. 显式 requestedOutputTokens 同样受「窗口的 1/8」约束 ----
{
  assert.equal(resolveChatBudget(ZHIPU.responses, 8_192).outputTokens, 8_192);
  assert.equal(resolveChatBudget({ ...UNSPECIFIED, llmLimits: { contextWindow: 65_536 } }, 8_192).outputTokens, 8_192);
  assert.equal(resolveChatBudget(UNKNOWN, 8_192).outputTokens, 8_192); // 128K 估算窗口下 1/8 缩放不再压低显式请求
  assert.equal(resolveChatBudget({ ...UNSPECIFIED, llmLimits: { contextWindow: 8_000 } }, 8_192).outputTokens, 1_000);
  // 显式请求仍受配置的 maxOutputTokens 向下夹紧。
  assert.equal(resolveChatBudget({ ...ZHIPU.responses, llmLimits: { maxOutputTokens: 1_024 } }, 8_192).outputTokens, 1_024);
}

// ---- 5. 不变量扫描：窗口/输入上限/输出上限/显式请求组合下，结果为非负安全整数且 ----
// ----    inputTokens + outputTokens + safetyTokens <= contextWindow；            ----
// ----    配置 maxInputTokens 时 inputTokens + safetyTokens <= maxInputTokens。   ----
{
  const windows = [1, 7, 8, 9, 63, 64, 100, 1_000, 8_000, 32_768, 100_000, 262_143, 262_144, 262_145, 1_000_000];
  const maxInputs = [undefined, 1, 2, 5, 100, 5_000, 65_536, 262_144, 1_000_000];
  const maxOutputs = [undefined, 1, 2, 100, 1_024, 32_768, 131_072];
  const requested = [undefined, 1, 8, 1_024, 8_192, 32_768, 1_000_000];
  let scanned = 0;
  for (const contextWindow of windows) {
    for (const maxInputTokens of maxInputs) {
      for (const maxOutputTokens of maxOutputs) {
        for (const requestedOutputTokens of requested) {
          const limits = {
            contextWindow,
            ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
            ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
          };
          const budget = resolveChatBudget({ ...UNSPECIFIED, llmLimits: limits }, requestedOutputTokens);
          assert([budget.inputTokens, budget.outputTokens, budget.safetyTokens].every(
            value => Number.isSafeInteger(value) && value >= 0,
          ), `非负安全整数：${JSON.stringify(limits)} -> ${JSON.stringify(budget)}`);
          assert(budget.inputTokens + budget.outputTokens + budget.safetyTokens <= contextWindow,
            `窗口不等式：${JSON.stringify(limits)} -> ${JSON.stringify(budget)}`);
          if (maxInputTokens !== undefined) {
            assert(budget.inputTokens + budget.safetyTokens <= maxInputTokens,
              `输入上限不等式：${JSON.stringify(limits)} -> ${JSON.stringify(budget)}`);
          }
          scanned++;
        }
      }
    }
  }
  assert.equal(scanned, windows.length * maxInputs.length * maxOutputs.length * requested.length);
}

// ---- 6. inputTokens 随 maxInputTokens 全区间单调不减，单位步长只增 0 或 1（无跳变、无回落）----
{
  const windows = [1, 8, 63, 64, 8_000, 32_768, 100_000, 1_000_000];
  const combos = [undefined, { maxOutputTokens: 1_024 }, { requested: 8_192 }, { maxOutputTokens: 1_024, requested: 8_192 }];
  let swept = 0;
  for (const contextWindow of windows) {
    for (const combo of combos) {
      const budgetFor = (maxInputTokens) => resolveChatBudget({
        ...UNSPECIFIED,
        llmLimits: {
          contextWindow,
          ...(maxInputTokens === undefined ? {} : { maxInputTokens }),
          ...(combo?.maxOutputTokens === undefined ? {} : { maxOutputTokens: combo.maxOutputTokens }),
        },
      }, combo?.requested);
      const step = Math.max(1, Math.floor(contextWindow / 64));
      const fineLimit = Math.min(contextWindow + 16, 42_100); // 覆盖安全余量封顶点（约 40_960）
      let previous = budgetFor(1).inputTokens;
      for (let maxInputTokens = 2; maxInputTokens <= fineLimit; maxInputTokens++) {
        const current = budgetFor(maxInputTokens).inputTokens;
        assert(current >= previous && current - previous <= 1,
          `单调性跳变/回落：W=${contextWindow} maxInput=${maxInputTokens} ${previous}->${current}`);
        previous = current;
        swept++;
      }
      for (let maxInputTokens = fineLimit + step; maxInputTokens <= contextWindow + 16; maxInputTokens += step) {
        const current = budgetFor(maxInputTokens).inputTokens;
        assert(current >= previous, `单调性回落（粗扫）：W=${contextWindow} maxInput=${maxInputTokens} ${previous}->${current}`);
        previous = current;
        swept++;
      }
    }
  }
  assert(swept > 100_000);
}

// ---- 7. 请求层：三种协议发出的上限字段等于 budget.outputTokens（不配 limits 的大窗口模型）----
const SSE_BY_PROTOCOL = {
  'chat-completions': [
    'data: {"choices":[{"delta":{"content":"好"},"finish_reason":null}]}',
    '',
    'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
    '',
    'data: [DONE]',
    '',
  ].join('\n'),
  responses: [
    'data: {"type":"response.output_text.delta","delta":"好"}',
    '',
    'data: {"type":"response.completed","response":{}}',
    '',
  ].join('\n'),
  messages: [
    'data: {"type":"message_start","message":{"usage":{"input_tokens":1,"output_tokens":1}}}',
    '',
    'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"好"}}',
    '',
    'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}',
    '',
    'data: {"type":"message_stop"}',
    '',
  ].join('\n'),
};
const CAP_FIELD_BY_PROTOCOL = { 'chat-completions': 'max_tokens', responses: 'max_output_tokens', messages: 'max_tokens' };

let modelRequests = [];
globalThis.fetch = async (address, options = {}) => {
  const url = new URL(String(address));
  const protocol = Object.entries(CAP_FIELD_BY_PROTOCOL).find(([name]) => url.pathname.endsWith(`/${name === 'chat-completions' ? 'chat/completions' : name}`))?.[0];
  assert(protocol, `意外的请求：${url.origin}${url.pathname}`);
  modelRequests.push(JSON.parse(options.body));
  return new Response(SSE_BY_PROTOCOL[protocol], { status: 200, headers: { 'content-type': 'text/event-stream' } });
};

{
  for (const protocol of ['chat-completions', 'responses', 'messages']) {
    const settings = ZHIPU[protocol];
    modelRequests = [];
    const budget = resolveChatBudget(settings);
    assert.equal(budget.outputTokens, 32_768);
    let done = null;
    await streamChat(settings, [{ role: 'user', content: '你好' }], {
      onDelta() {},
      onDone(full, meta) { done = { full, finishReason: meta.finishReason }; },
      onError(message) { done = { error: message }; },
    }, undefined, undefined, { budget });
    assert(done && !done.error, `${protocol}：流应正常完成（${done?.error ?? '未回调'}）`);
    assert.equal(done.finishReason, 'stop');
    assert.equal(modelRequests.length, 1, `${protocol}：预算命中首档时不应降档重试`);
    assert.equal(modelRequests[0][CAP_FIELD_BY_PROTOCOL[protocol]], budget.outputTokens,
      `${protocol}：上限字段应等于 budget.outputTokens`);
    assert.equal(modelRequests[0].model, 'glm-5.3-flash');
  }
}

// ---- 8. 分段分析：分段请求携带 8_192 的输出预留（大窗口模型，原先只有 1_024）----
{
  const settings = ZHIPU['chat-completions'];
  const budget = resolveChatBudget(settings, 8_192);
  assert.equal(budget.outputTokens, 8_192);
  let segmentRequests = 0;
  globalThis.fetch = async (address, options = {}) => {
    const url = new URL(String(address));
    assert(url.pathname.endsWith('/chat/completions'), `意外的请求：${url.origin}${url.pathname}`);
    const body = JSON.parse(options.body);
    assert.equal(body.max_tokens, 8_192, `分段请求输出上限应为 8_192，实际 ${body.max_tokens}`);
    segmentRequests++;
    const content = `第${segmentRequests}段证据笔记。`;
    return new Response([
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: null }] })}`,
      '',
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`,
      '',
      'data: [DONE]',
      '',
    ].join('\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const article = Array.from({ length: 3 }, (_, index) =>
    `第${index + 1}段讨论了长文分段分析的输出预算问题，并给出对应验证结论。`).join('\n\n');
  const result = await analyzeLongArticle(settings, '分段预算验证长文', article, '输出上限是多少', () => true);
  assert(segmentRequests >= 1, '至少发出一次分段请求');
  assert.match(result, /【长文分段分析｜分段预算验证长文】/, `结果应携带分段分析抬头：${result.slice(0, 200)}`);
  assert.match(result, /已逐段处理 3 \/ 3 个片段/, `三个片段应全部送达分段请求：${result.slice(0, 200)}`);
  assert.match(result, /第1段证据笔记。/, `分段笔记应完整归并：${result.slice(0, 200)}`);
}

console.log('PASS chat-output-budget-unit-test：全部断言通过');
