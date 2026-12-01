// 独立 Responses 协议验收；合成数据、不访问真实服务。
// node node_modules/esbuild/bin/esbuild src/lib/llm.ts --bundle --platform=node --format=esm --outfile=.scratch/qa-native-search-llm.mjs
// node qa/harness/native-search-protocol-test.mjs
import assert from 'node:assert/strict';
import {streamChat} from '../../.scratch/qa-native-search-llm.mjs';
const tools=[{type:'function',function:{name:'refresh_page',description:'Refresh',parameters:{type:'object',properties:{}}}}];
const base={llmBaseUrl:'https://open.bigmodel.cn/api/v1',llmApiKey:'fake-key',llmModel:'glm-5.3-flash',llmProtocol:'responses'};
const source='https://example.org/reviewed';
const search={type:'web_search_call',id:'s1',status:'completed',action:{type:'search',sources:[{type:'url',url:source}]},results:[{url:source,title:'官方来源',snippet:'摘要'}]};
const citation={type:'url_citation',url:source,title:'官方来源',start_index:0,end_index:3};
const msg={type:'message',role:'assistant',id:'a1',status:'completed',content:[{type:'output_text',text:'实际答案',annotations:[citation]}]};
const fn={type:'function_call',id:'fc1',call_id:'c1',name:'refresh_page',arguments:'{}',status:'completed'};
const event=(...values)=>values.map(x=>`data: ${JSON.stringify(x)}\n\n`).join('');
const resp=(raw,status=200)=>new Response(new ReadableStream({start(c){const buf=new TextEncoder().encode(raw);for(let i=0;i<buf.length;i+=7)c.enqueue(buf.slice(i,i+7));c.close();}}),{status,headers:{'Content-Type':'text/event-stream'}});
const seq=(items,text='实际答案')=>event({type:'response.output_item.added',output_index:0,item:{...search,status:'in_progress'}},{type:'response.web_search_call.searching',output_index:0,item_id:'s1'},...items.map((item,i)=>({type:'response.output_item.done',output_index:i,item})),{type:'response.output_text.delta',delta:text},{type:'response.output_text.annotation.added',annotation:citation},{type:'response.completed',response:{status:'completed',output:items}});
let failures=0;
async function test(name,fn){try{await fn();console.log(`PASS ${name}`)}catch(e){failures++;console.error(`FAIL ${name}: ${e.message}`)}}
function handlers(){const out={text:'',status:[],metadata:[],done:null,calls:null,error:''};return {out,h:{onDelta:x=>out.text+=x,onSearchStatus:(...x)=>out.status.push(x),onSearchMeta:x=>out.metadata.push(x),onToolCalls:x=>out.calls=x,onDone:(s,m)=>out.done={text:s,meta:m},onError:m=>out.error=m}}}

await test('GLM 搜索、函数声明、实际来源和有序输出',async()=>{
 let body;globalThis.fetch=async(_u,init)=>{body=JSON.parse(init.body);return resp(seq([search,fn,msg]))};const {out,h}=handlers();
 await streamChat(base,[{role:'user',content:'请联网搜索'}],h,undefined,tools,{webSearch:true});
 assert(body.tools.some(t=>t.type==='web_search'));assert(body.tools.some(t=>t.type==='function'&&t.name==='refresh_page'));assert.equal(body.tool_choice,'auto');
 assert(out.status.some(x=>x[0]==='search'));assert.equal(out.done?.meta.search.searched,true);
 const s=out.done.meta.search.sources.find(x=>x.url===source);assert.equal(s.title,'官方来源');assert.equal(s.snippet,'摘要');
 assert(out.done.meta.search.citations.some(x=>x.url===source));assert.deepEqual(out.calls[0].responsesOutput.map(x=>x.type),['web_search_call','function_call','message']);
});
await test('DeepSeek Flash 使用专用工具，通用模型仍使用标准工具',async()=>{
 for(const [settings,wanted,notWanted] of [[{...base,llmBaseUrl:'https://api.deepseek.com',llmModel:'deepseek-flash'},'deepseek_web_search','web_search'],[{...base,llmBaseUrl:'https://example.invalid/v1',llmModel:'custom'},'web_search','deepseek_web_search']]){
  let body;globalThis.fetch=async(_u,init)=>{body=JSON.parse(init.body);return resp(event({type:'response.output_text.delta',delta:'ok'},{type:'response.completed',response:{status:'completed',output:[]}}))};const {h}=handlers();await streamChat(settings,[{role:'user',content:'q'}],h,undefined,tools,{webSearch:true});assert(body.tools.some(t=>t.type===wanted));assert(!body.tools.some(t=>t.type===notWanted));
 }
});
await test('模型未触发搜索不得伪报',async()=>{
 globalThis.fetch=async()=>resp(event({type:'response.output_text.delta',delta:'普通问答'},{type:'response.completed',response:{status:'completed',output:[msg]}}));const {h,out}=handlers();await streamChat(base,[{role:'user',content:'你好'}],h,undefined,tools,{webSearch:true});assert(!out.done.meta.search?.searched);assert.equal(out.status.length,0);
});
await test('已有工具结果原样回放且不重复正文',async()=>{
 let body;globalThis.fetch=async(_u,init)=>{body=JSON.parse(init.body);return resp(event({type:'response.output_text.delta',delta:'续答'},{type:'response.completed',response:{status:'completed',output:[]}}))};const {h}=handlers();
 await streamChat(base,[{role:'user',content:'q'},{role:'assistant',content:'避免重复',responsesOutput:[search,fn,msg],tool_calls:[{id:'c1',type:'function',function:{name:'refresh_page',arguments:'{}'}}]},{role:'tool',tool_call_id:'c1',content:'ok'}],h,undefined,tools,{webSearch:true});
 assert.deepEqual(body.input.slice(1,5),[search,fn,msg,{type:'function_call_output',call_id:'c1',output:'ok'}]);assert(!JSON.stringify(body.input).includes('避免重复'));
});
await test('明确不支持搜索的重试不得隐瞒',async()=>{
 const bodies=[];globalThis.fetch=async(_u,init)=>{bodies.push(JSON.parse(init.body));return bodies.length===1?new Response(JSON.stringify({error:{message:'web_search is not supported'}}),{status:400}):resp(event({type:'response.output_text.delta',delta:'这里是模型的回答'},{type:'response.completed',response:{status:'completed',output:[]}}))};const {h,out}=handlers();await streamChat(base,[{role:'user',content:'搜索今天的天气'}],h,undefined,tools,{webSearch:true});
 assert.equal(bodies.length,2);assert(!bodies[1].tools.some(x=>x.type==='web_search'));assert.match(out.text,/不支持联网搜索|未联网核实|无法联网/);
});
await test('鉴权和无关400不被降级重试',async()=>{
 for(const [status,message] of [[401,'invalid API key'],[400,'parameter validation error']]){let calls=0;globalThis.fetch=async()=>{calls++;return new Response(JSON.stringify({error:{message}}),{status})};const {h}=handlers();await assert.rejects(()=>streamChat(base,[{role:'user',content:'q'}],h,undefined,tools,{webSearch:true}));assert.equal(calls,1);}
});
console.log(`RESULT ${failures?'FAIL '+failures:'PASS'}`);process.exitCode=failures?1:0;
