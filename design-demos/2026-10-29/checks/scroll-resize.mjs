// Optional regression check. Uses the project's existing isolated browser harness.
import {chromium} from '../../../qa/harness/node_modules/playwright-core/index.mjs';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
const dir=fileURLToPath(new URL('../',import.meta.url));
const browser=await chromium.launch({executablePath:process.env.PAGESQUIRE_TEST_BROWSER||'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',headless:true});
const page=await browser.newPage({viewport:{width:1280,height:800}}),checks=[],errors=[];
page.on('pageerror',e=>errors.push(e.message));
const load=async()=>{await page.goto('http://127.0.0.1:4381/a3.html');await page.locator('#host').evaluate(el=>el.style.minHeight='240vh');};
const check=async(name,fn)=>{try{await fn();checks.push({name,passed:true});console.log('PASS '+name);}catch(e){checks.push({name,passed:false,error:e.message});console.log('FAIL '+name+': '+e.message);}};
const height=()=>page.locator('#composer').evaluate(el=>el.getBoundingClientRect().height);
const hostTop=()=>page.locator('#host').evaluate(el=>el.getBoundingClientRect().top);
const wheel=async(selector,dy)=>{const b=await page.locator(selector).boundingBox();await page.mouse.move(b.x+b.width/2,b.y+b.height/2);await page.mouse.wheel(0,dy);await page.waitForTimeout(180);};
const drag=async delta=>{const b=await page.locator('#composer-resize').boundingBox(),x=b.x+b.width/2,y=b.y+b.height/2;await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x,y-delta,{steps:8});await page.mouse.up();};
await load();
await check('默认单行输入为 32px，拖拽条可见',async()=>{assert.equal(await height(),32);assert.equal(await page.locator('#composer-resize').isVisible(),true);});
await check('实际鼠标拖拽可调高和缩小，释放后结束拖拽状态',async()=>{await drag(104);assert.equal(await height(),136);await drag(-40);assert.equal(await height(),96);assert.equal(await page.locator('body').evaluate(el=>el.classList.contains('resizing-composer')),false);});
await check('键入、多行、发送、新会话与收起不会覆盖手动高度',async()=>{
 await page.locator('#composer').fill('第一行\n第二行\n第三行');assert.equal(await height(),96);
 await page.locator('#composer').press('Enter');await page.locator('#send[aria-label="停止生成"]').waitFor();await page.locator('#send').click();assert.equal(await height(),96);
 await page.getByTestId('new-chat').click();assert.equal(await height(),96);await page.getByTestId('collapse').click();await page.locator('#launcher').click();assert.equal(await height(),96);
});
await check('双击与键盘调整、上下限均生效',async()=>{
 await page.locator('#composer-resize').dblclick();assert.equal(await height(),32);await page.locator('#composer-resize').focus();await page.keyboard.press('ArrowUp');assert.equal(await height(),48);await page.keyboard.press('ArrowDown');assert.equal(await height(),32);
 await page.keyboard.press('End');const max=Number(await page.locator('#composer-resize').getAttribute('aria-valuemax'));assert.equal(await height(),max);assert.ok(max<=280);await drag(400);assert.equal(await height(),max);await page.keyboard.press('Home');assert.equal(await height(),32);
});
await load();
await check('对话展开时宿主网页不响应外部滚轮，外层滚动条无活动范围',async()=>{
 const before=await hostTop();await page.mouse.move(180,400);await page.mouse.wheel(0,600);await page.waitForTimeout(180);assert.equal(await hostTop(),before);
 assert.ok(await page.evaluate(()=>document.scrollingElement.scrollHeight<=innerHeight+1));
});
await check('消息区可独立滚动，上下边界不带动网页',async()=>{
 await page.locator('#messages').evaluate(el=>{const p=document.createElement('p');p.textContent='长对话滚动检查\n'.repeat(120);p.style.whiteSpace='pre-line';el.append(p);el.scrollTop=0;});
 const before=await hostTop();await wheel('#messages',350);assert.ok(await page.locator('#messages').evaluate(el=>el.scrollTop>0));
 await page.locator('#messages').evaluate(el=>{el.style.scrollBehavior='auto';el.scrollTop=el.scrollHeight;});await wheel('#messages',700);assert.equal(await hostTop(),before);
 await page.locator('#messages').evaluate(el=>el.scrollTop=0);await wheel('#messages',-700);assert.equal(await hostTop(),before);
});
await check('输入框长内容可独立滚动，不穿透到消息或网页',async()=>{
 await page.locator('#composer').fill('多行输入检查\n'.repeat(30));await page.locator('#composer').evaluate(el=>el.scrollTop=0);
 const before=await hostTop(),messages=await page.locator('#messages').evaluate(el=>el.scrollTop);await wheel('#composer',180);
 assert.ok(await page.locator('#composer').evaluate(el=>el.scrollTop>0));assert.equal(await hostTop(),before);assert.equal(await page.locator('#messages').evaluate(el=>el.scrollTop),messages);
});
await check('资料详情可独立滚动，其边界不会带动网页',async()=>{
 await page.locator('#source-trigger').click();await page.locator('[data-action=transcript]').click();const before=await hostTop();
 assert.ok(await page.locator('.layer-content').evaluate(el=>el.scrollHeight>el.clientHeight));await wheel('.layer-content',300);assert.ok(await page.locator('.layer-content').evaluate(el=>el.scrollTop>0));
 await page.locator('.layer-content').evaluate(el=>el.scrollTop=el.scrollHeight);await wheel('.layer-content',700);assert.equal(await hostTop(),before);await page.keyboard.press('Escape');await page.keyboard.press('Escape');
});
await check('收起后恢复网页滚动，再展开/收起保持原阅读位置与原样式',async()=>{
 await page.getByTestId('collapse').click();await page.evaluate(()=>{document.body.style.position='relative';document.documentElement.style.scrollBehavior='smooth';window.scrollTo({top:320,behavior:'instant'});});
 const y=await page.evaluate(()=>scrollY),before=await hostTop(),hostWidth=await page.locator('#host').evaluate(el=>el.getBoundingClientRect().width);assert.equal(y,320);
 await page.locator('#launcher').click();assert.equal(await hostTop(),before);assert.equal(await page.locator('#host').evaluate(el=>el.getBoundingClientRect().width),hostWidth);await page.mouse.move(180,400);await page.mouse.wheel(0,500);await page.waitForTimeout(180);assert.equal(await hostTop(),before);
 await page.getByTestId('collapse').click();assert.equal(await page.evaluate(()=>scrollY),y);assert.equal(await page.evaluate(()=>document.body.style.position),'relative');assert.equal(await page.evaluate(()=>document.documentElement.style.scrollBehavior),'smooth');
 await page.mouse.move(180,400);await page.mouse.wheel(0,160);await page.waitForTimeout(220);assert.ok(await page.evaluate(()=>scrollY)>y);
});
for(const [width,viewportHeight]of [[1440,900],[390,844],[390,580]]){
 await check('视口 '+width+'×'+viewportHeight+' 调整高度后输入与消息仍可用',async()=>{
  await page.setViewportSize({width,height:viewportHeight});await load();await page.locator('#composer-resize').focus();await page.keyboard.press('End');
  const input=await page.locator('#composer').boundingBox(),messages=await page.locator('#messages').boundingBox();assert.ok(input.y>=0&&input.y+input.height<viewportHeight);assert.ok(messages.height>=160);assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  if(viewportHeight===900){await page.keyboard.press('Home');await page.locator('.conversation-bar').click({position:{x:250,y:7}});await page.screenshot({path:dir+'shots/a3-compact-input.png',animations:'disabled'});await drag(112);await page.locator('.conversation-bar').click({position:{x:250,y:7}});await page.screenshot({path:dir+'shots/a3-resized-input.png',animations:'disabled'});}
 });
}
await check('修复没有新增页面脚本错误',async()=>assert.deepEqual(errors,[]));
const result={scope:'A3 prototype: real mouse dragging, nested wheel behavior, host scroll restoration and responsive input bounds.',baseline:{textareaHeight:58,manualResizeHandle:false,outsideWheelHostDelta:500},passed:checks.filter(c=>c.passed).length,total:checks.length,errors,checks};
await writeFile(dir+'verification-a3-scroll-resize.json',JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify({passed:result.passed,total:result.total,errors}));await browser.close();if(result.passed!==result.total)process.exitCode=1;
