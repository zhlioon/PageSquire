// 0.4.0 独立验收，使用独立浏览器配置与确定性网络夹具。
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright-core';

const ROOT = path.resolve(import.meta.dirname, '../..');
const EVIDENCE = path.join(ROOT, 'qa/shots/independent-040');
const SCRATCH = path.join(ROOT, '.scratch');
await fs.mkdir(EVIDENCE, { recursive: true });
await fs.mkdir(SCRATCH, { recursive: true });
const PROFILE = await fs.mkdtemp(path.join(SCRATCH, 'qa-040-profile-'));
const results = [];
const buildHashes = Object.fromEntries(await Promise.all(['content.js','background.js','manifest.json'].map(async file=>[file,createHash('sha256').update(await fs.readFile(path.join(ROOT,'dist-migration',file))).digest('hex')])));
const modelRequests = [];
const vault = new Map();
let puts = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const server = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  if (req.url.startsWith('/vault/')) {
    const file = decodeURIComponent(req.url.slice('/vault/'.length));
    if (req.method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && vault.has(file)) { res.writeHead(412); res.end(); return; }
      vault.set(file, raw); puts++;
      res.writeHead(204); res.end(); return;
    }
    if (req.method === 'HEAD' || req.method === 'GET') {
      res.writeHead(vault.has(file) ? 200 : 404); res.end(vault.get(file) ?? ''); return;
    }
  }
  if (!req.url.includes('/chat/completions')) { res.writeHead(200); res.end('isolated mock'); return; }
  const body = JSON.parse(raw);
  const user = body.messages.filter(m => m.role === 'user').at(-1)?.content ?? '';
  const last = body.messages.at(-1);
  modelRequests.push({user, body});
  res.writeHead(200, {'Content-Type':'text/event-stream', 'Cache-Control':'no-cache'});
  const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({choices:[{delta,finish_reason}]})}\n\n`);
  const done = () => { chunk({}, 'stop'); res.end('data: [DONE]\n\n'); };
  if (last.role === 'tool') {
    if(user.includes('Q-MULTI') && body.messages.filter(m=>m.role==='tool').length===1) {
      chunk({tool_calls:[{index:0,id:'qa-feedback-thread',type:'function',function:{name:'read_video_feedback',arguments:JSON.stringify({kind:'comments',rootId:'100001'})}}]});
      chunk({},'tool_calls');res.end('data: [DONE]\n\n');return;
    }
    chunk({content:`已经依据读取结果作答。${last.content}`}); done(); return;
  }
  let args;
  if(user.includes('Q-MULTI')) args={kind:'comments',count:100};
  else if (user.includes('Q-DMCOLOR')) args={kind:'danmaku',scope:'window',color:16711680,fontSize:25,includeStyle:true};
  else if (user.includes('Q-DMALL')) args = {kind:'danmaku',scope:'all'};
  else if (user.includes('Q-DM')) args = {kind:'danmaku',scope:'window',keyword:'爷青回'};
  else if (user.includes('Q-NEXT')) args = {kind:'comments',append:true,count:200};
  else if (user.includes('Q-THREAD')) args = {kind:'comments',rootId:'100001'};
  else if (user.includes('Q-COM')) args = {kind:'comments',count:100};
  if (args) {
    chunk({tool_calls:[{index:0,id:'qa-feedback',type:'function',function:{name:'read_video_feedback',arguments:JSON.stringify(args)}}]});
    chunk({},'tool_calls'); res.end('data: [DONE]\n\n'); return;
  }
  if (user.includes('Q-SLOW')) {
    let index=0;
    const timer=setInterval(()=>{
      if (res.destroyed) { clearInterval(timer); return; }
      chunk({content:`第${++index}段实际输出，`+'用于独立验收阅读位置与未读提醒。'.repeat(14)+'\n\n'});
      if(index===30){clearInterval(timer);done();}
    },160);
    return;
  }
  chunk({content:'独立验收固定回答。\n\n'+Array.from({length:30},(_,i)=>`第${i+1}段已经阅读的内容。`+'长文本。'.repeat(20)).join('\n\n')});
  done();
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const PORT=server.address().port;
let context, control, worker, extId;
const T=(page,id)=>page.getByTestId(id);
async function waitFor(predicate,timeout=10000) {
  const until=Date.now()+timeout;
  let last;
  while(Date.now()<until) { last=await predicate(); if(last)return last; await sleep(80); }
  throw new Error('Condition timeout: '+String(last));
}
async function check(name,action) {
  try { const detail=await action(); results.push({name,pass:true,detail}); console.log('PASS '+name+' '+JSON.stringify(detail??'')); }
  catch(error) { results.push({name,pass:false,error:String(error.stack??error)}); console.error('FAIL '+name+' '+String(error)); }
}
const set=values=>control.evaluate(values=>chrome.storage.local.set(values),values);
const read=key=>control.evaluate(async key=>(await chrome.storage.local.get(key))[key],key);
const ui=page=>page.evaluate(()=>{const r=document.getElementById('__pagesquire_host__')?.shadowRoot;const m=r?.querySelector('[data-testid="ps-messages"]');return {ball:!!r?.querySelector('[data-testid="ps-ball"]'),dot:!!r?.querySelector('[data-testid="ball-dot"]'),latest:!!r?.querySelector('[data-testid="btn-scroll-bottom"]'),streaming:!!r?.querySelector('[data-testid="btn-stop"]'),top:m?.scrollTop,gap:m?m.scrollHeight-m.clientHeight-m.scrollTop:null,pinned:m?.getAttribute('data-nb'),streamLength:r?.querySelector('[data-testid="stream-answer"]')?.textContent.length,mirror:JSON.parse(sessionStorage.getItem('__pagesquire_ui__')??'null')};});
async function send(page,text) {
  await T(page,'ps-composer').fill(text);
  await T(page,'btn-send').click();
}
async function sendFinished(page,text) {
  const before=modelRequests.length;
  await send(page,text);
  await waitFor(()=>Promise.resolve(modelRequests.length>before));
  await waitFor(async()=>!(await ui(page)).streaming,20000);
  await sleep(160);
}
async function getActive(page) {
  const sid=await read('ps.activeSessionId');
  return read('ps.s.'+sid);
}
const fakeHtml=(title='QA Video',position=350,duration=900)=>`<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><style>body{margin:0;font:16px sans-serif}main{padding:24px;width:650px}p{margin:30px 0}</style></head><body><main><h1 class="video-info-title">${title}</h1><video></video><div id="v_desc"><span class="desc-info-text">独立验收视频简介</span></div>${Array.from({length:40},()=>'<p>这是可滚动的独立测试宿主页正文。</p>').join('')}</main><script>const video=document.querySelector('video');Object.defineProperties(video,{currentTime:{value:${position},writable:true},duration:{value:${duration}},paused:{value:true}});</script></body></html>`;
async function newPage(url,title='QA Video') {
  const page=await context.newPage();
  await page.route(url,r=>r.fulfill({contentType:'text/html; charset=utf-8',body:fakeHtml(title)}));
  await page.goto(url);
  if(url.includes('bilibili.com')) {
    await control.evaluate(async url=>{
      const [tab]=await chrome.tabs.query({url});
      await chrome.scripting.executeScript({target:{tabId:tab.id},func:()=>{
        const video=document.querySelector('video');
        Object.defineProperties(video,{currentTime:{value:350,writable:true},duration:{value:900},paused:{value:true}});
      }});
    },url);
  }
  await T(page,'ps-ball').waitFor({timeout:10000});
  await T(page,'ps-ball').click();
  await T(page,'ps-panel').waitFor();
  return page;
}
function integer(value){let n=BigInt(value),bytes=[];do{let b=Number(n&127n);n>>=7n;if(n)b|=128;bytes.push(b);}while(n);return bytes;}
function field(n,value){return [...integer(n*8),...integer(value)];}
function textField(n,value){const b=[...new TextEncoder().encode(value)];return [...integer(n*8+2),...integer(b.length),...b];}
function dm(id,position,text){const b=[...field(1,id),...field(2,position*1000),...field(3,1),...field(4,25),...field(5,16711680),...textField(7,text),...field(8,1700000000)];return [10,...integer(b.length),...b];}
async function installFeedbackFixtures() {
  const packet=[...dm(1,319,'范围外'),...dm(2,320,'爷青回，开头范围'),...dm(3,350,'爷青回，经典旋律'),...dm(4,380,'爷青回，结尾范围'),...dm(5,381,'范围外')];
  await worker.evaluate(({packet})=>{
    const realFetch=globalThis.fetch.bind(globalThis);
    globalThis.qaFeedback={calls:[],fail:false,abortCount:0,hang:false,hanging:false};
    const json=data=>new Response(JSON.stringify({code:0,data}),{headers:{'content-type':'application/json'}});
    const comment=(id,prefix='主评论')=>({rpid_str:String(id),content:{message:`${prefix} ${id} 对视频的具体意见`},member:{uname:'公开昵称-'+id},ctime:1700000000,like:id%97,rcount:id===100001?30:0,root:0,parent:0});
    globalThis.fetch=async(input,options={})=>{
      const url=new URL(typeof input==='string'?input:input.url);
      if(url.hostname!=='api.bilibili.com')return realFetch(input,options);
      globalThis.qaFeedback.calls.push(url.toString());
      if(url.pathname.endsWith('/nav'))return json({wbi_img:{img_url:'https://fixture/abcdefghijklmnopqrstuvwxyzABCDEF.png',sub_url:'https://fixture/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png'}});
      if(url.pathname.endsWith('/view'))return json({aid:100,bvid:'BV1GJ411x7h7',title:'QA Video',pages:[{page:1,cid:200,duration:900},{page:2,cid:201,duration:600}]});
      if(globalThis.qaFeedback.fail)throw new Error('QA feedback unavailable');
      if(globalThis.qaFeedback.hang){globalThis.qaFeedback.hanging=true;return new Promise((resolve,reject)=>{options.signal.addEventListener('abort',()=>{globalThis.qaFeedback.abortCount++;reject(options.signal.reason);},{once:true});});}
      if(url.pathname.endsWith('/seg.so'))return new Response(new Uint8Array(packet));
      if(url.pathname.endsWith('/reply/wbi/main')){
        const offset=JSON.parse(url.searchParams.get('pagination_str')).offset;
        const start=offset?Number(offset):0;
        const lane=url.searchParams.get('mode')==='3'?100000:200000;
        return json({cursor:{is_end:start+20>=1000,pagination_reply:{next_offset:String(start+20)}},replies:Array.from({length:20},(_,i)=>comment(lane+start+i+1))});
      }
      if(url.pathname.endsWith('/reply/reply'))return json({replies:Array.from({length:20},(_,i)=>({...comment(300001+i,'楼中楼'),root_str:'100001',parent_str:i===0?'100001':'300001'})),page:{count:30}});
      throw new Error('Unexpected mock URL '+url.pathname);
    };
  },{packet});
}

try {
  context=await chromium.launchPersistentContext(PROFILE,{channel:'msedge',headless:true,timeout:20000,viewport:{width:1280,height:900},ignoreDefaultArgs:['--disable-extensions'],args:[`--disable-extensions-except=${path.join(ROOT,'dist-migration')}`,`--load-extension=${path.join(ROOT,'dist-migration')}`,'--no-first-run','--no-default-browser-check']});
  worker=context.serviceWorkers().find(w=>w.url().endsWith('/background.js'))??await context.waitForEvent('serviceworker');
  extId=new URL(worker.url()).host;
  control=await context.newPage();
  await control.goto(`chrome-extension://${extId}/options.html`);
  await set({'ps.settings':{autoExpand:false,sessionPerTab:false,restPort:PORT,restApiKey:'qa-only',noteDir:'QA-040/',taskNotifications:false},'ps.modelProfiles.local':[{id:'qa-040',name:'独立QA模型',provider:'自定义',protocol:'chat-completions',baseUrl:`http://127.0.0.1:${PORT}/v1`,apiKey:'qa-only',model:'qa'}],'ps.modelProfiles.meta':{sync:false,initialized:true,activeId:'qa-040'},'ps.ui':{floatingVisible:false}});
  await installFeedbackFixtures();
  await check('V1 版本清单为0.4.0',async()=>{const v=await control.evaluate(()=>chrome.runtime.getManifest().version);assert.equal(v,'0.4.0');return {version:v,browser:context.browser()?.version()};});
  const page=await newPage('https://example.com/qa040');
  await check('U1 已读长回答上滚不出现最新回答',async()=>{
    await sendFinished(page,'Q-LONG 生成长回答');
    await T(page,'ps-messages').evaluate(el=>{el.style.scrollBehavior='auto';el.scrollTop=el.scrollHeight;});
    await sleep(200);
    assert((await ui(page)).gap<=48);
    await T(page,'ps-messages').hover();await page.mouse.wheel(0,-700);await sleep(200);
    const state=await ui(page);assert(state.gap>48);assert.equal(state.latest,false);
    await page.screenshot({path:path.join(EVIDENCE,'read-then-scroll.png')});return state;
  });
  await check('U2 已读上滚后刷新仍无最新回答',async()=>{
    await sleep(600);
    await page.reload();await T(page,'ps-panel').waitFor();await sleep(500);
    const state=await ui(page);assert(state.gap>48,JSON.stringify(state));assert.equal(state.latest,false);return state;
  });
  await check('U3 已读收起无红点，失败任务也不触发红点',async()=>{
    const sid=await read('ps.activeSessionId'),now=Date.now();
    await set({'ps.tasks':['qa-failed'],'ps.t.qa-failed':{id:'qa-failed',kind:'bili',bvid:'BV1GJ411x7h7',page:1,title:'失败任务',status:'failed',attempts:1,createdAt:now,updatedAt:now,error:'独立QA失败',sessionId:sid}});
    await T(page,'btn-collapse').click();await sleep(300);
    assert.equal((await ui(page)).dot,false);await T(page,'ps-ball').click();
    await set({'ps.tasks':[]});return {dot:false};
  });
  await check('U4 流式上滚后新增内容显示按钮且不拉回，头部只一圆点',async()=>{
    await send(page,'Q-SLOW 产生流式长回答');
    await T(page,'stream-answer').waitFor();await sleep(550);
    assert.equal(await T(page,'stream-answer').locator('.answer-head .answer-dot').count(),1);
    assert.equal(await T(page,'stream-answer').locator('.answer-head .breathing').count(),0);
    await T(page,'ps-messages').hover();await page.mouse.wheel(0,-500);await sleep(200);
    const before=await ui(page);await sleep(650);const after=await ui(page);
    await T(page,'btn-stop').click();await sleep(200);const stopped=await ui(page);
    assert(after.latest,JSON.stringify({before,after,stopped}));assert(Math.abs(after.top-before.top)<3,JSON.stringify({before,after}));
    assert(Math.abs(stopped.top-after.top)<3);
    await page.screenshot({path:path.join(EVIDENCE,'unread-stream-stopped.png')});return {before,after,stopped};
  });
  await check('U5 未读收起红点，打开未到底保留，读底后消失',async()=>{
    await T(page,'btn-collapse').click();await sleep(150);assert((await ui(page)).dot,JSON.stringify(await ui(page)));
    await T(page,'ps-ball').click();await sleep(250);await T(page,'btn-collapse').click();await sleep(100);assert((await ui(page)).dot);
    await T(page,'ps-ball').click();await T(page,'btn-scroll-bottom').click();await sleep(350);
    assert((await ui(page)).gap<=48);
    await T(page,'btn-collapse').click();await sleep(120);assert.equal((await ui(page)).dot,false);
    await T(page,'ps-ball').click();return {dotCleared:true};
  });
  let video=await newPage('https://www.bilibili.com/video/BV1GJ411x7h7');
  await check('F1 自然提问→工具读取±30秒弹幕→上下文和参考资料',async()=>{
    const start=modelRequests.length;
    await sendFinished(video,'Q-DM 为什么刚才这么多人在弹幕发爷青回？');
    const follow=modelRequests.slice(start).find(r=>r.body.messages.at(-1).role==='tool');assert(follow);
    const system=follow.body.messages.find(m=>m.role==='system').content;
    assert(system.includes('5:20–6:20'));assert(system.includes('经典旋律'));assert(!system.includes('字号 25'));
    const active=await getActive(video),snapshot=active.videoFeedback.find(s=>s.kind==='danmaku');
    assert.deepEqual(snapshot.range,{from:320,to:380});assert.equal(snapshot.records.length,3);
    await T(video,'btn-source-trigger').click();
    const source=T(video,'source-item').filter({hasText:'视频弹幕'});await source.waitFor();
    await source.getByTestId('btn-open-pagefull').click();
    assert((await T(video,'pagefull-text').innerText()).includes('经典旋律'));
    await video.screenshot({path:path.join(EVIDENCE,'danmaku-original.png')});
    await video.getByRole('button',{name:'返回参考资料',exact:true}).click();
    await video.getByRole('button',{name:'回到对话',exact:true}).click();return {range:snapshot.range,records:snapshot.records.length};
  });
  await check('F2 评论100→续读后200，游标正确、去重与模型预算',async()=>{
    await sendFinished(video,'Q-COM 看看大家在评论区怎么说');
    let active=await getActive(video),snap=active.videoFeedback.find(s=>s.kind==='comments');
    assert.equal(snap.readCount,100);
    await sendFinished(video,'Q-NEXT 再读后200条评论');
    active=await getActive(video);snap=active.videoFeedback.find(s=>s.kind==='comments');
    assert.equal(snap.readCount,300);assert.equal(new Set(snap.comments.seenIds).size,300);
    const follow=modelRequests.findLast(r=>r.body.messages.at(-1).role==='tool');
    const system=follow.body.messages.find(m=>m.role==='system').content;
    const provided=system.match(/\[评论 \d+/g)??[];assert(provided.length<=20);assert(!system.includes('公开昵称-'));
    await T(video,'btn-source-trigger').click();const source=T(video,'source-item').filter({hasText:'视频评论'});assert((await source.innerText()).includes('累计去重读取 300'));
    await video.screenshot({path:path.join(EVIDENCE,'comments-300-coverage.png')});
    await video.getByRole('button',{name:'回到对话',exact:true}).click();return {read:snap.readCount,unique:snap.comments.seenIds.length,provided:provided.length};
  });
  await check('F3 楼中楼保留所属主评论和回复对象',async()=>{
    await sendFinished(video,'Q-THREAD 展开第一条热门评论的讨论');
    const active=await getActive(video),snap=active.videoFeedback.find(s=>s.kind==='comments');
    const reply=snap.records.find(r=>r.id==='300002');assert(reply);assert.equal(reply.rootId,'100001');assert.equal(reply.parentId,'300001');assert(reply.rootText.includes('主评论'));assert(reply.parentText.includes('楼中楼'));
    const follow=modelRequests.findLast(r=>r.body.messages.at(-1).role==='tool');const system=follow.body.messages.find(m=>m.role==='system').content;
    assert(system.includes('所属主评论 100001'));assert(system.includes('回复对象'));
    return {root:reply.rootId,parent:reply.parentId};
  });
  await check('F4 反馈接口失败事实回喂，可继续回答',async()=>{
    await worker.evaluate(()=>{globalThis.qaFeedback.fail=true;});
    await sendFinished(video,'Q-COM 重新读取评论');
    await worker.evaluate(()=>{globalThis.qaFeedback.fail=false;});
    const follow=modelRequests.findLast(r=>r.body.messages.at(-1).role==='tool');assert(follow.body.messages.at(-1).content.includes('读取失败'));
    const active=await getActive(video);assert(active.messages.at(-1).content.includes('读取失败'));return {failureFedBack:true};
  });
  await check('F5 同轮读取评论→补读楼中楼→模型作答',async()=>{
    const start=modelRequests.length;
    await sendFinished(video,'Q-MULTI 评论区里第一条热门评论到底在争什么？');
    const stages=modelRequests.slice(start);assert.equal(stages.length,3);
    assert.equal(stages.at(-1).body.messages.filter(m=>m.role==='tool').length,2);
    assert(stages.at(-1).body.messages[0].content.includes('所属主评论 100001'));
    return {requests:stages.length,pairedToolResults:2};
  });
  await check('F6 按颜色字号筛弹幕时模型收到样式',async()=>{
    await sendFinished(video,'Q-DMCOLOR 刚才红色25号字的弹幕说了什么？');
    const system=modelRequests.at(-1).body.messages[0].content;
    assert(system.includes('颜色 #ff0000'));assert(system.includes('字号 25'));return {styleIncluded:true};
  });
  await check('F7 读取弹幕过程中停止会中断网络',async()=>{
    await worker.evaluate(()=>{globalThis.qaFeedback.hang=true;globalThis.qaFeedback.hanging=false;});
    await send(video,'Q-DM 看看刚才的弹幕');
    await waitFor(()=>worker.evaluate(()=>globalThis.qaFeedback.hanging));
    await T(video,'btn-stop').click();
    await waitFor(()=>worker.evaluate(()=>globalThis.qaFeedback.abortCount>0));
    await worker.evaluate(()=>{globalThis.qaFeedback.hang=false;});
    return {aborted:true};
  });
  await check('F8 非B站页面收到明确工具失败事实',async()=>{
    await sendFinished(page,'Q-COM 帮我读取当前视频评论');
    const result=modelRequests.at(-1).body.messages.at(-1);assert.equal(result.role,'tool');assert(result.content.includes('不是 B 站视频页'));return {failureFedBack:true};
  });
  await check('T1 旧review归已完成，卡片缺失可恢复且无待确认',async()=>{
    const now=Date.now(),tid='qa-old-review';
    await set({'ps.tasks':[tid],['ps.t.'+tid]:{id:tid,kind:'bili',bvid:'BV1GJ411x7h7',page:1,title:'旧笔记卡片',status:'review',attempts:1,createdAt:now,updatedAt:now,noteBody:'完整保留的旧笔记正文',sessionId:'missing-qa-session',pageUrl:'https://www.bilibili.com/video/BV1GJ411x7h7'}});
    const popup=await context.newPage();await popup.goto(`chrome-extension://${extId}/popup.html`);
    const row=T(popup,'task-row').filter({hasText:'旧笔记卡片'});await row.waitFor();assert.equal(await row.getAttribute('data-status'),'ready');assert((await popup.locator('body').innerText()).includes('最近完成'));assert(!(await popup.locator('body').innerText()).includes('待确认'));
    await T(popup,'btn-locate-card').click();await T(video,'note-card').filter({hasText:'旧笔记卡片'}).waitFor({timeout:10000});
    const task=await read('ps.t.'+tid),session=await read('ps.s.'+task.sessionId);assert(session.messages.some(m=>m.note?.body==='完整保留的旧笔记正文'));
    await popup.screenshot({path:path.join(EVIDENCE,'background-completed.png')});await popup.close();return {taskStatus:task.status,recovered:true};
  });
  await check('T2 生成完成卡片可不处理，显式存入后才已存入且单次写入',async()=>{
    const card=T(video,'note-card').filter({hasText:'旧笔记卡片'});assert((await card.innerText()).includes('未存入'));
    const tid='qa-old-review';const before=puts;
    await card.getByTestId('note-save').click();await waitFor(async()=>!!(await read('ps.t.'+tid)).notePath);
    assert.equal((await read('ps.t.'+tid)).status,'done');assert.equal(puts-before,1);assert.equal(await card.getByTestId('note-save').isDisabled(),true);return {writes:puts-before,status:'done'};
  });
  await check('T3 出生对话失败卡可重试，运行时可停止',async()=>{
    const sid=await read('ps.activeSessionId'),now=Date.now(),tid='qa-running';
    await set({'ps.tasks':['qa-old-review',tid],['ps.t.'+tid]:{id:tid,kind:'bili',bvid:'BV1GJ411x7h7',page:1,title:'运行停止验收',status:'failed',attempts:1,createdAt:now,updatedAt:now,noteBody:'',subtitle:[{from:0,to:900,content:'Q-SLOW 用于独立QA验证任务进度及停止'}],subtitleLang:'中文',sessionId:sid,pageUrl:'https://www.bilibili.com/video/BV1GJ411x7h7',error:'可重试失败'}});
    const card=T(video,'task-card').filter({hasText:'运行停止验收'});await card.waitFor();
    await card.getByTestId('btn-card-retry').click();
    await waitFor(async()=>['queued','fetching','transcribing'].includes((await read('ps.t.'+tid)).status));
    await card.getByTestId('btn-task-stop').waitFor();await card.getByTestId('btn-task-stop').click();
    await waitFor(async()=>(await read('ps.t.'+tid)).status==='cancelled');return {cancelled:true};
  });
  await check('T4 重新转写成功直接完成，聊天卡片与后台任务一致',async()=>{
    const sid=await read('ps.activeSessionId'),now=Date.now(),tid='qa-generated';
    await set({'ps.tasks':['qa-old-review',tid],['ps.t.'+tid]:{id:tid,kind:'bili',bvid:'BV1GJ411x7h7',page:1,title:'新生成验收',status:'failed',attempts:1,createdAt:now,updatedAt:now,noteBody:'',subtitle:[{from:0,to:900,content:'独立QA字幕，内容足以生成笔记卡片。'}],subtitleLang:'中文',sessionId:sid,pageUrl:'https://www.bilibili.com/video/BV1GJ411x7h7',error:'可重试失败'}});
    const card=T(video,'task-card').filter({hasText:'新生成验收'});await card.waitFor();await card.getByTestId('btn-card-retry').click();
    await waitFor(async()=>(await read('ps.t.'+tid)).status==='ready',20000);
    const note=T(video,'note-card').filter({hasText:'新生成验收'});await note.waitFor();assert((await note.innerText()).includes('未存入'));
    const task=await read('ps.t.'+tid);assert.equal(task.notePath,undefined);assert.equal(await card.count(),0);
    return {status:task.status,hasNotePath:false};
  });
  await check('T5 原网页关闭后能从后台任务重开定位卡片',async()=>{
    await context.route('https://www.bilibili.com/video/BV1GJ411x7h7',r=>r.fulfill({contentType:'text/html; charset=utf-8',body:fakeHtml()}));
    await video.close();
    const popup=await context.newPage();await popup.goto(`chrome-extension://${extId}/popup.html`);
    const row=T(popup,'task-row').filter({hasText:'新生成验收'});await row.waitFor();
    const opened=context.waitForEvent('page');await row.getByTestId('btn-locate-card').click();
    video=await opened;await video.waitForLoadState('domcontentloaded');await T(video,'ps-panel').waitFor();await T(video,'note-card').filter({hasText:'新生成验收'}).waitFor();
    await popup.close();return {reopened:true,cardLocated:true};
  });
  await check('U6 窄屏参考资料与后台任务无横向溢出',async()=>{
    await video.setViewportSize({width:390,height:844});await sleep(150);
    const bounds=await T(video,'ps-panel').boundingBox();assert(bounds.x>=0&&bounds.x+bounds.width<=391);
    const overflow=await T(video,'ps-panel').evaluate(el=>el.scrollWidth-el.clientWidth);assert(overflow<2);
    await video.screenshot({path:path.join(EVIDENCE,'narrow-panel.png')});return {bounds,overflow};
  });
  await fs.writeFile(path.join(EVIDENCE,'model-context-evidence.json'),JSON.stringify(modelRequests.map(({user,body})=>({user,roles:body.messages.map(m=>m.role),system:body.messages[0].content,toolResult:body.messages.at(-1).role==='tool'?body.messages.at(-1).content:undefined})),null,2));
} catch(error) {
  results.push({name:'Fatal',pass:false,error:String(error.stack??error)});console.error(error);
} finally {
  await fs.writeFile(path.join(EVIDENCE,'results.json'),JSON.stringify(results,null,2));
  await fs.writeFile(path.join(EVIDENCE,'build-hashes.json'),JSON.stringify(buildHashes,null,2));
  await context?.close();
  await new Promise(resolve=>server.close(resolve));
  const resolved=await fs.realpath(PROFILE);
  if(path.dirname(resolved)!==SCRATCH||!path.basename(resolved).startsWith('qa-040-profile-'))throw new Error('Unexpected temporary profile path');
  await fs.rm(resolved,{recursive:true,maxRetries:5,retryDelay:300});
}
console.log(`RESULT ${results.filter(r=>r.pass).length}/${results.length}`);
process.exitCode=results.every(r=>r.pass)?0:1;
