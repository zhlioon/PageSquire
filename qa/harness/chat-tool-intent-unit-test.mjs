// 独立白盒验收（结构断言）：convert_video_to_note 的描述与系统提示必须把「只要求总结视频」
// 排除在转笔记动作之外（2026-12-08 事故：用户说"为整个视频做总结"被误跳成后台转写）。
// 工具的真实选择行为由真实模型决定，不在本套件范围。
// 另覆盖：问评论/弹幕总数时的取数指引（2026-12-11 实测：模型只用 inspect_page 便答「查不到」，
//   read_video_feedback 与 inspect_page 的描述必须写明总数来自 read_video_feedback 回执）。
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const { build } = createRequire(path.join(root, 'package.json'))('esbuild');
const bundle = await build({
  stdin: {
    contents: `export { SYSTEM_PROMPT, CHAT_TOOLS } from './src/background/chat';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const { SYSTEM_PROMPT, CHAT_TOOLS } =
  await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const noteTool = CHAT_TOOLS.find((t) => t.function?.name === 'convert_video_to_note');
const subtitleTool = CHAT_TOOLS.find((t) => t.function?.name === 'import_subtitle');
const feedbackTool = CHAT_TOOLS.find((t) => t.function?.name === 'read_video_feedback');
const inspectTool = CHAT_TOOLS.find((t) => t.function?.name === 'inspect_page');
const EMOJI = /\p{Extended_Pictographic}/u;

let fails = 0;
async function test(name, run) {
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { fails++; console.error(`FAIL ${name}: ${error.message}`); }
}

await test('convert_video_to_note 已导出且保留正面说法（做笔记/转笔记/整理成笔记）', () => {
  assert.ok(noteTool, 'CHAT_TOOLS 必须包含 convert_video_to_note');
  const desc = noteTool.function.description;
  assert.match(desc, /做笔记/);
  assert.match(desc, /转笔记/);
  assert.match(desc, /整理成笔记/);
});

await test('convert_video_to_note 描述明确排除「只总结不提笔记」并指明应在对话里回答', () => {
  const desc = noteTool.function.description;
  assert.match(desc, /只是要求总结、概括、提炼、讲解视频内容而没有提到笔记时不要调用/);
  assert.match(desc, /读取字幕后直接在对话里回答/);
  // 事故源头：旧描述把「总结视频成笔记」列为触发说法而无排除说明，不得回潮
  assert.ok(!desc.includes('总结视频成笔记'), '不得再把「总结视频成笔记」列为触发说法');
});

await test('SYSTEM_PROMPT 写明「只总结=提问」规则且保留原有兜底句与字幕指引', () => {
  assert.match(SYSTEM_PROMPT, /只要求总结、概括或提炼视频、没有要求做笔记时属于提问/);
  assert.match(SYSTEM_PROMPT, /读取字幕后直接在对话里回答，不要转笔记/);
  assert.match(SYSTEM_PROMPT, /拿不准是动作还是提问时，按提问回答/, '原有兜底句必须保留');
  assert.match(SYSTEM_PROMPT, /总结整分 P 用 full/, 'import_subtitle 的总结指引必须保留');
});

await test('import_subtitle 描述仍保留总结全片用 full 的指引', () => {
  assert.ok(subtitleTool, 'CHAT_TOOLS 必须包含 import_subtitle');
  assert.match(subtitleTool.function.description, /full 用于总结全片/);
});

await test('read_video_feedback 描述写明回执含总数、问总数用本工具直接回答', () => {
  // 0.5.5 实测缺口：用户问「有多少条评论/总弹幕数」，模型只用 inspect_page 后答「查不到」
  assert.ok(feedbackTool, 'CHAT_TOOLS 必须包含 read_video_feedback');
  const desc = feedbackTool.function.description;
  assert.match(desc, /回执含评论总数（含楼中楼）与弹幕总数/, '回执应说明含评论总数（含楼中楼）与弹幕总数');
  assert.match(desc, /问总数用本工具直接回答/, '应写明问总数时调用本工具直接回答');
  assert.match(desc, /不必读全/, '取总数不必读全');
});

await test('inspect_page 描述写明互动数据不含评论数与弹幕数并指回 read_video_feedback', () => {
  assert.ok(inspectTool, 'CHAT_TOOLS 必须包含 inspect_page');
  const desc = inspectTool.function.description;
  assert.match(desc, /不含评论数与弹幕数/, '应写明互动数据不含评论数与弹幕数');
  assert.match(desc, /问这两项用 read_video_feedback/, '应指引用 read_video_feedback 获取');
});

await test('系统提示与工具定义不含 emoji', () => {
  // 系统提示里「（如 📋🎉 等）」是刻意保留的反例示范（教模型不要使用 emoji），先锚定其存在再豁免；
  // 其余内容与全部工具定义一律不得出现 emoji
  assert.match(SYSTEM_PROMPT, /不使用任何 emoji\/图标符号（如 📋🎉 等）/);
  const promptWithoutExample = SYSTEM_PROMPT.replace('（如 📋🎉 等）', '');
  assert.ok(!EMOJI.test(promptWithoutExample), `系统提示出现 emoji：${promptWithoutExample.match(new RegExp(EMOJI.source, 'u'))?.[0] ?? ''}`);
  const tools = JSON.stringify(CHAT_TOOLS);
  assert.ok(!EMOJI.test(tools), `工具定义出现 emoji：${tools.match(new RegExp(EMOJI.source, 'u'))?.[0] ?? ''}`);
});

console.log(fails ? `RESULT FAIL (${fails})` : 'RESULT PASS');
if (fails) process.exitCode = 1;
