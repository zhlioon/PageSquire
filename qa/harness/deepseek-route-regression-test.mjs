// 隔离测试真实 chat/llm 逻辑，服务、存储和笔记写入均为内存替身。
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { pathToFileURL } from 'node:url';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

const out=path.resolve('.scratch/qa-deepseek-route-bundle.mjs');
await mkdir(path.dirname(out),{recursive:true});
const mocks={
  '../shared/storage':`export const getSettings=async()=>globalThis.__settings; export const getPageSources=async()=>({}); export const getSessionMaterials=async()=>({}); export const getSearchOutputs=async()=>({}); export const putSearchOutput=async(sid,mid,output)=>{ (globalThis.__srchOutputs??={})[sid]??={}; (globalThis.__srchOutputs[sid])[mid]=output; };`,
  '../lib/pipeline':`export const enqueueTask=async()=>({}); export const normalizeNoteTags=(raw)=>Array.isArray(raw)?raw.filter(x=>typeof x==='string'):[]; export const saveNoteCard=async(sid,mid)=>(globalThis.__writes.push({sid,mid}),{notePath:'QA.md'});`,
  '../lib/sessions':`export const replaceMessageByMid=async()=>{}; export const setSessionSubtitle=async()=>{}; export const setSessionVideoFeedback=async()=>null; export const withSessionLock=async(_id,fn)=>fn(); export const renameSession=async()=>{}; export const getSession=async()=>null; export const findDefaultNoteCard=(msgs=[])=>msgs.findLast(m=>!!m.note)??null; export const patchPageSourceRecord=async()=>{};`,
};
await build({entryPoints:['src/background/chat.ts'],bundle:true,platform:'node',format:'esm',outfile:out,plugins:[{name:'qa-mocks',setup(b){b.onResolve({filter:/.*/},a=>a.importer.replaceAll('\\','/').endsWith('/src/background/chat.ts')&&mocks[a.path]?{path:a.path,namespace:'mock'}:null);b.onLoad({filter:/.*/,namespace:'mock'},a=>({contents:mocks[a.path],loader:'js'}));}}]});

const hook=()=>({fn:null,addListener(f){this.fn=f;}});
const connect=hook();
globalThis.chrome={runtime:{onConnect:connect,getPlatformInfo:()=>{}},permissions:{contains:async()=>true},tabs:{sendMessage:async()=>({ok:true,title:'QA page',url:'https://example.org',text:'测试页面'})}};
const {registerChatPort}=await import(pathToFileURL(out));registerChatPort();
const source='https://example.org/weather';
const call=(name,args='{}')=>({type:'function_call',id:'fc-'+name,call_id:'call-'+name,name,arguments:args,status:'completed'});
const search={type:'web_search_call',id:'s1',status:'completed',action:{type:'search',sources:[{type:'url',url:source,title:'天气来源'}]}};
const answer=(text)=>({type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]});
function response(items,{fail=false}={}){
  const events=[];for(let i=0;i<items.length;i++){const item=items[i];events.push({type:'response.output_item.added',output_index:i,item});if(item.type==='message')events.push({type:'response.output_text.delta',output_index:i,delta:item.content[0].text});events.push({type:'response.output_item.done',output_index:i,item});}
  events.push(fail?{type:'response.failed',response:{error:{message:'搜索服务故障'}}}:{type:'response.completed',response:{output:items,status:'completed'}});
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{status:200,headers:{'content-type':'text/event-stream'}});
}
async function run(name,queue,verify,{other=false,stop=false}={}){
  const req=[],events=[];globalThis.__writes=[];globalThis.__settings={llmApiKey:'qa',llmBaseUrl:other?'https://other.invalid/v1':'https://api.deepseek.com',llmModel:other?'other':'deepseek-flash',llmProtocol:'responses'};
  let port;globalThis.fetch=async(_url,init)=>{req.push(JSON.parse(init.body));const next=queue.shift();if(!next)throw Error('unexpected request');if(next==='stop'){port.onMessage.fn({type:'chat.stop'});throw new DOMException('aborted','AbortError')}return next};
  port={name:'ps-chat',sender:{tab:{id:1}},onMessage:hook(),onDisconnect:hook(),postMessage:m=>events.push(m)};connect.fn(port);
  port.onMessage.fn({type:'chat.start',session:{messages:[{role:'assistant',content:'旧回答绝不能保存',ts:1},{role:'user',content:'搜索天气并保存',ts:2}]},pageCtx:{isBili:false,title:'QA',url:'https://example.org'}});
  for(let i=0;i<200&&!events.some(x=>x.type==='done'||x.type==='error')&&!(stop&&req.length===2);i++)await new Promise(r=>setTimeout(r,10));
  await new Promise(r=>setTimeout(r,20));
  try{await verify({req,events,writes:globalThis.__writes});console.log('PASS '+name)}catch(e){console.error('FAIL '+name+': '+e.message+' '+JSON.stringify(events.filter(x=>x.type==='error')));process.exitCode=1}
}
const route=()=>response([call('request_web_search','{"needs_action":true}')]);
const searched=()=>response([search,answer('本次天气搜索回答')]);
const draftCall=(title,body)=>call('present_note_draft',JSON.stringify({title,body}));
await run('搜索后产出笔记卡片且保留搜索上下文',[route(),searched(),response([draftCall('天气笔记','本次天气搜索回答，来源：'+source)])],({req,events})=>{
  const doneEv=events.find(x=>x.type==='done');
  // R3 适配：卡片轮 done.full = 搜索答复+action 轮文字（本用例 action 轮无文字 → 仅搜索答复）
  assert.equal(req.length,3);assert(req[0].tools.some(t=>t.name==='request_web_search'));assert(!req[0].tools.some(t=>t.type==='deepseek_web_search'));assert.deepEqual(req[1].tools.map(t=>t.type),['deepseek_web_search','deepseek_read_url']);assert(req[2].input.some(x=>x.type==='web_search_call'));assert(doneEv&&doneEv.note,'缺少 note 卡片');assert.equal(doneEv.note.title,'天气笔记');assert(doneEv.note.body.includes('本次天气搜索回答')&&doneEv.note.body.includes(source));assert.equal(doneEv.full,'本次天气搜索回答');
});
await run('搜索后 action 轮同轮文字一并拼入卡片轮 full',[route(),searched(),response([answer('已按来源整理完成，局限是仅取了一个来源'),draftCall('天气笔记','本次天气搜索回答，来源：'+source)])],({req,events})=>{
  const doneEv=events.find(x=>x.type==='done');
  // R3 新增：DeepSeek「搜索→action→出卡片」done.full = `${searchAnswer}\n\n${action轮文字}`
  assert(doneEv&&doneEv.note,'缺少 note 卡片');assert.equal(doneEv.note.title,'天气笔记');assert.equal(doneEv.full,'本次天气搜索回答\n\n已按来源整理完成，局限是仅取了一个来源');
});
await run('搜索失败不写入',[route(),response([],{fail:true})],({req,writes,events})=>{assert.equal(req.length,2);assert.equal(writes.length,0);assert(events.some(x=>x.type==='error'))});
await run('搜索未执行不写入',[route(),response([answer('没有搜索')])],({req,writes})=>{assert.equal(req.length,2);assert.equal(writes.length,0)});
const truncated=()=>new Response('data: '+JSON.stringify({type:'response.output_text.delta',delta:'被截断内容'})+'\n\n'+'data: '+JSON.stringify({type:'response.incomplete',response:{incomplete_details:{reason:'max_output_tokens'},output:[search,answer('被截断内容')]}})+'\n\n',{status:200,headers:{'content-type':'text/event-stream'}});
await run('搜索截断不写入并说明未执行',[route(),truncated()],({req,writes,events})=>{assert.equal(req.length,2);assert.equal(writes.length,0);assert(events.some(x=>x.type==='done'&&x.full.includes('未执行后续操作')))});
await run('搜索中止不写入',[route(),'stop'],({req,writes})=>{assert.equal(req.length,2);assert.equal(writes.length,0)},{stop:true});
await run('普通本地工具结果正确回传',[response([call('refresh_page')]),response([answer('页面已重看')])],({req,events})=>{assert.equal(req.length,2);assert(req[1].input.some(x=>x.type==='function_call'&&x.call_id==='call-refresh_page'));assert(req[1].input.some(x=>x.type==='function_call_output'&&x.call_id==='call-refresh_page'));assert(events.some(x=>x.type==='done'&&x.full.includes('页面已重看')))});
await run('搜索后刷新页面继续回答仍携带搜索历史',[route(),searched(),response([call('refresh_page')]),response([answer('结合页面的回答')])],({req,events})=>{assert.equal(req.length,4);assert(req[3].input.some(x=>x.type==='web_search_call'),'续答丢失搜索协议项');assert(req[3].input.some(x=>x.type==='function_call_output'&&x.call_id==='call-refresh_page'));assert(events.some(x=>x.type==='done'))});
await run('搜索后刷新再出笔记卡片不丢搜索上下文',[route(),searched(),response([call('refresh_page')]),response([draftCall('刷新后天气笔记','结合刷新页面与本次天气搜索回答：'+source)])],({req,events})=>{const doneEv=events.find(x=>x.type==='done');assert.equal(req.length,4);assert(doneEv&&doneEv.note);assert(doneEv.note.body.includes('本次天气搜索回答')&&doneEv.note.body.includes(source));assert(!doneEv.note.body.includes('旧回答绝不能保存'))});
await run('其他服务仍可同轮搜索与函数',[response([search,call('refresh_page')]),response([answer('其他服务回复')])],({req,events})=>{assert.equal(req.length,2);assert(req[0].tools.some(x=>x.type==='web_search'));assert(req[0].tools.some(x=>x.type==='function'));assert(req[1].input.some(x=>x.type==='function_call_output'));assert(events.some(x=>x.type==='done'))},{other:true});
await rm(out,{force:true});
