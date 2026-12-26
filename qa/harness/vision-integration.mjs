// PS_DIST=.tmp/vision-dist node qa/harness/vision-integration.mjs
// 独立临时 Edge 配置 + 回环模拟模型。对最终构建进行黑盒验证，绝不使用个人密钥。
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openQueuePage, sendViaComposer, waitUntil } from './queue-e2e-lib.mjs';
import { chromium } from 'playwright-core';
const root = fileURLToPath(new URL('../../', import.meta.url));
const tmp = path.join(root, '.tmp');
fs.mkdirSync(tmp, { recursive: true });
const dir = fs.mkdtempSync(path.join(tmp, 'vision-integration-'));
process.env.PS_QA_PROFILE = path.join(dir, 'profile');
process.env.PS_QA_SHOTS = dir;
process.env.TEMP = process.env.TMP = dir;
if (!process.env.PS_DIST) throw Error('请指定 PS_DIST');
const { launchEdge, seedLlmProfile, openExtPage } = await import('./lib.mjs');
const requests = [];
let mode = 'text', pending, reject = false;
const server = http.createServer(async(req, res) => {
  if (req.method !== 'POST') {
    res.writeHead(200, { 'Content-Type':'text/html;charset=utf-8' });
    return res.end(`<!doctype html><title>图像测试</title><article>
      <h1>示例</h1><figure><img width="200" height="120" alt="甲图"><figcaption>测试用甲图</figcaption></figure>
      <figure><img width="180" height="120" alt="乙图"><figcaption>测试用乙图</figcaption></figure>
      <p style="height:1200px">正文样例</p></article><script>
      for(const [i,img] of Array.from(document.images).entries()){
        const c=document.createElement('canvas');c.width=200;c.height=120;
        const ctx=c.getContext('2d');ctx.fillStyle=i?'blue':'red';ctx.fillRect(0,0,200,120);
        img.src=c.toDataURL();
      }</script>`);
  }
  let body='';
  for await(const chunk of req) body+=chunk;
  const payload = JSON.parse(body);
  const all = payload.messages || [];
  const pics = all.flatMap(m=>Array.isArray(m.content)?m.content.filter(i=>i.type==='image_url'):[]);
  const names=payload.tools?.map(t=>t.function.name) ?? [];
  requests.push({ pics:pics.length, names, body });
  console.log('request',requests.length, mode, 'images',pics.length,'tool',names.includes('view_visual'));
  if (reject && pics.length) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({error:{message:'This model does not support image inputs'}}));
  }
  res.writeHead(200,{'Content-Type':'text/event-stream'});
  const write = (delta,finish_reason=null)=>res.write('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason}]})+'\n\n');
  if(pending) { await pending; pending=null; }
  if (mode==='batch' || mode==='history' || mode==='page') {
    const ids = Array.from(body.replaceAll('\\"','"').matchAll(/"id":"(v[\w-]+)","type":"image"/g),m=>m[1]);
    const targets=mode==='batch'?ids.map(id=>({type:'image',id})):mode==='page'?[{type:'page'}]:[{type:'history',id:'h1'}];
    mode='text';
    write({tool_calls:[{index:0,id:'test-call',type:'function',function:{name:'view_visual',arguments:JSON.stringify({targets})}}]});
    write({},'tool_calls');
  }else{write({content:'模拟回答'+requests.length});write({},'stop');}
  res.end('data: [DONE]\n\n');
});
let ctx, p;
try {
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const origin='http://127.0.0.1:'+server.address().port;
  const dist=path.resolve(root,process.env.PS_DIST);
  ctx=process.env.PS_CHROME_TEST ? await chromium.launchPersistentContext(process.env.PS_QA_PROFILE,{
    channel:'chromium', headless:true,viewport:{width:1150,height:790},
    args:['--disable-extensions-except='+dist,'--load-extension='+dist],
  }) : await launchEdge({width:1150,height:790});
  console.log('Browser',ctx.browser()?.version());
  ctx.setDefaultTimeout(6000);
  const sw=ctx.serviceWorkers().find(w=>w.url().endsWith('background.js')) ?? await ctx.waitForEvent('serviceworker');
  const extId=new URL(sw.url()).host;
  const ctrl=await openExtPage(ctx,extId,'options.html');
  await ctrl.waitForTimeout(500);
  const cfg={baseUrl:origin+'/v1',model:'mock',apiKey:'test'};
  await seedLlmProfile(ctrl,cfg);
  const key=await ctrl.evaluate(async ({baseUrl,model,apiKey})=>{
    const commands=await chrome.commands.getAll();
    if (!commands.some(c=>c.name==='region-annotation'&&c.shortcut==='Alt+Shift+V'))throw Error('shortcut');
    const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([baseUrl,'chat-completions',model,apiKey])));
    const key='ps.vision.'+Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('').slice(0,16);
    await chrome.storage.local.set({'ps.settings':{autoExpand:true,sessionPerTab:true},'ps.wizardDone':true,[key]:{state:'supported',at:Date.now()}});
    return key;
  },cfg);
  await ctrl.reload();
  p=await openQueuePage(ctx,origin+'/');
  p.on('pageerror',e=>console.log('page error',e.message));
  const tid=id=>p.getByTestId(id);
  const draft=p.locator('.composer-wrap [data-testid="visual-thumb"]');
  const messages=()=>ctrl.evaluate(async()=>{
    const id=(await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'];
    return (await chrome.storage.local.get('ps.s.'+id))['ps.s.'+id]?.messages??[];
  });
  const answered=async n=>{
    assert(await waitUntil(async()=>(await messages()).at(-1)?.content==='模拟回答'+n,9000),'应获得回答'+n);
  };
  const stats=()=>ctrl.evaluate(()=>chrome.runtime.sendMessage({type:'visual.stats'}));
  mode='batch';
  await sendViaComposer(p,'请对比两张图');
  await answered(2);
  assert.equal(requests[0].pics,0);
  assert.equal(requests[1].pics,2);
  assert.equal((await messages()).at(-1).images.length,2);
  assert(!JSON.stringify(await messages()).includes('base64,'));
  const initial=await stats();
  assert(initial.bytes>0);
  console.log('PASS 两图工具、消息引用、缓存',initial);
  await sendViaComposer(p,'只说文字');
  await answered(3);
  assert.equal(requests[2].pics,0);
  mode='history';
  await sendViaComposer(p,'回看上一张图');
  await answered(5);
  assert.equal(requests[4].pics,1);
  console.log('PASS 普通追问无图片、按需回查');
  const add=async()=>{
    const png=await p.locator('article img').first().evaluate(el=>el.src.split(',')[1]);
    await tid('visual-files').setInputFiles({name:'qa.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')});
    await draft.first().waitFor();
  };
  await add();
  assert.equal((await stats()).bytes,initial.bytes);
  await draft.first().click();
  await p.locator('textarea[aria-label="图 1 注释"]').fill('注释123');
  await p.locator('textarea[aria-label="图 1 注释"]').press('Enter');
  await p.waitForTimeout(800);
  await p.reload();
  await draft.first().waitFor();
  await tid('btn-send').click();
  await answered(6);
  assert.equal(requests[5].pics,1);
  assert(requests[5].body.includes('注释123'));
  console.log('PASS 图片去重、注释、草稿刷新、纯图发送');
  let unlock;
  pending=new Promise(r=>{ unlock=r; });
  await sendViaComposer(p,'测试排队');
  assert(await waitUntil(()=>requests.length===7));
  await p.locator('article img').first().dragTo(tid('ps-composer'));
  await draft.first().waitFor();
  await sendViaComposer(p,'网页原生拖入测试');
  await draft.first().waitFor({state:'hidden'});
  unlock();
  await answered(8);
  assert.equal(requests[7].pics,1);
  console.log('PASS 网页拖拽与排队');
  await tid('btn-annotate').click();
  if (await waitUntil(()=>tid('visual-stage').isVisible(),3500)) {
    await p.mouse.click(90,125);
    await p.locator('[aria-label="区域注释"]').fill('选择甲');
    await tid('visual-done').click();
    await draft.first().waitFor();
    await tid('btn-send').click();
    await answered(9);
    assert.equal(requests[8].pics,1);
    assert(!requests[8].names.includes('view_visual'));
    console.log('PASS 截图及限定范围');
    await p.evaluate(()=>window.scrollTo(0,314));
    mode='page';
    await sendViaComposer(p,'请截取整页');
    const bar=p.locator('#__pagesquire_visual_permission__');
    await bar.waitFor();
    assert.equal(await p.evaluate(()=>scrollY),314);
    const box=await bar.boundingBox();
    await p.mouse.click(box.x+box.width-40,box.y+box.height-23);
    await answered(11);
    assert(requests[10].pics>=1,'整页截图未送达');
    assert.equal(await p.evaluate(()=>scrollY),314);
    assert(!await bar.isVisible());
    console.log('PASS 获得单次许可后滚动、拼接及恢复原位');
  } else {
    assert(!process.env.PS_REQUIRE_CAPTURE,'未能执行已授权截图');
    const explanation = await tid('ps-panel').innerText();
    assert(/授权|浏览器|Alt\+Shift\+V/.test(explanation),'未说明截图权限');
    console.log('PASS 截图未授权说明');
  }
  await add();
  reject=true;
  await sendViaComposer(p,'不支持的模型');
  assert(await waitUntil(async()=>await ctrl.evaluate(async k=>(await chrome.storage.local.get(k))[k]?.state==='unsupported',key)));
  assert(await waitUntil(async()=>/不支持|拒绝图片/.test((await messages()).at(-1)?.error??'')));
  const last=requests.length;
  await sendViaComposer(p,'文字仍可用');
  await answered(last+1);
  assert.equal(requests.at(-1).pics,0);
  assert(!requests.at(-1).names.includes('view_visual'));
  console.log('PASS 明确拒绝后隔离和文字追问');
  await ctrl.bringToFront();
  await ctrl.reload();
  await ctrl.getByText('对话与通知',{exact:true}).first().click();
  const panel=ctrl.getByTestId('visual-cache');
  await panel.getByText('清除图片缓存',{exact:true}).click();
  await panel.getByText('确认清除',{exact:true}).click();
  assert(await waitUntil(async()=>(await stats()).bytes===0));
  assert((await messages()).length>0);
  console.log('PASS 设置页清除缓存并保留对话');
} catch(e){
  if(p) console.error((await p.getByTestId('ps-panel').innerText({timeout:1200}).catch(()=>'' )).slice(-540),requests.at(-1)?.body.slice(-380));
  throw e;
} finally {
  await ctx?.close();
  server.closeAllConnections();
  server.close();
  if(path.dirname(dir)===tmp&&path.basename(dir).startsWith('vision-integration-'))fs.rmSync(dir,{recursive:true,force:true,maxRetries:6});
}
