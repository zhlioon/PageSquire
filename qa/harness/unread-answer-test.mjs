// 回归独立 QA 发现的缺陷：会话列表清掉流式占位后，新输出仍须被未读判断看到。
// 在内存中编译真实 TS 模块，不写构建文件或既有 QA 产物。
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = await build({
  entryPoints: [path.join(root, 'src/content/unread-rules.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
});
const { latestAnswerSignature } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const oldAnswer = { role: 'assistant', mid: 'answer-old', content: '已读长回答', ts: 1 };
const question = { role: 'user', content: '继续回答', ts: 2 };
const placeholder = { role: 'assistant', mid: 'answer-live', content: '', ts: 3 };
const stream = { mid: placeholder.mid, text: '正在生成的新回答' };
const oldSignature = latestAnswerSignature([oldAnswer]);
const completed = { ...placeholder, content: stream.text, ts: 4 };
const checks = [
  ['占位丢失后流式输出独立于旧回答', () => {
    assert.notEqual(latestAnswerSignature([oldAnswer, question], stream), oldSignature);
  }],
  ['空会话中的首段流式输出可被识别', () => {
    assert.notEqual(latestAnswerSignature([], stream), '');
  }],
  ['只有用户消息时也能识别新输出', () => {
    assert.equal(latestAnswerSignature([question], stream), latestAnswerSignature([completed]));
  }],
  ['占位存在与缺失时指纹相同', () => {
    assert.equal(latestAnswerSignature([oldAnswer, question, placeholder], stream), latestAnswerSignature([oldAnswer, question], stream));
  }],
  ['同 mid 同正文收尾保持相同指纹', () => {
    assert.equal(latestAnswerSignature([oldAnswer, question], stream), latestAnswerSignature([oldAnswer, question, completed]));
  }],
  ['匹配占位时优先使用实时正文', () => {
    assert.equal(latestAnswerSignature([{ ...placeholder, content: '存储里的旧内容' }], stream), latestAnswerSignature([completed]));
  }],
  ['后续增量产生新指纹', () => {
    assert.notEqual(latestAnswerSignature([oldAnswer], stream), latestAnswerSignature([oldAnswer], { ...stream, text: stream.text + '继续' }));
  }],
  ['等长替换正文也产生新指纹', () => {
    assert.notEqual(latestAnswerSignature([], { ...stream, text: '回答甲' }), latestAnswerSignature([], { ...stream, text: '回答乙' }));
  }],
  ['不同 mid 的同正文可区分', () => {
    assert.notEqual(latestAnswerSignature([], stream), latestAnswerSignature([], { ...stream, mid: 'answer-next' }));
  }],
  ['空增量不把历史输出变成新输出', () => {
    assert.equal(latestAnswerSignature([oldAnswer, question], { ...stream, text: '' }), oldSignature);
  }],
  ['占位存在但尚无正文时保留历史指纹', () => {
    assert.equal(latestAnswerSignature([oldAnswer, placeholder], { ...stream, text: '' }), oldSignature);
  }],
  ['收尾时间变化不改变已读正文指纹', () => {
    assert.equal(latestAnswerSignature([completed]), latestAnswerSignature([{ ...completed, ts: 999 }]));
  }],
  ['失败提示属于新的可见输出', () => {
    assert.notEqual(latestAnswerSignature([completed]), latestAnswerSignature([{ ...completed, error: '连接失败' }]));
  }],
  ['停止标记属于新的可见输出', () => {
    assert.notEqual(latestAnswerSignature([completed]), latestAnswerSignature([{ ...completed, incomplete: 'stopped' }]));
  }],
  ['无正文的错误也有输出指纹', () => {
    assert.notEqual(latestAnswerSignature([{ ...placeholder, error: '连接失败' }]), '');
  }],
  ['无 mid 的存量回答可正常读取', () => {
    assert.notEqual(latestAnswerSignature([{ role: 'assistant', content: '存量内容', ts: 1 }]), '');
  }],
];

let failures = 0;
for (const [name, check] of checks) {
  try {
    check();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}\n${error.message}`);
  }
}
console.log(`${checks.length - failures}/${checks.length} 通过`);
if (failures) process.exitCode = 1;
