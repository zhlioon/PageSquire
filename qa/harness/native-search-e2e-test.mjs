// 响应式内置搜索独立端到端验收。使用本地假服务和独立浏览器资料，不使用真实密钥。
// 构建: $env:PS_DIST='.scratch/qa-native-search-dist'; npm run build
// 执行: node qa/harness/native-search-e2e-test.mjs
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
process.env.PS_DIST = process.env.PS_DIST || 'dist-migration';
process.env.PS_QA_PROFILE = process.env.PS_QA_PROFILE || path.join(root, '.scratch/qa-native-search-profile');
const {launchEdge,getExtId,openExtPage} = await import('./lib.mjs');
const source = 'https://example.org/official-source/' + 'long-url-'.repeat(28);
const longTitle = '模拟官方来源' + '超长标题示例'.repeat(18);
const requests = [];
const streams = new Set();
const fail = [];
const check = async (label, action) => {
  try { await action(); console.log(`PASS ${label}`); }
  catch (e) { fail.push(label); console.error(`FAIL ${label}: ${e.message}`); }
};
const textFor = (input) => typeof input === 'string' ? input : Array.isArray(input) ? input.map(x => x.text ?? '').join('') : '';
const searchItem = {type:'web_search_call',id:'ws-qa',status:'completed',action:{type:'search',queries:['模拟搜索'],sources:[{type:'url',url:source,title:longTitle,snippet:'来源摘要'}]},results:[{type:'url',url:source,title:longTitle}]};
const answerItem = (body='模拟搜索回答') => ({type:'message',id:'msg-qa',status:'completed',role:'assistant',content:[{type:'output_text',text:body,annotations:[{type:'url_citation',url:source,title:longTitle,start_index:0,end_index:4}]}]});
const e = (res,item) => res.write(`data: ${JSON.stringify(item)}\n\n`);
let slowTimer;
const mock = http.createServer((req,res) => {
  if (req.method==='GET') { res.writeHead(200,{'content-type':'text/html; charset=utf-8'});res.end('<!doctype html><title>QA 测试页面</title><main><p>这是用于书童搜索验收的独立测试页面。</p></main>');return; }
  let raw='';req.on('data',c=>raw+=c);req.on('end',()=>{
    let body;try{body=JSON.parse(raw)}catch{res.writeHead(400);res.end();return}
    const user = [...(Array.isArray(body.input)?body.input:[])].reverse().find(x=>x.role==='user');
    const question=textFor(user?.content);
    requests.push({body,question});
    if(question.includes('鉴权失败')) {res.writeHead(401,{'content-type':'application/json'});res.end(JSON.stringify({error:{code:'invalid_api_key',message:'invalid API key'}}));return;}
    if(question.includes('不支持搜索') && (body.tools??[]).some(x=>x.type==='web_search')) {res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{code:'unsupported_tool',message:'web_search tool is not supported'}}));return;}
    res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-cache'});streams.add(res);res.on('close',()=>streams.delete(res));
    if(question.includes('流中断')) { e(res,{type:'response.output_text.delta',output_index:0,content_index:0,delta:'中断前内容'});res.end();return; }
    const mix=question.includes('混用搜索函数');
    const input=Array.isArray(body.input)?body.input:[];
    const lastUserIndex=input.findLastIndex(x=>x.role==='user');
    const hasFnResult=input.slice(lastUserIndex+1).some(x=>x.type==='function_call_output');
    const plain=question.includes('普通问答') || (question.includes('不支持搜索') && !mix);
    const slow=question.includes('关闭页面测试');
    const doSearch=!plain && !hasFnResult;
    e(res,{type:'response.created',response:{id:'resp-qa',status:'in_progress'}});
    if(doSearch) {
      e(res,{type:'response.output_item.added',output_index:0,item:{type:'web_search_call',id:'ws-qa',status:'in_progress',action:{type:'search',queries:['模拟搜索']}}});
      e(res,{type:'response.web_search_call.searching',output_index:0,item_id:'ws-qa'});
    }
    const finish=()=>{
      if(res.destroyed)return;
      const output=[];
      if(doSearch){e(res,{type:'response.output_item.done',output_index:0,item:searchItem});e(res,{type:'response.web_search_call.completed',output_index:0,item_id:'ws-qa'});output.push(searchItem);}
      if(mix&&!hasFnResult){
        const call={type:'function_call',id:'fc-qa',call_id:'call-qa',name:'refresh_page',arguments:'{}',status:'completed'};
        e(res,{type:'response.output_item.added',output_index:1,item:call});e(res,{type:'response.output_item.done',output_index:1,item:call});output.push(call);
      } else {
        const answer=answerItem(plain?'普通问答回答':hasFnResult?'混用工具后的回答':'模拟搜索回答');
        const index=output.length;e(res,{type:'response.output_text.delta',output_index:index,content_index:0,delta:answer.content[0].text});
        if(!plain)e(res,{type:'response.output_text.annotation.added',output_index:index,content_index:0,annotation:answer.content[0].annotations[0]});
        e(res,{type:'response.output_item.done',output_index:index,item:answer});output.push(answer);
      }
      e(res,{type:'response.completed',response:{id:'resp-qa',status:'completed',output}});res.end();
    };
    slowTimer=setTimeout(finish, slow?1800:350);
  });
});
await new Promise(r=>mock.listen(0,'127.0.0.1',r));
const port=mock.address().port;
let ctx;
try {
  ctx=await launchEdge({width:Number(process.env.QA_INITIAL_WIDTH || 1280),height:900});
  const id=await getExtId(ctx);const ctrl=await openExtPage(ctx,id,'options.html');
  await ctrl.evaluate(async baseUrl=>{
    await chrome.storage.local.clear();
    await chrome.storage.local.set({'ps.settings':{autoExpand:false,sessionPerTab:false},'ps.ui':{floatingVisible:false},'ps.modelProfiles.local':[{id:'qa-native',name:'隔离测试',provider:'自定义',protocol:'responses',baseUrl,apiKey:'fake-qa-key',model:'qa-model'}],'ps.modelProfiles.meta':{initialized:true,sync:false,activeId:'qa-native'}});
  },`http://127.0.0.1:${port}`);
  const page=await ctx.newPage();await page.goto(`http://127.0.0.1:${port}/page`);await page.getByTestId('ps-ball').click({timeout:15000});await page.getByTestId('ps-panel').waitFor();
  const waitForRequest=async n=>{for(let i=0;i<100&&requests.length<n;i++)await new Promise(r=>setTimeout(r,100));assert(requests.length>=n,`等待第 ${n} 次请求超时`);};
  const send=async q=>{const before=requests.length;await page.getByTestId('ps-composer').fill(q);await page.getByTestId('btn-send').click();await waitForRequest(before+1);};
  await check('搜索声明、状态、可点击来源',async()=>{
    await send('请联网搜索独立验收');
    await page.getByTestId('stream-search-status').waitFor({state:'visible',timeout:10000});
    await page.getByTestId('answer-search-sources').last().waitFor({state:'attached',timeout:10000});
    const searchRequest=requests.at(-1)?.body;
    assert(searchRequest?.tools?.some(t=>t.type==='web_search'),'缺少搜索声明');
    assert(searchRequest?.tools?.some(t=>t.type==='function'&&t.name==='refresh_page'),'缺少已有函数工具');
    assert.notEqual(searchRequest.tool_choice,'none','禁止了所有工具');
    const sources=page.getByTestId('answer-search-sources').last();await sources.locator('summary').click();
    assert.equal(await sources.getByTestId('search-source-link').first().getAttribute('href'),source);
  });
  await check('复制保留来源',async()=>{
    await ctx.grantPermissions(['clipboard-read','clipboard-write'],{origin:`http://127.0.0.1:${port}`});
    const answer=page.locator('article.answer').last();await answer.getByTestId('btn-copy').click();
    const clip=await page.evaluate(()=>navigator.clipboard.readText());assert(clip.includes(source),'复制内容没有来源链接');
  });
  await check('重新载入后来源保留',async()=>{
    await page.reload();await page.getByTestId('ps-panel').waitFor({timeout:12000});
    const sources=page.getByTestId('answer-search-sources').last();await sources.waitFor({state:'attached',timeout:10000});await sources.locator('summary').click();assert.equal(await sources.getByTestId('search-source-link').first().getAttribute('href'),source);
  });
  await check('窄视口长来源与键盘操作',async()=>{
    await page.setViewportSize({width:390,height:844});
    const sources=page.getByTestId('answer-search-sources').last();const summary=sources.locator('summary');
    if(await sources.evaluate(el=>el.open))await summary.press('Enter');
    await summary.focus();await summary.press('Enter');assert(await sources.evaluate(el=>el.open),'键盘未能展开来源');
    const link=sources.getByTestId('search-source-link').first();await link.focus();assert(await link.evaluate(el=>el.getRootNode().activeElement===el),'来源链接不可聚焦');
    const layout=await sources.evaluate(el=>{const r=el.getRootNode();const rect=s=>r.querySelector(s)?.getBoundingClientRect().toJSON();return {scroll:el.scrollWidth,width:el.clientWidth,rect:el.getBoundingClientRect().toJSON(),panel:rect('[data-testid="ps-panel"]'),answer:rect('article.answer'),answerContent:rect('.answer-content')}});
    assert(layout.scroll<=layout.width+2,`来源内容水平溢出 ${layout.scroll-layout.width}px`);assert(layout.rect.left>=0&&layout.rect.right<=390,`来源区域超出窄视口 ${JSON.stringify(layout)}`);
    await page.setViewportSize({width:1280,height:900});
  });
  await check('追问回传搜索上下文',async()=>{
    await send('请就前面结果继续追问');await page.locator('article.answer').last().getByText('模拟搜索回答',{exact:false}).waitFor({timeout:10000});
    const inp=requests.at(-1).body.input;assert(inp.some(x=>x.type==='web_search_call' || JSON.stringify(x).includes(source)),'追问未携带来源或搜索上下文');
  });
  await check('混用函数时保留搜索及函数调用',async()=>{
    const before=requests.length;await send('混用搜索函数');await page.locator('article.answer').last().getByText('混用工具后的回答',{exact:false}).waitFor({timeout:15000});
    const subsequent=requests.slice(before).find(x=>(x.body.input??[]).some(v=>v.type==='function_call_output'));
    assert(subsequent,'没有函数结果回传');assert(subsequent.body.input.some(x=>x.type==='web_search_call'),'回传丢失搜索项');assert(subsequent.body.input.some(x=>x.type==='function_call'&&x.call_id==='call-qa'),'回传丢失匹配函数调用');
  });
  await check('不支持搜索的降级清晰且只重试一次',async()=>{
    const before=requests.length;await send('不支持搜索：请查询今天天气');
    await page.locator('article.answer').last().getByText('普通问答回答',{exact:false}).waitFor({timeout:10000});
    assert.equal(requests.length-before,2,'未恰好重试一次');
    const answer=await page.locator('article.answer').last().innerText();assert.match(answer,/不支持联网搜索|无法联网|未联网核实/,'未明确告知搜索不可用');
    assert(!(requests.at(-1).body.tools??[]).some(t=>t.type==='web_search'),'重试仍带不支持的搜索声明');
  });
  await check('降级后混用函数仍保留明确提醒',async()=>{
    const before=requests.length;await send('不支持搜索混用搜索函数');
    await page.locator('article.answer').last().getByText('混用工具后的回答',{exact:false}).waitFor({timeout:15000});
    assert(requests.length-before<=4,'函数工具回合重试过多');
    const answer=await page.locator('article.answer').last().innerText();assert.match(answer,/不支持联网搜索|无法联网|未联网核实/,'函数回合导致提醒丢失');
  });
  await check('普通问答不伪造搜索',async()=>{
    await send('普通问答');await page.locator('article.answer').last().getByText('普通问答回答',{exact:false}).waitFor({timeout:10000});assert.equal(await page.locator('article.answer').last().getByTestId('answer-search-sources').count(),0);
  });
  await check('切换服务商不回传原生专属输出',async()=>{
    await ctrl.evaluate(async baseUrl=>{
      const rows=(await chrome.storage.local.get('ps.modelProfiles.local'))['ps.modelProfiles.local'];
      await chrome.storage.local.set({'ps.modelProfiles.local':rows.map(p=>({...p,baseUrl:baseUrl+'/other'}))});
    },`http://127.0.0.1:${port}`);
    await send('切换模型追问');await page.locator('article.answer').last().getByText('模拟搜索回答',{exact:false}).waitFor({timeout:10000});
    const input=requests.at(-1).body.input;
    assert(!input.some(x=>x.type==='web_search_call'),'新服务商收到了旧服务商原生搜索项');
    assert(JSON.stringify(input).includes(source),'跨服务商没有回退到通用来源摘要');
  });
  await check('鉴权错误不伪造不支持搜索',async()=>{
    const before=requests.length;await send('鉴权失败');await page.getByTestId('answer-error').last().waitFor({timeout:10000});assert.equal(requests.length-before,1,'鉴权失败被错误重试');
  });
  await check('搜索完成前关闭页面仍保存来源',async()=>{
    const before=requests.length;await send('关闭页面测试');await page.getByTestId('stream-search-status').waitFor({state:'visible',timeout:10000});await page.close();
    await new Promise(r=>setTimeout(r,2500));const stored=await ctrl.evaluate(async()=>{const id=(await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'];const s=(await chrome.storage.local.get('ps.s.'+id))['ps.s.'+id];return s?.messages?.at(-1)});
    assert(requests.length>before,'请求未发出');assert(JSON.stringify(stored?.search??{}).includes(source),'关页后来源未落盘');
  });
} catch(e) {fail.push('浏览器测试初始化');console.error('FAIL 浏览器测试初始化:',e.message)}
finally { clearTimeout(slowTimer);for(const res of streams)res.destroy();if(ctx)await ctx.close();await new Promise(r=>mock.close(r)); }
console.log(`RESULT ${fail.length ? 'FAIL '+fail.join('、') : 'PASS'}`);process.exitCode=fail.length?1:0;
