// Generate the built-in catalog from a reviewed models.dev v2 snapshot.
// Usage: node tools/update-model-presets.mjs [path-to-snapshot.json]
// 说明：
// - 只替换 src/shared/model-presets.ts 中 <<GENERATED:MODEL_PRESETS:BEGIN/END>> 标记之间的数据段，
//   标记外的类型说明与辅助函数（matchPresetByUrl 等）为手写代码，本脚本绝不覆盖。
// - 生成后从数据推导预设域名清单，与 public/manifest.json 的 host_permissions 校验：
//   缺失任一模式即报错退出（GitHub Actions 中将阻止 PR 创建），并打印期望清单便于合并。
import { readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const FETCH_URL = 'https://models.dev/experimental/v2.0/api.json';
const groups = {
  'OpenAI': ['openai'], 'Anthropic': ['anthropic'], 'Google': ['google'], 'DeepSeek': ['deepseek'],
  '智谱 AI': ['zhipuai','zhipuai-coding-plan','zai','zai-coding-plan'],
  'Kimi / Moonshot': ['moonshotai-cn','moonshotai','kimi-code-plan-cn','kimi-code-plan-global'],
  '阿里云百炼': ['alibaba-cn','alibaba','alibaba-coding-plan-cn','alibaba-coding-plan','alibaba-token-plan-cn','alibaba-token-plan'],
  'MiniMax': ['minimax-cn','minimax','minimax-cn-coding-plan','minimax-coding-plan'],
  '火山方舟': ['volcengine','volcengine-coding-plan'],
  '腾讯 TokenHub': ['tencent-tokenhub','tencent-token-plan','tencent-coding-plan'],
  '小米 MiMo': ['xiaomi','xiaomi-token-plan-cn','xiaomi-token-plan-sgp','xiaomi-token-plan-ams'],
  '阶跃星辰': ['stepfun','stepfun-ai','stepfun-ai-step-plan','stepfun-step-plan'],
};
// 完整中文标签（厂家列表展示）：按 models.dev provider id 区分国内/海外/套餐/区域；
// 同一 id 的多协议预设共用同一 label。新增 provider 时必须同步补 label，否则报错。
const labels = {
  'openai': 'OpenAI',
  'anthropic': 'Anthropic',
  'google': 'Google',
  'deepseek': 'DeepSeek（官方）',
  'zhipuai': '智谱（国内版）',
  'zhipuai-coding-plan': '智谱（国内版·Coding 套餐）',
  'zai': '智谱（海外版）',
  'zai-coding-plan': '智谱（海外版·Coding 套餐）',
  'moonshotai-cn': 'Kimi（国内版）',
  'moonshotai': 'Kimi（海外版）',
  'kimi-code-plan-cn': 'Kimi（国内版·Coding 套餐）',
  'kimi-code-plan-global': 'Kimi（海外版·Coding 套餐）',
  'alibaba-cn': '阿里云百炼（国内版）',
  'alibaba': '阿里云百炼（国际版）',
  'alibaba-coding-plan-cn': '阿里云百炼（国内版·Coding 套餐）',
  'alibaba-coding-plan': '阿里云百炼（国际版·Coding 套餐）',
  'alibaba-token-plan-cn': '阿里云百炼（国内版·Token 套餐）',
  'alibaba-token-plan': '阿里云百炼（国际版·Token 套餐）',
  'minimax-cn': 'MiniMax（国内版）',
  'minimax': 'MiniMax（海外版）',
  'minimax-cn-coding-plan': 'MiniMax（国内版·Coding 套餐）',
  'minimax-coding-plan': 'MiniMax（海外版·Coding 套餐）',
  'volcengine': '火山方舟（国内版）',
  'volcengine-coding-plan': '火山方舟（国内版·Coding 套餐）',
  'tencent-tokenhub': '腾讯 TokenHub',
  'tencent-token-plan': '腾讯 TokenHub（Token 套餐）',
  'tencent-coding-plan': '腾讯 TokenHub（Coding 套餐）',
  'xiaomi': '小米 MiMo（官方）',
  'xiaomi-token-plan-cn': '小米 MiMo（国内·Token 套餐）',
  'xiaomi-token-plan-sgp': '小米 MiMo（新加坡·Token 套餐）',
  'xiaomi-token-plan-ams': '小米 MiMo（欧洲·Token 套餐）',
  'stepfun': '阶跃星辰（国内版）',
  'stepfun-ai': '阶跃星辰（海外版）',
  'stepfun-ai-step-plan': '阶跃星辰（海外版·Step 套餐）',
  'stepfun-step-plan': '阶跃星辰（国内版·Step 套餐）',
};
const protocols = new Set(['chat-completions', 'responses', 'messages']);
const file = process.argv[2];
const raw = file ? await readFile(file, 'utf8') : await (async () => {
  const res = await fetch(FETCH_URL, { signal: AbortSignal.timeout(120_000) });
  if (!res.ok) throw new Error(`models.dev HTTP ${res.status}`);
  const text = await res.text();
  if (text.length > 30_000_000) throw new Error('Catalog exceeds maximum expected size');
  return text;
})();
const source = JSON.parse(raw);
if (!source || Array.isArray(source) || typeof source !== 'object') throw new Error('Invalid catalog root');
const result = [];
// 模型窗口上限（models.dev 各模型 limit.context / limit.output）：按「provider id（预设 id 前缀）
// → 模型 id」两级索引随名单一并生成，运行时由 catalogModelLimits 优先查询。
const limitsByProvider = new Map();
// 排除规则报告（模型名 = providerId/modelId）：
const excludedNoLimit = []; // 规则①：limit.context 或 limit.output 缺失 / 非正数 → 无窗口数据不收
const excludedAudio = [];   // 规则②：modalities.input 含 audio（语音对话模型）→ 不进候选
const isPositiveInteger = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
for (const [provider, ids] of Object.entries(groups)) {
  let found = 0;
  for (const id of ids) {
    const data = source[id];
    if (!data) throw new Error(`Missing configured provider ${id}; review upstream changes`);
    if (typeof data.name !== 'string' || !data.models || typeof data.models !== 'object' || Array.isArray(data.models)) throw new Error(`Invalid provider ${id}`);
    const label = labels[id];
    if (!label) throw new Error(`Missing label mapping for ${id}; add it to labels in tools/update-model-presets.mjs`);
    const byEndpoint = new Map();
    const providerLimits = new Map();
    for (const [modelId, model] of Object.entries(data.models)) {
      if (!model || model.type !== 'chat' || model.status === 'deprecated' || !model.modalities?.input?.includes('text') || !model.modalities?.output?.includes('text')) continue;
      if (model.id !== modelId || modelId.length > 200 || /[\u0000-\u001f]/.test(modelId)) throw new Error(`Invalid model id in ${id}`);
      // 排除规则①：无上下文/输出上限数据（非正数或缺席）的模型不收——运行时不再估算窗口。
      const context = model.limit?.context;
      const output = model.limit?.output;
      if (!isPositiveInteger(context) || !isPositiveInteger(output)) { excludedNoLimit.push(`${id}/${modelId}`); continue; }
      // 排除规则②：输入模态含 audio 的语音对话模型不进候选。
      if (model.modalities?.input?.includes('audio')) { excludedAudio.push(`${id}/${modelId}`); continue; }
      providerLimits.set(modelId, { contextWindow: context, maxOutputTokens: output });
      for (const [protocol, api] of Object.entries(model.api ?? {})) {
        if (!protocols.has(protocol)) continue;
        let parsed;
        try { parsed = new globalThis.URL(api.base_url); } catch { throw new Error(`Missing/invalid endpoint for ${id}/${modelId}/${protocol}`); }
        if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) throw new Error(`Unsafe endpoint for ${id}/${modelId}/${protocol}`);
        const baseUrl = parsed.href.replace(/\/$/, '');
        const key = JSON.stringify([protocol, baseUrl]);
        if (!byEndpoint.has(key)) byEndpoint.set(key, {protocol, baseUrl, models: []});
        byEndpoint.get(key).models.push(modelId);
      }
    }
    // 上限表只收实际进入预设端点的模型（快照里有模型但无已接入协议时不写入）。
    const usedModels = new Set();
    for (const entry of byEndpoint.values()) for (const m of entry.models) usedModels.add(m);
    const limitsOut = Object.fromEntries(
      [...providerLimits].filter(([m]) => usedModels.has(m)).sort(([a], [b]) => a.localeCompare(b, 'en')),
    );
    if (Object.keys(limitsOut).length) limitsByProvider.set(id, limitsOut);
    for (const entry of byEndpoint.values()) {
      found++;
      const suffix = createHash('sha256').update(entry.baseUrl).digest('hex').slice(0,8);
      result.push({ id: `${id}:${entry.protocol}:${suffix}`, name: data.name, label, provider, protocol: entry.protocol, baseUrl: entry.baseUrl, models: entry.models.sort() });
    }
  }
  if (!found) throw new Error(`No supported models for ${provider}`);
}
result.sort((a,b) => a.id.localeCompare(b.id, 'en'));

if (excludedNoLimit.length) {
  console.log(`Excluded ${excludedNoLimit.length} model(s) without positive limit.context/limit.output:\n  ${excludedNoLimit.join('\n  ')}`);
}
if (excludedAudio.length) {
  console.log(`Excluded ${excludedAudio.length} audio-input model(s):\n  ${excludedAudio.join('\n  ')}`);
}

// 从生成数据推导 host_permissions 期望清单，并与 public/manifest.json 校验（需求 3）。
const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const expectedPatterns = [...new Set(result.map(p => new globalThis.URL(p.baseUrl).origin))].sort().map(origin => `${origin}/*`);
const manifestPath = new URL('../public/manifest.json', import.meta.url);
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const current = new Set(manifest.host_permissions ?? []);
const missing = expectedPatterns.filter(p => !current.has(p));
if (missing.length) {
  // 机器可读行：tools/update-presets.mjs 解析该行拿到缺失域名清单（--write-manifest 自动并入）。
  console.error(`[update-model-presets:missing-host-permissions] ${JSON.stringify(missing)}`);
  console.error(`[update-model-presets] host_permissions 与预设域名不一致，缺少 ${missing.length} 项：`);
  for (const p of missing) console.error(`  - ${p}`);
  console.error('请更新 public/manifest.json 的 host_permissions，期望的预设域名完整清单如下（已有的 bilibili/hdslb/127.0.0.1 等条目保留）：');
  for (const p of expectedPatterns) console.error(`  ${current.has(p) ? '✓' : '+'} ${p}`);
  process.exit(1);
}

// 只替换数据段标记区间，保留手写代码。
const presetsPath = process.argv[3] ?? 'src/shared/model-presets.ts';
const target = await readFile(presetsPath, 'utf8');
const BEGIN = '// <<GENERATED:MODEL_PRESETS:BEGIN>>';
const END = '// <<GENERATED:MODEL_PRESETS:END>>';
const beginIdx = target.indexOf(BEGIN);
const endIdx = target.indexOf(END);
if (beginIdx < 0 || endIdx < 0 || endIdx < beginIdx) {
  console.error(`[update-model-presets] ${presetsPath} 缺少 ${BEGIN} / ${END} 标记；为保护手写代码（类型与辅助函数），已中止。`);
  process.exit(1);
}
const limitsJson = Object.fromEntries(
  [...limitsByProvider.keys()].sort().map((id) => [id, limitsByProvider.get(id)]),
);
const generated = `${BEGIN} 本行到 END 标记之间由 tools/update-model-presets.mjs 生成，勿手改。
export const MODEL_PRESETS: ModelPreset[] = ${JSON.stringify(result, null, 2)};

// 预设内模型的窗口与输出上限（同源快照的 limit.context / limit.output）：按「provider id（预设 id 前缀）
// → 模型 id」两级索引，catalogModelLimits 优先查此表；手写 catalogLimits 仍作为补充层。
export const MODEL_PRESET_LIMITS: Readonly<Record<string, Readonly<Record<string, ModelLimits>>>> = ${JSON.stringify(limitsJson, null, 2)};
${END}`;
const out = target.slice(0, beginIdx) + generated + target.slice(endIdx + END.length);
await writeFile(presetsPath, out);
console.log(`Generated ${result.length} presets across ${Object.keys(groups).length} providers; host_permissions OK (${expectedPatterns.length} preset domains covered)`);
