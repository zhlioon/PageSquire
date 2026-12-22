// PS_DIST 指向待测扩展，PS_QA_PROFILE 必须为独立测试目录。仅访问本机 SSE 模型桩。
import assert from 'node:assert/strict';
import http from 'node:http';
import { launchEdge, getExtId, openExtPage } from './lib.mjs';

if (!process.env.PS_QA_PROFILE) throw Error('请指定隔离 PS_QA_PROFILE');
const ctx = await launchEdge({ width: 480, height: 800 });
const origin = 'http://127.0.0.1';
const summary = '将结合当前网页和公开资料回答。' + 'long-summary'.repeat(30);
const secret = '不可展示的内部字段';
const output = [
  { type: 'reasoning', summary: [{ type: 'summary_text', text: summary }], encrypted_content: secret, content: [{ text: secret }] },
  { type: 'web_search_call', status: 'completed', action: { type: 'search', query: '本地测试搜索词' } },
  { type: 'function_call', name: 'refresh_page', arguments: '{}', call_id: 'test1' },
  { type: 'function_call', name: 'inspect_page', arguments: '{"target":"stats"}', call_id: 'test2' },
];
let release;
const hold = new Promise(resolve => { release = resolve; });
let count = 0;
const mock = http.createServer((req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<title>执行过程测试</title><article><p>这是一篇专用于测试的文章。</p></article>');
    return;
  }
  req.resume();
  req.on('end', async () => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const emit = v => res.write('data: ' + JSON.stringify(v) + '\n\n');
    if (++count === 1) {
      emit({type:'response.reasoning_summary_text.delta', output_index:0, delta:summary});
      emit({type:'response.output_item.added', output_index:1, item:output[1]});
      await hold;
      output.forEach((item, output_index) => emit({type:'response.output_item.done', output_index, item}));
      emit({type:'response.completed', response:{output}});
    } else {
      emit({type:'response.output_text.delta', delta:'测试回答已完成。'});
      emit({type:'response.completed', response:{output:[]}});
    }
    res.end();
  });
});
try {
  await new Promise(r => mock.listen(0, '127.0.0.1', r));
  const baseUrl = origin + ':' + mock.address().port;
  const ctrl = await openExtPage(ctx, await getExtId(ctx), 'options.html');
  await ctrl.waitForTimeout(800);
  let p = await ctx.newPage();
  p.setDefaultTimeout(12000);
  const narrow = [320, 360, 390];
  // 引用编辑态整合进 .composer-box 后，编辑态不再渲染主输入框与发送按钮（本轮任务书 B）：
  // edit=true 时只量 ps-panel 与指定 testid（编辑态容器/追问输入框），不量 ps-composer/btn-send。
  const checkFit = async (width, ids, edit = false) => {
    await p.setViewportSize({ width, height: 800 });
    const panel = p.getByTestId('ps-panel');
    await panel.waitFor();
    await p.waitForFunction(width => document.getElementById('__pagesquire_host__')?.shadowRoot
      .querySelector('.panel')?.getBoundingClientRect().width === width - 16, width);
    for (const id of edit ? ['ps-panel', ...ids] : ['ps-panel','ps-composer','btn-send',...ids]) {
      const item = p.getByTestId(id);
      await item.waitFor();
      const info = await item.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return { left:rect.left, right:rect.right, width:el.clientWidth, scroll:el.scrollWidth };
      });
      assert.ok(info.left >= 0 && info.right <= width && info.scroll <= info.width + 1, id + JSON.stringify(info));
    }
    console.log('布局通过', width, ids);
  };
  await p.goto(baseUrl);
  for (const width of narrow) {
    await p.setViewportSize({ width, height:800 });
    await p.getByTestId('ps-ball').waitFor();
    // 先让 resize 与收起时的延迟聚焦结束，模拟用户完成调整后再划选。
    await p.waitForTimeout(250);
    await p.evaluate(() => {
      const node = document.querySelector('p');
      node.id = 'narrow-sel-target';
      node.textContent = '选中段落' + 'Abcd'.repeat(40);
      node.style.overflowWrap='anywhere';
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
    const button = p.getByTestId('btn-page-quote');
    await button.waitFor();
    const info = await button.boundingBox();
    assert.ok(info.x >= 0 && info.x + info.width <= width && info.width <= 24);
    // 本轮（快捷提问小窗＋引用编辑器整合）：点图标＝打开快捷提问小窗；转移进引用编辑态需点收起态主图标——面板展开时
    // 先收起（收起按「点外部」关小窗、草稿保留），重设选区让图标重现后再走转移
    const reselectNarrow = () => p.evaluate(() => {
      const node = document.getElementById('narrow-sel-target');
      if (!node) return;
      const range = document.createRange();
      range.selectNodeContents(node);
      const sel = getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    });
    await button.click();
    await p.getByTestId('quick-ask').waitFor();
    // 本轮交互下的转移：面板收起时「点图标 → 小窗 → 点球」一步到位；面板展开时转移
    // 入口（收起态主图标）不可用——先收面板（按「点外部」关小窗、草稿保留）、重设同一
    // 选区让划选图标重现（selectionchange 不再自动派发，必须显式重设）、再点图标开小窗
    if (await p.getByTestId('ps-panel').isVisible().catch(() => false)) {
      await p.getByTestId('btn-collapse').click();
      await p.getByTestId('ps-panel').waitFor({ state: 'hidden' });
      await p.waitForTimeout(300);
      await reselectNarrow();
      await p.getByTestId('btn-page-quote').waitFor();
      await p.getByTestId('btn-page-quote').click();
      await p.getByTestId('quick-ask').waitFor();
    }
    await p.getByTestId('ps-ball').click();
    await checkFit(width, ['model-help','quote-editor','quote-question'], true);
    await p.getByTestId('quote-question').fill('A 页专属追问');
    await p.getByTestId('quote-question').press('Enter');
    await p.getByTestId('btn-collapse').click();
  }
  await p.waitForTimeout(500);
  assert.ok(!await p.evaluate(() => JSON.stringify([localStorage,sessionStorage]).includes('A 页专属追问')));
  const other = await ctx.newPage();
  await other.goto(baseUrl + '/other');
  await other.getByTestId('ps-ball').click();
  await other.getByTestId('model-help').waitFor();
  await other.waitForTimeout(500);
  assert.equal(await other.getByTestId('composer-quotes').count(), 0);
  await other.getByTestId('ps-composer').fill('B 页草稿');
  await other.waitForTimeout(500);
  await other.close();
  await p.reload();
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('composer-quotes').getByTestId('quote-summary').hover();
  await p.getByTestId('quote-popover').getByText('A 页专属追问').waitFor();
  assert.equal(await p.getByTestId('ps-composer').inputValue(), '');
  await p.evaluate(() => history.pushState({}, '', '/other'));
  await p.waitForFunction(() => document.getElementById('__pagesquire_host__')?.shadowRoot
    .querySelector('[data-testid="ps-composer"]')?.value === 'B 页草稿');
  assert.equal(await p.getByTestId('composer-quotes').count(), 0);
  await p.evaluate(() => history.pushState({}, '', '/'));
  await p.getByTestId('composer-quotes').waitFor();
  await p.close();
  console.log('空白草稿跨页、刷新和 SPA 隔离通过');
  await ctrl.evaluate(async baseUrl => {
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [{ id:'test', name:'本地', provider:'本地', model:'mock', protocol:'responses', apiKey:'test', baseUrl }],
      'ps.modelProfiles.meta': { sync:false, initialized:true, activeId:'test' },
      'ps.settings': { autoExpand:true, sessionPerTab:true }
    });
  }, baseUrl);
  p = await ctx.newPage();
  p.setDefaultTimeout(12000);
  await p.goto(baseUrl + '/other');
  await p.getByTestId('ps-composer').fill('查看页面并搜索');
  assert.equal(await p.getByTestId('composer-quotes').count(), 0);
  await p.getByTestId('btn-send').click();
  const live = p.getByTestId('stream-answer').getByTestId('chat-progress');
  await live.getByText(summary).waitFor();
  assert.ok(await live.evaluate(el => el.open));
  assert.ok(!(await live.textContent()).includes(secret));
  release();
  const done = p.getByTestId('chat-progress');
  await p.getByTestId('quote-source').getByText('测试回答已完成。').waitFor();
  for (let n=0; n<2; n++) {
    if (n) await p.reload();
    await done.waitFor();
    assert.equal(await done.evaluate(el => el.open), false);
    await done.locator('summary').press('Enter');
    await done.getByText(summary).waitFor();
    const text = await done.textContent();
    assert.ok(text.includes('联网搜索') && text.includes('本地测试搜索词'), text);
    assert.ok(text.includes('重新读取网页') && text.includes('已提取'), text);
    assert.ok(text.includes('查看页面失败'), text);
    assert.equal(await done.locator('li').count(), 4);
    assert.ok(!text.includes(secret));
    assert.ok(await done.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    for (const width of narrow) await checkFit(width, ['chat-progress']);
    console.log(n ? '刷新后通过' : '完成后通过');
  }
  assert.equal(count, 2);
  const back = await ctx.newPage();
  await back.goto(baseUrl);
  await back.getByTestId('composer-quotes').waitFor();
  await back.getByTestId('btn-send').click();
  await back.getByTestId('quote-source').waitFor();
  assert.equal(await back.getByTestId('composer-quotes').count(), 0);
  await back.reload();
  await back.getByTestId('quote-source').waitFor();
  assert.equal(await back.getByTestId('composer-quotes').count(), 0);
  console.log('B 发送不删除 A，A 发送后消费通过');
} finally {
  release();
  await ctx.close();
  mock.close();
}
