import { build } from 'esbuild';
import assert from 'node:assert/strict';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '../..');
const code = await build({
  stdin: { contents: `
    export { retryFailedReply } from './src/lib/sessions';
    export { getModelProfiles, deleteModelProfile } from './src/shared/model-profiles';
    export { needsModelSettings } from './src/shared/model-recovery';
  `, resolveDir: root },
  format: 'esm', platform: 'browser', bundle: true, write: false,
});
const { retryFailedReply, getModelProfiles, deleteModelProfile, needsModelSettings } =
  await import('data:text/javascript;base64,' + Buffer.from(code.outputFiles[0].contents).toString('base64'));
const local = {}, sync = {};
function mockStorage(data) {
  return {
    async set(values) { Object.assign(data, structuredClone(values)); },
    async get(keys) {
      if (keys == null) return structuredClone(data);
      return Object.fromEntries([keys].flat().map(key => [key, structuredClone(data[key])]));
    },
    async remove(key) { delete data[key]; },
  };
}
globalThis.chrome = {storage: {local:mockStorage(local), sync:mockStorage(sync)}};
for (const error of ['LLM 返回 HTTP 401', 'HTTP 429：insufficient_quota', 'LLM 返回 HTTP 404',
  'invalid_api_key', 'model_not_found', '尚未授权访问 LLM 服务', '尚未配置 API Key', '余额不足']) {
  assert.equal(needsModelSettings(error), true, error);
}
for (const error of ['LLM 返回 HTTP 429：当前请求太频繁', 'LLM 返回 HTTP 503', '连接超时']) {
  assert.equal(needsModelSettings(error), false, error);
}
const user = { role:'user', content:'', ts:10, stamp:{mode:'selection',url:'https://example.test/page',text:'引用'},
  quotes:[{id:'quote', text:'引用', question:'问题', origin:'page'}] };
const reply = { role:'assistant', mid:'reply', ts:11, content:'部分回答', error:'error' };
const session = local['ps.s.qa'] = {id:'qa', messages:[user, reply], pinnedSources:['keep']};
const retry = () => retryFailedReply('qa','reply');
for (const patch of [{ checkTaskBeforeRetry:true },{ archived:{taskId:'1'} },{ note:{title:'笔记'} }, {error:undefined}]) {
  session.messages = [user,{...reply,...patch}];
  assert.equal(await retry(),null);
}
session.messages = [user,reply,{...user,ts:12}];
assert.equal(await retry(),null);
session.messages = [user,reply];
local['ps.fb.qa'] = ['评论'];
local['ps.d.qa'] = {text:'保留草稿'};
const results = await Promise.all([retry(),retry()]);
assert.equal(results.filter(Boolean).length,1);
const saved = local['ps.s.qa'];
assert.equal(saved.messages.length,2);
assert.deepEqual(saved.messages[0],user);
assert.deepEqual(saved.pinnedSources,['keep']);
assert.notEqual(saved.messages[1].mid,'reply');
assert.deepEqual(local['ps.d.qa'], {text:'保留草稿'});
assert.deepEqual(local['ps.fb.qa'], ['评论']);
const META = 'ps.modelProfiles.meta';
const model = id => ({id, name:id, protocol:'responses', baseUrl:'http://127.0.0.1', apiKey:'test', model:id});
local[META] = {sync:true, activeId:'old', initialized:true};
sync['ps.modelProfile.a'] = model('a');
sync['ps.modelProfile.b'] = model('b');
assert.equal((await getModelProfiles()).activeId,undefined);
local[META].activeId = 'a';
await assert.rejects(deleteModelProfile('a','gone'));
assert.equal((await getModelProfiles()).activeId,'a');
await deleteModelProfile('a','b');
assert.equal((await getModelProfiles()).activeId,'b');
await deleteModelProfile('b');
assert.equal((await getModelProfiles()).activeId,undefined);
assert.equal((await getModelProfiles()).profiles.length,0);
console.log('PASS 模型错误分类、跨标签页重试互斥、写入保护、历史保护、同步删除与确认替代');
