// node qa/harness/selection-capture-test.mjs
// 真实 DOM / Readability / 选区草稿与消息邮戳，不加载扩展或调用模型。
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const { outputFiles } = await build({
  stdin: {
    resolveDir: root,
    contents: `
      export { captureQuestion, captureSelectionNearby } from './src/content/stamp';
      export { readQuoteFollowups } from './src/shared/quote-followups';
    `,
  },
  bundle: true, write: false, format: 'iife', globalName: 'captureTest',
});
const tmp = resolve(root, '.tmp/capture-dev');
await mkdir(tmp, { recursive: true });
const profile = await mkdtemp(resolve(tmp, 'edge-'));
let ctx;
try {
  ctx = await chromium.launchPersistentContext(profile, { channel: 'msedge', headless: true });
  const page = ctx.pages()[0];
  await page.setContent(`<title>选区采集</title><article>
    <p>第一次出现的词语，重复词。</p><p>${'背景。'.repeat(8000)}</p>
    <p>第二次出现之前<b>重复词</b>第二次出现之后</p>
    <p id="a">起点之前，选段开头</p><p id="b">选段末尾，终点之后</p>
    <input type="password" value="私密密码"><textarea>私密表单</textarea>
    <div contenteditable>私密草稿</div><div hidden>隐藏区</div><script type="text/plain">脚本文本</script>
    <p>文章结尾</p></article>`);
  await page.addScriptTag({ content: outputFiles[0].text });
  const result = await page.evaluate(() => {
    const { captureQuestion, captureSelectionNearby, readQuoteFollowups } = window.captureTest;
    const range = document.createRange();
    range.selectNodeContents(document.querySelector('b'));
    const quote = {
      origin: 'page', id: 'q', text: range.toString(), question: '何意？',
      sourcePage: { url: location.href, title: document.title }, nearby: captureSelectionNearby(range),
    };
    const restored = readQuoteFollowups([quote]);
    const { stamp, record } = captureQuestion(restored);
    range.setStart(document.querySelector('#a').firstChild, 5);
    range.setEnd(document.querySelector('#b').firstChild, 4);
    const crossing = captureSelectionNearby(range);
    const other = { ...quote, sourcePage: { url: 'https://example.test/elsewhere', title: '另页' } };
    const ordinary = captureQuestion([]);
    return {
      stamp, pageChars: record?.text.length, leaked: record?.text.includes('私密'),
      crossing, noRange: captureSelectionNearby(),
      foreign: captureQuestion([other]), mixed: captureQuestion([quote, other]),
      legacy: captureQuestion([{ ...quote, sourcePage: undefined }]),
      ordinary: [ordinary.stamp.mode, ordinary.stamp.text, ordinary.record?.text.includes('文章结尾')],
    };
  });
  const { stamp, pageChars, leaked, crossing, noRange, ordinary } = result;
  assert.ok(pageChars > 20000 && !leaked);
  assert.equal(stamp.mode, 'selection');
  assert.equal(stamp.text, '重复词');
  assert.equal(stamp.selectionHasPage, true);
  assert.match(stamp.selectionContext, /第二次出现之前\n选段 1 后文：第二次出现之后/);
  assert.doesNotMatch(stamp.selectionContext, /第一次出现|私密|隐藏区|脚本文本/);
  assert.ok(stamp.selectionContext.length < 1250);
  assert.match(crossing.before, /起点之前，$/);
  assert.match(crossing.after, /^，终点之后 文章结尾/);
  assert.equal(noRange, undefined);
  for (const { stamp, record } of [result.foreign, result.mixed, result.legacy]) {
    assert.equal(record, null);
    assert.equal(stamp.selectionHasPage, undefined);
    assert.equal(stamp.selectionContext, undefined);
  }
  assert.deepEqual(ordinary, ['page', '', true]);
  console.log('PASS  真实选区定位、跨段、表单排除、草稿恢复、同页长文、跨页与未知来源隔离、普通提问');
} finally {
  await ctx?.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 3 });
}
