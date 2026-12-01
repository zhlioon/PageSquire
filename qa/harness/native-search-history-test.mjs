// 搜索历史预算及工具配对独立验收，所有数据为合成内容。
// node node_modules/esbuild/bin/esbuild src/background/chat.ts --bundle --platform=node --format=esm --outfile=.scratch/qa-native-search-chat.mjs
// node qa/harness/native-search-history-test.mjs
import assert from 'node:assert/strict';
import {buildLlmMessages} from '../../.scratch/qa-native-search-chat.mjs';
const settings={llmProtocol:'responses',llmBaseUrl:'https://example.invalid/v1',llmModel:'test-model'};
const url=n=>`https://example.org/source/${n}`;
const trace=(n,size=19000)=>({provider:'https://example.invalid/v1',model:'test-model',searched:true,sources:[{url:url(n),title:`来源${n}`,snippet:'搜索摘要'}],citations:[],output:[{type:'web_search_call',id:`s${n}`,status:'completed',action:{type:'search',sources:[{url:url(n)}]},signature:'x'.repeat(size)},{type:'function_call',call_id:`c${n}`,name:'refresh_page',arguments:'{}'},{type:'function_call_output',call_id:`c${n}`,output:'ok'},{type:'message',role:'assistant',content:[{type:'output_text',text:`回答${n}`}]}]});
const session={messages:[{role:'user',content:'问题1',ts:1},{role:'assistant',content:'回答1',ts:2,search:trace(1)},{role:'user',content:'问题2',ts:3},{role:'assistant',content:'回答2',ts:4,search:trace(2)},{role:'user',content:'追问',ts:5}]};
let fails=0;function test(name,fn){try{fn();console.log('PASS '+name)}catch(e){fails++;console.error('FAIL '+name+': '+e.message)}}
test('超预算时优先最近一轮，并给旧轮来源摘要',()=>{const a=buildLlmMessages(session,settings).filter(m=>m.role==='assistant');assert.equal(a.length,2);assert(!a[0].responsesOutput);assert(a[0].content.includes(url(1)));assert.deepEqual(a[1].responsesOutput.map(x=>x.type),['web_search_call','function_call','function_call_output','message']);assert.equal(a[1].responsesOutput[1].call_id,a[1].responsesOutput[2].call_id);});
test('更换模型时只传可读来源',()=>{const all=buildLlmMessages(session,{...settings,llmModel:'other'});assert(!all.some(m=>m.responsesOutput));assert(JSON.stringify(all).includes(url(1)));assert(JSON.stringify(all).includes(url(2)));});
test('更换服务时只传可读来源',()=>{const all=buildLlmMessages(session,{...settings,llmBaseUrl:'https://another.invalid/v1'});assert(!all.some(m=>m.responsesOutput));assert(JSON.stringify(all).includes(url(2)));});
test('截断及失败回答不重放未完成工具调用',()=>{const s={messages:[{role:'assistant',content:'partial',ts:1,incomplete:'stopped',search:trace(3,100)},{role:'assistant',content:'failed',ts:2,error:'bad',search:trace(4,100)}]};const all=buildLlmMessages(s,settings);assert(!all.some(m=>m.responsesOutput));assert(!JSON.stringify(all).includes('failed'));});
console.log(`RESULT ${fails?'FAIL '+fails:'PASS'}`);process.exitCode=fails?1:0;
