// 本测试只使用合成密钥、模型和 mock fetch，不访问模型服务。
// node node_modules/esbuild/bin/esbuild src/lib/llm.ts --bundle --platform=node --format=esm --outfile=.scratch/llm-protocol-test.mjs
// node qa/harness/llm-protocol-test.mjs
import assert from 'node:assert/strict';
import { streamChat, testLlm } from '../../.scratch/llm-protocol-test.mjs';

const msgs = [{role:'system',content:'system'},{role:'user',content:'hello'},{role:'assistant',content:'',tool_calls:[{id:'call1',type:'function',function:{name:'lookup',arguments:'{"q":"x"}'}}]},{role:'tool',tool_call_id:'call1',content:'result'}];
const tools = [{type:'function',function:{name:'lookup',description:'look',parameters:{type:'object',properties:{q:{type:'string'}}}}}];
const event = (...objects) => objects.map(x=>`data: ${JSON.stringify(x)}\n\n`).join('');
for (const protocol of ['responses','messages']) {
  let body, url, headers;
  const chunks = protocol === 'responses' ? [
    {type:'response.output_text.delta',delta:'正文'},
    {type:'response.output_item.done',output_index:0,item:{type:'reasoning',id:'r1',summary:[],encrypted_content:'encrypted'}},
    {type:'response.output_item.added',output_index:2,item:{type:'function_call',call_id:'c2',name:'lookup',arguments:''}},
    {type:'response.function_call_arguments.delta',output_index:2,delta:'{"q":"x"}'},
    {type:'response.output_item.done',output_index:2,item:{type:'function_call',call_id:'c2',name:'lookup',arguments:'{"q":"x"}'}},
    {type:'response.completed',response:{status:'completed'}}
  ] : [
    {type:'message_start'}, {type:'content_block_start',index:9,content_block:{type:'thinking',thinking:''}},
    {type:'content_block_delta',index:9,delta:{type:'thinking_delta',thinking:'思考'}},
    {type:'content_block_delta',index:9,delta:{type:'signature_delta',signature:'signed'}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'正文'}},
    {type:'content_block_start',index:1,content_block:{type:'tool_use',id:'c2',name:'lookup'}},
    {type:'content_block_delta',index:1,delta:{type:'input_json_delta',partial_json:'{"q":"x"}'}},
    {type:'message_delta',delta:{stop_reason:'tool_use'}},{type:'message_stop'}
  ];
  globalThis.fetch = async (u,init) => { url=String(u);body=JSON.parse(init.body);headers=init.headers; const bytes=new TextEncoder().encode(event(...chunks)); return new Response(new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=7)c.enqueue(bytes.slice(i,i+7));c.close()}}),{headers:{'content-type':'text/event-stream'}}); };
  let text='',done,calls,activity=0,error='';
  const settings={llmBaseUrl:'https://example.invalid/v1',llmApiKey:'fake',llmModel:'mock',llmProtocol:protocol};
  await streamChat(settings,msgs,{onDelta:x=>text+=x,onDone:(s,m)=>done=[s,m],onError:e=>error=e,onActivity:()=>activity++,onToolCalls:x=>calls=x},undefined,tools);
  assert.equal(error,'');assert.equal(text,'正文');assert.equal(done[1].finishReason,'stop');assert.equal(calls[0].id,'c2');assert.equal(calls[0].function.arguments,'{"q":"x"}');assert.ok(activity);
  if(protocol==='responses') {
    assert.ok(url.endsWith('/responses'));assert.equal(headers.Authorization,'Bearer fake');assert.equal(body.store,false);
    assert.deepEqual(body.input.find(x=>x.type==='function_call_output'),{type:'function_call_output',call_id:'call1',output:'result'});
    assert.equal(body.input.find(x=>x.type==='function_call').name,'lookup');assert.equal(body.tools[0].name,'lookup');
    assert.deepEqual(calls[0].responsesReasoning,[{type:'reasoning',id:'r1',summary:[],encrypted_content:'encrypted'}]);
    await streamChat(settings,[{role:'user',content:'q'},{role:'assistant',content:'',responsesReasoning:calls[0].responsesReasoning,tool_calls:[{id:'c2',type:'function',function:{name:'lookup',arguments:'{"q":"x"}'}}]},{role:'tool',tool_call_id:'c2',content:'r'}],{onDelta:()=>{},onDone:()=>{},onError:e=>{throw Error(e)}},undefined,tools);
    assert.equal(body.input.find(x=>x.type==='reasoning').encrypted_content,'encrypted');
  } else {
    assert.ok(url.endsWith('/messages'));assert.equal(headers['x-api-key'],'fake');assert.equal(body.system,'system');
    assert.equal(body.messages.at(-1).content[0].tool_use_id,'call1');assert.equal(body.messages.at(-2).content[0].input.q,'x');assert.equal(body.tools[0].name,'lookup');
    assert.deepEqual(calls[0].anthropicThinking,[{type:'thinking',thinking:'思考',signature:'signed'}]);
    await streamChat(settings,[{role:'user',content:'q'},{role:'assistant',content:'',anthropicThinking:calls[0].anthropicThinking,tool_calls:[{id:'c2',type:'function',function:{name:'lookup',arguments:'{"q":"x"}'}}]},{role:'tool',tool_call_id:'c2',content:'r'}],{onDelta:()=>{},onDone:()=>{},onError:e=>{throw Error(e)}},undefined,tools);
    assert.deepEqual(body.messages[1].content[0],{type:'thinking',thinking:'思考',signature:'signed'});
  }
  globalThis.fetch=async()=>new Response(event({type:'error',error:{message:'模拟错误'}}));
  let failed='';let completed=false;
  await streamChat(settings,[{role:'user',content:'test'}],{onDelta:()=>{},onDone:()=>completed=true,onError:e=>failed=e});
  assert.match(failed,/模拟错误/);assert.equal(completed,false);
  globalThis.fetch=async()=>new Response(protocol==='responses'?event({type:'response.incomplete',response:{status:'incomplete',incomplete_details:{reason:'max_output_tokens'}}}):event({type:'message_delta',delta:{stop_reason:'max_tokens'}},{type:'message_stop'}));
  let finish; await streamChat(settings,[{role:'user',content:'test'}],{onDelta:()=>{},onDone:(_,m)=>finish=m.finishReason,onError:e=>{throw Error(e)}});assert.equal(finish,'length');
  globalThis.fetch=async()=>new Response(event(protocol==='responses'?{type:'response.output_text.delta',delta:'partial'}:{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'partial'}}));
  let partial='',earlyError='',earlyDone=false;await streamChat(settings,[{role:'user',content:'test'}],{onDelta:t=>partial+=t,onDone:()=>earlyDone=true,onError:e=>earlyError=e});assert.equal(partial,'partial');assert.match(earlyError,/提前结束/);assert.equal(earlyDone,false);
  const controller=new AbortController();globalThis.fetch=async()=>{controller.abort();throw new DOMException('aborted','AbortError')};
  let aborted=false;await streamChat(settings,[{role:'user',content:'test'}],{onDelta:()=>{},onDone:()=>{throw Error('unexpected done')},onError:e=>{throw Error(e)},onAbort:()=>aborted=true},controller.signal);assert.equal(aborted,true);
  globalThis.fetch=async()=>new Response(event(...chunks));
  assert.equal((await testLlm(settings)).ok,true);
  console.log(`PASS ${protocol}: request, streaming text, tools, result, errors, test`);
}
{
  const settings={llmBaseUrl:'https://example.invalid/v1',llmApiKey:'fake',llmModel:'mock'};
  globalThis.fetch=async()=>new Response(event({error:{message:'模拟流中错误'}}));
  let error='',done=false;await streamChat(settings,[{role:'user',content:'test'}],{onDelta:()=>{},onDone:()=>done=true,onError:e=>error=e});
  assert.match(error,/模拟流中错误/);assert.equal(done,false);
  console.log('PASS chat-completions: stream error');
}
