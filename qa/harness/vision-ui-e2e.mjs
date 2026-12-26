// 真实 Edge、隔离的扩展配置、本机模型。PS_DIST 指向待测构建，PS_QA_PROFILE 指向新测试目录。
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { launchEdge, openExtPage, seedLlmProfile, readSessionsMap, shot } from './lib.mjs';
import { createQueueMock, openQueuePage, waitForRequests, waitUntil } from './queue-e2e-lib.mjs';
if (!process.env.PS_QA_PROFILE) throw Error('请指定独立 PS_QA_PROFILE');

const mock = createQueueMock({
  pageHtml: `<title>图片输入专项</title><article>
    <p id="words">这是用于检查网页普通选区不会被延迟聚焦打断的示例文字。</p>
    <img id="drag" width="150" height="90" alt="拖图测试">
    <script>
      const c=document.createElement('canvas'); c.width=150;c.height=90;
      const g=c.getContext('2d'); g.fillStyle='#c04'; g.fillRect(0,0,150,90);
      drag.src=c.toDataURL();
      document.addEventListener('drop',e=>window.record=[...e.dataTransfer.types],true);
    </script>
  </article>`,
});
await mock.listen();
const ctx = await launchEdge({ width: 1080, height: 740 });
let page;
try {
  console.log('Edge 已启动');
  const sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker',{ timeout: 15000 });
  const id = new URL(sw.url()).host;
  const ctrl = await openExtPage(ctx, id, 'options.html');
  await ctrl.waitForTimeout(500);
  await seedLlmProfile(ctrl, { baseUrl: mock.baseUrl(), apiKey: 'mock', model: 'mock-vision' });
  const key = 'ps.vision.' + createHash('sha256').update(JSON.stringify([mock.baseUrl(),'chat-completions','mock-vision','mock'])).digest('hex').slice(0,16);
  await ctrl.evaluate(async key => {
    await chrome.storage.local.set({ [key]: { state:'supported', at:Date.now() }, 'ps.settings': { autoExpand: true, sessionPerTab: true } });
  }, key);
  console.log('已配置本地测试模型');
  page = await openQueuePage(ctx, mock.origin() + '/');
  page.setDefaultTimeout(6000);
  page.on('pageerror', err => console.log('pageerror', err.message));
  const by = name => page.getByTestId(name);
  const input = by('ps-composer');
  const thumbs = page.locator('.composer-box .visual-thumb');
  const expectCount = async n => assert.ok(await waitUntil(async () => (await thumbs.count()) === n, 7000), '缩略图数量应为 ' + n);
  const annotate = async () => {
    const tabId = await ctrl.evaluate(async () => (await chrome.tabs.query({active:true,currentWindow:true}))[0].id);
    await ctrl.evaluate(id => chrome.tabs.sendMessage(id, {type:'visual.annotate'}), tabId);
    await by('visual-stage').waitFor();
  };
  const drag = async (x, y, dx, dy) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x+dx, y+dy, { steps: 8 });
    await page.mouse.up();
  };
  const png = await page.locator('#drag').evaluate(img => img.src);
  const file = { name: '红色.png', mimeType: 'image/png', buffer: Buffer.from(png.split(',')[1], 'base64') };
  await input.fill('输入草稿');
  await page.locator('#drag').dragTo(input);
  await expectCount(1);
  assert.equal(await input.inputValue(), '输入草稿');
  console.log('PASS 网页图片拖入，载荷', await page.evaluate(() => window.record));
  await by('visual-files').setInputFiles(file);
  await expectCount(2);
  await thumbs.first().click();
  const edit = page.locator('.visual-preview textarea');
  await edit.fill('图片注释');
  await edit.press('Enter');
  await page.getByLabel('移除图 2').click();
  await expectCount(1);
  assert.match(await thumbs.first().getAttribute('title'),/图片注释/);
  await page.evaluate(() => {
    const host = document.createElement('div');
    host.id='__pagesquire_visual_permission__';
    host.style.cssText='position:fixed;left:200px;top:190px';
    const btn = document.createElement('button');
    btn.textContent = '授权';
    host.attachShadow({mode:'closed'}).appendChild(btn);
    document.body.appendChild(host);
  });
  await page.mouse.click(220,204);
  assert.ok(await by('ps-panel').isVisible());
  await page.evaluate(()=>document.getElementById('__pagesquire_visual_permission__').remove());
  await page.mouse.move(430, 185);
  await page.mouse.down();
  assert.ok(await by('ps-panel').isVisible());
  await page.mouse.up();
  await by('ps-ball').waitFor();
  console.log('PASS 文件选择、注释、移除、点击松手收起');
  // 无头 Edge 的 runtime 消息不授予 activeTab。只替代浏览器截图调用，使用当前测试页的实际截图。
  if (process.env.PS_UI_SCREEN_FIXTURE) {
    const frozen = 'data:image/png;base64,' + (await page.screenshot({ style: '#__pagesquire_host__{opacity:0!important}' })).toString('base64');
    await sw.evaluate(url => { chrome.tabs.captureVisibleTab = async () => url; }, frozen);
    console.log('截图接口使用隔离页固定帧');
  }
  await annotate();
  await page.keyboard.press('Escape');
  await by('visual-capture').waitFor({state:'hidden'});
  assert.ok(await by('ps-ball').isVisible());
  await annotate();
  await page.mouse.click(50, 90);
  const note = page.getByLabel('区域注释');
  await note.fill('第一处');
  const box = await page.locator('[data-area="0"]').boundingBox();
  assert.equal(Math.round(box.width),150);
  await page.getByText('继续框选').click();
  await drag(180,220,135,78);
  await note.fill('第二处');
  await drag(315,298,30,12);
  assert.equal(Math.round((await page.locator('[data-area="1"]').boundingBox()).width),165);
  await shot(page,'vision-capture.png');
  await by('visual-done').click();
  await expectCount(3);
  assert.equal(await input.inputValue(),'输入草稿');
  assert.ok(await thumbs.nth(2).getAttribute('title').then(t=>t.includes('第二处')));
  assert.equal(await page.locator('#__pagesquire_host__ img[src^="data:image"]').count(),0);
  console.log('PASS 收起态消息启动、Esc、智能选取、多区域、缩放、草稿保留');
  await page.waitForTimeout(350);
  await page.reload();
  await expectCount(3);
  await by('btn-annotate').click();
  await by('visual-stage').waitFor();
  await page.keyboard.press('Enter');
  await note.fill('保留编辑');
  await note.press('Escape');
  await page.getByText('继续编辑').click();
  assert.equal(await note.inputValue(),'保留编辑');
  await note.press('Escape');
  await page.getByRole('button',{name:'放弃',exact:true}).click();
  await expectCount(3);
  await input.fill('');
  await shot(page,'vision-composer.png');
  console.log('PASS 重载、键盘创建选框、保护取消');
  const vision = state => ctrl.evaluate(({key,state}) => chrome.storage.local.set({[key]:{state,at:Date.now()}}),{key,state});
  await vision('unsupported');
  await page.getByText('当前模型不支持图片，请切换模型或移除图片。').waitFor();
  assert.ok(await by('btn-send').isDisabled());
  await input.press('Enter');
  await expectCount(3);
  await page.waitForTimeout(150);
  assert.equal(mock.count(),0);
  await vision('supported');
  assert.ok(await waitUntil(()=>by('btn-send').isEnabled()));
  console.log('PASS 已知不支持视觉，禁发并保留草稿，切换恢复');
  mock.hold(1);
  await by('btn-send').click();
  await waitForRequests(mock, 1);
  await expectCount(0);
  assert.match(mock.requests[0].body,/第一处/);
  assert.equal((mock.requests[0].body.match(/data:image\//g) ?? []).length,3);
  await by('visual-files').setInputFiles(file);
  await expectCount(1);
  await input.fill('排队问题');
  await input.press('Enter');
  await expectCount(0);
  await by('queue-toggle').waitFor();
  mock.release(1);
  await waitForRequests(mock,2);
  assert.match(mock.requests[1].body,/排队问题/);
  assert.match(mock.requests[1].body,/data:image\//);
  assert.ok(await waitUntil(async () => Object.values(await readSessionsMap(ctrl)).some(s=>s.messages.at(-1)?.content?.includes('回答2')), 10000));
  const storage = await ctrl.evaluate(() => chrome.storage.local.get(null));
  const drafts = Object.entries(storage).filter(([k])=>k.startsWith('ps.d.'));
  assert.equal(drafts.some(([,v])=>v.images?.length),false);
  const session = Object.values(await readSessionsMap(ctrl))[0];
  assert.equal(session.messages[0].images.length,3);
  assert.equal(session.messages[0].images[1].restricted,true);
  assert.equal(session.messages[2].images.length,1);
  assert.ok(!JSON.stringify(session).includes('data:image/'));
  console.log('PASS 纯图发送、排队接续、持久化仅含引用、草稿清空');
  await page.locator('.question-wrap .visual-thumb').first().click();
  await page.locator('dialog.visual-preview .visual-image').waitFor();
  await shot(page, 'vision-history.png');
  await page.keyboard.press('Escape');
  await page.locator('dialog.visual-preview').waitFor({state:'hidden'});
  assert.ok(await by('ps-panel').isVisible());
  console.log('PASS 历史图片预览与 Esc 返回');
  await page.setViewportSize({width:320,height:530});
  await by('visual-files').setInputFiles(file);
  await expectCount(1);
  await shot(page,'vision-narrow.png');
  for(const name of ['btn-send','btn-source-trigger','btn-image','btn-annotate','btn-model-entry']){
    const rect=await by(name).boundingBox();
    assert.ok(rect.x>=0 && rect.x+rect.width<=320 && rect.y+rect.height<=530, name);
  }
  console.log('PASS 320px 窄窗');
  await page.setViewportSize({width:1080,height:740});
  await page.mouse.click(500,300);
  await by('ps-ball').click();
  await drag(10,18,300,0);
  assert.ok(await page.evaluate(()=>getSelection().toString().includes('普通选区')));
  console.log('PASS 展开后网页划选');
} catch(e) {
  if (page) {
    await shot(page,'vision-failure.png').catch(()=>{});
    console.log(await page.locator('#__pagesquire_host__').evaluate(e=>e.shadowRoot?.querySelector('div')?.innerText?.slice(-500)).catch(()=>{}));
  }
  throw e;
} finally {
  mock.release(1);
  mock.destroyOpen();
  await ctx.close();
  await mock.close();
}
