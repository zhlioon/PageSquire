// 测试夹具生成脚本：确定性重生成同目录下的 fixture-a.json / fixture-b.json（离线，不联网、
// 不依赖 models.dev 快照——夹具内容为手工构造的最小 v2 目录，与本仓库真实预设数据无关）。
// 用法：
//   node qa/harness/model-window-sync/gen-fixtures.mjs            # 只打印解析出的项目根（自检），不写盘
//   node qa/harness/model-window-sync/gen-fixtures.mjs --write    # 重生成两份夹具 JSON
// 安全自检：脚本只允许在 .scratch/wt-presets 工作树内运行（2026-12-14 事故后的硬约束）。
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// 本脚本位于 <root>/qa/harness/model-window-sync/ 下，向上三级即 worktree 根。
const root = fileURLToPath(new URL('../../..', import.meta.url));
const rootNorm = root.replace(/\\/g, '/');
if (!rootNorm.endsWith('/.scratch/wt-presets/')) {
  throw new Error('根目录解析错误，拒绝执行：' + root);
}
const outDir = import.meta.dirname; // 只写本脚本所在目录，绝无其他写入点

if (!process.argv.includes('--write')) {
  console.log('root 解析自检通过：' + rootNorm);
  console.log('写入目标（仅 --write 时）：' + path.join(outDir, 'fixture-a.json') + ' 与 fixture-b.json');
  process.exit(0);
}

// 与 tools/update-model-presets.mjs groups 展开后的 35 个 provider id 保持一致
const PROVIDERS = [
  'openai', 'anthropic', 'google', 'deepseek',
  'zhipuai', 'zhipuai-coding-plan', 'zai', 'zai-coding-plan',
  'moonshotai-cn', 'moonshotai', 'kimi-code-plan-cn', 'kimi-code-plan-global',
  'alibaba-cn', 'alibaba', 'alibaba-coding-plan-cn', 'alibaba-coding-plan', 'alibaba-token-plan-cn', 'alibaba-token-plan',
  'minimax-cn', 'minimax', 'minimax-cn-coding-plan', 'minimax-coding-plan',
  'volcengine', 'volcengine-coding-plan',
  'tencent-tokenhub', 'tencent-token-plan', 'tencent-coding-plan',
  'xiaomi', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'xiaomi-token-plan-ams',
  'stepfun', 'stepfun-ai', 'stepfun-ai-step-plan', 'stepfun-step-plan',
];

const probeModel = () => ({
  id: 'probe-model',
  type: 'chat',
  name: 'Probe Model',
  modalities: { input: ['text'], output: ['text'] },
  limit: { context: 1000000, output: 131072 },
  api: { 'chat-completions': { base_url: 'https://__ID__.fixture-provider.invalid/v1' } },
});

function snapshotWith(overrides = {}) {
  const data = {};
  for (const id of PROVIDERS) {
    data[id] = {
      id,
      name: `Fixture ${id}`,
      doc: 'https://fixture.invalid',
      models: { 'probe-model': probeModel() },
    };
    data[id].models['probe-model'].api['chat-completions'].base_url =
      data[id].models['probe-model'].api['chat-completions'].base_url.replace('__ID__', id);
  }
  for (const [id, patch] of Object.entries(overrides)) patch(data[id]);
  return data;
}

// 夹具 A（基线）：每个 provider 一个 probe-model，各占一个独立域名（35 端点 × 1 模型）
const fixtureA = snapshotWith();

// 夹具 B（相对 A 的变化）：
// - zhipuai 新增 glm-5.3（模型新增）
// - zai 移除 probe-model（模型移除）
// - deepseek probe-model 上限 1,000,000/131,072 → 2,097,152/262,144，且入口换新域名（manifest 需新增）
// - openai 新增 audio-probe（输入含 audio → 排除规则②）
// - anthropic 新增 nolimit-probe（无上限数据 → 排除规则①）
const fixtureB = snapshotWith({
  zhipuai: (p) => {
    p.models['glm-5.3'] = {
      id: 'glm-5.3', type: 'chat', name: 'GLM 5.3',
      modalities: { input: ['text'], output: ['text'] },
      limit: { context: 1000000, output: 131072 },
      api: { 'chat-completions': { base_url: 'https://zhipuai.fixture-provider.invalid/v1' } },
    };
  },
  zai: (p) => { delete p.models['probe-model']; },
  deepseek: (p) => {
    p.models['probe-model'].limit = { context: 2097152, output: 262144 };
    p.models['probe-model'].api = { 'chat-completions': { base_url: 'https://moved.fixture-provider.invalid/v1' } };
  },
  openai: (p) => {
    p.models['audio-probe'] = {
      id: 'audio-probe', type: 'chat', name: 'Audio Probe',
      modalities: { input: ['text', 'audio'], output: ['text'] },
      limit: { context: 128000, output: 16384 },
      api: { 'chat-completions': { base_url: 'https://openai.fixture-provider.invalid/v1' } },
    };
  },
  anthropic: (p) => {
    p.models['nolimit-probe'] = {
      id: 'nolimit-probe', type: 'chat', name: 'No Limit Probe',
      modalities: { input: ['text'], output: ['text'] },
      api: { 'chat-completions': { base_url: 'https://anthropic.fixture-provider.invalid/v1' } },
    };
  },
});

writeFileSync(path.join(outDir, 'fixture-a.json'), JSON.stringify(fixtureA));
writeFileSync(path.join(outDir, 'fixture-b.json'), JSON.stringify(fixtureB));
console.log('fixtures regenerated at ' + outDir);
